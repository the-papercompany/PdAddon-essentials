/**
 * 인용 지도 (CiteMap) — 화면 코드 (추가 기능 규격 v1 + workspace_page canvas 파일럿).
 *
 * - 작업 패널(레일 아이콘 · 오른쪽 클릭 [인용 관계 보기]):
 *     [이 글]      선행 연구(이 글이 인용한 글) · 후속 연구(이 글을 인용한 글) · 함께 볼 글
 *     [서재 전체]  많이 인용된 글 · 서재 안의 글을 많이 인용한 글 · 내보내기
 *     푸터 좌측:   분석 후 [넓게 보기](주 버튼) · [다시 분석] / 미분석 시 [분석 시작](주 버튼) · [넓게 보기]
 * - 워크스페이스 캔버스 탭(layout: "canvas", launch_mode: "inspector_expand"):
 *     상단 호버 도킹바: 컬렉션 범위 · [관계망|연대순] · 빠른 검색 · [다시 분석]
 *     하단 플로팅 HUD: [선행]/[후속] 온오프 · [인용 →/← 피인용] · [원 숫자 = 피인용/인용] · 확실/[- - - 추정] 토글
 *     노드 클릭 시 오른쪽 인스펙터와 양방향 동기화, 더블클릭 시 상세 페이지 열기, PNG 내보내기.
 * - 설정 패널(카드 [설정…]): 확실한 관계만 보기 · 화살표 방향 반전 · 원 숫자=인용 수 · 바뀌면 스스로 다시 분석
 *
 * CSS 이름은 .ax-citemap- / .ax-cm- 로 시작한다. 아이콘은 본체 묶음에 있는 Lucide 이름만 쓴다.
 */
Paperdana.addons.define('citemap', (api) => {
  'use strict';

  const esc = api.esc;
  const STRONG = 3;
  const canWrite = () => (typeof api.canWrite === 'function' ? api.canWrite() : true);
  const canExport = () => (typeof api.hasCapability === 'function' ? api.hasCapability('export_library') : true);

  // ── 인스펙터 및 공통 상태 ────────────────────────────────────────────────
  let hostRef = null;
  let panelRef = null;
  let status = null;        // GET /status
  let statusErr = '';
  let mode = 'library';     // 'paper' | 'library'
  let paperId = null;
  let lastSel = null;       // 본체가 마지막으로 알려 준 '고른 논문' — 바뀔 때만 따라간다
  let trail = [];           // 패널 안에서 제목을 눌러 옮겨 온 길 [{mode, paperId}]
  let paperData = null;
  let paperErr = '';
  let overview = null;
  let overviewErr = '';
  let seq = 0;
  let overviewSeq = 0;
  let viewAbort = null;
  let pollTimer = null;
  let autoTried = false;

  const job = () => (status && status.job) || null;
  const running = () => !!(job() && job().status === 'running');
  const hasIndex = () => !!(status && status.index && status.index.available);
  const scanInfo = () => (status && status.scan) || null;

  // ── 캔버스 페이지 상태 ───────────────────────────────────────────────────
  const cv = {
    el: null,
    ctx: null,
    canvasEl: null,
    tooltipEl: null,
    overlayEl: null,
    hudLeftEl: null,
    hudRightEl: null,
    scopeSelectEl: null,
    rescanBtn: null,
    resizeObs: null,
    themeObs: null,
    graphSeq: 0,
    graphAbort: null,
    // 데이터
    scope: 'all',          // 'all' | 'uncategorized' | 'col:<id>'
    layout: 'network',     // 'network' | 'timeline'
    onlyStrong: null,      // null(설정 따름) | true | false
    reverseArrow: null,    // null(설정 따름) | true(인용 ← 피인용) | false(인용 → 피인용)
    sizeByCites: null,     // null(설정 따름) | true(인용 수) | false(피인용 수)
    showCites: true,       // 선행 연구 강조 표시 토글
    showCitedBy: true,     // 후속 연구 강조 표시 토글
    query: '',
    raw: null,             // GET /graph 응답
    nodes: [],             // [{ id, title, authors, year, journal, in_degree, out_degree, x, y, r, colIndex }]
    nodeMap: new Map(),
    edges: [],             // [{ s, t, level, count, inverted, sn, tn }]
    citesOf: new Map(),    // id -> Set<citedId>
    citedByOf: new Map(),  // id -> Set<citingId>
    yearCols: [],          // [{ key, label, x }] (timeline 전용)
    // 인터랙션 & 카메라
    selectedId: null,
    hoveredId: null,
    pendingFocusId: null,
    tx: 0,
    ty: 0,
    scale: 1,
    w: 0,
    h: 0,
    dpr: 1,
    dragMode: '',          // '' | 'pan' | 'node'
    dragNode: null,
    dragMoved: false,
    dragStartX: 0,
    dragStartY: 0,
    dragOriginX: 0,
    dragOriginY: 0,
    panRaf: 0,
    drawRaf: 0,
    lastClickId: null,
    lastClickTime: 0,
    palette: null,
  };

  function canvasAlive() {
    return !!(cv.el && cv.el.isConnected && cv.ctx && typeof cv.ctx.isAlive === 'function' && cv.ctx.isAlive());
  }

  function isArrowReversed() {
    return cv.reverseArrow !== null ? cv.reverseArrow : !!(status && status.settings && status.settings.reverse_arrow);
  }

  function isSizedByCites() {
    return cv.sizeByCites !== null ? cv.sizeByCites : !!(status && status.settings && status.settings.size_by_cites);
  }

  function isOnlyStrong() {
    return cv.onlyStrong !== null ? cv.onlyStrong : !!(status && status.settings && status.settings.strict);
  }

  function nodeMetric(nd) {
    return isSizedByCites() ? nd.out_degree : nd.in_degree;
  }

  function updateNodeRadii() {
    cv.nodes.forEach((nd) => {
      const m = nodeMetric(nd);
      nd.r = m > 0 ? 9.2 + Math.min(12, Math.sqrt(m) * 2.7) : 7.5;
    });
  }

  function anyUiOpen() {
    return api.inspector.isOpen() || canvasAlive();
  }

  async function getJson(path, opts) {
    const res = await api.fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    return data;
  }

  // ── 자료 ──────────────────────────────────────────────────────────────────
  async function loadStatus() {
    try {
      status = await getJson('/status');
      statusErr = '';
    } catch (e) {
      statusErr = e.message || '상태를 읽지 못했습니다.';
    }
  }

  async function loadPaper() {
    const pid = paperId;
    const my = ++seq;
    if (viewAbort) { try { viewAbort.abort(); } catch (_) {} }
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    viewAbort = ctrl;
    paperErr = '';
    if (!pid || !scanInfo()) { paint(); return; }
    try {
      const data = await getJson(`/papers/${pid}`, ctrl ? { signal: ctrl.signal } : undefined);
      if (my !== seq || pid !== paperId || !api.inspector.isOpen() || !hostRef || !hostRef.isConnected) return;
      paperData = data;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (my !== seq || pid !== paperId || !api.inspector.isOpen() || !hostRef || !hostRef.isConnected) return;
      paperData = null;
      paperErr = e.message || '읽지 못했습니다.';
    }
    paint();
  }

  async function loadOverview() {
    const my = ++overviewSeq;
    const mySeq = seq;
    if (viewAbort) { try { viewAbort.abort(); } catch (_) {} }
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    viewAbort = ctrl;
    overviewErr = '';
    if (!scanInfo()) { paint(); return; }
    try {
      const data = await getJson('/overview', ctrl ? { signal: ctrl.signal } : undefined);
      if (my !== overviewSeq || mySeq !== seq || !api.inspector.isOpen() || !hostRef || !hostRef.isConnected) return;
      overview = data;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (my !== overviewSeq || mySeq !== seq || !api.inspector.isOpen() || !hostRef || !hostRef.isConnected) return;
      overview = null;
      overviewErr = e.message || '읽지 못했습니다.';
    }
    paint();
  }

  function loadView() {
    if (mode === 'paper') loadPaper(); else loadOverview();
  }

  async function refreshAll() {
    await loadStatus();
    if (!api.inspector.isOpen() || !hostRef || !hostRef.isConnected) return;
    paint();
    if (running()) { poll(true); return; }
    const sc = scanInfo();
    if (sc && sc.stale && status.settings.auto_rescan && hasIndex() && !autoTried && canWrite()) {
      autoTried = true;   // 패널을 한 번 열 때 한 번만 — 색인이 도는 중이면 지문이 계속 바뀐다
      startScan(true);
    }
    loadView();
  }

  // ── 분석 ──────────────────────────────────────────────────────────────────
  function stopPoll() { clearTimeout(pollTimer); pollTimer = null; }

  function syncBusyState() {
    const isRun = running();
    if (canvasAlive()) {
      cv.ctx.setBusy(isRun);
      if (cv.rescanBtn) {
        cv.rescanBtn.disabled = isRun || !hasIndex();
        cv.rescanBtn.classList.toggle('is-spinning', isRun);
      }
    }
  }

  function poll(quiet) {
    stopPoll();
    syncBusyState();
    const tick = async () => {
      if (!anyUiOpen()) { stopPoll(); return; }
      await loadStatus();
      syncBusyState();
      if (running()) {
        paintProgress();
        if (canvasAlive() && !scanInfo()) paintCanvasOverlay();
        pollTimer = setTimeout(tick, 700);
        return;
      }
      stopPoll();
      const j = job();
      if (j && j.status === 'failed') api.toast(`분석 실패: ${j.error || ''}`, 'error');
      else if (j && j.status === 'done' && j.result && !quiet) {
        api.toast(`인용 분석을 마쳤습니다 (${j.result.edges}건 발견).`, 'success');
      }
      paperData = null;
      overview = null;
      if (api.inspector.isOpen() && hostRef && hostRef.isConnected) {
        paint();
        loadView();
      }
      if (canvasAlive()) {
        loadCanvasGraph();
      }
    };
    pollTimer = setTimeout(tick, 300);
  }

  /** quiet: 스스로 다시 분석할 때 — 끝났다는 알림을 띄우지 않는다 */
  async function startScan(quiet) {
    if (!canWrite() || running() || !hasIndex()) return;
    try {
      const data = await getJson('/scan', { method: 'POST' });
      if (status) status.job = data.job;
      syncBusyState();
      if (api.inspector.isOpen() && hostRef && hostRef.isConnected) paint();
      if (canvasAlive() && !scanInfo()) paintCanvasOverlay();
      poll(!!quiet);
    } catch (e) {
      api.toast(`분석 시작 실패: ${e.message}`, 'error');
    }
  }

  // ── 옮겨 가기 ─────────────────────────────────────────────────────────────
  function openInspector() {
    api.inspector.open({
      render: renderWork,
      onClose: () => {
        seq++;
        overviewSeq++;
        if (viewAbort) { try { viewAbort.abort(); } catch (_) {} viewAbort = null; }
        if (!canvasAlive()) stopPoll();
        hostRef = null;
        panelRef = null;
      },
    });
  }

  /** 목록의 제목을 누르면 패널 안에서 그 글의 관계로 옮겨 간다(서가·상세 화면은 그대로). 온 길은 trail 에 남긴다 */
  function hop(pid) {
    if (mode === 'paper' && paperId === pid) {
      if (canvasAlive()) focusCanvasNode(pid, true);
      return;
    }
    trail.push({ mode, paperId });
    if (trail.length > 30) trail.shift();
    show('paper', pid);
    if (canvasAlive()) focusCanvasNode(pid, true);
  }

  function back() {
    const prev = trail.pop();
    if (prev) {
      show(prev.mode, prev.paperId);
      if (canvasAlive()) {
        if (prev.mode === 'paper' && prev.paperId) focusCanvasNode(prev.paperId, true);
        else selectCanvasNode(null, false);
      }
    }
  }

  function onHeaderBack() {
    if (!trail.length) return false;
    back();
    return true;
  }

  function show(nextMode, pid) {
    mode = nextMode;
    if (pid !== paperId) { paperId = pid; paperData = null; }
    paint();
    if (hostRef) hostRef.scrollTop = 0;
    loadView();
  }

  function onDetailOf(pid) {
    return api.selection.view() === 'detail' && (api.selection.paperIds() || [])[0] === pid;
  }

  function openDetail(pid) {
    if (typeof openDetailModal === 'function') openDetailModal(pid);
    else api.toast('상세 페이지를 열지 못했습니다.', 'warning');
  }

  async function openReader(pid, page, find) {
    let paper = api.paper.get(pid);
    if (!paper) {
      try { paper = await getJson(`/api/papers/${pid}`); } catch (e) { paper = null; }
    }
    if (paper && typeof openReaderModal === 'function') {
      openReaderModal(paper, page, { search: find || '' });
    } else {
      api.toast('리더를 열지 못했습니다.', 'warning');
    }
  }

  async function download(fmt) {
    if (!canExport()) return;
    try {
      const res = await api.fetch(`/export?format=${fmt}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `HTTP ${res.status}`);
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      a.href = url;
      a.download = `citemap-${stamp}.${fmt}`;
      a.style.display = 'none';
      a.addEventListener('click', (e) => e.stopPropagation());
      (hostRef || cv.el || document.body).appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (e) {
      api.toast(`내보내기 실패: ${e.message}`, 'error');
    }
  }

  function openCanvasTab(focusPid) {
    if (!api.page || typeof api.page.open !== 'function') return;
    const params = {};
    if (focusPid) params.focusPaperId = Number(focusPid);
    api.page.open(params);
  }

  /** 캔버스 노드 클릭 시 오른쪽 인스펙터를 해당 논문으로 동기화 */
  function syncInspectorToPaper(pid) {
    if (!pid) return;
    if (mode === 'paper' && paperId === pid && api.inspector.isOpen()) return;
    mode = 'paper';
    paperId = pid;
    paperData = null;
    trail = [];
    if (!api.inspector.isOpen()) {
      openInspector();
      if (!status) {
        refreshAll();
        return;
      }
    }
    paint();
    loadPaper();
  }

  // ── 그리기: 인스펙터 조각 ─────────────────────────────────────────────────
  function tabs() {
    return `<div class="settings-segment-group ax-citemap-tabs">
        <button type="button" class="btn-segment ${mode === 'paper' ? 'active' : ''}" data-ax-citemap-mode="paper">이 글</button>
        <button type="button" class="btn-segment ${mode === 'library' ? 'active' : ''}" data-ax-citemap-mode="library">서재 전체</button>
      </div>`;
  }

  function notice(text, tone, iconName) {
    return `<div class="ax-citemap-notice ${tone || ''}">${api.icon(iconName || 'info', 14)}<span>${esc(text)}</span></div>`;
  }

  function progressHtml() {
    const j = job();
    if (!j || j.status !== 'running') return '';
    const total = j.total || 0;
    const cur = Math.min(j.current || 0, total);
    const pct = total ? Math.round((cur / total) * 100) : 0;
    return `<div class="ax-citemap-progress">
        <div class="ax-citemap-progress-bar"><span style="width:${pct}%"></span></div>
        <div class="ax-citemap-progress-text">${total ? `${cur} / ${total}편` : '준비 중'} · ${esc(j.message || '')}</div>
      </div>`;
  }

  function cleanVolIssueNum(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    return s.replace(/^(?:제\s*)?|(?:\s*(?:권|호|집|편))$/g, '').trim();
  }

  function formatJournalWithVol(p) {
    if (!p) return '';
    const cached = (!p.volume && !p.issue && p.id && api.paper && typeof api.paper.get === 'function')
      ? api.paper.get(p.id)
      : null;
    const j = String(p.journal || (cached && (cached.journal || cached.publisher)) || '').trim();
    const vol = cleanVolIssueNum(p.volume || (cached && cached.volume) || '');
    const iss = cleanVolIssueNum(p.issue || (cached && cached.issue) || '');
    let vp = '';
    if (vol && iss) {
      vp = (vol === iss && parseInt(vol, 10) >= 7) ? vol : `${vol}-${iss}`;
    } else if (vol) {
      vp = vol;
    } else if (iss) {
      vp = iss;
    }
    if (j && vp) return `${j} ${vp}`;
    return j || vp;
  }

  function metaHtml(p) {
    const parts = [];
    if (p.authors) parts.push(`<span class="ax-citemap-author">${esc(p.authors)}</span>`);
    if (p.year) parts.push(`<span class="ax-citemap-year">${esc(p.year)}</span>`);
    const jv = formatJournalWithVol(p);
    if (jv) parts.push(`<span class="ax-citemap-journal">${esc(jv)}</span>`);
    return parts.join('<span class="ax-citemap-sep"> · </span>');
  }

  function badge(link) {
    if (link.inverted) return '<span class="ax-citemap-badge is-check" data-tooltip="인용한 글이 인용된 글보다 먼저 나온 것으로 적혀 있습니다. 서지의 연도를 확인해 보세요.">연도 확인</span>';
    return link.level >= STRONG
      ? '<span class="ax-citemap-badge is-strong" data-tooltip="제목 가까이에 저자 이름이 함께 나옵니다.">확실</span>'
      : '<span class="ax-citemap-badge" data-tooltip="제목만 나옵니다. 같은 말이 우연히 쓰였을 수 있습니다.">추정</span>';
  }

  function linkHtml(link) {
    const p = link.paper;
    const sn = link.snippet || {};
    const holder = link.evidence_paper_id;
    const more = (link.pages || []).filter(x => x.page !== sn.page);
    const moreHtml = more.length
      ? `<div class="ax-citemap-more"><span class="ax-citemap-more-label">다른 쪽</span>${more.map(x =>
          `<button type="button" class="ax-citemap-page" data-ax-citemap-read="${holder}" data-page="${x.page}" data-find="${esc(sn.hit || '')}">${esc(x.label)}</button>`).join('')}</div>`
      : '';
    return `<li class="ax-citemap-item">
        <div class="ax-citemap-item-head">
          <button type="button" class="ax-citemap-title" data-ax-citemap-open="${p.id}">${esc(p.title)}</button>
          ${badge(link)}
        </div>
        <div class="ax-citemap-meta">${metaHtml(p)}</div>
        <button type="button" class="ax-citemap-hit" data-ax-citemap-read="${holder}" data-page="${sn.page || 1}" data-find="${esc(sn.hit || '')}">
          <span class="ax-citemap-hit-page">${esc(sn.label != null ? sn.label : '')}쪽</span>
          <span class="ax-citemap-hit-text">${esc(sn.pre || '')}<mark class="search-hit">${esc(sn.hit || '')}</mark>${esc(sn.post || '')}</span>
        </button>
        ${moreHtml}
      </li>`;
  }

  function relatedHtml(r) {
    const why = [];
    if (r.co_cited) why.push(`함께 인용됨 ${r.co_cited}회`);
    if (r.shared_refs) why.push(`같은 글 인용 ${r.shared_refs}편`);
    return `<li class="ax-citemap-item">
        <div class="ax-citemap-item-head">
          <button type="button" class="ax-citemap-title" data-ax-citemap-open="${r.paper.id}">${esc(r.paper.title)}</button>
        </div>
        <div class="ax-citemap-meta">${metaHtml(r.paper)}</div>
        <div class="ax-citemap-why">${esc(why.join(' · '))}</div>
      </li>`;
  }

  function section(title, sub, items, render, emptyText) {
    return `<section class="ax-citemap-section">
        <div class="ax-citemap-sec-head">
          <span class="ax-citemap-sec-title">${esc(title)}<span class="ax-citemap-sec-count">${items.length}</span></span>
          <span class="ax-citemap-sec-sub">${esc(sub)}</span>
        </div>
        ${items.length
          ? `<ul class="ax-citemap-list">${items.map(render).join('')}</ul>`
          : `<div class="ax-citemap-empty">${esc(emptyText)}</div>`}
      </section>`;
  }

  // ── 그리기: 인스펙터 화면 ─────────────────────────────────────────────────
  function paperBody() {
    if (!paperId) return '<div class="ax-citemap-empty">서가에서 논문을 한 편 고르거나 상세 페이지를 열면 그 글의 인용 관계가 나옵니다.</div>';
    if (paperErr) return notice(paperErr, 'is-caution', 'triangle-alert');
    if (!paperData || paperData.paper.id !== paperId) return '<div class="ax-citemap-empty">불러오는 중…</div>';
    const d = paperData;
    return `<div class="ax-citemap-paper">
        <div class="ax-citemap-paper-title">${esc(d.paper.title)}</div>
        <div class="ax-citemap-meta">${metaHtml(d.paper)}</div>
        ${onDetailOf(d.paper.id) ? '' : `<div class="ax-citemap-paper-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-ax-citemap-detail="${d.paper.id}">${api.icon('file-text', 14)}<span>상세 페이지 열기</span></button>
        </div>`}
      </div>
      ${section('선행 연구', '이 글이 인용한 서재 안의 글', d.cites, linkHtml, '이 글의 본문에서 서재 안 다른 글의 제목을 찾지 못했습니다.')}
      ${section('후속 연구', '이 글을 인용한 서재 안의 글', d.cited_by, linkHtml, '서재 안에서 이 글을 인용한 곳을 찾지 못했습니다.')}
      ${d.related.length ? section('함께 볼 글', '같은 글에 함께 인용되었거나 같은 글을 인용한 논문', d.related, relatedHtml, '') : ''}`;
  }

  function rankHtml(rows, unit) {
    const top = rows.reduce((m, r) => Math.max(m, r.count), 1);
    return `<ol class="ax-citemap-rank">${rows.map((r, i) => `<li class="ax-citemap-rank-row">
        <span class="ax-citemap-rank-no">${i + 1}</span>
        <div class="ax-citemap-rank-main">
          <button type="button" class="ax-citemap-title" data-ax-citemap-open="${r.paper.id}">${esc(r.paper.title)}</button>
          <div class="ax-citemap-meta">${metaHtml(r.paper)}</div>
          <div class="ax-citemap-rank-bar"><span style="width:${Math.max(4, Math.round((r.count / top) * 100))}%"></span></div>
        </div>
        <span class="ax-citemap-rank-count">${r.count}${unit}</span>
      </li>`).join('')}</ol>`;
  }

  function when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function libraryBody() {
    if (overviewErr) return notice(overviewErr, 'is-caution', 'triangle-alert');
    if (!overview) return '<div class="ax-citemap-empty">불러오는 중…</div>';
    const o = overview;
    const st = scanInfo().stats || {};
    const skipped = (st.no_text || 0) + (st.not_indexed || 0);
    const weak = o.edges - o.strong;
    const stat = (num, label) => `<div class="ax-citemap-stat"><span class="ax-citemap-stat-num">${num}</span><span class="ax-citemap-stat-label">${label}</span></div>`;
    return `<div class="ax-citemap-stats">
        ${stat(o.edges, '인용 관계')}
        ${stat(o.linked_papers, '이어진 글')}
        ${stat(o.unlinked_papers, '이어지지 않은 글')}
      </div>
      <div class="ax-citemap-statline">확실 ${o.strong}건${weak > 0 ? ` · 추정 ${weak}건` : ''} · 본문이 있는 글 ${st.with_text || 0}편에서 찾음</div>
      ${skipped ? notice(`글자 층이 없거나 아직 색인되지 않은 ${skipped}편은 분석에서 빠졌습니다.`) : ''}
      <section class="ax-citemap-section">
        <div class="ax-citemap-sec-head">
          <span class="ax-citemap-sec-title">많이 인용된 글</span>
          <span class="ax-citemap-sec-sub">서재 안의 여러 글이 인용한 글</span>
        </div>
        ${o.most_cited.length ? rankHtml(o.most_cited, '회') : '<div class="ax-citemap-empty">아직 찾은 인용 관계가 없습니다.</div>'}
      </section>
      ${o.most_citing.length ? `<section class="ax-citemap-section">
        <div class="ax-citemap-sec-head">
          <span class="ax-citemap-sec-title">서재 안의 글을 많이 인용한 글</span>
          <span class="ax-citemap-sec-sub">이 서재의 글을 두루 딛고 선 글</span>
        </div>
        ${rankHtml(o.most_citing, '편')}
      </section>` : ''}
      ${o.edges ? `<section class="ax-citemap-section" data-addon-export-action="1">
        <div class="ax-citemap-sec-head">
          <span class="ax-citemap-sec-title">내보내기</span>
          <span class="ax-citemap-sec-sub">CSV 는 엑셀, GraphML 은 Gephi · yEd 같은 관계망 도구에서 엽니다</span>
        </div>
        <div class="ax-citemap-export">
          <button type="button" class="btn btn-secondary btn-sm" data-ax-citemap-export="csv">${api.icon('download', 14)}<span>CSV</span></button>
          <button type="button" class="btn btn-secondary btn-sm" data-ax-citemap-export="graphml">${api.icon('download', 14)}<span>GraphML</span></button>
        </div>
      </section>` : ''}
      <div class="ax-citemap-foot">${esc(when(scanInfo().scanned_at))} 분석</div>`;
  }

  function introBody() {
    return `<div class="ax-citemap-intro">
        <p>서재 안의 글들이 서로를 인용한 관계를 본문에서 찾습니다. 어떤 글의 제목이 다른 글의 본문(각주·참고문헌)에 나오면 인용으로 봅니다.</p>
      </div>`;
  }

  function bodyHtml() {
    let inner;
    if (statusErr && !status) {
      inner = notice(statusErr, 'is-caution', 'triangle-alert');
    } else if (!status) {
      inner = '<div class="ax-citemap-empty">불러오는 중…</div>';
    } else if (!scanInfo()) {
      inner = introBody()
        + (hasIndex() ? '' : notice('본문 색인이 없습니다. 설정에서 본문 색인을 켜고 색인이 끝난 뒤에 분석해 주세요.', 'is-caution', 'triangle-alert'))
        + `<div class="ax-citemap-progress-slot">${progressHtml()}</div>`;
    } else {
      const sc = scanInfo();
      const stale = sc.stale && !running()
        ? notice('분석한 뒤에 서재가 바뀌었습니다. 다시 분석하면 반영됩니다.') : '';
      inner = `${tabs()}
        <div class="ax-citemap-progress-slot">${progressHtml()}</div>
        ${stale}
        ${mode === 'paper' ? paperBody() : libraryBody()}`;
    }
    return `<div class="settings-side-panel ssp-detail addon-panel addon-citemap ax-citemap-panel">${inner}</div>`;
  }

  function setFooter() {
    if (!panelRef) return;
    const sc = scanInfo();
    const canPage = !!(api.page && typeof api.page.open === 'function');
    const scanLabel = running() ? '분석 중…' : (sc ? '다시 분석' : '분석 시작');
    const scanBtn = {
      label: scanLabel,
      align: 'left',
      disabled: running() || !hasIndex(),
      onClick: () => startScan(false),
    };
    const expandBtn = canPage ? {
      label: '넓게 보기',
      icon: 'maximize-2',
      align: 'left',
      tooltip: '새 탭에서 인용 지도 캔버스 열기',
      onClick: () => openCanvasTab(mode === 'paper' ? paperId : null),
    } : null;

    const btns = [];
    if (sc && expandBtn) {
      // 이미 분석된 상태에서는 캔버스 [넓게 보기]가 핵심 액션, [다시 분석]은 보조 유지 동작
      btns.push(Object.assign({ kind: 'primary' }, expandBtn));
      if (canWrite()) btns.push(scanBtn);
    } else {
      if (canWrite()) btns.push(Object.assign({ kind: 'primary' }, scanBtn));
      if (expandBtn) btns.push(canWrite() ? expandBtn : Object.assign({ kind: 'primary' }, expandBtn));
    }
    btns.push({ label: '닫기', onClick: () => api.inspector.close() });
    panelRef.setFooter(btns);
  }

  function paint() {
    if (!hostRef || !hostRef.isConnected || !api.inspector.isOpen()) return;
    hostRef.innerHTML = bodyHtml();
    if (panelRef && typeof panelRef.setOnBack === 'function') {
      panelRef.setOnBack(trail.length ? onHeaderBack : null, '앞에 보던 화면');
    }
    setFooter();
  }

  function paintProgress() {
    const slot = hostRef && hostRef.querySelector('.ax-citemap-progress-slot');
    if (slot) slot.innerHTML = progressHtml(); else paint();
    setFooter();
  }

  function bind(el) {
    if (el.dataset.axCitemapBound === '1') return;
    el.dataset.axCitemapBound = '1';
    el.addEventListener('click', (e) => {
      if (!e.target.closest('.ax-citemap-panel')) return;
      const m = e.target.closest('[data-ax-citemap-mode]');
      if (m) {
        if (mode === m.dataset.axCitemapMode) return;
        show(m.dataset.axCitemapMode, paperId);
        return;
      }
      const open = e.target.closest('[data-ax-citemap-open]');
      if (open) { hop(Number(open.dataset.axCitemapOpen)); return; }
      const detail = e.target.closest('[data-ax-citemap-detail]');
      if (detail) { openDetail(Number(detail.dataset.axCitemapDetail)); return; }
      const read = e.target.closest('[data-ax-citemap-read]');
      if (read) { openReader(Number(read.dataset.axCitemapRead), Number(read.dataset.page) || 1, read.dataset.find || ''); return; }
      const ex = e.target.closest('[data-ax-citemap-export]');
      if (ex) download(ex.dataset.axCitemapExport);
    });
  }

  /** 본체가 정보 창을 그릴 때마다 부른다 — 고른 논문이 바뀌었으면 그 글을 따라간다 */
  function renderWork(el, panel) {
    hostRef = el;
    panelRef = panel;
    bind(el);
    const next = (api.selection.paperIds() || [])[0] || null;
    if (next !== lastSel) {
      lastSel = next;
      if (next && next !== paperId) {
        paperId = next;
        paperData = null;
        mode = 'paper';
        trail = [];
        paint();
        loadPaper();
        return;
      }
    }
    paint();
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 캔버스 페이지 (layout: "canvas")
  // ══════════════════════════════════════════════════════════════════════════

  function readPalette() {
    const ref = cv.el || document.documentElement;
    const cs = getComputedStyle(ref);
    const get = (v, fb) => (cs.getPropertyValue(v) || '').trim() || fb;
    cv.palette = {
      bg: get('--bg-primary', '#1a1d21'),
      surface: get('--surface-raised', '#232830'),
      cardBg: get('--card-bg', '#232830'),
      textBright: get('--text-bright', '#eef2f6'),
      textMain: get('--text-main', '#cfd6df'),
      textMuted: get('--text-muted', '#96a0ad'),
      textDim: get('--text-dim', '#727c89'),
      borderSubtle: get('--border-subtle', '#323944'),
      borderActive: get('--border-active', '#566171'),
      accentBlue: get('--accent-blue', '#3b82f6'),
      accentBlueSoft: get('--accent-blue-soft', '#1e3a5f'),
      cites: get('--cm-cites', get('--accent-blue', '#3b82f6')),
      citesSoft: get('--cm-cites-soft', get('--accent-blue-soft', '#1e3a5f')),
      citedBy: get('--cm-citedby', get('--accent-orange', '#ea580c')),
      citedBySoft: get('--cm-citedby-soft', get('--accent-green-soft', '#1f3a2e')),
      warnAmber: get('--warning-amber', '#d97706'),
      fontSans: get('--font-sans', 'sans-serif'),
    };
    return cv.palette;
  }

  function scopeToQueryParams() {
    const qs = new URLSearchParams();
    if (cv.scope === 'uncategorized') {
      qs.set('uncategorized', 'true');
    } else if (cv.scope && cv.scope.indexOf('col:') === 0) {
      const cid = Number(cv.scope.slice(4));
      if (Number.isFinite(cid) && cid > 0) qs.set('collection_id', String(cid));
    }
    qs.set('include_subcollections', 'true');
    if (cv.onlyStrong !== null) {
      qs.set('only_strong', cv.onlyStrong ? 'true' : 'false');
    }
    return qs;
  }

  function populateScopeSelect(sel) {
    if (!sel) return;
    const base = [
      { value: 'all', label: '전체 서재', icon: 'library', depth: 0 },
      { value: 'uncategorized', label: '미분류', icon: 'bookmark-off', depth: 0 },
    ];
    if (api.collections && typeof api.collections.buildEntries === 'function' && typeof api.collections.enhanceSelect === 'function') {
      const colEntries = api.collections.buildEntries(null, { valuePrefix: 'col:' });
      const entries = colEntries.length ? [...base, { type: 'divider' }, ...colEntries] : base;
      const curVal = cv.scope || 'all';
      api.collections.enhanceSelect(sel, entries, {
        value: curVal,
        variant: 'dock',
        ariaLabel: '인용 지도 범위',
        placeholder: '전체 서재',
      });
      return;
    }
    sel.innerHTML = '<option value="all">전체 서재</option><option value="uncategorized">미분류</option>';
    sel.value = cv.scope || 'all';
  }

  function buildDockBar() {
    const slot = cv.ctx && cv.ctx.toolbarEl;
    if (!slot) return;
    slot.innerHTML = `
      <div class="ax-cm-dock">
        <select class="ax-cm-dock-select" data-ax-cm-scope="1" aria-label="인용 지도 범위"></select>
        <div class="ax-cm-dock-seg" role="group" aria-label="배치 방식">
          <button type="button" class="ax-cm-dock-seg-btn ${cv.layout === 'network' ? 'is-active' : ''}" data-ax-cm-layout="network">${api.icon('network', 13)}<span>관계망</span></button>
          <button type="button" class="ax-cm-dock-seg-btn ${cv.layout === 'timeline' ? 'is-active' : ''}" data-ax-cm-layout="timeline">${api.icon('clock-3', 13)}<span>연대순</span></button>
        </div>
        <div class="ax-cm-dock-search">
          <span class="ax-cm-dock-search-ico" aria-hidden="true">${api.icon('search', 13)}</span>
          <input type="text" class="ax-cm-dock-search-input" data-ax-cm-search="1" value="${esc(cv.query)}" placeholder="논문·저자 찾기" aria-label="인용 지도 내 검색">
          <button type="button" class="ax-cm-dock-search-clear" data-ax-cm-search-clear="1" aria-label="검색 지우기" ${cv.query ? '' : 'hidden'}>${api.icon('x', 12)}</button>
        </div>
        <button type="button" class="ax-cm-dock-btn ${running() ? 'is-spinning' : ''}" data-ax-cm-rescan="1" data-addon-write-action="1" aria-label="다시 분석" data-tooltip="서재 인용 다시 분석" ${running() || !hasIndex() ? 'disabled' : ''}>${api.icon('refresh-cw', 14)}</button>
      </div>`;

    cv.scopeSelectEl = slot.querySelector('[data-ax-cm-scope]');
    cv.rescanBtn = slot.querySelector('[data-ax-cm-rescan]');
    populateScopeSelect(cv.scopeSelectEl);

    if (cv.scopeSelectEl) {
      cv.scopeSelectEl.addEventListener('change', () => {
        cv.scope = cv.scopeSelectEl.value || 'all';
        updateCanvasMetaTitle();
        loadCanvasGraph();
      });
    }

    slot.querySelectorAll('[data-ax-cm-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.axCmLayout;
        if (!next || next === cv.layout) return;
        cv.layout = next;
        slot.querySelectorAll('[data-ax-cm-layout]').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.axCmLayout === cv.layout);
        });
        computeLayout();
        fitCanvasView(false);
        scheduleDraw();
      });
    });

    const searchInput = slot.querySelector('[data-ax-cm-search]');
    const clearBtn = slot.querySelector('[data-ax-cm-search-clear]');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        cv.query = searchInput.value || '';
        if (clearBtn) clearBtn.hidden = !cv.query;
        scheduleDraw();
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          const hit = findFirstSearchMatch();
          if (hit) {
            focusCanvasNode(hit.id, true);
            syncInspectorToPaper(hit.id);
          }
        } else if (e.key === 'Escape' && cv.query) {
          e.stopPropagation();
          cv.query = '';
          searchInput.value = '';
          if (clearBtn) clearBtn.hidden = true;
          scheduleDraw();
        }
      });
    }
    if (clearBtn && searchInput) {
      clearBtn.addEventListener('click', () => {
        cv.query = '';
        searchInput.value = '';
        clearBtn.hidden = true;
        scheduleDraw();
        searchInput.focus();
      });
    }

    if (cv.rescanBtn) {
      cv.rescanBtn.addEventListener('click', () => startScan(false));
    }
  }

  function updateCanvasMetaTitle() {
    if (!canvasAlive() || typeof cv.ctx.setTitle !== 'function') return;
    if (cv.scope === 'all') {
      cv.ctx.setTitle('인용 지도', '');
      return;
    }
    if (cv.scope === 'uncategorized') {
      cv.ctx.setTitle('인용 지도', '미분류');
      return;
    }
    if (cv.scope.indexOf('col:') === 0 && api.collections && typeof api.collections.list === 'function') {
      const cid = Number(cv.scope.slice(4));
      const found = (api.collections.list() || []).find(c => Number(c.id) === cid);
      cv.ctx.setTitle('인용 지도', found ? found.name : '');
    }
  }

  function resizeCanvas() {
    if (!cv.canvasEl || !cv.el) return;
    const rect = cv.el.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.w === w && cv.h === h && cv.dpr === dpr) return;
    cv.w = w;
    cv.h = h;
    cv.dpr = dpr;
    cv.canvasEl.width = Math.round(w * dpr);
    cv.canvasEl.height = Math.round(h * dpr);
    scheduleDraw();
  }

  // ── 그래프 데이터 적재 및 배치 계산 ──────────────────────────────────────
  function ingestGraph(data) {
    cv.raw = data;
    cv.nodeMap = new Map();
    cv.citesOf = new Map();
    cv.citedByOf = new Map();

    const rawNodes = (data && Array.isArray(data.nodes)) ? data.nodes : [];
    const rawEdges = (data && Array.isArray(data.edges)) ? data.edges : [];

    cv.nodes = rawNodes.map((n, idx) => {
      const inDeg = Number(n.in_degree) || 0;
      const outDeg = Number(n.out_degree) || 0;
      const node = {
        id: Number(n.id),
        title: String(n.title || '(제목 없음)'),
        authors: String(n.authors || ''),
        year: String(n.year || ''),
        journal: String(n.journal || ''),
        volume: String(n.volume || ''),
        issue: String(n.issue || ''),
        in_degree: inDeg,
        out_degree: outDeg,
        r: 7.5,
        idx,
        x: 0,
        y: 0,
        colIndex: 0,
      };
      cv.nodeMap.set(node.id, node);
      cv.citesOf.set(node.id, new Set());
      cv.citedByOf.set(node.id, new Set());
      return node;
    });
    updateNodeRadii();

    cv.edges = [];
    rawEdges.forEach((e) => {
      const sn = cv.nodeMap.get(Number(e.s));
      const tn = cv.nodeMap.get(Number(e.t));
      if (!sn || !tn || sn === tn) return;
      cv.edges.push({
        s: sn.id,
        t: tn.id,
        level: Number(e.level) || 1,
        count: Number(e.count) || 1,
        inverted: !!e.inverted,
        sn,
        tn,
      });
      cv.citesOf.get(sn.id).add(tn.id);
      cv.citedByOf.get(tn.id).add(sn.id);
    });

    if (cv.selectedId && !cv.nodeMap.has(cv.selectedId)) {
      cv.selectedId = null;
    }
    if (cv.hoveredId && !cv.nodeMap.has(cv.hoveredId)) {
      cv.hoveredId = null;
    }

    computeLayout();
  }

  function computeLayout() {
    cv.yearCols = [];
    if (!cv.nodes.length) return;
    if (cv.layout === 'timeline') layoutTimeline();
    else layoutNetwork();
  }

  function layoutNetwork() {
    const n = cv.nodes.length;
    // 1. 연결 요소(connected components) 분리
    const adj = new Map();
    cv.nodes.forEach(nd => adj.set(nd.id, []));
    cv.edges.forEach((e) => {
      adj.get(e.s).push(e.t);
      adj.get(e.t).push(e.s);
    });
    const seen = new Set();
    const comps = [];
    cv.nodes.forEach((nd) => {
      if (seen.has(nd.id)) return;
      const comp = [];
      const q = [nd];
      seen.add(nd.id);
      while (q.length) {
        const cur = q.shift();
        comp.push(cur);
        (adj.get(cur.id) || []).forEach((nbId) => {
          if (!seen.has(nbId)) {
            seen.add(nbId);
            const nb = cv.nodeMap.get(nbId);
            if (nb) q.push(nb);
          }
        });
      }
      comps.push(comp);
    });
    comps.sort((a, b) => b.length - a.length);

    // 2. 컴포넌트별 황금각 초기 배치 + 소규모 스프링 정착
    const golden = Math.PI * (3 - Math.sqrt(5));
    const compBoxes = [];
    comps.forEach((comp) => {
      const m = comp.length;
      const spread = Math.max(48, Math.sqrt(m) * 44);
      comp.forEach((nd, i) => {
        const angle = i * golden;
        const dist = m <= 1 ? 0 : spread * Math.sqrt((i + 0.5) / m);
        nd.x = Math.cos(angle) * dist;
        nd.y = Math.sin(angle) * dist;
      });

      if (m > 1) {
        const idSet = new Set(comp.map(nd => nd.id));
        const compEdges = cv.edges.filter(e => idSet.has(e.s) && idSet.has(e.t));
        const iters = m > 220 ? 70 : (m > 100 ? 110 : 150);
        const k = Math.max(66, Math.min(110, 62 + Math.sqrt(m) * 7));
        const k2 = k * k;
        const dx = new Float64Array(m);
        const dy = new Float64Array(m);
        const localIdx = new Map();
        comp.forEach((nd, i) => localIdx.set(nd.id, i));

        for (let it = 0; it < iters; it++) {
          const temp = (1 - it / iters) * (k * 0.45) + 1.2;
          dx.fill(0);
          dy.fill(0);

          // 반발력 (대규모일 땐 스텝 샘플링으로 60ms 이내 보장)
          const step = m > 240 ? 2 : 1;
          for (let i = 0; i < m; i++) {
            const ni = comp[i];
            for (let j = i + 1; j < m; j += step) {
              const nj = comp[j];
              let vx = ni.x - nj.x;
              let vy = ni.y - nj.y;
              let d2 = vx * vx + vy * vy;
              if (d2 < 0.01) { vx = 0.5; vy = -0.5; d2 = 0.5; }
              const d = Math.sqrt(d2);
              const minSep = ni.r + nj.r + 22;
              let rep = (k2 / d) * step;
              if (d < minSep) rep += (minSep - d) * 6;
              const fx = (vx / d) * rep;
              const fy = (vy / d) * rep;
              dx[i] += fx; dy[i] += fy;
              dx[j] -= fx; dy[j] -= fy;
            }
          }

          // 인력 (인용 간선)
          for (let ei = 0; ei < compEdges.length; ei++) {
            const e = compEdges[ei];
            const ia = localIdx.get(e.s);
            const ib = localIdx.get(e.t);
            const na = comp[ia];
            const nb = comp[ib];
            const vx = na.x - nb.x;
            const vy = na.y - nb.y;
            const d = Math.max(1, Math.hypot(vx, vy));
            const att = (d * d) / (k * 1.45);
            const fx = (vx / d) * att;
            const fy = (vy / d) * att;
            dx[ia] -= fx; dy[ia] -= fy;
            dx[ib] += fx; dy[ib] += fy;
          }

          // 약한 중심 중력
          for (let i = 0; i < m; i++) {
            dx[i] -= comp[i].x * 0.08;
            dy[i] -= comp[i].y * 0.08;
            const len = Math.hypot(dx[i], dy[i]) || 1;
            const move = Math.min(len, temp);
            comp[i].x += (dx[i] / len) * move;
            comp[i].y += (dy[i] / len) * move;
          }
        }

        // 최종 충돌 해소 4회
        for (let pass = 0; pass < 4; pass++) {
          for (let i = 0; i < m; i++) {
            for (let j = i + 1; j < m; j++) {
              const ni = comp[i];
              const nj = comp[j];
              const vx = ni.x - nj.x;
              const vy = ni.y - nj.y;
              const d = Math.hypot(vx, vy) || 0.01;
              const need = ni.r + nj.r + 24;
              if (d < need) {
                const push = (need - d) * 0.5;
                const ux = vx / d;
                const uy = vy / d;
                ni.x += ux * push; ni.y += uy * push;
                nj.x -= ux * push; nj.y -= uy * push;
              }
            }
          }
        }
      }

      // 컴포넌트 경계 박스 정규화 (중심 0,0)
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      comp.forEach((nd) => {
        minX = Math.min(minX, nd.x - nd.r);
        maxX = Math.max(maxX, nd.x + nd.r);
        minY = Math.min(minY, nd.y - nd.r);
        maxY = Math.max(maxY, nd.y + nd.r);
      });
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      comp.forEach((nd) => { nd.x -= cx; nd.y -= cy; });
      compBoxes.push({
        comp,
        w: Math.max(80, maxX - minX + 70),
        h: Math.max(80, maxY - minY + 70),
      });
    });

    // 3. 컴포넌트 선반 패킹 (주 그래프 옆/아래로 단정하게 정돈)
    if (compBoxes.length > 1) {
      const mainBox = compBoxes[0];
      const maxRowW = Math.max(mainBox.w * 1.45, Math.sqrt(n) * 145);
      let cursorX = 0;
      let cursorY = 0;
      let rowH = 0;
      compBoxes.forEach((box, idx) => {
        if (idx > 0 && cursorX + box.w > maxRowW) {
          cursorX = 0;
          cursorY += rowH + 36;
          rowH = 0;
        }
        const ox = cursorX + box.w * 0.5;
        const oy = cursorY + box.h * 0.5;
        box.comp.forEach((nd) => {
          nd.x += ox;
          nd.y += oy;
        });
        cursorX += box.w + 36;
        rowH = Math.max(rowH, box.h);
      });
    }
  }

  function layoutTimeline() {
    const groups = new Map();
    cv.nodes.forEach((nd) => {
      const yr = /^\d{4}$/.test(nd.year) ? nd.year : 'unknown';
      if (!groups.has(yr)) groups.set(yr, []);
      groups.get(yr).push(nd);
    });
    const keys = Array.from(groups.keys()).sort((a, b) => {
      if (a === 'unknown') return 1;
      if (b === 'unknown') return -1;
      return Number(a) - Number(b);
    });

    const colStep = keys.length > 12 ? 150 : 180;
    const rowStep = 76;
    cv.yearCols = keys.map((key, idx) => ({
      key,
      label: key === 'unknown' ? '연도 미상' : key,
      x: idx * colStep,
    }));

    keys.forEach((key, ci) => {
      const arr = groups.get(key);
      arr.sort((a, b) => (b.in_degree - a.in_degree) || a.title.localeCompare(b.title));
      const offset = -((arr.length - 1) * rowStep) * 0.5;
      arr.forEach((nd, ri) => {
        nd.colIndex = ci;
        nd.x = ci * colStep;
        nd.y = offset + ri * rowStep;
      });
    });

    // 2-pass barycenter 정렬로 교차 완화
    for (let pass = 0; pass < 2; pass++) {
      const seqKeys = pass === 0 ? keys : keys.slice().reverse();
      seqKeys.forEach((key) => {
        const arr = groups.get(key);
        if (arr.length <= 1) return;
        const scores = new Map();
        arr.forEach((nd) => {
          const nbs = [];
          (cv.citesOf.get(nd.id) || []).forEach(id => { const o = cv.nodeMap.get(id); if (o) nbs.push(o.y); });
          (cv.citedByOf.get(nd.id) || []).forEach(id => { const o = cv.nodeMap.get(id); if (o) nbs.push(o.y); });
          scores.set(nd.id, nbs.length ? (nbs.reduce((s, v) => s + v, 0) / nbs.length) : nd.y);
        });
        arr.sort((a, b) => (scores.get(a.id) - scores.get(b.id)) || (b.in_degree - a.in_degree));
        const offset = -((arr.length - 1) * rowStep) * 0.5;
        arr.forEach((nd, ri) => { nd.y = offset + ri * rowStep; });
      });
    }
  }

  // ── 카메라 및 포커스 ─────────────────────────────────────────────────────
  function fitCanvasView(animate) {
    if (!cv.nodes.length || !cv.w || !cv.h) {
      cv.tx = cv.w * 0.5;
      cv.ty = cv.h * 0.5;
      cv.scale = 1;
      updateZoomHud();
      return;
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    cv.nodes.forEach((nd) => {
      minX = Math.min(minX, nd.x - nd.r - 40);
      maxX = Math.max(maxX, nd.x + nd.r + 40);
      minY = Math.min(minY, nd.y - nd.r - 36);
      maxY = Math.max(maxY, nd.y + nd.r + 36);
    });
    const padTop = 76;
    const padBottom = 68;
    const padSide = 56;
    const availW = Math.max(120, cv.w - padSide * 2);
    const availH = Math.max(120, cv.h - padTop - padBottom);
    const bw = Math.max(100, maxX - minX);
    const bh = Math.max(100, maxY - minY);
    const targetScale = Math.max(0.28, Math.min(1.35, Math.min(availW / bw, availH / bh)));
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const targetTx = cv.w * 0.5 - cx * targetScale;
    const targetTy = padTop + availH * 0.5 - cy * targetScale;
    if (animate) animateCamera(targetTx, targetTy, targetScale);
    else {
      cancelPanAnim();
      cv.tx = targetTx;
      cv.ty = targetTy;
      cv.scale = targetScale;
      updateZoomHud();
      scheduleDraw();
    }
  }

  function cancelPanAnim() {
    if (cv.panRaf) {
      cancelAnimationFrame(cv.panRaf);
      cv.panRaf = 0;
    }
  }

  function animateCamera(targetTx, targetTy, targetScale) {
    cancelPanAnim();
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      cv.tx = targetTx; cv.ty = targetTy; cv.scale = targetScale;
      updateZoomHud(); scheduleDraw();
      return;
    }
    const sx = cv.tx, sy = cv.ty, ss = cv.scale;
    const t0 = performance.now();
    const dur = 260;
    const step = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const ease = 1 - Math.pow(1 - p, 3);
      cv.tx = sx + (targetTx - sx) * ease;
      cv.ty = sy + (targetTy - sy) * ease;
      cv.scale = ss + (targetScale - ss) * ease;
      updateZoomHud();
      drawCanvas();
      if (p < 1) cv.panRaf = requestAnimationFrame(step);
      else cv.panRaf = 0;
    };
    cv.panRaf = requestAnimationFrame(step);
  }

  function zoomAt(factor, screenX, screenY) {
    cancelPanAnim();
    const nextScale = Math.max(0.2, Math.min(3.4, cv.scale * factor));
    const ratio = nextScale / cv.scale;
    cv.tx = screenX - (screenX - cv.tx) * ratio;
    cv.ty = screenY - (screenY - cv.ty) * ratio;
    cv.scale = nextScale;
    updateZoomHud();
    scheduleDraw();
  }

  function selectCanvasNode(pid, openInsp) {
    cv.selectedId = (pid && cv.nodeMap.has(pid)) ? pid : null;
    updateHudLeft();
    scheduleDraw();
    if (openInsp && cv.selectedId) {
      syncInspectorToPaper(cv.selectedId);
    }
  }

  function focusCanvasNode(pid, animate) {
    const nd = pid ? cv.nodeMap.get(Number(pid)) : null;
    if (!nd) {
      cv.pendingFocusId = pid ? Number(pid) : null;
      return;
    }
    cv.pendingFocusId = null;
    cv.selectedId = nd.id;
    updateHudLeft();
    const targetScale = Math.max(cv.scale, 1.02);
    const targetTx = cv.w * 0.5 - nd.x * targetScale;
    const targetTy = cv.h * 0.5 - nd.y * targetScale;
    if (animate) animateCamera(targetTx, targetTy, targetScale);
    else {
      cv.tx = targetTx; cv.ty = targetTy; cv.scale = targetScale;
      updateZoomHud(); scheduleDraw();
    }
  }

  function worldFromScreen(sx, sy) {
    return { x: (sx - cv.tx) / cv.scale, y: (sy - cv.ty) / cv.scale };
  }

  function hitTestNode(sx, sy) {
    const wpt = worldFromScreen(sx, sy);
    const pad = Math.max(6, 7 / Math.max(0.5, cv.scale));
    for (let i = cv.nodes.length - 1; i >= 0; i--) {
      const nd = cv.nodes[i];
      const d = Math.hypot(wpt.x - nd.x, wpt.y - nd.y);
      if (d <= nd.r + pad) return nd;
    }
    return null;
  }

  function findFirstSearchMatch() {
    const q = (cv.query || '').trim().toLowerCase();
    if (!q) return null;
    return cv.nodes.find((nd) =>
      nd.title.toLowerCase().indexOf(q) >= 0 || nd.authors.toLowerCase().indexOf(q) >= 0
    ) || null;
  }

  // ── 캔버스 렌더러 (HiDPI + 테마 토큰 + 겹침 방지 라벨) ───────────────────
  function scheduleDraw() {
    if (cv.drawRaf) return;
    cv.drawRaf = requestAnimationFrame(() => {
      cv.drawRaf = 0;
      drawCanvas();
    });
  }

  function shortLabel(text, maxLen) {
    const s = String(text || '').trim();
    if (s.length <= maxLen) return s;
    return `${s.slice(0, maxLen - 1)}…`;
  }

  function firstAuthor(authors) {
    const s = String(authors || '').trim();
    if (!s) return '';
    const part = s.split(';')[0].split(',')[0].trim();
    return part.length > 10 ? `${part.slice(0, 9)}…` : part;
  }

  function renderGraphToContext(g, width, height, dpr, tx, ty, scale, pal, opts) {
    const o = opts || {};
    g.save();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (o.fillBg) {
      g.fillStyle = pal.bg;
      g.fillRect(0, 0, width, height);
    } else {
      g.clearRect(0, 0, width, height);
    }

    if (!cv.nodes.length) {
      g.restore();
      return;
    }

    // 검색 일치 집합
    const q = (cv.query || '').trim().toLowerCase();
    const searchHits = new Set();
    if (q) {
      cv.nodes.forEach((nd) => {
        if (nd.title.toLowerCase().indexOf(q) >= 0 || nd.authors.toLowerCase().indexOf(q) >= 0) {
          searchHits.add(nd.id);
        }
      });
    }

    const focusId = cv.selectedId || cv.hoveredId || null;
    const citesSet = (focusId && cv.showCites) ? (cv.citesOf.get(focusId) || new Set()) : new Set();
    const citedBySet = (focusId && cv.showCitedBy) ? (cv.citedByOf.get(focusId) || new Set()) : new Set();
    const hasFocus = !!focusId;

    // 1. 연대순 가이드선 (월드 X -> 스크린 X)
    if (cv.layout === 'timeline' && cv.yearCols.length) {
      g.save();
      g.font = `600 11px ${pal.fontSans}`;
      g.textAlign = 'center';
      g.textBaseline = 'bottom';
      cv.yearCols.forEach((col) => {
        const sx = col.x * scale + tx;
        if (sx < -40 || sx > width + 40) return;
        g.strokeStyle = pal.borderSubtle;
        g.globalAlpha = 0.5;
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(sx, 62);
        g.lineTo(sx, height - 66);
        g.stroke();

        g.globalAlpha = 0.78;
        g.fillStyle = pal.textDim;
        g.fillText(col.label, sx, height - 52);
      });
      g.restore();
    }

    // 2. 월드 변환 진입 -> 간선 그리기
    g.save();
    g.translate(tx, ty);
    g.scale(scale, scale);

    const reverseArrow = isArrowReversed();
    cv.edges.forEach((e) => {
      const sn = e.sn;
      const tn = e.tn;
      const isOutFocus = hasFocus && cv.showCites && e.s === focusId;   // 선행 연구 방향 (이 글이 인용함)
      const isInFocus = hasFocus && cv.showCitedBy && e.t === focusId;  // 후속 연구 방향 (이 글을 인용함)
      const active = isOutFocus || isInFocus;

      // 색상 = 테마 대비 토큰(선행: --cm-cites, 후속: --cm-citedby), 선 종류 = 확실(실선)/추정(점선)
      if (hasFocus && !active) {
        g.globalAlpha = 0.1;
        g.strokeStyle = pal.textDim;
        g.lineWidth = 1 / Math.max(0.65, scale);
      } else if (isInFocus) {
        g.globalAlpha = 0.94;
        g.strokeStyle = pal.citedBy;
        g.lineWidth = 2.15 / Math.max(0.75, scale);
      } else if (isOutFocus) {
        g.globalAlpha = 0.94;
        g.strokeStyle = pal.cites;
        g.lineWidth = 2.15 / Math.max(0.75, scale);
      } else {
        g.globalAlpha = e.level >= STRONG ? 0.44 : 0.48;
        g.strokeStyle = pal.textMuted;
        g.lineWidth = (e.level >= STRONG ? 1.2 : 1.15) / Math.max(0.7, scale);
      }

      // 줌 배율과 무관하게 스크린 기준 6px/5px 점선이 또렷하게 유지되도록 스케일 보정
      if (e.level < STRONG) {
        const dashScale = Math.max(0.35, scale);
        g.lineCap = 'butt';
        g.setLineDash([6 / dashScale, 5 / dashScale]);
      } else {
        g.setLineDash([]);
      }

      // 화살표 방향: 기본(인용 → 피인용: sn → tn), 반전(인용 ← 피인용: tn → sn)
      const fromN = reverseArrow ? tn : sn;
      const toN = reverseArrow ? sn : tn;
      const dx = toN.x - fromN.x;
      const dy = toN.y - fromN.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const startX = fromN.x + ux * (fromN.r + 2);
      const startY = fromN.y + uy * (fromN.r + 2);
      const endX = toN.x - ux * (toN.r + 5);
      const endY = toN.y - uy * (toN.r + 5);

      // 곡률: 타임라인에선 수평 거리 비례 호, 네트워크에선 부드러운 미세 곡선
      const curveFactor = cv.layout === 'timeline'
        ? Math.min(48, Math.max(16, Math.abs(dx) * 0.14)) * (dy >= 0 ? -1 : 1)
        : Math.min(20, dist * 0.08);
      const midX = (startX + endX) * 0.5 - uy * curveFactor;
      const midY = (startY + endY) * 0.5 + ux * curveFactor;

      g.beginPath();
      g.moveTo(startX, startY);
      g.quadraticCurveTo(midX, midY, endX, endY);
      g.stroke();

      // 연도 역전(inverted)은 전체 지도 잡음을 피하기 위해 해당 노드를 선택·호버했을 때만 곡선 중점에 표식 표시
      if (e.inverted && hasFocus && active) {
        const qx = 0.25 * startX + 0.5 * midX + 0.25 * endX;
        const qy = 0.25 * startY + 0.5 * midY + 0.25 * endY;
        g.setLineDash([]);
        g.fillStyle = pal.warnAmber;
        g.beginPath();
        g.arc(qx, qy, 2.8 / Math.max(0.8, Math.min(1.4, scale)), 0, Math.PI * 2);
        g.fill();
      }

      // 화살촉 (끝점 접선 방향)
      if (!hasFocus || active) {
        const txDir = endX - midX;
        const tyDir = endY - midY;
        const tLen = Math.hypot(txDir, tyDir) || 1;
        const ax = txDir / tLen;
        const ay = tyDir / tLen;
        const head = (active ? 7.2 : 5.5) / Math.max(0.85, Math.min(1.4, scale));
        g.setLineDash([]);
        g.fillStyle = g.strokeStyle;
        g.beginPath();
        g.moveTo(endX, endY);
        g.lineTo(endX - ax * head - ay * (head * 0.48), endY - ay * head + ax * (head * 0.48));
        g.lineTo(endX - ax * head + ay * (head * 0.48), endY - ay * head - ax * (head * 0.48));
        g.closePath();
        g.fill();
      }
    });
    g.setLineDash([]);

    // 3. 노드 그리기
    cv.nodes.forEach((nd) => {
      const isSel = nd.id === cv.selectedId;
      const isHov = nd.id === cv.hoveredId;
      const isCites = hasFocus && citesSet.has(nd.id);
      const isCitedBy = hasFocus && citedBySet.has(nd.id);
      const isSearch = searchHits.has(nd.id);
      const isDim = (hasFocus && !isSel && !isHov && !isCites && !isCitedBy) || (q && !isSearch && !isSel && !isHov);

      g.globalAlpha = isDim ? 0.18 : 1;

      // 검색 매치 또는 선택 외곽 링
      if (isSel || isSearch) {
        g.beginPath();
        g.arc(nd.x, nd.y, nd.r + 4.5, 0, Math.PI * 2);
        g.strokeStyle = isSel ? pal.textBright : pal.cites;
        g.globalAlpha = isSel ? 0.32 : 0.72;
        g.lineWidth = 2.2;
        g.stroke();
        g.globalAlpha = 1;
      }

      const isMutual = isCites && isCitedBy;
      g.beginPath();
      g.arc(nd.x, nd.y, nd.r, 0, Math.PI * 2);
      if (isSel) {
        // 선택 중심 노드: 가장 진한 잉크색(--text-bright)으로 선행·후속 색과 명확히 분리
        g.fillStyle = pal.textBright;
        g.strokeStyle = pal.bg;
        g.lineWidth = 2.2;
        g.fill();
        g.stroke();
      } else if (isMutual) {
        // 상호 인용 노드: 좌측 선행색 + 우측 후속색 반원 테두리로 양방향 명시
        g.fillStyle = pal.cardBg;
        g.fill();
        g.beginPath();
        g.arc(nd.x, nd.y, nd.r, Math.PI * 0.5, Math.PI * 1.5);
        g.strokeStyle = pal.cites;
        g.lineWidth = 2.6;
        g.stroke();
        g.beginPath();
        g.arc(nd.x, nd.y, nd.r, -Math.PI * 0.5, Math.PI * 0.5);
        g.strokeStyle = pal.citedBy;
        g.lineWidth = 2.6;
        g.stroke();
      } else if (isCitedBy) {
        g.fillStyle = pal.cardBg;
        g.fill();
        g.fillStyle = pal.citedBySoft;
        g.fill();
        g.strokeStyle = pal.citedBy;
        g.lineWidth = 2.5;
        g.stroke();
      } else if (isCites) {
        g.fillStyle = pal.cardBg;
        g.fill();
        g.fillStyle = pal.citesSoft;
        g.fill();
        g.strokeStyle = pal.cites;
        g.lineWidth = 2.5;
        g.stroke();
      } else if (isHov) {
        g.fillStyle = pal.cardBg;
        g.strokeStyle = pal.textBright;
        g.lineWidth = 2.2;
        g.fill();
        g.stroke();
      } else {
        const m = nodeMetric(nd);
        g.fillStyle = m >= 3 ? pal.citesSoft : pal.cardBg;
        g.strokeStyle = m >= 3 ? pal.cites : pal.textDim;
        g.lineWidth = m >= 3 ? 1.8 : 1.25;
        g.fill();
        g.stroke();
      }

      // 기준 지표(피인용 또는 인용) 1건 이상인 모든 노드에 일관되게 숫자 표기
      const metricVal = nodeMetric(nd);
      if (metricVal > 0 && scale >= 0.5 && !isDim) {
        g.fillStyle = isSel ? pal.bg : pal.textBright;
        const fontPx = metricVal >= 10 ? 9 : 9.8;
        g.font = `600 ${fontPx}px ${pal.fontSans}`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(String(metricVal), nd.x, nd.y + 0.5);
      }
    });

    g.restore(); // 월드 변환 해제

    // 4. 스크린 좌표계에서 라벨 그리기 (줌과 무관하게 또렷한 타이포 + 겹침 방지)
    const placedBoxes = [];
    const overlaps = (box) => {
      for (let i = 0; i < placedBoxes.length; i++) {
        const b = placedBoxes[i];
        if (box.x < b.x + b.w && box.x + box.w > b.x && box.y < b.y + b.h && box.y + box.h > b.y) {
          return true;
        }
      }
      return false;
    };

    const prioritized = cv.nodes.slice().sort((a, b) => {
      const score = (nd) => {
        const primary = nodeMetric(nd);
        const secondary = isSizedByCites() ? nd.in_degree : nd.out_degree;
        if (nd.id === cv.selectedId) return 10000;
        if (nd.id === cv.hoveredId) return 9000;
        if (searchHits.has(nd.id)) return 8000;
        if (hasFocus && (citesSet.has(nd.id) || citedBySet.has(nd.id))) return 7000 + primary;
        return primary * 10 + secondary;
      };
      return score(b) - score(a);
    });

    const maxLabels = o.maxLabels || (scale >= 1.15 ? 85 : (scale >= 0.8 ? 48 : 22));
    let drawnLabels = 0;

    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'top';
    for (let i = 0; i < prioritized.length; i++) {
      if (drawnLabels >= maxLabels) break;
      const nd = prioritized[i];
      const isSel = nd.id === cv.selectedId;
      const isHov = nd.id === cv.hoveredId;
      const isSearch = searchHits.has(nd.id);
      const isNeighbor = hasFocus && (citesSet.has(nd.id) || citedBySet.has(nd.id));
      const mustShow = isSel || isHov || isSearch || isNeighbor;

      if (!mustShow && hasFocus && !o.exportFull) continue;
      if (!mustShow && q && !o.exportFull) continue;
      if (!mustShow && !o.exportFull && scale < 0.72 && nodeMetric(nd) < 2 && i > 12) continue;

      const sx = nd.x * scale + tx;
      const sy = (nd.y + nd.r) * scale + ty + 5;
      if (sx < -120 || sx > width + 120 || sy < (o.exportFull ? 12 : 48) || sy > height - (o.exportFull ? 12 : 48)) continue;

      const mainText = shortLabel(nd.title, isSel || isHov ? 26 : 19);
      const showSub = (isSel || isHov || scale >= 1.05) && (nd.authors || nd.year);
      const subParts = [];
      const au = firstAuthor(nd.authors);
      if (au) subParts.push(au);
      if (nd.year) subParts.push(nd.year);
      const subText = showSub ? subParts.join(' · ') : '';

      g.font = `${isSel || isHov ? '600' : '400'} 11.5px ${pal.fontSans}`;
      const tw = Math.ceil(g.measureText(mainText).width);
      const boxW = tw + 10;
      const boxH = subText ? 30 : 17;
      const box = { x: sx - boxW * 0.5, y: sy - 2, w: boxW, h: boxH };

      if (!isSel && !isHov && overlaps(box)) continue;
      placedBoxes.push(box);
      drawnLabels++;

      // 한지·배경 텍스처를 가리지 않는 글자 윤곽선 헤일로 (사각 패치 제거)
      g.lineJoin = 'round';
      g.miterLimit = 2;
      g.strokeStyle = pal.bg;
      g.lineWidth = 4;
      g.globalAlpha = 0.86;
      g.strokeText(mainText, sx, sy);

      g.globalAlpha = 1;
      const isCitesLbl = hasFocus && citesSet.has(nd.id);
      const isCitedByLbl = hasFocus && citedBySet.has(nd.id);
      if (isSel) g.fillStyle = pal.textBright;
      else if (isCitesLbl && !isCitedByLbl) g.fillStyle = pal.cites;
      else if (isCitedByLbl && !isCitesLbl) g.fillStyle = pal.citedBy;
      else g.fillStyle = (isHov || isSearch || isNeighbor) ? pal.textBright : pal.textMain;
      g.fillText(mainText, sx, sy);

      if (subText) {
        g.font = `400 10px ${pal.fontSans}`;
        g.lineWidth = 3.2;
        g.globalAlpha = 0.86;
        g.strokeText(subText, sx, sy + 14);
        g.globalAlpha = 1;
        g.fillStyle = pal.textDim;
        g.fillText(subText, sx, sy + 14);
      }
    }
    g.restore();
    g.restore();
  }

  function drawCanvas() {
    if (!cv.canvasEl || !cv.w || !cv.h) return;
    const g = cv.canvasEl.getContext('2d');
    if (!g) return;
    const pal = cv.palette || readPalette();
    renderGraphToContext(g, cv.w, cv.h, cv.dpr, cv.tx, cv.ty, cv.scale, pal, { fillBg: false });
  }

  // ── 캔버스 HUD · 툴팁 · 오버레이 ─────────────────────────────────────────
  function updateZoomHud() {
    const pct = cv.hudRightEl && cv.hudRightEl.querySelector('[data-ax-cm-zoom-pct]');
    if (pct) pct.textContent = `${Math.round(cv.scale * 100)}%`;
  }

  function updateHudLeft() {
    if (!cv.hudLeftEl) return;
    if (!cv.nodes.length) {
      cv.hudLeftEl.hidden = true;
      return;
    }
    cv.hudLeftEl.hidden = false;
    const st = (cv.raw && cv.raw.stats) || {};
    const nCount = st.total_nodes != null ? st.total_nodes : cv.nodes.length;
    const eCount = st.total_edges != null ? st.total_edges : cv.edges.length;
    const sel = cv.selectedId ? cv.nodeMap.get(cv.selectedId) : null;

    if (sel) {
      cv.hudLeftEl.innerHTML = `
        <span class="ax-cm-hud-sel">
          <span class="ax-cm-hud-sel-title">${esc(sel.title)}</span>
        </span>
        <span class="ax-cm-hud-sep" aria-hidden="true"></span>
        <button type="button" class="ax-cm-pill is-cites${cv.showCites ? '' : ' is-off'}" data-ax-cm-toggle-cites="1" aria-pressed="${cv.showCites ? 'true' : 'false'}" ${sel.out_degree === 0 ? 'disabled' : ''} data-tooltip="${cv.showCites ? '선행 연구 강조 끄기' : '선행 연구 강조 켜기'}">선행 ${sel.out_degree}</button>
        <button type="button" class="ax-cm-pill is-citedby${cv.showCitedBy ? '' : ' is-off'}" data-ax-cm-toggle-citedby="1" aria-pressed="${cv.showCitedBy ? 'true' : 'false'}" ${sel.in_degree === 0 ? 'disabled' : ''} data-tooltip="${cv.showCitedBy ? '후속 연구 강조 끄기' : '후속 연구 강조 켜기'}">후속 ${sel.in_degree}</button>
        <span class="ax-cm-hud-sep" aria-hidden="true"></span>
        <button type="button" class="ax-cm-hud-btn" data-ax-cm-open-insp="1" data-tooltip="오른쪽 인스펙터에서 인용 구절 보기">${api.icon('file-text', 13)}<span>상세</span></button>
        <button type="button" class="ax-cm-hud-btn" data-ax-cm-clear-sel="1" aria-label="선택 해제" data-tooltip="선택 해제">${api.icon('x', 13)}</button>`;
    } else {
      const rev = isArrowReversed();
      const byCites = isSizedByCites();
      const strongOnly = isOnlyStrong();
      cv.hudLeftEl.innerHTML = `
        <span class="ax-cm-hud-stat">글 ${nCount}편 · 관계 ${eCount}건</span>
        <span class="ax-cm-hud-sep" aria-hidden="true"></span>
        <button type="button" class="ax-cm-pill is-cites${cv.showCites ? '' : ' is-off'}" data-ax-cm-toggle-cites="1" aria-pressed="${cv.showCites ? 'true' : 'false'}" data-tooltip="${cv.showCites ? '선행 연구 강조 켜짐 — 클릭해 끄기' : '선행 연구 강조 꺼짐 — 클릭해 켜기'}">선행</button>
        <button type="button" class="ax-cm-pill is-citedby${cv.showCitedBy ? '' : ' is-off'}" data-ax-cm-toggle-citedby="1" aria-pressed="${cv.showCitedBy ? 'true' : 'false'}" data-tooltip="${cv.showCitedBy ? '후속 연구 강조 켜짐 — 클릭해 끄기' : '후속 연구 강조 꺼짐 — 클릭해 켜기'}">후속</button>
        <span class="ax-cm-hud-sep" aria-hidden="true"></span>
        <button type="button" class="ax-cm-hud-btn ax-cm-hud-chip-btn${rev ? ' is-active' : ''}" data-ax-cm-toggle-arrow="1" aria-pressed="${rev ? 'true' : 'false'}" data-tooltip="클릭해 화살표 방향 전환 (${rev ? '현재: 인용 ← 피인용' : '현재: 인용 → 피인용'})">${rev ? '인용 ← 피인용' : '인용 → 피인용'}</button>
        <button type="button" class="ax-cm-hud-btn ax-cm-hud-chip-btn${byCites ? ' is-active' : ''}" data-ax-cm-toggle-metric="1" aria-pressed="${byCites ? 'true' : 'false'}" data-tooltip="클릭해 원 크기·숫자 기준 전환 (${byCites ? '현재: 인용 수' : '현재: 피인용 수'})">${byCites ? '원 숫자 = 인용' : '원 숫자 = 피인용'}</button>
        <span class="ax-cm-hud-sep ax-cm-legend-extra" aria-hidden="true"></span>
        <span class="ax-cm-line-legend ax-cm-legend-extra" data-tooltip="저자·제목이 함께 확인된 확실한 인용"><span class="ax-cm-line-swatch is-solid" aria-hidden="true"></span>확실</span>
        <button type="button" class="ax-cm-hud-btn ax-cm-line-toggle${strongOnly ? ' is-off' : ''}" data-ax-cm-toggle-inferred="1" aria-pressed="${strongOnly ? 'false' : 'true'}" data-tooltip="${strongOnly ? '추정 인용(점선) 숨김 중 — 클릭해 함께 보기' : '추정 인용(점선) 표시 중 — 클릭해 숨기기'}"><span class="ax-cm-line-swatch is-dashed" aria-hidden="true"></span><span>추정</span></button>`;
    }
  }

  function updateTooltip(nd, sx, sy) {
    if (!cv.tooltipEl) return;
    if (!nd || cv.dragMode) {
      cv.tooltipEl.hidden = true;
      return;
    }
    const jv = formatJournalWithVol(nd);
    const meta = [nd.authors, nd.year, jv].filter(Boolean).join(' · ');
    cv.tooltipEl.innerHTML = `
      <div class="ax-cm-tooltip-title">${esc(nd.title)}</div>
      ${meta ? `<div class="ax-cm-tooltip-meta">${esc(meta)}</div>` : ''}
      <div class="ax-cm-tooltip-deg">
        <span>선행 연구 ${nd.out_degree}</span>
        <span>후속 연구 ${nd.in_degree}</span>
      </div>`;
    cv.tooltipEl.hidden = false;
    const tw = cv.tooltipEl.offsetWidth || 240;
    const th = cv.tooltipEl.offsetHeight || 76;
    let left = sx + 16;
    let top = sy - th * 0.5;
    if (left + tw > cv.w - 12) left = sx - tw - 16;
    if (left < 12) left = 12;
    if (top < 62) top = 62;
    if (top + th > cv.h - 56) top = cv.h - th - 56;
    cv.tooltipEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }

  function paintCanvasOverlay(errMsg) {
    if (!cv.overlayEl) return;
    if (errMsg) {
      cv.overlayEl.hidden = false;
      cv.overlayEl.innerHTML = `
        <div class="ax-cm-empty-card paperdana-floating-surface">
          <p class="ax-cm-empty-title">인용 지도를 불러오지 못했습니다</p>
          <p class="ax-cm-empty-desc">${esc(errMsg)}</p>
          <div class="ax-cm-empty-actions">
            <button type="button" class="btn btn-primary btn-sm" data-ax-cm-retry="1">다시 시도</button>
          </div>
        </div>`;
      if (cv.hudRightEl) cv.hudRightEl.hidden = true;
      updateHudLeft();
      return;
    }
    if (!status) {
      cv.overlayEl.hidden = false;
      cv.overlayEl.innerHTML = '<div class="ax-cm-empty-card paperdana-floating-surface"><p class="ax-cm-empty-desc">불러오는 중…</p></div>';
      if (cv.hudRightEl) cv.hudRightEl.hidden = true;
      return;
    }
    if (!scanInfo()) {
      cv.overlayEl.hidden = false;
      const prog = progressHtml();
      const warn = hasIndex() ? '' : '<p class="ax-cm-empty-desc">본문 색인이 없습니다. 설정에서 본문 색인을 켜고 색인이 끝난 뒤에 분석해 주세요.</p>';
      cv.overlayEl.innerHTML = `
        <div class="ax-cm-empty-card paperdana-floating-surface">
          <p class="ax-cm-empty-title">인용 관계 분석이 필요합니다</p>
          <p class="ax-cm-empty-desc">서재 안의 글들이 서로를 인용한 관계를 본문에서 찾아 지도로 그립니다.</p>
          ${warn}
          ${prog}
          <div class="ax-cm-empty-actions">
            <button type="button" class="btn btn-primary btn-sm" data-ax-cm-start-scan="1" data-addon-write-action="1" ${running() || !hasIndex() ? 'disabled' : ''}>${running() ? '분석 중…' : '분석 시작'}</button>
          </div>
        </div>`;
      if (cv.hudRightEl) cv.hudRightEl.hidden = true;
      updateHudLeft();
      return;
    }
    if (!cv.nodes.length) {
      cv.overlayEl.hidden = false;
      const isFiltered = cv.scope !== 'all' || cv.onlyStrong === true;
      cv.overlayEl.innerHTML = `
        <div class="ax-cm-empty-card paperdana-floating-surface">
          <p class="ax-cm-empty-title">표시할 인용 관계가 없습니다</p>
          <p class="ax-cm-empty-desc">${isFiltered ? '선택한 범위 또는 조건 안에 서로 이어진 논문이 없습니다.' : '서재 안에서 서로를 인용한 논문을 아직 찾지 못했습니다.'}</p>
          ${isFiltered ? '<div class="ax-cm-empty-actions"><button type="button" class="btn btn-secondary btn-sm" data-ax-cm-reset-filter="1">전체 서재 보기</button></div>' : ''}
        </div>`;
      if (cv.hudRightEl) cv.hudRightEl.hidden = true;
      updateHudLeft();
      return;
    }
    cv.overlayEl.hidden = true;
    cv.overlayEl.innerHTML = '';
    if (cv.hudRightEl) cv.hudRightEl.hidden = false;
    updateHudLeft();
  }

  async function loadGraphFallbackFromGraphML(signal) {
    const res = await api.fetch('/export?format=graphml', signal ? { signal } : undefined);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    const xmlText = await res.text();
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (!doc || doc.querySelector('parsererror')) {
      throw new Error('GraphML 응답을 해석하지 못했습니다.');
    }
    const rawNodes = new Map();
    doc.querySelectorAll('node').forEach((nEl) => {
      const nid = String(nEl.getAttribute('id') || '').replace(/^n/, '');
      const id = Number(nid);
      if (!Number.isFinite(id) || id <= 0) return;
      const item = { id, title: '', authors: '', year: '', journal: '', in_degree: 0, out_degree: 0 };
      nEl.querySelectorAll('data').forEach((dEl) => {
        const k = dEl.getAttribute('key');
        if (k && Object.prototype.hasOwnProperty.call(item, k)) {
          item[k] = (dEl.textContent || '').trim();
        }
      });
      if (!item.title) item.title = '(제목 없음)';
      rawNodes.set(id, item);
    });
    const edges = [];
    let strongCount = 0;
    doc.querySelectorAll('edge').forEach((eEl) => {
      const s = Number(String(eEl.getAttribute('source') || '').replace(/^n/, ''));
      const t = Number(String(eEl.getAttribute('target') || '').replace(/^n/, ''));
      if (!rawNodes.has(s) || !rawNodes.has(t) || s === t) return;
      let conf = 'probable';
      let mentions = 1;
      eEl.querySelectorAll('data').forEach((dEl) => {
        const k = dEl.getAttribute('key');
        if (k === 'confidence') conf = (dEl.textContent || '').trim();
        else if (k === 'mentions') mentions = Number(dEl.textContent) || 1;
      });
      const level = conf === 'strong' ? STRONG : 1;
      if (cv.onlyStrong === true && level < STRONG) return;
      if (level >= STRONG) strongCount++;
      edges.push({ s, t, level, count: mentions, inverted: false });
      rawNodes.get(s).out_degree++;
      rawNodes.get(t).in_degree++;
    });
    const linked = new Set();
    edges.forEach((e) => { linked.add(e.s); linked.add(e.t); });
    const nodes = Array.from(rawNodes.values())
      .filter((nd) => linked.has(nd.id))
      .sort((a, b) => (b.in_degree - a.in_degree) || (b.out_degree - a.out_degree) || (a.id - b.id));
    return {
      nodes,
      edges,
      stats: {
        total_nodes: nodes.length,
        total_edges: edges.length,
        strong_edges: strongCount,
        total_papers_in_scope: nodes.length,
        unlinked_in_scope: 0,
      },
    };
  }

  async function loadCanvasGraph() {
    if (!canvasAlive()) return;
    if (!status) await loadStatus();
    if (!canvasAlive()) return;
    syncBusyState();
    if (!scanInfo()) {
      ingestGraph({ nodes: [], edges: [], stats: {} });
      paintCanvasOverlay();
      scheduleDraw();
      return;
    }

    const my = ++cv.graphSeq;
    if (cv.graphAbort) { try { cv.graphAbort.abort(); } catch (_) {} }
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    cv.graphAbort = ctrl;

    try {
      const qs = scopeToQueryParams();
      const res = await api.fetch(`/graph?${qs.toString()}`, ctrl ? { signal: ctrl.signal } : undefined);
      let data;
      if (res.status === 404) {
        data = await loadGraphFallbackFromGraphML(ctrl ? ctrl.signal : null);
      } else {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.detail || `HTTP ${res.status}`);
        data = body;
      }
      if (my !== cv.graphSeq || !canvasAlive()) return;
      ingestGraph(data);
      paintCanvasOverlay();
      resizeCanvas();
      if (cv.pendingFocusId && cv.nodeMap.has(cv.pendingFocusId)) {
        focusCanvasNode(cv.pendingFocusId, false);
      } else {
        fitCanvasView(false);
      }
      scheduleDraw();
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (my !== cv.graphSeq || !canvasAlive()) return;
      paintCanvasOverlay(e.message || '인용 지도를 읽지 못했습니다.');
    }
  }

  function exportCanvasPng(modeKind) {
    if (!cv.nodes.length) {
      api.toast('내보낼 인용 지도가 없습니다.', 'info');
      return;
    }
    const pal = readPalette();
    const isFull = modeKind === 'full';
    let outW;
    let outH;
    let dpr = 2;
    let ox;
    let oy;
    let s;

    if (isFull) {
      // 그래프 실제 크기에 맞춰 1:1 판독 가능한 해상도로 자동 확장 (브라우저 캔버스 한도 내 안전 상한)
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      cv.nodes.forEach((nd) => {
        minX = Math.min(minX, nd.x - nd.r - 95);
        maxX = Math.max(maxX, nd.x + nd.r + 95);
        minY = Math.min(minY, nd.y - nd.r - 55);
        maxY = Math.max(maxY, nd.y + nd.r + 75);
      });
      const bw = Math.max(480, maxX - minX);
      const bh = Math.max(360, maxY - minY);
      const pad = 90;
      const targetScale = 1.05;
      const idealW = Math.ceil(bw * targetScale + pad * 2);
      const idealH = Math.ceil(bh * targetScale + pad * 2);
      const maxEdge = 3800;
      const clamp = Math.min(1, maxEdge / Math.max(idealW, idealH));
      outW = Math.max(1200, Math.round(idealW * clamp));
      outH = Math.max(800, Math.round(idealH * clamp));
      s = targetScale * clamp;
      // 픽셀 총량이 너무 크지 않도록 dpr 자동 조절 (최대 ~7600px)
      dpr = (outW * 2 <= 6400 && outH * 2 <= 6400) ? 2 : 1.5;
      ox = outW * 0.5 - ((minX + maxX) * 0.5) * s;
      oy = outH * 0.5 - ((minY + maxY) * 0.5) * s;
    } else {
      // 현재 보고 있는 화면 그대로 2x 고해상도 캡처
      outW = Math.max(800, cv.w || 1280);
      outH = Math.max(520, cv.h || 760);
      dpr = 2;
      ox = cv.tx;
      oy = cv.ty;
      s = cv.scale;
    }

    const off = document.createElement('canvas');
    off.width = Math.round(outW * dpr);
    off.height = Math.round(outH * dpr);
    const g = off.getContext('2d');
    if (!g) return;

    renderGraphToContext(g, outW, outH, dpr, ox, oy, s, pal, {
      fillBg: true,
      exportFull: isFull,
      maxLabels: isFull ? 240 : 120,
    });

    off.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      a.href = url;
      a.download = `citemap-${isFull ? 'full' : 'view'}-${stamp}.png`;
      a.style.display = 'none';
      a.addEventListener('click', (e) => e.stopPropagation());
      (cv.el || document.body).appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }, 'image/png');
  }

  function closeExportMenu() {
    const m = cv.hudRightEl && cv.hudRightEl.querySelector('[data-ax-cm-export-menu]');
    if (m) m.hidden = true;
  }

  function bindCanvasEvents() {
    const c = cv.canvasEl;
    if (!c) return;

    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      closeExportMenu();
      cancelPanAnim();
      const rect = c.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const hit = hitTestNode(sx, sy);
      cv.dragStartX = sx;
      cv.dragStartY = sy;
      cv.dragMoved = false;
      if (hit) {
        cv.dragMode = 'node';
        cv.dragNode = hit;
        cv.dragOriginX = hit.x;
        cv.dragOriginY = hit.y;
      } else {
        cv.dragMode = 'pan';
        cv.dragNode = null;
        cv.dragOriginX = cv.tx;
        cv.dragOriginY = cv.ty;
      }
      c.classList.add('is-dragging');
      updateTooltip(null, 0, 0);
      try { c.setPointerCapture(e.pointerId); } catch (_) {}
    });

    c.addEventListener('pointermove', (e) => {
      const rect = c.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (cv.dragMode === 'pan') {
        const dx = sx - cv.dragStartX;
        const dy = sy - cv.dragStartY;
        if (Math.hypot(dx, dy) > 3) cv.dragMoved = true;
        cv.tx = cv.dragOriginX + dx;
        cv.ty = cv.dragOriginY + dy;
        scheduleDraw();
        return;
      }
      if (cv.dragMode === 'node' && cv.dragNode) {
        const dx = (sx - cv.dragStartX) / cv.scale;
        const dy = (sy - cv.dragStartY) / cv.scale;
        if (Math.hypot(sx - cv.dragStartX, sy - cv.dragStartY) > 4) cv.dragMoved = true;
        // 연대순 모드에서는 연도 열(X)을 유지하며 세로로만 이동
        if (cv.layout !== 'timeline') {
          cv.dragNode.x = cv.dragOriginX + dx;
        }
        cv.dragNode.y = cv.dragOriginY + dy;
        scheduleDraw();
        return;
      }

      const hit = hitTestNode(sx, sy);
      const nextId = hit ? hit.id : null;
      if (nextId !== cv.hoveredId) {
        cv.hoveredId = nextId;
        c.classList.toggle('is-hover-node', !!hit);
        scheduleDraw();
      }
      updateTooltip(hit, sx, sy);
    });

    const endDrag = (e) => {
      if (!cv.dragMode) return;
      const wasMode = cv.dragMode;
      const wasNode = cv.dragNode;
      const moved = cv.dragMoved;
      cv.dragMode = '';
      cv.dragNode = null;
      c.classList.remove('is-dragging');
      try { c.releasePointerCapture(e.pointerId); } catch (_) {}

      if (!moved) {
        if (wasMode === 'node' && wasNode) {
          const now = Date.now();
          if (cv.lastClickId === wasNode.id && (now - cv.lastClickTime) < 360) {
            cv.lastClickId = null;
            openDetail(wasNode.id);
          } else {
            cv.lastClickId = wasNode.id;
            cv.lastClickTime = now;
            selectCanvasNode(wasNode.id, true);
          }
        } else if (wasMode === 'pan') {
          selectCanvasNode(null, false);
        }
      }
    };

    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', endDrag);
    c.addEventListener('pointerleave', () => {
      if (cv.hoveredId !== null) {
        cv.hoveredId = null;
        c.classList.remove('is-hover-node');
        scheduleDraw();
      }
      updateTooltip(null, 0, 0);
    });

    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.14 : (1 / 1.14);
      zoomAt(factor, sx, sy);
    }, { passive: false });

    // HUD & 오버레이 버튼 위임 (매 렌더마다 새로 만들어지는 .ax-cm-stage 에 붙여 재마운트 중복 바인딩 방지)
    const stageEl = cv.el.querySelector('.ax-cm-stage');
    if (stageEl) stageEl.addEventListener('click', (e) => {
      if (!e.target.closest('.ax-cm-export-wrap')) closeExportMenu();
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.axCmZoom === 'in') { zoomAt(1.25, cv.w * 0.5, cv.h * 0.5); return; }
      if (btn.dataset.axCmZoom === 'out') { zoomAt(0.8, cv.w * 0.5, cv.h * 0.5); return; }
      if (btn.dataset.axCmFit) { fitCanvasView(true); return; }
      if (btn.dataset.axCmExportToggle) {
        const m = cv.hudRightEl && cv.hudRightEl.querySelector('[data-ax-cm-export-menu]');
        if (m) m.hidden = !m.hidden;
        return;
      }
      if (btn.dataset.axCmPng) {
        closeExportMenu();
        exportCanvasPng(btn.dataset.axCmPng);
        return;
      }
      if (btn.dataset.axCmDataExport) {
        closeExportMenu();
        download(btn.dataset.axCmDataExport);
        return;
      }
      if (btn.dataset.axCmToggleCites) {
        cv.showCites = !cv.showCites;
        updateHudLeft();
        scheduleDraw();
        return;
      }
      if (btn.dataset.axCmToggleCitedby) {
        cv.showCitedBy = !cv.showCitedBy;
        updateHudLeft();
        scheduleDraw();
        return;
      }
      if (btn.dataset.axCmToggleArrow) {
        if (btn.disabled) return;
        const prev = isArrowReversed();
        const next = !prev;
        cv.reverseArrow = next;
        updateHudLeft();
        scheduleDraw();
        const curBtn = cv.hudLeftEl && cv.hudLeftEl.querySelector('[data-ax-cm-toggle-arrow]');
        if (curBtn) curBtn.disabled = true;
        (async () => {
          try {
            await api.settings.set({ reverse_arrow: next ? '1' : '0' });
            if (status && status.settings) status.settings.reverse_arrow = next;
            const sw = document.querySelector('.ax-citemap-panel [data-ax-citemap-set="reverse_arrow"]');
            if (sw) {
              sw.classList.toggle('is-on', next);
              sw.setAttribute('aria-checked', String(next));
            }
          } catch (err) {
            cv.reverseArrow = prev;
            updateHudLeft();
            scheduleDraw();
            api.toast(`설정 저장 실패: ${err.message}`, 'error');
          } finally {
            const b = cv.hudLeftEl && cv.hudLeftEl.querySelector('[data-ax-cm-toggle-arrow]');
            if (b) b.disabled = false;
          }
        })();
        return;
      }
      if (btn.dataset.axCmToggleMetric) {
        if (btn.disabled) return;
        const prev = isSizedByCites();
        const next = !prev;
        cv.sizeByCites = next;
        updateNodeRadii();
        updateHudLeft();
        scheduleDraw();
        const curBtn = cv.hudLeftEl && cv.hudLeftEl.querySelector('[data-ax-cm-toggle-metric]');
        if (curBtn) curBtn.disabled = true;
        (async () => {
          try {
            await api.settings.set({ size_by_cites: next ? '1' : '0' });
            if (status && status.settings) status.settings.size_by_cites = next;
            const sw = document.querySelector('.ax-citemap-panel [data-ax-citemap-set="size_by_cites"]');
            if (sw) {
              sw.classList.toggle('is-on', next);
              sw.setAttribute('aria-checked', String(next));
            }
          } catch (err) {
            cv.sizeByCites = prev;
            updateNodeRadii();
            updateHudLeft();
            scheduleDraw();
            api.toast(`설정 저장 실패: ${err.message}`, 'error');
          } finally {
            const b = cv.hudLeftEl && cv.hudLeftEl.querySelector('[data-ax-cm-toggle-metric]');
            if (b) b.disabled = false;
          }
        })();
        return;
      }
      if (btn.dataset.axCmToggleInferred) {
        if (btn.disabled) return;
        const prevStrong = isOnlyStrong();
        const nextStrong = !prevStrong;
        cv.onlyStrong = nextStrong;
        updateHudLeft();
        const curBtn = cv.hudLeftEl && cv.hudLeftEl.querySelector('[data-ax-cm-toggle-inferred]');
        if (curBtn) curBtn.disabled = true;
        (async () => {
          try {
            await api.settings.set({ strict: nextStrong ? '1' : '0' });
            if (status && status.settings) status.settings.strict = nextStrong;
            const sw = document.querySelector('.ax-citemap-panel [data-ax-citemap-set="strict"]');
            if (sw) {
              sw.classList.toggle('is-on', nextStrong);
              sw.setAttribute('aria-checked', String(nextStrong));
            }
            paperData = null;
            overview = null;
            if (api.inspector.isOpen() && hostRef && hostRef.isConnected) {
              loadView();
            }
            loadCanvasGraph();
          } catch (err) {
            cv.onlyStrong = prevStrong;
            updateHudLeft();
            api.toast(`설정 저장 실패: ${err.message}`, 'error');
          } finally {
            const b = cv.hudLeftEl && cv.hudLeftEl.querySelector('[data-ax-cm-toggle-inferred]');
            if (b) b.disabled = false;
          }
        })();
        return;
      }
      if (btn.dataset.axCmClearSel) { selectCanvasNode(null, false); return; }
      if (btn.dataset.axCmOpenInsp && cv.selectedId) { syncInspectorToPaper(cv.selectedId); return; }
      if (btn.dataset.axCmStartScan) { startScan(false); return; }
      if (btn.dataset.axCmRetry) { loadCanvasGraph(); return; }
      if (btn.dataset.axCmResetFilter) {
        cv.scope = 'all';
        cv.onlyStrong = false;
        buildDockBar();
        updateCanvasMetaTitle();
        loadCanvasGraph();
      }
    });
  }

  async function renderCanvasPage(el, ctx) {
    cleanupCanvas();
    cv.el = el;
    cv.ctx = ctx;
    cv.pendingFocusId = (ctx && ctx.params && ctx.params.focusPaperId) ? Number(ctx.params.focusPaperId) : null;

    el.innerHTML = `
      <div class="ax-cm-stage">
        <canvas class="ax-cm-canvas" aria-label="인용 관계 지도 캔버스"></canvas>
        <div class="ax-cm-overlay-center" hidden></div>
        <div class="ax-cm-tooltip paperdana-floating-surface" hidden></div>
        <div class="ax-cm-hud-left paperdana-floating-surface" hidden></div>
        <div class="ax-cm-hud-right paperdana-floating-surface" hidden>
          <button type="button" class="ax-cm-hud-btn" data-ax-cm-zoom="out" aria-label="축소" data-tooltip="축소">${api.icon('minus', 14)}</button>
          <span class="ax-cm-hud-zoom-pct" data-ax-cm-zoom-pct="1">100%</span>
          <button type="button" class="ax-cm-hud-btn" data-ax-cm-zoom="in" aria-label="확대" data-tooltip="확대">${api.icon('plus', 14)}</button>
          <span class="ax-cm-hud-sep" aria-hidden="true"></span>
          <button type="button" class="ax-cm-hud-btn" data-ax-cm-fit="1" aria-label="화면 맞춤" data-tooltip="화면 맞춤">${api.icon('scan', 14)}</button>
          <div class="ax-cm-export-wrap" data-addon-export-action="1">
            <button type="button" class="ax-cm-hud-btn" data-ax-cm-export-toggle="1" aria-label="내보내기" data-tooltip="이미지·데이터 내보내기">${api.icon('download', 14)}</button>
            <div class="ax-cm-export-menu paperdana-floating-surface" data-ax-cm-export-menu="1" hidden>
              <button type="button" class="ax-cm-export-item" data-ax-cm-png="view">${api.icon('image', 13)}<span>현재 화면 PNG (2x)</span></button>
              <button type="button" class="ax-cm-export-item" data-ax-cm-png="full">${api.icon('maximize-2', 13)}<span>전체 지도 PNG (고해상도)</span></button>
              <div class="ax-cm-export-divider" role="separator"></div>
              <button type="button" class="ax-cm-export-item" data-ax-cm-data-export="csv">${api.icon('download', 13)}<span>CSV (엑셀)</span></button>
              <button type="button" class="ax-cm-export-item" data-ax-cm-data-export="graphml">${api.icon('download', 13)}<span>GraphML (Gephi)</span></button>
            </div>
          </div>
        </div>
      </div>`;

    cv.canvasEl = el.querySelector('.ax-cm-canvas');
    cv.overlayEl = el.querySelector('.ax-cm-overlay-center');
    cv.tooltipEl = el.querySelector('.ax-cm-tooltip');
    cv.hudLeftEl = el.querySelector('.ax-cm-hud-left');
    cv.hudRightEl = el.querySelector('.ax-cm-hud-right');

    readPalette();
    bindCanvasEvents();

    if (typeof ResizeObserver !== 'undefined') {
      cv.resizeObs = new ResizeObserver(() => resizeCanvas());
      cv.resizeObs.observe(el);
    }
    if (typeof MutationObserver !== 'undefined') {
      cv.themeObs = new MutationObserver(() => {
        readPalette();
        scheduleDraw();
      });
      cv.themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-style'] });
    }

    resizeCanvas();
    await loadStatus();
    if (!canvasAlive()) return;
    if (cv.onlyStrong === null) {
      cv.onlyStrong = !!(status && status.settings && status.settings.strict);
    }
    buildDockBar();
    updateCanvasMetaTitle();
    if (running()) poll(true);
    await loadCanvasGraph();
  }

  function onCanvasActivate(ctx) {
    cv.ctx = ctx;
    readPalette();
    resizeCanvas();
    if (cv.scopeSelectEl) populateScopeSelect(cv.scopeSelectEl);
    const focusPid = ctx && ctx.params && ctx.params.focusPaperId ? Number(ctx.params.focusPaperId) : null;
    if (focusPid) {
      if (cv.nodeMap.has(focusPid)) {
        focusCanvasNode(focusPid, true);
      } else {
        cv.pendingFocusId = focusPid;
        loadCanvasGraph();
      }
    } else {
      scheduleDraw();
    }
  }

  function onCanvasDeactivate() {
    cancelPanAnim();
    if (cv.drawRaf) { cancelAnimationFrame(cv.drawRaf); cv.drawRaf = 0; }
    updateTooltip(null, 0, 0);
  }

  function cleanupCanvas() {
    cancelPanAnim();
    if (cv.drawRaf) { cancelAnimationFrame(cv.drawRaf); cv.drawRaf = 0; }
    if (cv.graphAbort) { try { cv.graphAbort.abort(); } catch (_) {} cv.graphAbort = null; }
    if (cv.resizeObs) { try { cv.resizeObs.disconnect(); } catch (_) {} cv.resizeObs = null; }
    if (cv.themeObs) { try { cv.themeObs.disconnect(); } catch (_) {} cv.themeObs = null; }
    cv.el = null;
    cv.ctx = null;
    cv.canvasEl = null;
    cv.tooltipEl = null;
    cv.overlayEl = null;
    cv.hudLeftEl = null;
    cv.hudRightEl = null;
    cv.scopeSelectEl = null;
    cv.rescanBtn = null;
    cv.w = 0;
    cv.h = 0;
    if (!api.inspector.isOpen()) stopPoll();
  }

  // ── 설정 패널 ([설정…]) ────────────────────────────────────────────────────
  const SETTINGS = [
    ['strict', '확실한 관계만 보기', '제목 가까이에 저자 이름이 함께 나오는 인용만 보여 줍니다.&#10;끄면 제목만 나오는 곳도 추정으로 함께 보여 줍니다.', false],
    ['reverse_arrow', '화살표 방향 반전 (인용 ← 피인용)', '기본값(꺼짐)은 인용 → 피인용 방향입니다.&#10;켜면 피인용 → 인용(인용 ← 피인용) 방향으로 화살표를 그립니다.', false],
    ['size_by_cites', '원 숫자 = 인용 수로 보기', '기본값(꺼짐)은 피인용 수로 원 크기와 숫자를 표시합니다.&#10;켜면 이 글이 인용한 서재 안 논문 수 기준으로 표시합니다.', false],
    ['auto_rescan', '바뀌면 스스로 다시 분석', '논문을 더하거나 서지를 고친 뒤 패널을 열면 스스로 다시 분석합니다.', true],
  ];

  function isOn(values, key, dflt) {
    const v = values[key];
    const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
    if (raw === undefined || raw === null || raw === '') return dflt;
    return ['1', 'true', 'on', 'yes'].includes(String(raw).toLowerCase());
  }

  async function renderSettings(el, panel) {
    let values = {};
    try { values = await api.settings.get(); } catch (e) { values = {}; }
    if (panel && typeof panel.isAlive === 'function' && !panel.isAlive()) return;
    if (!document.body.contains(el)) return;
    el.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-citemap ax-citemap-panel">
        <div class="settings-rows-group">
          ${SETTINGS.map(([key, label, tip, dflt]) => {
            const on = isOn(values, key, dflt);
            return `<div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>${label}</span>
                  <span class="settings-row-info" tabindex="0" role="img" aria-label="${label} 설명" data-tooltip="${tip}">${api.icon('info', 13)}</span></span>
              </div>
              <div class="settings-row-control ax-citemap-switch-cell">
                <button type="button" class="pd-switch ${on ? 'is-on' : ''}" role="switch" aria-checked="${on}" aria-label="${label} 켜기" data-ax-citemap-set="${key}">
                  <span class="pd-switch-knob"></span>
                </button>
              </div>
            </div>`;
          }).join('')}
        </div>
      </div>`;
    el.querySelectorAll('[data-ax-citemap-set]').forEach(btn => btn.addEventListener('click', async () => {
      if (btn.classList.contains('is-pending')) return;
      const key = btn.dataset.axCitemapSet;
      const on = !btn.classList.contains('is-on');
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-checked', String(on));
      btn.classList.add('is-pending');
      try {
        await api.settings.set({ [key]: on ? '1' : '0' });
        if (status && status.settings && key in status.settings) status.settings[key] = on;
        paperData = null;
        overview = null;
        if (key === 'strict') {
          cv.onlyStrong = on;
          if (canvasAlive()) {
            updateHudLeft();
            loadCanvasGraph();
          }
        }
        if (key === 'reverse_arrow') {
          cv.reverseArrow = on;
          if (canvasAlive()) {
            updateHudLeft();
            scheduleDraw();
          }
        }
        if (key === 'size_by_cites') {
          cv.sizeByCites = on;
          if (canvasAlive()) {
            updateNodeRadii();
            updateHudLeft();
            scheduleDraw();
          }
        }
      } catch (err) {
        btn.classList.toggle('is-on', !on);
        btn.setAttribute('aria-checked', String(!on));
        api.toast(`설정 저장 실패: ${err.message}`, 'error');
      } finally {
        btn.classList.remove('is-pending');
      }
    }));
    panel.setFooter([
      { label: '닫기', onClick: () => panel.close() },
    ]);
  }

  return {
    onLaunch(ctx) {
      const pid = (ctx.paperIds || [])[0] || null;
      paperId = pid;
      lastSel = (api.selection.paperIds() || [])[0] || null;
      mode = pid ? 'paper' : 'library';
      paperData = null;
      overview = null;
      autoTried = false;
      trail = [];
      openInspector();
      refreshAll();
    },
    settingsPanel: { render: renderSettings },
    pageView: {
      layout: 'canvas',
      render: renderCanvasPage,
      onActivate: onCanvasActivate,
      onDeactivate: onCanvasDeactivate,
      onClose: cleanupCanvas,
    },
  };
});
