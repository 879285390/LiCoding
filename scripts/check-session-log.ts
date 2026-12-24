/**
 * spec 004 单元检查：会话日志（进程内假 Provider，日志写到临时目录）。
 * 运行：npx tsx scripts/check-session-log.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent } from "../src/core/agent.js";
import { cleanupOldLogs, SessionLog } from "../src/core/sessionLog.js";
import type { LLMProvider, StreamEvent, StreamRequest } from "../src/providers/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Mode = "ok" | "error" | "abort";

class FakeProvider implements LLMProvider {
  readonly name = "deepseek" as const;
  readonly model = "fake-model";
  modes: Mode[] = [];
  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    const mode = this.modes.shift() ?? "ok";
    await sleep(5);
    if (mode === "error") return yield { type: "error", error: new Error("401 fake") };
    yield { type: "reasoning", text: "想一想" };
    if (mode === "abort") {
      yield { type: "text", text: "半截" };
      while (!req.signal?.aborted) await sleep(5);
      return yield { type: "error", error: new Error("aborted") };
    }
    yield { type: "text", text: "回复" };
    yield {
      type: "done",
      message: { role: "assistant", content: "回复", raw: { provider: "deepseek", data: { reasoning_content: "想一想", content: "回复" } } },
      finishReason: "stop",
      stopReason: "stop",
      usage: { inputTokens: 10, outputTokens: 3 },
    };
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "licoding-log-"));
let caseNo = 0;
function setup(modes: Mode[] = []) {
  const dir = path.join(root, `case${caseNo++}`, "sessions");
  const errors: string[] = [];
  const provider = new FakeProvider();
  provider.modes = modes;
  const agent = new Agent(provider, "SYSTEM", {
    sessionLog: (id) => new SessionLog(dir, id, (m) => errors.push(m), () => ({ terminal: { rows: 24, columns: 80 } })),
  });
  return { dir, agent, errors };
}
const read = (file: string) =>
  fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
async function turn(agent: Agent, input: string, abortAfterMs?: number) {
  const c = new AbortController();
  if (abortAfterMs !== undefined) setTimeout(() => c.abort(), abortAfterMs);
  for await (const _ of agent.runTurn(input, c.signal));
}

const results: [string, boolean, string?][] = [];
async function check(id: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push([id, true]);
  } catch (e) {
    results.push([id, false, (e as Error).message]);
  }
}

await check("R5/R6/L1/L2/L3 文件名=会话ID；事件顺序；每行可解析且带 type/ts", async () => {
  const { dir, agent } = setup();
  await turn(agent, "第一问");
  await turn(agent, "第二问");
  agent.endSession("exit");
  const file = path.join(dir, `${agent.conversationId}.jsonl`);
  assert.equal(agent.logPath, file);
  const events = read(file);
  assert.deepEqual(events.map((e) => e.type), ["session_start", "record", "record", "record", "record", "session_end"]);
  events.forEach((e) => assert.ok(e.type && !Number.isNaN(Date.parse(e.ts))));
  const start = events[0]!;
  assert.equal(start.conversationId, agent.conversationId);
  assert.equal(start.systemPrompt, "SYSTEM");
  assert.equal(start.provider, "deepseek");
  assert.deepEqual(start.terminal, { rows: 24, columns: 80 });
  assert.deepEqual(events.slice(1, 5).map((e) => e.record.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(events[5]!.reason, "exit");
  assert.equal(events[5]!.usage.turns, 2);
});

await check("L4 assistant 记录含 status/finishReason/usage/reasoning，不含 raw", async () => {
  const { dir, agent } = setup();
  await turn(agent, "hi");
  const rec = read(path.join(dir, `${agent.conversationId}.jsonl`))[2]!.record;
  assert.equal(rec.meta.status, "complete");
  assert.equal(rec.meta.finishReason, "stop");
  assert.deepEqual(rec.meta.usage, { inputTokens: 10, outputTokens: 3 });
  assert.equal(rec.reasoning, "想一想");
  assert.ok(!("raw" in rec), "不应包含 raw");
  // 内存里的记录不受影响：仍然保留 raw，供下一轮回放
  assert.ok(agent.records().some((r) => r.role === "assistant" && r.raw));
});

await check("R10/L5 权限：目录 700、文件 600", async () => {
  const { dir, agent } = setup();
  const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
  assert.equal(mode(dir), "700");
  assert.equal(mode(path.join(dir, `${agent.conversationId}.jsonl`)), "600");
});

await check("R7 每条记录写入后立即落盘（不等到会话结束）", async () => {
  const { dir, agent } = setup();
  await turn(agent, "hi");
  // 没有调用 endSession：日志里已经有 2 条 record
  const types = read(path.join(dir, `${agent.conversationId}.jsonl`)).map((e) => e.type);
  assert.deepEqual(types, ["session_start", "record", "record"]);
});

await check("R8/L7 出错和中断的轮次记入日志", async () => {
  const { dir, agent } = setup(["error", "abort"]);
  await turn(agent, "会出错");
  await turn(agent, "会中断", 30);
  const recs = read(path.join(dir, `${agent.conversationId}.jsonl`))
    .filter((e) => e.type === "record" && e.record.role === "assistant")
    .map((e) => e.record);
  assert.deepEqual(recs.map((r) => [r.meta.status, r.meta.error.kind]), [["error", "api"], ["error", "aborted"]]);
  assert.match(recs[0].meta.error.message, /401/);
  assert.equal(recs[1].content, "半截");
});

await check("R2/L9 /clear：旧日志以 session_end(clear) 结尾，新日志记录 previousConversationId", async () => {
  const { dir, agent } = setup();
  await turn(agent, "hi");
  const oldId = agent.conversationId;
  const newId = agent.clear();
  const oldEvents = read(path.join(dir, `${oldId}.jsonl`));
  assert.equal(oldEvents.at(-1)!.type, "session_end");
  assert.equal(oldEvents.at(-1)!.reason, "clear");
  const newStart = read(path.join(dir, `${newId}.jsonl`))[0]!;
  assert.equal(newStart.type, "session_start");
  assert.equal(newStart.previousConversationId, oldId);
});

await check("session_end 同一会话只写一次（/exit 后又触发 exit 事件）", async () => {
  const { dir, agent } = setup();
  agent.endSession("exit");
  agent.endSession("exit");
  const ends = read(path.join(dir, `${agent.conversationId}.jsonl`)).filter((e) => e.type === "session_end");
  assert.equal(ends.length, 1);
});

await check("R14/L14 空会话也有日志文件", async () => {
  const { dir, agent } = setup();
  agent.endSession("exit");
  assert.deepEqual(read(path.join(dir, `${agent.conversationId}.jsonl`)).map((e) => e.type), ["session_start", "session_end"]);
});

await check("R11/L10 目录不可写：只报告一次，对话照常完成", async () => {
  const base = path.join(root, "readonly");
  fs.mkdirSync(base, { mode: 0o500 });
  const errors: string[] = [];
  const agent = new Agent(new FakeProvider(), "SYSTEM", {
    sessionLog: (id) => new SessionLog(path.join(base, "sessions"), id, (m) => errors.push(m)),
  });
  await turn(agent, "1");
  await turn(agent, "2");
  assert.equal(agent.usageTotals().turns, 2, "对话应正常完成");
  assert.equal(errors.length, 1, `应只报告一次，实际 ${errors.length} 次`);
  fs.chmodSync(base, 0o700);
});

await check("R12/L11 清理 30 天前的日志，保留 29 天内的", () => {
  const dir = path.join(root, "cleanup");
  fs.mkdirSync(dir);
  const now = Date.now();
  const make = (name: string, daysAgo: number) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, "{}\n");
    const t = (now - daysAgo * 86400_000) / 1000;
    fs.utimesSync(f, t, t);
  };
  make("conv_old00001.jsonl", 31);
  make("conv_old00001.tty.log", 31);
  make("conv_new00001.jsonl", 29);
  make("notes.txt", 100); // 非日志文件不动
  const removed = cleanupOldLogs(dir, 30, now).sort();
  assert.deepEqual(removed, ["conv_old00001.jsonl", "conv_old00001.tty.log"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["conv_new00001.jsonl", "notes.txt"]);
});

fs.rmSync(root, { recursive: true, force: true });
let failed = 0;
for (const [id, ok, msg] of results) {
  console.log(`${ok ? "✅" : "❌"} ${id}${ok ? "" : `\n   ${msg}`}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
