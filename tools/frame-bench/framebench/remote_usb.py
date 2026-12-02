"""USB boards on another machine: their serial ports over RFC2217.

The bench's boards hang off a USB hub that is given to a small VM of its own
(`flasher-one`, since 2026-12-02) instead of the machine that runs the bench
and its backend. That machine runs ser2net: the board on its USB port N is
`/dev/flasher/portN` (a udev name that stays whatever chip the board has)
and is served as RFC2217 on `127.0.0.1:4000+N` there. ser2net opens the
device when a client connects and closes it when the client goes, and a
second client takes the port from the first (`kickolduser`): book a board
before opening its port, as for a local one.

Here such a port is `usb:<host>:<N>`. This machine reaches the host's
ser2net ports through the forwards of `<host>-tunnel` in `~/.ssh/config`,
held open by the systemd unit `flasher-tunnel@<host>` (both written by the
homelab playbook that sets the host up: `127.0.0.1:41000+N` for flasher-one,
`42000+N` for a second host). The bench reads the forwards from `ssh -G` and
starts no tunnel of its own: a port whose forward is not listening is an
error that names the unit. A console opens `rfc2217://127.0.0.1:<local port>`
with pyserial and never sets the control lines: ser2net's open raises DTR and
RTS together, as a local open with pyserial's defaults does, and setting them
one at a time is what resets a CH340 board into its bootloader (console.py).

Flashing is esptool ON the host, over SSH (`flash()`): esptool's reset into
the bootloader through RFC2217 is a round trip per line change, and a write
that stops halfway leaves a board that does not boot.

Which hosts: `$FRAMEOS_BENCH_USB_HOSTS` (comma separated) or
`~/.frameos-bench/usb-hosts.json` (`["flasher-one"]`): SSH host names, as
`~/.ssh/config` knows them, each with its `<host>-tunnel` entry.

Times: a line read through the forward arrives a LAN round trip and a little
later than one read from a local port (`latency()` measures the host's SSH
round trip), so a tap's latency measured from console stamps is a few ms
longer than it was on a local port.
"""
from __future__ import annotations

import errno
import functools
import hashlib
import json
import os
import shlex
import socket
import subprocess
import time

HOME = os.path.expanduser(os.environ.get('FRAMEOS_BENCH_HOME', '~/.frameos-bench'))
REMOTE_BASE = 4000     # ser2net's TCP port for USB port N is REMOTE_BASE + N
MAX_PORTS = 99  # a host's ports (flasher-one's ser2net serves 14)
SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']
# The tables' offsets, as backend/flash.sh: (otadata, ota_0).
TABLES = {'32mb': ('0xf000', '0x20000'), '8mb': ('0xd000', '0x10000')}


def hosts() -> list[str]:
    env = os.environ.get('FRAMEOS_BENCH_USB_HOSTS')
    if env is not None:
        return [h.strip() for h in env.split(',') if h.strip()]
    path = os.path.join(HOME, 'usb-hosts.json')
    try:
        with open(path) as fh:
            return [str(h) for h in json.load(fh)]
    except (OSError, ValueError):
        return []


def is_remote_port(port) -> bool:
    return isinstance(port, str) and port.startswith('usb:')


def parse(port: str) -> tuple[str, int]:
    """`usb:flasher-one:4` -> ('flasher-one', 4)."""
    if not is_remote_port(port):
        raise ValueError(f'not a remote USB port: {port}')
    host, _, n = port[4:].rpartition(':')
    if not host or not n.isdigit() or not 1 <= int(n) <= MAX_PORTS:
        raise ValueError(f'a remote USB port is usb:<host>:<1-{MAX_PORTS}>, not {port}')
    return host, int(n)


def port_name(host: str, n: int) -> str:
    return f'usb:{host}:{n}'


def device(port: str) -> str:
    """The port's device on its host."""
    return f'/dev/flasher/port{parse(port)[1]}'


@functools.lru_cache(maxsize=None)
def forwards(host: str) -> dict[int, int]:
    """{host port: local port} of `<host>-tunnel`'s forwards, as ssh reads
    its config (`ssh -G`, which connects to nothing)."""
    try:
        res = subprocess.run(['ssh', '-G', f'{host}-tunnel'], stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return {}
    out = {}
    for line in res.stdout.splitlines():
        parts = line.split()
        if len(parts) == 3 and parts[0].lower() == 'localforward':
            local, remote = parts[1].rpartition(':')[2], parts[2].rpartition(':')[2]
            if local.isdigit() and remote.isdigit():
                out[int(remote)] = int(local)
    return out


def local_port(host: str, n: int) -> int:
    """Where ser2net's port N of `host` is forwarded to here."""
    got = forwards(host).get(REMOTE_BASE + n)
    if got is None:
        raise OSError(f'{host}-tunnel in ~/.ssh/config forwards nothing to port {REMOTE_BASE + n} of {host}')
    return got


def url(port: str) -> str:
    """The pyserial URL of a remote port, once its forward listens."""
    host, n = parse(port)
    local = local_port(host, n)
    if not _listening(local):
        raise OSError(f'nothing listens on 127.0.0.1:{local} for {port}: is flasher-tunnel@{host} running? '
                      f'(systemctl status flasher-tunnel@{host})')
    # `timeout` is the RFC2217 negotiation's, not the reads'.
    return f'rfc2217://127.0.0.1:{local}?timeout=5'


def open_serial(port: str, baud: int, timeout: float):
    """An open pyserial port for `port`, local or remote, with the lines as
    the open left them (see the module's doc)."""
    import serial  # pyserial
    if not is_remote_port(port):
        return serial.Serial(port, baud, timeout=timeout)
    s = serial.serial_for_url(url(port), do_not_open=True)
    s.baudrate = baud
    s.timeout = timeout
    # pyserial's RFC2217 open sends DTR on, then RTS on, one after the other.
    # Both are already on after ser2net's open; send neither.
    s._update_dtr_state = lambda: None
    s._update_rts_state = lambda: None
    s.open()
    return s


def ssh(host: str, command: str, timeout: float = 60) -> subprocess.CompletedProcess:
    # No stdin: an ssh reads what it is given, and in a `while read` loop of
    # a flashing script that was the rest of the list.
    return subprocess.run(['ssh', *SSH_OPTS, host, command], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=timeout)


# --------------------------------------------------------------- the forwards
def _listening(port: int) -> bool:
    """Whether something here listens on 127.0.0.1:<port>. Found by binding
    it, never by connecting: a connection through the forward would open the
    board's port on the host and take it from whoever has it."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(('127.0.0.1', port))
        return False
    except OSError as exc:
        return exc.errno == errno.EADDRINUSE
    finally:
        s.close()


# --------------------------------------------------------------- the ports
def list_ports(host: str) -> list[str]:
    """The ports of `host` that hold a device now."""
    res = ssh(host, 'ls /dev/flasher/ 2>/dev/null', 30)
    if res.returncode not in (0, 2):
        raise OSError(f'{host}: {res.stderr.strip()[-200:]}')
    ns = sorted(int(x[4:]) for x in res.stdout.split() if x.startswith('port') and x[4:].isdigit())
    return [port_name(host, n) for n in ns]


def serial_ports() -> list[str]:
    out = []
    for host in hosts():
        try:
            out += list_ports(host)
        except (OSError, subprocess.SubprocessError) as exc:
            print(f'usb:{host}: its ports are not listed ({exc})')
    return out


_BUSY_SCRIPT = r"""
for d in /dev/flasher/port*; do
  n=${d#/dev/flasher/port}
  if ss -Htn state established "( sport = :$((%d + n)) )" | grep -q .; then echo "$n client"; fi
  if fuser -s "$d" 2>/dev/null; then echo "$n process"; fi
done
"""


def busy(port: str) -> str | None:
    """Who has the port open on its host: a ser2net client (a console, here
    or anywhere else) or a process of the host's user (an esptool), else
    None. A host that does not answer counts as busy."""
    host, n = parse(port)
    try:
        res = ssh(host, _BUSY_SCRIPT % REMOTE_BASE, 30)
    except subprocess.SubprocessError as exc:
        return f'{host} did not answer ({exc})'
    if res.returncode != 0:
        return f'{host}: {res.stderr.strip()[-200:]}'
    for line in res.stdout.splitlines():
        got, _, what = line.partition(' ')
        if got == str(n):
            return what
    return None


def latency(host: str, rounds: int = 5) -> float:
    """The host's SSH round trip in ms (median), over the forwards' link."""
    times = []
    for _ in range(rounds):
        t = time.time()
        ssh(host, 'true', 20)
        times.append((time.time() - t) * 1000)
    return sorted(times)[len(times) // 2]


# --------------------------------------------------------------- flashing
def flash(port: str, image: str, table: str, baud: int = 460800, log=print) -> bool:
    """Write an app image to the board's first OTA slot and boot it, as
    backend/flash.sh does on a local port: otadata erased (so ota_0 boots),
    NVS and /state kept. The image is copied to the host once (by its sha)."""
    if table not in TABLES:
        raise ValueError(f'table: one of {", ".join(TABLES)}')
    host, _ = parse(port)
    otadata, app = TABLES[table]
    with open(image, 'rb') as fh:
        sha = hashlib.sha256(fh.read()).hexdigest()[:16]
    remote = f'fw/{sha}-{os.path.basename(image)}'
    if ssh(host, f'test -s {shlex.quote(remote)}', 30).returncode != 0:
        ssh(host, 'mkdir -p fw', 30)
        res = subprocess.run(['scp', '-q', *SSH_OPTS, image, f'{host}:{remote}'], stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=600)
        if res.returncode != 0:
            log(f'{port}: copy failed: {res.stderr.strip()[-300:]}')
            return False
    dev = device(port)
    base = f'esptool --chip esp32s3 -p {dev} -b {int(baud)}'
    # A write that cannot start must not leave otadata erased: try the link
    # with a harmless read first (rotary 1.46", 2026-12-01).
    steps = [
        ('link', f'{base} --before default-reset --after no-reset read-mac'),
        ('otadata', f'{base} --before default-reset --after no-reset erase-region {otadata} 0x2000'),
        ('write', f'{base} --before default-reset --after hard-reset write-flash {app} {shlex.quote(remote)}'),
    ]
    for name, cmd in steps:
        res = ssh(host, cmd + ' 2>&1', 900)
        tail = [x for x in res.stdout.strip().splitlines() if x.strip()][-3:]
        log(f'{port} {name}: ' + ' | '.join(tail))
        if res.returncode != 0:
            return False
    return True
