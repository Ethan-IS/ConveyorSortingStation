const routeLabels = { a: "Sort A", b: "Sort B", manual: "Manual review" };
const laneDetails = {
  a: { y: 79, color: "#8af1b8", fill: "#1c3430", hatch: "#467766", labels: ["SORT A"] },
  b: { y: 158, color: "#9cdef2", fill: "#203442", hatch: "#45687c", labels: ["SORT B"] },
  manual: { y: 237, color: "#ffcf67", fill: "#403721", hatch: "#827041", labels: ["MANUAL", "REVIEW"] },
};
const belt = document.querySelector("#belt");
const ctx = belt.getContext("2d");
const status = document.querySelector("#run-status");
const runtime = document.querySelector("#runtime");
const latency = document.querySelector("#latency");
const latencyValue = document.querySelector("#latency-value");
const presetButtons = [...document.querySelectorAll("[data-offset]")];
const runButton = document.querySelector("#run");
const eventsList = document.querySelector("#events");
const emptyLog = document.querySelector("#empty-log");
const errorText = document.querySelector("#error");
const rows = new Map([...document.querySelectorAll("[data-box]")].map((row) => [
  Number(row.dataset.box),
  Object.fromEntries(["result", "gate", "route"].map((key) => [key, row.querySelector("[data-" + key + "]")])),
]));
const counts = {
  auto: document.querySelector("#auto-count"),
  manual: document.querySelector("#manual-count"),
  late: document.querySelector("#late-count"),
};
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const diagram = { width: 1100, height: 300, gateX: 516, centerY: 158, laneEndX: 946 };
const startX = 47;
const mono = 'ui-monospace, "SF Mono", Menlo, monospace';

let source = null;
let animation = 0;
let run = null;
let screen = { width: 1, height: 1 };

const seconds = (ms) => (ms / 1000).toFixed(2) + " s";
const boxNumber = (id) => String(id).padStart(2, "0");
const clamp = (value) => Math.max(0, Math.min(1, value));

function statusFor(phase, label) {
  status.dataset.phase = phase;
  status.textContent = label;
}

function chooseLatency() {
  const ms = Number(latency.value);
  latencyValue.value = (ms > 0 ? "+" : "") + seconds(ms);
  latency.setAttribute("aria-valuetext", ms === 0 ? "At deadline" :
    seconds(Math.abs(ms)) + (ms < 0 ? " before deadline" : " after deadline"));
  for (const button of presetButtons) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.offset) === ms));
  }
}

function enableControls(enabled) {
  for (const control of [latency, runButton, ...presetButtons]) control.disabled = !enabled;
  runButton.textContent = enabled ? (run ? "Run again" : "Run") : "Running…";
}

function laneY(x, targetY) {
  const p = clamp((x - 553) / 164);
  return diagram.centerY + (targetY - diagram.centerY) * p * p * (3 - 2 * p);
}

function track(from, to, centerAt, width, edge, surface, hatch, shift) {
  function stroke(color, lineWidth) {
    ctx.beginPath();
    for (let x = from; x < to; x += 3) ctx.lineTo(x, centerAt(x));
    ctx.lineTo(to, centerAt(to));
    ctx.lineWidth = lineWidth;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  stroke(edge, width);
  stroke(surface, width - 4);
  ctx.strokeStyle = hatch;
  ctx.lineWidth = 2.5;
  for (let x = from + 14 + shift; x < to - 14; x += 26) {
    const start = x - 7;
    const end = x + 7;
    ctx.beginPath();
    ctx.moveTo(start, centerAt(start) + width / 2 - 4);
    ctx.lineTo(end, centerAt(end) - width / 2 + 4);
    ctx.stroke();
  }
}

function tag(x, y, width, height, color, lines) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 9);
  ctx.fillStyle = "#101921";
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.font = "700 20px " + mono;
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], x + width / 2, y + height / 2 + (i - (lines.length - 1) / 2) * 21);
  }
}

function drawBox(x, y, id, color) {
  ctx.beginPath();
  ctx.roundRect(x - 37, y - 19, 74, 38, 8);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.strokeStyle = "#08131a";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.strokeStyle = "#284853";
  ctx.lineWidth = 2.5;
  for (let stripe = 0; stripe < 3; stripe++) {
    ctx.beginPath();
    ctx.moveTo(x - 28 + stripe * 8, y + 10);
    ctx.lineTo(x - 15 + stripe * 8, y - 10);
    ctx.stroke();
  }
  ctx.fillStyle = "#0b1b22";
  ctx.font = "800 24px " + mono;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillText(boxNumber(id), x + 13, y + 1);
}

function paint(elapsed) {
  const { width, height, gateX, centerY, laneEndX } = diagram;
  ctx.setTransform(screen.width / width, 0, 0, screen.height / height, 0, 0);
  ctx.fillStyle = "#0b161f";
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = "#142834";
  ctx.lineWidth = .9;
  ctx.beginPath();
  for (let x = 15; x < width; x += 27) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let y = 20; y < height; y += 26) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();

  const shift = run?.elapsed === null && !reduceMotion.matches ? (elapsed / 80) % 26 : 0;
  for (const lane of Object.values(laneDetails)) {
    track(544, laneEndX, (x) => laneY(x, lane.y), 21, lane.color, lane.fill, lane.hatch, shift);
    tag(955, lane.y - (lane.labels.length === 1 ? 19 : 27),
        128, lane.labels.length === 1 ? 38 : 54, lane.color, lane.labels);
  }
  track(20, 560, () => centerY, 47, "#91adbc", "#1a2b37", "#456172", shift);

  ctx.beginPath();
  ctx.setLineDash([11, 7]);
  ctx.moveTo(gateX, 58);
  ctx.lineTo(gateX, 208);
  ctx.strokeStyle = "#ffcf67";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.setLineDash([]);
  tag(gateX - 77, 25, 154, 33, "#ffcf67", ["SORT GATE"]);

  if (!run) return;
  const laneOccupancy = { a: 0, b: 0, manual: 0 };
  for (const box of run.boxes) {
    if (box.scanned === null) continue;
    const progress = clamp((elapsed - box.scanned) / (box.gate_ms - box.scan_ms));
    let x = startX + (gateX - startX) * progress;
    let y = centerY;
    let color = "#d7e3e7";
    if (box.route) {
      const lane = laneDetails[box.route];
      const destination = 867 - laneOccupancy[box.route] * 90;
      laneOccupancy[box.route]++;
      const travel = clamp((elapsed - box.routedAt) / run.afterGate);
      x = gateX + (destination - gateX) * travel;
      y = laneY(x, lane.y);
      color = lane.color;
    }
    drawBox(x, y, box.id, color);
  }
}

function elapsedNow() {
  return run ? run.elapsed ?? Math.min(run.finish, performance.now() - run.started) : 0;
}

function animate() {
  paint(elapsedNow());
  if (run?.elapsed === null && !reduceMotion.matches) animation = requestAnimationFrame(animate);
}

function addLog(event, label, route) {
  const li = document.createElement("li");
  const time = document.createElement("time");
  const text = document.createElement("span");
  li.dataset.route = route;
  time.textContent = seconds(event.t_ms);
  time.dateTime = "PT" + event.t_ms / 1000 + "S";
  text.textContent = label;
  li.append(time, text);
  eventsList.append(li);
  emptyLog.hidden = true;
}

function closeRun(message) {
  source?.close();
  source = null;
  cancelAnimationFrame(animation);
  if (message) {
    if (run) run.elapsed = elapsedNow();
    statusFor("error", "Run failed");
    errorText.textContent = message;
    errorText.hidden = false;
  } else {
    statusFor("complete", "Run complete");
  }
  paint(elapsedNow());
  enableControls(true);
}

function showEvent(event) {
  if (event.kind === "error") {
    closeRun(event.message);
    return;
  }
  if (event.kind === "start") {
    const runtimeLabel = {
      macos: "macOS simulation",
      posix: "POSIX simulation",
      qnx: "QNX runtime · native timer pulses",
    };
    runtime.textContent = (runtimeLabel[event.runtime] ?? "Local simulator") + " · simulated AI responses";
    run = {
      started: performance.now(), elapsed: null, finish: event.finish_ms,
      afterGate: event.after_gate_ms, auto: 0, manual: 0, late: 0,
      boxes: event.boxes.map((box) => ({ ...box, scanned: null, route: null })),
    };
    document.querySelector("#gate-window").textContent = seconds(event.gate_window_ms);
    for (const box of run.boxes) rows.get(box.id).gate.textContent = seconds(box.gate_ms);
    animate();
    return;
  }

  if (event.kind === "finish") {
    run.elapsed = event.t_ms;
    closeRun();
    return;
  }

  const box = run.boxes.find((item) => item.id === event.box);
  const row = rows.get(event.box);
  if (event.kind === "scan") {
    box.scanned = event.t_ms;
  } else if (event.kind === "result" || event.kind === "late") {
    row.result.textContent = seconds(event.t_ms);
    if (event.kind === "late") {
      row.result.dataset.late = "true";
      counts.late.textContent = ++run.late;
      addLog(event, "Box " + boxNumber(box.id) + " late result ignored", "manual");
    }
  } else if (event.kind === "route") {
    box.route = event.route;
    box.routedAt = event.t_ms;
    row.route.textContent = routeLabels[event.route];
    row.route.dataset.value = event.route;
    if (event.route === "manual") counts.manual.textContent = ++run.manual;
    else counts.auto.textContent = ++run.auto;
    addLog(event, "Box " + boxNumber(box.id) + " → " + routeLabels[event.route], event.route);
  }
  if (reduceMotion.matches) paint(elapsedNow());
}

for (const button of presetButtons) {
  button.addEventListener("click", () => {
    latency.value = button.dataset.offset;
    chooseLatency();
  });
}
latency.addEventListener("input", chooseLatency);
runButton.addEventListener("click", () => {
  if (source) return;
  run = null;
  paint(0);
  eventsList.replaceChildren();
  emptyLog.hidden = false;
  errorText.hidden = true;
  for (const cell of Object.values(counts)) cell.textContent = "0";
  for (const row of rows.values()) {
    row.result.textContent = "—";
    delete row.result.dataset.late;
    row.route.textContent = "—";
    delete row.route.dataset.value;
  }
  statusFor("running", "Run in progress");
  enableControls(false);
  source = new EventSource("/events?offset=" + latency.value);
  source.onmessage = ({ data }) => showEvent(JSON.parse(data));
  source.onerror = () => closeRun("The connection to the engine ended early.");
});

new ResizeObserver(([entry]) => {
  const { width, height } = entry.contentRect;
  screen = { width: Math.round(width * devicePixelRatio), height: Math.round(height * devicePixelRatio) };
  belt.width = screen.width;
  belt.height = screen.height;
  paint(elapsedNow());
}).observe(belt);
chooseLatency();
