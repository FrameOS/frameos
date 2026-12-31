from __future__ import annotations

import asyncio
from http import HTTPStatus
import ipaddress
import re
import ssl
from typing import Any, Optional

import httpx
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.x509.oid import NameOID
from fastapi import HTTPException

from app.models.frame import Frame, is_linked_frame, normalize_https_proxy
from app.utils.env import get_env_float, get_env_int
from app.utils.events_contract_gen import REFUSED_BY_ORIGIN
from app.utils.network import assert_target_allowed, is_safe_host
from app.utils.remote_exec import _use_remote
from app.ws.remote_ws import http_get_on_frame
from arq import ArqRedis as Redis


FRAME_HTTP_MAX_CONCURRENCY = get_env_int("FRAME_HTTP_MAX_CONCURRENCY", 200)
FRAME_HTTP_TIMEOUT = httpx.Timeout(
    connect=get_env_float("FRAME_HTTP_CONNECT_TIMEOUT", 10.0),
    read=get_env_float("FRAME_HTTP_READ_TIMEOUT", 20.0),
    write=get_env_float("FRAME_HTTP_WRITE_TIMEOUT", 20.0),
    pool=get_env_float("FRAME_HTTP_POOL_TIMEOUT", 10.0),
)
_frame_http_semaphore = asyncio.Semaphore(FRAME_HTTP_MAX_CONCURRENCY)
FRAME_HTTP_RETRIES = get_env_int("FRAME_HTTP_RETRIES", 2)
# The largest body the backend buffers from a frame (screenshots, asset
# downloads); anything bigger is dropped mid-stream instead of held in RAM.
FRAME_HTTP_MAX_RESPONSE_BYTES = get_env_int("FRAME_HTTP_MAX_RESPONSE_BYTES", 64 * 1024 * 1024)
FRAME_HTTP_READ_CHUNK_BYTES = 256 * 1024
DEFAULT_FRAME_HTTPS_PROXY_PORT = 8443


def _build_frame_path(
    frame: Frame,
    path: str,
    method: str = "GET",
) -> str:
    """
    Build the relative path used when talking to the device.

    * For **GET** we keep the historical `?k=` query parameter so the
      WebSocket remote (which cannot add headers) can authenticate.
    * For **POST** and every other verb we **omit** the query parameter
      – the plain-HTTP fallback is able to use the `Authorization`
      header instead.
    """
    if not is_safe_host(frame.frame_host):
        raise HTTPException(status_code=400, detail="Unsafe frame host")

    if (
        method == "GET"
        and frame.frame_access not in ("public", "protected")
        and frame.frame_access_key
    ):
        sep = "&" if "?" in path else "?"
        path = f"{path}{sep}k={frame.frame_access_key}"
    return path


_ACCESS_KEY_PARAM = re.compile(r"([?&]k=)[^&#\s]*")


def redact_access_key(text: str, frame: Frame | None = None) -> str:
    """`text` with the frame access key a GET URL carries (`?k=`, above)
    taken out: a URL goes into error details, which the UI shows and the
    frame's log keeps. The key itself is taken out too wherever else it
    appears (an exception's own message may quote the URL)."""
    redacted = _ACCESS_KEY_PARAM.sub(r"\1[redacted]", text)
    key = getattr(frame, "frame_access_key", None) if frame is not None else None
    if isinstance(key, str) and len(key) >= 8:
        redacted = redacted.replace(key, "[redacted]")
    return redacted


def _frame_scheme_port(frame: Frame) -> tuple[str, int]:
    https_proxy = normalize_https_proxy(frame.https_proxy)
    if https_proxy.get("enable"):
        https_port = https_proxy.get("port") or 0
        return "https", https_port if https_port > 0 else DEFAULT_FRAME_HTTPS_PROXY_PORT
    return "http", frame.frame_port


def _build_frame_url(frame: Frame, path: str, method: str) -> str:
    """Return full http://host:port/… URL (adds access key when required)."""
    if not is_safe_host(frame.frame_host):
        raise HTTPException(status_code=400, detail="Unsafe frame host")

    scheme, port = _frame_scheme_port(frame)
    url = f"{scheme}://{frame.frame_host}:{port}{_build_frame_path(frame, path, method)}"
    return url


def _embedded_last_boot_ip(frame: Frame) -> str | None:
    if (frame.mode or "rpios") != "embedded":
        return None
    embedded = frame.embedded if isinstance(frame.embedded, dict) else {}
    last_boot = embedded.get("lastBoot")
    if not isinstance(last_boot, dict):
        return None
    ip = last_boot.get("ip")
    if not isinstance(ip, str) or not ip.strip() or not is_safe_host(ip):
        return None
    return ip.strip()


def _is_embedded_frame(frame: Frame) -> bool:
    return (frame.mode or "rpios") == "embedded"


def _ip_address(host: str):
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def _build_direct_frame_url(frame: Frame, host: str, scheme: str, port: int, path: str, method: str) -> str:
    if not is_safe_host(host):
        raise HTTPException(status_code=400, detail="Unsafe frame host")
    return f"{scheme}://{host}:{port}{_build_frame_path(frame, path, method)}"


def _https_certificate_covers_target(frame: Frame, host: str) -> bool:
    target_ip = _ip_address(host)
    if target_ip is None:
        return True

    https_proxy = normalize_https_proxy(frame.https_proxy)
    cert_pem = (https_proxy.get("certs", {}).get("server") or "").strip()
    if not https_proxy.get("enable") or not cert_pem:
        return True

    try:
        cert = x509.load_pem_x509_certificate(cert_pem.encode("utf-8"))
    except ValueError:
        return True

    try:
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    except x509.ExtensionNotFound:
        san = None

    if san is not None:
        return target_ip in san.get_values_for_type(x509.IPAddress)

    # CNs are truncated to X.509's 64-char cap at generation time (utils/tls.py).
    return any(
        attr.value in (host, host[:64])
        for attr in cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME)
    )


def _add_direct_candidate(
    candidates: list[tuple[str, Any]],
    frame: Frame,
    host: str,
    scheme: str,
    port: int,
    path: str,
    method: str,
    verify: Any,
) -> None:
    url = _build_direct_frame_url(frame, host, scheme, port, path, method)
    if not any(existing_url == url for existing_url, _ in candidates):
        candidates.append((url, verify))


def _frame_http_direct_candidates(frame: Frame, path: str, method: str) -> list[tuple[str, Any]]:
    """Where to try this frame, in order, each with how its TLS is checked.

    An ESP32's address moves (DHCP) while its row keeps the old one, so an
    embedded frame is also tried at the address it last booted from. Without
    TLS that is plain http, as the frame's own address is.

    With TLS on (`https_proxy.enable`) nothing is ever tried over plain http:
    the request carries the frame's bearer, and a fallback that any connect
    error reaches is one someone on the LAN can force by resetting the https
    port. The other address is tried over https instead, and since a frame's
    certificate names the address it had when the certificate was made, that
    try (and the frame's own address, when the certificate does not cover
    it) is checked against the certificate itself rather than the name
    (`_pinned_verify`)."""
    scheme, port = _frame_scheme_port(frame)
    candidates: list[tuple[str, Any]] = []
    verify = _httpx_verify(frame)
    original_url = _build_direct_frame_url(frame, frame.frame_host, scheme, port, path, method)
    boot_ip = _embedded_last_boot_ip(frame)

    if scheme != "https":
        candidates.append((original_url, verify))
        if boot_ip:
            _add_direct_candidate(candidates, frame, boot_ip, "http", int(frame.frame_port or 80), path, method, True)
        return candidates

    pinned = _pinned_verify(frame) if _is_embedded_frame(frame) else None
    covered = _https_certificate_covers_target(frame, frame.frame_host)
    candidates.append((original_url, verify if covered or pinned is None else pinned))
    if boot_ip:
        _add_direct_candidate(candidates, frame, boot_ip, "https", port, path, method, pinned or verify)
    return candidates


def _pinned_verify(frame: Frame) -> Any:
    """A TLS context that accepts exactly the server certificate this
    backend holds for the frame, at whatever address answers with its key.
    None when no certificate is stored (then the ordinary check applies)."""
    https_proxy = normalize_https_proxy(frame.https_proxy)
    cert_pem = (https_proxy.get("certs", {}).get("server") or "").strip()
    if not https_proxy.get("enable") or not cert_pem:
        return None
    try:
        # The leaf alone: a PEM that also carries its issuers must not make
        # every certificate they signed pass.
        leaf = x509.load_pem_x509_certificates(cert_pem.encode("utf-8"))[0]
    except (ValueError, IndexError):
        return None
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_REQUIRED
    # Lets a certificate that is not a CA be the trust anchor.
    context.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    context.load_verify_locations(cadata=leaf.public_bytes(serialization.Encoding.PEM).decode("ascii"))
    return context


def _httpx_verify(frame: Frame):
    https_proxy = normalize_https_proxy(frame.https_proxy)
    if not https_proxy.get("enable"):
        return True
    ca_cert = (https_proxy.get("certs", {}).get("client_ca") or "").strip()
    if not ca_cert:
        return True

    context = ssl.create_default_context()
    context.load_verify_locations(cadata=ca_cert)
    return context


def _tls_connect_error_detail(frame: Frame, error: str) -> Optional[str]:
    lower_error = error.lower()
    if "certificate_verify_failed" not in lower_error and "certificate verify failed" not in lower_error:
        return None

    if "hostname mismatch" in lower_error:
        return (
            "TLS hostname verification failed while connecting to frame. "
            f"The certificate does not match frame host '{frame.frame_host}'. "
            "Regenerate frame TLS material (or upload a certificate that includes this host in SAN/CN) "
            "and redeploy."
        )
    if "ip address mismatch" in lower_error:
        return (
            "TLS ip address verification failed while connecting to frame. "
            f"The certificate does not match frame ip '{frame.frame_host}'. "
            "Regenerate frame TLS material (or upload a certificate that includes this ip in SAN/CN) "
            "and redeploy."
        )

    return (
        "TLS verification failed while connecting to frame. "
        "Set frame.https_proxy.certs.client_ca to the issuing CA certificate."
    )


# Verbs the frame treats as control-plane work rather than scene events.
# The runtime (server/auth.nim `isControlEvent`) refuses the frame access key
# — the QR-printed viewer credential — on these and wants an admin session or
# the frame's serverApiKey, the secret only the backend and the frame share.
# Which ones is the event contract's (docs/events-contract.json): what the
# `http:write` origin may not emit.
_CONTROL_EVENT_NAMES = REFUSED_BY_ORIGIN["http:write"]

# What a Linux frame answers in full only to an admin session or this key
# (server/auth.nim `hasControlReadAccess`): the scene JSON itself, and the
# secret-typed fields of a scene's public state, which the access key no
# longer reads. A runtime from before that rule ignores the header and takes
# the `?k=` these GETs still carry.
_CONTROL_READ_PATHS = ("/getUploadedScenes", "/state", "/states")


def _is_control_path(path: str) -> bool:
    bare = path.split("?", 1)[0].rstrip("/")
    if bare in ("/uploadScenes", "/reload") or bare in _CONTROL_READ_PATHS:
        return True
    if bare.startswith("/event/"):
        return bare[len("/event/") :] in _CONTROL_EVENT_NAMES
    return False


def _auth_headers(
    frame: Frame,
    hdrs: Optional[dict[str, str]] = None,
    *,
    prefer_server_key: bool = False,
) -> dict[str, str]:
    """
    Inject HTTP Authorization header when the frame is not public.

    Embedded frames always take the serverApiKey. Linux frames take the
    frame access key (what the viewer-facing routes check), except when the
    caller asks for the server key — the control-plane paths above, which
    newer runtimes refuse the access key on.
    """
    hdrs = dict(hdrs or {})
    if frame.server_api_key and (_is_embedded_frame(frame) or prefer_server_key):
        hdrs.setdefault("Authorization", f"Bearer {frame.server_api_key}")
    elif frame.frame_access != "public" and frame.frame_access_key:
        hdrs.setdefault("Authorization", f"Bearer {frame.frame_access_key}")
    return hdrs


def _legacy_control_fallback_headers(
    frame: Frame, hdrs: Optional[dict[str, str]]
) -> Optional[dict[str, str]]:
    """Headers for the one retry a 401 on a control path gets.

    A Linux frame running a release from before the runtime learned to accept
    `Bearer serverApiKey` on /uploadScenes and /event/* answers 401 to it and
    still wants the access key. Retrying with the access key keeps every
    already-deployed frame working until it is redeployed; a frame that
    refuses both is a real 401."""
    if _is_embedded_frame(frame) or not frame.server_api_key:
        return None
    if frame.frame_access == "public" or not frame.frame_access_key:
        return None
    if hdrs and "Authorization" in hdrs:
        return None
    fallback = dict(hdrs or {})
    fallback["Authorization"] = f"Bearer {frame.frame_access_key}"
    return fallback


async def _fetch_frame_http_bytes(
    frame: Frame,
    redis: Redis,
    *,
    path: str,
    method: str = "GET",
    body: bytes | str | None = None,
    headers: Optional[dict[str, str]] = None,
    timeout: Optional[httpx.Timeout] = None,
    attempts: Optional[int] = None,
) -> tuple[int, bytes, dict[str, str]]:
    """Fetch *path* from the frame returning (status, body-bytes, headers).

    `timeout` overrides FRAME_HTTP_TIMEOUT for requests that legitimately
    take long (e.g. asset uploads crawling over a weak WiFi link);
    `attempts` overrides FRAME_HTTP_RETRIES for a request that must answer
    fast or not at all (a nudge to a frame that may be asleep)."""
    if is_linked_frame(frame):
        # No address and no key of ours on it: its own socket to us is the
        # one way there, and every request here is a verb on it.
        from app.utils.frame_link_transport import fetch_over_link

        return await fetch_over_link(frame, redis, path=path, method=method, body=body, timeout=timeout)
    control = _is_control_path(path)
    hdrs = _auth_headers(frame, headers, prefer_server_key=control)
    result = await _fetch_frame_http_bytes_once(
        frame, redis, path=path, method=method, body=body, headers=hdrs, timeout=timeout, attempts=attempts
    )
    if control and result[0] == HTTPStatus.UNAUTHORIZED:
        fallback = _legacy_control_fallback_headers(frame, headers)
        if fallback is not None:
            result = await _fetch_frame_http_bytes_once(
                frame,
                redis,
                path=path,
                method=method,
                body=body,
                headers=fallback,
                timeout=timeout,
                attempts=attempts,
            )
    return result


async def _read_response_capped(response: Any, url: str) -> bytes:
    """The body of a streamed response, refused past FRAME_HTTP_MAX_RESPONSE_BYTES
    (on the declared length first, then on what actually arrives)."""
    declared = str(response.headers.get("content-length") or "")
    if declared.isdigit() and int(declared) > FRAME_HTTP_MAX_RESPONSE_BYTES:
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Frame response from {url} exceeds {FRAME_HTTP_MAX_RESPONSE_BYTES} bytes",
        )
    chunks: list[bytes] = []
    total = 0
    async for chunk in response.aiter_bytes(FRAME_HTTP_READ_CHUNK_BYTES):
        total += len(chunk)
        if total > FRAME_HTTP_MAX_RESPONSE_BYTES:
            raise HTTPException(
                status_code=HTTPStatus.BAD_GATEWAY,
                detail=f"Frame response from {url} exceeds {FRAME_HTTP_MAX_RESPONSE_BYTES} bytes",
            )
        chunks.append(chunk)
    return b"".join(chunks)


async def _fetch_frame_http_bytes_once(
    frame: Frame,
    redis: Redis,
    *,
    path: str,
    method: str,
    body: bytes | str | None,
    headers: dict[str, str],
    timeout: Optional[httpx.Timeout],
    attempts: Optional[int] = None,
) -> tuple[int, bytes, dict[str, str]]:
    """One request with the headers exactly as given (auth already decided)."""
    if await _use_remote(frame, redis):
        remote_body: str | None
        if isinstance(body, bytes):
            remote_body = body.decode("latin1")
        else:
            remote_body = body
        resp = await http_get_on_frame(
            frame.id,
            _build_frame_path(frame, path, method),
            method=method,
            body=remote_body,
            headers=headers,
            redis=redis,
        )
        if isinstance(resp, dict):
            status = int(resp.get("status", 0))
            if resp.get("binary"):
                body = resp.get("body", b"")  # already bytes
            else:
                raw = resp.get("body", "")
                body = raw.encode("utf-8") if isinstance(raw, str) else raw
            hdrs = {
                str(k).lower(): str(v) for k, v in (resp.get("headers") or {}).items()
            }
            return status, body, hdrs
        raise HTTPException(status_code=500, detail="Bad remote response")

    # The frame address is user data: resolve it and refuse loopback /
    # link-local / reserved targets before any request (app/utils/network.py).
    await assert_target_allowed(frame.frame_host, what="Frame host")
    boot_ip = _embedded_last_boot_ip(frame)
    if boot_ip and boot_ip != frame.frame_host:
        await assert_target_allowed(boot_ip, what="Frame host")

    candidates = _frame_http_direct_candidates(frame, path, method)
    hdrs = headers
    timeout_errors = (httpx.ReadTimeout, httpx.ConnectTimeout, httpx.WriteTimeout)
    attempts = max(1, FRAME_HTTP_RETRIES if attempts is None else int(attempts))
    last_error: HTTPException | None = None
    async with _frame_http_semaphore:
        for candidate_index, (url, verify) in enumerate(candidates):
            async with httpx.AsyncClient(verify=verify) as client:
                for attempt in range(1, attempts + 1):
                    try:
                        async with client.stream(
                            method,
                            url,
                            headers=hdrs,
                            content=body,
                            timeout=timeout if timeout is not None else FRAME_HTTP_TIMEOUT,
                        ) as response:
                            content = await _read_response_capped(response, redact_access_key(url, frame))
                            return response.status_code, content, dict(response.headers)
                    except timeout_errors:
                        if attempt < attempts:
                            await asyncio.sleep(0.15 * attempt)
                            continue
                        last_error = HTTPException(
                            status_code=HTTPStatus.REQUEST_TIMEOUT,
                            detail=f"Timeout to {redact_access_key(url, frame)}",
                        )
                    except HTTPException:
                        # Our own verdict (an over-cap body): not a transport error.
                        raise
                    except httpx.PoolTimeout:
                        raise HTTPException(
                            status_code=HTTPStatus.SERVICE_UNAVAILABLE,
                            detail="Frame request queue is saturated",
                        )
                    except httpx.ConnectError as exc:
                        if detail := _tls_connect_error_detail(frame, str(exc)):
                            last_error = HTTPException(
                                status_code=HTTPStatus.BAD_GATEWAY,
                                detail=detail,
                            )
                            break
                        last_error = HTTPException(
                            status_code=HTTPStatus.BAD_GATEWAY,
                            detail=redact_access_key(str(exc), frame),
                        )
                    except Exception as exc:
                        raise HTTPException(
                            status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=redact_access_key(str(exc), frame)
                        )
                    break
            if candidate_index < len(candidates) - 1:
                continue

    if last_error is not None:
        raise last_error
    raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail="Frame request failed")
