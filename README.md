# Dealport Origination Starter Kits

[![CI](https://github.com/Dealport-HQ/dealport-starters/actions/workflows/ci.yml/badge.svg)](https://github.com/Dealport-HQ/dealport-starters/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Official open-source **Dealport** V4 origination starter kits for **Node.js 20+** (`dealport@^0.1.5` + `dealport/tools`), **Python 3.10+ Multi-Agent Frameworks** (`python/` - OpenAI, Anthropic, LangChain, CrewAI), and **Serverless GitHub Actions**.

**[Dealport](https://dealport.com)** is the SMB knowledge layer for agents and humans: **28M+ US private companies**, **160M+ US property parcels**, commercial buildings, and the verified human principals behind them, with primary public-filing citations (`filed`, `observed`, `estimate`).

Every new Dealport account starts with a **$5.00 free USD balance** at **[app.dealport.com/connect?tab=keys](https://app.dealport.com/connect?tab=keys)** and pays per action in plain USD. You can also run `--demo` right now with **zero API key** (`$0.00`) against `https://app.dealport.com/api/mcp`.

- **Official CLI, SDKs & Remote MCP:** [github.com/Dealport-HQ/dealport](https://github.com/Dealport-HQ/dealport)
- **RevOps Pack (Clay, Sheets, Airtable, Make, Zapier):** [github.com/Dealport-HQ/dealport-revops](https://github.com/Dealport-HQ/dealport-revops)
- **n8n Community Node (`usableAsTool: true`):** [github.com/Dealport-HQ/n8n-nodes-dealport](https://github.com/Dealport-HQ/n8n-nodes-dealport)
- **AI Bootstrap (`llms.txt`):** [app.dealport.com/llms.txt](https://app.dealport.com/llms.txt)
- **Documentation & Rate Card:** [dealport.com/docs](https://dealport.com/docs)

---

## Architecture & Starter Kits

| Starter Kit | Directory | Origination Workflow | `$0.00` Free Gate | Opt-In Paid Steps |
| --- | --- | --- | --- | --- |
| **1. PE & Search Fund Buy-Box Agent** | [`starters/pe-buybox-agent/`](./starters/pe-buybox-agent) | Sizes state + NAICS + headcount/independence buy-boxes, filters `listBlocklist`, opens cited `Record`s + website Markdown (`fetchCompanyPages`), scores `0-100` against JSON `Playbook` rubrics (deterministic OR autonomous OpenAI/Anthropic tool-calling via `dealport/tools`), and persists verdicts to a Dealport `Project` (`annotateCompanies`). | `previewCompanies`, `listBlocklist`, `annotateCompanies` (`$0.00`) | `searchCompanies` / `getRecord` (`$0.01`), `fetchCompanyPages` (`$0.00` cached / `$0.01` live), `findOwner` (`$0.09` hit / `$0.00` miss via `--unlock-owners --max-usd`) |
| **2. CRE Loan-Maturity & Parcel Owner Radar** | [`starters/cre-loan-maturity-radar/`](./starters/cre-loan-maturity-radar) | Queries NYC commercial/multifamily buildings (`searchBuildings` by borough, units, loan maturity year, lender type, distress signals) and/or 50-state parcels (`lookupProperty`), quotes NYC owner resolution for `$0.00`, unmasks deed LLCs (`resolveLlcOwner`), writes cited Markdown + CSV radar digests, and posts to `SLACK_WEBHOOK_URL`. | `researchBuildingOwners` without `confirmMaxUsd`, `listBlocklist` (`$0.00`) | `searchBuildings` (`$0.01`/building), `lookupProperty` (`$0.03`/parcel, `$0.00` miss), `researchBuildingOwners` (`$0.05`/owner) + `resolveLlcOwner` (`$0.09` hit / `$0.00` miss via `--confirm-max-usd`) |
| **3. Territory & CRM CSV Matcher + Cited Enricher** | [`starters/crm-csv-enricher/`](./starters/crm-csv-enricher) | Auto-chunks any territory or CRM CSV in 250-row batches through `$0.00` `matchCompanyList`, prints exact match rate + USD quote before spending `$0.01`, checks `listBlocklist`, enriches cited revenue/headcount (`basis` + source URLs) and verified owners, writes `enriched-output.csv`, and syncs to a Dealport `Project`. | `matchCompanyList` (250 rows/batch), `listBlocklist`, `annotateCompanies` (`$0.00`) | `getRecord` (`$0.01` via `--enrich-records`), `findOwner` (`$0.09` hit / `$0.00` miss via `--enrich-owners --max-usd`) |
| **4. HMAC-Signed Project Watch Receiver + Alert Router** | [`starters/04-watch-webhook-slack-hubspot/`](./starters/04-watch-webhook-slack-hubspot) | Zero-dependency Node 20+ / Vercel / Cloudflare Workers / AWS Lambda receiver verifying `X-Dealport-Signature` (`HMAC-SHA256` constant-time), deduplicating deliveries, and routing 7-day cited leadership/license/filing changes into **Slack Block Kit** cards + optional **HubSpot CRM Timeline Notes** (plus `$0.00` `--poll-days 7` pull mode). | Webhook registration, `whatChanged` 7-day diffs, local `--simulate` (`$0.00`) | Optional `watchCompanies` monitoring (`$0.05`/company/month) |
| **5. Python Multi-Agent Suite (`python/`)** | [`python/`](./python) | Zero-dependency Python 3.10+ equivalents (`pe_buybox_agent.py`, `cre_maturity_radar.py`, `crm_csv_enricher.py`, `weekly_buybox_radar.py`) with **zero-key `$0.00` `--demo` mode** against live `/api/mcp` plus guarded tool adapters for **OpenAI**, **Anthropic**, **LangChain / LangGraph**, and **CrewAI**. | Keyless MCP `preview_companies` (`--demo`), `list_blocklist`, `annotate_companies`, `what_changed` (`$0.00`) | Same explicit `--max-usd` / `--confirm-max-usd` gates as Node.js |

---

## 10-Second Zero-Key Demo (`$0.00`)

Run live market sizing against `https://app.dealport.com/api/mcp` right after cloning with **zero API key**:

```bash
git clone https://github.com/Dealport-HQ/dealport-starters.git
cd dealport-starters

# Live $0.00 keyless MCP buy-box sizing & sample preview (Python 3.10+ stdlib)
python3 python/pe_buybox_agent.py --demo --state OH --naics 238220
python3 python/cre_maturity_radar.py --demo --state NY
python3 python/crm_csv_enricher.py --demo

# Simulate HMAC-SHA256 signed Project watch webhook verification & Slack Block Kit card routing
npm install
npm run starter:watch -- --simulate --json
```

---

## 60-Second Authenticated Quickstart

### 1. Connect your `$5.00` free balance

```bash
# Create an API key ($5.00 free starting balance) at https://app.dealport.com/connect?tab=keys
npx dealport login --key dp_live_...
```

### 2. Run `$0.00` previews and quotes before spending `$0.01`

```bash
# Starter 1: Size an Ohio commercial HVAC buy-box for $0.00
npm run starter:pe -- \
  --preview-only \
  --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json \
  --state OH

# Starter 2: Search Brooklyn 20+ unit bank-financed buildings maturing by 2027 and quote owners ($0.00 quote)
npm run starter:cre -- \
  --borough BK \
  --min-units 20 \
  --loan-due-by 2027 \
  --loan-holder bank \
  --project "Brooklyn 2027 Bank Maturities"

# Starter 3: Match a territory CSV in 250-row batches and print exact USD quote ($0.00)
npm run starter:csv -- \
  --input starters/crm-csv-enricher/examples/sample-targets.csv \
  --project "Midwest Territory Sync"

# Starter 4: Poll 7-day cited leadership/license/filing changes across watched Projects ($0.00)
npm run starter:watch -- --poll-days 7 --categories leadership,license,filing
```

### 3. Run full cited scoring, owner resolution, CSV enrichment, or webhook routing

```bash
# Starter 1: Score 5 candidates, persist to a Dealport Project ($0.00), and unlock owners up to $0.50
npm run starter:pe -- \
  --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json \
  --state OH \
  --limit 5 \
  --project "Ohio Commercial HVAC" \
  --unlock-owners \
  --max-usd 0.50

# Starter 2: Confirm up to $1.00 to resolve NYC building principals + unmask 50-state parcel LLCs
npm run starter:cre -- \
  --borough BK \
  --min-units 20 \
  --loan-due-by 2027 \
  --parcels-csv starters/cre-loan-maturity-radar/examples/sample-parcels.csv \
  --confirm-max-usd 1.00 \
  --out-md cre-radar-digest.md \
  --out-csv cre-radar-digest.csv

# Starter 3: Enrich matched CRM rows with cited Records ($0.01) + verified owners ($0.09 hit / $0.00 miss)
npm run starter:csv -- \
  --input starters/crm-csv-enricher/examples/sample-targets.csv \
  --output enriched-output.csv \
  --project "Midwest Territory Sync" \
  --enrich-records \
  --enrich-owners \
  --max-usd 1.00

# Starter 4: Start HMAC-signed Project watch webhook receiver routing to Slack Block Kit + HubSpot Notes
DEALPORT_WEBHOOK_SECRET=whsec_... \
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/... \
HUBSPOT_ACCESS_TOKEN=pat-na1-... \
npm run starter:watch -- --serve --port 8787
```

---

## Turnkey Fork-and-Run GitHub Action (Zero Servers)

[`.github/workflows/scheduled-buybox-radar.yml`](./.github/workflows/scheduled-buybox-radar.yml) gives any PE fund, search fund, or CRE team an automated weekly cited Dealport buy-box & `what_changed` digest with zero infrastructure:

1. **Fork** `Dealport-HQ/dealport-starters` on GitHub.
2. Add `DP_API_KEY` (and optional `SLACK_WEBHOOK_URL`) under **Settings -> Secrets and variables -> Actions**.
3. Click **Actions -> Scheduled Dealport Buy-Box & Watch Radar -> Run workflow** (or uncomment the Monday `cron: '0 13 * * 1'` schedule). Every run publishes a cited Markdown table to the GitHub Actions Job Summary, uploads `weekly-dealport-digest.md` as an artifact, and posts a Slack Block Kit digest card when `SLACK_WEBHOOK_URL` is set.

---

## Instant AI Coding Agent Setup (Claude Code, Cursor, Codex)

Opening this repository in an AI coding environment gives your agent immediate access to Dealport MCP and V4 origination guardrails:

- **`.mcp.json` & `.cursor/mcp.json`:** Preconfigured for Dealport's Remote Streamable HTTP MCP server (`https://app.dealport.com/api/mcp`).
- **`CLAUDE.md` & `AGENTS.md`:** Enforces `$0.00` preview/quote-first workflows, `listBlocklist` anti-collision checks, primary public-filing citations (`filed | observed | estimate`), and explicit `--max-usd` caps.
- **`context7.json`:** Indexing manifest and retrieval rules for Context7-enabled IDEs.
- **Universal AI Prompt:** Paste `Set up Dealport: https://app.dealport.com/llms.txt` into any assistant, or install the official skill with `npx skills add Dealport-HQ/dealport -s dealport`.

---

## Dealport V4 Plain-USD Pricing

### 1. API (Pro) - Pay as you go
No subscription. New accounts start with a **$5.00 free balance**. Repeat reads within 30 days in the same workspace are **$0.00**.

| Action | Rate (USD) |
| --- | --- |
| Market sizing (`previewCompanies`), CSV matching (`matchCompanies`), `Playbook`s, `Project`s, `annotateCompanies`, `listBlocklist`, `whatChanged`, signed `webhooks` | **$0.00** |
| Repeat reads within 30 days or unverified / not-found owner lookups | **$0.00** |
| Opening a company or building `Record` (`searchCompanies`, `searchBuildings`, `getRecord`) | **$0.01** |
| Website Markdown fetch (`fetchPages` / `fetch_company_pages`) | **$0.00** cached / **$0.01** live |
| 50-state US property parcel lookup (`lookupProperty`; `$0.00` on miss or 30-day repeat) | **$0.03** / parcel |
| Cloud `Playbook` check (`projects.run`), monthly `Project` watch (`watchCompanies`), or NYC building owner lookup (`researchBuildingOwners`) | **$0.05** |
| Verified human owner / contact / LLC principal hit (`findOwner`, `findContact`, `resolveLlcOwner`; `$0.00` on miss) | **$0.09** / hit |
| Deep cited company research (`researchCompany`) | **$0.50** |
| Outreach by **Avery** (Dealport's AI outreach specialist, who always discloses she is an AI; up to 150 owners/mo self-serve) | **$0.02** / email |
| Accepted double-opt-in Warm Yes introduction from **Avery** | **$25.00** |

### 2. Enterprise - Dealport runs it for you
Dealport's team runs origination end-to-end: searches, Playbooks, custom domains, campaigns, pipeline, and CRM sync. Talk to Dealport at **[dealport.com](https://dealport.com)**.

---

## Testing & Live `$0.00` Smoke Verification

```bash
# Run deterministic offline Node.js E2E test suite + V4 vocabulary scan
npm test

# Run deterministic offline Python 3.10+ multi-agent E2E test suite
python3 -m unittest -v

# Run $0.00 live smoke check against https://app.dealport.com/api/v1/health, /api/mcp, and keyless --demo
npm run smoke:live
```

## License

[MIT](./LICENSE)
