# Protocol verification

Checked on 2026-12-28 by the maintainer against one K1 printer. These are
author-recorded observations; raw captures are not stored in this repository.
The command-shape excerpts are in `evidence/`. No upload, start, pause, stop,
or resume command was sent to the printer during this work. Unit tests use
local fake WebSocket and HTTP servers.

## Verified live (maintainer-recorded observations)

- Identity: `GET http://<host>/info` returns JSON with `mac`, `model`,
  `version`, `videoPort`, and `wssPort`.
- Status stream: `ws://<host>:9999` accepts a connection with no
  authentication. The printer pushes one full JSON state object, then partial
  JSON objects. The client deep-merges each object into the last-known state.
  The initial object included `state`, `deviceState`, `nozzleTemp`, `bedTemp0`,
  `printProgress`, `layer`, `TotalLayer`, `printLeftTime`, `printFileName`,
  and `err`. Subsequent partial objects were merged.
- Camera (WebRTC): the printer reports `webrtcSupport: 1`. Signaling is
  `POST http://<host>:8000/call/webrtc_local` with a base64 JSON SDP offer
  (`text/plain`); the answer is base64 JSON SDP offering H264. Captured video is
  1280x720 at 25 fps. One decoded JPEG still from `creality_snapshot` was
  verified against the live printer on 2026-12-28.
- Live stream producer: `creality_stream_start` writes depacketized Annex-B
  samples to the FIFO as they arrive, with bounded pre-roll until a reader
  opens. Opening the FIFO in the media panel with
  `/media --live /tmp/camera-panel.fifo` was verified against the live printer
  on 2026-12-28.
- Timelapse playback (2026-12-29): `GET http://<host>/downloads/video/<videoName>`
  with a numeric `.mp4` name returns 200 with `Content-Type: video/mp4`,
  `Content-Length`, `Accept-Ranges: bytes`, `ETag`, and `Last-Modified`. A
  ranged GET for one byte sent a large body instead of only the requested byte
  range, so the client sends plain GET and checks `Content-Length`. The
  WebSocket request `{"method":"get","params":{"reqElapseVideoList":1}}` over
  `ws://<host>:9999` returned `elapseVideoList` with 50 entries carrying
  `gcodename`, `videoname`, `size`, `starttime`, `duration`, and related
  metadata. The request shape and list field come from Creality Print's
  device-page bundle (`DeviceTimeLapseVideos`); see
  `evidence/evidence-timelapse.md`.

## Command shape verified from the printer's web UI source

The web UI source was fetched from `http://<host>/static/js/app.b05d1c1a.js` on
the printer without sending any command, while `/info` reported model `K1` and
version `1.0.0`. The fetched asset had SHA-256
`d14c8881d145b1d06a2de69e4999d1949c501879199cf7a895fe68da9757dfca`.
Firmware updates can change the asset hash and command shapes. These commands
were not executed.

The matching source expressions are:

- Start: `sendMsg({method:"set",params:{opGcodeFile:"printprt:"+t+"/"+e}})`,
  where `t` is the directory from the file list and `e` is the filename. This
  server uses the observed directory `/usr/data/printer_data/gcodes`.
- Pause and resume: `sendMsg({method:"set",params:{pause:1===+s.printStatus?1:0}})`.
  Pause sends `pause:1`; the web UI sends `pause:0` to resume.
- Stop: `sendMsg({method:"set",params:{stop:1}})`.
- Upload: `t.append("file",e.file)` with `r.fileUrl="/upload/"+e.name`; the web
  UI treats `200===e.data.code` as success.

The resulting wire frames are:

- Start: send this frame over `ws://<host>:9999`:

  ```json
  {"method":"set","params":{"opGcodeFile":"printprt:/usr/data/printer_data/gcodes/<name>"}}
  ```

- Pause: send `{"method":"set","params":{"pause":1}}` over `ws://<host>:9999`.
- Stop: send `{"method":"set","params":{"stop":1}}` over `ws://<host>:9999`.
- Upload: `POST http://<host>/upload/<name>` with multipart form data
  containing only `file`, returning JSON with `code` 200.
- Additional shapes verified in the same source: `lightSw:1`,
  `setFeedratePct`, `fan`, `fanCase`, `fanAuxiliary`, `nozzleTempControl`,
  `bedTempControl:{num,val}`, `repoPlrStatus`, `cleanErr:1`,
  `rmProbedMatrix:1`, `deleteHistory:[ids]`, `deleteprt:` and `renameprt:`
  inside `opGcodeFile`, `excludeObjects:[id]`, `setZOffset:"+0.005"` with
  `savePara:1`, `autohome:"X Y"` / `"Z"` / `"X Y Z"`,
  `setPosition:"X+10 F3000"` / `"Z-5 F600"`, `restartKlipper:1` then
  `restartFirmware:1`, and `gcodeCmd:"M106 P2 S..."`. Read shapes:
  `reqGcodeFile`, `reqHistory`, `reqPrintObjects`, `reqProbedMatrix`,
  `ReqPrinterPara`.

The web UI wraps control commands in `{"method":"set","params":{...}}`. A bare
`{"opGcodeFile":"..."}` object is not the frame the printer's own UI sends, so
this server uses the wrapped frame.

## Not verified on hardware

- Upload, start, pause, stop, and the other control commands were not sent to
  the printer. Their frame shapes come from the web UI source above. The read
  tools (`creality_files`, `creality_history`, `creality_objects`,
  `creality_bed_mesh`, `creality_printer_params`) were verified against live
  responses on 2026-12-28.
- Printer-side timelapse activation or capture commands were not found in the
  fetched printer web UI bundle (only `videoElapse*` state fields exist there).
  Recording is client-side instead, via `creality_record_start` /
  `creality_record_stop`. Timelapse playback listing and download are
  documented above; those tools do not start or configure capture.
- The served web UI's exact strings for states 0-5 are "Printing stopped",
  "Printing", "printing complete", "Printing failed", "print abort", and
  "Printing Paused". The server's normalized labels (`idle`, `printing`,
  `complete`, `failed`, `stopped`, `paused`) follow the secondary community
  protocol notes in `protocols/creality.md` in
  [ChestnutLabs/printer-protocol-orchard][creality-notes] (checked
  2026-12-28), as do labels 6 through 8 (`pausing`, `busy`, `printing`). Those
  notes are secondary community notes, not vendor source, and the primary
  vendor excerpt for labels 6 through 8 is not included. The 0-4
  normalization, labels 6 through 8, and the state-to-label mapping are the
  server's unverified interpretation, not vendor-verified, and are not
  verified on this printer. Source excerpts are in
  `evidence/evidence-state-labels.md`.
- The printer was printing during verification, so the idle state (`state` 0,
  `err.errcode` 0, `deviceState` 0) was not observed live. The idle gate comes
  from the web UI state table and the same community notes, and is likewise
  unverified on this printer. Missing fields are refused.
- The MJPEG snapshot endpoint (`:8080/?action=snapshot`) is unverified on this
  printer; a TCP check on 2026-12-28 found port 8080 closed on this firmware.
  It is the fallback path for printers that report `webrtcSupport` other than 1.

[creality-notes]: https://github.com/ChestnutLabs/printer-protocol-orchard
