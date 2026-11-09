"""The Python client of Prefbase: typed preferences with a cache, a copy on disk and safe fallbacks.

Standard library only. See README.md for the quickstart and the failure behaviour.
"""

from __future__ import annotations

from ._state import (
    Deprecation,
    Explanation,
    FunctionExplanation,
    OptionItem,
    Options,
    PreferenceMeta,
    SegmentState,
)
from .client import Prefbase, SegmentHandle, UserHandle
from .errors import PrefbaseError, PrefbaseUnavailableError

__version__ = "0.1.0"

__all__ = [
    "Deprecation",
    "Explanation",
    "FunctionExplanation",
    "OptionItem",
    "Options",
    "Prefbase",
    "PrefbaseError",
    "PrefbaseUnavailableError",
    "PreferenceMeta",
    "SegmentHandle",
    "SegmentState",
    "UserHandle",
    "__version__",
]
