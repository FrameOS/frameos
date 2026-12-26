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
