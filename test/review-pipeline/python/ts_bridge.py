"""Lets the Python tests call the exports of a TypeScript gate module, one node process per call."""
import json
import pathlib
import subprocess
import sys
from typing import Any

HERE = pathlib.Path(__file__).resolve().parents[3] / 'review-pipeline'
SCRIPT = '''
const [file, name, args] = process.argv.slice(2);
const module = await import(file);
if (name === undefined) {
  console.log(JSON.stringify(Object.fromEntries(Object.entries(module).map(([key, value]) => [key, typeof value === 'function' ? { function: true } : { value }]))));
} else {
  const log = console.log;
  let out = '';
  console.log = (...parts) => { out += parts.join(' ') + '\\n'; };
  const value = module[name](...JSON.parse(args));
  log(JSON.stringify({ value: value ?? null, results: module.results ?? [], out }));
}
'''


class TsModule:
    def __init__(self, name, folder='src/gates'):
        self._file = str(HERE / folder / f'{name}.ts')
        self.results = []
        self._exports = self._node()

    def _node(self, *argv):
        done = subprocess.run(['node', '--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', SCRIPT, '-', self._file, *argv],
                              capture_output=True, text=True)
        if done.returncode:
            raise RuntimeError(done.stderr)
        try:
            return json.loads(done.stdout)
        except json.JSONDecodeError as error:
            # A module writing to stdout past console.log lands in front of the reply.
            raise RuntimeError(f'not a reply: {done.stdout!r}') from error

    def __getattr__(self, name: str) -> Any:
        first, *rest = name.split('_')
        key = name if name.isupper() else first + ''.join(word.capitalize() for word in rest)
        export = self._exports.get(key)
        if export is None:
            raise AttributeError(name)
        if 'function' not in export:
            return export['value']

        def call(*args):
            while args and args[-1] is None:  # an omitted argument has to reach the TypeScript default, which null would not
                args = args[:-1]
            reply = self._node(key, json.dumps(args, default=str))
            self.results.extend(reply['results'])
            sys.stdout.write(reply['out'])
            return reply['value']
        return call
