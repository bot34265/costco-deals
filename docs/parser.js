/* =========================================================
   社團貼文解析器
   把從 FB 社團／LINE／網路複製來的特價文字，解析成
   [{ name, code, price, basePrice, endDate }]
   規則盡量寬鬆，解析結果會再讓使用者確認、修改。
   ========================================================= */
(function (root) {
  'use strict';

  const NUM = '(\\d{1,3}(?:,\\d{3})+|\\d+)';
  const toNum = (s) => (s == null ? null : +String(s).replace(/,/g, ''));

  const RE = {
    code: /(?:商品編號|商品代號|編號|品號|貨號|代碼|item\s*(?:no\.?|#)?|#)\s*[:：]?\s*(\d{5,7})(?!\d)/i,
    looseCode: /(?:^|[^\d$＄.,])(\d{6,7})(?![\d元,.])/,
    sale: new RegExp(`(?:特價|優惠價|折後價?|會員價|現在|只要|活動價|售價)\\s*[:：]?\\s*(?:NT)?[$＄]?\\s*${NUM}`, 'i'),
    base: new RegExp(`(?:原價|原售價|定價|一般價|平常價?|原本)\\s*[:：]?\\s*(?:NT)?[$＄]?\\s*${NUM}`, 'i'),
    off: new RegExp(`(?:現折|折價|折抵|折扣|折|省下?|優惠)\\s*[:：]?\\s*(?:NT)?[$＄]?\\s*${NUM}(?!\\s*[%％])`, 'i'),
    arrow: new RegExp(`(?:NT)?[$＄]?\\s*${NUM}\\s*元?\\s*(?:→|->|➡️?|⇒|=>|變|降到?)\\s*(?:NT)?[$＄]?\\s*${NUM}\\s*元?`),
    money: new RegExp(`(?:NT)?[$＄]\\s*${NUM}|${NUM}\\s*元`, 'g'),
    range: /(?:(\d{4})[/.-])?(\d{1,2})[/.月-](\d{1,2})日?\s*(?:\([^)]*\)|（[^）]*）)?\s*[-~～至到—–]+\s*(?:(\d{4})[/.-])?(\d{1,2})[/.月-](\d{1,2})/,
    until: /(?:至|到|截止|期限|~|～)\s*(?:(\d{4})[/.-])?(\d{1,2})[/.月-](\d{1,2})/,
    priceLike: /[$＄]\s*\d|\d\s*元|特價|原價|折/,
  };

  function inferYear(month, day, now) {
    // 沒寫年份：以「最接近今天的未來/近期日期」推算（跨年時 1 月算明年）
    const y = now.getFullYear();
    const cand = [y - 1, y, y + 1].map((yy) => new Date(yy, month - 1, day));
    cand.sort((a, b) => Math.abs(a - now - 30 * 864e5) - Math.abs(b - now - 30 * 864e5));
    return cand[0].getFullYear();
  }
  const pad = (n) => String(n).padStart(2, '0');

  function parseEnd(text, now) {
    let m = text.match(RE.range);
    let y, mo, d;
    if (m) { y = m[4] || m[1]; mo = +m[5]; d = +m[6]; }
    else if ((m = text.match(RE.until))) { y = m[1]; mo = +m[2]; d = +m[3]; }
    else return '';
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return '';
    const year = y ? +y : inferYear(mo, d, now);
    return `${year}-${pad(mo)}-${pad(d)}`;
  }

  function cleanName(line) {
    return line
      .replace(/#\S+/g, ' ')                               // hashtag
      .replace(RE.range, ' ').replace(RE.until, ' ')
      .replace(/(?:商品編號|編號|品號|貨號)\s*[:：]?\s*\d+/g, ' ')
      .replace(new RegExp(`(?:特價|優惠價|原價|定價|現折|折價|折|省下?|只要|售價)\\s*[:：]?\\s*(?:NT)?[$＄]?\\s*${NUM}\\s*元?`, 'g'), ' ')
      .replace(RE.arrow, ' ')
      .replace(new RegExp(`(?:NT)?[$＄]\\s*${NUM}|${NUM}\\s*元`, 'g'), ' ')
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ') // emoji
      .replace(/^[\s•·*★☆✅✔👉🔥\-–—]*(?:\d{1,2}\s*[.、)）]\s*)?/, '')
      .replace(/[|｜,，:：\-–—~～]+\s*$/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function parseBlock(block, now, knownCodes) {
    const text = block.replace(/\s+/g, ' ');
    let code = (text.match(RE.code) || [])[1] || '';
    if (!code) {
      const lc = text.match(RE.looseCode);
      if (lc) code = lc[1];
    }

    let price = toNum((text.match(RE.sale) || [])[1]);
    let base = toNum((text.match(RE.base) || [])[1]);
    let off = toNum((text.match(RE.off) || [])[1]);

    const arrow = text.match(RE.arrow);
    if (arrow) { base = base ?? toNum(arrow[1]); price = price ?? toNum(arrow[2]); }

    if (price == null || base == null) {
      const all = [...text.matchAll(RE.money)].map((m) => toNum(m[1] || m[2])).filter((n) => n > 0 && String(n) !== code);
      const uniq = [...new Set(all)];
      if (uniq.length >= 3) {
        // 找 a - b = c 的組合
        outer: for (const a of uniq) for (const b of uniq) if (a !== b && uniq.includes(a - b) && a - b !== b) {
          base = base ?? a; off = off ?? b; price = price ?? a - b; break outer;
        }
      }
      if ((price == null || base == null) && uniq.length >= 2 && off == null) {
        const sorted = [...uniq].sort((x, y) => y - x);
        base = base ?? sorted[0];
        price = price ?? sorted[1];
      } else if (price == null && base == null && off != null) {
        // 例：「$16,499 折$3,400」→ 另一個金額當原價
        const other = uniq.filter((n) => n !== off).sort((x, y) => y - x)[0];
        if (other > off) base = other;
      } else if (price == null && base == null && uniq.length === 1) {
        price = uniq[0];
      }
    }
    if (price == null && base != null && off != null) price = base - off;
    if (base == null && price != null && off != null) base = price + off;
    if (price != null && base != null && price > base) [price, base] = [base, price];

    // 名稱：第一個看起來像商品名的行
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    let name = '';
    for (const l of lines) {
      const n = cleanName(l);
      if (n.length >= 2 && /[\p{L}]/u.test(n) && !/^(?:優惠|特價|期間|活動|原價|價格|日期)/.test(n)) { name = n; break; }
    }
    if (code && knownCodes?.get) {
      const k = knownCodes.get(code);
      if (k && !k._manual && (!name || name.length < 4)) name = k.name;
    }

    const endDate = parseEnd(text, now);
    if (!name && !code) return null;
    if (price == null && !code && !endDate) return null; // 不像商品資訊
    return { name: name.slice(0, 80), code, price, basePrice: base, endDate };
  }

  function splitBlocks(text) {
    const norm = text.replace(/\r/g, '').normalize('NFKC');
    let blocks = norm.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
    // 若同一個區塊有多行都有價格，且每行都有名稱 → 一行一件
    const out = [];
    for (const b of blocks) {
      const lines = b.split('\n').filter((l) => l.trim());
      const priced = lines.filter((l) => RE.priceLike.test(l) && cleanName(l).length >= 2);
      if (lines.length > 1 && priced.length >= 2 && priced.length >= lines.length - 1) {
        out.push(...lines);
      } else if (lines.length > 6 && lines.filter((l) => RE.code.test(l)).length >= 2) {
        // 長區塊中有多個商品編號 → 以編號行切段
        let cur = [];
        for (const l of lines) {
          if (RE.code.test(l) && cur.some((c) => RE.code.test(c))) { out.push(cur.join('\n')); cur = []; }
          cur.push(l);
        }
        if (cur.length) out.push(cur.join('\n'));
      } else out.push(b);
    }
    return out;
  }

  function parse(text, opts = {}) {
    const now = opts.now || new Date();
    const res = [];
    const seen = new Set();
    for (const b of splitBlocks(text || '')) {
      const r = parseBlock(b, now, opts.knownCodes);
      if (!r) continue;
      const key = r.code || r.name;
      if (seen.has(key)) continue;
      seen.add(key);
      res.push(r);
    }
    return res;
  }

  const api = { parse };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CommunityParser = api;
})(typeof window !== 'undefined' ? window : globalThis);
