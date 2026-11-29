# CLAUDE.md - Dealport V4 Origination Starter Kits

Claude Code automatically loads `.mcp.json` in this repository, connecting you to the official **Dealport** Remote Streamable HTTP MCP server (`https://app.dealport.com/api/mcp`, `47` V4 tools).

Read [`AGENTS.md`](./AGENTS.md) for full Dealport V4 domain nouns (`Record`, `Project`, `Playbook`, and **Avery**, Dealport's AI outreach specialist), plain-USD rate card, and zero-waste budget invariants.

## Quick Commands

```bash
# Run $0.00 keyless MCP demos right away (zero API key required)
npm run starter:succession -- --demo --state OH --query "precision machining"
python3 python/06_founder_succession_site_screener.py --demo --state OH --query "precision machining"
npm run starter:unmask -- --preview --state OH
python3 python/05_llc_parcel_unmasker.py --preview --state OH
python3 python/pe_buybox_agent.py --demo --state OH --naics 238220
npm run starter:watch -- --simulate --json

# Authenticate once ($5.00 free starting balance at https://app.dealport.com/connect?tab=keys)
npx dealport login --key dp_live_...

# 1. PE & Search Fund Buy-Box Agent ($0.00 preview first)
npm run starter:pe -- --preview-only --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json --state OH

# 2. CRE Loan-Maturity & 50-State Parcel Owner Radar ($0.00 building-owner quote first)
npm run starter:cre -- --borough BK --min-units 20 --loan-due-by 2027 --loan-holder bank --project "Brooklyn 2027 Maturities"

# 3. Zero-Waste Territory & CRM CSV Matcher + Cited Enricher ($0.00 250-row batch match + quote)
npm run starter:csv -- --input starters/crm-csv-enricher/examples/sample-targets.csv --project "Q4 Territory Sync"

# 4. Signed Project Watch Webhook Receiver & 7-Day Diff Router
npm run starter:watch -- --poll-days 7 --categories leadership,license,filing

# 5. LLC, 50-State Parcel & LMM Filings Unmasker
npm run starter:unmask -- --state OH --record-type contract --limit 5 --project "Ohio LMM Contracts" --max-spend-usd 0.85

# 6. 20+ Year Founder Succession & Facility Site Screener
npm run starter:succession -- --state OH --query "precision machining" --founded-before 2006 --limit 3 --project "Ohio 20+ Yr Machining" --max-spend-usd 0.42

# Run full deterministic Node.js & Python E2E suites
npm test
python3 -m unittest -v
```
