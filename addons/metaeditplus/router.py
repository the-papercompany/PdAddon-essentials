"""
서지정보 수정 플러스 (MetaEditPlus) — 서버 API (추가 기능 규격 v1: /api/x/metaeditplus/…).

0.1.0 — '규칙 엔진'이 중심이다.

- GET  /rules        : 켜진/꺼진 규칙 목록 (Level 2)
- POST /scan         : 서재 전체 배경 검사 시작 (Level 2)
- GET  /scan/status  : 진행률 · 마지막 검사 시각 · 서재 변경 여부 (Level 2)
- GET  /issues       : 검사 스냅샷에서 문제 목록 조회 (Level 2)
- POST /apply        : 필드 단위 변경 적용 + 이력 기록 (Level 3a)
- POST /undo         : 마지막 적용 묶음 되돌리기 (Level 3a)
- GET  /history      : 최근 적용 묶음 요약 (Level 2)
- GET  /report.csv   : 검사 결과 내보내기 (Level 2)

적용 전 값은 `<서재>/addons/metaeditplus/history/<시각>.jsonl` 에 한 줄씩 남긴다.
그 파일이 곧 되돌리기 스택이다 — 되돌린 묶음은 `.undone.jsonl` 로 바꿔 다음 번에 건너뛴다.
"""

import json
import logging
import time
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel

from backend.addons.sdk import Sdk

from .rules import ALL_RULES, rule_infos
from .rules.base import EDITABLE_FIELDS

sdk = Sdk("metaeditplus")
router = sdk.router()

HISTORY_KEEP = 50           # 보관할 적용 묶음 수
APPLY_CHUNK = 500           # 적용할 때 한 번에 반영하는 논문 수
_UNDONE_SUFFIX = ".undone.jsonl"


class FieldChange(BaseModel):
    """필드 단위 변경 하나."""

    paper_id: int
    field: str
    after: str


class ApplyRequest(BaseModel):
    changes: list[FieldChange]


# ── 이력(되돌리기 스택) ──────────────────────────────────────────────────────
def _history_dir() -> Path:
    d = sdk.library_dir(create=False) / "history"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _pending_batches() -> list[Path]:
    """아직 되돌리지 않은 적용 묶음. 되돌린 것은 이름이 `.undone.jsonl` 로 바뀌어 빠진다."""
    return sorted(
        p for p in _history_dir().glob("[0-9]*")
        if p.name.endswith(".jsonl") and not p.name.endswith(_UNDONE_SUFFIX)
    )


def _trim_history() -> None:
    """오래된 묶음부터 지운다 (되돌리지 않은 것만 센다)."""
    for old in _pending_batches()[:-HISTORY_KEEP]:
        try:
            old.unlink()
        except OSError as e:
            logging.debug(f"[MetaEditPlus] history unlink error: {e}")


def _latest_batch() -> Path | None:
    batches = _pending_batches()
    return batches[-1] if batches else None


def _new_batch_path() -> Path:
    """이번 적용 묶음이 쓸 파일 자리 (아직 만들지 않는다)."""
    return _history_dir() / f"{time.strftime('%Y%m%d-%H%M%S')}-{time.time_ns() % 1000000:06d}.jsonl"


def _append_batch(path: Path, records: list[dict[str, Any]]) -> None:
    """청크 단위로 이력에 덧붙인다 (도중에 멈춰도 여기까지는 남는다)."""
    if not records:
        return
    with path.open("a", encoding="utf-8") as f:
        for rec in records:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def _write_batch(records: list[dict[str, Any]]) -> None:
    """한 번에 다 쓰는 옛 방식 (undo 등 짧은 작업용)."""
    if not records:
        return
    path = _new_batch_path()
    _append_batch(path, records)
    _trim_history()


def _read_batch(path: Path) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    try:
        with path.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    except OSError:
        return []
    return out


def _current_values(paper_id: int, fields: tuple[str, ...]) -> dict[str, str]:
    from contextlib import closing

    from backend.db.connection import get_connection

    cols = ", ".join(fields)
    with closing(get_connection()) as conn:
        row = conn.execute(f"SELECT {cols} FROM papers WHERE id = ?", (paper_id,)).fetchone()
    if not row:
        return {}
    return {k: ("" if row[k] is None else str(row[k])) for k in fields}


# ── 라우트 ────────────────────────────────────────────────────────────────────
@router.post("/apply", level="3a")
def apply_clean(req: ApplyRequest) -> dict[str, Any]:
    """
    필드 단위 변경을 적용합니다.
    바뀐 값은 이력에 남겨 POST /undo 로 되돌릴 수 있습니다.
    """
    from backend.library_runtime import current_runtime, runtime_manager
    from backend.db.connection import is_library_read_only
    from backend.db.paper_repo import update_paper_metadata

    rt = current_runtime()
    if is_library_read_only():
        raise HTTPException(status_code=423, detail="읽기 전용 상태에서는 서지정보를 수정할 수 없습니다.")

    raw: list[tuple[int, str, str]] = [
        (c.paper_id, str(c.field), (c.after or "").strip())
        for c in (req.changes or [])
    ]

    if not raw:
        return {"updated_count": 0, "can_undo": False, "message": "적용할 항목이 없습니다."}

    # 논문별로 묶어 필드 중복은 마지막 값을 쓴다
    per_paper: dict[int, dict[str, str]] = {}
    for pid, field, after in raw:
        if field not in EDITABLE_FIELDS:
            continue
        per_paper.setdefault(pid, {})[field] = after

    records: list[dict[str, Any]] = []
    updated = 0
    failed: list[dict[str, Any]] = []
    batch_path = _new_batch_path()
    _written = 0

    # 500건 단위로 나눠 반영한다. 중간에 실패해도 이미 반영한 만큼은 이력에 남아
    # 되돌릴 수 있고, 어디까지 됐는지 응답으로 정확히 알린다.
    items = list(per_paper.items())
    aborted = False
    for start in range(0, len(items), APPLY_CHUNK):
        if is_library_read_only() or not runtime_manager.is_mounted(rt.root):
            aborted = True
            break
        chunk = items[start: start + APPLY_CHUNK]
        for pid, wanted in chunk:
            if is_library_read_only() or not runtime_manager.is_mounted(rt.root):
                aborted = True
                break
            try:
                before = _current_values(pid, tuple(wanted.keys()))
                if not before:
                    continue

                changed = {k: v for k, v in wanted.items() if before.get(k, "").strip() != v}
                if not changed:
                    continue      # 바뀌는 것이 없으면 건너뛴다 (이력도 남기지 않는다)

                for k, v in changed.items():
                    records.append({
                        "paper_id": pid,
                        "field": k,
                        "before": before.get(k, ""),
                        "after": v,
                    })

                update_paper_metadata(pid, changed)
                updated += 1
            except Exception as e:   # 한 편이 실패해도 나머지는 계속한다
                logging.debug(f"[MetaEditPlus] apply 실패 paper={pid}: {e}")
                failed.append({"paper_id": pid, "error": str(e)[:200]})

        # 청크마다 이력을 남긴다 — 도중에 앱이 멈춰도 여기까지는 되돌릴 수 있다.
        # (이미 쓴 것은 `_written` 으로 세어 두고 새 것만 덧붙인다)
        if len(records) > _written and not is_library_read_only() and runtime_manager.is_mounted(rt.root):
            _append_batch(batch_path, records[_written:])
            _written = len(records)
        if aborted:
            break

    # 이력 파일이 만들어졌으면 정리, 아무것도 안 썼으면 흔적을 남기지 않는다
    if _written:
        _trim_history()
    elif batch_path.exists():
        try:
            batch_path.unlink()
        except OSError as e:
            logging.debug(f"[MetaEditPlus] batch unlink error: {e}")

    if updated == 0:
        return {
            "updated_count": 0,
            "failed_count": len(failed),
            "failed": failed[:10],
            "can_undo": False,
            "message": "실제로 바뀐 서지정보가 없습니다.",
        }

    msg = f"{updated}편의 서지정보를 정돈했습니다."
    if failed:
        msg += f" ({len(failed)}편은 반영하지 못했습니다.)"

    return {
        "updated_count": updated,
        "failed_count": len(failed),
        "failed": failed[:10],
        "can_undo": bool(records),
        "message": msg,
    }


@router.post("/undo", level="3a")
def undo_last() -> dict[str, Any]:
    """
    마지막으로 적용한 묶음을 되돌립니다. 되돌린 묶음은 다시 되돌리지 않습니다.
    """
    from backend.library_runtime import current_runtime, runtime_manager
    from backend.db.connection import is_library_read_only
    from backend.db.paper_repo import update_paper_metadata

    rt = current_runtime()
    if is_library_read_only():
        raise HTTPException(status_code=423, detail="읽기 전용 상태에서는 서지정보를 되돌릴 수 없습니다.")

    path = _latest_batch()
    if path is None:
        return {"restored_count": 0, "message": "되돌릴 적용 기록이 없습니다."}

    records = _read_batch(path)
    if not records:
        try:
            path.unlink()
        except OSError as e:
            logging.debug(f"[MetaEditPlus] empty batch unlink: {e}")
        return {"restored_count": 0, "message": "되돌릴 적용 기록이 없습니다."}

    # 논문별로 모아 한 번에 되돌린다
    per_paper: dict[int, dict[str, str]] = {}
    for rec in reversed(records):
        try:
            pid = int(rec["paper_id"])
            field = str(rec["field"])
            before = "" if rec.get("before") is None else str(rec["before"])
        except (KeyError, TypeError, ValueError):
            continue
        if field not in EDITABLE_FIELDS:
            continue
        per_paper.setdefault(pid, {})[field] = before

    restored = 0
    failed: list[dict[str, Any]] = []
    for pid, updates in per_paper.items():
        if not updates:
            continue
        if is_library_read_only() or not runtime_manager.is_mounted(rt.root):
            failed.append({"paper_id": pid, "error": "서재 상태가 변경되어 중단되었습니다."})
            break
        try:
            update_paper_metadata(pid, updates)
            restored += 1
        except Exception as e:
            logging.debug(f"[MetaEditPlus] undo 실패 paper={pid}: {e}")
            failed.append({"paper_id": pid, "error": str(e)[:200]})

    # 같은 묶음을 두 번 되돌리지 않도록 표시 (모두 실패했으면 재시도할 수 있게 남긴다)
    if (restored > 0 or not failed) and not is_library_read_only() and runtime_manager.is_mounted(rt.root):
        try:
            path.rename(path.with_name(path.name[: -len(".jsonl")] + _UNDONE_SUFFIX))
        except OSError:
            try:
                path.unlink()
            except OSError as e:
                logging.debug(f"[MetaEditPlus] batch cleanup error: {e}")

    if restored == 0 and failed:
        msg = f"서지정보를 되돌리지 못했습니다 ({len(failed)}편 실패)."
    else:
        msg = f"{restored}편의 서지정보를 적용 전으로 되돌렸습니다."
        if failed:
            msg += f" ({len(failed)}편은 복원하지 못했습니다.)"

    return {
        "restored_count": restored,
        "failed_count": len(failed),
        "failed": failed[:10],
        "message": msg,
    }


# ── 규칙 · 검사 · 문제 목록 (0.0.3) ───────────────────────────────────────────
@router.get("/rules", level=2)
def get_rules() -> dict[str, Any]:
    """사용 가능한 규칙 목록과 켜짐 여부."""
    settings = _settings_map()
    return {
        "rules": [info.to_dict() for info in rule_infos(settings)],
        "count": len(rule_infos(settings)),
    }


def _settings_map() -> dict[str, str]:
    try:
        from backend.addons.registry import _all_settings

        return dict((_all_settings() or {}).get(sdk.id) or {})
    except Exception:
        return {}


def _library_id() -> str | None:
    from backend.config import get_or_create_library_id, is_library_setup_completed

    if not is_library_setup_completed():
        return None
    try:
        return get_or_create_library_id() or None
    except (OSError, ValueError, RuntimeError):
        return None


@router.post("/scan", level=2)
def start_scan(scope: str = "all", collection_id: int | None = None) -> dict[str, Any]:
    """서재 전체 배경 검사를 시작한다. 이미 도는 작업이 있으면 409."""
    from .scan import run_scan

    running = sdk.jobs.running()
    if running:
        from fastapi import HTTPException

        raise HTTPException(status_code=409, detail="이미 검사가 진행 중입니다. 끝난 뒤에 다시 시도해 주세요.")

    lib_id = _library_id()
    meta: dict[str, Any] = {"scope": scope}
    if lib_id:
        meta["library_id"] = lib_id
    job = sdk.jobs.start(run_scan, scope, collection_id, meta=meta)
    return {"job": job}


@router.get("/scan/status", level=2)
def scan_status() -> dict[str, Any]:
    """진행 중인 검사 · 마지막 스냅샷 요약 · 서재 변경 여부."""
    from .scan import is_stale, read_snapshot

    lib_id = _library_id()
    running = sdk.jobs.running(library_id=lib_id) if lib_id else sdk.jobs.running()
    job = running or (sdk.jobs.latest(library_id=lib_id) if lib_id else sdk.jobs.latest())
    snap = read_snapshot()

    if not snap:
        return {
            "job": job,
            "has_snapshot": False,
            "scanned_at": None,
            "stale": False,
            "summary": None,
        }

    return {
        "job": job,
        "has_snapshot": True,
        "scanned_at": snap.get("scanned_at"),
        "stale": is_stale(snap),
        "summary": {
            "total_papers": snap.get("total_papers", 0),
            "affected_papers": snap.get("affected_papers", 0),
            "issue_count": snap.get("issue_count", 0),
            "risk_totals": snap.get("risk_totals", {}),
            "truncated": bool(snap.get("truncated")),
            "scope": snap.get("scope", "all"),
        },
    }


@router.get("/issues", level=2)
def get_issues(
    rule: str | None = None,
    risk: str | None = None,
    paper_ids: str | None = None,
    offset: int = 0,
    limit: int = 100,
) -> dict[str, Any]:
    """
    마지막 검사 스냅샷에서 문제 목록을 조회한다.

    - rule: 규칙 id 로 거르기 (예: journal.embedded_issue)
    - risk: safe | check | risky 로 거르기
    - paper_ids: 쉼표로 구분한 논문 id 목록으로 거르기
    - offset/limit: 페이지네이션 (limit 최대 500)
    """
    from .scan import read_snapshot

    snap = read_snapshot()
    if not snap:
        return {
            "has_snapshot": False,
            "scanned_at": None,
            "total": 0,
            "offset": 0,
            "limit": limit,
            "papers": [],
        }

    offset = max(0, int(offset))
    limit = min(max(1, int(limit)), 500)

    wanted_rules = {r for r in (rule or "").split(",") if r}
    wanted_risks = {r for r in (risk or "").split(",") if r}
    wanted_ids: set[int] | None = None
    if paper_ids is not None and str(paper_ids).strip():
        wanted_ids = {
            int(tok.strip())
            for tok in str(paper_ids).split(",")
            if tok.strip().isdigit()
        }

    filtered: list[dict[str, Any]] = []
    for paper in snap.get("papers", []):
        if wanted_ids is not None and paper.get("id") not in wanted_ids:
            continue
        issues = paper.get("issues") or []
        if wanted_rules:
            issues = [i for i in issues if i.get("rule_id") in wanted_rules]
        if wanted_risks:
            issues = [i for i in issues if i.get("risk") in wanted_risks]
        if not issues:
            continue
        filtered.append({
            "id": paper.get("id"),
            "title": paper.get("title") or "제목 없음",
            "authors": paper.get("authors") or "",
            "year": paper.get("year") or "",
            "issues": issues,
        })

    total = len(filtered)
    page = filtered[offset: offset + limit]

    return {
        "has_snapshot": True,
        "scanned_at": snap.get("scanned_at"),
        "total": total,
        "offset": offset,
        "limit": limit,
        "papers": page,
    }


# ── 이력 조회 · 내보내기 (0.0.6) ─────────────────────────────────────────────
def _batch_summary(path: Path) -> dict[str, Any]:
    records = _read_batch(path)
    papers = {int(r["paper_id"]) for r in records if str(r.get("paper_id", "")).isdigit()}
    fields = {str(r.get("field")) for r in records if r.get("field")}
    return {
        "id": path.name[: -len(".jsonl")],
        "applied_at": _batch_time(path),
        "change_count": len(records),
        "paper_count": len(papers),
        "fields": sorted(fields),
        "can_undo": path == _latest_batch(),
    }


def _batch_time(path: Path) -> str:
    """파일 이름 `YYYYMMDD-HHMMSS-…` 을 사람이 읽는 시각으로."""
    stem = path.name.split("-")
    if len(stem) >= 2 and len(stem[0]) == 8 and len(stem[1]) == 6:
        d, t = stem[0], stem[1]
        return f"{d[:4]}-{d[4:6]}-{d[6:8]} {t[:2]}:{t[2:4]}:{t[4:6]}"
    return ""


@router.get("/history", level=2)
def get_history(limit: int = 20) -> dict[str, Any]:
    """최근 적용 묶음 요약. 가장 최근 것만 되돌릴 수 있다."""
    limit = min(max(1, int(limit)), HISTORY_KEEP)
    batches = _pending_batches()
    latest = batches[-1] if batches else None
    recent = list(reversed(batches))[:limit]

    items = []
    for path in recent:
        try:
            items.append(_batch_summary(path))
        except Exception:
            continue

    return {
        "count": len(batches),
        "latest_id": latest.name[: -len(".jsonl")] if latest else None,
        "items": items,
    }


@router.get("/report.csv", level=2)
def export_report() -> Any:
    """마지막 검사 결과를 CSV 로 내보낸다 (엑셀에서 바로 열리도록 BOM 포함)."""
    import csv
    import io

    from fastapi.responses import Response

    from .scan import read_snapshot

    snap = read_snapshot()
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "논문ID", "제목", "저자", "연도",
        "규칙", "규칙 이름", "필드", "변경 전", "변경 후", "위험도", "근거",
    ])

    # 규칙 id → 사람이 읽는 이름 (스냅샷에는 id 만 있으므로 지금 등록표에서 가져온다)
    labels = {r.id: r.label for r in ALL_RULES}

    from backend.addons.sdk import sanitize_csv_cell
    if snap:
        for paper in snap.get("papers", []):
            for issue in paper.get("issues", []):
                rule_id = issue.get("rule_id", "")
                writer.writerow([
                    sanitize_csv_cell(cell)
                    for cell in (
                        paper.get("id", ""),
                        paper.get("title", ""),
                        paper.get("authors", ""),
                        paper.get("year", ""),
                        rule_id,
                        labels.get(rule_id, ""),
                        issue.get("field", ""),
                        issue.get("before", ""),
                        issue.get("after", ""),
                        issue.get("risk", ""),
                        issue.get("reason", ""),
                    )
                ])

    data = "\ufeff" + buf.getvalue()   # BOM — 엑셀이 UTF-8 로 읽는다
    return Response(
        content=data.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="metaeditplus-report.csv"'},
    )
