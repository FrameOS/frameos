"""framebench/network.py: a board's uploaded log, said the way its console
says it, so the suites read one shape. Run: python3 tools/frame-bench/test_network.py
(or pytest)."""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import network  # noqa: E402
from framebench.parse import RENDER_DONE, RENDER_FAILED, summarize  # noqa: E402


class FakeBackend:
    def __init__(self, frame):
        self.f = frame
        self.updates = []

    def frame(self, fid):
        return self.f

    def update_frame(self, fid, fields):
        self.updates.append(fields)
        self.f = {**self.f, **fields}


def console(frame=None):
    fb = FakeBackend(frame or {'id': 6, 'frame_host': '10.8.0.9', 'device_config': {}})
    return network.NetConsole(6, follow=False, backend=fb), fb


def feed(con, t, event):
    con._line(json.dumps(event), t)


def lines(con):
    return [x for _, x in con.drain()]


def test_a_render_is_the_console_shape():
    con, _ = console()
    con.drain()
    feed(con, 1e10, {'event': 'render:scene', 'sceneId': 'a', 'sceneName': 'Clock', 'count': 7})
    feed(con, 1e10, {'event': 'log', 'message': 'render #7 (interpreted scene "Clock", fmt=9): render 31 ms, in place, collect 0 ms'})
    feed(con, 1e10, {'event': 'render:done', 'sceneId': 'a', 'sceneName': 'Clock', 'count': 7, 'ms': 35})
    out = lines(con)
    assert 'render #7 started: scene "Clock"' in out
    assert out[2] == 'render #7 (interpreted scene "Clock", fmt=9): render 31 ms, in place, collect 0 ms'
    assert RENDER_DONE.match(out[-1]) and out[-1] == 'render #7 done in 35 ms'
    w = summarize([(0, x) for x in out])
    assert w['renders'][0]['ms'] == 31 and w['done'][0]['ms'] == 35


def test_a_failed_render():
    con, _ = console()
    con.drain()
    feed(con, 1e10, {'event': 'render:error', 'count': 3, 'stage': 'scene', 'reason': 'no memory'})
    assert any(RENDER_FAILED.match(x) for x in lines(con))


def test_a_boot_that_was_a_panic_is_an_incident():
    con, _ = console()
    feed(con, 1e10, {'event': 'bootup', 'version': '2026.11.17'})
    feed(con, 1e10 + 1, {'event': 'metrics', 'wakeCause': 'panic'})
    assert len(con.boots) == 1
    assert [i.kind for i in con.incidents] == ['panic']
    con2, _ = console()
    feed(con2, 1e10, {'event': 'bootup'})
    feed(con2, 1e10 + 1, {'event': 'metrics', 'wakeCause': 'restart'})
    assert con2.incidents == []


def test_sleep_off_and_back(monkeypatch=None):
    home = tempfile.mkdtemp()
    old = network.HOME
    network.HOME = home
    try:
        con, fb = console({'id': 6, 'frame_host': '10.8.0.9',
                           'device_config': {'hardwarePreset': 'x', 'deepSleepOnBattery': True, 'wakeCheckSeconds': 900}})
        # The board takes it at its next pull.
        feed(con, 1e10, {'event': 'settings:sync', 'status': 'applied', 'changed': 'deep_sleep_on_battery=false'})
        said = con.prepare(wait_s=1)
        assert said.startswith('sleep off'), said
        assert fb.f['device_config']['deepSleepOnBattery'] is False
        assert os.path.exists(network.settings_journal(6))
        con.close()
        assert fb.f['device_config']['deepSleepOnBattery'] is True
        assert fb.f['device_config'].get('hardwarePreset') == 'x'
        assert not os.path.exists(network.settings_journal(6))
    finally:
        network.HOME = old


def test_an_awake_board_is_left_alone():
    # Its own bench home: a killed run's journal in the real one would say
    # "its sleep off since ..." instead.
    old = network.HOME
    network.HOME = tempfile.mkdtemp()
    try:
        con, fb = console({'id': 6, 'frame_host': '10.8.0.9', 'device_config': {'deepSleepOnBattery': False}})
        assert con.prepare(wait_s=1) == 'awake already'
        con.close()
        assert fb.updates == []
    finally:
        network.HOME = old


if __name__ == '__main__':
    for name, fn in list(globals().items()):
        if name.startswith('test_'):
            fn()
            print('ok', name)
