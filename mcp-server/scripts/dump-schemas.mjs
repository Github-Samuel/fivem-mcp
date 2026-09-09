// Print each tool's parameter names, types, enums and required flags - compact.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

// Resolved from this file, not hardcoded, so a clone works wherever it lands.
const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const only = process.argv.slice(2);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [ENTRY],
  stderr: 'inherit',
  // FIVEM_* overrides from the shell reach the server, as they do from .mcp.json.
  env: process.env,
});
const client = new Client({ name: 'schemas', version: '1.0.0' }, { capabilities: {} });
await client.connect(transport);

const { tools } = await client.listTools();

for (const t of tools) {
  if (only.length && !only.includes(t.name)) continue;
  const props = t.inputSchema?.properties ?? {};
  const req = new Set(t.inputSchema?.required ?? []);
  const parts = Object.entries(props).map(([k, v]) => {
    const type = v.enum ? v.enum.join('|') : (v.type ?? '?');
    const item = v.type === 'array' && v.items ? `<${v.items.enum ? v.items.enum.join('|') : (v.items.type ?? '?')}>` : '';
    return `${req.has(k) ? '*' : ''}${k}:${type}${item}`;
  });
  console.log(`${t.name}(${parts.join(', ')})`);
}

await client.close();
process.exit(0);
