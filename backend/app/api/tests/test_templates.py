import io
import json
import zipfile

import httpx
from fastapi import HTTPException

import pytest
from app.models.template import Template


@pytest.mark.asyncio
async def test_create_template(async_client, db):
    payload = {
        "name": "New Template",
        "description": "A test template",
        "scenes": [],
        "config": {},
    }
    # Post JSON (the same style as your fetch call):
    response = await async_client.post(
        "/api/templates",
        json=payload,
    )
    # Should return 201 on create
    assert response.status_code == 201
    data = response.json()
    assert isinstance(data, dict)
    assert data.get('name') == 'New Template'


@pytest.mark.asyncio
async def test_create_template_stamps_scene_execution(async_client, db):
    payload = {
        "name": "Stamped",
        "scenes": [
            {"id": "plain", "nodes": []},
            {"id": "nim", "nodes": [{"id": "n", "type": "source", "data": {}}]},
            {"id": "explicit", "settings": {"execution": "interpreted"}, "nodes": []},
            {"id": "old", "settings": {"execution": "compiled"}, "nodes": [{"id": "n", "type": "source", "data": {}}]},
        ],
        "config": {},
    }
    response = await async_client.post("/api/templates", json=payload)
    assert response.status_code == 201
    template = db.get(Template, response.json()["id"])
    # Every scene is interpreted; one from before 2026.12.0 stamped compiled
    # is retired on the way in, its Nim flagged for the converter.
    assert [scene["settings"]["execution"] for scene in template.scenes] == ["interpreted"] * 4
    assert "needsConversion" not in template.scenes[1]["nodes"][0]["data"]
    assert "needsConversion" in template.scenes[3]["nodes"][0]["data"]


@pytest.mark.asyncio
async def test_update_template_scenes(async_client, db):
    t = Template(project_id=async_client.project_id, name="Editable", description="old", scenes=[], config={})
    db.add(t)
    db.commit()

    # The scene editor's save: name, description and the whole scene set.
    response = await async_client.patch(
        f"/api/templates/{t.id}",
        json={"name": "Edited", "description": "new", "scenes": [{"id": "a", "name": "A", "nodes": [], "edges": []}]},
    )
    assert response.status_code == 200
    db.refresh(t)
    assert (t.name, t.description) == ("Edited", "new")
    assert [scene["id"] for scene in t.scenes] == ["a"]
    # Normalised like a create.
    assert t.scenes[0]["settings"]["execution"] == "interpreted"

    # A rename alone leaves the scenes as they are.
    response = await async_client.patch(f"/api/templates/{t.id}", json={"name": "Renamed"})
    assert response.status_code == 200
    db.refresh(t)
    assert t.name == "Renamed" and t.description == "new" and [scene["id"] for scene in t.scenes] == ["a"]


@pytest.mark.asyncio
async def test_get_templates(async_client, db):
    # Insert a couple
    t1 = Template(project_id=async_client.project_id, name="Template1")
    t2 = Template(project_id=async_client.project_id, name="Template2")
    db.add_all([t1, t2])
    db.commit()

    response = await async_client.get('/api/templates')
    assert response.status_code == 200
    templates = response.json()
    assert isinstance(templates, list)
    assert len(templates) >= 2  # We added at least 2


JSX_LAYOUT = {
    "nodes": [
        {"id": "e", "type": "event", "data": {"keyword": "render"}},
        {"id": "a", "type": "app", "data": {"keyword": "ui"}},
        {"id": "d", "type": "app", "data": {"keyword": "render/image"}},
    ],
    "edges": [
        {"id": "1", "source": "e", "sourceHandle": "next", "target": "d", "targetHandle": "prev"},
        {"id": "2", "source": "a", "sourceHandle": "fieldOutput", "target": "d", "targetHandle": "fieldInput/image"},
    ],
    "apps": {"ui": {"sources": {"app.tsx": "export function get() { return <yield /> }"}}},
}


@pytest.mark.asyncio
async def test_update_template_refuses_a_scene_that_cannot_be_a_layout(async_client, db):
    main = {"id": "main", "name": "Main", "default": True, "settings": {"refreshInterval": 1}}
    t = Template(project_id=async_client.project_id, name="Bar", scenes=[main], config={})
    db.add(t)
    db.commit()

    response = await async_client.patch(
        f"/api/templates/{t.id}", json={"name": "Bar", "description": None, "isLayout": True}
    )
    assert response.status_code == 400
    assert "can't be a layout" in response.json()["detail"]
    db.refresh(t)
    assert t.scenes[0]["settings"] == {"refreshInterval": 1}


@pytest.mark.asyncio
async def test_update_template_scenes_refuses_a_layout_that_cannot_be_one(async_client, db):
    # The scene editor saves the whole set; a scene it marked a layout passes
    # the same rule as the isLayout switch (docs/scene-layouts.md).
    main = {"id": "main", "name": "Main", "settings": {"refreshInterval": 1}}
    t = Template(project_id=async_client.project_id, name="Bar", scenes=[main], config={})
    db.add(t)
    db.commit()

    bad = {**main, "settings": {"refreshInterval": 1, "isLayout": True}}
    response = await async_client.patch(f"/api/templates/{t.id}", json={"scenes": [bad]})
    assert response.status_code == 400
    assert "can't be a layout" in response.json()["detail"]
    db.refresh(t)
    assert t.scenes[0]["settings"] == {"refreshInterval": 1}

    good = {**main, **JSX_LAYOUT, "settings": {"refreshInterval": 1, "isLayout": True}}
    response = await async_client.patch(f"/api/templates/{t.id}", json={"scenes": [good]})
    assert response.status_code == 200
    assert response.json()["scenes"][0]["settings"]["isLayout"] is True


@pytest.mark.asyncio
async def test_update_template_makes_its_main_scene_a_layout_and_back(async_client, db):
    helper = {"id": "helper", "name": "Helper", "settings": {"refreshInterval": 60}}
    main = {"id": "main", "name": "Main", "default": True, "settings": {"refreshInterval": 1}, **JSX_LAYOUT}
    t = Template(project_id=async_client.project_id, name="Bar", scenes=[helper, main], config={})
    db.add(t)
    db.commit()

    response = await async_client.patch(
        f"/api/templates/{t.id}", json={"name": "Bar", "description": None, "isLayout": True}
    )
    assert response.status_code == 200
    scenes = response.json()["scenes"]
    assert scenes[1]["settings"] == {"refreshInterval": 1, "isLayout": True}
    assert scenes[0]["settings"] == {"refreshInterval": 60}

    response = await async_client.patch(
        f"/api/templates/{t.id}", json={"name": "Bar", "description": None, "isLayout": False}
    )
    assert response.json()["scenes"][1]["settings"] == {"refreshInterval": 1}

    # A rename leaves the scenes alone.
    response = await async_client.patch(f"/api/templates/{t.id}", json={"name": "Clock bar", "description": None})
    assert response.json()["name"] == "Clock bar"
    assert response.json()["scenes"][1]["settings"] == {"refreshInterval": 1}


@pytest.mark.asyncio
async def test_get_nonexistent_template(async_client):
    response = await async_client.get('/api/templates/999999')
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_export_template(async_client, db):
    t = Template(project_id=async_client.project_id, name="Exportable", scenes=[], config={})
    db.add(t)
    db.commit()

    response = await async_client.get(f'/api/templates/{t.id}/export')
    assert response.status_code == 200
    assert response.headers['content-type'] == 'application/zip'


@pytest.mark.asyncio
async def test_delete_nonexistent_template(async_client):
    response = await async_client.delete('/api/templates/999999')
    assert response.status_code == 404
    assert "Template not found" in response.json()['detail']


def test_frameos_zip_url_from_html():
    from app.api.templates import frameos_zip_url_from_html

    page = "https://cloud.example.com/scenes/sunrise"
    # name before content, relative URL resolved against the page.
    html = b'<html><head><meta name="frameos:zip" content="/api/store/scenes/abc/download"/></head></html>'
    assert (
        frameos_zip_url_from_html(html, page)
        == "https://cloud.example.com/api/store/scenes/abc/download"
    )
    # content before name, absolute URL, escaped ampersand.
    html = b'<meta content="https://x.example.com/y.zip?a=1&amp;b=2" name=\'frameos:zip\'>'
    assert frameos_zip_url_from_html(html, page) == "https://x.example.com/y.zip?a=1&b=2"
    assert frameos_zip_url_from_html(b"<html><head></head></html>", page) is None


def test_store_zip_url_as_written():
    """A store's zip download is asked for with `app=1` (docs/scene-apps.md):
    this backend reads a scene that is one app. Nothing else is touched."""
    from app.api.templates import store_zip_url_as_written

    store = "https://scenes.example.com/api/store/scenes/abc/download"
    assert store_zip_url_as_written(store) == store + "?app=1"
    assert store_zip_url_as_written(store + "?share=tok") == store + "?share=tok&app=1"
    assert store_zip_url_as_written(store + "?app=1") == store + "?app=1"
    for other in [
        "https://repo.example.com/down.zip",
        "https://scenes.example.com/s/sunrise",
        "https://scenes.example.com/api/store/scenes/abc/scenes.json",
        "https://scenes.example.com/api/store/scenes/abc/download/extra",
    ]:
        assert store_zip_url_as_written(other) == other


def fake_http_client(
    routes: dict, chunk_size: int = 64 * 1024, content_length: bool = True, statuses: dict | None = None
):
    """A stand-in for httpx.AsyncClient whose `.stream("GET", url)` serves
    `routes[url]` (bytes, or an iterable of byte chunks for a body that
    keeps coming) the way the template route reads it. A route whose value
    is an exception raises it from `.stream()` (a transport failure); a URL
    in `statuses` answers that HTTP status and `raise_for_status()` raises
    for it like httpx does."""

    class FakeStream:
        def __init__(self, url, body):
            self.url = url
            self.body = body
            self.status_code = (statuses or {}).get(url, 200)
            self.headers = {}
            if isinstance(body, bytes) and content_length:
                self.headers["content-length"] = str(len(body))

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        def raise_for_status(self):
            if self.status_code >= 400:
                request = httpx.Request("GET", self.url)
                raise httpx.HTTPStatusError(
                    f"Client error '{self.status_code}' for url '{self.url}'",
                    request=request,
                    response=httpx.Response(self.status_code, request=request),
                )
            return None

        async def aiter_bytes(self):
            if isinstance(self.body, bytes):
                for offset in range(0, len(self.body), chunk_size):
                    yield self.body[offset : offset + chunk_size]
            else:
                for chunk in self.body:
                    yield chunk

    class FakeClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        def stream(self, method, url, headers=None, **kwargs):
            assert method == "GET"
            if url not in routes:
                raise AssertionError(f"unexpected URL fetched: {url}")
            if isinstance(routes[url], Exception):
                raise routes[url]
            return FakeStream(url, routes[url])

    return lambda **kwargs: FakeClient()


def _resolve_public(monkeypatch):
    from app.utils import network

    async def resolve_public(host):
        return [__import__("ipaddress").ip_address("93.184.216.34")]

    monkeypatch.setattr(network, "resolve_target", resolve_public)


@pytest.mark.asyncio
async def test_create_template_from_private_store_url_is_a_readable_404(async_client, db, monkeypatch):
    """A private FrameOS Cloud scene fetched without its owner's link token:
    the store answers 404 (the scene's existence stays private), and so does
    this route, with a detail the drawer shows — the "install it from Private
    scenes" hint — rather than a 500 wrapping httpx's own message. The URL's
    query string (a sharing link's token) stays out of the message."""
    import app.api.templates as templates_module

    url = "https://scenes.example.com/api/store/scenes/c3638bc6-1d70-4c95-a5c3-94ab64878974/download?share=sekrit"
    _resolve_public(monkeypatch)
    # What is fetched asks for a scene that is one app as it is written.
    fetched = templates_module.store_zip_url_as_written(url)
    assert fetched == url + "&app=1"
    monkeypatch.setattr(
        templates_module.httpx, "AsyncClient", fake_http_client({fetched: b""}, statuses={fetched: 404})
    )

    response = await async_client.post("/api/templates", json={"url": url})
    assert response.status_code == 404, response.text
    detail = response.json()["detail"]
    assert "HTTP 404" in detail
    assert "Private scenes" in detail
    assert "sekrit" not in detail
    assert "scenes.example.com/api/store/scenes/c3638bc6" in detail


@pytest.mark.asyncio
async def test_create_template_from_url_maps_upstream_statuses(async_client, db, monkeypatch):
    """A refused download keeps its meaning: 410 (pulled) stays 410, 401/403
    become 403, a server error upstream is our 502."""
    import app.api.templates as templates_module

    _resolve_public(monkeypatch)
    for upstream, expected in ((410, 410), (401, 403), (403, 403), (500, 502)):
        url = f"https://repo.example.com/{upstream}.zip"
        monkeypatch.setattr(
            templates_module.httpx, "AsyncClient", fake_http_client({url: b""}, statuses={url: upstream})
        )
        response = await async_client.post("/api/templates", json={"url": url})
        assert response.status_code == expected, (upstream, response.text)
        assert f"HTTP {upstream}" in response.json()["detail"]


@pytest.mark.asyncio
async def test_create_template_from_unreachable_url_is_502(async_client, db, monkeypatch):
    import app.api.templates as templates_module

    url = "https://repo.example.com/down.zip"
    _resolve_public(monkeypatch)
    monkeypatch.setattr(
        templates_module.httpx,
        "AsyncClient",
        fake_http_client({url: httpx.ConnectError("connection refused", request=httpx.Request("GET", url))}),
    )

    response = await async_client.post("/api/templates", json={"url": url})
    assert response.status_code == 502, response.text
    assert "Could not download the template from https://repo.example.com/down.zip" in response.json()["detail"]


@pytest.mark.asyncio
async def test_create_template_from_scene_page_url(async_client, db, monkeypatch):
    """Pasting a scene page URL (not a zip) installs through the page's
    frameos:zip meta tag — the flow behind 'copy this link into the
    Templates search box' on FrameOS Cloud scene pages."""
    import io
    import json as jsonlib
    import zipfile as zipfile_lib

    buffer = io.BytesIO()
    with zipfile_lib.ZipFile(buffer, "w") as zf:
        zf.writestr(
            "Sunrise/template.json",
            jsonlib.dumps({"name": "Sunrise", "scenes": "./scenes.json"}),
        )
        zf.writestr("Sunrise/scenes.json", jsonlib.dumps([{"id": "scene-1", "nodes": []}]))
    zip_bytes = buffer.getvalue()

    page_url = "https://cloud.example.com/scenes/sunrise"
    zip_url = "https://cloud.example.com/api/store/scenes/abc/download"
    page_html = (
        b'<html><head><meta name="frameos:zip" '
        b'content="/api/store/scenes/abc/download"/></head><body>Sunrise</body></html>'
    )

    import app.api.templates as templates_module
    from app.utils import network

    async def resolve_public(host):
        return [__import__("ipaddress").ip_address("93.184.216.34")]

    monkeypatch.setattr(network, "resolve_target", resolve_public)
    # The page's zip is a store download: it is asked for with `app=1`.
    monkeypatch.setattr(
        templates_module.httpx,
        "AsyncClient",
        fake_http_client({page_url: page_html, zip_url + "?app=1": zip_bytes}),
    )

    response = await async_client.post("/api/templates", json={"url": page_url})
    assert response.status_code == 201, response.text
    assert response.json()["name"] == "Sunrise"


@pytest.mark.asyncio
async def test_create_template_from_zip_keeps_scene_origin(async_client, db):
    """A zip downloaded from the FrameOS Cloud store carries each scene's
    `origin` (page href, store uuid, version). The import keeps it verbatim:
    it is how the Templates panel later knows where an installed scene came
    from and that a newer version exists."""
    origin = {
        "href": "https://scenes.frameos.net/s/visited-world-map",
        "storeSceneId": "0f3d1c2a-1111-4222-8333-444455556666",
        "version": "4",
        "sceneId": "visited-world-map",
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        zf.writestr(
            "Visited World Map/template.json",
            json.dumps({"name": "Visited World Map", "scenes": "./scenes.json"}),
        )
        zf.writestr(
            "Visited World Map/scenes.json",
            json.dumps([{"id": "visited-world-map", "name": "Visited World Map", "nodes": [], "origin": origin}]),
        )

    response = await async_client.post(
        "/api/templates",
        files={"file": ("visited-world-map-v4.zip", buffer.getvalue(), "application/zip")},
    )
    assert response.status_code == 201, response.text
    template_id = response.json()["id"]

    fetched = await async_client.get(f"/api/templates/{template_id}")
    assert fetched.status_code == 200
    assert fetched.json()["scenes"][0]["origin"] == origin


@pytest.mark.asyncio
async def test_create_template_from_url_rejects_pages_without_meta(async_client, db, monkeypatch):
    import app.api.templates as templates_module

    page_url = "https://example.com/some-page"
    monkeypatch.setattr(
        templates_module.httpx,
        "AsyncClient",
        fake_http_client({page_url: b"<html><head><title>Not a scene</title></head></html>"}),
    )

    response = await async_client.post("/api/templates", json={"url": page_url})
    assert response.status_code == 422
    assert "frameos:zip" in response.json()["detail"]


def template_zip_with(scenes_json: bytes, name: str = "Big") -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{name}/template.json", json.dumps({"name": name, "scenes": "./scenes.json"}))
        zf.writestr(f"{name}/scenes.json", scenes_json)
    return buffer.getvalue()


@pytest.mark.asyncio
async def test_create_template_caps_the_fetched_zip(async_client, db, monkeypatch):
    """A pasted URL is streamed and dropped once it passes the zip cap — a
    body that omits Content-Length and just keeps coming never buffers
    unbounded — and a declared oversize is refused before the first byte."""
    import app.api.templates as templates_module
    from app.utils import upload_limits

    monkeypatch.setattr(upload_limits, "MAX_TEMPLATE_ZIP_BYTES", 1024)
    monkeypatch.setattr(templates_module, "MAX_TEMPLATE_ZIP_BYTES", 1024)

    endless = "https://example.com/endless.zip"
    served = []

    def chunks():
        for _ in range(1000):
            served.append(1)
            yield b"x" * 256

    monkeypatch.setattr(
        templates_module.httpx, "AsyncClient", fake_http_client({endless: chunks()}, content_length=False)
    )
    response = await async_client.post("/api/templates", json={"url": endless})
    assert response.status_code == 413, response.text
    assert len(served) <= 6  # stopped right after the cap, not at the end

    declared = "https://example.com/declared.zip"
    monkeypatch.setattr(templates_module.httpx, "AsyncClient", fake_http_client({declared: b"x" * 4096}))
    response = await async_client.post("/api/templates", json={"url": declared})
    assert response.status_code == 413, response.text


@pytest.mark.asyncio
async def test_create_template_caps_zip_members(async_client, db, monkeypatch):
    """scenes.json is inflated in memory: a tiny zip whose scenes.json
    expands past the member cap is refused, whether uploaded or fetched."""
    import app.api.templates as templates_module

    monkeypatch.setattr(templates_module, "MAX_TEMPLATE_MEMBER_BYTES", 64 * 1024)

    bomb = template_zip_with(b" " * (2 * 1024 * 1024))  # ~2 KB compressed, 2 MB inflated
    assert len(bomb) < 16 * 1024

    response = await async_client.post("/api/templates", files={"file": ("bomb.zip", bomb, "application/zip")})
    assert response.status_code == 413, response.text
    assert "scenes.json" in response.json()["detail"]

    url = "https://example.com/bomb.zip"
    monkeypatch.setattr(templates_module.httpx, "AsyncClient", fake_http_client({url: bomb}))
    response = await async_client.post("/api/templates", json={"url": url})
    assert response.status_code == 413, response.text

    # The same member cap protects the backup restore path.
    with pytest.raises(HTTPException) as excinfo:
        templates_module.parse_template_zip(bomb)
    assert excinfo.value.status_code == 413

    fine = template_zip_with(json.dumps([{"id": "s", "nodes": []}]).encode())
    response = await async_client.post("/api/templates", files={"file": ("fine.zip", fine, "application/zip")})
    assert response.status_code == 201, response.text
    assert response.json()["name"] == "Big"


@pytest.mark.asyncio
async def test_create_template_rejects_non_zip_uploads(async_client, db):
    response = await async_client.post(
        "/api/templates", files={"file": ("notes.zip", b"this is not a zip", "application/zip")}
    )
    assert response.status_code == 422
    assert "zip" in response.json()["detail"].lower()

@pytest.mark.asyncio
async def test_export_template_strips_scene_prompts(async_client, db):
    scenes = [
        {'id': 'a', 'name': 'AI scene', 'nodes': [], 'edges': [], 'settings': {'prompt': 'secret request', 'refreshInterval': 60}},
        {'id': 'b', 'name': 'Plain', 'nodes': [], 'edges': []},
    ]
    t = Template(project_id=async_client.project_id, name='Prompted', scenes=scenes, config={})
    db.add(t)
    db.commit()
    response = await async_client.get(f'/api/templates/{t.id}/export')
    assert response.status_code == 200
    with zipfile.ZipFile(io.BytesIO(response.content)) as zf:
        exported = json.loads(zf.read('Prompted/scenes.json'))
    assert exported[0]['settings'] == {'refreshInterval': 60}
    assert 'settings' not in exported[1]
    # The stored template is untouched.
    db.refresh(t)
    assert t.scenes[0]['settings']['prompt'] == 'secret request'


@pytest.mark.asyncio
async def test_create_template_refuses_internal_urls(async_client, db, monkeypatch):
    """The pasted URL — and the zip URL a page's meta tag points at — go
    through the resolver guard: link-local (cloud metadata) is refused."""
    import app.api.templates as templates_module

    response = await async_client.post(
        "/api/templates", json={"url": "http://169.254.169.254/latest/meta-data/"}
    )
    assert response.status_code == 403, response.text

    page_url = "https://example.com/scene"
    page = b'<html><head><meta name="frameos:zip" content="http://169.254.169.254/x.zip"/></head></html>'
    monkeypatch.setattr(templates_module.httpx, "AsyncClient", fake_http_client({page_url: page}))
    response = await async_client.post("/api/templates", json={"url": page_url})
    assert response.status_code == 403, response.text


LENIENT_CONFIG = '{\n  // only a lenient parser reads this\n  "permissions": ["frame"],\n}'


def _scene_with_config(config: str) -> dict:
    return {
        "id": "main",
        "name": "Main",
        "nodes": [{"id": "a", "type": "app", "data": {"keyword": "ui"}}],
        "edges": [],
        "apps": {"ui": {"sources": {"app.ts": "export function get() { return 1 }", "config.json": config}}},
    }


@pytest.mark.asyncio
async def test_templates_refuse_an_app_config_that_is_not_strict_json(async_client, db):
    # config.json is what an app asks for, read one way by every surface and
    # by the frame (utils/app_config.py): a scene with one that only a lenient
    # parser reads is neither imported nor saved.
    created = await async_client.post(
        "/api/templates", json={"name": "Lenient", "scenes": [_scene_with_config(LENIENT_CONFIG)]}
    )
    assert created.status_code == 400
    assert 'App "ui" in scene "Main": config.json is not valid JSON' in created.json()["detail"]
    assert db.query(Template).filter_by(name="Lenient").count() == 0

    good = _scene_with_config('{"permissions": ["frame"]}')
    t = Template(project_id=async_client.project_id, name="Strict", scenes=[good], config={})
    db.add(t)
    db.commit()
    updated = await async_client.patch(f"/api/templates/{t.id}", json={"scenes": [_scene_with_config(LENIENT_CONFIG)]})
    assert updated.status_code == 400
    assert "config.json is not valid JSON" in updated.json()["detail"]
    db.refresh(t)
    assert t.scenes == [good]
    # A change that leaves the scenes alone is not held up by them.
    t.scenes = [_scene_with_config(LENIENT_CONFIG)]
    db.add(t)
    db.commit()
    renamed = await async_client.patch(f"/api/templates/{t.id}", json={"name": "Renamed"})
    assert renamed.status_code == 200, renamed.text
