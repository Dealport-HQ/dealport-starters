# Dealport V4 Origination Starter Kits - Agent Instructions

This repository provides three production-grade **Dealport** V4 origination starter kits for Node.js 20+ (`dealport@^0.1.5` and `dealport/tools`) and Python 3.10+.

## Instant Dealport MCP Connection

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
- **Record:** One US private company (28M+ companies), commercial building, or person. Every fact carries its primary public-filing source URL and a `basis` marker (`filed`, `observed`, or `estimate`).
- **Project:** A living workspace folder of `Record`s where agents persist `0-100` rubric scores, verdicts (`priority | qualified | watch | pass`), and cited rationales (`annotateCompanies`, `$0.00`) or enable weekly change monitoring (`watchCompanies`, `$0.05`/company/month).
- **Playbook:** A qualification and ranking rubric run locally from your own agent or on Dealport's cloud.
- **Avery:** Dealport's AI outreach specialist for double-opt-in owner introductions (`$0.02` per email Avery sends, up to 150 owners/month self-serve; `$25.00` per accepted Warm Yes introduction). Avery always discloses she is an AI and respects the workspace `blocklist`.

## Zero-Waste Spend & Safety Rules

1. **Always preview or quote for `$0.00` first:**
   - Company buy-boxes: call `previewCompanies` (`$0.00`) before `searchCompanies` or `getRecord` (`$0.01`).
   - NYC building owner batches: call `researchBuildingOwners` without `confirmMaxUsd` (`$0.00` quote) before passing `confirmMaxUsd` (`$0.05`/owner).
   - Territory or CRM CSVs: call `matchCompanies` / `match_company_list` in 250-row chunks (`$0.00`) before opening `Record`s or resolving owners.
2. **Always check exclusions first (`$0.00`):** Call `blocklist.list()` (`list_blocklist`) before opening paid `Record`s, unmasking LLCs, or resolving human owners so NDA, portfolio, CRM, and passed-deal accounts are skipped.
3. **Require explicit USD caps on paid runs:** Paid owner lookups (`findOwner`, `resolveLlcOwner` at `$0.09` per verified hit / `$0.00` on miss; `researchBuildingOwners` at `$0.05`/owner) only execute when `--max-usd <cap>` or `--confirm-max-usd <cap>` is explicitly provided.
4. **Preserve primary citations:** Never invent revenue, headcount, loan maturity years, or owner contacts. Always preserve `basis` (`filed`, `observed`, `estimate`) and primary filing URLs.

## Starter Kit Entry Points

1. **`starters/pe-buybox-agent/`** (`npm run starter:pe -- ...` or `python3 starters/pe-buybox-agent/pe_buybox_agent.py ...`):
   Off-market PE & search fund buy-box sourcing agent with `$0.00` `previewCompanies`, `listBlocklist`, cited `Record` + website Markdown evaluation, deterministic Playbook scoring AND autonomous OpenAI/Anthropic tool-calling via `dealport/tools`, `$0.00` `Project` annotation writeback, and opt-in `--unlock-owners --max-usd <cap>`.
2. **`starters/cre-loan-maturity-radar/`** (`npm run starter:cre -- ...` or `python3 starters/cre-loan-maturity-radar/cre_radar.py ...`):
   NYC commercial/multifamily loan-maturity (`searchBuildings`) + 50-state parcel radar (`lookupProperty`, `$0.03`/parcel, `$0.00` miss), `$0.00` `researchBuildingOwners` quote gate, `--confirm-max-usd` enforcement for `$0.05`/owner + `$0.09`-hit `resolveLlcOwner`, Markdown + CSV digest, and optional `SLACK_WEBHOOK_URL` delivery.
3. **`starters/crm-csv-enricher/`** (`npm run starter:csv -- ...` or `python3 starters/crm-csv-enricher/crm_csv_enricher.py ...`):
   250-row chunked `$0.00` `matchCompanyList` matcher + exact match-rate & USD quote calculator, `listBlocklist` shield, opt-in `--enrich-records` (`$0.01`) and `--enrich-owners` (`$0.09` hit / `$0.00` miss) under `--max-usd <cap>`, `enriched-output.csv` export, and Dealport `Project` sync.

## Verification

Run the deterministic offline E2E test suite (`node:http` mock Dealport V4 API + all 3 CLIs + autonomous LLM tool loop + V4 vocabulary scan) and live `$0.00` smoke check:

```bash
npm test
npm run smoke:live
```
