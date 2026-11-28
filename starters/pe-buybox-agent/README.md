# Starter Kit 1: Off-Market PE & Search Fund Buy-Box Sourcing Agent

Sizes a US private-company buy-box for **`$0.00`**, enforces workspace `blocklist` exclusions (**`$0.00`**), opens primary-filing cited `Record`s + website Markdown, scores candidates `0-100` against configurable JSON `Playbook` rubrics, persists verdicts into a living **Dealport** `Project` (**`$0.00`**), and unlocks verified human owners (**`$0.09`** hit / **`$0.00`** miss) strictly when `--unlock-owners --max-usd <cap>` is passed.

Supports **both** out of the box:
1. **Deterministic zero-LLM `Playbook` scoring mode** (runs immediately with only `DP_API_KEY`).
2. **Autonomous LLM tool-calling mode** (`OPENAI_API_KEY` or `ANTHROPIC_API_KEY` via `dealport/tools`: `openaiTools`, `anthropicTools`, `vercelAiTools`, and guarded `dispatchToolCall`).

---

## Included Playbook Rubrics

- [`playbooks/commercial-hvac.json`](./playbooks/commercial-hvac.json): Independent commercial HVAC & mechanical service contractors (NAICS `238220`, 15-150 employees, `$2.5M-$35M` revenue, recurring preventative maintenance signals).
- [`playbooks/b2b-services.json`](./playbooks/b2b-services.json): Independent B2B recurring facility, testing, and compliance operators (NAICS `561720`, `561790`, `541620`).

---

## Usage (Node.js 20+)

```bash
# 1. Size buy-box universe for $0.00 without opening paid Records
node starters/pe-buybox-agent/index.mjs \
  --preview-only \
  --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json \
  --state OH

# 2. Deterministic Playbook scoring + $0.00 Dealport Project writeback (no owner spend)
node starters/pe-buybox-agent/index.mjs \
  --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json \
  --state OH \
  --limit 5 \
  --project "Ohio Commercial HVAC"

# 3. Unlock verified human owner phones & emails for priority/qualified targets with a hard USD cap
node starters/pe-buybox-agent/index.mjs \
  --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json \
  --state OH \
  --limit 5 \
  --project "Ohio Commercial HVAC" \
  --unlock-owners \
  --max-usd 0.50 \
  --json

# 4. Autonomous OpenAI / Anthropic tool-calling loop via dealport/tools
OPENAI_API_KEY=$OPENAI_API_KEY node starters/pe-buybox-agent/index.mjs \
  --mode llm \
  --playbook starters/pe-buybox-agent/playbooks/b2b-services.json \
  --state TX \
  --limit 3 \
  --project "Texas B2B Services" \
  --max-usd 0.30
```

## Usage (Python 3.10+)

```bash
python3 starters/pe-buybox-agent/pe_buybox_agent.py \
  --preview-only \
  --playbook starters/pe-buybox-agent/playbooks/commercial-hvac.json \
  --state OH
```
