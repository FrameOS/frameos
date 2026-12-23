"""The services whose keys scenes read (docs/service-keys.md): those FrameOS
knows (docs/services.json) and any other, which is a name with keys of the
owner's own. Each is a settings group of its own, ``{"todoist": {"token": …}}``.
The rule for a name is the SPA's too (frontend/src/utils/services.ts), pinned
by docs/service-key-fixtures.json."""
from __future__ import annotations

import re
from typing import Any, Optional

from app.utils.services_gen import KNOWN_SERVICES, OTHER_SETTINGS_GROUPS

MAX_OWN_KEYS = 32
# All of them together: a frame reads its service settings into a small bounded buffer.
MAX_OWN_KEYS_BYTES = 8192

_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,40}")
_TAKEN = frozenset(name.lower() for name in (*KNOWN_SERVICES, *OTHER_SETTINGS_GROUPS))
# What a JavaScript object answers to by itself.
_OBJECT_NAMES = frozenset({
    "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
    "toLocaleString", "toString", "valueOf",
})


def _is_name(name: Any) -> bool:
    return isinstance(name, str) and _NAME.fullmatch(name) is not None and name not in _OBJECT_NAMES


def is_own_service(name: Any) -> bool:
    """A service FrameOS does not know: every field of it is a key of the owner's."""
    return _is_name(name) and name.lower() not in _TAKEN


def is_service(name: Any) -> bool:
    """Whether a scene may be granted a settings group at all."""
    return name in KNOWN_SERVICES or is_own_service(name)


def own_key_name(name: Any) -> Optional[tuple[str, str]]:
    """``"todoist.token"`` as its service and field, None for no such name."""
    service, _, field = name.partition(".") if isinstance(name, str) else ("", "", "")
    return (service, field) if is_own_service(service) and _is_name(field) else None


def clean_own_service(service: Any, fields: Any) -> dict[str, str]:
    """A service of the owner's own as it is stored, empty for none left.
    ValueError for a name or a value that is none."""
    if not is_own_service(service) or not isinstance(fields, dict):
        raise ValueError(f"{service!r} cannot be the name of a service")
    cleaned = {}
    for field, key in fields.items():
        if not _is_name(field) or not isinstance(key, str):
            raise ValueError(f"{service}.{field} cannot be a key")
        if key.strip():
            cleaned[field] = key.strip()
    return cleaned


def own_services(settings: dict[str, Any]) -> dict[str, dict[str, str]]:
    """Those of the owner's own among the settings."""
    own = {}
    for service, fields in settings.items():
        if is_own_service(service):
            try:
                own[service] = clean_own_service(service, fields)
            except ValueError:
                continue
    return {service: fields for service, fields in own.items() if fields}


def check_own_keys_fit(settings: dict[str, Any]) -> None:
    """ValueError when the owner's own keys are more, together, than a frame takes."""
    keys = [key for fields in own_services(settings).values() for key in fields.values()]
    if len(keys) > MAX_OWN_KEYS:
        raise ValueError(f"At most {MAX_OWN_KEYS} keys of your own")
    if sum(len(key.encode()) for key in keys) > MAX_OWN_KEYS_BYTES:
        raise ValueError(f"Your own keys are at most {MAX_OWN_KEYS_BYTES} bytes together")


def frame_fields(service: str, group: Any) -> Any:
    """What a frame gets of a service's settings group: never the backend's own
    fields (its OpenAI key, the MQTT login)."""
    if not isinstance(group, dict) or service not in KNOWN_SERVICES:
        return group
    return {field: value for field, value in group.items() if field in KNOWN_SERVICES[service]["fields"]}
