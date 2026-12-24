/**
 * spec 002 单元检查：直接驱动 Agent / Conversation（进程内假 Provider，不走网络）。
 * 运行：npx tsx scripts/check-conversation.ts
 */
import assert from "node:assert/strict";
import { tryRunCommand } from "../src/commands/index.js";
import { Agent, type AgentEvent } from "../src/core/agent.js";
import { Conversation } from "../src/core/conversation.js";
import type { ToolRecord } from "../src/core/message.js";
import type { LLMProvider, StreamEvent, StreamRequest } from "../src/providers/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Mode = "ok" | "length" | "error" | "abort";

class FakeProvider implements LLMProvider {
  readonly name = "deepseek" as const;
  readonly model = "fake-model";
  modes: Mode[] = [];
  calls: Pick<StreamRequest, "system" | "messages">[] = [];

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    this.calls.push(structuredClone({ system: req.system, messages: req.messages }));
    const mode = this.modes.shift() ?? "ok";
    await sleep(15);
    if (mode === "error") {
      yield { type: "error", error: new Error("401 fake auth error") };
      return;
    }
    yield { type: "reasoning", text: "想一想" };
    await sleep(15);
    if (mode === "abort") {
      yield { type: "text", text: "半截" };
      while (!req.signal?.aborted) await sleep(5);
      yield { type: "error", error: new Error("Request aborted by user") };
      return;
    }
    yield { type: "text", text: "回复" };
    await sleep(15);
    yield {
      type: "done",
      message: { role: "assistant", content: "回复", raw: { provider: "deepseek", data: { reasoning_content: "想一想", content: "回复" } } },
      finishReason: mode === "length" ? "length" : "stop",
      stopReason: mode === "length" ? "length" : "stop",
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 64, reasoningTokens: 12 },
      providerMessageId: "fake-chunk-1",
    };
  }
}

/** 跑一轮，收集所有事件；abortAfterMs 用于模拟按 Esc */
async function turn(agent: Agent, input: string, abortAfterMs?: number) {
  const controller = new AbortController();
  if (abortAfterMs !== undefined) setTimeout(() => controller.abort(), abortAfterMs);
  const events: AgentEvent[] = [];
  for await (const e of agent.runTurn(input, controller.signal)) events.push(e);
  const ends = events.filter((e) => e.type === "message_end");
  const start = events.find((e) => e.type === "message_start");
  return { events, ends, start, end: ends[0]?.type === "message_end" ? ends[0].record : undefined };
}

const results: [string, boolean, string?][] = [];
async function check(id: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push([id, true]);
  } catch (err) {
    results.push([id, false, (err as Error).message]);
  }
}

const CONV_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
const MSG_RE = /^msg_[0-9a-f]{8}$/;
const SYSTEM = "SYSTEM PROMPT";

await check("M1 会话 ID 格式且每次不同", () => {
  const ids = Array.from({ length: 20 }, () => new Agent(new FakeProvider(), SYSTEM).conversationId);
  ids.forEach((id) => assert.match(id, CONV_RE));
  assert.equal(new Set(ids).size, ids.length);
});

await check("R-1 第一条记录是 system", () => {
  const conv = new Conversation(SYSTEM);
  const first = conv.records()[0]!;
  assert.equal(first.role, "system");
  assert.equal(first.content, SYSTEM);
  assert.equal(first.meta.status, "complete");
  assert.equal(conv.systemPrompt, SYSTEM);
});

await check("M2/S1/S7/M5/R11 两轮正常对话", async () => {
  const p = new FakeProvider();
  const agent = new Agent(p, SYSTEM);
  const t1 = await turn(agent, "第一问");
  const t2 = await turn(agent, "第二问");

  // S7：message_start 时 assistant 是 streaming
  assert.equal(t1.start?.type === "message_start" && t1.start.assistant.meta.status, "streaming");
  // S1：终态
  assert.equal(t1.end?.meta.status, "complete");
  assert.equal(t1.end?.meta.finishReason, "stop");
  assert.equal(t1.end?.meta.providerMessageId, "fake-chunk-1");
  assert.equal(t1.end?.reasoning, "想一想");

  // M2：所有记录（含 system）ID 唯一、格式正确、会话 ID 一致
  const recs = agent.records();
  assert.equal(recs.length, 5); // system + 2×(user+assistant)
  recs.forEach((r) => {
    assert.match(r.meta.id, MSG_RE);
    assert.equal(r.meta.conversationId, agent.conversationId);
  });
  assert.equal(new Set(recs.map((r) => r.meta.id)).size, recs.length);

  // M5：时间顺序与耗时
  const m = t2.end!.meta;
  const [c, f, d] = [Date.parse(m.createdAt), Date.parse(m.firstTokenAt!), Date.parse(m.completedAt!)];
  [c, f, d].forEach((t) => assert.ok(!Number.isNaN(t), "ISO 格式"));
  assert.ok(c <= f && f <= d, `时间顺序 ${m.createdAt} ≤ ${m.firstTokenAt} ≤ ${m.completedAt}`);
  assert.equal(m.durationMs, d - c);

  // R11 / R12：第 2 次请求的 system 和 messages 形状
  const call = p.calls[1]!;
  assert.ok(call.system?.startsWith(SYSTEM));
  assert.match(call.system ?? "", /# 当前环境/);
  assert.match(call.system ?? "", /# 执行模式/);
  assert.deepEqual(call.messages.map((x) => x.role), ["user", "assistant", "user"]);
  call.messages.forEach((x) =>
    assert.deepEqual(Object.keys(x).filter((k) => k !== "raw").sort(), ["content", "role"], "只含 role/content(/raw)"),
  );
});

await check("S8 每轮恰好一个 message_end（正常/出错/中断）", async () => {
  const p = new FakeProvider();
  p.modes = ["ok", "error", "abort"];
  const agent = new Agent(p, SYSTEM);
  for (const [input, abort] of [["a"], ["b"], ["c", 60]] as [string, number?][]) {
    const t = await turn(agent, input, abort);
    assert.equal(t.ends.length, 1, `输入 ${input} 的 message_end 次数`);
  }
});

await check("S4/S5/H2/H4/U5 出错和中断：状态正确、不进历史、不计轮数", async () => {
  const p = new FakeProvider();
  p.modes = ["error", "abort", "ok", "ok"];
  const agent = new Agent(p, SYSTEM);
  const e = await turn(agent, "会出错");
  assert.equal(e.end?.meta.status, "error");
  assert.equal(e.end?.meta.error?.kind, "api");
  assert.match(e.end!.meta.error!.message, /401/);
  const a = await turn(agent, "会中断", 60);
  assert.equal(a.end?.meta.status, "error");
  assert.equal(a.end?.meta.error?.kind, "aborted");
  assert.equal(a.end?.content, "半截", "中断时保留已生成的部分正文");
  await turn(agent, "正常");
  // 第 3 次请求：只有本轮 user，前两轮都不在
  assert.deepEqual(p.calls[2]!.messages.map((x) => x.content), ["正常"]);
  // transcript 仍保留所有轮次
  assert.equal(agent.records().filter((r) => r.role === "assistant").length, 3);
  assert.equal(agent.usageTotals().turns, 1);
});

await check("S2/H3 截断属于 complete，进入历史", async () => {
  const p = new FakeProvider();
  p.modes = ["length", "ok"];
  const agent = new Agent(p, SYSTEM);
  const t = await turn(agent, "长回答");
  assert.equal(t.end?.meta.status, "complete");
  assert.equal(t.end?.meta.finishReason, "length");
  await turn(agent, "继续");
  assert.deepEqual(p.calls[1]!.messages.map((x) => x.content), ["长回答", "回复", "继续"]);
});

await check("U3/U4 累计用量；/clear 后归零", async () => {
  const agent = new Agent(new FakeProvider(), SYSTEM);
  await turn(agent, "1");
  await turn(agent, "2");
  assert.deepEqual(agent.usageTotals(), {
    turns: 2, inputTokens: 240, outputTokens: 60, cacheReadTokens: 128, reasoningTokens: 24,
  });
  agent.clear();
  assert.deepEqual(agent.usageTotals(), { turns: 0, inputTokens: 0, outputTokens: 0 });
});

await check("M3 clear 后换新会话 ID，新记录用新 ID", async () => {
  const agent = new Agent(new FakeProvider(), SYSTEM);
  await turn(agent, "旧");
  const oldId = agent.conversationId;
  const newId = agent.clear();
  assert.notEqual(newId, oldId);
  assert.equal(agent.conversationId, newId);
  const t = await turn(agent, "新");
  assert.equal(t.end?.meta.conversationId, newId);
  assert.ok(agent.records().every((r) => r.meta.conversationId === newId));
});

await check("R-3 tool 记录按 spec 005 §4.4 进入历史（原“遇到 tool 抛错”已由 spec 005 修改）", () => {
  const conv = new Conversation(SYSTEM);
  const meta = (status: "complete" | "error" = "complete") => ({
    id: "msg_00000000", conversationId: conv.id, createdAt: new Date().toISOString(), status,
    provider: "deepseek" as const, model: "m",
  });
  const tool = (id: string, status: "complete" | "error" = "complete"): ToolRecord => ({
    role: "tool", content: `结果${id}`, toolCallId: id, toolName: "ReadFile", input: {}, inputSummary: "", isError: status === "error",
    meta: { id: "msg_00000000", conversationId: conv.id, createdAt: new Date().toISOString(), status },
  });
  const calls = (...ids: string[]) => ids.map((id) => ({ id, name: "ReadFile", input: {} }));
  // 第 1 轮：完整的工具循环
  conv.addUser("一");
  conv.add({ role: "assistant", content: "先看看", toolCalls: calls("a"), meta: { ...meta(), finishReason: "tool_use" } });
  conv.add(tool("a"));
  conv.add({ role: "assistant", content: "答案", meta: { ...meta(), finishReason: "stop" } });
  // 第 2 轮：两个调用，第二个被中断，随后本轮 error —— 已成对完成的部分保留
  conv.addUser("二");
  conv.add({ role: "assistant", content: "", toolCalls: calls("b", "c"), meta: { ...meta(), finishReason: "tool_use" } });
  conv.add(tool("b"));
  conv.add(tool("c", "error"));
  conv.add({ role: "assistant", content: "", meta: { ...meta("error"), error: { kind: "aborted", message: "用户中断" } } });
  // 第 3 轮：一组结果不完整（2 个调用只有 1 个结果）就出错 —— 没有任何完成的内容，整轮丢弃
  conv.addUser("三");
  conv.add({ role: "assistant", content: "", toolCalls: calls("d", "e"), meta: { ...meta(), finishReason: "tool_use" } });
  conv.add(tool("d"));
  conv.add({ role: "assistant", content: "", meta: { ...meta("error"), error: { kind: "api", message: "x" } } });

  const h = conv.apiHistory();
  assert.deepEqual(
    h.map((m) => (m.role === "tool" ? `tool:${m.toolCallId}` : `${m.role}:${m.content}`)),
    ["user:一", "assistant:先看看", "tool:a", "assistant:答案", "user:二", "assistant:", "tool:b", "tool:c"],
  );
  assert.equal(conv.usageTotals().turns, 1, "只有第 1 轮算完成");
});

await check("R-4 命令输出不进入会话记录", async () => {
  const agent = new Agent(new FakeProvider(), SYSTEM);
  await turn(agent, "hi");
  const printed: string[] = [];
  const ctx = {
    clearHistory: () => void agent.clear(),
    usageTotals: () => agent.usageTotals(),
    exit: () => {},
    showMessage: (t: string) => void printed.push(t),
  };
  await tryRunCommand("/help", ctx);
  await tryRunCommand("/usage", ctx);
  assert.ok(printed.length === 2);
  const contents = agent.records().map((r) => r.content);
  printed.forEach((t) => assert.ok(!contents.includes(t), `"${t.slice(0, 10)}" 不应在记录里`));
  await tryRunCommand("/clear", ctx);
  assert.deepEqual(agent.records().map((r) => r.role), ["system"], "/clear 后只剩 system");
});

let failed = 0;
for (const [id, ok, msg] of results) {
  console.log(`${ok ? "✅" : "❌"} ${id}${ok ? "" : `\n   ${msg}`}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
