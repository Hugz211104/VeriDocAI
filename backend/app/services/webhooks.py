from __future__ import annotations

import hashlib
import hmac
import json

from app.config import settings


def sign_webhook_payload(payload: dict, secret: str | None = None) -> str:
    signing_key = (secret or settings.webhook_signing_secret).encode("utf-8")
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode(
        "utf-8"
    )
    digest = hmac.new(signing_key, canonical, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def verify_webhook_signature(payload: dict, signature: str, secret: str | None = None) -> bool:
    expected = sign_webhook_payload(payload, secret=secret)
    return hmac.compare_digest(expected, signature)
