/**
 * 겹쳐 읽기 (CrossRead) — 화면 코드 (추가 기능 규격 v1).
 *
 * - 작업 패널(레일 아이콘 · 오른쪽 클릭 [겹친 구절 보기]):
 *     [이 글]      구절을 함께 실은 글 · 이 글에 실린 겹친 구절(쪽 차례)
 *     [서재 전체]  여러 글에 실린 구절 · 구절을 많이 나눈 글 짝 · 거의 같은 글 · 내보내기
 *     구절 화면    구절 하나가 실린 모든 자리 (앞뒤 글과 함께)
 *     견주기 화면  두 글이 함께 실은 구절
 *     푸터 좌측:   분석 후 [넓게 보기](주 버튼) · [다시 분석] / 미분석 시 [분석 시작](주 버튼) · [넓게 보기]
 * - 워크스페이스 문서 탭(layout: "document", launch_mode: "inspector_expand"):
 *     두 글 2단 대조 읽기(앞뒤 문맥 병렬 비교) · 구절 모아보기 · 이 글 · 서재 전체 에디토리얼 문서.
 * - 설정 패널(카드 [설정…]): 찾는 길이 · 서지 사항도 보기 · 바뀌면 스스로 다시 분석 · 숨긴 구절
 *
 * 제목·구절을 누르면 패널 안에서 옮겨 간다(서가·상세 화면은 그대로). 온 길은 trail 에 남는다.
 *
 * 본체가 건네는 api 를 쓴다. 통로에 아직 없는 두 가지만 본체 전역을 (있을 때만) 부른다:
 *   openDetailModal(id) — 상세 페이지 열기, openReaderModal(paper, page, { search }) — 그 자리를 리더로 열기.
 * CSS 이름은 .ax-crossread- 로 시작한다. 아이콘은 본체 묶음에 이미 있는 것만 쓴다
 * (info · triangle-alert · download · file-text · arrow-left · copy · eye-off · undo-2).
 */
Paperdana.addons.define('crossread', (api) => {
  'use strict';

  const esc = api.esc;
  const PARTNERS_SHOWN = 6;
  const canWrite = () => (typeof api.canWrite === 'function' ? api.canWrite() : true);
  const canExport = () => (typeof api.hasCapability === 'function' ? api.hasCapability('export_library') : true);

  // ── 상태 ──────────────────────────────────────────────────────────────────
  let hostRef = null;
  let panelRef = null;
  let status = null;        // GET /status
  let statusErr = '';
  let at = { mode: 'library', paperId: null, other: null, cid: null };   // 지금 보는 화면
  let lastSel = null;       // 본체가 마지막으로 알려 준 '고른 논문' — 바뀔 때만 따라간다
  let trail = [];           // 패널 안에서 옮겨 온 길
  let data = null;          // 지금 화면의 자료
  let dataKey = '';
  let dataErr = '';
  let overviewTop = 20;
  let allPartners = false;
  let seq = 0;
  let viewAbort = null;
  let pollTimer = null;
  let autoTried = false;

  // 문서형 워크스페이스 탭 상태 (layout: "document")
  const pg = {
    el: null,
    ctx: null,
    at: { mode: 'library', paperId: null, other: null, cid: null },
    trail: [],
    data: null,
    dataKey: '',
    dataErr: '',
    overviewTop: 30,
    allPartners: false,
    query: '',
    seq: 0,
    abort: null,
    rescanBtn: null,
    exportBtn: null,
  };

  function pageAlive() {
    return !!(pg.el && pg.el.isConnected && pg.ctx && typeof pg.ctx.isAlive === 'function' && pg.ctx.isAlive());
  }

  function anyUiOpen() {
    return api.inspector.isOpen() || pageAlive();
  }

  const job = () => (status && status.job) || null;
  const running = () => !!(job() && job().status === 'running');
  const hasIndex = () => !!(status && status.index && status.index.available);
  const scanInfo = () => (status && status.scan) || null;
  const keyOf = (v, topVal) => `${v.mode}:${v.paperId || ''}:${v.other || ''}:${v.cid || ''}:${v.mode === 'library' ? (topVal || overviewTop) : ''}`;

  async function getJson(path, opts) {
    const res = await api.fetch(path, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.detail || `HTTP ${res.status}`);
    return body;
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

  function pathOf(v, topVal) {
    if (v.mode === 'paper') return v.paperId ? `/papers/${v.paperId}` : '';
    if (v.mode === 'pair') return `/pairs/${v.paperId}/${v.other}`;
    if (v.mode === 'passage') return `/passages/${encodeURIComponent(v.cid)}`;
    return `/overview?top=${topVal || overviewTop}`;
  }

  async function loadView() {
    const want = keyOf(at);
    const path = pathOf(at);
    const my = ++seq;
    if (viewAbort) { try { viewAbort.abort(); } catch (_) {} }
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    viewAbort = ctrl;
    dataErr = '';
    if (!path || !scanInfo()) { paint(); return; }
    try {
      const got = await getJson(path, ctrl ? { signal: ctrl.signal } : undefined);
      if (my !== seq || want !== keyOf(at) || !api.inspector.isOpen() || !hostRef || !hostRef.isConnected) return;
      data = got;
      dataKey = want;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (my !== seq || want !== keyOf(at) || !api.inspector.isOpen() || !hostRef || !hostRef.isConnected) return;
      data = null;
      dataKey = '';
      dataErr = e.message || '읽지 못했습니다.';
    }
    paint();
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

  function poll(quiet) {
    stopPoll();
    const tick = async () => {
      if (!anyUiOpen()) { stopPoll(); return; }
      await loadStatus();
      syncPageBusy();
      if (running()) {
        paintProgress();
        paintPageProgress();
        pollTimer = setTimeout(tick, 700);
        return;
      }
      stopPoll();
      const j = job();
      if (j && j.status === 'failed') api.toast(`분석 실패: ${j.error || ''}`, 'error');
      else if (j && j.status === 'done' && j.result && !quiet) {
        api.toast(`겹쳐 읽기 분석을 마쳤습니다 (${j.result.passages}곳 발견).`, 'success');
      }
      data = null;
      dataKey = '';
      pg.data = null;
      pg.dataKey = '';
      if (at.mode === 'passage') { at = { mode: 'library', paperId: at.paperId, other: null, cid: null }; trail = []; }
      if (pg.at.mode === 'passage') { pg.at = { mode: 'library', paperId: pg.at.paperId, other: null, cid: null }; pg.trail = []; }
      paint();
      if (api.inspector.isOpen() && hostRef && hostRef.isConnected) loadView();
      if (pageAlive()) {
        buildPageDockBar();
        loadPageView();
      }
    };
    pollTimer = setTimeout(tick, 300);
  }

  /** quiet: 스스로 다시 분석할 때 — 끝났다는 알림을 띄우지 않는다 */
  async function startScan(quiet) {
    if (!canWrite() || running() || !hasIndex()) return;
    try {
      const got = await getJson('/scan', { method: 'POST' });
      if (status) status.job = got.job;
      syncPageBusy();
      paint();
      if (pageAlive()) {
        buildPageDockBar();
        paintPage();
      }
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
        if (viewAbort) { try { viewAbort.abort(); } catch (_) {} viewAbort = null; }
        if (!pageAlive()) stopPoll();
        hostRef = null;
        panelRef = null;
      },
    });
  }

  function openDocumentTab(target) {
    if (!api.page || typeof api.page.open !== 'function') return;
    const t = target || at;
    api.page.open({
      mode: t.mode || 'library',
      paperId: t.paperId || null,
      other: t.other || null,
      cid: t.cid || null,
    });
  }

  function show(next, keepTrail) {
    if (!keepTrail) {
      if (keyOf(next) === keyOf(at)) return;
      trail.push(at);
      if (trail.length > 30) trail.shift();
    }
    at = next;
    allPartners = false;
    if (dataKey !== keyOf(at)) data = null;
    paint();
    if (hostRef) hostRef.scrollTop = 0;
    loadView();
  }

  function back() {
    const prev = trail.pop();
    if (prev) show(prev, true);
  }

  function onHeaderBack() {
    if (!trail.length) return false;
    back();
    return true;
  }

  const toPaper = (pid) => show({ mode: 'paper', paperId: pid, other: null, cid: null });
  const toPair = (a, b) => show({ mode: 'pair', paperId: a, other: b, cid: null });
  const toPassage = (cid) => show({ mode: 'passage', paperId: at.paperId, other: null, cid });

  function onDetailOf(pid) {
    return api.selection.view() === 'detail' && (api.selection.paperIds() || [])[0] === pid;
  }

  function openDetail(pid, inNewTab) {
    if (inNewTab && typeof WorkspaceTabs !== 'undefined' && WorkspaceTabs && typeof WorkspaceTabs.openTab === 'function') {
      WorkspaceTabs.openTab({ view: 'detail', paperId: pid });
      return;
    }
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

  async function download() {
    if (!canExport()) return;
    try {
      const res = await api.fetch('/export');
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `HTTP ${res.status}`);
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
      a.href = url;
      a.download = `crossread-${stamp}.csv`;
      a.style.display = 'none';
      a.addEventListener('click', (e) => e.stopPropagation());
      (hostRef || pg.el || document.body).appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (e) {
      api.toast(`내보내기 실패: ${e.message}`, 'error');
    }
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        api.toast('구절을 복사했습니다.', 'success');
        return;
      } catch (e) { /* 평문 HTTP 등에서 폴백 시도 */ }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) {
        api.toast('구절을 복사했습니다.', 'success');
        return;
      }
    } catch (e) { /* 아래 실패 토스트 */ }
    api.toast('구절을 복사하지 못했습니다.', 'error');
  }

  async function hidePassage(cid, fromPage) {
    if (!canWrite()) return;
    try {
      await getJson(`/passages/${encodeURIComponent(cid)}/hide`, { method: 'POST' });
      api.toast('구절을 숨겼습니다.', 'success');
      if (status) status.hidden = (status.hidden || 0) + 1;
      data = null;
      dataKey = '';
      pg.data = null;
      pg.dataKey = '';
      if (fromPage) {
        const prevPg = pg.trail.pop() || { mode: 'library', paperId: pg.at.paperId, other: null, cid: null };
        showPage(prevPg, true);
        if (api.inspector.isOpen() && hostRef && hostRef.isConnected) {
          if (at.mode === 'passage' && at.cid === cid) {
            const prev = trail.pop() || { mode: 'library', paperId: at.paperId, other: null, cid: null };
            show(prev, true);
          } else {
            loadView();
          }
        }
      } else {
        const prev = trail.pop() || { mode: 'library', paperId: at.paperId, other: null, cid: null };
        show(prev, true);
        if (pageAlive()) {
          if (pg.at.mode === 'passage' && pg.at.cid === cid) {
            const prevPg = pg.trail.pop() || { mode: 'library', paperId: pg.at.paperId, other: null, cid: null };
            showPage(prevPg, true);
          } else {
            loadPageView();
          }
        }
      }
    } catch (e) {
      api.toast(`숨기기 실패: ${e.message}`, 'error');
    }
  }

  // ── 그리기: 조각 ───────────────────────────────────────────────────────────
  function tabs() {
    const mode = at.mode === 'library' ? 'library' : 'paper';
    return `<div class="settings-segment-group ax-crossread-tabs">
        <button type="button" class="btn-segment ${mode === 'paper' ? 'active' : ''}" data-ax-crossread-tab="paper">이 글</button>
        <button type="button" class="btn-segment ${mode === 'library' ? 'active' : ''}" data-ax-crossread-tab="library">서재 전체</button>
      </div>`;
  }

  function notice(text, tone, iconName) {
    return `<div class="ax-crossread-notice ${tone || ''}">${api.icon(iconName || 'info', 14)}<span>${esc(text)}</span></div>`;
  }

  function progressHtml() {
    const j = job();
    if (!j || j.status !== 'running') return '';
    const total = j.total || 0;
    const cur = Math.min(j.current || 0, total);
    const pct = total ? Math.round((cur / total) * 100) : 0;
    return `<div class="ax-crossread-progress">
        <div class="ax-crossread-progress-bar"><span style="width:${pct}%"></span></div>
        <div class="ax-crossread-progress-text">${total ? `${cur} / ${total}편` : '준비 중'} · ${esc(j.message || '')}</div>
      </div>`;
  }

  function metaHtml(p) {
    const parts = [];
    if (p.authors) parts.push(`<span class="ax-crossread-author">${esc(p.authors)}</span>`);
    if (p.year) parts.push(`<span class="ax-crossread-year">${esc(p.year)}</span>`);
    if (p.journal) parts.push(`<span class="ax-crossread-journal">${esc(p.journal)}</span>`);
    return parts.join('<span class="ax-crossread-sep"> · </span>');
  }

  function titleBtn(p, cls) {
    return `<button type="button" class="ax-crossread-title ${cls || ''}" data-ax-crossread-paper="${p.id}">${esc(p.title)}</button>`;
  }

  function badges(x) {
    let out = '';
    if (x.kind === 'ref') out += '<span class="ax-crossread-badge" data-tooltip="각주·참고문헌의 서지 사항으로 보입니다.">서지</span>';
    if (x.same_author) out += '<span class="ax-crossread-badge">같은 저자</span>';
    return out;
  }

  function pageBtn(pid, pg, extra) {
    return `<button type="button" class="ax-crossread-page ${extra || ''}" data-ax-crossread-read="${pid}" data-page="${pg.page}" data-find="${esc(pg.find || '')}">${esc(pg.label)}쪽</button>`;
  }

  function textBtn(x) {
    return `<button type="button" class="ax-crossread-text ${x.han ? 'is-han' : ''}" data-ax-crossread-passage="${esc(x.id)}">${esc(x.text)}</button>`;
  }

  function section(title, sub, count, inner) {
    return `<section class="ax-crossread-section">
        <div class="ax-crossread-sec-head">
          <span class="ax-crossread-sec-title">${esc(title)}${count == null ? '' : `<span class="ax-crossread-sec-count">${count}</span>`}</span>
          <span class="ax-crossread-sec-sub">${esc(sub)}</span>
        </div>
        ${inner}
      </section>`;
  }

  const empty = (text) => `<div class="ax-crossread-empty">${esc(text)}</div>`;

  // ── 그리기: 이 글 ──────────────────────────────────────────────────────────
  function passageHtml(x, pid) {
    const mine = (x.mine || []).map(o => pageBtn(pid, o, 'is-mine')).join('');
    const others = x.others.map(o => `<li class="ax-crossread-also">
        <div class="ax-crossread-also-main">
          ${titleBtn(o.paper, 'is-small')}
          <span class="ax-crossread-also-meta">${esc([o.paper.authors, o.paper.year].filter(Boolean).join(' · '))}</span>
        </div>
        <div class="ax-crossread-also-pages">${o.partial ? '<span class="ax-crossread-badge" data-tooltip="이 구절의 일부만 실었습니다.">일부</span>' : ''}${o.same_author ? '<span class="ax-crossread-badge">같은 저자</span>' : ''}${o.pages.map(pg => pageBtn(o.paper.id, pg)).join('')}</div>
      </li>`).join('');
    return `<li class="ax-crossread-item">
        <div class="ax-crossread-item-head"><span class="ax-crossread-item-pages">${mine}</span>${badges(x)}</div>
        ${textBtn(x)}
        <ul class="ax-crossread-also-list">${others}</ul>
      </li>`;
  }

  function partnersHtml(d) {
    const rows = allPartners ? d.partners : d.partners.slice(0, PARTNERS_SHOWN);
    const top = d.partners.reduce((m, r) => Math.max(m, r.count), 1);
    const more = d.partners.length - rows.length;
    return `<ol class="ax-crossread-rank">${rows.map(r => `<li class="ax-crossread-rank-row">
        <div class="ax-crossread-rank-main">
          <button type="button" class="ax-crossread-title" data-ax-crossread-pair="${d.paper.id}:${r.paper.id}">${esc(r.paper.title)}</button>
          <div class="ax-crossread-meta">${metaHtml(r.paper)}</div>
          <div class="ax-crossread-rank-bar"><span style="width:${Math.max(4, Math.round((r.count / top) * 100))}%"></span></div>
        </div>
        <span class="ax-crossread-rank-count">${r.same_author ? '<span class="ax-crossread-badge">같은 저자</span>' : ''}${r.count}곳</span>
      </li>`).join('')}</ol>
      ${more > 0 ? `<button type="button" class="ax-crossread-more" data-ax-crossread-partners="1">${more}편 더 보기</button>` : ''}`;
  }

  function paperBody() {
    if (!at.paperId) return empty('서가에서 논문을 한 편 고르거나 상세 페이지를 열면 그 글에 실린 겹친 구절이 나옵니다.');
    if (dataErr) return notice(dataErr, 'is-caution', 'triangle-alert');
    if (!data || dataKey !== keyOf(at)) return empty('불러오는 중…');
    const d = data;
    const twins = d.twins.length
      ? notice(`본문이 거의 같은 글이 서재에 있습니다: ${d.twins.map(t => t.title).join(' · ')}`) : '';
    return `<div class="ax-crossread-paper">
        <div class="ax-crossread-paper-title">${esc(d.paper.title)}</div>
        <div class="ax-crossread-meta">${metaHtml(d.paper)}</div>
        ${onDetailOf(d.paper.id) ? '' : `<div class="ax-crossread-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-ax-crossread-detail="${d.paper.id}">${api.icon('file-text', 14)}<span>상세 페이지 열기</span></button>
        </div>`}
      </div>
      ${twins}
      ${d.partners.length ? section('구절을 함께 실은 글', '이 글과 같은 구절을 실은 서재 안의 글', d.partners.length, partnersHtml(d)) : ''}
      ${section('겹친 구절', '이 글에 실린 구절 가운데 다른 글에도 실린 것 (쪽 차례)', d.passages.length,
        d.passages.length
          ? `<ul class="ax-crossread-list">${d.passages.map(x => passageHtml(x, d.paper.id)).join('')}</ul>`
          : empty('이 글의 본문에서 서재의 다른 글과 겹치는 구절을 찾지 못했습니다.'))}`;
  }

  // ── 그리기: 두 글 견주기 ───────────────────────────────────────────────────
  function pairBody() {
    if (dataErr) return notice(dataErr, 'is-caution', 'triangle-alert');
    if (!data || dataKey !== keyOf(at)) return empty('불러오는 중…');
    const d = data;
    const side = (p, mark) => `<div class="ax-crossread-pair-side">
        <span class="ax-crossread-pair-mark">${mark}</span>
        <div class="ax-crossread-pair-main">${titleBtn(p)}<div class="ax-crossread-meta">${metaHtml(p)}</div></div>
      </div>`;
    const rows = d.passages.map(x => `<li class="ax-crossread-item">
        <div class="ax-crossread-item-head">
          <span class="ax-crossread-item-pages">
            <span class="ax-crossread-pair-mark is-inline">ㄱ</span>${x.a.map(o => pageBtn(d.a.id, o, 'is-mine')).join('')}
            <span class="ax-crossread-pair-mark is-inline">ㄴ</span>${x.b.map(o => pageBtn(d.b.id, o)).join('')}
          </span>${badges(x)}
        </div>
        ${textBtn(x)}
      </li>`).join('');
    return `<div class="ax-crossread-paper">
        <div class="ax-crossread-kicker">두 글 견주기${d.same_author ? ' · 같은 저자' : ''}</div>
        ${side(d.a, 'ㄱ')}${side(d.b, 'ㄴ')}
      </div>
      ${section('함께 실은 구절', 'ㄱ 글의 쪽 차례', d.passages.length,
        d.passages.length ? `<ul class="ax-crossread-list">${rows}</ul>` : empty('두 글이 함께 실은 구절이 없습니다.'))}`;
  }

  // ── 그리기: 구절 하나 ──────────────────────────────────────────────────────
  function passageBody() {
    if (dataErr) return notice(dataErr, 'is-caution', 'triangle-alert');
    if (!data || dataKey !== keyOf(at)) return empty('불러오는 중…');
    const d = data;
    const groups = d.papers.map(g => `<li class="ax-crossread-item">
        <div class="ax-crossread-item-head">${titleBtn(g.paper)}</div>
        <div class="ax-crossread-meta">${metaHtml(g.paper)}</div>
        ${g.occurrences.map(o => `<button type="button" class="ax-crossread-hit" data-ax-crossread-read="${g.paper.id}" data-page="${o.page}" data-find="${esc(o.find || '')}">
          <span class="ax-crossread-hit-page">${esc(o.label)}쪽</span>
          <span class="ax-crossread-hit-text">${esc(o.pre)}<mark class="search-hit">${esc(o.hit)}</mark>${esc(o.post)}</span>
        </button>`).join('')}
      </li>`).join('');
    return `<div class="ax-crossread-paper">
        <div class="ax-crossread-kicker">${d.kind === 'ref' ? '서지 사항으로 보이는 글' : '겹친 구절'} · ${d.paper_count}편에 실림</div>
        <blockquote class="ax-crossread-quote ${d.han ? 'is-han' : ''}">${esc(d.text)}</blockquote>
        <div class="ax-crossread-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-ax-crossread-copy="1">${api.icon('copy', 14)}<span>복사</span></button>
          <button type="button" class="btn btn-secondary btn-sm" data-ax-crossread-hide="${esc(d.id)}" data-addon-write-action="1">${api.icon('eye-off', 14)}<span>이 구절 숨기기</span></button>
        </div>
      </div>
      ${section('실린 자리', '누르면 리더에서 그 자리가 열립니다 (발행 연도 차례)', null, `<ul class="ax-crossread-list">${groups}</ul>`)}`;
  }

  // ── 그리기: 서재 전체 ──────────────────────────────────────────────────────
  function when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function libraryBody() {
    if (dataErr) return notice(dataErr, 'is-caution', 'triangle-alert');
    if (!data || dataKey !== keyOf(at)) return empty('불러오는 중…');
    const o = data;
    const st = scanInfo().stats || {};
    const skipped = (st.no_text || 0) + (st.not_indexed || 0);
    const stat = (num, label) => `<div class="ax-crossread-stat"><span class="ax-crossread-stat-num">${num}</span><span class="ax-crossread-stat-label">${label}</span></div>`;
    const wide = o.wide.map(x => `<li class="ax-crossread-item">
        <div class="ax-crossread-item-head"><span class="ax-crossread-count">${x.paper_count}편</span>${badges(x)}</div>
        ${textBtn(x)}
        <div class="ax-crossread-who">${x.papers.map(p => `<button type="button" class="ax-crossread-who-btn" data-ax-crossread-paper="${p.id}">${esc(p.authors || p.title)}${p.year ? ` ${esc(p.year)}` : ''}</button>`).join('')}${x.paper_count > x.papers.length ? `<span class="ax-crossread-who-more">외 ${x.paper_count - x.papers.length}편</span>` : ''}</div>
      </li>`).join('');
    const pairs = o.pairs.map(r => `<li class="ax-crossread-rank-row">
        <button type="button" class="ax-crossread-pairrow" data-ax-crossread-pair="${r.a.id}:${r.b.id}">
          <span class="ax-crossread-pairrow-title">${esc(r.a.title)}</span>
          <span class="ax-crossread-pairrow-title">${esc(r.b.title)}</span>
        </button>
        <span class="ax-crossread-rank-count">${r.same_author ? '<span class="ax-crossread-badge">같은 저자</span>' : ''}${r.count}곳</span>
      </li>`).join('');
    const twins = o.twins.map(t => `<li class="ax-crossread-rank-row">
        <div class="ax-crossread-rank-main">${titleBtn(t.a, 'is-small')}${titleBtn(t.b, 'is-small')}</div>
        <span class="ax-crossread-rank-count">${Math.round((t.ratio || 0) * 100)}%</span>
      </li>`).join('');
    return `<div class="ax-crossread-stats">
        ${stat(o.passages, '겹친 구절')}
        ${stat(o.linked_papers, '이어진 글')}
        ${stat(o.twins.length, '거의 같은 글')}
      </div>
      <div class="ax-crossread-statline">본문이 있는 글 ${st.with_text || 0}편에서 찾음${o.references ? ` · 서지 사항 ${o.references}곳 포함` : ''}${o.hidden ? ` · 숨긴 구절 ${o.hidden}곳` : ''}</div>
      ${skipped ? notice(`글자 층이 없거나 아직 색인되지 않은 ${skipped}편은 분석에서 빠졌습니다.`) : ''}
      ${section('여러 글에 실린 구절', '서재의 글들이 함께 딛고 선 자료 — 많이 실린 차례', null,
        o.wide.length ? `<ul class="ax-crossread-list">${wide}</ul>${o.more > 0 ? `<button type="button" class="ax-crossread-more" data-ax-crossread-wide="1">더 보기 (${o.more}곳 남음)</button>` : ''}`
          : empty('아직 찾은 겹친 구절이 없습니다.'))}
      ${o.pairs.length ? section('구절을 많이 나눈 글 짝', '같은 자료를 깊이 나눈 두 글', null, `<ol class="ax-crossread-rank">${pairs}</ol>`) : ''}
      ${o.twins.length ? section('거의 같은 글', '본문이 절반 넘게 같은 글 — 중복 파일이거나 같은 글의 다른 판', null, `<ol class="ax-crossread-rank">${twins}</ol>`) : ''}
      ${o.wide.length && canExport() ? section('내보내기', '겹친 구절과 실린 자리를 엑셀에서 여는 CSV 로 내려받습니다', null,
        `<div class="ax-crossread-actions" data-addon-export-action="1"><button type="button" class="btn btn-secondary btn-sm" data-ax-crossread-export="1">${api.icon('download', 14)}<span>CSV</span></button></div>`) : ''}
      <div class="ax-crossread-foot">${esc(when(scanInfo().scanned_at))} 분석</div>`;
  }

  function introBody() {
    return `<div class="ax-crossread-intro">
        <p>서재의 서로 다른 글에 똑같이 실린 구절을 본문에서 찾습니다. 같은 사료를 인용한 글, 같은 원문을 옮겨 적은 글이 서로 이어집니다.</p>
      </div>`;
  }

  function bodyHtml() {
    let inner;
    if (statusErr && !status) {
      inner = notice(statusErr, 'is-caution', 'triangle-alert');
    } else if (!status) {
      inner = empty('불러오는 중…');
    } else if (!scanInfo()) {
      inner = introBody()
        + (hasIndex() ? '' : notice('본문 색인이 없습니다. 설정에서 본문 색인을 켜고 색인이 끝난 뒤에 분석해 주세요.', 'is-caution', 'triangle-alert'))
        + `<div class="ax-crossread-progress-slot">${progressHtml()}</div>`;
    } else {
      const sc = scanInfo();
      const stale = sc.stale && !running() ? notice('분석한 뒤에 서재가 바뀌었습니다. 다시 분석하면 반영됩니다.') : '';
      const body = at.mode === 'paper' ? paperBody() : at.mode === 'pair' ? pairBody()
        : at.mode === 'passage' ? passageBody() : libraryBody();
      inner = `${at.mode === 'paper' || at.mode === 'library' ? tabs() : ''}
        <div class="ax-crossread-progress-slot">${progressHtml()}</div>
        ${stale}
        ${body}`;
    }
    return `<div class="settings-side-panel ssp-detail addon-panel addon-crossread ax-crossread-panel">${inner}</div>`;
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
      tooltip: '새 탭에서 겹쳐 읽기 문서 열기',
      onClick: () => openDocumentTab(at),
    } : null;

    const btns = [];
    if (sc && expandBtn) {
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
    if (!hostRef || !api.inspector.isOpen()) return;
    hostRef.innerHTML = bodyHtml();
    if (panelRef && typeof panelRef.setOnBack === 'function') {
      panelRef.setOnBack(trail.length ? onHeaderBack : null, '앞에 보던 화면');
    }
    setFooter();
  }

  function paintProgress() {
    const slot = hostRef && hostRef.querySelector('.ax-crossread-progress-slot');
    if (slot) slot.innerHTML = progressHtml(); else paint();
    setFooter();
  }

  function bind(el) {
    if (el.dataset.axCrossreadBound === '1') return;
    el.dataset.axCrossreadBound = '1';
    el.addEventListener('click', (e) => {
      if (!e.target.closest('.ax-crossread-panel')) return;
      const hit = (name) => e.target.closest(`[data-ax-crossread-${name}]`);
      let t;
      if ((t = hit('tab'))) {
        const mode = t.dataset.axCrossreadTab;
        if (mode !== at.mode) show({ mode, paperId: at.paperId, other: null, cid: null });
      } else if ((t = hit('read'))) {
        openReader(Number(t.dataset.axCrossreadRead), Number(t.dataset.page) || 1, t.dataset.find || '');
      } else if ((t = hit('pair'))) {
        const [a, b] = t.dataset.axCrossreadPair.split(':').map(Number);
        toPair(a, b);
      } else if ((t = hit('paper'))) {
        toPaper(Number(t.dataset.axCrossreadPaper));
      } else if ((t = hit('passage'))) {
        toPassage(t.dataset.axCrossreadPassage);
      } else if ((t = hit('detail'))) {
        openDetail(Number(t.dataset.axCrossreadDetail));
      } else if (hit('partners')) {
        allPartners = true;
        paint();
      } else if (hit('wide')) {
        overviewTop += 30;
        loadView();
      } else if (hit('copy')) {
        if (data && data.text) copyText(data.text);
      } else if ((t = hit('hide'))) {
        hidePassage(t.dataset.axCrossreadHide);
      } else if (hit('export')) {
        download();
      }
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
      if (next && !(at.mode === 'paper' && at.paperId === next)) {
        trail = [];
        at = { mode: 'paper', paperId: next, other: null, cid: null };
        data = null;
        allPartners = false;
        paint();
        loadView();
        return;
      }
    }
    paint();
  }

  // ── 설정 패널 ([설정…]) ────────────────────────────────────────────────────
  const LENGTHS = [
    ['wide', '짧은 것도', '한문 8자 · 한글 16자쯤부터'],
    ['normal', '보통', '한문 10자 · 한글 20자쯤부터'],
    ['strict', '긴 것만', '한문 16자 · 한글 32자쯤부터'],
  ];
  const SWITCHES = [
    ['include_refs', '서지 사항도 보기', '각주·참고문헌에서 같은 문헌을 적은 줄, 표지·소속처럼 첫 쪽에만 나오는 글도 함께 보여 줍니다.&#10;같은 문헌을 인용한 글을 찾을 때 켭니다.', false],
    ['auto_rescan', '바뀌면 스스로 다시 분석', '논문을 더하거나 파일을 바꾼 뒤 패널을 열면 스스로 다시 분석합니다.', true],
  ];

  function valueOf(values, key, dflt) {
    const v = values[key];
    const raw = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
    return (raw === undefined || raw === null || raw === '') ? dflt : String(raw);
  }

  async function saveSetting(key, value) {
    await api.settings.set({ [key]: value });
    data = null;
    dataKey = '';
    pg.data = null;
    pg.dataKey = '';
    if (status && status.settings) {
      if (key === 'sensitivity') status.settings.sensitivity = value;
      else status.settings[key] = ['1', 'true', 'on', 'yes'].includes(String(value).toLowerCase());
    }
    if (api.inspector.isOpen() && hostRef && hostRef.isConnected) loadView();
    if (pageAlive()) loadPageView();
  }

  async function renderSettings(el, panel) {
    let values = {};
    let hidden = [];
    try { values = await api.settings.get(); } catch (e) { values = {}; }
    if (panel && typeof panel.isAlive === 'function' && !panel.isAlive()) return;
    try { hidden = (await getJson('/hidden')).hidden || []; } catch (e) { hidden = []; }
    if (panel && typeof panel.isAlive === 'function' && !panel.isAlive()) return;
    if (!document.body.contains(el)) return;
    const length = valueOf(values, 'sensitivity', 'normal');
    const info = (label, tip) => `<span class="settings-row-info" tabindex="0" role="img" aria-label="${label} 설명" data-tooltip="${tip}">${api.icon('info', 13)}</span>`;
    el.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-crossread ax-crossread-panel">
        <div class="settings-rows-group">
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title"><span>찾는 길이</span>${info('찾는 길이', LENGTHS.map(l => `${l[1]}: ${l[2]}`).join('&#10;'))}</span>
            </div>
            <div class="settings-row-control">
              <div class="settings-segment-group">
                ${LENGTHS.map(l => `<button type="button" class="btn-segment ${length === l[0] ? 'active' : ''}" data-ax-crossread-length="${l[0]}">${l[1]}</button>`).join('')}
              </div>
            </div>
          </div>
          ${SWITCHES.map(([key, label, tip, dflt]) => {
            const on = ['1', 'true', 'on', 'yes'].includes(valueOf(values, key, dflt ? '1' : '0').toLowerCase());
            return `<div class="settings-row">
              <div class="settings-row-label">
                <span class="settings-row-title"><span>${label}</span>${info(label, tip)}</span>
              </div>
              <div class="settings-row-control ax-crossread-switch-cell">
                <button type="button" class="pd-switch ${on ? 'is-on' : ''}" role="switch" aria-checked="${on}" aria-label="${label} 켜기" data-ax-crossread-set="${key}">
                  <span class="pd-switch-knob"></span>
                </button>
              </div>
            </div>`;
          }).join('')}
        </div>
        ${section('숨긴 구절', '구절 화면에서 [이 구절 숨기기]로 치운 것', hidden.length,
          hidden.length
            ? `<ul class="ax-crossread-list">${hidden.map((h, i) => `<li class="ax-crossread-hidden-row">
                <span class="ax-crossread-hidden-text">${esc(h.text || h.key)}</span>
                <button type="button" class="btn btn-secondary btn-sm" data-ax-crossread-restore="${i}">${api.icon('undo-2', 14)}<span>되살리기</span></button>
              </li>`).join('')}</ul>`
            : empty('숨긴 구절이 없습니다.'))}
      </div>`;

    el.querySelectorAll('[data-ax-crossread-length]').forEach(btn => btn.addEventListener('click', async () => {
      const group = btn.parentElement;
      const before = group.querySelector('.btn-segment.active');
      if (before === btn) return;
      group.querySelectorAll('.btn-segment').forEach(b => b.classList.toggle('active', b === btn));
      try {
        await saveSetting('sensitivity', btn.dataset.axCrossreadLength);
      } catch (err) {
        group.querySelectorAll('.btn-segment').forEach(b => b.classList.toggle('active', b === before));
        api.toast(`설정 저장 실패: ${err.message}`, 'error');
      }
    }));
    el.querySelectorAll('[data-ax-crossread-set]').forEach(btn => btn.addEventListener('click', async () => {
      if (btn.classList.contains('is-pending')) return;
      const on = !btn.classList.contains('is-on');
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-checked', String(on));
      btn.classList.add('is-pending');
      try {
        await saveSetting(btn.dataset.axCrossreadSet, on ? '1' : '0');
      } catch (err) {
        btn.classList.toggle('is-on', !on);
        btn.setAttribute('aria-checked', String(!on));
        api.toast(`설정 저장 실패: ${err.message}`, 'error');
      } finally {
        btn.classList.remove('is-pending');
      }
    }));
    el.querySelectorAll('[data-ax-crossread-restore]').forEach(btn => btn.addEventListener('click', async () => {
      const h = hidden[Number(btn.dataset.axCrossreadRestore)];
      if (!h) return;
      try {
        await getJson('/hidden/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: h.key }) });
        data = null;
        dataKey = '';
        pg.data = null;
        pg.dataKey = '';
        if (status && status.hidden > 0) status.hidden -= 1;
        if (api.inspector.isOpen() && hostRef && hostRef.isConnected) loadView();
        if (pageAlive()) loadPageView();
        renderSettings(el, panel);
      } catch (err) {
        api.toast(`되살리기 실패: ${err.message}`, 'error');
      }
    }));
    panel.setFooter([
      { label: '닫기', onClick: () => panel.close() },
    ]);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 문서형 워크스페이스 탭 (layout: "document", launch_mode: "inspector_expand")
  // ══════════════════════════════════════════════════════════════════════════

  function syncPageBusy() {
    if (!pageAlive() || typeof pg.ctx.setBusy !== 'function') return;
    pg.ctx.setBusy(running());
  }

  function updatePageTitle() {
    if (!pageAlive() || typeof pg.ctx.setTitle !== 'function') return;
    let sub = '';
    if (pg.at.mode === 'pair') {
      sub = '두 글 견주기';
    } else if (pg.at.mode === 'passage') {
      sub = '구절 모아보기';
    } else if (pg.at.mode === 'paper' && pg.data && pg.data.paper && pg.data.paper.title) {
      const t = pg.data.paper.title;
      sub = t.length > 22 ? `${t.slice(0, 21)}…` : t;
    } else if (pg.at.mode === 'library') {
      sub = '서재 전체';
    }
    pg.ctx.setTitle('겹쳐 읽기', sub);
  }

  function buildPageDockBar() {
    const slot = pg.ctx && pg.ctx.toolbarEl;
    if (!slot) return;
    const isLib = pg.at.mode === 'library';
    const isPaper = pg.at.mode === 'paper';
    const hasSnap = !!scanInfo();
    slot.innerHTML = `<div class="ax-cr-dock">
        <div class="ax-cr-dock-seg" role="tablist" aria-label="겹쳐 읽기 보기">
          <button type="button" class="ax-cr-dock-seg-btn ${isLib ? 'is-active' : ''}" role="tab" aria-selected="${isLib ? 'true' : 'false'}" data-ax-cr-dock-tab="library">서재 전체</button>
          <button type="button" class="ax-cr-dock-seg-btn ${isPaper ? 'is-active' : ''}" role="tab" aria-selected="${isPaper ? 'true' : 'false'}" data-ax-cr-dock-tab="paper" ${pg.at.paperId || (api.selection.paperIds() || [])[0] ? '' : 'disabled'}>이 글</button>
        </div>
        <div class="ax-cr-dock-search">
          <span class="ax-cr-dock-search-ico" aria-hidden="true">${api.icon('search', 13)}</span>
          <input type="text" class="ax-cr-dock-search-input" data-ax-cr-dock-search="1" value="${esc(pg.query)}" placeholder="구절·제목 찾기" aria-label="겹쳐 읽기 내 검색">
          <button type="button" class="ax-cr-dock-search-clear" data-ax-cr-dock-clear="1" aria-label="검색 지우기" ${pg.query ? '' : 'hidden'}>${api.icon('x', 12)}</button>
        </div>
        <button type="button" class="ax-cr-dock-btn" data-ax-cr-dock-export="1" data-addon-export-action="1" aria-label="CSV 내보내기" data-tooltip="CSV 내보내기" ${hasSnap ? '' : 'disabled'}>${api.icon('download', 14)}</button>
        <button type="button" class="ax-cr-dock-btn ${running() ? 'is-spinning' : ''}" data-ax-cr-dock-scan="1" data-addon-write-action="1" aria-label="다시 분석" data-tooltip="서재 겹쳐 읽기 다시 분석" ${running() || !hasIndex() ? 'disabled' : ''}>${api.icon('refresh-cw', 14)}</button>
      </div>`;

    pg.exportBtn = slot.querySelector('[data-ax-cr-dock-export]');
    pg.rescanBtn = slot.querySelector('[data-ax-cr-dock-scan]');

    slot.querySelectorAll('[data-ax-cr-dock-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        const nextMode = b.dataset.axCrDockTab;
        if (nextMode === 'library') {
          showPage({ mode: 'library', paperId: pg.at.paperId, other: null, cid: null });
        } else if (nextMode === 'paper') {
          const pid = pg.at.paperId || (api.selection.paperIds() || [])[0] || null;
          if (pid) showPage({ mode: 'paper', paperId: pid, other: null, cid: null });
        }
      });
    });

    const searchInput = slot.querySelector('[data-ax-cr-dock-search]');
    const clearBtn = slot.querySelector('[data-ax-cr-dock-clear]');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        pg.query = searchInput.value || '';
        if (clearBtn) clearBtn.hidden = !pg.query;
        refreshPageListSlot();
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && pg.query) {
          e.stopPropagation();
          pg.query = '';
          searchInput.value = '';
          if (clearBtn) clearBtn.hidden = true;
          refreshPageListSlot();
        }
      });
    }
    if (clearBtn && searchInput) {
      clearBtn.addEventListener('click', () => {
        pg.query = '';
        searchInput.value = '';
        clearBtn.hidden = true;
        refreshPageListSlot();
        searchInput.focus();
      });
    }
    if (pg.exportBtn) pg.exportBtn.addEventListener('click', () => download());
    if (pg.rescanBtn) pg.rescanBtn.addEventListener('click', () => startScan(false));
  }

  function showPage(next, keepTrail) {
    if (!keepTrail) {
      if (keyOf(next, pg.overviewTop) === keyOf(pg.at, pg.overviewTop)) return;
      pg.trail.push(pg.at);
      if (pg.trail.length > 30) pg.trail.shift();
    }
    pg.at = next;
    pg.allPartners = false;
    pg.query = '';
    if (pg.dataKey !== keyOf(pg.at, pg.overviewTop)) pg.data = null;
    buildPageDockBar();
    paintPage();
    const vp = pg.el && pg.el.closest('.view-scroll-viewport');
    if (vp) vp.scrollTop = 0;
    loadPageView();
  }

  function pageBack() {
    const prev = pg.trail.pop();
    if (prev) {
      showPage(prev, true);
    } else {
      showPage({ mode: 'library', paperId: pg.at.paperId, other: null, cid: null }, true);
    }
  }

  async function loadPageView() {
    if (!pageAlive()) return;
    const want = keyOf(pg.at, pg.overviewTop);
    const path = pathOf(pg.at, pg.overviewTop);
    const my = ++pg.seq;
    if (pg.abort) { try { pg.abort.abort(); } catch (_) {} }
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    pg.abort = ctrl;
    pg.dataErr = '';
    if (!path || !scanInfo()) {
      paintPage();
      return;
    }
    try {
      const got = await getJson(path, ctrl ? { signal: ctrl.signal } : undefined);
      if (my !== pg.seq || want !== keyOf(pg.at, pg.overviewTop) || !pageAlive()) return;
      pg.data = got;
      pg.dataKey = want;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (my !== pg.seq || want !== keyOf(pg.at, pg.overviewTop) || !pageAlive()) return;
      pg.data = null;
      pg.dataKey = '';
      pg.dataErr = e.message || '읽지 못했습니다.';
    }
    updatePageTitle();
    paintPage();
  }

  function paintPageProgress() {
    if (!pageAlive()) return;
    const slot = pg.el.querySelector('[data-ax-cr-pg-progress]');
    if (slot) slot.innerHTML = progressHtml();
    if (pg.rescanBtn) {
      pg.rescanBtn.disabled = running() || !hasIndex();
      pg.rescanBtn.classList.toggle('is-spinning', running());
    }
  }

  function matchesPageQuery(parts) {
    const q = (pg.query || '').trim().toLowerCase();
    if (!q) return true;
    const hay = parts.filter(Boolean).join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  function pgContextLineHtml(pid, occ, isHan) {
    const pre = esc(occ.pre || '');
    const hit = esc(occ.hit || '');
    const post = esc(occ.post || '');
    const body = hit
      ? `${pre}<mark class="search-hit">${hit}</mark>${post}`
      : pre;
    return `<button type="button" class="ax-cr-ctx-btn" data-ax-cr-pg-read="${pid}" data-page="${occ.page}" data-find="${esc(occ.find || '')}">
        <span class="ax-cr-ctx-page">${esc(occ.label)}쪽</span>
        <span class="ax-cr-ctx-text ${isHan ? 'is-han' : ''}">${body}</span>
      </button>`;
  }

  function pgPairRowHtml(d, x, idx) {
    const leftOccs = (x.a || []).map(o => pgContextLineHtml(d.a.id, o, x.han)).join('');
    const rightOccs = (x.b || []).map(o => pgContextLineHtml(d.b.id, o, x.han)).join('');
    const fallback = `<div class="ax-cr-ctx-fallback ${x.han ? 'is-han' : ''}">${esc(x.text)}</div>`;
    const tags = badges(x);
    return `<article class="ax-cr-pair-row">
        <div class="ax-cr-pair-row-meta">
          <span class="ax-cr-pair-no">#${idx + 1}</span>
          ${tags}
          <button type="button" class="ax-cr-inline-link" data-ax-cr-pg-passage="${esc(x.id)}">구절 모아보기</button>
        </div>
        <div class="ax-cr-pair-cols">
          <div class="ax-cr-pair-col">
            <div class="ax-cr-pair-col-label">ㄱ</div>
            ${leftOccs || fallback}
          </div>
          <div class="ax-cr-pair-col">
            <div class="ax-cr-pair-col-label">ㄴ</div>
            ${rightOccs || fallback}
          </div>
        </div>
      </article>`;
  }

  function pgPairListHtml(d) {
    const rows = (d.passages || []).filter(x => matchesPageQuery([x.text, ...(x.a || []).map(o => `${o.pre}${o.hit}${o.post}`), ...(x.b || []).map(o => `${o.pre}${o.hit}${o.post}`)]));
    if (!rows.length) {
      return `<div class="ax-cr-page-empty">${pg.query ? '검색 결과가 없습니다.' : '두 글이 함께 실은 구절이 없습니다.'}</div>`;
    }
    return `<div class="ax-cr-pair-list">${rows.map((x, idx) => pgPairRowHtml(d, x, idx)).join('')}</div>`;
  }

  function pgPairViewHtml() {
    if (pg.dataErr) return notice(pg.dataErr, 'is-caution', 'triangle-alert');
    if (!pg.data || pg.dataKey !== keyOf(pg.at, pg.overviewTop)) {
      return '<div class="ax-cr-page-empty">불러오는 중…</div>';
    }
    const d = pg.data;
    const backLabel = pg.trail.length ? '이전 화면' : '서재 전체';
    const sideCard = (p, mark) => `<div class="ax-cr-pair-head-side">
        <div class="ax-cr-pair-head-top">
          <span class="ax-crossread-pair-mark">${mark}</span>
          <button type="button" class="ax-cr-paper-title-btn" data-ax-cr-pg-paper="${p.id}">${esc(p.title)}</button>
        </div>
        <div class="ax-cr-pair-head-meta">
          <span>${metaHtml(p)}</span>
          <button type="button" class="ax-cr-inline-link" data-ax-cr-pg-detail="${p.id}">상세</button>
        </div>
      </div>`;
    return `<header class="ax-cr-doc-head">
        <div class="ax-cr-doc-crumb">
          <button type="button" class="ax-cr-back-btn" data-ax-cr-pg-back="1">${api.icon('arrow-left', 14)}<span>${backLabel}</span></button>
          <span class="ax-cr-doc-kicker">두 글 견주기${d.same_author ? ' · 같은 저자' : ''} · 함께 실은 구절 ${d.passages.length}곳</span>
        </div>
        <div class="ax-cr-pair-heads">
          ${sideCard(d.a, 'ㄱ')}
          ${sideCard(d.b, 'ㄴ')}
        </div>
      </header>
      <div data-ax-cr-list-slot="1">${pgPairListHtml(d)}</div>`;
  }

  function pgPassageOccGroupHtml(g, isHan) {
    const lines = (g.occurrences || []).map(o => pgContextLineHtml(g.paper.id, o, isHan)).join('');
    return `<article class="ax-cr-occ-group">
        <div class="ax-cr-occ-head">
          <button type="button" class="ax-cr-paper-title-btn" data-ax-cr-pg-paper="${g.paper.id}">${esc(g.paper.title)}</button>
          <div class="ax-cr-occ-head-right">
            <span class="ax-cr-occ-meta">${metaHtml(g.paper)}</span>
            <button type="button" class="ax-cr-inline-link" data-ax-cr-pg-detail="${g.paper.id}">상세</button>
          </div>
        </div>
        <div class="ax-cr-occ-lines">${lines}</div>
      </article>`;
  }

  function pgPassageListHtml(d) {
    const groups = (d.papers || []).filter(g => matchesPageQuery([
      g.paper.title, g.paper.authors, g.paper.year, g.paper.journal,
      ...(g.occurrences || []).map(o => `${o.pre}${o.hit}${o.post}`),
    ]));
    if (!groups.length) {
      return `<div class="ax-cr-page-empty">${pg.query ? '검색 결과가 없습니다.' : '실린 자리가 없습니다.'}</div>`;
    }
    return `<div class="ax-cr-occ-list">${groups.map(g => pgPassageOccGroupHtml(g, d.han)).join('')}</div>`;
  }

  function pgPassageViewHtml() {
    if (pg.dataErr) return notice(pg.dataErr, 'is-caution', 'triangle-alert');
    if (!pg.data || pg.dataKey !== keyOf(pg.at, pg.overviewTop)) {
      return '<div class="ax-cr-page-empty">불러오는 중…</div>';
    }
    const d = pg.data;
    const backLabel = pg.trail.length ? '이전 화면' : '서재 전체';
    return `<header class="ax-cr-doc-head">
        <div class="ax-cr-doc-crumb">
          <button type="button" class="ax-cr-back-btn" data-ax-cr-pg-back="1">${api.icon('arrow-left', 14)}<span>${backLabel}</span></button>
          <span class="ax-cr-doc-kicker">${d.kind === 'ref' ? '서지 사항으로 보이는 글' : '겹친 구절'} · ${d.paper_count}편에 실림</span>
        </div>
        <blockquote class="ax-cr-big-quote ${d.han ? 'is-han' : ''}">${esc(d.text)}</blockquote>
        <div class="ax-cr-doc-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-ax-cr-pg-copy="1">${api.icon('copy', 14)}<span>복사</span></button>
          <button type="button" class="btn btn-secondary btn-sm" data-ax-cr-pg-hide="${esc(d.id)}" data-addon-write-action="1">${api.icon('eye-off', 14)}<span>이 구절 숨기기</span></button>
        </div>
      </header>
      <div class="ax-cr-sec-bar">
        <h3 class="ax-cr-sec-heading">실린 자리</h3>
        <span class="ax-cr-sec-note">발행 연도 차례 · 누르면 리더에서 그 자리가 열립니다</span>
      </div>
      <div data-ax-cr-list-slot="1">${pgPassageListHtml(d)}</div>`;
  }

  function pgPaperPassageRowHtml(pid, x) {
    const mine = (x.mine || []);
    const mineCtx = mine.length
      ? mine.map(o => pgContextLineHtml(pid, o, x.han)).join('')
      : `<div class="ax-cr-ctx-fallback ${x.han ? 'is-han' : ''}">${esc(x.text)}</div>`;
    const others = (x.others || []).map(o => {
      const pgs = (o.pages || []).map(p => `<button type="button" class="ax-crossread-page" data-ax-cr-pg-read="${o.paper.id}" data-page="${p.page}" data-find="${esc(p.find || '')}">${esc(p.label)}쪽</button>`).join('');
      const meta = [o.paper.authors, o.paper.year].filter(Boolean).join(' · ');
      const tags = `${o.partial ? '<span class="ax-crossread-badge" data-tooltip="이 구절의 일부만 실었습니다.">일부</span>' : ''}${o.same_author ? '<span class="ax-crossread-badge">같은 저자</span>' : ''}`;
      return `<li class="ax-cr-other-row">
          <div class="ax-cr-other-info">
            <button type="button" class="ax-cr-other-title" data-ax-cr-pg-pair="${pid}:${o.paper.id}" data-tooltip="두 글 나란히 견주기">${esc(o.paper.title)}</button>
            ${meta ? `<span class="ax-cr-other-meta">${esc(meta)}</span>` : ''}
          </div>
          <div class="ax-cr-other-pages">${tags}${pgs}</div>
        </li>`;
    }).join('');
    return `<article class="ax-cr-paper-passage">
        <div class="ax-cr-paper-passage-left">
          <div class="ax-cr-pair-row-meta">
            ${badges(x)}
            <button type="button" class="ax-cr-inline-link" data-ax-cr-pg-passage="${esc(x.id)}">구절 모아보기</button>
          </div>
          ${mineCtx}
        </div>
        <ul class="ax-cr-paper-passage-others">${others}</ul>
      </article>`;
  }

  function pgPaperListHtml(d) {
    const rows = (d.passages || []).filter(x => matchesPageQuery([
      x.text,
      ...(x.mine || []).map(o => `${o.pre}${o.hit}${o.post}`),
      ...(x.others || []).map(o => `${o.paper.title} ${o.paper.authors || ''}`),
    ]));
    if (!rows.length) {
      return `<div class="ax-cr-page-empty">${pg.query ? '검색 결과가 없습니다.' : '이 글의 본문에서 서재의 다른 글과 겹치는 구절을 찾지 못했습니다.'}</div>`;
    }
    return `<div class="ax-cr-paper-passages">${rows.map(x => pgPaperPassageRowHtml(d.paper.id, x)).join('')}</div>`;
  }

  function pgPaperViewHtml() {
    if (!pg.at.paperId) {
      return '<div class="ax-cr-page-empty">서가에서 논문을 고르거나 [서재 전체]에서 글을 선택해 주세요.</div>';
    }
    if (pg.dataErr) return notice(pg.dataErr, 'is-caution', 'triangle-alert');
    if (!pg.data || pg.dataKey !== keyOf(pg.at, pg.overviewTop)) {
      return '<div class="ax-cr-page-empty">불러오는 중…</div>';
    }
    const d = pg.data;
    const shownPartners = pg.allPartners ? d.partners : d.partners.slice(0, 8);
    const morePartners = d.partners.length - shownPartners.length;
    const topCnt = d.partners.reduce((m, r) => Math.max(m, r.count), 1);
    const partnerRowsHtml = shownPartners.map((r) => {
      const pct = Math.max(4, Math.round((r.count / topCnt) * 100));
      const sameTag = r.same_author ? '<span class="ax-crossread-badge">같은 저자</span>' : '';
      const metaStr = [r.paper.authors, r.paper.year].filter(Boolean).join(' · ');
      return `<button type="button" class="ax-cr-partner-row" data-ax-cr-pg-pair="${d.paper.id}:${r.paper.id}">
          <div class="ax-cr-partner-main">
            <span class="ax-cr-partner-title">${esc(r.paper.title)}</span>
            <span class="ax-cr-partner-meta">${esc(metaStr)}</span>
            <span class="ax-crossread-rank-bar"><span style="width:${pct}%"></span></span>
          </div>
          <span class="ax-cr-partner-count">${sameTag}${r.count}곳</span>
        </button>`;
    }).join('');
    const morePartnersBtn = morePartners > 0
      ? `<button type="button" class="ax-cr-more-btn" data-ax-cr-pg-partners="1">${morePartners}편 더 보기</button>`
      : '';
    const partnersSec = d.partners.length ? `
      <section class="ax-cr-doc-sec">
        <div class="ax-cr-sec-bar">
          <h3 class="ax-cr-sec-heading">구절을 함께 실은 글 <span class="ax-cr-sec-cnt">${d.partners.length}</span></h3>
          <span class="ax-cr-sec-note">클릭하면 두 글을 2단으로 나란히 견줍니다</span>
        </div>
        <div class="ax-cr-partner-grid">${partnerRowsHtml}</div>
        ${morePartnersBtn}
      </section>` : '';
    const twinsBanner = d.twins.length
      ? notice(`본문이 거의 같은 글이 서재에 있습니다: ${d.twins.map(t => t.title).join(' · ')}`)
      : '';
    return `<header class="ax-cr-doc-head">
        <div class="ax-cr-doc-title-row">
          <h2 class="ax-cr-doc-title">${esc(d.paper.title)}</h2>
          <button type="button" class="btn btn-secondary btn-sm" data-ax-cr-pg-detail="${d.paper.id}">${api.icon('file-text', 14)}<span>상세 페이지</span></button>
        </div>
        <div class="ax-cr-doc-meta">${metaHtml(d.paper)}</div>
      </header>
      ${twinsBanner}
      ${partnersSec}
      <section class="ax-cr-doc-sec">
        <div class="ax-cr-sec-bar">
          <h3 class="ax-cr-sec-heading">겹친 구절 <span class="ax-cr-sec-cnt">${d.passages.length}</span></h3>
          <span class="ax-cr-sec-note">이 글의 쪽 차례 · 구절을 누르면 리더로 이동합니다</span>
        </div>
        <div data-ax-cr-list-slot="1">${pgPaperListHtml(d)}</div>
      </section>`;
  }

  function pgLibraryListHtml(o) {
    const twins = (o.twins || []).filter(t => matchesPageQuery([t.a.title, t.b.title, t.a.authors, t.b.authors]));
    const pairs = (o.pairs || []).filter(r => matchesPageQuery([r.a.title, r.b.title, r.a.authors, r.b.authors]));
    const wide = (o.wide || []).filter(x => matchesPageQuery([x.text, ...(x.papers || []).map(p => `${p.title} ${p.authors || ''}`)]));

    const twinCards = twins.map(t => `<button type="button" class="ax-cr-pair-card" data-ax-cr-pg-pair="${t.a.id}:${t.b.id}">
        <div class="ax-cr-pair-card-titles">
          <span class="ax-cr-pair-card-t">${esc(t.a.title)}</span>
          <span class="ax-cr-pair-card-t">${esc(t.b.title)}</span>
        </div>
        <span class="ax-cr-pair-card-num">${Math.round((t.ratio || 0) * 100)}%</span>
      </button>`).join('');
    const twinsSec = twins.length ? `
      <section class="ax-cr-doc-sec">
        <div class="ax-cr-sec-bar">
          <h3 class="ax-cr-sec-heading">거의 같은 글 <span class="ax-cr-sec-cnt">${twins.length}</span></h3>
          <span class="ax-cr-sec-note">본문이 절반 넘게 일치 — 중복 파일이거나 다른 판</span>
        </div>
        <div class="ax-cr-pair-grid">${twinCards}</div>
      </section>` : '';

    const pairCards = pairs.map((r) => {
      const sameTag = r.same_author ? '<span class="ax-crossread-badge">같은 저자</span>' : '';
      return `<button type="button" class="ax-cr-pair-card" data-ax-cr-pg-pair="${r.a.id}:${r.b.id}">
          <div class="ax-cr-pair-card-titles">
            <span class="ax-cr-pair-card-t">${esc(r.a.title)}</span>
            <span class="ax-cr-pair-card-t">${esc(r.b.title)}</span>
          </div>
          <span class="ax-cr-pair-card-num">${sameTag}${r.count}곳</span>
        </button>`;
    }).join('');
    const pairsSec = pairs.length ? `
      <section class="ax-cr-doc-sec">
        <div class="ax-cr-sec-bar">
          <h3 class="ax-cr-sec-heading">구절을 많이 나눈 글 짝 <span class="ax-cr-sec-cnt">${pairs.length}</span></h3>
          <span class="ax-cr-sec-note">클릭하면 두 글을 2단으로 나란히 견줍니다</span>
        </div>
        <div class="ax-cr-pair-grid">${pairCards}</div>
      </section>` : '';

    const wideRows = wide.map(x => {
      const chips = (x.papers || []).map((p) => {
        const yr = p.year ? ` ${esc(p.year)}` : '';
        return `<button type="button" class="ax-crossread-who-btn" data-ax-cr-pg-paper="${p.id}">${esc(p.authors || p.title)}${yr}</button>`;
      }).join('');
      const extra = x.paper_count > (x.papers || []).length ? `<span class="ax-crossread-who-more">외 ${x.paper_count - x.papers.length}편</span>` : '';
      return `<article class="ax-cr-wide-row">
          <div class="ax-cr-wide-head">
            <span class="ax-crossread-count">${x.paper_count}편</span>
            ${badges(x)}
          </div>
          <button type="button" class="ax-cr-wide-text ${x.han ? 'is-han' : ''}" data-ax-cr-pg-passage="${esc(x.id)}">${esc(x.text)}</button>
          <div class="ax-crossread-who">${chips}${extra}</div>
        </article>`;
    }).join('');

    const moreWideBtn = !pg.query && o.more > 0
      ? `<button type="button" class="ax-cr-more-btn" data-ax-cr-pg-more="1">더 보기 (${o.more}곳 남음)</button>`
      : '';
    const wideBody = wide.length
      ? `<div class="ax-cr-wide-list">${wideRows}</div>${moreWideBtn}`
      : `<div class="ax-cr-page-empty">${pg.query ? '검색 결과가 없습니다.' : '아직 찾은 겹친 구절이 없습니다.'}</div>`;
    const wideSec = `
      <section class="ax-cr-doc-sec">
        <div class="ax-cr-sec-bar">
          <h3 class="ax-cr-sec-heading">여러 글에 실린 구절</h3>
          <span class="ax-cr-sec-note">서재의 글들이 함께 딛고 선 자료 — 많이 실린 차례</span>
        </div>
        ${wideBody}
      </section>`;

    if (pg.query && !twins.length && !pairs.length && !wide.length) {
      return '<div class="ax-cr-page-empty">검색 결과가 없습니다.</div>';
    }
    return `${twinsSec}${pairsSec}${wideSec}`;
  }

  function pgLibraryViewHtml() {
    if (pg.dataErr) return notice(pg.dataErr, 'is-caution', 'triangle-alert');
    if (!pg.data || pg.dataKey !== keyOf(pg.at, pg.overviewTop)) {
      return '<div class="ax-cr-page-empty">불러오는 중…</div>';
    }
    const o = pg.data;
    const st = (scanInfo() && scanInfo().stats) || {};
    const skipped = (st.no_text || 0) + (st.not_indexed || 0);
    const scannedAt = scanInfo() ? when(scanInfo().scanned_at) : '';
    const subParts = [`본문이 있는 글 ${st.with_text || 0}편`];
    if (o.references) subParts.push(`서지 사항 ${o.references}곳 포함`);
    if (o.hidden) subParts.push(`숨긴 구절 ${o.hidden}곳`);
    if (scannedAt) subParts.push(`${scannedAt} 분석`);
    return `<header class="ax-cr-doc-head">
        <div class="ax-cr-metrics">
          <div class="ax-cr-metric"><span class="ax-cr-metric-label">겹친 구절</span><span class="ax-cr-metric-val">${o.passages}</span></div>
          <div class="ax-cr-metric"><span class="ax-cr-metric-label">이어진 글</span><span class="ax-cr-metric-val">${o.linked_papers}</span></div>
          <div class="ax-cr-metric"><span class="ax-cr-metric-label">거의 같은 글</span><span class="ax-cr-metric-val">${o.twins.length}</span></div>
        </div>
        <div class="ax-cr-doc-subline">${esc(subParts.join(' · '))}</div>
      </header>
      ${skipped ? notice(`글자 층이 없거나 아직 색인되지 않은 ${skipped}편은 분석에서 빠졌습니다.`) : ''}
      <div data-ax-cr-list-slot="1">${pgLibraryListHtml(o)}</div>`;
  }

  function refreshPageListSlot() {
    if (!pageAlive() || !pg.data || pg.dataKey !== keyOf(pg.at, pg.overviewTop)) return;
    const slot = pg.el.querySelector('[data-ax-cr-list-slot]');
    if (!slot) return;
    if (pg.at.mode === 'pair') slot.innerHTML = pgPairListHtml(pg.data);
    else if (pg.at.mode === 'passage') slot.innerHTML = pgPassageListHtml(pg.data);
    else if (pg.at.mode === 'paper') slot.innerHTML = pgPaperListHtml(pg.data);
    else slot.innerHTML = pgLibraryListHtml(pg.data);
  }

  function paintPage() {
    if (!pageAlive()) return;
    let inner;
    if (statusErr && !status) {
      inner = notice(statusErr, 'is-caution', 'triangle-alert');
    } else if (!status) {
      inner = '<div class="ax-cr-page-empty">불러오는 중…</div>';
    } else if (!scanInfo()) {
      inner = `<div class="ax-cr-page-intro">
          <h2 class="ax-cr-doc-title">겹쳐 읽기</h2>
          <p class="ax-cr-intro-desc">서재의 서로 다른 글에 똑같이 실린 구절을 본문에서 찾습니다. 같은 사료를 인용한 글과 같은 원문을 옮겨 적은 글이 서로 이어집니다.</p>
          ${hasIndex()
            ? `<button type="button" class="btn btn-primary btn-sm" data-ax-cr-pg-scan="1" data-addon-write-action="1" ${running() ? 'disabled' : ''}>${running() ? '분석 중…' : '분석 시작'}</button>`
            : notice('본문 색인이 없습니다. 설정에서 본문 색인을 켜고 색인이 끝난 뒤에 분석해 주세요.', 'is-caution', 'triangle-alert')}
          <div data-ax-cr-pg-progress="1">${progressHtml()}</div>
        </div>`;
    } else {
      const sc = scanInfo();
      const stale = sc.stale && !running()
        ? `<div class="ax-crossread-notice">${api.icon('refresh-cw', 14)}<span>분석한 뒤에 서재가 바뀌었습니다. 다시 분석하면 반영됩니다.</span><button type="button" class="btn btn-secondary btn-sm" data-ax-cr-pg-scan="1" data-addon-write-action="1">다시 분석</button></div>`
        : '';
      const body = pg.at.mode === 'pair' ? pgPairViewHtml()
        : pg.at.mode === 'passage' ? pgPassageViewHtml()
        : pg.at.mode === 'paper' ? pgPaperViewHtml()
        : pgLibraryViewHtml();
      inner = `<div data-ax-cr-pg-progress="1">${progressHtml()}</div>${stale}${body}`;
    }
    pg.el.innerHTML = `<div class="ax-cr-page">${inner}</div>`;
    updatePageTitle();
  }

  function bindPageDelegation(el) {
    if (el.dataset.axCrPgBound === '1') return;
    el.dataset.axCrPgBound = '1';
    el.addEventListener('click', (e) => {
      const hit = (name) => e.target.closest(`[data-ax-cr-pg-${name}]`);
      let t;
      if ((t = hit('read'))) {
        openReader(Number(t.dataset.axCrPgRead), Number(t.dataset.page) || 1, t.dataset.find || '');
      } else if ((t = hit('pair'))) {
        const [a, b] = t.dataset.axCrPgPair.split(':').map(Number);
        if (a && b) showPage({ mode: 'pair', paperId: a, other: b, cid: null });
      } else if ((t = hit('paper'))) {
        const pid = Number(t.dataset.axCrPgPaper);
        if (pid) showPage({ mode: 'paper', paperId: pid, other: null, cid: null });
      } else if ((t = hit('passage'))) {
        showPage({ mode: 'passage', paperId: pg.at.paperId, other: null, cid: t.dataset.axCrPgPassage });
      } else if ((t = hit('detail'))) {
        openDetail(Number(t.dataset.axCrPgDetail), true);
      } else if (hit('back')) {
        pageBack();
      } else if (hit('partners')) {
        pg.allPartners = true;
        paintPage();
      } else if (hit('more')) {
        pg.overviewTop += 30;
        loadPageView();
      } else if (hit('copy')) {
        if (pg.data && pg.data.text) copyText(pg.data.text);
      } else if ((t = hit('hide'))) {
        hidePassage(t.dataset.axCrPgHide, true);
      } else if (hit('scan')) {
        startScan(false);
      }
    });
  }

  function applyPageParams(params) {
    if (!params) return false;
    const mode = params.mode || 'library';
    const next = {
      mode,
      paperId: params.paperId ? Number(params.paperId) : null,
      other: params.other ? Number(params.other) : null,
      cid: params.cid || null,
    };
    if (next.mode === 'paper' && !next.paperId) next.mode = 'library';
    if (next.mode === 'pair' && (!next.paperId || !next.other)) next.mode = 'library';
    if (next.mode === 'passage' && !next.cid) next.mode = 'library';
    const changed = keyOf(next, pg.overviewTop) !== keyOf(pg.at, pg.overviewTop);
    pg.at = next;
    pg.trail = [];
    pg.allPartners = false;
    pg.query = '';
    if (changed) {
      pg.data = null;
      pg.dataKey = '';
    }
    return true;
  }

  async function renderDocumentPage(el, ctx) {
    pg.el = el;
    pg.ctx = ctx;
    bindPageDelegation(el);
    if (ctx && ctx.params && ctx.params.mode) {
      applyPageParams(ctx.params);
    } else if (!pg.at.mode) {
      pg.at = { mode: 'library', paperId: null, other: null, cid: null };
    }
    buildPageDockBar();
    paintPage();
    await loadStatus();
    if (!pageAlive()) return;
    syncPageBusy();
    buildPageDockBar();
    if (running()) {
      poll(true);
      paintPage();
      return;
    }
    const sc = scanInfo();
    if (sc && sc.stale && status.settings.auto_rescan && hasIndex() && !autoTried && canWrite()) {
      autoTried = true;
      startScan(true);
    }
    await loadPageView();
  }

  function onPageActivate(ctx) {
    pg.ctx = ctx;
    if (ctx && ctx.params && ctx.params.mode) {
      applyPageParams(ctx.params);
      buildPageDockBar();
      loadPageView();
      return;
    }
    buildPageDockBar();
    updatePageTitle();
    syncPageBusy();
  }

  function cleanupPage() {
    pg.seq++;
    if (pg.abort) { try { pg.abort.abort(); } catch (_) {} pg.abort = null; }
    if (!api.inspector.isOpen()) stopPoll();
    pg.el = null;
    pg.ctx = null;
    pg.rescanBtn = null;
    pg.exportBtn = null;
  }

  return {
    onLaunch(ctx) {
      const pid = (ctx.paperIds || [])[0] || null;
      lastSel = (api.selection.paperIds() || [])[0] || null;
      at = { mode: pid ? 'paper' : 'library', paperId: pid, other: null, cid: null };
      data = null;
      dataKey = '';
      overviewTop = 20;
      allPartners = false;
      autoTried = false;
      trail = [];
      openInspector();
      refreshAll();
    },
    settingsPanel: { render: renderSettings },
    pageView: {
      layout: 'document',
      render: renderDocumentPage,
      onActivate: onPageActivate,
      onClose: cleanupPage,
    },
  };
});
