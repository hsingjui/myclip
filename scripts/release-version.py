#!/usr/bin/env python3
"""Validate release inputs and stamp Nightly versions into CI checkouts only."""

import base64
import json
import os
import re
import subprocess
import sys
from pathlib import Path

CORE = r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
SEMVER = f"{CORE}(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?"
MANIFEST = Path("nsh.json")
APP_NAME = "MyClip"
RELEASE_APP_ID = "app.hsingjui.myclip"
NIGHTLY_ARTIFACT_NAME = "myclip-nightly-version"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write(path, content):
    path.write_text(content, encoding="utf-8", newline="\n")


def latest_stable():
    repo = os.environ["GITHUB_REPOSITORY"]
    result = subprocess.run(
        ["gh", "api", f"repos/{repo}/releases/latest", "--jq", ".tag_name"],
        text=True,
        capture_output=True,
    )
    if result.returncode != 0:
        stderr = result.stderr.strip()
        if "404" in stderr or "Not Found" in stderr:
            return None
        raise SystemExit(
            f"Failed to query latest stable release for {repo}: {stderr or result.returncode}"
        )
    tag = result.stdout.strip()
    match = re.fullmatch(f"v{CORE}", tag)
    if not match:
        raise SystemExit(f"Expected a stable vX.Y.Z release, got {tag!r}")
    return tuple(map(int, match.groups()))


def nightly_version(fallback_source_version):
    run = int(os.environ["GITHUB_RUN_NUMBER"])
    record = Path(os.environ["RUNNER_TEMP"]) / NIGHTLY_ARTIFACT_NAME / "version.txt"
    if int(os.environ["GITHUB_RUN_ATTEMPT"]) > 1:
        repo = os.environ["GITHUB_REPOSITORY"]
        run_id = os.environ["GITHUB_RUN_ID"]
        count = subprocess.check_output(
            [
                "gh",
                "api",
                f"repos/{repo}/actions/runs/{run_id}/artifacts?name={NIGHTLY_ARTIFACT_NAME}",
                "--jq",
                ".total_count",
            ],
            text=True,
        ).strip()
        if int(count):
            subprocess.run(
                [
                    "gh",
                    "run",
                    "download",
                    run_id,
                    "--repo",
                    repo,
                    "--name",
                    NIGHTLY_ARTIFACT_NAME,
                    "--dir",
                    str(record.parent),
                ],
                check=True,
            )
            version = record.read_text(encoding="utf-8").strip()
            if not re.fullmatch(f"{CORE}-nightly\\.{run}", version):
                raise SystemExit(f"Invalid Nightly version for run {run}: {version!r}")
            return version, False
    stable = latest_stable()
    if stable is not None:
        major, minor, patch = stable
        version = f"{major}.{minor}.{patch + 1}-nightly.{run}"
    else:
        match = re.match(CORE, fallback_source_version)
        if not match:
            raise SystemExit(
                f"Unsupported base version for Nightly: {fallback_source_version!r}"
            )
        major, minor, patch = map(int, match.groups())
        version = f"{major}.{minor}.{patch}-nightly.{run}"
    record.parent.mkdir(parents=True, exist_ok=True)
    write(record, version + "\n")
    return version, True


def check(label, actual, expected):
    if actual != expected:
        raise SystemExit(f"{label}: expected {expected!r}, got {actual!r}")


def source_version():
    version = read_json(MANIFEST)["version"]
    if not isinstance(version, str) or not re.fullmatch(SEMVER, version):
        raise SystemExit(f"Unsupported release version in {MANIFEST}: {version!r}")
    return version


def prepare():
    version = source_version()
    ref_type = os.environ["GITHUB_REF_TYPE"]
    ref_name = os.environ["GITHUB_REF_NAME"]
    nightly = os.environ["NIGHTLY"] == "true"
    release_tag = ""
    save_nightly_version = False
    if ref_type == "tag":
        check("Release tag", ref_name, f"v{version}")
        if os.environ["GITHUB_EVENT_NAME"] == "push":
            release_tag = ref_name
    if nightly:
        check("Nightly branch", os.environ["GITHUB_REF"], "refs/heads/main")
        version, save_nightly_version = nightly_version(version)
        release_tag = "nightly"

    manifest = read_json(MANIFEST)
    # Keep stable and Nightly releases on the same app ID so both channels update in place.
    manifest.update(name=APP_NAME, id=RELEASE_APP_ID, version=version)
    public_key = os.environ.get("NSH_UPDATE_PUBLIC_KEY", "").strip()
    if public_key:
        try:
            if len(base64.b64decode(public_key, validate=True)) != 32:
                raise ValueError()
        except ValueError:
            raise SystemExit(
                "NSH_UPDATE_PUBLIC_KEY must contain an nsh keygen .pub file"
            )
        repo = os.environ["GITHUB_REPOSITORY"]
        server = os.environ["GITHUB_SERVER_URL"]
        manifest["updater"] = {
            "github": repo,
            "publicKey": public_key,
            "channels": {
                "nightly": f"{server}/{repo}/releases/download/nightly/latest.json"
            },
        }
    elif nightly or ref_type == "tag":
        raise SystemExit("Missing GitHub Actions variable: NSH_UPDATE_PUBLIC_KEY")

    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"version={version}", file=output)
        print(f"release_tag={release_tag}", file=output)
        print(f"nightly_version={version if nightly else ''}", file=output)
        print(f"save_nightly_version={str(save_nightly_version).lower()}", file=output)
        print(f"nsh_manifest={json.dumps(manifest)}", file=output)
    print(f"Building {APP_NAME} {version}")


def stamp(version):
    if not version:
        return
    if not re.fullmatch(f"{CORE}-nightly\\.[1-9][0-9]*", version):
        raise SystemExit(f"Invalid Nightly version: {version!r}")
    source_version()
    manifest = read_json(MANIFEST)
    manifest["version"] = version
    write(MANIFEST, json.dumps(manifest, indent="\t") + "\n")
    check("Stamped version", source_version(), version)


if __name__ == "__main__":
    if sys.argv[1:] == ["prepare"]:
        prepare()
    elif len(sys.argv) == 3 and sys.argv[1] == "stamp":
        stamp(sys.argv[2])
    else:
        raise SystemExit(f"Usage: {sys.argv[0]} prepare | stamp <nightly-version>")
