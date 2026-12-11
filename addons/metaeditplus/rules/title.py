"""
서지정보 수정 플러스 (MetaEditPlus) — 제목(title) 표기 규칙.

- PDF 추출·복붙 시 끼어든 줄바꿈(\n/\r)·탭·연속 공백·앞뒤 공백 정리
- 제목 전체를 한 쌍으로 감싼 바깥 낫표·겹낫표·따옴표 제거
  (본문 일부 인용 낫표 '「삼국사기」에 나타난 …' 은 그대로 보존)
- 제목 끝의 불필요한 마침표 제거 (말줄임표 '...', 약어 'et al.'·'Vol.' 등은 보존)
- 파일명 확장자('.pdf', '.hwp', '.hwpx') 잔재 제거 제안 (확인 필요)
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

from .base import RISK_CHECK, RISK_SAFE, Issue, text

_WRAP_PAIRS = (
    ("「", "」"),
    ("『", "』"),
    ("“", "”"),
    ("‘", "’"),
    ('"', '"'),
    ("《", "》"),
    ("〈", "〉"),
)

_EXT_RE = re.compile(r"\.(?:pdf|hwpx?|docx?)$", re.IGNORECASE)

# 끝에 마침표가 정상적으로 붙는 흔한 영문 약어
_ABBREV_END_RE = re.compile(
    r"(?:\bet\s+al|\betc|\bJr|\bSr|\bDr|\bMr|\bMrs|\bMs|\bProf|\bVol|\bNo|\bEd|\bInc|\bCo|\bLtd|\bSt|\bvs|\b[A-Z])\.$",
    re.IGNORECASE,
)


def _strip_full_wrap(s: str) -> str:
    """제목 전체를 균형 있게 감싼 바깥 쌍만 벗긴다."""
    for left, right in _WRAP_PAIRS:
        if len(s) >= 2 and s.startswith(left) and s.endswith(right):
            inner = s[1:-1]
            # '「A」와 「B」' 처럼 내부에 닫는 기호가 먼저 나오면 전체 감싸기가 아니다
            if left != right:
                depth = 0
                balanced = True
                for ch in inner:
                    if ch == left:
                        depth += 1
                    elif ch == right:
                        depth -= 1
                        if depth < 0:
                            balanced = False
                            break
                if balanced and depth == 0 and inner.strip():
                    return inner.strip()
            else:
                if left not in inner and inner.strip():
                    return inner.strip()
    return s


class TitleFormatRule:
    """제목의 줄바꿈·중복 공백·바깥 낫표/따옴표·끝 마침표·파일 확장자를 정돈한다."""

    id = "title.format"
    label = "제목 표기 정돈"
    description = "제목에 섞인 줄바꿈·연속 공백·바깥 따옴표/낫표·끝 마침표·파일 확장자를 정돈합니다."
    fields = ("title",)
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("title"))
        if not raw.strip():
            return []

        s = raw
        reasons: List[str] = []
        risk = RISK_SAFE

        # 1) 줄바꿈·탭·연속 공백 정리
        collapsed = re.sub(r"[\r\n\t]+", " ", s)
        collapsed = re.sub(r" {2,}", " ", collapsed).strip()
        if collapsed != s:
            reasons.append("줄바꿈·불필요한 공백 정리")
            s = collapsed

        # 2) 파일 확장자 잔재 (.pdf / .hwp / .hwpx)
        if _EXT_RE.search(s):
            stripped_ext = _EXT_RE.sub("", s).strip()
            if stripped_ext:
                s = stripped_ext
                reasons.append("파일 확장자 제거")
                risk = RISK_CHECK

        # 3) 제목 전체를 감싼 바깥 낫표·따옴표 제거
        unwrapped = _strip_full_wrap(s)
        if unwrapped != s:
            reasons.append("바깥 낫표·따옴표 제거")
            s = unwrapped

        # 4) 끝의 단일 마침표 제거 (말줄임표·약어 제외)
        if s.endswith(".") and not s.endswith("..") and not _ABBREV_END_RE.search(s):
            trimmed = s[:-1].rstrip()
            if trimmed:
                s = trimmed
                reasons.append("끝 마침표 제거")

        if s == raw or not s:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="title",
                before=raw,
                after=s,
                risk=risk,
                reason=", ".join(reasons) + ".",
            )
        ]


RULES = (TitleFormatRule(),)
