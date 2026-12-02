import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Action, BotWorld } from "../shared/protocol.js";
import type { Program } from "./db.js";

export type BotCommand = { kind: "validate"; code: string } | { kind: "decide"; world: BotWorld; programs: Program[] };
export type BotRequest = BotCommand & { requestId: number };
export type BotResponse = { requestId: number; error?: string; actions?: [number, Action][] };

export class Bots {
  private child?: ChildProcess;
  private requestId = 0;
  private runningValidation = false;
  private readonly requests = new Map<number, (response: BotResponse) => void>();

  private getWorker() {
    if (this.child?.connected) return this.child;
    const path = fileURLToPath(new URL("./bot-worker.js", import.meta.url));
    const project = fileURLToPath(new URL("../../", import.meta.url));
    const child = fork(path, [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      execArgv: ["--permission", `--allow-fs-read=${resolve(project, "dist")}`,
        `--allow-fs-read=${resolve(project, "node_modules")}`, `--allow-fs-read=${resolve(project, "package.json")}`],
    });
    this.child = child;
    child.on("message", message => {
      if (this.child !== child) return;
      const response = message as BotResponse;
      this.requests.get(response.requestId)?.(response);
    });
    const disconnected = () => this.retire(child);
    child.once("error", disconnected);
    child.once("exit", disconnected);
    child.once("disconnect", disconnected);
    return child;
  }

  private retire(child: ChildProcess) {
    if (this.child !== child) return;
    this.child = undefined;
    child.kill();
    for (const [requestId, finish] of this.requests) finish({ requestId, error: "算法进程超时或暂时不可用，请重试。" });
  }

  private send(command: BotCommand): Promise<BotResponse> {
    const requestId = ++this.requestId;
    const child = this.getWorker();
    return new Promise(resolveResponse => {
      const timeout = setTimeout(() => this.retire(child), 1_200);
      this.requests.set(requestId, response => {
        clearTimeout(timeout);
        this.requests.delete(requestId);
        resolveResponse(response);
      });
      child.send({ ...command, requestId }, error => { if (error) this.retire(child); });
    });
  }

  async validate(code: string) {
    if (this.runningValidation) return "正在校验另一份算法，请稍后重试。";
    this.runningValidation = true;
    try {
      const response = await this.send({ kind: "validate", code });
      return response.error;
    } finally {
      this.runningValidation = false;
    }
  }

  async decide(world: BotWorld, programs: Program[]) {
    const response = await this.send({ kind: "decide", world, programs });
    return new Map(response.actions ?? []);
  }

  close() { if (this.child) this.retire(this.child); }
}
