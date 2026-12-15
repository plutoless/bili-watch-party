"""Offline checks for the retained deployment marker."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_pair_recovery as pair


class MarkerTests(unittest.TestCase):
    def test_reserved_label_requires_matching_authenticated_intent(self):
        self.nonce = "1" * 64
        host = pair.ComposePair("fixture", [])
        effective = {"services": {"app": {"labels": {pair.NONCE_LABEL: self.nonce}}}}
        host.render_snapshot = lambda *_: ([], effective)
        host.run = lambda *_: b"2.40.3+ds2-0ubuntu2"
        candidate = {"app": {"directory": "/candidate"}}
        with self.assertRaisesRegex(RuntimeError, "Unclaimed"):
            host.validate_marker(candidate, {})
        host.intent = {"nonce": self.nonce, "exclusiveWriters": True}
        host.validate_marker(candidate, {})
        effective["services"]["app"]["labels"].clear()
        with self.assertRaisesRegex(RuntimeError, "binding"):
            host.validate_marker(candidate, {})


if __name__ == "__main__":
    unittest.main()
