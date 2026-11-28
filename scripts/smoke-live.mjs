#!/usr/bin/env node
/**
 * Live $0.00 smoke verification against https://app.dealport.com:
 * 1. Verifies GET /api/v1/health returns HTTP 200 ready.
 * 2. Verifies POST /api/mcp Streamable HTTP JSON-RPC (`initialize` + `tools/list`) exposes the V4 tool catalog,
 *    including watch/webhook tools (`what_changed`, `watch_companies`, `create_watch_webhook`).
 * 3. Executes Python keyless `--demo` (`python/pe_buybox_agent.py --demo`) against live `/api/mcp` ($0.00).
 * 4. Executes Node Starter 1 (`runPeBuyboxAgent`) with `--preview-only` ($0.00).
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_BASE_URL, Dealport, MCP_SERVER_URL } from 'dealport';
import { runPeBuyboxAgent } from '../starters/pe-buybox-agent/index.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function runLiveZeroDollarSmoke() {
  const client = new Dealport({ baseUrl: DEFAULT_BASE_URL });

  // 1. Live /api/v1/health check ($0.00)
  const health = await client.health();
  assert.equal(health.status, 'ready', `Expected live health status "ready", got ${JSON.stringify(health)}`);

  // 2. Live /api/mcp JSON-RPC initialize + tools/list check ($0.00)
  const initRes = await fetch(MCP_SERVER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'dealport-starters-smoke', version: '0.2.0' },
      },
    }),
  });
  assert.equal(initRes.status, 200, 'Expected HTTP 200 from live MCP initialize');
  const initJson = await initRes.json();
  assert.equal(initJson?.result?.serverInfo?.name, 'Dealport');

  const toolsRes = await fetch(MCP_SERVER_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  assert.equal(toolsRes.status, 200, 'Expected HTTP 200 from live MCP tools/list');
  const toolsJson = await toolsRes.json();
  const liveToolNames = new Set((toolsJson?.result?.tools || []).map((t) => t.name));

  const requiredLiveTools = [
    'preview_companies',
    'search_companies',
    'get_record',
    'fetch_company_pages',
    'annotate_companies',
    'list_blocklist',
    'find_owner',
    'search_buildings',
    'research_building_owners',
    'lookup_property',
    'resolve_llc_owner',
    'match_company_list',
    'watch_companies',
    'what_changed',
    'create_watch_webhook',
  ];
  for (const toolName of requiredLiveTools) {
    assert.equal(liveToolNames.has(toolName), true, `Missing expected V4 tool "${toolName}" on live /api/mcp`);
  }

  // 3. Keyless Python `--demo` live $0.00 MCP `preview_companies` execution
  const { stdout: pyOut } = await execFileAsync('python3', [
    join(REPO_ROOT, 'python/pe_buybox_agent.py'),
    '--demo',
    '--state',
    'OH',
    '--naics',
    '238220',
    '--json',
  ]);
  const pyDemo = JSON.parse(pyOut);
  assert.equal(pyDemo.status, 'demo_keyless_mcp_preview');
  assert.ok(pyDemo.matching_count > 100, `Expected >100 live OH HVAC companies, got ${pyDemo.matching_count}`);
  assert.equal(pyDemo.spent_usd, 0);

  // 4. Node Starter 1 `--preview-only` live $0.00 execution
  const previewOutcome = await runPeBuyboxAgent({
    previewOnly: true,
    state: 'OH',
    naics: ['238220'],
    baseUrl: DEFAULT_BASE_URL,
  });

  assert.ok(
    previewOutcome.status === 'preview_only' || previewOutcome.status === 'auth_required_for_workspace_preview',
    `Unexpected preview status: ${previewOutcome.status}`
  );
  assert.equal(previewOutcome.spent_usd ?? previewOutcome.cost_usd ?? 0, 0);

  return {
    ok: true,
    base_url: DEFAULT_BASE_URL,
    health_status: health.status,
    mcp_tools_verified: requiredLiveTools.length,
    total_mcp_tools: liveToolNames.size,
    python_keyless_demo_matching_count: pyDemo.matching_count,
    preview_status: previewOutcome.status,
    cost_usd: 0,
  };
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runLiveZeroDollarSmoke()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error(`Live smoke check failed: ${err.message}`);
      process.exit(1);
    });
}
