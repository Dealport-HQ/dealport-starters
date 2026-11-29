# Dealport V4 Origination Starter Kits - Agent Instructions

This repository provides **six** production-grade **Dealport** V4 (`v0.1.7`, `47` MCP tools) origination starter kits for Node.js 20+ (`dealport@^0.1.5` + Streamable HTTP MCP), a zero-dependency **Python 3.10+ Multi-Agent Starter Suite** (`python/`), and a turnkey GitHub Actions weekly buy-box, LMM filings & `what_changed` radar.

## Dealport MCP Connection (`47` Tools)

- **Claude Code:** `.mcp.json` at the repository root registers `https://app.dealport.com/api/mcp` automatically. Run `/mcp` to authenticate via OAuth, or run `npx dealport login --key dp_live_...`.
- **Cursor:** `.cursor/mcp.json` registers `https://app.dealport.com/api/mcp`.
- **Codex (`~/.codex/config.toml`):**
  ```toml
  [mcp_servers.dealport]
  url = "https://app.dealport.com/api/mcp"
  ```
- **Agent Skills (`skills.sh`):**
  ```bash
  npx skills add Dealport-HQ/dealport -s dealport
  ```
- **AI Bootstrap (`llms.txt`):** `https://app.dealport.com/llms.txt`
- **API Keys (`$5.00` free starting balance):** `https://app.dealport.com/connect?tab=keys`

## Core Dealport V4 Domain & Vocabulary

- Always write **Dealport** with a lowercase `p`.
- **Record:** One US private company (28M+ companies), commercial building, 50-state parcel, person, or LMM primary market filing (`contract`, `manifest`, `permit`, `filing`, `tax_document`). Every fact carries its primary public-filing source URL and a `basis` marker (`filed`, `observed`, or `estimate`).
- **Project:** A living workspace folder of `Record`s where agents attach companies, parcels, buildings, and people (`createProject`, `addToProject`, `$0.00`), persist `0-100` rubric scores, verdicts (`priority | qualified | watch | pass`), and cited rationales (`annotateCompanies`, `$0.00`), enable weekly change monitoring (`watchCompanies`, `$0.05`/company/month), or receive signed `X-Dealport-Signature` push webhooks (`$0.00`).
- **Playbook:** A qualification and ranking rubric run locally from your own agent or on Dealport's cloud.
- **Avery:** Dealport's AI outreach specialist for double-opt-in owner introductions (`$0.02` per email Avery sends, up to 150 owners/month self-serve; `$25.00` per accepted Warm Yes introduction). Avery always discloses she is an AI and respects the workspace `blocklist`.

## Zero-Waste Spend & Safety Rules

1. **Always preview or quote for `$0.00` first:**
   - Company buy-boxes: call `previewCompanies` (`$0.00`) before `searchCompanies` or `getRecord` (`$0.01`).
   - LMM filings, contracts, manifests & permits: call `previewMarketRecords` (`$0.00`) before `searchMarketRecords` (`$0.01`/record).
   - NYC building owner batches: call `researchBuildingOwners` without `confirmMaxUsd` (`$0.00` quote) before passing `confirmMaxUsd` (`$0.05`/owner).
   - Territory or CRM CSVs: call `matchCompanies` / `match_company_list` in 250-row chunks (`$0.00`) before opening `Record`s or resolving owners.
2. **Always check exclusions first (`$0.00`):** Call `blocklist.list()` (`list_blocklist`) before opening paid `Record`s, unmasking LLCs, or resolving human owners so NDA, portfolio, CRM, and passed-deal accounts are skipped.
3. **Require explicit USD caps on paid runs:** Paid market-record, parcel (`lookupProperty`, `$0.03`/parcel), warm-path (`findConnection`, `$0.02`/hit), and owner lookups (`findOwner`, `resolveLlcOwner` at `$0.09` per verified hit / `$0.00` on miss; `researchBuildingOwners` at `$0.05`/owner) only execute when `--max-usd <cap>`, `--max-spend-usd <cap>`, or `--confirm-max-usd <cap>` is explicitly provided.
4. **Preserve primary citations & verify webhook signatures:** Never invent revenue, headcount, loan maturity years, parcel valuations, or owner contacts. Always preserve `basis` (`filed`, `observed`, `estimate`) and primary filing URLs, and verify `X-Dealport-Signature` (`HMAC-SHA256` constant-time) on inbound Project watch webhooks.

## Starter Kit Entry Points

1. **`starters/pe-buybox-agent/`** (`npm run starter:pe -- ...` or `python3 python/pe_buybox_agent.py ...`):
   Off-market PE & search fund buy-box sourcing agent with `$0.00` `previewCompanies` (plus `--demo` zero-key MCP mode), `listBlocklist`, cited `Record` + website Markdown evaluation, deterministic Playbook scoring AND autonomous OpenAI/Anthropic/LangChain/CrewAI tool-calling, `$0.00` `Project` annotation writeback, and opt-in `--unlock-owners --max-usd <cap>`.
2. **`starters/cre-loan-maturity-radar/`** (`npm run starter:cre -- ...` or `python3 python/cre_maturity_radar.py ...`):
   NYC commercial/multifamily loan-maturity (`searchBuildings`) + 50-state parcel radar (`lookupProperty`, `$0.03`/parcel, `$0.00` miss), `$0.00` `researchBuildingOwners` quote gate, `--confirm-max-usd` enforcement for `$0.05`/owner + `$0.09`-hit `resolveLlcOwner`, Markdown + CSV digest, and optional `SLACK_WEBHOOK_URL` delivery.
3. **`starters/crm-csv-enricher/`** (`npm run starter:csv -- ...` or `python3 python/crm_csv_enricher.py ...`):
   250-row chunked `$0.00` `matchCompanyList` matcher + exact match-rate & USD quote calculator, `listBlocklist` shield, opt-in `--enrich-records` (`$0.01`) and `--enrich-owners` (`$0.09` hit / `$0.00` miss) under `--max-usd <cap>`, `enriched-output.csv` export, and Dealport `Project` sync.
4. **`starters/04-watch-webhook-slack-hubspot/`** (`npm run starter:watch -- ...`):
   Zero-dependency Node 20+ / Vercel / Cloudflare Workers / AWS Lambda receiver verifying `X-Dealport-Signature` (`HMAC-SHA256`), deduplicating deliveries, and routing 7-day cited Project watch changes into Slack Block Kit cards + HubSpot CRM Company Timeline Notes.
5. **`starters/05-llc-parcel-and-filings-unmasker/`** (`npm run starter:unmask -- ...` or `python3 python/05_llc_parcel_unmasker.py ...`):
   End-to-end LMM filings (`preview_market_records` + `search_market_records` across `contract`, `manifest`, `permit`, `filing`, `tax_document`), 50-state parcel lookup (`lookup_property`), SOS LLC-to-human principal unmasking (`resolve_llc_owner`), warm social/alumni connection check (`find_connection`), and Dealport `Project` writeback (`create_project` + `add_to_project` + `annotate_companies`) under `--max-spend-usd`.
6. **`starters/06-founder-succession-and-site-screener/`** (`npm run starter:succession -- ...` or `python3 python/06_founder_succession_site_screener.py ...`):
   4-stage industrial/commercial succession & physical-plant pipeline: `$0.00` `preview_companies` (`founded_before=2006`, `exclude_franchises=true`), `$0.00` `preview_market_records` (`hiring_signal` `rec_hir_*` + `news_signal` `rec_nws_*`), `$0.01` `Record` with `$0.00` `include_site=1` facility screening (USGS elevation, FEMA flood zone, EPA Superfund/LUST, Overture footprint, OpenInfraMap substation kV) + `$0.03` `lookup_property`, and `$0.09` hit / `$0.00` miss `resolve_llc_owner` / `find_owner` with Dealport `Project` writeback under `--max-spend-usd`.
7. **`.github/workflows/scheduled-buybox-radar.yml`** (`python3 python/weekly_buybox_radar.py ...`):
   Turnkey fork-and-run GitHub Action producing a weekly cited buy-box, LMM filings preview & 7-day `what_changed` digest (`$0.00` diffs) in GitHub Job Summaries and Slack.

## Verification

Run the deterministic offline Node.js and Python E2E test suites and live `$0.00` smoke check:

```bash
npm test
python3 -m unittest -v
npm run smoke:live
```
