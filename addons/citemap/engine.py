"""
인용 지도 (CiteMap) — 글자 맞추기 순수 함수. DB·파일을 읽지 않는다(단위 테스트 대상).

생각
- 인용은 각주·참고문헌 어디에 어떤 양식으로 적든 '인용한 글의 제목'이 들어간다.
  그래서 서재 논문 A 의 제목이 다른 논문 B 의 본문에 나오면 "B 가 A 를 인용했다"고 본다.
- 제목은 띄어쓰기·문장 부호·줄바꿈·한자 이체자·대소문자를 모두 지운 '압축 열쇠'로 맞춘다
  (「문집 간행 연구」 = 문집간행연구 = 文集刊行硏究 ↔ 文集刊行研究).
- 제목 둘레에 저자 이름이나 발행 연도가 함께 나오는지로 믿을 만한 정도(level)를 매긴다.
    3 = 저자가 함께 나옴(확실) · 2 = 연도만 함께 나옴 · 1 = 제목만
"""

import re
import unicodedata
from typing import Any, Dict, List, Optional, Tuple

from backend.fulltext_normalizer import SEP, fold_index_text, fold_variants, normalize_index_text

LEVEL_AUTHOR = 3
LEVEL_YEAR = 2
LEVEL_TITLE = 1

# 제목 무게: 한·중·일 글자는 2, 그 밖의 글자·숫자는 1.
MIN_WEIGHT = 6          # 이보다 가벼운 제목(한글 2자 등)은 아예 찾지 않는다
SOLO_WEIGHT = 12        # 이 이상이면 제목만으로도 인용 후보(한글 6자·라틴 12자). 그 아래는 저자가 함께 나와야 한다
WINDOW_BEFORE = 150     # 제목 앞뒤로 저자·연도를 찾는 범위 (압축 열쇠 글자 수)
WINDOW_AFTER = 200
SNIPPET_SIDE = 70       # 보기 글 앞뒤 길이 (원문 글자 수)

_UNKNOWN = {"unknown", "untitled", "제목 미상", "저자 미상", "미상", "무제", "-", "none", "null"}
_SUBTITLE_SPLIT = re.compile(r"\s*[:：—–―]\s*|\s+-\s+")
_NAME_SPLIT_LOOSE = re.compile(r"[;；,，、·]")
_NAME_SPLIT_STRICT = re.compile(r"[;；]")
_PAREN = re.compile(r"[(（\[［][^)）\]］]*[)）\]］]")
_WS = re.compile(r"\s+")
_YEAR = re.compile(r"(1[5-9]\d{2}|20\d{2}|21\d{2})")
_TOKEN_SPLIT = re.compile(rf"[{SEP}\s]+")


def _is_wide(ch: str) -> bool:
    """한글·한자·가나 등 한 글자가 한 낱말 구실을 하는 글자."""
    return unicodedata.east_asian_width(ch) in ("W", "F")


def _strip_latin_diacritics(text: str) -> str:
    out: List[str] = []
    for ch in text:
        if not _is_wide(ch) and ord(ch) >= 0xC0:
            ch = "".join(c for c in unicodedata.normalize("NFD", ch) if not unicodedata.combining(c)) or ch
        out.append(ch)
    return "".join(out)


def compact(text: str) -> Tuple[str, List[int]]:
    """글자·숫자만 남긴 압축 열쇠와, 열쇠의 각 글자가 원문 어디에서 왔는지(pos)를 돌려준다.

    NFKC 는 글자 수를 바꿀 수 있어 여기서 하지 않는다 — 색인 원문(page_text)은 이미 NFKC 이고,
    제목은 부르는 쪽에서 title_key() 로 먼저 정규화한다.
    """
    key: List[str] = []
    pos: List[int] = []
    for i, ch in enumerate(text or ""):
        if not ch.isalnum():
            continue
        if not _is_wide(ch) and ord(ch) >= 0xC0:
            # 라틴 글자의 발음 부호는 뗀다(É = E, ṣ = s) — 본문 색인(remove_diacritics)과 같은 기준.
            ch = "".join(c for c in unicodedata.normalize("NFD", ch) if not unicodedata.combining(c)) or ch
        for c in fold_variants(ch).casefold():
            key.append(c)
            pos.append(i)
    return "".join(key), pos


def title_key(title: str) -> str:
    return compact(unicodedata.normalize("NFKC", title or ""))[0]


def weight(key: str) -> int:
    return sum(2 if _is_wide(c) else 1 for c in key)


def clean_title(raw: Any) -> str:
    t = _WS.sub(" ", str(raw or "")).strip()
    return "" if t.casefold() in _UNKNOWN else t


def main_title(title: str) -> str:
    """부제를 뗀 주제목. 주제목이 제목만으로 찾을 만큼 길 때만 돌려준다(아니면 빈 문자열)."""
    parts = _SUBTITLE_SPLIT.split(title or "", maxsplit=1)
    if len(parts) < 2:
        return ""
    head = parts[0].strip()
    return head if weight(title_key(head)) >= SOLO_WEIGHT else ""


def title_phrase(title: str) -> Optional[str]:
    """제목을 본문 색인(FTS5)의 구문 질의로 바꾼다 — 색인과 같은 정규화·이체자 접기를 거친다."""
    norm = fold_index_text(normalize_index_text(title)).replace('"', " ")
    tokens = [t for t in _TOKEN_SPLIT.split(norm) if t and any(c.isalnum() for c in t)]
    if not tokens:
        return None
    return '"' + " ".join(tokens) + '"'


def clean_year(raw: Any) -> str:
    m = _YEAR.search(str(raw or ""))
    return m.group(1) if m else ""


def author_keys(raw: Any) -> Dict[str, List[str]]:
    """저자 칸에서 본문과 맞춰 볼 이름을 뽑는다.

    - 한·중·일 이름: 이름 전체의 압축 열쇠 (김철수, 金哲洙)
    - 라틴 이름: 성 — 'Hong, Gil-dong' 은 쉼표 앞, 'John Doe' 는 마지막 낱말
    """
    text = unicodedata.normalize("NFKC", str(raw or "")).strip()
    wide: List[str] = []
    latin: List[str] = []
    if not text:
        return {"wide": wide, "latin": latin}
    strict = bool(_NAME_SPLIT_STRICT.search(text))
    parts = _NAME_SPLIT_STRICT.split(text) if strict else _NAME_SPLIT_LOOSE.split(text)
    for part in parts:
        name = _PAREN.sub(" ", part).strip()
        if not name or name.casefold() in _UNKNOWN:
            continue
        if any(_is_wide(c) for c in name):
            k = compact(name)[0]
            if len(k) >= 2 and k not in wide:
                wide.append(k)
            continue
        surname = name.split(",")[0] if "," in name else (name.split() or [""])[-1]
        s = _strip_latin_diacritics(surname.strip(" .")).casefold()
        if len(s) >= 2 and any(c.isalpha() for c in s) and s not in latin:
            latin.append(s)
    return {"wide": wide, "latin": latin}


def find_all(haystack: str, needle: str, pos: Optional[List[int]] = None, limit: int = 20) -> List[int]:
    """압축 열쇠에서 needle 이 나오는 자리들. pos 를 주면 숫자가 잘린 곳은 뺀다
    (제목 '…연구 2' 가 본문 '…연구 2010' 의 앞머리에 걸리는 경우)."""
    out: List[int] = []
    if not needle:
        return out
    n = len(needle)
    i = haystack.find(needle)
    while i >= 0 and len(out) < limit:
        end = i + n
        cut_head = bool(pos) and i > 0 and needle[0].isdigit() and haystack[i - 1].isdigit() and pos[i] == pos[i - 1] + 1
        cut_tail = bool(pos) and end < len(haystack) and needle[-1].isdigit() and haystack[end].isdigit() and pos[end] == pos[end - 1] + 1
        if not (cut_head or cut_tail):
            out.append(i)
        i = haystack.find(needle, end)
    return out


def judge(page_text: str, page_key: str, page_pos: List[int], start: int, length: int,
          authors: Dict[str, List[str]], year: str) -> Dict[str, Any]:
    """본문에서 찾은 제목 한 곳(start: 압축 열쇠 위치)을 살펴 믿을 만한 정도와 보기 글을 만든다."""
    end = start + length
    k0 = max(0, start - WINDOW_BEFORE)
    k1 = min(len(page_key), end + WINDOW_AFTER)
    win_key = page_key[k0:k1]
    r0 = page_pos[k0]
    r1 = page_pos[k1 - 1] + 1
    raw = page_text[r0:r1]

    has_author = any(k in win_key for k in authors.get("wide", ()))
    if not has_author and authors.get("latin"):
        low = _strip_latin_diacritics(raw).casefold()
        has_author = any(re.search(rf"(?<![a-z]){re.escape(s)}(?![a-z])", low) for s in authors["latin"])
    has_year = bool(year and re.search(rf"(?<!\d){re.escape(year)}(?!\d)", raw))

    level = LEVEL_AUTHOR if has_author else (LEVEL_YEAR if has_year else LEVEL_TITLE)

    h0 = page_pos[start]
    h1 = page_pos[end - 1] + 1
    s0 = max(0, h0 - SNIPPET_SIDE)
    s1 = min(len(page_text), h1 + SNIPPET_SIDE)
    pre = _WS.sub(" ", page_text[s0:h0]).lstrip()
    post = _WS.sub(" ", page_text[h1:s1]).rstrip()
    return {
        "level": level,
        "has_year": has_year,
        "snippet": {
            "pre": ("… " if s0 > 0 else "") + pre,
            "hit": _WS.sub(" ", page_text[h0:h1]),
            "post": post + (" …" if s1 < len(page_text) else ""),
        },
    }
