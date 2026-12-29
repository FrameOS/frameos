"""Personal API tokens: minted behind a browser session and the password,
shown once, accepted wherever a login is, read-only ones refused for
mutations, revocable, expiring."""
import datetime

import pytest
from sqlalchemy.orm import Session

from app.models.api_token import ApiToken
from app.models import new_frame
from app.models.frame import Frame


async def mint(client, name="laptop", access="full", password="testpassword", **extra):
    body = {"name": name, "access": access, **extra}
    if password is not None:
        body["current_password"] = password
    return await client.post("/api/user/api_tokens", json=body)


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_mint_needs_the_password_and_returns_the_secret_once(async_client, db: Session):
    refused = await mint(async_client, password=None)
    assert refused.status_code == 400
    assert "password" in refused.json()["detail"].lower()

    wrong = await mint(async_client, password="nope")
    assert wrong.status_code == 400

    response = await mint(async_client, name="  laptop  ")
    assert response.status_code == 201, response.text
    payload = response.json()
    assert payload["token"].startswith("fb_api_")
    assert payload["api_token"]["name"] == "laptop"
    assert payload["api_token"]["access"] == "full"
    assert payload["api_token"]["hint"] == payload["token"][: len("fb_api_") + 4]
    assert payload["api_token"]["expires_at"] is not None

    listing = (await async_client.get("/api/user/api_tokens")).json()
    assert [row["id"] for row in listing["api_tokens"]] == [payload["api_token"]["id"]]
    assert listing["live_count"] == 1
    assert listing["can_create"] is True
    assert listing["mcp_url"].endswith("/api/mcp")
    assert listing["default_ttl_days"] == 365
    # Only the hash is stored.
    row = db.query(ApiToken).one()
    assert payload["token"] not in (row.token_hash, row.hint)


@pytest.mark.asyncio
async def test_token_is_accepted_wherever_the_login_is(async_client, db: Session, redis):
    token = (await mint(async_client)).json()["token"]
    await new_frame(db, redis, "Kitchen", "localhost", "localhost")

    me = await async_client.get("/api/user", headers=bearer(token))
    assert me.status_code == 200
    assert me.json()["email"] == "test@example.com"

    frames = await async_client.get("/api/frames", headers=bearer(token))
    assert frames.status_code == 200
    assert [frame["name"] for frame in frames.json()["frames"]] == ["Kitchen"]

    # The cookie-or-bearer routes on api_open honour it too.
    image = await async_client.get(
        f"/api/projects/{async_client.project_id}/frames/{frames.json()['frames'][0]['id']}/scene_images/nope",
        headers=bearer(token),
    )
    assert image.status_code == 200

    db.expire_all()
    assert db.query(ApiToken).one().last_used_at is not None


@pytest.mark.asyncio
async def test_read_only_token_may_only_read(async_client, db: Session, redis):
    token = (await mint(async_client, access="read_only")).json()["token"]
    assert token.startswith("fb_apiro_")
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")

    assert (await async_client.get(f"/api/frames/{frame.id}", headers=bearer(token))).status_code == 200

    refused = await async_client.post(f"/api/frames/{frame.id}", json={"name": "Hall"}, headers=bearer(token))
    assert refused.status_code == 403
    assert refused.json()["detail"]["error"] == "read_only_token"
    db.expire_all()
    stored = db.get(Frame, frame.id)
    assert stored is not None and stored.name == "Kitchen"


@pytest.mark.asyncio
async def test_token_cannot_mint_tokens_or_change_the_login(async_client, db: Session):
    token = (await mint(async_client)).json()["token"]

    minted = await async_client.post(
        "/api/user/api_tokens", json={"name": "escalation", "current_password": "testpassword"}, headers=bearer(token)
    )
    assert minted.status_code == 403
    assert minted.json()["detail"]["error"] == "api_token_not_allowed"

    password = await async_client.post(
        "/api/user/password",
        json={"current_password": "testpassword", "password": "newpassword1", "password2": "newpassword1"},
        headers=bearer(token),
    )
    assert password.status_code == 403
    assert password.json()["detail"]["error"] == "api_token_not_allowed"

    email = await async_client.post(
        "/api/user/email", json={"email": "other@example.com", "current_password": "testpassword"}, headers=bearer(token)
    )
    assert email.status_code == 403
    assert db.query(ApiToken).count() == 1


@pytest.mark.asyncio
async def test_revoked_expired_and_forged_tokens_are_refused(async_client, db: Session):
    created = (await mint(async_client)).json()
    token = created["token"]
    assert (await async_client.get("/api/user", headers=bearer(token))).status_code == 200

    # A token may revoke itself.
    revoked = await async_client.delete(f"/api/user/api_tokens/{created['api_token']['id']}", headers=bearer(token))
    assert revoked.status_code == 200
    assert (await async_client.get("/api/user", headers=bearer(token))).status_code == 401
    again = await async_client.delete(f"/api/user/api_tokens/{created['api_token']['id']}")
    assert again.status_code == 404
    listing = (await async_client.get("/api/user/api_tokens")).json()
    assert listing["api_tokens"][0]["revoked_at"] is not None
    assert listing["live_count"] == 0

    expired = (await mint(async_client, name="old")).json()
    row = db.query(ApiToken).filter(ApiToken.id == expired["api_token"]["id"]).one()
    row.expires_at = datetime.datetime.utcnow() - datetime.timedelta(minutes=1)
    db.commit()
    assert (await async_client.get("/api/user", headers=bearer(expired["token"]))).status_code == 401

    # A full-access prefix on a row that says read_only is a forgery.
    forged = (await mint(async_client, name="forged")).json()
    row = db.query(ApiToken).filter(ApiToken.id == forged["api_token"]["id"]).one()
    row.access = "read_only"
    db.commit()
    assert (await async_client.get("/api/user", headers=bearer(forged["token"]))).status_code == 401

    assert (await async_client.get("/api/user", headers=bearer("fb_api_not-a-token"))).status_code == 401


@pytest.mark.asyncio
async def test_expiry_bounds_and_the_per_user_cap(async_client, monkeypatch):
    assert (await mint(async_client, expires_in_days=0)).status_code == 422
    assert (await mint(async_client, expires_in_days=400)).status_code == 422
    assert (await mint(async_client, expires_in_days=None)).status_code == 201

    monkeypatch.setattr("app.api.api_tokens.MAX_API_TOKENS_PER_USER", 1)
    capped = await mint(async_client, name="second")
    assert capped.status_code == 400
    assert "Revoke one first" in capped.json()["detail"]


@pytest.mark.asyncio
async def test_tokens_need_a_login(no_auth_client):
    assert (await no_auth_client.get("/api/user/api_tokens")).status_code == 401
    assert (await no_auth_client.post("/api/user/api_tokens", json={"name": "x"})).status_code == 401


CLOUD_LINK_MUTATIONS = [
    "/api/cloud/provider",
    "/api/cloud/connect",
    "/api/cloud/poll",
    "/api/cloud/disconnect",
    "/api/cloud/identity/link",
    "/api/cloud/identity/unlink",
    "/api/cloud/local-fallback",
    "/api/cloud/backup-features",
    "/api/cloud/features",
    "/api/cloud/features/cancel",
    "/api/cloud/backup-key/import",
]


@pytest.mark.asyncio
async def test_token_cannot_change_the_cloud_link_or_how_the_owner_signs_in(async_client):
    """Linking the install to a provider, binding a cloud identity to the
    owner and switching the password off are how a session is made: with a
    token alone they would outlive the token."""
    token = (await mint(async_client)).json()["token"]

    for path in CLOUD_LINK_MUTATIONS:
        refused = await async_client.post(path, json={}, headers=bearer(token))
        assert refused.status_code == 403, path
        assert refused.json()["detail"]["error"] == "api_token_not_allowed", path

    recovery = await async_client.get("/api/cloud/backup-key", headers=bearer(token))
    assert recovery.status_code == 403
    assert recovery.json()["detail"]["error"] == "api_token_not_allowed"

    # The browser session still reaches them (no link here, so not a 403).
    assert (await async_client.post("/api/cloud/disconnect")).status_code != 403
    assert (await async_client.get("/api/cloud/backup-key")).status_code == 409


APPROVAL_FIELDS = ("user_code", "verification_uri", "verification_uri_complete")


@pytest.mark.asyncio
async def test_token_reads_the_cloud_status_without_the_code_that_approves_a_link(async_client, db: Session):
    """The code a pending link shows is the whole approval: whoever enters it
    on the provider decides which cloud account the install answers to. A
    token starts no link, and reads none to finish either."""
    from app.models.cloud import CloudBackendLink

    full = (await mint(async_client, name="script")).json()["token"]
    read_only = (await mint(async_client, access="read_only")).json()["token"]
    provider = "https://cloud.frameos.net"
    pending = {
        "device_code": "device-code-1",
        "user_code": "ABCD-1234",
        "verification_uri": f"{provider}/device",
        "verification_uri_complete": f"{provider}/device?code=ABCD-1234",
        "expires_at": datetime.datetime.utcnow() + datetime.timedelta(minutes=10),
    }
    link = CloudBackendLink(provider_url=provider, status="connecting", **pending)
    db.add(link)
    db.commit()

    async def status(token: str | None = None) -> dict:
        response = await async_client.get("/api/cloud/status", headers=bearer(token) if token else None)
        assert response.status_code == 200, response.text
        return response.json()

    def without_codes(payload: dict, key: str) -> dict:
        return {**payload, key: {**payload[key], **{field: None for field in APPROVAL_FIELDS}}}

    # A link waiting for its approval.
    session = await status()
    assert session["status"] == "connecting"
    assert session["connection"]["user_code"] == "ABCD-1234"
    assert session["connection"]["verification_uri_complete"].endswith("ABCD-1234")
    for token in (full, read_only):
        seen = await status(token)
        assert "ABCD-1234" not in str(seen)
        # Everything else is what the session reads: that a link is waiting, and until when.
        assert seen == without_codes(session, "connection")
        assert seen["connection"]["expires_at"] == session["connection"]["expires_at"]

    # A connected link with a feature change waiting for its approval.
    link.status = "connected"
    link.scope = "backend:link backend:read"
    link.linked_client_id = "lc-1"
    link.cloud_account_email = "owner@example.com"
    db.commit()
    session = await status()
    assert session["status"] == "connected"
    assert session["upgrade"]["user_code"] == "ABCD-1234"
    for token in (full, read_only):
        seen = await status(token)
        assert "ABCD-1234" not in str(seen)
        assert seen == without_codes(session, "upgrade")
        assert seen["link"]["account_email"] == "owner@example.com"

    # Nothing waiting: a token reads what the session reads.
    link.device_code = None
    link.user_code = None
    link.verification_uri = None
    link.verification_uri_complete = None
    link.expires_at = None
    db.commit()
    session = await status()
    assert "upgrade" not in session
    assert await status(full) == session
    assert await status(read_only) == session


@pytest.mark.asyncio
async def test_read_only_token_reads_no_credentials(async_client, db: Session, redis):
    read_only = (await mint(async_client, access="read_only")).json()["token"]
    full = (await mint(async_client, name="script")).json()["token"]
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    frame.ssh_pass = "hunter2"
    frame.network = {"wifiSSID": "home", "wifiPassword": "wifi-secret"}
    frame.frame_admin_auth = {"enabled": True, "user": "admin", "pass": "admin-secret"}
    db.commit()

    # The session and a full token see the frame as before.
    for headers in ({}, bearer(full)):
        whole = (await async_client.get(f"/api/frames/{frame.id}", headers=headers)).json()["frame"]
        assert whole["ssh_pass"] == "hunter2"
        assert whole["server_api_key"] and whole["frame_access_key"]
        assert whole["network"]["wifiPassword"] == "wifi-secret"

    one = (await async_client.get(f"/api/frames/{frame.id}", headers=bearer(read_only))).json()["frame"]
    listed = (await async_client.get("/api/frames", headers=bearer(read_only))).json()["frames"][0]
    for seen in (one, listed):
        assert seen["name"] == "Kitchen"
        for key in ("ssh_pass", "server_api_key", "frame_access_key"):
            assert not seen.get(key), key
        assert seen["network"] == {"wifiSSID": "home"}
        assert seen["frame_admin_auth"]["user"] == "admin"
        assert "pass" not in seen["frame_admin_auth"]
        assert "hunter2" not in str(seen) and "admin-secret" not in str(seen)

    # Stored service keys: revealed to the browser's preview, to no token.
    saved = await async_client.post("/api/settings", json={"openAI": {"apiKey": "sk-test-1234567890"}})
    assert saved.status_code == 200
    assert (await async_client.get("/api/settings?reveal=1")).json()["openAI"]["apiKey"] == "sk-test-1234567890"
    for token in (read_only, full):
        masked = await async_client.get("/api/settings?reveal=1", headers=bearer(token))
        assert masked.status_code == 200
        assert "sk-test-1234567890" not in masked.text

    preview_keys = f"/api/frames/{frame.id}/scene_preview_settings"
    assert (await async_client.get(preview_keys)).status_code == 200
    for token in (read_only, full):
        refused = await async_client.get(preview_keys, headers=bearer(token))
        assert refused.status_code == 403
        assert refused.json()["detail"]["error"] == "api_token_not_allowed"

    # A backup of every frame with its credentials: a full token's script
    # may take one, a read-only token may not.
    export = await async_client.get("/api/backup/export", headers=bearer(read_only))
    assert export.status_code == 403
    assert export.json()["detail"]["error"] == "read_only_token"
    assert (await async_client.get("/api/backup/export", headers=bearer(full))).status_code == 200

    provisioning = await async_client.get(
        f"/api/frames/{frame.id}/embedded/provisioning", headers=bearer(read_only)
    )
    assert provisioning.status_code == 403
    assert provisioning.json()["detail"]["error"] == "read_only_token"


@pytest.mark.asyncio
async def test_a_read_only_token_pings_and_reads_nothing_else_of_the_frame(async_client, db, redis, monkeypatch):
    """The HTTP ping goes out with the frame's key and hands the answer back,
    so its path is a read of any route of the frame."""
    from app.api import frames as frames_api

    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    asked = []

    async def fetch(frame, redis, *, path, method="GET", **kwargs):
        asked.append(path)
        return 200, b"pong", {}

    monkeypatch.setattr(frames_api, "_fetch_frame_http_bytes", fetch)
    url = f"/api/frames/{frame.id}/ping"
    reader = bearer((await mint(async_client, access="read_only")).json()["token"])
    assert (await async_client.get(url, params={"mode": "http"}, headers=reader)).json()["ok"] is True
    refused = await async_client.get(url, params={"mode": "http", "path": "/states"}, headers=reader)
    assert refused.status_code == 403
    assert refused.json()["detail"]["error"] == "read_only_token"
    assert asked == ["/ping"]

    # The owner's own path in the Ping panel, and a full token's.
    assert (await async_client.get(url, params={"mode": "http", "path": "/states"})).status_code == 200
    assert asked == ["/ping", "/states"]
