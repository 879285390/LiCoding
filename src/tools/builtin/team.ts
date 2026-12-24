import { z } from "zod";
import { defineTool } from "../defineTool.js";
import { TeamManager } from "../../core/teamManager.js";

export function createTeamLeadTool(teams: TeamManager) {
  return defineTool({
    name: "TeamLead",
    description: "管理持久化小组、成员名册、共享任务和成员邮箱。仅 Lead 可见。",
    inputSchema: z.object({
      action: z.enum(["create_team", "list_teams", "add_member", "list_members", "create_task", "list_tasks", "update_task", "send_message", "read_mailbox"]),
      team: z.string().optional(),
      name: z.string().optional(),
      role: z.string().optional(),
      cwd: z.string().optional(),
      backend: z.enum(["in_process", "terminal"]).optional(),
      approval_required: z.boolean().default(false),
      title: z.string().optional(),
      description: z.string().optional(),
      assignee: z.string().optional(),
      dependencies: z.array(z.string()).default([]),
      task_id: z.string().optional(),
      status: z.enum(["todo", "in_progress", "blocked", "done"]).optional(),
      recipient: z.string().optional(),
      body: z.string().optional(),
      protocol: z.enum(["message", "plan", "approval_request", "approval", "rejection", "task_update"]).default("message"),
    }),
    readOnly: false, destructive: false, concurrencySafe: false, category: "team",
    executeFn: async (_context, input) => {
      if (input.action === "list_teams") return { content: JSON.stringify(teams.listTeams(), null, 2) };
      if (input.action === "create_team") {
        if (!input.name) throw new Error("create_team 需要 name");
        return { content: JSON.stringify(teams.create(input.name), null, 2) };
      }
      if (!input.team) throw new Error(`${input.action} 需要 team`);
      if (input.action === "add_member") {
        if (!input.name || !input.role || !input.cwd) throw new Error("add_member 需要 name、role、cwd");
        return { content: JSON.stringify(teams.addMember(input.team, {
          name: input.name, role: input.role, cwd: input.cwd,
          backend: input.backend ?? "in_process", approvalRequired: input.approval_required, status: "idle",
        }), null, 2) };
      }
      if (input.action === "list_members") return { content: JSON.stringify(teams.getTeam(input.team).members, null, 2) };
      if (input.action === "create_task") {
        if (!input.title) throw new Error("create_task 需要 title");
        return { content: JSON.stringify(teams.createTask(input.team, {
          title: input.title, description: input.description ?? "", assignee: input.assignee, dependencies: input.dependencies,
        }), null, 2) };
      }
      if (input.action === "list_tasks") return { content: JSON.stringify(teams.tasks(input.team), null, 2) };
      if (input.action === "update_task") {
        if (!input.task_id) throw new Error("update_task 需要 task_id");
        return { content: JSON.stringify(teams.updateTask(input.team, input.task_id, {
          ...(input.title ? { title: input.title } : {}),
          ...(input.description ? { description: input.description } : {}),
          ...(input.assignee ? { assignee: input.assignee } : {}),
          ...(input.dependencies.length ? { dependencies: input.dependencies } : {}),
          ...(input.status ? { status: input.status } : {}),
        }), null, 2) };
      }
      if (input.action === "send_message") {
        if (!input.recipient || !input.body) throw new Error("send_message 需要 recipient 和 body");
        return { content: JSON.stringify(teams.send(input.team, { from: "lead", to: input.recipient, body: input.body, protocol: input.protocol }), null, 2) };
      }
      return { content: JSON.stringify(teams.mailbox(input.team, "lead"), null, 2) };
    },
  });
}

export function createMemberTeamTools(teams: TeamManager, team: string, member: string) {
  return [
    defineTool({
      name: "TeamTasks",
      description: "读取和更新当前小组共享任务列表。",
      inputSchema: z.object({ action: z.enum(["list", "create", "update"]), task_id: z.string().optional(), title: z.string().optional(), description: z.string().optional(), assignee: z.string().optional(), dependencies: z.array(z.string()).default([]), status: z.enum(["todo", "in_progress", "blocked", "done"]).optional() }),
      readOnly: false, destructive: false, concurrencySafe: false, category: "team",
      executeFn: async (_ctx, input) => {
        if (input.action === "list") return { content: JSON.stringify(teams.tasks(team), null, 2) };
        if (input.action === "create") {
          if (!input.title) throw new Error("create 需要 title");
          return { content: JSON.stringify(teams.createTask(team, { title: input.title, description: input.description ?? "", assignee: input.assignee, dependencies: input.dependencies }), null, 2) };
        }
        if (!input.task_id) throw new Error("update 需要 task_id");
        return { content: JSON.stringify(teams.updateTask(team, input.task_id, { ...(input.status ? { status: input.status } : {}), ...(input.description ? { description: input.description } : {}) }), null, 2) };
      },
    }),
    defineTool({
      name: "TeamMailbox",
      description: "向小组成员点对点或广播发送消息，或读取自己的邮箱。",
      inputSchema: z.object({ action: z.enum(["send", "read"]), recipient: z.string().optional(), body: z.string().optional(), protocol: z.enum(["message", "plan", "approval_request", "approval", "rejection", "task_update"]).default("message") }),
      readOnly: false, destructive: false, concurrencySafe: false, category: "team",
      executeFn: async (_ctx, input) => input.action === "read"
        ? { content: JSON.stringify(teams.mailbox(team, member), null, 2) }
        : input.recipient && input.body
          ? { content: JSON.stringify(teams.send(team, { from: member, to: input.recipient, body: input.body, protocol: input.protocol }), null, 2) }
          : { content: "send 需要 recipient 和 body。", isError: true },
    }),
  ];
}
