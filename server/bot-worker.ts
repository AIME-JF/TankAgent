import { getQuickJS, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime } from "quickjs-emscripten";
import { BOT_LIMITS, type Action, type BotState, type Direction } from "../shared/protocol.js";
import type { BotRequest, BotResponse } from "./bots.js";
import { initialMap } from "./map.js";

const quickJS = await getQuickJS();
interface Instance { code: string; run: (input: BotState, limit: number) => Action | undefined; dispose: () => void }
const instances = new Map<number, Instance>();

function compile(code: string): Instance {
  const runtime: QuickJSRuntime = quickJS.newRuntime();
  runtime.setMemoryLimit(BOT_LIMITS.memoryBytes);
  runtime.setMaxStackSize(BOT_LIMITS.stackBytes);
  const context: QuickJSContext = runtime.newContext();
  let deadline = performance.now() + BOT_LIMITS.loadMs;
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  let fn: QuickJSHandle | undefined;

  const dispose = () => { fn?.dispose(); context.dispose(); runtime.dispose(); };
  try {
    const result = context.evalCode(`(() => {
      'use strict';
      const parse = JSON.parse;
      const setup = () => {
        ${code}
        if (typeof decide !== 'function') throw new Error('missing decide');
        return decide;
      };
      const decision = setup();
      return payload => {
        const action = decision(parse(payload));
        if (typeof action !== 'object' || action === null) return -1;
        const move = action.move, turn = action.turn, fire = action.fire;
        if ((move !== -1 && move !== 0 && move !== 1) || (turn !== -1 && turn !== 0 && turn !== 1)
            || typeof fire !== 'boolean') return -1;
        return (move + 1) * 6 + (turn + 1) * 2 + (fire ? 1 : 0);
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
        deadline = performance.now() + limit;
        const payload = context.newString(JSON.stringify(input));
        try {
          const result = context.callFunction(functionHandle, context.undefined, payload);
          if (result.error) { result.error.dispose(); return; }
          try {
            if (context.typeof(result.value) !== "number") return;
            const value = context.getNumber(result.value);
            if (!Number.isInteger(value) || value < 0 || value > 17 || performance.now() > deadline) return;
            return { move: (Math.floor(value / 6) - 1) as Direction,
              turn: (Math.floor((value % 6) / 2) - 1) as Direction, fire: value % 2 === 1 };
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
    const self = { id: 1, x: 80, y: 80, angle: 0, hp: 2 };
    const other = { id: 2, x: 120, y: 180, angle: 0.5, hp: 2 };
    for (const enemies of [[], [other]]) {
      if (!instance.run({ self, enemies, bullets: [], map: initialMap() }, BOT_LIMITS.validationMs)) {
        throw new Error("decide 必须及时返回 { move, turn, fire }。move 和 turn 取 -1、0 或 1，fire 是布尔值。");
      }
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
          const action = instance.run({ self, enemies: raw.world.tanks.filter(tank => tank.id !== id),
            bullets: raw.world.shots, map: raw.world.map, wallChange: raw.world.wallChange }, BOT_LIMITS.decisionMs);
          if (action) response.actions.push([id, action]);
        } catch { /* An isolated bot failure leaves that tank idle for this decision. */ }
      }
    }
  } catch (error) {
    response.error = error instanceof Error ? error.message : "算法校验失败。";
  }
  process.send?.(response);
});
