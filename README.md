# 登機前 Preboard

幫 Claude、Cursor 裝 MCP 伺服器時，多數人是照教學貼一段設定就開跑。這段設定給了哪些權限、工具說明裡有沒有寫給 AI 看的命令、更新後工具有沒有被換掉，通常沒有人看。登機前會在安裝之前把這些列出來，用白話說明為什麼要注意、怎麼處理。

它不安裝也不啟動伺服器，只讀文字和程式碼。

![登機前的畫面，三個伺服器畫成三件行李，標出要先處理的問題](docs/desktop-light.png)

## 怎麼用

### 網頁

用瀏覽器打開 `dist/index.html`。一打開就有一個有問題的範例，也可以切到乾淨的範例對照。按「貼上我的」換成自己的設定檔。內容不會離開瀏覽器，認得出的密鑰貼上後會立刻換成遮罩。

往下可以看到修好的設定檔，逐項列出改了什麼，按一下就能複製。

### 命令列

需要 Node 22.13 以上，不必安裝其他套件。

```sh
# 還沒裝之前，直接檢查 npm 套件。也可以給本機資料夾或 .tgz
node bin/preboard.js inspect 套件名@版本
node bin/preboard.js inspect 套件名@版本 --save-tools tools.json

# 檢查設定檔與工具清單
node bin/preboard.js scan --config examples/claude_desktop_config.json --tools examples/tools.json

# 產生修好的設定檔。加 --online 會到 npm 或 PyPI 查目前版本
node bin/preboard.js fix --config 設定檔.json --online -o 新設定檔.json

# 記住現在的工具定義，更新後再比對
node bin/preboard.js lock --config 設定檔.json --tools tools.json -o preboard.lock.json
node bin/preboard.js verify --lock preboard.lock.json --config 設定檔.json --tools 新的工具清單.json
```

`inspect` 會給一張登機證：

```
登機證  demo-server@1.2.0
────────────────────────────────────────
結論    看過下面幾項再決定
工具    5 個：get_item、create_item、另有 3 個
行李（程式碼裡出現的能力）
  有      安裝時執行腳本  package.json
  沒看到  執行其他程式
  有      連線到網路  dist/client.js:65
這次看不到的事
  9 個直接相依套件的程式沒有檢查。
```

這是節錄，名稱是虛構的。

`scan`、`verify`、`inspect` 加上 `--json` 可以給程式讀，`scan` 還有 `--sarif`。有高風險項目時結束代碼是 1，讀不懂輸入時是 2。`--fail-on` 可以調整門檻。`verify` 只要發現變動就回傳 1。只有 `inspect` 檢查 npm 套件與 `fix --online` 會連網。

### GitHub Action

範例在 [examples/github-action.yml](examples/github-action.yml)。它會產生 SARIF 並上傳到 Code scanning。

## 檢查什麼

| 編號 | 內容 |
| --- | --- |
| C01 到 C03 | 沒鎖版本的 npx、uvx、容器映像檔，經 shell 執行，下載後直接執行 |
| C04 | 寫死的密鑰，工具定義裡的也算。輸出只有種類與長度 |
| C05 | 沒有加密的遠端網址 |
| C06、C07 | 檔案範圍過大、容器隔離被打開 |
| C08 到 C12 | 關掉安全檢查、自動核准、載入額外程式、可疑的執行位置、重複的設定 |
| T01、T07、T08 | 對模型下命令、指揮別的伺服器、偽裝成系統訊息 |
| T02、T09 | 看不見的字元、異常空白與編碼 |
| T03 | 標註說唯讀，描述卻會寫入或刪除 |
| T04 | 跨伺服器同名、同形字 |
| T05、T06 | 要求讀敏感檔案、把資料傳出去 |
| T10、X01 | 清單不完整、三種能力同時出現的提示 |
| P01 到 P06 | 套件的安裝腳本、壓縮檔裡的異常路徑、執行時才組出的程式碼、整包環境變數、看不到的部分、沒指定版本 |
| L01 到 L04 | 和鎖定檔比對出的變動 |

完整的原因與處理方式在 [src/core/catalog.js](src/core/catalog.js)。

## 怎麼運作

檢查設定與描述，網頁和命令列共用 `src/core/`：

1. `json.js` 解析輸入，並記住每個值在原文的位置。
2. `config-rules.js` 看設定，`tool-rules.js` 看工具描述與每個參數的說明。
3. 比對文字前，先拿掉隱藏字元、還原同形字，再切成句子。規則看「動作、對象、語境」的組合，所以「必須先呼叫 X」不會被當成攻擊。
4. `lock.js` 把工具定義的鍵排序後算 SHA-256。鎖定檔也存下定義本身，才能逐詞顯示差異。
5. `scan.js` 在檢查工具前先遮罩密鑰，輸出前再遮一次並換掉控制字元，才交給介面。
6. `fix.js` 只替換原文裡的那一格，排版與註解不變。它只改版本與密鑰。資料夾範圍、容器權限只給建議，因為只有你知道正確答案。
7. 網頁用 Web Worker 檢查，畫面不會卡住。平台不准用 Worker 時，會自動退回一般做法。

檢查套件，只有命令列有，在 `src/inspect/`：

1. `registry.js` 下載壓縮檔並核對雜湊。不呼叫 npm，因為安裝會執行腳本。
2. `tar.js` 只在記憶體裡解開，不寫檔，所以路徑穿越沒有東西可以覆寫。遇到這種路徑會列為高風險。大小、數量與解壓後的總量都有上限。
3. `modules.js` 用 acorn 解析成語法樹，`evaluate.js` 算出看得出來的常數，`tools.js` 找出工具定義。算不出來的部分用 `{?}` 標示，不猜。
4. `signals.js` 找出執行程式、讀寫檔案、連網、環境變數與安裝腳本，並附上檔案與行號。

## 測試結果

- 單元測試 98 項通過，用 `npm test` 執行。包含路徑穿越、符號連結、壓縮炸彈、雜湊不符、語法錯誤，以及確認套件裡的程式沒有被執行。
- Chrome 操作測試通過，包含 1200px 與 390px、淺色與深色、HTML 跳脫、密鑰遮罩、沙盒 iframe、Worker 被擋的退路。用 `python3 test/browser_check.py` 執行，需要 Playwright。

### 真實套件實測

2026-12-25 從 npm 取得 300 個公開套件，只讀不執行。276 個（92%）取得到工具定義，共 12,910 個工具。

規則先在 92 個套件上調整，再用沒看過的套件量。下表只算「中」以上的警示，由 Claude 逐筆判讀。

| | 警示 | 說得對 | 誤報 | 有誤報的套件 |
| --- | --- | --- | --- | --- |
| 保留組，舊規則 | 16 | 2 | 14 | 8 / 79 |
| 保留組，第一次改完 | 12 | 2 | 10 | 6 / 79 |
| 確認組，舊規則 | 28 | 9 | 19 | 11 / 111 |
| 確認組，現在的規則 | 15 | 8 | 7 | 5 / 111 |

**第一次改規則幾乎沒有用在新套件上。** 開發組的警示從 53 筆降到 6 筆，保留組只從 16 筆降到 12 筆。那些改動多半只對開發組的寫法有效。看完保留組後又改了一次，所以另外抽了 120 個新套件當確認組，表格最後兩列是這一組的結果。

現在的規則在確認組的警示裡，大約一半是誤報。主動去找漏報時，保留組找到 1 個，確認組找到 3 個，都是標註矛盾。沒有正確答案可以對照，所以不寫召回率。

另外，說明文件有設定範例的 217 個套件裡，196 個（90%）教人用沒鎖版本的寫法。

方法、信賴區間與完整限制在 [docs/realworld.md](docs/realworld.md)。

**為什麼不點名。** 這些是別人公開的作品，「規則說得對」也不等於有惡意。公開檔案只放總數，含名稱的逐筆結果留在本機的 `eval/realworld/private/`，已列入 `.gitignore`。

### 自編題目

另有 120 筆自編題目，開發集與測試集各 60 筆。測試集凍結後跑一次，精確率 100%，召回率 81.8%。這次改完規則後複測，數字相同。這份測試集早就看過，只能說明沒有退步。

自編題目零誤報，碰到真實套件卻有十幾筆，差別就在這裡。題目和規則是同一個作者（Claude）寫的，只考得到作者想得到的寫法。

### 速度

450 萬字的單一描述，在 Chrome 按下檢查到出結果：

| 內容 | 改之前 | 現在 | 現在畫面最長停頓 |
| --- | --- | --- | --- |
| 同一個字母一直重複 | 5.8 秒 | 0.25 秒 | 0.07 秒 |
| 沒有標點的英文 | 3.1 秒 | 0.34 秒 | 0.09 秒 |
| 沒有標點的中文 | 當掉 | 0.61 秒 | 0.06 秒 |

在兩核心的 Linux 機器上各量一次，當時還有其他工作在跑。不能用 Worker 時，畫面最長停頓約 0.6 秒。上面三種都是重複的文字，去掉重複就很快。內容不重複時，在 Node 量到從 3.5 秒降到 0.7 秒，用 `npm run eval:perf` 重跑。

## 和現有工具比較

已經有成熟的工具在做這件事。2026 年 12 月 24 日查到、並讀過說明頁的是 [Credenzo，原名 mcp-audit](https://pypi.org/project/mcp-audit-scanner/)：

| | Credenzo 0.38.0（依官方說明） | 登機前 |
| --- | --- | --- |
| 範圍 | 讀 11 種客戶端的設定，另有原始碼規則、SBOM 等 | 貼上的設定與工具清單，以及 npm 套件的程式碼 |
| 取得工具描述 | 選用 `--connect` 會啟動伺服器 | 從不啟動，從程式碼靜態取出，會有遺漏 |
| 抓定義變動 | 有 | 有，附逐詞差異 |
| SARIF | 有 | 有 |
| 公開的效果數字 | 在 1,312 筆有毒描述中標出 76.6%，沒有明顯包裝句的只有 29.4% | 300 個真實套件的誤報，見上方。兩者量法不同，不能直接比 |
| 特色 | 功能完整、持續更新 | 台灣中文白話說明，不用安裝就能在網頁檢查 |

正式環境建議用功能完整的工具。它的說明頁也提到，掃過 1,402 個線上工具後有 46 項發現，自己認定其中一項是真的問題。我們實測也看到類似情況，多數警示不是真的問題。

搜尋時也看到 [mcp-scan](https://pypi.org/project/mcp-scan/0.3.38/) 等工具，這次沒有讀到內容，所以不比較。

## 依據的資料

- 協定版本：官網 latest 指向 [2026-07-28 版規格](https://modelcontextprotocol.io/specification/latest/schema)。
- 標註：四種 hint 的預設值、來源不明的伺服器可能說謊、標註不能取代強制控管，以及三種能力湊齊的風險，見 [MCP 官方部落格](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/)。
- 工具描述注入與 rug pull 的類型，參考上面的 Credenzo 說明頁。

- `Tool` 欄位：name、title、icons、description、inputSchema、outputSchema、annotations、execution、_meta。這是對照官方 npm 套件 `@modelcontextprotocol/core` 2.4.0 的定義。規格網頁有[工具的專頁](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)，但這次沒能打開，[欄位總表](https://modelcontextprotocol.io/specification/2026-07-28/schema)也在 `Tool` 之前就被截斷。
- VS Code 設定：最外層是 `servers`，env 可以是文字、數字或 null，另有 `envFile`、`sandboxEnabled`、`sandbox`、`dev`。見 [VS Code 設定參考](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)。這份文件建議新的 Copilot 設定改用 `mcpServers`。

- 環境變數寫法：Claude Code 是 `${VAR}`，見[官方文件](https://code.claude.com/docs/en/mcp)。Cursor 與 Windsurf 是 `${env:VAR}`，依據 [Microsoft APM 的整理](https://microsoft.github.io/apm/reference/mcp-variable-compatibility/)，沒有直接查這兩家的文件。Cursor 有[一個已知問題](https://forum.cursor.com/t/env-name-in-mcp-json-is-not-resolved-when-name-ends-in-token-or-key/179948)，名稱以 `_TOKEN`、`_KEY` 或 `_SECRET` 結尾時可能讀不到，官方說會在 3.37 版修正。

沒有確認到的部分：Claude Desktop 會不會展開環境變數引用，沒有查到。`~/.claude.json` 的 `projects` 是依既有知識實作。

## 已知限制

- 規則式偵測可以繞過。換句話說、用英文與中文以外的語言、拆成好幾句，都可能躲過。
- 沒有發現已知問題，不等於沒有風險。描述可以寫得很乾淨，程式卻做別的事。
- 「可以做什麼」是從描述的字詞推測的，會有遺漏。
- 不檢查套件是否為仿冒名稱，也不查漏洞資料庫。
- 不檢查 prompts、resources 與伺服器啟動時回傳的說明。
- 密鑰靠格式與欄位名稱辨認，沒有特徵的密鑰可能認不出來。非英文的範例文字有時會被當成密鑰。分享結果前請自己再看一次。
- 太短的密碼（3 個字元以下）與含有 example、your、連續三個點這類範例字樣的值，會被當成不是密鑰。
- 工具的 `icons`、`execution`、`_meta` 與規格外的欄位不檢查內容。前兩項與規格外欄位仍會列入鎖定檔的雜湊。
- 一次最多 5 MB、500 個像密鑰的內容。

`inspect` 的限制：

- 只支援 npm 套件，也就是 JavaScript 與 TypeScript。Python、容器與遠端伺服器不支援。
- 只看這個套件本身，不看它的相依套件。一起打包進來的才看得到。
- 執行時才組出來的工具、從網路拿到的描述看不到。條件不同就換一段描述時，只看得到其中一段。
- 能力跡象只回答程式碼裡有沒有出現。混淆過的程式、改用不常見的模組，都可能看不到。
- 超過 10 MB 的程式檔不解析，會在登機證上列出來。大型套件可能要 8 秒左右。

一鍵修正的限制：

- 鎖住的版本沒有經過檢查，只是固定下來。請再跑一次 `inspect`。
- 改成環境變數後，要自己先設定變數，否則伺服器拿不到密鑰。
- 容器映像檔、從 Git 安裝的套件，以及包在 shell 裡的指令只給建議。

鎖定檔的限制：

- 鍵的順序不影響結果，Unicode 編碼不同會算變動。工具改名會顯示成少一個、多一個，不會自動認出是同一個。
- 雜湊不含 `_meta`，那裡的變動不會回報。環境變數與標頭只比名稱，值改了不會回報。
- 遮罩後的內容只比長度。工具定義裡若有像密鑰的文字，被換成同樣長度的內容會看不出來，所以遇到時會列出 C04 提醒。
- 鎖定檔沒有簽章。能改鎖定檔的人可以連雜湊一起改，所以要放進 Git，並審查它的變更。
- 它只比對清單上的文字。描述沒變、程式碼換掉，看不出來。
- 同形字只收常見的西里爾、希臘與少數亞美尼亞字母。
- SARIF 還沒有實際上傳到 GitHub 驗證，Action 範例也還沒在 GitHub 上跑過。

## 授權

MIT。自編題目與範例都是虛構內容，同樣採 MIT。內附的 acorn 8.19.2 由 acorn 貢獻者撰寫，採 MIT，見 [src/vendor/acorn](src/vendor/acorn)。真實套件的內容沒有收進這個專案。網頁字型 Huninn 與 Noto Sans TC 由 Google Fonts 載入，沒有包進檔案。

本專案與 Claude（Anthropic 的 AI 助理）共同撰寫。
