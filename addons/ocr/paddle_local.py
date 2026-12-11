"""
Paperdana Local PaddleOCR Provider (Lightweight ONNX Runtime via RapidOCR).
- Runs PP-OCRv5 (Korean) and PP-OCRv6 (Multilingual CJK / English / Japanese / Hanja) locally on CPU.
- For Korean ('ko'), combines PP-OCRv5 Korean recognition with PP-OCRv6 Hanja gap-filling on shared text detection boxes.
"""

from __future__ import annotations

import copy
import importlib.util
import logging
import re
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .base import BaseOcrProvider, PageOcrResult, WordBox

logger = logging.getLogger("paperdana.addons.ocr.paddle_local")

_ENGINE_LOCK = threading.Lock()
_INSTALL_LOCK = threading.Lock()
_KO_ENGINE: Any = None
_CJK_ENGINE: Any = None
_RAPIDOCR_SPEC = "rapidocr==3.4.0"
_ONNXRUNTIME_SPEC = "onnxruntime==1.21.0"
_SUBPROCESS_WIN_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0

_HANJA_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_WIN_PATH_RE = re.compile(r"[A-Za-z]:\\(?:[^\\/:*?\"<>|\r\n'\"]+\\)*([^\\/:*?\"<>|\r\n'\"]+)")
_UNIX_PATH_RE = re.compile(r"(?<![A-Za-z0-9_:])/(?:[\w.\- ()]+/){2,}([\w.\- ()]+)")


def _redact_paths(msg: Any) -> str:
    """오류 메시지에서 서버 로컬 디렉터리 절대 경로를 제거하고 파일명만 남긴다."""
    s = str(msg or "").strip()
    if not s:
        return ""
    s = _WIN_PATH_RE.sub(r"\1", s)
    s = _UNIX_PATH_RE.sub(r"\1", s)
    return s


def _local_disabled_marker() -> Path:
    from backend.addons.sdk import Sdk

    return Sdk("ocr").pc_dir(create=True) / "local_engine_uninstalled"


def _is_rapidocr_package_healthy() -> bool:
    """rapidocr 패키지뿐 아니라 필수 설정 파일(config.yaml)이 실제로 디스크에 존재하는지 확인한다."""
    if importlib.util.find_spec("onnxruntime") is None:
        return False
    spec = importlib.util.find_spec("rapidocr")
    if spec is None or not spec.origin:
        return False
    pkg_dir = Path(spec.origin).parent
    return (pkg_dir / "config.yaml").is_file() and (pkg_dir / "default_models.yaml").is_file()


def _purge_sys_modules_prefix(prefix: str) -> None:
    """같은 프로세스 내에서 삭제 후 재설치할 때 sys.modules에 남은 구 모듈 캐시를 비운다."""
    for k in list(sys.modules.keys()):
        if k == prefix or k.startswith(f"{prefix}."):
            sys.modules.pop(k, None)
    importlib.invalidate_caches()


def is_local_engine_installed() -> bool:
    """rapidocr 및 onnxruntime 패키지가 온전히 설치되어 있고 사용자가 제거하지 않았는지 확인한다."""
    if _local_disabled_marker().exists():
        return False
    return _is_rapidocr_package_healthy()


def _reset_cached_engines() -> None:
    global _KO_ENGINE, _CJK_ENGINE
    with _ENGINE_LOCK:
        _KO_ENGINE = None
        _CJK_ENGINE = None


def _get_cjk_engine() -> Any:
    """다국어(한자·일본어·중국어 번체·영어) PP-OCRv6 ONNX 엔진 싱글톤."""
    global _CJK_ENGINE
    if _CJK_ENGINE is not None:
        return _CJK_ENGINE
    with _ENGINE_LOCK:
        if _CJK_ENGINE is None:
            from rapidocr import RapidOCR
            _CJK_ENGINE = RapidOCR(params={"Global.log_level": "warning"})
    return _CJK_ENGINE


def _get_ko_engine() -> Any:
    """한국어 PP-OCRv5 ONNX 엔진 싱글톤."""
    global _KO_ENGINE
    if _KO_ENGINE is not None:
        return _KO_ENGINE
    with _ENGINE_LOCK:
        if _KO_ENGINE is None:
            from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR
            _KO_ENGINE = RapidOCR(
                params={
                    "Global.log_level": "warning",
                    "Rec.ocr_version": OCRVersion.PPOCRV5,
                    "Rec.model_type": ModelType.MOBILE,
                    "Rec.lang_type": LangRec.KOREAN,
                }
            )
    return _KO_ENGINE


def _poly_to_rect(poly: Any) -> Optional[Tuple[float, float, float, float]]:
    """4점 폴리곤 [[x0,y0], ...]을 (min_x, min_y, max_x, max_y)로 변환한다."""
    try:
        pts = list(poly)
        if len(pts) < 2:
            return None
        xs = [float(p[0]) for p in pts]
        ys = [float(p[1]) for p in pts]
        x0, x1 = min(xs), max(xs)
        y0, y1 = min(ys), max(ys)
        if x1 <= x0 or y1 <= y0:
            return None
        return x0, y0, x1, y1
    except Exception:
        return None


def _boxes_overlap(a: Tuple[float, float, float, float], b: Tuple[float, float, float, float]) -> bool:
    """같은 줄 안에서 두 단어 박스가 가로·세로로 겹치는지 판정한다."""
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    inter_x = max(0.0, min(ax1, bx1) - max(ax0, bx0))
    inter_y = max(0.0, min(ay1, by1) - max(ay0, by0))
    if inter_x <= 0.0 or inter_y <= 0.0:
        return False
    min_w = max(1.0, min(ax1 - ax0, bx1 - bx0))
    min_h = max(1.0, min(ay1 - ay0, by1 - by0))
    return (inter_x / min_w) >= 0.25 and (inter_y / min_h) >= 0.3


def _append_word_or_vertical_chars(
    words: List[WordBox],
    text: str,
    rect: Tuple[float, float, float, float],
    is_vertical: bool = False,
) -> None:
    clean = text.strip()
    if not clean:
        return
    x0, y0, x1, y1 = rect
    w_w = x1 - x0
    w_h = y1 - y0
    word_is_vert = is_vertical or (w_h > w_w * 1.25 and len(clean) > 1)
    if word_is_vert and len(clean) > 1:
        n_sym = len(clean)
        slice_h = w_h / n_sym
        for idx, ch in enumerate(clean):
            ch_s = ch.strip()
            if not ch_s:
                continue
            sy0 = y0 + idx * slice_h
            sy1 = sy0 + slice_h
            if x1 > x0 and sy1 > sy0:
                words.append(WordBox(text=ch_s, x0=x0, y0=sy0, x1=x1, y1=sy1))
    else:
        words.append(WordBox(text=clean, x0=x0, y0=y0, x1=x1, y1=y1))


def _extract_word_tuples_from_output(ocr_out: Any) -> List[List[Tuple[str, float, Tuple[float, float, float, float]]]]:
    """RapidOCROutput에서 줄별 [(text, score, (x0, y0, x1, y1)), ...] 리스트를 추출한다."""
    lines: List[List[Tuple[str, float, Tuple[float, float, float, float]]]] = []
    word_results = getattr(ocr_out, "word_results", None) or ()
    boxes = getattr(ocr_out, "boxes", None)
    txts = getattr(ocr_out, "txts", None) or ()
    scores = getattr(ocr_out, "scores", None) or ()

    has_valid_word_results = bool(word_results) and any(
        line and not (len(line) == 3 and isinstance(line[0], str) and line[2] is None)
        for line in word_results
    )

    if has_valid_word_results:
        for line in word_results:
            if not line:
                continue
            if len(line) == 3 and isinstance(line[0], str):
                continue
            line_items: List[Tuple[str, float, Tuple[float, float, float, float]]] = []
            for item in line:
                if not isinstance(item, (tuple, list)) or len(item) < 3:
                    continue
                txt, sc, poly = str(item[0] or "").strip(), float(item[1] or 0.0), item[2]
                if not txt or poly is None:
                    continue
                rect = _poly_to_rect(poly)
                if rect:
                    line_items.append((txt, sc, rect))
            if line_items:
                lines.append(line_items)
        if lines:
            return lines

    # 폴백: 줄 단위 boxes + txts
    if boxes is not None and txts:
        for idx, txt in enumerate(txts):
            clean = str(txt or "").strip()
            if not clean or idx >= len(boxes):
                continue
            rect = _poly_to_rect(boxes[idx])
            sc = float(scores[idx]) if idx < len(scores) else 1.0
            if rect:
                lines.append([(clean, sc, rect)])
    return lines


def _is_pip_available() -> bool:
    """현재 Python 런타임에 pip 패키지가 존재하는지 확인한다."""
    if "pip" in sys.modules:
        return True
    try:
        import importlib.machinery
        return importlib.machinery.PathFinder.find_spec("pip") is not None
    except Exception:
        return False


def get_local_engine_install_restriction() -> Optional[Dict[str, str]]:
    """현재 실행 환경이 로컬 OCR 엔진 런타임 설치(pip)를 지원하지 않는 경우 사유를 반환한다 (AUD-P1-01)."""
    try:
        from backend.config import is_store_distribution
        if is_store_distribution():
            return {
                "code": "store_restricted",
                "message": "Microsoft Store 버전에서는 로컬 OCR 엔진의 추가 설치가 지원되지 않습니다. 클라우드 OCR을 사용하거나 공식 홈페이지 설치 버전을 이용해 주세요.",
            }
    except Exception as exc:
        logger.debug("배포 채널 확인 건너뜀: %s", exc)
    if not _is_pip_available():
        return {
            "code": "pip_unavailable",
            "message": "현재 실행 환경에서는 로컬 OCR 엔진 자동 설치(pip)를 지원하지 않습니다. 클라우드 OCR을 사용해 주세요.",
        }
    return None


def get_local_engine_status() -> Dict[str, Any]:
    """로컬 PaddleOCR(ONNX) 엔진 설치 및 준비 상태를 반환한다."""
    installed = is_local_engine_installed()
    if not installed:
        restriction = get_local_engine_install_restriction()
        if restriction:
            return {
                "installed": False,
                "ready": False,
                "can_install": False,
                "code": restriction["code"],
                "message": restriction["message"],
            }
        return {
            "installed": False,
            "ready": False,
            "can_install": True,
            "code": "not_installed",
            "message": "미설치",
        }
    return {
        "installed": True,
        "ready": True,
        "can_install": True,
        "code": "ok",
        "message": "사용 가능",
    }


def setup_local_engine(install_if_missing: bool = True) -> Dict[str, Any]:
    """로컬 PaddleOCR(rapidocr + onnxruntime) 패키지 설치 및 모델 워밍업을 수행한다."""
    if not _INSTALL_LOCK.acquire(blocking=False):
        return {
            "ok": False,
            "installed": is_local_engine_installed(),
            "code": "busy",
            "message": "이미 로컬 OCR 엔진 설치 또는 제거 작업이 진행 중입니다.",
        }
    try:
        try:
            _local_disabled_marker().unlink(missing_ok=True)
        except OSError as e:
            logger.debug("로컬 엔진 마커 정리 건너뜀: %s", e)
        if not _is_rapidocr_package_healthy():
            if not install_if_missing:
                return {
                    "ok": False,
                    "installed": False,
                    "code": "not_installed",
                    "message": "로컬 PaddleOCR 엔진이 설치되어 있지 않습니다.",
                }
            restriction = get_local_engine_install_restriction()
            if restriction:
                return {
                    "ok": False,
                    "installed": False,
                    "can_install": False,
                    "code": restriction["code"],
                    "message": restriction["message"],
                }
            try:
                _reset_cached_engines()
                _purge_sys_modules_prefix("rapidocr")
                ort_present = importlib.util.find_spec("onnxruntime") is not None
                ort_loaded = "onnxruntime" in sys.modules
                if not ort_present and not ort_loaded:
                    cmd = [sys.executable, "-m", "pip", "install", _RAPIDOCR_SPEC, _ONNXRUNTIME_SPEC, "--quiet"]
                else:
                    cmd = [sys.executable, "-m", "pip", "install", "--upgrade", "--force-reinstall", "--no-deps", _RAPIDOCR_SPEC, "--quiet"]
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=300,
                    check=False,
                    creationflags=_SUBPROCESS_WIN_FLAGS,
                )
                if proc.returncode != 0 or not _is_rapidocr_package_healthy():
                    fallback_cmd = (
                        [sys.executable, "-m", "pip", "install", "--upgrade", _RAPIDOCR_SPEC, "--quiet"]
                        if ort_loaded
                        else [sys.executable, "-m", "pip", "install", "--upgrade", "--force-reinstall", _RAPIDOCR_SPEC, _ONNXRUNTIME_SPEC, "--quiet"]
                    )
                    proc = subprocess.run(
                        fallback_cmd,
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=300,
                        check=False,
                        creationflags=_SUBPROCESS_WIN_FLAGS,
                    )
                if proc.returncode != 0:
                    err_tail = _redact_paths((proc.stderr or proc.stdout or "").strip())[-240:]
                    return {
                        "ok": False,
                        "installed": False,
                        "code": "install_failed",
                        "message": f"패키지 설치 실패: {err_tail or f'코드 {proc.returncode}'}",
                    }
                _purge_sys_modules_prefix("rapidocr")
                _reset_cached_engines()
            except Exception as e:
                logger.warning("PaddleLocalOcrProvider install failed: %s", e)
                return {
                    "ok": False,
                    "installed": False,
                    "code": "install_failed",
                    "message": f"패키지 설치 중 오류: {_redact_paths(e)}",
                }

        if not is_local_engine_installed():
            return {
                "ok": False,
                "installed": False,
                "code": "not_installed",
                "message": "패키지 설치 후에도 모듈을 불러오지 못했습니다.",
            }

        return PaddleLocalOcrProvider().check_connection()
    finally:
        _INSTALL_LOCK.release()


def uninstall_local_engine() -> Dict[str, Any]:
    """로컬 PaddleOCR ONNX 모델 파일 및 rapidocr 패키지를 제거한다."""
    if not _INSTALL_LOCK.acquire(blocking=False):
        return {
            "ok": False,
            "installed": is_local_engine_installed(),
            "code": "busy",
            "message": "이미 로컬 OCR 엔진 설치 또는 제거 작업이 진행 중입니다.",
        }
    try:
        _reset_cached_engines()
        removed_models = 0
        pkg_dir: Optional[Path] = None
        try:
            spec = importlib.util.find_spec("rapidocr")
            if spec and spec.origin:
                pkg_dir = Path(spec.origin).parent
                models_dir = pkg_dir / "models"
                if models_dir.is_dir():
                    for f in models_dir.glob("*"):
                        if f.is_file() and f.suffix.lower() in (".onnx", ".txt", ".yml", ".yaml"):
                            try:
                                f.unlink()
                                removed_models += 1
                            except OSError as e:
                                logger.debug("모델 파일 삭제 건너뜀 %s: %s", f.name, e)
        except Exception as e:
            logger.debug("모델 파일 정리 중 예외: %s", e)

        try:
            subprocess.run(
                [sys.executable, "-m", "pip", "uninstall", "-y", "rapidocr", "--quiet"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
                check=False,
                creationflags=_SUBPROCESS_WIN_FLAGS,
            )
        except Exception as e:
            logger.debug("rapidocr pip uninstall 건너뜀: %s", e)

        if pkg_dir and pkg_dir.is_dir():
            # DB-07: Never rmtree site-packages if rapidocr were ever a single-file module
            if pkg_dir.name == "rapidocr" and (pkg_dir / "__init__.py").is_file():
                import shutil

                shutil.rmtree(pkg_dir, ignore_errors=True)
            else:
                logger.warning("rapidocr 패키지 디렉터리 검증 실패로 rmtree를 건너뜁니다: %s", pkg_dir.name)

        _purge_sys_modules_prefix("rapidocr")

        try:
            _local_disabled_marker().write_text("uninstalled", encoding="utf-8")
        except OSError as e:
            logger.debug("로컬 엔진 제거 마커 기록 실패: %s", e)

        return {
            "ok": True,
            "installed": False,
            "removed_models": removed_models,
            "code": "uninstalled",
            "message": "미설치",
        }
    finally:
        _INSTALL_LOCK.release()


class PaddleLocalOcrProvider(BaseOcrProvider):
    """PaddleOCR (PP-OCRv5/v6 ONNX) 로컬 엔진."""

    @property
    def name(self) -> str:
        return "paddle_local"

    @property
    def display_name(self) -> str:
        return "PaddleOCR (로컬)"

    def is_available(self) -> Tuple[bool, str]:
        if not is_local_engine_installed():
            return False, "로컬 PaddleOCR 엔진이 설치되어 있지 않습니다. 애드온의 [설정…]에서 설치해 주세요."
        return True, "사용 가능"

    def check_connection(self) -> Dict[str, Any]:
        """로컬 엔진 및 한국어·다국어 ONNX 모델을 초기화하고 작은 이미지로 동작을 검증한다."""
        avail, reason = self.is_available()
        if not avail:
            return {"ok": False, "installed": False, "code": "not_installed", "message": reason}
        try:
            import pymupdf as fitz

            pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 32, 32), 0)
            pix.clear_with(255)
            img = pix.tobytes("png")
            ko_eng = _get_ko_engine()
            cjk_eng = _get_cjk_engine()
            ko_eng(img)
            cjk_eng(img)
            return {
                "ok": True,
                "installed": True,
                "code": "ok",
                "message": "준비됨",
            }
        except Exception as e:
            logger.warning("PaddleLocalOcrProvider check failed: %s", e)
            return {
                "ok": False,
                "installed": is_local_engine_installed(),
                "code": "error",
                "message": f"로컬 엔진 초기화 오류: {_redact_paths(e)}",
            }

    def _run_korean_hybrid(self, image_bytes: bytes) -> List[List[Tuple[str, float, Tuple[float, float, float, float]]]]:
        """한국어(PP-OCRv5) 인식 결과를 기본으로 하고, 빈 자리의 한자(漢字)를 다국어(PP-OCRv6) 모델로 보완한다."""
        ko_eng = _get_ko_engine()
        cjk_eng = _get_cjk_engine()

        with _ENGINE_LOCK:
            ko_eng.update_params(return_word_box=True)
            cjk_eng.update_params(return_word_box=True)
            ori_img = ko_eng.load_img(image_bytes)
            proc_img, op_record = ko_eng.preprocess_img(ori_img)
            det_res, cls_res, rec_ko, crops = ko_eng.run_ocr_steps(proc_img, op_record)
            if det_res.boxes is None or not crops:
                return []

            cls_imgs = cls_res.img_list if getattr(cls_res, "img_list", None) is not None else crops
            try:
                rec_cjk = cjk_eng.recognize_txt(cls_imgs)
            except Exception:
                rec_cjk = None

            out_ko = ko_eng.build_final_output(
                ori_img, copy.deepcopy(det_res), cls_res, rec_ko, copy.deepcopy(crops), op_record
            )
            out_cjk = (
                cjk_eng.build_final_output(
                    ori_img, copy.deepcopy(det_res), cls_res, rec_cjk, copy.deepcopy(crops), op_record
                )
                if rec_cjk is not None
                else None
            )

        ko_lines = _extract_word_tuples_from_output(out_ko)
        if out_cjk is None:
            return ko_lines

        cjk_lines = _extract_word_tuples_from_output(out_cjk)
        if not cjk_lines:
            return ko_lines

        all_ko_boxes = [item[2] for line in ko_lines for item in line]
        hanja_candidates: List[Tuple[str, float, Tuple[float, float, float, float]]] = []
        for line in cjk_lines:
            for txt, sc, rect in line:
                if sc < 0.70 or not _HANJA_RE.search(txt):
                    continue
                if not any(_boxes_overlap(rect, kb) for kb in all_ko_boxes):
                    hanja_candidates.append((txt, sc, rect))

        if not hanja_candidates:
            return ko_lines

        if not ko_lines:
            return [sorted(hanja_candidates, key=lambda x: x[2][0])]

        # 각 한자 토큰을 세로 위치(y 중심)가 가장 가까운 줄에 끼워 넣고 x 좌표 순으로 정렬
        merged_lines = [list(line) for line in ko_lines]
        unmatched: List[Tuple[str, float, Tuple[float, float, float, float]]] = []
        for cand in hanja_candidates:
            _, _, (cx0, cy0, cx1, cy1) = cand
            cy = (cy0 + cy1) * 0.5
            ch = max(1.0, cy1 - cy0)
            best_idx = -1
            best_dist = float("inf")
            for idx, line in enumerate(merged_lines):
                ly0 = min(r[2][1] for r in line)
                ly1 = max(r[2][3] for r in line)
                ly = (ly0 + ly1) * 0.5
                lh = max(ch, ly1 - ly0)
                dist = abs(cy - ly)
                if dist <= lh * 0.85 and dist < best_dist:
                    best_dist = dist
                    best_idx = idx
            if best_idx >= 0:
                merged_lines[best_idx].append(cand)
            else:
                unmatched.append(cand)

        for idx in range(len(merged_lines)):
            merged_lines[idx].sort(key=lambda x: x[2][0])
        if unmatched:
            merged_lines.append(sorted(unmatched, key=lambda x: x[2][0]))
            merged_lines.sort(key=lambda line: min(r[2][1] for r in line))
        return merged_lines

    def extract_page(
        self,
        image_bytes: bytes,
        page_no: int = 1,
        lang: str = "ko",
        is_vertical: bool = False,
    ) -> PageOcrResult:
        avail, reason = self.is_available()
        if not avail:
            return PageOcrResult(page_no=page_no, error=reason)

        clean_lang = (lang or "ko").strip().lower()
        try:
            if clean_lang in ("ko", "korean", "kor"):
                lines = self._run_korean_hybrid(image_bytes)
            else:
                eng = _get_cjk_engine()
                with _ENGINE_LOCK:
                    out = eng(image_bytes, return_word_box=True)
                lines = _extract_word_tuples_from_output(out)
        except Exception as e:
            logger.error("PaddleOCR local extraction failed on page %d: %s", page_no, e)
            return PageOcrResult(page_no=page_no, error=f"로컬 OCR 처리 실패: {_redact_paths(e)}")

        words: List[WordBox] = []
        line_texts: List[str] = []
        for line in lines:
            if not line:
                continue
            tokens: List[str] = []
            for txt, _score, rect in line:
                tokens.append(txt)
                _append_word_or_vertical_chars(words, txt, rect, is_vertical=is_vertical)
            if tokens:
                line_texts.append(" ".join(tokens))

        full_text = "\n".join(line_texts).strip()
        return PageOcrResult(
            page_no=page_no,
            full_text=full_text,
            words=words,
        )
