#!/usr/bin/env python3
"""
Dealport V4 Python Starter 3: Zero-Waste Territory & CRM CSV Matcher + Cited Enricher.

Supports:
1. Keyless `$0.00` `--demo`: Parses any territory/CRM CSV, computes the 250-row batch plan and exact
   plain-USD quote ceiling, and verifies live Dealport MCP connectivity (`preview_companies`, `$0.00`)
   with ZERO API key required!
2. Authenticated `DP_API_KEY`: Auto-chunks CSVs in 250-row `$0.00` `match_companies` batches, applies
   workspace `list_blocklist` ($0.00), optionally opens cited `Record`s ($0.01) and verified human owners
   ($0.09 hit / $0.00 miss) under `--max-usd <cap>`, writes `enriched-output.csv`, and syncs to a `Project`.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from python.shared import (  # noqa: E402
    BlocklistIndex,
    BudgetTracker,
    DealportHttpError,
    DealportMiniClient,
    format_usd,
    normalize_domain,
    round_usd,
)

MATCH_BATCH_SIZE = 250
DEFAULT_INPUT_CSV = REPO_ROOT / "starters" / "crm-csv-enricher" / "examples" / "sample-targets.csv"

ENRICHED_COLUMNS = [
    "dealport_matched",
    "dealport_match_method",
    "dealport_company_id",
    "dealport_company_name",
    "dealport_blocklisted",
    "dealport_blocklist_reason",
    "dealport_revenue_usd",
    "dealport_revenue_basis",
    "dealport_employees",
    "dealport_employees_basis",
    "dealport_primary_source_url",
    "dealport_owner_name",
    "dealport_owner_role",
    "dealport_owner_phone",
    "dealport_owner_email",
    "dealport_owner_cost_usd",
    "dealport_record_url",
]


def _pick_col(row: dict[str, Any], candidates: list[str]) -> str:
    lower_map = {str(k).strip().lower(): str(v).strip() for k, v in row.items() if k is not None and v is not None}
    for key in candidates:
        val = lower_map.get(key)
        if val:
            return val
    return ""


def run_crm_csv_enricher(
    *,
    input_path: str | Path = DEFAULT_INPUT_CSV,
    output_path: str | Path = "enriched-output.csv",
    demo: bool = False,
    project_name: str = "CRM Territory Sync",
    enrich_records: bool = False,
    enrich_owners: bool = False,
    force_owners: bool = False,
    max_usd: float | None = None,
    write_output: bool = True,
    api_key: str | None = None,
    base_url: str | None = None,
) -> dict[str, Any]:
    if (enrich_records or enrich_owners) and max_usd is None and not demo:
        raise ValueError("Explicit --max-usd <cap> is required when --enrich-records or --enrich-owners is set.")

    with Path(input_path).open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        input_headers = list(reader.fieldnames or [])
        raw_rows = [dict(r) for r in reader if any(str(v or "").strip() for v in r.values())]

    if not raw_rows:
        raise ValueError("Input CSV contains zero data rows.")

    normalized_inputs: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_rows):
        normalized_inputs.append(
            {
                "row_index": idx,
                "raw": row,
                "external_id": _pick_col(row, ["external_id", "id", "crm_id", "account_id"]) or f"row_{idx + 1}",
                "name": _pick_col(row, ["name", "company_name", "company", "account_name", "organization"]) or None,
                "domain": normalize_domain(_pick_col(row, ["domain", "website", "url", "company_domain"])) or None,
                "city": _pick_col(row, ["city", "hq_city", "billing_city"]) or None,
                "state": _pick_col(row, ["state", "hq_state", "billing_state"]) or None,
                "existing_phone": _pick_col(row, ["existing_phone", "phone", "owner_phone"]),
                "existing_email": _pick_col(row, ["existing_email", "email", "owner_email"]),
            }
        )

    batches_planned = (len(normalized_inputs) + MATCH_BATCH_SIZE - 1) // MATCH_BATCH_SIZE
    client = DealportMiniClient(api_key=api_key, base_url=base_url)

    if demo:
        first_state = next((item["state"] for item in normalized_inputs if item["state"]), "OH")
        mcp_preview = client.keyless_preview_companies(state=first_state, independent=True)
        rows_missing_contact = sum(
            1 for item in normalized_inputs if force_owners or not (item["existing_phone"] and item["existing_email"])
        )
        return {
            "status": "demo_keyless_csv_plan",
            "mode": "demo",
            "total_rows": len(normalized_inputs),
            "batches_planned": batches_planned,
            "batch_size": MATCH_BATCH_SIZE,
            "sample_state": first_state,
            "state_universe_count": int(mcp_preview.get("matching_count") or 0),
            "quote_ceiling_if_all_match": {
                "match_cost_usd": 0.0,
                "records_max_usd": round_usd(len(normalized_inputs) * 0.01),
                "owners_max_usd": round_usd(rows_missing_contact * 0.09),
            },
            "spent_usd": 0.0,
            "setup_url": "https://app.dealport.com/connect?tab=keys",
        }

    blocklist = BlocklistIndex(client.list_blocklist())
    matched_by_idx: dict[int, dict[str, Any]] = {}
    domain_exact_count = 0
    fuzzy_count = 0

    for start in range(0, len(normalized_inputs), MATCH_BATCH_SIZE):
        chunk = normalized_inputs[start : start + MATCH_BATCH_SIZE]
        res = client.match_companies(
            [
                {
                    "external_id": item["external_id"],
                    "name": item["name"],
                    "domain": item["domain"],
                    "city": item["city"],
                    "state": item["state"],
                }
                for item in chunk
            ]
        )
        results = (res.get("data") or {}).get("results") or []
        for i, item in enumerate(chunk):
            m = results[i] if i < len(results) else {"matched": False}
            matched_by_idx[item["row_index"]] = m
            if m.get("matched"):
                if m.get("match_method") == "domain_exact":
                    domain_exact_count += 1
                elif m.get("match_method") == "name_fuzzy":
                    fuzzy_count += 1

    matched_count = 0
    blocklisted_count = 0
    eligible_records_count = 0
    eligible_owners_count = 0
    working_rows: list[dict[str, Any]] = []

    for item in normalized_inputs:
        m = matched_by_idx.get(item["row_index"], {"matched": False})
        if not m.get("matched") or not m.get("company_id"):
            working_rows.append({"item": item, "match": m, "blocklist_hit": None, "eligible": False, "needs_owner": False})
            continue
        matched_count += 1
        b_hit = blocklist.match(
            company_id=m.get("company_id"),
            domain=m.get("domain") or item["domain"],
            name=m.get("company_name") or item["name"],
        )
        if b_hit:
            blocklisted_count += 1
            working_rows.append({"item": item, "match": m, "blocklist_hit": b_hit, "eligible": False, "needs_owner": False})
            continue

        eligible_records_count += 1
        needs_owner = force_owners or not (item["existing_phone"] and item["existing_email"])
        if needs_owner:
            eligible_owners_count += 1
        working_rows.append({"item": item, "match": m, "blocklist_hit": None, "eligible": True, "needs_owner": needs_owner})

    quote = {
        "match_cost_usd": 0.0,
        "records_quote_usd": round_usd(eligible_records_count * 0.01) if enrich_records else 0.0,
        "max_owners_quote_usd": round_usd(eligible_owners_count * 0.09) if enrich_owners else 0.0,
        "max_total_quote_usd": round_usd(
            (eligible_records_count * 0.01 if enrich_records else 0.0)
            + (eligible_owners_count * 0.09 if enrich_owners else 0.0)
        ),
    }

    budget = BudgetTracker(max_usd if max_usd is not None else 0.0)
    records_enriched = 0
    owner_hits = 0
    owner_misses = 0
    budget_halted = False
    output_rows: list[dict[str, Any]] = []
    annotations: list[dict[str, Any]] = []

    for entry in working_rows:
        item = entry["item"]
        m = entry["match"]
        b_hit = entry["blocklist_hit"]
        out_row = dict(item["raw"])
        cached_owner = m.get("cached_owner") or {}

        out_row["dealport_matched"] = bool(m.get("matched") and m.get("company_id"))
        out_row["dealport_match_method"] = m.get("match_method") or ""
        out_row["dealport_company_id"] = m.get("company_id") or ""
        out_row["dealport_company_name"] = m.get("company_name") or ""
        out_row["dealport_blocklisted"] = bool(b_hit)
        out_row["dealport_blocklist_reason"] = (b_hit or {}).get("reason") or ""
        out_row["dealport_revenue_usd"] = ""
        out_row["dealport_revenue_basis"] = ""
        out_row["dealport_employees"] = ""
        out_row["dealport_employees_basis"] = ""
        out_row["dealport_primary_source_url"] = ""
        out_row["dealport_owner_name"] = cached_owner.get("name") or ""
        out_row["dealport_owner_role"] = cached_owner.get("role") or ""
        out_row["dealport_owner_phone"] = item["existing_phone"]
        out_row["dealport_owner_email"] = item["existing_email"]
        out_row["dealport_owner_cost_usd"] = 0.0
        out_row["dealport_record_url"] = m.get("record_url") or ""

        if entry["eligible"] and enrich_records:
            if budget.can_afford(0.01):
                rec_res = client.get_record(m["company_id"])
                budget.record("get_record", float(rec_res.get("cost_usd") or 0.01), {"company_id": m["company_id"]})
                records_enriched += 1
                rec = rec_res.get("data") or {}
                facts = rec.get("facts") or []
                rev_f = next((f for f in facts if f.get("kind") == "revenue"), None)
                emp_f = next((f for f in facts if f.get("kind") == "employees"), None)
                primary_url = (
                    ((rev_f or {}).get("source") or {}).get("url")
                    or ((emp_f or {}).get("source") or {}).get("url")
                    or next((s.get("url") for s in (rec.get("sources") or []) if s.get("url")), "")
                )
                out_row["dealport_revenue_usd"] = (rev_f or {}).get("value") or ""
                out_row["dealport_revenue_basis"] = (rev_f or {}).get("basis") or ""
                out_row["dealport_employees"] = (emp_f or {}).get("value") or ""
                out_row["dealport_employees_basis"] = (emp_f or {}).get("basis") or ""
                out_row["dealport_primary_source_url"] = primary_url
                out_row["dealport_record_url"] = rec_res.get("record_url") or out_row["dealport_record_url"]
            else:
                budget_halted = True

        if entry["eligible"] and enrich_owners and entry["needs_owner"]:
            if budget.can_afford(0.09):
                ow_res = client.find_owner(m["company_id"])
                ow_cost = float(ow_res.get("cost_usd") or 0.0)
                budget.record("find_owner", ow_cost, {"company_id": m["company_id"]})
                out_row["dealport_owner_cost_usd"] = ow_cost
                person = ow_res.get("person") or {}
                if person.get("name"):
                    out_row["dealport_owner_name"] = person["name"]
                    out_row["dealport_owner_role"] = person.get("role") or out_row["dealport_owner_role"]
                if ow_res.get("phone") or ow_res.get("email"):
                    owner_hits += 1
                    out_row["dealport_owner_phone"] = ow_res.get("phone") or out_row["dealport_owner_phone"]
                    out_row["dealport_owner_email"] = ow_res.get("email") or out_row["dealport_owner_email"]
                else:
                    owner_misses += 1
            else:
                budget_halted = True

        if entry["eligible"]:
            rationale_parts = [f"Matched via {m.get('match_method') or 'dealport'}"]
            if out_row["dealport_revenue_usd"] != "":
                rationale_parts.append(f"revenue ${out_row['dealport_revenue_usd']} [basis: {out_row['dealport_revenue_basis']}]")
            if out_row["dealport_primary_source_url"]:
                rationale_parts.append(f"Source: {out_row['dealport_primary_source_url']}")
            annotations.append(
                {
                    "company_id": m["company_id"],
                    "verdict": "priority" if (out_row["dealport_owner_email"] or out_row["dealport_owner_phone"]) else "qualified",
                    "rationale": "; ".join(rationale_parts),
                }
            )

        output_rows.append(out_row)

    project_board_url = None
    for start in range(0, len(annotations), 100):
        sync_res = client.annotate_companies(
            project_name=project_name,
            agent_label="python-crm-csv-enricher/v4",
            items=annotations[start : start + 100],
        )
        project_board_url = (sync_res.get("data") or {}).get("board_url") or project_board_url

    final_headers = input_headers + [c for c in ENRICHED_COLUMNS if c not in input_headers]
    out_resolved = str(Path(output_path).resolve())
    if write_output:
        with Path(out_resolved).open("w", encoding="utf-8", newline="") as out_f:
            writer = csv.DictWriter(out_f, fieldnames=final_headers)
            writer.writeheader()
            writer.writerows(output_rows)

    return {
        "status": "enriched" if (enrich_records or enrich_owners) else "matched_quote_only",
        "project_name": project_name,
        "project_board_url": project_board_url,
        "output_path": out_resolved,
        "total_rows": len(raw_rows),
        "batches_count": batches_planned,
        "matched_count": matched_count,
        "unmatched_count": len(raw_rows) - matched_count,
        "match_rate_pct": round((matched_count / len(raw_rows)) * 100, 1),
        "domain_exact_count": domain_exact_count,
        "name_fuzzy_count": fuzzy_count,
        "blocklist_excluded_count": blocklisted_count,
        "eligible_matched_count": eligible_records_count,
        "records_enriched_count": records_enriched,
        "owner_hits_count": owner_hits,
        "owner_misses_count": owner_misses,
        "quote": quote,
        "spent_usd": budget.spent_usd,
        "max_usd": max_usd,
        "budget_halted": budget_halted,
        "rows": output_rows,
        "ledger": budget.events,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Dealport V4 Python CRM CSV Matcher + Cited Enricher")
    parser.add_argument("--input", default=str(DEFAULT_INPUT_CSV), help="Input CSV path")
    parser.add_argument("--output", default="enriched-output.csv", help="Output CSV path")
    parser.add_argument("--demo", action="store_true", help="Run $0.00 keyless CSV batch plan & live MCP check")
    parser.add_argument("--project", default="CRM Territory Sync", help="Target Dealport Project")
    parser.add_argument("--enrich-records", action="store_true", help="Open cited Dealport Records ($0.01/record)")
    parser.add_argument("--enrich-owners", action="store_true", help="Resolve verified human owners ($0.09 hit / $0.00 miss)")
    parser.add_argument("--force-owners", action="store_true", help="Re-verify rows with existing phone + email")
    parser.add_argument("--max-usd", type=float, help="Required plain-USD budget ceiling for paid steps")
    parser.add_argument("--api-key", help="Optional Dealport API key override")
    parser.add_argument("--base-url", help="Optional Dealport API base URL override")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output")
    args = parser.parse_args(argv)

    try:
        result = run_crm_csv_enricher(
            input_path=args.input,
            output_path=args.output,
            demo=args.demo,
            project_name=args.project,
            enrich_records=args.enrich_records,
            enrich_owners=args.enrich_owners,
            force_owners=args.force_owners,
            max_usd=args.max_usd,
            api_key=args.api_key,
            base_url=args.base_url,
        )
        if args.json:
            print(json.dumps(result, indent=2))
        elif result["status"] == "demo_keyless_csv_plan":
            q = result["quote_ceiling_if_all_match"]
            print(
                f"Dealport CSV Keyless Demo ($0.00): {result['total_rows']} row(s) across {result['batches_planned']} batch(es) of {result['batch_size']}.\n"
                f"Sample State ({result['sample_state']}) Universe: {result['state_universe_count']} private companies | "
                f"Match cost: $0.00 | Max Record pass: {format_usd(q['records_max_usd'])} | Max Owner pass: {format_usd(q['owners_max_usd'])}"
            )
        else:
            print(
                f"Matched {result['matched_count']}/{result['total_rows']} ({result['match_rate_pct']}%) for $0.00. "
                f"Enrichment spend: {format_usd(result['spent_usd'])} -> {result['output_path']}"
            )
        return 0
    except DealportHttpError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 2 if err.is_insufficient_balance else 1
    except Exception as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
