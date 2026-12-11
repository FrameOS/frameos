"""What the full bench of 2026-12-11 misread: the render a `render` asked for
(suites.py `wait_requested_render`), a scene that asked for a slower pace
(report.py `compare`), a refused HTTP buffer (console.py INCIDENT_PATTERNS).
Run: python3 -m pytest tools/frame-bench/test_findings.py"""
import os
import sys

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
