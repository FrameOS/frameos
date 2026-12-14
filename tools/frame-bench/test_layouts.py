"""The `layouts` suite (framebench/layouts.py): what it reads as a scene's
error, and the scenes it puts on a board.
Run: python3 -m pytest tools/frame-bench/test_layouts.py"""
import os
import sys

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
