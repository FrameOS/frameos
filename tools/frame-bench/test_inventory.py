"""The backend's frame list at the start of a run (inventory._backend_frames)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from framebench import inventory  # noqa: E402


class SlowBackend:
    """A backend whose frame list times out `fails` times, then comes."""

    def __init__(self, fails):
        self.fails = fails
        self.asked = []

    def frames(self, timeout=60):
        self.asked.append(timeout)
        if len(self.asked) <= self.fails:
            raise TimeoutError('timed out')
        return [{'id': 7, 'name': 'Cloud-W'}, {'id': 8, 'name': 'Cloud-5'}]


def test_a_list_that_timed_out_is_asked_again(capsys):
    be = SlowBackend(fails=2)
    assert inventory._backend_frames(be) == {7: {'id': 7, 'name': 'Cloud-W'}, 8: {'id': 8, 'name': 'Cloud-5'}}
    # Longer than a request's 60 s: the list is 15 MB and one answer took 48 s.
    assert be.asked == [inventory.BACKEND_LIST_TIMEOUT_S] * 3
    assert capsys.readouterr().out.count('asking again') == 2


def test_a_list_that_never_comes_says_what_is_missing(capsys):
    be = SlowBackend(fails=99)
    assert inventory._backend_frames(be) == {}
    assert len(be.asked) == inventory.BACKEND_LIST_TRIES
    out = capsys.readouterr().out
    # The run still has its backend: the line must not say it has none.
    assert 'USB only' not in out
    assert 'named by their module' in out


def test_no_backend_asks_nothing():
    assert inventory._backend_frames(None) == {}
