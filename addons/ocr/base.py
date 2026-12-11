"""
Paperdana OCR Provider Base Interface & Data Structures.
Add-on module for Searchable PDF OCR processing.
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import List, Tuple


@dataclass
class WordBox:
    """단어 또는 어절 단위 텍스트와 좌표 (픽셀 또는 정규화 좌표)."""
    text: str
    x0: float
    y0: float
    x1: float
    y1: float

    @property
    def width(self) -> float:
        return max(0.0, self.x1 - self.x0)

    @property
    def height(self) -> float:
        return max(0.0, self.y1 - self.y0)


@dataclass
class PageOcrResult:
    """단일 페이지 OCR 추출 결과."""
    page_no: int
    full_text: str = ""
    words: List[WordBox] = field(default_factory=list)
    img_width: int = 0
    img_height: int = 0
    error: str = ""

    @property
    def success(self) -> bool:
        return bool(self.full_text and not self.error)


class BaseOcrProvider(ABC):
    """OCR 엔진 추상 인터페이스."""

    @property
    @abstractmethod
    def name(self) -> str:
        """엔진 식별자 (예: 'google_vision', 'tesseract')."""
        pass

    @property
    @abstractmethod
    def display_name(self) -> str:
        """UI 노출용 이름 (예: 'Google Cloud Vision API', 'Tesseract (로컬)')."""
        pass

    @abstractmethod
    def is_available(self) -> Tuple[bool, str]:
        """엔진 가용성 점검. (가능 여부, 불가능 시 사유 안내문)."""
        pass

    @abstractmethod
    def extract_page(
        self,
        image_bytes: bytes,
        page_no: int = 1,
        lang: str = "ko",
        is_vertical: bool = False,
    ) -> PageOcrResult:
        """
        페이지 이미지 바이트(PNG/JPEG)에서 단어별 좌표 및 전체 텍스트 추출.
        """
        pass
