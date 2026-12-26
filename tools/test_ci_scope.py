import unittest
from unittest.mock import patch

from ci_scope import documentation_only, runtime_required


class CiScopeTests(unittest.TestCase):
    def test_documentation_paths(self):
        self.assertTrue(documentation_only([
            "README.md", "docs/engineering/testing.md",
            "apps/website/content/docs/with spaces.mdx",
        ]))
        self.assertFalse(documentation_only([]))

    def test_mixed_and_unknown_paths(self):
        for path in [
            "crates/tuki-core/src/lib.rs", "tests/modules/README.md",
            "apps/website/src/schemas/tuki.mts", "tools/ci_scope.py",
            ".github/workflows/ci.yml", "Cargo.lock",
            "apps/website/content/docs/meta.json",
        ]:
            with self.subTest(path=path):
                self.assertFalse(documentation_only(["README.md", path]))

    def test_unavailable_base_runs_native_tests(self):
        for base in ["", "0" * 40, "not-a-sha"]:
            self.assertTrue(runtime_required(base))
        with patch("ci_scope.subprocess.run", side_effect=OSError):
            self.assertTrue(runtime_required("a" * 64))

    def test_compare_both_paths(self):
        with patch("ci_scope.subprocess.run") as run, patch(
            "ci_scope.subprocess.check_output"
        ) as diff:
            run.return_value.returncode = 0
            diff.return_value = b"README.md\0"
            self.assertFalse(runtime_required("a" * 64))
            self.assertIn("--no-renames", diff.call_args.args[0])
            diff.return_value = b"README.md\0crates/tuki-core/src/lib.rs\0"
            self.assertTrue(runtime_required("a" * 64))


if __name__ == "__main__":
    unittest.main()
