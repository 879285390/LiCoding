import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PermissionSystem, getHardBlockedCommand } from "../src/core/permissionSystem.js";
import { checkPathAccess, realPathFor } from "../src/tools/util/fsUtil.js";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "licoding-permissions-"));
const project = path.join(temp, "project");
const user = path.join(temp, "user");
const outside = path.join(temp, "outside");
fs.mkdirSync(path.join(project, ".licoding"), { recursive: true });
fs.mkdirSync(user, { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.writeFileSync(path.join(project, "inside.txt"), "ok");
fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

const tools = ["ReadFile", "WriteFile", "EditFile", "Bash", "Glob", "Grep"];
const system = new PermissionSystem(project, tools, user);
const bash = (command: string) => ({ command });

assert.equal(system.evaluate("ReadFile", { file_path: path.join(project, "inside.txt") }, project, true).decision, "allow");
assert.equal(system.evaluate("WriteFile", { file_path: path.join(project, "inside.txt") }, project, false).decision, "confirm");

fs.writeFileSync(system.userFile, 'rules:\n  - match: "Bash(git *)"\n    action: allow\n');
const withUser = new PermissionSystem(project, tools, user);
assert.equal(withUser.evaluate("Bash", bash("git status"), project, false).decision, "allow");

fs.writeFileSync(withUser.projectFile, 'rules:\n  - match: "Bash(git status*)"\n    action: deny\n');
const withProject = new PermissionSystem(project, tools, user);
assert.equal(withProject.evaluate("Bash", bash("git status -s"), project, false).decision, "deny");

fs.writeFileSync(withProject.localFile, 'rules:\n  - match: "Bash(git status*)"\n    action: allow\n');
const withLocal = new PermissionSystem(project, tools, user);
assert.equal(withLocal.evaluate("Bash", bash("git status -s"), project, false).decision, "allow");
withLocal.addSessionRule("Bash(git status*)", "deny");
assert.equal(withLocal.evaluate("Bash", bash("git status -s"), project, false).decision, "deny");

withLocal.setMode("strict");
assert.equal(withLocal.evaluate("ReadFile", { file_path: path.join(project, "inside.txt") }, project, true).decision, "confirm");
withLocal.setMode("allow");
assert.equal(withLocal.evaluate("Bash", bash("git status -s"), project, false).decision, "allow");
assert.match(getHardBlockedCommand("git reset --hard") ?? "", /黑名单|禁止/);
assert.match(getHardBlockedCommand("echo ok && /bin/rm file") ?? "", /黑名单/);
assert.equal(getHardBlockedCommand("git status"), null);

const link = path.join(project, "outside-link");
fs.symlinkSync(outside, link);
assert.equal(realPathFor(path.join(link, "secret.txt")), fs.realpathSync.native(path.join(outside, "secret.txt")));
assert.match(checkPathAccess(project, path.join(link, "secret.txt")) ?? "", /未授权工作目录之外/);

fs.rmSync(temp, { recursive: true, force: true });
console.log("✅ 分层权限、模式覆盖、硬黑名单检查完成");
