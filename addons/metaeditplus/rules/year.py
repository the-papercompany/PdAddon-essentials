"""
서지정보 수정 플러스 (MetaEditPlus) — 발행 연도 규칙.

`2020년`, `'20`, `2020.`, 전각 숫자처럼 표기만 흐트러진 연도를 4자리로 맞춘다.
본체의 `clean_year_value()` 는 HTML 위험 문자만 지우고 비표준 값을 보존하므로,
여기서는 '표기 정돈'만 하고 `2024a`·`In Press`·`미상` 같은 값은 건드리지 않는다.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

from .base import RISK_RISKY, RISK_SAFE, Issue, text

# 1900~2099 는 표기 정돈 대상, 1000~현재+2 밖의 순수 숫자는 비정상 연도 경고 대상
_MIN_YEAR = 1900
_MAX_YEAR = 2099

_FULLWIDTH = str.maketrans("０１２３４５６７８９．－／", "0123456789.-/")

# 2020년 / 2020 년 / 2020. / (2020) / 2020
_YEAR_RE = re.compile(r"^\s*[\(\[]?\s*(\d{4})\s*(?:년|년도)?\s*[\.\)\]]?\s*$")

# YYYY.MM / YYYY-MM / YYYY/MM / YYYY-MM-DD / YYYY년 M월 / YYYY년 M월 D일
_DATE_RE = re.compile(
    r"^\s*(\d{4})\s*(?:[\.\-/]\s*(\d{1,2})(?:\s*[\.\-/]\s*(\d{1,2}))?\.?|\s*년\s*(\d{1,2})\s*월(?:\s*(\d{1,2})\s*일)?)\s*$"
)

# '20 / ’20 (두 자리)
_SHORT_RE = re.compile(r"^\s*['’`]?\s*(\d{2})\s*$")


class YearFormatRule:
    """표기만 흐트러진 발행 연도(`2020년`, `'20`, `2023.06`, `2023-06-15`)를 4자리 숫자로 정돈한다."""

    id = "year.format"
    label = "연도 표기"
    description = "2020년, '20, 2023.06, 2023-06-15 처럼 흐트러진 연도를 4자리로 맞추고 빈 월 칸을 채웁니다."
    fields = ("year", "month")
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("year"))
        if not raw.strip():
            return []

        normalized = raw.translate(_FULLWIDTH)

        # 1) YYYY.MM / YYYY-MM-DD / YYYY년 M월 형태 → 연도 + (월이 비어 있으면) 월 분리
        m_date = _DATE_RE.match(normalized)
        if m_date:
            yr = int(m_date.group(1))
            mo_raw = m_date.group(2) or m_date.group(4)
            mo = int(mo_raw) if mo_raw else 0
            if _MIN_YEAR <= yr <= _MAX_YEAR and 1 <= mo <= 12:
                issues = [
                    Issue(
                        rule_id=self.id,
                        field="year",
                        before=raw,
                        after=str(yr),
                        risk=RISK_SAFE,
                        reason="연도 칸에 포함된 월·일을 떼고 4자리 연도만 남깁니다.",
                    )
                ]
                if not text(paper.get("month")).strip():
                    issues.append(
                        Issue(
                            rule_id=self.id,
                            field="month",
                            before="",
                            after=str(mo),
                            risk=RISK_SAFE,
                            reason="연도 칸에서 분리한 발행 월을 월 필드로 옮깁니다.",
                        )
                    )
                return issues

        # 2) 단일 연도 표기 정돈
        cleaned = self._clean(normalized)
        if not cleaned or cleaned == raw:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="year",
                before=raw,
                after=cleaned,
                risk=RISK_SAFE,
                reason="연도 표기를 4자리 숫자로 맞춥니다.",
            )
        ]

    @staticmethod
    def _clean(s: str) -> str:
        s = s.strip()
        if not s:
            return ""

        # 비표준 값은 그대로 둔다 (2024a, In Press, 미상 …)
        if not re.search(r"\d", s):
            return ""

        m = _YEAR_RE.match(s)
        if m:
            year = int(m.group(1))
            return str(year) if _MIN_YEAR <= year <= _MAX_YEAR else ""

        m = _SHORT_RE.match(s)
        if m:
            two = int(m.group(1))
            from time import localtime

            century = (localtime().tm_year // 100) * 100
            year = century + two
            if year > localtime().tm_year + 1:
                year -= 100
            return str(year) if _MIN_YEAR <= year <= _MAX_YEAR else ""

        return ""


class YearInvalidRule:
    """0, 0000, 9999, 미래 연도 등 명백히 비정상인 순수 숫자 연도를 찾는다."""

    id = "year.invalid"
    label = "비정상 연도"
    description = "0, 0000, 9999, 미래 연도처럼 명백한 오기로 보이는 연도를 찾아 알립니다."
    fields = ("year",)
    default_risk = RISK_RISKY
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("year"))
        s = raw.translate(_FULLWIDTH).strip()
        if not s or not s.isdigit():
            return []
        # 두 자리 연도('20 등)는 year.format 이 처리한다
        if len(s) == 2:
            return []
        from time import localtime

        val = int(s)
        max_valid = localtime().tm_year + 2
        if 1000 <= val <= max_valid:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="year",
                before=raw,
                after="",
                risk=RISK_RISKY,
                reason=f"유효한 출판 연도 범위(1000~{max_valid})를 벗어났습니다.",
            )
        ]


RULES = (YearFormatRule(), YearInvalidRule())