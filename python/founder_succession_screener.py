"""
Dealport V4 Python Starter 6: 20+ Year Founder Succession & Facility Site Screener.

Zero-dependency Python 3.10+ stdlib 4-stage pipeline demonstrating Dealport V4 v0.1.7 (47 MCP tools):
1. Stage 1 - $0.00 Keyless Market & Succession Sizing:
   Calls `POST /api/mcp` (`preview_companies`) or `GET /api/v1/companies/preview` with `founded_before=2006`,
   `exclude_franchises=True`, `independent=True`, `state`, and `query` (e.g. "precision machining" or
   "commercial HVAC" in "OH") to size 20+ year independent operators while filtering out franchise chains.
2. Stage 2 - $0.00 Keyless Open-Web Filing Signals:
   Calls `preview_market_records` (`record_type="hiring_signal"` and `record_type="news_signal"`) to surface
   live executive/leadership hiring (`rec_hir_*`) and expansion/bankruptcy/WARN news signals (`rec_nws_*`).
3. Stage 3 - $0.01 Record + $0.00 `include_site=1` Facility Site Screening + $0.03 Parcel Deed:
   Calls `GET /api/v1/records/{id}?include_site=1` (or MCP `get_record` with `include_site=True`) when
   `DEALPORT_API_KEY` / `DP_API_KEY` is provided (and runs cleanly in `--demo` / `--preview` keyless mode),
   summarizing USGS elevation, FEMA flood hazard zone, EPA proximity, building footprint, and OpenInfraMap
   grid/substation context alongside `lookup_property` ($0.03 per 50-state parcel hit, $0.00 on miss).
4. Stage 4 - $0.09 Verified Founder / LLC Principal Hit ($0.00 on Miss) & Cited Project Brief:
   Resolves the human founder or Managing Member (`resolve_llc_owner` / `find_owner`), syncs qualified
   records to a Dealport `Project` ($0.00), and emits a cited JSON/Markdown origination brief with itemized
   plain-USD cost.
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

DEFAULT_SAMPLE_SITES_CSV = (
    REPO_ROOT / "starters" / "06-founder-succession-and-site-screener" / "examples" / "sample-succession-sites.csv"
)

SUCCESSION_QUERY_NAICS_PRESETS: tuple[tuple[re.Pattern[str], list[str]], ...] = (
    (re.compile(r"\b(precision\s+machin|cnc|machine\s+shop|tool\s+and\s+die|tooling|machining)\b", re.I), ["3327", "3335"]),
    (re.compile(r"\b(commercial\s+hvac|hvac|mechanical|chiller|boiler|plumbing)\b", re.I), ["2382", "238"]),
    (re.compile(r"\b(metal\s+fab|sheet\s+metal|structural\s+metal|fabrication|welding)\b", re.I), ["3323"]),
    (re.compile(r"\b(electrical|switchgear|substation\s+contractor)\b", re.I), ["238210"]),
    (re.compile(r"\b(environmental|remediation|waste)\b", re.I), ["562"]),
    (re.compile(r"\b(testing\s+lab|calibration|inspection\s+lab|laboratory)\b", re.I), ["541380"]),
    (re.compile(r"\b(cold\s+storage|warehous|logistics|freight)\b", re.I), ["493", "488510"]),
    (re.compile(r"\b(manufactur|industrial\s+plant)\b", re.I), ["31", "32", "33"]),
)

ENTITY_RE = re.compile(
    r"\b(llc|l\.l\.c\.|inc|corp|corporation|lp|l\.p\.|llp|pllc|holdings|holding|realty|properties|partners|associates|trust|group|ventures|enterprises|logistics|services|management|company|co)\b",
    re.IGNORECASE,
)

ROLE_MAILBOX_PREFIXES = {
    "info",
    "sales",
    "support",
    "admin",
    "office",
    "contact",
    "hello",
    "team",
    "billing",
    "accounts",
    "inquiries",
    "mail",
    "reception",
    "service",
    "customerservice",
}


def is_entity_name(name: str | None) -> bool:
    return bool(name and ENTITY_RE.search(name))


def is_role_mailbox(email: str | None) -> bool:
    if not email or "@" not in email:
        return False
    local = email.strip().lower().split("@", 1)[0]
    base = local.split("+", 1)[0].split(".", 1)[0]
    return local in ROLE_MAILBOX_PREFIXES or base in ROLE_MAILBOX_PREFIXES


def resolve_succession_query_filters(
    query_text: str | None,
    explicit_naics: list[str] | None = None,
) -> dict[str, Any]:
    clean_naics = [str(n).strip() for n in (explicit_naics or []) if str(n).strip()]
    trimmed = (query_text or "").strip()
    if clean_naics:
        return {"naics": clean_naics, "name_starts_with": None, "matched_preset": False}
    if not trimmed:
        return {"naics": [], "name_starts_with": None, "matched_preset": False}
    for pattern, codes in SUCCESSION_QUERY_NAICS_PRESETS:
        if pattern.search(trimmed):
            return {"naics": list(codes), "name_starts_with": None, "matched_preset": True}
    return {"naics": [], "name_starts_with": trimmed, "matched_preset": False}


def _read_measurement_num(measurements: dict[str, Any], *keys: str) -> float | None:
    for key in keys:
        item = measurements.get(key)
        if isinstance(item, dict) and item.get("status") != "failed" and item.get("value") is not None:
            try:
                return float(item["value"])
            except (TypeError, ValueError):
                continue
    return None


def summarize_site_intelligence(site: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(site, dict) or not site:
        return {
            "available": False,
            "elevation_m": None,
            "elevation_ft": None,
            "facility_footprint_sqft": None,
            "building_height_m": None,
            "building_floors": None,
            "building_class": None,
            "flood_zone": None,
            "in_floodplain": None,
            "nearest_superfund_m": None,
            "nearest_brownfield_m": None,
            "open_lust_1km_count": None,
            "nearest_substation_m": None,
            "nearest_substation_kv": None,
            "water_service": None,
            "sewer_service": None,
            "in_opportunity_zone": None,
            "environmental_flag": "not_screened",
            "summary_line": "No site_intelligence returned",
            "citations": [],
        }

    measurements = site.get("measurements") if isinstance(site.get("measurements"), dict) else {}
    elev_m = (
        float(site["elevation_m"])
        if isinstance(site.get("elevation_m"), (int, float))
        else _read_measurement_num(measurements, "usgs_elevation_m", "elevation_m", "ground_elevation_m")
    )
    elev_ft = round(elev_m * 3.28084) if elev_m is not None else None

    footprint = int(float(site["facility_footprint_sqft"])) if site.get("facility_footprint_sqft") is not None else None
    height_m = float(site["building_height_m"]) if site.get("building_height_m") is not None else None
    floors = int(float(site["building_floors"])) if site.get("building_floors") is not None else None
    building_class = sanitize_ascii_dashes(str(site["building_class"])) if site.get("building_class") else None

    flood_zone = sanitize_ascii_dashes(str(site["flood_zone"])) if site.get("flood_zone") else None
    in_floodplain = site.get("in_floodplain") if isinstance(site.get("in_floodplain"), bool) else None

    superfund_m = round(float(site["nearest_superfund_m"])) if site.get("nearest_superfund_m") is not None else None
    brownfield_m = round(float(site["nearest_brownfield_m"])) if site.get("nearest_brownfield_m") is not None else None
    lust_count = int(float(site["open_lust_1km_count"])) if site.get("open_lust_1km_count") is not None else None

    substation_m = round(float(site["nearest_substation_m"])) if site.get("nearest_substation_m") is not None else None
    substation_kv = float(site["nearest_substation_kv"]) if site.get("nearest_substation_kv") is not None else None

    water_svc = site.get("water_service") if isinstance(site.get("water_service"), bool) else None
    sewer_svc = site.get("sewer_service") if isinstance(site.get("sewer_service"), bool) else None
    opp_zone = site.get("in_opportunity_zone") if isinstance(site.get("in_opportunity_zone"), bool) else None

    env_flag = "clear"
    if in_floodplain is True or (superfund_m is not None and superfund_m < 500):
        env_flag = "elevated_review"
    elif (brownfield_m is not None and brownfield_m < 500) or (lust_count is not None and lust_count >= 3):
        env_flag = "monitor"

    citations: list[str] = []
    for val in measurements.values():
        if isinstance(val, dict) and isinstance(val.get("source_url"), str) and val["source_url"].strip():
            s_url = val["source_url"].strip()
            if s_url not in citations:
                citations.append(s_url)

    parts: list[str] = []
    if footprint is not None:
        parts.append(f"{footprint:,} sqft footprint")
    if elev_m is not None:
        parts.append(f"USGS {elev_m:g}m ({elev_ft}ft)")
    if flood_zone or in_floodplain is not None:
        parts.append(f"FEMA {flood_zone or ('Floodplain' if in_floodplain else 'Outside SFHA')}")
    if superfund_m is not None or lust_count is not None:
        epa_bits = []
        if superfund_m is not None:
            epa_bits.append(f"Superfund {superfund_m / 1000:.1f}km")
        if lust_count is not None:
            epa_bits.append(f"LUST<=1km: {lust_count}")
        parts.append(f"EPA ({', '.join(epa_bits)})")
    if substation_m is not None:
        kv_str = f" ({substation_kv:g}kV)" if substation_kv else ""
        parts.append(f"Substation {substation_m / 1000:.1f}km{kv_str}")

    return {
        "available": True,
        "elevation_m": elev_m,
        "elevation_ft": elev_ft,
        "facility_footprint_sqft": footprint,
        "building_height_m": height_m,
        "building_floors": floors,
        "building_class": building_class,
        "flood_zone": flood_zone,
        "in_floodplain": in_floodplain,
        "nearest_superfund_m": superfund_m,
        "nearest_brownfield_m": brownfield_m,
        "open_lust_1km_count": lust_count,
        "nearest_substation_m": substation_m,
        "nearest_substation_kv": substation_kv,
        "water_service": water_svc,
        "sewer_service": sewer_svc,
        "in_opportunity_zone": opp_zone,
        "environmental_flag": env_flag,
        "summary_line": " | ".join(parts) or "Point site measurements resolved ($0.00)",
        "citations": citations,
    }


def _derive_succession_score(
    *,
    site_available: bool,
    parcel_found: bool,
    verified_principal: bool,
    env_flag: str,
) -> int:
    score = 58
    if site_available:
        score += 12
    if env_flag == "clear":
        score += 6
    elif env_flag == "elevated_review":
        score -= 8
    if parcel_found:
        score += 10
    if verified_principal:
        score += 14
    return max(0, min(100, score))


def _derive_verdict(score: int) -> str:
    if score >= 85:
        return "priority"
    if score >= 70:
        return "qualified"
    if score >= 55:
        return "watch"
    return "pass"


def render_succession_site_brief_markdown(report: dict[str, Any]) -> str:
    is_preview = report["status"] == "preview_only"
    s1 = report.get("stage1_succession_sizing") or {}
    s2 = report.get("stage2_open_web_signals") or {}
    filters = report.get("filters") or {}

    if is_preview:
        mode_label = (
            "Keyless `$0.00` Live MCP Succession & Signals Preview (`https://app.dealport.com/api/mcp`)"
            if report.get("keyless")
            else "Authenticated `$0.00` Succession & Signals Preview"
        )
    else:
        mode_label = (
            f"Authenticated 4-Stage Run (Spent `{format_usd(report['spent_usd'])}` "
            f"of `{format_usd(report['max_spend_usd'])}` cap)"
        )

    cap_suffix = (
        f" / {format_usd(report['max_spend_usd'])} ceiling"
        if report.get("max_spend_usd") is not None
        else " ($0.00 preview)"
    )
    query_part = f', query="{sanitize_ascii_dashes(str(filters["query"]))}"' if filters.get("query") else ""

    lines = [
        f"# Dealport Succession & Facility Screening Brief: {report['project_name']}",
        "",
        f"- **Pipeline Status:** `{report['status']}` ({mode_label})",
        f"- **Stage 1 - 20+ Year Non-Franchise Operators (`$0.00`):** {s1.get('companies_matching', 0)} companies in {filters.get('state') or 'US'} (`founded_before={s1.get('founded_before', 2006)}`, `exclude_franchises={str(bool(s1.get('exclude_franchises'))).lower()}`{query_part})",
        f"- **Stage 2 - Live Open-Web Catalyst Filings (`$0.00`):** {s2.get('hiring_signals_matching', 0)} `hiring_signal` records (`rec_hir_*`) + {s2.get('news_signals_matching', 0)} `news_signal` records (`rec_nws_*`)",
        f"- **Total Spend:** {format_usd(report['spent_usd'])}{cap_suffix}",
    ]

    proj = report.get("project") or {}
    if proj.get("project_url"):
        lines.append(f"- **Dealport Project:** {proj['project_url']}")

    sample_cos = s1.get("sample_companies") or []
    if sample_cos:
        lines.extend(
            [
                "",
                "## Stage 1: Sample 20+ Year Independent Non-Franchise Operators (`$0.00`)",
                "",
                "| Company ID | Operator | Location | Employees | Revenue Band | Independent |",
                "| --- | --- | --- | --- | --- | --- |",
            ]
        )
        for c in sample_cos:
            loc = ", ".join(x for x in (c.get("city"), c.get("state")) if x)
            lines.append(
                f"| `{c.get('id') or 'n/a'}` | {sanitize_ascii_dashes(str(c.get('name') or 'n/a'))} | {loc} | "
                f"{sanitize_ascii_dashes(str(c.get('employee_band') or 'n/a'))} | "
                f"{sanitize_ascii_dashes(str(c.get('revenue_band') or 'n/a'))} | "
                f"{'Yes' if c.get('independent') else 'No'} |"
            )

    combined_signals = list((s2.get("sample_hiring_signals") or [])[:3]) + list((s2.get("sample_news_signals") or [])[:3])
    if combined_signals:
        lines.extend(
            [
                "",
                "## Stage 2: Live Executive Hiring (`rec_hir_*`) & News Catalyst (`rec_nws_*`) Signals (`$0.00`)",
                "",
                "| Record ID | Record Type / Subtype | Entity | State | Filed On | Signal Summary |",
                "| --- | --- | --- | --- | --- | --- |",
            ]
        )
        for sig in combined_signals:
            lines.append(
                f"| `{sig.get('id') or 'n/a'}` | `{sig.get('record_type') or 'signal'}` / `{sig.get('subtype') or 'n/a'}` | "
                f"{sanitize_ascii_dashes(str(sig.get('entity_name') or 'n/a'))} | {sig.get('state') or 'US'} | "
                f"{sig.get('filed_on') or 'n/a'} | {sanitize_ascii_dashes(str(sig.get('title') or ''))} |"
            )

    if is_preview:
        est = report.get("estimated_paid_ceiling_usd") or {}
        ceil_val = float(est.get("total_ceiling_usd", 0.42))
        lines.extend(
            [
                "",
                "## Itemized Plain-USD Rate Card & Worst-Case Ceiling for Stages 3 & 4",
                "",
                "| Stage | Action / Endpoint | Unit Rate (USD) | Worst-Case Ceiling |",
                "| --- | --- | --- | --- |",
                f"| Stage 1 | `preview_companies` (`founded_before={s1.get('founded_before', 2006)}`, `exclude_franchises=true`) | $0.00 | $0.00 |",
                "| Stage 2 | `preview_market_records` (`hiring_signal` + `news_signal`) | $0.00 | $0.00 |",
                f"| Stage 3A | `search_companies` + `get_record?include_site=1` (`include_site` is $0.00) | $0.01 / Record | {format_usd(est.get('records_and_site_usd', 0.06))} |",
                f"| Stage 3B | `lookup_property` (50-state county deed & APN, $0.00 miss) | $0.03 / parcel | {format_usd(est.get('parcel_lookups_usd', 0.09))} |",
                f"| Stage 4 | `resolve_llc_owner` / `find_owner` ($0.00 on miss or role mailbox) | $0.09 / verified hit | {format_usd(est.get('principal_resolution_usd', 0.27))} |",
                "| Project | `create_project` + `add_to_project` + `annotate_companies` | $0.00 | $0.00 |",
                f"| **Total** | **Pass `--max-spend-usd {ceil_val:.2f}` with `DEALPORT_API_KEY` / `DP_API_KEY`** | - | **{format_usd(ceil_val)}** |",
            ]
        )
        return "\n".join(lines) + "\n"

    lines.extend(
        [
            "",
            f"- **Blocklist Shield Exclusions (`$0.00`):** {report.get('blocklist_excluded_count', 0)}",
            f"- **Candidates Screened:** {len(report.get('candidates') or [])} "
            f"(Facility sites screened: {report.get('sites_screened_count', 0)}, "
            f"Parcels resolved: {report.get('parcels_resolved_count', 0)}, "
            f"Verified founders/principals: {report.get('principals_resolved_count', 0)})",
            "",
            "## Stage 3 & 4: Screened Facilities, 50-State Deeds & Verified Founders / LLC Principals",
            "",
            "| Score | Operator / Entity | Facility Site Screen (`$0.00` `include_site=1`) | 50-State Parcel & Deed LLC | Verified Founder / Principal | Direct Contact | Cost (USD) | Primary Citations |",
            "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )

    for c in report.get("candidates") or []:
        site_scr = c.get("site_screening") or {}
        site_col = (
            sanitize_ascii_dashes(str(site_scr.get("summary_line") or ""))
            if site_scr.get("available")
            else str(c.get("site_status") or "Not screened")
        )
        parcel = c.get("parcel") or {}
        if parcel.get("found"):
            p_bits = []
            if c.get("deed_owner_llc"):
                p_bits.append(sanitize_ascii_dashes(str(c["deed_owner_llc"])))
            if parcel.get("apn"):
                p_bits.append(f"APN {parcel['apn']}")
            if parcel.get("building_sqft"):
                p_bits.append(f"{int(float(parcel['building_sqft'])):,} sqft")
            if parcel.get("assessed_value_usd"):
                p_bits.append(f"Assessed ${int(float(parcel['assessed_value_usd'])):,}")
            parcel_col = ", ".join(p_bits) or "Parcel matched"
        else:
            parcel_col = str(c.get("parcel_status") or "No parcel")

        princ = c.get("principal") or {}
        if princ.get("name"):
            role_str = f" ({sanitize_ascii_dashes(str(princ['role']))})" if princ.get("role") else ""
            principal_col = f"{sanitize_ascii_dashes(str(princ['name']))}{role_str}"
        else:
            principal_col = str(c.get("resolution_status") or "n/a")

        contact_col = " / ".join(x for x in (princ.get("phone"), princ.get("email")) if x) or "n/a ($0.00)"
        cite_col = " ".join((c.get("citations") or [])[:2]) or "n/a"

        lines.append(
            f"| **{c['score']}/100** (`{c['verdict']}`) | {sanitize_ascii_dashes(str(c.get('entity_name') or 'n/a'))} | "
            f"{site_col} | {parcel_col} | {principal_col} | {contact_col} | "
            f"{format_usd(c.get('step_cost_usd', 0.0))} | {cite_col} |"
        )

    cb = report.get("cost_breakdown_usd") or {}
    lines.extend(
        [
            "",
            "## Transparent Itemized Plain-USD Spend Summary",
            "",
            "| Stage | Step | Spent (USD) |",
            "| --- | --- | --- |",
            f"| Stage 1 | Succession market sizing (`preview_companies`, `founded_before={s1.get('founded_before', 2006)}`, `exclude_franchises=true`) | $0.00 |",
            "| Stage 2 | Open-web catalyst preview (`preview_market_records`: `hiring_signal` + `news_signal`) | $0.00 |",
            f"| Stage 3A | Company search + cited `Record`s with `include_site=1` ($0.00 site intel) | {format_usd(float(cb.get('company_search_usd', 0.0)) + float(cb.get('record_and_site_usd', 0.0)))} |",
            f"| Stage 3B | 50-state parcel & county deed lookup (`lookup_property`) | {format_usd(cb.get('parcel_lookup_usd', 0.0))} |",
            f"| Stage 4 | Founder & LLC principal resolution (`resolve_llc_owner` / `find_owner`) | {format_usd(cb.get('principal_resolution_usd', 0.0))} |",
            "| Project | Dealport `Project` writeback (`create_project`, `add_to_project`, `annotate_companies`) | $0.00 |",
            f"| **Total** | **Cumulative Session Spend (Cap: {format_usd(report['max_spend_usd'])})** | **{format_usd(report['spent_usd'])}** |",
        ]
    )

    return "\n".join(lines) + "\n"


def run_founder_succession_site_screener(
    *,
    preview: bool = False,
    demo: bool = False,
    state: str = "OH",
    city: str | None = None,
    zip_code: str | None = None,
    query: str | None = None,
    naics: list[str] | None = None,
    founded_before: int = 2006,
    exclude_franchises: bool = True,
    independent: bool = True,
    min_employees: int | None = None,
    max_employees: int | None = None,
    signal_state: str | None = None,
    limit: int = 3,
    company_ids: list[str] | None = None,
    addresses: list[str] | None = None,
    sites_csv_path: str | Path | None = None,
    skip_company_search: bool = False,
    via_mcp: bool = False,
    project_name: str = "20+ Year Founder Succession & Facility Screening",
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
    clean_project = sanitize_ascii_dashes(project_name or "20+ Year Founder Succession & Facility Screening")
    cutoff_year = int(founded_before) if founded_before is not None else 2006
    cap = max_spend_usd if max_spend_usd is not None else max_usd

    if not preview_only and (cap is None or float(cap) < 0):
        raise ValueError(
            "Explicit --max-spend-usd <cap> is required before running paid Stage 3 & Stage 4 Record, parcel, "
            "and founder/LLC resolution steps. Pass --demo or --preview for $0.00 keyless execution."
        )

    client = DealportMiniClient(api_key=api_key, base_url=base_url, config_dir=config_dir, env=env)
    has_api_key = bool(client.api_key)

    if not preview_only and not has_api_key:
        raise DealportHttpError(
            401,
            "Missing DEALPORT_API_KEY / DP_API_KEY. Create one ($5.00 free starting balance) at "
            "https://app.dealport.com/connect?tab=keys or pass --demo / --preview for $0.00 keyless sizing.",
            code="missing_api_key",
        )

    bounded_limit = max(1, min(50, int(limit)))

    explicit_sites: list[dict[str, Any]] = []
    for addr in addresses or []:
        explicit_sites.append({"address": addr, "city": city, "state": target_state, "zip": zip_code})

    if sites_csv_path:
        with Path(sites_csv_path).open("r", encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                if row.get("address") or row.get("apn") or row.get("company_id"):
                    explicit_sites.append(
                        {
                            "company_id": (row.get("company_id") or "").strip() or None,
                            "address": (row.get("address") or "").strip() or None,
                            "city": (row.get("city") or "").strip() or city,
                            "state": (row.get("state") or "").strip() or target_state,
                            "zip": (row.get("zip") or "").strip() or zip_code,
                            "apn": (row.get("apn") or "").strip() or None,
                            "llc_name": (row.get("llc_name") or "").strip() or None,
                            "record_note": (row.get("record_note") or "").strip() or None,
                        }
                    )

    # =========================================================================
    # STAGE 1 & STAGE 2: $0.00 Keyless Succession Sizing + Hiring & News Filings
    # =========================================================================
    resolved_query = resolve_succession_query_filters(query, naics)
    company_mcp_filters: dict[str, Any] = {
        "state": target_state,
        "founded_before": cutoff_year,
        "exclude_franchises": bool(exclude_franchises),
        "independent": bool(independent),
    }
    if city:
        company_mcp_filters["cities"] = [city]
    if resolved_query["naics"]:
        company_mcp_filters["naics"] = resolved_query["naics"]
    if resolved_query["name_starts_with"]:
        company_mcp_filters["name_starts_with"] = resolved_query["name_starts_with"]
    if min_employees is not None:
        company_mcp_filters["min_employees"] = int(min_employees)
    if max_employees is not None:
        company_mcp_filters["max_employees"] = int(max_employees)

    hiring_filters: dict[str, Any] = {"record_type": "hiring_signal"}
    news_filters: dict[str, Any] = {"record_type": "news_signal"}
    if signal_state:
        hiring_filters["state"] = signal_state.strip().upper()
        news_filters["state"] = signal_state.strip().upper()

    if has_api_key:
        rest_filters = {
            ("q" if k == "name_starts_with" else k): v
            for k, v in company_mcp_filters.items()
        }
        company_preview = client.preview_companies_get(**rest_filters)
        hiring_preview = client.preview_market_records(**hiring_filters)
        news_preview = client.preview_market_records(**news_filters)
        mcp_tools_count = 0
    else:
        company_preview = client.keyless_preview_companies(**company_mcp_filters)
        hiring_preview = client.keyless_preview_market_records(**hiring_filters)
        news_preview = client.keyless_preview_market_records(**news_filters)
        mcp_tools_count = len(client.mcp_list_tools()) if preview_only else 0

    stage1 = {
        "companies_matching": int(company_preview.get("matching_count") or 0),
        "tam_gate_passed": bool(company_preview.get("tam_gate_passed")),
        "founded_before": cutoff_year,
        "exclude_franchises": bool(exclude_franchises),
        "independent": bool(independent),
        "resolved_naics": resolved_query["naics"],
        "sample_companies": company_preview.get("sample") or [],
        "cost_usd": 0.0,
    }
    stage2: dict[str, Any] = {
        "hiring_signals_matching": int(hiring_preview.get("total_matching") or hiring_preview.get("matching_count") or 0),
        "news_signals_matching": int(news_preview.get("total_matching") or news_preview.get("matching_count") or 0),
        "sample_hiring_signals": hiring_preview.get("sample") or [],
        "sample_news_signals": news_preview.get("sample") or [],
        "cost_usd": 0.0,
    }
    if mcp_tools_count:
        stage2["mcp_tool_count"] = mcp_tools_count

    est_targets = bounded_limit + len(explicit_sites)
    est_ceiling = {
        "records_and_site_usd": round_usd(
            bounded_limit * 0.02 + sum(1 for s in explicit_sites if s.get("company_id")) * 0.01
        ),
        "parcel_lookups_usd": round_usd(est_targets * 0.03),
        "principal_resolution_usd": round_usd(est_targets * 0.09),
    }
    est_ceiling["total_ceiling_usd"] = round_usd(sum(est_ceiling.values()))

    if preview_only:
        preview_report: dict[str, Any] = {
            "status": "preview_only",
            "keyless": not has_api_key,
            "project_name": clean_project,
            "filters": {
                "state": target_state,
                "city": city,
                "query": query,
                "naics": resolved_query["naics"],
                "founded_before": cutoff_year,
                "exclude_franchises": bool(exclude_franchises),
            },
            "stage1_succession_sizing": stage1,
            "stage2_open_web_signals": stage2,
            "estimated_paid_ceiling_usd": est_ceiling,
            "spent_usd": 0.0,
            "max_spend_usd": cap,
            "candidates": [],
            "ledger": [],
        }
        preview_report["markdown"] = render_succession_site_brief_markdown(preview_report)
        if out_md_path:
            Path(out_md_path).write_text(preview_report["markdown"], encoding="utf-8")
        if out_json_path:
            Path(out_json_path).write_text(json.dumps(preview_report, indent=2), encoding="utf-8")
        return preview_report

    # =========================================================================
    # STAGE 3: $0.01 Record + $0.00 `include_site=1` Screening + $0.03 Parcel
    # =========================================================================
    budget = BudgetTracker(cap)
    budget_halted = False
    cost_breakdown = {
        "company_search_usd": 0.0,
        "record_and_site_usd": 0.0,
        "parcel_lookup_usd": 0.0,
        "principal_resolution_usd": 0.0,
    }

    blocklist = BlocklistIndex(client.list_blocklist())
    blocklist_excluded: list[dict[str, Any]] = []
    candidates: list[dict[str, Any]] = []

    explicit_cids = [str(c).strip() for c in (company_ids or []) if str(c).strip()]
    if not skip_company_search and not explicit_cids:
        expected_search_usd = round_usd(bounded_limit * 0.01)
        if budget.can_afford(expected_search_usd):
            rest_search_filters = {
                ("q" if k == "name_starts_with" else k): v
                for k, v in company_mcp_filters.items()
            }
            search_res = client.search_companies(**rest_search_filters, limit=bounded_limit)
            rows = search_res.get("data") or []
            s_cost = (
                float(search_res["cost_usd"])
                if isinstance(search_res.get("cost_usd"), (int, float))
                else round_usd(len(rows) * 0.01)
            )
            budget.record("search_companies", s_cost, {"count": len(rows), "state": target_state, "founded_before": cutoff_year})
            cost_breakdown["company_search_usd"] = round_usd(cost_breakdown["company_search_usd"] + s_cost)

            for co in rows:
                comp_id = co.get("id")
                entity_name = sanitize_ascii_dashes(str(co.get("name") or ""))
                dom = normalize_domain(co.get("website") or co.get("domain"))
                blocked = blocklist.match(company_id=comp_id, domain=dom, name=entity_name)
                if blocked:
                    blocklist_excluded.append(
                        {"entity_name": entity_name, "company_id": comp_id, "reason": blocked["reason"], "source": "company_search"}
                    )
                    continue
                addr_obj = co.get("address") if isinstance(co.get("address"), dict) else {}
                ow_obj = co.get("owner") if isinstance(co.get("owner"), dict) else {}
                rev_obj = co.get("revenue") if isinstance(co.get("revenue"), dict) else {}
                emp_obj = co.get("employees") if isinstance(co.get("employees"), dict) else {}
                candidates.append(
                    {
                        "candidate_id": comp_id or entity_name,
                        "source_kind": "succession_company",
                        "company_id": comp_id,
                        "entity_name": entity_name,
                        "domain": dom or None,
                        "address": co.get("street") or addr_obj.get("street") or "",
                        "city": co.get("city") or addr_obj.get("city") or city or "",
                        "state": co.get("state") or addr_obj.get("state") or target_state,
                        "zip": co.get("zip") or addr_obj.get("zip") or zip_code or "",
                        "apn": None,
                        "deed_owner_llc": entity_name if is_entity_name(entity_name) else None,
                        "site_screening": None,
                        "site_status": "pending",
                        "parcel": None,
                        "parcel_status": "pending",
                        "principal": (
                            {
                                "name": sanitize_ascii_dashes(str(ow_obj["name"])),
                                "role": sanitize_ascii_dashes(str(ow_obj.get("role") or "Founder / Officer")),
                                "phone": None,
                                "email": None,
                            }
                            if ow_obj.get("name")
                            else None
                        ),
                        "resolution_status": "pending",
                        "basis": rev_obj.get("basis") or emp_obj.get("basis") or "filed",
                        "citations": [],
                        "step_cost_usd": round_usd(s_cost / len(rows)) if rows else 0.0,
                    }
                )
        else:
            budget_halted = True
    else:
        for cid in explicit_cids:
            blocked = blocklist.match(company_id=cid)
            if blocked:
                blocklist_excluded.append({"entity_name": cid, "company_id": cid, "reason": blocked["reason"], "source": "company_id"})
                continue
            candidates.append(
                {
                    "candidate_id": cid,
                    "source_kind": "explicit_company_id",
                    "company_id": cid,
                    "entity_name": "",
                    "domain": None,
                    "address": "",
                    "city": city or "",
                    "state": target_state,
                    "zip": zip_code or "",
                    "apn": None,
                    "deed_owner_llc": None,
                    "site_screening": None,
                    "site_status": "pending",
                    "parcel": None,
                    "parcel_status": "pending",
                    "principal": None,
                    "resolution_status": "pending",
                    "basis": "filed",
                    "citations": [],
                    "step_cost_usd": 0.0,
                }
            )

    for sq in explicit_sites:
        blocked = (
            blocklist.match(company_id=sq.get("company_id"), name=sq.get("llc_name"))
            if (sq.get("company_id") or sq.get("llc_name"))
            else None
        )
        if blocked:
            blocklist_excluded.append(
                {
                    "entity_name": sq.get("llc_name") or sq.get("address"),
                    "company_id": sq.get("company_id"),
                    "reason": blocked["reason"],
                    "source": "explicit_site",
                }
            )
            continue
        candidates.append(
            {
                "candidate_id": sq.get("company_id") or sq.get("apn") or sq.get("address") or f"site_{len(candidates) + 1}",
                "source_kind": "explicit_site",
                "company_id": sq.get("company_id"),
                "entity_name": sanitize_ascii_dashes(str(sq.get("llc_name") or sq.get("record_note") or sq.get("address") or "")),
                "domain": None,
                "address": sq.get("address") or "",
                "city": sq.get("city") or city or "",
                "state": sq.get("state") or target_state,
                "zip": sq.get("zip") or zip_code or "",
                "apn": sq.get("apn"),
                "deed_owner_llc": sq.get("llc_name"),
                "site_screening": None,
                "site_status": "pending" if sq.get("company_id") else "parcel_only_input",
                "parcel": None,
                "parcel_status": "pending",
                "principal": None,
                "resolution_status": "pending",
                "basis": "filed",
                "citations": [],
                "step_cost_usd": 0.0,
            }
        )

    # 3B. Open `Record` with `$0.00` `include_site=1` facility screening ($0.01 Record, $0.00 repeat)
    sites_screened = 0
    for cand in candidates:
        if not cand.get("company_id"):
            continue
        if not budget.can_afford(0.01):
            budget_halted = True
            cand["site_status"] = "halted_max_spend_usd"
            continue

        if via_mcp:
            rec_env = client.mcp_call_tool("get_record", {"id": cand["company_id"], "include_site": True})
        else:
            rec_env = client.get_record(cand["company_id"], include_site=True)

        rec_data = rec_env.get("data") or rec_env.get("record") or rec_env
        rec_cost = float(rec_env["cost_usd"]) if isinstance(rec_env.get("cost_usd"), (int, float)) else 0.01
        budget.record("get_record_include_site", rec_cost, {"company_id": cand["company_id"], "include_site": True})
        cost_breakdown["record_and_site_usd"] = round_usd(cost_breakdown["record_and_site_usd"] + rec_cost)
        cand["step_cost_usd"] = round_usd(cand["step_cost_usd"] + rec_cost)

        if isinstance(rec_data, dict):
            if rec_data.get("name") and not cand["entity_name"]:
                cand["entity_name"] = sanitize_ascii_dashes(str(rec_data["name"]))
            if rec_data.get("website") and not cand["domain"]:
                cand["domain"] = normalize_domain(str(rec_data["website"]))
            addr_obj = rec_data.get("address") if isinstance(rec_data.get("address"), dict) else {}
            if not cand["address"] and (addr_obj.get("street") or rec_data.get("street")):
                cand["address"] = str(addr_obj.get("street") or rec_data.get("street") or "")
            if not cand["city"] and (addr_obj.get("city") or rec_data.get("city")):
                cand["city"] = str(addr_obj.get("city") or rec_data.get("city") or "")
            if not cand["state"] and (addr_obj.get("state") or rec_data.get("state")):
                cand["state"] = str(addr_obj.get("state") or rec_data.get("state") or target_state)
            if not cand["zip"] and (addr_obj.get("zip") or rec_data.get("zip")):
                cand["zip"] = str(addr_obj.get("zip") or rec_data.get("zip") or "")

            site_summary = summarize_site_intelligence(rec_data.get("site_intelligence"))
            cand["site_screening"] = site_summary
            cand["site_status"] = "site_screened_0_usd" if site_summary["available"] else "no_site_coverage"
            if site_summary["available"]:
                sites_screened += 1
                for s_url in site_summary["citations"]:
                    if s_url not in cand["citations"]:
                        cand["citations"].append(s_url)

            for src in rec_data.get("sources") or []:
                if isinstance(src, dict) and src.get("url") and src["url"] not in cand["citations"]:
                    cand["citations"].append(src["url"])

            people = rec_data.get("people") or []
            if people and not (cand.get("principal") or {}).get("name"):
                p0 = people[0]
                if isinstance(p0, dict) and p0.get("name"):
                    raw_em = p0.get("email")
                    cand["principal"] = {
                        "name": sanitize_ascii_dashes(str(p0["name"])),
                        "role": sanitize_ascii_dashes(str(p0.get("role") or "Founder / Officer")),
                        "phone": p0.get("phone"),
                        "email": raw_em if (raw_em and not is_role_mailbox(str(raw_em))) else None,
                    }

    # 3C. 50-state parcel lookup (`lookup_property`: $0.03 hit / $0.00 miss)
    parcels_resolved = 0
    for cand in candidates:
        if not cand["address"] and not cand.get("apn"):
            cand["parcel_status"] = "no_street_address"
            continue
        if not budget.can_afford(0.03):
            budget_halted = True
            cand["parcel_status"] = "halted_max_spend_usd"
            continue

        prop_res = sanitize_dealport_payload(
            client.lookup_property(
                address=cand["address"] or None,
                city=cand["city"] or None,
                state=cand["state"] or None,
                zip=cand["zip"] or None,
                apn=cand.get("apn"),
            )
        )
        p_cost = (
            float(prop_res["cost_usd"])
            if isinstance(prop_res.get("cost_usd"), (int, float))
            else (0.03 if prop_res.get("found") else 0.0)
        )
        budget.record("lookup_property", p_cost, {"address": cand["address"] or cand.get("apn")})
        cost_breakdown["parcel_lookup_usd"] = round_usd(cost_breakdown["parcel_lookup_usd"] + p_cost)
        cand["step_cost_usd"] = round_usd(cand["step_cost_usd"] + p_cost)

        if not prop_res.get("found"):
            cand["parcel"] = {"found": False}
            cand["parcel_status"] = "parcel_miss_0_usd"
            continue

        parcels_resolved += 1
        deed_owner = sanitize_ascii_dashes(str(prop_res.get("owner_name") or ""))
        if deed_owner:
            blocked_deed = blocklist.match(name=deed_owner)
            if blocked_deed:
                cand["blocklisted_after_parcel"] = blocked_deed["reason"]
                cand["parcel_status"] = f"excluded_{blocked_deed['reason']}"
                cand["resolution_status"] = f"excluded_{blocked_deed['reason']}"
                blocklist_excluded.append(
                    {
                        "entity_name": deed_owner,
                        "company_id": cand.get("company_id"),
                        "reason": blocked_deed["reason"],
                        "source": "parcel_deed_owner",
                    }
                )
                continue

        pd = prop_res.get("parcel_data") or {}
        cand["parcel"] = {
            "found": True,
            "parcel_key": prop_res.get("parcel_key"),
            "apn": prop_res.get("apn") or cand.get("apn"),
            "building_sqft": pd.get("building_sqft") or prop_res.get("building_sqft"),
            "year_built": pd.get("year_built") or prop_res.get("year_built"),
            "assessed_value_usd": pd.get("assessed_value_usd") or pd.get("assessed_total") or prop_res.get("assessed_value_usd"),
            "last_sale_price_usd": pd.get("last_sale_price_usd") or pd.get("sale_price") or prop_res.get("last_sale_price_usd"),
            "mailing_address": prop_res.get("mailing_address"),
            "care_of": prop_res.get("care_of"),
        }
        cand["parcel_status"] = "parcel_hit"

        if deed_owner:
            owner_is_entity = bool(
                prop_res["owner_is_entity"] if "owner_is_entity" in prop_res else is_entity_name(deed_owner)
            )
            if owner_is_entity:
                cand["deed_owner_llc"] = deed_owner
            elif not (cand.get("principal") or {}).get("name"):
                cand["principal"] = {"name": deed_owner, "role": "Deed Individual Owner", "phone": None, "email": None}

        for src in prop_res.get("sources") or []:
            if isinstance(src, dict) and src.get("url") and src["url"] not in cand["citations"]:
                cand["citations"].append(src["url"])

    # =========================================================================
    # STAGE 4: $0.09 Verified Founder / LLC Principal Hit ($0.00 on Miss) & Project Sync
    # =========================================================================
    principals_resolved = 0

    for cand in candidates:
        if cand.get("blocklisted_after_parcel"):
            continue

        target_llc = cand.get("deed_owner_llc") or (
            cand["entity_name"] if is_entity_name(cand.get("entity_name")) else None
        )
        princ = cand.get("principal") or {}

        # 4A. `resolve_llc_owner` ($0.09 verified hit / $0.00 miss)
        if target_llc and not (princ.get("phone") or princ.get("email")):
            if not budget.can_afford(0.09):
                budget_halted = True
                cand["resolution_status"] = "halted_max_spend_usd"
            else:
                parcel_info = cand.get("parcel") or {}
                unmask_res = sanitize_dealport_payload(
                    client.resolve_llc_owner(
                        llc_name=target_llc,
                        state=cand["state"] or target_state,
                        city=cand["city"] or None,
                        mailing_address=parcel_info.get("mailing_address"),
                        care_of=parcel_info.get("care_of"),
                        property_address=cand["address"] or None,
                        company_id=cand.get("company_id"),
                    )
                )
                u_cost = float(unmask_res.get("cost_usd") or 0.0)
                budget.record("resolve_llc_owner", u_cost, {"llc_name": target_llc})
                cost_breakdown["principal_resolution_usd"] = round_usd(
                    cost_breakdown["principal_resolution_usd"] + u_cost
                )
                cand["step_cost_usd"] = round_usd(cand["step_cost_usd"] + u_cost)

                ent = unmask_res.get("entity") or {}
                if ent.get("linked_company_id") and not cand.get("company_id"):
                    cand["company_id"] = ent["linked_company_id"]

                person = unmask_res.get("person") or {}
                if person.get("name"):
                    raw_em = unmask_res.get("email")
                    clean_em = raw_em if (raw_em and not is_role_mailbox(str(raw_em))) else None
                    cand["principal"] = {
                        "name": sanitize_ascii_dashes(str(person["name"])),
                        "role": sanitize_ascii_dashes(str(person.get("role") or "Managing Member")),
                        "phone": unmask_res.get("phone"),
                        "email": clean_em,
                    }
                    if cand["principal"]["phone"] or cand["principal"]["email"]:
                        principals_resolved += 1
                        cand["resolution_status"] = "llc_principal_verified_hit"
                    else:
                        cand["resolution_status"] = "llc_identity_only_0_usd"
                    for src in unmask_res.get("sources") or []:
                        if isinstance(src, dict) and src.get("url") and src["url"] not in cand["citations"]:
                            cand["citations"].append(src["url"])
                else:
                    cand["resolution_status"] = "llc_miss_0_usd"

        # 4B. `find_owner` ($0.09 verified hit / $0.00 miss)
        princ_now = cand.get("principal") or {}
        if cand.get("company_id") and not (princ_now.get("phone") or princ_now.get("email")):
            if not budget.can_afford(0.09):
                budget_halted = True
                if cand["resolution_status"] == "pending":
                    cand["resolution_status"] = "halted_max_spend_usd"
            else:
                owner_res = sanitize_dealport_payload(client.find_owner(cand["company_id"]))
                o_cost = float(owner_res.get("cost_usd") or 0.0)
                budget.record("find_owner", o_cost, {"company_id": cand["company_id"]})
                cost_breakdown["principal_resolution_usd"] = round_usd(
                    cost_breakdown["principal_resolution_usd"] + o_cost
                )
                cand["step_cost_usd"] = round_usd(cand["step_cost_usd"] + o_cost)

                person = owner_res.get("person") or {}
                if person.get("name"):
                    raw_em = owner_res.get("email")
                    clean_em = raw_em if (raw_em and not is_role_mailbox(str(raw_em))) else None
                    cand["principal"] = {
                        "name": sanitize_ascii_dashes(str(person["name"])),
                        "role": sanitize_ascii_dashes(str(person.get("role") or "Founder / President")),
                        "phone": owner_res.get("phone"),
                        "email": clean_em,
                    }
                    if cand["principal"]["phone"] or cand["principal"]["email"]:
                        principals_resolved += 1
                        cand["resolution_status"] = "founder_verified_hit"
                    elif cand["resolution_status"] == "pending":
                        cand["resolution_status"] = "founder_miss_0_usd"
                    for src in owner_res.get("sources") or []:
                        if isinstance(src, dict) and src.get("url") and src["url"] not in cand["citations"]:
                            cand["citations"].append(src["url"])
                elif cand["resolution_status"] == "pending":
                    cand["resolution_status"] = "founder_miss_0_usd"

        p_final = cand.get("principal") or {}
        site_scr = cand.get("site_screening") or {}
        cand["score"] = _derive_succession_score(
            site_available=bool(site_scr.get("available")),
            parcel_found=bool((cand.get("parcel") or {}).get("found")),
            verified_principal=bool(p_final.get("phone") or p_final.get("email")),
            env_flag=str(site_scr.get("environmental_flag") or "not_screened"),
        )
        cand["verdict"] = _derive_verdict(cand["score"])

    active_candidates = [c for c in candidates if not c.get("blocklisted_after_parcel")]
    qualified = [c for c in active_candidates if c["score"] >= 70]

    project_info: dict[str, Any] | None = None
    if qualified:
        slug = re.sub(r"[^a-z0-9]+", "-", clean_project.lower()).strip("-")[:40]
        proj_res = client.create_project(
            name=clean_project,
            goal=f"20+ year non-franchise founder succession and physical facility screening in {target_state} (founded_before={cutoff_year}).",
            idempotency_key=f"starter06-py-{target_state.lower()}-{cutoff_year}-{slug}",
        )
        proj_data = proj_res.get("data") if isinstance(proj_res.get("data"), dict) else proj_res
        proj_id = str(proj_data.get("project_id") or proj_data.get("id") or "unsorted")
        proj_url = str(
            proj_data.get("link")
            or proj_data.get("project_url")
            or proj_data.get("board_url")
            or f"https://app.dealport.com/projects/{proj_id}"
        )

        comp_ids = list(dict.fromkeys(c["company_id"] for c in qualified if c.get("company_id")))
        prop_keys = list(
            dict.fromkeys(
                (c.get("parcel") or {}).get("parcel_key")
                for c in qualified
                if (c.get("parcel") or {}).get("parcel_key")
            )
        )
        people_items = []
        for c in qualified:
            pr = c.get("principal") or {}
            if pr.get("name"):
                p_entry: dict[str, Any] = {"name": pr["name"]}
                if pr.get("role"):
                    p_entry["role"] = pr["role"]
                if c.get("entity_name") or c.get("deed_owner_llc"):
                    p_entry["company"] = c.get("entity_name") or c.get("deed_owner_llc")
                loc = ", ".join(x for x in (c.get("city"), c.get("state")) if x)
                if loc:
                    p_entry["location"] = loc
                if pr.get("email"):
                    p_entry["email"] = pr["email"]
                if pr.get("phone"):
                    p_entry["phone"] = pr["phone"]
                people_items.append(p_entry)

        if comp_ids or prop_keys or people_items:
            client.add_to_project(
                project_id=proj_id,
                project_name=clean_project,
                company_ids=comp_ids or None,
                property_keys=prop_keys or None,
                people=people_items or None,
                watch=False,
            )

        ann_items = []
        for c in qualified:
            if not c.get("company_id"):
                continue
            site_scr = c.get("site_screening") or {}
            parcel_info = c.get("parcel") or {}
            pr = c.get("principal") or {}
            site_part = f" Facility: {site_scr['summary_line']}." if site_scr.get("available") else ""
            parcel_part = (
                f" Parcel APN {parcel_info['apn']} ({c.get('deed_owner_llc') or 'deed verified'})."
                if parcel_info.get("apn")
                else ""
            )
            owner_part = f" Principal: {pr['name']} ({pr.get('role') or 'Principal'})." if pr.get("name") else ""
            cite_part = f" Sources: {', '.join(c['citations'][:3])}" if c.get("citations") else ""
            ann_items.append(
                {
                    "company_id": c["company_id"],
                    "score": c["score"],
                    "verdict": c["verdict"],
                    "rationale": sanitize_ascii_dashes(
                        f"20+ yr succession candidate (founded<={cutoff_year}) [basis: {c['basis']}].{site_part}{parcel_part}{owner_part}{cite_part}"
                    )[:1950],
                }
            )

        if ann_items:
            client.annotate_companies(
                project_name=clean_project,
                project_id=proj_id if proj_id != "unsorted" else None,
                items=ann_items,
                watch=False,
                agent_label="dealport-starter-06-py/v0.1.7",
            )

        project_info = {
            "project_id": proj_id,
            "project_name": clean_project,
            "project_url": proj_url,
            "companies_added": len(comp_ids),
            "parcels_added": len(prop_keys),
            "people_added": len(people_items),
            "annotations_saved": len(ann_items),
        }

    report: dict[str, Any] = {
        "status": "completed",
        "keyless": False,
        "project_name": clean_project,
        "filters": {
            "state": target_state,
            "city": city,
            "query": query,
            "naics": resolved_query["naics"],
            "founded_before": cutoff_year,
            "exclude_franchises": bool(exclude_franchises),
        },
        "stage1_succession_sizing": stage1,
        "stage2_open_web_signals": stage2,
        "blocklist_excluded_count": len(blocklist_excluded),
        "blocklist_excluded": blocklist_excluded,
        "sites_screened_count": sites_screened,
        "parcels_resolved_count": parcels_resolved,
        "principals_resolved_count": principals_resolved,
        "budget_halted": budget_halted,
        "spent_usd": budget.spent_usd,
        "max_spend_usd": cap,
        "cost_breakdown_usd": cost_breakdown,
        "project": project_info,
        "candidates": active_candidates,
        "ledger": budget.events,
    }
    report["markdown"] = render_succession_site_brief_markdown(report)
    if out_md_path:
        Path(out_md_path).write_text(report["markdown"], encoding="utf-8")
    if out_json_path:
        Path(out_json_path).write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Dealport V4 Starter Kit 06: 20+ Year Founder Succession & Facility Site Screener (Python 3.10+)"
    )
    parser.add_argument("--preview", "--preview-only", action="store_true", help="Run $0.00 keyless Stage 1 & Stage 2 preview")
    parser.add_argument("--demo", action="store_true", help="Alias for --preview ($0.00 keyless MCP mode)")
    parser.add_argument("--state", default="OH", help="Two-letter US state (default: OH)")
    parser.add_argument("--city", help="Optional city filter")
    parser.add_argument("--zip", dest="zip_code", help="Optional 5-digit ZIP filter")
    parser.add_argument("--query", "--q", dest="query", help="Sector phrase (e.g. 'precision machining', 'commercial HVAC')")
    parser.add_argument("--naics", help="Comma-separated NAICS codes or prefixes")
    parser.add_argument("--founded-before", type=int, default=2006, help="Formation cutoff year (default: 2006)")
    parser.add_argument(
        "--no-exclude-franchises",
        dest="exclude_franchises",
        action="store_false",
        default=True,
        help="Include franchise chains (default excludes franchises)",
    )
    parser.add_argument("--min-employees", type=int, help="Minimum employee headcount")
    parser.add_argument("--max-employees", type=int, help="Maximum employee headcount")
    parser.add_argument("--signal-state", help="Optional state filter for Stage 2 hiring_signal/news_signal")
    parser.add_argument("--limit", type=int, default=3, help="Max succession candidates to screen in Stage 3 (default: 3)")
    parser.add_argument("--company-id", action="append", dest="company_ids", help="Explicit company UUID(s)")
    parser.add_argument("--address", action="append", dest="addresses", help="Explicit street address(es) for parcel lookup")
    parser.add_argument("--sites-csv", dest="sites_csv_path", help="CSV with address,city,state,zip,llc_name,record_note")
    parser.add_argument("--skip-company-search", action="store_true", help="Skip search_companies and only screen explicit sites/UUIDs")
    parser.add_argument("--via-mcp", action="store_true", help="Use MCP get_record(include_site=True) instead of REST ?include_site=1")
    parser.add_argument("--project", default="20+ Year Founder Succession & Facility Screening", help="Target Dealport Project name")
    parser.add_argument("--max-spend-usd", type=float, help="Required plain-USD ceiling for paid Stages 3 & 4")
    parser.add_argument("--max-usd", type=float, help="Alias for --max-spend-usd")
    parser.add_argument("--out-md", dest="out_md_path", help="Write Markdown Origination Brief to disk")
    parser.add_argument("--out-json", dest="out_json_path", help="Write structured JSON report to disk")
    parser.add_argument("--api-key", help="Dealport API key override (defaults to DEALPORT_API_KEY / DP_API_KEY)")
    parser.add_argument("--base-url", help="Dealport API base URL override")
    parser.add_argument("--json", action="store_true", help="Print structured JSON output to stdout")
    args = parser.parse_args(argv)

    naics_list = [x.strip() for x in args.naics.split(",") if x.strip()] if args.naics else None

    try:
        report = run_founder_succession_site_screener(
            preview=args.preview,
            demo=args.demo,
            state=args.state,
            city=args.city,
            zip_code=args.zip_code,
            query=args.query,
            naics=naics_list,
            founded_before=args.founded_before,
            exclude_franchises=args.exclude_franchises,
            min_employees=args.min_employees,
            max_employees=args.max_employees,
            signal_state=args.signal_state,
            limit=args.limit,
            company_ids=args.company_ids,
            addresses=args.addresses,
            sites_csv_path=args.sites_csv_path,
            skip_company_search=args.skip_company_search,
            via_mcp=args.via_mcp,
            project_name=args.project,
            max_spend_usd=args.max_spend_usd,
            max_usd=args.max_usd,
            out_md_path=args.out_md_path,
            out_json_path=args.out_json_path,
            api_key=args.api_key,
            base_url=args.base_url,
        )
    except DealportHttpError as err:
        print(f"Dealport API error ({err.status}): {err}", file=sys.stderr)
        return 2 if err.is_insufficient_balance else 1
    except ValueError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1

    if args.json:
        compact = {k: v for k, v in report.items() if k != "markdown"}
        print(json.dumps(compact, indent=2))
    else:
        sys.stdout.write(report["markdown"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
