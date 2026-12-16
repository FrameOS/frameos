from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509

# Reads embedded/esp32/sdkconfig.defaults and the file of roots it names.
#
# The firmware trusts ESP-IDF's "common" list of CAs and the roots in
# extra_ca_roots.pem, nothing else: a host whose CA is in neither cannot be
# reached from any ESP32 (www.gutenberg.org moved to SSL.com in October 2026
# and the ePub reader could get no book).

ESP32 = Path(__file__).resolve().parents[4] / "embedded" / "esp32"
BLOCK = re.compile(r"^-----BEGIN CERTIFICATE-----\n.*?^-----END CERTIFICATE-----\n", re.S | re.M)


def _roots() -> list[x509.Certificate]:
    config = (ESP32 / "sdkconfig.defaults").read_text()
    assert "CONFIG_MBEDTLS_CUSTOM_CERTIFICATE_BUNDLE=y" in config
    match = re.search(r'^CONFIG_MBEDTLS_CUSTOM_CERTIFICATE_BUNDLE_PATH="([^"]+)"$', config, re.M)
    assert match, "sdkconfig.defaults names no file of extra roots"
    return [x509.load_pem_x509_certificate(block.encode()) for block in BLOCK.findall((ESP32 / match.group(1)).read_text())]


def test_every_extra_root_is_a_root_with_years_to_go():
    roots = _roots()
    for root in roots:
        name = root.subject.rfc4514_string()
        assert root.subject == root.issuer, f"{name} is no root: the bundle keeps a root's name and key"
        assert root.extensions.get_extension_for_class(x509.BasicConstraints).value.ca, name
        assert root.not_valid_after_utc > datetime.now(timezone.utc) + timedelta(days=365), f"{name} runs out soon"
    assert len({root.subject for root in roots}) == len(roots)


def test_project_gutenbergs_chain_ends_in_the_bundle():
    # Its server sends SSL.com's new root signed by the old one, and mbedTLS
    # follows that to the old one: the new root alone was refused.
    names = {
        attribute.value
        for root in _roots()
        for attribute in root.subject.get_attributes_for_oid(x509.NameOID.COMMON_NAME)
    }
    assert {"SSL.com Root Certification Authority RSA", "SSL.com TLS RSA Root CA 2022"} <= names
