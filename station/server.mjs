import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { StationStore } from "./store.mjs";
import { Controller } from "./controller.mjs";
import { IMAGE_LIMIT, matchLabels, normalize, readImage, runVision } from "./evidence.mjs";

process.umask(0o077);
const file = name => fileURLToPath(new URL(name, import.meta.url));
const configuration = {
  port: Number(process.env.STATION_PORT ?? 4376),
  database: process.env.STATION_DATABASE ?? file("../.data/station.sqlite"),
  controller: process.env.CONVEYOR_CONTROLLER ?? file("../build/conveyor-controller"),
  reader: process.env.CONVEYOR_VISION ?? file("../build/vision-reader"),
};
const assets = new Map([
  ["/", ["./web/index.html", "text/html; charset=utf-8"]],
  ["/station.css", ["./web/station.css", "text/css; charset=utf-8"]],
  ["/station.js", ["./web/station.js", "text/javascript; charset=utf-8"]],
]);
const BODY_LIMIT = Math.ceil(IMAGE_LIMIT / 3) * 4 + 8192;
const MAX_ACTIVE = 256;
const MAX_VISION_QUEUE = 24;
const routeCode = { a: 1, b: 2 };
let store;
let controller;
let actuationTimer;
let shuttingDown = false;
const queue = [];
const readers = new Set();
let visionTasks = 0;

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function problem(status, message) { throw new RequestError(status, message); }

function reply(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

async function json(request) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    problem(415, "JSON 요청으로 보내 주세요.");
  }
  if (Number(request.headers["content-length"]) > BODY_LIMIT) {
    request.resume();
    problem(413, "사진이 너무 큽니다. 최대 5 MB입니다.");
  }
  let size = 0;
  let tooLarge = false;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > BODY_LIMIT) tooLarge = true;
    if (!tooLarge) chunks.push(chunk);
  }
  if (tooLarge) problem(413, "사진이 너무 큽니다. 최대 5 MB입니다.");
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
    problem(400, "요청 내용을 읽을 수 없습니다.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) problem(400, "JSON 객체가 필요합니다.");
  return input;
}

function settingsFrom(input) {
  if (!Number.isInteger(input.gateMs) || input.gateMs < 250 || input.gateMs > 60000 ||
      !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1 ||
      !["timer", "sensor"].includes(input.mode)) {
    problem(400, "마감 시간은 250~60,000 ms, 신뢰도는 0~100% 범위에서 지정하세요.");
  }
  const confirmMs = input.confirmMs === undefined ? store.settings().confirmMs : input.confirmMs;
  if (!Number.isInteger(confirmMs) || confirmMs < 250 || confirmMs > 60000) {
    problem(400, "실행 확인 제한 시간은 250~60,000 ms 범위에서 지정하세요.");
  }
  const aliases = {};
  for (const lane of ["a", "b"]) {
    const list = input.aliases?.[lane];
    if (!Array.isArray(list) || !list.length || list.length > 16 || list.some(value =>
      typeof value !== "string" || normalize(value).length === 0 || normalize(value).length > 80)) {
      problem(400, "경로마다 1~16개의 유효한 라벨을 입력하세요.");
    }
    aliases[lane] = [...new Set(list.map(normalize))];
  }
  if (aliases.a.some(value => aliases.b.includes(value))) {
    problem(400, "같은 라벨을 두 경로에 지정할 수 없습니다.");
  }
  return { gateMs: input.gateMs, confirmMs, confidence: input.confidence, mode: input.mode, aliases };
}

async function command(...args) {
  try { return await controller.command(...args); } catch {
    problem(503, "분류 제어기가 응답하지 않습니다. 처리 중인 상자는 수동 검사로 넘어갑니다.");
  }
}

async function applyPrediction(row, prediction) {
  if (!store.savePrediction(row.seq, prediction)) return;
  if (store.bySequence(row.seq).route !== null) {
    store.resultStatus(row.seq, "late");
    return;
  }
  let outcome;
  try {
    outcome = await controller.command("classify", row.seq, routeCode[prediction.route] ?? 3);
  } catch {
    if (!shuttingDown) store.resultStatus(row.seq, "interrupted");
    throw new RequestError(503, "인식 결과를 제어기에 전달하지 못했습니다.");
  }
  if (!shuttingDown) store.resultStatus(row.seq, outcome === "accepted" ? "accepted" : "late");
}

async function analyze({ row, bytes }) {
  let prediction;
  try {
    const { candidates, elapsedMs } = await runVision(configuration.reader, bytes, readers);
    prediction = matchLabels(candidates, JSON.parse(row.rules), elapsedMs);
  } catch {
    prediction = { candidates: [], route: null, elapsedMs: null, cause: "vision_error" };
  }
  if (!shuttingDown) await applyPrediction(row, prediction);
}

function pumpVision() {
  while (!shuttingDown && visionTasks < 2 && queue.length) {
    visionTasks++;
    analyze(queue.shift()).catch(error => {
      if (!shuttingDown) console.error("Vision pipeline:", error.message);
    }).finally(() => { visionTasks--; pumpVision(); });
  }
}

async function register(input) {
  const generated = "BOX-" + randomUUID().slice(0, 8).toUpperCase();
  const id = typeof input.id === "string" ? input.id.trim() || generated : generated;
  if ((input.id != null && typeof input.id !== "string") ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) {
    problem(400, "상자 ID는 영문·숫자로 시작하고, 점·밑줄·하이픈을 포함해 64자까지 입력할 수 있습니다.");
  }
  const inputSource = input.input ?? (input.image ? "vision" : "external");
  if (!["vision", "external"].includes(inputSource)) problem(400, "지원하지 않는 입력 방식입니다.");
  if (input.mode !== undefined && !["timer", "sensor"].includes(input.mode)) {
    problem(400, "지원하지 않는 게이트 방식입니다.");
  }
  let image = null;
  if (input.image !== undefined || inputSource === "vision") {
    try { image = readImage(input.image); } catch (error) { problem(400, error.message); }
  }
  const existing = store.row(id);
  if (existing) {
    if (existing.input !== inputSource || (input.mode && existing.mode !== input.mode) ||
        existing.image_hash !== (image?.hash ?? null)) {
      problem(409, "같은 상자 ID에 다른 입력이 등록되어 있습니다.");
    }
    return { status: 200, record: store.get(id) };
  }
  if (!controller.runtime) problem(503, "분류 제어기에 연결된 뒤 등록할 수 있습니다.");
  if (store.summary().scanning >= MAX_ACTIVE) problem(429, "처리 중인 상자가 많습니다. 잠시 후 다시 등록하세요.");
  const settings = store.settings();
  const row = store.create({ id, input: inputSource, mode: input.mode ?? settings.mode, settings, image });
  try {
    const result = await command("scan", row.seq, row.mode, row.gate_ms);
    if (result !== "registered") problem(503, "제어기가 상자를 등록하지 못했습니다.");
  } catch (error) {
    if (!shuttingDown) store.decide(row.seq, "manual", "controller_offline");
    throw error;
  }
  if (inputSource === "vision") {
    if (queue.length >= MAX_VISION_QUEUE) {
      await applyPrediction(row, { candidates: [], route: null, elapsedMs: null, cause: "vision_busy" });
    } else {
      queue.push({ row, bytes: image.bytes });
      pumpVision();
    }
  }
  return { status: 201, record: store.get(id) };
}

async function parcelAction(id, action, method, request, response) {
  const row = store.row(id);
  if (!row) problem(404, "상자를 찾을 수 없습니다.");
  if (method === "GET" && action === "image") {
    const image = store.image(row.seq);
    if (!image) problem(404, "저장된 사진이 없습니다.");
    response.writeHead(200, { "Content-Type": image.mime, "Cache-Control": "private, no-store" });
    response.end(image.bytes);
    return;
  }
  if (method === "GET" && !action) {
    store.expireActuations();
    reply(response, 200, store.detail(id));
    return;
  }
  if (method !== "POST") problem(405, "지원하지 않는 요청입니다.");
  const input = await json(request);
  if (action === "gate") {
    if (row.mode !== "sensor") problem(409, "이 상자는 시간 기준으로 분류합니다.");
    const current = store.row(id);
    if (current.route !== null) {
      reply(response, 200, { dispatch: false, parcel: store.get(id) });
      return;
    }
    const result = await command("gate", row.seq);
    if (result !== "committed" && !store.row(id).route) {
      store.decide(row.seq, "manual", "controller_offline");
    }
    store.expireActuations();
    const parcel = store.get(id);
    reply(response, 200, { dispatch: result === "committed" && parcel.actuation?.status === "pending", parcel });
    return;
  }
  if (action === "actuation") {
    const { commandId, outcome, source = "adapter", observedRoute = null } = input;
    if (typeof commandId !== "string" || !/^[0-9a-f-]{36}$/.test(commandId) ||
        !["applied", "failed"].includes(outcome) || !["adapter", "operator"].includes(source) ||
        (observedRoute !== null && !["a", "b", "manual"].includes(observedRoute))) {
      problem(400, "명령 ID, 실행 확인 결과, 실제 이동 경로를 확인하세요.");
    }
    const result = store.recordActuation(row.seq, { commandId, outcome, source, observedRoute });
    if (result === "unknown") problem(409, "이 상자의 실행 확인 명령 ID와 일치하지 않습니다.");
    if (result === "conflict") problem(409, "다른 실행 확인 결과가 이미 기록되어 있습니다.");
    reply(response, 200, store.get(id));
    return;
  }
  if (action === "prediction") {
    if (row.input !== "external") problem(409, "이 상자는 카메라 인식 결과를 사용합니다.");
    if (typeof input.label !== "string" || normalize(input.label).length === 0 || input.label.length > 120 ||
        !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) {
      problem(400, "라벨과 0~1 사이의 신뢰도가 필요합니다.");
    }
    const prediction = matchLabels(
      [{ kind: "external", value: input.label.trim(), confidence: input.confidence }],
      JSON.parse(row.rules),
    );
    const current = store.row(id);
    if (current.prediction && current.prediction !== JSON.stringify(prediction)) {
      problem(409, "이미 다른 판정이 등록된 상자입니다.");
    }
    await applyPrediction(row, prediction);
    reply(response, 200, store.get(id));
    return;
  }
  if (action === "review") {
    if (!["a", "b", "hold"].includes(input.resolution) ||
        (input.note !== undefined && (typeof input.note !== "string" || input.note.length > 500))) {
      problem(400, "검사 결과와 500자 이내의 메모를 입력하세요.");
    }
    store.expireActuations();
    const current = store.get(id);
    if (!current.needsReview && !current.resolution) problem(409, "수동 검사 대기 중인 상자만 처리할 수 있습니다.");
    const note = input.note?.trim() ?? "";
    if (!store.review(row.seq, input.resolution, note)) {
      const updated = store.row(id);
      if (updated.resolution !== input.resolution || updated.review_note !== note) {
        problem(409, "이 상자의 검사 결과가 이미 기록되어 있습니다.");
      }
    }
    reply(response, 200, store.get(id));
    return;
  }
  problem(404, "찾을 수 없는 작업입니다.");
}

function csvCell(value) {
  const text = String(value ?? "");
  return '"' + text.replace(/"/g, '""') + '"';
}

async function csv(response) {
  const rows = store.historySnapshot();
  const download = new AbortController();
  const disconnect = () => download.abort();
  response.once("close", disconnect);
  try {
    response.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="conveyor-history.csv"',
      "Cache-Control": "no-store",
    });
    response.write("\uFEFFparcel_id,scanned_at,mode,sorted_route,reason,decision_at,elapsed_ms,review_result," +
      "actuation_state,receipt,receipt_at,observed_route,actuation_reason\n");
    for (const row of rows) {
      const line = [row.public_id, new Date(row.scanned_at).toISOString(), row.mode, row.route, row.reason,
        row.decided_at ? new Date(row.decided_at).toISOString() : "", row.elapsed_ms, row.resolution,
        row.actuation_state, row.receipt_result, row.receipt_at ? new Date(row.receipt_at).toISOString() : "",
        row.observed_route, row.actuation_reason].map(csvCell).join(",") + "\n";
      if (!response.write(line)) {
        const signal = AbortSignal.any([download.signal, AbortSignal.timeout(5000)]);
        await once(response, "drain", { signal });
      }
    }
    response.end();
  } finally {
    response.off("close", disconnect);
  }
}

const server = createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Content-Security-Policy",
    "default-src 'self'; img-src 'self' blob:; style-src 'self'; frame-ancestors 'none'; object-src 'none'");
  try {
    const port = server.address().port;
    const hosts = new Set(["127.0.0.1:" + port, "localhost:" + port]);
    if (!hosts.has(request.headers.host)) problem(403, "로컬 운영 콘솔에서만 요청할 수 있습니다.");
    if (request.headers.origin && !hosts.has(request.headers.origin.replace(/^http:\/\//, ""))) {
      problem(403, "다른 사이트에서 보낸 요청입니다.");
    }
    if (request.headers["sec-fetch-site"] === "cross-site" && request.method !== "GET") {
      problem(403, "다른 사이트에서 보낸 요청입니다.");
    }
    if (shuttingDown || !store) problem(503, "운영 콘솔이 준비되는 중입니다.");
    const url = new URL(request.url, "http://127.0.0.1");
    const kind = request.method;
    if (kind === "GET" && assets.has(url.pathname)) {
      const [path, mime] = assets.get(url.pathname);
      const body = await readFile(new URL(path, import.meta.url));
      response.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" }).end(body);
      return;
    }
    if (kind === "GET" && url.pathname === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }
    if (kind === "GET" && url.pathname === "/api/state") {
      store.expireActuations();
      const summary = store.summary();
      reply(response, 200, {
        runtime: controller.runtime, summary, revision: store.revision(), clockTick: store.monotonicNow(),
        settings: store.settings(),
        active: store.list("active", Number.MAX_SAFE_INTEGER, MAX_ACTIVE + summary.confirming).parcels,
        recent: store.list("history", Number.MAX_SAFE_INTEGER, 25).parcels,
      });
      return;
    }
    if (kind === "GET" && url.pathname === "/api/parcels") {
      store.expireActuations();
      const view = url.searchParams.get("view") ?? "history";
      const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
      const query = (url.searchParams.get("q") ?? "").trim().slice(0, 64);
      if (!["review", "history"].includes(view) || !Number.isSafeInteger(before) || before <= 0) {
        problem(400, "올바른 목록 요청이 필요합니다.");
      }
      reply(response, 200, { ...store.list(view, before, 60, query), revision: store.revision() });
      return;
    }
    if (kind === "GET" && url.pathname === "/api/history.csv") {
      store.expireActuations();
      await csv(response);
      return;
    }
    if (kind === "PUT" && url.pathname === "/api/settings") {
      const settings = settingsFrom(await json(request));
      store.saveSettings(settings);
      reply(response, 200, settings);
      return;
    }
    if (kind === "POST" && url.pathname === "/api/parcels") {
      const { status, record } = await register(await json(request));
      reply(response, status, record);
      return;
    }
    const item = url.pathname.match(/^\/api\/parcels\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?:\/(image|gate|actuation|prediction|review))?$/);
    if (item) {
      await parcelAction(item[1], item[2], kind, request, response);
      return;
    }
    problem(404, "요청한 기능을 찾을 수 없습니다.");
  } catch (error) {
    if (response.headersSent || response.writableEnded || response.destroyed) {
      if (!response.writableEnded) response.destroy();
      return;
    }
    if (!(error instanceof RequestError)) console.error(error);
    reply(response, error.status ?? 500, { error: error.status ? error.message : "요청을 처리할 수 없습니다." });
  }
});
server.requestTimeout = 16000;
server.on("error", error => {
  console.error("Station:", error.message);
  process.exitCode = 1;
});
server.listen(configuration.port, "127.0.0.1", () => {
  try {
    store = new StationStore(configuration.database);
    store.recover("restarted");
    controller = new Controller(configuration.controller, {
      decision(event) {
        if (!Number.isInteger(event.id) || !["a", "b", "manual"].includes(event.route) ||
            !["matched", "no_result", "unmatched", "gate_missing"].includes(event.reason) ||
            !Number.isInteger(event.elapsedMs) || event.elapsedMs < 0) throw new Error("Invalid decision");
        store.decide(event.id, event.route, event.reason, event.elapsedMs, event.reason !== "gate_missing");
      },
      lost() { if (!shuttingDown) store.recover("controller_offline"); },
    });
    controller.start();
    actuationTimer = setInterval(() => store.expireActuations(), 250);
    actuationTimer.unref();
    console.log("Station at http://127.0.0.1:" + server.address().port);
  } catch (error) {
    console.error("Cannot open station:", error.message);
    store?.close();
    store = undefined;
    server.close();
    process.exitCode = 1;
  }
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(actuationTimer);
  controller?.stop();
  for (const reader of readers) reader.kill("SIGKILL");
  server.close(() => { store?.close(); });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
