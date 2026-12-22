#!/usr/bin/env python3.12
"""Launcher kept under the old name, which a review started before the port still runs. The page is src/pipeline_ui.ts."""
import os
import pathlib
import sys

script = pathlib.Path(__file__).resolve().parent / 'src/pipeline_ui.ts'
os.execvp('node', ['node', '--experimental-strip-types', '--no-warnings', str(script), *sys.argv[1:]])
