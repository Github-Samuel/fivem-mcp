/**
 * Boots the MCP server over stdio exactly the way Claude Code will, lists its
 * tools, and calls the ones given on the command line.
 *
 * Run: node scripts/smoke.js [toolName[:jsonArgs] ...]
 */
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));

const transport = new StdioClientTransport({ command: process.execPath, args: [entry] });
const client = new Client({ name: 'smoke', version: '1.0.0' });

await client.connect(transport);

const { tools } = await client.listTools();

console.log(`tools (${tools.length}):`);
for (const tool of tools) console.log(`  ${tool.name.padEnd(18)} ${tool.title ?? ''}`);

for (const spec of process.argv.slice(2)) {
  const separator = spec.indexOf(':');
  const name = separator === -1 ? spec : spec.slice(0, separator);
  const args = separator === -1 ? {} : JSON.parse(spec.slice(separator + 1));

  console.log(`\n=== ${name} ${JSON.stringify(args)} ===`);

  const result = await client.callTool({ name, arguments: args });

  for (const part of result.content) {
    if (part.type === 'text') console.log(part.text);
    else console.log(`[${part.type}] ${part.mimeType ?? ''} ${part.data?.length ?? 0} base64 chars`);
  }

  if (result.isError) console.log('(reported as error)');
}

await client.close();
