# 🛒 好市多特價彙整（Costco 台灣）

把 Costco 好市多台灣官網的 **本期特價、會員護照優惠、價格調降、買多省多、新品上架** 自動抓下來整理成一頁，
再加上 FB 社團貼文匯入，搜尋、篩選、排序、到期提醒、價格歷史、購物清單與預算試算一次搞定。

- 純靜態網頁（HTML/CSS/JS，無框架、無套件），手機電腦都好用，支援深色模式
- GitHub Actions 每天 **06:10、14:10（台灣時間）** 自動從官網更新資料並累積價格歷史

## 功能一覽

| 功能 | 說明 |
| --- | --- |
| 🔍 關鍵字搜尋 | 中文名、英文名、品牌、商品編號都能搜，多個關鍵字用空白分隔；按 `/` 快速跳到搜尋框 |
| ⚡ 快速分頁 | 全部優惠／3 天內到期／新上架／降價・歷史低價／上次來之後新增／我的收藏，附數量 |
| 🏷 優惠類型 | 本期特價、會員護照、價格調降、買多省多、新品上架、社團回報（可複選） |
| 🗂 分類篩選 | 美食、家電、美容保健、服飾…依官網分類並顯示件數 |
| ↕️ 排序 | 推薦（折扣力度）、折扣 % 最高、省最多錢、價格低→高／高→低、即將到期、最新上架、評價最高 |
| 🎛 更多篩選 | 價格區間、最低折扣 %、只看網路獨家／排除網路獨家、只看官網有庫存 |
| ⏰ 到期提醒 | 每件商品顯示「幾月幾日截止・剩 N 天」，3 天內橘色、當天紅色；收藏的商品快到期會在最上方提醒 |
| 📈 價格歷史 | 每次更新記錄價格變動，標示「降價」「歷史低價」「新上架」，詳情頁有價格走勢圖 |
| ♥ 購物清單 | 收藏商品、調整數量，自動算原價合計、共省多少、預估應付；提醒「需買 N 件才有折扣」「限購 N 件」「比收藏時便宜」「特價已結束」 |
| 💰 預算試算 | 輸入預算，進度條即時顯示剩多少，超支會提醒 |
| 📋 分享清單 | 一鍵複製清單（手機可直接分享到 LINE），可備份／還原清單 |
| 📥 社團貼文匯入 | 把 FB 社團／LINE 的特價文字整段貼上，自動解析商品名、編號、特價、原價、折扣、期限，可修改後加入 |
| 🧾 清單模式 | 精簡列表，逛賣場時快速對照商品編號（點編號可複製） |

> 收藏、預算、社團回報都只存在你自己的瀏覽器（localStorage），不會上傳。

## 為什麼 FB 社團是「貼上匯入」而不是自動抓？

FB 社團內容需要登入才能看，且 Facebook 禁止自動化抓取，用程式硬抓容易被封帳號。
所以這裡做成「複製貼上 → 自動解析」，一樣快，又安全。官網資料則是完全自動。

## 資料夾結構

```
docs/                 ← 網頁（GitHub Pages 發布這個資料夾）
  index.html
  style.css
  app.js              ← 主程式：篩選、排序、清單、價格圖
  parser.js           ← 社團貼文解析器
  data/deals.json     ← 目前所有優惠（自動產生）
  data/prices.json    ← 價格歷史（自動累積）
scraper/fetch-deals.mjs   ← 官網抓取程式（Node.js 18+，無套件）
test/parser.test.mjs      ← 解析器測試
.github/workflows/update-deals.yml ← 每日自動更新
```

## 本機使用

```bash
npm run fetch   # 從官網抓最新特價 → docs/data/
npm run serve   # 開 http://localhost:8080 預覽
npm test        # 測試社團貼文解析器
```

## 上線（GitHub Pages）

1. Repo → **Settings → Pages** → Source 選 `Deploy from a branch`，Branch 選 `main`、資料夾 `/docs`。
2. Repo → **Settings → Actions → General → Workflow permissions** 選 `Read and write permissions`（讓排程能提交資料）。
3. **Actions → 每日更新好市多特價 → Run workflow** 可以手動立即更新。

> 私人（Private）repo 需要 GitHub Pro 才能用 Pages；也可以把 repo 改成 Public，或把 `docs/` 丟到 Netlify / Cloudflare Pages。

## 想加別的官網清單？

編輯 `scraper/fetch-deals.mjs` 裡的 `SOURCES`，`code` 就是官網網址 `https://www.costco.com.tw/c/<code>` 的那段，例如：

```js
{ code: 'OnlineExclusive', label: '網路獨家' },
```

---

資料來源為 Costco 好市多台灣官網公開資訊，價格與期間以官網及賣場現場為準。本專案為個人整理工具，與 Costco 官方無關。
