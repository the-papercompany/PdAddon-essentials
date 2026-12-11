"""
겹쳐 읽기 (CrossRead) — 서버 API (규격 v1: 주소 /api/x/crossread/…, 라우트마다 level 선언).

- GET  /status                  본문 색인·분석 결과·도는 작업의 상태 (2)
- POST /scan                    서재 전체 분석 시작 — 배경 작업 (2: 서재는 읽기만 하고 결과는 이 PC 에만 둔다)
- GET  /papers/{id}             한 논문에 실린 겹친 구절과, 구절을 함께 실은 글 (2)
- GET  /pairs/{a}/{b}           두 논문이 함께 실은 구절 (2)
- GET  /passages/{cid}          구절 하나가 실린 모든 자리 (2)
- POST /passages/{cid}/hide     구절 숨기기 — 이 PC 의 숨김 목록에 더한다 (2)
- GET  /hidden                  숨긴 구절 목록 (2)
- POST /hidden/restore          숨긴 구절 되살리기 {key} 또는 {all: true} (2)
- GET  /overview                서재 전체 요약: 여러 글에 실린 구절 · 많이 겹치는 글 짝 · 거의 같은 글 (2)
- GET  /export                  겹친 구절 내보내기 csv (2)

서재 DB·PDF 는 읽기만 한다.
"""

import csv
import io
import sqlite3
import threading
from datetime import datetime
from typing import Any, Dict

from fastapi import Body, HTTPException
from fastapi.responses import Response

from backend.addons.sdk import Sdk, sanitize_csv_cell

from . import scan as S

sdk = Sdk("crossread")
router = sdk.router()

DEFAULTS = {"sensitivity": "normal", "include_refs": "0", "auto_rescan": "1"}
_hidden_lock = threading.Lock()


def _flag(key: str) -> bool:
    return str(sdk.settings.get(key, DEFAULTS[key]) or DEFAULTS[key]).strip().lower() in ("1", "true", "on", "yes")


def _sensitivity() -> str:
    v = str(sdk.settings.get("sensitivity", DEFAULTS["sensitivity"]) or "").strip().lower()
    return v if v in S.SENSITIVITY else DEFAULTS["sensitivity"]


def _view() -> S.View:
    lib_id = S.library_id()
    store = S.load_store(sdk, lib_id)
    if not store:
        raise HTTPException(status_code=409, detail="아직 분석한 적이 없습니다. 먼저 분석을 시작해 주세요.")
    try:
        papers = S.load_papers()
    except (sqlite3.Error, OSError) as e:
        sdk.logger.debug("서재 DB 읽기 실패: %s", e)
        raise HTTPException(status_code=503, detail="서재 DB를 읽지 못했습니다. 잠시 뒤 다시 시도해 주세요.")
    return S.View(store, papers, sensitivity=_sensitivity(), include_refs=_flag("include_refs"),
                  hidden=S.load_hidden(sdk, lib_id))


@router.get("/status", level=2)
def status():
    lib_id = S.library_id()
    counts = S.index_counts(lib_id) if lib_id else None
    store = S.load_store(sdk, lib_id)
    scan: Dict[str, Any] | None = None
    if store:
        sig = S.current_signature(lib_id) if lib_id else None
        scan = {
            "scanned_at": store.get("scanned_at", ""),
            "stats": store.get("stats", {}),
            "stale": bool(sig) and sig != store.get("signature"),
        }
    job = (sdk.jobs.running(library_id=lib_id) or sdk.jobs.latest(library_id=lib_id)) if lib_id else None
    return {
        "library_ready": bool(lib_id),
        "index": {"available": counts is not None, "enabled": S.index_enabled(), "counts": counts or {}},
        "scan": scan,
        "job": job,
        "settings": {"sensitivity": _sensitivity(), "include_refs": _flag("include_refs"),
                     "auto_rescan": _flag("auto_rescan")},
        "hidden": len(S.load_hidden(sdk, lib_id)),
    }


@router.post("/scan", level=2)
def start_scan():
    lib_id = S.library_id()
    if not lib_id:
        raise HTTPException(status_code=409, detail="서재가 아직 준비되지 않았습니다.")
    if S.index_counts(lib_id) is None:
        raise HTTPException(status_code=409, detail="본문 색인이 없습니다. 설정에서 본문 색인을 켜고 색인이 끝난 뒤에 분석해 주세요.")
    running = sdk.jobs.running()
    if running:
        if running.get("meta", {}).get("library_id") == lib_id:
            return {"job": running}
        raise HTTPException(
            status_code=409,
            detail="다른 서재의 분석이 진행 중입니다. 끝난 뒤에 다시 시도해 주세요.",
        )

    def work(progress):
        return S.scan(sdk, progress)

    try:
        return {"job": sdk.jobs.start(work, meta={"library_id": lib_id})}
    except ValueError:
        return {"job": sdk.jobs.running()}


@router.get("/papers/{paper_id}", level=2)
def paper_passages(paper_id: int):
    view = _view()
    if paper_id not in view.papers:
        raise HTTPException(status_code=404, detail="논문을 찾을 수 없습니다(지웠거나 숨긴 글일 수 있습니다).")
    return view.paper(paper_id)


@router.get("/pairs/{a}/{b}", level=2)
def pair_passages(a: int, b: int):
    view = _view()
    if a not in view.papers or b not in view.papers or a == b:
        raise HTTPException(status_code=404, detail="논문을 찾을 수 없습니다(지웠거나 숨긴 글일 수 있습니다).")
    return view.pair(a, b)


@router.get("/passages/{cid}", level=2)
def passage(cid: str):
    found = _view().cluster(cid)
    if not found:
        raise HTTPException(status_code=404, detail="구절을 찾을 수 없습니다(다시 분석했거나 숨긴 구절일 수 있습니다).")
    return found


@router.post("/passages/{cid}/hide", level=2)
def hide_passage(cid: str):
    lib_id = S.library_id()
    view = _view()
    c = next((c for c in view.clusters if c["id"] == cid), None)
    if not c or not lib_id:
        raise HTTPException(status_code=404, detail="구절을 찾을 수 없습니다.")
    with _hidden_lock:
        hidden = S.load_hidden(sdk, lib_id)
        if not any(h["key"] == c["key"] for h in hidden):
            hidden.append({"key": c["key"], "text": c["text"][:120],
                           "at": datetime.now().astimezone().isoformat(timespec="seconds")})
            S.save_hidden(sdk, lib_id, hidden)
        count = len(hidden)
    return {"hidden": count}


@router.get("/hidden", level=2)
def hidden_list():
    return {"hidden": S.load_hidden(sdk, S.library_id())}


@router.post("/hidden/restore", level=2)
def hidden_restore(body: Dict[str, Any] = Body(default={})):
    lib_id = S.library_id()
    if not lib_id:
        raise HTTPException(status_code=409, detail="서재가 아직 준비되지 않았습니다.")
    with _hidden_lock:
        hidden = S.load_hidden(sdk, lib_id)
        if body.get("all"):
            left = []
        else:
            key = str(body.get("key") or "")
            left = [h for h in hidden if h["key"] != key]
        if len(left) != len(hidden):
            S.save_hidden(sdk, lib_id, left)
        count = len(left)
    return {"hidden": count}


@router.get("/overview", level=2)
def overview(top: int = 20):
    return _view().overview(top=max(5, min(200, int(top))))


@router.get("/export", level=2, capability="export_library")
def export():
    rows = _view().export_rows()
    buf = io.StringIO()
    fields = ["passage_no", "passage_id", "kind", "papers", "paper_id", "title", "authors", "year", "page", "text"]
    safe_rows = [{k: sanitize_csv_cell(v) for k, v in row.items()} for row in rows]
    w = csv.DictWriter(buf, fieldnames=fields, lineterminator="\r\n")
    w.writeheader()
    w.writerows(safe_rows)
    body = ("﻿" + buf.getvalue()).encode("utf-8")
    return Response(content=body, media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="crossread.csv"', "Cache-Control": "no-store"})
