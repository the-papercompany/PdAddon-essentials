"""
인용 지도 (CiteMap) — 생명 주기·상태 (추가 기능 규격 v1 §5·§6.2).

상태 칸: 본문 색인이 없으면 '설정 필요: 본문 색인', 분석 전이면 '분석 전', 분석했으면 '인용 관계 N건'.
"""

import sqlite3
from typing import Dict

DEFAULT_SETTINGS = {"strict": "0", "auto_rescan": "1", "reverse_arrow": "0", "size_by_cites": "0"}


def on_install(sdk) -> None:
    for key, value in DEFAULT_SETTINGS.items():
        if not sdk.settings.get(key):
            sdk.settings.set(key, value)


def on_uninstall(sdk, delete_library_data: bool) -> None:
    """이 PC 에 둔 분석 결과(다시 만들 수 있는 캐시)를 지운다. 서재에는 남긴 것이 없다."""
    try:
        for p in sdk.pc_dir(create=False).glob("graph_*.json*"):
            p.unlink(missing_ok=True)
    except OSError as e:
        sdk.logger.debug("분석 결과 정리 건너뜀: %s", e)


def status(sdk) -> Dict[str, str]:
    try:
        from . import graph as G

        lib_id = G.library_id()
        if not lib_id:
            return {"state": "ready", "message": ""}
        saved = G.load_graph(sdk, lib_id)
        if saved:
            return {"state": "ready", "message": f"인용 관계 {int(saved.get('stats', {}).get('edges', 0))}건"[:20]}
        if G.index_counts(lib_id) is None:
            return {"state": "needs_setup", "message": "본문 색인"}
        return {"state": "ready", "message": "분석 전"}
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as e:
        sdk.logger.debug("상태 읽기 건너뜀: %s", e)
        return {"state": "ready", "message": ""}
