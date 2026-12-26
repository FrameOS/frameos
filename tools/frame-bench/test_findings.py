"""What the full bench of 2026-12-11 misread: the render a `render` asked for
(suites.py `wait_requested_render`), a scene that asked for a slower pace
(report.py `compare`), a refused HTTP buffer (console.py INCIDENT_PATTERNS).
Run: python3 -m pytest tools/frame-bench/test_findings.py"""
import os
import sys
import types

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import report, suites  # noqa: E402
from framebench.console import INCIDENT_PATTERNS  # noqa: E402

PAUSE = None  # longer than any wait: the console says nothing more for now


class ScriptConsole:
    """A console reading out a script: each `wait_for` takes lines until one
    matches, or until a PAUSE (a timeout)."""

    def __init__(self, script):
        self.script = list(script)
        self.t = 0.0

    def wait_for(self, pred, timeout):
        got = []
        while self.script:
            x = self.script.pop(0)
            if x is PAUSE:
                return None, None, got
            self.t += 0.01
            got.append((self.t, x))
            if pred(x):
                return self.t, x, got
        return None, None, got


ESP32 = {'kind': 'local', 'linux': False, 'network': False}


def render(n, ms, asked=False):
    return [f'{{"event":"render:scene","source":"esp32","sceneId":"analog-clock-face","status":"rendering",'
            f'"stage":"start","mode":"local","refresh":"pending","reason":"{"asked" if asked else ""}","count":{n},"ms":0}}',
            f'render #{n} started: scene "Analog clock face"',
            f'render #{n} (interpreted scene "Analog clock face", fmt=9): render {ms} ms, in place, collect 0 ms',
            f'render #{n} done in {ms + 3} ms']


def test_the_clock_tick_before_the_asked_render_is_not_it():
    # Advance 7.0", 2026-12-11: the clock's own tick started while the
    # console had not read `render` yet; the pass that took the ask says so.
    con = ScriptConsole(render(2998, 77) + ['render triggered'] + render(2999, 1598, asked=True))
    t, line, got = suites.wait_requested_render(con, ESP32, 30)
    assert line == 'render #2999 done in 1601 ms'
    assert [x for _, x in got][-1] == line


def test_the_asked_render_before_the_consoles_line_is_it():
    # The render task took the ask before the console printed its line, and
    # the scene rendered once more after it (Calculator: 623 ms, then 61).
    con = ScriptConsole(render(2957, 620, asked=True) + ['render triggered'] + render(2958, 58))
    _, line, _ = suites.wait_requested_render(con, ESP32, 30)
    assert line == 'render #2957 done in 623 ms'


def test_a_render_running_when_asked_is_not_it():
    con = ScriptConsole(['render #10 started: scene "x"', 'render triggered', 'render #10 done in 900 ms']
                        + render(11, 40, asked=True))
    _, line, _ = suites.wait_requested_render(con, ESP32, 30)
    assert line == 'render #11 done in 43 ms'


def test_firmware_that_never_says_is_the_next_render_to_end():
    con = ScriptConsole(render(2998, 77) + ['render triggered'] + render(2999, 1598) + [PAUSE])
    _, line, got = suites.wait_requested_render(con, ESP32, 30)
    assert line == 'render #2998 done in 80 ms'
    assert [x for _, x in got][-1] == line


def test_a_board_known_not_to_say_waits_no_grace():
    con = ScriptConsole(render(5, 12) + render(6, 12))
    con.says_asked = False
    _, line, _ = suites.wait_requested_render(con, ESP32, 30)
    assert line == 'render #5 done in 15 ms'
    assert con.script[0].startswith('{"event":"render:scene"')  # nothing read past it


def test_two_misses_and_a_board_is_taken_not_to_say():
    con = ScriptConsole([])
    for n in (1, 2):
        con.script = render(n, 9) + [PAUSE]
        suites.wait_requested_render(con, ESP32, 30)
    assert con.says_asked is False


def test_a_pi_is_the_next_render_to_end():
    con = ScriptConsole(render(7, 20) + render(8, 30))
    _, line, _ = suites.wait_requested_render(con, {'kind': 'local', 'linux': True}, 30)
    assert line == 'render #7 done in 23 ms'


def scene_row(name, fps, period):
    return {'name': name, 'passive': {'animation': [{'fps': fps, 'periodMs': period}]}}


def run(rows):
    return {'frames': [{'name': 'Cloud-5', 'suites': {'scenes': {'scenes': rows}}}]}


def test_a_scene_that_asked_for_a_slower_pace_is_no_regression():
    # Cloud-5, 2026-12-11: the Kitchen sink slept 123 ms between frames by
    # its own choice (158 ms frames, met); on 12-03 it asked for 50.
    issues = report.compare(run([scene_row('Kitchen sink', 6.3, 158)]), run([scene_row('Kitchen sink', 29.2, 50)]))
    assert [i['kind'] for i in issues] == ['pace_asked']
    assert issues[0]['severity'] == 'note'


def test_a_frame_that_missed_the_pace_it_was_asked_is_one():
    issues = report.compare(run([scene_row('DVD logo bounce', 1.4, 33)]), run([scene_row('DVD logo bounce', 22.7, 33)]))
    assert [i['kind'] for i in issues] == ['fps_regression']


def test_a_refused_http_buffer_is_its_own_kind():
    line = ('W (904139) fos_nim_http: https://cloud-cdn.frameos.net: out of memory buffering HTTP response: '
            'total=0 internal=31251 psram=532896 largest_psram=524288')
    kinds = [k for k, pat in INCIDENT_PATTERNS.items() if pat.search(line)]
    assert kinds[0] == 'oom_refused'
    assert next(k for k, pat in INCIDENT_PATTERNS.items() if pat.search('E (1) heap: alloc failed')) == 'oom'


# ---- What the full bench of 2026-12-14 (release 2026.12.3) misread.

def test_the_render_after_the_asked_one_is_not_read_for_it():
    # The Advance 7.0" wore Windows 98: every benchmark render was followed by
    # a pass of the desktop's own, and 73 ms were filed for 2490.
    con = ScriptConsole(render(31, 2490, asked=True) + ['render triggered'] + render(32, 73))
    t, line, w = suites.requested_render(con, ESP32, 30)
    assert line == 'render #31 done in 2493 ms'
    assert [r['ms'] for r in w['renders']] == [2490] and [d['ms'] for d in w['done']] == [2493]


def test_a_slow_panel_is_judged_by_what_it_drew():
    # The 13.3" Spectra draws in the buffer its last refresh still reads.
    waited = {'done_ms': 35318, 'render_ms': 7116, 'pack_ms': 2432}
    assert suites.drawing_ms({'refresh_s': 35}, waited) == 9548
    assert suites.drawing_ms({'refresh_s': 4}, waited) == 35318
    assert suites.drawing_ms({'refresh_s': 35}, {'done_ms': 12000, 'render_ms': None}) == 12000


class RestartConsole(ScriptConsole):
    """Lines at the times given, as `wait_for` and `history` have them."""

    def __init__(self, script, boots):
        super().__init__([x for _, x in script])
        self.times = [t for t, _ in script]
        self.history = list(script)
        self.boots, self.incidents, self.t0 = boots, [], 0.0

    def wait_for(self, pred, timeout):
        got = []
        while self.script:
            t, x = self.times.pop(0), self.script.pop(0)
            got.append((t, x))
            if pred(x):
                return t, x, got
        return None, None, got

    def idle(self, seconds):
        return []

    def history_since(self, t0):
        return [x for t, x in self.history if t >= t0]


def restarted(taken, boot, refresh_s):
    con = RestartConsole([
        (taken, '{"event":"settings:sync","source":"esp32","status":"applied","detail":"restarting","changed":"rotate=90"}'),
        (boot, '{"event":"bootup","source":"esp32"}'),
        (boot + 1, '{"event":"wake","source":"esp32","cause":"restart"}'),
        (boot + 2, 'render #1 done in 900 ms'),
    ], [boot])
    out, issues = suites._asked_restart(con, {'refresh_s': refresh_s}, 100.0, 'rotate 90')
    return out, [i['kind'] for i in issues]


def test_a_restart_is_judged_from_the_setting_taken():
    # The SenseCAP: 32.5 of its 35.5 s were the wait for its next check-in.
    out, kinds = restarted(132.5, 135.5, 0)
    assert out['restart_ms'] == 35500 and out['held_ms'] == 3000 and kinds == []


def test_one_refresh_is_waited_out_before_a_restart_and_not_two():
    assert restarted(105.0, 131.0, 32)[1] == []
    # The E1002 on 2026.12.3: the picture queued behind it was shown too.
    out, kinds = restarted(105.0, 153.0, 32)
    assert out['held_ms'] == 48000 and kinds == ['restart_slow']


class LayoutConsole:
    linux = network = False

    def __init__(self, lines, scene):
        self.history = [(float(i), x) for i, x in enumerate(lines)]
        self.boots, self.scene = [1.0], scene

    def usb_api_json(self, sub, timeout=20.0):
        return self.scene


def test_a_layout_chosen_on_the_frame_is_seen():
    from framebench.benchmarks import frame_layout
    clock = 'loadScene: "clock" resident (1 of 11)'
    worn = 'loadScene: "layout-windows-98" resident alongside'
    # Beside the boot's first scene, which does not name it: the frame's.
    assert frame_layout(LayoutConsole(['', clock, worn], {'id': 'clock'}), 'clock') == 'layout-windows-98'
    # The scene's own (its install's), one from before the boot, and none.
    own = {'id': 'clock', 'layout': {'sceneId': 'layout-windows-98'}}
    assert frame_layout(LayoutConsole(['', clock, worn], own), 'clock') is None
    assert frame_layout(LayoutConsole([clock, worn, ''], {'id': 'clock'}), 'clock') is None
    assert frame_layout(LayoutConsole(['', clock, worn], None), 'clock') is None
    assert frame_layout(LayoutConsole(['', clock], {'id': 'clock'}), 'clock') is None


def test_a_desktop_carried_after_the_boot_is_no_choice():
    """The SenseCAP, 2026-12-18: booted on Scene store with nothing around it,
    then Home, whose own Windows 98 was carried into the next scene. Read off
    that scene, it was the frame's choice, and the suite's restore made it
    one."""
    from framebench.benchmarks import frame_layout
    lines = ['', 'loadScene: "scene-store" resident (1 of 23)', 'loadScene: "home" resident (1 of 23)',
             'loadScene: "7edb9ece" resident alongside', 'loadScene: "slideshow" resident (1 of 23)']
    assert frame_layout(LayoutConsole(lines, {'id': 'slideshow'}), 'slideshow') is None


# ------------------------------------------------ a console that ran late
# (The full bench of 2026-12-17, nine boards on one host.) The AMOLED 1.75"
# switched to Pixel toys in 372 ms and its lines came 13 s after it.
METRICS = '{"event":"metrics","source":"esp32","uptimeSeconds":%d,"renders":1}'


class HeardConsole(ScriptConsole):
    def __init__(self, history, script=()):
        super().__init__(script)
        self.history = list(history)

    def history_since(self, t):
        return [x for when, x in self.history if when >= t]

    def wait_for(self, pred, timeout):
        while self.script:
            when, text = self.script.pop(0)
            self.history.append((when, text))
            if pred(text):
                return when, text, []
        return None, None, []


def test_lateness_is_what_a_line_has_over_the_boots_best():
    points = [(10.0, 4), (20.1, 14), (393.2, 387), (411.8, 392), (430.0, 424)]
    assert suites.lateness_s(points, 397.0) == pytest.approx(13.8, abs=0.1)
    assert suites.lateness_s(points, 425.0) == pytest.approx(0.0, abs=0.1)
    # Another boot has another difference of the clocks.
    assert suites.lateness_s([(10.0, 4), (500.0, 494), (510.0, 2), (520.0, 12)], 505.0) == 0
    assert suites.lateness_s([], 0.0) == 0


def test_a_switch_the_console_was_late_for_is_not_the_boards():
    slow = suites.issue('slow', 'switch_wait', 'scene Pixel toys', 'slow')
    entry = {'wall_ms': 13021, 'done_ms': 372}
    con = HeardConsole([(10.0, METRICS % 4), (393.2, METRICS % 387)],
                       [(410.5, 'render #954 done in 372 ms'), (411.8, METRICS % 392)])
    got = suites.slow_wait(con, 397.3, entry, slow, suites.issue('note', 'console_late', 'scene Pixel toys', ''))
    assert got['severity'] == 'note' and got['kind'] == 'console_late' and '14 s behind' in got['detail']
    assert entry['wall_ms'] is None and entry['done_ms'] is None and entry['console_late_s'] == 13.8


def test_a_switch_the_board_waited_for_stays_slow():
    slow = suites.issue('slow', 'switch_wait', 'scene Weather', 'slow')
    for lines in ([(411.8, METRICS % 405)],  # on time
                  [(414.4, METRICS % 405)],  # 2.6 s late of a 13 s wait
                  []):                       # nothing that says
        entry = {'wall_ms': 13021, 'done_ms': 372}
        con = HeardConsole([(10.0, METRICS % 4), (393.2, METRICS % 387)], lines)
        assert suites.slow_wait(con, 397.3, entry, slow, suites.issue('note', 'console_late', 'x', '')) is slow
        assert entry == {'wall_ms': 13021, 'done_ms': 372}


# ------------------------------------- an earlier run that measured otherwise
def warm_row(name, ms, asked):
    row = {'name': name, 'warm': [{'render_ms': ms, 'ms': ms, 'done_ms': ms, 'in_place': True} for _ in range(3)]}
    return {**row, 'asked': True} if asked else row


def test_a_render_the_earlier_run_could_not_tell_is_no_regression():
    old, new = warm_row('Analog clock face', 71, False), warm_row('Analog clock face', 1683, True)
    issues = report.compare(run([new]), run([old]))
    assert [(i['severity'], i['kind']) for i in issues] == [('note', 'not_comparable')]
    # Both say which render it was: what it reads is what it is.
    issues = report.compare(run([new]), run([{**old, 'asked': True}]))
    assert [(i['severity'], i['kind']) for i in issues] == [('fail', 'regression')]


def bench_run(flick_ms, layout):
    suite = {'benchmark': {'scroll': {'gestures': {'flick': {'avg_ms': flick_ms, 'fps': 3}}}},
             'issues': [suites.issue('note', 'frame_layout', 'benchmark', 'taken off')] if layout else []}
    return {'frames': [{'name': 'Advance 7', 'suites': {'benchmark': suite}}]}


def test_a_benchmark_drawn_in_a_window_is_not_compared_with_a_whole_panels():
    issues = report.compare(bench_run(335, True), bench_run(82, False))
    assert [(i['severity'], i['kind']) for i in issues] == [('note', 'not_comparable')]
    assert [i['kind'] for i in report.compare(bench_run(335, True), bench_run(82, True))] == ['scroll_regression']
    assert [i['kind'] for i in report.compare(bench_run(335, False), bench_run(82, False))] == ['scroll_regression']


def switcher_run(flick):
    suite = {'benchmark': {'switcher': {'scenes': 15, 'gestures': {'flick_short': flick}}}, 'issues': []}
    return {'frames': [{'name': 'Advance 7', 'suites': {'benchmark': suite}}]}


def test_a_gesture_of_two_pictures_is_not_timed_as_a_scroll():
    # The Advance 7.0"'s scene list, 8 px longer than its box: the release drew
    # five pictures that changed nothing for a short flick (one of 17 ms), main
    # two (2026-12-21).
    release = {'frames': 5, 'avg_ms': 45, 'max_ms': 148, 'fps': 15.9}
    issues = report.compare(switcher_run({'frames': 2, 'avg_ms': 87, 'max_ms': 93, 'fps': 10.3}), switcher_run(release))
    assert [(i['severity'], i['kind']) for i in issues] == [('note', 'not_comparable')]
    # Pictures enough on both sides: a slower scroll is one.
    issues = report.compare(switcher_run({'frames': 4, 'avg_ms': 87, 'max_ms': 150, 'fps': 10.3}), switcher_run(release))
    assert [(i['severity'], i['kind']) for i in issues] == [('slow', 'scroll_regression')]


# ------------------------------------------- the build a run is filed under
def test_a_run_is_filed_under_what_the_board_said_not_the_saved_inventory(tmp_path, monkeypatch):
    # Nine boards flashed with main were filed as the release they ran when
    # inventory.json was saved (2026-12-17).
    import bench
    said = {'version': '2026.12.5', 'elfSha256': 'd7ff5c65d99358f4ce0e82a8', 'board': {}}
    monkeypatch.setattr(bench, 'SUITES', {'status': lambda ctx, frame: {'status': said, 'issues': []}})
    results = []
    ctx = type('Ctx', (), {'out_dir': str(tmp_path)})()
    bench.run_frame(ctx, {'name': 'x', 'kind': 'local', 'version': '2026.12.3', 'elf': '66f91d80ddd535c6'}, ['status'], results)
    assert (results[0]['version'], results[0]['elf']) == ('2026.12.5', 'd7ff5c65d99358f4')


def test_a_soak_that_settles_after_its_first_round_is_no_leak():
    # The SenseCAP on #1461, 2026-12-20: psramFree after rounds 1 to 5. The
    # first round's step (the restart before the soak, the backend's scene
    # patch in it) fell after its sample, then the usual crumbs.
    after_step = [2676168, 2572664, 2571012, 2567784, 2556072]
    got = suites.free_trend_issues('psramFree', after_step, 65536)
    assert [(i['severity'], i['kind']) for i in got] == [('note', 'memory_settling')]
    # The release the same night: the step fell before the first sample.
    assert suites.free_trend_issues('psramFree', [2854788, 2852604, 2848920, 2846760, 2843036], 65536) == []
    # The same pace every round: a leak.
    leak = [2800000 - 20000 * r for r in range(5)]
    assert [(i['severity'], i['kind']) for i in suites.free_trend_issues('psramFree', leak, 65536)] == [('fail', 'leak')]
    # A step, then a leak that alone is more than the tolerance: a leak.
    stepped = [2800000, 2650000, 2620000, 2590000, 2560000]
    assert [(i['severity'], i['kind']) for i in suites.free_trend_issues('psramFree', stepped, 65536)] == [('fail', 'leak')]
    # A round that gave memory back, or less than the tolerance: nothing.
    assert suites.free_trend_issues('psramFree', [2676168, 2572664, 2580000, 2567784, 2556072], 65536) == []
    assert suites.free_trend_issues('internalFree', [46831, 43203, 43215, 43215, 43211], 4096) == []
    # A Pi's system memory falling: the journal's, a note.
    pi = [900 << 20, 880 << 20, 860 << 20, 840 << 20, 820 << 20]
    assert [i['kind'] for i in suites.free_trend_issues('ramAvailable', pi, 4 << 20, linux_rss=True)] == ['ram_falling']
    assert [i['kind'] for i in suites.free_trend_issues('ramAvailable', pi, 4 << 20)] == ['leak']


def soak_of(monkeypatch, psram):
    """The soak suite over a board that says `psram` free at each status."""
    left = list(psram)
    con = types.SimpleNamespace(drain=lambda: None, send=lambda c: None, idle=lambda s: None)
    monkeypatch.setattr(suites, 'status', lambda c: {'memory': {'psramFree': left.pop(0), 'internalFree': 79000}})
    monkeypatch.setattr(suites, 'scene_list', lambda c: [{'id': 'clock'}])
    monkeypatch.setattr(suites, 'wait_render', lambda *a, **k: None)
    monkeypatch.setattr(suites, 'incidents_since', lambda *a, **k: [])
    ctx = types.SimpleNamespace(quick=False, full=True, console=lambda f: con)
    return suites.suite_soak(ctx, {'kind': 'local', 'refresh_s': 0})


def test_a_leak_is_one_when_the_next_round_falls_too(monkeypatch):
    # The watch, 2026-12-26: the last sample low, the memory back right after.
    watch = [5287056, 5390004, 5382404, 5380812, 5379080, 5286016]
    got = soak_of(monkeypatch, [*watch, 5377400])
    assert got['issues'] == [] and len(got['soak']) == 7
    got = soak_of(monkeypatch, [5400000 - 50000 * i for i in range(7)])
    assert [(i['severity'], i['kind']) for i in got['issues']] == [('fail', 'leak')]
    # Nothing falling: no round more than asked for.
    assert len(soak_of(monkeypatch, [5400000] * 6)['soak']) == 6
