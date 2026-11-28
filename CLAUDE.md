# CLAUDE.md - Dealport V4 Origination Starter Kits

Claude Code automatically loads `.mcp.json` in this repository, connecting you to the official **Dealport** Remote Streamable HTTP MCP server (`https://app.dealport.com/api/mcp`).

Read [`AGENTS.md`](./AGENTS.md) for full Dealport V4 domain nouns (`Record`, `Project`, `Playbook`, and **Avery**, Dealport's AI outreach specialist), plain-USD rate card, and zero-waste budget invariants.

## Quick Commands

```bash
# Authenticate once ($5.00 free starting balance at https://app.dealport.com/connect?tab=keys)
npx dealport login --key dp_live_...

# 1. PE & Search Fund Buy-Box Agent ($0.00 preview first)
npm run starter:pe -- --preview-only --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json --state OH

# Score candidates deterministically or via OpenAI / Anthropic tool-calling and write to a Dealport Project
npm run starter:pe -- --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json --state OH --limit 5 --project "Ohio Commercial HVAC"

# 2. CRE Loan-Maturity & 50-State Parcel Owner Radar ($0.00 building-owner quote first)
npm run starter:cre -- --borough BK --min-units 20 --loan-due-by 2027 --loan-holder bank --project "Brooklyn 2027 Maturities"

# 3. Zero-Waste Territory & CRM CSV Matcher + Cited Enricher ($0.00 250-row batch match + quote)
npm run starter:csv -- --input starters/crm-csv-enricher/examples/sample-targets.csv --project "Q4 Territory Sync"

# Run full deterministic E2E test suite
npm test
```
