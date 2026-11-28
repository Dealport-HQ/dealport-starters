#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dealport, DealportError } from 'dealport';
import {
  BudgetTracker,
  buildBlocklistIndex,
  formatUsd,
  parseCliArgs,
  roundUsd,
  toList,
  toOptionalNumber,
} from '../../shared/args.mjs';
import { parseCsvRecords, stringifyCsv } from '../../shared/csv.mjs';

const ENTITY_RE = /\b(llc|l\.l\.c\.|inc|corp|corporation|lp|l\.p\.|llp|holdings|realty|properties|partners|associates|trust|group|ventures)\b/i;

export function isEntityOwnerName(name) {
  if (!name || typeof name !== 'string') return false;
  return ENTITY_RE.test(name);
}

const DIGEST_CSV_HEADERS = [
  'source_kind',
  'identifier',
  'address',
  'city',
  'state',
  'units_or_sqft',
  'loan_holder',
  'loan_due_year',
  'deed_owner_of_record',
  'owner_is_entity',
  'blocklist_excluded',
  'principal_name',
  'principal_role',
  'principal_phone',
  'principal_email',
  'resolution_status',
  'citation_url',
  'record_url',
  'step_cost_usd',
];

export function renderRadarMarkdown({ projectName, quoteSummary, rows, propertySearchCostUsd, ownerSpentUsd, confirmMaxUsd }) {
  const lines = [
    `# Dealport CRE Loan-Maturity & Parcel Owner Radar: ${projectName}`,
    '',
    `- **Properties Analyzed:** ${rows.length}`,
    `- **Property Discovery Spend:** ${formatUsd(propertySearchCostUsd)}`,
    `- **Owner & LLC Resolution Spend:** ${formatUsd(ownerSpentUsd)}${confirmMaxUsd !== null ? ` (cap: ${formatUsd(confirmMaxUsd)})` : ' (quote-only; pass --confirm-max-usd to resolve)'}`,
  ];

  if (quoteSummary) {
    lines.push(
      `- **NYC Building Owner Quote ($0.00):** ${quoteSummary.owners_to_research} owner(s) across ${quoteSummary.lots_matched} lot(s) at ${formatUsd(quoteSummary.each_usd)}/owner = **${formatUsd(quoteSummary.total_usd)}** (${quoteSummary.quoted_only ? 'quoted only' : 'confirmed & started'})`
    );
  }

  lines.push(
    '',
    '| Type | ID (BBL / Parcel) | Address | Loan / Maturity | Deed Owner | Human Principal | Direct Contact | Citation |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |'
  );

  for (const r of rows) {
    const loanCol = r.loan_holder || r.loan_due_year ? `${r.loan_holder || 'mortgage'} / ${r.loan_due_year || 'n/a'}` : 'parcel deed';
    const principalCol = r.principal_name ? `${r.principal_name}${r.principal_role ? ` (${r.principal_role})` : ''}` : r.resolution_status;
    const contactCol = [r.principal_phone, r.principal_email].filter(Boolean).join(' / ') || 'n/a';
    const citeCol = r.citation_url || r.record_url || 'n/a';
    lines.push(
      `| ${r.source_kind} | \`${r.identifier}\` | ${r.address}, ${r.city}, ${r.state} | ${loanCol} | ${r.deed_owner_of_record || 'n/a'} | ${principalCol} | ${contactCol} | ${citeCol} |`
    );
  }

  return `${lines.join('\n')}\n`;
}

export async function postRadarToSlack(webhookUrl, { projectName, rows, quoteSummary, totalSpentUsd }, fetchImpl = globalThis.fetch) {
  const resolvedPrincipals = rows.filter((r) => r.principal_phone || r.principal_email).length;
  const text = [
    `*Dealport CRE Radar:* ${projectName}`,
    `Properties: ${rows.length} | Verified Human Principals: ${resolvedPrincipals} | Total Spend: ${formatUsd(totalSpentUsd)}`,
    quoteSummary
      ? `NYC Owner Batch: ${quoteSummary.owners_to_research} owner(s), quote ${formatUsd(quoteSummary.total_usd)} (${quoteSummary.quoted_only ? 'quote-only' : 'confirmed'})`
      : null,
  ]
    .filter(Boolean)
    .join('\n');

  const res = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text },
        },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`Slack webhook delivery failed with HTTP ${res.status}`);
  }
  return { delivered: true, status: res.status };
}

export async function runCreLoanMaturityRadar(options = {}) {
  const borough = options.borough ? String(options.borough).trim().toUpperCase() : null;
  const parcelInputs = [...(options.parcels || [])];

  if (options.parcelsCsvPath) {
    const csvText = readFileSync(resolve(process.cwd(), options.parcelsCsvPath), 'utf8');
    const { records } = parseCsvRecords(csvText);
    for (const row of records) {
      if (row.address || row.bbl) {
        parcelInputs.push({
          address: row.address || undefined,
          city: row.city || undefined,
          state: row.state || undefined,
          zip: row.zip || undefined,
          apn: row.apn || undefined,
          bbl: row.bbl || undefined,
        });
      }
    }
  }

  if (!borough && parcelInputs.length === 0) {
    throw new Error('Provide --borough <MN|BK|QN|BX|SI> for NYC building search and/or --address / --parcels-csv for 50-state parcel lookup.');
  }

  const confirmMaxUsd =
    options.confirmMaxUsd !== undefined && options.confirmMaxUsd !== null ? Number(options.confirmMaxUsd) : null;
  const unmaskLlcs = options.unmaskLlcs !== undefined ? Boolean(options.unmaskLlcs) : confirmMaxUsd !== null;
  const projectName = options.projectName || 'CRE Loan Maturity & Parcel Radar';

  const client =
    options.client ||
    new Dealport({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      configDir: options.configDir,
      env: options.env,
      fetch: options.fetch,
    });

  // Check workspace blocklist ($0.00) before resolving owners or unmasking LLCs
  const blocklistRes = await client.blocklist.list();
  const blocklistIndex = buildBlocklistIndex(blocklistRes);

  let propertySearchCostUsd = 0;
  const ownerBudget = new BudgetTracker(confirmMaxUsd);
  const digestRows = [];
  const eligibleBbls = [];

  // 1. Query NYC commercial/multifamily buildings (`searchBuildings`)
  if (borough) {
    const buildingsRes = await client.searchBuildings({
      borough,
      minUnits: options.minUnits,
      loanDueBy: options.loanDueBy,
      loanHolder: options.loanHolder,
      signal: options.signal,
      limit: options.limit ?? 10,
    });
    const buildings = Array.isArray(buildingsRes?.data) ? buildingsRes.data : [];
    const bldgCost =
      typeof buildingsRes?.cost_usd === 'number'
        ? buildingsRes.cost_usd
        : roundUsd(buildings.length * 0.01);
    propertySearchCostUsd = roundUsd(propertySearchCostUsd + bldgCost);

    for (const b of buildings) {
      const ownerOfRecord = b.owner_of_record || '';
      const entityFlag = isEntityOwnerName(ownerOfRecord);
      const blocked = blocklistIndex.match({ name: ownerOfRecord });
      if (!blocked) {
        eligibleBbls.push(b.bbl);
      }
      digestRows.push({
        source_kind: 'nyc_building',
        identifier: b.bbl,
        address: b.address,
        city: b.borough || borough,
        state: 'NY',
        units_or_sqft: b.residential_units != null ? `${b.residential_units} units` : '',
        loan_holder: b.loan?.holder_type || '',
        loan_due_year: b.loan?.estimated_due_year ?? '',
        deed_owner_of_record: ownerOfRecord,
        owner_is_entity: entityFlag,
        blocklist_excluded: Boolean(blocked),
        principal_name: '',
        principal_role: '',
        principal_phone: '',
        principal_email: '',
        resolution_status: blocked ? `excluded_${blocked.reason}` : 'quoted_pending_confirmation',
        citation_url: `https://app.dealport.com/records/${b.bbl}`,
        record_url: `https://app.dealport.com/records/${b.bbl}`,
        step_cost_usd: 0.01,
      });
    }
  }

  // 2. Query 50-state property parcels (`lookupProperty`: $0.03/parcel, $0.00 on miss)
  for (const parcelQuery of parcelInputs) {
    const propRes = await client.lookupProperty({
      ...parcelQuery,
      includePermits: Boolean(options.includePermits),
    });
    const propCost = typeof propRes?.cost_usd === 'number' ? propRes.cost_usd : propRes?.found ? 0.03 : 0;
    propertySearchCostUsd = roundUsd(propertySearchCostUsd + propCost);

    if (!propRes?.found) {
      digestRows.push({
        source_kind: 'us_parcel',
        identifier: parcelQuery.apn || parcelQuery.address || 'unmatched',
        address: parcelQuery.address || '',
        city: parcelQuery.city || '',
        state: parcelQuery.state || '',
        units_or_sqft: '',
        loan_holder: '',
        loan_due_year: '',
        deed_owner_of_record: '',
        owner_is_entity: false,
        blocklist_excluded: false,
        principal_name: '',
        principal_role: '',
        principal_phone: '',
        principal_email: '',
        resolution_status: 'parcel_miss_0_usd',
        citation_url: '',
        record_url: propRes?.board_url || '',
        step_cost_usd: 0,
      });
      continue;
    }

    const ownerName = propRes.owner_name || '';
    const entityFlag = Boolean(propRes.owner_is_entity ?? isEntityOwnerName(ownerName));
    const blocked = blocklistIndex.match({ name: ownerName });
    const firstCite = Array.isArray(propRes.sources) && propRes.sources[0]?.url ? propRes.sources[0].url : '';
    const sqft = propRes.parcel_data?.building_sqft ? `${propRes.parcel_data.building_sqft} sqft` : '';

    digestRows.push({
      source_kind: 'us_parcel',
      identifier: propRes.parcel_key || propRes.apn || propRes.address,
      address: propRes.address || parcelQuery.address || '',
      city: propRes.city || parcelQuery.city || '',
      state: propRes.state || parcelQuery.state || '',
      units_or_sqft: sqft,
      loan_holder: '',
      loan_due_year: '',
      deed_owner_of_record: ownerName,
      mailing_address: propRes.mailing_address || null,
      care_of: propRes.care_of || null,
      owner_is_entity: entityFlag,
      blocklist_excluded: Boolean(blocked),
      principal_name: entityFlag ? '' : ownerName,
      principal_role: entityFlag ? '' : 'Deed Individual Owner',
      principal_phone: '',
      principal_email: '',
      resolution_status: blocked
        ? `excluded_${blocked.reason}`
        : confirmMaxUsd === null
          ? 'awaiting_confirm_max_usd'
          : 'ready_for_unmask',
      citation_url: firstCite,
      record_url: propRes.record_url || '',
      step_cost_usd: propCost,
    });
  }

  // 3. Always quote NYC building owner resolution for $0.00 (`researchBuildingOwners` without `confirmMaxUsd`)
  let quoteSummary = null;
  let budgetHalted = false;

  if (eligibleBbls.length > 0) {
    const quoteRes = await client.researchBuildingOwners({
      bbls: eligibleBbls,
      projectName,
    });
    const quoteData = quoteRes?.data ?? quoteRes ?? {};
    quoteSummary = {
      quoted_only: true,
      project_id: quoteData.project_id || null,
      project_url: quoteData.project_url || null,
      lots_matched: Number(quoteData.lots_matched ?? eligibleBbls.length),
      owners_to_research: Number(quoteData.owners_to_research ?? eligibleBbls.length),
      each_usd: Number(quoteData.each_usd ?? 0.05),
      total_usd: Number(quoteData.total_usd ?? roundUsd(eligibleBbls.length * 0.05)),
    };

    // 4. Only confirm NYC building owner research ($0.05/owner) when `--confirm-max-usd` covers the quote
    if (confirmMaxUsd !== null) {
      ownerBudget.assertCanAfford(quoteSummary.total_usd, 'researchBuildingOwners');
      const confirmedRes = await client.researchBuildingOwners({
        bbls: eligibleBbls,
        projectName,
        confirmMaxUsd: ownerBudget.remainingUsd,
      });
      const confirmedData = confirmedRes?.data ?? confirmedRes ?? {};
      const batchCost = Number(confirmedRes?.cost_usd ?? confirmedData.cost_usd ?? quoteSummary.total_usd);
      ownerBudget.record('research_building_owners', batchCost, { bbls: eligibleBbls });
      quoteSummary.quoted_only = Boolean(confirmedData.quoted_only);

      for (const row of digestRows) {
        if (row.source_kind === 'nyc_building' && !row.blocklist_excluded) {
          row.resolution_status = 'building_owners_researched';
          row.step_cost_usd = roundUsd(row.step_cost_usd + quoteSummary.each_usd);
          if (confirmedData.resolved_by_bbl && confirmedData.resolved_by_bbl[row.identifier]) {
            const hit = confirmedData.resolved_by_bbl[row.identifier];
            row.principal_name = hit.name || row.principal_name;
            row.principal_role = hit.role || 'Building Principal';
            row.principal_phone = hit.phone || '';
            row.principal_email = hit.email || '';
          }
        }
      }
    }
  }

  // 5. Unmask LLC managing members (`resolveLlcOwner`: $0.09 hit / $0.00 miss) under `--confirm-max-usd`
  if (confirmMaxUsd !== null && unmaskLlcs) {
    for (const row of digestRows) {
      if (row.blocklist_excluded || !row.owner_is_entity || !row.deed_owner_of_record) continue;
      if (row.principal_phone || row.principal_email) continue;

      if (!ownerBudget.canAfford(0.09)) {
        budgetHalted = true;
        row.resolution_status = 'halted_confirm_max_usd_cap';
        continue;
      }

      const unmaskRes = await client.resolveLlcOwner({
        llcName: row.deed_owner_of_record,
        state: row.state,
        city: row.city,
        mailingAddress: row.mailing_address || undefined,
        careOf: row.care_of || undefined,
        propertyAddress: row.address || undefined,
      });
      const unmaskCost = Number(unmaskRes?.cost_usd ?? 0);
      ownerBudget.record('resolve_llc_owner', unmaskCost, { llc_name: row.deed_owner_of_record });
      row.step_cost_usd = roundUsd(row.step_cost_usd + unmaskCost);

      if (unmaskRes?.person?.name) {
        row.principal_name = unmaskRes.person.name;
        row.principal_role = unmaskRes.person.role || 'Managing Member';
        row.principal_phone = unmaskRes.phone || '';
        row.principal_email = unmaskRes.email || '';
        row.resolution_status =
          row.principal_phone || row.principal_email ? 'llc_unmasked_verified_hit' : 'llc_identity_only_0_usd';
        if (Array.isArray(unmaskRes.sources) && unmaskRes.sources[0]?.url) {
          row.citation_url = unmaskRes.sources[0].url;
        }
      } else {
        row.resolution_status = 'llc_miss_0_usd';
      }
    }
  }

  const markdown = renderRadarMarkdown({
    projectName,
    quoteSummary,
    rows: digestRows,
    propertySearchCostUsd,
    ownerSpentUsd: ownerBudget.spentUsd,
    confirmMaxUsd,
  });

  const csvRecords = digestRows.map((row) => {
    const clean = {};
    for (const col of DIGEST_CSV_HEADERS) {
      clean[col] = row[col] ?? '';
    }
    return clean;
  });
  const csv = stringifyCsv(DIGEST_CSV_HEADERS, csvRecords);

  if (options.outMdPath) {
    writeFileSync(resolve(process.cwd(), options.outMdPath), markdown, 'utf8');
  }
  if (options.outCsvPath) {
    writeFileSync(resolve(process.cwd(), options.outCsvPath), csv, 'utf8');
  }

  const totalSpentUsd = roundUsd(propertySearchCostUsd + ownerBudget.spentUsd);
  const webhookUrl =
    options.slackWebhookUrl || options.env?.SLACK_WEBHOOK_URL || process.env.SLACK_WEBHOOK_URL || null;
  let slackDelivery = null;
  if (webhookUrl) {
    slackDelivery = await postRadarToSlack(
      webhookUrl,
      { projectName, rows: digestRows, quoteSummary, totalSpentUsd },
      options.fetch || globalThis.fetch
    );
  }

  return {
    status: confirmMaxUsd === null ? 'quoted_only' : 'completed',
    project_name: projectName,
    quote: quoteSummary,
    properties_count: digestRows.length,
    property_discovery_usd: propertySearchCostUsd,
    owner_resolution_usd: ownerBudget.spentUsd,
    total_spent_usd: totalSpentUsd,
    confirm_max_usd: confirmMaxUsd,
    budget_halted: budgetHalted,
    slack_delivery: slackDelivery,
    rows: csvRecords,
    markdown,
    csv,
    ledger: ownerBudget.events,
  };
}

async function main() {
  const { flags } = parseCliArgs();
  if (flags.help) {
    console.log(
      [
        'Usage: node starters/cre-loan-maturity-radar/index.mjs [options]',
        '  --borough <MN|BK|QN|BX|SI>  NYC borough code for building search',
        '  --min-units <n>             Minimum residential units',
        '  --loan-due-by <year>        Mortgage maturity upper bound (e.g. 2027)',
        '  --loan-holder <type>        Lender category: agency | cmbs | bank',
        '  --signal <signal>           Signal: rent_stabilized | dob_penalties | housing_court | tax_lien | ll97',
        '  --address <street>          50-state US property street address ($0.03/parcel, $0.00 miss)',
        '  --city <city>               Optional parcel city',
        '  --state <ST>                Optional parcel two-letter US state',
        '  --zip <zip>                 Optional parcel 5-digit ZIP',
        '  --parcels-csv <path>        CSV of 50-state parcel addresses',
        '  --project <name>            Target Dealport Project name',
        '  --confirm-max-usd <cap>     Explicit USD cap required before $0.05/owner or $0.09 LLC unmasking',
        '  --out-md <path>             Write cited Markdown origination radar digest',
        '  --out-csv <path>            Write cited CSV origination radar digest',
        '  --slack-webhook <url>       Optional Slack incoming webhook URL (or set SLACK_WEBHOOK_URL)',
        '  --json                      Emit structured JSON output',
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

  const result = await runCreLoanMaturityRadar({
    borough: typeof flags.borough === 'string' ? flags.borough : undefined,
    minUnits: toOptionalNumber(flags['min-units'], 'min-units'),
    loanDueBy: toOptionalNumber(flags['loan-due-by'], 'loan-due-by'),
    loanHolder: typeof flags['loan-holder'] === 'string' ? flags['loan-holder'] : undefined,
    signal: typeof flags.signal === 'string' ? flags.signal : undefined,
    limit: toOptionalNumber(flags.limit, 'limit') ?? 10,
    parcels,
    parcelsCsvPath: typeof flags['parcels-csv'] === 'string' ? flags['parcels-csv'] : undefined,
    includePermits: Boolean(flags['include-permits']),
    projectName: typeof flags.project === 'string' ? flags.project : undefined,
    confirmMaxUsd: toOptionalNumber(flags['confirm-max-usd'], 'confirm-max-usd'),
    unmaskLlcs: flags['unmask-llcs'] !== undefined ? Boolean(flags['unmask-llcs']) : undefined,
    outMdPath: typeof flags['out-md'] === 'string' ? flags['out-md'] : undefined,
    outCsvPath: typeof flags['out-csv'] === 'string' ? flags['out-csv'] : undefined,
    slackWebhookUrl: typeof flags['slack-webhook'] === 'string' ? flags['slack-webhook'] : undefined,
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
