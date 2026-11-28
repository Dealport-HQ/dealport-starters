"""
Dealport V4 Python Starter 5: LLC, 50-State Parcel & LMM Filings Unmasker.

Zero-dependency Python 3.10+ stdlib pipeline demonstrating Dealport V4 v0.1.7 (47 MCP tools):
1. Step 1 - Free Keyless LMM Signal Discovery ($0.00):
   Calls `preview_market_records` (across `contract`, `manifest`, `permit`, `filing`, `tax_document`)
   + `preview_companies` over Streamable HTTP MCP (`https://app.dealport.com/api/mcp`) with ZERO API key
   in `--preview` / `--demo` mode (or `/api/v1/records?preview=1` when `DP_API_KEY` is present).
2. Step 2 - Cited Market Record & 50-State Parcel Lookup (`DP_API_KEY` + `--max-spend-usd`):
   Loads workspace `list_blocklist` ($0.00), calls `search_market_records` ($0.01/record) + `lookup_property`
   ($0.03 per 50-state parcel hit, $0.00 on miss) to pull APN, valuation, last sale, and deeded LLC.
3. Step 3 - LLC-to-Human Principal Unmasking, Warm Path Check & Project Sync (`DP_API_KEY` + `--max-spend-usd`):
   Calls `resolve_llc_owner` ($0.09 on verified contact hit, $0.00 on miss), optional `find_owner` ($0.09 hit),
   and `find_connection` ($0.02 on warm social/alumni/employer path hit, $0.00 miss), then persists qualified
   records into a Dealport `Project` (`create_project` + `add_to_project` + `annotate_companies` at $0.00).
"""

from __future__ import annotations

import argparse
import csv
import json
import re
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
    sanitize_ascii_dashes,
    sanitize_dealport_payload,
)

DEFAULT_SAMPLE_PARCELS_CSV = (
    REPO_ROOT / "starters" / "05-llc-parcel-and-filings-unmasker" / "examples" / "sample-filings-parcels.csv"
)
LMM_SIGNAL_FAMILIES = ("contract", "manifest", "permit", "filing", "tax_document")

ENTITY_RE = re.compile(
    r"\b(llc|l\.l\.c\.|inc|corp|corporation|lp|l\.p\.|llp|pllc|holdings|holding|realty|properties|partners|associates|trust|group|ventures|enterprises|logistics|services|management|company)\b",
    re.IGNORECASE,
)


def is_entity_name(name: str | None) -> bool:
    return bool(name and ENTITY_RE.search(name))


def _derive_candidate_score(
    *,
    has_market_signal: bool,
    parcel_found: bool,
    verified_contact: bool,
    warm_path_found: bool,
    amount_usd: float | int | None,
) -> int:
    score = 55
    if has_market_signal:
        score += 15
    if parcel_found:
        score += 10
    if verified_contact:
        score += 12
    if warm_path_found:
        score += 5
    if amount_usd is not None and float(amount_usd) >= 250_000:
        score += 3
    return min(100, score)


def _derive_verdict(score: int) -> str:
    if score >= 85:
        return "priority"
    if score >= 70:
        return "qualified"
    if score >= 55:
        return "watch"
    return "pass"


def render_unmasker_brief_markdown(report: dict[str, Any]) -> str:
    is_preview = report["status"] == "preview_only"
    if is_preview:
        mode_label = (
            "Keyless `$0.00` Live MCP Signal Preview (`https://app.dealport.com/api/mcp`)"
            if report.get("keyless")
            else "Authenticated `$0.00` Signal Preview"
        )
    else:
        mode_label = (
            f"Authenticated Full Unmasking Run (Spent `{format_usd(report['spent_usd'])}` "
            f"of `{format_usd(report['max_spend_usd'])}` cap)"
        )

    sig = report.get("signal_discovery") or {}
    by_type = sig.get("by_record_type") or {}
    family_breakdown = " | ".join(f"{fam}: {int(by_type.get(fam, 0))}" for fam in LMM_SIGNAL_FAMILIES)
    cap_suffix = (
        f" / {format_usd(report['max_spend_usd'])} ceiling"
        if report.get("max_spend_usd") is not None
        else " ($0.00 preview)"
    )
    filters = report.get("filters") or {}
    city_part = f" ({filters['city']})" if filters.get("city") else ""

    lines = [
        f"# Dealport Origination Brief: {report['project_name']}",
        "",
        f"- **Pipeline Status:** `{report['status']}` ({mode_label})",
        f"- **Target Geography:** {filters.get('state') or 'US'}{city_part}",
        f"- **Step 1 - LMM Market Records Sized (`$0.00`):** {sig.get('market_records_matching', 0)} primary records ({family_breakdown})",
        f"- **Step 1 - Active Private Companies Sized (`$0.00`):** {sig.get('companies_matching', 0)} US private companies",
        f"- **Total Spend:** {format_usd(report['spent_usd'])}{cap_suffix}",
    ]

    proj = report.get("project") or {}
    if proj.get("project_url"):
        lines.append(f"- **Dealport Project:** {proj['project_url']}")

    if is_preview:
        lines.extend(
            [
                "",
                "## Sample LMM Public-Filing Signals (`$0.00` Preview)",
                "",
                "| Record ID | Type / Subtype | Entity | State | Filed On | Amount Band | Title |",
                "| --- | --- | --- | --- | --- | --- | --- |",
            ]
        )
        for s in sig.get("sample_market_records") or []:
            lines.append(
                f"| `{s.get('id') or 'n/a'}` | `{s.get('record_type') or 'filing'}` / `{s.get('subtype') or 'n/a'}` | "
                f"{sanitize_ascii_dashes(str(s.get('entity_name') or 'n/a'))} | {s.get('state') or ''} | "
                f"{s.get('filed_on') or 'n/a'} | {s.get('amount_band_usd') or 'n/a'} | "
                f"{sanitize_ascii_dashes(str(s.get('title') or ''))} |"
            )

        est = report.get("estimated_paid_ceiling_usd") or {}
        lines.extend(
            [
                "",
                "## Worst-Case Plain-USD Ceiling for Paid Steps 2 & 3",
                "",
                f"- `search_market_records` ($0.01/record): up to **{format_usd(est.get('market_records_usd', 0.05))}**",
                f"- `lookup_property` ($0.03/parcel hit, $0.00 miss): up to **{format_usd(est.get('parcel_lookups_usd', 0.15))}**",
                f"- `resolve_llc_owner` ($0.09/verified hit, $0.00 miss): up to **{format_usd(est.get('llc_unmask_usd', 0.45))}**",
                f"- `find_connection` ($0.02/warm path hit, $0.00 miss): up to **{format_usd(est.get('warm_connections_usd', 0.10))}**",
                f"- **Combined Worst-Case Ceiling:** **{format_usd(est.get('total_ceiling_usd', 0.75))}** (pass `--max-spend-usd 0.75` with `DP_API_KEY`)",
            ]
        )
        return "\n".join(lines) + "\n"

    lines.extend(
        [
            f"- **Blocklist Shield Exclusions (`$0.00`):** {report.get('blocklist_excluded_count', 0)}",
            f"- **Candidates Evaluated:** {len(report.get('candidates') or [])} "
            f"(Parcels resolved: {report.get('parcels_resolved_count', 0)}, "
            f"Principals unmasked: {report.get('principals_unmasked_count', 0)}, "
            f"Warm paths: {report.get('warm_connections_count', 0)})",
            "",
            "## Unmasked Parcels, LMM Filings & Verified Human Principals",
            "",
            "| Score | Signal / Parcel | Deeded LLC or Entity | Parcel Specs & Valuation | Human Principal | Direct Contact | Warm Connection Path | Primary Citations |",
            "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )

    for c in report.get("candidates") or []:
        signal_col = (
            f"`{c['record_type']}` ({c.get('address') or c.get('city') or c.get('state') or 'US'})"
            if c.get("record_type")
            else f"`parcel` ({c.get('address') or 'n/a'})"
        )
        deed_entity = sanitize_ascii_dashes(str(c.get("deed_owner_llc") or c.get("entity_name") or "n/a"))
        parcel = c.get("parcel") or {}
        if parcel.get("found"):
            parts = []
            if parcel.get("apn"):
                parts.append(f"APN {parcel['apn']}")
            if parcel.get("building_sqft"):
                parts.append(f"{parcel['building_sqft']} sqft")
            if parcel.get("assessed_value_usd"):
                parts.append(f"Assessed ${int(float(parcel['assessed_value_usd'])):,}")
            if parcel.get("last_sale_price_usd"):
                parts.append(f"Last Sale ${int(float(parcel['last_sale_price_usd'])):,}")
            parcel_specs = ", ".join(parts) or "Parcel matched"
        else:
            parcel_specs = str(c.get("parcel_status") or "No parcel queried")

        princ = c.get("principal") or {}
        if princ.get("name"):
            role_part = f" ({princ['role']})" if princ.get("role") else ""
            principal_col = sanitize_ascii_dashes(f"{princ['name']}{role_part}")
        else:
            principal_col = str(c.get("resolution_status") or "n/a")

        contact_col = " / ".join(x for x in (princ.get("phone"), princ.get("email")) if x) or "n/a"
        warm = c.get("warm_connection") or {}
        warm_col = (
            f"{warm.get('strength') or 'warm'}: {sanitize_ascii_dashes(str(warm.get('intro_opener') or 'Shared connection'))}"
            if warm.get("found")
            else "none ($0.00)"
        )
        cite_col = " ".join((c.get("citations") or [])[:2]) or "n/a"

        lines.append(
            f"| **{c['score']}/100** (`{c['verdict']}`) | {signal_col} | {deed_entity} | {parcel_specs} | "
            f"{principal_col} | {contact_col} | {warm_col} | {cite_col} |"
        )

    return "\n".join(lines) + "\n"


def run_llc_parcel_unmasker(
    *,
    preview: bool = False,
    demo: bool = False,
    state: str = "OH",
    city: str | None = None,
    zip_code: str | None = None,
    record_type: str | None = None,
    subtype: str | None = None,
    q: str | None = None,
    naics: list[str] | None = None,
    min_amount_usd: float | None = None,
    max_amount_usd: float | None = None,
    filed_after: str | None = None,
    has_principal: bool = False,
    limit: int = 5,
    addresses: list[str] | None = None,
    parcels_csv_path: str | Path | None = None,
    include_permits: bool = False,
    find_owners: bool = False,
    check_connections: bool = True,
    my_x_handle: str | None = None,
    my_linkedin_url: str | None = None,
    project_name: str = "LMM Filings & Parcel Unmasker",
    max_spend_usd: float | None = None,
    max_usd: float | None = None,
    out_md_path: str | Path | None = None,
    out_json_path: str | Path | None = None,
    api_key: str | None = None,
    base_url: str | None = None,
    config_dir: str | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    preview_only = bool(preview or demo)
    target_state = (state or "OH").strip().upper()
    clean_project = sanitize_ascii_dashes(project_name or "LMM Filings & Parcel Unmasker")
    cap = max_spend_usd if max_spend_usd is not None else max_usd

    if not preview_only and (cap is None or float(cap) < 0):
        raise ValueError(
            "Explicit --max-spend-usd <cap> is required before running paid market-record, 50-state parcel, "
            "LLC unmasking, or warm-path steps. Pass --preview for $0.00 keyless signal sizing."
        )

    client = DealportMiniClient(api_key=api_key, base_url=base_url, config_dir=config_dir, env=env)
    has_api_key = bool(client.api_key)
    bounded_limit = max(1, min(50, int(limit)))

    explicit_parcels: list[dict[str, Any]] = []
    for addr in addresses or []:
        explicit_parcels.append({"address": addr, "city": city, "state": target_state, "zip": zip_code})

    if parcels_csv_path:
        with Path(parcels_csv_path).open("r", encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                if row.get("address") or row.get("apn") or row.get("bbl"):
                    explicit_parcels.append(
                        {
                            "address": (row.get("address") or "").strip() or None,
                            "city": (row.get("city") or "").strip() or city,
                            "state": (row.get("state") or "").strip() or target_state,
                            "zip": (row.get("zip") or "").strip() or zip_code,
                            "apn": (row.get("apn") or "").strip() or None,
                            "bbl": (row.get("bbl") or "").strip() or None,
                            "llc_name": (row.get("llc_name") or "").strip() or None,
                            "record_note": (row.get("record_note") or "").strip() or None,
                        }
                    )

    # =========================================================================
    # STEP 1: Free Keyless LMM Signal Discovery ($0.00)
    # =========================================================================
    market_filters: dict[str, Any] = {"state": target_state}
    if city:
        market_filters["city"] = city
    if zip_code:
        market_filters["zip"] = zip_code
    if record_type:
        market_filters["record_type"] = record_type.strip().lower()
    if subtype:
        market_filters["subtype"] = subtype.strip().lower()
    if q:
        market_filters["q"] = q.strip()
    if naics:
        market_filters["naics"] = naics[0]
    if min_amount_usd is not None:
        market_filters["min_amount_usd"] = float(min_amount_usd)
    if max_amount_usd is not None:
        market_filters["max_amount_usd"] = float(max_amount_usd)
    if filed_after:
        market_filters["filed_after"] = filed_after
    if has_principal:
        market_filters["has_principal"] = True

    company_filters: dict[str, Any] = {"state": target_state, "independent": True}
    if city:
        company_filters["cities"] = [city]
    if naics:
        company_filters["naics"] = naics

    if has_api_key:
        market_preview = client.preview_market_records(**market_filters)
        company_preview = sanitize_dealport_payload(client.preview_companies(**company_filters))
        mcp_tools_count = 0
    else:
        market_preview = client.keyless_preview_market_records(**market_filters)
        company_preview = client.keyless_preview_companies(**company_filters)
        mcp_tools_count = len(client.mcp_list_tools()) if preview_only else 0

    market_matching = int(market_preview.get("total_matching") or market_preview.get("matching_count") or 0)
    companies_matching = int(company_preview.get("matching_count") or 0)
    est_targets = max(bounded_limit, len(explicit_parcels) or bounded_limit)

    est_ceiling = {
        "market_records_usd": round_usd(bounded_limit * 0.01),
        "parcel_lookups_usd": round_usd(est_targets * 0.03),
        "llc_unmask_usd": round_usd(est_targets * 0.09),
        "warm_connections_usd": round_usd(est_targets * 0.02) if check_connections else 0.0,
        "owner_fallback_usd": round_usd(est_targets * 0.09) if find_owners else 0.0,
    }
    est_ceiling["total_ceiling_usd"] = round_usd(sum(est_ceiling.values()))

    signal_discovery: dict[str, Any] = {
        "market_records_matching": market_matching,
        "by_record_type": market_preview.get("by_record_type") or {},
        "sample_market_records": market_preview.get("sample") or [],
        "companies_matching": companies_matching,
        "sample_companies": company_preview.get("sample") or [],
    }
    if mcp_tools_count:
        signal_discovery["mcp_tool_count"] = mcp_tools_count

    if preview_only:
        preview_report: dict[str, Any] = {
            "status": "preview_only",
            "keyless": not has_api_key,
            "project_name": clean_project,
            "filters": {"state": target_state, "city": city, "record_type": record_type, "q": q},
            "signal_discovery": signal_discovery,
            "estimated_paid_ceiling_usd": est_ceiling,
            "spent_usd": 0.0,
            "max_spend_usd": cap,
            "candidates": [],
            "ledger": [],
        }
        preview_report["markdown"] = render_unmasker_brief_markdown(preview_report)
        if out_md_path:
            Path(out_md_path).write_text(preview_report["markdown"], encoding="utf-8")
        if out_json_path:
            Path(out_json_path).write_text(json.dumps(preview_report, indent=2), encoding="utf-8")
        return preview_report

    # =========================================================================
    # STEP 2: Cited Market Record & 50-State Parcel Lookup (`DP_API_KEY` mode)
    # =========================================================================
    budget = BudgetTracker(cap)
    budget_halted = False
    blocklist = BlocklistIndex(client.list_blocklist())
    blocklist_excluded: list[dict[str, Any]] = []
    candidates: list[dict[str, Any]] = []

    expected_search_usd = round_usd(bounded_limit * 0.01)
    if market_matching > 0:
        if budget.can_afford(expected_search_usd):
            search_res = client.search_market_records(**market_filters, limit=bounded_limit)
            records = search_res.get("data") or search_res.get("records") or []
            s_cost = (
                float(search_res["cost_usd"])
                if isinstance(search_res.get("cost_usd"), (int, float))
                else round_usd(len(records) * 0.01)
            )
            budget.record("search_market_records", s_cost, {"count": len(records), "state": target_state})

            for rec in records:
                entity_name = str(rec.get("entity_name") or rec.get("name") or "")
                comp_id = rec.get("company_id") or rec.get("linked_company_id")
                dom = normalize_domain(rec.get("domain"))
                blocked = blocklist.match(company_id=comp_id, domain=dom, name=entity_name)
                if blocked:
                    blocklist_excluded.append(
                        {"entity_name": entity_name, "company_id": comp_id, "reason": blocked["reason"], "source": "market_record"}
                    )
                    continue

                citations = [u for u in (rec.get("source_url"), rec.get("document_url"), rec.get("record_url")) if u]
                princ_name = rec.get("principal_name")
                candidates.append(
                    {
                        "candidate_id": rec.get("id") or comp_id or entity_name,
                        "source_kind": "market_record",
                        "market_record_id": rec.get("id"),
                        "record_type": rec.get("record_type") or record_type or "filing",
                        "subtype": rec.get("subtype"),
                        "title": sanitize_ascii_dashes(str(rec.get("title") or rec.get("summary") or "Market filing")),
                        "filed_on": rec.get("filed_on"),
                        "amount_usd": rec.get("amount_usd"),
                        "counterparty_name": rec.get("counterparty_name"),
                        "company_id": comp_id,
                        "entity_name": sanitize_ascii_dashes(entity_name),
                        "domain": dom or None,
                        "address": rec.get("street") or rec.get("address") or "",
                        "city": rec.get("city") or city or "",
                        "state": rec.get("state") or target_state,
                        "zip": rec.get("zip") or zip_code or "",
                        "deed_owner_llc": entity_name if is_entity_name(entity_name) else None,
                        "parcel": None,
                        "parcel_status": "pending",
                        "principal": (
                            {
                                "name": sanitize_ascii_dashes(str(princ_name)),
                                "role": sanitize_ascii_dashes(str(rec.get("principal_role") or "Filing Officer")),
                                "phone": None,
                                "email": None,
                            }
                            if princ_name
                            else None
                        ),
                        "warm_connection": None,
                        "resolution_status": "market_record_cited",
                        "basis": "filed",
                        "citations": citations,
                        "step_cost_usd": round_usd(s_cost / len(records)) if records else 0.0,
                    }
                )
        else:
            budget_halted = True

    for pq in explicit_parcels:
        blocked = blocklist.match(name=pq.get("llc_name")) if pq.get("llc_name") else None
        if blocked:
            blocklist_excluded.append(
                {"entity_name": pq.get("llc_name"), "company_id": None, "reason": blocked["reason"], "source": "explicit_parcel"}
            )
            continue
        candidates.append(
            {
                "candidate_id": pq.get("apn") or pq.get("bbl") or pq.get("address") or f"parcel_{len(candidates) + 1}",
                "source_kind": "explicit_parcel",
                "market_record_id": None,
                "record_type": None,
                "subtype": None,
                "title": sanitize_ascii_dashes(str(pq.get("record_note") or f"50-state parcel lookup: {pq.get('address')}")),
                "filed_on": None,
                "amount_usd": None,
                "counterparty_name": None,
                "company_id": None,
                "entity_name": sanitize_ascii_dashes(str(pq.get("llc_name") or "")),
                "domain": None,
                "address": pq.get("address") or "",
                "city": pq.get("city") or city or "",
                "state": pq.get("state") or target_state,
                "zip": pq.get("zip") or zip_code or "",
                "apn": pq.get("apn"),
                "bbl": pq.get("bbl"),
                "deed_owner_llc": pq.get("llc_name"),
                "parcel": None,
                "parcel_status": "pending",
                "principal": None,
                "warm_connection": None,
                "resolution_status": "parcel_pending",
                "basis": "filed",
                "citations": [],
                "step_cost_usd": 0.0,
            }
        )

    parcels_resolved = 0
    for cand in candidates:
        if not cand.get("address") and not cand.get("apn") and not cand.get("bbl"):
            cand["parcel_status"] = "no_street_address"
            continue
        if not budget.can_afford(0.03):
            budget_halted = True
            cand["parcel_status"] = "halted_max_spend_usd"
            continue

        p_res = sanitize_dealport_payload(
            client.lookup_property(
                address=cand.get("address") or None,
                city=cand.get("city") or None,
                state=cand.get("state") or None,
                zip=cand.get("zip") or None,
                apn=cand.get("apn") or None,
                bbl=cand.get("bbl") or None,
                include_permits=include_permits or None,
            )
        )
        p_cost = float(p_res["cost_usd"]) if isinstance(p_res.get("cost_usd"), (int, float)) else (0.03 if p_res.get("found") else 0.0)
        budget.record("lookup_property", p_cost, {"address": cand.get("address") or cand.get("apn")})
        cand["step_cost_usd"] = round_usd(float(cand["step_cost_usd"]) + p_cost)

        if not p_res.get("found"):
            cand["parcel"] = {"found": False}
            cand["parcel_status"] = "parcel_miss_0_usd"
            if cand["source_kind"] == "explicit_parcel" and not cand.get("deed_owner_llc"):
                cand["resolution_status"] = "parcel_miss_0_usd"
            continue

        parcels_resolved += 1
        owner_name = sanitize_ascii_dashes(str(p_res.get("owner_name") or ""))
        if owner_name:
            blocked_deed = blocklist.match(name=owner_name)
            if blocked_deed:
                cand["blocklisted_after_parcel"] = blocked_deed["reason"]
                cand["parcel_status"] = f"excluded_{blocked_deed['reason']}"
                cand["resolution_status"] = f"excluded_{blocked_deed['reason']}"
                blocklist_excluded.append(
                    {"entity_name": owner_name, "company_id": cand.get("company_id"), "reason": blocked_deed["reason"], "source": "parcel_deed_owner"}
                )
                continue

        pd = p_res.get("parcel_data") or {}
        cand["parcel"] = {
            "found": True,
            "parcel_key": p_res.get("parcel_key"),
            "apn": p_res.get("apn") or cand.get("apn"),
            "county": p_res.get("county"),
            "building_sqft": pd.get("building_sqft") or p_res.get("building_sqft"),
            "year_built": pd.get("year_built") or p_res.get("year_built"),
            "assessed_value_usd": pd.get("assessed_value_usd") or pd.get("assessed_total") or p_res.get("assessed_value_usd"),
            "last_sale_price_usd": pd.get("last_sale_price_usd") or pd.get("sale_price") or p_res.get("last_sale_price_usd"),
            "last_sale_date": pd.get("last_sale_date") or p_res.get("last_sale_date"),
            "mailing_address": p_res.get("mailing_address"),
            "care_of": p_res.get("care_of"),
        }
        cand["parcel_status"] = "parcel_hit"

        if owner_name:
            entity_flag = bool(p_res.get("owner_is_entity", is_entity_name(owner_name)))
            if entity_flag:
                cand["deed_owner_llc"] = owner_name
            elif not (cand.get("principal") or {}).get("name"):
                cand["principal"] = {"name": owner_name, "role": "Deed Individual Owner", "phone": None, "email": None}

        for src in p_res.get("sources") or []:
            if isinstance(src, dict) and src.get("url") and src["url"] not in cand["citations"]:
                cand["citations"].append(src["url"])

    # =========================================================================
    # STEP 3: LLC-to-Human Unmasking, Warm Path Check & Project Persistence
    # =========================================================================
    principals_unmasked = 0
    warm_connections = 0

    for cand in candidates:
        if cand.get("blocklisted_after_parcel"):
            continue

        target_llc = cand.get("deed_owner_llc") or (cand["entity_name"] if is_entity_name(cand.get("entity_name")) else None)
        cur_princ = cand.get("principal") or {}

        if target_llc and not (cur_princ.get("phone") or cur_princ.get("email")):
            if not budget.can_afford(0.09):
                budget_halted = True
                cand["resolution_status"] = "halted_max_spend_usd"
            else:
                u_res = sanitize_dealport_payload(
                    client.resolve_llc_owner(
                        llc_name=target_llc,
                        state=cand.get("state") or target_state,
                        city=cand.get("city") or None,
                        mailing_address=(cand.get("parcel") or {}).get("mailing_address"),
                        care_of=(cand.get("parcel") or {}).get("care_of"),
                        property_address=cand.get("address") or None,
                        company_id=cand.get("company_id") or None,
                    )
                )
                u_cost = float(u_res.get("cost_usd") or 0.0)
                budget.record("resolve_llc_owner", u_cost, {"llc_name": target_llc})
                cand["step_cost_usd"] = round_usd(float(cand["step_cost_usd"]) + u_cost)

                linked_cid = (u_res.get("entity") or {}).get("linked_company_id")
                if linked_cid and not cand.get("company_id"):
                    cand["company_id"] = linked_cid

                person = u_res.get("person") or {}
                if person.get("name"):
                    cand["principal"] = {
                        "name": sanitize_ascii_dashes(str(person["name"])),
                        "role": sanitize_ascii_dashes(str(person.get("role") or "Managing Member")),
                        "phone": u_res.get("phone"),
                        "email": u_res.get("email"),
                        "linkedin_url": person.get("linkedin_url"),
                    }
                    if cand["principal"]["phone"] or cand["principal"]["email"]:
                        principals_unmasked += 1
                        cand["resolution_status"] = "llc_unmasked_verified_hit"
                    else:
                        cand["resolution_status"] = "llc_identity_only_0_usd"
                    for src in u_res.get("sources") or []:
                        if isinstance(src, dict) and src.get("url") and src["url"] not in cand["citations"]:
                            cand["citations"].append(src["url"])
                else:
                    cand["resolution_status"] = "llc_miss_0_usd"

        cur_princ = cand.get("principal") or {}
        if find_owners and cand.get("company_id") and not (cur_princ.get("phone") or cur_princ.get("email")):
            if not budget.can_afford(0.09):
                budget_halted = True
            else:
                o_res = sanitize_dealport_payload(client.find_owner(str(cand["company_id"])))
                o_cost = float(o_res.get("cost_usd") or 0.0)
                budget.record("find_owner", o_cost, {"company_id": cand["company_id"]})
                cand["step_cost_usd"] = round_usd(float(cand["step_cost_usd"]) + o_cost)
                o_person = o_res.get("person") or {}
                if o_person.get("name"):
                    cand["principal"] = {
                        "name": sanitize_ascii_dashes(str(o_person["name"])),
                        "role": sanitize_ascii_dashes(str(o_person.get("role") or "Owner")),
                        "phone": o_res.get("phone"),
                        "email": o_res.get("email"),
                    }
                    if cand["principal"]["phone"] or cand["principal"]["email"]:
                        principals_unmasked += 1
                        cand["resolution_status"] = "owner_verified_hit"
                    for src in o_res.get("sources") or []:
                        if isinstance(src, dict) and src.get("url") and src["url"] not in cand["citations"]:
                            cand["citations"].append(src["url"])

        cur_princ = cand.get("principal") or {}
        if check_connections and cur_princ.get("name"):
            if not budget.can_afford(0.02):
                budget_halted = True
            else:
                conn_res = client.find_connection(
                    person_name=str(cur_princ["name"]),
                    company_name=cand.get("entity_name") or cand.get("deed_owner_llc"),
                    company_domain=cand.get("domain"),
                    linkedin_url=cur_princ.get("linkedin_url"),
                    city=cand.get("city") or None,
                    state=cand.get("state") or None,
                    my_x_handle=my_x_handle,
                    my_linkedin_url=my_linkedin_url,
                )
                conn_data = conn_res.get("data") if isinstance(conn_res.get("data"), dict) else conn_res
                c_cost = float(conn_res.get("cost_usd") or conn_data.get("cost_usd") or 0.0)
                budget.record("find_connection", c_cost, {"person_name": cur_princ["name"]})
                cand["step_cost_usd"] = round_usd(float(cand["step_cost_usd"]) + c_cost)

                found_warm = bool(
                    conn_data.get("found")
                    or conn_data.get("has_connection")
                    or conn_data.get("warm_path")
                    or conn_data.get("paths")
                )
                cand["warm_connection"] = {
                    "found": found_warm,
                    "strength": conn_data.get("strength") or conn_data.get("connection_strength") or ("warm" if found_warm else "none"),
                    "intro_opener": sanitize_ascii_dashes(str(conn_data.get("intro_opener") or conn_data.get("opener") or conn_data.get("summary") or "")),
                    "cost_usd": c_cost,
                }
                if found_warm:
                    warm_connections += 1

        cur_princ = cand.get("principal") or {}
        cand["score"] = _derive_candidate_score(
            has_market_signal=bool(cand.get("market_record_id")),
            parcel_found=bool((cand.get("parcel") or {}).get("found")),
            verified_contact=bool(cur_princ.get("phone") or cur_princ.get("email")),
            warm_path_found=bool((cand.get("warm_connection") or {}).get("found")),
            amount_usd=cand.get("amount_usd"),
        )
        cand["verdict"] = _derive_verdict(cand["score"])

    active_candidates = [c for c in candidates if not c.get("blocklisted_after_parcel")]
    qualified = [c for c in active_candidates if c["score"] >= 70]

    project_info: dict[str, Any] | None = None
    if qualified:
        slug = re.sub(r"[^a-z0-9]+", "-", clean_project.lower()).strip("-")[:48]
        proj_res = client.create_project(
            name=clean_project,
            goal=f"Unmasked LMM public-filing operators and 50-state parcel principals in {target_state}.",
            idempotency_key=f"starter05-py-{target_state.lower()}-{slug}",
        )
        proj_data = proj_res.get("data") if isinstance(proj_res.get("data"), dict) else proj_res
        proj_id = str(proj_data.get("project_id") or proj_data.get("id") or "unsorted")
        proj_url = (
            proj_data.get("link")
            or proj_data.get("project_url")
            or proj_data.get("board_url")
            or f"https://app.dealport.com/projects/{proj_id}"
        )

        company_ids = list(dict.fromkeys(str(c["company_id"]) for c in qualified if c.get("company_id")))
        property_keys = list(
            dict.fromkeys(str((c.get("parcel") or {})["parcel_key"]) for c in qualified if (c.get("parcel") or {}).get("parcel_key"))
        )
        people = [
            {
                "name": c["principal"]["name"],
                **({"role": c["principal"]["role"]} if c["principal"].get("role") else {}),
                **({"company": c.get("entity_name") or c.get("deed_owner_llc")} if (c.get("entity_name") or c.get("deed_owner_llc")) else {}),
                **({"location": ", ".join(x for x in (c.get("city"), c.get("state")) if x)} if (c.get("city") or c.get("state")) else {}),
                **({"email": c["principal"]["email"]} if c["principal"].get("email") else {}),
                **({"phone": c["principal"]["phone"]} if c["principal"].get("phone") else {}),
            }
            for c in qualified
            if (c.get("principal") or {}).get("name")
        ]

        if company_ids or property_keys or people:
            client.add_to_project(
                project_id=proj_id,
                project_name=clean_project,
                company_ids=company_ids or None,
                property_keys=property_keys or None,
                people=people or None,
                watch=False,
            )

        ann_items = []
        for c in qualified:
            if not c.get("company_id"):
                continue
            cite_part = f" Sources: {', '.join(c['citations'][:3])}" if c.get("citations") else ""
            apn_val = (c.get("parcel") or {}).get("apn")
            parcel_part = f" Parcel APN {apn_val} ({c.get('deed_owner_llc') or 'deed verified'})." if apn_val else ""
            princ_obj = c.get("principal") or {}
            owner_part = f" Principal: {princ_obj['name']} ({princ_obj.get('role') or 'Principal'})." if princ_obj.get("name") else ""
            ann_items.append(
                {
                    "company_id": c["company_id"],
                    "score": c["score"],
                    "verdict": c["verdict"],
                    "rationale": sanitize_ascii_dashes(f"{c['title']} [basis: {c['basis']}].{parcel_part}{owner_part}{cite_part}")[:1950],
                    "custom_fields": {
                        "record_type": c.get("record_type") or "parcel",
                        "parcel_apn": apn_val,
                        "principal_unmasked": bool(princ_obj.get("phone") or princ_obj.get("email")),
                        "warm_connection": bool((c.get("warm_connection") or {}).get("found")),
                    },
                }
            )

        if ann_items:
            client.annotate_companies(
                project_name=clean_project,
                project_id=proj_id if proj_id != "unsorted" else None,
                watch=False,
                items=ann_items,
                agent_label="dealport-starter-05-py/v0.1.7",
            )

        project_info = {
            "project_id": proj_id,
            "project_name": clean_project,
            "project_url": proj_url,
            "companies_added": len(company_ids),
            "parcels_added": len(property_keys),
            "people_added": len(people),
            "annotations_saved": len(ann_items),
        }

    report: dict[str, Any] = {
        "status": "completed",
        "keyless": False,
        "project_name": clean_project,
        "project": project_info,
        "filters": {"state": target_state, "city": city, "record_type": record_type, "q": q},
        "signal_discovery": signal_discovery,
        "blocklist_excluded_count": len(blocklist_excluded),
        "blocklist_excluded": blocklist_excluded,
        "parcels_resolved_count": parcels_resolved,
        "principals_unmasked_count": principals_unmasked,
        "warm_connections_count": warm_connections,
        "spent_usd": budget.spent_usd,
        "max_spend_usd": float(cap) if cap is not None else None,
        "budget_halted": budget_halted,
        "candidates": active_candidates,
        "ledger": budget.events,
    }
    report["markdown"] = render_unmasker_brief_markdown(report)

    if out_md_path:
        Path(out_md_path).write_text(report["markdown"], encoding="utf-8")
    if out_json_path:
        Path(out_json_path).write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Dealport V4 Python Starter 5: LLC, 50-State Parcel & LMM Filings Unmasker"
    )
    parser.add_argument("--preview", "--demo", dest="preview", action="store_true", help="Run $0.00 keyless MCP LMM signal preview")
    parser.add_argument("--state", default="OH", help="Two-letter US state code (default: OH)")
    parser.add_argument("--city", help="Optional city filter")
    parser.add_argument("--zip", dest="zip_code", help="Optional 5-digit ZIP code")
    parser.add_argument("--record-type", help="contract | manifest | permit | filing | tax_document | company_record")
    parser.add_argument("--subtype", help="Optional subtype (e.g. federal_prime_contract, ucc_lien, sec_form_d)")
    parser.add_argument("--q", help="Keyword, entity name, or counterparty filter")
    parser.add_argument("--naics", help="Comma-separated NAICS codes")
    parser.add_argument("--min-amount-usd", type=float, help="Minimum contract or filing dollar amount")
    parser.add_argument("--max-amount-usd", type=float, help="Maximum contract or filing dollar amount")
    parser.add_argument("--filed-after", help="ISO date YYYY-MM-DD lower bound")
    parser.add_argument("--has-principal", action="store_true", help="Restrict to filings with a named officer or signer")
    parser.add_argument("--address", action="append", help="50-state US street address ($0.03 hit / $0.00 miss)")
    parser.add_argument("--parcels-csv", help="CSV of 50-state parcel addresses and LLCs")
    parser.add_argument("--include-permits", action="store_true", help="Include recent building permit history")
    parser.add_argument("--limit", type=int, default=5, help="Max market records to pull in Step 2 (default: 5)")
    parser.add_argument("--find-owners", action="store_true", help="Enable optional find_owner fallback ($0.09 hit)")
    parser.add_argument("--no-check-connections", action="store_true", help="Skip $0.02 warm connection checks")
    parser.add_argument("--my-x-handle", help="Optional X handle for warm connection check")
    parser.add_argument("--my-linkedin-url", help="Optional LinkedIn URL for warm connection check")
    parser.add_argument("--project", default="LMM Filings & Parcel Unmasker", help="Target Dealport Project name")
    parser.add_argument("--max-spend-usd", type=float, help="Explicit plain-USD cap for paid Steps 2 & 3")
    parser.add_argument("--max-usd", type=float, help="Alias for --max-spend-usd")
    parser.add_argument("--out-md", help="Write cited Markdown Origination Brief")
    parser.add_argument("--out-json", help="Write structured JSON Origination Brief")
    parser.add_argument("--api-key", help="Optional Dealport API key override")
    parser.add_argument("--base-url", help="Optional Dealport API base URL override")
    parser.add_argument("--json", action="store_true", help="Print structured JSON output")
    args = parser.parse_args(argv)

    try:
        naics_list = [x.strip() for x in args.naics.split(",") if x.strip()] if args.naics else None
        result = run_llc_parcel_unmasker(
            preview=args.preview,
            state=args.state,
            city=args.city,
            zip_code=args.zip_code,
            record_type=args.record_type,
            subtype=args.subtype,
            q=args.q,
            naics=naics_list,
            min_amount_usd=args.min_amount_usd,
            max_amount_usd=args.max_amount_usd,
            filed_after=args.filed_after,
            has_principal=args.has_principal,
            limit=args.limit,
            addresses=args.address,
            parcels_csv_path=args.parcels_csv,
            include_permits=args.include_permits,
            find_owners=args.find_owners,
            check_connections=not args.no_check_connections,
            my_x_handle=args.my_x_handle,
            my_linkedin_url=args.my_linkedin_url,
            project_name=args.project,
            max_spend_usd=args.max_spend_usd,
            max_usd=args.max_usd,
            out_md_path=args.out_md,
            out_json_path=args.out_json,
            api_key=args.api_key,
            base_url=args.base_url,
        )
        if args.json:
            print(json.dumps(result, indent=2))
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
