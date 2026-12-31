import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

HERE = pathlib.Path(__file__).resolve().parents[3] / 'review-pipeline'
NODE_DIR = pathlib.Path(str(shutil.which('node'))).parent
HEAD = 'e008ae0769'
OLD = '6cfa543ec1'


def block(title, body):
    return f'== {title}, 18:00 ICT ==\n{body}\npytest_rc=1\n'


def check_runs(log, head, changed=None, receipts=None):
    with tempfile.TemporaryDirectory() as tmp:
        path = pathlib.Path(tmp) / 'runs.txt'
        path.write_text(log)
        extra = []
        if changed is not None:
            listing = pathlib.Path(tmp) / 'changed.txt'
            listing.write_text('\n'.join(changed))
            extra = ['--changed', str(listing)]
        if receipts is not None:
            directory = pathlib.Path(tmp) / 'integration-runs'
            directory.mkdir()
            for i, receipt in enumerate(receipts):
                (directory / f'{i}.json').write_text(json.dumps(receipt))
            extra += ['--integration-evidence', str(directory)]
        done = subprocess.run([str(HERE / 'rv'), 'check_runs', '--head', head, *extra, str(path)],
                              capture_output=True, text=True)
    return done.returncode, done.stdout


class CheckRunsHead(unittest.TestCase):
    def logs(self, head):
        return (block(f'#1 trial merge {head} (tests)', '9 failed, 600 passed')
                + block(f'#1 the new test file (head {head}) on DEVELOP code', '5 failed, 31 passed')
                + 'only on trial: 0 | only on develop: 0\n')

    def test_log_of_the_current_head_passes(self):
        code, out = check_runs(self.logs(HEAD), HEAD)
        self.assertEqual(code, 0, out)

    def test_log_of_an_older_head_fails_both_head_bound_checks(self):
        code, out = check_runs(self.logs(OLD), HEAD)
        self.assertEqual(code, 1)
        self.assertIn(f'không có khối trial trên head {HEAD}', out)
        self.assertIn(f'có failed > 0 trên head {HEAD}', out)

    def test_old_trial_line_does_not_count_for_the_new_head(self):
        log = self.logs(OLD) + block(f'#1 new test file (head {HEAD}) on DEVELOP code', '5 failed, 31 passed')
        code, out = check_runs(log, HEAD)
        self.assertEqual(code, 1)
        self.assertIn('trial-vs-develop', out)

    def test_a_vietnamese_develop_title_is_not_a_false_fail(self):
        # The agent sometimes titles the develop block in Vietnamese ("test mới chạy trên develop");
        # the gate must still recognise it, or a PR fails a check it actually satisfied.
        log = (block(f'#1 trial merge {HEAD} (tests)', '9 failed, 600 passed')
               + block(f'test mới chạy trên develop, head {HEAD}', '7 failed, 1 passed')
               + 'only on trial: 0 | only on develop: 0\n')
        code, out = check_runs(log, HEAD)
        self.assertEqual(code, 0, out)


class RunTestsWrapper(unittest.TestCase):
    """rv run_tests_rc keeps pytest's rc, absorbs one transient empty run, and never hides a real failure."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rv = pathlib.Path(self.tmp.name)
        tools = self.rv / 'reports' / 'reviews' / 'tools'
        tools.mkdir(parents=True)
        (tools / 'rv').symlink_to(HERE / 'rv')
        self.fake = tools / 'run_pr_tests.sh'
        self.handbook = self.rv / 'HANDBOOK.md'
        self.handbook.write_text('handbook\n')

    def tearDown(self):
        self.tmp.cleanup()

    def write_fake(self, body):
        self.fake.write_text('#!/bin/bash\n' + body)
        self.fake.chmod(0o755)

    def run_rc(self, *args):
        return subprocess.run([str(HERE / 'rv'), 'run_tests_rc', *args],
                              env={**os.environ, 'RV': str(self.rv), 'HANDBOOK': str(self.handbook), 'REVIEW_PIPELINE_HOME': str(self.rv)},
                              capture_output=True, text=True)

    def test_passes_pytest_rc_through(self):
        self.write_fake('echo "8 passed, 5 warnings in 0.86s"\necho "R0::pytest_rc=0"\nexit 0\n')
        r = self.run_rc('20152', 'tests/test_hashtag.py')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('pytest_rc=0', r.stdout)

    def test_retries_once_then_passes(self):
        # First call comes back empty (an infrastructure failure, exit 125); the second has a real result.
        counter = self.rv / 'count'
        self.write_fake(f'''n=$(cat "{counter}" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "{counter}"
if [ "$n" -eq 1 ]; then exit 125; fi
echo "8 passed, 5 warnings in 0.86s"
echo "R0::pytest_rc=0"
exit 0
''')
        r = self.run_rc('20152', 'tests/test_hashtag.py')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('pytest_rc=0', r.stdout)
        self.assertIn('retrying once', r.stderr)
        # The retry notice must not carry the word VOID, or the gate would read a recovered run as void.
        self.assertNotIn('VOID', r.stderr)

    def test_timeout_is_not_retried_and_reports_the_exit_code(self):
        # 124 (timeout) fails the same way twice: no retry, reported VOID with the wrapper's exit code.
        self.write_fake('exit 124\n')
        r = self.run_rc('20152', 'tests/test_hashtag.py')
        self.assertEqual(r.returncode, 3)
        self.assertIn('pytest_rc=VOID', r.stdout)
        self.assertIn('124', r.stdout)
        self.assertNotIn('retrying', r.stderr)

    def test_void_is_recorded_when_the_runner_could_not_record_it(self):
        self.write_fake('exit 127\n')
        stub = self.rv / 'rv-stub'
        argv = self.rv / 'argv'
        stub.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{argv}"\n')
        stub.chmod(0o755)
        env = {**os.environ, 'RV': str(self.rv), 'HANDBOOK': str(self.handbook), 'RV_BIN': str(stub)}
        result = subprocess.run([str(HERE / 'rv'), 'run_tests_rc', '20152'], env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 3)
        args = argv.read_text().splitlines()
        self.assertEqual(args[args.index('--exit') + 1], '3')
        self.assertIn('pytest_rc=VOID', args[args.index('--message') + 1])


    def rows_after(self, *args, **extra_env):
        calls = self.rv / 'calls'
        stub = self.rv / 'rv-stub'
        stub.write_text(f'#!/bin/sh\necho "$@" >> "{calls}"\n')
        stub.chmod(0o755)
        env = {k: v for k, v in os.environ.items() if k != 'K3S_SSH'}
        env.update(RV=str(self.rv), HANDBOOK=str(self.handbook), RV_BIN=str(stub), **extra_env)
        r = subprocess.run([str(HERE / 'rv'), 'run_tests_rc', *args], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertNotIn('retrying', r.stderr)
        return calls.read_text().splitlines()

    def test_a_setup_failure_the_project_runner_did_not_record_gets_a_void_line(self):
        self.write_fake('echo "no worktree" >&2\nexit 1\n')
        rows = self.rows_after('20152')
        self.assertEqual(len(rows), 1, rows)
        self.assertIn('pytest_rc=VOID', rows[0])

    def test_a_setup_failure_the_shared_runner_recorded_is_counted_once_with_its_pr(self):
        worktree = self.rv / '.worktrees' / 'swag-pr-7'
        worktree.mkdir(parents=True)
        rows = self.rows_after(str(worktree), REVIEW_ENV='local')
        self.assertEqual(len(rows), 1, rows)
        self.assertIn('--exit 2 --pr 7 ', rows[0])

    def test_void_is_recorded_when_the_wrapper_is_called_from_inside_the_tools_folder(self):
        self.write_fake('exit 127\n')
        tools = self.fake.parent
        env = {k: v for k, v in os.environ.items() if k != 'RV_BIN'}
        env.update(RV=str(self.rv), HANDBOOK=str(self.handbook), REVIEW_PIPELINE_HOME=str(self.rv))
        result = subprocess.run(['sh', 'rv', 'run_tests_rc', '20152'], cwd=tools, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 3, result.stderr)
        errors = subprocess.run([str(HERE / 'rv'), 'errors', '--json'], env=env, capture_output=True, text=True, check=True).stdout
        self.assertIn('pytest_rc=VOID', errors)


class PrTestsLocal(unittest.TestCase):
    """rv run_pr_tests on the local compose stack, against a fake docker."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        tools = self.root / 'reports' / 'reviews' / 'tools'
        tools.mkdir(parents=True)
        (tools / 'rv').symlink_to(HERE / 'rv')
        (self.root / 'compose.yaml').write_text('services: {}\n')
        self.wt = self.root / 'wt'
        self.wt.mkdir()
        self.bin = self.root / 'bin'
        self.bin.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def run_local(self, docker_cases, **extra_env):
        docker = self.bin / 'docker'
        docker.write_text(f'#!/bin/sh\ncase "$*" in\n{docker_cases}\nesac\n')
        docker.chmod(0o755)
        env = {k: v for k, v in os.environ.items() if k not in ('K3S_SSH', 'RV')}
        env.update(PATH=f'{self.bin}:{os.environ["PATH"]}', REVIEW_ENV='local', RV_BIN='true', **extra_env)
        return subprocess.run([str(self.root / 'reports/reviews/tools/rv'), 'run_pr_tests', str(self.wt)], env=env, capture_output=True, text=True, timeout=60)

    def test_a_stop_sent_while_compose_is_busy_never_starts_the_tests(self):
        # A child spawned and killed at once leaves no other trace, so record the spawn itself.
        started = self.root / 'spawned'
        spy = self.root / 'spy.cjs'
        spy.write_text(f'''const cp = require("node:child_process");
const real = cp.spawn;
cp.spawn = (...args) => {{ require("node:fs").writeFileSync({json.dumps(str(started))}, ""); return real(...args); }};
require("node:module").syncBuiltinESMExports();
''')
        result = self.run_local("""  *"config --format json"*) kill -TERM $PPID; echo '{}' ;;""", NODE_OPTIONS=f'--require {spy}')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertFalse(started.exists())
        self.assertFalse((self.root / 'reports/reviews/.tests.lock').is_symlink())

    def test_output_is_filtered_by_newline_lines_only(self):
        result = self.run_local("""  *" run "*) printf 'assert x\\rWarning\\n1 passed\\n' ;;""")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '1 passed\n')

    def test_a_limit_that_is_not_a_number_stops_before_docker_is_touched(self):
        for name in ('TESTS_LOCK_WAIT', 'TESTS_RUN_TIMEOUT'):
            with self.subTest(name=name):
                result = self.run_local('  *) touch touched ;;', **{name: 'abc'})
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('phải là số', result.stderr)


class PrTestsK3sGuard(unittest.TestCase):
    """rv run_pr_tests must not let an unconfirmed k3s run exit 0 and read as a pass."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        tools = self.root / 'reports' / 'reviews' / 'tools'
        tools.mkdir(parents=True)
        # run_pr_tests resolves REPO from its own location (T/../../..), so the temp root only becomes
        # the repo when the script sits in the deployed reports/reviews/tools layout.
        (tools / 'rv').symlink_to(HERE / 'rv')  # linked, as the extension deploys it
        self.stub = tools / 'k3s.sh'
        self.wt = self.root / 'wt'
        self.wt.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def run_k3s(self, stub_body):
        self.stub.write_text('#!/bin/sh\n' + stub_body)
        self.stub.chmod(0o755)
        return subprocess.run([str(self.root / 'reports' / 'reviews' / 'tools' / 'rv'), 'run_pr_tests', str(self.wt), 'tests/test_hashtag.py'],
                              env={**os.environ, 'K3S_SSH': 'reviewer@node', 'REVIEW_ENV': 'k3s'},
                              capture_output=True, text=True)

    def test_infrastructure_exit_is_recorded_without_changing_the_status(self):
        recorder = self.root / 'record'
        argv = self.root / 'argv'
        recorder.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" >> "{argv}"\n')
        recorder.chmod(0o755)
        # Like the real rv k3s, the stub records its own exit through RV_BIN.
        self.stub.write_text('#!/bin/sh\n"$RV_BIN" record --component k3s\necho "Error: runner unavailable"\nexit "$FAKE_EXIT"\n')
        self.stub.chmod(0o755)
        script = self.root / 'reports/reviews/tools/rv'
        for code in (123, 124, 125):
            with self.subTest(code=code):
                env = {**os.environ, 'K3S_SSH': 'reviewer@node', 'REVIEW_ENV': 'k3s', 'RV_BIN': str(recorder), 'FAKE_EXIT': str(code)}
                result = subprocess.run([str(script), 'run_pr_tests', str(self.wt), 'tests/test_hashtag.py'], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, code)
                args = argv.read_text().splitlines()
                argv.unlink()
                self.assertEqual(args.count('record'), 1, 'one run, one ledger line')
                self.assertEqual(args[args.index('--exit') + 1], str(code))
                self.assertEqual(args[args.index('--message') + 1], 'Error: runner unavailable')

    def test_unconfirmed_k3s_result_exits_125_not_zero(self):
        # rv_k3s comes back with no pytest summary (ssh dropped, pod died): reading that as a pass used to hide the failure.
        r = self.run_k3s('exit 0\n')
        self.assertEqual(r.returncode, 125, r.stderr)
        self.assertIn('UNCONFIRMED RESULT', r.stderr)

    def test_confirmed_k3s_result_exits_zero(self):
        r = self.run_k3s('echo "8 passed, 5 warnings in 0.86s"\nexit 0\n')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn('UNCONFIRMED RESULT', r.stderr)

    def test_a_crash_line_survives_the_tail_of_a_long_run(self):
        noise = ''.join(f'echo "ERROR line {n}"\n' for n in range(40))
        r = self.run_k3s('echo "[gw1] node down: Not properly terminated"\n' + noise + 'echo "1 failed, 8 passed"\nexit 0\n')
        self.assertIn('node down', r.stdout)


class CrashedRuns(unittest.TestCase):
    def logs(self, crash):
        return (block(f'#1 trial merge {HEAD} (tests)', f'{crash}\n1 failed, 600 passed')
                + block(f'#1 new test on develop code, head {HEAD}', '5 failed, 31 passed')
                + 'only on trial: 0\n')

    def test_a_crashed_run_is_not_a_result_even_with_rc_1(self):
        for crash in ("worker 'gw0' crashed while running 'tests/test_a.py::test_a'", '[gw1] node down: Not properly terminated',
                      'Fatal Python error: b_from_handle', 'Segmentation fault (core dumped)'):
            with self.subTest(crash=crash):
                code, out = check_runs(self.logs(crash), HEAD)
                self.assertEqual(code, 1, out)
                self.assertIn('tiến trình test bị crash', out)


class IntegrationSuite(unittest.TestCase):
    CHANGED = ['swag/a.py', 'tests/integration/migration/test_a.py']
    NORMAL = ['tests/integration', '--integration-not-own-services', '-n', 'logical', '--dist', 'loadfile', '--max-worker-restart=0']
    OWN = ['tests/integration', '--integration-own-services', '-n', '0']

    def logs(self):
        return (block(f'#1 trial merge {HEAD} (tests)', '9 passed')
                + block(f'#1 new test on develop code, head {HEAD}', '5 failed, 31 passed')
                + 'only on trial: 0\n')

    def receipt(self, args, head=HEAD, rc='0'):
        return dict(args=args, head=head, rc=rc)

    def test_both_groups_on_head_are_required(self):
        n, o = self.receipt(self.NORMAL), self.receipt(self.OWN, rc='1')
        for receipts in ([], [n], [o], [n, self.receipt(self.OWN, head=OLD)],
                         [n, self.receipt(self.OWN + ['-k', 'x'])],
                         [n, self.receipt(self.OWN, rc='5')],
                         [n, self.receipt(self.OWN[:-1] + ['2'])]):
            with self.subTest(receipts=receipts):
                code, out = check_runs(self.logs(), HEAD, self.CHANGED, receipts)
                self.assertEqual(code, 1, out)
                self.assertRegex(out, r'FAIL +integration-suite')
        code, out = check_runs(self.logs(), HEAD, self.CHANGED, [n, o])
        self.assertEqual(code, 0, out)

    def test_copied_args_and_title_are_not_evidence(self):
        log = self.logs() + block(f'integration suite {HEAD}', '4000 passed\npytest_args=' + ' '.join(self.NORMAL))
        code, out = check_runs(log, HEAD, self.CHANGED)
        self.assertEqual(code, 1, out)
        self.assertIn('integration-suite', out)

    def test_other_prs_are_not_asked_for_it(self):
        code, out = check_runs(self.logs(), HEAD, changed=['swag/a.py', 'tests/test_a.py'])
        self.assertEqual(code, 0, out)
        self.assertNotIn('integration-suite', out)


class IntegrationRunner(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        tools = self.root / 'reports/reviews/tools'
        tools.mkdir(parents=True)
        (tools / 'rv').symlink_to(HERE / 'rv')
        (tools / 'k3s.sh').write_text('#!/bin/sh\nexec sh -c "$5"\n')
        (tools / 'k3s.sh').chmod(0o755)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        python = self.bin / 'python'
        python.write_text('#!/bin/sh\nprintf "R1::arg=%s\\n" "$@"\necho "8 passed"\n')
        python.chmod(0o755)
        self.wt = self.root / '.worktrees/swag-pr-1'
        self.wt.mkdir(parents=True)
        subprocess.run(['git', 'init', '-q', str(self.wt)], check=True)
        subprocess.run(['git', '-C', str(self.wt), '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'test'], check=True)
        self.handbook = self.root / 'handbook'
        self.handbook.write_text('handbook')
        self.env = {**os.environ, 'RV': str(self.root), 'HANDBOOK': str(self.handbook), 'K3S_SSH': 'fake',
                    'REVIEW_ENV': 'k3s', 'PATH': f'{self.bin}:{os.environ["PATH"]}', 'REVIEW_PIPELINE_HOME': str(self.root / 'ledger')}

    def tearDown(self):
        self.tmp.cleanup()

    def run_suite(self, *args):
        return subprocess.run([str(self.root / 'reports/reviews/tools/rv'), 'run_tests_rc', '1', *args], env=self.env, capture_output=True, text=True)

    def test_real_shell_marker_receipts_and_injection(self):
        self.env["WORK"] = str(self.root / "temporary-post-status")
        for args, marker in ((IntegrationSuite.NORMAL, 'not own_services'), (IntegrationSuite.OWN, 'own_services')):
            r = self.run_suite(*args)
            self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
            self.assertIn('R1::arg=' + marker, r.stdout)
            self.assertIn('pytest_args=' + ' '.join(args), r.stdout)
        receipts = list((self.root / 'reports/reviews/evidence/1/gates/integration-runs').glob('*.json'))
        self.assertEqual(len(receipts), 2)
        self.assertEqual({json.loads(p.read_text())['head'] for p in receipts}, {subprocess.check_output(['git', '-C', str(self.wt), 'rev-parse', 'HEAD'], text=True).strip()})
        victim = self.root / 'injected'
        r = self.run_suite('tests/integration', '--integration-own-services', '-n', '0', f'$(touch${{IFS}}{victim})')
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        self.assertFalse(victim.exists())

    def test_real_pytest_selects_complementary_groups(self):
        # Exercise the real shell and pytest, not a string-only command mock.
        try:
            subprocess.run([sys.executable, '-m', 'pytest', '--version'], check=True, capture_output=True)
        except (subprocess.CalledProcessError, FileNotFoundError):
            self.skipTest('pytest is not installed in this interpreter')
        integration = self.wt / 'tests/integration'
        integration.mkdir(parents=True)
        (integration / 'test_groups.py').write_text(
            'import pytest\n'
            'def test_normal(): print("R1::normal")\n'
            '@pytest.mark.own_services\ndef test_own(): print("R1::own")\n')
        (self.wt / 'pytest.ini').write_text('[pytest]\nmarkers =\n    own_services: isolated services\n')
        subprocess.run(['git', '-C', str(self.wt), 'add', '.'], check=True)
        subprocess.run(['git', '-C', str(self.wt), '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixtures'], check=True)
        python = self.bin / 'python'
        python.unlink()
        python.symlink_to(sys.executable)
        stub = self.root / 'reports/reviews/tools/k3s.sh'
        stub.write_text('#!/bin/sh\ncd "$4" || exit 1\nexec sh -c "$5"\n')
        self.env['PYTHONDONTWRITEBYTECODE'] = '1'
        for alias, expected, excluded in (('--integration-not-own-services', 'normal', 'own'),
                                          ('--integration-own-services', 'own', 'normal')):
            with self.subTest(alias=alias):
                result = self.run_suite('tests/integration', alias)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn('R1::' + expected, result.stdout)
                self.assertNotIn('R1::' + excluded, result.stdout)

    def test_configured_worktree_prefix_for_numeric_and_path_targets(self):
        renamed = self.wt.with_name('custom-pr-1')
        self.wt.rename(renamed)
        self.env['WT_PREFIX'] = 'custom-pr-'
        for target in ('1', str(renamed)):
            result = subprocess.run([str(self.root / 'reports/reviews/tools/rv'), 'run_tests_rc', target, *IntegrationSuite.OWN], env=self.env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertEqual(len(list((self.root / 'reports/reviews/evidence/1/gates/integration-runs').glob('*.json'))), 2)

    def test_worktree_changed_during_run_cannot_make_receipt(self):
        stub = self.root / 'reports/reviews/tools/k3s.sh'
        stub.write_text('#!/bin/sh\ntouch "$4/changed.py"\necho "8 passed"\necho "R0::pytest_rc=0"\n')
        result = self.run_suite(*IntegrationSuite.OWN)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertFalse((self.root / 'reports/reviews/evidence/1/gates/integration-runs').exists())

    def test_dirty_and_side_tree_cannot_make_receipt(self):
        (self.wt / 'tests').mkdir()
        (self.wt / 'tests/untracked.py').write_text('modified')
        self.assertEqual(self.run_suite(*IntegrationSuite.OWN).returncode, 0)
        self.assertFalse((self.root / 'reports/reviews/evidence/1/gates/integration-runs').exists())


class DocsOnly(unittest.TestCase):
    def test_a_diff_of_documents_needs_no_test_run(self):
        code, out = check_runs('', HEAD, changed=['docs/dm-migration/30-hide.md', 'README.rst', 'notes.txt'])
        self.assertEqual(code, 0, out)
        self.assertIn('docs-only', out)

    def test_one_code_file_keeps_every_check(self):
        code, out = check_runs('', HEAD, changed=['docs/a.md', 'swag/a.py'])
        self.assertEqual(code, 1)
        self.assertNotIn('docs-only', out)

    def test_a_deploy_file_is_not_a_document(self):
        code, _ = check_runs('', HEAD, changed=['deploy/chat-backfill/README.md', 'deploy/job.yaml'])
        self.assertEqual(code, 1)

    def test_an_empty_change_list_is_not_docs_only(self):
        code, _ = check_runs('', HEAD, changed=[])
        self.assertEqual(code, 1)

    def test_a_pr_that_adds_no_test_is_not_asked_for_a_new_test_on_develop(self):
        code, out = check_runs('', HEAD, changed=['swag/migration/r2/rehearsal.py'])
        self.assertIn('PR không thêm hay đổi file test nào', out)
        self.assertNotIn('RUNS: FAIL   new-tests-on-develop', out)

    def test_a_pr_that_touches_a_test_still_proves_it_fails_on_develop(self):
        code, out = check_runs('', HEAD, changed=['swag/migration/r2/rehearsal.py', 'tests/test_rehearsal.py'])
        self.assertEqual(code, 1, out)
        self.assertIn('RUNS: FAIL   new-tests-on-develop', out)


class ParallelNotes(unittest.TestCase):
    def test_forty_notes_at_once_all_succeed_and_all_land(self):
        with tempfile.TemporaryDirectory() as rv:
            env = {'RV': rv, 'PATH': f'{NODE_DIR}:/usr/bin:/bin'}
            procs = [subprocess.Popen([str(HERE / 'rv'), 'pipeline_step', 'note', '1', '00', '--msg', f'n{i}'],
                                      env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for i in range(40)]
            results = []
            for p in procs:
                _, stderr = p.communicate()
                results.append((p.returncode, stderr))
            work = pathlib.Path(rv, 'reports', 'reviews', 'evidence', '1', 'gates')
            events = [json.loads(line) for line in (work / 'events.jsonl').read_text().splitlines()]
            leftovers = [p.name for p in work.iterdir() if p.name.endswith('.tmp')]
        self.assertEqual([r for r in results if r[0] != 0], [])
        self.assertEqual(len(events), 40)
        self.assertEqual(leftovers, [])



from ts_bridge import TsModule


def step(rv, *args, check=True, env=None):
    done = subprocess.run([str(HERE / 'rv'), 'pipeline_step', *args],
                          env={'RV': rv, 'PATH': f'{NODE_DIR}:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1', 'REVIEW_PIPELINE_HOME': rv, **(env or {})}, capture_output=True, text=True)
    if check:
        assert done.returncode == 0, done.stderr
    return done


def begin(rv, pr, *flags):
    done = step(rv, 'begin', pr, '--no-open', *flags, check=False)
    return done, (json.loads(done.stdout.strip().splitlines()[-1]) if done.returncode == 0 else None)


def gates(rv, pr):
    return pathlib.Path(rv, 'reports', 'reviews', 'evidence', pr, 'gates')


def title(rv, pr):
    port = int(gates(rv, pr).joinpath('ui.port').read_text())
    with urllib.request.urlopen(f'http://127.0.0.1:{port}/', timeout=3) as page:
        return page.read().decode().split('<title>')[1].split('</title>')[0]


class Session(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rv = self.tmp.name
        self.sleepers = []

    def tearDown(self):
        for pr in ('1', '2'):
            step(self.rv, 'stop', pr, check=False)
        for proc in self.sleepers:
            proc.kill()
        self.tmp.cleanup()

    def sleeper(self):
        proc = subprocess.Popen(['sleep', '300'])
        self.sleepers.append(proc)
        return proc.pid


class Resume(Session):
    def test_second_begin_keeps_the_progress_and_names_the_next_step(self):
        begin(self.rv, '1')
        step(self.rv, 'start', '1', '00')
        _, first = begin(self.rv, '1')
        assert first is not None
        self.assertTrue(first['resumed'])
        self.assertEqual(first['next'], '00')
        events = gates(self.rv, '1') / 'events.jsonl'
        self.assertEqual([e['state'] for e in map(json.loads, events.read_text().splitlines())], ['begin', 'start', 'resume'])
        self.assertEqual([p.name for p in gates(self.rv, '1').glob('events-*')], [])

    def test_restart_archives_the_old_progress(self):
        begin(self.rv, '1')
        step(self.rv, 'start', '1', '00')
        _, fresh = begin(self.rv, '1', '--restart')
        assert fresh is not None
        self.assertFalse(fresh['resumed'])
        self.assertEqual(len(list(gates(self.rv, '1').glob('events-*'))), 1)

    def test_a_finished_review_starts_fresh_without_a_flag(self):
        begin(self.rv, '1')
        step(self.rv, 'end', '1')
        _, again = begin(self.rv, '1')
        assert again is not None
        self.assertFalse(again['resumed'])


class Owner(Session):
    def test_second_live_owner_is_refused_and_takeover_gets_through(self):
        mine, theirs = self.sleeper(), self.sleeper()
        self.assertEqual(begin(self.rv, '1', '--owner', str(mine))[0].returncode, 0)
        refused, _ = begin(self.rv, '1', '--owner', str(theirs))
        self.assertEqual(refused.returncode, 3)
        self.assertIn(f'tiến trình pi {mine}', refused.stderr)
        self.assertEqual(len((gates(self.rv, '1') / 'events.jsonl').read_text().splitlines()), 1)
        taken, data = begin(self.rv, '1', '--owner', str(theirs), '--takeover')
        self.assertEqual(taken.returncode, 0)
        assert data is not None
        self.assertTrue(data['resumed'])

    def test_a_finished_review_does_not_hold_the_lock(self):
        mine, theirs = self.sleeper(), self.sleeper()
        begin(self.rv, '1', '--owner', str(mine))
        step(self.rv, 'end', '1')
        done, data = begin(self.rv, '1', '--owner', str(theirs))
        self.assertEqual(done.returncode, 0, done.stderr)
        assert data is not None
        self.assertFalse(data['resumed'])
        self.assertEqual((gates(self.rv, '1') / 'owner').read_text(), str(theirs))

    def test_a_dead_owner_does_not_block(self):
        dead = subprocess.Popen(['true'])
        dead.wait()
        begin(self.rv, '1', '--owner', str(dead.pid))
        done, data = begin(self.rv, '1', '--owner', str(self.sleeper()))
        self.assertEqual(done.returncode, 0)
        assert data is not None
        self.assertTrue(data['resumed'])


class OrcaPane(Session):
    def test_every_event_records_the_orca_pane_it_ran_in_and_without_orca_leaves_it_alone(self):
        pane = gates(self.rv, '1') / 'orca_pane'
        step(self.rv, 'begin', '1', '--no-open', env={'ORCA_PANE_KEY': 'tabA:leafA'})
        self.assertEqual(pane.read_text(), 'tabA:leafA')
        step(self.rv, 'note', '1', '00', '--msg', 'x', env={'ORCA_PANE_KEY': 'tabB:leafB'})
        self.assertEqual(pane.read_text(), 'tabB:leafB', 'a pi restarted in another pane takes the review over')
        step(self.rv, 'note', '1', '00', '--msg', 'y')
        self.assertEqual(pane.read_text(), 'tabB:leafB')

    def test_no_pane_file_outside_orca(self):
        step(self.rv, 'begin', '1', '--no-open')
        self.assertFalse((gates(self.rv, '1') / 'orca_pane').exists())


class Server(Session):
    def test_two_reviews_started_at_once_each_get_their_own_page(self):
        for _ in range(4):
            procs = [subprocess.Popen([str(HERE / 'rv'), 'pipeline_step', 'begin', pr, '--no-open'],
                                      env={'RV': self.rv, 'PATH': f'{NODE_DIR}:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1'}, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                     for pr in ('1', '2')]
            for proc in procs:
                proc.communicate()
            self.assertEqual([proc.returncode for proc in procs], [0, 0])
            self.assertEqual((title(self.rv, '1'), title(self.rv, '2')), ('Review #1', 'Review #2'))
            ports = {gates(self.rv, pr).joinpath('ui.port').read_text() for pr in ('1', '2')}
            self.assertEqual(len(ports), 2)
            for pr in ('1', '2'):
                step(self.rv, 'stop', pr)
                step(self.rv, 'end', pr)
                (gates(self.rv, pr) / 'events.jsonl').unlink()

    def test_two_begins_for_the_same_review_at_once_start_one_server(self):
        for _ in range(4):
            procs = [subprocess.Popen([str(HERE / 'rv'), 'pipeline_step', 'begin', '1', '--no-open'],
                                      env={'RV': self.rv, 'PATH': f'{NODE_DIR}:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1'}, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                     for _ in range(2)]
            for proc in procs:
                proc.communicate()
            self.assertEqual([proc.returncode for proc in procs], [0, 0])
            servers = [line for line in subprocess.run(['ps', '-axo', 'command='], capture_output=True, text=True).stdout.splitlines()
                       if re.search(r'pipeline_ui\.(py|ts) 1 --work', line) and self.rv in line]
            self.assertEqual(len(servers), 1, servers)
            step(self.rv, 'stop', '1')
            step(self.rv, 'end', '1')
            (gates(self.rv, '1') / 'events.jsonl').unlink()

    def test_stop_leaves_an_unrelated_process_alone(self):
        victim = self.sleeper()
        begin(self.rv, '1')
        step(self.rv, 'stop', '1')
        gates(self.rv, '1').joinpath('ui.pid').write_text(str(victim))
        out = step(self.rv, 'stop', '1').stdout
        self.assertIn('không phải server UI', out)
        time.sleep(0.2)
        self.assertEqual(subprocess.run(['kill', '-0', str(victim)]).returncode, 0)

    def test_a_dead_server_comes_back_on_the_next_note(self):
        begin(self.rv, '1')
        step(self.rv, 'start', '1', '00')
        subprocess.run(['kill', '-9', gates(self.rv, '1').joinpath('ui.pid').read_text()])
        time.sleep(0.3)
        step(self.rv, 'note', '1', '00', '--msg', 'sau khi chết')
        self.assertEqual(title(self.rv, '1'), 'Review #1')


class WaitingStep(Session):
    def seed(self, verdicts):
        work = gates(self.rv, '1')
        work.mkdir(parents=True, exist_ok=True)
        now = time.time() - 600
        events = [{'ts': now, 'step': '-', 'state': 'begin', 'msg': ''}]
        for index, (num, verdict) in enumerate(verdicts):
            events.append({'ts': now + index, 'step': num, 'state': 'start', 'msg': ''})
            events.append({'ts': now + index + 0.5, 'step': num, 'state': 'done', 'verdict': verdict, 'items': []})
        (work / 'events.jsonl').write_text(''.join(json.dumps(e) + '\n' for e in events))

    def test_manual_step_is_next_and_waiting_not_done(self):
        self.seed([(n, 'pass') for n in ('00', '01', '02', '03', '04')] + [('05', 'manual')])
        _, data = begin(self.rv, '1')
        assert data is not None
        self.assertEqual(data['done'], ['00', '01', '02', '03', '04'])
        self.assertEqual((data['next'], data['waiting']), ('05', '05'))

    def test_a_gap_before_the_manual_step_is_next_and_nothing_waits(self):
        self.seed([('00', 'pass'), ('01', 'pass'), ('05', 'manual')])
        _, data = begin(self.rv, '1')
        assert data is not None
        self.assertEqual(data['done'], ['00', '01'])
        self.assertEqual((data['next'], data['waiting']), ('02', None))

    def test_a_fresh_begin_has_nothing_waiting(self):
        _, data = begin(self.rv, '1')
        assert data is not None
        self.assertEqual((data['next'], data['waiting'], data['done']), ('00', None, []))


class StackedBase(unittest.TestCase):
    """rv gate_intake against a fake gh: the base of a stacked PR is the head ref of the parent PR named in its description."""

    FAKE_GH = """#!/usr/bin/env python3
import os, sys
a = sys.argv[1:]
if a[:2] == ['auth', 'token']:
    if os.environ.get('NO_TOKEN'):
        sys.exit(1)
    print('token')
elif 'pulls/9' in a[1] and '.base.ref' in ' '.join(a):
    print('open false null Sotatek-X ' + os.environ['FAKE_HEAD'] + ' ' + os.environ['FAKE_BASE'])
elif a[1].endswith('pulls/9') and '.body' in a:
    print(os.environ['FAKE_BODY'])
elif a[1].endswith('pulls/5'):
    print(os.environ.get('FAKE_PARENT_REF', ''))
elif 'branches/develop' in a[1]:
    print(os.environ['FAKE_HEAD'])
elif 'issues/9' in a[1]:
    print('type/feature')
"""

    def run_gate(self, base, body, parent_ref, work=None, edit=None, default_wt=False, status=False, extra_env=None, script_dir=None):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            repo = tmp / 'repo'
            repo.mkdir()
            git = lambda *args: subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True, check=True).stdout.strip()
            git('init', '-q')
            (repo / 'a.py').write_text('x = 1\n')
            git('add', 'a.py')
            git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x')
            head = git('rev-parse', 'HEAD')
            git('update-ref', 'refs/remotes/pr/9', head)
            git('update-ref', 'refs/remotes/origin/develop', head)
            if edit:
                edit(repo)
            if default_wt:
                git('worktree', 'add', '-q', '--detach', str(repo / '.worktrees' / 'wt-9'), head)
            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            (bin_dir / 'gh').write_text(self.FAKE_GH)
            (bin_dir / 'gh').chmod(0o755)
            handbook = tmp / 'handbook.md'
            handbook.write_text('x')
            env = {'PATH': f'{bin_dir}:{pathlib.Path(sys.executable).parent}:{NODE_DIR}:/usr/bin:/bin', 'RV': str(repo),
                   'HANDBOOK': str(handbook), 'REVIEWER': 'r', 'REPO': 'o/r',
                   'WT_PREFIX': 'wt-', 'FAKE_HEAD': head, 'FAKE_BASE': base, 'FAKE_BODY': body, 'FAKE_PARENT_REF': parent_ref,
                   **({'WORK': str(work)} if work else {}), **(extra_env or {})}
            if status:
                env.setdefault('GATES', '00')
                (repo / 'reports/reviews').mkdir(parents=True, exist_ok=True)
                (repo / 'reports/reviews/9.md').write_text('draft\n')
            script = 'pipeline_status' if status else 'gate_intake'
            args = [] if default_wt or status else [str(repo)]
            done = subprocess.run([str((script_dir or HERE) / 'rv'), script, '9', *args], capture_output=True, text=True, env=env)
        return done.returncode, done.stdout

    def test_no_reviewer_token_aborts_instead_of_reading_as_the_active_gh_account(self):
        code, out = self.run_gate('develop', '## PR Dependencies\n- None\n', '', extra_env={'NO_TOKEN': '1'})
        self.assertEqual((code, out), (2, 'INTAKE: ABORT no token\n'))

    def test_the_gate_runner_aborts_without_a_reviewer_token_before_any_gate(self):
        code, out = self.run_gate('develop', '## PR Dependencies\n- None\n', '', default_wt=True, status=True, extra_env={'NO_TOKEN': '1'})
        self.assertEqual(code, 2, out)
        self.assertNotIn('intake', out)

    def test_the_worktree_defaults_to_the_review_checkouts_worktrees_dir(self):
        code, out = self.run_gate('develop', '## PR Dependencies\n- None\n', '', default_wt=True)
        self.assertRegex(out, r'PASS +worktree .*/repo/\.worktrees/wt-9 HEAD=[0-9a-f]{10}')

    def test_pipeline_status_finds_the_worktree_created_by_git(self):
        code, out = self.run_gate('develop', '## PR Dependencies\n- None\n', '', default_wt=True, status=True)
        self.assertEqual(code, 0, out)
        self.assertRegex(out, r'00 +intake +PASS')

    def map_edit(self, repo):
        head = subprocess.run(['git', '-C', str(repo), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
        directory = repo / 'reports' / 'reviews' / 'evidence' / '9'
        directory.mkdir(parents=True)
        (directory / 'impact-map.txt').write_text(f'# Impact map {head[:10]}..{head[:10]}\n## one\n')

    def test_gate_02_without_trigger_survives_empty_required_on_macos_bash(self):
        code, out = self.run_gate('develop', '## PR Dependencies\n- None\n', '', default_wt=True, status=True,
                                  edit=self.map_edit, extra_env={'GATES': '02', 'IMPACT_SECTIONS': '1'})
        self.assertEqual(code, 0, out)
        self.assertRegex(out, r'02 +impact-map +PASS')

    def test_gate_02_in_a_tools_folder_without_the_consumer_impact_guide_still_runs_the_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            overlay = pathlib.Path(tmp)
            for item in HERE.iterdir():
                if item.is_file() and item.name != 'consumer-impact.md':
                    (overlay / item.name).symlink_to(item)
            code, out = self.run_gate('develop', 'Fix Link pagination', '', default_wt=True, status=True, edit=self.map_edit,
                                      extra_env={'GATES': '02', 'IMPACT_SECTIONS': '1'}, script_dir=overlay)
        self.assertEqual(code, 1, out)
        self.assertIn('CONSUMER: FAIL', out)
        self.assertNotRegex(out, r'02 +impact-map +ABORT')

    def trigger_step(self, scanner):
        with tempfile.TemporaryDirectory() as tmp:
            overlay = pathlib.Path(tmp)
            for item in HERE.iterdir():
                (overlay / item.name).symlink_to(item)
            (overlay / 'scan_triggers.py').write_text(scanner)
            work = overlay / 'work'
            work.mkdir()
            code, _ = self.run_gate('develop', '## PR Dependencies\n- None\n', '', work=work, default_wt=True,
                                    status=True, extra_env={'GATES': '04'}, script_dir=overlay)
            rows = work / 'triggers.tsv'
            return code, rows.read_text() if rows.exists() else ''

    def test_a_project_scanner_override_in_the_tools_folder_still_runs(self):
        _, rows = self.trigger_step('print("PROJECT_OVERRIDE")\n')
        self.assertEqual(rows, 'PROJECT_OVERRIDE\n')

    def test_a_scanner_that_exits_zero_without_output_stops_the_run(self):
        code, _ = self.trigger_step('')
        self.assertEqual(code, 2)

    def manifest_edit(self, repo):
        self.map_edit(repo)
        head = subprocess.run(['git', '-C', str(repo), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
        reason = 'The contract is unchanged, nothing about it moves; see a.py:1 for the only code here'
        (repo / 'reports' / 'reviews' / 'evidence' / '9' / 'consumer-impact.json').write_text(json.dumps(
            {'producer_head': head, 'discovery': 'read the description and the diff for contract terms', 'not_applicable': reason}))

    def test_gate_02_not_applicable_must_cite_a_file_the_pr_changes(self):
        code, out = self.run_gate('develop', 'Fix Link pagination', '', default_wt=True, status=True,
                                  edit=self.manifest_edit, extra_env={'GATES': '02', 'IMPACT_SECTIONS': '1'})
        self.assertEqual(code, 1, out)
        self.assertIn('file the PR changes', out)

    def test_gate_02_description_contract_trigger_requires_manifest(self):
        code, out = self.run_gate('develop', 'Fix Link pagination', '', default_wt=True, status=True,
                                  edit=self.map_edit, extra_env={'GATES': '02', 'IMPACT_SECTIONS': '1'})
        self.assertEqual(code, 1, out)
        self.assertRegex(out, r'02 +impact-map +FAIL')
        self.assertIn('CONSUMER: FAIL', out)

    def test_the_head_it_saw_is_recorded_for_the_later_steps(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = pathlib.Path(tmp) / 'gates'
            self.run_gate('develop', '', '', work)
            self.assertRegex((work / 'head.sha').read_text(), r'^[0-9a-f]{40}\n$')

    def test_a_failed_intake_keeps_the_head_it_recorded_before(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = pathlib.Path(tmp) / 'gates'
            work.mkdir()
            (work / 'head.sha').write_text('a' * 40 + '\n')
            code, _ = self.run_gate('feat/parent', '## PR Dependencies\n- None\n', '', work)
            self.assertEqual(code, 1)
            self.assertEqual((work / 'head.sha').read_text(), 'a' * 40 + '\n')
            self.assertFalse((work / 'reuse-head.sha').exists())

    def test_the_head_before_a_move_is_kept_once_across_later_intakes(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = pathlib.Path(tmp) / 'gates'
            work.mkdir()
            before = 'a' * 40 + '\n'
            (work / 'head.sha').write_text(before)
            for _ in range(2):
                code, out = self.run_gate('develop', '## PR Dependencies\n- None\n', '', work)
                self.assertEqual(code, 0, out)
                self.assertEqual((work / 'reuse-head.sha').read_text(), before)
                self.assertNotEqual((work / 'head.sha').read_text(), before)

    def test_develop_passes(self):
        code, out = self.run_gate('develop', '## PR Dependencies\n- None\n', '')
        self.assertIn('PASS   base=develop', out)

    def test_a_parent_pr_branch_named_in_the_dependencies_passes(self):
        code, out = self.run_gate('feat/parent', '## PR Dependencies\n- #5\n\n## Description\nx', 'feat/parent')
        self.assertIn('PASS   base=feat/parent (stacked on open #5', out)

    def test_a_branch_nobody_named_fails(self):
        code, out = self.run_gate('feat/parent', '## PR Dependencies\n- None\n\n## Description\nx', 'feat/parent')
        self.assertIn('FAIL   base=feat/parent', out)
        self.assertEqual(code, 1)

    def test_a_named_parent_with_a_different_head_ref_fails(self):
        code, out = self.run_gate('feat/parent', '## PR Dependencies\n- #5\n', 'feat/other')
        self.assertIn('FAIL   base=feat/parent', out)

    def test_a_closed_parent_fails(self):
        code, out = self.run_gate('feat/parent', '## PR Dependencies\n- #5\n', '')
        self.assertIn('FAIL   base=feat/parent', out)

    def test_a_pr_mentioned_after_the_dependencies_section_does_not_count(self):
        code, out = self.run_gate('feat/parent', '## PR Dependencies\n- None\n\n## Description\nfollows #5', 'feat/parent')
        self.assertIn('FAIL   base=feat/parent', out)

    def test_a_clean_review_clone_passes(self):
        code, out = self.run_gate('develop', '', '')
        self.assertIn('PASS   review clone', out)

    def test_a_modified_tracked_file_in_the_review_clone_fails(self):
        code, out = self.run_gate('develop', '', '', edit=lambda repo: (repo / 'a.py').write_text('x = [1,\n  2]\n'))
        self.assertIn('FAIL   review clone', out)
        self.assertIn('a.py', out)
        self.assertEqual(code, 1)

    def test_a_staged_change_in_the_review_clone_fails(self):
        def stage(repo):
            (repo / 'a.py').write_text('x = [1,\n  2]\n')
            subprocess.run(['git', '-C', str(repo), 'add', 'a.py'], check=True)
        code, out = self.run_gate('develop', '', '', edit=stage)
        self.assertIn('FAIL   review clone', out)

    def test_an_untracked_file_in_the_review_clone_does_not_fail(self):
        code, out = self.run_gate('develop', '', '', edit=lambda repo: (repo / 'draft.md').write_text('x'))
        self.assertIn('PASS   review clone', out)


class HeadMoved(unittest.TestCase):
    """The author pushes while a runner works: later steps stop instead of judging a head nobody reviewed."""

    FAKE_GH = """#!/bin/sh
case "$1" in
  auth) echo token ;;
  api) [ -z "$FAKE_GH_DOWN" ] || exit 1; echo "$FAKE_HEAD" ;;
esac
"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rv = self.tmp.name
        bin_dir = pathlib.Path(self.rv, 'bin')
        bin_dir.mkdir()
        (bin_dir / 'gh').write_text(self.FAKE_GH)
        (bin_dir / 'gh').chmod(0o755)
        self.work = gates(self.rv, '9')
        self.work.mkdir(parents=True)

    def tearDown(self):
        self.tmp.cleanup()

    def run_step(self, action, step_no, now_head, down=False):
        env = {'RV': self.rv, 'PATH': f'{self.rv}/bin:{NODE_DIR}:/usr/bin:/bin', 'REPO': 'o/r', 'REVIEWER': 'r', 'FAKE_HEAD': now_head,
               'PYTHONDONTWRITEBYTECODE': '1', **({'FAKE_GH_DOWN': '1'} if down else {})}
        return subprocess.run([str(HERE / 'rv'), 'pipeline_step', action, '9', step_no], env=env, capture_output=True, text=True)

    def test_a_step_after_00_stops_when_github_has_a_newer_head(self):
        (self.work / 'head.sha').write_text('a' * 40 + '\n')
        done = self.run_step('start', '01', 'b' * 40)
        self.assertEqual(done.returncode, 5)
        self.assertIn('HEAD_MOVED', done.stderr)
        self.assertIn('aaaaaaaaaa', done.stderr)
        self.assertEqual(json.loads((self.work / 'events.jsonl').read_text().splitlines()[-1])['state'], 'note')

    def script(self, name, *args, without=()):
        env = {'RV': self.rv, 'PATH': f'{self.rv}/bin:{NODE_DIR}:/usr/bin:/bin', 'REPO': 'o/r', 'REVIEWER': 'r', 'FAKE_HEAD': ''}
        env = {k: v for k, v in env.items() if k not in without}
        return subprocess.run([str(HERE / 'rv'), name, '9', *args], env=env, capture_output=True, text=True)

    def test_a_head_check_without_a_reviewer_says_nothing(self):
        (self.work / 'head.sha').write_text('a' * 40 + '\n')
        done = self.script('check_head', without=('REVIEWER',))
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, '', ''))

    def test_a_pr_without_comments_lists_nothing(self):
        for mode in (['--ids'], []):
            done = self.script('comments_seen', *mode)
            self.assertEqual((done.returncode, done.stdout), (0, ''), done.stderr)

    def test_a_crash_is_not_reported_as_unseen_comments(self):
        seen = pathlib.Path(self.rv, 'seen')
        seen.write_text('')
        seen.chmod(0)
        done = self.script('comments_seen', '--unseen', str(seen))
        self.assertEqual(done.returncode, 2, done.stderr)

    def test_done_stops_too_so_a_gate_does_not_pass_on_the_old_head(self):
        (self.work / 'head.sha').write_text('a' * 40 + '\n')
        self.assertEqual(self.run_step('done', '03', 'b' * 40).returncode, 5)

    def test_the_same_head_lets_the_step_run(self):
        (self.work / 'head.sha').write_text('a' * 40 + '\n')
        self.assertEqual(self.run_step('start', '01', 'a' * 40).returncode, 0)

    def test_step_00_is_how_a_review_takes_the_new_head_so_it_is_never_stopped(self):
        (self.work / 'head.sha').write_text('a' * 40 + '\n')
        self.assertEqual(self.run_step('start', '00', 'b' * 40).returncode, 0)

    def test_no_recorded_head_or_a_github_that_does_not_answer_does_not_stop_the_review(self):
        self.assertEqual(self.run_step('start', '01', 'b' * 40).returncode, 0)
        (self.work / 'head.sha').write_text('a' * 40 + '\n')
        self.assertEqual(self.run_step('start', '01', 'b' * 40, down=True).returncode, 0)


class LedgerHook(unittest.TestCase):
    """Every ABORT and every gate that did not run is reported to `rv record`; a broken recorder never changes the verdict."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rv = self.tmp.name
        self.tools = pathlib.Path(self.rv, 'tools')
        self.tools.mkdir()
        for item in HERE.iterdir():
            if item.is_file() and (item.suffix == '.md' or item.name == 'rv'):
                (self.tools / item.name).symlink_to(item)
        self.argv = pathlib.Path(self.rv, 'argv.txt')

    def tearDown(self):
        self.tmp.cleanup()

    def fake(self, name, body):
        path = self.tools / name
        path.unlink(missing_ok=True)
        path.write_text('#!/bin/sh\n' + body)
        path.chmod(0o755)
        return path

    def done(self, step_no='00', recorder='printf "%s\\n" "$@" > "$ARGV_OUT"\n'):
        stub = self.fake('rv_stub', recorder)
        env = {'RV': self.rv, 'PATH': f'{NODE_DIR}:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1', 'RV_BIN': str(stub), 'ARGV_OUT': str(self.argv)}
        return subprocess.run([str(self.tools / 'rv'), 'pipeline_step', 'done', '1', step_no], env=env, capture_output=True, text=True)

    def test_abort_item_is_recorded_with_step_and_pr(self):
        self.fake('pipeline_status.sh', 'echo "boom" >&2\nexit 2\n')
        gates(self.rv, '1').mkdir(parents=True)
        gates(self.rv, '1').joinpath('head.sha').write_text('a' * 40 + '\n')
        result = self.done()
        self.assertEqual(result.returncode, 10, result.stderr)
        argv = self.argv.read_text().splitlines()
        self.assertEqual(argv[:1], ['record'])
        for pair in (('--step', '00'), ('--pr', '1'), ('--component', 'gate'), ('--head', 'a' * 40), ('--message', 'ABORT: rv pipeline_status dừng với exit 2: boom')):
            self.assertEqual(argv[argv.index(pair[0]) + 1], pair[1], pair)

    def test_an_early_abort_is_recorded_here_and_the_gate_script_is_told_not_to(self):
        self.fake('pipeline_status.sh', 'echo "${CALLER_RECORDS:-unset}" > "$ARGV_OUT.env"\necho "ABORT: worktree /x chưa có. Tạo bằng: y" >&2\nexit 2\n')
        self.done()
        self.assertEqual(pathlib.Path(f'{self.argv}.env').read_text().strip(), '1')
        self.assertIn('worktree /x chưa có', self.argv.read_text())

    def test_a_gate_that_broke_without_a_fail_line_is_recorded_with_its_last_log_line(self):
        self.fake('pipeline_status.sh', 'printf "%s\\n" "gate_intake.sh: Permission denied" > "$WORK/00-intake.log"\necho "00 intake FAIL rc=126"\nexit 1\n')
        gates(self.rv, '1').mkdir(parents=True)
        result = self.done()
        self.assertEqual(result.returncode, 10, result.stderr)
        argv = self.argv.read_text().splitlines()
        self.assertTrue(argv[argv.index('--message') + 1].endswith(': gate_intake.sh: Permission denied'), argv)

    def test_a_gate_that_did_not_run_is_recorded(self):
        self.fake('pipeline_status.sh', 'echo "02 impact PASS rc=0"\nexit 0\n')
        self.done('02')
        self.assertIn('gate của bước này không chạy, không có log', self.argv.read_text())

    def test_abort_from_intake_is_recorded_when_it_blocks_a_later_step(self):
        self.fake('pipeline_status.sh', 'echo "00 intake ABORT rc=2"\necho "02 impact PASS rc=0"\nexit 1\n')
        work = gates(self.rv, '1')
        work.mkdir(parents=True)
        (work / '00-intake.log').write_text('INTAKE: ABORT worktree unavailable\n')
        (work / '02-impact-map.log').write_text('IMPACT: PASS ok\n')
        result = self.done('02')
        self.assertEqual(result.returncode, 10, result.stderr)
        self.assertIn('worktree unavailable', self.argv.read_text())

    def test_unreadable_head_does_not_change_the_verdict(self):
        self.fake('pipeline_status.sh', 'echo "boom" >&2\nexit 2\n')
        gates(self.rv, '1').mkdir(parents=True)
        head = gates(self.rv, '1') / 'head.sha'
        head.write_text('a' * 40 + '\n')
        head.chmod(0)
        result = self.done()
        self.assertEqual(result.returncode, 10, result.stderr)
        self.assertIn('VERDICT bước 00', result.stdout)

    def test_a_failing_stub_binary_does_not_change_the_verdict(self):
        self.fake('pipeline_status.sh', 'echo "boom" >&2\nexit 2\n')
        recorded = self.done()
        broken = self.done(recorder='exit 9\n')
        missing = subprocess.run([str(self.tools / 'rv'), 'pipeline_step', 'done', '1', '00'],
                                 env={'RV': self.rv, 'PATH': f'{NODE_DIR}:/usr/bin:/bin', 'PYTHONDONTWRITEBYTECODE': '1', 'RV_BIN': f'{self.rv}/no-such-rv'}, capture_output=True, text=True)
        self.assertEqual((recorded.returncode, broken.returncode, missing.returncode), (10, 10, 10))
        self.assertEqual(broken.stdout, recorded.stdout)
        self.assertEqual(missing.stdout, recorded.stdout)


class MissingWorktreeAndSkippedAfterPost(unittest.TestCase):
    """A missing worktree names the command that creates it, and gate 07 says why it did not run instead of leaving no log."""

    FAKE_GH = StackedBase.FAKE_GH
    run_gate = StackedBase.run_gate
    REASON = 'gate 07 không chạy vì draft chưa có dòng "- Trạng thái: **đã post"'

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.calls = self.dir / 'calls.txt'
        self.work = self.dir / 'work'
        self.stub = self.dir / 'rv-stub'
        self.stub.write_text(f'#!/bin/sh\nprintf "%s|" "$@" >> "{self.calls}"\necho >> "{self.calls}"\n')
        self.stub.chmod(0o755)

    def tearDown(self):
        self.tmp.cleanup()

    def recorded(self):
        return self.calls.read_text().splitlines() if self.calls.exists() else []

    def status_without_worktree(self, **extra):
        handbook = self.dir / 'handbook.md'
        handbook.write_text('x')
        env = {'PATH': f'{NODE_DIR}:/usr/bin:/bin', 'RV': str(self.dir), 'HANDBOOK': str(handbook), 'REVIEWER': 'r', 'REPO': 'o/r', 'WT_PREFIX': 'wt-',
               'RV_BIN': str(self.stub), **extra}
        return subprocess.run([str(HERE / 'rv'), 'pipeline_status', '9'], capture_output=True, text=True, env=env)

    def after(self, **extra):
        return self.run_gate('develop', '## PR Dependencies\n- None\n', '', work=self.work, default_wt=True, status=True,
                             extra_env={'GATES': '00 07', 'RV_BIN': str(self.stub), **extra})

    def test_missing_worktree_aborts_with_the_command_to_create_it(self):
        done = self.status_without_worktree()
        self.assertEqual(done.returncode, 2, done.stderr)
        wt = f'{self.dir}/.worktrees/wt-9'
        self.assertIn(f'ABORT: worktree {wt} chưa có', done.stderr)
        self.assertIn(f'git -C {self.dir} worktree add {wt} refs/remotes/pr/9', done.stderr)
        self.assertIn(f'git -C {self.dir} fetch origin +pull/9/head:refs/remotes/pr/9', done.stderr)
        [call] = self.recorded()
        self.assertIn(f'--message|ABORT: worktree {wt} chưa có', call)
        self.assertIn('--exit|2|', call)

    def test_a_caller_that_records_the_abort_itself_gets_no_second_line(self):
        done = self.status_without_worktree(CALLER_RECORDS='1')
        self.assertEqual(done.returncode, 2, done.stderr)
        self.assertEqual(self.recorded(), [])

    def test_step_07_without_the_posted_marker_fails_with_the_reason_not_no_log(self):
        code, out = self.after(ONLY='00 07')
        self.assertEqual(code, 1, out)
        self.assertRegex(out, r'07 +after +FAIL')
        self.assertIn(self.REASON, (self.work / '07-after.log').read_text())
        ui = TsModule('pipeline_ui', 'src')
        items = ui.collect(str(self.work), ui.row_states(out))['07'] or []
        self.assertEqual([i['st'] for i in items], ['FAIL'])
        self.assertTrue(items[0]['msg'].startswith(self.REASON), items[0]['msg'])
        [call] = self.recorded()
        self.assertIn(f"--step|07|--message|{items[0]['msg']}|", call)

    def test_full_status_without_ONLY_still_skips_07_quietly(self):
        code, out = self.after()
        self.assertNotRegex(out, r'07 +after')
        self.assertFalse((self.work / '07-after.log').exists())
        self.assertEqual(self.recorded(), [])

    def test_a_posted_draft_still_runs_after_post(self):
        draft = self.dir / 'posted.md'
        draft.write_text('- Trạng thái: **đã post**\n')
        code, out = self.after(ONLY='07', DRAFT=str(draft))
        self.assertRegex(out, r'07 +after')
        self.assertNotIn(self.REASON, (self.work / '07-after.log').read_text())


class ScanTs:
    def call(self, name, *args):
        script = ("import * as scan from './scan_triggers.ts';"
                  "const r = await scan[process.argv[1]](...process.argv.slice(2));"
                  "console.log(JSON.stringify(r instanceof Set ? [...r] : r));")
        out = subprocess.run(['node', '--input-type=module', '-e', script, name, *args], cwd=HERE / 'src/scan', capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def value_origins(self, root, base, head):
        return self.call('valueOrigins', root, base, head)

    def reads(self, text):
        return set(self.call('reads', text))


class ValueOrigin(unittest.TestCase):
    """scan_triggers VALUE_ORIGIN and check_draft origin: a value the PR starts reading with a None/default guard must be traced to
    the code that writes it (#19308: the test built a session without a mode, activate_session always writes one)."""

    @classmethod
    def setUpClass(cls):
        cls.cd, cls.st = TsModule('check_draft'), ScanTs()

    def repo(self, files_base, files_head):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)

        def commit(files, msg):
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            subprocess.run(['git', '-C', str(root), 'add', '-A'], check=True)
            subprocess.run(['git', '-C', str(root), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg], check=True)
            return subprocess.run(['git', '-C', str(root), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()

        subprocess.run(['git', '-C', str(root), 'init', '-q'], check=True)
        base = commit(files_base, 'base')
        return str(root), base, commit(files_head, 'head')

    STATE_BASE = 'def build(session):\n    return {"title": session.title}\n'
    STATE_HEAD = (
        'def build(session):\n'
        '    """The room as web reads it: session.deadline and session.mode, or a default when there is none."""\n'
        '    return {\n'
        '        "title": session.title,\n'
        '        "mode": session.mode.name if session.mode else FREE,\n'
        '        "label": session.title or "x",\n'
        '    }\n')
    TASKS = ('def activate(now):\n'
             '    return Session.objects.modify(set_on_insert__mode=Mode(name="free", nbf=now))\n')
    NOISE = 'def other():\n    return open("f", mode="rb")\n'
    NEIGHBOUR = 'def call():\n    return build(mode="x")\n'

    def rows(self, head_files=None):
        root, base, head = self.repo(
            {'app/live/state.py': self.STATE_BASE, 'app/live/tasks.py': self.TASKS, 'app/live/aaa.py': self.NEIGHBOUR, 'app/other.py': self.NOISE},
            {'app/live/state.py': self.STATE_HEAD, 'app/live/tasks.py': self.TASKS, 'app/live/aaa.py': self.NEIGHBOUR, 'app/other.py': self.NOISE,
             **(head_files or {})})
        return self.st.value_origins(root, base, head)

    def test_a_value_the_pr_starts_reading_with_a_guard_is_traced_to_where_it_is_written(self):
        rows = self.rows()
        mode = [r for r in rows if r[3].startswith('mode | ')]
        self.assertEqual(len(mode), 1)
        self.assertEqual(mode[0][0], 'VALUE_ORIGIN')
        self.assertEqual(mode[0][1], 'app/live/state.py:5')
        self.assertIn('ghi ở app/live/tasks.py:2', mode[0][3])

    def test_the_database_write_comes_before_a_plain_keyword_of_the_same_name_even_in_a_file_that_sorts_first(self):
        where = [r for r in self.rows() if r[3].startswith('mode | ')][0][3]
        self.assertIn('app/live/aaa.py:2', where)
        self.assertLess(where.index('app/live/tasks.py:2'), where.index('app/live/aaa.py:2'))
        self.assertLess(where.index('app/live/aaa.py:2'), where.index('app/other.py:2'))

    def test_a_value_the_file_already_read_before_the_pr_is_not_listed(self):
        self.assertFalse([r for r in self.rows() if r[3].startswith('title | ')])

    def test_prose_in_a_docstring_and_a_default_constant_are_not_values(self):
        idents = {r[3].split(' | ')[0] for r in self.rows()}
        self.assertIn('mode', idents)
        self.assertNotIn('deadline', idents)
        self.assertNotIn('FREE', idents)

    def test_a_value_nobody_writes_says_so(self):
        head = {'app/live/state.py': 'def build(r):\n    return r.retry_after or 0\n'}
        root, base, head = self.repo({'app/live/state.py': 'def build(r):\n    return 1\n'}, head)
        rows = self.st.value_origins(root, base, head)
        self.assertEqual([r[3].split(' | ')[:2] for r in rows], [['retry_after', 'không có chỗ ghi trong code']])

    def test_a_test_file_and_a_new_file_are_handled(self):
        head = {'app/new.py': 'def f(s):\n    return s.expiry or 0\n', 'tests/test_x.py': 'def test_a(s):\n    assert s.only_in_tests or 1\n'}
        idents = {r[3].split(' | ')[0] for r in self.rows(head)}
        self.assertIn('expiry', idents)
        self.assertNotIn('only_in_tests', idents)

    def test_a_name_the_file_read_on_another_object_does_not_hide_the_new_path(self):
        base = {'app/live/state.py': 'def build(show):\n    return {"nbf": show.nbf}\n', 'app/live/tasks.py': self.TASKS}
        head = {'app/live/state.py': 'def build(show, session):\n    return {"nbf": show.nbf, "m": session.mode and session.mode.nbf}\n', 'app/live/tasks.py': self.TASKS}
        root, b, h = self.repo(base, head)
        idents = {r[3].split(' | ')[0] for r in self.st.value_origins(root, b, h)}
        self.assertTrue({'mode', 'nbf'} <= idents)

    def test_the_same_path_under_another_variable_name_is_still_old(self):
        base = {'app/live/state.py': 'def build(a):\n    return a.mode.nbf\n'}
        head = {'app/live/state.py': 'def build(a, session):\n    return a.mode.nbf, session.mode and session.mode.nbf\n'}
        root, b, h = self.repo(base, head)
        self.assertEqual(self.st.value_origins(root, b, h), [])

    def test_class_enum_and_constant_names_are_not_values(self):
        self.assertEqual(self.st.reads('Session.SessionStatus.preset or ModeEnum.FREE or models.Goal'), {'SessionStatus.preset'})
        root, b, h = self.repo({'app/a.py': 'x = 1\n'}, {'app/a.py': 'def f(x: models.Goal | None):\n    return x\n'})
        self.assertEqual(self.st.value_origins(root, b, h), [])

    def test_a_method_call_ends_the_path(self):
        self.assertEqual(self.st.reads('x = utils.as_utc(session.mode.nbf).isoformat()'), {'mode', 'mode.nbf'})

    def worktree(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        wt = pathlib.Path(tmp.name)
        (wt / 'app').mkdir()
        (wt / 'app/tasks.py').write_text('def activate(now):\n    return Session.objects.modify(\n        set_on_insert__mode=Mode(nbf=now),\n    )\n' + '\n' * 20 + 'x = 1\n')
        return str(wt)

    ROW = [('VALUE_ORIGIN', 'a.py:1', 'f', 'mode | ghi ở app/tasks.py:3 | x')]

    def test_the_draft_needs_a_line_naming_the_value_and_citing_the_place_that_writes_it(self):
        wt = self.worktree()
        rows = self.ROW + [('VALUE_ORIGIN', 'a.py:2', 'f', 'retry_after | không có chỗ ghi trong code | y')]
        self.assertEqual(self.cd.origin_missing('', rows, wt), ['mode', 'retry_after'])
        sec = '- `mode`: ghi ở app/tasks.py:3 với nbf now; test dựng qua activate.\n- `retry_after`: không có chỗ ghi trong code, đến từ thư viện.\n'
        self.assertEqual(self.cd.origin_missing(sec, rows, wt), [])

    def test_a_line_with_only_the_name_or_only_a_location_does_not_count(self):
        wt = self.worktree()
        self.assertEqual(self.cd.origin_missing('- mode: đã xem, không sao\n', self.ROW, wt), ['mode'])
        self.assertEqual(self.cd.origin_missing('- ghi ở app/tasks.py:3\n', self.ROW, wt), ['mode'])
        self.assertEqual(self.cd.origin_missing('- model: ghi ở app/tasks.py:3\n', self.ROW, wt), ['mode'])

    def test_a_made_up_location_does_not_count(self):
        wt = self.worktree()
        for line in (
            '- mode: ghi ở zzz_unrelated.py:1',
            '- mode: ghi ở app/missing.py:3',
            '- mode: ghi ở app/tasks.py:3999',
            '- mode: ghi ở app/tasks.py:25',
        ):
            with self.subTest(line=line):
                self.assertEqual(self.cd.origin_missing(line + '\n', self.ROW, wt), ['mode'])

    def test_a_location_a_couple_of_lines_off_and_an_absolute_path_both_count(self):
        wt = self.worktree()
        self.assertEqual(self.cd.origin_missing('- mode: ghi ở app/tasks.py:1\n', self.ROW, wt), [])
        self.assertEqual(self.cd.origin_missing('- mode: ghi ở app/tasks.py:5\n', self.ROW, wt), [])
        self.assertEqual(self.cd.origin_missing(f'- mode: ghi ở {wt}/app/tasks.py:3\n', self.ROW, wt), [])

    def test_names_that_often_carry_a_default_are_reported(self):
        idents = {r[3].split(' | ')[0] for r in self.rows({'app/new.py': 'def f(s):\n    return s.status or s.owner or 0\n'})}
        self.assertTrue({'status', 'owner'} <= idents)

    def test_a_pr_with_many_guarded_reads_gets_a_row_for_each(self):
        body = ''.join(f'    a{i:02} = s.attr{i:02} or 0\n' for i in range(15))
        rows = self.rows({'app/many.py': 'def f(s):\n' + body})
        self.assertEqual(len([r for r in rows if r[1].startswith('app/many.py')]), 15)


class InlineGate(unittest.TestCase):
    """check_draft inline: a finding tied to a line must not live only in the body (#19323 sat four reviews with 0 inline comments)."""

    @classmethod
    def setUpClass(cls):
        cls.cd = TsModule('check_draft')

    BLOCK = ('### 1. `app/mod.py` L12 (RIGHT)\n\n**Comment (EN, sẽ post):**\n\nUse the house sentinel:\n\n```suggestion\nX = UNSET\n```\n\n'
             '**Vì sao:** conventions.\n')

    def gate(self, text, body):
        import contextlib
        import io
        self.cd.results.clear()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.cd.check_inline(text, body)
        return out.getvalue()

    def gate_event(self, text, body, event, required=False):
        import contextlib
        import io
        self.cd.results.clear()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.cd.check_inline(text, body, event, required)
        return out.getvalue()

    def points(self, five):
        return '\n'.join(f'{i}. {label}: {five if i == 5 else "No"}' for i, label in enumerate(self.cd.POINTS, 1))

    def test_a_yes_with_no_inline_comment_is_left_to_the_human(self):
        body = self.points('Yes. `Any` is back.')
        self.assertIn('MANUAL inline', self.gate(body, body).replace('  ', ' '))

    def test_a_body_that_cites_a_line_with_no_inline_comment_is_left_to_the_human(self):
        body = self.points('No') + '\nSee `app/mod.py:12`.'
        self.assertIn('body trỏ `app/mod.py:12`', self.gate(body, body))

    def test_an_inline_block_passes_even_with_a_yes(self):
        body = self.points('Yes. The sentinel.')
        out = self.gate(body + '\n\n' + self.BLOCK, body)
        self.assertIn('PASS   inline', out)
        self.assertNotIn('MANUAL', out)

    def test_all_no_and_no_citation_needs_no_inline_comment(self):
        body = self.points('No')
        self.assertIn('PASS   inline', self.gate(body, body))

    def test_a_yes_on_the_description_point_is_pr_level_and_ignored(self):
        body = self.points('No').replace('7. Hard to follow: No', '7. Hard to follow: Yes. The description is empty.')
        self.assertIn('PASS   inline', self.gate(body, body))

    def test_a_request_changes_with_no_inline_comment_is_left_to_the_human_even_when_every_point_is_no(self):
        body = self.points('No').replace('7. Hard to follow: No', '7. Hard to follow: Yes. The description is out of date.')
        out = self.gate_event(body, body, 'REQUEST_CHANGES')
        self.assertIn('MANUAL inline', out)
        self.assertIn('event REQUEST_CHANGES', out)

    def test_an_approve_with_nothing_to_anchor_still_passes(self):
        body = self.points('No')
        self.assertIn('PASS   inline', self.gate_event(body, body, 'APPROVE'))

    def test_a_request_changes_with_an_inline_block_passes(self):
        body = self.points('Yes. The sentinel.')
        self.assertIn('PASS   inline', self.gate_event(body + '\n\n' + self.BLOCK, body, 'REQUEST_CHANGES'))

    def test_the_indented_example_in_the_template_is_not_a_block(self):
        example = '    ### 1. `p.py` L1 (RIGHT)\n\n    **Comment (EN, sẽ post):**\n\n    text\n\n    **Vì sao:** x\n'
        body = self.points('No')
        self.assertNotIn('FAIL', self.gate(body + '\n\n' + example, body))

    def test_a_block_build_payload_would_drop_fails(self):
        bad = self.BLOCK.replace('### 1. `app/mod.py` L12 (RIGHT)', '### 1. app/mod.py line 12')
        body = self.points('No')
        self.assertIn('FAIL   inline-form', self.gate(body + '\n\n' + bad, body))

    WAIVER = '**Không inline vì:** the lines are already commented by Joel.\n'

    def test_a_required_template_fails_a_request_changes_with_no_inline_comment(self):
        body = self.points('Yes. The sentinel.')
        out = self.gate_event(body, body, 'REQUEST_CHANGES', required=True)
        self.assertIn('FAIL   inline', out)
        self.assertNotIn('MANUAL', out)

    def test_a_required_template_fails_a_yes_even_when_the_event_is_not_request_changes(self):
        body = self.points('Yes. The sentinel.')
        self.assertIn('FAIL   inline', self.gate_event(body, body, 'COMMENT', required=True))

    def test_a_required_template_with_a_block_passes(self):
        body = self.points('Yes. The sentinel.')
        self.assertIn('PASS   inline', self.gate_event(body + '\n\n' + self.BLOCK, body, 'REQUEST_CHANGES', required=True))

    def test_a_required_template_with_nothing_to_anchor_passes(self):
        body = self.points('No')
        self.assertIn('PASS   inline', self.gate_event(body, body, 'APPROVE', required=True))

    def test_a_filled_waiver_turns_the_fail_into_a_manual_that_shows_the_reason(self):
        body = self.points('Yes. The sentinel.')
        out = self.gate_event(body + '\n\n' + self.WAIVER, body, 'REQUEST_CHANGES', required=True)
        self.assertNotIn('FAIL', out)
        self.assertIn('already commented by Joel', out)

    def test_the_waiver_placeholder_from_the_template_is_not_a_waiver(self):
        body = self.points('Yes. The sentinel.')
        text = body + '\n\n**Không inline vì:** <lý do, chỉ khi không có khối nào>\n'
        self.assertIn('FAIL   inline', self.gate_event(text, body, 'REQUEST_CHANGES', required=True))

    def test_a_required_template_fails_a_cited_line_with_no_block_even_for_an_approve(self):
        body = self.points('No') + '\nSee `app/mod.py:12`.'
        self.assertIn('FAIL   inline', self.gate_event(body, body, 'APPROVE', required=True))

    def test_a_required_template_catches_a_cited_line_in_a_doc_or_config_file(self):
        for cite in ('`README.md:4`', '`package.json:12`', '`web/app.tsx:30`'):
            with self.subTest(cite=cite):
                body = self.points('No') + f'\nSee {cite}.'
                self.assertIn('FAIL   inline', self.gate_event(body, body, 'APPROVE', required=True))

    def test_a_waiver_quoted_inside_a_code_fence_is_not_a_waiver(self):
        body = self.points('Yes. The sentinel.')
        text = body + '\n\n```md\n' + self.WAIVER + '```\n'
        self.assertIn('FAIL   inline', self.gate_event(text, body, 'REQUEST_CHANGES', required=True))

    def test_a_template_marker_turns_the_gate_on_and_no_marker_leaves_it_off(self):
        with tempfile.TemporaryDirectory() as tmp:
            tpl = pathlib.Path(tmp) / 'draft_template.md'
            tpl.write_text('1. Breaks current production behaviour: \n')
            self.assertFalse(self.cd.inline_required(tmp))
            tpl.write_text('1. Breaks current production behaviour: \n<!-- inline: required -->\n')
            self.assertTrue(self.cd.inline_required(tmp))
        self.assertFalse(self.cd.inline_required(None))

    def test_a_marker_quoted_in_prose_does_not_switch_the_gate_on(self):
        with tempfile.TemporaryDirectory() as tmp:
            pathlib.Path(tmp, 'draft_template.md').write_text('<!-- The line `<!-- inline: required -->` turns it on. -->\n')
            self.assertFalse(self.cd.inline_required(tmp))

    def test_the_template_is_found_when_rules_lists_the_project_dir_and_the_global_dir(self):
        with tempfile.TemporaryDirectory() as project, tempfile.TemporaryDirectory() as global_dir:
            pathlib.Path(project, 'draft_template.md').write_text('<!-- inline: required -->\n')
            self.assertTrue(self.cd.inline_required(os.pathsep.join([project, global_dir])))


class ImpactMapGate(unittest.TestCase):
    HEAD_SHA = 'e008ae0769' + 'f' * 30
    BASE_SHA = '6cfa543ec1' + 'a' * 30
    SECTIONS = ''.join(f'## s{i}\n\n- none\n\n' for i in range(9))

    def gate(self, text, head=None, base=None):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / 'impact-map.txt'
            if text is not None:
                path.write_text(text)
            done = subprocess.run([str(HERE / 'rv'), 'check_impact', str(path),
                                   '--head', head or self.HEAD_SHA, '--base', base or self.BASE_SHA],
                                  capture_output=True, text=True)
        return done.returncode, done.stdout

    def test_a_map_of_this_range_passes(self):
        rc, out = self.gate(f'# Impact map {OLD}..{HEAD}\n\n' + self.SECTIONS)
        self.assertEqual((rc, 'PASS' in out), (0, True), out)

    def test_a_map_of_another_head_fails_even_with_every_heading(self):
        rc, out = self.gate(f'# Impact map {OLD}..{OLD}\n\n' + self.SECTIONS)
        self.assertEqual(rc, 1)
        self.assertIn('FAIL', out)

    def test_a_missing_file_and_too_few_headings_fail(self):
        self.assertEqual(self.gate(None)[0], 1)
        self.assertEqual(self.gate(f'# Impact map {OLD}..{HEAD}\n\n## only one\n')[0], 1)

    def test_another_base_is_a_warning_for_a_stacked_pr(self):
        rc, out = self.gate(f'# Impact map {HEAD}..{HEAD}\n\n' + self.SECTIONS)
        self.assertEqual(rc, 0)
        self.assertIn('WARN', out)
        self.assertNotIn('FAIL', out)

    def test_a_header_with_ref_names_cannot_be_checked_and_says_so(self):
        rc, out = self.gate('# Impact map (Go) origin/main..pr/7\n\n' + self.SECTIONS)
        self.assertEqual(rc, 0)
        self.assertIn('WARN', out)

    def test_the_go_header_with_shas_is_checked_too(self):
        rc, _ = self.gate(f'# Impact map (Go) {OLD}..{OLD}\n\n' + self.SECTIONS)
        self.assertEqual(rc, 1)


class DraftVoice(unittest.TestCase):
    """check_draft: a body that reads like a colleague, and a gate that does not force odd sentences into it."""

    @classmethod
    def setUpClass(cls):
        cls.cd = TsModule('check_draft')

    def hits(self, text):
        return [name for name, _ in self.cd.banned_hits(text)]

    def test_quote_ignores_case_backticks_and_full_stop(self):
        body = 'Your tests pass. The unlink still removes only the `provider` that was asked for.'
        self.assertTrue(self.cd.quote_in_body('the unlink still removes only the provider that was asked for', body))
        self.assertTrue(self.cd.quote_in_body('The unlink still removes only the provider that was asked for.', body))

    def test_quote_must_still_be_in_the_body(self):
        self.assertFalse(self.cd.quote_in_body('the unlink deletes the PG provider row', 'Your tests pass.'))
        self.assertFalse(self.cd.quote_in_body('', 'Your tests pass.'))
        self.assertFalse(self.cd.quote_in_body(' ` ', 'Your tests pass.'))

    def test_tool_narration_is_banned(self):
        for text in (
            'The tests cover the unlink and the guard in several ways.',
            'I broke the unlink and the guard on purpose and your tests caught both.',
            'I broke each fix on purpose and your tests caught every one.',
            'It still lacks the PG retry, which we agreed to leave.',
            "Bingyang's and Han's approvals were dismissed too, so those are still needed.",
        ):
            with self.subTest(text=text):
                self.assertTrue(self.hits(text))

    def test_ranking_what_was_just_listed_is_banned(self):
        for text in ("I'd fix those two first.", 'Please fix these first.', 'I would fix both of them first.'):
            with self.subTest(text=text):
                self.assertTrue(self.hits(text))
        for text in (
            'One thing to fix first: the two test files above, since CI does not run them.',
            'Please fix them before the first run.',
            "I'd fix these in the first commit.",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.hits(text), [])

    def test_plain_findings_are_not_banned(self):
        for text in (
            'I removed is_primary from the facade call and every test stayed green.',
            'Your tests still catch the cases I tried against the guard and the unlink.',
            'Joel\'s change request is still on the old commit, so he needs to look again.',
        ):
            with self.subTest(text=text):
                self.assertEqual(self.hits(text), [])

    def test_repeated_idea_is_found(self):
        body = ('3. Serious bug: No. The code is the same as the version I approved, rebased onto develop.\n\n'
                'Approving again. The code is the same as the version I approved, and your tests pass.')
        self.assertTrue(self.cd.repeated_phrase(body))

    def test_a_local_path_in_the_body_is_refused(self):
        """The PR reader opens the body on GitHub, where `evidence/...` and `/Users/...` are dead ends: a claim names
        something they can see (a test, a file:line in the diff, a PR number) and the run log stays in the draft.
        #19823 shipped a body citing its own run log."""
        for text in (
            'Both tests are in and they bite (`evidence/19823/runs.txt`).',
            'The conflict is at `evidence/19823/merge-conflict.txt`.',
            'I ran it in /Users/me/Works/swag-pr-19823 and it passed.',
            'The payload is in /tmp/rv/post/19823.review.json.',
            'See ~/.pi/agent/memory for the run.',
            'The draft sits in reports/reviews/19823.md.',
            'See `./evidence/19823/runs.txt`.',
            'See `../reports/reviews/19823.md`.',
        ):
            with self.subTest(text=text):
                self.assertTrue(TsModule('local_paths').local_paths([text]))
        for text in (
            'Both tests pin what I asked for: flipping the namespace filter turns one red.',
            'The conflict is in `dual_publish.py` and `realtime.md`, after #19675 changed the same function.',
            'Rerun `pytest tests/features/notifications` after the merge.',
            "Every worker runs `open('/tmp/report.csv', 'w')`, so two pods race on one file.",
            'The cache dir `~/.cache/app` is read without a fallback.',
            'The helper lives in `app/evidence/score.py`.',
        ):
            with self.subTest(text=text):
                self.assertEqual(TsModule('local_paths').local_paths([text]), [])

    def test_the_project_template_decides_the_points_and_the_budget(self):
        """A project whose draft_template.md numbers five points and sets a body budget is checked against those five,
        not against this checker's own seven, and its body has a word limit. No template means no limit."""
        self.assertEqual(self.cd.points_from_template(str(HERE / 'steps')), self.cd.DEFAULT_POINTS)
        with tempfile.TemporaryDirectory() as tmp:
            (pathlib.Path(tmp) / 'draft_template.md').write_text(
                '1. Breaks current production behaviour: \n2. Feature flag: \n3. Security: \n'
                '4. Serious bug: \n5. Architecture: \n<!-- body budget: 200 words -->\n')
            self.assertEqual(self.cd.points_from_template(tmp),
                             ['Breaks current production behaviour', 'Feature flag', 'Security', 'Serious bug',
                              'Architecture'])
            self.assertEqual(self.cd.body_budget(tmp), 200)
        self.assertIsNone(self.cd.body_budget(str(HERE / 'steps')))

    def test_repeats_that_are_not_ideas_are_left_alone(self):
        self.assertIsNone(self.cd.repeated_phrase('1. No. 2. No issue. 3. No. Heads up that this is DM. Heads up that this is DM.'))
        call = 'some_long_call(first_argument, second_argument, third_argument, fourth_argument, fifth_argument, sixth_argument, seventh_argument, eighth_argument, ninth_argument)'
        code = f'```\\n{call}\\n{call}\\n```'
        self.assertIsNone(self.cd.repeated_phrase('Please add this test.\n' + code))


class SummaryGate(unittest.TestCase):
    """check_draft summary: the approver reads verdict, the author's to-do and the after-deploy list first (a DEV check cannot block a merge)."""

    @classmethod
    def setUpClass(cls):
        cls.cd = TsModule('check_draft')

    BODY = '\n'.join(f'{i}. {label}: No' for i, label in enumerate(
        ['Breaks current production behaviour', 'Feature flag', 'Serious bug', 'Architecture', 'Style and conventions', 'AI misuse', 'Hard to follow'], 1))

    def summary(self, todo='- [ ] Fix `app/mod.py:12`, done when `pytest tests/test_mod.py` passes.', after='- [ ] AC-5: open the page on dev. Seen: 200.',
                theo='Không có.', answers=None):
        rows = '\n'.join(f'| {i} | x | {(answers or {}).get(i, "No")} | y |' for i in range(1, 8))
        return (f'## {self.cd.SUMMARY}\n\n**Kết luận:** `REQUEST_CHANGES`: một lỗi.\n\n| # | Điểm | Trả lời | Một dòng |\n|---|---|---|---|\n{rows}\n\n'
                f'**{self.cd.AUTHOR_TODO}**\n\n{todo}\n\n**{self.cd.AFTER_DEPLOY} (không chặn merge, tác giả ghi kết quả vào ticket):**\n\n{after}\n\n'
                f'**{self.cd.FOR_THEO}**\n\n{theo}\n\n## PR này làm gì\n\nx\n')

    def gate(self, text, event='REQUEST_CHANGES'):
        import contextlib
        import io
        self.cd.results.clear()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.cd.check_summary(text, self.BODY, event)
        return out.getvalue()

    def test_a_complete_summary_passes(self):
        out = self.gate(self.summary())
        self.assertNotIn('FAIL', out)
        self.assertIn('PASS   summary-todo', out)

    def test_a_draft_without_the_section_fails(self):
        self.assertIn('FAIL   summary ', self.gate('## PR này làm gì\n\nx\n'))

    def test_request_changes_needs_something_for_the_author_to_do(self):
        self.assertIn('FAIL   summary-todo', self.gate(self.summary(todo='Không có.')))

    def test_an_approve_may_have_nothing_left(self):
        self.assertIn('PASS   summary-todo', self.gate(self.summary(todo='Không còn việc nào chặn merge.'), 'APPROVE'))

    def test_a_comment_with_no_yes_point_may_have_nothing_left_when_it_names_the_open_risk(self):
        nothing = 'Không còn việc nào chặn merge.'
        self.assertIn('PASS   summary-todo', self.gate(self.summary(todo=nothing, theo='- Chưa kiểm được app cũ.'), 'COMMENT'))
        for theo in ('Không có.', '- Không có.'):
            self.assertIn('FAIL   summary-todo', self.gate(self.summary(todo=nothing, theo=theo), 'COMMENT'))
        self.assertIn('FAIL   summary-todo', self.gate(self.summary(todo='Không có.', theo='- x'), 'COMMENT'))
        self.assertIn('FAIL   summary-todo', self.gate(self.summary(todo=nothing, theo='- x'), 'REQUEST_CHANGES'))

    def test_a_comment_with_a_yes_point_still_needs_a_todo(self):
        self.BODY = self.BODY.replace('3. Serious bug: No', '3. Serious bug: Yes')
        text = self.summary(todo='Không còn việc nào chặn merge.', theo='- x', answers={3: 'Yes'})
        self.assertIn('FAIL   summary-todo', self.gate(text, 'COMMENT'))

    def test_a_todo_with_no_place_to_look_fails(self):
        self.assertIn('FAIL   summary-todo', self.gate(self.summary(todo='- [ ] Please fix the bug.')))

    def test_an_empty_after_deploy_block_fails(self):
        self.assertIn('FAIL   summary ', self.gate(self.summary(after='')))

    def test_more_yes_points_than_todos_is_left_to_the_human(self):
        body = self.BODY.replace('3. Serious bug: No', '3. Serious bug: Yes').replace('4. Architecture: No', '4. Architecture: Yes')
        import contextlib
        import io
        self.cd.results.clear()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.cd.check_summary(self.summary(answers={3: 'Yes', 4: 'Yes'}), body, 'REQUEST_CHANGES')
        self.assertIn('MANUAL summary-yes', out.getvalue())
        self.assertIn('2 điểm Yes nhưng chỉ 1 việc', out.getvalue())

    def test_only_a_project_whose_template_has_the_section_is_held_to_it(self):
        import os
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.pop('RULES', None)
            try:
                self.assertFalse(self.cd.summary_required())
                os.environ['RULES'] = tmp
                self.assertFalse(self.cd.summary_required())
                pathlib.Path(tmp, 'draft_template.md').write_text('## Tóm tắt cho người duyệt\n')
                os.environ['RULES'] = os.pathsep.join([tmp, str(HERE)])
                self.assertTrue(self.cd.summary_required())
                os.environ['RULES'] = tmp
                pathlib.Path(tmp, 'draft_template.md').write_text('## PR này làm gì\n')
                self.assertFalse(self.cd.summary_required())
                pathlib.Path(tmp, 'draft_template.md').write_text(f'## {self.cd.SUMMARY}\n')
                self.assertTrue(self.cd.summary_required())
            finally:
                os.environ.pop('RULES', None)
                if old is not None:
                    os.environ['RULES'] = old

    def run_cli(self, rules, draft_text):
        import os
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            (tmp / 'draft.md').write_text(draft_text)
            (tmp / 't.tsv').write_text('NONE\n')
            (tmp / 'e.tsv').write_text('')
            subprocess.run(['git', 'init', '-q', str(tmp / 'wt')], check=True)
            env = {**os.environ, 'RV': str(tmp), 'RULES': rules}
            return subprocess.run([str(HERE / 'rv'), 'check_draft', '--triggers', str(tmp / 't.tsv'), '--expected', str(tmp / 'e.tsv'),
                                   '--wt', str(tmp / 'wt'), str(tmp / 'draft.md')], capture_output=True, text=True, env=env).stdout

    def test_main_runs_the_summary_gate_for_a_project_that_asks_for_it(self):
        with tempfile.TemporaryDirectory() as rules:
            pathlib.Path(rules, 'draft_template.md').write_text(f'## {self.cd.SUMMARY}\n')
            out = self.run_cli(rules, 'Planned event: `APPROVE`\n\n' + self.BODY + '\n')
            self.assertIn('FAIL   summary ', out)

    def test_main_rechecks_the_comment_table_step_01_passed(self):
        for kind, verdict in [('xác nhận', 'FAIL'), ('đúng', 'PASS')]:
            table = f'## Comment đã có\n\n| id | ai | nói gì | loại | bằng chứng |\n|---|---|---|---|---|\n| inline:1 | han | x | {kind} | probe.txt |\n\n'
            self.assertIn(f'{verdict}   comment-table', self.run_cli('', 'Planned event: `COMMENT`\n\n' + table + self.BODY + '\n'))
        self.assertIn('FAIL   comment-table', self.run_cli('', 'Planned event: `COMMENT`\n\n' + self.BODY + '\n'))

    def test_main_reads_the_event_from_its_own_line_not_from_a_quote(self):
        out = self.run_cli('', '> Event: `APPROVE`\n\n- Planned event: `COMMENT`\n\n' + self.BODY + '\n')
        self.assertIn('Planned event = COMMENT', out)

    def test_main_skips_the_summary_gate_for_a_project_that_does_not(self):
        with tempfile.TemporaryDirectory() as rules:
            pathlib.Path(rules, 'draft_template.md').write_text('## PR này làm gì\n')
            out = self.run_cli(rules, 'Planned event: `APPROVE`\n\n' + self.BODY + '\n')
            self.assertIn('PASS   summary ', out)
            self.assertNotIn('FAIL   summary', out)

    def inline_draft(self):
        body = self.BODY.replace('3. Serious bug: No', '3. Serious bug: Yes. The sentinel is wrong.')
        return f'Planned event: `REQUEST_CHANGES`\n\n**Body (EN, sẽ post):**\n\n{body}\n\n**Vì sao (đọc trước khi post):**\n'

    def test_main_fails_a_request_changes_with_no_inline_when_the_template_requires_it(self):
        with tempfile.TemporaryDirectory() as rules:
            pathlib.Path(rules, 'draft_template.md').write_text('<!-- inline: required -->\n')
            self.assertIn('FAIL   inline ', self.run_cli(rules, self.inline_draft()))

    def test_main_leaves_inline_to_the_human_when_the_template_does_not_require_it(self):
        with tempfile.TemporaryDirectory() as rules:
            pathlib.Path(rules, 'draft_template.md').write_text('## PR này làm gì\n')
            out = self.run_cli(rules, self.inline_draft())
            self.assertIn('MANUAL inline ', out)
            self.assertNotIn('FAIL   inline ', out)

    def test_a_points_table_that_disagrees_with_the_body_fails(self):
        self.assertIn('FAIL   summary-points', self.gate(self.summary(answers={3: 'Yes'})))


class LocalPaths(unittest.TestCase):
    """One pattern for text that goes to GitHub: the scanner, its CLI, and the post guard that reads the payload."""

    @classmethod
    def setUpClass(cls):
        cls.clp = TsModule('local_paths')

    def cli(self, *args):
        return subprocess.run([str(HERE / 'rv'), 'check_local_paths', *args], capture_output=True, text=True)

    def test_it_finds_the_machine_local_paths(self):
        for text, want in (
            ('see reports/reviews/19823.md', ['reports/reviews/19823.md']),
            ('log in evidence/19823/runs.txt now', ['evidence/19823/runs.txt']),
            ('ran in /Users/me/Works/swag', ['/Users/me/Works/swag']),
            ('payload /tmp/rv/post/9.review.json.', ['/tmp/rv/post/9.review.json.']),
            ('see ~/.pi/agent/memory', ['~/.pi/agent/memory']),
            ('both evidence/1/a.txt and /tmp/rv/b', ['/tmp/rv/b', 'evidence/1/a.txt']),
            ('at `evidence/19823/runs.txt`)', ['evidence/19823/runs.txt']),
        ):
            with self.subTest(text=text):
                self.assertEqual(self.clp.local_paths([text]), want)

    def test_it_leaves_repo_paths_urls_and_pr_numbers_alone(self):
        for text in ('swag/features/livestream/signals.py', 'docs/realtime.md', 'https://github.com/swaglive/swag-server/pull/1',
                     '#19904', 'The helper lives in `app/evidence/score.py`.'):
            with self.subTest(text=text):
                self.assertEqual(self.clp.local_paths([text]), [])

    def test_scan_covers_every_string_in_the_list(self):
        self.assertEqual(self.clp.local_paths(['clean', 'at /Users/me/x', 'also ~/.pi/y']), ['/Users/me/x', '~/.pi/y'])

    def test_the_cli_exit_codes_and_json(self):
        clean = self.cli('--text', 'see `swag/a.py` L3')
        self.assertEqual(clean.returncode, 0)
        dirty = self.cli('--text', 'in evidence/1/a.txt')
        self.assertEqual((dirty.returncode, dirty.stderr.strip()), (1, '--text: evidence/1/a.txt'))
        self.assertEqual(self.cli().returncode, 2)
        self.assertEqual(self.cli('/nonexistent/file').returncode, 2)
        with tempfile.TemporaryDirectory() as tmp:
            note = pathlib.Path(tmp, 'n.md')
            note.write_text('see reports/reviews/9.md')
            as_json = json.loads(self.cli('--json', str(note)).stdout)
        self.assertEqual(as_json, {'ok': False, 'hits': [{'file': str(note), 'match': 'reports/reviews/9.md'}], 'checked': 1})

    def test_a_payload_is_read_as_json_so_a_path_after_a_newline_is_found(self):
        with tempfile.TemporaryDirectory() as tmp:
            review = pathlib.Path(tmp, '9.review.json')
            review.write_text(json.dumps({'commit_id': 'a', 'comments': [{'body': 'ok'}, {'body': 'line\nevidence/9/x.txt'}]}))
            done = self.cli('--payload', str(review))
        self.assertEqual((done.returncode, done.stderr.strip().split(': ')[-1]), (1, 'evidence/9/x.txt'))

    def test_a_payload_with_null_comments_or_body_is_clean_not_a_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            review = pathlib.Path(tmp, '9.review.json')
            review.write_text(json.dumps({'commit_id': 'a', 'body': None, 'comments': None}))
            self.assertEqual(self.cli('--payload', str(review)).returncode, 0)

    def test_check_draft_shares_the_pattern(self):
        source = (HERE / 'src/gates/check_draft.ts').read_text()
        self.assertIn('import { localPaths } from "./local_paths.ts";', source)


class BuildPayload(unittest.TestCase):
    DRAFT = (
        'Planned event: `REQUEST_CHANGES`\r\nReviewed head: `' + 'a' * 40 + '`\r\n\r\n## Comment đã có\r\n\r\n'
        '**Body (EN, sẽ post):**\r\n\r\nTwo things.\r\n\r\n**Vì sao**: x\r\n\r\n'
        '### 1. `app/x.py` L3-L5 (RIGHT)\r\n\r\n**Comment (EN, sẽ post):**\r\n\r\nLeaks the token.\r\n\r\n**Vì sao**: y\r\n\r\n'
        'Reply to Joel comment `42`\r\n\r\n**Reply (EN, sẽ post):**\r\n\r\nAgreed.\r\n\r\n**Vì sao**: z\r\n')

    def build(self, draft_text):
        import os
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        (root / 'tools').mkdir()
        (root / 'tools/rv').symlink_to(HERE / 'rv')
        (root / '9.md').write_bytes(draft_text.encode())
        done = subprocess.run([str(root / 'tools/rv'), 'build_payload', '9'], env=dict(os.environ, POST_DIR=str(root / 'post')),
                              capture_output=True, text=True)
        return done, root / 'post'

    def test_the_draft_beside_the_linked_tools_folder_becomes_review_and_reply_payloads(self):
        done, post = self.build(self.DRAFT)
        self.assertEqual(done.returncode, 0, done.stderr)
        review = json.loads((post / '9.review.json').read_text())
        self.assertEqual(review, {'commit_id': 'a' * 40, 'event': 'REQUEST_CHANGES', 'body': 'Two things.', 'comments': [
            {'path': 'app/x.py', 'side': 'RIGHT', 'body': 'Leaks the token.', 'line': 5, 'start_line': 3, 'start_side': 'RIGHT'}]})
        self.assertEqual((post / '9.reply-42.json').read_text(), '{"body": "Agreed."}')
        self.assertIn('inline app/x.py L3-L5 RIGHT (16 chars)', done.stdout)

    def test_a_draft_without_a_reviewed_head_builds_nothing(self):
        done, post = self.build('Planned event: `APPROVE`\n')
        self.assertEqual(done.returncode, 1)
        self.assertEqual(list(post.glob('*.json')), [])


class PostGuard(unittest.TestCase):
    """The instantiated post guard, end to end against a fake gh: every stop case leaves the post unsent."""

    FAKE_GH = """#!/usr/bin/env python3
import json, os, sys
f = json.load(open(os.environ['FAKE_GH_STATE']))
a = sys.argv[1:]
if a[:2] == ['auth', 'token']:
    print('tok')
    sys.exit(0)
if os.environ.get('GH_TOKEN') != 'tok':
    sys.exit(4)
path = next(x for x in a if x == 'user' or x.startswith('repos/'))
jq = a[a.index('--jq') + 1]
key = 'body' if jq == '.body' else 'user' if path == 'user' else 'files' if '/files' in path else 'branch' if '/branches/' in path else 'compare' if '/compare/' in path else 'state'
if key in f.get('broken', []):
    sys.exit(1)
sys.stdout.buffer.write((f[key] + '\\n').encode())
"""

    DEV = 'd' * 40
    DRAFT = ('## Comment đã có\n\n| id | ai | nội dung | loại | bằng chứng |\n|---|---|---|---|---|\n'
             '| inline 5 | joel | x | đúng | ran it |\n')

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = pathlib.Path(tmp.name)
        for folder in ('bin', 'tools', 'post', 'rv/reports/reviews/tools'):
            (self.tmp / folder).mkdir(parents=True)
        self.script('bin/gh', self.FAKE_GH)
        self.script('bin/ledger', '#!/bin/sh\nprintf "%s\\n" "$@" > "' + str(self.tmp / 'ledger.txt') + '"\n')
        self.script('tools/check_base.sh', '#!/bin/sh\n[ "$3" = develop ]\n')
        self.script('tools/pipeline_status.sh', '#!/bin/sh\necho "GATE 05 PASS"\n[ "$DRAFT" = "$RV/reports/reviews/9.md" ]\n')
        self.script('rv/reports/reviews/tools/comments_seen.sh', '#!/bin/sh\nexit 0\n')
        for folder in ('tools', 'rv/reports/reviews/tools'):
            (self.tmp / folder / 'rv').symlink_to(HERE / 'rv')
        (self.tmp / 'rv/reports/reviews/9.md').write_text(self.DRAFT)
        self.gh: dict = {'user': 'me', 'state': 'open false ' + 'a' * 40 + ' develop', 'files': 'b.py\na.py', 'branch': self.DEV,
                   'compare': 'docs/x.md', 'body': '## PR\r\nline two\r'}
        self.files = ['a.py', 'b.py']
        self.payload('9.review.json', self.review())
        self.pin()
        (self.tmp / 'post/9.seen').write_text('inline:5\n')

    def script(self, name, text):
        path = self.tmp / name
        path.write_text(text)
        path.chmod(0o755)

    def review(self, body='Clean body.', inline='Clean inline.'):
        return {'commit_id': 'a' * 40, 'event': 'COMMENT', 'body': body, 'comments': [{'path': 'a.py', 'line': 3, 'body': inline}]}

    def payload(self, name, value):
        (self.tmp / 'post' / name).write_text(value if isinstance(value, str) else json.dumps(value))

    def pin(self):
        digest = hashlib.sha256((self.tmp / 'post/9.review.json').read_bytes()).hexdigest()
        (self.tmp / 'post/9.approved.sha256').write_text(f'{digest}  9.review.json\n')

    def files_sha(self):
        return hashlib.sha256(''.join(f'{name}\n' for name in self.files).encode()).hexdigest()[:16]

    def guard(self, event='COMMENT', dev10=None, desc=None, watch='^db/', template=None):
        import os
        desc = desc or hashlib.sha256(b'## PR\r\nline two\r\n').hexdigest()[:16]
        script = template or (HERE / 'post_guard.template.sh').read_text()
        for key, value in (('REPO', 'o/r'), ('REVIEWER', 'me'), ('PR', '9'), ('DRAFT', '9'), ('DEV10', dev10 or self.DEV[:10]),
                           ('EVENT', event), ('FILES_SHA16', self.files_sha()), ('DESC_SHA16', desc)):
            script = script.replace(f'__{key}__', value)
        self.script('post/9-guard.sh', script)
        (self.tmp / 'gh.json').write_text(json.dumps(self.gh))
        env = {'PATH': f'{self.tmp}/bin:{os.environ["PATH"]}', 'HOME': str(self.tmp), 'RV': str(self.tmp / 'rv'),
               'TOOLS_DIR': str(self.tmp / 'tools'), 'POST_DIR': str(self.tmp / 'post'), 'RV_BIN': str(self.tmp / 'bin/ledger'), 'FAKE_GH_STATE': str(self.tmp / 'gh.json')}
        if watch is not None:
            env.update(BASE_BRANCH='develop', WATCH_PATHS=watch)
        return subprocess.run(['bash', str(self.tmp / 'post/9-guard.sh')], cwd=self.tmp, env=env, capture_output=True, text=True)

    def stops(self, message, **options):
        done = self.guard(**options)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn(f'ABORT: {message}', done.stdout)

    def passes(self, **options):
        done = self.guard(**options)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn('guards passed at ', done.stdout)
        return done

    def test_a_clean_post_passes_and_hashes_the_raw_crlf_description(self):
        done = self.passes()
        self.assertIn(f'ICT (head {"a" * 10}, develop {"d" * 10}, pin ', done.stdout)
        self.assertEqual((self.tmp / 'post/9-desc.txt').read_bytes(), b'## PR\r\nline two\r\n')
        self.assertFalse((self.tmp / 'ledger.txt').exists())

    def test_an_abort_is_recorded_in_the_ledger(self):
        self.stops('event is COMMENT, expected APPROVE', event='APPROVE')
        argv = (self.tmp / 'ledger.txt').read_text().splitlines()
        self.assertEqual(argv[0], 'record')
        for flag, value in (('--component', 'post_guard'), ('--step', '06'), ('--pr', '9'),
                            ('--message', 'ABORT: event is COMMENT, expected APPROVE')):
            self.assertEqual(argv[argv.index(flag) + 1], value, flag)

    def test_another_accounts_token_stops(self):
        self.gh['user'] = 'someone-else'
        self.stops("token is not me's")

    def test_a_moved_head_stops(self):
        self.gh['state'] = 'open false ' + 'b' * 40 + ' develop'
        self.stops('PR state changed: open false')

    def test_a_wrong_base_stops(self):
        self.gh['state'] = 'open false ' + 'a' * 40 + ' main'
        self.stops('PR base is main: not develop')

    def test_a_changed_file_list_stops(self):
        self.gh['files'] = 'a.py\nc.py'
        self.stops("the PR's file list changed: a.py c.py")

    def test_an_api_error_stops(self):
        for key, message in (('user', 'could not read the user'), ('state', 'could not read the PR'), ('files', "could not list the PR's files"),
                             ('branch', 'could not read develop'), ('body', 'could not read the description')):
            self.gh['broken'] = [key]
            self.stops(message)

    def test_a_changed_description_stops(self):
        self.gh['body'] = '## PR\nline two'
        self.stops('description changed')

    def test_a_base_move_is_checked_against_the_watchlist(self):
        old = 'c' * 10
        self.gh['compare'] = 'docs/x.md\ndb/y.sql'
        self.stops(f'develop moved to {"d" * 10} and touched the watchlist: db/y.sql ', dev10=old)
        self.stops('develop moved to dddddddddd and no watchPaths is set', dev10=old, watch=None)
        self.gh['compare'] = 'docs/x.md'
        self.assertIn('(1 files), none on the watchlist', self.passes(dev10=old).stdout)
        self.gh['compare'] = ''
        self.stops('develop moved by 0 files', dev10=old)
        self.gh['broken'] = ['compare']
        self.stops('could not compare develop', dev10=old)

    def test_a_watch_line_the_project_step_rewrote_wins(self):
        template = (HERE / 'post_guard.template.sh').read_text()
        line = next(x for x in template.splitlines() if x.startswith('WATCH='))
        self.gh['compare'] = 'db/y.sql'
        self.stops('develop moved to dddddddddd and touched the watchlist: db/y.sql ', dev10='c' * 10, watch=None,
                   template=template.replace(line, "WATCH='^db/'"))

    def test_a_missing_or_different_seen_list_stops(self):
        (self.tmp / 'post/9.seen').write_text('inline:5\ninline:6\n')
        self.stops("9.seen is not the draft's Comment table")
        (self.tmp / 'post/9.seen').unlink()
        self.stops('no 9.seen')

    def test_post_guard_calls_pipeline_status_with_temporary_work(self):
        self.script('tools/pipeline_status.sh', '#!/bin/sh\n[ "$WORK" = "$POST_DIR/9-status" ] || exit 1\necho "GATE 03 PASS"\n')
        self.passes()

    def test_a_red_pipeline_status_stops(self):
        self.script('tools/pipeline_status.sh', '#!/bin/sh\necho "GATE 05 FAIL something long"\nexit 1\n')
        self.stops('pipeline_status is red: GATE 05 FAIL somethi ')

    def test_an_unseen_comment_stops_a_bots_too(self):
        self.script('rv/reports/reviews/tools/comments_seen.sh', '#!/bin/sh\nprintf "inline:7 bot\\nconv:8\\n"\nexit 1\n')
        self.stops('comments not in the draft (rc=1): inline:7 bot|conv:8\n')

    def test_a_payload_edited_after_the_pin_stops_before_its_content_is_read(self):
        self.payload('9.review.json', self.review(body='Run log in evidence/9/runs.txt.'))
        self.stops('payload differs from the approved text')

    def test_a_payload_nobody_approved_stops(self):
        (self.tmp / 'post/9.approved.sha256').unlink()
        self.stops('payload differs from the approved text')

    def test_a_local_path_in_the_pinned_payload_or_a_reply_stops(self):
        for name, payload, cited in (('9.review.json', self.review(body='Run log in evidence/9/runs.txt.'), 'evidence/9/runs.txt'),
                                     ('9.review.json', self.review(inline='See /tmp/rv/post/9.review.json.'), '/tmp/rv/post/9.review.json'),
                                     ('9.reply-5.json', {'body': 'ran it in /Users/me/Works/x'}, '/Users/me/Works/x')):
            self.payload('9.review.json', self.review())
            (self.tmp / 'post/9.reply-5.json').unlink(missing_ok=True)
            self.payload(name, payload)
            self.pin()
            done = self.guard()
            self.assertEqual(done.returncode, 1, done.stdout)
            self.assertIn('ABORT: the payload cites paths only this machine has: ', done.stdout)
            self.assertIn(cited, done.stdout)

    def test_a_reply_of_the_wrong_shape_or_unreadable_is_not_read_as_clean(self):
        for payload in ([], 7, {'body': 7}, {'comments': 'x'}, {'comments': ['x']}, 'not json'):
            self.payload('9.reply-5.json', payload)
            self.stops('the payload cites paths only this machine has: ')

    def test_an_unreadable_review_payload_stops(self):
        self.payload('9.review.json', 'not a review')
        self.stops('could not read the payload')

    def test_a_broken_watch_regex_stops_instead_of_matching_nothing(self):
        self.gh['compare'] = 'db/y.sql'
        self.stops('the watchPaths regex is not valid for grep -E', dev10='c' * 10, watch='db/(')

    def test_an_invalid_comment_table_stops_even_when_the_ids_match(self):
        (self.tmp / 'rv/reports/reviews/9.md').write_text(self.DRAFT.replace('đúng', 'maybe'))
        self.stops("9.seen is not the draft's Comment table")

    def test_the_documented_command_gives_the_hash_of_any_file_names(self):
        names = ['-notes.md', "x';touch pwned;'.py", 'x\nRV_PR_FILES\ntouch pwned\n:', 'tính.py', 'Z.py', 'a.py']
        self.gh['files'] = '\n'.join(names)
        template = (HERE / 'post_guard.template.sh').read_text()
        documented = re.search(r"__FILES_SHA16__ is `gh api [^|]*(\|[^`]*)`", template)
        assert documented, 'the template header no longer gives the command'
        command = documented.group(1)
        done = subprocess.run(['bash', '-c', 'cat ' + command], input=self.gh['files'] + '\n', capture_output=True, text=True, check=True)
        self.files_sha = lambda: done.stdout.strip()
        self.passes()
        self.assertFalse(list(self.tmp.rglob('pwned')))
        self.assertNotIn('pwned', (self.tmp / 'post/9-guard.sh').read_text())


class PostGuardIntegrationEvidence(unittest.TestCase):
    def test_post_guard_work_override_uses_permanent_receipts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            repo = root / 'repo'
            repo.mkdir()
            def git(*args):
                return subprocess.run(['git', '-C', str(repo), '-c', 'user.name=t', '-c', 'user.email=t@t', *args], capture_output=True, text=True, check=True).stdout.strip()
            git('init', '-q')
            (repo / 'a.py').write_text('x = 1\n')
            git('add', '-A')
            git('commit', '-qm', 'base')
            base = git('rev-parse', 'HEAD')
            test = repo / 'tests/integration/test_x.py'
            test.parent.mkdir(parents=True)
            test.write_text('def test_x(): pass\n')
            git('add', '-A')
            git('commit', '-qm', 'head')
            head = git('rev-parse', 'HEAD')
            git('update-ref', 'refs/remotes/origin/develop', base)
            git('worktree', 'add', '-q', '--detach', str(repo / '.worktrees/wt-9'), head)
            evidence = repo / 'reports/reviews/evidence/9'
            receipt_dir = evidence / 'gates/integration-runs'
            receipt_dir.mkdir(parents=True)
            for index, args in enumerate((IntegrationSuite.NORMAL, IntegrationSuite.OWN)):
                (receipt_dir / f'{index}.json').write_text(json.dumps(dict(head=head, args=args, rc='0')))
            (evidence / 'runs.txt').write_text(
                block(f'trial merge {head[:10]}', '9 passed')
                + block(f'new test on develop code {head[:10]}', '1 failed')
                + 'only on trial: 0\n')
            bindir = root / 'bin'
            bindir.mkdir()
            (bindir / 'gh').write_text(StackedBase.FAKE_GH)
            (bindir / 'gh').chmod(0o755)
            handbook = root / 'handbook.md'
            handbook.write_text('x')
            post_work = root / 'post/9-status'
            env = {'PATH': f'{bindir}:{pathlib.Path(sys.executable).parent}:{NODE_DIR}:/usr/bin:/bin', 'RV': str(repo), 'HANDBOOK': str(handbook),
                   'REVIEWER': 'r', 'REPO': 'o/r', 'WT_PREFIX': 'wt-', 'FAKE_HEAD': head, 'FAKE_BASE': 'develop', 'FAKE_BODY': 'change',
                   'FAKE_PARENT_REF': '', 'GATES': '03', 'WORK': str(post_work)}
            result = subprocess.run([str(HERE / 'rv'), 'pipeline_status', '9'], capture_output=True, text=True, env=env)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('PASS   integration-suite', (post_work / '03-runs.log').read_text())
            self.assertFalse((post_work / 'integration-runs').exists())
            (receipt_dir / '1.json').unlink()
            result = subprocess.run([str(HERE / 'rv'), 'pipeline_status', '9'], capture_output=True, text=True, env=env)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn('FAIL   integration-suite', (post_work / '03-runs.log').read_text())


class NonAsciiChangedFile(unittest.TestCase):
    def test_a_cited_file_with_an_accent_counts_as_one_the_pr_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            repo = tmp / 'repo'
            repo.mkdir()
            git = lambda *args: subprocess.run(['git', '-C', str(repo), '-c', 'user.name=t', '-c', 'user.email=t@t', *args],
                                               capture_output=True, text=True, check=True).stdout.strip()
            git('init', '-q')
            (repo / 'a.py').write_text('x = 1\n')
            git('add', '-A')
            git('commit', '-qm', 'base')
            base = git('rev-parse', 'HEAD')
            (repo / 'tính.py').write_text('x = 1\n')
            git('add', '-A')
            git('commit', '-qm', 'head')
            head = git('rev-parse', 'HEAD')
            git('update-ref', 'refs/remotes/origin/develop', base)
            git('worktree', 'add', '-q', '--detach', str(repo / '.worktrees' / 'wt-9'), head)
            evidence = repo / 'reports' / 'reviews' / 'evidence' / '9'
            evidence.mkdir(parents=True)
            (evidence / 'impact-map.txt').write_text(f'# Impact map {base[:10]}..{head[:10]}\n## one\n')
            reason = 'The contract is unchanged, nothing about it moves; see tính.py:1 for the only new code'
            (evidence / 'consumer-impact.json').write_text(json.dumps(
                {'producer_head': head, 'discovery': 'read the description and the diff for contract terms', 'not_applicable': reason},
                ensure_ascii=False), encoding='utf-8')
            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            (bin_dir / 'gh').write_text(StackedBase.FAKE_GH)
            (bin_dir / 'gh').chmod(0o755)
            handbook = tmp / 'handbook.md'
            handbook.write_text('x')
            env = {'PATH': f'{bin_dir}:{pathlib.Path(sys.executable).parent}:{NODE_DIR}:/usr/bin:/bin', 'RV': str(repo), 'HANDBOOK': str(handbook),
                   'REVIEWER': 'r', 'REPO': 'o/r', 'WT_PREFIX': 'wt-', 'FAKE_HEAD': head, 'FAKE_BASE': 'develop', 'FAKE_BODY': 'Fix Link pagination',
                   'FAKE_PARENT_REF': '', 'GATES': '02', 'IMPACT_SECTIONS': '1'}
            done = subprocess.run([str(HERE / 'rv'), 'pipeline_status', '9'], capture_output=True, text=True, env=env)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertRegex(done.stdout, r'02 +impact-map +PASS')


if __name__ == '__main__':
    unittest.main()
