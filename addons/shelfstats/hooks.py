"""
서재 통계 (ShelfStats) — 생명 주기·상태 (추가 기능 규격 v1).

외부 의존성·설정이 없는 읽기 전용 추가 기능이라 상태는 늘 ready 다.
status() 는 카드의 상태 칸(20자 이내)에만 쓰인다.
"""


import sqlite3

STATUS_DEFAULT = "서지 분포"


def _library_paper_count() -> int:
    """상태 칸에 쓸 현재 서재 논문 수(읽기 전용, 실패해도 조용히 0)."""
    try:
        from contextlib import closing

        from backend.config import is_library_setup_completed
        from backend.db.connection import get_connection

        if not is_library_setup_completed():
            return 0
        with closing(get_connection()) as conn:
            row = conn.execute(
                "SELECT COUNT(*) FROM papers WHERE COALESCE(is_deleted, 0) = 0 AND COALESCE(is_hidden, 0) = 0"
            ).fetchone()
        return int(row[0] or 0) if row else 0
    except (OSError, ValueError, RuntimeError, sqlite3.Error):
        return 0


def status(sdk) -> dict[str, str]:
    count = _library_paper_count()
    message = f"{count}편 집계" if count else STATUS_DEFAULT
    return {"state": "ready", "message": message[:20]}


DEFAULT_SETTINGS = {
    "top_journals": "25",
    "top_authors": "15",
    "include_hidden": "0",
    "publisher_fallback": "1",
    "year_min": "",
    "year_max": "",
}


def on_install(sdk) -> None:
    # 처음 설치할 때 기본값을 한 번 적어 둔다(화면에서 바꾼 값은 덮지 않는다).
    for key, value in DEFAULT_SETTINGS.items():
        if value and not sdk.settings.get(key):
            sdk.settings.set(key, value)
