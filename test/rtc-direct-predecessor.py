"""Direct placement admission uses the serving snapshot and refuses drift before invoking a pull."""
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import rtc_direct_predecessor as direct

tree = "a"*40
commit = "tree " + tree + "\n\nfixture\n"
head = hashlib.sha1(f"commit {len(commit)}\0{commit}".encode()).hexdigest()
prior = {"release": "1"*40}
for mismatch in (False, True):
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root/"compose-project").write_text("fixture")
        web = Mock()
        web.observe.return_value = {"release":"other"}
        with patch("rtc_publication_receipt.validated"), patch("rtc_cache_host.place") as place:
            def run():
                return direct.capture_and_place(root,root,root,[],web,prior,{},head=head,tree=tree,commit=commit,
                    server_hashes={},receipts=[b"qualified",b"published"],reader="fixture",token="synthetic")
            if mismatch:
                try: run()
                except RuntimeError as exc: assert str(exc) == "Active release or alias drift"
                else: raise AssertionError("Accepted alias drift")
                place.assert_not_called()
                assert not (root/"active").exists()
            else:
                with patch.object(direct,"capture",return_value={"prior":{"app":{"release":prior["release"]}}, "snapshot":{"sha256":"fixture"}}):
                    result = run()
                place.assert_called_once()
                record = json.loads((root/result["generation"]).read_bytes())
                assert record["prior"]["app"] == prior and record["snapshot"]["sha256"] == "fixture"
                assert "synthetic" not in (root/result["generation"]).read_text()
print("Observed predecessor carried to placement and alias drift refused before pull")
