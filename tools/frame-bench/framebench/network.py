"""An ESP32 frame on the bench over the network: its "console".

A board off the USB hub (the reTerminal E1004 since 2026-12-02) is still on
the frames' network and attached to the bench backend. It is benched with the
same calls as a USB console (console.py), made of what the network has:

- its lines are the backend's log of the frame (`GET .../frames/<id>/logs
  ?after_id=`), which the board uploads after each render pass: the JSON
  events, and the console's own text (`render #N (...): render R ms, ...`)
  inside `{"event":"log","message":...}`. The console's three summary lines
  are written from the events the firmware writes them from (fos_client.c):
  `render #N started: scene "<name>"` from `render:scene`, `render #N done in
  R ms` from `render:done`, `render #N failed at <stage>: <reason>` from
  `render:error`;
- what the console is told goes to the board's own HTTP API with its
  `serverApiKey` bearer (HTTPS on its proxy port when the backend says so,
  checked against the frame's CA): `scene <id>`, `render` and `event <name>
  {...}` are `POST /api/frames/<id>/event/<name>` (origin `http:admin`, which
  the contract lets send every event the suites send: keys and pointers
  included), `restart` is `/api/action/restart`, the scene list, a scene put
  or deleted and the panel's picture are `/api/frames/<id>/scenes...` and
  `/image`;
- what the console's `set` changes is the backend frame's (the board pulls
  its settings each pass), except `set backend`, which is not done: the lines
  come from the backend, so the board is never pointed away from it (the
  benchmark suite runs unisolated, the offline suite is skipped).

Times. The board uploads its lines in a batch after a pass, without stamps of
its own (its ring keeps whole seconds), so a line is stamped when the backend
took it: a wall time over the network includes the upload's lag (a fraction of
a second to a few seconds after the pass), while a render's own `ms` is the
board's. Compare a network frame's switch times with its own earlier runs,
never with a USB console's.

Sleep. A board that sleeps on battery (`deepSleepOnBattery`, the E1004 off
its USB power) answers nothing between its wakes, so `prepare()` turns that
off in the backend frame before the first suite, waits for the board's next
wake to take it, and `close()` puts it back. A copy of what was changed is
kept on disk (`net-settings-before-bench-<id>.json`) for `bench.py restore`.

The status is the board's last bootup and metrics events, its scene list and
the backend frame's `device_config` (`hardwarePreset` is the module): what
needs the USB console (`heapinfo`, the ELF of the image) is not there. A board
updated over the air runs a signed release, so a release version is its ELF
when `bench.py sizes --elf` recorded that release (records.release_elfs).
"""
from __future__ import annotations

import base64
import json
import os
import queue
import re
import ssl
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Callable, Optional

from .console import INCIDENT_PATTERNS, Incident, parse_payload_json

HOME = os.path.expanduser(os.environ.get('FRAMEOS_BENCH_HOME', '~/.frameos-bench'))
TARGETS_FILE = os.path.join(HOME, 'network-frames.json')
BOARDS_JSON = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'boards.json')
POLL_S = 0.3
# A boot that was not asked for: its next metrics line says why it woke.
CRASH_WAKES = {'panic': 'panic', 'watchdog': 'task_wdt'}
BUILT_IN_NAMES = {'system/sceneSwitcher': 'Scene switcher', 'system/sceneSettings': 'Scene settings'}


def net_targets() -> list[int]:
    """The backend frame ids to bench over the network: $FRAMEOS_BENCH_NET
    (comma list) and ~/.frameos-bench/network-frames.json (a list of ids)."""
    out = [t.strip() for t in os.environ.get('FRAMEOS_BENCH_NET', '').split(',') if t.strip()]
    try:
        with open(TARGETS_FILE) as fh:
            out += [str(t) for t in json.load(fh)]
    except (OSError, ValueError):
        pass
    return [int(t) for t in dict.fromkeys(out) if str(t).isdigit()]


def is_net_port(port) -> bool:
    return isinstance(port, str) and port.startswith('net:')


def _known_boards() -> dict:
    try:
        with open(BOARDS_JSON) as fh:
            return json.load(fh).get('boards') or {}
    except (OSError, ValueError):
        return {}


def _stamp(iso: str | None) -> float:
    if not iso:
        return time.time()
    try:
        t = datetime.fromisoformat(iso)
    except ValueError:
        return time.time()
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    return t.timestamp()


def settings_journal(fid: int) -> str:
    return os.path.join(HOME, f'net-settings-before-bench-{fid}.json')


class NetConsole:
    """What console.Console offers a suite, for an ESP32 over the network."""

    linux = False
    network = True

    def __init__(self, fid: int, raw_path: Optional[str] = None, follow: bool = True, backend=None):
        from .backend import Backend
        self.fid = int(fid)
        self.frame_id = self.fid
        self.port = f'net:{self.fid}'
        self.backend = backend or Backend()
        self.raw = open(raw_path, 'a', buffering=1) if raw_path else None
        self.lines: queue.Queue = queue.Queue()
        self.history: list = []
        self.incidents: list = []
        self.boots: list = []
        self.t0 = time.time()
        self._alive = True
        self._fence = 0.0
        self._after = None
        self._frame = None
        self._ssl = None
        self.names: dict = dict(BUILT_IN_NAMES)
        self.last = {}  # event name -> its last payload (bootup, metrics, power)
        self._prepared = None
        self._th = None
        self.frame(refresh=True)
        if follow:
            self._after = self._latest_log_id()
            self._th = threading.Thread(target=self._reader, daemon=True)
            self._th.start()
            self._log(f'#net frame {self.fid} at {self._base()} (lines from the backend log after #{self._after})')

    # ------------------------------------------------------------ plumbing
    def _log(self, text, now=None):
        if self.raw:
            self.raw.write(f'{(now or time.time()) - self.t0:10.3f} {text}\n')

    def _emit(self, text, now=None):
        now = now or time.time()
        self._log(text, now)
        for kind, pat in INCIDENT_PATTERNS.items():
            if pat.search(text):
                self.incidents.append(Incident(now, kind, text[:400]))
                break
        if now >= self._fence:
            self.lines.put((now, text))
        self.history.append((now, text))
        if len(self.history) > 20000:
            del self.history[:5000]

    def frame(self, refresh=False) -> dict:
        if refresh or self._frame is None:
            self._frame = self.backend.frame(self.fid)
            self._ssl = None
        return self._frame

    def _base(self) -> str:
        f = self.frame()
        proxy = f.get('https_proxy') or {}
        if proxy.get('enable') and proxy.get('port'):
            return f"https://{f['frame_host']}:{proxy['port']}"
        return f"http://{f['frame_host']}:{f.get('frame_port') or 80}"

    def _context(self):
        if self._ssl is None:
            ca = (((self.frame().get('https_proxy') or {}).get('certs')) or {}).get('client_ca')
            if ca:
                self._ssl = ssl.create_default_context(cadata=ca)
            else:
                self._ssl = ssl.create_default_context()
                self._ssl.check_hostname = False
                self._ssl.verify_mode = ssl.CERT_NONE
        return self._ssl

    def _http(self, method, path, body=None, timeout=30):
        url = self._base() + path
        headers = {'Authorization': f"Bearer {self.frame().get('server_api_key') or ''}"}
        data = None
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body, separators=(',', ':')).encode()
            headers['content-type'] = 'application/json'
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        ctx = self._context() if url.startswith('https:') else None
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            return resp.status, resp.read()

    # ------------------------------------------------------------ reading
    def _latest_log_id(self) -> int:
        try:
            logs = self.backend._req(f'/frames/{self.fid}/logs').get('logs') or []
            return max((int(l.get('id') or 0) for l in logs), default=0)
        except Exception:
            return 0

    def _reader(self):
        while self._alive:
            try:
                logs = self.backend._req(f'/frames/{self.fid}/logs?after_id={self._after or 0}', timeout=20).get('logs') or []
            except Exception as exc:
                self._log(f'#READ-ERROR backend log: {exc!r}')
                time.sleep(2)
                continue
            for entry in logs:
                self._after = max(self._after or 0, int(entry.get('id') or 0))
                self._line(entry.get('line') or '', _stamp(entry.get('timestamp')))
            if not logs:
                time.sleep(POLL_S)

    def _line(self, text: str, now: float):
        try:
            ev = json.loads(text)
        except ValueError:
            ev = None
        if not isinstance(ev, dict):
            self._emit(text, now)
            return
        name = ev.get('event') or ''
        if name == 'log' and isinstance(ev.get('message'), str):
            # The console's own text, sent up as it was printed.
            self._emit(ev['message'], now)
            return
        self._emit(json.dumps(ev, separators=(',', ':')), now)
        if name in ('bootup', 'metrics', 'power'):
            self.last[name] = ev
        n = ev.get('count')
        label = ev.get('sceneName') or ev.get('sceneId') or ''
        if ev.get('sceneId') and ev.get('sceneName'):
            self.names[ev['sceneId']] = ev['sceneName']
        if name == 'render:scene':
            self._emit(f'render #{n} started: scene "{label}"', now)
        elif name == 'render:device' and ev.get('status') == 'refreshing':
            self._emit(f"render #{n} refreshing display ({ev.get('ms')} ms so far)", now)
        elif name == 'render:done':
            self._emit(f"render #{n} done in {ev.get('ms')} ms", now)
        elif name == 'render:error':
            self._emit(f"render #{n} failed at {ev.get('stage') or '?'}: {ev.get('reason') or ev.get('espErrName') or '?'}", now)
        elif name == 'bootup':
            if not (self.boots and now - self.boots[-1] < 5):
                self.boots.append(now)
        elif name == 'metrics' and self.boots and now - self.boots[-1] < 120:
            kind = CRASH_WAKES.get(ev.get('wakeCause') or '')
            if kind and not any(i.t >= self.boots[-1] and i.kind == kind for i in self.incidents):
                self.incidents.append(Incident(now, kind, f"woke from {ev.get('wakeCause')}: {text[:300]}"))

    def history_since(self, t0: float):
        return [x for t, x in list(self.history) if t >= t0]

    def drain(self):
        self._fence = time.time() - 0.015
        out = []
        while True:
            try:
                out.append(self.lines.get_nowait())
            except queue.Empty:
                return out

    def wait_for(self, pred: Callable[[str], bool], timeout: float):
        end = time.time() + timeout
        got = []
        while time.time() < end:
            try:
                t, text = self.lines.get(timeout=0.2)
            except queue.Empty:
                continue
            got.append((t, text))
            if pred(text):
                return t, text, got
        return None, None, got

    def idle(self, seconds: float):
        return self.wait_for(lambda _: False, seconds)[2]

    # ------------------------------------------------------------ writing
    def send(self, cmd: str, eol: bytes = b'\r\n'):
        self._log(f'>>> {cmd}')
        words = cmd.strip().split(' ', 2)
        try:
            if words[0] == 'scene' and len(words) > 1:
                self._event('setCurrentScene', {'sceneId': cmd.strip().split(' ', 1)[1]}, failed='scene select failed')
            elif words[0] == 'render':
                self._event('render', {})
            elif words[0] == 'event' and len(words) > 1:
                payload = json.loads(words[2]) if len(words) > 2 and words[2].strip() else {}
                self._event(words[1], payload)
            elif words[0] == 'restart':
                self._http('POST', '/api/action/restart', {}, 20)
            else:
                self._log(f'#net not a command over the network: {cmd}')
        except Exception as exc:  # the board not answering is the suite's to judge
            self._emit(f'#net {cmd}: {exc!r}')

    def _event(self, name, payload, failed=None):
        try:
            self._http('POST', f'/api/frames/{self.fid}/event/{urllib.parse.quote(name)}', payload)
        except urllib.error.HTTPError as exc:
            self._emit(f"{failed or 'event ' + name + ' refused'}: HTTP {exc.code}")

    def command(self, cmd: str, settle: float = 2.0):
        """A console command that answers in lines. `status` says what the
        suites read off it; `set debug|rotate` go to the backend frame (the
        board takes them at its next settings pull); `set backend` is never
        done (the lines come from the backend); `heapinfo` is USB's alone."""
        self.drain()
        c = cmd.strip()
        self._log(f'>>> {c}')
        if c == 'status':
            try:
                self._http('GET', f'/api/frames/{self.fid}/ping', timeout=10)
            except Exception:
                return []
            f = self.frame(refresh=True)
            return [f'frame_id: {self.fid}', f"debug: {1 if f.get('debug') else 0}",
                    f"rotate: {f.get('rotate') or 0}", f'scene: {self.current_scene_id() or ""}']
        m = re.match(r'set (debug|rotate) (\S+)$', c)
        if m:
            key, value = m.groups()
            self.backend.update_frame(self.fid, {key: value == '1' if key == 'debug' else int(value)})
            self._frame = None
            return []
        if c.startswith('set ') or c == 'heapinfo':
            self._log(f'#net {c}: not done over the network')
            return []
        self.send(c)
        return [x for _, x in self.idle(settle)]

    # ------------------------------------------------------------ usb_api
    def usb_api(self, sub: str, timeout: float = 20.0):
        name, _, arg = sub.partition(' ')
        try:
            if name == 'status':
                return True, json.dumps(self.status_dict())
            if name == 'scene-list':
                _, body = self._http('GET', f'/api/frames/{self.fid}/scenes', timeout=max(timeout, 30))
                return True, body.decode(errors='replace')
            if name == 'scene-get':
                _, body = self._http('GET', f'/api/frames/{self.fid}/scenes/{urllib.parse.quote(arg.strip())}', timeout=max(timeout, 30))
                return True, body.decode(errors='replace')
            if name == 'scene-delete':
                self._http('POST', f'/api/frames/{self.fid}/scenes/delete?id={urllib.parse.quote(arg.strip())}', b'', timeout)
                return True, ''
            if name == 'image':
                _, body = self._http('GET', f'/api/frames/{self.fid}/image', timeout=max(timeout, 60))
                return True, base64.b64encode(body).decode()
        except Exception as exc:
            return False, f'{name}: {exc!r}'
        return False, f'{name}: not over the network'

    def usb_api_json(self, sub: str, timeout: float = 20.0):
        ok, body = self.usb_api(sub, timeout)
        return parse_payload_json(body) if ok else None

    def put_bytes(self, sub: str, payload: bytes, timeout: float = 120.0):
        """`scene-put <len> [activate]`: `POST /api/frames/<id>/scenes`, one scene."""
        words = sub.split()
        if not words or words[0] != 'scene-put':
            return False, f'{sub}: not over the network'
        activate = len(words) > 2 and words[2] in ('1', 'activate')
        try:
            scene = json.loads(payload)
            self.names[scene.get('id')] = scene.get('name') or scene.get('id')
        except ValueError:
            pass
        try:
            self._http('POST', f'/api/frames/{self.fid}/scenes' + ('?activate=1' if activate else ''), payload, timeout)
        except Exception as exc:
            return False, f'scene-put: {exc!r}'
        return True, '__FRAMEOS_USB_OK__ scene-put'

    # ------------------------------------------------------------ status
    def current_scene_id(self):
        try:
            _, body = self._http('GET', f'/api/frames/{self.fid}/state', timeout=15)
            return json.loads(body).get('sceneId')
        except Exception:
            return None

    def _events_from_backend(self):
        """The last bootup, metrics and power events, from the backend's log
        when this console has not heard them itself."""
        if all(k in self.last for k in ('bootup', 'metrics')):
            return
        heard = dict(self.last)
        try:
            logs = self.backend._req(f'/frames/{self.fid}/logs').get('logs') or []
        except Exception:
            return
        for entry in sorted(logs, key=lambda l: int(l.get('id') or 0)):
            try:
                ev = json.loads(entry.get('line') or '')
            except ValueError:
                continue
            if isinstance(ev, dict) and ev.get('event') in ('bootup', 'metrics', 'power'):
                self.last[ev['event']] = ev
        self.last.update(heard)  # what this console heard itself is newer

    def status_dict(self, reachable: bool = True) -> dict:
        """`usb_api status`'s shape, from what the network has. A board that
        does not answer (asleep) is described from the backend alone, with
        `asleep` set: the run turns its sleep off and waits for it."""
        from . import records
        f = self.frame(refresh=True)
        self._events_from_backend()
        boot = self.last.get('bootup') or {}
        metrics = self.last.get('metrics') or {}
        dc = f.get('device_config') or {}
        module = dc.get('hardwarePreset') or ''
        known = _known_boards().get(module) or {}
        display = boot.get('panel') or (f.get('device') or '').split('.', 1)[-1]
        version = boot.get('version') or ''
        elf = ''
        if version and re.fullmatch(r'\d{4}\.\d+\.\d+', version):
            if known.get('target') == 'esp32-s31':
                platform = 'esp32-s31-generic'  # the ESP-Mosaico: its chip's one image
            else:
                platform = 'esp32-s3-32mb' if (known.get('flash_bytes') or 0) >= 32 * 1024 * 1024 else 'esp32-s3-generic'
            elf = next((e for e, (v, p) in records.release_elfs().items() if v == version and p == platform), '')
        listed = []
        if reachable:
            try:
                listed = (self.usb_api_json('scene-list', 30) or {}).get('scenes') or []
            except Exception:
                listed = []
        for s in listed:
            self.names[s.get('id')] = s.get('name') or s.get('id')
        kb = lambda v: v * 1024 if isinstance(v, (int, float)) else None  # noqa: E731
        psram_total = (dc.get('psramMB') or 0) * 1024 * 1024 or known.get('psram_bytes')
        host = (f.get('server_host') or '').rstrip('/')
        server = f"{f.get('server_scheme') or 'http'}://{host}:{f.get('server_port') or 8989}" if host else ''
        # The board's list has no intervals: the backend frame's scenes do.
        intervals = {sc.get('id'): (sc.get('settings') or {}).get('refreshInterval') for sc in f.get('scenes') or []}
        return {
            'app': 'frameos_esp32', 'version': version, 'elfSha256': elf, 'transport': 'network',
            'board': {'module': module, 'display': display, 'target': known.get('target') or 'esp32-s3',
                      'touch': None, 'lcd': display.startswith(('LCD_', 'AMOLED_'))},
            'config': {'frameId': self.fid, 'backendUrl': server, 'renderMode': dc.get('renderMode') or 'local',
                       'panel': display, 'width': f.get('width'), 'height': f.get('height'), 'rotate': f.get('rotate'),
                       'debug': bool(f.get('debug')), 'deepSleepOnBattery': dc.get('deepSleepOnBattery')},
            'memory': {'psramTotal': psram_total, 'psramFree': kb(metrics.get('freePsramKB')),
                       'psramLargest': kb(metrics.get('largestPsramBlockKB')), 'internalFree': kb(metrics.get('freeHeapKB'))},
            'storage': {'flashBytes': known.get('flash_bytes')},
            'wifi': {'ip': boot.get('ip') or f.get('frame_host'), 'rssi': metrics.get('wifiRssi')},
            'scenes': {'currentSceneId': self.current_scene_id() if reachable else None, 'loaded': metrics.get('loadedScenes'),
                       'scenes': [{'id': s.get('id'), 'name': s.get('name'), 'refreshInterval': intervals.get(s.get('id'))}
                                  for s in listed]},
            'render': {'previewWidth': f.get('width'), 'previewHeight': f.get('height')},
            'power': self.last.get('power') or {},
            'uptimeS': metrics.get('uptimeSeconds'),
            'cloud': {'state': None},
            **({} if reachable else {'asleep': True}),
        }

    # ------------------------------------------------------------ update
    def update_over_the_air(self, timeout: float = 900.0) -> tuple[bool, str]:
        """`POST /api/action/ota`: the board asks its backend's OTA manifest
        for the newest release and installs it (main.c `action_ota_now`). A
        board off the USB is updated this way and no other. Waits for its next
        bootup; returns (whether it came back on another version, what)."""
        before = (self.status_dict().get('version') or '?')
        t0 = time.time()
        self.drain()
        try:
            self._http('POST', '/api/action/ota', {}, 30)
        except Exception as exc:
            return False, f'the OTA request was refused: {exc!r}'
        t, line, _ = self.wait_for(lambda x: '"event":"bootup"' in x or '"event":"ota' in x and '"error' in x, timeout)
        if not t:
            return False, f'no bootup within {timeout:.0f} s (still {before}; the backend offers no newer release?)'
        if '"event":"bootup"' not in line:
            return False, line[:300]
        after = (parse_payload_json(line) or {}).get('version') or '?'
        return after != before, f'{before} -> {after} in {time.time() - t0:.0f} s'

    # ------------------------------------------------------------ sleep
    def prepare(self, wait_s: float | None = None) -> str:
        """A board that sleeps on battery answers nothing between its wakes:
        the backend frame's `deepSleepOnBattery` off, and its next wake (it
        pulls its settings each pass) waited for. The setting as it was is
        kept on disk until `close()` puts it back. Returns what was done."""
        f = self.frame(refresh=True)
        dc = dict(f.get('device_config') or {})
        if os.path.exists(settings_journal(self.fid)):
            # A killed run turned it off: this run puts it back at its end.
            with open(settings_journal(self.fid)) as fh:
                kept = json.load(fh)
            self._prepared = kept.get('device_config') or {}
            if not sleeps(f):
                return f"awake already (its sleep off since {kept.get('since')}, put back at the end)"
        if not sleeps(f):
            return 'awake already'
        before = self._prepared or {k: dc.get(k) for k in ('deepSleepOnBattery', 'deepSleep')}
        with open(settings_journal(self.fid), 'w') as fh:
            json.dump({'device_config': before, 'since': time.strftime('%Y-%m-%dT%H:%M:%S')}, fh)
        self._prepared = before
        dc.update({'deepSleepOnBattery': False, 'deepSleep': False})
        self.backend.update_frame(self.fid, {'device_config': dc})
        self._frame = None
        wait_s = wait_s if wait_s is not None else float(dc.get('wakeCheckSeconds') or 900) + 300
        t0 = time.time()
        self._log(f'#net sleep off in the backend frame; waiting up to {wait_s:.0f} s for the board to take it')
        # It took the setting at its next settings pull: `settings:sync`
        # `applied` naming it (fos_settings.c `log_settings_applied`).
        while time.time() - t0 < wait_s:
            t, line, _ = self.wait_for(lambda x: '"event":"settings:sync"' in x and 'deep_sleep' in x, min(30.0, wait_s))
            if t:
                return f'sleep off, taken after {time.time() - t0:.0f} s'
        return f'sleep off in the backend; the board did not show it took it within {wait_s:.0f} s'

    def restore_settings(self):
        restore_settings(self.fid, self.backend)
        self._prepared = None

    def close(self):
        if self._prepared is not None:
            try:
                self.restore_settings()
            except Exception as exc:
                self._log(f'#net could not put the sleep setting back: {exc!r}')
        self._alive = False


def restore_settings(fid: int, backend=None) -> str | None:
    """The backend frame's sleep settings as they were before a bench
    (`prepare`), from the journal on disk. None when nothing was changed."""
    from .backend import Backend
    path = settings_journal(fid)
    if not os.path.exists(path):
        return None
    with open(path) as fh:
        before = json.load(fh).get('device_config') or {}
    be = backend or Backend()
    dc = dict(be.frame(fid).get('device_config') or {})
    for k, v in before.items():
        if v is None:
            dc.pop(k, None)
        else:
            dc[k] = v
    be.update_frame(fid, {'device_config': dc})
    os.remove(path)
    return f"put back {', '.join(f'{k}={v}' for k, v in before.items())}"


def sleeps(frame: dict) -> bool:
    dc = frame.get('device_config') or {}
    return bool(dc.get('deepSleepOnBattery') or dc.get('deepSleep'))


def probe(fid: int) -> dict | None:
    """`usb_api status` for a network frame. None when it does not answer and
    its backend frame does not say it sleeps; a sleeper is described from the
    backend (`asleep`), and woken by the run (`prepare`)."""
    try:
        con = NetConsole(fid, follow=False)
    except Exception as exc:
        print(f'net:{fid}: not in the backend: {exc!r}')
        return None
    try:
        con._http('GET', f'/api/frames/{fid}/ping', timeout=10)
    except Exception as exc:
        if sleeps(con.frame()):
            return con.status_dict(reachable=False)
        print(f'net:{fid}: {exc!r}')
        return None
    return con.status_dict()
