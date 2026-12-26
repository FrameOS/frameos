"""The `layouts` suite: a scene inside a layout, where the render task's stack is deepest.

A layout draws its scene from inside its own render, so the scene starts 5 KB
further down the stack than alone, and a split's panel in a layout another few
KB. What has to fit there is QuickJS compiling an app, a few hundred bytes a
level of nested JSX. The Agenda sample in the Pocket apps layout was 16
bytes inside the limit on 2026.12.2 and 144 over on 2026.12.3: the frame showed
"SyntaxError: stack overflow" where its calendar was, and no suite had put one
of the bigger samples in a layout (a user's frame, 2026-12-14).

Console only: the scenes go on over USB under ids of their own and come off
again, the frame's own are not touched.
"""
from __future__ import annotations

import importlib
import json
import os
import re
import sys
import time

from .parse import event

LAYOUT = 'layout-reterminal-sticky'
# The samples whose app compiles deepest of those that draw with no network and
# no key: the deepest of all 224 apps in the repo, and the fourth (2026-12-14).
AGENDA, OTHER = 'agenda-list', 'word-guess'
PREFIX = 'frame-bench-layouts'
STACK_FREE = re.compile(r'"renderStackFreeBytes":(\d+)')
# What the store keeps spare beside a put, for what SPIFFS keeps to itself
# (fos_scenes.c STORE_ROOM_SPARE): its `store_has_room` asks for this and an
# eighth more than the bytes.
STORE_ROOM_SPARE = 64 * 1024


def free_room(con) -> int | None:
    """What /state has that is not allocated, by the store's own count
    (`scene-list`'s storage: stateTotalBytes less stateUsedBytes), or None
    where the board does not say (a Linux frame, a network board)."""
    storage = (con.usb_api_json('scene-list', 60) or {}).get('storage') or {}
    total, used = storage.get('stateTotalBytes'), storage.get('stateUsedBytes')
    if isinstance(total, int) and isinstance(used, int):
        return max(0, total - used)
    return None


def takes(free: int | None, n: int) -> bool:
    """Whether /state takes `n` more bytes by the rule the store itself goes
    by (fos_scenes.c `store_has_room`). A board that says nothing takes it."""
    return free is None or free >= n + n // 8 + STORE_ROOM_SPARE


def payload(scene: dict) -> bytes:
    return json.dumps(scene, separators=(',', ':')).encode()


def plain() -> dict:
    """A scene of no layout: shown between the suite's scenes, nothing of a
    layout goes along into the next one."""
    return {'id': f'{PREFIX}-plain', 'name': 'Bench: no layout',
            'settings': {'execution': 'interpreted', 'refreshInterval': 3600, 'backgroundColor': '#ffffff'},
            'fields': [], 'nodes': [{'id': 'render', 'type': 'event', 'position': {'x': 0, 'y': 0},
                                     'data': {'keyword': 'render'}}], 'edges': []}


def scene_errors(lines) -> list[str]:
    """The lines that say a scene's code failed: an app, a node, its program.
    The frame draws the message and the render ends `done in`, so a window of
    renders that all finished says nothing of it."""
    out = []
    for text in lines:
        ev = event(text)
        name = str((ev or {}).get('event', ''))
        if name.startswith(('error:', 'interpreter:')) and 'error' in name.lower():
            out.append(text)
    return out


def as_graph(scene: dict) -> dict:
    """A sample that is one app, as the graph a frame from before 2026.12.3 was
    given and still holds (docs/scene-apps.md), by the backend's own code for
    it. A graph runs its app from inside its program, a few KB further down the
    stack: the samples as they are now drew the reported Agenda on the very
    release that failed on it (2026-12-15)."""
    backend = os.path.join(os.path.dirname(__file__), '..', '..', '..', 'backend')
    sys.path.insert(0, backend)
    try:
        lowered = importlib.import_module('app.utils.scene_app').scenes_for_scene_app_runtime([scene], '2026.12.2')[0]
    finally:
        sys.path.remove(backend)
    assert lowered.get('nodes'), f"{scene.get('id')} is no graph"
    return lowered


def scenes(sample) -> tuple[dict, list[dict]]:
    """The layout, and the scenes to show in it, shallowest first, all graphs.
    `sample(id)` is a repo sample with its apps' files in it."""
    def named(scene_id, key, name):
        return {**as_graph(sample(scene_id)), 'id': f'{PREFIX}-{key}', 'name': name}

    layout = named(LAYOUT, 'layout', 'Bench: layout')
    wears = {'layout': {'sceneId': layout['id'], 'state': {}}}
    agenda = {**named(AGENDA, 'agenda', 'Bench: agenda in a layout'), **wears}
    other = {**named(OTHER, 'other', 'Bench: word guess in a layout'), **wears}

    def edge(source, handle, target, n):
        return {'id': f'e{n}', 'source': source, 'sourceHandle': handle, 'target': target, 'targetHandle': 'prev',
                'type': 'appNodeEdge'}

    def node(nid, kind, data):
        return {'id': nid, 'type': kind, 'position': {'x': 0, 'y': 0}, 'data': data}

    # Deeper than either: the same two as panels of a split in the layout.
    split = {
        'id': f'{PREFIX}-split', 'name': 'Bench: split in a layout',
        'settings': {'execution': 'interpreted', 'refreshInterval': 3600, 'backgroundColor': '#ffffff',
                     'category': 'Demos & examples'},
        'fields': [],
        'nodes': [node('render', 'event', {'keyword': 'render'}),
                  node('split', 'app', {'keyword': 'render/split', 'config': {'rows': '1', 'columns': '2'}}),
                  node('left', 'scene', {'keyword': agenda['id'], 'config': {}}),
                  node('right', 'scene', {'keyword': other['id'], 'config': {}})],
        'edges': [edge('render', 'next', 'split', 1),
                  edge('split', 'field/render_functions[1][1]', 'left', 2),
                  edge('split', 'field/render_functions[1][2]', 'right', 3)],
        **wears,
    }
    return layout, [agenda, other, split]


def leave_desktop(con, frame, shown, put) -> bool:
    """A scene in a window wears no layout of its own, and the layout a scene
    wears goes along into the next one (docs/scene-layouts.md "Windows"): from
    a scene on a desktop, the suite's scenes open as its windows. A restart
    carries nothing, so a scene of no layout, shown and the board restarted,
    is the way out. The SenseCAP sat on Home and its own Windows 98, and the
    agenda was "drawn without its layout" (2026-12-18); a full run came to
    the suite from Scene store, which wears none."""
    from .suites import recover_after_boot, wait_render
    scene = con.usb_api_json(f'scene-get {shown}', 60) if shown else None
    if not (scene or {}).get('layout'):
        return False
    if not put(plain()):
        return False
    con.send(f'scene {plain()["id"]}')
    wait_render(con, 30)
    t = time.time()
    con.send('restart')
    con.wait_for(lambda x: '"event":"bootup"' in x, 90)
    recover_after_boot(con, frame)
    con.boots = [b for b in con.boots if b < t]  # asked for
    return True


def suite_layouts(ctx, frame):
    """The deepest samples in a layout, and in a split in a layout: each drawn,
    none with an error on the panel."""
    from .benchmarks import (ISOLATED_BACKEND, _journal, frame_layout, isolate, note_layout, note_scene, restore,
                             set_frame_layout)
    from .suites import (_sample_scene, incidents_since, issue, recover_after_boot, render_timeout, samples_root,
                         status, switch_scene, wait_render)
    if frame['kind'] != 'local':
        return {'skipped': 'rendered by its plane: no stack of its own', 'issues': []}
    con = ctx.console(frame)
    layout, wrapped = scenes(lambda sid: _sample_scene(samples_root(), sid))
    st = status(con)
    before = (st.get('scenes') or {}).get('currentSceneId')
    backend_url = (st.get('config') or {}).get('backendUrl') or frame.get('backend_url') or ''
    if backend_url == ISOLATED_BACKEND:  # a killed run's: the journal has the real one
        backend_url = (_journal().get(frame['port']) or {}).get('backend') or frame.get('backend_url') or ''
    issues, results = [], []
    # The frame's own choice of `none` (its frame page's Layout; `set layout
    # none`) takes every scene's layout away, and nothing says so: no status,
    # and no line at the boot, where a chosen layout shows by being worn. A
    # board's own console alone can change it.
    asks_choice = not getattr(con, 'linux', False) and not getattr(con, 'network', False)
    chosen = None

    def wears(since):
        return any('initInterpretedDone' in x and layout['id'] in x for x in con.history_since(since))

    def put(scene):
        sent = payload(scene)
        for _ in range(2):  # a long payload can lose a few bytes on the way
            ok, line = con.put_bytes(f'scene-put {len(sent)}', sent, 120)
            if ok:
                note_scene(frame, scene['id'])
                return True
            con.idle(2)
        issues.append(issue('fail', 'layouts_put', scene['name'], (line or '')[:200]))
        return False

    try:
        # A layout chosen on the frame goes around every scene in place of the
        # scene's own: off for the suite, and put back after.
        chosen = frame_layout(con, before, frame)
        isolate(con, frame, backend_url if getattr(ctx, 'isolate', True) and not frame.get('network') else None, chosen)
        if put(layout):
            plain_on = leave_desktop(con, frame, before, put)
            todo = wrapped[:1] if ctx.quick else wrapped
            # The split shows the other two, so all three are on the board at
            # once: 130 KB, which a SenseCAP's 1 MB /state holding its own 24
            # scenes (734 KB) has no room for (2026-12-18). Where they do not
            # fit together, each goes on alone, from a scene of no layout, and
            # comes off again; the split is said to want the room, which is
            # the board's, not the firmware's failing.
            state_free = free_room(con)
            alone = not takes(state_free, sum(len(payload(s)) for s in todo))
            for i, scene in enumerate(todo):
                where, t0 = scene['name'], time.time()
                if alone:
                    split = any(n['type'] == 'scene' for n in scene['nodes'])
                    need = sum(len(payload(s)) for s in todo) if split else len(payload(scene))
                    room = state_free if split else free_room(con)
                    for _ in range(5 if not split else 0):  # the one before it, swept behind
                        if takes(room, need):
                            break
                        con.idle(2)
                        room = free_room(con)
                    if split or not takes(room, need):
                        shows = ' with the two scenes it shows' if split else ''
                        issues.append(issue('note', 'layouts_no_room', where,
                                            f'not put on: {need // 1024} KB{shows}, '
                                            f'{(need + need // 8 + STORE_ROOM_SPARE) // 1024} KB with what the '
                                            f'store keeps spare, and /state has {(room or 0) // 1024} KB free '
                                            f"beside the board's own scenes"))
                        continue
                if not put(scene):
                    continue
                ok, t_cmd, t_done, line, w = switch_scene(con, frame, scene['id'], scene['name'])
                con.idle(2)
                worn_since = t0
                if not results and ok and asks_choice and chosen is None and not wears(t0):
                    # The layout is on the board and its scene came up without
                    # it: the frame's choice is `none` (a choice of a layout
                    # would have shown at the boot, and one of a layout the
                    # board does not hold counts for nothing). Each scene's own
                    # for the suite, and `none` put back after: the 4.2" was
                    # left on it by a session's clean-up, and the release bench
                    # read a firmware that lost its layouts (2026-12-26).
                    chosen = 'none'
                    note_layout(frame, chosen)
                    # Worn since the choice went: the board starts again on the
                    # scene it showed, which puts its layout on at that boot,
                    # and the switch back from a scene of none takes that same
                    # instance (single_scene_host.nim `takeParkedLayout`),
                    # which starts nothing the log shows. Asked only of the
                    # switch, the 4.2" still read as a layout not worn.
                    worn_since = time.time()
                    set_frame_layout(con, frame, '-')
                    plain_on = plain_on or put(plain())
                    if plain_on:
                        con.send(f'scene {plain()["id"]}')
                        wait_render(con, render_timeout(frame))
                    t0 = time.time()
                    ok, t_cmd, t_done, line, w = switch_scene(con, frame, scene['id'], scene['name'])
                    con.idle(2)
                    if wears(worn_since):
                        issues.append(issue('note', 'frame_layout_none', where,
                                            "the frame's own layout choice was none, so no scene wore its layout: "
                                            "each scene's own for the suite, and none put back after"))
                    else:
                        # Not the choice, then: nothing to put back, and the
                        # scene's failure is said below.
                        chosen = None
                        note_layout(frame, None)
                said = con.history_since(t_cmd)
                free = [int(m.group(1)) for x in said if (m := STACK_FREE.search(x))]
                errors = scene_errors(said)
                results.append({'scene': where, 'ok': ok and not errors,
                                'done_ms': w['done'][-1]['ms'] if w['done'] else None,
                                # The least since the board's boot, so the first scene's is its own.
                                'render_stack_free': min(free, default=None), 'errors': [x[:300] for x in errors[:3]]})
                if not ok:
                    issues.append(issue('fail', 'layouts_switch', where, (line or 'no render within timeout')[:200]))
                if (len(results) == 1 or alone) and not wears(worn_since):
                    # Drawn without it, the scenes test nothing. The first one
                    # starts it; the next ones wear the same instance. Since
                    # before the put: a Linux frame shows what is uploaded to
                    # it, so the layout has started by the switch (2026-12-17).
                    issues.append(issue('fail', 'layouts_not_worn', where, 'the scene was drawn without its layout'))
                new = incidents_since(con, t0, where)
                issues += new
                # A stack overflow and an out of memory are incidents already.
                issues += [issue('fail', 'scene_error', where, text[:300]) for text in errors[:1]
                           if not any(i['detail'] == text for i in new)]
                if any(i['kind'] in ('reboot', 'ota_mid_run') for i in new):
                    recover_after_boot(con, frame)
                if alone and i + 1 < len(todo):
                    # Away to a scene of no layout, and this one off: its room
                    # is the next one's.
                    plain_on = plain_on or put(plain())
                    if plain_on:
                        con.send(f'scene {plain()["id"]}')
                        wait_render(con, render_timeout(frame))
                    con.usb_api(f'scene-delete {scene["id"]}', 30)
    finally:
        if before:
            con.send(f'scene {before}')
            wait_render(con, render_timeout(frame))
        restore(con, frame)
    return {'layouts': results, 'issues': issues}
