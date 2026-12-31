#!/usr/bin/env python3
"""Detect a completed libjs-sys pin and open or refresh Tuki's update pull request."""

from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

UPSTREAM = "tukijs/libjs-sys"
RELEASE_WORKFLOW = "release.yml"
PIN_JOB = "pin"
PIN_MESSAGE = re.compile(
    r"^chore: pin (libjs-[0-9a-f]{40}-[0-9a-f]{12}) and bump crate version(?: \[skip ci\])?$"
)
SHA_PATTERN = re.compile(r"^[0-9a-f]{40}$")
TAG_PATTERN = re.compile(r"^libjs-([0-9a-f]{40})-([0-9a-f]{12})$")
VERSION_PATTERN = re.compile(r'(?m)^version = "([0-9]+\.[0-9]+\.[0-9]+)"$')
CARGO_REV_PATTERN = re.compile(
    r'(libjs-sys = \{ git = "https://github.com/tukijs/libjs-sys", rev = ")[0-9a-f]{40}(")'
)
ACTION_REV_PATTERN = re.compile(
    r"(tukijs/libjs-sys/\.github/actions/setup@)[0-9a-f]{40}"
)
LOCK_REV_PATTERN = re.compile(
    r"git\+https://github.com/tukijs/libjs-sys\?rev=[0-9a-f]{40}"
    r"#[0-9a-f]{40}"
)
BRANCH_PREFIX = "automation/libjs-sys-"
PR_MARKER = "<!-- tuki-libjs-sys-update -->"
AUTOMATION_LOGIN = "github-actions[bot]"
EXPECTED_FILES = (
    "Cargo.toml",
    "Cargo.lock",
    ".github/actions/libjs/action.yml",
)
TARGETS = {
    "aarch64-apple-darwin": ".tar.gz",
    "x86_64-apple-darwin": ".tar.gz",
    "x86_64-unknown-linux-gnu": ".tar.gz",
    "aarch64-unknown-linux-gnu": ".tar.gz",
    "x86_64-pc-windows-msvc": ".zip",
}


class UpdateError(Exception):
    """A recoverable updater failure."""


def require_sha(value, label):
    if not isinstance(value, str) or not SHA_PATTERN.fullmatch(value):
        raise UpdateError(f"invalid {label}")
    return value


def required_assets():
    names = {target + suffix for target, suffix in TARGETS.items()}
    names.update(("release.json", "SHA256SUMS"))
    return names


def current_revision(cargo_toml):
    match = re.search(
        r'libjs-sys = \{ git = "https://github.com/tukijs/libjs-sys", rev = "([0-9a-f]{40})"',
        cargo_toml,
    )
    if not match:
        raise UpdateError("Cargo.toml does not pin libjs-sys to a full Git revision")
    return match.group(1)


def crate_version(cargo_toml):
    match = VERSION_PATTERN.search(cargo_toml)
    if not match:
        raise UpdateError("libjs-sys Cargo.toml does not contain a stable crate version")
    return match.group(1)


def parse_lock(text):
    try:
        data = json.loads(text)
    except json.JSONDecodeError as error:
        raise UpdateError("artifacts.lock.json is not valid JSON") from error
    if not isinstance(data, dict) or data.get("schema") != 1:
        raise UpdateError("artifacts.lock.json has an unsupported schema")
    tag = data.get("release")
    recipe = data.get("recipe")
    ladybird = data.get("ladybird")
    targets = data.get("targets")
    if not isinstance(tag, str) or not TAG_PATTERN.fullmatch(tag):
        raise UpdateError("artifacts.lock.json does not name a release tag")
    if not isinstance(recipe, str) or not re.fullmatch(r"[0-9a-f]{64}", recipe):
        raise UpdateError("artifacts.lock.json has an invalid recipe hash")
    if not tag.endswith(recipe[:12]):
        raise UpdateError("artifacts.lock.json recipe does not match the release tag")
    require_sha(ladybird, "Ladybird revision")
    if TAG_PATTERN.fullmatch(tag).group(1) != ladybird:
        raise UpdateError("artifacts.lock.json Ladybird revision does not match the release tag")
    if not isinstance(targets, dict) or set(targets) != set(TARGETS):
        raise UpdateError("artifacts.lock.json is missing required native targets")
    for target, suffix in TARGETS.items():
        entry = targets[target]
        if (
            not isinstance(entry, dict)
            or entry.get("filename") != target + suffix
            or not isinstance(entry.get("sha256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", entry["sha256"])
        ):
            raise UpdateError(f"artifacts.lock.json has an invalid {target} archive")
    return data


def validate_release(release, lock):
    if not isinstance(release, dict):
        raise UpdateError("GitHub release metadata is missing")
    tag = lock["release"]
    if release.get("tag_name") != tag:
        raise UpdateError("GitHub release tag does not match artifacts.lock.json")
    if release.get("draft") or not release.get("published_at"):
        raise UpdateError("GitHub release is not published")
    assets = release.get("assets")
    if not isinstance(assets, list):
        raise UpdateError("GitHub release assets are missing")
    found = {}
    for asset in assets:
        name = asset.get("name")
        if name in found:
            raise UpdateError(f"duplicate release asset: {name}")
        found[name] = asset
    missing = required_assets() - set(found)
    if missing:
        raise UpdateError("GitHub release is missing assets: " + ", ".join(sorted(missing)))
    for target, suffix in TARGETS.items():
        name = target + suffix
        asset = found[name]
        digest = asset.get("digest") or ""
        expected = lock["targets"][target]["sha256"]
        if (
            asset.get("state") != "uploaded"
            or not isinstance(asset.get("size"), int)
            or asset["size"] <= 0
            or digest != f"sha256:{expected}"
        ):
            raise UpdateError(
                f"GitHub release asset {name} is incomplete or does not match the lock"
            )
    url = release.get("html_url")
    prefix = "https://github.com/tukijs/libjs-sys/releases/"
    if not isinstance(url, str) or not url.startswith(prefix):
        raise UpdateError("GitHub release URL is missing")
    return url


def pin_jobs_succeeded(jobs):
    pin_jobs = [job for job in jobs if job.get("name") == PIN_JOB]
    return bool(pin_jobs) and all(
        job.get("status") == "completed" and job.get("conclusion") == "success" for job in pin_jobs
    )


def latest_pin_commit(commits, completed_pin_runs):
    if completed_pin_runs < 1:
        raise UpdateError("no completed libjs-sys pin job was found")
    for commit in commits:
        message = commit.get("message", "").splitlines()[0]
        match = PIN_MESSAGE.fullmatch(message)
        if match:
            return require_sha(commit.get("sha"), "pin commit"), match.group(1)
    raise UpdateError("no libjs-sys pin commit was found on main")


def is_automated_pr(pull):
    user = (pull.get("user") or {}).get("login")
    head = ((pull.get("head") or {}).get("ref")) or ""
    body = pull.get("body") or ""
    return (
        user == AUTOMATION_LOGIN
        and head.startswith(BRANCH_PREFIX)
        and PR_MARKER in body
        and pull.get("state") == "open"
    )


def automated_revision(pull):
    head = ((pull.get("head") or {}).get("ref")) or ""
    if not head.startswith(BRANCH_PREFIX):
        return None
    revision = head[len(BRANCH_PREFIX) :]
    return revision if SHA_PATTERN.fullmatch(revision) else None


def forward_update(github, current, target):
    require_sha(current, "current revision")
    require_sha(target, "target revision")
    if current == target:
        return False
    comparison = github.request(f"/repos/{UPSTREAM}/compare/{current}...{target}")
    status = comparison.get("status")
    if status in {"behind", "diverged", "identical"}:
        return False
    if (
        status == "ahead"
        and comparison.get("behind_by") == 0
        and isinstance(comparison.get("ahead_by"), int)
        and comparison["ahead_by"] > 0
        and (comparison.get("merge_base_commit") or {}).get("sha") == current
    ):
        return True
    raise UpdateError("could not verify forward libjs-sys ancestry")


def lifecycle_plan(current, target, pulls):
    if current == target:
        return {"action": "none", "reason": "revision already merged"}
    automated = [pull for pull in pulls if is_automated_pr(pull)]
    matching = [pull for pull in automated if automated_revision(pull) == target]
    if matching:
        return {"action": "none", "reason": "automated pull request already exists"}
    stale = [pull for pull in automated if automated_revision(pull) != target]
    return {
        "action": "create",
        "reason": "newer pin is available",
        "supersede": [
            {
                "number": pull["number"],
                "branch": pull["head"]["ref"],
            }
            for pull in stale
        ],
    }


def apply_pin(root, revision):
    require_sha(revision, "libjs-sys revision")
    cargo_toml = (root / "Cargo.toml").read_text()
    action = (root / ".github/actions/libjs/action.yml").read_text()
    updated_cargo, cargo_count = CARGO_REV_PATTERN.subn(rf"\g<1>{revision}\2", cargo_toml, count=1)
    updated_action, action_count = ACTION_REV_PATTERN.subn(rf"\g<1>{revision}", action, count=1)
    if cargo_count != 1 or action_count != 1:
        raise UpdateError("expected dependency pin locations were not found")
    (root / "Cargo.toml").write_text(updated_cargo)
    (root / ".github/actions/libjs/action.yml").write_text(updated_action)


def changed_files(root):
    output = subprocess.check_output(
        ["git", "diff", "--name-only", "--", *EXPECTED_FILES],
        cwd=root,
        text=True,
    )
    unexpected = subprocess.check_output(
        ["git", "status", "--porcelain"],
        cwd=root,
        text=True,
    )
    names = []
    for line in unexpected.splitlines():
        path = line[3:]
        if path in {"libjs-update.json", "prepared/", "prepared"} or path.startswith("prepared/"):
            continue
        if path not in EXPECTED_FILES:
            raise UpdateError(f"unexpected generated change: {path}")
        names.append(path)
    return names


def lock_uses_revision(lock_text, revision):
    matches = LOCK_REV_PATTERN.findall(lock_text)
    if not matches:
        raise UpdateError("Cargo.lock does not contain a libjs-sys Git revision")
    expected = f"git+https://github.com/tukijs/libjs-sys?rev={revision}#{revision}"
    return all(match == expected for match in matches)


class GitHub:
    def __init__(self, token, opener=None):
        self.token = token
        self.opener = opener or urllib.request.urlopen

    def request(self, path, query=None):
        url = "https://api.github.com" + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "tuki-libjs-update",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(url, headers=headers)
        try:
            with self.opener(request) as response:
                return json.loads(response.read().decode())
        except urllib.error.HTTPError as error:
            raise UpdateError(f"GitHub API {path} failed with HTTP {error.code}") from error

    def pages(self, path, query=None):
        items = []
        page = 1
        while True:
            params = dict(query or {})
            params.update({"per_page": 100, "page": page})
            batch = self.request(path, params)
            if not isinstance(batch, list):
                raise UpdateError(f"GitHub API {path} did not return a list")
            items.extend(batch)
            if len(batch) < 100:
                return items
            page += 1


def completed_pin_runs(github):
    count = 0
    page = 1
    while True:
        payload = github.request(
            f"/repos/{UPSTREAM}/actions/workflows/{RELEASE_WORKFLOW}/runs",
            {"status": "completed", "per_page": 100, "page": page},
        )
        runs = payload.get("workflow_runs")
        if not isinstance(runs, list):
            raise UpdateError("libjs-sys release workflow runs are unavailable")
        for run in runs:
            jobs_payload = github.request(
                f"/repos/{UPSTREAM}/actions/runs/{run['id']}/jobs",
                {"per_page": 100},
            )
            jobs = jobs_payload.get("jobs")
            if not isinstance(jobs, list):
                raise UpdateError("libjs-sys release workflow jobs are unavailable")
            if pin_jobs_succeeded(jobs):
                return count + 1
        if len(runs) < 100:
            return count
        page += 1


def main_commits(github):
    commits = []
    for item in github.pages(f"/repos/{UPSTREAM}/commits", {"sha": "main"}):
        commits.append(
            {
                "sha": item.get("sha"),
                "message": ((item.get("commit") or {}).get("message")) or "",
            }
        )
    return commits


def file_at(github, path, revision):
    payload = github.request(
        f"/repos/{UPSTREAM}/contents/{path}",
        {"ref": revision},
    )
    if payload.get("encoding") != "base64" or "content" not in payload:
        raise UpdateError(f"{path} at {revision} is unavailable")
    return base64.b64decode(payload["content"]).decode()


def resolve_target(github):
    pin_runs = completed_pin_runs(github)
    revision, tag = latest_pin_commit(main_commits(github), pin_runs)
    lock = parse_lock(file_at(github, "artifacts.lock.json", revision))
    if lock["release"] != tag:
        raise UpdateError("pin commit release tag does not match artifacts.lock.json")
    version = crate_version(file_at(github, "Cargo.toml", revision))
    release_url = validate_release(
        github.request(f"/repos/{UPSTREAM}/releases/tags/{tag}"),
        lock,
    )
    return {
        "revision": revision,
        "version": version,
        "tag": tag,
        "release_url": release_url,
        "ladybird": lock["ladybird"],
    }


def write_outputs(values):
    output = os.environ.get("GITHUB_OUTPUT")
    if not output:
        return
    with open(output, "a", encoding="utf-8") as handle:
        for key, value in values.items():
            handle.write(f"{key}={value}\n")


def command_resolve(args):
    root = Path(args.root)
    github = GitHub(os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN"))
    target = resolve_target(github)
    current = current_revision((root / "Cargo.toml").read_text())
    pulls = github.pages(
        f"/repos/{args.repository}/pulls",
        {"state": "open"},
    )
    plan = (
        lifecycle_plan(current, target["revision"], pulls)
        if forward_update(github, current, target["revision"])
        else {"action": "none", "reason": "candidate is not a forward update"}
    )
    result = {
        **target,
        "current": current,
        "needed": plan["action"] == "create",
        "plan": plan,
    }
    Path(args.output).write_text(json.dumps(result, indent=2) + "\n")
    write_outputs(
        {
            "needed": "true" if result["needed"] else "false",
            "revision": target["revision"],
            "version": target["version"],
        }
    )
    print(json.dumps(result, indent=2))
    return 0


def command_prepare(args):
    root = Path(args.root)
    metadata = json.loads(Path(args.metadata).read_text())
    revision = require_sha(metadata["revision"], "libjs-sys revision")
    apply_pin(root, revision)
    subprocess.check_call(["cargo", "update", "-p", "libjs-sys"], cwd=root)
    subprocess.check_call(
        ["cargo", "metadata", "--locked", "--format-version", "1"],
        cwd=root,
        stdout=subprocess.DEVNULL,
    )
    if not lock_uses_revision((root / "Cargo.lock").read_text(), revision):
        raise UpdateError("Cargo.lock was not updated to the selected libjs-sys revision")
    files = changed_files(root)
    if not files:
        raise UpdateError("pin update produced no file changes")
    print("Updated " + ", ".join(files))
    return 0


def gh_api(method, path, body=None):
    command = ["gh", "api", "--method", method, path]
    if body is not None:
        command.extend(["--input", "-"])
    result = subprocess.run(
        command,
        input=None if body is None else json.dumps(body),
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise UpdateError(result.stderr.strip() or f"gh api {path} failed")
    return json.loads(result.stdout) if result.stdout.strip() else {}


def command_publish(args):
    root = Path(args.root)
    metadata = json.loads(Path(args.metadata).read_text())
    revision = require_sha(metadata["revision"], "libjs-sys revision")
    branch = BRANCH_PREFIX + revision
    subprocess.check_call(["git", "fetch", "origin", args.base], cwd=root)
    current = current_revision(
        subprocess.check_output(
            ["git", "show", f"origin/{args.base}:Cargo.toml"],
            cwd=root,
            text=True,
        )
    )
    github = GitHub(os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN"))
    if not forward_update(github, current, revision):
        print("candidate is not a forward update")
        return 0
    if current != metadata["current"]:
        print("base pin changed after preparation; retry on the next run")
        return 0
    pulls = []
    page = 1
    while True:
        batch = gh_api(
            "GET",
            f"repos/{args.repository}/pulls?state=open&per_page=100&page={page}",
        )
        pulls.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    plan = lifecycle_plan(current, revision, pulls)
    if plan["action"] != "create":
        print(plan["reason"])
        return 0

    files = changed_files(root)
    if set(files) - set(EXPECTED_FILES):
        raise UpdateError("refusing to commit unexpected files")
    if current_revision((root / "Cargo.toml").read_text()) != revision:
        raise UpdateError("prepared Cargo.toml does not contain the selected revision")
    if not lock_uses_revision((root / "Cargo.lock").read_text(), revision):
        raise UpdateError("prepared Cargo.lock does not contain the selected revision")

    subprocess.check_call(["git", "checkout", "-B", branch], cwd=root)
    subprocess.check_call(["git", "add", "--", *EXPECTED_FILES], cwd=root)
    subprocess.check_call(
        [
            "git",
            "-c",
            "user.name=github-actions[bot]",
            "-c",
            "user.email=41898282+github-actions[bot]@users.noreply.github.com",
            "commit",
            "-m",
            f"chore: update libjs-sys to {metadata['version']}",
        ],
        cwd=root,
    )
    subprocess.check_call(["git", "fetch", "origin", args.base], cwd=root)
    if subprocess.check_output(["git", "rev-parse", "HEAD^"], cwd=root, text=True).strip() != subprocess.check_output(["git", "rev-parse", f"origin/{args.base}"], cwd=root, text=True).strip():
        print("base changed after checkout; retry on the next run")
        return 0
    subprocess.check_call(
        ["git", "push", "--force-with-lease", "origin", f"HEAD:refs/heads/{branch}"],
        cwd=root,
    )

    body = "\n".join(
        [
            PR_MARKER,
            f"Update libjs-sys to crate version {metadata['version']}.",
            "",
            f"- Release: {metadata['release_url']}",
            f"- Version: {metadata['version']}",
            f"- Revision: `{current}` -> `{revision}`",
            f"- Pin commit: https://github.com/tukijs/libjs-sys/commit/{revision}",
        ]
    )
    created = gh_api(
        "POST",
        f"repos/{args.repository}/pulls",
        {
            "title": f"chore: update libjs-sys to {metadata['version']}",
            "head": branch,
            "base": args.base,
            "body": body,
        },
    )
    print(f"Opened {created.get('html_url')}")

    for stale in plan.get("supersede", []):
        gh_api(
            "PATCH",
            f"repos/{args.repository}/pulls/{stale['number']}",
            {"state": "closed"},
        )
        gh_api("DELETE", f"repos/{args.repository}/git/refs/heads/{stale['branch']}")
        print(f"Closed superseded pull request #{stale['number']}")

    if args.dispatch_ci:
        subprocess.check_call(
            ["gh", "workflow", "run", "ci.yml", "--ref", branch],
        )
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=".")
    sub = parser.add_subparsers(dest="command", required=True)

    resolve = sub.add_parser("resolve")
    resolve.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", "tukijs/tuki"))
    resolve.add_argument("--output", default="libjs-update.json")

    prepare = sub.add_parser("prepare")
    prepare.add_argument("--metadata", default="libjs-update.json")

    publish = sub.add_parser("publish")
    publish.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", "tukijs/tuki"))
    publish.add_argument("--metadata", default="libjs-update.json")
    publish.add_argument("--base", default="main")
    publish.add_argument("--dispatch-ci", action="store_true")

    args = parser.parse_args(argv)
    try:
        if args.command == "resolve":
            return command_resolve(args)
        if args.command == "prepare":
            return command_prepare(args)
        return command_publish(args)
    except UpdateError as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
