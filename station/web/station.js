const byId = id => document.getElementById(id);
const routeNames = { a: "Sort A", b: "Sort B", manual: "수동 검사", hold: "보류" };
const reasonNames = {
  matched: "라벨 규칙 일치",
  no_result: "마감 전에 판정이 도착하지 않음",
  unmatched: "자동 분류 기준 미충족",
  gate_missing: "게이트 도착 신호 없음",
  restarted: "운영 콘솔 재시작",
  controller_offline: "제어기 연결이 끊김",
  ambiguous: "두 경로의 라벨이 동시에 인식됨",
  low_confidence: "최소 인식 신뢰도 미달",
  unrecognized: "분류 규칙에 맞는 라벨 없음",
  vision_error: "사진을 읽지 못함",
  vision_busy: "인식 대기열이 가득 참",
};
const observationNames = {
  reading: "사진 판독 중", reporting: "판정 전달 중", waiting: "외부 판정 대기",
  late: "마감 이후 도착", interrupted: "인식 중단",
};
const actuationNames = {
  pending: "실행 확인 대기",
  applied: "실행 확인 완료",
  failed: "설비 실행 실패",
  unconfirmed: "설비 실행 미확인",
};
const time = new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const timestamp = new Intl.DateTimeFormat("ko-KR", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", hourCycle: "h23",
});
const views = ["operate", "review", "history", "settings"];
const tables = {
  active: ["상자", "상태", "남은 시간", "작업"],
  recent: ["상자", "분류 시각", "경로", "상태"],
  review: ["상자", "분류 시각", "사유", "검사"],
  history: ["상자", "분류 시각", "경로", "처리 상태"],
};

let snapshot = null;
let snapshotAt = 0;
let currentView = null;
let currentPhoto = null;
let previewUrl = null;
let cameraStream = null;
let cameraVersion = 0;
let preparingPhoto = false;
let submitting = false;
let refreshing = false;
let inspected = null;
let inspectedRecord = null;
let detailGeneration = 0;
let acknowledging = false;
let notification;
const pagination = {
  review: { cursor: null, query: "", rows: [], generation: 0, revision: null, expanded: false, loading: false },
  history: { cursor: null, query: "", rows: [], generation: 0, revision: null, expanded: false, loading: false },
};
const tableSignatures = new Map();

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function feedback(id, text = "", error = false) {
  const target = byId(id);
  target.hidden = !text;
  target.dataset.error = String(error);
  target.textContent = text;
}

function notify(text) {
  clearTimeout(notification);
  feedback("system-message", text);
  notification = setTimeout(() => feedback("system-message"), 4500);
}

async function api(path, { method = "GET", payload } = {}) {
  const response = await fetch(path, {
    method, cache: "no-store", signal: AbortSignal.timeout(13000),
    ...(payload !== undefined && {
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error ?? "요청을 완료하지 못했습니다.");
  }
  return response.json();
}

function recordPath(id, action = "") {
  return "/api/parcels/" + encodeURIComponent(id) + (action ? "/" + action : "");
}

function reason(record) {
  if (!record.route) return "처리 중";
  if (record.route === "manual" && record.prediction?.cause &&
      record.reason === "unmatched") {
    return reasonNames[record.prediction.cause] ?? reasonNames.unmatched;
  }
  return reasonNames[record.reason] ?? "—";
}

function observation(record) {
  if (record.vision === "late") return observationNames.late;
  return (record.prediction?.route && routeNames[record.prediction.route]) ||
    reasonNames[record.prediction?.cause] || observationNames[record.vision] || "판정 대기";
}

function actuationLabel(record) {
  const status = record.actuation?.status;
  if (record.actuation?.reason === "route_mismatch") return "이동 경로 불일치";
  if (status === "unconfirmed") {
    return record.actuation.reason === "restarted" ? "재시작으로 실행 미확인" : "실행 확인 기한 초과";
  }
  if (status) return actuationNames[status];
  if (record.mode === "sensor" && ["a", "b"].includes(record.route)) return "실행 확인 기록 없음";
  return null;
}

function resultPill(record) {
  const recorded = record.mode === "timer" || record.route === "manual" || record.actuation?.status === "applied";
  return element("span", routeNames[record.route] ?? "처리 중",
    "status-pill " + (recorded ? record.route ?? "" : ""));
}

function recordButton(record, label = record.id) {
  const button = element("button", label, label === record.id ? "text-button identifier" : "button quiet event-button");
  button.type = "button";
  button.dataset.detail = record.id;
  return button;
}

function remaining(deadline, wallTime) {
  if (deadline != null && snapshot?.clockTick != null) {
    return deadline - snapshot.clockTick - (performance.now() - snapshotAt);
  }
  return wallTime - Date.now();
}

function tick() {
  document.querySelectorAll("[data-deadline]").forEach(cell => {
    const ms = remaining(cell.dataset.tick !== undefined ? Number(cell.dataset.tick) : null, Number(cell.dataset.deadline));
    cell.textContent = ms > 0 ? (ms / 1000).toFixed(1) + "초" :
      cell.dataset.mode === "sensor" ? "도착 신호 대기" :
      cell.dataset.mode === "actuation" ? "확인 기한 초과" : "분류 중";
  });
}

function cellsFor(kind, record) {
  const id = recordButton(record);
  const decided = record.decidedAt ? timestamp.format(record.decidedAt) : "—";
  if (kind === "active") {
    const elapsed = element("span", "", "countdown");
    if (record.actuation?.status === "pending") {
      elapsed.dataset.deadline = String(record.actuation.confirmBy);
      if (record.actuation.confirmTick != null) elapsed.dataset.tick = String(record.actuation.confirmTick);
      elapsed.dataset.mode = "actuation";
      return [id, routeNames[record.route] + " · 실행 확인 대기", elapsed, recordButton(record, "실행 확인")];
    }
    elapsed.dataset.deadline = String(record.scannedAt + record.gateMs);
    if (record.gateDeadlineTick != null) elapsed.dataset.tick = String(record.gateDeadlineTick);
    elapsed.dataset.mode = record.mode;
    const gate = record.mode === "sensor" ? element("button", "도착 신호", "button quiet event-button") : "시간 기준";
    if (record.mode === "sensor") {
      gate.dataset.gate = record.id;
      gate.type = "button";
    }
    return [id, observation(record), elapsed, gate];
  }
  if (kind === "review") {
    const issue = ["failed", "unconfirmed"].includes(record.actuation?.status);
    return [id, decided, issue ? actuationLabel(record) : reason(record), recordButton(record, "검사 열기")];
  }
  if (kind === "history") return [id, decided, resultPill(record),
    record.resolution ? routeNames[record.resolution] :
      record.needsReview ? "검사 대기" : actuationLabel(record) ?? "—"];
  return [id, decided, resultPill(record),
    record.actuation?.status === "applied" && record.route === "manual" ? reason(record) :
      actuationLabel(record) ?? reason(record)];
}

function renderTable(kind, rows) {
  const signature = JSON.stringify(rows);
  if (tableSignatures.get(kind) === signature) return;
  tableSignatures.set(kind, signature);
  const target = byId(kind + "-list");
  if (!rows.length) {
    const empty = { active: "현재 처리 중인 상자가 없습니다.", recent: "상자를 등록하면 분류 결과가 여기에 나옵니다.",
      review: "검사 대기 중인 상자가 없습니다.", history: "조건에 맞는 상자가 없습니다." };
    target.replaceChildren(element("p", empty[kind], "empty"));
    return;
  }
  const table = element("table");
  const head = table.createTHead().insertRow();
  for (const title of tables[kind]) {
    const th = element("th", title);
    th.scope = "col";
    head.append(th);
  }
  const body = table.createTBody();
  for (const record of rows) {
    const tr = body.insertRow();
    for (const value of cellsFor(kind, record)) tr.insertCell().append(value);
  }
  target.replaceChildren(table);
  tick();
}

function setConnection(runtime) {
  const names = { macos: "macOS 제어기 연결됨", qnx: "QNX 제어기 연결됨", posix: "제어기 연결됨" };
  const connection = byId("connection");
  connection.dataset.online = String(!!runtime);
  const label = names[runtime] ?? "제어기 연결 끊김";
  if (connection.textContent !== label) connection.textContent = label;
}

function loadRules(settings) {
  byId("rule-gate").value = (settings.gateMs / 1000).toString();
  byId("rule-confirm").value = (settings.confirmMs / 1000).toString();
  byId("rule-confidence").value = (settings.confidence * 100).toFixed(2).replace(/\.?0+$/, "");
  if (settings.confidence === 0) byId("rule-confidence").value = "0";
  byId("rule-mode").value = settings.mode;
  byId("rule-a").value = settings.aliases.a.join("\n");
  byId("rule-b").value = settings.aliases.b.join("\n");
}

function syncScan() {
  byId("register").disabled = submitting || preparingPhoto || !currentPhoto || !snapshot?.runtime;
  byId("photo").disabled = submitting || preparingPhoto;
  byId("take-photo").disabled = submitting || preparingPhoto;
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const incoming = await api("/api/state");
    const fresh = !snapshot;
    snapshot = incoming;
    snapshotAt = performance.now();
    setConnection(snapshot.runtime);
    for (const name of ["active", "a", "b", "review"]) byId("stat-" + name).textContent = snapshot.summary[name];
    byId("active-count").textContent = snapshot.summary.active;
    byId("review-badge").hidden = snapshot.summary.review === 0;
    byId("review-badge").textContent = snapshot.summary.review;
    byId("operating-rule").textContent = "판정 마감 " + (snapshot.settings.gateMs / 1000).toFixed(2) +
      "초 · 최소 신뢰도 " + Math.round(snapshot.settings.confidence * 100) + "%";
    byId("example-labels").textContent = snapshot.settings.aliases.a[0] + " · " + snapshot.settings.aliases.b[0];
    if (fresh) {
      loadRules(snapshot.settings);
      byId("gate-mode").value = snapshot.settings.mode;
    }
    renderTable("active", [...snapshot.active].reverse());
    renderTable("recent", snapshot.recent.filter(record => record.route).slice(0, 10));
    const view = currentView;
    const page = pagination[view];
    if (page) {
      const changed = page.revision !== snapshot.revision;
      if (changed && !page.expanded && !page.loading) await loadPage(view, false);
      byId(view + "-reload").hidden = !page.expanded || page.revision === snapshot.revision;
    }
    if (!acknowledging && inspectedRecord?.actuation?.status === "pending" && byId("parcel-dialog").open) {
      const observed = snapshot.recent.find(record => record.id === inspected);
      if ((observed && observed.actuation?.status !== "pending") ||
          (!observed && remaining(inspectedRecord.actuation.confirmTick, inspectedRecord.actuation.confirmBy) <= 0)) {
        await openDetail(inspected);
      }
    }
  } catch {
    setConnection(null);
    if (snapshot) snapshot.runtime = null;
  } finally {
    syncScan();
    refreshing = false;
  }
}

async function loadPage(view, append) {
  const state = pagination[view];
  if (!state) return;
  const generation = ++state.generation;
  state.loading = true;
  const params = new URLSearchParams({ view, q: state.query });
  if (append && state.cursor) params.set("before", String(state.cursor));
  try {
    const data = await api("/api/parcels?" + params);
    if (state.generation !== generation) return;
    state.rows = append ? state.rows.concat(data.parcels) : data.parcels;
    state.cursor = data.before;
    state.expanded = append;
    if (!append) state.revision = data.revision;
    renderTable(view, state.rows);
    byId(view + "-more").hidden = state.cursor === null;
    byId(view + "-reload").hidden = !append || state.revision === snapshot?.revision;
  } catch (error) {
    if (state.generation === generation) notify(error.message);
  } finally {
    if (state.generation === generation) state.loading = false;
  }
}

function switchView() {
  const view = location.hash.slice(1);
  currentView = views.includes(view) ? view : "operate";
  for (const pane of document.querySelectorAll("[data-pane]")) pane.hidden = pane.id !== currentView;
  for (const page of document.querySelectorAll("nav [data-view]")) {
    if (page.dataset.view === currentView) page.setAttribute("aria-current", "page");
    else page.removeAttribute("aria-current");
  }
  if (currentView !== "operate") stopCamera();
  if (pagination[currentView]) void loadPage(currentView, false);
}

function renderCapture() {
  byId("camera").hidden = !cameraStream || !!currentPhoto;
  byId("photo-preview").hidden = !currentPhoto;
  byId("camera-placeholder").hidden = !!currentPhoto || !!cameraStream;
  byId("take-photo").hidden = !cameraStream;
  byId("take-photo").textContent = currentPhoto ? "다시 촬영" : "사진 촬영";
  byId("open-camera").textContent = cameraStream ? "카메라 끄기" : "카메라 켜기";
}

function stopCamera() {
  cameraVersion++;
  const wasLive = Boolean(cameraStream);
  for (const track of cameraStream?.getTracks() ?? []) track.stop();
  cameraStream = null;
  byId("camera").srcObject = null;
  renderCapture();
  if (wasLive && !currentPhoto) feedback("photo-state", "JPEG 또는 PNG");
}

async function camera() {
  if (cameraStream) { stopCamera(); return; }
  if (!navigator.mediaDevices?.getUserMedia) {
    feedback("photo-state", "이 브라우저에서 카메라를 열 수 없습니다. 사진을 선택하세요.", true);
    return;
  }
  const version = ++cameraVersion;
  const button = byId("open-camera");
  button.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1920 }, height: { ideal: 1080 }, facingMode: { ideal: "environment" } },
      audio: false,
    });
    if (version !== cameraVersion) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    cameraStream = stream;
    for (const track of stream.getVideoTracks()) track.addEventListener("ended", () => {
      if (cameraStream !== stream) return;
      stopCamera();
      feedback("photo-state", "카메라 연결이 끊겼습니다.", true);
    }, { once: true });
    const video = byId("camera");
    video.srcObject = stream;
    renderCapture();
    feedback("photo-state", "라벨에 초점을 맞추고 사진을 촬영하세요.");
    await video.play();
  } catch {
    if (version === cameraVersion) {
      stopCamera();
      feedback("photo-state", "카메라를 열 수 없습니다. 브라우저 접근 권한을 확인하거나 사진을 선택하세요.", true);
    }
  } finally {
    button.disabled = false;
  }
}

function jpeg(source, width, height) {
  if (!width || !height) return Promise.reject(new Error("사진을 아직 읽을 수 없습니다."));
  const scale = Math.min(1, 2000 / Math.max(width, height));
  const canvas = element("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d", { alpha: false });
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new Error("사진을 변환할 수 없습니다.")), "image/jpeg", 0.92,
  ));
}

function setPhoto(blob, label) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  currentPhoto = blob ? { blob, id: "BOX-" + crypto.randomUUID().slice(0, 8).toUpperCase() } : null;
  previewUrl = blob ? URL.createObjectURL(blob) : null;
  const img = byId("photo-preview");
  if (previewUrl) img.src = previewUrl;
  else img.removeAttribute("src");
  renderCapture();
  feedback("photo-state", label || (cameraStream ? "다음 라벨을 촬영하세요." : "JPEG 또는 PNG"));
  syncScan();
}

function base64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("첨부한 사진을 읽을 수 없습니다."));
    reader.readAsDataURL(blob);
  });
}

const eventNames = {
  scanned: "상자 등록", prediction: "인식 결과 도착", decision: "분류 결정",
  accepted: "인식 결과 반영", late: "늦은 판정 무시", interrupted: "인식이 중단됨", reviewed: "검사 결과 저장",
  actuation_issued: "설비 실행 명령 발행", actuation_applied: "실행 확인 기록",
  actuation_failed: "실행 실패 기록", actuation_unconfirmed: "실행 미확인",
  actuation_late: "기한 이후 실행 응답 기록",
};

function fieldsFor(record) {
  const observations = record.prediction?.candidates?.slice(0, 5).map(candidate =>
    candidate.value + " (" + Math.round(candidate.confidence * 100) + "%)") ?? [];
  const readingMs = record.prediction?.elapsedMs;
  const receipt = record.actuation?.receipt;
  return [
    ["등록 시각", timestamp.format(record.scannedAt)],
    ["판정 마감", (record.gateMs / 1000).toFixed(2) + "초"],
    ["라벨", observations.length ? observations.join(" · ") : observation(record)],
    ...(Number.isFinite(readingMs) ? [["이미지 인식", Math.round(readingMs) + " ms"]] : []),
    ["분류 경로", routeNames[record.route] ?? "처리 중"],
    ...(receipt?.observedRoute ? [["실제 이동 경로", routeNames[receipt.observedRoute]]] : []),
    ["분류 사유", reason(record)],
    ...(receipt ? [["실행 응답", (receipt.source === "operator" ? "작업자" : "설비") + " · " +
      (receipt.outcome === "applied" ? "이동 확인" : "실행 실패") + " · " + time.format(receipt.at)]] : []),
    ...(record.resolution ? [["검사 결과", routeNames[record.resolution]], ["메모", record.note || "—"]] : []),
  ];
}

function showDetail(data) {
  const { parcel: record, events } = data;
  inspectedRecord = record;
  byId("detail-title").textContent = record.id;
  byId("detail-status").textContent = actuationLabel(record) ?? routeNames[record.route] ?? "처리 중";
  const image = byId("detail-image");
  image.hidden = !record.hasImage;
  if (record.hasImage) image.src = recordPath(record.id, "image");
  else image.removeAttribute("src");
  byId("detail-fields").replaceChildren(...fieldsFor(record).flatMap(([term, value]) => [
    element("dt", term), element("dd", value),
  ]));
  byId("detail-events").replaceChildren(...events.map(event => {
    const li = element("li");
    let label = eventNames[event.kind] ?? event.kind;
    if (event.kind === "decision") label += " · " + routeNames[event.detail.route];
    li.append(element("time", time.format(event.at)), element("span", label));
    return li;
  }));
  byId("actuation-actions").hidden = record.actuation?.status !== "pending";
  const observed = byId("observed-route");
  if (record.actuation?.status === "pending" && observed.dataset.command !== record.actuation.commandId) {
    observed.dataset.command = record.actuation.commandId;
    observed.value = record.route;
  }
  byId("resolve-form").hidden = !record.needsReview;
}

async function openDetail(id) {
  const generation = ++detailGeneration;
  const changed = inspected !== id;
  inspected = id;
  if (changed) {
    byId("resolve-form").reset();
    feedback("detail-message");
  }
  try {
    const data = await api(recordPath(id));
    if (inspected !== id || generation !== detailGeneration) return;
    showDetail(data);
    const dialog = byId("parcel-dialog");
    if (!dialog.open) dialog.showModal();
  } catch (error) { notify(error.message); }
}

for (const view of ["review", "history"]) {
  byId(view + "-search").addEventListener("submit", event => {
    event.preventDefault();
    const state = pagination[view];
    state.query = byId(view + "-query").value.trim();
    void loadPage(view, false);
  });
  byId(view + "-more").addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    await loadPage(view, true);
    button.disabled = false;
  });
  byId(view + "-reload").addEventListener("click", () => void loadPage(view, false));
}

document.addEventListener("click", async event => {
  const view = event.target.closest("[data-view]");
  const detail = event.target.closest("[data-detail]");
  const gate = event.target.closest("[data-gate]");
  if (view) location.hash = view.dataset.view;
  if (detail) void openDetail(detail.dataset.detail);
  if (!gate) return;
  gate.disabled = true;
  try {
    const result = await api(recordPath(gate.dataset.gate, "gate"), { method: "POST", payload: {} });
    notify(result.parcel.id + " · " + (actuationLabel(result.parcel) ?? routeNames[result.parcel.route] ?? "처리 중"));
    await refresh();
  } catch (error) {
    notify(error.message);
    gate.disabled = false;
  }
});

byId("open-camera").addEventListener("click", camera);
byId("photo").addEventListener("change", async event => {
  const file = event.currentTarget.files[0];
  if (!file || submitting || preparingPhoto) return;
  event.currentTarget.value = "";
  preparingPhoto = true;
  setPhoto(null, "사진을 준비 중입니다.");
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const blob = await jpeg(bitmap, bitmap.width, bitmap.height);
      stopCamera();
      setPhoto(blob, file.name);
    } finally { bitmap.close(); }
  } catch {
    feedback("photo-state", "사진을 읽을 수 없습니다. JPEG 또는 PNG 파일을 선택하세요.", true);
  } finally {
    preparingPhoto = false;
    syncScan();
  }
});
byId("take-photo").addEventListener("click", async () => {
  if (!cameraStream || submitting || preparingPhoto) return;
  if (currentPhoto) {
    setPhoto(null);
    return;
  }
  const version = cameraVersion;
  const video = byId("camera");
  preparingPhoto = true;
  syncScan();
  try {
    const blob = await jpeg(video, video.videoWidth, video.videoHeight);
    if (version === cameraVersion) setPhoto(blob, "촬영한 라벨 사진");
  } catch (error) { feedback("photo-state", error.message, true); }
  finally {
    preparingPhoto = false;
    syncScan();
  }
});

byId("scan-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!currentPhoto || submitting || preparingPhoto) return;
  const photo = currentPhoto;
  submitting = true;
  syncScan();
  feedback("scan-message", "상자를 등록하는 중입니다.");
  try {
    const id = byId("parcel-id").value.trim() || photo.id;
    const registered = await api("/api/parcels", { method: "POST", payload: {
      id, input: "vision", mode: byId("gate-mode").value,
      image: { mime: photo.blob.type, base64: await base64(photo.blob) },
    } });
    byId("parcel-id").value = "";
    setPhoto(null);
    feedback("scan-message", registered.id + " 등록 완료");
    await refresh();
  } catch (error) {
    feedback("scan-message", error.message, true);
  } finally {
    submitting = false;
    syncScan();
  }
});

byId("settings-form").addEventListener("submit", async event => {
  event.preventDefault();
  const button = byId("save-settings");
  button.disabled = true;
  try {
    const modes = byId("gate-mode");
    const usingDefault = modes.value === snapshot?.settings.mode;
    const settings = await api("/api/settings", { method: "PUT", payload: {
      gateMs: Math.round(Number(byId("rule-gate").value) * 1000),
      confirmMs: Math.round(Number(byId("rule-confirm").value) * 1000),
      confidence: Number(byId("rule-confidence").value) / 100,
      mode: byId("rule-mode").value,
      aliases: { a: byId("rule-a").value.split("\n").map(x => x.trim()).filter(Boolean),
        b: byId("rule-b").value.split("\n").map(x => x.trim()).filter(Boolean) },
    } });
    loadRules(settings);
    if (usingDefault) modes.value = settings.mode;
    feedback("rule-message", "분류 규칙을 저장했습니다.");
    await refresh();
  } catch (error) {
    feedback("rule-message", error.message, true);
  } finally { button.disabled = false; }
});

byId("close-detail").addEventListener("click", () => byId("parcel-dialog").close());
byId("parcel-dialog").addEventListener("close", () => {
  inspected = null;
  inspectedRecord = null;
});
byId("actuation-actions").addEventListener("click", async event => {
  const button = event.target.closest("[data-actuation]");
  const record = inspectedRecord;
  if (!button || !record?.actuation || acknowledging) return;
  acknowledging = true;
  const buttons = [...byId("actuation-actions").querySelectorAll("button")];
  for (const action of buttons) action.disabled = true;
  try {
    const result = await api(recordPath(record.id, "actuation"), { method: "POST", payload: {
      commandId: record.actuation.commandId, outcome: button.dataset.actuation, source: "operator",
      observedRoute: button.dataset.actuation === "applied" ? byId("observed-route").value : null,
    } });
    notify(result.id + " · " + actuationLabel(result));
    if (inspected === record.id) {
      await openDetail(record.id);
      feedback("detail-message", "실행 응답을 기록했습니다.");
    }
    await refresh();
  } catch (error) {
    if (inspected === record.id) feedback("detail-message", error.message, true);
  } finally {
    acknowledging = false;
    for (const action of buttons) action.disabled = false;
  }
});
byId("resolve-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button");
  const id = inspected;
  if (!id) return;
  submit.disabled = true;
  try {
    const updated = await api(recordPath(id, "review"), { method: "POST", payload: {
      resolution: byId("resolution").value, note: byId("review-note").value,
    } });
    if (inspected === id) {
      await openDetail(id);
      feedback("detail-message", "검사 결과를 저장했습니다.");
    }
    const view = currentView;
    const page = pagination[view];
    if (page?.expanded) {
      page.rows = view === "review" ? page.rows.filter(row => row.id !== id) :
        page.rows.map(row => row.id === id ? updated : row);
      renderTable(view, page.rows);
    } else if (page) {
      await loadPage(view, false);
    }
    await refresh();
  } catch (error) {
    if (inspected === id) feedback("detail-message", error.message, true);
  } finally { submit.disabled = false; }
});

addEventListener("pagehide", stopCamera);
addEventListener("hashchange", switchView);
switchView();
void refresh();
setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 900);
setInterval(tick, 150);
