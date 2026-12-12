import logging
import asyncio
import hashlib
import json
import os
from functools import lru_cache
from datetime import datetime, timedelta
from http import HTTPStatus
from pathlib import Path
from fastapi import Depends, HTTPException, Request
from fastapi.responses import FileResponse
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.database import SessionLocal, get_db
from app.api.project_scope import project_get_or_404, project_query
from app.models.settings import Settings
from app.models.repository import Repository
from app.tenancy import current_project_id
from app.utils.network import assert_url_target_allowed
from app.utils.repo_scenes import load_scenes, packed_scenes_text
from app.schemas.repositories import (
    RepositoryCreateRequest,
    RepositoryUpdateRequest,
    RepositoryResponse,
    RepositoriesListResponse,
)
from app.config import config
from app.utils.versions import current_frameos_version
from app.api.auth import get_current_user_from_request
from . import api_project, api_user, api_open

FRAMEOS_SAMPLES_URL = "https://repo.frameos.net/samples/repository.json"
FRAMEOS_GALLERY_URL = "https://repo.frameos.net/gallery/repository.json"
CLOUD_STORE_REPOSITORY_MARKER = "@system/cloud_store_repository_added"
CLOUD_STORE_PATH_PREFIX = "/api/store/"

SYSTEM_REPOSITORIES_PATH = Path(__file__).resolve().parents[3] / "repo" / "scenes"

# Strong references to the fire-and-forget refresh tasks, so the event loop
# does not garbage-collect one mid-flight. Tests await these.
background_refresh_tasks: set[asyncio.Task] = set()
_refreshing_repository_ids: set[str] = set()


def cloud_store_repository_url(provider_url: str) -> str:
    """The provider's store index this backend should track.

    The versioned index (``/api/store/{frameosVersion}/repository.json``) only
    lists scenes that run on the FrameOS version we ship, instead of every
    public scene. It sits one directory deeper than the unversioned index, so
    the provider emits absolute image/zip URLs there (a "./" would resolve
    inside the version folder); ``Repository.update_templates`` handles both.
    """
    base = provider_url.rstrip("/")
    version = current_frameos_version()
    if not version:
        # No versions.json (source checkouts, odd packaging): the unversioned
        # index is the honest fallback rather than a made-up version.
        return f"{base}{CLOUD_STORE_PATH_PREFIX}repository.json"
    return f"{base}{CLOUD_STORE_PATH_PREFIX}{version}/repository.json"


def _is_same_provider_store_url(url: str | None, provider_url: str) -> bool:
    """True when `url` is a store index of `provider_url`, any version."""
    if not isinstance(url, str):
        return False
    return url.startswith(provider_url.rstrip("/") + CLOUD_STORE_PATH_PREFIX)


async def _refresh_repository(repository_id: str, project_id: int) -> None:
    """Refresh one repository's cached templates *and persist the result*.

    This used to be ``asyncio.create_task(r.update_templates())`` on the
    request's ORM object: the fetch happened, but nothing ever committed it, so
    the cached copy never changed. The scene picker renders `template.image`
    straight out of this cache, so a store that renames, re-ids or unpublishes
    scenes left every card pointing at a dead image URL — blank covers forever.
    """
    db = SessionLocal()
    try:
        repository = db.query(Repository).filter_by(id=repository_id, project_id=project_id).first()
        if repository is None:
            return
        await repository.update_templates()
        db.commit()
    except Exception:  # noqa: BLE001 — a background refresh must never take the loop down
        logging.exception("Failed to refresh repository %s", repository_id)
        db.rollback()
    finally:
        db.close()


# How long a listing waits for a stale repository's refresh before answering
# with whatever is cached. Long enough for a healthy provider (well under a
# second), short enough that a dead one does not hang the scene picker: the
# refresh itself keeps running in the background and the next listing sees it.
STALE_REFRESH_WAIT_SECONDS = 5.0


def _schedule_repository_refresh(repository: Repository) -> asyncio.Task | None:
    """Start refreshing `repository` in the background; returns the task, or
    None when a refresh for it is already in flight."""
    repository_id = repository.id
    if repository_id in _refreshing_repository_ids:
        # Listings are polled; one in-flight refresh per repository is plenty.
        return None
    _refreshing_repository_ids.add(repository_id)
    task = asyncio.create_task(_refresh_repository(repository_id, repository.project_id))
    background_refresh_tasks.add(task)

    def _done(finished: asyncio.Task) -> None:
        background_refresh_tasks.discard(finished)
        _refreshing_repository_ids.discard(repository_id)

    task.add_done_callback(_done)
    return task


@lru_cache(maxsize=256)
def _packed_scenes_version(scenes_path: Path, _files: tuple[tuple[str, int, int], ...]) -> str:
    return hashlib.sha256(packed_scenes_text(scenes_path).encode("utf-8")).hexdigest()[:12]


def _scenes_file_version(scenes_path: Path) -> str:
    """A hash of the packed scenes, taken again when a file beside them changes.
    The text, not the files it is in: how the repo keeps a scene is no update of it."""
    files = []
    for folder, _, names in os.walk(scenes_path.parent):
        for name in names:
            path = os.path.join(folder, name)
            stat = os.stat(path)
            files.append((path, stat.st_mtime_ns, stat.st_size))
    return _packed_scenes_version(scenes_path, tuple(sorted(files)))


def _load_template_definition(repository_slug: str, template_dir: Path):
    template_path = template_dir / "template.json"
    if not template_path.is_file():
        return None

    with template_path.open("r", encoding="utf-8") as template_file:
        template_data = json.load(template_file)

    template_data.setdefault("id", template_dir.name)

    image_path = template_data.get("image")
    if image_path:
        template_data["image"] = f"/api/repositories/system/{repository_slug}/templates/{template_dir.name}/image"

    # Installed scenes track the template version they came from, so clients
    # can offer updates. An explicit "version" in template.json wins; otherwise
    # the version is a content hash of the scenes, so any change counts.
    version = template_data.get("version")

    # Scenes can be large (embedded app sources), so the listing only carries
    # a URL; clients fetch the scenes on install or when otherwise needed.
    scenes_reference = template_data.pop("scenes", None)
    if isinstance(scenes_reference, str):
        scenes_path = _resolve_template_resource(template_dir, scenes_reference)
        if scenes_path and scenes_path.is_file():
            template_data["scenesUrl"] = (
                f"/api/repositories/system/{repository_slug}/templates/{template_dir.name}/scenes.json"
            )
            if not version:
                version = _scenes_file_version(scenes_path)
    elif isinstance(scenes_reference, list):
        template_data["scenes"] = scenes_reference
        if not version:
            version = hashlib.sha256(
                json.dumps(scenes_reference, sort_keys=True).encode("utf-8")
            ).hexdigest()[:12]

    if version:
        template_data["version"] = str(version)

    return template_data


def _load_template_scenes(repository_slug: str, template_slug: str):
    repository_path = SYSTEM_REPOSITORIES_PATH / repository_slug
    if not repository_path.is_dir():
        raise HTTPException(status_code=404, detail="Repository not found")

    template_dir = repository_path / template_slug
    template_path = template_dir / "template.json"
    if not template_dir.is_dir() or not template_path.is_file():
        raise HTTPException(status_code=404, detail="Template not found")

    with template_path.open("r", encoding="utf-8") as template_file:
        template_data = json.load(template_file)

    scenes_reference = template_data.get("scenes")
    if isinstance(scenes_reference, list):
        return scenes_reference

    if isinstance(scenes_reference, str):
        scenes_path = _resolve_template_resource(template_dir, scenes_reference)
        if scenes_path and scenes_path.is_file():
            return load_scenes(scenes_path)

    raise HTTPException(status_code=404, detail="Template scenes not found")


def _resolve_template_resource(base_dir: Path, resource_path: str) -> Path | None:
    if not resource_path:
        return None

    relative_path = resource_path[2:] if resource_path.startswith("./") else resource_path
    candidate_path = (base_dir / relative_path).resolve()

    try:
        candidate_path.relative_to(base_dir.resolve())
    except ValueError:
        return None

    return candidate_path


def _load_system_repository(repository_dir: Path):
    repository_slug = repository_dir.name
    repository_metadata_path = repository_dir / "repository.json"
    metadata: dict[str, str | None] = {}
    if repository_metadata_path.is_file():
        with repository_metadata_path.open("r", encoding="utf-8") as repository_file:
            metadata = json.load(repository_file)

    templates = []
    for template_dir in sorted(path for path in repository_dir.iterdir() if path.is_dir()):
        template_definition = _load_template_definition(repository_slug, template_dir)
        if template_definition:
            templates.append(template_definition)

    return {
        "id": f"system-{repository_slug}",
        "name": metadata.get("name") or repository_slug.title(),
        "description": metadata.get("description"),
        "url": f"/api/repositories/system/{repository_slug}/repository.json",
        "last_updated_at": None,
        "templates": templates,
    }


@api_project.post("/repositories", response_model=RepositoryResponse, status_code=201)
async def create_repository(data: RepositoryCreateRequest, db: Session = Depends(get_db)):
    project_id = current_project_id()
    url = data.url
    if not url:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail="Missing URL")

    await assert_url_target_allowed(url, what="Repository URL")

    try:
        new_repository = Repository(project_id=project_id, name="", url=url)
        await new_repository.update_templates()
        db.add(new_repository)
        db.commit()
        db.refresh(new_repository)
        return new_repository
    except SQLAlchemyError as e:
        logging.error(f'Database error: {e}')
        raise HTTPException(status_code=500, detail="Database error")

@api_user.get("/repositories/system", response_model=RepositoriesListResponse)
async def get_system_repositories(db: Session = Depends(get_db)):
    if not SYSTEM_REPOSITORIES_PATH.exists():
        return []

    repositories = []
    paths = [path for path in SYSTEM_REPOSITORIES_PATH.iterdir() if path.is_dir()]
    for repository_dir in paths:
        repositories.append(_load_system_repository(repository_dir))

    # Sort order: samples first, then gallery, then everything else alphabetically
    def sort_key(repo):
        if repo.get('id') == "system-samples":
            return (0, "")
        elif repo.get('id') == "system-gallery":
            return (1, "")
        return (2, repo.get('id') or "")

    repositories.sort(key=sort_key)

    return repositories


@api_open.get("/repositories/system/{repository_slug}/templates/{template_slug}/image")
async def get_system_repository_image(
    repository_slug: str,
    template_slug: str,
    request: Request,
    db: Session = Depends(get_db),
):
    if config.HASSIO_RUN_MODE != 'ingress':
        if not await get_current_user_from_request(request, db):
            raise HTTPException(status_code=401, detail="Unauthorized")

    # One folder each, as the scenes.json route below checks: ".." would
    # look for a template.json above the bundled repositories.
    if any("/" in slug or "\\" in slug or slug in (".", "..") for slug in (repository_slug, template_slug)):
        raise HTTPException(status_code=404, detail="Template not found")
    repository_path = SYSTEM_REPOSITORIES_PATH / repository_slug
    if not repository_path.is_dir():
        raise HTTPException(status_code=404, detail="Repository not found")

    template_path = repository_path / template_slug
    if not template_path.is_dir():
        raise HTTPException(status_code=404, detail="Template not found")

    template_definition_path = template_path / "template.json"
    if not template_definition_path.is_file():
        raise HTTPException(status_code=404, detail="Template not found")

    with template_definition_path.open("r", encoding="utf-8") as template_file:
        template_data = json.load(template_file)

    image_reference = template_data.get("image")
    if not isinstance(image_reference, str) or not image_reference:
        raise HTTPException(status_code=404, detail="Template image not found")

    image_path = _resolve_template_resource(template_path, image_reference)
    if not image_path or not image_path.is_file():
        raise HTTPException(status_code=404, detail="Template image not found")

    return FileResponse(image_path)

@api_user.get("/repositories/system/{repository_slug}/templates/{template_slug}/scenes.json")
async def get_system_repository_template_scenes(repository_slug: str, template_slug: str):
    if any("/" in slug or "\\" in slug or slug in (".", "..") for slug in (repository_slug, template_slug)):
        raise HTTPException(status_code=404, detail="Template not found")
    return _load_template_scenes(repository_slug, template_slug)


@api_project.get("/repositories", response_model=RepositoriesListResponse)
async def get_repositories(db: Session = Depends(get_db)):
    project_id = current_project_id()
    try:
        if db.query(Settings).filter_by(project_id=project_id, key="@system/repository_global_cleanup").first():
            # We're good here. No need to do all the checks
            pass
        else:
            # Remove old repo if it exists
            if db.query(Settings).filter_by(project_id=project_id, key="@system/repository_init_done").first():
                old_url = "https://repo.frameos.net/versions/0/templates.json"
                repository = db.query(Repository).filter_by(project_id=project_id, url=old_url).first()
                if repository:
                    db.delete(repository)
                db.delete(db.query(Settings).filter_by(project_id=project_id, key="@system/repository_init_done").first())
                db.commit()

            # delete old gallery/samples repos
            if db.query(Settings).filter_by(project_id=project_id, key="@system/repository_samples_done").first():
                repository = db.query(Repository).filter_by(project_id=project_id, url=FRAMEOS_SAMPLES_URL).first()
                if repository:
                    db.delete(repository)
                db.delete(db.query(Settings).filter_by(project_id=project_id, key="@system/repository_samples_done").first())

            if db.query(Settings).filter_by(project_id=project_id, key="@system/repository_gallery_done").first():
                repository = db.query(Repository).filter_by(project_id=project_id, url=FRAMEOS_GALLERY_URL).first()
                if repository:
                    db.delete(repository)
                db.delete(db.query(Settings).filter_by(project_id=project_id, key="@system/repository_gallery_done").first())

            db.add(Settings(project_id=project_id, key="@system/repository_global_cleanup", value="true"))
            db.commit()

        # Seed the provider's store once per provider. The marker records its
        # URL so changing providers replaces the old store, while deleting the
        # repository remains respected until the provider changes.
        from app.models.cloud import current_cloud_backend_link
        from app.utils.cloud_link import default_cloud_provider_url

        link = current_cloud_backend_link(db)
        if link is not None and link.status == "connected" and link.provider_url:
            provider_url: str | None = link.provider_url
        else:
            # Not linked: the default provider's public index needs no token,
            # and since the scene picker stopped listing the bundled samples
            # (2026-09-17) the store is the only catalog it has. None when
            # FRAMEOS_CLOUD_URL=disabled hides the cloud feature.
            try:
                provider_url = default_cloud_provider_url()
            except ValueError:
                provider_url = None
        if provider_url:
            store_url = cloud_store_repository_url(provider_url)
            marker = db.query(Settings).filter_by(
                project_id=project_id, key=CLOUD_STORE_REPOSITORY_MARKER
            ).first()
            marker_url = marker.value if marker is not None and isinstance(marker.value, str) else None
            # Upgrading FrameOS moves the version segment of the store URL
            # (.../api/store/2026.8.3/repository.json). We deliberately follow
            # it on every release — a stale versioned index advertises scenes
            # this backend can no longer run — but a version bump is not a
            # provider change: it migrates the row we seeded and nothing else.
            # It must never resurrect a store the user deleted, nor duplicate
            # or overwrite a URL the user typed in by hand.
            version_migration = (
                marker_url is not None
                and marker_url != store_url
                and _is_same_provider_store_url(marker_url, provider_url)
            )
            should_seed = marker is None or (
                marker_url is not None and marker_url != store_url and not version_migration
            )

            if marker is not None and marker_url in (None, "true"):
                # Migrate the old boolean marker. An absent repository is
                # ambiguous and may have been explicitly deleted, so preserve
                # that choice. An old provider repository makes a URL change
                # observable and safe to migrate. Such installs predate
                # versioned store URLs, so the row is always the unversioned one.
                legacy_repositories = db.query(Repository).filter(
                    Repository.project_id == project_id,
                    Repository.url.like("%/api/store/repository.json"),
                ).all()
                should_seed = bool(legacy_repositories) and all(repo.url != store_url for repo in legacy_repositories)
                for repository in legacy_repositories:
                    if repository.url != store_url:
                        db.delete(repository)
                marker.value = store_url
            elif version_migration:
                # Re-point the row we seeded instead of deleting and re-adding
                # it: installed scenes remember the repository id (frontend
                # sceneOrigin), so keeping the row keeps their "update
                # available" link alive across the upgrade.
                seeded_repository = db.query(Repository).filter_by(project_id=project_id, url=marker_url).first()
                if seeded_repository is not None:
                    if db.query(Repository).filter_by(project_id=project_id, url=store_url).first() is None:
                        seeded_repository.url = store_url
                        try:
                            await seeded_repository.update_templates()
                        except Exception:  # noqa: BLE001 — provider may be unreachable; the daily refresh retries
                            pass
                    else:
                        # The user already added this exact index by hand.
                        db.delete(seeded_repository)
                marker.value = store_url
            elif marker is not None and marker_url != store_url:
                old_repository = db.query(Repository).filter_by(project_id=project_id, url=marker_url).first()
                if old_repository is not None:
                    db.delete(old_repository)
                marker.value = store_url

            if marker is None:
                marker = Settings(project_id=project_id, key=CLOUD_STORE_REPOSITORY_MARKER, value=store_url)
                db.add(marker)

            if should_seed and not db.query(Repository).filter_by(project_id=project_id, url=store_url).first():
                store_repository = Repository(project_id=project_id, name="FrameOS Cloud store", url=store_url)
                try:
                    await store_repository.update_templates()
                except Exception:  # noqa: BLE001 — provider may be unreachable; seed anyway
                    pass
                db.add(store_repository)
            db.commit()

        repositories = project_query(db, Repository).all()

        refreshes: list[asyncio.Task] = []
        for r in repositories:
            # if haven't refreshed in a day
            if not r.last_updated_at or r.last_updated_at < datetime.utcnow() - timedelta(seconds=86400):
                # schedule updates in the background (in their own session, and
                # committed — see _refresh_repository)
                task = _schedule_repository_refresh(r)
                if task is not None:
                    refreshes.append(task)

        if refreshes:
            # Give the refresh a moment to land so THIS answer carries the new
            # catalog. Returning the stale copy and refreshing behind it meant
            # a picker that is opened once every few days (a Home Assistant
            # tab, say) always showed the catalog from the previous visit —
            # weeks-old scenes, long after several FrameOS upgrades. The wait
            # never cancels the task: a slow provider finishes in the
            # background and the next listing picks the result up.
            await asyncio.wait(refreshes, timeout=STALE_REFRESH_WAIT_SECONDS)
            db.expire_all()
            repositories = project_query(db, Repository).all()

        return [r.to_dict() for r in repositories]
    except SQLAlchemyError as e:
        logging.error(f'Database error: {e}')
        raise HTTPException(status_code=500, detail="Database error")

@api_project.get("/repositories/{repository_id}", response_model=RepositoryResponse)
async def get_repository(repository_id: str, db: Session = Depends(get_db)):
    try:
        repository = project_get_or_404(db, Repository, repository_id, detail="Repository not found")
        repo_dict = repository.to_dict()
        return repo_dict
    except SQLAlchemyError as e:
        logging.error(f'Database error: {e}')
        raise HTTPException(status_code=500, detail="Database error")

@api_project.patch("/repositories/{repository_id}", response_model=RepositoryResponse)
async def update_repository(repository_id: str, data: RepositoryUpdateRequest, db: Session = Depends(get_db)):
    try:
        repository = project_get_or_404(db, Repository, repository_id, detail="Repository not found")

        if data.name is not None:
            repository.name = data.name
        if data.url is not None:
            await assert_url_target_allowed(data.url, what="Repository URL")
            repository.url = data.url
        await repository.update_templates()
        db.commit()
        db.refresh(repository)
        return repository
    except SQLAlchemyError as e:
        logging.error(f'Database error: {e}')
        raise HTTPException(status_code=500, detail="Database error")

@api_project.delete("/repositories/{repository_id}")
async def delete_repository(repository_id: str, db: Session = Depends(get_db)):
    try:
        repository = project_get_or_404(db, Repository, repository_id, detail="Repository not found")
        db.delete(repository)
        db.commit()
        return {"message": "Repository deleted successfully"}
    except SQLAlchemyError as e:
        logging.error(f'Database error: {e}')
        raise HTTPException(status_code=500, detail="Database error")
