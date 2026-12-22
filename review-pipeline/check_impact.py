#!/usr/bin/env python3.12
"""Launcher kept under the old name, which project steps call. The check is src/gates/check_impact.ts."""
import os
import pathlib
import sys

script = pathlib.Path(__file__).resolve().parent / 'src/gates/check_impact.ts'
os.execvp('node', ['node', '--experimental-strip-types', '--no-warnings', str(script), *sys.argv[1:]])
