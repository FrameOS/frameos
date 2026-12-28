from typing import Any, Dict, List, Optional

from pydantic import ConfigDict, RootModel, BaseModel, field_validator, model_validator

from app.utils.services import clean_own_service


class SettingsResponse(RootModel):
    pass


class SettingsUpdateRequest(BaseModel):
    """The groups `POST /api/settings` stores — exactly the ones the settings
    form and its helpers post (frontend/src/types.tsx `FrameOSSettings`), and
    a service of the owner's own, a group of its keys (app/utils/services.py;
    one with none left is removed). Anything else is a 422: the row store used
    to take any key, so a stray field became a permanent, unreadable,
    unremovable settings row."""

    model_config = ConfigDict(extra="allow")

    defaults: Optional[Dict[str, Any]] = None
    homeAssistant: Optional[Dict[str, Any]] = None
    frameOS: Optional[Dict[str, Any]] = None
    github: Optional[Dict[str, Any]] = None
    immich: Optional[Dict[str, Any]] = None
    openAI: Optional[Dict[str, Any]] = None
    posthog: Optional[Dict[str, Any]] = None
    repositories: Optional[List[Any]] = None
    personal: Optional[Dict[str, Any]] = None
    ssh_keys: Optional[Dict[str, Any]] = None
    unsplash: Optional[Dict[str, Any]] = None
    buildEnvironment: Optional[Dict[str, Any]] = None
    buildHost: Optional[Dict[str, Any]] = None
    modalSandbox: Optional[Dict[str, Any]] = None
    # The owner's own dithering presets (docs/dithering.md): {id, name, dither}.
    ditherPresets: Optional[List[Any]] = None

    @field_validator("ditherPresets")
    @classmethod
    def _dither_presets(cls, value):
        from app.utils.panel_dither import validate_dither_presets

        return validate_dither_presets(value)

    @model_validator(mode="after")
    def _own_services(self) -> "SettingsUpdateRequest":
        for service, fields in (self.model_extra or {}).items():
            clean_own_service(service, fields)
        return self

    def to_dict(self) -> Dict[str, Any]:
        return self.model_dump(exclude_unset=True)
