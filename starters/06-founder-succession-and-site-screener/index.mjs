#!/usr/bin/env node
/**
 * Dealport V4 Starter Kit 6: 20+ Year Founder Succession & Facility Site Screener.
 *
 * Implements a 4-stage industrial/commercial succession & physical-plant origination pipeline:
 * 1. Stage 1 - $0.00 Keyless Market & Succession Sizing:
 *    Calls `POST /api/mcp` (`preview_companies`) or `GET /api/v1/companies/preview` with
 *    `founded_before=2006`, `exclude_franchises=true`, `independent=true`, `state`, and `query`
 *    (e.g. "precision machining" or "commercial HVAC" in "OH") to size 20+ year independent
 *    operators while filtering out franchise chains.
 * 2. Stage 2 - $0.00 Keyless Open-Web Filing Signals:
 *    Calls `preview_market_records` (`record_type="hiring_signal"` and `record_type="news_signal"`)
 *    to surface live executive/leadership hiring (`rec_hir_*`) and expansion/bankruptcy/WARN news
 *    signals (`rec_nws_*`).
 * 3. Stage 3 - $0.01 Record + $0.00 `include_site=1` Facility Site Screening + $0.03 Parcel Deed:
 *    Calls `GET /api/v1/records/{id}?include_site=1` (or MCP `get_record` with `include_site: true`)
 *    when `DEALPORT_API_KEY` / `DP_API_KEY` is provided (and runs cleanly in `--demo` / `--preview`
 *    keyless mode without an API key), summarizing USGS elevation, FEMA flood hazard zone, EPA
 *    proximity, building footprint, and OpenInfraMap grid/substation context alongside
 *    `lookup_property` ($0.03 per 50-state parcel hit, $0.00 on miss).
 * 4. Stage 4 - $0.09 Verified Founder / LLC Principal Hit ($0.00 on Miss) & Cited Project Brief:
 *    Resolves the human founder or Managing Member behind the operating or property-holding LLC
 *    (`resolve_llc_owner` / `find_owner`), syncs qualified records to a Dealport `Project` ($0.00),
 *    and emits a cited origination `Project` brief JSON/Markdown table with itemized USD cost.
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
  getRecordCompat,
  listMcpTools,
  previewCompaniesCompat,
  previewMarketRecordsCompat,
  resolveDealportApiKey,
  sanitizeAsciiDashes,
  sanitizeDealportPayload,
  searchCompaniesCompat,
} from '../../shared/mcp.mjs';

const STARTER_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SAMPLE_SITES_CSV = resolve(STARTER_DIR, 'examples', 'sample-succession-sites.csv');

export const SUCCESSION_QUERY_NAICS_PRESETS = [
  { match: /\b(precision\s+machin|cnc|machine\s+shop|tool\s+and\s+die|tooling|machining)\b/i, naics: ['3327', '3335'] },
  { match: /\b(commercial\s+hvac|hvac|mechanical|chiller|boiler|plumbing)\b/i, naics: ['2382', '238'] },
  { match: /\b(metal\s+fab|sheet\s+metal|structural\s+metal|fabrication|welding)\b/i, naics: ['3323'] },
  { match: /\b(electrical|switchgear|substation\s+contractor)\b/i, naics: ['238210'] },
  { match: /\b(environmental|remediation|waste)\b/i, naics: ['562'] },
  { match: /\b(testing\s+lab|calibration|inspection\s+lab|laboratory)\b/i, naics: ['541380'] },
  { match: /\b(cold\s+storage|warehous|logistics|freight)\b/i, naics: ['493', '488510'] },
  { match: /\b(manufactur|industrial\s+plant)\b/i, naics: ['31', '32', '33'] },
];

const ENTITY_RE =
  /\b(llc|l\.l\.c\.|inc|corp|corporation|lp|l\.p\.|llp|pllc|holdings|holding|realty|properties|partners|associates|trust|group|ventures|enterprises|logistics|services|management|company|co)\b/i;

const ROLE_MAILBOX_PREFIXES = new Set([
  'info',
  'sales',
  'support',
  'admin',
  'office',
  'contact',
  'hello',
  'team',
  'billing',
  'accounts',
  'inquiries',
  'mail',
  'reception',
  'service',
  'customerservice',
]);

export function isEntityName(name) {
  if (!name || typeof name !== 'string') return false;
  return ENTITY_RE.test(name);
}

export function isRoleMailbox(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return false;
  const local = email.trim().toLowerCase().split('@')[0];
  const base = local.split('+')[0].split('.')[0];
  return ROLE_MAILBOX_PREFIXES.has(local) || ROLE_MAILBOX_PREFIXES.has(base);
}

/**
 * Maps an operator search phrase (e.g. "precision machining" or "commercial HVAC")
 * into Dealport NAICS codes or a normalized name prefix when no explicit `--naics` is passed.
 */
export function resolveSuccessionQueryFilters(queryText, explicitNaics = []) {
  const cleanNaics = toList(explicitNaics);
  const trimmedQuery = typeof queryText === 'string' ? queryText.trim() : '';
  if (cleanNaics.length > 0) {
    return { naics: cleanNaics, name_starts_with: undefined, matched_preset: false };
  }
  if (!trimmedQuery) {
    return { naics: [], name_starts_with: undefined, matched_preset: false };
  }
  for (const preset of SUCCESSION_QUERY_NAICS_PRESETS) {
    if (preset.match.test(trimmedQuery)) {
      return { naics: [...preset.naics], name_starts_with: undefined, matched_preset: true };
    }
  }
  return { naics: [], name_starts_with: trimmedQuery, matched_preset: false };
}

function readMeasurementNumber(measurements, ...keys) {
  if (!measurements || typeof measurements !== 'object') return null;
  for (const key of keys) {
    const item = measurements[key];
    if (item && typeof item === 'object' && item.status !== 'failed' && item.value !== null && item.value !== undefined) {
      const n = Number(item.value);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * Normalizes `$0.00` `include_site=1` physical facility, utility, flood, elevation, and EPA screening data.
 */
export function summarizeSiteIntelligence(site) {
  if (!site || typeof site !== 'object') {
    return {
      available: false,
      elevation_m: null,
      elevation_ft: null,
      facility_footprint_sqft: null,
      building_height_m: null,
      building_floors: null,
      building_class: null,
      flood_zone: null,
      in_floodplain: null,
      nearest_superfund_m: null,
      nearest_brownfield_m: null,
      open_lust_1km_count: null,
      nearest_substation_m: null,
      nearest_substation_kv: null,
      water_service: null,
      sewer_service: null,
      in_opportunity_zone: null,
      environmental_flag: 'not_screened',
      summary_line: 'No site_intelligence returned',
      citations: [],
    };
  }

  const measurements = site.measurements && typeof site.measurements === 'object' ? site.measurements : {};
  const elevationM =
    typeof site.elevation_m === 'number' && Number.isFinite(site.elevation_m)
      ? site.elevation_m
      : readMeasurementNumber(measurements, 'usgs_elevation_m', 'elevation_m', 'ground_elevation_m');
  const elevationFt = elevationM !== null ? Math.round(elevationM * 3.28084) : null;

  const footprintSqft =
    site.facility_footprint_sqft !== null && site.facility_footprint_sqft !== undefined
      ? Number(site.facility_footprint_sqft)
      : null;
  const heightM =
    site.building_height_m !== null && site.building_height_m !== undefined ? Number(site.building_height_m) : null;
  const floors =
    site.building_floors !== null && site.building_floors !== undefined ? Number(site.building_floors) : null;
  const buildingClass = site.building_class ? sanitizeAsciiDashes(String(site.building_class)) : null;

  const floodZone = site.flood_zone ? sanitizeAsciiDashes(String(site.flood_zone)) : null;
  const inFloodplain = typeof site.in_floodplain === 'boolean' ? site.in_floodplain : null;

  const superfundM =
    site.nearest_superfund_m !== null && site.nearest_superfund_m !== undefined
      ? Math.round(Number(site.nearest_superfund_m))
      : null;
  const brownfieldM =
    site.nearest_brownfield_m !== null && site.nearest_brownfield_m !== undefined
      ? Math.round(Number(site.nearest_brownfield_m))
      : null;
  const lustCount =
    site.open_lust_1km_count !== null && site.open_lust_1km_count !== undefined
      ? Number(site.open_lust_1km_count)
      : null;

  const substationM =
    site.nearest_substation_m !== null && site.nearest_substation_m !== undefined
      ? Math.round(Number(site.nearest_substation_m))
      : null;
  const substationKv =
    site.nearest_substation_kv !== null && site.nearest_substation_kv !== undefined
      ? Number(site.nearest_substation_kv)
      : null;

  const waterService = typeof site.water_service === 'boolean' ? site.water_service : null;
  const sewerService = typeof site.sewer_service === 'boolean' ? site.sewer_service : null;
  const inOpportunityZone = typeof site.in_opportunity_zone === 'boolean' ? site.in_opportunity_zone : null;

  let environmentalFlag = 'clear';
  if (inFloodplain === true || (superfundM !== null && superfundM < 500)) {
    environmentalFlag = 'elevated_review';
  } else if ((brownfieldM !== null && brownfieldM < 500) || (lustCount !== null && lustCount >= 3)) {
    environmentalFlag = 'monitor';
  }

  const citations = [];
  for (const val of Object.values(measurements)) {
    if (val && typeof val === 'object' && typeof val.source_url === 'string' && val.source_url.trim()) {
      const cleanUrl = val.source_url.trim();
      if (!citations.includes(cleanUrl)) citations.push(cleanUrl);
    }
  }

  const parts = [];
  if (footprintSqft !== null) parts.push(`${footprintSqft.toLocaleString('en-US')} sqft footprint`);
  if (elevationM !== null) parts.push(`USGS ${elevationM}m (${elevationFt}ft)`);
  if (floodZone || inFloodplain !== null) {
    parts.push(`FEMA ${floodZone || (inFloodplain ? 'Floodplain' : 'Outside SFHA')}`);
  }
  if (superfundM !== null || lustCount !== null) {
    const epaBits = [];
    if (superfundM !== null) epaBits.push(`Superfund ${(superfundM / 1000).toFixed(1)}km`);
    if (lustCount !== null) epaBits.push(`LUST<=1km: ${lustCount}`);
    parts.push(`EPA (${epaBits.join(', ')})`);
  }
  if (substationM !== null) {
    parts.push(
      `Substation ${(substationM / 1000).toFixed(1)}km${substationKv ? ` (${substationKv}kV)` : ''}`
    );
  }

  return {
    available: true,
    elevation_m: elevationM,
    elevation_ft: elevationFt,
    facility_footprint_sqft: footprintSqft,
    building_height_m: heightM,
    building_floors: floors,
    building_class: buildingClass,
    flood_zone: floodZone,
    in_floodplain: inFloodplain,
    nearest_superfund_m: superfundM,
    nearest_brownfield_m: brownfieldM,
    open_lust_1km_count: lustCount,
    nearest_substation_m: substationM,
    nearest_substation_kv: substationKv,
    water_service: waterService,
    sewer_service: sewerService,
    in_opportunity_zone: inOpportunityZone,
    environmental_flag: environmentalFlag,
    summary_line: parts.join(' | ') || 'Point site measurements resolved ($0.00)',
    citations,
  };
}

function deriveSuccessionScore({ siteSummary, parcelFound, verifiedPrincipal, environmentalFlag }) {
  let score = 58;
  if (siteSummary?.available) score += 12;
  if (environmentalFlag === 'clear') score += 6;
  else if (environmentalFlag === 'elevated_review') score -= 8;
  if (parcelFound) score += 10;
  if (verifiedPrincipal) score += 14;
  return Math.max(0, Math.min(100, score));
}

function deriveVerdict(score) {
  if (score >= 85) return 'priority';
  if (score >= 70) return 'qualified';
  if (score >= 55) return 'watch';
  return 'pass';
}

/**
 * Renders a cited Markdown Origination Project Brief with itemized plain-USD costs.
 */
export function renderSuccessionSiteBriefMarkdown(report) {
  const isPreview = report.status === 'preview_only';
  const s1 = report.stage1_succession_sizing || {};
  const s2 = report.stage2_open_web_signals || {};
  const modeLabel = isPreview
    ? report.keyless
      ? 'Keyless `$0.00` Live MCP Succession & Signals Preview (`https://app.dealport.com/api/mcp`)'
      : 'Authenticated `$0.00` Succession & Signals Preview'
    : `Authenticated 4-Stage Run (Spent \`${formatUsd(report.spent_usd)}\` of \`${formatUsd(report.max_spend_usd)}\` cap)`;

  const lines = [
    `# Dealport Succession & Facility Screening Brief: ${report.project_name}`,
    '',
    `- **Pipeline Status:** \`${report.status}\` (${modeLabel})`,
    `- **Stage 1 - 20+ Year Non-Franchise Operators (\`$0.00\`):** ${s1.companies_matching ?? 0} companies in ${report.filters?.state || 'US'} (\`founded_before=${s1.founded_before ?? 2006}\`, \`exclude_franchises=${Boolean(s1.exclude_franchises)}\`${report.filters?.query ? `, query="${sanitizeAsciiDashes(report.filters.query)}"` : ''})`,
    `- **Stage 2 - Live Open-Web Catalyst Filings (\`$0.00\`):** ${s2.hiring_signals_matching ?? 0} \`hiring_signal\` records (\`rec_hir_*\`) + ${s2.news_signals_matching ?? 0} \`news_signal\` records (\`rec_nws_*\`)`,
    `- **Total Spend:** ${formatUsd(report.spent_usd)}${report.max_spend_usd !== null ? ` / ${formatUsd(report.max_spend_usd)} ceiling` : ' ($0.00 preview)'}`,
  ];

  if (report.project?.project_url) {
    lines.push(`- **Dealport Project:** ${report.project.project_url}`);
  }

  // Stage 1 & Stage 2 tables
  const sampleCos = s1.sample_companies || [];
  if (sampleCos.length > 0) {
    lines.push(
      '',
      '## Stage 1: Sample 20+ Year Independent Non-Franchise Operators (`$0.00`)',
      '',
      '| Company ID | Operator | Location | Employees | Revenue Band | Independent |',
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const c of sampleCos) {
      lines.push(
        `| \`${c.id || 'n/a'}\` | ${sanitizeAsciiDashes(c.name || 'n/a')} | ${[c.city, c.state].filter(Boolean).join(', ')} | ${sanitizeAsciiDashes(c.employee_band || 'n/a')} | ${sanitizeAsciiDashes(c.revenue_band || 'n/a')} | ${c.independent ? 'Yes' : 'No'} |`
      );
    }
  }

  const combinedSignals = [
    ...(s2.sample_hiring_signals || []).slice(0, 3),
    ...(s2.sample_news_signals || []).slice(0, 3),
  ];
  if (combinedSignals.length > 0) {
    lines.push(
      '',
      '## Stage 2: Live Executive Hiring (`rec_hir_*`) & News Catalyst (`rec_nws_*`) Signals (`$0.00`)',
      '',
      '| Record ID | Record Type / Subtype | Entity | State | Filed On | Signal Summary |',
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const sig of combinedSignals) {
      lines.push(
        `| \`${sig.id || 'n/a'}\` | \`${sig.record_type || 'signal'}\` / \`${sig.subtype || 'n/a'}\` | ${sanitizeAsciiDashes(sig.entity_name || 'n/a')} | ${sig.state || 'US'} | ${sig.filed_on || 'n/a'} | ${sanitizeAsciiDashes(sig.title || '')} |`
      );
    }
  }

  if (isPreview) {
    const est = report.estimated_paid_ceiling_usd || {};
    lines.push(
      '',
      '## Itemized Plain-USD Rate Card & Worst-Case Ceiling for Stages 3 & 4',
      '',
      '| Stage | Action / Endpoint | Unit Rate (USD) | Worst-Case Ceiling |',
      '| --- | --- | --- | --- |',
      `| Stage 1 | \`preview_companies\` (\`founded_before=${s1.founded_before ?? 2006}\`, \`exclude_franchises=true\`) | $0.00 | $0.00 |`,
      '| Stage 2 | `preview_market_records` (`hiring_signal` + `news_signal`) | $0.00 | $0.00 |',
      `| Stage 3A | \`search_companies\` + \`get_record?include_site=1\` (\`include_site\` is $0.00) | $0.01 / Record | ${formatUsd(est.records_and_site_usd ?? 0.06)} |`,
      `| Stage 3B | \`lookup_property\` (50-state county deed & APN, $0.00 miss) | $0.03 / parcel | ${formatUsd(est.parcel_lookups_usd ?? 0.09)} |`,
      `| Stage 4 | \`resolve_llc_owner\` / \`find_owner\` ($0.00 on miss or role mailbox) | $0.09 / verified hit | ${formatUsd(est.principal_resolution_usd ?? 0.27)} |`,
      '| Project | `create_project` + `add_to_project` + `annotate_companies` | $0.00 | $0.00 |',
      `| **Total** | **Pass \`--max-spend-usd ${Number(est.total_ceiling_usd ?? 0.42).toFixed(2)}\` with \`DEALPORT_API_KEY\` / \`DP_API_KEY\`** | - | **${formatUsd(est.total_ceiling_usd ?? 0.42)}** |`
    );
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    '',
    `- **Blocklist Shield Exclusions (\`$0.00\`):** ${report.blocklist_excluded_count}`,
    `- **Candidates Screened:** ${report.candidates.length} (Facility sites screened: ${report.sites_screened_count}, Parcels resolved: ${report.parcels_resolved_count}, Verified founders/principals: ${report.principals_resolved_count})`,
    '',
    '## Stage 3 & 4: Screened Facilities, 50-State Deeds & Verified Founders / LLC Principals',
    '',
    '| Score | Operator / Entity | Facility Site Screen (`$0.00` `include_site=1`) | 50-State Parcel & Deed LLC | Verified Founder / Principal | Direct Contact | Cost (USD) | Primary Citations |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |'
  );

  for (const c of report.candidates) {
    const siteCol = c.site_screening?.available
      ? sanitizeAsciiDashes(c.site_screening.summary_line)
      : c.site_status || 'Not screened';
    const parcelCol = c.parcel?.found
      ? [
          c.deed_owner_llc ? sanitizeAsciiDashes(c.deed_owner_llc) : null,
          c.parcel.apn ? `APN ${c.parcel.apn}` : null,
          c.parcel.building_sqft ? `${Number(c.parcel.building_sqft).toLocaleString('en-US')} sqft` : null,
          c.parcel.assessed_value_usd
            ? `Assessed $${Number(c.parcel.assessed_value_usd).toLocaleString('en-US')}`
            : null,
        ]
          .filter(Boolean)
          .join(', ')
      : c.parcel_status || 'No parcel';
    const principalCol = c.principal?.name
      ? `${sanitizeAsciiDashes(c.principal.name)}${c.principal.role ? ` (${sanitizeAsciiDashes(c.principal.role)})` : ''}`
      : c.resolution_status;
    const contactCol = [c.principal?.phone, c.principal?.email].filter(Boolean).join(' / ') || 'n/a ($0.00)';
    const citeCol = (c.citations || []).slice(0, 2).join(' ') || 'n/a';

    lines.push(
      `| **${c.score}/100** (\`${c.verdict}\`) | ${sanitizeAsciiDashes(c.entity_name || 'n/a')} | ${siteCol} | ${parcelCol} | ${principalCol} | ${contactCol} | ${formatUsd(c.step_cost_usd)} | ${citeCol} |`
    );
  }

  const cb = report.cost_breakdown_usd || {};
  lines.push(
    '',
    '## Transparent Itemized Plain-USD Spend Summary',
    '',
    '| Stage | Step | Spent (USD) |',
    '| --- | --- | --- |',
    `| Stage 1 | Succession market sizing (\`preview_companies\`, \`founded_before=${s1.founded_before ?? 2006}\`, \`exclude_franchises=true\`) | $0.00 |`,
    '| Stage 2 | Open-web catalyst preview (`preview_market_records`: `hiring_signal` + `news_signal`) | $0.00 |',
    `| Stage 3A | Company search + cited \`Record\`s with \`include_site=1\` ($0.00 site intel) | ${formatUsd((cb.company_search_usd || 0) + (cb.record_and_site_usd || 0))} |`,
    `| Stage 3B | 50-state parcel & county deed lookup (\`lookup_property\`) | ${formatUsd(cb.parcel_lookup_usd || 0)} |`,
    `| Stage 4 | Founder & LLC principal resolution (\`resolve_llc_owner\` / \`find_owner\`) | ${formatUsd(cb.principal_resolution_usd || 0)} |`,
    '| Project | Dealport `Project` writeback (`create_project`, `add_to_project`, `annotate_companies`) | $0.00 |',
    `| **Total** | **Cumulative Session Spend (Cap: ${formatUsd(report.max_spend_usd)})** | **${formatUsd(report.spent_usd)}** |`
  );

  return `${lines.join('\n')}\n`;
}

export async function runFounderSuccessionSiteScreener(options = {}) {
  const state = options.state ? String(options.state).trim().toUpperCase() : 'OH';
  const city = options.city ? String(options.city).trim() : undefined;
  const zip = options.zip ? String(options.zip).trim() : undefined;
  const queryText = options.query ?? options.q ? String(options.query ?? options.q).trim() : undefined;
  const foundedBefore =
    options.foundedBefore !== undefined && options.foundedBefore !== null
      ? Math.round(Number(options.foundedBefore))
      : 2006;
  const excludeFranchises =
    options.excludeFranchises !== undefined ? Boolean(options.excludeFranchises) : true;
  const independent = options.independent !== undefined ? Boolean(options.independent) : true;
  const minEmployees =
    options.minEmployees !== undefined && options.minEmployees !== null
      ? Number(options.minEmployees)
      : undefined;
  const maxEmployees =
    options.maxEmployees !== undefined && options.maxEmployees !== null
      ? Number(options.maxEmployees)
      : undefined;
  const limit = Math.max(1, Math.min(50, Number(options.limit ?? 3)));
  const previewOnly = Boolean(options.preview || options.previewOnly || options.demo);
  const projectName = sanitizeAsciiDashes(
    options.projectName || '20+ Year Founder Succession & Facility Screening'
  );

  const rawCap = options.maxSpendUsd !== undefined ? options.maxSpendUsd : options.maxUsd;
  const maxSpendUsd = rawCap !== undefined && rawCap !== null ? Number(rawCap) : null;

  if (!previewOnly && (maxSpendUsd === null || !Number.isFinite(maxSpendUsd) || maxSpendUsd < 0)) {
    throw new Error(
      'Explicit --max-spend-usd <cap> is required before running paid Stage 3 & Stage 4 Record, parcel, and founder/LLC resolution steps. Pass --demo or --preview for $0.00 keyless execution.'
    );
  }

  const fetchImpl = options.fetch || globalThis.fetch;
  const resolvedKey = resolveDealportApiKey({ apiKey: options.apiKey, env: options.env });

  const client =
    options.client ||
    new Dealport({
      apiKey: resolvedKey || undefined,
      baseUrl: options.baseUrl,
      configDir: options.configDir,
      env: options.env,
      fetch: fetchImpl,
    });

  const baseUrl =
    client.baseUrl ||
    options.baseUrl ||
    options.env?.DP_API_URL ||
    options.env?.DEALPORT_API_URL ||
    process.env.DP_API_URL ||
    process.env.DEALPORT_API_URL ||
    DEFAULT_BASE_URL;
  const hasApiKey = Boolean(client.apiKey && String(client.apiKey).trim());

  if (!previewOnly && !hasApiKey) {
    throw new Error(
      'Missing DEALPORT_API_KEY / DP_API_KEY. Create an API key ($5.00 free starting balance) at https://app.dealport.com/connect?tab=keys or pass --demo / --preview for $0.00 keyless sizing.'
    );
  }

  const explicitSites = [...(options.sites || [])];
  if (options.sitesCsvPath) {
    const csvRaw = readFileSync(resolve(process.cwd(), options.sitesCsvPath), 'utf8');
    const { records } = parseCsvRecords(csvRaw);
    for (const row of records) {
      if (row.address || row.apn || row.company_id) {
        explicitSites.push({
          company_id: row.company_id || undefined,
          address: row.address || undefined,
          city: row.city || city,
          state: row.state || state,
          zip: row.zip || zip,
          apn: row.apn || undefined,
          llc_name: row.llc_name || undefined,
          record_note: row.record_note || undefined,
        });
      }
    }
  }

  // =========================================================================
  // STAGE 1: $0.00 Keyless Market & 20+ Year Founder Succession Sizing
  // =========================================================================
  const resolvedQuery = resolveSuccessionQueryFilters(queryText, options.naics);
  const companyFilters = {
    state,
    ...(city ? { cities: [city] } : {}),
    ...(resolvedQuery.naics.length > 0 ? { naics: resolvedQuery.naics } : {}),
    ...(resolvedQuery.name_starts_with ? { name_starts_with: resolvedQuery.name_starts_with } : {}),
    ...(minEmployees !== undefined ? { min_employees: minEmployees } : {}),
    ...(maxEmployees !== undefined ? { max_employees: maxEmployees } : {}),
    founded_before: foundedBefore,
    exclude_franchises: excludeFranchises,
    independent,
  };

  // =========================================================================
  // STAGE 2: $0.00 Keyless Open-Web Filing Signals (`hiring_signal` & `news_signal`)
  // =========================================================================
  const signalStateFilter = options.signalState ? String(options.signalState).trim().toUpperCase() : undefined;
  const hiringFilter = {
    record_type: 'hiring_signal',
    ...(signalStateFilter ? { state: signalStateFilter } : {}),
    ...(options.hiringSubtype ? { subtype: String(options.hiringSubtype).trim() } : {}),
  };
  const newsFilter = {
    record_type: 'news_signal',
    ...(signalStateFilter ? { state: signalStateFilter } : {}),
    ...(options.newsSubtype ? { subtype: String(options.newsSubtype).trim() } : {}),
  };

  const authClientOrNull = hasApiKey && !options.forceKeylessMcp ? client : null;
  const [companyPreview, hiringPreview, newsPreview, verifiedMcpTools] = await Promise.all([
    previewCompaniesCompat(authClientOrNull, companyFilters, { baseUrl, fetchImpl }),
    previewMarketRecordsCompat(authClientOrNull, hiringFilter, { baseUrl, fetchImpl }),
    previewMarketRecordsCompat(authClientOrNull, newsFilter, { baseUrl, fetchImpl }),
    previewOnly && !hasApiKey ? listMcpTools({ baseUrl, fetchImpl }).catch(() => []) : Promise.resolve([]),
  ]);

  const stage1SuccessionSizing = {
    companies_matching: Number(companyPreview?.matching_count ?? 0),
    tam_gate_passed: Boolean(companyPreview?.tam_gate_passed),
    founded_before: foundedBefore,
    exclude_franchises: excludeFranchises,
    independent,
    resolved_naics: resolvedQuery.naics,
    sample_companies: Array.isArray(companyPreview?.sample) ? companyPreview.sample : [],
    cost_usd: 0,
  };

  const stage2OpenWebSignals = {
    hiring_signals_matching: Number(hiringPreview?.total_matching ?? hiringPreview?.matching_count ?? 0),
    news_signals_matching: Number(newsPreview?.total_matching ?? newsPreview?.matching_count ?? 0),
    sample_hiring_signals: Array.isArray(hiringPreview?.sample) ? hiringPreview.sample : [],
    sample_news_signals: Array.isArray(newsPreview?.sample) ? newsPreview.sample : [],
    cost_usd: 0,
    ...(verifiedMcpTools.length ? { mcp_tool_count: verifiedMcpTools.length } : {}),
  };

  const estTargets = limit + explicitSites.length;
  const estimatedPaidCeiling = {
    records_and_site_usd: roundUsd(limit * 0.02 + explicitSites.filter((s) => s.company_id).length * 0.01),
    parcel_lookups_usd: roundUsd(estTargets * 0.03),
    principal_resolution_usd: roundUsd(estTargets * 0.09),
  };
  estimatedPaidCeiling.total_ceiling_usd = roundUsd(
    estimatedPaidCeiling.records_and_site_usd +
      estimatedPaidCeiling.parcel_lookups_usd +
      estimatedPaidCeiling.principal_resolution_usd
  );

  if (previewOnly) {
    const previewReport = {
      status: 'preview_only',
      keyless: !hasApiKey,
      project_name: projectName,
      filters: {
        state,
        city: city || null,
        query: queryText || null,
        naics: resolvedQuery.naics,
        founded_before: foundedBefore,
        exclude_franchises: excludeFranchises,
      },
      stage1_succession_sizing: stage1SuccessionSizing,
      stage2_open_web_signals: stage2OpenWebSignals,
      estimated_paid_ceiling_usd: estimatedPaidCeiling,
      spent_usd: 0,
      max_spend_usd: maxSpendUsd,
      candidates: [],
      ledger: [],
    };
    previewReport.markdown = renderSuccessionSiteBriefMarkdown(previewReport);
    if (options.outMdPath) {
      writeFileSync(resolve(process.cwd(), options.outMdPath), previewReport.markdown, 'utf8');
    }
    if (options.outJsonPath) {
      writeFileSync(resolve(process.cwd(), options.outJsonPath), JSON.stringify(previewReport, null, 2), 'utf8');
    }
    return previewReport;
  }

  // =========================================================================
  // STAGE 3: $0.01 Record + $0.00 `include_site=1` Screening + $0.03 Parcel
  // =========================================================================
  const budget = new BudgetTracker(maxSpendUsd);
  let budgetHalted = false;
  const costBreakdown = {
    company_search_usd: 0,
    record_and_site_usd: 0,
    parcel_lookup_usd: 0,
    principal_resolution_usd: 0,
  };

  // Check Anti-Collision Shield ($0.00)
  const blocklistRes = await client.blocklist.list();
  const blocklistIndex = buildBlocklistIndex(blocklistRes);
  const blocklistExcluded = [];
  const candidates = [];

  // 3A. Discover 20+ year non-franchise companies (`search_companies`: $0.01/company)
  const explicitCompanyIds = toList(options.companyIds);
  if (!options.skipCompanySearch && explicitCompanyIds.length === 0) {
    const expectedSearchUsd = roundUsd(limit * 0.01);
    if (budget.canAfford(expectedSearchUsd)) {
      const searchRes = await searchCompaniesCompat(client, { ...companyFilters, limit });
      const rows = Array.isArray(searchRes?.data) ? searchRes.data : [];
      const searchCost =
        typeof searchRes?.cost_usd === 'number' ? searchRes.cost_usd : roundUsd(rows.length * 0.01);
      budget.record('search_companies', searchCost, { count: rows.length, state, founded_before: foundedBefore });
      costBreakdown.company_search_usd = roundUsd(costBreakdown.company_search_usd + searchCost);

      for (const co of rows) {
        const companyId = co.id || null;
        const entityName = sanitizeAsciiDashes(co.name || '');
        const domain = normalizeDomain(co.website || co.domain || '');
        const blocked = blocklistIndex.match({ companyId, domain, name: entityName });
        if (blocked) {
          blocklistExcluded.push({
            entity_name: entityName,
            company_id: companyId,
            reason: blocked.reason,
            source: 'company_search',
          });
          continue;
        }
        candidates.push({
          candidate_id: companyId || entityName,
          source_kind: 'succession_company',
          company_id: companyId,
          entity_name: entityName,
          domain: domain || null,
          address: co.street || co.address?.street || '',
          city: co.city || co.address?.city || city || '',
          state: co.state || co.address?.state || state,
          zip: co.zip || co.address?.zip || zip || '',
          deed_owner_llc: isEntityName(entityName) ? entityName : null,
          site_screening: null,
          site_status: 'pending',
          parcel: null,
          parcel_status: 'pending',
          principal: co.owner?.name
            ? {
                name: sanitizeAsciiDashes(co.owner.name),
                role: sanitizeAsciiDashes(co.owner.role || 'Founder / Officer'),
                phone: null,
                email: null,
              }
            : null,
          resolution_status: 'pending',
          basis: co.revenue?.basis || co.employees?.basis || 'filed',
          citations: [],
          step_cost_usd: rows.length > 0 ? roundUsd(searchCost / rows.length) : 0,
        });
      }
    } else {
      budgetHalted = true;
    }
  } else {
    for (const cid of explicitCompanyIds) {
      const blocked = blocklistIndex.match({ companyId: cid });
      if (blocked) {
        blocklistExcluded.push({ entity_name: cid, company_id: cid, reason: blocked.reason, source: 'company_id' });
        continue;
      }
      candidates.push({
        candidate_id: cid,
        source_kind: 'explicit_company_id',
        company_id: cid,
        entity_name: '',
        domain: null,
        address: '',
        city: city || '',
        state,
        zip: zip || '',
        deed_owner_llc: null,
        site_screening: null,
        site_status: 'pending',
        parcel: null,
        parcel_status: 'pending',
        principal: null,
        resolution_status: 'pending',
        basis: 'filed',
        citations: [],
        step_cost_usd: 0,
      });
    }
  }

  for (const sq of explicitSites) {
    const blocked = sq.llc_name || sq.company_id
      ? blocklistIndex.match({ companyId: sq.company_id, name: sq.llc_name })
      : null;
    if (blocked) {
      blocklistExcluded.push({
        entity_name: sq.llc_name || sq.address,
        company_id: sq.company_id || null,
        reason: blocked.reason,
        source: 'explicit_site',
      });
      continue;
    }
    candidates.push({
      candidate_id: sq.company_id || sq.apn || sq.address || `site_${candidates.length + 1}`,
      source_kind: 'explicit_site',
      company_id: sq.company_id || null,
      entity_name: sanitizeAsciiDashes(sq.llc_name || sq.record_note || sq.address || ''),
      domain: null,
      address: sq.address || '',
      city: sq.city || city || '',
      state: sq.state || state,
      zip: sq.zip || zip || '',
      apn: sq.apn || null,
      deed_owner_llc: sq.llc_name || null,
      site_screening: null,
      site_status: sq.company_id ? 'pending' : 'parcel_only_input',
      parcel: null,
      parcel_status: 'pending',
      principal: null,
      resolution_status: 'pending',
      basis: 'filed',
      citations: [],
      step_cost_usd: 0,
    });
  }

  // 3B. Open company `Record` with `$0.00` `include_site=1` physical facility screening ($0.01 Record, $0.00 repeat)
  let sitesScreenedCount = 0;
  for (const cand of candidates) {
    if (!cand.company_id) continue;
    if (!budget.canAfford(0.01)) {
      budgetHalted = true;
      cand.site_status = 'halted_max_spend_usd';
      continue;
    }

    const recEnvelope = await getRecordCompat(client, cand.company_id, {
      includeSite: true,
      viaMcp: Boolean(options.viaMcp),
      baseUrl,
      fetchImpl,
    });
    const recData = recEnvelope?.data ?? recEnvelope?.record ?? recEnvelope ?? {};
    const recCost = typeof recEnvelope?.cost_usd === 'number' ? recEnvelope.cost_usd : 0.01;
    budget.record('get_record_include_site', recCost, { company_id: cand.company_id, include_site: true });
    costBreakdown.record_and_site_usd = roundUsd(costBreakdown.record_and_site_usd + recCost);
    cand.step_cost_usd = roundUsd(cand.step_cost_usd + recCost);

    if (recData.name && !cand.entity_name) {
      cand.entity_name = sanitizeAsciiDashes(recData.name);
    }
    if (recData.website && !cand.domain) {
      cand.domain = normalizeDomain(recData.website);
    }
    const addrObj = recData.address && typeof recData.address === 'object' ? recData.address : {};
    if (!cand.address && (addrObj.street || recData.street)) {
      cand.address = addrObj.street || recData.street || '';
    }
    if (!cand.city && (addrObj.city || recData.city)) {
      cand.city = addrObj.city || recData.city || '';
    }
    if (!cand.state && (addrObj.state || recData.state)) {
      cand.state = addrObj.state || recData.state || state;
    }
    if (!cand.zip && (addrObj.zip || recData.zip)) {
      cand.zip = addrObj.zip || recData.zip || '';
    }

    const siteSummary = summarizeSiteIntelligence(recData.site_intelligence);
    cand.site_screening = siteSummary;
    cand.site_status = siteSummary.available ? 'site_screened_0_usd' : 'no_site_coverage';
    if (siteSummary.available) {
      sitesScreenedCount += 1;
      for (const sUrl of siteSummary.citations) {
        if (!cand.citations.includes(sUrl)) cand.citations.push(sUrl);
      }
    }

    if (Array.isArray(recData.sources)) {
      for (const src of recData.sources) {
        if (src?.url && !cand.citations.includes(src.url)) {
          cand.citations.push(src.url);
        }
      }
    }
    if (Array.isArray(recData.people) && recData.people.length > 0 && !cand.principal?.name) {
      const p0 = recData.people[0];
      if (p0?.name) {
        cand.principal = {
          name: sanitizeAsciiDashes(p0.name),
          role: sanitizeAsciiDashes(p0.role || 'Founder / Officer'),
          phone: p0.phone || null,
          email: p0.email && !isRoleMailbox(p0.email) ? p0.email : null,
        };
      }
    }
  }

  // 3C. 50-state property parcel lookup (`lookup_property`: $0.03 hit / $0.00 miss)
  let parcelsResolvedCount = 0;
  for (const cand of candidates) {
    if (!cand.address && !cand.apn) {
      cand.parcel_status = 'no_street_address';
      continue;
    }
    if (!budget.canAfford(0.03)) {
      budgetHalted = true;
      cand.parcel_status = 'halted_max_spend_usd';
      continue;
    }

    const propRes = sanitizeDealportPayload(
      await client.lookupProperty({
        address: cand.address || undefined,
        city: cand.city || undefined,
        state: cand.state || undefined,
        zip: cand.zip || undefined,
        apn: cand.apn || undefined,
      })
    );
    const propCost = typeof propRes?.cost_usd === 'number' ? propRes.cost_usd : propRes?.found ? 0.03 : 0;
    budget.record('lookup_property', propCost, { address: cand.address || cand.apn });
    costBreakdown.parcel_lookup_usd = roundUsd(costBreakdown.parcel_lookup_usd + propCost);
    cand.step_cost_usd = roundUsd(cand.step_cost_usd + propCost);

    if (!propRes?.found) {
      cand.parcel = { found: false };
      cand.parcel_status = 'parcel_miss_0_usd';
      continue;
    }

    parcelsResolvedCount += 1;
    const deedOwner = sanitizeAsciiDashes(propRes.owner_name || '');
    if (deedOwner) {
      const blockedDeed = blocklistIndex.match({ name: deedOwner });
      if (blockedDeed) {
        cand.blocklisted_after_parcel = blockedDeed.reason;
        cand.parcel_status = `excluded_${blockedDeed.reason}`;
        cand.resolution_status = `excluded_${blockedDeed.reason}`;
        blocklistExcluded.push({
          entity_name: deedOwner,
          company_id: cand.company_id,
          reason: blockedDeed.reason,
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
      building_sqft: pd.building_sqft ?? propRes.building_sqft ?? null,
      year_built: pd.year_built ?? propRes.year_built ?? null,
      assessed_value_usd: pd.assessed_value_usd ?? pd.assessed_total ?? propRes.assessed_value_usd ?? null,
      last_sale_price_usd: pd.last_sale_price_usd ?? pd.sale_price ?? propRes.last_sale_price_usd ?? null,
      mailing_address: propRes.mailing_address || null,
      care_of: propRes.care_of || null,
    };
    cand.parcel_status = 'parcel_hit';

    if (deedOwner) {
      const ownerIsEntity = Boolean(propRes.owner_is_entity ?? isEntityName(deedOwner));
      if (ownerIsEntity) {
        cand.deed_owner_llc = deedOwner;
      } else if (!cand.principal?.name) {
        cand.principal = {
          name: deedOwner,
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
  // STAGE 4: $0.09 Verified Founder / LLC Principal Hit ($0.00 on Miss) & Project Sync
  // =========================================================================
  let principalsResolvedCount = 0;

  for (const cand of candidates) {
    if (cand.blocklisted_after_parcel) continue;

    const targetLlc = cand.deed_owner_llc || (isEntityName(cand.entity_name) ? cand.entity_name : null);

    // 4A. Unmask property-holding or operating LLC (`resolve_llc_owner`: $0.09 verified hit / $0.00 miss)
    if (targetLlc && !(cand.principal?.phone || cand.principal?.email)) {
      if (!budget.canAfford(0.09)) {
        budgetHalted = true;
        cand.resolution_status = 'halted_max_spend_usd';
      } else {
        const unmaskRes = sanitizeDealportPayload(
          await client.resolveLlcOwner({
            llcName: targetLlc,
            state: cand.state || state,
            city: cand.city || undefined,
            mailingAddress: cand.parcel?.mailing_address || undefined,
            careOf: cand.parcel?.care_of || undefined,
            propertyAddress: cand.address || undefined,
            companyId: cand.company_id || undefined,
          })
        );
        const unmaskCost = Number(unmaskRes?.cost_usd ?? 0);
        budget.record('resolve_llc_owner', unmaskCost, { llc_name: targetLlc });
        costBreakdown.principal_resolution_usd = roundUsd(
          costBreakdown.principal_resolution_usd + unmaskCost
        );
        cand.step_cost_usd = roundUsd(cand.step_cost_usd + unmaskCost);

        if (unmaskRes?.entity?.linked_company_id && !cand.company_id) {
          cand.company_id = unmaskRes.entity.linked_company_id;
        }

        if (unmaskRes?.person?.name) {
          const cleanEmail = unmaskRes.email && !isRoleMailbox(unmaskRes.email) ? unmaskRes.email : null;
          cand.principal = {
            name: sanitizeAsciiDashes(unmaskRes.person.name),
            role: sanitizeAsciiDashes(unmaskRes.person.role || 'Managing Member'),
            phone: unmaskRes.phone || null,
            email: cleanEmail,
          };
          if (cand.principal.phone || cand.principal.email) {
            principalsResolvedCount += 1;
            cand.resolution_status = 'llc_principal_verified_hit';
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

    // 4B. `find_owner` founder/principal lookup when `company_id` is available ($0.09 verified hit / $0.00 miss)
    if (cand.company_id && !(cand.principal?.phone || cand.principal?.email)) {
      if (!budget.canAfford(0.09)) {
        budgetHalted = true;
        if (cand.resolution_status === 'pending') cand.resolution_status = 'halted_max_spend_usd';
      } else {
        const ownerRes = sanitizeDealportPayload(await client.findOwner(cand.company_id));
        const ownerCost = Number(ownerRes?.cost_usd ?? 0);
        budget.record('find_owner', ownerCost, { company_id: cand.company_id });
        costBreakdown.principal_resolution_usd = roundUsd(
          costBreakdown.principal_resolution_usd + ownerCost
        );
        cand.step_cost_usd = roundUsd(cand.step_cost_usd + ownerCost);

        if (ownerRes?.person?.name) {
          const cleanEmail = ownerRes.email && !isRoleMailbox(ownerRes.email) ? ownerRes.email : null;
          cand.principal = {
            name: sanitizeAsciiDashes(ownerRes.person.name),
            role: sanitizeAsciiDashes(ownerRes.person.role || 'Founder / President'),
            phone: ownerRes.phone || null,
            email: cleanEmail,
          };
          if (cand.principal.phone || cand.principal.email) {
            principalsResolvedCount += 1;
            cand.resolution_status = 'founder_verified_hit';
          } else if (cand.resolution_status === 'pending') {
            cand.resolution_status = 'founder_miss_0_usd';
          }
          if (Array.isArray(ownerRes.sources)) {
            for (const src of ownerRes.sources) {
              if (src?.url && !cand.citations.includes(src.url)) {
                cand.citations.push(src.url);
              }
            }
          }
        } else if (cand.resolution_status === 'pending') {
          cand.resolution_status = 'founder_miss_0_usd';
        }
      }
    }

    cand.score = deriveSuccessionScore({
      siteSummary: cand.site_screening,
      parcelFound: Boolean(cand.parcel?.found),
      verifiedPrincipal: Boolean(cand.principal?.phone || cand.principal?.email),
      environmentalFlag: cand.site_screening?.environmental_flag || 'not_screened',
    });
    cand.verdict = deriveVerdict(cand.score);
  }

  const activeCandidates = candidates.filter((c) => !c.blocklisted_after_parcel);
  const qualifiedCandidates = activeCandidates.filter((c) => c.score >= 70);

  // Persist qualified targets into a Dealport Project ($0.00)
  let projectInfo = null;
  if (qualifiedCandidates.length > 0) {
    const projRes = sanitizeDealportPayload(
      await client.projects.create({
        name: projectName,
        goal: `20+ year non-franchise founder succession and physical facility screening in ${state} (founded_before=${foundedBefore}).`,
        idempotencyKey:
          options.idempotencyKey ||
          `starter06-${state.toLowerCase()}-${foundedBefore}-${projectName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .slice(0, 40)}`,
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
        const sitePart = c.site_screening?.available ? ` Facility: ${c.site_screening.summary_line}.` : '';
        const parcelPart = c.parcel?.apn ? ` Parcel APN ${c.parcel.apn} (${c.deed_owner_llc || 'deed verified'}).` : '';
        const ownerPart = c.principal?.name
          ? ` Principal: ${c.principal.name} (${c.principal.role || 'Principal'}).`
          : '';
        const citePart = c.citations.length > 0 ? ` Sources: ${c.citations.slice(0, 3).join(', ')}` : '';
        return {
          companyId: c.company_id,
          score: c.score,
          verdict: c.verdict,
          rationale: sanitizeAsciiDashes(
            `20+ yr succession candidate (founded<=${foundedBefore}) [basis: ${c.basis}].${sitePart}${parcelPart}${ownerPart}${citePart}`
          ).slice(0, 1950),
          customFields: {
            founded_before: foundedBefore,
            exclude_franchises: excludeFranchises,
            flood_zone: c.site_screening?.flood_zone || null,
            environmental_flag: c.site_screening?.environmental_flag || null,
            parcel_apn: c.parcel?.apn || null,
            principal_verified: Boolean(c.principal?.phone || c.principal?.email),
          },
        };
      });

    if (annotationItems.length > 0) {
      await client.annotateCompanies({
        projectId: projectId !== 'unsorted' ? projectId : undefined,
        projectName,
        agentLabel: 'dealport-starter-06/v0.1.7',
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
    filters: {
      state,
      city: city || null,
      query: queryText || null,
      naics: resolvedQuery.naics,
      founded_before: foundedBefore,
      exclude_franchises: excludeFranchises,
    },
    stage1_succession_sizing: stage1SuccessionSizing,
    stage2_open_web_signals: stage2OpenWebSignals,
    blocklist_excluded_count: blocklistExcluded.length,
    blocklist_excluded: blocklistExcluded,
    sites_screened_count: sitesScreenedCount,
    parcels_resolved_count: parcelsResolvedCount,
    principals_resolved_count: principalsResolvedCount,
    budget_halted: budgetHalted,
    spent_usd: budget.spentUsd,
    max_spend_usd: maxSpendUsd,
    cost_breakdown_usd: costBreakdown,
    project: projectInfo,
    candidates: activeCandidates,
    ledger: budget.events,
  };

  report.markdown = renderSuccessionSiteBriefMarkdown(report);
  if (options.outMdPath) {
    writeFileSync(resolve(process.cwd(), options.outMdPath), report.markdown, 'utf8');
  }
  if (options.outJsonPath) {
    writeFileSync(resolve(process.cwd(), options.outJsonPath), JSON.stringify(report, null, 2), 'utf8');
  }
  return report;
}

function printHelp() {
  console.log(`Dealport V4 Starter Kit 6: 20+ Year Founder Succession & Facility Site Screener

Usage:
  # Keyless $0.00 Stage 1 & Stage 2 live MCP preview (zero API key required):
  npm run starter:succession -- --demo --state OH --query "precision machining"
  npm run starter:succession -- --preview --state OH --founded-before 2006

  # Full 4-stage run (DEALPORT_API_KEY / DP_API_KEY + explicit --max-spend-usd):
  npm run starter:succession -- \\
    --state OH \\
    --query "precision machining" \\
    --founded-before 2006 \\
    --limit 3 \\
    --project "Ohio 20+ Yr Machining Succession" \\
    --max-spend-usd 0.50 \\
    --out-md succession-brief.md \\
    --out-json succession-brief.json

Flags:
  --demo / --preview         Run $0.00 keyless Stage 1 & Stage 2 preview + USD ceiling estimate
  --state <XX>               Two-letter US state code (default: OH)
  --city <name>              Optional city filter
  --query / --q <text>       Sector phrase (e.g. "precision machining", "commercial HVAC") or prefix
  --naics <codes>            Comma-separated NAICS codes or prefixes (e.g. 3327,238220)
  --founded-before <year>    Formation/officer-registry cutoff year (default: 2006 for 20+ yr targets)
  --no-exclude-franchises    Include franchise chains (default excludes franchises)
  --min-employees <n>        Minimum employee headcount
  --max-employees <n>        Maximum employee headcount
  --limit <n>                Max succession candidates to screen in Stage 3 (default: 3)
  --company-id <uuid>        Explicit company UUID(s) to screen with ?include_site=1
  --address <street>         Explicit street address(es) for 50-state parcel lookup
  --sites-csv <path>         CSV with address,city,state,zip,llc_name,record_note
  --via-mcp                  Call MCP get_record(include_site=true) instead of REST ?include_site=1
  --project <name>           Target Dealport Project name
  --max-spend-usd <usd>      Required plain-USD budget cap for paid Stages 3 & 4
  --out-md <path>            Save cited Markdown Origination Brief to disk
  --out-json <path>          Save structured JSON report to disk
  --json                     Print structured JSON output to stdout`);
}

async function main() {
  const { flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || flags.h) {
    printHelp();
    return;
  }

  const addresses = toList(flags.address);
  const explicitSites = addresses.map((addr) => ({
    address: addr,
    city: flags.city ? String(flags.city) : undefined,
    state: flags.state ? String(flags.state).toUpperCase() : 'OH',
    zip: flags.zip ? String(flags.zip) : undefined,
  }));

  const report = await runFounderSuccessionSiteScreener({
    preview: Boolean(flags.preview || flags['preview-only'] || flags.demo),
    state: flags.state,
    city: flags.city,
    zip: flags.zip,
    query: flags.query ?? flags.q,
    naics: flags.naics,
    foundedBefore: toOptionalNumber(flags['founded-before'], 'founded-before'),
    excludeFranchises:
      flags['exclude-franchises'] !== undefined ? Boolean(flags['exclude-franchises']) : true,
    minEmployees: toOptionalNumber(flags['min-employees'], 'min-employees'),
    maxEmployees: toOptionalNumber(flags['max-employees'], 'max-employees'),
    limit: toOptionalNumber(flags.limit, 'limit') ?? 3,
    companyIds: flags['company-id'],
    sites: explicitSites,
    sitesCsvPath: flags['sites-csv'] ? String(flags['sites-csv']) : undefined,
    skipCompanySearch: Boolean(flags['skip-company-search']),
    viaMcp: Boolean(flags['via-mcp']),
    projectName: flags.project ? String(flags.project) : undefined,
    maxSpendUsd: toOptionalNumber(flags['max-spend-usd'] ?? flags['max-usd'], 'max-spend-usd'),
    outMdPath: flags['out-md'] ? String(flags['out-md']) : undefined,
    outJsonPath: flags['out-json'] ? String(flags['out-json']) : undefined,
    apiKey: flags['api-key'] ? String(flags['api-key']) : undefined,
    baseUrl: flags['base-url'] ? String(flags['base-url']) : undefined,
  });

  if (flags.json) {
    const { markdown: _md, ...compact } = report;
    console.log(JSON.stringify(compact, null, 2));
  } else {
    process.stdout.write(report.markdown);
  }
}

const isDirectExecution = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  main().catch((err) => {
    if (err instanceof DealportError && err.isInsufficientBalance) {
      console.error(`Insufficient Dealport USD balance (HTTP 402): ${err.message}`);
      process.exit(2);
    }
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
