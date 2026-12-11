"""
서지정보 수정 플러스 (MetaEditPlus) — 학술지명 규칙.

`journal.embedded_issue` 는 0.0.1 의 단일 기능을 그대로 규칙으로 옮긴 것이다.
탐지는 본체의 `journal_normalizer.has_embedded_issue()` 를 단일 진실원으로 쓰고,
제안은 `cleaner.split_embedded_journal_and_issue()` 가 만든다. 두 곳이 갈라지지 않게
"탐지 → 제안 → 변화 없으면 버림" 순서를 지킨다.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

from backend.journal_normalizer import has_embedded_issue

from ..cleaner import split_embedded_journal_and_issue
from .base import (
    RISK_CHECK,
    RISK_SAFE,
    Issue,
    normalize_journal_key,
    normalize_publisher_key,
    text,
)

_JOURNAL_WRAP_RE = re.compile(r"^[『「《〈\"'“”‘’\s]+|[』」》〉\"'“”‘’\s]+$")


class EmbeddedIssueRule:
    """학술지명 끝에 섞인 권·호수를 떼어 volume/issue 로 옮긴다."""

    id = "journal.embedded_issue"
    label = "학술지명 속 권·호수"
    description = "학술지명에 섞인 권·호수를 분리해 올바른 필드로 옮깁니다."
    fields = ("journal", "volume", "issue")
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        journal = text(paper.get("journal"))
        if not journal or not has_embedded_issue(journal):
            return []

        orig_vol = text(paper.get("volume"))
        orig_issue = text(paper.get("issue"))

        clean_j, sug_vol, sug_issue = split_embedded_journal_and_issue(journal)

        # 탐지에는 걸렸는데 제안이 원본 그대로면 아무것도 바뀌지 않는다 → 버린다
        if clean_j.strip() == journal.strip():
            return []

        # 이미 값이 있는 필드는 덮어쓰지 않는다 (0.0.1 동작 승계)
        final_vol = orig_vol if orig_vol else (sug_vol or "")
        final_issue = orig_issue if orig_issue else (sug_issue or "")

        issues: List[Issue] = [
            Issue(
                rule_id=self.id,
                field="journal",
                before=journal,
                after=clean_j.strip(),
                risk=RISK_SAFE,
                reason="학술지명 끝에 권·호수가 붙어 있습니다.",
            )
        ]

        # 권·호는 '기존 값이 비어 있을 때만' 새로 채운다 → 새 값이 생기는 경우만 이슈
        if not orig_vol and final_vol:
            issues.append(Issue(
                rule_id=self.id,
                field="volume",
                before="",
                after=final_vol.strip(),
                risk=RISK_SAFE,
                reason="학술지명에서 떼어낸 권수를 권 필드로 옮깁니다.",
            ))
        if not orig_issue and final_issue:
            issues.append(Issue(
                rule_id=self.id,
                field="issue",
                before="",
                after=final_issue.strip(),
                risk=RISK_SAFE,
                reason="학술지명에서 떼어낸 호수를 호 필드로 옮깁니다.",
            ))

        return issues


class SwappedVolumeIssueRule:
    """권·호가 뒤바뀐 흔적을 찾는다.

    통권 체제 학술지는 권 없이 호만 큰 숫자로 이어지므로, volume 이 크고 issue 가
    작으면 뒤바뀐 것으로 본다. 확신할 수 없으므로 위험도는 '확인'(check).
    """

    id = "volume.issue_swapped"
    label = "권·호 뒤바뀜"
    description = "권과 호가 뒤바뀐 것으로 보이는 값을 찾습니다."
    fields = ("volume", "issue")
    default_risk = RISK_CHECK
    uses_context = False
    # 권수가 큰 권·호제 학술지(예: 35권 2호)는 숫자만으로는 통권 번호와 구분하기 어렵다.
    # 사용자가 자기 서재 사정을 알 때만 켜도록 기본 꺼짐으로 둔다.
    default_enabled = False

    # 통권 임계값 (journal_normalizer 와 같은 기준)
    THRESHOLD = 7
    # 이 위로는 '권'이 아니라 통권 번호일 가능성이 커서 뒤바뀜으로 단정하지 않는다
    MAX_VOLUME = 99

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        vol = text(paper.get("volume")).strip()
        issue = text(paper.get("issue")).strip()
        if not vol.isdigit() or not issue.isdigit():
            return []

        v = int(vol)
        i = int(issue)

        # volume 이 통권 범위(7~99)인데 issue 가 작다 → 뒤바뀐 것으로 본다
        # 단 2권 2호 같은 정상 동일값은 건드리지 않는다.
        # 150권 1호처럼 volume 이 큰 경우는 통권 번호가 잘못 들어간 것이라
        # 뒤바뀜으로 단정하지 않는다(다른 규칙의 몫).
        if v == i or v < self.THRESHOLD or v > self.MAX_VOLUME or i >= self.THRESHOLD:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="volume",
                before=vol,
                after=issue,
                risk=RISK_CHECK,
                reason=f"{vol}권 {issue}호는 권·호가 뒤바뀐 것으로 보입니다.",
            ),
            Issue(
                rule_id=self.id,
                field="issue",
                before=issue,
                after=vol,
                risk=RISK_CHECK,
                reason=f"{vol}권 {issue}호는 권·호가 뒤바뀐 것으로 보입니다.",
            ),
        ]


class JournalSpellingClusterRule:
    """같은 학술지가 여러 표기로 흩어져 있으면 가장 많이 쓴 표기로 모은다.

    '서재 안에서 가장 많이 쓰인 표기'를 표준으로 삼으므로 남의 글을 봐야 한다
    (`uses_context = True`). 한 번만 나타난 표기는 표준으로 승격하지 않는다 —
    한 건짜리 오타를 표준으로 만들어 버리는 사고를 막는다.
    """

    id = "journal.spelling_cluster"
    label = "학술지명 표기 흔들림"
    description = "같은 학술지가 띄어쓰기·가운뎃점만 다르게 적힌 것을 가장 많이 쓴 표기로 모읍니다."
    fields = ("journal",)
    default_risk = RISK_CHECK
    uses_context = True
    default_enabled = True

    # 표준이 되려면 최소 이만큼은 쓰여야 한다
    MIN_COUNT = 2

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("journal"))
        if not raw.strip() or ctx is None:
            return []

        norm = normalize_journal_key(raw)
        if not norm:
            return []

        variants = (getattr(ctx, "journal_variants", None) or {}).get(norm) or {}
        if len(variants) < 2:
            return []

        # 가장 많이 쓴 표기 (동률이면 긴 쪽 — 보통 띄어쓰기가 살아 있는 쪽이다)
        best = max(variants.items(), key=lambda kv: (kv[1], len(kv[0])))
        best_text, best_count = best
        if best_count < self.MIN_COUNT:
            return []
        if best_text.strip() == raw.strip():
            return []

        # 이 표기가 표준보다 많이 쓰였다면 건드리지 않는다 (표준이 바뀔 뿐이다)
        if variants.get(raw, 0) >= best_count:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="journal",
                before=raw,
                after=best_text,
                risk=RISK_CHECK,
                reason=f"서재에서 '{best_text}' 표기를 {best_count}편이 씁니다.",
            )
        ]


class JournalFormatRule:
    """학술지명 바깥의 겹낫표·따옴표·중복 공백을 정돈한다."""

    id = "journal.format"
    label = "학술지명 표기 정돈"
    description = "학술지명을 감싼 겹낫표(『』)·따옴표와 중복 공백을 정돈합니다."
    fields = ("journal",)
    default_risk = RISK_SAFE
    uses_context = False
    default_enabled = True

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("journal"))
        if not raw.strip():
            return []
        # 권·호수가 섞여 있으면 journal.embedded_issue 가 먼저 분리하므로 충돌을 피한다
        if has_embedded_issue(raw):
            return []

        cleaned = re.sub(r"[\r\n\t]+", " ", raw)
        cleaned = re.sub(r" {2,}", " ", cleaned)
        cleaned = _JOURNAL_WRAP_RE.sub("", cleaned).strip()
        if not cleaned or cleaned == raw:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="journal",
                before=raw,
                after=cleaned,
                risk=RISK_SAFE,
                reason="학술지명의 바깥 기호·불필요한 공백을 정리합니다.",
            )
        ]


class PublisherSpellingClusterRule:
    """같은 발행처가 법인 접두어((사)·사단법인)·띄어쓰기만 다르게 적힌 것을 다수 표기로 모은다."""

    id = "publisher.spelling_cluster"
    label = "발행처 표기 흔들림"
    description = "같은 발행처가 '(사)'·띄어쓰기만 다르게 적힌 것을 서재에서 가장 많이 쓴 표기로 모읍니다."
    fields = ("publisher",)
    default_risk = RISK_CHECK
    uses_context = True
    default_enabled = True

    MIN_COUNT = 2

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("publisher"))
        if not raw.strip() or ctx is None:
            return []

        norm = normalize_publisher_key(raw)
        if not norm:
            return []

        variants = (getattr(ctx, "publisher_variants", None) or {}).get(norm) or {}
        if len(variants) < 2:
            return []

        best_text, best_count = max(variants.items(), key=lambda kv: (kv[1], len(kv[0])))
        if best_count < self.MIN_COUNT or best_text.strip() == raw.strip():
            return []
        if variants.get(raw, 0) >= best_count:
            return []

        return [
            Issue(
                rule_id=self.id,
                field="publisher",
                before=raw,
                after=best_text,
                risk=RISK_CHECK,
                reason=f"서재에서 '{best_text}' 표기를 {best_count}편이 씁니다.",
            )
        ]


RULES = (
    EmbeddedIssueRule(),
    JournalFormatRule(),
    SwappedVolumeIssueRule(),
    JournalSpellingClusterRule(),
    PublisherSpellingClusterRule(),
)