import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOptionalConfigFile } from "../src/config/file.js";
import { McpManager } from "../src/mcp/McpManager.js";
import { ToolRegistry } from "../src/tools/registry.js";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "licoding-mcp-"));
const fixture = fileURLToPath(new URL("./mcp-test-server.mjs", import.meta.url));
const userConfigFile = path.join(temp, "user-config.json");
const projectConfigFile = path.join(temp, "project-config.json");
fs.writeFileSync(userConfigFile, JSON.stringify({ mcpServers: { retained: { type: "stdio" }, replaced: { source: "user" } } }));
fs.writeFileSync(projectConfigFile, JSON.stringify({ mcpServers: { replaced: { source: "project" }, added: { type: "http" } } }));
const merged = {
  ...(loadOptionalConfigFile(userConfigFile)?.mcpServers ?? {}),
  ...(loadOptionalConfigFile(projectConfigFile)?.mcpServers ?? {}),
};
assert.deepEqual(merged, {
  retained: { type: "stdio" },
  replaced: { source: "project" },
  added: { type: "http" },
});
const server = http.createServer(async (request, response) => {
  if (request.method !== "POST") {
    response.writeHead(405).end();
    return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  const message = JSON.parse(body) as { id?: string | number; method: string; params?: { protocolVersion?: string } };
  if (message.id === undefined) {
    response.writeHead(202).end();
    return;
  }
  let result: unknown;
  if (message.method === "initialize") {
    result = { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "http-fixture", version: "1" } };
  } else if (message.method === "tools/list") {
    result = { tools: [{ name: "ping", description: "Return the auth header", inputSchema: { type: "object", properties: {}, required: [] } }] };
  } else if (message.method === "tools/call") {
    result = { content: [{ type: "text", text: `http:${request.headers.authorization ?? "missing"}` }] };
  } else {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }));
    return;
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address !== "string");
process.env.MCP_TEST_TOKEN = "stdio-token";
const manager = new McpManager({
  local: { type: "stdio", command: process.execPath, args: [fixture], env: { MCP_TEST_TOKEN: "${MCP_TEST_TOKEN}" } },
  remote: { type: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}" } },
  unavailable: { type: "stdio", command: path.join(temp, "missing-server") },
}, temp);

try {
  const registry = new ToolRegistry();
  const connected = await manager.connectAndRegister(registry);
  assert.equal(connected.toolCount, 2);
  assert.equal(registry.names().join(","), "MCP_local_ping,MCP_remote_ping");
  assert.equal(connected.errors.length, 1);
  assert.match(connected.errors[0]!, /^unavailable:/);
  const stdio = await registry.get("MCP_local_ping")!.execute({ cwd: temp, signal: new AbortController().signal }, {});
  const httpResult = await registry.get("MCP_remote_ping")!.execute({ cwd: temp, signal: new AbortController().signal }, {});
  assert.equal(stdio.content, "pong:stdio-token");
  assert.equal(httpResult.content, "http:Bearer stdio-token");
  console.log("✅ stdio/HTTP 初始化、工具发现与调用；单 Server 故障隔离；环境变量展开");
} finally {
  await manager.closeAll();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  fs.rmSync(temp, { recursive: true, force: true });
}
