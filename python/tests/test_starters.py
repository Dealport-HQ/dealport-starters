"""
Deterministic E2E lifecycle test suite for `python/` Dealport V4 starters.
Discovered and executed automatically via `python3 -m unittest`.
"""

from __future__ import annotations

import csv
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from python import (  # noqa: E402
    BlocklistIndex,
    BudgetTracker,
    DealportMiniClient,
    build_anthropic_tools,
    build_buybox_crew_spec,
    build_crewai_tools,
    build_langchain_tools,
    build_openai_tools,
    run_founder_succession_site_screener,
    run_llc_parcel_unmasker,
    summarize_site_intelligence,
)
from python.cre_maturity_radar import run_cre_maturity_radar  # noqa: E402
from python.crm_csv_enricher import MATCH_BATCH_SIZE, run_crm_csv_enricher  # noqa: E402
from python.pe_buybox_agent import run_pe_buybox_agent  # noqa: E402
from python.weekly_buybox_radar import run_weekly_buybox_radar  # noqa: E402

UUID_BUCKEYE = "11111111-2222-3333-4444-555555555555"
UUID_RIVERFRONT = "22222222-3333-4444-5555-666666666666"
UUID_BLOCKED = "33333333-4444-5555-6666-777777777777"
UUID_GREATLAKES = "44444444-5555-6666-7777-888888888888"
UUID_PROJECT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


class _MockDealportState:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.slack_payloads: list[dict[str, Any]] = []
        self.openai_turn = 0
        self.anthropic_turn = 0


def _make_handler(state: _MockDealportState) -> type[BaseHTTPRequestHandler]:
    class MockHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _send_sse(self, payload: dict[str, Any]) -> None:
            raw = f"event: message\ndata: {json.dumps(payload)}\n\n".encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_body(self) -> Any:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return None
            raw = self.rfile.read(length).decode("utf-8")
            try:
                return json.loads(raw)
            except Exception:
                return raw

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            qs = {k: v[0] for k, v in parse_qs(parsed.query).items()}
            auth = self.headers.get("Authorization") or ""
            state.requests.append({"method": "GET", "pathname": parsed.path, "query": qs, "auth": auth})

            if parsed.path == "/api/v1/health":
                self._send_json(200, {"status": "ready", "service": "web"})
                return

            if not auth.startswith("Bearer dp_"):
                self._send_json(401, {"error": "unauthorized", "message": "Missing Bearer dp_ token"})
                return
            if auth == "Bearer dp_depleted_test":
                self._send_json(402, {"error": "insufficient_balance", "message": "Top up balance."})
                return

            if parsed.path == "/api/v1/blocklist":
                self._send_json(
                    200,
                    {
                        "data": {
                            "active_count": 2,
                            "entries": [
                                {
                                    "block_id": "blk_1",
                                    "domain": "excluded-portfolio.example.com",
                                    "company_name": "Excluded Portfolio Corp",
                                    "company_id": UUID_BLOCKED,
                                    "reason": "portfolio",
                                },
                                {
                                    "block_id": "blk_2",
                                    "domain": None,
                                    "company_name": "EXCLUDED NDA HOLDINGS LLC",
                                    "company_id": None,
                                    "reason": "nda",
                                },
                            ],
                        }
                    },
                )
                return

            if parsed.path == "/api/v1/companies/preview":
                has_succession = "founded_before" in qs
                self._send_json(
                    200,
                    {
                        "matching_count": 24 if has_succession else 842,
                        "tam_gate_passed": not has_succession,
                        "sample": [{"id": UUID_BUCKEYE, "name": "Buckeye Climate Control LLC", "city": "Columbus", "state": qs.get("state") or "OH", "independent": True}],
                        "cost_usd": 0,
                        "board_url": "https://app.dealport.com/find?state=OH",
                    },
                )
                return

            if parsed.path == "/api/v1/companies":
                limit = int(qs.get("limit") or 10)
                rows = [
                    {
                        "id": UUID_BUCKEYE,
                        "name": "Buckeye Climate Control LLC",
                        "city": "Columbus",
                        "state": qs.get("state") or "OH",
                        "website": "buckeyeclimate.example.com",
                        "revenue": {"value": 6200000, "basis": "filed"},
                        "employees": {"value": 38, "basis": "filed"},
                        "portfolio": None,
                    },
                    {
                        "id": UUID_RIVERFRONT,
                        "name": "Riverfront Industrial Services LLC",
                        "city": "Cincinnati",
                        "state": qs.get("state") or "OH",
                        "website": "missowner.example.com",
                        "revenue": {"value": 4100000, "basis": "observed"},
                        "employees": {"value": 22, "basis": "observed"},
                        "portfolio": None,
                    },
                    {
                        "id": UUID_BLOCKED,
                        "name": "Excluded Portfolio Corp",
                        "city": "Toledo",
                        "state": "OH",
                        "website": "excluded-portfolio.example.com",
                        "revenue": {"value": 9000000, "basis": "filed"},
                        "employees": {"value": 55, "basis": "filed"},
                        "portfolio": None,
                    },
                ]
                self._send_json(200, {"data": rows[:limit], "next_cursor": None})
                return

            if parsed.path == "/api/v1/records":
                if qs.get("preview") == "1":
                    rec_t = qs.get("record_type") or ""
                    if rec_t == "hiring_signal":
                        self._send_json(
                            200,
                            {
                                "total_matching": 11,
                                "by_record_type": {"hiring_signal": 11},
                                "sample": [
                                    {
                                        "id": "rec_hir_oh_001",
                                        "record_type": "hiring_signal",
                                        "subtype": "executive_succession_hire",
                                        "entity_name": "BUCKEYE CLIMATE CONTROL LLC",
                                        "state": "OH",
                                        "filed_on": "2026-11-20",
                                        "title": "CFO & VP Operations Succession Search - BUCKEYE CLIMATE CONTROL LLC",
                                    }
                                ],
                                "cost_usd": 0,
                            },
                        )
                        return
                    if rec_t == "news_signal":
                        self._send_json(
                            200,
                            {
                                "total_matching": 205,
                                "by_record_type": {"news_signal": 205},
                                "sample": [
                                    {
                                        "id": "rec_nws_oh_001",
                                        "record_type": "news_signal",
                                        "subtype": "eda_expansion_announcement",
                                        "entity_name": "GENT MACHINE CO",
                                        "state": "OH",
                                        "filed_on": "2026-11-22",
                                        "title": "48,000 Sqft Precision Machining Plant Modernization - GENT MACHINE CO",
                                    }
                                ],
                                "cost_usd": 0,
                            },
                        )
                        return
                    self._send_json(
                        200,
                        {
                            "total_matching": 152,
                            "by_record_type": {
                                "contract": 46,
                                "manifest": 54,
                                "permit": 14,
                                "filing": 28,
                                "tax_document": 5,
                            },
                            "sample": [
                                {
                                    "id": "rec_con_oh_001",
                                    "record_type": qs.get("record_type") or "contract",
                                    "subtype": "federal_prime_contract",
                                    "entity_name": "BUCKEYE CLIMATE CONTROL LLC",
                                    "city": "Columbus",
                                    "state": qs.get("state") or "OH",
                                    "filed_on": "2026-11-01",
                                    "title": "Federal Contract 36C25027N0143 - BUCKEYE CLIMATE CONTROL LLC",
                                    "amount_band_usd": "$500K-$2.5M",
                                    "linked_company_id": UUID_BUCKEYE,
                                }
                            ],
                            "cost_usd": 0,
                        },
                    )
                    return

                limit = int(qs.get("limit") or 5)
                all_recs = [
                    {
                        "id": "rec_con_oh_001",
                        "record_type": qs.get("record_type") or "contract",
                        "subtype": "federal_prime_contract",
                        "company_id": UUID_BUCKEYE,
                        "entity_name": "BUCKEYE CLIMATE CONTROL LLC",
                        "domain": "buckeyeclimate.example.com",
                        "street": "500 W Broad St",
                        "city": "Columbus",
                        "state": qs.get("state") or "OH",
                        "zip": "43215",
                        "amount_usd": 1450000,
                        "filed_on": "2026-11-01",
                        "title": "Federal Chiller Maintenance Contract 36C25027N0143",
                        "source_url": "https://www.usaspending.gov/award/CONT_AWD_36C25027N0143",
                    },
                    {
                        "id": "rec_man_oh_002",
                        "record_type": "manifest",
                        "subtype": "import_bill_of_lading",
                        "company_id": UUID_RIVERFRONT,
                        "entity_name": "DALLAS FLEX INDUSTRIAL PARTNERS LLC",
                        "domain": "missowner.example.com",
                        "street": "1400 Industrial Pkwy",
                        "city": "Cleveland",
                        "state": qs.get("state") or "OH",
                        "zip": "44135",
                        "amount_usd": 320000,
                        "filed_on": "2026-10-18",
                        "title": "Industrial Heat Exchanger Import Manifest #CLE-88912",
                        "source_url": "https://manifests.cbp-records.example.com/bol/CLE-88912",
                    },
                    {
                        "id": "rec_fil_blk_003",
                        "record_type": "filing",
                        "subtype": "ucc_lien",
                        "company_id": UUID_BLOCKED,
                        "entity_name": "Excluded Portfolio Corp",
                        "domain": "excluded-portfolio.example.com",
                        "street": "100 Blocked Ave",
                        "city": "Toledo",
                        "state": "OH",
                        "zip": "43604",
                        "amount_usd": 900000,
                        "filed_on": "2026-10-05",
                        "title": "Equipment UCC-1 Financing Statement",
                        "source_url": "https://businesssearch.ohiosos.gov/ucc-blocked",
                    },
                ]
                sliced = all_recs[:limit]
                self._send_json(200, {"data": sliced, "cost_usd": round(len(sliced) * 0.01, 2)})
                return

            if parsed.path.startswith("/api/v1/records/"):
                rec_id = parsed.path[len("/api/v1/records/") :]
                include_site = qs.get("include_site") == "1"
                basis = "observed" if rec_id == UUID_RIVERFRONT else "filed"
                rev = 4100000 if rec_id == UUID_RIVERFRONT else 6200000
                emp = 22 if rec_id == UUID_RIVERFRONT else 38
                src_url = (
                    "https://elicense.ohio.example.com/mech-4412"
                    if rec_id == UUID_RIVERFRONT
                    else "https://businesssearch.ohiosos.gov/example-1001"
                )
                addr_obj = (
                    {"street": "1400 Industrial Pkwy", "city": "Cleveland", "state": "OH", "zip": "44135"}
                    if rec_id == UUID_RIVERFRONT
                    else {"street": "500 W Broad St", "city": "Columbus", "state": "OH", "zip": "43215"}
                )
                site_payload = (
                    {
                        "site_intelligence": {
                            "scope": "point_measurement",
                            "elevation_m": 242,
                            "facility_footprint_sqft": 48000,
                            "building_height_m": 9.4,
                            "building_floors": 1,
                            "building_class": "industrial",
                            "in_floodplain": False,
                            "flood_zone": "X",
                            "nearest_substation_m": 620,
                            "nearest_substation_kv": 138,
                            "water_service": True,
                            "sewer_service": True,
                            "in_opportunity_zone": False,
                            "nearest_superfund_m": 3400,
                            "nearest_brownfield_m": 1850,
                            "open_lust_1km_count": 0,
                            "measurements": {
                                "usgs_elevation_m": {
                                    "value": 242,
                                    "unit": "m",
                                    "status": "ok",
                                    "source_url": "https://epqs.nationalmap.gov/v1/json",
                                },
                                "nfhl_flood_zone": {
                                    "value": "X",
                                    "unit": None,
                                    "status": "ok",
                                    "source_url": "https://hazards.fema.gov/gis/nfhl/rest/services",
                                },
                            },
                        }
                    }
                    if include_site
                    else {}
                )
                self._send_json(
                    200,
                    {
                        "data": {
                            "id": rec_id,
                            "kind": "company",
                            "name": (
                                "Riverfront Industrial Services LLC"
                                if rec_id == UUID_RIVERFRONT
                                else ("Great Lakes Mechanical Services" if rec_id == UUID_GREATLAKES else "Buckeye Climate Control LLC")
                            ),
                            "summary": "Commercial HVAC contractor with preventative maintenance service agreement coverage, chiller, and boiler maintenance.",
                            "website": "https://buckeyeclimate.example.com",
                            "address": addr_obj,
                            **site_payload,
                            "facts": [
                                {"kind": "revenue", "value": rev, "basis": basis, "source": {"name": "State Filing", "url": src_url}},
                                {"kind": "employees", "value": emp, "basis": basis, "source": {"name": "State Filing", "url": src_url}},
                            ],
                            "sources": [{"name": "Ohio SOS", "url": src_url}],
                        },
                        "cost_usd": 0.01,
                        "record_url": f"https://app.dealport.com/companies/{rec_id}",
                    },
                )
                return

            if parsed.path == "/api/v1/buildings":
                self._send_json(
                    200,
                    {
                        "data": [
                            {
                                "bbl": "3012340056",
                                "borough": qs.get("borough") or "BK",
                                "address": "412 Atlantic Avenue",
                                "owner_of_record": "ATLANTIC AVENUE REALTY LLC",
                                "residential_units": 36,
                                "loan": {"holder_type": "bank", "estimated_due_year": 2027},
                            },
                            {
                                "bbl": "3099990001",
                                "borough": qs.get("borough") or "BK",
                                "address": "88 Restricted Plaza",
                                "owner_of_record": "EXCLUDED NDA HOLDINGS LLC",
                                "residential_units": 44,
                                "loan": {"holder_type": "bank", "estimated_due_year": 2027},
                            },
                        ]
                    },
                )
                return

            if parsed.path == "/api/v1/watch":
                self._send_json(
                    200,
                    {
                        "data": {
                            "days": int(qs.get("days") or 7),
                            "changes": [
                                {
                                    "company_id": UUID_BUCKEYE,
                                    "company_name": "Buckeye Climate Control LLC",
                                    "signal_category": "leadership",
                                    "summary": "Statutory President updated in annual filing.",
                                    "basis": "filed",
                                    "source": {"name": "Ohio SOS", "url": "https://businesssearch.ohiosos.gov/example-1001"},
                                }
                            ],
                        },
                        "cost_usd": 0,
                    },
                )
                return

            self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            body = self._read_body()
            auth = self.headers.get("Authorization") or ""

            if parsed.path == "/__slack_webhook":
                state.slack_payloads.append(body)
                self._send_json(200, {"ok": True})
                return

            if parsed.path == "/v1/chat/completions":
                state.openai_turn += 1
                if state.openai_turn == 1:
                    self._send_json(
                        200,
                        {
                            "choices": [
                                {
                                    "message": {
                                        "role": "assistant",
                                        "content": None,
                                        "tool_calls": [
                                            {
                                                "id": "call_1",
                                                "type": "function",
                                                "function": {
                                                    "name": "search_companies",
                                                    "arguments": json.dumps({"state": "OH", "naics": ["238220"], "limit": 3}),
                                                },
                                            }
                                        ],
                                    }
                                }
                            ]
                        },
                    )
                    return
                if state.openai_turn == 2:
                    self._send_json(
                        200,
                        {
                            "choices": [
                                {
                                    "message": {
                                        "role": "assistant",
                                        "content": None,
                                        "tool_calls": [
                                            {
                                                "id": "call_blk",
                                                "type": "function",
                                                "function": {"name": "get_record", "arguments": json.dumps({"record_id": UUID_BLOCKED})},
                                            },
                                            {
                                                "id": "call_good",
                                                "type": "function",
                                                "function": {"name": "get_record", "arguments": json.dumps({"record_id": UUID_BUCKEYE})},
                                            },
                                        ],
                                    }
                                }
                            ]
                        },
                    )
                    return
                self._send_json(
                    200,
                    {
                        "choices": [
                            {
                                "message": {
                                    "role": "assistant",
                                    "content": json.dumps(
                                        {
                                            "summary": "Multi-agent OpenAI run complete.",
                                            "candidates": [
                                                {
                                                    "company_id": UUID_BUCKEYE,
                                                    "name": "Buckeye Climate Control LLC",
                                                    "score": 93,
                                                    "verdict": "priority",
                                                    "rationale": "Commercial HVAC [basis: filed].",
                                                    "citations": ["https://businesssearch.ohiosos.gov/example-1001"],
                                                    "owner": None,
                                                }
                                            ],
                                        }
                                    ),
                                }
                            }
                        ]
                    },
                )
                return

            if parsed.path == "/v1/messages":
                state.anthropic_turn += 1
                if state.anthropic_turn == 1:
                    self._send_json(
                        200,
                        {
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": "tu_1",
                                    "name": "annotate_companies",
                                    "input": {
                                        "project_name": "Anthropic Py Mandate",
                                        "company_id": UUID_BUCKEYE,
                                        "score": 90,
                                        "verdict": "priority",
                                        "rationale": "Commercial B2B maintenance [basis: filed].",
                                    },
                                }
                            ]
                        },
                    )
                    return
                self._send_json(
                    200,
                    {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(
                                    {
                                        "summary": "Anthropic multi-agent complete.",
                                        "candidates": [
                                            {
                                                "company_id": UUID_BUCKEYE,
                                                "name": "Buckeye Climate Control LLC",
                                                "score": 90,
                                                "verdict": "priority",
                                                "rationale": "Commercial B2B maintenance [basis: filed].",
                                                "citations": [],
                                                "owner": None,
                                            }
                                        ],
                                    }
                                ),
                            }
                        ]
                    },
                )
                return

            state.requests.append({"method": "POST", "pathname": parsed.path, "auth": auth, "body": body})

            # Keyless Streamable HTTP MCP endpoint (`/api/mcp` returning SSE `event: message\ndata: ...`)
            if parsed.path == "/api/mcp":
                rpc_method = (body or {}).get("method")
                if rpc_method == "tools/list":
                    self._send_sse(
                        {
                            "jsonrpc": "2.0",
                            "id": body.get("id", 1),
                            "result": {
                                "tools": [
                                    {"name": "preview_companies"},
                                    {"name": "preview_market_records"},
                                    {"name": "search_market_records"},
                                    {"name": "search_buildings"},
                                    {"name": "research_building_owners"},
                                    {"name": "lookup_property"},
                                    {"name": "resolve_llc_owner"},
                                    {"name": "find_connection"},
                                    {"name": "scan_followers"},
                                    {"name": "create_project"},
                                    {"name": "add_to_project"},
                                    {"name": "what_changed"},
                                ]
                            },
                        }
                    )
                    return
                if rpc_method == "tools/call":
                    tool_name = ((body or {}).get("params") or {}).get("name")
                    args = ((body or {}).get("params") or {}).get("arguments") or {}
                    if tool_name == "preview_market_records":
                        rt = args.get("record_type") or ""
                        if rt == "hiring_signal":
                            mkt_obj = {
                                "total_matching": 11,
                                "by_record_type": {"hiring_signal": 11},
                                "sample": [
                                    {
                                        "id": "rec_hir_oh_001",
                                        "record_type": "hiring_signal",
                                        "subtype": "executive_succession_hire",
                                        "entity_name": "BUCKEYE CLIMATE CONTROL LLC",
                                        "state": "OH",
                                        "filed_on": "2026-11-20",
                                        "title": "CFO & VP Operations Succession Search - BUCKEYE CLIMATE CONTROL LLC",
                                    }
                                ],
                                "cost_usd": 0,
                            }
                        elif rt == "news_signal":
                            mkt_obj = {
                                "total_matching": 205,
                                "by_record_type": {"news_signal": 205},
                                "sample": [
                                    {
                                        "id": "rec_nws_oh_001",
                                        "record_type": "news_signal",
                                        "subtype": "eda_expansion_announcement",
                                        "entity_name": "GENT MACHINE CO",
                                        "state": "OH",
                                        "filed_on": "2026-11-22",
                                        "title": "48,000 Sqft Precision Machining Plant Modernization - GENT MACHINE CO",
                                    }
                                ],
                                "cost_usd": 0,
                            }
                        else:
                            mkt_obj = {
                                "total_matching": 152,
                                "by_record_type": {
                                    "contract": 46,
                                    "manifest": 54,
                                    "permit": 14,
                                    "filing": 28,
                                    "tax_document": 5,
                                },
                                "sample": [
                                    {
                                        "id": "rec_con_oh_001",
                                        "record_type": args.get("record_type") or "contract",
                                        "subtype": "federal_prime_contract",
                                        "entity_name": "BUCKEYE CLIMATE CONTROL LLC",
                                        "state": args.get("state") or "OH",
                                        "filed_on": "2026-11-01",
                                        "title": "Federal Contract 36C25027N0143 - BUCKEYE CLIMATE CONTROL LLC",
                                        "amount_band_usd": "$500K-$2.5M",
                                    }
                                ],
                                "cost_usd": 0,
                            }
                        mkt_json = json.dumps(mkt_obj)
                        self._send_sse(
                            {"jsonrpc": "2.0", "id": body.get("id", 1), "result": {"content": [{"type": "text", "text": mkt_json}]}}
                        )
                        return
                    is_succession = args.get("founded_before") is not None
                    text_json = json.dumps(
                        {
                            "matching_count": 10 if is_succession else 4156,
                            "tam_gate_passed": not is_succession,
                            "sample": [
                                {
                                    "id": UUID_BUCKEYE,
                                    "name": "Buckeye Climate Control LLC",
                                    "city": "Columbus",
                                    "state": args.get("state") or "OH",
                                    "industry": "Commercial HVAC",
                                    "employee_band": "38 (filed)",
                                    "revenue_band": "$2.9M-$12M",
                                    "independent": True,
                                }
                            ],
                        }
                    )
                    self._send_sse({"jsonrpc": "2.0", "id": body.get("id", 1), "result": {"content": [{"type": "text", "text": text_json}]}})
                    return

            if not auth.startswith("Bearer dp_"):
                self._send_json(401, {"error": "unauthorized", "message": "Missing Bearer dp_ token"})
                return
            if auth == "Bearer dp_depleted_test":
                self._send_json(402, {"error": "insufficient_balance", "message": "Top up balance."})
                return

            if parsed.path == "/api/v1/companies/preview":
                self._send_json(
                    200,
                    {
                        "matching_count": 842,
                        "tam_gate_passed": True,
                        "sample": [{"id": UUID_BUCKEYE, "name": "Buckeye Climate Control LLC", "city": "Columbus", "state": "OH"}],
                        "cost_usd": 0,
                        "board_url": "https://app.dealport.com/find?state=OH",
                    },
                )
                return

            if parsed.path == "/api/v1/pages":
                ids = (body or {}).get("company_ids") or []
                self._send_json(
                    200,
                    {
                        "data": {
                            "items": [
                                {
                                    "company_id": cid,
                                    "pages": [
                                        {
                                            "path": "/",
                                            "title": "Commercial HVAC Maintenance",
                                            "markdown": "Commercial chiller, boiler, rooftop unit, and preventative maintenance service agreement.",
                                        }
                                    ],
                                }
                                for cid in ids
                            ],
                            "cost_usd": 0,
                        },
                        "cost_usd": 0,
                    },
                )
                return

            if parsed.path == "/api/v1/annotations":
                self._send_json(
                    200,
                    {"data": {"ok": True, "board_url": f"https://app.dealport.com/projects/{UUID_PROJECT}"}, "cost_usd": 0},
                )
                return

            if parsed.path == "/api/v1/owners":
                cid = (body or {}).get("company_id")
                if cid == UUID_RIVERFRONT:
                    self._send_json(
                        200,
                        {"person": {"name": "Dana Reynolds", "role": "Managing Member"}, "phone": None, "email": None, "sources": [], "cost_usd": 0},
                    )
                    return
                self._send_json(
                    200,
                    {
                        "person": {"name": "Martin Kowalski", "role": "President"},
                        "phone": "+16145550199",
                        "email": "mkowalski@buckeyeclimate.example.com",
                        "sources": [{"url": "https://businesssearch.ohiosos.gov/example-1001", "title": "Ohio SOS"}],
                        "cost_usd": 0.09,
                    },
                )
                return

            if parsed.path == "/api/v1/buildings/owners":
                bbls = (body or {}).get("bbls") or []
                total = round(len(bbls) * 0.05, 2)
                if (body or {}).get("confirm_max_usd") is None:
                    self._send_json(
                        200,
                        {
                            "data": {
                                "quoted_only": True,
                                "project_id": UUID_PROJECT,
                                "lots_matched": len(bbls),
                                "owners_to_research": len(bbls),
                                "each_usd": 0.05,
                                "total_usd": total,
                            },
                            "cost_usd": 0,
                        },
                    )
                    return
                self._send_json(
                    202,
                    {"data": {"quoted_only": False, "lots_matched": len(bbls), "owners_to_research": len(bbls), "each_usd": 0.05, "total_usd": total}, "cost_usd": total},
                )
                return

            if parsed.path == "/api/v1/connections":
                person_name = str(((body or {}).get("target") or {}).get("person_name") or "")
                if "Elena Morales" in person_name:
                    self._send_json(
                        200,
                        {
                            "data": {
                                "found": True,
                                "strength": "strong",
                                "intro_opener": "Shared Ohio State Engineering Alumni connection.",
                                "paths": [{"kind": "shared_school"}],
                                "cost_usd": 0.02,
                            },
                            "cost_usd": 0.02,
                        },
                    )
                    return
                self._send_json(200, {"data": {"found": False, "strength": "none", "paths": [], "cost_usd": 0}, "cost_usd": 0})
                return

            if parsed.path == "/api/v1/projects":
                self._send_json(
                    200,
                    {
                        "data": {
                            "project_id": UUID_PROJECT,
                            "name": (body or {}).get("name") or "LMM Filings & Parcel Unmasker",
                            "link": f"https://app.dealport.com/projects/{UUID_PROJECT}",
                        },
                        "cost_usd": 0,
                    },
                )
                return

            if parsed.path == f"/api/v1/projects/{UUID_PROJECT}/records":
                self._send_json(200, {"data": {"ok": True, "project_id": UUID_PROJECT}, "cost_usd": 0})
                return

            if parsed.path == "/api/v1/properties/lookup":
                addr = str((body or {}).get("address") or "")
                if "nonexistent" in addr.lower():
                    self._send_json(200, {"found": False, "cost_usd": 0, "board_url": "https://app.dealport.com/properties/lookup"})
                    return
                self._send_json(
                    200,
                    {
                        "found": True,
                        "parcel_key": f"parcel:{addr[:8]}",
                        "apn": "010-555100",
                        "address": addr,
                        "city": (body or {}).get("city") or "Columbus",
                        "state": (body or {}).get("state") or "OH",
                        "owner_name": "DALLAS FLEX INDUSTRIAL PARTNERS LLC" if "1400" in addr else "BROAD STREET LOGISTICS LLC",
                        "owner_is_entity": True,
                        "parcel_data": {
                            "building_sqft": 48000,
                            "assessed_value_usd": 2850000,
                            "last_sale_price_usd": 3400000,
                        },
                        "sources": [{"url": "https://auditor.county-records.example.com/parcel/100", "title": "County Roll"}],
                        "cost_usd": 0.03,
                        "record_url": "https://app.dealport.com/properties/lookup",
                    },
                )
                return

            if parsed.path == "/api/v1/owners/resolve":
                llc = str((body or {}).get("llc_name") or "")
                if "DALLAS" in llc:
                    self._send_json(200, {"found_owner": False, "person": None, "phone": None, "email": None, "cost_usd": 0})
                    return
                self._send_json(
                    200,
                    {
                        "found_owner": True,
                        "person": {"name": "Elena Morales", "role": "Managing Member"},
                        "phone": "+16145550188",
                        "email": "emorales@broadstreet.example.com",
                        "sources": [{"url": "https://filings.sos-registry.example.com/entity/9001", "title": "SOS Filing"}],
                        "cost_usd": 0.09,
                    },
                )
                return

            if parsed.path == "/api/v1/companies/match":
                items = (body or {}).get("items") or []
                if len(items) > MATCH_BATCH_SIZE:
                    self._send_json(400, {"error": "bad_request", "message": "Max 250 items"})
                    return
                results = []
                for idx, item in enumerate(items):
                    dom = str(item.get("domain") or "").lower()
                    nm = str(item.get("name") or "")
                    if "unmatched" in dom or "unmatched" in nm.lower():
                        results.append({"index": idx, "matched": False, "company_id": None})
                        continue
                    mapped = (
                        UUID_BLOCKED
                        if "excluded-portfolio" in dom
                        else (UUID_RIVERFRONT if "missowner" in dom else (UUID_GREATLAKES if "greatlakesmech" in dom else UUID_BUCKEYE))
                    )
                    results.append(
                        {
                            "index": idx,
                            "matched": True,
                            "match_method": "domain_exact" if dom else "name_fuzzy",
                            "company_id": mapped,
                            "company_name": nm or "Buckeye Climate Control LLC",
                            "domain": dom or "buckeyeclimate.example.com",
                            "cached_owner": {"name": "Martin Kowalski", "role": "President"},
                            "record_url": f"https://app.dealport.com/companies/{mapped}",
                        }
                    )
                self._send_json(
                    200,
                    {
                        "data": {"results": results, "board_url": f"https://app.dealport.com/projects/{UUID_PROJECT}"},
                        "cost_usd": 0,
                    },
                )
                return

            self._send_json(404, {"error": "not_found"})

    return MockHandler


class DealportPythonStartersTest(unittest.TestCase):
    server: ThreadingHTTPServer
    server_thread: threading.Thread
    base_url: str
    state: _MockDealportState
    temp_dir: tempfile.TemporaryDirectory[str]

    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockDealportState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(cls.state))
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}"
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()
        cls.temp_dir = tempfile.TemporaryDirectory(prefix="dealport-py-test-")

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.temp_dir.cleanup()

    def setUp(self) -> None:
        self.state.requests.clear()
        self.state.slack_payloads.clear()
        self.state.openai_turn = 0
        self.state.anthropic_turn = 0

    def test_01_keyless_demo_across_all_python_starters(self) -> None:
        """All 4 Python entry points work with ZERO API key via `--demo` against Streamable HTTP MCP."""
        empty_cfg = str(Path(self.temp_dir.name) / "no-creds")
        clean_env = {"PATH": "/usr/bin:/bin", "DP_API_URL": self.base_url, "DP_CONFIG_DIR": empty_cfg}

        pe_proc = subprocess.run(
            [sys.executable, str(REPO_ROOT / "python" / "pe_buybox_agent.py"), "--demo", "--state", "OH", "--json"],
            env=clean_env,
            capture_output=True,
            text=True,
            check=True,
        )
        pe_demo = json.loads(pe_proc.stdout)
        self.assertEqual(pe_demo["status"], "demo_keyless_mcp_preview")
        self.assertEqual(pe_demo["matching_count"], 4156)
        self.assertEqual(pe_demo["spent_usd"], 0.0)

        cre_proc = subprocess.run(
            [sys.executable, str(REPO_ROOT / "python" / "cre_maturity_radar.py"), "--demo", "--state", "NY", "--json"],
            env=clean_env,
            capture_output=True,
            text=True,
            check=True,
        )
        cre_demo = json.loads(cre_proc.stdout)
        self.assertEqual(cre_demo["status"], "demo_keyless_mcp_preview")
        self.assertEqual(cre_demo["matching_cre_operators_count"], 4156)
        self.assertTrue(cre_demo["mcp_cre_tools"]["lookup_property"])

        csv_proc = subprocess.run(
            [sys.executable, str(REPO_ROOT / "python" / "crm_csv_enricher.py"), "--demo", "--json"],
            env=clean_env,
            capture_output=True,
            text=True,
            check=True,
        )
        csv_demo = json.loads(csv_proc.stdout)
        self.assertEqual(csv_demo["status"], "demo_keyless_csv_plan")
        self.assertEqual(csv_demo["total_rows"], 5)
        self.assertEqual(csv_demo["spent_usd"], 0.0)

        weekly_md = Path(self.temp_dir.name) / "demo-weekly.md"
        weekly_demo = run_weekly_buybox_radar(demo=True, state="OH", out_md_path=weekly_md, base_url=self.base_url)
        self.assertEqual(weekly_demo["mode"], "demo")
        self.assertIn("4156", weekly_md.read_text(encoding="utf-8"))

    def test_02_pe_buybox_deterministic_and_multi_agent_loops(self) -> None:
        """Verifies Playbook scoring, blocklist shield, --max-usd caps, HTTP 402 exit 2, and OpenAI/Anthropic/LangChain/CrewAI adapters."""
        with self.assertRaises(ValueError):
            run_pe_buybox_agent(unlock_owners=True, api_key="dp_test", base_url=self.base_url)

        det = run_pe_buybox_agent(
            api_key="dp_test",
            base_url=self.base_url,
            project_name="Ohio Py HVAC",
            limit=3,
            unlock_owners=True,
            max_usd=0.50,
        )
        self.assertEqual(det["status"], "completed")
        self.assertEqual(det["blocklist_excluded_count"], 1)
        self.assertEqual(det["evaluated_count"], 2)
        self.assertEqual(det["owners_unlocked_count"], 1)
        self.assertEqual(det["owner_miss_count"], 1)
        self.assertAlmostEqual(det["spent_usd"], 0.14, places=4)
        self.assertFalse(any(r["pathname"] == f"/api/v1/records/{UUID_BLOCKED}" for r in self.state.requests))

        # OpenAI multi-agent loop blocks LLM from opening blocklisted UUID_BLOCKED
        self.state.requests.clear()
        oa_res = run_pe_buybox_agent(
            api_key="dp_test",
            base_url=self.base_url,
            mode="openai",
            llm_api_key="oa_test",
            llm_base_url=f"{self.base_url}/v1",
            max_usd=0.30,
        )
        self.assertEqual(oa_res["status"], "completed_multi_agent")
        self.assertEqual(oa_res["provider"], "openai")
        self.assertFalse(any(r["pathname"] == f"/api/v1/records/{UUID_BLOCKED}" for r in self.state.requests))

        # Anthropic multi-agent loop
        anth_res = run_pe_buybox_agent(
            api_key="dp_test",
            base_url=self.base_url,
            mode="anthropic",
            llm_api_key="anth_test",
            llm_base_url=f"{self.base_url}/v1",
            max_usd=0.30,
        )
        self.assertEqual(anth_res["status"], "completed_multi_agent")
        self.assertEqual(anth_res["provider"], "anthropic")
        self.assertEqual(anth_res["candidates"][0]["score"], 90)

        # LangChain & CrewAI guarded tool adapters
        client = DealportMiniClient(api_key="dp_test", base_url=self.base_url)
        bl = BlocklistIndex(client.list_blocklist())
        budget = BudgetTracker(0.10)
        self.assertFalse(any(t["function"]["name"] == "find_owner" for t in build_openai_tools(unlock_owners=False)))
        self.assertTrue(any(t["name"] == "find_owner" for t in build_anthropic_tools(unlock_owners=True)))
        self.assertEqual(len(build_buybox_crew_spec(unlock_owners=True)), 3)

        lc_tools = build_langchain_tools(client, budget=budget, blocklist=bl, unlock_owners=False)
        prev = lc_tools["preview_companies"].invoke({"state": "OH"})
        self.assertEqual(prev["matching_count"], 842)
        blocked_rec = lc_tools["get_record"].invoke({"record_id": UUID_BLOCKED})
        self.assertTrue(blocked_rec["blocked"])

        crew_tools = build_crewai_tools(client, budget=budget, blocklist=bl, unlock_owners=True)
        owner_tool = next(t for t in crew_tools if t.name == "find_owner")
        ow_hit = owner_tool.run(company_id=UUID_BUCKEYE)
        self.assertEqual(ow_hit["email"], "mkowalski@buckeyeclimate.example.com")

        # HTTP 402 insufficient balance exits with code 2
        dep = subprocess.run(
            [sys.executable, str(REPO_ROOT / "python" / "pe_buybox_agent.py"), "--api-key", "dp_depleted_test", "--base-url", self.base_url],
            capture_output=True,
            text=True,
        )
        self.assertEqual(dep.returncode, 2)

    def test_03_cre_radar_and_crm_csv_and_weekly_digest(self) -> None:
        """Verifies CRE $0.00 quote + LLC unmasking, 250-row CSV batching, and weekly buy-box + what_changed radar."""
        quote_only = run_cre_maturity_radar(borough="BK", api_key="dp_test", base_url=self.base_url)
        self.assertEqual(quote_only["status"], "quoted_only")
        self.assertEqual(quote_only["quote"]["lots_matched"], 1)
        self.assertEqual(quote_only["owner_resolution_usd"], 0.0)

        out_md = Path(self.temp_dir.name) / "cre.md"
        out_csv = Path(self.temp_dir.name) / "cre.csv"
        full_cre = run_cre_maturity_radar(
            borough="BK",
            parcels_csv_path=REPO_ROOT / "starters" / "cre-loan-maturity-radar" / "examples" / "sample-parcels.csv",
            confirm_max_usd=0.50,
            out_md_path=out_md,
            out_csv_path=out_csv,
            slack_webhook_url=f"{self.base_url}/__slack_webhook",
            api_key="dp_test",
            base_url=self.base_url,
        )
        self.assertEqual(full_cre["status"], "completed")
        self.assertAlmostEqual(full_cre["property_discovery_usd"], 0.08, places=4)
        self.assertAlmostEqual(full_cre["owner_resolution_usd"], 0.23, places=4)
        self.assertEqual(len(self.state.slack_payloads), 1)

        # 265-row CSV auto-batching (250 + 15)
        bulk_in = Path(self.temp_dir.name) / "bulk-265.csv"
        bulk_out = Path(self.temp_dir.name) / "bulk-265-out.csv"
        lines = ["external_id,company_name,domain,city,state"] + [
            f"R-{i},Target {i},t{i}.example.com,Columbus,OH" for i in range(1, 266)
        ]
        bulk_in.write_text("\n".join(lines), encoding="utf-8")
        bulk_res = run_crm_csv_enricher(input_path=bulk_in, output_path=bulk_out, api_key="dp_test", base_url=self.base_url)
        self.assertEqual(bulk_res["batches_count"], 2)
        self.assertEqual(bulk_res["matched_count"], 265)
        self.assertEqual(bulk_res["spent_usd"], 0.0)

        enriched_out = Path(self.temp_dir.name) / "sample-enriched.csv"
        enr = run_crm_csv_enricher(
            output_path=enriched_out,
            enrich_records=True,
            enrich_owners=True,
            max_usd=0.50,
            api_key="dp_test",
            base_url=self.base_url,
        )
        self.assertEqual(enr["status"], "enriched")
        self.assertEqual(enr["blocklist_excluded_count"], 1)
        self.assertAlmostEqual(enr["spent_usd"], 0.12, places=4)
        with enriched_out.open("r", encoding="utf-8") as f:
            csv_rows = list(csv.DictReader(f))
        self.assertEqual(len(csv_rows), 5)

        # Weekly buy-box + 7-day what_changed radar
        summary_file = Path(self.temp_dir.name) / "step-summary.md"
        weekly_out = Path(self.temp_dir.name) / "weekly-auth.md"
        import os

        old_sum = os.environ.get("GITHUB_STEP_SUMMARY")
        os.environ["GITHUB_STEP_SUMMARY"] = str(summary_file)
        try:
            wk = run_weekly_buybox_radar(
                state="OH",
                limit=3,
                project_name="Weekly Ohio HVAC",
                watch_days=7,
                max_usd=0.30,
                out_md_path=weekly_out,
                slack_webhook_url=f"{self.base_url}/__slack_webhook",
                api_key="dp_test",
                base_url=self.base_url,
            )
        finally:
            if old_sum is None:
                os.environ.pop("GITHUB_STEP_SUMMARY", None)
            else:
                os.environ["GITHUB_STEP_SUMMARY"] = old_sum

        self.assertEqual(wk["status"], "completed")
        self.assertEqual(wk["market_records_matching"], 152)
        self.assertEqual(len(wk["watch_changes"]), 1)
        self.assertIn("Statutory President updated", summary_file.read_text(encoding="utf-8"))
        self.assertEqual(len(self.state.slack_payloads), 2)

    def test_04_starter_05_llc_parcel_and_filings_unmasker(self) -> None:
        """Verifies Starter 05 keyless $0.00 MCP preview, --max-spend-usd guardrails, 50-state parcel + LLC unmasking, warm paths, and Project writeback."""
        empty_cfg = str(Path(self.temp_dir.name) / "no-creds-05")
        clean_env = {"PATH": "/usr/bin:/bin", "DP_API_URL": self.base_url, "DP_CONFIG_DIR": empty_cfg}

        prev_proc = subprocess.run(
            [sys.executable, str(REPO_ROOT / "python" / "05_llc_parcel_unmasker.py"), "--preview", "--state", "OH", "--json"],
            env=clean_env,
            capture_output=True,
            text=True,
            check=True,
        )
        prev = json.loads(prev_proc.stdout)
        self.assertEqual(prev["status"], "preview_only")
        self.assertTrue(prev["keyless"])
        self.assertEqual(prev["spent_usd"], 0.0)
        self.assertEqual(prev["signal_discovery"]["market_records_matching"], 152)
        self.assertEqual(prev["signal_discovery"]["by_record_type"]["contract"], 46)

        with self.assertRaises(ValueError):
            run_llc_parcel_unmasker(state="OH", api_key="dp_test", base_url=self.base_url)

        brief_md = Path(self.temp_dir.name) / "unmasker-brief.md"
        brief_json = Path(self.temp_dir.name) / "unmasker-brief.json"
        full = run_llc_parcel_unmasker(
            state="OH",
            record_type="contract",
            limit=3,
            addresses=["99999 Nonexistent Way"],
            find_owners=True,
            project_name="Ohio LMM Contracts & Parcels",
            max_spend_usd=0.85,
            out_md_path=brief_md,
            out_json_path=brief_json,
            api_key="dp_test",
            base_url=self.base_url,
        )
        self.assertEqual(full["status"], "completed")
        self.assertEqual(full["blocklist_excluded_count"], 1)
        self.assertEqual(full["parcels_resolved_count"], 2)
        self.assertEqual(full["principals_unmasked_count"], 1)
        self.assertEqual(full["warm_connections_count"], 1)
        self.assertEqual(full["project"]["project_id"], UUID_PROJECT)
        self.assertAlmostEqual(full["spent_usd"], 0.20, places=4)
        self.assertIn("Elena Morales", brief_md.read_text(encoding="utf-8"))

        tight = run_llc_parcel_unmasker(
            state="OH",
            limit=2,
            max_spend_usd=0.08,
            api_key="dp_test",
            base_url=self.base_url,
        )
        self.assertTrue(tight["budget_halted"])
        self.assertLessEqual(tight["spent_usd"], 0.08)

        # Multi-agent GuardedToolDispatcher tools for v0.1.7 market records, parcels & warm connections
        client = DealportMiniClient(api_key="dp_test", base_url=self.base_url)
        bl = BlocklistIndex(client.list_blocklist())
        lc_tools = build_langchain_tools(client, budget=BudgetTracker(0.50), blocklist=bl, unlock_owners=True)
        self.assertEqual(lc_tools["preview_market_records"].invoke({"state": "OH"})["total_matching"], 152)
        self.assertTrue(lc_tools["lookup_property"].invoke({"address": "500 W Broad St", "state": "OH"})["found"])
        self.assertTrue(lc_tools["find_connection"].invoke({"person_name": "Elena Morales"})["data"]["found"])
        self.assertEqual(
            lc_tools["resolve_llc_owner"].invoke({"llc_name": "BROAD STREET LOGISTICS LLC", "state": "OH"})["email"],
            "emorales@broadstreet.example.com",
        )

    def test_05_colab_jupyter_notebooks_schema_and_v4_invariants(self) -> None:
        """Verifies notebooks/*.ipynb nbformat v4 schema, AST syntax, pre-executed live outputs, Colab badges, and V4 rates."""
        import ast

        notebooks_dir = REPO_ROOT / "notebooks"
        expected = [
            "01_market_sizing_and_llc_unmasking.ipynb",
            "02_smb_rl_data_licensing_sourcing.ipynb",
            "03_founder_succession_and_facility_screening.ipynb",
        ]
        readme_text = (REPO_ROOT / "README.md").read_text(encoding="utf-8")

        for name in expected:
            nb_path = notebooks_dir / name
            self.assertTrue(nb_path.is_file(), f"Missing {nb_path}")
            raw = nb_path.read_text(encoding="utf-8")
            self.assertNotIn("\u2014", raw)
            self.assertNotIn("Deal" + "Port", raw)

            colab_url = f"https://colab.research.google.com/github/Dealport-HQ/dealport-starters/blob/main/notebooks/{name}"
            self.assertIn(colab_url, readme_text)

            nb = json.loads(raw)
            self.assertEqual(nb.get("nbformat"), 4)
            self.assertGreaterEqual(nb.get("nbformat_minor", 0), 4)
            cells = nb.get("cells") or []
            self.assertGreaterEqual(len(cells), 8)
            self.assertIn(colab_url, "".join(cells[0].get("source") or []))

            code_cells = [c for c in cells if c.get("cell_type") == "code"]
            self.assertGreaterEqual(len(code_cells), 5)
            for cell in code_cells:
                self.assertIsInstance(cell.get("execution_count"), int)
                self.assertGreaterEqual(cell["execution_count"], 1)
                outputs = cell.get("outputs") or []
                self.assertGreaterEqual(len(outputs), 1)
                for out in outputs:
                    self.assertNotEqual(out.get("output_type"), "error")
                code_text = "\n".join(
                    line.rstrip("\n")
                    for line in (cell.get("source") or [])
                    if not line.lstrip().startswith("!")
                )
                ast.parse(code_text, filename=f"{name}:{cell.get('id')}")

        nb01_text = (notebooks_dir / expected[0]).read_text(encoding="utf-8")
        self.assertIn("lookup_property", nb01_text)
        self.assertIn("$0.03", nb01_text)
        self.assertIn("resolve_llc_owner", nb01_text)
        self.assertIn("$0.09", nb01_text)
        self.assertIn("DealportClient", nb01_text)

        nb02_text = (notebooks_dir / expected[1]).read_text(encoding="utf-8")
        for category in (
            "Precision CNC & CAD/CAM Machine Shops",
            "Testing, Inspection & Certification Labs",
            "Architecture, Engineering & Takeoff Firms",
            "Diagnostic & Dental Practices",
            "Wholesale/Import Freight Operators",
        ):
            self.assertIn(category, nb02_text)
        self.assertIn("avery_reach_out", nb02_text)
        self.assertIn("$0.02", nb02_text)

        nb03_text = (notebooks_dir / expected[2]).read_text(encoding="utf-8")
        self.assertIn("founded_before", nb03_text)
        self.assertIn("exclude_franchises", nb03_text)
        self.assertIn("hiring_signal", nb03_text)
        self.assertIn("news_signal", nb03_text)
        self.assertIn("rec_hir_", nb03_text)
        self.assertIn("rec_nws_", nb03_text)
        self.assertIn("include_site", nb03_text)

    def test_06_starter_06_founder_succession_and_site_screener(self) -> None:
        """Verifies Starter 06 keyless $0.00 succession + hiring/news preview, DEALPORT_API_KEY, include_site=1, parcels, LLC unmasking & Project writeback."""
        empty_cfg = str(Path(self.temp_dir.name) / "no-creds-06")
        clean_env = {"PATH": "/usr/bin:/bin", "DP_API_URL": self.base_url, "DP_CONFIG_DIR": empty_cfg}

        demo_proc = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "python" / "06_founder_succession_site_screener.py"),
                "--demo",
                "--state",
                "OH",
                "--query",
                "precision machining",
                "--json",
            ],
            env=clean_env,
            capture_output=True,
            text=True,
            check=True,
        )
        demo = json.loads(demo_proc.stdout)
        self.assertEqual(demo["status"], "preview_only")
        self.assertTrue(demo["keyless"])
        self.assertEqual(demo["spent_usd"], 0.0)
        self.assertEqual(demo["stage1_succession_sizing"]["companies_matching"], 10)
        self.assertEqual(demo["stage1_succession_sizing"]["founded_before"], 2006)
        self.assertTrue(demo["stage1_succession_sizing"]["exclude_franchises"])
        self.assertEqual(demo["stage2_open_web_signals"]["hiring_signals_matching"], 11)
        self.assertEqual(demo["stage2_open_web_signals"]["news_signals_matching"], 205)

        with self.assertRaises(ValueError):
            run_founder_succession_site_screener(state="OH", api_key="dp_test", base_url=self.base_url)

        norm_site = summarize_site_intelligence({"elevation_m": 242, "facility_footprint_sqft": 48000, "flood_zone": "X", "in_floodplain": False})
        self.assertTrue(norm_site["available"])
        self.assertEqual(norm_site["elevation_ft"], 794)

        brief_md = Path(self.temp_dir.name) / "succession-brief.md"
        brief_json = Path(self.temp_dir.name) / "succession-brief.json"
        full = run_founder_succession_site_screener(
            state="OH",
            query="commercial HVAC",
            founded_before=2006,
            exclude_franchises=True,
            limit=3,
            addresses=["99999 Nonexistent Way"],
            project_name="Ohio 20+ Yr Succession",
            max_spend_usd=0.65,
            out_md_path=brief_md,
            out_json_path=brief_json,
            env={"DEALPORT_API_KEY": "dp_test_env_py", "DP_API_URL": self.base_url},
            config_dir=empty_cfg,
            base_url=self.base_url,
        )
        self.assertEqual(full["status"], "completed")
        self.assertEqual(full["blocklist_excluded_count"], 1)
        self.assertEqual(full["sites_screened_count"], 2)
        self.assertEqual(full["parcels_resolved_count"], 2)
        self.assertEqual(full["principals_resolved_count"], 1)
        self.assertEqual(full["project"]["project_id"], UUID_PROJECT)
        self.assertAlmostEqual(full["spent_usd"], 0.20, places=4)
        md_text = brief_md.read_text(encoding="utf-8")
        self.assertIn("USGS 242m", md_text)
        self.assertIn("Elena Morales", md_text)
        self.assertIn("Transparent Itemized Plain-USD Spend Summary", md_text)

        tight = run_founder_succession_site_screener(
            state="OH",
            limit=2,
            max_spend_usd=0.04,
            api_key="dp_test",
            base_url=self.base_url,
        )
        self.assertTrue(tight["budget_halted"])
        self.assertLessEqual(tight["spent_usd"], 0.04)


if __name__ == "__main__":
    unittest.main()
