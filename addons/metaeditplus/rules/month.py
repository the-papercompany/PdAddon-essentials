"""
서지정보 수정 플러스 (MetaEditPlus) — 발행 월 규칙.

본체 `clean_month_value()` 는 1~12 밖의 숫자를 빈 값으로 만들고, 영어 월 이름을
숫자로 바꾸며, 계절어(Spring 등)는 그대로 둔다. 이 규칙은 그 정책을 **탐지**에만
재사용한다 — `clean_month_value()` 결과가 지금 값과 다르면 표기가 흐트러진 것이다.
"""

from __future__ import annotations

from typing import Any, Dict, List

from backend.journal_normalizer import clean_month_value

from .base import RISK_CHECK, Issue, text


class MonthRangeRule:
    """1~12 밖의 숫자·영어 월 이름 등 흐트러진 발행 월을 정돈한다."""

    id = "month.range"
    label = "발행 월"
    description = "13월처럼 범위를 벗어난 값이나 영어 월 이름(December)을 숫자로 맞춥니다."
    fields = ("month",)
    default_risk = RISK_CHECK
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("month"))
        if not raw.strip():
            return []

        cleaned = clean_month_value(raw)
        if cleaned == raw.strip():
            return []

        # 범위를 벗어난 숫자는 지울 값이 분명하지 않으므로 '확인 필요'
        # (clean_month_value 가 '' 를 돌려주는 경우)
        if not cleaned:
            return [
                Issue(
                    rule_id=self.id,
                    field="month",
                    before=raw,
                    after="",
                    risk=RISK_CHECK,
                    reason="1~12 밖의 값입니다. 지울지 고칠지 확인해 주세요.",
                )
            ]

        return [
            Issue(
                rule_id=self.id,
                field="month",
                before=raw,
                after=cleaned,
                risk=RISK_CHECK,
                reason="발행 월을 숫자로 맞춥니다.",
            )
        ]


RULES = (MonthRangeRule(),)