#!/usr/bin/env python3
"""Additional null-payload regressions; keep the pre-existing baseline verifier unchanged."""
import importlib.util
from pathlib import Path
import unittest

BASELINE_TEST = Path(__file__).with_name("test-configure-github-community.py")
spec = importlib.util.spec_from_file_location("community_baseline_tests", BASELINE_TEST)
baseline_tests = importlib.util.module_from_spec(spec)
spec.loader.exec_module(baseline_tests)


class NullPayloadChecks(unittest.TestCase):
    def assert_fails_before_mutation(self, overrides):
        result, calls, output, _ = baseline_tests.AdministrationChecks().run_helper(overrides=overrides)
        self.assertEqual(result, 1)
        self.assertIn("UNRESOLVED:", output)
        self.assertNotIn("settings verified", output)
        self.assertFalse(any(method in {"PATCH", "POST", "PUT", "DELETE"} for method, _, _ in calls))

    def test_null_topics_refuse_to_overwrite_unknown_existing_topics(self):
        self.assert_fails_before_mutation({
            "": {
                "permissions": {"admin": True},
                "topics": None,
            },
        })

    def test_null_or_malformed_label_inventory_fails_before_mutation(self):
        for payload in (None, [None], [{"name": None}]):
            with self.subTest(payload=payload):
                self.assert_fails_before_mutation({
                    "/labels?per_page=100&page=1": payload,
                })


if __name__ == "__main__":
    unittest.main()
