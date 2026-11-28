"""
Dealport V4 Python Multi-Agent Origination Starter Suite.

Zero external runtime dependencies (Python 3.10+ standard library), with built-in tool
adapters for OpenAI, Anthropic, LangChain / LangGraph, and CrewAI.
"""

from .llc_parcel_unmasker import (
    render_unmasker_brief_markdown,
    run_llc_parcel_unmasker,
)
from .multi_agent import (
    GuardedToolDispatcher,
    build_anthropic_tools,
    build_buybox_crew_spec,
    build_crewai_tools,
    build_langchain_tools,
    build_openai_tools,
    run_multi_agent_buybox_pipeline,
)
from .shared import (
    BlocklistIndex,
    BudgetTracker,
    DealportHttpError,
    DealportMiniClient,
    format_usd,
    normalize_domain,
    resolve_credentials,
)

__all__ = [
    "BlocklistIndex",
    "BudgetTracker",
    "DealportHttpError",
    "DealportMiniClient",
    "GuardedToolDispatcher",
    "build_anthropic_tools",
    "build_buybox_crew_spec",
    "build_crewai_tools",
    "build_langchain_tools",
    "build_openai_tools",
    "format_usd",
    "normalize_domain",
    "render_unmasker_brief_markdown",
    "resolve_credentials",
    "run_llc_parcel_unmasker",
    "run_multi_agent_buybox_pipeline",
]
