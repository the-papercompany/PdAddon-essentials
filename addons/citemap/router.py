"""
인용 지도 (CiteMap) — 서버 API (규격 v1: 주소 /api/x/citemap/…, 라우트마다 level 선언).

- GET  /status              본문 색인·분석 결과·도는 작업의 상태 (2)
- POST /scan                서재 전체 분석 시작 — 배경 작업 (2: 서재는 읽기만 하고 결과는 이 PC 에만 둔다)
- GET  /papers/{id}         한 논문의 선행 연구(인용한 글) · 후속 연구(인용된 곳) · 함께 볼 글 (2)
- GET  /overview            서재 전체 요약: 많이 인용된 글 · 많이 인용한 글 (2)
- GET  /export?format=      인용 관계 내보내기 csv | graphml (2)

서재 DB·PDF 는 읽기만 한다.
"""

import csv
import io
import re
import sqlite3
from typing import Any, Dict, Optional
from xml.sax.saxutils import escape as xml_escape
from xml.sax.saxutils import quoteattr

from fastapi import HTTPException
from fastapi.responses import Response

from backend.addons.sdk import Sdk, sanitize_csv_cell

from . import graph as G

sdk = Sdk("citemap")
router = sdk.router()

DEFAULTS = {"strict": "0", "auto_rescan": "1", "reverse_arrow": "0", "size_by_cites": "0"}


def _flag(key: str) -> bool:
    return str(sdk.settings.get(key, DEFAULTS[key]) or DEFAULTS[key]).strip().lower() in ("1", "true", "on", "yes")


def _view(strict_override: Optional[bool] = None) -> G.View:
    lib_id = G.library_id()
    graph = G.load_graph(sdk, lib_id)
    if not graph:
        raise HTTPException(status_code=409, detail="아직 분석한 적이 없습니다. 먼저 분석을 시작해 주세요.")
    try:
        papers = G.load_papers()
    except (sqlite3.Error, OSError) as e:
        sdk.logger.debug("서재 DB 읽기 실패: %s", e)
        raise HTTPException(status_code=503, detail="서재 DB를 읽지 못했습니다. 잠시 뒤 다시 시도해 주세요.")
    strict_val = _flag("strict") if strict_override is None else bool(strict_override)
    return G.View(graph, papers, strict=strict_val)


@router.get("/status", level=2)
def status():
    lib_id = G.library_id()
    counts = G.index_counts(lib_id) if lib_id else None
    graph = G.load_graph(sdk, lib_id)
    scan: Dict[str, Any] | None = None
    if graph:
        sig = G.current_signature(lib_id) if lib_id else None
        scan = {
            "scanned_at": graph.get("scanned_at", ""),
            "stats": graph.get("stats", {}),
            "stale": bool(sig) and sig != graph.get("signature"),
        }
    job = (sdk.jobs.running(library_id=lib_id) or sdk.jobs.latest(library_id=lib_id)) if lib_id else None
    return {
        "library_ready": bool(lib_id),
        "index": {"available": counts is not None, "enabled": G.index_enabled(), "counts": counts or {}},
        "scan": scan,
        "job": job,
        "settings": {
            "strict": _flag("strict"),
            "auto_rescan": _flag("auto_rescan"),
            "reverse_arrow": _flag("reverse_arrow"),
            "size_by_cites": _flag("size_by_cites"),
        },
    }


@router.post("/scan", level=2)
def start_scan():
    lib_id = G.library_id()
    if not lib_id:
        raise HTTPException(status_code=409, detail="서재가 아직 준비되지 않았습니다.")
    if G.index_counts(lib_id) is None:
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
        return G.scan(sdk, progress)

    try:
        return {"job": sdk.jobs.start(work, meta={"library_id": lib_id})}
    except ValueError:
        return {"job": sdk.jobs.running()}


@router.get("/papers/{paper_id}", level=2)
def paper_links(paper_id: int):
    view = _view()
    if paper_id not in view.papers:
        raise HTTPException(status_code=404, detail="논문을 찾을 수 없습니다(지웠거나 숨긴 글일 수 있습니다).")
    return view.paper(paper_id)


@router.get("/overview", level=2)
def overview(top: int = 10):
    return _view().overview(top=max(3, min(50, int(top))))


@router.get("/graph", level=2)
def graph_view(
    collection_id: Optional[int] = None,
    uncategorized: bool = False,
    include_subcollections: bool = True,
    only_strong: Optional[bool] = None,
):
    view = _view(strict_override=only_strong)
    try:
        allowed_ids = G.load_scope_paper_ids(
            collection_id=collection_id,
            uncategorized=uncategorized,
            include_subcollections=include_subcollections,
        )
    except (sqlite3.Error, OSError) as e:
        sdk.logger.debug("컬렉션 범위 읽기 실패: %s", e)
        raise HTTPException(status_code=503, detail="서재 DB를 읽지 못했습니다. 잠시 뒤 다시 시도해 주세요.")
    return view.graph_data(allowed_ids=allowed_ids)


_XML_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _xml_text(val: Any) -> str:
    return xml_escape(_XML_CTRL_RE.sub("", str(val if val is not None else "")))


def _graphml(view: G.View) -> str:
    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
           '<key id="title" for="node" attr.name="title" attr.type="string"/>',
           '<key id="authors" for="node" attr.name="authors" attr.type="string"/>',
           '<key id="year" for="node" attr.name="year" attr.type="string"/>',
           '<key id="journal" for="node" attr.name="journal" attr.type="string"/>',
           '<key id="confidence" for="edge" attr.name="confidence" attr.type="string"/>',
           '<key id="mentions" for="edge" attr.name="mentions" attr.type="int"/>',
           '<graph id="citemap" edgedefault="directed">']
    nodes = sorted({e["s"] for e in view.edges} | {e["t"] for e in view.edges})
    for pid in nodes:
        b = view.brief(pid)
        out.append(f'<node id="n{pid}">' + "".join(
            f'<data key="{k}">{_xml_text(b[k])}</data>' for k in ("title", "authors", "year", "journal")) + "</node>")
    for i, e in enumerate(view.edges):
        conf = "strong" if e["lv"] >= 3 else "probable"
        out.append(f'<edge id="e{i}" source={quoteattr("n" + str(e["s"]))} target={quoteattr("n" + str(e["t"]))}>'
                   f'<data key="confidence">{conf}</data><data key="mentions">{int(e.get("n", 1))}</data></edge>')
    out += ["</graph>", "</graphml>"]
    return "\n".join(out)


@router.get("/export", level=2, capability="export_library")
def export(format: str = "csv"):
    view = _view()
    fmt = str(format or "").lower()
    if fmt == "graphml":
        body, media, name = _graphml(view).encode("utf-8"), "application/xml", "citemap.graphml"
    elif fmt == "csv":
        rows = view.export_rows()
        buf = io.StringIO()
        fields = ["citing_id", "citing_title", "citing_authors", "citing_year",
                  "cited_id", "cited_title", "cited_authors", "cited_year", "confidence", "pages"]
        safe_rows = [{k: sanitize_csv_cell(v) for k, v in row.items()} for row in rows]
        w = csv.DictWriter(buf, fieldnames=fields, lineterminator="\r\n")
        w.writeheader()
        w.writerows(safe_rows)
        body, media, name = ("﻿" + buf.getvalue()).encode("utf-8"), "text/csv; charset=utf-8", "citemap.csv"
    else:
        raise HTTPException(status_code=400, detail="format 은 csv 또는 graphml 입니다.")
    return Response(content=body, media_type=media,
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"})
