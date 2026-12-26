"""The `layouts` suite (framebench/layouts.py): what it reads as a scene's
error, and the scenes it puts on a board.
Run: python3 -m pytest tools/frame-bench/test_layouts.py"""
import json
import os
import sys
import time
import types

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import layouts, suites  # noqa: E402

# A reTerminal E1002 on 2026.12.3, the Agenda sample in the Sticky layout: the
# render that drew the error ended like any other.
OVERFLOWED = [
    'render #4 started: scene "t-agenda-wrapped"',
    '{"event":"log:45:icalJson","message":"{\\"event\\":\\"reply\\",\\"eventsInRange\\":26}"}',
    '{"event":"interpreter:setField:error","nodeId":43,"input":"image","error":"SyntaxError: stack overflow",'
    '"stacktrace":"app_runtime.nim(5426)    ensureReady\\n","producer":44,"sceneId":"t-agenda-wrapped"}',
    'render #4 done in 2932 ms',
]


def test_a_scene_that_drew_its_error_is_one():
    assert layouts.scene_errors(OVERFLOWED) == [OVERFLOWED[2]]
    thrown = '{"event":"error:14:jsxUi","error":"JS app get failed: stack overflow"}'
    assert layouts.scene_errors([thrown]) == [thrown]


def test_what_the_isolated_board_says_of_its_backend_is_none():
    assert layouts.scene_errors([
        '{"event":"settings:sync","source":"esp32","status":"error","detail":"connect-failed:ESP_ERR_HTTP_CONNECT"}',
        'E (41000295) esp-tls: [sock=55] delayed connect error: Connection reset by peer',
        '{"event":"initInterpretedDone","sceneId":"frame-bench-layouts-layout","nodes":3}',
    ]) == []


def test_every_scene_wears_the_layout_and_the_split_shows_the_other_two():
    layout, wrapped = layouts.scenes(lambda sid: suites._sample_scene(suites.samples_root(), sid))
    assert layout['settings']['isLayout'] is True
    assert [s['layout']['sceneId'] for s in wrapped] == [layout['id']] * 3
    agenda, other, split = wrapped
    assert [n['data']['keyword'] for n in split['nodes'] if n['type'] == 'scene'] == [agenda['id'], other['id']]
    # The app's source is in it, not a path to it: a board takes it as it is.
    assert 'export function get' in agenda['apps']['agendaList']['sources']['app.tsx']


def test_they_are_graphs_however_the_samples_are_written():
    # As one app each, the layout and its scene start higher up the stack, and
    # the suite passed on the release that failed on a user's frame.
    layout, wrapped = layouts.scenes(lambda sid: suites._sample_scene(suites.samples_root(), sid))
    for scene in [layout, *wrapped]:
        assert not scene.get('app'), scene['id']
        assert any(n['data'].get('keyword') == 'render' for n in scene['nodes']), scene['id']


def test_it_runs_by_default():
    assert 'layouts' in suites.DEFAULT['local']


class Board:
    """A board's console as far as the suite goes: a store that takes a put by
    the firmware's own rule (fos_scenes.c `store_has_room`), and the layout's
    start in the log at each switch to a scene that wears it."""

    def __init__(self, total, used):
        self.total, self.used, self.held = total, used, {}
        self.sent, self.log, self.boots = [], [], []
        self.shown = self.worn = self.parked = None

    def usb_api_json(self, sub, timeout=20.0):
        if sub == 'scene-list':
            return {'scenes': [{'id': sid} for sid in self.held],
                    'storage': {'stateTotalBytes': self.total, 'stateUsedBytes': self.used}}
        return None  # scene-get: the scene shown wears no layout

    def put_bytes(self, cmd, payload, timeout):
        n = len(payload)
        if self.total - self.used < n + n // 8 + 64 * 1024:
            return False, f'__FRAMEOS_USB_ERROR__ scene-put UNKNOWN ERROR no room on /state, payload={n}'
        scene = json.loads(payload)
        self.held[scene['id']] = (n, scene)
        self.used += n
        self.parked = None
        return True, '__FRAMEOS_USB_OK__ scene-put'

    def usb_api(self, cmd, timeout=20.0):
        self.sent.append(cmd)
        if cmd.startswith('scene-delete '):
            n, _ = self.held.pop(cmd.split()[1], (0, None))
            self.used -= n
            self.parked = None

    def send(self, cmd):
        self.sent.append(cmd)
        if cmd.startswith('scene '):
            self.show(cmd.split()[1])

    def show(self, sid, restarted=False):
        """A scene shown. Its layout starts once: the next scene that wears
        it, a scene of none between them or not, takes the instance there is
        (single_scene_host.nim `takeParkedLayout`) and the log says nothing.
        New scenes let the kept one go (embedded_runtime.nim, a new list), and
        so does a restart, after which the board starts on the scene it showed."""
        if restarted:
            self.worn = self.parked = None
        self.shown = sid
        wears = ((self.held.get(sid, (0, {}))[1] or {}).get('layout') or {}).get('sceneId')
        if getattr(self, 'choice', '') == 'none' or getattr(self, 'broken', False):
            wears = None
        if self.worn and self.worn != wears:
            self.parked, self.worn = self.worn, None
        if wears and self.worn != wears:
            if self.parked != wears:
                self.log.append((time.time(), '{"event":"initInterpretedDone","sceneId":"%s","nodes":3}' % wears))
            self.parked, self.worn = None, wears

    def idle(self, seconds):
        pass

    def history_since(self, t):
        return [line for at, line in self.log if at >= t]


def run_suite(monkeypatch, board):
    from framebench import benchmarks
    for name in ('isolate', 'restore', 'note_scene'):
        monkeypatch.setattr(benchmarks, name, lambda *a, **k: None)
    monkeypatch.setattr(benchmarks, 'frame_layout', lambda *a, **k: None)
    board.noted = []
    monkeypatch.setattr(benchmarks, 'note_layout', lambda frame, layout: board.noted.append(layout))

    def choose(con, frame, layout):
        con.sent.append(f'set layout {layout}')
        con.choice = '' if layout == '-' else layout
        con.show(con.shown, restarted=True)  # the restart the choice takes

    monkeypatch.setattr(benchmarks, 'set_frame_layout', choose)
    monkeypatch.setattr(suites, 'status', lambda con: {'scenes': {'currentSceneId': 'home'}, 'config': {}})
    monkeypatch.setattr(suites, 'wait_render', lambda *a, **k: None)
    monkeypatch.setattr(suites, 'incidents_since', lambda *a, **k: [])

    def switch(con, frame, sid, name):
        t = time.time()
        con.send(f'scene {sid}')
        return True, t, t, 'render done', {'done': [{'ms': 1000}]}

    monkeypatch.setattr(suites, 'switch_scene', switch)
    ctx = types.SimpleNamespace(quick=False, isolate=False, console=lambda frame: board)
    return layouts.suite_layouts(ctx, {'kind': 'local', 'port': 'usb:test:1'})


def test_a_board_with_room_holds_the_three_at_once(monkeypatch):
    board = Board(24 * 1024 * 1024, 2 * 1024 * 1024)
    out = run_suite(monkeypatch, board)
    assert [r['scene'] for r in out['layouts']] == [
        'Bench: agenda in a layout', 'Bench: word guess in a layout', 'Bench: split in a layout']
    assert out['issues'] == []
    assert not any(c.startswith('scene-delete') for c in board.sent)


def test_a_full_board_takes_them_one_at_a_time_and_says_the_split_wants_room(monkeypatch):
    # The SenseCAP on main c812943 (2026-12-18): its own 24 scenes, and the
    # word guess refused beside the agenda (128,763 bytes free, 132,473 asked).
    board = Board(956_561, 733_924)
    out = run_suite(monkeypatch, board)
    assert [r['scene'] for r in out['layouts']] == ['Bench: agenda in a layout', 'Bench: word guess in a layout']
    assert all(r['ok'] for r in out['layouts'])
    assert [(i['severity'], i['kind'], i['where']) for i in out['issues']] == [
        ('note', 'layouts_no_room', 'Bench: split in a layout')]
    # Off the agenda's layout first, then the agenda off, then the word guess on.
    plain = f'scene {layouts.PREFIX}-plain'
    gone = f'scene-delete {layouts.PREFIX}-agenda'
    assert board.sent.index(plain) < board.sent.index(gone) < board.sent.index(f'scene {layouts.PREFIX}-other')


def test_the_room_rule_is_the_stores():
    assert layouts.takes(None, 10 ** 9)
    assert not layouts.takes(128_763, 59_500)  # 59,500 + 7,437 + 65,536 = 132,473
    assert layouts.takes(132_473, 59_500)


def test_a_frame_whose_own_choice_is_none_is_benched_with_each_scenes_own(monkeypatch):
    # The 4.2" CrowPanel, 2026-12-26: `set layout none` left by a clean-up, and
    # the agenda "drawn without its layout" on a firmware that had lost none.
    board = Board(24 * 1024 * 1024, 2 * 1024 * 1024)
    board.choice = 'none'
    out = run_suite(monkeypatch, board)
    assert [(i['severity'], i['kind'], i['where']) for i in out['issues']] == [
        ('note', 'frame_layout_none', 'Bench: agenda in a layout')]
    assert [r['scene'] for r in out['layouts']] == [
        'Bench: agenda in a layout', 'Bench: word guess in a layout', 'Bench: split in a layout']
    assert all(r['ok'] for r in out['layouts'])
    # Each scene's own for the suite, and `none` is what the restore puts back.
    assert [c for c in board.sent if c.startswith('set layout')] == ['set layout -']
    assert board.noted == ['none']
    # Shown again from a scene of no layout: the scene on the panel is not started twice.
    agenda = f'scene {layouts.PREFIX}-agenda'
    first = board.sent.index(agenda)
    assert board.sent.index(f'scene {layouts.PREFIX}-plain', first) < board.sent.index(agenda, first + 1)


def test_a_layout_not_worn_with_the_choice_off_is_still_the_failure(monkeypatch):
    board = Board(24 * 1024 * 1024, 2 * 1024 * 1024)
    board.broken = True  # a firmware that starts no layout, whatever is chosen
    out = run_suite(monkeypatch, board)
    assert ('fail', 'layouts_not_worn', 'Bench: agenda in a layout') in [
        (i['severity'], i['kind'], i['where']) for i in out['issues']]
    assert not any(i['kind'] == 'frame_layout_none' for i in out['issues'])
    # It was not the choice: nothing is noted for the restore to put back.
    assert board.noted == ['none', None]


def test_a_linux_frame_is_not_asked_for_a_choice_it_keeps_elsewhere(monkeypatch):
    board = Board(24 * 1024 * 1024, 2 * 1024 * 1024)
    board.broken, board.linux = True, True
    out = run_suite(monkeypatch, board)
    assert not any(c.startswith('set layout') for c in board.sent)
    assert any(i['kind'] == 'layouts_not_worn' for i in out['issues'])
