"""Self-tests for the supplemental package policy checker, using fixture data only."""
import unittest
from unittest.mock import patch

from release_package import qualify

STEPS = b"""jobs:
  package:
    steps:
      - name: Test
        timeout-minutes: 90
        run: npm --prefix cli test
      - run: bash scripts/security_gates.sh
      - run: cmp "$RUNNER_TEMP/dist/nexus-linux-x86_64-$GITHUB_REF_NAME.tar.gz" "$RUNNER_TEMP/repro-check/nexus-linux-x86_64-$GITHUB_REF_NAME.tar.gz"
      - run: cyclonedx validate --input-file "$RUNNER_TEMP/dist/sbom.cdx.json" --fail-on-errors
"""


class ReleaseControls(unittest.TestCase):
    def test_rejects_old_bound(self):
        with patch('release_package.snapshot', return_value=STEPS.replace(b'90', b'45')):
            with self.assertRaisesRegex(ValueError, 'timeout'):
                qualify('a' * 40)

    def test_rejects_ambiguous_step(self):
        with patch('release_package.snapshot', return_value=STEPS + b'      - run: bash scripts/security_gates.sh\n'):
            with self.assertRaisesRegex(ValueError, 'ambiguous security'):
                qualify('a' * 40)

    def test_rejects_changed_source(self):
        with patch('release_package.snapshot', side_effect=[STEPS, STEPS + b'\n']):
            with self.assertRaisesRegex(ValueError, 'restoration'):
                qualify('a' * 40)

    def test_rejects_duplicate_keys(self):
        duplicate = STEPS.replace(b'        timeout-minutes: 90', b'        timeout-minutes: 45\n        timeout-minutes: 90')
        with patch('release_package.snapshot', return_value=duplicate):
            with self.assertRaisesRegex(ValueError, 'duplicate'):
                qualify('a' * 40)

    def test_controls(self):
        with patch('release_package.snapshot', return_value=STEPS):
            report = qualify('a' * 40)
        self.assertEqual(report['results'], {
            key: 'KILLED' for key in ('timeout', 'security', 'archive', 'sbom')
        })


if __name__ == '__main__':
    unittest.main()
