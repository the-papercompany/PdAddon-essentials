# 규칙 추가하기 (MetaEditPlus)

새 검사 규칙은 **파일 하나 + 등록표 한 줄**로 끝납니다. 화면·API·설정은 규칙을 모르므로
건드릴 필요가 없습니다.

## 1. 최소 예제

```python
# backend/addons/metaeditplus/rules/title.py
"""제목 표기 규칙."""

from __future__ import annotations

import re
from typing import Any, Dict, List

from .base import RISK_SAFE, Issue, text


class TitleDecorRule:
    id = "title.decor"                     # 다른 규칙과 겹치면 임포트 때 오류
    label = "제목 장식"
    description = "제목 끝의 마침표·중복 공백을 정리합니다."
    fields = ("title",)                    # 고칠 컬럼 (EDITABLE_FIELDS 안에 있어야 함)
    default_risk = RISK_SAFE
    uses_context = False                   # 남의 글을 봐야 하면 True
    default_enabled = True                 # 실데이터 오탐이 많으면 False

    def inspect(self, paper: Dict[str, Any], ctx: Any = None) -> List[Issue]:
        raw = text(paper.get("title"))
        cleaned = re.sub(r"\s+", " ", raw).strip().rstrip(".")
        if not cleaned or cleaned == raw:
            return []                      # 고칠 것이 없으면 빈 목록

        return [
            Issue(
                rule_id=self.id,
                field="title",
                before=raw,
                after=cleaned,
                risk=RISK_SAFE,
                reason="제목 끝의 마침표와 중복 공백을 정리합니다.",
            )
        ]


RULES = (TitleDecorRule(),)
```

## 2. 등록

[`rules/__init__.py`](rules/__init__.py) 의 `_MODULES` 에 추가합니다.

```python
from .title import RULES as _TITLE_RULES

_MODULES: Sequence[Any] = (
    _JOURNAL_RULES,
    _AUTHOR_RULES,
    _MONTH_RULES,
    _IDENTIFIER_RULES,
    _YEAR_RULES,
    _PAGES_RULES,
    _TITLE_RULES,      # ← 여기
)
```

끝입니다. `GET /rules` 에 자동으로 나타나고, 설정 화면에 켜기/끄기 스위치가 생기며,
검사·필터·CSV·이력이 모두 그대로 동작합니다.

## 3. 지켜야 할 것

| 항목 | 이유 |
|---|---|
| `id` 는 `분야.이름` 꼴 (`journal.embedded_issue`) | 화면 필터·CSV·설정 키(`rule.<id>.enabled`)가 이 값을 씀 |
| `fields` 는 [`base.EDITABLE_FIELDS`](rules/base.py) 안에서만 | DB 갱신 화이트리스트와 어긋나면 적용이 조용히 무시됨 |
| `Issue` 의 `field` 도 `EDITABLE_FIELDS` 안에서만 | `Issue.__post_init__` 이 검증함 |
| `inspect()` 는 **고칠 것이 없으면 빈 목록** | 유령 항목(바뀌는 게 없는 이슈)이 목록에 뜨는 것을 막음 |
| `before` 는 **원본 그대로** 넣기 | `after == before` 판정이 여기 걸림 |
| 위험도는 아래 기준을 지키기 | 사용자가 "바로 고침"을 신뢰할 수 있어야 함 |

### 위험도 고르기

| 위험도 | 언제 | 화면 |
|---|---|---|
| `RISK_SAFE` | 값이 확실히 틀렸고 고치는 방법이 하나 | 체크박스 기본 켬, 바로 적용 |
| `RISK_CHECK` | 사람이 한 번 봐야 함 (표기 통일, 뒤바뀜 등) | 근거 문장 표시, 적용 가능 |
| `RISK_RISKY` | 제안값을 알 수 없음 (저자 오염, 누락) | **점선 인풋**, 사용자가 값을 넣어야 적용 |

`RISK_RISKY` 는 `after` 를 비워 두거나 문제 없는 값만 남긴 제안을 넣습니다.

## 4. 실데이터로 재 보기 (권장)

**단위 테스트만으로는 부족합니다.** `volume.issue_swapped` 는 테스트를 모두 통과했지만
권·호제와 통권제가 혼재된 표본에서는 정상 권호도 오탐으로 걸러졌습니다.
그래서 이 규칙은 `default_enabled = False` 로 기본 꺼짐이 되었습니다.

새 규칙을 넣었으면 **실제 서재로 한 번 재 보세요.**

```python
import sqlite3
from backend.addons.metaeditplus.rules import ShelfContext, inspect_paper

conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)   # 반드시 읽기 전용
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute(
    "SELECT * FROM papers WHERE COALESCE(is_deleted,0)=0 AND COALESCE(is_hidden,0)=0")]
conn.close()

ctx = ShelfContext.build(rows)
for row in rows:
    for issue in inspect_paper(row, None, ctx):
        if issue.rule_id == "내가_만든_규칙":
            print(row["title"], issue.before, "->", issue.after)
```

결과를 눈으로 확인해 **오탐이 절반을 넘으면** `default_enabled = False` 로 두고,
`description` 에 이유를 적어 사용자가 판단할 수 있게 하세요.

## 5. 서재 문맥이 필요할 때

"서재에서 가장 많이 쓴 표기"처럼 남의 글이 필요한 규칙은 `uses_context = True` 로 두고
`inspect(paper, ctx)` 의 `ctx` 를 씁니다. `ctx` 는 [`ShelfContext`](rules/base.py) 이며
검사 시작 때 **한 번만** 만들어집니다.

```python
class SpellingRule:
    uses_context = True

    def inspect(self, paper, ctx=None):
        if ctx is None:
            return []                       # 문맥 없이 부르면 아무것도 하지 않는다
        variants = ctx.journal_variants.get(normalize_journal_key(paper["journal"]), {})
        ...
```

**주의**: 문맥이 없을 때(`ctx is None`)는 반드시 빈 목록을 돌려주세요. 단위 테스트가
문맥 없이 규칙을 부르기 때문입니다.

## 6. 테스트

[`tests/test_metaeditplus_rules.py`](../../../tests/test_metaeditplus_rules.py) 에
케이스 표를 하나 추가합니다. 규칙은 "입력 → 기대 Issue" 표가 곧 계약입니다.

```python
class TestTitleDecorRule(unittest.TestCase):
    CASES = [
        ("조선 후기 사회사.", "조선 후기 사회사"),
        ("조선  후기", "조선 후기"),
    ]

    def test_cases(self):
        for raw, expected in self.CASES:
            issues = inspect_paper(_paper(title=raw))
            self.assertEqual(len(issues), 1, raw)
            self.assertEqual(issues[0].after, expected, raw)

    def test_clean_is_ignored(self):
        self.assertEqual(inspect_paper(_paper(title="조선 후기 사회사")), [])
```

## 7. 흔한 실수

| 증상 | 원인 |
|---|---|
| 규칙이 목록에 안 나옴 | `_MODULES` 에 모듈을 안 넣었거나 `RULES` 이름이 다름 |
| 임포트 때 `규칙 id 가 겹칩니다` | 다른 규칙과 `id` 가 같음 |
| 임포트 때 `고칠 수 없는 필드` | `Issue.field` 가 `EDITABLE_FIELDS` 밖 |
| 이슈가 뜨는데 적용해도 그대로 | `after` 가 `before` 와 같은 값 (또는 `fields` 불일치) |
| 테스트에서 `TypeError: inspect() takes 2 positional...` | `def inspect(self, paper, ctx=None)` 로 안 만듦 |
| 실제 서재에서 오탐이 쏟아짐 | 단위 테스트만 보고 `default_enabled` 를 켜 둠 — §4 로 다시 재기 |
