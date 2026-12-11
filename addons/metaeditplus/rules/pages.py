"""
서지정보 수정 플러스 (MetaEditPlus) — 수록면 규칙.

`115~126`, `115-126쪽`, `pp. 115-126`, `115 – 126` 처럼 표기만 흐트러진
수록면을 `115-126` 형태로 맞춘다. 한 쪽짜리(`115`)와 범위(`115-126`)만 인정하고,
그 밖의 형태(`115, 120`, `passim`)는 건드리지 않는다.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

from .base import RISK_CHECK, RISK_SAFE, Issue, text

# 글자 하나씩 대응시킨다 (길이를 세다 틀리지 않게 dict 로 둔다)
_FULLWIDTH = {ord(c): ord("0") + i for i, c in enumerate("０１２３４５６７８９")}
_FULLWIDTH.update({
    ord("－"): ord("-"),
    ord("—"): ord("-"),
    ord("–"): ord("-"),
    ord("―"): ord("-"),
    ord("～"): ord("-"),
    ord("〜"): ord("-"),
})
_FULLWIDTH = str.maketrans(_FULLWIDTH)

# 앞머리 접두어: pp. / p. / 쪽 / 면
_PREFIX_RE = re.compile(r"^\s*(?:pp?\.?|pages?|쪽|면)\s*", re.IGNORECASE)

# 뒤 접미어: 쪽 / 면 / p
_SUFFIX_RE = re.compile(r"\s*(?:쪽|면|pp?\.?)\s*$", re.IGNORECASE)

# 숫자 한 개 또는 범위
_RANGE_RE = re.compile(r"^(\d{1,5})\s*[-~]\s*(\d{1,5})$")
_SINGLE_RE = re.compile(r"^(\d{1,5})$")


class PagesFormatRule:
    """수록면 표기를 `시작-끝` 형태로 정돈한다."""

    id = "pages.format"
    label = "수록면 표기"
    description = "115~126, 115-126쪽, pp. 115-126 처럼 흐트러진 수록면 표기를 맞춥니다."
    fields = ("pages",)
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("pages"))
        if not raw.strip():
            return []

        cleaned, risk, reason = self._clean_with_meta(raw.translate(_FULLWIDTH))
        if not cleaned or cleaned == raw:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="pages",
                before=raw,
                after=cleaned,
                risk=risk,
                reason=reason,
            )
        ]

    @staticmethod
    def _clean_with_meta(s: str):
        s = s.strip()
        if not s:
            return "", RISK_SAFE, ""

        # 중복 공백 정리
        s = re.sub(r"\s+", " ", s)
        s = _PREFIX_RE.sub("", s)
        s = _SUFFIX_RE.sub("", s)
        s = s.strip().strip(",;")

        m = _RANGE_RE.match(s)
        if m:
            start_s, end_s = m.group(1), m.group(2)
            start, end = int(start_s), int(end_s)
            if start <= 0 or end <= 0:
                return "", RISK_SAFE, ""
            if start > end:
                # 115-26 처럼 끝쪽 자릿수가 짧은 축약 표기는 뒤집지 않고 115-126 으로 복원(확인 필요)
                if len(end_s) < len(start_s):
                    expanded = int(start_s[: len(start_s) - len(end_s)] + end_s)
                    if expanded > start:
                        return (
                            f"{start}-{expanded}",
                            RISK_CHECK,
                            f"축약된 끝쪽 표기({start}-{end_s})를 전체 범위({start}-{expanded})로 복원합니다.",
                        )
                # 자릿수가 같거나 복원 불가(예: 126-115) → 뒤집힌 범위 정돈
                start, end = end, start
            return f"{start}-{end}", RISK_SAFE, "수록면 표기를 '시작-끝' 형태로 맞춥니다."

        m = _SINGLE_RE.match(s)
        if m:
            num = int(m.group(1))
            if num > 0:
                return str(num), RISK_SAFE, "수록면 표기를 숫자 형태로 맞춥니다."

        return "", RISK_SAFE, ""


RULES = (PagesFormatRule(),)