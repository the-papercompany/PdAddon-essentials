"""
인용 지도 (CiteMap) — 분석(서재 전체를 훑어 인용 관계를 찾음) · 보관 · 보기.

- 읽는 것: 서재 DB 의 서지(제목·저자·연도), 이 PC 의 본문 색인(page_fts · page_text · doc_state).
- 쓰는 것: 이 PC 의 host_config/addons/citemap/graph_<서재 id>.json 하나뿐. 서재 DB·PDF 는 건드리지 않는다.
- 본문 색인은 통로(SDK)에 아직 없어 본체 모듈을 직접 읽는다(규격 원칙 2: 막지 않지만 앱이 바뀌면 손봐야 한다).
  쓰는 이름: backend.db.fulltext_repo.open_index_connection · ROWID_STRIDE, backend.fulltext_normalizer.
"""

import hashlib
import json
import os
import sqlite3
import threading
import time
from collections import OrderedDict
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from . import engine

GRAPH_VERSION = 1
MAX_ROWS_PER_TITLE = 600      # 제목 하나가 걸리는 쪽 수 상한 (너무 흔한 말 방어)
MAX_PAGES_PER_EDGE = 12       # 한 인용 관계에서 살펴볼 쪽 수
PAGE_CACHE = 1500             # 압축해 둔 쪽 수 (참고문헌 쪽은 여러 제목이 함께 걸린다)

_cache_lock = threading.Lock()
_graph_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}


# ── 자리 ─────────────────────────────────────────────────────────────────────
def library_id() -> Optional[str]:
    from backend.config import get_or_create_library_id, is_library_setup_completed
    if not is_library_setup_completed():
        return None
    try:
        return get_or_create_library_id() or None
    except (OSError, ValueError, RuntimeError):
        return None


def graph_path(sdk, lib_id: str) -> Path:
    return sdk.pc_dir() / f"graph_{lib_id}.json"


def index_enabled() -> bool:
    from backend.services.fulltext_indexer import is_fulltext_enabled
    return is_fulltext_enabled()


def open_index(lib_id: str):
    """본문 색인을 읽기용으로 연다. 색인 파일이 없으면 None (빈 파일을 새로 만들지 않는다)."""
    from backend.db.fulltext_repo import open_index_connection
    try:
        return open_index_connection(lib_id, create_if_missing=False)
    except (FileNotFoundError, ValueError, sqlite3.Error, OSError):
        return None


# ── 서재 읽기 ────────────────────────────────────────────────────────────────
def load_papers() -> Dict[int, Dict[str, Any]]:
    """분석·보기 대상 논문(휴지통·숨김 제외)."""
    from backend.db.connection import get_connection
    with closing(get_connection()) as conn:
        rows = conn.execute(
            """SELECT id, title, authors, year, journal, volume, issue, publisher, pages, page_offset
               FROM papers
               WHERE COALESCE(is_deleted, 0) = 0 AND COALESCE(is_hidden, 0) = 0"""
        ).fetchall()
    return {int(r["id"]): dict(r) for r in rows}


def load_scope_paper_ids(
    collection_id: Optional[int] = None,
    uncategorized: bool = False,
    include_subcollections: bool = True,
) -> Optional[Set[int]]:
    """컬렉션/미분류 범위에 속하는 논문 ID 집합. 전체 서재면 None."""
    if collection_id is None and not uncategorized:
        return None
    from backend.db.connection import get_connection
    with closing(get_connection()) as conn:
        if uncategorized:
            rows = conn.execute(
                """SELECT id FROM papers
                   WHERE COALESCE(is_deleted, 0) = 0 AND COALESCE(is_hidden, 0) = 0
                     AND id NOT IN (SELECT paper_id FROM paper_collections)"""
            ).fetchall()
            return {int(r[0]) for r in rows}
        target_ids: Set[int] = {int(collection_id)}
        if include_subcollections:
            col_rows = conn.execute("SELECT id, parent_id FROM collections").fetchall()
            children_map: Dict[int, List[int]] = {}
            for r in col_rows:
                if r["parent_id"] is not None:
                    children_map.setdefault(int(r["parent_id"]), []).append(int(r["id"]))
            stack = [int(collection_id)]
            while stack:
                cur = stack.pop()
                for ch in children_map.get(cur, []):
                    if ch not in target_ids:
                        target_ids.add(ch)
                        stack.append(ch)
        placeholders = ",".join("?" for _ in target_ids)
        rows = conn.execute(
            f"SELECT DISTINCT paper_id FROM paper_collections WHERE collection_id IN ({placeholders})",
            tuple(sorted(target_ids)),
        ).fetchall()
        return {int(r[0]) for r in rows}


def signature(papers: Dict[int, Dict[str, Any]], states: Dict[int, str], file_keys: Dict[int, str]) -> str:
    """분석 결과가 낡았는지 가리는 지문: 대상 논문의 제목·저자·연도와 본문 색인 상태."""
    h = hashlib.sha1()
    for pid in sorted(papers):
        p = papers[pid]
        h.update(f"{pid}\x1f{p.get('title') or ''}\x1f{p.get('authors') or ''}\x1f{p.get('year') or ''}"
                 f"\x1f{states.get(pid, '')}\x1f{file_keys.get(pid, '')}\x1e".encode("utf-8", "replace"))
    return h.hexdigest()


def current_signature(lib_id: str) -> Optional[str]:
    conn = open_index(lib_id)
    if conn is None:
        return None
    try:
        with closing(conn):
            rows = conn.execute("SELECT paper_id, status, file_hash FROM doc_state").fetchall()
        states = {int(r[0]): str(r[1]) for r in rows}
        keys = {int(r[0]): str(r[2]) for r in rows}
        return signature(load_papers(), states, keys)
    except (sqlite3.Error, OSError):
        return None


def index_counts(lib_id: str) -> Optional[Dict[str, int]]:
    conn = open_index(lib_id)
    if conn is None:
        return None
    try:
        with closing(conn):
            out = {"indexed": 0, "no_text": 0, "other": 0}
            for status, n in conn.execute("SELECT status, count(*) FROM doc_state GROUP BY status"):
                out[status if status in ("indexed", "no_text") else "other"] += int(n or 0)
        return out
    except (sqlite3.Error, OSError):
        return None


# ── 분석 ─────────────────────────────────────────────────────────────────────
class _Pages:
    """쪽 원문을 읽어 압축 열쇠로 바꿔 둔다(작은 LRU)."""

    def __init__(self, conn):
        self._conn = conn
        self._lru: "OrderedDict[int, Tuple[str, str, List[int]]]" = OrderedDict()

    def get(self, rowid: int) -> Optional[Tuple[str, str, List[int]]]:
        hit = self._lru.get(rowid)
        if hit is not None:
            self._lru.move_to_end(rowid)
            return hit
        row = self._conn.execute("SELECT body FROM page_text WHERE id = ?", (rowid,)).fetchone()
        if not row:
            return None
        text = str(row[0] or "").replace(engine.SEP, "")
        key, pos = engine.compact(text)
        item = (text, key, pos)
        self._lru[rowid] = item
        if len(self._lru) > PAGE_CACHE:
            self._lru.popitem(last=False)
        return item


def _targets(papers: Dict[int, Dict[str, Any]]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for pid, p in papers.items():
        title = engine.clean_title(p.get("title"))
        key = engine.title_key(title)
        w = engine.weight(key)
        if w < engine.MIN_WEIGHT:
            continue
        # 부제까지 적은 제목이면 주제목만 인용한 곳도 찾는다(주제목이 충분히 길 때만)
        main = engine.main_title(title)
        search_title = main or title
        search_key = engine.title_key(search_title)
        phrase = engine.title_phrase(search_title)
        if not phrase or not search_key:
            continue
        out.append({
            "id": pid, "key": key, "search_key": search_key, "phrase": phrase,
            "solo": engine.weight(search_key) >= engine.SOLO_WEIGHT,
            "authors": engine.author_keys(p.get("authors")),
            "year": engine.clean_year(p.get("year")),
        })
    return out


def scan(sdk, progress: Callable[[int, int, str], None]) -> Dict[str, Any]:
    """서재 전체를 훑어 인용 관계를 찾고 이 PC 에 보관한다. 요약(stats)을 돌려준다."""
    from backend.db.fulltext_repo import ROWID_STRIDE

    started = time.time()
    lib_id = library_id()
    if not lib_id:
        raise ValueError("서재가 아직 준비되지 않았습니다.")
    conn = open_index(lib_id)
    if conn is None:
        raise ValueError("본문 색인이 없습니다. 설정에서 본문 색인을 켜고 색인이 끝난 뒤에 분석해 주세요.")

    with closing(conn):
        papers = load_papers()
        state_rows = conn.execute("SELECT paper_id, status, file_hash FROM doc_state").fetchall()
        states = {int(r[0]): str(r[1]) for r in state_rows}
        file_keys = {int(r[0]): str(r[2]) for r in state_rows}
        sig = signature(papers, states, file_keys)

        targets = _targets(papers)
        own_key = {pid: engine.title_key(engine.clean_title(p.get("title"))) for pid, p in papers.items()}
        own_year = {pid: engine.clean_year(p.get("year")) for pid, p in papers.items()}
        # 같은 제목이 서재에 여럿이면(다른 글일 수 있다) 저자가 함께 나올 때만 그 글로 본다
        key_count: Dict[str, int] = {}
        for t in targets:
            key_count[t["key"]] = key_count.get(t["key"], 0) + 1

        pages = _Pages(conn)
        edges: List[Dict[str, Any]] = []
        total = len(targets)
        progress(0, total, "제목을 본문에서 찾는 중")

        for i, t in enumerate(targets, 1):
            if i % 10 == 0 or i == total:
                progress(i, total, "제목을 본문에서 찾는 중")
            try:
                rows = conn.execute(
                    "SELECT rowid FROM page_fts WHERE page_fts MATCH ? ORDER BY rowid LIMIT ?",
                    (t["phrase"], MAX_ROWS_PER_TITLE),
                ).fetchall()
            except Exception as e:  # 색인이 받지 못하는 질의는 '일치 없음'으로 다룬다
                sdk.logger.debug("제목 질의 건너뜀 #%s: %s", t["id"], e)
                continue

            by_citer: Dict[int, List[int]] = {}
            for (rowid,) in rows:
                citer = int(rowid) // ROWID_STRIDE
                if citer == t["id"] or citer not in papers:
                    continue
                if own_key.get(citer) == t["key"]:
                    continue  # 같은 글이 두 번 들어 있는 경우(중복 파일) — 서로를 인용으로 세지 않는다
                lst = by_citer.setdefault(citer, [])
                if len(lst) < MAX_PAGES_PER_EDGE:
                    lst.append(int(rowid))

            need_author = (not t["solo"]) or key_count.get(t["key"], 0) > 1
            for citer, rowids in by_citer.items():
                citer_key = own_key.get(citer) or ""
                # 인용한 쪽 제목이 대상 제목을 품고 있으면(「…연구 (2)」 따위) 자기 제목이 적힌 곳은 뺀다
                nested = bool(citer_key) and t["search_key"] in citer_key
                best: Optional[Dict[str, Any]] = None
                page_hits: List[Dict[str, int]] = []
                count = 0
                for rowid in rowids:
                    page = pages.get(rowid)
                    if not page:
                        continue
                    text, key, pos = page
                    page_level = 0
                    n = len(t["search_key"])
                    own = [(q, q + len(citer_key)) for q in engine.find_all(key, citer_key, pos)] if nested else []
                    for start in engine.find_all(key, t["search_key"], pos):
                        if any(q0 <= start and start + n <= q1 for q0, q1 in own):
                            continue
                        j = engine.judge(text, key, pos, start, n, t["authors"], t["year"])
                        if need_author and j["level"] < engine.LEVEL_AUTHOR:
                            continue
                        count += 1
                        page_level = max(page_level, j["level"])
                        if best is None or j["level"] > best["level"]:
                            best = {"level": j["level"], "snippet": j["snippet"], "page": rowid % ROWID_STRIDE}
                    if page_level:
                        page_hits.append({"p": rowid % ROWID_STRIDE, "lv": page_level})
                if not best:
                    continue
                cy, ty = own_year.get(citer), t["year"]
                inverted = bool(cy and ty and int(cy) < int(ty))
                if inverted and best["level"] < engine.LEVEL_AUTHOR:
                    continue  # 먼저 나온 글이 나중 글을 인용할 수는 없다 — 저자까지 맞을 때만 '확인 필요'로 남긴다
                snip = dict(best["snippet"])
                snip["p"] = best["page"]
                edges.append({"s": citer, "t": t["id"], "lv": best["level"], "n": count,
                              "pages": page_hits, "snip": snip, "inv": inverted})

    with_text = sum(1 for pid in papers if states.get(pid) == "indexed")
    stats = {
        "papers": len(papers),
        "with_text": with_text,
        "no_text": sum(1 for pid in papers if states.get(pid) == "no_text"),
        "not_indexed": sum(1 for pid in papers if pid not in states),
        "targets": len(targets),
        "edges": len(edges),
        "strong": sum(1 for e in edges if e["lv"] >= engine.LEVEL_AUTHOR),
        "seconds": round(time.time() - started, 2),
    }
    graph = {
        "version": GRAPH_VERSION,
        "library_id": lib_id,
        "scanned_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "signature": sig,
        "stats": stats,
        "edges": edges,
    }
    save_graph(sdk, lib_id, graph)
    progress(total, total, "완료")
    return stats


# ── 보관 ─────────────────────────────────────────────────────────────────────
def save_graph(sdk, lib_id: str, graph: Dict[str, Any]) -> None:
    path = graph_path(sdk, lib_id)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(graph, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)
    with _cache_lock:
        _graph_cache.pop(str(path), None)


def load_graph(sdk, lib_id: Optional[str]) -> Optional[Dict[str, Any]]:
    if not lib_id:
        return None
    path = graph_path(sdk, lib_id)
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return None
    with _cache_lock:
        hit = _graph_cache.get(str(path))
        if hit and hit[0] == mtime:
            return hit[1]
    try:
        graph = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        sdk.logger.warning("보관한 분석 결과를 읽지 못했습니다: %s", e)
        return None
    if not isinstance(graph, dict) or graph.get("version") != GRAPH_VERSION or graph.get("library_id") != lib_id:
        return None
    with _cache_lock:
        _graph_cache[str(path)] = (mtime, graph)
    return graph


# ── 보기 ─────────────────────────────────────────────────────────────────────
class View:
    """보관한 분석 결과를 지금 서재(지워지거나 숨긴 글 제외)와 보기 설정에 맞춰 읽는다."""

    def __init__(self, graph: Dict[str, Any], papers: Dict[int, Dict[str, Any]], strict: bool):
        self.papers = papers
        self.edges = [
            e for e in graph.get("edges", [])
            if e["s"] in papers and e["t"] in papers and (not strict or e["lv"] >= engine.LEVEL_AUTHOR)
        ]
        self.out: Dict[int, Dict[int, Dict[str, Any]]] = {}   # 인용한 글 → {인용된 글: edge}
        self.inc: Dict[int, Dict[int, Dict[str, Any]]] = {}   # 인용된 글 → {인용한 글: edge}
        for e in self.edges:
            self.out.setdefault(e["s"], {})[e["t"]] = e
            self.inc.setdefault(e["t"], {})[e["s"]] = e

    def brief(self, pid: int) -> Dict[str, Any]:
        p = self.papers[pid]
        return {
            "id": pid,
            "title": engine.clean_title(p.get("title")) or "(제목 없음)",
            "authors": str(p.get("authors") or "").strip(),
            "year": engine.clean_year(p.get("year")),
            "journal": str(p.get("journal") or p.get("publisher") or "").strip(),
            "volume": str(p.get("volume") or "").strip(),
            "issue": str(p.get("issue") or "").strip(),
        }

    def _year_key(self, pid: int) -> Tuple[int, str]:
        b = self.brief(pid)
        return (int(b["year"]) if b["year"] else 9999, b["title"])

    def _link(self, edge: Dict[str, Any], other: int, evidence_in: int) -> Dict[str, Any]:
        """관계 하나를 화면용으로. evidence_in = 근거(제목이 적힌 곳)가 있는 논문 = 인용한 쪽."""
        from backend.services.fulltext_service import logical_page
        holder = self.papers[evidence_in]
        pages = [{"page": h["p"], "label": logical_page(holder, h["p"]), "level": h["lv"]}
                 for h in sorted(edge.get("pages", []), key=lambda h: h["p"])]
        snip = edge.get("snip") or {}
        return {
            "paper": self.brief(other),
            "level": edge["lv"],
            "count": edge.get("n", len(pages)),
            "inverted": bool(edge.get("inv")),
            "evidence_paper_id": evidence_in,
            "pages": pages,
            "snippet": {"pre": snip.get("pre", ""), "hit": snip.get("hit", ""), "post": snip.get("post", ""),
                        "page": snip.get("p"), "label": logical_page(holder, snip.get("p") or 1)},
        }

    def paper(self, pid: int) -> Dict[str, Any]:
        cites = [self._link(e, t, pid) for t, e in self.out.get(pid, {}).items()]
        cited_by = [self._link(e, s, s) for s, e in self.inc.get(pid, {}).items()]
        cites.sort(key=lambda x: self._year_key(x["paper"]["id"]))
        cited_by.sort(key=lambda x: self._year_key(x["paper"]["id"]))

        # 함께 볼 글: 직접 이어지지 않았지만 (가) 같은 글에 함께 인용됐거나 (나) 같은 글을 인용한 논문
        direct = set(self.out.get(pid, {})) | set(self.inc.get(pid, {})) | {pid}
        co: Dict[int, int] = {}
        for citer in self.inc.get(pid, {}):
            for other in self.out.get(citer, {}):
                if other not in direct:
                    co[other] = co.get(other, 0) + 1
        shared: Dict[int, int] = {}
        for target in self.out.get(pid, {}):
            for other in self.inc.get(target, {}):
                if other not in direct:
                    shared[other] = shared.get(other, 0) + 1
        related = [{"paper": self.brief(o), "co_cited": co.get(o, 0), "shared_refs": shared.get(o, 0)}
                   for o in set(co) | set(shared)]
        related.sort(key=lambda r: (-(r["co_cited"] + r["shared_refs"]), self._year_key(r["paper"]["id"])))
        return {"paper": self.brief(pid), "cites": cites, "cited_by": cited_by, "related": related[:12]}

    def overview(self, top: int = 10) -> Dict[str, Any]:
        def ranked(table: Dict[int, Dict[int, Any]]) -> List[Dict[str, Any]]:
            rows = sorted(table.items(), key=lambda kv: (-len(kv[1]), self._year_key(kv[0])))
            return [{"paper": self.brief(pid), "count": len(links)} for pid, links in rows[:top]]

        linked = set(self.out) | set(self.inc)
        return {
            "edges": len(self.edges),
            "strong": sum(1 for e in self.edges if e["lv"] >= engine.LEVEL_AUTHOR),
            "linked_papers": len(linked),
            "unlinked_papers": len(self.papers) - len(linked),
            "most_cited": ranked(self.inc),
            "most_citing": ranked(self.out),
        }

    def graph_data(self, allowed_ids: Optional[Set[int]] = None) -> Dict[str, Any]:
        """캔버스 시각화용 전체 노드·간선 데이터 (컬렉션 범위 필터 지원)."""
        if allowed_ids is None:
            scoped_ids = set(self.papers.keys())
            edges = list(self.edges)
        else:
            scoped_ids = {pid for pid in self.papers if pid in allowed_ids}
            edges = [e for e in self.edges if e["s"] in scoped_ids and e["t"] in scoped_ids]

        in_deg: Dict[int, int] = {}
        out_deg: Dict[int, int] = {}
        linked: Set[int] = set()
        edge_list: List[Dict[str, Any]] = []
        strong_count = 0
        for e in edges:
            s, t = int(e["s"]), int(e["t"])
            linked.add(s)
            linked.add(t)
            out_deg[s] = out_deg.get(s, 0) + 1
            in_deg[t] = in_deg.get(t, 0) + 1
            lv = int(e.get("lv", 1))
            if lv >= engine.LEVEL_AUTHOR:
                strong_count += 1
            edge_list.append({
                "s": s,
                "t": t,
                "level": lv,
                "count": int(e.get("n", 1)),
                "inverted": bool(e.get("inv")),
            })

        ordered_ids = sorted(linked, key=lambda pid: (-in_deg.get(pid, 0), -out_deg.get(pid, 0), self._year_key(pid), pid))
        nodes = []
        for pid in ordered_ids:
            b = self.brief(pid)
            b["in_degree"] = in_deg.get(pid, 0)
            b["out_degree"] = out_deg.get(pid, 0)
            nodes.append(b)

        return {
            "nodes": nodes,
            "edges": edge_list,
            "stats": {
                "total_nodes": len(nodes),
                "total_edges": len(edge_list),
                "strong_edges": strong_count,
                "total_papers_in_scope": len(scoped_ids),
                "unlinked_in_scope": max(0, len(scoped_ids) - len(linked)),
            },
        }

    def export_rows(self) -> List[Dict[str, Any]]:
        from backend.services.fulltext_service import logical_page
        rows = []
        for e in sorted(self.edges, key=lambda e: (e["s"], e["t"])):
            s, t = self.brief(e["s"]), self.brief(e["t"])
            holder = self.papers[e["s"]]
            rows.append({
                "citing_id": s["id"], "citing_title": s["title"], "citing_authors": s["authors"], "citing_year": s["year"],
                "cited_id": t["id"], "cited_title": t["title"], "cited_authors": t["authors"], "cited_year": t["year"],
                "confidence": "확실" if e["lv"] >= engine.LEVEL_AUTHOR else "추정",
                "pages": " ".join(str(logical_page(holder, h["p"])) for h in e.get("pages", [])),
            })
        return rows
