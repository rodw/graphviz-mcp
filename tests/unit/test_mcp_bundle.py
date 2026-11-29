"""The MCP Bundle: its generator, and its agreement with the server's settings."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import build_mcpb  # noqa: E402

from graphviz_mcp.config import Settings  # noqa: E402
from graphviz_mcp.tools import catalog  # noqa: E402

BUNDLE = ROOT / "bundle"
TEMPLATE = json.loads((BUNDLE / "manifest.template.json").read_text())
CONFIG_JS = (BUNDLE / "launcher" / "config.js").read_text()
VERSION = "9.8.7"
DIGEST = "sha256:" + "a" * 64

FAKE_SERVER = """
import json, sys
tools = [{"name": n, "description": n + " summary.\\nmore", "inputSchema": {"type": "object"}} for n in sys.argv[1:]]
results = {
    "initialize": {"serverInfo": {"name": "graphviz-mcp", "version": "9.8.7"}, "instructions": "hi",
                   "capabilities": {"tools": {}}},
    "tools/list": {"tools": tools},
    "resources/list": {"resources": [{"uri": "graphviz://x"}]},
    "resources/templates/list": {"resourceTemplates": []},
    "prompts/list": {"prompts": [{"name": "p"}]},
}
for line in sys.stdin:
    message = json.loads(line)
    if "id" in message:
        print('{"jsonrpc":"2.0","method":"notifications/message","params":{}}')
        print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": results[message["method"]]}), flush=True)
"""

ALL_TOOLS = (*catalog.EXPOSED, *build_mcpb.EXTRA_TOOLS)


def captured(*tools: str) -> dict[str, Any]:
    return build_mcpb.capture([sys.executable, "-c", FAKE_SERVER, *tools], timeout_s=30)


def js_names(constant: str) -> set[str]:
    m = re.search(rf"const {constant} = \[(.*?)\]\.map", CONFIG_JS, re.S)
    assert m, f"{constant} not found in config.js"
    return {"GVMCP_" + n for n in re.findall(r"'(\w+)'", m.group(1))}


def server_settings() -> set[str]:
    text = (ROOT / "src" / "graphviz_mcp" / "config.py").read_text()
    return {"GVMCP_" + n for n in re.findall(r'(?:_get|_num|_bool)\(env, "(\w+)"', text)}


def test_every_server_setting_is_offered_or_deliberately_dropped() -> None:
    offered = set(TEMPLATE["user_config"])
    dropped = js_names("DROPPED")
    assert server_settings() == (offered | dropped) - (js_names("LAUNCHER_ONLY") - server_settings())
    assert not offered & dropped


def test_blank_settings_are_possible() -> None:
    for name, field in TEMPLATE["user_config"].items():
        assert not field.get("required"), name
        assert field.get("default", "") == "", f"{name}: defaults belong to the server and the launcher"


def test_capture_collects_everything_the_server_offers() -> None:
    found = captured(*ALL_TOOLS)
    assert found["instructions"] == "hi" and found["prompts"] == [{"name": "p"}]
    assert [t["name"] for t in found["tools"]] == list(ALL_TOOLS)
    build_mcpb.check_catalog(found, VERSION)


def test_capture_fails_when_the_server_gives_no_reply() -> None:
    with pytest.raises(build_mcpb.BuildError, match="no reply to initialize"):
        build_mcpb.capture([sys.executable, "-c", "pass"], timeout_s=30)


@pytest.mark.parametrize(("tools", "version"), [(ALL_TOOLS[1:], VERSION), (ALL_TOOLS, "0.0.1")])
def test_an_image_that_differs_from_the_source_tree_is_refused(tools: tuple[str, ...], version: str) -> None:
    with pytest.raises(build_mcpb.BuildError):
        build_mcpb.check_catalog(captured(*tools), version)


def test_stage_writes_exactly_the_files_to_ship(tmp_path: Path) -> None:
    out = tmp_path / "stage"
    found = captured(*ALL_TOOLS)
    build_mcpb.stage(out, VERSION, "example/repo", DIGEST, found)
    build_mcpb.stage(out, VERSION, "example/repo", DIGEST, found)  # replacing an earlier staging directory is fine

    shipped = {p.relative_to(out).as_posix() for p in out.rglob("*") if p.is_file()}
    launcher = {f"launcher/{p.name}" for p in (BUNDLE / "launcher").glob("*.js")}
    assert shipped == launcher | {
        "launcher/build-info.json",
        "launcher/hardening.json",
        "launcher/package.json",
        "manifest.json",
        "icon.png",
        "README.md",
        "LICENSE",
    }
    manifest = json.loads((out / "manifest.json").read_text())
    assert manifest["version"] == VERSION
    assert [t["name"] for t in manifest["tools"]] == [*ALL_TOOLS, "graphviz_status"]
    assert manifest["tools"][0]["description"] == f"{ALL_TOOLS[0]} summary."
    env = manifest["server"]["mcp_config"]["env"]
    assert env == {n: f"${{user_config.{n}}}" for n in TEMPLATE["user_config"]}
    info = json.loads((out / "launcher" / "build-info.json").read_text())
    assert (info["repository"], info["digest"], info["instructions"]) == ("example/repo", DIGEST, "hi")


def test_stage_never_deletes_an_unrelated_directory(tmp_path: Path) -> None:
    (tmp_path / "precious").write_text("x")
    with pytest.raises(build_mcpb.BuildError, match="refusing"):
        build_mcpb.stage(tmp_path, VERSION, "r", None, captured(*ALL_TOOLS))
    assert (tmp_path / "precious").exists()


@pytest.mark.parametrize("args", [["--digest", "sha256:short"], ["--require-digest"]])
def test_a_release_build_needs_a_well_formed_digest(args: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    assert build_mcpb.main(args) == 1
    assert "digest" in capsys.readouterr().err


def test_launcher_memory_defaults_match_the_server() -> None:
    assert f"const SERVER_MEMORY_MB = {Settings(graphviz_bin=Path('/x')).memory_mb};" in CONFIG_JS
