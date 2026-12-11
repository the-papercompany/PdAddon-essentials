"""
OCR with Vision AI — 서버 API (규격 v1: 주소 /api/x/ocr/…, 라우트마다 level 선언, 켜짐 검사는 SDK 라우터가 자동으로).

- GET  /papers/{id}/info      스캔본 여부 · 보관한 원본 여부 (2)
- POST /papers/{id}/run       OCR 작업 시작 (3a — 서재 원본을 바꾼다)
- GET  /papers/{id}/job       이 논문의 가장 최근 작업 (2)
- GET  /jobs/{job_id}         작업 진행 상황 (2)
- POST /papers/{id}/replace   밖에서 OCR 한 PDF 로 바꾸기 (3a)
- POST /papers/{id}/restore   보관한 원본으로 되돌리기 (3a)
- POST /check-key             저장된 키로 Vision 연결 확인 (3a — 요금 대상 계정을 쓴다)
"""

import uuid

from fastapi import File, HTTPException, UploadFile
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from backend.addons.sdk import Sdk
from backend.config import get_or_create_library_id

sdk = Sdk("ocr")
router = sdk.router()


class RunRequest(BaseModel):
    lang: str = "ko"
    skip_pages_with_text: bool = True
    dpi: int = 150
    provider: str = ""


def _paper_or_404(paper_id: int) -> None:
    if not sdk.papers.get(paper_id):
        raise HTTPException(status_code=404, detail="논문을 찾을 수 없습니다.")


@router.get("/papers/{paper_id}/info", level=2)
def paper_info(paper_id: int):
    from .service import get_paper_ocr_info
    try:
        return {"info": get_paper_ocr_info(paper_id)}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.post("/papers/{paper_id}/run", level="3a")
def run_ocr(paper_id: int, req: RunRequest):
    _paper_or_404(paper_id)
    lib_id = get_or_create_library_id()
    running = sdk.jobs.running(library_id=lib_id)
    if running:
        same = running["meta"].get("paper_id") == paper_id
        raise HTTPException(status_code=409, detail="이 논문은 이미 OCR 중입니다." if same
                            else "다른 논문을 OCR 하는 중입니다. 끝난 뒤에 시작해 주세요.")
    from .hooks import provider_name as get_configured_provider
    from .service import ocr_entire_pdf

    chosen_provider = (req.provider or "").strip() or get_configured_provider(sdk)
    p_obj = sdk.papers.get(paper_id) or {}
    p_title = (p_obj.get("title") or p_obj.get("filename") or f"논문 #{paper_id}").strip()

    def work(progress, pid, prov, lang, skip, dpi):
        return ocr_entire_pdf(
            pid,
            provider_name=prov,
            lang=lang,
            skip_pages_with_text=skip,
            dpi=dpi,
            progress_callback=progress,
        )

    try:
        job = sdk.jobs.start(
            work,
            paper_id,
            chosen_provider,
            req.lang,
            req.skip_pages_with_text,
            req.dpi,
            meta={
                "library_id": lib_id,
                "paper_id": paper_id,
                "paper_title": p_title,
                "provider": chosen_provider,
            },
        )
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"job": job}


def _enrich_running_job(j: dict | None) -> dict | None:
    if not j:
        return None
    meta = dict(j.get("meta") or {})
    pid = meta.get("paper_id")
    if pid and not meta.get("paper_title"):
        p_obj = sdk.papers.get(int(pid)) or {}
        meta["paper_title"] = (p_obj.get("title") or p_obj.get("filename") or f"논문 #{pid}").strip()
        j = dict(j, meta=meta)
    return j


@router.get("/running", level=2)
def running_ocr_job():
    lib_id = get_or_create_library_id()
    return {"running": _enrich_running_job(sdk.jobs.running(library_id=lib_id))}


@router.get("/papers/{paper_id}/job", level=2)
def paper_job(paper_id: int):
    lib_id = get_or_create_library_id()
    return {
        "job": sdk.jobs.latest(library_id=lib_id, paper_id=paper_id),
        "running": _enrich_running_job(sdk.jobs.running(library_id=lib_id)),
    }


@router.get("/jobs/{job_id}", level=2)
def job_status(job_id: str):
    lib_id = get_or_create_library_id()
    job = sdk.jobs.get(job_id)
    if job and (job.get("meta") or {}).get("library_id") and job["meta"]["library_id"] != lib_id:
        job = None
    job = _enrich_running_job(job)
    if not job:
        raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다(앱을 다시 시작하면 기록이 사라집니다).")
    return {"job": job}


@router.post("/jobs/{job_id}/cancel", level="3a")
def cancel_ocr_job(job_id: str):
    lib_id = get_or_create_library_id()
    existing = sdk.jobs.get(job_id)
    if existing and (existing.get("meta") or {}).get("library_id") and existing["meta"]["library_id"] != lib_id:
        raise HTTPException(status_code=404, detail="중지할 작업을 찾을 수 없습니다.")
    job = sdk.jobs.cancel(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="중지할 작업을 찾을 수 없습니다.")
    return {"job": job}


@router.post("/papers/{paper_id}/replace", level="3a")
async def replace_pdf(paper_id: int, file: UploadFile = File(...)):
    from backend.routers.common import MAX_PDF_UPLOAD_BYTES, stream_upload_with_limit
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="바꿀 파일은 .pdf 여야 합니다.")
    target = await run_in_threadpool(sdk.papers.pdf_path, paper_id)
    if not target:
        raise HTTPException(status_code=404, detail="논문 파일을 찾을 수 없습니다.")
    # .pdf 로 두지 않는다 — 올리는 동안 서재 스캔이 새 논문으로 잡지 않게
    tmp = target.parent / f".pd_replace_{uuid.uuid4().hex[:8]}.pdf.tmp"
    try:
        await stream_upload_with_limit(upload_file=file, target_path=tmp, max_bytes=MAX_PDF_UPLOAD_BYTES, require_pdf_magic=True)
        from .service import migrate_legacy_originals
        await run_in_threadpool(migrate_legacy_originals)
        result = await run_in_threadpool(sdk.papers.replace_pdf, paper_id, tmp, True)
        return {"result": result}
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        sdk.logger.error("PDF 바꾸기 실패 #%d: %s", paper_id, e)
        raise HTTPException(status_code=500, detail="파일을 바꾸지 못했습니다(파일이 열려 있거나 잠겨 있을 수 있습니다).")
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError as e:
            sdk.logger.debug("임시 파일 정리 건너뜀: %s", e)
        try:
            await file.close()
        except Exception as e:  # 업로드 스트림 닫기 실패는 응답에 영향 없음
            sdk.logger.debug("upload close skipped: %s", e)


@router.post("/papers/{paper_id}/restore", level="3a")
def restore_original(paper_id: int):
    _paper_or_404(paper_id)
    from .service import restore_backed_up_original
    try:
        return {"result": restore_backed_up_original(paper_id)}
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except OSError as e:
        sdk.logger.warning("원본 PDF 복원 실패 #%d: %s", paper_id, e)
        raise HTTPException(
            status_code=409,
            detail="원본 PDF를 복원하지 못했습니다(파일이 열려 있거나 잠겨 있을 수 있습니다).",
        )


@router.get("/originals", level=2)
def get_originals():
    from .service import list_backed_up_originals
    return list_backed_up_originals()


@router.delete("/originals", level="3a", capability="permanent_delete")
def delete_all_originals():
    from .service import delete_all_backed_up_originals
    try:
        return {"result": delete_all_backed_up_originals()}
    except OSError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.delete("/papers/{paper_id}/original", level="3a", capability="permanent_delete")
def delete_original(paper_id: int):
    from .service import delete_backed_up_original
    try:
        return {"result": delete_backed_up_original(paper_id)}
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except OSError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/check-key", level="3a")
def check_key():
    from .google_vision import GoogleVisionOcrProvider
    return GoogleVisionOcrProvider().check_connection()


@router.get("/local-engine/status", level=2)
def local_engine_status():
    from .paddle_local import get_local_engine_status
    return get_local_engine_status()


@router.post("/local-engine/setup", level="3b")
def local_engine_setup():
    from .paddle_local import setup_local_engine
    return setup_local_engine(install_if_missing=True)


@router.post("/local-engine/uninstall", level="3b")
def local_engine_uninstall():
    if sdk.jobs.running():
        raise HTTPException(status_code=409, detail="OCR 변환이 진행 중일 때는 엔진을 제거할 수 없습니다.")
    from .paddle_local import uninstall_local_engine
    return uninstall_local_engine()
