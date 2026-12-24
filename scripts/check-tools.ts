/**
 * spec 005 单元检查：工具工厂、注册表、6 个内置工具（在临时目录中运行）。
 * 运行：npx tsx scripts/check-tools.ts
 */
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { isReadOnlyCommand } from "../src/tools/builtin/bash.js";
import { createDefaultRegistry, defineTool, ToolRegistry, type Tool, type ToolResult } from "../src/tools/index.js";

const results: [string, boolean, string?][] = [];
async function check(id: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push([id, true]);
  } catch (e) {
    results.push([id, false, (e as Error).message]);
  }
}

const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "licoding-tools-")));
const ctx = () => ({ cwd, signal: new AbortController().signal });
const registry = createDefaultRegistry();
const tool = (name: string) => registry.get(name)!;

/** 按 Agent 的顺序调用：格式校验 → 业务校验 → 执行 */
async function call(t: Tool, raw: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const parsed = t.parse(raw);
  if (!parsed.ok) return { content: parsed.error, isError: true };
  const invalid = t.validate(parsed.input, { cwd });
  if (invalid) return { content: invalid, isError: true };
  return t.execute({ cwd, signal: signal ?? new AbortController().signal }, parsed.input);
}

const echoTool = defineTool({
  name: "Echo",
  description: "原样返回输入",
  inputSchema: z.object({ text: z.string().describe("要返回的文本"), times: z.number().int().default(1).describe("重复次数") }),
  readOnly: true,
  destructive: false,
  concurrencySafe: true,
  category: "test",
  executeFn: async (_c, input) => ({ content: input.text.repeat(input.times) }),
});

// ───────────── 工厂与注册表 ─────────────

await check("F1 定义并注册；definitions 含 name/description/JSON Schema，每个参数都有说明", () => {
  const r = new ToolRegistry().register(echoTool);
  assert.deepEqual(r.names(), ["Echo"]);
  const [def] = r.definitions();
  assert.equal(def!.name, "Echo");
  assert.equal(def!.description, "原样返回输入");
  const schema = def!.inputSchema as { type: string; properties: Record<string, { description?: string }>; required: string[] };
  assert.equal(schema.type, "object");
  assert.ok(!("$schema" in schema), "不应包含 $schema");
  assert.deepEqual(schema.required, ["text"], "带默认值的 times 应为可选");
  Object.values(schema.properties).forEach((p) => assert.ok(p.description, "每个参数都要有 description"));
});

await check("F1b 内置 6 个工具的 definitions 每个参数都有说明", () => {
  for (const def of registry.definitions()) {
    const props = (def.inputSchema as { properties: Record<string, { description?: string }> }).properties;
    for (const [k, p] of Object.entries(props)) assert.ok(p.description, `${def.name}.${k} 缺少说明`);
  }
});

await check("F2 同名工具注册两次抛错", () => {
  assert.throws(() => new ToolRegistry().register(echoTool).register(echoTool), /重复/);
});

await check("F3 list / definitions 按注册顺序，多次调用完全一致", () => {
  assert.deepEqual(registry.names(), ["ReadFile", "WriteFile", "EditFile", "Bash", "Glob", "Grep"]);
  assert.equal(JSON.stringify(registry.definitions()), JSON.stringify(registry.definitions()));
});

await check("F4 参数不合法：返回错误并指出字段，不抛异常", async () => {
  const r1 = await call(echoTool, {});
  assert.ok(r1.isError && /text/.test(r1.content), r1.content);
  const r2 = await call(echoTool, { text: 123 });
  assert.ok(r2.isError && /text/.test(r2.content), r2.content);
});

await check("F5 executeFn 抛异常：转成错误结果", async () => {
  const boom = defineTool({
    name: "Boom", description: "x", inputSchema: z.object({}), readOnly: true, destructive: false,
    concurrencySafe: true, category: "test",
    executeFn: async () => { throw new Error("炸了"); },
  });
  const r = await call(boom, {});
  assert.ok(r.isError && r.content.includes("炸了"));
});

await check("F6 结果超过 30000 字符被截断并注明原长度", async () => {
  const r = await call(echoTool, { text: "x", times: 100_000 });
  assert.ok(r.content.length < 30_200);
  assert.match(r.content, /原长度 100000/);
});

await check("F8 新增工具成本：1 个 defineTool + 1 行 register", () => {
  // echoTool 本身就是例子：定义完成后只需注册
  const r = createDefaultRegistry().register(echoTool);
  assert.equal(r.list().length, 7);
});

await check("F9 缺少必填属性时类型检查报错（@ts-expect-error 由 typecheck:scripts 验证）", () => {
  const make = () =>
    // @ts-expect-error 缺少 category 属性，应当编译失败
    defineTool({ name: "NoCat", description: "x", inputSchema: z.object({}), readOnly: true, destructive: false, concurrencySafe: true, executeFn: async () => ({ content: "" }) });
  assert.equal(typeof make, "function");
});

await check("F11 Bash 的 concurrencySafe 按输入判断", () => {
  const cases: [string, boolean][] = [
    ["ls -la", true], ["git status", true], ["cat a.txt", true], ["pwd", true],
    ["rm x", false], ["ls; rm x", false], ["cat a > b", false], ["ls | wc", false],
    ["echo $(rm x)", false], ["git push", false], ["npm test", false],
  ];
  for (const [cmd, expected] of cases) {
    assert.equal(isReadOnlyCommand(cmd), expected, cmd);
    assert.equal(tool("Bash").isConcurrencySafe({ command: cmd }), expected, `工具层：${cmd}`);
  }
  assert.equal(tool("ReadFile").isConcurrencySafe({ file_path: "a" }), true);
  assert.equal(tool("WriteFile").isConcurrencySafe({ file_path: "a", content: "" }), false);
});

await check("属性取值和 spec 3.2 表格一致", () => {
  const table = registry.list().map((t) => [t.name, t.category, t.readOnly, t.destructive, t.concurrencyLabel]);
  assert.deepEqual(table, [
    ["ReadFile", "file", true, false, "是"],
    ["WriteFile", "file", false, true, "否"],
    ["EditFile", "file", false, false, "否"],
    ["Bash", "shell", false, true, "按输入判断"],
    ["Glob", "search", true, false, "是"],
    ["Grep", "search", true, false, "是"],
  ]);
});

await check("参数摘要取第一个必填字符串字段", () => {
  assert.equal(tool("ReadFile").summarizeInput({ file_path: "src/cli.tsx" }), "src/cli.tsx");
  assert.equal(tool("Bash").summarizeInput({ command: "npm test" }), "npm test");
  assert.equal(tool("Bash").summarizeInput({ command: "x".repeat(100) }).length, 40);
});

// ───────────── 六个工具 ─────────────
fs.writeFileSync(path.join(cwd, "five.txt"), "a\nb\nc\nd\ne\n");
fs.writeFileSync(path.join(cwd, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x41]));
fs.mkdirSync(path.join(cwd, "dir"));

await check("T-R1/T-R2 ReadFile：带行号；offset/limit", async () => {
  const r = await call(tool("ReadFile"), { file_path: "five.txt" });
  assert.equal(r.content, "1→a\n2→b\n3→c\n4→d\n5→e");
  assert.equal(r.summary, "5 行");
  const r2 = await call(tool("ReadFile"), { file_path: "five.txt", offset: 2, limit: 2 });
  assert.equal(r2.content.split("\n\n")[0], "2→b\n3→c");
  assert.match(r2.content, /还有 2 行未显示/);
});

await check("T-R3 ReadFile：不存在 / 目录 / 二进制", async () => {
  assert.match((await call(tool("ReadFile"), { file_path: "nope.txt" })).content, /不存在/);
  assert.match((await call(tool("ReadFile"), { file_path: "dir" })).content, /目录/);
  assert.match((await call(tool("ReadFile"), { file_path: "bin.dat" })).content, /二进制/);
});

await check("T-W1 WriteFile：自动建目录，内容一致", async () => {
  const r = await call(tool("WriteFile"), { file_path: "a/b/c.txt", content: "hello\nworld\n" });
  assert.ok(!r.isError, r.content);
  assert.equal(fs.readFileSync(path.join(cwd, "a/b/c.txt"), "utf8"), "hello\nworld\n");
  assert.match(r.content, /创建.*2 行.*12 字节/);
});

await check("T-W2 WriteFile：工作目录以外被 validateFn 拒绝", async () => {
  const outside = path.join(os.tmpdir(), `licoding-outside-${process.pid}.txt`);
  const r = await call(tool("WriteFile"), { file_path: outside, content: "x" });
  assert.ok(r.isError && /只允许修改工作目录/.test(r.content));
  assert.ok(!fs.existsSync(outside));
  const r2 = await call(tool("WriteFile"), { file_path: "../escape.txt", content: "x" });
  assert.ok(r2.isError, "../ 也要拒绝");
});

await check("T-E1/E2/E3 EditFile：唯一替换；0 次 / 3 次报错；replace_all", async () => {
  fs.writeFileSync(path.join(cwd, "e.txt"), "foo bar\nfoo baz\nfoo qux\nunique\n");
  const one = await call(tool("EditFile"), { file_path: "e.txt", old_string: "unique", new_string: "ONE $& $1" });
  assert.ok(!one.isError, one.content);
  assert.match(fs.readFileSync(path.join(cwd, "e.txt"), "utf8"), /ONE \$& \$1/, "$ 不应被当作替换模式");
  const zero = await call(tool("EditFile"), { file_path: "e.txt", old_string: "missing", new_string: "x" });
  assert.ok(zero.isError && /没有找到/.test(zero.content));
  const three = await call(tool("EditFile"), { file_path: "e.txt", old_string: "foo", new_string: "x" });
  assert.ok(three.isError && /3 次/.test(three.content));
  const all = await call(tool("EditFile"), { file_path: "e.txt", old_string: "foo", new_string: "F", replace_all: true });
  assert.equal(all.summary, "替换 3 处");
  assert.equal(fs.readFileSync(path.join(cwd, "e.txt"), "utf8").match(/F /g)?.length, 3);
  const same = await call(tool("EditFile"), { file_path: "e.txt", old_string: "F", new_string: "F" });
  assert.ok(same.isError && /相同/.test(same.content));
});

await check("T-B1 Bash：合并 stdout/stderr，退出码 3", async () => {
  const r = await call(tool("Bash"), { command: "echo hi; echo err >&2; exit 3" });
  assert.ok(r.isError);
  assert.match(r.content, /hi/);
  assert.match(r.content, /err/);
  assert.match(r.content, /退出码 3/);
});

await check("T-B2 Bash：超时结束进程", async () => {
  const t0 = Date.now();
  const r = await call(tool("Bash"), { command: "sleep 5", timeout_ms: 500 });
  const dt = Date.now() - t0;
  assert.ok(r.isError && /超时/.test(r.content));
  assert.ok(dt < 2000, `耗时 ${dt}ms`);
});

await check("T-B3 Bash：abort 后进程（包括子进程）被结束", async () => {
  const marker = `licoding-sleep-${process.pid}`;
  const c = new AbortController();
  setTimeout(() => c.abort(), 300);
  const t0 = Date.now();
  // 用 sh -c 再套一层，检查子进程也被结束
  const r = await call(tool("Bash"), { command: `sh -c 'sleep 30 # ${marker}'` }, c.signal);
  const dt = Date.now() - t0;
  assert.ok(r.isError && /中断/.test(r.content));
  assert.ok(dt < 1500, `耗时 ${dt}ms`);
  await new Promise((r) => setTimeout(r, 300));
  // 在 JS 里过滤：ps 命令本身的命令行不含 marker，不会把检查命令自己算进去
  const alive = execSync("ps ax -o pid=,command=").toString().split("\n").filter((l) => l.includes(marker));
  assert.deepEqual(alive, [], `残留进程：${alive.join(" | ")}`);
});

await check("T-B4 Bash：在工作目录执行", async () => {
  const r = await call(tool("Bash"), { command: "pwd" });
  assert.equal(r.content.split("\n")[0], cwd);
});

await check("T-G1 Glob：忽略 node_modules，按修改时间倒序", async () => {
  fs.mkdirSync(path.join(cwd, "src"));
  fs.mkdirSync(path.join(cwd, "node_modules/x"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "node_modules/x/i.ts"), "");
  fs.writeFileSync(path.join(cwd, "src/old.ts"), "// TODO old\n");
  const past = Date.now() / 1000 - 100;
  fs.utimesSync(path.join(cwd, "src/old.ts"), past, past);
  fs.writeFileSync(path.join(cwd, "src/new.ts"), "export const x = 1; // todo new\n");
  const r = await call(tool("Glob"), { pattern: "**/*.ts" });
  assert.deepEqual(r.content.split("\n"), ["src/new.ts", "src/old.ts"]);
});

await check("T-G2 Grep：files / content 模式", async () => {
  const files = await call(tool("Grep"), { pattern: "TODO" });
  assert.equal(files.content, "src/old.ts");
  const content = await call(tool("Grep"), { pattern: "TODO", output_mode: "content" });
  assert.equal(content.content, "src/old.ts:1:// TODO old");
});

await check("T-G3 Grep：ignore_case、glob 过滤、跳过二进制", async () => {
  fs.writeFileSync(path.join(cwd, "bin2.dat"), Buffer.concat([Buffer.from("TODO "), Buffer.from([0])]));
  const r = await call(tool("Grep"), { pattern: "todo", ignore_case: true });
  assert.deepEqual(r.content.split("\n").sort(), ["src/new.ts", "src/old.ts"], r.content);
  const g = await call(tool("Grep"), { pattern: "todo", ignore_case: true, glob: "new.*" });
  assert.equal(g.content, "src/new.ts");
});

await check("T-G4 Grep：不合法的正则", async () => {
  const r = await call(tool("Grep"), { pattern: "(" });
  assert.ok(r.isError && /正则/.test(r.content));
});

fs.rmSync(cwd, { recursive: true, force: true });
let failed = 0;
for (const [id, ok, msg] of results) {
  console.log(`${ok ? "✅" : "❌"} ${id}${ok ? "" : `\n   ${msg}`}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
