/**
 * spec 007 单元检查：折行、渲染、流式切块。
 * 运行：npx tsx scripts/check-markdown.ts
 */
import assert from "node:assert/strict";
import stringWidth from "string-width";
import { MarkdownRenderer, MarkdownStream, pendingRows, renderAll } from "../src/ui/markdown/index.js";
import { rowText, rowWidth } from "../src/ui/markdown/style.js";
import { NO_END, NO_START, wrapSegments } from "../src/ui/markdown/wrap.js";

const results: [string, boolean, string?][] = [];
function check(id: string, fn: () => void) {
  try {
    fn();
    results.push([id, true]);
  } catch (e) {
    results.push([id, false, (e as Error).message]);
  }
}
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const wrapPlain = (text: string, width: number) => wrapSegments([{ text, style: {} }], width).map(rowText);
const E2 = "- 内置工具：`builtin/readFile.ts`、`builtin/writeFile.ts`、`builtin/editFile.ts`、`builtin/bash.ts`、`builtin/glob.ts`、`builtin/grep.ts`";

// ───────────── 折行 ─────────────
check("W1 E2 原句（渲染后）宽度 118/60/40：行首没有“、”，英文串不切开", () => {
  for (const w of [118, 60, 40]) {
    const rows = renderAll(E2, w).map(strip);
    rows.forEach((r) => assert.ok(!r.trimStart().startsWith("、"), `宽度 ${w}：${r}`));
    rows.forEach((r) => assert.ok(stringWidth(r) <= w, `宽度 ${w} 超出：${r}`));
    const text = rows.join("\n");
    for (const word of ["builtin/readFile.ts", "builtin/writeFile.ts", "builtin/editFile.ts", "builtin/glob.ts"]) {
      assert.ok(text.includes(word), `宽度 ${w}：${word} 被切开`);
    }
  }
});
check("W2 纯中文长句，宽度 20：行首没有标点，每行 ≤ 20", () => {
  const s = "暴力解法需要枚举所有子串，并逐个判断是否为回文！复杂度是多少？是三次方。所以要优化，用中心扩展。";
  const rows = wrapPlain(s, 20);
  rows.forEach((r) => assert.ok(!NO_START.has([...r][0]!), r));
  rows.forEach((r) => assert.ok(stringWidth(r) <= 20, r));
  assert.equal(rows.join(""), s);
});
check("W3 开括号落在行尾时移到下一行", () => {
  const rows = wrapPlain("一二三四五六七八九（注释内容）", 20);
  rows.forEach((r) => assert.ok(!NO_END.has([...r].at(-1)!), `行尾是开括号：${r}`));
});
check("W4 100 字符的 URL，宽度 40：硬切，每行 ≤ 40", () => {
  const url = "https://example.com/" + "a".repeat(80);
  const rows = wrapPlain(url, 40);
  rows.forEach((r) => assert.ok(stringWidth(r) <= 40));
  assert.equal(rows.join(""), url);
});
check("W5 加粗文字跨行：每行样式独立开关，去掉 ANSI 后文字完整", () => {
  const rows = renderAll("**" + "加粗的文字".repeat(10) + "**", 20);
  assert.ok(rows.length > 1);
  rows.forEach((r) => {
    assert.ok(r.includes("\x1b[1m"), "每一行都重新打开加粗");
    assert.ok(r.endsWith("\x1b[0m"), "每一行末尾复位");
  });
  assert.equal(rows.map(strip).join(""), "加粗的文字".repeat(10));
});
check("W7 O(n)、O(n³)、f(x) 这类表达式不被切开（真实 DeepSeek 输出中发现）", () => {
  const text = "每个子串的判断平均是 O(n)，总复杂度为 O(n³)，调用 f(x) 和 arr[i] 时最坏情况仍是 O(n²)。";
  for (let w = 12; w <= 60; w++) {
    const joined = wrapPlain(text, w).join("\n");
    for (const expr of ["O(n)", "O(n³)", "f(x)", "arr[i]", "O(n²)"]) assert.ok(joined.includes(expr), `宽度 ${w}：${expr} 被切开\n${joined}`);
  }
});
check("W6 随机中英混排 2000 段 × 宽度 10~120：宽度、完整性、折行产生的行首无禁则标点", () => {
  let seed = 42;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);
  const cjk = [..."的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经"];
  const punct = [..."，。、！？：；）」"];
  const words = ["builtin/glob.ts", "TypeScript", "O(n²)", "README.md", "npm", "x", "https://a.dev/p?q=1", "42"];
  let violations = 0;
  for (let n = 0; n < 2000; n++) {
    let s = "";
    const len = 5 + rand(80);
    for (let i = 0; i < len; i++) {
      const r = rand(10);
      s += r < 6 ? cjk[rand(cjk.length)] : r < 7 ? punct[rand(punct.length)] : r < 9 ? words[rand(words.length)] : " ";
    }
    const w = 10 + rand(111);
    const rows = wrapPlain(s, w);
    rows.forEach((r, i) => {
      assert.ok(stringWidth(r) <= w, `宽度 ${w} 超出：${JSON.stringify(r)}`);
      // 只统计折行产生的行首（第一行的开头是原文本身，不是折行造成的）
      if (i > 0 && NO_START.has([...r][0] ?? "")) violations++;
    });
    assert.equal(rows.join("").replace(/ /g, ""), s.replace(/ /g, ""), `内容不一致：${JSON.stringify(s)}`);
  }
  assert.equal(violations, 0, `行首禁则标点 ${violations} 次`);
});

// ───────────── 渲染 ─────────────
check("M1 标题：加粗 + 强调色，不显示 #", () => {
  const [row] = renderAll("## 思路", 80);
  assert.equal(strip(row!), "思路");
  assert.ok(row!.includes("1;36") || (row!.includes("1") && row!.includes("36")));
});
check("M2 加粗 / 斜体 / 删除线 / 行内代码：样式存在，标记不显示", () => {
  const [row] = renderAll("**粗** *斜* ~~删~~ `码`", 80);
  assert.equal(strip(row!), "粗 斜 删 码");
  for (const code of ["\x1b[1m", "\x1b[3m", "\x1b[9m", "\x1b[33m"]) assert.ok(row!.includes(code), `缺少 ${JSON.stringify(code)}`);
});
check("M3 代码块：语言标签 + │ 前缀，关键字 / 字符串 / 注释颜色不同", () => {
  const rows = renderAll("```ts\nconst s = \"x\"; // 注释\n```", 80);
  assert.equal(strip(rows[0]!), "ts");
  assert.ok(strip(rows[1]!).startsWith("│ const"));
  for (const c of ["35m", "32m", "90"]) assert.ok(rows[1]!.includes(c), `缺少颜色 ${c}`);
});
check("M4 未知语言：纯文本，不报错", () => {
  const rows = renderAll("```unknownlang\nhello <b> & world\n```", 80);
  assert.equal(strip(rows[1]!), "│ hello <b> & world");
});
check("M5 超宽代码行：截断并以 … 结尾，宽度 ≤ 可用宽度", () => {
  const rows = renderAll("```ts\n" + "const x = " + "1 + ".repeat(40) + "1;\n```", 40);
  assert.ok(strip(rows[1]!).endsWith("…"));
  assert.ok(stringWidth(strip(rows[1]!)) <= 40);
});
check("M6 嵌套列表 / 有序列表 / 任务列表", () => {
  const rows = renderAll("3. 第三\n4. 第四\n   - 嵌套\n   - [x] 完成\n   - [ ] 未完成", 80).map(strip);
  assert.deepEqual(rows, ["3. 第三", "4. 第四", "   • 嵌套", "   ☑ 完成", "   ☐ 未完成"]);
});
check("M6b 列表续行与文字对齐", () => {
  const rows = renderAll("- " + "很长的列表项文字".repeat(6), 30).map(strip);
  assert.ok(rows.length > 1);
  rows.slice(1).forEach((r) => assert.ok(r.startsWith("  ") && !r.startsWith("   "), `续行缩进：${JSON.stringify(r)}`));
});
check("M7 引用：▎ 前缀，暗色", () => {
  const [row] = renderAll("> 注意事项", 80);
  assert.equal(strip(row!), "▎ 注意事项");
  assert.ok(row!.includes("\x1b[2m"));
});
check("M8 链接：文字 + (url)；文字和 url 相同时只显示一次", () => {
  assert.equal(strip(renderAll("[文档](https://x.dev)", 80)[0]!), "文档 (https://x.dev)");
  assert.equal(strip(renderAll("https://x.dev", 80)[0]!), "https://x.dev");
});
check("M9 中英文表格：边框对齐（按显示宽度）", () => {
  const rows = renderAll("| 方法 | complexity |\n|--|--|\n| 中心扩展 | O(n²) |", 80).map(strip);
  const widths = new Set(rows.map((r) => stringWidth(r)));
  assert.equal(widths.size, 1, `各行宽度不一致：${rows.join(" / ")}`);
  assert.ok(rows[0]!.startsWith("┌") && rows.at(-1)!.startsWith("└"));
});
check("M10 12 列表格，宽度 40：回退为原始 Markdown", () => {
  const header = "|" + Array.from({ length: 12 }, (_, i) => ` c${i} `).join("|") + "|";
  const rows = renderAll(`${header}\n|${"--|".repeat(12)}\n|${" 1 |".repeat(12)}`, 40).map(strip);
  assert.ok(rows[0]!.startsWith("| c0"), rows[0]);
});
check("M11 不完整的 Markdown：不抛异常，文字完整", () => {
  for (const md of ["**没闭合的加粗", "| a | b |\n|--", "```ts\nconst a = 1;", "<div>html</div>", "[链接没闭合(http"]) {
    const text = renderAll(md, 40).map(strip).join("");
    for (const word of md.replace(/[*`|\-<>/[\]()]|ts\n/g, " ").split(/\s+/).filter((w) => w.length > 1)) {
      assert.ok(text.includes(word), `${JSON.stringify(md)} 丢失了 ${word}：${text}`);
    }
  }
});

// ───────────── 流式切块 ─────────────
const DOC = `## 思路\n\n暴力解法的核心就两点：**枚举**所有子串。\n\n1. 第一\n2. 第二\n\n\`\`\`ts\n/* 多行\n   注释 */\nconst a = 1;\n\`\`\`\n\n| a | b |\n|--|--|\n| 1 | 2 |\n\n> 引用\n\n收尾的一段话。`;
function streamRender(text: string, chunk: number, width: number): string[] {
  const s = new MarkdownStream();
  const r = new MarkdownRenderer();
  const rows: string[] = [];
  for (let i = 0; i < text.length; i += chunk) rows.push(...r.render(s.push(text.slice(i, i + chunk)), width).map((x) => x.map((g) => g.text).join("")));
  rows.push(...r.render(s.end(), width).map((x) => x.map((g) => g.text).join("")));
  return rows;
}
check("B1 按 1 / 3 / 7 字符切块输入，结果完全一致，并且与一次性渲染一致", () => {
  const once = renderAll(DOC, 60).map(strip);
  for (const n of [1, 3, 7]) assert.deepEqual(streamRender(DOC, n, 60), once, `chunk=${n}`);
});
check("B2 代码块进行到一半：已完成的行已经输出，未完成的行留在 pendingText", () => {
  const s = new MarkdownStream();
  const out = s.push("```ts\nconst a = 1;\nconst b");
  assert.deepEqual(out.map((o) => o.kind), ["codeStart", "codeLine"]);
  assert.equal(s.pendingText, "const b");
  assert.ok(s.inCodeBlock);
});
check("B3 多行注释逐行输入：每一行都按注释着色", () => {
  const s = new MarkdownStream();
  const r = new MarkdownRenderer();
  const rows: string[] = [];
  for (const ch of "```ts\n/* 第一行\n   第二行\n   第三行 */\nx\n```\n") rows.push(...r.render(s.push(ch), 60).map((row) => row.map((g) => (g.style.color === "gray" ? `[${g.text}]` : g.text)).join("")));
  assert.deepEqual(rows.slice(1, 4), ["│ [/* 第一行]", "│ [   第二行]", "│ [   第三行 */]"]);
});
check("B5 逐行固定：段落、列表项读完一行就输出；表格要等结束；空行变为间距", () => {
  const s = new MarkdownStream();
  assert.deepEqual(s.push("第一行\n第二").map((o) => o.kind), ["line"]);
  assert.deepEqual(s.push("行\n- 项目一\n- 项").map((o) => o.kind), ["line", "line"]);
  assert.deepEqual(s.push("目二\n\n| a | b |\n|--|--|\n| 1 | 2 |\n").map((o) => o.kind), ["line", "gap"], "表格还没结束");
  assert.deepEqual(s.push("结尾\n").map((o) => o.kind), ["table", "line"]);
  const rows = renderAll("第一行\n第二行\n\n\n第三段\n\n", 40).map(strip);
  assert.deepEqual(rows, ["第一行", "第二行", "", "第三段"], "单换行保留；连续空行只算一个；末尾空行不输出");
});
check("B4 3000 字的一行（中间没有换行）：结束前不输出，pendingText 是已到达的全文，结束后作为一行输出；动态区行数受限", () => {
  const para = "暴力解法需要枚举所有子串。".repeat(250).slice(0, 3000);
  const s = new MarkdownStream();
  let outputs = 0;
  for (let i = 0; i < para.length; i += 15) outputs += s.push(para.slice(i, i + 15)).length;
  assert.equal(outputs, 0);
  assert.equal(s.pendingText, para);
  assert.ok(pendingRows(s.pendingText, 60, 6).length <= 6);
  const end = s.end();
  assert.equal(end.length, 1);
  assert.equal(end[0]!.kind, "line");
});

let failed = 0;
for (const [id, ok, msg] of results) {
  console.log(`${ok ? "✅" : "❌"} ${id}${ok ? "" : `\n   ${msg}`}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);

void rowWidth;
