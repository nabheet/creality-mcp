# creality-mcp

[![CI](https://github.com/nabheet/creality-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/nabheet/creality-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/creality-mcp)](https://www.npmjs.com/package/creality-mcp)
[![License](https://img.shields.io/github/license/nabheet/creality-mcp)](LICENSE)

Local stdio Model Context Protocol (MCP) server for Creality printers on stock
Creality OS. It exposes status, print control, camera stills and live streams,
recordings, stored files, and timelapse listing and download over standard
input/output (stdio).

Tested read-only against one K1; other models were not tested. The printer
protocol has no authentication and no secrets, so run it only on a trusted
local network.

## Requirements

- Node.js 24 or newer.
- `ffmpeg` on `PATH`, for `creality_snapshot` and `creality_record_start`.
- A Creality printer on stock Creality OS, reachable on the local network.
- `CREALITY_HOST` set to the printer hostname or IPv4 address. Required; there
  is no default.

## Install

```sh
npm install -g creality-mcp
# or run without installing:
npx creality-mcp
```

From a checkout, run `npm ci` once so `werift` is present; the npm package
installs it automatically.

## Run

```sh
CREALITY_HOST=192.0.2.10 creality-mcp
# or from a checkout:
CREALITY_HOST=192.0.2.10 node /absolute/path/to/creality-mcp.js
```

Configure the MCP client to launch that command over stdio, for example:

```json
{
  "mcpServers": {
    "creality": {
      "command": "creality-mcp",
      "env": { "CREALITY_HOST": "192.0.2.10" }
    }
  }
}
```

The server writes JSON-RPC 2.0 messages, one per line, on standard output;
diagnostics go to standard error. Asking for `creality_status` returns a JSON
snapshot such as:

```json
{
  "host": "192.0.2.10",
  "hostname": "K1-XXXX",
  "model": "K1",
  "state": 1,
  "stateLabel": "printing",
  "idle": false,
  "nozzleTempC": 215.4,
  "bedTempC": 60.1,
  "progressPct": 42
}
```

The full status schema and per-tool arguments are in
[docs/TOOLS.md](docs/TOOLS.md).

## Tools

Read-only tools: `creality_status`, `creality_files`, `creality_history`,
`creality_objects`, `creality_bed_mesh`, `creality_printer_params`,
`creality_timelapse_list`, and `creality_snapshot` (camera still).

Control and write tools:

- Print: `creality_upload`, `creality_start`, `creality_pause`,
  `creality_resume`, `creality_stop`, `creality_exclude_object`.
  `creality_start`, `creality_pause`, `creality_resume`, and `creality_stop`
  re-read status first and refuse unless the printer is in a matching state;
  `creality_start` requires an idle status snapshot.
- Camera: `creality_stream_start` and `creality_stream_stop` stream Annex-B
  H264 to `/tmp/camera-panel.fifo` for `/media --live /tmp/camera-panel.fifo`.
  `creality_record_start` and `creality_record_stop` record an mp4 under
  `~/Movies/creality`. Snapshot, stream, and recording share the printer's
  single camera session.
- Machine settings: `creality_light`, `creality_speed`, `creality_fans`,
  `creality_temp`, `creality_power_recovery`, `creality_clear_error`,
  `creality_z_offset`, `creality_home`, `creality_jog`,
  `creality_restart_firmware`, `creality_restart_klipper`, and
  `creality_gcode` (raw G-code passthrough; arbitrary machine control including
  motion and temperature). The Z-offset, home, jog, and restart tools refuse
  while a print is active.
- Files: `creality_download` writes directly inside `~/Downloads/creality`;
  `creality_timelapse_download` writes to a caller-supplied absolute path whose
  parent directory exists, not confined to `~/Downloads/creality`;
  `creality_clear_bed_mesh`, `creality_delete_history`,
  `creality_delete_file`, and `creality_rename_file` delete or rename printer
  state. Local downloads never overwrite an existing file. `creality_upload`
  refuses symbolic links and files over 256 MiB; `creality_timelapse_download`
  caps at 1 GiB.

The printer sends no command acknowledgement. WebSocket command tools return
`sent: true` and `acknowledged: false`; `creality_upload` returns the HTTP
status and printer response code. Confirm the result with `creality_status`.

## Verification status

Checked against one K1 on 2026-12-28. Verified live: identity, status stream,
WebRTC camera snapshot, live stream to the media panel, read tools, and
timelapse listing and download. Upload, start, pause, stop, resume, and other
control frames come from the printer's served web user interface source and
were not sent to hardware; the MJPEG snapshot endpoint is unverified. Details
and source excerpts: [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `CREALITY_HOST is required ...` | Set `CREALITY_HOST` in the environment the MCP client spawns. |
| `CREALITY_HOST must be a hostname or IPv4 address without a port` | Pass the host alone, not `host:port`. |
| `Could not run ffmpeg ...` | Install `ffmpeg` and put it on `PATH`. |
| `Refusing to start: printer is not idle ...` | Wait for the printer to finish or clear the error, then retry. |
| `Camera stream is already running ...` or `Camera recording is already running ...` | Stop the active camera tool first. |
| `Destination already exists ...` | Choose a new local path; downloads never overwrite. |
| `Refusing to follow a symbolic link` | Pass the real file path. |
| `Cannot publish without overwriting (hard link failed ...)` | The destination filesystem lacks hard links; choose another filesystem. |
| Control tool returned `sent: true` but the printer did nothing | The protocol has no acknowledgement; check `creality_status` and retry if needed. |

## Development

From a checkout:

```sh
npm ci
npm run check   # Biome and markdownlint, then the node:test suite
```

Tests run against local fake WebSocket and HTTP servers and do not contact a
printer. Layout and review traps are in [AGENTS.md](AGENTS.md). Release
mechanics are in [RELEASING.md](RELEASING.md).

## License

Released under the MIT license. See [LICENSE](LICENSE).
