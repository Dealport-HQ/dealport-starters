#!/usr/bin/env python3
"""
Dealport V4 Python Multi-Agent Starter 1: Off-Market PE & Search Fund Buy-Box Sourcing Agent.

Works in TWO modes out of the box:
1. Keyless `$0.00` `--demo`: Calls live `https://app.dealport.com/api/mcp` (`preview_companies`) with
   ZERO API key required, sizing real US private-company universes and previewing 5 sample companies!
2. Authenticated `DP_API_KEY`: Enforces `list_blocklist` ($0.00), opens cited `Record`s + website Markdown,
   scores 0-100 via deterministic Playbook OR OpenAI/Anthropic/LangChain/CrewAI multi-agent tool-calling,
   persists verdicts to a Dealport `Project` ($0.00), and gates `find_owner` ($0.09 hit / $0.00 miss) behind
   `--unlock-owners --max-usd <cap>`.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from python.multi_agent import (  # noqa: E402
    build_buybox_crew_spec,
    run_multi_agent_buybox_pipeline,
)
from python.shared import (  # noqa: E402
    BlocklistIndex,
    BudgetTracker,
    DealportHttpError,
    DealportMiniClient,
    format_usd,
)

DEFAULT_PLAYBOOK = REPO_ROOT / "starters" / "pe-buybox-agent" / "playbooks" / "commercial-hvac.json"


def load_playbook(path: str | Path = DEFAULT_PLAYBOOK) -> dict[str, Any]:
    parsed = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(parsed, dict) or not parsed.get("name"):
        raise ValueError(f"Invalid Playbook JSON at {path}")
    return parsed


def score_candidate_with_playbook(
    summary: dict[str, Any],
    record: dict[str, Any],
    pages_item: dict[str, Any] | None,
    playbook: dict[str, Any],
    filters: dict[str, Any],
) -> dict[str, Any]:
    weights = {
        "independence": 20,
        "employee_band": 20,
        "revenue_band": 20,
        "citation_basis": 20,
        "website_fit": 20,
        **(playbook.get("weights") or {}),
    }

    facts = record.get("facts") or []
    rev_fact = next((f for f in facts if f.get("kind") == "revenue"), None)
    emp_fact = next((f for f in facts if f.get("kind") == "employees"), None)

    rev_val = (rev_fact or {}).get("value") or (summary.get("revenue") or {}).get("value")
    rev_basis = (rev_fact or {}).get("basis") or (summary.get("revenue") or {}).get("basis") or "unknown"
    emp_val = (emp_fact or {}).get("value") or (summary.get("employees") or {}).get("value")
    emp_basis = (emp_fact or {}).get("basis") or (summary.get("employees") or {}).get("basis") or "unknown"

    citations: list[str] = []
    for fact in facts:
        url = ((fact.get("source") or {}).get("url") or "").strip()
        if url and url not in citations:
            citations.append(url)
    for src in record.get("sources") or []:
        url = (src.get("url") or "").strip()
        if url and url not in citations:
            citations.append(url)

    score = 0.0
    notes: list[str] = []

    portfolio = summary.get("portfolio")
    if not (isinstance(portfolio, dict) and int(portfolio.get("businesses") or 0) > 1):
        score += weights["independence"]
        notes.append("independent private operator")
    else:
        notes.append(f"portfolio subsidiary ({portfolio.get('name')})")

    min_emp = float(filters.get("min_employees") or 0)
    max_emp = float(filters.get("max_employees") or float("inf"))
    if emp_val is not None:
        emp_num = float(emp_val)
        if min_emp <= emp_num <= max_emp:
            score += weights["employee_band"]
            notes.append(f"{int(emp_num)} employees [basis: {emp_basis}]")
        elif emp_num >= min_emp * 0.7:
            score += round(weights["employee_band"] * 0.5)
            notes.append(f"{int(emp_num)} employees near band [basis: {emp_basis}]")

    min_rev = float(filters.get("min_revenue") or 0)
    max_rev = float(filters.get("max_revenue") or float("inf"))
    if rev_val is not None:
        rev_num = float(rev_val)
        rev_m = f"${rev_num / 1_000_000:.1f}M"
        if min_rev <= rev_num <= max_rev:
            score += weights["revenue_band"]
            notes.append(f"{rev_m} revenue [basis: {rev_basis}]")
        elif rev_num >= min_rev * 0.7:
            score += round(weights["revenue_band"] * 0.5)
            notes.append(f"{rev_m} revenue near band [basis: {rev_basis}]")

    bases = {rev_basis, emp_basis, *(f.get("basis") for f in facts if f.get("basis"))}
    if "filed" in bases and citations:
        score += weights["citation_basis"]
        notes.append(f"{len(citations)} primary filing source(s)")
    elif "observed" in bases and citations:
        score += round(weights["citation_basis"] * 0.75)
        notes.append(f"observed evidence ({len(citations)} source URL(s))")
    elif "estimate" in bases:
        score += round(weights["citation_basis"] * 0.35)
        notes.append("modeled estimate basis")

    pages_blob = " ".join(
        f"{p.get('title') or ''} {p.get('markdown') or ''}" for p in (pages_item or {}).get("pages") or []
    ).lower()
    combined_text = f"{record.get('summary') or ''} {pages_blob}".lower()

    pos_hits = [kw for kw in playbook.get("positive_keywords", []) if str(kw).lower() in combined_text]
    neg_hits = [kw for kw in playbook.get("negative_keywords", []) if str(kw).lower() in combined_text]
    if len(pos_hits) >= 3:
        score += weights["website_fit"]
    elif len(pos_hits) >= 1:
        score += round((weights["website_fit"] * len(pos_hits)) / 3)
    if pos_hits:
        notes.append(f"capabilities: {', '.join(pos_hits[:4])}")
    if neg_hits:
        score = max(0, score - len(neg_hits) * 15)
        notes.append(f"red flags: {', '.join(neg_hits)}")

    final_score = max(0, min(100, round(score)))
    thresholds = {"priority": 80, "qualified": 65, "watch": 45, **(playbook.get("verdict_thresholds") or {})}
    if final_score >= thresholds["priority"]:
        verdict = "priority"
    elif final_score >= thresholds["qualified"]:
        verdict = "qualified"
    elif final_score >= thresholds["watch"]:
        verdict = "watch"
    else:
        verdict = "pass"

    cite_suffix = f" Sources: {', '.join(citations[:2])}" if citations else ""
    return {
        "score": final_score,
        "verdict": verdict,
        "rationale": f"{'; '.join(notes)}.{cite_suffix}",
        "basis_summary": {
            "revenue_usd": rev_val,
            "revenue_basis": rev_basis,
            "employees": emp_val,
            "employees_basis": emp_basis,
        },
        "citations": citations,
    }


def run_pe_buybox_agent(
    *,
    playbook_path: str | Path = DEFAULT_PLAYBOOK,
    demo: bool = False,
    preview_only: bool = False,
    state: str | None = None,
    naics: list[str] | None = None,
    min_employees: int | None = None,
    max_employees: int | None = None,
    limit: int = 5,
    project_name: str | None = None,
    mode: str = "deterministic",
    unlock_owners: bool = False,
    max_usd: float | None = None,
    api_key: str | None = None,
    base_url: str | None = None,
    llm_api_key: str | None = None,
    llm_base_url: str | None = None,
) -> dict[str, Any]:
    if unlock_owners and max_usd is None and not demo and not preview_only:
        raise ValueError("Explicit --max-usd <cap> is required whenever --unlock-owners is enabled.")

    playbook = load_playbook(playbook_path)
    filters: dict[str, Any] = dict(playbook.get("default_filters") or {})
    if state:
        filters["state"] = state.strip().upper()
    if naics:
        filters["naics"] = naics
    if min_employees is not None:
        filters["min_employees"] = min_employees
    if max_employees is not None:
        filters["max_employees"] = max_employees

    client = DealportMiniClient(api_key=api_key, base_url=base_url)
    target_project = project_name or str(playbook["name"])

    if demo:
        mcp_preview = client.keyless_preview_companies(**filters)
        matching_count = int(mcp_preview.get("matching_count") or 0)
        sample = mcp_preview.get("sample") or []
        return {
            "status": "demo_keyless_mcp_preview",
            "mode": "demo",
            "playbook": playbook["name"],
            "mcp_endpoint": client.mcp_url,
            "filters": filters,
            "matching_count": matching_count,
            "tam_gate_passed": bool(mcp_preview.get("tam_gate_passed", matching_count >= 50)),
            "sample": sample,
            "crew_agents": build_buybox_crew_spec(unlock_owners=unlock_owners),
            "estimated_record_pass_usd": round(min(limit, matching_count) * 0.02, 2),
            "estimated_max_owner_pass_usd": round(min(limit, matching_count) * 0.09, 2),
            "spent_usd": 0.0,
            "setup_url": "https://app.dealport.com/connect?tab=keys",
        }

    if preview_only and not client.api_key:
        mcp_preview = client.keyless_preview_companies(**filters)
        return {
            "status": "preview_only",
            "playbook": playbook["name"],
            "filters": filters,
            "matching_count": int(mcp_preview.get("matching_count") or 0),
            "tam_gate_passed": bool(mcp_preview.get("tam_gate_passed", True)),
            "sample": mcp_preview.get("sample") or [],
            "spent_usd": 0.0,
        }

    budget = BudgetTracker(max_usd if max_usd is not None else (0.0 if preview_only else 1.0))
    preview = client.preview_companies(**filters)
    budget.record("preview_companies", float(preview.get("cost_usd") or 0.0))

    if preview_only:
        mc = int(preview.get("matching_count") or 0)
        return {
            "status": "preview_only",
            "playbook": playbook["name"],
            "filters": filters,
            "matching_count": mc,
            "tam_gate_passed": bool(preview.get("tam_gate_passed", True)),
            "sample": preview.get("sample") or [],
            "board_url": preview.get("board_url"),
            "estimated_record_pass_usd": round(min(limit, mc) * 0.02, 2),
            "estimated_max_owner_pass_usd": round(min(limit, mc) * 0.09, 2),
            "spent_usd": budget.spent_usd,
        }

    blocklist = BlocklistIndex(client.list_blocklist())
    budget.record("list_blocklist", 0.0)

    if mode in ("openai", "anthropic"):
        llm_run = run_multi_agent_buybox_pipeline(
            client,
            playbook=playbook,
            filters={**filters, "limit": limit},
            project_name=target_project,
            budget=budget,
            blocklist=blocklist,
            unlock_owners=unlock_owners,
            provider=mode,
            llm_api_key=llm_api_key,
            llm_base_url=llm_base_url,
        )
        return {
            "status": "completed_multi_agent",
            "mode": mode,
            "provider": llm_run["provider"],
            "playbook": playbook["name"],
            "project_name": target_project,
            "matching_count": preview.get("matching_count"),
            "turns": llm_run["turns"],
            "tool_calls_count": len(llm_run["tool_trace"]),
            "crew": llm_run["crew"],
            "candidates": (llm_run["final_output"] or {}).get("candidates") or [],
            "summary": (llm_run["final_output"] or {}).get("summary") or "",
            "spent_usd": budget.spent_usd,
            "max_usd": budget.max_usd,
            "ledger": budget.events,
        }

    budget.assert_can_afford(0.01, "search_companies")
    search_res = client.search_companies(**filters, limit=limit)
    raw_companies = search_res.get("data") or []
    search_cost = (
        float(search_res["cost_usd"])
        if isinstance(search_res.get("cost_usd"), (int, float))
        else round(len(raw_companies) * 0.01, 4)
    )
    budget.record("search_companies", search_cost, {"count": len(raw_companies)})

    excluded: list[dict[str, Any]] = []
    eligible: list[dict[str, Any]] = []
    for co in raw_companies:
        hit = blocklist.match(company_id=co.get("id"), domain=co.get("website"), name=co.get("name"))
        if hit:
            excluded.append({"company_id": co.get("id"), "name": co.get("name"), "reason": hit["reason"]})
        else:
            eligible.append(co)

    opened: list[dict[str, Any]] = []
    budget_halted = False
    for co in eligible:
        if not budget.can_afford(0.01):
            budget_halted = True
            break
        rec_res = client.get_record(co["id"])
        budget.record("get_record", float(rec_res.get("cost_usd") or 0.01), {"company_id": co["id"]})
        opened.append({"summary": co, "record": rec_res.get("data") or {}, "record_url": rec_res.get("record_url")})

    pages_by_id: dict[str, dict[str, Any]] = {}
    if opened and budget.can_afford(len(opened) * 0.01):
        pages_res = client.fetch_company_pages([item["summary"]["id"] for item in opened], ["/", "/about"])
        pages_cost = float(pages_res.get("cost_usd") or (pages_res.get("data") or {}).get("cost_usd") or 0.0)
        budget.record("fetch_company_pages", pages_cost, {"count": len(opened)})
        for page_item in (pages_res.get("data") or {}).get("items") or []:
            if page_item.get("company_id"):
                pages_by_id[str(page_item["company_id"])] = page_item

    candidates: list[dict[str, Any]] = []
    for entry in opened:
        summary = entry["summary"]
        rec = entry["record"]
        evaluation = score_candidate_with_playbook(
            summary, rec, pages_by_id.get(str(summary["id"])), playbook, filters
        )
        candidates.append(
            {
                "company_id": summary["id"],
                "name": rec.get("name") or summary.get("name"),
                "city": summary.get("city"),
                "state": summary.get("state"),
                "website": rec.get("website") or summary.get("website"),
                "record_url": entry["record_url"],
                **evaluation,
                "owner": None,
            }
        )

    candidates.sort(key=lambda c: c["score"], reverse=True)

    project_board_url = preview.get("board_url")
    if candidates:
        ann_res = client.annotate_companies(
            project_name=target_project,
            agent_label=f"python-pe-buybox/{playbook.get('id') or 'v4'}",
            items=[
                {
                    "company_id": c["company_id"],
                    "score": c["score"],
                    "verdict": c["verdict"],
                    "rationale": c["rationale"],
                }
                for c in candidates
            ],
        )
        budget.record("annotate_companies", float(ann_res.get("cost_usd") or 0.0))
        project_board_url = (ann_res.get("data") or {}).get("board_url") or project_board_url

    owners_unlocked = 0
    owner_misses = 0
    if unlock_owners:
        for cand in candidates:
            if cand["verdict"] not in ("priority", "qualified"):
                continue
            if not budget.can_afford(0.09):
                budget_halted = True
                break
            ow_res = client.find_owner(cand["company_id"])
            ow_cost = float(ow_res.get("cost_usd") or 0.0)
            budget.record("find_owner", ow_cost, {"company_id": cand["company_id"]})
            if ow_res.get("phone") or ow_res.get("email"):
                owners_unlocked += 1
            else:
                owner_misses += 1
            cand["owner"] = {
                "person": ow_res.get("person"),
                "phone": ow_res.get("phone"),
                "email": ow_res.get("email"),
                "sources": ow_res.get("sources") or [],
                "cost_usd": ow_cost,
            }

    return {
        "status": "completed",
        "mode": "deterministic",
        "playbook": playbook["name"],
        "project_name": target_project,
        "project_board_url": project_board_url,
        "matching_count": preview.get("matching_count"),
        "evaluated_count": len(candidates),
        "blocklist_excluded_count": len(excluded),
        "blocklist_excluded": excluded,
        "owners_unlocked_count": owners_unlocked,
        "owner_miss_count": owner_misses,
        "budget_halted": budget_halted,
        "spent_usd": budget.spent_usd,
        "max_usd": budget.max_usd,
        "candidates": candidates,
        "ledger": budget.events,
    }


def _render_human(result: dict[str, Any]) -> str:
    if result["status"] in ("demo_keyless_mcp_preview", "preview_only"):
        lines = [
            f"Dealport Buy-Box Preview ($0.00 {'keyless MCP demo' if result['status'] == 'demo_keyless_mcp_preview' else 'workspace preview'}): {result['playbook']}",
            f"Matching US Private Companies: {result['matching_count']}",
        ]
        for s in result.get("sample") or []:
            lines.append(
                f"  - {s.get('name')} ({s.get('city') or 'US'}, {s.get('state') or ''}) | staff: {s.get('employee_band') or 'n/a'} | rev: {s.get('revenue_band') or 'n/a'}"
            )
        if result["status"] == "demo_keyless_mcp_preview":
            lines.append(f"Next step: set DP_API_KEY ($5.00 free starting balance at {result['setup_url']}) to score Records and sync Projects.")
        return "\n".join(lines)

    lines = [
        f"Playbook: {result['playbook']} ({result['mode']} mode)",
        f"Project: {result['project_name']} | Universe: {result['matching_count']} | Spent: {format_usd(result['spent_usd'])} / {format_usd(result['max_usd'])}",
    ]
    for c in result.get("candidates") or []:
        lines.append(f"  [{c['score']}/100 {str(c['verdict']).upper()}] {c['name']} - {c.get('rationale') or ''}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Dealport V4 Python Multi-Agent PE & Search Fund Buy-Box Agent")
    parser.add_argument("--playbook", default=str(DEFAULT_PLAYBOOK), help="Path to Playbook JSON")
    parser.add_argument("--demo", action="store_true", help="Run $0.00 keyless MCP preview_companies demo with zero API key")
    parser.add_argument("--preview-only", action="store_true", help="Size buy-box for $0.00 without opening paid Records")
    parser.add_argument("--state", help="Two-letter US state override (e.g. OH, TX)")
    parser.add_argument("--naics", help="Comma-separated NAICS codes (e.g. 238220)")
    parser.add_argument("--min-employees", type=int, help="Minimum employee headcount")
    parser.add_argument("--max-employees", type=int, help="Maximum employee headcount")
    parser.add_argument("--limit", type=int, default=5, help="Max candidate Records to evaluate")
    parser.add_argument("--project", help="Target Dealport Project name")
    parser.add_argument("--mode", choices=["deterministic", "openai", "anthropic"], default="deterministic")
    parser.add_argument("--unlock-owners", action="store_true", help="Resolve verified human owners ($0.09 hit / $0.00 miss)")
    parser.add_argument("--max-usd", type=float, help="Explicit plain-USD budget ceiling")
    parser.add_argument("--api-key", help="Optional Dealport API key override")
    parser.add_argument("--base-url", help="Optional Dealport API base URL override")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output")
    args = parser.parse_args(argv)

    try:
        naics_list = [c.strip() for c in args.naics.split(",") if c.strip()] if args.naics else None
        result = run_pe_buybox_agent(
            playbook_path=args.playbook,
            demo=args.demo,
            preview_only=args.preview_only,
            state=args.state,
            naics=naics_list,
            min_employees=args.min_employees,
            max_employees=args.max_employees,
            limit=args.limit,
            project_name=args.project,
            mode=args.mode,
            unlock_owners=args.unlock_owners,
            max_usd=args.max_usd,
            api_key=args.api_key,
            base_url=args.base_url,
        )
        print(json.dumps(result, indent=2) if args.json else _render_human(result))
        return 0
    except DealportHttpError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 2 if err.is_insufficient_balance else 1
    except Exception as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
