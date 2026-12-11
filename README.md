# Paperdana Essential Add-ons

Paperdana 공식 기본 애드온 5종을 관리하는 모노레포입니다.

## 포함 애드온

| ID | 이름 | 설명 |
|---|---|---|
| `ocr` | OCR | 텍스트 인식으로 스캔 PDF에 검색 가능한 텍스트 레이어를 추가합니다. |
| `citemap` | 인용 지도 | 서재 내 논문 간 인용 관계를 분석해 선행-후속 연구 흐름을 시각화합니다. |
| `shelfstats` | 서재 통계 | 서재 또는 개별 컬렉션의 서지사항 분포와 통계를 집계합니다. |
| `crossread` | 겹쳐 읽기 | 서재의 여러 문헌에서 공통 구절과 인용구를 탐색합니다. |
| `metaeditplus` | 서지정보 수정 플러스 | 규칙 기반으로 서지정보를 진단하고 일괄 정돈합니다. |

## 패키징 및 릴리즈

- 로컬 검증 및 패키징:
  ```bash
  python3 scripts/package_addon.py <addon_id>
  ```
- 릴리즈 태그 규칙: `addon-<id>-v<x.y.z>` (예: `addon-ocr-v0.0.14`)
  태그가 푸시되면 `.github/workflows/release-addon.yml`이 자동으로 ZIP 및 SHA-256 릴리즈를 생성합니다.

## 라이선스

AGPL-3.0 (자세한 내용은 `LICENSE` 및 각 애드온 폴더의 `addon.json` 참조)
