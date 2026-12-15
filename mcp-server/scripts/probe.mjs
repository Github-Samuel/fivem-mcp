// Boot the MCP server over stdio, list tools, and optionally call one.
// Usage: node tools.mjs [toolName] ['<json args>']
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import path from 'node:path';
import { fileURLToPath } from 'node:url';

// the checkout this script sits in, not a fixed install path
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const transport = new StdioClientTransport({
  command: 'node',
  args: [path.join(ROOT, 'src', 'index.js')],
  stderr: 'inherit',
  // FIVEM_* overrides from the shell reach the server, as they do from .mcp.json.
  env: process.env,
});

const client = new Client({ name: 'probe', version: '1.0.0' }, { capabilities: {} });

await client.connect(transport);

const { tools } = await client.listTools();

const [, , toolName, raw] = process.argv;

if (!toolName) {
  console.log(`${tools.length} tools registered:\n`);
  console.log(tools.map((tool) => `  ${tool.name}`).join('\n'));
} else {
  const result = await client.callTool({ name: toolName, arguments: raw ? JSON.parse(raw) : {} });

  for (const part of result.content) {
    if (part.type === 'text') console.log(part.text.slice(0, 5000));
    else console.log(`[${part.type}] ${part.mimeType ?? ''} ${part.data ? `${part.data.length} b64 chars` : ''}`);
  }

  if (result.isError) console.log('\n(isError)');
}

await client.close();
process.exit(0);
