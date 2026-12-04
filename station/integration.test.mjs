import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { StationStore, defaults } from "./store.mjs";

const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));
const fixturesPath = fileURLToPath(new URL("./fixtures.swift", import.meta.url));
const controllerPath = fileURLToPath(new URL("../build/conveyor-controller", import.meta.url));

async function waitUntil(action, timeout = 8000) {
  const started = performance.now();
  while (performance.now() - started < timeout) {
    const result = await action();
    if (result) return result;
    await sleep(45);
  }
  throw new Error("Station did not reach the expected state");
}

async function start(database, controller = controllerPath) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, STATION_PORT: "0", STATION_DATABASE: database, CONVEYOR_CONTROLLER: controller },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = new Promise(resolve => child.once("close", resolve));
  let output = "";
  let errors = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { errors += chunk; });
  const stop = async () => { child.kill("SIGTERM"); await exit; };
  try {
    const origin = await waitUntil(() => {
      if (child.exitCode !== null) throw new Error(errors || "Station exited");
      return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    });
    const request = async (path, method = "GET", payload, status = 200, headers = {}) => {
      const response = await fetch(origin + path, {
        method, headers: { ...(payload !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
        ...(payload !== undefined && { body: JSON.stringify(payload) }),
      });
      if (response.status !== status) throw new Error(method + " " + path + " " + response.status + " " + await response.text());
      return response.headers.get("content-type")?.startsWith("application/json") ?
        response.json() : response.text();
    };
    await waitUntil(async () => (await request("/api/state")).runtime === "macos");
    return { stop, request };
  } catch (error) { await stop(); throw error; }
}

test("real Vision input, independent deadlines, review, and fail-closed restart", async t => {
  const folder = await mkdtemp(join(tmpdir(), "conveyor-tests-"));
  const database = join(folder, "station.sqlite");
  let station;
  try {
    execFileSync("swift", [fixturesPath, folder], { timeout: 45000 });
    station = await start(database);
    const get = (path, status = 200) => station.request(path, "GET", undefined, status);
    const post = (path, body, status = 200) => station.request(path, "POST", body, status);
    const image = async name => ({ mime: "image/png", base64: (await readFile(join(folder, name))).toString("base64") });
    const read = async id => (await get("/api/parcels/" + id)).parcel;
    const done = id => waitUntil(async () => {
      const item = await read(id);
      return item.route && item;
    });
    const scan = (id, mode) => post("/api/parcels", { id, input: "external", mode }, 201);
    const classify = (id, label, confidence = 0.97) => post("/api/parcels/" + id + "/prediction", { label, confidence });
    const confirm = (id, commandId, outcome, status = 200) =>
      post("/api/parcels/" + id + "/actuation", { commandId, outcome }, status);
    const configure = (gateMs, extra = {}) => station.request("/api/settings", "PUT", {
      gateMs, mode: "timer", confidence: 0.60, aliases: { a: ["SORT-A"], b: ["SORT-B"] }, ...extra,
    });

    await t.test("reads actual text and QR images and routes both", async () => {
      await configure(3500);
      const aImage = await image("ocr-a.png");
      const bImage = await image("qr-b.png");
      await Promise.all([
        post("/api/parcels", { id: "OCR-A", image: aImage }, 201),
        post("/api/parcels", { id: "BARCODE-B", image: bImage }, 201),
      ]);
      const duplicate = await post("/api/parcels", { id: "OCR-A", image: aImage });
      assert.equal(duplicate.id, "OCR-A");
      await post("/api/parcels", { id: "OCR-A", image: bImage }, 409);
      const [a, b] = await Promise.all([done("OCR-A"), done("BARCODE-B")]);
      assert.equal(a.route, "a");
      assert.equal(b.route, "b");
      assert.equal(a.actuation, null);
      assert.equal(b.actuation, null);
      assert.ok(a.prediction.candidates.some(item => item.kind === "text" && item.value === "SORT-A"));
      assert.ok(b.prediction.candidates.some(item => item.kind === "barcode" && item.value === "SORT-B"));
      assert.ok(a.prediction.elapsedMs > 0);
    });

    await t.test("ambiguous vision result produces an inspectable manual review", async () => {
      await configure(3000);
      await post("/api/parcels", { id: "AMBIGUOUS", image: await image("ambiguous.png") }, 201);
      const result = await done("AMBIGUOUS");
      assert.equal(result.route, "manual");
      assert.equal(result.prediction.cause, "ambiguous");
      const saved = await post("/api/parcels/AMBIGUOUS/review", { resolution: "hold", note: "Mixed labels" });
      assert.equal(saved.route, "manual");
      assert.equal(saved.resolution, "hold");
      await post("/api/parcels/AMBIGUOUS/review", { resolution: "hold", note: "Mixed labels" });
      await post("/api/parcels/AMBIGUOUS/review", { resolution: "a", note: "" }, 409);
    });

    await t.test("late response is audited and cannot affect another box", async () => {
      await configure(600);
      await Promise.all([scan("LATE-01", "timer"), scan("LATE-02", "timer"), scan("LATE-03", "timer")]);
      await Promise.all([classify("LATE-01", "SORT-A"), classify("LATE-03", "SORT-B")]);
      const [first, second, third] = await Promise.all(["LATE-01", "LATE-02", "LATE-03"].map(done));
      assert.deepEqual([first.route, second.route, third.route], ["a", "manual", "b"]);
      const delayed = await classify("LATE-02", "SORT-A");
      assert.equal(delayed.vision, "late");
      assert.equal(delayed.route, "manual");
      assert.equal((await read("LATE-03")).route, "b");
      const audit = await get("/api/parcels/LATE-02");
      assert.equal(audit.events.filter(event => event.kind === "decision").length, 1);
      assert.equal(audit.events.at(-1).kind, "late");
    });

    await t.test("concurrent sensor signals dispatch exactly once", async () => {
      await configure(2600);
      const previous = (await get("/api/state")).summary.b;
      await scan("SENSOR-01", "sensor");
      await classify("SENSOR-01", "SORT-B");
      assert.equal((await read("SENSOR-01")).route, null);
      const calls = await Promise.all([
        post("/api/parcels/SENSOR-01/gate", {}), post("/api/parcels/SENSOR-01/gate", {}),
      ]);
      assert.equal(calls.filter(result => result.dispatch).length, 1);
      assert.ok(calls.every(result => result.parcel.route === "b"));
      const { commandId } = calls.find(result => result.dispatch).parcel.actuation;
      assert.ok(calls.every(result => result.parcel.actuation.commandId === commandId));
      assert.equal((await post("/api/parcels/SENSOR-01/gate", {})).dispatch, false);
      const pending = await get("/api/state");
      assert.equal(pending.summary.b, previous);
      assert.ok(pending.active.some(record => record.id === "SENSOR-01" && record.actuation.status === "pending"));
      await confirm("SENSOR-01", "00000000-0000-4000-8000-000000000000", "applied", 409);
      assert.equal((await confirm("SENSOR-01", commandId, "applied")).actuation.status, "applied");
      await confirm("SENSOR-01", commandId, "applied");
      await confirm("SENSOR-01", commandId, "failed", 409);
      const confirmed = await get("/api/state");
      assert.equal(confirmed.summary.b, previous + 1);
      const audit = await get("/api/parcels/SENSOR-01");
      assert.equal(audit.events.filter(event => event.kind === "actuation_applied").length, 1);
    });

    await t.test("failed and timed-out actuation enter review without another command", async () => {
      await configure(2600, { confirmMs: 10000 });
      await scan("DEVICE-FAILURE", "sensor");
      await classify("DEVICE-FAILURE", "SORT-A");
      const failure = await post("/api/parcels/DEVICE-FAILURE/gate", {});
      const failed = await confirm("DEVICE-FAILURE", failure.parcel.actuation.commandId, "failed");
      assert.equal(failed.route, "a");
      assert.equal(failed.actuation.status, "failed");
      assert.equal(failed.needsReview, true);
      assert.equal((await post("/api/parcels/DEVICE-FAILURE/review", { resolution: "hold" })).resolution, "hold");
      assert.equal((await post("/api/parcels/DEVICE-FAILURE/gate", {})).dispatch, false);

      await configure(2600, { confirmMs: 350 });
      await scan("DEVICE-TIMEOUT", "sensor");
      await classify("DEVICE-TIMEOUT", "SORT-B");
      const pending = await post("/api/parcels/DEVICE-TIMEOUT/gate", {});
      const expired = await waitUntil(async () => {
        const row = await read("DEVICE-TIMEOUT");
        return row.actuation?.status === "unconfirmed" && row;
      });
      assert.equal(expired.actuation.reason, "timeout");
      assert.equal(expired.needsReview, true);
      const late = await confirm("DEVICE-TIMEOUT", pending.parcel.actuation.commandId, "applied");
      assert.equal(late.actuation.receipt.outcome, "applied");
      assert.equal(late.actuation.status, "unconfirmed");
      assert.equal(late.needsReview, true);
      assert.equal((await get("/api/parcels?view=review&q=DEVICE-TIMEOUT")).parcels.length, 1);
      assert.equal((await post("/api/parcels/DEVICE-TIMEOUT/gate", {})).dispatch, false);
      await configure(2600, { confirmMs: 10000 });
    });

    await t.test("a reported wrong lane requires inspection and is not counted as a sort", async () => {
      await configure(2600);
      const previous = (await get("/api/state")).summary;
      await scan("WRONG-LANE", "sensor");
      await classify("WRONG-LANE", "SORT-A");
      const gate = await post("/api/parcels/WRONG-LANE/gate", {});
      const body = { commandId: gate.parcel.actuation.commandId, outcome: "applied", observedRoute: "b" };
      await post("/api/parcels/WRONG-LANE/actuation", { ...body, observedRoute: "unknown" }, 400);
      const result = await post("/api/parcels/WRONG-LANE/actuation", body);
      assert.equal(result.route, "a");
      assert.equal(result.actuation.receipt.observedRoute, "b");
      assert.equal(result.actuation.status, "failed");
      assert.equal(result.actuation.reason, "route_mismatch");
      assert.equal(result.needsReview, true);
      await post("/api/parcels/WRONG-LANE/actuation", body);
      await post("/api/parcels/WRONG-LANE/actuation", { ...body, observedRoute: "a" }, 409);
      const audit = await get("/api/parcels/WRONG-LANE");
      assert.equal(audit.events.filter(event => event.kind === "actuation_failed").length, 1);
      const summary = (await get("/api/state")).summary;
      assert.deepEqual([summary.a, summary.b, summary.review], [previous.a, previous.b, previous.review + 1]);
      const csv = await get("/api/history.csv");
      const lines = csv.split("\n");
      assert.ok(lines[0].endsWith(",observed_route,actuation_reason"));
      assert.ok(lines.find(line => line.startsWith('"WRONG-LANE",')).endsWith(',"b","route_mismatch"'));
    });

    await t.test("configuration is validated and is fixed for a registered parcel", async () => {
      await configure(2600);
      await scan("OLD-RULE", "sensor");
      await configure(2600, { aliases: { a: ["NEW-A"], b: ["NEW-B"] } });
      assert.equal((await classify("OLD-RULE", "SORT-A")).prediction.route, "a");
      assert.equal((await post("/api/parcels/OLD-RULE/gate", {})).parcel.route, "a");
      await scan("NEW-RULE", "sensor");
      const prediction = await classify("NEW-RULE", "NEW-A", 0.20);
      assert.equal(prediction.prediction.cause, "low_confidence");
      assert.equal((await post("/api/parcels/NEW-RULE/gate", {})).parcel.route, "manual");
      await station.request("/api/settings", "PUT", {
        gateMs: 4000, mode: "timer", confidence: .8, aliases: { a: ["X"], b: ["x"] },
      }, 400);
      await station.request("/api/parcels", "POST", { id: "OTHER-ORIGIN" }, 403, { Origin: "http://other.invalid" });
    });

    await t.test("restart recovers active work into review and retains past decisions", async () => {
      await scan("RESTART-ME", "sensor");
      assert.equal((await read("RESTART-ME")).route, null);
      await scan("DISPATCH-RESTART", "sensor");
      await classify("DISPATCH-RESTART", "NEW-B");
      const dispatch = await post("/api/parcels/DISPATCH-RESTART/gate", {});
      assert.equal(dispatch.parcel.actuation.status, "pending");
      await station.stop();
      station = await start(database);
      const recovered = await read("RESTART-ME");
      assert.equal(recovered.route, "manual");
      assert.equal(recovered.reason, "restarted");
      assert.equal((await read("AMBIGUOUS")).resolution, "hold");
      assert.equal((await post("/api/parcels/RESTART-ME/gate", {})).dispatch, false);
      const recoveredActuation = await post("/api/parcels/DISPATCH-RESTART/gate", {});
      assert.equal(recoveredActuation.dispatch, false);
      assert.equal(recoveredActuation.parcel.actuation.commandId, dispatch.parcel.actuation.commandId);
      assert.equal(recoveredActuation.parcel.actuation.status, "unconfirmed");
      assert.equal(recoveredActuation.parcel.actuation.reason, "restarted");
      assert.equal(recoveredActuation.parcel.needsReview, true);
      const review = await get("/api/parcels?view=review&q=RESTART");
      assert.ok(review.parcels.some(record => record.id === "RESTART-ME"));
      assert.ok(review.parcels.some(record => record.id === "DISPATCH-RESTART"));
      const csv = await get("/api/history.csv");
      assert.ok(csv.includes('"RESTART-ME"'));
      assert.ok(csv.includes("actuation_state,receipt,receipt_at"));
    });

    await t.test("a controller crash moves active work to review and the station reconnects", async () => {
      const wrapper = join(folder, "controller");
      const pidFile = join(folder, "controller.pid");
      const shellArgument = value => "'" + value.replace(/'/g, "'\\''") + "'";
      await writeFile(wrapper, "#!/bin/sh\nprintf '%s' \"$$\" > " + shellArgument(pidFile) +
        "\nexec " + shellArgument(controllerPath) + "\n", { mode: 0o700 });
      await station.stop();
      station = await start(database, wrapper);
      await scan("CONTROLLER-LOSS", "sensor");
      const pid = Number(await readFile(pidFile, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
      process.kill(pid, "SIGKILL");
      assert.equal((await done("CONTROLLER-LOSS")).reason, "controller_offline");
      await waitUntil(async () => (await get("/api/state")).runtime === "macos");
      await scan("CONTROLLER-RECOVERED", "sensor");
      await classify("CONTROLLER-RECOVERED", "NEW-B");
      assert.equal((await post("/api/parcels/CONTROLLER-RECOVERED/gate", {})).parcel.route, "b");
    });

    await t.test("older settings and sensor decisions stay readable after the database upgrade", async () => {
      const legacyDatabase = join(folder, "legacy.sqlite");
      const legacy = new StationStore(legacyDatabase);
      const settings = { gateMs: 3600, mode: "sensor", confidence: .60, aliases: { a: ["SORT-A"], b: ["SORT-B"] } };
      legacy.saveSettings(settings);
      const row = legacy.create({ id: "PREVIOUS-SORT", input: "external", mode: "sensor", settings });
      legacy.decide(row.seq, "a", "matched", 1300);
      const receipt = legacy.create({ id: "PREVIOUS-RECEIPT", input: "external", mode: "sensor", settings });
      legacy.decide(receipt.seq, "b", "matched", 1100, true);
      legacy.recordActuation(receipt.seq, {
        commandId: legacy.get("PREVIOUS-RECEIPT").actuation.commandId, outcome: "applied", source: "adapter",
      });
      legacy.db.exec(`
        DROP VIEW station_parcels;
        DROP INDEX actuation_pending_tick;
        ALTER TABLE actuations DROP COLUMN observed_route;
        ALTER TABLE actuations DROP COLUMN deadline_tick;
        ALTER TABLE parcels DROP COLUMN scanned_tick;
        CREATE VIEW station_parcels AS SELECT parcels.* FROM parcels;
      `);
      legacy.close();
      const upgraded = await start(legacyDatabase);
      try {
        const state = await upgraded.request("/api/state");
        const detail = await upgraded.request("/api/parcels/PREVIOUS-SORT");
        assert.equal(state.settings.gateMs, 3600);
        assert.equal(state.settings.confirmMs, 10000);
        assert.equal(state.summary.a, 0);
        assert.equal(detail.parcel.actuation, null);
        assert.equal(detail.parcel.route, "a");
        assert.equal((await upgraded.request("/api/parcels/PREVIOUS-SORT/gate", "POST", {})).dispatch, false);
        const saved = await upgraded.request("/api/parcels/PREVIOUS-RECEIPT");
        assert.equal(saved.parcel.actuation.status, "applied");
        assert.equal(saved.parcel.actuation.receipt.observedRoute, null);
        assert.equal(state.summary.b, 1);
      } finally {
        await upgraded.stop();
      }
    });
  } finally {
    await station?.stop();
    await rm(folder, { recursive: true, force: true });
  }
});

test("actuation timeouts are based on elapsed time independently of clock changes", () => {
  let wall = 1760000000000;
  let tick = 100;
  const store = new StationStore(":memory:", { wallNow: () => wall, monotonicNow: () => tick });
  const settings = { ...defaults, confirmMs: 1000 };
  const gate = id => {
    const row = store.create({ id, input: "external", mode: "sensor", settings });
    store.decide(row.seq, "a", "matched", 0, true);
    return store.get(id);
  };
  try {
    const first = gate("CLOCK-FORWARD");
    assert.equal(first.gateDeadlineTick, 100 + settings.gateMs);
    assert.equal(first.actuation.confirmTick, 1100);
    wall += 60 * 60 * 1000;
    tick += 200;
    store.expireActuations();
    assert.equal(store.get(first.id).actuation.status, "pending");
    assert.equal(store.recordActuation(first.seq, {
      commandId: first.actuation.commandId, outcome: "applied", source: "adapter", observedRoute: "a",
    }), "recorded");
    assert.equal(store.get(first.id).actuation.status, "applied");

    const second = gate("CLOCK-BACKWARD");
    wall -= 2 * 60 * 60 * 1000;
    tick += 1000;
    assert.equal(store.recordActuation(second.seq, {
      commandId: second.actuation.commandId, outcome: "applied", source: "adapter", observedRoute: "a",
    }), "late");
    assert.equal(store.get(second.id).actuation.status, "unconfirmed");
    assert.equal(store.get(second.id).needsReview, true);
  } finally { store.close(); }
});

test("history export keeps the review state captured at its start", () => {
  const store = new StationStore(":memory:");
  try {
    const { seq } = store.create({ id: "CSV-REVIEW", input: "external", mode: "timer", settings: defaults });
    store.decide(seq, "manual", "no_prediction");
    const snapshot = store.historySnapshot();
    assert.ok(store.review(seq, "hold", "Checked during a download"));
    assert.equal(snapshot[0].resolution, null);
    assert.equal(store.historySnapshot()[0].resolution, "hold");
  } finally { store.close(); }
});
