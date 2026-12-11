"""
OCR — 생명 주기·상태 (규격 v1 §5). 본체 등록부가 부른다. 가볍게 둔다(PyMuPDF 등을 불러오지 않는다).
"""

import importlib.util
from typing import Dict

KEY = "secret_api_key"   # secret_ 으로 시작 → 화면에 가린 값만 (규격 §9.2)
PROVIDER_KEY = "provider"
DEFAULT_PROVIDER = "google_vision"


def _migrate_key(sdk) -> None:
    """0.0.2(v0.10.33~34)는 키를 api_key 에 두었다 → secret_api_key 로 옮긴다."""
    old = sdk.settings.get("api_key")
    if old:
        if not sdk.settings.get(KEY):
            sdk.settings.set(KEY, old)
        sdk.settings.delete("api_key")


def api_key(sdk) -> str:
    return (sdk.settings.get(KEY) or sdk.settings.get("api_key")).strip()


def provider_name(sdk) -> str:
    raw = (sdk.settings.get(PROVIDER_KEY) or "").strip().lower()
    if raw in ("paddle_local", "paddle", "paddleocr", "local", "rapidocr"):
        return "paddle_local"
    return DEFAULT_PROVIDER


def is_local_engine_installed() -> bool:
    return (
        importlib.util.find_spec("rapidocr") is not None
        and importlib.util.find_spec("onnxruntime") is not None
    )


def on_install(sdk) -> None:
    _migrate_key(sdk)


def on_update(sdk, from_version: str) -> None:
    _migrate_key(sdk)


def status(sdk) -> Dict[str, str]:
    if provider_name(sdk) == "paddle_local":
        if not is_local_engine_installed():
            return {"state": "needs_setup", "message": "로컬 엔진 설치"}
        return {"state": "ready", "message": ""}
    key = api_key(sdk)
    if not key:
        return {"state": "needs_setup", "message": "API 키"}
    if not key.startswith("AIza"):
        return {"state": "needs_setup", "message": "API 키 형식"}
    return {"state": "ready", "message": ""}
