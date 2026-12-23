#!/usr/bin/env python3.12
"""Launcher: the board is src/board.ts. This name is what the extension, the README and the tools folder run."""
import os
import pathlib
import sys

os.execvp('node', ['node', '--experimental-strip-types', '--no-warnings', str(pathlib.Path(__file__).resolve().parent / 'src/board.ts'), *sys.argv[1:]])
