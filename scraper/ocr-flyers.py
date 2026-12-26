#!/usr/bin/env python3
"""
解析好市多台灣官方優惠護照 DM 圖（500x500）：
  1. 右上角橘色標章 → onlineOnly（僅限好市多線上購物）
  2. 以價格區「水平分隔線」定位精準欄位（支援單欄與多規格並排欄）：
     - 分隔線上方紅色大字 → discount（現折）
     - 紅字上方黑色大字   → basePrice（原價）
     - 分隔線下方黑色大字 → price（特價）
  3. 若無分隔線：偵測左上角藍色大字「專案活動售價」或獨立紅色折價
  4. 以 basePrice - discount == price 互相校驗

用法：
  echo '[{"key":"...","url":"..."}]' | python3 scraper/ocr-flyers.py
"""

import concurrent.futures
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from PIL import Image

UA = "Mozilla/5.0 (costco-deals-digest; personal use)"
TESS_ENV = {**os.environ, "OMP_THREAD_LIMIT": "1"}


def download(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.read()


def trim_bbox(mask: Image.Image, pad: int = 4):
    """Trim white margins around dark (0) pixels; return None if empty."""
    inv = mask.point(lambda p: 255 - p)
    bb = inv.getbbox()
    if not bb:
        return None
    w, h = mask.size
    return mask.crop((max(0, bb[0] - pad), max(0, bb[1] - pad), min(w, bb[2] + pad), min(h, bb[3] + pad)))


def ocr_mask(mask: Image.Image, psm: int = 8) -> str:
    trimmed = trim_bbox(mask, pad=6)
    if trimmed is None:
        return ""
    w, h = trimmed.size
    if w < 6 or h < 10:
        return ""
    scale = 3 if h < 45 else 2
    canvas = Image.new("L", (w * scale + 60, h * scale + 60), 255)
    canvas.paste(trimmed.resize((w * scale, h * scale), Image.LANCZOS), (30, 30))
    with tempfile.NamedTemporaryFile(suffix=".png") as f:
        canvas.save(f.name)
        out = subprocess.check_output(
            [
                "tesseract",
                f.name,
                "stdout",
                "--psm",
                str(psm),
                "-c",
                "tessedit_char_whitelist=0123456789,-",
            ],
            stderr=subprocess.DEVNULL,
            env=TESS_ENV,
        ).decode("utf-8", errors="ignore")
    return out.strip()


def parse_int(text: str):
    nums = [int(x.replace(",", "")) for x in re.findall(r"\d{1,3}(?:,\d{3})+|\d+", text)]
    if not nums:
        return None
    # Prefer the longest number token
    return max(nums, key=lambda n: len(str(n)))


def ocr_int(mask: Image.Image, psm: int = 8):
    return parse_int(ocr_mask(mask, psm=psm))


def strip_leading_dollar(mask: Image.Image) -> Image.Image:
    """Drop a small detached '$' glyph sitting to the left of the tall sale digits."""
    trimmed = trim_bbox(mask, pad=0)
    if trimmed is None:
        return mask
    w, h = trimmed.size
    px = trimmed.load()
    col_has = [any(px[x, y] == 0 for y in range(h)) for x in range(w)]
    segments = []
    in_seg = False
    s0 = 0
    for x, has in enumerate(col_has):
        if has and not in_seg:
            s0 = x
            in_seg = True
        elif not has and in_seg:
            segments.append((s0, x))
            in_seg = False
    if in_seg:
        segments.append((s0, w))

    if len(segments) >= 2:
        a0, a1 = segments[0]
        ys = [y for x in range(a0, a1) for y in range(h) if px[x, y] == 0]
        seg_h = (max(ys) - min(ys) + 1) if ys else 0
        if seg_h < h * 0.68 and (a1 - a0) < w * 0.28:
            return trimmed.crop((segments[1][0], 0, w, h))
    return trimmed


def find_divider_segments(px, w: int, h: int):
    """Find horizontal thin dark/gray divider lines in bottom-right / bottom-center."""
    y0, y1 = int(h * 0.65), int(h * 0.89)
    x0, x1 = int(w * 0.35), int(w * 0.99)
    candidates = []
    for y in range(y0, y1):
        run_start = None
        for x in range(x0, x1):
            r, g, b = px[x, y]
            dark = r < 185 and g < 185 and b < 185 and abs(r - b) < 35
            if dark:
                if run_start is None:
                    run_start = x
            else:
                if run_start is not None and (x - run_start) >= 60:
                    candidates.append((y, run_start, x))
                run_start = None
        if run_start is not None and (x1 - run_start) >= 60:
            candidates.append((y, run_start, x1))

    good = []
    for y, lx0, lx1 in candidates:
        above_dark = sum(
            1 for x in range(lx0, lx1)
            if px[x, max(0, y - 4)][0] < 140 and px[x, max(0, y - 4)][1] < 140
        )
        below_dark = sum(
            1 for x in range(lx0, lx1)
            if px[x, min(h - 1, y + 4)][0] < 140 and px[x, min(h - 1, y + 4)][1] < 140
        )
        span = lx1 - lx0
        if above_dark < span * 0.25 and below_dark < span * 0.25:
            good.append((y, lx0, lx1))

    if not good:
        return []
    merged = []
    for seg in good:
        if merged and abs(seg[0] - merged[-1][0]) <= 3 and abs(seg[1] - merged[-1][1]) < 20:
            continue
        merged.append(seg)
    y_main = merged[-1][0]
    same_row = [s for s in merged if abs(s[0] - y_main) <= 4]
    same_row.sort(key=lambda s: s[1])
    return same_row


def extract_column(px, w: int, h: int, ly: int, lx0: int, lx1: int):
    cx0 = max(0, lx0 - 6)
    cx1 = min(w, lx1 + 6)
    cw = cx1 - cx0

    # 1. Red discount band above divider: [ly - 95 .. ly - 2]
    ry0 = max(0, ly - 95)
    ry1 = max(ry0 + 1, ly - 2)
    rh = ry1 - ry0
    red_mask = Image.new("L", (cw, rh), 255)
    rpx = red_mask.load()
    red_ys = []
    for y in range(rh):
        cnt = 0
        for x in range(cw):
            r, g, b = px[cx0 + x, ry0 + y]
            if r > 145 and g < 95 and b < 105 and (r - g) > 65:
                rpx[x, y] = 0
                cnt += 1
        if cnt >= 3:
            red_ys.append(y)

    if not red_ys:
        return None

    red_top_abs = ry0 + min(red_ys)
    red_crop = red_mask.crop((0, max(0, min(red_ys) - 3), cw, min(rh, max(red_ys) + 3)))
    d8 = ocr_int(red_crop, 8)

    # 2. Base price strictly above red band: [red_top_abs - 92 .. red_top_abs - 3]
    by0 = max(0, red_top_abs - 92)
    by1 = max(by0 + 1, red_top_abs - 3)
    bh = by1 - by0
    base_mask = Image.new("L", (cw, bh), 255)
    bpx = base_mask.load()
    dark_counts = [0] * bh
    for y in range(bh):
        for x in range(cw):
            r, g, b = px[cx0 + x, by0 + y]
            if r < 110 and g < 110 and b < 110 and abs(r - b) < 35:
                bpx[x, y] = 0
                dark_counts[y] += 1
    band_end = bh - 1
    while band_end >= 0 and dark_counts[band_end] < 3:
        band_end -= 1
    band_start = band_end
    gap = 0
    for y in range(band_end, -1, -1):
        if dark_counts[y] >= 3:
            band_start = y
            gap = 0
        else:
            gap += 1
            if gap >= 7:
                break
    base_crop = base_mask.crop((0, max(0, band_start - 2), cw, min(bh, band_end + 2))) if band_end > band_start + 10 else None
    b8 = ocr_int(base_crop, 8) if base_crop else None

    # 3. Sale price below divider: [ly + 3 .. min(h - 3, ly + 105)]
    sy0 = min(h - 1, ly + 3)
    sy1 = min(h - 3, ly + 105)
    sh = max(1, sy1 - sy0)
    sale_mask = Image.new("L", (cw, sh), 255)
    spx = sale_mask.load()
    s_counts = [0] * sh
    for y in range(sh):
        for x in range(cw):
            r, g, b = px[cx0 + x, sy0 + y]
            if r < 110 and g < 110 and b < 110 and abs(r - b) < 35:
                spx[x, y] = 0
                s_counts[y] += 1
    s_start = 0
    while s_start < sh and s_counts[s_start] < 3:
        s_start += 1
    s_end = s_start
    gap = 0
    for y in range(s_start, sh):
        if s_counts[y] >= 3:
            s_end = y
            gap = 0
        else:
            gap += 1
            if gap >= 7:
                break
    sale_crop = strip_leading_dollar(sale_mask.crop((0, max(0, s_start - 2), cw, min(sh, s_end + 2)))) if s_end > s_start + 10 else None
    s8 = ocr_int(sale_crop, 8) if sale_crop else None

    # Fast path: PSM 8 already satisfies exact arithmetic!
    if b8 and d8 and s8 and b8 > d8 > 0 and b8 - d8 == s8:
        return {"basePrice": b8, "discount": d8, "price": s8}

    # Only run PSM 7 fallback when PSM 8 didn't self-verify
    base_cands = [x for x in (b8, ocr_int(base_crop, 7) if base_crop else None) if x is not None]
    disc_cands = [x for x in (d8, ocr_int(red_crop, 7)) if x is not None]
    sale_cands = [x for x in (s8, ocr_int(sale_crop, 7) if sale_crop else None) if x is not None]

    for b in base_cands:
        for d in disc_cands:
            for s in sale_cands:
                if b > d > 0 and b - d == s:
                    return {"basePrice": b, "discount": d, "price": s}

    for b in base_cands:
        for d in disc_cands:
            if b > d > 0:
                exp = b - d
                for s in sale_cands:
                    if len(str(s)) == len(str(exp)) + 1 and str(s).endswith(str(exp)):
                        return {"basePrice": b, "discount": d, "price": exp}

    base_price = base_cands[0] if base_cands else None
    discount = disc_cands[0] if disc_cands else None
    sale_price = sale_cands[0] if sale_cands else None

    if base_price and discount and not sale_price and base_price > discount:
        sale_price = base_price - discount
    elif sale_price and discount and not base_price:
        base_price = sale_price + discount
    elif base_price and sale_price and not discount and base_price > sale_price:
        discount = base_price - sale_price

    if base_price and sale_price and (sale_price >= base_price or (base_price - sale_price) / base_price > 0.55):
        return {"basePrice": None, "discount": None, "price": None}

    return {"basePrice": base_price, "discount": discount, "price": sale_price}


def extract_blue_special(px, w: int, h: int):
    """Detect top-left Costco blue special price ('$1,079 專案活動售價')."""
    x0, y0, x1, y1 = int(w * 0.03), int(h * 0.02), int(w * 0.56), int(h * 0.23)
    mw, mh = x1 - x0, y1 - y0
    mask = Image.new("L", (mw, mh), 255)
    mpx = mask.load()
    blue_cnt = 0
    for y in range(mh):
        for x in range(mw):
            r, g, b = px[x0 + x, y0 + y]
            if b > 115 and r < 70 and (b - r) > 65:
                mpx[x, y] = 0
                blue_cnt += 1
    if blue_cnt < 120:
        return None
    # Strip small blue '$' at top-left
    cleaned = strip_leading_dollar(mask)
    price = parse_int(ocr_mask(cleaned, psm=7))
    if price and 10 <= price <= 500000:
        return {"basePrice": price, "discount": 0, "price": price, "specialPrice": True}
    return None


def parse_flyer_image(raw: bytes) -> dict:
    im = Image.open(io.BytesIO(raw)).convert("RGB")
    w, h = im.size
    px = im.load()

    # 1. Detect orange "僅限好市多線上購物" badge
    x0, y0, x1, y1 = int(w * 0.72), 0, w, int(h * 0.14)
    orange = sum(
        1 for y in range(y0, y1) for x in range(x0, x1)
        if px[x, y][0] > 200 and 70 < px[x, y][1] < 170 and px[x, y][2] < 70
    )
    online_only = orange > ((x1 - x0) * (y1 - y0) * 0.25)

    # 2. Divider-line anchored columns
    segs = find_divider_segments(px, w, h)
    for ly, lx0, lx1 in segs:
        res = extract_column(px, w, h, ly, lx0, lx1)
        if res and (res.get("price") or res.get("discount")):
            res["onlineOnly"] = online_only
            return res

    # 3. Blue special price (專案活動售價)
    blue = extract_blue_special(px, w, h)
    if blue:
        blue["onlineOnly"] = online_only
        return blue

    return {"basePrice": None, "discount": None, "price": None, "onlineOnly": online_only}


def worker(entry):
    key, url = entry["key"], entry["url"]
    try:
        raw = download(url)
        return key, parse_flyer_image(raw)
    except Exception as e:
        return key, {"error": str(e), "basePrice": None, "discount": None, "price": None, "onlineOnly": False}


def main():
    import os
    items = json.load(sys.stdin)
    results = {}
    workers = min(8, max(2, os.cpu_count() or 4))
    with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as ex:
        for key, res in ex.map(worker, items):
            results[key] = res
    json.dump(results, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
