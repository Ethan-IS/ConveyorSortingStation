import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export class Controller {
  constructor(executable, { decision, lost }) {
    this.executable = executable;
    this.decision = decision;
    this.lost = lost;
    this.pending = new Map();
    this.ticket = 0;
    this.runtime = null;
    this.child = null;
    this.stopping = false;
  }

  start() {
    if (this.stopping) return;
    const child = spawn(this.executable, [], { stdio: ["pipe", "pipe", "inherit"] });
    this.child = child;
    const ready = setTimeout(() => child.kill("SIGKILL"), 6000);
    const disconnect = () => {
      if (this.child !== child) return;
      const wasReady = this.runtime !== null;
      clearTimeout(ready);
      this.child = null;
      this.runtime = null;
      for (const { reject } of this.pending.values()) reject(new Error("Controller disconnected"));
      this.pending.clear();
      if (!this.stopping) {
        if (wasReady) this.lost();
        this.restart = setTimeout(() => this.start(), 1500);
      }
    };

    child.on("error", error => { console.error("Controller:", error.message); disconnect(); });
    child.on("close", disconnect);
    child.stdin.on("error", () => child.kill("SIGKILL"));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
      if (this.child !== child || this.stopping) return;
      try {
        const event = JSON.parse(line);
        if (event.type === "ready" && ["qnx", "macos", "posix"].includes(event.runtime)) {
          clearTimeout(ready);
          this.runtime = event.runtime;
        } else if (event.type === "decision") {
          this.decision(event);
        } else if (event.type === "ack") {
          this.pending.get(event.ticket)?.resolve(event.outcome);
        } else {
          throw new Error("Unexpected message");
        }
      } catch (error) {
        console.error("Controller message:", error.message);
        child.kill("SIGKILL");
        disconnect();
      }
    });
  }

  command(operation, seq, ...values) {
    if (!this.runtime || !this.child || this.stopping) {
      return Promise.reject(new Error("Controller offline"));
    }
    this.ticket = this.ticket % 2_000_000_000 + 1;
    const ticket = this.ticket;
    const child = this.child;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.child === child) child.kill("SIGKILL");
        finish(reject, new Error("Controller did not acknowledge the command"));
      }, 3500);
      const finish = (settle, value) => {
        clearTimeout(timer);
        this.pending.delete(ticket);
        settle(value);
      };
      this.pending.set(ticket, {
        resolve: value => finish(resolve, value),
        reject: error => finish(reject, error),
      });
      child.stdin.write([ticket, operation, seq, ...values].join(" ") + "\n", error => {
        if (error) finish(reject, error);
      });
    });
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.restart);
    this.child?.kill("SIGKILL");
    for (const { reject } of this.pending.values()) reject(new Error("Station stopped"));
    this.pending.clear();
  }
}
