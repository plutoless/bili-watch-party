"""Negative cases for journal-bound recovery. No Docker or SSH access."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_pair_recovery as pair


class ReplacementTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "journal"
        self.old, self.caddy, self.new, self.preview = (c * 64 for c in "abcd")
        self.nonce = "1" * 64
        self.record = {"prior": {"host": "original", "web": "prior"}, "candidate": {"host": {"app": "candidate"}},
                       "forward": {"path": "/candidate"}, "snapshot": {}, "generation": "2" * 64, "before": {"app": self.old, "caddy": self.caddy}}
        pair.durable(self.path.parent / ("used-" + self.nonce), self.record["generation"])
        self.item = {"Id": self.new, "State": {"Status": "created", "StartedAt": "0001-01-01T00:00:00Z"},
                     "Config": {"Labels": {pair.NONCE_LABEL: self.nonce, pair.PREFIX + "replace": "app-1", pair.PREFIX + "project.config_files": "/candidate",
                               pair.PREFIX + "oneoff": "False", pair.PREFIX + "container-number": "1"}},
                     "RestartCount": 0, "Name": "/" + self.old[:12] + "_fixture-app-1",
                     "identity": "candidate"}
        self.inventory = {self.new: self.item, self.old: {"Id": self.old, "Name": "/fixture-app-1"},
                          self.caddy: {"Id": self.caddy}, self.preview: {"Id": self.preview}}
        self.removed = []
        self.host = SimpleNamespace(intent={"nonce": self.nonce, "preview": {"id": self.preview}},
                                    inventory=lambda: self.inventory, original_services=self.original_services,
                                    identify=lambda *_: "original", service_identity=lambda item, _: item["identity"],
                                    run=self.remove, rollback_command=lambda *_: None, validate_marker=lambda *_: None)

    def original_services(self, items, healthy):
        self.assertEqual(set(items), {self.old, self.caddy, self.preview})
        return items[self.old], items[self.caddy]

    def remove(self, command, cid):
        self.assertEqual(command, "rm")
        self.assertEqual(pair.read(self.path)["cleanup"], cid)
        self.removed.append(cid)
        del self.inventory[cid]
        raise ConnectionError("lost rm reply")

    def recover(self):
        pair.reconcile_replacement(self.path, self.record, self.host, SimpleNamespace(observe=lambda: "prior"))

    def test_reserved_label_requires_matching_authenticated_intent(self):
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

    def test_refusals_do_not_mutate(self):
        mutations = [(("Config", "Labels", pair.NONCE_LABEL), None),
                     (("Config", "Labels", pair.NONCE_LABEL), "3" * 64),
                     (("Config", "Labels", pair.PREFIX + "container-number"), "2"),
                     (("Config", "Labels", pair.PREFIX + "replace"), "app-2"),
                     (("State", "Status"), "exited"), (("State", "StartedAt"), "yesterday"),
                     (("RestartCount",), 1), (("Name",), "/other"), (("identity",), "foreign")]
        for keys, value in mutations:
            with self.subTest(keys=keys, value=value):
                altered = copy.deepcopy(self.item)
                field = altered
                for key in keys[:-1]:
                    field = field[key]
                field[keys[-1]] = value
                self.inventory[self.new] = altered
                with self.assertRaises(RuntimeError):
                    self.recover()
        self.inventory[self.new] = self.item
        self.inventory["other"] = self.item
        with self.assertRaises(RuntimeError):
            self.recover()
        del self.inventory["other"]
        self.record["generation"] = "3" * 64
        with self.assertRaises(RuntimeError):
            self.recover()
        self.assertFalse(self.removed)
        self.assertFalse(self.path.exists())

    def test_lost_removal_response_reconciles_recorded_id(self):
        with self.assertRaises(ConnectionError):
            self.recover()
        self.record = json.loads(self.path.read_text())
        self.recover()
        self.assertEqual(self.removed, [self.new])
        self.inventory["other"] = self.item
        with self.assertRaises(RuntimeError):
            self.recover()
        self.assertEqual(self.removed, [self.new])


if __name__ == "__main__":
    unittest.main()
