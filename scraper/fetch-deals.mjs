#!/usr/bin/env node
// =========================================================
// 好市多（台灣）特價資料抓取器
// 1. 賣場優惠護照（costco.com.tw/savings 全波段）
//    - 自動從官網 v3 CMS 取得當期所有波段（含即將開始的波段）
//    - 下載各商品官方優惠券 DM 圖，呼叫 scraper/ocr-flyers.py 解析原價/現折/特價
//    - 用官網商品 API 補齊商品圖、分類與官網價對照（快取於 docs/data/flyer-cache.json）
// 2. 官網線上特價（本期特價 / 會員護照 / 價格調降 / 買多省多 / 新品上架）
// 3. 累積價格歷史到 docs/data/prices.json
//
// 使用方式：node scraper/fetch-deals.mjs
// 需求：Node.js 18+、Python 3 + Pillow + tesseract-ocr（若缺 tesseract 會自動跳過 OCR 保留快取）
// =========================================================

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = resolve(ROOT, 'docs/data');
const DEALS_FILE = resolve(DATA_DIR, 'deals.json');
const HISTORY_FILE = resolve(DATA_DIR, 'prices.json');
const FLYER_CACHE_FILE = resolve(DATA_DIR, 'flyer-cache.json');
const OCR_SCRIPT = resolve(ROOT, 'scraper/ocr-flyers.py');

const SITE = 'https://www.costco.com.tw';
const API = `${SITE}/rest/v2/taiwan/products/search`;
const PRODUCT_API = `${SITE}/rest/v2/taiwan/products`;
const CMS_V3 = `${SITE}/rest/v3/taiwan/cms/pages`;
const PAGE_SIZE = 100;
const REQUEST_DELAY_MS = 600;
const HISTORY_KEEP_DAYS = 365;

const SOURCES = [
  { code: 'hot-buys', label: '本期特價' },
  { code: 'Coupon', label: '會員護照優惠' },
  { code: 'hero-lowerprice', label: '價格調降' },
  { code: 'hero-bmsm', label: '買多省多' },
  { code: 'whats-new', label: '新品上架' },
];

const CATEGORY_NAMES = {
  'Food-Dining': '食品飲料',
  'Furniture-Kitchen': '居家廚房',
  'Health-Beauty': '健康美妝',
  'Household-Baby-Toys': '家用品・寶寶玩具',
  'Clothing-Accessories': '服飾配件',
  'Televisions-Appliances': '家電',
  'Sports-Lifestyle': '運動休閒',
  'Digital-Mobile': '3C數位',
  'Business-Delivery': '商業用品',
  'Office-School': '辦公文具',
  'Jewelry-Gold': '珠寶黃金',
  'Asia-Farm': '生鮮農產',
  'Automotive': '汽車用品',
  'Tires': '輪胎',
  'Lawn-Garden': '園藝・庭院',
  'Gift-Cards-Tickets': '禮券票券',
  'Wine-Spirits': '酒類',
  'BazaarVoiceExclusion': '其他',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function taipeiDate(d = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(d);
}

async function fetchJson(url, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (costco-deals-digest; personal use)',
          Accept: 'application/json',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (i === tries) throw err;
      await sleep(1500 * i);
    }
  }
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function pickImage(images = []) {
  const primary = images.filter((i) => i.imageType === 'PRIMARY');
  const img =
    primary.find((i) => i.format === 'product') ||
    primary.find((i) => i.format === 'zoom') ||
    primary.find((i) => i.format === 'thumbnail') ||
    images[0];
  if (!img?.url) return '';
  return img.url.startsWith('http') ? img.url : SITE + img.url;
}

function categoryOf(url = '') {
  const seg = url.split('/').filter(Boolean);
  const top = seg[0] && seg[0] !== 'c' ? seg[0] : '';
  return {
    category: CATEGORY_NAMES[top] || (top ? top.replace(/-/g, ' ') : '其他'),
    subCategory: seg[1] && seg[1] !== 'p' && seg.length > 3 ? seg[1].replace(/-/g, ' ') : '',
  };
}

// ---------- 1. 官網線上商品抓取 ----------
async function fetchCategory(code) {
  const all = [];
  let page = 0;
  let totalPages = 1;
  do {
    const url = `${API}?fields=FULL&lang=zh_TW&curr=TWD&pageSize=${PAGE_SIZE}&currentPage=${page}&category=${encodeURIComponent(code)}`;
    const json = await fetchJson(url);
    all.push(...(json.products || []));
    totalPages = json.pagination?.totalPages ?? 1;
    page++;
    await sleep(REQUEST_DELAY_MS);
  } while (page < totalPages && page < 30);
  return all;
}

function normalizeOnline(p) {
  const price = p.price?.value ?? null;
  const cd = p.couponDiscount || {};
  const discount = p.discountPrice?.value || cd.discountValue || 0;
  let basePrice = p.basePrice?.value ?? null;
  if (price != null && discount && (!basePrice || basePrice <= price)) basePrice = price + discount;
  if (basePrice == null) basePrice = price;

  const decals = (p.decalData || []).map((d) => d.value?.altText || '').join(' ');
  const { category, subCategory } = categoryOf(p.url);

  return {
    code: String(p.code),
    name: (p.name || '').trim(),
    en: (p.englishName || '').trim(),
    url: p.url ? SITE + p.url : `${SITE}/p/${p.code}`,
    img: pickImage(p.images),
    price,
    basePrice,
    discount: discount || 0,
    discountPct: price != null && discount && basePrice ? Math.round((discount / basePrice) * 1000) / 10 : 0,
    hidePrice: !!p.hidePriceValue,
    start: p.discountStartDate || cd.discountStartDate || null,
    end: p.discountEndDate || cd.discountEndDate || null,
    minQty: cd.minQtyDiscount || 0,
    maxQty: cd.maxQtyDiscount || 0,
    category,
    subCategory,
    rating: p.averageRating || 0,
    reviews: p.numberOfReviews || 0,
    inStock: p.stock?.stockLevelStatus !== 'outOfStock',
    onlineOnly: /網路獨家/.test(decals),
    shippingIncluded: !!p.shippingIncluded,
    sources: [],
  };
}

// ---------- 2. 賣場優惠護照（v3 CMS + 官方 DM OCR） ----------
function collectHtmlStrings(obj, out = []) {
  if (!obj) return out;
  if (typeof obj === 'string') {
    if (obj.includes('<')) out.push(obj);
    return out;
  }
  if (Array.isArray(obj)) obj.forEach((x) => collectHtmlStrings(x, out));
  else if (typeof obj === 'object') Object.values(obj).forEach((x) => collectHtmlStrings(x, out));
  return out;
}

function parseWaveRange(label) {
  // 例：「平日限定 2026/12/21 ~ 2027/01/15」或「新春年貨 2027/01/04 ~ 01/31」
  const m = label.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s*[~～-]\s*(?:(\d{4})\/)?(\d{1,2})\/(\d{1,2})/);
  if (!m) return null;
  const sy = +m[1], sm = +m[2], sd = +m[3];
  const em = +m[5], ed = +m[6];
  const ey = m[4] ? +m[4] : (em < sm ? sy + 1 : sy);
  const pad = (n) => String(n).padStart(2, '0');
  const startDate = `${sy}-${pad(sm)}-${pad(sd)}`;
  const endDate = `${ey}-${pad(em)}-${pad(ed)}`;
  const rawName = label.replace(m[0], '').trim();
  const shortTag = rawName === '優惠期間' ? '四週優惠' : rawName;
  const displayName = rawName === '平日限定' ? '平日限定（週一至週五）' : shortTag;
  return {
    name: displayName,
    shortTag,
    rangeText: `${sm}/${sd}—${em}/${ed}`,
    startDate,
    endDate,
    start: new Date(`${startDate}T00:00:00+08:00`).toISOString(),
    end: new Date(`${endDate}T23:59:59+08:00`).toISOString(),
  };
}

function extractCodesFromHref(href = '') {
  const pm = href.match(/\/p\/(\d+)/);
  if (pm) return [pm[1]];
  const sm = href.match(/text=([^&]+)/);
  if (sm) {
    const decoded = decodeURIComponent(sm[1]);
    return [...decoded.matchAll(/\b(\d{5,8})\b/g)].map((x) => x[1]);
  }
  return [];
}

function inferCategoryFromName(name = '') {
  if (/電視|冰箱|洗衣|烘衣|除濕|清淨|吸塵|微波|氣炸|烤箱|咖啡機|刮鬍|吹風機|電子鍋|電鍋|保溫|檯燈|燈泡|延長線|音響|唱盤|電暖|掃地|烘碗|冰箱|冷凍櫃/.test(name)) return '家電';
  if (/螢幕|電腦|筆電|滑鼠|鍵盤|耳機|喇叭|充電|電池|硬碟|記憶卡|平板|手錶|攝影|相機|投影|路由器|網路|手機/.test(name)) return '3C數位';
  if (/酒|威士忌|啤酒|紅酒|白酒|清酒|梅酒|燒酎|香檳|氣泡酒/.test(name)) return '酒類';
  if (/衛生紙|紙巾|洗衣|洗碗|清潔|漂白|柔衣|濕紙巾|尿布|紙尿褲|保鮮膜|垃圾袋|牙膏|牙刷|牙線|漱口|沐浴|洗髮|護髮|洗面|香皂|芳香|貓砂|狗|貓|寵物|飼料/.test(name)) return '家用品・寶寶玩具';
  if (/益生菌|魚油|維他命|維生素|葉黃素|膠原|鈣|滴雞精|雞精|人蔘|西洋蔘|靈芝|保健|貼布|眼藥|面膜|乳液|面霜|精華|防曬|護唇|保養|化粧水|化妝水|卸妝/.test(name)) return '健康美妝';
  if (/鍋|床包|被套|枕頭|毛巾|浴巾|毯|椅|桌|櫃|收納|保鮮盒|砧板|餐具|濾心|濾水|廚|淨水/.test(name)) return '居家廚房';
  if (/衣|褲|外套|鞋|襪|帽|包|太陽眼鏡|墨鏡|洋裝|內衣|內褲|圍巾|羽絨|襯衫|背心/.test(name)) return '服飾配件';
  if (/黃金|鑽石|項鍊|手鍊|戒指|耳環|K金/.test(name)) return '珠寶黃金';
  if (/輪胎|機油|雨刷|汽車|行車/.test(name)) return '汽車用品';
  if (/帳篷|露營|運動|健身|單車|球|泳|行李箱|登山/.test(name)) return '運動休閒';
  return '食品飲料';
}

function runOcr(entries) {
  if (!entries.length) return Promise.resolve({});
  return new Promise((resolvePromise) => {
    const child = spawn('python3', [OCR_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', () => resolvePromise({}));
    child.on('close', (code) => {
      if (code !== 0) {
        console.warn('  ⚠ OCR 失敗，略過新圖片解析：', err.trim().slice(0, 200));
        return resolvePromise({});
      }
      try {
        resolvePromise(JSON.parse(out));
      } catch {
        resolvePromise({});
      }
    });
    child.stdin.end(JSON.stringify(entries));
  });
}

async function fetchProductBrief(code) {
  try {
    const url = `${PRODUCT_API}/${encodeURIComponent(code)}?fields=FULL&lang=zh_TW&curr=TWD`;
    const p = await fetchJson(url, 2);
    const { category, subCategory } = categoryOf(p.url);
    return {
      name: (p.name || '').trim(),
      en: (p.englishName || '').trim(),
      img: pickImage(p.images),
      url: p.url ? SITE + p.url : `${SITE}/p/${code}`,
      category,
      subCategory,
      onlinePrice: p.price?.value ?? null,
      onlineBasePrice: p.basePrice?.value ?? null,
      onlineDiscount: p.discountPrice?.value || p.couponDiscount?.discountValue || 0,
      rating: p.averageRating || 0,
      reviews: p.numberOfReviews || 0,
    };
  } catch {
    return null;
  }
}

async function fetchPassport(onlineByCode, today) {
  console.log('抓取「賣場優惠護照」總覽 (/savings) ...');
  const cache = await readJson(FLYER_CACHE_FILE, { flyers: {}, products: {} });
  cache.flyers = cache.flyers || {};
  cache.products = cache.products || {};

  let savings;
  try {
    savings = await fetchJson(`${CMS_V3}?pageType=ContentPage&pageLabelOrId=savings&lang=zh_TW`);
  } catch (err) {
    console.warn(`  ⚠ 無法取得護照頁：${err.message}`);
    return null;
  }

  const menuHtml = collectHtmlStrings(savings).find((h) => h.includes('mvm-sticky-menu')) || '';
  const waveDefs = [];
  const seenSlugs = new Set();
  for (const m of menuHtml.matchAll(/<a[^>]+href="\/content\/([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const slug = m[1].trim();
    if (seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    const label = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const range = parseWaveRange(label);
    if (!range) continue; // 略過「敬請期待」
    waveDefs.push({ id: slug, rawLabel: label, ...range });
  }
  console.log(`  找到 ${waveDefs.length} 個護照波段`);

  const rawEntries = [];
  for (const w of waveDefs) {
    let pageJson;
    try {
      pageJson = await fetchJson(`${CMS_V3}?pageType=ContentPage&pageLabelOrId=${encodeURIComponent(w.id)}&lang=zh_TW`);
    } catch (err) {
      console.warn(`  ✗ 波段 ${w.id} 抓取失敗：${err.message}`);
      continue;
    }
    const html = collectHtmlStrings(pageJson).join('\n');
    const seenImgs = new Set();
    let count = 0;
    for (const m of html.matchAll(/<div[^>]*col-xs-6[^>]*>([\s\S]*?)<\/div>/g)) {
      const inner = m[1];
      const imgM = inner.match(/src="(\/mediapermalink\/[0-9]{8,}_[0-9]+)"/);
      if (!imgM || seenImgs.has(imgM[1])) continue;
      seenImgs.add(imgM[1]);
      const altM = inner.match(/alt="([^"]*)"/);
      const hrefM = inner.match(/href="([^"]+)"/);
      const flyerKey = imgM[1].replace(/^\/mediapermalink\//, '');
      const codes = extractCodesFromHref(hrefM?.[1] || '');
      rawEntries.push({
        wave: w,
        flyerKey,
        flyerImg: SITE + imgM[1],
        alt: (altM?.[1] || '').trim(),
        href: hrefM?.[1] || '',
        code: codes[0] || flyerKey,
        allCodes: codes,
      });
      count++;
    }
    console.log(`  ✓ ${w.shortTag} (${w.rangeText})：${count} 件`);
    await sleep(300);
  }

  // OCR only flyers not yet cached (or previously errored)
  const toOcr = [];
  const queued = new Set();
  for (const e of rawEntries) {
    const c = cache.flyers[e.flyerKey];
    if ((!c || c.error) && !queued.has(e.flyerKey)) {
      queued.add(e.flyerKey);
      toOcr.push({ key: e.flyerKey, url: e.flyerImg });
    }
  }
  if (toOcr.length) {
    console.log(`解析 ${toOcr.length} 張新官方優惠券圖片價格 ...`);
    const ocrRes = await runOcr(toOcr);
    for (const [k, v] of Object.entries(ocrRes)) {
      cache.flyers[k] = { ...v, seen: today };
    }
  }
  for (const e of rawEntries) {
    if (cache.flyers[e.flyerKey]) cache.flyers[e.flyerKey].seen = today;
  }

  // Enrich missing product metadata (clean photo, category, online price) with polite concurrency
  const missingCodes = [
    ...new Set(
      rawEntries
        .map((e) => e.code)
        .filter((c) => /^\d{5,8}$/.test(c) && !onlineByCode.has(c) && !cache.products[c])
    ),
  ];
  if (missingCodes.length) {
    console.log(`補抓 ${missingCodes.length} 件護照商品分類與商品圖 ...`);
    const CONCURRENCY = 5;
    for (let i = 0; i < missingCodes.length; i += CONCURRENCY) {
      const batch = missingCodes.slice(i, i + CONCURRENCY);
      const res = await Promise.all(batch.map((c) => fetchProductBrief(c)));
      batch.forEach((c, idx) => {
        cache.products[c] = res[idx] ? { ...res[idx], seen: today } : { missing: true, seen: today };
      });
      await sleep(250);
    }
  }

  // Assemble normalized passport items
  const passportItems = rawEntries.map((e) => {
    const f = cache.flyers[e.flyerKey] || {};
    const online = onlineByCode.get(e.code);
    const brief = cache.products[e.code];
    const prod = online || (brief && !brief.missing ? brief : null);

    let price = f.price ?? null;
    let basePrice = f.basePrice ?? null;
    let discount = f.discount ?? 0;
    const onlineOnly = !!f.onlineOnly;

    // 若是「僅限線上購物」且官網有即時價，以官網即時價校驗補齊
    if (onlineOnly && online && online.price != null) {
      if (price == null) price = online.price;
      if (basePrice == null) basePrice = online.basePrice;
      if (!discount && online.discount) discount = online.discount;
    }
    if (price != null && basePrice == null && discount > 0) basePrice = price + discount;
    if (basePrice != null && price == null && discount > 0 && basePrice > discount) price = basePrice - discount;
    let discountPct =
      price != null && basePrice && discount > 0 ? Math.round((discount / basePrice) * 1000) / 10 : 0;
    if (discountPct > 55) {
      price = null; basePrice = null; discount = 0; discountPct = 0;
    }

    const KNOWN_CATS = new Set(Object.values(CATEGORY_NAMES));
    const name = e.alt || prod?.name || `商品 #${e.code}`;
    const category =
      prod?.category && KNOWN_CATS.has(prod.category) && prod.category !== '其他'
        ? prod.category
        : inferCategoryFromName(name);

    return {
      id: `p_${e.wave.id}_${e.flyerKey}`,
      code: e.code,
      allCodes: e.allCodes,
      name,
      en: prod?.en || '',
      url: e.href || prod?.url || `${SITE}/p/${e.code}`,
      img: prod?.img || e.flyerImg,
      flyerImg: e.flyerImg,
      price,
      basePrice,
      discount,
      discountPct,
      specialPrice: !!f.specialPrice,
      onlineOnly,
      onlinePrice: online?.price ?? (brief && !brief.missing ? brief.onlinePrice : null) ?? null,
      category,
      subCategory: prod?.subCategory || '',
      rating: prod?.rating || 0,
      reviews: prod?.reviews || 0,
      waveId: e.wave.id,
      waveName: e.wave.name,
      shortTag: e.wave.shortTag,
      rangeText: e.wave.rangeText,
      startDate: e.wave.startDate,
      endDate: e.wave.endDate,
      start: e.wave.start,
      end: e.wave.end,
      upcoming: e.wave.startDate > today,
      isPassport: true,
    };
  });

  // Prune old cache entries (> 120 days)
  const cutoff = taipeiDate(new Date(Date.now() - 120 * 864e5));
  for (const [k, v] of Object.entries(cache.flyers)) if (v.seen && v.seen < cutoff) delete cache.flyers[k];
  for (const [k, v] of Object.entries(cache.products)) if (v.seen && v.seen < cutoff) delete cache.products[k];
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(FLYER_CACHE_FILE, JSON.stringify(cache));

  const waves = waveDefs.map((w) => {
    const list = passportItems.filter((it) => it.waveId === w.id);
    const storeCount = list.filter((it) => !it.onlineOnly).length;
    return {
      id: w.id,
      name: w.name,
      shortTag: w.shortTag,
      rangeText: w.rangeText,
      startDate: w.startDate,
      endDate: w.endDate,
      start: w.start,
      end: w.end,
      upcoming: w.startDate > today,
      total: list.length,
      storeCount,
      onlineCount: list.length - storeCount,
    };
  });

  const starts = waves.map((w) => w.startDate).sort();
  const ends = waves.map((w) => w.endDate).sort();
  const fmtMD = (iso) => {
    const [, m, d] = iso.split('-');
    return `${+m}/${+d}`;
  };
  const periodText = starts.length ? `${fmtMD(starts[0])} — ${fmtMD(ends[ends.length - 1])}` : '';
  const maxPct = Math.round(Math.max(0, ...passportItems.map((it) => it.discountPct || 0)));

  return {
    periodText,
    maxPct,
    totalCount: passportItems.length,
    storeCount: passportItems.filter((it) => !it.onlineOnly).length,
    onlineCount: passportItems.filter((it) => it.onlineOnly).length,
    waves,
    items: passportItems,
  };
}

async function main() {
  const today = taipeiDate();
  console.log(`== 好市多特價抓取 ${today} ==`);

  const byCode = new Map();
  const sourceCounts = {};

  for (const src of SOURCES) {
    console.log(`抓取「${src.label}」(${src.code}) ...`);
    let list = [];
    try {
      list = await fetchCategory(src.code);
    } catch (err) {
      console.error(`  ✗ 放棄 ${src.code}：${err.message}`);
      continue;
    }
    sourceCounts[src.code] = list.length;
    console.log(`  ✓ ${list.length} 件`);
    for (const raw of list) {
      const item = byCode.get(String(raw.code)) || normalizeOnline(raw);
      if (!item.sources.includes(src.code)) item.sources.push(src.code);
      byCode.set(item.code, item);
    }
  }

  const passport = await fetchPassport(byCode, today);

  if (byCode.size === 0 && (!passport || passport.items.length === 0)) {
    console.error('完全沒抓到資料，保留舊檔案不覆蓋。');
    process.exit(1);
  }

  // ---------- 價格歷史（官網 + 賣場護照都記錄） ----------
  const history = await readJson(HISTORY_FILE, {});
  const recordHistory = (key, name, price) => {
    const h = history[key] || { first: today, p: [] };
    h.name = name;
    h.last = today;
    const lastPoint = h.p[h.p.length - 1];
    if (price != null && (!lastPoint || lastPoint[1] !== price)) {
      h.p.push([today, price]);
    }
    history[key] = h;
    const prev = h.p.length >= 2 ? h.p[h.p.length - 2][1] : null;
    const lowest = h.p.length ? Math.min(...h.p.map((x) => x[1])) : null;
    return { firstSeen: h.first, prevPrice: prev, lowest };
  };

  for (const item of byCode.values()) {
    Object.assign(item, recordHistory(item.code, item.name, item.price));
  }
  if (passport) {
    for (const item of passport.items) {
      const hKey = item.onlineOnly ? item.code : `whs_${item.code}`;
      Object.assign(item, recordHistory(hKey, item.name, item.price));
    }
  }

  const cutoff = taipeiDate(new Date(Date.now() - HISTORY_KEEP_DAYS * 864e5));
  for (const [code, h] of Object.entries(history)) {
    if (h.last < cutoff) delete history[code];
  }

  const items = [...byCode.values()].sort((a, b) => b.discount - a.discount);
  const out = {
    updatedAt: new Date().toISOString(),
    site: SITE,
    sources: SOURCES.map((s) => ({ ...s, count: sourceCounts[s.code] || 0 })),
    count: items.length,
    passport,
    items,
  };

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(DEALS_FILE, JSON.stringify(out));
  await writeFile(HISTORY_FILE, JSON.stringify(history));
  console.log(
    `完成：賣場護照 ${passport?.totalCount || 0} 件（賣場 ${passport?.storeCount || 0} / 線上 ${passport?.onlineCount || 0}）+ 官網 ${items.length} 件 → docs/data/deals.json`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
