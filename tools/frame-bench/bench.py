#!/usr/bin/env python3
"""FrameOS hardware bench: every frame on this machine's USB, every suite.

    tools/frame-bench/bench.py discover                 # which frames are attached
    tools/frame-bench/bench.py run                      # default suites on every frame, in parallel
    tools/frame-bench/bench.py run --frames sensecap --suites scenes,soak
    tools/frame-bench/bench.py run --quick              # a few scenes each: a smoke test
    tools/frame-bench/bench.py report <run-dir> [--baseline <older-run-dir>]
    tools/frame-bench/bench.py import [<run-dir> ...]     # run dirs -> ../frameos-benchmarks/data/*.jsonl
    tools/frame-bench/bench.py sizes v2026.11.12 ...     # release image sizes -> images.jsonl
    tools/frame-bench/bench.py html                       # data -> ../frameos-benchmarks/index.html (scores, trends)
    tools/frame-bench/bench.py restore                    # undo a killed benchmark suite (backend, scenes, sleep)
    tools/frame-bench/bench.py ota                        # update the boards benched over the network

The boards are shared between agents: `run` books each board it benches
(tools/frame-bench/boards.py, ~/.frameos-bench/BOOKINGS.md) for as long as it
runs, never opens one someone else has booked, and waits for those (runs the
free ones meanwhile) unless `--skip-booked`. Pass `--who "<session> (...)"`
(or set $FRAMEOS_BENCH_WHO) so others know whom to ask.

A Linux frame (a Raspberry Pi) is benched over SSH, not USB: list it in
~/.frameos-bench/linux-frames.json (`["root@10.8.0.171"]`) or
$FRAMEOS_BENCH_SSH; `--linux-only` benches those alone (framebench/linux.py).

An ESP32 off the USB but on the frames' network (the reTerminal E1004) is
benched over the network: its backend frame id in
~/.frameos-bench/network-frames.json (`[6]`) or $FRAMEOS_BENCH_NET, its port
`net:<id>` (framebench/network.py). Every `run` includes it; one that sleeps
on battery has its sleep turned off before its suites and back after. Its
firmware is updated over the air (`ota`), never flashed.

Environment: FRAMEOS_BENCH_BACKEND (default http://localhost:8989),
FRAMEOS_BENCH_TOKEN (a backend API token), FRAMEOS_BENCH_HOST_IP (this
machine's address as the frames see it, for the offline suite).
Results go to ~/.frameos-bench/<timestamp>/ (report.md, issues.json,
run.json, a raw console log per frame); a finished run is also imported
into the FrameOS/frameos-benchmarks checkout beside this one
($FRAMEOS_BENCHMARKS to put it elsewhere; `--no-record` to skip). See
.claude/skills/frame-bench/SKILL.md and tools/frame-bench/SCORES.md.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import benchmarks, bookings, inventory, records, report  # noqa: E402
from framebench.backend import Backend  # noqa: E402
from framebench.suites import DEFAULT, SUITES, Ctx  # noqa: E402

LOCAL_ONLY = {'scenes', 'layouts', 'builtin', 'input', 'storm', 'soak', 'offline', 'desktop', 'reboot', 'benchmark'}

HOME = os.path.expanduser(os.environ.get('FRAMEOS_BENCH_HOME', '~/.frameos-bench'))
REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


def others_boards(who):
    """The boards someone other than `who` has booked, and the ports where
    inventory.json last saw them: discovery opens none of those."""
    held = {b for b, h in bookings.holders().items() if not bookings._same(h['holder'], who or '')}
    saved = os.path.join(HOME, 'inventory.json')
    seen = inventory.load(saved) if os.path.exists(saved) else []
    return held, {f['port'] for f in seen if bookings.key_of(f.get('module', '')) in held}


def save_inventory(found, linux_only=False):
    """inventory.json: what was found, and with `--linux-only` the USB boards
    as they were saved (none of their ports was opened)."""
    saved = os.path.join(HOME, 'inventory.json')
    kept = []
    if linux_only and os.path.exists(saved):
        kept = [f for f in inventory.load(saved) if not str(f.get('port', '')).startswith('ssh:')]
    inventory.save(saved, kept + found)


def cmd_discover(args):
    be = Backend()
    held, skip = others_boards(os.environ.get('FRAMEOS_BENCH_WHO'))
    if held:
        print('booked by someone else, not asked: ' + ', '.join(sorted(held)))
    frames = inventory.discover(be if be.token else None, skip_ports=skip, serial=not args.linux_only)
    save_inventory(frames, args.linux_only)
    for f in frames:
        print(f"{f['port']:14} frame {str(f.get('frame_id')):>3}  {f.get('name', '')[:24]:24} {f['module'][:28]:28} "
              f"{f['display']:20} {f['kind']:5} fw {f.get('version')}  {f.get('ip')}")
    if not frames:
        print('no frames answered on any serial port')
    return frames


def pick(frames, wanted):
    if not wanted:
        return frames
    keys = [w.lower() for w in wanted.split(',')]
    return [f for f in frames if any(k in (f.get('name') or '').lower() or k in f['module'].lower()
                                     or k == f['port'] or k == str(f.get('frame_id')) for k in keys)]


# Every frame of a run is a thread, and each writes the run so far after each
# of its suites: what one thread adds to its frame's results, another may be
# writing out.
_RESULTS = threading.Lock()


def save_partial(out_dir, results):
    """The run so far, as run.partial.json: whole or not at all (a reader, or a
    kill, never finds half a file). It is a convenience, so it never ends a
    frame's run: the Advance 7.0" lost its last eight suites to a `dictionary
    changed size during iteration` out of this write (2026-12-26)."""
    path = os.path.join(out_dir, 'run.partial.json')
    try:
        with _RESULTS:
            # As text first: json.dump writes as it walks, in Python, and a
            # suite still running may change what its frame's entry shares
            # with it.
            for attempt in range(5):
                try:
                    text = json.dumps({'frames': results}, default=str)
                    break
                except RuntimeError:  # changed under the walk: again
                    if attempt == 4:
                        raise
                    time.sleep(0.05)
            tmp = f'{path}.{threading.get_ident()}.tmp'
            with open(tmp, 'w') as fh:
                fh.write(text)
            os.replace(tmp, path)
    except Exception as exc:  # the run goes on, and run.json is written at its end
        print(f'run.partial.json not written: {exc!r}', flush=True)


def note_console_loss(ctx, frame, res, results):
    """The frame's run closes with what its console lost on the way (console.py
    `loss`), as a suite of its own in the results: the count for every serial
    console, and a note when it is a lossy link's."""
    from framebench.console import loss
    try:
        lost = loss(ctx.console(frame))
    except Exception:
        return
    if lost is None:
        return
    with _RESULTS:
        res['suites']['console'] = {**lost, 'seconds': 0}
    kinds = {i['kind'] for i in lost['issues']}
    if 'console_loss' in kinds:
        print(f"[{frame.get('name')}] console: {lost['broken']} of {lost['event_lines']} JSON lines came broken", flush=True)
    if 'console_dropped' in kinds:
        print(f"[{frame.get('name')}] console: gone {lost['dropped']['times']} time(s), "
              f"{lost['dropped']['seconds']:.0f} s in all", flush=True)
    save_partial(ctx.out_dir, results)


def suites_for(asked, kind):
    """The suites of a frame's run, `status` always first: the records file a
    run by what the board said of itself. Without it a CrowPanel rotary with
    16 MB of flash was filed as the 8 MB one, a board of its own in the score
    table, and its firmware was the saved inventory's (2026-12-26)."""
    if not asked or asked == 'default':
        return list(DEFAULT.get(kind, ['status']))
    suites = asked.split(',')
    return suites if kind == 'pico' or 'status' in suites else ['status', *suites]


def run_frame(ctx, frame, suites, results, keep=None):
    res = {**{k: v for k, v in frame.items() if k != 'api_key'}, 'suites': {}}
    with _RESULTS:
        results.append(res)
    todo = [n for n in suites if n in SUITES and not (n in LOCAL_ONLY and frame['kind'] != 'local')]
    name = None
    try:
        if frame.get('network'):
            # A board over the network that sleeps answers nothing between its
            # wakes: its sleep off in the backend first, and back when the run
            # closes its console (network.py `prepare`).
            print(f"[{frame.get('name')}] sleep ...", flush=True)
            woken = ctx.console(frame).prepare()
            with _RESULTS:
                res['woken'] = woken
            print(f"[{frame.get('name')}] {woken}", flush=True)
        for name in todo:
            if keep:
                keep()  # the booking moves on with the run
            t = time.time()
            print(f"[{frame.get('name')}] {name} ...", flush=True)
            try:
                out = SUITES[name](ctx, frame)
            except Exception as exc:
                out = {'issues': [{'severity': 'fail', 'kind': 'bench_error', 'where': name,
                                   'detail': f'{exc!r}: {traceback.format_exc()[-600:]}'}]}
            out['seconds'] = round(time.time() - t, 1)
            said = out.get('status') if name == 'status' else None
            with _RESULTS:
                res['suites'][name] = out
                if isinstance(said, dict) and said.get('version'):
                    # The inventory may be from before this firmware.
                    res['version'] = said['version']
                    res['elf'] = (said.get('elfSha256') or said.get('binarySha256') or res.get('elf') or '')[:16]
            n = len(out.get('issues', []))
            print(f"[{frame.get('name')}] {name} done in {out['seconds']} s, {n} issue(s)", flush=True)
            save_partial(ctx.out_dir, results)
        note_console_loss(ctx, frame, res, results)
    except Exception as exc:
        # Not a suite's own failure (that is caught around it) but the run's
        # around it: the booking, the board's wake. A frame's thread that ends
        # here ran only some of its suites, and the report has to say so: a
        # run with fewer suites and no issue reads as a clean one.
        left = [n for n in todo if n not in res['suites']]
        issue = {'severity': 'fail', 'kind': 'bench_error', 'where': name or 'before the first suite',
                 'detail': f"the frame's run ended early, not run: {', '.join(left) or 'nothing'} "
                           f'({exc!r}: {traceback.format_exc()[-600:]})'}
        with _RESULTS:
            res['suites'].setdefault(left[0] if left else name or 'status', {}).setdefault('issues', []).append(issue)
        print(f"[{frame.get('name')}] ended early, not run: {', '.join(left) or 'nothing'}: {exc!r}", flush=True)
        save_partial(ctx.out_dir, results)


def booked_run(ctx, frame, suites, results, who, args, ports):
    """One frame of a run, booked for it (bookings.py): a board someone else
    holds is waited for (or left out with --skip-booked), found again on the
    ports once it is free, and released when the run is done with it."""
    key = frame.get('key') or bookings.key_of(frame.get('module', ''))
    name = frame.get('name') or key
    if not key:
        print(f'[{name}] not in boards.json: benched without a booking')
        return run_frame(ctx, frame, suites, results)
    what = f"bench.py run --suites {','.join(suites)} ({os.path.basename(REPO)})"
    say = lambda m: print(f'[{name}] {m}', flush=True)  # noqa: E731
    if args.skip_booked:
        done, refused = bookings.book([key], who, what, args.book_hours)
    else:
        done = bookings.wait_for([key], who, what, args.book_hours, timeout=args.wait_hours * 3600, say=say)
        refused = {} if done else bookings.holders([key])
    if not done:
        for b, h in refused.items():
            say(f"left out: booked by {h['holder']} until {h['until']} ({h['what']})")
        return
    try:
        if frame.get('waiting'):
            found = inventory.find(frame['module'], ctx.backend, exclude=set(ports))
            if not found:
                say('free now, but no port answers as it: left out')
                return
            frame = found
            ports.add(frame['port'])
            say(f"free now, on {frame['port']}")
        run_frame(ctx, frame, suites, results, keep=lambda: bookings.book([key], who, what, args.book_hours))
    finally:
        if not args.keep_booked:
            bookings.release([key], who)


def cmd_run(args):
    be = Backend()
    who = args.who or os.environ.get('FRAMEOS_BENCH_WHO') or f'bench-{os.getpid()}'
    if not (args.who or os.environ.get('FRAMEOS_BENCH_WHO')):
        print(f'booking as "{who}": pass --who "<session> (...)" so others know whom to ask')
    held, skip = others_boards(who)
    saved = os.path.join(HOME, 'inventory.json')
    if args.linux_only:
        # The Linux frames alone (linux.py): no USB port is opened.
        frames = inventory.discover(be if be.token else None, skip_ports=skip, serial=False)
        save_inventory(frames, linux_only=True)
    elif args.rediscover or not os.path.exists(saved) or held:
        frames = inventory.discover(be if be.token else None, skip_ports=skip)
        inventory.save(saved, frames + [f for f in (inventory.load(saved) if os.path.exists(saved) else [])
                                        if f.get('port') in skip])
    else:
        frames = inventory.load(saved)
        moved = inventory.still_there(pick(frames, args.frames))
        if moved:
            # Never bench a port off a stale list: the run would push to one board
            # and read another's console.
            print('the boards moved since inventory.json (' + '; '.join(moved) + '): discovering again')
            frames = inventory.discover(be if be.token else None)
            inventory.save(saved, frames)
        # Every run includes the boards over the network, whatever the saved
        # list says (network-frames.json is read now).
        frames += inventory.network_frames(be if be.token else None, skip, have={f['port'] for f in frames})
    frames = pick(frames, args.frames)
    # Someone else's boards: waited for in their own thread, found when free.
    found = {f['module'] for f in frames}
    names = bookings.boards()
    with open(bookings.BOARDS_JSON) as fh:
        known = json.load(fh).get('boards', {})
    for key in sorted(held):
        module = names.get(key)
        if module is None:
            # A board this checkout's boards.json does not name yet (one a
            # session is bringing up on its branch): not one of these frames.
            continue
        if args.linux_only and not (known.get(module) or {}).get('ram_bytes'):
            continue
        stub = {'key': key, 'module': module, 'name': known.get(module, {}).get('name', key), 'port': None,
                'waiting': True, 'kind': 'local'}
        if module not in found and pick([stub], args.frames):
            h = bookings.holders([key]).get(key, {})
            print(f"{key}: booked by {h.get('holder')} until {h.get('until')} ({h.get('what')}): "
                  + ('left out (--skip-booked)' if args.skip_booked else 'benched once it is free'))
            if not args.skip_booked:
                frames.append(stub)
    if not frames:
        print('no frames selected')
        return 1
    leftover = cmd_restore(None, ports=[f['port'] for f in frames if f.get('port')])
    if leftover:
        print('put back what an earlier benchmark suite left:', leftover)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    out_dir = args.out or os.path.join(HOME, stamp)
    os.makedirs(out_dir, exist_ok=True)
    ctx = Ctx(out_dir, backend=be if be.token else None, warm=args.warm, passive=args.passive, quick=args.quick,
              host_ip=args.host_ip or os.environ.get('FRAMEOS_BENCH_HOST_IP'))
    ctx.soak_rounds = args.soak_rounds
    ctx.full = args.full
    ctx.rotation = args.rotation if args.rotation is not None else int(time.time() // 86400)
    ctx.scene_filter = args.scenes.split('|') if args.scenes else None
    ctx.bench_n = args.bench_n
    ctx.isolate = not args.no_isolate
    # Only like runs compare (SCORES.md): what this one covered.
    mode = ('quick' if args.quick else 'partial' if (args.suites != 'default' or args.scenes or args.frames)
            else 'full' if args.full else 'sampled')
    results = []
    threads = []
    ports = {f['port'] for f in frames if f.get('port')}
    for f in frames:
        suites = suites_for(args.suites, f['kind'])
        th = threading.Thread(target=booked_run, args=(ctx, f, suites, results, who, args, ports))
        th.start()
        threads.append(th)
    for th in threads:
        th.join()
    ctx.close()
    run = {'started': stamp, 'frames': results,
           'bench': records.bench_meta(mode, {k: v for k, v in vars(args).items() if k != 'cmd'})}
    with open(os.path.join(out_dir, 'run.json'), 'w') as fh:
        json.dump(run, fh, indent=1, default=str)
    baseline = None
    if args.baseline:
        with open(os.path.join(args.baseline, 'run.json')) as fh:
            baseline = json.load(fh)
    text = report.write(run, out_dir, baseline)
    print(text.split('\n## ')[0] + '\n## ' + text.split('\n## ')[1] if '\n## ' in text else text)
    print(f'\nreport: {out_dir}/report.md')
    if not args.no_record:
        res = records.import_run(out_dir)
        print(f"records: {res.get('metrics', 0)} metric(s) for {', '.join(res.get('added') or []) or 'no new frame'} "
              f"-> {records.RESULTS} (mode {res.get('mode')})")
    issues = json.load(open(os.path.join(out_dir, 'issues.json')))
    return 2 if any(i['severity'] in ('crash', 'fail') for i in issues) else 0


def cmd_report(args):
    with open(os.path.join(args.run_dir, 'run.json')) as fh:
        run = json.load(fh)
    baseline = None
    if args.baseline:
        with open(os.path.join(args.baseline, 'run.json')) as fh:
            baseline = json.load(fh)
    print(report.write(run, args.run_dir, baseline))


def cmd_import(args):
    dirs = args.run_dirs or records.run_dirs(HOME)
    for d in dirs:
        res = records.import_run(d, dry_run=args.dry_run)
        if res.get('error'):
            print(f"{res['run_id']}: {res['error']}")
        else:
            print(f"{res['run_id']} ({res['mode']}): +{len(res['added'])} frame(s), {res['metrics']} metric(s)"
                  + (f", already in: {', '.join(res['skipped'])}" if res['skipped'] else ''))


def cmd_sizes(args):
    done = records.import_release_sizes(args.versions, os.path.join(HOME, 'releases'),
                                        elf_platforms=('esp32-s3-generic', 'esp32-s3-32mb') if args.elf else ())
    for app in args.local or []:
        path, version, platform = app.split(':')
        done.append(f"{version} {platform} {records.import_local_image(path, version, platform)['app_bytes']}")
    print(f'{len(done)} image row(s) added' + (': ' + ', '.join(done) if done else ''))


def cmd_ota(args):
    """Update every board benched over the network (network.py) to the newest
    release its backend offers: they are off the USB, so this is how."""
    from framebench import network
    who = os.environ.get('FRAMEOS_BENCH_WHO') or f'bench-{os.getpid()}'
    rc = 0
    for fid in network.net_targets():
        if args.frames and str(fid) not in args.frames.split(','):
            continue
        con = network.NetConsole(fid)
        key = bookings.key_of((con.frame().get('device_config') or {}).get('hardwarePreset') or '')
        if key:
            done, refused = bookings.book([key], who, 'bench.py ota', 1)
            if not done:
                print(f'net:{fid}: booked by someone else ({refused}), not updated')
                con.close()
                rc = 1
                continue
        try:
            print(f'net:{fid}: {con.prepare()}')
            ok, what = con.update_over_the_air(args.timeout)
            print(f"net:{fid}: {'updated' if ok else 'not updated'}: {what}")
            rc = rc or (0 if ok else 1)
        finally:
            con.close()
            if key:
                bookings.release([key], who)
    return rc


def cmd_html(args):
    from framebench import charts
    print(f'report: {charts.write(args.out)}')


def cmd_scores(args):
    """The scores as a Markdown table (for a PR body), or `--reference`: the
    REFERENCE table to freeze into scoring.py."""
    from framebench import scoring
    if args.reference:
        print(json.dumps(scoring.reference_from(build=args.reference), indent=1))
        return
    builds = args.builds.split(',') if args.builds else None
    cats = ('frameos', *scoring.PERFORMANCE, 'memory')
    print('| board | build | ' + ' | '.join(scoring.LABELS[c] for c in cats) + ' | Stability (full) |')
    print('|---|---|' + '---:|' * (len(cats) + 1))
    from framebench.charts import _build_key
    for r in sorted(scoring.scores(), key=lambda r: (r['board'], _build_key(r['build']))):
        if builds and r['build'] not in builds:
            continue
        if not any(c in r['categories'] for c in cats):
            continue
        cells = []
        for c in cats:
            s = r['categories'].get(c)
            lacks = r['unscored'].get(c)
            # `bench.raster.net_ms` -> "no raster": the benchmark that did not run.
            cells.append(f"{s['score']} ({s['lo']}–{s['hi']})" if s else
                         '— (no ' + ', '.join(m.split('.')[1] for m in lacks) + ')' if lacks else '—')
        st = r['stability'].get('full') or {}
        cells.append(f"{st['score']} ({st['crash']:g} crash, {st['fail']:g} fail)" if st else '—')
        print(f"| {r['board']} | {r['build']} | " + ' | '.join(cells) + ' |')


def cmd_restore(args, ports=None):
    """What a killed benchmark suite left on a board (its backend pointed at a
    closed port, the benchmark scenes): put back, port by port."""
    from framebench.linux import open_console
    if args is not None:
        # An explicit restore also puts back the sleep a killed run turned off
        # on a board over the network (network.py `prepare`).
        from framebench import network
        for fid in network.net_targets():
            done = network.restore_settings(fid)
            if done:
                print(f'net:{fid}: {done}')
    wanted = {p for p in benchmarks._journal() if ports is None or p in ports}
    if not wanted:
        if args is not None:
            print('nothing to restore')
        return []
    opened = []

    def console_for(port):
        con = open_console(port)
        opened.append(con)
        con.idle(0.5)
        return con
    try:
        done = benchmarks.restore_all(console_for, only=wanted)
    finally:
        for con in opened:
            con.close()
    for port, what in done:
        print(f'{port}: {what}')
    return done


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    d = sub.add_parser('discover')
    d.add_argument('--linux-only', action='store_true', help='only the Linux frames over SSH (linux-frames.json): no USB port opened')
    r = sub.add_parser('run')
    r.add_argument('--linux-only', action='store_true', help='only the Linux frames over SSH (linux-frames.json): no USB port opened')
    r.add_argument('--frames', help='comma list: name/module substrings, ports or frame ids')
    r.add_argument('--suites', default='default', help=f"comma list of {','.join(SUITES)} (default: per frame kind)")
    r.add_argument('--warm', type=int, default=3)
    r.add_argument('--passive', type=float, default=8.0, help='seconds to watch each scene on an LCD')
    r.add_argument('--scenes', help='scenes suite: only these scene names or ids, separated by |')
    r.add_argument('--soak-rounds', type=int, default=5, help='rounds of every scene in the soak')
    r.add_argument('--quick', action='store_true')
    r.add_argument('--full', action='store_true', help='no sampling on slow panels: every scene, layout and round')
    r.add_argument('--rotation', type=int, help='which third of the rotated scenes and layouts a slow panel runs (default: the day)')
    r.add_argument('--rediscover', action='store_true')
    r.add_argument('--host-ip')
    r.add_argument('--baseline', help='an earlier run directory to compare with')
    r.add_argument('--out')
    r.add_argument('--bench-n', type=int, default=5, help='benchmark suite: warm renders of each benchmark scene')
    r.add_argument('--no-isolate', action='store_true',
                   help='benchmark suite: leave the backend connected (by default it points at a closed port while it runs)')
    r.add_argument('--no-record', action='store_true', help='do not import the run into the frameos-benchmarks checkout')
    r.add_argument('--who', help='who books the boards: your session name first ($FRAMEOS_BENCH_WHO)')
    r.add_argument('--skip-booked', action='store_true', help='leave out the boards someone else has booked, instead of waiting')
    r.add_argument('--wait-hours', type=float, default=6.0, help='give up on a booked board after so many hours (default 6)')
    r.add_argument('--keep-booked', action='store_true',
                   help='keep the boards booked after the run (a script that does more with them releases them itself)')
    r.add_argument('--book-hours', type=float, default=2.0,
                   help='each board is booked so far ahead, moved on at every suite (default 2)')
    p = sub.add_parser('report')
    p.add_argument('run_dir')
    p.add_argument('--baseline')
    i = sub.add_parser('import', help='run directories -> frameos-benchmarks/data/*.jsonl (all of ~/.frameos-bench by default)')
    i.add_argument('run_dirs', nargs='*')
    i.add_argument('--dry-run', action='store_true')
    z = sub.add_parser('sizes', help='firmware image sizes -> frameos-benchmarks/data/images.jsonl')
    z.add_argument('versions', nargs='*', help='release tags (v2026.11.12 ...)')
    z.add_argument('--local', action='append', help='<app.bin>:<version>:<platform> of a local build')
    z.add_argument('--elf', action='store_true', help="also fetch the S3 app images for their ELF sha (how a run is known "
                   "to be on a release): for every release the boards have run")
    h = sub.add_parser('html', help='data -> a static HTML report')
    h.add_argument('--out', help='default frameos-benchmarks/index.html')
    sub.add_parser('restore', help='undo what a killed benchmark suite left on the boards')
    o = sub.add_parser('ota', help='update the boards benched over the network (network-frames.json) to the newest '
                       'release their backend offers')
    o.add_argument('--frames', help='comma list of backend frame ids (default: all of them)')
    o.add_argument('--timeout', type=float, default=900.0, help='seconds to wait for each to come back')
    s = sub.add_parser('scores', help='the scores as a Markdown table')
    s.add_argument('--builds', help='comma list of builds to show')
    s.add_argument('--reference', metavar='BUILD', help='print the REFERENCE table from this build instead')
    args = ap.parse_args()
    sys.exit({'discover': lambda a: (cmd_discover(a), 0)[1], 'run': cmd_run, 'report': cmd_report,
              'import': cmd_import, 'sizes': cmd_sizes, 'html': cmd_html, 'restore': lambda a: (cmd_restore(a), 0)[1],
              'scores': cmd_scores, 'ota': cmd_ota}[args.cmd](args) or 0)


if __name__ == '__main__':
    main()
