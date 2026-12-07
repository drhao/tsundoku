# 積讀 Tsundoku｜個人藏書庫

用手機掃書背條碼就能建檔；同事用機關的 Google 帳號登入，就能借書、還書。

- **網站**：GitHub Pages（免費、HTTPS，手機可以開相機掃碼）
- **資料庫**：Google 試算表（打開就能直接看、直接改）
- **後端**：Google Apps Script（試算表內建，免費）
- **書目查詢**：Google Books＋Open Library（中文書兩邊都查）

```
手機／朋友的瀏覽器 ──▶ GitHub Pages 網站 ──▶ Apps Script ──▶ Google 試算表
                              │
                              └──▶ Google Books / Open Library（查書目）
```

## 先試玩

網址後面加上 `?demo=1`（例如 `https://你的帳號.github.io/tsundoku/?demo=1`），或還沒設定後端時，網站會以 **示範模式** 運作：
資料只存在你的瀏覽器裡，Google 登入也是模擬的（可用 `wang@example.gov.tw` 當一般同仁、`admin@example.gov.tw` 當管理員），管理密碼是 `demo`。

本機預覽：在這個資料夾執行 `python3 -m http.server 8781`，打開 http://localhost:8781/?demo=1

---

## 設定步驟（約 15 分鐘）

### 1. 建立 Google 試算表與後端

1. 到 [Google 試算表](https://sheets.new) 建立一份新的試算表，取個名字，例如「我的藏書庫」。
2. 上方選單 **擴充功能 → Apps Script**。
3. 把編輯器裡原本的程式碼全部刪掉，貼上本專案 [`apps-script/Code.gs`](apps-script/Code.gs) 的全部內容，按 💾 儲存。
4. 上方函式選單選 **`setup`** → 按 **執行**。
   - 第一次會要求授權：選你的帳號 → 出現「Google 尚未驗證這個應用程式」時，點 **進階 → 前往（不安全）→ 允許**。
     （這是你自己寫的腳本，只會存取這份試算表，所以會出現這個提示。）
5. 下方「執行記錄」會顯示 **管理密碼**，請記下來。
   試算表裡也會多出「書籍」「借閱紀錄」兩個工作表。
   - 想改密碼：左側齒輪 **專案設定 → 指令碼屬性 → ADMIN_PASSWORD**。

### 2. 部署成網址

1. 右上角 **部署 → 新增部署作業**。
2. 齒輪選 **網頁應用程式**，設定：
   - 執行身分：**我**
   - 誰可以存取：**所有人**（朋友不用登入 Google 也能借書）
3. 按 **部署**，複製「網頁應用程式網址」（`https://script.google.com/macros/s/…/exec`）。

### 3. 申請 Google Books 金鑰（建議）

不設金鑰的話，Google Books 的免費共用額度經常被用光，只能靠 Open Library 查書，中文書比較常查不到或只有拼音書名。

1. 到 [Google Cloud Console](https://console.cloud.google.com/) 建立一個專案（名字隨意）。
2. **API 和服務 → 程式庫**，搜尋「Books API」→ **啟用**。
3. **API 和服務 → 憑證 → 建立憑證 → API 金鑰**，複製金鑰。
4. 點進金鑰設定，限制使用範圍（金鑰會放在公開網站上，限制後別人拿去也不能用）：
   - 應用程式限制：**網站**，加入 `https://你的GitHub帳號.github.io/*`
   - API 限制：只勾 **Books API**

### 4. 填寫網站設定

編輯 [`config.js`](config.js)：

```js
window.TSUNDOKU_CONFIG = {
  apiUrl: "https://script.google.com/macros/s/……/exec",  // 第 2 步的網址
  libraryName: "小明的藏書庫",                               // 網站名稱
  googleBooksApiKey: "AIza……",                              // 第 3 步的金鑰
};
```

### 5.（選用）限定機關 Google 帳號登入才能借書

設定後，借書、還書都要先用機關的 Google 帳號登入，借閱人姓名和 Email 會自動帶入；同仁也能在「我的借閱」自己按歸還。
沒設定的話，任何人填名字就能借書（原本的做法）。

**A. 建立登入用的用戶端 ID**（在第 3 步的同一個 Google Cloud 專案）

1. **Google 驗證平台（OAuth 同意畫面）**：第一次使用會要你填應用程式名稱、支援 Email。
   - 使用者類型：如果專案是用機關帳號建立的，選 **內部**（只有機關帳號能登入，最單純）；用個人帳號建立的就選 **外部**。
   - 選「外部」時，記得在「目標對象」把發布狀態改成 **正式版**（只用到基本的 Email／姓名，不需要 Google 審查）。不然只有「測試使用者」名單裡的人能登入。
2. **用戶端 → 建立用戶端**：類型選 **網頁應用程式**；**已授權的 JavaScript 來源** 加入 `https://你的GitHub帳號.github.io`（不要加路徑）。
3. 建立後複製 **用戶端 ID**（`……apps.googleusercontent.com`）。

**B. 更新 Apps Script**

1. 把新版 [`apps-script/Code.gs`](apps-script/Code.gs) 整個貼上取代、儲存。
2. 函式選單選 **`setup`** → **執行**。這次會多要求「連線到外部服務」的權限（用來向 Google 驗證登入身分），請允許。
3. 左側齒輪 **專案設定 → 指令碼屬性**，新增：

   | 屬性 | 值 | 說明 |
   |---|---|---|
   | `GOOGLE_CLIENT_ID` | A-3 複製的用戶端 ID | 有填才會啟用 Google 登入 |
   | `ALLOWED_DOMAIN` | 例如 `example.gov.tw` | 只有這個 Google Workspace 網域的帳號能登入 |
   | `ADMIN_EMAILS` | 例如 `you@example.gov.tw` | 用這些帳號登入就是管理員（多個用逗號分隔） |
   | `SELF_RETURN` | `是`（預設）或 `否` | 借閱人能不能自己按「我已歸還」 |
   | `BROWSE_REQUIRES_LOGIN` | `否`（預設）或 `是` | 連看書單都要先登入 |

4. **部署 → 管理部署作業 → ✏️ 編輯 → 版本：新版本 → 部署**（網址不變）。

> 機關的 Google Workspace 管理員可能限制「用機關帳號登入第三方網站」。如果同仁登入時看到「已遭管理員封鎖」，請 IT 在管理控制台的 **安全性 → API 控制項 → 應用程式存取權控管** 把這個用戶端 ID 設為「信任」。

### 6. 放上 GitHub Pages

1. 在 GitHub 建立一個 **Public** repo（例如 `tsundoku`），把這個資料夾的檔案推上去。
2. repo 的 **Settings → Pages → Build and deployment**：Source 選 **Deploy from a branch**，Branch 選 `main`、`/ (root)` → Save。
3. 約一分鐘後網址會出現在同一頁：`https://你的帳號.github.io/tsundoku/`

> repo 是公開的，但裡面只有網站程式。書單和借閱人資料都在你的 Google 試算表裡，不會出現在 GitHub。

---

## 日常使用

| 我想… | 怎麼做 |
|---|---|
| 登入 | 網站右上「登入」→ 用機關 Google 帳號（管理員也可以展開「管理員密碼登入」） |
| 掃碼建檔 | 「掃碼建檔」→ 開啟相機 → 一本接一本對準書背條碼 |
| 一整櫃一起建 | 先在「建檔設定」填好擺放位置、標籤，掃到的書會自動套用 |
| 查不到書目 | 清單上按「手動填寫」，ISBN 已經幫你帶好 |
| 讓同事借書 | 把網址傳給同事：點書 → 登入 → 確認借閱 |
| 還書 | 同事在「我的借閱」按「我已歸還」，或管理員在「借閱管理」登記 |
| 登記還書、延期 | 「借閱管理」頁 |
| 大量修改資料 | 直接打開 Google 試算表改（標題列請不要改名） |
| 備份 | 試算表 **檔案 → 下載**，或使用 Google 試算表的版本記錄 |

**權限說明**
- 訪客（沒登入）：看書單、搜尋。沒開 Google 登入時也能填名字借書。
- 同仁（機關帳號登入）：借書、在「我的借閱」查看與歸還自己借的書。
- 管理員（`ADMIN_EMAILS` 裡的帳號，或輸入管理密碼）：建檔、編輯、刪除、管理所有借閱。
- 書籍詳情頁的「借書卡」大家都看得到每次的借出、歸還日期；借閱人會換成隨機化名（例如「王小明」「李四」），真實姓名只有管理員看得到（本人會看到「你」）。化名在同一本書上固定，換一本書就換一個，沒辦法用化名串起某人借過哪些書。
- 除了管理員和借閱人本人，其他人都看不到借閱人是誰、擺放位置和備註。

## 更新後端程式

修改 `Code.gs` 後，在 Apps Script 貼上新版本，然後 **部署 → 管理部署作業 → ✏️ 編輯 → 版本：新版本 → 部署**。網址不會改變。

## 常見問題

- **手機打不開相機**：網址必須是 `https://`（GitHub Pages 本來就是）。如果之前拒絕過相機權限，請到瀏覽器的網站設定重新允許。也可以改用「拍一張條碼照片」。
- **網站顯示「伺服器回應格式錯誤」**：確認 Apps Script 部署時「誰可以存取」選的是「所有人」，並且 `config.js` 的網址結尾是 `/exec`。
- **登入後顯示「只有 … 的帳號可以登入」**：用的是個人 Gmail 或其他網域的帳號，請換成機關帳號。
- **登入按鈕沒出現**：確認用戶端 ID 的「已授權的 JavaScript 來源」有加入網站網址（`https://帳號.github.io`）。
- **書名變成拼音**：那筆資料來自 Open Library。設定 Google Books 金鑰後會優先採用 Google 的中文書名，或直接編輯修正。

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `index.html`、`style.css`、`app.js` | 網站本體 |
| `config.js` | 網站設定（後端網址、名稱、金鑰） |
| `apps-script/Code.gs` | 後端程式，貼到 Google Apps Script |
| `demo.js` | 示範模式：在瀏覽器裡模擬試算表與 Google 登入，直接執行 `Code.gs` |
| `.claude/launch.json` | Claude Code 的本機預覽設定 |
