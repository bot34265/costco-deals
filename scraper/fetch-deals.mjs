#!/usr/bin/env node
// =========================================================
// 好市多（台灣）特價資料抓取器
// - 從 costco.com.tw 官網公開的商品搜尋 API 抓各個優惠清單
// - 整理成網頁用的 docs/data/deals.json
// - 累積價格歷史到 docs/data/history.json（只在價格變動時新增一筆）
// 使用方式：node scraper/fetch-deals.mjs
// 需求：Node.js 18+（內建 fetch），無其他套件
// =========================================================

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = resolve(ROOT, 'docs/data');
const DEALS_FILE = resolve(DATA_DIR, 'deals.json');
const HISTORY_FILE = resolve(DATA_DIR, 'prices.json');

const SITE = 'https://www.costco.com.tw';
const API = `${SITE}/rest/v2/taiwan/products/search`;
const PAGE_SIZE = 100;
const REQUEST_DELAY_MS = 800; // 每次請求間隔，避免造成官網負擔
const HISTORY_KEEP_DAYS = 365; // 超過一年沒出現的商品從歷史移除

// 要抓的官網清單（code = 官網 /c/<code> 分類代碼）
const SOURCES = [
  { code: 'hot-buys', label: '本期特價' },
  { code: 'Coupon', label: '會員護照優惠' },
  { code: 'hero-lowerprice', label: '價格調降' },
  { code: 'hero-bmsm', label: '買多省多' },
  { code: 'whats-new', label: '新品上架' },
];

// 官網網址第一層分類 → 中文名稱
const CATEGORY_NAMES = {
  'Food-Dining': '美食饗宴',
  'Furniture-Kitchen': '家具寢飾・廚房',
  'Health-Beauty': '美容保健',
  'Household-Baby-Toys': '居家清潔・母嬰玩具',
  'Clothing-Accessories': '服飾配件',
  'Televisions-Appliances': '家電影音',
  'Sports-Lifestyle': '運動休閒・戶外',
  'Digital-Mobile': '3C數位',
  'Business-Delivery': '商業用品',
  'Office-School': '辦公文具',
  'Jewelry-Gold': '珠寶黃金',
  'Asia-Farm': '生鮮農產',
  'Automotive': '汽車用品',
  'Tires': '輪胎',
  'Lawn-Garden': '園藝・庭院',
  'Gift-Cards-Tickets': '禮券票券',
  'BazaarVoiceExclusion': '其他',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 以台灣時間取得 YYYY-MM-DD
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
      console.warn(`  第 ${i} 次失敗：${err.message}`);
      if (i === tries) throw err;
      await sleep(2000 * i);
    }
  }
}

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

function normalize(p) {
  const price = p.price?.value ?? null;
  const cd = p.couponDiscount || {};
  const discount = p.discountPrice?.value || cd.discountValue || 0;
  // basePrice = 原價；只有售價存在時才用 售價 + 折扣 回推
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
    minQty: cd.minQtyDiscount || 0, // 需購買滿 N 件才有折扣
    maxQty: cd.maxQtyDiscount || 0, // 折扣限購 N 件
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

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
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
      const item = byCode.get(String(raw.code)) || normalize(raw);
      if (!item.sources.includes(src.code)) item.sources.push(src.code);
      byCode.set(item.code, item);
    }
  }

  if (byCode.size === 0) {
    console.error('完全沒抓到資料，保留舊檔案不覆蓋。');
    process.exit(1);
  }

  // ---------- 價格歷史 ----------
  const history = await readJson(HISTORY_FILE, {});
  for (const item of byCode.values()) {
    const h = history[item.code] || { first: today, p: [] };
    h.name = item.name;
    h.last = today;
    const lastPoint = h.p[h.p.length - 1];
    if (item.price != null && (!lastPoint || lastPoint[1] !== item.price)) {
      h.p.push([today, item.price]);
    }
    history[item.code] = h;

    // 給網頁用的摘要
    item.firstSeen = h.first;
    const prev = h.p.length >= 2 ? h.p[h.p.length - 2][1] : null;
    item.prevPrice = prev;
    item.lowest = h.p.length ? Math.min(...h.p.map((x) => x[1])) : null;
  }
  // 清理太久沒出現的商品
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
    items,
  };

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(DEALS_FILE, JSON.stringify(out));
  await writeFile(HISTORY_FILE, JSON.stringify(history));
  console.log(`完成：共 ${items.length} 件商品 → docs/data/deals.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
