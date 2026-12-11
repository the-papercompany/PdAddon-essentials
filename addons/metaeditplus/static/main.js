/**
 * 서지정보 수정 플러스 (MetaEditPlus) — 화면 코드 (추가 기능 규격 v1).
 *
 * - 작업 패널: 요약 헤더(배지·범위 + 이력/CSV/다시 검사 아이콘) → 필터·전체 선택 → 논문별 변경 카드(2단 비교·인라인 편집) → 푸터 [다시 검사 | 닫기 · N건 적용]
 * - 설정 패널: 기본 범위(세그먼트 즉시 저장) · 되돌리기 표시(슬라이더 350ms 디바운스) · 검사 규칙 스위치 · 푸터 [기본값 복원 | 닫기]
 */
Paperdana.addons.define('metaeditplus', (api) => {
  'use strict';

  const esc = api.esc;
  const canWrite = () => (typeof api.canWrite === 'function' ? api.canWrite() : true);
  const canExport = () => (typeof api.hasCapability === 'function' ? api.hasCapability('export_library') : true);

  const SCOPES = [
    ['all', '전체'],
    ['uncategorized', '미분류'],
    ['collection', '현재 컬렉션'],
  ];
  const RISKS = [
    ['', '위험도 전체'],
    ['safe', '바로 고침'],
    ['check', '확인 필요'],
    ['risky', '직접 입력'],
  ];
  const RISK_LABEL = { safe: '바로 고침', check: '확인 필요', risky: '직접 입력' };

  const FIELD_LABEL = {
    title: '제목', authors: '저자', year: '연도', month: '월',
    journal: '학술지', volume: '권', issue: '호', pages: '수록면',
    publisher: '발행처', doc_type: '자료 유형', keywords: '키워드',
    doi: 'DOI', issn: 'ISSN', isbn: 'ISBN', language: '언어', tags: '태그',
  };

  const DEFAULT_SCOPE = 'all';
  const DEFAULT_UNDO_SECONDS = 8;

  // ── 상태 ────────────────────────────────────────────────────────────────────
  let papers = [];             // [{id,title,authors,year,issues:[...]}]
  let selected = new Set();    // "pid:field:ruleId" 키
  let edited = new Map();      // "pid:field:ruleId" → 사용자가 고친 값
  let loading = false;
  let scanning = false;
  let applying = false;
  let errorMsg = '';
  let status = null;           // /scan/status 응답
  let filterRule = '';
  let filterRisk = '';
  let rules = [];              // /rules 응답
  let lastApply = null;
  let undoLeft = 0;
  let undoTimer = null;
  let limitIds = null;         // 우클릭 진입 시 대상 논문
  let defaultScope = DEFAULT_SCOPE;
  let undoSeconds = DEFAULT_UNDO_SECONDS;
  let settingsLoaded = false;
  let pollTimer = null;
  let sessionSeq = 0;
  let issuesSeq = 0;
  let issuesAbort = null;

  let hostRef = null;
  let panelHandle = null;

  // ── 문서형 워크스페이스 탭 상태 ──────────────────────────────────────────────
  const pg = {
    el: null,
    ctx: null,
    tab: 'issues',          // 'issues' | 'history'
    scopeKey: 'all',        // 'all' | 'uncategorized' | 'col:<id>'
    query: '',
    limit: 200,
    total: 0,
    historyData: null,
    historyLoading: false,
    rulesDirty: false,
    scopeSelectEl: null,
    scanBtnEl: null,
    exportBtnEl: null,
  };

  function pageAlive() {
    return !!(pg.el && pg.el.isConnected && pg.ctx && typeof pg.ctx.isAlive === 'function' && pg.ctx.isAlive());
  }

  function anyUiOpen() {
    return api.inspector.isOpen() || pageAlive();
  }

  function syncPageGuards() {
    if (!pageAlive()) return;
    if (typeof pg.ctx.setBusy === 'function') {
      pg.ctx.setBusy(!!(scanning || applying));
    }
    if (typeof pg.ctx.setDirty === 'function') {
      const hasEdits = edited.size > 0;
      pg.ctx.setDirty(hasEdits, hasEdits ? '직접 수정한 서지 값이 아직 적용되지 않았습니다. 이 탭을 닫으시겠습니까?' : '');
    }
    if (pg.scanBtnEl) {
      pg.scanBtnEl.disabled = !!(scanning || applying);
      pg.scanBtnEl.classList.toggle('is-spinning', !!scanning);
    }
    if (pg.exportBtnEl) {
      pg.exportBtnEl.disabled = !(status && status.has_snapshot);
    }
  }

  function onHistoryBack() {
    paint();
    return true;
  }

  // ── 본체 연동 도우미 ────────────────────────────────────────────────────────
  function targetScope() {
    if (defaultScope === 'all') return { scope: 'all' };
    if (defaultScope === 'uncategorized') return { scope: 'uncategorized' };
    try {
      const st = (typeof window !== 'undefined') ? window.state : null;
      if (!st) return { scope: 'all' };
      const cid = st.activeCollectionId;
      if (cid === -1) return { scope: 'uncategorized' };
      if (cid && cid > 0) return { scope: 'collection', collection_id: cid };
      return { scope: 'all' };
    } catch (e) {
      return { scope: 'all' };
    }
  }

  function refreshShelf() {
    try {
      if (typeof window.loadPapers === 'function') window.loadPapers();
    } catch (e) { /* 무시 */ }
  }

  function openPaperDetailInNewTab(pid) {
    try {
      if (window.WorkspaceTabs && typeof window.WorkspaceTabs.openNewTab === 'function') {
        window.WorkspaceTabs.openNewTab(
          { view: 'detail', detail: { paperId: Number(pid) } },
          { activate: true, insertAdjacent: true }
        );
        return;
      }
      if (typeof window.openDetailModal === 'function') {
        window.openDetailModal(pid);
      }
    } catch (e) { /* 무시 */ }
  }

  function focusPaperInShelf(pid) {
    try {
      const card = document.querySelector(`.paper-card[data-id="${pid}"]`);
      if (card) {
        card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        card.classList.add('is-context-hover');
        setTimeout(() => card.classList.remove('is-context-hover'), 1400);
        return;
      }
      if (typeof window.openDetailModal === 'function') {
        window.openDetailModal(pid);
      }
    } catch (e) { /* 무시 */ }
  }

  // ── 설정 ────────────────────────────────────────────────────────────────────
  function unwrapSetting(raw, fallback) {
    if (raw && typeof raw === 'object' && 'value' in raw) return raw.value;
    return raw !== undefined && raw !== null && raw !== '' ? raw : fallback;
  }

  async function loadSettings() {
    if (settingsLoaded) return;
    try {
      const v = await api.settings.get();
      const scope = String(unwrapSetting(v.default_scope, DEFAULT_SCOPE));
      defaultScope = SCOPES.some(([k]) => k === scope) ? scope : DEFAULT_SCOPE;
      const sec = Number(unwrapSetting(v.undo_seconds, DEFAULT_UNDO_SECONDS));
      undoSeconds = Number.isFinite(sec) && sec >= 0 ? Math.min(30, Math.round(sec)) : DEFAULT_UNDO_SECONDS;
    } catch (e) {
      defaultScope = DEFAULT_SCOPE;
      undoSeconds = DEFAULT_UNDO_SECONDS;
    }
    settingsLoaded = true;
  }

  // ── 서버 ────────────────────────────────────────────────────────────────────
  async function getJson(path, opts) {
    const res = await api.fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
    return data;
  }

  function issuesUrl() {
    const params = new URLSearchParams();
    if (filterRule) params.set('rule', filterRule);
    if (filterRisk) params.set('risk', filterRisk);
    if (limitIds && limitIds.length) params.set('paper_ids', limitIds.join(','));
    params.set('limit', String(pageAlive() ? pg.limit : 200));
    return `/issues?${params.toString()}`;
  }

  async function loadRules() {
    try {
      const data = await getJson('/rules');
      rules = data.rules || [];
    } catch (e) {
      rules = [];
    }
  }

  async function loadStatus() {
    try {
      status = await getJson('/scan/status');
    } catch (e) {
      status = null;
    }
  }

  async function loadIssues() {
    const myIssuesSeq = ++issuesSeq;
    const mySess = sessionSeq;
    if (issuesAbort) { try { issuesAbort.abort(); } catch (_) {} }
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    issuesAbort = ctrl;
    const data = await getJson(issuesUrl(), ctrl ? { signal: ctrl.signal } : undefined);
    const inspOk = !!(hostRef && hostRef.isConnected && api.inspector.isOpen());
    if (myIssuesSeq !== issuesSeq || mySess !== sessionSeq || (!inspOk && !pageAlive())) return;
    let list = data.papers || [];
    if (limitIds && limitIds.length) {
      const allow = new Set(limitIds);
      list = list.filter(p => allow.has(p.id));
    }
    papers = list;
    pg.total = Number(data.total != null ? data.total : list.length);
    const alive = new Set();
    papers.forEach(p => (p.issues || []).forEach(i => alive.add(keyOf(p.id, i.field, i.rule_id))));
    selected = new Set([...selected].filter(k => alive.has(k)));
  }

  function paintAll() {
    paint();
    if (pageAlive()) paintPage();
    syncPageGuards();
  }

  async function refreshAll() {
    const mySess = sessionSeq;
    loading = true;
    errorMsg = '';
    paintAll();
    try {
      await loadSettings();
      if (mySess !== sessionSeq || (!anyUiOpen())) return;
      await Promise.all([loadRules(), loadStatus()]);
      if (mySess !== sessionSeq || (!anyUiOpen())) return;
      await loadIssues();
      if (pageAlive() && pg.tab === 'history') {
        await loadPageHistory();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (mySess !== sessionSeq || (!anyUiOpen())) return;
      console.error('[MetaEditPlus] refresh error:', err);
      errorMsg = '문제 목록을 불러오지 못했습니다.';
      papers = [];
    } finally {
      if (mySess === sessionSeq) {
        loading = false;
        paintAll();
      }
    }
  }

  function pageScopeRequest() {
    if (pg.scopeKey === 'uncategorized') return { scope: 'uncategorized' };
    if (pg.scopeKey && pg.scopeKey.indexOf('col:') === 0) {
      const cid = Number(pg.scopeKey.slice(4));
      if (Number.isFinite(cid) && cid > 0) return { scope: 'collection', collection_id: cid };
    }
    return { scope: 'all' };
  }

  async function startScan(scopeOverride) {
    if (!canWrite() || scanning) return;
    scanning = true;
    pg.rulesDirty = false;
    stopUndoCountdown();
    lastApply = null;
    selected.clear();
    edited.clear();
    paintAll();

    try {
      const sc = scopeOverride
        ? scopeOverride
        : (limitIds && limitIds.length ? { scope: 'all' } : (pageAlive() ? pageScopeRequest() : targetScope()));
      const params = new URLSearchParams();
      params.set('scope', sc.scope);
      if (sc.collection_id) params.set('collection_id', String(sc.collection_id));

      const started = await getJson(`/scan?${params.toString()}`, { method: 'POST' });
      if (started && started.job) {
        status = Object.assign({}, status || {}, { job: started.job });
      }
      pollScan(started && started.job ? started.job.id : null);
    } catch (err) {
      console.error('[MetaEditPlus] scan error:', err);
      scanning = false;
      api.toast(`검사 시작 실패: ${err.message}`, 'error');
      paintAll();
    }
  }

  function pollScan(activeJobId) {
    stopPoll();
    const sess = sessionSeq;
    const tick = async () => {
      if (!pageAlive()) {
        if (sess !== sessionSeq || !hostRef || !api.inspector.isOpen()) { stopPoll(); scanning = false; return; }
      } else if (sess !== sessionSeq) { stopPoll(); scanning = false; syncPageGuards(); return; }
      await loadStatus();
      if (!pageAlive()) {
        if (sess !== sessionSeq || !hostRef || !api.inspector.isOpen()) { stopPoll(); scanning = false; return; }
      } else if (sess !== sessionSeq) { stopPoll(); scanning = false; syncPageGuards(); return; }
      const job = status && status.job;
      const matchedJob = (job && (!activeJobId || !job.id || job.id === activeJobId)) ? job : null;
      if (matchedJob && matchedJob.status === 'running') {
        paintAll();
        pollTimer = setTimeout(tick, 400);
        return;
      }
      scanning = false;
      stopPoll();
      await refreshAll();
      if (sess !== sessionSeq || (!anyUiOpen())) return;
      const failed = matchedJob && matchedJob.status === 'failed';
      if (failed) api.toast(`검사 실패: ${matchedJob.error || ''}`, 'error');
      else if (matchedJob && matchedJob.status === 'done') {
        const r = matchedJob.result || {};
        api.toast(`서지 진단을 마쳤습니다 (${r.issue_count || 0}건 발견).`, 'success');
      }
    };
    pollTimer = setTimeout(tick, 300);
  }

  function stopPoll() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  }

  // ── 선택 · 적용 ─────────────────────────────────────────────────────────────
  const RISK_PRIORITY = { safe: 0, check: 1, risky: 2 };

  function keyOf(pid, field, ruleId) {
    return `${pid}:${field}:${ruleId || ''}`;
  }

  function findIssue(pid, field, ruleId) {
    const p = papers.find(item => item.id === pid);
    if (!p) return null;
    return (p.issues || []).find(i => i.field === field && (i.rule_id || '') === (ruleId || '')) || null;
  }

  function deselectSiblingKeys(pid, field, keepKey, hostEl) {
    const prefix = `${pid}:${field}:`;
    for (const k of [...selected]) {
      if (k !== keepKey && k.startsWith(prefix)) selected.delete(k);
    }
    if (hostEl) {
      hostEl.querySelectorAll('.ax-metaeditplus-change-box').forEach(box => {
        const boxPid = parseInt(box.dataset.pid, 10);
        const boxKey = keyOf(boxPid, box.dataset.field, box.dataset.rule);
        if (boxPid === pid && box.dataset.field === field && boxKey !== keepKey) {
          box.checked = false;
          const row = box.closest('.ax-metaeditplus-change, .ax-mep-row');
          if (row) row.classList.remove('is-selected');
        }
      });
    }
  }

  function valueOf(pid, issue) {
    const key = keyOf(pid, issue.field, issue.rule_id);
    const manual = edited.get(key);
    return (manual !== undefined ? manual : (issue.after || '')).trim();
  }

  function isAutoSelectable(pid, issue) {
    const before = (issue.before || '').trim();
    const value = valueOf(pid, issue);
    if (value === before) return false;
    if (value !== '') return true;
    return before !== '' && (issue.risk !== 'risky' || edited.has(keyOf(pid, issue.field, issue.rule_id)));
  }

  function selectableGroups() {
    const byField = new Map();
    papers.forEach(p => (p.issues || []).forEach(i => {
      if (!isAutoSelectable(p.id, i)) return;
      const fieldKey = `${p.id}:${i.field}`;
      const candidateKey = keyOf(p.id, i.field, i.rule_id);
      const prio = RISK_PRIORITY[i.risk] ?? 9;
      const prev = byField.get(fieldKey);
      if (!prev || prio < prev.prio) {
        byField.set(fieldKey, { key: candidateKey, fieldKey, prio, keys: prev ? [...prev.keys, candidateKey] : [candidateKey] });
      } else {
        prev.keys.push(candidateKey);
      }
    }));
    return [...byField.values()];
  }

  function selectableKeys() {
    return selectableGroups().map(g => g.key);
  }

  function buildChanges() {
    const changes = [];
    papers.forEach(p => (p.issues || []).forEach(i => {
      if (!selected.has(keyOf(p.id, i.field, i.rule_id))) return;
      const before = (i.before || '').trim();
      const value = valueOf(p.id, i);
      if (value === before) return;
      changes.push({ paper_id: p.id, field: i.field, after: value });
    }));
    return changes;
  }

  async function applySelected() {
    if (!canWrite() || applying) return;
    const changes = buildChanges();
    if (!changes.length) {
      api.toast('적용할 항목을 선택해 주세요.', 'warning');
      return;
    }

    const sess = sessionSeq;
    applying = true;
    paintAll();

    try {
      const result = await getJson('/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ changes }),
      });

      if (result.updated_count > 0) {
        lastApply = {
          count: result.updated_count,
          canUndo: !!result.can_undo,
          failed: result.failed_count || 0,
        };
        api.toast(result.message || `서지정보 ${result.updated_count}편을 정돈했습니다.`, 'success');
        refreshShelf();
        const touched = [...new Set(changes.map(c => c.paper_id))];
        touched.forEach(pid => { try { api.paper.changed(pid); } catch (e) { /* 무시 */ } });
      } else {
        api.toast(result.message || '변경된 서지정보가 없습니다.', 'info');
      }

      applying = false;
      if (sess !== sessionSeq || (!anyUiOpen())) return;
      selected.clear();
      edited.clear();
      pg.historyData = null;
      await loadStatus();
      await loadIssues();
      if (sess !== sessionSeq || (!anyUiOpen())) return;
      paintAll();
      if (lastApply && lastApply.canUndo) startUndoCountdown();
    } catch (err) {
      console.error('[MetaEditPlus] apply error:', err);
      api.toast(`정돈 실패: ${err.message}`, 'error');
      applying = false;
      paintAll();
    }
  }

  async function undoLast() {
    if (!canWrite() || applying) return;
    applying = true;
    paintAll();
    try {
      const result = await getJson('/undo', { method: 'POST' });
      if (result.restored_count > 0) {
        api.toast(result.message || `서지정보 ${result.restored_count}편을 되돌렸습니다.`, 'success');
        refreshShelf();
      } else {
        api.toast(result.message || '되돌릴 적용 기록이 없습니다.', 'info');
      }
      stopUndoCountdown();
      lastApply = null;
      pg.historyData = null;
      applying = false;
      await refreshAll();
    } catch (err) {
      console.error('[MetaEditPlus] undo error:', err);
      api.toast(`복원 실패: ${err.message}`, 'error');
      applying = false;
      paintAll();
    }
  }

  // ── 되돌리기 카운트다운 ─────────────────────────────────────────────────────
  function stopUndoCountdown() {
    if (undoTimer) clearInterval(undoTimer);
    undoTimer = null;
    undoLeft = 0;
  }

  function startUndoCountdown() {
    stopUndoCountdown();
    if (!lastApply || !lastApply.canUndo || undoSeconds <= 0) return;
    undoLeft = undoSeconds;
    undoTimer = setInterval(() => {
      undoLeft -= 1;
      if (undoLeft <= 0) {
        stopUndoCountdown();
        lastApply = null;
      }
      paintAll();
    }, 1000);
  }

  // ── 그리기: 조각 ────────────────────────────────────────────────────────────
  function progressHtml() {
    const job = status && status.job;
    if (!scanning || !job || job.status !== 'running') return '';
    const total = job.total || 0;
    const cur = Math.min(job.current || 0, total);
    const pct = total ? Math.round((cur / total) * 100) : 0;
    return `<div class="ax-metaeditplus-progress">
        <div class="ax-metaeditplus-progress-bar"><span style="width:${pct}%"></span></div>
        <div class="ax-metaeditplus-progress-text">${total ? `${cur} / ${total}편` : '준비 중'} · ${esc(job.message || '')}</div>
      </div>`;
  }

  function scopeLabelOf(scopeKey) {
    const hit = SCOPES.find(([k]) => k === scopeKey);
    return hit ? hit[1] : '전체';
  }

  function scopeText() {
    if (limitIds && limitIds.length) return `선택 ${limitIds.length}편`;
    return scopeLabelOf(targetScope().scope);
  }

  function headerBarHtml() {
    const hasSnapshot = !!(status && status.has_snapshot);
    const actions = hasSnapshot ? `
      <div class="ax-metaeditplus-head-actions">
        <button type="button" class="ax-metaeditplus-icon-btn" data-ax-mep-history="1" data-tooltip="적용 이력" aria-label="적용 이력">${api.icon('history', 14)}</button>
        <button type="button" class="ax-metaeditplus-icon-btn" data-ax-mep-export="1" data-addon-export-action="1" data-tooltip="CSV 내보내기" aria-label="CSV 내보내기">${api.icon('download', 14)}</button>
        <button type="button" class="ax-metaeditplus-icon-btn" id="axMetaEditPlusScanBtn" data-addon-write-action="1" data-tooltip="다시 검사" aria-label="다시 검사" ${scanning ? 'disabled' : ''}>${api.icon('refresh-cw', 14)}</button>
      </div>` : '';

    if (!hasSnapshot) {
      return `<div class="ax-metaeditplus-summary">
          <div class="ax-metaeditplus-summary-left">
            <span class="ax-metaeditplus-badge empty">미검사</span>
            <span class="ax-metaeditplus-scope">${esc(scopeText())}</span>
          </div>
        </div>`;
    }

    const s = status.summary || {};
    const snapScopeLabel = scopeLabelOf(s.scope || 'all');
    if (limitIds && limitIds.length) {
      let issueCount = 0;
      papers.forEach(p => { issueCount += (p.issues || []).length; });
      const partialNotice = (s.scope && s.scope !== 'all')
        ? `<div class="ax-metaeditplus-notice is-caution">${api.icon('triangle-alert', 13)}
            <span>일부 범위(${esc(snapScopeLabel)})만 검사된 상태입니다.</span>
            <button type="button" class="btn btn-secondary btn-sm" data-ax-mep-scan="1" data-addon-write-action="1">전체 검사</button>
          </div>`
        : '';
      return `<div class="ax-metaeditplus-summary">
          <div class="ax-metaeditplus-summary-left">
            <span class="ax-metaeditplus-badge ${issueCount ? '' : 'empty'}">${issueCount}건 · ${papers.length}편</span>
            <span class="ax-metaeditplus-scope">선택 ${limitIds.length}편</span>
          </div>
          ${actions}
        </div>
        ${partialNotice}`;
    }

    return `<div class="ax-metaeditplus-summary">
        <div class="ax-metaeditplus-summary-left">
          <span class="ax-metaeditplus-badge ${s.issue_count ? '' : 'empty'}">${s.issue_count || 0}건 · ${s.affected_papers || 0}편</span>
          <span class="ax-metaeditplus-scope">${esc(snapScopeLabel)} ${s.total_papers || 0}편</span>
        </div>
        ${actions}
      </div>
      ${s.truncated ? `<div class="ax-metaeditplus-notice">${api.icon('triangle-alert', 13)}<span>결과가 많아 상위 항목만 표시합니다.</span></div>` : ''}`;
  }

  function staleHtml() {
    if (!status || !status.has_snapshot || !status.stale) return '';
    return `<div class="ax-metaeditplus-notice is-caution">${api.icon('refresh-cw', 13)}
        <span>검사 이후 서재가 변경되었습니다.</span>
        <button type="button" class="btn btn-secondary btn-sm" data-ax-mep-scan="1" data-addon-write-action="1">다시 검사</button>
      </div>`;
  }

  function filterHtml() {
    if (!status || !status.has_snapshot) return '';
    const ruleOpts = [['', '규칙 전체']].concat(rules.map(r => [r.id, r.label]));
    const opts = (list, cur) => list.map(([v, l]) =>
      `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('');

    return `<div class="ax-metaeditplus-filters">
        <select class="settings-select" id="axMepFilterRule" aria-label="규칙">${opts(ruleOpts, filterRule)}</select>
        <select class="settings-select" id="axMepFilterRisk" aria-label="위험도">${opts(RISKS, filterRisk)}</select>
      </div>`;
  }

  function resultHtml() {
    if (!lastApply) return '';
    const secs = undoLeft > 0 ? ` (${undoLeft}초)` : '';
    const undoBtn = lastApply.canUndo
      ? `<button type="button" class="btn btn-secondary btn-sm" data-ax-mep-undo="1" data-addon-write-action="1" ${applying ? 'disabled' : ''}>${api.icon('rotate-ccw', 13)}<span>되돌리기${secs}</span></button>`
      : '';
    const failNote = lastApply.failed
      ? `<span class="ax-metaeditplus-result-fail">${lastApply.failed}편 실패</span>` : '';
    return `<div class="ax-metaeditplus-result">
        <span class="ax-metaeditplus-result-text">${lastApply.count}편 적용됨${failNote}</span>
        ${undoBtn}
      </div>`;
  }

  /** 적용 이력 패널 */
  async function showHistory() {
    const sess = sessionSeq;
    let data = { items: [], count: 0, latest_id: null };
    try {
      data = await getJson('/history?limit=20');
    } catch (err) {
      api.toast(`이력 불러오기 실패: ${err.message}`, 'error');
      return;
    }
    if (sess !== sessionSeq || !hostRef || !panelHandle || !api.inspector.isOpen()) return;

    const rows = (data.items || []).map(item => `
        <div class="ax-metaeditplus-history-row">
          <div class="ax-metaeditplus-history-main">
            <span class="ax-metaeditplus-history-time">${esc(item.applied_at || '')}</span>
            <span class="ax-metaeditplus-history-count">${item.paper_count}편 · ${item.change_count}건</span>
          </div>
          <div class="ax-metaeditplus-history-foot">
            <span class="ax-metaeditplus-history-fields">${esc((item.fields || []).map(f => FIELD_LABEL[f] || f).join(', '))}</span>
            ${item.can_undo ? `<button type="button" class="btn btn-secondary btn-sm" data-ax-mep-undo="1" data-addon-write-action="1" ${applying ? 'disabled' : ''}>${api.icon('rotate-ccw', 13)}<span>되돌리기</span></button>` : ''}
          </div>
        </div>`).join('');

    const body = data.items && data.items.length
      ? rows
      : '<div class="ax-metaeditplus-empty-state"><div class="ax-metaeditplus-empty-desc">아직 적용 기록이 없습니다.</div></div>';

    hostRef.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-metaeditplus ax-metaeditplus-panel">
        <div class="ax-metaeditplus-summary">
          <div class="ax-metaeditplus-summary-left">
            <span class="ax-metaeditplus-badge">${data.count || 0}묶음</span>
            <span class="ax-metaeditplus-scope">최근 적용 이력</span>
          </div>
        </div>
        <div class="ax-metaeditplus-list">${body}</div>
      </div>`;

    const undoBtn = hostRef.querySelector('[data-ax-mep-undo]');
    if (undoBtn) undoBtn.addEventListener('click', () => undoLast());

    if (typeof panelHandle.setOnBack === 'function') {
      panelHandle.setOnBack(onHistoryBack, '목록으로');
    }
    panelHandle.setFooter([
      { label: '닫기', onClick: () => panelHandle.close() },
    ]);
  }

  async function exportCsv() {
    if (!canExport()) return;
    try {
      const res = await api.fetch('/report.csv');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'metaeditplus-report.csv';
      a.style.display = 'none';
      a.addEventListener('click', (e) => e.stopPropagation());
      (hostRef || pg.el || document.body).appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (err) {
      api.toast(`내보내기 실패: ${err.message}`, 'error');
    }
  }

  function riskBadge(risk) {
    return `<span class="ax-metaeditplus-risk is-${esc(risk)}">${esc(RISK_LABEL[risk] || risk)}</span>`;
  }

  function issueRow(pid, issue) {
    const ruleId = issue.rule_id || '';
    const key = keyOf(pid, issue.field, ruleId);
    const checked = selected.has(key);
    const manual = edited.get(key);
    const locked = issue.risk === 'risky' || !issue.after;
    const label = FIELD_LABEL[issue.field] || issue.field;
    const shown = manual !== undefined ? manual : (issue.after || '');
    const placeholder = (issue.risk === 'risky' && !issue.after)
      ? '직접 입력 (비워 두고 선택 시 삭제)'
      : (!issue.after ? '(비우기)' : '');

    const editor = `<input type="text" class="ax-metaeditplus-change-input"
          data-pid="${pid}" data-field="${esc(issue.field)}" data-rule="${esc(ruleId)}"
          value="${esc(shown)}" placeholder="${esc(placeholder)}"
          aria-label="${esc(label)} 새 값">`;

    return `<div class="ax-metaeditplus-change ${checked ? 'is-selected' : ''} ${locked ? 'is-locked' : ''}">
        <label class="ax-metaeditplus-change-check">
          <input type="checkbox" class="ax-metaeditplus-change-box"
            data-pid="${pid}" data-field="${esc(issue.field)}" data-rule="${esc(ruleId)}"
            ${checked ? 'checked' : ''}>
        </label>
        <div class="ax-metaeditplus-change-body">
          <div class="ax-metaeditplus-change-meta">
            <span class="ax-metaeditplus-change-field">${esc(label)}</span>
            ${issue.reason ? `<span class="ax-metaeditplus-change-reason">${esc(issue.reason)}</span>` : '<span class="ax-metaeditplus-change-reason"></span>'}
            ${riskBadge(issue.risk)}
          </div>
          <div class="ax-metaeditplus-change-diff">
            <span class="ax-metaeditplus-change-before">${esc(issue.before || '(비어 있음)')}</span>
            <span class="ax-metaeditplus-change-arrow">→</span>
            ${editor}
          </div>
        </div>
      </div>`;
  }

  function paperHtml(p) {
    const metaParts = [];
    if (p.authors) metaParts.push(`<span class="ax-metaeditplus-author">${esc(p.authors)}</span>`);
    if (p.year) metaParts.push(`<span class="ax-metaeditplus-year">${esc(p.year)}</span>`);
    const rows = (p.issues || []).map(i => issueRow(p.id, i)).join('');
    return `<div class="ax-metaeditplus-item">
        <button type="button" class="ax-metaeditplus-item-head" data-ax-mep-paper="${p.id}">
          <span class="ax-metaeditplus-item-title">${esc(p.title)}</span>
          ${metaParts.length ? `<span class="ax-metaeditplus-item-sub">${metaParts.join(' · ')}</span>` : ''}
        </button>
        <div class="ax-metaeditplus-diff-box">${rows}</div>
      </div>`;
  }

  function emptyTitle() {
    if (filterRule || filterRisk) return '조건에 맞는 항목이 없습니다';
    if (limitIds && limitIds.length) return '정돈할 항목이 없습니다';
    return '정돈할 서지가 없습니다';
  }

  function emptyDesc() {
    if (filterRule || filterRisk) return '필터를 전체로 바꾸어 확인해 보세요.';
    if (limitIds && limitIds.length) return '선택한 논문의 서지정보가 깨끗합니다.';
    return '서재의 서지정보가 모두 정돈되어 있습니다.';
  }

  function updateWorkFooter() {
    const handle = panelHandle;
    if (!handle) return;
    const hasSnapshot = !!(status && status.has_snapshot);
    const selectedCount = selected.size;
    const footer = [];
    if (canWrite()) {
      if (papers.length > 0) {
        footer.push({
          label: applying ? '적용 중…' : `${selectedCount}건 적용`,
          kind: 'primary',
          align: 'left',
          disabled: applying || selectedCount === 0,
          onClick: () => applySelected(),
        });
      } else {
        footer.push({
          label: scanning ? '검사 중…' : (hasSnapshot ? '다시 검사' : '검사 시작'),
          kind: 'primary',
          align: 'left',
          disabled: scanning,
          onClick: () => startScan(),
        });
      }
    }
    footer.push({ label: '닫기', onClick: () => handle.close() });
    handle.setFooter(footer);
  }

  function paint() {
    const host = hostRef;
    const handle = panelHandle;
    if (!host || !handle) return;
    if (typeof handle.setOnBack === 'function') handle.setOnBack(null);

    if (loading) {
      host.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-metaeditplus ax-metaeditplus-panel">
          <div class="ax-metaeditplus-loading">불러오는 중…</div>
        </div>`;
      handle.setFooter([{ label: '닫기', onClick: () => handle.close() }]);
      return;
    }

    if (errorMsg) {
      host.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-metaeditplus ax-metaeditplus-panel">
          <div class="ax-metaeditplus-notice is-caution">${api.icon('triangle-alert', 14)}
            <span>${esc(errorMsg)}</span>
            <button type="button" class="btn btn-secondary btn-sm" data-ax-mep-retry="1">다시 시도</button>
          </div>
        </div>`;
      bind(host);
      handle.setFooter([{ label: '닫기', onClick: () => handle.close() }]);
      return;
    }

    const groups = selectableGroups();
    const keys = groups.map(g => g.key);
    const selectedCount = selected.size;
    const allChecked = groups.length > 0 && groups.every(g => g.keys.some(k => selected.has(k)));
    const hasSnapshot = !!(status && status.has_snapshot);

    let listHtml;
    if (!hasSnapshot) {
      listHtml = `<div class="ax-metaeditplus-empty-state">
          <div class="ax-metaeditplus-empty-icon">${api.icon('search', 28)}</div>
          <div class="ax-metaeditplus-empty-title">아직 검사하지 않았습니다</div>
          <div class="ax-metaeditplus-empty-desc">규칙으로 서지정보를 진단해 흐트러진 항목을 찾습니다.</div>
        </div>`;
    } else if (papers.length === 0) {
      listHtml = `<div class="ax-metaeditplus-empty-state">
          <div class="ax-metaeditplus-empty-icon">${api.icon('circle-check', 28)}</div>
          <div class="ax-metaeditplus-empty-title">${emptyTitle()}</div>
          <div class="ax-metaeditplus-empty-desc">${emptyDesc()}</div>
        </div>`;
    } else {
      listHtml = papers.map(paperHtml).join('');
    }

    host.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-metaeditplus ax-metaeditplus-panel">
        ${headerBarHtml()}
        ${progressHtml()}
        ${staleHtml()}
        ${resultHtml()}
        ${filterHtml()}

        ${hasSnapshot && papers.length > 0 ? `
          <div class="ax-metaeditplus-toolbar">
            <label class="ax-metaeditplus-select-all">
              <input type="checkbox" id="axMetaEditPlusSelectAll" ${allChecked ? 'checked' : ''}>
              <span>전체 선택 (${selectedCount}/${keys.length})</span>
            </label>
          </div>` : ''}

        <div class="ax-metaeditplus-list">${listHtml}</div>
      </div>`;

    bind(host);
    updateWorkFooter();
  }

  function bind(host) {
    host.querySelectorAll('[data-ax-mep-retry]').forEach(b =>
      b.addEventListener('click', () => refreshAll()));

    host.querySelectorAll('[data-ax-mep-scan]').forEach(b =>
      b.addEventListener('click', () => startScan()));

    host.querySelectorAll('[data-ax-mep-paper]').forEach(b =>
      b.addEventListener('click', () => {
        const pid = Number(b.dataset.axMepPaper);
        if (pid) focusPaperInShelf(pid);
      }));

    const undoBtn = host.querySelector('[data-ax-mep-undo]');
    if (undoBtn) undoBtn.addEventListener('click', () => undoLast());

    const exportBtn = host.querySelector('[data-ax-mep-export]');
    if (exportBtn) exportBtn.addEventListener('click', () => exportCsv());

    const historyBtn = host.querySelector('[data-ax-mep-history]');
    if (historyBtn) historyBtn.addEventListener('click', () => showHistory());

    const scanBtn = host.querySelector('#axMetaEditPlusScanBtn');
    if (scanBtn) scanBtn.addEventListener('click', () => startScan());

    const selectAll = host.querySelector('#axMetaEditPlusSelectAll');
    if (selectAll) {
      selectAll.addEventListener('change', (e) => {
        selected.clear();
        if (e.target.checked) selectableKeys().forEach(k => selected.add(k));
        paint();
      });
    }

    host.querySelectorAll('.ax-metaeditplus-change-box').forEach(box => {
      box.addEventListener('change', (e) => {
        const pid = parseInt(e.target.dataset.pid, 10);
        const field = e.target.dataset.field;
        const ruleId = e.target.dataset.rule;
        const key = keyOf(pid, field, ruleId);
        if (e.target.checked) {
          deselectSiblingKeys(pid, field, key, null);
          selected.add(key);
        } else {
          selected.delete(key);
        }
        paint();
      });
    });

    host.querySelectorAll('.ax-metaeditplus-change-input').forEach(input => {
      input.addEventListener('input', (e) => {
        const pid = parseInt(e.target.dataset.pid, 10);
        const field = e.target.dataset.field;
        const ruleId = e.target.dataset.rule;
        const key = keyOf(pid, field, ruleId);
        edited.set(key, e.target.value);
        const issue = findIssue(pid, field, ruleId);
        const before = ((issue && issue.before) || '').trim();
        const val = e.target.value.trim();
        let wantSelected;
        if (val === before) wantSelected = false;
        else if (val !== '') wantSelected = true;
        else wantSelected = before !== '' && (!issue || issue.risk !== 'risky' || (issue.after || '').trim() !== '');
        if (wantSelected) {
          deselectSiblingKeys(pid, field, key, host);
          selected.add(key);
        } else {
          selected.delete(key);
        }
        const row = e.target.closest('.ax-metaeditplus-change');
        if (row) row.classList.toggle('is-selected', selected.has(key));
        const box = row && row.querySelector('.ax-metaeditplus-change-box');
        if (box) box.checked = selected.has(key);
        syncFooterCount();
      });
    });

    const ruleSel = host.querySelector('#axMepFilterRule');
    if (ruleSel) ruleSel.addEventListener('change', async () => {
      filterRule = ruleSel.value;
      edited.clear();
      await loadIssues();
      paint();
    });

    const riskSel = host.querySelector('#axMepFilterRisk');
    if (riskSel) riskSel.addEventListener('change', async () => {
      filterRisk = riskSel.value;
      edited.clear();
      await loadIssues();
      paint();
    });
  }

  function syncFooterCount() {
    if (!panelHandle || !hostRef || !papers.length) return;
    updateWorkFooter();
    const counter = hostRef.querySelector('.ax-metaeditplus-select-all > span');
    if (counter) {
      counter.textContent = `전체 선택 (${selected.size}/${selectableKeys().length})`;
    }
  }

  // ── 설정 패널 (모범 5원칙 적용) ──────────────────────────────────────────────
  function renderSettings(el, panel) {
    let isResetting = false;
    const pendingTimers = new Set();
    const clearPendingTimers = () => {
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
    };

    const undoBadgeLabel = (sec) => (sec <= 0 ? '숨김' : `${sec}초`);

    const scopeRows = SCOPES.map(([key, label]) => `
        <button type="button" class="btn-segment ${defaultScope === key ? 'active' : ''}" data-ax-mep-scope="${key}">${esc(label)}</button>`).join('');

    const ruleRows = rules.length
      ? rules.map(r => `
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title"><span>${esc(r.label)}</span>
                <span class="settings-row-info" tabindex="0" role="img" aria-label="${esc(r.label)} 설명" data-tooltip="${esc(r.description)}${r.default_enabled === false ? '&#10;&#10;기본 꺼짐 — 통권제 학술지에서 오탐이 있을 수 있어 필요할 때만 켭니다.' : ''}">${api.icon('info', 13)}</span>
                ${r.default_enabled === false ? '<span class="ax-metaeditplus-rule-off">기본 꺼짐</span>' : ''}</span>
            </div>
            <div class="settings-row-control ax-metaeditplus-switch-cell">
              <button type="button" class="pd-switch ${r.enabled ? 'is-on' : ''}" role="switch"
                aria-checked="${r.enabled}" aria-label="${esc(r.label)} 켜기" data-ax-mep-rule="${esc(r.id)}">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>`).join('')
      : '<div class="ax-metaeditplus-foot">규칙을 불러오지 못했습니다.</div>';

    el.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-metaeditplus ax-metaeditplus-settings">
        <div class="settings-rows-group">
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title"><span>기본 범위</span>
                <span class="settings-row-info" tabindex="0" role="img" aria-label="기본 범위 설명"
                  data-tooltip="정보 창을 열 때 처음 검사할 범위입니다.&#10;'현재 컬렉션'은 서가에서 컬렉션을 보고 있을 때만 적용됩니다.">${api.icon('info', 13)}</span></span>
            </div>
            <div class="settings-row-control">
              <div class="settings-segment-group">${scopeRows}</div>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title"><label for="axMepUndoSeconds">되돌리기 표시</label>
                <span class="settings-row-info" tabindex="0" role="img" aria-label="되돌리기 표시 설명"
                  data-tooltip="적용 직후 [되돌리기] 단추를 보여 주는 시간입니다.&#10;숨겨도 [적용 이력]에서 언제든 마지막 적용을 되돌릴 수 있습니다.">${api.icon('info', 13)}</span></span>
            </div>
            <div class="settings-row-control ax-metaeditplus-slider-cell">
              <input type="range" id="axMepUndoSeconds" class="ax-metaeditplus-range" min="0" max="30" step="2" value="${undoSeconds}">
              <span class="ax-metaeditplus-slider-badge" id="axMepUndoBadge">${undoBadgeLabel(undoSeconds)}</span>
            </div>
          </div>
        </div>

        <div class="settings-row-divider"></div>
        <div class="ax-metaeditplus-settings-sub">검사 규칙</div>
        <div class="settings-rows-group">${ruleRows}</div>
      </div>`;

    el.querySelectorAll('[data-ax-mep-scope]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (isResetting) return;
        const next = btn.dataset.axMepScope;
        if (next === defaultScope) return;
        const prev = defaultScope;
        defaultScope = next;
        el.querySelectorAll('[data-ax-mep-scope]').forEach(x => x.classList.toggle('active', x === btn));
        try {
          await api.settings.set({ default_scope: next });
        } catch (err) {
          defaultScope = prev;
          el.querySelectorAll('[data-ax-mep-scope]').forEach(x => x.classList.toggle('active', x.dataset.axMepScope === prev));
          api.toast(`설정 저장 실패: ${err.message}`, 'error');
        }
      });
    });

    el.querySelectorAll('[data-ax-mep-rule]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (isResetting || btn.classList.contains('is-pending')) return;
        const ruleId = btn.dataset.axMepRule;
        const on = !btn.classList.contains('is-on');
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-checked', String(on));
        btn.classList.add('is-pending');
        try {
          await api.settings.set({ [`rule.${ruleId}.enabled`]: on ? '1' : '0' });
          const hit = rules.find(r => r.id === ruleId);
          if (hit) hit.enabled = on;
          if (pageAlive()) {
            pg.rulesDirty = true;
            paintPage();
          }
        } catch (err) {
          btn.classList.toggle('is-on', !on);
          btn.setAttribute('aria-checked', String(!on));
          api.toast(`설정 저장 실패: ${err.message}`, 'error');
        } finally {
          btn.classList.remove('is-pending');
        }
      });
    });

    const slider = el.querySelector('#axMepUndoSeconds');
    const badge = el.querySelector('#axMepUndoBadge');
    let sliderTimer = null;
    if (slider) {
      slider.addEventListener('input', () => {
        if (isResetting) return;
        const next = Math.max(0, Math.min(30, Number(slider.value) || 0));
        undoSeconds = next;
        if (badge) badge.textContent = undoBadgeLabel(next);
        if (sliderTimer) {
          clearTimeout(sliderTimer);
          pendingTimers.delete(sliderTimer);
        }
        sliderTimer = setTimeout(async () => {
          pendingTimers.delete(sliderTimer);
          sliderTimer = null;
          if (isResetting) return;
          try {
            await api.settings.set({ undo_seconds: String(next) });
          } catch (err) {
            api.toast(`설정 저장 실패: ${err.message}`, 'error');
          }
        }, 350);
        pendingTimers.add(sliderTimer);
      });
    }

    async function resetDefaults() {
      if (isResetting) return;
      isResetting = true;
      clearPendingTimers();
      defaultScope = DEFAULT_SCOPE;
      undoSeconds = DEFAULT_UNDO_SECONDS;
      const patch = {
        default_scope: DEFAULT_SCOPE,
        undo_seconds: String(DEFAULT_UNDO_SECONDS),
      };
      rules.forEach(r => {
        const defOn = r.default_enabled !== false;
        r.enabled = defOn;
        patch[`rule.${r.id}.enabled`] = defOn ? '1' : '0';
      });
      el.querySelectorAll('[data-ax-mep-scope]').forEach(x => x.classList.toggle('active', x.dataset.axMepScope === DEFAULT_SCOPE));
      if (slider) slider.value = String(DEFAULT_UNDO_SECONDS);
      if (badge) badge.textContent = undoBadgeLabel(DEFAULT_UNDO_SECONDS);
      el.querySelectorAll('[data-ax-mep-rule]').forEach(btn => {
        const hit = rules.find(r => r.id === btn.dataset.axMepRule);
        const on = hit ? hit.enabled : true;
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-checked', String(on));
      });
      try {
        await api.settings.set(patch);
        api.toast('기본값으로 복원했습니다.', 'info');
        if (pageAlive()) {
          pg.rulesDirty = true;
          paintPage();
        }
      } catch (err) {
        api.toast(`복원 실패: ${err.message}`, 'error');
      } finally {
        isResetting = false;
      }
    }

    panel.setFooter([
      { label: '기본값 복원', align: 'left', onClick: resetDefaults },
      { label: '닫기', onClick: () => panel.close() },
    ]);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 문서형 워크스페이스 탭 (layout: "document", launch_mode: "tab")
  // ══════════════════════════════════════════════════════════════════════════

  function pageScopeLabel() {
    if (pg.scopeKey === 'uncategorized') return '미분류';
    if (pg.scopeKey && pg.scopeKey.indexOf('col:') === 0 && api.collections && typeof api.collections.list === 'function') {
      const cid = Number(pg.scopeKey.slice(4));
      const found = (api.collections.list() || []).find(c => Number(c.id) === cid);
      if (found) return found.name;
    }
    return '전체 서재';
  }

  function updatePageTabMeta() {
    if (!pageAlive() || typeof pg.ctx.setTitle !== 'function') return;
    if (pg.tab === 'history') {
      pg.ctx.setTitle('서지정보 수정 플러스', '적용 이력');
      return;
    }
    pg.ctx.setTitle('서지정보 수정 플러스', pg.scopeKey === 'all' ? '' : pageScopeLabel());
  }

  function populatePageScopeSelect(sel) {
    if (!sel) return;
    const base = [
      { value: 'all', label: '전체 서재', icon: 'library', depth: 0 },
      { value: 'uncategorized', label: '미분류', icon: 'bookmark-off', depth: 0 },
    ];
    if (api.collections && typeof api.collections.buildEntries === 'function' && typeof api.collections.enhanceSelect === 'function') {
      const colEntries = api.collections.buildEntries(null, { valuePrefix: 'col:' });
      const entries = colEntries.length ? [...base, { type: 'divider' }, ...colEntries] : base;
      api.collections.enhanceSelect(sel, entries, {
        value: pg.scopeKey || 'all',
        variant: 'dock',
        ariaLabel: '서지 진단 범위',
        placeholder: '전체 서재',
      });
      return;
    }
    sel.innerHTML = '<option value="all">전체 서재</option><option value="uncategorized">미분류</option>';
    sel.value = pg.scopeKey || 'all';
  }

  function buildPageDockBar() {
    const slot = pg.ctx && pg.ctx.toolbarEl;
    if (!slot) return;
    const hasSnap = !!(status && status.has_snapshot);
    slot.innerHTML = `
      <div class="ax-mep-dock">
        <select class="ax-mep-dock-select" data-ax-mep-pg-scope="1" aria-label="서지 진단 범위"></select>
        <div class="ax-mep-dock-seg" role="tablist" aria-label="서지정보 수정 플러스 보기">
          <button type="button" class="ax-mep-dock-seg-btn ${pg.tab === 'issues' ? 'is-active' : ''}" role="tab" aria-selected="${pg.tab === 'issues' ? 'true' : 'false'}" data-ax-mep-pg-tab="issues">${api.icon('list', 13)}<span>진단 목록</span></button>
          <button type="button" class="ax-mep-dock-seg-btn ${pg.tab === 'history' ? 'is-active' : ''}" role="tab" aria-selected="${pg.tab === 'history' ? 'true' : 'false'}" data-ax-mep-pg-tab="history">${api.icon('history', 13)}<span>적용 이력</span></button>
        </div>
        <button type="button" class="ax-mep-dock-btn" data-ax-mep-pg-export="1" data-addon-export-action="1" aria-label="CSV 내보내기" data-tooltip="진단 결과 CSV 내보내기" ${hasSnap ? '' : 'disabled'}>${api.icon('download', 14)}</button>
        <button type="button" class="ax-mep-dock-btn ${scanning ? 'is-spinning' : ''}" data-ax-mep-pg-scan="1" data-addon-write-action="1" aria-label="다시 검사" data-tooltip="선택 범위 서지 다시 검사" ${scanning || applying ? 'disabled' : ''}>${api.icon('refresh-cw', 14)}</button>
      </div>`;

    pg.scopeSelectEl = slot.querySelector('[data-ax-mep-pg-scope]');
    pg.exportBtnEl = slot.querySelector('[data-ax-mep-pg-export]');
    pg.scanBtnEl = slot.querySelector('[data-ax-mep-pg-scan]');
    populatePageScopeSelect(pg.scopeSelectEl);

    if (pg.scopeSelectEl) {
      pg.scopeSelectEl.addEventListener('change', () => {
        pg.scopeKey = pg.scopeSelectEl.value || 'all';
        pg.tab = 'issues';
        pg.limit = 200;
        syncDockTabButtons();
        updatePageTabMeta();
        if (canWrite()) startScan(pageScopeRequest());
        else refreshAll();
      });
    }

    slot.querySelectorAll('[data-ax-mep-pg-tab]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const next = btn.dataset.axMepPgTab;
        if (!next || next === pg.tab) return;
        pg.tab = next;
        syncDockTabButtons();
        updatePageTabMeta();
        if (pg.tab === 'history') {
          await loadPageHistory();
        }
        paintPage();
      });
    });

    if (pg.exportBtnEl) {
      pg.exportBtnEl.addEventListener('click', () => exportCsv());
    }
    if (pg.scanBtnEl) {
      pg.scanBtnEl.addEventListener('click', () => startScan(pageScopeRequest()));
    }
  }

  function syncDockTabButtons() {
    const slot = pg.ctx && pg.ctx.toolbarEl;
    if (!slot) return;
    slot.querySelectorAll('[data-ax-mep-pg-tab]').forEach((btn) => {
      const on = btn.dataset.axMepPgTab === pg.tab;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  async function loadPageHistory() {
    const sess = sessionSeq;
    pg.historyLoading = true;
    if (pageAlive()) paintPage();
    try {
      const data = await getJson('/history?limit=30');
      if (sess !== sessionSeq || !pageAlive()) return;
      pg.historyData = data;
    } catch (err) {
      if (sess !== sessionSeq || !pageAlive()) return;
      api.toast(`이력 불러오기 실패: ${err.message}`, 'error');
      pg.historyData = { items: [], count: 0, latest_id: null };
    } finally {
      if (sess === sessionSeq) {
        pg.historyLoading = false;
        if (pageAlive()) paintPage();
      }
    }
  }

  function formatScanTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    return d.toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function filteredPagePapers() {
    const q = (pg.query || '').trim().toLowerCase();
    if (!q) return papers;
    const out = [];
    papers.forEach((p) => {
      const headHit = String(p.title || '').toLowerCase().indexOf(q) >= 0
        || String(p.authors || '').toLowerCase().indexOf(q) >= 0
        || String(p.year || '').toLowerCase().indexOf(q) >= 0;
      if (headHit) {
        out.push(p);
        return;
      }
      const matchedIssues = (p.issues || []).filter((i) => {
        const fl = (FIELD_LABEL[i.field] || i.field || '').toLowerCase();
        return fl.indexOf(q) >= 0
          || String(i.before || '').toLowerCase().indexOf(q) >= 0
          || String(i.after || '').toLowerCase().indexOf(q) >= 0
          || String(i.reason || '').toLowerCase().indexOf(q) >= 0;
      });
      if (matchedIssues.length) {
        out.push(Object.assign({}, p, { issues: matchedIssues }));
      }
    });
    return out;
  }

  function selectAllSafeKeys() {
    const groups = selectableGroups();
    let added = 0;
    groups.forEach((g) => {
      const parts = g.key.split(':');
      const pid = Number(parts[0]);
      const field = parts[1];
      const ruleId = parts.slice(2).join(':');
      const issue = findIssue(pid, field, ruleId);
      if (issue && issue.risk === 'safe') {
        deselectSiblingKeys(pid, field, g.key, null);
        selected.add(g.key);
        added++;
      }
    });
    if (!added) api.toast('바로 고칠 수 있는 항목이 없습니다.', 'info');
    paintAll();
  }

  function pageIssueRowHtml(pid, issue) {
    const ruleId = issue.rule_id || '';
    const key = keyOf(pid, issue.field, ruleId);
    const checked = selected.has(key);
    const manual = edited.get(key);
    const locked = issue.risk === 'risky' || !issue.after;
    const label = FIELD_LABEL[issue.field] || issue.field;
    const shown = manual !== undefined ? manual : (issue.after || '');
    const placeholder = (issue.risk === 'risky' && !issue.after)
      ? '직접 입력 (비워 두고 선택 시 삭제)'
      : (!issue.after ? '(비우기)' : '');
    const beforeEmpty = !issue.before;

    // 안전한 항목은 초록 배지 남발을 빼고, 확인 필요·직접 입력만 조용한 텍스트 시그널로 표기
    const riskNote = (issue.risk === 'check' || issue.risk === 'risky')
      ? `<span class="ax-mep-risk-note is-${esc(issue.risk)}">${esc(RISK_LABEL[issue.risk])}</span>`
      : '';
    const subHtml = (riskNote || issue.reason)
      ? `<div class="ax-mep-row-sub">${riskNote}${issue.reason ? `<span>${esc(issue.reason)}</span>` : ''}</div>`
      : '';

    return `<div class="ax-mep-row ${checked ? 'is-selected' : ''} ${locked ? 'is-locked' : ''}">
        <label class="ax-metaeditplus-change-check">
          <input type="checkbox" class="ax-metaeditplus-change-box"
            data-pid="${pid}" data-field="${esc(issue.field)}" data-rule="${esc(ruleId)}"
            ${checked ? 'checked' : ''}>
        </label>
        <span class="ax-mep-row-field">${esc(label)}</span>
        <div class="ax-mep-row-before ${beforeEmpty ? 'is-empty' : ''}">${esc(issue.before || '(비어 있음)')}</div>
        <span class="ax-mep-row-arrow" aria-hidden="true">→</span>
        <div class="ax-mep-row-after">
          <input type="text" class="ax-metaeditplus-change-input"
            data-pid="${pid}" data-field="${esc(issue.field)}" data-rule="${esc(ruleId)}"
            value="${esc(shown)}" placeholder="${esc(placeholder)}"
            aria-label="${esc(label)} 새 값">
        </div>
        ${subHtml}
      </div>`;
  }

  function pagePaperCardHtml(p) {
    const metaParts = [];
    if (p.authors) metaParts.push(`<span class="ax-metaeditplus-author">${esc(p.authors)}</span>`);
    if (p.year) metaParts.push(`<span class="ax-metaeditplus-year">${esc(p.year)}</span>`);
    const rows = (p.issues || []).map(i => pageIssueRowHtml(p.id, i)).join('');
    return `<section class="ax-mep-paper-card">
        <div class="ax-mep-paper-head">
          <div class="ax-mep-paper-head-main">
            <button type="button" class="ax-mep-paper-title-btn" data-ax-mep-pg-open-paper="${p.id}">${esc(p.title)}</button>
            ${metaParts.length ? `<span class="ax-mep-paper-meta">${metaParts.join(' · ')}</span>` : ''}
          </div>
        </div>
        <div class="ax-mep-rows">${rows}</div>
      </section>`;
  }

  function pageHistoryViewHtml() {
    if (pg.historyLoading) {
      return '<div class="ax-mep-page-empty"><div class="ax-mep-page-empty-desc">이력을 불러오는 중…</div></div>';
    }
    const data = pg.historyData || { items: [], count: 0 };
    const items = data.items || [];
    const head = `<header class="ax-mep-head">
        <div class="ax-mep-head-summary">
          <span class="ax-mep-head-count">적용 이력 ${data.count || 0}건</span>
          <span class="ax-mep-head-meta">가장 최근 묶음부터 되돌릴 수 있습니다</span>
        </div>
      </header>`;
    if (!items.length) {
      return `${head}<div class="ax-mep-page-empty">
          <div class="ax-mep-page-empty-title">적용 기록이 없습니다</div>
          <div class="ax-mep-page-empty-desc">서지 변경을 적용하면 이곳에 묶음별로 남습니다.</div>
        </div>`;
    }
    const rows = items.map(item => `
        <div class="ax-mep-history-item">
          <div class="ax-mep-history-left">
            <div class="ax-mep-history-title-line">
              <span class="ax-metaeditplus-history-time">${esc(item.applied_at || '')}</span>
              <span class="ax-metaeditplus-history-count">${item.paper_count}편 · ${item.change_count}건</span>
            </div>
            <div class="ax-mep-history-fields">${esc((item.fields || []).map(f => FIELD_LABEL[f] || f).join(' · '))}</div>
          </div>
          ${item.can_undo ? `<button type="button" class="btn btn-secondary btn-sm" data-ax-mep-undo="1" ${applying ? 'disabled' : ''}>${api.icon('rotate-ccw', 13)}<span>되돌리기</span></button>` : ''}
        </div>`).join('');
    return `${head}<div class="ax-mep-history-list">${rows}</div>`;
  }

  function buildPageListContentHtml(hasSnap) {
    const visiblePapers = filteredPagePapers();
    if (!hasSnap) {
      return `<div class="ax-mep-page-empty">
          <div class="ax-mep-page-empty-title">아직 검사하지 않았습니다</div>
          <div class="ax-mep-page-empty-desc">오른쪽 위의 검사 시작을 눌러 서지정보를 진단합니다.</div>
        </div>`;
    }
    if (!visiblePapers.length) {
      const byQuery = !!(pg.query && pg.query.trim());
      return `<div class="ax-mep-page-empty">
          <div class="ax-mep-page-empty-title">${byQuery ? '검색 결과가 없습니다' : emptyTitle()}</div>
          <div class="ax-mep-page-empty-desc">${byQuery ? '다른 검색어로 찾거나 검색을 지워 보세요.' : emptyDesc()}</div>
        </div>`;
    }
    const moreBtn = (pg.total > papers.length && !pg.query)
      ? `<div class="ax-mep-more-wrap"><button type="button" class="btn btn-secondary btn-sm" data-ax-mep-pg-more="1">더 보기 (${papers.length} / ${pg.total}편)</button></div>`
      : '';
    return `<div class="ax-mep-papers">${visiblePapers.map(pagePaperCardHtml).join('')}</div>${moreBtn}`;
  }

  function paintPage() {
    if (!pageAlive()) return;
    syncPageGuards();

    if (pg.tab === 'history') {
      pg.el.innerHTML = `<div class="ax-mep-page">${pageHistoryViewHtml()}</div>`;
      bindPageEvents();
      return;
    }

    if (loading && !status) {
      pg.el.innerHTML = '<div class="ax-mep-page"><div class="ax-mep-page-empty"><div class="ax-mep-page-empty-desc">불러오는 중…</div></div></div>';
      return;
    }

    if (errorMsg) {
      pg.el.innerHTML = `<div class="ax-mep-page">
          <div class="ax-metaeditplus-notice is-caution">${api.icon('triangle-alert', 14)}
            <span>${esc(errorMsg)}</span>
            <button type="button" class="btn btn-secondary btn-sm" data-ax-mep-retry="1">다시 시도</button>
          </div>
        </div>`;
      bindPageEvents();
      return;
    }

    const hasSnap = !!(status && status.has_snapshot);
    const s = (status && status.summary) || {};
    const rt = s.risk_totals || {};
    const safeCnt = Number(rt.safe) || 0;
    const checkCnt = Number(rt.check) || 0;
    const riskyCnt = Number(rt.risky) || 0;
    const totalIssues = Number(s.issue_count) || 0;
    const snapScopeText = s.scope === 'collection' ? pageScopeLabel() : scopeLabelOf(s.scope || 'all');
    const scannedText = status && status.scanned_at ? formatScanTime(status.scanned_at) : '';
    const countLine = hasSnap
      ? `${snapScopeText} ${s.total_papers || 0}편 중 ${s.affected_papers || 0}편 · ${totalIssues}건`
      : `${pageScopeLabel()} · 미검사`;

    const groups = selectableGroups();
    const keys = groups.map(g => g.key);
    const selectedCount = selected.size;
    const allChecked = groups.length > 0 && groups.every(g => g.keys.some(k => selected.has(k)));

    const headActions = !hasSnap
      ? `<button type="button" class="btn btn-primary btn-sm" data-ax-mep-scan="1" data-addon-write-action="1" ${scanning ? 'disabled' : ''}><span>${scanning ? '검사 중…' : '검사 시작'}</span></button>`
      : `${safeCnt > 0 && papers.length > 0 ? `<button type="button" class="btn btn-secondary btn-sm" data-ax-mep-select-safe="1" data-addon-write-action="1" ${applying ? 'disabled' : ''}>바로 고침 선택</button>` : ''}
         <button type="button" class="btn btn-primary btn-sm" data-ax-mep-apply="1" data-addon-write-action="1" ${applying || selectedCount === 0 ? 'disabled' : ''}>${applying ? '적용 중…' : `${selectedCount}건 적용`}</button>`;

    const rulesNotice = pg.rulesDirty && hasSnap && !scanning
      ? `<div class="ax-metaeditplus-notice is-caution">${api.icon('info', 13)}<span>검사 규칙이 바뀌었습니다. 다시 검사하면 반영됩니다.</span><button type="button" class="btn btn-secondary btn-sm" data-ax-mep-scan="1" data-addon-write-action="1">다시 검사</button></div>`
      : '';

    const ruleOpts = [['', '규칙 전체']].concat(rules.map(r => [r.id, r.label]));
    const ruleSelectHtml = ruleOpts.map(([v, l]) =>
      `<option value="${esc(v)}" ${v === filterRule ? 'selected' : ''}>${esc(l)}</option>`
    ).join('');

    const controlBar = hasSnap ? `
      <div class="ax-mep-bar">
        <div class="ax-mep-bar-left">
          ${papers.length > 0 ? `
            <label class="ax-metaeditplus-select-all">
              <input type="checkbox" id="axMepPageSelectAll" ${allChecked ? 'checked' : ''}>
              <span data-ax-mep-pg-sel-label="1">전체 (${selectedCount}/${keys.length})</span>
            </label>
            <span class="ax-mep-bar-sep" aria-hidden="true"></span>` : ''}
          <div class="ax-mep-risk-tabs" role="tablist" aria-label="위험도 필터">
            <button type="button" class="ax-mep-stat-btn ${filterRisk === '' ? 'is-active' : ''}" role="tab" aria-selected="${filterRisk === '' ? 'true' : 'false'}" data-ax-mep-risk-chip="">전체<span class="ax-mep-stat-num">${totalIssues}</span></button>
            <button type="button" class="ax-mep-stat-btn ${filterRisk === 'safe' ? 'is-active' : ''}" role="tab" aria-selected="${filterRisk === 'safe' ? 'true' : 'false'}" data-ax-mep-risk-chip="safe">바로 고침<span class="ax-mep-stat-num">${safeCnt}</span></button>
            <button type="button" class="ax-mep-stat-btn ${filterRisk === 'check' ? 'is-active' : ''}" role="tab" aria-selected="${filterRisk === 'check' ? 'true' : 'false'}" data-ax-mep-risk-chip="check">확인 필요<span class="ax-mep-stat-num">${checkCnt}</span></button>
            <button type="button" class="ax-mep-stat-btn ${filterRisk === 'risky' ? 'is-active' : ''}" role="tab" aria-selected="${filterRisk === 'risky' ? 'true' : 'false'}" data-ax-mep-risk-chip="risky">직접 입력<span class="ax-mep-stat-num">${riskyCnt}</span></button>
          </div>
        </div>
        <div class="ax-mep-bar-right">
          <select class="settings-select" id="axMepPageFilterRule" aria-label="규칙 필터">${ruleSelectHtml}</select>
          <div class="ax-mep-search">
            <span class="ax-mep-search-ico" aria-hidden="true">${api.icon('search', 13)}</span>
            <input type="text" class="ax-mep-search-input" id="axMepPageSearch" value="${esc(pg.query)}" placeholder="찾기" aria-label="진단 목록 검색">
            <button type="button" class="ax-mep-search-clear" data-ax-mep-pg-clear-search="1" aria-label="검색 지우기" ${pg.query ? '' : 'hidden'}>${api.icon('x', 12)}</button>
          </div>
        </div>
      </div>` : '';

    const contentHtml = `<div data-ax-mep-list-slot="1">${buildPageListContentHtml(hasSnap)}</div>`;

    const stickyApply = `<div class="floating-action-bar ax-mep-fabar${selectedCount > 0 ? ' active' : ''}" data-ax-mep-sticky="1" data-addon-write-action="1" aria-label="선택된 항목 일괄 적용" aria-hidden="${selectedCount > 0 ? 'false' : 'true'}">
        <div class="fabar-inner">
          <div class="fabar-selection-info">
            <div class="fabar-badge-btn" aria-live="polite">
              <strong data-ax-mep-sticky-count="1">${selectedCount}</strong>건
            </div>
            <button type="button" class="fabar-btn fabar-action-pill fabar-icon-btn" data-ax-mep-select-all="1" data-tooltip="전체 선택" aria-label="전체 선택" ${applying ? 'disabled' : ''}>
              ${api.icon('square-dashed-grid', 16)}
            </button>
            <button type="button" class="fabar-btn fabar-action-pill fabar-icon-btn" data-ax-mep-clear-sel="1" data-tooltip="선택 해제" aria-label="선택 해제" ${applying ? 'disabled' : ''}>
              ${api.icon('square-dashed-x-corner', 16)}
            </button>
          </div>
          <div class="fabar-divider"></div>
          <div class="fabar-action-group">
            <button type="button" class="fabar-btn fabar-btn-primary" data-ax-mep-apply="1" ${applying || selectedCount === 0 ? 'disabled' : ''}>
              ${api.icon('check', 16)}<span data-ax-mep-apply-label="1">${applying ? '적용 중…' : '선택 적용'}</span>
            </button>
          </div>
        </div>
      </div>`;

    const banners = `${progressHtml()}${staleHtml()}${rulesNotice}${resultHtml()}`;

    pg.el.innerHTML = `<div class="ax-mep-page">
        <header class="ax-mep-head">
          <div class="ax-mep-head-summary">
            <span class="ax-mep-head-count">${esc(countLine)}</span>
            ${scannedText ? `<span class="ax-mep-head-meta">${esc(scannedText)}</span>` : ''}
          </div>
          <div class="ax-mep-head-actions">${headActions}</div>
        </header>
        <div class="ax-mep-banners">${banners}</div>
        ${controlBar}
        ${contentHtml}
        ${stickyApply}
      </div>`;

    bindPageEvents();
  }

  function syncPageSelectionCounters() {
    if (!pageAlive()) return;
    const count = selected.size;
    const totalSel = selectableKeys().length;
    const selLabel = pg.el.querySelector('[data-ax-mep-pg-sel-label]');
    if (selLabel) selLabel.textContent = `전체 (${count}/${totalSel})`;
    const selAllBox = pg.el.querySelector('#axMepPageSelectAll');
    if (selAllBox) {
      selAllBox.checked = totalSel > 0 && count === totalSel;
      selAllBox.indeterminate = count > 0 && count < totalSel;
    }
    pg.el.querySelectorAll('[data-ax-mep-apply]').forEach((b) => {
      b.disabled = applying || count === 0;
      const lbl = b.querySelector('[data-ax-mep-apply-label]');
      if (lbl) lbl.textContent = applying ? '적용 중…' : '선택 적용';
      else b.textContent = applying ? '적용 중…' : `${count}건 적용`;
    });
    const sticky = pg.el.querySelector('[data-ax-mep-sticky]');
    if (sticky) {
      sticky.classList.toggle('active', count > 0);
      sticky.setAttribute('aria-hidden', count > 0 ? 'false' : 'true');
    }
    const stickyCnt = pg.el.querySelector('[data-ax-mep-sticky-count]');
    if (stickyCnt) stickyCnt.textContent = String(count);
    syncPageGuards();
  }

  function bindPageListSlot(slotRoot) {
    if (!slotRoot) return;
    slotRoot.querySelectorAll('[data-ax-mep-pg-open-paper]').forEach((b) => {
      b.addEventListener('click', () => {
        const pid = Number(b.dataset.axMepPgOpenPaper);
        if (pid) openPaperDetailInNewTab(pid);
      });
    });

    const moreBtn = slotRoot.querySelector('[data-ax-mep-pg-more]');
    if (moreBtn) {
      moreBtn.addEventListener('click', async () => {
        pg.limit = Math.min(500, pg.limit + 150);
        await loadIssues();
        paintPage();
      });
    }

    slotRoot.querySelectorAll('.ax-metaeditplus-change-box').forEach((box) => {
      box.addEventListener('change', (e) => {
        const pid = parseInt(e.target.dataset.pid, 10);
        const field = e.target.dataset.field;
        const ruleId = e.target.dataset.rule;
        const key = keyOf(pid, field, ruleId);
        if (e.target.checked) {
          deselectSiblingKeys(pid, field, key, slotRoot);
          selected.add(key);
        } else {
          selected.delete(key);
        }
        const row = e.target.closest('.ax-mep-row');
        if (row) row.classList.toggle('is-selected', selected.has(key));
        syncPageSelectionCounters();
        syncFooterCount();
      });
    });

    slotRoot.querySelectorAll('.ax-metaeditplus-change-input').forEach((input) => {
      input.addEventListener('input', (e) => {
        const pid = parseInt(e.target.dataset.pid, 10);
        const field = e.target.dataset.field;
        const ruleId = e.target.dataset.rule;
        const key = keyOf(pid, field, ruleId);
        const issue = findIssue(pid, field, ruleId);
        const origAfter = (issue && issue.after) || '';
        if (e.target.value === origAfter) edited.delete(key);
        else edited.set(key, e.target.value);
        const before = ((issue && issue.before) || '').trim();
        const val = e.target.value.trim();
        let wantSelected;
        if (val === before) wantSelected = false;
        else if (val !== '') wantSelected = true;
        else wantSelected = before !== '' && (!issue || issue.risk !== 'risky' || (issue.after || '').trim() !== '');
        if (wantSelected) {
          deselectSiblingKeys(pid, field, key, slotRoot);
          selected.add(key);
        } else {
          selected.delete(key);
        }
        const row = e.target.closest('.ax-mep-row');
        if (row) row.classList.toggle('is-selected', selected.has(key));
        const box = row && row.querySelector('.ax-metaeditplus-change-box');
        if (box) box.checked = selected.has(key);
        syncPageSelectionCounters();
        syncFooterCount();
      });
    });
  }

  function refreshPageListSlot() {
    if (!pageAlive()) return;
    const slot = pg.el.querySelector('[data-ax-mep-list-slot]');
    if (!slot) { paintPage(); return; }
    slot.innerHTML = buildPageListContentHtml(!!(status && status.has_snapshot));
    bindPageListSlot(slot);
  }

  function bindPageEvents() {
    const root = pg.el;
    if (!root) return;

    root.querySelectorAll('[data-ax-mep-retry]').forEach(b => b.addEventListener('click', () => refreshAll()));
    root.querySelectorAll('[data-ax-mep-scan]').forEach(b => b.addEventListener('click', () => startScan(pageScopeRequest())));
    root.querySelectorAll('[data-ax-mep-apply]').forEach(b => b.addEventListener('click', () => applySelected()));
    root.querySelectorAll('[data-ax-mep-undo]').forEach(b => b.addEventListener('click', () => undoLast()));
    root.querySelectorAll('[data-ax-mep-select-safe]').forEach(b => b.addEventListener('click', () => selectAllSafeKeys()));
    root.querySelectorAll('[data-ax-mep-select-all]').forEach(b => b.addEventListener('click', () => {
      selected.clear();
      selectableKeys().forEach(k => selected.add(k));
      paintAll();
    }));
    root.querySelectorAll('[data-ax-mep-clear-sel]').forEach(b => b.addEventListener('click', () => {
      selected.clear();
      paintAll();
    }));

    root.querySelectorAll('[data-ax-mep-risk-chip]').forEach((b) => {
      b.addEventListener('click', async () => {
        const next = b.dataset.axMepRiskChip || '';
        if (next === filterRisk) return;
        filterRisk = next;
        pg.limit = 200;
        await loadIssues();
        paintAll();
      });
    });

    const selectAll = root.querySelector('#axMepPageSelectAll');
    if (selectAll) {
      const totalSel = selectableKeys().length;
      selectAll.indeterminate = selected.size > 0 && selected.size < totalSel;
      selectAll.addEventListener('change', (e) => {
        selected.clear();
        if (e.target.checked) selectableKeys().forEach(k => selected.add(k));
        paintAll();
      });
    }

    const listSlot = root.querySelector('[data-ax-mep-list-slot]');
    if (listSlot) bindPageListSlot(listSlot);

    const ruleSel = root.querySelector('#axMepPageFilterRule');
    if (ruleSel) {
      ruleSel.addEventListener('change', async () => {
        filterRule = ruleSel.value;
        pg.limit = 200;
        await loadIssues();
        paintAll();
      });
    }

    const searchInput = root.querySelector('#axMepPageSearch');
    const clearSearchBtn = root.querySelector('[data-ax-mep-pg-clear-search]');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        pg.query = searchInput.value || '';
        if (clearSearchBtn) clearSearchBtn.hidden = !pg.query;
        refreshPageListSlot();
      });
    }
    if (clearSearchBtn && searchInput) {
      clearSearchBtn.addEventListener('click', () => {
        pg.query = '';
        searchInput.value = '';
        clearSearchBtn.hidden = true;
        refreshPageListSlot();
        searchInput.focus();
      });
    }
  }

  async function renderDocumentPage(el, ctx) {
    pg.el = el;
    pg.ctx = ctx;
    limitIds = null;
    await loadSettings();
    if (!pageAlive()) return;
    if (defaultScope === 'uncategorized') pg.scopeKey = 'uncategorized';
    else pg.scopeKey = 'all';
    buildPageDockBar();
    updatePageTabMeta();
    await refreshAll();
    if (!pageAlive()) return;
    buildPageDockBar();
    const job = status && status.job;
    if (job && job.status === 'running') {
      scanning = true;
      pollScan(job.id || null);
    }
    paintPage();
  }

  function onPageActivate(ctx) {
    pg.ctx = ctx;
    if (pg.scopeSelectEl) populatePageScopeSelect(pg.scopeSelectEl);
    updatePageTabMeta();
    syncPageGuards();
  }

  function onPageDeactivate() {
    // 탭 전환 시 편집·선택 상태 보존
  }

  function cleanupPage() {
    pg.el = null;
    pg.ctx = null;
    pg.scopeSelectEl = null;
    pg.scanBtnEl = null;
    pg.exportBtnEl = null;
    pg.historyData = null;
    pg.rulesDirty = false;
    if (!api.inspector.isOpen()) {
      sessionSeq++;
      issuesSeq++;
      if (issuesAbort) { try { issuesAbort.abort(); } catch (_) {} issuesAbort = null; }
      stopPoll();
      stopUndoCountdown();
      papers = [];
      selected.clear();
      edited.clear();
      lastApply = null;
    }
  }

  // ── 입구 ────────────────────────────────────────────────────────────────────
  return {
    onLaunch: (ctx) => {
      const ids = (ctx && Array.isArray(ctx.paperIds)) ? ctx.paperIds.filter(x => Number.isFinite(x)) : [];
      const nextLimit = (ctx && ctx.source === 'context_menu' && ids.length) ? ids : null;

      // 우측 레일 등 일반 진입은 문서형 워크스페이스 탭으로 바로 연다 (launch_mode: "tab")
      if (!nextLimit && api.page && typeof api.page.open === 'function') {
        api.page.open();
        return;
      }

      const alreadyOpen = api.inspector.isOpen();
      const sameTarget = JSON.stringify(limitIds) === JSON.stringify(nextLimit);
      limitIds = nextLimit;

      if (alreadyOpen) {
        if (!sameTarget) {
          selected.clear();
          edited.clear();
          lastApply = null;
          stopUndoCountdown();
        }
        refreshAll();
        return;
      }

      api.inspector.open({
        render: (host, handle) => {
          hostRef = host;
          panelHandle = handle;
          paint();
        },
        onClose: () => {
          if (!pageAlive()) {
            sessionSeq++;
            issuesSeq++;
            if (issuesAbort) { try { issuesAbort.abort(); } catch (_) {} issuesAbort = null; }
            stopPoll();
            stopUndoCountdown();
            papers = [];
            selected.clear();
            edited.clear();
            lastApply = null;
          }
          limitIds = null;
          hostRef = null;
          panelHandle = null;
        },
      });
      refreshAll();
    },
    settingsPanel: {
      render: async (el, panel) => {
        if (!rules.length) await loadRules();
        if (panel && typeof panel.isAlive === 'function' && !panel.isAlive()) return;
        await loadSettings();
        if (panel && typeof panel.isAlive === 'function' && !panel.isAlive()) return;
        if (!document.body.contains(el)) return;
        renderSettings(el, panel);
      },
    },
    pageView: {
      layout: 'document',
      render: renderDocumentPage,
      onActivate: onPageActivate,
      onDeactivate: onPageDeactivate,
      onClose: cleanupPage,
    },
  };
});
