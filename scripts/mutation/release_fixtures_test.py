import unittest
from release_fixtures import classify, change, ROWS


class Attribution(unittest.TestCase):
    def test_unrelated_assertions(self):
        for key, _, _, _, _, name, marker in ROWS:
            good = (0, [{"type": "pass", "name": name, "skip": False}])
            for message in ["Expected values to be strictly deep-equal:", "Expected values to be strictly equal:"]:
                bad = (1, [dict(type="fail", name=name, code="ERR_ASSERTION", message=message)])
                self.assertEqual(classify(good, bad, good, name, marker), "ERROR", key)

    def test_unique(self):
        self.assertEqual(change("abc", "b", "x"), "axc")
        for anchor in ["", "a", "missing"]:
            with self.assertRaises(ValueError):
                change("aa", anchor, "x")

    def test_evidence(self):
        good = (0, [{"type": "pass", "name": "case", "skip": False}])
        failure = dict(type="fail", name="case", code="ERR_ASSERTION", message="wanted")
        bad = (1, [failure])
        self.assertEqual(classify(good, bad, good, "case", "wanted"), "KILLED")
        self.assertEqual(classify(good, good, good, "case", "wanted"), "SURVIVED")
        for other in [(1, []), (1, [failure, failure]), (-9, [failure]),
                      (1, [dict(failure, code="SyntaxError")]),
                      (1, [dict(failure, message="other")]),
                      (1, [dict(failure, name="other")])]:
            self.assertEqual(classify(good, other, good, "case", "wanted"), "ERROR")
        self.assertEqual(classify(bad, bad, good, "case", "wanted"), "BLOCKED")
        self.assertEqual(classify(good, bad, bad, "case", "wanted"), "ERROR")


if __name__ == "__main__":
    unittest.main()
