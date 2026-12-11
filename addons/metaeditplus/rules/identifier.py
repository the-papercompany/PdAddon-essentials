"""
서지정보 수정 플러스 (MetaEditPlus) — 식별자(DOI·ISSN) 규칙.

DOI 는 `https://doi.org/10.…`, `doi:10.…`, `DOI 10.…` 처럼 여러 꼴로 들어온다.
저장은 순수한 `10.…` 만 남긴다(링크는 `url` 필드가 따로 있다).
ISSN 은 `1225-1234` 꼴 8자리만 인정한다.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

from .base import RISK_RISKY, RISK_SAFE, Issue, text

# ── DOI ──────────────────────────────────────────────────────────────────────
_DOI_PREFIX_RE = re.compile(
    r"^\s*(?:https?://)?(?:dx\.)?doi\.org/|^\s*doi\s*[:：]?\s*|^\s*https?://doi\.org/",
    re.IGNORECASE,
)
# 실제 DOI 본체: 10.<4~9자리>/<아무거나>
_DOI_BODY_RE = re.compile(r"^(10\.\d{4,9}/\S+)$")


class DoiFormatRule:
    """DOI 표기를 `10.…` 로 정돈한다."""

    id = "doi.format"
    label = "DOI 표기"
    description = "https://doi.org/…, doi:… 처럼 붙은 접두어를 떼어 DOI 본체만 남깁니다."
    fields = ("doi",)
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("doi"))
        if not raw.strip():
            return []

        cleaned = self._clean(raw)
        if not cleaned:
            return []
        # 앞뒤 공백만 다른 경우도 '표기가 흐트러진 것'으로 본다
        if cleaned == raw:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="doi",
                before=raw,
                after=cleaned,
                risk=RISK_SAFE,
                reason="DOI 접두어를 떼고 본체만 남깁니다.",
            )
        ]

    @staticmethod
    def _clean(s: str) -> str:
        s = s.strip()
        if not s:
            return ""

        # 앞의 접두어를 최대 두 번까지 벗긴다 (https://doi.org/doi:10.… 같은 꼴)
        for _ in range(2):
            new = _DOI_PREFIX_RE.sub("", s, count=1)
            if new == s:
                break
            s = new.strip()

        # 뒤에 붙은 마침표·쉼표·괄호는 DOI 의 일부가 아니다
        s = s.rstrip(".,;)]}>")

        if not _DOI_BODY_RE.match(s):
            return ""

        return s


# ── ISSN ─────────────────────────────────────────────────────────────────────
_ISSN_DIGITS_RE = re.compile(r"^\d{7}[\dXx]$")


class IssnFormatRule:
    """ISSN 표기를 `1234-5678` 꼴로 정돈한다."""

    id = "issn.format"
    label = "ISSN 표기"
    description = "하이픈이 빠지거나 공백이 섞인 ISSN 을 `1234-5678` 꼴로 맞춥니다."
    fields = ("issn",)
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("issn"))
        if not raw.strip():
            return []

        cleaned = self._clean(raw)
        if not cleaned:
            return []
        # 앞뒤 공백만 다른 경우도 '표기가 흐트러진 것'으로 본다
        if cleaned == raw:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="issn",
                before=raw,
                after=cleaned,
                risk=RISK_SAFE,
                reason="ISSN 을 `1234-5678` 꼴로 맞춥니다.",
            )
        ]

    @staticmethod
    def _clean(s: str) -> str:
        s = s.strip()
        if not s:
            return ""

        # ISSN(Online) 1225-1234 / ISSN (Print): 1225-1234 처럼 라벨이 붙은 경우
        s = re.sub(
            r"^\s*issn\s*(?:[\(\[]\s*(?:online|print|e)\s*[\)\]])?\s*[:：]?\s*",
            "",
            s,
            flags=re.IGNORECASE,
        )

        # 하이픈·공백을 모두 떼고 8자리만 본다
        digits = re.sub(r"[\s\-–—]", "", s)
        if not _ISSN_DIGITS_RE.match(digits):
            return ""

        return f"{digits[:4]}-{digits[4:].upper()}"


class DoiInvalidRule:
    """DOI 칸에 일반 웹 URL 등 DOI 형식이 아닌 값이 들어간 경우를 찾는다."""

    id = "doi.invalid"
    label = "비정상 DOI"
    description = "DOI 칸에 일반 웹 주소나 잘못된 문자열이 들어간 경우를 찾아 알립니다."
    fields = ("doi",)
    default_risk = RISK_RISKY
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("doi"))
        if not raw.strip():
            return []
        if DoiFormatRule._clean(raw):
            return []
        return [
            Issue(
                rule_id=self.id,
                field="doi",
                before=raw,
                after="",
                risk=RISK_RISKY,
                reason="올바른 DOI(10.xxxx/...) 형식이 아닙니다. 직접 수정하거나 비워 주세요.",
            )
        ]


RULES = (DoiFormatRule(), DoiInvalidRule(), IssnFormatRule())