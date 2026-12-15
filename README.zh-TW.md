# Jotpaste

一個完全喺你瀏覽器入面運行嘅私人貼上板。可以貼上或者拖入文字、圖片、音訊、影片同任何檔案，喺畫布上任意摆放卡片，再一鍵複製返出去。**所有資料只存放在本機瀏覽器（IndexedDB），唔會上傳到任何地方。**

[English README](./README.md)

![Jotpaste 畫面：文字、連結同圖片卡片](./docs/screenshot.png)

## 功能

- **咩都可以貼** — `Ctrl/⌘ + V` 貼上文字、圖片同檔案，或者直接拖檔案落畫布。
- **快速筆記** — 雙擊畫布空白位置，可以直接喺嗰度打字新增文字框（`Enter` 儲存、`Esc` 取消）。
- **一鍵複製** — 文字或者檔案都可以直接複製返去系統剪貼簿。
- **畫布排版** — 抓住卡片標題拖曳就可以移動，位置會自動儲存。
- **開新 Tab（版面）** — 可以開任意多個獨立版面。雙擊分頁名可以重新命名。
- **新視窗開啟** — 任何項目都可以在獨立 viewer 分頁開啟；即使原本分頁關閉仍然睇到。文字筆記會下載成 `.txt`；如果內容係一個網址，viewer 會多咗個 **Open link** 圖示掣。
- **連結預覽** — 內容係單一網址時會顯示真正嘅預覽卡：網站標題、描述同 Open Graph 縮圖。抓取係透過隨專案提供嘅 Cloudflare endpoint（`/api/preview`）喺伺服器端做，唔受 CORS 限制，亦唔會經過任何第三方服務。純靜態 hosting 會退回基本 URL 預覽。
- **純本機** — 無需帳號、無伺服器、無分析工具，資料永遠留喺裝置上。
- **離線可用** — 細小 service worker 會快取 app 外殼，無網絡都可以開啟；資料仍然喺 IndexedDB。
- **多分頁同步** — 一個分頁嘅改動會透過 BroadcastChannel 自動出現在其他分頁。
- **刪除** — 可以逐張卡片刪除（有復原），亦可一鍵清空整个版面（同樣有復原）。
- **匯出 / 匯入** — 可以匯出全部 board 或者只匯出目前 board；支援的瀏覽器會直接串流寫入磁碟。還原時揀「合併」或「全部取代」，壞資料會被略過。
- **深淺色主題** — 有手動切換；首次開啟會跟隨系統設定。
- **響應式版面** — 桌面同手機都適用。

## 資料點樣存

- 版面同項目存放在名為 `jotpaste` 嘅 **IndexedDB** 資料庫。
- 目前版面同主題設定存放在 `localStorage`。
- 檔案以 `Blob` 形式儲存；匯出時會編碼成 JSON 入面嘅 data URL。
- 清除瀏覽器網站資料會刪走所有東西，要保留嘅話請先匯出備檔。
- 預覽用嘅 Blob URL 只存在於記憶體，項目刪除或者頁面關閉時會被釋放。
- 大型檔案會令 JSON 備檔大約增大 33%（base64），同埋成個備檔會喺記憶體入面建立；超大檔案建議另外保留原檔。

> App 介面目前為英文；繁體中文說明見 [README.zh-TW.md](./README.zh-TW.md)。

## 本機執行

App 本身唔需要建置程序或者相依套件。用 HTTP 提供 `public/` 資料夾即可（IndexedDB 同 Clipboard API 需要安全環境，`localhost` 也算）：

```bash
# Python
cd public && python -m http.server 8080
# 然後開啟 http://localhost:8080
```

或者用 Node：

```bash
npx serve public
```

## 使用方式

| 操作 | 方法 |
| --- | --- |
| 加入文字 / 檔案 | 按 `Ctrl/⌘ + V`、撳 **Paste**，或者拖檔案落畫布 |
| 打字新增筆記 | 雙擊畫布空白位置，輸入文字後撳 `Enter`（`Esc` 取消） |
| 複製項目 | 撳卡片上嘅複製圖示 |
| 開啟項目 | 撳卡片上嘅外部連結圖示 |
| 下載項目 | 撳卡片上嘅下載圖示 |
| 移動卡片 | 抓住標題列拖曳，或者 focus 標題列後用方向鍵（Shift 係較大步） |
| 展開長文字 | 撳文字內容 |
| 修改文字 | 撳卡片上嘅鉛筆圖示，或者雙擊文字（`Enter` 儲存、`Esc` 取消） |
| 重新命名版面 | 雙擊分頁名、撳 `F2`，或者撳鉛筆圖示 |
| 刪除單一項目 | 撳垃圾桶圖示（提示訊息會出現復原） |
| 清空整个版面 | 撳 **Clear**（提示訊息會出現復原） |
| 備份 | 撳 **Export**，然後揀全部 board 或者目前 board |
| 還原 | 撳 **Import**，然後選擇 `.json` 備檔 |

## 部署

App 係純靜態，所以兩個 Cloudflare 產品都支援。

兩個 Cloudflare 方案都自動包埋 `/api/preview` endpoint（Pages 用 `functions/api/preview.js`，Workers 用 `src/worker.js`）。佢會喺伺服器端抓該站嘅 Open Graph 資料，快取一小時，最多讀 256 KB，並封鎖內網／本機位址。伺服器唔會儲存任何連結資料。

**後台**

1. 去 **Workers & Pages → Create → Pages → Connect to Git** 連接你的儲存庫。
2. 建置設定：**Framework preset = None**、**Build command = 留空**、**Build output directory = `public`**。
3. 部署。每次 push 都會產生一個新部署。

**CLI**

```bash
npm install          # 安裝本機 wrangler
npm run pages:deploy # wrangler pages deploy public
```

本機預覽 Pages 版本：`npm run pages:dev`。

### 方案 B — Cloudflare Workers（靜態資源）

`wrangler.toml` 已經將 `ASSETS` binding 指向 `./public`，而 `src/worker.js` 會將請求轉發俾佢。

```bash
npm install
npm run dev     # wrangler dev
npm run deploy  # wrangler deploy
```

如果想純資源部署，可以將 `wrangler.toml` 入面嘅 `main = "src/worker.js"` 移除，Wrangler 就會直接服務 `./public`。

## 瀏覽器支援

使用 IndexedDB、非同步 Clipboard API 同 `ClipboardItem`，並用 service worker 提供離線支援。支援最新版 Chrome、Edge、Firefox 同 Safari，需要 HTTPS 或 `localhost`。部分瀏覽器可能限制非文字檔案嘅剪貼簿寫入，遇到呢種情況請改用 **Download**。使用 **新視窗開啟** 時需要容許彈出視窗。串流寫入備檔用 File System Access API（Chromium 瀏覽器支援），其他瀏覽器會自動改用一般下載。

## 專案結構

```
Jotpaste/
├── public/
│   ├── index.html      UI 外殼 + SVG 圖示 sprite
│   ├── styles.css      主題變數、版面、卡片、對話框、提示
│   ├── app.js          IndexedDB、貼上/拖放、畫布、viewer、匯出/匯入
│   ├── sw.js           離線 app 外殼快取
│   ├── manifest.webmanifest
│   └── favicon.svg
├── functions/api/preview.js   Pages 用嘅連結預覽 Function
├── src/worker.js              Workers 入口 + preview route
├── src/link-preview.js        共用嘅伺服器端 metadata parser
├── docs/screenshot.png        README 預覽圖
├── wrangler.toml       Cloudflare Workers 設定
├── package.json        方便快捷指令
├── README.md           英文說明
└── README.zh-TW.md     本文件
```

## 授權

MIT — 隨意使用。
