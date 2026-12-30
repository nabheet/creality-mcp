#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, constants as fsConstants, realpathSync } from "node:fs";
import { chmod, link, lstat, mkdir, open, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const WS_PORT = 9999;
const HTTP_PORT = 80;
const GCODES_DIR = "/usr/data/printer_data/gcodes";
const STATUS_SETTLE_MS = 1100;
const COMMAND_SETTLE_MS = 250;
const REQUEST_TIMEOUT_MS = 5000;
const UPLOAD_TIMEOUT_MS = 120000;
const TIMELAPSE_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_STATUS_FRAME_CHARS = 64 * 1024;
const MAX_STATE_DEPTH = 8;
const MAX_TEXT_FIELD_CHARS = 256;
const MAX_HTTP_RESPONSE_BYTES = 16 * 1024;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
export const MAX_TIMELAPSE_BYTES = 1024 * 1024 * 1024;
export const MAX_CAMERA_H264_BYTES = 16 * 1024 * 1024;
export const MAX_RTP_PACKETS = 50_000;
export const MAX_SIGNALING_ANSWER_BYTES = 64 * 1024;
export const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const CAMERA_SIGNALING_PORT = 8000;
const MJPEG_PORT = 8080;
export const CAMERA_FIFO_PATH = "/tmp/camera-panel.fifo";
export const MAX_STREAM_PREROLL_BYTES = 16 * 1024 * 1024;
const CAMERA_RECORD_MS = 6000;
const CAMERA_TIMEOUT_MS = 15000;
const SERVER_NAME = "creality-mcp";
const SERVER_VERSION = "0.4.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const STATE_LABELS = new Map([
  [0, "idle"],
  [1, "printing"],
  [2, "complete"],
  [3, "failed"],
  [4, "stopped"],
  [5, "paused"],
  [6, "pausing"],
  [7, "busy"],
  [8, "printing"],
]);
const PRINTING_STATES = new Set([1, 8]);
const ACTIVE_STATES = new Set([1, 5, 6, 7, 8]);
const UNSAFE_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function printerHost() {
  const value = process.env.CREALITY_HOST?.trim();
  if (!value) {
    throw new Error("CREALITY_HOST is required: set it to the printer hostname or IPv4 address");
  }
  return value;
}

function validateHost(host) {
  if (typeof host !== "string" || !host || !/^[A-Za-z0-9.-]+$/.test(host)) {
    throw new Error("CREALITY_HOST must be a hostname or IPv4 address without a port");
  }
  return host;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHeartbeat(message) {
  return message.ModeCode === "heart_beat" || message.ModeCode === "heartbeat";
}

export function mergeState(target, patch, depth = 0) {
  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE_MERGE_KEYS.has(key)) continue;
    if (isPlainObject(value)) {
      if (depth >= MAX_STATE_DEPTH) continue;
      const current = isPlainObject(target[key]) ? target[key] : {};
      target[key] = mergeState(current, value, depth + 1);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function toNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function toExactNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function cleanText(value, maxLength = MAX_TEXT_FIELD_CHARS) {
  if (typeof value !== "string") return null;
  let cleaned = "";
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      cleaned += character;
    }
  }
  if (!cleaned) return null;
  if (cleaned.length > maxLength) return `${cleaned.slice(0, maxLength - 3)}...`;
  return cleaned;
}

function cleanScalar(value) {
  if (typeof value === "string") return cleanText(value);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

export function isIdle(state) {
  if (!isPlainObject(state) || !isPlainObject(state.err)) return false;
  return (
    toExactNumber(state.state) === 0 &&
    toExactNumber(state.err.errcode) === 0 &&
    toExactNumber(state.deviceState) === 0
  );
}

export function isPrinting(state) {
  return PRINTING_STATES.has(toExactNumber(state?.state));
}

export function isActive(state) {
  return ACTIVE_STATES.has(toExactNumber(state?.state));
}

export function formatStatus(state, host = printerHost()) {
  const code = toExactNumber(state.state);
  const err = isPlainObject(state.err) ? state.err : null;
  return {
    host,
    hostname: cleanText(state.hostname),
    model: cleanText(state.model),
    state: code,
    stateLabel: STATE_LABELS.get(code) ?? "unknown",
    idle: isIdle(state),
    active: isActive(state),
    nozzleTempC: toNumber(state.nozzleTemp),
    nozzleTargetC: toNumber(state.targetNozzleTemp ?? state.nozzleTemp2),
    bedTempC: toNumber(state.bedTemp0 ?? state.bedTemp),
    bedTargetC: toNumber(state.targetBedTemp0 ?? state.bedTemp2),
    progressPct: toNumber(state.printProgress),
    layer: toNumber(state.layer),
    totalLayers: toNumber(state.TotalLayer),
    timeLeftSec: toNumber(state.printLeftTime),
    elapsedSec: toNumber(state.printJobTime),
    filename: cleanText(state.printFileName),
    error: err
      ? {
          errcode: toExactNumber(err.errcode),
          key: cleanScalar(err.key),
          value: err.value === "" ? "" : cleanText(err.value),
        }
      : null,
    deviceState: toExactNumber(state.deviceState),
    webrtcSupport: toExactNumber(state.webrtcSupport),
  };
}

export function collectStatus({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = STATUS_SETTLE_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  validateHost(host);
  if (typeof WebSocketImpl !== "function") {
    throw new Error("This Node.js runtime has no global WebSocket");
  }
  const url = `ws://${host}:${wsPort}`;

  return new Promise((resolve, reject) => {
    const state = {};
    let websocket;
    let frames = 0;
    let finished = false;
    let overallTimer;
    let settleTimer;

    const cleanup = () => {
      clearTimeout(overallTimer);
      clearTimeout(settleTimer);
      if (websocket) {
        try {
          websocket.close();
        } catch {
          // Already closed or still connecting.
        }
      }
    };

    const succeed = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(state);
    };

    const fail = (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(error);
    };

    try {
      websocket = new WebSocketImpl(url);
    } catch (error) {
      fail(new Error(`Cannot connect to ${url}: ${error.message}`));
      return;
    }

    websocket.addEventListener("message", (event) => {
      if (finished || typeof event.data !== "string") return;
      if (event.data.length > MAX_STATUS_FRAME_CHARS) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isPlainObject(message) || isHeartbeat(message)) return;
      try {
        mergeState(state, message);
      } catch {
        return;
      }
      frames += 1;
      if (frames === 1) {
        if (settleMs <= 0) {
          succeed();
        } else {
          settleTimer = setTimeout(succeed, settleMs);
        }
      }
    });

    websocket.addEventListener("error", () => {
      if (frames === 0) fail(new Error(`WebSocket error connecting to ${url}`));
    });

    websocket.addEventListener("close", () => {
      if (!finished && frames === 0) {
        fail(new Error(`WebSocket closed before sending status from ${url}`));
      }
    });

    overallTimer = setTimeout(() => {
      if (frames === 0) {
        fail(new Error(`Timed out waiting for status from ${url}`));
      } else {
        succeed();
      }
    }, timeoutMs);
  });
}

export function sendCommand({
  host = printerHost(),
  wsPort = WS_PORT,
  payload,
  settleMs = COMMAND_SETTLE_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
  WebSocketImpl = globalThis.WebSocket,
}) {
  validateHost(host);
  if (typeof WebSocketImpl !== "function") {
    throw new Error("This Node.js runtime has no global WebSocket");
  }
  const url = `ws://${host}:${wsPort}`;
  const text = JSON.stringify(payload);

  return new Promise((resolve, reject) => {
    let websocket;
    let sent = false;
    let finished = false;
    let openTimer;
    let settleTimer;

    const cleanup = () => {
      clearTimeout(openTimer);
      clearTimeout(settleTimer);
      if (websocket) {
        try {
          websocket.close();
        } catch {
          // Already closed or still connecting.
        }
      }
    };

    const succeed = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve({ sent: true, frame: payload });
    };

    const fail = (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(error);
    };

    try {
      websocket = new WebSocketImpl(url);
    } catch (error) {
      fail(new Error(`Cannot connect to ${url}: ${error.message}`));
      return;
    }

    websocket.addEventListener("open", () => {
      clearTimeout(openTimer);
      try {
        websocket.send(text);
      } catch (error) {
        fail(new Error(`Failed to send command to ${url}: ${error.message}`));
        return;
      }
      sent = true;
      settleTimer = setTimeout(succeed, settleMs);
    });

    websocket.addEventListener("error", () => {
      if (!sent) fail(new Error(`WebSocket error connecting to ${url}`));
    });

    websocket.addEventListener("close", () => {
      if (sent) succeed();
      else if (!finished) fail(new Error(`WebSocket closed before command was sent to ${url}`));
    });

    openTimer = setTimeout(() => {
      if (!sent) fail(new Error(`Timed out connecting to ${url}`));
    }, timeoutMs);
  });
}

function hasControlCharacter(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateGcodeFilename(filename) {
  if (typeof filename !== "string" || !filename) {
    throw new Error("filename must be a non-empty string");
  }
  if (hasControlCharacter(filename)) {
    throw new Error("filename contains control characters");
  }
  if (filename.includes(":")) {
    throw new Error("filename must not contain ':'");
  }
  if (filename.startsWith("/") || filename.includes("\\")) {
    throw new Error("filename must be relative to the printer's gcode directory");
  }
  const parts = filename.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("filename contains an empty or traversal path segment");
  }
  if (!/\.gcode$/i.test(filename)) {
    throw new Error("filename must end with .gcode");
  }
  return filename;
}

function validateTimelapseVideoName(videoName) {
  if (typeof videoName !== "string" || !/^[0-9]+\.mp4$/.test(videoName)) {
    throw new Error("videoName must be a printer timelapse filename like 1700000000.mp4");
  }
  return videoName;
}

function fileTooLarge(localPath) {
  return new Error(`Refusing to upload file larger than ${MAX_UPLOAD_BYTES} bytes: ${localPath}`);
}

async function readLimitedResponseText(response, maxBytes) {
  if (!response.body) return { text: "", tooLarge: false };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The response is already being discarded.
        }
        return { text: "", tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString("utf8"), tooLarge: false };
}

export async function uploadGcode({
  localPath,
  host = printerHost(),
  httpPort = HTTP_PORT,
  fetchImpl = globalThis.fetch,
} = {}) {
  validateHost(host);
  if (typeof fetchImpl !== "function") {
    throw new Error("This Node.js runtime has no global fetch");
  }
  if (typeof localPath !== "string" || !path.isAbsolute(localPath)) {
    throw new Error("path must be an absolute local path");
  }
  const name = path.basename(localPath);
  validateGcodeFilename(name);

  const linkStat = await lstat(localPath);
  if (linkStat.isSymbolicLink()) {
    throw new Error(`Refusing to follow a symbolic link: ${localPath}`);
  }
  if (!linkStat.isFile()) throw new Error(`Not a regular file: ${localPath}`);
  if (linkStat.size === 0) throw new Error(`Refusing to upload empty file: ${localPath}`);
  if (linkStat.size > MAX_UPLOAD_BYTES) throw fileTooLarge(localPath);

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(localPath, flags);
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw new Error(`Refusing to follow a symbolic link: ${localPath}`);
    }
    throw error;
  }
  let bytes;
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) throw new Error(`Not a regular file: ${localPath}`);
    if (fileStat.size === 0) throw new Error(`Refusing to upload empty file: ${localPath}`);
    if (fileStat.size > MAX_UPLOAD_BYTES) throw fileTooLarge(localPath);
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.length === 0) throw new Error(`Refusing to upload empty file: ${localPath}`);
  if (bytes.length > MAX_UPLOAD_BYTES) throw fileTooLarge(localPath);

  const form = new FormData();
  form.append("file", new Blob([bytes]), name);
  const url = `http://${host}:${httpPort}/upload/${encodeURIComponent(name)}`;
  const response = await fetchImpl(url, {
    method: "POST",
    body: form,
    redirect: "error",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    if (response.body) {
      try {
        await response.body.cancel();
      } catch {
        // The failed response is already being discarded.
      }
    }
    throw new Error(`Upload failed: HTTP ${response.status} from ${url}`);
  }

  const { text: responseText, tooLarge } = await readLimitedResponseText(
    response,
    MAX_HTTP_RESPONSE_BYTES,
  );
  if (tooLarge) {
    throw new Error(`Upload response exceeded ${MAX_HTTP_RESPONSE_BYTES} bytes`);
  }
  let responseBody = null;
  try {
    responseBody = responseText ? JSON.parse(responseText) : null;
  } catch {
    responseBody = null;
  }
  if (!isPlainObject(responseBody) || Number(responseBody.code) !== 200) {
    const detail = isPlainObject(responseBody)
      ? `code ${String(responseBody.code)}`
      : "response was not JSON with a code field";
    throw new Error(`Upload not accepted by printer: ${detail}`);
  }

  return {
    uploaded: true,
    filename: name,
    bytes: bytes.length,
    url,
    httpStatus: response.status,
    responseCode: Number(responseBody.code),
  };
}

function errorWithCode(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

export async function startPrint({
  filename,
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = STATUS_SETTLE_MS,
  commandSettleMs = COMMAND_SETTLE_MS,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const safeName = validateGcodeFilename(filename);
  const state = await collectStatus({ host, wsPort, settleMs, WebSocketImpl });
  const status = formatStatus(state, host);
  if (!status.idle) {
    throw errorWithCode(
      `Refusing to start: printer is not idle (state ${status.state}, ${status.stateLabel}).`,
      "NOT_IDLE",
      { status },
    );
  }

  const remotePath = `${GCODES_DIR}/${safeName}`;
  const payload = {
    method: "set",
    params: { opGcodeFile: `printprt:${remotePath}` },
  };
  await sendCommand({
    host,
    wsPort,
    payload,
    settleMs: commandSettleMs,
    WebSocketImpl,
  });

  return {
    sent: true,
    acknowledged: false,
    filename: safeName,
    remotePath,
    statusBefore: status,
    note: "The printer protocol has no command acknowledgement. Check creality_status to confirm the print started.",
  };
}

export async function pausePrint({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = STATUS_SETTLE_MS,
  commandSettleMs = COMMAND_SETTLE_MS,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const state = await collectStatus({ host, wsPort, settleMs, WebSocketImpl });
  const status = formatStatus(state, host);
  if (!isPrinting(state)) {
    throw errorWithCode(
      `Refusing to pause: printer is not printing (state ${status.state}, ${status.stateLabel}).`,
      "NOT_PRINTING",
      { status },
    );
  }

  const payload = { method: "set", params: { pause: 1 } };
  await sendCommand({
    host,
    wsPort,
    payload,
    settleMs: commandSettleMs,
    WebSocketImpl,
  });
  return {
    sent: true,
    acknowledged: false,
    command: "pause",
    statusBefore: status,
    note: "The printer protocol has no command acknowledgement. Check creality_status to confirm the printer paused.",
  };
}

export async function stopPrint({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = STATUS_SETTLE_MS,
  commandSettleMs = COMMAND_SETTLE_MS,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const state = await collectStatus({ host, wsPort, settleMs, WebSocketImpl });
  const status = formatStatus(state, host);
  if (!isActive(state)) {
    throw errorWithCode(
      `Refusing to stop: no active print (state ${status.state}, ${status.stateLabel}).`,
      "NOT_ACTIVE",
      { status },
    );
  }

  const payload = { method: "set", params: { stop: 1 } };
  await sendCommand({
    host,
    wsPort,
    payload,
    settleMs: commandSettleMs,
    WebSocketImpl,
  });
  return {
    sent: true,
    acknowledged: false,
    command: "stop",
    statusBefore: status,
    note: "The printer protocol has no command acknowledgement. Check creality_status to confirm the printer stopped.",
  };
}

function isJpeg(buffer) {
  return (
    buffer.length > 100 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[buffer.length - 2] === 0xff &&
    buffer[buffer.length - 1] === 0xd9
  );
}

async function readLimitedBytes(response, maxBytes) {
  if (!response.body) return { bytes: Buffer.alloc(0), tooLarge: false };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The snapshot body is already being discarded.
        }
        return { bytes: Buffer.alloc(0), tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return { bytes: Buffer.concat(chunks), tooLarge: false };
}

export async function connectWebrtcVideo({
  host = printerHost(),
  signalingPort = CAMERA_SIGNALING_PORT,
  maxBytes = MAX_CAMERA_H264_BYTES,
  maxPackets = MAX_RTP_PACKETS,
  maxFramePackets = 4096,
  maxFrameBytes = 4 * 1024 * 1024,
  fetchImpl = globalThis.fetch,
  weriftImpl,
  onSample,
} = {}) {
  validateHost(host);
  if (typeof fetchImpl !== "function") {
    throw new Error("This Node.js runtime has no global fetch");
  }
  const werift = weriftImpl ?? (await import("werift"));
  const peer = new werift.RTCPeerConnection({
    iceServers: [],
    codecs: {
      video: [werift.useH264({ direction: "recvonly" }), werift.useVP8({ direction: "recvonly" })],
    },
  });

  let totalBytes = 0;
  let ingressBytes = 0;
  let ingressPackets = 0;
  let frames = 0;
  let overflow = false;
  let stopped = false;
  let framePackets = [];
  let frameBytes = 0;
  let fragment;
  let lastTimestamp = null;

  const flushFrame = () => {
    if (framePackets.length === 0) return;
    const result = werift.dePacketizeRtpPackets("MPEG4/ISO/AVC", framePackets, fragment);
    fragment = result.frameFragmentBuffer;
    totalBytes += result.data.length;
    if (totalBytes > maxBytes) overflow = true;
    else {
      frames += 1;
      onSample(result.data);
    }
    framePackets = [];
    frameBytes = 0;
  };

  peer.ontrack = (event) => {
    event.track.onReceiveRtp.subscribe((rtp) => {
      if (overflow) return;
      ingressPackets += 1;
      ingressBytes += rtp.payload?.length ?? 0;
      frameBytes += rtp.payload?.length ?? 0;
      if (
        ingressPackets > maxPackets ||
        ingressBytes > maxBytes ||
        frameBytes > maxFrameBytes ||
        framePackets.length >= maxFramePackets
      ) {
        overflow = true;
        framePackets = [];
        frameBytes = 0;
        return;
      }
      if (lastTimestamp !== null && rtp.header.timestamp !== lastTimestamp) flushFrame();
      lastTimestamp = rtp.header.timestamp;
      framePackets.push(rtp);
      if (rtp.header.marker) flushFrame();
    });
  };

  try {
    peer.addTransceiver("video", { direction: "sendrecv" });
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);

    const iceDeadline = Date.now() + 4000;
    while (peer.iceGatheringState !== "complete" && Date.now() < iceDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const body = Buffer.from(
      JSON.stringify({ type: "offer", sdp: peer.localDescription.sdp }),
      "utf8",
    ).toString("base64");
    const response = await fetchImpl(`http://${host}:${signalingPort}/call/webrtc_local`, {
      method: "POST",
      headers: { "Content-Type": "plain/text" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error(`Camera signaling failed: HTTP ${response.status}`);
    }
    const { bytes: answerBytes, tooLarge } = await readLimitedBytes(
      response,
      MAX_SIGNALING_ANSWER_BYTES,
    );
    if (tooLarge) {
      throw new Error(`Camera signaling answer exceeded ${MAX_SIGNALING_ANSWER_BYTES} bytes`);
    }
    const answerText = answerBytes.toString("utf8");
    let answer;
    try {
      answer = JSON.parse(Buffer.from(answerText.trim(), "base64").toString("utf8"));
    } catch {
      throw new Error("Camera signaling answer was not base64 JSON");
    }
    if (!isPlainObject(answer) || answer.type !== "answer" || typeof answer.sdp !== "string") {
      throw new Error("Camera signaling answer was not an SDP answer");
    }
    if (!/a=rtpmap:\d+ H264/i.test(answer.sdp)) {
      throw new Error("Camera signaling answer offered no H264 video");
    }
    await peer.setRemoteDescription(answer);
    return {
      stop: async () => {
        if (stopped) return;
        stopped = true;
        try {
          peer.close();
        } catch {
          // Already closed.
        }
      },
      stats: () => ({
        packets: ingressPackets,
        frames,
        overflow,
        ingressBytes,
        outputBytes: totalBytes,
      }),
    };
  } catch (error) {
    try {
      peer.close();
    } catch {
      // Already closed.
    }
    throw error;
  }
}

export async function captureWebrtcH264({
  host = printerHost(),
  signalingPort = CAMERA_SIGNALING_PORT,
  recordMs = CAMERA_RECORD_MS,
  timeoutMs = CAMERA_TIMEOUT_MS,
  maxBytes = MAX_CAMERA_H264_BYTES,
  fetchImpl = globalThis.fetch,
  weriftImpl,
} = {}) {
  const chunks = [];
  let collectedBytes = 0;
  let collectedOverflow = false;
  const connection = await connectWebrtcVideo({
    host,
    signalingPort,
    maxBytes,
    fetchImpl,
    weriftImpl,
    onSample: (data) => {
      collectedBytes += data.length;
      if (collectedBytes > maxBytes) collectedOverflow = true;
      else chunks.push(data);
    },
  });
  try {
    const recordedFor = Math.max(0, Math.min(recordMs, timeoutMs));
    const recordStart = Date.now();
    while (
      Date.now() - recordStart < recordedFor &&
      !collectedOverflow &&
      !connection.stats().overflow
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await connection.stop();
  }
  if (collectedOverflow || connection.stats().overflow) {
    throw new Error(`Camera H264 exceeded ${maxBytes} bytes`);
  }
  const h264 = Buffer.concat(chunks);
  if (h264.length === 0) throw new Error("No video frames received from the camera");
  return h264;
}

export function h264ToJpeg(
  h264Buffer,
  { ffmpegPath = "ffmpeg", timeoutMs = CAMERA_TIMEOUT_MS, maxBytes = MAX_SNAPSHOT_BYTES } = {},
) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(
        ffmpegPath,
        [
          "-hide_banner",
          "-nostdin",
          "-loglevel",
          "error",
          "-f",
          "h264",
          "-i",
          "pipe:0",
          "-frames:v",
          "1",
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "pipe:1",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (error) {
      reject(
        new Error(`Could not run ffmpeg: ${error.message}. Install ffmpeg and put it on PATH.`),
      );
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    let stderrText = "";
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(reject, new Error(`ffmpeg timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    child.on("error", (error) => {
      settle(
        reject,
        new Error(`Could not run ffmpeg: ${error.message}. Install ffmpeg and put it on PATH.`),
      );
    });
    child.stdout.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        child.kill("SIGKILL");
        settle(reject, new Error(`Snapshot exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderrText.length < 4096) stderrText += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const detail = stderrText.trim().split("\n").slice(-3).join(" ");
        settle(
          reject,
          new Error(`ffmpeg failed to decode a camera frame${detail ? `: ${detail}` : ""}`),
        );
        return;
      }
      const jpeg = Buffer.concat(chunks);
      if (!isJpeg(jpeg)) {
        settle(reject, new Error("ffmpeg produced no valid JPEG frame"));
        return;
      }
      settle(resolve, jpeg);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(h264Buffer);
  });
}

async function fetchMjpegSnapshot({ host, mjpegPort, fetchImpl }) {
  const url = `http://${host}:${mjpegPort}/?action=snapshot`;
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`MJPEG snapshot failed: HTTP ${response.status}`);
  const { bytes, tooLarge } = await readLimitedBytes(response, MAX_SNAPSHOT_BYTES);
  if (tooLarge) throw new Error(`MJPEG snapshot exceeded ${MAX_SNAPSHOT_BYTES} bytes`);
  if (!isJpeg(bytes)) throw new Error("MJPEG snapshot was not a JPEG");
  return bytes;
}

async function fetchPngStill({ host, httpPort, fetchImpl }) {
  const url = `http://${host}:${httpPort}/downloads/original/current_print_image.png`;
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`PNG still failed: HTTP ${response.status}`);
  const { bytes, tooLarge } = await readLimitedBytes(response, MAX_SNAPSHOT_BYTES);
  if (tooLarge) throw new Error(`PNG still exceeded ${MAX_SNAPSHOT_BYTES} bytes`);
  const isPng =
    bytes.length > 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;
  if (!isPng) throw new Error("PNG still was not a PNG");
  return bytes;
}

export async function snapshotCamera({
  host = printerHost(),
  wsPort = WS_PORT,
  httpPort = HTTP_PORT,
  mjpegPort = MJPEG_PORT,
  signalingPort = CAMERA_SIGNALING_PORT,
  settleMs = STATUS_SETTLE_MS,
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = globalThis.fetch,
  captureWebrtcImpl = captureWebrtcH264,
  decodeJpegImpl = h264ToJpeg,
} = {}) {
  validateHost(host);
  const state = await collectStatus({ host, wsPort, settleMs, WebSocketImpl });
  const webrtcSupport = toExactNumber(state.webrtcSupport);
  const order = webrtcSupport === 1 ? ["webrtc", "mjpeg", "png"] : ["mjpeg", "webrtc", "png"];
  const errors = [];

  for (const source of order) {
    try {
      if (source === "webrtc") {
        const h264 = await captureWebrtcImpl({ host, signalingPort, fetchImpl });
        const jpeg = await decodeJpegImpl(h264);
        if (!isJpeg(jpeg)) throw new Error("Decoded camera frame was not a JPEG");
        return { imageBytes: jpeg, mimeType: "image/jpeg", source, host, webrtcSupport };
      }
      if (source === "mjpeg") {
        const jpeg = await fetchMjpegSnapshot({ host, mjpegPort, fetchImpl });
        return { imageBytes: jpeg, mimeType: "image/jpeg", source, host, webrtcSupport };
      }
      const png = await fetchPngStill({ host, httpPort, fetchImpl });
      return { imageBytes: png, mimeType: "image/png", source, host, webrtcSupport };
    } catch (error) {
      errors.push(`${source}: ${error.message}`);
    }
  }
  throw new Error(`Camera snapshot failed (${errors.join("; ")})`);
}

async function ensureFifo(path) {
  let exists = false;
  try {
    const info = await lstat(path);
    if (!info.isFIFO()) throw new Error(`${path} exists and is not a FIFO`);
    exists = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!exists) {
    const result = spawnSync("mkfifo", [path], { encoding: "utf8" });
    if (result.error) {
      throw new Error(`Could not create FIFO ${path}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`mkfifo failed for ${path}: ${String(result.stderr ?? "").trim()}`);
    }
  }
  await chmod(path, 0o600);
}

export class FifoWriter {
  constructor(path, maxPrerollBytes = MAX_STREAM_PREROLL_BYTES) {
    this.path = path;
    this.maxPrerollBytes = maxPrerollBytes;
    this.stream = null;
    this.open = false;
    this.closed = false;
    this.preroll = [];
    this.prerollBytes = 0;
    this.writtenSamples = 0;
    this.writtenBytes = 0;
    this.droppedSamples = 0;
    this.retryTimer = null;
  }

  openFifo() {
    if (this.closed) return;
    const stream = createWriteStream(this.path, {
      flags: fsConstants.O_WRONLY | fsConstants.O_NONBLOCK,
    });
    this.stream = stream;
    stream.on("open", () => {
      if (this.closed) {
        stream.destroy();
        return;
      }
      this.open = true;
      for (const chunk of this.preroll) {
        stream.write(chunk);
        this.writtenSamples += 1;
        this.writtenBytes += chunk.length;
      }
      this.preroll = [];
      this.prerollBytes = 0;
    });
    stream.on("error", (error) => {
      this.open = false;
      try {
        stream.destroy();
      } catch {}
      if (!this.closed) {
        this.retryTimer = setTimeout(
          () => {
            this.retryTimer = null;
            this.openFifo();
          },
          error.code === "ENXIO" ? 50 : 500,
        );
      }
    });
  }

  write(buffer) {
    if (this.open && this.stream && !this.stream.destroyed) {
      if (this.stream.writableLength + buffer.length > this.maxPrerollBytes) {
        this.droppedSamples += 1;
        return;
      }
      this.stream.write(buffer);
      this.writtenSamples += 1;
      this.writtenBytes += buffer.length;
      return;
    }
    if (this.prerollBytes + buffer.length > this.maxPrerollBytes) {
      this.droppedSamples += 1;
      return;
    }
    this.preroll.push(buffer);
    this.prerollBytes += buffer.length;
  }

  stats() {
    return {
      path: this.path,
      fifoOpen: this.open,
      writtenSamples: this.writtenSamples,
      writtenBytes: this.writtenBytes,
      prerollBytes: this.prerollBytes,
      droppedSamples: this.droppedSamples,
    };
  }

  async close() {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const stream = this.stream;
    this.stream = null;
    this.open = false;
    if (!stream) return;
    if (!stream.writableOpened) {
      stream.destroy();
      return;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          stream.destroy();
        } catch {}
        resolve();
      }, 250);
      stream.end(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export function requestPrinter({
  host = printerHost(),
  wsPort = WS_PORT,
  payload,
  settleMs = 1500,
  timeoutMs = 8000,
  repeatMs = 0,
  WebSocketImpl = globalThis.WebSocket,
  onFrame,
  until,
} = {}) {
  validateHost(host);
  if (typeof WebSocketImpl !== "function") {
    throw new Error("This Node.js runtime has no global WebSocket");
  }
  const url = `ws://${host}:${wsPort}`;

  return new Promise((resolve, reject) => {
    const state = {};
    let websocket;
    let frames = 0;
    let finished = false;
    let overallTimer;
    let settleTimer;
    let repeatTimer;

    const cleanup = () => {
      clearTimeout(overallTimer);
      clearTimeout(settleTimer);
      if (repeatTimer) clearInterval(repeatTimer);
      if (websocket) {
        try {
          websocket.close();
        } catch {
          // Already closed or still connecting.
        }
      }
    };
    const succeed = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(state);
    };
    const fail = (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(error);
    };

    try {
      websocket = new WebSocketImpl(url);
    } catch (error) {
      fail(new Error(`Cannot connect to ${url}: ${error.message}`));
      return;
    }

    websocket.addEventListener("open", () => {
      websocket.send(JSON.stringify(payload));
      if (repeatMs > 0) {
        repeatTimer = setInterval(() => {
          try {
            websocket.send(JSON.stringify(payload));
          } catch {}
        }, repeatMs);
      }
    });

    websocket.addEventListener("message", (event) => {
      if (finished || typeof event.data !== "string") return;
      if (event.data.length > MAX_STATUS_FRAME_CHARS * 8) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isPlainObject(message) || isHeartbeat(message)) return;
      try {
        mergeState(state, message);
        onFrame?.(message);
      } catch {
        return;
      }
      frames += 1;
      if (frames === 1) {
        if (settleMs <= 0) succeed();
        else settleTimer = setTimeout(succeed, settleMs);
      }
      if (!finished && typeof until === "function") {
        let complete = false;
        try {
          complete = until(state, message);
        } catch {
          complete = false;
        }
        if (complete) succeed();
      }
    });

    websocket.addEventListener("error", () => {
      if (frames === 0) fail(new Error(`WebSocket error connecting to ${url}`));
    });
    websocket.addEventListener("close", () => {
      if (!finished && frames === 0) {
        fail(new Error(`WebSocket closed before responding from ${url}`));
      }
    });

    overallTimer = setTimeout(() => {
      if (frames === 0) fail(new Error(`Timed out waiting for response from ${url}`));
      else succeed();
    }, timeoutMs);
  });
}

async function sendGatedControl({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = STATUS_SETTLE_MS,
  commandSettleMs = COMMAND_SETTLE_MS,
  WebSocketImpl = globalThis.WebSocket,
  payload,
  gate,
}) {
  const state = await collectStatus({ host, wsPort, settleMs, WebSocketImpl });
  const status = formatStatus(state, host);
  gate(state, status);
  await sendCommand({ host, wsPort, payload, settleMs: commandSettleMs, WebSocketImpl });
  return { sent: true, acknowledged: false, statusBefore: status };
}

const gateActive = (label) => (state, status) => {
  if (!isActive(state)) {
    throw new Error(
      `Refusing to ${label}: no print is active (state ${status.state}, ${status.stateLabel}).`,
    );
  }
};

const gateNotActive = (label) => (state, status) => {
  const code = toExactNumber(state.state);
  if (code === null || ![0, 1, 2, 3, 4, 5, 6, 7, 8].includes(code)) {
    throw new Error(
      `Refusing to ${label}: printer state is missing or unrecognized (state ${status.state}, ${status.stateLabel}).`,
    );
  }
  if (isActive(state)) {
    throw new Error(
      `Refusing to ${label} while a print is active (state ${status.state}, ${status.stateLabel}).`,
    );
  }
};

function centiValue(value) {
  const number = toNumber(value);
  if (number === null) return null;
  return number >= 1000 ? number / 100 : number;
}

function parseMaybeJson(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : value;
    } catch {
      return value;
    }
  }
  return value ?? null;
}

export async function resumePrint({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = STATUS_SETTLE_MS,
  commandSettleMs = COMMAND_SETTLE_MS,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const payload = { method: "set", params: { pause: 0 } };
  return sendGatedControl({
    host,
    wsPort,
    settleMs,
    commandSettleMs,
    WebSocketImpl,
    payload,
    gate: (state, status) => {
      if (![5, 6].includes(toExactNumber(state.state))) {
        throw new Error(
          `Refusing to resume: printer is not paused (state ${status.state}, ${status.stateLabel}).`,
        );
      }
    },
  });
}

export async function listGcodeFiles({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = 2000,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const byPath = new Map();
  const absorb = (entry) => {
    if (isPlainObject(entry) && typeof entry.path === "string") byPath.set(entry.path, entry);
  };
  const state = await requestPrinter({
    host,
    wsPort,
    payload: { method: "get", params: { reqGcodeFile: 1 } },
    settleMs,
    WebSocketImpl,
    onFrame: (message) => {
      if (Array.isArray(message.retGcodeFileInfo2)) message.retGcodeFileInfo2.forEach(absorb);
    },
  });
  if (Array.isArray(state.retGcodeFileInfo2)) state.retGcodeFileInfo2.forEach(absorb);
  if (byPath.size === 0) throw new Error("Printer returned no file list");
  const files = [...byPath.values()]
    .map((entry) => ({
      name: typeof entry.name === "string" ? entry.name : null,
      path: entry.path,
      sizeBytes: toNumber(entry.file_size),
      timeCostSec: toNumber(entry.timeCost),
      consumables: toNumber(entry.consumables),
      material: typeof entry.material === "string" ? entry.material : null,
      nozzleTempC: centiValue(entry.nozzleTemp),
      bedTempC: centiValue(entry.bedTemp),
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return { files, count: files.length };
}

export async function listHistory({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = 1500,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const state = await requestPrinter({
    host,
    wsPort,
    payload: { method: "get", params: { reqHistory: 1 } },
    settleMs,
    WebSocketImpl,
  });
  if (!Array.isArray(state.historyList)) throw new Error("Printer returned no history list");
  const history = state.historyList.slice(0, 20).map((entry) => ({
    id: toNumber(entry?.id),
    filename: typeof entry?.filename === "string" ? path.basename(entry.filename) : null,
    dateTime: typeof entry?.dateTime === "string" ? entry.dateTime : null,
    durationSec: toNumber(entry?.usagetime),
    materialUsed: toNumber(entry?.usagematerial),
    finished: entry?.printfinish === 1,
    sizeBytes: toNumber(entry?.size),
  }));
  return { history, count: history.length, totalJobs: toNumber(state.totalJob) };
}

export async function listTimelapseVideos({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = 2000,
  timeoutMs = 8000,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const state = await requestPrinter({
    host,
    wsPort,
    payload: { method: "get", params: { reqElapseVideoList: 1 } },
    settleMs,
    timeoutMs,
    WebSocketImpl,
    until: (current) => Array.isArray(current.elapseVideoList),
  });
  if (!Array.isArray(state.elapseVideoList)) {
    throw new Error("Printer returned no timelapse video list");
  }
  const videos = state.elapseVideoList
    .slice(0, 50)
    .filter(isPlainObject)
    .map((entry) => {
      const gcodePath =
        typeof entry.gcodename === "string" && entry.gcodename
          ? entry.gcodename
          : typeof entry.name === "string"
            ? entry.name
            : null;
      return {
        gcodeFile: gcodePath ? cleanText(path.posix.basename(gcodePath)) : null,
        videoName: cleanText(entry.videoname),
        bytes: toNumber(entry.size),
        startTime: toNumber(entry.starttime),
        durationSec: toNumber(entry.duration),
      };
    });
  return { videos, count: videos.length };
}

export async function listPrintObjects({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = 1200,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const state = await requestPrinter({
    host,
    wsPort,
    payload: { method: "get", params: { reqPrintObjects: 1 } },
    settleMs,
    WebSocketImpl,
  });
  return {
    currentObject: typeof state.current_object === "string" ? state.current_object : null,
    objects: parseMaybeJson(state.objects),
    excludedObjects: parseMaybeJson(state.excluded_objects),
  };
}

export async function excludePrintObject({
  objectId,
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = STATUS_SETTLE_MS,
  commandSettleMs = COMMAND_SETTLE_MS,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const valid =
    (typeof objectId === "string" && objectId.trim() !== "") ||
    (typeof objectId === "number" && Number.isFinite(objectId));
  if (!valid) throw new Error("objectId must be a non-empty string or a finite number");
  return sendGatedControl({
    host,
    wsPort,
    settleMs,
    commandSettleMs,
    WebSocketImpl,
    payload: { method: "set", params: { excludeObjects: [objectId] } },
    gate: (state, status) => {
      if (!isPrinting(state)) {
        throw new Error(
          `Refusing to exclude an object: printer is not printing (state ${status.state}, ${status.stateLabel}).`,
        );
      }
    },
  });
}

function parseMeshZ(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const matches = [...value.matchAll(/-?\d+(?:\.\d+)?/g)];
  if (matches.length === 0) return null;
  const parsed = Number(matches[matches.length - 1][0]);
  return Number.isFinite(parsed) && Math.abs(parsed) <= 10 ? parsed : null;
}

export async function getBedMesh({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = 1500,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const state = await requestPrinter({
    host,
    wsPort,
    payload: { method: "get", params: { reqProbedMatrix: 1 } },
    settleMs,
    WebSocketImpl,
  });
  const matrix = state.probedMatrix;
  if (!isPlainObject(matrix) || !Array.isArray(matrix.val)) {
    throw new Error("Printer returned no bed mesh");
  }
  return {
    num: toNumber(matrix.num),
    points: matrix.val.map((point) => ({
      x: toNumber(point?.x),
      y: toNumber(point?.y),
      z: parseMeshZ(point?.z),
    })),
  };
}

export async function getPrinterParams({
  host = printerHost(),
  wsPort = WS_PORT,
  settleMs = 1200,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const state = await requestPrinter({
    host,
    wsPort,
    payload: { method: "get", params: { ReqPrinterPara: 1 } },
    settleMs,
    repeatMs: 250,
    WebSocketImpl,
  });
  const keys = [
    "velocityLimits",
    "accelerationLimits",
    "accelToDecelLimits",
    "cornerVelocityLimits",
    "curZOffset",
    "autohome",
    "curPosition",
    "maxNozzleTemp",
    "maxBedTemp",
    "maxBoxTemp",
    "pressureAdvance",
    "smoothTime",
  ];
  const params = {};
  for (const key of keys) {
    if (key in state) params[key] = state[key];
  }
  if (Object.keys(params).length === 0) throw new Error("Printer returned no parameter data");
  return { params };
}

export async function downloadGcode({
  filename,
  destinationPath,
  host = printerHost(),
  httpPort = HTTP_PORT,
  fetchImpl = globalThis.fetch,
  downloadDir = path.join(homedir(), "Downloads", "creality"),
  createWriteStreamImpl = createWriteStream,
  maxBytes = MAX_UPLOAD_BYTES,
} = {}) {
  validateHost(host);
  if (typeof fetchImpl !== "function") {
    throw new Error("This Node.js runtime has no global fetch");
  }
  const safeName = validateGcodeFilename(filename);
  if (typeof destinationPath !== "string" || !path.isAbsolute(destinationPath)) {
    throw new Error("destinationPath must be an absolute local path");
  }
  await mkdir(downloadDir, { recursive: true });
  const dirReal = realpathSync(downloadDir);
  const resolvedDest = path.resolve(destinationPath);
  let parentReal;
  try {
    parentReal = realpathSync(path.dirname(resolvedDest));
  } catch {
    throw new Error(`Destination directory does not exist: ${path.dirname(resolvedDest)}`);
  }
  if (parentReal !== dirReal) {
    throw new Error(`destinationPath must be directly inside ${downloadDir}`);
  }

  const urlPath = safeName.split("/").map(encodeURIComponent).join("/");
  const url = `http://${host}:${httpPort}/downloads/gcode/${urlPath}`;
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status} from ${url}`);
  if (!response.body) throw new Error("Download returned no body");

  let writerError = null;
  let rejectWriterFailed;
  const writerFailed = new Promise((_resolve, reject) => {
    rejectWriterFailed = reject;
  });
  writerFailed.catch(() => {});
  const writer = createWriteStreamImpl(resolvedDest, { flags: "wx", mode: 0o600 });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      if (error.code === "EEXIST") {
        reject(new Error(`Destination already exists: ${resolvedDest}`));
      } else {
        reject(error);
      }
    };
    writer.once("error", onError);
    writer.once("open", () => {
      writer.removeListener("error", onError);
      writer.on("error", (error) => {
        writerError ??= error;
        rejectWriterFailed(error);
      });
      resolve();
    });
  });

  const reader = response.body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), writerFailed]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new Error(`Download exceeded ${maxBytes} bytes`);
      }
      if (!writer.write(Buffer.from(value))) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            writer.removeListener("error", onError);
            resolve();
          };
          const onError = (error) => {
            writer.removeListener("drain", onDrain);
            reject(error);
          };
          writer.once("drain", onDrain);
          writer.once("error", onError);
        });
      }
      if (writerError) throw writerError;
    }
    try {
      reader.releaseLock();
    } catch {}
    await new Promise((resolve, reject) => {
      writer.end((error) => (error ? reject(error) : resolve()));
    });
  } catch (error) {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
    try {
      writer.destroy();
    } catch {}
    await rm(resolvedDest, { force: true }).catch(() => {});
    throw error;
  }
  return { downloaded: true, filename: safeName, destinationPath, bytes };
}

async function pathExists(targetPath) {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function writeFileChunk(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
      throw new Error("Failed to write timelapse video to disk");
    }
    offset += bytesWritten;
  }
}

export async function downloadTimelapseVideo({
  videoName,
  destinationPath,
  host = printerHost(),
  httpPort = HTTP_PORT,
  fetchImpl = globalThis.fetch,
  maxBytes = MAX_TIMELAPSE_BYTES,
  linkImpl = link,
  rmImpl = rm,
} = {}) {
  validateHost(host);
  if (typeof fetchImpl !== "function") {
    throw new Error("This Node.js runtime has no global fetch");
  }
  const safeName = validateTimelapseVideoName(videoName);
  if (typeof destinationPath !== "string" || !path.isAbsolute(destinationPath)) {
    throw new Error("destinationPath must be an absolute local path");
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error("maxBytes must be a positive finite number");
  }
  const resolvedDest = path.resolve(destinationPath);
  let parentReal;
  try {
    parentReal = realpathSync(path.dirname(resolvedDest));
  } catch {
    throw new Error(`Destination directory does not exist: ${path.dirname(resolvedDest)}`);
  }
  if (await pathExists(resolvedDest)) {
    throw new Error(`Destination already exists: ${resolvedDest}`);
  }

  const url = `http://${host}:${httpPort}/downloads/video/${safeName}`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { "accept-encoding": "identity" },
    redirect: "error",
    signal: AbortSignal.timeout(TIMELAPSE_DOWNLOAD_TIMEOUT_MS),
  });
  const discardBody = async () => {
    if (!response.body) return;
    try {
      await response.body.cancel();
    } catch {
      // The response is already being discarded.
    }
  };
  if (response.status !== 200) {
    await discardBody();
    throw new Error(`Timelapse download failed: HTTP ${response.status} from ${url}`);
  }

  let expectedBytes = null;
  const lengthHeader = response.headers?.get?.("content-length");
  if (lengthHeader !== null && lengthHeader !== undefined) {
    const trimmedLength = String(lengthHeader).trim();
    if (!/^[0-9]+$/.test(trimmedLength)) {
      await discardBody();
      throw new Error(`Invalid Content-Length header from ${url}: ${String(lengthHeader)}`);
    }
    expectedBytes = Number(trimmedLength);
    if (!Number.isSafeInteger(expectedBytes)) {
      await discardBody();
      throw new Error(`Invalid Content-Length header from ${url}: ${String(lengthHeader)}`);
    }
    if (expectedBytes > maxBytes) {
      await discardBody();
      throw new Error(
        `Timelapse video exceeds ${maxBytes} bytes (Content-Length ${expectedBytes})`,
      );
    }
  }
  if (!response.body) {
    throw new Error("Timelapse download returned no body");
  }

  const tempPath = path.join(
    parentReal,
    `.creality-timelapse-${randomBytes(8).toString("hex")}.part`,
  );
  let handle = null;
  let reader = null;
  let bytes = 0;
  try {
    handle = await open(tempPath, "wx", 0o600);
    reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new Error(`Timelapse video exceeded ${maxBytes} bytes`);
      }
      await writeFileChunk(handle, Buffer.from(value));
    }
    reader.releaseLock();
    reader = null;
    if (expectedBytes !== null && bytes !== expectedBytes) {
      throw new Error(
        `Timelapse download truncated: expected ${expectedBytes} bytes, got ${bytes}`,
      );
    }
    await handle.close();
    handle = null;
    const finalPath = path.join(parentReal, path.basename(resolvedDest));
    try {
      await linkImpl(tempPath, finalPath);
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new Error(`Destination already exists: ${resolvedDest}`);
      }
      if (["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes(error?.code)) {
        throw new Error(
          `Cannot publish without overwriting (hard link failed with ${error.code}): ${resolvedDest}`,
        );
      }
      throw error;
    }
    let tempFileRemaining = null;
    try {
      await rmImpl(tempPath, { force: true });
    } catch {
      tempFileRemaining = tempPath;
    }
    return {
      downloaded: true,
      videoName: safeName,
      destinationPath: resolvedDest,
      bytes,
      ...(tempFileRemaining ? { tempFileRemaining } : {}),
    };
  } catch (error) {
    if (reader) {
      try {
        await reader.cancel();
      } catch {}
      try {
        reader.releaseLock();
      } catch {}
    }
    if (handle) await handle.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function requireBoolean(value, name) {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}

function requireFiniteNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function controlOptions(options) {
  return {
    host: options.host ?? printerHost(),
    wsPort: options.wsPort ?? WS_PORT,
    settleMs: options.settleMs ?? STATUS_SETTLE_MS,
    commandSettleMs: options.commandSettleMs ?? COMMAND_SETTLE_MS,
    WebSocketImpl: options.WebSocketImpl ?? globalThis.WebSocket,
  };
}

async function sendDirect(options, payload) {
  const { host, wsPort, commandSettleMs, WebSocketImpl } = controlOptions(options);
  await sendCommand({ host, wsPort, payload, settleMs: commandSettleMs, WebSocketImpl });
  return { sent: true, acknowledged: false, frame: payload };
}

export async function setLight(options = {}) {
  const on = requireBoolean(options.on, "on");
  return sendDirect(options, { method: "set", params: { lightSw: on ? 1 : 0 } });
}

export async function setSpeed(options = {}) {
  const percent = options.percent;
  if (!Number.isInteger(percent) || percent < 1 || percent > 500) {
    throw new Error("percent must be an integer between 1 and 500");
  }
  return sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { setFeedratePct: percent } },
    gate: gateActive("change print speed"),
  });
}

export async function setFans(options = {}) {
  const entries = [
    ["model", "fan"],
    ["caseFan", "fanCase"],
    ["auxiliary", "fanAuxiliary"],
  ];
  const present = entries.filter(([name]) => options[name] !== undefined);
  if (present.length === 0) {
    throw new Error("at least one of model, caseFan, auxiliary must be set");
  }
  const validated = present.map(([name, key]) => ({
    key,
    on: requireBoolean(options[name], name),
  }));
  const frames = [];
  for (const { key, on } of validated) {
    const payload = { method: "set", params: { [key]: on ? 1 : 0 } };
    frames.push(await sendDirect(options, payload));
  }
  return { sent: true, acknowledged: false, frames };
}

export async function setTemps(options = {}) {
  const { nozzleC, bedC } = options;
  const bedIndex = options.bedIndex ?? 0;
  if (nozzleC === undefined && bedC === undefined) {
    throw new Error("at least one of nozzleC or bedC must be set");
  }
  if (!Number.isInteger(bedIndex) || bedIndex < 0 || bedIndex > 2) {
    throw new Error("bedIndex must be an integer between 0 and 2");
  }
  let nozzleValue;
  if (nozzleC !== undefined) {
    nozzleValue = requireFiniteNumber(nozzleC, "nozzleC");
    if (nozzleValue < 0 || nozzleValue > 300) {
      throw new Error("nozzleC must be between 0 and 300");
    }
  }
  let bedValue;
  if (bedC !== undefined) {
    bedValue = requireFiniteNumber(bedC, "bedC");
    if (bedValue < 0 || bedValue > 120) throw new Error("bedC must be between 0 and 120");
  }
  const frames = [];
  if (nozzleValue !== undefined) {
    frames.push(
      await sendDirect(options, { method: "set", params: { nozzleTempControl: nozzleValue } }),
    );
  }
  if (bedValue !== undefined) {
    frames.push(
      await sendDirect(options, {
        method: "set",
        params: { bedTempControl: { num: bedIndex, val: bedValue } },
      }),
    );
  }
  return { sent: true, acknowledged: false, frames };
}

export async function setPowerRecovery(options = {}) {
  const enabled = requireBoolean(options.enabled, "enabled");
  return sendDirect(options, { method: "set", params: { repoPlrStatus: enabled ? 1 : 0 } });
}

export async function clearPrinterError(options = {}) {
  return sendDirect(options, { method: "set", params: { cleanErr: 1 } });
}

export async function clearBedMesh(options = {}) {
  return sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { rmProbedMatrix: 1 } },
    gate: gateNotActive("clear the bed mesh"),
  });
}

export async function deleteHistoryEntries(options = {}) {
  const { ids } = options;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > 100 ||
    !ids.every((id) => Number.isInteger(id))
  ) {
    throw new Error("ids must be an array of 1 to 100 integers");
  }
  return sendDirect(options, { method: "set", params: { deleteHistory: [...ids] } });
}

export async function deleteGcodeFile(options = {}) {
  const safeName = validateGcodeFilename(options.filename);
  const remotePath = `${GCODES_DIR}/${safeName}`;
  return sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { opGcodeFile: `deleteprt:${remotePath}` } },
    gate: (state, status) => {
      if (!isActive(state)) return;
      const current =
        typeof state.printFileName === "string" && state.printFileName
          ? path.basename(state.printFileName)
          : null;
      if (current === null) {
        throw new Error(
          `Refusing to delete a file while printing without a readable active filename (state ${status.state}, ${status.stateLabel}).`,
        );
      }
      if (current === path.basename(safeName)) {
        throw new Error(
          `Refusing to delete the file being printed (state ${status.state}, ${status.stateLabel}).`,
        );
      }
    },
  });
}

export async function renameGcodeFile(options = {}) {
  const safeName = validateGcodeFilename(options.filename);
  const safeNewName = validateGcodeFilename(options.newFilename);
  const oldPath = `${GCODES_DIR}/${safeName}`;
  const newPath = `${GCODES_DIR}/${safeNewName}`;
  return sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { opGcodeFile: `renameprt:${oldPath}:${newPath}` } },
    gate: (state, status) => {
      if (!isActive(state)) return;
      const current =
        typeof state.printFileName === "string" && state.printFileName
          ? path.basename(state.printFileName)
          : null;
      if (current === null) {
        throw new Error(
          `Refusing to rename a file while printing without a readable active filename (state ${status.state}, ${status.stateLabel}).`,
        );
      }
      if (current === path.basename(safeName)) {
        throw new Error(
          `Refusing to rename the file being printed (state ${status.state}, ${status.stateLabel}).`,
        );
      }
    },
  });
}

export async function setZOffset(options = {}) {
  const delta = requireFiniteNumber(options.deltaMillimeters, "deltaMillimeters");
  if (Math.abs(delta) < 1e-6 || Math.abs(delta) > 1) {
    throw new Error("deltaMillimeters must have absolute value between 0.000001 and 1");
  }
  if (options.save !== undefined) requireBoolean(options.save, "save");
  const signed = `${delta > 0 ? "+" : ""}${delta}`;
  const result = await sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { setZOffset: signed } },
    gate: gateNotActive("change Z offset"),
  });
  const frames = [result];
  if (options.save) {
    frames.push(await sendDirect(options, { method: "set", params: { savePara: 1 } }));
  }
  return { sent: true, acknowledged: false, frames, statusBefore: result.statusBefore };
}

export async function homePrinter(options = {}) {
  const shapes = { x: "X", y: "Y", z: "Z", xy: "X Y", xyz: "X Y Z" };
  const shape = shapes[options.axes];
  if (!shape) throw new Error('axes must be one of "x", "y", "z", "xy", "xyz"');
  return sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { autohome: shape } },
    gate: gateNotActive("home the printer"),
  });
}

export async function jogPrinter(options = {}) {
  const axis = options.axis;
  if (!["X", "Y", "Z"].includes(axis)) throw new Error('axis must be "X", "Y", or "Z"');
  const millimeters = requireFiniteNumber(options.millimeters, "millimeters");
  if (Math.abs(millimeters) < 1e-6 || Math.abs(millimeters) > 250) {
    throw new Error("millimeters must have absolute value between 0.000001 and 250");
  }
  const feed = axis === "Z" ? 600 : 3000;
  const signed = `${axis}${millimeters > 0 ? "+" : ""}${millimeters} F${feed}`;
  return sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { setPosition: signed } },
    gate: gateNotActive("jog the printer"),
  });
}

export async function restartFirmware(options = {}) {
  return sendGatedControl({
    ...controlOptions(options),
    payload: { method: "set", params: { restartFirmware: 1 } },
    gate: gateNotActive("restart the firmware"),
  });
}

export async function restartKlipper(options = {}) {
  const common = controlOptions(options);
  const gate = gateNotActive("restart Klipper");
  const state = await collectStatus({ ...common, settleMs: common.settleMs });
  const status = formatStatus(state, common.host);
  gate(state, status);
  const frames = [];
  frames.push(await sendDirect(options, { method: "set", params: { restartKlipper: 1 } }));
  frames.push(await sendDirect(options, { method: "set", params: { restartFirmware: 1 } }));
  return { sent: true, acknowledged: false, frames, statusBefore: status };
}

export async function sendGcodeCommand(options = {}) {
  const command = options.command;
  if (typeof command !== "string" || !command || hasControlCharacter(command)) {
    throw new Error("command must be a non-empty single-line string");
  }
  if (command.length > 256) throw new Error("command must be at most 256 characters");
  return sendDirect(options, { method: "set", params: { gcodeCmd: command } });
}

export const TOOLS = [
  {
    name: "creality_status",
    description:
      "Read a status snapshot from a Creality printer on stock Creality OS: state, nozzle and bed temperatures, progress, layer counts, time left, and filename. Read-only.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_upload",
    description:
      "Upload a sliced .gcode file from an absolute local path to the printer's /upload/<basename> endpoint. Does not start a print.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Absolute local path to a sliced .gcode file.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_start",
    description:
      "Start a .gcode file already on the printer. Re-reads status first and refuses unless the printer is idle. Does not upload.",
    inputSchema: {
      type: "object",
      properties: {
        filename: {
          type: "string",
          description:
            "Filename already on the printer, relative to /usr/data/printer_data/gcodes.",
        },
      },
      required: ["filename"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_pause",
    description:
      "Pause the current print. Re-reads status first and refuses unless the printer is printing.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_stop",
    description:
      "Stop the current print. Re-reads status first and refuses unless a print is active.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_snapshot",
    description:
      "Capture one JPEG still from the printer camera. Uses WebRTC when the printer reports webrtcSupport 1, otherwise the MJPEG snapshot endpoint, and falls back to the other. Read-only; briefly occupies the printer's single camera session.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_stream_start",
    description:
      "Start streaming the printer camera as Annex-B H264 to /tmp/camera-panel.fifo for the media panel (open it with /media --live /tmp/camera-panel.fifo). Holds the printer's single camera session until creality_stream_stop. While streaming, creality_snapshot fails.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_stream_stop",
    description:
      "Stop the camera stream started by creality_stream_start, closing the WebRTC peer connection and the FIFO writer.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_resume",
    description:
      "Resume a paused print. Re-reads status first and refuses unless the printer is paused.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_record_start",
    description:
      "Start recording the camera to an mp4 file under ~/Movies/creality via ffmpeg. Holds the printer's single camera session until creality_record_stop.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_record_stop",
    description:
      "Stop the recording started by creality_record_start, finalize the mp4, and report its path and size.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_files",
    description:
      "List .gcode files stored on the printer with size, estimated time, material, and temps. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_history",
    description: "List recent print history from the printer (newest first, up to 20). Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_objects",
    description:
      "List printable objects in the current print job, the current object, and excluded objects. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_exclude_object",
    description:
      "Exclude one object from the current print so the printer skips it. Re-reads status first and refuses unless printing.",
    inputSchema: {
      type: "object",
      properties: {
        objectId: { type: ["string", "number"], description: "Object id from creality_objects." },
      },
      required: ["objectId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_bed_mesh",
    description: "Read the stored bed probe mesh points. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_printer_params",
    description:
      "Read printer motion parameters (velocity/acceleration limits, Z offset, position). Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_download",
    description:
      "Download a .gcode file from the printer to an absolute local path. Refuses to overwrite an existing file.",
    inputSchema: {
      type: "object",
      properties: {
        filename: {
          type: "string",
          description: "Filename on the printer, relative to its gcode directory.",
        },
        destinationPath: {
          type: "string",
          description: "Absolute local destination path (must not exist).",
        },
      },
      required: ["filename", "destinationPath"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_timelapse_list",
    description:
      "List timelapse videos stored on the printer (up to 50). Each entry has the gcode file, video name, bytes, start time, and video duration in seconds. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "creality_timelapse_download",
    description:
      "Download one printer timelapse video (numeric .mp4 name) with HTTP GET to an absolute local path. Refuses to overwrite an existing file and refuses files over 1 GiB. If temporary-file cleanup fails after publication, returns tempFileRemaining with the path of a second hard link to the same file; remove that path if present.",
    inputSchema: {
      type: "object",
      properties: {
        videoName: {
          type: "string",
          pattern: "^[0-9]+\\.mp4$",
          description: "Video filename from creality_timelapse_list, for example 1700000000.mp4.",
        },
        destinationPath: {
          type: "string",
          description: "Absolute local destination path (must not exist).",
        },
      },
      required: ["videoName", "destinationPath"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_light",
    description: "Turn the printer chamber light on or off.",
    inputSchema: {
      type: "object",
      properties: { on: { type: "boolean" } },
      required: ["on"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "creality_speed",
    description:
      "Set print speed percentage (1-500). Re-reads status first and refuses unless a print is active.",
    inputSchema: {
      type: "object",
      properties: { percent: { type: "integer", minimum: 1, maximum: 500 } },
      required: ["percent"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "creality_fans",
    description:
      "Set part, case, and auxiliary fans on or off. Provide at least one of model, caseFan, auxiliary.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "boolean" },
        caseFan: { type: "boolean" },
        auxiliary: { type: "boolean" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "creality_temp",
    description:
      "Set nozzle and/or bed temperature setpoints in Celsius. Provide at least one of nozzleC or bedC.",
    inputSchema: {
      type: "object",
      properties: {
        nozzleC: { type: "number", minimum: 0, maximum: 300 },
        bedC: { type: "number", minimum: 0, maximum: 120 },
        bedIndex: { type: "integer", minimum: 0, maximum: 2, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "creality_power_recovery",
    description: "Enable or disable power-loss recovery (repoPlrStatus).",
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean" } },
      required: ["enabled"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "creality_clear_error",
    description: "Clear the printer's current error state (cleanErr).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "creality_clear_bed_mesh",
    description:
      "Delete the stored bed probe mesh. Re-reads status first and refuses while a print is active.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: "creality_delete_history",
    description: "Delete print history entries by id (from creality_history).",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 100 },
      },
      required: ["ids"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_delete_file",
    description:
      "Delete a .gcode file from the printer. Refuses to delete the file currently printing.",
    inputSchema: {
      type: "object",
      properties: { filename: { type: "string" } },
      required: ["filename"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_rename_file",
    description:
      "Rename a .gcode file on the printer. Refuses to rename the file currently printing.",
    inputSchema: {
      type: "object",
      properties: { filename: { type: "string" }, newFilename: { type: "string" } },
      required: ["filename", "newFilename"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_z_offset",
    description:
      "Adjust Z offset by millimeters (-1 to 1, nonzero). Re-reads status first and refuses while a print is active. Optionally save with save:true.",
    inputSchema: {
      type: "object",
      properties: {
        deltaMillimeters: { type: "number", minimum: -1, maximum: 1 },
        save: { type: "boolean", default: false },
      },
      required: ["deltaMillimeters"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_home",
    description:
      "Home printer axes (x, y, z, xy, or xyz). Re-reads status first and refuses while a print is active.",
    inputSchema: {
      type: "object",
      properties: { axes: { type: "string", enum: ["x", "y", "z", "xy", "xyz"] } },
      required: ["axes"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "creality_jog",
    description:
      "Jog one axis by millimeters (signed, at most 250). Re-reads status first and refuses while a print is active.",
    inputSchema: {
      type: "object",
      properties: {
        axis: { type: "string", enum: ["X", "Y", "Z"] },
        millimeters: { type: "number", minimum: -250, maximum: 250 },
      },
      required: ["axis", "millimeters"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: "creality_restart_firmware",
    description:
      "Restart printer firmware. Re-reads status first and refuses while a print is active.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_restart_klipper",
    description:
      "Restart Klipper and then the firmware (the web UI reset flow). Re-reads status first and refuses while a print is active.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "creality_gcode",
    description:
      "Send one raw G-code command to the printer (gcodeCmd passthrough). Arbitrary machine control, including motion and temperature; use with care.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string", maxLength: 256 } },
      required: ["command"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

function requireObjectArguments(args) {
  if (args === undefined || args === null) return {};
  if (!isPlainObject(args)) throw new Error("arguments must be an object");
  return args;
}

function requireNoArguments(args) {
  const object = requireObjectArguments(args);
  const keys = Object.keys(object);
  if (keys.length > 0) throw new Error(`takes no arguments, received: ${keys.join(", ")}`);
  return object;
}

function toolError(message) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

function toolSuccess(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

export function createRpcHandler(overrides = {}) {
  const config = {
    host: overrides.host ?? printerHost(),
    wsPort: overrides.wsPort ?? WS_PORT,
    httpPort: overrides.httpPort ?? HTTP_PORT,
    settleMs: overrides.settleMs ?? STATUS_SETTLE_MS,
    commandSettleMs: overrides.commandSettleMs ?? COMMAND_SETTLE_MS,
    fetchImpl: overrides.fetchImpl ?? globalThis.fetch,
    WebSocketImpl: overrides.WebSocketImpl ?? globalThis.WebSocket,
    mjpegPort: overrides.mjpegPort ?? MJPEG_PORT,
    signalingPort: overrides.signalingPort ?? CAMERA_SIGNALING_PORT,
    captureWebrtcImpl: overrides.captureWebrtcImpl ?? captureWebrtcH264,
    decodeJpegImpl: overrides.decodeJpegImpl ?? h264ToJpeg,
    connectWebrtcImpl: overrides.connectWebrtcImpl ?? connectWebrtcVideo,
    fifoPath: overrides.fifoPath ?? CAMERA_FIFO_PATH,
    recordDir: overrides.recordDir ?? path.join(homedir(), "Movies", "creality"),
    downloadDir: overrides.downloadDir ?? path.join(homedir(), "Downloads", "creality"),
  };

  let activeCamera = null;
  let snapshotInFlight = false;

  function assertCameraFree() {
    if (!activeCamera) return;
    if (activeCamera.kind === "stream") {
      throw new Error(
        `Camera stream is already running to ${activeCamera.writer.path}. Stop it with creality_stream_stop first.`,
      );
    }
    throw new Error(
      `Camera recording is already running to ${activeCamera.path}. Stop it with creality_record_stop first.`,
    );
  }

  async function startStream() {
    assertCameraFree();
    if (snapshotInFlight) {
      throw new Error(
        "Camera snapshot is in flight; wait for it to finish before starting a stream",
      );
    }
    await ensureFifo(config.fifoPath);
    const writer = new FifoWriter(config.fifoPath);
    writer.openFifo();
    let connection;
    try {
      connection = await config.connectWebrtcImpl({
        host: config.host,
        signalingPort: config.signalingPort,
        maxBytes: Number.POSITIVE_INFINITY,
        maxPackets: Number.POSITIVE_INFINITY,
        fetchImpl: config.fetchImpl,
        onSample: (data) => writer.write(data),
      });
    } catch (error) {
      await writer.close();
      throw error;
    }
    activeCamera = {
      kind: "stream",
      writer,
      connection,
      startedAt: new Date().toISOString(),
    };
    return {
      streaming: true,
      path: config.fifoPath,
      source: "webrtc",
      startedAt: activeCamera.startedAt,
      panelCommand: `/media --live ${config.fifoPath}`,
    };
  }

  async function stopStream() {
    if (activeCamera?.kind !== "stream") {
      throw new Error(
        activeCamera ? "Camera recording is active, not a stream" : "No camera stream is running",
      );
    }
    const { writer, connection } = activeCamera;
    activeCamera = null;
    await connection.stop();
    const stats = writer.stats();
    await writer.close();
    return { streaming: false, path: config.fifoPath, ...stats };
  }

  function recordFileName() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
      `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `print-${stamp}-${randomBytes(4).toString("hex")}.mp4`;
  }

  async function startRecord() {
    assertCameraFree();
    if (snapshotInFlight) {
      throw new Error(
        "Camera snapshot is in flight; wait for it to finish before starting a recording",
      );
    }
    await mkdir(config.recordDir, { recursive: true, mode: 0o700 });
    await chmod(config.recordDir, 0o700);
    const outPath = path.join(config.recordDir, recordFileName());
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "h264",
        "-i",
        "pipe:0",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-n",
        outPath,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        reject(
          new Error(`Could not run ffmpeg: ${error.message}. Install ffmpeg and put it on PATH.`),
        );
      };
      ffmpeg.once("error", onError);
      ffmpeg.once("spawn", () => {
        ffmpeg.removeListener("error", onError);
        ffmpeg.on("error", () => {});
        resolve();
      });
    });
    ffmpeg.stderr.on("data", () => {});
    ffmpeg.stdin.on("error", () => {});
    const exited = new Promise((resolve) => {
      ffmpeg.once("close", (code) => resolve(code));
    });
    const dropped = { count: 0 };
    let connection;
    try {
      connection = await config.connectWebrtcImpl({
        host: config.host,
        signalingPort: config.signalingPort,
        maxBytes: Number.POSITIVE_INFINITY,
        maxPackets: Number.POSITIVE_INFINITY,
        fetchImpl: config.fetchImpl,
        onSample: (data) => {
          if (ffmpeg.stdin.writableLength + data.length > MAX_STREAM_PREROLL_BYTES) {
            dropped.count += 1;
            return;
          }
          ffmpeg.stdin.write(data);
        },
      });
    } catch (error) {
      ffmpeg.stdin.end();
      ffmpeg.kill("SIGKILL");
      throw error;
    }
    activeCamera = {
      kind: "record",
      path: outPath,
      connection,
      ffmpeg,
      exited,
      dropped,
      startedAt: new Date().toISOString(),
    };
    return { recording: true, path: outPath, startedAt: activeCamera.startedAt };
  }

  async function stopRecord() {
    if (activeCamera?.kind !== "record") {
      throw new Error(
        activeCamera
          ? "Camera stream is active, not a recording"
          : "No camera recording is running",
      );
    }
    const camera = activeCamera;
    activeCamera = null;
    await camera.connection.stop();
    camera.ffmpeg.stdin.end();
    const exitCode = await Promise.race([
      camera.exited,
      new Promise((resolve) => {
        setTimeout(() => {
          camera.ffmpeg.kill("SIGKILL");
          resolve("timeout");
        }, 10000);
      }),
    ]);
    await chmod(camera.path, 0o600).catch(() => {});
    const bytes = await stat(camera.path)
      .then((info) => info.size)
      .catch(() => 0);
    return {
      recording: false,
      path: camera.path,
      bytes,
      droppedSamples: camera.dropped.count,
      ffmpegExitCode: exitCode,
    };
  }

  const shared = () => ({
    host: config.host,
    wsPort: config.wsPort,
    settleMs: config.settleMs,
    commandSettleMs: config.commandSettleMs,
    WebSocketImpl: config.WebSocketImpl,
  });

  const onlyKeys = (args, allowed) => {
    for (const key of Object.keys(args)) {
      if (!allowed.includes(key)) throw new Error(`unexpected argument: ${key}`);
    }
    return args;
  };

  async function callTool(name, rawArgs) {
    switch (name) {
      case "creality_status": {
        requireNoArguments(rawArgs);
        const state = await collectStatus({
          host: config.host,
          wsPort: config.wsPort,
          settleMs: config.settleMs,
          WebSocketImpl: config.WebSocketImpl,
        });
        return toolSuccess(formatStatus(state, config.host));
      }
      case "creality_upload": {
        const args = requireObjectArguments(rawArgs);
        const keys = Object.keys(args);
        if (keys.some((key) => key !== "path")) {
          throw new Error("creality_upload accepts only the path argument");
        }
        const result = await uploadGcode({
          localPath: args.path,
          host: config.host,
          httpPort: config.httpPort,
          fetchImpl: config.fetchImpl,
        });
        return toolSuccess(result);
      }
      case "creality_start": {
        const args = requireObjectArguments(rawArgs);
        const keys = Object.keys(args);
        if (keys.some((key) => key !== "filename")) {
          throw new Error("creality_start accepts only the filename argument");
        }
        const result = await startPrint({
          filename: args.filename,
          host: config.host,
          wsPort: config.wsPort,
          settleMs: config.settleMs,
          commandSettleMs: config.commandSettleMs,
          WebSocketImpl: config.WebSocketImpl,
        });
        return toolSuccess(result);
      }
      case "creality_pause": {
        requireNoArguments(rawArgs);
        const result = await pausePrint({
          host: config.host,
          wsPort: config.wsPort,
          settleMs: config.settleMs,
          commandSettleMs: config.commandSettleMs,
          WebSocketImpl: config.WebSocketImpl,
        });
        return toolSuccess(result);
      }
      case "creality_stop": {
        requireNoArguments(rawArgs);
        const result = await stopPrint({
          host: config.host,
          wsPort: config.wsPort,
          settleMs: config.settleMs,
          commandSettleMs: config.commandSettleMs,
          WebSocketImpl: config.WebSocketImpl,
        });
        return toolSuccess(result);
      }
      case "creality_stream_start": {
        requireNoArguments(rawArgs);
        return toolSuccess(await startStream());
      }
      case "creality_stream_stop": {
        requireNoArguments(rawArgs);
        return toolSuccess(await stopStream());
      }
      case "creality_snapshot": {
        requireNoArguments(rawArgs);
        if (activeCamera?.kind === "stream") {
          throw new Error(
            "Camera stream is active; stop it with creality_stream_stop before requesting a snapshot",
          );
        }
        if (activeCamera?.kind === "record") {
          throw new Error(
            "Camera recording is active; stop it with creality_record_stop before requesting a snapshot",
          );
        }
        snapshotInFlight = true;
        const result = await snapshotCamera({
          host: config.host,
          wsPort: config.wsPort,
          httpPort: config.httpPort,
          mjpegPort: config.mjpegPort,
          signalingPort: config.signalingPort,
          settleMs: config.settleMs,
          WebSocketImpl: config.WebSocketImpl,
          fetchImpl: config.fetchImpl,
          captureWebrtcImpl: config.captureWebrtcImpl,
          decodeJpegImpl: config.decodeJpegImpl,
        }).finally(() => {
          snapshotInFlight = false;
        });
        return {
          content: [
            {
              type: "image",
              data: result.imageBytes.toString("base64"),
              mimeType: result.mimeType,
            },
            {
              type: "text",
              text: JSON.stringify({
                source: result.source,
                host: result.host,
                webrtcSupport: result.webrtcSupport,
                bytes: result.imageBytes.length,
              }),
            },
          ],
        };
      }
      case "creality_resume": {
        requireNoArguments(rawArgs);
        return toolSuccess(await resumePrint(shared()));
      }
      case "creality_record_start": {
        requireNoArguments(rawArgs);
        return toolSuccess(await startRecord());
      }
      case "creality_record_stop": {
        requireNoArguments(rawArgs);
        return toolSuccess(await stopRecord());
      }
      case "creality_files": {
        requireNoArguments(rawArgs);
        return toolSuccess(await listGcodeFiles(shared()));
      }
      case "creality_history": {
        requireNoArguments(rawArgs);
        return toolSuccess(await listHistory(shared()));
      }
      case "creality_objects": {
        requireNoArguments(rawArgs);
        return toolSuccess(await listPrintObjects(shared()));
      }
      case "creality_bed_mesh": {
        requireNoArguments(rawArgs);
        return toolSuccess(await getBedMesh(shared()));
      }
      case "creality_printer_params": {
        requireNoArguments(rawArgs);
        return toolSuccess(await getPrinterParams(shared()));
      }
      case "creality_exclude_object": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["objectId"]);
        return toolSuccess(await excludePrintObject({ ...shared(), objectId: args.objectId }));
      }
      case "creality_download": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["filename", "destinationPath"]);
        return toolSuccess(
          await downloadGcode({
            filename: args.filename,
            destinationPath: args.destinationPath,
            host: config.host,
            httpPort: config.httpPort,
            fetchImpl: config.fetchImpl,
            downloadDir: config.downloadDir,
          }),
        );
      }
      case "creality_timelapse_list": {
        requireNoArguments(rawArgs);
        return toolSuccess(
          await listTimelapseVideos({
            host: config.host,
            wsPort: config.wsPort,
            settleMs: config.settleMs,
            WebSocketImpl: config.WebSocketImpl,
          }),
        );
      }
      case "creality_timelapse_download": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["videoName", "destinationPath"]);
        return toolSuccess(
          await downloadTimelapseVideo({
            videoName: args.videoName,
            destinationPath: args.destinationPath,
            host: config.host,
            httpPort: config.httpPort,
            fetchImpl: config.fetchImpl,
          }),
        );
      }
      case "creality_light": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["on"]);
        return toolSuccess(await setLight({ ...shared(), on: args.on }));
      }
      case "creality_speed": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["percent"]);
        return toolSuccess(await setSpeed({ ...shared(), percent: args.percent }));
      }
      case "creality_fans": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["model", "caseFan", "auxiliary"]);
        return toolSuccess(
          await setFans({
            ...shared(),
            model: args.model,
            caseFan: args.caseFan,
            auxiliary: args.auxiliary,
          }),
        );
      }
      case "creality_temp": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["nozzleC", "bedC", "bedIndex"]);
        return toolSuccess(
          await setTemps({
            ...shared(),
            nozzleC: args.nozzleC,
            bedC: args.bedC,
            bedIndex: args.bedIndex,
          }),
        );
      }
      case "creality_power_recovery": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["enabled"]);
        return toolSuccess(await setPowerRecovery({ ...shared(), enabled: args.enabled }));
      }
      case "creality_clear_error": {
        requireNoArguments(rawArgs);
        return toolSuccess(await clearPrinterError(shared()));
      }
      case "creality_clear_bed_mesh": {
        requireNoArguments(rawArgs);
        return toolSuccess(await clearBedMesh(shared()));
      }
      case "creality_delete_history": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["ids"]);
        return toolSuccess(await deleteHistoryEntries({ ...shared(), ids: args.ids }));
      }
      case "creality_delete_file": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["filename"]);
        return toolSuccess(await deleteGcodeFile({ ...shared(), filename: args.filename }));
      }
      case "creality_rename_file": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["filename", "newFilename"]);
        return toolSuccess(
          await renameGcodeFile({
            ...shared(),
            filename: args.filename,
            newFilename: args.newFilename,
          }),
        );
      }
      case "creality_z_offset": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["deltaMillimeters", "save"]);
        return toolSuccess(
          await setZOffset({
            ...shared(),
            deltaMillimeters: args.deltaMillimeters,
            save: args.save,
          }),
        );
      }
      case "creality_home": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["axes"]);
        return toolSuccess(await homePrinter({ ...shared(), axes: args.axes }));
      }
      case "creality_jog": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["axis", "millimeters"]);
        return toolSuccess(
          await jogPrinter({ ...shared(), axis: args.axis, millimeters: args.millimeters }),
        );
      }
      case "creality_restart_firmware": {
        requireNoArguments(rawArgs);
        return toolSuccess(await restartFirmware(shared()));
      }
      case "creality_restart_klipper": {
        requireNoArguments(rawArgs);
        return toolSuccess(await restartKlipper(shared()));
      }
      case "creality_gcode": {
        const args = onlyKeys(requireObjectArguments(rawArgs), ["command"]);
        return toolSuccess(await sendGcodeCommand({ ...shared(), command: args.command }));
      }
      default:
        throw errorWithCode(`Unknown tool: ${name}`, "UNKNOWN_TOOL");
    }
  }

  return { config, callTool };
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function hasId(request) {
  return Object.hasOwn(request, "id");
}

export async function handleRpc(request, handler) {
  if (!isPlainObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return rpcError(
      isPlainObject(request) && hasId(request) ? request.id : null,
      -32600,
      "Invalid Request",
    );
  }
  const isNotification = !hasId(request);
  const id = request.id;
  const params = isPlainObject(request.params) ? request.params : {};

  try {
    switch (request.method) {
      case "initialize": {
        const response = rpcResult(id, {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions:
            "Local control for Creality printers on stock Creality OS. creality_status is read-only. Camera snapshot, live stream, and recording share one camera session. Print control tools re-check printer status before sending.",
        });
        return isNotification ? undefined : response;
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return undefined;
      case "ping":
        return isNotification ? undefined : rpcResult(id, {});
      case "tools/list":
        return isNotification ? undefined : rpcResult(id, { tools: TOOLS });
      case "tools/call": {
        if (isNotification) return undefined;
        if (typeof params.name !== "string" || !TOOL_NAMES.has(params.name)) {
          return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
        }
        try {
          const result = await handler.callTool(params.name, params.arguments);
          return rpcResult(id, result);
        } catch (error) {
          return rpcResult(id, toolError(error.message));
        }
      }
      default:
        if (isNotification) return undefined;
        return rpcError(id, -32601, `Method not found: ${request.method}`);
    }
  } catch (error) {
    if (isNotification) return undefined;
    return rpcError(id, -32603, `Internal error: ${error.message}`);
  }
}

export async function runStdioServer({ input = process.stdin, output = process.stdout } = {}) {
  const handler = createRpcHandler();
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);

  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch {
      send(rpcError(null, -32700, "Parse error"));
      continue;
    }
    if (Array.isArray(request)) {
      send(rpcError(null, -32600, "Batch requests are not supported"));
      continue;
    }
    try {
      const response = await handleRpc(request, handler);
      if (response !== undefined) send(response);
    } catch (error) {
      console.error(`creality-mcp: ${error.stack ?? error.message}`);
      if (isPlainObject(request) && hasId(request)) {
        send(rpcError(request.id, -32603, "Internal error"));
      }
    }
  }
}

const entryPath = process.argv[1] ? realpathSync(path.resolve(process.argv[1])) : null;
const modulePath = realpathSync(fileURLToPath(import.meta.url));
if (entryPath === modulePath) {
  runStdioServer().catch((error) => {
    console.error(`creality-mcp: ${error.stack ?? error.message}`);
    process.exitCode = 1;
  });
}
