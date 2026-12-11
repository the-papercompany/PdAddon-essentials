"""
서지정보 수정 플러스 (MetaEditPlus) — 규칙 공통 자료 구조.

규칙 하나 = "무엇을 잘못 봤는가(inspect) + 어떻게 고치자는가(Issue) + 얼마나 확실한가(risk)".

화면은 규칙을 몰라도 `Issue` 만 그릴 수 있어야 한다. 그래야 규칙을 늘려도
목록 API·화면 코드가 바뀌지 않는다.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Protocol, Tuple

# 위험도: 낮을수록 안전하다. 화면·적용 로직이 이 세 값만 안다.
RISK_SAFE = "safe"       # 값이 확실히 틀렸고 고치는 방법도 하나다 (자동 적용 가능)
RISK_CHECK = "check"     # 사람이 한 번 봐야 한다 (근거를 함께 보여 준다)
RISK_RISKY = "risky"     # 제안값을 비워 두거나, 사용자가 직접 입력해야 한다
RISKS = (RISK_SAFE, RISK_CHECK, RISK_RISKY)

# 이 추가 기능이 값을 쓸 수 있는 컬럼 (paper_repo 갱신 화이트리스트와 일치)
EDITABLE_FIELDS = (
    "title", "authors", "year", "month", "journal", "volume", "issue",
    "pages", "publisher", "doc_type", "keywords", "doi", "issn", "isbn",
    "language", "tags",
)


@dataclass(frozen=True)
class Issue:
    """한 논문에서 발견한 '한 필드의 한 가지 문제'."""

    rule_id: str                    # "journal.embedded_issue"
    field: str                      # "journal"
    before: str                     # 지금 값
    after: str                      # 제안 값 (빈 문자열이면 '확인 필요')
    risk: str = RISK_SAFE
    reason: str = ""                # 사람이 읽는 한 줄 근거
    extra: Dict[str, str] = field(default_factory=dict)   # 예: {"volume": "45", "issue": "2"}

    def __post_init__(self) -> None:
        if self.risk not in RISKS:
            raise ValueError(f"알 수 없는 위험도: {self.risk!r} ({RISKS})")
        if self.field not in EDITABLE_FIELDS:
            raise ValueError(f"고칠 수 없는 필드: {self.field!r}")

    @property
    def is_actionable(self) -> bool:
        """제안값이 실제로 지금 값과 다른가."""
        return self.after != "" and self.after != self.before

    def to_dict(self) -> Dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "field": self.field,
            "before": self.before,
            "after": self.after,
            "risk": self.risk,
            "reason": self.reason,
            "extra": dict(self.extra),
        }


class Rule(Protocol):
    """규칙이 갖춰야 하는 것.

    대부분은 논문 한 편만 보면 되지만(`uses_context = False`),
    '서재 안에서 가장 많이 쓰인 표기'처럼 남의 글을 봐야 하는 규칙은
    `uses_context = True` 로 두고 `inspect(paper, ctx)` 로 문맥을 받는다.
    """

    id: str
    label: str
    description: str
    fields: Tuple[str, ...]
    default_risk: str
    uses_context: bool
    # 처음 설치했을 때 켜 둘지. 실데이터에서 오탐이 많은 규칙은 False 로 두고
    # 사용자가 설정에서 직접 켜게 한다 (없으면 True 로 본다).
    default_enabled: bool

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        """논문 하나를 보고 문제 목록을 돌려준다. 없으면 빈 목록."""
        ...


@dataclass
class ShelfContext:
    """서재 단위 규칙이 쓰는 문맥 (검사 시작 때 한 번 계산한다)."""

    # 정규화한 학술지명 → {표기: 건수}
    journal_variants: Dict[str, Dict[str, int]] = field(default_factory=dict)
    # 정규화한 발행처명 → {표기: 건수}
    publisher_variants: Dict[str, Dict[str, int]] = field(default_factory=dict)

    @classmethod
    def build(cls, papers: List[Dict[str, Any]]) -> "ShelfContext":
        j_variants: Dict[str, Dict[str, int]] = {}
        p_variants: Dict[str, Dict[str, int]] = {}
        for p in papers:
            j_raw = text(p.get("journal"))
            if j_raw:
                j_norm = normalize_journal_key(j_raw)
                if j_norm:
                    bucket = j_variants.setdefault(j_norm, {})
                    bucket[j_raw] = bucket.get(j_raw, 0) + 1
            p_raw = text(p.get("publisher"))
            if p_raw:
                p_norm = normalize_publisher_key(p_raw)
                if p_norm:
                    pbucket = p_variants.setdefault(p_norm, {})
                    pbucket[p_raw] = pbucket.get(p_raw, 0) + 1
        return cls(journal_variants=j_variants, publisher_variants=p_variants)


def normalize_journal_key(name: str) -> str:
    """같은 학술지인지 견줄 때 쓰는 열쇠. 띄어쓰기·가운뎃점·대소문자만 무시한다."""
    s = text(name).strip()
    if not s:
        return ""
    # 가운뎃점 계열은 아예 지운다 — '역사와·현실' 과 '역사와 현실' 이 같아진다
    s = re.sub(r"[ㆍ·・]", "", s)
    s = re.sub(r"\s+", "", s)
    return s.casefold()


_PUB_CORP_RE = re.compile(
    r"^(?:\(\s*(?:사|주|재)\s*\)|(?:사단법인|주식회사|재단법인))\s*"
)


def normalize_publisher_key(name: str) -> str:
    """같은 발행처인지 견줄 때 쓰는 열쇠. 법인 접두어·띄어쓰기·가운뎃점·대소문자를 무시한다."""
    s = text(name).strip()
    if not s:
        return ""
    s = _PUB_CORP_RE.sub("", s)
    s = re.sub(r"[ㆍ·・]", "", s)
    s = re.sub(r"\s+", "", s)
    return s.casefold()


@dataclass
class RuleInfo:
    """화면·설정이 쓰는 규칙 요약 (규칙 객체를 그대로 내보내지 않는다)."""

    id: str
    label: str
    description: str
    fields: Tuple[str, ...]
    risk: str
    enabled: bool
    default_enabled: bool = True

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "label": self.label,
            "description": self.description,
            "fields": list(self.fields),
            "risk": self.risk,
            "enabled": self.enabled,
            "default_enabled": self.default_enabled,
        }


def text(val: Any) -> str:
    """None·숫자를 안전한 문자열로. 규칙 함수가 매번 같은 방식으로 읽게 한다."""
    if val is None:
        return ""
    return str(val)


def dedupe(issues: List[Issue]) -> List[Issue]:
    """같은 필드에 같은 제안이 두 번 나오면 한 번만 남긴다."""
    seen = set()
    out: List[Issue] = []
    for issue in issues:
        key = (issue.rule_id, issue.field, issue.before, issue.after)
        if key in seen:
            continue
        seen.add(key)
        out.append(issue)
    return out