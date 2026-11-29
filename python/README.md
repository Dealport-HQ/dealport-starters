# Dealport Python Multi-Agent Starter Suite (`python/`)

Zero-dependency **Python 3.10+** origination agents and multi-agent tool adapters (**OpenAI**, **Anthropic**, **LangChain / LangGraph**, and **CrewAI**) for **[Dealport](https://dealport.com)** V4 (`v0.1.7`, **`47` MCP tools**).

Every starter works **right away with zero API key** via `--preview` / `--demo` (calling `preview_market_records` and `preview_companies` for **`$0.00`** over Dealport's Streamable HTTP MCP endpoint `https://app.dealport.com/api/mcp`) and unlocks full cited `Record` evaluation, 50-state parcel lookup, LLC principal unmasking, warm connection checks, and `Project` writeback once `DP_API_KEY` is configured (**`$5.00` free starting balance** at **[app.dealport.com/connect?tab=keys](https://app.dealport.com/connect?tab=keys)**).

---

## 10-Second Keyless Demo (`$0.00`, Zero API Key Required)

```bash
# 0. Starter 06: Size 20+ yr non-franchise succession operators + live rec_hir_* & rec_nws_* filings ($0.00)
python3 python/06_founder_succession_site_screener.py --demo --state OH --query "precision machining"

# 1. Starter 05: Size LMM primary filings, contracts, manifests, tax docs & permits live via MCP ($0.00)
python3 python/05_llc_parcel_unmasker.py --preview --state OH

# 2. Starter 01: Size an Ohio commercial HVAC buy-box live via Dealport MCP ($0.00)
python3 python/pe_buybox_agent.py --demo --state OH --naics 238220

# 3. Starter 02: Size New York CRE property operators & verify live CRE MCP tools ($0.00)
python3 python/cre_maturity_radar.py --demo --state NY

# 4. Starter 03: Inspect a territory CSV, 250-row batch plan, and USD quote ceiling ($0.00)
python3 python/crm_csv_enricher.py --demo --input starters/crm-csv-enricher/examples/sample-targets.csv
```

---

## Full Authenticated `DP_API_KEY` Workflows

```bash
export DP_API_KEY=dp_live_...

# 1. PE & Search Fund Buy-Box Agent (deterministic OR --mode openai / --mode anthropic)
python3 python/pe_buybox_agent.py \
  --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json \
  --state OH \
  --limit 5 \
  --project "Ohio Commercial HVAC" \
  --unlock-owners \
  --max-usd 0.50

# 2. CRE Loan-Maturity & 50-State Parcel Owner Radar ($0.00 building quote + --confirm-max-usd gate)
python3 python/cre_maturity_radar.py \
  --borough BK \
  --min-units 20 \
  --loan-due-by 2027 \
  --parcels-csv starters/cre-loan-maturity-radar/examples/sample-parcels.csv \
  --confirm-max-usd 1.00 \
  --out-md cre-radar-digest.md \
  --out-csv cre-radar-digest.csv

# 3. Territory & CRM CSV Matcher + Cited Enricher (250-row $0.00 batches + Project sync)
python3 python/crm_csv_enricher.py \
  --input starters/crm-csv-enricher/examples/sample-targets.csv \
  --output enriched-output.csv \
  --project "Midwest Territory Sync" \
  --enrich-records \
  --enrich-owners \
  --max-usd 1.00

# 4. Weekly Buy-Box + LMM Filings + 7-Day `what_changed` Digest (powers GitHub Actions cron)
python3 python/weekly_buybox_radar.py \
  --state OH \
  --project "Ohio Commercial HVAC" \
  --days 7 \
  --max-usd 0.30 \
  --out-md weekly-digest.md

# 5. LLC, 50-State Parcel & LMM Filings Unmasker (search_market_records + lookup_property + resolve_llc_owner + find_connection)
python3 python/05_llc_parcel_unmasker.py \
  --state OH \
  --record-type contract \
  --parcels-csv starters/05-llc-parcel-and-filings-unmasker/examples/sample-filings-parcels.csv \
  --limit 5 \
  --project "Ohio LMM Contracts & Industrial Parcels" \
  --max-spend-usd 0.85 \
  --out-md unmasker-brief.md

# 6. 20+ Year Founder Succession & Facility Site Screener (founded_before=2006 + include_site=1 + lookup_property + resolve_llc_owner)
python3 python/06_founder_succession_site_screener.py \
  --state OH \
  --query "precision machining" \
  --founded-before 2006 \
  --limit 3 \
  --project "Ohio 20+ Yr Machining Succession" \
  --max-spend-usd 0.50 \
  --out-md succession-brief.md
```

---

## Multi-Agent Tool Adapters (`OpenAI`, `Anthropic`, `LangChain`, `CrewAI`)

`python/multi_agent.py` wraps every tool call in `GuardedToolDispatcher`, enforcing workspace `list_blocklist` anti-collision checks (**`$0.00`**), opt-in `--unlock-owners` gating (`find_owner`, `resolve_llc_owner`), and plain-USD `BudgetTracker` caps across company, LMM market-record (`preview_market_records`, `search_market_records`), 50-state parcel (`lookup_property`), and warm-path (`find_connection`) tools:

```python
from python import (
    BlocklistIndex,
    BudgetTracker,
    DealportMiniClient,
    build_anthropic_tools,
    build_crewai_tools,
    build_langchain_tools,
    build_openai_tools,
)

client = DealportMiniClient()
blocklist = BlocklistIndex(client.list_blocklist())
budget = BudgetTracker(max_usd=0.50)

# OpenAI Chat Completions / Agents SDK schemas
oa_tools = build_openai_tools(unlock_owners=True)

# Anthropic Messages input_schema definitions
claude_tools = build_anthropic_tools(unlock_owners=True)

# LangChain / LangGraph StructuredTool-compatible map (.invoke(...) or .to_langchain())
lc_tools = build_langchain_tools(client, budget=budget, blocklist=blocklist, unlock_owners=True)
filings_preview = lc_tools["preview_market_records"].invoke({"state": "OH", "record_type": "contract"})

# CrewAI Agent-ready tool wrappers (.run(...))
crew_tools = build_crewai_tools(client, budget=budget, blocklist=blocklist, unlock_owners=True)
```

---

## Run Deterministic Python E2E Suite

```bash
python3 -m unittest -v
```
