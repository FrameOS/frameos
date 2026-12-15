"""The scroll benchmark (framebench/benchmarks.py `scroll_gestures`): its
finger, its reading of `render:burst` lines, its records and its regression
check. Run: python3 -m pytest tools/frame-bench/test_scroll.py"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import benchmarks, records, report  # noqa: E402


class FakeConsole:
    def __init__(self, lines=()):
        self.sent = []
        self.lines = list(lines)

    def send(self, cmd):
        self.sent.append((time.time(), cmd))

    def drain(self):
        return []

    def idle(self, seconds):
        out, self.lines = [(time.time(), x) for x in self.lines], []
        return out

    def wait_for(self, pred, timeout):
        return None, None, []


def burst(frames, fps, avg, longest):
    return json.dumps({'event': 'render:burst', 'source': 'esp32', 'frames': frames, 'seconds': round(frames / fps, 1),
                       'fps': fps, 'avgMs': avg, 'maxMs': longest}, separators=(',', ':'))


def test_a_finger_is_down_moved_at_sixty_a_second_and_lifted():
    con = FakeConsole()
    t0 = time.time()
    benchmarks.finger(con, 0.8, 0.3, 0.15)
    took = time.time() - t0
    kinds = [c.split()[1] for _, c in con.sent]
    assert kinds[0] == 'pointerDown' and kinds[-1] == 'pointerUp'
    assert kinds.count('pointerMove') == round(0.15 * 60)
    assert 0.14 <= took < 0.3, took
    ys = [json.loads(c.split(' ', 2)[2])['y'] for _, c in con.sent]
    assert ys[0] == int(32767 * 0.8) and ys[-1] == int(32767 * 0.3)
    assert ys == sorted(ys, reverse=True)


def test_a_gesture_is_its_bursts_and_the_picture_logged_before_them():
    s = benchmarks.gesture_summary({'burst': [{'frames': 2, 'fps': 1.0, 'avgMs': 300, 'maxMs': 400},
                                              {'frames': 8, 'fps': 9.5, 'avgMs': 100, 'maxMs': 180}],
                                    'done': [{'n': 40, 'ms': 250}]})
    assert s['frames'] == 11
    assert s['avg_ms'] == round((600 + 800 + 250) / 11)  # weighted by frames
    assert s['max_ms'] == 400
    assert s['fps'] == 9.5     # the longest burst's
    none = benchmarks.gesture_summary({})
    assert none['frames'] == 0 and none['avg_ms'] is None and none['fps'] is None


def test_a_linux_gesture_is_its_two_logged_pictures():
    s = benchmarks.gesture_summary({'done': [{'n': 3, 'ms': 40}, {'n': 4, 'ms': 30}],
                                    'animation': [{'fps': 18.2, 'via': 'linux log burst'}]})
    assert s['frames'] == 2 and s['avg_ms'] == 35 and s['max_ms'] == 40 and s['fps'] == 18.2


def test_a_touch_board_drags_in_panel_pixels_turned_as_it_hangs(monkeypatch):
    from framebench import suites
    monkeypatch.setattr(suites, 'panel_size', lambda display: (480, 320))
    frame = {'touch': True, 'display': 'LCD_X'}
    for rotate, want in ((0, 'touch drag 240 287 240 96 150'), (90, 'touch drag 48 160 335 160 150'),
                         (180, 'touch drag 240 32 240 223 150'), (270, 'touch drag 431 160 144 160 150')):
        monkeypatch.setattr(suites, '_console_rotate', lambda con, r=rotate: r)
        con = FakeConsole()
        benchmarks.touch_drag(con, frame)(0.9, 0.3, 0.15)
        assert con.sent[-1][1] == want, (rotate, con.sent[-1][1])
    assert benchmarks.touch_drag(FakeConsole(), {'touch': False}) is None
    assert benchmarks.touch_drag(FakeConsole(), {'touch': True, 'linux': True}) is None


def test_the_switcher_drag_is_turned_as_the_frame_hangs():
    """The console's pointer events are the panel's: one dragged down the panel
    of an upright XTEINK X4 Pro went across its picture, and the list that
    never moved was read as one that fits (2026-12-15)."""
    from framebench import suites
    half, down, up = int(32767 * 0.5), int(32767 * 0.8), int(32767 * 0.2)
    turned = int(32767 * (1 - 0.8)), int(32767 * (1 - 0.2))
    for rotate, first, last in ((0, (half, down), (half, up)), (90, (turned[0], half), (turned[1], half)),
                                (180, (half, turned[0]), (half, turned[1])), (270, (down, half), (up, half))):
        con = FakeConsole()
        suites.drag(con, 0.8, 0.2, rotate, steps=2)
        points = [json.loads(c.split(' ', 2)[2]) for _, c in con.sent]
        assert [(p['x'], p['y']) for p in (points[0], points[-1])] == [first, last], rotate
        assert [p['buttons'] for p in points] == [1, 1, 1, 0]


def test_the_gestures_are_read_off_the_console(monkeypatch):
    from framebench import suites
    monkeypatch.setattr(suites, 'settle_renders', lambda con: None)
    monkeypatch.setattr(benchmarks, 'finger', lambda con, y0, y1, seconds: con.send('finger'))
    monkeypatch.setattr(benchmarks, 'SCROLL_GESTURES', (('flick', 0.9, 0.3, 0.0), ('drag', 0.8, 0.3, 0.0)))
    con = FakeConsole()
    queued = [[burst(5, 6.2, 160, 250)], ['render #12 done in 80 ms', burst(29, 12.1, 76, 130)]]

    def idle(seconds):
        return [(time.time(), x) for x in queued.pop(0)]
    con.idle = idle
    out = benchmarks.scroll_gestures(con, {'kind': 'local'})
    assert out['flick']['frames'] == 5 and out['flick']['avg_ms'] == 160 and out['flick']['via'] == 'events'
    assert out['drag']['fps'] == 12.1 and out['drag']['frames'] == 30
    assert out['drag']['avg_ms'] == round((80 + 29 * 76) / 30)


def test_a_release_without_touch_drag_gets_the_pointer_events(monkeypatch):
    from framebench import suites
    monkeypatch.setattr(suites, 'settle_renders', lambda con: None)
    monkeypatch.setattr(suites, 'panel_size', lambda display: (480, 480))
    monkeypatch.setattr(suites, '_console_rotate', lambda con: 0)
    monkeypatch.setattr(benchmarks, 'finger', lambda con, y0, y1, seconds: con.send('finger'))
    monkeypatch.setattr(benchmarks, 'SCROLL_GESTURES', (('flick', 0.9, 0.3, 0.0), ('drag', 0.8, 0.3, 0.0)))
    con = FakeConsole()
    queued = [['Unrecognized command'], [burst(5, 6.2, 160, 250)], [burst(20, 10.0, 90, 120)]]
    con.idle = lambda seconds: [(time.time(), x) for x in queued.pop(0)]
    out = benchmarks.scroll_gestures(con, {'kind': 'local', 'touch': True, 'display': 'LCD_X'})
    assert [c for _, c in con.sent] == ['touch drag 240 431 240 144 0', 'finger', 'finger']
    assert out['flick']['via'] == 'events' and out['flick']['avg_ms'] == 160
    assert out['drag']['via'] == 'events' and out['drag']['avg_ms'] == 90


def test_the_records_and_the_report():
    def g(frames, fps, avg, longest):
        return benchmarks.gesture_summary({'burst': [{'frames': frames, 'fps': fps, 'avgMs': avg, 'maxMs': longest}]})
    gestures = {'flick': g(5, 6.0, 160, 250), 'flick_back': g(7, 7.6, 120, 170), 'drag': g(29, 12.1, 76, 130)}
    bm = {'scroll': {'cold': {'wall_ms': 900}, 'gestures': gestures},
          'switcher': {'scenes': 24, 'opened': True, 'gestures': gestures}}
    by = {r['metric']: r['value'] for r in records.frame_metrics({'suites': {'benchmark': {'benchmark': bm}}}, [])}
    assert by['bench.scroll.drag_ms'] == 76 and by['bench.scroll.drag_fps'] == 12.1
    assert by['bench.scroll.flick_ms'] == 140
    assert by['bench.switcher.drag_ms'] == 76 and by['bench.switcher.scenes'] == 24

    def run(drag_ms, scenes=24):
        slower = dict(gestures, drag=g(20, 8.0, drag_ms, 200))
        return {'frames': [{'name': 'mosaico', 'suites': {'benchmark': {'benchmark': {
            'scroll': {'gestures': slower}, 'switcher': {'scenes': scenes, 'gestures': slower}}}}}]}
    found = report.compare(run(110), run(76))
    assert sorted(i['where'] for i in found) == ['mosaico: scroll drag', 'mosaico: switcher drag']
    assert report.compare(run(80), run(76)) == []
    # The switcher's list is the frame's own: another count is not compared.
    assert [i['where'] for i in report.compare(run(110, 30), run(76))] == ['mosaico: scroll drag']

