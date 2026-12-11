/**
 * 서재 통계 (ShelfStats) — 개별 탭 페이지 (document) · 설정 인스펙터 (추가 기능 규격 v1).
 *
 * - 탭 페이지(launch_mode: "tab"): 서재 전체 · 미분류 · 개별 컬렉션 서지 분포 표시
 * - 항목 클릭: 연도 · 학술지 · 저자 · 서지 빈칸 클릭 시 새 탭에서 해당 조건으로 바로 검색
 * - 외부 반출: 현재 테마 색감으로 단독 HTML 보고서 또는 고해상도 2x PNG 이미지 저장
 * - 설정 패널(상단 도킹바 [bolt]): 표시 개수 · 숨긴 논문 포함 · 발행처 대체 · 연도 범위
 * CSS 이름은 .ax-shelfstats- 접두어. 본체 토큰과 허용 글꼴 굵기(400/600)만 쓴다.
 */
Paperdana.addons.define('shelfstats', (api) => {
  'use strict';

  const esc = api.esc;
  const EXPAND_STEP = 30;
  const GAP_FILL_MAX_SPAN = 45;
  const canExport = () => (typeof api.hasCapability === 'function' ? api.hasCapability('export_library') : true);

  const view = {
    data: null,
    loading: false,
    error: '',
    seq: 0,
    abort: null,
    scope: {},            // {} (전체) | { uncategorized: true } | { collection_id: N }
    limits: { journals: 0, authors: 0 },
  };

  let pageHost = null;
  let pageCtx = null;
  let exportDocCloseBound = false;

  // ── 범위 도우미 ────────────────────────────────────────────────────────────
  function currentLibraryScope() {
    try {
      const st = (typeof window !== 'undefined' && window.state) ? window.state : null;
      if (!st) return {};
      const cid = st.activeCollectionId;
      if (cid === -1) return { uncategorized: true };
      if (cid && cid > 0) return { collection_id: Number(cid) };
      return {};
    } catch (e) {
      return {};
    }
  }

  function scopeFromParams(params) {
    if (!params || typeof params !== 'object') return null;
    if (params.uncategorized) return { uncategorized: true };
    if (params.collection_id && Number(params.collection_id) > 0) {
      return { collection_id: Number(params.collection_id) };
    }
    if (params.scope === 'all') return {};
    return null;
  }

  function scopeKey(scope) {
    if (scope && scope.uncategorized) return 'uncat';
    if (scope && scope.collection_id) return 'col:' + scope.collection_id;
    return 'all';
  }

  function scopeFromKey(key) {
    if (key === 'uncat') return { uncategorized: true };
    if (typeof key === 'string' && key.startsWith('col:')) {
      const cid = Number(key.slice(4));
      if (Number.isFinite(cid) && cid > 0) return { collection_id: cid };
    }
    return {};
  }

  function scopeToCollectionId(scope) {
    if (scope && scope.uncategorized) return -1;
    if (scope && scope.collection_id) return Number(scope.collection_id);
    return null;
  }

  function buildScopeEntries() {
    const base = [
      { value: 'all', label: '서재 전체', icon: 'library', depth: 0 },
      { value: 'uncat', label: '미분류', icon: 'bookmark-off', depth: 0 },
    ];
    if (api.collections && typeof api.collections.buildEntries === 'function') {
      const colEntries = api.collections.buildEntries(null, { valuePrefix: 'col:' });
      if (colEntries.length) return [...base, { type: 'divider' }, ...colEntries];
    }
    return base;
  }

  // ── 검색 새 탭 열기 ────────────────────────────────────────────────────────
  function quoteTerm(val, alwaysQuote) {
    const clean = String(val || '').split('"').join('').trim();
    if (!alwaysQuote && clean && !/\s/.test(clean)) return clean;
    return `"${clean}"`;
  }

  function openSearchTab(query) {
    const q = String(query || '').trim();
    if (!q) return;
    const colId = scopeToCollectionId(view.scope);
    if (api.bookshelf && typeof api.bookshelf.searchInNewTab === 'function') {
      api.bookshelf.searchInNewTab(q, { collectionId: colId, scope: 'meta' });
    } else if (api.bookshelf && typeof api.bookshelf.search === 'function') {
      api.bookshelf.search(q);
    }
  }

  function journalSearchQuery(label, source) {
    // 학술지·발행처는 search_query.py 정확 일치를 위해 따옴표 유지
    const qv = quoteTerm(label, true);
    if (source === 'publisher') return `발행처:${qv}`;
    if (source === 'both') return `학술지:${qv} OR 발행처:${qv}`;
    return `학술지:${qv}`;
  }

  // ── 외부 반출 (HTML 보고서 · 2x PNG 이미지) ───────────────────────────────
  function readThemePalette() {
    const cs = (typeof window !== 'undefined' && typeof getComputedStyle === 'function')
      ? getComputedStyle(document.documentElement)
      : null;
    const pick = (name, fallback) => {
      const v = cs ? cs.getPropertyValue(name).trim() : '';
      return v || fallback;
    };
    return {
      bg: pick('--bg-primary', '#f7f3e9'),
      surface: pick('--bg-tertiary', '#ebe4d4'),
      textBright: pick('--text-bright', '#1c1b18'),
      textMain: pick('--text-main', '#2e2c27'),
      textMuted: pick('--text-muted', '#635e54'),
      textDim: pick('--text-dim', '#857f73'),
      border: pick('--border-subtle', '#ddd5c5'),
      accent: pick('--accent-color', '#2d6cdf'),
      fontSans: pick('--font-sans', 'Pretendard, "Malgun Gothic", sans-serif'),
    };
  }

  function exportFileStem() {
    const label = ((view.data && view.data.scope && view.data.scope.label) || 'library')
      .replace(/[:*?\\/\x22<>|\s]+/g, '_')
      .slice(0, 32);
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    return `paperdana-shelfstats-${label}-${stamp}`;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    a.addEventListener('click', (e) => e.stopPropagation());
    (pageHost || document.body).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  async function ensureDataForExport() {
    if (view.data && view.data.totals && view.data.totals.papers) return view.data;
    if (pageHost && pageHost.isConnected) {
      await load(view.scope, pageHost, { force: true });
    }
    return view.data;
  }

  async function exportHtml() {
    if (!canExport()) return;
    const d = await ensureDataForExport();
    if (!d || !d.totals || !d.totals.papers) {
      api.toast('내보낼 통계 자료가 없습니다.', 'warning');
      return;
    }
    const pal = readThemePalette();
    const t = d.totals;
    const trunc = d.truncated || {};
    const scopeName = (d.scope && d.scope.label) || '서재 전체';
    const totalJournals = (d.journals ? d.journals.length : 0) + (trunc.journals || 0);
    const totalAuthors = (d.authors ? d.authors.length : 0) + (trunc.authors || 0);
    const hasRange = !!(t.year_min && t.year_max);
    const rangeText = hasRange ? (t.year_min === t.year_max ? `${t.year_min}` : `${t.year_min} – ${t.year_max}`) : '—';
    const spanText = hasRange ? (t.year_min === t.year_max ? '단일 연도' : `${t.year_max - t.year_min + 1}년간`) : '';

    const blanks = [
      ['연도', t.missing_year || 0],
      ['학술지', t.missing_journal || 0],
      ['저자', t.missing_authors || 0],
    ].filter(([, n]) => n > 0);
    const blanksHtml = blanks.length
      ? `<div class="blanks"><span>서지 빈칸</span>${blanks.map(([l, n]) => `<span>${esc(l)} 없음 <b>${n}</b></span>`).join('<span class="dot">·</span>')}</div>`
      : '';

    const yearsDesc = (d.years || []).map(y => ({ label: y.label, count: y.count }));
    const series = buildTimelineSeries(yearsDesc);
    const maxY = series.reduce((m, it) => Math.max(m, it.count), 1);
    const tickSet = chooseTickIndices(series);
    const peak = yearsDesc.length
      ? yearsDesc.reduce((best, cur) => (cur.count > best.count ? cur : best), yearsDesc[0])
      : null;

    const peakLabel = peak ? `최다 ${esc(peak.label)}년 · ${peak.count}편` : '';
    const histColsHtml = series.map((it, idx) => {
      const pct = it.count > 0 ? Math.max(4, Math.round((it.count / maxY) * 100)) : 0;
      const tickStr = tickSet.has(idx) ? esc(it.label) : '';
      return `<div class="hcol" title="${esc(it.label)}년 ${it.count}편">
        <div class="hwell"><span class="hbar" style="height:${pct}%"></span></div>
        <span class="htick">${tickStr}</span>
      </div>`;
    }).join('');
    const histHtml = series.length ? `
      <section class="sec">
        <div class="sec-head">
          <h2>연도별 분포 <small>${yearsDesc.length}개 연도</small></h2>
          <span class="meta">${peakLabel}</span>
        </div>
        <div class="hist-frame">
          <div class="hist-y"><span>${maxY}</span><span>${Math.round(maxY / 2)}</span><span>0</span></div>
          <div class="hist">${histColsHtml}</div>
        </div>
      </section>` : '';

    const rankBlock = (title, unit, items, more) => {
      const total = items.length + (more || 0);
      const maxC = items.reduce((m, it) => Math.max(m, it.count), 1);
      const meta = more > 0 ? `상위 ${items.length} · 전체 ${total}${unit}` : `전체 ${total}${unit}`;
      const listHtml = items.length
        ? '<ol class="rlist">' + items.map((it, i) => {
          const pct = Math.max(2, Math.round((it.count / maxC) * 100));
          return `<li>
            <div class="rtop"><span class="rnum">${i + 1}</span><span class="rname">${esc(it.label)}</span><span class="rcnt">${it.count}</span></div>
            <div class="btrack"><span class="bfill" style="width:${pct}%"></span></div>
          </li>`;
        }).join('') + '</ol>'
        : '<p class="empty">기재된 논문이 없습니다.</p>';
      return `<section class="sec">
        <div class="sec-head"><h2>${esc(title)}</h2><span class="meta">${esc(meta)}</span></div>
        ${listHtml}
      </section>`;
    };
    const spanHtml = spanText ? `<span class="msub">${esc(spanText)}</span>` : '';
    const journalsBlockHtml = rankBlock('학술지', '종', d.journals || [], trunc.journals || 0);
    const authorsBlockHtml = rankBlock('저자', '명', d.authors || [], trunc.authors || 0);

    const html = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(scopeName)} — 서재 통계 · Paperdana</title>
<style>
  :root { --radius-paper-sm: 4px; --radius-chip: 9999px; }
  * { box-sizing: border-box; }
  body { margin: 0; background: ${pal.bg}; color: ${pal.textMain}; font-family: ${pal.fontSans}; font-size: 14px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
  main { max-width: 960px; margin: 0 auto; padding: 48px 36px 64px; display: flex; flex-direction: column; gap: 36px; }
  header { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 24px; font-weight: 600; color: ${pal.textBright}; letter-spacing: -0.02em; }
  .updated, .meta { font-size: 12px; color: ${pal.textDim}; font-variant-numeric: tabular-nums; }
  .metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border-top: 1px solid ${pal.border}; border-bottom: 1px solid ${pal.border}; }
  .metric { padding: 16px 18px; display: flex; flex-direction: column; gap: 4px; }
  .metric:first-child { padding-left: 0; }
  .metric:last-child { padding-right: 0; }
  .metric + .metric { border-left: 1px solid ${pal.border}; }
  .mlabel { font-size: 12px; color: ${pal.textDim}; }
  .mval { font-size: 22px; font-weight: 600; color: ${pal.textBright}; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
  .munit { font-size: 13px; font-weight: 400; color: ${pal.textDim}; margin-left: 3px; }
  .msub { font-size: 11px; color: ${pal.textDim}; }
  .blanks { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 6px 8px; font-size: 12px; color: ${pal.textDim}; }
  .blanks b { color: ${pal.textMain}; font-weight: 600; }
  .dot { opacity: 0.5; }
  .sec { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  .sec-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding-bottom: 8px; border-bottom: 1px solid ${pal.border}; }
  h2 { margin: 0; font-size: 15px; font-weight: 600; color: ${pal.textBright}; }
  h2 small { margin-left: 8px; font-size: 12px; font-weight: 400; color: ${pal.textDim}; }
  .hist-frame { display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 8px; }
  .hist-y { display: flex; flex-direction: column; justify-content: space-between; align-items: flex-end; padding: 0 4px 20px 0; font-size: 11px; color: ${pal.textDim}; font-variant-numeric: tabular-nums; }
  .hist { display: flex; align-items: stretch; gap: 2px; }
  .hcol { flex: 1 1 0; min-width: 8px; display: flex; flex-direction: column; align-items: center; gap: 5px; }
  .hwell { width: 100%; height: 152px; display: flex; align-items: flex-end; justify-content: center; border-bottom: 1px solid ${pal.border}; }
  .hbar { display: block; width: 100%; max-width: 24px; border-radius: var(--radius-paper-sm) var(--radius-paper-sm) 0 0; background: ${pal.accent}; opacity: 0.72; }
  .htick { height: 15px; font-size: 11px; color: ${pal.textDim}; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 40px; align-items: start; }
  .rlist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 11px; }
  .rtop { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; }
  .rnum { width: 22px; flex-shrink: 0; font-size: 11px; color: ${pal.textDim}; font-variant-numeric: tabular-nums; }
  .rname { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: ${pal.textMain}; }
  .rcnt { flex-shrink: 0; font-size: 12px; font-weight: 600; color: ${pal.textBright}; font-variant-numeric: tabular-nums; }
  .btrack { height: 4px; border-radius: var(--radius-chip); background: ${pal.surface}; overflow: hidden; }
  .bfill { display: block; height: 100%; border-radius: var(--radius-chip); background: ${pal.accent}; opacity: 0.72; }
  .empty { margin: 8px 0; color: ${pal.textDim}; font-size: 13px; }
  footer { padding-top: 16px; border-top: 1px solid ${pal.border}; display: flex; justify-content: space-between; font-size: 11px; color: ${pal.textDim}; }
  @media (max-width: 720px) { .metrics { grid-template-columns: repeat(2, 1fr); } .split { grid-template-columns: 1fr; } }
  @media print { body { background: #ffffff; } main { padding: 16px 0; } }
</style>
</head>
<body>
<main>
  <header>
    <h1>${esc(scopeName)}</h1>
    <span class="updated">${esc(when(d.generated_at))} 기준</span>
  </header>
  <div>
    <div class="metrics">
      <div class="metric"><span class="mlabel">전체 논문</span><span class="mval">${t.papers}<span class="munit">편</span></span></div>
      <div class="metric"><span class="mlabel">연도 범위</span><span class="mval">${esc(rangeText)}</span>${spanHtml}</div>
      <div class="metric"><span class="mlabel">학술지</span><span class="mval">${totalJournals}<span class="munit">종</span></span></div>
      <div class="metric"><span class="mlabel">저자</span><span class="mval">${totalAuthors}<span class="munit">명</span></span></div>
    </div>
    ${blanksHtml}
  </div>
  ${histHtml}
  <div class="split">
    ${journalsBlockHtml}
    ${authorsBlockHtml}
  </div>
  <footer><span>Paperdana · 서재 통계</span><span>${esc(when(d.generated_at))}</span></footer>
</main>
</body>
</html>`;

    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    triggerBlobDownload(blob, `${exportFileStem()}.html`);
  }

  function trimTextToWidth(ctx, text, maxW) {
    const s = String(text || '');
    if (ctx.measureText(s).width <= maxW) return s;
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return s.slice(0, Math.max(1, lo)) + '…';
  }

  async function exportPng() {
    if (!canExport()) return;
    const d = await ensureDataForExport();
    if (!d || !d.totals || !d.totals.papers) {
      api.toast('내보낼 통계 자료가 없습니다.', 'warning');
      return;
    }
    const pal = readThemePalette();
    const t = d.totals;
    const trunc = d.truncated || {};
    const scopeName = (d.scope && d.scope.label) || '서재 전체';
    const journals = (d.journals || []).slice(0, 15);
    const authors = (d.authors || []).slice(0, 15);
    const yearsDesc = (d.years || []).map(y => ({ label: y.label, count: y.count }));
    const series = buildTimelineSeries(yearsDesc);
    const blanks = [
      ['연도', t.missing_year || 0],
      ['학술지', t.missing_journal || 0],
      ['저자', t.missing_authors || 0],
    ].filter(([, n]) => n > 0);

    const W = 1120;
    const PAD = 56;
    const INNER = W - PAD * 2;
    const rowCount = Math.max(journals.length, authors.length, 1);
    const histH = series.length ? 236 : 0;
    const blanksH = blanks.length ? 30 : 0;
    const rankH = 44 + rowCount * 36 + 16;
    const H = PAD + 48 + 94 + blanksH + (histH ? histH + 40 : 0) + 36 + rankH + 48 + PAD;

    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = W * scale;
    canvas.height = H * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      api.toast('이미지 생성에 실패했습니다.', 'error');
      return;
    }
    ctx.scale(scale, scale);

    // 배경
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, W, H);

    const font = (weight, size) => `${weight} ${size}px ${pal.fontSans}`;
    let y = PAD;

    // 1. 머릿글
    ctx.fillStyle = pal.textBright;
    ctx.font = font(600, 26);
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText(trimTextToWidth(ctx, scopeName, INNER - 220), PAD, y + 24);

    ctx.fillStyle = pal.textDim;
    ctx.font = font(400, 12);
    ctx.textAlign = 'right';
    ctx.fillText(`${when(d.generated_at)} 기준`, W - PAD, y + 22);
    y += 48;

    // 2. 4열 요약 띠
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(PAD, y);
    ctx.lineTo(W - PAD, y);
    ctx.moveTo(PAD, y + 92);
    ctx.lineTo(W - PAD, y + 92);
    ctx.stroke();

    const totalJournals = (d.journals ? d.journals.length : 0) + (trunc.journals || 0);
    const totalAuthors = (d.authors ? d.authors.length : 0) + (trunc.authors || 0);
    const hasRange = !!(t.year_min && t.year_max);
    const rangeText = hasRange ? (t.year_min === t.year_max ? `${t.year_min}` : `${t.year_min} – ${t.year_max}`) : '—';
    const spanText = hasRange ? (t.year_min === t.year_max ? '단일 연도' : `${t.year_max - t.year_min + 1}년간`) : '';

    const metrics = [
      { label: '전체 논문', val: `${t.papers}`, unit: '편', sub: '' },
      { label: '연도 범위', val: rangeText, unit: '', sub: spanText },
      { label: '학술지', val: `${totalJournals}`, unit: '종', sub: '' },
      { label: '저자', val: `${totalAuthors}`, unit: '명', sub: '' },
    ];
    const colW = INNER / 4;
    metrics.forEach((m, i) => {
      const mx = PAD + i * colW;
      if (i > 0) {
        ctx.strokeStyle = pal.border;
        ctx.beginPath();
        ctx.moveTo(mx, y);
        ctx.lineTo(mx, y + 92);
        ctx.stroke();
      }
      const tx = i === 0 ? mx : mx + 20;
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.textDim;
      ctx.font = font(400, 12);
      ctx.fillText(m.label, tx, y + 26);

      ctx.fillStyle = pal.textBright;
      ctx.font = font(600, 24);
      ctx.fillText(m.val, tx, y + 58);
      if (m.unit) {
        const vw = ctx.measureText(m.val).width;
        ctx.fillStyle = pal.textDim;
        ctx.font = font(400, 13);
        ctx.fillText(m.unit, tx + vw + 4, y + 58);
      }
      if (m.sub) {
        ctx.fillStyle = pal.textDim;
        ctx.font = font(400, 11);
        ctx.fillText(m.sub, tx, y + 78);
      }
    });
    y += 94;

    if (blanks.length) {
      const line = '서지 빈칸  ' + blanks.map(([l, n]) => `${l} 없음 ${n}`).join('  ·  ');
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.textDim;
      ctx.font = font(400, 12);
      ctx.fillText(line, PAD, y + 20);
      y += blanksH;
    }

    // 3. 연도별 히스토그램
    if (series.length) {
      y += 40;
      const peak = yearsDesc.reduce((best, cur) => (cur.count > best.count ? cur : best), yearsDesc[0]);
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.textBright;
      ctx.font = font(600, 15);
      ctx.fillText('연도별 분포', PAD, y + 14);
      const tw = ctx.measureText('연도별 분포').width;
      ctx.fillStyle = pal.textDim;
      ctx.font = font(400, 12);
      ctx.fillText(`${yearsDesc.length}개 연도`, PAD + tw + 10, y + 14);

      ctx.textAlign = 'right';
      ctx.fillText(`최다 ${peak.label}년 · ${peak.count}편`, W - PAD, y + 14);

      ctx.strokeStyle = pal.border;
      ctx.beginPath();
      ctx.moveTo(PAD, y + 26);
      ctx.lineTo(W - PAD, y + 26);
      ctx.stroke();

      const chartTop = y + 46;
      const chartH = 152;
      const chartLeft = PAD + 36;
      const chartW = INNER - 36;
      const maxY = series.reduce((m, it) => Math.max(m, it.count), 1);

      ctx.textAlign = 'right';
      ctx.fillStyle = pal.textDim;
      ctx.font = font(400, 11);
      ctx.fillText(String(maxY), chartLeft - 8, chartTop + 9);
      ctx.fillText(String(Math.round(maxY / 2)), chartLeft - 8, chartTop + chartH / 2 + 4);
      ctx.fillText('0', chartLeft - 8, chartTop + chartH);

      ctx.strokeStyle = pal.border;
      ctx.beginPath();
      ctx.moveTo(chartLeft, chartTop + chartH);
      ctx.lineTo(W - PAD, chartTop + chartH);
      ctx.stroke();

      const slotW = chartW / series.length;
      const barW = Math.max(3, Math.min(24, slotW - 3));
      const tickSet = chooseTickIndices(series);
      series.forEach((it, idx) => {
        const cx = chartLeft + idx * slotW + slotW / 2;
        if (it.count > 0) {
          const bh = Math.max(4, Math.round((it.count / maxY) * chartH));
          ctx.save();
          ctx.fillStyle = pal.accent;
          ctx.globalAlpha = 0.72;
          ctx.fillRect(cx - barW / 2, chartTop + chartH - bh, barW, bh);
          ctx.restore();
        }
        if (tickSet.has(idx)) {
          ctx.textAlign = 'center';
          ctx.fillStyle = pal.textDim;
          ctx.font = font(400, 11);
          ctx.fillText(it.label, cx, chartTop + chartH + 18);
        }
      });
      y += histH;
    }

    // 4. 학술지 · 저자 2단 비교
    y += 36;
    const gap = 44;
    const halfW = (INNER - gap) / 2;
    const drawRankCol = (x, title, unit, items, more) => {
      const total = items.length + (more || 0);
      const meta = total > items.length ? `상위 ${items.length} · 전체 ${total}${unit}` : `전체 ${total}${unit}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.textBright;
      ctx.font = font(600, 15);
      ctx.fillText(title, x, y + 14);
      ctx.textAlign = 'right';
      ctx.fillStyle = pal.textDim;
      ctx.font = font(400, 12);
      ctx.fillText(meta, x + halfW, y + 14);

      ctx.strokeStyle = pal.border;
      ctx.beginPath();
      ctx.moveTo(x, y + 26);
      ctx.lineTo(x + halfW, y + 26);
      ctx.stroke();

      if (!items.length) {
        ctx.textAlign = 'left';
        ctx.fillStyle = pal.textDim;
        ctx.font = font(400, 13);
        ctx.fillText('기재된 논문이 없습니다.', x, y + 54);
        return;
      }

      const maxC = items.reduce((m, it) => Math.max(m, it.count), 1);
      let ry = y + 50;
      items.forEach((it, idx) => {
        ctx.textAlign = 'left';
        ctx.fillStyle = pal.textDim;
        ctx.font = font(400, 11);
        ctx.fillText(String(idx + 1), x, ry);

        ctx.fillStyle = pal.textMain;
        ctx.font = font(400, 13);
        ctx.fillText(trimTextToWidth(ctx, it.label, halfW - 64), x + 24, ry);

        ctx.textAlign = 'right';
        ctx.fillStyle = pal.textBright;
        ctx.font = font(600, 12);
        ctx.fillText(String(it.count), x + halfW, ry);

        const barY = ry + 7;
        ctx.fillStyle = pal.surface;
        ctx.fillRect(x, barY, halfW, 4);
        ctx.save();
        ctx.fillStyle = pal.accent;
        ctx.globalAlpha = 0.72;
        ctx.fillRect(x, barY, Math.max(4, Math.round((it.count / maxC) * halfW)), 4);
        ctx.restore();

        ry += 36;
      });
    };

    drawRankCol(PAD, '학술지', '종', journals, (d.journals ? d.journals.length - journals.length : 0) + (trunc.journals || 0));
    drawRankCol(PAD + halfW + gap, '저자', '명', authors, (d.authors ? d.authors.length - authors.length : 0) + (trunc.authors || 0));

    // 5. 하단 콜로폰
    const footY = H - PAD;
    ctx.strokeStyle = pal.border;
    ctx.beginPath();
    ctx.moveTo(PAD, footY - 24);
    ctx.lineTo(W - PAD, footY - 24);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = pal.textDim;
    ctx.font = font(400, 11);
    ctx.fillText('Paperdana · 서재 통계', PAD, footY - 4);
    ctx.textAlign = 'right';
    ctx.fillText(when(d.generated_at), W - PAD, footY - 4);

    canvas.toBlob((blob) => {
      if (!blob) {
        api.toast('PNG 파일 생성에 실패했습니다.', 'error');
        return;
      }
      triggerBlobDownload(blob, `${exportFileStem()}.png`);
    }, 'image/png');
  }

  // ── 상단 도킹바 슬롯 ───────────────────────────────────────────────────────
  function closeExportMenus() {
    document.querySelectorAll('.ax-shelfstats-export-menu').forEach(m => { m.hidden = true; });
    document.querySelectorAll('[data-ax-ss-export-toggle]').forEach(b => b.classList.remove('is-active'));
  }

  function ensureExportOutsideClick() {
    if (exportDocCloseBound || typeof document === 'undefined') return;
    exportDocCloseBound = true;
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.ax-shelfstats-export-wrap')) closeExportMenus();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeExportMenus();
    });
  }

  function renderToolbar(ctx) {
    if (!ctx || !ctx.toolbarEl) return;
    ensureExportOutsideClick();
    const curKey = scopeKey(view.scope);
    const entries = buildScopeEntries();
    const hasCur = entries.some(o => o && !o.type && o.value === curKey);
    if (!hasCur && curKey.startsWith('col:')) {
      entries.push({ value: curKey, label: '선택한 컬렉션', icon: 'bookmark', depth: 0 });
    }

    ctx.toolbarEl.innerHTML = `
      <select class="settings-select ax-shelfstats-scope-select" data-ax-ss-scope="1" aria-label="집계 범위"></select>
      <button type="button" class="btn-addon-page-util ax-shelfstats-refresh-btn" data-ax-ss-refresh="1" aria-label="다시 집계" data-tooltip="다시 집계">
        ${api.icon('refresh-cw', 15)}
      </button>
      <div class="ax-shelfstats-export-wrap" data-addon-export-action="1">
        <button type="button" class="btn-addon-page-util" data-ax-ss-export-toggle="1" aria-label="통계 내보내기" data-tooltip="통계 내보내기" aria-haspopup="menu">
          ${api.icon('download', 15)}
        </button>
        <div class="ax-shelfstats-export-menu paperdana-floating-surface" role="menu" hidden>
          <button type="button" class="ax-shelfstats-export-item" role="menuitem" data-ax-ss-export="png">
            ${api.icon('image', 14)}<span>PNG 이미지로 저장</span>
          </button>
          <button type="button" class="ax-shelfstats-export-item" role="menuitem" data-ax-ss-export="html">
            ${api.icon('file-text', 14)}<span>HTML 보고서로 저장</span>
          </button>
        </div>
      </div>`;

    const sel = ctx.toolbarEl.querySelector('[data-ax-ss-scope]');
    if (sel) {
      if (api.collections && typeof api.collections.enhanceSelect === 'function') {
        api.collections.enhanceSelect(sel, entries, {
          value: curKey,
          variant: 'dock',
          ariaLabel: '집계 범위',
        });
      } else {
        sel.innerHTML = entries
          .filter(o => o && !o.type)
          .map(o => `<option value="${esc(o.value)}"${o.value === curKey ? ' selected' : ''}>${esc(o.label)}</option>`)
          .join('');
      }
      sel.addEventListener('change', () => {
        view.scope = scopeFromKey(sel.value);
        view.data = null;
        view.error = '';
        view.limits = { journals: 0, authors: 0 };
        if (pageHost) load(view.scope, pageHost, { force: true });
      });
    }
    const refBtn = ctx.toolbarEl.querySelector('[data-ax-ss-refresh]');
    if (refBtn) {
      refBtn.addEventListener('click', () => {
        view.data = null;
        view.error = '';
        view.limits = { journals: 0, authors: 0 };
        if (pageHost) load(view.scope, pageHost, { force: true });
      });
    }
    const expToggle = ctx.toolbarEl.querySelector('[data-ax-ss-export-toggle]');
    const expMenu = ctx.toolbarEl.querySelector('.ax-shelfstats-export-menu');
    if (expToggle && expMenu) {
      expToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = expMenu.hidden;
        closeExportMenus();
        expMenu.hidden = !willOpen;
        expToggle.classList.toggle('is-active', willOpen);
      });
      expMenu.addEventListener('click', (e) => {
        const item = e.target.closest('[data-ax-ss-export]');
        if (!item) return;
        const fmt = item.dataset.axSsExport;
        closeExportMenus();
        if (fmt === 'png') exportPng();
        else if (fmt === 'html') exportHtml();
      });
    }
  }

  function syncTabTitle() {
    if (!pageCtx || typeof pageCtx.setTitle !== 'function') return;
    const key = scopeKey(view.scope);
    const label = (view.data && view.data.scope && view.data.scope.label) || '';
    pageCtx.setTitle('서재 통계', key === 'all' ? '' : label);
  }

  // ── 자료 조회 ──────────────────────────────────────────────────────────────
  async function load(scope, host, opts) {
    const force = !!(opts && opts.force);
    const key = scopeKey(scope);
    if (!force && view.data && view.data._key === key && !view.error) {
      if (host && host.isConnected) paint(host, scope);
      return;
    }
    if (view.data && view.data._key !== key) {
      view.limits = { journals: 0, authors: 0 };
    }
    const seq = ++view.seq;
    if (view.abort) { try { view.abort.abort(); } catch (_) {} }
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    view.abort = ctrl;
    view.loading = true;
    view.error = '';
    if (host && host.isConnected) paint(host, scope);

    try {
      const qs = new URLSearchParams();
      if (scope && scope.uncategorized) qs.set('uncategorized', 'true');
      else if (scope && scope.collection_id) qs.set('collection_id', String(scope.collection_id));
      qs.set('include_subcollections', 'true');
      if (view.limits.journals > 0) qs.set('journals_limit', String(view.limits.journals));
      if (view.limits.authors > 0) qs.set('authors_limit', String(view.limits.authors));
      const fetchOpts = { cache: 'no-store' };
      if (ctrl) fetchOpts.signal = ctrl.signal;
      const res = await api.fetch('/summary?' + qs.toString(), fetchOpts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || ('HTTP ' + res.status));
      if (seq !== view.seq || (host && !host.isConnected)) return;
      data._key = key;
      view.data = data;
      syncTabTitle();
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (seq !== view.seq || (host && !host.isConnected)) return;
      view.data = null;
      view.error = e && e.message ? e.message : '집계하지 못했습니다.';
    } finally {
      if (seq === view.seq) view.loading = false;
    }
    if (host && host.isConnected) paint(host, scope);
  }

  // ── 그리기 조각 ────────────────────────────────────────────────────────────
  function when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return String(iso || '');
    return d.toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function notice(text, tone, iconName) {
    return `<div class="ax-shelfstats-notice ${tone || ''}">${api.icon(iconName || 'info', 14)}<span>${esc(text)}</span></div>`;
  }

  function mastheadHtml(scopeName, generatedAt, isUncat) {
    return `<header class="ax-shelfstats-masthead">
      <div class="ax-shelfstats-masthead-left">
        <h2 class="ax-shelfstats-title">${esc(scopeName || '서재 전체')}</h2>
        ${isUncat ? '<span class="ax-shelfstats-scope-tag">미분류</span>' : ''}
      </div>
      ${generatedAt ? `<span class="ax-shelfstats-updated">${esc(when(generatedAt))} 기준</span>` : ''}
    </header>`;
  }

  function summaryBandHtml(d) {
    const t = d.totals || {};
    const trunc = d.truncated || {};
    const totalJournals = (d.journals ? d.journals.length : 0) + (trunc.journals || 0);
    const totalAuthors = (d.authors ? d.authors.length : 0) + (trunc.authors || 0);

    const hasRange = !!(t.year_min && t.year_max);
    const rangeText = hasRange
      ? (t.year_min === t.year_max ? `${t.year_min}` : `${t.year_min} – ${t.year_max}`)
      : '—';
    const spanText = hasRange
      ? (t.year_min === t.year_max ? '단일 연도' : `${t.year_max - t.year_min + 1}년간`)
      : '연도 기록 없음';

    // 빈칸이 있을 때만 노출 (DOI 제외: 연도·학술지·저자, 클릭 시 새 탭 검색)
    const blanks = [
      ['연도', '-has:연도', t.missing_year || 0],
      ['학술지', '-has:학술지', t.missing_journal || 0],
      ['저자', '-has:저자', t.missing_authors || 0],
    ].filter(([, , n]) => n > 0);

    const completenessHtml = blanks.length
      ? `<div class="ax-shelfstats-completeness">
          <span class="ax-shelfstats-comp-label">서지 빈칸</span>
          ${blanks.map(([lbl, q, n]) =>
            `<button type="button" class="ax-shelfstats-comp-btn" data-ax-ss-query="${esc(q)}">${esc(lbl)} 없음 <b>${n}</b></button>`
          ).join('<span class="ax-shelfstats-comp-dot" aria-hidden="true">·</span>')}
        </div>`
      : '';

    return `<section class="ax-shelfstats-summary-wrap" aria-label="서재 요약">
      <div class="ax-shelfstats-metrics">
        <div class="ax-shelfstats-metric">
          <span class="ax-shelfstats-metric-label">전체 논문</span>
          <span class="ax-shelfstats-metric-value">${t.papers || 0}<span class="ax-shelfstats-metric-unit">편</span></span>
        </div>
        <div class="ax-shelfstats-metric">
          <span class="ax-shelfstats-metric-label">연도 범위</span>
          <span class="ax-shelfstats-metric-value">${esc(rangeText)}</span>
          <span class="ax-shelfstats-metric-sub">${esc(spanText)}</span>
        </div>
        <div class="ax-shelfstats-metric">
          <span class="ax-shelfstats-metric-label">학술지</span>
          <span class="ax-shelfstats-metric-value">${totalJournals}<span class="ax-shelfstats-metric-unit">종</span></span>
        </div>
        <div class="ax-shelfstats-metric">
          <span class="ax-shelfstats-metric-label">저자</span>
          <span class="ax-shelfstats-metric-value">${totalAuthors}<span class="ax-shelfstats-metric-unit">명</span></span>
        </div>
      </div>
      ${completenessHtml}
    </section>`;
  }

  function buildTimelineSeries(yearsDesc) {
    const asc = yearsDesc
      .map(y => ({ year: parseInt(y.label, 10), label: String(y.label), count: Number(y.count) || 0 }))
      .filter(y => Number.isFinite(y.year))
      .sort((a, b) => a.year - b.year);
    if (!asc.length) return [];

    const first = asc[0].year;
    const last = asc[asc.length - 1].year;
    const span = last - first + 1;
    if (span <= GAP_FILL_MAX_SPAN && span > asc.length) {
      const byYear = new Map(asc.map(x => [x.year, x.count]));
      const filled = [];
      for (let y = first; y <= last; y++) {
        filled.push({ year: y, label: String(y), count: byYear.get(y) || 0 });
      }
      return filled;
    }
    return asc;
  }

  function chooseTickIndices(series) {
    const n = series.length;
    const ticks = new Set();
    if (n === 0) return ticks;
    ticks.add(0);
    ticks.add(n - 1);
    if (n <= 10) {
      for (let i = 0; i < n; i++) ticks.add(i);
      return ticks;
    }
    const maxTicks = 8;
    const step = Math.max(2, Math.ceil((n - 1) / (maxTicks - 1)));
    for (let i = step; i < n - 1; i += step) {
      if (n - 1 - i >= Math.floor(step * 0.6)) ticks.add(i);
    }
    return ticks;
  }

  function timelineSectionHtml(yearsDesc) {
    if (!yearsDesc.length) {
      return `<section class="ax-shelfstats-section ax-shelfstats-timeline-sec">
        <div class="ax-shelfstats-sec-head">
          <div class="ax-shelfstats-sec-left">
            <h3 class="ax-shelfstats-sec-title">연도별 분포</h3>
          </div>
          <span class="ax-shelfstats-sec-meta">없음</span>
        </div>
        <div class="ax-shelfstats-empty">연도가 기재된 논문이 없습니다.</div>
      </section>`;
    }

    const peak = yearsDesc.reduce((best, cur) => (cur.count > best.count ? cur : best), yearsDesc[0]);
    const defaultReadout = `최다 ${peak.label}년 · ${peak.count}편`;

    const series = buildTimelineSeries(yearsDesc);
    const maxCount = series.reduce((m, it) => Math.max(m, it.count), 1);
    const tickSet = chooseTickIndices(series);
    const colsHtml = series.map((it, idx) => {
      const pct = it.count > 0 ? Math.max(4, Math.round((it.count / maxCount) * 100)) : 0;
      const tick = tickSet.has(idx) ? `<span class="ax-shelfstats-hist-tick">${esc(it.label)}</span>` : '<span class="ax-shelfstats-hist-tick" aria-hidden="true"></span>';
      return `<button type="button"
        class="ax-shelfstats-hist-col${it.count === 0 ? ' is-zero' : ''}"
        data-ax-ss-year="${esc(it.label)}" data-ax-ss-count="${it.count}"
        ${it.count === 0 ? 'tabindex="-1"' : ''}
        aria-label="${esc(it.label)}년 ${it.count}편${it.count > 0 ? ' 새 탭에서 검색' : ''}">
        <span class="ax-shelfstats-hist-well">
          <span class="ax-shelfstats-hist-bar" style="height:${pct}%"></span>
        </span>
        ${tick}
      </button>`;
    }).join('');

    return `<section class="ax-shelfstats-section ax-shelfstats-timeline-sec">
      <div class="ax-shelfstats-sec-head">
        <div class="ax-shelfstats-sec-left">
          <h3 class="ax-shelfstats-sec-title">연도별 분포</h3>
          <span class="ax-shelfstats-sec-meta">${yearsDesc.length}개 연도</span>
        </div>
        <span class="ax-shelfstats-readout" data-ax-ss-readout="1" data-default="${esc(defaultReadout)}">${esc(defaultReadout)}</span>
      </div>
      <div class="ax-shelfstats-hist-frame">
        <div class="ax-shelfstats-hist-y" aria-hidden="true">
          <span>${maxCount}</span>
          <span>${Math.round(maxCount / 2)}</span>
          <span>0</span>
        </div>
        <div class="ax-shelfstats-hist" data-ax-ss-hist="1">${colsHtml}</div>
      </div>
    </section>`;
  }

  function rankSectionHtml(id, title, unit, items, more) {
    const total = items.length + (more || 0);
    const metaText = more > 0
      ? `상위 ${items.length} · 전체 ${total}${unit}`
      : (total > 0 ? `전체 ${total}${unit}` : '없음');

    if (!items.length) {
      return `<section class="ax-shelfstats-section">
        <div class="ax-shelfstats-sec-head">
          <div class="ax-shelfstats-sec-left"><h3 class="ax-shelfstats-sec-title">${esc(title)}</h3></div>
          <span class="ax-shelfstats-sec-meta">없음</span>
        </div>
        <div class="ax-shelfstats-empty">이 항목이 기재된 논문이 없습니다.</div>
      </section>`;
    }

    const maxCount = items.reduce((m, it) => Math.max(m, it.count), 1);
    const rowsHtml = items.map((it, idx) => {
      const pct = Math.max(2, Math.round((it.count / maxCount) * 100));
      const query = id === 'journals'
        ? journalSearchQuery(it.label, it.source)
        : `저자:${quoteTerm(it.label)}`;
      return `<li class="ax-shelfstats-rank-item">
        <button type="button" class="ax-shelfstats-rank-btn" data-ax-ss-query="${esc(query)}">
          <span class="ax-shelfstats-rank-top">
            <span class="ax-shelfstats-rank-num">${idx + 1}</span>
            <span class="ax-shelfstats-rank-name">${esc(it.label)}</span>
            <span class="ax-shelfstats-rank-count">${it.count}</span>
          </span>
          <span class="ax-shelfstats-bar-track"><span class="ax-shelfstats-bar-fill" style="width:${pct}%"></span></span>
        </button>
      </li>`;
    }).join('');

    const moreBtn = more > 0
      ? `<button type="button" class="ax-shelfstats-more" data-expand="${id}"${view.loading ? ' disabled' : ''}>${more}개 더 보기</button>`
      : '';

    return `<section class="ax-shelfstats-section">
      <div class="ax-shelfstats-sec-head">
        <div class="ax-shelfstats-sec-left"><h3 class="ax-shelfstats-sec-title">${esc(title)}</h3></div>
        <span class="ax-shelfstats-sec-meta">${esc(metaText)}</span>
      </div>
      <ol class="ax-shelfstats-rank-list">${rowsHtml}</ol>
      ${moreBtn}
    </section>`;
  }

  function bodyHtml(scope) {
    const d = view.data;
    const scopeName = (d && d.scope && d.scope.label) ? d.scope.label : (scope && scope.uncategorized ? '미분류' : '서재 전체');

    if (view.error) {
      return `<div class="ax-shelfstats-page">
        ${mastheadHtml(scopeName, '', !!(scope && scope.uncategorized))}
        ${notice(view.error, 'is-caution', 'triangle-alert')}
      </div>`;
    }
    if (view.loading && !d) {
      return `<div class="ax-shelfstats-page">
        ${mastheadHtml(scopeName, '', !!(scope && scope.uncategorized))}
        <div class="ax-shelfstats-empty">집계하는 중…</div>
      </div>`;
    }
    if (!d) {
      return `<div class="ax-shelfstats-page">
        ${mastheadHtml(scopeName, '', !!(scope && scope.uncategorized))}
        <div class="ax-shelfstats-empty">표시할 통계가 없습니다.</div>
      </div>`;
    }
    if (!d.totals || d.totals.papers === 0) {
      return `<div class="ax-shelfstats-page">
        ${mastheadHtml(scopeName, d.generated_at, !!(scope && scope.uncategorized))}
        ${summaryBandHtml(d)}
        <div class="ax-shelfstats-empty">이 범위에 집계할 논문이 없습니다.</div>
      </div>`;
    }

    const years = (d.years || []).map(y => ({ label: y.label, count: y.count }));
    const journals = (d.journals || []).slice();
    const authors = (d.authors || []).slice();
    const trunc = d.truncated || {};

    return `<div class="ax-shelfstats-page">
      ${mastheadHtml(scopeName, d.generated_at, !!(scope && scope.uncategorized))}
      ${summaryBandHtml(d)}
      ${timelineSectionHtml(years)}
      <div class="ax-shelfstats-split">
        ${rankSectionHtml('journals', '학술지', '종', journals, trunc.journals || 0)}
        ${rankSectionHtml('authors', '저자', '명', authors, trunc.authors || 0)}
      </div>
    </div>`;
  }

  function updateReadout(el, year, count) {
    const readout = el.querySelector('[data-ax-ss-readout]');
    if (!readout) return;
    if (year) {
      readout.textContent = `${year}년 · ${count}편`;
      readout.classList.add('is-active');
    } else {
      readout.textContent = readout.dataset.default || '';
      readout.classList.remove('is-active');
    }
  }

  function bind(el) {
    if (el.dataset.shelfstatsBound === '1') return;
    el.dataset.shelfstatsBound = '1';

    el.addEventListener('click', (e) => {
      const col = e.target.closest('[data-ax-ss-year]');
      if (col) {
        const count = Number(col.dataset.axSsCount) || 0;
        const y = col.dataset.axSsYear;
        if (count > 0 && y) openSearchTab(`연도:${quoteTerm(y, false)}`);
        return;
      }
      const qBtn = e.target.closest('[data-ax-ss-query]');
      if (qBtn) {
        openSearchTab(qBtn.dataset.axSsQuery);
        return;
      }
      const btn = e.target.closest('[data-expand]');
      if (!btn) return;
      const id = btn.getAttribute('data-expand');
      const curLen = (view.data && Array.isArray(view.data[id])) ? view.data[id].length : 0;
      view.limits[id] = curLen + EXPAND_STEP;
      load(view.scope, el, { force: true });
    });

    el.addEventListener('pointerover', (e) => {
      const col = e.target.closest('[data-ax-ss-year]');
      if (col) updateReadout(el, col.dataset.axSsYear, col.dataset.axSsCount);
    });
    el.addEventListener('pointerout', (e) => {
      const hist = e.target.closest('[data-ax-ss-hist]');
      if (hist && (!e.relatedTarget || !hist.contains(e.relatedTarget))) {
        updateReadout(el, null, null);
      }
    });
    el.addEventListener('focusin', (e) => {
      const col = e.target.closest('[data-ax-ss-year]');
      if (col) updateReadout(el, col.dataset.axSsYear, col.dataset.axSsCount);
    });
    el.addEventListener('focusout', (e) => {
      const hist = e.target.closest('[data-ax-ss-hist]');
      if (hist && (!e.relatedTarget || !hist.contains(e.relatedTarget))) {
        updateReadout(el, null, null);
      }
    });
  }

  function paint(host, scope) {
    if (!host || !host.isConnected) return;
    host.innerHTML = bodyHtml(scope);
    bind(host);
  }

  // ── 설정 패널 (우측 인스펙터) ──────────────────────────────────────────────
  const SETTING_FIELDS = [
    ['top_journals', '학술지 표시 개수', '5 ~ 100 (기본 25)', '25'],
    ['top_authors', '저자 표시 개수', '5 ~ 100 (기본 15)', '15'],
    ['year_min', '연도 범위 시작', '예: 1990 (비우면 제한 없음)', ''],
    ['year_max', '연도 범위 끝', '예: 2026 (비우면 제한 없음)', ''],
  ];

  const SETTING_DEFAULTS = {
    top_journals: '25',
    top_authors: '15',
    year_min: '',
    year_max: '',
    include_hidden: '0',
    publisher_fallback: '0',
  };

  function asValue(v) {
    if (v && typeof v === 'object' && 'value' in v) return String(v.value || '');
    return typeof v === 'string' ? v : '';
  }

  function invalidateAndRefreshPage() {
    view.data = null;
    view.seq++;
    view.limits = { journals: 0, authors: 0 };
    if (api.page && typeof api.page.refresh === 'function') {
      api.page.refresh();
    }
  }

  async function renderSettings(el, panel) {
    let values = {};
    try {
      values = await api.settings.get();
    } catch (e) {
      values = {};
    }
    if (panel && typeof panel.isAlive === 'function' && !panel.isAlive()) return;
    if (!document.body.contains(el)) return;
    const numRows = SETTING_FIELDS.map(([key, label, hint, defVal]) => {
      const curVal = asValue(values[key]);
      const displayVal = curVal !== '' ? curVal : defVal;
      return `
      <div class="settings-row">
        <div class="settings-row-label">
          <span class="settings-row-title">
            <label for="axShelfStats_${key}">${esc(label)}</label>
            <span class="settings-row-info" tabindex="0" role="img" aria-label="${esc(label)} 설명" data-tooltip="${esc(hint)}">${api.icon('info', 13)}</span>
          </span>
        </div>
        <div class="settings-row-control">
          <input type="text" inputmode="numeric" class="form-input ax-shelfstats-setinput"
                 id="axShelfStats_${key}" data-ax-shelfstats-key="${key}" value="${esc(displayVal)}">
        </div>
      </div>`;
    }).join('');

    el.innerHTML = `<div class="settings-side-panel ssp-detail addon-panel addon-shelfstats ax-shelfstats-panel">
      <div class="settings-rows-group">
        ${numRows}
        <div class="settings-row">
          <div class="settings-row-label">
            <span class="settings-row-title">
              <span>숨긴 논문도 포함</span>
              <span class="settings-row-info" tabindex="0" role="img" aria-label="숨긴 논문 설명"
                    data-tooltip="서재에서 숨긴 논문까지 통계에 집계합니다.">${api.icon('info', 13)}</span>
            </span>
          </div>
          <div class="settings-row-control ax-shelfstats-switch-cell">
            <button type="button" class="pd-switch ${asValue(values.include_hidden) === '1' ? 'is-on' : ''}"
                    role="switch" aria-checked="${asValue(values.include_hidden) === '1'}"
                    aria-label="숨긴 논문도 포함 켜기" data-ax-shelfstats-set="include_hidden">
              <span class="pd-switch-knob"></span>
            </button>
          </div>
        </div>
        <div class="settings-row">
          <div class="settings-row-label">
            <span class="settings-row-title">
              <span>학술지가 없으면 발행처로</span>
              <span class="settings-row-info" tabindex="0" role="img" aria-label="발행처 대체 설명"
                    data-tooltip="학술지명이 비어 있을 때 발행처로 대신 셉니다.">${api.icon('info', 13)}</span>
            </span>
          </div>
          <div class="settings-row-control ax-shelfstats-switch-cell">
            <button type="button" class="pd-switch ${asValue(values.publisher_fallback) === '1' ? 'is-on' : ''}"
                    role="switch" aria-checked="${asValue(values.publisher_fallback) === '1'}"
                    aria-label="학술지가 없으면 발행처로 켜기" data-ax-shelfstats-set="publisher_fallback">
              <span class="pd-switch-knob"></span>
            </button>
          </div>
        </div>
      </div>
    </div>`;

    el.querySelectorAll('[data-ax-shelfstats-set]').forEach(btn => btn.addEventListener('click', async () => {
      if (btn.classList.contains('is-pending')) return;
      const on = !btn.classList.contains('is-on');
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-checked', String(on));
      btn.classList.add('is-pending');
      try {
        await api.settings.set({ [btn.dataset.axShelfstatsSet]: on ? '1' : '0' });
        invalidateAndRefreshPage();
      } catch (err) {
        btn.classList.toggle('is-on', !on);
        btn.setAttribute('aria-checked', String(!on));
        api.toast(`설정 저장 실패: ${err.message}`, 'error');
      } finally {
        btn.classList.remove('is-pending');
      }
    }));

    el.querySelectorAll('[data-ax-shelfstats-key]').forEach(input => {
      input.addEventListener('change', async () => {
        const key = input.dataset.axShelfstatsKey;
        const val = input.value.trim();
        try {
          await api.settings.set({ [key]: val });
          invalidateAndRefreshPage();
          api.toast('설정을 저장했습니다.', 'info');
        } catch (err) {
          api.toast(`설정 저장 실패: ${err.message}`, 'error');
        }
      });
    });

    let isResetting = false;
    async function resetDefaults() {
      if (isResetting) return;
      isResetting = true;
      try {
        await api.settings.set({ ...SETTING_DEFAULTS });
        invalidateAndRefreshPage();
        api.toast('기본값으로 복원했습니다.', 'info');
        await renderSettings(el, panel);
      } catch (err) {
        api.toast(`기본값 복원 실패: ${err.message}`, 'error');
      } finally {
        isResetting = false;
      }
    }

    panel.setFooter([
      { label: '기본값 복원', align: 'left', onClick: resetDefaults },
      { label: '닫기', onClick: () => panel.close() },
    ]);
  }

  return {
    async onLaunch() {
      const initial = currentLibraryScope();
      const params = initial.uncategorized
        ? { uncategorized: true }
        : (initial.collection_id ? { collection_id: initial.collection_id } : { scope: 'all' });
      if (api.page && typeof api.page.open === 'function') {
        await api.page.open(params);
      }
    },
    pageView: {
      async render(container, ctx) {
        pageHost = container;
        pageCtx = ctx;
        const fromParams = scopeFromParams(ctx && ctx.params);
        view.scope = fromParams !== null ? fromParams : currentLibraryScope();
        renderToolbar(ctx);
        await load(view.scope, container, { force: false });
      },
      async onActivate(ctx) {
        pageCtx = ctx;
        if (!pageHost && ctx && ctx.bodyEl) pageHost = ctx.bodyEl;
        const fromParams = scopeFromParams(ctx && ctx.params);
        if (fromParams !== null && scopeKey(fromParams) !== scopeKey(view.scope)) {
          view.scope = fromParams;
          view.data = null;
        }
        renderToolbar(ctx);
        if (pageHost && pageHost.isConnected) {
          await load(view.scope, pageHost, { force: true });
        }
      },
      async onRefresh(ctx) {
        pageCtx = ctx;
        if (!pageHost && ctx && ctx.bodyEl) pageHost = ctx.bodyEl;
        renderToolbar(ctx);
        if (pageHost && pageHost.isConnected) {
          await load(view.scope, pageHost, { force: true });
        }
      },
      onClose() {
        view.seq++;
        if (view.abort) { try { view.abort.abort(); } catch (_) {} view.abort = null; }
        closeExportMenus();
        pageHost = null;
        pageCtx = null;
      },
    },
    settingsPanel: {
      render: renderSettings,
    },
  };
});
