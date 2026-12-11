"""
겹쳐 읽기 (CrossRead) — 글자 맞추기 순수 함수. DB·파일을 읽지 않는다(단위 테스트 대상).

생각
- 같은 사료·같은 원문을 인용한 글은 본문에 '똑같은 글자 줄'을 품고 있다.
  그래서 서로 다른 두 글의 본문에 같은 글자 줄이 길게 겹치면 "두 글이 같은 구절을 실었다"고 본다.
- 글은 '낱말 줄'로 바꿔 맞춘다. 한글·한자·가나는 한 글자가 한 낱말, 라틴 글자·숫자는 이어진 한 덩이가 한 낱말.
  띄어쓰기·문장 부호·줄바꿈·대소문자·한자 이체자(國 = 国)는 지워진다.
- 낱말 하나를 글자 하나로 바꿔 두면(라틴 낱말 → 사용자 영역 글자) 줄 전체가 문자열 하나가 되어
  잘라 내기·견주기를 빠르게 할 수 있다.
- 찾는 차례: ① 6낱말 조각에서 지문(창 4칸마다 가장 작은 해시)을 뽑는다 — 9낱말 넘게 겹치면 지문이 반드시 하나는 겹친다.
  ② 지문이 겹친 자리에서 앞뒤로 넓혀 실제로 겹친 범위를 구한다. 한두 낱말 다른 곳(오식·판본 차이·각주 번호)은 건너뛴다.
- 무게: 한자 10 · 한글/가나 5 · 라틴 낱말 8 · 숫자 2. 무게 100 = 한문 10자 = 한글 20자 = 영어 13낱말쯤.
"""

import re
import unicodedata
import zlib
from typing import Dict, Iterable, List, Optional, Set, Tuple

from backend.fulltext_normalizer import fold_variants

K = 6            # 지문 조각 길이(낱말)
W = 4            # 지문을 고르는 창 — K + W - 1 = 9낱말 넘게 겹치면 반드시 잡힌다
ANCHOR = 4       # 다른 곳을 건너뛴 뒤 다시 이만큼은 똑같아야 이어 붙인다
BRIDGES = ((1, 1), (0, 1), (1, 0), (2, 2), (1, 2), (2, 1), (0, 2), (2, 0))   # (이쪽, 저쪽)에서 건너뛸 낱말 수

W_HAN, W_WIDE, W_WORD, W_NUM = 10, 5, 8, 2
RICH_HAN = 3     # 조각에 한자가 이만큼 들면 '한문 조각' — 하나만 겹쳐도 살펴본다

WORD_BASE = 0xF0000      # 라틴 낱말을 옮겨 적는 사용자 영역
NUM_BASE = 0x100000      # 숫자 낱말
_BUCKETS = 0xFFF0

HEADER_EDGE = 40         # 쪽의 처음·끝 이만큼 안에 되풀이되는 조각은 쪽머리·쪽꼬리로 본다
HEADER_PAGES = 3

_NONWORD = re.compile(r"[\W_]+")
_NARROW = re.compile(r"[^\W_\u1100-\u1DFF\u2000-\U0010FFFF]+")
_TOKEN = re.compile(r"[^\W_\u1100-\u1DFF\u2000-\U0010FFFF]+|[^\W_]")
_HAN = re.compile(r"[⺀-⿟㐀-䶿一-鿿豈-﫿\U00020000-\U0003ffff]")
_WORDCH = re.compile(r"[\U000F0000-\U000FFFFF]")
_NUMCH = re.compile(r"[\U00100000-\U0010FFFF]")
_WS = re.compile(r"\s+")
_YEAR = re.compile(r"(?<!\d)(?:1[89]\d\d|20\d\d)(?!\d)")
_REF_MARK = re.compile(
    r"[『』「」《》〈〉ꡔꡕ뺷뺸\U000F0854\U000F0855]|\bpp?\.|\bvol\.|\bno\.|\beds?\.|쪽|학회|學會|学会|연구소|硏究所|研究所|연구원|논문집?|論文|"
    r"학보|學報|논총|論叢|journal|proceedings|review|제\s*\d+\s*(?:권|집|호)|\d+\s*권\s*\d+\s*호",
    re.IGNORECASE,
)
_REF_STRONG = re.compile(
    r"학위|學位|学位|출판|出版|앞의\s*(?:글|책|논문)|上揭|前揭|書店|書房|文庫|문고|譯註|역주|\bpress\b|university|\bibid\b|op\.\s*cit|"
    r"\bdoi\s*:|https?://(?:dx\.)?doi\.org/|https?://arxiv\.org/|\barxiv\s*:\s*\d{4}\.\d{4,5}|\b(?:isbn|issn)\b",
    re.IGNORECASE,
)
_REF_SEP = re.compile(r"[,，、.:;]")
_REF_JOIN = re.compile(r"[,，]\s*[「『《〈ꡔ뺷\U000F0854]|[」』》〉ꡕ뺸\U000F0855]\s*[,，]?\s*[「『《〈ꡔ뺷\U000F0854]")
_REF_HOUSE = re.compile(r"[一-鿿](?:閣|書院|文館)(?=$|[\s,.;)」』])")     # OO閣 · OO書院 · OO文館 같은 출판사
_REF_STUDY = re.compile(r"硏究|研究|연구|史學|사학|論叢|논총|學報|학보|考察|고찰|檢討|검토|課題|과제|試論|시론|文化|문화")
_REF_PAREN_YEAR = re.compile(r"\(\s*(?:1[89]\d\d|20\d\d)[a-z]?\s*\)\s*[.,:]?")
_REF_VOL_ISSUE = re.compile(r"(?<!\d)\d{1,3}\s*\(\s*\d{1,3}(?:\s*[-–~]\s*\d{1,3})?\s*\)")
_REF_PAGE_RANGE = re.compile(r"(?:^|[\s,:;.(])(?:pp?\.\s*)?\d{1,4}\s*[-–~]\s*\d{1,4}(?=$|[\s.,;)\]])", re.IGNORECASE)
_REF_ET_AL = re.compile(r"\bet\s+al\.", re.IGNORECASE)
_REF_SIGNAL_ALL = re.compile(
    r"\(\s*(?:1[89]\d\d|20\d\d)[a-z]?\s*\)|"
    r"(?<!\d)\d{1,3}\s*\(\s*\d{1,3}(?:\s*[-–~]\s*\d{1,3})?\s*\)|"
    r"(?:^|[\s,:;.(])(?:pp?\.\s*)?\d{1,4}\s*[-–~]\s*\d{1,4}(?=$|[\s.,;)\]])|"
    r"[『』「」《》〈〉]|\bpp?\.|\bvol\.|\bno\.|\bet\s+al\.|\bdoi\s*:|"
    r"쪽|학회|學會|출판|出版|논문|論文|학보|學報|논총|論叢|journal|proceedings|press|university",
    re.IGNORECASE,
)

# 참고문헌 구역(섹션) 제목 감지 — 단독 줄 제목만 허용(본문 문장 속 '참고문헌에서 보듯이' 오탐 방지)
_SEC_LINE_DECO = re.compile(r"^[\s\[\(【<〈《■□◆◇▶▷●○•·*\-–—]*(?:(?:[IVXⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+|\d{1,2})\s*[.)．]?\s*)?")
_SEC_LINE_TAIL = re.compile(r"[\s\]\)】>〉》:：\-–—*•·]+$")
_REF_SEC_HEADINGS = frozenset({
    "참고문헌", "인용문헌", "참고자료", "참고서적", "참고문헌목록", "참고문헌및자료", "인용및참고문헌",
    "參考文獻", "参考文献", "引用文獻", "引用文献", "參考資料", "参考資料",
    "references", "bibliography", "workscited", "citedworks", "literaturecited", "referencelist", "selectedbibliography",
})
_POST_REF_SEC_HEADINGS = frozenset({
    "국문초록", "국문요약", "영문초록", "초록", "요약", "부록", "附錄", "별첨", "저자소개", "필자소개",
    "abstract", "summary", "appendix", "appendices", "acknowledgments", "acknowledgements", "authorbiography",
})
REF_MAX_WEIGHT = 500    # 이보다 긴 글은 서지 사항이 섞여 있어도 구절로 본다(단, 참고문헌 구역·다항목 서지 뭉텅이는 예외)

_word_cache: Dict[str, str] = {}


def _word_char(word: str) -> str:
    """라틴 낱말·숫자 한 덩이를 글자 하나로 옮긴다(대소문자·발음 부호는 지운다)."""
    c = _word_cache.get(word)
    if c is None:
        norm = word.casefold()
        if not norm.isascii():
            norm = "".join(ch for ch in unicodedata.normalize("NFD", norm) if not unicodedata.combining(ch)) or norm
        base = NUM_BASE if norm.isdigit() else WORD_BASE
        c = chr(base + zlib.crc32(norm.encode("utf-8")) % _BUCKETS)
        if len(_word_cache) > 300000:
            _word_cache.clear()
        _word_cache[word] = c
    return c


def encode(text: str) -> str:
    """원문을 낱말 줄(낱말 하나 = 글자 하나)로 바꾼다. 자리 정보가 필요 없을 때 쓰는 빠른 길."""
    t = _NONWORD.sub(" ", fold_variants(text or ""))
    return _NARROW.sub(lambda m: _word_char(m.group()), t).replace(" ", "")


def token_spans(text: str) -> List[Tuple[int, int]]:
    """encode() 가 만든 낱말 줄의 낱말마다 원문에서의 (시작, 끝) 자리. 낱말 수는 encode() 와 같다."""
    return [m.span() for m in _TOKEN.finditer(fold_variants(text or ""))]


def weight(enc: str) -> int:
    han = len(_HAN.findall(enc))
    words = len(_WORDCH.findall(enc))
    nums = len(_NUMCH.findall(enc))
    return han * W_HAN + words * W_WORD + nums * W_NUM + (len(enc) - han - words - nums) * W_WIDE


def han_count(enc: str) -> int:
    return len(_HAN.findall(enc))


def fingerprints(enc: str) -> List[Tuple[int, int, bool]]:
    """낱말 줄에서 지문을 뽑는다: (자리, 해시, 한문 조각인지). 창 W 칸마다 가장 작은 해시 하나."""
    n = len(enc) - K + 1
    if n <= 0:
        return []
    hs = [zlib.crc32(enc[i:i + K].encode("utf-8")) for i in range(n)]
    picked: List[int] = []
    if n <= W:
        picked.append(hs.index(min(hs)))
    else:
        last = -1
        for i in range(n - W + 1):
            win = hs[i:i + W]
            j = i + win.index(min(win))
            if j != last:
                picked.append(j)
                last = j
    return [(j, hs[j], len(_HAN.findall(enc[j:j + K])) >= RICH_HAN) for j in picked]


def running_headers(pages: Iterable[Tuple[int, List[Tuple[int, int, bool]]]]) -> Set[int]:
    """쪽머리·쪽꼬리(학술지 이름·글 제목처럼 쪽마다 되풀이되는 줄)의 지문.
    pages: (그 쪽의 낱말 수, 지문들). 세 쪽 넘게, 쪽의 처음·끝 가까이에 나오는 지문을 고른다."""
    seen: Dict[int, int] = {}
    for length, fps in pages:
        edge: Set[int] = set()
        for pos, h, _rich in fps:
            if pos < HEADER_EDGE or pos >= length - HEADER_EDGE - K:
                edge.add(h)
        for h in edge:
            seen[h] = seen.get(h, 0) + 1
    return {h for h, n in seen.items() if n >= HEADER_PAGES}


def _fwd(sa: str, a: int, sb: str, b: int) -> int:
    n = min(len(sa) - a, len(sb) - b)
    i = 0
    while i < n:
        step = min(32, n - i)
        if sa[a + i:a + i + step] == sb[b + i:b + i + step]:
            i += step
            continue
        while sa[a + i] == sb[b + i]:
            i += 1
        break
    return i


def _back(sa: str, a: int, sb: str, b: int) -> int:
    n = min(a, b)
    i = 0
    while i < n:
        step = min(32, n - i)
        if sa[a - i - step:a - i] == sb[b - i - step:b - i]:
            i += step
            continue
        while sa[a - i - 1] == sb[b - i - 1]:
            i += 1
        break
    return i


def extend(sa: str, sb: str, ia: int, ib: int) -> Optional[Tuple[int, int, int, int, int, int]]:
    """지문이 겹친 자리(ia, ib)에서 앞뒤로 넓힌다 → (a0, a1, b0, b1, 무게, 건너뛴 곳 수). 조각이 실제로 다르면 None.
    무게는 똑같은 낱말만 센다."""
    if sa[ia:ia + K] != sb[ib:ib + K] or len(sa) - ia < K:
        return None
    a0, b0, a1, b1 = ia, ib, ia + K, ib + K
    w = weight(sa[a0:a1])
    gaps = 0
    while True:
        n = _fwd(sa, a1, sb, b1)
        if n:
            w += weight(sa[a1:a1 + n])
            a1 += n
            b1 += n
        for da, db in BRIDGES:
            x, y = a1 + da, b1 + db
            seg = sa[x:x + ANCHOR]
            if len(seg) == ANCHOR and seg == sb[y:y + ANCHOR]:
                a1, b1 = x, y
                gaps += 1
                break
        else:
            break
    while True:
        n = _back(sa, a0, sb, b0)
        if n:
            w += weight(sa[a0 - n:a0])
            a0 -= n
            b0 -= n
        for da, db in BRIDGES:
            x, y = a0 - da, b0 - db
            if x >= ANCHOR and y >= ANCHOR and sa[x - ANCHOR:x] == sb[y - ANCHOR:y]:
                a0, b0 = x, y
                gaps += 1
                break
        else:
            break
    return a0, a1, b0, b1, w, gaps


def _heading_key(line: str) -> str:
    """단독 제목 줄에서 번호·장식·공백을 벗겨 정규화된 열쇠를 돌려준다. 제목 같지 않으면 빈 문자열."""
    s = (line or "").strip()
    if not s or len(s) > 48:
        return ""
    # 목차 점선(참고문헌 ...... 24)이나 끝에 쪽수가 붙은 줄은 목차이므로 제외
    if re.search(r"[.·…]{3,}|\d+\s*$", s):
        return ""
    s = _SEC_LINE_DECO.sub("", s)
    s = _SEC_LINE_TAIL.sub("", s)
    return re.sub(r"\s+", "", s).casefold()


def find_reference_spans(pages: List[Tuple[int, str]]) -> Dict[int, Tuple[int, int]]:
    """논문 전체 쪽 목록 [(page_no, raw_text), ...]에서 참고문헌(References/Bibliography) 구역의
    쪽별 문자 범위 {page_no: (start_char, end_char)}를 찾아 돌려준다.

    - 다쪽 문서의 첫 쪽(목차 가능성)은 시작 후보에서 제외한다.
    - 참고문헌 뒤에 국문초록·Abstract·부록 같은 후속 비서지 섹션이 나오면 구역을 닫는다."""
    ordered = sorted(pages, key=lambda x: x[0])
    total = len(ordered)
    if not total:
        return {}
    # 다쪽 논문에서는 목차 오탐을 피하기 위해 앞쪽(초반 40% 미만)의 참고문헌 줄은 무시한다.
    min_start_idx = 0 if total <= 1 else (1 if total <= 3 else max(1, int(total * 0.4)))

    spans: Dict[int, Tuple[int, int]] = {}
    in_ref = False
    for idx, (page_no, text) in enumerate(ordered):
        if not text:
            continue
        pos = 0
        ref_start: Optional[int] = 0 if in_ref else None
        ref_end: Optional[int] = None
        for raw_line in text.splitlines(keepends=True):
            key = _heading_key(raw_line)
            if not in_ref:
                if idx >= min_start_idx and key in _REF_SEC_HEADINGS:
                    # 1쪽짜리 문서에서는 맨 첫 줄 제목이 아닌 본문 뒤쪽(20자 이후)에 나올 때만 인정
                    if total > 1 or pos >= 20:
                        in_ref = True
                        ref_start = pos
                        ref_end = None
            else:
                if key in _POST_REF_SEC_HEADINGS:
                    in_ref = False
                    ref_end = pos
                    break
            pos += len(raw_line)
        if ref_start is not None:
            end_val = ref_end if ref_end is not None else len(text)
            if end_val > ref_start:
                spans[page_no] = (ref_start, end_val)
    return spans


def in_reference_zone(ref_spans: Optional[Dict[int, Tuple[int, int]]], page_no: int, r0: int, r1: int) -> bool:
    """원문 범위 [r0, r1)이 해당 쪽의 참고문헌 구역 안에 절반 이상 들어 있는가."""
    if not ref_spans:
        return False
    zone = ref_spans.get(page_no)
    if not zone:
        return False
    z0, z1 = zone
    overlap = min(r1, z1) - max(r0, z0)
    return overlap > 0 and overlap * 2 >= max(1, r1 - r0)


def same_line_context(text: str, start: int, end: int, side: int = 80) -> str:
    """[start, end)가 놓인 같은 줄의 앞뒤 문맥(개행 넘지 않음)을 돌려준다."""
    lo = text.rfind("\n", max(0, start - side), start)
    s0 = (lo + 1) if lo >= 0 else max(0, start - side)
    hi = text.find("\n", end, min(len(text), end + side))
    s1 = hi if hi >= 0 else min(len(text), end + side)
    return text[s0:s1]


def looks_like_reference(raw: str, line_ctx: str = "") -> bool:
    """겹친 글이 서지 사항(각주·참고문헌의 한 줄)으로 보이는가.
    - 학위·출판·DOI·앞의 글 같은 서지에만 쓰는 말이 들었거나, '저자, 「제목」' · '「제목」, 『책』' 꼴이거나
    - APA/KCI 서지 표지('(2023).', '12(3)', '112-140', 'et al.')가 연도·구분자와 함께 들었거나
    - 발행 연도와 함께 책·글 표지(『』「」 · 쪽 · 학회 …)나 쉼표로 끊은 나열이 들었거나
    - 조각이 같은 줄에서 서지 괄호/연도 문맥에 바로 감싸여 있을 때."""
    if _REF_STRONG.search(raw) or _REF_JOIN.search(raw) or _REF_HOUSE.search(raw):
        return True
    marked = bool(_REF_MARK.search(raw))
    seps = len(_REF_SEP.findall(raw))
    has_vol_issue = bool(_REF_VOL_ISSUE.search(raw))
    has_page_range = bool(_REF_PAGE_RANGE.search(raw))
    has_paren_year = bool(_REF_PAREN_YEAR.search(raw))
    has_et_al = bool(_REF_ET_AL.search(raw))
    if has_paren_year and (marked or has_vol_issue or has_page_range or has_et_al or seps >= 2):
        return True
    if _YEAR.search(raw):
        return marked or has_vol_issue or has_page_range or has_et_al or seps >= 2
    if (has_vol_issue and has_page_range) or (has_et_al and seps >= 2):
        return True
    if bool(_REF_STUDY.search(raw)) and any(ch.isdigit() for ch in raw) and (marked or seps >= 1):
        return True
    # 조각 자체는 논문 제목만 잘려 나왔더라도, 같은 줄 문맥이 명확한 각주/서지 줄이면 서지로 본다
    if line_ctx and line_ctx != raw and len(line_ctx) <= 260:
        if _REF_STRONG.search(line_ctx) or _REF_JOIN.search(line_ctx):
            return True
        ctx_year = bool(_YEAR.search(line_ctx))
        if ctx_year and (bool(_REF_VOL_ISSUE.search(line_ctx)) or bool(_REF_PAGE_RANGE.search(line_ctx))
                         or bool(_REF_PAREN_YEAR.search(line_ctx)) or bool(_REF_ET_AL.search(line_ctx))):
            return True
    return False


def looks_like_reference_block(raw: str) -> bool:
    """REF_MAX_WEIGHT를 넘는 긴 덩어리라도 참고문헌 여러 항목이 연달아 겹친 목록이면 True."""
    years = _YEAR.findall(raw)
    if len(years) < 2:
        return False
    signals = _REF_SIGNAL_ALL.findall(raw)
    if len(signals) >= 2:
        return True
    return len(years) >= 3 and len(_REF_SEP.findall(raw)) >= 6


def compact_key(text: str) -> str:
    """글자·숫자만 남기고 이체자·대소문자를 접은 열쇠 — 제목 견주기와 '숨긴 구절' 맞추기에 쓴다."""
    t = fold_variants(unicodedata.normalize("NFKC", text or "")).casefold()
    return "".join(ch for ch in t if ch.isalnum())


def squeeze(text: str) -> str:
    return _WS.sub(" ", text or "").strip()


def snippet(text: str, start: int, end: int, side: int = 60, max_hit: int = 600) -> Dict[str, str]:
    """원문의 [start, end) 를 앞뒤 글과 함께 보기 글로."""
    s0 = max(0, start - side)
    s1 = min(len(text), end + side)
    hit = _WS.sub(" ", text[start:end])
    if len(hit) > max_hit:
        hit = hit[:max_hit].rstrip() + " …"
    return {
        "pre": ("… " if s0 > 0 else "") + _WS.sub(" ", text[s0:start]).lstrip(),
        "hit": hit,
        "post": _WS.sub(" ", text[end:s1]).rstrip() + (" …" if s1 < len(text) else ""),
    }


def find_text(raw_hit: str) -> str:
    """리더에서 그 자리를 찾을 짧은 말: 구절의 첫 줄에서 앞 12자쯤."""
    for line in (raw_hit or "").splitlines():
        line = line.strip()
        if len(line) >= 4:
            return line[:14].strip()
    return squeeze(raw_hit)[:14]


def author_names(raw: str) -> Set[str]:
    """저자 칸을 이름 열쇠로 — 같은 사람이 쓴 글인지 견줄 때 쓴다. ';' 가 있으면 그것으로만 나눈다('Hong, Gil-dong')."""
    out: Set[str] = set()
    text = str(raw or "")
    for part in (re.split(r"[;；]", text) if re.search(r"[;；]", text) else re.split(r"[,，、·&]", text)):
        key = compact_key(re.sub(r"[(（\[［][^)）\]］]*[)）\]］]", " ", part))
        if len(key) >= 2:
            out.add(key)
    return out
