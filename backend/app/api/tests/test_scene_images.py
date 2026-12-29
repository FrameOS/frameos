import io

import pytest
from PIL import Image

from app.models import new_frame
from app.models.repository import Repository
from app.models.scene_image import SceneImage
from app.models.template import Template


def _png_bytes(color: tuple[int, int, int] = (10, 20, 30), size: tuple[int, int] = (40, 30)) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", size, color).save(buffer, format="PNG")
    return buffer.getvalue()


def _fake_httpx(
    monkeypatch,
    responses: dict[str, tuple[int, bytes] | tuple[int, bytes, dict[str, str]]],
    seen: list[str] | None = None,
    seen_headers: list[dict] | None = None,
):
    """Stand in for the outbound cover fetch, recording every URL requested.
    A response is (status, body) or (status, body, headers)."""

    class FakeResponse:
        def __init__(self, status_code: int, content: bytes, headers: dict[str, str] | None = None):
            self.status_code = status_code
            self.content = content
            self.headers = headers or {}

    class FakeClient:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url, headers=None, timeout=None):
            if seen is not None:
                seen.append(url)
            if seen_headers is not None:
                seen_headers.append(dict(headers or {}))
            assert self.kwargs.get("follow_redirects") is False  # hops are ours to check
            if url not in responses:
                raise AssertionError(f"unexpected URL fetched: {url}")
            return FakeResponse(*responses[url])

    import app.api.scene_images as scene_images_module

    monkeypatch.setattr(scene_images_module.httpx, "AsyncClient", FakeClient)


@pytest.mark.asyncio
async def test_copy_scene_image_from_allowed_repository_url(async_client, db, redis, monkeypatch):
    """Installing a store scene copies its cover server-side: the browser
    cannot fetch it (the store serves covers without a CORS header)."""
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    image_url = "https://scenes.example.com/api/store/scenes/abc/image"
    db.add(
        Repository(
            project_id=async_client.project_id,
            name="Store",
            url="https://cloud.example.com/api/store/2026.1.1/repository.json",
            templates=[{"name": "Sunrise", "image": image_url}],
        )
    )
    db.commit()

    _fake_httpx(monkeypatch, {image_url: (200, _png_bytes((1, 2, 3), (64, 48)))})

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/scene-1/copy', json={"url": image_url}
    )
    assert response.status_code == 201, response.text
    assert response.json()["width"] == 64

    row = db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='scene-1').first()
    assert row is not None
    with Image.open(io.BytesIO(row.image)) as stored:
        assert stored.size == (64, 48)
        assert stored.convert("RGB").getpixel((0, 0)) == (1, 2, 3)
    assert row.thumb_image  # tiles render the thumbnail


@pytest.mark.asyncio
async def test_copy_scene_image_rejects_url_outside_known_repositories(async_client, db, redis, monkeypatch):
    """The URL allowlist is the SSRF guard: only covers a repository of this
    project actually advertises may be fetched."""
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    db.add(
        Repository(
            project_id=async_client.project_id,
            name="Store",
            url="https://cloud.example.com/api/store/repository.json",
            templates=[{"name": "Sunrise", "image": "https://scenes.example.com/api/store/scenes/abc/image"}],
        )
    )
    db.commit()

    fetched: list[str] = []
    _fake_httpx(monkeypatch, {}, fetched)

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/scene-1/copy',
        json={"url": "http://169.254.169.254/latest/meta-data/"},
    )
    assert response.status_code == 400
    assert "known repository" in response.json()["detail"]
    assert fetched == []
    assert db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='scene-1').first() is None


def _store_with_cover(db, project_id: int, image_url: str) -> None:
    db.add(
        Repository(
            project_id=project_id,
            name="Store",
            url="https://cloud.example.com/api/store/repository.json",
            templates=[{"image": image_url}],
        )
    )
    db.commit()


def _resolve_hosts(monkeypatch, addresses: dict[str, str]) -> None:
    """Pin what the SSRF guard resolves each host to (no DNS in tests)."""
    import ipaddress

    import app.utils.network as network_module

    async def fake_resolve(host: str):
        return [ipaddress.ip_address(addresses[host])]

    monkeypatch.setattr(network_module, "resolve_target", fake_resolve)


@pytest.mark.asyncio
async def test_copy_scene_image_follows_the_store_redirect_to_its_cdn(async_client, db, redis, monkeypatch):
    """The cloud store answers a public cover with a 307 to its CDN. Every
    store install used to end in "unexpected status 307" and a blank tile."""
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    image_url = "https://cloud.example.com/api/store/scenes/abc/image?v=4"
    cdn_url = "https://cdn.example.net/blobs/ab/cdef.png"
    _store_with_cover(db, async_client.project_id, image_url)
    _resolve_hosts(monkeypatch, {"cloud.example.com": "93.184.216.34", "cdn.example.net": "93.184.216.35"})

    fetched: list[str] = []
    _fake_httpx(
        monkeypatch,
        {image_url: (307, b"", {"location": cdn_url}), cdn_url: (200, _png_bytes((9, 8, 7), (32, 24)))},
        fetched,
    )

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/scene-1/copy', json={"url": image_url}
    )
    assert response.status_code == 201, response.text
    assert fetched == [image_url, cdn_url]
    assert response.json()["width"] == 32


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "location, address",
    [
        ("http://169.254.169.254/latest/meta-data/", "169.254.169.254"),  # cloud metadata
        ("http://localhost:6379/", "127.0.0.1"),  # the backend's own redis
        ("http://nas.lan/secret.png", "192.168.1.20"),  # somebody's LAN, via another host
        ("file:///etc/passwd", ""),
        ("", ""),
    ],
)
async def test_copy_scene_image_refuses_unsafe_redirects(async_client, db, redis, monkeypatch, location, address):
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    image_url = "https://scenes.example.com/api/store/scenes/abc/image"
    _store_with_cover(db, async_client.project_id, image_url)
    addresses = {"scenes.example.com": "93.184.216.34"}
    for host in ("169.254.169.254", "localhost", "nas.lan"):
        addresses[host] = address or "93.184.216.34"
    _resolve_hosts(monkeypatch, addresses)

    fetched: list[str] = []
    _fake_httpx(monkeypatch, {image_url: (302, b"", {"location": location})}, fetched)

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/scene-1/copy', json={"url": image_url}
    )
    assert response.status_code in (403, 502), response.text
    assert fetched == [image_url]  # the hop was never requested
    assert db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='scene-1').first() is None


@pytest.mark.asyncio
async def test_copy_scene_image_gives_up_on_a_redirect_loop(async_client, db, redis, monkeypatch):
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    image_url = "https://scenes.example.com/api/store/scenes/abc/image"
    _store_with_cover(db, async_client.project_id, image_url)
    _resolve_hosts(monkeypatch, {"scenes.example.com": "93.184.216.34"})

    fetched: list[str] = []
    _fake_httpx(monkeypatch, {image_url: (307, b"", {"location": image_url})}, fetched)

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/scene-1/copy', json={"url": image_url}
    )
    assert response.status_code == 502
    assert "too many redirects" in response.json()["detail"]
    assert len(fetched) == 4


@pytest.mark.asyncio
async def test_copy_scene_image_from_another_scene(async_client, db, redis):
    """Duplicating a scene carries the original's snapshot over — locally,
    with no outbound request."""
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    source_png = _png_bytes((200, 100, 50), (24, 16))
    upload = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/original',
        content=source_png,
    )
    assert upload.status_code == 201, upload.text

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/copy-of-original/copy',
        json={"source_scene_id": "original"},
    )
    assert response.status_code == 201, response.text

    original = db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='original').first()
    duplicate = db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='copy-of-original').first()
    assert duplicate is not None
    assert duplicate.image == original.image
    assert (duplicate.width, duplicate.height) == (24, 16)


@pytest.mark.asyncio
async def test_copy_scene_image_from_missing_scene_is_404(async_client, db, redis):
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/new-scene/copy',
        json={"source_scene_id": "never-rendered"},
    )
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_copy_scene_image_from_local_template(async_client, db, redis):
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    template = Template(
        project_id=async_client.project_id,
        name="Local",
        scenes=[],
        image=_png_bytes((9, 9, 9), (30, 20)),
        image_width=30,
        image_height=20,
    )
    db.add(template)
    db.commit()
    db.refresh(template)

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/scene-1/copy', json={"template_id": template.id}
    )
    assert response.status_code == 201, response.text
    row = db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='scene-1').first()
    assert row is not None and (row.width, row.height) == (30, 20)


@pytest.mark.asyncio
async def test_copy_scene_image_from_system_repository_path(async_client, db, redis, monkeypatch, tmp_path):
    """Bundled repository covers are read off disk, never over the network."""
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')

    import json

    import app.api.repositories as repositories_module

    template_dir = tmp_path / "samples" / "sunrise"
    template_dir.mkdir(parents=True)
    (template_dir / "image.png").write_bytes(_png_bytes((5, 6, 7), (16, 12)))
    (template_dir / "template.json").write_text(json.dumps({"name": "Sunrise", "image": "./image.png"}))
    monkeypatch.setattr(repositories_module, "SYSTEM_REPOSITORIES_PATH", tmp_path)

    fetched: list[str] = []
    _fake_httpx(monkeypatch, {}, fetched)

    response = await async_client.post(
        f'/api/frames/{frame.id}/scene_images/scene-1/copy',
        json={"url": "/api/repositories/system/samples/templates/sunrise/image"},
    )
    assert response.status_code == 201, response.text
    assert fetched == []
    row = db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='scene-1').first()
    assert row is not None and (row.width, row.height) == (16, 12)


@pytest.mark.asyncio
async def test_copy_scene_image_without_a_source_is_400(async_client, db, redis):
    frame = await new_frame(db, redis, 'CoverFrame', 'localhost', 'localhost')
    response = await async_client.post(f'/api/frames/{frame.id}/scene_images/scene-1/copy', json={})
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_copy_scene_image_unknown_frame_is_404(async_client, db, redis):
    response = await async_client.post('/api/frames/99999/scene_images/scene-1/copy', json={"url": "x"})
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_get_scene_image_serves_the_status_screens_slashed_id(async_client, db, redis):
    """`system/index` — the frame's built-in status screen — is a scene id
    with a slash in it. A single-segment {scene_id} 404'd on it, which is what
    broke the status screen tile the moment it was listed outside the
    on-device panel (2026-09-13): the SPA logged a failed resource on every
    workspace route that drew the tile. (Only the GET is widened; nothing
    POSTs this id — the backend pulls the picture off the device.)"""
    frame = await new_frame(db, redis, 'StatusFrame', 'localhost', 'localhost')
    url = f'/api/projects/{frame.project_id}/frames/{frame.id}/scene_images/system/index'

    # Nothing rendered yet: a placeholder the size of the panel, not a 404.
    placeholder = await async_client.get(url)
    assert placeholder.status_code == 200, placeholder.text
    assert placeholder.headers['content-type'].startswith('image/')
    # ...and one the browser must not keep: the real picture is on its way.
    assert placeholder.headers['cache-control'] == 'no-store'

    # And once the frame's picture has been stored, that is what comes back.
    png = _png_bytes((5, 6, 7), (32, 24))
    stored = SceneImage(
        project_id=frame.project_id,
        frame_id=frame.id,
        scene_id='system/index',
        image=png,
        width=32,
        height=24,
    )
    db.add(stored)
    db.commit()

    served = await async_client.get(url)
    assert served.status_code == 200, served.text
    assert served.content == png
    assert served.headers['cache-control'] == 'private, max-age=86400'



def test_a_snapshot_is_refused_on_its_header_when_it_has_too_many_pixels(monkeypatch):
    """A few kilobytes of PNG can claim billions of pixels; the size is
    checked before the decode, under Pillow's own (warning-only) ceiling."""
    import io

    import pytest
    from PIL import Image

    from app.api import scene_images

    buffer = io.BytesIO()
    Image.new("RGB", (64, 48), "white").save(buffer, format="PNG")
    png = buffer.getvalue()
    assert scene_images._normalize_scene_image(png)[1:3] == (64, 48)
    monkeypatch.setattr(scene_images, "MAX_SCENE_IMAGE_PIXELS", 64 * 48 - 1)
    with pytest.raises(ValueError):
        scene_images._normalize_scene_image(png)


def test_a_frames_bmp_is_a_bmp_and_no_larger_than_a_panel(monkeypatch):
    """What a frame says it shows goes through the same ceiling as a scene's
    snapshot, and a PNG under a BMP's name is not decoded as one."""
    import io

    import pytest
    from PIL import Image

    from app.api import scene_images
    from app.api.frames import _coerce_frame_image_to_png

    def picture(kind):
        buffer = io.BytesIO()
        Image.new("RGB", (64, 48), "white").save(buffer, format=kind)
        return buffer.getvalue()

    bmp_type = {"content-type": "image/bmp"}
    assert _coerce_frame_image_to_png(picture("BMP"), bmp_type).startswith(b"\x89PNG")
    with pytest.raises(OSError):
        _coerce_frame_image_to_png(picture("PNG"), bmp_type)
    monkeypatch.setattr(scene_images, "MAX_SCENE_IMAGE_PIXELS", 64 * 48 - 1)
    with pytest.raises(ValueError):
        _coerce_frame_image_to_png(picture("BMP"), bmp_type)
    with pytest.raises(ValueError):
        scene_images._generate_thumbnail(picture("PNG"))


def test_pillows_ceiling_comes_back_whatever_the_threads_do():
    """Two openers on worker threads used to put back each other's raised
    ceiling, which then held for every later open in the process."""
    import io
    from concurrent.futures import ThreadPoolExecutor

    from PIL import Image

    from app.utils import photos

    buffer = io.BytesIO()
    Image.new("RGB", (8, 8), "white").save(buffer, format="JPEG")
    data = buffer.getvalue()
    before = Image.MAX_IMAGE_PIXELS
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda _: photos.thumbnail_of(data, "a.jpg"), range(400)))
    assert Image.MAX_IMAGE_PIXELS == before
