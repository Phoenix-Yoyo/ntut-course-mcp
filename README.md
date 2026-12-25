> ⚠️ 實驗性 AI 協作原型：大部分程式實作由 AI 依開發者提供的需求與測試情境產生。

# NTUT Course MCP Server

<div align="center">
  <img src="https://img.shields.io/badge/Model_Context_Protocol-MCP-blue?style=for-the-badge" alt="MCP" />
  <img src="https://img.shields.io/badge/NTUT-Course-red?style=for-the-badge" alt="NTUT" />
  <img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" alt="MIT License" />
</div>

<br/>

> **⚠️ 非官方專案聲明 (Unofficial Project)**
> 本專案為**非官方**的實驗性工具，與國立臺北科技大學 (NTUT) 無隸屬或官方合作關係。所有查詢、試算與解析結果僅供**輔助參考**，正式選課、畢業資格、學分採計、課程時間、成績換算與法規規定，一律以校方最新公告、校務系統與官方文件為準。

> **⚠️ 資料來源聲明 (Data Source)**
> 本專案採用 MIT 授權。程式在執行時讀取 [ntut-course-crawler-node](https://github.com/gnehs/ntut-course-crawler-node) 發布的公開課程 JSON，資料不會被打包進本 repository 或 npm package；但查詢結果可能會由 MCP Server 回傳給使用者端。這些課程資料及其原始來源的著作權、資料庫權利、網站使用條款與個人資料規範不因本專案採用 MIT 而改變，使用者應自行確認並遵守適用規範。
>
> 教務處法規清單功能的法規名稱、編號、修正日期與 PDF 連結來源自[國立臺北科技大學教務處法規一覽表](https://oaa.ntut.edu.tw/p/412-1008-12780.php?Lang=zh-tw)，相關內容與官方解釋權屬於國立臺北科技大學；本專案 MIT 授權不延伸至該法規內容或文件。
>
> 本專案不包含 [北科課程好朋友 (ntut-course-web)](https://github.com/gnehs/ntut-course-web) 的前端原始碼，因此不將該 GPL-3.0 專案的授權宣稱延伸至本專案；此處的致謝與連結不代表複製或散布其程式碼。若未來直接複製、修改或散布該前端程式碼，必須另行遵守 GPL-3.0。

> **資料授權免責**：上游課程 JSON、課程文字、教師資訊、課綱、法規內容與其他外部資料不屬於本專案 MIT 授權；MIT 僅適用於本專案自行創作的程式碼與文件。使用者不得僅依本專案的 MIT 聲明推定可以自由複製、散布、改作或商業使用上游資料。詳見 [DATA-DISCLAIMER.md](DATA-DISCLAIMER.md)。

這是一個非官方的 Model Context Protocol (MCP) Server，提供 AI 助理查詢國立臺北科技大學 (NTUT) 課程公開整理資料、檢視教務處法規清單，並進行基礎課表衝突檢查與學分試算等輔助功能。

## 🙏 鳴謝與資料來源 (Acknowledgements)

感謝 **[gnehs (勝勝)](https://github.com/gnehs)** 及其維護的開源專案，以及校方公開的法規資訊：

* **課程資料來源**：本 MCP Server 在執行時讀取 **[ntut-course-crawler-node](https://github.com/gnehs/ntut-course-crawler-node)** 發布的公開課程、系所與學程 JSON。該 crawler repository 目前標示為 MIT；本專案沒有複製其原始碼，僅引用其公開資料端點。
* **相關專案致謝**：感謝 **[北科課程好朋友 (ntut-course-web)](https://github.com/gnehs/ntut-course-web)** 的開源貢獻。該 repository 目前標示為 GPL-3.0，其前端原始碼未包含於本專案。
* **教務處法規清單來源**：**[國立臺北科技大學教務處法規一覽表](https://oaa.ntut.edu.tw/p/412-1008-12780.php?Lang=zh-tw)**（僅索引清單與官方 PDF 連結，不解析 PDF 本文）。

---

## 🧰 提供功能 (Available Tools)

本 MCP Server 目前提供 21 個 Tools。課程查詢會嘗試合併日間部、進修部與研究所資料（依上游實際提供的檔案為準）：

1. **`search_courses`**：依條件篩選課程（關鍵字、教師、系所、班級、必選修、僅限碩博班、學分上下限、授課語言子字串、`free_time_slots` 可用時段、`exclude_time_slots` 排除時段），預設回傳 100 筆（可透過 `limit` 最高 500 與 `offset` 分頁）。
2. **`check_graduation_requirements`**：依**呼叫端自行提供的畢業規則 JSON**與已修課號清單進行學分試算，支援排除 0 學分課程與重複修習（同開課／同名／同學期不同班／暑修／跨學年同學期／單學期序號課）課程、以不同學期 6 碼課號保留上下學期共用代碼課程（或透過 `repeatable_codes` 明確指定可重複採計科目）、類別採計上限（`max_credits`），以及基本的超修學分溢出認列。非學分門檻僅依輸入標記狀態（不進行實質查核），正式結果應以校方審核為準。
3. **`check_prerequisites`**：以正規表達式與規則比對方式，從課程備註與大綱文字中初步解析常見的先修、併修、系所／年級限制與加簽說明，並可比對輸入的已修課程與學生基本資料。由於課綱與備註格式不固定，解析結果可能遺漏或誤判，仍須人工核對原始文字與官方系統。
4. **`compare_courses`**：並排顯示多門課程的學分、時數、教師、上課時間、修課人數與退選人數（不包含教室容量或加退選餘額）。
5. **`validate_schedule`**：檢查指定課號清單之間以及與自訂忙碌時段之間是否存在衝堂，並加總學分數與時數。
6. **`evaluate_ects_plan`**：依使用者指定的換算比例（例如 `1.5`）將比對到的歷史課程學分換算為 ECTS，並依自訂領域分組加總。各海外學校之換算比例與領域採認標準不同，結果僅供試算參考。
7. **`export_markdown_appendix`**：將 `evaluate_ects_plan` 的輸出結果寫入 Markdown 草稿檔（基於安全考量，僅允許寫入 `./exports/` 或 `NTUT_COURSE_EXPORT_DIR` 指定的匯出資料夾、限定 `.md` 副檔名，且不會覆蓋既有檔案）。
8. **`export_schedule_ics`**：產生基礎的 iCalendar (`.ics`) 文字，依每週重複規則（`RRULE`）列出課表時段，並由 `/calendar.json` 比對或依學期月份推估開學起始日（不含國定假日排除、時區區塊 `VTIMEZONE` 或學期結束日 `UNTIL`，匯入前請先檢視確認）。
9. **`convert_grade_scale`**：依內建靜態對照表將百分制成績（0–100）換算為 GPA 4.3、GPA 4.0 與參考 ECTS 等第（實際換算標準以各機構規定為準）。
10. **`check_course_restrictions`**：依資料集部別標記與班級名稱關鍵字進行啟發式判斷，標示疑似屬於「進修部」或「碩博層級」的課程。
11. **`get_classroom_location`**：查詢課程資料中記錄的教室與大樓名稱。
12. **`get_course_history`** / **`get_course_details`**：查詢單一學期課程的完整原始欄位（含課綱與備註文字），以及索引學期內之歷年開課、修課人數與退選人數紀錄。
13. **`get_departments`** / **`get_programs`** / **`get_program_courses`**：查詢指定學期的系所班級清單，以及跨領域微學程與其對應課程清單。
14. **`search_regulations`** / **`get_regulation_categories`** / **`get_regulation_details`**：查詢教務處法規清單索引（法規編號、名稱、修正日期、承辦組別與官方中英文 PDF 連結，不讀取 PDF 內容）。查詢時會嘗試抓取並解析教務處網頁 HTML 表格（快取 1 小時）；若離線、連線失敗或網頁結構無法解析，會自動降級使用內建靜態快照。
15. **`refresh_cache`** / **`get_data_freshness`**：手動觸發快取重新整理，並檢視課程與教務法規快取的時間戳記、可用學期與來源狀態（即時抓取或靜態快照）。

*(註：課程資料會在 Server 啟動時嘗試預先抓取最新學年的各學期資料，並每 30 分鐘背景更新一次；跨學期歷史課程掃描結果快取 10 分鐘；教務法規清單採按需抓取並快取 1 小時。可透過 `refresh_cache` 手動刷新。)*

---

## ⚠️ 使用限制與注意事項 (Limitations & Disclaimers)

* **非官方且僅供參考**：本專案與國立臺北科技大學無關，不保證資料即時性、完整性或正確性。任何選課、學分、畢業與法規判斷皆應以官方公告與校務系統為準。
* **外部來源依賴**：課程資料依賴 `ntut-course-crawler-node` 的更新狀況與欄位格式；教務法規清單依賴教務處網頁的 HTML 結構。上游延遲更新、缺漏或改版皆可能影響查詢結果，且離線降級使用的法規靜態快照可能不含最新修訂。
* **規則／啟發式解析限制**：`check_prerequisites`、`check_graduation_requirements`、`check_course_restrictions`、`evaluate_ects_plan` 與 `convert_grade_scale` 皆為輔助工具，無法涵蓋所有特例、系所規定、抵免細節或外校認列標準。
* **本機檔案寫入限制**：`export_markdown_appendix` 僅會在指定匯出目錄（預設 `./exports/`，可透過環境變數 `NTUT_COURSE_EXPORT_DIR` 覆寫）內建立新的 `.md` 檔案，並拒絕路徑穿越、符號連結逸出與覆蓋既有檔案。

---

## 🚀 安裝與啟動 (Installation)

請確認電腦已安裝 [Node.js](https://nodejs.org/)（建議 v18 以上）。

```bash
# 1. 複製專案
git clone https://github.com/Phoenix-Yoyo/ntut-course-mcp.git
cd ntut-course-mcp

# 2. 安裝依賴套件
npm install

# 3. 編譯 TypeScript
npm run build

# 4. 啟動 MCP Server
npm start
```

---

## 🛠️ 掛載到 AI 客戶端 (Integration)

### 1. Claude Desktop
請開啟 Claude Desktop 的設定檔：
* **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`
* **Mac**: `~/Library/Application Support/Claude/claude_desktop_config.json`

將以下內容加入 `mcpServers` 區塊：
```json
{
  "mcpServers": {
    "ntut-course": {
      "command": "node",
      "args": ["<專案根目錄>/dist/index.js"]
    }
  }
}
```
*(請將 `<專案根目錄>` 替換為此 repository 的絕對路徑。)*

*存檔後請完全重新啟動 Claude Desktop。*

### 2. Antigravity (AGY)
請先在終端機進入專案目錄，然後執行：
```bash
agy mcp add ntut-course node <專案根目錄>/dist/index.js
```

---

## 💬 參考提問範例 (Example Prompts)

掛載完成後，可以參考以下方式向 AI 提出查詢或試算需求（輸出結果請再與官方資料核對）：

> **留學學分試算情境：**
> 「這是我整理的課程代碼（例如：3103021, 3004138...）。請用 `evaluate_ects_plan` 先以 1:1.5 的比例協助試算成 ECTS，並依數學和資工領域分組加總；完成後請用 `export_markdown_appendix` 輸出成報表草稿存到匯出資料夾（例如 `ects_appendix.md`）。」

> **教務法規清單查詢情境：**
> 「請用 `search_regulations` 幫我查詢標題或編號含有『選課』與『抵免』的法規，並用 `get_regulation_details` 列出索引中的修正日期與官方 PDF 下載連結供我確認最新條文。」

> **排課輔助檢查情境：**
> 「我是資工所碩士生，星期三下午預計安排 Meeting。請幫我從下學期課程中篩選候選名單並規劃約 9 學分的課表；完成後請用 `validate_schedule` 檢查時段衝突，並用 `check_prerequisites` 初步檢查課程備註中的先修或限制，最後將結果交由我對照官方課綱確認。若需行事曆草稿，再請用 `export_schedule_ics` 產生 `.ics` 內容。」

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).

第三方套件授權與來源請參考 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；資料權利與免責範圍請參考 [DATA-DISCLAIMER.md](DATA-DISCLAIMER.md)。本專案的 MIT 授權只適用於本專案自行創作的程式碼與文件，不取代第三方套件、上游資料或外部專案各自適用的條款。
