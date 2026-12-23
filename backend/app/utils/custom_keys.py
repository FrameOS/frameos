"""Service keys of the owner's own (docs/service-keys.md): the one settings
group `custom`, ``{service: {field: value}}``, in the settings table, in
frame.json and on the wire. A scene names one `todoist.token`, declares
`todoist`, and is granted `todoist`. The names are pinned to the SPA's
(frontend/src/utils/settingsKey.ts) by docs/custom-key-fixtures.json."""
from __future__ import annotations

import re
from typing import Any, Optional

CUSTOM_KEYS_GROUP = "custom"
MAX_CUSTOM_KEYS = 32
# All of them together: a frame reads its service settings into a small bounded buffer.
MAX_CUSTOM_KEYS_BYTES = 8192

_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,40}")
# What names something else: the services every runtime knows, the other
# settings groups, and what a JavaScript object answers to by itself.
_RESERVED_SERVICES = frozenset(
    name.lower()
    for name in (
        "frameOS", "github", "homeAssistant", "immich", "openAI", "unsplash",
        "custom", "defaults", "posthog", "repositories", "personal", "ssh_keys",
        "buildEnvironment", "buildHost", "modalSandbox", "frame", "schedule",
    )
)
_OBJECT_NAMES = frozenset({
    "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
    "toLocaleString", "toString", "valueOf",
})


def _is_name(name: Any) -> bool:
    return isinstance(name, str) and _NAME.fullmatch(name) is not None and name not in _OBJECT_NAMES


def is_custom_key_service(name: Any) -> bool:
    return _is_name(name) and name.lower() not in _RESERVED_SERVICES


def custom_key_name(name: Any) -> Optional[tuple[str, str]]:
    """``"todoist.token"`` as its service and field, None for no such name."""
    service, _, field = name.partition(".") if isinstance(name, str) else ("", "", "")
    return (service, field) if is_custom_key_service(service) and _is_name(field) else None


def clean_custom_keys(value: Any) -> dict[str, dict[str, str]]:
    """The group as it is stored: no empty key, no service without one.
    ValueError for a name or a value that is none."""
    if not isinstance(value, dict):
        raise ValueError("custom must be an object of services")
    cleaned: dict[str, dict[str, str]] = {}
    for service, fields in value.items():
        if not is_custom_key_service(service) or not isinstance(fields, dict):
            raise ValueError(f"{service!r} cannot be the name of a service")
        for field, key in fields.items():
            if not _is_name(field) or not isinstance(key, str):
                raise ValueError(f"{service}.{field} cannot be a key")
            if key.strip():
                cleaned.setdefault(service, {})[field] = key.strip()
    if sum(len(fields) for fields in cleaned.values()) > MAX_CUSTOM_KEYS:
        raise ValueError(f"At most {MAX_CUSTOM_KEYS} keys of your own")
    if sum(len(key.encode()) for fields in cleaned.values() for key in fields.values()) > MAX_CUSTOM_KEYS_BYTES:
        raise ValueError(f"Your own keys are at most {MAX_CUSTOM_KEYS_BYTES} bytes together")
    return cleaned
