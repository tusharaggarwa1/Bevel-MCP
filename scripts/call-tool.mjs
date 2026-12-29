/**
 * Calls one read tool through the built MCP server and prints its JSON. The output is your health data.
 *
 *   node scripts/call-tool.mjs bevel_get_workout_history '{"from":"2026-11-01","limit":5}'
 */
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [name, args = "{}"] = process.argv.slice(2);
if (!name) {
  console.error("Usage: node scripts/call-tool.mjs TOOL [JSON arguments]");
  process.exit(2);
}
const client = new Client({ name: "call-tool", version: "1.0.0" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url)), "serve", "--read-only"],
    env: { ...process.env, BEVEL_LOG_LEVEL: process.env.BEVEL_LOG_LEVEL ?? "error" },
  }));
  const result = await client.callTool({ name, arguments: JSON.parse(args) });
  const text = result.content.map((part) => part.text ?? "").join("\n");
  if (result.isError) {
    console.error(text);
    process.exitCode = 1;
  } else {
    console.log(text);
  }
} finally {
  await client.close();
}
