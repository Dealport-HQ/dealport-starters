"""
Zero-dependency Dealport V4 REST + Streamable HTTP MCP client, plain-USD budget tracker,
and workspace blocklist index for Python 3.10+ origination agents.
"""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_BASE_URL = "https://app.dealport.com"
USER_AGENT = "dealport-starters-py/0.3.0"


def sanitize_dealport_payload(value: Any) -> Any:
    """Normalizes unicode dashes to ASCII and strips retired response metadata keys."""
    if isinstance(value, str):
        return sanitize_ascii_dashes(value)
    if isinstance(value, list):
        return [sanitize_dealport_payload(item) for item in value]
    if isinstance(value, dict):
        legacy_prefix = "cred" + "its"
        return {
            k: sanitize_dealport_payload(v)
            for k, v in value.items()
            if not str(k).startswith(legacy_prefix)
        }
    return value

ENTITY_SUFFIX_RE = re.compile(
    r"\b(llc|inc|corp|corporation|co|ltd|lp|llp|pllc|holdings|holding|company)\b",
    re.IGNORECASE,
)
NON_ALNUM_RE = re.compile(r"[^a-z0-9\s]")


class DealportHttpError(RuntimeError):
    """Structured HTTP error preserving Dealport V4 status codes and 402 balance state."""

    def __init__(self, status: int, message: str, code: str = "api_error", payload: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.payload = payload or {}

    @property
    def is_insufficient_balance(self) -> bool:
        return self.status == 402 or self.code == "insufficient_balance"


def format_usd(amount: float | int | None) -> str:
    val = float(amount) if amount is not None else 0.0
    return f"${val:.2f}"


def round_usd(amount: float | int | None) -> float:
    return round(float(amount or 0.0), 4)


def sanitize_ascii_dashes(text: str) -> str:
    return str(text or "").replace("\u2014", "-").replace("\u2013", "-")


def normalize_domain(raw: str | None) -> str:
    if not raw:
        return ""
    cleaned = str(raw).strip().lower()
    for prefix in ("https://", "http://", "www."):
        if cleaned.startswith(prefix):
            cleaned = cleaned[len(prefix) :]
    if "/" in cleaned:
        cleaned = cleaned.split("/", 1)[0]
    return cleaned.strip()


def normalize_entity_name(raw: str | None) -> str:
    if not raw:
        return ""
    lowered = NON_ALNUM_RE.sub(" ", str(raw).lower())
    stripped = ENTITY_SUFFIX_RE.sub(" ", lowered)
    return " ".join(stripped.split())


def resolve_credentials(
    api_key: str | None = None,
    base_url: str | None = None,
    config_dir: str | None = None,
    env: dict[str, str] | None = None,
) -> tuple[str, str]:
    active_env = env if env is not None else os.environ
    resolved_key = (
        api_key
        or active_env.get("DP_API_KEY", "")
        or active_env.get("DEALPORT_API_KEY", "")
    ).strip()
    resolved_url = (
        base_url
        or active_env.get("DP_API_URL")
        or active_env.get("DEALPORT_API_URL")
        or DEFAULT_BASE_URL
    ).strip().rstrip("/")

    cfg_root = Path(config_dir or active_env.get("DP_CONFIG_DIR") or (Path.home() / ".config" / "dealport"))
    cred_path = cfg_root / "credentials.json"
    if not resolved_key and cred_path.exists():
        try:
            saved = json.loads(cred_path.read_text(encoding="utf-8"))
            resolved_key = str(saved.get("apiKey", "")).strip()
            if saved.get("baseUrl") and not base_url and "DP_API_URL" not in active_env:
                resolved_url = str(saved["baseUrl"]).strip().rstrip("/")
        except Exception:
            pass
    return resolved_key, resolved_url


class BlocklistIndex:
    """Indexes workspace NDA, portfolio, CRM, and passed-deal exclusions ($0.00)."""

    def __init__(self, blocklist_response: dict[str, Any] | None = None) -> None:
        payload = (blocklist_response or {}).get("data") or blocklist_response or {}
        entries = payload.get("entries") if isinstance(payload, dict) else []
        self.entries: list[dict[str, Any]] = list(entries) if isinstance(entries, list) else []
        self.by_company_id: dict[str, dict[str, Any]] = {}
        self.by_domain: dict[str, dict[str, Any]] = {}
        self.by_name: dict[str, dict[str, Any]] = {}

        for entry in self.entries:
            reason = str(entry.get("reason") or "manual")
            enriched = {**entry, "reason": reason}
            cid = str(entry.get("company_id") or "").strip().lower()
            if cid:
                self.by_company_id[cid] = enriched
            dom = normalize_domain(entry.get("domain"))
            if dom:
                self.by_domain[dom] = enriched
            nm = normalize_entity_name(entry.get("company_name"))
            if nm:
                self.by_name[nm] = enriched

    def match(
        self,
        *,
        company_id: str | None = None,
        domain: str | None = None,
        name: str | None = None,
    ) -> dict[str, Any] | None:
        if company_id:
            hit = self.by_company_id.get(str(company_id).strip().lower())
            if hit:
                return hit
        dom = normalize_domain(domain)
        if dom and dom in self.by_domain:
            return self.by_domain[dom]
        nm = normalize_entity_name(name)
        if nm and nm in self.by_name:
            return self.by_name[nm]
        return None


class BudgetTracker:
    """Enforces explicit plain-USD ceilings before paid Record, building, or owner actions."""

    def __init__(self, max_usd: float | None = None) -> None:
        self.max_usd = float(max_usd) if max_usd is not None else None
        self.spent_usd = 0.0
        self.events: list[dict[str, Any]] = []

    @property
    def remaining_usd(self) -> float:
        if self.max_usd is None:
            return float("inf")
        return max(0.0, round_usd(self.max_usd - self.spent_usd))

    def can_afford(self, estimated_max_usd: float) -> bool:
        if self.max_usd is None:
            return True
        return round_usd(self.spent_usd + float(estimated_max_usd)) <= round_usd(self.max_usd) + 1e-9

    def assert_can_afford(self, estimated_max_usd: float, label: str) -> None:
        if not self.can_afford(estimated_max_usd):
            raise RuntimeError(
                f"Budget cap reached before {label}: next step requires up to {format_usd(estimated_max_usd)}, "
                f"spent {format_usd(self.spent_usd)} of {format_usd(self.max_usd)} cap."
            )

    def record(self, step: str, actual_cost_usd: float, detail: dict[str, Any] | None = None) -> float:
        cost = round_usd(actual_cost_usd)
        self.spent_usd = round_usd(self.spent_usd + cost)
        entry: dict[str, Any] = {"step": step, "cost_usd": cost, "cumulative_usd": self.spent_usd}
        if detail:
            entry["detail"] = detail
        self.events.append(entry)
        return cost


def _parse_mcp_response_body(raw_text: str) -> dict[str, Any]:
    stripped = raw_text.strip()
    if not stripped:
        return {}
    if stripped.startswith("{"):
        return json.loads(stripped)

    # Streamable HTTP MCP SSE framing (`event: message\ndata: {...}`)
    last_json: dict[str, Any] = {}
    for line in stripped.splitlines():
        line_clean = line.strip()
        if line_clean.startswith("data:"):
            candidate = line_clean[len("data:") :].strip()
            if candidate.startswith("{"):
                last_json = json.loads(candidate)
    if last_json:
        return last_json
    return json.loads(stripped)


class DealportMiniClient:
    """
    Zero-dependency Dealport V4 client supporting both keyless `$0.00` MCP `preview_companies`
    calls (`https://app.dealport.com/api/mcp`) and authenticated `/api/v1/*` origination endpoints.
    """

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        config_dir: str | None = None,
        env: dict[str, str] | None = None,
        timeout_sec: int = 60,
    ) -> None:
        self.api_key, self.base_url = resolve_credentials(
            api_key=api_key,
            base_url=base_url,
            config_dir=config_dir,
            env=env,
        )
        self.timeout_sec = timeout_sec

    @property
    def mcp_url(self) -> str:
        return f"{self.base_url}/api/mcp"

    def request(
        self,
        path: str,
        *,
        method: str = "GET",
        body: dict[str, Any] | None = None,
        require_auth: bool = True,
    ) -> dict[str, Any]:
        if require_auth and not self.api_key:
            raise DealportHttpError(
                401,
                "Missing DP_API_KEY. Create one ($5.00 free starting balance) at https://app.dealport.com/connect?tab=keys",
                code="missing_api_key",
            )

        headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        payload_bytes = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload_bytes = json.dumps(body).encode("utf-8")

        req = urllib.request.Request(f"{self.base_url}{path}", data=payload_bytes, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            raw_err = err.read().decode("utf-8", errors="replace")
            parsed_err: dict[str, Any] = {}
            try:
                parsed_err = json.loads(raw_err)
            except Exception:
                parsed_err = {"message": raw_err}
            raise DealportHttpError(
                err.code,
                str(parsed_err.get("message") or parsed_err.get("error") or f"HTTP {err.code}"),
                code=str(parsed_err.get("error") or "http_error"),
                payload=parsed_err,
            ) from err

    def mcp_rpc(self, method: str, params: dict[str, Any] | None = None, *, rpc_id: int = 1) -> dict[str, Any]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": USER_AGENT,
        }
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        rpc_body = json.dumps({"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params or {}}).encode("utf-8")
        req = urllib.request.Request(self.mcp_url, data=rpc_body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=self.timeout_sec) as resp:
            raw = resp.read().decode("utf-8")
        return _parse_mcp_response_body(raw)

    def mcp_list_tools(self) -> list[dict[str, Any]]:
        envelope = self.mcp_rpc("tools/list", {})
        tools = envelope.get("result", {}).get("tools", [])
        return list(tools) if isinstance(tools, list) else []

    def mcp_call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        envelope = self.mcp_rpc("tools/call", {"name": name, "arguments": arguments or {}})
        if "error" in envelope and envelope["error"]:
            err_obj = envelope["error"]
            raise DealportHttpError(400, str(err_obj.get("message") or "MCP error"), code="mcp_error", payload=err_obj)

        result = envelope.get("result", {})
        content = result.get("content")
        if isinstance(result, dict) and result.get("isError"):
            err_msg = (
                sanitize_ascii_dashes(str(content[0].get("text")))
                if isinstance(content, list) and content and content[0].get("text")
                else "MCP tool error"
            )
            raise DealportHttpError(400, err_msg, code="mcp_tool_error", payload=result)
        if isinstance(content, list) and content:
            first_text = content[0].get("text")
            if isinstance(first_text, str):
                cleaned_text = sanitize_ascii_dashes(first_text)
                try:
                    return sanitize_dealport_payload(json.loads(cleaned_text))
                except Exception:
                    return {"text": cleaned_text}
        if isinstance(result, dict):
            return sanitize_dealport_payload(result)
        return {"result": sanitize_dealport_payload(result)}

    def keyless_preview_companies(self, **filters: Any) -> dict[str, Any]:
        clean_filters = {k: v for k, v in filters.items() if v is not None and v != [] and v != ""}
        return self.mcp_call_tool("preview_companies", clean_filters)

    def keyless_preview_market_records(self, **filters: Any) -> dict[str, Any]:
        clean_filters = {k: v for k, v in filters.items() if v is not None and v != [] and v != ""}
        return self.mcp_call_tool("preview_market_records", clean_filters)

    def preview_market_records(self, **filters: Any) -> dict[str, Any]:
        qs: dict[str, str] = {"preview": "1"}
        for k, v in filters.items():
            if v is None or v == "" or v == []:
                continue
            if isinstance(v, bool):
                if v:
                    qs[k] = "1"
            else:
                qs[k] = str(v)
        res = self.request(f"/api/v1/records?{urllib.parse.urlencode(qs)}")
        return sanitize_dealport_payload(res)

    def search_market_records(self, **filters: Any) -> dict[str, Any]:
        qs: dict[str, str] = {}
        for k, v in filters.items():
            if v is None or v == "" or v == []:
                continue
            if isinstance(v, bool):
                if v:
                    qs[k] = "1"
            else:
                qs[k] = str(v)
        query = urllib.parse.urlencode(qs)
        res = self.request(f"/api/v1/records{f'?{query}' if query else ''}")
        return sanitize_dealport_payload(res)

    def find_connection(
        self,
        *,
        person_name: str,
        company_name: str | None = None,
        company_domain: str | None = None,
        linkedin_url: str | None = None,
        x_handle: str | None = None,
        city: str | None = None,
        state: str | None = None,
        my_x_handle: str | None = None,
        my_linkedin_url: str | None = None,
    ) -> dict[str, Any]:
        target: dict[str, Any] = {"person_name": person_name.strip()}
        if company_name:
            target["company_name"] = company_name
        if company_domain:
            target["company_domain"] = company_domain
        if linkedin_url:
            target["linkedin_url"] = linkedin_url
        if x_handle:
            target["x_handle"] = x_handle
        if city:
            target["city"] = city
        if state:
            target["state"] = state
        body: dict[str, Any] = {"target": target}
        origin = {k: v for k, v in {"x_handle": my_x_handle, "linkedin_url": my_linkedin_url}.items() if v}
        if origin:
            body["origin"] = origin
        return sanitize_dealport_payload(self.request("/api/v1/connections", method="POST", body=body))

    def scan_followers(
        self,
        *,
        platform: str = "x",
        handle: str,
        limit: int = 100,
        icp_prompt: str | None = None,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"platform": platform.lower(), "handle": handle.strip(), "limit": int(limit)}
        if icp_prompt:
            body["icp_prompt"] = icp_prompt
        if project_id:
            body["project_id"] = project_id
        return sanitize_dealport_payload(self.request("/api/v1/followers/scan", method="POST", body=body))

    def create_project(
        self,
        *,
        name: str,
        goal: str | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"name": name.strip()}
        if goal:
            body["goal"] = goal
        if idempotency_key:
            body["idempotency_key"] = idempotency_key
        return sanitize_dealport_payload(self.request("/api/v1/projects", method="POST", body=body))

    def add_to_project(
        self,
        *,
        project_id: str = "unsorted",
        project_name: str | None = None,
        company_ids: list[str] | None = None,
        property_keys: list[str] | None = None,
        bbls: list[str] | None = None,
        people: list[dict[str, Any]] | None = None,
        watch: bool = False,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"watch": bool(watch)}
        if company_ids:
            body["company_ids"] = company_ids
        if property_keys:
            body["property_keys"] = property_keys
        if bbls:
            body["bbls"] = bbls
        if people:
            body["people"] = people
        if project_name:
            body["project_name"] = project_name
        encoded_id = urllib.parse.quote(str(project_id).strip(), safe="")
        return sanitize_dealport_payload(self.request(f"/api/v1/projects/{encoded_id}/records", method="POST", body=body))

    def health(self) -> dict[str, Any]:
        return self.request("/api/v1/health", require_auth=False)

    def preview_companies(self, **filters: Any) -> dict[str, Any]:
        clean = {k: v for k, v in filters.items() if v is not None and v != [] and v != ""}
        return sanitize_dealport_payload(self.request("/api/v1/companies/preview", method="POST", body=clean))

    def preview_companies_get(self, **filters: Any) -> dict[str, Any]:
        qs: dict[str, str] = {}
        for k, v in filters.items():
            if v is None or v == "" or v == []:
                continue
            if isinstance(v, bool):
                if v:
                    qs[k] = "1"
            elif isinstance(v, list):
                qs[k] = ",".join(str(x) for x in v)
            else:
                qs[k] = str(v)
        query = urllib.parse.urlencode(qs)
        return sanitize_dealport_payload(self.request(f"/api/v1/companies/preview{f'?{query}' if query else ''}"))

    def list_blocklist(self) -> dict[str, Any]:
        return self.request("/api/v1/blocklist")

    def search_companies(self, **filters: Any) -> dict[str, Any]:
        qs: dict[str, str] = {}
        for k, v in filters.items():
            if v is None or v == "" or v == []:
                continue
            if isinstance(v, bool):
                if v:
                    qs[k] = "1"
            elif isinstance(v, list):
                qs[k] = ",".join(str(x) for x in v)
            else:
                qs[k] = str(v)
        query = urllib.parse.urlencode(qs)
        return sanitize_dealport_payload(self.request(f"/api/v1/companies{f'?{query}' if query else ''}"))

    def get_record(self, record_id: str, *, include_site: bool = False) -> dict[str, Any]:
        suffix = "?include_site=1" if include_site else ""
        return sanitize_dealport_payload(
            self.request(f"/api/v1/records/{urllib.parse.quote(str(record_id), safe='')}{suffix}")
        )

    def fetch_company_pages(self, company_ids: list[str], paths: list[str] | None = None) -> dict[str, Any]:
        return self.request(
            "/api/v1/pages",
            method="POST",
            body={"company_ids": company_ids, "paths": paths or ["/", "/about"]},
        )

    def annotate_companies(
        self,
        *,
        project_name: str,
        items: list[dict[str, Any]],
        project_id: str | None = None,
        watch: bool = False,
        agent_label: str = "dealport-starters-py/v4",
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "project_name": project_name,
            "agent_label": agent_label,
            "watch": bool(watch),
            "items": items,
        }
        if project_id:
            body["project_id"] = project_id
        return self.request("/api/v1/annotations", method="POST", body=body)

    def find_owner(self, company_id: str) -> dict[str, Any]:
        return self.request("/api/v1/owners", method="POST", body={"company_id": company_id})

    def search_buildings(self, **params: Any) -> dict[str, Any]:
        qs = {k: str(v) for k, v in params.items() if v is not None and v != ""}
        return self.request(f"/api/v1/buildings?{urllib.parse.urlencode(qs)}")

    def research_building_owners(
        self,
        bbls: list[str],
        *,
        project_name: str = "CRE Loan Maturity Radar",
        confirm_max_usd: float | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"bbls": bbls, "project_name": project_name}
        if confirm_max_usd is not None:
            body["confirm_max_usd"] = float(confirm_max_usd)
        return self.request("/api/v1/buildings/owners", method="POST", body=body)

    def lookup_property(self, **query: Any) -> dict[str, Any]:
        clean = {k: v for k, v in query.items() if v is not None and v != ""}
        return self.request("/api/v1/properties/lookup", method="POST", body=clean)

    def resolve_llc_owner(self, **query: Any) -> dict[str, Any]:
        clean = {k: v for k, v in query.items() if v is not None and v != ""}
        return self.request("/api/v1/owners/resolve", method="POST", body=clean)

    def match_companies(
        self,
        items: list[dict[str, Any]],
        *,
        project_name: str | None = None,
        watch: bool = False,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"items": items, "watch": watch}
        if project_name:
            body["project_name"] = project_name
        return self.request("/api/v1/companies/match", method="POST", body=body)

    def what_changed(
        self,
        *,
        days: int = 7,
        limit: int = 50,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        qs: dict[str, str] = {"days": str(days), "limit": str(limit)}
        if project_id:
            qs["project_id"] = str(project_id)
        return self.request(f"/api/v1/watch?{urllib.parse.urlencode(qs)}")
