"""
서지정보 수정 플러스 (MetaEditPlus) — 권·호(volume / issue) 표기 규칙.

1. `volume.format`:
   - `통권19`, `통권 19호`, `제19호`, `19집`, `Vol. 15`, `No. 3`, 전각 숫자, `1~2` 등
     접두어·단위가 붙은 권·호 값을 본체 `clean_journal_number()` 단일 진실원으로 정돈한다.
   - 권 칸에 `15권 3호` / `15(3)` / `Vol. 15 No. 3` 처럼 합쳐져 있고 호 칸이 비어 있으면 분리한다.
   - 무효값(`0`, `0호`, `0권`, `-`, `null`, `N/A`)을 비우도록 제안한다.
   - 숫자가 없는 특수 호수(`Spring`, `특집호`)는 그대로 보존한다.

2. `volume.dummy_one`:
   - 통권 학술지(7호 이상)에 KCI/RISS 수집 시 흔히 따라붙는 더미 `1권`(예: `volume="1", issue="96"`)을
     확인 필요(`RISK_CHECK`)로 알린다.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

from backend.journal_normalizer import VOLUME_ISSUE_THRESHOLD, clean_journal_number

from .base import RISK_CHECK, RISK_SAFE, Issue, text

_FULLWIDTH = {ord(c): ord("0") + i for i, c in enumerate("０１２３４５６７８９")}
_FULLWIDTH.update({
    ord("－"): ord("-"),
    ord("—"): ord("-"),
    ord("–"): ord("-"),
    ord("―"): ord("-"),
    ord("～"): ord("-"),
    ord("〜"): ord("-"),
    ord("（"): ord("("),
    ord("）"): ord(")"),
})
_FULLWIDTH = str.maketrans(_FULLWIDTH)

_PLACEHOLDERS = {"-", "--", "n/a", "na", "none", "null", "unknown", "없음", "미상"}

_COMBINED_PATTERNS = (
    re.compile(
        r"^(?:제|vol\.?|volume)?\s*(\d+)\s*(?:권|집|輯|,)\s*(?:제|no\.?|number|issue|통권)?\s*(\d+(?:[-/·~]\d+)?)\s*호?$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(?:vol\.?|volume)\s*\.?\s*(\d+)\s+(?:no\.?|number|issue)\s*\.?\s*(\d+(?:[-/·~]\d+)?)$",
        re.IGNORECASE,
    ),
    re.compile(
        r"^(?:제|vol\.?|volume)?\s*(\d+)\s*(?:권|집|輯)?\s*\(\s*(?:제|no\.?|issue)?\s*(\d+(?:[-/·~]\d+)?)\s*호?\s*\)$",
        re.IGNORECASE,
    ),
)


def _split_combined(raw: str) -> Optional[Tuple[str, str]]:
    s = raw.translate(_FULLWIDTH).strip()
    if not s:
        return None
    for pat in _COMBINED_PATTERNS:
        m = pat.match(s)
        if m:
            v = clean_journal_number(m.group(1))
            i = clean_journal_number(m.group(2))
            if v and i:
                return v, i
    return None


class VolumeIssueFormatRule:
    """권·호 필드의 접두어·단위(`통권19`, `제3호`, `Vol. 15`, `15권 3호`)를 정돈한다."""

    id = "volume.format"
    label = "권·호 표기 정돈"
    description = "'통권19', '제3호', 'Vol. 15', '15권 3호'처럼 단위·접두어가 섞인 권·호수를 숫자로 맞춥니다."
    fields = ("volume", "issue")
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw_vol = text(paper.get("volume"))
        raw_iss = text(paper.get("issue"))
        issues: List[Issue] = []

        # 1) 권 칸에 '15권 3호' / '15(3)' / 'Vol. 15 No. 3' 가 합쳐져 있고 호 칸이 비어 있는 경우
        if raw_vol.strip() and not raw_iss.strip():
            split = _split_combined(raw_vol)
            if split:
                v, i = split
                issues.append(Issue(
                    rule_id=self.id,
                    field="volume",
                    before=raw_vol,
                    after=v,
                    risk=RISK_SAFE,
                    reason="권 칸에 함께 들어간 권·호수를 분리합니다.",
                ))
                issues.append(Issue(
                    rule_id=self.id,
                    field="issue",
                    before="",
                    after=i,
                    risk=RISK_SAFE,
                    reason="권 칸에서 분리한 호수를 호 필드로 옮깁니다.",
                ))
                return issues

        # 2) 각 필드 개별 정돈
        for field_name, raw in (("volume", raw_vol), ("issue", raw_iss)):
            if not raw.strip():
                continue
            issue = self._inspect_one(field_name, raw)
            if issue is not None:
                issues.append(issue)

        return issues

    def _inspect_one(self, field_name: str, raw: str) -> Optional[Issue]:
        norm = raw.translate(_FULLWIDTH).strip()
        if norm.lower() in _PLACEHOLDERS:
            return Issue(
                rule_id=self.id,
                field=field_name,
                before=raw,
                after="",
                risk=RISK_CHECK,
                reason="의미 없는 기호/빈 표시가 들어 있습니다.",
            )

        cleaned = clean_journal_number(norm)
        if cleaned == raw:
            return None

        # 숫자가 전혀 없는 특수 표기(Spring, 특집호 등)에서 앞뒤 공백만 다른 게 아니면 건드리지 않음
        if not re.search(r"\d", norm):
            if cleaned == norm:
                return Issue(
                    rule_id=self.id,
                    field=field_name,
                    before=raw,
                    after=cleaned,
                    risk=RISK_SAFE,
                    reason="앞뒤 불필요한 공백을 정리합니다.",
                )
            return None

        if cleaned == "":
            # '0', '0호', '0권' 등 무효값
            return Issue(
                rule_id=self.id,
                field=field_name,
                before=raw,
                after="",
                risk=RISK_SAFE,
                reason="유효하지 않은 0 값을 비웁니다.",
            )

        label = "권" if field_name == "volume" else "호"
        return Issue(
            rule_id=self.id,
            field=field_name,
            before=raw,
            after=cleaned,
            risk=RISK_SAFE,
            reason=f"{label} 표기에서 접두어·단위를 떼고 숫자만 남깁니다.",
        )


class DummyVolumeOneRule:
    """통권 학술지(7호 이상)에 더미 '1권'이 함께 들어온 경우를 찾는다."""

    id = "volume.dummy_one"
    label = "통권 더미 1권"
    description = "1권 96호처럼 통권 학술지에 관성적으로 붙은 더미 '1권'을 찾아 비우도록 제안합니다."
    fields = ("volume",)
    default_risk = RISK_CHECK
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw_vol = text(paper.get("volume"))
        raw_iss = text(paper.get("issue"))
        if not raw_vol.strip() or not raw_iss.strip():
            return []

        c_vol = clean_journal_number(raw_vol.translate(_FULLWIDTH))
        c_iss = clean_journal_number(raw_iss.translate(_FULLWIDTH))
        if c_vol != "1" or not c_iss.isdigit():
            return []

        iss_num = int(c_iss)
        if iss_num < VOLUME_ISSUE_THRESHOLD or iss_num >= 1900:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="volume",
                before=raw_vol,
                after="",
                risk=RISK_CHECK,
                reason=f"통권 학술지({c_iss}호)에 더미 '1권'이 함께 입력된 것으로 보입니다.",
            )
        ]


RULES = (VolumeIssueFormatRule(), DummyVolumeOneRule())
