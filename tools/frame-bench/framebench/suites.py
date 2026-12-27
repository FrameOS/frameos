"""The bench suites. Each takes a Ctx and a frame (inventory entry), returns a
dict with its measurements and an `issues` list: things a person should look
at, each {severity, kind, where, detail}. Severity: `crash` (panic, abort,
watchdog, reboot, OOM), `fail` (something did not work), `slow` (a number
outside what this board should do), `note` (worth knowing).
"""
from __future__ import annotations

import json
import os
import re
import socket
import threading
import time
from pathlib import Path

from .console import parse_payload_json, Console
from .linux import open_console
from .parse import RENDER_DONE, RENDER_FAILED, event, of_render, stats, summarize

ANIMATION_MIN_FPS_RATIO = 0.8   # an animation below 80 % of its scene's target rate is `slow`
WARM_SLOW_MS = 10_000           # a warm render above this is `slow` anywhere (`drawing_ms` on a slow panel)
RESTART_SLOW_MS = 15_000        # taking a setting that restarts the board, the panel's own refresh apart
SWITCH_SLOW_MS = 5_000          # a switch (excluding the panel refresh) above this is `slow`
LOW_PSRAM = 1_000_000           # free PSRAM below this after a render is a `note`


# A slow panel (a refresh this long or longer: the 7.3" and 13.3" Spectras)
# spends half an hour on what an LCD does in minutes, so the bench samples it
# unless asked for everything (`--full`): what has broken before runs every
# time, the rest in turns, a third of it a run (ROTATION), so three runs cover
# it all. `ctx.rotation` says which third; the report says what was left out.
SLOW_PANEL_S = 20
ROTATION = 3
# Scenes that found bugs on a slow panel, by name: the photo scenes (the
# E1004's out-of-memory aborts, the auto-fit's 12 s, the dither), the big
# ones (a set too large to take whole), the clocks and their gradients (the
# E1003's 15 s renders).
TROUBLE_SCENES = ['Google Photos', 'Immich', 'Wikimedia Commons', 'SD card image', 'Unsplash image',
                  'Visited world map', 'Chess puzzle of the day', 'Word clock', 'Big typographic clock',
                  'Analog clock face']
# Desktop layouts pushed every time, in this order: two big sets in a row
# with windows open is what left a scene on the set before's layout (#828,
# #833) and what a board short of memory takes store-first (#818).
TROUBLE_LAYOUTS = ['layout-macos', 'layout-beos']


def sampled(ctx, frame) -> bool:
    """Whether this frame's run samples (a slow panel, not `--full`, not `--quick`)."""
    return not getattr(ctx, 'full', False) and not ctx.quick and frame.get('refresh_s', 0) >= SLOW_PANEL_S


def in_turn(ctx, key: str) -> bool:
    """Whether `key` is in this run's third (stable: the same key, the same turn)."""
    import zlib
    return zlib.crc32(key.encode()) % ROTATION == getattr(ctx, 'rotation', 0) % ROTATION


def pick_scenes(ctx, frame, scenes, keep_largest=2):
    """A slow panel's scenes: the trouble ones, the largest few, and this run's
    turn of the rest. Returns (picked, left_out_names)."""
    if not sampled(ctx, frame):
        return scenes, []
    largest = {s['id'] for s in sorted(scenes, key=lambda s: -(s.get('bytes') or 0))[:keep_largest]}
    picked, left = [], []
    for s in scenes:
        if s.get('name') in TROUBLE_SCENES or s['id'] in largest or in_turn(ctx, s['id']):
            picked.append(s)
        else:
            left.append(s.get('name') or s['id'])
    return picked, left


def issue(severity, kind, where, detail):
    return {'severity': severity, 'kind': kind, 'where': where, 'detail': detail}


class Ctx:
    def __init__(self, out_dir, backend=None, warm=3, passive=8.0, quick=False, host_ip=None):
        self.out_dir = out_dir
        self.backend = backend
        self.warm = warm
        self.passive = passive
        self.quick = quick
        self.host_ip = host_ip
        self.consoles: dict[str, Console] = {}

    def console(self, frame) -> Console:
        """The frame's console, held open for the run: its serial port, or
        for a Linux frame (`ssh:<target>`) its journal and HTTP API (linux.py)."""
        port = frame['port']
        if port not in self.consoles:
            name = frame.get('name') or port
            safe = ''.join(c if c.isalnum() else '_' for c in name)
            self.consoles[port] = open_console(port, f'{self.out_dir}/{safe}.raw.log')
            if getattr(self.consoles[port], 'linux', False):
                self.consoles[port].frame_id = frame.get('frame_id')
        return self.consoles[port]

    def close(self):
        for c in self.consoles.values():
            c.close()


# --------------------------------------------------------------- helpers
def render_timeout(frame):
    return 90 + 3 * frame.get('refresh_s', 30)


def drawing_ms(frame, r):
    """What a render is judged by: to its `done`, but on a slow panel what the
    scene and the packing took. A 13.3" Spectra draws in the buffer its last
    refresh still reads, so `done` holds up to 28 s of waiting for the glass:
    eleven of the E1004's scenes were `slow` in every run, the same eleven
    (7 to 10 s of drawing, 2026-12-14)."""
    if frame.get('refresh_s', 0) >= SLOW_PANEL_S and r.get('render_ms') is not None:
        return r['render_ms'] + (r.get('pack_ms') or 0)
    return r.get('done_ms')


def incidents_since(con, t0, where):
    out = []
    for inc in con.incidents:
        if inc.t >= t0:
            sev = {'interpreter_discard': 'note', 'oom_refused': 'note', 'layout_missing': 'fail'}.get(inc.kind, 'crash')
            out.append(issue(sev, inc.kind, where, inc.line))
    for b in con.boots:
        if b >= t0:
            ota = ota_before_boot(con, b)
            if ota:
                out.append(issue('fail', 'ota_mid_run', where,
                                 f'board installed {ota} over the air at +{b - con.t0:.1f}s: '
                                 'what follows is not the firmware the run started on'))
            else:
                out.append(issue('crash', 'reboot', where, f'board rebooted at +{b - con.t0:.1f}s'))
    return out


def ota_before_boot(con, t_boot):
    """The version an OTA installed if the boot at t_boot was its reboot
    (`ota:<plane>` "verified" / "rebooting" just before), else None. The
    bench's backend offers its release to a board on another build: on
    2026-11-19 every board took it ten minutes into a run."""
    version, verified = None, False
    for t, x in list(con.history):
        if t < t_boot - 900 or t > t_boot:
            continue
        if '{"event":"ota:' in x:
            m = re.search(r'"status":"downloading","detail":"([^"]+)"', x)
            if m:
                version = m.group(1)
            if t >= t_boot - 15 and '"status":"verified","detail":"rebooting"' in x:
                verified = True
    return (version or 'an update') if verified else None


def wait_render(con, timeout):
    """Wait for the next `render #N done` / `failed`; returns (t, line, lines)."""
    return con.wait_for(lambda x: bool(RENDER_DONE.match(x) or RENDER_FAILED.match(x)), timeout)


RENDER_EVENT = re.compile(r'^\{"event":"render:(?:done|error)".*?"count":(\d+),')
LOST_LINE_S = 2.0  # how long after a render's event its console line may come


def _render_event(x):
    """The number of the render whose end line `x` is as an event (the JSON
    `render:done` / `render:error` the firmware writes just before the
    console's `render #N done in` / `failed at`), else None."""
    m = RENDER_EVENT.match(x)
    return m.group(1) if m else None


RESTARTING = re.compile(r'"event":"settings:sync".*"detail":"restarting"')
ASKED = re.compile(r'"event":"render:scene".*"reason":"asked","count":(\d+)')
ASKED_GRACE_S = 3.0  # after the first render to end, how long the one asked for may take to start


def wait_requested_render(con, frame, timeout):
    """After `render`: the render it asked for, to its `done` / `failed`;
    returns (t, line, lines) as wait_render does.

    The next render to end is often not it: one already running, or a
    scene's own tick that starts while the console has not read the command
    yet (one to two seconds on the Advance 7.0"). The Analog clock face's
    one-second tick read as its warm render (72 ms at 4ca8102, the asked one
    1.6 to 2.9 s), and the SenseCAP's Slideshow with motion an animation frame
    (9 ms; asked, 391). Nor is the first render to start after the console's
    `render triggered`: the render task can take the ask before the console
    prints that, and many scenes render once more after it (Calculator on the
    Advance 7.0": 623 ms asked, then 61). An ESP32 that says which pass took
    the ask (`"reason":"asked"` on its `render:scene` start, fos_client.c) is
    paired with that one. Firmware that never says it, a Pi, a network board
    and the Pico: the next render to end, as before. A board that says it
    gets ASKED_GRACE_S past the first render to end for the asked one to
    start; an animation's quiet frame can take the ask without a word."""
    if frame.get('linux') or frame.get('network') or frame.get('kind') == 'pico':
        return wait_render(con, timeout)
    deadline = time.time() + timeout
    state = {'wanted': None, 'first': None, 'hit': None}
    lines = []

    def watch(x):
        m = ASKED.search(x)
        if m and state['wanted'] is None:
            state['wanted'], state['hit'] = m.group(1), 'asked'
            con.says_asked = True
            return True
        if state['first'] is None and (RENDER_DONE.match(x) or RENDER_FAILED.match(x)):
            state['hit'] = 'done'
            return True
        return False

    def take(wait):
        state['hit'] = None
        _, _, got = con.wait_for(watch, max(0.1, wait))
        lines.extend(got)
        if state['hit'] == 'done':
            state['first'] = len(lines) - 1
    take(deadline - time.time())
    if state['wanted'] is None and state['first'] is not None:
        if getattr(con, 'says_asked', None) is not False:
            take(ASKED_GRACE_S)
        if state['wanted'] is None:
            if not getattr(con, 'says_asked', False):
                misses = getattr(con, 'asked_misses', 0) + 1
                con.asked_misses = misses
                if misses >= 2:
                    con.says_asked = False
            t, x = lines[state['first']]
            return t, x, lines[:state['first'] + 1]
    if state['wanted'] is None:
        return None, None, lines
    wanted = state['wanted']

    def ends(x):
        m = RENDER_DONE.match(x) or RENDER_FAILED.match(x)
        return bool(m and m.group(1) == wanted)

    def said(x):
        return _render_event(x) == wanted
    for i, (t, x) in enumerate(lines):
        if ends(x):
            return t, x, lines[:i + 1]
    event = next(((t, x) for t, x in lines if said(x)), None)
    if event is None:
        t, x, got = con.wait_for(lambda x: ends(x) or said(x), max(1.0, deadline - time.time()))
        lines.extend(got)
        if not t or ends(x):
            return t, x, lines
        event = (t, x)
    # The render's event came: the console's own line is written right after
    # it (fos_client.c). Without it the line was lost on the way (a CH340
    # under load: the SenseCAP's `render #1915 done in` after its
    # `render:done`, 2026-12-26, read as "a `render` produced no render"
    # 39 s later), and the event is the render's end.
    t, x, got = con.wait_for(ends, LOST_LINE_S)
    lines.extend(got)
    if t:
        return t, x, lines
    return event[0], event[1], lines


def requested_render(con, frame, timeout):
    """`wait_requested_render`, summarized: (t, line, window), the window's
    renders the one asked for alone. A scene that draws again at once had
    that render's line read for it (a window on a desktop: 73 ms for 2490).
    A firmware that does not say which was asked for may print the render's
    `render:done` event after its `done` line: three seconds for it. A render
    whose `done` line was lost on the way is its event's (`lost_line`): the
    same number of milliseconds, said twice by the firmware."""
    t, line, got = wait_requested_render(con, frame, timeout)
    m = RENDER_DONE.match(line or '') or RENDER_FAILED.match(line or '')
    lost = _render_event(line or '') if not m else None
    n = int(m.group(1)) if m else int(lost) if lost else None
    w = summarize(got)
    if not getattr(con, 'says_asked', False) or not any(e['n'] == n for e in w['events_done']):
        _, _, tail = con.wait_for(lambda x: x.startswith('{"event":"render:done"'), 3)
        w = summarize(got + tail)
    if lost:
        ev = next((e for e in w['events_done'] if e['n'] == n and e.get('ms') is not None), None)
        if ev and not any(d['n'] == n for d in w['done']):
            w['done'].append({'t': ev['t'], 'n': n, 'ms': ev['ms'], 'lost_line': True})
    return t, line, of_render(w, n) if n is not None else w


def wait_scene_render(con, timeout, shows):
    """Wait for a render whose `started: scene ...` line `shows(line)` says is
    the one wanted, to its `done` / `failed`; returns (t, line, lines)."""
    started = {'n': None}

    def finished(x):
        if x.startswith('render #') and ' started: scene ' in x:
            named = x.split(' started: scene ', 1)[1].strip()
            # Firmware up to 2026.11.12 could start a render with the name
            # empty (`started: scene ""`): either scene, as before.
            if started['n'] is None and (named == '""' or shows(named)):
                started['n'] = x.split()[1]
            return False
        if started['n'] is None:
            return False
        return bool((RENDER_DONE.match(x) or RENDER_FAILED.match(x)) and x.split()[1] == started['n'])
    return con.wait_for(finished, timeout)


def switch_scene(con, frame, sid, name=None):
    """`scene <id>` and wait for a render of THAT scene that started after the
    command. Returns (ok, t_cmd, t_done, last line, summary of the window)."""
    con.drain()
    t_cmd = time.time()
    con.send(f'scene {sid}')
    started = {'n': None}

    def switched(x):
        if x.startswith('scene select failed'):
            return True
        if x.startswith('render #') and ' started: scene ' in x and (sid in x or (name and f'"{name}"' in x)):
            started['n'] = x.split()[1]
            return False
        # The scene's own `render:done` ends it too: when its start line
        # went out without the scene (`started: scene ""`, firmware up to
        # 2026.11.12 reading the shared scene info buffer: the E1004's
        # Unsplash image), or when the console lost the `done in` line
        # (bytes dropped on the E1004's CH340, 2026-11-19: Low Poly
        # Animals rendered in 39.7 s and read as "no render").
        if x.startswith('{"event":"render:done"') and f'"sceneId":"{sid}"' in x and '"status":"ok"' in x:
            return True
        return started['n'] is not None and (x.startswith(f"render {started['n']} done") or x.startswith(f"render {started['n']} failed"))

    t_done, line, got = con.wait_for(switched, render_timeout(frame))
    _, _, tail = con.wait_for(lambda x: x.startswith('{"event":"render:done"'), 3)
    w = summarize(got + tail)
    ok = bool(t_done) and not (line or '').startswith(('scene select failed', 'render #')) or bool(line and ' done in ' in line)
    return ok, t_cmd, t_done, line, w


def status(con):
    return con.usb_api_json('status', 20) or {}


def scene_list(con):
    # One try with a long wait first: a retry sends the command again and the
    # payload starts over. An LCD that animates logs every frame on its
    # 115200-baud console, and the SenseCAP Indicator's 12 KB list took 54 s
    # behind DVD logo bounce (2026-11-19): three 30 s tries each cut it off, and
    # the scenes suite benched nothing and reported no issues.
    ok, body = con.usb_api('scene-list', 120)
    lst = parse_payload_json(body) if body else None
    if not isinstance(lst, dict):
        lst = con.usb_api_json('scene-list', 30) or {}
    return lst.get('scenes') or []


def recover_after_boot(con, frame):
    """A board that rebooted: wait for its first render before going on."""
    wait_render(con, render_timeout(frame) + 60)
    con.idle(2)


def unlogged_since(con, t) -> bool:
    """Whether a Linux frame's runtime left a switch since `t` unlogged (its
    render-log pause, linux.py `bench:unlogged`): it happened, untimed."""
    return any('"bench:unlogged"' in x for x in con.history_since(t))


def lateness_s(points, t) -> float:
    """How far behind the board a console ran since `t`, in seconds. `points`:
    (when a line was read here, the uptime it carries) in order. A line is on
    time at best, so the least difference of a boot is the two clocks'; what a
    later line has over it is how late it came."""
    boot, late = [], 0.0
    for host, uptime in points:
        if boot and uptime < boot[-1][1]:  # started again
            boot = []
        boot.append((host, uptime))
        if host >= t:
            late = max(late, host - uptime - min(h - u for h, u in boot))
    return late


def console_late_s(con, t) -> float:
    """Whether a wait was the console's, not the board's: the AMOLED's lines
    came 13 s late in the middle of a run over nine boards on one host, and a
    switch the board drew in 0.5 s read as 13 (2026-12-17). Asked before a
    slow switch is reported: waits for the next line that says the board's
    uptime (its metrics after a render)."""
    uptime = re.compile(r'"uptimeSeconds":(\d+)')
    if not any(uptime.search(x) for x in con.history_since(t)):
        con.wait_for(lambda x: uptime.search(x) is not None, 20)
    points = [(when, int(m.group(1))) for when, x in list(con.history) for m in [uptime.search(x)] if m]
    return lateness_s(points, t)


def slow_wait(con, t, entry, slow, late_issue):
    """The issue for a switch that waited: `slow`, unless the console was what
    ran late by about that much (`late_issue`, a note, and no time kept)."""
    waited_s = (entry['wall_ms'] - entry['done_ms']) / 1000
    late = console_late_s(con, t)
    if late < 2 or waited_s - late > SWITCH_SLOW_MS / 1000:
        return slow
    entry.update({'wall_ms': None, 'done_ms': None, 'console_late_s': round(late, 1)})
    late_issue['detail'] = f"the console ran {late:.0f} s behind the board: this switch is not timed"
    return late_issue


def tap(con, frame, x_frac=0.5, y_frac=0.5):
    x, y = int(32767 * x_frac), int(32767 * y_frac)
    con.send('event pointerDown {"x":%d,"y":%d,"pointerId":1,"pointerType":"touch","button":0,"buttons":1}' % (x, y))
    time.sleep(0.08)
    con.send('event pointerUp {"x":%d,"y":%d,"pointerId":1,"pointerType":"touch","button":0,"buttons":0}' % (x, y))


def settle_input(con, frame):
    """What an input set off, to its end: the renders it started finished, or
    the next scene's switch measures them (a 28 s Slideshow render on the
    E1003). Returns the lines."""
    got = con.idle(4 if frame['lcd'] else 3 + frame.get('refresh_s', 4))
    w = summarize(got)
    open_renders = {r['n'] for r in w['started']} - {d['n'] for d in w['done']} - {f['n'] for f in w['failed']}
    if open_renders:
        _, _, more = wait_render(con, render_timeout(frame))
        got += more
    return got


def scene_state(con):
    """The current scene's public state (`usb_api scene-state`), or None where
    the console cannot read it."""
    value = con.usb_api_json('scene-state', 10)
    if not isinstance(value, dict) or value == {'busy': True}:
        return None
    return value


def put_state_back(con, frame, scene_id, kept):
    """What a tap changed in a scene's public state, set back as it was.

    A tap is a press like any other, and what it changes a scene keeps on
    disk: Pixel toys moves on to its next effect, Tap counter counts. So the
    next run benched another effect: the SenseCAP's Pixel toys drew 29.8 fps
    on 2026.12.3 and 19.0 on 2026.12.6, the firmware no slower, its effect the
    one the taps of the runs between had left (2026-12-18). A tap that left
    the scene changed no state of it here. Returns the keys set back."""
    if kept is None:
        return []
    now = scene_state(con)
    if now is None:
        return []
    keys = [k for k in kept if now.get(k) != kept[k]]
    if not keys or (status(con).get('scenes') or {}).get('currentSceneId') != scene_id:
        return []
    con.drain()
    con.send('event setSceneState ' + json.dumps({'state': {k: kept[k] for k in keys}}, separators=(',', ':')))
    settle_input(con, frame)
    return keys


# --------------------------------------------------------------- suites
def suite_status(ctx, frame):
    con = ctx.console(frame)
    st = status(con)
    if frame['kind'] == 'pico':
        return {'status': st, 'issues': []}
    scenes = scene_list(con)
    human = con.command('status', 3)
    issues = []
    mem = st.get('memory') or {}
    if frame['kind'] != 'pico' and mem.get('psramFree') is not None and mem['psramFree'] < LOW_PSRAM:
        issues.append(issue('note', 'low_memory', 'idle', f"psramFree {mem['psramFree']}"))
    for line in human:
        if 'server=skipped' in line:
            issues.append(issue('note', 'https_skipped', 'boot', line.strip()))
    return {'status': st, 'scenes': scenes, 'status_text': human, 'issues': issues}


def slow_animation(where, fps, period, anim, split='', wears=None):
    """An animation under its scene's pace. In a desktop every scene visited
    stays open as a window and the period is that of whichever is due next, so
    it is no target of the scene in front: Cloud-5, its scenes in macOS, read
    as 26.6 fps against 100 (2026-12-27)."""
    took = f"avg {anim.get('avgMs')} ms, max {anim.get('maxMs')} ms"
    if wears in DESKTOP_LAYOUTS:
        return issue('note', 'windows_pace', where, f'{fps} fps with the windows of {wears} beside it ({took}){split}')
    return issue('slow', 'animation_fps', where, f'{fps} fps against a {1000.0 / period:.0f} fps target ({took}){split}')


def suite_scenes(ctx, frame, scene_filter=None):
    """Every scene: switch (cold), what it does alone (animation), warm renders, a tap."""
    if frame['kind'] != 'local':
        return {'skipped': 'rendered by its plane: see the thin suite', 'issues': []}
    con = ctx.console(frame)
    st = status(con)
    before = ((st.get('scenes') or {}).get('currentSceneId'))
    debug_was = next((l.split()[-1] for l in con.command('status', 2.5) if l.startswith('debug:')), None)
    if debug_was == '0':
        con.command('set debug 1', 1.5)
    intervals = {s.get('id'): s.get('refreshInterval') for s in ((st.get('scenes') or {}).get('scenes') or [])}
    listed = scene_list(con)
    scenes = [s for s in listed if not s.get('isLayout')]
    scene_filter = scene_filter or getattr(ctx, 'scene_filter', None)
    if scene_filter:
        scenes = [s for s in scenes if s['id'] in scene_filter or s.get('name') in scene_filter]
    if ctx.quick:
        scenes = scenes[:4]
    scenes, left_out = pick_scenes(ctx, frame, scenes)
    results, issues = [], []
    worn = sorted({s['wears'] for s in scenes if s.get('wears') in DESKTOP_LAYOUTS})
    if worn:
        issues.append(issue('note', 'scenes_in_desktop', 'scenes',
                            f"the frame's scenes wear {', '.join(worn)}: each scene visited stays open as a window, so "
                            'render times grow down the list and compare only with a run that wore the same'))
    if not listed:
        # Never a quiet pass: nothing was benched.
        issues.append(issue('fail', 'no_scenes', 'scenes',
                            'the board listed no scenes, so none was benched (an empty set, or a console '
                            'too busy to answer: an LCD animating when the suite began)'))
    for sc in scenes:
        where = f"scene {sc.get('name')}"
        t_start = time.time()
        entry = {'id': sc['id'], 'name': sc.get('name'), 'bytes': sc.get('bytes'), 'refreshInterval': intervals.get(sc['id'])}
        # 1. switch. Wait for a render that STARTED after the command for this scene.
        ok, t_cmd, t_done, line, w = switch_scene(con, frame, sc['id'], sc.get('name'))
        entry['switch'] = {
            'ok': ok,
            'wall_ms': round((t_done - t_cmd) * 1000) if t_done else None,
            'render': w['renders'][-1] if w['renders'] else None,
            'done_ms': w['done'][-1]['ms'] if w['done'] else None,
            'panel': [p['line'] for p in w['panel']][-3:],
            'errors': w['errors'][:5],
        }
        if unlogged_since(con, t_cmd):
            # A Linux frame's runtime did not log this switch's render (its
            # render-log pause, linux.py): it happened, untimed.
            entry['switch'].update({'unlogged': True, 'wall_ms': None, 'done_ms': None})
            issues.append(issue('note', 'switch_unlogged', where, "the runtime's render log was paused (after an animation "
                                'or a scene ticking fast): this switch is not timed'))
        if not ok:
            issues.append(issue('fail', 'switch', where, line or 'no render within timeout'))
        elif entry['switch']['wall_ms'] and entry['switch']['done_ms'] is not None:
            waited = entry['switch']['wall_ms'] - entry['switch']['done_ms']
            if waited > SWITCH_SLOW_MS:
                issues.append(slow_wait(
                    con, t_cmd, entry['switch'],
                    issue('slow', 'switch_wait', where,
                          f"switch took {entry['switch']['wall_ms']} ms of which only {entry['switch']['done_ms']} ms was the render"),
                    issue('note', 'console_late', where, '')))
        for f in w['failed']:
            issues.append(issue('fail', 'render_failed', where, f"{f['stage']}: {f['reason']}"))
        # 2. alone for a while: an animation or a fast rhythm shows here.
        if ok and frame['lcd'] and ctx.passive:
            con.drain()
            t_watch = time.time()
            got = con.idle(ctx.passive)
            w = summarize(got)
            # The firmware sums up an animation every 10 s (render:animation),
            # so a window shorter than that can miss it and report a 30 fps
            # scene as still (the SenseCAP's DVD logo, 2026-11-21). A scene
            # that logged no renders and no summary may be animating: watch
            # until its summary comes, 11 s at most. One that ticks in full
            # (a clock's second) is not animating and does not wait.
            if not [a for a in w['animation'] if a.get('status') == 'running'] and len(w['done']) < 2:
                _, _, more = con.wait_for(lambda x: '"render:animation"' in x and '"running"' in x, 11.0)
                got += more
                w = summarize(got)
            # The first summary after a switch holds the scene's first frame (its
            # JS compiled, its pictures decoded): judge the steady state after it.
            running = [a for a in w['animation'] if a.get('status') == 'running']
            anim = running[1:] if len(running) > 1 else running
            # Where a quiet frame went (the logged frame's line carries their
            # average, firmware after 2026.11.11): the last one in the window.
            quiet = next((r['probe']['quiet'] for r in reversed(w['renders']) if r['probe'].get('quiet')), None)
            entry['passive'] = {
                'seconds': round(time.time() - t_watch, 1),
                'renders': len(w['done']),
                'quiet': quiet,
                'animation': [{k: a.get(k) for k in ('frames', 'fps', 'avgMs', 'maxMs', 'periodMs', 'seconds', 'jsKB', 'freePsramKB')} for a in anim],
                'burst': [{k: b.get(k) for k in ('frames', 'avgMs', 'maxMs')} for b in w['burst']],
            }
            for a in anim:
                period = a.get('periodMs') or 0
                fps = a.get('fps') or 0
                if period and fps and fps < ANIMATION_MIN_FPS_RATIO * 1000.0 / period:
                    split = ''
                    if quiet:
                        top = sorted(((k, v) for k, v in quiet.items() if k != 'frames'), key=lambda kv: -kv[1])[:6]
                        split = '; a quiet frame: ' + ', '.join(f'{k} {v:g}' for k, v in top) + ' ms'
                    issues.append(slow_animation(where, fps, period, a, split, sc.get('wears')))
                    break
            for a in anim:
                if (a.get('maxMs') or 0) > 1000 and (a.get('avgMs') or 0) < 500:
                    issues.append(issue('slow', 'animation_stall', where, f"a {a.get('maxMs')} ms frame among {a.get('avgMs')} ms ones"))
                    break
        # 3. warm renders.
        warm = []
        if ok:
            # A slow panel: one warm render for a scene in its turn, two for
            # a trouble one (each is a dither and maybe a 35 s refresh).
            warm_n = ctx.warm if not ctx.quick else 1
            if sampled(ctx, frame):
                warm_n = min(warm_n, 2 if sc.get('name') in TROUBLE_SCENES else 1)
            if frame.get('linux') and any('"render:pause"' in x for x in con.history_since(t_start)):
                # The runtime's render log paused after the switch (a scene
                # rendering fast: Files reopened on a video, Cloud-W): a
                # `render` now draws and says nothing for ten seconds, which
                # read as a render_timeout fail (2026-11-27, twice).
                issues.append(issue('note', 'warm_unlogged', where, "the runtime's render log paused (the scene renders "
                                    'fast): its warm renders are not timed'))
                warm_n = 0
            for _ in range(warm_n):
                con.drain()
                t_cmd = time.time()
                con.send('render')
                t_done, line, w = requested_render(con, frame, render_timeout(frame))
                r = w['renders'][-1] if w['renders'] else {}
                ev = w['events_done'][-1] if w['events_done'] else {}
                warm.append({'wall_ms': round((t_done - t_cmd) * 1000) if t_done else None,
                             'done_ms': w['done'][-1]['ms'] if w['done'] else None,
                             'render_ms': r.get('ms'), 'in_place': r.get('in_place'), 'pack_ms': r.get('pack_ms'),
                             'probe': r.get('probe') or {}, 'freePsram': ev.get('freePsram'), 'freeHeap': ev.get('freeHeap'),
                             'refresh': [d.get('refresh') for d in w['device']][-1:] or None,
                             'panel': [p['line'] for p in w['panel']][-2:]})
                if not t_done:
                    issues.append(issue('fail', 'render_timeout', where, 'a `render` produced no render within the timeout'))
                    break
        entry['warm'] = warm
        # Whether the firmware says which render answers the bench's `render`
        # (wait_requested_render): without it a tick may have been timed instead.
        entry['asked'] = getattr(con, 'says_asked', None) is True
        entry['warm_stats'] = stats([x['done_ms'] for x in warm])
        drawing = stats([drawing_ms(frame, x) for x in warm])
        if drawing and drawing['median'] > WARM_SLOW_MS:
            issues.append(issue('slow', 'render_slow', where, f"warm render median {drawing['median']} ms"))
        # The fastest path: an LCD draws in its back buffer (`in place`). On a
        # Linux frame `in place` is the framebuffer's depth (linux.py: a
        # 16 bpp one has the RGB565 panel canvas, panel_canvas.nim), not a
        # path the render took, so a 32 bpp KMS panel (the Pi 5's HyperPixel)
        # would be flagged on every render: nothing to judge there.
        if frame['lcd'] and not frame.get('linux') and any(x.get('in_place') is False for x in warm):
            issues.append(issue('slow', 'not_in_place', where, 'an LCD render packed a separate image instead of drawing in the panel buffer'))
        psram = [x['freePsram'] for x in warm if x.get('freePsram')]
        if psram and min(psram) < LOW_PSRAM:
            issues.append(issue('note', 'low_memory', where, f'free PSRAM {min(psram)} after a render'))
        # 4. a tap.
        if ok and frame['touch']:
            kept = scene_state(con)
            con.drain()
            t_cmd = time.time()
            tap(con, frame)
            w = summarize(settle_input(con, frame))
            first = min([d['t'] for d in w['done']] + [b['t'] for b in w['burst']], default=None)
            entry['tap'] = {'first_ms': round((first - t_cmd) * 1000) if first else None,
                            'renders': [d['ms'] for d in w['done']],
                            'burst': [{k: b.get(k) for k in ('frames', 'avgMs', 'maxMs')} for b in w['burst']]}
            restored = put_state_back(con, frame, sc['id'], kept)
            if restored:
                entry['tap']['state_put_back'] = restored
        new = incidents_since(con, t_start, where)
        issues += new
        entry['incidents'] = len(new)
        if any(i['kind'] in ('reboot', 'ota_mid_run') for i in new):
            recover_after_boot(con, frame)
        results.append(entry)
    if before:
        con.send(f'scene {before}')
        wait_render(con, render_timeout(frame))
    if debug_was == '0':
        con.command('set debug 0', 1.5)
    if left_out:
        issues.append(issue('note', 'sampled', 'scenes', f"slow panel: {len(left_out)} scene(s) left for another run's turn: {', '.join(left_out)}"))
    return {'scenes': results, 'issues': issues, 'left_out': left_out}


def own_scene_first(con, frame):
    """A frame that shows a built-in scene when a suite begins: the scene list
    as its home (a touch board on which nothing was picked, or whose
    remembered scene went with a bench's own clean-up) or the settings. From
    there `sceneSwitcher` has nothing to close to and `sceneSettings` no scene
    to show the settings of, so both read as built-in scenes that do not open
    (the Advance 2.8", the rotary and the Sticky after a run that was stopped,
    2026-12-26). One of the frame's own scenes is shown first: its default,
    else its first, and the frame stays on it, as it stays on a scene after
    every other suite. Returns (the built-in scene it showed, the scene shown
    in its place), or None when the frame showed a scene of its own."""
    scenes = status(con).get('scenes') or {}
    shown = scenes.get('currentSceneId') or ''
    if not shown.startswith('system/'):
        return None
    own = [s.get('id') for s in scene_list(con) if not s.get('isLayout') and s.get('id')]
    if not own:
        return None
    sid = scenes.get('default') if scenes.get('default') in own else own[0]
    con.drain()
    con.send(f'scene {sid}')
    wait_scene_render(con, render_timeout(frame), lambda x: 'system/' not in x)
    return shown, sid


def suite_builtin(ctx, frame):
    """The two scenes built into every runtime: the switcher and the settings."""
    if frame['kind'] == 'pico':
        return {'skipped': 'the Pico has no runtime of its own', 'issues': []}
    con = ctx.console(frame)
    out, issues = {}, []
    t0 = time.time()
    home = own_scene_first(con, frame)
    if home:
        issues.append(issue('note', 'builtin_from_home', home[0],
                            f'the frame showed {home[0]} when the suite began, where the two commands open nothing: '
                            f'its scene {home[1]} was shown first, and the frame is left on it'))
    builtin = {'sceneSwitcher': ('system/sceneSwitcher', 'Scene switcher'),
               'sceneSettings': ('system/sceneSettings', 'Scene settings')}
    # The open is a score's input (resp.switcher.open_ms): timed on a frame
    # that is done with the suite before. The Sticky's opened while its store
    # still applied the layouts suite's deletes (241 -> 552 ms), Cloud-W's
    # on a runtime that suite's restore had just restarted (188 -> 552 ms),
    # and each board's Responsiveness fell a fifth to two fifths (2026-12-18).
    settle_quiet(con)
    for name in ('sceneSwitcher', 'sceneSettings'):
        res = {}
        for step in ('open', 'close'):
            con.drain()
            t = time.time()
            con.send(f'event {name}')
            # The render of the scene this step shows: the built-in one when
            # it opens, any other when it closes. The first render to finish
            # could still be the scene before's (an animation's frame): on
            # 2026.11.13 the switcher's own 2.3 s render was counted as its
            # close and its open read 186 ms.
            sid, title = builtin[name]
            shows = (lambda x, sid=sid, title=title: sid in x or f'"{title}"' in x) if step == 'open' else \
                    (lambda x, sid=sid, title=title: sid not in x and f'"{title}"' not in x)
            t_done, line, got = wait_scene_render(con, render_timeout(frame), shows)
            w = summarize(got)
            res[step] = {'wall_ms': round((t_done - t) * 1000) if t_done else None,
                         'done_ms': w['done'][-1]['ms'] if w['done'] else None,
                         'render': w['renders'][-1] if w['renders'] else None}
            if t_done and unlogged_since(con, t):
                res[step].update({'wall_ms': None, 'done_ms': None, 'unlogged': True})
            if not t_done:
                issues.append(issue('fail', 'builtin', f'{name} {step}', 'no render'))
            con.idle(1.5)
        out[name] = res
    issues += incidents_since(con, t0, 'built-in scenes')
    return {'builtin': out, 'issues': issues}


def suite_input(ctx, frame):
    """A drag across the panel, next/previous scene and the edge swipes on a
    touch board; on every ESP32 its keys, timed (`key_presses`)."""
    con = ctx.console(frame)
    issues, out = [], {}
    keyed = not frame.get('linux') and frame['kind'] != 'pico' and bool(board_keys(frame))
    if not frame['touch'] and not keyed:
        return {'skipped': 'no touch and no keys', 'issues': []}
    t0 = time.time()
    # Next and previous need a scene to go to: a frame holding one scene (the
    # Sticky as a cloud frame with one quiz, 2026-12-03) rightly draws nothing
    # for them, which is no failure of the frame.
    walkable = len([s for s in scene_list(con) if not s.get('isLayout')]) >= 2
    if not walkable:
        out['walk'] = {'skipped': 'one scene: next and previous have nowhere to go'}
    if keyed:
        out.update(key_presses(con, frame, issues, walkable))
    if not frame['touch']:
        issues += incidents_since(con, t0, 'input')
        return {'input': out, 'issues': issues}
    con.drain()
    t = time.time()
    con.send('event pointerDown {"x":4000,"y":16000,"pointerId":1,"pointerType":"touch","button":0,"buttons":1}')
    for i in range(1, 11):
        time.sleep(0.05)
        con.send('event pointerMove {"x":%d,"y":16000,"pointerId":1,"pointerType":"touch","buttons":1}' % (4000 + i * 2400))
    con.send('event pointerUp {"x":28000,"y":16000,"pointerId":1,"pointerType":"touch","button":0,"buttons":0}')
    w = summarize(con.idle(5 + frame.get('refresh_s', 0)))
    out['drag'] = {'renders': [d['ms'] for d in w['done']], 'burst': [b.get('frames') for b in w['burst']],
                   'errors': w['errors'][:5]}
    # The contract's directions are `next` and `prev` (events_gen
    # SceneDirections): `previous` was refused on every board, and a scene
    # that ticks (the E1003's clock) hid it by rendering anyway. Recorded
    # under `previous` as before.
    for direction, sent in (('next', 'next'), ('previous', 'prev')) if walkable else ():
        con.drain()
        t = time.time()
        con.send('event setCurrentScene {"direction":"%s"}' % sent)
        t_done, line, got = wait_render(con, render_timeout(frame))
        out[direction] = {'wall_ms': round((t_done - t) * 1000) if t_done else None}
        if not t_done:
            issues.append(issue('fail', 'scene_direction', direction, 'no render'))
    # An edge swipe through the board's own touch task (`touch drag`, in panel
    # pixels from the middle of an edge, which is on a round glass's rim too):
    # up from the bottom to the scene list, down from the top to the scene's
    # settings, each timed to the built-in scene's finished picture. The way
    # a touch frame is used most; `builtin` times the same scenes opened by a
    # command, without the touch task, the gesture or the event map.
    if not frame.get('linux') and not frame.get('network'):  # `touch drag` is the board's console
        out.update(edge_swipes(con, frame, issues))
    issues += incidents_since(con, t0, 'input')
    return {'input': out, 'issues': issues}


def panel_size(display):
    """A panel's (width, height) from boards.json, None when not listed."""
    try:
        with open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'boards.json')) as fh:
            panel = (json.load(fh).get('panels') or {}).get(display) or {}
    except (OSError, ValueError):
        return None
    return (panel['width'], panel['height']) if panel.get('width') and panel.get('height') else None


def _render_ended(x, n):
    """Whether line `x` ends render `n` (`#579`): the console's `render #579
    done in` / `failed at`, or the JSON `render:done` / `render:error` the
    firmware writes beside it with that `count`. Either can lose bytes on a
    board's console (a CH340 under a burst of lines: the SenseCAP's
    `render #579 done in 2111 t":"metrics"...`, 2026-12-02), and one alone was
    a swipe reported never drawn."""
    if RENDER_DONE.match(x) or RENDER_FAILED.match(x):
        return x.split()[1] == n
    if x.startswith(('{"event":"render:done"', '{"event":"render:error"')):
        return f'"count":{n.lstrip("#")},' in x
    return False


def edge_swipes(con, frame, issues):
    out = {}
    size = panel_size(frame.get('display'))
    rotate = _console_rotate(con)
    if not size or rotate not in (0, 90, 180, 270):
        return {'swipes': {'skipped': f"panel {size}, rotate {rotate}"}}
    w, h = size
    reach = int(min(w, h) * 0.35)
    # The picture's bottom and top edges on the panel as it is hung (a touch
    # goes through the same turn, panelToScenePoint): (start, end) in panel
    # pixels, from the middle of the edge inwards.
    left, right = ((2, h // 2), (2 + reach, h // 2)), ((w - 3, h // 2), (w - 3 - reach, h // 2))
    top, bottom = ((w // 2, 2), (w // 2, 2 + reach)), ((w // 2, h - 3), (w // 2, h - 3 - reach))
    from_bottom, from_top = {0: (bottom, top), 90: (left, right), 180: (top, bottom), 270: (right, left)}[rotate]
    out['swipe_rotate'] = rotate
    for name, ((x0, y0), (x1, y1)), sid, title, close in (
            ('swipe_switcher', from_bottom, 'system/sceneSwitcher', 'Scene switcher', 'sceneSwitcher'),
            ('swipe_settings', from_top, 'system/sceneSettings', 'Scene settings', 'sceneSettings')):
        drag = (x0, y0, x1, y1)
        # Quiet first: a frame that starts within a second of the last one's
        # end is a burst's, counted in a `render:burst` line and not logged
        # (fos_animation.h), so a swipe right after the scene's own render
        # had its picture drawn at once and no line to time it by (the
        # rotary, the 2.8", the watch and the Sticky, 2026-11-27).
        settle_renders(con)
        con.drain()
        t = time.time()
        con.send('touch drag %d %d %d %d 250' % drag)
        state = {'n': None, 'open': False}

        def shown(x, sid=sid, title=title):
            if x.startswith('{"event":"event:open"') and sid in x:
                state['open'] = True
            if x.startswith('render #') and ' started: scene ' in x:
                named = x.split(' started: scene ', 1)[1].strip()
                # The newest render of the scene: one that ended would have
                # ended the wait, so a later one means it drew nothing (a
                # render dropped for a press, here the swipe's own release
                # behind its first render: docs/jsx-ui.md "A render dropped
                # for a tap"), and its picture is this one's (five boards
                # "opened, never drawn", 2026-12-20).
                if sid in named or f'"{title}"' in named:
                    state['n'] = x.split()[1]
                return False
            if state['n'] is not None:
                return _render_ended(x, state['n'])
            # Still a burst's frame (another render came in its second):
            # opened and drawn, with no time of its own.
            return state['open'] and state['n'] is None and '"event":"render:burst"' in x
        t_done, line, _ = con.wait_for(shown, render_timeout(frame))
        if t_done and line and '"event":"render:burst"' in line:
            out[name] = {'wall_ms': None, 'burst': True}
            issues.append(issue('note', 'edge_swipe_untimed', name,
                                'opened, its picture drawn in a burst with no line of its own'))
        else:
            out[name] = {'wall_ms': round((t_done - t) * 1000) if t_done else None}
            if not t_done:
                issues.append(issue('fail', 'edge_swipe', name,
                                    'opened, never drawn' if state['open'] else 'the swipe opened nothing'))
        if state['open']:
            # The same command again goes back to the scene it covered.
            con.drain()
            con.send(f'event {close}')
            wait_render(con, render_timeout(frame))
    settle_renders(con)
    return out


def board_keys(frame):
    """The board's keys and its event map as its preset has them, from the
    UX bench's panel list (tools/ux-bench/panels.json, made from the
    backend's presets): {} for a board it does not list."""
    path = os.path.join(os.path.dirname(__file__), '..', '..', 'ux-bench', 'panels.json')
    try:
        with open(path) as f:
            panels = json.load(f)
    except (OSError, ValueError):
        return {}
    for p in panels.values():
        if p.get('preset') and p.get('preset') == frame.get('module') and p.get('keys'):
            return {'keys': p['keys'], 'eventMap': p.get('eventMap') or []}
    return {}


def _key_role(role, rotate):
    """A key's role as the scene hears it: a direction key's is next or prev
    through the frame's rotation (docs/buttons.md; tools/ux-bench/report.py)."""
    if role not in ('left', 'right', 'up', 'down'):
        return role
    x, y = {'left': (-1, 0), 'right': (1, 0), 'up': (0, -1), 'down': (0, 1)}[role]
    r = (rotate or 0) % 360
    if r == 90:
        x, y = y, -x
    elif r == 180:
        x, y = -x, -y
    elif r == 270:
        x, y = -y, x
    return 'next' if (x > 0 or y > 0) else 'prev'


def _key_rule(event_map, key, role, action):
    for rule in event_map:
        if rule.get('event') != 'button':
            continue
        m = rule.get('match') or {}
        if m.get('action', action) != action:
            continue
        if ('label' in m and m['label'] != key['label']) or ('role' in m and m['role'] != role):
            continue
        return rule
    return None


# The firmware's FOS_INPUT_BUTTON_LONG_PRESS_MS (fos_input_gen.h): a key down
# this long is a hold.
LONG_PRESS_MS = 1000
PRESS_TRIES = 3


def key_presses(con, frame, issues, walkable=True):
    """The keys, as the button task hands them over (`event gpio` edges):
    the key whose press is the scene list (a Home key), timed to the list's
    finished picture, and the next-scene key held, timed from its press to
    the next scene's finished picture (the hold acts at its threshold, while
    the key is down). What a person at a keys-only frame waits for most;
    `edge_swipes` is the same for a finger."""
    out = {}
    known = board_keys(frame)
    rotate = _console_rotate(con) or 0
    keys = known.get('keys') or []
    emap = known.get('eventMap') or []
    # Where a press that came out as a hold goes back to (`timed`).
    before = (status(con).get('scenes') or {}).get('currentSceneId') if keys else None

    def edges(key, hold_ms, together=False):
        """The down now and a function that lets go `hold_ms` after the
        board read the down (its `event:gpio` line). A console `gpio` edge
        carries no time of its own: the board times a hold from when its
        render task reads the down, which can be most of a second after it
        was sent (the E1003 uploading its last picture: a 1.5 s hold read as
        643 ms, a press and no long press, 2026-12-18). A key held by a
        person is timed from its edge, so the bench holds from the board's.
        Without the line (an older firmware) it lets go `hold_ms` plus a
        second after sending. `together`: the up right behind the down, for
        the render task to read both in one pass (`timed`'s second try)."""
        # Compact JSON: the console splits a command on spaces.
        down = json.dumps({'label': key['label'], 'pin': key.get('pin', -1), 'action': 'down', 'level': 0}, separators=(',', ':'))
        up = json.dumps({'label': key['label'], 'pin': key.get('pin', -1), 'action': 'up', 'level': 1}, separators=(',', ':'))
        lock = threading.Lock()
        sent = {'up': False}

        def let_go():
            with lock:
                if sent['up']:
                    return
                sent['up'] = True
            con.send(f'event gpio {up}')

        con.send(f'event gpio {down}')
        if together:
            let_go()
            return lambda x: None
        fallback = threading.Timer(hold_ms / 1000 + 1.0, let_go)
        fallback.start()
        read = {'seen': False}

        def heard(x):
            if read['seen'] or not x.startswith('{"event":"event:gpio"') or '"action":"down"' not in x:
                return
            if f'"label":{json.dumps(key["label"])}' not in x:
                return
            read['seen'] = True
            fallback.cancel()
            threading.Timer(hold_ms / 1000, let_go).start()
        return heard

    def timed(name, key, hold_ms, sid=None, title=None):
        """One key, pressed or held, to the picture it opens. A press is made
        again where the board read it as a hold (`PRESS_TRIES` times): its
        render task read the `up` a second or more after the `down`, in a
        render all the while (a clock's seconds on e-paper, 0.8 s a render,
        back to back: the 4.2", 2026-12-26), and a console edge has no time
        but that. What the hold opened is put away first, and the next try
        sends its two edges together, for one pass of that task. A key a
        person presses carries its edges' own times (fos_buttons.c) and is a
        press there, so a board that still makes a hold of every try is a
        note and no time, never "the key opened nothing"."""
        tries = PRESS_TRIES if hold_ms < LONG_PRESS_MS else 1
        label = f'"label":{json.dumps(key["label"])}'
        state, t, t_done, line = {}, 0.0, None, None
        for attempt in range(tries):
            settle_renders(con)
            con.drain()
            t = time.time()
            heard = edges(key, hold_ms, together=attempt > 0)
            state = {'n': None, 'open': False, 'last': None, 'held': False}

            def shown(x, state=state, heard=heard):
                heard(x)
                if tries > 1 and x.startswith('{"event":"event:button"') and '"action":"longPress"' in x and label in x:
                    state['held'] = True
                    return True
                # The scene the key opens (`sid`, by the name its render starts
                # with), or the scene that opens after it: a switch logs the new
                # scene's render as started before its `open` (fos_scenes.c).
                if x.startswith('{"event":"event:open"') and (sid is None or sid in x):
                    state['open'] = True
                    if sid is None and state['n'] is None:
                        state['n'] = state['last']
                if x.startswith('render #') and ' started: scene ' in x:
                    named = x.split(' started: scene ', 1)[1].strip()
                    state['last'] = x.split()[1]
                    if state['n'] is None and (state['open'] if sid is None else (sid in named or f'"{title}"' in named)):
                        state['n'] = state['last']
                    elif sid is not None and (sid in named or f'"{title}"' in named):
                        # A later render of it: the one before drew nothing (dropped
                        # for a press), as with the swipes above.
                        state['n'] = state['last']
                    return False
                if state['n'] is not None:
                    return _render_ended(x, state['n'])
                return state['open'] and state['n'] is None and '"event":"render:burst"' in x
            t_done, line, _ = con.wait_for(shown, render_timeout(frame) + hold_ms / 1000)
            if not state['held']:
                break
            # What the hold did (a Home key's is the scene's settings) ends, and
            # the scene the key was pressed over comes back.
            wait_render(con, render_timeout(frame))
            if before:
                con.drain()
                con.send(f'scene {before}')
                wait_render(con, render_timeout(frame))
        if state['held']:
            out[name] = {'wall_ms': None, 'held': True, 'key': key['label']}
            issues.append(issue('note', 'key_press_held', f"{name} ({key['label']})",
                                f'the board read each of {tries} presses of {hold_ms} ms as a hold: its render task was in a '
                                'render from the down to the up, and a console edge is timed when that task reads it. '
                                'Not timed; a key a person presses carries its own times'))
            return False
        if t_done and line and '"event":"render:burst"' in line:
            out[name] = {'wall_ms': None, 'burst': True, 'key': key['label']}
        else:
            out[name] = {'wall_ms': round((t_done - t) * 1000) if t_done else None, 'key': key['label']}
            if attempt:
                # Not the 80 ms press the other boards' times are of.
                out[name]['edges_together'] = True
            if not t_done:
                issues.append(issue('fail', 'key_press', f"{name} ({key['label']})",
                                    'opened, never drawn' if state['open'] else 'the key opened nothing'))
        return state['open']

    home = next((k for k in keys if (_key_rule(emap, k, _key_role(k.get('role', ''), rotate), 'press') or {})
                 .get('emit') == 'sceneSwitcher'), None)
    if home:
        if timed('key_switcher', home, 80, 'system/sceneSwitcher', 'Scene switcher'):
            con.drain()
            con.send('event sceneSwitcher')
            wait_render(con, render_timeout(frame))
    walker = next((k for k in keys if k.get('hold') is not False and _key_role(k.get('role', ''), rotate) == 'next'
                   and ((_key_rule(emap, k, 'next', 'longPress') or {}).get('as') or {}).get('direction') == 'next'), None)
    if walker and walkable:
        timed('key_next_held', walker, 1500)
    settle_renders(con)
    return out


def settle_renders(con, quiet=2.0, cap=30.0):
    """Until no render has started for `quiet` seconds (at most `cap`)."""
    end = time.time() + cap
    while time.time() < end:
        t, _, _ = con.wait_for(lambda x: x.startswith('render #') or '"event":"render:' in x, quiet)
        if not t:
            return


# What a scene's own renders say each time (a clock's tick logs them every
# second): not what settle_quiet waits out.
RENDER_LOOP = re.compile(r'^(render #|display: |it8951: )|"event":"(render:|metrics"|power"|event:render")')


def settle_quiet(con, quiet=2.0, cap=15.0):
    """Until the frame has said nothing but its renders' own lines for `quiet`
    seconds (at most `cap`): what the suite before left going (a store
    applying deletes, a runtime just restarted, its hub and clock checks)."""
    end = time.time() + cap
    while time.time() < end:
        t, _, _ = con.wait_for(lambda x: not RENDER_LOOP.search(x), quiet)
        if not t:
            return


def suite_storm(ctx, frame):
    """Eight switches 300 ms apart, then: still alive, showing the last one?"""
    con = ctx.console(frame)
    scenes = [s for s in scene_list(con) if not s.get('isLayout')][:8]
    if len(scenes) < 3:
        return {'skipped': 'too few scenes', 'issues': []}
    t0 = time.time()
    con.drain()
    for s in scenes:
        con.send(f"scene {s['id']}")
        time.sleep(0.3)
    # A switch queued behind a slow render applies when that render ends
    # (a 40 s scene on the E1003): poll until the last one shows, or give up.
    deadline = time.time() + render_timeout(frame) + 60
    con.idle(5)
    while True:
        st = status(con)
        current = (st.get('scenes') or {}).get('currentSceneId')
        if current == scenes[-1]['id'] or time.time() > deadline:
            break
        con.idle(5)
    waited = round(time.time() - t0, 1)
    issues = incidents_since(con, t0, 'switch storm')
    if current != scenes[-1]['id']:
        issues.append(issue('fail', 'storm_last_scene', 'switch storm', f"shows {current}, asked last for {scenes[-1]['id']}"))
    return {'storm': {'asked': [s['id'] for s in scenes], 'current': current, 'settled_s': waited,
                      'psramFree': (st.get('memory') or {}).get('psramFree'),
                      'internalFree': (st.get('memory') or {}).get('internalFree')}, 'issues': issues}


# What a soak samples after each round: an ESP32's heaps, a Linux frame's RAM
# and the runtime's resident set (linux.py).
SOAK_MEMORY = ('psramFree', 'internalFree', 'internalLargestBlock', 'ramAvailable', 'processRss')


def suite_soak(ctx, frame, rounds=None):
    """Every scene once per round; memory after each round. A steady fall is a leak."""
    rounds = rounds or getattr(ctx, 'soak_rounds', 5)
    con = ctx.console(frame)
    scenes = [s for s in scene_list(con) if not s.get('isLayout')]
    if ctx.quick:
        scenes, rounds = scenes[:3], 2
    # A slow panel: the trouble scenes and this run's turn, three rounds. The
    # photo scenes again and again is what fragmented the E1004 (#814).
    left_out = []
    if sampled(ctx, frame):
        scenes, left_out = pick_scenes(ctx, frame, scenes, keep_largest=1)
        rounds = min(rounds, 3)
    t0 = time.time()
    samples = []

    def sample(r):
        st = status(con)
        out = {'round': r, **{k: (st.get('memory') or {}).get(k) for k in SOAK_MEMORY}}
        held = held_by_stores(con, frame)
        if held is not None:
            out['heldByStores'] = held
        samples.append(out)

    def one_round(r):
        for s in scenes:
            con.drain()
            con.send(f"scene {s['id']}")
            wait_render(con, render_timeout(frame))
            con.idle(0.5)
        con.idle(3)
        sample(r)
    sample(0)
    for r in range(1, rounds + 1):
        one_round(r)
    linux_rss = any(s.get('processRss') is not None for s in samples[1:])

    def trend():
        out = []
        for key, tol in (('internalFree', 4096), ('psramFree', 65536), ('ramAvailable', 4 << 20)):
            vals = [s[key] for s in samples[1:] if s.get(key) is not None]
            if len(vals) >= min(5, rounds):
                out += free_trend_issues(key, vals, tol, linux_rss)
        return out
    falling = trend()
    if any(i['kind'] == 'leak' for i in falling):
        # A leak falls in the next round too. The watch's last sample was 93 KB
        # under the one before, 3.5 s after its last render, and the memory was
        # back at the next scene (2026-12-26): one low sample at the end, after
        # rounds that fell by 2 KB, read as a leak.
        one_round(rounds + 1)
        falling = trend()
    issues = incidents_since(con, t0, 'soak') + falling
    # A Linux frame: the runtime's resident memory climbing every round. It
    # climbs for the first rounds anyway (its caches, malloc's arenas) and
    # settles: on x86 +5, +5, +2 MB, then flat for twelve rounds of the
    # cloud-w scenes (2026-11-24). A leak keeps its pace; warming up slows.
    # While the runtime's budgeted stores are still filling it is warming up
    # whatever the pace: on Cloud-5 (Pi 5) +1 to +2.5 MB a round for fifteen
    # rounds, then flat, which five rounds read as a leak on every run
    # (2026-12-11; their bytes alone are less than that: the allocator's
    # share of what they hold is not in them).
    rss = [s for s in samples[1:] if s.get('processRss') is not None]
    held = [s.get('heldByStores') for s in rss]
    issues += rss_trend_issues([s['processRss'] for s in rss],
                               held if held and all(h is not None for h in held) else None)
    return {'soak': samples, 'issues': issues, 'left_out': left_out}


def free_trend_issues(key, vals, tol, linux_rss=False):
    """Free memory after each soak round (`psramFree`, `internalFree`,
    `ramAvailable`): a leak when it fell every round, by more than `tol`, at
    a pace the later rounds keep (a leak keeps its pace), or by more than
    `tol` after the first round alone. A fall that is one step and then the
    usual crumbs is the frame settling after its restart, a note: the bench
    restarts a board before its soak, and the first round meets what came
    with that (the backend's scene patch, 243 KB, landing in it). The
    SenseCAP took a step of 100 to 200 KB in its first round on the release
    and on #1461 alike, scene by scene, and 2 to 4 KB a round after it; the
    round-1 sample fell before the step on one run and after it on the other,
    which read as a leak on one alone (2026-12-21)."""
    falls = [a - b for a, b in zip(vals, vals[1:])]
    if len(vals) < 3 or not all(f > 0 for f in falls) or vals[0] - vals[-1] <= tol:
        return []
    if key == 'ramAvailable' and linux_rss:
        # The whole system's: on a Buildroot Pi the journal lives in
        # /run, a tmpfs, and grows with every line the soak makes
        # (145 MB on Cloud-5, 2026-12-12). The runtime's own memory is
        # its resident set, judged below.
        return [issue('note', 'ram_falling', 'soak', f'{key} fell every round (the system\'s, not the runtime\'s): {vals}')]
    half = len(falls) // 2
    early = sum(falls[:half]) / half
    late = sum(falls[half:]) / (len(falls) - half)
    if late >= early * 0.5 or sum(falls[1:]) > tol:
        return [issue('fail', 'leak', 'soak', f'{key} fell every round: {vals}')]
    return [issue('note', 'memory_settling', 'soak',
                  f'{key} fell every round, most of it in one step and then slower: {vals}')]


def held_by_stores(con, frame):
    """What a Linux runtime's budgeted stores hold now (its pixie caches and
    its recent logs: `renderCacheBytes` + `recentLogBytes` in a metrics sample
    asked for with `event metrics`), or None: not a Pi, or a runtime from
    before it said."""
    if not frame.get('linux'):
        return None
    con.drain()
    con.send('event metrics')
    _, line, _ = con.wait_for(lambda x: x.startswith('{"event":"metrics"') and '"renderCacheBytes"' in x, 15)
    try:
        ev = json.loads(line) if line else {}
        return int(ev['renderCacheBytes']) + int(ev.get('recentLogBytes') or 0)
    except (ValueError, KeyError, TypeError):
        return None


def rss_trend_issues(vals, held=None):
    """`processRss` after each soak round: a leak when it rose every round,
    by over 2 MB, and the later rounds' rises are not smaller than the
    earlier ones' (a leak keeps its pace); still rising but slowing is the
    runtime settling, a note. `held`: what the runtime's budgeted stores held
    after each round (`heldByStores`); while they still filled, a rise is
    their warming up, a note."""
    steps = [b - a for a, b in zip(vals, vals[1:])]
    if len(vals) < 3 or not all(step > 0 for step in steps) or vals[-1] - vals[0] <= (2 << 20):
        return []
    half = len(steps) // 2
    early = sum(steps[:half]) / half
    late = sum(steps[half:]) / (len(steps) - half)
    mb = [round(v / (1 << 20), 1) for v in vals]
    if held and len(held) == len(vals) and held[-1] - held[0] > (256 << 10):
        stores = [round(h / (1 << 20), 1) for h in held]
        return [issue('note', 'rss_warming', 'soak', f'processRss rose every round while the runtime\'s budgeted '
                      f'stores still filled ({stores} MB): {mb} MB')]
    if late >= early * 0.5:
        return [issue('fail', 'leak', 'soak', f'processRss rose every round, at the same pace: {mb} MB')]
    return [issue('note', 'rss_settling', 'soak', f'processRss still rising, slower each round: {mb} MB')]


class Tarpit:
    """A TCP port that accepts and never answers: a backend that hangs."""

    def __init__(self, port=8998):
        # Frames run in parallel: two in the offline suite at once each take
        # their own port, the next free one from `port` up.
        for self.port in range(port, port + 16):
            self.sock = socket.socket()
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                self.sock.bind(('0.0.0.0', self.port))
                break
            except OSError:
                self.sock.close()
        else:
            raise OSError(f'no free tarpit port in {port}..{port + 15}')
        self.sock.listen(64)
        self.conns = []
        self.alive = True
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        self.sock.settimeout(0.5)
        while self.alive:
            try:
                c, _ = self.sock.accept()
                self.conns.append(c)
            except OSError:
                continue

    def close(self):
        self.alive = False
        for c in self.conns:
            c.close()
        self.sock.close()


def suite_offline(ctx, frame, tarpit_port=8998):
    """The frame's backend hangs: scene switches and renders must still be prompt."""
    if frame.get('linux'):
        # Its backend address is frame.json's, read once at start (a change is
        # a push and a restart), and a Linux runtime makes no backend round
        # trip on its render path: no console `set backend` to point it away.
        return {'skipped': 'a Linux frame: its backend cannot be pointed away for a while', 'issues': []}
    if frame.get('network'):
        # Its lines come from its backend (network.py): pointed away, it
        # would go silent along with the backend.
        return {'skipped': 'benched over the network: its lines are its backend\'s', 'issues': []}
    con = ctx.console(frame)
    if frame['kind'] != 'local' or not ctx.host_ip or not frame.get('backend_url'):
        return {'skipped': 'needs a local-rendering frame with a backend, and --host-ip', 'issues': []}
    scenes = [s for s in scene_list(con) if not s.get('isLayout')][:3]
    pit = Tarpit(tarpit_port)
    t0 = time.time()
    out, issues = [], []
    try:
        con.command(f'set backend http://{ctx.host_ip}:{pit.port}', 1.5)
        con.idle(20)  # let a round of pulls start hanging
        for s in scenes:
            con.drain()
            t = time.time()
            con.send(f"scene {s['id']}")
            t_done, line, got = wait_render(con, 180)
            w = summarize(got)
            wall = round((t_done - t) * 1000) if t_done else None
            done = w['done'][-1]['ms'] if w['done'] else None
            out.append({'scene': s.get('name'), 'wall_ms': wall, 'done_ms': done})
            if wall is None or (done is not None and wall - done > SWITCH_SLOW_MS):
                issues.append(issue('slow', 'offline_switch', f"scene {s.get('name')}",
                                    f'with the backend hanging the switch took {wall} ms (render {done} ms)'))
            con.idle(2)
    finally:
        con.command(f"set backend {frame['backend_url']}", 1.5)
        pit.close()
    issues += incidents_since(con, t0, 'offline')
    return {'offline': out, 'issues': issues}


def suite_reboot(ctx, frame):
    """Restart: time to Wi-Fi, to the first picture; nothing crashes on the way."""
    con = ctx.console(frame)
    con.drain()
    t = time.time()
    con.send('restart')
    t_boot, _, _ = con.wait_for(lambda x: '"event":"bootup"' in x or 'frameos-pico' in x, 90)
    t_done, line, got = wait_render(con, render_timeout(frame) + 60)
    boot = None
    for _, x in got:
        ev = event(x)
        if ev and ev.get('event') == 'bootup':
            boot = ev
    issues = [i for i in incidents_since(con, t, 'reboot') if i['kind'] != 'reboot']
    if not t_done:
        issues.append(issue('fail', 'boot_no_render', 'reboot', 'no render after restart'))
    con.boots = [b for b in con.boots if b < t]  # this boot was asked for
    return {'reboot': {'to_bootup_ms': round((t_boot - t) * 1000) if t_boot else None,
                       'to_first_render_ms': round((t_done - t) * 1000) if t_done else None,
                       'bootup': boot}, 'issues': issues}


def suite_thin(ctx, frame):
    """A frame its backend renders for: the plane's render, 304s, and the device's pull."""
    issues, out = [], []
    be = ctx.backend
    fid = frame.get('backend_frame')
    if not be or not fid or not frame.get('api_key'):
        return {'skipped': 'needs the backend frame and its key', 'issues': []}
    bf = be.frame(fid)
    scenes = [s for s in (bf.get('scenes') or []) if not (s.get('settings') or {}).get('isLayout')]
    if ctx.quick:
        scenes = scenes[:3]
    refresh_s = frame.get('refresh_s', 30)
    for s in scenes:
        be.event(fid, 'setCurrentScene', {'sceneId': s['id']})
        times = []
        etag = None
        for i in range(3):
            ms, code, headers, body = be.device_render(fid, frame['api_key'], etag if i == 2 else None)
            tag = headers.get('etag') or headers.get('ETag')
            times.append({'ms': round(ms), 'status': code, 'bytes': len(body), 'etag': tag})
            etag = tag or etag
            nxt = headers.get('x-frameos-next-render') or headers.get('X-FrameOS-Next-Render')
        entry = {'scene': s.get('name'), 'pulls': times, 'next_render_s': nxt}
        # Only a picture that did not change between the first two pulls owes a 304
        # (a clock with a seconds hand is a new picture every pull), and only if
        # it had not changed by the third either: an answer with another ETag is
        # a new picture (a clock's minute turning over between the pulls, sent
        # as a FOSB v2 delta), not a missed 304.
        if (times[0]['etag'] and times[0]['etag'] == times[1]['etag'] and times[2]['status'] != 304
                and times[2]['etag'] in (None, times[1]['etag'])):
            issues.append(issue('note', 'no_304', f"scene {s.get('name')}",
                                f"a pull with the ETag of an unchanged picture got {times[2]['status']}, {times[2]['bytes']} bytes"))
        try:
            if nxt and refresh_s and float(nxt) < refresh_s:
                issues.append(issue('slow', 'next_render_under_refresh', f"scene {s.get('name')}",
                                    f'the plane asks for the next picture in {nxt} s; this panel takes ~{refresh_s} s to refresh'))
        except ValueError:
            pass
        out.append(entry)
    # The device's own pull and refresh (the Pico's console `render`).
    device = None
    if frame['kind'] == 'pico':
        con = ctx.console(frame)
        con.drain()
        t = time.time()
        con.send('render', eol=b'\n')
        t_done, line, got = con.wait_for(lambda x: '"render:done"' in x or ('"event":"render"' in x and 'error' in x), 120)
        tf = next((tt for tt, x in got if '"stage":"fetch"' in x), None)
        tp = next((tt for tt, x in got if '"render:device"' in x), None)
        # The Pico prints nothing while the panel refreshes (its console is
        # serviced between passes), so only the total is measurable here.
        device = {'total_ms': round((t_done - t) * 1000) if t_done else None, 'last': line}
        if not t_done:
            issues.append(issue('fail', 'pico_render', 'device', 'no render:done'))
    return {'thin': out, 'device': device, 'issues': issues}


DESKTOP_LAYOUTS = ['layout-windows-98', 'layout-tiling', 'layout-macos', 'layout-beos', 'layout-classic-mac',
                   'layout-nextstep', 'layout-os2-warp', 'layout-omarchy', 'layout-commander']
# Scenes cheap to keep open as windows, tried first (by name); then the frame's first ones.
LIGHT_SCENES = ['Clock', 'Counter', 'Calculator', 'Tap counter', 'Touch test', 'Colors', 'Steps', 'To-do', 'Now playing']


def samples_root():
    """The checkout whose repo/scenes/samples the desktop and code suites push:
    this one, or $FRAMEOS_BENCH_SAMPLES (a branch under test, benched with the
    tooling of another)."""
    import os
    return os.path.abspath(os.environ.get('FRAMEOS_BENCH_SAMPLES') or
                           os.path.join(os.path.dirname(__file__), '..', '..', '..'))


def _sample_scene(repo_root, scene_id):
    """A sample of a checkout by its scene id, its apps' files in it as a frame takes it."""
    import glob
    import importlib.util
    import os
    tool = os.path.join(os.path.dirname(__file__), '..', '..', '..', 'frameos', 'tools', 'repo_scenes.py')
    spec = importlib.util.spec_from_file_location('repo_scenes', tool)
    repo_scenes = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(repo_scenes)
    for path in glob.glob(os.path.join(repo_root, 'repo', 'scenes', 'samples', '*', 'scenes.json')):
        data = repo_scenes.load_scenes(Path(path))
        for s in data if isinstance(data, list) else [data]:
            if s.get('id') == scene_id:
                return s
    return None


def _push_and_wait(ctx, frame, scenes, expect_layout=None, timeout=300, catalog_ok=False):
    """Save the frame's scenes on the backend, push, wait for the device to take them and render.

    `catalog_ok`: a push that adds or removes a scene the panel is not showing
    (the Code editor) is applied without any `scenes:load`: the board patches
    its store and prints its new `setSceneCatalog`, and nothing renders. Every
    such push read as a 300 s timeout (the 2026.11.12 bench, four of five
    boards); a desktop push changes the scene showing, so it keeps the load."""
    con = ctx.console(frame)
    be, fid = ctx.backend, frame['backend_frame']
    con.drain()
    t = time.time()
    be.update_frame(fid, {'scenes': scenes})
    be.push(fid)
    # Taken: `scenes:load ... runtime-loaded` from the backend (a patch or the
    # whole list), or, on a board without the room to take a set whole
    # (`taken-to-store`, the E1004's desktop sets), from flash once the store
    # wrote it (`"origin":"stored"`): that one never says backend, and every
    # such push read as a 300 s timeout (the hardware bench, 2026-11-16).
    _, line, got = con.wait_for(lambda x: ('"scenes:load"' in x and ('"origin":"backend"' in x or '"origin":"stored"' in x)) or
                                (catalog_ok and 'setSceneCatalog:' in x) or
                                ('"scenes:sync"' in x and '"status":"error"' in x and 'patch-refused' not in x and 'connect' not in x), timeout)
    if catalog_ok and line and 'setSceneCatalog:' in line:
        return round((time.time() - t) * 1000), line, []
    if line and '"status":"error"' in line:
        # A second fetch can fail while the first payload is applying (a board
        # short of memory): the push took if a backend load follows.
        _, ok_line, more_lines = con.wait_for(lambda x: '"scenes:load"' in x and ('"origin":"backend"' in x or '"origin":"stored"' in x) and '"status":"ok"' in x, 20)
        got += more_lines
        if ok_line:
            line = ok_line
    took = round((time.time() - t) * 1000) if line and '"status":"ok"' in line else None
    _, _, more = wait_render(con, render_timeout(frame))
    notes = [x for _, x in got + more if '"scenes:patch"' in x and '"status":"error"' in x]
    return took, line, notes


def suite_desktop(ctx, frame, layouts=None):
    """Desktop mode: every scene dressed in a windowing layout, several open as windows."""
    import os
    if frame['kind'] != 'local':
        return {'skipped': 'a board rendered on its plane has no windows (docs/scene-layouts.md)', 'issues': []}
    if not ctx.backend or not frame.get('backend_frame'):
        return {'skipped': 'needs the backend frame', 'issues': []}
    con = ctx.console(frame)
    be, fid = ctx.backend, frame['backend_frame']
    repo_root = samples_root()
    original = be.frame(fid).get('scenes') or []
    plain = [s for s in original if not (s.get('settings') or {}).get('isLayout')]
    by_name = {s.get('name'): s for s in plain}
    windows = 2 if sampled(ctx, frame) else 4
    open_list = [by_name[n] for n in LIGHT_SCENES if n in by_name][:windows]
    for s in plain:
        if len(open_list) >= windows:
            break
        if s not in open_list:
            open_list.append(s)
    results, issues = [], []
    t_suite = time.time()
    chosen = None
    try:
        todo = layouts or (DESKTOP_LAYOUTS[:1] if ctx.quick else DESKTOP_LAYOUTS)
        if not layouts and sampled(ctx, frame):
            # The trouble pair in a row, then this run's turn of the rest.
            rest = [l for l in todo if l not in TROUBLE_LAYOUTS]
            todo = [l for l in TROUBLE_LAYOUTS if l in DESKTOP_LAYOUTS] + [l for l in rest if in_turn(ctx, l)]
            skipped_layouts = [l for l in rest if l not in todo]
            if skipped_layouts:
                issues.append(issue('note', 'sampled', 'desktop',
                                    f"slow panel: {', '.join(skipped_layouts)} left for another run's turn"))
        for lid in todo:
            where = f'desktop {lid}'
            sample = _sample_scene(repo_root, lid)
            if not sample:
                issues.append(issue('fail', 'desktop_missing_sample', where, 'no such sample layout in repo/scenes/samples'))
                continue
            # The frame's own layouts stay off the set: one chosen on the frame
            # (its frame page's Layout) wins over every install's while the frame
            # holds it (layout_choice.layoutFor), and the Sticky's set held an
            # install copy of Windows 98 under its own id, so its desktop runs
            # benched that copy's code whatever sample was pushed (2026-11-20).
            scenes = [dict(s) for s in original
                      if s.get('id') not in DESKTOP_LAYOUTS and not (s.get('settings') or {}).get('isLayout')]
            for s in scenes:
                if not (s.get('settings') or {}).get('isLayout'):
                    s['layout'] = {'sceneId': lid}
            scenes.append(sample)
            if chosen and chosen != lid:
                extra = _sample_scene(repo_root, chosen)
                if extra and all(x.get('id') != chosen for x in scenes):
                    scenes.append(extra)
            t0 = time.time()
            took, line, notes = _push_and_wait(ctx, frame, scenes)
            entry = {'layout': lid, 'push_ms': took, 'push_line': (line or '')[:200], 'windows': []}
            if took is None:
                issues.append(issue('fail', 'desktop_push', where, 'the device did not take the pushed scenes: ' + (line or 'timeout')[:200]))
            for n in notes[:1]:
                ev = event(n) or {}
                issues.append(issue('note', 'patch_refused', where, f"a patch push was refused ({ev.get('detail')}); the whole list went instead"))
            st = status(con)
            entry['before'] = {k: (st.get('memory') or {}).get(k) for k in ('psramFree', 'internalFree')}
            for s in open_list:
                con.drain()
                t = time.time()
                con.send('event setCurrentScene {"sceneId":"%s"}' % s['id'])
                t_done, l2, got = wait_render(con, render_timeout(frame))
                _, _, tail = con.wait_for(lambda x: x.startswith('{"event":"render:done"'), 3)
                w = summarize(got + tail)
                ev = w['events_done'][-1] if w['events_done'] else {}
                win = {'scene': s.get('name'), 'wall_ms': round((t_done - t) * 1000) if t_done else None,
                       'done_ms': w['done'][-1]['ms'] if w['done'] else None, 'freePsram': ev.get('freePsram'),
                       'in_place': (w['renders'][-1] if w['renders'] else {}).get('in_place')}
                if t_done and unlogged_since(con, t):
                    win.update({'wall_ms': None, 'done_ms': None, 'unlogged': True})
                if frame['touch'] and t_done:
                    con.drain()
                    tt = time.time()
                    tap(con, frame, 0.5, 0.45)
                    wt = summarize(con.idle(3 + frame.get('refresh_s', 0)))
                    first = min([d['t'] for d in wt['done']] + [b['t'] for b in wt['burst']], default=None)
                    win['tap_ms'] = round((first - tt) * 1000) if first else None
                entry['windows'].append(win)
                if not t_done:
                    issues.append(issue('fail', 'desktop_window', where, f"bringing {s.get('name')} forward produced no render"))
                elif win['wall_ms'] and win['done_ms'] is not None and win['wall_ms'] - win['done_ms'] > SWITCH_SLOW_MS:
                    issues.append(slow_wait(
                        con, t, win,
                        issue('slow', 'desktop_switch_wait', where, f"{s.get('name')}: {win['wall_ms']} ms for a {win['done_ms']} ms render"),
                        issue('note', 'console_late', where, '')))
            # Back to the first window: it should be running already (no load).
            con.drain()
            t = time.time()
            con.send('event setCurrentScene {"sceneId":"%s"}' % open_list[0]['id'])
            t_done, _, got = wait_render(con, render_timeout(frame))
            entry['refocus_first_ms'] = round((t_done - t) * 1000) if t_done and not unlogged_since(con, t) else None
            entry['loaded_again'] = any('loadScene' in x for _, x in got)
            st = status(con)
            entry['after'] = {k: (st.get('memory') or {}).get(k) for k in ('psramFree', 'internalFree')}
            entry['loaded'] = (st.get('scenes') or {}).get('loaded')
            if frame['lcd'] and not frame.get('linux') and any(w.get('in_place') is False for w in entry['windows']):
                issues.append(issue('slow', 'not_in_place', where, 'a desktop render on the LCD packed a separate image'))
            missing = sorted({(event(x) or {}).get('layoutSceneId') for x in con.history_since(t0) if '"layout:missing"' in x})
            if missing:
                entry['layout_missing'] = missing
                if lid not in missing and took is None:
                    # The device did not take this push: the missing layout is
                    # the set before's, still run against a store that holds
                    # this one (fos_scenes.c reloads from flash after a refused
                    # set), not a layout chosen on the frame.
                    issues.append(issue('fail', 'stale_set', where,
                                        f'the push was not taken and the frame still wears {missing[0]} from the set before, which flash no longer holds'))
                elif lid not in missing and chosen is None:
                    chosen = missing[0]
                    issues.append(issue('fail', 'frame_layout_choice', where,
                                        f'the frame wears {missing[0]}, chosen on the frame, over every install: that layout is not on the frame, and each render looks it up again'))
            issues += incidents_since(con, t0, where)
            results.append(entry)
    finally:
        _push_and_wait(ctx, frame, original)
    # A reboot during the restore push (each layout's own window already counted its own).
    seen = {i['detail'] for i in issues if i['kind'] in ('reboot', 'ota_mid_run')}
    issues += [i for i in incidents_since(con, t_suite, 'desktop restore') if i['kind'] in ('reboot', 'ota_mid_run') and i['detail'] not in seen]
    return {'desktop': results, 'issues': issues}


def _console_rotate(con):
    """The rotation the board has now: the console `status` says it. Read to
    its end (the heap line, `fos_console.c` cmd_status), not for a fixed
    time: a board can go quiet for seconds in the middle of it (the E1004's
    `internal:` line, 8 s of its 24 MB /state), and what is sent then waits
    behind it. The key hold sent after a 3 s read reached the E1004's button
    task as one 9 ms press (2026-11-28)."""
    if type(con) is Console:
        con.drain()
        con.send('status')
        _, _, got = con.wait_for(lambda x: 'lowest-ever free' in x, 30)
        lines = [x for _, x in got]
    else:
        lines = con.command('status', 3)  # a Linux frame's answers at once (linux.py)
    for line in lines:
        m = re.match(r'rotate:\s+(\d+)', line.strip())
        if m:
            return int(m.group(1))
    return None


def _asked_restart(con, frame, t, where, rotate=None):
    """A restart the step asked for (a new rotation restarts the firmware,
    fos_frame_settings.c / fos_settings.c): ONE boot, woken by `restart`,
    the runtime up at the rotation asked for, and a picture after. A panic, a
    watchdog or a second boot is the crash a person saw as "it crashed, and
    came back rotated ten seconds later" (the reTerminal Sticky, 2026-11-22).
    Returns (measurements, issues); the asked-for boot leaves `con.boots`.

    `restart_ms` runs from the ask, and a pushed setting waits for the board's
    next check-in, up to half a minute (the SenseCAP's 35.5 s, 2026-12-14:
    32.5 of them that). What is judged is `held_ms`, from the line that says
    the setting was taken to the boot, with one refresh of the panel allowed:
    it must end before the chip goes. Two of them is a finding (the E1002
    waited for the picture queued behind it too, 48 s)."""
    issues = []
    # A Linux frame takes a pushed setting by reloading its config, or by a
    # restart (linux.py): either is the apply asked for.
    linux = frame.get('linux')
    t_boot, line, _ = con.wait_for(lambda x: '"event":"bootup"' in x or (linux and '"event":"event:reload"' in x), 120)
    if not t_boot:
        return {'restart_ms': None}, [issue('fail', 'no_restart', where, 'the board did not restart within 120 s')]
    t_done, _, _ = wait_render(con, render_timeout(frame) + 60)
    con.idle(3)  # the wake line goes out after the first pass's logs
    lines = con.history_since(t)
    causes = [(event(x) or {}).get('cause') for x in lines if '"event":"wake"' in x]
    turned = [int(m.group(1)) for x in lines for m in [re.search(r'nim runtime initialized: \S+ rotate=(\d+)', x)] if m]
    boots = [b for b in con.boots if b >= t]
    # The notice it drew before going (fos_restart.h): on a board that has the
    # fast waveform or an LCD, `ok` (`ESP_OK` on the firmware that first had
    # it: the image names its reasons since); nothing on firmware before it.
    # (Its last line may be cut by the restart itself, the ROM's banner glued
    # on: `"sESP-ROM:esp32s3-...`. The notice was drawn; how is not known.)
    notices = [(event(x) or {'status': 'cut'}).get('status') for x in lines if '"event":"restart:notice"' in x]
    out = {'restart_ms': round((t_boot - t) * 1000), 'to_render_ms': round((t_done - t) * 1000) if t_done else None,
           'wake': causes[-1] if causes else None, 'rotate': turned[-1] if turned else None, 'boots': len(boots),
           'notice': notices[-1] if notices else None}
    taken = next((lt for lt, x in list(con.history) if t <= lt <= t_boot and RESTARTING.search(x)), None)
    if taken is not None:
        out['held_ms'] = round((t_boot - taken) * 1000)
    if linux:
        out['applied_by'] = 'restart' if '"event":"bootup"' in (line or '') else 'reload'
    if notices and notices[-1] not in ('ok', 'ESP_OK', 'cut'):
        issues.append(issue('note', 'restart_notice', where, f'the restart notice was not drawn: {notices[-1]}'))
    held = out.get('held_ms', out['restart_ms'])
    if held > RESTART_SLOW_MS + frame.get('refresh_s', 0) * 1000:
        issues.append(issue('slow', 'restart_slow', where, f"{held} ms from the setting taken to the boot"
                            if 'held_ms' in out else f'{held} ms from the ask to the boot'))
    issues += [i for i in incidents_since(con, t, where) if i['kind'] not in ('reboot', 'ota_mid_run')]
    if any(c not in (None, 'restart') for c in causes):
        issues.append(issue('crash', 'restart_cause', where, f"woke by {', '.join(str(c) for c in causes)}, not the restart asked for"))
    if len(boots) > 1:
        issues.append(issue('crash', 'restart_loop', where, f'{len(boots)} boots for one restart'))
    if not t_done:
        issues.append(issue('fail', 'restart_no_render', where, 'no picture after the restart'))
    if rotate is not None and out['rotate'] is not None and out['rotate'] != rotate:
        issues.append(issue('fail', 'rotate_not_applied', where, f"came back at rotate={out['rotate']}, asked {rotate}"))
    con.boots = [b for b in con.boots if b < t]  # asked for
    return out, issues


def drag(con, y0_frac, y1_frac, rotate=0, steps=8):
    """A finger dragged down or up the middle of the picture, by the console's
    pointer events. Those are the panel's (as `tap`), so the picture's vertical
    is turned the way the frame hangs: along the panel's width, the XTEINK X4
    Pro's list never moved and the suite said every one of 119 tiles was on
    the screen (2026-12-15)."""
    def send(event, f, buttons):
        x, y = {0: (0.5, f), 90: (1 - f, 0.5), 180: (0.5, 1 - f), 270: (f, 0.5)}[rotate]
        con.send('event %s {"x":%d,"y":%d,"pointerId":1,"pointerType":"touch",%s}'
                 % (event, int(32767 * x), int(32767 * y), buttons))
    send('pointerDown', y0_frac, '"button":0,"buttons":1')
    for i in range(1, steps + 1):
        time.sleep(0.05)
        send('pointerMove', y0_frac + (y1_frac - y0_frac) * i / steps, '"buttons":1')
    time.sleep(0.05)
    send('pointerUp', y1_frac, '"button":0,"buttons":0')


def _switcher_pages(ctx, frame, rounds=2, pages=3):
    """The scene switcher opened and scrolled a screenful at a time, a few
    rounds: a reTerminal Sticky stopped at its second page, mid-refresh, the
    panel left grey and the board answering nothing until a reset (twice on
    2026-11-22, the release 2026.11.14). Each step must end its render; a
    render that starts and never ends is the hang. Returns (results, issues)."""
    con = ctx.console(frame)
    out, issues = [], []
    t0 = time.time()
    # A drag on a list that scrolls renders at its lift, a partial update on
    # e-paper: seconds. One that renders nothing in this long scrolled
    # nothing: every tile is on the screen (the E1003's 1872x1404 holds 23
    # scenes and has room to spare), and the round has no pages to turn. It
    # used to wait out the switcher's own 300 s and say nothing.
    drag_wait = 20 + 2 * frame.get('refresh_s', 5)
    rotate = _console_rotate(con) or 0
    for r in range(rounds):
        where = f'switcher round {r + 1}'
        con.drain()
        t_ask = time.time()
        con.send('event sceneSwitcher')
        t_open, _, _ = wait_scene_render(con, drag_wait, lambda x: 'system/sceneSwitcher' in x or '"Scene switcher"' in x)
        if not t_open:
            # Opened a few seconds after the render that closed it, its
            # picture is a burst's quiet frame: drawn, and only counted in the
            # `render:burst` line (the E1003's second round, which waited out
            # the render timeout and said it never opened).
            seen = con.history_since(t_ask)
            if (any('"event":"event:open"' in x and 'system/sceneSwitcher' in x for x in seen) and
                    any('"event":"render:burst"' in x for x in seen)):
                t_open = time.time()
        steps, fits = [], False
        for p in range(pages):
            con.drain()
            t = time.time()
            drag(con, 0.8, 0.2, rotate)
            # Renders that come quickly (a list following a finger on an LCD)
            # are summed up in one `render:burst` line, not logged one by one:
            # the AMOLED's page was drawn five times in a second and the suite
            # waited 60 s for a `render #N done`, until the switcher closed
            # itself and every later step landed on the wrong scene (2026-11-25).
            t_done, line, got = con.wait_for(lambda x: bool(RENDER_DONE.match(x) or RENDER_FAILED.match(x)) or
                                             (x.startswith('render #') and ' started: scene ' in x) or
                                             '"event":"render:burst"' in x, drag_wait)
            if line and ' started: scene ' in line:
                t_done = None
            started = [x for _, x in got if ' started: scene ' in x]
            if not t_done and started:
                # A render that began: its end, however long the panel takes.
                t_done, line, more = wait_render(con, render_timeout(frame))
                got += more
            steps.append({'page': p + 2, 'ms': round((t_done - t) * 1000) if t_done else None})
            if not t_done and started:
                issues.append(issue('crash', 'render_stuck', where, f'page {p + 2}: {started[-1][:160]} and no end in {render_timeout(frame)} s'))
                break
            if not t_done:
                # A round before this one found every tile on the screen: the
                # page that "scrolled" was the opening's own `render:burst`
                # line, read for the drag's (the 2.8", 2026-12-17).
                fits = p == 0 or any(x.get('fits') for x in out)
                if not fits:
                    # At the list's end there is nothing further to scroll to,
                    # and a drag there draws nothing since the list is a system
                    # app: it went on if it comes back (cloud-w's 16 scenes are
                    # a row over a screen, 2026-12-17).
                    con.drain()
                    drag(con, 0.2, 0.8, rotate)
                    t_back, _, _ = con.wait_for(lambda x: bool(RENDER_DONE.match(x)) or '"event":"render:burst"' in x, drag_wait)
                    steps[-1]['end'] = bool(t_back)
                if not fits and not steps[-1]['end']:
                    issues.append(issue('fail', 'switcher_drag', where,
                                        f'page {p + 2}: a drag drew nothing in {drag_wait} s after page {p + 1} scrolled'))
                break
            con.idle(1.5)
        con.drain()
        con.send('event sceneSwitcher')  # the same command again goes back
        wait_render(con, render_timeout(frame))
        out.append({'round': r + 1, 'opened': bool(t_open), 'pages': steps, **({'fits': True} if fits else {})})
    alive = any('frame_id' in x for x in con.command('status', 4))
    if not alive:
        issues.append(issue('crash', 'no_answer', 'switcher pages', 'the console stopped answering after the switcher pages'))
    issues += incidents_since(con, t0, 'switcher pages')
    return out, issues


def suite_settings(ctx, frame):
    """What a person changes on a frame that it takes a while to show: the
    rotation (a restart: there and back, nothing else may happen on the way)
    and the layout every scene wears (each layout the frame holds, then none,
    pushed one after another). Both crashed for someone, or looked as if
    they did (the reTerminal Sticky and a reTerminal, 2026-11-22)."""
    if frame['kind'] != 'local':
        return {'skipped': 'a board rendered on its plane draws no rotation or layout of its own', 'issues': []}
    con = ctx.console(frame)
    be, fid = ctx.backend, frame.get('backend_frame')
    out, issues = {'rotate': [], 'layouts': []}, []

    # The rotation: through the frame's backend when it has one (the settings
    # it pushes win over the console's, and turn the board back), else the
    # console's `set rotate` and a restart.
    start = (be.frame(fid).get('rotate') if be and fid else None)
    if start is None:
        start = _console_rotate(con)
    if start is None:
        issues.append(issue('note', 'rotate_unknown', 'rotate', 'the board did not say its rotation: not turned'))
    else:
        start = int(start) % 360
        for target in ((start + 90) % 360, start):
            where = f'rotate {target}'
            con.drain()
            t = time.time()
            if be and fid:
                be.update_frame(fid, {'rotate': target})
                be.push(fid)
            else:
                con.command(f'set rotate {target}', 2)
                con.send('restart')
            got, found = _asked_restart(con, frame, t, where, rotate=target)
            out['rotate'].append({'to': target, **got})
            issues += found
            if got.get('restart_ms') is None:
                break

    # The scene switcher a screenful at a time, on a touch board.
    if frame.get('touch'):
        out['switcher'], found = _switcher_pages(ctx, frame)
        issues += found
    else:
        out['switcher_skipped'] = 'no touch: the pages are a drag on the glass'

    # The layout around every scene: each the frame holds, then none.
    if not be or not fid:
        out['layouts_skipped'] = 'needs the backend frame'
    else:
        original = be.frame(fid).get('scenes') or []
        layouts = [s for s in original if (s.get('settings') or {}).get('isLayout')]
        picks = [l['id'] for l in layouts]
        if sampled(ctx, frame):
            kept = [l for l in picks if in_turn(ctx, l)] or picks[:1]
            if len(kept) < len(picks):
                issues.append(issue('note', 'sampled', 'settings', f"slow panel: {len(picks) - len(kept)} layout(s) left for another run's turn"))
            picks = kept
        # A push of the set the board holds changes nothing, and the board
        # takes nothing it could be timed by: the E1003's scenes all wore
        # "Front page" already, and the E1002 and E1004 hold no layout, so
        # "none" was their set as it was (three 300 s "failures", the
        # hardware bench, 2026-11-25). Such a step is skipped and said.
        current = original
        try:
            for lid in picks + [None]:
                where = f"layout {next((l.get('name') for l in layouts if l['id'] == lid), lid) or 'none'}"
                scenes = []
                for s in original:
                    s = dict(s)
                    if not (s.get('settings') or {}).get('isLayout'):
                        if lid:
                            s['layout'] = {'sceneId': lid}
                        else:
                            s.pop('layout', None)
                    scenes.append(s)
                if scenes == current:
                    out['layouts'].append({'layout': lid, 'unchanged': True})
                    continue
                t0 = time.time()
                took, line, _ = _push_and_wait(ctx, frame, scenes, catalog_ok=True)
                current = scenes
                out['layouts'].append({'layout': lid, 'push_ms': took})
                if took is None:
                    issues.append(issue('fail', 'layout_push', where, 'the device did not take the pushed scenes: ' + (line or 'timeout')[:200]))
                issues += incidents_since(con, t0, where)
        finally:
            if current != original:
                _push_and_wait(ctx, frame, original, catalog_ok=True)
    return {**out, 'issues': issues}


CODE_EDITOR_ID = 'code-editor'
# A thrown frameos.code (or a native the runtime does not have) reaches the
# log as one of these when it escapes the app; what the editor catches it
# writes on the screen instead, which is what the saved pictures are for.
JS_ERROR = re.compile(r'is not a function|TypeError|ReferenceError|is not defined|frameos\.code:')


def _scene_kinds(scene):
    nodes = scene.get('nodes') or []
    return {'js_app': bool(scene.get('apps')), 'code_node': any(n.get('type') == 'code' for n in nodes)}


def suite_code(ctx, frame, opens=None):
    """The Code editor (docs/code-editor.md): installed beside the frame's scenes,
    opened on a few of them (one with a JS app, one with a code node when the
    frame has them) and on its own list, each open timed, its render and log
    checked for JavaScript errors, a tap on touch boards. On a native-USB
    console the panel is saved after each open (`code-<n>.bmp` in the run
    dir): the editor shows a failed frameos.code on the screen, not in a log."""
    import base64
    import os
    if frame['kind'] != 'local':
        return {'skipped': 'the Code editor runs on a board with its own runtime', 'issues': []}
    if not ctx.backend or not frame.get('backend_frame'):
        return {'skipped': 'needs the backend frame', 'issues': []}
    con = ctx.console(frame)
    be, fid = ctx.backend, frame['backend_frame']
    repo_root = samples_root()
    editor = _sample_scene(repo_root, CODE_EDITOR_ID)
    if not editor:
        return {'skipped': 'no Code editor sample in repo/scenes/samples', 'issues': []}
    row = be.frame(fid)
    if row.get('frame_settings_on_screen') is False:
        return {'skipped': "the frame's settings on its screen are off: the editor reads nothing", 'issues': []}
    original = row.get('scenes') or []
    plain = [s for s in original if not (s.get('settings') or {}).get('isLayout') and s.get('id') != CODE_EDITOR_ID]
    count = opens or (1 if (ctx.quick or sampled(ctx, frame)) else 3)
    targets = []
    for want in ('js_app', 'code_node'):
        hit = next((s for s in plain if _scene_kinds(s)[want] and s not in targets), None)
        if hit:
            targets.append(hit)
    targets += [s for s in plain if s not in targets]
    targets = targets[:count]
    save_images = 'ACM' in frame['port']
    results, issues = [], []
    t_suite = time.time()
    installed = original if any(s.get('id') == CODE_EDITOR_ID for s in original) else original + [editor]
    try:
        if installed is not original:
            took, line, _ = _push_and_wait(ctx, frame, installed, catalog_ok=True)
            if took is None:
                issues.append(issue('fail', 'code_push', 'code install', 'the device did not take the Code editor: ' + (line or 'timeout')[:200]))
                return {'code': results, 'issues': issues}
        for n, target in enumerate([None] + targets):
            where = f"code {target.get('name') if target else '(list)'}"
            state = {'open': target['id'] if target else ''}
            con.drain()
            t0 = time.time()
            con.send('event setCurrentScene %s' % json.dumps({'sceneId': CODE_EDITOR_ID, 'state': state}, separators=(',', ':')))
            # The editor's own render: a frame that renders often (the E1003's
            # Clock, every second) finishes one more of the old scene before
            # the switch lands, and that one is not the editor's.
            mine = '"sceneId":"%s"' % CODE_EDITOR_ID
            t_done, line, got = con.wait_for(lambda x: (x.startswith('{"event":"render:done"') and mine in x) or bool(RENDER_FAILED.match(x)),
                                             render_timeout(frame))
            if t_done and not RENDER_FAILED.match(line):
                _, done_line, tail = con.wait_for(lambda x: bool(RENDER_DONE.match(x)), 3)
                got += tail
                line = done_line or line
            w = summarize(got)
            ev = w['events_done'][-1] if w['events_done'] else {}
            r = w['renders'][-1] if w['renders'] else {}
            entry = {'scene': target.get('name') if target else None, **(_scene_kinds(target) if target else {}),
                     'wall_ms': round((t_done - t0) * 1000) if t_done else None,
                     'done_ms': w['done'][-1]['ms'] if w['done'] else None,
                     'render_ms': r.get('ms'), 'pack_ms': r.get('pack_ms'),
                     'scene_shown': ev.get('sceneId'), 'freePsram': ev.get('freePsram')}
            if not t_done:
                shown = (w['events_done'][-1] if w['events_done'] else {}).get('sceneId')
                issues.append(issue('fail', 'code_open', where, 'opening the editor produced no render of it' + (f' (the frame kept rendering {shown})' if shown else '')))
            elif line and RENDER_FAILED.match(line):
                issues.append(issue('fail', 'code_render', where, line[:200]))
            elif ev.get('sceneId') and ev['sceneId'] != CODE_EDITOR_ID:
                issues.append(issue('fail', 'code_not_shown', where, f"the frame shows {ev['sceneId']}, not the editor"))
            if frame['touch'] and t_done:
                con.drain()
                tt = time.time()
                tap(con, frame, 0.25, 0.35)
                wt = summarize(con.idle(3 + frame.get('refresh_s', 0)))
                first = min([d['t'] for d in wt['done']] + [b['t'] for b in wt['burst']], default=None)
                entry['tap_ms'] = round((first - tt) * 1000) if first else None
            errs = [x for x in con.history_since(t0) if JS_ERROR.search(x)]
            if errs:
                entry['js_errors'] = errs[:3]
                issues.append(issue('fail', 'code_js_error', where, errs[0][:300]))
            if save_images and t_done:
                ok, body = con.usb_api('image', 60)
                if ok and body:
                    try:
                        safe = ''.join(c if c.isalnum() else '_' for c in (frame.get('name') or frame['port']))
                        path = os.path.join(ctx.out_dir, f'{safe}.code-{n}.bmp')
                        with open(path, 'wb') as fh:
                            fh.write(base64.b64decode(''.join(body.split())))
                        entry['image'] = os.path.basename(path)
                    except Exception as exc:  # a log line glued into the payload
                        entry['image_error'] = str(exc)[:120]
            if entry['wall_ms'] and entry['done_ms'] is not None and entry['wall_ms'] - entry['done_ms'] > SWITCH_SLOW_MS:
                issues.append(issue('slow', 'code_open_wait', where, f"{entry['wall_ms']} ms for a {entry['done_ms']} ms render"))
            if (drawing_ms(frame, entry) or 0) > WARM_SLOW_MS:
                issues.append(issue('slow', 'code_render_slow', where, f"the editor rendered in {drawing_ms(frame, entry)} ms"))
            results.append(entry)
        issues += incidents_since(con, t_suite, 'code')
    finally:
        if installed is not original:
            _push_and_wait(ctx, frame, original, catalog_ok=True)
        elif original:
            first = next((s for s in plain), None)
            if first:
                con.send('event setCurrentScene {"sceneId":"%s"}' % first['id'])
                wait_render(con, render_timeout(frame))
    return {'code': results, 'issues': issues}


from .benchmarks import suite_benchmark  # noqa: E402  (it imports helpers from here)
from .layouts import suite_layouts  # noqa: E402  (it imports helpers from here)
from .video import suite_video  # noqa: E402  (it imports helpers from here)

SUITES = {
    'status': suite_status,
    'benchmark': suite_benchmark,
    'code': suite_code,
    'scenes': suite_scenes,
    'layouts': suite_layouts,
    'builtin': suite_builtin,
    'input': suite_input,
    'storm': suite_storm,
    'soak': suite_soak,
    'offline': suite_offline,
    'reboot': suite_reboot,
    'thin': suite_thin,
    'desktop': suite_desktop,
    'settings': suite_settings,
    'video': suite_video,
}
# What `--suites default` runs per frame kind.
DEFAULT = {
    # `benchmark` right after the restart: its memory reading (heapinfo's
    # minimum since boot) then covers the boot and the benchmark alone.
    'local': ['status', 'reboot', 'benchmark', 'scenes', 'layouts', 'builtin', 'input', 'desktop', 'code', 'settings',
              'video', 'storm', 'soak', 'offline'],
    'thin': ['status', 'thin'],
    'pico': ['thin'],
}
