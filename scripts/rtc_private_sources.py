"""Private source settings for the managed App. Only Compose reads deployment values."""
import json
import os
import re
import subprocess

from rtc_pair_recovery import private

MAC_KEY = "MAC_PUBLISHER_KEY"
MAC_KEY_FORMAT = re.compile(r"[A-Za-z0-9_-]{43,128}")
RETIRED_BUCKET = "PRIVATE_SOURCE_RETIRED_R2_BUCKET"
PREFIX = "PRIVATE_SOURCE_S3_"
REQUIRED = tuple(PREFIX + field for field in ("ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"))
KEYS = (*REQUIRED, PREFIX + "REGION")


class PrivateSourceConfigError(ValueError):
    pass


def requested_settings(config, docker):
    # Compose parses its own private env file, preserving quoting and escaping for snapshot replay.
    private(config / "compose.env", 0o600)
    model = {"services": {"app": {"image": "scratch", "environment": [*KEYS, RETIRED_BUCKET, MAC_KEY]}}}
    result = subprocess.run([*docker, "compose", "--project-name", "private-source-settings", "--env-file",
                             str(config / "compose.env"), "-f", "-", "config", "--format", "json"],
                            input=json.dumps(model).encode(), capture_output=True, cwd=config,
                            env={"PATH": os.defpath, "HOME": os.environ["HOME"]})
    if result.returncode:
        raise PrivateSourceConfigError()
    env = json.loads(result.stdout)["services"]["app"]["environment"]
    settings = {key: env[key] for key in KEYS if env.get(key) is not None}
    if env.get(MAC_KEY) is not None:
        if settings or env.get(RETIRED_BUCKET) is not None or not MAC_KEY_FORMAT.fullmatch(env[MAC_KEY]):
            raise PrivateSourceConfigError()
        return {MAC_KEY: env[MAC_KEY]}
    if env.get(RETIRED_BUCKET) is not None:
        if settings or not env[RETIRED_BUCKET]:
            raise PrivateSourceConfigError()
        return {RETIRED_BUCKET: env[RETIRED_BUCKET]}
    if settings:
        if not all(settings.get(key) for key in REQUIRED):
            raise PrivateSourceConfigError()
        settings[PREFIX + "REGION"] = settings.get(PREFIX + "REGION") or "auto"
    return settings


def apply_settings(env, settings):
    if MAC_KEY in settings:
        for key in (*KEYS, "R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"):
            env.pop(key, None)
        env[MAC_KEY] = settings[MAC_KEY]
        return
    if MAC_KEY in env and settings:
        raise PrivateSourceConfigError()
    if RETIRED_BUCKET not in settings:
        env.update(settings)
        return

    # A one-time operator attestation. Never infer privacy from matching names.
    bucket = settings[RETIRED_BUCKET]
    account = env.get("R2_ACCOUNT_ID") or ""
    if (not bucket or bucket != env.get("R2_BUCKET") or not re.fullmatch(r"[0-9a-f]{32}", account)
            or not all(re.fullmatch(r"\S+", env.get(k) or "") for k in ("R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"))
            or any(env.get(key) for key in KEYS)):
        raise PrivateSourceConfigError()
    env[PREFIX + "ENDPOINT"] = f"https://{account}.r2.cloudflarestorage.com"
    env[PREFIX + "REGION"] = "auto"
    for field in ("BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"):
        env[PREFIX + field] = env.pop("R2_" + field)
    del env["R2_ACCOUNT_ID"]


def configured_mode(docker, image, effective):
    if MAC_KEY in effective:
        if not MAC_KEY_FORMAT.fullmatch(effective[MAC_KEY]) or any(effective.get(k) for k in KEYS):
            raise PrivateSourceConfigError()
        return "mac-direct"
    if not any(effective.get(key) for key in KEYS):
        return "local-only"
    # Run the candidate's actual configuration check offline. It needs only credential presence.
    fields = {k: effective[k] for k in (*KEYS, "R2_BUCKET", "MEDIA_ORIGIN") if k in effective}
    for key in (PREFIX + "ACCESS_KEY_ID", PREFIX + "SECRET_ACCESS_KEY"):
        if fields.get(key):
            fields[key] = "present"
    check = ("import {configuredPrivateStore} from './src/private-store.js';"
             "import {readFileSync} from 'node:fs';"
             "process.exitCode = configuredPrivateStore(JSON.parse(readFileSync(0, 'utf8'))) ? 0 : 1")
    result = subprocess.run([*docker, "run", "--rm", "--pull=never", "--network=none", "--read-only", "-i",
                             "--entrypoint", "node", image, "--input-type=module", "-e", check],
                            input=json.dumps(fields).encode(), capture_output=True)
    if result.returncode:
        raise PrivateSourceConfigError()
    return "private-s3"
