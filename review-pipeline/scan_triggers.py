#!/usr/bin/env python3.12
"""Bật các mục bắt buộc của bản nháp từ diff, không từ mô tả: #19233 tự gọi là "keep conversations" mà vẫn xoá dữ liệu.

Usage: python3.12 scan_triggers.py <worktree> <base> <head> [description.txt]   (chỉ git diff / git show)
Mô tả chỉ được thêm trigger, không bớt: bước index chạy tay của #18729 chỉ nằm trong Rollout Plan.
TSV: trigger, path:line, hàm bao quanh, code. Không có gì thì in NONE.
Từ khoá của từng trigger nằm trong triggers_config.py; một repo đổi chúng bằng khoá `triggers` của pipeline.json.
Trigger: DATA_DELETE, ROLLOUT_MANUAL, CROSS_SERVICE (dòng đổi), CROSS_FILE (cả file), CONSUMER_CONTRACT, FLAG_SLACK, CONFIG_UNREAD, VALUE_ORIGIN (chỉ Python), SENTRY_REVIEW (opt-in).
"""
import ast
import os
import re
import subprocess
import sys
import warnings

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import triggers_config as tc  # noqa: E402

V = None  # tc.load() in main(): a bad pipeline.json stops the run before any output
FUNCTION = re.compile(
    r'^\s*(?:export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|final\s+|override\s+|suspend\s+)*'
    r'(?:def|func|function|fn|fun|sub)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)'
    r'|^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>')
FLAG_ROWS_PER_FILE = 3
SETTING = re.compile(r'^(?:[A-Z][A-Z0-9_]{3,}|[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[a-z]+(?:[A-Z][a-z0-9]+)+)$')
CONFIG_KEY = re.compile(r"""^\s*(?:export\s+)?["']?([A-Za-z_][\w.]*)["']?\s*[:=]""")
CONFIG_SKIP = re.compile(r'(^|/)(\.github/|\.gitlab-ci|docker-compose|compose\.ya?ml|Chart\.ya?ml|node_modules/)|\.lock$')

# Dòng đọc một giá trị rồi xử lý rỗng hoặc đặt mặc định: nơi một giả định về dữ liệu thật nằm.
GUARD = re.compile(r"""(?x)
    \bor\s+(?:['"\d\[\{]|None\b|True\b|False\b|[A-Z]\w*\.[A-Z_]+)
  | \band\b
  | \bif\b.+\belse\b
  | \.get\(\s*['"]\w+['"]\s*,
  | getattr\([^,()]+,\s*['"]\w+['"]\s*,
  | \bis\s+(?:not\s+)?None\b
  | \bOptional\[
  | \|\s*None\b
  | =\s*None\b
  | nullable\s*=\s*True
""")
KEYED = re.compile(r"""(?:\[\s*['"]|\.get\(\s*['"]|getattr\([^,()]+,\s*['"])([A-Za-z_]\w{2,})\b""")
CHAIN = re.compile(r'\b[A-Za-z_]\w*((?:\.[A-Za-z_]\w*)+)')
GENERIC = {'self', 'cls', 'get', 'items', 'keys', 'values', 'datetime'}


def git(wt, *args):
    return subprocess.run(['git', '-C', wt, *args], capture_output=True, text=True, check=True).stdout


def code_part(line):
    s = line.strip()
    return '' if s.startswith(('#', '//', '/*', '* ', '--', '"', "'", 'def ', 'async def ', 'func ', 'function ', 'fn ', 'fun ')) else s.split('  #', 1)[0]


def enclosing(lines, n):
    for i in range(min(n, len(lines)) - 1, -1, -1):
        if m := FUNCTION.match(lines[i]):
            return m.group(1) or m.group(2)
    return '-'


def scan_hunk(wt, head, path, hunk, cache, out):
    if tc.is_test(path):
        return
    src = cache.setdefault(path, git(wt, 'show', f'{head}:{path}').splitlines())
    # Heuristic: sensitive data elsewhere in the file can reach a newly changed error path too.
    # It cannot follow values across files; upgrade to data-flow analysis when available.
    removed = '\n'.join(t for k, _, t in hunk if k == '-')
    # Changed code near a contract term can change the response without changing the term itself.
    if (any(k != ' ' and t.strip() for k, _, t in hunk)
            and V.contract and V.contract.search('\n'.join(t for _, _, t in hunk))
            and path not in cache.setdefault('contract-seen', set())):
        cache['contract-seen'].add(path)
        out.append(('CONSUMER_CONTRACT', f'{path}:1', '-', '(contract heuristic, inspect consumers)'))
    if V.sentry and path not in cache.setdefault('sentry-seen', set()) and V.sentry.search('\n'.join(src) + '\n' + removed):
        changed = next(((k, n) for k, n, t in hunk if k != ' ' and t.strip()), None)
        if changed:
            k, n = changed
            cache['sentry-seen'].add(path)
            out.append(('SENTRY_REVIEW', f'{path}:{n}' if k == '+' else f'{path}:-{n}', '-', '(sensitive data or Sentry in changed file)'))
    cross = V.crossByExt.get(tc.ext(path), V.cross)
    for i, (k, n, t) in enumerate(hunk):
        c = code_part(t)
        if not c:
            continue
        fn = enclosing(src, n) if k != '-' else '-'
        loc = f'{path}:{n}' if k != '-' else f'{path}:-{n}'
        if k != ' ' and V.delete.search(c):
            out.append(('DATA_DELETE', loc, fn, c[:120]))
        # An unchanged delete under a changed condition still changes what gets deleted.
        if k == ' ' and V.delete.search(c) and any(kk == '+' and code_part(tt) for kk, _, tt in hunk[max(0, i - 3):i]):
            out.append(('DATA_DELETE', loc, fn, '(guarded by a changed line) ' + c[:100]))
        if k == '+' and V.rolloutLine.search(c):
            out.append(('ROLLOUT_MANUAL', loc, fn, c[:120]))
        if k != ' ' and cross and cross.search(c):
            out.append(('CROSS_SERVICE', loc, fn, c[:120]))
        if k != ' ' and V.flag.search(c) and cache.setdefault(('flag', path), 0) < FLAG_ROWS_PER_FILE:
            cache[('flag', path)] += 1
            out.append(('FLAG_SLACK', loc, fn, c[:120]))


def reads(text):
    """Đường dẫn thuộc tính bỏ biến đầu: `session.mode.nbf` cho `mode` và `mode.nbf`, nên `show.nbf` ở chỗ khác trong file không che nó."""
    keys = set(KEYED.findall(text))
    for m in CHAIN.finditer(text):
        parts = m.group(1).split('.')[1:]
        if text[m.end():m.end() + 1] == '(':
            parts = parts[:-1]
        keys.update('.'.join(parts[:i]) for i in range(1, len(parts) + 1))
    return {k for k in keys if len(k.split('.')[-1]) >= 3 and k.split('.')[-1] not in GENERIC and not k.split('.')[-1][:1].isupper()}


def show(wt, rev, path):
    try:
        return git(wt, 'show', f'{rev}:{path}')
    except subprocess.CalledProcessError:
        return ''  # file mới của PR chưa có ở base


def docstring_lines(src):
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', SyntaxWarning)
            tree = ast.parse(src)
    except SyntaxError:
        return set()
    return {n for node in ast.walk(tree) if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)
            and isinstance(node.value.value, str) for n in range(node.lineno, node.end_lineno + 1)}


def writers(wt, head, ident, near, skip):
    """Chỗ ghi `ident` trong code không phải test. Lệnh ghi vào DB (`set_on_insert__mode=`, `set__mode__nbf=` của MongoEngine) đứng
    trước, rồi file cùng thư mục với dòng đang xét: một giá trị như `mode` có hàng chục chỗ ghi, chỗ tạo ra bản ghi mới mới là chỗ cần mở."""
    pat = re.compile(rf'(?:(?<!\w)|(?<=__)){ident}(?:__\w+)?\s*=[^=]|[\'"]{ident}[\'"]\s*:')
    persist = re.compile(rf'__{ident}(?:__\w+)?\s*=[^=]')
    found = []
    for row in git(wt, 'grep', '-n', '-F', ident, head, '--', '*.py', ':!tests').splitlines():
        f, ln, text = row.removeprefix(head + ':').split(':', 2)
        if (f, int(ln)) not in skip and pat.search(text):
            found.append((f, int(ln), bool(persist.search(text))))
    prefix = '/'.join(near.split('/')[:3])
    found.sort(key=lambda w: (not w[2], not w[0].startswith(prefix), w[0], w[1]))
    return [f'{f}:{n}' for f, n, _ in found]


def added_lines(wt, base, head):
    path, n, out = None, 0, []
    for line in git(wt, 'diff', '-U0', base, head, '--', '*.py').splitlines():
        if line.startswith('+++ '):
            path = line[6:] if line.startswith('+++ b/') else None
        elif line.startswith('@@'):
            n = int(re.match(r'@@ -\S+ \+(\d+)', line).group(1))
        elif path and line.startswith('+') and not line.startswith('+++'):
            if not path.startswith('tests/'):
                out.append((path, n, line[1:]))
            n += 1
    return out


def value_origins(wt, base, head):
    """Giá trị PR bắt đầu đọc trong một file, trên dòng có xử lý rỗng hoặc mặc định, kèm nơi code khác ghi ra nó.
    #19308 đọc session.mode.nbf và test dựng session không có mode; activate_session ghi mode=free, nbf=now thì không ai mở.
    Heuristic để buộc truy về chỗ ghi, không phải phán quyết."""
    rows = added_lines(wt, base, head)
    skip = {(p, n) for p, n, _ in rows}
    old, src, doc, seen = {}, {}, {}, {}
    for path, n, text in rows:
        if path not in src:
            src[path] = show(wt, head, path)
            doc[path] = docstring_lines(src[path])
            old[path] = reads(show(wt, base, path))
        c = text.strip().split('  #', 1)[0]
        if not c or c.startswith('#') or n in doc[path] or not GUARD.search(c):
            continue
        for key in sorted(reads(c) - old[path]):
            seen.setdefault(key.split('.')[-1], (path, n, c))
    out = []
    for ident, (path, n, c) in seen.items():
        found = writers(wt, head, ident, path, skip)
        where = ('ghi ở ' + ', '.join(found[:3]) + (f' (+{len(found) - 3})' if len(found) > 3 else '')) if found else 'không có chỗ ghi trong code'
        out.append(('VALUE_ORIGIN', f'{path}:{n}', enclosing(src[path].splitlines(), n), f'{ident} | {where} | {c[:80]}'))
    return out


def used_elsewhere(wt, head, key, own):
    """True when `key` appears as a word in a file that is not the config file itself; another config file counts only under templates/."""
    r = subprocess.run(['git', '-C', wt, 'grep', '-l', '-F', '-w', '-I', key, head], capture_output=True, text=True)
    if r.returncode > 1:
        sys.exit(f'scan_triggers: git grep {key!r} failed: {r.stderr.strip()[:200]}')
    for row in r.stdout.splitlines():
        path = row.removeprefix(head + ':')
        if path != own and (tc.ext(path) not in V.configExt or '/templates/' in path):
            return True
    return False


def config_unread(wt, base, head, out):
    """A setting the PR adds to a config file that no code reads: declared is not used (swag-openim #66)."""
    for p in git(wt, 'diff', '--name-only', '--diff-filter=d', base, head).split():
        if tc.ext(p) not in V.configExt or CONFIG_SKIP.search(p):
            continue
        n, seen = 0, {}
        for line in git(wt, 'diff', '-U0', base, head, '--', p).splitlines():
            if line.startswith('@@'):
                n = int(re.match(r'@@ -\S+ \+(\d+)', line).group(1))
            elif line.startswith('+') and not line.startswith('+++'):
                m = CONFIG_KEY.match(line[1:])
                if m and SETTING.match(m.group(1).split('.')[-1]):
                    seen.setdefault(m.group(1).split('.')[-1], n)
                n += 1
        for key, line_no in list(seen.items())[:30]:
            if not used_elsewhere(wt, head, key, p):
                out.append(('CONFIG_UNREAD', f'{p}:{line_no}', '-', key))


def main(wt, base, head, desc=None):
    global V
    V = tc.load()
    out = []
    for p in git(wt, 'diff', '--name-only', '--diff-filter=d', base, head).split():
        if V.rolloutPath.match(p):
            out.append(('ROLLOUT_MANUAL', f'{p}:1', '-', '(deploy file)'))
        if V.flagPaths and V.flagPaths.match(p):
            out.append(('FLAG_SLACK', f'{p}:1', '-', f'(path matches {V.flagPaths.pattern})'))
        source = tc.ext(p) in V.sourceExt and not tc.is_test(p)
        # #19011 changed only lines inside a file that already calls Go; the changed lines named nothing cross-service.
        if source and V.crossFile and (m := V.crossFile.search(git(wt, 'show', f'{head}:{p}'))):
            out.append(('CROSS_FILE', f'{p}:1', '-', f'(file uses {m.group(0)})'))
        if source and V.crossDirs and V.crossDirs.match(p):
            out.append(('CROSS_SERVICE', f'{p}:1', '-', '(a cross-service client)'))
    for n, line in enumerate(open(desc).read().splitlines() if desc else [], 1):
        if V.contract and V.contract.search(line):
            out.append(('CONSUMER_CONTRACT', f'description:{n}', '-', line.strip()[:120]))
        if V.descRollout.search(line):
            out.append(('ROLLOUT_MANUAL', f'description:{n}', '-', line.strip()[:120]))
    config_unread(wt, base, head, out)
    if V.sentry:
        for p in git(wt, 'diff', '--name-only', '--diff-filter=D', base, head).splitlines():
            if tc.ext(p) in V.sourceExt and not tc.is_test(p) and V.sentry.search(git(wt, 'show', f'{base}:{p}')):
                out.append(('SENTRY_REVIEW', f'{p}:-1', '-', '(sensitive data or Sentry in deleted file)'))
    path, hunk, cache, new_no, old_no = None, [], {}, 0, 0
    for line in git(wt, 'diff', '-U3', base, head, '--', *[f'*.{e}' for e in sorted(V.sourceExt)]).splitlines():
        if line.startswith('diff --git'):
            if path and hunk:
                scan_hunk(wt, head, path, hunk, cache, out)
            path, hunk = None, []
        elif line.startswith('+++ '):
            path = line[6:] if line.startswith('+++ b/') else None
        elif line.startswith('--- '):
            continue
        elif line.startswith('@@'):
            if path and hunk:
                scan_hunk(wt, head, path, hunk, cache, out)
            m = re.match(r'@@ -(\d+)(?:,\d+)? \+(\d+)', line)
            hunk, old_no, new_no = [], int(m.group(1)), int(m.group(2))
        elif path and line[:1] == '-':
            hunk.append(('-', old_no, line[1:]))
            old_no += 1
        elif path and line[:1] in '+ ':
            hunk.append((line[0], new_no, line[1:]))
            new_no += 1
            old_no += line[0] == ' '
    if path and hunk:
        scan_hunk(wt, head, path, hunk, cache, out)
    out.extend(value_origins(wt, base, head))
    seen = set()
    for row in out:
        if row[:2] not in seen:
            seen.add(row[:2])
            print('\t'.join(row))
    if not out:
        print('NONE')


if __name__ == '__main__':
    main(*sys.argv[1:5])
