#!/usr/bin/env python3.12
"""Launcher kept under the old name, which project steps call. The builder is src/gates/build_payload.ts."""
import os
import pathlib
import sys

script = pathlib.Path(__file__).resolve().parent / 'src/gates/build_payload.ts'
# Not resolved: this file is linked into <reviews>/tools, and the drafts are beside that folder, not beside the engine.
reviews = pathlib.Path(os.path.abspath(__file__)).parent.parent
os.execvp('node', ['node', '--experimental-strip-types', '--no-warnings', str(script), str(reviews), *sys.argv[1:]])
