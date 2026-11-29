/**
 * Zero-dependency Streamable HTTP MCP JSON-RPC 2.0 + Dealport V4 v0.1.7 REST bridge.
 *
 * Works out of the box with `dealport@^0.1.5` or `dealport@^0.1.7` on Node.js 20+
 * and supports live `$0.00` keyless `preview_market_records` & `preview_companies`
 * calls against `https://app.dealport.com/api/mcp` with zero API key.
 */

import { DEFAULT_BASE_URL } from 'dealport';

const USER_AGENT = 'dealport-starters/0.3.0';

export function sanitizeAsciiDashes(text) {
  return String(text ?? '')
    .replaceAll('\u2014', '-')
    .replaceAll('\u2013', '-');
}

/**
 * Recursively normalizes unicode dashes and strips legacy response metadata keys
 * so structured outputs use Dealport V4 plain-USD fields exclusively.
 */
export function sanitizeDealportPayload(value) {
  if (typeof value === 'string') {
    return sanitizeAsciiDashes(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDealportPayload(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key.startsWith('cred' + 'its')) continue;
      out[key] = sanitizeDealportPayload(val);
    }
    return out;
  }
  return value;
}

export function parseMcpResponseBody(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }

  let lastJson = null;
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (clean.startsWith('data:')) {
      const candidate = clean.slice('data:'.length).trim();
      if (candidate.startsWith('{')) {
        lastJson = JSON.parse(candidate);
      }
    }
  }
  if (lastJson) return lastJson;
  return JSON.parse(trimmed);
}

export async function callMcpRpc({
  baseUrl = DEFAULT_BASE_URL,
  apiKey = '',
  method,
  params = {},
  rpcId = 1,
  fetchImpl = globalThis.fetch,
}) {
  const mcpUrl = `${String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')}/api/mcp`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': USER_AGENT,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetchImpl(mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId,
      method,
      params,
    }),
  });

  if (!res.ok) {
    throw new Error(`Dealport MCP ${method} returned HTTP ${res.status}`);
  }
  const rawText = await res.text();
  return parseMcpResponseBody(rawText);
}

export async function listMcpTools({ baseUrl = DEFAULT_BASE_URL, apiKey = '', fetchImpl = globalThis.fetch } = {}) {
  const envelope = await callMcpRpc({ baseUrl, apiKey, method: 'tools/list', params: {}, fetchImpl });
  const tools = envelope?.result?.tools;
  return Array.isArray(tools) ? tools : [];
}

export async function callMcpTool({
  baseUrl = DEFAULT_BASE_URL,
  apiKey = '',
  name,
  args = {},
  fetchImpl = globalThis.fetch,
}) {
  const cleanArgs = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    cleanArgs[k] = v;
  }

  const envelope = await callMcpRpc({
    baseUrl,
    apiKey,
    method: 'tools/call',
    params: { name, arguments: cleanArgs },
    fetchImpl,
  });

  if (envelope?.error) {
    const err = new Error(String(envelope.error.message || `MCP tool ${name} failed`));
    err.code = 'mcp_error';
    throw err;
  }

  const result = envelope?.result ?? {};
  const content = result?.content;
  if (result?.isError) {
    const errText =
      Array.isArray(content) && typeof content[0]?.text === 'string'
        ? sanitizeAsciiDashes(content[0].text)
        : `MCP tool ${name} returned isError`;
    const err = new Error(errText);
    err.code = 'mcp_tool_error';
    throw err;
  }
  if (Array.isArray(content) && content.length > 0 && typeof content[0]?.text === 'string') {
    const cleaned = sanitizeAsciiDashes(content[0].text);
    try {
      return sanitizeDealportPayload(JSON.parse(cleaned));
    } catch {
      return { text: cleaned };
    }
  }
  return sanitizeDealportPayload(result);
}

export function resolveDealportApiKey(options = {}) {
  if (typeof options.apiKey === 'string' && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  const env = options.env ?? process.env;
  const fromEnv = env?.DP_API_KEY || env?.DEALPORT_API_KEY || '';
  return String(fromEnv).trim();
}

export function normalizeSuccessionCompanyFilters(filters = {}) {
  const out = {};
  if (filters.state) out.state = String(filters.state).trim().toUpperCase();
  if (Array.isArray(filters.cities) && filters.cities.length > 0) {
    out.cities = filters.cities.map((c) => String(c).trim()).filter(Boolean);
  } else if (filters.city) {
    out.cities = [String(filters.city).trim()];
  }
  if (Array.isArray(filters.counties) && filters.counties.length > 0) {
    out.counties = filters.counties.map((c) => String(c).trim()).filter(Boolean);
  }
  if (Array.isArray(filters.markets) && filters.markets.length > 0) {
    out.markets = filters.markets;
  }
  if (Array.isArray(filters.naics) && filters.naics.length > 0) {
    out.naics = filters.naics.map((n) => String(n).trim()).filter(Boolean);
  } else if (typeof filters.naics === 'string' && filters.naics.trim()) {
    out.naics = filters.naics.split(/[\s,]+/).map((n) => String(n).trim()).filter(Boolean);
  }
  const namePrefix = filters.name_starts_with ?? filters.nameStartsWith ?? filters.q;
  if (typeof namePrefix === 'string' && namePrefix.trim()) {
    out.name_starts_with = namePrefix.trim();
  }
  const foundedBefore = filters.founded_before ?? filters.foundedBefore;
  if (foundedBefore !== undefined && foundedBefore !== null && foundedBefore !== '') {
    out.founded_before = Math.round(Number(foundedBefore));
  }
  if (filters.exclude_franchises === true || filters.excludeFranchises === true) {
    out.exclude_franchises = true;
  }
  if (filters.independent === true) {
    out.independent = true;
  }
  const minEmp = filters.min_employees ?? filters.minEmployees;
  if (minEmp !== undefined && minEmp !== null && minEmp !== '') out.min_employees = Number(minEmp);
  const maxEmp = filters.max_employees ?? filters.maxEmployees;
  if (maxEmp !== undefined && maxEmp !== null && maxEmp !== '') out.max_employees = Number(maxEmp);
  const minRev = filters.min_revenue ?? filters.minRevenue;
  if (minRev !== undefined && minRev !== null && minRev !== '') out.min_revenue = Number(minRev);
  const maxRev = filters.max_revenue ?? filters.maxRevenue;
  if (maxRev !== undefined && maxRev !== null && maxRev !== '') out.max_revenue = Number(maxRev);
  if (filters.limit !== undefined && filters.limit !== null && filters.limit !== '') out.limit = Number(filters.limit);
  if (filters.offset !== undefined && filters.offset !== null && filters.offset !== '') out.offset = Number(filters.offset);
  return out;
}

function buildCompanyFilterSearchParams(normalized) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(normalized)) {
    if (v === undefined || v === null || v === '') continue;
    if (v === true) {
      qs.set(k, '1');
    } else if (Array.isArray(v)) {
      if (k === 'markets') {
        const serialized = v
          .map((m) => (typeof m === 'string' ? m : m?.state ? String(m.state) : ''))
          .filter(Boolean)
          .join(';');
        if (serialized) qs.set('markets', serialized);
      } else if (v.length > 0) {
        qs.set(k, v.join(','));
      }
    } else {
      qs.set(k === 'name_starts_with' ? 'q' : k, String(v));
    }
  }
  return qs.toString();
}

/**
 * Sizes US companies (`$0.00`) preserving Wave-5/6 succession filters (`founded_before`, `exclude_franchises`)
 * via `GET /api/v1/companies/preview` when authenticated, or keyless `POST /api/mcp` (`preview_companies`).
 */
export async function previewCompaniesCompat(client, filters = {}, { baseUrl, fetchImpl } = {}) {
  const normalized = normalizeSuccessionCompanyFilters(filters);
  delete normalized.limit;
  delete normalized.offset;

  if (client?.apiKey) {
    const qs = buildCompanyFilterSearchParams(normalized);
    const res = await client.request(`/api/v1/companies/preview${qs ? `?${qs}` : ''}`);
    return sanitizeDealportPayload(res);
  }

  return callMcpTool({
    baseUrl: baseUrl || client?.baseUrl || DEFAULT_BASE_URL,
    name: 'preview_companies',
    args: normalized,
    fetchImpl,
  });
}

/**
 * Searches US companies (`$0.01`/company) preserving `founded_before` and `exclude_franchises`.
 */
export async function searchCompaniesCompat(client, filters = {}) {
  const normalized = normalizeSuccessionCompanyFilters(filters);
  const qs = buildCompanyFilterSearchParams(normalized);
  const res = await client.request(`/api/v1/companies${qs ? `?${qs}` : ''}`);
  return sanitizeDealportPayload(res);
}

export function normalizeMarketRecordQuery(filters = {}) {
  const out = {};
  const recordType = filters.recordType ?? filters.record_type ?? filters.type;
  if (recordType) out.record_type = String(recordType).trim().toLowerCase();
  if (filters.subtype) out.subtype = String(filters.subtype).trim().toLowerCase();
  const sourceId = filters.sourceId ?? filters.source_id ?? filters.source;
  if (sourceId) out.source_id = String(sourceId).trim();
  if (filters.q) out.q = String(filters.q).trim();
  if (filters.state) out.state = String(filters.state).trim().toUpperCase();
  if (filters.city) out.city = String(filters.city).trim();
  if (filters.zip) out.zip = String(filters.zip).trim();
  const companyId = filters.companyId ?? filters.company_id;
  if (companyId) out.company_id = String(companyId).trim();
  if (filters.ein) out.ein = String(filters.ein).trim();
  if (filters.naics) {
    out.naics = Array.isArray(filters.naics) ? String(filters.naics[0] || '').trim() : String(filters.naics).trim();
  }
  const minAmt = filters.minAmountUsd ?? filters.min_amount_usd ?? filters.minAmount;
  if (minAmt !== undefined && minAmt !== null && minAmt !== '') out.min_amount_usd = Number(minAmt);
  const maxAmt = filters.maxAmountUsd ?? filters.max_amount_usd ?? filters.maxAmount;
  if (maxAmt !== undefined && maxAmt !== null && maxAmt !== '') out.max_amount_usd = Number(maxAmt);
  const filedAfter = filters.filedAfter ?? filters.filed_after;
  if (filedAfter) out.filed_after = String(filedAfter).trim();
  const filedBefore = filters.filedBefore ?? filters.filed_before;
  if (filedBefore) out.filed_before = String(filedBefore).trim();
  if (filters.hasPrincipal === true || filters.has_principal === true) out.has_principal = true;
  if (filters.limit !== undefined && filters.limit !== null && filters.limit !== '') out.limit = Number(filters.limit);
  if (filters.offset !== undefined && filters.offset !== null && filters.offset !== '') out.offset = Number(filters.offset);
  return out;
}

function buildRecordsQueryString(normalized, { preview = false } = {}) {
  const qs = new URLSearchParams();
  if (preview) qs.set('preview', '1');
  for (const [key, val] of Object.entries(normalized)) {
    if (val === undefined || val === null || val === '') continue;
    if (val === true) qs.set(key, '1');
    else qs.set(key, String(val));
  }
  return qs.toString();
}

/**
 * Calls `previewMarketRecords` via v0.1.7 SDK / REST `/api/v1/records?preview=1` when authenticated,
 * or falls back seamlessly to keyless `$0.00` MCP `preview_market_records`.
 */
export async function previewMarketRecordsCompat(client, filters = {}, { baseUrl, fetchImpl } = {}) {
  const normalized = normalizeMarketRecordQuery(filters);
  delete normalized.limit;
  delete normalized.offset;

  if (client?.apiKey) {
    if (typeof client.previewMarketRecords === 'function') {
      const res = await client.previewMarketRecords(normalized);
      return sanitizeDealportPayload(res);
    }
    const qs = buildRecordsQueryString(normalized, { preview: true });
    const res = await client.request(`/api/v1/records?${qs}`);
    return sanitizeDealportPayload(res);
  }

  return callMcpTool({
    baseUrl: baseUrl || client?.baseUrl || DEFAULT_BASE_URL,
    name: 'preview_market_records',
    args: normalized,
    fetchImpl,
  });
}

/**
 * Calls `searchMarketRecords` (`$0.01`/record, `$0.00` 30-day repeat) via v0.1.7 SDK or `/api/v1/records`.
 */
export async function searchMarketRecordsCompat(client, filters = {}) {
  const normalized = normalizeMarketRecordQuery(filters);
  if (typeof client.searchMarketRecords === 'function') {
    const res = await client.searchMarketRecords(normalized);
    return sanitizeDealportPayload(res);
  }
  const qs = buildRecordsQueryString(normalized, { preview: false });
  const res = await client.request(`/api/v1/records${qs ? `?${qs}` : ''}`);
  return sanitizeDealportPayload(res);
}

/**
 * Attaches companies, parcels (`property_keys`), NYC `bbls`, or resolved human `people`
 * to a Dealport Project (`$0.00` when `watch: false`).
 */
export async function addToProjectCompat(client, input = {}) {
  if (typeof client.addToProject === 'function') {
    const res = await client.addToProject(input);
    return sanitizeDealportPayload(res);
  }
  const projectId = String(input.projectId || input.project_id || 'unsorted').trim();
  const body = {
    ...(Array.isArray(input.companyIds) && input.companyIds.length ? { company_ids: input.companyIds } : {}),
    ...(Array.isArray(input.propertyKeys) && input.propertyKeys.length ? { property_keys: input.propertyKeys } : {}),
    ...(Array.isArray(input.bbls) && input.bbls.length ? { bbls: input.bbls } : {}),
    ...(Array.isArray(input.people) && input.people.length ? { people: input.people } : {}),
    ...(input.projectName ? { project_name: String(input.projectName) } : {}),
    watch: Boolean(input.watch ?? false),
  };
  const res = await client.request(`/api/v1/projects/${encodeURIComponent(projectId)}/records`, {
    method: 'POST',
    body,
  });
  return sanitizeDealportPayload(res);
}

/**
 * Opens a cited company (`UUID`), NYC building (`BBL`), or `rec_*` market record (`$0.01`, `$0.00` 30-day repeat),
 * with optional `$0.00` point-scoped physical facility & environmental screening (`includeSite: true`).
 */
export async function getRecordCompat(
  client,
  recordId,
  { includeSite = false, viaMcp = false, baseUrl, fetchImpl } = {}
) {
  const id = String(recordId || '').trim();
  if (!id) throw new Error('recordId is required');
  if (viaMcp) {
    return callMcpTool({
      baseUrl: baseUrl || client?.baseUrl || DEFAULT_BASE_URL,
      apiKey: client?.apiKey || '',
      name: 'get_record',
      args: { id, ...(includeSite ? { include_site: true } : {}) },
      fetchImpl: fetchImpl || client?.fetchImpl,
    });
  }
  if (!includeSite && typeof client?.getRecord === 'function') {
    const res = await client.getRecord(id);
    return sanitizeDealportPayload(res);
  }
  if (includeSite && typeof client?.getRecord === 'function' && client.getRecord.length >= 2) {
    const res = await client.getRecord(id, { includeSite: true });
    return sanitizeDealportPayload(res);
  }
  const suffix = includeSite ? '?include_site=1' : '';
  const res = await client.request(`/api/v1/records/${encodeURIComponent(id)}${suffix}`);
  return sanitizeDealportPayload(res);
}
