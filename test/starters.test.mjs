import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parseCsvRecords } from '../shared/csv.mjs';
import {
  buildAgentTooling,
  loadPlaybook,
  runPeBuyboxAgent,
} from '../starters/pe-buybox-agent/index.mjs';
import { runCreLoanMaturityRadar } from '../starters/cre-loan-maturity-radar/index.mjs';
import { MATCH_BATCH_SIZE, runCrmCsvEnricher } from '../starters/crm-csv-enricher/index.mjs';
import {
  buildWatchSlackBlocks,
  createFetchHandler,
  createLambdaHandler,
  createWatchWebhookProcessor,
  createWatchWebhookServer,
  pollWhatChangedAndRoute,
  signDealportWebhookPayload,
  verifyDealportSignature,
} from '../starters/04-watch-webhook-slack-hubspot/index.mjs';
import {
  DEFAULT_SAMPLE_PARCELS_CSV,
  runLlcParcelFilingsUnmasker,
} from '../starters/05-llc-parcel-and-filings-unmasker/index.mjs';
import {
  DEFAULT_SAMPLE_SITES_CSV,
  isRoleMailbox,
  resolveSuccessionQueryFilters,
  runFounderSuccessionSiteScreener,
  summarizeSiteIntelligence,
} from '../starters/06-founder-succession-and-site-screener/index.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const UUID_BUCKEYE = '11111111-2222-3333-4444-555555555555';
const UUID_RIVERFRONT = '22222222-3333-4444-5555-666666666666';
const UUID_BLOCKED = '33333333-4444-5555-6666-777777777777';
const UUID_GREATLAKES = '44444444-5555-6666-7777-888888888888';
const UUID_PROJECT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('Dealport V4 Origination Starter Kits E2E Suite', () => {
  let server;
  let baseUrl;
  let tempDir;
  let recordedRequests = [];
  let slackPayloads = [];
  let hubspotNotes = [];
  let openaiTurn = 0;
  let anthropicTurn = 0;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'dealport-starters-test-'));

    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody = null;
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };

      // Mock Slack incoming webhook receiver
      if (url.pathname === '/__slack_webhook' && req.method === 'POST') {
        slackPayloads.push(parsedBody);
        return send(200, { ok: true });
      }

      // Mock HubSpot CRM v3 Companies Search & Notes endpoints
      if (url.pathname === '/crm/v3/objects/companies/search' && req.method === 'POST') {
        const filterVal = parsedBody?.filterGroups?.[0]?.filters?.[0]?.value || '';
        if (filterVal === 'buckeyeclimate.example.com' || filterVal === 'Buckeye Climate Control LLC') {
          return send(200, {
            total: 1,
            results: [{ id: 'hs_comp_1001', properties: { name: 'Buckeye Climate Control LLC', domain: 'buckeyeclimate.example.com' } }],
          });
        }
        return send(200, { total: 0, results: [] });
      }

      if (url.pathname === '/crm/v3/objects/notes' && req.method === 'POST') {
        hubspotNotes.push(parsedBody);
        return send(201, { id: `hs_note_${9000 + hubspotNotes.length}`, properties: parsedBody?.properties || {} });
      }

      // Mock OpenAI Chat Completions endpoint for autonomous `dealport/tools` loop
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        openaiTurn += 1;
        if (openaiTurn === 1) {
          return send(200, {
            id: 'chatcmpl_1',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_search',
                      type: 'function',
                      function: {
                        name: 'search_companies',
                        arguments: JSON.stringify({ state: 'OH', naics: ['238220'], independent: true, limit: 3 }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (openaiTurn === 2) {
          return send(200, {
            id: 'chatcmpl_2',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_rec_blocked',
                      type: 'function',
                      function: {
                        name: 'get_record',
                        arguments: JSON.stringify({ record_id: UUID_BLOCKED }),
                      },
                    },
                    {
                      id: 'call_rec_good',
                      type: 'function',
                      function: {
                        name: 'get_record',
                        arguments: JSON.stringify({ record_id: UUID_BUCKEYE }),
                      },
                    },
                    {
                      id: 'call_pages_good',
                      type: 'function',
                      function: {
                        name: 'fetch_company_pages',
                        arguments: JSON.stringify({ company_ids: [UUID_BUCKEYE], paths: ['/', '/about'] }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (openaiTurn === 3) {
          const hasOwnerTool = (parsedBody?.tools || []).some((t) => t.function?.name === 'find_owner');
          const toolCalls = [
            {
              id: 'call_annotate',
              type: 'function',
              function: {
                name: 'annotate_companies',
                arguments: JSON.stringify({
                  company_id: UUID_BUCKEYE,
                  project_name: 'Ohio HVAC LLM Run',
                  score: 94,
                  verdict: 'priority',
                  rationale: 'Commercial HVAC contractor with $6.2M [basis: filed]. Sources: https://businesssearch.ohiosos.gov/example',
                }),
              },
            },
          ];
          if (hasOwnerTool) {
            toolCalls.push({
              id: 'call_owner',
              type: 'function',
              function: {
                name: 'find_owner',
                arguments: JSON.stringify({ company_id: UUID_BUCKEYE }),
              },
            });
          }
          return send(200, {
            id: 'chatcmpl_3',
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: toolCalls } }],
          });
        }
        return send(200, {
          id: 'chatcmpl_4',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  summary: 'Evaluated Ohio HVAC buy-box with primary filing citations.',
                  candidates: [
                    {
                      company_id: UUID_BUCKEYE,
                      name: 'Buckeye Climate Control LLC',
                      score: 94,
                      verdict: 'priority',
                      rationale: 'Commercial HVAC contractor with $6.2M [basis: filed].',
                      citations: ['https://businesssearch.ohiosos.gov/example'],
                      owner: { name: 'Martin Kowalski', email: 'mkowalski@buckeyeclimate.example.com' },
                    },
                  ],
                }),
              },
            },
          ],
        });
      }

      // Mock Anthropic Messages endpoint for autonomous `dealport/tools` loop
      if (url.pathname === '/v1/messages' && req.method === 'POST') {
        anthropicTurn += 1;
        if (anthropicTurn === 1) {
          return send(200, {
            id: 'msg_1',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'search_companies',
                input: { state: 'TX', naics: ['561720'], independent: true, limit: 2 },
              },
            ],
          });
        }
        if (anthropicTurn === 2) {
          return send(200, {
            id: 'msg_2',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_2',
                name: 'annotate_companies',
                input: {
                  company_id: UUID_BUCKEYE,
                  project_name: 'Texas B2B Anthropic Run',
                  score: 88,
                  verdict: 'priority',
                  rationale: 'Recurring commercial facility maintenance [basis: filed].',
                },
              },
            ],
          });
        }
        return send(200, {
          id: 'msg_3',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                summary: 'Completed Anthropic tool loop.',
                candidates: [
                  {
                    company_id: UUID_BUCKEYE,
                    name: 'Buckeye Climate Control LLC',
                    score: 88,
                    verdict: 'priority',
                    rationale: 'Recurring commercial facility maintenance [basis: filed].',
                    citations: ['https://businesssearch.ohiosos.gov/example'],
                    owner: null,
                  },
                ],
              }),
            },
          ],
        });
      }

      recordedRequests.push({
        method: req.method,
        pathname: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        auth: req.headers.authorization || null,
        body: parsedBody,
      });

      if (url.pathname === '/api/v1/health' && req.method === 'GET') {
        return send(200, { status: 'ready', service: 'web', environment: 'test' });
      }

      // Streamable HTTP MCP endpoint supporting `tools/list` and keyless `tools/call` (`preview_companies`, `preview_market_records`, `get_record`)
      if (url.pathname === '/api/mcp' && req.method === 'POST') {
        if (parsedBody?.method === 'tools/call' && parsedBody?.params?.name === 'preview_market_records') {
          const args = parsedBody?.params?.arguments || {};
          const isHiring = args.record_type === 'hiring_signal';
          const isNews = args.record_type === 'news_signal';
          const payloadObj = isHiring
            ? {
                total_matching: 11,
                total_matching_more: false,
                by_record_type: { hiring_signal: 11 },
                sample: [
                  {
                    id: 'rec_hir_oh_001',
                    record_type: 'hiring_signal',
                    subtype: 'executive_succession_hire',
                    entity_name: 'BUCKEYE CLIMATE CONTROL LLC',
                    city: 'Columbus',
                    state: args.state || 'OH',
                    filed_on: '2026-11-20',
                    title: 'CFO & VP Operations Succession Search - BUCKEYE CLIMATE CONTROL LLC',
                    amount_band_usd: null,
                    linked_company_id: UUID_BUCKEYE,
                  },
                ],
                cost_usd: 0,
              }
            : isNews
              ? {
                  total_matching: 205,
                  total_matching_more: false,
                  by_record_type: { news_signal: 205 },
                  sample: [
                    {
                      id: 'rec_nws_oh_001',
                      record_type: 'news_signal',
                      subtype: 'eda_expansion_announcement',
                      entity_name: 'GENT MACHINE CO',
                      city: 'Cleveland',
                      state: args.state || 'OH',
                      filed_on: '2026-11-22',
                      title: '48,000 Sqft Precision Machining Plant Modernization - GENT MACHINE CO',
                      amount_band_usd: '$2.5M-$5M',
                      linked_company_id: UUID_BUCKEYE,
                    },
                  ],
                  cost_usd: 0,
                }
              : {
                  total_matching: 152,
                  total_matching_more: false,
                  by_record_type: {
                    contract: 46,
                    manifest: 54,
                    permit: 14,
                    filing: 28,
                    tax_document: 5,
                    company_record: 4,
                    company_document: 1,
                  },
                  sample: [
                    {
                      id: 'rec_con_oh_001',
                      record_type: args.record_type || 'contract',
                      subtype: 'federal_prime_contract',
                      entity_name: 'BUCKEYE CLIMATE CONTROL LLC',
                      city: 'Columbus',
                      state: args.state || 'OH',
                      filed_on: '2026-11-01',
                      title: 'Federal Contract 36C25027N0143 - BUCKEYE CLIMATE CONTROL LLC (VA Medical Center)',
                      amount_band_usd: '$500K-$2.5M',
                      linked_company_id: UUID_BUCKEYE,
                    },
                  ],
                  cost_usd: 0,
                };
          const ssePayload = {
            jsonrpc: '2.0',
            id: parsedBody?.id ?? 1,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payloadObj) }],
            },
          };
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end(`event: message\ndata: ${JSON.stringify(ssePayload)}\n\n`);
          return;
        }

        if (parsedBody?.method === 'tools/call' && parsedBody?.params?.name === 'preview_companies') {
          const args = parsedBody?.params?.arguments || {};
          const isSuccession = args.founded_before !== undefined && args.founded_before !== null;
          const ssePayload = {
            jsonrpc: '2.0',
            id: parsedBody?.id ?? 1,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    matching_count: isSuccession ? 10 : 4156,
                    tam_gate_passed: !isSuccession,
                    sample: [
                      {
                        id: UUID_BUCKEYE,
                        name: 'Buckeye Climate Control LLC',
                        city: 'Columbus',
                        state: args.state || 'OH',
                        industry: 'Commercial HVAC contractor',
                        employee_band: '38 (filed)',
                        revenue_band: '$2.9M-$12M',
                        independent: true,
                      },
                    ],
                  }),
                },
              ],
            },
          };
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end(`event: message\ndata: ${JSON.stringify(ssePayload)}\n\n`);
          return;
        }

        if (parsedBody?.method === 'tools/call' && parsedBody?.params?.name === 'get_record') {
          const mcpAuth = req.headers.authorization || '';
          if (!mcpAuth.startsWith('Bearer dp_')) {
            return send(401, { error: 'unauthorized', message: 'Missing Bearer dp_ token' });
          }
          const args = parsedBody?.params?.arguments || {};
          const ssePayload = {
            jsonrpc: '2.0',
            id: parsedBody?.id ?? 1,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    record: {
                      id: args.id || UUID_BUCKEYE,
                      kind: 'company',
                      name: 'Buckeye Climate Control LLC',
                      website: 'https://buckeyeclimate.example.com',
                      address: { street: '500 W Broad St', city: 'Columbus', state: 'OH', zip: '43215' },
                      sources: [{ name: 'Ohio SOS', url: 'https://businesssearch.ohiosos.gov/example-1001' }],
                      ...(args.include_site
                        ? {
                            site_intelligence: {
                              scope: 'point_measurement',
                              elevation_m: 242,
                              facility_footprint_sqft: 48000,
                              building_height_m: 9.4,
                              building_floors: 1,
                              building_class: 'industrial',
                              in_floodplain: false,
                              flood_zone: 'X',
                              nearest_substation_m: 620,
                              nearest_substation_kv: 138,
                              water_service: true,
                              sewer_service: true,
                              in_opportunity_zone: false,
                              nearest_superfund_m: 3400,
                              nearest_brownfield_m: 1850,
                              open_lust_1km_count: 0,
                              measurements: {
                                usgs_elevation_m: { value: 242, unit: 'm', status: 'ok', source_url: 'https://epqs.nationalmap.gov/v1/json' },
                                nfhl_flood_zone: { value: 'X', unit: null, status: 'ok', source_url: 'https://hazards.fema.gov/gis/nfhl/rest/services' },
                              },
                            },
                          }
                        : {}),
                    },
                    cost_usd: 0.01,
                  }),
                },
              ],
            },
          };
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end(`event: message\ndata: ${JSON.stringify(ssePayload)}\n\n`);
          return;
        }

        return send(200, {
          jsonrpc: '2.0',
          id: parsedBody?.id ?? 1,
          result: {
            tools: [
              { name: 'preview_companies' },
              { name: 'search_companies' },
              { name: 'preview_market_records' },
              { name: 'search_market_records' },
              { name: 'get_record' },
              { name: 'search_buildings' },
              { name: 'research_building_owners' },
              { name: 'lookup_property' },
              { name: 'resolve_llc_owner' },
              { name: 'find_owner' },
              { name: 'find_connection' },
              { name: 'scan_followers' },
              { name: 'create_project' },
              { name: 'add_to_project' },
              { name: 'what_changed' },
            ],
          },
        });
      }

      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Bearer dp_')) {
        return send(401, { error: 'unauthorized', message: 'Send an active API key as Authorization: Bearer dp_...' });
      }
      if (auth === 'Bearer dp_depleted_test') {
        return send(402, {
          error: 'insufficient_balance',
          message: 'Add money to your balance at https://app.dealport.com/settings/billing.',
          balance_usd: 0,
          needed_usd: 0.09,
        });
      }

      if (url.pathname === '/api/v1/balance' && req.method === 'GET') {
        return send(200, {
          data: {
            billing: 'pay_as_you_go',
            balance_usd: 5.0,
            available_usd: 4.9,
            monthly_spend_cap_usd: 50.0,
            key_spend_cap_usd: 25.0,
            key_scopes: ['read', 'watch', 'owners', 'blocklist'],
            rates_usd: { record: 0.01, owner_hit: 0.09 },
            action_rates_usd: { preview_companies: 0, record: 0.01, owner_hit: 0.09 },
            billing_url: 'https://app.dealport.com/settings/billing',
          },
        });
      }

      if (url.pathname === '/api/v1/watch' && req.method === 'GET') {
        return send(200, {
          data: {
            days: Number(url.searchParams.get('days') || 7),
            project_id: UUID_PROJECT,
            project_name: 'Ohio Commercial HVAC',
            project_url: `https://app.dealport.com/projects/${UUID_PROJECT}`,
            changes: [
              {
                change_id: 'chg_poll_1',
                company_id: UUID_BUCKEYE,
                company_name: 'Buckeye Climate Control LLC',
                domain: 'buckeyeclimate.example.com',
                signal_category: 'leadership',
                summary: 'Statutory President updated from Martin Kowalski to Elena Kowalski.',
                before: 'Martin Kowalski',
                after: 'Elena Kowalski',
                basis: 'filed',
                source: { name: 'Ohio SOS', url: 'https://businesssearch.ohiosos.gov/example-1001' },
              },
            ],
          },
          cost_usd: 0,
        });
      }

      if (url.pathname === '/api/v1/blocklist' && req.method === 'GET') {
        return send(200, {
          data: {
            ok: true,
            active_count: 2,
            filtered_count: 2,
            counts_by_reason: { portfolio: 1, nda: 1 },
            entries: [
              {
                block_id: 'blk_portfolio_1',
                domain: 'excluded-portfolio.example.com',
                company_name: 'Excluded Portfolio Corp',
                company_id: UUID_BLOCKED,
                reason: 'portfolio',
                created_at: '2026-11-01T00:00:00Z',
              },
              {
                block_id: 'blk_nda_2',
                domain: null,
                company_name: 'EXCLUDED NDA HOLDINGS LLC',
                company_id: null,
                reason: 'nda',
                created_at: '2026-11-02T00:00:00Z',
              },
            ],
            cost_usd: 0,
            settings_url: 'https://app.dealport.com/settings/blocklist',
            board_url: 'https://app.dealport.com/settings/blocklist?workspace=ws_test',
          },
        });
      }

      if (url.pathname === '/api/v1/companies/preview' && (req.method === 'POST' || req.method === 'GET')) {
        const hasSuccession =
          req.method === 'GET'
            ? url.searchParams.has('founded_before')
            : parsedBody?.founded_before !== undefined && parsedBody?.founded_before !== null;
        const stateVal =
          req.method === 'GET' ? url.searchParams.get('state') || 'OH' : parsedBody?.state || 'OH';
        return send(200, {
          matching_count: hasSuccession ? 24 : 842,
          matching_count_more: false,
          tam_gate_minimum: 750,
          tam_gate_passed: !hasSuccession,
          sample: [
            {
              id: UUID_BUCKEYE,
              name: 'Buckeye Climate Control LLC',
              city: 'Columbus',
              state: stateVal,
              industry: 'Commercial HVAC contractor',
              employee_band: '38',
              revenue_band: '$6.2M (filed)',
              independent: true,
            },
          ],
          cost_usd: 0,
          remaining_balance_usd: 4.9,
          board_url: 'https://app.dealport.com/find?state=OH',
        });
      }

      if (url.pathname === '/api/v1/companies' && req.method === 'GET') {
        const all = [
          {
            id: UUID_BUCKEYE,
            name: 'Buckeye Climate Control LLC',
            city: 'Columbus',
            state: url.searchParams.get('state') || 'OH',
            zip: '43215',
            naics: ['238220'],
            industry: ['hvac_contractor'],
            industryLabel: 'Commercial HVAC',
            phone: '+16145550110',
            website: 'buckeyeclimate.example.com',
            revenue: { value: 6200000, low: null, high: null, basis: 'filed' },
            employees: { value: 38, low: null, high: null, basis: 'filed' },
            owner: { name: 'Martin Kowalski', role: 'President' },
            sources: 3,
            portfolio: null,
          },
          {
            id: UUID_RIVERFRONT,
            name: 'Riverfront Industrial Services LLC',
            city: 'Cincinnati',
            state: url.searchParams.get('state') || 'OH',
            zip: '45202',
            naics: ['238220'],
            industry: ['hvac_contractor'],
            industryLabel: 'Industrial Mechanical',
            phone: '+15135550120',
            website: 'missowner.example.com',
            revenue: { value: 4100000, low: null, high: null, basis: 'observed' },
            employees: { value: 22, low: null, high: null, basis: 'observed' },
            owner: { name: 'Dana Reynolds', role: 'Managing Member' },
            sources: 2,
            portfolio: null,
          },
          {
            id: UUID_BLOCKED,
            name: 'Excluded Portfolio Corp',
            city: 'Toledo',
            state: 'OH',
            zip: '43604',
            naics: ['238220'],
            industry: ['hvac_contractor'],
            industryLabel: 'Commercial HVAC',
            phone: '+14195550130',
            website: 'excluded-portfolio.example.com',
            revenue: { value: 9000000, low: null, high: null, basis: 'filed' },
            employees: { value: 55, low: null, high: null, basis: 'filed' },
            owner: { name: 'Blocked Owner', role: 'CEO' },
            sources: 2,
            portfolio: null,
          },
        ];
        const limit = Number(url.searchParams.get('limit') || 10);
        return send(200, { data: all.slice(0, limit), next_cursor: null });
      }

      if (url.pathname === '/api/v1/records' && req.method === 'GET') {
        const isPreview = url.searchParams.get('preview') === '1';
        const stateParam = url.searchParams.get('state') || 'OH';
        const recType = url.searchParams.get('record_type') || 'contract';
        if (isPreview) {
          if (recType === 'hiring_signal') {
            return send(200, {
              total_matching: 11,
              by_record_type: { hiring_signal: 11 },
              sample: [
                {
                  id: 'rec_hir_oh_001',
                  record_type: 'hiring_signal',
                  subtype: 'executive_succession_hire',
                  entity_name: 'BUCKEYE CLIMATE CONTROL LLC',
                  city: 'Columbus',
                  state: stateParam,
                  filed_on: '2026-11-20',
                  title: 'CFO & VP Operations Succession Search - BUCKEYE CLIMATE CONTROL LLC',
                  linked_company_id: UUID_BUCKEYE,
                },
              ],
              cost_usd: 0,
              remaining_balance_usd: 4.9,
            });
          }
          if (recType === 'news_signal') {
            return send(200, {
              total_matching: 205,
              by_record_type: { news_signal: 205 },
              sample: [
                {
                  id: 'rec_nws_oh_001',
                  record_type: 'news_signal',
                  subtype: 'eda_expansion_announcement',
                  entity_name: 'GENT MACHINE CO',
                  city: 'Cleveland',
                  state: stateParam,
                  filed_on: '2026-11-22',
                  title: '48,000 Sqft Precision Machining Plant Modernization - GENT MACHINE CO',
                  linked_company_id: UUID_BUCKEYE,
                },
              ],
              cost_usd: 0,
              remaining_balance_usd: 4.9,
            });
          }
          return send(200, {
            total_matching: 152,
            by_record_type: {
              contract: 46,
              manifest: 54,
              permit: 14,
              filing: 28,
              tax_document: 5,
            },
            sample: [
              {
                id: 'rec_con_oh_001',
                record_type: recType,
                subtype: 'federal_prime_contract',
                entity_name: 'BUCKEYE CLIMATE CONTROL LLC',
                city: 'Columbus',
                state: stateParam,
                filed_on: '2026-11-01',
                title: 'Federal Contract 36C25027N0143 - BUCKEYE CLIMATE CONTROL LLC',
                amount_band_usd: '$500K-$2.5M',
                linked_company_id: UUID_BUCKEYE,
              },
            ],
            cost_usd: 0,
            remaining_balance_usd: 4.9,
          });
        }

        const limit = Number(url.searchParams.get('limit') || 5);
        const allRecords = [
          {
            id: 'rec_con_oh_001',
            kind: 'market_record',
            record_type: recType,
            subtype: 'federal_prime_contract',
            company_id: UUID_BUCKEYE,
            entity_name: 'BUCKEYE CLIMATE CONTROL LLC',
            counterparty_name: 'Department of Veterans Affairs',
            principal_name: null,
            principal_role: null,
            domain: 'buckeyeclimate.example.com',
            street: '500 W Broad St',
            city: 'Columbus',
            state: stateParam,
            zip: '43215',
            amount_usd: 1_450_000,
            filed_on: '2026-11-01',
            title: 'Federal Chiller & Boiler Maintenance Contract 36C25027N0143',
            source_url: 'https://www.usaspending.gov/award/CONT_AWD_36C25027N0143',
            document_url: null,
          },
          {
            id: 'rec_man_oh_002',
            kind: 'market_record',
            record_type: 'manifest',
            subtype: 'import_bill_of_lading',
            company_id: UUID_RIVERFRONT,
            entity_name: 'DALLAS FLEX INDUSTRIAL PARTNERS LLC',
            counterparty_name: 'Port of Cleveland',
            principal_name: null,
            principal_role: null,
            domain: 'missowner.example.com',
            street: '1400 Industrial Pkwy',
            city: 'Cleveland',
            state: stateParam,
            zip: '44135',
            amount_usd: 320_000,
            filed_on: '2026-10-18',
            title: 'Industrial Heat Exchanger Import Manifest #CLE-88912',
            source_url: 'https://manifests.cbp-records.example.com/bol/CLE-88912',
            document_url: null,
          },
          {
            id: 'rec_fil_blk_003',
            kind: 'market_record',
            record_type: 'filing',
            subtype: 'ucc_lien',
            company_id: UUID_BLOCKED,
            entity_name: 'Excluded Portfolio Corp',
            domain: 'excluded-portfolio.example.com',
            street: '100 Blocked Ave',
            city: 'Toledo',
            state: stateParam,
            zip: '43604',
            amount_usd: 900_000,
            filed_on: '2026-10-05',
            title: 'Equipment UCC-1 Financing Statement',
            source_url: 'https://businesssearch.ohiosos.gov/ucc-blocked',
            document_url: null,
          },
        ];
        const sliced = allRecords.slice(0, limit);
        return send(200, {
          data: sliced,
          next_cursor: null,
          cost_usd: Number((sliced.length * 0.01).toFixed(2)),
          remaining_balance_usd: 4.87,
        });
      }

      if (url.pathname === '/api/v1/connections' && req.method === 'POST') {
        const personName = String(parsedBody?.target?.person_name || '');
        if (personName.includes('Elena Morales')) {
          return send(200, {
            data: {
              found: true,
              strength: 'strong',
              intro_opener: 'Both worked with Ohio State Engineering Alumni Network and follow @midwest_ops.',
              paths: [{ kind: 'shared_school', detail: 'Ohio State University' }],
              cost_usd: 0.02,
            },
            cost_usd: 0.02,
            remaining_balance_usd: 4.66,
          });
        }
        return send(200, {
          data: {
            found: false,
            strength: 'none',
            intro_opener: '',
            paths: [],
            cost_usd: 0,
          },
          cost_usd: 0,
          remaining_balance_usd: 4.66,
        });
      }

      if (url.pathname === '/api/v1/projects' && req.method === 'POST') {
        return send(200, {
          data: {
            project_id: UUID_PROJECT,
            name: parsedBody?.name || 'LMM Filings & Parcel Unmasker',
            link: `https://app.dealport.com/projects/${UUID_PROJECT}`,
          },
          cost_usd: 0,
        });
      }

      if (url.pathname === `/api/v1/projects/${UUID_PROJECT}/records` && req.method === 'POST') {
        return send(200, {
          data: {
            ok: true,
            project_id: UUID_PROJECT,
            companies_added: (parsedBody?.company_ids || []).length,
            properties_added: (parsedBody?.property_keys || []).length,
            people_added: (parsedBody?.people || []).length,
            watch: Boolean(parsedBody?.watch),
          },
          cost_usd: 0,
        });
      }

      if (url.pathname.startsWith('/api/v1/records/') && req.method === 'GET') {
        const id = decodeURIComponent(url.pathname.slice('/api/v1/records/'.length));
        const includeSite = url.searchParams.get('include_site') === '1';
        const mockSiteIntel = includeSite
          ? {
              site_intelligence: {
                scope: 'point_measurement',
                elevation_m: 242,
                facility_footprint_sqft: 48000,
                building_height_m: 9.4,
                building_floors: 1,
                building_class: 'industrial',
                in_floodplain: false,
                flood_zone: 'X',
                nearest_substation_m: 620,
                nearest_substation_kv: 138,
                water_service: true,
                sewer_service: true,
                in_opportunity_zone: false,
                nearest_superfund_m: 3400,
                nearest_brownfield_m: 1850,
                open_lust_1km_count: 0,
                measurements: {
                  usgs_elevation_m: {
                    value: 242,
                    unit: 'm',
                    status: 'ok',
                    source_url: 'https://epqs.nationalmap.gov/v1/json',
                  },
                  nfhl_flood_zone: {
                    value: 'X',
                    unit: null,
                    status: 'ok',
                    source_url: 'https://hazards.fema.gov/gis/nfhl/rest/services',
                  },
                  nearest_superfund_distance_m: {
                    value: 3400,
                    unit: 'm',
                    status: 'ok',
                    source_url: 'https://enviro.epa.gov/envirofacts/sems/search',
                  },
                  nearest_osm_substation_distance_m: {
                    value: 620,
                    unit: 'm',
                    status: 'ok',
                    source_url: 'https://openinframap.org',
                  },
                },
              },
            }
          : {};
        if (id === UUID_RIVERFRONT) {
          return send(200, {
            data: {
              id,
              kind: 'company',
              name: 'Riverfront Industrial Services LLC',
              summary: 'Commercial mechanical contractor serving Midwest industrial plants.',
              website: 'https://missowner.example.com',
              phone: '+15135550120',
              address: { street: '1400 Industrial Pkwy', city: 'Cleveland', state: 'OH', zip: '44135' },
              ...mockSiteIntel,
              facts: [
                {
                  kind: 'revenue',
                  value: 4100000,
                  as_of: '2026-06-01',
                  basis: 'observed',
                  source: { name: 'State Trade Registry', url: 'https://elicense.ohio.example.com/mech-4412' },
                },
                {
                  kind: 'employees',
                  value: 22,
                  as_of: '2026-06-01',
                  basis: 'observed',
                  source: { name: 'State Trade Registry', url: 'https://elicense.ohio.example.com/mech-4412' },
                },
              ],
              details: [],
              people: [{ name: 'Dana Reynolds', role: 'Managing Member', owner: true, phone: null, email: null, sources: [] }],
              identifiers: [{ type: 'NAICS', values: ['238220'] }],
              sources: [{ name: 'State Trade Registry', url: 'https://elicense.ohio.example.com/mech-4412' }],
            },
            cost_usd: 0.01,
            remaining_balance_usd: 4.88,
            record_url: `https://app.dealport.com/companies/${id}`,
          });
        }
        return send(200, {
          data: {
            id,
            kind: 'company',
            name: id === UUID_GREATLAKES ? 'Great Lakes Mechanical Services' : 'Buckeye Climate Control LLC',
            summary: 'Licensed commercial HVAC contractor with 24/7 emergency chiller, boiler, and preventative maintenance service agreements.',
            website: 'https://buckeyeclimate.example.com',
            phone: '+16145550110',
            address: { street: '500 W Broad St', city: 'Columbus', state: 'OH', zip: '43215' },
            ...mockSiteIntel,
            facts: [
              {
                kind: 'revenue',
                value: 6200000,
                as_of: '2026-03-31',
                basis: 'filed',
                source: { name: 'Public Cost & Tax Filing', url: 'https://businesssearch.ohiosos.gov/example-1001' },
              },
              {
                kind: 'employees',
                value: 38,
                as_of: '2026-03-31',
                basis: 'filed',
                source: { name: 'Ohio SOS & Licensing', url: 'https://businesssearch.ohiosos.gov/example-1001' },
              },
            ],
            details: [],
            people: [{ name: 'Martin Kowalski', role: 'President', owner: true, phone: null, email: null, sources: [] }],
            identifiers: [{ type: 'NAICS', values: ['238220'] }],
            sources: [{ name: 'Ohio Secretary of State', url: 'https://businesssearch.ohiosos.gov/example-1001' }],
          },
          cost_usd: 0.01,
          remaining_balance_usd: 4.89,
          record_url: `https://app.dealport.com/companies/${id}`,
        });
      }

      if (url.pathname === '/api/v1/pages' && req.method === 'POST') {
        const ids = parsedBody?.company_ids || [];
        const items = ids.map((cid) => ({
          company_id: cid,
          domain: cid === UUID_RIVERFRONT ? 'missowner.example.com' : 'buckeyeclimate.example.com',
          company_name: cid === UUID_RIVERFRONT ? 'Riverfront Industrial Services LLC' : 'Buckeye Climate Control LLC',
          cached: true,
          status: 'cached',
          fetched_at: '2026-11-20T00:00:00Z',
          total_chars: 420,
          pages: [
            {
              path: '/',
              url: 'https://buckeyeclimate.example.com/',
              status: 200,
              title: 'Commercial & Industrial HVAC Preventative Maintenance',
              markdown:
                'Licensed mechanical contractor providing commercial rooftop unit, chiller, boiler, and multi-year preventative maintenance service agreement coverage across Ohio.',
              char_count: 175,
            },
          ],
          record_url: `https://app.dealport.com/companies/${cid}`,
        }));
        return send(200, {
          data: {
            items,
            count: items.length,
            live_fetched_count: 0,
            cached_count: items.length,
            unreachable_count: 0,
            cost_usd: 0,
            remaining_balance_usd: 4.88,
          },
          cost_usd: 0,
          remaining_balance_usd: 4.88,
        });
      }

      if (url.pathname === '/api/v1/annotations' && req.method === 'POST') {
        const count = Array.isArray(parsedBody?.items) ? parsedBody.items.length : 1;
        return send(200, {
          data: {
            ok: true,
            updated_count: count,
            board_url: `https://app.dealport.com/projects/${UUID_PROJECT}`,
          },
          cost_usd: 0,
          remaining_balance_usd: 4.88,
        });
      }

      if (url.pathname === '/api/v1/owners' && req.method === 'POST') {
        if (parsedBody?.company_id === UUID_RIVERFRONT) {
          return send(200, {
            company: { id: UUID_RIVERFRONT, name: 'Riverfront Industrial Services LLC' },
            person: { name: 'Dana Reynolds', role: 'Managing Member' },
            phone: null,
            email: null,
            sources: [],
            cost_usd: 0,
            remaining_balance_usd: 4.88,
            record_url: `https://app.dealport.com/companies/${UUID_RIVERFRONT}`,
          });
        }
        return send(200, {
          company: { id: parsedBody?.company_id || UUID_BUCKEYE, name: 'Buckeye Climate Control LLC' },
          person: { name: 'Martin Kowalski', role: 'President' },
          phone: '+16145550199',
          email: 'mkowalski@buckeyeclimate.example.com',
          sources: [{ url: 'https://businesssearch.ohiosos.gov/example-1001', title: 'Ohio SOS Filing' }],
          cost_usd: 0.09,
          remaining_balance_usd: 4.79,
          record_url: `https://app.dealport.com/companies/${parsedBody?.company_id || UUID_BUCKEYE}`,
        });
      }

      if (url.pathname === '/api/v1/buildings' && req.method === 'GET') {
        return send(200, {
          data: [
            {
              bbl: '3012340056',
              borough: url.searchParams.get('borough') || 'BK',
              address: '412 Atlantic Avenue',
              owner_of_record: 'ATLANTIC AVENUE REALTY LLC',
              residential_units: 36,
              building_class: 'C7',
              year_built: 1928,
              zoning: 'R7A',
              rent_stabilized_units: 28,
              loan: { holder_type: 'bank', estimated_due_year: 2027 },
            },
            {
              bbl: '3099990001',
              borough: url.searchParams.get('borough') || 'BK',
              address: '88 Restricted Plaza',
              owner_of_record: 'EXCLUDED NDA HOLDINGS LLC',
              residential_units: 44,
              building_class: 'D1',
              year_built: 1962,
              zoning: 'R8',
              rent_stabilized_units: 40,
              loan: { holder_type: 'bank', estimated_due_year: 2027 },
            },
          ],
          next_cursor: null,
        });
      }

      if (url.pathname === '/api/v1/buildings/owners' && req.method === 'POST') {
        const bbls = Array.isArray(parsedBody?.bbls) ? parsedBody.bbls : [];
        const totalUsd = Number((bbls.length * 0.05).toFixed(2));
        const confirming = parsedBody?.confirm_max_usd !== undefined && parsedBody?.confirm_max_usd !== null;

        if (!confirming) {
          return send(200, {
            data: {
              ok: true,
              quoted_only: true,
              project_id: UUID_PROJECT,
              project_name: parsedBody?.project_name || 'NYC Buildings',
              project_url: `https://app.dealport.com/projects/${UUID_PROJECT}`,
              lots_matched: bbls.length,
              owners_to_research: bbls.length,
              already_researched: 0,
              started: 0,
              each_usd: 0.05,
              total_usd: totalUsd,
              cost_usd: 0,
              owners: bbls.map((bbl) => ({ owner: `Owner of ${bbl}`, lots_count: 1, sample_address: '412 Atlantic Avenue, Brooklyn, NY' })),
              stopped_early: null,
            },
            cost_usd: 0,
            remaining_balance_usd: 4.85,
          });
        }

        if (Number(parsedBody.confirm_max_usd) < totalUsd) {
          return send(409, {
            error: 'requote',
            needed_usd: totalUsd,
            message: `confirm_max_usd below ${totalUsd}`,
          });
        }

        return send(202, {
          data: {
            ok: true,
            quoted_only: false,
            project_id: UUID_PROJECT,
            project_name: parsedBody?.project_name || 'NYC Buildings',
            project_url: `https://app.dealport.com/projects/${UUID_PROJECT}`,
            lots_matched: bbls.length,
            owners_to_research: bbls.length,
            already_researched: 0,
            started: bbls.length,
            each_usd: 0.05,
            total_usd: totalUsd,
            cost_usd: totalUsd,
            owners: [],
            stopped_early: null,
          },
          cost_usd: totalUsd,
          remaining_balance_usd: 4.8,
        });
      }

      if (url.pathname === '/api/v1/properties/lookup' && req.method === 'POST') {
        const addr = String(parsedBody?.address || '');
        if (addr.toLowerCase().includes('nonexistent')) {
          return send(200, {
            found: false,
            address: addr,
            cost_usd: 0,
            remaining_balance_usd: 4.8,
            board_url: 'https://app.dealport.com/properties/lookup',
          });
        }
        return send(200, {
          found: true,
          parcel_key: `us:${(parsedBody?.state || 'oh').toLowerCase()}:parcel:${addr.slice(0, 8).replace(/\s+/g, '-')}`,
          address: addr,
          city: parsedBody?.city || 'Columbus',
          state: parsedBody?.state || 'OH',
          zip: parsedBody?.zip || '43215',
          county: 'Franklin',
          apn: '010-555100',
          owner_name: addr.includes('1400') ? 'DALLAS FLEX INDUSTRIAL PARTNERS LLC' : 'BROAD STREET LOGISTICS LLC',
          owner_is_entity: true,
          care_of: 'C/O KOWALSKI MANAGEMENT',
          mailing_address: '500 W BROAD ST, COLUMBUS, OH 43215',
          parcel_data: {
            year_built: 1994,
            building_sqft: 48000,
            assessed_value_usd: 2850000,
            last_sale_price_usd: 3400000,
            last_sale_date: '2021-06-15',
          },
          sources: [{ url: 'https://auditor.county-records.example.com/parcel/010-555100', title: 'County Assessor Roll' }],
          cost_usd: 0.03,
          remaining_balance_usd: 4.77,
          record_url: 'https://app.dealport.com/properties/lookup',
        });
      }

      if (url.pathname === '/api/v1/owners/resolve' && req.method === 'POST') {
        const llc = String(parsedBody?.llc_name || '');
        if (llc.includes('DALLAS')) {
          return send(200, {
            found_owner: false,
            entity: { name: llc, state: 'TX', linked_company_id: null },
            person: null,
            phone: null,
            email: null,
            sources: [],
            cost_usd: 0,
            remaining_balance_usd: 4.68,
          });
        }
        return send(200, {
          found_owner: true,
          entity: { name: llc, state: parsedBody?.state || 'OH', linked_company_id: UUID_BUCKEYE },
          person: {
            name: 'Elena Morales',
            role: 'Managing Member',
            confidence: 0.95,
          },
          phone: '+16145550188',
          email: 'emorales@broadstreet.example.com',
          sources: [{ url: 'https://filings.sos-registry.example.com/entity/9001', title: 'Secretary of State Filing' }],
          cost_usd: 0.09,
          remaining_balance_usd: 4.68,
          record_url: `https://app.dealport.com/companies/${UUID_BUCKEYE}`,
        });
      }

      if (url.pathname === '/api/v1/companies/match' && req.method === 'POST') {
        const items = Array.isArray(parsedBody?.items) ? parsedBody.items : [];
        if (items.length > MATCH_BATCH_SIZE) {
          return send(400, { error: 'bad_request', message: 'Maximum 250 items per match batch.' });
        }
        const results = items.map((item, idx) => {
          const dom = String(item.domain || '').toLowerCase();
          const nm = String(item.name || '');
          if (dom.includes('unmatched') || nm.toLowerCase().includes('unmatched')) {
            return {
              index: idx,
              external_id: item.external_id || null,
              matched: false,
              match_method: null,
              company_id: null,
              domain: dom || null,
            };
          }
          const mappedId = dom.includes('excluded-portfolio')
            ? UUID_BLOCKED
            : dom.includes('missowner')
              ? UUID_RIVERFRONT
              : dom.includes('greatlakesmech')
                ? UUID_GREATLAKES
                : UUID_BUCKEYE;
          return {
            index: idx,
            external_id: item.external_id || null,
            matched: true,
            match_method: dom ? 'domain_exact' : 'name_fuzzy',
            company_id: mappedId,
            company_name: nm || 'Buckeye Climate Control LLC',
            domain: dom || 'buckeyeclimate.example.com',
            city: item.city || 'Columbus',
            state: item.state || 'OH',
            naics: ['238220'],
            industry: 'Commercial HVAC',
            cached_owner: { name: 'Martin Kowalski', role: 'President', resolved_at: '2026-11-15T00:00:00Z' },
            record_url: `https://app.dealport.com/companies/${mappedId}`,
          };
        });
        const matchedIds = results.filter((r) => r.matched).map((r) => r.company_id);
        return send(200, {
          data: {
            results,
            total_input: items.length,
            matched_count: matchedIds.length,
            unmatched_count: items.length - matchedIds.length,
            domain_matched_count: matchedIds.length,
            fuzzy_matched_count: 0,
            cached_owners_count: matchedIds.length,
            matched_company_ids: matchedIds,
            cost_usd: 0,
            remaining_balance_usd: 4.9,
            board_url: `https://app.dealport.com/projects/${UUID_PROJECT}`,
          },
          cost_usd: 0,
          remaining_balance_usd: 4.9,
        });
      }

      return send(404, { error: 'not_found', message: `Unhandled mock route: ${req.method} ${url.pathname}` });
    });

    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('validates MCP configs (.mcp.json, .cursor/mcp.json), context7.json, GitHub workflows, Playbooks, and package.json', () => {
    const mcpJson = JSON.parse(readFileSync(join(REPO_ROOT, '.mcp.json'), 'utf8'));
    assert.equal(mcpJson.mcpServers.dealport.type, 'http');
    assert.equal(mcpJson.mcpServers.dealport.url, 'https://app.dealport.com/api/mcp');

    const cursorMcp = JSON.parse(readFileSync(join(REPO_ROOT, '.cursor', 'mcp.json'), 'utf8'));
    assert.equal(cursorMcp.mcpServers.dealport.url, 'https://app.dealport.com/api/mcp');

    const c7 = JSON.parse(readFileSync(join(REPO_ROOT, 'context7.json'), 'utf8'));
    assert.ok(Array.isArray(c7.rules) && c7.rules.length >= 2);

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.homepage, 'https://dealport.com/docs');
    assert.ok(pkg.dependencies.dealport.startsWith('^0.1.5'));
    assert.ok(pkg.scripts['starter:watch']);
    assert.ok(pkg.scripts['starter:unmask']);

    const ciYml = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    assert.match(ciYml, /npm test/);
    assert.match(ciYml, /python3 -m unittest/);
    assert.match(ciYml, /05-llc-parcel-and-filings-unmasker/);

    const radarYml = readFileSync(join(REPO_ROOT, '.github/workflows/scheduled-buybox-radar.yml'), 'utf8');
    assert.match(radarYml, /workflow_dispatch:/);
    assert.match(radarYml, /# schedule:/);
    assert.match(radarYml, /05_llc_parcel_unmasker\.py/);
    assert.match(radarYml, /weekly_buybox_radar\.py/);

    const hvac = loadPlaybook(join(REPO_ROOT, 'starters/pe-buybox-agent/playbooks/commercial-hvac.json'));
    const b2b = loadPlaybook(join(REPO_ROOT, 'starters/pe-buybox-agent/playbooks/b2b-services.json'));
    assert.deepEqual(hvac.default_filters.naics, ['238220']);
    assert.equal(b2b.default_filters.independent, true);
  });

  it('executes Starter 1 (pe-buybox-agent) deterministic E2E: $0.00 preview, blocklist exclusion, Playbook scoring, Project annotations, and --max-usd owner gates', async () => {
    recordedRequests = [];

    // 1. $0.00 Preview-only check
    const previewRes = await runPeBuyboxAgent({
      previewOnly: true,
      apiKey: 'dp_test_pe',
      baseUrl,
      state: 'OH',
    });
    assert.equal(previewRes.status, 'preview_only');
    assert.equal(previewRes.matching_count, 842);
    assert.equal(previewRes.spent_usd, 0);
    assert.equal(recordedRequests.length, 1);
    assert.equal(recordedRequests[0].pathname, '/api/v1/companies/preview');

    // 2. --unlock-owners without --max-usd must reject before making any network call
    recordedRequests = [];
    await assert.rejects(
      () =>
        runPeBuyboxAgent({
          apiKey: 'dp_test_pe',
          baseUrl,
          unlockOwners: true,
        }),
      /Explicit --max-usd <cap> is required/
    );
    assert.equal(recordedRequests.length, 0);

    // 3. Deterministic scoring without --unlock-owners: excludes blocklisted UUID_BLOCKED, preserves basis & citations, annotates Project ($0.00), calls 0 owners
    recordedRequests = [];
    const detRun = await runPeBuyboxAgent({
      apiKey: 'dp_test_pe',
      baseUrl,
      mode: 'deterministic',
      projectName: 'Ohio HVAC Mandate',
      limit: 3,
    });
    assert.equal(detRun.status, 'completed');
    assert.equal(detRun.blocklist_excluded_count, 1);
    assert.equal(detRun.blocklist_excluded[0].company_id, UUID_BLOCKED);
    assert.equal(detRun.evaluated_count, 2);
    assert.equal(detRun.owners_unlocked_count, 0);

    const buckeye = detRun.candidates.find((c) => c.company_id === UUID_BUCKEYE);
    const riverfront = detRun.candidates.find((c) => c.company_id === UUID_RIVERFRONT);
    assert.equal(buckeye.verdict, 'priority');
    assert.ok(buckeye.score >= 85);
    assert.equal(buckeye.basis_summary.revenue_basis, 'filed');
    assert.ok(buckeye.citations.includes('https://businesssearch.ohiosos.gov/example-1001'));
    assert.equal(riverfront.basis_summary.revenue_basis, 'observed');
    assert.equal(recordedRequests.filter((r) => r.pathname === '/api/v1/owners').length, 0);
    assert.equal(
      recordedRequests.some((r) => r.pathname === `/api/v1/records/${UUID_BLOCKED}`),
      false,
      'Blocklisted company Record must never be opened'
    );

    // 4. --unlock-owners --max-usd 0.50: unlocks verified hit ($0.09) + handles miss ($0.00)
    const ownerRun = await runPeBuyboxAgent({
      apiKey: 'dp_test_pe',
      baseUrl,
      mode: 'deterministic',
      projectName: 'Ohio HVAC Mandate',
      limit: 3,
      unlockOwners: true,
      maxUsd: 0.5,
    });
    assert.equal(ownerRun.owners_unlocked_count, 1);
    assert.equal(ownerRun.owner_miss_count, 1);
    assert.equal(ownerRun.spent_usd, 0.14);

    // 5. Tight --max-usd 0.06 cap halts before $0.09 owner lookup
    const tightCapRun = await runPeBuyboxAgent({
      apiKey: 'dp_test_pe',
      baseUrl,
      mode: 'deterministic',
      limit: 3,
      unlockOwners: true,
      maxUsd: 0.06,
    });
    assert.equal(tightCapRun.budget_halted, true);
    assert.equal(tightCapRun.owners_unlocked_count, 0);
    assert.ok(tightCapRun.spent_usd <= 0.06);

    // 6. Subprocess CLI execution + HTTP 402 exit code 2 verification
    const { stdout } = await execFileAsync(process.execPath, [
      join(REPO_ROOT, 'starters/pe-buybox-agent/index.mjs'),
      '--playbook',
      join(REPO_ROOT, 'starters/pe-buybox-agent/playbooks/b2b-services.json'),
      '--mode',
      'deterministic',
      '--api-key',
      'dp_test_cli',
      '--base-url',
      baseUrl,
      '--json',
    ]);
    const cliJson = JSON.parse(stdout);
    assert.equal(cliJson.status, 'completed');

    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [
          join(REPO_ROOT, 'starters/pe-buybox-agent/index.mjs'),
          '--api-key',
          'dp_depleted_test',
          '--base-url',
          baseUrl,
        ]),
      (err) => err.code === 2
    );
  });

  it('executes Starter 1 autonomous LLM tool-calling loops (OpenAI, Anthropic & Vercel AI tools via dealport/tools)', async () => {
    const lockedTools = buildAgentTooling(null, { unlockOwners: false });
    assert.equal(
      lockedTools.openaiChat.some((t) => t.function.name === 'find_owner'),
      false
    );
    assert.equal(
      lockedTools.openaiChat.some((t) => t.function.name.startsWith('avery_')),
      false
    );

    const unlockedTools = buildAgentTooling(null, { unlockOwners: true });
    assert.equal(
      unlockedTools.openaiChat.some((t) => t.function.name === 'find_owner'),
      true
    );
    assert.equal(typeof unlockedTools.vercelAi.preview_companies.execute, 'function');

    openaiTurn = 0;
    recordedRequests = [];
    const oaResult = await runPeBuyboxAgent({
      apiKey: 'dp_test_llm_oa',
      baseUrl,
      mode: 'llm',
      llmProvider: 'openai',
      llmApiKey: 'test_openai_token',
      llmBaseUrl: `${baseUrl}/v1`,
      projectName: 'Ohio HVAC LLM Run',
      unlockOwners: true,
      maxUsd: 0.5,
    });
    assert.equal(oaResult.status, 'completed_llm');
    assert.equal(oaResult.provider, 'openai');
    assert.equal(oaResult.candidates.length, 1);
    assert.equal(oaResult.candidates[0].verdict, 'priority');
    assert.equal(
      recordedRequests.some((r) => r.pathname === `/api/v1/records/${UUID_BLOCKED}`),
      false,
      'Guarded dispatcher must block LLM from opening blocklisted company Record'
    );

    anthropicTurn = 0;
    const anthResult = await runPeBuyboxAgent({
      apiKey: 'dp_test_llm_anth',
      baseUrl,
      mode: 'llm',
      llmProvider: 'anthropic',
      llmApiKey: 'test_anthropic_token',
      llmBaseUrl: `${baseUrl}/v1`,
      projectName: 'Texas B2B Anthropic Run',
      unlockOwners: false,
      maxUsd: 0.3,
    });
    assert.equal(anthResult.status, 'completed_llm');
    assert.equal(anthResult.provider, 'anthropic');
    assert.equal(anthResult.candidates[0].score, 88);
  });

  it('executes Starter 2 (cre-loan-maturity-radar) E2E: $0.00 building quote, --confirm-max-usd enforcement, 50-state parcel miss/hit, LLC unmasking, digest files & Slack webhook', async () => {
    recordedRequests = [];
    slackPayloads = [];

    const quoteOnly = await runCreLoanMaturityRadar({
      apiKey: 'dp_test_cre',
      baseUrl,
      borough: 'BK',
      minUnits: 20,
      loanDueBy: 2027,
      loanHolder: 'bank',
      projectName: 'Brooklyn 2027 Maturities',
    });
    assert.equal(quoteOnly.status, 'quoted_only');
    assert.equal(quoteOnly.quote.quoted_only, true);
    assert.equal(quoteOnly.quote.lots_matched, 1, 'Blocklisted NDA building must be excluded from owner quote');
    assert.equal(quoteOnly.quote.total_usd, 0.05);
    assert.equal(quoteOnly.owner_resolution_usd, 0);
    assert.equal(recordedRequests.filter((r) => r.pathname === '/api/v1/owners/resolve').length, 0);

    await assert.rejects(
      () =>
        runCreLoanMaturityRadar({
          apiKey: 'dp_test_cre',
          baseUrl,
          borough: 'BK',
          confirmMaxUsd: 0.02,
        }),
      /Budget cap reached before researchBuildingOwners/
    );

    const outMd = join(tempDir, 'radar.md');
    const outCsv = join(tempDir, 'radar.csv');
    const { stdout } = await execFileAsync(process.execPath, [
      join(REPO_ROOT, 'starters/cre-loan-maturity-radar/index.mjs'),
      '--borough',
      'BK',
      '--min-units',
      '20',
      '--loan-due-by',
      '2027',
      '--loan-holder',
      'bank',
      '--parcels-csv',
      join(REPO_ROOT, 'starters/cre-loan-maturity-radar/examples/sample-parcels.csv'),
      '--project',
      'Q4 CRE Radar',
      '--confirm-max-usd',
      '0.50',
      '--out-md',
      outMd,
      '--out-csv',
      outCsv,
      '--slack-webhook',
      `${baseUrl}/__slack_webhook`,
      '--api-key',
      'dp_test_cre',
      '--base-url',
      baseUrl,
      '--json',
    ]);
    const fullRadar = JSON.parse(stdout);
    assert.equal(fullRadar.status, 'completed');
    assert.equal(fullRadar.properties_count, 5);
    assert.equal(fullRadar.property_discovery_usd, 0.08);
    assert.equal(fullRadar.owner_resolution_usd, 0.23);
    assert.equal(fullRadar.slack_delivery.delivered, true);
    assert.equal(slackPayloads.length, 1);
    assert.match(slackPayloads[0].text, /Q4 CRE Radar/);

    const savedMd = readFileSync(outMd, 'utf8');
    const savedCsv = parseCsvRecords(readFileSync(outCsv, 'utf8'));
    assert.match(savedMd, /Elena Morales/);
    assert.equal(savedCsv.records.length, 5);
    assert.equal(
      savedCsv.records.some((r) => r.resolution_status === 'parcel_miss_0_usd' && Number(r.step_cost_usd) === 0),
      true
    );
  });

  it('executes Starter 3 (crm-csv-enricher) E2E: 250-row auto-chunking ($0.00), blocklist filtering, cited Record + owner enrichment, and CSV output', async () => {
    recordedRequests = [];

    const syntheticLines = ['external_id,company_name,domain,city,state'];
    for (let i = 1; i <= 265; i += 1) {
      syntheticLines.push(`ROW-${i},Synthetic Target ${i},target-${i}.example.com,Columbus,OH`);
    }
    const bulkOutPath = join(tempDir, 'bulk-matched.csv');
    const bulkMatch = await runCrmCsvEnricher({
      csvText: syntheticLines.join('\n'),
      outputPath: bulkOutPath,
      projectName: '265 Row Territory Test',
      apiKey: 'dp_test_csv',
      baseUrl,
    });
    assert.equal(bulkMatch.status, 'matched_quote_only');
    assert.equal(bulkMatch.total_rows, 265);
    assert.equal(bulkMatch.batches_count, 2);
    assert.equal(bulkMatch.matched_count, 265);
    assert.equal(bulkMatch.spent_usd, 0);

    const matchCalls = recordedRequests.filter((r) => r.pathname === '/api/v1/companies/match');
    assert.equal(matchCalls.length, 2);
    assert.equal(matchCalls[0].body.items.length, 250);
    assert.equal(matchCalls[1].body.items.length, 15);

    await assert.rejects(
      () =>
        runCrmCsvEnricher({
          outputPath: join(tempDir, 'unused.csv'),
          enrichRecords: true,
          apiKey: 'dp_test_csv',
          baseUrl,
        }),
      /Explicit --max-usd <cap> is required/
    );

    const enrichedCsvPath = join(tempDir, 'enriched-output.csv');
    const { stdout } = await execFileAsync(process.execPath, [
      join(REPO_ROOT, 'starters/crm-csv-enricher/index.mjs'),
      '--input',
      join(REPO_ROOT, 'starters/crm-csv-enricher/examples/sample-targets.csv'),
      '--output',
      enrichedCsvPath,
      '--project',
      'Midwest Territory Sync',
      '--enrich-records',
      '--enrich-owners',
      '--max-usd',
      '0.50',
      '--api-key',
      'dp_test_csv',
      '--base-url',
      baseUrl,
      '--json',
    ]);
    const enrichSummary = JSON.parse(stdout);
    assert.equal(enrichSummary.status, 'enriched');
    assert.equal(enrichSummary.total_rows, 5);
    assert.equal(enrichSummary.matched_count, 4);
    assert.equal(enrichSummary.unmatched_count, 1);
    assert.equal(enrichSummary.blocklist_excluded_count, 1);
    assert.equal(enrichSummary.eligible_matched_count, 3);
    assert.equal(enrichSummary.records_enriched_count, 3);
    assert.equal(enrichSummary.owner_hits_count, 1);
    assert.equal(enrichSummary.owner_misses_count, 1);
    assert.equal(enrichSummary.spent_usd, 0.12);

    const parsedOut = parseCsvRecords(readFileSync(enrichedCsvPath, 'utf8'));
    assert.equal(parsedOut.records.length, 5);
    const row1 = parsedOut.records.find((r) => r.external_id === 'CRM-1001');
    const row4 = parsedOut.records.find((r) => r.external_id === 'CRM-1004');
    assert.equal(row1.dealport_revenue_basis, 'filed');
    assert.equal(row1.dealport_primary_source_url, 'https://businesssearch.ohiosos.gov/example-1001');
    assert.equal(row1.dealport_owner_email, 'mkowalski@buckeyeclimate.example.com');
    assert.equal(row4.dealport_blocklisted, 'true');
    assert.equal(row4.dealport_blocklist_reason, 'portfolio');
  });

  it('executes Starter 4 (04-watch-webhook-slack-hubspot) E2E: HMAC-SHA256 verification, tamper & replay rejection, deduplication, Slack Block Kit + HubSpot Notes, and Fetch/Lambda/HTTP adapters', async () => {
    slackPayloads = [];
    hubspotNotes = [];

    const secret = 'whsec_dealport_v4_unit_test_secret';
    const sampleRaw = readFileSync(
      join(REPO_ROOT, 'starters/04-watch-webhook-slack-hubspot/examples/sample-watch-event.json')
    );

    // 1. Constant-time signature verification: sha256=<hex>, raw <hex>, timestamped v1, tampered body, wrong secret, and expired timestamp
    const sigSha256 = signDealportWebhookPayload(sampleRaw, secret);
    const sigRaw = signDealportWebhookPayload(sampleRaw, secret, { scheme: 'raw' });
    const nowMs = 1_760_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const sigTimestamped = signDealportWebhookPayload(sampleRaw, secret, {
      timestamp: nowSec - 30,
      scheme: 'timestamped',
    });

    assert.equal(verifyDealportSignature({ rawBody: sampleRaw, signatureHeader: sigSha256, secret }).valid, true);
    assert.equal(verifyDealportSignature({ rawBody: sampleRaw, signatureHeader: sigRaw, secret }).valid, true);
    assert.equal(
      verifyDealportSignature({ rawBody: sampleRaw, signatureHeader: sigTimestamped, secret, nowMs }).valid,
      true
    );

    // Tampered single byte in JSON payload must fail closed
    const tamperedRaw = Buffer.from(sampleRaw.toString('utf8').replace('Elena Kowalski', 'Mallory Tamper'), 'utf8');
    const tamperedCheck = verifyDealportSignature({ rawBody: tamperedRaw, signatureHeader: sigSha256, secret });
    assert.equal(tamperedCheck.valid, false);
    assert.equal(tamperedCheck.reason, 'signature_mismatch');

    // Wrong secret, malformed digest, and expired replay window
    assert.equal(
      verifyDealportSignature({ rawBody: sampleRaw, signatureHeader: sigSha256, secret: 'whsec_wrong' }).valid,
      false
    );
    assert.equal(
      verifyDealportSignature({ rawBody: sampleRaw, signatureHeader: 'sha256=not-hex', secret }).reason,
      'malformed_signature'
    );
    const expiredSig = signDealportWebhookPayload(sampleRaw, secret, {
      timestamp: nowSec - 900,
      scheme: 'timestamped',
    });
    assert.equal(
      verifyDealportSignature({ rawBody: sampleRaw, signatureHeader: expiredSig, secret, toleranceSec: 300, nowMs })
        .reason,
      'timestamp_expired'
    );

    // 2. End-to-end processor: Slack Block Kit + HubSpot CRM Timeline Note routing + persistent JSONL deduplication
    const dedupePath = join(tempDir, 'seen-deliveries.jsonl');
    const processor = createWatchWebhookProcessor({
      webhookSecret: secret,
      slackWebhookUrl: `${baseUrl}/__slack_webhook`,
      hubspotAccessToken: 'pat_test_hubspot',
      hubspotBaseUrl: baseUrl,
      dedupeStorePath: dedupePath,
    });

    // Reject tampered delivery with HTTP 401 before touching Slack or HubSpot
    const rejectedTamper = await processor.processHttpDelivery({
      method: 'POST',
      rawBody: tamperedRaw,
      headers: { 'x-dealport-signature': sigSha256 },
    });
    assert.equal(rejectedTamper.statusCode, 401);
    assert.equal(slackPayloads.length, 0);
    assert.equal(hubspotNotes.length, 0);

    // First valid delivery routes to Slack + HubSpot
    const firstDelivery = await processor.processHttpDelivery({
      method: 'POST',
      rawBody: sampleRaw,
      headers: { 'x-dealport-signature': sigSha256 },
    });
    assert.equal(firstDelivery.statusCode, 200);
    assert.equal(firstDelivery.body.ok, true);
    assert.equal(firstDelivery.body.duplicate, false);
    assert.equal(firstDelivery.body.changes_count, 3);
    assert.equal(firstDelivery.body.slack.delivered, true);
    assert.equal(firstDelivery.body.hubspot.synced_companies_count, 1);
    assert.equal(firstDelivery.body.hubspot.skipped_unmatched_count, 1);

    // Verify Slack Block Kit structure & primary filing citations
    assert.equal(slackPayloads.length, 1);
    const slackCard = slackPayloads[0];
    assert.equal(slackCard.blocks[0].type, 'header');
    const sectionTexts = slackCard.blocks
      .filter((b) => b.type === 'section')
      .map((b) => b.text.text)
      .join('\n');
    assert.match(sectionTexts, /\[LEADERSHIP\]/);
    assert.match(sectionTexts, /\[LICENSE\]/);
    assert.match(sectionTexts, /\[FILING\]/);
    assert.match(sectionTexts, /\[basis: filed\]/);
    assert.match(sectionTexts, /https:\/\/businesssearch\.ohiosos\.gov\/example-1001/);

    // Verify HubSpot CRM Note payload & Company association (typeId 190)
    assert.equal(hubspotNotes.length, 1);
    assert.equal(hubspotNotes[0].associations[0].to.id, 'hs_comp_1001');
    assert.equal(hubspotNotes[0].associations[0].types[0].associationTypeId, 190);
    assert.match(hubspotNotes[0].properties.hs_note_body, /Elena Kowalski/);

    // Duplicate retry (including across a restarted processor loading dedupeStorePath) skips Slack & HubSpot
    const restartedProcessor = createWatchWebhookProcessor({
      webhookSecret: secret,
      slackWebhookUrl: `${baseUrl}/__slack_webhook`,
      hubspotAccessToken: 'pat_test_hubspot',
      hubspotBaseUrl: baseUrl,
      dedupeStorePath: dedupePath,
    });
    const duplicateRetry = await restartedProcessor.processHttpDelivery({
      method: 'POST',
      rawBody: sampleRaw,
      headers: { 'x-dealport-signature': sigSha256 },
    });
    assert.equal(duplicateRetry.statusCode, 200);
    assert.equal(duplicateRetry.body.duplicate, true);
    assert.equal(slackPayloads.length, 1);
    assert.equal(hubspotNotes.length, 1);

    // 3. Multi-runtime serverless & HTTP server adapters (Fetch / Cloudflare Workers, AWS Lambda base64, Node HTTP, and $0.00 --poll-days)
    const fetchHandler = createFetchHandler({ webhookSecret: secret });
    const healthRes = await fetchHandler(new Request('https://worker.example.com/health', { method: 'GET' }));
    assert.equal(healthRes.status, 200);

    const customPayload = Buffer.from(
      JSON.stringify({
        delivery_id: 'dlv_edge_002',
        project_name: 'Edge Router Test',
        changes: [
          {
            company_id: UUID_BUCKEYE,
            company_name: 'Buckeye Climate Control LLC',
            signal_category: 'filing',
            summary: 'Annual report filed.',
            basis: 'filed',
            source: { name: 'Ohio SOS', url: 'https://businesssearch.ohiosos.gov/example-1001' },
          },
        ],
      }),
      'utf8'
    );
    const edgeSig = signDealportWebhookPayload(customPayload, secret);
    const edgeRes = await fetchHandler(
      new Request('https://worker.example.com/webhooks/dealport', {
        method: 'POST',
        headers: { 'X-Dealport-Signature': edgeSig, 'Content-Type': 'application/json' },
        body: customPayload,
      })
    );
    assert.equal(edgeRes.status, 200);
    const edgeJson = await edgeRes.json();
    assert.equal(edgeJson.changes_count, 1);

    // AWS Lambda base64-encoded body verification
    const lambdaHandler = createLambdaHandler({ webhookSecret: secret });
    const lambdaOut = await lambdaHandler({
      requestContext: { http: { method: 'POST' } },
      rawPath: '/webhooks/dealport',
      isBase64Encoded: true,
      headers: { 'x-dealport-signature': edgeSig },
      body: customPayload.toString('base64'),
    });
    assert.equal(lambdaOut.statusCode, 200);
    assert.equal(JSON.parse(lambdaOut.body).ok, true);

    // Standalone Node HTTP server check
    const watchServer = createWatchWebhookServer({ webhookSecret: secret });
    await new Promise((r) => watchServer.listen(0, '127.0.0.1', r));
    const watchUrl = `http://127.0.0.1:${watchServer.address().port}`;
    try {
      const badHttp = await fetch(`${watchUrl}/webhooks/dealport`, {
        method: 'POST',
        headers: { 'X-Dealport-Signature': 'sha256=0000' },
        body: customPayload,
      });
      assert.equal(badHttp.status, 401);

      const goodHttp = await fetch(`${watchUrl}/webhooks/dealport`, {
        method: 'POST',
        headers: { 'X-Dealport-Signature': edgeSig },
        body: customPayload,
      });
      assert.equal(goodHttp.status, 200);
    } finally {
      await new Promise((r) => watchServer.close(r));
    }

    // $0.00 `pollWhatChangedAndRoute` pull mode + CLI `--simulate`
    const pollRes = await pollWhatChangedAndRoute({
      days: 7,
      apiKey: 'dp_test_watch',
      baseUrl,
      slackWebhookUrl: `${baseUrl}/__slack_webhook`,
    });
    assert.equal(pollRes.ok, true);
    assert.equal(pollRes.cost_usd, 0);
    assert.equal(pollRes.changes_count, 1);

    const { stdout: simOut } = await execFileAsync(process.execPath, [
      join(REPO_ROOT, 'starters/04-watch-webhook-slack-hubspot/index.mjs'),
      '--simulate',
      '--json',
    ]);
    assert.equal(JSON.parse(simOut).ok, true);
    assert.ok(buildWatchSlackBlocks({ project_name: 'Empty', window_days: 7, event_type: 'test', delivery_id: 'd1', changes: [] }).blocks.length >= 4);
  });

  it('executes Python 3.10+ multi-agent starters (`python/` and companion scripts) in both keyless `--demo` and authenticated modes', async () => {
    // 1. Keyless `--demo` mode with ZERO API key
    const keylessEnv = {
      PATH: process.env.PATH,
      DP_API_URL: baseUrl,
      DP_CONFIG_DIR: join(tempDir, 'empty-config-dir'),
    };

    const pyDemoPe = await execFileAsync(
      'python3',
      [join(REPO_ROOT, 'python/pe_buybox_agent.py'), '--demo', '--state', 'OH', '--json'],
      { env: keylessEnv }
    );
    const parsedDemoPe = JSON.parse(pyDemoPe.stdout);
    assert.equal(parsedDemoPe.status, 'demo_keyless_mcp_preview');
    assert.equal(parsedDemoPe.matching_count, 4156);
    assert.equal(parsedDemoPe.spent_usd, 0);

    const pyDemoCre = await execFileAsync(
      'python3',
      [join(REPO_ROOT, 'python/cre_maturity_radar.py'), '--demo', '--state', 'NY', '--json'],
      { env: keylessEnv }
    );
    assert.equal(JSON.parse(pyDemoCre.stdout).status, 'demo_keyless_mcp_preview');

    const pyDemoCsv = await execFileAsync(
      'python3',
      [join(REPO_ROOT, 'python/crm_csv_enricher.py'), '--demo', '--json'],
      { env: keylessEnv }
    );
    assert.equal(JSON.parse(pyDemoCsv.stdout).status, 'demo_keyless_csv_plan');

    // 2. Authenticated runs across both `python/` and `starters/*/*.py`
    const pyEnv = { ...process.env, DP_API_KEY: 'dp_test_py', DP_API_URL: baseUrl };

    const pePy = await execFileAsync(
      'python3',
      [join(REPO_ROOT, 'starters/pe-buybox-agent/pe_buybox_agent.py'), '--preview-only', '--state', 'OH', '--json'],
      { env: pyEnv }
    );
    assert.equal(JSON.parse(pePy.stdout).matching_count, 842);

    const crePy = await execFileAsync(
      'python3',
      [join(REPO_ROOT, 'starters/cre-loan-maturity-radar/cre_radar.py'), '--borough', 'BK', '--json'],
      { env: pyEnv }
    );
    assert.equal(JSON.parse(crePy.stdout).quote.quoted_only, true);

    const pyCsvOut = join(tempDir, 'py-enriched.csv');
    const csvPy = await execFileAsync(
      'python3',
      [
        join(REPO_ROOT, 'starters/crm-csv-enricher/crm_csv_enricher.py'),
        '--input',
        join(REPO_ROOT, 'starters/crm-csv-enricher/examples/sample-targets.csv'),
        '--output',
        pyCsvOut,
        '--json',
      ],
      { env: pyEnv }
    );
    assert.equal(JSON.parse(csvPy.stdout).matched, 4);

    const weeklyMd = join(tempDir, 'weekly-radar.md');
    const weeklyPy = await execFileAsync(
      'python3',
      [join(REPO_ROOT, 'python/weekly_buybox_radar.py'), '--state', 'OH', '--limit', '2', '--out-md', weeklyMd, '--json'],
      { env: pyEnv }
    );
    const parsedWeekly = JSON.parse(weeklyPy.stdout);
    assert.equal(parsedWeekly.status, 'completed');
    assert.equal(parsedWeekly.market_records_matching, 152);
    assert.equal(parsedWeekly.watch_changes.length, 1);
  });

  it('executes Starter 5 (05-llc-parcel-and-filings-unmasker) in Node.js 20+ & Python 3.10+: keyless $0.00 preview_market_records, 50-state parcels, LLC unmasking, warm paths, Project sync & --max-spend-usd caps', async () => {
    recordedRequests = [];
    const emptyCfg = join(tempDir, 'starter05-no-creds');
    const keylessEnv = { PATH: process.env.PATH, DP_API_URL: baseUrl, DP_CONFIG_DIR: emptyCfg };

    // 1. Keyless $0.00 `--preview` in Node CLI and Python CLI (zero DP_API_KEY)
    const { stdout: nodePrevOut } = await execFileAsync(
      process.execPath,
      [
        join(REPO_ROOT, 'starters/05-llc-parcel-and-filings-unmasker/index.mjs'),
        '--preview',
        '--state',
        'OH',
        '--record-type',
        'contract',
        '--json',
      ],
      { env: keylessEnv }
    );
    const nodePreview = JSON.parse(nodePrevOut);
    assert.equal(nodePreview.status, 'preview_only');
    assert.equal(nodePreview.keyless, true);
    assert.equal(nodePreview.spent_usd, 0);
    assert.equal(nodePreview.signal_discovery.market_records_matching, 152);
    assert.equal(nodePreview.signal_discovery.by_record_type.contract, 46);
    assert.equal(nodePreview.signal_discovery.companies_matching, 4156);
    assert.match(nodePreview.markdown, /Dealport Origination Brief/);

    const { stdout: pyPrevOut } = await execFileAsync(
      'python3',
      [join(REPO_ROOT, 'python/05_llc_parcel_unmasker.py'), '--preview', '--state', 'OH', '--json'],
      { env: keylessEnv }
    );
    const pyPreview = JSON.parse(pyPrevOut);
    assert.equal(pyPreview.status, 'preview_only');
    assert.equal(pyPreview.keyless, true);
    assert.equal(pyPreview.spent_usd, 0);
    assert.equal(pyPreview.signal_discovery.market_records_matching, 152);

    // 2. Paid mode without --max-spend-usd must fail closed before making network requests
    recordedRequests = [];
    await assert.rejects(
      () =>
        runLlcParcelFilingsUnmasker({
          apiKey: 'dp_test_05',
          baseUrl,
          state: 'OH',
        }),
      /Explicit --max-spend-usd <cap> is required/
    );
    assert.equal(recordedRequests.length, 0);

    // 3. Full authenticated 3-step run (search_market_records + lookup_property + resolve_llc_owner + find_connection + create_project + add_to_project + annotate_companies)
    const briefMdPath = join(tempDir, 'starter05-brief.md');
    const briefJsonPath = join(tempDir, 'starter05-brief.json');
    const fullRun = await runLlcParcelFilingsUnmasker({
      apiKey: 'dp_test_05',
      baseUrl,
      state: 'OH',
      recordType: 'contract',
      limit: 3,
      parcels: [{ address: '99999 Nonexistent Way', city: 'Columbus', state: 'OH' }],
      findOwners: true,
      projectName: 'Ohio LMM Contracts & Parcels',
      maxSpendUsd: 0.85,
      outMdPath: briefMdPath,
      outJsonPath: briefJsonPath,
    });

    assert.equal(fullRun.status, 'completed');
    assert.equal(fullRun.blocklist_excluded_count, 1, 'Blocklisted UCC filing entity must be skipped');
    assert.equal(fullRun.parcels_resolved_count, 2, '2 parcel hits + 1 nonexistent miss ($0.00)');
    assert.equal(fullRun.principals_unmasked_count, 1, 'Broad Street LLC hit ($0.09) + Dallas LLC miss ($0.00) + Riverfront owner miss ($0.00)');
    assert.equal(fullRun.warm_connections_count, 1, 'Elena Morales warm alumni path ($0.02)');
    assert.equal(fullRun.project.project_id, UUID_PROJECT);
    assert.equal(fullRun.project.companies_added, 2);
    assert.equal(fullRun.project.parcels_added, 2);
    assert.ok(fullRun.project.annotations_saved >= 2);
    // Spend: 0.03 (3 market records) + 0.06 (2 parcel hits, 1 miss) + 0.09 (1 LLC hit, 1 miss) + 0.00 (find_owner miss) + 0.02 (1 warm connection hit, 1 miss) = 0.20
    assert.equal(fullRun.spent_usd, 0.2);

    const savedBriefMd = readFileSync(briefMdPath, 'utf8');
    assert.match(savedBriefMd, /Elena Morales/);
    assert.match(savedBriefMd, /Assessed \$2,850,000/);
    assert.match(savedBriefMd, /Ohio State Engineering Alumni/);
    assert.equal(JSON.parse(readFileSync(briefJsonPath, 'utf8')).spent_usd, 0.2);
    assert.ok(existsSync(DEFAULT_SAMPLE_PARCELS_CSV));

    // 4. Tight `--max-spend-usd 0.08` halts cleanly before $0.09 LLC unmasking
    const tightRun = await runLlcParcelFilingsUnmasker({
      apiKey: 'dp_test_05',
      baseUrl,
      state: 'OH',
      limit: 2,
      maxSpendUsd: 0.08,
    });
    assert.equal(tightRun.budget_halted, true);
    assert.ok(tightRun.spent_usd <= 0.08);
    assert.equal(tightRun.principals_unmasked_count, 0);

    // 5. Python CLI full authenticated Starter 05 run
    const pyBriefMd = join(tempDir, 'py-starter05.md');
    const { stdout: pyFullOut } = await execFileAsync('python3', [
      join(REPO_ROOT, 'python/05_llc_parcel_unmasker.py'),
      '--state',
      'OH',
      '--record-type',
      'contract',
      '--limit',
      '3',
      '--find-owners',
      '--project',
      'Python Ohio LMM Unmasker',
      '--max-spend-usd',
      '0.85',
      '--out-md',
      pyBriefMd,
      '--api-key',
      'dp_test_py_05',
      '--base-url',
      baseUrl,
      '--json',
    ]);
    const pyFull = JSON.parse(pyFullOut);
    assert.equal(pyFull.status, 'completed');
    assert.equal(pyFull.principals_unmasked_count, 1);
    assert.equal(pyFull.warm_connections_count, 1);
    assert.equal(pyFull.spent_usd, 0.2);
  });

  it('executes Starter 6 (06-founder-succession-and-site-screener) in Node.js 20+ & Python 3.10+: founded_before=2006, exclude_franchises=true, rec_hir_* & rec_nws_* signals, $0.00 include_site=1 screening, 50-state parcels & LLC principal resolution', async () => {
    // 0. Deterministic unit checks on sector query mapping, role-mailbox filtering & site_intelligence normalization
    assert.deepEqual(resolveSuccessionQueryFilters('precision machining').naics, ['3327', '3335']);
    assert.deepEqual(resolveSuccessionQueryFilters('commercial HVAC').naics, ['2382', '238']);
    assert.equal(isRoleMailbox('info@precision-example.com'), true);
    assert.equal(isRoleMailbox('sales@precision-example.com'), true);
    assert.equal(isRoleMailbox('emorales@broadstreet.example.com'), false);
    const normSite = summarizeSiteIntelligence({
      elevation_m: 242,
      facility_footprint_sqft: 48000,
      flood_zone: 'X',
      in_floodplain: false,
      nearest_superfund_m: 3400,
      open_lust_1km_count: 0,
      nearest_substation_m: 620,
      nearest_substation_kv: 138,
      measurements: {
        usgs_elevation_m: { value: 242, status: 'ok', source_url: 'https://epqs.nationalmap.gov/v1/json' },
      },
    });
    assert.equal(normSite.available, true);
    assert.equal(normSite.elevation_ft, 794);
    assert.equal(normSite.environmental_flag, 'clear');
    assert.match(normSite.summary_line, /48,000 sqft footprint/);
    assert.match(normSite.summary_line, /USGS 242m/);
    assert.match(normSite.summary_line, /FEMA X/);
    assert.match(normSite.summary_line, /Substation 0\.6km \(138kV\)/);

    // 1. Keyless $0.00 `--demo` in Node CLI and Python CLI (zero API key)
    recordedRequests = [];
    const emptyCfg = join(tempDir, 'starter06-no-creds');
    const keylessEnv = { PATH: process.env.PATH, DP_API_URL: baseUrl, DP_CONFIG_DIR: emptyCfg };

    const { stdout: nodeDemoOut } = await execFileAsync(
      process.execPath,
      [
        join(REPO_ROOT, 'starters/06-founder-succession-and-site-screener/index.mjs'),
        '--demo',
        '--state',
        'OH',
        '--query',
        'precision machining',
        '--founded-before',
        '2006',
        '--json',
      ],
      { env: keylessEnv }
    );
    const nodeDemo = JSON.parse(nodeDemoOut);
    assert.equal(nodeDemo.status, 'preview_only');
    assert.equal(nodeDemo.keyless, true);
    assert.equal(nodeDemo.spent_usd, 0);
    assert.equal(nodeDemo.stage1_succession_sizing.companies_matching, 10);
    assert.equal(nodeDemo.stage1_succession_sizing.founded_before, 2006);
    assert.equal(nodeDemo.stage1_succession_sizing.exclude_franchises, true);
    assert.equal(nodeDemo.stage2_open_web_signals.hiring_signals_matching, 11);
    assert.equal(nodeDemo.stage2_open_web_signals.news_signals_matching, 205);
    assert.equal(nodeDemo.stage2_open_web_signals.sample_hiring_signals[0].id, 'rec_hir_oh_001');
    assert.equal(nodeDemo.stage2_open_web_signals.sample_news_signals[0].id, 'rec_nws_oh_001');

    const { stdout: pyDemoOut } = await execFileAsync(
      'python3',
      [
        join(REPO_ROOT, 'python/06_founder_succession_site_screener.py'),
        '--demo',
        '--state',
        'OH',
        '--query',
        'precision machining',
        '--json',
      ],
      { env: keylessEnv }
    );
    const pyDemo06 = JSON.parse(pyDemoOut);
    assert.equal(pyDemo06.status, 'preview_only');
    assert.equal(pyDemo06.keyless, true);
    assert.equal(pyDemo06.spent_usd, 0);
    assert.equal(pyDemo06.stage1_succession_sizing.companies_matching, 10);
    assert.equal(pyDemo06.stage2_open_web_signals.hiring_signals_matching, 11);
    assert.equal(pyDemo06.stage2_open_web_signals.news_signals_matching, 205);

    // 2. Paid mode without --max-spend-usd fails closed before making network requests
    recordedRequests = [];
    await assert.rejects(
      () =>
        runFounderSuccessionSiteScreener({
          apiKey: 'dp_test_06',
          baseUrl,
          state: 'OH',
        }),
      /Explicit --max-spend-usd <cap> is required/
    );
    assert.equal(recordedRequests.length, 0);

    // 3. Full 4-stage authenticated Node run using DEALPORT_API_KEY env var (`?include_site=1` + 50-state parcel + LLC unmask + Project sync)
    recordedRequests = [];
    const md06Path = join(tempDir, 'starter06-brief.md');
    const json06Path = join(tempDir, 'starter06-brief.json');
    const full06 = await runFounderSuccessionSiteScreener({
      env: { DEALPORT_API_KEY: 'dp_test_env_06', DP_API_URL: baseUrl, DP_CONFIG_DIR: emptyCfg },
      baseUrl,
      state: 'OH',
      query: 'commercial HVAC',
      foundedBefore: 2006,
      excludeFranchises: true,
      limit: 3,
      sites: [{ address: '99999 Nonexistent Way', city: 'Columbus', state: 'OH' }],
      projectName: 'Ohio 20+ Yr Succession & Facility Screen',
      maxSpendUsd: 0.65,
      outMdPath: md06Path,
      outJsonPath: json06Path,
    });

    assert.equal(full06.status, 'completed');
    assert.equal(full06.stage1_succession_sizing.companies_matching, 24);
    assert.equal(full06.blocklist_excluded_count, 1, 'Blocklisted company must be skipped before Record read');
    assert.equal(full06.sites_screened_count, 2, '2 non-blocklisted companies screened via ?include_site=1 ($0.00 site intel)');
    assert.equal(full06.parcels_resolved_count, 2, '2 parcel hits + 1 nonexistent parcel miss ($0.00)');
    assert.equal(full06.principals_resolved_count, 1, 'Broad Street LLC hit ($0.09) + Dallas LLC miss ($0.00) + Riverfront find_owner miss ($0.00)');
    assert.equal(full06.project.project_id, UUID_PROJECT);
    assert.equal(full06.project.companies_added, 2);
    assert.equal(full06.project.parcels_added, 2);
    // Spend: 0.03 (search_companies 3 rows) + 0.02 (2 get_record?include_site=1) + 0.06 (2 parcel hits, 1 miss) + 0.09 (1 LLC hit, 1 LLC miss, 1 find_owner miss) = 0.20
    assert.equal(full06.spent_usd, 0.2);

    const includeSiteReq = recordedRequests.find(
      (r) => r.pathname === `/api/v1/records/${UUID_BUCKEYE}` && r.query.include_site === '1'
    );
    assert.ok(includeSiteReq, 'Expected GET /api/v1/records/{id}?include_site=1 request');
    const previewGetReq = recordedRequests.find(
      (r) =>
        r.pathname === '/api/v1/companies/preview' &&
        r.method === 'GET' &&
        r.query.founded_before === '2006' &&
        r.query.exclude_franchises === '1'
    );
    assert.ok(previewGetReq, 'Expected GET /api/v1/companies/preview with founded_before=2006 & exclude_franchises=1');

    const savedMd06 = readFileSync(md06Path, 'utf8');
    assert.match(savedMd06, /USGS 242m/);
    assert.match(savedMd06, /FEMA X/);
    assert.match(savedMd06, /Elena Morales/);
    assert.match(savedMd06, /Transparent Itemized Plain-USD Spend Summary/);
    assert.equal(JSON.parse(readFileSync(json06Path, 'utf8')).spent_usd, 0.2);
    assert.ok(existsSync(DEFAULT_SAMPLE_SITES_CSV));

    // 4. MCP `viaMcp: true` (`get_record` with `include_site: true`) & tight `--max-spend-usd 0.04` budget halt
    const mcpSiteRun = await runFounderSuccessionSiteScreener({
      apiKey: 'dp_test_06_mcp',
      baseUrl,
      state: 'OH',
      companyIds: [UUID_BUCKEYE],
      skipCompanySearch: true,
      viaMcp: true,
      maxSpendUsd: 0.2,
    });
    assert.equal(mcpSiteRun.sites_screened_count, 1);
    assert.equal(mcpSiteRun.candidates[0].site_screening.flood_zone, 'X');

    const tight06 = await runFounderSuccessionSiteScreener({
      apiKey: 'dp_test_06_tight',
      baseUrl,
      state: 'OH',
      limit: 2,
      maxSpendUsd: 0.04,
    });
    assert.equal(tight06.budget_halted, true);
    assert.ok(tight06.spent_usd <= 0.04);

    // 5. Python CLI full authenticated Starter 06 run via DEALPORT_API_KEY env var
    const pyMd06 = join(tempDir, 'py-starter06.md');
    const { stdout: pyFull06Out } = await execFileAsync(
      'python3',
      [
        join(REPO_ROOT, 'starters/06-founder-succession-and-site-screener/founder_succession_screener.py'),
        '--state',
        'OH',
        '--query',
        'commercial HVAC',
        '--founded-before',
        '2006',
        '--limit',
        '3',
        '--project',
        'Python Ohio Succession',
        '--max-spend-usd',
        '0.65',
        '--out-md',
        pyMd06,
        '--base-url',
        baseUrl,
        '--json',
      ],
      { env: { ...process.env, DEALPORT_API_KEY: 'dp_test_py_06', DP_API_KEY: '', DP_API_URL: baseUrl } }
    );
    const pyFull06 = JSON.parse(pyFull06Out);
    assert.equal(pyFull06.status, 'completed');
    assert.equal(pyFull06.sites_screened_count, 2);
    assert.equal(pyFull06.parcels_resolved_count, 2);
    assert.equal(pyFull06.principals_resolved_count, 1);
    assert.equal(pyFull06.spent_usd, 0.2);
  });

  it('validates notebooks/*.ipynb nbformat v4 JSON schema, Open in Colab badges, pre-executed live outputs, and Python AST syntax', async () => {
    const expectedNotebooks = [
      '01_market_sizing_and_llc_unmasking.ipynb',
      '02_smb_rl_data_licensing_sourcing.ipynb',
      '03_founder_succession_and_facility_screening.ipynb',
    ];
    const readmeText = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');

    for (const fileName of expectedNotebooks) {
      const nbPath = join(REPO_ROOT, 'notebooks', fileName);
      assert.equal(existsSync(nbPath), true, `Missing notebook: notebooks/${fileName}`);

      const colabUrl = `https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/${fileName}`;
      assert.equal(readmeText.includes(colabUrl), true, `README.md must link to Colab URL ${colabUrl}`);
      assert.equal(
        readmeText.includes('https://colab.research.google.com/assets/colab-badge.svg'),
        true,
        'README.md must include Open in Colab badge SVG'
      );

      const nb = JSON.parse(readFileSync(nbPath, 'utf8'));
      assert.equal(nb.nbformat, 4, `${fileName} must use nbformat 4`);
      assert.ok(Number.isInteger(nb.nbformat_minor) && nb.nbformat_minor >= 4, `${fileName} must have nbformat_minor >= 4`);
      assert.equal(typeof nb.metadata, 'object');
      assert.equal(nb.metadata?.kernelspec?.language, 'python');
      assert.equal(nb.metadata?.colab?.name, fileName);
      assert.equal(Array.isArray(nb.cells), true);
      assert.ok(nb.cells.length >= 8, `${fileName} should contain >= 8 structured markdown/code cells`);

      const cellIds = new Set();
      let executedCodeCells = 0;
      let displayTableCount = 0;

      // Top cell must contain the Open in Colab badge pointing to this exact notebook
      assert.equal(nb.cells[0].cell_type, 'markdown');
      const introText = nb.cells[0].source.join('');
      assert.equal(introText.includes(colabUrl), true, `${fileName} first cell must link to ${colabUrl}`);
      assert.equal(
        introText.includes('https://colab.research.google.com/assets/colab-badge.svg'),
        true,
        `${fileName} first cell must render colab-badge.svg`
      );

      for (const cell of nb.cells) {
        assert.equal(typeof cell.id, 'string');
        assert.ok(cell.id.length >= 3);
        assert.equal(cellIds.has(cell.id), false, `Duplicate cell id ${cell.id} in ${fileName}`);
        cellIds.add(cell.id);
        assert.ok(cell.cell_type === 'markdown' || cell.cell_type === 'code');
        assert.equal(typeof cell.metadata, 'object');
        assert.equal(Array.isArray(cell.source), true);
        assert.ok(cell.source.length >= 1);

        if (cell.cell_type === 'code') {
          assert.ok(Number.isInteger(cell.execution_count) && cell.execution_count >= 1, `Code cell ${cell.id} must be pre-executed`);
          assert.equal(Array.isArray(cell.outputs), true);
          assert.ok(cell.outputs.length >= 1, `Pre-executed code cell ${cell.id} must have saved outputs`);
          executedCodeCells += 1;

          for (const out of cell.outputs) {
            assert.notEqual(out.output_type, 'error', `Notebook ${fileName} cell ${cell.id} contains an error output`);
            if (out.output_type === 'display_data' || out.output_type === 'execute_result') {
              assert.equal(typeof out.data, 'object');
              if (out.data['text/html'] || out.data['text/markdown']) {
                displayTableCount += 1;
              }
            } else if (out.output_type === 'stream') {
              assert.equal(typeof out.name, 'string');
              assert.equal(Array.isArray(out.text), true);
            }
          }
        }
      }

      assert.ok(executedCodeCells >= 5, `${fileName} must have >= 5 pre-executed code cells`);
      assert.ok(displayTableCount >= 3, `${fileName} must include >= 3 rendered live summary tables`);
    }

    // Verify all code cells across both notebooks parse cleanly under Python 3 AST
    await execFileAsync('python3', [
      '-c',
      [
        'import ast, json, pathlib',
        'root = pathlib.Path(r"' + join(REPO_ROOT, 'notebooks').replaceAll('\\', '\\\\') + '")',
        'for p in sorted(root.glob("*.ipynb")):',
        '    nb = json.loads(p.read_text(encoding="utf-8"))',
        '    for c in nb["cells"]:',
        '        if c["cell_type"] == "code":',
        '            src = "\\n".join(l.rstrip("\\n") for l in c["source"] if not l.lstrip().startswith("!"))',
        '            ast.parse(src, filename=f"{p.name}:{c[\'id\']}")',
      ].join('\n'),
    ]);
  });

  it('enforces Dealport V4 vocabulary, zero retired terms, zero em-dashes, and zero real PII/secrets across all files', () => {
    const walkFiles = (dir) => {
      const out = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else if (!entry.name.endsWith('.pyc')) out.push(full);
      }
      return out;
    };

    const exactForbidden = [['Deal', 'Port'].join(''), '\u2014'];
    const caseSensitiveForbidden = [new RegExp(['\\bLi', 'sts\\b'].join(''))];
    const regexForbidden = [
      ['\\bcred', 'its?\\b'].join(''),
      ['\\bwal', 'lets?\\b'].join(''),
      ['\\bwater', 'falls?\\b'].join(''),
      ['\\bwatch', 'lists?\\b'].join(''),
      ['\\bdoss', 'iers?\\b'].join(''),
      ['\\bsc', 'out\\b'].join(''),
      ['\\binstan', 'tly\\b'].join(''),
      ['\\binbox', 'kit\\b'].join(''),
      ['\\bpel', 'ham\\b'].join(''),
      ['\\bfounding\\s+part', 'ner\\b'].join(''),
      ['\\byour\\s+(?:personal\\s+)?ai\\s+ag', 'ent\\b'].join(''),
      ['\\bsales\\s+b', 'ot\\b'].join(''),
      ['\\bguaran', 'tee(?:d|s)?\\b'].join(''),
      ['/settings/', 'api\\b'].join(''),
      ['\\$0\\.', '25'].join(''),
      ['dp_live_[A-Za-z0-9]{12,}', ''].join(''),
      ['ghp_[A-Za-z0-9]{20,}', ''].join(''),
      ['sk-[A-Za-z0-9]{20,}', ''].join(''),
    ].map((pat) => new RegExp(pat, 'i'));

    const allFiles = walkFiles(REPO_ROOT);
    assert.ok(allFiles.length >= 30, `Expected >=30 repository files, found ${allFiles.length}`);

    for (const filePath of allFiles) {
      const rel = relative(REPO_ROOT, filePath).replaceAll('\\', '/');
      if (rel.endsWith('package-lock.json')) continue;
      const content = readFileSync(filePath, 'utf8');

      for (const exact of exactForbidden) {
        assert.equal(
          content.includes(exact),
          false,
          `Forbidden sequence (${exact === '\u2014' ? 'em-dash' : exact}) found in ${rel}`
        );
      }
      for (const csRegex of caseSensitiveForbidden) {
        assert.equal(csRegex.test(content), false, `Forbidden retired word (${csRegex}) found in ${rel}`);
      }
      for (const regex of regexForbidden) {
        assert.equal(regex.test(content), false, `Forbidden retired V4 term or secret (${regex}) found in ${rel}`);
      }
    }
  });
});
