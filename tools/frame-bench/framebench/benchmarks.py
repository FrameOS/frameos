"""The benchmark scenes: the same fixed work on every board and every
firmware, for the scores (tools/frame-bench/SCORES.md).

The frame's own scenes differ per board and change between runs, so their
times compare a board with itself at best. These scenes do not: a baseline,
four pieces of JavaScript timed by the board's own clock, one SVG raster, one
JSX UI, one JPEG decode + resize (+ the panel's dither), and on a fast panel
an animation and a long page scrolled by a finger (with the scene switcher
scrolled the same way after it). They are ordinary scenes (tools/frame-bench/benchmarks/<name>),
put on the board over USB (`usb_api scene-put`, firmware 2026.11.7 and later)
next to its own and deleted after, and timed by the lines every firmware
prints (`render #N (...): render X ms, dither+pack Y ms`, `render #N done in
Z ms`, the apps' own `frameos.log`), never by a command a release lacks: the
same suite runs on 2026.11.10 and on main.

While it runs the board's backend points at a closed port on the board itself
(`set backend http://127.0.0.1:9`): no scene pull can take the benchmark
scenes away, no log upload or settings sync shares the render task with them,
and a release older than the backend's never installs the newer one over the
air halfway (every awake board on a release checks every 8.3 minutes up to
2026.11.12). A journal (`~/.frameos-bench/isolated.json`) remembers the real
address until it is put back, so `bench.py restore` (and the next run) can
undo a suite that was killed.
"""
from __future__ import annotations

import base64
import json
import os
import re
import threading
import time

from .parse import stats, summarize

WORKLOAD = 1  # bump with any change to what a benchmark scene does (SCORES.md)
HERE = os.path.dirname(os.path.abspath(__file__))
SOURCES = os.path.join(os.path.dirname(HERE), 'benchmarks')
ISOLATED_BACKEND = 'http://127.0.0.1:9'
HOME = os.path.expanduser(os.environ.get('FRAMEOS_BENCH_HOME', '~/.frameos-bench'))
JOURNAL = os.path.join(HOME, 'isolated.json')

# key, name, refresh interval, fast panels only
JSX_SCENES = [
    ('base', 'Bench: baseline', 3600, False),
    ('cpu', 'Bench: CPU', 3600, False),
    ('raster', 'Bench: raster', 3600, False),
    ('ui', 'Bench: UI', 3600, False),
    ('anim', 'Bench: animation', 0.033, True),
    ('scroll', 'Bench: scroll', 3600, True),
]
# A scroll's gestures (the `scroll` benchmark and the scene switcher, fast
# panels): three flicks, after which the box glides on, and a slow drag, down
# the middle of the picture: (name, from, to as a fraction of its height, the
# seconds the finger takes). The ESP-Mosaico's measurements of the scroll
# repaint (docs/perf-todo.md "A box that scrolled moves"), in fractions.
SCROLL_GESTURES = (
    ('flick', 0.875, 0.354, 0.15),
    ('flick_short', 0.875, 0.5625, 0.12),
    ('flick_back', 0.3125, 0.875, 0.18),
    ('drag', 0.833, 0.333, 2.4),
)
FINGER_STEP_S = 1 / 60  # a move a 60th of a second, as a touch panel reports
PHOTO = 'image/photo-1024x768.jpg'
PHOTO_MPX = 1024 * 768 / 1e6


def scene_id(key: str) -> str:
    return f'frame-bench-{key}-w{WORKLOAD}'


def _node(nid, ntype, data):
    return {'id': nid, 'type': ntype, 'position': {'x': 0, 'y': 0}, 'data': data}


def _edge(eid, source, sh, target, th, etype):
    return {'id': eid, 'source': source, 'sourceHandle': sh, 'target': target, 'targetHandle': th, 'type': etype}


def jsx_scene(key, name, interval):
    with open(os.path.join(SOURCES, key, 'app.tsx')) as fh:
        source = fh.read()
    config = {'name': name, 'category': 'data', 'description': f'Frame bench workload {WORKLOAD}: {key}',
              'version': f'{WORKLOAD}.0.0', 'fields': [], 'output': [{'name': 'image', 'type': 'image'}],
              'permissions': []}
    keyword = f'bench{key.capitalize()}'
    return {
        'id': scene_id(key), 'name': name,
        'settings': {'execution': 'interpreted', 'refreshInterval': interval, 'backgroundColor': '#ffffff',
                     'category': 'Demos & examples'},
        'fields': [],
        'nodes': [_node('render', 'event', {'keyword': 'render'}),
                  _node('app', 'app', {'keyword': keyword, 'config': {}}),
                  _node('image', 'app', {'keyword': 'render/image', 'config': {'placement': 'stretch'}})],
        'edges': [_edge('e1', 'render', 'next', 'image', 'prev', 'appNodeEdge'),
                  _edge('e2', 'app', 'fieldOutput', 'image', 'fieldInput/image', 'codeNodeEdge')],
        'apps': {keyword: {**config, 'origin': keyword,
                           'sources': {'config.json': json.dumps(config, indent=2), 'app.tsx': source}}},
    }


def image_scene():
    """A JPEG in the scene itself (a data URL, decoded on every firmware),
    through the built-in download + render nodes with the cache off: the
    decode, the resize to the panel and, on e-paper, the dither and pack."""
    with open(os.path.join(SOURCES, PHOTO), 'rb') as fh:
        url = 'data:image/jpeg;base64,' + base64.b64encode(fh.read()).decode()
    return {
        'id': scene_id('image'), 'name': 'Bench: image',
        'settings': {'execution': 'interpreted', 'refreshInterval': 3600, 'backgroundColor': '#000000',
                     'category': 'Demos & examples'},
        'fields': [],
        'nodes': [_node('render', 'event', {'keyword': 'render'}),
                  _node('download', 'app', {'keyword': 'data/downloadImage', 'config': {'url': url},
                                            'cache': {'enabled': False, 'inputEnabled': False, 'durationEnabled': False,
                                                      'duration': '900', 'expressionEnabled': False}}),
                  _node('image', 'app', {'keyword': 'render/image', 'config': {'placement': 'cover'}})],
        'edges': [_edge('e1', 'render', 'next', 'image', 'prev', 'appNodeEdge'),
                  _edge('e2', 'download', 'fieldOutput', 'image', 'fieldInput/image', 'codeNodeEdge')],
    }


def scenes_for(frame) -> list[dict]:
    out = [jsx_scene(k, n, i) for k, n, i, fast_only in JSX_SCENES if frame.get('lcd') or not fast_only]
    # The image scene after the UI, before the animation.
    out.insert(4, image_scene())
    return out


# ------------------------------------------------------------- isolation
# Every frame's suite runs in its own thread and all share one journal file:
# a read-change-write without the lock lost a write on 2026-11-19 (the
# SenseCAP's animation scene stayed on the board).
_LOCK = threading.Lock()


def _journal() -> dict:
    try:
        with open(JOURNAL) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def _write_journal(j: dict):
    os.makedirs(os.path.dirname(JOURNAL), exist_ok=True)
    with open(JOURNAL, 'w') as fh:
        json.dump(j, fh, indent=1)


def _journal_set(port, entry):
    with _LOCK:
        j = _journal()
        if entry is None:
            j.pop(port, None)
        else:
            j[port] = entry
        _write_journal(j)


LAYOUT_LOADED = re.compile(r'^loadScene: "([^"]+)" resident alongside')


LAYOUT_SCENE_LOADED = re.compile(r'^loadScene: "([^"]+)" resident \(')


def frame_layout(con, shown, frame=None):
    """The layout chosen on the frame itself (its frame page; layout_choice.nim),
    or None. No status says it, but the firmware does as it starts: the first
    scene after a boot wears it, unless that scene names it as its own. The
    choice goes around every scene, the benchmark's too: the Advance 7.0" wore
    Windows 98 and was benched as a window on a desktop, whose own pass after
    each render (73 ms) the suite took for the render (its score read 4101,
    1475, 4071 and 1809 in four runs, 2026-12-14).

    Only the boot's first scene says it: later, a desktop a scene wears of its
    own is carried into the scenes switched to (carryLayout). Read from any
    scene, the SenseCAP's Home and its own Windows 98 were taken for the
    frame's choice, and the suite's restore made it one (2026-12-18). A
    console that saw no boot (a run of a few suites without `reboot`) has the
    board restart once first. `shown` is not read: kept for the callers."""
    if getattr(con, 'linux', False) or getattr(con, 'network', False):
        return None
    if frame is not None and not con.boots and getattr(con, 'layout_boot', None) is None:
        from .suites import recover_after_boot
        t = time.time()
        con.send('restart')
        con.wait_for(lambda x: '"event":"bootup"' in x, 90)
        recover_after_boot(con, frame)
        con.boots = [b for b in con.boots if b < t]  # asked for
        con.layout_boot = t
    boot = max(con.boots + [getattr(con, 'layout_boot', None) or 0])
    if not boot:
        return None
    first = worn = None
    for t, x in list(con.history):
        if t < boot:
            continue
        if (m := LAYOUT_SCENE_LOADED.match(x)):
            if first is not None:
                break  # the next scene: nothing beside the first
            first = m.group(1)
        elif first is not None and (m := LAYOUT_LOADED.match(x)):
            worn = m.group(1)
            break
    if not worn:
        return None
    scene = con.usb_api_json(f'scene-get {first}', 60)
    if not scene:  # whose layout it is, nobody said: never a choice made up
        return None
    own = (scene.get('layout') or {}).get('sceneId')
    return worn if worn != own else None


def set_frame_layout(con, frame, layout):
    """The choice, and the restart it takes (fos_console.c `set_layout_choice`)."""
    from .suites import recover_after_boot
    con.command(f'set layout {layout}', 1.5)
    t = time.time()
    con.send('restart')
    con.wait_for(lambda x: '"event":"bootup"' in x, 90)
    recover_after_boot(con, frame)
    con.boots = [b for b in con.boots if b < t]  # asked for


def isolate(con, frame, backend_url: str, layout=None):
    _journal_set(frame['port'], {'backend': backend_url, 'module': frame.get('module'), 'frame_id': frame.get('frame_id'),
                                 'scenes': [], 'layout': layout, 'since': time.strftime('%Y-%m-%dT%H:%M:%S')})
    if layout:
        # Each scene's own, never `none`: that is no layout around anything, and
        # the layouts suite's scenes were drawn without theirs (2026-12-15).
        set_frame_layout(con, frame, '-')
    if backend_url:
        con.command(f'set backend {ISOLATED_BACKEND}', 1.5)


def note_layout(frame, layout):
    """A choice found only once the suite ran (`none`, which no log line says:
    the layouts suite's scene came up without its layout): what `restore`
    puts back, a killed run's too."""
    with _LOCK:
        j = _journal()
        if frame['port'] in j:
            j[frame['port']]['layout'] = layout
            _write_journal(j)


def note_scene(frame, sid):
    with _LOCK:
        j = _journal()
        if frame['port'] in j and sid not in j[frame['port']]['scenes']:
            j[frame['port']]['scenes'].append(sid)
            _write_journal(j)


def restore(con, frame, entry=None):
    """Delete the benchmark scenes and point the board back at its backend.
    Every benchmark scene id is deleted, journaled or not (a delete of a scene
    the board does not hold is refused, nothing more)."""
    with _LOCK:
        entry = entry or _journal().get(frame['port'])
    if not entry:
        return None
    if getattr(con, 'linux', False):
        # A Linux frame (linux.py): its uploaded scenes as they were, the
        # file put back and the runtime restarted. It was never pointed away
        # from its backend (no console `set backend` there).
        con.restore_uploads()
        _journal_set(frame['port'], None)
        return entry
    ids = list(dict.fromkeys((entry.get('scenes') or []) + [s['id'] for s in scenes_for({'lcd': True})]))
    listed = con.usb_api_json('scene-list', 60) or {}
    held = {s.get('id') for s in listed.get('scenes') or []}
    for sid in ids:
        if not held or sid in held:
            con.usb_api(f'scene-delete {sid}', 30)
    if entry.get('backend'):
        con.command(f"set backend {entry['backend']}", 1.5)
    if entry.get('layout'):
        set_frame_layout(con, frame, entry['layout'])
    _journal_set(frame['port'], None)
    return entry


def restore_all(consoles_for, only=None):
    """`bench.py restore` / the start of a run: put back what a killed run left.
    `consoles_for(port)` gives a Console. Only a port whose board names the
    same module answers is restored (ports move between sessions)."""
    done = []
    for port, entry in list(_journal().items()):
        if only is not None and port not in only:
            continue
        try:
            con = consoles_for(port)
        except Exception as exc:  # the port is gone
            done.append((port, f'not restored: {exc}'))
            continue
        st = con.usb_api_json('status', 20) or {}
        module = (st.get('board') or {}).get('module')
        if getattr(con, 'linux', False):
            con.restore_uploads()
            _journal_set(port, None)
            done.append((port, 'put its uploaded scenes back and restarted the runtime'))
            continue
        if entry.get('module') and module != entry['module']:
            done.append((port, f"not restored: the board there is {module}, the journal's is {entry['module']}"))
            continue
        restore(con, {'port': port}, entry)
        done.append((port, f"restored backend {entry.get('backend')} and deleted {len(entry.get('scenes') or [])} scene(s)"))
    return done


# ------------------------------------------------------------- helpers
HEAP_LINE = re.compile(r'(?:total=(\d+) )?free=(\d+) largest=(\d+) min_ever_free=(\d+)')


def heapinfo(con) -> dict:
    """`heapinfo` (every firmware since #313): free / largest / min-ever-free
    of internal RAM and PSRAM."""
    out, section = {}, None
    for line in con.command('heapinfo', 3):
        if line.startswith('---'):
            low = line.lower()
            # `--- internal (MALLOC_CAP_INTERNAL)`, `--- internal as malloc() sees it (...)`, `--- psram (...)`
            section = ('internal_malloc' if 'as malloc' in low else 'psram' if low.startswith('--- psram')
                       else 'internal' if low.startswith('--- internal') else None)
            continue
        m = HEAP_LINE.search(line)
        if m and section and section not in out:
            out[section] = {'total': int(m.group(1)) if m.group(1) else None, 'free': int(m.group(2)),
                            'largest': int(m.group(3)), 'min_ever_free': int(m.group(4))}
    return out


def _render_entry(w, t_cmd, t_done):
    r = w['renders'][-1] if w['renders'] else {}
    ev = w['events_done'][-1] if w['events_done'] else {}
    return {'wall_ms': round((t_done - t_cmd) * 1000) if t_done else None,
            'done_ms': w['done'][-1]['ms'] if w['done'] else None,
            'render_ms': r.get('ms'), 'pack_ms': r.get('pack_ms') if not r.get('in_place') else 0,
            'in_place': r.get('in_place'), 'probe': r.get('probe') or {},
            'freePsram': ev.get('freePsram'), 'freeHeap': ev.get('freeHeap'),
            'refresh': [d.get('refresh') for d in w['device']][-1:] or None,
            'bench': [{k: v for k, v in b.items() if k != 't'} for b in w['bench']]}


# ------------------------------------------------------------- scrolling
def finger(con, y0, y1, seconds, x=0.5):
    """A finger down at `y0`, moved to `y1` over `seconds` and lifted (wire
    coordinates, fractions of the picture, as `tap`), its moves paced by the
    clock: the console's pointer events, which every runtime takes, with a
    touch panel or without."""
    wx = int(32767 * x)

    def at(y):
        return int(32767 * y)
    con.send('event pointerDown {"x":%d,"y":%d,"pointerId":1,"pointerType":"touch","button":0,"buttons":1}'
             % (wx, at(y0)))
    steps = max(2, round(seconds / FINGER_STEP_S))
    t0 = time.time()
    for i in range(1, steps + 1):
        time.sleep(max(0.0, t0 + seconds * i / steps - time.time()))
        con.send('event pointerMove {"x":%d,"y":%d,"pointerId":1,"pointerType":"touch","buttons":1}'
                 % (wx, at(y0 + (y1 - y0) * i / steps)))
    con.send('event pointerUp {"x":%d,"y":%d,"pointerId":1,"pointerType":"touch","button":0,"buttons":0}'
             % (wx, at(y1)))


def touch_drag(con, frame):
    """A finger through the board's own touch task where it has one (`touch
    drag`, firmware 2026.11.16 and later), as the glass's reports come: in
    panel pixels, the picture's vertical turned the way the frame hangs, as
    the input suite's edge swipes. None where it has none (no touch, a Linux
    frame, one over the network, a panel boards.json does not size)."""
    from .suites import _console_rotate, panel_size
    if not frame.get('touch') or frame.get('linux') or frame.get('network'):
        return None
    size = panel_size(frame.get('display'))
    rotate = _console_rotate(con)
    if not size or rotate not in (0, 90, 180, 270):
        return None
    w, h = size

    def at(fy):  # a point down the middle of the picture, `fy` of its height
        return {0: (w // 2, round(fy * (h - 1))), 90: (round((1 - fy) * (w - 1)), h // 2),
                180: (w // 2, round((1 - fy) * (h - 1))), 270: (round(fy * (w - 1)), h // 2)}[rotate]

    def drag(y0, y1, seconds):
        con.send('touch drag %d %d %d %d %d' % (*at(y0), *at(y1), round(seconds * 1000)))
    return drag


def gesture_summary(w: dict) -> dict:
    """A gesture's pictures from what the console said while it ran (a
    `summarize`): on an ESP32 the picture logged at the start of a burst and
    the `render:burst` line that sums the rest up (fos_animation.h): how many,
    the average and the longest picture, and the frame rate of the longest
    burst (a flick's glide is one burst with its drag). A Linux runtime logs
    a gesture's first two pictures and pauses its log; it sums the rest up in
    a `render:animation` line when the glide ends, or (up to 2026.12.3) the
    console says the two's period as one (linux.py): those."""
    glides = [a for a in w.get('animation') or [] if a.get('status') == 'stop' and a.get('frames')]
    kept = [{k: b.get(k) for k in ('frames', 'seconds', 'fps', 'avgMs', 'maxMs')} for b in (w.get('burst') or []) + glides]
    logged = [d['ms'] for d in w.get('done') or [] if d.get('ms') is not None]
    frames = sum(b.get('frames') or 0 for b in kept) + len(logged)
    total = sum((b.get('avgMs') or 0) * (b.get('frames') or 0) for b in kept) + sum(logged)
    main = max(kept, key=lambda b: b.get('frames') or 0, default=None)
    fps = [a.get('fps') for a in w.get('animation') or [] if a.get('fps')]
    return {'bursts': kept, 'logged': logged, 'frames': frames,
            'avg_ms': round(total / frames) if frames else None,
            'max_ms': max([b.get('maxMs') or 0 for b in kept] + logged) if frames else None,
            'fps': main.get('fps') if main else (max(fps) if fps else None)}


def scroll_gestures(con, frame) -> dict:
    """Each of SCROLL_GESTURES on what the panel shows, followed until its
    pictures stop. Timed by the `render:burst` lines the firmware sums a
    burst's pictures up in. A Linux runtime prints none: it logs two fast
    pictures and pauses its render log for ten seconds (runner.nim
    `render:pause`), so each gesture there waits that out first and is timed
    by those two."""
    from .suites import settle_renders
    out = {}
    touch = touch_drag(con, frame)

    def once(y0, y1, seconds):
        settle_renders(con)  # quiet first: the gesture's pictures are its own burst
        if getattr(con, 'linux', False):
            con.idle(10.5)
        con.drain()
        (touch or (lambda a, b, s: finger(con, a, b, s)))(y0, y1, seconds)
        # A flick glides on for a second or two after the lift, and a burst
        # is summed up a second after its last picture: one still drawing
        # when the wait ends (slow pictures) has its line to come.
        got = con.idle(seconds + 3)
        for _ in range(0 if getattr(con, 'linux', False) else 4):
            said = [x for _, x in got if x.startswith('render #') or '"event":"render:burst"' in x]
            if not said or '"event":"render:burst"' in said[-1]:
                break
            _, _, more = con.wait_for(lambda x: '"event":"render:burst"' in x, 6)
            got += more
            if not any('"event":"render:burst"' in x for _, x in more):
                break
        return got
    for name, y0, y1, seconds in SCROLL_GESTURES:
        got = once(y0, y1, seconds)
        if touch and not any(x.startswith('touch drag: started') for _, x in got):
            touch = None  # a release without `touch drag`: the pointer events, from here on
            got = once(y0, y1, seconds)
        out[name] = {**gesture_summary(summarize(got)), 'via': 'touch' if touch else 'events'}
    return out


def switcher_gestures(con, frame) -> dict:
    """The scene switcher (every runtime's) opened over the scroll benchmark
    and scrolled by the same gestures, then closed. Its tiles are the frame's
    own scenes and the benchmark's, so it compares a board with itself."""
    from .suites import render_timeout, scene_list, settle_renders, wait_render
    scenes = len([s for s in scene_list(con) if not s.get('isLayout')])
    con.drain()
    con.send('event sceneSwitcher')
    # Opened when its first picture is drawn: a render of its own, or a
    # burst's quiet frame that only the `render:burst` line counts.
    t, _, _ = con.wait_for(lambda x: (x.startswith('render #') and ' done in ' in x) or
                           '"event":"render:burst"' in x, render_timeout(frame))
    out = {'scenes': scenes, 'opened': bool(t)}
    if t:
        out['gestures'] = scroll_gestures(con, frame)
    settle_renders(con)
    con.drain()
    con.send('event sceneSwitcher')  # the same command again goes back
    wait_render(con, render_timeout(frame))
    return out


# ------------------------------------------------------------- the suite
def suite_benchmark(ctx, frame):
    """The benchmark scenes, each switched to (cold) and rendered `ctx.bench_n`
    times (warm), a tap on the UI on a touch board, the animation's frame rate
    and a long page and the scene switcher scrolled by a finger on a fast
    panel, and the memory afterwards. Console only: no backend."""
    from .suites import (SLOW_PANEL_S, incidents_since, issue, recover_after_boot, render_timeout, status,
                         switch_scene, requested_render, tap, wait_render)
    if frame['kind'] != 'local':
        return {'skipped': 'rendered by its plane: see the thin suite', 'issues': []}
    con = ctx.console(frame)
    t_suite = time.time()
    issues, results = [], {}
    st = status(con)
    cfg = st.get('config') or {}
    before = (st.get('scenes') or {}).get('currentSceneId')
    backend_url = cfg.get('backendUrl') or frame.get('backend_url') or ''
    if backend_url == ISOLATED_BACKEND:  # a killed run's: the journal has the real one
        backend_url = (_journal().get(frame['port']) or {}).get('backend') or frame.get('backend_url') or ''
    debug_was = next((l.split()[-1] for l in con.command('status', 2.5) if l.startswith('debug:')), None)
    n = getattr(ctx, 'bench_n', 5) if not ctx.quick else 2
    slow = frame.get('refresh_s', 0) >= SLOW_PANEL_S
    # Whether the last render left the panel refreshing. On a slow panel the
    # next switch waits for that refresh (a 13.3" Spectra on 8 MB draws its
    # next picture in the canvas the refresh still reads), so it is let finish
    # before a cold switch is timed: the E1004's `ui` switch took 28 s on main
    # and 5.6 s on 2026.11.14, all of it the raster benchmark's last refresh,
    # which main makes because its interpreter (and the benchmark's moving
    # picture) now lives across renders (the hardware bench, 2026-11-25).
    refreshing = False
    try:
        # Journaled either way, so a killed run's scenes are deleted.
        # A board over the network is never pointed away: its lines are its
        # backend's (network.py).
        layout = frame_layout(con, before, frame)
        if layout:
            issues.append(issue('note', 'frame_layout', 'benchmark',
                                f'the frame wears {layout} around every scene: taken off for the benchmark, and put back after'))
            t_suite = None  # its restart, asked for
        isolate(con, frame, backend_url if getattr(ctx, 'isolate', True) and not frame.get('network') else None, layout)
        t_suite = t_suite or time.time()
        if debug_was == '1':
            # The probe split is not on every firmware's render line: time
            # every board without it, as it ships.
            con.command('set debug 0', 1.5)
        def read_memory():
            results['heap'] = heapinfo(con)
            results['memory'] = status(con).get('memory') or {}
        for scene in scenes_for(frame):
            key = scene['id'].split('-')[2]
            if key == 'scroll':
                # The memory the scores read is what the other benchmarks
                # left (SCORES.md): read before the long page and the switcher.
                read_memory()
                if 'anim' in results:
                    # The animation still runs, and every frame is a line on
                    # a 115200-baud console: the scroll scene put into that
                    # arrived garbled twice on the Advance 7.0" (2026-12-11).
                    # A still benchmark scene shows while it goes over.
                    still = next(s for s in scenes_for(frame) if s['id'].split('-')[2] == 'base')
                    switch_scene(con, frame, still['id'], still['name'])
                    con.idle(1)
            payload = json.dumps(scene, separators=(',', ':')).encode()
            ok, line = con.put_bytes(f'scene-put {len(payload)}', payload, 120)
            if not ok:
                # A long payload can lose a few bytes on the way (the Sticky's
                # USB on 2026.11.11: 119021 of 119048): once more.
                con.idle(2)
                ok, line = con.put_bytes(f'scene-put {len(payload)}', payload, 120)
            if not ok:
                issues.append(issue('fail', 'bench_put', scene['name'], line[:200]))
                continue
            note_scene(frame, scene['id'])
            entry = {'id': scene['id'], 'bytes': len(payload)}
            if slow and refreshing:
                con.idle(frame.get('refresh_s', 0))
            t0 = time.time()
            ok, t_cmd, t_done, line, w = switch_scene(con, frame, scene['id'], scene['name'])
            entry['cold'] = {**_render_entry(w, t_cmd, t_done), 'ok': ok}
            refreshing = (entry['cold'].get('refresh') or [None])[-1] == 'update'
            if not ok:
                issues.append(issue('fail', 'bench_switch', scene['name'], (line or 'no render within timeout')[:200]))
                results[key] = entry
                continue
            if key == 'anim':
                # The board sums up its animation every ten seconds or so
                # (fos_animation.c) and the first one holds the start: watch
                # until the third, 35 s at most.
                con.drain()
                got = []
                end = time.time() + 35
                while time.time() < end:
                    got += con.idle(1)
                    if len([1 for _, x in got if '"render:animation"' in x and '"running"' in x]) >= 3:
                        break
                wa = summarize(got)
                running = [a for a in wa['animation'] if a.get('status') == 'running']
                anim = running[1:] if len(running) > 1 else running
                entry['animation'] = [{k: a.get(k) for k in ('frames', 'fps', 'avgMs', 'maxMs', 'periodMs', 'seconds')} for a in anim]
                entry['fps'] = stats([a.get('fps') for a in anim])
            elif key == 'scroll':
                # A finger instead of `render`: the scroll repaint (a box's
                # pixels moved, the look that finds the move, the strip
                # drawn), then the scene switcher's list the same way.
                entry['gestures'] = scroll_gestures(con, frame)
                results['switcher'] = switcher_gestures(con, frame)
                if not any(g['frames'] for g in entry['gestures'].values()):
                    issues.append(issue('fail', 'bench_scroll', scene['name'], 'no gesture drew a picture'))
            else:
                # A scene whose picture changes each render costs a refresh on
                # e-paper: three, not five, on a 30 s panel.
                reps = min(n, 3) if slow and key in ('raster', 'ui') else n
                warm = []
                for _ in range(reps):
                    con.drain()
                    t = time.time()
                    con.send('render')
                    t_done, line, w = requested_render(con, frame, render_timeout(frame))
                    warm.append(_render_entry(w, t, t_done))
                    refreshing = (warm[-1].get('refresh') or [None])[-1] == 'update'
                    if not t_done:
                        issues.append(issue('fail', 'bench_render', scene['name'], 'a `render` produced no render within the timeout'))
                        break
                entry['warm'] = warm
                entry['render_ms'] = stats([x['render_ms'] for x in warm])
                entry['pack_ms'] = stats([x['pack_ms'] for x in warm])
                entry['done_ms'] = stats([x['done_ms'] for x in warm])
                if key == 'cpu':
                    lines = [b for x in warm for b in x['bench'] if b.get('bench') == 'cpu']
                    entry['cpu'] = {part: stats([b.get(part) for b in lines]) for part in ('int', 'float', 'json', 'str')}
                    checks = {b.get('check') for b in lines}
                    entry['check'] = sorted(c for c in checks if c is not None)
                    if not lines:
                        issues.append(issue('fail', 'bench_cpu_log', scene['name'], "the CPU scene's own timing line never reached the console"))
                    elif len(checks) > 1:
                        issues.append(issue('fail', 'bench_cpu_check', scene['name'], f'the workload gave different answers: {sorted(checks)}'))
            if key == 'ui' and frame.get('touch'):
                taps = []
                for x_frac in (0.3, 0.5, 0.7):
                    con.drain()
                    tt = time.time()
                    tap(con, frame, x_frac, 0.55)
                    got = con.idle(4 if frame.get('lcd') else 3 + frame.get('refresh_s', 4))
                    wt = summarize(got)
                    open_renders = {r['n'] for r in wt['started']} - {d['n'] for d in wt['done']} - {f['n'] for f in wt['failed']}
                    if open_renders:
                        _, _, more = wait_render(con, render_timeout(frame))
                        wt = summarize(got + more)
                    first = min([d['t'] for d in wt['done']] + [b['t'] for b in wt['burst']], default=None)
                    taps.append(round((first - tt) * 1000) if first else None)
                entry['taps'] = taps
                entry['tap_ms'] = stats(taps)
                if not any(taps):
                    issues.append(issue('fail', 'bench_tap', scene['name'], 'no tap on the UI produced a render'))
            new = incidents_since(con, t0, f"bench {scene['name']}")
            issues += new
            if any(i['kind'] in ('reboot', 'ota_mid_run') for i in new):
                recover_after_boot(con, frame)
            results[key] = entry
        if 'heap' not in results:
            read_memory()
    finally:
        if before:
            con.send(f'scene {before}')
            wait_render(con, render_timeout(frame))
        restore(con, frame)
        if debug_was == '1':
            con.command('set debug 1', 1.5)
    # The lowest free PSRAM any benchmark render left.
    lows = [x.get('freePsram') for k, e in results.items() if isinstance(e, dict) and k != 'scroll'  # after the memory read
            for x in (e.get('warm') or []) + ([e['cold']] if e.get('cold') else []) if x.get('freePsram')]
    results['psram_low'] = min(lows) if lows else None
    issues += [i for i in incidents_since(con, t_suite, 'bench restore') if i['kind'] in ('reboot', 'ota_mid_run')
               and not any(j['detail'] == i['detail'] for j in issues)]
    return {'benchmark': results, 'workload': WORKLOAD, 'n': n, 'issues': issues}
