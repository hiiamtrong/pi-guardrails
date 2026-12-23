import json
import os
import pathlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))


def run(*args, env=None, **kwargs):
    return subprocess.run(*args, capture_output=True, text=True, env={**os.environ, **(env or {})}, **kwargs)


def git(dir_, *args):
    return run(['git', '-C', str(dir_), *args], check=True)


SHELL_STUB = '''#!/bin/bash
for a; do cmd="$a"; done
echo "$cmd" >> @CALLS@
@MAP@
case "$cmd" in
  *"create -f -"*) cat > @JOB@; exit 0 ;;
  *"get jobs"*) printf '%s\\n' '@JOBS@'; exit 0 ;;
  *" exec "*) inner="${cmd#*-- }"; HOME=@HOME@ exec bash -c "$inner" ;;
esac
exit 0
'''


GH_STUB = '''#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
if args[:1] == ['auth']:
    print('token')
    sys.exit(0)
path = next(a for a in args if a.startswith('repos/'))
if '-X' in args and args[args.index('-X') + 1] == 'POST':
    open(os.environ['CALLS'], 'a').write('SENT\\n')
    print(json.dumps({'id': 99}))
    sys.exit(0)
data = json.load(open(os.environ['REVIEWS' if path.endswith('/reviews?per_page=100') else 'PULL']))
if '--jq' not in args:
    print(json.dumps(data))
    sys.exit(0)
out = subprocess.run(['jq', '-r', args[args.index('--jq') + 1]], input=json.dumps(data), capture_output=True, text=True)
sys.stdout.write(out.stdout)
sys.exit(out.returncode)
'''

BUILD_PAYLOAD = '''import os, pathlib, sys
out = pathlib.Path(os.environ['POST_DIR'])
out.mkdir(parents=True, exist_ok=True)
(out / f'{sys.argv[1]}.review.json').write_text('{"commit_id": "' + 'a' * 40 + '", "event": "APPROVE"}')
'''

# Runs one call into src/agent/checkout.ts.
CHECKOUT = ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e',
            f'const {{ checkout, removePrWorktrees }} = await import("{HERE.parent}/src/agent/checkout.ts"); eval(process.argv[1])']

POST_URL = 'https://github.com/o/r/pull/9901'
HEAD, OLD = 'a' * 40, 'b' * 40


class AgentScripts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.origin = self.root / 'origin'
        run(['git', 'init', '-q', str(self.origin)], check=True)
        (self.origin / 'file.txt').write_text('base\n')
        git(self.origin, 'add', 'file.txt')
        git(self.origin, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '-m', 'base')
        git(self.origin, 'branch', '-M', 'develop')

    def tearDown(self):
        self.tmp.cleanup()

    def test_two_checkouts_of_one_directory_wait_for_each_other(self):
        script = self.root / 'two.sh'
        script.write_text(f'''#!/bin/bash
set -eu
for round in 1 2 3 4 5 6 7 8 9 10 11 12; do
  node "$@" & p1=$!
  node "$@" & p2=$!
  wait $p1
  wait $p2
done
''')
        env = {}
        if not shutil.which('flock'):
            # macOS has no flock(1). Given a descriptor number it only makes this one system call, so the lock here is a real one.
            flock = self.root / 'lock-bin/flock'
            flock.parent.mkdir()
            flock.write_text('#!/usr/bin/env python3\nimport fcntl, sys\nfcntl.flock(int(sys.argv[1]), fcntl.LOCK_EX)\n')
            flock.chmod(0o755)
            env = {'PATH': f'{flock.parent}:{os.environ["PATH"]}'}
        result = run(['bash', str(script), *CHECKOUT, f'checkout("{self.root}/checkout", "{self.origin}", "reviewer", "develop")'], env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(git(self.root / 'checkout', 'remote', 'get-url', 'origin').stdout.strip(), str(self.origin))

    def pod(self, **extra):
        """A pod for rv run_review: fake pi, gh, curl, timeout and flock. Only git is real, reading the fixture origin."""
        home, checkout, bin_dir = self.root / 'pod-home', self.root / 'pod-co', self.root / 'pod-bin'
        rules = home / '.pi/agent/review-pipeline/projects' / str(checkout).replace('/', '-')
        (rules / 'steps').mkdir(parents=True)
        (rules / 'pipeline.json').write_text('{"baseBranch": "develop"}')
        (checkout / 'reports/reviews/tools').mkdir(parents=True)
        (checkout / 'reports/reviews/tools/rv').symlink_to(HERE.parent / 'rv')
        status = checkout / 'reports/reviews/tools/pipeline_status.sh'
        status.write_text('#!/bin/sh\necho "00 intake FAIL for $1"\necho "to stderr" >&2\nexit 1\n')
        status.chmod(0o755)
        sessions = home / '.pi/agent/sessions/x'
        sessions.mkdir(parents=True)
        for name, days in (('old.jsonl', 16), ('new.jsonl', 14)):
            (sessions / name).write_text('s')
            when = (sessions / name).stat().st_mtime - days * 86400 - 60
            os.utime(sessions / name, (when, when))
        bin_dir.mkdir()
        fakes = {
            'flock': 'exit 0',
            'timeout': 'echo "$1" > "$POD/timeout"; shift; exec "$@"',
            'curl': 'printf "%s" "${CURL_CODE:-200}"',
            'pi': 'printf "%s\\n" "$@" > "$POD/pi-args"; env > "$POD/pi-env"; echo from-pi; echo pi-error >&2\n'
                  'git -C "$PWD" worktree add -q --detach "$POD/swag-pr-10" HEAD; exit "${PI_RC:-0}"',
            'gh': 'case "$*" in\n  "api -i user") printf "X-OAuth-Scopes: ${SCOPES:-}\\r\\n" ;;\n  "auth setup-git"*) ;;\n'
                  '  "auth token -u "*) [ -z "${GH_WRONG:-}" ] || { echo other; exit 0; }\n'
                  '    sed -n "s/^ *oauth_token: //p" "$GH_CONFIG_DIR/hosts.yml" | head -1 ;;\nesac',
        }
        for name, body in fakes.items():
            (bin_dir / name).write_text(f'#!/bin/sh\n{body}\n')
            (bin_dir / name).chmod(0o755)
        rewrite = self.root / 'gitconfig'
        rewrite.write_text(f'[url "{self.origin}"]\n\tinsteadOf = https://github.com/o/r.git\n')
        cfg = self.root / 'pod-projects.json'
        cfg.write_text(json.dumps({'p': {'repo': 'o/r', 'reviewer': 'bob', 'tokenVar': 'T_BOB', 'dir': str(checkout)}}))
        env = {'PATH': f'{bin_dir}:{os.environ["PATH"]}', 'HOME': str(home), 'TMPDIR': str(self.root), 'POD': str(self.root), 'PROJECTS': str(cfg),
               'GIT_CONFIG_GLOBAL': str(rewrite), 'T_BOB': 'tok-bob', 'OPENCODE_API_KEY': 'oc', 'MODEL': '', 'CLAUDE_CODE_OAUTH_TOKEN': '',
               'CLAUDE_CREDENTIALS_B64': '', 'ANTHROPIC_API_KEY': 'leak', 'GH_TOKEN': 'leak', 'RV_AGENT_TIMEOUT': '', **extra}
        return env, home, checkout

    def review(self, env, *args):
        return run([str(HERE.parent / 'rv'), 'run_review', *(args or ('p', '10'))], env=env, stdin=subprocess.DEVNULL, timeout=60)

    def test_a_review_run_records_the_gates_and_ends_with_the_exit_code_of_pi(self):
        env, home, checkout = self.pod(PI_RC='7', SCOPES='repo, gist')
        result = self.review(env)
        self.assertEqual(result.returncode, 7, result.stdout + result.stderr)
        evidence = checkout / 'reports/reviews/evidence/10'
        self.assertEqual(sorted((evidence / 'agent.log').read_text().splitlines()), ['from-pi', 'pi-error'])
        self.assertIn('from-pi', result.stdout)
        status = (evidence / 'auto-status.txt').read_text().splitlines()
        self.assertRegex(status[0], r'^project=p pr=10 rc=7 finished=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')
        self.assertEqual(sorted(status[1:]), ['00 intake FAIL for 10', 'to stderr'])
        self.assertFalse((self.root / 'swag-pr-10').exists())
        self.assertEqual([p.name for p in (home / '.pi/agent/sessions/x').iterdir()], ['new.jsonl'])
        self.assertEqual((self.root / 'timeout').read_text(), '4800\n')
        args = (self.root / 'pi-args').read_text().splitlines()
        self.assertEqual(args[:5], ['-p', '--model', 'router', '--append-system-prompt', '/opt/agent/AGENTS.md'])
        self.assertIn('link=https://github.com/o/r/pull/10', args[5])
        seen = dict(line.split('=', 1) for line in (self.root / 'pi-env').read_text().splitlines() if '=' in line)
        self.assertNotIn('ANTHROPIC_API_KEY', seen)
        self.assertNotIn('GH_TOKEN', seen)
        self.assertEqual(seen['GH_CONFIG_DIR'], str(self.root / 'gh'))
        self.assertEqual(seen['PI_AUTO_ROUTER_CONFIG'], '/opt/agent/auto-router.json')
        hosts = self.root / 'gh/hosts.yml'
        self.assertEqual(hosts.read_text(), 'github.com:\n    user: bob\n    oauth_token: tok-bob\n    git_protocol: https\n'
                                            '    users:\n        bob:\n            oauth_token: tok-bob\n')
        self.assertEqual(hosts.stat().st_mode & 0o777, 0o600)
        self.assertEqual((evidence / 'agent.log').stat().st_mode & 0o777, 0o600)
        self.assertEqual(git(checkout, 'config', 'identity.guard.user').stdout.strip(), 'bob')
        self.assertIn('có quyền ghi (repo, gist)', result.stderr)

    def test_a_review_run_checks_out_the_projects_it_needs_too(self):
        env, home, checkout = self.pod()
        other = self.root / 'other-co'
        cfg = json.loads(pathlib.Path(env['PROJECTS']).read_text())
        cfg['p']['needs'] = ['q']
        cfg['q'] = {'repo': 'o/r', 'reviewer': 'ann', 'dir': str(other)}
        pathlib.Path(env['PROJECTS']).write_text(json.dumps(cfg))
        rules = home / '.pi/agent/review-pipeline/projects' / str(other).replace('/', '-')
        rules.mkdir(parents=True)
        (rules / 'pipeline.json').write_text('{}')
        result = self.review(env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(git(other, 'config', 'identity.guard.user').stdout.strip(), 'ann')
        self.assertEqual(git(other, 'rev-parse', 'HEAD').stdout, git(self.origin, 'rev-parse', 'develop').stdout)

    def test_a_review_run_writes_the_claude_login_once(self):
        env, home, _ = self.pod(MODEL='claude-bridge/x', CLAUDE_CREDENTIALS_B64='eyJhIjogMX0=', OPENCODE_API_KEY='')
        (home / '.claude').mkdir()
        (home / '.claude/.claude.json').write_text('{broken')
        result = self.review(env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        login = home / '.claude/.credentials.json'
        self.assertEqual(login.read_text(), '{"a": 1}')
        self.assertEqual(login.stat().st_mode & 0o777, 0o600)
        self.assertFalse((home / '.claude/.claude.json').exists())

    def test_an_empty_claude_login_is_restricted_and_a_symlink_is_refused(self):
        env, home, _ = self.pod(MODEL='claude-bridge/x', CLAUDE_CREDENTIALS_B64='eyJhIjogMX0=', OPENCODE_API_KEY='')
        claude = home / '.claude'
        claude.mkdir()
        login = claude / '.credentials.json'
        login.touch(mode=0o666)
        login.chmod(0o666)
        probe = self.root / 'credential-mode'
        preload = self.root / 'observe-credential.cjs'
        preload.write_text('''const fs = require("node:fs");
const write = fs.writeFileSync;
fs.writeFileSync = function(file, data, ...args) {
  if (data === '{"a": 1}') {
    const stat = typeof file === "number" ? fs.fstatSync(file) : fs.statSync(file);
    write(process.env.CREDENTIAL_MODE_PROBE, (stat.mode & 0o777).toString(8));
  }
  return write.call(this, file, data, ...args);
};
require("node:module").syncBuiltinESMExports();
''')
        env.update(NODE_OPTIONS=f'--require={preload}', CREDENTIAL_MODE_PROBE=str(probe))
        result = self.review(env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(probe.read_text(), '600', 'the file must already be private when credentials are written')
        self.assertEqual(login.read_text(), '{"a": 1}')
        self.assertEqual(login.stat().st_mode & 0o777, 0o600)

        login.unlink()
        target = home / 'target'
        target.touch()
        login.symlink_to(target)
        result = self.review(env)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(target.read_text(), '')

    def test_a_review_run_stops_before_pi_when_it_cannot_review(self):
        for label, extra, args, code, text in (
            ('PR not a number', {}, ('p', '1x'), 2, "PR phải là số, nhận được '1x'"),
            ('unknown project', {}, ('nope', '10'), 2, "không có project 'nope'"),
            ('no GitHub token', {'T_BOB': ''}, (), 3, 'T_BOB trống'),
            ('claude model, no login', {'MODEL': 'claude-bridge/x'}, (), 3, 'cần CLAUDE_CODE_OAUTH_TOKEN'),
            ('no opencode key', {'OPENCODE_API_KEY': ''}, (), 3, 'cần OPENCODE_API_KEY'),
            ('opencode key refused', {'CURL_CODE': '401'}, (), 3, 'bị từ chối (401)'),
            ('login is not JSON', {'CLAUDE_CREDENTIALS_B64': 'bm90IGpzb24='}, (), 3, 'không giải mã ra JSON'),
            ('token not read back', {'GH_WRONG': '1'}, (), 3, 'không đọc lại được token của bob'),
        ):
            with self.subTest(label):
                env, home, _ = self.pod(**extra)
                result = self.review(env, *args)
                self.assertEqual(result.returncode, code, result.stdout + result.stderr)
                self.assertIn(text, result.stderr)
                self.assertFalse((self.root / 'pi-args').exists())
                for name in ('pod-home', 'pod-co', 'pod-bin'):
                    shutil.rmtree(self.root / name)

    def test_image_build_excludes_nested_worktrees(self):
        home = self.root / 'home'
        (home / '.agents').mkdir(parents=True)
        (home / '.pi/agent').mkdir(parents=True)
        for name in ('settings.json', 'auth.json', 'mcp-env.json'):
            (home / '.pi/agent' / name).write_text('{}')
        source = self.root / 'source'
        (source / '.worktrees' / 'other').mkdir(parents=True)
        (source / '.worktrees' / 'other' / '.env').write_text('secret')
        (source / 'keep.txt').write_text('keep')
        (source / 'pkg').mkdir()
        for name in ('.env', 'pkg/.env.local'):
            (source / name).write_text('GH_TOKEN=fixture')
        (home / '.agents/skills/x').mkdir(parents=True)
        (home / '.agents/skills/x/.env').write_text('GH_TOKEN=fixture')
        bin_dir = self.root / 'bin'
        bin_dir.mkdir()
        ssh = bin_dir / 'ssh'
        ssh.write_text('#!/bin/bash\ncase "$*" in *"tar -x -C"*) cat > "$CAPTURE" ;; esac\n')
        ssh.chmod(0o755)
        archive = self.root / 'build.tar'
        result = run([str(HERE.parent / 'rv'), 'build_agent_image', str(source)],
                     env={'HOME': str(home), 'PATH': f'{bin_dir}:{os.environ["PATH"]}',
                          'K3S_SSH': 'fake', 'CAPTURE': str(archive)}, stdin=subprocess.DEVNULL)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        with tarfile.open(archive) as tar:
            names = tar.getnames()
        self.assertIn('./pi-guardrails/keep.txt', names)
        self.assertFalse(any('.worktrees' in name for name in names))
        self.assertFalse([name for name in names if '.env' in name])
        self.assertEqual(sorted(name for name in names if name.startswith('./pi-home/.pi/agent/')), ['./pi-home/.pi/agent/settings.json'])

    def test_runner_image_is_not_built_from_a_ref_that_does_not_exist(self):
        bin_dir = self.root / 'bin'
        bin_dir.mkdir()
        ssh = bin_dir / 'ssh'
        ssh.write_text('#!/bin/bash\necho "$*" >> "$CALLS"\ncase "$*" in *"tar -x -C"*) cat > /dev/null ;; esac\n')
        ssh.chmod(0o755)
        calls = self.root / 'build-calls'
        result = run([str(HERE.parent / 'rv'), 'build_image', 'openim', str(self.origin), 'no-such-ref'],
                     env={'PATH': f'{bin_dir}:{os.environ["PATH"]}', 'K3S_SSH': 'fake', 'CALLS': str(calls)}, stdin=subprocess.DEVNULL)
        self.assertEqual(result.returncode, 128, result.stdout + result.stderr)
        self.assertNotIn('docker build', calls.read_text())

    def test_cleanup_removes_only_the_exact_prs_worktrees(self):
        main = self.root / 'main'
        run(['git', 'clone', '-q', str(self.origin), str(main)], check=True)
        for pr in (10, 100):
            git(main, 'worktree', 'add', '-q', '--detach', str(self.root / f'swag-pr-{pr}'), 'origin/develop')
        (main / 'reports').mkdir()
        result = run(['node', *CHECKOUT, f'removePrWorktrees("{main}", "10")'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / 'swag-pr-10').exists())
        self.assertTrue((self.root / 'swag-pr-100').exists())
        self.assertTrue((main / 'reports').is_dir())

    def fixture(self):
        home = self.root / 'home'
        state = home / '.pi/agent/review-pipeline'
        state.mkdir(parents=True)
        (state / 'agent-projects.json').write_text(json.dumps({
            'p': {'repo': 'o/r', 'reviewer': 'me', 'tokenVar': 'GH_TOKEN_THEO', 'dir': str(self.root / 'review'), 'needs': []}
        }))
        key = str(self.root / 'review').replace('/', '-')
        rules = state / 'projects' / key
        rules.mkdir(parents=True)
        (rules / 'pipeline.json').write_text('{"baseBranch":"develop"}')
        (self.root / 'review').mkdir(exist_ok=True)
        return home

    def fake_ssh(self, pod_home=None, jobs=(), pod_dir=None, local_dir=None):
        """Plays the node for one `ssh root@node <cmd>` call: kubectl runs the pod's side locally, with the pod's HOME and copy of the checkout."""
        bin_ = self.root / 'ssh-bin'
        bin_.mkdir(exist_ok=True)
        stub = SHELL_STUB
        stub = stub.replace('@CALLS@', str(self.root / 'ssh-calls'))
        stub = stub.replace('@JOB@', str(self.root / 'created-job.yaml'))
        stub = stub.replace('@JOBS@', json.dumps({"items": list(jobs)}))
        stub = stub.replace('@HOME@', str(pod_home or self.root / 'pod-home'))
        stub = stub.replace('@MAP@', f'cmd=$(printf %s "$cmd" | sed \'s|{local_dir}|{pod_dir}|g\')' if pod_dir and local_dir else '')
        (bin_ / 'ssh').write_text(stub)
        (bin_ / 'ssh').chmod(0o755)
        return {'PATH': f'{bin_}:{os.environ["PATH"]}', 'K3S_SSH': 'root@node'}

    def test_secrets_refuses_a_bad_project_config_before_any_remote_write(self):
        home = self.fixture()
        config = home / '.pi/agent/review-pipeline/agent-projects.json'
        env = {**self.fake_ssh(), 'HOME': str(home), 'OPENCODE_API_KEY': 'token'}
        config.write_text(json.dumps({'p': {'repo': 'o/r', 'tokenVar': 'GH_TOKEN_UNKNOWN'}}))
        result = run([str(HERE.parent / 'rv'), 'secrets'], env={**env, 'GH_TOKEN_UNKNOWN': 'token'})
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn('tokenVar không được hỗ trợ', result.stderr)
        self.assertFalse((self.root / 'ssh-calls').exists())
        config.write_text('{')
        result = run([str(HERE.parent / 'rv'), 'secrets'], env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'ssh-calls').exists())

    def test_secrets_updates_one_token_only_when_the_cluster_holds_the_others(self):
        home = self.fixture()
        (home / '.pi/agent/review-pipeline/agent-projects.json').write_text(json.dumps({'p': {'repo': 'o/r', 'tokenVar': 'GH_TOKEN_HARVEY'}}))
        env = {**self.fake_ssh(), 'HOME': str(home), 'GH_TOKEN_THEO': 'token', 'GH_TOKEN_HARVEY': '', 'OPENCODE_API_KEY': ''}
        held = self.root / 'held'
        (self.root / 'ssh-bin/ssh').write_text(f'#!/bin/sh\ncase "$*" in *go-template*) cat "{held}" ;; esac\n')
        for names, code in (('GH_TOKEN_HARVEY\nOPENCODE_API_KEY\n', 0), ('OPENCODE_API_KEY\n', 2), ('', 2)):
            with self.subTest(names=names):
                held.write_text(names)
                result = run([str(HERE.parent / 'rv'), 'secrets'], env=env)
                self.assertEqual(result.returncode, code, result.stdout + result.stderr)
                if code:
                    self.assertRegex(result.stderr, 'cluster chưa có .*GH_TOKEN_HARVEY')

    def test_secrets_leaves_an_empty_value_out_of_the_patch(self):
        env = {**self.fake_ssh(), 'HOME': str(self.root / 'home'), 'GH_TOKEN_THEO': 'token', 'GH_TOKEN_HARVEY': 'token',
               'OPENCODE_API_KEY': 'token', 'CLAUDE_CODE_OAUTH_TOKEN': ''}
        sent = self.root / 'patch'
        ssh = self.root / 'ssh-bin/ssh'
        ssh.write_text(f'#!/bin/sh\ncase "$*" in *"patch secret"*) cat > "{sent}" ;; esac\n')
        result = run([str(HERE.parent / 'rv'), 'secrets'], env=env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(sorted(json.loads(sent.read_text())['stringData']), ['GH_TOKEN_HARVEY', 'GH_TOKEN_THEO', 'OPENCODE_API_KEY'])

    def test_ask_sends_the_question_in_the_project_form_too(self):
        home = self.fixture()
        (self.root / 'review/reports/reviews').mkdir(parents=True)
        (self.root / 'review/reports/reviews/10.md').write_text('draft')
        env = {**self.fake_ssh(), 'HOME': str(home)}
        pi = self.root / 'ssh-bin/pi'
        pi.write_text('#!/bin/sh\nfor last; do :; done\nprintf %s "$last"\n')
        pi.chmod(0o755)
        for target in (['p', '10'], ['https://github.com/o/r/pull/10']):
            with self.subTest(target=target):
                result = run([str(HERE.parent / 'rv'), 'ask', *target, 'why this?'], env=env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, 'why this?')

    def test_a_draft_that_could_not_be_fetched_leaves_no_empty_file_behind(self):
        home = self.fixture()
        env = {**self.fake_ssh(), 'HOME': str(home)}
        (self.root / 'ssh-bin/ssh').write_text('#!/bin/sh\nexit 255\n')
        result = run([str(HERE.parent / 'rv'), 'draft', 'p', '10'], env=env)
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertFalse((self.root / 'review/reports/reviews/10.md').exists())

    def token_env(self, login='{"claude": 1}'):
        """A node that records the secret patch, and a fake `security`: the real Keychain is never read."""
        home = self.root / 'home'
        home.mkdir(exist_ok=True)
        env = {**self.fake_ssh(), 'HOME': str(home), 'ENV_SRC': str(self.root / 'repo.env'), **{key: '' for key in (
            'GH_TOKEN_THEO', 'GH_TOKEN_HARVEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CREDENTIALS_B64', 'OPENCODE_API_KEY', 'NOTION_TOKEN')}}
        (self.root / 'ssh-bin/ssh').write_text(f'#!/bin/sh\ncase "$*" in *"patch secret"*) cat > "{self.root}/patch" ;; esac\n')
        security = self.root / 'ssh-bin/security'
        security.write_text(f"#!/bin/sh\nprintf '%s\\n' '{login}'\n" if login else '#!/bin/sh\nexit 44\n')
        security.chmod(0o755)
        return env

    def test_set_secrets_keeps_adds_and_applies_without_printing_a_token(self):
        env = self.token_env()
        (self.root / 'repo.env').write_text('THEO_GIT_TOKEN=theo-seed\n')
        tokens = self.root / 'tokens.env'
        tokens.write_text('NOTION_TOKEN=old-notion')
        result = run([str(HERE.parent / 'rv'), 'set_secrets', str(tokens)], env=env, input='\n  harvey-new  \n\nkey-new\n')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        sent = json.loads((self.root / 'patch').read_text())['stringData']
        self.assertEqual(sent, {'GH_TOKEN_THEO': 'theo-seed', 'GH_TOKEN_HARVEY': 'harvey-new', 'OPENCODE_API_KEY': 'key-new',
                                'NOTION_TOKEN': 'old-notion', 'CLAUDE_CREDENTIALS_B64': 'eyJjbGF1ZGUiOiAxfQ=='})
        self.assertEqual(tokens.stat().st_mode & 0o777, 0o600)
        for secret in ('theo-seed', 'harvey-new', 'key-new', 'old-notion', 'eyJj'):
            self.assertNotIn(secret, result.stdout + result.stderr)

    def test_set_secrets_copies_the_login_again_only_when_asked(self):
        env = self.token_env(login='renewed')
        tokens = self.root / 'tokens.env'
        kept = 'GH_TOKEN_THEO=a\nGH_TOKEN_HARVEY=b\nOPENCODE_API_KEY=c\nCLAUDE_CREDENTIALS_B64=old\n'
        for flags, expected in (([], 'old'), (['--refresh-credentials'], 'cmVuZXdlZA==')):
            tokens.write_text(kept)
            result = run([str(HERE.parent / 'rv'), 'set_secrets', *flags, str(tokens)], env=env, input='\n\n\n\n')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn(f'CLAUDE_CREDENTIALS_B64={expected}\n', tokens.read_text())

    def test_set_secrets_applies_nothing_when_the_input_ends_early(self):
        env = self.token_env(login='')
        tokens = self.root / 'tokens.env'
        tokens.write_text('GH_TOKEN_THEO=a\n')
        result = run([str(HERE.parent / 'rv'), 'set_secrets', str(tokens)], env=env, input='\n')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertFalse((self.root / 'patch').exists())
        self.assertEqual(tokens.read_text(), 'GH_TOKEN_THEO=a\n')

    def test_check_tokens_reports_each_login_and_prints_no_token(self):
        env = self.token_env()
        gh = self.root / 'ssh-bin/gh'
        gh.write_text('#!/bin/sh\ncase "$*" in\n  "api -i user") printf "X-OAuth-Scopes: repo, gist\\r\\n\\r\\n{}" ;;\n'
                      '  "api user -q .login") echo "who-$GH_TOKEN" | tr a-z A-Z ;;\n  *) echo 42 ;;\nesac\n')
        gh.chmod(0o755)
        tokens = self.root / 'tokens.env'
        tokens.write_text('THEO_GIT_TOKEN=abc\nHARVEY_GIT_TOKEN=retired-token\nOPENCODE_API_KEY=12345\n')
        result = run([str(HERE.parent / 'rv'), 'check_tokens', str(tokens)], env=env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            'GH_TOKEN_THEO  login=WHO-ABC scopes=[repo, gist] đọc swaglive/swag-server: 42',
            'CLAUDE_CODE_OAUTH_TOKEN trống (claude setup-token)',
            'OPENCODE_API_KEY có (5 ký tự)',
        ])

    def test_secrets_patches_when_every_required_key_is_there(self):
        env = {**self.fake_ssh(), 'HOME': str(self.root / 'home'), 'GH_TOKEN_THEO': 'token', 'GH_TOKEN_HARVEY': 'token',
               'OPENCODE_API_KEY': 'token', 'NOTION_TOKEN': 'token'}
        result = run([str(HERE.parent / 'rv'), 'secrets'], env=env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('patch secret agent-secrets --type=merge', (self.root / 'ssh-calls').read_text())

    def agent_state(self, drafts, posts=(), jobs="", statuses=None):
        """Runs rv agent_state with a fake node: the pod side runs the real scan over a throwaway checkout."""
        checkout = self.root / 'co'
        reviews = checkout / 'reports' / 'reviews'
        (reviews / 'evidence').mkdir(parents=True, exist_ok=True)
        for name, (at, text) in drafts.items():
            path = reviews / name
            path.write_text(text)
            os.utime(path, (at, at))
        for pr, at in posts:
            path = reviews / 'evidence' / pr / 'post.txt'
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('posted\n')
            os.utime(path, (at, at))
        for pr, lines in (statuses or {}).items():
            path = reviews / 'evidence' / pr / 'auto-status.txt'
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('\n'.join(lines) + '\n')
        bindir = self.root / 'as-bin'
        bindir.mkdir(exist_ok=True)
        (self.root / 'jobs.txt').write_text(jobs)
        (bindir / 'ssh').write_text(f'''#!/bin/bash
for a; do cmd="$a"; done
case "$cmd" in
  *jsonpath*) cat {self.root}/jobs.txt ;;
  *"exec -i"*) eval "${{cmd#*-- }}" ;;
esac
exit 0
''')
        (bindir / 'ssh').chmod(0o755)
        cfg = self.root / 'as-projects.json'
        cfg.write_text(json.dumps({"p": {"repo": "o/r", "dir": str(checkout), "tokenVar": "T"}}))
        result = run([str(HERE.parent / 'rv'), 'agent_state'], env={'PATH': f'{bindir}:{os.environ["PATH"]}', 'K3S_SSH': 'root@node', 'PROJECTS': str(cfg)})
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_agent_state_takes_the_newest_draft_or_post(self):
        draft_new = {'7.md': (2000, '# Review\n- Planned event: `APPROVE`\n')}
        draft_old = {'7.md': (1000, '# Review\n- Planned event: `APPROVE`\n')}
        post_new, post_old = (('7', 3000),), (('7', 1000),)
        self.assertEqual(self.agent_state(draft_new)['o/r']['7']['state'], 'draft')
        self.assertEqual(self.agent_state(draft_old, post_new)['o/r']['7']['state'], 'posted')
        self.assertEqual(self.agent_state(draft_new, post_old)['o/r']['7']['state'], 'draft')

    def test_agent_state_reads_a_round_2_draft_as_the_same_pull_request(self):
        states = self.agent_state({'7-r2.md': (3000, '- Planned event: `REQUEST_CHANGES`\n')}, (('7', 1000),))
        self.assertEqual(states['o/r']['7']['state'], 'draft')
        self.assertEqual(states['o/r']['7']['event'], 'REQUEST_CHANGES')

    def test_agent_state_reads_the_event_the_post_would_send(self):
        states = self.agent_state({
            '7.md': (2000, '> Planned event: `APPROVE`\n\n- Planned event: `COMMENT`\n'),
            '8.md': (2000, '- Event: `REQUEST_CHANGES`\n'),
        })
        self.assertEqual(states['o/r']['7']['event'], 'COMMENT')
        self.assertEqual(states['o/r']['8']['event'], 'REQUEST_CHANGES')

    def test_agent_state_carries_the_gates_and_the_summary_a_popup_shows(self):
        draft = {'7.md': (2000, '- Planned event: `APPROVE`\n## Tóm tắt cho người duyệt\n**Kết luận:** APPROVE: nhỏ\n\n| # | Điểm |\n')}
        status = {'7': ['00 intake PASS', '03 runs FAIL rc=1', '05 draft PASS']}
        entry = self.agent_state(draft, statuses=status)['o/r']['7']
        self.assertEqual(entry['gates'], ['00 intake PASS', '03 runs FAIL', '05 draft PASS'])
        self.assertEqual(entry['summary'], ['Kết luận: APPROVE: nhỏ'])

    def test_agent_state_puts_a_running_job_on_the_same_pull_request_the_listing_names(self):
        # a Job carries the project name ("p"), the listing the repository: both must land on o/r#7
        self.assertEqual(self.agent_state({}, jobs='p 7 1\n')['o/r']['7']['state'], 'reviewing')
        self.assertEqual(self.agent_state({'7.md': (1000, '')}, jobs='p 7 0\n')['o/r']['7']['state'], 'draft')

    def test_memory_diff_is_order_independent_and_reports_pod_writes(self):
        local = self.fixture()
        remote = self.root / 'remote'
        for home in (local, remote):
            memory = home / '.pi/agent/memory/global'
            memory.mkdir(parents=True)
            (memory / 'MEMORY.md').write_text('index\n')
            (memory / 'a.md').write_text('a\n')
        env = {**self.fake_ssh(pod_home=remote), 'HOME': str(local)}
        result = run([str(HERE.parent / 'rv'), 'memory-diff'], env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('khớp', result.stdout)
        (remote / '.pi/agent/memory/global/pod.md').write_text('pod note\n')
        result = run([str(HERE.parent / 'rv'), 'memory-diff'], env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('pod:      ', result.stdout)
        self.assertIn('memory/global/pod.md', result.stdout)

    def test_fetch_takes_only_the_exact_pr_and_never_overwrites_local_work(self):
        home = self.fixture()
        local = self.root / 'review'
        git(self.origin, 'update-ref', 'refs/pull/10/head', 'HEAD')
        run(['git', 'clone', '-q', str(self.origin), str(local)], check=True)
        remote = self.root / 'remote-review/reports/reviews'
        (remote / 'evidence/10').mkdir(parents=True)
        for name in ('10.md', '10-r2.md', '100.md'):
            (remote / name).write_text(name)
        (remote / 'evidence/10/run.txt').write_text('run')
        env = {**self.fake_ssh(pod_home=self.root / 'pod-home', pod_dir=remote.parent.parent, local_dir=local), 'HOME': str(home)}
        result = run([str(HERE.parent / 'rv'), 'fetch', 'p', '10'], env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((local / 'reports/reviews/10.md').read_text(), '10.md')
        self.assertTrue((local / 'reports/reviews/10-r2.md').exists())
        self.assertFalse((local / 'reports/reviews/100.md').exists())
        self.assertTrue((local / 'reports/reviews/evidence/10/run.txt').exists())
        self.assertEqual(git(local / '.worktrees/review-pr-10', 'rev-parse', 'HEAD').stdout,
                         git(self.origin, 'rev-parse', 'HEAD').stdout)

        from test_gates import StackedBase
        gh = self.root / 'ssh-bin/gh'
        gh.write_text(StackedBase.FAKE_GH.replace('pulls/9', 'pulls/10').replace('issues/9', 'issues/10'))
        gh.chmod(0o755)
        gate_env = {**env, 'RV': str(local), 'HANDBOOK': str(local / 'file.txt'), 'REVIEWER': 'r', 'REPO': 'o/r',
                    'WT_PREFIX': 'review-pr-', 'FAKE_HEAD': git(self.origin, 'rev-parse', 'HEAD').stdout.strip(),
                    'FAKE_BASE': 'develop', 'FAKE_BODY': '## PR Dependencies\n- None\n', 'GATES': '00'}
        for script in ('gate_intake', 'pipeline_status'):
            result = run([str(HERE.parent / 'rv'), script, '10'], env=gate_env)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('PASS', result.stdout)

        (local / 'reports/reviews/10.md').write_text('my edit')
        (local / 'reports/reviews/10-r2.md').unlink()
        result = run([str(HERE.parent / 'rv'), 'fetch', 'p', '10'], env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((local / 'reports/reviews/10.md').read_text(), 'my edit')
        self.assertFalse((local / 'reports/reviews/10-r2.md').exists())

    def test_fetch_of_a_pr_the_cluster_has_nothing_for_says_so_and_copies_nothing(self):
        home = self.fixture()
        local = self.root / 'review'
        (self.root / 'remote-review/reports/reviews').mkdir(parents=True)
        env = {**self.fake_ssh(pod_home=self.root / 'pod-home', pod_dir=self.root / 'remote-review', local_dir=local), 'HOME': str(home)}
        result = run([str(HERE.parent / 'rv'), 'fetch', 'p', '10'], env=env)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn('cluster không có', result.stderr)
        self.assertFalse((local / 'reports').exists())

    def test_fetch_refuses_staged_and_destination_symlinks_even_with_force(self):
        home = self.fixture()
        local = self.root / 'review'
        remote = self.root / 'remote-review/reports/reviews'
        evidence = remote / 'evidence/10'
        evidence.mkdir(parents=True)
        local_evidence = local / 'reports/reviews/evidence/10'
        local_evidence.mkdir(parents=True)
        existing = local_evidence / 'run.txt'
        existing.write_text('local work')
        (evidence / 'run.txt').symlink_to('elsewhere')
        env = {**self.fake_ssh(pod_home=self.root / 'pod-home', pod_dir=remote.parent.parent, local_dir=local), 'HOME': str(home)}
        for flags in ([], ['--force']):
            result = run([str(HERE.parent / 'rv'), 'fetch', 'p', '10', *flags], env=env)
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(existing.read_text(), 'local work')
            self.assertFalse(existing.is_symlink())

        (evidence / 'run.txt').unlink()
        (evidence / 'run.txt').write_text('remote')
        existing.unlink()
        target = self.root / 'outside'
        target.write_text('outside')
        existing.symlink_to(target)
        result = run([str(HERE.parent / 'rv'), 'fetch', 'p', '10', '--force'], env=env)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(target.read_text(), 'outside')
        self.assertTrue(existing.is_symlink())

        existing.unlink()
        local_evidence.rmdir()
        outside_dir = self.root / 'outside-dir'
        outside_dir.mkdir()
        (outside_dir / 'run.txt').write_text('untouched')
        local_evidence.symlink_to(outside_dir, target_is_directory=True)
        result = run([str(HERE.parent / 'rv'), 'fetch', 'p', '10', '--force'], env=env)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((outside_dir / 'run.txt').read_text(), 'untouched')

    def test_fetch_from_a_project_with_no_pipeline_json_still_makes_the_worktree(self):
        home = self.fixture()
        next(home.rglob('pipeline.json')).unlink()
        local = self.root / 'review'
        git(self.origin, 'update-ref', 'refs/pull/10/head', 'HEAD')
        run(['git', 'clone', '-q', str(self.origin), str(local)], check=True)
        remote = self.root / 'remote-review/reports/reviews'
        remote.mkdir(parents=True)
        (remote / '10.md').write_text('draft')
        env = {**self.fake_ssh(pod_home=self.root / 'pod-home', pod_dir=remote.parent.parent, local_dir=local), 'HOME': str(home)}
        result = run([str(HERE.parent / 'rv'), 'fetch', 'p', '10'], env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((local / '.worktrees/review-pr-10').is_dir())

    def test_manual_review_refuses_a_pr_that_already_has_a_running_job(self):
        home = self.fixture()
        env = {**self.fake_ssh(jobs=[{'metadata': {'name': 'rv-p-10'}, 'status': {'active': 1}}]), 'HOME': str(home)}
        result = run([str(HERE.parent / 'rv'), 'review', 'p', '10'], env=env)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'created-job.yaml').exists())
        env = {**self.fake_ssh(jobs=[]), 'HOME': str(home)}
        result = run([str(HERE.parent / 'rv'), 'review', 'p', '10'], env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        job = (self.root / 'created-job.yaml').read_text()
        self.assertIn('rv/pr: "10"', job)
        self.assertIn('name: MODEL, value: "router"', job)
        self.assertNotIn('__MODEL__', job)

    def test_post_directory_is_configurable_without_using_the_shared_tmp_path(self):
        script = (HERE.parent / 'src/agent/rvctl.ts').read_text()
        self.assertIn('const LOCKS = "/tmp/rv/post";', script)
        self.assertIn('const postDir = env.POST_DIR || LOCKS;', script)
        self.assertIn('const lock = `${LOCKS}/${pr}.lock`;', script)

    def test_the_launcher_finds_nvm_node_when_the_caller_has_no_node_on_its_path(self):
        newest = self.root / 'home/.nvm/versions/node/v24.1.0/bin'
        older = self.root / 'home/.nvm/versions/node/v9.0.0/bin'
        for bin_ in (newest, older):
            bin_.mkdir(parents=True)
        node = shutil.which('node')
        assert node
        (newest / 'node').symlink_to(node)
        (older / 'node').write_text('#!/bin/sh\necho old-node; exit 9\n')
        (older / 'node').chmod(0o755)
        fake = self.fake_ssh()
        env = {**fake, 'PATH': f'{fake["PATH"].split(":")[0]}:/usr/bin:/bin', 'HOME': str(self.root / 'home')}
        result = run([str(HERE.parent / 'rv'), 'status'], env=env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('get jobs -o wide', (self.root / 'ssh-calls').read_text())

    def test_build_payload_respects_post_directory(self):
        reviews = self.root / 'reports/reviews'
        tools = reviews / 'tools'
        tools.mkdir(parents=True)
        (tools / 'rv').symlink_to(HERE.parent / 'rv')
        (reviews / '9901.md').write_text(f'Reviewed head: `{HEAD}`\nPlanned event: `APPROVE`\n')
        post = self.root / 'private post'
        result = run([str(tools / 'rv'), 'build_payload', '9901'], env={'POST_DIR': str(post)})
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads((post / '9901.review.json').read_text())
        self.assertEqual((payload['commit_id'], payload['event']), (HEAD, 'APPROVE'))

    def test_build_payload_rejects_drafts_without_reviewed_head_or_event(self):
        reviews = self.root / 'reports/reviews'
        tools = reviews / 'tools'
        tools.mkdir(parents=True)
        (tools / 'rv').symlink_to(HERE.parent / 'rv')
        (reviews / '9901.md').write_text('# incomplete draft\n')
        result = run([str(tools / 'rv'), 'build_payload', '9901'], env={'POST_DIR': str(self.root / 'post')})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('draft must include Reviewed head and Planned event', result.stderr)
        self.assertFalse((self.root / 'post/9901.review.json').exists())

    def post_fixture(self, reviews=(), pull_head=HEAD):
        home = self.fixture()
        local = self.root / 'review'
        tools = local / 'reports/reviews/tools'
        tools.mkdir(parents=True)
        (local / 'reports/reviews/9901.md').write_text(f'# Review\n\nReviewed head: `{HEAD}`\n\nPlanned event: `APPROVE`\n')
        (tools / 'rv').symlink_to(HERE.parent / 'rv')
        (tools / '.pipeline-env').write_text('REPO=o/r\nREVIEWER=me\n')
        (tools / 'build_payload.py').write_text(BUILD_PAYLOAD)
        (tools / 'seen_from_table.py').write_text('')
        (self.root / 'pull.json').write_text(json.dumps({'state': 'open', 'head': {'sha': pull_head}}))
        (self.root / 'reviews.json').write_text(json.dumps(list(reviews)))
        bin_ = self.root / 'bin'
        bin_.mkdir()
        (bin_ / 'gh').write_text(GH_STUB)
        (bin_ / 'ssh').write_text('#!/bin/bash\nexit 0\n')
        for f in bin_.iterdir():
            f.chmod(0o755)
        return {
            'PATH': f'{bin_}:{os.environ["PATH"]}', 'HOME': str(home), 'K3S_SSH': 'node', 'POST_DIR': str(self.root / 'post'),
            'CALLS': str(self.root / 'calls.txt'), 'PULL': str(self.root / 'pull.json'), 'REVIEWS': str(self.root / 'reviews.json'),
        }

    def post(self, env, *args):
        # Isolate the fixed lock root in tests without touching /tmp/rv/post on the host.
        src = self.root / 'engine-src'
        if not src.exists():
            shutil.copytree(HERE.parent / 'src', src)
        script = src / 'agent/rvctl.ts'
        script.write_text((HERE.parent / 'src/agent/rvctl.ts').read_text().replace('/tmp/rv/post', str(self.root / 'shared-post')))
        return run(['node', '--experimental-strip-types', '--no-warnings', str(script), str(HERE), 'post', POST_URL, *args], env=env)

    def test_post_reports_the_event_and_head_of_the_payload_it_would_send(self):
        env = self.post_fixture()
        self.use_the_real_builder()
        draft = self.root / 'review/reports/reviews/9901.md'
        draft.write_text(f'Reviewed head: `{HEAD}`\n\n> Event: `APPROVE`\n\n- Planned event: `COMMENT`\n')
        dry = self.post(env)
        self.assertEqual(dry.returncode, 0, dry.stderr)
        sent = json.loads((self.root / 'post/9901.review.json').read_text())
        self.assertEqual(sent['event'], 'COMMENT')
        self.assertIn('event COMMENT,', dry.stdout)

        draft.write_text(f'Reviewed head: `{"b" * 40}` then Reviewed head: `{HEAD}`\nPlanned event: `APPROVE`\n')
        mismatch = self.post(env, '--yes')
        self.assertEqual(mismatch.returncode, 2, mismatch.stdout + mismatch.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())

    def use_the_real_builder(self):
        (self.root / 'review/reports/reviews/tools/build_payload.py').unlink()

    def test_post_yes_refuses_a_payload_the_dry_run_of_this_head_did_not_show(self):
        env = self.post_fixture()
        self.use_the_real_builder()

        def write(body):
            (self.root / 'review/reports/reviews/9901.md').write_text(
                f'Reviewed head: `{HEAD}`\n\n- Planned event: `APPROVE`\n\n**Body (EN, sẽ post):**\n\n{body}\n\n**Vì sao (x):**\n')

        write('shown')
        refused = self.post(env, '--yes')
        self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())
        dry = self.post(env)
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn('shown', dry.stdout)
        pin = (self.root / 'post/9901.approved.sha256').read_text()
        write('never shown')
        refused = self.post(env, '--yes')
        self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())
        self.assertEqual((self.root / 'post/9901.approved.sha256').read_text(), pin, 'a refused payload is not pinned')
        # A dry-run from an older head cannot approve the new head.
        (self.root / 'post/9901.preview').write_text(f'{OLD} 0')
        refused = self.post(env, '--yes')
        self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())

    def test_failed_preview_output_invalidates_earlier_approval(self):
        env = self.post_fixture()
        self.assertEqual(self.post(env).returncode, 0)
        preview = self.root / 'post/9901.preview'
        self.assertTrue(preview.exists())
        read_fd, write_fd = os.pipe()
        os.close(read_fd)
        try:
            result = subprocess.run(
                ['node', '--experimental-strip-types', '--no-warnings', str(self.root / 'engine-src/agent/rvctl.ts'), str(HERE), 'post', POST_URL],
                env={**os.environ, **env}, stdout=write_fd, stderr=subprocess.PIPE, text=True,
            )
        finally:
            os.close(write_fd)
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertFalse(preview.exists())
        self.assertFalse((self.root / 'shared-post/9901.lock').exists())
        refused = self.post(env, '--yes')
        self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())

    def test_a_large_preview_waits_for_a_slow_reader(self):
        env = self.post_fixture()
        (self.root / 'review/reports/reviews/tools/build_payload.py').write_text(
            "import json, os, pathlib\n"
            "post = pathlib.Path(os.environ['POST_DIR'])\n"
            f"(post / '9901.review.json').write_text(json.dumps({{'commit_id': '{HEAD}', 'event': 'COMMENT', 'body': 'x' * 400000}}))\n")
        self.post(env)
        proc = subprocess.Popen(
            ['node', '--experimental-strip-types', '--no-warnings', str(self.root / 'engine-src/agent/rvctl.ts'), str(HERE), 'post', POST_URL],
            env={**os.environ, **env}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        time.sleep(1)
        out, err = proc.communicate(timeout=30)
        self.assertEqual(proc.returncode, 0, err)
        self.assertIn('x' * 400000, out)
        self.assertTrue((self.root / 'post/9901.preview').exists())

    def test_post_preview_is_bound_to_the_repository(self):
        env = self.post_fixture()
        self.assertEqual(self.post(env).returncode, 0)
        pipeline_env = self.root / 'review/reports/reviews/tools/.pipeline-env'
        pipeline_env.write_text('REPO=other/repo\nREVIEWER=me\n')
        refused = self.post(env, '--yes')
        self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())

    def test_post_is_a_dry_run_until_yes_is_given_in_the_button_position(self):
        env = self.post_fixture()
        dry = self.post(env)
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn('dry-run', dry.stdout)
        self.assertFalse((self.root / 'calls.txt').exists())
        sent = self.post(env, '--yes')
        self.assertEqual(sent.returncode, 0, sent.stderr)
        self.assertIn('review=99', sent.stdout)
        self.assertEqual((self.root / 'calls.txt').read_text(), 'SENT\n')
        self.assertFalse((self.root / 'shared-post/9901.lock').exists())

    def test_post_stopped_before_sending_sends_nothing_and_releases_the_lock(self):
        env = self.post_fixture()
        self.assertEqual(self.post(env).returncode, 0)
        seen = self.root / 'review/reports/reviews/tools/seen_from_table.py'
        seen.write_text('import os, signal\nos.kill(os.getppid(), signal.SIGTERM)\n')
        sent = self.post(env, '--yes')
        self.assertEqual(sent.returncode, 1, sent.stdout + sent.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())
        self.assertFalse((self.root / 'shared-post/9901.lock').exists())

    def test_post_refuses_a_second_review_on_the_same_head(self):
        env = self.post_fixture(reviews=[{'user': {'login': 'me'}, 'commit_id': HEAD, 'state': 'APPROVED', 'id': 5}])
        sent = self.post(env, '--yes')
        self.assertNotEqual(sent.returncode, 0)
        self.assertIn('không post trùng', sent.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())

    def test_post_still_refuses_when_the_earlier_review_was_dismissed(self):
        env = self.post_fixture(reviews=[{'user': {'login': 'me'}, 'commit_id': HEAD, 'state': 'DISMISSED', 'id': 5}])
        sent = self.post(env, '--yes')
        self.assertNotEqual(sent.returncode, 0)
        self.assertIn('không post trùng', sent.stderr)
        self.assertFalse((self.root / 'calls.txt').exists())

    def test_post_allows_a_review_on_an_older_head(self):
        env = self.post_fixture(reviews=[{'user': {'login': 'me'}, 'commit_id': OLD, 'state': 'APPROVED', 'id': 5}])
        self.assertEqual(self.post(env).returncode, 0)
        sent = self.post(env, '--yes')
        self.assertEqual(sent.returncode, 0, sent.stderr)
        self.assertEqual((self.root / 'calls.txt').read_text(), 'SENT\n')

    def test_post_refuses_while_another_post_for_the_pr_holds_the_lock(self):
        env = self.post_fixture()
        lock = self.root / 'shared-post/9901.lock'
        lock.mkdir(parents=True)
        for post_dir in ('post', 'other-post'):
            with self.subTest(post_dir=post_dir):
                sent = self.post({**env, 'POST_DIR': str(self.root / post_dir)}, '--yes')
                self.assertNotEqual(sent.returncode, 0)
                self.assertIn('đang được post', sent.stderr)
                self.assertFalse((self.root / 'calls.txt').exists())
                self.assertTrue(lock.exists(), 'the other post still holds its lock')


if __name__ == '__main__':
    unittest.main()
