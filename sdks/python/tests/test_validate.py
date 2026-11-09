import unittest
from typing import Any, Dict, List, Tuple

import helpers  # noqa: F401 - puts the SDK on the import path

from prefbase._validate import check_value

NAN = float("nan")
INF = float("inf")
PERSON: Dict[str, Any] = {"type": "object", "fields": {"name": {"type": "string", "required": True}, "age": {"type": "int"}}}

# [name, definition, value, does it fit]. This is the case table of the Node SDK's test/validate.test.ts, row for row,
# and in that test the server's own validator must give the same answer for every row. So a row here is a row that the
# server agrees with. The rows after "python" are the ones that only Python can get wrong.
CASES: List[Tuple[str, Dict[str, Any], Any, bool]] = [
    ("int: a whole number", {"type": "int", "default": 1}, 5, True),
    ("int: 2.5", {"type": "int", "default": 1}, 2.5, False),
    ("int: a string", {"type": "int", "default": 1}, "5", False),
    ("int: a boolean", {"type": "int", "default": 1}, True, False),
    ("int: past the safe range", {"type": "int", "default": 1}, 1e20, False),
    ("int: null when not nullable", {"type": "int", "default": 1}, None, False),
    ("int: null when nullable", {"type": "int", "nullable": True, "default": None}, None, True),
    ("int: below min", {"type": "int", "default": 8, "constraints": {"min": 8, "max": 40}}, 7, False),
    ("int: at min", {"type": "int", "default": 8, "constraints": {"min": 8, "max": 40}}, 8, True),
    ("int: at max", {"type": "int", "default": 8, "constraints": {"min": 8, "max": 40}}, 40, True),
    ("int: above max", {"type": "int", "default": 8, "constraints": {"min": 8, "max": 40}}, 41, False),
    ("int: enum member", {"type": "int", "default": 1, "constraints": {"enum": [1, 2, 3]}}, 2, True),
    ("int: not in enum", {"type": "int", "default": 1, "constraints": {"enum": [1, 2, 3]}}, 4, False),
    ("double: a fraction", {"type": "double", "default": 1}, 2.5, True),
    ("double: a whole number", {"type": "double", "default": 1}, 3, True),
    ("double: a string", {"type": "double", "default": 1}, "2.5", False),
    ("double: NaN", {"type": "double", "default": 1}, NAN, False),
    ("double: Infinity", {"type": "double", "default": 1}, INF, False),
    ("double: above max", {"type": "double", "default": 0, "constraints": {"max": 1.5}}, 1.6, False),
    ("double: enum member", {"type": "double", "default": 0.5, "constraints": {"enum": [0.5, 1]}}, 0.5, True),
    ("bool: true", {"type": "bool", "default": True}, False, True),
    ("bool: 0", {"type": "bool", "default": True}, 0, False),
    ("bool: 1", {"type": "bool", "default": True}, 1, False),
    ("bool: a string", {"type": "bool", "default": True}, "true", False),
    ("string: a string", {"type": "string", "default": ""}, "a", True),
    ("string: a number", {"type": "string", "default": ""}, 1, False),
    ("string: null when not nullable", {"type": "string", "default": ""}, None, False),
    ("string: enum member", {"type": "string", "default": "light", "constraints": {"enum": ["light", "dark"]}}, "dark", True),
    ("string: a new enum member", {"type": "string", "default": "light", "constraints": {"enum": ["light", "dark"]}}, "system", False),
    ("string: at maxLength", {"type": "string", "default": "", "constraints": {"maxLength": 3}}, "abc", True),
    ("string: over maxLength", {"type": "string", "default": "", "constraints": {"maxLength": 3}}, "abcd", False),
    ("string: maxLength counts code points", {"type": "string", "default": "", "constraints": {"maxLength": 1}}, "\U0001F600", True),
    ("string: two code points over maxLength 1", {"type": "string", "default": "", "constraints": {"maxLength": 1}}, "\U0001F600\U0001F600", False),
    ("string: pattern match", {"type": "string", "default": "", "constraints": {"pattern": "^[0-2][0-9]:[0-5][0-9]$"}}, "08:30", True),
    ("string: pattern mismatch", {"type": "string", "default": "", "constraints": {"pattern": "^[0-2][0-9]:[0-5][0-9]$"}}, "8:30", False),
    ("string: a pattern is not anchored", {"type": "string", "default": "", "constraints": {"pattern": "b"}}, "abc", True),
    ("string: pattern without maxLength caps the input", {"type": "string", "default": "", "constraints": {"pattern": "^a+$"}}, "a" * 1025, False),
    ("string: pattern at the cap", {"type": "string", "default": "", "constraints": {"pattern": "^a+$"}}, "a" * 1024, True),
    ("string: maxLength raises the pattern cap", {"type": "string", "default": "", "constraints": {"pattern": "^a+$", "maxLength": 2000}}, "a" * 1025, True),
    ("string: over the size cap", {"type": "string", "default": ""}, "a" * (65 * 1024), False),
    ("list: empty", {"type": "list", "element": {"type": "string"}, "default": []}, [], True),
    ("list: a string", {"type": "list", "element": {"type": "string"}, "default": []}, "a", False),
    ("list: a wrong item", {"type": "list", "element": {"type": "string"}, "default": []}, ["a", 1], False),
    ("list: null item", {"type": "list", "element": {"type": "string"}, "default": []}, ["a", None], False),
    ("list: null when not nullable", {"type": "list", "element": {"type": "string"}, "default": []}, None, False),
    ("list: null when nullable", {"type": "list", "element": {"type": "string"}, "nullable": True, "default": None}, None, True),
    ("list: at maxItems", {"type": "list", "element": {"type": "string"}, "default": [], "constraints": {"maxItems": 2}}, ["a", "b"], True),
    ("list: over maxItems", {"type": "list", "element": {"type": "string"}, "default": [], "constraints": {"maxItems": 2}}, ["a", "b", "c"], False),
    ("list: item enum", {"type": "list", "element": {"type": "string"}, "default": [], "constraints": {"enum": ["a", "b"]}}, ["a", "c"], False),
    ("list: item range", {"type": "list", "element": {"type": "int"}, "default": [], "constraints": {"min": 1}}, [1, 0], False),
    ("list of objects: a valid item", {"type": "list", "element": PERSON, "default": []}, [{"name": "a"}, {"name": "b", "age": 3}], True),
    ("list of objects: a missing required field", {"type": "list", "element": PERSON, "default": []}, [{"age": 3}], False),
    ("list of objects: an unknown field", {"type": "list", "element": PERSON, "default": []}, [{"name": "a", "extra": 1}], False),
    ("list of objects: a null optional field", {"type": "list", "element": PERSON, "default": []}, [{"name": "a", "age": None}], False),
    ("list of objects: a wrong field type", {"type": "list", "element": PERSON, "default": []}, [{"name": "a", "age": 2.5}], False),
    ("list of objects: a scalar item", {"type": "list", "element": PERSON, "default": []}, ["a"], False),
    ("list of objects: an array item", {"type": "list", "element": PERSON, "default": []}, [[]], False),
    ("map: empty", {"type": "map", "element": {"type": "int"}, "default": {}}, {}, True),
    ("map: valid entries", {"type": "map", "element": {"type": "int"}, "default": {}}, {"a": 1, "b": 2}, True),
    ("map: a wrong entry", {"type": "map", "element": {"type": "int"}, "default": {}}, {"a": "x"}, False),
    ("map: a list", {"type": "map", "element": {"type": "int"}, "default": {}}, [], False),
    ("map: over maxItems", {"type": "map", "element": {"type": "int"}, "default": {}, "constraints": {"maxItems": 1}}, {"a": 1, "b": 2}, False),
    ("map of objects: a valid entry", {"type": "map", "element": PERSON, "default": {}}, {"x": {"name": "a"}}, True),
    ("map of objects: a bad entry", {"type": "map", "element": PERSON, "default": {}}, {"x": {"age": 1}}, False),
    # python: what only Python can get wrong. JavaScript has one number type and no bool-is-an-int.
    ("python: int takes 5.0, as the server does", {"type": "int", "default": 1}, 5.0, True),
    ("python: int refuses 2**53", {"type": "int", "default": 1}, 2**53, False),
    ("python: int takes 2**53 - 1", {"type": "int", "default": 1}, 2**53 - 1, True),
    ("python: int refuses a huge int without overflowing", {"type": "int", "default": 1}, 2**2000, False),
    ("python: double refuses a huge int without overflowing", {"type": "double", "default": 1}, 2**2000, False),
    ("python: True is not in an int enum", {"type": "bool", "default": False, "constraints": {"enum": [1]}}, True, False),
    ("python: a bool is not a double", {"type": "double", "default": 1}, True, False),
    ("python: a bool list item is not an int", {"type": "list", "element": {"type": "int"}, "default": []}, [True], False),
    ("python: a tuple is not a list", {"type": "list", "element": {"type": "string"}, "default": []}, ("a",), False),
    ("python: -0.0 fits an int", {"type": "int", "default": 1}, -0.0, True),
    ("python: a set has no JSON value", {"type": "list", "element": {"type": "string"}, "default": []}, {"a"}, False),
]


def preference(definition: Dict[str, Any]) -> Dict[str, Any]:
    return {"key": "k", **definition, "nullable": definition.get("nullable") is True}


class CheckValueTest(unittest.TestCase):
    def test_every_case_of_the_table(self) -> None:
        self.assertGreaterEqual(len(CASES), 75)
        for name, definition, value, fits in CASES:
            with self.subTest(name):
                self.assertEqual(check_value(preference(definition), value) is None, fits)

    def test_never_repeats_the_value_in_its_reason(self) -> None:
        pref = {"key": "k", "type": "string", "nullable": False, "default": "", "constraints": {"enum": ["a"]}}
        self.assertNotIn("a-secret-value", check_value(pref, "a-secret-value") or "")
        self.assertIsNotNone(check_value(pref, "a-secret-value"))

    def test_names_no_map_key_and_no_unknown_field_because_they_are_data_of_the_user(self) -> None:
        map_pref = {"key": "k", "type": "map", "nullable": False, "default": {}, "element": {"type": "int"}}
        self.assertNotIn("alice", check_value(map_pref, {"alice@example.com": "x"}) or "")
        list_pref = {"key": "k", "type": "list", "nullable": False, "default": [], "element": PERSON}
        self.assertNotIn("bob", check_value(list_pref, [{"name": "a", "bob@example.com": 1}]) or "")

    def test_passes_a_function_preference_and_a_type_it_does_not_know(self) -> None:
        self.assertIsNone(check_value({"key": "k", "type": "function", "nullable": False, "default": None}, 42))
        self.assertIsNone(check_value({"key": "k", "type": "color", "nullable": False, "default": ""}, {"any": "thing"}))

    def test_passes_a_list_whose_element_it_cannot_read_but_still_needs_a_list(self) -> None:
        pref = {"key": "k", "type": "list", "nullable": False, "default": [], "element": {"type": "quaternion"}}
        self.assertIsNone(check_value(pref, [1, "a"]))
        self.assertIsNotNone(check_value(pref, "a"))

    def test_skips_a_pattern_that_does_not_compile(self) -> None:
        pref = {"key": "k", "type": "string", "nullable": False, "default": "", "constraints": {"pattern": "("}}
        self.assertIsNone(check_value(pref, "anything"))

    def test_skips_a_javascript_only_pattern_instead_of_refusing_the_value(self) -> None:
        # \p{L} is valid in a JavaScript pattern with the u flag. Python's re cannot compile it, so it checks nothing.
        pref = {"key": "k", "type": "string", "nullable": False, "default": "", "constraints": {"pattern": r"^\p{L}+$"}}
        self.assertIsNone(check_value(pref, "abc"))

    def test_a_malformed_definition_never_raises(self) -> None:
        for constraints in ({"min": "x"}, {"maxItems": "x"}, {"enum": 5}, {"maxLength": [1]}, "nope"):
            with self.subTest(constraints=constraints):
                for kind in ("int", "string", "list", "map"):
                    check_value({"key": "k", "type": kind, "nullable": False, "default": None, "constraints": constraints}, 3)
                    check_value({"key": "k", "type": kind, "nullable": False, "default": None, "constraints": constraints}, ["a"])


if __name__ == "__main__":
    unittest.main()
