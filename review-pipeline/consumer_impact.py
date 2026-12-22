#!/usr/bin/env python3.12
"""Structural consumer-impact gate; citations and conclusions still require human review."""
import argparse
import json
import pathlib
import re
import subprocess

SHA = re.compile(r'[0-9a-f]{40}')
CITATION = re.compile(r'[\w./-]+:\d+')


def check_evidence(path, item, name, head, rev, citations, row):
    """The evidence file of a checked or affected consumer: inside the PR's evidence folder, naming consumer, heads and the cited code."""
    ref = item.get('evidence')
    if not isinstance(ref, str) or not ref:
        return [f'{name}: evidence file required']
    base = path.parent.resolve()
    file = (base / ref).resolve()
    if not file.is_relative_to(base) or not file.is_file():
        return [f'{name}: evidence file must exist under this PR evidence directory']
    errors = []
    if row and f'evidence/{path.parent.name}/{ref}' not in row.group(1):
        errors.append(f'{name}: draft must cite the consumer evidence')
    try:
        lines = file.read_text(errors='replace').splitlines()
    except OSError:
        return errors + [f'{name}: evidence file could not be read']
    if any(line not in lines for line in (f'Producer head: {head}', f'Consumer revision: {rev}', f'Consumer: {name}')):
        errors.append(f'{name}: evidence must identify consumer, producer head and consumer revision')
    text = '\n'.join(lines)
    # `git grep -n` prints `path:line:code`: a citation the evidence only repeats, without the code on that line, proves nothing.
    missing = sorted(c for c in citations if not re.search(rf'(?m)^\s*{re.escape(c)}:\s*\S', text))
    if missing:
        errors.append(f'{name}: evidence must show each cited location with its code as `path:line:code` (git grep -n output): {missing}')
    return errors


def check_consumer(path, item, head, draft, event):
    name = item['name']
    status = item.get('status')
    if status not in ('checked', 'affected', 'unavailable'):
        return [f'{name}: status must be checked, affected or unavailable']
    errors = []
    row = re.search(rf'(?m)^- `{re.escape(name)}`: {status}\s*\|\s*(\S[^\n]*)$', draft)
    if not row:
        errors.append(f'{name}: draft must list the same status and explain the result or limitation')
    if status == 'unavailable':
        reason = item.get('reason')
        if not isinstance(reason, str) or len(reason.strip()) < 15:
            errors.append(f'{name}: explain the access or discovery limitation')
    else:
        rev = item.get('revision')
        if not isinstance(rev, str) or not SHA.fullmatch(rev):
            errors.append(f'{name}: consumer revision must be a full commit SHA')
        citations = set()
        for key in ('call', 'usage'):
            value = item.get(key)
            if isinstance(value, str) and CITATION.search(value):
                citations.update(CITATION.findall(value))
            else:
                errors.append(f'{name}: {key} needs an explanation and file:line citation')
        errors += check_evidence(path, item, name, head, rev, citations, row)
    if event == 'APPROVE' and status != 'checked':
        errors.append(f'{name}: {status} cannot be approved without resolution')
    return errors


def location_exists(wt, head, citation):
    """`path:line` names a line that exists in the worktree at the PR head."""
    path, _, line = citation.rpartition(':')
    shown = subprocess.run(['git', '-C', wt, 'show', f'{head}:{path}'], capture_output=True, text=True)
    return shown.returncode == 0 and 1 <= int(line) <= len(shown.stdout.splitlines())


def read_changed(listing):
    """The files the PR changes, one path per line (pipeline_status.sh writes them to $WORK/changed.txt)."""
    return pathlib.Path(listing).read_text().splitlines()


def check_not_applicable(reason, draft, wt=None, head=None, changed=None):
    """The way out of a keyword trigger that misfired: a reason tied to real lines of the diff, repeated in the draft, and read by a person (the gate prints MANUAL)."""
    # A citation names a path (a dot or a slash), so a time like 10:30 in the sentence is not one.
    cites = [c for c in CITATION.findall(reason) if re.search(r'[./]', c.rpartition(':')[0])] if isinstance(reason, str) else []
    if not isinstance(reason, str) or len(reason.strip()) < 40 or not cites:
        return ['not_applicable needs a reason of at least 40 characters that cites a file:line of the diff']
    errors = []
    missing = [c for c in cites if wt and not location_exists(wt, head, c)]
    if missing:
        errors.append(f'not_applicable cites locations that do not exist at the PR head: {missing}')
    # A line that exists proves nothing about a diff that never touches it: one cited file must be a file the PR changes.
    if changed is not None and not any(c.rpartition(':')[0].removeprefix('./') in changed for c in cites):
        errors.append('not_applicable must cite at least one file the PR changes')
    # Words, not characters, so a line break or extra spaces in the draft do not hide the reason.
    words = ' '.join(reason.split())[:40].split(' ')
    if draft is not None and not re.search(r'(?m)^- not-applicable \| ' + r'\s+'.join(re.escape(w) for w in words), draft):
        errors.append('draft must list `- not-applicable | <the reason>` under Consumer impact')
    return errors


def check(path, head, required, draft=None, event=None, wt=None, changed=None):
    if not path.exists() and not required:
        return []
    if path.is_symlink() or path.parent.is_symlink() or path.parent.parent.is_symlink():
        return ['the manifest and the PR evidence folder must not be symlinks']
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return ['missing or invalid consumer-impact.json']
    if not isinstance(data, dict):
        return ['consumer-impact.json must be an object']
    errors = []
    if not SHA.fullmatch(head) or data.get('producer_head') != head:
        errors.append('producer_head must match the current full PR head')
    discovery = data.get('discovery')
    if not isinstance(discovery, str) or len(discovery.strip()) < 20:
        errors.append('discovery must describe sources searched and limits')
    if 'not_applicable' in data:
        if data.get('consumers'):
            errors.append('not_applicable cannot be combined with consumers')
        return errors + check_not_applicable(data['not_applicable'], draft, wt, head, changed)
    consumers = data.get('consumers')
    if not isinstance(consumers, list) or not consumers:
        return errors + ['list at least one candidate, including unavailable or unknown consumers']
    names = set()
    for item in consumers:
        name = item.get('name') if isinstance(item, dict) else None
        if not isinstance(name, str) or not name.strip() or name in names:
            errors.append('consumer must be an object with a nonempty unique name')
            continue
        names.add(name)
        if draft is not None:
            errors += check_consumer(path, item, head, draft, event)
    return errors


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('path', type=pathlib.Path)
    parser.add_argument('--head', required=True)
    parser.add_argument('--required', action='store_true')
    parser.add_argument('--wt', help='worktree of the PR head: a not_applicable citation must exist there')
    parser.add_argument('--changed', help='file listing the paths the PR changes: a not_applicable reason must cite one of them')
    args = parser.parse_args()
    errors = check(args.path, args.head, args.required, wt=args.wt, changed=read_changed(args.changed) if args.changed else None)
    for error in errors:
        print(f'CONSUMER: FAIL   map {error}')
    if not errors:
        print('CONSUMER: PASS   map consumer inventory checked structurally')
    raise SystemExit(bool(errors))


if __name__ == '__main__':
    main()
