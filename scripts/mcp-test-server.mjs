import readline from "node:readline";

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") {
    result = {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1.0.0" },
    };
  } else if (request.method === "tools/list") {
    result = { tools: [{ name: "ping", description: "Return the configured token", inputSchema: { type: "object", properties: {}, required: [] } }] };
  } else if (request.method === "tools/call") {
    result = { content: [{ type: "text", text: `pong:${process.env.MCP_TEST_TOKEN ?? "missing"}` }] };
  } else {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
});
