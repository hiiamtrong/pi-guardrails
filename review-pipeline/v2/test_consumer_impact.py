import json
import os
import pathlib
import subprocess
import tempfile
import unittest
import sys
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import consumer_impact
import pipeline_ui

HEAD = 'a' * 40
REV = 'b' * 40
CODE = 'src/api.ts:12:fetch(feedUrl)\nsrc/feed.ts:34:parseLink(response)\n'


def evidence(head, name='web'):
    return f'Producer head: {head}\nConsumer revision: {REV}\nConsumer: {name}\n{CODE}'


class ConsumerImpact(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = pathlib.Path(self.tmp.name) / 'evidence' / '20103'
        self.base.mkdir(parents=True)
        self.path = self.base / 'consumer-impact.json'
        self.item = {'name': 'web', 'status': 'checked', 'revision': REV,
                     'call': 'src/api.ts:12 calls feed', 'usage': 'src/feed.ts:34 parses Link',
                     'evidence': 'web.txt'}
        self.data = {'producer_head': HEAD, 'discovery': 'Searched endpoint and Link in local client repos',
                     'consumers': [self.item]}
        (self.base / 'web.txt').write_text(evidence(HEAD))
        self.save()

    def save(self):
        self.path.write_text(json.dumps(self.data))

    def check(self, draft='- `web`: checked | follows Link, evidence/20103/web.txt', event='APPROVE'):
        return consumer_impact.check(self.path, HEAD, True, draft, event)

    def worktree(self, files=None):
        wt = self.base / 'worktree'
        wt.mkdir()
        subprocess.run(['git', 'init', '-q', str(wt)], check=True)
        for name, text in (files or {}).items():
            (wt / name).parent.mkdir(parents=True, exist_ok=True)
            (wt / name).write_text(text)
        subprocess.run(['git', '-C', str(wt), 'add', '-A'], check=True)
        subprocess.run(['git', '-C', str(wt), '-c', 'user.name=test', '-c', 'user.email=test@example.com',
                        'commit', '--allow-empty', '-qm', 'base'], check=True)
        return wt, subprocess.check_output(['git', '-C', str(wt), 'rev-parse', 'HEAD'], text=True).strip()

    def gate(self, wt, draft_text, trigger, step04=True, pr='20103'):
        draft = self.base / 'draft.md'
        draft.write_text(draft_text)
        triggers = self.base / 'triggers.tsv'
        triggers.write_text(trigger)
        expected = self.base / 'expected.tsv'
        expected.write_text('NONE\n')
        root = self.base.parent.parent
        cmd = [sys.executable, str(HERE / 'check_draft.py'), str(draft), *(['--step', '04'] if step04 else []),
               '--triggers', str(triggers), '--expected', str(expected), '--wt', str(wt), '--rv', str(root),
               '--evid-root', str(root), *(['--pr', pr] if pr else [])]
        return subprocess.run(cmd, capture_output=True, text=True)

    def test_map_and_checked_consumer(self):
        self.assertEqual(consumer_impact.check(self.path, HEAD, True), [])
        self.assertEqual(self.check(), [])

    def test_missing_manifest_invalid_head_and_inventory_fail(self):
        self.path.unlink()
        self.assertTrue(consumer_impact.check(self.path, HEAD, True))
        self.assertEqual(consumer_impact.check(self.path, HEAD, False), [])
        self.data['producer_head'] = 'old'
        self.data['consumers'] = []
        self.save()
        self.assertGreaterEqual(len(consumer_impact.check(self.path, HEAD, True)), 2)

    def test_every_consumer_is_listed_and_unavailable_blocks_approval(self):
        self.data['consumers'].append({'name': 'iOS', 'status': 'unavailable', 'reason': 'repository is not accessible'})
        self.save()
        draft = '- `web`: checked | follows Link, evidence/20103/web.txt\n- `iOS`: unavailable | no repo access'
        self.assertTrue(self.check(draft, 'APPROVE'))
        self.assertEqual(self.check(draft, 'COMMENT'), [])
        self.assertTrue(self.check(draft.splitlines()[0], 'COMMENT'))

    def test_affected_blocks_approval_and_head_revision_and_citations_are_required(self):
        self.item['status'] = 'affected'
        self.save()
        draft = '- `web`: affected | broken parser, evidence/20103/web.txt'
        self.assertTrue(self.check(draft, 'APPROVE'))
        self.assertEqual(self.check(draft, 'REQUEST_CHANGES'), [])
        self.item.update(revision='main', call='calls it', usage='reads it')
        self.save()
        self.assertGreaterEqual(len(self.check(draft, 'COMMENT')), 3)

    def test_a_citation_the_evidence_only_repeats_without_its_code_fails(self):
        self.item.update(call='x:1', usage='y:2')
        self.save()
        (self.base / 'web.txt').write_text(f'Producer head: {HEAD}\nConsumer revision: {REV}\nConsumer: web\nx:1\ny:2\n')
        self.assertTrue(any('path:line:code' in e for e in self.check()))
        (self.base / 'web.txt').write_text(f'Producer head: {HEAD}\nConsumer revision: {REV}\nConsumer: web\n')
        self.assertTrue(any('path:line:code' in e for e in self.check()))
        (self.base / 'web.txt').write_text(f'Producer head: {HEAD}\nConsumer revision: {REV}\nConsumer: web\nx:1:call()\ny:2:use()\n')
        self.assertEqual(self.check(), [])

    def test_line_12_is_not_proved_by_line_123(self):
        (self.base / 'web.txt').write_text(evidence(HEAD).replace('src/api.ts:12:', 'src/api.ts:123:'))
        self.assertTrue(any('src/api.ts:12' in e for e in self.check()))

    def test_evidence_must_identify_consumer_name(self):
        (self.base / 'web.txt').write_text(evidence(HEAD, name='other'))
        self.assertTrue(any('identify consumer' in e for e in self.check()))

    def test_unreadable_evidence_returns_an_error_instead_of_crashing(self):
        original = pathlib.Path.read_text

        def read(path, *args, **kwargs):
            if path.name == 'web.txt':
                raise PermissionError('denied')
            return original(path, *args, **kwargs)

        with mock.patch.object(pathlib.Path, 'read_text', read):
            self.assertTrue(any('could not be read' in e for e in self.check()))

    def test_evidence_must_be_within_pr_and_match_both_revisions(self):
        (self.base / 'web.txt').write_text('Producer head: old\n')
        self.assertTrue(self.check())
        self.item['evidence'] = '../../outside.txt'
        self.save()
        self.assertTrue(self.check())
        outside = self.base.parent / 'outside.txt'
        outside.write_text(evidence(HEAD))
        (self.base / 'link.txt').symlink_to(outside)
        self.item['evidence'] = 'link.txt'
        self.save()
        self.assertTrue(self.check())

    def test_wrong_types_and_duplicate_consumers_fail(self):
        self.data['consumers'] = [self.item, self.item, None]
        self.save()
        self.assertGreaterEqual(len(self.check()), 2)

    def test_outside_cli_and_ui_gate_fail_for_unavailable_approval(self):
        wt, head = self.worktree()
        self.data['producer_head'] = head
        self.data['consumers'] = [{'name': 'iOS', 'status': 'unavailable', 'reason': 'repository is not accessible'}]
        self.save()
        result = self.gate(wt, 'Planned event: `APPROVE`\n## Consumer impact\n- `iOS`: unavailable | no access\n',
                           'CONSUMER_CONTRACT\tapp.py:1\t-\tLink\n')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('iOS: unavailable cannot be approved', result.stdout)
        (self.base / '05-draft.log').write_text(result.stdout)
        steps = pipeline_ui.collect(self.base, {'05': 'FAIL'})
        self.assertEqual(pipeline_ui.status_of(steps['04']), 'fail')
        self.assertEqual(pipeline_ui.status_of(steps['05']), 'fail')

    def checked_draft(self):
        wt, head = self.worktree()
        self.data['producer_head'] = head
        self.save()
        (self.base / 'web.txt').write_text(evidence(head))
        return wt, 'Planned event: `COMMENT`\n## Consumer impact\n- `web`: checked | uses Link, evidence/20103/web.txt\n'

    def test_checked_cli_step_04_passes_without_manual_consumer_status(self):
        wt, draft = self.checked_draft()
        result = self.gate(wt, draft, 'CONSUMER_CONTRACT\tapp.py:1\t-\tLink\n')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('PASS   consumer', result.stdout)
        self.assertNotIn('MANUAL', result.stdout)
        (self.base / '05-draft.log').write_text(result.stdout)
        self.assertEqual(pipeline_ui.status_of(pipeline_ui.collect(self.base, {'05': 'PASS'})['04']), 'pass')

    def test_the_final_gate_that_done_04_runs_does_not_leave_step_04_waiting_for_a_human(self):
        wt, draft = self.checked_draft()
        result = self.gate(wt, draft, 'CONSUMER_CONTRACT\tapp.py:1\t-\tLink\n', step04=False)
        self.assertIn('MANUAL consumer-review', result.stdout)
        (self.base / '05-draft.log').write_text(result.stdout)
        steps = pipeline_ui.collect(self.base, {'05': 'FAIL'})
        self.assertEqual(pipeline_ui.status_of(steps['04']), 'pass')
        self.assertIn('consumer-review', [i['name'] for i in steps['05'] or []])

    def test_a_contract_trigger_needs_the_pr_number_but_cross_service_alone_needs_no_manifest(self):
        wt, draft = self.checked_draft()
        result = self.gate(wt, draft, 'CONSUMER_CONTRACT\tapp.py:1\t-\tLink\n', pr='')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('cần --pr để kiểm consumer impact', result.stdout)
        (self.base / 'consumer-impact.json').unlink()
        result = self.gate(wt, 'Planned event: `COMMENT`\n## Request thật qua service kia\n\nchưa kiểm: client của outbox\n',
                           'CROSS_SERVICE\tapp.py:1\t-\tclient.call()\n')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn('consumer', result.stdout)

    def test_a_manifest_that_exists_is_checked_even_without_a_contract_trigger(self):
        wt, draft = self.checked_draft()
        self.data['consumers'][0]['status'] = 'bogus'
        self.save()
        result = self.gate(wt, draft, 'NONE\n')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('FAIL   consumer', result.stdout)

    def test_a_tools_folder_built_before_the_guide_existed_still_prints_it(self):
        overlay = pathlib.Path(self.tmp.name) / 'tools' / 'v2'
        overlay.mkdir(parents=True)
        for item in HERE.iterdir():
            if item.is_file() and item.name not in ('consumer_impact.py', 'consumer-impact.md'):
                (overlay / item.name).symlink_to(item)
        rv = pathlib.Path(self.tmp.name) / 'rv'
        rv.mkdir()
        env = {'PATH': f'{pathlib.Path(sys.executable).parent}:/usr/bin:/bin', 'RV': str(rv), 'PYTHONDONTWRITEBYTECODE': '1'}
        done = subprocess.run([sys.executable, '-I', str(overlay / 'pipeline_step.py'), 'start', '1', '02'],
                              env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn('Consumer impact', done.stdout)

    NA = 'The diff only renames a test helper in tests/test_feed.py:12 and leaves the Link header code alone'

    def not_applicable(self, reason: object = NA, **extra):
        self.data = {'producer_head': HEAD, 'discovery': 'Keyword matched a negated sentence in the PR description', 'not_applicable': reason, **extra}
        self.save()

    def test_not_applicable_is_the_way_out_of_a_misfired_trigger_and_is_read_by_a_person(self):
        self.not_applicable()
        draft = f'- not-applicable | {self.NA}'
        self.assertEqual(consumer_impact.check(self.path, HEAD, True), [])
        self.assertEqual(self.check(draft, 'APPROVE'), [])

    def test_not_applicable_needs_a_reason_tied_to_the_diff_and_a_matching_draft_line(self):
        for reason in ('too short', 'a long enough reason that names no file or line anywhere at all', 7):
            self.not_applicable(reason)
            self.assertTrue(consumer_impact.check(self.path, HEAD, True), reason)
        self.not_applicable()
        self.assertTrue(any('draft must list' in e for e in self.check('', 'APPROVE')))
        self.not_applicable(consumers=[self.item])
        self.assertTrue(any('cannot be combined' in e for e in self.check(f'- not-applicable | {self.NA}')))

    def test_not_applicable_still_needs_the_producer_head(self):
        self.not_applicable()
        self.data['producer_head'] = 'old'
        self.save()
        self.assertTrue(consumer_impact.check(self.path, HEAD, True))

    def test_final_gate_asks_a_person_to_read_a_not_applicable_reason(self):
        wt, head = self.worktree({'tests/test_feed.py': 'line\n' * 20})
        self.not_applicable()
        self.data['producer_head'] = head
        self.save()
        result = self.gate(wt, f'Planned event: `APPROVE`\n## Consumer impact\n- not-applicable | {self.NA}\n',
                           'CONSUMER_CONTRACT\tapp.py:1\t-\tLink\n', step04=False)
        self.assertIn('MANUAL consumer-review', result.stdout)
        self.assertNotIn('FAIL   consumer ', result.stdout)

    def test_not_applicable_citations_must_exist_at_the_pr_head(self):
        wt, head = self.worktree({'tests/test_feed.py': 'line\n' * 20})
        draft = f'- not-applicable | {self.NA}'
        self.not_applicable()
        self.data['producer_head'] = head
        self.save()
        self.assertEqual(consumer_impact.check(self.path, head, True, draft, 'APPROVE', str(wt)), [])
        for reason in ('The contract is unchanged, see nowhere/ghost.py:999 where nothing happens at all',
                       'The diff only renames a helper in tests/test_feed.py:99 and leaves the header alone',
                       'The diff only renames a helper in tests/test_feed.py:0 and leaves the header alone'):
            self.not_applicable(reason)
            self.data['producer_head'] = head
            self.save()
            errors = consumer_impact.check(self.path, head, True, f'- not-applicable | {reason}', 'APPROVE', str(wt))
            self.assertTrue(any('do not exist' in e for e in errors), (reason, errors))

    def test_not_applicable_must_cite_a_file_the_pr_changes(self):
        wt, head = self.worktree({'README.md': 'a\nb\n', 'feeds.py': 'x\ny\n'})
        reason = 'The contract is unchanged, nothing about it moves; see README.md:1 for the project overview'
        self.not_applicable(reason)
        self.data['producer_head'] = head
        self.save()
        draft = f'- not-applicable | {reason}'
        errors = consumer_impact.check(self.path, head, True, draft, 'APPROVE', str(wt), ['feeds.py'])
        self.assertTrue(any('file the PR changes' in e for e in errors), errors)
        self.assertEqual(consumer_impact.check(self.path, head, True, draft, 'APPROVE', str(wt), ['README.md']), [])
        self.assertEqual(consumer_impact.check(self.path, head, True, draft, 'APPROVE', str(wt), None), [])
        self.not_applicable(reason.replace('README.md:1', './feeds.py:2'))
        self.data['producer_head'] = head
        self.save()
        self.assertEqual(consumer_impact.check(self.path, head, True, '- not-applicable | ' + reason.replace('README.md:1', './feeds.py:2'),
                                               'APPROVE', str(wt), ['feeds.py']), [])

    def test_cli_changed_list_reaches_the_not_applicable_check(self):
        wt, head = self.worktree({'README.md': 'a\nb\n'})
        self.not_applicable('The contract is unchanged, nothing about it moves; see README.md:1 for the overview')
        self.data['producer_head'] = head
        self.save()
        listing = self.base / 'changed.txt'
        script = HERE / 'consumer_impact.py'
        listing.write_text('feeds.py\n')
        done = subprocess.run([sys.executable, str(script), str(self.path), '--head', head, '--wt', str(wt), '--changed', str(listing)],
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, 1, done.stdout)
        self.assertIn('file the PR changes', done.stdout)
        listing.write_text('README.md\n')
        done = subprocess.run([sys.executable, str(script), str(self.path), '--head', head, '--wt', str(wt), '--changed', str(listing)],
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout)

    def test_check_draft_passes_the_changed_list_to_the_consumer_check(self):
        wt, head = self.worktree({'README.md': 'a\nb\n'})
        reason = 'The contract is unchanged, nothing about it moves; see README.md:1 for the overview'
        self.not_applicable(reason)
        self.data['producer_head'] = head
        self.save()
        (self.base / 'changed.txt').write_text('feeds.py\n')
        draft = self.base / 'draft.md'
        draft.write_text(f'Planned event: `APPROVE`\n## Consumer impact\n- not-applicable | {reason}\n')
        (self.base / 'triggers.tsv').write_text('CONSUMER_CONTRACT\tapp.py:1\t-\tLink\n')
        (self.base / 'expected.tsv').write_text('NONE\n')
        root = self.base.parent.parent
        cmd = [sys.executable, str(HERE / 'check_draft.py'), str(draft), '--step', '04', '--triggers', str(self.base / 'triggers.tsv'),
               '--expected', str(self.base / 'expected.tsv'), '--wt', str(wt), '--rv', str(root), '--evid-root', str(root), '--pr', '20103']
        done = subprocess.run(cmd + ['--changed', str(self.base / 'changed.txt')], capture_output=True, text=True)
        self.assertEqual(done.returncode, 1, done.stdout)
        self.assertIn('file the PR changes', done.stdout)
        (self.base / 'changed.txt').write_text('README.md\n')
        done = subprocess.run(cmd + ['--changed', str(self.base / 'changed.txt')], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout)

    def test_a_line_break_or_extra_spaces_in_the_reason_do_not_hide_it_from_the_draft_check(self):
        reason = 'The diff only renames a  helper in\ntests/test_feed.py:12 and leaves the Link header alone'
        self.not_applicable(reason)
        draft = '- not-applicable | The diff only renames a helper in tests/test_feed.py:12 and leaves the Link header alone'
        self.assertEqual(self.check(draft, 'APPROVE'), [])
        self.assertEqual(self.check('- not-applicable | The diff only renames a helper in\ntests/test_feed.py:12 and more', 'APPROVE'), [])
        self.assertTrue(self.check('- not-applicable | something else entirely written here', 'APPROVE'))

    def test_a_time_of_day_in_the_reason_is_not_a_citation(self):
        self.not_applicable('Checked at 10:30 and the diff only touches tests with no contract change at all')
        self.assertTrue(any('cites a file:line' in e for e in consumer_impact.check(self.path, HEAD, True)))

    def test_the_draft_line_must_carry_the_manifest_reason(self):
        self.not_applicable()
        self.assertTrue(any('draft must list' in e for e in self.check('- not-applicable | looks fine to me', 'APPROVE')))

    def test_a_symlinked_manifest_is_refused(self):
        self.not_applicable()
        outside = pathlib.Path(self.tmp.name) / 'elsewhere.json'
        outside.write_text(self.path.read_text())
        self.path.unlink()
        self.path.symlink_to(outside)
        self.assertEqual(consumer_impact.check(self.path, HEAD, True), ['the manifest and the PR evidence folder must not be symlinks'])

    def test_a_symlinked_evidence_folder_is_refused(self):
        outside = pathlib.Path(self.tmp.name) / 'outside'
        outside.mkdir()
        (outside / 'consumer-impact.json').write_text(self.path.read_text())
        (outside / 'web.txt').write_text(evidence(HEAD))
        link = self.base.parent / '2'
        link.symlink_to(outside, target_is_directory=True)
        draft = '- `web`: checked | follows Link, evidence/2/web.txt'
        self.assertEqual(consumer_impact.check(link / 'consumer-impact.json', HEAD, True, draft, 'APPROVE'),
                         ['the manifest and the PR evidence folder must not be symlinks'])

    def test_cli_exit_codes_and_required_missing_manifest(self):
        script = HERE / 'consumer_impact.py'
        done = subprocess.run([sys.executable, str(script), str(self.path), '--head', HEAD, '--required'],
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn('CONSUMER: PASS', done.stdout)
        self.path.unlink()
        done = subprocess.run([sys.executable, str(script), str(self.path), '--head', HEAD, '--required'],
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, 1)
        self.assertIn('CONSUMER: FAIL', done.stdout)


if __name__ == '__main__':
    unittest.main()
