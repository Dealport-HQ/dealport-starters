#!/usr/bin/env node
/**
 * Dealport V4 Starter Kit 4: HMAC-Signed Weekly Project Watch Webhook Receiver + Alert Router.
 *
 * Zero external runtime dependencies (Node.js 20+ built-ins + `dealport` SDK for optional `$0.00` pull mode).
 * Portable across standalone `node:http`, Vercel Functions, Cloudflare Workers (`nodejs_compat`), and AWS Lambda.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dealport, DealportError } from 'dealport';
import { normalizeDomain, parseCliArgs, toList, toOptionalNumber } from '../../shared/args.mjs';

const STARTER_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SAMPLE_EVENT = resolve(STARTER_DIR, 'examples', 'sample-watch-event.json');
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/**
 * Signs a raw UTF-8/Buffer webhook body using Dealport's `X-Dealport-Signature` HMAC-SHA256 convention.
 */
export function signDealportWebhookPayload(rawBody, secret, { timestamp = null, scheme = 'sha256' } = {}) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('A non-empty webhook signing secret is required.');
  }
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');

  if (timestamp !== null && timestamp !== undefined && scheme === 'timestamped') {
    const ts = Math.trunc(Number(timestamp));
    const signedPayload = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), bodyBuf]);
    const hex = createHmac('sha256', secret).update(signedPayload).digest('hex');
    return `t=${ts},v1=${hex}`;
  }

  const hex = createHmac('sha256', secret).update(bodyBuf).digest('hex');
  return scheme === 'raw' ? hex : `sha256=${hex}`;
}

function getHeader(headers, targetName) {
  if (!headers) return '';
  const lower = targetName.toLowerCase();
  if (typeof headers.get === 'function') {
    return headers.get(targetName) || headers.get(lower) || '';
  }
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      if (Array.isArray(val)) return String(val[0] ?? '');
      return val !== undefined && val !== null ? String(val) : '';
    }
  }
  return '';
}

function parseSignatureHeader(signatureHeader, timestampHeader) {
  const raw = String(signatureHeader ?? '').trim();
  if (!raw) return null;

  if (raw.includes('v1=')) {
    const parts = Object.fromEntries(
      raw
        .split(',')
        .map((segment) => segment.trim().split('='))
        .filter(([k, v]) => k && v)
    );
    const ts = parts.t !== undefined ? Number(parts.t) : timestampHeader ? Number(timestampHeader) : null;
    return {
      scheme: 'v1',
      digestHex: String(parts.v1 || '').trim(),
      timestamp: Number.isFinite(ts) ? ts : null,
    };
  }

  const tsFromHeader = timestampHeader ? Number(timestampHeader) : null;
  if (raw.toLowerCase().startsWith('sha256=')) {
    return {
      scheme: 'sha256',
      digestHex: raw.slice('sha256='.length).trim(),
      timestamp: Number.isFinite(tsFromHeader) ? tsFromHeader : null,
    };
  }

  return {
    scheme: 'raw',
    digestHex: raw,
    timestamp: Number.isFinite(tsFromHeader) ? tsFromHeader : null,
  };
}

/**
 * Verifies `X-Dealport-Signature` in constant time using `crypto.timingSafeEqual` over raw request bytes.
 */
export function verifyDealportSignature({
  rawBody,
  signatureHeader,
  secret,
  timestampHeader = null,
  toleranceSec = 300,
  nowMs = Date.now(),
}) {
  if (!secret || typeof secret !== 'string') {
    return { valid: false, reason: 'missing_secret', scheme: null, timestamp: null };
  }
  if (rawBody === undefined || rawBody === null || (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string')) {
    return { valid: false, reason: 'invalid_body', scheme: null, timestamp: null };
  }

  const parsed = parseSignatureHeader(signatureHeader, timestampHeader);
  if (!parsed || !parsed.digestHex) {
    return { valid: false, reason: 'missing_signature', scheme: null, timestamp: null };
  }
  if (!HEX_64_RE.test(parsed.digestHex)) {
    return { valid: false, reason: 'malformed_signature', scheme: parsed.scheme, timestamp: parsed.timestamp };
  }

  if (parsed.timestamp !== null && toleranceSec > 0) {
    const nowSec = Math.floor(nowMs / 1000);
    if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) {
      return { valid: false, reason: 'timestamp_expired', scheme: parsed.scheme, timestamp: parsed.timestamp };
    }
  }

  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const payloadToHash =
    parsed.scheme === 'v1' && parsed.timestamp !== null
      ? Buffer.concat([Buffer.from(`${parsed.timestamp}.`, 'utf8'), bodyBuf])
      : bodyBuf;

  const expectedBuf = createHmac('sha256', secret).update(payloadToHash).digest();
  const receivedBuf = Buffer.from(parsed.digestHex, 'hex');

  if (expectedBuf.length !== receivedBuf.length) {
    return { valid: false, reason: 'signature_mismatch', scheme: parsed.scheme, timestamp: parsed.timestamp };
  }

  const matches = timingSafeEqual(expectedBuf, receivedBuf);
  return {
    valid: matches,
    reason: matches ? null : 'signature_mismatch',
    scheme: parsed.scheme,
    timestamp: parsed.timestamp,
  };
}

/**
 * Bounded TTL + LRU delivery deduplicator with optional append-only JSONL persistence.
 */
export class DeliveryDeduplicator {
  constructor({ maxEntries = 5000, ttlMs = 7 * 24 * 60 * 60 * 1000, storeFilePath = null } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.storeFilePath = storeFilePath ? resolve(process.cwd(), storeFilePath) : null;
    this.seen = new Map();

    if (this.storeFilePath && existsSync(this.storeFilePath)) {
      const lines = readFileSync(this.storeFilePath, 'utf8').split('\n').filter(Boolean);
      for (const line of lines.slice(-this.maxEntries)) {
        try {
          const entry = JSON.parse(line);
          if (entry?.delivery_id && entry?.recorded_at_ms) {
            this.seen.set(String(entry.delivery_id), Number(entry.recorded_at_ms));
          }
        } catch {
          // Ignore malformed trailing lines
        }
      }
    }
  }

  prune(nowMs = Date.now()) {
    for (const [key, recordedAt] of this.seen.entries()) {
      if (nowMs - recordedAt > this.ttlMs) {
        this.seen.delete(key);
      }
    }
    while (this.seen.size > this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }
  }

  hasSeen(deliveryId, nowMs = Date.now()) {
    this.prune(nowMs);
    const ts = this.seen.get(deliveryId);
    return ts !== undefined && nowMs - ts <= this.ttlMs;
  }

  markSeen(deliveryId, nowMs = Date.now()) {
    this.prune(nowMs);
    if (this.seen.has(deliveryId)) {
      this.seen.delete(deliveryId);
    }
    this.seen.set(deliveryId, nowMs);
    this.prune(nowMs);

    if (this.storeFilePath) {
      appendFileSync(
        this.storeFilePath,
        `${JSON.stringify({ delivery_id: deliveryId, recorded_at_ms: nowMs })}\n`,
        'utf8'
      );
    }
  }
}

function computeFallbackDeliveryId(payload) {
  const canonical = JSON.stringify({
    event_type: payload?.event_type ?? payload?.type ?? 'watch.change',
    project_id: payload?.project_id ?? payload?.data?.project_id ?? null,
    detected_at: payload?.detected_at ?? payload?.created_at ?? null,
    changes: payload?.changes ?? payload?.data?.changes ?? payload?.data?.items ?? payload,
  });
  return `dlv_sha256_${createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
}

/**
 * Normalizes Dealport Project watch push webhooks AND `$0.00` `whatChanged` pull responses
 * into a single cited structure preserving `filed | observed | estimate` basis markers.
 */
export function normalizeWatchDelivery(payload, headers = {}, { signalCategories = [] } = {}) {
  const root = payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : payload;
  const headerDeliveryId = getHeader(headers, 'x-dealport-delivery-id');
  const deliveryId = String(
    headerDeliveryId || payload?.delivery_id || root?.delivery_id || payload?.id || computeFallbackDeliveryId(payload)
  ).trim();

  const eventType = String(
    getHeader(headers, 'x-dealport-event') || payload?.event_type || root?.event_type || payload?.type || 'watch.weekly_digest'
  ).trim();

  const rawChanges = Array.isArray(root?.changes)
    ? root.changes
    : Array.isArray(root?.diffs)
      ? root.diffs
      : Array.isArray(root?.items)
        ? root.items
        : root?.company_id
          ? [root]
          : [];

  const categoryFilter = new Set(signalCategories.map((c) => String(c).toLowerCase().trim()).filter(Boolean));

  const changes = rawChanges
    .map((item, idx) => {
      const category = String(item.signal_category || item.category || item.kind || 'filing').toLowerCase();
      const sourceObj = item.source && typeof item.source === 'object' ? item.source : null;
      const firstSource = Array.isArray(item.sources) && item.sources[0] ? item.sources[0] : null;
      const sourceUrl = sourceObj?.url || firstSource?.url || item.source_url || null;
      const sourceName = sourceObj?.name || firstSource?.name || firstSource?.title || item.source_name || 'Public Filing';
      const companyId = String(item.company_id || item.record_id || '').trim();
      const domain = normalizeDomain(item.domain || item.website || '');

      return {
        change_id: String(item.change_id || item.id || `${deliveryId}_chg_${idx + 1}`),
        company_id: companyId,
        company_name: String(item.company_name || item.name || 'Watched Company').trim(),
        domain: domain || null,
        signal_category: category,
        field: String(item.field || category).trim(),
        summary: String(item.summary || item.description || `${category} update detected`).trim(),
        before: item.before !== undefined && item.before !== null ? String(item.before) : null,
        after: item.after !== undefined && item.after !== null ? String(item.after) : null,
        observed_at: item.observed_at || item.detected_at || root?.detected_at || null,
        basis: String(item.basis || 'filed').toLowerCase(),
        source_name: sourceName,
        source_url: sourceUrl,
        record_url:
          item.record_url ||
          (companyId ? `https://app.dealport.com/companies/${encodeURIComponent(companyId)}` : null),
      };
    })
    .filter((chg) => categoryFilter.size === 0 || categoryFilter.has(chg.signal_category));

  const projectId = root?.project_id || payload?.project_id || null;
  const projectName = String(root?.project_name || payload?.project_name || 'Dealport Watched Project').trim();
  const projectUrl =
    root?.project_url ||
    root?.board_url ||
    payload?.project_url ||
    (projectId ? `https://app.dealport.com/projects/${encodeURIComponent(String(projectId))}` : null);

  return {
    delivery_id: deliveryId,
    event_type: eventType,
    project_id: projectId,
    project_name: projectName,
    project_url: projectUrl,
    window_days: Number(root?.window_days ?? root?.days ?? payload?.window_days ?? 7),
    detected_at: root?.detected_at || payload?.detected_at || new Date().toISOString(),
    changes,
  };
}

export function groupChangesByCompany(changes) {
  const groups = new Map();
  for (const chg of changes) {
    const key = chg.company_id || chg.domain || chg.company_name;
    if (!groups.has(key)) {
      groups.set(key, {
        company_id: chg.company_id || null,
        company_name: chg.company_name,
        domain: chg.domain || null,
        record_url: chg.record_url || null,
        changes: [],
      });
    }
    groups.get(key).changes.push(chg);
  }
  return [...groups.values()];
}

/**
 * Formats normalized 7-day Project watch diffs into a cited Slack Block Kit message payload.
 */
export function buildWatchSlackBlocks(delivery) {
  const companyGroups = groupChangesByCompany(delivery.changes);
  const headerTitle = `Dealport Project Watch: ${delivery.project_name} (${delivery.changes.length} change${delivery.changes.length === 1 ? '' : 's'})`.slice(
    0,
    150
  );

  const fallbackText = `${headerTitle} across ${companyGroups.length} watched Record(s) [delivery: ${delivery.delivery_id}]`;

  const blocks = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: headerTitle,
        emoji: true,
      },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `*Window:* ${delivery.window_days}-day diff | *Event:* \`${delivery.event_type}\` | *Delivery:* \`${delivery.delivery_id}\``,
        },
      ],
    },
    { type: 'divider' },
  ];

  if (companyGroups.length === 0) {
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '_No matching company leadership, license, or filing changes in this delivery window._',
      },
    });
  }

  for (const group of companyGroups.slice(0, 15)) {
    const titlePart = group.record_url
      ? `*<${group.record_url}|${group.company_name}>*`
      : `*${group.company_name}*`;
    const domainPart = group.domain ? ` (\`${group.domain}\`)` : '';

    const bulletLines = group.changes.map((chg) => {
      const badge = `[${chg.signal_category.toUpperCase()}]`;
      const delta =
        chg.before && chg.after ? ` (\`${chg.before}\` -> \`${chg.after}\`)` : chg.after ? ` (\`${chg.after}\`)` : '';
      const cite = chg.source_url ? ` - <${chg.source_url}|${chg.source_name}>` : ` - ${chg.source_name}`;
      return `• *${badge}* ${chg.summary}${delta} _[basis: ${chg.basis}]_${cite}`;
    });

    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: [`${titlePart}${domainPart}`, ...bulletLines].join('\n').slice(0, 3000),
      },
    });
  }

  if (delivery.project_url && delivery.project_url.startsWith('https://')) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Open Project in Dealport', emoji: true },
          url: delivery.project_url,
        },
      ],
    });
  }

  return { text: fallbackText, blocks };
}

export async function postWatchAlertToSlack(webhookUrl, delivery, fetchImpl = globalThis.fetch) {
  const payload = buildWatchSlackBlocks(delivery);
  const res = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Slack webhook returned HTTP ${res.status}`);
  }
  return { delivered: true, status: res.status, blocks_count: payload.blocks.length };
}

export function formatHubspotTimelineNoteHtml(companyGroup, delivery) {
  const itemsHtml = companyGroup.changes
    .map((chg) => {
      const delta = chg.before && chg.after ? ` (${chg.before} -&gt; ${chg.after})` : '';
      const sourceLink = chg.source_url
        ? `<a href="${chg.source_url}">${chg.source_name}</a>`
        : chg.source_name;
      return `<li><strong>[${chg.signal_category.toUpperCase()}]</strong> ${chg.summary}${delta} <em>[basis: ${chg.basis}]</em> - Source: ${sourceLink}</li>`;
    })
    .join('');

  return [
    `<p><strong>Dealport ${delivery.window_days}-Day Project Watch (${delivery.project_name})</strong></p>`,
    `<ul>${itemsHtml}</ul>`,
    companyGroup.record_url ? `<p>Dealport Record: <a href="${companyGroup.record_url}">${companyGroup.record_url}</a></p>` : '',
    `<p><small>Delivery ID: ${delivery.delivery_id}</small></p>`,
  ]
    .filter(Boolean)
    .join('');
}

/**
 * Projects verified Dealport watch changes onto existing HubSpot Company records as cited Timeline Notes.
 * Uses standard HubSpot CRM v3 Companies + Notes APIs without creating unqualified Deals.
 */
export async function syncWatchDeliveryToHubspot(
  delivery,
  { accessToken, baseUrl = 'https://api.hubapi.com', fetchImpl = globalThis.fetch } = {}
) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const groups = groupChangesByCompany(delivery.changes);
  const results = [];

  for (const group of groups) {
    const filter = group.domain
      ? { propertyName: 'domain', operator: 'EQ', value: group.domain }
      : { propertyName: 'name', operator: 'EQ', value: group.company_name };

    const searchRes = await fetchImpl(`${cleanBase}/crm/v3/objects/companies/search`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filterGroups: [{ filters: [filter] }],
        properties: ['name', 'domain'],
        limit: 1,
      }),
    });

    if (!searchRes.ok) {
      throw new Error(`HubSpot company search failed with HTTP ${searchRes.status}`);
    }

    const searchData = await searchRes.json();
    const matchedCompany = Array.isArray(searchData?.results) ? searchData.results[0] : null;
    if (!matchedCompany?.id) {
      results.push({
        company_id: group.company_id,
        company_name: group.company_name,
        domain: group.domain,
        status: 'company_not_found',
        hubspot_company_id: null,
        hubspot_note_id: null,
      });
      continue;
    }

    const noteBody = formatHubspotTimelineNoteHtml(group, delivery);
    const noteRes = await fetchImpl(`${cleanBase}/crm/v3/objects/notes`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        properties: {
          hs_timestamp: delivery.detected_at || new Date().toISOString(),
          hs_note_body: noteBody,
        },
        associations: [
          {
            to: { id: String(matchedCompany.id) },
            types: [
              {
                associationCategory: 'HUBSPOT_DEFINED',
                associationTypeId: 190,
              },
            ],
          },
        ],
      }),
    });

    if (!noteRes.ok) {
      throw new Error(`HubSpot note creation failed with HTTP ${noteRes.status}`);
    }

    const noteJson = await noteRes.json();
    results.push({
      company_id: group.company_id,
      company_name: group.company_name,
      domain: group.domain,
      status: 'note_created',
      hubspot_company_id: String(matchedCompany.id),
      hubspot_note_id: String(noteJson.id || ''),
    });
  }

  return {
    synced_companies_count: results.filter((r) => r.status === 'note_created').length,
    skipped_unmatched_count: results.filter((r) => r.status === 'company_not_found').length,
    results,
  };
}

/**
 * Runtime-agnostic processor verifying HMAC signatures, deduplicating deliveries,
 * and routing cited alerts to Slack Block Kit + HubSpot CRM Notes in parallel.
 */
export function createWatchWebhookProcessor(options = {}) {
  const deduplicator =
    options.deduplicator ||
    new DeliveryDeduplicator({
      maxEntries: options.maxDedupeEntries ?? 5000,
      ttlMs: options.dedupeTtlMs,
      storeFilePath: options.dedupeStorePath || null,
    });

  async function routeVerifiedDelivery(delivery, runtimeEnv = {}) {
    if (deduplicator.hasSeen(delivery.delivery_id)) {
      return {
        statusCode: 200,
        body: {
          ok: true,
          duplicate: true,
          delivery_id: delivery.delivery_id,
          event_type: delivery.event_type,
          changes_count: delivery.changes.length,
        },
      };
    }

    const slackWebhookUrl =
      options.slackWebhookUrl || runtimeEnv.SLACK_WEBHOOK_URL || process.env.SLACK_WEBHOOK_URL || null;
    const hubspotAccessToken =
      options.hubspotAccessToken || runtimeEnv.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_ACCESS_TOKEN || null;
    const hubspotBaseUrl =
      options.hubspotBaseUrl || runtimeEnv.HUBSPOT_BASE_URL || process.env.HUBSPOT_BASE_URL || 'https://api.hubapi.com';
    const fetchImpl = options.fetch || globalThis.fetch;

    const slackCard = buildWatchSlackBlocks(delivery);

    if (delivery.changes.length === 0) {
      deduplicator.markSeen(delivery.delivery_id);
      return {
        statusCode: 200,
        body: {
          ok: true,
          duplicate: false,
          delivery_id: delivery.delivery_id,
          event_type: delivery.event_type,
          changes_count: 0,
          slack: { delivered: false, reason: 'zero_matching_changes' },
          hubspot: { synced_companies_count: 0, skipped_unmatched_count: 0, results: [] },
          slack_preview: slackCard,
        },
      };
    }

    const [slackOutcome, hubspotOutcome] = await Promise.all([
      slackWebhookUrl
        ? postWatchAlertToSlack(slackWebhookUrl, delivery, fetchImpl)
        : Promise.resolve({ delivered: false, reason: 'slack_webhook_not_configured' }),
      hubspotAccessToken
        ? syncWatchDeliveryToHubspot(delivery, {
            accessToken: hubspotAccessToken,
            baseUrl: hubspotBaseUrl,
            fetchImpl,
          })
        : Promise.resolve({
            synced_companies_count: 0,
            skipped_unmatched_count: 0,
            reason: 'hubspot_token_not_configured',
            results: [],
          }),
    ]);

    // Mark seen only after downstream delivery succeeds so transient 5xx failures can retry cleanly
    deduplicator.markSeen(delivery.delivery_id);

    return {
      statusCode: 200,
      body: {
        ok: true,
        duplicate: false,
        delivery_id: delivery.delivery_id,
        event_type: delivery.event_type,
        project_name: delivery.project_name,
        changes_count: delivery.changes.length,
        slack: slackOutcome,
        hubspot: hubspotOutcome,
        slack_preview: slackCard,
      },
    };
  }

  return {
    deduplicator,
    routeVerifiedDelivery,
    async processHttpDelivery({ method = 'POST', rawBody, headers = {}, env = {} }) {
      if (String(method).toUpperCase() !== 'POST') {
        return {
          statusCode: 405,
          body: { ok: false, error: 'method_not_allowed', message: 'Use POST for Dealport webhook deliveries.' },
        };
      }

      const secret = options.webhookSecret || env.DEALPORT_WEBHOOK_SECRET || process.env.DEALPORT_WEBHOOK_SECRET || '';
      const signatureHeader = getHeader(headers, 'x-dealport-signature');
      const timestampHeader = getHeader(headers, 'x-dealport-timestamp');

      const verification = verifyDealportSignature({
        rawBody,
        signatureHeader,
        secret,
        timestampHeader,
        toleranceSec: options.toleranceSec ?? 300,
        nowMs: options.nowMs ? options.nowMs() : Date.now(),
      });

      if (!verification.valid) {
        const statusCode = verification.reason === 'missing_secret' ? 500 : 401;
        return {
          statusCode,
          body: {
            ok: false,
            error: 'invalid_signature',
            reason: verification.reason,
          },
        };
      }

      let parsedPayload;
      try {
        const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
        parsedPayload = JSON.parse(text);
      } catch {
        return {
          statusCode: 400,
          body: { ok: false, error: 'invalid_json', message: 'Request body must be valid UTF-8 JSON.' },
        };
      }

      const normalized = normalizeWatchDelivery(parsedPayload, headers, {
        signalCategories: options.signalCategories || [],
      });

      return routeVerifiedDelivery(normalized, env);
    },
  };
}

/**
 * Web Standard `fetch(request, env)` handler for Cloudflare Workers (`nodejs_compat`), Vercel Edge, and Deno.
 */
export function createFetchHandler(options = {}) {
  const processor = createWatchWebhookProcessor(options);
  return async function handleFetch(request, env = {}) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ready', service: 'dealport-watch-router' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    const arrayBuf = await request.arrayBuffer();
    if (arrayBuf.byteLength > (options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES)) {
      return new Response(JSON.stringify({ ok: false, error: 'payload_too_large' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }

    const outcome = await processor.processHttpDelivery({
      method: request.method,
      rawBody: Buffer.from(arrayBuf),
      headers: request.headers,
      env,
    });

    return new Response(JSON.stringify(outcome.body), {
      status: outcome.statusCode,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  };
}

/**
 * Vercel Node.js Serverless `(req, res)` handler reading raw bytes before verification.
 */
export function createVercelHandler(options = {}) {
  const processor = createWatchWebhookProcessor(options);
  return async function handleVercel(req, res) {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/api/health')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ status: 'ready', service: 'dealport-watch-router' }));
      return;
    }

    let rawBody;
    if (Buffer.isBuffer(req.rawBody)) {
      rawBody = req.rawBody;
    } else if (typeof req.rawBody === 'string') {
      rawBody = Buffer.from(req.rawBody, 'utf8');
    } else {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > (options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES)) {
          res.statusCode = 413;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: 'payload_too_large' }));
          return;
        }
        chunks.push(buf);
      }
      rawBody = Buffer.concat(chunks);
    }

    const outcome = await processor.processHttpDelivery({
      method: req.method,
      rawBody,
      headers: req.headers,
    });

    res.statusCode = outcome.statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(outcome.body));
  };
}

/**
 * AWS Lambda Function URL / API Gateway HTTP API v2 handler.
 */
export function createLambdaHandler(options = {}) {
  const processor = createWatchWebhookProcessor(options);
  return async function handleLambda(event = {}) {
    const method = event.requestContext?.http?.method || event.httpMethod || 'POST';
    const rawPath = event.rawPath || event.path || '/';

    if (method === 'GET' && rawPath === '/health') {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ status: 'ready', service: 'dealport-watch-router' }),
      };
    }

    const rawBody = event.isBase64Encoded
      ? Buffer.from(String(event.body || ''), 'base64')
      : Buffer.from(String(event.body || ''), 'utf8');

    const outcome = await processor.processHttpDelivery({
      method,
      rawBody,
      headers: event.headers || {},
    });

    return {
      statusCode: outcome.statusCode,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(outcome.body),
    };
  };
}

/**
 * Standalone Node.js 20+ HTTP server (`GET /health` and `POST /webhooks/dealport`).
 */
export function createWatchWebhookServer(options = {}) {
  const vercelStyleHandler = createVercelHandler(options);
  return createServer((req, res) => {
    vercelStyleHandler(req, res).catch((err) => {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: 'internal_error', message: err.message }));
    });
  });
}

/**
 * Pulls 7-day cited diffs directly from Dealport (`whatChanged`, `$0.00`) and routes via Slack + HubSpot.
 */
export async function pollWhatChangedAndRoute(options = {}) {
  const client =
    options.client ||
    new Dealport({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      configDir: options.configDir,
      env: options.env,
      fetch: options.fetch,
    });

  const days = options.days ?? 7;
  const diffRes = await client.whatChanged({
    days,
    limit: options.limit ?? 50,
    projectId: options.projectId,
  });

  const processor = createWatchWebhookProcessor(options);
  const normalized = normalizeWatchDelivery(
    {
      ...(diffRes?.data || diffRes || {}),
      event_type: 'watch.poll_diff',
      window_days: days,
    },
    {},
    { signalCategories: options.signalCategories || [] }
  );

  const routed = await processor.routeVerifiedDelivery(normalized, options.env || {});
  return {
    ...routed.body,
    cost_usd: 0,
  };
}

async function main() {
  const { flags } = parseCliArgs();
  if (flags.help) {
    console.log(
      [
        'Usage: node starters/04-watch-webhook-slack-hubspot/index.mjs [options]',
        '  --port <port>               Start HTTP webhook listener on port (default: 8787 when --serve)',
        '  --serve                     Run continuous HTTP server at POST /webhooks/dealport',
        '  --simulate <event.json>     Sign & verify a sample watch payload end-to-end (default sample if flag is true)',
        '  --poll-days <days>          Pull $0.00 7-day diffs via Dealport whatChanged API and route alerts',
        '  --project-id <uuid>         Optional Project UUID filter for --poll-days',
        '  --categories <list>         Optional comma-separated categories (leadership,filing,license,ownership)',
        '  --secret <secret>           Webhook signing secret (or set DEALPORT_WEBHOOK_SECRET)',
        '  --slack-webhook <url>       Optional Slack incoming webhook URL (or set SLACK_WEBHOOK_URL)',
        '  --hubspot-token <token>     Optional HubSpot private app token (or set HUBSPOT_ACCESS_TOKEN)',
        '  --dedupe-file <path>        Optional JSONL file to persist processed delivery IDs across restarts',
        '  --json                      Emit structured JSON output',
      ].join('\n')
    );
    return;
  }

  const categories = toList(flags.categories);
  const secret =
    typeof flags.secret === 'string'
      ? flags.secret
      : process.env.DEALPORT_WEBHOOK_SECRET || (flags.simulate ? 'whsec_local_simulation_key' : '');

  if (flags['poll-days'] !== undefined) {
    const days = toOptionalNumber(flags['poll-days'], 'poll-days') ?? 7;
    const pollResult = await pollWhatChangedAndRoute({
      days,
      projectId: typeof flags['project-id'] === 'string' ? flags['project-id'] : undefined,
      signalCategories: categories,
      slackWebhookUrl: typeof flags['slack-webhook'] === 'string' ? flags['slack-webhook'] : undefined,
      hubspotAccessToken: typeof flags['hubspot-token'] === 'string' ? flags['hubspot-token'] : undefined,
      dedupeStorePath: typeof flags['dedupe-file'] === 'string' ? flags['dedupe-file'] : undefined,
      apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
      baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
    });
    console.log(JSON.stringify(pollResult, null, 2));
    return;
  }

  if (flags.simulate || (!flags.serve && flags.port === undefined)) {
    const samplePath = typeof flags.simulate === 'string' ? resolve(process.cwd(), flags.simulate) : DEFAULT_SAMPLE_EVENT;
    const rawBody = readFileSync(samplePath);
    const signature = signDealportWebhookPayload(rawBody, secret);
    const processor = createWatchWebhookProcessor({
      webhookSecret: secret,
      signalCategories: categories,
      slackWebhookUrl: typeof flags['slack-webhook'] === 'string' ? flags['slack-webhook'] : undefined,
      hubspotAccessToken: typeof flags['hubspot-token'] === 'string' ? flags['hubspot-token'] : undefined,
      dedupeStorePath: typeof flags['dedupe-file'] === 'string' ? flags['dedupe-file'] : undefined,
    });

    const outcome = await processor.processHttpDelivery({
      method: 'POST',
      rawBody,
      headers: {
        'x-dealport-signature': signature,
        'x-dealport-event': 'watch.weekly_digest',
      },
    });

    if (flags.json) {
      console.log(JSON.stringify(outcome.body, null, 2));
    } else {
      console.log(
        [
          `Verified X-Dealport-Signature (HMAC-SHA256): ${outcome.body.ok}`,
          `Project: ${outcome.body.project_name} | Delivery: ${outcome.body.delivery_id} | Cited Changes: ${outcome.body.changes_count}`,
          `Slack Delivered: ${outcome.body.slack?.delivered ?? false} | HubSpot Notes Synced: ${outcome.body.hubspot?.synced_companies_count ?? 0}`,
        ].join('\n')
      );
    }
    return;
  }

  if (!secret) {
    throw new Error('Set DEALPORT_WEBHOOK_SECRET (or pass --secret) before starting the webhook receiver.');
  }

  const port = toOptionalNumber(flags.port, 'port') ?? 8787;
  const server = createWatchWebhookServer({
    webhookSecret: secret,
    signalCategories: categories,
    slackWebhookUrl: typeof flags['slack-webhook'] === 'string' ? flags['slack-webhook'] : undefined,
    hubspotAccessToken: typeof flags['hubspot-token'] === 'string' ? flags['hubspot-token'] : undefined,
    dedupeStorePath: typeof flags['dedupe-file'] === 'string' ? flags['dedupe-file'] : undefined,
  });

  await new Promise((resolveListen) => server.listen(port, '0.0.0.0', resolveListen));
  console.log(`Dealport Watch Webhook Receiver listening on http://0.0.0.0:${port}/webhooks/dealport`);
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    const status = err instanceof DealportError && err.isInsufficientBalance ? 2 : 1;
    console.error(`Error: ${err.message}`);
    process.exit(status);
  });
}
