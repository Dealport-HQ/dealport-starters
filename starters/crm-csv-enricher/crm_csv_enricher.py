#!/usr/bin/env python3
"""
Dealport V4 Starter Kit 3 (Python 3.10+): Zero-Waste Territory & CRM CSV Matcher + Cited Enricher.
Zero external runtime dependencies.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import sys
import urllib.request
from pathlib import Path
from typing import Any

BATCH_SIZE = 250
DEFAULT_INPUT = Path(__file__).resolve().parent / "examples" / "sample-targets.csv"


def resolve_credentials() -> tuple[str, str]:
    api_key = os.environ.get("DP_API_KEY", "").strip()
    base_url = os.environ.get("DP_API_URL", "https://app.dealport.com").strip().rstrip("/")
    cred_path = Path(os.environ.get("DP_CONFIG_DIR", Path.home() / ".config" / "dealport")) / "credentials.json"
    if not api_key and cred_path.exists():
        try:
            saved = json.loads(cred_path.read_text(encoding="utf-8"))
            api_key = str(saved.get("apiKey", "")).strip()
        except Exception:
            pass
    return api_key, base_url


def api_request(base_url: str, api_key: str, path: str, method: str = "GET", body: dict[str, Any] | None = None) -> dict[str, Any]:
    headers = {"Accept": "application/json", "Authorization": f"Bearer {api_key}", "User-Agent": "dealport-starters-py/0.1.5"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Dealport V4 CRM CSV Matcher + Cited Enricher (Python)")
    parser.add_argument("--input", default=str(DEFAULT_INPUT), help="Input CSV path")
    parser.add_argument("--output", default="enriched-output.csv", help="Output CSV path")
    parser.add_argument("--project", default="CRM Territory Sync", help="Target Dealport Project")
    parser.add_argument("--enrich-records", action="store_true", help="Enrich Dealport Records ($0.01/record)")
    parser.add_argument("--enrich-owners", action="store_true", help="Enrich verified owners ($0.09 hit / $0.00 miss)")
    parser.add_argument("--max-usd", type=float, help="Required USD spend cap for paid enrichment")
    parser.add_argument("--json", action="store_true", help="Output structured JSON")
    args = parser.parse_args()

    if (args.enrich_records or args.enrich_owners) and args.max_usd is None:
        print("Error: --max-usd <cap> is required when --enrich-records or --enrich-owners is set.", file=sys.stderr)
        return 1

    api_key, base_url = resolve_credentials()
    if not api_key:
        print("Error: Set DP_API_KEY ($5.00 free balance at https://app.dealport.com/connect?tab=keys).", file=sys.stderr)
        return 1

    with Path(args.input).open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        fieldnames = list(reader.fieldnames or [])
        rows = list(reader)

    blocklist = api_request(base_url, api_key, "/api/v1/blocklist").get("data", {}).get("entries", [])
    blocked_domains = {str(e.get("domain", "")).lower() for e in blocklist if e.get("domain")}
    blocked_ids = {str(e.get("company_id", "")).lower() for e in blocklist if e.get("company_id")}

    match_results: list[dict[str, Any]] = []
    for i in range(0, len(rows), BATCH_SIZE):
        chunk = rows[i : i + BATCH_SIZE]
        items = [
            {
                "external_id": r.get("external_id") or f"row_{i + idx + 1}",
                "name": r.get("company_name") or r.get("name"),
                "domain": r.get("domain") or r.get("website"),
                "city": r.get("city"),
                "state": r.get("state"),
            }
            for idx, r in enumerate(chunk)
        ]
        res = api_request(base_url, api_key, "/api/v1/companies/match", method="POST", body={"items": items, "watch": False})
        match_results.extend(res.get("data", {}).get("results", []))

    spent_usd = 0.0
    annotations = []
    for idx, row in enumerate(rows):
        m = match_results[idx] if idx < len(match_results) else {"matched": False}
        cid = m.get("company_id") or ""
        dom = str(m.get("domain") or row.get("domain") or "").lower()
        is_blocked = bool(cid.lower() in blocked_ids or (dom and dom in blocked_domains))
        row["dealport_matched"] = str(bool(m.get("matched") and cid))
        row["dealport_company_id"] = cid
        row["dealport_blocklisted"] = str(is_blocked)
        row["dealport_revenue_usd"] = ""
        row["dealport_revenue_basis"] = ""
        row["dealport_owner_name"] = (m.get("cached_owner") or {}).get("name", "")
        row["dealport_owner_phone"] = row.get("existing_phone", "")
        row["dealport_owner_email"] = row.get("existing_email", "")

        if m.get("matched") and cid and not is_blocked:
            if args.enrich_records and args.max_usd is not None and spent_usd + 0.01 <= args.max_usd:
                rec_res = api_request(base_url, api_key, f"/api/v1/records/{cid}")
                spent_usd = round(spent_usd + float(rec_res.get("cost_usd", 0.01)), 4)
                for fact in rec_res.get("data", {}).get("facts", []):
                    if fact.get("kind") == "revenue":
                        row["dealport_revenue_usd"] = str(fact.get("value", ""))
                        row["dealport_revenue_basis"] = str(fact.get("basis", ""))
            if args.enrich_owners and args.max_usd is not None and not (row["dealport_owner_phone"] and row["dealport_owner_email"]):
                if spent_usd + 0.09 <= args.max_usd:
                    ow = api_request(base_url, api_key, "/api/v1/owners", method="POST", body={"company_id": cid})
                    spent_usd = round(spent_usd + float(ow.get("cost_usd", 0.0)), 4)
                    if ow.get("person"):
                        row["dealport_owner_name"] = ow["person"].get("name", "")
                    row["dealport_owner_phone"] = ow.get("phone") or row["dealport_owner_phone"]
                    row["dealport_owner_email"] = ow.get("email") or row["dealport_owner_email"]
            annotations.append({"company_id": cid, "verdict": "qualified", "rationale": "Synced via crm_csv_enricher.py"})

    if annotations:
        api_request(base_url, api_key, "/api/v1/annotations", method="POST", body={"project_name": args.project, "items": annotations[:100]})

    out_cols = fieldnames + [
        c
        for c in [
            "dealport_matched",
            "dealport_company_id",
            "dealport_blocklisted",
            "dealport_revenue_usd",
            "dealport_revenue_basis",
            "dealport_owner_name",
            "dealport_owner_phone",
            "dealport_owner_email",
        ]
        if c not in fieldnames
    ]
    with Path(args.output).open("w", encoding="utf-8", newline="") as out_f:
        writer = csv.DictWriter(out_f, fieldnames=out_cols)
        writer.writeheader()
        writer.writerows(rows)

    summary = {"total_rows": len(rows), "matched": sum(1 for r in rows if r["dealport_matched"] == "True"), "spent_usd": spent_usd, "output": args.output}
    print(json.dumps(summary, indent=2) if args.json else f"Matched {summary['matched']}/{summary['total_rows']} rows. Spent ${spent_usd:.2f} -> {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
