#!/usr/bin/env python3
"""Runs the iOS app's jobs again when GitHub had no Mac for them.

GitHub gives up on a macOS job no runner took within about 15 minutes and
marks it cancelled, and the run failed: red, with nothing tested (a quarter of
the Mac jobs, 2026-12-14 to 16). ios-rerun.yml starts this when an iOS run
ends, and it asks for the failed jobs again: after 5, 15 and 30 minutes, so
four attempts in all.

Never for a test. A job that got a runner and failed is a failure to look at,
and one of those in a run leaves the whole run as it is. The one exception is
the UI tests giving up on a build that itself never got a Mac: that is the
missing Mac again.

    GH_TOKEN=... GITHUB_REPOSITORY=owner/repo RUN=<run id> \\
        python3 .github/ci/rerun_unstarted_jobs.py
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from typing import Any

WORKFLOW = ".github/workflows/ios.yml"
BUILD_JOB = "iOS app: build"
BUILD_WAIT_STEP = "Wait for the build"
PAUSES = (5 * 60, 15 * 60, 30 * 60)
POLL = 60


def never_started(job: dict[str, Any]) -> bool:
    """No runner took it: cancelled with no runner and not one step."""
    return job.get("conclusion") == "cancelled" and not job.get("runner_id") and not job.get("steps")


def unstarted_jobs(jobs: list[dict[str, Any]]) -> list[str]:
    """The jobs a failed attempt had no runner for, or none when anything in it really failed."""
    names = [job["name"] for job in jobs if never_started(job)]
    for job in jobs:
        if job.get("conclusion") in ("success", "skipped", "neutral") or never_started(job):
            continue
        failed = [step["name"] for step in job.get("steps") or [] if step.get("conclusion") not in ("success", "skipped")]
        if BUILD_JOB in names and failed == [BUILD_WAIT_STEP]:
            continue
        return []
    return names


def api(path: str, *arguments: str) -> Any:
    for left in (4, 3, 2, 1, 0):
        result = subprocess.run(["gh", "api", path, *arguments], capture_output=True, text=True)
        if result.returncode == 0:
            return json.loads(result.stdout) if result.stdout.strip() else None
        print(f"gh api {path}: {result.stderr.strip()}", flush=True)
        if left:
            time.sleep(15)
    raise SystemExit(f"GitHub's API does not answer for {path}")


def outdated(repo: str, run: dict[str, Any]) -> str | None:
    """Why this run is nobody's any more. ios.yml keeps one run a branch: an
    old one started again would cancel the newer one."""
    branch, event = run["head_branch"], run["event"]
    newest = api(
        f"repos/{repo}/actions/workflows/{run['workflow_id']}/runs", "--method", "GET",
        "-f", f"branch={branch}", "-f", f"event={event}", "-F", "per_page=1",
    )["workflow_runs"]
    if newest and newest[0]["id"] != run["id"]:
        return f"{branch} has a newer run, {newest[0]['id']}"
    if event == "pull_request":
        owner = run["head_repository"]["owner"]["login"]
        if not api(f"repos/{repo}/pulls", "--method", "GET", "-f", "state=open", "-f", f"head={owner}:{branch}"):
            return "its pull request is closed"
    return None


def main() -> None:
    repo, run_id = os.environ["GITHUB_REPOSITORY"], os.environ["RUN"]
    if not run_id.isdigit():
        raise SystemExit(f"RUN is no run id: {run_id!r}")
    path = f"repos/{repo}/actions/runs/{run_id}"
    while True:
        run = api(path)
        # A workflow is matched by name in ios-rerun.yml, and a fork's may carry any.
        if run["path"] != WORKFLOW:
            return print(f"Run {run_id} is of {run['path']}, not of {WORKFLOW}.")
        if run["status"] != "completed":
            time.sleep(POLL)
            continue
        attempt = run["run_attempt"]
        if run["conclusion"] != "failure":
            return print(f"Attempt {attempt} ended: {run['conclusion']}.")
        names = unstarted_jobs(api(f"{path}/attempts/{attempt}/jobs?per_page=100")["jobs"])
        if not names:
            return print(f"Attempt {attempt} failed on a runner it had: not for this to run again.")
        listed = ", ".join(names)
        if attempt > len(PAUSES):
            return print(f"::warning title=No Mac::{attempt} attempts and still no Mac for {listed}. Nothing failed: "
                         f"run it again later with `gh run rerun {run_id} --failed`.")
        pause = PAUSES[attempt - 1]
        print(f"Attempt {attempt} got no Mac for {listed}: again in {pause // 60} minutes.", flush=True)
        time.sleep(pause)
        now = api(path)
        if now["run_attempt"] != attempt or now["status"] != "completed":
            continue  # Somebody was quicker: that attempt is read when it ends.
        if reason := outdated(repo, run):
            return print(f"Left as it is: {reason}.")
        api(f"{path}/rerun-failed-jobs", "--method", "POST")
        for _ in range(10):  # Until the run says so: the attempt just read is not to be read twice.
            if api(path)["run_attempt"] != attempt:
                break
            time.sleep(6)


if __name__ == "__main__":
    sys.exit(main())
