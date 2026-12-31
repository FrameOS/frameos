"""Tokens of the linked frames: minting, hashing, and who a bearer is."""
from __future__ import annotations

import hashlib
import secrets

from sqlalchemy.orm import Session

from app.models.frame_link import FrameLink

# The cloud's prefix (cloud/apps/auth-web/src/lib/frames.ts claimTokenPrefix).
CLAIM_TOKEN_PREFIX = "FRCT_"
LINK_TOKEN_PREFIX = "fl_"


def mint_token(prefix: str) -> str:
    return prefix + secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    """The tokens are 256 random bits, so a plain sha256 is what is stored."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def find_link_by_bearer(db: Session, authorization: str | None) -> FrameLink | None:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return db.query(FrameLink).filter_by(token_hash=hash_token(token.strip())).first()
