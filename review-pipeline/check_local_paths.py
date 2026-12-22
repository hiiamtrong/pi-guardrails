#!/usr/bin/env python3.12
"""check_local_paths.py <file>... | --text <text> | --payload <json>...   [--json]

Text that goes to GitHub must not cite a path only this machine has. This is the one place that rule lives:
check_draft.py and post_guard.template.sh both use it. Exit 0 clean, 1 on a hit, 2 on bad usage.
`--payload` reads a review or reply JSON and checks `body` and every `comments[].body`.
"""
import argparse
import json
import pathlib
import re
import sys

# The PR reader opens this text on GitHub, where a path that exists on my machine only is a dead end: a claim names
# a test, a `file:dòng` in the diff, a PR or a commit instead, and the run log stays in the draft. #19823 shipped a
# body citing `evidence/19823/runs.txt` and the author could not open it.
# Only the pipeline's own dirs under /tmp and ~: a finding about code that writes to `/tmp/report.csv` (or a suggestion block) names those legitimately.
LOCAL_ONLY = re.compile(r'(?<![\w/])(?:\.{1,2}/)?(?:evidence/|reports/reviews/|/Users/|/tmp/rv/|~/\.pi/)[^\s`)\'"]*')


def scan(texts):
    """The sorted, de-duplicated local paths across a list of strings."""
    return sorted({hit for text in texts for hit in LOCAL_ONLY.findall(text)})


def payload_texts(payload):
    """The strings a review or reply POST sends: the body and every inline comment's body."""
    return [payload.get('body') or '', *(c.get('body') or '' for c in payload.get('comments') or [])]


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('files', nargs='*')
    ap.add_argument('--text')
    ap.add_argument('--payload', action='store_true', help='the files are review/reply JSON, not plain text')
    ap.add_argument('--json', action='store_true')
    try:
        args = ap.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0
    if (args.text is None) == (not args.files):
        print('give files or --text, not both and not neither', file=sys.stderr)
        return 2
    sources = [('--text', args.text)] if args.text is not None else []
    for name in args.files:
        try:
            raw = pathlib.Path(name).read_text(encoding='utf-8')
            sources.append((name, '\n'.join(payload_texts(json.loads(raw))) if args.payload else raw))
        except (OSError, ValueError, AttributeError) as e:
            print(f'cannot read {name}: {e}', file=sys.stderr)
            return 2
    hits = [{'file': name, 'match': m} for name, text in sources for m in scan([text])]
    if args.json:
        print(json.dumps({'ok': not hits, 'hits': hits, 'checked': len(sources)}, ensure_ascii=False))
    else:
        for h in hits:
            print(f"{h['file']}: {h['match']}", file=sys.stderr)
    return 1 if hits else 0


if __name__ == '__main__':
    sys.exit(main())
