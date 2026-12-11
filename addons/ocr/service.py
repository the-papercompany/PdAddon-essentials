"""
OCR with Vision AI — 변환 (규격 v1: 본체 통로 sdk.papers 로 파일을 읽고 바꾼다).

- 원본 문서를 열어 OCR 할 쪽에만 보이지 않는 글자 층을 더한다(목차·주석·문서 정보가 그대로 남는다, v0.10.24).
- 글자를 얻은 쪽이 없으면 파일을 바꾸지 않는다.
- 바꿀 때는 sdk.papers.replace_pdf — 최초 원본은 <서재>/addons/ocr/originals/ 에 한 번 보관된다.
"""

import logging
import shutil
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import pymupdf as fitz

from backend.addons.sdk import Sdk

from .base import BaseOcrProvider
from .google_vision import GoogleVisionOcrProvider
from .hooks import provider_name as get_configured_provider
from .paddle_local import PaddleLocalOcrProvider
from .pdf_embedder import embed_ocr_text_to_page, render_page_image

logger = logging.getLogger("paperdana.addon.ocr.service")
sdk = Sdk("ocr")

MIN_DPI, MAX_DPI = 72, 400
TEXT_PAGE_MIN_CHARS = 50


def get_provider_instance(name: str = "google_vision", api_key: Optional[str] = None) -> BaseOcrProvider:
    clean_name = (name or "").strip().lower()
    if not clean_name:
        clean_name = get_configured_provider(sdk)
    if clean_name in ("google_vision", "google", "vision"):
        return GoogleVisionOcrProvider(api_key=api_key)
    if clean_name in ("paddle_local", "paddle", "paddleocr", "local", "rapidocr"):
        return PaddleLocalOcrProvider()
    raise ValueError(f"지원하지 않는 OCR 엔진입니다: {name}")


def migrate_legacy_originals() -> int:
    """0.0.2 까지는 원본을 <서재>/backups/ocr_orig/ 에 두었다 → <서재>/addons/ocr/originals/ 로 옮긴다(서재마다 한 번)."""
    lib_dir = sdk.library_dir(create=False)
    old = lib_dir.parent.parent / "backups" / "ocr_orig"
    if not old.is_dir():
        return 0
    new = lib_dir / "originals"
    moved = 0
    for f in old.iterdir():
        if not f.is_file():
            continue
        new.mkdir(parents=True, exist_ok=True)
        dest = new / f.name
        if dest.exists():
            continue
        try:
            shutil.move(str(f), str(dest))
            moved += 1
        except OSError as e:
            logger.warning("원본 옮기기 실패 %s: %s", f, e)
    try:
        if not any(old.iterdir()):
            old.rmdir()
    except OSError:
        pass
    if moved:
        logger.info("보관한 원본 %d개를 addons/ocr/originals/ 로 옮겼습니다.", moved)
    return moved


def _has_legacy_original(paper_id: int) -> bool:
    """0.0.2 이하 구 경로(backups/ocr_orig/)에 보관본이 있는지 읽기 전용으로 확인한다 (SEC-P2-01)."""
    lib_dir = sdk.library_dir(create=False)
    old = lib_dir.parent.parent / "backups" / "ocr_orig"
    if not old.is_dir():
        return False
    prefix = f"{int(paper_id)}_"
    try:
        return any(f.is_file() and f.name.startswith(prefix) for f in old.iterdir())
    except OSError as e:
        logger.debug("구 원본 폴더 확인 건너뜀: %s", e)
        return False


def _find_original_files(paper_id: int) -> List[Path]:
    """해당 논문의 보관된 원본 파일 경로 목록(현행 + 구 경로)을 반환한다."""
    files: List[Path] = []
    op = sdk.papers.original_path(paper_id)
    if op and op.is_file():
        files.append(op)
    prefix = f"{int(paper_id)}_"
    for folder in (
        sdk.library_dir(create=False) / "originals",
        sdk.library_dir(create=False).parent.parent / "backups" / "ocr_orig",
    ):
        if not folder.is_dir():
            continue
        try:
            for f in folder.iterdir():
                if f.is_file() and f.name.startswith(prefix) and f not in files:
                    files.append(f)
        except OSError as e:
            logger.debug("원본 보관 폴더 탐색 건너뜀 %s: %s", folder, e)
    return files


def list_backed_up_originals() -> Dict[str, Any]:
    """서재 안의 보관된 원본 PDF 목록과 총 용량을 반환한다."""
    lib_dir = sdk.library_dir(create=False)
    folders = [
        lib_dir / "originals",
        lib_dir.parent.parent / "backups" / "ocr_orig",
    ]
    seen_pids: set[int] = set()
    items: List[Dict[str, Any]] = []
    total_bytes = 0

    for folder in folders:
        if not folder.is_dir():
            continue
        try:
            entries = list(folder.iterdir())
        except OSError:
            continue
        for f in entries:
            if not f.is_file() or not f.name.lower().endswith(".pdf"):
                continue
            head, sep, tail = f.name.partition("_")
            if not sep or not head.isdigit():
                continue
            pid = int(head)
            if pid in seen_pids:
                continue
            seen_pids.add(pid)
            try:
                st = f.stat()
            except OSError:
                continue
            if st.st_size <= 0:
                continue
            paper = sdk.papers.get(pid)
            is_deleted = bool(paper and paper.get("is_deleted"))
            paper_exists = bool(paper and not is_deleted)
            title = (paper.get("title") or paper.get("filename") or tail) if paper else tail
            authors = (paper.get("authors") or "") if paper else ""
            year = (paper.get("year") or "") if paper else ""
            total_bytes += int(st.st_size)
            items.append({
                "paper_id": pid,
                "title": title,
                "authors": authors,
                "year": year,
                "backup_filename": tail or f.name,
                "file_size": int(st.st_size),
                "backed_up_at": float(st.st_mtime),
                "paper_exists": paper_exists,
                "is_deleted": is_deleted,
            })

    items.sort(key=lambda x: x["backed_up_at"], reverse=True)
    return {
        "items": items,
        "total_count": len(items),
        "total_bytes": total_bytes,
    }


def restore_backed_up_original(paper_id: int) -> Dict[str, Any]:
    """파일명이 바뀌었더라도 <논문id>_ 접두사로 보관된 원본 PDF를 찾아 복원하고 남은 중복 보관본도 정리한다."""
    migrate_legacy_originals()
    res = sdk.papers.restore_original(paper_id)
    for extra in _find_original_files(paper_id):
        try:
            extra.unlink(missing_ok=True)
        except OSError as e:
            logger.debug("추가 보관본 정리 건너뜀 %s: %s", extra.name, e)
    return res


def delete_backed_up_original(paper_id: int) -> Dict[str, Any]:
    """현재 논문 PDF는 그대로 두고 보관된 원본 백업 파일만 삭제한다."""
    files = _find_original_files(paper_id)
    if not files:
        raise FileNotFoundError(f"논문 #{paper_id}의 보관된 원본 파일을 찾을 수 없습니다.")
    removed = 0
    for f in files:
        try:
            f.unlink(missing_ok=True)
            removed += 1
        except OSError as e:
            logger.warning("보관본 파일 삭제 실패 #%d (%s): %s", paper_id, f.name, e)
            raise OSError("보관본 파일을 삭제하지 못했습니다(파일이 열려 있거나 잠겨 있을 수 있습니다).") from e
    return {"paper_id": int(paper_id), "removed_files": removed}


def delete_all_backed_up_originals() -> Dict[str, Any]:
    """서재 안의 모든 보관된 원본 백업 파일들을 일괄 삭제한다(현재 논문 PDF들은 그대로 유지)."""
    lib_dir = sdk.library_dir(create=False)
    folders = [
        lib_dir / "originals",
        lib_dir.parent.parent / "backups" / "ocr_orig",
    ]
    removed = 0
    for folder in folders:
        if not folder.is_dir():
            continue
        try:
            entries = list(folder.iterdir())
        except OSError as e:
            logger.debug("보관본 폴더 열기 건너뜀 %s: %s", folder.name, e)
            continue
        for f in entries:
            if not f.is_file() or not f.name.lower().endswith(".pdf"):
                continue
            head, sep, _ = f.name.partition("_")
            if not sep or not head.isdigit():
                continue
            try:
                f.unlink(missing_ok=True)
                removed += 1
            except OSError as e:
                logger.warning("보관본 전체 삭제 중 파일 삭제 실패 (%s): %s", f.name, e)
                raise OSError("일부 보관본 파일을 삭제하지 못했습니다(파일이 열려 있거나 잠겨 있을 수 있습니다).") from e
    return {"removed_files": removed}


def get_paper_ocr_info(paper_id: int) -> Dict[str, Any]:
    """논문의 스캔본 여부(1쪽 글자 수)와 보관한 원본이 있는지 (GET 전용: 쓰기 부수효과 없음)."""
    paper = sdk.papers.get(paper_id)
    if not paper:
        raise ValueError(f"논문 #{paper_id}을 찾을 수 없습니다.")
    path = sdk.papers.pdf_path(paper_id)
    page_count = paper.get("page_count", 0) or 0
    first_page_chars = 0
    if path:
        try:
            doc = fitz.open(str(path))
            page_count = len(doc)
            if page_count > 0:
                first_page_chars = len(doc[0].get_text("text").strip())
            doc.close()
        except Exception as e:
            logger.debug("PDF 를 살피지 못했습니다 #%d: %s", paper_id, e)
    return {
        "paper_id": paper_id,
        "title": paper.get("title") or paper.get("filename"),
        "filename": paper.get("filename"),
        "page_count": page_count,
        "is_scanned": bool(path) and first_page_chars < TEXT_PAGE_MIN_CHARS,
        "first_page_chars": first_page_chars,
        "has_backup": sdk.papers.has_original(paper_id) or _has_legacy_original(paper_id),
    }


def ocr_entire_pdf(
    paper_id: int,
    provider_name: str = "google_vision",
    lang: str = "ko",
    skip_pages_with_text: bool = True,
    dpi: int = 150,
    progress_callback: Optional[Callable[[int, int, str], None]] = None,
) -> Dict[str, Any]:
    """전체(또는 글자 없는) 쪽을 OCR 해 글자 층을 넣고 파일을 안전하게 바꾼다."""
    if not sdk.papers.get(paper_id):
        raise ValueError(f"논문 #{paper_id}을 찾을 수 없습니다.")
    target = sdk.papers.pdf_path(paper_id)
    if not target:
        raise FileNotFoundError(f"논문 #{paper_id}의 디스크 파일을 찾을 수 없습니다.")
    migrate_legacy_originals()

    dpi = max(MIN_DPI, min(MAX_DPI, int(dpi or 150)))
    provider = get_provider_instance(provider_name)
    avail, reason = provider.is_available()
    if not avail:
        raise ValueError(f"OCR 엔진({provider.display_name})을 쓸 수 없습니다: {reason}")
    logger.info("[OCR] 논문 #%d (%s) 변환 시작 (언어=%s)", paper_id, target.name, lang)

    src_doc = fitz.open(str(target))
    total = len(src_doc)
    if total <= 0:
        src_doc.close()
        raise ValueError("PDF 파일의 쪽 수가 0입니다.")
    processed: List[int] = []
    skipped: List[int] = []
    failed: List[Dict[str, Any]] = []
    total_words = 0
    tmp: Optional[Path] = None
    try:
        try:
            for i in range(total):
                page = src_doc[i]
                existing = page.get_text("text").strip()
                if skip_pages_with_text and len(existing) >= TEXT_PAGE_MIN_CHARS:
                    skipped.append(i + 1)
                    if progress_callback:
                        progress_callback(i + 1, total, f"{i + 1}쪽: 글자가 있어 건너뜀")
                    continue
                if progress_callback:
                    progress_callback(i + 1, total, f"{i + 1}쪽 읽는 중")
                img, w, h = render_page_image(page, dpi=dpi)
                res = provider.extract_page(image_bytes=img, page_no=i + 1, lang=lang)
                if progress_callback:
                    progress_callback(i + 1, total, f"{i + 1}쪽 읽는 중")
                if res.success:
                    res.img_width, res.img_height = w, h
                    total_words += embed_ocr_text_to_page(page, res)
                    processed.append(i + 1)
                else:
                    failed.append({"page": i + 1, "error": res.error})
                    logger.warning("[OCR Service] 쪽 %d/%d OCR 실패: %s", i + 1, total, res.error)
            if not processed:
                detail = "; ".join(f"{f['page']}쪽: {f['error']}" for f in failed[:3])
                if failed:
                    raise ValueError(f"OCR 로 글자를 얻은 쪽이 없어 파일을 바꾸지 않았습니다. {detail}")
                raise ValueError("모든 쪽에 이미 글자가 있어 OCR 할 쪽이 없습니다.")
            # 같은 폴더의 임시 파일(.pdf 로 두지 않는다 — 서재 스캔이 새 논문으로 잡지 않게)
            with tempfile.NamedTemporaryFile(prefix=f".pd_ocr_{paper_id}_", suffix=".pdf.tmp",
                                             dir=str(target.parent), delete=False) as tf:
                tmp = Path(tf.name)
            src_doc.save(str(tmp), garbage=1, deflate=True)
        finally:
            src_doc.close()

        sdk.papers.replace_pdf(paper_id, tmp, keep_original=True)
    finally:
        if tmp is not None:
            try:
                tmp.unlink(missing_ok=True)
            except OSError as e:
                logger.debug("OCR 임시 파일 정리 건너뜀: %s", e)
    return {
        "paper_id": paper_id,
        "total_pages": total,
        "processed_pages_count": len(processed),
        "skipped_pages_count": len(skipped),
        "processed_pages": processed,
        "skipped_pages": skipped,
        "failed_pages": failed,
        "total_words_embedded": total_words,
    }
