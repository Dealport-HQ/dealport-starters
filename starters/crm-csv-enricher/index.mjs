#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dealport, DealportError } from 'dealport';
import {
  BudgetTracker,
  buildBlocklistIndex,
  formatUsd,
  normalizeDomain,
  parseCliArgs,
  roundUsd,
  toOptionalNumber,
} from '../../shared/args.mjs';
import { parseCsvRecords, stringifyCsv } from '../../shared/csv.mjs';

const STARTER_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_INPUT_CSV = resolve(STARTER_DIR, 'examples', 'sample-targets.csv');
export const MATCH_BATCH_SIZE = 250;

const ENRICHED_COLUMNS = [
  'dealport_matched',
  'dealport_match_method',
  'dealport_company_id',
  'dealport_company_name',
  'dealport_blocklisted',
  'dealport_blocklist_reason',
  'dealport_revenue_usd',
  'dealport_revenue_basis',
  'dealport_employees',
  'dealport_employees_basis',
  'dealport_primary_source_url',
  'dealport_owner_name',
  'dealport_owner_role',
  'dealport_owner_phone',
  'dealport_owner_email',
  'dealport_owner_cost_usd',
  'dealport_record_url',
];

function pickColumnValue(row, candidates) {
  const lowerMap = new Map(Object.entries(row).map(([k, v]) => [k.toLowerCase().trim(), v]));
  for (const key of candidates) {
    const val = lowerMap.get(key);
    if (val !== undefined && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  return '';
}

export function matchCompanyListBatch(client, { items, projectName }) {
  return client.matchCompanies({
    items,
    watch: false,
    ...(projectName ? { projectName } : {}),
  });
}

export async function runCrmCsvEnricher(options = {}) {
  const inputPath = resolve(process.cwd(), options.inputPath || DEFAULT_INPUT_CSV);
  const outputPath = resolve(process.cwd(), options.outputPath || 'enriched-output.csv');
  const csvText = options.csvText ?? readFileSync(inputPath, 'utf8');
  const { headers: inputHeaders, records: inputRows } = parseCsvRecords(csvText);

  if (inputRows.length === 0) {
    throw new Error('Input CSV contains zero data rows.');
  }

  const enrichRecords = Boolean(options.enrichRecords);
  const enrichOwners = Boolean(options.enrichOwners);
  const forceOwners = Boolean(options.forceOwners);
  const maxUsd = options.maxUsd !== undefined && options.maxUsd !== null ? Number(options.maxUsd) : null;
  const projectName = options.projectName || 'CRM Territory Sync';

  if ((enrichRecords || enrichOwners) && maxUsd === null) {
    throw new Error(
      'Explicit --max-usd <cap> is required before running paid --enrich-records ($0.01) or --enrich-owners ($0.09 hit / $0.00 miss).'
    );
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

  // 1. Check workspace exclusion blocklist first ($0.00)
  const blocklistRes = await client.blocklist.list();
  const blocklistIndex = buildBlocklistIndex(blocklistRes);

  // 2. Auto-chunk CSV rows into 250-row batches through $0.00 `matchCompanyList`
  const normalizedInputs = inputRows.map((row, idx) => ({
    rowIndex: idx,
    raw: row,
    external_id: pickColumnValue(row, ['external_id', 'id', 'crm_id', 'account_id']) || `row_${idx + 1}`,
    name: pickColumnValue(row, ['name', 'company_name', 'company', 'account_name', 'organization']) || null,
    domain: normalizeDomain(pickColumnValue(row, ['domain', 'website', 'url', 'company_domain'])) || null,
    city: pickColumnValue(row, ['city', 'hq_city', 'billing_city']) || null,
    state: pickColumnValue(row, ['state', 'hq_state', 'billing_state']) || null,
    existingPhone: pickColumnValue(row, ['existing_phone', 'phone', 'owner_phone']),
    existingEmail: pickColumnValue(row, ['existing_email', 'email', 'owner_email']),
  }));

  const matchedByRowIndex = new Map();
  let batchesCount = 0;
  let domainMatchedCount = 0;
  let fuzzyMatchedCount = 0;

  for (let start = 0; start < normalizedInputs.length; start += MATCH_BATCH_SIZE) {
    const chunk = normalizedInputs.slice(start, start + MATCH_BATCH_SIZE);
    batchesCount += 1;
    const matchRes = await matchCompanyListBatch(client, {
      items: chunk.map((item) => ({
        external_id: item.external_id,
        name: item.name,
        domain: item.domain,
        city: item.city,
        state: item.state,
      })),
    });

    const chunkResults = matchRes?.data?.results || [];
    for (let i = 0; i < chunk.length; i += 1) {
      const m = chunkResults[i] || { matched: false };
      matchedByRowIndex.set(chunk[i].rowIndex, m);
      if (m.matched) {
        if (m.match_method === 'domain_exact') domainMatchedCount += 1;
        else if (m.match_method === 'name_fuzzy') fuzzyMatchedCount += 1;
      }
    }
  }

  // 3. Classify matched, unmatched, and blocklist-excluded rows ($0.00) and compute exact USD quote
  let matchedCount = 0;
  let blocklistedCount = 0;
  let eligibleRecordsCount = 0;
  let eligibleOwnersCount = 0;

  const workingRows = normalizedInputs.map((item) => {
    const match = matchedByRowIndex.get(item.rowIndex) || { matched: false };
    if (!match.matched || !match.company_id) {
      return { item, match, blocklistHit: null, eligibleForEnrich: false, needsOwnerLookup: false };
    }
    matchedCount += 1;
    const blocklistHit = blocklistIndex.match({
      companyId: match.company_id,
      domain: match.domain || item.domain,
      name: match.company_name || item.name,
    });
    if (blocklistHit) {
      blocklistedCount += 1;
      return { item, match, blocklistHit, eligibleForEnrich: false, needsOwnerLookup: false };
    }

    eligibleRecordsCount += 1;
    const alreadyHasContact = Boolean(item.existingPhone && item.existingEmail);
    const needsOwnerLookup = forceOwners || !alreadyHasContact;
    if (needsOwnerLookup) eligibleOwnersCount += 1;

    return { item, match, blocklistHit: null, eligibleForEnrich: true, needsOwnerLookup };
  });

  const unmatchedCount = inputRows.length - matchedCount;
  const matchRatePct = Number(((matchedCount / inputRows.length) * 100).toFixed(1));

  const quote = {
    match_cost_usd: 0,
    records_quote_usd: enrichRecords ? roundUsd(eligibleRecordsCount * 0.01) : 0,
    max_owners_quote_usd: enrichOwners ? roundUsd(eligibleOwnersCount * 0.09) : 0,
    max_total_quote_usd: roundUsd(
      (enrichRecords ? eligibleRecordsCount * 0.01 : 0) + (enrichOwners ? eligibleOwnersCount * 0.09 : 0)
    ),
  };

  // 4. Optional paid enrichment within `--max-usd <cap>`
  const budget = new BudgetTracker(maxUsd ?? 0);
  let recordsEnrichedCount = 0;
  let ownerHitsCount = 0;
  let ownerMissesCount = 0;
  let budgetHalted = false;

  const outputRecords = [];
  const projectAnnotations = [];

  for (const entry of workingRows) {
    const { item, match, blocklistHit, eligibleForEnrich, needsOwnerLookup } = entry;
    const outRow = { ...item.raw };

    outRow.dealport_matched = Boolean(match.matched && match.company_id);
    outRow.dealport_match_method = match.match_method || '';
    outRow.dealport_company_id = match.company_id || '';
    outRow.dealport_company_name = match.company_name || '';
    outRow.dealport_blocklisted = Boolean(blocklistHit);
    outRow.dealport_blocklist_reason = blocklistHit?.reason || '';
    outRow.dealport_revenue_usd = '';
    outRow.dealport_revenue_basis = '';
    outRow.dealport_employees = '';
    outRow.dealport_employees_basis = '';
    outRow.dealport_primary_source_url = '';
    outRow.dealport_owner_name = match.cached_owner?.name || '';
    outRow.dealport_owner_role = match.cached_owner?.role || '';
    outRow.dealport_owner_phone = item.existingPhone || '';
    outRow.dealport_owner_email = item.existingEmail || '';
    outRow.dealport_owner_cost_usd = 0;
    outRow.dealport_record_url = match.record_url || '';

    if (eligibleForEnrich && enrichRecords) {
      if (budget.canAfford(0.01)) {
        const recRes = await client.getRecord(match.company_id);
        const recCost = Number(recRes?.cost_usd ?? 0.01);
        budget.record('get_record', recCost, { company_id: match.company_id });
        recordsEnrichedCount += 1;

        const rec = recRes?.data || {};
        const facts = Array.isArray(rec.facts) ? rec.facts : [];
        const revFact = facts.find((f) => f.kind === 'revenue');
        const empFact = facts.find((f) => f.kind === 'employees');
        const primaryUrl =
          revFact?.source?.url ||
          empFact?.source?.url ||
          (Array.isArray(rec.sources) && rec.sources.find((s) => s?.url)?.url) ||
          '';

        outRow.dealport_revenue_usd = revFact?.value ?? '';
        outRow.dealport_revenue_basis = revFact?.basis || '';
        outRow.dealport_employees = empFact?.value ?? '';
        outRow.dealport_employees_basis = empFact?.basis || '';
        outRow.dealport_primary_source_url = primaryUrl;
        outRow.dealport_record_url = recRes?.record_url || outRow.dealport_record_url;
      } else {
        budgetHalted = true;
      }
    }

    if (eligibleForEnrich && enrichOwners && needsOwnerLookup) {
      if (budget.canAfford(0.09)) {
        const ownerRes = await client.findOwner(match.company_id);
        const ownerCost = Number(ownerRes?.cost_usd ?? 0);
        budget.record('find_owner', ownerCost, { company_id: match.company_id });
        outRow.dealport_owner_cost_usd = ownerCost;

        if (ownerRes?.person?.name) {
          outRow.dealport_owner_name = ownerRes.person.name;
          outRow.dealport_owner_role = ownerRes.person.role || outRow.dealport_owner_role;
        }
        if (ownerRes?.phone || ownerRes?.email) {
          ownerHitsCount += 1;
          outRow.dealport_owner_phone = ownerRes.phone || outRow.dealport_owner_phone;
          outRow.dealport_owner_email = ownerRes.email || outRow.dealport_owner_email;
        } else {
          ownerMissesCount += 1;
        }
        if (!outRow.dealport_primary_source_url && Array.isArray(ownerRes?.sources) && ownerRes.sources[0]?.url) {
          outRow.dealport_primary_source_url = ownerRes.sources[0].url;
        }
      } else {
        budgetHalted = true;
      }
    }

    if (eligibleForEnrich) {
      const rationaleParts = [`Matched via ${match.match_method || 'dealport'}`];
      if (outRow.dealport_revenue_usd !== '') {
        rationaleParts.push(`revenue $${outRow.dealport_revenue_usd} [basis: ${outRow.dealport_revenue_basis}]`);
      }
      if (outRow.dealport_employees !== '') {
        rationaleParts.push(`${outRow.dealport_employees} employees [basis: ${outRow.dealport_employees_basis}]`);
      }
      if (outRow.dealport_primary_source_url) {
        rationaleParts.push(`Source: ${outRow.dealport_primary_source_url}`);
      }
      projectAnnotations.push({
        companyId: match.company_id,
        verdict: outRow.dealport_owner_email || outRow.dealport_owner_phone ? 'priority' : 'qualified',
        rationale: rationaleParts.join('; '),
        customFields: {
          crm_external_id: item.external_id,
          match_method: match.match_method || 'matched',
        },
      });
    }

    outputRecords.push(outRow);
  }

  // 5. Sync non-blocklisted matched companies into Dealport Project in 100-item chunks ($0.00)
  let projectBoardUrl = null;
  for (let i = 0; i < projectAnnotations.length; i += 100) {
    const batch = projectAnnotations.slice(i, i + 100);
    const syncRes = await client.annotateCompanies({
      projectName,
      agentLabel: 'crm-csv-enricher/v4',
      items: batch,
    });
    projectBoardUrl = syncRes?.data?.board_url || projectBoardUrl;
  }

  const finalHeaders = [...inputHeaders, ...ENRICHED_COLUMNS.filter((c) => !inputHeaders.includes(c))];
  const outputCsv = stringifyCsv(finalHeaders, outputRecords);
  if (options.writeOutput !== false) {
    writeFileSync(outputPath, outputCsv, 'utf8');
  }

  return {
    status: enrichRecords || enrichOwners ? 'enriched' : 'matched_quote_only',
    project_name: projectName,
    project_board_url: projectBoardUrl,
    output_path: outputPath,
    total_rows: inputRows.length,
    batches_count: batchesCount,
    matched_count: matchedCount,
    unmatched_count: unmatchedCount,
    match_rate_pct: matchRatePct,
    domain_exact_count: domainMatchedCount,
    name_fuzzy_count: fuzzyMatchedCount,
    blocklist_excluded_count: blocklistedCount,
    eligible_matched_count: eligibleRecordsCount,
    records_enriched_count: recordsEnrichedCount,
    owner_hits_count: ownerHitsCount,
    owner_misses_count: ownerMissesCount,
    quote,
    spent_usd: budget.spentUsd,
    max_usd: maxUsd,
    budget_halted: budgetHalted,
    rows: outputRecords,
    ledger: budget.events,
  };
}

function renderEnricherSummary(result) {
  const lines = [
    `CRM CSV Match Summary ($0.00 across ${result.batches_count} batch(es) of up to ${MATCH_BATCH_SIZE} rows):`,
    `  Matched: ${result.matched_count} / ${result.total_rows} (${result.match_rate_pct}%) | Domain exact: ${result.domain_exact_count} | Fuzzy name: ${result.name_fuzzy_count} | Unmatched: ${result.unmatched_count}`,
    `  Blocklist Shield ($0.00): ${result.blocklist_excluded_count} excluded | Eligible for enrichment: ${result.eligible_matched_count}`,
    `  USD Quote Before Spend: Records=${formatUsd(result.quote.records_quote_usd)} | Max Owners=${formatUsd(result.quote.max_owners_quote_usd)} | Max Total=${formatUsd(result.quote.max_total_quote_usd)}`,
  ];

  if (result.status === 'enriched') {
    lines.push(
      `  Enrichment Executed: ${result.records_enriched_count} Record(s), ${result.owner_hits_count} verified owner hit(s), ${result.owner_misses_count} miss(es) ($0.00) | Actual Spend: ${formatUsd(result.spent_usd)} / ${formatUsd(result.max_usd)}`
    );
  } else {
    lines.push('  Zero paid steps executed ($0.00). Pass --enrich-records and/or --enrich-owners with --max-usd <cap> to enrich.');
  }

  lines.push(`  Synced Project: ${result.project_name}${result.project_board_url ? ` (${result.project_board_url})` : ''}`);
  lines.push(`  Wrote CSV: ${result.output_path}`);
  return lines.join('\n');
}

async function main() {
  const { flags } = parseCliArgs();
  if (flags.help) {
    console.log(
      [
        'Usage: node starters/crm-csv-enricher/index.mjs [options]',
        '  --input <file.csv>     Input territory or CRM CSV (default: examples/sample-targets.csv)',
        '  --output <file.csv>    Output CSV path (default: enriched-output.csv)',
        '  --project <name>       Dealport Project name to sync matched rows ($0.00)',
        '  --enrich-records       Open cited Dealport Records for revenue/headcount + filing URLs ($0.01/record)',
        '  --enrich-owners        Resolve verified human owners ($0.09/hit, $0.00/miss; skips rows with phone+email)',
        '  --force-owners         Also re-verify rows that already have existing phone & email columns',
        '  --max-usd <cap>        Required plain-USD spend cap when --enrich-records or --enrich-owners is set',
        '  --json                 Emit structured JSON output',
      ].join('\n')
    );
    return;
  }

  const result = await runCrmCsvEnricher({
    inputPath: typeof flags.input === 'string' ? flags.input : DEFAULT_INPUT_CSV,
    outputPath: typeof flags.output === 'string' ? flags.output : 'enriched-output.csv',
    projectName: typeof flags.project === 'string' ? flags.project : undefined,
    enrichRecords: Boolean(flags['enrich-records']),
    enrichOwners: Boolean(flags['enrich-owners']),
    forceOwners: Boolean(flags['force-owners']),
    maxUsd: toOptionalNumber(flags['max-usd'], 'max-usd'),
    apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
    baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderEnricherSummary(result));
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
