"""Run the default dispatch coordinator against the managed layout on the disposable AMD64 Engine."""
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import io
import importlib.util
import json
import os
from pathlib import Path
import shutil
import runpy
import sys
import subprocess
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, sys.argv.pop(1))

import owner_release
import rtc_cache_host
import rtc_direct_predecessor
import rtc_direct_tools
import rtc_live_checks
import rtc_pair_recovery as pair
import rtc_pair_transport as transport
from rtc_trial_receipt import write_private_bytes


def rehearse_owner_update(root, journal, approvals, docker, image, ref, commit, tree, older, older_snapshot, prior, snapshot, candidate,
                          preview_before, inspect_preview):
    head = image["sourceSha"]
    home, source = Path.home(), Path(os.environ["SOURCE"])
    config, deploy = approvals.parent, journal.parent
    (config / "compose-project").write_text(prior["host"]["project"])
    (config / "compose.env").write_text("HOST_PASSWORD=fixture-only\n")
    (deploy / "r2-config").mkdir()
    wd = Path(prior["host"]["app"]["directory"])
    r2 = deploy / "r2-config" / (wd.name + ".env")
    r2.write_text("R2_BUCKET=fixture\n")
    for name in rtc_direct_predecessor.COMPOSE_FILES:
        shutil.copyfile(source / name, wd / name)
    (config / "rtc-release.json").write_text(json.dumps(dict(release=prior["web"]["release"], rollback=dict(directory=str(wd)))))
    # The last dispatch recreated the candidate backend and never promoted the older public web.
    plan = dict(prior=older, candidate=prior, snapshot=older_snapshot, candidateSnapshot=snapshot)
    payload = json.dumps(plan).encode()
    pin = pair.digest(payload)
    write_private_bytes(approvals / pin, payload)
    pair.durable(journal, dict(plan, generation=pin, phase="recreating"))
    retained = {path:path.read_bytes() for path in [r2, config / "compose.env", Path(snapshot["path"]), wd / "Caddyfile"]}
    archive = deploy / ".rtc-archive.12345678"
    archive.write_bytes(b"interrupted project archive")

    stage = root / "owner-runner"
    stage.mkdir()
    published = dict(image, imageRef=ref, packageId="17650960", unpackedBytes=10000000, compressedBytes=3000000)
    (stage / "rtc-image-receipt.json").write_text(json.dumps(dict(image, platform="linux/amd64", uid=1000,
                                                                  positive="accepted", wrongDigest="refused", playbackReceipts=True)))
    (stage / "rtc-publication.json").write_text(json.dumps(published))
    env = dict(RUNNER_TEMP=str(stage), WRITER_MODE="owner-main", GITHUB_RUN_ID="123", GITHUB_SHA=head, RELEASE_SHA=head,
               GITHUB_RUN_ATTEMPT="1", GITHUB_ACTOR="plutoless", GITHUB_TRIGGERING_ACTOR="plutoless",
               GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REPOSITORY_ID="1468252491", GITHUB_REPOSITORY="plutoless/bili-watch-party",
               GITHUB_REF="refs/heads/main", VERCEL_ORG_ID="team_fixture", VERCEL_PROJECT_ID=prior["web"]["project"],
               WEB_ORIGIN=prior["web"]["origin"], API_ORIGIN="https://api.fixture.test", VERCEL_TOKEN="synthetic",
               VERCEL_AUTOMATION_BYPASS_SECRET="", DEPLOY_SSH_HOST="localhost", DEPLOY_SSH_USER="root",
               DEPLOY_SSH_PORT="2222", DEPLOY_SSH_KEY="synthetic", DEPLOY_SSH_KNOWN_HOSTS="synthetic", CACHE_TOKEN="synthetic")
    alias = older["web"]
    assert alias["release"] != prior["host"]["app"]["release"]
    target_web = candidate["web"]
    deployments = {web["id"]: web for web in (alias, target_web)}
    events = []
    hashes = {k:pair.digest(k.encode()) for k in ("index.html", "style.css", "assets/entry-a.js", "assets/room-rtc-b.js")}
    real_command = subprocess.check_output
    app_name = prior["host"]["project"] + "-app-1"
    caddy_name = prior["host"]["project"] + "-caddy-1"
    real_command([*docker, "exec", app_name, "/node", "fail-first-boot", head])
    def command(args, **kwargs):
        if args[:2] == ["git", "rev-parse"]: return head+"\n"+tree+"\n"
        if args[:2] == ["git", "ls-remote"]: return head+"\trefs/heads/main\n"
        if args[:2] == ["git", "show"]:
            revision, path = args[2].split(":")
            assert revision in (head, older["web"]["release"])
            return (source / path).read_bytes()
        if args[:3] == ["git", "cat-file", "commit"]:
            assert args[3] == head
            return commit.encode()
        if args == ["bash", "scripts/release.sh", "--stage-web"]:
            assert kwargs["env"]["STAGE_PREDECESSOR"] == alias["id"]
            Path(kwargs["env"]["STAGE_WEB_HASHES"]).write_text("".join(v+"  "+k+"\n" for k,v in hashes.items()))
            events.append("stage")
            return target_web["id"]+"\n"
        return real_command(args, **kwargs)
    def promote(target):
        nonlocal alias
        assert target == target_web and pair.read(journal)["phase"] == "promoting"
        alias = target
        events.append("promote")
    def fetch(url, origin=None):
        if url.startswith(env["API_ORIGIN"] + "/"):
            assert origin == env["WEB_ORIGIN"]
            # Enter Caddy's actual netns and reach the App over loopback. The isolated
            # fixture has no production DNS, TLS certificates or Vercel credentials.
            pid = real_command([*docker, "inspect", "-f", "{{.State.Pid}}", caddy_name], text=True).strip()
            path = url.removeprefix(env["API_ORIGIN"])
            headers = root / "backend-headers"
            body = root / "backend-body"
            status = real_command(["nsenter", "--target", pid, "--net", "curl", "-qsS", "--max-time", "3",
                                   "-D", str(headers), "-o", str(body), "-w", "%{http_code}", "-H", "Origin: "+origin,
                                   "http://127.0.0.1:3000"+path], text=True)
            if path == "/api/session":
                events.append("live" if alias == target_web else "backend")
            return int(status), headers.read_bytes().lower().splitlines(), body.read_bytes()
        assert alias == target_web and url.startswith(alias["origin"] + "/")
        path = url.split("?")[0].removeprefix(alias["origin"] + "/")
        if path in hashes:
            return 200, [], path.encode()
        if path in ("", "pair", "rooms/00000000-0000-4000-8000-000000000000"):
            return 200, [], b"index.html"
        return 404, [], b""

    module = importlib.util.spec_from_file_location("writer", source / "scripts/write-rtc-successor.py")
    writer = importlib.util.module_from_spec(module)
    module.loader.exec_module(writer)
    tools = deploy / "direct-tools" / head
    tools.mkdir(parents=True)
    for name in rtc_direct_tools.MODULES:
        shutil.copyfile(source / "scripts" / name, tools / name)
    with ExitStack() as scope:
        def replace(obj, name, **kw): return scope.enter_context(patch.object(obj, name, **kw))
        replace(subprocess, "check_output", side_effect=command)
        replace(pair.VercelPair, "observe", side_effect=lambda:alias)
        replace(pair.VercelPair, "immutable_ready", side_effect=lambda d, *_: deployments[d])
        replace(pair.VercelPair, "promote", side_effect=promote)
        replace(rtc_direct_tools, "deliver")
        def local_prepare(*args):
            run = env["GITHUB_RUN_ID"]
            assert args[-1].endswith(f"/rtc_direct_predecessor.py\" {head} {tree} {run}")
            return ["env", "HOME="+str(home), sys.executable, "-B", __file__, str(source / "scripts"), head, tree, run]
        replace(writer.rtc_direct_coordinator, "pinned_ssh", side_effect=local_prepare)
        # Use the exact private host program and stream protocol inside the already isolated namespace.
        replace(transport, "pinned_ssh", side_effect=lambda *a:["env", "HOME="+str(home), "bash", "-c", a[-1]])
        replace(rtc_live_checks, "fetch", side_effect=fetch)
        settings_file = config / "compose.env"
        baseline = settings_file.read_text()
        private = {"PRIVATE_SOURCE_S3_ENDPOINT": "https://s3.fixture.invalid", "PRIVATE_SOURCE_S3_BUCKET": "fixture-private",
                   "PRIVATE_SOURCE_S3_ACCESS_KEY_ID": "fixture-private-id", "PRIVATE_SOURCE_S3_SECRET_ACCESS_KEY": "fixture$key=padded"}
        def release_output(mode):
            output = io.StringIO()
            with redirect_stdout(output), redirect_stderr(output):
                writer.run(env)
            lines = output.getvalue().splitlines()
            assert lines.index("Candidate source backup mode: " + mode) < next(i for i, line in enumerate(lines) if ": recreate." in line)
            assert all(value not in output.getvalue() for value in (*private.values(), "fixture-public-id", "fixture-public-secret"))
            live = json.loads(real_command([*docker, "inspect", app_name, caddy_name]))
            plan = pair.read(approvals / pair.read(journal)["generation"])
            rendered = pair.read(Path(plan["candidateSnapshot"]["path"]))["services"]["app"]["environment"]
            assert rendered["R2_BUCKET"] == "fixture" and rendered["R2_SECRET_ACCESS_KEY"] == "fixture-public-secret"
            expected = {} if mode == "local-only" else dict(private, PRIVATE_SOURCE_S3_REGION="auto")
            assert {k: v.replace("$$", "$") for k, v in rendered.items() if k.startswith("PRIVATE_SOURCE_S3_")} == expected
            assert all(k + "=" + v in live[0]["Config"]["Env"] for k, v in expected.items())
            assert all(not item.startswith("PRIVATE_SOURCE_S3_") for item in live[1]["Config"]["Env"])
            print("Verified candidate and running App source backup mode", mode, flush=True)

        owner_release.stage(env)
        before = real_command([*docker, "inspect", "-f", "{{.Id}} {{.State.StartedAt}}", app_name, caddy_name])
        record = journal.read_bytes()
        settings_file.write_text(baseline + "PRIVATE_SOURCE_S3_ACCESS_KEY_ID=fixture-private-id\n")
        error = io.StringIO()
        with redirect_stdout(error), redirect_stderr(error):
            try:
                writer.run(env)
            except RuntimeError as exc:
                assert str(exc) == "Private source configuration refused"
            else:
                raise AssertionError("Released with incomplete private settings")
        assert "configuration is incomplete or invalid" in error.getvalue() and "fixture-private-id" not in error.getvalue()
        assert real_command([*docker, "inspect", "-f", "{{.Id}} {{.State.StartedAt}}", app_name, caddy_name]) == before
        assert real_command([*docker, "inspect", "-f", "{{.State.Health.Status}}", app_name]).strip() == b"healthy"
        assert journal.read_bytes() == record and alias == older["web"] and events == ["stage"]
        settings_file.write_text(baseline)
        event_log = root / "health-events"
        with event_log.open("w") as output:
            capture = subprocess.Popen([*docker, "events", "--since", "5s", "--filter", "type=container",
                                        "--format", "{{json .}}"], stdout=output)
            try:
                release_output("local-only")
            finally:
                capture.terminate()
                capture.wait(timeout=5)
        assert events == ["stage", "backend", "promote", "live"]
        state = pair.read(journal)
        assert state["phase"] == "committed" and state["candidate"]["web"] == target_web
        assert state["prior"] == dict(host=prior["host"], web=older["web"])
        app, caddy = json.loads(real_command([*docker, "inspect", app_name, caddy_name]))
        assert app["RestartCount"] == 1 and caddy["RestartCount"] == 0
        assert app["State"]["StartedAt"] < caddy["State"]["StartedAt"]
        observed = [json.loads(line) for line in event_log.read_text().splitlines()]
        def event_time(container, action):
            return min(event["timeNano"] for event in observed
                       if event["Actor"]["ID"] == container["Id"] and event["Action"] == action)
        assert event_time(app, "health_status: healthy") <= event_time(caddy, "start")
        namespaces = [real_command([*docker, "exec", item["Id"], "readlink", "/proc/self/ns/net"]) for item in (app,caddy)]
        assert namespaces[0] == namespaces[1]
        print("Recovered from recreating with prior web; Caddy joined the healthy restarted App namespace", flush=True)
        assert state["candidate"]["host"]["app"]["ref"] == ref and inspect_preview() == preview_before
        assert all(path.read_bytes() == data for path, data in retained.items()) and not archive.exists()
        for name in ("app", "caddy"):
            assert state["candidate"]["host"][name]["mounts"] == prior["host"][name]["mounts"]
        print("Owner main staged, recreated and promoted the managed pair, kept configuration and retired the interrupted archive", flush=True)

        for run, settings in (("124", private), ("125", {})):
            settings_file.write_text(baseline + "".join(f"{k}='{v}'\n" for k, v in settings.items()))
            fresh = root / ("owner-runner-" + run)
            fresh.mkdir()
            for name in ("rtc-image-receipt.json", "rtc-publication.json"):
                shutil.copyfile(stage / name, fresh / name)
            env.update(GITHUB_RUN_ID=run, RUNNER_TEMP=str(fresh))
            target_web = dict(target_web, id="dpl_fixture" + run)
            deployments[target_web["id"]] = target_web
            events.clear()
            owner_release.stage(env)
            release_output("private-s3")
            assert alias == target_web and events == ["stage", "backend", "promote", "live"]



if __name__ == "__main__":
    # This loopback registry already supplied the digest. The command fixture exercises token scopes,
    # manifest, disk and loader failure cases. Exercise the complete SSH frame and placement journal here.
    def fixture_reader(reader, token, credential):
        assert (reader, token, credential) == ("plutoless", "synthetic", "publisher")
    def already_placed(root, host, pub, image, login, token, check_before_pull):
        check_before_pull()
        assert pub["imageRef"] in json.loads(host.run("image", "inspect", pub["imageRef"]))[0]["RepoDigests"]
    real_run = pair.ComposePair.run
    def fixture_run(host, *args):
        if args[0] == "run":
            assert "--network" in args and args[args.index("--network")+1] == "none"
            assert "--check-rtc-runtime --require-playback-receipts" in args[-5]
            assert args[-3] == sys.argv[1]
            return b""
        return real_run(host, *args)
    with patch.object(rtc_cache_host, "verify_reader", fixture_reader), patch.object(rtc_cache_host, "pull", already_placed), \
         patch.object(pair.ComposePair, "run", fixture_run):
        runpy.run_path(rtc_direct_predecessor.__file__, run_name="__main__")
