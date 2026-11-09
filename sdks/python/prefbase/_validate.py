"""The SDK's mirror of the server's value rules.

``check_value`` accepts what the server accepts and refuses what it refuses, so the SDK can tell when a value that
the server sends does not fit the ``prefbase.json`` the app ships. It is a port of the Node SDK's ``checkValue``.
"""

from __future__ import annotations

import functools
import json
import math
import re
from typing import Any, Mapping, Optional, Pattern

#: The largest value, as UTF-8 JSON.
MAX_VALUE_BYTES = 64 * 1024
#: The longest string, in code points, that a pattern runs on when the definition sets no ``maxLength``.
PATTERN_INPUT_CAP = 1024
_MAX_SAFE_INTEGER = 2**53 - 1
_SCALARS = ("int", "double", "string", "bool")


def check_value(pref: Mapping[str, Any], value: Any) -> Optional[str]:
    """Checks a value against a preference of the app's ``prefbase.json``.

    - The seven types, exactly: an ``int`` refuses 2.5, strings and booleans. A ``double`` takes any finite number.
      A ``bool`` refuses 0 and 1. ``None`` fits only a ``nullable`` preference.
    - ``enum``, ``min``, ``max``, ``pattern`` and ``maxLength`` on a scalar, or on each item of a list or map of
      scalars. ``maxItems`` on a list or a map.
    - A list or map element that is a scalar, or an object of named scalar fields (no unknown fields, no missing
      required fields, an optional field may be absent but never null).
    - At most 64 KB of UTF-8 JSON. A pattern without ``maxLength`` runs on at most 1024 characters.

    A preference with an options function gets these checks and no other: the options on offer change on the server, so
    the SDK never checks a value against a list of them (the server does, and marks a stored value that is no longer
    offered with ``meta[key]["not_offered"]``).

    A ``function`` preference, and a type this SDK does not know, always fit: the SDK cannot check them, so it passes
    the value on. So does a definition that is malformed in a way that makes a check raise. A pattern is a JavaScript
    regular expression. The SDK runs it with Python's ``re``, and a pattern that ``re`` cannot compile checks nothing.

    Returns a short reason, or None when the value fits. The reason never repeats the value.
    """
    try:
        return _check(pref, value)
    except Exception:  # noqa: BLE001 - a malformed shipped definition must not break a read
        return None


def _check(pref: Mapping[str, Any], value: Any) -> Optional[str]:
    try:
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError, RecursionError):
        return "there is no JSON value"
    if len(text.encode("utf-8", "surrogatepass")) > MAX_VALUE_BYTES:
        return f"the value is larger than {MAX_VALUE_BYTES} bytes of JSON"
    if value is None:
        return None if pref.get("nullable") is True else "null is not allowed"

    constraints = pref.get("constraints")
    c: Mapping[str, Any] = constraints if isinstance(constraints, dict) else {}
    kind = pref.get("type")
    if kind in _SCALARS:
        return _check_scalar(kind, value, c, "")
    if kind == "list":
        if not isinstance(value, list):
            return "the value is not a list"
        max_items = c.get("maxItems")
        if max_items is not None and len(value) > max_items:
            return "the list has too many items"
        for i, item in enumerate(value):
            problem = _check_item(pref.get("element"), item, c, f"item {i}: ")
            if problem is not None:
                return problem
        return None
    if kind == "map":
        if not isinstance(value, dict):
            return "the value is not a map"
        max_items = c.get("maxItems")
        if max_items is not None and len(value) > max_items:
            return "the map has too many entries"
        # The reason names no map key, because a key is data of the user and a reason goes to a log.
        for item in value.values():
            problem = _check_item(pref.get("element"), item, c, "map entry: ")
            if problem is not None:
                return problem
        return None
    return None


def _check_item(element: Any, item: Any, c: Mapping[str, Any], where: str) -> Optional[str]:
    # An element the SDK cannot read is not checked, as a type it does not know.
    if not isinstance(element, dict):
        return None
    kind = element.get("type")
    if kind in _SCALARS:
        return _check_scalar(kind, item, c, where)
    if kind != "object":
        return None
    if not isinstance(item, dict):
        return f"{where}the item is not an object"
    fields = element.get("fields")
    fields = fields if isinstance(fields, dict) else {}
    for name in item:
        if name not in fields:
            return f"{where}the object has a field that the definition does not list"
    for name, field in fields.items():
        place = f"{where}field {json.dumps(name, ensure_ascii=False)}: "
        if name not in item:
            if field.get("required") is True:
                return f"{place}a required field is missing"
            continue
        problem = _check_scalar(field.get("type"), item[name], {}, place)
        if problem is not None:
            return problem
    return None


def _check_scalar(kind: Any, v: Any, c: Mapping[str, Any], where: str) -> Optional[str]:
    if not _scalar_fits(kind, v):
        article = "an" if kind == "int" else "a"
        return f"{where}the value is not {article} {kind}"
    if not c:
        return None
    members = c.get("enum")
    if members is not None and not any(_same(member, v) for member in members):
        return f"{where}the value is not one of the allowed values"
    if _is_number(v):
        low, high = c.get("min"), c.get("max")
        if (low is not None and v < low) or (high is not None and v > high):
            return f"{where}the value is out of range"
    if isinstance(v, str):
        length = len(v)  # Python counts code points, as the server does.
        max_length = c.get("maxLength")
        if max_length is not None and length > max_length:
            return f"{where}the string is too long"
        pattern = c.get("pattern")
        if pattern is not None:
            if max_length is None and length > PATTERN_INPUT_CAP:
                return f"{where}the string is too long for a pattern check"
            regex = _compile(pattern)
            if regex is not None and regex.search(v) is None:
                return f"{where}the string does not match the pattern"
    return None


def _is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_finite(v: Any) -> bool:
    try:
        return math.isfinite(v)
    except OverflowError:  # an int too large for a float is not a finite JSON number to the server
        return False


def _scalar_fits(kind: Any, v: Any) -> bool:
    if kind == "int":
        # JavaScript has one number type, so the server also takes 5.0 as the integer 5.
        if isinstance(v, int) and not isinstance(v, bool):
            return abs(v) <= _MAX_SAFE_INTEGER
        return isinstance(v, float) and math.isfinite(v) and v.is_integer() and abs(v) <= _MAX_SAFE_INTEGER
    if kind == "double":
        return _is_number(v) and _is_finite(v)
    if kind == "string":
        return isinstance(v, str)
    if kind == "bool":
        return isinstance(v, bool)
    # A scalar type the SDK does not know: it cannot say the value is wrong.
    return True


def _same(member: Any, v: Any) -> bool:
    """Equality as JSON sees it: ``True`` is not ``1``."""
    if _is_number(member) and _is_number(v):
        return bool(member == v)
    return type(member) is type(v) and bool(member == v)


@functools.lru_cache(maxsize=256)
def _compile(pattern: Any) -> Optional[Pattern[str]]:
    """Compiles a pattern once. A pattern that does not compile checks nothing: the server refuses to publish one."""
    try:
        return re.compile(pattern)
    except Exception:  # noqa: BLE001 - re.error, and the errors of a pattern that is not even a string
        return None
