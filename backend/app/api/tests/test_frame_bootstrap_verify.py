"""verify_release_signature, the shell function the bootstrap script runs on
the frame, against a signature minted here: the real BLAKE2b-512 prehash, the
real minisign blob layout, openssl doing the Ed25519 verify.

Needs an OpenSSL 3 `openssl` (LibreSSL, macOS's default, has no `pkeyutl
-rawin`); Homebrew's openssl@3 is tried when the PATH one is too old.
"""
from __future__ import annotations

import base64
import hashlib
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519

from app.api.frame_bootstrap import VERIFY_RELEASE_SIGNATURE_SH


def _openssl() -> str | None:
    for candidate in [shutil.which("openssl"), "/opt/homebrew/opt/openssl@3/bin/openssl", "/usr/local/opt/openssl@3/bin/openssl"]:
        if candidate and Path(candidate).is_file():
            version = subprocess.run([candidate, "version"], capture_output=True, text=True).stdout
            if version.startswith("OpenSSL 3") or version.startswith("OpenSSL 1.1"):
                return candidate
    return None


OPENSSL = _openssl()


ASSET = "frameos-2026.9.20-debian-bookworm-arm64.tar.gz"


def _minisig(
    private_key: ed25519.Ed25519PrivateKey,
    archive: bytes,
    key_id: bytes = b"\x01" * 8,
    asset: str = ASSET,
) -> str:
    """What tools/sign_firmware.py writes: the file signature, then the
    trusted comment naming the asset and the global signature over both."""
    digest = hashlib.blake2b(archive, digest_size=64).digest()
    signature = private_key.sign(digest)
    comment = f"frameos {asset}"
    return (
        "untrusted comment: signature from test key\n"
        + base64.b64encode(b"ED" + key_id + signature).decode()
        + f"\ntrusted comment: {comment}\n"
        + base64.b64encode(private_key.sign(signature + comment.encode())).decode()
        + "\n"
    )


def _spki(public_key: ed25519.Ed25519PublicKey) -> str:
    der = public_key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return base64.b64encode(der).decode()


def _run(
    tmp_path: Path, archive: bytes, minisig: str, spki: str, asset: str = ASSET
) -> subprocess.CompletedProcess[str]:
    (tmp_path / "frameos.tar.gz").write_bytes(archive)
    (tmp_path / "frameos.tar.gz.minisig").write_text(minisig)
    script = (
        "set -e\n"
        f"work_dir={tmp_path}\n"
        f"FRAMEOS_RELEASE_SIGNING_KEY_SPKI={spki}\n"
        + VERIFY_RELEASE_SIGNATURE_SH
        + f'\nverify_release_signature "{tmp_path}/frameos.tar.gz" "{tmp_path}/frameos.tar.gz.minisig" "{asset}"\n'
    )
    env = dict(os.environ)
    env["PATH"] = str(Path(OPENSSL).parent) + os.pathsep + env.get("PATH", "")
    return subprocess.run(["sh", "-c", script], capture_output=True, text=True, env=env, timeout=60)


@pytest.mark.skipif(OPENSSL is None, reason="no OpenSSL 3 binary available")
def test_valid_signature_passes(tmp_path: Path):
    key = ed25519.Ed25519PrivateKey.generate()
    archive = os.urandom(70_000)
    result = _run(tmp_path, archive, _minisig(key, archive), _spki(key.public_key()))
    assert result.returncode == 0, result.stderr
    assert "Release signature verified" in result.stdout


@pytest.mark.skipif(OPENSSL is None, reason="no OpenSSL 3 binary available")
def test_tampered_archive_is_refused(tmp_path: Path):
    key = ed25519.Ed25519PrivateKey.generate()
    archive = os.urandom(70_000)
    minisig = _minisig(key, archive)
    tampered = bytearray(archive)
    tampered[1234] ^= 0x01
    result = _run(tmp_path, bytes(tampered), minisig, _spki(key.public_key()))
    assert result.returncode != 0
    assert "does not verify" in result.stderr


@pytest.mark.skipif(OPENSSL is None, reason="no OpenSSL 3 binary available")
def test_wrong_key_is_refused(tmp_path: Path):
    key = ed25519.Ed25519PrivateKey.generate()
    other = ed25519.Ed25519PrivateKey.generate()
    archive = os.urandom(4096)
    result = _run(tmp_path, archive, _minisig(key, archive), _spki(other.public_key()))
    assert result.returncode != 0
    assert "does not verify" in result.stderr


@pytest.mark.skipif(OPENSSL is None, reason="no OpenSSL 3 binary available")
def test_non_prehashed_or_malformed_signature_is_refused(tmp_path: Path):
    key = ed25519.Ed25519PrivateKey.generate()
    archive = os.urandom(4096)
    spki = _spki(key.public_key())
    pure = _minisig(key, archive).replace(base64.b64encode(b"ED").decode()[:2], "Ed", 1)
    # Replace the blob with a pure (non-prehashed) "Ed" tag.
    digest = hashlib.blake2b(archive, digest_size=64).digest()
    blob = b"Ed" + b"\x01" * 8 + key.sign(digest)
    pure = "untrusted comment: x\n" + base64.b64encode(blob).decode() + "\n"
    result = _run(tmp_path, archive, pure, spki)
    assert result.returncode != 0
    assert "prehashed" in result.stderr

    result = _run(tmp_path, archive, "untrusted comment: only a comment\n", spki)
    assert result.returncode != 0
    assert "empty or malformed" in result.stderr

    result = _run(tmp_path, archive, "untrusted comment: x\nAAAA\n", spki)
    assert result.returncode != 0
    assert "wrong length" in result.stderr


def _assert_binding_is_enforced(run, tmp_path: Path) -> None:
    """docs/security-todo.md, "OTA signature binds archive bytes only": a
    genuine signature is good for the asset it names and nothing else."""
    key = ed25519.Ed25519PrivateKey.generate()
    archive = os.urandom(4096)
    spki = _spki(key.public_key())
    genuine = _minisig(key, archive)
    assert run(tmp_path, archive, genuine, spki).returncode == 0

    # The same signed archive offered as a newer version, or another target.
    for other in (
        "frameos-2026.9.21-debian-bookworm-arm64.tar.gz",
        "frameos-2026.9.20-debian-bookworm-armhf.tar.gz",
        "",
    ):
        result = run(tmp_path, archive, genuine, spki, asset=other)
        assert result.returncode != 0, other
        assert "refusing a signed archive offered as a different version or target" in result.stderr

    # Rewriting the comment to match breaks the global signature.
    rewritten = genuine.replace("2026.9.20", "2026.9.21")
    result = run(tmp_path, archive, rewritten, spki, asset="frameos-2026.9.21-debian-bookworm-arm64.tar.gz")
    assert result.returncode != 0
    assert "trusted comment is not signed" in result.stderr

    # A comment signed by someone else's key, under the genuine file signature.
    other_key = ed25519.Ed25519PrivateKey.generate()
    lines = genuine.splitlines()
    signature = base64.b64decode(lines[1])[10:]
    lines[3] = base64.b64encode(other_key.sign(signature + lines[2][len("trusted comment: "):].encode())).decode()
    result = run(tmp_path, archive, "\n".join(lines) + "\n", spki)
    assert result.returncode != 0
    assert "trusted comment is not signed" in result.stderr

    # No comment, two comments, no / short global signature: refused, not legacy.
    lines = genuine.splitlines()
    result = run(tmp_path, archive, "\n".join(lines[:2]) + "\n", spki)
    assert result.returncode != 0
    assert "does not say which release" in result.stderr
    result = run(tmp_path, archive, "\n".join(lines[:3] + [lines[2], lines[3]]) + "\n", spki)
    assert result.returncode != 0
    assert "does not say which release" in result.stderr
    result = run(tmp_path, archive, "\n".join(lines[:3]) + "\n", spki)
    assert result.returncode != 0
    assert "no valid global signature" in result.stderr
    result = run(tmp_path, archive, "\n".join(lines[:3] + ["AAAA"]) + "\n", spki)
    assert result.returncode != 0
    assert "no valid global signature" in result.stderr

    # CRLF line endings are line endings, not signed bytes.
    assert run(tmp_path, archive, genuine.replace("\n", "\r\n"), spki).returncode == 0


@pytest.mark.skipif(OPENSSL is None, reason="no OpenSSL 3 binary available")
def test_signature_is_bound_to_the_asset_it_names(tmp_path: Path):
    _assert_binding_is_enforced(_run, tmp_path)


def test_bootstrap_script_names_the_asset_it_verifies():
    import inspect

    from app.api import frame_bootstrap

    source = inspect.getsource(frame_bootstrap._frame_bootstrap_script)
    assert '"$work_dir/frameos.tar.gz.minisig" "${{archive_url##*/}}"' in source


# The standalone installer (scripts/frameos-setup.sh, served as frameos.net/setup.sh
# and by the cloud as /install.sh) carries its own copy of the function with
# the release key pinned as a constant. It is the install path most
# cloud-managed frames take, so it gets the same tests as the bootstrap's.
STANDALONE_INSTALLER = Path(__file__).resolve().parents[4] / "scripts" / "frameos-setup.sh"


def _standalone_verify_function() -> str:
    script = STANDALONE_INSTALLER.read_text()
    start = script.index("verify_release_signature() {")
    end = script.index("\n}\n", start) + 3
    return script[start:end]


def _standalone_key_spki() -> str:
    script = STANDALONE_INSTALLER.read_text()
    prefix = 'FRAMEOS_RELEASE_SIGNING_KEY_SPKI="'
    start = script.index(prefix) + len(prefix)
    return script[start : script.index('"', start)]


def test_standalone_installer_pins_the_release_key():
    from app.utils.release_signing import release_signing_public_key_spki_base64

    assert _standalone_key_spki() == release_signing_public_key_spki_base64()
    script = STANDALONE_INSTALLER.read_text()
    # Download, then the signature, then verify, then extract — in that order.
    download = script.index('download_file "$archive_url" "$work_dir/frameos.tar.gz"')
    minisig = script.index('download_file "$archive_url.minisig"')
    verify = script.index('verify_release_signature "$work_dir/frameos.tar.gz"')
    extract = script.index('tar -xzf "$work_dir/frameos.tar.gz"')
    assert download < minisig < verify < extract


def _run_standalone(
    tmp_path: Path, archive: bytes, minisig: str, spki: str, asset: str = ASSET
) -> subprocess.CompletedProcess[str]:
    (tmp_path / "frameos.tar.gz").write_bytes(archive)
    (tmp_path / "frameos.tar.gz.minisig").write_text(minisig)
    script = (
        "set -e\n"
        'say() { echo "$*"; }\n'
        'die() { echo "$*" >&2; exit 1; }\n'
        f"work_dir={tmp_path}\n"
        f"FRAMEOS_RELEASE_SIGNING_KEY_SPKI={spki}\n"
        + _standalone_verify_function()
        + f'\nverify_release_signature "{tmp_path}/frameos.tar.gz" "{tmp_path}/frameos.tar.gz.minisig" "{asset}"\n'
    )
    env = dict(os.environ)
    env["PATH"] = str(Path(OPENSSL).parent) + os.pathsep + env.get("PATH", "")
    return subprocess.run(["sh", "-c", script], capture_output=True, text=True, env=env, timeout=60)


@pytest.mark.skipif(OPENSSL is None, reason="no OpenSSL 3 binary available")
def test_standalone_installer_verifies_and_refuses(tmp_path: Path):
    key = ed25519.Ed25519PrivateKey.generate()
    archive = os.urandom(70_000)
    spki = _spki(key.public_key())
    result = _run_standalone(tmp_path, archive, _minisig(key, archive), spki)
    assert result.returncode == 0, result.stderr
    assert "Release signature verified" in result.stdout

    tampered = bytearray(archive)
    tampered[1234] ^= 0x01
    result = _run_standalone(tmp_path, bytes(tampered), _minisig(key, archive), spki)
    assert result.returncode != 0
    assert "does not verify" in result.stderr

    other = ed25519.Ed25519PrivateKey.generate()
    result = _run_standalone(tmp_path, archive, _minisig(key, archive), _spki(other.public_key()))
    assert result.returncode != 0
    assert "does not verify" in result.stderr


@pytest.mark.skipif(OPENSSL is None, reason="no OpenSSL 3 binary available")
def test_standalone_installer_binds_the_signature_to_the_asset(tmp_path: Path):
    _assert_binding_is_enforced(_run_standalone, tmp_path)
    script = STANDALONE_INSTALLER.read_text()
    assert '"$work_dir/frameos.tar.gz.minisig" "${archive_url##*/}"' in script


def _mode(path: Path) -> int:
    return path.stat().st_mode & 0o777


def test_the_bootstrap_writes_frame_json_for_its_owner_alone(tmp_path: Path):
    """frame.json holds the frame's keys, the admin password and the Wi-Fi:
    root's umask left it readable by every account of the host."""
    import inspect

    from app.api import frame_bootstrap

    source = inspect.getsource(frame_bootstrap._frame_bootstrap_script)
    start = source.index('install -m 0600 /dev/null "$frameos_release_dir/frame.json"')
    end = source.index('"$remote_release_dir/frame.json"\n', start) + len('"$remote_release_dir/frame.json"\n')
    script = source[start:end].replace("{config_json}", '{"serverApiKey": "k"}\n')
    release, remote = tmp_path / "release", tmp_path / "remote"
    release.mkdir()
    remote.mkdir()
    # One left by an install from before, open to all.
    (release / "frame.json").write_text("{}")
    (release / "frame.json").chmod(0o644)
    subprocess.run(
        ["sh", "-c", "set -eu; umask 022\n" + script],
        env={"PATH": os.environ["PATH"], "frameos_release_dir": str(release), "remote_release_dir": str(remote)},
        check=True,
    )
    for written in (release / "frame.json", remote / "frame.json"):
        assert written.read_text() == '{"serverApiKey": "k"}\n'
        assert _mode(written) == 0o600


def test_the_standalone_installer_writes_frame_json_for_its_owner_alone(tmp_path: Path):
    script = STANDALONE_INSTALLER.read_text()
    start = script.index("write_frame_config() {")
    function = script[start : script.index("\nPY\n}\n", start) + len("\nPY\n}\n")]
    destination = tmp_path / "frame.json"
    destination.write_text("{}")
    destination.chmod(0o644)
    subprocess.run(
        ["sh", "-c", f'set -eu; umask 022\n{function}\nwrite_frame_config "" "$1"', "sh", str(destination)],
        env={"PATH": os.environ["PATH"]},
        check=True,
    )
    assert destination.read_text().startswith("{")
    assert _mode(destination) == 0o600
    assert 'install -m 0600 "$frameos_release_dir/frame.json" "$remote_release_dir/frame.json"' in script
