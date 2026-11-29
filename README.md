# Dealport Origination Starter Kits

[![Install in Cursor](https://img.shields.io/badge/Install_in-Cursor-000000?logo=cursor&logoColor=white)](https://cursor.com/install-mcp?name=dealport&config=eyJ1cmwiOiJodHRwczovL2FwcC5kZWFscG9ydC5jb20vYXBpL21jcCJ9)
[![Install in VS Code](https://img.shields.io/badge/Install_in-VS_Code-0098FF)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%7B%22name%22%3A%22dealport%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fapp.dealport.com%2Fapi%2Fmcp%22%7D)
[![Dealport v0.1.10](https://img.shields.io/badge/dealport-v0.1.10-0f766e)](https://github.com/Dealport-HQ/dealport)
[![CI](https://github.com/Dealport-HQ/dealport-starters/actions/workflows/ci.yml/badge.svg)](https://github.com/Dealport-HQ/dealport-starters/actions/workflows/ci.yml)
[![Open Notebook 01 In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/01_market_sizing_and_llc_unmasking.ipynb)
[![Open Notebook 02 In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/02_smb_rl_data_licensing_sourcing.ipynb)
[![Open Notebook 03 In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/03_founder_succession_and_facility_screening.ipynb)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Official open-source **Dealport** V4 (`v0.1.10`, **`47` MCP tools**) origination starter kits: **1-Click Google Colab & Jupyter Notebooks** (`notebooks/`), **6 Production-Ready Origination Starter Kits** for **Node.js 20+** (`dealport@^0.1.5` + Streamable HTTP MCP), **Zero-Dependency Python 3.10+ Multi-Agent Frameworks** (`python/` - OpenAI, Anthropic, LangChain, CrewAI), and **Serverless GitHub Actions**.

**[Dealport](https://dealport.com)** is the SMB knowledge layer for agents and humans: **28M+ US private companies**, **160M+ US property parcels**, commercial buildings, primary LMM public filings, and the verified human principals behind them, with primary public-filing citations (`filed`, `observed`, `estimate`).

Every new Dealport account starts with a **$5.00 free USD balance** at **[app.dealport.com/connect?tab=keys](https://app.dealport.com/connect?tab=keys)** and pays per action in plain USD. You can also run `--preview` or `--demo` right away with **zero API key** (`$0.00`) against `https://app.dealport.com/api/mcp`.

- **Official CLI, SDKs & Remote MCP (`v0.1.10`):** [github.com/Dealport-HQ/dealport](https://github.com/Dealport-HQ/dealport)
- **RevOps Pack (Clay, Sheets, Airtable, Make, Zapier):** [github.com/Dealport-HQ/dealport-revops](https://github.com/Dealport-HQ/dealport-revops)
- **n8n Community Node (`usableAsTool: true`):** [github.com/Dealport-HQ/n8n-nodes-dealport](https://github.com/Dealport-HQ/n8n-nodes-dealport)
- **AI Bootstrap (`llms.txt`):** [app.dealport.com/llms.txt](https://app.dealport.com/llms.txt)
- **Documentation & Rate Card:** [dealport.com/docs](https://dealport.com/docs)

---

## 1-Click Google Colab & Jupyter Notebooks (`notebooks/`)

Run live `$0.00` keyless US market sizing and LMM public-filing discovery in `< 2 seconds` in your browser (zero `pip install` wait via Python stdlib `urllib.request`), with pre-executed live output tables rendered right on GitHub and optional `DP_API_KEY` cells (`os.environ` / `google.colab.userdata`) for parcel, LLC principal, and **Avery** workflows:

| Notebook | Launch in Browser | `$0.00` Keyless Step 1 (Pre-Executed Live) | Opt-In `DP_API_KEY` Step 2 |
| --- | --- | --- | --- |
| **[`01_market_sizing_and_llc_unmasking.ipynb`](./notebooks/01_market_sizing_and_llc_unmasking.ipynb)** | [![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/01_market_sizing_and_llc_unmasking.ipynb) | Sizes multi-state US private-company buy-boxes (`preview_companies`) and LMM public filings (`preview_market_records`) across NAICS codes and states in `< 2s`. | `list_blocklist` (`$0.00`), 50-state parcel deed lookup (`lookup_property`, `$0.03`/parcel), SOS LLC unmasking (`resolve_llc_owner`, `$0.09` verified hit / `$0.00` miss), and `DealportClient` SDK quickstart. |
| **[`02_smb_rl_data_licensing_sourcing.ipynb`](./notebooks/02_smb_rl_data_licensing_sourcing.ipynb)** | [![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/02_smb_rl_data_licensing_sourcing.ipynb) | Sizes 5 physical-world RL & robotics dataset verticals across all 50 US states (`15-150` employee independent operators: CNC/CAD-CAM shops, testing labs, A&E takeoff firms, diagnostic/dental practices, freight operators) + `permit`/`manifest`/`contract` filings. | Enforces `--max-spend-usd` budget guard, filters out `info@`/`sales@` role mailboxes, unmasks facility deeds + human principals (`lookup_property` + `resolve_llc_owner` + `find_owner`), and queues double-opt-in commercial outreach via **Avery** (`avery_reach_out`, `$0.02`/email). |
| **[`03_founder_succession_and_facility_screening.ipynb`](./notebooks/03_founder_succession_and_facility_screening.ipynb)** | [![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/03_founder_succession_and_facility_screening.ipynb) | Sizes 20+ year independent non-franchise operators (`founded_before=2006`, `exclude_franchises=True`) across industrial corridors + live executive `hiring_signal` (`rec_hir_*`) and bankruptcy/expansion/WARN `news_signal` (`rec_nws_*`) filings. | Connects `DEALPORT_API_KEY` / `DP_API_KEY` to open cited `Record`s (`$0.01`) with `$0.00` `include_site=1` physical plant screening (USGS elevation, FEMA flood zone, EPA Superfund/LUST, Overture footprint, OpenInfraMap grid kV), 50-state `lookup_property` (`$0.03`), and `resolve_llc_owner` (`$0.09` hit / `$0.00` miss). |

---

## 6 Production-Ready Origination Starter Kits

| Starter Kit | Directory & Python Entry | Origination Workflow | `$0.00` Free Gate | Opt-In Paid Steps |
| --- | --- | --- | --- | --- |
| **1. PE & Search Fund Buy-Box Agent** | [`starters/pe-buybox-agent/`](./starters/pe-buybox-agent) / [`python/pe_buybox_agent.py`](./python/pe_buybox_agent.py) | Sizes state + NAICS + headcount/independence buy-boxes, filters `listBlocklist`, opens cited `Record`s + website Markdown (`fetchCompanyPages`), scores `0-100` against JSON `Playbook` rubrics (deterministic OR autonomous OpenAI/Anthropic/LangChain/CrewAI tool-calling), and persists verdicts to a Dealport `Project` (`annotateCompanies`). | `previewCompanies`, `listBlocklist`, `annotateCompanies` (`$0.00`) | `searchCompanies` / `getRecord` (`$0.01`), `fetchCompanyPages` (`$0.00` cached / `$0.01` live), `findOwner` (`$0.09` hit / `$0.00` miss via `--unlock-owners --max-usd`) |
| **2. CRE Loan-Maturity & Parcel Owner Radar** | [`starters/cre-loan-maturity-radar/`](./starters/cre-loan-maturity-radar) / [`python/cre_maturity_radar.py`](./python/cre_maturity_radar.py) | Queries NYC commercial/multifamily buildings (`searchBuildings` by borough, units, loan maturity year, lender type, distress signals) and/or 50-state parcels (`lookupProperty`), quotes NYC owner resolution for `$0.00`, unmasks deed LLCs (`resolveLlcOwner`), writes cited Markdown + CSV radar digests, and posts to `SLACK_WEBHOOK_URL`. | `researchBuildingOwners` without `confirmMaxUsd`, `listBlocklist` (`$0.00`) | `searchBuildings` (`$0.01`/building), `lookupProperty` (`$0.03`/parcel, `$0.00` miss), `researchBuildingOwners` (`$0.05`/owner) + `resolveLlcOwner` (`$0.09` hit / `$0.00` miss via `--confirm-max-usd`) |
| **3. Territory & CRM CSV Matcher + Cited Enricher** | [`starters/crm-csv-enricher/`](./starters/crm-csv-enricher) / [`python/crm_csv_enricher.py`](./python/crm_csv_enricher.py) | Auto-chunks any territory or CRM CSV in 250-row batches through `$0.00` `matchCompanyList`, prints exact match rate + USD quote before spending `$0.01`, checks `listBlocklist`, enriches cited revenue/headcount (`basis` + source URLs) and verified owners, writes `enriched-output.csv`, and syncs to a Dealport `Project`. | `matchCompanyList` (250 rows/batch), `listBlocklist`, `annotateCompanies` (`$0.00`) | `getRecord` (`$0.01` via `--enrich-records`), `findOwner` (`$0.09` hit / `$0.00` miss via `--enrich-owners --max-usd`) |
| **4. HMAC-Signed Project Watch Receiver + Alert Router** | [`starters/04-watch-webhook-slack-hubspot/`](./starters/04-watch-webhook-slack-hubspot) | Zero-dependency Node 20+ / Vercel / Cloudflare Workers / AWS Lambda receiver verifying `X-Dealport-Signature` (`HMAC-SHA256` constant-time), deduplicating deliveries, and routing 7-day cited leadership/license/filing changes into **Slack Block Kit** cards + optional **HubSpot CRM Timeline Notes** (plus `$0.00` `--poll-days 7` pull mode). | Webhook registration, `whatChanged` 7-day diffs, local `--simulate` (`$0.00`) | Optional `watchCompanies` monitoring (`$0.05`/company/month) |
| **5. LLC, 50-State Parcel & LMM Filings Unmasker** | [`starters/05-llc-parcel-and-filings-unmasker/`](./starters/05-llc-parcel-and-filings-unmasker) / [`python/05_llc_parcel_unmasker.py`](./python/05_llc_parcel_unmasker.py) | Sizes LMM primary filings (`preview_market_records` across `contract`, `manifest`, `permit`, `filing`, `tax_document`) + companies for `$0.00` keyless, pulls cited filings (`search_market_records`) + 50-state county deeds (`lookup_property`), unmasks LLCs to human principals (`resolve_llc_owner`), checks warm social/alumni paths (`find_connection`), and syncs to a Dealport `Project` (`create_project` + `add_to_project` + `annotate_companies`) with a cited **Origination Brief**. | Keyless MCP `preview_market_records` + `preview_companies`, `list_blocklist`, `create_project`, `add_to_project`, `annotate_companies` (`$0.00`) | `search_market_records` (`$0.01`/record), `lookup_property` (`$0.03`/parcel), `resolve_llc_owner` (`$0.09` hit / `$0.00` miss), `find_connection` (`$0.02` hit / `$0.00` miss via `--max-spend-usd`) |
| **6. 20+ Year Founder Succession & Facility Site Screener** | [`starters/06-founder-succession-and-site-screener/`](./starters/06-founder-succession-and-site-screener) / [`python/06_founder_succession_site_screener.py`](./python/06_founder_succession_site_screener.py) | 4-stage succession & physical-plant pipeline: sizes 20+ year non-franchise operators (`founded_before=2006`, `exclude_franchises=true`), surfaces live `hiring_signal` (`rec_hir_*`) & `news_signal` (`rec_nws_*`) catalyst filings, screens physical plant sites via `$0.00` `include_site=1` (USGS elevation, FEMA flood zone, EPA Superfund/Brownfield/LUST, Overture footprint, OpenInfraMap substation kV) + 50-state deeds (`lookup_property`), resolves verified founders/LLC principals (`resolve_llc_owner` / `find_owner`), and emits a cited `Project` brief with itemized USD cost. | Keyless `preview_companies` (`founded_before`, `exclude_franchises`), `preview_market_records` (`hiring_signal`, `news_signal`), `include_site=1` screening, `list_blocklist`, `Project` sync (`$0.00`) | `search_companies` / `get_record?include_site=1` (`$0.01` `Record`, `$0.00` site intel), `lookup_property` (`$0.03`/parcel), `resolve_llc_owner` / `find_owner` (`$0.09` hit / `$0.00` miss via `--max-spend-usd`) |

Plus the **[Python 3.10+ Multi-Agent Suite (`python/`)](./python)** providing guarded tool adapters (`GuardedToolDispatcher`) for **OpenAI**, **Anthropic**, **LangChain / LangGraph**, and **CrewAI**, alongside `python/weekly_buybox_radar.py`.

---

## 10-Second Zero-Key Demo (`$0.00`)

Run live market sizing and LMM public-filing discovery against `https://app.dealport.com/api/mcp` right after cloning with **zero API key**:

```bash
git clone https://github.com/Dealport-HQ/dealport-starters.git
cd dealport-starters
npm install

# Starter 6: Live $0.00 keyless 20+ yr non-franchise succession sizing + hiring/news catalyst signals (Node 20+ & Python 3.10+)
npm run starter:succession -- --demo --state OH --query "precision machining"
python3 python/06_founder_succession_site_screener.py --demo --state OH --query "precision machining"

# Starter 5: Live $0.00 keyless LMM filings, contracts, manifests & permits preview (Node 20+ & Python 3.10+)
npm run starter:unmask -- --preview --state OH
python3 python/05_llc_parcel_unmasker.py --preview --state OH

# Starters 1-3: Live $0.00 keyless MCP buy-box sizing & CSV batch plan (Python 3.10+ stdlib)
python3 python/pe_buybox_agent.py --demo --state OH --naics 238220
python3 python/cre_maturity_radar.py --demo --state NY
python3 python/crm_csv_enricher.py --demo

# Starter 4: Simulate HMAC-SHA256 signed Project watch webhook verification & Slack Block Kit routing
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

# Starter 5: Preview LMM federal/state contracts, manifests, permits & filings + USD ceiling ($0.00)
npm run starter:unmask -- --preview --state OH --record-type contract
```

### 3. Run full cited scoring, LLC parcel unmasking, CSV enrichment, or webhook routing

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

# Starter 5: Search cited LMM filings ($0.01), lookup 50-state parcels ($0.03), unmask LLC principals ($0.09 hit), check warm paths ($0.02 hit) & sync to Project
npm run starter:unmask -- \
  --state OH \
  --record-type contract \
  --parcels-csv starters/05-llc-parcel-and-filings-unmasker/examples/sample-filings-parcels.csv \
  --limit 5 \
  --project "Ohio LMM Contracts & Industrial Parcels" \
  --max-spend-usd 0.85 \
  --out-md unmasker-brief.md

# Starter 6: Screen 20+ yr non-franchise succession targets ($0.01 Record + $0.00 include_site=1), 50-state deeds ($0.03), and founders ($0.09 hit)
npm run starter:succession -- \
  --state OH \
  --query "precision machining" \
  --founded-before 2006 \
  --limit 3 \
  --project "Ohio 20+ Yr Machining Succession" \
  --max-spend-usd 0.42 \
  --out-md succession-brief.md
```

---

## Dealport V4 `v0.1.10` Remote MCP Catalog (`47` Tools)

Dealport's Streamable HTTP MCP server (`https://app.dealport.com/api/mcp`) exposes **`47` tools** across 8 origination surfaces:

| Surface | Count | MCP Tools (`https://app.dealport.com/api/mcp`) | Plain-USD Rate |
| --- | --- | --- | --- |
| **LMM Public Filings, Contracts, Manifests & Permits** | `2` | `preview_market_records`, `search_market_records` | `$0.00` preview; `$0.01` / fresh record (`$0.00` 30-day repeat) |
| **50-State Parcels, NYC Buildings & Deeds** | `3` | `lookup_property`, `search_buildings`, `research_building_owners` | `$0.03` / 50-state parcel (`$0.00` miss); `$0.01` / NYC building; `$0.00` quote / `$0.05` owner |
| **Human Principal, Contact & LLC Unmasking** | `3` | `resolve_llc_owner`, `find_owner`, `find_contact` | `$0.09` / verified hit (`$0.00` on miss, identity-only, or 30-day repeat) |
| **Warm Social Graph & Follower Origination** | `2` | `find_connection`, `scan_followers` | `$0.02` / warm path hit (`$0.00` miss); `$0.15` / 100 sampled followers |
| **28M+ US Companies, Web Pages & Deep Research** | `7` | `preview_companies`, `search_companies`, `get_record`, `fetch_company_pages`, `match_company_list`, `research_company`, `get_research` | `$0.00` preview & 250-row CSV match; `$0.01` `Record` / live page; `$0.50` deep research |
| **`Project`s, `Playbook`s, Annotations & Pipeline** | `14` | `list_projects`, `project_leads`, `create_project`, `save_project_search`, `add_to_project`, `run_project`, `project_run_status`, `list_playbooks`, `save_playbook`, `annotate_companies`, `get_annotations`, `set_record_stage`, `log_touch`, `account_balance` | `$0.00` `Project`s, `Playbook`s, `add_to_project` (`watch: false`), annotations & stage/touch logs; `$0.05` cloud `Playbook` check |
| **Weekly Watch, Signed Webhooks & Fact Hygiene** | `10` | `watch_companies`, `what_changed`, `list_watch_webhooks`, `create_watch_webhook`, `toggle_watch_webhook`, `test_watch_webhook`, `delete_watch_webhook`, `flag_company_fact`, `list_company_flags`, `correct_record_fact` | `$0.00` `what_changed` diffs, HMAC webhooks & fact flags/corrections; `$0.05` / company / mo watch |
| **Anti-Collision Shield & Avery Introductions** | `6` | `list_blocklist`, `add_blocklist`, `remove_blocklist`, `avery_status`, `avery_reach_out`, `avery_accept_intro` | `$0.00` `blocklist` & status; `$0.02` / email **Avery** sends; `$25.00` / accepted Warm Yes intro |

---

## Turnkey Fork-and-Run GitHub Action (Zero Servers)

[`.github/workflows/scheduled-buybox-radar.yml`](./.github/workflows/scheduled-buybox-radar.yml) gives any PE fund, search fund, or CRE team an automated weekly cited Dealport buy-box, LMM `preview_market_records` signal summary, and `what_changed` digest with zero infrastructure:

1. **Fork** `Dealport-HQ/dealport-starters` on GitHub.
2. Add `DP_API_KEY` (and optional `SLACK_WEBHOOK_URL`) under **Settings -> Secrets and variables -> Actions**.
3. Click **Actions -> Scheduled Dealport Buy-Box & Watch Radar -> Run workflow** (or uncomment the Monday `cron: '0 13 * * 1'` schedule). Every run executes `$0.00` LMM market-record sizing (`05_llc_parcel_unmasker.py --preview`), publishes a cited Markdown table to the GitHub Actions Job Summary, uploads `weekly-dealport-digest.md` as an artifact, and posts a Slack Block Kit digest card when `SLACK_WEBHOOK_URL` is set.

---

## AI Coding Agent Setup (Claude Code, Cursor, VS Code, Windsurf, Zed, Codex)

Opening this repository in an AI coding environment gives your agent direct access to Dealport MCP (`47` tools) and V4 origination guardrails:

- **1-Click Cursor & VS Code MCP Install:** Use the **[Install in Cursor](https://cursor.com/install-mcp?name=dealport&config=eyJ1cmwiOiJodHRwczovL2FwcC5kZWFscG9ydC5jb20vYXBpL21jcCJ9)** and **[Install in VS Code](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%7B%22name%22%3A%22dealport%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fapp.dealport.com%2Fapi%2Fmcp%22%7D)** badges at the top of this README, or connect Windsurf (`serverUrl: "https://app.dealport.com/api/mcp"`) and Zed (`context_servers.dealport.url`).
- **`.mcp.json` & `.cursor/mcp.json`:** Preconfigured for Dealport's Remote Streamable HTTP MCP server (`https://app.dealport.com/api/mcp`).
- **`CLAUDE.md` & `AGENTS.md`:** Enforces `$0.00` preview/quote-first workflows (`previewCompanies`, `previewMarketRecords`), `listBlocklist` anti-collision checks, primary public-filing citations (`filed | observed | estimate`), and explicit `--max-usd` / `--max-spend-usd` caps.
- **`context7.json`:** Indexing manifest and retrieval rules for Context7-enabled IDEs.
- **Universal AI Prompt:** Paste `Set up Dealport: https://app.dealport.com/llms.txt` into any assistant, or install the official skill with `npx skills add Dealport-HQ/dealport -s dealport`.

---

## Dealport V4 Plain-USD Pricing

### 1. API (Pro) - Pay as you go
No subscription. New accounts start with a **$5.00 free balance**. Repeat reads within 30 days in the same workspace are **$0.00**.

| Action | Rate (USD) |
| --- | --- |
| Market sizing (`previewCompanies`, `previewMarketRecords`), CSV matching (`matchCompanies`), `Playbook`s, `Project`s (`createProject`, `addToProject`), `annotateCompanies`, `listBlocklist`, `whatChanged`, signed `webhooks` | **$0.00** |
| Repeat reads within 30 days or unverified / not-found owner or warm-path lookups | **$0.00** |
| Opening a company, building, or LMM primary market `Record` (`searchCompanies`, `searchMarketRecords`, `searchBuildings`, `getRecord`) | **$0.01** |
| Website Markdown fetch (`fetchPages` / `fetch_company_pages`) | **$0.00** cached / **$0.01** live |
| Warm social, alumni, or shared-employer path (`findConnection`; `$0.00` when none found) | **$0.02** / warm path |
| 50-state US property parcel lookup (`lookupProperty`; `$0.00` on miss or 30-day repeat) | **$0.03** / parcel |
| Cloud `Playbook` check (`projects.run`), monthly `Project` watch (`watchCompanies`), or NYC building owner lookup (`researchBuildingOwners`) | **$0.05** |
| Verified human owner / contact / LLC principal hit (`findOwner`, `findContact`, `resolveLlcOwner`; `$0.00` on miss) | **$0.09** / hit |
| Social follower buy-box scan on X, Instagram, or TikTok (`scanFollowers`) | **$0.15** / 100 followers |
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

# Run $0.00 live smoke check against https://app.dealport.com/api/v1/health, 47 MCP tools, and keyless Starter 05 preview
npm run smoke:live
```

## License

[MIT](./LICENSE)
