"""
Paperdana Searchable PDF Text Layer Embedder.
Add-on module inserting invisible text (render_mode=3) into PyMuPDF pages.
"""

import logging
from typing import Optional, Tuple

import pymupdf as fitz

from .base import PageOcrResult, BaseOcrProvider

logger = logging.getLogger("paperdana.addons.ocr.embedder")

_CJK_FONT_BUFFER: Optional[bytes] = None


def get_cjk_font_buffer() -> bytes:
    """PyMuPDF 내장 Droid Sans Fallback CJK 폰트 버퍼를 캐싱하여 반환."""
    global _CJK_FONT_BUFFER
    if _CJK_FONT_BUFFER is None:
        try:
            f = fitz.Font("cjk")
            _CJK_FONT_BUFFER = bytes(f.buffer)
        except Exception as e:
            logger.warning("fitz.Font('cjk') 로드 실패 (%s), 윈도우 시스템 폰트 탐색...", e)
            from pathlib import Path
            for wf in [r"C:\Windows\Fonts\malgun.ttf", r"C:\Windows\Fonts\batang.ttc"]:
                if Path(wf).exists():
                    _CJK_FONT_BUFFER = Path(wf).read_bytes()
                    break
    if _CJK_FONT_BUFFER is None:
        raise RuntimeError("사용 가능한 CJK 폰트를 찾을 수 없습니다.")
    return _CJK_FONT_BUFFER


def render_page_image(page: fitz.Page, dpi: int = 150) -> Tuple[bytes, int, int]:
    """
    PDF 페이지를 OCR용 이미지 바이트(PNG)로 렌더링.
    반환: (image_bytes, width, height)
    """
    pix = page.get_pixmap(dpi=dpi)
    img_bytes = pix.tobytes("png")
    return img_bytes, pix.width, pix.height


def embed_ocr_text_to_page(
    page: fitz.Page,
    ocr_result: PageOcrResult,
    fontname: str = "pd_cjk",
) -> int:
    """
    단일 PDF 페이지에 투명 텍스트 레이어(render_mode=3)를 삽입한다.
    이미지 픽셀 좌표를 PDF 포인트 좌표로 비례 변환하여 정확한 위치에 글자를 배치한다.
    반환: 성공적으로 삽입된 단어 개수
    """
    if not ocr_result.words or not ocr_result.success:
        return 0

    page_rect = page.rect
    img_w = float(ocr_result.img_width or page_rect.width)
    img_h = float(ocr_result.img_height or page_rect.height)

    scale_x = page_rect.width / img_w if img_w > 0 else 1.0
    scale_y = page_rect.height / img_h if img_h > 0 else 1.0

    # 페이지에 CJK 폰트 등록 (한글/한자/일본어 지원)
    try:
        font_buf = get_cjk_font_buffer()
        page.insert_font(fontname=fontname, fontbuffer=font_buf)
    except Exception as e:
        # 이미 등록된 경우 등 무시
        logger.debug("Font insertion notice: %s", e)

    embedded_count = 0

    for word in ocr_result.words:
        w_text = word.text.strip()
        if not w_text:
            continue

        pdf_x0 = word.x0 * scale_x
        pdf_y0 = word.y0 * scale_y
        pdf_x1 = word.x1 * scale_x
        pdf_y1 = word.y1 * scale_y

        rect = fitz.Rect(pdf_x0, pdf_y0, pdf_x1, pdf_y1)
        if rect.width <= 0 or rect.height <= 0:
            continue

        # 단어 또는 단일 글자 크기에 맞춘 폰트 크기 산출
        if len(w_text) == 1:
            fontsize = max(5.0, min(rect.height * 0.9, rect.width * 1.1, 48.0))
        else:
            fontsize = max(5.0, min(rect.height * 0.85, 48.0))

        # render_mode=3: Neither fill nor stroke text (투명 글자, 검색 및 드래그 복사만 가능)
        try:
            rc = page.insert_textbox(
                rect,
                w_text,
                fontname=fontname,
                fontsize=fontsize,
                render_mode=3,
            )
            if rc < 0:
                # 박스 너비/높이에 살짝 넘치는 경우 포인트 기반 삽입으로 대체
                baseline_y = max(pdf_y0 + fontsize, pdf_y1 - 1.0)
                page.insert_text(
                    fitz.Point(pdf_x0, baseline_y),
                    w_text,
                    fontname=fontname,
                    fontsize=fontsize,
                    render_mode=3,
                )
            embedded_count += 1
        except Exception:
            # 포인트 기반 단독 삽입 재시도
            try:
                baseline_y = max(pdf_y0 + fontsize, pdf_y1 - 1.0)
                page.insert_text(
                    fitz.Point(pdf_x0, baseline_y),
                    w_text,
                    fontname=fontname,
                    fontsize=fontsize,
                    render_mode=3,
                )
                embedded_count += 1
            except Exception as e2:
                logger.debug("Word embedding failed for %r on page %d: %s", w_text, page.number + 1, e2)

    return embedded_count


def process_single_page_searchable(
    page: fitz.Page,
    provider: BaseOcrProvider,
    lang: str = "ko",
    is_vertical: bool = False,
    dpi: int = 150,
) -> PageOcrResult:
    """
    페이지 이미지를 렌더링하고 OCR을 수행한 뒤, 해당 페이지에 투명 글자 레이어를 삽입한다.
    """
    img_bytes, w, h = render_page_image(page, dpi=dpi)
    res = provider.extract_page(
        image_bytes=img_bytes,
        page_no=page.number + 1,
        lang=lang,
        is_vertical=is_vertical,
    )
    if res.success:
        if not res.img_width:
            res.img_width = w
            res.img_height = h
        embed_ocr_text_to_page(page, res)
    return res


# Backward compatibility alias
create_searchable_pdf_page = process_single_page_searchable
