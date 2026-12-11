"""
겹쳐 읽기 (CrossRead) — 분석(서재 전체에서 겹친 구절 찾기) · 보관 · 보기.

- 읽는 것: 서재 DB 의 서지(제목·저자·연도), 이 PC 의 본문 색인(page_text · doc_state).
- 쓰는 것: 이 PC 의 host_config/addons/crossread/ 아래 passages_<서재 id>.json(분석 결과) ·
  hidden_<서재 id>.json(숨긴 구절). 서재 DB·PDF 는 건드리지 않는다.
- 본문 색인은 통로(SDK)에 아직 없어 본체 모듈을 직접 읽는다(규격 원칙 2: 막지 않지만 앱이 바뀌면 손봐야 한다).
  쓰는 이름: backend.db.fulltext_repo.open_index_connection · ROWID_STRIDE, backend.fulltext_normalizer,
  backend.services.fulltext_service.logical_page.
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
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import engine

STORE_VERSION = 2
SENSITIVITY = {"wide": 80, "normal": 100, "strict": 160}   # 구절 무게 문턱 (engine 의 무게)
MIN_STORE = SENSITIVITY["wide"]                            # 분석은 가장 낮은 문턱으로 해 두고 볼 때 거른다
CAP_PLAIN = 20            # 이보다 많은 글에 나오는 조각은 상투적인 말로 보고 실마리로 쓰지 않는다
CAP_HAN = 60              # 한문 조각은 널리 인용되는 구절일 수 있어 더 너그럽게
OCC_PER_PAPER = 4         # 한 글 안에서 같은 조각이 되풀이될 때 살펴볼 자리 수
TWIN_RATIO = 0.5          # 짧은 쪽 글의 절반 넘게 겹치면 '거의 같은 글'
TWIN_MIN_TOKENS = 300
ENC_CACHE = 4000          # 낱말 줄로 바꿔 둔 쪽 수
KEEP_FPS_BELOW = 6_000_000   # 본문이 이보다 적으면 처음 뽑은 지문을 들고 간다(본문을 두 번 읽지 않는다)
MAX_TEXT = 1200           # 보관하는 구절 본문 길이

_PG_BITS = 17
_POS_BITS = 24
_LOC_BITS = _PG_BITS + _POS_BITS
_LOC_MASK = (1 << _LOC_BITS) - 1
_POS_MASK = (1 << _POS_BITS) - 1

_cache_lock = threading.Lock()
_store_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}


# ── 자리 ─────────────────────────────────────────────────────────────────────
def library_id() -> Optional[str]:
    from backend.config import get_or_create_library_id, is_library_setup_completed
    if not is_library_setup_completed():
        return None
    try:
        return get_or_create_library_id() or None
    except (OSError, ValueError, RuntimeError):
        return None


def store_path(sdk, lib_id: str) -> Path:
    return sdk.pc_dir() / f"passages_{lib_id}.json"


def hidden_path(sdk, lib_id: str) -> Path:
    return sdk.pc_dir() / f"hidden_{lib_id}.json"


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
            """SELECT id, title, subtitle, authors, year, journal, publisher, pages, page_offset
               FROM papers
               WHERE COALESCE(is_deleted, 0) = 0 AND COALESCE(is_hidden, 0) = 0"""
        ).fetchall()
    return {int(r["id"]): dict(r) for r in rows}


def _state_rows(conn) -> List[Tuple[int, str, str, int]]:
    return [(int(r[0]), str(r[1]), str(r[2] or ""), int(r[3] or 0))
            for r in conn.execute("SELECT paper_id, status, file_hash, text_chars FROM doc_state")]


def signature(paper_ids, rows) -> str:
    """분석 결과가 낡았는지 가리는 지문: 대상 논문과 그 본문 색인 상태(서지 수정만으로는 낡지 않는다)."""
    states = {pid: (status, key) for pid, status, key, _n in rows}
    h = hashlib.sha1()
    for pid in sorted(paper_ids):
        st = states.get(pid, ("", ""))
        h.update(f"{pid}\x1f{st[0]}\x1f{st[1]}\x1e".encode("utf-8", "replace"))
    return h.hexdigest()


def current_signature(lib_id: str) -> Optional[str]:
    conn = open_index(lib_id)
    if conn is None:
        return None
    try:
        with closing(conn):
            rows = _state_rows(conn)
        return signature(load_papers().keys(), rows)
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
    """쪽 원문을 읽어 낱말 줄로 바꿔 둔다(작은 LRU)."""

    def __init__(self, conn):
        self._conn = conn
        self._enc: "OrderedDict[int, str]" = OrderedDict()

    def text(self, rowid: int) -> str:
        from backend.fulltext_normalizer import SEP
        row = self._conn.execute("SELECT body FROM page_text WHERE id = ?", (rowid,)).fetchone()
        return str(row[0] or "").replace(SEP, "") if row else ""

    def enc(self, rowid: int) -> str:
        hit = self._enc.get(rowid)
        if hit is not None:
            self._enc.move_to_end(rowid)
            return hit
        s = engine.encode(self.text(rowid))
        self._enc[rowid] = s
        if len(self._enc) > ENC_CACHE:
            self._enc.popitem(last=False)
        return s


def _paper_raw_pages(conn, pid: int, stride: int) -> List[Tuple[int, str]]:
    from backend.fulltext_normalizer import SEP
    return [
        (int(rowid) % stride, str(body or "").replace(SEP, ""))
        for rowid, body in conn.execute(
            "SELECT id, body FROM page_text WHERE id > ? AND id < ? ORDER BY id", (pid * stride, (pid + 1) * stride)
        )
    ]


def _paper_pages(conn, pid: int, stride: int):
    for page, raw in _paper_raw_pages(conn, pid, stride):
        yield page, engine.encode(raw)


class _Nodes:
    """구절이 놓인 자리(글 · 쪽 · 낱말 범위)를 마디로 삼아, 서로 맞은 것끼리 한 묶음으로 잇는다.
    같은 쪽에서 범위가 거의 같은(긴 쪽의 7할 넘게 겹치는) 자리만 한 마디로 본다 — 긴 구절 속의 짧은 토막은 따로 둔다."""

    def __init__(self):
        self.items: List[Dict[str, Any]] = []
        self.parent: List[int] = []
        self._by_page: Dict[Tuple[int, int], List[int]] = {}

    def find(self, i: int) -> int:
        p = self.parent
        while p[i] != i:
            p[i] = p[p[i]]
            i = p[i]
        return i

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra

    def node(self, pid: int, page: int, s: int, e: int) -> int:
        lst = self._by_page.setdefault((pid, page), [])
        for i in lst:
            it = self.items[i]
            overlap = min(e, it["e"]) - max(s, it["s"])
            if overlap > 0 and overlap * 10 >= max(e - s, it["e"] - it["s"]) * 7:
                if e - s > it["e"] - it["s"]:
                    it["s"], it["e"] = s, e
                return i
        self.items.append({"pid": pid, "page": page, "s": s, "e": e, "w": 0, "ref": 0, "n": 0, "var": False})
        self.parent.append(len(self.items) - 1)
        lst.append(len(self.items) - 1)
        return len(self.items) - 1


def _union_len(by_page: Dict[int, List[Tuple[int, int]]]) -> int:
    total = 0
    for spans in by_page.values():
        cs, ce = -1, -1
        for s, e in sorted(spans):
            if s > ce:
                total += ce - cs
                cs, ce = s, e
            elif e > ce:
                ce = e
        total += ce - cs
    return total


def _is_title(key: str, title_keys: Tuple[str, str]) -> bool:
    """겹친 글이 두 글 가운데 하나의 제목 그 자체인가(인용 표시 — 인용 지도가 다루는 것)."""
    for tk in title_keys:
        if not tk:
            continue
        if key in tk:
            return True
        if tk in key and len(tk) * 10 >= len(key) * 6:
            return True
    return False


def analyze(conn, papers: Dict[int, Dict[str, Any]], progress: Callable[[int, int, str], None],
            log=None) -> Dict[str, Any]:
    """본문 색인(conn)에서 서로 다른 글에 겹친 구절을 찾는다. 보관할 꼴(clusters · twins · stats)로 돌려준다."""
    from backend.db.fulltext_repo import ROWID_STRIDE

    started = time.time()
    rows = _state_rows(conn)
    ids = sorted(pid for pid, status, _k, _n in rows if status == "indexed" and pid in papers)
    est_tokens = sum(n for pid, status, _k, n in rows if status == "indexed" and pid in papers)
    total = len(ids)
    steps = total * 2 + 2

    # ① 지문을 한 번 훑어 '두 글 넘게 나오는 지문'만 표시해 둔다 (기억 공간을 아끼려고)
    slots = 1 << 16
    while slots < est_tokens * 2 and slots < (1 << 27):
        slots <<= 1
    mask = slots - 1
    table = bytearray(slots)
    headers: Dict[int, set] = {}
    tokens: Dict[int, int] = {}
    page_counts: Dict[int, int] = {}
    ref_spans: Dict[int, Dict[int, Tuple[int, int]]] = {}
    keep = est_tokens < KEEP_FPS_BELOW
    kept: Dict[int, list] = {}
    for n, pid in enumerate(ids, 1):
        if n % 5 == 0 or n == total:
            progress(n, steps, "본문을 읽는 중")
        raw_pages = _paper_raw_pages(conn, pid, ROWID_STRIDE)
        ref_spans[pid] = engine.find_reference_spans(raw_pages)
        per_page = []
        for page, raw in raw_pages:
            enc = engine.encode(raw)
            per_page.append((page, len(enc), engine.fingerprints(enc)))
        if keep:
            kept[pid] = per_page
        page_counts[pid] = len(per_page)
        tokens[pid] = sum(length for _pg, length, _f in per_page)
        hd = engine.running_headers((length, fps) for _pg, length, fps in per_page)
        headers[pid] = hd
        uniq = {h for _pg, _l, fps in per_page for _p, h, _r in fps if h not in hd}
        for h in uniq:
            i = h & mask
            v = table[i]
            if v == 0:
                table[i] = 1
            elif v == 1:
                table[i] = 2

    # ② 표시된 지문만 자리와 함께 모은다
    postings: Dict[int, List[int]] = {}
    rich: set = set()
    index_of = {pid: i for i, pid in enumerate(ids)}
    for n, pid in enumerate(ids, 1):
        if n % 5 == 0 or n == total:
            progress(total + n, steps, "겹친 곳을 찾는 중")
        hd = headers[pid]
        base = index_of[pid] << _LOC_BITS
        per_page = kept.pop(pid) if keep else (
            (page, len(enc), engine.fingerprints(enc)) for page, enc in _paper_pages(conn, pid, ROWID_STRIDE))
        for page, length, fps in per_page:
            if page >= (1 << _PG_BITS) or length > _POS_MASK:
                continue
            pbase = base | (page << _POS_BITS)
            for pos, h, is_rich in fps:
                if table[h & mask] != 2 or h in hd:
                    continue
                postings.setdefault(h, []).append(pbase | pos)
                if is_rich:
                    rich.add(h)
    del table

    # ③ 같은 지문을 가진 글끼리 짝을 지어 실마리를 모은다
    pair_seeds: Dict[int, List[Tuple[int, int, bool]]] = {}
    common = 0
    for h, locs in postings.items():
        if len(locs) < 2:
            continue
        by_paper: Dict[int, List[int]] = {}
        for loc in locs:
            lst = by_paper.setdefault(loc >> _LOC_BITS, [])
            if len(lst) < OCC_PER_PAPER:
                lst.append(loc & _LOC_MASK)
        if len(by_paper) < 2:
            continue
        is_rich = h in rich
        if len(by_paper) > (CAP_HAN if is_rich else CAP_PLAIN):
            common += 1
            continue
        keys = sorted(by_paper)
        for i, pa in enumerate(keys):
            for pb in keys[i + 1:]:
                lst2 = pair_seeds.setdefault((pa << 24) | pb, [])
                for la in by_paper[pa]:
                    for lb in by_paper[pb]:
                        lst2.append((la, lb, is_rich))
    del postings, rich

    # ④ 실마리에서 앞뒤로 넓혀 실제로 겹친 구절을 구한다
    pages = _Pages(conn)
    twins: List[Dict[str, Any]] = []
    found_all: List[tuple] = []     # (쪽 a, a0, a1, 쪽 b, b0, b1, 무게, 건너뛴 곳, 글 a, 글 b) — 낱말 자리
    progress(total * 2 + 1, steps, "겹친 구절을 견주는 중")
    for pair, seeds in pair_seeds.items():
        pa, pb = ids[pair >> 24], ids[pair & 0xFFFFFF]
        groups: Dict[Tuple[int, int], List[Tuple[int, int, bool]]] = {}
        for la, lb, is_rich in seeds:
            groups.setdefault((la >> _POS_BITS, lb >> _POS_BITS), []).append((la & _POS_MASK, lb & _POS_MASK, is_rich))
        matches: List[tuple] = []
        cov_a: Dict[int, List[Tuple[int, int]]] = {}
        cov_b: Dict[int, List[Tuple[int, int]]] = {}
        for (pg_a, pg_b), group in groups.items():
            if len(group) < 2 and not group[0][2]:
                continue    # 한문이 아닌 조각 하나만 겹친 곳은 우연으로 본다(긴 구절이면 조각이 여럿 겹친다)
            ra, rb = pa * ROWID_STRIDE + pg_a, pb * ROWID_STRIDE + pg_b
            sa = pages.enc(ra)
            sb = pages.enc(rb)
            found: List[Tuple[int, int, int, int, int, int]] = []
            for ia, ib, _r in sorted(group):
                if any(f[0] <= ia < f[1] and f[2] <= ib < f[3] for f in found):
                    continue
                m = engine.extend(sa, sb, ia, ib)
                if m:
                    found.append(m)
            for a0, a1, b0, b1, w, gaps in found:
                if w >= MIN_STORE:
                    matches.append((ra, a0, a1, rb, b0, b1, w, gaps, pa, pb))
                    cov_a.setdefault(pg_a, []).append((a0, a1))
                    cov_b.setdefault(pg_b, []).append((b0, b1))
        if not matches:
            continue
        covered = min(_union_len(cov_a), _union_len(cov_b))
        small = min(tokens.get(pa, 0), tokens.get(pb, 0))
        if small >= TWIN_MIN_TOKENS and covered >= small * TWIN_RATIO:
            twins.append({"a": pa, "b": pb, "ratio": round(min(1.0, covered / small), 2)})
            continue    # 같은 글의 두 판본·중복 파일 — 구절로 늘어놓지 않는다
        found_all.extend(matches)
    del pair_seeds

    # ⑤ 낱말 자리를 원문 자리로 풀고(쪽마다 한 번), 제목·서지를 가려 가며 묶는다
    want: Dict[int, set] = {}
    for ra, a0, a1, rb, b0, b1, _w, _g, _pa, _pb in found_all:
        want.setdefault(ra, set()).add((a0, a1))
        want.setdefault(rb, set()).add((b0, b1))
    resolved: Dict[Tuple[int, int, int], Dict[str, Any]] = {}
    for rowid in sorted(want):
        text = pages.text(rowid)
        spans = engine.token_spans(text)
        pid_r = rowid // ROWID_STRIDE
        page_r = rowid % ROWID_STRIDE
        p_ref_spans = ref_spans.get(pid_r)
        for s0, s1 in want[rowid]:
            if s1 > len(spans):
                continue
            r0, r1 = spans[s0][0], spans[s1 - 1][1]
            snip = engine.snippet(text, r0, r1)
            resolved[(rowid, s0, s1)] = {
                "raw": text[r0:r1],
                "pre": snip["pre"],
                "hit": snip["hit"],
                "post": snip["post"],
                "find": engine.find_text(text[r0:r1]),
                "in_ref_sec": engine.in_reference_zone(p_ref_spans, page_r, r0, r1),
                "line_ctx": engine.same_line_context(text, r0, r1),
            }
    del want

    nodes = _Nodes()
    title_key = {pid: engine.compact_key(str(papers[pid].get("title") or "")) for pid in ids}
    for ra, a0, a1, rb, b0, b1, w, gaps, pa, pb in found_all:
        res_a, res_b = resolved.get((ra, a0, a1)), resolved.get((rb, b0, b1))
        if not res_a or not res_b:
            continue
        if _is_title(engine.compact_key(res_a["raw"]), (title_key[pa], title_key[pb])):
            continue
        is_ref = (
            res_a["in_ref_sec"]
            or res_b["in_ref_sec"]
            or engine.looks_like_reference_block(res_a["raw"])
            or engine.looks_like_reference_block(res_b["raw"])
            or (
                w <= engine.REF_MAX_WEIGHT
                and (
                    engine.looks_like_reference(res_a["raw"], res_a["line_ctx"])
                    or engine.looks_like_reference(res_b["raw"], res_b["line_ctx"])
                )
            )
        )
        na = nodes.node(pa, ra % ROWID_STRIDE, a0, a1)
        nb = nodes.node(pb, rb % ROWID_STRIDE, b0, b1)
        nodes.union(na, nb)
        for i in (na, nb):
            it = nodes.items[i]
            it["w"] = max(it["w"], w)
            it["n"] += 1
            it["ref"] += 1 if is_ref else 0
            it["var"] = it["var"] or gaps > 0
    del found_all

    comps: Dict[int, List[int]] = {}
    for i in range(len(nodes.items)):
        comps.setdefault(nodes.find(i), []).append(i)
    clusters: List[Dict[str, Any]] = []
    used_ids: set = set()
    for members in comps.values():
        occ = []
        rep = ""
        rep_len = -1
        for i in sorted(members, key=lambda i: (nodes.items[i]["pid"], nodes.items[i]["page"], nodes.items[i]["s"])):
            it = nodes.items[i]
            res = resolved.get((it["pid"] * ROWID_STRIDE + it["page"], it["s"], it["e"]))
            if not res:
                continue
            occ.append({"p": it["pid"], "pg": it["page"], "s": it["s"], "e": it["e"], "pre": res["pre"],
                        "hit": res["hit"], "post": res["post"], "find": res["find"]})
            if it["e"] - it["s"] > rep_len:
                rep_len = it["e"] - it["s"]
                rep = engine.squeeze(res["raw"])
        if len({o["p"] for o in occ}) < 2:
            continue
        key = engine.compact_key(rep)
        cid = hashlib.sha1(key.encode("utf-8", "replace")).hexdigest()[:10]
        while cid in used_ids:
            cid = hashlib.sha1((cid + "+").encode()).hexdigest()[:10]
        used_ids.add(cid)
        enc_rep = engine.encode(rep)
        votes = sum(nodes.items[i]["n"] for i in members)
        refs = sum(nodes.items[i]["ref"] for i in members)
        front = all(o["pg"] <= 1 and page_counts.get(o["p"], 1) > 1 for o in occ)    # 모두 첫 쪽 — 표지·소속·저작권 안내처럼 틀에 박힌 글
        top_w = max(nodes.items[i]["w"] for i in members)
        rep_ref = engine.looks_like_reference_block(rep) or (
            top_w <= engine.REF_MAX_WEIGHT and engine.looks_like_reference(rep)
        )
        clusters.append({
            "id": cid,
            "kind": "ref" if front or rep_ref or refs * 2 >= votes else "text",
            "w": top_w,
            "han": engine.han_count(enc_rep) * 2 >= max(1, len(enc_rep)),
            "var": any(nodes.items[i]["var"] for i in members),
            "text": rep[:MAX_TEXT] + (" …" if len(rep) > MAX_TEXT else ""),
            "key": key[:80],
            "occ": occ,
        })
    clusters.sort(key=lambda c: (-len({o["p"] for o in c["occ"]}), -c["w"], c["id"]))

    states = {pid: status for pid, status, _k, _n in rows}
    linked = {o["p"] for c in clusters if c["kind"] == "text" for o in c["occ"]}
    stats = {
        "papers": len(papers),
        "with_text": total,
        "no_text": sum(1 for pid in papers if states.get(pid) == "no_text"),
        "not_indexed": sum(1 for pid in papers if pid not in states),
        "passages": sum(1 for c in clusters if c["kind"] == "text" and c["w"] >= SENSITIVITY["normal"]),
        "references": sum(1 for c in clusters if c["kind"] == "ref"),
        "linked_papers": len(linked),
        "twins": len(twins),
        "common_skipped": common,
        "seconds": round(time.time() - started, 2),
    }
    if log:
        log.info("겹친 구절 분석: 글 %d편 · 구절 %d · 서지 %d · %.1f초", total, stats["passages"], stats["references"], stats["seconds"])
    return {"clusters": clusters, "twins": twins, "stats": stats}


def scan(sdk, progress: Callable[[int, int, str], None]) -> Dict[str, Any]:
    """서재 전체를 훑어 겹친 구절을 찾고 이 PC 에 보관한다. 요약(stats)을 돌려준다."""
    lib_id = library_id()
    if not lib_id:
        raise ValueError("서재가 아직 준비되지 않았습니다.")
    conn = open_index(lib_id)
    if conn is None:
        raise ValueError("본문 색인이 없습니다. 설정에서 본문 색인을 켜고 색인이 끝난 뒤에 분석해 주세요.")
    with closing(conn):
        papers = load_papers()
        sig = signature(papers.keys(), _state_rows(conn))
        result = analyze(conn, papers, progress, sdk.logger)
    store = {
        "version": STORE_VERSION,
        "library_id": lib_id,
        "scanned_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "signature": sig,
        **result,
    }
    save_store(sdk, lib_id, store)
    progress(1, 1, "완료")
    return result["stats"]


# ── 보관 ─────────────────────────────────────────────────────────────────────
def _write_json(path: Path, data: Any) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def save_store(sdk, lib_id: str, store: Dict[str, Any]) -> None:
    path = store_path(sdk, lib_id)
    _write_json(path, store)
    with _cache_lock:
        _store_cache.pop(str(path), None)


def load_store(sdk, lib_id: Optional[str]) -> Optional[Dict[str, Any]]:
    if not lib_id:
        return None
    path = store_path(sdk, lib_id)
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return None
    with _cache_lock:
        hit = _store_cache.get(str(path))
        if hit and hit[0] == mtime:
            return hit[1]
    try:
        store = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        sdk.logger.warning("보관한 분석 결과를 읽지 못했습니다: %s", e)
        return None
    if not isinstance(store, dict) or store.get("version") != STORE_VERSION or store.get("library_id") != lib_id:
        return None
    with _cache_lock:
        _store_cache[str(path)] = (mtime, store)
    return store


def load_hidden(sdk, lib_id: Optional[str]) -> List[Dict[str, str]]:
    """숨긴 구절: [{key, text, at}] — key 는 구절의 압축 열쇠 앞머리."""
    if not lib_id:
        return []
    try:
        data = json.loads(hidden_path(sdk, lib_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return [h for h in data if isinstance(h, dict) and h.get("key")] if isinstance(data, list) else []


def save_hidden(sdk, lib_id: str, hidden: List[Dict[str, str]]) -> None:
    _write_json(hidden_path(sdk, lib_id), hidden)


# ── 보기 ─────────────────────────────────────────────────────────────────────
class View:
    """보관한 분석 결과를 지금 서재(지워지거나 숨긴 글 제외)와 보기 설정에 맞춰 읽는다."""

    def __init__(self, store: Dict[str, Any], papers: Dict[int, Dict[str, Any]], sensitivity: str = "normal",
                 include_refs: bool = False, hidden: Optional[List[Dict[str, str]]] = None):
        self.papers = papers
        self.hidden_keys = [str(h["key"]) for h in (hidden or [])]
        floor = SENSITIVITY.get(sensitivity, SENSITIVITY["normal"])
        self.clusters: List[Dict[str, Any]] = []
        self.hidden_count = 0
        for c in store.get("clusters", []):
            if c["w"] < floor or (c["kind"] == "ref" and not include_refs):
                continue
            occ = [o for o in c["occ"] if o["p"] in papers]
            pids = sorted({o["p"] for o in occ})
            if len(pids) < 2:
                continue
            if self._is_hidden(c):
                self.hidden_count += 1
                continue
            self.clusters.append({**c, "occ": occ, "pids": pids})
        self.by_paper: Dict[int, List[Dict[str, Any]]] = {}
        for c in self.clusters:
            for pid in c["pids"]:
                self.by_paper.setdefault(pid, []).append(c)
        self.twins = [t for t in store.get("twins", []) if t["a"] in papers and t["b"] in papers]
        self._authors: Dict[int, set] = {}

    def _is_hidden(self, c: Dict[str, Any]) -> bool:
        key = c.get("key") or ""
        return any(h in key or key in h for h in self.hidden_keys) if key else False

    # 조각
    def brief(self, pid: int) -> Dict[str, Any]:
        p = self.papers[pid]
        year = str(p.get("year") or "").strip()
        return {
            "id": pid,
            "title": engine.squeeze(str(p.get("title") or "")) or "(제목 없음)",
            "authors": str(p.get("authors") or "").strip(),
            "year": year,
            "journal": str(p.get("journal") or p.get("publisher") or "").strip(),
        }

    def _label(self, pid: int, page: int) -> int:
        from backend.services.fulltext_service import logical_page
        return logical_page(self.papers[pid], page)

    def _same_author(self, a: int, b: int) -> bool:
        for pid in (a, b):
            if pid not in self._authors:
                self._authors[pid] = engine.author_names(self.papers[pid].get("authors"))
        return bool(self._authors[a] & self._authors[b])

    def _year_key(self, pid: int) -> Tuple[int, str]:
        b = self.brief(pid)
        digits = "".join(ch for ch in b["year"] if ch.isdigit())[:4]
        return (int(digits) if len(digits) == 4 else 9999, b["title"])

    def _occ(self, o: Dict[str, Any]) -> Dict[str, Any]:
        return {"paper_id": o["p"], "page": o["pg"], "label": self._label(o["p"], o["pg"]),
                "pre": o.get("pre", ""), "hit": o.get("hit", ""), "post": o.get("post", ""), "find": o.get("find", "")}

    def _summary(self, c: Dict[str, Any]) -> Dict[str, Any]:
        return {"id": c["id"], "kind": c["kind"], "han": bool(c.get("han")), "varied": bool(c.get("var")),
                "weight": c["w"], "text": c["text"], "paper_count": len(c["pids"])}

    @staticmethod
    def _inside(o: Dict[str, Any], host: Dict[str, Any]) -> bool:
        """같은 쪽에서 o 의 범위가 host 범위 안에 (8할 넘게) 들어 있는가."""
        if o["pg"] != host["pg"] or "s" not in o or "s" not in host:
            return False
        overlap = min(o["e"], host["e"]) - max(o["s"], host["s"])
        return overlap * 10 >= (o["e"] - o["s"]) * 8

    # 화면
    def paper(self, pid: int) -> Dict[str, Any]:
        """이 글에 실린 겹친 구절(쪽 차례)과, 구절을 함께 실은 글(많이 겹치는 차례)."""
        # 이 글 안에서 긴 구절부터 놓고, 그 속에 든 짧은 토막(다른 글이 일부만 실은 것)은 긴 구절 아래로 모은다
        twin_ids = {t["b"] if t["a"] == pid else t["a"] for t in self.twins if pid in (t["a"], t["b"])}
        mine_of = {c["id"]: [o for o in c["occ"] if o["p"] == pid] for c in self.by_paper.get(pid, [])}
        order = sorted(self.by_paper.get(pid, []),
                       key=lambda c: -max((o.get("e", 0) - o.get("s", 0)) for o in mine_of[c["id"]]))
        kept: List[Dict[str, Any]] = []
        for c in order:
            others: Dict[int, List[Dict[str, Any]]] = {}
            for o in c["occ"]:
                if o["p"] != pid and o["p"] not in twin_ids:
                    others.setdefault(o["p"], []).append(o)
            if not others:
                continue
            host = None
            for k in kept:
                if k["c"]["kind"] == c["kind"] and all(
                        any(self._inside(o, ko) for ko in mine_of[k["c"]["id"]]) for o in mine_of[c["id"]]):
                    host = k
                    break
            if host is None:
                kept.append({"c": c, "others": others, "partial": {}})
            else:
                for other, occs in others.items():
                    if other not in host["others"]:
                        host["partial"].setdefault(other, []).extend(occs)

        passages = []
        partners: Dict[int, Dict[str, int]] = {}
        for k in kept:
            c = k["c"]
            rows = []
            for part, table in ((False, k["others"]), (True, k["partial"])):
                for other, occs in sorted(table.items(), key=lambda kv: self._year_key(kv[0])):
                    slot = partners.setdefault(other, {"count": 0, "weight": 0})
                    slot["count"] += 1
                    slot["weight"] += c["w"]
                    seen_pages: Dict[int, Dict[str, Any]] = {}
                    for o in occs:
                        seen_pages.setdefault(o["pg"], {"page": o["pg"], "label": self._label(other, o["pg"]),
                                                        "find": o.get("find", "")})
                    rows.append({"paper": self.brief(other), "same_author": self._same_author(pid, other),
                                 "partial": part, "pages": sorted(seen_pages.values(), key=lambda x: x["page"])})
            passages.append({**self._summary(c), "paper_count": len(rows) + 1,
                             "mine": [self._occ(o) for o in mine_of[c["id"]]], "others": rows})
        passages.sort(key=lambda x: (x["mine"][0]["page"] if x["mine"] else 0, -x["weight"]))
        ranked = sorted(partners.items(), key=lambda kv: (-kv[1]["count"], -kv[1]["weight"], self._year_key(kv[0])))
        twins = [self.brief(t["b"] if t["a"] == pid else t["a"]) for t in self.twins if pid in (t["a"], t["b"])]
        return {
            "paper": self.brief(pid),
            "passages": passages,
            "partners": [{"paper": self.brief(o), "count": v["count"], "same_author": self._same_author(pid, o)}
                         for o, v in ranked],
            "twins": twins,
        }

    def pair(self, a: int, b: int) -> Dict[str, Any]:
        """두 글이 함께 실은 구절 — 두 글의 자리를 나란히."""
        rows = []
        for c in self.by_paper.get(a, []):
            if b not in c["pids"]:
                continue
            rows.append({**self._summary(c),
                         "a": [self._occ(o) for o in c["occ"] if o["p"] == a],
                         "b": [self._occ(o) for o in c["occ"] if o["p"] == b]})
        rows.sort(key=lambda x: (x["a"][0]["page"] if x["a"] else 0, -x["weight"]))
        return {"a": self.brief(a), "b": self.brief(b), "same_author": self._same_author(a, b), "passages": rows}

    def cluster(self, cid: str) -> Optional[Dict[str, Any]]:
        for c in self.clusters:
            if c["id"] == cid:
                groups: Dict[int, List[Dict[str, Any]]] = {}
                for o in c["occ"]:
                    groups.setdefault(o["p"], []).append(self._occ(o))
                return {**self._summary(c),
                        "papers": [{"paper": self.brief(pid), "occurrences": occs}
                                   for pid, occs in sorted(groups.items(), key=lambda kv: self._year_key(kv[0]))]}
        return None

    def overview(self, top: int = 20) -> Dict[str, Any]:
        texts = [c for c in self.clusters if c["kind"] == "text"]
        pairs: Dict[Tuple[int, int], Dict[str, int]] = {}
        for c in self.clusters:
            ps = c["pids"]
            if len(ps) > 12:
                continue    # 아주 널리 실린 구절은 글 짝을 가리는 데 쓰지 않는다
            for i, a in enumerate(ps):
                for b in ps[i + 1:]:
                    slot = pairs.setdefault((a, b), {"count": 0, "weight": 0})
                    slot["count"] += 1
                    slot["weight"] += c["w"]
        top_pairs = sorted(pairs.items(), key=lambda kv: (-kv[1]["count"], -kv[1]["weight"]))[:top]
        linked = {pid for c in self.clusters for pid in c["pids"]}
        shown = self.clusters[:top]
        return {
            "passages": len(texts),
            "references": len(self.clusters) - len(texts),
            "linked_papers": len(linked),
            "hidden": self.hidden_count,
            "wide": [{**self._summary(c),
                      "papers": [self.brief(pid) for pid in sorted(c["pids"], key=self._year_key)[:6]]} for c in shown],
            "more": max(0, len(self.clusters) - len(shown)),
            "pairs": [{"a": self.brief(a), "b": self.brief(b), "count": v["count"],
                       "same_author": self._same_author(a, b)} for (a, b), v in top_pairs],
            "twins": [{"a": self.brief(t["a"]), "b": self.brief(t["b"]), "ratio": t.get("ratio", 0)} for t in self.twins],
        }

    def export_rows(self) -> List[Dict[str, Any]]:
        rows = []
        for n, c in enumerate(self.clusters, 1):
            for o in c["occ"]:
                b = self.brief(o["p"])
                rows.append({
                    "passage_no": n, "passage_id": c["id"], "kind": "서지" if c["kind"] == "ref" else "구절",
                    "papers": len(c["pids"]), "paper_id": b["id"], "title": b["title"], "authors": b["authors"],
                    "year": b["year"], "page": self._label(o["p"], o["pg"]), "text": o.get("hit", ""),
                })
        return rows
