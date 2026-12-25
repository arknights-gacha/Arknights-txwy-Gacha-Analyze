# Arknights TW Gacha Analyzer - Agent Context 指南

這份 `agent.md` 的目的是為了幫助後續接手的 AI Agent 或真人開發者，能夠快速且無縫地載入整個 `Firebase-txwy-arknightsgacha`（明日方舟繁中服）專案的上下文（Context），避免重複踩坑並維持架構一致性。

---

## 📌 1. Project Overview & Context (專案概述與當前上下文)

**核心目標**：
本專案為「明日方舟繁中服 (Arknights TW)」專用的尋訪（抽卡）紀錄分析與視覺化工具。透過與官方服務介接，獲取玩家的尋訪紀錄，並在不持久化保存敏感個人資訊的前提下，提供深度的抽卡統計（各卡池出金率、平均抽數、保底墊抽數等）。

**技術棧 (Tech Stack)**：
*   **後端**：Node.js + Firebase Cloud Functions + Express。
*   **前端**：EJS 樣板引擎 + Vanilla JS/CSS（零前端框架，追求極致輕量化與快速渲染）。
*   **儲存**：Firebase Realtime Database / Firestore（僅用於快取與匿名化統計，**絕對不存**明文 Token 與 Cookie）。
*   **輔助工具**：Chromium 擴充功能，負責從官方網頁中安全提取登入憑證 (Cookie 與 localStorage)。

**當前系統最新狀態**：
*   **（2026-12-20）P2-1 SEO**：各頁共用 `functions/views/partials/seo-head.ejs`（description、Open Graph、JSON-LD、canonical）。網址一律來自 `index.js` 的 `CANONICAL_ORIGIN`（網域寫死，避免 `web.app` 與 `firebaseapp.com` 被重複索引）；canonical、`og:url` 是每頁各自的網址，JSON-LD `WebSite` 描述整個網站，`url` 固定是首頁。另有 `/sitemap.xml`（列 `/login`、`/privacy`、`/changelog`）和進版控的 `public/robots.txt`；`/favicon.ico` 由 Hosting 直接 301 到 `/favicon.png`（`firebase.json` 的 `redirects`）。
*   具備全域的 Footer Menu（懸浮選單），統一導覽體驗。
*   **（2026-12-11）抓取節流與逾時**：每頁之間的 `sleep(200)` 拿掉；Function 的 `timeoutSeconds` 從預設 60 秒提高到 300 秒（見下方「防爬蟲與併發限制」）。紀錄很多的帳號仍可能超過 Hosting 的 60 秒而看到 504，但紀錄會存進去（2026-12-24 起改由等待頁抓取，見下一條）。
*   **（2026-12-24）P2-2 等待頁**：官方憑證登入（`method=cookie`，App、擴充也走這裡）不再在 `POST /login` 裡抓完，改成和終末地一樣先轉到 `/loading`，抓取交給 `/fetch-logs`，超過 60 秒時等待頁輪詢 `/check-ready`（見第 2 節第 7 點）。
*   **（2026-12-24）App 裡的 Google 登入**：以前在台服 App 裡上鎖、或打開已上鎖的紀錄時，Google 登入會跳到外部瀏覽器，結果回不到 App。現在由 App 開瀏覽器分頁登入，再把結果交回頁面（見第 2 節第 8 點）。需要 App 1.0.5 以上，舊版會看到「請更新」。同時改成只向 Google 要 email，不再要名稱和頭像。
*   **（2026-12-25）P2-9 更新日誌分頁**：登入頁的「歷史更新內容」搬到 `/changelog`，每一筆都有版本號和日期，登入頁只留入口。以後有使用者看得到的改動，要記一筆（見第 2 節第 9 點）。
*   **（2026-12-16）P6-3 紀錄壓縮**：`data/logs` 改存 gzip 壓縮後的 `jsonGzip`（Bytes），避開 Firestore 單一文件 1 MiB 的上限。讀寫都經過 `functions/logstore.js`，仍讀得懂舊的 `jsonString`、`records`，舊文件在下次寫入時才轉換。三站的 `logstore.js` 必須完全相同。上線後要退版只能 revert 這次的提交，不能退到讀取相容的 `393d037` 以前，否則讀不到壓縮過的文件，下次寫入還會蓋掉舊紀錄。
*   **（2026-12-16）P1-9 時間顯示與公告框**：頁面上的時間改由 `ts` 換算成伺服器時間（UTC+8），統計資訊的注意事項第 10 條註明；存進資料庫和 `/export` 匯出的 `time` 一律是 UTC（`formatDateTime` 只用 `getUTC*`），欄位定義見 README 的「Data Format / 資料格式」。Function 和本機模擬器都跑在 UTC，不要用 `getHours()` 等本地時間函式產生給人看的時間。公告框（`.x82bAA .ab1yWq`）改由 CSS 補丁 `diff.txt` 跟著內容長高（2026-12-25 起最矮 `6.75rem`，約五行，就是官方原本的固定高度）：一個區塊用一個框就好，不要再為了框高把內容切成好幾個框；要改官方 CSS 時改 `diff.txt`（`asset_download.sh` 會套用它），不要只改不進版控的 `public/css/your.css`。

---

## 🏗️ 2. Architecture & Core Concepts (架構與核心概念)

### 核心目錄與職責
*   `functions/index.js`：應用的進入點。負責初始化 Express、定義所有 API 路由 (`/login`, `/privacy`, `/api/log` 等)、處理跨域 (CORS) 以及中介軟體 (Middleware，如設定 SEO 用的 `origin`、`page`)。
*   `functions/utils.js`：核心業務邏輯的重鎮。包含向官方 API 發送請求的抓取邏輯，以及最關鍵的 `analyzeLogs`（負責將原始資料進行清洗、計算保底、分類卡池）。
*   `functions/changelog.json`：更新日誌的內容（見下方第 9 點）。
*   `functions/views/`：
    *   `login.ejs`：Landing Page，負責引導使用者安裝擴充功能或進行登入，包含完整的工具介紹與 SEO 內容。
    *   `index.ejs`：資料展示的儀表板 (Dashboard)。負責渲染總覽數據與近期出金。
    *   `privacy.ejs`：隱私權政策聲明頁面。
    *   `changelog.ejs`：更新日誌分頁（見下方第 9 點）。
    *   `loading.ejs`：官方憑證登入後的等待頁（見下方第 7 點），從終末地移植。
    *   `auth_prompt.ejs`：「資料已上鎖」頁，用 Google 驗證（見下方第 6 點）。
    *   `app_login.ejs`：台服 App 專用的 Google 登入頁（見下方第 8 點）。
    *   `partials/seo-head.ejs`：各頁共用的 SEO head（見第 4 節第 5 點）。
    *   `partials/google-login.ejs`：Firebase Auth 的 SDK 和 `googleIdToken()`（見下方第 8 點）。

### 核心架構決策 (Architecture Decisions)
1.  **無狀態架構與隱私優先**：使用者的憑證（Tokens、Cookies）不寫入資料庫。抓取要跨好幾個請求（第 7 點），所以憑證只放在已簽章的 httpOnly `__session` cookie 的 `pending` 裡，抓完就清掉。
2.  **UID 識別 (UID-based Indexing)**：明日方舟的資料庫索引與快取機制使用玩家的遊戲內 `uid` 作為唯一識別碼（與終末地的 `roleId` 不同）。
3.  **幹員頭像的備援**：`functions/views/index.ejs` 的頭像主圖床是台服官方 CDN（`ak-tw.hg-cdn.com`）。`<head>` 裡有一段固定的 script，在 `document` 上用 capture 監聽 `error`：網址含 `/avatar/` 的圖片載入失敗時，依序把網址 `/avatar/` 之前的部分換成社群素材庫 `yuanyan3060/ArknightsGameResource` 的 jsDelivr、再換成 `raw.githubusercontent.com`（檔名都是 `<charId>.png`），換到最後一個就停。台服紀錄只會有台服的幹員，所以這在台服站只防 CDN 故障；悠星站共用同一套寫法，英日服先出、台服還沒有的幹員會實際用到。
    *   **[CRITICAL] 不要改成在每個 `<img>` 寫 `onerror` 並把網址或 `charId` 放進 JavaScript 字串**：`<%= %>` 把 `'` 跳脫成 `&#39;`，但瀏覽器會先把屬性解碼回 `'` 才執行，上傳的紀錄可以藉 `charId` 注入程式碼。現在的 script 只搬動網址字串，`charId` 不會變成程式碼。
    *   **為什麼集中在一段 script**：Firebase Hosting 不壓縮 Function 產生的頁面，統計頁每筆紀錄都有一個頭像，在每個 `<img>` 加備援屬性會讓大帳號的頁面多將近 1 MB。
    *   這段 script 必須是 `<head>` 裡的同步 script（不加 `defer`／`async`，放在頭像之前），才接得到頭像的錯誤；它比對的是頭像網址的前半段，改 `<img>` 的網址時要一起改。
    *   **為什麼要兩段**：jsDelivr 不支援超過 50 MB 的 GitHub repo，這個素材庫約 7 GB，所以 jsDelivr 會間歇回 `403`（「Package size exceeded the configured limit of 50 MB」）。`raw.githubusercontent.com` 沒有這個限制，但 GitHub 對未登入的請求有不公開的流量限制，所以放在後面，只接 jsDelivr 失敗的那幾張。
    *   這個素材庫、jsDelivr 和 GitHub 都不是我們能控制的，所以只當備援，不要改成主圖床：失效時只會回到破圖，不影響其他功能。站內不放圖片。
4.  **整頁的捲動條（P6-1）**：所有載入 `your.css` 的頁面（統計頁、登入頁、`auth_prompt`）在 `<head>` include `functions/views/partials/scrollbar.ejs`，從 jsDelivr 載入共用 repo [`arknights-gacha/gacha-analyze-common`](https://github.com/arknights-gacha/gacha-analyze-common) 的 `scrollbar.js`，鎖定 tag 並加上 `integrity`。它是鷹角官網捲動條的 vanilla JS 版，外觀全部用 `your.css` 已有的官方 class，共用 repo 裡不放 CSS。`html` 是 `overflow: hidden`，實際捲動的是 `body`，所以捲動條掛在整頁。統計頁的軌道從頁首 `.n9kTOc` 的下緣開始，其他頁面沒有頁首，從頂端開始。
    *   **升版**：共用 repo 發新 tag 之後，三站的 `partials/scrollbar.ejs` 都要改 tag 和 `integrity`，再部署（每站只有這一個地方）。`integrity` 要用 jsDelivr 實際提供的檔案計算（流程見共用 repo 的 `agent.md`）。
    *   **[CRITICAL] tag 不能移動或重打**：jsDelivr 會永久保存每個 tag 第一次抓到的內容。tag 移動之後 `integrity` 對不上，瀏覽器就不執行它，捲動條會消失。有問題一律在共用 repo 發新版。
    *   載入失敗（jsDelivr 連不上、被擋、`integrity` 不符）只是沒有捲動條。初始化那段用 `if (window.GachaScrollbar)` 判斷，頁面其他功能不受影響。
    *   原生捲軸：Chromium、Safari 的被官方 CSS 藏起來；Firefox 的刻意保留，所以 Firefox 上會同時看到兩條。
    *   **隱私權頁、更新日誌刻意不加**：它們沒有載入 `your.css`，沒有官方樣式可用，捲動的是整個視窗，原生捲軸本來就在。新增頁面時，有載入 `your.css` 的才 include 這個片段。
5.  **登入狀態的 cookie 一律經過共用模組（P4-2）**：`__session` 的讀寫都用共用 repo [`arknights-gacha/gacha-analyze-common`](https://github.com/arknights-gacha/gacha-analyze-common) 的 `session.js`，以 npm 依賴安裝（`functions/package.json` 的 `github:arknights-gacha/gacha-analyze-common#<tag>`）。`index.js` 用 `createSession({ key: 'uid', fromLegacy })` 設定一次，之後只呼叫 `getSession`、`setSession`、`clearSession`。
    *   **[CRITICAL] 不要直接讀寫 `req.signedCookies.__session` 或 `res.cookie('__session', …)`**：舊 cookie 的升級和 cookie 選項（`{ signed: true, httpOnly: true }`）都集中在模組裡，繞過它就會有某一處忘了升級或漏了 `httpOnly`。簽章仍然由本站的 `cookieParser(secret)` 負責，模組不碰密鑰。
    *   本站的 cookie 是物件 `{ uid }`，帳號已上鎖時多一把 `lockKey`（見下一點），等待頁抓取期間另外帶 `pending`（第 7 點）。2026-03～06 寫過的舊裸字串（只有 uid）讀到時會升級成 `{ uid }` 並寫回，使用者不會被登出；2026-12 以前寫的 `{ uid, authUid }` 也讀得懂，`authUid` 已經不用了。
    *   **升版**：共用 repo 發新 tag 之後，改 `functions/package.json` 的 tag，在有 `git` 的電腦上執行 `npm --prefix functions install "github:arknights-gacha/gacha-analyze-common#<tag>" --package-lock-only` 更新 lockfile（共用 repo 是 SHA-256 格式，解析 tag 要用 `git`），確認 `git diff functions/package-lock.json` 只變了這一筆，再 `firebase deploy --only functions`。部署時 predeploy 和 Cloud Build 都照 lockfile 安裝，不需要 `git`；GitHub 連不上時那次部署會失敗，線上繼續跑舊版，晚點重試即可。
    *   **[CRITICAL] tag 不能移動或重打**：lockfile 記的是 tag 當時的 commit，tag 移動之後兩邊就對不上。有問題一律在共用 repo 發新版。
6.  **資料上鎖（P6-20）**：上鎖要登入 Google，`users/{uid}` 的 `info.Lock` 記下那個 Google 帳號的 Firebase uid，同時產生一把 32 bytes 的隨機鑰匙存進 `info.Key`（`crypto.randomBytes(32).toString('base64url')`）。已上鎖的帳號，cookie 的 `lockKey` 要等於 `info.Key`（用 `crypto.timingSafeEqual` 比對）才看得到統計頁、`/export`，也才能解鎖。
    *   拿得到鑰匙的只有三處：上鎖的人、`POST /login_locked` 通過 Google 驗證（Google 帳號等於 `info.Lock`）的人、用官方憑證（`method=cookie`，App、擴充也走這裡）登入的人。官方憑證證明了帳號是自己的，所以不論鎖是誰上的都能直接解開。
    *   解鎖不用再登入 Google：看得到統計頁就代表有鑰匙，由伺服器檢查。不要改成「只把按鈕藏起來」：`/api/toggleLock` 誰都能直接呼叫，cookie 也能用 `index.js` 裡公開的密鑰偽造。
    *   **[CRITICAL] 不要把 `info.Lock` 放進 cookie**：以前 cookie 的 `authUid` 就是它，同一個 Google 帳號鎖了好幾個帳號時，其中任何一個帳號的主人都能拿它偽造 cookie，看其他帳號的資料。鑰匙也不能出現在 log、錯誤訊息或頁面上。
    *   重新上鎖會換一把鑰匙，舊 cookie 全部失效。P6-20 之前上的鎖沒有 `info.Key`，第一次有人通過驗證時才用 transaction 補產生，同時進來的請求只會產生一把。
    *   上鎖本身不要求官方憑證：知道 uid 的人都鎖得了別人的資料（`existing` 只憑 uid 就能登入沒上鎖的帳號），被鎖的人用官方憑證登入就能解開。
7.  **等待頁（P2-2）**：Firebase Hosting 60 秒就會回 504，所以官方憑證登入分成幾個請求，和終末地是同一套：
    *   `POST /login`（`method=cookie`）只用 `getUid` 驗證憑證（錯誤照舊顯示在登入頁）、已上鎖時給 `lockKey`，然後把 `{ userCookie, roleToken, since }` 放進 cookie 的 `pending`，轉到 `/loading`。這一步不寫 Firestore。
    *   `POST /fetch-logs` 抓取、合併、寫入；`GET /check-ready` 讓等待頁在 504 之後輪詢，完成時清掉 `pending`（`/fetch-logs` 的回應超過 60 秒就送不到瀏覽器，所以清除要放在這裡）。
    *   `users/{uid}` 的 `info` 多三個毫秒時間戳：`fetchStartedAt`（開始，也是互斥鎖）、`lastFetchedAt`（完成）、`fetchFailedAt`（失敗）。`pending.since` 之前的完成、失敗都不算這次登入的結果。
    *   **[CRITICAL] 失敗時寫 `fetchFailedAt`，不要改成把 `fetchStartedAt` 寫回 0**：那樣 `/check-ready` 只剩 `lastFetchedAt >= 0` 可比，以前抓成功過的帳號會被回報成完成，等待頁跳到舊資料、沒有任何錯誤（終末地 2026-12-24 以前就是這樣）。
    *   **[CRITICAL] `/fetch-logs` 一律以 `getUid` 回傳的 uid 為準**：密鑰公開，cookie 可以偽造成「別人的 uid ＋ 自己的憑證」，uid 不同就回 403、不寫任何東西。
    *   **`info.lastFetched` 只在抓取成功時寫**：它是 `getUid` 當下的秒數，外部報表把它有變的寫入算成一次抓取。不要和 `lastFetchedAt` 合併，也不要在 `/login` 先寫 `info`。
    *   新帳號第一次抓取就失敗時，`/fetch-logs` 刪掉自己建立、只剩時間戳的文件，和以前一樣不留下任何東西。
    *   `pending` 估算超過 3,800 bytes（瀏覽器的 cookie 上限約 4KB）時，`/login` 改回在同一個請求裡抓完。log 只記 cookie 的長度，不記內容。
    *   寫 `info` 時一律用 `set({ info: … }, { merge: true })` 或 dotted path 的 `update`，不要整個覆寫 `info`，否則會把 `Lock`、`Key` 一起蓋掉。
8.  **Google 登入（資料上鎖用）**：統計頁和 `auth_prompt` 都呼叫 `partials/google-login.ejs` 的 `googleIdToken()`，再把 idToken 送到 `/api/toggleLock` 或 `/login_locked` 由伺服器驗證。一般瀏覽器用 `signInWithPopup`；在本站 App 裡（有 `window.ReactNativeWebView`）改走下面的流程。App 的頁面是 Android WebView：Google 禁止在裡面登入，而彈出的登入視窗會落在外部瀏覽器，兩邊的 cookie、暫存不相通，結果回不來。
    1.  頁面送 `{ type: 'GOOGLE_LOGIN', state }` 給 App，`state` 是 32 個十六進位字元的隨機值。App 立刻呼叫 `window.onAppGoogleLogin({ started: true })`；3 秒內沒有回應就是 1.0.4 以前的 App，頁面顯示「請更新」。
    2.  App 用瀏覽器分頁（Custom Tab）打開 `https://arknights-txwy-gacha.firebaseapp.com/app-login?state=…`，在那個分頁裡用 `signInWithRedirect` 登入。
    3.  `/app-login` 拿到 idToken 後登出 Firebase，用 `intent://` 網址把 `state` 和 idToken 帶回 App。網址指定了 App 的 scheme 和套件名稱，別的 App 攔不到。
    4.  App 核對 `state` 之後呼叫 `onAppGoogleLogin({ idToken })`；失敗是 `{ error }`，使用者關掉分頁是 `{ cancelled: true }`。
    *   另一半在 App repo [`Arknights-TW-Gacha-Helper-App`](https://github.com/arknights-gacha/Arknights-TW-Gacha-Helper-App) 的 `lib/google-login.ts`，協定要兩邊一起改。**裝在手機上的 App 不會跟著網站更新**：改 `/app-login` 的網址、`state` 的格式或訊息時，舊版 App 要照樣能用，或看得到「請更新」。`app_login.ejs` 的 `APP_SCHEME`、`APP_PACKAGE` 要和 App 的 `app.json` 相同。
    *   **[CRITICAL] `/app-login` 只能用 `firebaseapp.com` 的網址打開**：轉址登入要和 Firebase 的登入中繼頁（`/__/auth/handler`）同網域。用 `web.app` 打開時，登入完回得來，但拿不到結果。
    *   **[CRITICAL] 不要改用 `GoogleAuthProvider`**：它會多要名稱和頭像，Firebase Authentication 會存下來。`OAuthProvider('google.com')` 只要 email。以前存的用 `scripts/auth-profile-cleanup.js` 清掉（一次性）。
    *   **不要刪除 Firebase Authentication 裡的使用者**：刪掉之後，同一個 Google 帳號再登入會拿到新的 uid，和 `info.Lock` 對不起來，那個人只剩官方憑證能解鎖。
    *   本機測試上鎖要多啟動 Auth 模擬器：`firebase emulators:start --only auth,functions,hosting`。`init.js` 的 `useEmulator=true` 會自動連過去；沒有啟動 `auth` 時連的是正式的 Google 登入。
9.  **更新日誌（P2-9）**：內容全部在 `functions/changelog.json`，由新到舊，每個版本是 `{ "version", "date", "items" }`。`/changelog` 和登入頁入口的「最近更新」都從它產生（`index.js` 把第一筆放進 `app.locals.latestUpdate`），所以加一筆只要改這個檔案。
    *   **使用者看得到的改動，和程式同一個提交，在最上面加一筆**。後端、維運的改動也可以寫。日期用實作那天。
    *   **版號** `主.次.修訂`：主版號是世代（1 本機程式、2 上一代網站、3 目前的 Firebase 版）；次版號是新功能、新的取得紀錄方式或新的資料機制；修訂號是修正、文案、樣式、SEO、維運。只記在這個檔案裡，不打 git tag。
    *   `items` 是純文字，頁面用 `<%= %>` 輸出，不能放 HTML。這一頁是公開的，不要寫主機、網路設定、個別帳號這類資訊。
    *   版面和隱私權頁同一套：文字靠左、不載入 `your.css`。這種長文字頁面不要用官方的置中樣式。

---

## 🚦 3. Development Guidelines (開發與上手指南)

**本地啟動與測試**：
1.  **安裝依賴**：切換至 `functions/` 目錄並執行 `npm install`。
2.  **啟動 Firebase 模擬器**：執行 `firebase emulators:start --only functions,hosting` 啟動本地測試伺服器（通常運行於 `localhost:5002`）。
3.  **部署上線**：確認無誤後，使用 `firebase deploy --only functions,hosting` 進行部署。

**代碼風格**：
*   **前端**：盡量維持 Vanilla JS，避免過早引入大型建置工具（如 Webpack/Vite）。
*   **後端**：維持無狀態 (Stateless)，確保所有的暫存與運算都不依賴特定的 Function 實例。

---

## ⚠️ 4. Trade-offs & Pitfalls (權衡取捨與已知陷阱)

在接手本專案時，請務必注意以下「雷區」與設計限制：

1.  **星級編碼陷阱 (Critical Pitfall - Rarity Index)**：
    *   台服官方 API 的 `item.rarity` 是**從 0 起算**的數字（`5` = 6 星、`2` = 3 星）。
    *   `utils.js` 的 `analyzeLogs` 直接以 `String(item.rarity)` 當 key，不做轉換。（悠星站的 API 回的是 `"6星"` 字串，才需要 `rarityMap` 轉成 `'5'`；台服沒有這段，不要照抄過來。）
    *   **警告**：因此，在統計資料（如 `allCounts`, `lastCounts`）中，**`['5']` 代表的是 6 星幹員**！在維護或修改前端數據渲染時，絕對不要把 `['6']` 當作 6 星，否則會報錯或顯示空白。
2.  **僅有幹員，沒有武器**：
    *   明日方舟的尋訪**只有幹員**。請勿將終末地的「武庫申領」或「武器/角色分離」邏輯直接套用過來。
3.  **防爬蟲與併發限制**：
    *   向官方抓取紀錄一律**循序**送出，一次只有一個請求在途。`fetchAllLogsSlowly` 每頁之間原本的 `sleep(200)` 在 2026-12-11 決定拿掉，`utils.js` 保留了那一行的註解。2026-12-11 以開發者帳號從本機用固定速率實測，每秒 20 個請求都沒有被限流；正式站不休息時約每秒 6 個。
    *   Cloud Logging 若出現 HTTP 429／403、非 JSON 的回應（防火牆頁面）或 API code 錯誤，先恢復那一行 `sleep(200)`。
    *   **請勿**改成並行請求（例如用 `Promise.all` 同時抓多頁）：頻率會成倍上升，也沒有實測過。
4.  **跨專案注意事項 (Cross-Project Awareness)**：
    *   如果您同時維護 `Firebase-endfieldgacha` (終末地)，請隨時意識到兩者的星級判定邏輯（0-indexed 映射 vs 數字原生星級）與卡池結構完全不同，切勿盲目複製貼上核心運算邏輯。
5.  **[CRITICAL] 每個 render `login`、`privacy`、`changelog`、`index` 的 `res.render()` 都要傳 `page`**：
    *   `partials/seo-head.ejs` 用 `page`（`''` 統計頁／`'login'`／`'privacy'`／`'changelog'`）組出 canonical 和 `og:url`。中介軟體已設 `res.locals.page = ''` 當安全網（render 傳的值會蓋過它），漏傳不會 500，但 canonical 會指到首頁，所以新增 render 時仍要明確傳值。`auth_prompt.ejs` 不 include partial，不用傳。
    *   對外宣告站台身分的網址一律用 `CANONICAL_ORIGIN`，不要用 `req.get('host')`：Firebase Hosting 把請求轉給 Function 之前，會把 `Host` 改寫成 Cloud Run 的網址。本機模擬器會原樣傳遞 `Host`，所以本機看不出這個問題。
    *   新增爬蟲看得到的頁面時，head 要 include `partials/seo-head`，也要加進 `/sitemap.xml`。
6.  **每一頁的 `<head>` 都要有 `<link rel="icon" type="image/png" href="/favicon.png" />`，新增頁面也一樣**：
    *   沒宣告的頁面，瀏覽器會去要 `/favicon.ico`。`firebase.json` 讓 Hosting 把它 301 到 `/favicon.png`，不會叫醒 Function，但多一次轉址；有宣告就直接拿到。
    *   `public/favicon.png` 不進版控，hosting 的 `predeploy` 會檢查它存在（見 README 的部署段落）。
