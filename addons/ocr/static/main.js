/**
 * OCR (로컬 PaddleOCR · Google Cloud Vision) — 화면 코드 (추가 기능 규격 v1).
 * 본체 전역(state, showToast …)을 쓰지 않고 본체가 건네는 api 만 쓴다. CSS 이름은 .ax-ocr- 로 시작한다.
 *
 * - 작업 패널: 입구(레일·머리 띠·오른쪽 클릭) → onLaunch → api.inspector.open
 *   고른 논문 · 엔진 [로컬 PaddleOCR|Cloud Vision] · 언어 · 글자 있는 쪽 [건너뛰기|모두] · 진행 막대 · 밖에서 OCR 한 PDF 로 바꾸기… · 원본으로 되돌리기
 * - 설정 패널: 관리 화면 카드의 [설정…] → 기본 엔진 · 로컬 엔진 [엔진 확인/설치] · Cloud Vision API 키 칸 · [연결 확인]
 */
Paperdana.addons.define('ocr', (api) => {
  'use strict';

  const esc = api.esc;
  const KEY = 'secret_api_key';
  const PROVIDER_KEY = 'provider';
  const LANGS = [['ko', '한국어 (국한문)'], ['ja', '일본어'], ['zh-Hant', '중국어 번체'], ['en', '영어']];

  // ── 작업 패널 상태 ────────────────────────────────────────────────────────
  let paperId = null;
  let lastSel = null;
  let launching = false;
  let info = null;
  let indexState = null;
  let job = null;
  let activeRunningJob = null;
  let provider = 'google_vision';
  let keyReady = false;
  let localStatus = { installed: false, ready: false, message: '' };
  let engineStateLoaded = false;
  let lang = 'ko';
  let skip = true;
  let loadSeq = 0;
  let sessionSeq = 0;
  let pollTimer = null;
  let pollJobId = null;

  const running = () => !!(job && job.status === 'running');
  const anyRunning = () => !!((job && job.status === 'running') || (activeRunningJob && activeRunningJob.status === 'running'));
  const otherRunningJob = () => {
    if (activeRunningJob && activeRunningJob.status === 'running') {
      const rPid = activeRunningJob.meta && activeRunningJob.meta.paper_id;
      if (rPid && rPid !== paperId) return activeRunningJob;
    }
    return null;
  };
  const isLocal = () => provider === 'paddle_local';
  const canWrite = () => (typeof api.canWrite === 'function' ? api.canWrite() : true);
  const canPermDelete = () => (typeof api.hasCapability === 'function' ? api.hasCapability('permanent_delete') : true);
  const ready = () => (isLocal() ? !!(localStatus && localStatus.installed) : (keyReady || ((api.status() || {}).state === 'ready' && !isLocal())));

  async function getJson(path, opts) {
    const res = await api.fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    return data;
  }

  function normalizeProvider(val) {
    const clean = String(val || '').trim().toLowerCase();
    return ['paddle_local', 'paddle', 'paddleocr', 'local', 'rapidocr'].includes(clean)
      ? 'paddle_local'
      : 'google_vision';
  }

  function indexLabel() {
    const map = { indexed: '본문 색인됨', no_text: '본문 색인 안 됨 (OCR 필요)', encrypted: '암호', failed: '색인 실패', pending: '색인 대기' };
    return map[indexState && indexState.state] || '';
  }

  function progressHtml() {
    if (!job) return '';
    if (job.status === 'running') {
      const total = job.total || 0;
      const cur = Math.min(job.current || 0, total);
      const pct = total ? Math.round((cur / total) * 100) : 0;
      const statusText = job.cancel_requested
        ? (total ? `${cur} / ${total}쪽 (변환 중지 중…)` : '변환 중지 중…')
        : (total ? `${cur} / ${total}쪽 (${pct}%)` : '준비 중…');
      return `<div class="ax-ocr-progress">
          <div class="ax-ocr-progress-bar"><span style="width:${pct}%"></span></div>
          <div class="ax-ocr-progress-text">${esc(statusText)}</div>
        </div>`;
    }
    if (job.status === 'done' && job.result) {
      const r = job.result;
      return `<div class="ax-ocr-result is-tone-ok">${api.icon('circle-check')}<span>${r.processed_pages_count}쪽에 글자를 넣었습니다${r.skipped_pages_count ? ` (글자 있는 쪽 ${r.skipped_pages_count}쪽 건너뜀)` : ''}${(r.failed_pages || []).length ? `, 실패 ${r.failed_pages.length}쪽` : ''}. 본문 색인을 다시 만드는 중입니다.</span></div>`;
    }
    if (job.status === 'cancelled') {
      return `<div class="ax-ocr-result is-tone-caution">${api.icon('triangle-alert')}<span>변환이 중지되었습니다(원본 PDF는 변경되지 않았습니다).</span></div>`;
    }
    if (job.status === 'failed') {
      return `<div class="ax-ocr-result is-tone-caution">${api.icon('triangle-alert')}<span>${esc(job.error || 'OCR하지 못했습니다.')}</span></div>`;
    }
    return '';
  }

  function engineNotice() {
    if (!engineStateLoaded) return '';
    if (ready()) return '';
    if (isLocal()) {
      return `<div class="ax-ocr-notice">
        <div class="ax-ocr-notice-head">
          ${api.icon('triangle-alert', 14)}
          <span class="ax-ocr-notice-text">로컬 PaddleOCR 엔진이 설치되어 있지 않습니다.</span>
        </div>
        <div class="ax-ocr-notice-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr="keysetup"><span>엔진 설치하기</span></button>
        </div>
      </div>`;
    }
    return `<div class="ax-ocr-notice">
      <div class="ax-ocr-notice-head">
        ${api.icon('triangle-alert', 14)}
        <span class="ax-ocr-notice-text">Google Cloud Vision API 키가 등록되지 않았습니다.</span>
      </div>
      <div class="ax-ocr-notice-actions">
        <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr="keysetup"><span>API 키 입력하기</span></button>
      </div>
    </div>`;
  }

  function otherRunningBannerHtml() {
    const rj = otherRunningJob();
    if (!rj) return '';
    const rPid = rj.meta && rj.meta.paper_id;
    const localPaper = rPid ? api.paper.get(rPid) : null;
    const rTitle = (rj.meta && rj.meta.paper_title) || (localPaper && (localPaper.title || localPaper.filename)) || (rPid ? `논문 #${rPid}` : '다른 논문');
    const total = rj.total || 0;
    const cur = Math.min(rj.current || 0, total);
    const pct = total ? Math.round((cur / total) * 100) : 0;
    const statusText = rj.cancel_requested
      ? (total ? `${cur} / ${total}쪽 (변환 중지 중…)` : '변환 중지 중…')
      : (total ? `${cur} / ${total}쪽 (${pct}%)` : '준비 중…');
    return `<div class="ax-ocr-running-banner" data-ax-ocr-running-slot="1">
        <div class="ax-ocr-running-head">
          <span class="ax-ocr-running-badge">${api.icon('refresh-cw', 13)}<span>다른 논문 OCR 변환 중</span></span>
          <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr="focus-running" data-paper-id="${esc(String(rPid || ''))}">이 논문 선택</button>
        </div>
        <div class="ax-ocr-running-title">${esc(rTitle)}</div>
        <div class="ax-ocr-progress">
          <div class="ax-ocr-progress-bar"><span style="width:${pct}%"></span></div>
          <div class="ax-ocr-progress-text">${esc(statusText)}</div>
        </div>
      </div>`;
  }

  function engineSelectRow(dis) {
    return `<div class="settings-row">
        <div class="settings-row-label">
          <span class="settings-row-title"><span>엔진</span>
            <span class="settings-row-info" tabindex="0" role="img" aria-label="엔진 설명"
              data-tooltip="로컬은 이 PC에서 무료로 글자를 읽습니다(한국어, 한자, 일본어, 중국어, 영어).&#10;클라우드는 Google 서버로 보내 더 정확하게 읽습니다(API 키 필요).">${api.icon('info', 13)}</span></span>
        </div>
        <div class="settings-row-control">
          <div class="settings-segment-group">
            <button type="button" class="btn-segment ${isLocal() ? 'active' : ''}" data-ax-ocr-provider="paddle_local" ${dis}>로컬</button>
            <button type="button" class="btn-segment ${isLocal() ? '' : 'active'}" data-ax-ocr-provider="google_vision" ${dis}>클라우드</button>
          </div>
        </div>
      </div>`;
  }

  function filterNotIndexedBtnHtml() {
    return `<button type="button" class="btn btn-secondary btn-sm" data-ax-ocr="filter-unindexed"><span>색인 안 된 논문 모아보기</span></button>`;
  }

  function bodyHtml() {
    if (!paperId) {
      return `<div class="settings-side-panel ssp-detail addon-panel addon-ocr ax-ocr-panel">
          <div class="ax-ocr-running-banner-slot">${otherRunningBannerHtml()}</div>
          <div class="ax-ocr-empty">
            <div>서가에서 논문을 한 편 고르거나, 상세 페이지에서 여세요.</div>
            <div class="ax-ocr-empty-actions">${filterNotIndexedBtnHtml()}</div>
          </div></div>`;
    }
    const title = info ? (info.title || info.filename || '') : '불러오는 중…';
    const pages = (info && info.page_count) || (indexState && indexState.page_count) || 0;
    const meta = [indexLabel(), pages ? `(${pages}쪽)` : ''].filter(Boolean).join(' ');
    const dis = (anyRunning() || !canWrite()) ? 'disabled' : '';
    const opts = LANGS.map(([v, l]) => `<option value="${v}" ${v === lang ? 'selected' : ''}>${l}</option>`).join('');
    const restore = info && info.has_backup
      ? `<button type="button" class="btn btn-secondary btn-sm" data-ax-ocr="restore" data-addon-write-action="1" ${dis}><span>원본으로 되돌리기</span></button>` : '';
    return `<div class="settings-side-panel ssp-detail addon-panel addon-ocr ax-ocr-panel">
        <div class="ax-ocr-running-banner-slot">${otherRunningBannerHtml()}</div>
        <div class="ax-ocr-paper">
          <div class="ax-ocr-paper-title">${esc(title)}</div>
          <div class="ax-ocr-paper-meta">${esc(meta)}</div>
        </div>
        <div class="settings-rows-group">
          ${engineSelectRow(dis)}
          ${engineNotice()}
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title"><label for="axOcrLang">언어</label>
                <span class="settings-row-info" tabindex="0" role="img" aria-label="언어 설명"
                  data-tooltip="OCR 엔진에 주는 언어 설정입니다. 한자가 섞인 한국 논문은 '한국어 (국한문)'.">${api.icon('info', 13)}</span></span>
            </div>
            <div class="settings-row-control"><select id="axOcrLang" class="settings-select" ${dis}>${opts}</select></div>
          </div>
          <div class="settings-row">
            <div class="settings-row-label"><span class="settings-row-title">글자 있는 쪽</span></div>
            <div class="settings-row-control">
              <div class="settings-segment-group">
                <button type="button" class="btn-segment ${skip ? 'active' : ''}" data-ax-ocr-skip="1" ${dis}>건너뛰기</button>
                <button type="button" class="btn-segment ${skip ? '' : 'active'}" data-ax-ocr-skip="0" ${dis}>모두</button>
              </div>
            </div>
          </div>
        </div>
        <div class="ax-ocr-progress-slot">${progressHtml()}</div>
        <div class="settings-row-divider"></div>
        <div class="ax-ocr-other">
          <div class="ax-ocr-other-title">도구 및 파일 관리</div>
          <div class="ax-ocr-other-buttons">
            ${filterNotIndexedBtnHtml()}
            <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr="replace" data-addon-write-action="1" ${dis}><span>외부에서 OCR 작업한 PDF로 바꾸기</span></button>
            ${restore}
          </div>
          <input type="file" class="ax-ocr-file" accept="application/pdf,.pdf" hidden>
        </div>
      </div>`;
  }

  // ── 그리기 ────────────────────────────────────────────────────────────────
  let panelRef = null;
  let hostRef = null;

  function setFooter() {
    if (!panelRef) return;
    if (!canWrite()) {
      panelRef.setFooter([
        { label: '닫기', onClick: () => api.inspector.close() },
      ]);
      return;
    }
    if (anyRunning()) {
      const rj = running() ? job : activeRunningJob;
      const cancelling = !!(rj && rj.cancel_requested);
      panelRef.setFooter([
        { label: cancelling ? '중지 중…' : '변환 중지', kind: 'secondary', align: 'left', disabled: cancelling, onClick: cancelRunningJob },
        { label: '닫기', onClick: () => api.inspector.close() },
      ]);
      return;
    }
    const startTooltip = !paperId
      ? '서가에서 논문을 먼저 선택해 주세요.'
      : (!ready()
        ? (isLocal() ? '로컬 PaddleOCR 엔진을 먼저 설치해 주세요.' : 'Google Cloud Vision API 키를 먼저 설정해 주세요.')
        : (anyRunning() ? '다른 논문 변환이 진행 중입니다.' : ''));
    panelRef.setFooter([
      { label: '변환 시작', kind: 'primary', align: 'left', disabled: !(paperId && ready() && !anyRunning()), tooltip: startTooltip, onClick: confirmStart },
      { label: '닫기', onClick: () => api.inspector.close() },
    ]);
  }

  function paint() {
    if (!hostRef || !api.inspector.isOpen()) return;
    hostRef.innerHTML = bodyHtml();
    bind(hostRef);
    setFooter();
  }

  function paintProgress() {
    const slot = hostRef && hostRef.querySelector('.ax-ocr-progress-slot');
    if (slot) slot.innerHTML = progressHtml();
    const bannerSlot = hostRef && hostRef.querySelector('.ax-ocr-running-banner-slot');
    if (bannerSlot) {
      bannerSlot.innerHTML = otherRunningBannerHtml();
      const focusBtn = bannerSlot.querySelector('[data-ax-ocr="focus-running"]');
      if (focusBtn) {
        focusBtn.addEventListener('click', () => {
          const targetPid = Number(focusBtn.dataset.paperId);
          if (targetPid) focusPaper(targetPid);
        });
      }
    }
    setFooter();
  }

  function focusPaper(targetPid) {
    if (!targetPid) return;
    paperId = targetPid;
    lastSel = targetPid;
    if (typeof window !== 'undefined' && typeof state !== 'undefined') {
      if (state.currentView === 'detail' && typeof window.openDetailModal === 'function') {
        window.openDetailModal(targetPid);
      } else if (state.selectedPaperIds && typeof window.updateSelectionUI === 'function') {
        state.selectedPaperIds.clear();
        state.selectedPaperIds.add(targetPid);
        state.lastSelectedPaperId = targetPid;
        window.updateSelectionUI();
        const card = document.querySelector(`.paper-card[data-id="${targetPid}"]`);
        if (card && typeof card.scrollIntoView === 'function') {
          card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    }
    load();
  }

  function bind(el) {
    el.querySelectorAll('[data-ax-ocr]').forEach(b => b.addEventListener('click', () => {
      const act = b.dataset.axOcr;
      if (act === 'keysetup') { api.openSettings(); }
      else if (act === 'filter-unindexed') {
        if (api.bookshelf && typeof api.bookshelf.search === 'function') {
          api.bookshelf.search('index:no', '색인 안 된 PDF만 보여 줍니다.');
        } else if (typeof window !== 'undefined' && typeof window.filterBySearchQuery === 'function') {
          window.filterBySearchQuery('index:no', '색인 안 된 PDF만 보여 줍니다.');
        }
      }
      else if (act === 'replace') { const f = el.querySelector('.ax-ocr-file'); if (f) { f.value = ''; f.click(); } }
      else if (act === 'restore') confirmRestore();
      else if (act === 'focus-running') {
        const targetPid = Number(b.dataset.paperId);
        if (targetPid) focusPaper(targetPid);
      }
    }));
    el.querySelectorAll('[data-ax-ocr-provider]').forEach(b => b.addEventListener('click', async () => {
      if (b.disabled) return;
      const nextProv = normalizeProvider(b.dataset.axOcrProvider);
      if (nextProv === provider) return;
      provider = nextProv;
      paint();
      try {
        await api.settings.set({ [PROVIDER_KEY]: provider });
      } catch (e) {
        console.debug('[ocr] provider save skipped', e);
      }
    }));
    el.querySelectorAll('[data-ax-ocr-skip]').forEach(b => b.addEventListener('click', () => {
      if (b.disabled) return;
      skip = b.dataset.axOcrSkip === '1';
      el.querySelectorAll('[data-ax-ocr-skip]').forEach(x => x.classList.toggle('active', x === b));
    }));
    const sel = el.querySelector('#axOcrLang');
    if (sel) sel.addEventListener('change', () => { lang = sel.value; });
    const file = el.querySelector('.ax-ocr-file');
    if (file) file.addEventListener('change', () => { if (file.files && file.files[0]) confirmReplace(file.files[0]); });
  }

  /** 본체가 패널을 그릴 때마다 부른다 — 고른 논문이 바뀌었으면 대상도 바꾼다 */
  function renderWork(el, panel) {
    hostRef = el;
    panelRef = panel;
    if (!launching) {
      const next = (api.selection.paperIds() || [])[0] || null;
      if (next !== lastSel) {
        lastSel = next;
        if (next && next !== paperId) {
          paperId = next;
          load();
          return;
        }
      }
    }
    loadEngineState().then(() => {
      if (hostRef && api.inspector.isOpen()) paint();
    });
    paint();
  }

  async function loadEngineState() {
    try {
      const [cfg, loc] = await Promise.all([
        api.settings.get().catch(() => ({})),
        getJson('/local-engine/status').catch(() => ({ installed: false, ready: false, message: '' })),
      ]);
      const pVal = cfg && cfg[PROVIDER_KEY] && (cfg[PROVIDER_KEY].value || cfg[PROVIDER_KEY]);
      if (pVal) provider = normalizeProvider(pVal);
      const kVal = cfg && cfg[KEY];
      keyReady = !!(kVal && (kVal.set || (typeof kVal === 'string' && kVal.trim())));
      if (loc && typeof loc === 'object') localStatus = loc;
      engineStateLoaded = true;
    } catch (e) {
      console.debug('[ocr] engine state load failed', e);
      engineStateLoaded = true;
    }
  }

  async function load() {
    stopPoll();
    const seq = ++loadSeq;
    const sess = sessionSeq;
    let pid = paperId;
    info = null; indexState = null; job = null; activeRunningJob = null;
    paint();
    await loadEngineState();
    if (seq !== loadSeq || sess !== sessionSeq || !api.inspector.isOpen()) return;
    paint();
    if (!pid) {
      try {
        const r = await getJson('/running').catch(() => null);
        if (seq !== loadSeq || sess !== sessionSeq || !api.inspector.isOpen()) return;
        const rj = r && r.running;
        if (rj && rj.status === 'running') {
          activeRunningJob = rj;
          const rPid = rj.meta && rj.meta.paper_id;
          if (rPid) {
            paperId = rPid;
            pid = rPid;
          } else {
            paint();
            poll(rj.id);
            return;
          }
        } else {
          return;
        }
      } catch (e) {
        return;
      }
    }
    try {
      const [i, s, j] = await Promise.all([
        getJson(`/papers/${pid}/info`).catch(() => null),
        getJson(`/api/papers/${pid}/index-state`).catch(() => null),
        getJson(`/papers/${pid}/job`).catch(() => null),
      ]);
      if (seq !== loadSeq || sess !== sessionSeq || pid !== paperId || !api.inspector.isOpen()) return;
      info = i && i.info;
      indexState = s;
      job = j && j.job;
      activeRunningJob = (j && j.running) || (running() ? job : null);
      paint();
      if (running()) poll(job.id);
      else if (activeRunningJob && activeRunningJob.status === 'running') poll(activeRunningJob.id);
    } catch (e) {
      console.debug('[ocr] load failed', e);
    }
  }

  function stopPoll() { clearTimeout(pollTimer); pollTimer = null; pollJobId = null; }

  function poll(jobId) {
    if (pollJobId === jobId && pollTimer) return;
    stopPoll();
    pollJobId = jobId;
    const sess = sessionSeq;
    const pid = paperId;
    const tick = async () => {
      if (sess !== sessionSeq || pid !== paperId || !api.inspector.isOpen()) { stopPoll(); return; }
      try {
        const j = (await getJson(`/jobs/${jobId}`)).job;
        if (sess !== sessionSeq || pid !== paperId || !api.inspector.isOpen()) { stopPoll(); return; }
        const jPid = j.meta && j.meta.paper_id;
        if (jPid === paperId) { job = j; }
        activeRunningJob = j.status === 'running' ? j : null;
        paintProgress();
        if (j.status === 'running') { pollTimer = setTimeout(tick, 1000); return; }
        stopPoll();
        finished(j, sess);
      } catch (e) {
        if (sess !== sessionSeq || pid !== paperId || !api.inspector.isOpen()) { stopPoll(); return; }
        pollTimer = setTimeout(tick, 2000);
      }
    };
    pollTimer = setTimeout(tick, 600);
  }

  function finished(j, sess = sessionSeq) {
    const pid = j.meta && j.meta.paper_id;
    activeRunningJob = null;
    if (j.status === 'done' && j.result) api.toast(`OCR 변환을 마쳤습니다 (${j.result.processed_pages_count}쪽 반영).`, 'success');
    else if (j.status === 'cancelled') api.toast('OCR 변환을 중지했습니다.', 'info');
    else if (j.status === 'failed') api.toast(`OCR 실패: ${j.error || ''}`, 'error');
    if (j.status === 'done') api.paper.changed(pid);
    if (sess === sessionSeq && api.inspector.isOpen()) {
      if (pid === paperId) {
        const keep = j;
        load().then(() => {
          if (sess !== sessionSeq || !api.inspector.isOpen() || pid !== paperId) return;
          job = keep;
          paint();
        });
      } else {
        paint();
      }
    }
  }

  async function cancelRunningJob() {
    if (!canWrite()) return;
    const targetJob = running() ? job : activeRunningJob;
    if (!targetJob || targetJob.status !== 'running' || targetJob.cancel_requested) return;
    targetJob.cancel_requested = true;
    targetJob.message = '변환 중지 중…';
    paintProgress();
    try {
      const res = await getJson(`/jobs/${targetJob.id}/cancel`, { method: 'POST' });
      if (res && res.job) {
        if (targetJob === job) job = res.job;
        activeRunningJob = res.job.status === 'running' ? res.job : null;
        paintProgress();
        if (res.job.status !== 'running') {
          stopPoll();
          finished(res.job, sessionSeq);
        }
      }
    } catch (e) {
      targetJob.cancel_requested = false;
      paintProgress();
      api.toast(`중지 요청 실패: ${e.message}`, 'error');
    }
  }

  const unescHtml = (s) => String(s || '')
    .replace(/&#039;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

  async function confirmStart() {
    if (!canWrite() || !paperId || running() || !ready()) return;
    const pages = (info && info.page_count) || 0;
    const bodyText = isLocal()
      ? `${pages ? `${pages}쪽 중 ` : ''}${skip ? '글자가 없는 쪽' : '모든 쪽'}을 이 PC의 로컬 PaddleOCR 엔진으로 읽어 PDF에 보이지 않는 글자 층으로 넣습니다. 원래 PDF는 서재 안에 보관되며, 외부로 보내거나 비용이 들지 않습니다.`
      : `${pages ? `${pages}쪽 중 ` : ''}${skip ? '글자가 없는 쪽' : '모든 쪽'}을 Google Cloud Vision으로 보내 글자를 읽고, PDF에 보이지 않는 글자 층으로 넣습니다. 원래 PDF는 서재 안에 보관됩니다. 사용료는 본인의 Google Cloud 계정에 청구됩니다(매달 1,000쪽까지 무료).`;
    const ok = await api.confirm({
      title: 'OCR로 글자 넣기',
      body: bodyText,
      confirmText: '변환 시작',
    });
    if (!ok) return;
    try {
      job = (await getJson(`/papers/${paperId}/run`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, lang, skip_pages_with_text: skip }),
      })).job;
      activeRunningJob = job;
      paint();
      poll(job.id);
    } catch (e) {
      api.toast(`OCR 시작 실패: ${e.message}`, 'error');
    }
  }

  async function confirmReplace(file) {
    if (!canWrite()) return;
    const pid = paperId;
    if (!pid) return;
    const ok = await api.confirm({
      title: 'PDF 바꾸기',
      body: unescHtml(`이 논문의 PDF를 '${file.name}'(으)로 바꿉니다. 서지, 메모, 컬렉션은 그대로 유지되며 원래 PDF는 서재 안에 보관되어 언제든 되돌릴 수 있습니다.`),
      confirmText: '바꾸기',
    });
    if (!ok) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      await getJson(`/papers/${pid}/replace`, { method: 'POST', body: fd });
      api.toast('PDF를 교체했습니다 (색인 갱신 중).', 'success');
      api.paper.changed(pid);
      if (api.inspector.isOpen() && pid === paperId) load();
    } catch (e) {
      api.toast(`PDF 교체 실패: ${e.message}`, 'error');
    }
  }

  async function confirmRestore() {
    if (!canWrite()) return;
    const pid = paperId;
    if (!pid) return;
    const ok = await api.confirm({
      title: '원본으로 되돌리기',
      body: 'OCR이나 파일 바꾸기 전의 원래 PDF로 되돌립니다. 현재 PDF의 글자 층은 사라집니다.',
      confirmText: '되돌리기',
      danger: true,
    });
    if (!ok) return;
    try {
      await getJson(`/papers/${pid}/restore`, { method: 'POST' });
      api.toast('원본 PDF로 되돌렸습니다.', 'success');
      api.paper.changed(pid);
      if (api.inspector.isOpen() && pid === paperId) load();
    } catch (e) {
      api.toast(`복원 실패: ${e.message}`, 'error');
    }
  }

  // ── 설정 패널 ([설정…]) ────────────────────────────────────────────────────
  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    const val = b / Math.pow(1024, i);
    return `${val >= 10 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
  }

  function formatBackupDate(ts) {
    if (!ts) return '';
    try {
      const d = new Date(Number(ts) * 1000);
      if (isNaN(d.getTime())) return '';
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return `${y}-${m}-${day} ${hh}:${mm}`;
    } catch (_) {
      return '';
    }
  }

  function renderSettings(el, panel) {
    el.innerHTML = `
      <div class="settings-side-panel ssp-detail addon-panel addon-ocr ax-ocr-settings">
        <div class="ax-ocr-settings-group">
          <div class="ax-ocr-settings-group-header">
            <span class="ax-ocr-settings-group-title">기본 설정</span>
          </div>
          <div class="settings-rows-group">
            <div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>기본 엔진</span>
                  <span class="settings-row-info" tabindex="0" role="img" aria-label="기본 엔진 설명"
                    data-tooltip="OCR 패널을 열었을 때 처음 선택되는 엔진입니다.&#10;로컬은 API 키나 요금 없이 이 PC에서 바로 동작하며, 클라우드는 Google Cloud Vision API 키가 필요합니다.">${api.icon('info', 13)}</span></span>
              </div>
              <div class="settings-row-control">
                <div class="settings-segment-group">
                  <button type="button" class="btn-segment" data-ax-ocr-set-provider="paddle_local">로컬</button>
                  <button type="button" class="btn-segment" data-ax-ocr-set-provider="google_vision">클라우드</button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="ax-ocr-settings-group">
          <div class="ax-ocr-settings-group-header">
            <span class="ax-ocr-settings-group-title">로컬 엔진 (PaddleOCR)</span>
          </div>
          <div class="settings-rows-group">
            <div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>엔진 상태</span></span>
              </div>
              <div class="settings-row-control ax-ocr-status-control">
                <span class="addon-check-result is-tone-dim" data-ax-ocr-local-out="1">확인 중…</span>
              </div>
            </div>
            <div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>엔진 관리</span>
                  <span class="settings-row-info" tabindex="0" role="img" aria-label="로컬 엔진 설명"
                    data-tooltip="이 PC에 로컬 OCR 엔진과 한국어·한자·일본어·영어 언어 모델(약 28MB)을 설치해 오프라인으로 실행합니다.">${api.icon('info', 13)}</span></span>
              </div>
              <div class="settings-row-control ax-ocr-local-controls">
                <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr-local-setup="1"><span data-ax-ocr-local-btn="1">엔진 확인</span></button>
                <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr-local-uninstall="1" hidden><span>엔진 제거</span></button>
              </div>
            </div>
          </div>
        </div>

        <div class="ax-ocr-settings-group">
          <div class="ax-ocr-settings-group-header">
            <span class="ax-ocr-settings-group-title">클라우드 엔진 (Google Cloud Vision)</span>
          </div>
          <div class="settings-rows-group">
            <div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><label for="axOcrKey">API 키</label>
                  <span class="settings-row-info" tabindex="0" role="img" aria-label="API 키 설명"
                    data-tooltip="Google Cloud 콘솔에서 'Cloud Vision API'를 사용 설정하고, 결제 계정을 연결한 뒤 API 키를 만들어 넣습니다.&#10;사용료는 본인의 Google Cloud 계정에 청구됩니다(매달 1,000쪽까지 무료). 키는 이 PC에만 저장됩니다.">${api.icon('info', 13)}</span></span>
              </div>
              <div class="settings-row-control addon-key-control">
                <input type="password" class="form-input" id="axOcrKey" placeholder="AIza…" autocomplete="off" spellcheck="false">
                <button type="button" class="btn btn-secondary btn-sm addon-icon-btn" data-ax-ocr-eye="1" aria-label="API 키 표시">${api.icon('eye')}</button>
              </div>
            </div>
            <div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>연결 상태</span></span>
              </div>
              <div class="settings-row-control ax-ocr-status-control">
                <span class="addon-check-result is-tone-dim" data-ax-ocr-out="1">확인 전</span>
              </div>
            </div>
            <div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>키 관리</span></span>
              </div>
              <div class="settings-row-control ax-ocr-local-controls">
                <button type="button" class="btn btn-primary btn-sm" data-ax-ocr-save-key="1"><span>키 저장</span></button>
                <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr-check="1"><span>연결 확인</span></button>
              </div>
            </div>
          </div>
        </div>

        <div class="ax-ocr-settings-group ax-ocr-originals-section">
          <div class="ax-ocr-settings-group-header">
            <span class="ax-ocr-settings-group-title">
              <span>보관된 원본 PDF</span>
              <span class="settings-row-info" tabindex="0" role="img" aria-label="보관된 원본 설명"
                data-tooltip="OCR 변환이나 PDF 교체 시 최초 원본 PDF를 서재 안에 별도 보관합니다.&#10;[원본으로 되돌리기]를 누르면 글자 층을 넣기 전의 원래 PDF로 돌아가고, [보관본 삭제]를 누르면 현재 PDF는 유지한 채 백업 파일만 지워 용량을 확보합니다.">${api.icon('info', 13)}</span>
            </span>
          </div>
          <div class="settings-rows-group">
            <div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>보관 현황</span></span>
              </div>
              <div class="settings-row-control ax-ocr-originals-head-right">
                <span class="ax-ocr-originals-summary" data-ax-ocr-orig-summary="1">불러오는 중…</span>
                <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr-orig-delete-all="1" data-addon-perm-delete-action="1" hidden><span>보관본 전체 삭제</span></button>
              </div>
            </div>
          </div>
          <details class="ax-ocr-details" data-ax-ocr-orig-details="1" hidden>
            <summary class="ax-ocr-subhead ax-ocr-subhead-toggle">
              <span data-ax-ocr-orig-toggle-label="1">보관본 목록 보기</span>
              <span class="chev-down">${api.icon('chevron-down', 14)}</span>
              <span class="chev-up">${api.icon('chevron-up', 14)}</span>
            </summary>
            <div class="ax-ocr-originals-list" data-ax-ocr-orig-list="1"></div>
          </details>
        </div>
      </div>`;
    const input = el.querySelector('#axOcrKey');
    const out = el.querySelector('[data-ax-ocr-out]');
    const localOut = el.querySelector('[data-ax-ocr-local-out]');
    const localBtnLabel = el.querySelector('[data-ax-ocr-local-btn]');
    const localUninstallBtn = el.querySelector('[data-ax-ocr-local-uninstall]');
    const origSummary = el.querySelector('[data-ax-ocr-orig-summary]');
    const origDeleteAllBtn = el.querySelector('[data-ax-ocr-orig-delete-all]');
    const origDetails = el.querySelector('[data-ax-ocr-orig-details]');
    const origToggleLabel = el.querySelector('[data-ax-ocr-orig-toggle-label]');
    const origList = el.querySelector('[data-ax-ocr-orig-list]');
    const setOut = (text, tone) => { out.textContent = text; out.className = `addon-check-result ${tone}`; };
    const setLocalOut = (text, tone) => { localOut.textContent = text; localOut.className = `addon-check-result ${tone}`; };
    const syncLocalButtons = (installed) => {
      if (localBtnLabel) localBtnLabel.textContent = installed ? '엔진 확인' : '엔진 설치';
      if (localUninstallBtn) localUninstallBtn.hidden = !installed;
      const setupBtn = el.querySelector('[data-ax-ocr-local-setup]');
      const installBlocked = !installed && localStatus && localStatus.can_install === false;
      if (setupBtn) {
        setupBtn.hidden = installBlocked;
        setupBtn.disabled = installBlocked;
        setupBtn.classList.toggle('btn-primary', !installed);
        setupBtn.classList.toggle('btn-secondary', !!installed);
      }
    };
    const syncProviderButtons = (prov) => {
      el.querySelectorAll('[data-ax-ocr-set-provider]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.axOcrSetProvider === prov);
      });
    };

    const renderOriginalsList = (origData) => {
      if (!origSummary || !origList) return;
      const items = (origData && Array.isArray(origData.items)) ? origData.items : [];
      const totalCount = (origData && typeof origData.total_count === 'number') ? origData.total_count : items.length;
      const totalBytes = (origData && typeof origData.total_bytes === 'number') ? origData.total_bytes : 0;
      origSummary.textContent = totalCount > 0 ? `${totalCount}건 (${formatBytes(totalBytes)})` : '없음';
      if (origDeleteAllBtn) origDeleteAllBtn.hidden = totalCount <= 0;
      if (origDetails) origDetails.hidden = totalCount <= 0;
      if (origToggleLabel) origToggleLabel.textContent = `보관본 목록 (${totalCount}건)`;
      if (!items.length) {
        origList.innerHTML = `<div class="ax-ocr-originals-empty">보관된 원본 PDF가 없습니다.</div>`;
        return;
      }
      origList.innerHTML = items.map(it => {
        const metaParts = [
          formatBytes(it.file_size),
          formatBackupDate(it.backed_up_at),
          !it.paper_exists ? (it.is_deleted ? '휴지통에 있음' : '서가에서 삭제됨') : '',
        ].filter(Boolean).join(' · ');
        const canRestore = !!it.paper_exists;
        return `<div class="ax-ocr-orig-card" data-paper-id="${esc(String(it.paper_id))}">
            <div class="ax-ocr-orig-info">
              <div class="ax-ocr-orig-title">${esc(it.title || it.backup_filename || `논문 #${it.paper_id}`)}</div>
              <div class="ax-ocr-orig-meta">${esc(metaParts)}</div>
            </div>
            <div class="ax-ocr-orig-actions">
              ${canRestore ? `<button type="button" class="btn btn-secondary btn-sm" data-ax-ocr-orig-act="restore" data-addon-write-action="1" data-paper-id="${esc(String(it.paper_id))}" data-title="${esc(it.title || '')}"><span>원본으로 되돌리기</span></button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-ax-ocr-orig-act="delete" data-addon-perm-delete-action="1" data-paper-id="${esc(String(it.paper_id))}" data-title="${esc(it.title || '')}"><span>보관본 삭제</span></button>
            </div>
          </div>`;
      }).join('');

      origList.querySelectorAll('[data-ax-ocr-orig-act]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const act = btn.dataset.axOcrOrigAct;
          const targetPid = Number(btn.dataset.paperId);
          const targetTitle = unescHtml(btn.dataset.title || `논문 #${targetPid}`);
          if (!targetPid) return;
          if (act === 'restore') {
            if (!canWrite()) return;
            const ok = await api.confirm({
              title: '원본으로 되돌리기',
              body: `'${targetTitle}' 논문을 OCR 또는 파일 교체 전의 원래 PDF로 되돌립니다. 현재 PDF의 글자 층은 사라지며 보관본은 정리됩니다.`,
              confirmText: '되돌리기',
              danger: true,
            });
            if (!ok) return;
            btn.disabled = true;
            try {
              await getJson(`/papers/${targetPid}/restore`, { method: 'POST' });
              api.toast('원본 PDF로 되돌렸습니다.', 'success');
              api.paper.changed(targetPid);
              await loadOriginalsState();
            } catch (err) {
              btn.disabled = false;
              api.toast(`되돌리기 실패: ${err.message}`, 'error');
            }
          } else if (act === 'delete') {
            if (!canPermDelete()) return;
            const ok = await api.confirm({
              title: '보관된 원본 백업 삭제',
              body: `'${targetTitle}' 논문의 현재 OCR된 PDF는 그대로 유지하고, 보관 중이던 원래 스캔본 백업 파일만 삭제합니다. 삭제 후에는 원래 파일로 되돌릴 수 없습니다.`,
              confirmText: '보관본 삭제',
              danger: true,
            });
            if (!ok) return;
            btn.disabled = true;
            try {
              await getJson(`/papers/${targetPid}/original`, { method: 'DELETE' });
              api.toast('보관본을 삭제했습니다.', 'success');
              await loadOriginalsState();
            } catch (err) {
              btn.disabled = false;
              api.toast(`보관본 삭제 실패: ${err.message}`, 'error');
            }
          }
        });
      });
    };

    if (origDeleteAllBtn) {
      origDeleteAllBtn.addEventListener('click', async () => {
        if (!canPermDelete()) return;
        const ok = await api.confirm({
          title: '보관본 전체 삭제',
          body: '보관 중인 모든 원본 PDF 백업 파일을 일괄 삭제합니다. 서가의 현재 논문 PDF들은 그대로 유지되지만, 삭제 후에는 원래 파일로 되돌릴 수 없습니다.',
          confirmText: '전체 삭제',
          danger: true,
        });
        if (!ok) return;
        origDeleteAllBtn.disabled = true;
        try {
          const res = await getJson('/originals', { method: 'DELETE' });
          const cnt = (res && res.result && res.result.removed_files) || 0;
          api.toast(`보관본 ${cnt}건을 삭제했습니다.`, 'success');
          await loadOriginalsState();
        } catch (err) {
          api.toast(`전체 삭제 실패: ${err.message}`, 'error');
        } finally {
          origDeleteAllBtn.disabled = false;
        }
      });
    }

    const loadOriginalsState = async () => {
      const origData = await getJson('/originals').catch(() => ({ items: [], total_count: 0, total_bytes: 0 }));
      renderOriginalsList(origData);
    };

    const loadSettingsState = async () => {
      const [cfg, loc, origData] = await Promise.all([
        api.settings.get().catch(() => ({})),
        getJson('/local-engine/status').catch(() => ({ installed: false, ready: false, message: '확인 실패' })),
        getJson('/originals').catch(() => ({ items: [], total_count: 0, total_bytes: 0 })),
      ]);
      const v = (cfg && cfg[KEY]) || {};
      const p = (cfg && cfg[PROVIDER_KEY] && cfg[PROVIDER_KEY].value) || provider;
      provider = normalizeProvider(p);
      keyReady = !!v.set;
      syncProviderButtons(provider);
      input.value = '';
      input.placeholder = v.set ? `저장됨 (${v.masked || '****'}, 변경 시 입력)` : 'AIza…';
      if (loc && loc.installed) {
        localStatus = loc;
        setLocalOut(loc.message || '사용 가능', 'is-tone-ok');
        syncLocalButtons(true);
      } else {
        localStatus = {
          installed: false,
          ready: false,
          can_install: loc && loc.can_install === false ? false : true,
          code: (loc && loc.code) || 'not_installed',
          message: (loc && loc.message) || '미설치',
        };
        setLocalOut(localStatus.can_install === false ? localStatus.message : '미설치', 'is-tone-caution');
        syncLocalButtons(false);
      }
      renderOriginalsList(origData);
    };

    const save = async () => {
      const val = input.value.trim();
      const patch = { [PROVIDER_KEY]: provider };
      if (val) patch[KEY] = val;
      await api.settings.set(patch);
      if (val) keyReady = true;
      return !!val;
    };

    el.querySelectorAll('[data-ax-ocr-set-provider]').forEach(btn => btn.addEventListener('click', async () => {
      provider = normalizeProvider(btn.dataset.axOcrSetProvider);
      syncProviderButtons(provider);
      try {
        await api.settings.set({ [PROVIDER_KEY]: provider });
      } catch (err) {
        api.toast(`엔진 설정 저장 실패: ${err.message}`, 'error');
      }
    }));

    el.querySelector('[data-ax-ocr-local-setup]').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      if (localUninstallBtn) localUninstallBtn.disabled = true;
      const origText = localBtnLabel ? localBtnLabel.textContent : '';
      if (localBtnLabel) {
        localBtnLabel.innerHTML = `<span class="spin" style="display:inline-flex;margin-right:4px;">${api.icon('loader-circle', 13)}</span><span>${localStatus.installed ? '확인 중…' : '설치 중…'}</span>`;
      }
      setLocalOut(localStatus.installed ? '모델 확인 중…' : '설치 및 모델 준비 중…', 'is-tone-dim');
      try {
        const data = await getJson('/local-engine/setup', { method: 'POST' });
        localStatus = { installed: !!data.installed, ready: !!data.ok, message: data.message || '' };
        setLocalOut(data.message || (data.ok ? '준비됨' : '준비 안 됨'), data.ok ? 'is-tone-ok' : 'is-tone-caution');
        syncLocalButtons(!!data.installed);
        if (data.ok) api.toast('로컬 PaddleOCR 엔진이 준비되었습니다.', 'success');
      } catch (err) {
        if (localBtnLabel && origText) localBtnLabel.textContent = origText;
        setLocalOut(`준비하지 못했습니다: ${err.message}`, 'is-tone-caution');
      } finally {
        btn.disabled = false;
        if (localUninstallBtn) localUninstallBtn.disabled = false;
      }
    });

    if (localUninstallBtn) {
      localUninstallBtn.addEventListener('click', async () => {
        const ok = await api.confirm({
          title: '로컬 PaddleOCR 엔진 제거',
          body: '이 PC에 설치된 로컬 PaddleOCR 엔진과 신경망 모델 파일을 제거합니다. 나중에 언제든 다시 설치할 수 있습니다.',
          confirmText: '엔진 제거',
          danger: true,
        });
        if (!ok) return;
        localUninstallBtn.disabled = true;
        const origUninstallHtml = localUninstallBtn.innerHTML;
        localUninstallBtn.innerHTML = `<span class="spin" style="display:inline-flex;margin-right:4px;">${api.icon('loader-circle', 13)}</span><span>제거 중…</span>`;
        const setupBtn = el.querySelector('[data-ax-ocr-local-setup]');
        if (setupBtn) setupBtn.disabled = true;
        setLocalOut('엔진 제거 중…', 'is-tone-dim');
        try {
          const data = await getJson('/local-engine/uninstall', { method: 'POST' });
          localStatus = { installed: false, ready: false, message: data.message || '미설치' };
          setLocalOut('미설치', 'is-tone-caution');
          syncLocalButtons(false);
          api.toast('로컬 PaddleOCR 엔진을 제거했습니다.', 'success');
        } catch (err) {
          localUninstallBtn.innerHTML = origUninstallHtml;
          setLocalOut(`제거 실패: ${err.message}`, 'is-tone-caution');
          api.toast(`엔진 제거 실패: ${err.message}`, 'error');
        } finally {
          localUninstallBtn.innerHTML = '<span>엔진 제거</span>';
          localUninstallBtn.disabled = false;
          if (setupBtn) setupBtn.disabled = false;
        }
      });
    }

    el.querySelector('[data-ax-ocr-eye]').addEventListener('click', (e) => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      e.currentTarget.innerHTML = api.icon(show ? 'eye-off' : 'eye');
    });
    el.querySelector('[data-ax-ocr-check]').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      setOut('확인 중…', 'is-tone-dim');
      try {
        if (await save()) { api.toast('API 키를 저장했습니다.', 'success'); await loadSettingsState(); }
        const data = await getJson('/check-key', { method: 'POST' });
        setOut(data.message || (data.ok ? '연결됨' : '연결 안 됨'), data.ok ? 'is-tone-ok' : 'is-tone-caution');
      } catch (err) {
        setOut(`확인하지 못했습니다: ${err.message}`, 'is-tone-caution');
      } finally {
        btn.disabled = false;
      }
    });

    const saveKeyBtn = el.querySelector('[data-ax-ocr-save-key]');
    const doSaveKey = async () => {
      const val = input.value.trim();
      if (!val) {
        api.toast('저장할 API 키를 입력해 주세요.', 'info');
        input.focus({ preventScroll: true });
        return;
      }
      if (saveKeyBtn) saveKeyBtn.disabled = true;
      try {
        await save();
        api.toast('API 키를 저장했습니다.', 'success');
        await loadSettingsState();
      } catch (err) {
        api.toast(`저장 실패: ${err.message}`, 'error');
      } finally {
        if (saveKeyBtn) saveKeyBtn.disabled = false;
      }
    };
    if (saveKeyBtn) saveKeyBtn.addEventListener('click', doSaveKey);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSaveKey(); } });

    panel.setFooter([
      { label: '닫기', onClick: () => panel.close() },
    ]);
    loadSettingsState();
  }

  return {
    onLaunch(ctx) {
      sessionSeq++;
      stopPoll();
      paperId = (ctx.paperIds || [])[0] || (api.selection.paperIds() || [])[0] || null;
      lastSel = (api.selection.paperIds() || [])[0] || null;
      launching = true;
      try {
        api.inspector.open({ render: renderWork, onClose: () => { sessionSeq++; stopPoll(); hostRef = null; panelRef = null; } });
      } finally {
        launching = false;
      }
      return load();
    },
    settingsPanel: {
      render: renderSettings,
      onClose: async () => {
        await loadEngineState();
        if (hostRef && api.inspector.isOpen()) paint();
      },
    },
  };
});
