"""Private source settings for the managed App. Only Compose reads deployment values."""
import json
import os
import subprocess

from rtc_pair_recovery import private

PREFIX = "PRIVATE_SOURCE_S3_"
REQUIRED = tuple(PREFIX + field for field in ("ENDPOINT", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY"))
KEYS = (*REQUIRED, PREFIX + "REGION")


class PrivateSourceConfigError(ValueError):
    pass


def requested_settings(config, docker):
    # Compose parses its own private env file, preserving quoting and escaping for snapshot replay.
    private(config / "compose.env", 0o600)
    model = {"services": {"app": {"image": "scratch", "environment": list(KEYS)}}}
    result = subprocess.run([*docker, "compose", "--project-name", "private-source-settings", "--env-file",
                             str(config / "compose.env"), "-f", "-", "config", "--format", "json"],
                            input=json.dumps(model).encode(), capture_output=True, cwd=config,
                            env={"PATH": os.defpath, "HOME": os.environ["HOME"]})
    if result.returncode:
        raise PrivateSourceConfigError()
    env = json.loads(result.stdout)["services"]["app"]["environment"]
    settings = {key: env[key] for key in KEYS if env.get(key) is not None}
    if settings:
        if not all(settings.get(key) for key in REQUIRED):
            raise PrivateSourceConfigError()
        settings[PREFIX + "REGION"] = settings.get(PREFIX + "REGION") or "auto"
    return settings


def configured_mode(docker, image, effective):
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
