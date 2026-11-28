#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dealport, DealportError, MCP_SERVER_URL } from 'dealport';
import { dispatchToolCall } from 'dealport/tools';
import {
  BudgetTracker,
  buildBlocklistIndex,
  formatUsd,
  parseCliArgs,
  toList,
  toOptionalNumber,
} from '../../shared/args.mjs';
import { buildAgentTooling, createGuardedDispatcher, runAutonomousLlmBuyboxLoop } from './llm-agent.mjs';

const STARTER_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLAYBOOK_PATH = resolve(STARTER_DIR, 'playbooks', 'commercial-hvac.json');

export { buildAgentTooling, createGuardedDispatcher, runAutonomousLlmBuyboxLoop };

export function loadPlaybook(playbookPath = DEFAULT_PLAYBOOK_PATH) {
  const resolvedPath = resolve(process.cwd(), playbookPath);
  const parsed = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !parsed.name) {
    throw new Error(`Invalid Playbook JSON at ${resolvedPath}`);
  }
  return parsed;
}

export function fetchCompanyPages(client, input) {
  return dispatchToolCall(client, 'fetch_company_pages', input);
}

export function listBlocklist(client, params = {}) {
  return dispatchToolCall(client, 'list_blocklist', params);
}

/**
 * Deterministic zero-LLM Playbook rubric scorer (0-100) preserving `filed` | `observed` | `estimate`
 * basis markers and primary public-filing URLs.
 */
export function scoreCandidateWithPlaybook({ summary, record, pagesItem, playbook, filters }) {
  const weights = {
    independence: 20,
    employee_band: 20,
    revenue_band: 20,
    citation_basis: 20,
    website_fit: 20,
    ...(playbook.weights || {}),
  };

  const facts = Array.isArray(record?.facts) ? record.facts : [];
  const revenueFact = facts.find((f) => f.kind === 'revenue');
  const employeeFact = facts.find((f) => f.kind === 'employees');

  const revenueVal = Number(revenueFact?.value ?? summary?.revenue?.value ?? 0) || null;
  const revenueBasis = revenueFact?.basis ?? summary?.revenue?.basis ?? 'unknown';
  const employeeVal = Number(employeeFact?.value ?? summary?.employees?.value ?? 0) || null;
  const employeeBasis = employeeFact?.basis ?? summary?.employees?.basis ?? 'unknown';

  const citations = new Set();
  for (const fact of facts) {
    if (fact?.source?.url) citations.add(fact.source.url);
  }
  for (const src of record?.sources || []) {
    if (src?.url) citations.add(src.url);
  }

  let score = 0;
  const notes = [];

  // 1. Independence check
  const isConsolidated = Boolean(summary?.portfolio && summary.portfolio.businesses > 1);
  if (!isConsolidated) {
    score += weights.independence;
    notes.push('independent private operator');
  } else {
    notes.push(`portfolio subsidiary (${summary.portfolio.name})`);
  }

  // 2. Employee headcount band fit
  const minEmp = Number(filters.min_employees ?? filters.minEmployees ?? 0);
  const maxEmp = Number(filters.max_employees ?? filters.maxEmployees ?? Infinity);
  if (employeeVal !== null) {
    if (employeeVal >= minEmp && employeeVal <= maxEmp) {
      score += weights.employee_band;
      notes.push(`${employeeVal} employees [basis: ${employeeBasis}]`);
    } else if (employeeVal >= minEmp * 0.7) {
      score += Math.round(weights.employee_band * 0.5);
      notes.push(`${employeeVal} employees near target band [basis: ${employeeBasis}]`);
    } else {
      notes.push(`${employeeVal} employees outside band [basis: ${employeeBasis}]`);
    }
  }

  // 3. Revenue band fit
  const minRev = Number(filters.min_revenue ?? filters.minRevenue ?? 0);
  const maxRev = Number(filters.max_revenue ?? filters.maxRevenue ?? Infinity);
  if (revenueVal !== null) {
    const revMillions = `$${(revenueVal / 1_000_000).toFixed(1)}M`;
    if (revenueVal >= minRev && revenueVal <= maxRev) {
      score += weights.revenue_band;
      notes.push(`${revMillions} revenue [basis: ${revenueBasis}]`);
    } else if (revenueVal >= minRev * 0.7) {
      score += Math.round(weights.revenue_band * 0.5);
      notes.push(`${revMillions} revenue near band [basis: ${revenueBasis}]`);
    } else {
      notes.push(`${revMillions} revenue outside band [basis: ${revenueBasis}]`);
    }
  }

  // 4. Primary public-filing citation & basis quality (`filed` > `observed` > `estimate`)
  const allBases = new Set([revenueBasis, employeeBasis, ...facts.map((f) => f.basis)].filter(Boolean));
  if (allBases.has('filed') && citations.size > 0) {
    score += weights.citation_basis;
    notes.push(`${citations.size} primary filing source(s)`);
  } else if (allBases.has('observed') && citations.size > 0) {
    score += Math.round(weights.citation_basis * 0.75);
    notes.push(`observed evidence (${citations.size} source URL(s))`);
  } else if (allBases.has('estimate')) {
    score += Math.round(weights.citation_basis * 0.35);
    notes.push('modeled estimate basis');
  }

  // 5. Website Markdown capability & keyword fit
  const markdownBlob = (pagesItem?.pages || [])
    .map((p) => `${p.title || ''} ${p.markdown || ''}`)
    .join(' ')
    .toLowerCase();
  const combinedText = `${record?.summary || ''} ${markdownBlob}`.toLowerCase();

  const matchedPositive = (playbook.positive_keywords || []).filter((kw) =>
    combinedText.includes(String(kw).toLowerCase())
  );
  const matchedNegative = (playbook.negative_keywords || []).filter((kw) =>
    combinedText.includes(String(kw).toLowerCase())
  );

  if (matchedPositive.length >= 3) {
    score += weights.website_fit;
  } else if (matchedPositive.length >= 1) {
    score += Math.round((weights.website_fit * matchedPositive.length) / 3);
  }
  if (matchedPositive.length > 0) {
    notes.push(`capabilities: ${matchedPositive.slice(0, 4).join(', ')}`);
  }

  if (matchedNegative.length > 0) {
    score = Math.max(0, score - matchedNegative.length * 15);
    notes.push(`red flags: ${matchedNegative.join(', ')}`);
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const thresholds = { priority: 80, qualified: 65, watch: 45, ...(playbook.verdict_thresholds || {}) };
  const verdict =
    finalScore >= thresholds.priority
      ? 'priority'
      : finalScore >= thresholds.qualified
        ? 'qualified'
        : finalScore >= thresholds.watch
          ? 'watch'
          : 'pass';

  const citationList = [...citations];
  const citationSuffix = citationList.length > 0 ? ` Sources: ${citationList.slice(0, 2).join(', ')}` : '';
  const rationale = `${notes.join('; ')}.${citationSuffix}`;

  return {
    score: finalScore,
    verdict,
    rationale,
    basis_summary: {
      revenue_usd: revenueVal,
      revenue_basis: revenueBasis,
      employees: employeeVal,
      employees_basis: employeeBasis,
    },
    citations: citationList,
  };
}

/**
 * Probes live `/api/v1/health` and `/api/mcp` (`tools/list`) when `--preview-only` is executed
 * without a configured workspace API key, verifying real-world wire shapes for $0.00.
 */
async function probeKeylessPreviewSurface(client, filters) {
  const health = await client.health();
  const mcpUrl = client.baseUrl === 'https://app.dealport.com' ? MCP_SERVER_URL : `${client.baseUrl}/api/mcp`;
  let mcpPreviewToolVerified = false;

  try {
    const mcpRes = await client.fetchImpl(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    if (mcpRes.ok) {
      const mcpJson = await mcpRes.json();
      const tools = mcpJson?.result?.tools || [];
      mcpPreviewToolVerified = tools.some((t) => t.name === 'preview_companies');
    }
  } catch {
    mcpPreviewToolVerified = false;
  }

  return {
    status: 'auth_required_for_workspace_preview',
    cost_usd: 0,
    filters,
    health_status: health?.status || 'unknown',
    mcp_preview_tool_verified: mcpPreviewToolVerified,
    setup_url: 'https://app.dealport.com/connect?tab=keys',
    message:
      'Dealport API and MCP surfaces are online ($0.00). Authenticate with `npx dealport login --key dp_live_...` ($5.00 free starting balance at https://app.dealport.com/connect?tab=keys) to size this buy-box.',
  };
}

export async function runPeBuyboxAgent(options = {}) {
  const playbook =
    typeof options.playbook === 'object' && options.playbook !== null
      ? options.playbook
      : loadPlaybook(options.playbookPath || DEFAULT_PLAYBOOK_PATH);

  const filters = {
    ...(playbook.default_filters || {}),
    ...(options.state ? { state: String(options.state).toUpperCase() } : {}),
    ...(options.naics?.length ? { naics: options.naics } : {}),
    ...(options.minEmployees !== undefined ? { min_employees: options.minEmployees } : {}),
    ...(options.maxEmployees !== undefined ? { max_employees: options.maxEmployees } : {}),
    ...(options.minRevenue !== undefined ? { min_revenue: options.minRevenue } : {}),
    ...(options.maxRevenue !== undefined ? { max_revenue: options.maxRevenue } : {}),
    ...(options.independent !== undefined ? { independent: Boolean(options.independent) } : {}),
  };

  const limit = Number(options.limit ?? 5);
  const previewOnly = Boolean(options.previewOnly);
  const unlockOwners = Boolean(options.unlockOwners);
  const maxUsd = options.maxUsd !== undefined && options.maxUsd !== null ? Number(options.maxUsd) : null;
  const projectName = options.projectName || playbook.name;

  if (unlockOwners && maxUsd === null) {
    throw new Error('Explicit --max-usd <cap> is required whenever --unlock-owners is enabled.');
  }

  const client =
    options.client ||
    new Dealport({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      configDir: options.configDir,
      env: options.env,
      fetch: options.fetch,
    });

  const budget = new BudgetTracker(maxUsd ?? (previewOnly ? 0 : 1.0));

  // Step 1: Size the buy-box universe for $0.00 (`previewCompanies`)
  let preview;
  try {
    preview = await client.previewCompanies(filters);
    budget.record('preview_companies', preview.cost_usd ?? 0);
  } catch (err) {
    if (
      previewOnly &&
      !options.strictAuth &&
      err instanceof DealportError &&
      (err.code === 'missing_api_key' || err.status === 401)
    ) {
      return probeKeylessPreviewSurface(client, filters);
    }
    throw err;
  }

  if (previewOnly) {
    return {
      status: 'preview_only',
      playbook: playbook.name,
      filters,
      matching_count: preview.matching_count,
      tam_gate_passed: preview.tam_gate_passed,
      sample: preview.sample || [],
      board_url: preview.board_url,
      estimated_record_pass_usd: Number((Math.min(limit, preview.matching_count) * 0.02).toFixed(2)),
      estimated_max_owner_pass_usd: Number((Math.min(limit, preview.matching_count) * 0.09).toFixed(2)),
      spent_usd: budget.spentUsd,
    };
  }

  // Step 2: Check workspace exclusion blocklist for $0.00 (`listBlocklist`)
  const blocklistRes = await listBlocklist(client);
  budget.record('list_blocklist', 0);
  const blocklistIndex = buildBlocklistIndex(blocklistRes);

  // Autonomous LLM tool-calling mode (`dealport/tools`)
  const requestedMode = options.mode || 'auto';
  const hasLlmKey = Boolean(
    options.llmApiKey ||
      options.env?.OPENAI_API_KEY ||
      options.env?.ANTHROPIC_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.ANTHROPIC_API_KEY
  );
  if (requestedMode === 'llm' || (requestedMode === 'auto' && hasLlmKey)) {
    const llmRun = await runAutonomousLlmBuyboxLoop({
      client,
      playbook,
      filters: { ...filters, limit },
      projectName,
      unlockOwners,
      budget,
      blocklistIndex,
      provider: options.llmProvider,
      apiKey: options.llmApiKey,
      model: options.llmModel,
      llmBaseUrl: options.llmBaseUrl,
      fetchImpl: options.fetch,
    });
    return {
      status: 'completed_llm',
      mode: 'llm',
      provider: llmRun.provider,
      playbook: playbook.name,
      project_name: projectName,
      matching_count: preview.matching_count,
      turns: llmRun.turns,
      tool_calls_count: llmRun.toolTrace.length,
      candidates: llmRun.finalOutput?.candidates || [],
      summary: llmRun.finalOutput?.summary || '',
      spent_usd: budget.spentUsd,
      max_usd: budget.maxUsd,
      ledger: budget.events,
    };
  }

  // Deterministic zero-LLM Playbook workflow
  budget.assertCanAfford(0.01, 'searchCompanies');
  const searchRes = await client.searchCompanies({ ...filters, limit });
  const rawCompanies = Array.isArray(searchRes?.data) ? searchRes.data : [];
  const searchCost =
    typeof searchRes?.cost_usd === 'number'
      ? searchRes.cost_usd
      : Number((rawCompanies.length * 0.01).toFixed(4));
  budget.record('search_companies', searchCost, { count: rawCompanies.length });

  const excludedBlocklist = [];
  const eligibleCompanies = [];

  for (const company of rawCompanies) {
    const hit = blocklistIndex.match({
      companyId: company.id,
      domain: company.website,
      name: company.name,
    });
    if (hit) {
      excludedBlocklist.push({
        company_id: company.id,
        name: company.name,
        domain: company.website,
        reason: hit.reason,
      });
    } else {
      eligibleCompanies.push(company);
    }
  }

  // Step 3: Open cited Records + website Markdown for eligible candidates within budget
  const opened = [];
  let budgetHalted = false;

  for (const company of eligibleCompanies) {
    if (!budget.canAfford(0.01)) {
      budgetHalted = true;
      break;
    }
    const recRes = await client.getRecord(company.id);
    budget.record('get_record', recRes?.cost_usd ?? 0.01, { company_id: company.id });
    opened.push({ summary: company, record: recRes.data, record_url: recRes.record_url });
  }

  const pagesByCompanyId = new Map();
  if (opened.length > 0 && budget.canAfford(opened.length * 0.01)) {
    const pagesRes = await fetchCompanyPages(client, {
      company_ids: opened.map((item) => item.summary.id),
      paths: ['/', '/about'],
    });
    const pagesCost = pagesRes?.cost_usd ?? pagesRes?.data?.cost_usd ?? 0;
    budget.record('fetch_company_pages', pagesCost, { count: opened.length });
    for (const pageItem of pagesRes?.data?.items || []) {
      pagesByCompanyId.set(pageItem.company_id, pageItem);
    }
  }

  // Step 4: Score candidates 0-100 against Playbook and persist to Dealport Project ($0.00)
  const scoredCandidates = opened.map(({ summary, record, record_url }) => {
    const pagesItem = pagesByCompanyId.get(summary.id) || null;
    const evaluation = scoreCandidateWithPlaybook({
      summary,
      record,
      pagesItem,
      playbook,
      filters,
    });
    return {
      company_id: summary.id,
      name: record?.name || summary.name,
      city: summary.city,
      state: summary.state,
      website: record?.website || summary.website,
      record_url,
      ...evaluation,
      owner: null,
    };
  });

  scoredCandidates.sort((a, b) => b.score - a.score);

  let projectBoardUrl = preview.board_url;
  if (scoredCandidates.length > 0) {
    const annotateRes = await client.annotateCompanies({
      projectName,
      agentLabel: `pe-buybox-agent/${playbook.id || 'v4'}`,
      items: scoredCandidates.map((c) => ({
        companyId: c.company_id,
        score: c.score,
        verdict: c.verdict,
        rationale: c.rationale,
        customFields: {
          revenue_basis: c.basis_summary.revenue_basis,
          employees_basis: c.basis_summary.employees_basis,
          citations_count: c.citations.length,
        },
      })),
    });
    budget.record('annotate_companies', annotateRes?.cost_usd ?? 0);
    projectBoardUrl = annotateRes?.data?.board_url || projectBoardUrl;
  }

  // Step 5: Opt-in verified human owner resolution (`--unlock-owners --max-usd <cap>`)
  let ownersUnlockedCount = 0;
  let ownerMissCount = 0;
  if (unlockOwners) {
    for (const candidate of scoredCandidates) {
      if (candidate.verdict !== 'priority' && candidate.verdict !== 'qualified') continue;
      if (!budget.canAfford(0.09)) {
        budgetHalted = true;
        break;
      }
      const ownerRes = await client.findOwner(candidate.company_id);
      const ownerCost = ownerRes?.cost_usd ?? 0;
      budget.record('find_owner', ownerCost, { company_id: candidate.company_id });

      const verifiedHit = Boolean(ownerRes?.phone || ownerRes?.email);
      if (verifiedHit) ownersUnlockedCount += 1;
      else ownerMissCount += 1;

      candidate.owner = {
        person: ownerRes?.person || null,
        phone: ownerRes?.phone || null,
        email: ownerRes?.email || null,
        sources: ownerRes?.sources || [],
        cost_usd: ownerCost,
      };
    }
  }

  return {
    status: 'completed',
    mode: 'deterministic',
    playbook: playbook.name,
    project_name: projectName,
    project_board_url: projectBoardUrl,
    matching_count: preview.matching_count,
    evaluated_count: scoredCandidates.length,
    blocklist_excluded_count: excludedBlocklist.length,
    blocklist_excluded: excludedBlocklist,
    owners_unlocked_count: ownersUnlockedCount,
    owner_miss_count: ownerMissCount,
    budget_halted: budgetHalted,
    spent_usd: budget.spentUsd,
    max_usd: budget.maxUsd,
    candidates: scoredCandidates,
    ledger: budget.events,
  };
}

function renderHumanSummary(result) {
  const lines = [];
  if (result.status === 'auth_required_for_workspace_preview') {
    lines.push(`Dealport Live Surface Check ($0.00): health=${result.health_status}, mcp_preview_tool=${result.mcp_preview_tool_verified}`);
    lines.push(result.message);
    return lines.join('\n');
  }

  if (result.status === 'preview_only') {
    lines.push(`Playbook: ${result.playbook}`);
    lines.push(`Matching Universe ($0.00 preview): ${result.matching_count} companies (TAM gate passed: ${result.tam_gate_passed})`);
    lines.push(`Estimated Record + Pages Pass: ${formatUsd(result.estimated_record_pass_usd)} | Max Owner Unlock Pass: ${formatUsd(result.estimated_max_owner_pass_usd)}`);
    for (const s of result.sample) {
      lines.push(`  - ${s.name} (${s.city || 'US'}, ${s.state || ''}) | staff: ${s.employee_band || 'n/a'} | rev: ${s.revenue_band || 'n/a'}`);
    }
    lines.push(`Workspace Board: ${result.board_url}`);
    return lines.join('\n');
  }

  lines.push(`Playbook: ${result.playbook} (${result.mode} mode)`);
  lines.push(`Project: ${result.project_name} | Matching Universe: ${result.matching_count} | Spent: ${formatUsd(result.spent_usd)} / ${formatUsd(result.max_usd)}`);
  if (result.blocklist_excluded_count > 0) {
    lines.push(`Blocklist Shield ($0.00): excluded ${result.blocklist_excluded_count} account(s)`);
  }
  for (const c of result.candidates) {
    const scoreTag = `[${c.score}/100 ${String(c.verdict).toUpperCase()}]`;
    const ownerTag = c.owner?.email || c.owner?.phone
      ? ` | Owner: ${c.owner.person?.name || 'Verified'} (${c.owner.email || c.owner.phone})`
      : '';
    lines.push(`  ${scoreTag} ${c.name} - ${c.rationale || ''}${ownerTag}`);
  }
  return lines.join('\n');
}

async function main() {
  const { flags } = parseCliArgs();
  if (flags.help) {
    console.log(
      [
        'Usage: node starters/pe-buybox-agent/index.mjs [options]',
        '  --playbook <path>        Playbook JSON (default: playbooks/commercial-hvac.json)',
        '  --preview-only           Size buy-box for $0.00 and exit without opening paid Records',
        '  --state <ST>             Two-letter US state override (e.g. OH, TX)',
        '  --naics <codes>          Comma-separated NAICS codes (e.g. 238220)',
        '  --min-employees <n>      Minimum employee count',
        '  --max-employees <n>      Maximum employee count',
        '  --limit <n>              Candidate Records to evaluate (default: 5)',
        '  --project <name>         Target Dealport Project name for $0.00 score annotations',
        '  --mode <auto|deterministic|llm>  Scoring mode (default: auto)',
        '  --unlock-owners          Opt in to verified owner contact lookups ($0.09 hit / $0.00 miss)',
        '  --max-usd <cap>          Explicit plain-USD budget ceiling (required with --unlock-owners)',
        '  --json                   Emit structured JSON output',
      ].join('\n')
    );
    return;
  }

  const result = await runPeBuyboxAgent({
    playbookPath: typeof flags.playbook === 'string' ? flags.playbook : undefined,
    previewOnly: Boolean(flags['preview-only']),
    strictAuth: Boolean(flags['strict-auth']),
    state: typeof flags.state === 'string' ? flags.state : undefined,
    naics: toList(flags.naics),
    minEmployees: toOptionalNumber(flags['min-employees'], 'min-employees'),
    maxEmployees: toOptionalNumber(flags['max-employees'], 'max-employees'),
    minRevenue: toOptionalNumber(flags['min-revenue'], 'min-revenue'),
    maxRevenue: toOptionalNumber(flags['max-revenue'], 'max-revenue'),
    independent: flags.independent !== undefined ? Boolean(flags.independent) : undefined,
    limit: toOptionalNumber(flags.limit, 'limit') ?? 5,
    projectName: typeof flags.project === 'string' ? flags.project : undefined,
    mode: typeof flags.mode === 'string' ? flags.mode : 'auto',
    llmProvider: typeof flags.provider === 'string' ? flags.provider : undefined,
    llmModel: typeof flags.model === 'string' ? flags.model : undefined,
    llmBaseUrl: typeof flags['llm-base-url'] === 'string' ? flags['llm-base-url'] : undefined,
    llmApiKey: typeof flags['llm-api-key'] === 'string' ? flags['llm-api-key'] : undefined,
    unlockOwners: Boolean(flags['unlock-owners']),
    maxUsd: toOptionalNumber(flags['max-usd'], 'max-usd'),
    apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
    baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderHumanSummary(result));
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    const status = err instanceof DealportError && err.isInsufficientBalance ? 2 : 1;
    console.error(`Error: ${err.message}`);
    process.exit(status);
  });
}
