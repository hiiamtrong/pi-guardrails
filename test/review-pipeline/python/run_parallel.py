"""Run every test class in this folder in its own process, 8 at a time. Run in one process they take about 3 minutes."""
import pathlib
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor

HERE = pathlib.Path(__file__).resolve().parent


def cases(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from cases(item)
        else:
            yield item


def run(name):
    return subprocess.run([sys.executable, '-m', 'unittest', name], cwd=HERE, capture_output=True, text=True)


# A file that cannot be imported is listed as a _FailedTest, whose name fails to load again in run().
tests = [case.id() for case in cases(unittest.defaultTestLoader.discover(str(HERE)))]
names = sorted({test.rsplit('.', 1)[0] for test in tests})
with ThreadPoolExecutor(8) as pool:
    failed = [done for done in pool.map(run, names) if done.returncode]
for done in failed:
    print(done.stdout + done.stderr)
print(f'{len(tests)} tests in {len(names)} classes, {len(failed)} classes failed')
sys.exit(1 if failed or not tests else 0)
