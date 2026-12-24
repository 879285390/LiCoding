import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ChatMessage, LLMProvider, TokenUsage } from "../providers/types.js";
import { realPathFor } from "../tools/util/fsUtil.js";

export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_BYTES = 25 * 1024;
const MEMORY_CATEGORIES = ["用户偏好", "纠正反馈", "项目知识", "参考资料"] as const;

interface MemoryNote {
  scope: "user" | "project";
  category: (typeof MEMORY_CATEGORIES)[number];
  content: string;
}

export class MemoryStore {
  private updateQueue: Promise<void> = Promise.resolve();

  constructor(private userRoot: string, private projectRoot: string) {}

  loadIndex(): string {
    return [
      this.readIndex(path.join(this.projectRoot, "index.md"), this.projectRoot),
      this.readIndex(path.join(this.userRoot, "index.md"), this.userRoot),
    ].filter(Boolean).join("\n\n");
  }

  updateAsync(provider: LLMProvider, messages: ChatMessage[], onUsage?: (usage?: TokenUsage) => void): void {
    this.updateQueue = this.updateQueue.then(async () => {
      const response = await updateMemoryWithModel(provider, messages, this.loadIndex());
      onUsage?.(response.usage);
      this.persist(response.notes);
    }).catch(() => {});
  }

  private readIndex(file: string, root: string): string {
    if (root === this.projectRoot && !inside(root, path.dirname(root))) return "";
    if (!inside(file, root)) return "";
    try {
      const data = fs.readFileSync(file, "utf8");
      let limited = data.split("\n").slice(0, MEMORY_INDEX_MAX_LINES).join("\n");
      while (Buffer.byteLength(limited) > MEMORY_INDEX_MAX_BYTES) limited = limited.slice(0, -100);
      return limited;
    } catch {
      return "";
    }
  }

  private persist(notes: MemoryNote[]): void {
    for (const note of notes) {
      if (!MEMORY_CATEGORIES.includes(note.category) || !note.content.trim()) continue;
      const root = note.scope === "user" ? this.userRoot : this.projectRoot;
      if (root === this.projectRoot && !inside(root, path.dirname(root))) continue;
      const notesDir = path.join(root, "notes");
      fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
      const file = path.join(notesDir, Date.now() + "-" + randomUUID().slice(0, 8) + ".md");
      const body = ["---", "category: " + note.category, "created: " + new Date().toISOString(), "---", "", note.content.trim(), ""].join("\n");
      fs.writeFileSync(file, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
      this.rebuildIndex(root);
    }
  }

  private rebuildIndex(root: string): void {
    if (root === this.projectRoot && !inside(root, path.dirname(root))) return;
    const notesDir = path.join(root, "notes");
    const entries = fs.readdirSync(notesDir).filter((name) => name.endsWith(".md")).sort().reverse();
    const lines: string[] = ["# 自动记忆索引", ""];
    for (const name of entries) {
      if (lines.length >= MEMORY_INDEX_MAX_LINES) break;
      const notePath = path.join(notesDir, name);
      if (!inside(notePath, root)) continue;
      const body = fs.readFileSync(notePath, "utf8").replace(/^---[\s\S]*?---\s*/, "").trim();
      const firstLine = body.split("\n").find((line) => line.trim()) ?? "";
      lines.push("- [" + name + "](notes/" + name + "): " + firstLine);
    }
    let index = lines.join("\n");
    while (Buffer.byteLength(index) > MEMORY_INDEX_MAX_BYTES && lines.length > 2) {
      lines.pop();
      index = lines.join("\n");
    }
    fs.writeFileSync(path.join(root, "index.md"), index + "\n", { encoding: "utf8", mode: 0o600 });
  }
}

async function updateMemoryWithModel(provider: LLMProvider, messages: ChatMessage[], currentIndex: string): Promise<{ notes: MemoryNote[]; usage?: TokenUsage }> {
  const system = [
    "你负责更新 Agent 的长期记忆。没有提供工具，禁止调用工具。",
    "仅记录明确、稳定、以后有帮助的信息，不要记录密码、API Key、短期状态或敏感个人数据。",
    "对话中没有值得保存的新信息时返回空数组。根据现有对话判断重复或修正已有说法，避免重复记录。",
    "输出严格 JSON：{\"notes\":[{\"scope\":\"user|project\",\"category\":\"用户偏好|纠正反馈|项目知识|参考资料\",\"content\":\"简洁事实\"}]}",
  ].join("\n");
  let text = "";
  let usage: TokenUsage | undefined;
  const input = currentIndex
    ? [{ role: "user" as const, content: "现有记忆索引，用于判断重复和修正：\n" + currentIndex }, ...messages]
    : messages;
  for await (const event of provider.stream({ system, messages: input, tools: [] })) {
    if (event.type === "text") text += event.text;
    else if (event.type === "done") {
      text = event.message.content || text;
      usage = event.usage;
    } else if (event.type === "error") throw event.error;
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  const parsed = JSON.parse(text.slice(start, end + 1)) as { notes?: MemoryNote[] };
  const notes = Array.isArray(parsed.notes) ? parsed.notes.filter((note) =>
    note && (note.scope === "user" || note.scope === "project") &&
    MEMORY_CATEGORIES.includes(note.category) && typeof note.content === "string",
  ) : [];
  return { notes, usage };
}

function inside(target: string, root: string): boolean {
  const relative = path.relative(realPathFor(root), realPathFor(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
