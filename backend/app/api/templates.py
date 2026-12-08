import base64
import copy
import io
import re
import urllib.parse
import zipfile
import json
import string

import httpx
from PIL import Image
from fastapi import Depends, HTTPException, UploadFile, File, Form, Request
from fastapi.responses import Response, StreamingResponse, JSONResponse
from sqlalchemy.orm import Session

from app.database import get_db
from app.api.project_scope import project_get_or_404, project_query
from app.config import config
from arq import ArqRedis as Redis
from app.models.template import Template
from app.models.frame import Frame
from app.schemas.templates import (
    TemplateResponse,
    TemplatesListResponse,
    CreateTemplateRequest,
    UpdateTemplateRequest,
)
from app.api import api_project, api_open
from app.redis import get_redis
from app.tenancy import current_project_id, get_user_project
from app.utils.legacy_app_migration import migrate_legacy_apps_in_scenes
from app.utils.network import assert_url_target_allowed, guarded_transport
from app.utils.retired_apps import retire_apps_in_scenes
from app.utils.upload_limits import (
    MAX_TEMPLATE_MEMBER_BYTES,
    MAX_TEMPLATE_ZIP_BYTES,
    fetch_body_limited,
    read_upload_limited,
    read_zip_member_limited,
    reject_oversized_content_length,
)
from app.utils.scene_execution import retire_compiled_scenes
from app.utils.app_config import bad_app_configs_message
from app.utils.scene_layouts import bad_layouts_message
from app.utils.versions import current_frameos_version
from app.api.auth import get_current_user_from_request


def safe_template_name(template: Template) -> str:
    template_name = template.name or 'Template'
    safe_chars = "-_.() %s%s" % (string.ascii_letters, string.digits)
    template_name = ''.join(c if c in safe_chars else ' ' for c in template_name).strip()
    return ' '.join(template_name.split()) or 'Template'


_FRAMEOS_ZIP_META_RE = re.compile(
    r'<meta\s+[^>]*?(?:name=["\']frameos:zip["\'][^>]*?content=["\']([^"\']+)["\']'
    r'|content=["\']([^"\']+)["\'][^>]*?name=["\']frameos:zip["\'])',
    re.IGNORECASE,
)


def frameos_zip_url_from_html(content: bytes, page_url: str) -> str | None:
    """The template zip URL a scene page advertises via
    <meta name="frameos:zip" content="...">, resolved against the page URL."""
    try:
        html = content[:262144].decode("utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        return None
    match = _FRAMEOS_ZIP_META_RE.search(html)
    if not match:
        return None
    zip_url = (match.group(1) or match.group(2) or "").strip().replace("&amp;", "&")
    if not zip_url:
        return None
    return urllib.parse.urljoin(page_url, zip_url)


_STORE_ZIP_PATH = re.compile(r"^/api/store/scenes/[^/]+/download$")


def store_zip_url_as_written(url: str) -> str:
    """A scene store's zip download URL, asking for a scene that is one app
    as it is written (`app=1`, docs/scene-apps.md): this backend reads the
    form, and the store hands anyone who does not ask the graph it stands
    for. Any other URL comes back as it is."""
    parts = urllib.parse.urlsplit(url)
    if not _STORE_ZIP_PATH.match(parts.path):
        return url
    query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    if any(key == "app" for key, _ in query):
        return url
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode([*query, ("app", "1")])))


def strip_scene_prompts(scenes):
    """Older AI-generated scenes carry the user's prompt in settings.prompt. It
    was never needed to run the scene and can hold more than the user meant to
    share, so it never leaves in an exported scenes.json."""
    if not isinstance(scenes, list):
        return scenes
    scenes = copy.deepcopy(scenes)
    for scene in scenes:
        settings = scene.get('settings') if isinstance(scene, dict) else None
        if isinstance(settings, dict):
            settings.pop('prompt', None)
    return scenes


def _url_for_messages(url: str) -> str:
    """The URL as an error message names it: without its query string, which
    is where a store sharing link (`?share=...`) keeps its token."""
    return url.split("?", 1)[0]


def template_download_error(exc: httpx.HTTPError, url: str) -> HTTPException:
    """A failed template download as the 4xx/502 the Templates drawer shows.

    Before this, an upstream 404 surfaced as a 500 wrapping httpx's own text.
    The common case is a private FrameOS Cloud scene fetched without its
    owner's link token: the store answers 404 so the scene's existence stays
    private, and the hint says what does make the install work."""
    shown = _url_for_messages(url)
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        detail = f"Could not download the template from {shown}: the server answered HTTP {status}."
        if status in (401, 403, 404):
            detail += (
                " If this is a private FrameOS Cloud scene, install it from the Private scenes page"
                " of a backend linked to the account that owns it, or use the scene's sharing link."
            )
        if status in (404, 410):
            return HTTPException(status_code=status, detail=detail)
        if status in (401, 403):
            return HTTPException(status_code=403, detail=detail)
        return HTTPException(status_code=502, detail=detail)
    return HTTPException(
        status_code=502,
        detail=f"Could not download the template from {shown}: {exc.__class__.__name__}.",
    )


def template_zip_bytes(template: Template) -> bytes:
    """The template interchange zip: {name}/template.json + scenes.json + image.jpg.
    Also the payload format for cloud template backups."""
    template_name = safe_template_name(template)
    template_dict = template.to_dict()
    template_dict.pop('id', None)
    in_memory = io.BytesIO()
    with zipfile.ZipFile(in_memory, 'a', zipfile.ZIP_DEFLATED) as zf:
        scenes = strip_scene_prompts(template_dict.pop('scenes', []))
        template_dict['scenes'] = './scenes.json'
        template_dict['image'] = './image.jpg'
        # The FrameOS version this template was exported with. Informational —
        # the store surfaces it so people know what a scene was built/tested on.
        template_dict['frameosVersion'] = current_frameos_version()
        zf.writestr(f"{template_name}/scenes.json", json.dumps(scenes, indent=2))
        zf.writestr(f"{template_name}/template.json", json.dumps(template_dict, indent=2))
        if template.image:
            zf.writestr(f"{template_name}/image.jpg", template.image)
    in_memory.seek(0)
    return in_memory.getvalue()


def open_template_zip(zip_bytes: bytes) -> zipfile.ZipFile:
    """A ZipFile over `zip_bytes`, 422 (not 500) when it is not a zip."""
    if len(zip_bytes) > MAX_TEMPLATE_ZIP_BYTES:
        raise HTTPException(status_code=413, detail="Template zip too large")
    try:
        return zipfile.ZipFile(io.BytesIO(zip_bytes))
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=422, detail="Not a valid template .zip") from exc


def template_zip_folder(zip_file: zipfile.ZipFile) -> str:
    """The folder template.json lives in ('' at the root, else 'Name/')."""
    folder_name = ''
    for name_in_zip in zip_file.namelist():
        if name_in_zip == 'template.json':
            return ''
        elif name_in_zip.endswith('/template.json'):
            if folder_name == '' or len(name_in_zip) < len(folder_name):
                folder_name = name_in_zip[:-len('template.json')]
    return folder_name


def read_template_member(zip_file: zipfile.ZipFile, name: str) -> bytes:
    """A member of the template zip, capped: template.json, scenes.json and
    the cover are all inflated into memory."""
    return read_zip_member_limited(zip_file, name, MAX_TEMPLATE_MEMBER_BYTES)


def parse_template_zip(zip_bytes: bytes) -> dict:
    """Inverse of template_zip_bytes: returns template fields incl. scenes/image."""
    zip_file = open_template_zip(zip_bytes)
    folder_name = template_zip_folder(zip_file)

    data = json.loads(read_template_member(zip_file, f'{folder_name}template.json'))
    data['scenes'] = json.loads(read_template_member(zip_file, f'{folder_name}scenes.json'))
    image = data.get('image')
    if isinstance(image, str) and image.startswith('./'):
        image_path = image[len('./'):]
        try:
            data['image'] = read_template_member(zip_file, f'{folder_name}{image_path}')
        except KeyError:
            data['image'] = None
    else:
        data['image'] = None
    return data


def respond_with_template(template: Template):
    if not template:
        raise HTTPException(status_code=404, detail="Template not found")

    template_name = safe_template_name(template)
    return Response(
        template_zip_bytes(template),
        media_type='application/zip',
        headers={"Content-Disposition": f"attachment; filename={template_name}.zip"}
    )


@api_project.post("/templates", status_code=201)
async def create_template(
    request: Request,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
    file: UploadFile = File(None),
    url: str = Form(None),
    from_frame_id: int = Form(None),
    format: str = Form(None),
    name: str = Form(None),
    description: str = Form(None),
    scenes: str = Form(None),
    config: str = Form(None),
    image: str = Form(None),
    imageWidth: int = Form(None),
    imageHeight: int = Form(None),
):
    """
    Create a template. Supports:
      - multipart/form-data with file upload
      - multipart/form-data with "url"
      - raw JSON body (application/json) containing name, scenes, etc.
      - merges old Flask logic that handled either request.files['file'] or request.json['url'] etc.
    """
    # The zip (uploaded, or fetched from the pasted URL) is inflated in memory.
    reject_oversized_content_length(request, MAX_TEMPLATE_ZIP_BYTES)

    # Attempt to parse any JSON body if the Content-Type is application/json
    try:
        parsed_json = await request.json()
    except:
        parsed_json = {}

    # Merge JSON fields if form fields are None
    url = url or parsed_json.get('url')
    format = format or parsed_json.get('format')
    name = name or parsed_json.get('name')
    description = description or parsed_json.get('description')
    from_frame_id = from_frame_id or parsed_json.get('from_frame_id')
    # When saving specific scenes off a frame, the preview should be the
    # snapshot of one of *those* scenes, not whatever the frame shows now.
    image_scene_id = parsed_json.get('image_scene_id')

    # Scenes/config might come as JSON arrays or as strings
    if not scenes and parsed_json.get('scenes') is not None:
        scenes = json.dumps(parsed_json.get('scenes'))
    if not config and parsed_json.get('config') is not None:
        config = json.dumps(parsed_json.get('config'))

    # Convert them from JSON string -> Python object
    scenes = json.loads(scenes) if scenes else None
    config = json.loads(config) if config else None

    # If image is not in form, use JSON
    if not image and parsed_json.get('image'):
        image = parsed_json.get('image')

    imageWidth = imageWidth or parsed_json.get('imageWidth') or parsed_json.get('image_width')
    imageHeight = imageHeight or parsed_json.get('imageHeight') or parsed_json.get('image_height')

    zip_file = None
    # If file was uploaded via form
    if file and file.filename:
        zip_file = open_template_zip(await read_upload_limited(file, MAX_TEMPLATE_ZIP_BYTES))
    elif url:
        # If we have a URL, fetch it — streamed, and never more than the zip
        # cap into memory. URLs on the linked cloud provider get the link
        # token attached so private cloud scenes install.
        from app.utils.cloud_backup import cloud_headers_for_url

        url = store_zip_url_as_written(url)
        await assert_url_target_allowed(url, what="Template URL")
        fetching = url
        try:
            async with httpx.AsyncClient(timeout=30, transport=guarded_transport()) as client:
                content = await fetch_body_limited(
                    client, url, MAX_TEMPLATE_ZIP_BYTES, headers=cloud_headers_for_url(db, url)
                )
                if not zipfile.is_zipfile(io.BytesIO(content)):
                    # Not a zip: maybe a scene page (e.g. a FrameOS Cloud store
                    # page) that advertises its zip in a <meta name="frameos:zip">
                    # tag — so pasting the page URL installs the scene.
                    zip_url = frameos_zip_url_from_html(content, url)
                    if not zip_url:
                        raise HTTPException(
                            status_code=422,
                            detail="URL is neither a template .zip nor a page with a frameos:zip meta tag",
                        )
                    zip_url = store_zip_url_as_written(zip_url)
                    # The page chose this URL, not the user: same guard again.
                    await assert_url_target_allowed(zip_url, what="Template zip URL")
                    fetching = zip_url
                    content = await fetch_body_limited(
                        client, zip_url, MAX_TEMPLATE_ZIP_BYTES, headers=cloud_headers_for_url(db, zip_url)
                    )
        except httpx.HTTPError as exc:
            # The store's 404 for a private scene, a 410 for a pulled one, a
            # host that is down: a readable 4xx/502, not a 500.
            raise template_download_error(exc, fetching) from exc
        zip_file = open_template_zip(content)

    data = {
        "from_frame_id": from_frame_id,
        "name": name,
        "description": description,
        "scenes": scenes,
        "config": config,
        "format": format,
        "image": image,
        "imageWidth": imageWidth,
        "imageHeight": imageHeight,
    }

    # If we have a zip file, parse template.json and scenes.json
    if zip_file:
        folder_name = template_zip_folder(zip_file)

        template_json = read_template_member(zip_file, f'{folder_name}template.json')
        scenes_json = read_template_member(zip_file, f'{folder_name}scenes.json')

        parsed_data = json.loads(template_json)
        parsed_data['scenes'] = json.loads(scenes_json)

        # Merge into data if not already provided
        for k, v in parsed_data.items():
            if data.get(k) is None:
                data[k] = v

        # If there's an image
        img_val = data.get('image', '')
        if isinstance(img_val, str):
            if img_val.startswith('data:image/'):
                _, b64data = img_val.split(';base64,', 1)
                img_val = base64.b64decode(b64data)
            elif img_val.startswith('./'):
                image_path = img_val[len('./'):]
                img_val = read_template_member(zip_file, f'{folder_name}{image_path}')
            elif img_val.startswith('http:') or img_val.startswith('https:'):
                from app.utils.cloud_backup import cloud_headers_for_url

                await assert_url_target_allowed(img_val, what="Template image URL")
                async with httpx.AsyncClient(timeout=30, transport=guarded_transport()) as client:
                    img_val = await fetch_body_limited(
                        client, img_val, MAX_TEMPLATE_MEMBER_BYTES, headers=cloud_headers_for_url(db, img_val)
                    )
            else:
                img_val = None
            data['image'] = img_val
            if img_val:
                img_obj = Image.open(io.BytesIO(img_val))
                data['imageWidth'] = img_obj.width
                data['imageHeight'] = img_obj.height

    # If from_frame_id is provided, attempt to fetch image from frame cache
    project_id = current_project_id()
    if data.get('from_frame_id'):
        frame_id = data['from_frame_id']
        frame = db.query(Frame).filter_by(project_id=project_id, id=frame_id).first()
        if frame:
            last_image = None
            if image_scene_id:
                from app.models.scene_image import SceneImage

                scene_image = (
                    db.query(SceneImage)
                    .filter_by(project_id=project_id, frame_id=frame.id, scene_id=image_scene_id)
                    .first()
                )
                if scene_image:
                    last_image = scene_image.image
            if not last_image:
                cache_key = f'frame:{frame.id}:image'
                last_image = await redis.get(cache_key)
            if last_image:
                try:
                    img_obj = Image.open(io.BytesIO(last_image))
                    data['image'] = last_image
                    data['imageWidth'] = img_obj.width
                    data['imageHeight'] = img_obj.height
                except Exception:
                    pass

    # Now validate data with the updated Pydantic model
    create_req = CreateTemplateRequest(**data)

    # Imported templates may predate the removal of the legacy/* apps, or of
    # a retired Nim app (data/immich)
    if isinstance(create_req.scenes, list):
        # An app's config.json is read one way everywhere
        # (utils/app_config.py): a scene with one that is not strict JSON is
        # not imported or saved.
        bad_app_configs = bad_app_configs_message(create_req.scenes)
        if bad_app_configs:
            raise HTTPException(status_code=400, detail=bad_app_configs)
        migrate_legacy_apps_in_scenes(create_req.scenes)
        retire_apps_in_scenes(create_req.scenes)
        retire_compiled_scenes(create_req.scenes)

    new_template = Template(
        project_id=project_id,
        name=create_req.name,
        description=create_req.description,
        scenes=create_req.scenes,
        config=create_req.config,
        image=create_req.image if isinstance(create_req.image, bytes) else create_req.image,
        image_width=create_req.imageWidth,
        image_height=create_req.imageHeight,
    )

    # If user requested an immediate response format
    if create_req.format == 'zip':
        return respond_with_template(new_template)
    elif create_req.format == 'scenes':
        return JSONResponse(content=new_template.scenes or [], status_code=201)

    # Otherwise, persist it in DB
    db.add(new_template)
    db.commit()
    db.refresh(new_template)
    return new_template.to_dict()


@api_project.get("/templates", response_model=TemplatesListResponse)
async def get_templates(db: Session = Depends(get_db)):
    templates = project_query(db, Template).all()
    result = []
    for t in templates:
        d = t.to_dict()
        result.append(d)
    return result


@api_project.get("/templates/{template_id}", response_model=TemplateResponse)
async def get_template(template_id: str, db: Session = Depends(get_db)):
    template = project_get_or_404(db, Template, template_id, detail="Template not found")
    d = template.to_dict()
    return d

@api_open.get("/projects/{project_id}/templates/{template_id}/image")
async def get_template_image(project_id: int, template_id: str, request: Request, db: Session = Depends(get_db)):
    if config.HASSIO_RUN_MODE != 'ingress':
        # All modes except ingress require an authenticated session
        user = await get_current_user_from_request(request, db)
        if user is None or get_user_project(db, user, project_id) is None:
            raise HTTPException(status_code=401, detail="Unauthorized")

    template = db.query(Template).filter_by(project_id=project_id, id=template_id).first()
    if not template or not template.image:
        raise HTTPException(status_code=404, detail="Template not found")

    return StreamingResponse(io.BytesIO(template.image), media_type='image/jpeg')


@api_project.get("/templates/{template_id}/export")
async def export_template(template_id: str, db: Session = Depends(get_db)):
    template = project_get_or_404(db, Template, template_id, detail="Template not found")
    return respond_with_template(template)


def with_main_scene_layout(scenes: list | None, is_layout: bool) -> list | None:
    """The scenes with the one the template starts on (else the first) made a
    layout or a normal scene (docs/scene-layouts.md). A new list, so the JSON
    column sees the change."""
    if not scenes:
        return scenes
    updated = copy.deepcopy(scenes)
    main = next((scene for scene in updated if isinstance(scene, dict) and scene.get("default")), updated[0])
    if isinstance(main, dict):
        settings = {key: value for key, value in (main.get("settings") or {}).items() if key != "isLayout"}
        if is_layout:
            settings["isLayout"] = True
        main["settings"] = settings
    return updated


@api_project.patch("/templates/{template_id}", response_model=TemplateResponse)
async def update_template(template_id: str, data: UpdateTemplateRequest, db: Session = Depends(get_db)):
    template = project_get_or_404(db, Template, template_id, detail="Template not found")

    if data.name is not None:
        template.name = data.name
    if data.description is not None:
        template.description = data.description
    scenes = template.scenes
    if data.scenes is not None:
        # The scene editor's save: the same normalisation as a create.
        scenes = data.scenes
        migrate_legacy_apps_in_scenes(scenes)
        retire_apps_in_scenes(scenes)
        retire_compiled_scenes(scenes)
    if data.isLayout is not None:
        scenes = with_main_scene_layout(scenes, data.isLayout)
    if data.scenes is not None or data.isLayout is not None:
        bad_layouts = bad_layouts_message(scenes) if data.scenes is not None or data.isLayout else None
        if bad_layouts:
            raise HTTPException(status_code=400, detail=bad_layouts)
        bad_app_configs = bad_app_configs_message(scenes) if data.scenes is not None else None
        if bad_app_configs:
            raise HTTPException(status_code=400, detail=bad_app_configs)
        template.scenes = scenes
    db.commit()
    db.refresh(template)

    d = template.to_dict()
    return d


@api_project.delete("/templates/{template_id}")
async def delete_template(template_id: str, db: Session = Depends(get_db)):
    template = project_get_or_404(db, Template, template_id, detail="Template not found")
    db.delete(template)
    db.commit()
    return {"message": "Template deleted successfully"}
