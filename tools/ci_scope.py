"""Skip native CI only for an explicitly known set of documentation paths."""

import os
import re
import subprocess
from pathlib import PurePosixPath


def documentation_only(paths: list[str]) -> bool:
    def is_documentation(path: str) -> bool:
        path = PurePosixPath(path)
        if path.as_posix() in {"README.md", "CONTRIBUTING.md", "CODE_OF_CONDUCT.md", "SECURITY.md"}:
            return True
        if path.is_relative_to("docs/engineering"):
            return path.suffix == ".md"
        if path.is_relative_to("apps/website/content/docs"):
            return path.suffix in {".md", ".mdx"}
        return False

    return bool(paths) and all(is_documentation(path) for path in paths)


def runtime_required(base: str) -> bool:
    # Manual, scheduled and release runs have no comparison base and always test.
    if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", base) or not base.strip("0"):
        return True
    try:
        if subprocess.run(
            ["git", "cat-file", "-e", f"{base}^{{commit}}"],
            capture_output=True,
        ).returncode:
            subprocess.run(
                ["git", "fetch", "--no-tags", "--depth=1", "origin", base],
                check=True,
            )
        # Disable rename detection so both paths are classified. NUL delimiters
        # preserve filenames containing whitespace.
        changed = subprocess.check_output(
            ["git", "diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"]
        )
    except (OSError, subprocess.CalledProcessError):
        # An unavailable base must never cause tests to be skipped.
        return True
    paths = [os.fsdecode(path) for path in changed.split(b"\0") if path]
    return not documentation_only(paths)


if __name__ == "__main__":
    required = runtime_required(os.environ.get("BASE_SHA", ""))
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print(f"runtime={str(required).lower()}", file=output)
