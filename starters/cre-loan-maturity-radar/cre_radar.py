#!/usr/bin/env python3
"""
Dealport V4 Starter Kit 2 (Python 3.10+): CRE Loan-Maturity & 50-State Parcel Owner Radar.
Zero external runtime dependencies.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
import sys
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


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
    with urllib.request.urlopen(req, timeout=90) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Dealport V4 CRE Loan-Maturity & 50-State Parcel Owner Radar (Python)")
    parser.add_argument("--borough", help="NYC borough code: MN, BK, QN, BX, SI")
    parser.add_argument("--min-units", type=int, help="Minimum residential units")
    parser.add_argument("--loan-due-by", type=int, help="Loan maturity year upper bound")
    parser.add_argument("--loan-holder", help="agency, cmbs, or bank")
    parser.add_argument("--address", help="50-state US street address")
    parser.add_argument("--state", help="Two-letter US state for --address")
    parser.add_argument("--project", default="CRE Loan Maturity Radar", help="Target Dealport Project")
    parser.add_argument("--confirm-max-usd", type=float, help="Explicit USD cap before resolving owners or LLCs")
    parser.add_argument("--out-csv", help="Optional CSV output path")
    parser.add_argument("--json", action="store_true", help="Output structured JSON")
    args = parser.parse_args()

    api_key, base_url = resolve_credentials()
    if not api_key:
        print("Error: Set DP_API_KEY ($5.00 free balance at https://app.dealport.com/connect?tab=keys).", file=sys.stderr)
        return 1

    rows: list[dict[str, Any]] = []
    bbls: list[str] = []

    if args.borough:
        qs: dict[str, str] = {"borough": args.borough.upper()}
        if args.min_units is not None:
            qs["min_units"] = str(args.min_units)
        if args.loan_due_by is not None:
            qs["loan_due_by"] = str(args.loan_due_by)
        if args.loan_holder:
            qs["loan_holder"] = args.loan_holder
        buildings = api_request(base_url, api_key, f"/api/v1/buildings?{urllib.parse.urlencode(qs)}").get("data", [])
        for b in buildings:
            bbls.append(b["bbl"])
            rows.append(
                {
                    "identifier": b["bbl"],
                    "address": b.get("address", ""),
                    "state": "NY",
                    "owner_of_record": b.get("owner_of_record", ""),
                    "principal_name": "",
                    "principal_phone": "",
                    "principal_email": "",
                }
            )

    if args.address:
        parcel = api_request(
            base_url,
            api_key,
            "/api/v1/properties/lookup",
            method="POST",
            body={"address": args.address, **({"state": args.state} if args.state else {})},
        )
        if parcel.get("found"):
            rows.append(
                {
                    "identifier": parcel.get("parcel_key") or args.address,
                    "address": parcel.get("address") or args.address,
                    "state": parcel.get("state") or args.state or "",
                    "owner_of_record": parcel.get("owner_name", ""),
                    "principal_name": "",
                    "principal_phone": "",
                    "principal_email": "",
                }
            )

    quote = None
    owner_spent = 0.0
    if bbls:
        quote = api_request(base_url, api_key, "/api/v1/buildings/owners", method="POST", body={"bbls": bbls, "project_name": args.project}).get("data")
        if args.confirm_max_usd is not None and quote:
            needed = float(quote.get("total_usd", 0.0))
            if needed > args.confirm_max_usd:
                print(f"Error: Quote ${needed:.2f} exceeds --confirm-max-usd ${args.confirm_max_usd:.2f}", file=sys.stderr)
                return 1
            confirmed = api_request(
                base_url,
                api_key,
                "/api/v1/buildings/owners",
                method="POST",
                body={"bbls": bbls, "project_name": args.project, "confirm_max_usd": args.confirm_max_usd},
            )
            owner_spent = round(owner_spent + float(confirmed.get("cost_usd", needed)), 4)

    if args.confirm_max_usd is not None:
        for r in rows:
            if r["owner_of_record"] and owner_spent + 0.09 <= args.confirm_max_usd:
                unmasked = api_request(
                    base_url,
                    api_key,
                    "/api/v1/owners/resolve",
                    method="POST",
                    body={"llc_name": r["owner_of_record"], "state": r["state"] or "NY"},
                )
                owner_spent = round(owner_spent + float(unmasked.get("cost_usd", 0.0)), 4)
                person = unmasked.get("person") or {}
                r["principal_name"] = person.get("name", "")
                r["principal_phone"] = unmasked.get("phone") or ""
                r["principal_email"] = unmasked.get("email") or ""

    if args.out_csv:
        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=["identifier", "address", "state", "owner_of_record", "principal_name", "principal_phone", "principal_email"])
        writer.writeheader()
        writer.writerows(rows)
        Path(args.out_csv).write_text(buf.getvalue(), encoding="utf-8")

    payload = {"quote": quote, "owner_spent_usd": owner_spent, "rows": rows}
    print(json.dumps(payload, indent=2) if args.json else f"Analyzed {len(rows)} propert(ies). Owner spend: ${owner_spent:.2f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
