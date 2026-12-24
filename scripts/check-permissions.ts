/**
 * spec 006 单元检查：“总是允许”的规则键、匹配、持久化。
 * 运行：npx tsx scripts/check-permissions.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PermissionStore } from "../src/core/permissions.js";
import { bashPermissionKey } from "../src/tools/builtin/bash.js";
import { createDefaultRegistry } from "../src/tools/index.js";

const TOOLS = createDefaultRegistry().names();

// ── worker 模式：被 P9 以子进程方式启动，向同一个文件添加规则 ──
if (process.argv[2] === "--worker") {
  const [, , , file, project, tag] = process.argv;
  const store = new PermissionStore(file!, project!, TOOLS);
  for (let i = 0; i < 20; i++) store.add(`Bash(task-${tag}-${i})`, "conv_worker");
  process.exit(0);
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
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "licoding-perm-")));
const proj = path.join(root, "proj");
const other = path.join(root, "other");
fs.mkdirSync(proj);
fs.mkdirSync(other);
const key = (cmd: string) => bashPermissionKey(cmd)?.key ?? null;
const registry = createDefaultRegistry();

await check("K1 npm test / npm test -- --watch → Bash(npm test)", () => {
  assert.equal(key("npm test"), "Bash(npm test)");
  assert.equal(key("npm test -- --watch"), "Bash(npm test)");
});
await check("K2 git status -s / git log --oneline", () => {
  assert.equal(key("git status -s"), "Bash(git status)");
  assert.equal(key("git log --oneline"), "Bash(git log)");
});
await check("K3 npm run build / pnpm run lint", () => {
  assert.equal(key("npm run build"), "Bash(npm run build)");
  assert.equal(key("pnpm run lint"), "Bash(pnpm run lint)");
  assert.equal(key("yarn build"), "Bash(yarn build)");
});
await check("K4 ls ./src → 按完整命令（ls 不是子命令工具）", () => assert.equal(key("ls ./src"), "Bash(ls ./src)"));
await check("K12 非子命令工具按完整命令精确匹配：解释器不会被前缀放行（v3 安全修正）", () => {
  assert.equal(key("python a.py"), "Bash(python a.py)");
  assert.equal(key("echo  one"), "Bash(echo one)", "多个空格归一");
  assert.equal(key("npx foo"), "Bash(npx foo)");
  const store = new PermissionStore(null, proj, TOOLS);
  store.add(key("python a.py")!);
  store.add(key("bash x.sh")!);
  store.add(key("node x.js")!);
  for (const danger of [`python -c "import os"`, "python b.py", "bash -c 'rm -rf ~'", "node -e 'process.exit()'"]) {
    const k = key(danger);
    assert.ok(k === null || !store.match(k), `${danger} 不应被自动允许（键 ${k}）`);
  }
  assert.ok(store.match(key("python a.py")!), "原命令本身仍然匹配");
});
await check("K13 npm -v（子命令位置是选项）→ 按完整命令", () => assert.equal(key("npm -v"), "Bash(npm -v)"));
await check("K5 组合符号 → 不提供 a", () => {
  for (const c of ["npm test; rm -rf .", "cat a > b", "echo $(whoami)", "a && b", "ls | wc", "echo `id`"]) assert.equal(key(c), null, c);
});
await check("K6 高危命令 → 不提供 a", () => {
  for (const c of ["rm x", "sudo ls", "git push", "git reset --hard", "git clean -fd", "curl x", "wget x", "mv a b", "chmod 777 x", "dd if=x"]) assert.equal(key(c), null, c);
});
await check("K7/K8 规则 Bash(npm test)：不匹配含组合符号的命令，也不匹配 npm testing", () => {
  const store = new PermissionStore(null, proj, TOOLS);
  store.add("Bash(npm test)");
  assert.ok(store.match(key("npm test -- -u")!));
  assert.equal(key("npm test; rm x"), null, "组合命令根本拿不到规则键，必然需要确认");
  assert.equal(store.match(key("npm testing")!), undefined);
});
await check("K9 WriteFile：新建文件 / 已存在的文件", () => {
  fs.writeFileSync(path.join(proj, "exists.txt"), "x");
  const w = registry.get("WriteFile")!;
  assert.deepEqual(w.permissionKey({ file_path: "new.txt", content: "" }, { cwd: proj }), { key: "WriteFile(新建文件)", label: "新建文件" });
  assert.equal(w.permissionKey({ file_path: "exists.txt", content: "" }, { cwd: proj }), null);
});
await check("K10 EditFile → EditFile(*)", () => {
  assert.equal(registry.get("EditFile")!.permissionKey({ file_path: "a", old_string: "x", new_string: "y" }, { cwd: proj })?.key, "EditFile(*)");
});
await check("K11 撤销第 2 条后编号连续；clear 后为空", () => {
  const store = new PermissionStore(null, proj, TOOLS);
  ["Bash(a)", "Bash(b)", "Bash(c)"].forEach((k) => store.add(k));
  assert.equal(store.revoke(2)?.key, "Bash(b)");
  assert.deepEqual(store.list().map((r) => r.key), ["Bash(a)", "Bash(c)"]);
  assert.equal(store.clear(), 2);
  assert.deepEqual(store.list(), []);
});

// ── 持久化 ──
const file = path.join(root, "cfg", "permissions.json");
await check("P1 写入文件后，新建的 store（模拟重启）能读到", () => {
  const a = new PermissionStore(file, proj, TOOLS);
  assert.equal(a.add("Bash(npm test)", "conv_aaaaaaaa").persisted, true);
  const b = new PermissionStore(file, proj, TOOLS);
  assert.ok(b.match("Bash(npm test)"));
  assert.equal(b.list()[0]!.conversationId, "conv_aaaaaaaa", "R16：记录会话 ID");
});
await check("P2 另一个项目读不到", () => {
  assert.equal(new PermissionStore(file, other, TOOLS).match("Bash(npm test)"), undefined);
});
await check("P3 通过软链接进入同一个项目，按真实路径匹配", () => {
  const link = path.join(root, "link-to-proj");
  fs.symlinkSync(proj, link);
  assert.ok(new PermissionStore(file, link, TOOLS).match("Bash(npm test)"));
});
await check("P4 文件 600、目录 700", () => {
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
  assert.equal((fs.statSync(path.dirname(file)).mode & 0o777).toString(8), "700");
});
await check("P6/P7 revoke 写回文件；clear 只清当前项目", () => {
  const o = new PermissionStore(file, other, TOOLS);
  o.add("EditFile(*)");
  const p = new PermissionStore(file, proj, TOOLS);
  p.add("Bash(git status)");
  p.revoke(1); // Bash(npm test)
  assert.deepEqual(new PermissionStore(file, proj, TOOLS).list().map((r) => r.key), ["Bash(git status)"]);
  p.clear();
  assert.deepEqual(new PermissionStore(file, proj, TOOLS).list(), []);
  assert.deepEqual(new PermissionStore(file, other, TOOLS).list().map((r) => r.key), ["EditFile(*)"], "其他项目保留");
});
await check("P8 文件损坏：不启用规则、不覆盖文件、新增规则只在内存里", () => {
  const bad = path.join(root, "bad", "permissions.json");
  fs.mkdirSync(path.dirname(bad));
  fs.writeFileSync(bad, "{ 这不是 JSON");
  const store = new PermissionStore(bad, proj, TOOLS);
  assert.ok(store.loadError && /JSON/.test(store.loadError));
  assert.equal(store.isPersistent, false);
  assert.equal(store.add("Bash(npm test)").persisted, false);
  assert.ok(store.match("Bash(npm test)"), "本次运行内仍然生效");
  assert.equal(fs.readFileSync(bad, "utf8"), "{ 这不是 JSON", "文件没有被改动");
});
await check("P11 未知工具的规则被忽略，不影响其他规则", () => {
  const f = path.join(root, "unknown", "permissions.json");
  fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(f, JSON.stringify({ version: 1, projects: { [proj]: [{ key: "Foo(*)", createdAt: "x" }, { key: "Bash(ls)", createdAt: "x" }, { nope: 1 }] } }));
  assert.deepEqual(new PermissionStore(f, proj, TOOLS).list().map((r) => r.key), ["Bash(ls)"]);
});
await check("P9 两个进程同时各加 20 条：一条不少，文件始终是合法 JSON", async () => {
  const f = path.join(root, "concurrent", "permissions.json");
  const self = fileURLToPath(import.meta.url);
  let invalidReads = 0;
  let stop = false;
  // 写入期间不断读取，检查任何时候都是合法 JSON
  const reader = (async () => {
    while (!stop) {
      try {
        JSON.parse(fs.readFileSync(f, "utf8"));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") invalidReads++;
      }
      await new Promise((r) => setTimeout(r, 1));
    }
  })();
  const run = (tag: string) =>
    new Promise<number>((resolve) => {
      const child = spawn(process.execPath, [...process.execArgv, self, "--worker", f, proj, tag], { stdio: "inherit" });
      child.on("exit", (code) => resolve(code ?? -1));
    });
  const codes = await Promise.all([run("A"), run("B")]);
  stop = true;
  await reader;
  assert.deepEqual(codes, [0, 0]);
  const keys = new PermissionStore(f, proj, TOOLS).list().map((r) => r.key);
  assert.equal(keys.length, 40, `实际 ${keys.length} 条`);
  assert.equal(invalidReads, 0, `读到 ${invalidReads} 次不完整的文件`);
  assert.ok(!fs.existsSync(`${f}.lock`), "锁文件已清理");
});

fs.rmSync(root, { recursive: true, force: true });
let failed = 0;
for (const [id, ok, msg] of results) {
  console.log(`${ok ? "✅" : "❌"} ${id}${ok ? "" : `\n   ${msg}`}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
