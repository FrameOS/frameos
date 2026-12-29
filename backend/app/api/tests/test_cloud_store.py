"""Store publishing: publish templates to the cloud store."""
import base64
import io
import json
import zipfile

import pytest

from app.models.cloud import CloudBackendLink
from app.models.template import Template
from app.utils import cloud_link
from app.utils.versions import current_frameos_version

PROVIDER = "https://cloud.frameos.net"

STORE_SCOPES = "backend:link backend:read store:publish"


def make_connected_link(db, scope=STORE_SCOPES):
    link = CloudBackendLink(
        provider_url=PROVIDER,
        status="connected",
        access_token=cloud_link.encrypt_cloud_secret("link-token-secret"),
        linked_client_id="lc-1",
        scope=scope,
        local_origin="http://test",
        cloud_account_id="acc-1",
    )
    db.add(link)
    db.commit()
    return link


def make_template(db, project_id):
    template = Template(
        project_id=project_id,
        name="Sunrise Clock",
        description="A calm sunrise clock",
        scenes=[{"id": "scene-1", "nodes": []}],
        config={},
    )
    db.add(template)
    db.commit()
    db.refresh(template)
    return template


@pytest.fixture
def store_calls(monkeypatch):
    calls = []
    response = {
        "status": "published",
        "scene": {
            "id": "scene-uuid",
            "slug": "sunrise-clock",
            "url": f"{PROVIDER}/scenes/sunrise-clock",
            "version": 1,
            "visibility": "private",
        },
    }

    async def store_publish(*args):
        calls.append(args)
        return 200, response

    monkeypatch.setattr(cloud_link, "store_publish", store_publish)
    return calls


@pytest.mark.asyncio
async def test_publish_sends_template_zip(async_client, db, store_calls):
    make_connected_link(db)
    template = make_template(db, async_client.project_id)

    response = await async_client.post("/api/cloud/store/publish", json={"template_id": str(template.id)})
    assert response.status_code == 200, response.text
    assert response.json()["scene"]["slug"] == "sunrise-clock"

    provider_url, token, payload = store_calls[0]
    assert provider_url == PROVIDER
    assert payload["name"] == "Sunrise Clock"
    assert payload["description"] == "A calm sunrise clock"
    assert payload["content_type"] == "application/zip"
    assert "visibility" not in payload

    # The payload is the standard template interchange zip.
    zip_bytes = base64.b64decode(payload["content_base64"])
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
        names = archive.namelist()
        manifest_path = next(name for name in names if name.endswith("template.json"))
        scenes_path = next(name for name in names if name.endswith("scenes.json"))
        manifest = json.loads(archive.read(manifest_path))
        scenes = json.loads(archive.read(scenes_path))
    assert manifest["name"] == "Sunrise Clock"
    # Zips are stamped with the FrameOS version they were exported with; the
    # store surfaces it on scene listings.
    assert manifest["frameosVersion"] == current_frameos_version()
    assert scenes == [{"id": "scene-1", "nodes": []}]


@pytest.mark.asyncio
async def test_publish_passes_explicit_visibility(async_client, db, store_calls):
    make_connected_link(db)
    template = make_template(db, async_client.project_id)

    response = await async_client.post(
        "/api/cloud/store/publish", json={"template_id": str(template.id), "visibility": "public"}
    )
    assert response.status_code == 200
    assert store_calls[0][2]["visibility"] == "public"


@pytest.mark.asyncio
async def test_publish_relays_the_clouds_reason(async_client, db, monkeypatch):
    """A scene holding a Photos share link cannot go public; the person reads
    the cloud's sentence, not its code."""
    make_connected_link(db)
    template = make_template(db, async_client.project_id)
    sentence = "This scene contains a Photos album link. Anyone who gets the scene could open the album, so remove the link before sharing it."

    async def store_publish(*args):
        return 400, {"error": "scene_contains_photo_link", "detail": sentence}

    monkeypatch.setattr(cloud_link, "store_publish", store_publish)
    response = await async_client.post(
        "/api/cloud/store/publish", json={"template_id": str(template.id), "visibility": "public"}
    )
    assert response.status_code == 502
    assert response.json()["detail"] == f"FrameOS Cloud error: {sentence}"


@pytest.mark.asyncio
async def test_publish_requires_scope(async_client, db, store_calls):
    make_connected_link(db, scope="backend:link backend:read")
    template = make_template(db, async_client.project_id)

    response = await async_client.post("/api/cloud/store/publish", json={"template_id": str(template.id)})
    assert response.status_code == 403
    assert store_calls == []


@pytest.mark.asyncio
async def test_publish_requires_link(async_client, db, store_calls):
    template = make_template(db, async_client.project_id)
    response = await async_client.post("/api/cloud/store/publish", json={"template_id": str(template.id)})
    assert response.status_code == 409


@pytest.mark.asyncio
async def test_publish_unknown_template_404s(async_client, db, store_calls):
    make_connected_link(db)
    response = await async_client.post(
        "/api/cloud/store/publish", json={"template_id": "00000000-0000-0000-0000-000000000000"}
    )
    assert response.status_code == 404


def make_frame(db, project_id):
    from app.models.frame import Frame

    frame = Frame(
        project_id=project_id,
        name="Kitchen frame",
        frame_host="10.0.0.5",
        ssh_user="pi",
        status="ready",
        scenes=[{"id": "scene-1", "nodes": []}, {"id": "scene-2", "nodes": []}],
    )
    db.add(frame)
    db.commit()
    db.refresh(frame)
    return frame


@pytest.mark.asyncio
async def test_publish_inline_scenes_from_frame(async_client, db, store_calls):
    make_connected_link(db)
    frame = make_frame(db, async_client.project_id)

    response = await async_client.post(
        "/api/cloud/store/publish",
        json={
            "name": "Straight off the frame",
            "description": "One scene",
            "scenes": [{"id": "scene-2", "nodes": []}],
            "from_frame_id": frame.id,
            "image_scene_id": "scene-2",
        },
    )
    assert response.status_code == 200, response.text

    payload = store_calls[0][2]
    assert payload["name"] == "Straight off the frame"
    zip_bytes = base64.b64decode(payload["content_base64"])
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
        scenes_path = next(name for name in archive.namelist() if name.endswith("scenes.json"))
        scenes = json.loads(archive.read(scenes_path))
    assert scenes == [{"id": "scene-2", "nodes": []}]
    # Nothing is persisted locally: publishing to the private cloud is not "save to my scenes".
    from app.models.template import Template as TemplateModel

    assert db.query(TemplateModel).filter_by(name="Straight off the frame").count() == 0


@pytest.mark.asyncio
async def test_publish_inline_requires_name_and_scenes(async_client, db, store_calls):
    make_connected_link(db)
    response = await async_client.post("/api/cloud/store/publish", json={"name": "No scenes"})
    assert response.status_code == 422
    assert store_calls == []


@pytest.mark.asyncio
async def test_publish_inline_unknown_frame_404s(async_client, db, store_calls):
    make_connected_link(db)
    response = await async_client.post(
        "/api/cloud/store/publish",
        json={"name": "X", "scenes": [{"id": "s", "nodes": []}], "from_frame_id": 424242},
    )
    assert response.status_code == 404
    assert store_calls == []


# The cloud's listing names its URLs on the scenes host, not on the provider
# host the backend linked to (in production: scenes.frameos.net next to
# cloud.frameos.net).
SCENES_HOST = "https://scenes.frameos.net"


@pytest.mark.asyncio
async def test_drive_lists_scenes_and_proxies_images(async_client, db, monkeypatch):
    make_connected_link(db)
    scene_id = "11111111-1111-1111-1111-111111111111"

    async def store_drive(provider_url, access_token):
        assert provider_url == PROVIDER
        assert access_token == "link-token-secret"
        return 200, {
            "name": "My cloud drive",
            "templates": [
                {
                    "id": "sunrise-clock",
                    "name": "Sunrise Clock",
                    "sceneId": scene_id,
                    "image": f"{SCENES_HOST}/api/store/scenes/{scene_id}/image",
                    "url": f"{SCENES_HOST}/s/sunrise-clock",
                    "zip": f"{SCENES_HOST}/api/store/scenes/{scene_id}/download",
                    "visibility": "private",
                }
            ],
        }

    monkeypatch.setattr(cloud_link, "store_drive", store_drive)
    response = await async_client.get("/api/cloud/store/drive")
    assert response.status_code == 200, response.text
    template = response.json()["templates"][0]
    # Image URLs are rewritten to the authenticated backend proxy. Zips are
    # re-addressed to the provider host: that is the one host the link token
    # goes to (cloud_headers_for_url), so a private scene's install through
    # POST /api/templates {url} carries it. Left on the scenes host, the
    # backend fetched the private scene anonymously and the store answered 404.
    assert template["image"] == f"/api/cloud/store/drive/image/{scene_id}"
    assert template["zip"] == f"{PROVIDER}/api/store/scenes/{scene_id}/download"
    # The scene's page link stays where the cloud put it: it is for the browser.
    assert template["url"] == f"{SCENES_HOST}/s/sunrise-clock"


@pytest.mark.asyncio
async def test_drive_leaves_entries_without_scene_id_alone(async_client, db, monkeypatch):
    """Only an entry that names its scene can be re-addressed; anything else
    (an older cloud, a malformed row) keeps its URLs as served."""
    make_connected_link(db)

    async def store_drive(provider_url, access_token):
        return 200, {
            "name": "My cloud drive",
            "templates": [{"id": "legacy", "name": "Legacy", "zip": f"{SCENES_HOST}/legacy.zip"}],
        }

    monkeypatch.setattr(cloud_link, "store_drive", store_drive)
    response = await async_client.get("/api/cloud/store/drive")
    assert response.status_code == 200, response.text
    assert response.json()["templates"][0]["zip"] == f"{SCENES_HOST}/legacy.zip"


@pytest.mark.asyncio
async def test_drive_requires_store_scope(async_client, db):
    make_connected_link(db, scope="backend:link backend:read")
    response = await async_client.get("/api/cloud/store/drive")
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_drive_image_proxy(async_client, db, monkeypatch):
    make_connected_link(db)

    async def cloud_get_binary(provider_url, path, access_token):
        assert path == "/api/store/scenes/abc/image"
        assert access_token == "link-token-secret"
        return 200, "image/jpeg", b"jpeg-bytes"

    monkeypatch.setattr(cloud_link, "cloud_get_binary", cloud_get_binary)
    response = await async_client.get("/api/cloud/store/drive/image/abc")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("image/jpeg")
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.content == b"jpeg-bytes"


@pytest.mark.asyncio
async def test_drive_image_proxy_refuses_non_image_content(async_client, db, monkeypatch):
    """The proxy serves from our origin, so a provider response that is not an
    image (e.g. text/html) must never be relayed."""
    make_connected_link(db)

    async def cloud_get_binary(provider_url, path, access_token):
        return 200, "text/html", b"<script>alert(1)</script>"

    monkeypatch.setattr(cloud_link, "cloud_get_binary", cloud_get_binary)
    response = await async_client.get("/api/cloud/store/drive/image/abc")
    assert response.status_code == 404


def test_cloud_headers_only_for_provider_urls(db):
    from app.utils.cloud_backup import cloud_headers_for_url

    make_connected_link(db)
    assert cloud_headers_for_url(db, f"{PROVIDER}/api/store/scenes/x/download") == {
        "authorization": "Bearer link-token-secret"
    }
    assert cloud_headers_for_url(db, "https://evil.example.com/api/store/scenes/x/download") == {}
    assert cloud_headers_for_url(db, f"{PROVIDER}.evil.example.com/zip") == {}
    assert cloud_headers_for_url(db, None) == {}


@pytest.mark.asyncio
async def test_drive_image_proxy_serves_svg_as_a_download(async_client, db, monkeypatch):
    """A scripted SVG cover is `image/*` but a document to the browser: it is
    relayed inert (sandboxed CSP, nosniff) and as an attachment."""
    make_connected_link(db)

    async def cloud_get_binary(provider_url, path, access_token):
        return 200, "image/svg+xml", b"<svg onload=alert(1)/>"

    monkeypatch.setattr(cloud_link, "cloud_get_binary", cloud_get_binary)
    response = await async_client.get("/api/cloud/store/drive/image/abc")
    assert response.status_code == 200
    assert response.headers["content-disposition"].startswith("attachment")
    assert 'filename="abc.svg"' in response.headers["content-disposition"]
    assert response.headers["content-security-policy"] == "default-src 'none'; sandbox"
    assert response.headers["x-content-type-options"] == "nosniff"

    # A raster cover stays inline, with the same inert headers.
    async def cloud_get_png(provider_url, path, access_token):
        return 200, "image/png", b"png"

    monkeypatch.setattr(cloud_link, "cloud_get_binary", cloud_get_png)
    response = await async_client.get("/api/cloud/store/drive/image/abc")
    assert response.headers["content-disposition"].startswith("inline")
    assert response.headers["content-security-policy"] == "default-src 'none'; sandbox"


@pytest.mark.asyncio
async def test_an_id_from_the_url_names_nothing_else_on_the_provider(async_client, db, monkeypatch):
    """The link's token goes along, so an id is one segment of the path it is
    pasted into and never another route of the provider."""
    make_connected_link(db)
    asked = []

    async def cloud_get_binary(provider_url, path, access_token):
        asked.append(path)
        return 200, "image/jpeg", b"jpeg-bytes"

    async def cloud_request(method, provider_url, path, **kwargs):
        asked.append(f"{method} {path}")
        return 200, {}

    monkeypatch.setattr(cloud_link, "cloud_get_binary", cloud_get_binary)
    monkeypatch.setattr(cloud_link, "cloud_request", cloud_request)

    await async_client.get("/api/cloud/store/drive/image/abc%3Fdraft=1%23")
    assert asked == ["/api/store/scenes/abc%3Fdraft%3D1%23/image"]
    asked.clear()
    await async_client.delete("/api/cloud/backups/abc%3Fall=1")
    assert asked == ["DELETE /api/backends/backups/abc%3Fall%3D1"]
    asked.clear()
    with pytest.raises(ValueError):
        await cloud_link.backup_delete(PROVIDER, "token", "..")
    response = await async_client.post(
        "/api/cloud/backups/restore", json={"backup_id": "../../store/account", "project_id": async_client.project_id}
    )
    assert response.status_code == 502, response.text
    assert asked == ["GET /api/backends/backups/..%2F..%2Fstore%2Faccount"]
