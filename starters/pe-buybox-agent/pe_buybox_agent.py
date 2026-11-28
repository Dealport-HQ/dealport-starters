#!/usr/bin/env python3
"""
Dealport V4 Starter Kit 1 (Python 3.10+): Off-Market PE & Search Fund Buy-Box Sourcing Agent.
Zero external runtime dependencies (uses official `dealport` Python SDK if installed, or stdlib urllib).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_PLAYBOOK = Path(__file__).resolve().parent / "playbooks" / "commercial-hvac.json"


def resolve_credentials() -> tuple[str, str]:
    api_key = os.environ.get("DP_API_KEY", "").strip()
    base_url = os.environ.get("DP_API_URL", "https://app.dealport.com").strip().rstrip("/")
    cred_path = Path(os.environ.get("DP_CONFIG_DIR", Path.home() / ".config" / "dealport")) / "credentials.json"
    if not api_key and cred_path.exists():
        try:
            saved = json.loads(cred_path.read_text(encoding="utf-8"))
            api_key = str(saved.get("apiKey", "")).strip()
            if saved.get("baseUrl") and "DP_API_URL" not in os.environ:
                base_url = str(saved["baseUrl"]).strip().rstrip("/")
        except Exception:
            pass
    return api_key, base_url


def api_request(base_url: str, api_key: str, path: str, method: str = "GET", body: dict[str, Any] | None = None) -> dict[str, Any]:
    headers = {"Accept": "application/json", "User-Agent": "dealport-starters-py/0.1.5"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Dealport V4 PE & Search Fund Buy-Box Agent (Python)")
    parser.add_argument("--playbook", default=str(DEFAULT_PLAYBOOK), help="Path to Playbook JSON")
    parser.add_argument("--preview-only", action="store_true", help="Size buy-box for $0.00 without paid steps")
    parser.add_argument("--state", help="Two-letter US state override")
    parser.add_argument("--naics", help="Comma-separated NAICS codes")
    parser.add_argument("--limit", type=int, default=5, help="Max candidate Records to score")
    parser.add_argument("--project", help="Target Dealport Project name")
    parser.add_argument("--unlock-owners", action="store_true", help="Resolve verified human owners ($0.09 hit / $0.00 miss)")
    parser.add_argument("--max-usd", type=float, help="Explicit USD spend cap")
    parser.add_argument("--json", action="store_true", help="Output structured JSON")
    args = parser.parse_args()

    if args.unlock_owners and args.max_usd is None:
        print("Error: --max-usd <cap> is required when --unlock-owners is passed.", file=sys.stderr)
        return 1

    playbook = json.loads(Path(args.playbook).read_text(encoding="utf-8"))
    filters: dict[str, Any] = dict(playbook.get("default_filters", {}))
    if args.state:
        filters["state"] = args.state.upper()
    if args.naics:
        filters["naics"] = [c.strip() for c in args.naics.split(",") if c.strip()]

    api_key, base_url = resolve_credentials()
    if not api_key:
        if args.preview_only:
            health = api_request(base_url, "", "/api/v1/health")
            payload = {
                "status": "auth_required_for_workspace_preview",
                "cost_usd": 0,
                "health_status": health.get("status"),
                "setup_url": "https://app.dealport.com/connect?tab=keys",
            }
            print(json.dumps(payload, indent=2) if args.json else f"Dealport online ($0.00). Set DP_API_KEY at {payload['setup_url']}")
            return 0
        print("Error: Missing DP_API_KEY. Create one ($5.00 free balance) at https://app.dealport.com/connect?tab=keys", file=sys.stderr)
        return 1

    preview = api_request(base_url, api_key, "/api/v1/companies/preview", method="POST", body=filters)
    if args.preview_only:
        out = {
            "status": "preview_only",
            "matching_count": preview.get("matching_count"),
            "sample": preview.get("sample", []),
            "cost_usd": 0,
            "board_url": preview.get("board_url"),
        }
        print(json.dumps(out, indent=2) if args.json else f"Matching companies ($0.00): {out['matching_count']}")
        return 0

    max_usd = args.max_usd if args.max_usd is not None else 1.0
    spent_usd = 0.0

    blocklist = api_request(base_url, api_key, "/api/v1/blocklist").get("data", {}).get("entries", [])
    blocked_ids = {str(e.get("company_id", "")).lower() for e in blocklist if e.get("company_id")}
    blocked_domains = {str(e.get("domain", "")).lower() for e in blocklist if e.get("domain")}

    qs_params: dict[str, str] = {"limit": str(args.limit)}
    for k, v in filters.items():
        if isinstance(v, bool) and v:
            qs_params[k] = "1"
        elif isinstance(v, list):
            qs_params[k] = ",".join(str(x) for x in v)
        elif v is not None:
            qs_params[k] = str(v)

    companies = api_request(base_url, api_key, f"/api/v1/companies?{urllib.parse.urlencode(qs_params)}").get("data", [])
    spent_usd = round(spent_usd + len(companies) * 0.01, 4)

    candidates = []
    for co in companies:
        dom = str(co.get("website") or "").lower().replace("https://", "").replace("http://", "").split("/")[0]
        if str(co.get("id", "")).lower() in blocked_ids or (dom and dom in blocked_domains):
            continue
        if spent_usd + 0.01 > max_usd:
            break
        rec_res = api_request(base_url, api_key, f"/api/v1/records/{co['id']}")
        spent_usd = round(spent_usd + float(rec_res.get("cost_usd", 0.01)), 4)
        rec = rec_res.get("data", {})
        citations = [s.get("url") for s in rec.get("sources", []) if s.get("url")]
        score = 85 if any(f.get("basis") == "filed" for f in rec.get("facts", [])) else 70
        verdict = "priority" if score >= 80 else "qualified"
        owner = None
        if args.unlock_owners and spent_usd + 0.09 <= max_usd:
            owner_res = api_request(base_url, api_key, "/api/v1/owners", method="POST", body={"company_id": co["id"]})
            spent_usd = round(spent_usd + float(owner_res.get("cost_usd", 0.0)), 4)
            owner = {"person": owner_res.get("person"), "phone": owner_res.get("phone"), "email": owner_res.get("email")}
        candidates.append(
            {
                "company_id": co["id"],
                "name": rec.get("name") or co.get("name"),
                "score": score,
                "verdict": verdict,
                "rationale": f"Evaluated against {playbook['name']}. Sources: {', '.join(citations[:2])}",
                "owner": owner,
            }
        )

    if candidates:
        api_request(
            base_url,
            api_key,
            "/api/v1/annotations",
            method="POST",
            body={
                "project_name": args.project or playbook["name"],
                "items": [
                    {"company_id": c["company_id"], "score": c["score"], "verdict": c["verdict"], "rationale": c["rationale"]}
                    for c in candidates
                ],
            },
        )

    summary = {"status": "completed", "spent_usd": spent_usd, "max_usd": max_usd, "candidates": candidates}
    print(json.dumps(summary, indent=2) if args.json else f"Scored {len(candidates)} candidate(s). Spent ${spent_usd:.2f}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
