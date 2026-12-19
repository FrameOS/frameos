"""Samsung MDC as a backend speaks it (app/utils/samsung_mdc.py): the same
vectors as the Linux driver's test (frameos/src/drivers/samsungEmdx/tests),
and a push to a fake display over real TLS."""

import asyncio
import datetime
import json
import ssl

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from app.utils import samsung_mdc
from app.utils.samsung_mdc import (
    SOURCE_PHONE,
    SOURCE_USB,
    DisplayError,
    DisplayUnreachable,
    battery_command,
    content_download_command,
    content_source_command,
    content_json,
    magic_packet,
    new_file_id,
    parse_battery,
    parse_byte_range,
    parse_content_source,
    parse_mac,
    parse_reply,
)

PIN = "123456"


def mdc_reply(ack: bool, command: int, payload: bytes = b"") -> bytes:
    data = (b"A" if ack else b"N") + bytes([command]) + payload
    body = b"\xff\x00" + bytes([len(data)]) + data
    return b"\xaa" + body + bytes([sum(body) % 256])


def read(reply: bytes):
    return parse_reply(reply[:4], reply[4:])


def test_the_content_download_command_is_framed_and_summed_as_mdc():
    url = "http://10.0.0.2:3000/content.json"
    command = content_download_command(url)
    assert command[0] == 0xAA and command[1] == 0xC7 and command[2] == 0
    assert command[3] == len(url) + 3
    assert command[4:6] == b"\x53\x80"
    assert command[6] == len(url)
    assert command[7:7 + len(url)] == url.encode()
    assert command[-1] == sum(command[1:-1]) % 256
    with pytest.raises(ValueError):
        content_download_command("a" * 253)


def test_a_reply_is_read_and_a_bad_checksum_is_not():
    ack = mdc_reply(True, 0xC7)
    assert read(ack).ack and read(ack).command == 0xC7
    broken = ack[:-1] + bytes([(ack[-1] + 1) % 256])
    with pytest.raises(DisplayError):
        read(broken)
    assert not read(mdc_reply(False, 0xC7)).ack


def test_the_battery_is_asked_and_read_as_an_em32dx_answered_it():
    assert battery_command() == b"\xaa\x1b\x00\x01\x73\x8f"
    battery = parse_battery(read(mdc_reply(True, 0x1B, b"\x73\x00\x01\x01\x1d\x02\x02")))
    assert battery is not None and battery.percent == 29 and battery.plugged_in
    on_cell = parse_battery(read(mdc_reply(True, 0x1B, b"\x73\x00\x01\x01\x40\x02\x01")))
    assert on_cell is not None and not on_cell.plugged_in
    assert parse_battery(read(mdc_reply(False, 0x1B, b"\x73"))) is None
    assert parse_battery(read(mdc_reply(True, 0x1B, b"\x73\x00\x01\x01\xc8\x02\x02"))) is None


def test_mac_addresses_and_the_magic_packet():
    assert parse_mac("00:11:22:aa:BB:ff") == b"\x00\x11\x22\xaa\xbb\xff"
    assert parse_mac("00-11-22-aa-bb-ff") is not None
    assert parse_mac("001122aabbff") is not None
    assert parse_mac("00:11:22:aa:bb") is None
    assert parse_mac("zz:11:22:aa:bb:ff") is None
    packet = magic_packet(parse_mac("00:11:22:aa:bb:ff"))
    assert len(packet) == 102
    assert packet[:6] == b"\xff" * 6
    assert packet[96:] == b"\x00\x11\x22\xaa\xbb\xff"


def test_byte_ranges():
    assert parse_byte_range("bytes=0-7", 100) == (0, 7)
    assert parse_byte_range("bytes=90-", 100) == (90, 99)
    assert parse_byte_range("bytes=-10", 100) == (90, 99)
    assert parse_byte_range("bytes=50-500", 100) == (50, 99)
    assert parse_byte_range("bytes=100-", 100) is None
    assert parse_byte_range("bytes=0-1,4-5", 100) is None
    assert parse_byte_range("", 100) is None


def test_content_json_is_samsungs_schedule_with_its_slashes_escaped():
    text = content_json("http://10.0.0.2:3000/t/A.png", "A", "A.png", 1234, "2026-12-02 10:00:00")
    assert "http:\\/\\/10.0.0.2:3000\\/t\\/A.png" in text
    content = json.loads(text)
    item = content["schedule"][0]["contents"][0]
    assert item["file_size"] == "1234"
    assert item["file_path"] == "/home/owner/content/Downloads/vxtplayer/epaper/mobile/contents/A/A.png"
    assert content["program_id"] == "com.samsung.ios.ePaper"
    assert content["content_type"] == "ImageContent"


def test_file_ids_are_upper_case_uuid_v4s():
    file_id = new_file_id()
    assert len(file_id) == 36 and file_id == file_id.upper()
    assert file_id[14] == "4" and file_id[19] in "89AB"


# ------------------------------------------------------------ a fake display


def display_tls_context(folder) -> ssl.SSLContext:
    """A display's TLS: its own self-signed certificate, as an EMDX has."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "EMDX")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    (folder / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (folder / "key.pem").write_bytes(
        key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(folder / "cert.pem", folder / "key.pem")
    return context


@pytest.fixture(scope="module")
def display_tls(tmp_path_factory):
    return display_tls_context(tmp_path_factory.mktemp("display"))


class FakeDisplay:
    """The display's side of a push: the greeting, TLS, the PIN, the battery
    and the content download command, answered as `mode` says."""

    def __init__(
        self, tls: ssl.SSLContext, mode: str = "ack", battery: bool = True, download=None, source: int | None = 4
    ):
        self.tls = tls
        # Its content source (4 Phone, 3 USB); None refuses the question.
        self.source = source
        self.source_asked = False
        self.source_set: int | None = None
        self.downloaded_before_set = False
        # What the display does with the content URL: fetch it (a coroutine
        # given the URL), or only say it did.
        self.download = download
        self.mode = mode
        self.battery = battery
        self.pin = b""
        self.battery_asked = False
        self.content_url = ""
        self.downloaded = False
        self.server: asyncio.AbstractServer | None = None
        self.port = 0

    async def __aenter__(self):
        self.server = await asyncio.start_server(self.handle, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *exc):
        assert self.server is not None
        self.server.close()
        await self.server.wait_closed()

    async def command(self, reader) -> bytes:
        header = await reader.readexactly(4)
        return header + await reader.readexactly(header[3] + 1)

    async def handle(self, reader, writer):
        try:
            writer.write(b"MDCSTART<<TLS>>")
            await writer.drain()
            await writer.start_tls(self.tls)
            self.pin = await reader.readexactly(6)
            if self.pin != PIN.encode():
                writer.write(b"MDCAUTH<<FAIL:0x01>>")
                await writer.drain()
                return
            writer.write(b"MDCAUTH<<PASS>>")
            await writer.drain()
            command = await self.command(reader)
            while command[1] == 0x1B or command[1] == 0xC7 and command[4] == 0x81:
                if command[1] == 0x1B:
                    self.battery_asked = command == battery_command()
                    writer.write(
                        mdc_reply(True, 0x1B, b"\x73\x00\x01\x01\x1d\x02\x02")
                        if self.battery
                        else mdc_reply(False, 0x1B, b"\x73")
                    )
                elif command == content_source_command():
                    self.source_asked = True
                    writer.write(
                        mdc_reply(False, 0xC7, b"\x81")
                        if self.source is None
                        else mdc_reply(True, 0xC7, bytes([0x81, self.source]))
                    )
                else:
                    # A second connection, after the download: the source set.
                    self.source_set = command[5]
                    self.downloaded_before_set = self.downloaded
                    self.source = command[5]
                    writer.write(mdc_reply(True, 0xC7, bytes([0x81, command[5]])))
                await writer.drain()
                command = await self.command(reader)
            self.content_url = command[7:7 + command[6]].decode()
            if self.mode == "nak":
                writer.write(mdc_reply(False, 0xC7))
            else:
                writer.write(mdc_reply(True, 0xC7))
                if self.mode == "ack":
                    if self.download is not None:
                        await self.download(self.content_url)
                    self.downloaded = True
            await writer.drain()
            await asyncio.sleep(0.5)
        except (asyncio.IncompleteReadError, ConnectionError, ssl.SSLError):
            pass
        finally:
            writer.close()


async def _push(display: FakeDisplay, pin: str = PIN, **options):
    addresses: list[str] = []

    async def url_for(local_address: str) -> str:
        addresses.append(local_address)
        return f"http://{local_address}:8989/api/frames/1/display/token/content.json"

    async def served() -> bool:
        return display.downloaded

    result = await samsung_mdc.push(
        "127.0.0.1", pin, url_for, served, port=display.port, poll_seconds=0.05, **options
    )
    return result, addresses


@pytest.mark.asyncio
async def test_a_push_hands_the_display_the_content_url_and_reads_its_battery(display_tls):
    async with FakeDisplay(display_tls) as display:
        result, addresses = await _push(display)
    assert display.pin == PIN.encode()
    assert display.battery_asked
    assert addresses == ["127.0.0.1"]
    assert display.content_url == "http://127.0.0.1:8989/api/frames/1/display/token/content.json"
    assert result.local_address == "127.0.0.1"
    assert result.battery is not None and result.battery.percent == 29 and result.battery.plugged_in


@pytest.mark.asyncio
async def test_a_push_reads_the_content_source_and_leaves_phone_as_it_is(display_tls):
    async with FakeDisplay(display_tls) as display:
        result, _ = await _push(display)
    assert display.source_asked
    assert result.content_source == SOURCE_PHONE and result.content_source_after is None
    assert display.source_set is None


@pytest.mark.asyncio
async def test_a_display_on_usb_is_put_on_phone_once_it_has_the_picture(display_tls):
    async with FakeDisplay(display_tls, source=SOURCE_USB) as display:
        result, _ = await _push(display)
    assert display.downloaded
    assert display.source_set == SOURCE_PHONE and display.downloaded_before_set
    assert result.content_source == SOURCE_USB and result.content_source_after == SOURCE_PHONE


@pytest.mark.asyncio
async def test_a_display_that_does_not_say_its_source_gets_the_picture_and_is_left_as_it_is(display_tls):
    async with FakeDisplay(display_tls, source=None) as display:
        result, _ = await _push(display)
    assert display.downloaded and display.source_asked
    assert result.content_source is None and display.source_set is None


def test_the_content_source_is_asked_set_and_read_as_an_em32dx_answered_it():
    assert content_source_command() == bytes.fromhex("aac700018149")
    assert content_source_command(SOURCE_PHONE) == bytes.fromhex("aac7000281044e")
    on_usb = mdc_reply(True, 0xC7, b"\x81\x03")
    assert parse_content_source(parse_reply(on_usb[:4], on_usb[4:])) == SOURCE_USB
    download_ack = mdc_reply(True, 0xC7, b"\x53\x01\x01")
    assert parse_content_source(parse_reply(download_ack[:4], download_ack[4:])) is None
    refused = mdc_reply(False, 0xC7, b"\x81")
    assert parse_content_source(parse_reply(refused[:4], refused[4:])) is None


@pytest.mark.asyncio
async def test_a_display_that_does_not_know_its_battery_still_gets_the_picture(display_tls):
    async with FakeDisplay(display_tls, battery=False) as display:
        result, _ = await _push(display)
    assert display.downloaded and result.battery is None


@pytest.mark.asyncio
async def test_a_wrong_pin_is_said(display_tls):
    async with FakeDisplay(display_tls) as display:
        with pytest.raises(DisplayError, match="refused the PIN"):
            await _push(display, pin="654321")


@pytest.mark.asyncio
async def test_a_refused_command_is_said(display_tls):
    async with FakeDisplay(display_tls, mode="nak") as display:
        with pytest.raises(DisplayError, match="refused the content download"):
            await _push(display)


@pytest.mark.asyncio
async def test_a_display_that_takes_the_command_and_downloads_nothing_is_said(display_tls):
    async with FakeDisplay(display_tls, mode="no-download") as display:
        with pytest.raises(DisplayError, match="did not download the picture"):
            await _push(display, serve_window=0.5)


@pytest.mark.asyncio
async def test_nothing_listening_is_a_display_asleep():
    server = await asyncio.start_server(lambda r, w: None, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    server.close()
    await server.wait_closed()

    async def url_for(local_address: str) -> str:
        raise AssertionError("no content URL for a display that is not there")

    async def served() -> bool:
        return False

    with pytest.raises(DisplayUnreachable):
        await samsung_mdc.push("127.0.0.1", PIN, url_for, served, port=port)


@pytest.mark.asyncio
async def test_a_mac_that_is_not_one_is_said_before_anything_is_sent():
    async def url_for(local_address: str) -> str:
        raise AssertionError("not reached")

    async def served() -> bool:
        return False

    with pytest.raises(DisplayError, match="MAC"):
        await samsung_mdc.push("127.0.0.1", PIN, url_for, served, mac="00:11", port=1)
