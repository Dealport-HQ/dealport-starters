# Starter Kit 3: Zero-Waste Territory & CRM CSV Matcher + Cited Enricher

Matches any legacy CRM or territory spreadsheet against **Dealport**'s 28M+ US company `Record`s with zero wasted spend:

1. **250-Row Auto-Chunked `$0.00` Batch Matching:** Streams arbitrary-length CSVs in 250-row chunks through `matchCompanyList` (`POST /api/v1/companies/match`), resolving exact website domains and fuzzy company names + cities/states for **`$0.00`**.
2. **Workspace `blocklist` Shield (`$0.00`):** Flags NDA, portfolio, CRM, and passed-deal accounts via `listBlocklist` before spending `$0.01`.
3. **Exact Match Rate & Plain-USD Quote Before Spend:** Prints exact match rate + maximum Record/owner USD quote before executing any paid call.
4. **Opt-In Cited Enrichment + `Project` Sync:** With `--enrich-records` (**`$0.01`**/record) and/or `--enrich-owners` (**`$0.09`**/verified hit, **`$0.00`**/miss; skips rows that already have phone + email) under `--max-usd <cap>`, writes `enriched-output.csv` with `basis` (`filed | observed | estimate`) + source URLs and syncs matched companies into a Dealport `Project` (**`$0.00`**).

---

## Usage (Node.js 20+)

```bash
# 1. $0.00 Match + Exact USD Quote + Project Sync (spends $0.00)
node starters/crm-csv-enricher/index.mjs \
  --input starters/crm-csv-enricher/examples/sample-targets.csv \
  --output enriched-output.csv \
  --project "Midwest Territory Sync"

# 2. Enrich primary-filing Records ($0.01) + verified human owners ($0.09 hit / $0.00 miss) up to $1.00
node starters/crm-csv-enricher/index.mjs \
  --input starters/crm-csv-enricher/examples/sample-targets.csv \
  --output enriched-output.csv \
  --project "Midwest Territory Sync" \
  --enrich-records \
  --enrich-owners \
  --max-usd 1.00 \
  --json
```

## Usage (Python 3.10+)

```bash
python3 starters/crm-csv-enricher/crm_csv_enricher.py \
  --input starters/crm-csv-enricher/examples/sample-targets.csv \
  --output enriched-output.csv
```
