"""
서지정보 수정 플러스 (MetaEditPlus) — 저자 필드 규칙.

본체 `is_valid_author()` 는 새 저자를 '등록할 때' 거르는 문이다. 이미 들어와 버린
오염(본문 문장이 저자 칸에 들어간 경우 등)은 여기서 찾아낸다.
고칠 값은 알 수 없으므로 **위험도 '직접 입력'** 으로 두고, 사용자가 지우거나 고친다.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

from .base import RISK_CHECK, RISK_RISKY, RISK_SAFE, Issue, text

# 저자 하나로 보기 어려운 길이
MAX_AUTHOR_LEN = 35
# 저자 목록이 통째로 비정상일 때의 상한
MAX_AUTHORS_TOTAL = 300

# 문장형 어미 — 저자 이름에 나올 수 없는 꼴
_SENTENCE_END_RE = re.compile(r"(?:다|하며|하여|위하여|하였다|된다|이다|었다)\s*[,.;]?\s*$")
# 본문에 흔한 조사·접속 표현
_PROSE_RE = re.compile(r"(?:그러나|따라서|또한|즉|한편|이러한|그러한|것이다|수 있다)")
# 괄호만 남은 소속 표기: (서울대) · [한국사학회]
_ORG_ONLY_RE = re.compile(r"^\s*[\(\[\{][^\)\]\}]*[\)\]\}]\s*$")
# 저자 사이 구분자
_SPLIT_RE = re.compile(r"\s*[,;，；]\s*")


def split_authors(raw: str) -> List[str]:
    return [a.strip() for a in _SPLIT_RE.split(text(raw)) if a.strip()]


class AuthorSanityRule:
    """저자 칸에 본문 문장·소속·과길이 항목이 섞였는지 찾는다."""

    id = "author.sanity"
    label = "저자 필드 정합성"
    description = "저자 칸에 본문 문장, 소속 기관, 지나치게 긴 항목이 섞였는지 찾습니다."
    fields = ("authors",)
    default_risk = RISK_RISKY
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("authors"))
        if not raw.strip():
            return []

        names = split_authors(raw)
        if not names:
            return []

        problems: List[str] = []
        clean_names: List[str] = []

        for name in names:
            reason = self._why_bad(name)
            if reason:
                problems.append(f"'{name[:20]}' — {reason}")
            else:
                clean_names.append(name)

        if not problems:
            return []

        # 문제가 없는 이름만 남긴 제안값 (모두 문제면 빈 값 → 사용자가 직접 입력)
        suggested = ", ".join(clean_names) if clean_names else ""

        return [
            Issue(
                rule_id=self.id,
                field="authors",
                before=raw,
                after=suggested,
                risk=RISK_RISKY,
                reason="저자로 보기 어려운 항목: " + "; ".join(problems[:3]),
            )
        ]

    @staticmethod
    def _why_bad(name: str) -> str:
        if len(name) > MAX_AUTHOR_LEN:
            return f"{len(name)}자로 너무 깁니다"
        if _ORG_ONLY_RE.match(name):
            return "소속 기관만 있습니다"
        if _SENTENCE_END_RE.search(name):
            return "문장으로 끝납니다"
        if _PROSE_RE.search(name):
            return "본문 문장으로 보입니다"
        if len(name.split()) >= 6:
            return "낱말이 6개 이상입니다"
        return ""


_AUTHOR_PLACEHOLDERS = {
    "unknown", "anonymous", "anon", "n/a", "na", "none", "null",
    "작자미상", "저자미상", "미상", "무명", "-", "--",
}
_TRAILING_PAREN_RE = re.compile(r"\s*[\(\[（]([^\)\]）]{1,40})[\)\]）]\s*$")
_CJK_MIDDLE_DOT_RE = re.compile(r"(?<=[가-힣一-龥])\s*[·ㆍ・/]\s*(?=[가-힣一-龥])")
_SLASH_SEP_RE = re.compile(r"\s*/\s*")


class AuthorFormatRule:
    """저자 칸의 중복·구분자 혼재·소속 괄호·무효 플레이스홀더를 정돈한다."""

    id = "author.format"
    label = "저자 표기 정돈"
    description = "저자 중복, 가운뎃점·전각 구분자 혼재, 이름 뒤 소속/병기 괄호, Unknown 등 무효 표기를 정돈합니다."
    fields = ("authors",)
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("authors"))
        if not raw.strip():
            return []

        # 문장·과길이·소속 단독 항목은 author.sanity 가 전담한다
        if AuthorSanityRule().inspect(paper, ctx):
            return []

        stripped = raw.strip()
        if stripped.lower() in _AUTHOR_PLACEHOLDERS:
            return [
                Issue(
                    rule_id=self.id,
                    field="authors",
                    before=raw,
                    after="",
                    risk=RISK_CHECK,
                    reason="의미 없는 저자 플레이스홀더입니다. 비우거나 실제 저자를 입력해 주세요.",
                )
            ]

        reasons: List[str] = []
        risk = RISK_SAFE

        # 세미콜론이 이미 주 구분자(예: Hong, Gil-dong; Kim, Chulsoo)이면 세미콜론 체제 유지
        use_semi = (";" in stripped or "；" in stripped)
        sep_out = "; " if use_semi else ", "

        if use_semi:
            parts = [p.strip() for p in re.split(r"\s*[;；]\s*", stripped) if p.strip()]
        else:
            # 괄호 안의 쉼표(예: 김철수(Kim, Chulsoo))를 쪼개지 않도록 괄호 밖 구분자만 분리
            work = _CJK_MIDDLE_DOT_RE.sub(", ", stripped)
            work = _SLASH_SEP_RE.sub(", ", work)
            parts = self._split_outside_parens(work)

        if not parts:
            return []

        cleaned_list: List[str] = []
        seen_keys = set()
        stripped_paren = False
        dropped_dup = False
        dropped_placeholder = False

        for part in parts:
            p = re.sub(r"[\r\n\t]+", " ", part)
            p = re.sub(r" {2,}", " ", p).strip()
            if not p:
                continue
            if p.lower() in _AUTHOR_PLACEHOLDERS:
                dropped_placeholder = True
                risk = RISK_CHECK
                continue

            # 이름 뒤 소속·병기 괄호: 김철수(서울대), 김철수(金哲洙)
            m_par = _TRAILING_PAREN_RE.search(p)
            if m_par:
                base_name = p[: m_par.start()].strip()
                if base_name:
                    p = base_name
                    stripped_paren = True
                    risk = RISK_CHECK

            dedup_key = p.casefold()
            if dedup_key in seen_keys:
                dropped_dup = True
                continue
            seen_keys.add(dedup_key)
            cleaned_list.append(p)

        after = sep_out.join(cleaned_list)
        if after == raw:
            return []

        if stripped_paren:
            reasons.append("이름 뒤 소속·병기 괄호 제거")
        if dropped_dup:
            reasons.append("중복 저자 제거")
        if dropped_placeholder:
            reasons.append("무효 저자 표기 제거")
        if not reasons:
            reasons.append("저자 구분자·공백 정돈")

        return [
            Issue(
                rule_id=self.id,
                field="authors",
                before=raw,
                after=after,
                risk=risk,
                reason=", ".join(reasons) + ".",
            )
        ]

    @staticmethod
    def _split_outside_parens(s: str) -> List[str]:
        out: List[str] = []
        buf: List[str] = []
        depth = 0
        for ch in s:
            if ch in "([（":
                depth += 1
                buf.append(ch)
            elif ch in ")]）":
                depth = max(0, depth - 1)
                buf.append(ch)
            elif ch in ",，" and depth == 0:
                tok = "".join(buf).strip()
                if tok:
                    out.append(tok)
                buf = []
            else:
                buf.append(ch)
        tok = "".join(buf).strip()
        if tok:
            out.append(tok)
        return out


RULES = (AuthorSanityRule(), AuthorFormatRule())