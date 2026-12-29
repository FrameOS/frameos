"""Cloud login: login handoff, identity linking, first-run setup,
and the local password fallback guard."""

import pytest

from app import config as app_config

from app.models.cloud import CloudBackendLink, CloudIdentity
from app.models.user import User
from app.utils import cloud_link

PROVIDER = "https://cloud.frameos.net"
ISSUER = "https://cloud.frameos.net"

CLAIMS = {
    "account_id": "acc-1",
    "email": "owner@example.com",
    "email_verified": True,
    "name": "Owner",
    "provider_subject": "subject-1",
    "sub": "subject-1",
}


def make_connected_link(db, scope="backend:link backend:read auth:login", local_origin="http://test"):
    link = CloudBackendLink(
        provider_url=PROVIDER,
        status="connected",
        access_token=cloud_link.encrypt_cloud_secret("link-token-secret"),
        linked_client_id="lc-1",
        token_reference="tokref-1",
        scope=scope,
        local_origin=local_origin,
        cloud_account_id="acc-1",
        cloud_account_email="owner@example.com",
    )
    db.add(link)
    db.commit()
    db.refresh(link)
    return link


@pytest.fixture
def login_handoff(monkeypatch):
    """Fake provider for the login handoff; records the start payloads."""
    calls = {"start": [], "token": []}
    responses = {
        "start": (200, {"authorization_url": f"{PROVIDER}/api/frameos/login/authorize?request=jwt", "expires_in": 600}),
        "token": (200, {"claims": dict(CLAIMS), "provider_issuer": ISSUER}),
    }

    async def fake_start(provider_url, access_token, payload):
        calls["start"].append((provider_url, access_token, payload))
        return responses["start"]

    async def fake_token(provider_url, access_token, code):
        calls["token"].append((provider_url, access_token, code))
        return responses["token"]

    monkeypatch.setattr(cloud_link, "frameos_login_start", fake_start)
    monkeypatch.setattr(cloud_link, "frameos_login_token", fake_token)
    return calls, responses


@pytest.mark.asyncio
async def test_login_options_without_link(async_client):
    response = await async_client.get("/api/cloud/login/options")
    assert response.status_code == 200
    data = response.json()
    assert data["available"] is False
    assert data["local_login_enabled"] is True
    assert data["setup_mode"] is False


@pytest.mark.asyncio
async def test_login_options_with_auth_scope(async_client, db):
    make_connected_link(db)
    response = await async_client.get("/api/cloud/login/options")
    data = response.json()
    assert data["available"] is True
    assert data["provider_url"] == PROVIDER


@pytest.mark.asyncio
async def test_login_options_name_the_provider_only_when_cloud_login_is_offered(no_auth_client, db):
    make_connected_link(db, scope="backend:link backend:read")
    data = (await no_auth_client.get("/api/cloud/login/options")).json()
    assert data["available"] is False
    assert data["provider_url"] is None


@pytest.mark.asyncio
async def test_login_start_requires_scope(async_client, db):
    make_connected_link(db, scope="backend:link backend:read")
    response = await async_client.post("/api/cloud/login/start", json={})
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_login_start_requires_link(async_client):
    response = await async_client.post("/api/cloud/login/start", json={})
    assert response.status_code == 409


@pytest.mark.asyncio
async def test_login_start_returns_authorization_url(async_client, db, redis, login_handoff):
    calls, _ = login_handoff
    make_connected_link(db)
    response = await async_client.post("/api/cloud/login/start", json={"next": "/frames"})
    assert response.status_code == 200
    assert response.json()["authorization_url"].startswith(PROVIDER)

    provider_url, access_token, payload = calls["start"][0]
    assert provider_url == PROVIDER
    assert access_token == "link-token-secret"
    assert payload["redirect_uri"] == "http://test/api/cloud/login/callback"
    assert payload["intent"] == "login"
    assert payload["state"]


@pytest.mark.asyncio
async def test_login_start_is_rate_limited_per_ip(async_client, db, redis, login_handoff, monkeypatch):
    import importlib

    cloud_module = importlib.import_module("app.api.cloud")
    monkeypatch.setattr(cloud_module, "CLOUD_LOGIN_START_LIMIT", 2)
    make_connected_link(db)
    for _ in range(2):
        response = await async_client.post("/api/cloud/login/start", json={})
        assert response.status_code == 200
    response = await async_client.post("/api/cloud/login/start", json={})
    assert response.status_code == 429
    # A forwarded address counts only from a proxy named in
    # FRAMEOS_TRUSTED_PROXIES (strict mode: the limiter acts on the address).
    forwarded = {"X-Forwarded-For": "203.0.113.5"}
    response = await async_client.post("/api/cloud/login/start", json={}, headers=forwarded)
    assert response.status_code == 429
    monkeypatch.setattr(app_config.config, "FRAMEOS_TRUSTED_PROXIES", "127.0.0.1, testclient")
    response = await async_client.post("/api/cloud/login/start", json={}, headers=forwarded)
    assert response.status_code == 200


async def _start_and_get_state(async_client, calls, next_path=None, path="/api/cloud/login/start"):
    response = await async_client.post(path, json={"next": next_path} if next_path else {})
    assert response.status_code == 200, response.text
    return calls["start"][-1][2]["state"]


@pytest.mark.asyncio
async def test_login_callback_unknown_identity_is_rejected(async_client, db, redis, login_handoff):
    calls, _ = login_handoff
    make_connected_link(db)
    state = await _start_and_get_state(async_client, calls)

    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/login?cloudError=not_linked"
    # Email match alone must never log anyone in or create a second user.
    assert db.query(User).count() == 1


@pytest.mark.asyncio
async def test_login_callback_returns_to_dev_origin(async_client, db, redis, login_handoff):
    """In dev the UI (e.g. Vite on :8616) proxies to the backend: the callback
    must send the browser back to the origin it started from, not the link's
    registered origin."""
    calls, _ = login_handoff
    make_connected_link(db)

    # Link the identity first so the login succeeds.
    state = await _start_and_get_state(async_client, calls, path="/api/cloud/identity/link")
    await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")

    response = await async_client.post(
        "/api/cloud/login/start",
        json={"next": "/frames"},
        headers={"origin": "http://localhost:8616"},
    )
    assert response.status_code == 200
    state = calls["start"][-1][2]["state"]

    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "http://localhost:8616/frames"
    assert "frameos_session" in response.headers.get("set-cookie", "")

    # A non-loopback origin that is not the link's own is never used.
    response = await async_client.post(
        "/api/cloud/login/start",
        json={},
        headers={"origin": "https://evil.example"},
    )
    state = calls["start"][-1][2]["state"]
    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/"


@pytest.mark.asyncio
async def test_login_callback_invalid_state(async_client, db, login_handoff):
    make_connected_link(db)
    response = await async_client.get("/api/cloud/login/callback?code=abc&state=bogus")
    assert response.status_code == 303
    assert response.headers["location"] == "/login?cloudError=invalid_state"


@pytest.mark.asyncio
async def test_identity_link_then_cloud_login(async_client, db, redis, login_handoff):
    calls, _ = login_handoff
    make_connected_link(db)

    # 1. The logged-in user explicitly links their cloud account.
    state = await _start_and_get_state(async_client, calls, path="/api/cloud/identity/link")
    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/settings"

    identity = db.query(CloudIdentity).first()
    assert identity is not None
    assert identity.provider_issuer == ISSUER
    assert identity.provider_subject == "subject-1"
    assert identity.cloud_account_id == "acc-1"
    user = db.query(User).filter_by(email="test@example.com").first()
    assert identity.user_id == user.id

    # Status now reports the identity.
    status = (await async_client.get("/api/cloud/status")).json()
    assert status["identity"]["email"] == "owner@example.com"

    # 2. A later cloud login signs that user in with a session cookie.
    state = await _start_and_get_state(async_client, calls, next_path="/frames")
    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/frames"
    assert "frameos_session" in response.headers.get("set-cookie", "")


@pytest.mark.asyncio
async def test_login_matches_identity_by_account_id(async_client, db, redis, login_handoff):
    """The same cloud account signing in through another method (different
    issuer/subject) still finds the identity via the stable account id."""
    calls, _ = login_handoff
    make_connected_link(db)
    user = db.query(User).filter_by(email="test@example.com").first()
    db.add(
        CloudIdentity(
            user_id=user.id,
            provider_url=PROVIDER,
            provider_issuer="https://accounts.google.com",
            provider_subject="google-subject-999",
            cloud_account_id="acc-1",
        )
    )
    db.commit()

    # The handoff claims carry subject-1 (password identity) but the same acc-1.
    state = await _start_and_get_state(async_client, calls)
    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/"
    assert "frameos_session" in response.headers.get("set-cookie", "")


@pytest.mark.asyncio
async def test_identity_link_conflict(async_client, db, redis, login_handoff):
    calls, _ = login_handoff
    make_connected_link(db)
    other = User(email="other@example.com")
    other.set_password("password123")
    db.add(other)
    db.commit()
    identity = CloudIdentity(
        user_id=other.id,
        provider_url=PROVIDER,
        provider_issuer=ISSUER,
        provider_subject="subject-1",
        cloud_account_id="acc-1",
    )
    db.add(identity)
    db.commit()

    state = await _start_and_get_state(async_client, calls, path="/api/cloud/identity/link")
    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert "identity_in_use" in response.headers["location"]


@pytest.mark.asyncio
async def test_setup_mode_creates_first_user(no_auth_client, db, redis, login_handoff):
    calls, _ = login_handoff
    make_connected_link(db)

    options = (await no_auth_client.get("/api/cloud/login/options")).json()
    assert options["setup_mode"] is True
    assert options["available"] is True

    response = await no_auth_client.post("/api/cloud/login/start", json={})
    assert response.status_code == 200
    state = calls["start"][0][2]["state"]
    assert calls["start"][0][2]["intent"] == "signup"

    response = await no_auth_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/"
    assert "frameos_session" in response.headers.get("set-cookie", "")

    user = db.query(User).first()
    assert user is not None
    assert user.email == "owner@example.com"
    assert user.password is None  # cloud-only user, no local password
    identity = db.query(CloudIdentity).first()
    assert identity.user_id == user.id

    # The cookie authenticates follow-up requests.
    me = await no_auth_client.get("/api/user")
    assert me.status_code == 200
    assert me.json()["email"] == "owner@example.com"

    # Password login for that user fails cleanly (no crash on empty hash).
    login = await no_auth_client.post(
        "/api/login", data={"username": "owner@example.com", "password": "whatever123"}
    )
    assert login.status_code == 401


@pytest.mark.asyncio
async def test_setup_endpoints_forbidden_after_first_user(async_client):
    for path in ("/api/cloud/setup/status",):
        response = await async_client.get(path)
        assert response.status_code == 403
    response = await async_client.post("/api/cloud/setup/connect", json={})
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_setup_connect_flow_without_login(no_auth_client, db, monkeypatch):
    async def fake_start(provider_url, payload):
        return (
            200,
            {
                "device_code": "device-code-1",
                "user_code": "ABCD-1234",
                "verification_uri": f"{PROVIDER}/device",
                "verification_uri_complete": f"{PROVIDER}/device?code=ABCD-1234",
                "expires_in": 600,
                "interval": 5,
            },
        )

    monkeypatch.setattr(cloud_link, "device_start", fake_start)
    response = await no_auth_client.get("/api/cloud/setup/status")
    assert response.status_code == 200
    assert response.json()["status"] == "disconnected"

    response = await no_auth_client.post(
        "/api/cloud/setup/connect", json={"scopes": ["backend:link", "backend:read", "auth:login"]}
    )
    assert response.status_code == 200
    assert response.json()["status"] == "connecting"
    assert response.json()["connection"]["user_code"] == "ABCD-1234"


@pytest.mark.asyncio
async def test_local_fallback_disable_and_login_guard(async_client, db, redis, login_handoff, monkeypatch):
    calls, _ = login_handoff
    make_connected_link(db)

    # Cannot disable before the user has linked the owning cloud account.
    response = await async_client.post("/api/cloud/local-fallback", json={"enabled": False})
    assert response.status_code == 409

    # Link the identity through the handoff.
    state = await _start_and_get_state(async_client, calls, path="/api/cloud/identity/link")
    await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")

    async def fake_grants(provider_url, access_token):
        return 200, {"grants": [{"account_id": "acc-1", "role": "owner"}]}

    monkeypatch.setattr(cloud_link, "backend_grants", fake_grants)

    response = await async_client.post("/api/cloud/local-fallback", json={"enabled": False})
    assert response.status_code == 200, response.text
    assert response.json()["local_fallback_enabled"] is False

    # Password login is now rejected with a clear error.
    login = await async_client.post(
        "/api/login", data={"username": "test@example.com", "password": "testpassword"}
    )
    assert login.status_code == 403
    assert "FrameOS Cloud" in login.json()["detail"]

    # Unlinking the identity while passwords are disabled would lock the user out.
    response = await async_client.post("/api/cloud/identity/unlink")
    assert response.status_code == 409

    # Re-enable and everything works again.
    response = await async_client.post("/api/cloud/local-fallback", json={"enabled": True})
    assert response.json()["local_fallback_enabled"] is True
    login = await async_client.post(
        "/api/login", data={"username": "test@example.com", "password": "testpassword"}
    )
    assert login.status_code == 200


@pytest.mark.asyncio
async def test_local_fallback_disable_requires_live_link(async_client, db, redis, login_handoff, monkeypatch):
    calls, _ = login_handoff
    make_connected_link(db)
    state = await _start_and_get_state(async_client, calls, path="/api/cloud/identity/link")
    await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")

    async def dead_grants(provider_url, access_token):
        return 401, {"error": "invalid_link_token"}

    monkeypatch.setattr(cloud_link, "backend_grants", dead_grants)
    response = await async_client.post("/api/cloud/local-fallback", json={"enabled": False})
    assert response.status_code == 502

    status = (await async_client.get("/api/cloud/status")).json()
    assert status["local_fallback_enabled"] is True


@pytest.mark.asyncio
async def test_local_fallback_uses_identity_for_active_provider(async_client, db, monkeypatch):
    link = make_connected_link(db)
    user = db.query(User).filter_by(email="test@example.com").first()
    db.add(
        CloudIdentity(
            user_id=user.id,
            provider_url=PROVIDER,
            provider_issuer=ISSUER,
            provider_subject="active-provider-subject",
            cloud_account_id="acc-1",
        )
    )
    db.flush()
    db.add(
        CloudIdentity(
            user_id=user.id,
            provider_url="https://other-cloud.example",
            provider_issuer="https://other-cloud.example",
            provider_subject="newer-other-provider-subject",
            cloud_account_id="other-account",
        )
    )
    db.commit()

    async def fake_grants(provider_url, access_token):
        assert provider_url == link.provider_url
        return 200, {"grants": [{"account_id": "acc-1", "role": "owner"}]}

    monkeypatch.setattr(cloud_link, "backend_grants", fake_grants)
    response = await async_client.post("/api/cloud/local-fallback", json={"enabled": False})

    assert response.status_code == 200, response.text
    assert response.json()["local_fallback_enabled"] is False


@pytest.mark.asyncio
async def test_disconnect_reenables_local_fallback(async_client, db, redis, login_handoff, monkeypatch):
    calls, _ = login_handoff
    make_connected_link(db)
    state = await _start_and_get_state(async_client, calls, path="/api/cloud/identity/link")
    await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")

    async def fake_grants(provider_url, access_token):
        return 200, {"grants": [{"account_id": "acc-1", "role": "owner"}]}

    async def fake_unlink(provider_url, access_token):
        return 200, {"status": "unlinked"}

    monkeypatch.setattr(cloud_link, "backend_grants", fake_grants)
    monkeypatch.setattr(cloud_link, "backend_unlink", fake_unlink)
    await async_client.post("/api/cloud/local-fallback", json={"enabled": False})

    response = await async_client.post("/api/cloud/disconnect")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "disconnected"
    assert data["local_fallback_enabled"] is True

    login = await async_client.post(
        "/api/login", data={"username": "test@example.com", "password": "testpassword"}
    )
    assert login.status_code == 200


@pytest.mark.asyncio
async def test_login_callback_requires_state_cookie(async_client, db, redis, login_handoff):
    """A live state alone must not complete a handoff.

    Without binding the state to the browser that started it, anyone able to
    call the open /start endpoint could hand the resulting callback URL to a
    victim (logging them into the attacker's account), or replay a leaked code
    from their own browser to take over the owner's session.
    """
    calls, _ = login_handoff
    make_connected_link(db)
    state = await _start_and_get_state(async_client, calls)

    async_client.cookies.delete("frameos_cloud_login_state")
    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/login?cloudError=invalid_state"

    # The forged callback must not have consumed the real handoff either.
    assert await redis.get(f"cloud_login_state:{state}") is not None


@pytest.mark.asyncio
async def test_login_callback_rejects_mismatched_state_cookie(async_client, db, redis, login_handoff):
    calls, _ = login_handoff
    make_connected_link(db)
    state = await _start_and_get_state(async_client, calls)

    async_client.cookies.set("frameos_cloud_login_state", "some-other-state")
    response = await async_client.get(f"/api/cloud/login/callback?code=abc&state={state}")
    assert response.status_code == 303
    assert response.headers["location"] == "/login?cloudError=invalid_state"


@pytest.mark.asyncio
async def test_cloud_created_user_can_set_a_recovery_password(no_auth_client, db, redis, login_handoff):
    """Cloud signup leaves password NULL; that user must still be able to set one.

    Otherwise a later broken link (revoked, provider gone, or cloud disabled)
    locks them out permanently, with no recovery short of editing the database.
    """
    calls, _ = login_handoff
    make_connected_link(db)

    await no_auth_client.post("/api/cloud/login/start", json={})
    state = calls["start"][0][2]["state"]
    await no_auth_client.get(f"/api/cloud/login/callback?code=abc&state={state}")

    user = db.query(User).first()
    assert user is not None
    assert user.password is None  # cloud-created: no local password
    # An empty password must never authenticate a passwordless user.
    assert not user.check_password("")

    response = await no_auth_client.post(
        "/api/user/password",
        json={"password": "a-recovery-password", "password2": "a-recovery-password"},
    )
    assert response.status_code == 200, response.text

    db.refresh(user)
    assert user.check_password("a-recovery-password")
    assert not user.check_password("")


@pytest.mark.asyncio
async def test_identity_unlink_refuses_a_user_without_a_local_password(async_client, db):
    """A user created through the cloud sign-in has no local password; the
    cloud identity is their only way in, so unlinking it is refused."""
    user = db.query(User).filter_by(email="test@example.com").one()
    user.password = None
    db.commit()

    response = await async_client.post("/api/cloud/identity/unlink")
    assert response.status_code == 409, response.text
    assert "password" in response.json()["detail"].lower()

    user.set_password("testpassword")
    db.commit()
    response = await async_client.post("/api/cloud/identity/unlink")
    assert response.status_code == 200, response.text


@pytest.mark.asyncio
async def test_two_first_sign_ins_at_once_make_one_user(no_auth_client, db, redis, login_handoff, monkeypatch):
    """A password signup that commits between the callback's look at an empty
    table and its insert is the install's one user: the callback looks again
    under the signup's lock."""
    import sys

    from app.database import SessionLocal

    # `app.api.cloud` the attribute is the client module it imports by that name.
    cloud_api = sys.modules["app.api.cloud"]

    calls, _ = login_handoff
    make_connected_link(db)
    assert (await no_auth_client.post("/api/cloud/login/start", json={})).status_code == 200
    state = calls["start"][0][2]["state"]

    take_lock = cloud_api.lock_user_table_for_first_signup

    def signup_wins_the_lock(session):
        with SessionLocal() as other:
            other.add(User(email="first@example.com", password="x"))
            other.commit()
        take_lock(session)

    monkeypatch.setattr(cloud_api, "lock_user_table_for_first_signup", signup_wins_the_lock)
    response = await no_auth_client.get(f"/api/cloud/login/callback?code=abc&state={state}")

    assert response.status_code == 303
    assert "not_linked" in response.headers["location"]
    assert "frameos_session" not in response.headers.get("set-cookie", "")
    db.expire_all()
    assert [user.email for user in db.query(User).all()] == ["first@example.com"]


@pytest.mark.parametrize(
    "value", ["/\\evil.example", "\\\\evil.example", "//evil.example", "/\t/evil.example", "/\n/evil.example", "https://evil.example", ""]
)
def test_next_path_never_leaves_this_origin(value):
    """What a browser reads as `//evil.example` is no path of ours."""
    from app.api.cloud import _safe_next_path

    assert _safe_next_path(value) is None
    assert _safe_next_path("/frames/1?tab=logs#x") == "/frames/1?tab=logs#x"
