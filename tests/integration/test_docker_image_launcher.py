"""The Claude Desktop extension, staged from this tree and run by node against the built Docker image."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any

import pytest
from mcp import Client, StdioServerParameters

from tests.support.docker_image_ctl import COVERAGE_DIR, DOCKER_IMAGE, docker
from tests.support.helpers import first_text

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import build_mcpb  # noqa: E402
from check_release_version import project_version  # noqa: E402

pytestmark = [
    pytest.mark.docker_image,
    pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed"),
    # the coverage image needs a /cov mount, which the extension has no way to add
    pytest.mark.skipif(COVERAGE_DIR is not None, reason="not run against the coverage image"),
]
LABEL = "io.github.rodw.graphviz-mcp.launcher"


@pytest.fixture(scope="module")
def found() -> dict[str, Any]:
    return build_mcpb.capture(build_mcpb.docker_command("docker", DOCKER_IMAGE))


@pytest.fixture(scope="module")
def staged(found: dict[str, Any], tmp_path_factory: pytest.TempPathFactory) -> Path:
    out = tmp_path_factory.mktemp("mcpb") / "stage"
    build_mcpb.stage(out, project_version(), "unused", None, found)
    return out


def launcher(staged: Path, **settings: str) -> StdioServerParameters:
    env = {**os.environ, "GVMCP_BUNDLE_IMAGE": DOCKER_IMAGE, **settings}
    return StdioServerParameters(command="node", args=[str(staged / "launcher" / "index.js")], env=env)


def leftovers() -> list[bytes]:
    return docker("ps", "-aq", "--filter", f"label={LABEL}").stdout.split()


async def assert_no_leftovers() -> None:
    for _ in range(50):
        if not leftovers():
            return
        await asyncio.sleep(0.2)
    assert not leftovers()


def test_the_image_offers_what_the_build_expects(found: dict[str, Any]) -> None:
    build_mcpb.check_catalog(found, project_version())


@pytest.mark.parametrize(
    "settings",
    [{}, {"GVMCP_ATTR_POLICY": "allowlist", "GVMCP_CONTAINER_MEMORY": "1024m"}],
    ids=["defaults", "allowlist-small"],
)
async def test_renders_through_the_launcher(staged: Path, settings: dict[str, str]) -> None:
    async with Client(launcher(staged, **settings)) as client:
        result = await client.call_tool("dot", {"input": "digraph { a -> b }", "T": "png"})
        assert not result.is_error and result.content[0].type == "image"
        caps = json.loads(first_text(await client.call_tool("get_capabilities", {})))
        assert caps["limits"]["memory_mb"] == (256 if settings else 4096)
    await assert_no_leftovers()


@pytest.mark.skipif(sys.platform == "win32", reason="the docker wrapper is a POSIX script")
async def test_hands_over_once_the_image_arrives(staged: Path, tmp_path: Path) -> None:
    """A docker whose image is missing until it is "pulled": calls explain, then reach the real server."""
    marker = tmp_path / "pulled"
    wrapper = tmp_path / "docker"
    real = shutil.which("docker")
    wrapper.write_text(
        "#!/bin/sh\n"
        f'if [ "$1" = image ] && [ ! -e "{marker}" ]; then exit 1; fi\n'
        f'if [ "$1" = pull ]; then sleep 2; touch "{marker}"; exit 0; fi\n'
        f'exec "{real}" "$@"\n'
    )
    wrapper.chmod(0o755)

    async with Client(launcher(staged, GVMCP_DOCKER_PATH=str(wrapper))) as client:
        names = {t.name for t in (await client.list_tools()).tools}
        assert {"dot", "graphviz_status"} <= names
        call = {"input": "digraph { a -> b }", "T": "png"}
        first = await client.call_tool("dot", call)
        assert first.is_error and "not ready" in first_text(first)
        for _ in range(100):
            result = await client.call_tool("dot", call)
            if not result.is_error:
                break
            await asyncio.sleep(0.2)
        assert result.content[0].type == "image"
        assert first_text(await client.call_tool("graphviz_status", {})) == "Graphviz is ready."
    await assert_no_leftovers()
