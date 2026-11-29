# Claude Desktop extension

Each [release](https://github.com/rodw/graphviz-mcp/releases) includes an MCP Bundle, `graphviz-mcp-<version>.mcpb`, which installs graphviz-mcp in Claude Desktop without editing any configuration files. The extension is a small launcher that runs the published Docker image over stdio, with the same hardening as the [manual setup](../README.md#stdio-transport).

## Requirements

* Claude Desktop
* Docker, installed and running

You do not need Node.js or Graphviz: Claude Desktop runs the launcher with its built-in Node.js.

## Install

1. Download the `.mcpb` file from the release. To check it, compare it with the `.sha256` file beside it, or run `gh attestation verify <file> --repo rodw/graphviz-mcp`.
2. Double-click the file, or open it from **Settings > Extensions > Advanced settings > Install Extension**.
3. Review the settings (all can be left blank) and install.

## First use

If the Graphviz-MCP docker image is not on your machine yet, the extension downloads it from `ghcr.io` as soon as it starts. The Graphviz tools are listed from the beginning. Until Docker and the image are ready, calling one returns a message saying what is missing, and the `graphviz_status` tool reports progress. Once it is ready the same calls work, with nothing to restart.

## Settings

Leave a field blank to use the default. The names in brackets are the underlying [configuration variables](configuration.md).

| Setting | Default |
|---|---|
| Docker program (`GVMCP_DOCKER_PATH`) | `docker` found on `PATH` |
| Attribute policy (`GVMCP_ATTR_POLICY`): see [the policy guide](attribute-security-policy.md) | `denylist` |
| Attribute policy file (`GVMCP_ATTR_POLICY_FILE`): your file, mounted read-only | none |
| Time limit per call, seconds (`GVMCP_TIMEOUT_S`) | 30 |
| Container memory (`GVMCP_CONTAINER_MEMORY`), such as `2g` or `1536m`, at least `1024m` | `5g` |
| Memory per Graphviz run, MB (`GVMCP_MEMORY_MB`) | 4096, or less to fit the container |
| Container process limit (`GVMCP_CONTAINER_PIDS_LIMIT`) | 512 |
| Concurrent runs and queue (`GVMCP_CONCURRENCY`, `GVMCP_QUEUE_SIZE`, `GVMCP_QUEUE_WAIT_S`) | see configuration |
| Input, output and error size limits (`GVMCP_MAX_INPUT_BYTES`, `GVMCP_MAX_OUTPUT_BYTES`, `GVMCP_MAX_STDERR_BYTES`) | see configuration |
| Image size checks (`GVMCP_RASTER_PREFLIGHT`, `GVMCP_MAX_RASTER_PIXELS`) | `true`, 50000000 |
| Log level (`GVMCP_LOG_LEVEL`) | `INFO` |

An invalid value stops the extension with a message in its log that names the setting. Values meant for the server are checked when the container starts, so on a first run they are reported only after the download.

A policy file must be readable by every user: the server does not run as you inside the container.

## Troubleshooting

Claude Desktop keeps a log for each extension (see **Settings > Extensions**, or the application's log folder). The launcher writes JSON lines to it, followed by the server's own log. Graph contents are never logged.

| Symptom | What to do |
|---|---|
| "Docker was not found" | Install Docker, or set **Docker program** to the full path of `docker` (`docker.exe` on Windows). |
| "Docker is not running" | Start Docker. Tools work as soon as it is up. |
| "This user may not use Docker" (Linux) | Add your user to the `docker` group (equivalent to root access), then log in again. |
| "Docker is set to Windows containers" | Switch Docker Desktop to Linux containers. |
| The download fails | `graphviz_status` shows Docker's error. Check your network and proxy settings in Docker. |
| Docker runs under a custom socket | Select it with `docker context use`. `DOCKER_HOST` set in a shell profile is not seen by desktop applications. |

To see containers started by the extension:

```bash
docker ps -a --filter label=io.github.rodw.graphviz-mcp.launcher
```

They are removed when Claude Desktop closes the extension.

## Updating and removing

An extension installed from a file does not update itself. Install the newer `.mcpb` over the old one. Each bundle runs exactly one image, pinned by digest, so image fixes arrive only with a new bundle.

Removing the extension leaves downloaded images behind. List them with `docker images ghcr.io/rodw/graphviz-mcp` and delete the ones you no longer need with `docker image rm`.
