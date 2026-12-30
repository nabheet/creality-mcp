import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream } from "node:fs";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  captureWebrtcH264,
  collectStatus,
  connectWebrtcVideo,
  createRpcHandler,
  downloadGcode,
  downloadTimelapseVideo,
  FifoWriter,
  formatStatus,
  h264ToJpeg,
  handleRpc,
  isIdle,
  listTimelapseVideos,
  MAX_UPLOAD_BYTES,
  mergeState,
  pausePrint,
  printerHost,
  startPrint,
  stopPrint,
  uploadGcode,
} from "../creality-mcp.js";

process.env.CREALITY_HOST ??= "127.0.0.1";

const SCRIPT_PATH = fileURLToPath(new URL("../creality-mcp.js", import.meta.url));
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function sampleState(overrides = {}) {
  return {
    state: 1,
    deviceState: 1,
    hostname: "K1-XXXX",
    model: "K1",
    nozzleTemp: "210.000000",
    targetNozzleTemp: 215,
    bedTemp0: "50.000000",
    targetBedTemp0: 55,
    printProgress: 10,
    layer: 5,
    TotalLayer: 374,
    printLeftTime: 2104,
    printJobTime: 100,
    printFileName: "/usr/data/printer_data/gcodes/part.gcode",
    err: { errcode: 0, key: 0, value: "" },
    ...overrides,
  };
}

function idleState(overrides = {}) {
  return sampleState({
    state: 0,
    deviceState: 0,
    printProgress: 0,
    layer: 0,
    printFileName: "",
    ...overrides,
  });
}

function encodeWsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

async function createFakeWsServer(onConnection) {
  const sockets = new Set();
  const messages = [];
  let connections = 0;

  const server = http.createServer((_request, response) => {
    response.writeHead(426);
    response.end();
  });

  server.on("upgrade", (request, socket) => {
    connections += 1;
    socket.on("error", () => {});
    const key = request.headers["sec-websocket-key"];
    const accept = crypto
      .createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);

    const connection = {
      sendText(value) {
        if (socket.destroyed) return;
        const text = typeof value === "string" ? value : JSON.stringify(value);
        socket.write(encodeWsFrame(0x1, text));
      },
    };

    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) break;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) break;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLength = masked ? 4 : 0;
        if (buffer.length < offset + maskLength + length) break;
        const payload = Buffer.from(
          buffer.subarray(offset + maskLength, offset + maskLength + length),
        );
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          for (let index = 0; index < payload.length; index += 1) {
            payload[index] ^= mask[index % 4];
          }
        }
        buffer = buffer.subarray(offset + maskLength + length);

        if (opcode === 0x1) {
          messages.push(payload.toString("utf8"));
        } else if (opcode === 0x8) {
          socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          socket.end();
        } else if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload));
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));

    onConnection?.(connection, connections);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    messages,
    get connections() {
      return connections;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function createFakeHttpServer(handler) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    requests.push({ method: request.method, url: request.url, headers: request.headers, body });
    handler(request, response, body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    requests,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("printerHost requires CREALITY_HOST", () => {
  const previous = process.env.CREALITY_HOST;
  delete process.env.CREALITY_HOST;
  try {
    assert.throws(() => printerHost(), /CREALITY_HOST is required/);
    assert.throws(() => createRpcHandler(), /CREALITY_HOST is required/);
  } finally {
    process.env.CREALITY_HOST = previous;
  }
});

test("validateHost rejects host:port, empty, and whitespace hosts", () => {
  for (const host of ["host:9999", "", "a b"]) {
    assert.throws(
      () => collectStatus({ host, wsPort: 1, settleMs: 1 }),
      /must be a hostname or IPv4 address without a port/,
    );
  }
});

test("mergeState merges shallow and nested diffs without dropping prior fields", () => {
  const state = sampleState({ printProgress: 10 });
  mergeState(state, { printProgress: 11, err: { key: 7, value: "heater" }, layer: 6 });
  assert.equal(state.printProgress, 11);
  assert.equal(state.layer, 6);
  assert.deepEqual(state.err, { errcode: 0, key: 7, value: "heater" });
  assert.equal(state.nozzleTemp, "210.000000");

  mergeState(state, { printProgress: 12, err: { errcode: 3 } });
  assert.deepEqual(state.err, { errcode: 3, key: 7, value: "heater" });

  mergeState(state, { printFileName: "/new.gcode" });
  assert.equal(state.printFileName, "/new.gcode");
});

test("mergeState ignores unsafe keys and bounds nesting depth", () => {
  const poisoned = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"safe":{"prototype":{"polluted":true},"value":1}}',
  );
  const state = {};
  mergeState(state, poisoned);
  assert.equal({}.polluted, undefined);
  assert.equal(state.safe.value, 1);
  assert.equal(state.safe.prototype, undefined);

  let deep = { marker: true };
  for (let index = 0; index < 50; index += 1) deep = { next: deep };
  const target = {};
  mergeState(target, { deep });
  let node = target.deep;
  let depth = 0;
  while (node && typeof node === "object" && node.next) {
    node = node.next;
    depth += 1;
  }
  assert.ok(depth <= 9);
  assert.equal({}.polluted, undefined);
});

test("collectStatus merges the initial frame and diffs, and sends nothing", async () => {
  const server = await createFakeWsServer((connection) => {
    connection.sendText(sampleState());
    let deep = { leaf: true };
    for (let index = 0; index < 50; index += 1) deep = { next: deep };
    connection.sendText({ nested: deep });
    connection.sendText({ huge: "x".repeat(70_000) });
    setTimeout(() => {
      connection.sendText({ printProgress: 22, nozzleTemp: "215.500000", layer: 12 });
    }, 10);
    setTimeout(() => {
      connection.sendText({ printProgress: 25, err: { key: 0 } });
    }, 20);
  });

  try {
    const state = await collectStatus({
      host: "127.0.0.1",
      wsPort: server.port,
      settleMs: 80,
      timeoutMs: 1000,
    });

    assert.equal(state.printProgress, 25);
    assert.equal(Number(state.nozzleTemp), 215.5);
    assert.equal(state.layer, 12);
    assert.equal(Number(state.bedTemp0), 50);
    assert.equal(state.TotalLayer, 374);
    assert.equal(state.printLeftTime, 2104);
    assert.equal(state.printFileName, "/usr/data/printer_data/gcodes/part.gcode");
    assert.deepEqual(state.err, { errcode: 0, key: 0, value: "" });
    assert.equal("huge" in state, false);
    assert.equal(server.messages.length, 0);
    assert.equal(server.connections, 1);
  } finally {
    await server.close();
  }
});

test("formatStatus produces a stable snapshot with numeric temperatures and state flags", () => {
  const snapshot = formatStatus(sampleState(), "192.0.2.10");
  assert.deepEqual(snapshot, {
    host: "192.0.2.10",
    hostname: "K1-XXXX",
    model: "K1",
    state: 1,
    stateLabel: "printing",
    idle: false,
    active: true,
    nozzleTempC: 210,
    nozzleTargetC: 215,
    bedTempC: 50,
    bedTargetC: 55,
    progressPct: 10,
    layer: 5,
    totalLayers: 374,
    timeLeftSec: 2104,
    elapsedSec: 100,
    filename: "/usr/data/printer_data/gcodes/part.gcode",
    error: { errcode: 0, key: 0, value: "" },
    deviceState: 1,
    webrtcSupport: null,
  });

  assert.equal(isIdle(idleState()), true);
  assert.equal(formatStatus(idleState()).stateLabel, "idle");
  assert.equal(isIdle(idleState({ err: { errcode: 2, key: 1, value: "fault" } })), false);
  assert.equal(isIdle(idleState({ err: undefined })), false);
  assert.equal(isIdle({ state: 0 }), false);
  assert.equal(isIdle({ state: 0, err: { errcode: 0 } }), false);
  assert.equal(isIdle(idleState({ deviceState: 1 })), false);
  assert.equal(isIdle(idleState({ deviceState: -1 })), false);
  assert.equal(isIdle({ state: false, err: { errcode: false }, deviceState: false }), false);
  assert.equal(isIdle({ state: " ", err: { errcode: " " }, deviceState: " " }), false);
  assert.equal(isIdle({ state: "0", err: { errcode: 0 }, deviceState: 0 }), false);
  assert.equal(formatStatus(sampleState({ state: 5 })).stateLabel, "paused");
  assert.equal(formatStatus(sampleState({ state: 2 })).active, false);
  assert.equal(formatStatus(sampleState({ state: 99 })).stateLabel, "unknown");
});

test("formatStatus strips control characters and bounds printer strings", () => {
  const long = "A".repeat(500);
  const snapshot = formatStatus(
    sampleState({
      hostname: "K1\u0000-XXXX",
      model: long,
      printFileName: `/x/${long}.gcode`,
      err: { errcode: 0, key: long, value: `bad\n${long}` },
    }),
    "192.0.2.10",
  );
  assert.equal(snapshot.hostname, "K1-XXXX");
  assert.equal(snapshot.model.length, 256);
  assert.ok(snapshot.model.endsWith("..."));
  assert.equal(snapshot.filename.length, 256);
  assert.equal(snapshot.error.key.length, 256);
  assert.equal(snapshot.error.value.length, 256);
  assert.equal(snapshot.error.value.includes("\n"), false);
});

test("initialize and tools/list return the MCP schemas", async () => {
  const handler = createRpcHandler({ host: "127.0.0.1", wsPort: 1, httpPort: 1 });

  const init = await handleRpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
    handler,
  );
  assert.equal(init.jsonrpc, "2.0");
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "creality-mcp");
  assert.ok(init.result.capabilities.tools);

  const bogusInit = await handleRpc(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "initialize",
      params: { protocolVersion: "x".repeat(500), capabilities: {} },
    },
    handler,
  );
  assert.equal(bogusInit.result.protocolVersion, "2025-06-18");

  const initialized = await handleRpc(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    handler,
  );
  assert.equal(initialized, undefined);

  const list = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, handler);
  const byName = new Map(list.result.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(
    [...byName.keys()],
    [
      "creality_status",
      "creality_upload",
      "creality_start",
      "creality_pause",
      "creality_stop",
      "creality_snapshot",
      "creality_stream_start",
      "creality_stream_stop",
      "creality_resume",
      "creality_record_start",
      "creality_record_stop",
      "creality_files",
      "creality_history",
      "creality_objects",
      "creality_exclude_object",
      "creality_bed_mesh",
      "creality_printer_params",
      "creality_download",
      "creality_timelapse_list",
      "creality_timelapse_download",
      "creality_light",
      "creality_speed",
      "creality_fans",
      "creality_temp",
      "creality_power_recovery",
      "creality_clear_error",
      "creality_clear_bed_mesh",
      "creality_delete_history",
      "creality_delete_file",
      "creality_rename_file",
      "creality_z_offset",
      "creality_home",
      "creality_jog",
      "creality_restart_firmware",
      "creality_restart_klipper",
      "creality_gcode",
    ],
  );
  assert.equal(byName.get("creality_status").annotations.readOnlyHint, true);
  assert.equal(byName.get("creality_snapshot").annotations.readOnlyHint, true);
  assert.equal(byName.get("creality_timelapse_list").annotations.readOnlyHint, true);
  assert.equal(byName.get("creality_timelapse_download").annotations.readOnlyHint, false);
  assert.deepEqual(byName.get("creality_status").inputSchema.properties, {});
  assert.deepEqual(byName.get("creality_upload").inputSchema.required, ["path"]);
  assert.equal(byName.get("creality_upload").inputSchema.properties.path.type, "string");
  assert.deepEqual(byName.get("creality_start").inputSchema.required, ["filename"]);
  assert.equal(byName.get("creality_start").inputSchema.properties.filename.type, "string");
  for (const name of ["creality_pause", "creality_stop"]) {
    assert.equal(byName.get(name).inputSchema.type, "object");
  }

  const unknown = await handleRpc(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope", arguments: {} } },
    handler,
  );
  assert.equal(unknown.error.code, -32602);
});

test("creality_status returns a merged snapshot through the tool handler and sends no frames", async () => {
  const server = await createFakeWsServer((connection) => {
    connection.sendText(sampleState());
    setTimeout(() => connection.sendText({ printProgress: 44, layer: 150 }), 10);
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 60,
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "creality_status", arguments: {} },
      },
      handler,
    );
    assert.equal(response.result.isError, undefined);
    const snapshot = JSON.parse(response.result.content[0].text);
    assert.equal(snapshot.state, 1);
    assert.equal(snapshot.stateLabel, "printing");
    assert.equal(snapshot.progressPct, 44);
    assert.equal(snapshot.layer, 150);
    assert.equal(snapshot.totalLayers, 374);
    assert.equal(snapshot.timeLeftSec, 2104);
    assert.equal(snapshot.nozzleTempC, 210);
    assert.equal(snapshot.bedTempC, 50);
    assert.equal(server.messages.length, 0);
    assert.equal(server.connections, 1);
  } finally {
    await server.close();
  }
});

test("a notification-shaped tools/call does not execute a tool", async () => {
  const server = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ state: 1 }));
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 30,
    commandSettleMs: 10,
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "creality_stop", arguments: {} },
      },
      handler,
    );
    assert.equal(response, undefined);
    assert.equal(server.connections, 0);
    assert.equal(server.messages.length, 0);
  } finally {
    await server.close();
  }
});

test("creality_start refuses when the printer is busy and sends no WebSocket message", async () => {
  const server = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ state: 1, deviceState: 1 }));
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 30,
    commandSettleMs: 10,
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "creality_start", arguments: { filename: "part.gcode" } },
      },
      handler,
    );
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /not idle/);
    assert.equal(server.messages.length, 0);
    assert.equal(server.connections, 1);
  } finally {
    await server.close();
  }
});

test("creality_start refuses an incomplete idle status and sends no WebSocket message", async () => {
  const server = await createFakeWsServer((connection) => {
    connection.sendText({ state: 0 });
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 30,
    commandSettleMs: 10,
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "creality_start", arguments: { filename: "part.gcode" } },
      },
      handler,
    );
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /not idle/);
    assert.equal(server.messages.length, 0);
    assert.equal(server.connections, 1);
  } finally {
    await server.close();
  }
});

test("creality_start refuses boolean or whitespace idle values and sends no WebSocket message", async () => {
  const invalidStatuses = [
    { state: false, err: { errcode: false }, deviceState: false },
    { state: " ", err: { errcode: " " }, deviceState: " " },
    { state: "0", err: { errcode: 0 }, deviceState: 0 },
  ];
  for (const status of invalidStatuses) {
    const server = await createFakeWsServer((connection) => {
      connection.sendText(status);
    });
    const handler = createRpcHandler({
      host: "127.0.0.1",
      wsPort: server.port,
      settleMs: 30,
      commandSettleMs: 10,
    });
    try {
      const response = await handleRpc(
        {
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "creality_start", arguments: { filename: "part.gcode" } },
        },
        handler,
      );
      assert.equal(response.result.isError, true);
      assert.match(response.result.content[0].text, /not idle/);
      assert.equal(server.messages.length, 0);
      assert.equal(server.connections, 1);
    } finally {
      await server.close();
    }
  }
});

test("creality_start sends the verified print-start frame only after an idle status check", async () => {
  const server = await createFakeWsServer((connection) => {
    connection.sendText(idleState());
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 30,
    commandSettleMs: 10,
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "creality_start", arguments: { filename: "part.gcode" } },
      },
      handler,
    );
    assert.equal(response.result.isError, undefined);
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.sent, true);
    assert.equal(payload.acknowledged, false);
    assert.equal(payload.remotePath, "/usr/data/printer_data/gcodes/part.gcode");
    assert.equal(server.connections, 2);
    assert.equal(server.messages.length, 1);
    assert.deepEqual(JSON.parse(server.messages[0]), {
      method: "set",
      params: { opGcodeFile: "printprt:/usr/data/printer_data/gcodes/part.gcode" },
    });
  } finally {
    await server.close();
  }
});

test("creality_pause and creality_stop gate on state and send the verified frames", async () => {
  const printing = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ state: 1 }));
  });
  try {
    const pause = await pausePrint({
      host: "127.0.0.1",
      wsPort: printing.port,
      settleMs: 30,
      commandSettleMs: 10,
    });
    assert.equal(pause.sent, true);
    assert.equal(printing.messages.length, 1);
    assert.deepEqual(JSON.parse(printing.messages[0]), {
      method: "set",
      params: { pause: 1 },
    });

    const stop = await stopPrint({
      host: "127.0.0.1",
      wsPort: printing.port,
      settleMs: 30,
      commandSettleMs: 10,
    });
    assert.equal(stop.sent, true);
    assert.equal(printing.messages.length, 2);
    assert.deepEqual(JSON.parse(printing.messages[1]), {
      method: "set",
      params: { stop: 1 },
    });
  } finally {
    await printing.close();
  }

  const idle = await createFakeWsServer((connection) => {
    connection.sendText(idleState());
  });
  try {
    await assert.rejects(
      () => pausePrint({ host: "127.0.0.1", wsPort: idle.port, settleMs: 30, commandSettleMs: 10 }),
      /not printing/,
    );
    await assert.rejects(
      () => stopPrint({ host: "127.0.0.1", wsPort: idle.port, settleMs: 30, commandSettleMs: 10 }),
      /no active print/,
    );
    assert.equal(idle.messages.length, 0);
  } finally {
    await idle.close();
  }

  const paused = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ state: 5 }));
  });
  try {
    await assert.rejects(
      () =>
        pausePrint({ host: "127.0.0.1", wsPort: paused.port, settleMs: 30, commandSettleMs: 10 }),
      /not printing/,
    );
    assert.equal(paused.messages.length, 0);
  } finally {
    await paused.close();
  }
});

test("filename validation refuses traversal and non-gcode names before connecting", async () => {
  for (const bad of [
    "../part.gcode",
    "/part.gcode",
    "sub/../../part.gcode",
    "part.txt",
    "a:b.gcode",
    "",
  ]) {
    await assert.rejects(() =>
      startPrint({ filename: bad, host: "127.0.0.1", wsPort: 1, settleMs: 1 }),
    );
  }
});

test("creality_upload posts multipart file-only data to /upload/<basename>", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-mcp-test-"));
  const filePath = path.join(scratch, "part one.gcode");
  await writeFile(filePath, "G28\n");
  const httpServer = await createFakeHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ code: 200 }));
  });

  try {
    const result = await uploadGcode({
      localPath: filePath,
      host: "127.0.0.1",
      httpPort: httpServer.port,
    });
    assert.equal(result.uploaded, true);
    assert.equal(result.filename, "part one.gcode");
    assert.equal(result.bytes, 4);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.responseCode, 200);
    assert.equal("response" in result, false);
    assert.equal(httpServer.requests.length, 1);
    const [request] = httpServer.requests;
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/upload/part%20one.gcode");
    const body = request.body.toString("utf8");
    assert.match(body, /name="file"/);
    assert.match(body, /filename="part one\.gcode"/);
    assert.match(body, /G28/);
    assert.doesNotMatch(body, /name="path"/);
  } finally {
    await httpServer.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("creality_upload rejects unaccepted printer responses and invalid local paths", async () => {
  await assert.rejects(
    () => uploadGcode({ localPath: "relative.gcode", host: "127.0.0.1", httpPort: 1 }),
    /absolute/,
  );

  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-mcp-test-"));
  const textPath = path.join(scratch, "part.txt");
  const gcodePath = path.join(scratch, "part.gcode");
  await writeFile(textPath, "G28\n");
  await writeFile(gcodePath, "G28\n");
  try {
    await assert.rejects(
      () => uploadGcode({ localPath: textPath, host: "127.0.0.1", httpPort: 1 }),
      /\.gcode/,
    );

    const responses = [
      { body: "", contentType: "text/plain", expected: /not accepted/ },
      { body: "not-json", contentType: "text/plain", expected: /not accepted/ },
      {
        body: JSON.stringify({ ok: true }),
        contentType: "application/json",
        expected: /not accepted/,
      },
      {
        body: JSON.stringify({ code: 500 }),
        contentType: "application/json",
        expected: /not accepted/,
      },
      {
        body: JSON.stringify({ code: 200, junk: "x".repeat(20_000) }),
        contentType: "application/json",
        expected: /exceeded/,
      },
    ];
    for (const reply of responses) {
      const server = await createFakeHttpServer((_request, response) => {
        response.writeHead(200, { "content-type": reply.contentType });
        response.end(reply.body);
      });
      try {
        await assert.rejects(
          () =>
            uploadGcode({
              localPath: gcodePath,
              host: "127.0.0.1",
              httpPort: server.port,
            }),
          reply.expected,
        );
      } finally {
        await server.close();
      }
    }

    const failing = await createFakeHttpServer((_request, response) => {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("error");
    });
    try {
      await assert.rejects(
        () =>
          uploadGcode({
            localPath: gcodePath,
            host: "127.0.0.1",
            httpPort: failing.port,
          }),
        /HTTP 500/,
      );
    } finally {
      await failing.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("creality_upload refuses symlinks and oversize files before HTTP", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-mcp-test-"));
  const targetPath = path.join(scratch, "secret.txt");
  const linkPath = path.join(scratch, "link.gcode");
  const bigPath = path.join(scratch, "big.gcode");
  await writeFile(targetPath, "secret\n");
  await symlink(targetPath, linkPath);
  await writeFile(bigPath, "G28\n");
  await truncate(bigPath, MAX_UPLOAD_BYTES + 1);
  const server = await createFakeHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ code: 200 }));
  });

  try {
    await assert.rejects(
      () =>
        uploadGcode({
          localPath: linkPath,
          host: "127.0.0.1",
          httpPort: server.port,
        }),
      /symbolic link/,
    );
    await assert.rejects(
      () =>
        uploadGcode({
          localPath: bigPath,
          host: "127.0.0.1",
          httpPort: server.port,
        }),
      /larger than/,
    );
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

function fakeJpeg() {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.alloc(150, 0x61),
    Buffer.from([0xff, 0xd9]),
  ]);
}

test("creality_snapshot uses the MJPEG endpoint when webrtcSupport is not 1", async () => {
  const jpeg = fakeJpeg();
  const wsServer = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ webrtcSupport: 0 }));
  });
  const httpServer = await createFakeHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "image/jpeg" });
    response.end(jpeg);
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: wsServer.port,
    mjpegPort: httpServer.port,
    settleMs: 30,
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "creality_snapshot", arguments: {} },
      },
      handler,
    );
    assert.equal(response.result.isError, undefined);
    assert.equal(response.result.content[0].type, "image");
    assert.equal(response.result.content[0].mimeType, "image/jpeg");
    assert.equal(response.result.content[0].data, jpeg.toString("base64"));
    const meta = JSON.parse(response.result.content[1].text);
    assert.equal(meta.source, "mjpeg");
    assert.equal(meta.webrtcSupport, 0);
    assert.equal(httpServer.requests.length, 1);
    assert.equal(httpServer.requests[0].url, "/?action=snapshot");
  } finally {
    await wsServer.close();
    await httpServer.close();
  }
});

test("creality_snapshot uses WebRTC capture when webrtcSupport is 1", async () => {
  const jpeg = fakeJpeg();
  const wsServer = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ webrtcSupport: 1 }));
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: wsServer.port,
    settleMs: 30,
    captureWebrtcImpl: async ({ host, signalingPort }) => {
      assert.equal(host, "127.0.0.1");
      assert.equal(signalingPort, 8000);
      return Buffer.alloc(2048, 0x61);
    },
    decodeJpegImpl: async (h264) => {
      assert.ok(h264.length > 1000);
      return jpeg;
    },
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "creality_snapshot", arguments: {} },
      },
      handler,
    );
    assert.equal(response.result.isError, undefined);
    assert.equal(response.result.content[0].type, "image");
    assert.equal(response.result.content[0].data, jpeg.toString("base64"));
    const meta = JSON.parse(response.result.content[1].text);
    assert.equal(meta.source, "webrtc");
    assert.equal(meta.webrtcSupport, 1);
  } finally {
    await wsServer.close();
  }
});

test("h264ToJpeg decodes a generated sample with ffmpeg when available", async (t) => {
  const generated = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=64x64:rate=1",
      "-frames:v",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-f",
      "h264",
      "pipe:1",
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  if (generated.error || generated.status !== 0 || !generated.stdout?.length) {
    t.skip("ffmpeg with libx264 not available");
    return;
  }
  const jpeg = await h264ToJpeg(generated.stdout);
  assert.equal(jpeg[0], 0xff);
  assert.equal(jpeg[1], 0xd8);
  assert.equal(jpeg[jpeg.length - 2], 0xff);
  assert.equal(jpeg[jpeg.length - 1], 0xd9);
});

test("creality_snapshot reports an error when both camera paths fail", async () => {
  const wsServer = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ webrtcSupport: 0 }));
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: wsServer.port,
    mjpegPort: 1,
    settleMs: 30,
    captureWebrtcImpl: async () => {
      throw new Error("signaling down");
    },
  });

  try {
    const response = await handleRpc(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "creality_snapshot", arguments: {} },
      },
      handler,
    );
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /Camera snapshot failed/);
    assert.match(response.result.content[0].text, /signaling down/);
  } finally {
    await wsServer.close();
  }
});

test("captureWebrtcH264 bounds the signaling answer size", async () => {
  class FakePeer {
    constructor() {
      this.iceGatheringState = "complete";
      this.localDescription = { sdp: "fake-offer" };
    }
    addTransceiver() {}
    async createOffer() {
      return {};
    }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  const weriftImpl = {
    RTCPeerConnection: FakePeer,
    useH264: () => ({}),
    useVP8: () => ({}),
    dePacketizeRtpPackets: () => ({ data: Buffer.alloc(0) }),
  };
  await assert.rejects(
    () =>
      captureWebrtcH264({
        host: "127.0.0.1",
        weriftImpl,
        fetchImpl: async () => new Response("A".repeat(200_000)),
      }),
    /exceeded 65536 bytes/,
  );
});

test("captureWebrtcH264 stops accepting RTP packets past the byte cap", async () => {
  class FloodingPeer {
    constructor() {
      this.iceGatheringState = "complete";
      this.localDescription = { sdp: "fake-offer" };
    }
    addTransceiver() {}
    async createOffer() {
      return {};
    }
    async setLocalDescription() {}
    async setRemoteDescription() {
      let emit;
      const track = {
        onReceiveRtp: {
          subscribe(cb) {
            emit = cb;
          },
        },
      };
      this.ontrack({ track });
      const rtp = {
        header: { timestamp: 1, marker: false, payloadType: 96 },
        payload: Buffer.alloc(1024),
      };
      for (let i = 0; i < 100; i += 1) emit(rtp);
    }
    close() {}
  }
  const answer = Buffer.from(
    JSON.stringify({ type: "answer", sdp: "a=rtpmap:96 H264/90000\r\n" }),
  ).toString("base64");
  await assert.rejects(
    () =>
      captureWebrtcH264({
        host: "127.0.0.1",
        maxBytes: 4096,
        recordMs: 10,
        weriftImpl: {
          RTCPeerConnection: FloodingPeer,
          useH264: () => ({}),
          useVP8: () => ({}),
          dePacketizeRtpPackets: () => ({ data: Buffer.alloc(0) }),
        },
        fetchImpl: async () => new Response(answer),
      }),
    /exceeded 4096 bytes/,
  );
});

function readFifoBytes(fifoPath, ms) {
  return new Promise((resolve) => {
    const chunks = [];
    const reader = createReadStream(fifoPath);
    const finish = () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => {
      reader.destroy();
      finish();
    }, ms);
    reader.on("data", (chunk) => chunks.push(chunk));
    reader.on("end", finish);
    reader.on("error", finish);
  });
}

test("creality_stream_start/stop writes Annex-B samples to the FIFO", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-stream-test-"));
  const fifoPath = path.join(scratch, "panel.fifo");
  const handler = createRpcHandler({
    host: "127.0.0.1",
    fifoPath,
    connectWebrtcImpl: async ({ onSample, maxBytes, maxPackets }) => {
      assert.equal(maxBytes, Number.POSITIVE_INFINITY);
      assert.equal(maxPackets, Number.POSITIVE_INFINITY);
      queueMicrotask(() => {
        onSample(Buffer.from("sample-1;"));
        onSample(Buffer.from("sample-2;"));
      });
      return {
        stop: async () => {},
        stats: () => ({ packets: 0, frames: 2, overflow: false }),
      };
    },
  });
  const call = (id, name) =>
    handleRpc(
      { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } },
      handler,
    );

  try {
    const started = await call(30, "creality_stream_start");
    assert.equal(started.result.isError, undefined);
    const startPayload = JSON.parse(started.result.content[0].text);
    assert.equal(startPayload.streaming, true);
    assert.equal(startPayload.path, fifoPath);
    assert.equal(startPayload.panelCommand, `/media --live ${fifoPath}`);
    assert.equal((await stat(fifoPath)).mode & 0o777, 0o600);

    const again = await call(31, "creality_stream_start");
    assert.equal(again.result.isError, true);
    assert.match(again.result.content[0].text, /already running/);

    const snapshot = await call(32, "creality_snapshot");
    assert.equal(snapshot.result.isError, true);
    assert.match(snapshot.result.content[0].text, /stream is active/);

    const reading = readFifoBytes(fifoPath, 2500);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const stopped = await call(33, "creality_stream_stop");
    assert.equal(stopped.result.isError, undefined);
    assert.equal(JSON.parse(stopped.result.content[0].text).streaming, false);
    const bytes = await reading;
    assert.ok(bytes.includes("sample-1;"));
    assert.ok(bytes.includes("sample-2;"));

    const stoppedAgain = await call(34, "creality_stream_stop");
    assert.equal(stoppedAgain.result.isError, true);
    assert.match(stoppedAgain.result.content[0].text, /No camera stream is running/);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("connectWebrtcVideo streaming mode has no lifetime byte cap", async () => {
  let emitPackets;
  class FramePeer {
    constructor() {
      this.iceGatheringState = "complete";
      this.localDescription = { sdp: "fake-offer" };
    }
    addTransceiver() {}
    async createOffer() {
      return {};
    }
    async setLocalDescription() {}
    async setRemoteDescription() {
      const track = {
        onReceiveRtp: {
          subscribe(cb) {
            emitPackets = cb;
          },
        },
      };
      this.ontrack({ track });
      for (let frame = 0; frame < 20; frame += 1) {
        emitPackets({
          header: { timestamp: frame + 1, marker: true, payloadType: 96 },
          payload: Buffer.alloc(1024),
        });
      }
    }
    close() {}
  }
  const answer = Buffer.from(
    JSON.stringify({ type: "answer", sdp: "a=rtpmap:96 H264/90000\r\n" }),
  ).toString("base64");
  const run = async (maxBytes) => {
    const samples = [];
    const connection = await connectWebrtcVideo({
      host: "127.0.0.1",
      maxBytes,
      maxPackets: Number.POSITIVE_INFINITY,
      weriftImpl: {
        RTCPeerConnection: FramePeer,
        useH264: () => ({}),
        useVP8: () => ({}),
        dePacketizeRtpPackets: (_codec, packets) => ({ data: packets[0].payload }),
      },
      fetchImpl: async () => new Response(answer),
      onSample: (data) => samples.push(data),
    });
    const stats = connection.stats();
    await connection.stop();
    return { samples, stats };
  };

  const capped = await run(4096);
  assert.equal(capped.stats.overflow, true);
  assert.ok(capped.samples.length < 20);

  const streamed = await run(Number.POSITIVE_INFINITY);
  assert.equal(streamed.samples.length, 20);
  assert.equal(streamed.stats.frames, 20);
  assert.equal(streamed.stats.overflow, false);
});

test("connectWebrtcVideo stops on a per-frame packet overflow", async () => {
  let emitPackets;
  class FloodFramePeer {
    constructor() {
      this.iceGatheringState = "complete";
      this.localDescription = { sdp: "fake-offer" };
    }
    addTransceiver() {}
    async createOffer() {
      return {};
    }
    async setLocalDescription() {}
    async setRemoteDescription() {
      const track = {
        onReceiveRtp: {
          subscribe(cb) {
            emitPackets = cb;
          },
        },
      };
      this.ontrack({ track });
      const rtp = {
        header: { timestamp: 7, marker: false, payloadType: 96 },
        payload: Buffer.alloc(16),
      };
      for (let i = 0; i < 4100; i += 1) emitPackets(rtp);
    }
    close() {}
  }
  const answer = Buffer.from(
    JSON.stringify({ type: "answer", sdp: "a=rtpmap:96 H264/90000\r\n" }),
  ).toString("base64");
  const samples = [];
  const connection = await connectWebrtcVideo({
    host: "127.0.0.1",
    maxBytes: Number.POSITIVE_INFINITY,
    maxPackets: Number.POSITIVE_INFINITY,
    weriftImpl: {
      RTCPeerConnection: FloodFramePeer,
      useH264: () => ({}),
      useVP8: () => ({}),
      dePacketizeRtpPackets: (_codec, packets) => ({ data: packets[0].payload }),
    },
    fetchImpl: async () => new Response(answer),
    onSample: (data) => samples.push(data),
  });
  assert.equal(connection.stats().overflow, true);
  assert.equal(samples.length, 0);
  await connection.stop();
});

test("creality_stream_stop completes when no reader ever opened the FIFO", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-stream-test-"));
  const fifoPath = path.join(scratch, "panel.fifo");
  const handler = createRpcHandler({
    host: "127.0.0.1",
    fifoPath,
    connectWebrtcImpl: async () => ({
      stop: async () => {},
      stats: () => ({ packets: 0, frames: 0, overflow: false }),
    }),
  });
  const call = (id, name) =>
    handleRpc(
      { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } },
      handler,
    );

  try {
    const started = await call(40, "creality_stream_start");
    assert.equal(started.result.isError, undefined);
    const stopped = await Promise.race([
      call(41, "creality_stream_stop"),
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error("stop timed out without a reader")), 2000),
      ),
    ]);
    assert.equal(stopped.result.isError, undefined);
    assert.equal(JSON.parse(stopped.result.content[0].text).streaming, false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("FifoWriter bounds queued bytes when the reader stalls", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-fifo-test-"));
  const fifoPath = path.join(scratch, "stall.fifo");
  spawnSync("mkfifo", [fifoPath]);
  const writer = new FifoWriter(fifoPath, 4096);
  writer.openFifo();
  const reader = createReadStream(fifoPath);
  reader.pause();

  try {
    const deadline = Date.now() + 3000;
    while (!writer.stats().fifoOpen && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(writer.stats().fifoOpen, true);
    for (let i = 0; i < 100; i += 1) writer.write(Buffer.alloc(1024));
    const stats = writer.stats();
    assert.ok(stats.writtenBytes <= 4096, `writtenBytes=${stats.writtenBytes}`);
    assert.ok(stats.droppedSamples > 0);
  } finally {
    reader.destroy();
    await writer.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

function scriptedWsServer(frames, delayMs = 30) {
  return createFakeWsServer((connection) => {
    frames.forEach((frame, index) => {
      setTimeout(() => connection.sendText(frame), delayMs * (index + 1));
    });
  });
}

async function callToolForTest(handler, id, name, arguments_ = {}) {
  return handleRpc(
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: arguments_ } },
    handler,
  );
}

test("creality_files parses the merged file list", async () => {
  const server = await scriptedWsServer([
    {
      retGcodeFileInfo2: [
        {
          name: "b.gcode",
          path: "/usr/data/printer_data/gcodes/b.gcode",
          file_size: 200,
          timeCost: 61,
          material: "PETG",
          nozzleTemp: 24000,
          bedTemp: 7000,
        },
        {
          name: "a.gcode",
          path: "/usr/data/printer_data/gcodes/a.gcode",
          file_size: 100,
          timeCost: 30,
          material: "PLA",
          nozzleTemp: 22000,
          bedTemp: 5000,
        },
      ],
    },
  ]);
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 200,
  });
  try {
    const response = await callToolForTest(handler, 50, "creality_files");
    assert.equal(response.result.isError, undefined);
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.count, 2);
    assert.equal(payload.files[0].name, "a.gcode");
    assert.equal(payload.files[0].nozzleTempC, 220);
    assert.equal(payload.files[1].bedTempC, 70);
    assert.equal(payload.files[1].material, "PETG");
  } finally {
    await server.close();
  }
});

test("creality_history maps history entries", async () => {
  const server = await scriptedWsServer([
    {
      totalJob: 50,
      historyList: [
        {
          id: 5,
          filename: "/usr/data/printer_data/gcodes/y.gcode",
          dateTime: "2026-12-28 10:00:00",
          usagetime: 100,
          usagematerial: 42.5,
          printfinish: 1,
          size: 999,
        },
      ],
    },
  ]);
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 200,
  });
  try {
    const response = await callToolForTest(handler, 51, "creality_history");
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.totalJobs, 50);
    assert.deepEqual(payload.history[0], {
      id: 5,
      filename: "y.gcode",
      dateTime: "2026-12-28 10:00:00",
      durationSec: 100,
      materialUsed: 42.5,
      finished: true,
      sizeBytes: 999,
    });
  } finally {
    await server.close();
  }
});

test("creality_timelapse_list requests and maps elapseVideoList entries", async () => {
  const entries = Array.from({ length: 51 }, (_, index) => ({
    gcodename: `part-${index}.gcode`,
    videoname: `${1700000000 + index}.mp4`,
    size: 12345678 + index,
    starttime: 1700000000 + index,
    duration: 455 + index,
  }));
  entries[0] = {
    name: "/usr/data/printer_data/gcodes/part-1.gcode",
    videoname: "1700000000.mp4",
    size: 12345678,
    starttime: 1700000000,
    duration: 455,
  };
  const server = await scriptedWsServer([{ elapseVideoList: entries }]);
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 200,
  });
  try {
    const response = await callToolForTest(handler, 56, "creality_timelapse_list");
    assert.equal(response.result.isError, undefined);
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.count, 50);
    assert.equal(payload.videos.length, 50);
    assert.deepEqual(payload.videos[0], {
      gcodeFile: "part-1.gcode",
      videoName: "1700000000.mp4",
      bytes: 12345678,
      startTime: 1700000000,
      durationSec: 455,
    });
    assert.deepEqual(JSON.parse(server.messages[0]), {
      method: "get",
      params: { reqElapseVideoList: 1 },
    });
    assert.equal(server.messages.length, 1);
  } finally {
    await server.close();
  }
});

test("creality_timelapse_list reports a missing list and times out without a reply", async () => {
  const statusOnly = await scriptedWsServer([sampleState()]);
  const silent = await createFakeWsServer(() => {});
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: statusOnly.port,
    settleMs: 30,
  });
  try {
    const missing = await callToolForTest(handler, 57, "creality_timelapse_list");
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /Printer returned no timelapse video list/);

    await assert.rejects(
      () =>
        listTimelapseVideos({
          host: "127.0.0.1",
          wsPort: silent.port,
          settleMs: 50,
          timeoutMs: 50,
        }),
      /Timed out waiting for response/,
    );
  } finally {
    await statusOnly.close();
    await silent.close();
  }
});

test("creality_objects parses stringified object lists", async () => {
  const server = await scriptedWsServer([
    {
      current_object: "OBJ_1",
      excluded_objects: "[]",
      objects: '[{"id":7,"name":"A"}]',
    },
  ]);
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 200,
  });
  try {
    const response = await callToolForTest(handler, 52, "creality_objects");
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.currentObject, "OBJ_1");
    assert.deepEqual(payload.objects, [{ id: 7, name: "A" }]);
    assert.deepEqual(payload.excludedObjects, []);
  } finally {
    await server.close();
  }
});

test("creality_bed_mesh parses points with junk Z strings", async () => {
  const server = await scriptedWsServer([
    {
      probedMatrix: {
        num: 2,
        val: [
          { x: "5.000000", y: "5.000000", z: "0.918271" },
          { x: "57.500000", y: "5.000000", z: "*# \t0.800000" },
        ],
      },
    },
  ]);
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 200,
  });
  try {
    const response = await callToolForTest(handler, 53, "creality_bed_mesh");
    const payload = JSON.parse(response.result.content[0].text);
    assert.deepEqual(payload.points, [
      { x: 5, y: 5, z: 0.918271 },
      { x: 57.5, y: 5, z: 0.8 },
    ]);
  } finally {
    await server.close();
  }
});

test("creality_printer_params returns motion parameters", async () => {
  const server = await scriptedWsServer([
    { velocityLimits: 800, curZOffset: "0.05", curPosition: "X:1 Y:2 Z:3" },
  ]);
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 200,
  });
  try {
    const response = await callToolForTest(handler, 54, "creality_printer_params");
    const payload = JSON.parse(response.result.content[0].text);
    assert.equal(payload.params.velocityLimits, 800);
    assert.equal(payload.params.curZOffset, "0.05");
  } finally {
    await server.close();
  }
});

test("creality_snapshot falls back to the printer PNG still", async () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(200, 0x62),
  ]);
  const wsServer = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ webrtcSupport: 0 }));
  });
  const httpServer = await createFakeHttpServer((request, response) => {
    if (request.url.includes("current_print_image")) {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(png);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: wsServer.port,
    httpPort: httpServer.port,
    mjpegPort: httpServer.port,
    settleMs: 30,
    captureWebrtcImpl: async () => {
      throw new Error("signaling down");
    },
  });

  try {
    const response = await callToolForTest(handler, 55, "creality_snapshot");
    assert.equal(response.result.isError, undefined);
    assert.equal(response.result.content[0].mimeType, "image/png");
    assert.equal(response.result.content[0].data, png.toString("base64"));
    const meta = JSON.parse(response.result.content[1].text);
    assert.equal(meta.source, "png");
  } finally {
    await wsServer.close();
    await httpServer.close();
  }
});

test("control tools send verified frames and respect gates", async () => {
  const printing = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ state: 1, deviceState: 1 }));
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: printing.port,
    settleMs: 30,
    commandSettleMs: 10,
  });
  const parsed = () => printing.messages.map((m) => JSON.parse(m));

  try {
    const speed = await callToolForTest(handler, 60, "creality_speed", { percent: 150 });
    assert.equal(speed.result.isError, undefined);
    assert.deepEqual(parsed().at(-1), { method: "set", params: { setFeedratePct: 150 } });

    const exclude = await callToolForTest(handler, 61, "creality_exclude_object", {
      objectId: 7,
    });
    assert.equal(exclude.result.isError, undefined);
    assert.deepEqual(parsed().at(-1), { method: "set", params: { excludeObjects: [7] } });

    const resume = await callToolForTest(handler, 62, "creality_resume");
    assert.equal(resume.result.isError, true);
    assert.match(resume.result.content[0].text, /not paused/);

    const home = await callToolForTest(handler, 63, "creality_home", { axes: "xyz" });
    assert.equal(home.result.isError, true);
    assert.match(home.result.content[0].text, /while a print is active/);

    const light = await callToolForTest(handler, 64, "creality_light", { on: true });
    assert.equal(light.result.isError, undefined);
    assert.deepEqual(parsed().at(-1), { method: "set", params: { lightSw: 1 } });

    const fans = await callToolForTest(handler, 65, "creality_fans", {
      model: true,
      auxiliary: false,
    });
    assert.equal(fans.result.isError, undefined);
    assert.deepEqual(parsed().at(-2), { method: "set", params: { fan: 1 } });
    assert.deepEqual(parsed().at(-1), { method: "set", params: { fanAuxiliary: 0 } });

    const temp = await callToolForTest(handler, 66, "creality_temp", {
      nozzleC: 210,
      bedC: 60,
    });
    assert.equal(temp.result.isError, undefined);
    assert.deepEqual(parsed().at(-2), { method: "set", params: { nozzleTempControl: 210 } });
    assert.deepEqual(parsed().at(-1), {
      method: "set",
      params: { bedTempControl: { num: 0, val: 60 } },
    });

    const badTemp = await callToolForTest(handler, 67, "creality_temp", { nozzleC: 999 });
    assert.equal(badTemp.result.isError, true);

    const gcode = await callToolForTest(handler, 68, "creality_gcode", { command: "M105" });
    assert.equal(gcode.result.isError, undefined);
    assert.deepEqual(parsed().at(-1), { method: "set", params: { gcodeCmd: "M105" } });

    const badGcode = await callToolForTest(handler, 69, "creality_gcode", {
      command: "M105\nM112",
    });
    assert.equal(badGcode.result.isError, true);

    const countBefore = printing.messages.length;
    const badFans = await callToolForTest(handler, 83, "creality_fans", {
      model: true,
      caseFan: "on",
    });
    assert.equal(badFans.result.isError, true);
    const badTempRange = await callToolForTest(handler, 84, "creality_temp", {
      nozzleC: 210,
      bedC: 200,
    });
    assert.equal(badTempRange.result.isError, true);
    assert.equal(printing.messages.length, countBefore);

    const recovery = await callToolForTest(handler, 70, "creality_power_recovery", {
      enabled: false,
    });
    assert.equal(recovery.result.isError, undefined);
    assert.deepEqual(parsed().at(-1), { method: "set", params: { repoPlrStatus: 0 } });

    const clearErr = await callToolForTest(handler, 71, "creality_clear_error");
    assert.equal(clearErr.result.isError, undefined);
    assert.deepEqual(parsed().at(-1), { method: "set", params: { cleanErr: 1 } });

    const delCurrent = await callToolForTest(handler, 72, "creality_delete_file", {
      filename: "part.gcode",
    });
    assert.equal(delCurrent.result.isError, true);
    assert.match(delCurrent.result.content[0].text, /being printed/);

    const delOther = await callToolForTest(handler, 73, "creality_delete_file", {
      filename: "other.gcode",
    });
    assert.equal(delOther.result.isError, undefined);
    assert.deepEqual(parsed().at(-1), {
      method: "set",
      params: { opGcodeFile: "deleteprt:/usr/data/printer_data/gcodes/other.gcode" },
    });
  } finally {
    await printing.close();
  }

  const paused = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ state: 5, deviceState: 1 }));
  });
  const pausedHandler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: paused.port,
    settleMs: 30,
    commandSettleMs: 10,
  });
  try {
    const resume = await callToolForTest(pausedHandler, 74, "creality_resume");
    assert.equal(resume.result.isError, undefined);
    assert.deepEqual(JSON.parse(paused.messages.at(-1)), {
      method: "set",
      params: { pause: 0 },
    });
  } finally {
    await paused.close();
  }

  const idle = await createFakeWsServer((connection) => {
    connection.sendText(idleState());
  });
  const idleHandler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: idle.port,
    settleMs: 30,
    commandSettleMs: 10,
  });
  const idleParsed = () => idle.messages.map((m) => JSON.parse(m));
  try {
    const jog = await callToolForTest(idleHandler, 75, "creality_jog", {
      axis: "X",
      millimeters: 10,
    });
    assert.equal(jog.result.isError, undefined);
    assert.deepEqual(idleParsed().at(-1), {
      method: "set",
      params: { setPosition: "X+10 F3000" },
    });

    const jogZ = await callToolForTest(idleHandler, 76, "creality_jog", {
      axis: "Z",
      millimeters: -5,
    });
    assert.equal(jogZ.result.isError, undefined);
    assert.deepEqual(idleParsed().at(-1), {
      method: "set",
      params: { setPosition: "Z-5 F600" },
    });

    const zoff = await callToolForTest(idleHandler, 77, "creality_z_offset", {
      deltaMillimeters: 0.005,
      save: true,
    });
    assert.equal(zoff.result.isError, undefined);
    assert.deepEqual(idleParsed().at(-2), {
      method: "set",
      params: { setZOffset: "+0.005" },
    });
    assert.deepEqual(idleParsed().at(-1), { method: "set", params: { savePara: 1 } });

    const home = await callToolForTest(idleHandler, 78, "creality_home", { axes: "xy" });
    assert.equal(home.result.isError, undefined);
    assert.deepEqual(idleParsed().at(-1), { method: "set", params: { autohome: "X Y" } });

    const rename = await callToolForTest(idleHandler, 79, "creality_rename_file", {
      filename: "old.gcode",
      newFilename: "new.gcode",
    });
    assert.equal(rename.result.isError, undefined);
    assert.deepEqual(idleParsed().at(-1), {
      method: "set",
      params: {
        opGcodeFile:
          "renameprt:/usr/data/printer_data/gcodes/old.gcode:/usr/data/printer_data/gcodes/new.gcode",
      },
    });

    const mesh = await callToolForTest(idleHandler, 80, "creality_clear_bed_mesh");
    assert.equal(mesh.result.isError, undefined);
    assert.deepEqual(idleParsed().at(-1), { method: "set", params: { rmProbedMatrix: 1 } });

    const restart = await callToolForTest(idleHandler, 81, "creality_restart_klipper");
    assert.equal(restart.result.isError, undefined);
    assert.deepEqual(idleParsed().at(-2), { method: "set", params: { restartKlipper: 1 } });
    assert.deepEqual(idleParsed().at(-1), { method: "set", params: { restartFirmware: 1 } });

    const badHistory = await callToolForTest(idleHandler, 82, "creality_delete_history", {
      ids: ["x"],
    });
    assert.equal(badHistory.result.isError, true);

    const tinyJog = await callToolForTest(idleHandler, 83, "creality_jog", {
      axis: "X",
      millimeters: 1e-7,
    });
    assert.equal(tinyJog.result.isError, true);
    assert.match(tinyJog.result.content[0].text, /absolute value between/);

    const tinyZOffset = await callToolForTest(idleHandler, 84, "creality_z_offset", {
      deltaMillimeters: 1e-7,
    });
    assert.equal(tinyZOffset.result.isError, true);
    assert.match(tinyZOffset.result.content[0].text, /absolute value between/);
  } finally {
    await idle.close();
  }
});

test("creality_record_start/stop records an mp4 through ffmpeg", async (t) => {
  const generated = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=64x64:rate=5",
      "-frames:v",
      "10",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-f",
      "h264",
      "pipe:1",
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  if (generated.error || generated.status !== 0 || !generated.stdout?.length) {
    t.skip("ffmpeg with libx264 not available");
    return;
  }
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-record-test-"));
  const handler = createRpcHandler({
    host: "127.0.0.1",
    recordDir: scratch,
    connectWebrtcImpl: async ({ onSample }) => {
      queueMicrotask(() => onSample(generated.stdout));
      return { stop: async () => {}, stats: () => ({}) };
    },
  });

  try {
    const started = await callToolForTest(handler, 90, "creality_record_start");
    assert.equal(started.result.isError, undefined);
    const startPayload = JSON.parse(started.result.content[0].text);
    assert.equal(startPayload.recording, true);

    const snapshot = await callToolForTest(handler, 91, "creality_snapshot");
    assert.equal(snapshot.result.isError, true);
    assert.match(snapshot.result.content[0].text, /recording is active/);

    const stopped = await callToolForTest(handler, 92, "creality_record_stop");
    assert.equal(stopped.result.isError, undefined);
    const stopPayload = JSON.parse(stopped.result.content[0].text);
    assert.equal(stopPayload.recording, false);
    assert.ok(stopPayload.bytes > 0);
    const fileBytes = await readFile(stopPayload.path);
    assert.equal(fileBytes.subarray(4, 8).toString("ascii"), "ftyp");

    const started2 = await callToolForTest(handler, 93, "creality_record_start");
    assert.equal(started2.result.isError, undefined);
    const stopped2 = await callToolForTest(handler, 94, "creality_record_stop");
    const stop2 = JSON.parse(stopped2.result.content[0].text);
    assert.notEqual(stop2.path, stopPayload.path);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("gated controls refuse missing or unrecognized printer state", async () => {
  for (const frame of [{}, { state: "1" }]) {
    const server = await scriptedWsServer([frame]);
    const handler = createRpcHandler({
      host: "127.0.0.1",
      wsPort: server.port,
      settleMs: 200,
      commandSettleMs: 10,
    });
    try {
      const response = await callToolForTest(handler, 95, "creality_home", { axes: "xyz" });
      assert.equal(response.result.isError, true);
      assert.match(response.result.content[0].text, /missing or unrecognized/);
      assert.equal(server.messages.length, 0);
    } finally {
      await server.close();
    }
  }
});

test("delete and rename refuse while printing without a readable active filename", async () => {
  const server = await createFakeWsServer((connection) => {
    connection.sendText(sampleState({ state: 1, deviceState: 1, printFileName: undefined }));
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    wsPort: server.port,
    settleMs: 30,
    commandSettleMs: 10,
  });
  try {
    const del = await callToolForTest(handler, 96, "creality_delete_file", {
      filename: "other.gcode",
    });
    assert.equal(del.result.isError, true);
    assert.match(del.result.content[0].text, /without a readable active filename/);
    const rename = await callToolForTest(handler, 97, "creality_rename_file", {
      filename: "other.gcode",
      newFilename: "renamed.gcode",
    });
    assert.equal(rename.result.isError, true);
    assert.equal(server.messages.length, 0);
  } finally {
    await server.close();
  }
});

test("creality_download writes only inside the download directory", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-download-test-"));
  const downloadDir = path.join(scratch, "dl");
  const httpServer = await createFakeHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("G28\nM104 S220\n");
  });
  const handler = createRpcHandler({
    host: "127.0.0.1",
    httpPort: httpServer.port,
    downloadDir,
  });
  const insidePath = path.join(downloadDir, "a.gcode");

  try {
    const ok = await callToolForTest(handler, 98, "creality_download", {
      filename: "a.gcode",
      destinationPath: insidePath,
    });
    assert.equal(ok.result.isError, undefined);
    const payload = JSON.parse(ok.result.content[0].text);
    assert.equal(payload.bytes, 14);
    assert.equal(await readFile(insidePath, "utf8"), "G28\nM104 S220\n");
    assert.equal((await stat(insidePath)).mode & 0o777, 0o600);

    const outside = await callToolForTest(handler, 99, "creality_download", {
      filename: "a.gcode",
      destinationPath: path.join(scratch, "escape.gcode"),
    });
    assert.equal(outside.result.isError, true);
    assert.match(outside.result.content[0].text, /directly inside/);

    const again = await callToolForTest(handler, 100, "creality_download", {
      filename: "a.gcode",
      destinationPath: insidePath,
    });
    assert.equal(again.result.isError, true);
    assert.match(again.result.content[0].text, /already exists/);
  } finally {
    await httpServer.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("creality_timelapse_download streams validated videos and refuses overwrite", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-timelapse-test-"));
  const body = Buffer.from(`fake-mp4-${"x".repeat(32)}`);
  const httpServer = await createFakeHttpServer((request, response) => {
    if (request.url === "/downloads/video/1700000000.mp4") {
      response.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": String(body.length),
      });
      response.end(body);
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  const handler = createRpcHandler({ host: "127.0.0.1", httpPort: httpServer.port });
  const dest = path.join(scratch, "1700000000.mp4");

  try {
    const ok = await callToolForTest(handler, 101, "creality_timelapse_download", {
      videoName: "1700000000.mp4",
      destinationPath: dest,
    });
    assert.equal(ok.result.isError, undefined);
    const payload = JSON.parse(ok.result.content[0].text);
    assert.equal(payload.downloaded, true);
    assert.equal(payload.videoName, "1700000000.mp4");
    assert.equal(payload.destinationPath, dest);
    assert.equal(payload.bytes, body.length);
    assert.deepEqual(await readFile(dest), body);
    assert.equal((await stat(dest)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(scratch), ["1700000000.mp4"]);
    assert.equal(httpServer.requests.length, 1);
    assert.equal(httpServer.requests[0].method, "GET");
    assert.equal(httpServer.requests[0].url, "/downloads/video/1700000000.mp4");
    assert.equal(httpServer.requests[0].headers.range, undefined);
    assert.equal(httpServer.requests[0].headers["accept-encoding"], "identity");

    for (const videoName of [
      "../1700000000.mp4",
      "1700000000.mov",
      "12/1700000000.mp4",
      "/1700000000.mp4",
    ]) {
      const bad = await callToolForTest(handler, 102, "creality_timelapse_download", {
        videoName,
        destinationPath: path.join(scratch, "bad.mp4"),
      });
      assert.equal(bad.result.isError, true);
      assert.match(bad.result.content[0].text, /videoName must be a printer timelapse filename/);
    }
    assert.equal(httpServer.requests.length, 1);

    const again = await callToolForTest(handler, 103, "creality_timelapse_download", {
      videoName: "1700000000.mp4",
      destinationPath: dest,
    });
    assert.equal(again.result.isError, true);
    assert.match(again.result.content[0].text, /already exists/);
    assert.equal(httpServer.requests.length, 1);

    const missingDir = await callToolForTest(handler, 104, "creality_timelapse_download", {
      videoName: "1700000000.mp4",
      destinationPath: path.join(scratch, "nope", "x.mp4"),
    });
    assert.equal(missingDir.result.isError, true);
    assert.match(missingDir.result.content[0].text, /Destination directory does not exist/);
    assert.equal(httpServer.requests.length, 1);
  } finally {
    await httpServer.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadTimelapseVideo enforces the size cap and cleans up", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-timelapse-test-"));
  const big = Buffer.alloc(64, 0x61);
  const chunkedServer = await createFakeHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "video/mp4" });
    response.end(big);
  });
  const declaredServer = await createFakeHttpServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "video/mp4",
      "content-length": String(big.length),
    });
    response.end(big);
  });
  const dest = path.join(scratch, "cap.mp4");

  try {
    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          httpPort: chunkedServer.port,
          maxBytes: 32,
        }),
      /exceeded 32 bytes/,
    );
    assert.deepEqual(await readdir(scratch), []);

    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          httpPort: declaredServer.port,
          maxBytes: 32,
        }),
      /exceeds 32 bytes \(Content-Length 64\)/,
    );
    assert.deepEqual(await readdir(scratch), []);
  } finally {
    await chunkedServer.close();
    await declaredServer.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadTimelapseVideo removes the temp file on truncation and Content-Length mismatch", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-timelapse-test-"));
  const httpServer = await createFakeHttpServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "video/mp4",
      "content-length": "100",
    });
    response.write(Buffer.alloc(10, 0x61));
    setTimeout(() => response.destroy(), 10);
  });
  const dest = path.join(scratch, "truncated.mp4");

  try {
    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          httpPort: httpServer.port,
        }),
      (error) => error?.name === "TypeError" && error?.cause?.code === "UND_ERR_SOCKET",
    );
    assert.deepEqual(await readdir(scratch), []);
    await assert.rejects(stat(dest));

    const shortBody = Buffer.alloc(10, 0x62);
    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          fetchImpl: async () =>
            new Response(shortBody, {
              status: 200,
              headers: {
                "content-type": "video/mp4",
                "content-length": "100",
              },
            }),
        }),
      /truncated: expected 100 bytes, got 10/,
    );
    assert.deepEqual(await readdir(scratch), []);
    await assert.rejects(stat(dest));
  } finally {
    await httpServer.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadTimelapseVideo refuses a destination created after the pre-check", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-timelapse-test-"));
  const dest = path.join(scratch, "race.mp4");

  try {
    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          fetchImpl: async () => {
            await writeFile(dest, "existing");
            return new Response(Buffer.alloc(8), {
              status: 200,
              headers: {
                "content-type": "video/mp4",
                "content-length": "8",
              },
            });
          },
        }),
      /already exists/,
    );
    assert.equal(await readFile(dest, "utf8"), "existing");
    assert.deepEqual(await readdir(scratch), ["race.mp4"]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadTimelapseVideo validates Content-Length and handles its absence", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-timelapse-test-"));
  const dest = path.join(scratch, "length.mp4");
  const body = Buffer.from("fake-mp4-data");

  try {
    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          fetchImpl: async () =>
            new Response(body, {
              status: 200,
              headers: { "content-type": "video/mp4", "content-length": "abc" },
            }),
        }),
      /Invalid Content-Length header/,
    );
    assert.deepEqual(await readdir(scratch), []);

    const ok = await downloadTimelapseVideo({
      videoName: "1700000000.mp4",
      destinationPath: dest,
      host: "127.0.0.1",
      fetchImpl: async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "video/mp4" },
        }),
    });
    assert.equal(ok.bytes, body.length);
    assert.deepEqual(await readFile(dest), body);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadTimelapseVideo reports a leftover temp file after publication", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-timelapse-test-"));
  const dest = path.join(scratch, "published.mp4");
  const body = Buffer.from("published-video");

  try {
    const result = await downloadTimelapseVideo({
      videoName: "1700000000.mp4",
      destinationPath: dest,
      host: "127.0.0.1",
      fetchImpl: async () =>
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "content-length": String(body.length),
          },
        }),
      rmImpl: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    assert.equal(result.downloaded, true);
    assert.equal(result.bytes, body.length);
    assert.match(result.tempFileRemaining, /\.creality-timelapse-[0-9a-f]+\.part$/);
    assert.deepEqual(await readFile(dest), body);
    assert.deepEqual(await readFile(result.tempFileRemaining), body);
    assert.equal((await readdir(scratch)).length, 2);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadTimelapseVideo rejects partial statuses and hard-link failures cleanly", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-timelapse-test-"));
  const dest = path.join(scratch, "status.mp4");

  try {
    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          fetchImpl: async () =>
            new Response(Buffer.from("part"), {
              status: 206,
              headers: {
                "content-type": "video/mp4",
                "content-length": "4",
              },
            }),
        }),
      /Timelapse download failed: HTTP 206/,
    );
    assert.deepEqual(await readdir(scratch), []);

    await assert.rejects(
      () =>
        downloadTimelapseVideo({
          videoName: "1700000000.mp4",
          destinationPath: dest,
          host: "127.0.0.1",
          fetchImpl: async () =>
            new Response(Buffer.from("video"), {
              status: 200,
              headers: {
                "content-type": "video/mp4",
                "content-length": "5",
              },
            }),
          linkImpl: async () => {
            throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
          },
        }),
      /hard link failed with ENOTSUP/,
    );
    assert.deepEqual(await readdir(scratch), []);
    await assert.rejects(stat(dest));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadGcode rejects promptly when the writer fails under backpressure", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-download-test-"));
  const downloadDir = path.join(scratch, "dl");
  class FakeWriter extends EventEmitter {
    constructor() {
      super();
      this.writableLength = 1024 * 1024;
      queueMicrotask(() => this.emit("open"));
    }
    write() {
      return false;
    }
    once(event, callback) {
      if (event === "drain") {
        setTimeout(() => {
          this.emit(
            "error",
            Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
          );
        }, 10);
      }
      return super.once(event, callback);
    }
    destroy() {}
    end(callback) {
      callback?.();
    }
  }

  let cancelCalls = 0;
  try {
    await assert.rejects(
      () =>
        downloadGcode({
          filename: "a.gcode",
          destinationPath: path.join(downloadDir, "a.gcode"),
          host: "127.0.0.1",
          downloadDir,
          fetchImpl: async () => ({
            ok: true,
            body: {
              getReader: () => ({
                read: async () => ({ done: false, value: Buffer.alloc(1024) }),
                cancel: async () => {
                  cancelCalls += 1;
                },
                releaseLock: () => {},
              }),
            },
          }),
          createWriteStreamImpl: () => new FakeWriter(),
        }),
      /no space left on device/,
    );
    assert.ok(cancelCalls >= 1);
    await assert.rejects(stat(path.join(downloadDir, "a.gcode")));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("downloadGcode cancels the reader and removes the partial file on overflow", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "creality-download-test-"));
  const downloadDir = path.join(scratch, "dl");
  const dest = path.join(downloadDir, "a.gcode");
  let cancelCalls = 0;

  try {
    await assert.rejects(
      () =>
        downloadGcode({
          filename: "a.gcode",
          destinationPath: dest,
          host: "127.0.0.1",
          downloadDir,
          maxBytes: 4096,
          fetchImpl: async () => ({
            ok: true,
            body: {
              getReader: () => ({
                read: async () => ({ done: false, value: Buffer.alloc(1024) }),
                cancel: async () => {
                  cancelCalls += 1;
                },
                releaseLock: () => {},
              }),
            },
          }),
        }),
      /exceeded 4096 bytes/,
    );
    assert.ok(cancelCalls >= 1);
    await assert.rejects(stat(dest));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("the stdio server exits non-zero without CREALITY_HOST", async () => {
  const env = { ...process.env };
  delete env.CREALITY_HOST;
  const child = spawn(process.execPath, [SCRIPT_PATH], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`stdio server timed out. stderr: ${stderr}`));
    }, 5000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  assert.notEqual(exitCode, 0);
  assert.equal(stdout, "");
  assert.match(stderr, /CREALITY_HOST is required/);
});

test("the stdio server handles newline-delimited JSON-RPC without noise on stdout", async () => {
  const child = spawn(process.execPath, [SCRIPT_PATH], {
    env: { ...process.env, CREALITY_HOST: "127.0.0.1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const requests = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  child.stdin.end(`${requests.map((request) => JSON.stringify(request)).join("\n")}\n`);

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`stdio server timed out. stderr: ${stderr}`));
    }, 5000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  assert.equal(exitCode, 0, stderr);
  assert.equal(stderr, "");
  const lines = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.serverInfo.name, "creality-mcp");
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.tools.length, 36);
});
