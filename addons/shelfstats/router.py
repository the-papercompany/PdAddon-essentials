"""
서재 통계 (ShelfStats) — 서버 API (규격 v1: 주소 /api/x/shelfstats/…, level 선언).

- GET /summary   지금 서재(또는 지정한 컬렉션)의 서지 분포 집계 (2 — 읽기 전용)

집계 항목: 전체 편수 · 연도 범위 · 연도별 분포 · 학술지별 분포 · 글쓴이별 분포 ·
서지 빈칸(연도·학술지·글쓴이·DOI 없음) 편수.
서재 DB 를 읽기만 하고 아무것도 바꾸지 않는다.
"""

import re
import sqlite3
from contextlib import closing
from datetime import datetime
from typing import Any

from backend.addons.sdk import Sdk

sdk = Sdk("shelfstats")
router = sdk.router()

TOP_JOURNALS = 25
TOP_AUTHORS = 15
_UNKNOWN_LABELS = {"unknown", "저자 미상", "미상", "제목 미상", "-", "none", "null"}
_AUTHOR_SPLIT = re.compile(r"[;；,，、]")

# 설정(이 PC, addon_settings) — 화면 [설정…] 에서 바꾼다. 값이 없으면 아래 기본값.
DEFAULTS = {
    "top_journals": "25",
    "top_authors": "15",
    "include_hidden": "0",      # 1 이면 숨긴 논문도 집계
    "publisher_fallback": "0",  # 1 이면 학술지가 비었을 때 발행처로 대체 (기본 꺼짐)
    "year_min": "",             # 비우면 제한 없음
    "year_max": "",
}
_LIMITS = {"top_journals": (5, 100), "top_authors": (5, 100)}
_MAX_EXPAND_LIMIT = 2000


def _int_setting(sdk, key: str) -> int:
    raw = sdk.settings.get(key, DEFAULTS[key])
    try:
        n = int(str(raw).strip())
    except (TypeError, ValueError):
        n = int(DEFAULTS[key])
    lo, hi = _LIMITS[key]
    return max(lo, min(hi, n))


def _bool_setting(sdk, key: str) -> bool:
    return str(sdk.settings.get(key, DEFAULTS[key]) or "").strip() in ("1", "true", "on", "yes")


def _year_bound(sdk, key: str) -> int | None:
    raw = str(sdk.settings.get(key, DEFAULTS[key]) or "").strip()
    if not raw:
        return None
    m = re.search(r"(1[5-9]\d{2}|20\d{2}|21\d{2})", raw)
    return int(m.group(1)) if m else None


def _split_authors(raw: Any) -> list[str]:
    """저자 문자열을 저자 단위로 나눈다 (';' 가 있으면 ';' 기준, 없으면 쉼표)."""
    text = str(raw or "").strip()
    if not text:
        return []
    sep = ";" if (";" in text or "；" in text) else ","
    parts = text.split(sep) if sep == ";" else _AUTHOR_SPLIT.split(text)
    out: list[str] = []
    seen = set()
    for part in parts:
        name = part.strip()
        if not name or name.lower() in _UNKNOWN_LABELS:
            continue
        key = name.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append(name)
    return out


def _clean_year(raw: Any) -> str | None:
    text = str(raw if raw is not None else "").strip()
    if not text or text.lower() in _UNKNOWN_LABELS:
        return None
    m = re.search(r"(1[5-9]\d{2}|20\d{2}|21\d{2})", text)
    return m.group(1) if m else None


def _clean_journal(raw: Any) -> str | None:
    text = str(raw or "").strip()
    if not text or text.lower() in _UNKNOWN_LABELS:
        return None
    return text


def _scope_where(
    collection_id: int | None,
    uncategorized: bool,
    include_subcollections: bool,
    include_hidden: bool = False,
):
    """조회 범위의 WHERE 절과 파라미터를 만든다. 컬렉션이 없으면 None(읽을 수 없음)."""
    clauses = ["COALESCE(p.is_deleted, 0) = 0"]
    if not include_hidden:
        clauses.append("COALESCE(p.is_hidden, 0) = 0")
    params: list[Any] = []
    if uncategorized:
        clauses.append("p.id NOT IN (SELECT DISTINCT paper_id FROM paper_collections)")
        return " AND ".join(clauses), params
    if collection_id and collection_id > 0:
        from backend.db.collection_repo import get_collection_with_descendants

        rows = get_collection_with_descendants(int(collection_id))
        if not rows:
            return None, None
        ids = [int(r["id"]) for r in rows]
        if not include_subcollections:
            ids = [int(collection_id)]
        placeholders = ",".join("?" for _ in ids)
        clauses.append(
            f"p.id IN (SELECT paper_id FROM paper_collections WHERE collection_id IN ({placeholders}))"
        )
        params.extend(ids)
    return " AND ".join(clauses), params


@router.get("/summary", level=2)
def get_summary(
    collection_id: int | None = None,
    uncategorized: bool = False,
    include_subcollections: bool = True,
    journals_limit: int | None = None,
    authors_limit: int | None = None,
):
    from backend.config import get_active_library_name, is_library_setup_completed
    from backend.db.connection import get_connection

    empty: dict[str, Any] = {
        "scope": {"label": "", "paper_count": 0},
        "totals": {
            "papers": 0, "year_min": None, "year_max": None,
            "missing_year": 0, "missing_journal": 0, "missing_authors": 0, "missing_doi": 0,
        },
        "years": [], "journals": [], "authors": [],
        "truncated": {"journals": 0, "authors": 0},
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
    }
    if not is_library_setup_completed():
        return empty

    top_journals = _int_setting(sdk, "top_journals")
    if journals_limit is not None:
        top_journals = max(1, min(_MAX_EXPAND_LIMIT, int(journals_limit)))
    top_authors = _int_setting(sdk, "top_authors")
    if authors_limit is not None:
        top_authors = max(1, min(_MAX_EXPAND_LIMIT, int(authors_limit)))
    include_hidden = _bool_setting(sdk, "include_hidden")
    publisher_fallback = _bool_setting(sdk, "publisher_fallback")
    year_min_setting = _year_bound(sdk, "year_min")
    year_max_setting = _year_bound(sdk, "year_max")

    where, params = _scope_where(collection_id, uncategorized, include_subcollections, include_hidden)
    if where is None:
        return empty

    try:
        with closing(get_connection()) as conn:
            rows = conn.execute(
                f"""
                SELECT p.authors, p.year, p.journal, p.doi, p.publisher
                FROM papers p
                WHERE {where}
                """,
                tuple(params),
            ).fetchall()
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as e:
        sdk.logger.debug("서재 통계 집계 건너뜀: %s", e)
        return empty

    year_counts: dict[str, int] = {}
    journal_counts: dict[str, int] = {}
    journal_sources: dict[str, set[str]] = {}
    author_counts: dict[str, int] = {}
    missing_year = missing_journal = missing_authors = missing_doi = 0
    min_year: int | None = None
    max_year: int | None = None

    for row in rows:
        authors = _split_authors(row["authors"])
        year = _clean_year(row["year"])
        raw_journal = _clean_journal(row["journal"])
        journal = raw_journal
        journal_src = "journal" if raw_journal else ""
        if not journal and publisher_fallback:
            journal = _clean_journal(row["publisher"])
            if journal:
                journal_src = "publisher"
        doi = str(row["doi"] or "").strip()

        # 연도 범위 설정: 벗어난 논문은 집계에서 뺀다(연도 없는 논문은 '연도 없음'으로 센다).
        if year and (year_min_setting is not None or year_max_setting is not None):
            yv = int(year)
            if ((year_min_setting is not None and yv < year_min_setting) or
                    (year_max_setting is not None and yv > year_max_setting)):
                continue

        if year:
            year_counts[year] = year_counts.get(year, 0) + 1
            y = int(year)
            min_year = y if min_year is None else min(min_year, y)
            max_year = y if max_year is None else max(max_year, y)
        else:
            missing_year += 1

        if journal:
            journal_counts[journal] = journal_counts.get(journal, 0) + 1
            if journal_src:
                journal_sources.setdefault(journal, set()).add(journal_src)
        else:
            missing_journal += 1

        if authors:
            for name in authors:
                author_counts[name] = author_counts.get(name, 0) + 1
        else:
            missing_authors += 1

        if not doi or doi.lower() in _UNKNOWN_LABELS:
            missing_doi += 1

    def _top(counts: dict[str, int], limit: int) -> tuple:
        ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0].casefold()))
        shown = [{"label": k, "count": v} for k, v in ordered[:limit]]
        return shown, max(0, len(ordered) - limit)

    journals_top, journals_rest = _top(journal_counts, top_journals)
    for item in journals_top:
        srcs = journal_sources.get(item["label"], {"journal"})
        item["source"] = "both" if len(srcs) > 1 else next(iter(srcs), "journal")
    authors_top, authors_rest = _top(author_counts, top_authors)
    years_sorted = [{"label": y, "count": year_counts[y]} for y in sorted(year_counts, reverse=True)]

    label = get_active_library_name() or "지금 서재"
    if uncategorized:
        label = "미분류"
    elif collection_id and collection_id > 0:
        try:
            from backend.db.collection_repo import get_collection_by_id

            col = get_collection_by_id(int(collection_id))
            if col and col.get("name"):
                label = str(col["name"])
        except (OSError, ValueError, RuntimeError, sqlite3.Error) as e:
            sdk.logger.debug("컬렉션 이름 읽기 건너뜀: %s", e)

    counted = (sum(year_counts.values()) + missing_year)
    return {
        "scope": {"label": label, "paper_count": counted},
        "totals": {
            "papers": counted,
            "year_min": min_year,
            "year_max": max_year,
            "missing_year": missing_year,
            "missing_journal": missing_journal,
            "missing_authors": missing_authors,
            "missing_doi": missing_doi,
        },
        "years": years_sorted,
        "journals": journals_top,
        "authors": authors_top,
        "truncated": {"journals": journals_rest, "authors": authors_rest},
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
    }
