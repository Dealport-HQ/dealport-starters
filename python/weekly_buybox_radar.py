#!/usr/bin/env python3
"""
Turnkey Weekly Buy-Box & `what_changed` Origination Digest Runner.

Powers `.github/workflows/scheduled-buybox-radar.yml` and standalone weekly cron jobs:
- If `DP_API_KEY` is not set (e.g. a freshly forked GitHub repository), gracefully runs
  keyless `$0.00` MCP `preview_companies` and writes a ready-to-read Markdown digest!
- When `DP_API_KEY` is set, executes Playbook candidate scoring (within `--max-usd`),
  pulls 7-day cited `what_changed` diffs ($0.00) across watched Project companies,
  writes a cited Markdown digest (`--out-md`), and optionally posts a Slack Block Kit card!
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from python.pe_buybox_agent import DEFAULT_PLAYBOOK, run_pe_buybox_agent  # noqa: E402
from python.shared import DealportHttpError, DealportMiniClient, format_usd  # noqa: E402


def render_weekly_digest_markdown(report: dict[str, Any]) -> str:
    mode_badge = (
        "Keyless `$0.00` MCP Preview (set `DP_API_KEY` secret for full scoring & Project diffs)"
        if report["mode"] == "demo"
        else f"Authenticated Run (Spent `{format_usd(report['spent_usd'])}` / `{format_usd(report['max_usd'])}` cap)"
    )
    lines = [
        f"# Dealport Weekly Buy-Box & Watch Digest: {report['project_name']}",
        "",
        f"- **Mode:** {mode_badge}",
        f"- **Playbook:** {report['playbook']}",
        f"- **Matching Buy-Box Universe (`$0.00`):** {report['matching_count']} US private companies",
        f"- **LMM Public-Filing Signals (`$0.00` `preview_market_records`):** {report.get('market_records_matching', 0)} primary records",
    ]

    if report["mode"] == "demo":
        lines.extend(
            [
                "",
                "## Sample Matching Companies (`$0.00` Keyless MCP)",
                "",
                "| Company | City / State | Industry | Employees | Revenue Band |",
                "| --- | --- | --- | --- | --- |",
            ]
        )
        for s in report.get("sample") or []:
            lines.append(
                f"| {s.get('name') or 'n/a'} | {s.get('city') or ''}, {s.get('state') or ''} | "
                f"{s.get('industry') or 'n/a'} | {s.get('employee_band') or 'n/a'} | {s.get('revenue_band') or 'n/a'} |"
            )
        lines.extend(
            [
                "",
                "### Enable Full Cited Scoring & 7-Day `what_changed` Diffs",
                "1. Create an API key (**`$5.00` free starting balance**) at `https://app.dealport.com/connect?tab=keys`.",
                "2. Add `DP_API_KEY` (and optional `SLACK_WEBHOOK_URL`) under **Settings -> Secrets and variables -> Actions**.",
            ]
        )
        return "\n".join(lines) + "\n"

    lines.extend(
        [
            f"- **Candidates Scored:** {len(report.get('candidates') or [])} (`blocklist` excluded: {report.get('blocklist_excluded_count', 0)})",
            f"- **7-Day Watched Company Changes (`$0.00`):** {len(report.get('watch_changes') or [])}",
            "",
            "## 1. Ranked Buy-Box Candidates",
            "",
            "| Score | Verdict | Company | Location | Cited Rationale | Verified Owner |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    )
    for c in report.get("candidates") or []:
        owner_obj = c.get("owner") or {}
        person_name = (owner_obj.get("person") or {}).get("name") or ""
        contact_info = owner_obj.get("email") or owner_obj.get("phone") or ""
        owner_col = f"{person_name} ({contact_info})" if (person_name and contact_info) else (person_name or "locked")
        lines.append(
            f"| **{c['score']}/100** | `{c['verdict']}` | {c['name']} | {c.get('city') or ''}, {c.get('state') or ''} | "
            f"{c.get('rationale') or ''} | {owner_col} |"
        )

    lines.extend(
        [
            "",
            f"## 2. Watched Project Changes (`what_changed`, past {report['watch_days']} days, `$0.00`)",
            "",
        ]
    )
    changes = report.get("watch_changes") or []
    if not changes:
        lines.append("_No leadership, license, or filing changes recorded in the past window._")
    else:
        lines.extend(
            [
                "| Company | Category | Summary | Basis | Primary Filing Source |",
                "| --- | --- | --- | --- | --- |",
            ]
        )
        for chg in changes:
            src = chg.get("source") or {}
            src_url = src.get("url") or chg.get("source_url") or ""
            src_name = src.get("name") or chg.get("source_name") or "Public Filing"
            cite = f"[{src_name}]({src_url})" if src_url else src_name
            lines.append(
                f"| {chg.get('company_name') or chg.get('name') or 'Watched Company'} | "
                f"`{chg.get('signal_category') or chg.get('kind') or 'filing'}` | "
                f"{chg.get('summary') or ''} | `{chg.get('basis') or 'filed'}` | {cite} |"
            )

    return "\n".join(lines) + "\n"


def post_weekly_digest_to_slack(webhook_url: str, report: dict[str, Any]) -> dict[str, Any]:
    header = f"Dealport Weekly Radar: {report['project_name']}"[:150]
    summary_lines = [
        f"*Playbook:* {report['playbook']} | *Universe:* {report['matching_count']} companies",
        f"*Mode:* `{report['mode']}` | *Spend:* {format_usd(report['spent_usd'])}",
    ]
    if report["mode"] != "demo":
        top = (report.get("candidates") or [])[:3]
        for c in top:
            summary_lines.append(f"• *[{c['score']}/100 {c['verdict'].upper()}]* {c['name']} - {c.get('rationale') or ''}")
        watch_cnt = len(report.get("watch_changes") or [])
        summary_lines.append(f"*7-Day Watched Changes ($0.00):* {watch_cnt} signal(s)")

    text_body = "\n".join(summary_lines)[:3000]
    payload = {
        "text": f"{header} ({report['matching_count']} matching companies)",
        "blocks": [
            {"type": "header", "text": {"type": "plain_text", "text": header, "emoji": True}},
            {"type": "section", "text": {"type": "mrkdwn", "text": text_body}},
        ],
    }
    req = urllib.request.Request(
        webhook_url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return {"delivered": True, "status": resp.status}


def run_weekly_buybox_radar(
    *,
    playbook_path: str | Path = DEFAULT_PLAYBOOK,
    demo: bool = False,
    state: str | None = None,
    naics: list[str] | None = None,
    limit: int = 5,
    project_name: str | None = None,
    project_id: str | None = None,
    watch_days: int = 7,
    unlock_owners: bool = False,
    max_usd: float = 0.30,
    out_md_path: str | Path | None = None,
    slack_webhook_url: str | None = None,
    api_key: str | None = None,
    base_url: str | None = None,
) -> dict[str, Any]:
    client = DealportMiniClient(api_key=api_key, base_url=base_url)
    use_demo = demo or not client.api_key

    if use_demo:
        demo_res = run_pe_buybox_agent(
            playbook_path=playbook_path,
            demo=True,
            state=state,
            naics=naics,
            limit=limit,
            project_name=project_name,
            base_url=base_url,
        )
        try:
            mkt_preview = client.keyless_preview_market_records(state=(state or "OH").strip().upper())
        except Exception:
            mkt_preview = {}
        report: dict[str, Any] = {
            "status": "completed_demo",
            "mode": "demo",
            "playbook": demo_res["playbook"],
            "project_name": project_name or demo_res["playbook"],
            "matching_count": demo_res["matching_count"],
            "market_records_matching": int(mkt_preview.get("total_matching") or mkt_preview.get("matching_count") or 0),
            "market_records_by_type": mkt_preview.get("by_record_type") or {},
            "sample": demo_res["sample"],
            "candidates": [],
            "watch_days": watch_days,
            "watch_changes": [],
            "spent_usd": 0.0,
            "max_usd": 0.0,
        }
    else:
        pe_res = run_pe_buybox_agent(
            playbook_path=playbook_path,
            state=state,
            naics=naics,
            limit=limit,
            project_name=project_name,
            unlock_owners=unlock_owners,
            max_usd=max_usd,
            api_key=client.api_key,
            base_url=client.base_url,
        )
        try:
            mkt_preview = client.preview_market_records(state=(state or "OH").strip().upper())
        except Exception:
            mkt_preview = {}
        diff_res = client.what_changed(days=watch_days, limit=50, project_id=project_id)
        diff_data = diff_res.get("data") or diff_res or {}
        watch_changes = (
            diff_data.get("changes")
            or diff_data.get("diffs")
            or diff_data.get("items")
            or []
        )
        report = {
            "status": "completed",
            "mode": "authenticated",
            "playbook": pe_res["playbook"],
            "project_name": pe_res["project_name"],
            "project_board_url": pe_res.get("project_board_url"),
            "matching_count": pe_res["matching_count"],
            "market_records_matching": int(mkt_preview.get("total_matching") or mkt_preview.get("matching_count") or 0),
            "market_records_by_type": mkt_preview.get("by_record_type") or {},
            "blocklist_excluded_count": pe_res["blocklist_excluded_count"],
            "candidates": pe_res["candidates"],
            "watch_days": watch_days,
            "watch_changes": watch_changes,
            "spent_usd": pe_res["spent_usd"],
            "max_usd": pe_res["max_usd"],
        }

    markdown = render_weekly_digest_markdown(report)
    report["markdown"] = markdown

    if out_md_path:
        Path(out_md_path).write_text(markdown, encoding="utf-8")

    summary_env_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_env_path:
        with Path(summary_env_path).open("a", encoding="utf-8") as sf:
            sf.write(markdown)

    webhook = slack_webhook_url or os.environ.get("SLACK_WEBHOOK_URL")
    report["slack_delivery"] = post_weekly_digest_to_slack(webhook, report) if webhook else None
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Dealport V4 Weekly Buy-Box & what_changed Digest Runner")
    parser.add_argument("--playbook", default=str(DEFAULT_PLAYBOOK), help="Path to Playbook JSON")
    parser.add_argument("--demo", action="store_true", help="Force keyless $0.00 MCP preview mode")
    parser.add_argument("--state", help="Two-letter US state override")
    parser.add_argument("--naics", help="Comma-separated NAICS codes")
    parser.add_argument("--limit", type=int, default=5, help="Max candidate Records to score")
    parser.add_argument("--project", help="Target Dealport Project name")
    parser.add_argument("--project-id", help="Optional Project UUID filter for what_changed")
    parser.add_argument("--days", type=int, default=7, help="Lookback window in days for what_changed ($0.00)")
    parser.add_argument("--unlock-owners", action="store_true", help="Unlock verified owners within --max-usd")
    parser.add_argument("--max-usd", type=float, default=0.30, help="Plain-USD spend cap (default: 0.30)")
    parser.add_argument("--out-md", help="Output Markdown digest path")
    parser.add_argument("--slack-webhook", help="Optional Slack incoming webhook URL")
    parser.add_argument("--api-key", help="Optional Dealport API key override")
    parser.add_argument("--base-url", help="Optional Dealport API base URL override")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output")
    args = parser.parse_args(argv)

    try:
        naics_list = [c.strip() for c in args.naics.split(",") if c.strip()] if args.naics else None
        report = run_weekly_buybox_radar(
            playbook_path=args.playbook,
            demo=args.demo,
            state=args.state,
            naics=naics_list,
            limit=args.limit,
            project_name=args.project,
            project_id=args.project_id,
            watch_days=args.days,
            unlock_owners=args.unlock_owners,
            max_usd=args.max_usd,
            out_md_path=args.out_md,
            slack_webhook_url=args.slack_webhook,
            api_key=args.api_key,
            base_url=args.base_url,
        )
        print(json.dumps(report, indent=2) if args.json else report["markdown"])
        return 0
    except DealportHttpError as err:
        print(f"Error: {err}", file=sys.stderr)
        return 2 if err.is_insufficient_balance else 1
    except Exception as err:
        print(f"Error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
