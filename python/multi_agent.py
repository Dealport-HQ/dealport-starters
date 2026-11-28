"""
Multi-agent tool definitions and orchestrators for OpenAI, Anthropic, LangChain / LangGraph,
and CrewAI, backed by Dealport V4 blocklist and plain-USD budget guardrails.
"""

from __future__ import annotations

import json
import os
import re
import urllib.request
from typing import Any, Callable

from .shared import BlocklistIndex, BudgetTracker, DealportMiniClient, format_usd

OWNER_TOOLS = {"find_owner", "resolve_llc_owner"}

ESTIMATED_MAX_TOOL_USD: dict[str, float] = {
    "preview_companies": 0.0,
    "preview_market_records": 0.0,
    "list_blocklist": 0.0,
    "annotate_companies": 0.0,
    "what_changed": 0.0,
    "create_project": 0.0,
    "add_to_project": 0.0,
    "search_companies": 0.01,
    "search_market_records": 0.01,
    "get_record": 0.01,
    "fetch_company_pages": 0.01,
    "find_connection": 0.02,
    "lookup_property": 0.03,
    "find_owner": 0.09,
    "resolve_llc_owner": 0.09,
}

TOOL_SPECS: list[dict[str, Any]] = [
    {
        "name": "preview_companies",
        "description": "Size a US private-company buy-box for $0.00 and return 5 sample companies before spending $0.01.",
        "parameters": {
            "type": "object",
            "properties": {
                "state": {"type": "string", "description": "Two-letter US state code (e.g. OH, TX)."},
                "naics": {"type": "array", "items": {"type": "string"}, "description": "NAICS 6-digit industry codes."},
                "min_employees": {"type": "integer"},
                "max_employees": {"type": "integer"},
                "min_revenue": {"type": "number"},
                "max_revenue": {"type": "number"},
                "independent": {"type": "boolean"},
            },
        },
    },
    {
        "name": "list_blocklist",
        "description": "Read workspace NDA, portfolio, CRM, and passed-deal exclusions for $0.00.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "search_companies",
        "description": "Search matching US private companies ($0.01/row, $0.00 30-day repeat).",
        "parameters": {
            "type": "object",
            "properties": {
                "state": {"type": "string"},
                "naics": {"type": "array", "items": {"type": "string"}},
                "min_employees": {"type": "integer"},
                "max_employees": {"type": "integer"},
                "independent": {"type": "boolean"},
                "limit": {"type": "integer", "default": 5},
            },
        },
    },
    {
        "name": "get_record",
        "description": "Open a cited Dealport company Record with primary filing URLs and basis markers ($0.01).",
        "parameters": {
            "type": "object",
            "required": ["record_id"],
            "properties": {"record_id": {"type": "string", "description": "Dealport company UUID."}},
        },
    },
    {
        "name": "fetch_company_pages",
        "description": "Read cached ($0.00) or live ($0.01) website Markdown pages for candidate companies.",
        "parameters": {
            "type": "object",
            "required": ["company_ids"],
            "properties": {
                "company_ids": {"type": "array", "items": {"type": "string"}},
                "paths": {"type": "array", "items": {"type": "string"}},
            },
        },
    },
    {
        "name": "annotate_companies",
        "description": "Persist 0-100 Playbook rubric scores, verdicts, and cited rationales to a Dealport Project ($0.00).",
        "parameters": {
            "type": "object",
            "required": ["project_name", "company_id", "score", "verdict", "rationale"],
            "properties": {
                "project_name": {"type": "string"},
                "company_id": {"type": "string"},
                "score": {"type": "integer", "minimum": 0, "maximum": 100},
                "verdict": {"type": "string", "enum": ["priority", "qualified", "watch", "pass"]},
                "rationale": {"type": "string"},
            },
        },
    },
    {
        "name": "what_changed",
        "description": "Read 7-day cited leadership, license, and filing changes across watched Project companies ($0.00).",
        "parameters": {
            "type": "object",
            "properties": {
                "days": {"type": "integer", "default": 7},
                "limit": {"type": "integer", "default": 50},
                "project_id": {"type": "string"},
            },
        },
    },
    {
        "name": "preview_market_records",
        "description": "Size and preview lower-middle-market public filings, contracts, manifests, tax documents, and permits for $0.00.",
        "parameters": {
            "type": "object",
            "properties": {
                "state": {"type": "string"},
                "record_type": {
                    "type": "string",
                    "enum": ["company_record", "filing", "manifest", "contract", "tax_document", "permit", "company_document"],
                },
                "subtype": {"type": "string"},
                "q": {"type": "string"},
                "min_amount_usd": {"type": "number"},
                "has_principal": {"type": "boolean"},
            },
        },
    },
    {
        "name": "search_market_records",
        "description": "Retrieve cited LMM filings, contracts, manifests, tax documents, and permits ($0.01/record, $0.00 30-day repeat).",
        "parameters": {
            "type": "object",
            "properties": {
                "state": {"type": "string"},
                "record_type": {"type": "string"},
                "subtype": {"type": "string"},
                "q": {"type": "string"},
                "limit": {"type": "integer", "default": 5},
            },
        },
    },
    {
        "name": "lookup_property",
        "description": "50-state US property parcel lookup across 160M+ parcels returning deed owner LLC, APN, valuation, and sale history ($0.03 hit / $0.00 miss).",
        "parameters": {
            "type": "object",
            "properties": {
                "address": {"type": "string"},
                "city": {"type": "string"},
                "state": {"type": "string"},
                "zip": {"type": "string"},
                "apn": {"type": "string"},
            },
        },
    },
    {
        "name": "find_connection",
        "description": "Check direct follows, mutual social connections, and shared past employers/schools for a warm intro opener ($0.02 hit / $0.00 miss).",
        "parameters": {
            "type": "object",
            "required": ["person_name"],
            "properties": {
                "person_name": {"type": "string"},
                "company_name": {"type": "string"},
                "company_domain": {"type": "string"},
                "city": {"type": "string"},
                "state": {"type": "string"},
            },
        },
    },
    {
        "name": "find_owner",
        "description": "Resolve verified human principal phone and email ($0.09 per verified hit, $0.00 on miss).",
        "parameters": {
            "type": "object",
            "required": ["company_id"],
            "properties": {"company_id": {"type": "string"}},
        },
    },
    {
        "name": "resolve_llc_owner",
        "description": "Unmask a US LLC or holding entity to its human Managing Member or Principal from SOS filings ($0.09 verified hit / $0.00 miss).",
        "parameters": {
            "type": "object",
            "required": ["llc_name"],
            "properties": {
                "llc_name": {"type": "string"},
                "state": {"type": "string"},
                "city": {"type": "string"},
                "property_address": {"type": "string"},
            },
        },
    },
]


def _filtered_specs(unlock_owners: bool = False) -> list[dict[str, Any]]:
    return [spec for spec in TOOL_SPECS if unlock_owners or spec["name"] not in OWNER_TOOLS]


def build_openai_tools(*, unlock_owners: bool = False) -> list[dict[str, Any]]:
    """Returns OpenAI Chat Completions / Agents SDK function tool schemas (never exposing Avery mutations)."""
    return [
        {
            "type": "function",
            "function": {
                "name": spec["name"],
                "description": spec["description"],
                "parameters": spec["parameters"],
            },
        }
        for spec in _filtered_specs(unlock_owners=unlock_owners)
    ]


def build_anthropic_tools(*, unlock_owners: bool = False) -> list[dict[str, Any]]:
    """Returns Anthropic Messages API `input_schema` tool schemas."""
    return [
        {
            "name": spec["name"],
            "description": spec["description"],
            "input_schema": spec["parameters"],
        }
        for spec in _filtered_specs(unlock_owners=unlock_owners)
    ]


class GuardedToolDispatcher:
    """
    Executes Dealport tool calls while enforcing:
    1. Workspace `blocklist` anti-collision shield ($0.00)
    2. Opt-in `--unlock-owners` gate for `find_owner`
    3. Explicit `--max-usd` budget ceiling via `BudgetTracker`
    """

    def __init__(
        self,
        client: DealportMiniClient,
        *,
        budget: BudgetTracker | None = None,
        blocklist: BlocklistIndex | None = None,
        unlock_owners: bool = False,
    ) -> None:
        self.client = client
        self.budget = budget or BudgetTracker(None)
        self.blocklist = blocklist
        self.unlock_owners = unlock_owners
        self.known_companies: dict[str, dict[str, Any]] = {}

    def dispatch(self, name: str, raw_args: dict[str, Any] | str | None = None) -> dict[str, Any]:
        if isinstance(raw_args, str):
            args: dict[str, Any] = json.loads(raw_args) if raw_args.strip() else {}
        else:
            args = dict(raw_args or {})

        if name in OWNER_TOOLS:
            if not self.unlock_owners:
                return {
                    "blocked": True,
                    "reason": "owners_locked",
                    "message": "Pass --unlock-owners --max-usd <cap> to authorize verified owner lookups ($0.09 hit / $0.00 miss).",
                    "cost_usd": 0.0,
                }
            if self.budget.max_usd is None:
                raise RuntimeError("Explicit --max-usd <cap> is required before calling find_owner.")

        target_cid = args.get("company_id") or args.get("record_id")
        if target_cid and self.blocklist and name != "list_blocklist":
            known = self.known_companies.get(str(target_cid), {})
            hit = self.blocklist.match(
                company_id=str(target_cid),
                domain=known.get("website") or args.get("domain"),
                name=known.get("name"),
            )
            if hit:
                return {
                    "blocked": True,
                    "reason": f"blocklist_{hit['reason']}",
                    "company_id": str(target_cid),
                    "message": f"Skipped blocklisted company ({hit['reason']}).",
                    "cost_usd": 0.0,
                }

        unit_est = ESTIMATED_MAX_TOOL_USD.get(name, 0.01)
        if name in ("search_companies", "search_market_records"):
            est_cost = unit_est * max(1, int(args.get("limit") or 5))
        elif name == "fetch_company_pages":
            est_cost = unit_est * max(1, len(args.get("company_ids") or [1]))
        else:
            est_cost = unit_est

        if est_cost > 0 and not self.budget.can_afford(est_cost):
            return {
                "blocked": True,
                "reason": "budget_cap_reached",
                "message": f"Halted {name}: requires up to {format_usd(est_cost)}, remaining cap is {format_usd(self.budget.remaining_usd)}.",
                "cost_usd": 0.0,
            }

        if name == "preview_companies":
            res = self.client.preview_companies(**args) if self.client.api_key else self.client.keyless_preview_companies(**args)
        elif name == "preview_market_records":
            res = self.client.preview_market_records(**args) if self.client.api_key else self.client.keyless_preview_market_records(**args)
        elif name == "list_blocklist":
            res = self.client.list_blocklist()
        elif name == "search_companies":
            res = self.client.search_companies(**args)
            for co in res.get("data", []) or []:
                if isinstance(co, dict) and co.get("id"):
                    self.known_companies[str(co["id"])] = co
        elif name == "search_market_records":
            res = self.client.search_market_records(**args)
        elif name == "lookup_property":
            res = self.client.lookup_property(**args)
        elif name == "find_connection":
            res = self.client.find_connection(**args)
        elif name == "get_record":
            res = self.client.get_record(str(args["record_id"]))
        elif name == "fetch_company_pages":
            res = self.client.fetch_company_pages(list(args.get("company_ids") or []), args.get("paths"))
        elif name == "annotate_companies":
            items = args.get("items") or [
                {
                    "company_id": args["company_id"],
                    "score": int(args["score"]),
                    "verdict": args["verdict"],
                    "rationale": args["rationale"],
                }
            ]
            res = self.client.annotate_companies(project_name=str(args["project_name"]), items=items)
        elif name == "what_changed":
            res = self.client.what_changed(
                days=int(args.get("days", 7)),
                limit=int(args.get("limit", 50)),
                project_id=args.get("project_id"),
            )
        elif name == "find_owner":
            res = self.client.find_owner(str(args["company_id"]))
        elif name == "resolve_llc_owner":
            res = self.client.resolve_llc_owner(**args)
        else:
            raise ValueError(f"Unsupported Dealport tool: {name}")

        actual_cost = 0.0
        data_field = res.get("data")
        if isinstance(res.get("cost_usd"), (int, float)):
            actual_cost = float(res["cost_usd"])
        elif isinstance(data_field, dict) and isinstance(data_field.get("cost_usd"), (int, float)):
            actual_cost = float(data_field["cost_usd"])
        elif name in ("search_companies", "search_market_records") and isinstance(data_field, list):
            actual_cost = round(len(data_field) * 0.01, 4)

        self.budget.record(name, actual_cost, {"args": args})
        return res


class DealportStructuredTool:
    """
    Zero-dependency LangChain / LangGraph `StructuredTool`-compatible adapter.
    When `langchain_core` is installed, `.to_langchain()` upgrades to native `StructuredTool`.
    """

    def __init__(self, name: str, description: str, parameters: dict[str, Any], fn: Callable[..., dict[str, Any]]) -> None:
        self.name = name
        self.description = description
        self.args_schema = parameters
        self._fn = fn

    def invoke(self, tool_input: dict[str, Any] | str | None = None) -> dict[str, Any]:
        if isinstance(tool_input, str):
            parsed = json.loads(tool_input) if tool_input.strip() else {}
            return self._fn(**parsed)
        return self._fn(**(tool_input or {}))

    def __call__(self, **kwargs: Any) -> dict[str, Any]:
        return self._fn(**kwargs)

    def to_langchain(self) -> Any:
        from langchain_core.tools import StructuredTool  # type: ignore[import-not-found]

        return StructuredTool.from_function(func=self._fn, name=self.name, description=self.description)


class DealportCrewTool:
    """Zero-dependency CrewAI `BaseTool`-compatible tool wrapper."""

    def __init__(self, name: str, description: str, parameters: dict[str, Any], fn: Callable[..., dict[str, Any]]) -> None:
        self.name = name
        self.description = description
        self.parameters = parameters
        self._fn = fn

    def run(self, **kwargs: Any) -> dict[str, Any]:
        return self._fn(**kwargs)

    def __call__(self, **kwargs: Any) -> dict[str, Any]:
        return self._fn(**kwargs)


def build_langchain_tools(
    client: DealportMiniClient,
    *,
    budget: BudgetTracker | None = None,
    blocklist: BlocklistIndex | None = None,
    unlock_owners: bool = False,
) -> dict[str, DealportStructuredTool]:
    """Builds guarded LangChain / LangGraph tool objects keyed by tool name."""
    dispatcher = GuardedToolDispatcher(client, budget=budget, blocklist=blocklist, unlock_owners=unlock_owners)
    tools: dict[str, DealportStructuredTool] = {}
    for spec in _filtered_specs(unlock_owners=unlock_owners):
        tool_name = spec["name"]
        tools[tool_name] = DealportStructuredTool(
            name=tool_name,
            description=spec["description"],
            parameters=spec["parameters"],
            fn=lambda _n=tool_name, **kw: dispatcher.dispatch(_n, kw),
        )
    return tools


def build_crewai_tools(
    client: DealportMiniClient,
    *,
    budget: BudgetTracker | None = None,
    blocklist: BlocklistIndex | None = None,
    unlock_owners: bool = False,
) -> list[DealportCrewTool]:
    """Builds guarded CrewAI tool wrappers ready for `Agent(tools=...)`."""
    dispatcher = GuardedToolDispatcher(client, budget=budget, blocklist=blocklist, unlock_owners=unlock_owners)
    return [
        DealportCrewTool(
            name=spec["name"],
            description=spec["description"],
            parameters=spec["parameters"],
            fn=lambda _n=spec["name"], **kw: dispatcher.dispatch(_n, kw),
        )
        for spec in _filtered_specs(unlock_owners=unlock_owners)
    ]


def build_buybox_crew_spec(*, unlock_owners: bool = False) -> list[dict[str, Any]]:
    """Defines the 3-agent PE & Search Fund origination crew topology."""
    agents = [
        {
            "id": "market_sizing_analyst",
            "role": "Dealport Market Sizing & Exclusion Analyst",
            "goal": "Size the target buy-box for $0.00 via preview_companies and load workspace list_blocklist exclusions.",
            "tools": ["preview_companies", "list_blocklist"],
        },
        {
            "id": "playbook_underwriter",
            "role": "Dealport Playbook Underwriter",
            "goal": "Open non-blocklisted candidate Records and website pages, verify filed/observed citations, and persist 0-100 scores into a Dealport Project ($0.00).",
            "tools": ["search_companies", "get_record", "fetch_company_pages", "annotate_companies"],
        },
    ]
    if unlock_owners:
        agents.append(
            {
                "id": "principal_verification_specialist",
                "role": "Dealport Principal Verification Specialist",
                "goal": "Resolve verified human owner direct phone and email ($0.09 hit / $0.00 miss) strictly for priority/qualified candidates within --max-usd.",
                "tools": ["find_owner"],
            }
        )
    return agents


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    trimmed = str(raw_text or "").strip()
    if not trimmed:
        return {"summary": "", "candidates": []}
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", trimmed, re.IGNORECASE)
    candidate = fenced.group(1).strip() if fenced else trimmed
    try:
        return json.loads(candidate)
    except Exception:
        return {"summary": trimmed, "candidates": []}


def run_multi_agent_buybox_pipeline(
    client: DealportMiniClient,
    *,
    playbook: dict[str, Any],
    filters: dict[str, Any],
    project_name: str,
    budget: BudgetTracker,
    blocklist: BlocklistIndex,
    unlock_owners: bool = False,
    provider: str = "openai",
    llm_api_key: str | None = None,
    llm_base_url: str | None = None,
    model: str | None = None,
    max_turns: int = 10,
) -> dict[str, Any]:
    """
    Executes an autonomous OpenAI or Anthropic multi-turn tool-calling buy-box session
    using `GuardedToolDispatcher` and the 3-agent Crew role contract.
    """
    dispatcher = GuardedToolDispatcher(client, budget=budget, blocklist=blocklist, unlock_owners=unlock_owners)
    crew_spec = build_buybox_crew_spec(unlock_owners=unlock_owners)
    tool_trace: list[dict[str, Any]] = []

    system_prompt = "\n".join(
        [
            f"You coordinate a 3-specialist Dealport V4 origination crew executing Playbook '{playbook['name']}'.",
            f"Crew topology: {json.dumps(crew_spec)}",
            "Rules:",
            "1. Skip any company matching workspace list_blocklist.",
            "2. Preserve primary filing URLs and basis markers (filed, observed, estimate).",
            f"3. Persist 0-100 scores and verdicts (priority, qualified, watch, pass) into Project '{project_name}' via annotate_companies ($0.00).",
            (
                f"4. Unlock verified human owners via find_owner ($0.09 hit / $0.00 miss) within {format_usd(budget.max_usd)}."
                if unlock_owners
                else "4. Do NOT call find_owner."
            ),
            "5. Return final JSON: {\"summary\": str, \"candidates\": [{\"company_id\": str, \"name\": str, \"score\": int, \"verdict\": str, \"rationale\": str, \"citations\": [str], \"owner\": object|null}]}",
        ]
    )
    user_payload = json.dumps(
        {
            "filters": filters,
            "project_name": project_name,
            "unlock_owners": unlock_owners,
            "max_usd": budget.max_usd,
            "positive_keywords": playbook.get("positive_keywords", []),
            "negative_keywords": playbook.get("negative_keywords", []),
        }
    )

    if provider == "anthropic":
        resolved_key = llm_api_key or os.environ.get("ANTHROPIC_API_KEY", "")
        if not resolved_key:
            raise RuntimeError("Missing ANTHROPIC_API_KEY for provider='anthropic'.")
        endpoint = f"{(llm_base_url or os.environ.get('ANTHROPIC_BASE_URL') or 'https://api.anthropic.com/v1').rstrip('/')}/messages"
        messages: list[dict[str, Any]] = [{"role": "user", "content": user_payload}]
        anth_tools = build_anthropic_tools(unlock_owners=unlock_owners)

        for turn in range(max_turns):
            req = urllib.request.Request(
                endpoint,
                data=json.dumps(
                    {
                        "model": model or os.environ.get("ANTHROPIC_MODEL") or "claude-sonnet-4-20250514",
                        "max_tokens": 2048,
                        "system": system_prompt,
                        "tools": anth_tools,
                        "messages": messages,
                    }
                ).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "x-api-key": resolved_key,
                    "anthropic-version": "2023-06-01",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                payload = json.loads(resp.read().decode("utf-8"))

            content_blocks = payload.get("content") or []
            messages.append({"role": "assistant", "content": content_blocks})
            tool_uses = [b for b in content_blocks if b.get("type") == "tool_use"]
            if not tool_uses:
                text_block = next((b for b in content_blocks if b.get("type") == "text"), {})
                return {
                    "provider": "anthropic",
                    "crew": crew_spec,
                    "turns": turn + 1,
                    "tool_trace": tool_trace,
                    "final_output": _extract_json_object(text_block.get("text", "")),
                }

            tool_results = []
            for call in tool_uses:
                result = dispatcher.dispatch(call["name"], call.get("input") or {})
                tool_trace.append({"name": call["name"], "args": call.get("input"), "result": result})
                tool_results.append(
                    {"type": "tool_result", "tool_use_id": call["id"], "content": json.dumps(result)}
                )
            messages.append({"role": "user", "content": tool_results})
        raise RuntimeError(f"Anthropic multi-agent loop exceeded {max_turns} turns.")

    resolved_key = llm_api_key or os.environ.get("OPENAI_API_KEY", "")
    if not resolved_key:
        raise RuntimeError("Missing OPENAI_API_KEY for provider='openai'.")
    endpoint = f"{(llm_base_url or os.environ.get('OPENAI_BASE_URL') or 'https://api.openai.com/v1').rstrip('/')}/chat/completions"
    oa_messages: list[dict[str, Any]] = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_payload},
    ]
    oa_tools = build_openai_tools(unlock_owners=unlock_owners)

    for turn in range(max_turns):
        req = urllib.request.Request(
            endpoint,
            data=json.dumps(
                {
                    "model": model or os.environ.get("OPENAI_MODEL") or "gpt-4.1-mini",
                    "tools": oa_tools,
                    "messages": oa_messages,
                }
            ).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {resolved_key}",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=60) as resp:
            payload = json.loads(resp.read().decode("utf-8"))

        msg = (payload.get("choices") or [{}])[0].get("message") or {}
        oa_messages.append(msg)
        tool_calls = msg.get("tool_calls") or []
        if not tool_calls:
            return {
                "provider": "openai",
                "crew": crew_spec,
                "turns": turn + 1,
                "tool_trace": tool_trace,
                "final_output": _extract_json_object(msg.get("content") or ""),
            }

        for tc in tool_calls:
            fn_name = tc["function"]["name"]
            fn_args = json.loads(tc["function"]["arguments"]) if tc["function"].get("arguments") else {}
            result = dispatcher.dispatch(fn_name, fn_args)
            tool_trace.append({"name": fn_name, "args": fn_args, "result": result})
            oa_messages.append(
                {"role": "tool", "tool_call_id": tc["id"], "content": json.dumps(result)}
            )

    raise RuntimeError(f"OpenAI multi-agent loop exceeded {max_turns} turns.")
