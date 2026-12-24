import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type TeamTaskStatus = "todo" | "in_progress" | "blocked" | "done";
export interface TeamMember {
  name: string;
  role: string;
  cwd: string;
  backend: "in_process" | "terminal";
  approvalRequired: boolean;
  status: "idle" | "running" | "stopped";
}
export interface TeamTask {
  id: string;
  title: string;
  description: string;
  assignee?: string;
  dependencies: string[];
  status: TeamTaskStatus;
  updatedAt: string;
}
export interface TeamMessage {
  id: string;
  from: string;
  to: string;
  body: string;
  timestamp: string;
  read: boolean;
  summary: string;
  protocol?: "message" | "plan" | "approval_request" | "approval" | "rejection" | "task_update";
}
interface TeamData { name: string; lead: string; members: TeamMember[]; createdAt: string; }

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const LOCK_STALE_MS = 30_000;

export class TeamManager {
  constructor(private readonly root: string) {}

  create(name: string, lead = "lead"): TeamData {
    validateName(name);
    const directory = this.directory(name);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "team.json");
    return this.withLock(file, () => {
      if (fs.existsSync(file)) return this.readJson<TeamData>(file);
      const data: TeamData = { name, lead, members: [], createdAt: new Date().toISOString() };
      this.writeJson(file, data);
      fs.mkdirSync(path.join(directory, "mailboxes"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(directory, "members"), { recursive: true, mode: 0o700 });
      this.writeJson(path.join(directory, "tasks.json"), []);
      return data;
    });
  }

  listTeams(): TeamData[] {
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      .flatMap((entry) => { try { return [this.getTeam(entry.name)]; } catch { return []; } });
  }

  getTeam(name: string): TeamData {
    validateName(name);
    return this.readJson<TeamData>(path.join(this.directory(name), "team.json"));
  }

  addMember(teamName: string, member: TeamMember): TeamData {
    validateName(member.name);
    if (member.backend === "terminal") {
      throw new Error(`${hasCommand("tmux") ? "检测到 tmux，但终端窗格成员后端尚未接入" : "当前未检测到 tmux"}；不会自动降级到同进程后端。`);
    }
    const file = path.join(this.directory(teamName), "team.json");
    return this.withLock(file, () => {
      const team = this.readJson<TeamData>(file);
      const index = team.members.findIndex((item) => item.name === member.name);
      if (index >= 0) team.members[index] = member;
      else team.members.push(member);
      this.writeJson(file, team);
      return team;
    });
  }

  tasks(teamName: string): TeamTask[] {
    return this.readJson<TeamTask[]>(path.join(this.directory(teamName), "tasks.json"));
  }

  createTask(teamName: string, input: Omit<TeamTask, "id" | "updatedAt" | "status">): TeamTask {
    const file = path.join(this.directory(teamName), "tasks.json");
    return this.withLock(file, () => {
      const tasks = this.readJson<TeamTask[]>(file);
      for (const dependency of input.dependencies) if (!tasks.some((task) => task.id === dependency)) throw new Error(`依赖任务不存在：${dependency}`);
      const task: TeamTask = { ...input, id: randomUUID().slice(0, 8), status: "todo", updatedAt: new Date().toISOString() };
      tasks.push(task);
      this.writeJson(file, tasks);
      return task;
    });
  }

  updateTask(teamName: string, id: string, patch: Partial<Pick<TeamTask, "title" | "description" | "assignee" | "dependencies" | "status">>): TeamTask {
    const file = path.join(this.directory(teamName), "tasks.json");
    return this.withLock(file, () => {
      const tasks = this.readJson<TeamTask[]>(file);
      const task = tasks.find((item) => item.id === id);
      if (!task) throw new Error(`任务不存在：${id}`);
      if (patch.dependencies) {
        for (const dependency of patch.dependencies) {
          if (dependency === id || !tasks.some((item) => item.id === dependency)) throw new Error(`依赖无效：${dependency}`);
        }
      }
      Object.assign(task, patch, { updatedAt: new Date().toISOString() });
      this.writeJson(file, tasks);
      return task;
    });
  }

  send(teamName: string, message: Omit<TeamMessage, "id" | "timestamp" | "read" | "summary"> & { summary?: string }): TeamMessage {
    const team = this.getTeam(teamName);
    if (message.to !== "all" && message.to !== team.lead && !team.members.some((member) => member.name === message.to)) throw new Error(`收件人不存在：${message.to}`);
    const recipients = message.to === "all" ? [team.lead, ...team.members.map((member) => member.name)] : [message.to];
    const sent: TeamMessage[] = [];
    for (const recipient of recipients) {
      const item: TeamMessage = {
        id: randomUUID(), from: message.from, to: recipient, body: message.body,
        timestamp: new Date().toISOString(), read: false,
        summary: message.summary ?? message.body.trim().replace(/\s+/g, " ").slice(0, 120),
        ...(message.protocol ? { protocol: message.protocol } : {}),
      };
      const file = this.mailboxPath(teamName, recipient);
      this.withLock(file, () => fs.appendFileSync(file, JSON.stringify(item) + "\n", { mode: 0o600 }));
      sent.push(item);
    }
    return sent[0]!;
  }

  mailbox(teamName: string, memberName: string, markRead = true): TeamMessage[] {
    validateName(memberName);
    const file = this.mailboxPath(teamName, memberName);
    return this.withLock(file, () => {
      let messages: TeamMessage[] = [];
      try {
        messages = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap((line) => {
          try { return [JSON.parse(line) as TeamMessage]; } catch { return []; }
        });
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (markRead && messages.some((message) => !message.read)) {
        messages = messages.map((message) => ({ ...message, read: true }));
        fs.writeFileSync(file, messages.map((message) => JSON.stringify(message)).join("\n") + (messages.length ? "\n" : ""), { mode: 0o600 });
      }
      return messages;
    });
  }

  private directory(name: string): string { validateName(name); return path.join(this.root, name); }
  private mailboxPath(team: string, member: string): string { return path.join(this.directory(team), "mailboxes", `${member}.jsonl`); }
  private readJson<T>(file: string): T {
    try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (file.endsWith("tasks.json")) return [] as T;
        throw new Error(`小组文件不存在：${file}`);
      }
      throw error;
    }
  }
  private writeJson(file: string, data: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  }
  private withLock<T>(file: string, action: () => T): T {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lock = `${file}.lock`;
    const deadline = Date.now() + 2_000;
    while (true) {
      let fd: number;
      try {
        fd = fs.openSync(lock, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true }); } catch { /* lock removed concurrently */ }
        if (Date.now() >= deadline) throw new Error(`等待邮箱/任务锁超时：${lock}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      try { return action(); } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
    }
  }
}

function validateName(name: string): void { if (!NAME.test(name)) throw new Error("名称仅允许 1–48 位字母、数字、下划线和连字符，且以字母或数字开头。"); }
function hasCommand(command: string): boolean {
  const paths = (process.env.PATH ?? "").split(path.delimiter);
  return paths.some((directory) => fs.existsSync(path.join(directory, command)));
}
