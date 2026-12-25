#!/usr/bin/env node
/**
 * 清掉 Firebase Authentication 裡存的 Google 名稱和頭像網址（一次性）。
 *
 * 舊版上鎖時用 GoogleAuthProvider 登入，Firebase 會一併存下 Google 帳號的名稱和頭像網址，本站沒有用到。
 * 新版只要求 email（functions/views/partials/google-login.ejs），這支清掉以前存的。
 *
 * 做法是用同一個 Firebase uid 覆寫那筆帳號，只帶回 Google 帳號編號、email 和時間。uid 不變，所以已有的鎖
 * （users/{uid} 的 info.Lock）不受影響。一般的更新只清得掉外層那份，Google 那一筆裡的會留著。
 * 每筆寫完都讀回來核對，不符就停下來。
 *
 * ⚠️ 要先部署新版網站再跑 --apply。舊版還在線上時清掉，那個人下次登入 Google 又會存回來。
 *
 * 用法（在本 repo 根目錄）：
 *   node scripts/auth-profile-cleanup.js                          # 只檢查，不寫入
 *   node scripts/auth-profile-cleanup.js --email <信箱> --apply    # 只清這個帳號，先拿自己的試
 *   node scripts/auth-profile-cleanup.js --apply                  # 全部清掉
 *
 * 需要：gcloud 已登入、對 arknights-txwy-gacha 有 Firebase Authentication 讀寫權限；Node 18.3 以上。
 * 輸出只有筆數，不輸出任何帳號資料。
 */
const { execFileSync } = require('child_process');
const { parseArgs } = require('util');

const PROJECT = 'arknights-txwy-gacha';
const EMULATOR = process.env.FIREBASE_AUTH_EMULATOR_HOST; // 只有測試時才設
const API = `${EMULATOR ? `http://${EMULATOR}/` : 'https://'}identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts`;

let token;

async function call(method, path, body) {
    const res = await fetch(API + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'x-goog-user-project': PROJECT },
        body: body && JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${json.error && json.error.message}`);
    return json;
}

async function* allAccounts() {
    let next = '';
    do {
        const page = await call('GET', `:batchGet?maxResults=500${next && `&nextPageToken=${encodeURIComponent(next)}`}`);
        yield* page.users || [];
        next = page.nextPageToken;
    } while (next);
}

const providers = account => account.providerUserInfo || [];
const hasProfile = account => [account, ...providers(account)].some(x => x.displayName || x.photoUrl);

async function clean(account) {
    const google = providers(account)[0];
    const { localId, email, emailVerified, disabled, createdAt, lastLoginAt } = account;
    const { error } = await call('POST', ':batchCreate', {
        allowOverwrite: true,
        users: [{
            localId, email, emailVerified, disabled, createdAt, lastLoginAt,
            providerUserInfo: [{ providerId: google.providerId, rawId: google.rawId, email: google.email }],
        }],
    });
    if (error && error.length) throw new Error(`覆寫失敗：${error[0].message}`);

    const after = ((await call('POST', ':lookup', { localId: [localId] })).users || [])[0];
    const same = after && after.email === email && after.createdAt === createdAt
        && providers(after).length === 1 && providers(after)[0].rawId === google.rawId;
    if (!same || hasProfile(after)) throw new Error('覆寫之後讀回來的內容不符');
}

(async () => {
    const { apply, email } = parseArgs({ options: { apply: { type: 'boolean' }, email: { type: 'string' } } }).values;
    token = EMULATOR ? 'owner' : execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
    console.log(apply ? '模式：--apply（會寫入）' : '模式：只檢查（不寫入）');

    const accounts = [];
    for await (const a of allAccounts()) if (email === undefined || a.email === email.toLowerCase()) accounts.push(a);
    const found = accounts.filter(hasProfile);
    // 本站只開放 Google 登入；有別種登入方式的帳號不是上鎖產生的，不處理
    const targets = found.filter(a => providers(a).length === 1 && providers(a)[0].providerId === 'google.com');
    console.log(`帳號 ${accounts.length} 個，存有名稱或頭像的 ${found.length} 個，其中可以清的 ${targets.length} 個`);
    if (!apply) return;

    let done = 0;
    try {
        for (const a of targets) {
            await clean(a);
            done++;
        }
    } finally {
        console.log(`已清掉 ${done} 個`);
    }
})().catch(e => { console.error(e.message); process.exit(1); });
