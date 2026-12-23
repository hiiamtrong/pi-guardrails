#!/usr/bin/env python3.12
"""Launcher kept under the old name, which the /review-pr extension calls. The runner is src/pipeline_step.ts."""
import os
import pathlib
import sys

# Only when run: an import must not replace the importing Python with node.
if __name__ == '__main__':
    script = pathlib.Path(__file__).resolve().parent / 'src/pipeline_step.ts'
    # Not resolved: this file is linked into the tools folder, and project overrides live there.
    tools = pathlib.Path(os.path.abspath(__file__)).parent
    os.execvp('node', ['node', '--experimental-strip-types', '--no-warnings', str(script), str(tools), *sys.argv[1:]])
