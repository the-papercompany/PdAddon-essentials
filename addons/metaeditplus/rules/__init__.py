"""
서지정보 수정 플러스 (MetaEditPlus) — 규칙 등록표.

새 규칙을 넣는 방법:
    1. 이 폴더에 파일을 만들고 `RULES = (MyRule(),)` 을 둔다
    2. 아래 `_MODULES` 에 그 모듈을 더한다
    3. 끝. 화면·API·설정은 규칙을 몰라도 그대로 돈다.

규칙별 켜기/끄기는 `sdk.settings` 의 `rule.<id>.enabled` 에 저장한다(기본은 켜짐).
"""

from __future__ import annotations

from typing import Any, Dict, List, Sequence

from .author import RULES as _AUTHOR_RULES
from .base import RISK_CHECK, RISK_RISKY, RISK_SAFE, Issue, RuleInfo, ShelfContext, dedupe
from .identifier import RULES as _IDENTIFIER_RULES
from .journal import RULES as _JOURNAL_RULES
from .month import RULES as _MONTH_RULES
from .pages import RULES as _PAGES_RULES
from .title import RULES as _TITLE_RULES
from .volume import RULES as _VOLUME_RULES
from .year import RULES as _YEAR_RULES

# 등록 순서 = 화면 표시 순서 (위험한 규칙 → 안전한 규칙)
_MODULES: Sequence[Any] = (
    _TITLE_RULES,
    _JOURNAL_RULES,
    _VOLUME_RULES,
    _AUTHOR_RULES,
    _MONTH_RULES,
    _IDENTIFIER_RULES,
    _YEAR_RULES,
    _PAGES_RULES,
)

# id → 규칙 객체
_RULES: Dict[str, Any] = {}
for _group in _MODULES:
    for _rule in _group:
        if _rule.id in _RULES:
            raise RuntimeError(f"규칙 id 가 겹칩니다: {_rule.id}")
        _RULES[_rule.id] = _rule

ALL_RULES: List[Any] = list(_RULES.values())

# 위험도 정렬용 (낮을수록 위험)
_RISK_ORDER = {RISK_RISKY: 0, RISK_CHECK: 1, RISK_SAFE: 2}


def get_rule(rule_id: str):
    return _RULES.get(rule_id)


def _default_enabled(rule) -> bool:
    return bool(getattr(rule, "default_enabled", True))


def _is_enabled(rule_id: str, settings: Dict[str, str] | None, default: bool = True) -> bool:
    """설정에 없으면 규칙의 기본값. '0'/'false'/'off' 만 끔으로 본다."""
    raw = (settings or {}).get(f"rule.{rule_id}.enabled")
    if raw is None:
        return default
    return str(raw).strip().lower() not in ("0", "false", "off", "no", "")


def enabled_rules(settings: Dict[str, str] | None = None) -> List[Any]:
    return [r for r in ALL_RULES if _is_enabled(r.id, settings, _default_enabled(r))]


def rule_infos(settings: Dict[str, str] | None = None) -> List[RuleInfo]:
    return [
        RuleInfo(
            id=r.id,
            label=r.label,
            description=r.description,
            fields=tuple(r.fields),
            risk=r.default_risk,
            enabled=_is_enabled(r.id, settings, _default_enabled(r)),
            default_enabled=_default_enabled(r),
        )
        for r in ALL_RULES
    ]


def inspect_paper(
    paper: Dict[str, Any],
    settings: Dict[str, str] | None = None,
    ctx: ShelfContext | None = None,
) -> List[Issue]:
    """논문 하나에 켜진 규칙을 모두 돌려 문제 목록을 만든다 (위험한 것부터)."""
    found: List[Issue] = []
    for rule in enabled_rules(settings):
        try:
            found.extend(rule.inspect(paper, ctx))
        except Exception:  # 규칙 하나가 깨져도 나머지는 돈다
            continue
    found = dedupe(found)
    # 위험한 것부터: risky(0) → check(1) → safe(2)
    found.sort(key=lambda i: (_RISK_ORDER.get(i.risk, 2), i.field, i.rule_id))
    return found


def summarize(issues: Sequence[Issue]) -> Dict[str, int]:
    """화면 요약용: 위험도별 건수."""
    out = {RISK_SAFE: 0, RISK_CHECK: 0, RISK_RISKY: 0}
    for issue in issues:
        out[issue.risk] = out.get(issue.risk, 0) + 1
    return out


__all__ = [
    "ALL_RULES",
    "ShelfContext",
    "enabled_rules",
    "get_rule",
    "inspect_paper",
    "rule_infos",
    "summarize",
]