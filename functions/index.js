const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const express = require('express');
const path = require('path');
const { 
    getUid, 
    fetchAllLogsSlowly, 
    mergeLogs, 
    analyzeLogs,
    patchMissingSiteNames,
    displayTime,
    earliestServerDate,
    withUtcTime
} = require('./utils');
const { decodeLogs, encodeLogs } = require('./logstore');
const crypto = require('crypto');

admin.initializeApp();
const db = admin.firestore();

const app = express();
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

// Trust proxy for Firebase Hosting
app.set('trust proxy', 1);

const rateLimit = require('express-rate-limit');
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: '存取過於頻繁，請稍後再試。',
  skip: (req, res) => process.env.FUNCTIONS_EMULATOR === 'true'
});
app.use(limiter);

app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, '../public'))); // Serving CSS logic

// 對外宣告站台身分的網址（canonical、og:url、JSON-LD、sitemap.xml）一律用這個常數，不用 req.get('host')：
// Firebase Hosting 把請求轉給 Function 之前，會把 Host 改寫成 Cloud Run 的網址。
// 網域寫死也順便避免 web.app 和 firebaseapp.com 被當成兩個網站重複索引。
const CANONICAL_ORIGIN = 'https://arknights-txwy-gacha.web.app';
app.use((req, res, next) => {
    res.locals.origin = CANONICAL_ORIGIN;
    // 安全網：partials/seo-head.ejs 會用到 page，漏傳時不要整頁 500（res.render() 傳的值會蓋過這裡）。
    // 漏傳時 canonical 會指到首頁，所以新增 render 時仍要明確傳 page
    res.locals.page = '';
    next();
});

// 更新日誌（/changelog）的內容，新的在最上面。登入頁的入口用 latestUpdate 顯示最近一次更新
const changelog = require('./changelog.json');
app.locals.latestUpdate = changelog[0];

// 只列爬蟲看得到的頁面：/ 對沒登入的訪客會 302 到 /login
app.get('/sitemap.xml', (req, res) => {
    const pages = [
        { path: '/login', changefreq: 'weekly', priority: '1.0' },
        { path: '/privacy', changefreq: 'yearly', priority: '0.3' },
        { path: '/changelog', changefreq: 'monthly', priority: '0.3' },
    ];
    const entries = pages.map(p => `  <url>
    <loc>${CANONICAL_ORIGIN}${p.path}</loc>
    <changefreq>${p.changefreq}</changefreq>
    <priority>${p.priority}</priority>
  </url>`);
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600'); // 讓 Hosting 的 CDN 快取，不用每次被爬都叫醒 Function
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join('\n')}
</urlset>
`);
});

// Basic session using a cookie (cookie-parser and basic token can be better, but we will use a simple UID cookie for this example app to replace Flask Session)
const cookieParser = require('cookie-parser');
app.use(cookieParser('firebase-arknights-secret'));

// __session 的讀寫一律經過三站共用的 gacha-analyze-common session.js（P4-2），不要在這裡直接讀寫 req.signedCookies.__session。
// 內容是 { uid }，帳號已上鎖時多一把 lockKey（P6-20，見下面的資料上鎖）。
// 舊的裸字串 cookie（2026-03～06 寫的 uid）讀到時會自動升級成 { uid } 並寫回，使用者不會被登出；
// 2026-12 以前寫的 { uid, authUid } 也照樣讀得懂，authUid 已經不看了
const { createSession } = require('gacha-analyze-common/session');
const { getSession, setSession, clearSession } = createSession({ key: 'uid', fromLegacy: (s) => ({ uid: s }) });

// 資料上鎖（P6-20）：上鎖時產生一把隨機鑰匙存進 info.Key，和 info.Lock（上鎖的 Google 帳號的 Firebase uid）在同一份文件。
// 帳號已上鎖時，session 的 lockKey 要等於 info.Key 才看得到統計頁、/export，也才能解鎖；解鎖不用再登入 Google。
// 拿得到鑰匙的只有：上鎖的人、/login_locked 通過 Google 驗證的人、用官方憑證（method=cookie）登入的人。
// [CRITICAL] info.Lock 不能放進 cookie：以前 cookie 裡的 authUid 就是它，等於「被同一個 Google 帳號鎖住的所有帳號」的通行碼。
// 鑰匙也不能出現在 log、錯誤訊息或頁面上
function newLockKey() {
    return crypto.randomBytes(32).toString('base64url');
}

function lockKeyMatches(info, sessionData) {
    if (typeof info.Key !== 'string' || typeof sessionData.lockKey !== 'string') return false;
    const expected = Buffer.from(info.Key);
    const given = Buffer.from(sessionData.lockKey);
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// 取出已上鎖帳號的鑰匙。P6-20 之前上的鎖沒有 info.Key，第一次有人通過驗證時才補產生，
// 用 transaction 讓同時進來的請求只產生一把。帳號沒上鎖（或剛被解鎖）時回傳 null
async function getOrCreateLockKey(userDocRef) {
    return db.runTransaction(async (t) => {
        const doc = await t.get(userDocRef);
        const info = (doc.exists && doc.data().info) || {};
        if (!info.Lock) return null;
        if (typeof info.Key === 'string' && info.Key) return info.Key;
        const key = newLockKey();
        t.update(userDocRef, { 'info.Key': key });
        return key;
    });
}

function sessionFor(uid, lockKey) {
    return lockKey ? { uid: uid, lockKey: lockKey } : { uid: uid };
}

// 等待頁（P2-2，照終末地的 /loading、/fetch-logs、/check-ready）：官方憑證登入不在 POST /login 這一個請求裡抓完，
// Firebase Hosting 60 秒就會回 504（2026-11 有 3 次）。/login 只驗證憑證、馬上轉到 /loading，抓取交給 /fetch-logs，
// 超過 60 秒時等待頁改去輪詢 /check-ready。
// 憑證跨請求只放在 __session 的 pending 裡，不進 Firestore（users/{uid} 被 BigQuery 監聽，寫進去就是永久的）。
// Firestore 只多 info 裡三個毫秒時間戳：fetchStartedAt 開始、lastFetchedAt 完成、fetchFailedAt 失敗。
// 它們和 info.lastFetched（getUid 當下的秒數，datastudio 的報表靠它算抓取次數）是不同的欄位，不要合併；
// lastFetched 也因此只在抓取成功時寫。pending.since 是 /login 的時間：只有它之後的完成、失敗才算這次登入的結果。
//
// 判定「這次抓取已經死了」的門檻，必須略大於 timeoutSeconds(300)。一般錯誤由 /fetch-logs 的 catch 寫下 fetchFailedAt，
// 所以這個等待只發生在 Function 被硬砍（逾時／OOM）的情況
const FETCH_STALE_MS = 320 * 1000;
const FETCH_MARKERS = ['fetchStartedAt', 'lastFetchedAt', 'fetchFailedAt'];

// pending 要放 ak-user-tw 和 X-Role-Token 兩個官方憑證。cookie 超過約 4KB 時瀏覽器會默默丟掉它，
// 這時改走以前的同步抓取（行為和 P2-2 以前相同）。長度是估算的上限：JSON 經 URL 編碼後，
// 加上 s:、j: 前綴和簽章（44 字元，URL 編碼後最多 130）
const SESSION_COOKIE_LIMIT = 3800;
function sessionCookieSize(data) {
    return '__session='.length + encodeURIComponent('s:j:' + JSON.stringify(data)).length + 130;
}

// 抓取、合併、寫入，/fetch-logs 和同步抓取共用。先寫 data/logs，再寫 info（含 lastFetched 和完成標記 lastFetchedAt），
// 完成標記一定最後寫。merge 只寫 infoData 裡有的欄位，info.Lock、info.Key 不會被蓋掉
async function fetchAndStore(userDocRef, uid, infoData, roleToken, userCookie, existingInfo) {
    let logs = await fetchAllLogsSlowly(uid, roleToken, userCookie);
    console.log(`Fetched ${logs.length} logs`);

    infoData.ts = existingInfo.ts || Math.floor(Date.now() / 1000);

    const logsDocRef = userDocRef.collection('data').doc('logs');
    const logsDoc = await logsDocRef.get();
    if (logsDoc.exists) {
        const data = logsDoc.data();
        let existing = decodeLogs(data);
        logs = mergeLogs(logs, existing);
    }

    // 壓縮後存成 Bytes，格式與上限見 logstore.js（P6-3）
    await logsDocRef.set(encodeLogs(logs));

    infoData.lastFetchedAt = Date.now();
    await userDocRef.set({ info: infoData }, { merge: true });
}

// 抓取失敗：寫下失敗的時間，互斥放行（可以立刻重試）、/check-ready 回報失敗。
// ⚠️ 不要改成「把 fetchStartedAt 寫回 0」：那樣 /check-ready 只剩 lastFetchedAt >= 0 可比，以前抓成功過的帳號會被回報成完成。
// 這次才建立的文件（新帳號第一次就失敗）直接刪掉，和以前一樣不留下任何東西；文件裡只剩時間戳時才刪
async function markFetchFailed(userDocRef, createdHere) {
    if (createdHere) {
        const deleted = await db.runTransaction(async (t) => {
            const doc = await t.get(userDocRef);
            if (!doc.exists) return true;
            const data = doc.data();
            const onlyMarkers = Object.keys(data).every(k => k === 'info')
                && Object.keys(data.info || {}).every(k => FETCH_MARKERS.includes(k));
            if (!onlyMarkers) return false;
            t.delete(userDocRef);
            return true;
        });
        if (deleted) return;
    }
    await userDocRef.set({ info: { fetchFailedAt: Date.now() } }, { merge: true });
}

app.get('/', async (req, res) => {
    const sessionData = getSession(req, res);
    if (!sessionData) {
        return res.redirect('/login');
    }
    
    const uid = sessionData.uid;

    try {
        const userDoc = await db.collection('users').doc(uid).get();
        if (!userDoc.exists) {
            return res.redirect('/login');
        }

        let info = userDoc.data().info || {};

        // Authorization check for locked data
        if (info.Lock && !lockKeyMatches(info, sessionData)) {
            return res.render('auth_prompt', { method: 'reauth', uid: uid, logs: null, flash: '您的授權已過期或資料已上鎖，請重新驗證' });
        }
        
        let nickname = info.nickName || uid;
        
        const logsDoc = await db.collection('users').doc(uid).collection('data').doc('logs').get();
        let logs = [];
        if (logsDoc.exists) {
            const data = logsDoc.data();
            logs = decodeLogs(data);
        }
        
        // Patch missing siteNames
        const patchResult = await patchMissingSiteNames(logs);
        if (patchResult.isDirty) {
            logs = patchResult.patchedLogs;
            await db.collection('users').doc(uid).collection('data').doc('logs').set(encodeLogs(logs));
        }
        
        // Analyze logs to plot and interval markup
        const analyzed = analyzeLogs(logs);
        
        res.render('index', {
            logs: analyzed.logs,
            stats: analyzed,
            nickname: nickname,
            uid: uid,
            isLocked: !!info.Lock,
            displayTime: displayTime,
            earliestServerDate: earliestServerDate,
            page: ''
        });
    } catch (e) {
        console.error(e);
        res.render('login', { flash: '加載錯誤，請重新登入', page: 'login' });
    }
});

app.get('/login', (req, res) => {
    res.render('login', { flash: null, page: 'login' });
});

app.get('/privacy', (req, res) => {
    res.render('privacy', { page: 'privacy' });
});

app.get('/changelog', (req, res) => {
    res.render('changelog', { changelog, page: 'changelog' });
});

app.post('/login', async (req, res) => {
    const method = req.body.method;
    
    try {
        if (method === 'cookie') {
            const userCookie = req.body.cookie.trim().replace(/[\r\n]+/g, '');
            const roleToken = req.body.token.trim().replace(/[\r\n]+/g, '');
            
            // 先驗證憑證（1 個請求）：過期、貼錯的話照舊在登入頁顯示錯誤。抓取交給 /fetch-logs（P2-2）
            const [uid, infoData] = await getUid(roleToken, userCookie);
            console.log(`UID: ${uid}`);

            const userDocRef = db.collection('users').doc(uid);
            const userDoc = await userDocRef.get();
            const existingInfo = (userDoc.exists && userDoc.data().info) || {};

            // 官方憑證證明帳號是自己的：已上鎖時直接給鑰匙，不管鎖是誰上的都能解開（P6-20）
            const lockKey = existingInfo.Lock ? await getOrCreateLockKey(userDocRef) : null;
            const sessionData = sessionFor(uid, lockKey);
            const pendingSession = Object.assign({}, sessionData, { pending: { userCookie, roleToken, since: Date.now() } });

            // log 只記長度，不記內容
            const cookieSize = sessionCookieSize(pendingSession);
            if (cookieSize > SESSION_COOKIE_LIMIT) {
                // 憑證太長、放不進 cookie：照舊在這個請求裡抓完（超過 60 秒會看到 504，但 Function 會跑完並寫入）
                console.warn(`session cookie would be ${cookieSize} bytes, fetching synchronously`);
                await fetchAndStore(userDocRef, uid, infoData, roleToken, userCookie, existingInfo);
                setSession(res, sessionData);
                return res.redirect('/');
            }
            console.log(`session cookie ${cookieSize} bytes`);

            setSession(res, pendingSession);
            return res.redirect('/loading');
        } else if (method === 'existing') {
            const uid = req.body.uid;
            const userDoc = await db.collection('users').doc(uid).get();
            if (userDoc.exists) {
                const info = userDoc.data().info || {};
                if (info.Lock) {
                    return res.render('auth_prompt', { method: 'existing', uid: uid, logs: null, flash: null });
                }
                setSession(res, sessionFor(uid, null));
                return res.redirect('/');
            } else {
                return res.render('login', { flash: '找不到該 ID 的紀錄', page: 'login' });
            }
        } else if (method === 'upload') {
            const uid = req.body.uid;
            const logs = req.body.logs;
            if (!uid || uid.length < 5 || isNaN(uid)) {
                return res.status(400).send('請提供有效的 ID');
            }
            if (logs && Array.isArray(logs)) {
                const userDocRef = db.collection('users').doc(uid);
                const userDoc = await userDocRef.get();
                
                if (userDoc.exists) {
                    const info = userDoc.data().info || {};
                    if (info.Lock) {
                        return res.render('auth_prompt', { method: 'upload', uid: uid, logs: logs, flash: null });
                    }
                } else {
                    await userDocRef.set({ info: { uid: uid, nickName: uid, ts: Math.floor(Date.now() / 1000) } }, { merge: true });
                }
                
                const logsDocRef = userDocRef.collection('data').doc('logs');
                await logsDocRef.set(encodeLogs(logs));

                setSession(res, sessionFor(uid, null));
                return res.redirect('/');
            } else {
                return res.status(400).send('請提供 ID 與檔案格式錯誤');
            }
        }
    } catch (e) {
        console.error(e.stack || e); // 不印整個錯誤物件：axios 的錯誤帶著請求標頭，憑證會進 Cloud Logging
        return res.render('login', { flash: e.toString(), page: 'login' });
    }
});

// --- 等待頁（P2-2）：避開 Firebase Hosting 60 秒的逾時 ---

app.get('/loading', (req, res) => {
    const sessionData = getSession(req, res);
    if (!sessionData) return res.redirect('/login');
    res.render('loading');
});

app.post('/fetch-logs', async (req, res) => {
    const sessionData = getSession(req, res);
    if (!sessionData) return res.status(401).json({ error: 'unauthorized' });
    const uid = sessionData.uid;

    // 憑證來自 cookie，不是 Firestore
    const pending = sessionData.pending;
    if (!pending) return res.json({ success: true, message: 'already done' });
    // 清掉 pending、保留鑰匙
    const doneSession = sessionFor(uid, sessionData.lockKey);

    const userDocRef = db.collection('users').doc(uid);
    let started = false;
    let createdHere = false;
    try {
        const userDoc = await userDocRef.get();
        const info = (userDoc.exists && userDoc.data().info) || {};
        const startedAt = info.fetchStartedAt || 0;
        const fetchedAt = info.lastFetchedAt || 0;
        const failedAt = info.fetchFailedAt || 0;

        // 這次登入的抓取已經跑完了（等待頁在抓取途中被關掉，或清掉 pending 的回應被 Hosting 換成 504）：不用再抓一次
        if (pending.since && fetchedAt >= pending.since) {
            setSession(res, doneSession);
            return res.json({ success: true, message: 'already done' });
        }

        // 互斥：重新整理 /loading 不要讓第二次抓取和第一次並行（向官方的請求只能循序送出）。
        // 這是 best-effort 的保護，要擋的是使用者重新整理，不是高併發。上一次失敗（fetchFailedAt 比開始新）就放行
        const inProgress = startedAt > Math.max(fetchedAt, failedAt) && (Date.now() - startedAt) < FETCH_STALE_MS;
        if (inProgress) {
            return res.json({ success: true, inProgress: true, message: 'already running' });
        }

        // 一致性檢查：一律以官方回傳的 uid 為準。密鑰公開，cookie 可以偽造成「別人的 uid ＋ 自己的憑證」，
        // 不檢查的話會把自己的紀錄寫進別人的帳號。順便拿到這次要寫的 infoData（含 lastFetched）
        const [apiUid, infoData] = await getUid(pending.roleToken, pending.userCookie);
        if (String(apiUid) !== String(uid)) {
            console.warn('uid consistency check failed');
            setSession(res, doneSession);
            return res.status(403).json({ error: 'uid does not match these credentials' });
        }

        // 標記開始（只有時間戳）。新帳號在這一步建立文件
        createdHere = !userDoc.exists;
        await userDocRef.set({ info: { fetchStartedAt: Date.now() } }, { merge: true });
        started = true;

        await fetchAndStore(userDocRef, uid, infoData, pending.roleToken, pending.userCookie, info);

        // 清掉 cookie 裡的憑證。這個 Set-Cookie 只有 60 秒內跑完時送得到瀏覽器，所以 /check-ready 也會清
        setSession(res, doneSession);
        return res.json({ success: true });
    } catch (e) {
        console.error('fetch-logs error:', e.stack || e); // 同 /login，不印整個錯誤物件
        // 還沒開始抓就失敗（例如憑證剛好過期）不寫任何東西：這種錯誤一定在 60 秒內回到瀏覽器
        if (started) {
            try { await markFetchFailed(userDocRef, createdHere); } catch (ignore) {}
        }
        return res.status(500).json({ error: e.message });
    }
});

// /check-ready 是毫秒級請求，它的回應一定送達得了，所以清掉憑證也放在這裡
app.get('/check-ready', async (req, res) => {
    const sessionData = getSession(req, res);
    if (!sessionData) return res.status(401).json({ ready: false });
    const uid = sessionData.uid;
    const pending = sessionData.pending;

    try {
        const userDoc = await db.collection('users').doc(uid).get();
        // 文件不存在又還有 pending：新帳號第一次就抓取失敗，文件被 markFetchFailed 刪掉了
        if (!userDoc.exists) return res.json(pending ? { ready: false, failed: true } : { ready: false });

        const info = userDoc.data().info || {};
        const startedAt = info.fetchStartedAt || 0;
        const fetchedAt = info.lastFetchedAt || 0;
        const failedAt = info.fetchFailedAt || 0;
        // 只看這次登入：since 之前的完成、失敗、開始都是上一次登入的
        const since = (pending && pending.since) || 0;

        if (fetchedAt > 0 && fetchedAt >= startedAt && fetchedAt >= since) {
            if (pending) setSession(res, sessionFor(uid, sessionData.lockKey));
            return res.json({ ready: true });
        }
        // 失敗：憑證留在 cookie 裡，等待頁的「重新嘗試」可以直接再抓
        if (failedAt > 0 && failedAt >= startedAt && failedAt >= since) {
            return res.json({ ready: false, failed: true });
        }
        // 逾時未完成：Function 被硬砍，catch 沒有執行
        if (startedAt > 0 && startedAt >= since && (Date.now() - startedAt) >= FETCH_STALE_MS) {
            return res.json({ ready: false, failed: true });
        }
        return res.json({ ready: false });
    } catch (e) {
        return res.json({ ready: false });
    }
});

app.get('/export', async (req, res) => {
    const sessionData = getSession(req, res);
    if (!sessionData) {
        return res.redirect('/login');
    }
    const uid = sessionData.uid;

    try {
        const userDoc = await db.collection('users').doc(uid).get();
        if (!userDoc.exists) {
            return res.status(404).send('找不到紀錄');
        }

        const info = userDoc.data().info || {};
        if (info.Lock && !lockKeyMatches(info, sessionData)) {
            return res.status(401).send('資料已上鎖，請重新驗證');
        }

        const logsDoc = await db.collection('users').doc(uid).collection('data').doc('logs').get();
        if (!logsDoc.exists) {
            return res.status(404).send('找不到紀錄');
        }
        const data = logsDoc.data();
        const logs = decodeLogs(data);
        res.setHeader('Content-disposition', `attachment; filename=visit_logs_${uid}.json`);
        res.setHeader('Content-type', 'application/json');
        res.send(JSON.stringify(withUtcTime(logs), null, 2));
    } catch (e) {
        console.error(e);
        res.status(500).send('伺服器錯誤，請稍後再試');
    }
});

app.get('/logout', (req, res) => {
    clearSession(res);
    res.redirect('/login');
});

// 台服 App 的 Google 登入：App 的 WebView 裡登入不了 Google，所以 App 用瀏覽器分頁打開這一頁，登入完帶著 idToken 回去。
// 只能用 firebaseapp.com 的網址打開：轉址登入要和 Firebase 的登入中繼頁（/__/auth/handler）同網域，web.app 拿不到結果
app.get('/app-login', (req, res) => {
    res.render('app_login');
});

// Post handler for Firebase Auth token verification
app.post('/login_locked', async (req, res) => {
    const { idToken, uid, method, logs } = req.body;
    try {
        const decodedToken = await admin.auth().verifyIdToken(idToken);
        const authUid = decodedToken.uid;
        
        const userDocRef = db.collection('users').doc(uid);
        const userDoc = await userDocRef.get();
        if (!userDoc.exists) return res.status(404).json({ success: false, error: '找不到該 ID 的紀錄' });
        
        const info = userDoc.data().info || {};
        if (info.Lock !== authUid) {
            return res.status(403).json({ success: false, error: '帳號授權不符，無法解鎖資料' });
        }
        
        if (method === 'upload' && logs) {
            const logsDocRef = userDocRef.collection('data').doc('logs');
            await logsDocRef.set(encodeLogs(logs));
        }

        const lockKey = await getOrCreateLockKey(userDocRef);
        setSession(res, sessionFor(uid, lockKey));
        return res.json({ success: true, redirect: '/' });
    } catch (e) {
        console.error(e);
        return res.status(401).json({ success: false, error: '驗證失敗' });
    }
});

// API endpoint for toggling the lock
app.post('/api/toggleLock', async (req, res) => {
    const sessionData = getSession(req, res);
    if (!sessionData) {
        return res.status(401).json({ success: false, error: '登入狀態已失效，請重新登入' });
    }
    const uid = sessionData.uid;
    
    const { idToken, action } = req.body;
    try {
        const userDocRef = db.collection('users').doc(uid);

        if (action === 'lock') {
            // 上鎖要登入 Google，鎖記在這個 Google 帳號上。上鎖不要求官方憑證（P6-20 的 D7 b），
            // 所以知道 uid 的人都鎖得了；被別人鎖住的帳號用官方憑證登入就能拿到鑰匙解開
            const decodedToken = await admin.auth().verifyIdToken(idToken);
            const tokenUid = decodedToken.uid;
            const key = newLockKey();
            const result = await db.runTransaction(async (t) => {
                const doc = await t.get(userDocRef);
                if (!doc.exists) return 'not-found';
                if ((doc.data().info || {}).Lock) return 'locked';
                t.update(userDocRef, { 'info.Lock': tokenUid, 'info.Key': key });
                return 'ok';
            });
            if (result === 'not-found') return res.status(404).json({ success: false, error: '找不到該 ID 的紀錄' });
            if (result === 'locked') return res.status(400).json({ success: false, error: '資料已經上鎖' });
            setSession(res, sessionFor(uid, key));
            return res.json({ success: true });
        } else if (action === 'unlock') {
            // 解鎖對使用者是無條件的：看得到統計頁（session 的鑰匙等於 info.Key）就能解，不用再登入 Google（P6-20）
            const { FieldValue } = require('firebase-admin/firestore');
            const result = await db.runTransaction(async (t) => {
                const doc = await t.get(userDocRef);
                if (!doc.exists) return 'not-found';
                const info = doc.data().info || {};
                if (!info.Lock) return 'ok';   // 已經解開了（例如在另一個分頁）：結果一樣，當成成功
                if (!lockKeyMatches(info, sessionData)) return 'denied';
                t.update(userDocRef, { 'info.Lock': FieldValue.delete(), 'info.Key': FieldValue.delete() });
                return 'ok';
            });
            if (result === 'not-found') return res.status(404).json({ success: false, error: '找不到該 ID 的紀錄' });
            if (result === 'denied') return res.status(403).json({ success: false, error: '授權不符，請重新登入後再試' });
            setSession(res, sessionFor(uid, null));
            return res.json({ success: true });
        }
        return res.status(400).json({ success: false, error: '不明的操作' });
    } catch (e) {
        console.error(e);
        return res.status(500).json({ success: false, error: '伺服器錯誤：' + (e.message || e.toString()) });
    }
});

// Export the Express app as a Firebase Function (HTTP), set region to Taiwan and restrict maxInstances for cost control
// timeoutSeconds 300（預設 60）：/fetch-logs 循序抓完所有分頁，近 90 天紀錄很多的帳號會超過 60 秒
// （2026-11 有 3 次在當時同步抓取的 POST /login 被切斷，TODO P6-8）。Hosting 仍在 60 秒回 504，
// 等待頁收到 504 會改去輪詢 /check-ready（P2-2）。上面的 FETCH_STALE_MS 必須大於這裡。
exports.app = onRequest({ region: "asia-east1", invoker: "public", maxInstances: 20, concurrency: 40, memory: "512MiB", timeoutSeconds: 300 }, app);
