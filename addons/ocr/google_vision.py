"""
Paperdana Google Cloud Vision OCR Provider.
Add-on engine using standard REST API (no heavy SDK dependency).
"""

import base64
import logging
from typing import Dict, Any, List, Optional, Tuple

import requests

from .base import BaseOcrProvider, WordBox, PageOcrResult

logger = logging.getLogger("paperdana.addons.ocr.google_vision")

VISION_ENDPOINT = "https://vision.googleapis.com/v1/images:annotate"


def _safe_json(resp) -> Dict[str, Any]:
    try:
        data = resp.json()
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def classify_vision_response(status: int, data: Dict[str, Any]) -> Dict[str, Any]:
    """비전 응답을 [연결 확인] 결과로 바꾼다 (단위 테스트 대상)."""
    err = data.get("error") if isinstance(data.get("error"), dict) else {}
    msg = str(err.get("message") or "")
    low = msg.lower()
    blob = (low + " " + str(err.get("status") or "").lower() + " " + str(err.get("details") or "").lower())
    if status == 200:
        inner = ((data.get("responses") or [{}])[0] or {}).get("error") or {}
        if inner.get("message"):
            return {"ok": False, "code": "error", "message": f"Vision 오류: {inner.get('message')}"}
        return {"ok": True, "code": "ok", "message": "연결됨"}
    if status == 400 and ("api key not valid" in low or "api_key_invalid" in blob):
        return {"ok": False, "code": "invalid_key", "message": "API 키가 올바르지 않습니다. 키를 다시 확인해 주세요."}
    if status == 403 and "billing" in blob:
        return {"ok": False, "code": "billing",
                "message": "Google Cloud 프로젝트에 결제 계정이 연결되어 있지 않습니다(무료 한도 안에서도 필요합니다)."}
    if status == 403 and ("has not been used" in low or "is disabled" in low or "service_disabled" in blob):
        return {"ok": False, "code": "api_disabled",
                "message": "이 키의 Google Cloud 프로젝트에서 'Cloud Vision API'가 사용 설정되어 있지 않습니다."}
    if status == 403:
        return {"ok": False, "code": "forbidden", "message": "이 키로는 Vision API 를 쓸 수 없습니다. 키의 사용 제한을 확인해 주세요."}
    if status == 429:
        return {"ok": False, "code": "quota", "message": "요청 한도를 넘었습니다. 잠시 뒤 다시 시도해 주세요."}
    return {"ok": False, "code": "error", "message": f"Vision 오류 (HTTP {status}){': ' + msg if msg else ''}"}


class GoogleVisionOcrProvider(BaseOcrProvider):
    def __init__(self, api_key: Optional[str] = None):
        self._explicit_key = api_key

    @property
    def name(self) -> str:
        return "google_vision"

    @property
    def display_name(self) -> str:
        return "Google Cloud Vision API"

    def get_api_key(self) -> str:
        if self._explicit_key:
            return self._explicit_key.strip()
        # 이 PC 의 추가 기능 설정 (본체 통로 sdk.settings — addon_settings.ocr.secret_api_key, 규격 v1)
        try:
            from backend.addons.sdk import Sdk
            from .hooks import api_key
            return api_key(Sdk("ocr"))
        except Exception as e:
            logger.debug("Failed to read OCR api key: %s", e)
            return ""

    def is_available(self) -> Tuple[bool, str]:
        key = self.get_api_key()
        if not key:
            return False, "API 키가 없습니다. 애드온의 [설정…]에서 넣어 주세요."
        if not key.startswith("AIza"):
            return False, "API 키 형식이 아닙니다 (보통 'AIza…'로 시작)."
        return True, "사용 가능"

    def _post(self, payload: Dict[str, Any], timeout: float = 30):
        # v0.10.28: 키는 주소(?key=)가 아니라 요청 머리로 보낸다 — 네트워크 오류 메시지·로그에 주소가 찍혀도 키가 드러나지 않게
        return requests.post(
            VISION_ENDPOINT,
            json=payload,
            headers={"X-Goog-Api-Key": self.get_api_key()},
            timeout=timeout,
        )

    def check_connection(self) -> Dict[str, Any]:
        """[연결 확인] 작은 빈 이미지 하나로 비전을 불러 키·API 사용 설정·결제를 확인한다.
        반환: {ok, code, message}. code = ok | no_key | bad_format | invalid_key | api_disabled | billing | forbidden | quota | network | error"""
        avail, reason = self.is_available()
        if not avail:
            return {"ok": False, "code": "no_key" if not self.get_api_key() else "bad_format", "message": reason}
        try:
            import pymupdf as fitz
            pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 16, 16), 0)
            pix.clear_with(255)
            img = pix.tobytes("png")
        except Exception as e:  # 이미지를 못 만들면 아주 작은 고정 PNG 대신 오류로 알린다
            return {"ok": False, "code": "error", "message": f"시험 이미지를 만들지 못했습니다: {e}"}
        payload = {"requests": [{"image": {"content": base64.b64encode(img).decode("ascii")},
                                 "features": [{"type": "TEXT_DETECTION", "maxResults": 1}]}]}
        try:
            resp = self._post(payload, timeout=15)
        except requests.RequestException as e:
            logger.info("Google Vision connection check failed (network): %s", type(e).__name__)
            return {"ok": False, "code": "network", "message": "Google 에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요."}
        return classify_vision_response(resp.status_code, _safe_json(resp))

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

        b64_image = base64.b64encode(image_bytes).decode("utf-8")

        features = [{"type": "DOCUMENT_TEXT_DETECTION"}]
        image_context: Dict[str, Any] = {}
        if lang:
            # lang hint (예: ko, ja, zh-Hant, en)
            image_context["languageHints"] = [lang]

        payload = {
            "requests": [
                {
                    "image": {"content": b64_image},
                    "features": features,
                    "imageContext": image_context if image_context else {},
                }
            ]
        }

        try:
            resp = self._post(payload, timeout=30)
        except requests.RequestException as e:
            logger.error("Google Vision API connection error on page %d: %s", page_no, type(e).__name__)
            return PageOcrResult(page_no=page_no, error="Google 에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.")

        if resp.status_code != 200:
            err_msg = f"API 오류 (HTTP {resp.status_code})"
            err_raw = _safe_json(resp)
            err_data = err_raw.get("error")
            if isinstance(err_data, dict):
                detail = err_data.get("message", "")
                if detail:
                    err_msg = f"{err_msg}: {detail}"
            logger.error("Google Vision API returned %d: %s", resp.status_code, err_msg)
            return PageOcrResult(page_no=page_no, error=err_msg)

        data = _safe_json(resp)
        if not data:
            logger.error("Google Vision API returned 200 with invalid or empty JSON on page %d", page_no)
            return PageOcrResult(page_no=page_no, error="Vision API 응답을 해석하지 못했습니다.")
        responses = data.get("responses")
        if not isinstance(responses, list):
            logger.error("Google Vision API returned malformed responses on page %d", page_no)
            return PageOcrResult(page_no=page_no, error="Vision API 응답 형식이 올바르지 않습니다.")
        if not responses:
            return PageOcrResult(page_no=page_no, full_text="")

        first_resp = responses[0]
        if not isinstance(first_resp, dict):
            return PageOcrResult(page_no=page_no, error="Vision API 응답 형식이 올바르지 않습니다.")
        if "error" in first_resp:
            err_obj = first_resp["error"]
            err_detail = err_obj.get("message", "알 수 없는 오류") if isinstance(err_obj, dict) else "알 수 없는 오류"
            return PageOcrResult(page_no=page_no, error=err_detail)

        full_annot = first_resp.get("fullTextAnnotation", {})
        full_text = full_annot.get("text", "").strip()

        words: List[WordBox] = []
        img_w, img_h = 0, 0

        # pages -> blocks -> paragraphs -> words 구조에서 단어별 boundingBox 파싱
        for p in full_annot.get("pages", []):
            if not img_w:
                img_w = int(p.get("width") or 0)
                img_h = int(p.get("height") or 0)
            for block in p.get("blocks", []):
                for para in block.get("paragraphs", []):
                    for word in para.get("words", []):
                        word_chars = []
                        for sym in word.get("symbols", []):
                            word_chars.append(sym.get("text", ""))
                        word_str = "".join(word_chars).strip()
                        if not word_str:
                            continue

                        box = word.get("boundingBox", {})
                        vertices = box.get("vertices", [])
                        min_x, max_x = 0.0, 0.0
                        min_y, max_y = 0.0, 0.0
                        if len(vertices) >= 2:
                            xs = [float(v.get("x", 0)) for v in vertices]
                            ys = [float(v.get("y", 0)) for v in vertices]
                            min_x, max_x = min(xs), max(xs)
                            min_y, max_y = min(ys), max(ys)

                        w_w = max(0.0, max_x - min_x)
                        w_h = max(0.0, max_y - min_y)
                        word_is_vert = is_vertical or (w_h > w_w * 1.25 and len(word_chars) > 1)

                        if word_is_vert:
                            # 세로쓰기: 단어를 한 덩어리로 눕히지 않고 글자(symbol) 단위로 정밀 수직 분해
                            symbols = word.get("symbols", [])
                            for idx, sym in enumerate(symbols):
                                s_text = sym.get("text", "").strip()
                                if not s_text:
                                    continue
                                s_box = sym.get("boundingBox", {})
                                s_vert = s_box.get("vertices", [])
                                if len(s_vert) >= 2:
                                    s_xs = [float(v.get("x", 0)) for v in s_vert]
                                    s_ys = [float(v.get("y", 0)) for v in s_vert]
                                    s_min_x, s_max_x = min(s_xs), max(s_xs)
                                    s_min_y, s_max_y = min(s_ys), max(s_ys)
                                else:
                                    n_sym = max(1, len(symbols))
                                    slice_h = w_h / n_sym
                                    s_min_x, s_max_x = min_x, max_x
                                    s_min_y = min_y + idx * slice_h
                                    s_max_y = s_min_y + slice_h

                                if s_max_x > s_min_x and s_max_y > s_min_y:
                                    words.append(
                                        WordBox(
                                            text=s_text,
                                            x0=s_min_x,
                                            y0=s_min_y,
                                            x1=s_max_x,
                                            y1=s_max_y,
                                        )
                                    )
                        else:
                            # 가로쓰기: 단어 단위 배치
                            if max_x > min_x and max_y > min_y:
                                words.append(
                                    WordBox(
                                        text=word_str,
                                        x0=min_x,
                                        y0=min_y,
                                        x1=max_x,
                                        y1=max_y,
                                    )
                                )

        return PageOcrResult(
            page_no=page_no,
            full_text=full_text,
            words=words,
            img_width=img_w,
            img_height=img_h,
        )
