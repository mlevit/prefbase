"""What the SDK keeps of a segment, and what it hands to the caller."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Literal, NamedTuple, Optional, TypedDict, Union

MAX_SAFE_INTEGER = 2**53 - 1

#: Where the server's list of options or default comes from: ``function`` (the function's result, and its last run
#: succeeded), ``function_error`` (the last run failed, so the server serves the last good result, or the fallback when
#: there is none) or ``fallback`` (no run has finished yet, so the server serves the definition's fallback).
FunctionSource = Literal["function", "fallback", "function_error"]


class RawState(NamedTuple):
    """A segment as the server sent it, before the SDK checks it against the app's ``prefbase.json``."""

    values: Dict[str, Any]
    sources: Dict[str, str]
    meta: Dict[str, Any]
    revision: int


class Deprecation(TypedDict):
    """``meta[key]["deprecated"]``. The times are milliseconds since the epoch."""

    since: int
    sunset: Optional[int]
    replacedBy: Optional[str]


class PreferenceMeta(TypedDict, total=False):
    """``meta[key]``: what the server says about one key. A key with nothing to say has no entry."""

    #: The preference is deprecated.
    deprecated: Deprecation
    #: The server holds a stored value that no longer fits the current definition, and ignored it.
    invalid_override: bool
    #: The stored value fits the definition, but the preference's options function no longer offers it. The value is
    #: still served. A write that keeps it passes. A write that adds a value the options do not offer fails with
    #: ``not_offered``.
    not_offered: bool
    #: This key is an old key that a rename left behind. It has the value of the preference's current key, which this names.
    alias_of: str


@dataclass(frozen=True)
class SegmentState:
    """One segment, as ``get_all``, ``set``, ``unset``, ``reset`` and ``update`` return it.

    ``values`` maps a preference key to its value. ``sources`` says where each value comes from: ``user``,
    ``project``, ``default`` or ``incompatible`` (the server sent a value that does not fit the app's
    ``prefbase.json``, so the SDK used the app's own default). ``meta`` has ``deprecated``, ``invalid_override``,
    ``not_offered`` and ``alias_of`` for the keys that have something to say (see ``PreferenceMeta``). ``revision`` is
    the revision of the segment. ``stale`` is true when the SDK could not reach the server and answers from a stored
    copy or from ``prefbase.json``.

    The dictionaries are the caller's own copies. Changing them changes nothing in the SDK's cache.
    """

    values: Dict[str, Any]
    sources: Dict[str, str]
    meta: Dict[str, PreferenceMeta]
    revision: int
    stale: bool


class FunctionExplanation(TypedDict):
    """One function in an ``Explanation``. The names are the server's own."""

    source: FunctionSource
    #: When the served result was made, in milliseconds since the epoch. ``None`` while the fallback is served.
    fetchedAt: Optional[int]
    #: How old the served result is, in milliseconds. ``None`` while the fallback is served.
    ageMs: Optional[int]
    #: The result is past its TTL, or its last run failed.
    stale: bool
    #: The code of the last failed run, such as ``timeout``, or ``None``.
    error: Optional[str]


class _ExplanationFunctions(TypedDict, total=False):
    options: FunctionExplanation
    default: FunctionExplanation


class Explanation(TypedDict, total=False):
    """The answer of ``explain``: the server's dict as it is, so its keys keep the server's names."""

    key: str
    state: str
    type: str
    default: Any
    stored: Any
    stored_valid: Optional[bool]
    value: Any
    #: ``user``, ``project`` or ``default``.
    source: str
    #: Set when ``key`` is an old key that a rename left behind: the preference's current key.
    alias_of: str
    #: Only for a preference with functions: where each function's served result comes from, its age and its last error.
    functions: _ExplanationFunctions


@dataclass(frozen=True)
class OptionItem:
    """One option. ``label`` is the text to show, when the function gives one.

    What ``value`` is depends on the preference's type:

    - ``int``, ``double``, ``string``, ``bool``: a whole value (``int``, ``float``, ``str`` or ``bool``).
    - a ``list`` of scalars: one item. A ``list`` of objects: one whole item, a ``dict`` of the element's fields.
    - a ``map``: one key, a ``str``. Each entry's value still follows the element and the constraints.

    It is never ``None`` and never a list. A ``dict`` value is the caller's own copy: changing it changes nothing in
    the SDK's cache. The item itself cannot be assigned to, but an item with a ``dict`` value cannot be hashed.
    """

    value: Union[str, int, float, bool, Dict[str, Any]]
    label: Optional[str] = None


@dataclass(frozen=True)
class Options:
    """The answer of ``options(key)``: what a write of this preference may set now.

    ``items`` are the values on offer, each with its optional label. For a list preference, each new item of the list
    must be one of them. For a map, each new key must be one of them. ``source`` is where the list comes from: the server's ``function``, ``function_error`` or
    ``fallback``, or ``shipped`` (the fallback list of the app's ``prefbase.json``, because the SDK could not reach the
    server). ``fetched_at`` is when the function made the list, in milliseconds since the epoch, or ``None`` for a
    fallback list. ``fallback`` is true when ``items`` is a fallback list, not a function's result. ``stale`` is true
    when the list may be out of date: the server says so (the result is past its TTL, or the last run failed), or the
    SDK answers from a stored copy or from ``prefbase.json``.

    ``items`` is the caller's own list. Changing it changes nothing in the SDK's cache.
    """

    items: List[OptionItem]
    source: Union[FunctionSource, Literal["shipped"]]
    fetched_at: Optional[int]
    fallback: bool
    stale: bool


def parse_state(body: Any) -> Optional[RawState]:
    """Returns the body as a ``RawState`` when it has the shape of a segment, and None otherwise (an error body, a page)."""
    if not isinstance(body, dict):
        return None
    values, sources, meta, revision = body.get("values"), body.get("sources"), body.get("meta"), body.get("revision")
    if not (isinstance(values, dict) and isinstance(sources, dict) and isinstance(meta, dict)):
        return None
    if isinstance(revision, bool) or not isinstance(revision, int) or abs(revision) > MAX_SAFE_INTEGER:
        return None
    if not all(isinstance(source, str) for source in sources.values()):
        return None
    return RawState(values, sources, meta, revision)


def parse_definitions(body: Any) -> Optional[Dict[str, Any]]:
    """Returns the body when it has the shape of ``GET /definitions`` (a version and a list of segments), else None."""
    if not isinstance(body, dict) or not isinstance(body.get("segments"), list):
        return None
    version = body.get("definition_version")
    if isinstance(version, bool) or not isinstance(version, (int, float)):
        return None
    return body
