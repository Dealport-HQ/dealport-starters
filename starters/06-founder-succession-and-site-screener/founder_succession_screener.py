#!/usr/bin/env python3
"""
Companion Python 3.10+ entry point for Starter Kit 06 (`starters/06-founder-succession-and-site-screener/`).
"""

from __future__ import annotations

import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from python.founder_succession_screener import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
