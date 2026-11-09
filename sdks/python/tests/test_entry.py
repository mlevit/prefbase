import ast
import os
import unittest

from helpers import SDK_ROOT

import prefbase

PACKAGE_DIR = os.path.join(SDK_ROOT, "prefbase")
TESTS_DIR = os.path.join(SDK_ROOT, "tests")

# The standard library modules the SDK may import. A third-party import must fail this test, not a user's install.
STDLIB = {
    "__future__", "collections", "copy", "dataclasses", "datetime", "errno", "functools", "hashlib", "json",
    "logging", "math", "os", "re", "socket", "tempfile", "threading", "time", "typing", "urllib",
}  # fmt: skip


def python_files(directory: str) -> list:
    return sorted(os.path.join(directory, name) for name in os.listdir(directory) if name.endswith(".py"))


class EntryTest(unittest.TestCase):
    def test_imports_the_sdk_of_this_folder_not_the_prefbase_folder_at_the_root_of_the_repository(self) -> None:
        # The repository has a `prefbase` folder at its root that is not a package. Tests run from the root.
        self.assertTrue(os.path.realpath(prefbase.__file__).startswith(os.path.realpath(SDK_ROOT) + os.sep), prefbase.__file__)

    def test_exports_the_public_names(self) -> None:
        self.assertEqual(
            sorted(prefbase.__all__),
            [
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
            ],
        )
        for name in prefbase.__all__:
            self.assertTrue(hasattr(prefbase, name), name)
        self.assertEqual(prefbase.__version__, "0.1.0")

    def test_ships_the_py_typed_marker_and_names_it_as_package_data(self) -> None:
        self.assertTrue(os.path.isfile(os.path.join(PACKAGE_DIR, "py.typed")))
        with open(os.path.join(SDK_ROOT, "pyproject.toml"), "r", encoding="utf-8") as handle:
            text = handle.read()
        self.assertIn('prefbase = ["py.typed"]', text)
        self.assertIn("dependencies = []", text)

    def test_imports_the_standard_library_only(self) -> None:
        for path in python_files(PACKAGE_DIR):
            with open(path, "r", encoding="utf-8") as handle:
                tree = ast.parse(handle.read(), path)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    modules = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom) and node.level == 0:
                    modules = [node.module or ""]
                else:
                    continue
                for module in modules:
                    self.assertIn(module.split(".")[0], STDLIB, f"{os.path.basename(path)} imports {module}")

    def test_uses_only_syntax_that_python_3_9_has(self) -> None:
        # CI may run a newer Python than the oldest one the SDK supports.
        for path in python_files(PACKAGE_DIR) + python_files(TESTS_DIR):
            with open(path, "r", encoding="utf-8") as handle:
                ast.parse(handle.read(), path, feature_version=(3, 9))

if __name__ == "__main__":
    unittest.main()
