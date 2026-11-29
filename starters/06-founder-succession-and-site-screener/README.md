# Starter Kit 6: 20+ Year Founder Succession & Facility Site Screener

4-stage industrial and commercial succession + physical-plant origination pipeline for **[Dealport](https://dealport.com)** V4 (`v0.1.7`, `47` MCP tools) in both **Node.js 20+ ESM** (`index.mjs`) and **zero-dependency Python 3.10+** (`../../python/06_founder_succession_site_screener.py`).

Demonstrates how a PE buy-box, search fund, industrial acquirer, or CRE team sizes 20+ year non-franchise operators, surfaces live executive hiring (`rec_hir_*`) and bankruptcy/expansion/WARN news (`rec_nws_*`) signals, screens physical plant facilities for `$0.00` (`include_site=1`) alongside 50-state county parcel deeds (`$0.03`), and resolves the verified human founder or LLC Managing Member (`$0.09` strictly on verified hit, `$0.00` on miss) under an explicit `--max-spend-usd` ceiling.

---

## 4-Stage Origination Pipeline

1. **Stage 1 - `$0.00` Keyless Market & Succession Sizing:**
   Calls `POST /api/mcp` (`preview_companies`) or `GET /api/v1/companies/preview` with `founded_before=2006`, `exclude_franchises=true`, `independent=true`, `state`, and `query` (e.g. `"precision machining"` or `"commercial HVAC"` in `"OH"`) to size 20+ year independent operators while filtering out franchise chains.
2. **Stage 2 - `$0.00` Keyless Open-Web Filing Signals:**
   Calls `preview_market_records` (`record_type="hiring_signal"` and `record_type="news_signal"`) to surface live executive/leadership hiring (`rec_hir_*`) and expansion, bankruptcy docket, and WARN news signals (`rec_nws_*`).
3. **Stage 3 - `$0.01` `Record` + `$0.00` `include_site=1` Facility Site Screening + `$0.03` Parcel Lookup:**
   Loads workspace `list_blocklist` (`$0.00`), calls `GET /api/v1/records/{id}?include_site=1` (or MCP `get_record` with `include_site: true`), and summarizes USGS elevation, Overture building footprint, FEMA NFHL flood hazard zone, EPA Superfund/Brownfield/LUST proximity, and OpenInfraMap electrical substation context alongside `lookup_property` (`$0.03` per 50-state parcel hit, `$0.00` on miss).
4. **Stage 4 - `$0.09` Verified Founder / LLC Principal Hit (`$0.00` on Miss) & Cited `Project` Brief:**
   Pierces operating or property-holding LLCs via `resolve_llc_owner` and `find_owner` (`$0.09` strictly when a verified direct phone or non-role email is returned; `$0.00` on miss), persists qualified targets to a Dealport `Project` (`create_project` + `add_to_project` + `annotate_companies` at `$0.00`), and outputs a cited JSON/Markdown origination brief with itemized USD spend.

---

## 10-Second Keyless Demo (`$0.00`, Zero API Key Required)

```bash
# Node.js 20+ keyless $0.00 20+ yr succession sizing + live rec_hir_* & rec_nws_* signals
npm run starter:succession -- --demo --state OH --query "precision machining"

# Zero-dependency Python 3.10+ stdlib equivalent ($0.00)
python3 python/06_founder_succession_site_screener.py --demo --state OH --query "precision machining"
```

---

## Full Authenticated 4-Stage Run (`DEALPORT_API_KEY` / `DP_API_KEY` + `--max-spend-usd`)

Create an API key (**`$5.00` free starting balance**) at **[app.dealport.com/connect?tab=keys](https://app.dealport.com/connect?tab=keys)**:

```bash
export DEALPORT_API_KEY=dp_live_...

# Node.js 20+: Screen 20+ yr succession operators + $0.00 include_site=1 + 50-state deeds + founders
npm run starter:succession -- \
  --state OH \
  --query "precision machining" \
  --founded-before 2006 \
  --sites-csv starters/06-founder-succession-and-site-screener/examples/sample-succession-sites.csv \
  --limit 3 \
  --project "Ohio 20+ Yr Machining & Facility Screen" \
  --max-spend-usd 0.65 \
  --out-md succession-brief.md \
  --out-json succession-brief.json

# Python 3.10+ stdlib equivalent
python3 python/06_founder_succession_site_screener.py \
  --state OH \
  --query "precision machining" \
  --founded-before 2006 \
  --sites-csv starters/06-founder-succession-and-site-screener/examples/sample-succession-sites.csv \
  --limit 3 \
  --project "Ohio 20+ Yr Machining & Facility Screen" \
  --max-spend-usd 0.65 \
  --out-md succession-brief.md \
  --out-json succession-brief.json
```

---

## Plain-USD Guardrails

- Paid Stages 3 and 4 fail closed unless `--max-spend-usd <cap>` (or `--max-usd <cap>`) is explicitly passed alongside `DEALPORT_API_KEY` or `DP_API_KEY`.
- `include_site=1` physical facility, flood, EPA, elevation, and grid/substation screening adds **$0.00** to a `$0.01` `Record` read (`$0.00` on 30-day repeat).
- Generic role mailboxes (`info@`, `sales@`, `support@`, `office@`) are rejected so founder/principal resolution reflects verified human decision-makers.
