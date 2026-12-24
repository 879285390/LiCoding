/**
 * spec 005 单元检查：Agent 工具循环（按剧本回复的假 Provider + 测试用工具），以及 Anthropic 协议转换。
 * 运行：npx tsx scripts/check-agent-loop.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Agent, type AgentEvent, type AgentOptions, type ConfirmDecision, type ConfirmRequest } from "../src/core/agent.js";
import { PermissionStore } from "../src/core/permissions.js";
import { SessionLog } from "../src/core/sessionLog.js";
import { toAnthropicMessages, toAnthropicTools } from "../src/providers/anthropicWire.js";
import type { ChatMessage, FinishReason, LLMProvider, StreamEvent, StreamRequest, ToolCall } from "../src/providers/types.js";
import { createDefaultRegistry, defineTool, ToolRegistry } from "../src/tools/index.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 剧本里的一次模型回复 */
interface Reply {
  text?: string;
  calls?: ToolCall[];
  finishReason?: FinishReason;
}

/** 按剧本依次回复；剧本用完后一律回复“完成” */
class ScriptedProvider implements LLMProvider {
  readonly name = "deepseek" as const;
  readonly model = "scripted";
  calls: { messages: ChatMessage[]; toolNames: string[] }[] = [];
  constructor(private script: Reply[] | ((n: number) => Reply)) {}
  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    const n = this.calls.length;
    this.calls.push(structuredClone({ messages: req.messages, toolNames: (req.tools ?? []).map((t) => t.name) }));
    const reply = typeof this.script === "function" ? this.script(n) : (this.script[n] ?? { text: "完成" });
    await sleep(2);
    if (reply.text) yield { type: "text", text: reply.text };
    for (const c of reply.calls ?? []) yield { type: "tool_call_start", id: c.id, name: c.name };
    yield {
      type: "done",
      message: { role: "assistant", content: reply.text ?? "", ...(reply.calls?.length ? { toolCalls: reply.calls } : {}) },
      finishReason: reply.finishReason ?? (reply.calls?.length ? "tool_use" : "stop"),
      stopReason: "x",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

const call = (id: string, name: string, input: unknown = {}, inputError?: string): ToolCall => ({ id, name, input, ...(inputError ? { inputError } : {}) });

// ── 测试用工具 ──
const log: string[] = [];
const timing: Record<string, [number, number]> = {};
const slowRead = defineTool({
  name: "SlowRead", description: "测试：只读、可并发，耗时 80ms", category: "test",
  inputSchema: z.object({ tag: z.string().describe("标记"), fail: z.boolean().optional().describe("是否抛异常") }),
  readOnly: true, destructive: false, concurrencySafe: true,
  executeFn: async (_c, input) => {
    const t0 = Date.now();
    await sleep(80);
    timing[input.tag] = [t0, Date.now()];
    if (input.fail) throw new Error(`读取 ${input.tag} 失败`);
    return { content: `内容 ${input.tag}`, summary: "1 行" };
  },
});
const slowEdit = defineTool({
  name: "SlowEdit", description: "测试：非只读、不可并发", category: "test",
  inputSchema: z.object({ tag: z.string().describe("标记") }),
  readOnly: false, destructive: false, concurrencySafe: false,
  executeFn: async (_c, input) => {
    log.push(`edit:${input.tag}`);
    return { content: `已编辑 ${input.tag}` };
  },
});
const waitAbort = defineTool({
  name: "WaitAbort", description: "测试：只读、不可并发，等到被中断为止", category: "test",
  inputSchema: z.object({}), readOnly: true, destructive: false, concurrencySafe: false,
  executeFn: async (ctx) => {
    while (!ctx.signal.aborted) await sleep(5);
    return { content: "被中断", isError: true };
  },
});
const counters = { validate: 0, execute: 0 };
const counted = defineTool({
  name: "Counted", description: "测试：统计 validate / execute 次数", category: "test",
  inputSchema: z.object({ ok: z.boolean().describe("是否通过业务校验") }),
  readOnly: false, destructive: true, concurrencySafe: false,
  validateFn: (input) => {
    counters.validate++;
    return input.ok ? null : "业务校验失败";
  },
  executeFn: async () => {
    counters.execute++;
    return { content: "执行了" };
  },
});
const testRegistry = () => new ToolRegistry().register(slowRead).register(slowEdit).register(waitAbort).register(counted);

async function runTurn(agent: Agent, input: string, opts: { confirm?: (r: ConfirmRequest) => Promise<ConfirmDecision>; abortAfterMs?: number } = {}) {
  const controller = new AbortController();
  if (opts.abortAfterMs !== undefined) setTimeout(() => controller.abort(), opts.abortAfterMs);
  const events: AgentEvent[] = [];
  for await (const e of agent.runTurn(input, controller.signal, { confirm: opts.confirm })) events.push(e);
  const end = events.find((e) => e.type === "message_end") as Extract<AgentEvent, { type: "message_end" }>;
  const tools = events.filter((e) => e.type === "tool_exec_end").map((e) => (e as Extract<AgentEvent, { type: "tool_exec_end" }>).record);
  return { events, end, tools };
}
const allow = async () => "allow" as const;

const results: [string, boolean, string?][] = [];
async function check(id: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push([id, true]);
  } catch (e) {
    results.push([id, false, (e as Error).message.slice(0, 1200)]);
  }
}

const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "licoding-loop-")));
fs.writeFileSync(path.join(cwd, "README.md"), "# Demo\nhello\n");

await check("A1/A8/A9 一次 ReadFile 后回答：两次请求、消息结构、事件顺序、用量累计", async () => {
  const p = new ScriptedProvider([{ text: "我先看看", calls: [call("c1", "ReadFile", { file_path: "README.md" })] }, { text: "这是一个 Demo" }]);
  const agent = new Agent(p, "SYS", { tools: createDefaultRegistry(), cwd });
  const { events, end, tools } = await runTurn(agent, "总结 README");
  assert.equal(p.calls.length, 2);
  assert.deepEqual(p.calls[0]!.toolNames, ["ReadFile", "WriteFile", "EditFile", "Bash", "Glob", "Grep"], "每次请求都带全部工具");
  assert.deepEqual(p.calls[1]!.messages.map((m) => m.role), ["user", "assistant", "tool"]);
  const toolMsg = p.calls[1]!.messages[2] as Extract<ChatMessage, { role: "tool" }>;
  assert.equal(toolMsg.toolCallId, "c1");
  assert.match(toolMsg.content, /1→# Demo/);
  assert.equal(end.record.meta.status, "complete");
  assert.equal(end.record.content, "这是一个 Demo");
  assert.deepEqual(
    events.map((e) => e.type).filter((t, i, a) => t !== a[i - 1]),
    ["message_start", "api_request_start", "text", "tool_call_start", "tool_exec_start", "tool_exec_end", "request_start", "api_request_start", "text", "message_end"],
  );
  assert.equal(events.filter((e) => e.type === "message_end").length, 1);
  assert.deepEqual(end.turn.usage, { inputTokens: 20, outputTokens: 10 });
  assert.equal(end.turn.toolCalls, 1);
  assert.equal(end.turn.requests, 2);
  assert.equal(tools[0]!.inputSummary, "README.md");
  assert.equal(tools[0]!.resultSummary, "2 行");
});

await check("A2 [读, 读, 改, 搜]：两个读并发 → 改 → 搜；结果按原顺序", async () => {
  log.length = 0;
  const p = new ScriptedProvider([
    { calls: [call("r1", "SlowRead", { tag: "a" }), call("r2", "SlowRead", { tag: "b" }), call("e1", "SlowEdit", { tag: "x" }), call("r3", "SlowRead", { tag: "c" })] },
  ]);
  const agent = new Agent(p, "SYS", { tools: testRegistry(), cwd });
  const { events } = await runTurn(agent, "go", { confirm: allow });
  const starts = events.filter((e) => e.type === "tool_exec_start").map((e) => {
    const s = e as Extract<AgentEvent, { type: "tool_exec_start" }>;
    return `${s.from}-${s.to}`;
  });
  assert.deepEqual(starts, ["1-2", "3-3", "4-4"]);
  const [a, b] = [timing.a!, timing.b!];
  assert.ok(a[0] < b[1] && b[0] < a[1], `两个读的执行时间应重叠：a=${a} b=${b}`);
  assert.ok(timing.c![0] >= Math.max(a[1], b[1]), "第三组在第一组之后");
  assert.deepEqual(p.calls[1]!.messages.slice(-4).map((m) => (m as { toolCallId: string }).toolCallId), ["r1", "r2", "e1", "r3"]);
});

await check("A2b 并发组里一个成功、一个抛异常：两条结果都在，顺序正确", async () => {
  const p = new ScriptedProvider([{ calls: [call("r1", "SlowRead", { tag: "ok" }), call("r2", "SlowRead", { tag: "bad", fail: true })] }]);
  const { tools } = await runTurn(new Agent(p, "SYS", { tools: testRegistry(), cwd }), "go");
  assert.deepEqual(tools.map((t) => [t.toolCallId, t.isError]), [["r1", false], ["r2", true]]);
  assert.match(tools[1]!.content, /读取 bad 失败/);
});

await check("A3 连续调用工具：第 25 次请求后停止，error(tool_limit)", async () => {
  const p = new ScriptedProvider((n) => ({ calls: [call(`c${n}`, "SlowRead", { tag: `t${n}` })] }));
  const { end } = await runTurn(new Agent(p, "SYS", { tools: testRegistry(), cwd }), "go");
  assert.equal(p.calls.length, 25);
  assert.equal(end.record.meta.status, "error");
  assert.equal(end.record.meta.error?.kind, "tool_limit");
  assert.equal(end.turn.toolCalls, 25);
});

await check("A4 参数 JSON 解析失败：错误结果、循环继续、重试成功", async () => {
  const p = new ScriptedProvider([
    { calls: [call("c1", "ReadFile", '{"file_path": "READ', "参数不是合法的 JSON：Unexpected end")] },
    { calls: [call("c2", "ReadFile", { file_path: "README.md" })] },
    { text: "好了" },
  ]);
  const { end, tools } = await runTurn(new Agent(p, "SYS", { tools: createDefaultRegistry(), cwd }), "go");
  assert.ok(tools[0]!.isError && /JSON/.test(tools[0]!.content));
  assert.ok(!tools[1]!.isError);
  assert.equal(end.record.meta.status, "complete");
});

await check("A5 max_tokens 截断且有 tool_use：不执行，返回“参数被截断”", async () => {
  log.length = 0;
  const p = new ScriptedProvider([{ calls: [call("c1", "SlowEdit", { tag: "t" })], finishReason: "length" }, { text: "重来" }]);
  let asked = 0;
  const { tools } = await runTurn(new Agent(p, "SYS", { tools: testRegistry(), cwd }), "go", { confirm: async () => (asked++, "allow") });
  assert.equal(log.length, 0, "不应执行");
  assert.equal(asked, 0, "不应请求确认");
  assert.match(tools[0]!.content, /截断/);
});

await check("A6/A7 3 个调用，第 2 个执行中按 Esc；下一轮历史结构合法", async () => {
  const p = new ScriptedProvider([
    { calls: [call("c1", "SlowRead", { tag: "x" }), call("c2", "WaitAbort"), call("c3", "SlowRead", { tag: "y" })] },
    { text: "收到" },
  ]);
  // c1 和 c3 可并发但不相邻（中间隔着不可并发的 c2），所以按 [c1] [c2] [c3] 顺序执行
  const agent = new Agent(p, "SYS", { tools: testRegistry(), cwd });
  const { end, tools } = await runTurn(agent, "go", { abortAfterMs: 150 });
  assert.equal(end.record.meta.status, "error");
  assert.equal(end.record.meta.error?.kind, "aborted");
  assert.deepEqual(tools.map((t) => [t.toolCallId, t.meta.status, t.isError]), [["c1", "complete", false], ["c2", "error", true], ["c3", "error", true]]);
  assert.match(tools[2]!.content, /未执行/);
  await runTurn(agent, "继续");
  const msgs = p.calls[1]!.messages;
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "tool", "tool", "tool", "user"]);
  const assistant = msgs[1] as Extract<ChatMessage, { role: "assistant" }>;
  assert.equal(assistant.toolCalls?.length, 3, "tool_use 与结果数量一致");
});

await check("A10 会话日志：assistant(toolCalls) 与 tool 记录（含完整结果）", async () => {
  const dir = path.join(cwd, ".sessions");
  const p = new ScriptedProvider([{ calls: [call("c1", "ReadFile", { file_path: "README.md" })] }, { text: "好" }]);
  const agent = new Agent(p, "SYS", { tools: createDefaultRegistry(), cwd, sessionLog: (id) => new SessionLog(dir, id, () => {}) });
  await runTurn(agent, "go");
  const events = fs.readFileSync(path.join(dir, `${agent.conversationId}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const recs = events.filter((e) => e.type === "record").map((e) => e.record);
  assert.deepEqual(recs.map((r: { role: string }) => r.role), ["user", "assistant", "tool", "assistant"]);
  assert.equal(recs[1].toolCalls[0].name, "ReadFile");
  assert.match(recs[2].content, /1→# Demo\n2→hello/);
});

await check("A11 确认时回答 n：不执行，结果为拒绝，模型继续", async () => {
  log.length = 0;
  const p = new ScriptedProvider([{ calls: [call("c1", "SlowEdit", { tag: "t" })] }, { text: "好的，不改了" }]);
  const { end, tools } = await runTurn(new Agent(p, "SYS", { tools: testRegistry(), cwd }), "go", { confirm: async () => "deny" });
  assert.equal(log.length, 0);
  assert.ok(tools[0]!.denied && tools[0]!.isError);
  assert.match((p.calls[1]!.messages.at(-1) as { content: string }).content, /拒绝/);
  assert.equal(end.record.meta.status, "complete");
});

await check("A12 确认时按 Esc：不执行，error(aborted)，结果一一对应", async () => {
  log.length = 0;
  const p = new ScriptedProvider([{ calls: [call("c1", "SlowEdit", { tag: "a" }), call("c2", "SlowEdit", { tag: "b" })] }]);
  const { end, tools } = await runTurn(new Agent(p, "SYS", { tools: testRegistry(), cwd }), "go", { confirm: async () => "abort" });
  assert.equal(log.length, 0);
  assert.equal(end.record.meta.error?.kind, "aborted");
  assert.equal(tools.length, 2);
});

await check("A13 只读工具不触发确认", async () => {
  let asked = 0;
  const p = new ScriptedProvider([{ calls: [call("c1", "ReadFile", { file_path: "README.md" }), call("c2", "Glob", { pattern: "*.md" }), call("c3", "Grep", { pattern: "hello" })] }]);
  await runTurn(new Agent(p, "SYS", { tools: createDefaultRegistry(), cwd }), "go", { confirm: async () => (asked++, "allow") });
  assert.equal(asked, 0);
});

await check("A14 两个非只读调用逐个确认（不会同时询问）", async () => {
  let active = 0;
  let maxActive = 0;
  const asked: string[] = [];
  const p = new ScriptedProvider([{ calls: [call("c1", "SlowEdit", { tag: "a" }), call("c2", "SlowEdit", { tag: "b" })] }]);
  await runTurn(new Agent(p, "SYS", { tools: testRegistry(), cwd }), "go", {
    confirm: async (r) => {
      active++;
      maxActive = Math.max(maxActive, active);
      asked.push(r.inputSummary);
      await sleep(20);
      active--;
      return "allow";
    },
  });
  assert.deepEqual(asked, ["a", "b"]);
  assert.equal(maxActive, 1);
});

await check("F10 校验顺序：格式错误不调 validate；validate 失败不确认、不执行", async () => {
  counters.validate = counters.execute = 0;
  let asked = 0;
  const confirm = async () => (asked++, "allow" as const);
  const p1 = new ScriptedProvider([{ calls: [call("c1", "Counted", { ok: "不是布尔值" })] }]);
  await runTurn(new Agent(p1, "SYS", { tools: testRegistry(), cwd }), "go", { confirm });
  assert.deepEqual([counters.validate, asked, counters.execute], [0, 0, 0], "格式错误");
  const p2 = new ScriptedProvider([{ calls: [call("c1", "Counted", { ok: false })] }]);
  await runTurn(new Agent(p2, "SYS", { tools: testRegistry(), cwd }), "go", { confirm });
  assert.deepEqual([counters.validate, asked, counters.execute], [1, 0, 0], "业务校验失败");
  const p3 = new ScriptedProvider([{ calls: [call("c1", "Counted", { ok: true })] }]);
  await runTurn(new Agent(p3, "SYS", { tools: testRegistry(), cwd }), "go", { confirm });
  assert.deepEqual([counters.validate, asked, counters.execute], [2, 1, 1], "正常路径");
});

await check("F7 未知工具：错误结果里列出可用工具", async () => {
  const p = new ScriptedProvider([{ calls: [call("c1", "Nope")] }]);
  const { tools } = await runTurn(new Agent(p, "SYS", { tools: createDefaultRegistry(), cwd }), "go");
  assert.match(tools[0]!.content, /未知工具 Nope.*ReadFile/);
});

await check("没有确认回调时，非只读工具一律拒绝（安全默认）", async () => {
  log.length = 0;
  const p = new ScriptedProvider([{ calls: [call("c1", "SlowEdit", { tag: "t" })] }]);
  const { tools } = await runTurn(new Agent(p, "SYS", { tools: testRegistry(), cwd }), "go");
  assert.equal(log.length, 0);
  assert.ok(tools[0]!.denied);
});

// ── spec 006：总是允许 ──
const permAgent = (script: Reply[], store: PermissionStore, extra: Partial<AgentOptions> = {}) =>
  new Agent(new ScriptedProvider(script), "SYS", { tools: createDefaultRegistry(), cwd, permissions: store, ...extra });

await check("G1/G5 按 a 后同类调用不再确认；黑名单命令直接拒绝", async () => {
  const store = new PermissionStore(null, cwd, createDefaultRegistry().names());
  const asked: ConfirmRequest[] = [];
  const agent = permAgent(
    [{ calls: [call("c1", "Bash", { command: "git status" })] }, { calls: [call("c2", "Bash", { command: "git status -s" })] }, { calls: [call("c3", "Bash", { command: "rm -rf" })] }, { text: "完" }],
    store,
  );
  const { tools, events } = await runTurn(agent, "go", { confirm: async (r) => (asked.push(r), r.alwaysAllow ? "always" : "deny") });
  assert.deepEqual(asked.map((r) => r.inputSummary), ["git status"], "git status -s 自动允许，rm 被硬黑名单拦截");
  assert.deepEqual(asked[0]!.alwaysAllow, { key: "Bash(git status)", label: "git status" });
  assert.equal(tools[1]!.autoAllowedBy, "Bash(git status)");
  assert.ok(tools[2]!.denied && /黑名单/.test(tools[2]!.resultSummary ?? ""));
  assert.match(tools[2]!.content, /rm -rf.*不可配置或授权放行/);
  assert.equal(tools[0]!.autoAllowedBy, undefined, "第一次是用户确认的，不算自动允许");
  assert.equal(events.filter((e) => e.type === "permission_rule_added").length, 1);
  const start = events.filter((e) => e.type === "tool_exec_start")[1] as Extract<AgentEvent, { type: "tool_exec_start" }>;
  assert.equal(start.calls[0]!.autoAllowedBy, "Bash(git status)");
});

await check("G2 有规则 Bash(git status) 时，git log 仍然需要确认", async () => {
  const store = new PermissionStore(null, cwd, createDefaultRegistry().names());
  store.add("Bash(git status)");
  let asked = 0;
  await runTurn(permAgent([{ calls: [call("c1", "Bash", { command: "git log" })] }], store), "go", { confirm: async () => (asked++, "allow") });
  assert.equal(asked, 1);
});

await check("硬黑名单拒绝后 Agent 可继续调用只读工具", async () => {
  const store = new PermissionStore(null, cwd, createDefaultRegistry().names());
  const provider = new ScriptedProvider([
    { calls: [call("c1", "Bash", { command: "rm -rf" })] },
    { calls: [call("c2", "Glob", { pattern: "**/dist", path: cwd })] },
    { text: "命令已被拦截，我先查找项目中的构建目录。" },
  ]);
  const { tools } = await runTurn(new Agent(provider, "SYS", { tools: createDefaultRegistry(), cwd, permissions: store }), "清理输出目录");
  assert.ok(tools[0]!.denied && /硬黑名单/.test(tools[0]!.content));
  assert.equal(tools[1]!.toolName, "Glob");
  assert.ok(!tools[1]!.isError);
  const retryHistory = provider.calls[2]!.messages.filter((message) => message.role === "tool");
  assert.match(retryHistory[0]!.content, /不可配置或授权放行/);
  assert.equal(retryHistory.length, 2);
});

await check("G3 有规则 EditFile(*) 时，工作目录授权仍需用户确认", async () => {
  const store = new PermissionStore(null, cwd, createDefaultRegistry().names());
  store.add("EditFile(*)");
  const outside = path.join(os.tmpdir(), `licoding-g3-${process.pid}.txt`);
  fs.writeFileSync(outside, "keep");
  let asked = 0;
  const { tools } = await runTurn(
    permAgent([{ calls: [call("c1", "EditFile", { file_path: outside, old_string: "keep", new_string: "changed" })] }], store),
    "go",
    { confirm: async () => (asked++, "deny") },
  );
  assert.ok(tools[0]!.denied && /拒绝将目录加入/.test(tools[0]!.content));
  assert.equal(fs.readFileSync(outside, "utf8"), "keep");
  assert.equal(asked, 1);
  fs.rmSync(outside);
});

await check("G4/G6 撤销后恢复确认；/clear 后规则仍然有效", async () => {
  const store = new PermissionStore(null, cwd, createDefaultRegistry().names());
  store.add("Bash(git status)");
  let asked = 0;
  const confirm = async () => (asked++, "allow" as const);
  const agent = permAgent([{ calls: [call("c1", "Bash", { command: "git status" })] }, { text: "1" }, { calls: [call("c2", "Bash", { command: "git status -s" })] }, { text: "2" }], store);
  agent.clear();
  await runTurn(agent, "一", { confirm });
  assert.equal(asked, 0, "clear 后仍自动允许");
  agent.revokePermission(1);
  await runTurn(agent, "二", { confirm });
  assert.equal(asked, 1, "撤销后需要确认");
});

await check("G7 会话日志：permission_rule_added、permission_rule_revoked、autoAllowedBy", async () => {
  const dir = path.join(cwd, ".sessions-g7");
  const store = new PermissionStore(null, cwd, createDefaultRegistry().names());
  const agent = permAgent([{ calls: [call("c1", "Bash", { command: "git status" })] }, { calls: [call("c2", "Bash", { command: "git status -s" })] }, { text: "完" }], store, {
    sessionLog: (id) => new SessionLog(dir, id, () => {}),
  });
  await runTurn(agent, "go", { confirm: async () => "always" });
  agent.revokePermission(1);
  const ev = fs.readFileSync(path.join(dir, `${agent.conversationId}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(ev.some((e) => e.type === "permission_rule_added" && e.key === "Bash(git status)"));
  assert.ok(ev.some((e) => e.type === "permission_rule_revoked" && e.key === "Bash(git status)"));
  assert.ok(ev.some((e) => e.type === "record" && e.record.role === "tool" && e.record.autoAllowedBy === "Bash(git status)"));
});

// ── Anthropic 协议转换（纯函数）──
await check("P4 Anthropic：assistant(raw 含 tool_use) + 2 条结果 → 1 条 assistant + 1 条 user(2 个 tool_result)", () => {
  const raw = [{ type: "text", text: "看看" }, { type: "tool_use", id: "t1", name: "ReadFile", input: { file_path: "a" } }, { type: "tool_use", id: "t2", name: "Grep", input: { pattern: "x" } }];
  const out = toAnthropicMessages([
    { role: "user", content: "hi" },
    { role: "assistant", content: "看看", raw: { provider: "anthropic", data: raw } },
    { role: "tool", toolCallId: "t1", name: "ReadFile", content: "内容", isError: false },
    { role: "tool", toolCallId: "t2", name: "Grep", content: "正则错误", isError: true },
    { role: "user", content: "继续" },
  ]);
  assert.deepEqual(out.map((m) => m.role), ["user", "assistant", "user", "user"]);
  assert.deepEqual(out[1]!.content, raw, "assistant 原样回放");
  assert.deepEqual(out[2]!.content, [
    { type: "tool_result", tool_use_id: "t1", content: "内容" },
    { type: "tool_result", tool_use_id: "t2", content: "正则错误", is_error: true },
  ]);
});

await check("P4b Anthropic：没有 raw 的 assistant（来自其他 Provider）由 content + toolCalls 重建", () => {
  const out = toAnthropicMessages([{ role: "assistant", content: "嗯", toolCalls: [call("t1", "ReadFile", { file_path: "a" })] }]);
  assert.deepEqual(out[0]!.content, [{ type: "text", text: "嗯" }, { type: "tool_use", id: "t1", name: "ReadFile", input: { file_path: "a" } }]);
});

await check("P5 Anthropic 工具定义格式", () => {
  const [def] = toAnthropicTools(createDefaultRegistry().definitions());
  assert.deepEqual(Object.keys(def!).sort(), ["description", "eager_input_streaming", "input_schema", "name"]);
  assert.equal((def as { eager_input_streaming: boolean }).eager_input_streaming, true);
});

fs.rmSync(cwd, { recursive: true, force: true });
let failed = 0;
for (const [id, ok, msg] of results) {
  console.log(`${ok ? "✅" : "❌"} ${id}${ok ? "" : `\n   ${msg}`}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
