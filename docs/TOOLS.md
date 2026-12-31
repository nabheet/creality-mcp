# Tools

Per-tool reference for the `creality-mcp` tools. Tool names and input schemas
are defined in `creality-mcp.js` (`TOOLS`).

The printer sends no command acknowledgement. WebSocket command tools return
`sent: true` and `acknowledged: false`; `creality_upload` returns the HTTP
status and printer response code. Confirm the result with `creality_status`.

## Read-only tools

- `creality_status`: status snapshot of state, nozzle and bed temperatures,
  progress, layer and total layers, time left, elapsed time, and filename. It
  opens the status socket, merges pushed state, and sends no frames.
- `creality_files`: stored `.gcode` files with size, estimated time, material,
  and temperatures.
- `creality_history`: recent print history, newest first, up to 20 entries.
- `creality_objects`: printable objects in the current job, the current object,
  and excluded objects.
- `creality_bed_mesh`: stored bed probe mesh points.
- `creality_printer_params`: motion parameters (velocity and acceleration
  limits, Z offset, position).
- `creality_timelapse_list`: stored timelapse videos over the WebSocket, up to
  50 entries. Each entry reports the gcode file, video name, bytes, start time
  (Unix seconds), and video duration in seconds.
- `creality_snapshot`: one JPEG still from the printer camera. It uses WebRTC
  when the printer reports `webrtcSupport` 1, otherwise the MJPEG snapshot
  endpoint, and falls back to the other; the printer-served PNG still is the
  final fallback. The WebRTC path records about 6 seconds of video,
  depacketizes the H264 frames, and decodes one JPEG with `ffmpeg`; caps are
  16 MiB of H264 and 4 MiB of JPEG output. The tool opens a camera session for
  a few seconds and is refused while a stream or recording is active.

### Status snapshot fields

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

## Print control

- `creality_upload` (`path`): upload a local `.gcode` file to
  `POST /upload/<basename>`. Does not start a print. The local path must be
  absolute and point to a non-empty regular `.gcode` file of at most 256 MiB.
  Symbolic links are refused. It sends multipart form data with only the `file`
  field and bounds the upload response read to 16 KiB. The response must be
  HTTP 2xx JSON with `code` 200. It returns the HTTP status and printer response
  code with the filename, byte count, and URL, and does not verify the stored
  file size after upload.
- `creality_start` (`filename`): start a `.gcode` file already on the printer.
  Re-reads status first and refuses unless the printer reports all idle fields:
  `state` 0, `err.errcode` 0, and `deviceState` 0. An incomplete status frame is
  refused. `filename` is relative to `/usr/data/printer_data/gcodes`; absolute
  paths, `..` segments, backslashes, control characters, `:` and non-`.gcode`
  names are rejected.
- `creality_pause`: pauses the current print after re-reading status; refuses
  unless `state` is 1 or 8.
- `creality_stop`: stops the current print after re-reading status; refuses
  unless `state` is 1, 5, 6, 7, or 8.
- `creality_resume`: resumes a paused print after re-reading status; refuses
  unless `state` is 5 or 6.
- `creality_exclude_object` (`objectId`): exclude one object from the current
  print. Refuses unless printing.

## Camera

- `creality_stream_start`: start streaming the camera as Annex-B H264 to
  `/tmp/camera-panel.fifo` (a FIFO named pipe). Open the media panel with
  `/media --live /tmp/camera-panel.fifo` to watch. Holds the printer's single
  camera session until stopped; `creality_snapshot` refuses while streaming.
  Streaming uses per-frame bounds instead of a lifetime byte cap, so it can run
  indefinitely.
- `creality_stream_stop`: stop the stream started by `creality_stream_start`.
- `creality_record_start` / `creality_record_stop`: record the camera to an mp4
  file under `~/Movies/creality` via `ffmpeg`. Stop finalizes the file and
  reports its path and size. Recording holds the single camera session until
  stopped.

## Machine settings

- `creality_light` (`on`): chamber light on or off.
- `creality_speed` (`percent`, 1 to 500): print speed percentage. Re-reads
  status first and refuses unless a print is active.
- `creality_fans` (`model`, `caseFan`, `auxiliary` booleans): set fans on or
  off; provide at least one.
- `creality_temp` (`nozzleC` 0 to 300, `bedC` 0 to 120, `bedIndex` 0 to 2,
  default 0): set nozzle and/or bed temperature setpoints in Celsius; provide
  at least one of `nozzleC` or `bedC`.
- `creality_power_recovery` (`enabled`): power-loss recovery toggle
  (`repoPlrStatus`).
- `creality_clear_error`: clear the current error state (`cleanErr`).
- `creality_z_offset` (`deltaMillimeters` -1 to 1, nonzero; `save` default
  false): adjust Z offset, optionally save. Re-reads status first and refuses
  while a print is active.
- `creality_home` (`axes`: `x`, `y`, `z`, `xy`, or `xyz`): home axes. Re-reads
  status first and refuses while a print is active.
- `creality_jog` (`axis`: `X`, `Y`, or `Z`; `millimeters` -250 to 250): jog one
  axis. Re-reads status first and refuses while a print is active.
- `creality_restart_firmware` / `creality_restart_klipper`: restart commands.
  Re-read status first and refuse while a print is active.
- `creality_gcode` (`command`, one single-line string up to 256 characters):
  send one raw G-code command (`gcodeCmd` passthrough). Arbitrary machine
  control, including motion and temperature; use with care.

## Files and downloads

- `creality_download` (`filename`, `destinationPath`): download one stored
  `.gcode` file with HTTP GET to an absolute local path directly inside
  `~/Downloads/creality`. Creates the destination with mode 0600, refuses to
  overwrite an existing file, and caps downloads at 256 MiB.
- `creality_timelapse_download` (`videoName`, `destinationPath`): download one
  timelapse video with HTTP GET from `/downloads/video/<videoName>` to an
  absolute local path. `videoName` must match `^[0-9]+\.mp4$`. The destination
  parent directory must already exist; it is not confined to
  `~/Downloads/creality`, so a caller can create a file at any path the user
  can write. An existing destination is refused. Streams to a temporary file in
  the destination directory (mode 0600), then publishes it without overwriting
  by hard-linking it to the destination and removing the temporary file.
  Filesystems without hard links are refused. If removing the temporary file
  fails after publication, the result includes `tempFileRemaining` with the
  path of a second hard link to the same published file (not a copy); remove
  that path if present. Caps downloads at 1 GiB, rejects a body that does not
  match `Content-Length`, and sends no Range headers.
- `creality_clear_bed_mesh`: delete the stored bed probe mesh. Re-reads status
  first and refuses while a print is active.
- `creality_delete_history` (`ids`, 1 to 100 integers): delete print history
  entries by id.
- `creality_delete_file` (`filename`) / `creality_rename_file` (`filename`,
  `newFilename`): delete or rename a stored `.gcode` file. Refuse to touch the
  file currently printing.
