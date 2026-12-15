"""Construct private plan bytes from authenticated local inputs. Does not install or approve a generation."""
import base64
import json
import secrets

import rtc_pair_recovery as pair
from rtc_live_checks import validate_hashes
from rtc_cache_host import verify_prior
from rtc_pair_transport import private_record, verify_qualification


def seal(root, records, placement_path, stage, stage_approval, prior_web, inspect_ready, render, *, placement_sha256, exclusive_writers, production_queue=False):
    pair.private(placement_path.parent, 0o700)
    pair.private(records, 0o700)
    pair.private(placement_path, 0o600)
    data = placement_path.read_bytes()
    pair.require(pair.digest(data) == placement_sha256, "Placement receipt changed")
    placement = json.loads(data)
    pair.require(placement_path.name == "cache-placement-" + placement["generation"] + ".json",
                 "Unbound placement receipt")
    with pair.locked(root) as (journal, _):
        pair.require(pair.read(records / "active") == placement["generation"],
                     "Cache generation no longer available")
        return _seal(journal, records, placement, stage, stage_approval, prior_web, inspect_ready, render, exclusive_writers, production_queue)


def _seal(journal, records, placement, stage, stage_approval, prior_web, inspect_ready, render, exclusive_writers, production_queue=False):
    """Call under deploy.lock. render(nonce, intent) returns host, projected candidate identity and snapshot.

    placement and stage come from verified private transport and artifact custody respectively.
    inspect_ready(id) independently resolves an immutable deployment and verifies project and release marker.
    """
    cache = private_record(records, placement["generation"])
    head, tree = placement["release"], placement["tree"]
    pair.require(((exclusive_writers is True and production_queue is False) or
                  (exclusive_writers is False and production_queue is True)) and cache["operation"] == "cache" and
                 stage["head"] == cache["release"] == head and stage["tree"] == tree and
                 stage["prior"] == cache["web"]["id"] and placement["web"] == cache["web"], "Unpaired receipts")
    approved = json.loads(stage_approval)
    pair.require(pair.digest(stage_approval) == stage["approvalSha256"] and
                 approved["publicationRun"] == stage["publicationRun"] and
                 (approved["head"], approved["tree"], approved["prior"]) == (head, tree, stage["prior"]) and
                 approved["target"]["WEB_ORIGIN"] == cache["web"]["origin"] and
                 approved["target"]["VERCEL_PROJECT_ID"] == cache["web"]["project"] and
                 all(pair.digest(base64.b64decode(approved[field], validate=True)) == cache[key]
                     for field, key in (("build", "qualified"), ("publication", "published"))),
                 "Web stage publication binding changed")
    pair.require(stage["apiOrigin"] == approved["target"]["API_ORIGIN"], "Backend scope changed")
    validate_hashes(stage["webHashes"])
    candidate_web = inspect_ready(stage["candidate"])
    pair.require(candidate_web["id"] == stage["candidate"] and candidate_web["release"] == head and
                 inspect_ready(stage["prior"]) == cache["web"], "READY deployment changed")
    nonce = secrets.token_hex(32)
    intent = dict(nonce=nonce, preview=cache["preview"])
    if production_queue:
        intent["releaseQueue"] = "production-release"
    else:
        intent["exclusiveWriters"] = True
    host, projected, snapshot = render(nonce, intent)
    pair.require(host.intent == intent and projected["app"]["release"] == head, "Candidate render changed")
    proof = {k: cache[k] for k in ("commit", "qualified", "published")}
    plan = dict(prior=dict(host=cache["prior"], web=cache["web"]), candidate=dict(host=projected, web=candidate_web),
                qualification=dict(proof, tree=tree), snapshot=cache["snapshot"], candidateSnapshot=snapshot,
                recoveryIntent=intent, placement=placement, serviceIds=cache["serviceIds"], volumes=cache["volumes"],
                store=cache["store"], stageReceipt=stage)
    config = verify_qualification(records, plan)
    verify_prior(host, cache, prior_web)
    pair.require(host.placement_store(projected["daemon"]) == cache["store"], "Store changed")
    host.verify_placed_image(projected, config)
    pair.check_predecessor(plan["prior"], plan["candidate"], plan["snapshot"], host, prior_web, journal=journal)
    host.rollback_command(projected, snapshot)
    host.validate_marker(projected, snapshot)
    payload = json.dumps(plan, sort_keys=True, separators=(",", ":")).encode()
    return pair.digest(payload), payload


def install(directory, records, generation, payload):
    """Trusted host-side custody only. Publishing the digest file last makes partial copies inert."""
    from rtc_trial_receipt import require_private_bytes, write_private_bytes
    pair.private(directory, 0o700)
    pair.private(records, 0o700)
    pair.require(pair.digest(payload) == generation, "Generation digest changed")
    plan = json.loads(payload)
    pair.require(json.dumps(plan, sort_keys=True, separators=(",", ":")).encode() == payload, "Noncanonical plan")
    verify_qualification(records, plan)
    def retain(pin, data):
        pair.require(pair.digest(data) == pin, "Private digest mismatch")
        try:
            write_private_bytes(directory / pin, data)
        except FileExistsError:
            require_private_bytes(directory / pin, data)
    for key in ("qualified", "published"):
        pin = plan["qualification"][key]
        private_record(records, pin)
        retain(pin, (records / pin).read_bytes())
    retain(generation, payload)
