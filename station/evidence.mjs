import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

export const IMAGE_LIMIT = 5 * 1024 * 1024;
export const normalize = value => value.normalize("NFKC").trim().toUpperCase().replace(/\s+/g, " ");

export function readImage(input) {
  if (!input || !["image/jpeg", "image/png"].includes(input.mime) ||
      typeof input.base64 !== "string" || input.base64.length > Math.ceil(IMAGE_LIMIT / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(input.base64) || input.base64.length % 4 !== 0) {
    throw new Error("JPEG 또는 PNG 사진을 첨부하세요. 최대 크기는 5 MB입니다.");
  }
  const bytes = Buffer.from(input.base64, "base64");
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (bytes.length > IMAGE_LIMIT || (input.mime === "image/png" ? !png : !jpeg)) {
    throw new Error("이미지 형식이나 크기를 확인해 주세요.");
  }
  return { bytes, mime: input.mime, hash: createHash("sha256").update(bytes).digest("hex") };
}

export function matchLabels(candidates, settings, elapsedMs = null) {
  const detected = candidates.filter(item => typeof item.value === "string" &&
    Number.isFinite(item.confidence) && item.confidence >= 0 && item.confidence <= 1);
  const matches = {
    a: detected.filter(item => settings.aliases.a.includes(normalize(item.value))),
    b: detected.filter(item => settings.aliases.b.includes(normalize(item.value))),
  };
  const eligible = Object.keys(matches).filter(lane =>
    matches[lane].some(item => item.confidence >= settings.confidence));
  const route = eligible.length === 1 ? eligible[0] : null;
  return {
    candidates: detected,
    route,
    elapsedMs,
    cause: route ? "matched" : eligible.length > 1 ? "ambiguous" :
      (matches.a.length || matches.b.length) ? "low_confidence" : "unrecognized",
  };
}

export function runVision(executable, bytes, active) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
    active.add(child);
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 8500);
    const cleanup = () => { clearTimeout(timer); active.delete(child); };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", text => {
      output += text;
      if (output.length > 100000) child.kill("SIGKILL");
    });
    child.stderr.resume();
    child.stdin.on("error", () => child.kill("SIGKILL"));
    child.on("error", error => { cleanup(); reject(error); });
    child.on("close", code => {
      cleanup();
      if (code !== 0) return reject(new Error("Vision process did not return a reading"));
      try {
        const result = JSON.parse(output);
        if (!Array.isArray(result.candidates)) throw new Error("Invalid Vision result");
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(bytes);
  });
}
