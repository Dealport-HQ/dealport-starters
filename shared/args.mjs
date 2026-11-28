/**
 * Zero-dependency CLI argument parser, plain-USD budget tracker, and blocklist matcher
 * shared across Dealport V4 starter kits.
 */

export function parseCliArgs(argv = process.argv.slice(2)) {
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      appendFlag(flags, key, val);
      continue;
    }

    const key = token.slice(2);
    if (key.startsWith('no-')) {
      flags[key.slice(3)] = false;
      continue;
    }

    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      appendFlag(flags, key, next);
      i += 1;
    } else {
      flags[key] = true;
    }
  }

  return { flags, positionals };
}

function appendFlag(flags, key, value) {
  if (Object.prototype.hasOwnProperty.call(flags, key)) {
    if (Array.isArray(flags[key])) {
      flags[key].push(value);
    } else {
      flags[key] = [flags[key], value];
    }
  } else {
    flags[key] = value;
  }
}

export function toList(value) {
  if (value === undefined || value === null || value === false) return [];
  const raw = Array.isArray(value) ? value : [value];
  return raw
    .flatMap((entry) => String(entry).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function toOptionalNumber(value, flagName) {
  if (value === undefined || value === null || value === '' || value === false) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid non-negative number for --${flagName}: ${String(value)}`);
  }
  return parsed;
}

export function formatUsd(amount) {
  const safe = Number.isFinite(Number(amount)) ? Number(amount) : 0;
  return `$${safe.toFixed(2)}`;
}

export function roundUsd(amount) {
  return Math.round((Number(amount) || 0) * 10000) / 10000;
}

export function normalizeDomain(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned) return '';
  cleaned = cleaned.replace(/^https?:\/\//, '').replace(/^www\./, '');
  const slashIdx = cleaned.indexOf('/');
  if (slashIdx !== -1) cleaned = cleaned.slice(0, slashIdx);
  return cleaned.trim();
}

export function normalizeEntityName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(llc|inc|corp|corporation|co|ltd|lp|llp|pllc|holdings|holding|company)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildBlocklistIndex(blocklistResponse) {
  const payload = blocklistResponse?.data ?? blocklistResponse ?? {};
  const entries = Array.isArray(payload.entries) ? payload.entries : [];

  const byCompanyId = new Map();
  const byDomain = new Map();
  const byName = new Map();

  for (const entry of entries) {
    const reason = entry.reason || 'manual';
    if (entry.company_id) {
      byCompanyId.set(String(entry.company_id).trim().toLowerCase(), { ...entry, reason });
    }
    const domain = normalizeDomain(entry.domain);
    if (domain) {
      byDomain.set(domain, { ...entry, reason });
    }
    const normName = normalizeEntityName(entry.company_name);
    if (normName) {
      byName.set(normName, { ...entry, reason });
    }
  }

  return {
    entries,
    activeCount: Number(payload.active_count ?? entries.length),
    match({ companyId, domain, name }) {
      if (companyId) {
        const hit = byCompanyId.get(String(companyId).trim().toLowerCase());
        if (hit) return hit;
      }
      const normDom = normalizeDomain(domain);
      if (normDom && byDomain.has(normDom)) {
        return byDomain.get(normDom);
      }
      const normName = normalizeEntityName(name);
      if (normName && byName.has(normName)) {
        return byName.get(normName);
      }
      return null;
    },
  };
}

export class BudgetTracker {
  constructor(maxUsd) {
    this.maxUsd = maxUsd !== undefined && maxUsd !== null ? Number(maxUsd) : null;
    this.spentUsd = 0;
    this.events = [];
  }

  get remainingUsd() {
    if (this.maxUsd === null) return Infinity;
    return Math.max(0, roundUsd(this.maxUsd - this.spentUsd));
  }

  canAfford(estimatedMaxCostUsd) {
    if (this.maxUsd === null) return true;
    return roundUsd(this.spentUsd + Number(estimatedMaxCostUsd || 0)) <= roundUsd(this.maxUsd) + 1e-9;
  }

  assertCanAfford(estimatedMaxCostUsd, label) {
    if (!this.canAfford(estimatedMaxCostUsd)) {
      const err = new Error(
        `Budget cap reached before ${label}: next step requires up to ${formatUsd(estimatedMaxCostUsd)}, ` +
          `spent ${formatUsd(this.spentUsd)} of ${formatUsd(this.maxUsd)} cap.`
      );
      err.code = 'budget_cap_exceeded';
      throw err;
    }
  }

  record(step, actualCostUsd, detail = null) {
    const cost = roundUsd(actualCostUsd);
    this.spentUsd = roundUsd(this.spentUsd + cost);
    this.events.push({ step, cost_usd: cost, cumulative_usd: this.spentUsd, ...(detail ? { detail } : {}) });
    return cost;
  }
}
