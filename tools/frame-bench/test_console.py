"""The console's line reader (framebench/console.py `line_text`)."""
import json
import sys
import time
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from framebench.console import line_text  # noqa: E402


def test_prompts_in_front_go():
    assert line_text(b'frameos> I (123) render #4 done in 210 ms\r') == 'I (123) render #4 done in 210 ms'
    assert line_text(b'frameos> frameos> __FRAMEOS_USB_OK__ scene-put') == '__FRAMEOS_USB_OK__ scene-put'
    assert line_text(b'frameos>') == ''
    assert line_text(b'  frameos>   ') == ''


def test_a_payload_keeps_the_prompt_it_holds():
    scene = {'apps': {'terminal': {'sources': {'app.tsx': "const PROMPT = 'frameos>'\n"}}}}
    line = json.dumps(scene, separators=(',', ':'))
    assert line_text(line.encode()) == line
    assert line_text(b'frameos> ' + line.encode() + b'\r') == line


def test_a_log_line_that_mentions_the_prompt_keeps_it():
    assert line_text(b'I (5) console: prompt is frameos> now') == 'I (5) console: prompt is frameos> now'


# ---------------------------------------------------------------- lines lost on the way
# The reTerminal E1003 behind flasher-one, 2026-12-26, with the dev box building at load 100:
# its `power` line with `true,"charging"` gone from the middle, as the bench read it.
WHOLE = ('{"event":"power","source":"esp32","deepSleep":"off","onBattery":false,"wakeCheckSeconds":900,'
         '"batteryMillivolts":4106,"batteryPercent":90,"usbPower":true,"charging":false}')
BROKEN = WHOLE.replace('true,"charging"', '')


class FakeSerial:
    def __init__(self, data: bytes):
        self.data, self.written = data, []

    def read(self, n):
        out, self.data = self.data[:n], self.data[n:]
        if not out:
            time.sleep(0.01)
        return out

    def write(self, data):
        self.written.append(data)

    def close(self):
        pass


def read_through(monkeypatch, lines):
    from framebench import console
    monkeypatch.setattr(console, 'open_serial', lambda port, baud, timeout: FakeSerial(('\n'.join(lines) + '\n').encode()))
    con = console.Console('usb:test:1')
    try:
        deadline = time.time() + 5
        while len(con.history) < len(lines) and time.time() < deadline:
            time.sleep(0.01)
    finally:
        con.close()
    return con


def test_a_json_line_is_whole_or_lost_bytes():
    from framebench import console
    assert console.whole(WHOLE)
    assert not console.whole(BROKEN)
    assert not console.whole(WHOLE[:-20])


def test_the_reader_counts_the_json_lines_that_came_broken(monkeypatch):
    from framebench import console
    con = read_through(monkeypatch, [WHOLE, 'render #4 done in 12 ms', BROKEN, WHOLE, BROKEN, 'I (41) wifi: connected',
                                     BROKEN] + [WHOLE] * 40)
    lost = console.loss(con)
    assert (lost['event_lines'], lost['broken']) == (45, 3)
    assert lost['samples'] == [BROKEN] * 3
    assert [(i['severity'], i['kind']) for i in lost['issues']] == [('note', 'console_loss')]
    assert '3 of 45 JSON lines came broken (6.67 %)' in lost['issues'][0]['detail']


def test_a_line_or_two_cut_by_a_restart_is_no_lossy_link(monkeypatch):
    from framebench import console
    con = read_through(monkeypatch, [WHOLE, BROKEN, WHOLE, BROKEN] + [WHOLE] * 10)
    lost = console.loss(con)
    assert (lost['event_lines'], lost['broken'], lost['issues']) == (14, 2, [])


def test_a_long_run_with_a_few_broken_lines_is_none_either():
    from framebench import console
    con = types.SimpleNamespace(events=20000, broken_count=4, broken=[(0.0, BROKEN)] * 4)
    assert console.loss(con)['issues'] == []
    con.broken_count = 26  # the E1003's count that night, of 5192
    con.events = 5192
    assert [i['kind'] for i in console.loss(con)['issues']] == ['console_loss']


def test_a_console_that_counts_no_lines_says_nothing():
    from framebench import console
    assert console.loss(types.SimpleNamespace(history=[])) is None  # a Pi's journal, a network board's log


def test_a_port_just_opened_gets_an_empty_line_before_its_first_command(monkeypatch):
    # The SenseCAP and the Advance 7.0" at a run's start, the E1002 and the
    # E1003 after flasher-one's restart (2026-12-26): junk in the board's line
    # buffer, and `unknown command: <junk>usb_api` for the first command sent.
    from framebench import console
    port = FakeSerial(b'')
    monkeypatch.setattr(console, 'open_serial', lambda *a: port)
    con = console.Console('usb:test:1')
    try:
        con.send('usb_api status')
        con.send('restart')
    finally:
        con.close()
    assert port.written == [b'\r\n', b'usb_api status\r\n', b'restart\r\n']


class GoneSerial(FakeSerial):
    def read(self, n):
        raise OSError('connection failed (reader thread died)')


def test_a_connection_that_went_and_came_back_is_said_and_starts_clean(monkeypatch):
    from framebench import console
    real = time.sleep
    monkeypatch.setattr(time, 'sleep', lambda s: real(min(s, 0.01)))  # the reader's second between tries
    back = FakeSerial((WHOLE + '\n').encode())
    ports = [GoneSerial(b''), back]
    monkeypatch.setattr(console, 'open_serial', lambda *a: ports.pop(0))
    con = console.Console('usb:test:1')
    try:
        deadline = time.time() + 5
        while not con.history and time.time() < deadline:
            real(0.01)
        con.send('event setCurrentScene {"sceneId":"code-editor"}')
    finally:
        con.close()
    assert len(con.drops) == 1 and con.gone is None
    assert back.written == [b'\r\n', b'event setCurrentScene {"sceneId":"code-editor"}\r\n']
    lost = console.loss(con)
    assert lost['dropped']['times'] == 1
    assert [(i['severity'], i['kind']) for i in lost['issues']] == [('note', 'console_dropped')]
    assert "went away 1 time(s)" in lost['issues'][0]['detail']


def test_a_console_that_stayed_says_nothing_of_it(monkeypatch):
    from framebench import console
    con = read_through(monkeypatch, [WHOLE] * 5)
    lost = console.loss(con)
    assert 'dropped' not in lost and lost['issues'] == []
