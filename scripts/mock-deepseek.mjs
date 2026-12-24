#!/usr/bin/env node
/**
 * 本地 DeepSeek（OpenAI 兼容）SSE mock 服务，用于不花钱地验收。
 *
 *   node scripts/mock-deepseek.mjs
 *   LICODING_BASE_URL=http://127.0.0.1:8787 DEEPSEEK_API_KEY=x LICODING_PROVIDER=deepseek npm run dev
 *
 * 环境变量：
 *   PORT       监听端口，默认 8787
 *   MOCK_MODE  ok（默认）| slow（每块 200ms，用于测试中断和逐块出字）| 401
 *              | length（finish_reason=length）| filter（finish_reason=content_filter）
 *              | real（长段落思考 + 3 字一块的正文，接近真实 DeepSeek）| long（60 行）
 *              | longpara（3000 字不换行的长段落，LONGPARA_LANG=en 切换成英文）
 *              | markdown（标题、列表、代码块、表格、长段落，3 字一块）
 *              | tools（第 1 次请求返回工具调用，收到 tool 消息后返回最终回答）
 *   MOCK_TOOL_CALL  tools 模式下调用的工具，JSON：{"name":"Bash","arguments":{"command":"echo hi"}}，
 *                   默认 ReadFile(README.md)；也可以是数组（一次回复多个调用）
 *   MOCK_BARE_USAGE=1  usage 只返回 prompt/completion/total（测试可选字段缺失）
 *   MOCK_LOG   每个请求以一行 JSON 追加写入该文件（另外也会打印到 stderr）
 */
import fs from "node:fs";
import http from "node:http";

const PORT = Number(process.env.PORT ?? 8787);
const MODE = process.env.MOCK_MODE ?? "ok";
const LOG = process.env.MOCK_LOG;
const BARE_USAGE = process.env.MOCK_BARE_USAGE === "1";
const FINISH = { length: "length", filter: "content_filter" }[MODE] ?? "stop";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;

  const line = JSON.stringify({ method: req.method, url: req.url, body });
  console.error(line);
  if (LOG) fs.appendFileSync(LOG, line + "\n");

  if (!req.url?.endsWith("/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  if (MODE === "401") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Authentication Fails (mock)", type: "authentication_error" } }));
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const slow = MODE === "slow";
  const delay = slow ? 200 : MODE === "real" ? 25 : MODE === "long" ? 30 : 20;
  const base = { id: "mock-1", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model };
  const send = (obj) => res.write(`data: ${JSON.stringify({ ...base, ...obj })}\n\n`);

  const userTurns = body.messages.filter((m) => m.role === "user").length;
  const thinking = body.thinking?.type === "enabled";
  const { reasoning, content, toolCalls = [] } = script(MODE, userTurns, slow, body);
  const reasoningParts = thinking ? reasoning : [];
  const contentParts = content;

  for (const r of reasoningParts) {
    if (res.destroyed) return; // 客户端中断
    send({ choices: [{ index: 0, delta: { role: "assistant", content: null, reasoning_content: r }, finish_reason: null }] });
    await sleep(delay);
  }
  for (const c of contentParts) {
    if (res.destroyed) return;
    send({ choices: [{ index: 0, delta: { content: c }, finish_reason: null }] });
    await sleep(delay);
  }
  // 工具调用：第一片带 id 和 name，参数切成碎片分多次发送（检验客户端按 index 拼接）
  for (const [index, tc] of toolCalls.entries()) {
    if (res.destroyed) return;
    send({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }] }, finish_reason: null }] });
    for (const piece of JSON.stringify(tc.arguments).match(/[\s\S]{1,4}/g) ?? []) {
      await sleep(delay);
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: piece } }] }, finish_reason: null }] });
    }
  }
  send({ choices: [{ index: 0, delta: { content: "" }, finish_reason: toolCalls.length ? "tool_calls" : FINISH }] });
  send({
    choices: [],
    usage: BARE_USAGE
      ? { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }
      : {
          prompt_tokens: 120,
          completion_tokens: 30,
          total_tokens: 150,
          prompt_tokens_details: { cached_tokens: 64 },
          completion_tokens_details: { reasoning_tokens: 12 },
          prompt_cache_hit_tokens: 64,
          prompt_cache_miss_tokens: 56,
        },
  });
  res.end("data: [DONE]\n\n");
});

/** 各模式的思考内容与正文（已切成 chunk） */
function script(mode, userTurns, slow, body) {
  const chunks = (str, n) => str.match(new RegExp(`[\\s\\S]{1,${n}}`, "g")) ?? [];
  switch (mode) {
    case "real":
      return {
        reasoning: chunks("用户问最长回文子串的暴力解法，我需要先说明枚举所有子串的思路，再说明如何判断回文，最后给出代码和复杂度分析。".repeat(5).slice(0, 200), 6),
        content: chunks("## 思路\n\n暴力解法的核心就两点：\n\n1. 枚举所有子串：`i` 从 0 到 n-1，`j` 从 i 到 n-1，共 O(n²) 个\n2. 对每个子串判断是否回文：O(n)\n\n总复杂度 O(n³)。", 3),
      };
    case "tools": {
      // 只看本轮：最后一条消息是工具结果时给最终回答，否则（新的提问）发起工具调用
      const lastUser = body.messages.findLastIndex((m) => m.role === "user");
      const results = body.messages.slice(lastUser + 1).filter((m) => m.role === "tool");
      if (results.length === 0) {
        const spec = JSON.parse(process.env.MOCK_TOOL_CALL ?? '{"name":"ReadFile","arguments":{"file_path":"README.md"}}');
        const list = Array.isArray(spec) ? spec : [spec];
        return {
          reasoning: ["需要先看一下文件。"],
          content: ["我先", "看一下。"],
          toolCalls: list.map((c, i) => ({ id: `call_${i + 1}`, name: c.name, arguments: c.arguments })),
        };
      }
      const total = results.reduce((n, m) => n + String(m.content).length, 0);
      return { reasoning: ["拿到结果了。"], content: [`工具返回了 ${total} 字，`, "这是最终回答。"] };
    }
    case "markdown": {
      const doc = [
        "## 思路",
        "",
        "【MD开头】暴力解法的核心就两点：**枚举**所有子串，再用 `isPal` 判断是否回文；这种写法简单直接，但复杂度是 O(n³)，字符串很长时会很慢，所以面试中通常需要继续优化到中心扩展或者动态规划。",
        "",
        "- 内置工具：`builtin/readFile.ts`、`builtin/writeFile.ts`、`builtin/editFile.ts`、`builtin/bash.ts`、`builtin/glob.ts`、`builtin/grep.ts`",
        "- [x] 已经完成的任务",
        "",
        "```ts",
        "/* 判断回文",
        "   多行注释 */",
        "function isPal(s: string): boolean {",
        "  return s === [...s].reverse().join(\"\");",
        "}",
        "```",
        "",
        "| 方法 | 复杂度 | 说明 |",
        "|:--|:--:|--:|",
        "| 暴力 | O(n³) | 简单 |",
        "| 中心扩展 | O(n²) | 推荐 |",
        "",
        "> 注意：边界条件要单独处理。【MD结尾】",
      ].join("\n");
      return { reasoning: ["先列出思路。"], content: chunks(doc, 3) };
    }
    case "long":
      return {
        reasoning: ["先列出步骤。"],
        content: Array.from({ length: 60 }, (_, i) => `第${String(i + 1).padStart(2, "0")}行 解题思路内容\n`),
      };
    case "longpara": {
      const en = process.env.LONGPARA_LANG === "en";
      const body = en
        ? "[BEGIN-MARK] " + "brute force enumerates every substring and checks whether it is a palindrome. ".repeat(40).slice(0, 3000) + " [END-MARK]"
        : "【开头标记】" + "暴力解法需要枚举所有子串并逐个判断是否为回文。".repeat(150).slice(0, 3000) + "【结尾标记】";
      return { reasoning: ["先想想。"], content: chunks(body, 15) };
    }
    default:
      return {
        reasoning: Array(slow ? 10 : 1).fill(["用户发来消息，", "\n我来想想", "怎么回答。"]).flat(),
        content: Array(slow ? 10 : 1).fill(["你好！", "这是 mock ", `第 ${userTurns} 轮`, "回复。"]).flat(),
      };
  }
}

server.listen(PORT, "127.0.0.1", () => {
  console.error(`mock deepseek listening on http://127.0.0.1:${PORT} (mode=${MODE})`);
});
