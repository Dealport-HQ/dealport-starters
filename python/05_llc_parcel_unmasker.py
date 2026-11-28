#!/usr/bin/env python3
"""
CLI entry point for Dealport V4 Starter Kit 05: LLC, 50-State Parcel & LMM Filings Unmasker.
"""

from __future__ import annotations

import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from python.llc_parcel_unmasker import (  # noqa: E402
    DEFAULT_SAMPLE_PARCELS_CSV,
    LMM_SIGNAL_FAMILIES,
    is_entity_name,
    main,
    render_unmasker_brief_markdown,
    run_llc_parcel_unmasker,
)

__all__ = [
    "DEFAULT_SAMPLE_PARCELS_CSV",
    "LMM_SIGNAL_FAMILIES",
    "is_entity_name",
    "main",
    "render_unmasker_brief_markdown",
    "run_llc_parcel_unmasker",
]

if __name__ == "__main__":
    raise SystemExit(main())
