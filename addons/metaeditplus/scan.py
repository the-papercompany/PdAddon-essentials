"""
서지정보 수정 플러스 (MetaEditPlus) — 서재 전체 검사와 스냅샷.

검사는 배경 작업(`sdk.jobs`)으로 돌린다. 결과는
`<서재>/addons/metaeditplus/scan/latest.json` 에 남기고, 목록 조회(`/issues`)는
DB 를 다시 훑지 않고 이 파일을 읽는다. 서재가 바뀌면 지문이 달라져 "다시 검사" 안내가 뜬다.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from backend.addons.sdk import Sdk

from .rules import ShelfContext, inspect_paper

SCAN_VERSION = 1
_CHUNK = 500            # 이만큼 읽을 때마다 진행률을 알린다
_MAX_ISSUES = 50000     # 스냅샷 크기 상한 (0.0.6: 5,000 → 50,000)

# router.py 가 아니라 여기서 따로 만든다 — 순환 참조를 피한다 (같은 서재 폴더를 가리킨다)
_sdk = Sdk("metaeditplus")


def scan_dir() -> Path:
    d = _sdk.library_dir(create=False) / "scan"
    d.mkdir(parents=True, exist_ok=True)
    return d


def snapshot_path() -> Path:
    return scan_dir() / "latest.json"


def _settings() -> Dict[str, str]:
    try:
        from backend.addons.registry import _all_settings

        return dict((_all_settings() or {}).get(_sdk.id) or {})
    except Exception:
        return {}


def shelf_fingerprint() -> Dict[str, Any]:
    """서재가 바뀌었는지 가늠하는 지문. 논문 수 + 마지막 수정 시각."""
    from contextlib import closing

    from backend.db.connection import get_connection

    with closing(get_connection()) as conn:
        row = conn.execute(
            """
            SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), '') AS last
            FROM papers
            WHERE COALESCE(is_deleted, 0) = 0 AND COALESCE(is_hidden, 0) = 0
            """
        ).fetchone()
    return {"count": int(row["n"] or 0) if row else 0, "updated_at": (row["last"] or "") if row else ""}


def _paper_rows(scope: str, collection_id: Optional[int]) -> List[Dict[str, Any]]:
    from contextlib import closing

    from backend.db.connection import get_connection

    where = [
        "COALESCE(p.is_deleted, 0) = 0",
        "COALESCE(p.is_hidden, 0) = 0",
    ]
    params: List[Any] = []

    if scope == "uncategorized":
        where.append("NOT EXISTS (SELECT 1 FROM paper_collections pc WHERE pc.paper_id = p.id)")
    elif scope == "collection" and collection_id is not None:
        from backend.db.collection_repo import get_collection_with_descendants

        col_rows = get_collection_with_descendants(int(collection_id))
        if not col_rows:
            return []
        ids = [int(r["id"]) for r in col_rows]
        placeholders = ",".join("?" for _ in ids)
        where.append(
            f"EXISTS (SELECT 1 FROM paper_collections pc WHERE pc.paper_id = p.id AND pc.collection_id IN ({placeholders}))"
        )
        params.extend(ids)

    sql = f"""
        SELECT p.id, p.title, p.authors, p.year, p.journal, p.volume, p.issue,
               p.pages, p.month, p.doi, p.issn, p.doc_type, p.publisher
        FROM papers p
        WHERE {' AND '.join(where)}
        ORDER BY p.id DESC
    """
    with closing(get_connection()) as conn:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]


def run_scan(progress: Callable[..., None], scope: str = "all", collection_id: Optional[int] = None) -> Dict[str, Any]:
    """서재를 훑어 문제를 모으고 스냅샷을 쓴다. `sdk.jobs.start()` 가 부른다."""
    rows = _paper_rows(scope, collection_id)
    total = len(rows)
    settings = _settings()

    # 서재 단위 규칙(학술지명 표기 클러스터)이 쓸 문맥을 한 번만 계산한다
    ctx = ShelfContext.build(rows)

    papers: List[Dict[str, Any]] = []
    issue_count = 0
    risk_totals = {"safe": 0, "check": 0, "risky": 0}
    truncated = False

    for idx, row in enumerate(rows, start=1):
        if idx % _CHUNK == 0 or idx == total:
            progress(idx, total, f"{idx} / {total}편 검사 중")

        issues = inspect_paper(row, settings, ctx)
        if not issues:
            continue

        if issue_count + len(issues) > _MAX_ISSUES:
            truncated = True
            break

        issue_count += len(issues)
        for issue in issues:
            risk_totals[issue.risk] = risk_totals.get(issue.risk, 0) + 1

        papers.append({
            "id": row["id"],
            "title": row.get("title") or "제목 없음",
            "authors": row.get("authors") or "",
            "year": row.get("year") or "",
            "issues": [i.to_dict() for i in issues],
        })

    snapshot = {
        "version": SCAN_VERSION,
        "scanned_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "scope": scope,
        "collection_id": collection_id,
        "total_papers": total,
        "affected_papers": len(papers),
        "issue_count": issue_count,
        "risk_totals": risk_totals,
        "truncated": truncated,
        "fingerprint": shelf_fingerprint(),
        "papers": papers,
    }

    path = snapshot_path()
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(snapshot, f, ensure_ascii=False)
    tmp.replace(path)

    return {
        "total_papers": total,
        "affected_papers": len(papers),
        "issue_count": issue_count,
        "truncated": truncated,
    }


def read_snapshot() -> Optional[Dict[str, Any]]:
    path = snapshot_path()
    if not path.is_file():
        return None
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or data.get("version") != SCAN_VERSION:
        return None
    return data


def is_stale(snapshot: Dict[str, Any]) -> bool:
    """검사한 뒤 서재가 바뀌었는가."""
    old = snapshot.get("fingerprint") or {}
    try:
        now = shelf_fingerprint()
    except Exception:
        return False
    return old.get("count") != now.get("count") or old.get("updated_at") != now.get("updated_at")