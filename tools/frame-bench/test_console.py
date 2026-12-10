"""The console's line reader (framebench/console.py `line_text`)."""
import json
import sys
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
