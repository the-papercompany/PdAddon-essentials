"""
서지정보 수정 플러스 (MetaEditPlus) — 학술지명 및 권호수 분리 알고리즘.
"""

import re


def split_embedded_journal_and_issue(journal: str | None) -> tuple[str, str | None, str | None]:
    """
    학술지 문자열에 섞인 권·호수를 분리하여 (정돈된_학술지명, 권, 호) 튜플로 반환합니다.
    분리할 수 없거나 해당사항이 없으면 (원본, None, None)을 반환합니다.

    반환 형식: (clean_journal, volume, issue)
    """
    if not journal:
        return "", None, None
    s = str(journal).strip()
    if not s or s.lower() == "unknown":
        return s, None, None

    # 1. Western Vol X No Y (or Vol X, No Y)
    m = re.search(r'(?:[\s,]+)(?:vol\.?|volume)\s*(\d+)(?:\s*(?:no\.?|number|issue)\s*(\d+(?:[-/·~]\d+)?))?\s*$', s, re.IGNORECASE)
    if m:
        base = s[:m.start()].strip(' ,')
        return base, m.group(1), m.group(2)

    m = re.search(r'(?:[\s,]+)(?:no\.?|number|issue)\s*(\d+(?:[-/·~]\d+)?)\s*$', s, re.IGNORECASE)
    if m:
        base = s[:m.start()].strip(' ,')
        return base, None, m.group(1)

    # 2. Western/Generic Vol(Issue) like 50(3)
    m = re.search(r'(?:[\s,]+)(\d+)\s*\(\s*(\d+(?:[-/·~]\d+)?)\s*\)\s*$', s)
    if m:
        base = s[:m.start()].strip(' ,')
        return base, m.group(1), m.group(2)

    # 3. Korean Vol + Issue: 15권 3호, 15집 3호, 제15집 제3호
    m = re.search(r'(?:[\s,]+)(?:제\s*)?(\d+)\s*(?:권|집|輯)\s*(?:제\s*)?(\d+(?:[-/·~]\d+)?)\s*호?\s*$', s)
    if m:
        base = s[:m.start()].strip(' ,')
        return base, m.group(1), m.group(2)

    # 4. Korean 통권: 통권 136호
    m = re.search(r'(?:[\s,]+)통권\s*(\d+(?:[-/·~]\d+)?)\s*호?\s*$', s)
    if m:
        base = s[:m.start()].strip(' ,')
        return base, None, m.group(1)

    # 5. Korean single unit: 44호, 제44호, 150집, 15권
    m = re.search(r'(?:[\s,]+)(?:제\s*)?(\d+(?:[-/·~]\d+)?)\s*(권|집|輯|호)\s*$', s)
    if m:
        base = s[:m.start()].strip(' ,')
        unit = m.group(2)
        val = m.group(1)
        if unit in ('호', '집', '輯'):
            return base, None, val
        else:  # 권
            return base, val, None

    # 6. Parenthesized number at end: (44), (44호), (제44호)
    m = re.search(r'\s*\(\s*(?:제\s*)?(\d+(?:[-/·~]\d+)?)\s*(?:호|집|권)?\s*\)\s*$', s)
    if m:
        base = s[:m.start()].strip(' ,')
        return base, None, m.group(1)

    # 7. Trailing pure number: "역사와 현실 44", "진단학보 110"
    m = re.search(r'(?:[\s,]+)(\d{1,4})\s*$', s)
    if m:
        base = s[:m.start()].strip(' ,')
        if len(base) >= 2:
            return base, None, m.group(1)

    return s, None, None
