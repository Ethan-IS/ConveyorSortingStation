import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";

export const defaults = {
  gateMs: 4100,
  confirmMs: 10000,
  confidence: 0.60,
  mode: "timer",
  aliases: { a: ["SORT-A"], b: ["SORT-B"] },
};

function actuation(row) {
  return row.actuation_id ? {
    commandId: row.actuation_id,
    status: row.actuation_state,
    confirmBy: row.actuation_deadline,
    confirmTick: row.actuation_deadline_tick,
    closedAt: row.actuation_closed_at,
    reason: row.actuation_reason,
    receipt: row.receipt_result ? {
      outcome: row.receipt_result, source: row.receipt_source, at: row.receipt_at,
      observedRoute: row.observed_route,
    } : null,
  } : null;
}

function parcel(row) {
  if (!row) return null;
  return {
    seq: row.seq, id: row.public_id, input: row.input, mode: row.mode,
    scannedAt: row.scanned_at, gateMs: row.gate_ms, hasImage: !!row.image_hash,
    gateDeadlineTick: row.scanned_tick == null ? null : row.scanned_tick + row.gate_ms,
    vision: row.analysis, prediction: row.prediction ? JSON.parse(row.prediction) : null,
    route: row.route, reason: row.reason, decidedAt: row.decided_at, elapsedMs: row.elapsed_ms,
    actuation: actuation(row), needsReview: !!row.needs_review,
    resolution: row.resolution, note: row.review_note, reviewedAt: row.reviewed_at,
  };
}

export class StationStore {
  constructor(file, { monotonicNow = () => Math.trunc(performance.now()), wallNow = Date.now } = {}) {
    this.monotonicNow = monotonicNow;
    this.wallNow = wallNow;
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(String.raw`
        PRAGMA busy_timeout=1500;
        PRAGMA locking_mode=EXCLUSIVE;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS settings (
          key INTEGER PRIMARY KEY CHECK (key = 1), value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS parcels (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          public_id TEXT NOT NULL UNIQUE,
          input TEXT NOT NULL,
          mode TEXT NOT NULL,
          scanned_at INTEGER NOT NULL,
          scanned_tick INTEGER,
          gate_ms INTEGER NOT NULL,
          rules TEXT NOT NULL,
          image_hash TEXT,
          analysis TEXT NOT NULL,
          prediction TEXT,
          route TEXT,
          reason TEXT,
          decided_at INTEGER,
          elapsed_ms INTEGER,
          resolution TEXT,
          review_note TEXT,
          reviewed_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS images (
          seq INTEGER PRIMARY KEY REFERENCES parcels(seq),
          mime TEXT NOT NULL,
          bytes BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS audit (
          seq INTEGER NOT NULL REFERENCES parcels(seq),
          ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          detail TEXT
        );
        CREATE INDEX IF NOT EXISTS audit_parcel ON audit(seq, ordinal);
        CREATE TABLE IF NOT EXISTS actuations (
          seq INTEGER PRIMARY KEY REFERENCES parcels(seq),
          command_id TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL CHECK (state IN ('pending','applied','failed','unconfirmed')),
          deadline INTEGER NOT NULL,
          deadline_tick INTEGER,
          closed_at INTEGER,
          reason TEXT,
          receipt_result TEXT,
          receipt_source TEXT,
          receipt_at INTEGER,
          observed_route TEXT CHECK (observed_route IN ('a','b','manual'))
        );
      `);
      this.migrateActuationView();
      this.db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(1,?)").run(JSON.stringify(defaults));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  migrateActuationView() {
    const actuationColumns = new Set(this.db.prepare("PRAGMA table_info(actuations)").all().map(column => column.name));
    const hasObservation = actuationColumns.has("observed_route");
    const hasDeadlineTick = actuationColumns.has("deadline_tick");
    const hasScanTick = this.db.prepare("PRAGMA table_info(parcels)").all().some(column => column.name === "scanned_tick");
    const view = this.db.prepare("SELECT name FROM sqlite_schema WHERE name='station_parcels' AND type='view'").get();
    if (hasObservation && hasDeadlineTick && hasScanTick && view) return;
    this.transaction(() => {
      if (!hasObservation) {
        this.db.exec("ALTER TABLE actuations ADD COLUMN observed_route TEXT CHECK (observed_route IN ('a','b','manual'))");
      }
      if (!hasDeadlineTick) this.db.exec("ALTER TABLE actuations ADD COLUMN deadline_tick INTEGER");
      if (!hasScanTick) this.db.exec("ALTER TABLE parcels ADD COLUMN scanned_tick INTEGER");
      this.db.exec(`
        DROP INDEX IF EXISTS actuation_pending;
        CREATE INDEX IF NOT EXISTS actuation_pending_tick ON actuations(deadline_tick) WHERE state='pending';
        DROP VIEW IF EXISTS station_parcels;
        CREATE VIEW station_parcels AS
          SELECT parcels.*,
            actuations.command_id AS actuation_id,
            actuations.state AS actuation_state,
            actuations.deadline AS actuation_deadline,
            actuations.deadline_tick AS actuation_deadline_tick,
            actuations.closed_at AS actuation_closed_at,
            actuations.reason AS actuation_reason,
            actuations.receipt_result, actuations.receipt_source, actuations.receipt_at,
            actuations.observed_route,
            (parcels.resolution IS NULL AND (
              parcels.route='manual' AND coalesce(actuations.state,'')<>'pending'
              OR actuations.state IN ('failed','unconfirmed')
            )) AS needs_review
          FROM parcels LEFT JOIN actuations USING (seq);
      `);
    });
  }

  transaction(action) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  settings() {
    return { ...defaults, ...JSON.parse(this.db.prepare("SELECT value FROM settings WHERE key=1").get().value) };
  }

  saveSettings(settings) {
    this.db.prepare("UPDATE settings SET value=? WHERE key=1").run(JSON.stringify(settings));
  }

  row(id) {
    return this.db.prepare("SELECT * FROM station_parcels WHERE public_id=?").get(id);
  }

  get(id) {
    return parcel(this.row(id));
  }

  bySequence(seq) {
    return this.db.prepare("SELECT * FROM station_parcels WHERE seq=?").get(seq);
  }

  audit(seq, kind, detail = null) {
    this.db.prepare("INSERT INTO audit(seq,at,kind,detail) VALUES(?,?,?,?)")
      .run(seq, this.wallNow(), kind, detail === null ? null : JSON.stringify(detail));
  }

  create({ id, input, mode, settings, image }) {
    return this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO parcels (public_id,input,mode,scanned_at,scanned_tick,gate_ms,rules,image_hash,analysis)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(id, input, mode, this.wallNow(), this.monotonicNow(), settings.gateMs, JSON.stringify(settings),
        image?.hash ?? null, input === "vision" ? "reading" : "waiting");
      if (image) {
        this.db.prepare("INSERT INTO images(seq,mime,bytes) VALUES(?,?,?)")
          .run(inserted.lastInsertRowid, image.mime, image.bytes);
      }
      this.audit(inserted.lastInsertRowid, "scanned", { input, mode, gateMs: settings.gateMs });
      return this.row(id);
    });
  }

  savePrediction(seq, prediction) {
    return this.transaction(() => {
      const changed = this.db.prepare(
        "UPDATE parcels SET prediction=?, analysis='reporting' WHERE seq=? AND prediction IS NULL",
      ).run(JSON.stringify(prediction), seq).changes;
      if (!changed) return false;
      this.audit(seq, "prediction", { route: prediction.route, cause: prediction.cause });
      return true;
    });
  }

  resultStatus(seq, status) {
    this.transaction(() => {
      this.db.prepare("UPDATE parcels SET analysis=? WHERE seq=?").run(status, seq);
      this.audit(seq, status);
    });
  }

  decide(seq, route, reason, elapsedMs = null, actualGate = false) {
    const at = this.wallNow();
    return this.transaction(() => {
      const changed = this.db.prepare(`
        UPDATE parcels SET route=?,reason=?,decided_at=?,elapsed_ms=? WHERE seq=? AND route IS NULL
      `).run(route, reason, at, elapsedMs, seq).changes;
      if (!changed) return false;
      this.audit(seq, "decision", { route, reason, elapsedMs });
      const row = this.bySequence(seq);
      if (actualGate && row.mode === "sensor") {
        const commandId = randomUUID();
        const confirmMs = JSON.parse(row.rules).confirmMs ?? defaults.confirmMs;
        const confirmBy = at + confirmMs;
        this.db.prepare("INSERT INTO actuations(seq,command_id,state,deadline,deadline_tick) VALUES(?,?,'pending',?,?)")
          .run(seq, commandId, confirmBy, this.monotonicNow() + confirmMs);
        this.audit(seq, "actuation_issued", { commandId, route, confirmBy });
      }
      return !!changed;
    });
  }

  unconfirm(seq, now, reason) {
    const updated = this.db.prepare(
      "UPDATE actuations SET state='unconfirmed',closed_at=?,reason=? WHERE seq=? AND state='pending'",
    ).run(now, reason, seq).changes;
    if (updated) this.audit(seq, "actuation_unconfirmed", { reason });
  }

  expireActuations() {
    const expired = this.db.prepare(`
      SELECT seq FROM actuations WHERE state='pending' AND (deadline_tick IS NULL OR deadline_tick<=?)
    `).all(this.monotonicNow());
    if (!expired.length) return;
    const now = this.wallNow();
    this.transaction(() => {
      for (const { seq } of expired) this.unconfirm(seq, now, "timeout");
    });
  }

  recordActuation(seq, { commandId, outcome, source, observedRoute = null }) {
    const now = this.wallNow();
    return this.transaction(() => {
      let current = this.db.prepare("SELECT * FROM actuations WHERE seq=?").get(seq);
      if (!current || current.command_id !== commandId) return "unknown";
      if (current.receipt_result) {
        return current.receipt_result === outcome && current.observed_route === observedRoute ? "duplicate" : "conflict";
      }
      if (current.state === "pending" && (current.deadline_tick == null || this.monotonicNow() >= current.deadline_tick)) {
        this.unconfirm(seq, now, "timeout");
        current = this.db.prepare("SELECT * FROM actuations WHERE seq=?").get(seq);
      }
      if (current.state === "pending") {
        const route = this.bySequence(seq).route;
        const mismatch = observedRoute !== null && observedRoute !== route;
        const status = mismatch ? "failed" : outcome;
        const reason = mismatch ? "route_mismatch" : null;
        this.db.prepare(String.raw`
          UPDATE actuations SET state=?,closed_at=?,reason=?,receipt_result=?,receipt_source=?,receipt_at=?,
            observed_route=? WHERE seq=?
        `).run(status, now, reason, outcome, source, now, observedRoute, seq);
        this.audit(seq, "actuation_" + status, { commandId, source, observedRoute, reason });
        return "recorded";
      }
      this.db.prepare("UPDATE actuations SET receipt_result=?,receipt_source=?,receipt_at=?,observed_route=? WHERE seq=?")
        .run(outcome, source, now, observedRoute, seq);
      this.audit(seq, "actuation_late", { commandId, outcome, source, observedRoute });
      return "late";
    });
  }

  recover(reason) {
    return this.transaction(() => {
      const open = this.db.prepare("SELECT seq FROM parcels WHERE route IS NULL").all();
      const at = this.wallNow();
      this.db.prepare(`
        UPDATE parcels SET route='manual',reason=?,decided_at=? WHERE route IS NULL
      `).run(reason, at);
      for (const row of open) this.audit(row.seq, "decision", { route: "manual", reason });
      this.db.exec("UPDATE parcels SET analysis='interrupted' WHERE analysis IN ('reading','reporting')");
      if (reason === "restarted") {
        const pending = this.db.prepare("SELECT seq FROM actuations WHERE state='pending'").all();
        for (const { seq } of pending) this.unconfirm(seq, at, "restarted");
      }
      return open.length;
    });
  }

  review(seq, resolution, note) {
    return this.transaction(() => {
      const changed = this.db.prepare(`
        UPDATE parcels SET resolution=?,review_note=?,reviewed_at=?
        WHERE seq=? AND seq IN (SELECT seq FROM station_parcels WHERE needs_review)
      `).run(resolution, note, this.wallNow(), seq).changes;
      if (changed) this.audit(seq, "reviewed", { resolution, note });
      return !!changed;
    });
  }

  image(seq) {
    return this.db.prepare("SELECT mime,bytes FROM images WHERE seq=?").get(seq);
  }

  detail(id) {
    const row = this.row(id);
    if (!row) return null;
    const events = this.db.prepare("SELECT at,kind,detail FROM audit WHERE seq=? ORDER BY ordinal")
      .all(row.seq).map(event => ({ ...event, detail: event.detail && JSON.parse(event.detail) }));
    return { parcel: parcel(row), events };
  }

  list(view, before = Number.MAX_SAFE_INTEGER, limit = 80, query = "") {
    const filter = view === "review" ? "AND needs_review" :
      view === "active" ? "AND (route IS NULL OR actuation_state='pending')" : "";
    const rows = this.db.prepare(`
      SELECT * FROM station_parcels
      WHERE seq < ? ${filter} AND instr(upper(public_id), upper(?)) > 0
      ORDER BY seq DESC LIMIT ?
    `).all(before, query, limit + 1);
    return {
      parcels: rows.slice(0, limit).map(parcel),
      before: rows.length > limit ? rows[limit - 1].seq : null,
    };
  }

  summary() {
    return this.db.prepare(`
      SELECT count(*) AS total,
        count(*) FILTER (WHERE route IS NULL) AS scanning,
        count(*) FILTER (WHERE actuation_state='pending') AS confirming,
        count(*) FILTER (WHERE route IS NULL OR actuation_state='pending') AS active,
        count(*) FILTER (WHERE route='a' AND (mode='timer' OR actuation_state='applied')) AS a,
        count(*) FILTER (WHERE route='b' AND (mode='timer' OR actuation_state='applied')) AS b,
        count(*) FILTER (WHERE needs_review) AS review
      FROM station_parcels
    `).get();
  }

  revision() {
    return this.db.prepare("SELECT coalesce(max(ordinal),0) AS revision FROM audit").get().revision;
  }

  historySnapshot() {
    return this.db.prepare(`
      SELECT public_id, scanned_at, mode, route, reason, decided_at, elapsed_ms, resolution,
        actuation_state, receipt_result, receipt_at, observed_route, actuation_reason
      FROM station_parcels ORDER BY seq DESC
    `).all();
  }

  close() { this.db.close(); }
}
