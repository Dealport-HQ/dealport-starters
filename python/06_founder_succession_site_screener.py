#!/usr/bin/env python3
"""
CLI entry point for Dealport V4 Starter Kit 06: 20+ Year Founder Succession & Facility Site Screener.
"""

from __future__ import annotations

import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from python.founder_succession_screener import (  # noqa: E402
    DEFAULT_SAMPLE_SITES_CSV,
    is_entity_name,
    is_role_mailbox,
    main,
    render_succession_site_brief_markdown,
    resolve_succession_query_filters,
    run_founder_succession_site_screener,
    summarize_site_intelligence,
)

__all__ = [
    "DEFAULT_SAMPLE_SITES_CSV",
    "is_entity_name",
    "is_role_mailbox",
    "main",
    "render_succession_site_brief_markdown",
    "resolve_succession_query_filters",
    "run_founder_succession_site_screener",
    "summarize_site_intelligence",
]

if __name__ == "__main__":
    raise SystemExit(main())
