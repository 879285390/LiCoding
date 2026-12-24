import fs from "node:fs";
import path from "node:path";
import { realPathFor } from "../tools/util/fsUtil.js";

const INCLUDE_DEPTH_LIMIT = 8;
const INSTRUCTION_FILES = ["LiCODE.md", ".licode/LiCODE.md"] as const;

export function loadProjectInstructions(cwd: string, home = process.env.HOME ?? ""): string {
  const sections: string[] = [];
  for (let index = 0; index < INSTRUCTION_FILES.length; index++) {
    const file = INSTRUCTION_FILES[index]!;
    const content = loadIncluded(path.join(cwd, file), cwd);
    if (content) sections.push((index === 0 ? "# 项目根指令（高优先级）\n" : "# 项目 .licode 指令\n") + content);
  }
  if (home) {
    const userRoot = path.join(home, ".licode");
    const content = loadIncluded(path.join(userRoot, "LiCODE.md"), userRoot);
    if (content) sections.push("# 用户级指令（低于项目指令）\n" + content);
  }
  return sections.join("\n\n");
}

function loadIncluded(file: string, allowedRoot: string, visited = new Set<string>(), depth = 0): string {
  if (depth > INCLUDE_DEPTH_LIMIT) return "<!-- include depth limit reached -->";
  const resolved = realPathFor(file);
  if (!within(resolved, allowedRoot)) return "<!-- include outside allowed root blocked -->";
  if (visited.has(resolved)) return "<!-- cyclic include skipped -->";
  visited.add(resolved);
  let source: string;
  try {
    source = fs.readFileSync(resolved, "utf8");
  } catch {
    return "";
  }
  const base = path.dirname(resolved);
  return source.replace(/^\s*@include\s+(.+)\s*$/gm, (_match, includePath: string) => {
    const requested = includePath.trim().replace(/^['"]|['"]$/g, "");
    return loadIncluded(path.resolve(base, requested), allowedRoot, visited, depth + 1);
  }).trim();
}

function within(target: string, root: string): boolean {
  const realRoot = realPathFor(root);
  const relative = path.relative(realRoot, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
