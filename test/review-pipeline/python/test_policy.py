import json
import os
import pathlib
import subprocess
import tempfile
import unittest


HERE = pathlib.Path(__file__).resolve().parents[3] / 'review-pipeline'


def step(rv, *args, **env):
    full = dict(os.environ, RV=str(rv), HANDBOOK=str(rv / 'AGENTS.md'), REVIEWER='someone', REPO='o/r', WT_PREFIX='wt-', REVIEW_PIPELINE_HOME=str(rv), **env)
    return subprocess.run([str(HERE / 'rv'), 'pipeline_step', *args], env=full, capture_output=True, text=True, timeout=60)


def events(rv, pr):
    path = rv / 'reports' / 'reviews' / 'evidence' / pr / 'gates' / 'events.jsonl'
    return [json.loads(line) for line in path.read_text().splitlines()]


class PolicyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.rv = pathlib.Path(self.tmp.name)
        (self.rv / 'AGENTS.md').write_text('# handbook\n')

    def tearDown(self):
        self.tmp.cleanup()

    def test_a_step_whose_gate_is_off_passes_with_an_info_line_and_runs_no_gate(self):
        r = step(self.rv, 'done', '77', '02', GATES='00 06')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('pass (không có gate máy)', r.stdout)
        done = events(self.rv, '77')[-1]
        self.assertEqual((done['step'], done['state'], done['verdict']), ('02', 'done', 'pass'))
        self.assertEqual([i['st'] for i in done['items']], ['INFO'])

    def test_step_04_follows_the_draft_gate(self):
        off = step(self.rv, 'done', '78', '04', GATES='00 06')
        self.assertIn('không có gate máy', off.stdout)
        # with 05 on, 04 goes the normal way and needs rv pipeline_status, which stops here without a worktree
        on = step(self.rv, 'done', '79', '04', GATES='00 05')
        self.assertNotIn('không có gate máy', on.stdout)

    def test_no_gates_setting_keeps_every_gate(self):
        r = step(self.rv, 'done', '80', '02')
        self.assertNotIn('không có gate máy', r.stdout)

    def test_intake_is_never_switched_off(self):
        r = step(self.rv, 'done', '81', '00', GATES='06')
        self.assertNotIn('không có gate máy', r.stdout)



if __name__ == '__main__':
    unittest.main()
