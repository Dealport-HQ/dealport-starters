#!/usr/bin/env node
/**
 * Live $0.00 smoke verification against https://app.dealport.com:
 * 1. Verifies GET /api/v1/health returns HTTP 200 ready.
 * 2. Verifies POST /api/mcp Streamable HTTP JSON-RPC (`initialize` + `tools/list`) exposes all 47 V4 tools,
 *    including `preview_market_records`, `search_market_records`, `lookup_property`, `resolve_llc_owner`,
 *    `find_connection`, `scan_followers`, `create_project`, and `add_to_project`.
 * 3. Executes Python keyless `--demo` / `--preview` (`pe_buybox_agent.py` + `05_llc_parcel_unmasker.py`)
 *    against live `/api/mcp` ($0.00).
 * 4. Executes Node Starter 1 (`runPeBuyboxAgent`) and Starter 5 (`runLlcParcelFilingsUnmasker`) in $0.00 preview mode.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_BASE_URL, Dealport, MCP_SERVER_URL } from 'dealport';
import { runLlcParcelFilingsUnmasker } from '../starters/05-llc-parcel-and-filings-unmasker/index.mjs';
import { runFounderSuccessionSiteScreener } from '../starters/06-founder-succession-and-site-screener/index.mjs';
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
        clientInfo: { name: 'dealport-starters-smoke', version: '0.3.0' },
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

  assert.ok(liveToolNames.size >= 47, `Expected >=47 live MCP tools on /api/mcp, got ${liveToolNames.size}`);

  const requiredLiveTools = [
    'preview_companies',
    'search_companies',
    'preview_market_records',
    'search_market_records',
    'get_record',
    'fetch_company_pages',
    'annotate_companies',
    'list_blocklist',
    'find_owner',
    'resolve_llc_owner',
    'lookup_property',
    'find_connection',
    'scan_followers',
    'search_buildings',
    'research_building_owners',
    'match_company_list',
    'create_project',
    'add_to_project',
    'watch_companies',
    'what_changed',
    'create_watch_webhook',
  ];
  for (const toolName of requiredLiveTools) {
    assert.equal(liveToolNames.has(toolName), true, `Missing expected V4 tool "${toolName}" on live /api/mcp`);
  }

  // 3. Keyless Python `--demo` & Starter 05 `--preview` live $0.00 MCP execution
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

  const { stdout: pyStarter05Out } = await execFileAsync('python3', [
    join(REPO_ROOT, 'python/05_llc_parcel_unmasker.py'),
    '--preview',
    '--state',
    'OH',
    '--json',
  ]);
  const pyStarter05 = JSON.parse(pyStarter05Out);
  assert.equal(pyStarter05.status, 'preview_only');
  assert.ok(
    pyStarter05.signal_discovery.market_records_matching > 0,
    `Expected >0 live OH market records, got ${pyStarter05.signal_discovery.market_records_matching}`
  );
  assert.equal(pyStarter05.spent_usd, 0);

  // 4. Node Starter 5 `--preview`, Starter 6 `--demo`, & Starter 1 `--preview-only` live $0.00 execution
  const nodeStarter05 = await runLlcParcelFilingsUnmasker({
    preview: true,
    state: 'OH',
    baseUrl: DEFAULT_BASE_URL,
  });
  assert.equal(nodeStarter05.status, 'preview_only');
  assert.ok(nodeStarter05.signal_discovery.market_records_matching > 0);
  assert.equal(nodeStarter05.spent_usd, 0);

  const nodeStarter06 = await runFounderSuccessionSiteScreener({
    demo: true,
    state: 'OH',
    query: 'precision machining',
    foundedBefore: 2006,
    excludeFranchises: true,
    baseUrl: DEFAULT_BASE_URL,
  });
  assert.equal(nodeStarter06.status, 'preview_only');
  assert.ok(nodeStarter06.stage1_succession_sizing.companies_matching > 0);
  assert.ok(nodeStarter06.stage2_open_web_signals.hiring_signals_matching > 0);
  assert.ok(nodeStarter06.stage2_open_web_signals.news_signals_matching > 0);
  assert.equal(nodeStarter06.spent_usd, 0);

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
    starter_05_oh_market_records_matching: nodeStarter05.signal_discovery.market_records_matching,
    starter_05_by_record_type: nodeStarter05.signal_discovery.by_record_type,
    starter_06_oh_succession_matching: nodeStarter06.stage1_succession_sizing.companies_matching,
    starter_06_hiring_signals: nodeStarter06.stage2_open_web_signals.hiring_signals_matching,
    starter_06_news_signals: nodeStarter06.stage2_open_web_signals.news_signals_matching,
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
