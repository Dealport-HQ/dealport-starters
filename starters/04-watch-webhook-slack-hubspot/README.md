# Starter Kit 4: HMAC-Signed Weekly Project Watch Receiver + Alert Router

Receives **Dealport** signed `Project` watch webhooks (`POST /api/v1/watch/webhooks` -> `X-Dealport-Signature`) or polls 7-day `whatChanged` diffs (**`$0.00`**), verifies signatures in constant time (`HMAC-SHA256` via `crypto.timingSafeEqual`), deduplicates retry deliveries idempotently, and routes primary-filing cited leadership, license, and UCC/corporate filing changes to **Slack Block Kit** cards and **HubSpot CRM Company Timeline Notes**.

Zero external runtime dependencies. Portable out of the box across:
- **Standalone Node.js 20+ HTTP server** (`createWatchWebhookServer`)
- **Vercel Functions** (`createVercelHandler` and `createFetchHandler`)
- **Cloudflare Workers** (`createFetchHandler` with `nodejs_compat`)
- **AWS Lambda Function URLs & API Gateway v2** (`createLambdaHandler` with base64 body support)

---

## Security & Domain Guardrails

1. **Constant-Time HMAC-SHA256 (`verifyDealportSignature`):** Validates `X-Dealport-Signature` (`sha256=<hex>`, raw `<hex>`, or timestamped `t=<unix>,v1=<hex>` with configurable replay window) against the exact raw UTF-8 request bytes using `crypto.timingSafeEqual`. Tampered payloads, malformed digests, or expired timestamps fail closed with HTTP `401`.
2. **Idempotent Delivery Deduplication (`DeliveryDeduplicator`):** Deduplicates retries by `X-Dealport-Delivery-Id` / `delivery_id` (with optional `--dedupe-file` JSONL persistence) so webhook retries never double-post to Slack or HubSpot.
3. **Cited HubSpot Projection (`syncWatchDeliveryToHubspot`):** Matches existing HubSpot CRM Companies by `domain` (or exact `name`) and appends a primary-filing cited Note (`basis: filed | observed | estimate` + source URLs) without creating speculative Deals.

---

## Quickstart

```bash
# 1. Simulate a signed 7-day Project watch delivery locally ($0.00, no secrets required)
npm run starter:watch -- --simulate --json

# 2. Register your HTTPS endpoint in Dealport ($0.00) and copy the returned signing secret
npx dealport webhooks create \
  --url https://hooks.yourfirm.example.com/webhooks/dealport \
  --project aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee

# 3. Start the standalone HTTP receiver
DEALPORT_WEBHOOK_SECRET=whsec_... \
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/... \
HUBSPOT_ACCESS_TOKEN=pat-na1-... \
npm run starter:watch -- --serve --port 8787

# 4. Or run serverless $0.00 pull mode directly against Dealport's 7-day whatChanged endpoint
npm run starter:watch -- --poll-days 7 --categories leadership,license,filing
```

---

## Serverless Deployment Adapters

### Cloudflare Workers / Vercel Edge (`fetch`)
```js
import { createFetchHandler } from './starters/04-watch-webhook-slack-hubspot/index.mjs';

const handleFetch = createFetchHandler();
export default {
  fetch: (request, env) => handleFetch(request, env),
};
```

### Vercel Node.js Function (`api/dealport-watch.mjs`)
```js
import { createVercelHandler } from '../starters/04-watch-webhook-slack-hubspot/index.mjs';

export const config = { api: { bodyParser: false } };
export default createVercelHandler();
```

### AWS Lambda (`handler.mjs`)
```js
import { createLambdaHandler } from './starters/04-watch-webhook-slack-hubspot/index.mjs';

export const handler = createLambdaHandler();
```
