/**
 * spec 003 单元检查：流式显示切分的纯函数。
 * 运行：npx tsx scripts/check-stream-buffer.ts
 */
import assert from "node:assert/strict";
import stringWidth from "string-width";
import { hardWrap, layoutBudget, maxFrameHeight, splitCommittable, tailRows } from "../src/ui/streamBuffer.js";

const results: [string, boolean, string?][] = [];
function check(id: string, fn: () => void) {
  try {
    fn();
    results.push([id, true]);
  } catch (e) {
    results.push([id, false, (e as Error).message]);
  }
}

/** 模拟流式：逐块追加，每次切分，最终把 commit + tail 拼回去 */
function simulate(full: string, chunk: number, width: number, maxTail: number) {
  let buffer = "";
  const committed: { text: string }[] = [];
  let maxTailWidth = 0;
  for (let i = 0; i < full.length; i += chunk) {
    buffer += full.slice(i, i + chunk);
    const { commit, tail } = splitCommittable(buffer, width, maxTail);
    commit.forEach((text) => committed.push({ text }));
    buffer = tail;
    maxTailWidth = Math.max(maxTailWidth, stringWidth(tail));
  }
  return { committed, tail: buffer, maxTailWidth };
}


check("hardWrap：中文按 2 列、每段 ≤ 宽度、拼回原文", () => {
  const s = "暴力解法需要枚举所有子串".repeat(20);
  const parts = hardWrap(s, 31);
  parts.forEach((p) => assert.ok(stringWidth(p) <= 31, `宽度 ${stringWidth(p)}`));
  assert.equal(parts.join(""), s);
  assert.ok(parts.slice(0, -1).every((p) => stringWidth(p) === 30), "31 列放不下第 16 个中文字，应切在 30 列");
});

check("hardWrap：不切开 emoji 组合字符", () => {
  const s = "👍🏽".repeat(30) + "👨‍👩‍👧";
  const parts = hardWrap(s, 9);
  assert.equal(parts.join(""), s);
  parts.forEach((p) => assert.ok(!p.startsWith("\u{1F3FD}"), "肤色修饰符不应和前面的手势分开"));
});

check("splitCommittable：按换行切出完整行", () => {
  assert.deepEqual(splitCommittable("a\nb\nc", 80, 2), { commit: ["a", "b"], tail: "c", tailIsContinuation: false });
  assert.deepEqual(splitCommittable("a\n", 80, 2), { commit: ["a"], tail: "", tailIsContinuation: false });
  assert.deepEqual(splitCommittable("## 思路\n\n暴力", 80, 2), { commit: ["## 思路", ""], tail: "暴力", tailIsContinuation: false });
});

check("splitCommittable：长段落（中文 3000 字、不换行）尾部始终 ≤ 宽度 × 2，并能拼回原文", () => {
  const full = "暴力解法需要枚举所有子串并逐个判断是否为回文。".repeat(150).slice(0, 3000);
  const { committed, tail, maxTailWidth } = simulate(full, 15, 78, 2);
  assert.ok(maxTailWidth <= 78 * 2, `尾部最大宽度 ${maxTailWidth}`);
  committed.forEach((c) => assert.ok(stringWidth(c.text) <= 78));
  assert.equal(committed.map((c) => c.text).join("") + tail, full);
});

check("splitCommittable：英文长段落同样成立", () => {
  const full = "brute force enumerates every substring and checks whether it is a palindrome. ".repeat(40);
  const { committed, tail, maxTailWidth } = simulate(full, 7, 78, 2);
  assert.ok(maxTailWidth <= 156);
  assert.equal(committed.map((c) => c.text).join("") + tail, full);
});

check("splitCommittable：碎片化流式 + 换行，按顺序拼回原文", () => {
  const full = "## 思路\n\n暴力解法的核心就两点：\n\n1. 枚举所有子串\n2. 判断回文\n\n总复杂度 O(n³)。";
  const { committed, tail } = simulate(full, 3, 78, 2);
  assert.equal(committed.map((c) => c.text).join("\n") + "\n" + tail, full);
});

check("splitCommittable：maxTailRows = 0 时尾部仍不超过 1 行宽度", () => {
  const { maxTailWidth } = simulate("中".repeat(500), 9, 40, 0);
  assert.ok(maxTailWidth <= 40);
});

check("tailRows：行数 ≤ maxRows、每行 ≤ 宽度、取的是末尾", () => {
  const text = "用户问最长回文子串的暴力解法，我需要先说明枚举所有子串的思路。".repeat(30);
  const rows = tailRows(text, 40, 6);
  assert.equal(rows.length, 6);
  rows.forEach((r) => assert.ok(stringWidth(r) <= 40));
  assert.ok(text.endsWith(rows[rows.length - 1]!));
  assert.deepEqual(tailRows(text, 40, 0), []);
  assert.deepEqual(tailRows("", 40, 6), []);
});

check("layoutBudget：终端 2~60 行，任何一帧都 ≤ 行数 − 1", () => {
  for (let rows = 2; rows <= 60; rows++) {
    const b = layoutBudget(rows);
    const h = maxFrameHeight(b);
    assert.ok(h.busy <= rows - 1, `rows=${rows} 生成中帧高 ${h.busy}`);
    assert.ok(h.idle <= rows - 1, `rows=${rows} 空闲帧高 ${h.idle}`);
  }
});

check("layoutBudget：常规终端（24 行）保持原来的样式", () => {
  assert.deepEqual(layoutBudget(24), { gaps: true, tailRows: 2, reasoningRows: 6, inputBorder: true, footer: true });
  assert.equal(layoutBudget(4).inputBorder, false);
  assert.equal(layoutBudget(4).footer, true);
  assert.equal(layoutBudget(3).footer, false, "3 行终端不显示 ID（spec 004 R3）");
  assert.equal(layoutBudget(6).inputBorder, true);
});

let failed = 0;
for (const [id, ok, msg] of results) {
  console.log(`${ok ? "✅" : "❌"} ${id}${ok ? "" : `\n   ${msg}`}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);

