"""What a console gets wrong that the board did right (framebench/suites.py):
a render whose `done` line was lost on the way, a key press the render task
read as a hold, and the built-in scenes asked of a frame that is on one.
Run: python3 -m pytest tools/frame-bench/test_console_artefacts.py"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import suites  # noqa: E402


class Board:
    """A console whose board is a function: what it says to each command
    sent. `wait_for` reads what it said so far and waits for more, as the
    real one does, up to `patience` seconds (never the caller's timeout: a
    test's board says all it will at once)."""

    def __init__(self, says, patience=0.6):
        self.says = says
        self.sent = []
        self.lines = []
        self.patience = patience

    def send(self, cmd):
        self.sent.append(cmd)
        self.lines.extend(self.says(cmd) or [])

    def drain(self):
        out, self.lines = self.lines, []
        return out

    def wait_for(self, pred, timeout):
        got = []
        end = time.time() + min(timeout, self.patience)
        while True:
            while self.lines:
                x = self.lines.pop(0)
                got.append((time.time(), x))
                if pred(x):
                    return got[-1][0], x, got
            if time.time() >= end:
                return None, None, got
            time.sleep(0.005)


def event(kind, **more):
    return json.dumps({'event': kind, 'source': 'esp32', **more}, separators=(',', ':'))


ASKED = event('render:scene', sceneName='GitHub stars', reason='asked', count=1915, ms=0)
DONE = event('render:done', sceneName='GitHub stars', status='ok', count=1915, ms=2536, freePsram=2722000)
FRAME = {'kind': 'local', 'module': 'board'}


# ------------------------------------------------ a `done` line lost on the way
def test_a_render_whose_done_line_was_lost_ends_at_its_event():
    # The SenseCAP, 2026-12-26: `render:done` for #1915, then the metrics; the
    # console's `render #1915 done in 2536 ms` never came.
    con = Board(lambda cmd: ['render #1915 started: scene "GitHub stars"', ASKED, DONE, event('metrics', freeHeapKB=38)])
    con.send('render')
    t, line, window = suites.requested_render(con, FRAME, 30)
    assert t and line == DONE
    assert window['done'] == [{'t': window['done'][0]['t'], 'n': 1915, 'ms': 2536, 'lost_line': True}]
    assert window['events_done'][0]['freePsram'] == 2722000


def test_a_render_that_says_both_ends_at_the_consoles_line_as_before():
    con = Board(lambda cmd: [ASKED, DONE, 'render #1915 done in 2536 ms', event('metrics', freeHeapKB=38)])
    con.send('render')
    t, line, window = suites.requested_render(con, FRAME, 30)
    assert line == 'render #1915 done in 2536 ms'
    assert [(d['n'], d['ms'], d.get('lost_line')) for d in window['done']] == [(1915, 2536, None)]
    # Nothing of it is left for the next wait to take for a render of its own.
    assert con.lines == [event('metrics', freeHeapKB=38)]


def test_another_renders_event_is_not_the_asked_ones_end():
    tick = event('render:done', sceneName='GitHub stars', status='ok', count=1914, ms=9)
    con = Board(lambda cmd: [ASKED, tick, 'render #1914 done in 9 ms', DONE, 'render #1915 done in 2536 ms'])
    con.send('render')
    t, line, window = suites.requested_render(con, FRAME, 30)
    assert line == 'render #1915 done in 2536 ms' and [d['n'] for d in window['done']] == [1915]


def test_a_render_that_never_ends_is_still_no_render():
    con = Board(lambda cmd: [ASKED])
    con.send('render')
    t, line, _ = suites.requested_render(con, FRAME, 30)
    assert t is None and line is None


# ------------------------------------------- the built-in scenes from the home
def at_home(monkeypatch, shown, default=None):
    monkeypatch.setattr(suites, 'status', lambda con: {'scenes': {'currentSceneId': shown, 'default': default}})
    monkeypatch.setattr(suites, 'scene_list', lambda con: [{'id': 'frame-layout', 'isLayout': True}, {'id': 'clock'}, {'id': 'weather'}])
    monkeypatch.setattr(suites, 'render_timeout', lambda frame: 5)
    return Board(lambda cmd: [f'render #7 started: scene "{cmd.split()[1]}"', 'render #7 done in 120 ms'] if cmd.startswith('scene ') else [])


def test_a_frame_on_its_scene_list_is_shown_a_scene_of_its_own_first(monkeypatch):
    con = at_home(monkeypatch, 'system/sceneSwitcher')
    assert suites.own_scene_first(con, FRAME) == ('system/sceneSwitcher', 'clock')
    assert con.sent == ['scene clock'] and con.lines == []


def test_it_is_the_frames_default_scene_where_it_has_one(monkeypatch):
    con = at_home(monkeypatch, 'system/sceneSettings', default='weather')
    assert suites.own_scene_first(con, FRAME) == ('system/sceneSettings', 'weather')


def test_a_frame_on_a_scene_of_its_own_is_left_alone(monkeypatch):
    con = at_home(monkeypatch, 'weather')
    assert suites.own_scene_first(con, FRAME) is None and con.sent == []


# ------------------------------------------------- a press the board held
HOME = {'label': 'HOME', 'pin': 2, 'role': 'menu'}
# As the 4.2" CrowPanel's preset has them (tools/ux-bench/panels.json).
MAP = [{'event': 'button', 'match': {'label': 'HOME', 'action': 'press'}, 'emit': 'sceneSwitcher', 'as': {}},
       {'event': 'button', 'match': {'label': 'HOME', 'action': 'longPress'}, 'emit': 'sceneSettings', 'as': {}}]


def keys_board(monkeypatch, reads):
    """A board with a Home key over its Clock. `reads` says how the board
    read each press, in turn: 'hold' (its render task took the up a render
    late) or 'press'."""
    monkeypatch.setattr(suites, 'board_keys', lambda frame: {'keys': [HOME], 'eventMap': MAP})
    monkeypatch.setattr(suites, '_console_rotate', lambda con: 0)
    monkeypatch.setattr(suites, 'status', lambda con: {'scenes': {'currentSceneId': 'clock'}})
    monkeypatch.setattr(suites, 'settle_renders', lambda con, *a, **k: None)
    monkeypatch.setattr(suites, 'render_timeout', lambda frame: 5)
    turn = {'n': 0, 'render': 120}

    def render(scene):
        turn['render'] += 1
        n = turn['render']
        return [f'render #{n} started: scene "{scene}"', f'render #{n} done in 300 ms']

    def says(cmd):
        if cmd.startswith('event gpio ') and '"action":"down"' in cmd:
            return [event('event:gpio', origin='system', payload={'pin': 2, 'label': 'HOME', 'role': 'menu', 'action': 'down', 'level': 0})]
        if cmd.startswith('event gpio '):
            read = reads[min(turn['n'], len(reads) - 1)]
            turn['n'] += 1
            if read == 'hold':
                return [event('event:button', origin='system', payload={'pin': 2, 'label': 'HOME', 'role': 'menu', 'action': 'longPress', 'durationMs': 1000}),
                        event('event:mapped', name='button', emit='sceneSettings'), 'scene changed: system/sceneSettings',
                        *render('system/sceneSettings')]
            return [event('event:button', origin='system', payload={'pin': 2, 'label': 'HOME', 'role': 'menu', 'action': 'press', 'durationMs': 0}),
                    event('event:open', sceneId='system/sceneSwitcher'), *render('system/sceneSwitcher')]
        if cmd.startswith('scene '):
            return render(cmd.split()[1])
        if cmd == 'event sceneSwitcher':
            return render('clock')
        return []
    return Board(says)


def gpio(con):
    return [(json.loads(c.split(' ', 2)[2])['action'], i) for i, c in enumerate(con.sent) if c.startswith('event gpio ')]


def test_a_press_the_board_read_as_a_hold_is_pressed_again_with_its_edges_together(monkeypatch):
    con = keys_board(monkeypatch, ['hold', 'press'])
    issues = []
    out = suites.key_presses(con, FRAME, issues, walkable=False)
    assert issues == []
    assert out['key_switcher']['key'] == 'HOME' and out['key_switcher']['wall_ms'] is not None
    assert out['key_switcher']['edges_together'] is True
    # What the hold opened was put away before the second press: the scene
    # the key was pressed over, shown again.
    assert 'scene clock' in con.sent
    presses = gpio(con)
    assert [a for a, _ in presses] == ['down', 'up', 'down', 'up']
    assert presses[3][1] == presses[2][1] + 1                 # nothing between the second press's edges
    assert con.sent.index('scene clock') < presses[2][1]
    assert con.sent[-1] == 'event sceneSwitcher'             # the list it opened is closed


def test_a_press_read_as_a_press_is_timed_once_as_before(monkeypatch):
    con = keys_board(monkeypatch, ['press'])
    issues = []
    out = suites.key_presses(con, FRAME, issues, walkable=False)
    assert issues == [] and out['key_switcher']['wall_ms'] is not None
    assert 'edges_together' not in out['key_switcher']
    assert [a for a, _ in gpio(con)] == ['down', 'up']


def test_a_board_that_holds_every_press_is_a_note_and_no_time(monkeypatch):
    con = keys_board(monkeypatch, ['hold'])
    issues = []
    out = suites.key_presses(con, FRAME, issues, walkable=False)
    assert out['key_switcher'] == {'wall_ms': None, 'held': True, 'key': 'HOME'}
    assert [(i['severity'], i['kind'], i['where']) for i in issues] == [('note', 'key_press_held', 'key_switcher (HOME)')]
    assert len(gpio(con)) == 2 * suites.PRESS_TRIES
    assert 'event sceneSwitcher' not in con.sent              # no list was opened: none to close
