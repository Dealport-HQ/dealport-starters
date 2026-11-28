#!/usr/bin/env python3
"""
Dealport V4 Python Starter 2: Commercial Real Estate Loan-Maturity & 50-State Parcel Owner Radar.

Supports:
1. Keyless `$0.00` `--demo`: Sizes US commercial property lessors & real-estate operators via live
   `https://app.dealport.com/api/mcp` (`preview_companies`, NAICS `531120` / `531110`) with ZERO API key!
2. Authenticated `DP_API_KEY`: Searches NYC commercial/multifamily buildings (`search_buildings`), queries
   50-state county parcels (`lookup_property`, $0.03 hit / $0.00 miss), filters workspace `list_blocklist` ($0.00),
   quotes NYC building owners for $0.00, enforces `--confirm-max-usd` before $0.05/owner or $0.09-hit
   `resolve_llc_owner`, exports cited Markdown + CSV digests, and optionally posts to `SLACK_WEBHOOK_URL`.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import re
import sys
import urllib.request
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
    round_usd,
)

ENTITY_RE = re.compile(
    r"\b(llc|l\.l\.c\.|inc|corp|corporation|lp|l\.p\.|llp|holdings|realty|properties|partners|associates|trust|group|ventures)\b",
    re.IGNORECASE,
)

CSV_HEADERS = [
    "source_kind",
    "identifier",
    "address",
    "city",
    "state",
    "units_or_sqft",
    "loan_holder",
    "loan_due_year",
    "deed_owner_of_record",
    "owner_is_entity",
    "blocklist_excluded",
    "principal_name",
    "principal_role",
    "principal_phone",
    "principal_email",
    "resolution_status",
    "citation_url",
    "record_url",
    "step_cost_usd",
]


def is_entity_owner(name: str | None) -> bool:
    return bool(name and ENTITY_RE.search(name))


def render_radar_markdown(
    *,
    project_name: str,
    quote_summary: dict[str, Any] | None,
    rows: list[dict[str, Any]],
    discovery_usd: float,
    owner_usd: float,
    confirm_max_usd: float | None,
) -> str:
    cap_label = f" (cap: {format_usd(confirm_max_usd)})" if confirm_max_usd is not None else " (quote-only; pass --confirm-max-usd to resolve)"
    lines = [
        f"# Dealport CRE Loan-Maturity & Parcel Owner Radar: {project_name}",
        "",
        f"- **Properties Analyzed:** {len(rows)}",
        f"- **Property Discovery Spend:** {format_usd(discovery_usd)}",
        f"- **Owner & LLC Resolution Spend:** {format_usd(owner_usd)}{cap_label}",
    ]
    if quote_summary:
        mode_tag = "quoted only" if quote_summary.get("quoted_only") else "confirmed & started"
        lines.append(
            f"- **NYC Building Owner Quote ($0.00):** {quote_summary['owners_to_research']} owner(s) across "
            f"{quote_summary['lots_matched']} lot(s) at {format_usd(quote_summary['each_usd'])}/owner = "
            f"**{format_usd(quote_summary['total_usd'])}** ({mode_tag})"
        )

    lines.extend(
        [
            "",
            "| Type | ID (BBL / Parcel) | Address | Loan / Maturity | Deed Owner | Human Principal | Direct Contact | Citation |",
            "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )
    for r in rows:
        loan_col = (
            f"{r['loan_holder'] or 'mortgage'} / {r['loan_due_year'] or 'n/a'}"
            if (r.get("loan_holder") or r.get("loan_due_year"))
            else "parcel deed"
        )
        principal_col = (
            f"{r['principal_name']} ({r['principal_role']})"
            if r.get("principal_name") and r.get("principal_role")
            else (r.get("principal_name") or r.get("resolution_status") or "n/a")
        )
        contact_col = " / ".join(x for x in (r.get("principal_phone"), r.get("principal_email")) if x) or "n/a"
        cite_col = r.get("citation_url") or r.get("record_url") or "n/a"
        lines.append(
            f"| {r['source_kind']} | `{r['identifier']}` | {r['address']}, {r['city']}, {r['state']} | "
            f"{loan_col} | {r.get('deed_owner_of_record') or 'n/a'} | {principal_col} | {contact_col} | {cite_col} |"
        )
    return "\n".join(lines) + "\n"


def post_radar_to_slack(
    webhook_url: str,
    *,
    project_name: str,
    rows: list[dict[str, Any]],
    total_spent_usd: float,
) -> dict[str, Any]:
    verified = sum(1 for r in rows if r.get("principal_phone") or r.get("principal_email"))
    text = f"*Dealport CRE Radar:* {project_name}\nProperties: {len(rows)} | Verified Human Principals: {verified} | Total Spend: {format_usd(total_spent_usd)}"
    req = urllib.request.Request(
        webhook_url,
        data=json.dumps({"text": text, "blocks": [{"type": "section", "text": {"type": "mrkdwn", "text": text}}]}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return {"delivered": True, "status": resp.status}


def run_cre_maturity_radar(
    *,
    demo: bool = False,
    borough: str | None = None,
    min_units: int | None = None,
    loan_due_by: int | None = None,
    loan_holder: str | None = None,
    addresses: list[str] | None = None,
    city: str | None = None,
    state: str | None = None,
    zip_code: str | None = None,
    parcels_csv_path: str | Path | None = None,
    project_name: str = "CRE Loan Maturity & Parcel Radar",
    confirm_max_usd: float | None = None,
    out_md_path: str | Path | None = None,
    out_csv_path: str | Path | None = None,
    slack_webhook_url: str | None = None,
    api_key: str | None = None,
    base_url: str | None = None,
) -> dict[str, Any]:
    client = DealportMiniClient(api_key=api_key, base_url=base_url)

    if demo:
        target_state = (state or "NY").strip().upper()
        preview = client.keyless_preview_companies(
            state=target_state,
            naics=["531311", "531312", "531210"],
            independent=True,
        )
        tools = {t.get("name") for t in client.mcp_list_tools()}
        cre_tools_ready = {
            name: (name in tools)
            for name in ("search_buildings", "research_building_owners", "lookup_property", "resolve_llc_owner")
        }
        return {
            "status": "demo_keyless_mcp_preview",
            "mode": "demo",
            "state": target_state,
            "matching_cre_operators_count": int(preview.get("matching_count") or 0),
            "sample": preview.get("sample") or [],
            "mcp_cre_tools": cre_tools_ready,
            "rates_usd": {
                "search_buildings": 0.01,
                "lookup_property_hit": 0.03,
                "lookup_property_miss": 0.0,
                "research_building_owners_quote": 0.0,
                "research_building_owners_confirmed": 0.05,
                "resolve_llc_owner_hit": 0.09,
                "resolve_llc_owner_miss": 0.0,
            },
            "spent_usd": 0.0,
            "setup_url": "https://app.dealport.com/connect?tab=keys",
        }

    parcel_queries: list[dict[str, Any]] = []
    for addr in addresses or []:
        parcel_queries.append({"address": addr, "city": city, "state": state, "zip": zip_code})

    if parcels_csv_path:
        with Path(parcels_csv_path).open("r", encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                if row.get("address") or row.get("bbl"):
                    parcel_queries.append(
                        {
                            "address": (row.get("address") or "").strip() or None,
                            "city": (row.get("city") or "").strip() or None,
                            "state": (row.get("state") or "").strip() or None,
                            "zip": (row.get("zip") or "").strip() or None,
                            "apn": (row.get("apn") or "").strip() or None,
                            "bbl": (row.get("bbl") or "").strip() or None,
                        }
                    )

    if not borough and not parcel_queries:
        raise ValueError("Provide --demo, --borough <MN|BK|QN|BX|SI>, and/or --address / --parcels-csv.")

    blocklist = BlocklistIndex(client.list_blocklist())
    owner_budget = BudgetTracker(confirm_max_usd)
    discovery_usd = 0.0
    rows: list[dict[str, Any]] = []
    eligible_bbls: list[str] = []

    if borough:
        b_code = borough.strip().upper()
        b_res = client.search_buildings(
            borough=b_code,
            min_units=min_units,
            loan_due_by=loan_due_by,
            loan_holder=loan_holder,
            limit=10,
        )
        buildings = b_res.get("data") or []
        b_cost = float(b_res["cost_usd"]) if isinstance(b_res.get("cost_usd"), (int, float)) else round_usd(len(buildings) * 0.01)
        discovery_usd = round_usd(discovery_usd + b_cost)

        for b in buildings:
            owner_rec = b.get("owner_of_record") or ""
            blocked = blocklist.match(name=owner_rec)
            if not blocked:
                eligible_bbls.append(str(b["bbl"]))
            loan = b.get("loan") or {}
            rows.append(
                {
                    "source_kind": "nyc_building",
                    "identifier": str(b["bbl"]),
                    "address": b.get("address") or "",
                    "city": b.get("borough") or b_code,
                    "state": "NY",
                    "units_or_sqft": f"{b['residential_units']} units" if b.get("residential_units") is not None else "",
                    "loan_holder": loan.get("holder_type") or "",
                    "loan_due_year": loan.get("estimated_due_year") or "",
                    "deed_owner_of_record": owner_rec,
                    "owner_is_entity": is_entity_owner(owner_rec),
                    "blocklist_excluded": bool(blocked),
                    "principal_name": "",
                    "principal_role": "",
                    "principal_phone": "",
                    "principal_email": "",
                    "resolution_status": f"excluded_{blocked['reason']}" if blocked else "quoted_pending_confirmation",
                    "citation_url": f"https://app.dealport.com/records/{b['bbl']}",
                    "record_url": f"https://app.dealport.com/records/{b['bbl']}",
                    "step_cost_usd": 0.01,
                }
            )

    for pq in parcel_queries:
        p_res = client.lookup_property(**pq)
        p_cost = float(p_res["cost_usd"]) if isinstance(p_res.get("cost_usd"), (int, float)) else (0.03 if p_res.get("found") else 0.0)
        discovery_usd = round_usd(discovery_usd + p_cost)

        if not p_res.get("found"):
            rows.append(
                {
                    "source_kind": "us_parcel",
                    "identifier": pq.get("apn") or pq.get("address") or "unmatched",
                    "address": pq.get("address") or "",
                    "city": pq.get("city") or "",
                    "state": pq.get("state") or "",
                    "units_or_sqft": "",
                    "loan_holder": "",
                    "loan_due_year": "",
                    "deed_owner_of_record": "",
                    "owner_is_entity": False,
                    "blocklist_excluded": False,
                    "principal_name": "",
                    "principal_role": "",
                    "principal_phone": "",
                    "principal_email": "",
                    "resolution_status": "parcel_miss_0_usd",
                    "citation_url": "",
                    "record_url": p_res.get("board_url") or "",
                    "step_cost_usd": 0.0,
                }
            )
            continue

        owner_name = p_res.get("owner_name") or ""
        entity_flag = bool(p_res.get("owner_is_entity", is_entity_owner(owner_name)))
        blocked = blocklist.match(name=owner_name)
        sources = p_res.get("sources") or []
        first_cite = sources[0].get("url") if sources and isinstance(sources[0], dict) else ""
        sqft = (p_res.get("parcel_data") or {}).get("building_sqft")
        rows.append(
            {
                "source_kind": "us_parcel",
                "identifier": p_res.get("parcel_key") or p_res.get("apn") or p_res.get("address") or "",
                "address": p_res.get("address") or pq.get("address") or "",
                "city": p_res.get("city") or pq.get("city") or "",
                "state": p_res.get("state") or pq.get("state") or "",
                "units_or_sqft": f"{sqft} sqft" if sqft else "",
                "loan_holder": "",
                "loan_due_year": "",
                "deed_owner_of_record": owner_name,
                "mailing_address": p_res.get("mailing_address"),
                "care_of": p_res.get("care_of"),
                "owner_is_entity": entity_flag,
                "blocklist_excluded": bool(blocked),
                "principal_name": "" if entity_flag else owner_name,
                "principal_role": "" if entity_flag else "Deed Individual Owner",
                "principal_phone": "",
                "principal_email": "",
                "resolution_status": (
                    f"excluded_{blocked['reason']}"
                    if blocked
                    else ("awaiting_confirm_max_usd" if confirm_max_usd is None else "ready_for_unmask")
                ),
                "citation_url": first_cite or "",
                "record_url": p_res.get("record_url") or "",
                "step_cost_usd": p_cost,
            }
        )

    quote_summary: dict[str, Any] | None = None
    budget_halted = False
    if eligible_bbls:
        q_res = client.research_building_owners(eligible_bbls, project_name=project_name)
        q_data = q_res.get("data") or q_res
        quote_summary = {
            "quoted_only": True,
            "project_id": q_data.get("project_id"),
            "project_url": q_data.get("project_url"),
            "lots_matched": int(q_data.get("lots_matched", len(eligible_bbls))),
            "owners_to_research": int(q_data.get("owners_to_research", len(eligible_bbls))),
            "each_usd": float(q_data.get("each_usd", 0.05)),
            "total_usd": float(q_data.get("total_usd", round_usd(len(eligible_bbls) * 0.05))),
        }
        if confirm_max_usd is not None:
            owner_budget.assert_can_afford(quote_summary["total_usd"], "researchBuildingOwners")
            conf_res = client.research_building_owners(
                eligible_bbls,
                project_name=project_name,
                confirm_max_usd=owner_budget.remaining_usd,
            )
            conf_data = conf_res.get("data") or conf_res
            batch_cost = float(conf_res.get("cost_usd") or conf_data.get("cost_usd") or quote_summary["total_usd"])
            owner_budget.record("research_building_owners", batch_cost, {"bbls": eligible_bbls})
            quote_summary["quoted_only"] = bool(conf_data.get("quoted_only", False))
            for r in rows:
                if r["source_kind"] == "nyc_building" and not r["blocklist_excluded"]:
                    r["resolution_status"] = "building_owners_researched"
                    r["step_cost_usd"] = round_usd(float(r["step_cost_usd"]) + quote_summary["each_usd"])

    if confirm_max_usd is not None:
        for r in rows:
            if r["blocklist_excluded"] or not r["owner_is_entity"] or not r["deed_owner_of_record"]:
                continue
            if r["principal_phone"] or r["principal_email"]:
                continue
            if not owner_budget.can_afford(0.09):
                budget_halted = True
                r["resolution_status"] = "halted_confirm_max_usd_cap"
                continue
            unmask = client.resolve_llc_owner(
                llc_name=r["deed_owner_of_record"],
                state=r["state"] or "NY",
                city=r["city"],
                mailing_address=r.get("mailing_address"),
                care_of=r.get("care_of"),
                property_address=r["address"],
            )
            u_cost = float(unmask.get("cost_usd") or 0.0)
            owner_budget.record("resolve_llc_owner", u_cost, {"llc_name": r["deed_owner_of_record"]})
            r["step_cost_usd"] = round_usd(float(r["step_cost_usd"]) + u_cost)
            person = unmask.get("person") or {}
            if person.get("name"):
                r["principal_name"] = person["name"]
                r["principal_role"] = person.get("role") or "Managing Member"
                r["principal_phone"] = unmask.get("phone") or ""
                r["principal_email"] = unmask.get("email") or ""
                r["resolution_status"] = (
                    "llc_unmasked_verified_hit" if (r["principal_phone"] or r["principal_email"]) else "llc_identity_only_0_usd"
                )
                u_sources = unmask.get("sources") or []
                if u_sources and isinstance(u_sources[0], dict) and u_sources[0].get("url"):
                    r["citation_url"] = u_sources[0]["url"]
            else:
                r["resolution_status"] = "llc_miss_0_usd"

    markdown = render_radar_markdown(
        project_name=project_name,
        quote_summary=quote_summary,
        rows=rows,
        discovery_usd=discovery_usd,
        owner_usd=owner_budget.spent_usd,
        confirm_max_usd=confirm_max_usd,
    )

    csv_buf = io.StringIO()
    writer = csv.DictWriter(csv_buf, fieldnames=CSV_HEADERS)
    writer.writeheader()
    clean_rows = [{col: r.get(col, "") for col in CSV_HEADERS} for r in rows]
    writer.writerows(clean_rows)
    csv_text = csv_buf.getvalue()

    if out_md_path:
        Path(out_md_path).write_text(markdown, encoding="utf-8")
    if out_csv_path:
        Path(out_csv_path).write_text(csv_text, encoding="utf-8")

    total_spent = round_usd(discovery_usd + owner_budget.spent_usd)
    webhook = slack_webhook_url or os.environ.get("SLACK_WEBHOOK_URL")
    slack_delivery = (
        post_radar_to_slack(webhook, project_name=project_name, rows=rows, total_spent_usd=total_spent)
        if webhook
        else None
    )

    return {
        "status": "quoted_only" if confirm_max_usd is None else "completed",
        "project_name": project_name,
        "quote": quote_summary,
        "properties_count": len(rows),
        "property_discovery_usd": discovery_usd,
        "owner_resolution_usd": owner_budget.spent_usd,
        "total_spent_usd": total_spent,
        "confirm_max_usd": confirm_max_usd,
        "budget_halted": budget_halted,
        "slack_delivery": slack_delivery,
        "rows": clean_rows,
        "markdown": markdown,
        "ledger": owner_budget.events,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Dealport V4 Python CRE Loan-Maturity & 50-State Parcel Owner Radar")
    parser.add_argument("--demo", action="store_true", help="Run $0.00 keyless MCP CRE preview with zero API key")
    parser.add_argument("--borough", help="NYC borough code: MN, BK, QN, BX, SI")
    parser.add_argument("--min-units", type=int, help="Minimum residential units")
    parser.add_argument("--loan-due-by", type=int, help="Loan maturity year upper bound")
    parser.add_argument("--loan-holder", help="agency, cmbs, or bank")
    parser.add_argument("--address", action="append", help="50-state US street address ($0.03 hit / $0.00 miss)")
    parser.add_argument("--city", help="Optional parcel city")
    parser.add_argument("--state", help="Two-letter US state")
    parser.add_argument("--zip", dest="zip_code", help="Optional 5-digit ZIP")
    parser.add_argument("--parcels-csv", help="CSV of 50-state parcel addresses")
    parser.add_argument("--project", default="CRE Loan Maturity & Parcel Radar", help="Target Dealport Project")
    parser.add_argument("--confirm-max-usd", type=float, help="Explicit USD cap before $0.05/owner or $0.09 LLC unmasking")
    parser.add_argument("--out-md", help="Write cited Markdown digest")
    parser.add_argument("--out-csv", help="Write cited CSV digest")
    parser.add_argument("--slack-webhook", help="Optional Slack incoming webhook URL")
    parser.add_argument("--api-key", help="Optional Dealport API key override")
    parser.add_argument("--base-url", help="Optional Dealport API base URL override")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output")
    args = parser.parse_args(argv)

    try:
        result = run_cre_maturity_radar(
            demo=args.demo,
            borough=args.borough,
            min_units=args.min_units,
            loan_due_by=args.loan_due_by,
            loan_holder=args.loan_holder,
            addresses=args.address,
            city=args.city,
            state=args.state,
            zip_code=args.zip_code,
            parcels_csv_path=args.parcels_csv,
            project_name=args.project,
            confirm_max_usd=args.confirm_max_usd,
            out_md_path=args.out_md,
            out_csv_path=args.out_csv,
            slack_webhook_url=args.slack_webhook,
            api_key=args.api_key,
            base_url=args.base_url,
        )
        if args.json:
            print(json.dumps(result, indent=2))
        elif result["status"] == "demo_keyless_mcp_preview":
            print(
                f"Dealport CRE Keyless MCP Demo ($0.00): {result['matching_cre_operators_count']} independent CRE operators in {result['state']}.\n"
                f"Verified MCP CRE tools: {', '.join(k for k, v in result['mcp_cre_tools'].items() if v)}"
            )
        else:
            print(result["markdown"])
        return 0
    except DealportHttpError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 2 if err.is_insufficient_balance else 1
    except Exception as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
