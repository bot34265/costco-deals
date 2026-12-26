/* =========================================================
   好市多特價彙整 — 主程式
   - 讀取 data/deals.json（每日由 GitHub Actions 從官網抓取）
   - 合併使用者自行匯入的社團回報（localStorage）
   - 搜尋 / 篩選 / 排序 / 收藏清單 / 預算 / 價格歷史
   ========================================================= */
(function () {
  'use strict';

  // ---------- 小工具 ----------
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const DAY = 864e5;
  const PAGE = 48;

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 隱私模式或空間不足 */ } },
  };
  const KEY = {
    fav: 'cd_fav_v1',
    budget: 'cd_budget_v1',
    seen: 'cd_seen_v1',
    manual: 'cd_manual_v1',
    filters: 'cd_filters_v1',
    view: 'cd_view_v1',
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (n) => (n == null || isNaN(n) ? '—' : '$' + Math.round(n).toLocaleString('zh-TW'));
  const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

  const tpeParts = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', weekday: 'short' });
  function fmtDate(iso) {
    if (!iso) return '';
    const p = Object.fromEntries(tpeParts.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
    return `${p.month}/${p.day}(${String(p.weekday).replace('週', '')})`;
  }
  function fmtDateTime(iso) {
    return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
  }
  function daysLeft(iso) {
    if (!iso) return null;
    return (new Date(iso).getTime() - Date.now()) / DAY;
  }
  function dueInfo(iso) {
    const d = daysLeft(iso);
    if (d == null) return null;
    if (d < 0) return { text: '已結束', cls: 'urgent', ended: true };
    if (d < 1) return { text: `今天截止`, cls: 'urgent' };
    const n = Math.ceil(d);
    return { text: `${fmtDate(iso)} 截止・剩 ${n} 天`, cls: n <= 3 ? 'soon' : '' };
  }

  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove(); return ok;
    }
  }

  // ---------- 優惠類型 ----------
  const SOURCES = {
    'hot-buys': { label: '本期特價', short: '特價' },
    Coupon: { label: '會員護照', short: '護照' },
    'hero-lowerprice': { label: '價格調降', short: '調降' },
    'hero-bmsm': { label: '買多省多', short: '多省' },
    'whats-new': { label: '新品上架', short: '新品' },
    community: { label: '社團回報', short: '社團' },
  };

  // ---------- 狀態 ----------
  const DEFAULT_FILTERS = { q: '', quick: 'all', sources: [], category: '', sort: 'smart', minPrice: '', maxPrice: '', minPct: 0, channel: 'any', inStock: false };
  const state = {
    data: null,
    items: [],
    byCode: new Map(),
    history: null,
    fav: LS.get(KEY.fav, {}),           // code -> { qty, addedPrice, snap:{name,img,price,basePrice,end,url} }
    manual: LS.get(KEY.manual, []),
    f: { ...DEFAULT_FILTERS, ...LS.get(KEY.filters, {}), q: '' },
    view: LS.get(KEY.view, 'grid'),
    shown: PAGE,
    newSinceVisit: new Set(),
    baseline: null,
    list: [],
  };

  // ---------- 資料整理 ----------
  function enrich(it) {
    it.sources = it.sources || [];
    it._text = norm([it.name, it.en, it.code, it.category, it.subCategory, it.note].join(' '));
    const due = dueInfo(it.end);
    it._ended = !!due?.ended;
    it._days = daysLeft(it.end);
    it._new = (it.sources.includes('whats-new')) || (state.baseline && it.firstSeen && it.firstSeen > state.baseline &&
      (Date.now() - new Date(it.firstSeen).getTime()) < 7 * DAY);
    it._drop = (it.prevPrice != null && it.price < it.prevPrice) || it.sources.includes('hero-lowerprice');
    it._low = it.prevPrice != null && it.lowest != null && it.price <= it.lowest;
    return it;
  }

  function mergeManual() {
    // 先清掉舊的社團標記
    for (const it of state.items) {
      if (it._fromCommunity) {
        it.sources = it.sources.filter((s) => s !== 'community');
        delete it._fromCommunity; delete it.note;
      }
    }
    state.items = state.items.filter((it) => !it._manual);
    for (const m of state.manual) {
      const official = m.code && state.byCode.get(m.code);
      if (official && !official._manual) {
        if (!official.sources.includes('community')) official.sources.push('community');
        official._fromCommunity = true;
        official.note = m.name;
        // 官網沒有折扣資訊時，用社團回報補上
        if (!official.discount && m.price && m.basePrice && m.basePrice > m.price) {
          official.price = m.price; official.basePrice = m.basePrice;
          official.discount = m.basePrice - m.price;
          official.discountPct = Math.round((official.discount / m.basePrice) * 1000) / 10;
          if (m.end) official.end = m.end;
        }
        enrich(official);
        continue;
      }
      const discount = m.basePrice && m.price && m.basePrice > m.price ? m.basePrice - m.price : 0;
      state.items.push(enrich({
        _manual: true,
        id: m.id,
        code: m.code || m.id,
        name: m.name || '（未命名商品）',
        en: '',
        url: m.code ? `https://www.costco.com.tw/search?text=${encodeURIComponent(m.code)}` : `https://www.costco.com.tw/search?text=${encodeURIComponent(m.name || '')}`,
        img: '',
        price: m.price || null,
        basePrice: m.basePrice || m.price || null,
        discount,
        discountPct: discount ? Math.round((discount / m.basePrice) * 1000) / 10 : 0,
        end: m.end || null,
        category: '社團回報',
        subCategory: '',
        sources: ['community'],
        firstSeen: m.added,
        inStock: true,
        onlineOnly: false,
      }));
    }
  }

  // ---------- 篩選與排序 ----------
  function quickMatch(it, key) {
    switch (key) {
      case 'expiring': return it._days != null && it._days >= 0 && it._days <= 3;
      case 'new': return it._new;
      case 'drop': return it._drop || it._low;
      case 'since': return state.newSinceVisit.has(it.code);
      case 'fav': return !!state.fav[it.code];
      default: return true;
    }
  }

  function applyFilters() {
    const f = state.f;
    const terms = norm(f.q).split(' ').filter(Boolean);
    const minP = f.minPrice === '' ? null : +f.minPrice;
    const maxP = f.maxPrice === '' ? null : +f.maxPrice;

    let list = state.items.filter((it) => {
      if (it._ended) return false;
      if (!quickMatch(it, f.quick)) return false;
      if (f.sources.length && !f.sources.some((s) => it.sources.includes(s))) return false;
      if (f.category && it.category !== f.category) return false;
      if (minP != null && (it.price ?? 0) < minP) return false;
      if (maxP != null && (it.price ?? Infinity) > maxP) return false;
      if (f.minPct && (it.discountPct || 0) < f.minPct) return false;
      if (f.channel === 'online' && !it.onlineOnly) return false;
      if (f.channel === 'store' && it.onlineOnly) return false;
      if (f.inStock && it.inStock === false) return false;
      if (terms.length && !terms.every((t) => it._text.includes(t))) return false;
      return true;
    });

    const by = {
      smart: (a, b) => (b.discountPct || 0) * 1 + Math.log10((b.discount || 0) + 1) * 4 - ((a.discountPct || 0) + Math.log10((a.discount || 0) + 1) * 4),
      pct: (a, b) => (b.discountPct || 0) - (a.discountPct || 0) || (b.discount || 0) - (a.discount || 0),
      save: (a, b) => (b.discount || 0) - (a.discount || 0),
      'price-asc': (a, b) => (a.price ?? 1e12) - (b.price ?? 1e12),
      'price-desc': (a, b) => (b.price ?? -1) - (a.price ?? -1),
      ending: (a, b) => (a._days ?? 1e9) - (b._days ?? 1e9) || (b.discount || 0) - (a.discount || 0),
      newest: (a, b) => String(b.firstSeen || '').localeCompare(String(a.firstSeen || '')) || (b._new - a._new),
      rating: (a, b) => (b.rating || 0) - (a.rating || 0) || (b.reviews || 0) - (a.reviews || 0),
    }[f.sort] || (() => 0);
    list.sort(by);
    state.list = list;
    return list;
  }

  // ---------- 繪製：卡片 ----------
  const ICON_HEART = '<svg viewBox="0 0 24 24"><path d="M12 20s-7-4.4-9.2-8.6C1.2 8.2 3 4.5 6.6 4.5c2.2 0 3.6 1.3 5.4 3.3 1.8-2 3.2-3.3 5.4-3.3 3.6 0 5.4 3.7 3.8 6.9C19 15.6 12 20 12 20Z"/></svg>';
  const ICON_CLOCK = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';

  function priceRowHTML(it, showPct = false) {
    if (it.price == null) {
      return it.discount > 0
        ? `<span class="price price-note">現折 ${money(it.discount)}</span><span class="base-note">${it.hidePrice ? '會員登入看價' : '官網看價'}</span>`
        : `<span class="price price-note">${it.hidePrice ? '會員登入看價' : '官網看價'}</span>`;
    }
    const saveTxt = showPct && it.discountPct ? `省${money(it.discount)}（${it.discountPct}%）` : `省${money(it.discount)}`;
    return `<span class="price"><small>$</small>${Math.round(it.price).toLocaleString('zh-TW')}</span>` +
      (it.discount > 0 && it.basePrice ? `<span class="base">${money(it.basePrice)}</span><span class="save-tag">${saveTxt}</span>` : '');
  }

  function cardHTML(it, i) {
    const due = dueInfo(it.end);
    const fav = !!state.fav[it.code];
    const badges = [];
    if (it.discountPct >= 1) badges.push(`<span class="badge pct">-${Math.round(it.discountPct)}%</span>`);
    else if (it.price == null && it.discount > 0) badges.push(`<span class="badge pct">折${money(it.discount)}</span>`);
    if (it._low) badges.push('<span class="badge low">歷史低價</span>');
    else if (it._drop) badges.push('<span class="badge drop">降價</span>');
    if (it._new || state.newSinceVisit.has(it.code)) badges.push('<span class="badge new">新上架</span>');
    if (it.sources.includes('community')) badges.push('<span class="badge comm">社團</span>');

    const srcLabels = it.sources.filter((s) => s !== 'whats-new' || it.sources.length === 1)
      .map((s) => SOURCES[s]?.short).filter(Boolean).slice(0, 2).join('・');
    const conds = [];
    if (it.minQty > 1) conds.push(`<span class="cond">買 ${it.minQty} 件以上</span>`);
    if (it.maxQty > 0) conds.push(`<span class="cond">限購 ${it.maxQty} 件</span>`);
    if (it.onlineOnly) conds.push('<span>網路獨家</span>');
    if (it.inStock === false) conds.push('<span class="cond">官網缺貨</span>');

    return `
<article class="card${due?.ended ? ' ended' : ''}" data-code="${esc(it.code)}" style="animation-delay:${Math.min(i % PAGE, 16) * 18}ms">
  <button class="thumb" type="button" data-act="detail" aria-label="查看 ${esc(it.name)} 詳情">
    ${it.img ? `<img src="${esc(it.img)}" alt="${esc(it.name)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
    <span class="noimg">${it.img ? '' : '社團回報'}</span>
    <span class="badges">${badges.join('')}</span>
  </button>
  <button class="fav${fav ? ' on' : ''}" type="button" data-act="fav" aria-pressed="${fav}" aria-label="${fav ? '從清單移除' : '加入購物清單'}" title="${fav ? '從清單移除' : '加入購物清單'}">${ICON_HEART}</button>
  <div class="card-body">
    <div class="cat">${srcLabels ? `<span class="src">${esc(srcLabels)}</span>・` : ''}${esc(it.category)}</div>
    <h3 class="name" data-act="detail" title="${esc(it.name)}">${esc(it.name)}</h3>
    <div class="price-row">${priceRowHTML(it)}</div>
    <div class="meta">
      ${due ? `<span class="due ${due.cls}">${ICON_CLOCK}${esc(due.text)}</span>` : ''}
      ${conds.join('')}
      ${!it._manual || /^\d+$/.test(it.code) ? `<button class="code-btn" type="button" data-act="code" title="點一下複製商品編號">#${esc(it.code)}</button>` : ''}
    </div>
  </div>
</article>`;
  }

  function render(resetPage = true) {
    if (!state.data) return;
    if (resetPage) state.shown = PAGE;
    const list = applyFilters();
    const grid = $('#grid');
    grid.classList.toggle('list', state.view === 'list');
    grid.innerHTML = list.slice(0, state.shown).map(cardHTML).join('');
    $('#empty').hidden = list.length > 0;
    $('#load-more').hidden = list.length <= state.shown;
    $('#load-more').textContent = `顯示更多（還有 ${list.length - state.shown} 件）`;

    const disc = list.filter((it) => it.discountPct > 0);
    const totalSave = list.reduce((s, it) => s + (it.discount || 0), 0);
    const avgPct = disc.length ? (disc.reduce((s, it) => s + it.discountPct, 0) / disc.length).toFixed(1) : null;
    $('#result-count').innerHTML = `共 <b>${list.length}</b> 件${avgPct ? `，${disc.length} 件標示折扣（平均 <b>-${avgPct}%</b>）` : ''}${totalSave ? `，合計可省 <b>${money(totalSave)}</b>` : ''}`;
    renderQuickTabs();
    syncControls();
    LS.set(KEY.filters, { ...state.f, q: '' });
  }

  function appendMore() {
    const from = state.shown;
    state.shown += PAGE;
    $('#grid').insertAdjacentHTML('beforeend', state.list.slice(from, state.shown).map(cardHTML).join(''));
    $('#load-more').hidden = state.list.length <= state.shown;
    $('#load-more').textContent = `顯示更多（還有 ${state.list.length - state.shown} 件）`;
  }

  function renderQuickTabs() {
    const live = state.items.filter((it) => !it._ended);
    const tabs = [
      { key: 'all', label: '全部優惠', n: live.length },
      { key: 'expiring', label: '3 天內到期', n: live.filter((it) => quickMatch(it, 'expiring')).length, tone: 'amber' },
      { key: 'new', label: '新上架', n: live.filter((it) => it._new).length, tone: 'blue' },
      { key: 'drop', label: '降價／歷史低價', n: live.filter((it) => quickMatch(it, 'drop')).length, tone: 'green' },
    ];
    if (state.newSinceVisit.size) tabs.push({ key: 'since', label: '上次來之後新增', n: live.filter((it) => state.newSinceVisit.has(it.code)).length, tone: 'blue' });
    tabs.push({ key: 'fav', label: '♥ 我的收藏', n: live.filter((it) => state.fav[it.code]).length, tone: 'red' });
    $('#quick-tabs').innerHTML = tabs.map((t) => `
      <button class="qtab" type="button" data-quick="${t.key}" data-tone="${t.tone || ''}" aria-pressed="${state.f.quick === t.key}">
        ${t.tone ? '<span class="tdot"></span>' : ''}${t.label}<b>${t.n}</b>
      </button>`).join('');
  }

  function renderSourceChips() {
    const present = new Set(state.items.flatMap((it) => it.sources));
    $('#source-chips').innerHTML = Object.entries(SOURCES).filter(([k]) => present.has(k)).map(([k, v]) =>
      `<button class="chip" type="button" data-source="${k}" aria-pressed="${state.f.sources.includes(k)}">${v.label}</button>`).join('');
  }

  function renderCategories() {
    const counts = {};
    for (const it of state.items) if (!it._ended) counts[it.category] = (counts[it.category] || 0) + 1;
    const cats = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    if (state.f.category && !counts[state.f.category]) state.f.category = '';
    $('#category').innerHTML = `<option value="">全部分類</option>` + cats.map(([c, n]) => `<option value="${esc(c)}">${esc(c)}（${n}）</option>`).join('');
  }

  function syncControls() {
    const f = state.f;
    $('#category').value = f.category;
    $('#sort').value = f.sort;
    $('#min-price').value = f.minPrice;
    $('#max-price').value = f.maxPrice;
    $('#min-pct').value = f.minPct;
    $('#min-pct-label').textContent = `${f.minPct}%`;
    $('#channel').value = f.channel;
    $('#in-stock').checked = f.inStock;
    $('#search-clear').hidden = !f.q;
    $$('#source-chips .chip').forEach((c) => c.setAttribute('aria-pressed', f.sources.includes(c.dataset.source)));
    $('#more-dot').hidden = !(f.minPrice !== '' || f.maxPrice !== '' || f.minPct || f.channel !== 'any' || f.inStock);
    $$('.view-toggle .icon-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  }

  // ---------- 收藏 / 購物清單 ----------
  function snapOf(it) {
    return { name: it.name, img: it.img, price: it.price, basePrice: it.basePrice, discount: it.discount, end: it.end, url: it.url };
  }
  function toggleFav(code, btn) {
    const it = state.byCode.get(code);
    if (state.fav[code]) {
      delete state.fav[code];
      toast('已從購物清單移除');
    } else if (it) {
      state.fav[code] = { qty: Math.max(1, it.minQty || 1), addedPrice: it.price, added: Date.now(), snap: snapOf(it) };
      toast('已加入購物清單 ♥');
      const badge = $('#cart-count');
      badge.classList.remove('bump'); void badge.offsetWidth; badge.classList.add('bump');
    }
    LS.set(KEY.fav, state.fav);
    if (btn) {
      const on = !!state.fav[code];
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on);
      btn.classList.remove('pop'); void btn.offsetWidth; btn.classList.add('pop');
    }
    renderCart();
    if (state.f.quick === 'fav') render(false); else renderQuickTabs();
    renderFavAlert();
  }

  function cartRows() {
    return Object.entries(state.fav).map(([code, f]) => {
      const live = state.byCode.get(code);
      const cur = live && !live._ended ? live : null;
      const snap = f.snap || {};
      const price = cur ? cur.price : snap.price;
      const base = cur ? (cur.basePrice || cur.price) : (snap.basePrice || snap.price);
      return { code, f, it: cur, snap, price, base, qty: f.qty || 1, ended: !cur || dueInfo(cur.end)?.ended };
    }).sort((a, b) => (a.ended - b.ended) || (b.f.added || 0) - (a.f.added || 0));
  }

  function renderCart() {
    const rows = cartRows();
    const count = rows.reduce((s, r) => s + r.qty, 0);
    $('#cart-count').hidden = !rows.length;
    $('#cart-count').textContent = count;
    $('#cart-empty').hidden = rows.length > 0;

    let tBase = 0, tPay = 0;
    $('#cart-list').innerHTML = rows.map((r) => {
      const lineBase = (r.base || 0) * r.qty;
      const linePay = (r.price || 0) * r.qty;
      if (!r.ended) { tBase += lineBase; tPay += linePay; }
      const due = r.it ? dueInfo(r.it.end) : null;
      const subs = [];
      if (r.ended) subs.push('<span class="warn">特價已結束／下架</span>');
      else {
        subs.push(`<span>單價 ${money(r.price)}</span>`);
        if (r.base > r.price) subs.push(`<span>省 ${money((r.base - r.price) * r.qty)}</span>`);
        if (due && due.cls) subs.push(`<span class="warn">${esc(due.text.replace(/^.*・/, ''))}</span>`);
        if (r.f.addedPrice && r.price < r.f.addedPrice) subs.push(`<span class="good">比收藏時便宜 ${money(r.f.addedPrice - r.price)}</span>`);
        if (r.it?.minQty > 1 && r.qty < r.it.minQty) subs.push(`<span class="warn">需買 ${r.it.minQty} 件才有折扣</span>`);
        if (r.it?.maxQty > 0 && r.qty > r.it.maxQty) subs.push(`<span class="warn">折扣限購 ${r.it.maxQty} 件</span>`);
      }
      const img = r.it?.img || r.snap.img;
      return `
<li class="cart-item" data-code="${esc(r.code)}">
  ${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span class="ph"></span>'}
  <div>
    <div class="nm">${esc(r.it?.name || r.snap.name || r.code)}</div>
    <div class="sub">${subs.join('')}</div>
  </div>
  <div class="right">
    <span class="line-total">${r.ended ? '—' : money(linePay)}</span>
    <span class="stepper">
      <button type="button" data-cart="dec" aria-label="減少">${r.qty <= 1 ? '🗑' : '−'}</button>
      <span>${r.qty}</span>
      <button type="button" data-cart="inc" aria-label="增加">＋</button>
    </span>
  </div>
</li>`;
    }).join('');

    $('#t-base').textContent = money(tBase);
    $('#t-save').textContent = tBase > tPay ? '-' + money(tBase - tPay) : '$0';
    $('#t-total').textContent = money(tPay);

    const budget = +LS.get(KEY.budget, 0) || 0;
    const bar = $('#budget-bar');
    const note = $('#budget-note');
    if ($('#budget') !== document.activeElement) $('#budget').value = budget || '';
    if (budget > 0) {
      const ratio = tPay / budget;
      bar.style.width = Math.min(100, ratio * 100) + '%';
      bar.className = ratio > 1 ? 'over' : ratio > 0.85 ? 'warn' : '';
      note.innerHTML = ratio > 1
        ? `<span class="over">已超出預算 <b>${money(tPay - budget)}</b></span>，可以減少數量或移除部分商品。`
        : `還剩 <b>${money(budget - tPay)}</b> 可以買（已用 ${Math.round(ratio * 100)}%）`;
    } else {
      bar.style.width = '0'; bar.className = '';
      note.textContent = '設定預算後，會即時顯示還剩多少可以花。';
    }
    state.cartTotals = { tBase, tPay, rows };
  }

  function cartText() {
    const { rows, tPay, tBase } = state.cartTotals || {};
    if (!rows?.length) return '';
    const lines = ['🛒 好市多購物清單'];
    rows.filter((r) => !r.ended).forEach((r, i) => {
      const nm = r.it?.name || r.snap.name;
      const save = r.base > r.price ? `（省${money((r.base - r.price) * r.qty)}）` : '';
      lines.push(`${i + 1}. ${nm} #${r.code}\n   ${money(r.price)} × ${r.qty} = ${money(r.price * r.qty)}${save}`);
    });
    lines.push(`—— 合計 ${money(tPay)}，共省 ${money(tBase - tPay)}`);
    return lines.join('\n');
  }

  function renderFavAlert() {
    const soon = cartRows().filter((r) => r.it && r.it._days != null && r.it._days >= 0 && r.it._days <= 3);
    const el = $('#fav-alert');
    if (!soon.length) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = `<span>⏰ 你收藏的 <b>${soon.length}</b> 件商品將在 3 天內結束特價：${soon.slice(0, 3).map((r) => esc(r.it.name.slice(0, 16))).join('、')}${soon.length > 3 ? '…' : ''}</span>
      <button class="btn btn-ghost btn-sm" type="button" id="alert-open">查看清單</button>`;
  }

  function openCart() {
    $('#cart').classList.add('open');
    $('#cart').setAttribute('aria-hidden', 'false');
    $('#scrim').hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeCart() {
    $('#cart').classList.remove('open');
    $('#cart').setAttribute('aria-hidden', 'true');
    $('#scrim').hidden = true;
    document.body.style.overflow = '';
  }

  // ---------- 商品詳情 / 價格歷史 ----------
  async function loadHistory() {
    if (state.history) return state.history;
    try {
      const res = await fetch('data/prices.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error(res.status);
      state.history = await res.json();
    } catch { state.history = {}; }
    return state.history;
  }

  function chartSVG(points, current) {
    // points: [[date, price], ...]  → 階梯圖，延伸到今天
    const today = new Date().toISOString().slice(0, 10);
    const pts = points.map(([d, p]) => [new Date(d).getTime(), p]);
    if (pts.length && points[points.length - 1][0] < today) pts.push([new Date(today).getTime(), current ?? pts[pts.length - 1][1]]);
    const W = 520, H = 180, P = { l: 52, r: 14, t: 14, b: 26 };
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    let x0 = Math.min(...xs), x1 = Math.max(...xs);
    if (x1 - x0 < DAY) { x0 -= 3 * DAY; x1 += 3 * DAY; }
    let y0 = Math.min(...ys), y1 = Math.max(...ys);
    const pad = Math.max((y1 - y0) * 0.2, y1 * 0.05, 10);
    y0 = Math.max(0, y0 - pad); y1 += pad;
    const X = (x) => P.l + ((x - x0) / (x1 - x0)) * (W - P.l - P.r);
    const Y = (y) => P.t + (1 - (y - y0) / (y1 - y0)) * (H - P.t - P.b);
    let d = '';
    pts.forEach(([x, y], i) => { d += i === 0 ? `M${X(x)},${Y(y)}` : `H${X(x)}V${Y(y)}`; });
    const area = `${d}V${H - P.b}H${X(pts[0][0])}Z`;
    const ticks = [y0, (y0 + y1) / 2, y1].map((v) => `<g><line x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)" stroke-dasharray="3 4"/><text x="${P.l - 8}" y="${Y(v) + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${money(v)}</text></g>`).join('');
    const lab = (t) => { const dt = new Date(t); return `${dt.getMonth() + 1}/${dt.getDate()}`; };
    const dots = points.map(([dd, p]) => `<circle cx="${X(new Date(dd).getTime())}" cy="${Y(p)}" r="3.5" fill="var(--surface)" stroke="var(--red)" stroke-width="2"><title>${dd}：${money(p)}</title></circle>`).join('');
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="價格走勢圖">
      <defs><linearGradient id="ga" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--red)" stop-opacity=".22"/><stop offset="1" stop-color="var(--red)" stop-opacity="0"/></linearGradient></defs>
      ${ticks}
      <path d="${area}" fill="url(#ga)"/>
      <path d="${d}" fill="none" stroke="var(--red)" stroke-width="2.2" stroke-linejoin="round"/>
      ${dots}
      <text x="${P.l}" y="${H - 6}" font-size="11" fill="var(--muted)">${lab(x0)}</text>
      <text x="${W - P.r}" y="${H - 6}" font-size="11" fill="var(--muted)" text-anchor="end">${lab(x1)}</text>
    </svg>`;
  }

  async function openDetail(code) {
    const it = state.byCode.get(code);
    if (!it) return;
    const dlg = $('#detail');
    const due = dueInfo(it.end);
    const fav = !!state.fav[code];
    const body = $('#detail-body');
    const srcs = it.sources.map((s) => SOURCES[s]?.label).filter(Boolean).join('、');
    body.innerHTML = `
      <header class="modal-head"><span class="hint">${esc(it.category)}${it.subCategory ? ' › ' + esc(it.subCategory) : ''}</span><button class="icon-btn" type="button" data-close aria-label="關閉">✕</button></header>
      <div class="detail-top">
        ${it.img ? `<img src="${esc(it.img)}" alt="${esc(it.name)}" referrerpolicy="no-referrer">` : '<span></span>'}
        <div>
          <h2>${esc(it.name)}</h2>
          ${it.en ? `<p class="en">${esc(it.en)}</p>` : ''}
          ${it.note && it.note !== it.name ? `<p class="en">社團回報：${esc(it.note)}</p>` : ''}
          <div class="price-row">${priceRowHTML(it, true)}</div>
          <div class="meta" style="margin-top:.5rem">
            ${due ? `<span class="due ${due.cls}">${ICON_CLOCK}${esc(due.text)}</span>` : ''}
            ${it.minQty > 1 ? `<span class="cond">買 ${it.minQty} 件以上</span>` : ''}
            ${it.maxQty > 0 ? `<span class="cond">限購 ${it.maxQty} 件</span>` : ''}
          </div>
        </div>
      </div>
      <div class="facts">
        <div class="fact"><span>商品編號</span><b>#${esc(it.code)}</b></div>
        <div class="fact"><span>優惠期間</span><b>${it.start ? fmtDate(it.start) : '—'} ~ ${it.end ? fmtDate(it.end) : '—'}</b></div>
        <div class="fact"><span>優惠類型</span><b style="font-family:var(--font);font-size:.88rem">${esc(srcs || '—')}</b></div>
        <div class="fact"><span>評價</span><b>${it.rating ? `★ ${it.rating}（${it.reviews}）` : '—'}</b></div>
      </div>
      <div class="chart-box"><h3>價格走勢</h3><div id="chart-slot"><p class="note">載入中…</p></div></div>
      <div class="detail-actions">
        <button class="btn ${fav ? 'btn-ghost' : 'btn-primary'}" type="button" data-act="fav-detail">${fav ? '♥ 已在清單（點擊移除）' : '♡ 加入購物清單'}</button>
        <button class="btn btn-ghost" type="button" data-act="copy-code">複製編號</button>
        <a class="btn btn-ghost" href="${esc(it.url)}" target="_blank" rel="noopener">到官網看 ↗</a>
      </div>`;
    body.dataset.code = code;
    if (!dlg.open) dlg.showModal();

    const slot = $('#chart-slot');
    if (it._manual) { slot.innerHTML = '<p class="note">社團回報的商品沒有官網價格歷史。</p>'; return; }
    const h = (await loadHistory())[code];
    if (body.dataset.code !== code) return;
    if (!h || !h.p?.length) { slot.innerHTML = '<p class="note">尚無歷史紀錄。</p>'; return; }
    const prices = h.p.map((x) => x[1]);
    const lo = Math.min(...prices), hi = Math.max(...prices);
    slot.innerHTML = chartSVG(h.p, it.price) + `<p class="note">
      首次收錄 ${esc(h.first)}・${h.p.length > 1 ? `歷史最低 <b>${money(lo)}</b>、最高 ${money(hi)}・共 ${h.p.length} 次價格變動` : '目前只有一筆紀錄，之後每天自動更新會累積出完整走勢'}
      ${it.price <= lo && h.p.length > 1 ? '・<b style="color:var(--green)">現在就是歷史最低價！</b>' : ''}</p>`;
  }

  // ---------- 社團貼文匯入 ----------
  let previewRows = [];
  function renderPreview() {
    $('#preview-wrap').hidden = previewRows.length === 0;
    $('#preview-body').innerHTML = previewRows.map((r, i) => {
      const match = r.code && state.byCode.get(r.code);
      return `<tr data-i="${i}">
        <td><input type="checkbox" data-k="on" ${r.on !== false ? 'checked' : ''} aria-label="選取"></td>
        <td><input type="text" data-k="name" value="${esc(r.name)}" placeholder="商品名稱">${match && !match._manual ? `<div class="matched">✓ 對應官網：${esc(match.name.slice(0, 28))}</div>` : ''}</td>
        <td><input type="text" data-k="code" value="${esc(r.code || '')}" inputmode="numeric" placeholder="編號"></td>
        <td><input type="number" data-k="price" value="${r.price ?? ''}" placeholder="特價"></td>
        <td><input type="number" data-k="basePrice" value="${r.basePrice ?? ''}" placeholder="原價"></td>
        <td><input type="date" data-k="endDate" value="${esc(r.endDate || '')}"></td>
        <td><button class="icon-btn" type="button" data-del aria-label="刪除此列">✕</button></td>
      </tr>`;
    }).join('');
  }

  function renderManualSaved() {
    $('#manual-count').textContent = state.manual.length;
    $('#manual-list').innerHTML = state.manual.map((m) => `
      <li><span>${esc(m.name)}${m.price ? `・${money(m.price)}` : ''}${m.end ? `・至 ${fmtDate(m.end)}` : ''}</span>
      <button class="icon-btn" type="button" data-del-manual="${esc(m.id)}" aria-label="刪除">✕</button></li>`).join('') || '<li class="hint">尚未匯入任何資料</li>';
  }

  function endDateToISO(date) {
    // 'YYYY-MM-DD' → 台灣時間當天 23:59:59
    return date ? new Date(`${date}T23:59:59+08:00`).toISOString() : null;
  }

  function commitImport() {
    const rows = previewRows.filter((r) => r.on !== false && (r.name || r.code));
    if (!rows.length) { toast('沒有可加入的資料'); return; }
    let replaced = 0;
    for (const r of rows) {
      const entry = {
        id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        name: r.name.trim(),
        code: (r.code || '').trim(),
        price: r.price ? +r.price : null,
        basePrice: r.basePrice ? +r.basePrice : null,
        end: endDateToISO(r.endDate),
        added: new Date().toISOString().slice(0, 10),
      };
      const dup = state.manual.findIndex((m) => (entry.code && m.code === entry.code) || (!entry.code && m.name === entry.name));
      if (dup >= 0) { state.manual[dup] = { ...entry, id: state.manual[dup].id }; replaced++; } else state.manual.push(entry);
    }
    LS.set(KEY.manual, state.manual);
    previewRows = [];
    $('#import-text').value = '';
    renderPreview();
    rebuild();
    renderManualSaved();
    toast(`已加入 ${rows.length} 件${replaced ? `（更新 ${replaced} 件）` : ''}`);
    $('#import').close();
  }

  // ---------- 重新整合 ----------
  function rebuild() {
    mergeManual();
    state.byCode = new Map(state.items.map((it) => [it.code, it]));
    // 讓收藏的快照保持最新（下架後仍可顯示）
    for (const [code, f] of Object.entries(state.fav)) {
      const it = state.byCode.get(code);
      if (it && !it._ended) f.snap = snapOf(it);
    }
    LS.set(KEY.fav, state.fav);
    renderSourceChips();
    renderCategories();
    render();
    renderCart();
    renderFavAlert();
  }

  // ---------- 事件 ----------
  function bindEvents() {
    let qTimer;
    $('#search').addEventListener('input', (e) => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => { state.f.q = e.target.value; render(); }, 120);
    });
    $('#search-clear').addEventListener('click', () => { $('#search').value = ''; state.f.q = ''; render(); $('#search').focus(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); $('#search').focus(); }
      if (e.key === 'Escape' && $('#cart').classList.contains('open')) closeCart();
    });

    $('#quick-tabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-quick]'); if (!b) return;
      state.f.quick = b.dataset.quick; render();
    });
    $('#source-chips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-source]'); if (!b) return;
      const s = b.dataset.source;
      state.f.sources = state.f.sources.includes(s) ? state.f.sources.filter((x) => x !== s) : [...state.f.sources, s];
      render();
    });
    $('#category').addEventListener('change', (e) => { state.f.category = e.target.value; render(); });
    $('#sort').addEventListener('change', (e) => { state.f.sort = e.target.value; render(); });
    $('#btn-more').addEventListener('click', () => {
      const box = $('#more-filters'); box.hidden = !box.hidden;
      $('#btn-more').setAttribute('aria-expanded', !box.hidden);
    });
    const numInput = (id, key) => $(id).addEventListener('input', (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { state.f[key] = e.target.value; render(); }, 250); });
    numInput('#min-price', 'minPrice');
    numInput('#max-price', 'maxPrice');
    $('#min-pct').addEventListener('input', (e) => { state.f.minPct = +e.target.value; render(); });
    $('#channel').addEventListener('change', (e) => { state.f.channel = e.target.value; render(); });
    $('#in-stock').addEventListener('change', (e) => { state.f.inStock = e.target.checked; render(); });
    const reset = () => { state.f = { ...DEFAULT_FILTERS }; $('#search').value = ''; render(); };
    $('#btn-reset').addEventListener('click', reset);
    $('#empty-reset').addEventListener('click', reset);
    $('#load-more').addEventListener('click', appendMore);
    $$('.view-toggle .icon-btn').forEach((b) => b.addEventListener('click', () => { state.view = b.dataset.view; LS.set(KEY.view, state.view); render(false); }));

    // 自動載入更多（捲到底）
    if ('IntersectionObserver' in window) {
      new IntersectionObserver((ents) => { if (ents[0].isIntersecting && !$('#load-more').hidden) appendMore(); }, { rootMargin: '600px' }).observe($('#load-more'));
    }

    $('#grid').addEventListener('click', async (e) => {
      const el = e.target.closest('[data-act]'); if (!el) return;
      const code = el.closest('.card').dataset.code;
      if (el.dataset.act === 'fav') toggleFav(code, el);
      else if (el.dataset.act === 'detail') openDetail(code);
      else if (el.dataset.act === 'code') { if (await copyText(code)) toast(`已複製商品編號 ${code}`); }
    });

    // 購物清單
    $('#btn-cart').addEventListener('click', openCart);
    $('#scrim').addEventListener('click', closeCart);
    $('#cart [data-close]').addEventListener('click', closeCart);
    $('#fav-alert').addEventListener('click', (e) => { if (e.target.id === 'alert-open') openCart(); });
    $('#cart-list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-cart]'); if (!b) return;
      const code = b.closest('.cart-item').dataset.code;
      const f = state.fav[code]; if (!f) return;
      if (b.dataset.cart === 'inc') f.qty = (f.qty || 1) + 1;
      else if ((f.qty || 1) <= 1) { delete state.fav[code]; render(false); }
      else f.qty -= 1;
      LS.set(KEY.fav, state.fav);
      renderCart(); renderQuickTabs(); renderFavAlert();
    });
    $('#budget').addEventListener('input', (e) => { LS.set(KEY.budget, +e.target.value || 0); renderCart(); });
    $('#btn-copy-list').addEventListener('click', async () => {
      const t = cartText();
      if (!t) return toast('清單是空的');
      if (navigator.share && matchMedia('(pointer: coarse)').matches) {
        try { await navigator.share({ title: '好市多購物清單', text: t }); return; } catch { /* 使用者取消 → 改用複製 */ }
      }
      if (await copyText(t)) toast('已複製清單，可以貼到 LINE 或記事本');
    });
    $('#btn-clear').addEventListener('click', () => {
      if (!Object.keys(state.fav).length) return;
      if (!confirm('確定要清空購物清單嗎？')) return;
      state.fav = {}; LS.set(KEY.fav, state.fav); renderCart(); render(false); renderFavAlert();
    });
    $('#btn-export').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ app: 'costco-deals', v: 1, fav: state.fav, budget: LS.get(KEY.budget, 0), manual: state.manual }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `好市多清單備份-${new Date().toISOString().slice(0, 10)}.json`;
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    $('#btn-restore').addEventListener('click', () => $('#restore-file').click());
    $('#restore-file').addEventListener('change', async (e) => {
      const file = e.target.files[0]; if (!file) return;
      try {
        const j = JSON.parse(await file.text());
        if (j.app !== 'costco-deals') throw new Error();
        state.fav = j.fav || {}; state.manual = j.manual || [];
        LS.set(KEY.fav, state.fav); LS.set(KEY.manual, state.manual); LS.set(KEY.budget, j.budget || 0);
        rebuild(); renderManualSaved(); toast('已還原備份');
      } catch { toast('檔案格式不正確'); }
      e.target.value = '';
    });

    // 詳情
    const detail = $('#detail');
    detail.addEventListener('click', async (e) => {
      if (e.target === detail || e.target.closest('[data-close]')) return detail.close();
      const act = e.target.closest('[data-act]')?.dataset.act;
      const code = $('#detail-body').dataset.code;
      if (act === 'fav-detail') { toggleFav(code, $(`.card[data-code="${CSS.escape(code)}"] .fav`)); openDetail(code); }
      if (act === 'copy-code' && await copyText(code)) toast(`已複製商品編號 ${code}`);
    });

    // 匯入
    const imp = $('#import');
    $('#btn-import').addEventListener('click', () => { renderManualSaved(); imp.showModal(); setTimeout(() => $('#import-text').focus(), 50); });
    imp.addEventListener('click', (e) => {
      if (e.target === imp || e.target.closest('[data-close]')) return imp.close();
      const del = e.target.closest('[data-del]');
      if (del) { previewRows.splice(+del.closest('tr').dataset.i, 1); renderPreview(); }
      const dm = e.target.closest('[data-del-manual]');
      if (dm) { state.manual = state.manual.filter((m) => m.id !== dm.dataset.delManual); LS.set(KEY.manual, state.manual); renderManualSaved(); rebuild(); }
    });
    $('#preview-body').addEventListener('input', (e) => {
      const k = e.target.dataset.k; if (!k) return;
      const r = previewRows[+e.target.closest('tr').dataset.i];
      r[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    });
    $('#preview-body').addEventListener('change', (e) => { if (e.target.dataset.k === 'code') renderPreview(); });
    $('#btn-parse').addEventListener('click', () => {
      const text = $('#import-text').value;
      if (!text.trim()) { toast('請先貼上貼文內容'); return; }
      const rows = window.CommunityParser.parse(text, { knownCodes: state.byCode });
      previewRows = rows.map((r) => ({ ...r, on: true }));
      renderPreview();
      const matched = rows.filter((r) => r.code && state.byCode.has(r.code)).length;
      $('#parse-hint').textContent = rows.length ? `找到 ${rows.length} 件商品${matched ? `，其中 ${matched} 件對應到官網` : ''}，請確認後加入。` : '沒辨識到商品，可以按「手動新增一列」自己輸入。';
    });
    $('#btn-add-row').addEventListener('click', () => { previewRows.push({ name: '', code: '', price: '', basePrice: '', endDate: '', on: true }); renderPreview(); });
    $('#btn-commit').addEventListener('click', commitImport);
    $('#btn-clear-manual').addEventListener('click', () => {
      if (!state.manual.length || !confirm('確定刪除所有社團回報？')) return;
      state.manual = []; LS.set(KEY.manual, state.manual); renderManualSaved(); rebuild();
    });
  }

  // ---------- 啟動 ----------
  async function init() {
    bindEvents();
    $('#grid').innerHTML = Array.from({ length: 8 }, () => '<div class="skeleton"></div>').join('');
    try {
      const res = await fetch('data/deals.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error(res.status);
      state.data = await res.json();
    } catch (err) {
      $('#grid').innerHTML = '';
      $('#result-count').textContent = '資料載入失敗，請稍後重新整理。';
      $('#updated-at').textContent = '資料載入失敗';
      console.error(err);
      return;
    }
    const d = state.data;
    state.baseline = d.items.reduce((m, it) => (!m || (it.firstSeen && it.firstSeen < m) ? it.firstSeen : m), null);
    state.items = d.items.map(enrich);
    state.byCode = new Map(state.items.map((it) => [it.code, it]));

    // 上次造訪後新增的商品
    const seen = LS.get(KEY.seen, null);
    if (seen && seen.codes) {
      const prev = new Set(seen.codes);
      state.items.forEach((it) => { if (!prev.has(it.code) && !it._ended) state.newSinceVisit.add(it.code); });
    }
    if (!seen || seen.updatedAt !== d.updatedAt) {
      LS.set(KEY.seen, { updatedAt: d.updatedAt, codes: state.items.map((it) => it.code) });
    }
    if (state.f.quick === 'since' && !state.newSinceVisit.size) state.f.quick = 'all';

    const hrs = (Date.now() - new Date(d.updatedAt).getTime()) / 36e5;
    $('#updated-at').textContent = `更新於 ${fmtDateTime(d.updatedAt)}・${d.count} 件${hrs > 48 ? '（資料較舊）' : ''}`;
    rebuild();
  }

  init();
})();
