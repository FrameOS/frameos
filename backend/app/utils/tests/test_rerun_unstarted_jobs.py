"""The iOS app's jobs run again when GitHub had no Mac for them, and only then
(.github/ci/rerun_unstarted_jobs.py, .github/workflows/ios-rerun.yml)."""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[4]
WORKFLOWS = ROOT / ".github" / "workflows"


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "rerun_unstarted_jobs", ROOT / ".github" / "ci" / "rerun_unstarted_jobs.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


rerun = _load()

KIT, BUILD, UI = "iOS app: FrameOSKit tests", "iOS app: build", "iOS app: UI tests"


def job(name: str, conclusion: str = "success", failed_step: str | None = None) -> dict[str, Any]:
    steps = [{"name": "Set up job", "conclusion": "success"}]
    if failed_step:
        steps += [{"name": failed_step, "conclusion": "failure"}, {"name": "Later", "conclusion": "skipped"}]
    return {"name": name, "conclusion": conclusion, "runner_id": 7, "steps": steps}


def no_mac(name: str) -> dict[str, Any]:
    return {"name": name, "conclusion": "cancelled", "runner_id": 0, "steps": []}


@pytest.mark.parametrize(
    ("jobs", "expected"),
    [
        ([no_mac(KIT), job(BUILD), job(UI)], [KIT]),
        ([no_mac(BUILD), no_mac(UI), job(KIT), job("iOS app: what changes")], [BUILD, UI]),
        # The UI tests gave up on a build that never got a Mac.
        ([no_mac(BUILD), job(UI, "failure", "Wait for the build"), job(KIT)], [BUILD]),
        # The build ran and broke: the UI tests' wait is its failure, not a missing Mac.
        ([no_mac(KIT), job(BUILD, "failure", "Build"), job(UI, "failure", "Wait for the build")], []),
        # A test failed beside a job with no Mac: somebody has to look.
        ([no_mac(KIT), job(BUILD), job(UI, "failure", "UI tests on the simulator")], []),
        ([job(KIT, "failure", "FrameOSKit tests"), job(BUILD), job(UI)], []),
        # Cancelled, or out of time, on a Mac it had.
        ([no_mac(KIT), job(BUILD), job(UI, "cancelled", "Boot the simulator")], []),
        ([job(KIT), job(BUILD), job(UI)], []),
    ],
)
def test_only_what_never_started_runs_again(jobs: list[dict[str, Any]], expected: list[str]) -> None:
    assert rerun.unstarted_jobs(jobs) == expected


class GitHub:
    """What the script asks GitHub, with one list of jobs an attempt."""

    def __init__(self, attempts: list[list[dict[str, Any]]], newest: int = 5, pulls: int = 1) -> None:
        self.attempts, self.newest, self.pulls = attempts, newest, pulls
        self.attempt = 1
        self.path = rerun.WORKFLOW

    def api(self, path: str, *arguments: str) -> Any:
        if path.endswith("/rerun-failed-jobs"):
            assert "POST" in arguments
            self.attempt += 1
            return None
        if found := re.search(r"/attempts/(\d+)/jobs", path):
            return {"jobs": self.attempts[int(found.group(1)) - 1]}
        if path.endswith("/workflows/3/runs"):
            return {"workflow_runs": [{"id": self.newest}]}
        if path.endswith("/pulls"):
            return [{}] * self.pulls
        ok = all(one["conclusion"] in ("success", "skipped") for one in self.attempts[self.attempt - 1])
        return {
            "id": 5, "path": self.path, "workflow_id": 3, "status": "completed", "run_attempt": self.attempt,
            "conclusion": "success" if ok else "failure", "head_branch": "some-branch", "event": "pull_request",
            "head_repository": {"owner": {"login": "FrameOS"}},
        }


def play(github: GitHub, monkeypatch: pytest.MonkeyPatch) -> list[int]:
    pauses: list[int] = []
    monkeypatch.setattr(rerun, "api", github.api)
    monkeypatch.setattr(rerun.time, "sleep", pauses.append)
    monkeypatch.setenv("GITHUB_REPOSITORY", "FrameOS/frameos")
    monkeypatch.setenv("RUN", "5")
    rerun.main()
    return pauses


def test_asks_again_until_there_is_a_mac(monkeypatch: pytest.MonkeyPatch) -> None:
    missing = [no_mac(KIT), job(BUILD), job(UI)]
    github = GitHub([missing, missing, [job(KIT), job(BUILD), job(UI)]])
    assert play(github, monkeypatch) == [300, 900]
    assert github.attempt == 3


def test_gives_up_after_four_attempts(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    github = GitHub([[no_mac(KIT)]] * 4)
    assert play(github, monkeypatch) == [300, 900, 1800]
    assert github.attempt == 4
    assert "still no Mac for iOS app: FrameOSKit tests" in capsys.readouterr().out


def test_stops_at_a_failure_the_second_attempt_finds(monkeypatch: pytest.MonkeyPatch) -> None:
    github = GitHub([[no_mac(KIT)], [job(KIT, "failure", "FrameOSKit tests")]])
    play(github, monkeypatch)
    assert github.attempt == 2


@pytest.mark.parametrize("change", [{"newest": 6}, {"pulls": 0}])
def test_leaves_a_run_nobody_waits_for(change: dict[str, int], monkeypatch: pytest.MonkeyPatch) -> None:
    github = GitHub([[no_mac(KIT)]], **change)
    play(github, monkeypatch)
    assert github.attempt == 1


def test_leaves_another_workflow_of_the_same_name(monkeypatch: pytest.MonkeyPatch) -> None:
    github = GitHub([[no_mac(KIT)]])
    github.path = ".github/workflows/other.yml"
    assert play(github, monkeypatch) == []
    assert github.attempt == 1


def test_names_what_the_ios_workflow_has() -> None:
    ios = (WORKFLOWS / "ios.yml").read_text()
    again = (WORKFLOWS / "ios-rerun.yml").read_text()
    name = re.search(r"^name: (.+)$", ios, re.M)
    assert name and f'workflows: ["{name.group(1)}"]' in again
    assert f'name: "{rerun.BUILD_JOB}"' in ios
    assert f"- name: {rerun.BUILD_WAIT_STEP}\n" in ios
