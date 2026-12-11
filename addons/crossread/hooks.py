"""
겹쳐 읽기 (CrossRead) — 생명 주기·상태 (추가 기능 규격 v1 §5·§6.2).

상태 칸: 본문 색인이 없으면 '설정 필요: 본문 색인', 분석 전이면 '분석 전', 분석했으면 '겹친 구절 N곳'.
"""

import sqlite3
from typing import Dict

DEFAULT_SETTINGS = {"sensitivity": "normal", "include_refs": "0", "auto_rescan": "1"}


def on_install(sdk) -> None:
    for key, value in DEFAULT_SETTINGS.items():
        if not sdk.settings.get(key):
            sdk.settings.set(key, value)


def on_uninstall(sdk, delete_library_data: bool) -> None:
    """이 PC 에 둔 분석 결과(다시 만들 수 있는 캐시)와 숨긴 구절 목록을 지운다. 서재에는 남긴 것이 없다."""
    try:
        d = sdk.pc_dir(create=False)
        for pattern in ("passages_*.json*", "hidden_*.json*"):
            for p in d.glob(pattern):
                p.unlink(missing_ok=True)
    except OSError as e:
        sdk.logger.debug("분석 결과 정리 건너뜀: %s", e)


def status(sdk) -> Dict[str, str]:
    try:
        from . import scan as S

        lib_id = S.library_id()
        if not lib_id:
            return {"state": "ready", "message": ""}
        saved = S.load_store(sdk, lib_id)
        if saved:
            return {"state": "ready", "message": f"겹친 구절 {int(saved.get('stats', {}).get('passages', 0))}곳"[:20]}
        if S.index_counts(lib_id) is None:
            return {"state": "needs_setup", "message": "본문 색인"}
        return {"state": "ready", "message": "분석 전"}
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as e:
        sdk.logger.debug("상태 읽기 건너뜀: %s", e)
        return {"state": "ready", "message": ""}
