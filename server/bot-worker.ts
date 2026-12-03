import { getQuickJS, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime } from "quickjs-emscripten";
import { BOT_LIMITS, type Action, type BotIssue, type BotState, type Direction } from "../shared/protocol.js";
import type { BotRequest, BotResponse } from "./bots.js";
import { initialMap } from "./map.js";

const quickJS = await getQuickJS();
type Decision = { elapsedMs: number } & ({ action: Action; issue?: never } | { action?: never; issue: BotIssue });
interface Instance { code: string; run: (input: BotState, limit: number) => Decision; dispose: () => void }
const instances = new Map<number, Instance>();

function compile(code: string): Instance {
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
    const result = context.evalCode(`(() => {
      'use strict';
      const parse = JSON.parse;
      const slice = Function.prototype.call.bind(String.prototype.slice);
      const setup = () => {
        ${code}
        if (typeof decide !== 'function') throw new Error('missing decide');
        return decide;
      };
      const decision = setup();
      return payload => {
        try {
          const action = decision(parse(payload));
          if (typeof action !== 'object' || action === null) return -1;
          const move = action.move, turn = action.turn, fire = action.fire;
          if ((move !== -1 && move !== 0 && move !== 1) || (turn !== -1 && turn !== 0 && turn !== 1)
              || typeof fire !== 'boolean') return -1;
          return (move + 1) * 6 + (turn + 1) * 2 + (fire ? 1 : 0);
        } catch (error) {
          const message = typeof error === 'string' ? error : error?.message;
          return typeof message === 'string' ? slice(message, 0, 120) : '';
        }
      };
    })()`);
    if (result.error) {
      result.error.dispose();
      throw new Error("无法加载算法。请检查 JavaScript 语法并提供同步函数 decide(state)。");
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
              const message = context.getString(result.value).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
              return { elapsedMs, issue: { kind: "exception", ...(message && { message }) } };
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
      const visibleTanks = raw.world.tanks.map(({ reloadMs: _reloadMs, ...tank }) => tank);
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
          const { action, elapsedMs, issue } = instance.run({ self, enemies: visibleTanks.filter(tank => tank.id !== id),
            bullets: raw.world.shots, map: raw.world.map, beacon: raw.world.beacon, wallChange: raw.world.wallChange }, BOT_LIMITS.decisionMs);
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
