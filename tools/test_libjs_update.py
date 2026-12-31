import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import libjs_update as update

PIN = "a" * 40
OLD = "b" * 40
LADYBIRD = "c" * 40
RECIPE = "d" * 64
TAG = f"libjs-{LADYBIRD}-{RECIPE[:12]}"


def lock_text():
    targets = {}
    for target, suffix in update.TARGETS.items():
        targets[target] = {"filename": target + suffix, "sha256": "e" * 64}
    return json.dumps(
        {
            "schema": 1,
            "ladybird": LADYBIRD,
            "release": TAG,
            "recipe": RECIPE,
            "targets": targets,
        }
    )


def release_fixture(**overrides):
    lock = update.parse_lock(lock_text())
    assets = []
    for target, suffix in update.TARGETS.items():
        name = target + suffix
        assets.append(
            {
                "name": name,
                "state": "uploaded",
                "size": 12,
                "digest": "sha256:" + lock["targets"][target]["sha256"],
            }
        )
    for name in ("release.json", "SHA256SUMS"):
        assets.append(
            {
                "name": name,
                "state": "uploaded",
                "size": 4,
                "digest": "sha256:" + "f" * 64,
            }
        )
    release = {
        "tag_name": TAG,
        "draft": False,
        "published_at": "2026-12-23T10:00:00Z",
        "html_url": f"https://github.com/tukijs/libjs-sys/releases/tag/{TAG}",
        "assets": assets,
    }
    release.update(overrides)
    return release, lock


def automated_pr(revision, number=7):
    return {
        "number": number,
        "state": "open",
        "user": {"login": "github-actions[bot]"},
        "head": {"ref": update.BRANCH_PREFIX + revision},
        "body": update.PR_MARKER + "\nAutomated update.",
    }


class DetectionTests(unittest.TestCase):
    def test_latest_pin_commit_is_not_head(self):
        commits = [
            {"sha": "f" * 40, "message": "fix(ci): keep the smoke lockfile in sync"},
            {
                "sha": PIN,
                "message": f"chore: pin {TAG} and bump crate version [skip ci]",
            },
            {"sha": OLD, "message": "fix(build): select MSVC linker"},
        ]
        revision, tag = update.latest_pin_commit(commits, 1)
        self.assertEqual(revision, PIN)
        self.assertEqual(tag, TAG)

    def test_pin_requires_a_completed_pin_job(self):
        commits = [
            {
                "sha": PIN,
                "message": f"chore: pin {TAG} and bump crate version [skip ci]",
            }
        ]
        with self.assertRaises(update.UpdateError):
            update.latest_pin_commit(commits, 0)

    def test_successful_pin_job_counts_even_if_the_run_failed_later(self):
        jobs = [
            {"name": "publish_crate", "status": "completed", "conclusion": "failure"},
            {"name": "pin", "status": "completed", "conclusion": "success"},
        ]
        self.assertTrue(update.pin_jobs_succeeded(jobs))
        self.assertFalse(
            update.pin_jobs_succeeded(
                [{"name": "pin", "status": "completed", "conclusion": "failure"}]
            )
        )


class ValidationTests(unittest.TestCase):
    def test_published_release_with_all_archives(self):
        release, lock = release_fixture()
        url = update.validate_release(release, lock)
        self.assertIn(TAG, url)

    def test_draft_or_missing_archive_is_rejected(self):
        release, lock = release_fixture(draft=True)
        with self.assertRaises(update.UpdateError):
            update.validate_release(release, lock)
        release, lock = release_fixture()
        release["assets"] = [
            asset for asset in release["assets"] if not asset["name"].endswith(".zip")
        ]
        with self.assertRaises(update.UpdateError):
            update.validate_release(release, lock)

    def test_lock_recipe_must_match_the_tag(self):
        data = json.loads(lock_text())
        data["recipe"] = "a" * 64
        with self.assertRaises(update.UpdateError):
            update.parse_lock(json.dumps(data))

    def test_crate_version_must_be_stable(self):
        self.assertEqual(update.crate_version('[package]\nversion = "0.1.4"\n'), "0.1.4")
        with self.assertRaises(update.UpdateError):
            update.crate_version('[package]\nversion = "0.1.4-dev"\n')


class AncestryTests(unittest.TestCase):
    def test_only_strict_descendants_are_allowed(self):
        github = update.GitHub(None)
        for status, ahead, behind, expected in [
            ("ahead", 4, 0, True),
            ("behind", 0, 4, False),
            ("diverged", 2, 3, False),
            ("identical", 0, 0, False),
        ]:
            with self.subTest(status=status), patch.object(
                github, "request", return_value={
                    "status": status, "ahead_by": ahead, "behind_by": behind,
                    "merge_base_commit": {"sha": OLD},
                },
            ) as request:
                self.assertEqual(update.forward_update(github, OLD, PIN), expected)
                request.assert_called_once_with(
                    f"/repos/{update.UPSTREAM}/compare/{OLD}...{PIN}"
                )

    def test_same_revision_needs_no_api_call(self):
        github = update.GitHub(None)
        with patch.object(github, "request") as request:
            self.assertFalse(update.forward_update(github, PIN, PIN))
            request.assert_not_called()

    def test_unverified_ancestry_fails_closed(self):
        github = update.GitHub(None)
        for response in [{}, {"status": "ahead", "ahead_by": 1, "behind_by": 0,
                              "merge_base_commit": {"sha": PIN}}]:
            with patch.object(github, "request", return_value=response):
                with self.assertRaises(update.UpdateError):
                    update.forward_update(github, OLD, PIN)


class LifecycleTests(unittest.TestCase):
    def test_merged_revision_does_nothing(self):
        plan = update.lifecycle_plan(PIN, PIN, [])
        self.assertEqual(plan["action"], "none")

    def test_existing_automated_pr_does_nothing(self):
        plan = update.lifecycle_plan(OLD, PIN, [automated_pr(PIN)])
        self.assertEqual(plan["action"], "none")

    def test_manual_pr_is_ignored(self):
        manual = {
            "number": 3,
            "state": "open",
            "user": {"login": "twlite"},
            "head": {"ref": "update-libjs"},
            "body": "Please update libjs-sys",
        }
        plan = update.lifecycle_plan(OLD, PIN, [manual])
        self.assertEqual(plan["action"], "create")
        self.assertEqual(plan["supersede"], [])

    def test_newer_pin_supersedes_only_automated_prs(self):
        stale = automated_pr(OLD, 4)
        manual = {
            "number": 5,
            "state": "open",
            "user": {"login": "twlite"},
            "head": {"ref": update.BRANCH_PREFIX + OLD},
            "body": update.PR_MARKER,
        }
        plan = update.lifecycle_plan(OLD, PIN, [stale, manual])
        self.assertEqual(plan["action"], "create")
        self.assertEqual(plan["supersede"], [{"number": 4, "branch": update.BRANCH_PREFIX + OLD}])


class PrepareTests(unittest.TestCase):
    def test_apply_pin_updates_only_the_expected_revisions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".github/actions/libjs").mkdir(parents=True)
            (root / "Cargo.toml").write_text(
                'libjs-sys = { git = "https://github.com/tukijs/libjs-sys", rev = "'
                + OLD
                + '", default-features = false }\n'
            )
            (root / ".github/actions/libjs/action.yml").write_text(
                "    - uses: tukijs/libjs-sys/.github/actions/setup@" + OLD + "\n"
            )
            update.apply_pin(root, PIN)
            self.assertIn(PIN, (root / "Cargo.toml").read_text())
            self.assertIn(PIN, (root / ".github/actions/libjs/action.yml").read_text())
            self.assertNotIn(OLD, (root / "Cargo.toml").read_text())

    def test_unexpected_generated_files_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(
                update.subprocess,
                "check_output",
                side_effect=["Cargo.toml\n", " M Cargo.toml\n?? README.md\n"],
            ):
                with self.assertRaises(update.UpdateError):
                    update.changed_files(root)


if __name__ == "__main__":
    unittest.main()
