# Starter Kit 5: LLC, 50-State Parcel & LMM Filings Unmasker

End-to-end origination pipeline for **[Dealport](https://dealport.com)** V4 (`v0.1.7`, `47` MCP tools) in both **Node.js 20+ ESM** (`index.mjs`) and **zero-dependency Python 3.10+** (`../../python/05_llc_parcel_unmasker.py`).

Demonstrates how an origination agent discovers active lower-middle-market operators across primary public filings, pulls 50-state county property parcel deeds, unmasks corporate LLC holding entities to verified human principals, checks warm social/alumni introduction paths, and persists ranked results into a Dealport `Project` under an explicit `--max-spend-usd` budget cap.

---

## 3-Step Origination Pipeline

1. **Step 1 - Free Keyless LMM Signal Discovery (`$0.00`):**
   Calls `preview_market_records` (sizing primary records across `contract`, `manifest`, `permit`, `filing`, and `tax_document`) + `preview_companies` (`$0.00`). Runs live against `https://app.dealport.com/api/mcp` with **zero `DP_API_KEY`** when `--preview` is passed.
2. **Step 2 - Cited Market Record & 50-State Parcel Lookup (`DP_API_KEY` + `--max-spend-usd`):**
   Loads the workspace Anti-Collision Shield via `list_blocklist` (`$0.00`), retrieves cited public filings via `search_market_records` (`$0.01` per fresh record, `$0.00` 30-day repeat), and queries 50-state county assessor deeds via `lookup_property` (`$0.03` per parcel hit, `$0.00` on miss or 30-day repeat) for APN, square footage, assessed valuation, last sale history, tax mailing address, and deeded owner LLC.
3. **Step 3 - LLC-to-Human Principal Unmasking, Warm Path Check & Project Persistence (`DP_API_KEY` + `--max-spend-usd`):**
   Pierces Registered Agents and holding LLCs via `resolve_llc_owner` (`$0.09` per verified phone/email hit, `$0.00` on miss or identity-only hit), runs optional `find_owner` fallback (`$0.09` on hit), checks `find_connection` (`$0.02` when a warm direct/mutual/alumni/employer path exists, `$0.00` on miss), and saves qualified records into a Dealport `Project` (`create_project` + `add_to_project` + `annotate_companies` at `$0.00`) alongside a cited Markdown and JSON **Origination Brief**.

---

## 10-Second Keyless Preview (`$0.00`, Zero API Key Required)

```bash
# Node.js 20+ keyless $0.00 LMM signal discovery across Ohio filings, contracts, manifests & permits
npm run starter:unmask -- --preview --state OH

# Filter specifically to federal/state contracts or EPA/port manifests ($0.00)
npm run starter:unmask -- --preview --state TX --record-type contract

# Zero-dependency Python 3.10+ stdlib equivalent ($0.00)
python3 python/05_llc_parcel_unmasker.py --preview --state OH
```

---

## Full Authenticated Unmasking Run (`DP_API_KEY` + `--max-spend-usd`)

Create an API key (**`$5.00` free starting balance**) at **[app.dealport.com/connect?tab=keys](https://app.dealport.com/connect?tab=keys)**:

```bash
export DP_API_KEY=dp_live_...

# Node.js 20+: Pull cited filings + unmask 50-state parcel LLCs + check warm paths + sync to a Dealport Project
npm run starter:unmask -- \
  --state OH \
  --record-type contract \
  --parcels-csv starters/05-llc-parcel-and-filings-unmasker/examples/sample-filings-parcels.csv \
  --limit 5 \
  --find-owners \
  --project "Ohio LMM Contracts & Industrial Parcels" \
  --max-spend-usd 0.85 \
  --out-md unmasker-brief.md \
  --out-json unmasker-brief.json

# Python 3.10+ stdlib equivalent
python3 python/05_llc_parcel_unmasker.py \
  --state OH \
  --record-type contract \
  --parcels-csv starters/05-llc-parcel-and-filings-unmasker/examples/sample-filings-parcels.csv \
  --limit 5 \
  --find-owners \
  --project "Ohio LMM Contracts & Industrial Parcels" \
  --max-spend-usd 0.85 \
  --out-md unmasker-brief.md \
  --out-json unmasker-brief.json
```

---

## Plain-USD Guardrails

- Paid Steps 2 and 3 refuse to start unless `--max-spend-usd <cap>` (or `--max-usd <cap>`) is explicitly supplied.
- Before every `search_market_records` (`$0.01`/record), `lookup_property` (`$0.03`/parcel), `resolve_llc_owner` (`$0.09`/hit), `find_owner` (`$0.09`/hit), and `find_connection` (`$0.02`/warm path) call, `BudgetTracker` verifies that worst-case step cost fits inside `remainingUsd`.
- Workspace `list_blocklist` (`$0.00`) is checked both on initial market-record entities and again on newly discovered parcel deed owners so NDA, portfolio, CRM, and passed-deal entities are never unmasked or billed.
