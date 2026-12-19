"""Samsung MDC: how a Samsung EMDX color e-paper display (the 32" EM32DX, the
13" EM13DX) is handed a picture over the network, for a backend's virtual
frame that shows on one (app/tasks/virtual_display.py).

The same protocol as the Linux frame's driver,
frameos/src/drivers/samsungEmdx/samsungEmdx.nim, which this ports: keep the
two alike. The display listens on TCP 1515 and greets with
`MDCSTART<<TLS>>`; TLS starts on the same socket, the display's six-digit PIN
goes over it and the display answers `MDCAUTH<<PASS>>`. The content download
command (0xC7, 0x53 0x80 <url>) then hands it the URL of a `content.json`
(the schedule Samsung's own E-Paper app sends), which names the picture; the
display downloads both itself. On the way the display is asked for its
battery (0x1B 0x73) and its content source (0xC7 0x81): it plays one source,
Phone, USB, Samsung VXT or Custom in Samsung's app, and a picture sent over
the network shows only on Phone. A display on another source is put on Phone
after the download, so the switch shows the new picture.

Here the display downloads from the backend's own routes (the frame's
backend address, under a token made for one push), so `push` only talks MDC
and waits until `served` says the picture went out whole.

The PIN is never logged. The display's certificate is its own self-signed
one, so the TLS is not verified (as Samsung's tools do not): it keeps the PIN
off the wire for a passive listener, nothing more.
"""

from __future__ import annotations

import asyncio
import json
import socket
import ssl
import uuid
from dataclasses import dataclass
from typing import Awaitable, Callable

MDC_PORT = 1515
GREETING = b"MDCSTART<<TLS>>"
AUTH_PASS = b"MDCAUTH<<PASS>>"
AUTH_FAIL = b"MDCAUTH<<FAIL"
HEADER = 0xAA
RESPONSE = 0xFF
CONTENT_DOWNLOAD = 0xC7
BATTERY = 0x1B
BATTERY_QUERY = 0x73
# The content source, a subcommand of 0xC7 ("launcher play via"): read and set
# on an EM32DX, software 1130.7 (2026-12-19).
CONTENT_SOURCE = 0x81
SOURCE_USB = 3
SOURCE_PHONE = 4
CONNECT_TIMEOUT_SECONDS = 5.0
IO_TIMEOUT_SECONDS = 10.0
# The battery is asked for on the way to the picture; a display that does
# not answer gets the picture a few seconds later, no more.
BATTERY_TIMEOUT_SECONDS = 3.0
# A display woken by Wake-on-LAN takes a while to listen on 1515.
WAKE_WINDOW_SECONDS = 40.0
# From the command to the last byte of the picture. The display fetches at
# once, but a 32" picture is megabytes over the display's Wi-Fi.
SERVE_WINDOW_SECONDS = 90.0
MAX_URL_BYTES = 252
# Where Samsung's app has the display keep a downloaded picture.
CONTENT_PATH_PREFIX = "/home/owner/content/Downloads/vxtplayer/epaper/mobile/contents/"


class DisplayUnreachable(OSError):
    """Nothing listened on the MDC port: asleep, off or not on the network."""


class DisplayError(Exception):
    """The display answered and failed: a wrong PIN, a refused command, no
    download."""


@dataclass(frozen=True)
class MdcReply:
    ack: bool
    command: int
    payload: bytes


@dataclass(frozen=True)
class DisplayBattery:
    percent: int
    plugged_in: bool


@dataclass
class PushResult:
    local_address: str = ""
    battery: DisplayBattery | None = None
    # What the display played, and what it plays after being put on Phone.
    content_source: int | None = None
    content_source_after: int | None = None


def _checksum(data: bytes) -> int:
    return sum(data) % 256


def mdc_command(command: int, data: bytes, display_id: int = 0) -> bytes:
    """`AA <command> <id> <len> <data> <checksum>`; the checksum is the byte sum
    of everything after the header, mod 256."""
    payload = bytes([command, display_id & 0xFF, len(data)]) + data
    return bytes([HEADER]) + payload + bytes([_checksum(payload)])


def content_download_command(url: str, display_id: int = 0) -> bytes:
    """`AA C7 <id> <len> 53 80 <url len> <url> <checksum>`."""
    raw = url.encode("ascii")
    if not raw:
        raise ValueError("Empty content URL")
    if len(raw) > MAX_URL_BYTES:
        raise ValueError(f"Content URL longer than {MAX_URL_BYTES} bytes")
    return mdc_command(CONTENT_DOWNLOAD, b"\x53\x80" + bytes([len(raw)]) + raw, display_id)


def battery_command(display_id: int = 0) -> bytes:
    """`AA 1B <id> 01 73 <checksum>`: the battery, asked."""
    return mdc_command(BATTERY, bytes([BATTERY_QUERY]), display_id)


def content_source_command(source: int | None = None, display_id: int = 0) -> bytes:
    """`AA C7 <id> 01 81 <checksum>` asks for the display's content source;
    with a `source`, `AA C7 <id> 02 81 <source> <checksum>` sets it."""
    data = bytes([CONTENT_SOURCE]) if source is None else bytes([CONTENT_SOURCE, source & 0xFF])
    return mdc_command(CONTENT_DOWNLOAD, data, display_id)


def parse_reply(header: bytes, rest: bytes) -> MdcReply:
    """`header` is `AA FF <id> <len>`, `rest` the `<len>` data bytes and the
    checksum. Data is `A`/`N`, the command answered, then its payload."""
    if len(header) != 4 or header[0] != HEADER or header[1] != RESPONSE:
        raise DisplayError("The display answered something that is not an MDC reply")
    length = header[3]
    if length < 2 or len(rest) != length + 1:
        raise DisplayError("The display's MDC reply is cut short")
    data = rest[:length]
    if _checksum(header[1:4] + data) != rest[length]:
        raise DisplayError("The display's MDC reply has a bad checksum")
    if data[0:1] == b"A":
        ack = True
    elif data[0:1] == b"N":
        ack = False
    else:
        raise DisplayError("The display's MDC reply is neither ACK nor NAK")
    return MdcReply(ack=ack, command=data[1], payload=bytes(data[2:]))


def parse_battery(reply: MdcReply) -> DisplayBattery | None:
    """The answer to `battery_command`: `73 ?? warning ?? percent ?? power`,
    power 2 on the charger. An EM32DX on its charger answered
    `73 00 01 01 1D 02 02`: 29 %. Anything else is not known, never an error."""
    data = reply.payload
    if not reply.ack or reply.command != BATTERY or len(data) < 7 or data[0] != BATTERY_QUERY or data[4] > 100:
        return None
    return DisplayBattery(percent=data[4], plugged_in=data[6] == 2)


def parse_content_source(reply: MdcReply) -> int | None:
    """The answer to `content_source_command`, `81 <source>`: an EM32DX
    answered 3 on USB and 4 on Phone. None when it is not one."""
    data = reply.payload
    if not reply.ack or reply.command != CONTENT_DOWNLOAD or len(data) < 2 or data[0] != CONTENT_SOURCE:
        return None
    return data[1]


def source_name(source: int | None) -> str:
    if source == SOURCE_PHONE:
        return "phone"
    if source == SOURCE_USB:
        return "usb"
    return "unknown" if source is None else str(source)


def parse_mac(mac: str) -> bytes | None:
    """Six bytes from `aa:bb:cc:dd:ee:ff` (or `-`, `.`, or none); None when it
    is not one."""
    hex_digits = "".join(c for c in (mac or "").strip() if c not in ":-.")
    if len(hex_digits) != 12 or any(c not in "0123456789abcdefABCDEF" for c in hex_digits):
        return None
    return bytes.fromhex(hex_digits)


def magic_packet(mac_bytes: bytes) -> bytes:
    return b"\xff" * 6 + mac_bytes * 16


def new_file_id() -> str:
    """An upper-case UUID v4, as Samsung's app names a picture."""
    return str(uuid.uuid4()).upper()


def content_json(image_url: str, file_id: str, file_name: str, file_size: int, create_time: str) -> str:
    """The schedule Samsung's E-Paper app hands the display: one picture, shown
    from 1970 to 2999. Slashes escaped as the app writes them."""
    content = {
        "schedule": [{
            "start_date": "1970-01-01",
            "stop_date": "2999-12-31",
            "start_time": "00:00:00",
            "contents": [{
                "image_url": image_url,
                "file_id": file_id,
                "file_path": CONTENT_PATH_PREFIX + file_id + "/" + file_name,
                "duration": 91326,
                "file_size": str(file_size),
                "file_name": file_name,
            }],
        }],
        "name": "FrameOS",
        "version": 1,
        "create_time": create_time,
        "id": file_id,
        "program_id": "com.samsung.ios.ePaper",
        "content_type": "ImageContent",
        "deploy_type": "MOBILE",
    }
    return json.dumps(content, separators=(",", ":")).replace("/", "\\/")


def parse_byte_range(header: str | None, total: int) -> tuple[int, int] | None:
    """One `bytes=a-b`, `bytes=a-` or `bytes=-n` range as (first, last); None
    when there is no usable one (the whole body is sent then)."""
    value = (header or "").strip()
    if total <= 0 or not value.lower().startswith("bytes=") or "," in value:
        return None
    spec = value[6:].strip()
    if "-" not in spec:
        return None
    a, b = (part.strip() for part in spec.split("-", 1))
    try:
        if not a:
            if not b:
                return None
            first, last = max(0, total - int(b)), total - 1
        else:
            first = int(a)
            last = total - 1 if not b else min(int(b), total - 1)
    except ValueError:
        return None
    if first < 0 or first > last or first >= total:
        return None
    return first, last


def send_wake_on_lan(mac_bytes: bytes) -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.sendto(magic_packet(mac_bytes), ("255.255.255.255", 9))


def _tls_context() -> ssl.SSLContext:
    """Unverified (the display's certificate is its own), and OpenSSL's
    security level 1 so an older display's TLS 1.2 suite is not refused."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    try:
        context.set_ciphers("DEFAULT:@SECLEVEL=1")
    except ssl.SSLError:
        pass
    return context


async def _connect(
    host: str, port: int, mac: bytes | None, wake_window: float
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    """One connect, or with a MAC to wake the display, a wake and connects
    until it listens."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + (wake_window if mac else 0.0)
    last_error = ""
    while True:
        if mac:
            try:
                send_wake_on_lan(mac)
            except OSError as exc:
                last_error = f"Wake-on-LAN: {exc}"
        try:
            return await asyncio.wait_for(asyncio.open_connection(host, port), CONNECT_TIMEOUT_SECONDS)
        except (OSError, asyncio.TimeoutError) as exc:
            last_error = str(exc) or type(exc).__name__
        if loop.time() >= deadline:
            break
        await asyncio.sleep(2)
    raise DisplayUnreachable(f"Could not reach the display at {host}:{port}: {last_error}")


async def _read(reader: asyncio.StreamReader, count: int, timeout: float) -> bytes:
    try:
        return await asyncio.wait_for(reader.readexactly(count), timeout)
    except asyncio.IncompleteReadError as exc:
        raise DisplayError("The display closed the MDC connection") from exc


async def _authenticate(reader: asyncio.StreamReader, writer: asyncio.StreamWriter, pin: str, port: int) -> None:
    greeting = await _read(reader, len(GREETING), IO_TIMEOUT_SECONDS)
    if greeting != GREETING:
        raise DisplayError(
            f"The display did not offer TLS on {port} (is it an EMDX, and is its secured MDC on?)"
        )
    await writer.start_tls(_tls_context())
    writer.write(pin.encode("ascii", "replace"))
    await writer.drain()
    answer = await _read(reader, len(AUTH_PASS), IO_TIMEOUT_SECONDS)
    if answer == AUTH_PASS:
        return
    if answer.startswith(AUTH_FAIL):
        # `MDCAUTH<<FAIL:0x01>>`: the 15 bytes read end at "0", the code follows.
        code = b""
        try:
            code = await asyncio.wait_for(reader.read(5), 1.0)
        except (asyncio.TimeoutError, OSError):
            pass
        if code.startswith(b"x01"):
            raise DisplayError("The display refused the PIN")
        if code.startswith(b"x02"):
            raise DisplayError("The display is blocking connections after wrong PINs; wait and try again")
        raise DisplayError("The display refused the connection")
    raise DisplayError("The display answered the PIN with something unexpected")


async def _read_reply(reader: asyncio.StreamReader, timeout: float = IO_TIMEOUT_SECONDS) -> MdcReply:
    header = await _read(reader, 4, timeout)
    rest = await _read(reader, header[3] + 1, timeout)
    return parse_reply(header, rest)


async def push(
    host: str,
    pin: str,
    content_url_for: Callable[[str], Awaitable[str]],
    served: Callable[[], Awaitable[bool]],
    *,
    mac: str = "",
    port: int = MDC_PORT,
    wake_window: float = WAKE_WINDOW_SECONDS,
    serve_window: float = SERVE_WINDOW_SECONDS,
    poll_seconds: float = 0.5,
) -> PushResult:
    """Tell the display at `host` to download the content.json at
    `content_url_for(local address)` (the address this machine reaches the
    display from) and wait until `served()` says the picture named in it went
    out whole. Raises
    DisplayUnreachable when nothing listens (after waking it, with a MAC),
    DisplayError with what went wrong otherwise."""
    mac_bytes = parse_mac(mac) if mac.strip() else None
    if mac.strip() and mac_bytes is None:
        raise DisplayError(f"The display's MAC address is not one: {mac}")
    result = PushResult()
    reader, writer = await _connect(host, port, mac_bytes, wake_window)
    try:
        sockname = writer.get_extra_info("sockname")
        result.local_address = sockname[0] if sockname else ""
        await _authenticate(reader, writer, pin, port)

        # The battery and the content source, while the display is awake and
        # listening anyway. Nothing rides on the answers; one that comes late
        # is passed over below.
        late_replies = 0
        try:
            writer.write(battery_command())
            await writer.drain()
            result.battery = parse_battery(await _read_reply(reader, BATTERY_TIMEOUT_SECONDS))
        except asyncio.TimeoutError:
            late_replies += 1
        except DisplayError:
            pass
        try:
            writer.write(content_source_command())
            await writer.drain()
            result.content_source = parse_content_source(await _read_reply(reader, BATTERY_TIMEOUT_SECONDS))
        except asyncio.TimeoutError:
            late_replies += 1
        except DisplayError:
            pass

        content_url = await content_url_for(result.local_address)
        writer.write(content_download_command(content_url))
        await writer.drain()

        # The command's answer and the display's download may come in either
        # order: wait for both. A reply that does not come or does not read is
        # no failure on its own: whether the display downloads says that. A
        # NAK is.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + serve_window
        acked = False
        replies: asyncio.Task | None = asyncio.create_task(_read_reply(reader, serve_window))
        try:
            while not await served():
                if replies is not None and replies.done():
                    reply = None if replies.cancelled() or replies.exception() else replies.result()
                    replies = None
                    if (
                        reply is not None
                        and (reply.command != CONTENT_DOWNLOAD or parse_content_source(reply) is not None)
                        and late_replies
                    ):
                        # The battery's or the source's answer, late: the command's is still to come.
                        late_replies -= 1
                        replies = asyncio.create_task(_read_reply(reader, max(1.0, deadline - loop.time())))
                    elif reply is not None and reply.command == CONTENT_DOWNLOAD:
                        if not reply.ack:
                            raise DisplayError(f"The display refused the content download (NAK {reply.payload.hex()})")
                        acked = True
                if loop.time() >= deadline:
                    if acked:
                        raise DisplayError(
                            f"The display took the command but did not download the picture in {int(serve_window)} s "
                            f"(can it reach {content_url.split('/api/')[0]}?)"
                        )
                    raise DisplayError("The display did not answer the content download command")
                await asyncio.sleep(poll_seconds)
        finally:
            if replies is not None and not replies.done():
                replies.cancel()
                try:
                    await replies
                except (asyncio.CancelledError, Exception):
                    pass
    finally:
        await _close(writer)

    # The display plays its content source alone, and kept the picture
    # whatever that is: on Phone it shows. Set after the download, so the
    # switch shows this picture and not the one before it, on a connection of
    # its own. Nothing rides on it.
    if result.content_source is not None and result.content_source != SOURCE_PHONE:
        result.content_source_after = await _set_content_source(host, port, pin, SOURCE_PHONE)
    return result


async def _close(writer: asyncio.StreamWriter) -> None:
    writer.close()
    try:
        await asyncio.wait_for(writer.wait_closed(), 2.0)
    except (asyncio.TimeoutError, OSError, ssl.SSLError):
        pass


async def _set_content_source(host: str, port: int, pin: str, source: int) -> int | None:
    """The display's content source set to `source`: what it plays afterwards,
    None when it did not say."""
    try:
        reader, writer = await _connect(host, port, None, 0.0)
    except DisplayUnreachable:
        return None
    try:
        await _authenticate(reader, writer, pin, port)
        writer.write(content_source_command(source))
        await writer.drain()
        if not (await _read_reply(reader, BATTERY_TIMEOUT_SECONDS)).ack:
            return None
        writer.write(content_source_command())
        await writer.drain()
        return parse_content_source(await _read_reply(reader, BATTERY_TIMEOUT_SECONDS))
    except (DisplayError, OSError, asyncio.TimeoutError, ssl.SSLError):
        return None
    finally:
        await _close(writer)
