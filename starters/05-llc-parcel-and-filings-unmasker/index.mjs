#!/usr/bin/env node
/**
 * Dealport V4 Starter Kit 5: LLC, 50-State Parcel & LMM Filings Unmasker.
 *
 * End-to-end 3-step origination pipeline demonstrating Dealport V4 v0.1.7 (47 MCP tools):
 * 1. Step 1 - Free Keyless LMM Signal Discovery ($0.00):
 *    Calls `preview_market_records` (across `contract`, `manifest`, `permit`, `filing`, `tax_document`)
 *    + `preview_companies` to size active operators with primary public-filing activity.
 *    Works live with ZERO `DP_API_KEY` via `--preview` / `--demo`!
 * 2. Step 2 - Cited Market Record & 50-State Parcel Lookup (`DP_API_KEY` + `--max-spend-usd`):
 *    Checks `list_blocklist` ($0.00), calls `search_market_records` ($0.01/record) + `lookup_property`
 *    ($0.03 per 50-state parcel hit, $0.00 on miss) to retrieve county assessor APN, assessed value,
 *    last sale history, building specs, and deeded owner LLC/entity.
 * 3. Step 3 - LLC-to-Human Principal Unmasking, Warm Path Check & Project Sync (`DP_API_KEY` + `--max-spend-usd`):
 *    Calls `resolve_llc_owner` ($0.09 on verified contact hit, $0.00 on miss) to pierce Registered Agents
 *    from Secretary of State filings, optional `find_owner` ($0.09 on hit), and `find_connection` ($0.02 on
 *    warm social/alumni/employer path hit, $0.00 on miss), then persists qualified records into a Dealport
 *    `Project` (`create_project` + `add_to_project` + `annotate_companies` at $0.00).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASE_URL, Dealport, DealportError } from 'dealport';
import {
  BudgetTracker,
  buildBlocklistIndex,
  formatUsd,
  normalizeDomain,
  parseCliArgs,
  roundUsd,
  toList,
  toOptionalNumber,
} from '../../shared/args.mjs';
import { parseCsvRecords } from '../../shared/csv.mjs';
import {
  addToProjectCompat,
  callMcpTool,
  listMcpTools,
  previewMarketRecordsCompat,
  sanitizeAsciiDashes,
  sanitizeDealportPayload,
  searchMarketRecordsCompat,
} from '../../shared/mcp.mjs';

const STARTER_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SAMPLE_PARCELS_CSV = resolve(STARTER_DIR, 'examples', 'sample-filings-parcels.csv');

export const LMM_SIGNAL_FAMILIES = ['contract', 'manifest', 'permit', 'filing', 'tax_document'];

const ENTITY_RE =
  /\b(llc|l\.l\.c\.|inc|corp|corporation|lp|l\.p\.|llp|pllc|holdings|holding|realty|properties|partners|associates|trust|group|ventures|enterprises|logistics|services|management|company)\b/i;

export function isEntityName(name) {
  if (!name || typeof name !== 'string') return false;
  return ENTITY_RE.test(name);
}

function deriveCandidateScore({ hasMarketSignal, parcelFound, verifiedContact, warmPathFound, amountUsd }) {
  let score = 55;
  if (hasMarketSignal) score += 15;
  if (parcelFound) score += 10;
  if (verifiedContact) score += 12;
  if (warmPathFound) score += 5;
  if (Number(amountUsd) >= 250_000) score += 3;
  return Math.min(100, score);
}

function deriveVerdict(score) {
  if (score >= 85) return 'priority';
  if (score >= 70) return 'qualified';
  if (score >= 55) return 'watch';
  return 'pass';
}

/**
 * Renders a cited Markdown Origination Brief (Summary Report) from a Starter 05 run.
 */
export function renderUnmaskerBriefMarkdown(report) {
  const isPreview = report.status === 'preview_only';
  const modeLabel = isPreview
    ? report.keyless
      ? 'Keyless `$0.00` Live MCP Signal Preview (`https://app.dealport.com/api/mcp`)'
      : 'Authenticated `$0.00` Signal Preview'
    : `Authenticated Full Unmasking Run (Spent \`${formatUsd(report.spent_usd)}\` of \`${formatUsd(report.max_spend_usd)}\` cap)`;

  const byType = report.signal_discovery?.by_record_type || {};
  const familyBreakdown = LMM_SIGNAL_FAMILIES.map(
    (fam) => `${fam}: ${Number(byType[fam] || 0)}`
  ).join(' | ');

  const lines = [
    `# Dealport Origination Brief: ${report.project_name}`,
    '',
    `- **Pipeline Status:** \`${report.status}\` (${modeLabel})`,
    `- **Target Geography:** ${report.filters?.state || 'US'}${report.filters?.city ? ` (${report.filters.city})` : ''}`,
    `- **Step 1 - LMM Market Records Sized (\`$0.00\`):** ${report.signal_discovery?.market_records_matching ?? 0} primary records (${familyBreakdown})`,
    `- **Step 1 - Active Private Companies Sized (\`$0.00\`):** ${report.signal_discovery?.companies_matching ?? 0} US private companies`,
    `- **Total Spend:** ${formatUsd(report.spent_usd)}${report.max_spend_usd !== null ? ` / ${formatUsd(report.max_spend_usd)} ceiling` : ' ($0.00 preview)'}`,
  ];

  if (report.project?.project_url) {
    lines.push(`- **Dealport Project:** ${report.project.project_url}`);
  }

  if (isPreview) {
    const samples = report.signal_discovery?.sample_market_records || [];
    lines.push(
      '',
      '## Sample LMM Public-Filing Signals (`$0.00` Preview)',
      '',
      '| Record ID | Type / Subtype | Entity | State | Filed On | Amount Band | Title |',
      '| --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const s of samples) {
      lines.push(
        `| \`${s.id || 'n/a'}\` | \`${s.record_type || 'filing'}\` / \`${s.subtype || 'n/a'}\` | ${sanitizeAsciiDashes(s.entity_name || 'n/a')} | ${s.state || ''} | ${s.filed_on || 'n/a'} | ${s.amount_band_usd || 'n/a'} | ${sanitizeAsciiDashes(s.title || '')} |`
      );
    }

    const est = report.estimated_paid_ceiling_usd || {};
    lines.push(
      '',
      '## Worst-Case Plain-USD Ceiling for Paid Steps 2 & 3',
      '',
      `- \`search_market_records\` ($0.01/record): up to **${formatUsd(est.market_records_usd ?? 0.05)}**`,
      `- \`lookup_property\` ($0.03/parcel hit, $0.00 miss): up to **${formatUsd(est.parcel_lookups_usd ?? 0.15)}**`,
      `- \`resolve_llc_owner\` ($0.09/verified hit, $0.00 miss): up to **${formatUsd(est.llc_unmask_usd ?? 0.45)}**`,
      `- \`find_connection\` ($0.02/warm path hit, $0.00 miss): up to **${formatUsd(est.warm_connections_usd ?? 0.10)}**`,
      `- **Combined Worst-Case Ceiling:** **${formatUsd(est.total_ceiling_usd ?? 0.75)}** (pass \`--max-spend-usd 0.75\` with \`DP_API_KEY\`)`
    );
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    `- **Blocklist Shield Exclusions (\`$0.00\`):** ${report.blocklist_excluded_count}`,
    `- **Candidates Evaluated:** ${report.candidates.length} (Parcels resolved: ${report.parcels_resolved_count}, Principals unmasked: ${report.principals_unmasked_count}, Warm paths: ${report.warm_connections_count})`,
    '',
    '## Unmasked Parcels, LMM Filings & Verified Human Principals',
    '',
    '| Score | Signal / Parcel | Deeded LLC or Entity | Parcel Specs & Valuation | Human Principal | Direct Contact | Warm Connection Path | Primary Citations |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |'
  );

  for (const c of report.candidates) {
    const signalLabel = c.record_type
      ? `\`${c.record_type}\` (${c.address || c.city || c.state || 'US'})`
      : `\`parcel\` (${c.address || 'n/a'})`;
    const deedEntity = c.deed_owner_llc || c.entity_name || 'n/a';
    const parcelSpecs = c.parcel?.found
      ? [
          c.parcel.apn ? `APN ${c.parcel.apn}` : null,
          c.parcel.building_sqft ? `${c.parcel.building_sqft} sqft` : null,
          c.parcel.assessed_value_usd ? `Assessed $${Number(c.parcel.assessed_value_usd).toLocaleString('en-US')}` : null,
          c.parcel.last_sale_price_usd ? `Last Sale $${Number(c.parcel.last_sale_price_usd).toLocaleString('en-US')}` : null,
        ]
          .filter(Boolean)
          .join(', ') || 'Parcel matched'
      : c.parcel_status || 'No parcel queried';
    const principalLabel = c.principal?.name
      ? `${c.principal.name}${c.principal.role ? ` (${c.principal.role})` : ''}`
      : c.resolution_status;
    const contactLabel = [c.principal?.phone, c.principal?.email].filter(Boolean).join(' / ') || 'n/a';
    const warmLabel = c.warm_connection?.found
      ? `${c.warm_connection.strength || 'warm'}: ${sanitizeAsciiDashes(c.warm_connection.intro_opener || 'Shared connection')}`
      : 'none ($0.00)';
    const citeLabel = (c.citations || []).slice(0, 2).join(' ') || 'n/a';

    lines.push(
      `| **${c.score}/100** (\`${c.verdict}\`) | ${signalLabel} | ${sanitizeAsciiDashes(deedEntity)} | ${parcelSpecs} | ${sanitizeAsciiDashes(principalLabel)} | ${contactLabel} | ${warmLabel} | ${citeLabel} |`
    );
  }

  return `${lines.join('\n')}\n`;
}

export async function runLlcParcelFilingsUnmasker(options = {}) {
  const state = options.state ? String(options.state).trim().toUpperCase() : 'OH';
  const city = options.city ? String(options.city).trim() : undefined;
  const zip = options.zip ? String(options.zip).trim() : undefined;
  const recordType = options.recordType ? String(options.recordType).trim().toLowerCase() : undefined;
  const subtype = options.subtype ? String(options.subtype).trim().toLowerCase() : undefined;
  const queryText = options.q ? String(options.q).trim() : undefined;
  const naicsList = toList(options.naics);
  const minAmountUsd = options.minAmountUsd !== undefined ? Number(options.minAmountUsd) : undefined;
  const maxAmountUsd = options.maxAmountUsd !== undefined ? Number(options.maxAmountUsd) : undefined;
  const filedAfter = options.filedAfter ? String(options.filedAfter).trim() : undefined;
  const hasPrincipal = Boolean(options.hasPrincipal);
  const limit = Math.max(1, Math.min(50, Number(options.limit ?? 5)));
  const previewOnly = Boolean(options.preview || options.previewOnly || options.demo);
  const projectName = sanitizeAsciiDashes(options.projectName || 'LMM Filings & Parcel Unmasker');

  const rawCap = options.maxSpendUsd !== undefined ? options.maxSpendUsd : options.maxUsd;
  const maxSpendUsd = rawCap !== undefined && rawCap !== null ? Number(rawCap) : null;

  if (!previewOnly && (maxSpendUsd === null || !Number.isFinite(maxSpendUsd) || maxSpendUsd < 0)) {
    throw new Error(
      'Explicit --max-spend-usd <cap> is required before running paid market-record, 50-state parcel, LLC unmasking, or warm-path steps. Pass --preview for $0.00 keyless signal sizing.'
    );
  }

  const checkConnections = options.checkConnections !== undefined ? Boolean(options.checkConnections) : true;
  const findOwnersFallback = Boolean(options.findOwners);
  const fetchImpl = options.fetch || globalThis.fetch;

  const client =
    options.client ||
    new Dealport({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      configDir: options.configDir,
      env: options.env,
      fetch: fetchImpl,
    });

  const baseUrl = client.baseUrl || options.baseUrl || options.env?.DP_API_URL || process.env.DP_API_URL || DEFAULT_BASE_URL;
  const hasApiKey = Boolean(client.apiKey && String(client.apiKey).trim());

  // Parse explicit parcel inputs (--address / --parcels-csv)
  const explicitParcels = [...(options.parcels || [])];
  if (options.parcelsCsvPath) {
    const csvRaw = readFileSync(resolve(process.cwd(), options.parcelsCsvPath), 'utf8');
    const { records } = parseCsvRecords(csvRaw);
    for (const row of records) {
      if (row.address || row.apn || row.bbl) {
        explicitParcels.push({
          address: row.address || undefined,
          city: row.city || city,
          state: row.state || state,
          zip: row.zip || zip,
          apn: row.apn || undefined,
          bbl: row.bbl || undefined,
          llc_name: row.llc_name || undefined,
          record_note: row.record_note || undefined,
        });
      }
    }
  }

  // =========================================================================
  // STEP 1: Free Keyless LMM Signal Discovery ($0.00)
  // =========================================================================
  const marketFilterPayload = {
    state,
    ...(city ? { city } : {}),
    ...(zip ? { zip } : {}),
    ...(recordType ? { record_type: recordType } : {}),
    ...(subtype ? { subtype } : {}),
    ...(queryText ? { q: queryText } : {}),
    ...(naicsList.length > 0 ? { naics: naicsList[0] } : {}),
    ...(minAmountUsd !== undefined ? { min_amount_usd: minAmountUsd } : {}),
    ...(maxAmountUsd !== undefined ? { max_amount_usd: maxAmountUsd } : {}),
    ...(filedAfter ? { filed_after: filedAfter } : {}),
    ...(hasPrincipal ? { has_principal: true } : {}),
  };

  const companyPreviewFilter = {
    state,
    ...(city ? { cities: [city] } : {}),
    ...(naicsList.length > 0 ? { naics: naicsList } : {}),
    independent: true,
  };

  const [marketPreview, companyPreview, verifiedMcpTools] = await Promise.all([
    previewMarketRecordsCompat(hasApiKey && !options.forceKeylessMcp ? client : null, marketFilterPayload, {
      baseUrl,
      fetchImpl,
    }),
    hasApiKey && !options.forceKeylessMcp
      ? client.previewCompanies(companyPreviewFilter).then((r) => sanitizeDealportPayload(r))
      : callMcpTool({ baseUrl, name: 'preview_companies', args: companyPreviewFilter, fetchImpl }),
    previewOnly && !hasApiKey
      ? listMcpTools({ baseUrl, fetchImpl }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const marketRecordsMatching = Number(
    marketPreview?.total_matching ?? marketPreview?.matching_count ?? 0
  );
  const companiesMatching = Number(companyPreview?.matching_count ?? 0);
  const byRecordType = marketPreview?.by_record_type || {};
  const sampleMarketRecords = Array.isArray(marketPreview?.sample) ? marketPreview.sample : [];
  const sampleCompanies = Array.isArray(companyPreview?.sample) ? companyPreview.sample : [];

  const estTargets = Math.max(limit, explicitParcels.length || limit);
  const estimatedPaidCeiling = {
    market_records_usd: roundUsd(limit * 0.01),
    parcel_lookups_usd: roundUsd(estTargets * 0.03),
    llc_unmask_usd: roundUsd(estTargets * 0.09),
    warm_connections_usd: checkConnections ? roundUsd(estTargets * 0.02) : 0,
    owner_fallback_usd: findOwnersFallback ? roundUsd(estTargets * 0.09) : 0,
  };
  estimatedPaidCeiling.total_ceiling_usd = roundUsd(
    estimatedPaidCeiling.market_records_usd +
      estimatedPaidCeiling.parcel_lookups_usd +
      estimatedPaidCeiling.llc_unmask_usd +
      estimatedPaidCeiling.warm_connections_usd +
      estimatedPaidCeiling.owner_fallback_usd
  );

  const signalDiscovery = {
    market_records_matching: marketRecordsMatching,
    by_record_type: byRecordType,
    sample_market_records: sampleMarketRecords,
    companies_matching: companiesMatching,
    sample_companies: sampleCompanies,
    mcp_tool_count: verifiedMcpTools.length || undefined,
  };

  if (previewOnly) {
    const previewReport = {
      status: 'preview_only',
      keyless: !hasApiKey,
      project_name: projectName,
      filters: { state, city: city || null, record_type: recordType || null, q: queryText || null },
      signal_discovery: signalDiscovery,
      estimated_paid_ceiling_usd: estimatedPaidCeiling,
      spent_usd: 0,
      max_spend_usd: maxSpendUsd,
      candidates: [],
      ledger: [],
    };
    previewReport.markdown = renderUnmaskerBriefMarkdown(previewReport);
    if (options.outMdPath) {
      writeFileSync(resolve(process.cwd(), options.outMdPath), previewReport.markdown, 'utf8');
    }
    if (options.outJsonPath) {
      writeFileSync(resolve(process.cwd(), options.outJsonPath), JSON.stringify(previewReport, null, 2), 'utf8');
    }
    return previewReport;
  }

  // =========================================================================
  // STEP 2: Cited Market Record & 50-State Parcel Lookup (`DP_API_KEY` mode)
  // =========================================================================
  const budget = new BudgetTracker(maxSpendUsd);
  let budgetHalted = false;

  // Load workspace Anti-Collision Shield ($0.00)
  const blocklistRes = await client.blocklist.list();
  const blocklistIndex = buildBlocklistIndex(blocklistRes);
  const blocklistExcluded = [];

  const candidates = [];

  // 2A. Retrieve cited LMM market records ($0.01/record, $0.00 repeat)
  const expectedSearchCost = roundUsd(limit * 0.01);
  if (limit > 0 && (marketRecordsMatching > 0 || !options.skipMarketSearch)) {
    if (budget.canAfford(expectedSearchCost)) {
      const searchRes = await searchMarketRecordsCompat(client, {
        ...marketFilterPayload,
        limit,
      });
      const records = Array.isArray(searchRes?.data)
        ? searchRes.data
        : Array.isArray(searchRes?.records)
          ? searchRes.records
          : [];
      const searchCost =
        typeof searchRes?.cost_usd === 'number' ? searchRes.cost_usd : roundUsd(records.length * 0.01);
      budget.record('search_market_records', searchCost, { count: records.length, state });

      for (const rec of records) {
        const entityName = rec.entity_name || rec.name || '';
        const companyId = rec.company_id || rec.linked_company_id || null;
        const domain = normalizeDomain(rec.domain || '');
        const blocked = blocklistIndex.match({ companyId, domain, name: entityName });
        if (blocked) {
          blocklistExcluded.push({
            entity_name: entityName,
            company_id: companyId,
            reason: blocked.reason,
            source: 'market_record',
          });
          continue;
        }

        const citations = [rec.source_url, rec.document_url, rec.record_url].filter(Boolean);
        candidates.push({
          candidate_id: rec.id || companyId || entityName,
          source_kind: 'market_record',
          market_record_id: rec.id || null,
          record_type: rec.record_type || recordType || 'filing',
          subtype: rec.subtype || null,
          title: sanitizeAsciiDashes(rec.title || rec.summary || `${rec.record_type || 'filing'} record`),
          filed_on: rec.filed_on || null,
          amount_usd: rec.amount_usd ?? null,
          counterparty_name: rec.counterparty_name || null,
          company_id: companyId,
          entity_name: sanitizeAsciiDashes(entityName),
          domain: domain || null,
          address: rec.street || rec.address || '',
          city: rec.city || city || '',
          state: rec.state || state,
          zip: rec.zip || zip || '',
          deed_owner_llc: isEntityName(entityName) ? entityName : null,
          parcel: null,
          parcel_status: 'pending',
          principal: rec.principal_name
            ? {
                name: sanitizeAsciiDashes(rec.principal_name),
                role: sanitizeAsciiDashes(rec.principal_role || 'Filing Officer'),
                phone: null,
                email: null,
              }
            : null,
          warm_connection: null,
          resolution_status: 'market_record_cited',
          basis: 'filed',
          citations,
          step_cost_usd: records.length > 0 ? roundUsd(searchCost / records.length) : 0,
        });
      }
    } else {
      budgetHalted = true;
    }
  }

  // Append explicit parcel rows from `--address` or `--parcels-csv`
  for (const pq of explicitParcels) {
    const blocked = pq.llc_name ? blocklistIndex.match({ name: pq.llc_name }) : null;
    if (blocked) {
      blocklistExcluded.push({
        entity_name: pq.llc_name,
        company_id: null,
        reason: blocked.reason,
        source: 'explicit_parcel',
      });
      continue;
    }
    candidates.push({
      candidate_id: pq.apn || pq.bbl || pq.address || pq.llc_name || `parcel_${candidates.length + 1}`,
      source_kind: 'explicit_parcel',
      market_record_id: null,
      record_type: null,
      subtype: null,
      title: sanitizeAsciiDashes(pq.record_note || `50-state parcel lookup: ${pq.address || pq.apn}`),
      filed_on: null,
      amount_usd: null,
      counterparty_name: null,
      company_id: null,
      entity_name: sanitizeAsciiDashes(pq.llc_name || ''),
      domain: null,
      address: pq.address || '',
      city: pq.city || city || '',
      state: pq.state || state,
      zip: pq.zip || zip || '',
      apn: pq.apn || null,
      bbl: pq.bbl || null,
      deed_owner_llc: pq.llc_name || null,
      parcel: null,
      parcel_status: 'pending',
      principal: null,
      warm_connection: null,
      resolution_status: 'parcel_pending',
      basis: 'filed',
      citations: [],
      step_cost_usd: 0,
    });
  }

  // 2B. 50-state property parcel lookup (`lookup_property`: $0.03 hit / $0.00 miss)
  let parcelsResolvedCount = 0;
  for (const cand of candidates) {
    if (!cand.address && !cand.apn && !cand.bbl) {
      cand.parcel_status = 'no_street_address';
      continue;
    }

    if (!budget.canAfford(0.03)) {
      budgetHalted = true;
      cand.parcel_status = 'halted_max_spend_usd';
      continue;
    }

    const rawProp = await client.lookupProperty({
      address: cand.address || undefined,
      city: cand.city || undefined,
      state: cand.state || undefined,
      zip: cand.zip || undefined,
      apn: cand.apn || undefined,
      bbl: cand.bbl || undefined,
      includePermits: Boolean(options.includePermits),
    });
    const propRes = sanitizeDealportPayload(rawProp);
    const propCost = typeof propRes?.cost_usd === 'number' ? propRes.cost_usd : propRes?.found ? 0.03 : 0;
    budget.record('lookup_property', propCost, { address: cand.address || cand.apn });
    cand.step_cost_usd = roundUsd(cand.step_cost_usd + propCost);

    if (!propRes?.found) {
      cand.parcel = { found: false };
      cand.parcel_status = 'parcel_miss_0_usd';
      if (cand.source_kind === 'explicit_parcel' && !cand.deed_owner_llc) {
        cand.resolution_status = 'parcel_miss_0_usd';
      }
      continue;
    }

    parcelsResolvedCount += 1;
    const ownerName = sanitizeAsciiDashes(propRes.owner_name || '');
    if (ownerName) {
      const blockedDeedOwner = blocklistIndex.match({ name: ownerName });
      if (blockedDeedOwner) {
        cand.blocklisted_after_parcel = blockedDeedOwner.reason;
        cand.parcel_status = `excluded_${blockedDeedOwner.reason}`;
        cand.resolution_status = `excluded_${blockedDeedOwner.reason}`;
        blocklistExcluded.push({
          entity_name: ownerName,
          company_id: cand.company_id,
          reason: blockedDeedOwner.reason,
          source: 'parcel_deed_owner',
        });
        continue;
      }
    }

    const pd = propRes.parcel_data || {};
    cand.parcel = {
      found: true,
      parcel_key: propRes.parcel_key || null,
      apn: propRes.apn || cand.apn || null,
      county: propRes.county || null,
      building_sqft: pd.building_sqft ?? propRes.building_sqft ?? null,
      year_built: pd.year_built ?? propRes.year_built ?? null,
      assessed_value_usd: pd.assessed_value_usd ?? pd.assessed_total ?? propRes.assessed_value_usd ?? null,
      last_sale_price_usd: pd.last_sale_price_usd ?? pd.sale_price ?? propRes.last_sale_price_usd ?? null,
      last_sale_date: pd.last_sale_date ?? propRes.last_sale_date ?? null,
      mailing_address: propRes.mailing_address || null,
      care_of: propRes.care_of || null,
    };
    cand.parcel_status = 'parcel_hit';

    if (ownerName) {
      const ownerIsEntity = Boolean(propRes.owner_is_entity ?? isEntityName(ownerName));
      if (ownerIsEntity) {
        cand.deed_owner_llc = ownerName;
      } else if (!cand.principal?.name) {
        cand.principal = {
          name: ownerName,
          role: 'Deed Individual Owner',
          phone: null,
          email: null,
        };
      }
    }

    if (Array.isArray(propRes.sources)) {
      for (const src of propRes.sources) {
        if (src?.url && !cand.citations.includes(src.url)) {
          cand.citations.push(src.url);
        }
      }
    }
  }

  // =========================================================================
  // STEP 3: LLC-to-Human Unmasking, Warm Path Check & Project Persistence
  // =========================================================================
  let principalsUnmaskedCount = 0;
  let warmConnectionsCount = 0;

  for (const cand of candidates) {
    if (cand.blocklisted_after_parcel) continue;

    const targetLlc = cand.deed_owner_llc || (isEntityName(cand.entity_name) ? cand.entity_name : null);

    // 3A. Unmask LLC/entity via Secretary of State filings (`resolve_llc_owner`: $0.09 hit / $0.00 miss)
    if (targetLlc && !(cand.principal?.phone || cand.principal?.email)) {
      if (!budget.canAfford(0.09)) {
        budgetHalted = true;
        cand.resolution_status = 'halted_max_spend_usd';
      } else {
        const rawUnmask = await client.resolveLlcOwner({
          llcName: targetLlc,
          state: cand.state || state,
          city: cand.city || undefined,
          mailingAddress: cand.parcel?.mailing_address || undefined,
          careOf: cand.parcel?.care_of || undefined,
          propertyAddress: cand.address || undefined,
          companyId: cand.company_id || undefined,
        });
        const unmaskRes = sanitizeDealportPayload(rawUnmask);
        const unmaskCost = Number(unmaskRes?.cost_usd ?? 0);
        budget.record('resolve_llc_owner', unmaskCost, { llc_name: targetLlc });
        cand.step_cost_usd = roundUsd(cand.step_cost_usd + unmaskCost);

        const linkedId = unmaskRes?.entity?.linked_company_id || null;
        if (linkedId && !cand.company_id) {
          cand.company_id = linkedId;
        }

        if (unmaskRes?.person?.name) {
          cand.principal = {
            name: sanitizeAsciiDashes(unmaskRes.person.name),
            role: sanitizeAsciiDashes(unmaskRes.person.role || 'Managing Member'),
            phone: unmaskRes.phone || null,
            email: unmaskRes.email || null,
            linkedin_url: unmaskRes.person.linkedin_url || null,
          };
          if (cand.principal.phone || cand.principal.email) {
            principalsUnmaskedCount += 1;
            cand.resolution_status = 'llc_unmasked_verified_hit';
          } else {
            cand.resolution_status = 'llc_identity_only_0_usd';
          }
          if (Array.isArray(unmaskRes.sources)) {
            for (const src of unmaskRes.sources) {
              if (src?.url && !cand.citations.includes(src.url)) {
                cand.citations.push(src.url);
              }
            }
          }
        } else {
          cand.resolution_status = 'llc_miss_0_usd';
        }
      }
    }

    // 3B. Optional `find_owner` fallback when a company UUID is linked ($0.09 hit / $0.00 miss)
    if (
      findOwnersFallback &&
      cand.company_id &&
      !(cand.principal?.phone || cand.principal?.email)
    ) {
      if (!budget.canAfford(0.09)) {
        budgetHalted = true;
      } else {
        const rawOwner = await client.findOwner(cand.company_id);
        const ownerRes = sanitizeDealportPayload(rawOwner);
        const ownerCost = Number(ownerRes?.cost_usd ?? 0);
        budget.record('find_owner', ownerCost, { company_id: cand.company_id });
        cand.step_cost_usd = roundUsd(cand.step_cost_usd + ownerCost);

        if (ownerRes?.person?.name) {
          cand.principal = {
            name: sanitizeAsciiDashes(ownerRes.person.name),
            role: sanitizeAsciiDashes(ownerRes.person.role || 'Owner'),
            phone: ownerRes.phone || null,
            email: ownerRes.email || null,
          };
          if (cand.principal.phone || cand.principal.email) {
            principalsUnmaskedCount += 1;
            cand.resolution_status = 'owner_verified_hit';
          }
          if (Array.isArray(ownerRes.sources)) {
            for (const src of ownerRes.sources) {
              if (src?.url && !cand.citations.includes(src.url)) {
                cand.citations.push(src.url);
              }
            }
          }
        }
      }
    }

    // 3C. Check warm social/alumni/employer path (`find_connection`: $0.02 hit / $0.00 miss)
    if (checkConnections && cand.principal?.name) {
      if (!budget.canAfford(0.02)) {
        budgetHalted = true;
      } else {
        const rawConn = await client.findConnection({
          personName: cand.principal.name,
          companyName: cand.entity_name || cand.deed_owner_llc || undefined,
          companyDomain: cand.domain || undefined,
          linkedinUrl: cand.principal.linkedin_url || undefined,
          city: cand.city || undefined,
          state: cand.state || undefined,
          myXHandle: options.myXHandle || undefined,
          myLinkedinUrl: options.myLinkedinUrl || undefined,
        });
        const connRes = sanitizeDealportPayload(rawConn);
        const connData = connRes?.data && typeof connRes.data === 'object' ? connRes.data : connRes;
        const connCost = Number(connRes?.cost_usd ?? connData?.cost_usd ?? 0);
        budget.record('find_connection', connCost, { person_name: cand.principal.name });
        cand.step_cost_usd = roundUsd(cand.step_cost_usd + connCost);

        const foundWarm = Boolean(
          connData?.found ||
            connData?.has_connection ||
            connData?.warm_path ||
            (Array.isArray(connData?.paths) && connData.paths.length > 0)
        );
        cand.warm_connection = {
          found: foundWarm,
          strength: connData?.strength || connData?.connection_strength || (foundWarm ? 'warm' : 'none'),
          intro_opener: sanitizeAsciiDashes(
            connData?.intro_opener || connData?.opener || connData?.summary || ''
          ),
          cost_usd: connCost,
        };
        if (foundWarm) {
          warmConnectionsCount += 1;
        }
      }
    }

    cand.score = deriveCandidateScore({
      hasMarketSignal: Boolean(cand.market_record_id),
      parcelFound: Boolean(cand.parcel?.found),
      verifiedContact: Boolean(cand.principal?.phone || cand.principal?.email),
      warmPathFound: Boolean(cand.warm_connection?.found),
      amountUsd: cand.amount_usd,
    });
    cand.verdict = deriveVerdict(cand.score);
  }

  const activeCandidates = candidates.filter((c) => !c.blocklisted_after_parcel);
  const qualifiedCandidates = activeCandidates.filter((c) => c.score >= 70);

  // 3D. Save qualified records into a Dealport Project (`create_project` + `add_to_project` + `annotate_companies`: $0.00)
  let projectInfo = null;
  if (qualifiedCandidates.length > 0) {
    const projRes = sanitizeDealportPayload(
      await client.projects.create({
        name: projectName,
        goal: `Unmasked LMM public-filing operators and 50-state parcel principals in ${state}.`,
        idempotencyKey: options.idempotencyKey || `starter05-${state.toLowerCase()}-${projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}`,
      })
    );
    const projData = projRes?.data && typeof projRes.data === 'object' ? projRes.data : projRes;
    const projectId = projData?.project_id || projData?.id || 'unsorted';
    const projectUrl =
      projData?.link ||
      projData?.project_url ||
      projData?.board_url ||
      `https://app.dealport.com/projects/${encodeURIComponent(String(projectId))}`;

    const companyIdsToAdd = [...new Set(qualifiedCandidates.map((c) => c.company_id).filter(Boolean))];
    const propertyKeysToAdd = [
      ...new Set(qualifiedCandidates.map((c) => c.parcel?.parcel_key).filter(Boolean)),
    ];
    const peopleToAdd = qualifiedCandidates
      .filter((c) => c.principal?.name)
      .map((c) => ({
        name: c.principal.name,
        ...(c.principal.role ? { role: c.principal.role } : {}),
        ...(c.entity_name || c.deed_owner_llc ? { company: c.entity_name || c.deed_owner_llc } : {}),
        ...(c.city || c.state ? { location: [c.city, c.state].filter(Boolean).join(', ') } : {}),
        ...(c.principal.email ? { email: c.principal.email } : {}),
        ...(c.principal.phone ? { phone: c.principal.phone } : {}),
      }));

    if (companyIdsToAdd.length > 0 || propertyKeysToAdd.length > 0 || peopleToAdd.length > 0) {
      await addToProjectCompat(client, {
        projectId,
        projectName,
        companyIds: companyIdsToAdd,
        propertyKeys: propertyKeysToAdd,
        people: peopleToAdd,
        watch: false,
      });
    }

    const annotationItems = qualifiedCandidates
      .filter((c) => c.company_id)
      .map((c) => {
        const citePart = c.citations.length > 0 ? ` Sources: ${c.citations.slice(0, 3).join(', ')}` : '';
        const parcelPart = c.parcel?.apn ? ` Parcel APN ${c.parcel.apn} (${c.deed_owner_llc || 'deed verified'}).` : '';
        const ownerPart = c.principal?.name
          ? ` Principal: ${c.principal.name} (${c.principal.role || 'Principal'}).`
          : '';
        return {
          companyId: c.company_id,
          score: c.score,
          verdict: c.verdict,
          rationale: sanitizeAsciiDashes(
            `${c.title} [basis: ${c.basis}].${parcelPart}${ownerPart}${citePart}`
          ).slice(0, 1950),
          customFields: {
            record_type: c.record_type || 'parcel',
            parcel_apn: c.parcel?.apn || null,
            principal_unmasked: Boolean(c.principal?.phone || c.principal?.email),
            warm_connection: Boolean(c.warm_connection?.found),
          },
        };
      });

    if (annotationItems.length > 0) {
      await client.annotateCompanies({
        projectId: projectId !== 'unsorted' ? projectId : undefined,
        projectName,
        agentLabel: 'dealport-starter-05/v0.1.7',
        watch: false,
        items: annotationItems,
      });
    }

    projectInfo = {
      project_id: projectId,
      project_name: projectName,
      project_url: projectUrl,
      companies_added: companyIdsToAdd.length,
      parcels_added: propertyKeysToAdd.length,
      people_added: peopleToAdd.length,
      annotations_saved: annotationItems.length,
    };
  }

  const report = {
    status: 'completed',
    keyless: false,
    project_name: projectName,
    project: projectInfo,
    filters: { state, city: city || null, record_type: recordType || null, q: queryText || null },
    signal_discovery: signalDiscovery,
    blocklist_excluded_count: blocklistExcluded.length,
    blocklist_excluded: blocklistExcluded,
    parcels_resolved_count: parcelsResolvedCount,
    principals_unmasked_count: principalsUnmaskedCount,
    warm_connections_count: warmConnectionsCount,
    spent_usd: budget.spentUsd,
    max_spend_usd: maxSpendUsd,
    budget_halted: budgetHalted,
    candidates: activeCandidates,
    ledger: budget.events,
  };

  report.markdown = renderUnmaskerBriefMarkdown(report);

  if (options.outMdPath) {
    writeFileSync(resolve(process.cwd(), options.outMdPath), report.markdown, 'utf8');
  }
  if (options.outJsonPath) {
    writeFileSync(resolve(process.cwd(), options.outJsonPath), JSON.stringify(report, null, 2), 'utf8');
  }

  return report;
}

async function main() {
  const { flags } = parseCliArgs();
  if (flags.help) {
    console.log(
      [
        'Usage: node starters/05-llc-parcel-and-filings-unmasker/index.mjs [options]',
        '  --preview                   Run $0.00 keyless LMM market-record & company sizing (zero API key required)',
        '  --state <ST>                Two-letter US state code (default: OH)',
        '  --city <city>               Optional city filter',
        '  --record-type <family>      contract | manifest | permit | filing | tax_document | company_record',
        '  --subtype <subtype>         Optional subtype (e.g. federal_prime_contract, ucc_lien, sec_form_d)',
        '  --q <query>                 Keyword, entity name, or counterparty filter',
        '  --naics <codes>             Optional comma-separated NAICS codes',
        '  --min-amount-usd <usd>      Minimum filing/contract dollar amount',
        '  --has-principal             Restrict to filings with a named officer or signer',
        '  --address <street>          Explicit 50-state parcel street address ($0.03 hit / $0.00 miss)',
        '  --parcels-csv <path>        CSV of 50-state parcels & LLCs to unmask',
        '  --limit <n>                 Max market records to pull in Step 2 (default: 5)',
        '  --find-owners               Enable optional find_owner fallback on linked company IDs ($0.09 hit)',
        '  --no-check-connections      Skip $0.02 warm social/alumni connection checks',
        '  --project <name>            Target Dealport Project name',
        '  --max-spend-usd <cap>       Required plain-USD spend ceiling for paid Steps 2 & 3 (alias: --max-usd)',
        '  --out-md <path>             Write cited Markdown Origination Brief',
        '  --out-json <path>           Write structured JSON Origination Brief',
        '  --json                      Print structured JSON to stdout',
      ].join('\n')
    );
    return;
  }

  const addresses = toList(flags.address);
  const parcels = addresses.map((addr) => ({
    address: addr,
    city: typeof flags.city === 'string' ? flags.city : undefined,
    state: typeof flags.state === 'string' ? flags.state : undefined,
    zip: typeof flags.zip === 'string' ? flags.zip : undefined,
    apn: typeof flags.apn === 'string' ? flags.apn : undefined,
  }));

  const maxSpend =
    flags['max-spend-usd'] !== undefined
      ? toOptionalNumber(flags['max-spend-usd'], 'max-spend-usd')
      : toOptionalNumber(flags['max-usd'], 'max-usd');

  const result = await runLlcParcelFilingsUnmasker({
    preview: Boolean(flags.preview || flags['preview-only'] || flags.demo),
    state: typeof flags.state === 'string' ? flags.state : 'OH',
    city: typeof flags.city === 'string' ? flags.city : undefined,
    zip: typeof flags.zip === 'string' ? flags.zip : undefined,
    recordType: typeof flags['record-type'] === 'string' ? flags['record-type'] : undefined,
    subtype: typeof flags.subtype === 'string' ? flags.subtype : undefined,
    q: typeof flags.q === 'string' ? flags.q : undefined,
    naics: flags.naics,
    minAmountUsd: toOptionalNumber(flags['min-amount-usd'], 'min-amount-usd'),
    maxAmountUsd: toOptionalNumber(flags['max-amount-usd'], 'max-amount-usd'),
    filedAfter: typeof flags['filed-after'] === 'string' ? flags['filed-after'] : undefined,
    hasPrincipal: Boolean(flags['has-principal']),
    limit: toOptionalNumber(flags.limit, 'limit') ?? 5,
    parcels,
    parcelsCsvPath: typeof flags['parcels-csv'] === 'string' ? flags['parcels-csv'] : undefined,
    includePermits: Boolean(flags['include-permits']),
    findOwners: Boolean(flags['find-owners']),
    checkConnections: flags['check-connections'] !== undefined ? Boolean(flags['check-connections']) : true,
    myXHandle: typeof flags['my-x-handle'] === 'string' ? flags['my-x-handle'] : undefined,
    myLinkedinUrl: typeof flags['my-linkedin-url'] === 'string' ? flags['my-linkedin-url'] : undefined,
    projectName: typeof flags.project === 'string' ? flags.project : undefined,
    maxSpendUsd: maxSpend,
    outMdPath: typeof flags['out-md'] === 'string' ? flags['out-md'] : undefined,
    outJsonPath: typeof flags['out-json'] === 'string' ? flags['out-json'] : undefined,
    apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
    baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.markdown);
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
