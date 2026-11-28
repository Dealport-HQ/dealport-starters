# Starter Kit 2: Commercial Real Estate Loan-Maturity & 50-State Parcel Owner Radar

Origination radar for debt brokers, acquisitions teams, and commercial real estate operators:

1. **NYC Commercial & Multifamily Loan Maturities:** Searches NYC buildings via `searchBuildings` across `borough` (`MN`, `BK`, `QN`, `BX`, `SI`), `minUnits`, `loanDueBy`, `loanHolder` (`agency`, `cmbs`, `bank`), and distress/regulatory `signal` (`rent_stabilized`, `dob_penalties`, `housing_court`, `tax_lien`, `ll97`).
2. **50-State US Parcel Lookup:** Queries any US street address or parcel CSV across 160M+ county parcels via `lookupProperty` (**`$0.03`** per matched parcel; **`$0.00`** on miss or 30-day repeat).
3. **`$0.00` Quote Gate + `--confirm-max-usd` Enforcement:** Always quotes NYC building-owner batches for **`$0.00`** (`researchBuildingOwners` without `confirmMaxUsd`) and enforces `--confirm-max-usd <cap>` before resolving NYC building principals (**`$0.05`**/owner) or unmasking deed LLC managing members via `resolveLlcOwner` (**`$0.09`** verified contact hit / **`$0.00`** miss).
4. **Cited Digest & Slack Delivery:** Exports Markdown + CSV digests with primary county/city citations and optionally posts to `SLACK_WEBHOOK_URL`.

---

## Usage (Node.js 20+)

```bash
# 1. Search Brooklyn 20+ unit bank loans due by 2027 and get a $0.00 owner-resolution quote
node starters/cre-loan-maturity-radar/index.mjs \
  --borough BK \
  --min-units 20 \
  --loan-due-by 2027 \
  --loan-holder bank \
  --project "Brooklyn 2027 Maturities"

# 2. Confirm up to $1.00 to resolve NYC building principals ($0.05/owner) + unmask 50-state parcel LLCs ($0.09 hit / $0.00 miss)
SLACK_WEBHOOK_URL=$SLACK_WEBHOOK_URL node starters/cre-loan-maturity-radar/index.mjs \
  --borough BK \
  --min-units 20 \
  --loan-due-by 2027 \
  --parcels-csv starters/cre-loan-maturity-radar/examples/sample-parcels.csv \
  --project "Q4 CRE Refi Radar" \
  --confirm-max-usd 1.00 \
  --out-md cre-radar-digest.md \
  --out-csv cre-radar-digest.csv
```

## Usage (Python 3.10+)

```bash
python3 starters/cre-loan-maturity-radar/cre_radar.py \
  --borough BK \
  --min-units 20 \
  --loan-due-by 2027 \
  --loan-holder bank
```
