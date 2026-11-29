#!/usr/bin/env python3
"""Assemble the MCP Bundle's staging directory (``mcpb pack`` turns it into the ``.mcpb`` file).

The version comes from pyproject.toml. The server's instructions, tools, resources and prompts are captured by running
the image, so that the extension's stand-in lists exactly what the image serves.

Usage: python scripts/build_mcpb.py [--repository REPO] [--digest sha256:...] [--require-digest] [--out DIR]

Without ``--digest`` (a development build) the bundle runs ``REPO:<version>``; with it, ``REPO@<digest>``.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "src"), str(ROOT / "scripts")]

from check_release_version import project_version  # noqa: E402

from graphviz_mcp.tools import catalog  # noqa: E402

BUNDLE = ROOT / "bundle"
REPOSITORY = "ghcr.io/rodw/graphviz-mcp"
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
EXTRA_TOOLS = ("validate_dot", "get_capabilities")  # tools that are not Graphviz programs
LAUNCHER_FILES = ("*.js", "hardening.json", "package.json")
PROTOCOL_VERSION = "2025-11-25"
CAPTURE_TIMEOUT_S = 120
LISTS = {
    "tools/list": "tools",
    "resources/list": "resources",
    "resources/templates/list": "resourceTemplates",
    "prompts/list": "prompts",
}


class BuildError(Exception):
    pass


def capture(command: list[str], timeout_s: float = CAPTURE_TIMEOUT_S) -> dict[str, Any]:
    """Ask the stdio server started by ``command`` what it offers."""
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        assert process.stdin and process.stdout
        watchdog = threading.Timer(timeout_s, process.kill)
        watchdog.start()

        def send(message: dict[str, Any]) -> None:
            assert process.stdin
            process.stdin.write((json.dumps({"jsonrpc": "2.0", **message}) + "\n").encode())
            process.stdin.flush()

        def request(request_id: int, method: str, params: dict[str, Any]) -> dict[str, Any]:
            assert process.stdout
            send({"id": request_id, "method": method, "params": params})
            for line in process.stdout:
                reply = json.loads(line)
                if reply.get("id") == request_id:
                    if "error" in reply:
                        raise BuildError(f"the server rejected {method}: {reply['error']}")
                    return dict(reply["result"])
            raise BuildError(f"the server gave no reply to {method} (see its output above)")

        try:
            hello = request(
                0,
                "initialize",
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "build_mcpb", "version": "0"},
                },
            )
            send({"method": "notifications/initialized"})
            found = {key: hello[key] for key in ("serverInfo", "instructions", "capabilities")}
            for request_id, (method, key) in enumerate(LISTS.items(), 1):
                result = request(request_id, method, {})
                if result.get("nextCursor"):
                    raise BuildError(f"{method} is paginated, which this script does not handle")
                found[key] = result[key]
            process.stdin.close()
            process.wait()
        finally:
            watchdog.cancel()
            process.kill()
    return found


def docker_command(docker: str, image: str) -> list[str]:
    hardening = json.loads((BUNDLE / "launcher" / "hardening.json").read_text())
    return [docker, "run", "--rm", "-i", "--init", *hardening, "-e", "GVMCP_LOG_LEVEL=WARNING", image, "--stdio"]


def check_catalog(found: dict[str, Any], version: str) -> None:
    names = {tool["name"] for tool in found["tools"]}
    expected = {*catalog.EXPOSED, *EXTRA_TOOLS}
    if names != expected:
        raise BuildError(
            f"the image's tools differ from the source tree: missing {sorted(expected - names)}, "
            f"unexpected {sorted(names - expected)}"
        )
    served = found["serverInfo"]["version"]
    if served != version:
        raise BuildError(f"the image serves version {served}, but pyproject.toml says {version}")


def summary(description: str) -> str:
    return description.strip().split("\n", 1)[0]


def manifest(version: str, found: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = json.loads((BUNDLE / "manifest.template.json").read_text())
    out["version"] = version
    out["server"]["mcp_config"]["env"] = {name: f"${{user_config.{name}}}" for name in out["user_config"]}
    status = {"name": "graphviz_status", "description": "Report whether Graphviz is ready to use (during setup)."}
    out["tools"] = [
        *({"name": t["name"], "description": summary(t.get("description", ""))} for t in found["tools"]),
        status,
    ]
    return out


def stage(out: Path, version: str, repository: str, digest: str | None, found: dict[str, Any]) -> None:
    if out.exists():
        if any(out.iterdir()) and not (out / "manifest.json").is_file():
            raise BuildError(f"refusing to replace {out}: it is not an earlier staging directory")
        shutil.rmtree(out)
    launcher = out / "launcher"
    launcher.mkdir(parents=True)
    for pattern in LAUNCHER_FILES:
        for source in sorted((BUNDLE / "launcher").glob(pattern)):
            if source.name != "build-info.json":
                shutil.copy(source, launcher / source.name)
    build_info = {"version": version, "repository": repository, "digest": digest, **found}
    (launcher / "build-info.json").write_text(json.dumps(build_info, indent=2) + "\n")
    for source in (BUNDLE / "icon.png", BUNDLE / "README.md", ROOT / "LICENSE"):
        shutil.copy(source, out / source.name)
    (out / "manifest.json").write_text(json.dumps(manifest(version, found), indent=2) + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=ROOT / "build" / "mcpb", help="staging directory")
    parser.add_argument("--repository", default=REPOSITORY, help="image repository the bundle runs")
    parser.add_argument("--digest", help="multi-arch image digest to pin, sha256:<64 hex digits>")
    parser.add_argument("--require-digest", action="store_true", help="fail without --digest (release builds)")
    parser.add_argument("--docker", default="docker", help="docker program used to capture the tool list")
    args = parser.parse_args(argv)

    try:
        version = project_version()
        digest = args.digest or None
        if digest and not DIGEST.fullmatch(digest):
            raise BuildError(f"--digest must be sha256:<64 hex digits>, got {digest!r}")
        if args.require_digest and not digest:
            raise BuildError("--require-digest was given without --digest")
        image = f"{args.repository}@{digest}" if digest else f"{args.repository}:{version}"
        found = capture(docker_command(args.docker, image))
        check_catalog(found, version)
        stage(args.out, version, args.repository, digest, found)
    except (BuildError, OSError) as e:
        print(f"FAIL {e}", file=sys.stderr)
        return 1
    print(f"staged graphviz-mcp {version} ({image}, {len(found['tools'])} tools) in {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
