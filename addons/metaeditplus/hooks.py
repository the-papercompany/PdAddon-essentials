"""
서지정보 수정 플러스 (MetaEditPlus) — 생명 주기 및 상태 (추가 기능 규격 v1).

상태 칸에 쓸 수 있는 글자는 한 줄(20자)뿐이다. 여기서는 '마지막 검사 결과'를
기준으로 말한다 — 검사한 적이 없으면 검사를 권하고, 문제가 있으면 편수를 알린다.
"""

from __future__ import annotations


def _scan_summary() -> dict | None:
    """마지막 검사 스냅샷 요약 (없으면 None)."""
    try:
        from .scan import read_snapshot

        snap = read_snapshot()
        if not snap:
            return None
        return {
            "affected_papers": int(snap.get("affected_papers", 0) or 0),
            "issue_count": int(snap.get("issue_count", 0) or 0),
        }
    except (OSError, ValueError, RuntimeError):
        return None


def status(sdk) -> dict[str, str]:
    summary = _scan_summary()

    if summary is None:
        return {"state": "ready", "message": "검사 전"}

    affected = summary["affected_papers"]
    if affected > 0:
        return {"state": "ready", "message": f"정돈 대상 {affected}편"}

    return {"state": "ready", "message": "서지 양호"}


def on_install(sdk) -> None:
    return None
