// The hosted server tells the API who it is calling for (2026-11-10), so the
// API can give each keyless client of the hosted URL its own daily allowance.
// This test runs the real http.js against a stub API and reads the headers
// the stub receives. No network, no key.
//
//   node test/e2e-client-headers.mjs

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const API_PORT = 8197;
const MCP_PORT = 8198;
const seen = [];

const api = createServer((req, res) => {
  seen.push(req.headers);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ leagues: [], count: 0, season_window: 'stub', source_url: 'https://www.football-charts.com/leagues?ref=api' }));
});
api.listen(API_PORT);
await once(api, 'listening');

const server = spawn(process.execPath, [fileURLToPath(new URL('../src/http.js', import.meta.url))], {
  env: {
    ...process.env,
    PORT: String(MCP_PORT),
    FC_API_BASE: `http://localhost:${API_PORT}/api/v1`,
    FC_MCP_SERVICE_SECRET: 'test-secret',
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await once(server.stdout, 'data');

async function call(path, headers) {
  const client = new Client({ name: 'fc-e2e-headers', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(
    new URL(`http://localhost:${MCP_PORT}${path}`), { requestInit: { headers } }));
  seen.length = 0;
  const r = await client.callTool({ name: 'list_leagues', arguments: {} });
  await client.close();
  if (r.isError) throw new Error(`list_leagues failed: ${r.content[0].text.slice(0, 200)}`);
  return seen[seen.length - 1];
}

const expect = (what, got, want) => {
  if (got !== want) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  console.log(`ok  ${what} = ${JSON.stringify(got)}`);
};

try {
  // An assistant platform, keyless: secret, the caller's address, 'chatgpt'.
  let h = await call('/mcp', { 'User-Agent': 'openai-mcp/1.0.0', 'X-Forwarded-For': '203.0.113.77, 10.0.0.1' });
  expect('platform: secret', h['x-fc-mcp-secret'], 'test-secret');
  expect('platform: client address', h['x-fc-mcp-client-ip'], '203.0.113.77');
  expect('platform: client', h['x-fc-mcp-client'], 'chatgpt');

  // CF-Connecting-IP wins over X-Forwarded-For; an unknown client is 'mcp'.
  h = await call('/mcp', { 'User-Agent': 'python-httpx/0.27', 'CF-Connecting-IP': '198.51.100.9', 'X-Forwarded-For': '203.0.113.1' });
  expect('script: client address', h['x-fc-mcp-client-ip'], '198.51.100.9');
  expect('script: client', h['x-fc-mcp-client'], 'mcp');

  // A value that is not an address is not passed on as one.
  h = await call('/mcp', { 'User-Agent': 'curl/8', 'CF-Connecting-IP': 'not an address' });
  if (h['x-fc-mcp-client-ip'] === 'not an address') throw new Error('a non-address was forwarded');
  console.log(`ok  junk address not forwarded (sent ${JSON.stringify(h['x-fc-mcp-client-ip'])})`);

  // With a key there is no service secret and no client header: the key is the identity.
  h = await call('/fc_testkey123/mcp', { 'User-Agent': 'openai-mcp/1.0.0', 'X-Forwarded-For': '203.0.113.77' });
  expect('keyed: authorization', h.authorization, 'Bearer fc_testkey123');
  expect('keyed: secret', h['x-fc-mcp-secret'], undefined);
  expect('keyed: client address', h['x-fc-mcp-client-ip'], undefined);
  console.log('e2e-client-headers PASSED');
} finally {
  server.kill();
  api.close();
}
