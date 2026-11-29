"""Result shaping in the tool service, with a stand-in runner (no Graphviz is started)."""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from graphviz_mcp.tools.service import ToolService


class StubRunner:
    def __init__(self, returncode: int, stdout: bytes = b"", stderr: str = "") -> None:
        self.result = SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)

    @asynccontextmanager
    async def call_slot(self) -> Any:
        yield

    @asynccontextmanager
    async def workdir(self) -> Any:
        yield Path("/nonexistent")

    async def run(self, *args: Any, **kwargs: Any) -> Any:
        return self.result

    def scrubber(self, wd: Path) -> dict[str, str]:
        return {}


class StubPolicy:
    async def check(self, *args: Any) -> None:
        return None


async def acyclic(runner: StubRunner, **args: Any) -> list[str]:
    caps: Any = SimpleNamespace(programs={"acyclic"})
    settings: Any = SimpleNamespace(max_input_bytes=1000)
    service = ToolService(settings, caps, runner, StubPolicy())  # type: ignore[arg-type]
    result = await service.call("acyclic", {"input": "digraph { a -> b }", **args})
    return [c.text for c in result.content if c.type == "text"]


@pytest.mark.parametrize(("status", "verdict"), [(0, "The graph is acyclic."), (1, "The graph has cycles.")])
async def test_exit_status_is_reported_when_it_is_the_only_answer(status: int, verdict: str) -> None:
    assert await acyclic(StubRunner(status), n=True) == [verdict]


async def test_the_report_keeps_stderr_as_its_own_block() -> None:
    blocks = await acyclic(StubRunner(1, stderr="1 reversed edges\n"), n=True, v=True)
    assert blocks[0] == "The graph has cycles." and blocks[1].startswith("[stderr]")


async def test_without_the_report_parameter_the_graph_is_returned() -> None:
    assert await acyclic(StubRunner(1, stdout=b"digraph {\n}\n")) == ["digraph {\n}"]
