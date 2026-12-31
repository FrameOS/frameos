from fastapi import APIRouter

# When not using HASSIO_RUN_MODE (running directly from Docker):
# - api_public: routes intentionally exposed without authentication
# - api_open: routes without router-level authentication, such as login and token-protected media
# - api_user: routes that require an authenticated user
# - api_project: routes that require an authenticated project context

# When using HASSIO_RUN_MODE (Home Assistant ingress with automatic login):
# - api_public: exported to the local network via port 8989, no authentication required
# - api_open: accessible via Home Assistant ingress without router-level authentication
# - api_user: accessible via Home Assistant ingress after Home Assistant authenticates the user
# - api_project: accessible via Home Assistant ingress with project context

# Annotated so mypy knows their type while it works through the import cycle
# below (every module imports its router back from this package).
api_public: APIRouter = APIRouter()
api_open: APIRouter = APIRouter()
api_user: APIRouter = APIRouter()
api_project: APIRouter = APIRouter()

from .auth import *  # noqa: E402, F403
from .ai_apps import *  # noqa: E402, F403
from .ai_chat import *  # noqa: E402, F403
from .ai_scenes import *  # noqa: E402, F403
from .api_tokens import *  # noqa: E402, F403
from .mcp import *  # noqa: E402, F403
from .apps import *  # noqa: E402, F403
from .assets import *  # noqa: E402, F403
from .chats import *  # noqa: E402, F403
from .cloud import *  # noqa: E402, F403
from .cloud_backups import *  # noqa: E402, F403
from .cloud_store import *  # noqa: E402, F403
from .embedded_device import *  # noqa: E402, F403
from .embedded_commands import *  # noqa: E402, F403
from .embedded_voice import *  # noqa: E402, F403
from .panel_scenes import *  # noqa: E402, F403
from .panel_code import *  # noqa: E402, F403
from .virtual_frame import *  # noqa: E402, F403
from . import virtual_display  # noqa: E402, F401  (its routes: a frame on a Samsung EMDX)
from .firmware_release import *  # noqa: E402, F403
from .frame_bootstrap import *  # noqa: E402, F403
from .frames import *  # noqa: E402, F403
from . import frame_links  # noqa: E402, F401  (its routes: frames on the cloud's protocol)
from .fonts import *  # noqa: E402, F403
from .log import *  # noqa: E402, F403
from .photos import *  # noqa: E402, F403
from .projects import *  # noqa: E402, F403
from .repositories import *  # noqa: E402, F403
from .scene_images import *  # noqa: E402, F403
from .settings import *  # noqa: E402, F403
from .system import *  # noqa: E402, F403
from .ssh import *  # noqa: E402, F403
from .templates import *  # noqa: E402, F403
from .users import *  # noqa: E402, F403
