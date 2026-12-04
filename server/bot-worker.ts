import { getQuickJS, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime } from "quickjs-emscripten";
import { BOT_LIMITS, type Action, type BotIssue, type BotState, type Direction, type Point } from "../shared/protocol.js";
import type { BotRequest, BotResponse } from "./bots.js";
import { initialMap } from "./map.js";

const quickJS = await getQuickJS();
type Decision = { elapsedMs: number } & ({ action: Action; issue?: never } | { action?: never; issue: BotIssue });
interface Instance { code: string; run: (input: BotState, limit: number) => Decision; dispose: () => void }
const instances = new Map<number, Instance>();

const WRAPPER_HEADER_LINES = 6;

function extractUserLine(text: string, maxLines: number) {
  const match = /strategy\.js:(\d+)/.exec(text);
  if (!match) return undefined;
  const line = Number(match[1]) - WRAPPER_HEADER_LINES;
  return line >= 1 && line <= maxLines ? line : undefined;
}

function cleanErrorText(raw: unknown) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 110);
}

function compile(code: string): Instance {
  const maxLines = code.split("\n").length;
  const runtime: QuickJSRuntime = quickJS.newRuntime();
  runtime.setMemoryLimit(BOT_LIMITS.memoryBytes);
  runtime.setMaxStackSize(BOT_LIMITS.stackBytes);
  const context: QuickJSContext = runtime.newContext();
  let deadline = performance.now() + BOT_LIMITS.loadMs;
  let interrupted = false;
  runtime.setInterruptHandler(() => {
    interrupted ||= performance.now() >= deadline;
    return interrupted;
  });
  let fn: QuickJSHandle | undefined;

  const dispose = () => { fn?.dispose(); context.dispose(); runtime.dispose(); };
  try {
    const result = context.evalCode(`(() => {\n` +
      `'use strict';\n` +
      `const parse = JSON.parse;\n` +
      `const slice = Function.prototype.call.bind(String.prototype.slice);\n` +
      `const findLine = RegExp.prototype.exec.bind(/strategy\\.js:(\\d+)/);\n` +
      `const setup = () => {\n` +
      `${code}\n` +
      `if (typeof decide !== 'function') throw new Error('请定义同步函数 function decide(state)');\n` +
      `return decide;\n` +
      `};\n` +
      `const decision = setup();\n` +
      `return payload => {\n` +
      `  try {\n` +
      `    const action = decision(parse(payload));\n` +
      `    if (typeof action !== 'object' || action === null) return -1;\n` +
      `    const move = action.move, turn = action.turn, fire = action.fire;\n` +
      `    if ((move !== -1 && move !== 0 && move !== 1) || (turn !== -1 && turn !== 0 && turn !== 1)\n` +
      `        || typeof fire !== 'boolean') return -1;\n` +
      `    return (move + 1) * 6 + (turn + 1) * 2 + (fire ? 1 : 0);\n` +
      `  } catch (error) {\n` +
      `    const message = typeof error === 'string' ? error : error?.message;\n` +
      `    const stack = typeof error?.stack === 'string' ? error.stack : '';\n` +
      `    const hit = stack ? findLine(stack) : null;\n` +
      `    const prefix = hit ? hit[1] + ':' : '0:';\n` +
      `    return prefix + (typeof message === 'string' ? slice(message, 0, 120) : '');\n` +
      `  }\n` +
      `};\n` +
      `})()`, "strategy.js");
    if (result.error) {
      let detail = "";
      let line: number | undefined;
      try {
        const dumped = context.dump(result.error) as { message?: string; stack?: string } | string;
        if (typeof dumped === "string") {
          detail = cleanErrorText(dumped);
          line = extractUserLine(dumped, maxLines);
        } else if (dumped && typeof dumped === "object") {
          detail = cleanErrorText(dumped.message);
          line = extractUserLine(`${dumped.stack ?? ""} ${dumped.message ?? ""}`, maxLines);
        }
      } catch { /* Fallback to generic load message if dump fails. */ }
      result.error.dispose();
      const location = line ? `（第 ${line} 行）` : "";
      throw new Error(detail
        ? `无法加载算法${location}：${detail}`
        : `无法加载算法${location}。请检查 JavaScript 语法并提供同步函数 decide(state)。`);
    }
    fn = result.value;
    const functionHandle = fn;
    return {
      code, dispose,
      run(input, limit) {
        const started = performance.now();
        deadline = started + limit;
        interrupted = false;
        const payload = context.newString(JSON.stringify(input));
        try {
          const result = context.callFunction(functionHandle, context.undefined, payload);
          const finished = performance.now();
          const elapsedMs = finished - started;
          if (interrupted || finished > deadline) {
            (result.error ?? result.value).dispose();
            return { elapsedMs, issue: { kind: "timeout" } };
          }
          if (result.error) {
            result.error.dispose();
            return { elapsedMs, issue: { kind: "exception" } };
          }
          try {
            const type = context.typeof(result.value);
            if (type === "string") {
              const raw = context.getString(result.value);
              const colon = raw.indexOf(":");
              const rawLine = colon > 0 ? Number(raw.slice(0, colon)) - WRAPPER_HEADER_LINES : 0;
              const line = rawLine >= 1 && rawLine <= maxLines ? rawLine : undefined;
              const text = cleanErrorText(colon >= 0 ? raw.slice(colon + 1) : raw);
              const message = line ? (text ? `第 ${line} 行 · ${text}` : `第 ${line} 行抛出异常`) : text;
              return {
                elapsedMs,
                issue: { kind: "exception", ...(message && { message }), ...(line && { line }) },
              };
            }
            if (type !== "number") return { elapsedMs, issue: { kind: "invalid-action" } };
            const value = context.getNumber(result.value);
            if (!Number.isInteger(value) || value < 0 || value > 17) return { elapsedMs, issue: { kind: "invalid-action" } };
            if (performance.now() > deadline) return { elapsedMs: performance.now() - started, issue: { kind: "timeout" } };
            return { elapsedMs, action: { move: (Math.floor(value / 6) - 1) as Direction,
              turn: (Math.floor((value % 6) / 2) - 1) as Direction, fire: value % 2 === 1 } };
          } finally { result.value.dispose(); }
        } finally { payload.dispose(); }
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

function validate(code: string) {
  const instance = compile(code);
  try {
    const self = { id: 1, x: 80, y: 80, angle: 0, hp: 2, reloadMs: 0 };
    const other = { id: 2, x: 120, y: 180, angle: 0.5, hp: 2 };
    for (const enemies of [[], [other]]) {
      const { issue } = instance.run({ self, enemies, bullets: [], map: initialMap(), beacon: null }, BOT_LIMITS.validationMs);
      if (issue?.kind === "timeout") throw new Error("算法在提交校验时超时。");
      if (issue?.kind === "exception") throw new Error(issue.message ? `算法在提交校验时抛错：${issue.message}` : "算法在提交校验时抛错。");
      if (issue) throw new Error("decide 必须及时返回 { move, turn, fire }。move 和 turn 取 -1、0 或 1，fire 是布尔值。");
    }
  } finally { instance.dispose(); }
}

function nearestBeacon<T extends Point>(beacons: readonly T[], self: Point) {
  let nearest: T | undefined;
  let closestDistance = Infinity;
  for (const beacon of beacons) {
    const distance = (beacon.x - self.x) ** 2 + (beacon.y - self.y) ** 2;
    if (distance >= closestDistance) continue;
    nearest = beacon;
    closestDistance = distance;
  }
  return nearest;
}

process.on("message", (raw: BotRequest) => {
  const response: BotResponse = { requestId: raw.requestId };
  try {
    if (raw.kind === "validate") validate(raw.code);
    else {
      const active = new Set(raw.programs.map(program => program.id));
      for (const [id, instance] of instances) {
        if (active.has(id)) continue;
        instance.dispose();
        instances.delete(id);
      }
      response.actions = [];
      response.readings = [];
      const { beacons, beaconPreviews, laserWarnings, mines } = raw.world;
      const visibleTanks = raw.world.tanks.map(
        ({ reloadMs: _r, overdriveMs: _o, ricochetMs: _ri, shieldMs: _s, beaconPickupCooldownMs: _b,
          weapon: _w, weaponAmmo: _ammo, ...tank }) => tank,
      );
      for (const { id, code } of raw.programs) {
        const self = raw.world.tanks.find(tank => tank.id === id);
        if (!self) continue;
        try {
          let instance = instances.get(id);
          if (instance?.code !== code) {
            instances.delete(id);
            instance?.dispose();
            instance = compile(code);
            instances.set(id, instance);
          }
          const { action, elapsedMs, issue } = instance.run({
            self,
            enemies: visibleTanks.filter(tank => tank.id !== id),
            bullets: raw.world.shots,
            map: raw.world.map,
            beacon: beacons ? nearestBeacon(beacons, self) ?? null : raw.world.beacon,
            beaconPreview: beaconPreviews ? nearestBeacon(beaconPreviews, self) : raw.world.beaconPreview,
            beacons,
            beaconPreviews,
            laserWarnings,
            mines,
            wallChange: raw.world.wallChange,
          }, BOT_LIMITS.decisionMs);
          if (action) response.actions.push([id, action]);
          response.readings.push([id, elapsedMs, issue]);
        } catch { response.readings.push([id, null, { kind: "load-error" }]); }
      }
    }
  } catch (error) {
    response.error = error instanceof Error ? error.message : "算法校验失败。";
  }
  process.send?.(response);
});
