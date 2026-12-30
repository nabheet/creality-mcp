# creality-mcp

[![CI](https://github.com/nabheet/creality-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/nabheet/creality-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/creality-mcp)](https://www.npmjs.com/package/creality-mcp)
[![License](https://img.shields.io/github/license/nabheet/creality-mcp)](LICENSE)

Local Model Context Protocol (MCP) server for Creality printers running stock Creality OS.
It exposes printer status, print control, camera snapshots, and timelapse video listing and
download over standard input/output.
Status and control paths use Node.js 24 built-ins only: global `WebSocket`, `fetch`, and
`FormData`. The camera snapshot tool uses the pinned `werift` WebRTC library (MIT license)
and needs `ffmpeg` on PATH.

This server targets stock Creality OS printers. It was tested read-only against one K1;
other models were not tested. Compatibility with other models is not claimed.

## Install

```sh
npm install -g creality-mcp    # or run without installing: npx creality-mcp
```

## Requirements

- Node.js 24 or newer. From a checkout, run `npm ci` once so `werift` is present; the npm
  package installs it automatically.
- `ffmpeg` on PATH, required by the `creality_snapshot` WebRTC path and by
  `creality_record_start`.
- A Creality printer on stock Creality OS, reachable on the local network.
- `CREALITY_HOST` set to the printer hostname or IPv4 address. Required; there is no built-in
  default.

The stock printer protocol has no authentication and no secrets. Run it only on a trusted
local network.

## Run

```sh
CREALITY_HOST=192.0.2.10 creality-mcp
# or from a checkout:
CREALITY_HOST=192.0.2.10 node /absolute/path/to/creality-mcp.js
```

Configure the MCP client to launch that command over standard input/output. The server writes
JSON-RPC 2.0 messages, one per line, on standard output. Diagnostics go to standard error.
No log lines are written to standard output.

## Tools

- `creality_status`: read-only snapshot of state, nozzle and bed temperatures, progress, layer and
  total layers, time left, elapsed time, and filename. It opens the status socket, merges
  pushed state, and sends no frames.
- `creality_upload`: uploads a local `.gcode` file to `POST /upload/<basename>`. It does not start
  a print. The local path must be absolute and point to a non-empty regular `.gcode` file of
  at most 256 MiB. Symbolic links are refused. The response must be HTTP 2xx JSON with
  `code` 200.
- `creality_start`: starts a `.gcode` file already on the printer. It re-reads status first and
  refuses unless the printer reports all idle fields: `state` 0, `err.errcode` 0, and
  `deviceState` 0. An incomplete status frame is refused.
- `creality_pause`: pauses the current print. It re-reads status first and refuses unless `state` is
  1 or 8.
- `creality_stop`: stops the current print. It re-reads status first and refuses unless `state` is
  1, 5, 6, 7, or 8.
- `creality_resume`: resumes a paused print. It re-reads status first and refuses unless `state` is
  5 or 6.
- `creality_record_start` / `creality_record_stop`: record the camera to an mp4 file under
  `~/Movies/creality` via ffmpeg. Stop finalizes the file and reports its path and size.
- `creality_snapshot`: captures one JPEG still from the printer camera and returns it as image
  content. It uses WebRTC when the printer reports `webrtcSupport` 1, otherwise the MJPEG
  snapshot endpoint, and falls back to the other. The printer-served PNG still is the final
  fallback. Read-only; it briefly occupies the printer's single camera session.
- `creality_stream_start`: starts streaming the camera as Annex-B H264 to `/tmp/camera-panel.fifo`
  (a FIFO named pipe).
  Open the media panel with `/media --live /tmp/camera-panel.fifo` to watch. Holds the printer's
  single camera session until stopped; `creality_snapshot` refuses while streaming. Streaming
  uses per-frame bounds instead of a lifetime byte cap, so it can run indefinitely.
- `creality_stream_stop`: stops the stream started by `creality_stream_start`.
- `creality_files`, `creality_history`, `creality_objects`, `creality_bed_mesh`,
  `creality_printer_params`: read-only listings from the printer (stored gcode files, print
  history, objects in the current job, bed probe mesh, motion parameters).
- `creality_download`: downloads one stored `.gcode` file to an absolute local path directly
  inside `~/Downloads/creality`. Refuses to overwrite an existing file.
- `creality_timelapse_list`: read-only list of stored timelapse videos from the printer over
  the WebSocket, up to 50 entries. Each entry reports the gcode file, video name, bytes, start
  time (Unix seconds), and video duration in seconds.
- `creality_timelapse_download`: downloads one timelapse video with HTTP GET from
  `/downloads/video/<videoName>` to an absolute local path. Video names must match
  `^[0-9]+\.mp4$`. The destination must be absolute and its parent directory must already
  exist; it is not confined to `~/Downloads/creality`, so a caller can create a file at any
  path the user can write. An existing destination is refused. Streams to a temporary file in
  the destination directory, then publishes it without overwriting by hard-linking it to the
  destination and removing the temporary file (mode 0600). Filesystems without hard links are
  refused. If removing the temporary file fails after publication, the result includes
  `tempFileRemaining` with the path of a second hard link to the same published file (not a
  copy); remove that path if present. Caps downloads at 1 GiB and rejects a body that does not
  match `Content-Length`. Does not send Range headers.
- `creality_exclude_object`: exclude one object from the current print. Refuses unless printing.
- `creality_light`, `creality_speed`, `creality_fans`, `creality_temp`: chamber light, print
  speed percentage, fan toggles, and nozzle/bed temperature setpoints.
- `creality_power_recovery`, `creality_clear_error`: power-loss recovery toggle and error clear.
- `creality_clear_bed_mesh`, `creality_delete_history`, `creality_delete_file`,
  `creality_rename_file`: delete the stored bed mesh, history entries, or gcode files. File
  deletion and rename refuse to touch the file currently printing.
- `creality_z_offset`, `creality_home`, `creality_jog`: Z offset adjust (with optional save),
  homing, and single-axis jog. All refuse while a print is active.
- `creality_restart_firmware`, `creality_restart_klipper`: restart commands. Refuse while a
  print is active.
- `creality_gcode`: send one raw G-code command (`gcodeCmd` passthrough). Arbitrary machine
  control, including motion and temperature; use with care.

`creality_start` takes a filename relative to `/usr/data/printer_data/gcodes`. Absolute paths, `..`
segments, backslashes, control characters, and non-`.gcode` names are rejected.

`creality_upload` sends multipart form data with only the `file` field. It opens the local file
without following symbolic links, caps it at 256 MiB, and bounds the upload response read to
16 KiB. It returns the HTTP status and printer response code, along with the filename, byte
count, and URL. It does not verify the stored file size after upload and does not start the
print.

`creality_snapshot` opens a camera session for a few seconds. The WebRTC path records about
6 seconds of video, depacketizes the H264 frames, and decodes one JPEG with ffmpeg. Caps are
16 MiB of H264 and 4 MiB of JPEG output.

The status snapshot is JSON with these fields:

```json
{
  "host": "192.0.2.10",
  "hostname": "K1-XXXX",
  "model": "K1",
  "state": 1,
  "stateLabel": "printing",
  "idle": false,
  "active": true,
  "nozzleTempC": 215.4,
  "nozzleTargetC": 215,
  "bedTempC": 60.1,
  "bedTargetC": 60,
  "progressPct": 42,
  "layer": 120,
  "totalLayers": 300,
  "timeLeftSec": 1800,
  "elapsedSec": 1500,
  "filename": "/usr/data/printer_data/gcodes/part.stl_PLA_1h10m.gcode",
  "error": { "errcode": 0, "key": 0, "value": "" },
  "deviceState": 1,
  "webrtcSupport": 1
}
```

The printer sends no command acknowledgement. `creality_start`, `creality_pause`, and
`creality_stop` return `sent: true` and `acknowledged: false`. Confirm the result with
`creality_status`.

## Protocol verification

Checked on 2026-12-28 by the maintainer against one K1 printer. These are author-recorded
observations; raw captures are not stored in this repository. The command-shape excerpts are
in `evidence/`. No upload, start, pause, stop, or resume command was sent to the printer during
this work. Unit tests use local fake WebSocket and HTTP servers.

### Verified live (maintainer-recorded observations)

- Identity: `GET http://<host>/info` returns JSON with `mac`, `model`, `version`, `videoPort`,
  and `wssPort`.
- Status stream: `ws://<host>:9999` accepts a connection with no authentication. The printer
  pushes one full JSON state object, then partial JSON objects. The client deep-merges each
  object into the last-known state. The initial object included `state`, `deviceState`,
  `nozzleTemp`, `bedTemp0`, `printProgress`, `layer`, `TotalLayer`, `printLeftTime`,
  `printFileName`, and `err`. Subsequent partial objects were merged.
- Camera (WebRTC): the printer reports `webrtcSupport: 1`. Signaling is
  `POST http://<host>:8000/call/webrtc_local` with a base64 JSON SDP offer (`text/plain`); the
  answer is base64 JSON SDP offering H264. Captured video is 1280x720 at 25 fps. One decoded
  JPEG still from `creality_snapshot` was verified against the live printer on 2026-12-28.
- Live stream producer: `creality_stream_start` writes depacketized Annex-B samples to the
  FIFO as they arrive, with bounded pre-roll until a reader opens. Opening the FIFO in the
  media panel with `/media --live /tmp/camera-panel.fifo` was verified against the live
  printer on 2026-12-28.
- Timelapse playback (2026-12-29): `GET http://<host>/downloads/video/<videoName>` with a
  numeric `.mp4` name returns 200 with `Content-Type: video/mp4`, `Content-Length`,
  `Accept-Ranges: bytes`, `ETag`, and `Last-Modified`. A ranged GET for one byte sent a large
  body instead of only the requested byte range, so the client sends plain GET and checks
  `Content-Length`. The
  WebSocket request `{"method":"get","params":{"reqElapseVideoList":1}}` over
  `ws://<host>:9999` returned `elapseVideoList` with 50 entries carrying `gcodename`,
  `videoname`, `size`, `starttime`, `duration`, and related metadata. The request shape and
  list field come from Creality Print's device-page bundle (`DeviceTimeLapseVideos`); see
  `evidence/evidence-timelapse.md`.

### Command shape verified from the printer's web UI source

The web UI source was fetched from `http://<host>/static/js/app.b05d1c1a.js` on the printer
without sending any command, while `/info` reported model `K1` and version `1.0.0`. The fetched
asset had SHA-256 `d14c8881d145b1d06a2de69e4999d1949c501879199cf7a895fe68da9757dfca`.
Firmware updates can change the asset hash and command shapes. These commands were not executed.

The matching source expressions are:

- Start: `sendMsg({method:"set",params:{opGcodeFile:"printprt:"+t+"/"+e}})`, where `t` is the
  directory from the file list and `e` is the filename. This server uses the observed
  directory `/usr/data/printer_data/gcodes`.
- Pause and resume: `sendMsg({method:"set",params:{pause:1===+s.printStatus?1:0}})`. Pause
  sends `pause:1`; the web UI sends `pause:0` to resume.
- Stop: `sendMsg({method:"set",params:{stop:1}})`.
- Upload: `t.append("file",e.file)` with `r.fileUrl="/upload/"+e.name`; the web UI treats
  `200===e.data.code` as success.

The resulting wire frames are:

- Start: send this frame over `ws://<host>:9999`:

  ```json
  {"method":"set","params":{"opGcodeFile":"printprt:/usr/data/printer_data/gcodes/<name>"}}
  ```

- Pause: send `{"method":"set","params":{"pause":1}}` over `ws://<host>:9999`.
- Stop: send `{"method":"set","params":{"stop":1}}` over `ws://<host>:9999`.
- Upload: `POST http://<host>/upload/<name>` with multipart form data containing only `file`,
  returning JSON with `code` 200.
- Additional shapes verified in the same source: `lightSw:1`, `setFeedratePct`, `fan`,
  `fanCase`, `fanAuxiliary`, `nozzleTempControl`, `bedTempControl:{num,val}`, `repoPlrStatus`,
  `cleanErr:1`, `rmProbedMatrix:1`, `deleteHistory:[ids]`, `deleteprt:` and `renameprt:` inside
  `opGcodeFile`, `excludeObjects:[id]`, `setZOffset:"+0.005"` with `savePara:1`,
  `autohome:"X Y"` / `"Z"` / `"X Y Z"`, `setPosition:"X+10 F3000"` / `"Z-5 F600"`,
  `restartKlipper:1` then `restartFirmware:1`, and `gcodeCmd:"M106 P2 S..."`. Read shapes:
  `reqGcodeFile`, `reqHistory`, `reqPrintObjects`, `reqProbedMatrix`, `ReqPrinterPara`.

The web UI wraps control commands in `{"method":"set","params":{...}}`. A bare
`{"opGcodeFile":"..."}` object is not the frame the printer's own UI sends, so this server
uses the wrapped frame.

### Not verified on hardware

- Upload, start, pause, stop, and the other control commands were not sent to the printer. Their
  frame shapes come from the web UI source above. The read tools (`creality_files`,
  `creality_history`, `creality_objects`, `creality_bed_mesh`, `creality_printer_params`) were
  verified against live responses on 2026-12-28.
- Printer-side timelapse activation or capture commands were not found in the fetched printer
  web UI bundle (only `videoElapse*` state fields exist there). Recording is client-side
  instead, via `creality_record_start` / `creality_record_stop`. Timelapse playback listing and
  download are documented above; those tools do not start or configure capture.
- The served web UI's exact strings for states 0-5 are "Printing stopped", "Printing",
  "printing complete", "Printing failed", "print abort", and "Printing Paused". The server's
  normalized labels (`idle`, `printing`, `complete`, `failed`, `stopped`, `paused`) follow the
  secondary community protocol notes in `protocols/creality.md` in
  [ChestnutLabs/printer-protocol-orchard][creality-notes] (checked 2026-12-28), as do labels
  6 through 8 (`pausing`, `busy`, `printing`). Those notes describe the vendor frontend logic;
  the primary vendor excerpt for labels 6 through 8 is not included. Labels 6-8 and the 0-4
  normalization are not verified on this printer. Source excerpts are in
  `evidence/evidence-state-labels.md`.
- The printer was printing during verification, so the idle state (`state` 0, `err.errcode`
  0, `deviceState` 0) was not observed live. The idle gate comes from the web UI state table
  and the same community notes. Missing fields are refused.
- The MJPEG snapshot endpoint (`:8080/?action=snapshot`) is unverified on this printer; a TCP
  check on 2026-12-28 found port 8080 closed on this firmware. It is the fallback path for
  printers that report `webrtcSupport` other than 1.

## Tests

```sh
npm test
npm run lint
```

The suite uses `node:test` and local fake WebSocket and HTTP servers. It covers diff merging,
status formatting, tool schemas, stdio framing, upload multipart fields, upload response
checks, symlink and size refusal, state gates, and refusal when the printer is busy. It does
not contact a real printer. Camera tests use fake servers and injected capture/decode
functions; the ffmpeg decode test generates its sample at run time and skips when ffmpeg is
absent. Stream lifecycle tests use a real temporary FIFO with an injected fake connection.
Control tests assert exact frames and gate refusals; read-tool tests use scripted fake
responses. Timelapse tests cover list mapping, video-name validation, overwrite refusal, the
size cap, and temp-file cleanup on truncation and `Content-Length` mismatch.

[creality-notes]: https://github.com/ChestnutLabs/printer-protocol-orchard

## Releases (maintainers)

Published to npm as `creality-mcp` from GitHub Actions using npm trusted publishing with OpenID
Connect (OIDC). The single workflow `.github/workflows/ci.yml` is the trusted publisher.

- Push to `main`: publishes a stable release when shipping files changed (`creality-mcp.js`,
  `README.md`, `LICENSE`, or a shipping field in `package.json`). Lockfile, workflow, test,
  evidence, lint-config, and `.gitignore` changes do not publish. Stable versions are derived
  from the newest `vX.Y.Z` tag and the registry `latest` plus a patch; a release job pushes the
  tag and creates the GitHub Release.
- `workflow_dispatch` on `main`: publishes the next `-beta.N` prerelease. Dispatches on other
  branches do not publish.
- `v*-beta*` tag push: publishes that beta tag as a prerelease. The tag version must exactly
  match `package.json` (`vX.Y.Z-beta.N`).
- Pull requests: run lint and tests only. PR jobs do not receive npm publishing rights.
- First publish only: OIDC cannot bootstrap a new package, so run `npm publish --access public`
  locally once, then configure the trusted publisher on npm for this repository and `ci.yml`.
  Source: [npm trusted publishing documentation](https://docs.npmjs.com/trusted-publishers/)
  (checked 2026-12-29).

## Files

- `creality-mcp.js`: stdio MCP server and printer client.
- `test/creality-mcp.test.js`: unit tests with fake servers.
- `package.json`: package metadata, dependencies, and scripts.
- `package-lock.json`: pinned dependency tree.
- `LICENSE`: MIT license.
- `evidence/evidence-control-shapes.md`: printer web UI command-shape excerpts.
- `evidence/evidence-state-labels.md`: state-label source excerpts.
- `evidence/evidence-timelapse.md`: timelapse listing and download source excerpts and
  observations.
- `.github/workflows/ci.yml`: lint, test, publish, and release jobs.
