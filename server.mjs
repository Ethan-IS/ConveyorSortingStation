import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const engine = process.env.CONVEYOR_ENGINE ??
  fileURLToPath(new URL("./build/conveyor-engine", import.meta.url));
const port = Number(process.env.PORT ?? 4375);
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
]);

function streamRun(offset, response) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
  });
  response.flushHeaders();

  const child = spawn(engine, [String(offset)], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  let closed = false;
  let completed = false;

  const send = (event) => response.write("data: " + JSON.stringify(event) + "\n\n");
  const fail = (message) => {
    if (closed || response.writableEnded) return;
    send({ kind: "error", message });
    response.end();
  };

  const timeout = setTimeout(() => {
    fail("The engine did not finish within 25 seconds.");
    child.kill();
  }, 25000);

  response.on("close", () => {
    closed = true;
    clearTimeout(timeout);
    if (!completed && child.exitCode === null && child.signalCode === null) child.kill();
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (data) => {
    if (stderr.length < 2000) stderr += data;
  });

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    if (closed || response.writableEnded) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      fail("The engine returned an invalid event.");
      child.kill();
      return;
    }
    if (event.kind === "finish") completed = true;
    send(event);
  });

  child.on("error", (error) => fail(error.code === "ENOENT"
    ? "Engine missing. Run make before starting the console."
    : "Unable to start the engine."));
  child.on("close", (code) => {
    clearTimeout(timeout);
    if (closed || response.writableEnded) return;
    if (code === 0 && completed) {
      response.end();
    } else {
      if (stderr) console.error(stderr.trimEnd());
      fail("The engine exited before completing the run.");
    }
  });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET" }).end();
    return;
  }
  if (url.pathname === "/events") {
    const value = url.searchParams.get("offset");
    const offset = Number(value);
    if (value === null || !/^-?\d+$/.test(value) ||
        !Number.isInteger(offset) || offset < -1600 || offset > 2200) {
      response.writeHead(400).end("Invalid Box 02 offset");
      return;
    }
    streamRun(offset, response);
    return;
  }
  if (url.pathname === "/favicon.ico") {
    response.writeHead(204).end();
    return;
  }
  const asset = assets.get(url.pathname);
  if (!asset) {
    response.writeHead(404).end();
    return;
  }
  try {
    const [file, contentType] = asset;
    const body = await readFile(new URL("./web/" + file, import.meta.url));
    response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
    response.end(body);
  } catch (error) {
    console.error(error.message);
    response.writeHead(500).end();
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log("Conveyor console at http://127.0.0.1:" + server.address().port);
});
