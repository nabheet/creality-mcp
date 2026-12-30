# AGENTS.md

Local stdio Model Context Protocol (MCP) server for Creality printers on stock
Creality OS: status, print control, camera stills and streams, timelapse
listing and download. Global OpenCode rules apply in addition to this file.

## Layout

- `creality-mcp.js`: the server, printer WebSocket client, upload and capture
  code.
- `test/creality-mcp.test.js`: `node:test` suite over local fake servers.
- `evidence/`: excerpts of the printer web user interface and protocol notes.
- `.github/workflows/ci.yml`: lint, test, publish, and release jobs.

## Commands

Node 24 or newer. From a checkout:

```bash
npm ci
npm test
npm run lint
npm run check
```

`npm run check` runs lint and tests. Lint is Biome plus markdownlint-cli2.
`CREALITY_HOST` is required at runtime; `ffmpeg` on `PATH` is needed for
snapshots and recording. Do not run the server against a real printer from
tests: the suite uses fake WebSocket and HTTP servers.

## Traps

- The printer protocol has no authentication. Use it only on a trusted local
  network.
- The printer sends no command acknowledgement. Control tools report
  `sent: true`, `acknowledged: false`; confirm with `creality_status`.
- `creality_start` requires an idle status snapshot; a snapshot that does not
  report every idle field is refused.
- `creality_stream_start` and `creality_snapshot` share one camera session;
  `creality_snapshot` is refused while a stream is running.
- `creality_timelapse_download` writes to a caller-supplied absolute path.
- README sections separate observations verified on hardware from unverified
  command shapes; keep that distinction in any doc change.
- Publishing is npm trusted publishing from `ci.yml`; that filename must stay.
