#!/usr/bin/env python3.12
"""Launcher kept under the old name. The reader is src/xlsx_rows.ts.

Usage: python3.12 reports/reviews/tools/xlsx_rows.py <file.xlsx> > rows.json
"""
import os
import pathlib
import sys

if __name__ == '__main__':
    script = pathlib.Path(__file__).resolve().parent / 'src/xlsx_rows.ts'
    os.execvp('node', ['node', '--experimental-strip-types', '--no-warnings', str(script), *sys.argv[1:]])
