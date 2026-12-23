#!/usr/bin/env python3.12
"""Launcher kept under the old name, which a project's fetch_ticket.sh calls. The reader is src/notion_ticket.ts."""
import os
import pathlib
import sys

if __name__ == '__main__':
    script = pathlib.Path(__file__).resolve().parent / 'src/notion_ticket.ts'
    os.execvp('node', ['node', '--experimental-strip-types', '--no-warnings', str(script), *sys.argv[1:]])
