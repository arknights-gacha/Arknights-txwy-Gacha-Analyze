#!/usr/bin/env node
/**
 * 清掉資料庫裡被寫成 poolId 的 siteName（一次性）。
 *
 * 舊版的 patchMissingSiteNames 在卡池表查不到某個池時，會拿 poolName 或 poolId 當備援名稱寫回資料庫，
 * 而官方 API 近期的 poolName 是空字串，所以 siteName 變成像 `LINKAGE_TC_42_0_8` 這樣的 poolId，
 * 而且之後永遠不會被更正。這支只刪掉下面兩種紀錄的 siteName 欄位，新版程式會重新補上正確的名稱：
 *   1. siteName 含有 `_TC_`（被寫成 poolId）：卡池表收錄該池之後補上正式名稱
 *   2. 新人池（poolId 以 `BOOT_` 開頭）的 siteName 不是「新人特惠尋訪」：新人池不在卡池表裡，舊版寫入的是 poolName；
 *      新版有固定規則，玩家下次打開統計頁就會補上「新人特惠尋訪」
 *
 * ⚠️ 要先部署新版的 functions 再跑 --apply。舊版還在線上時刪掉，玩家下次打開統計頁又會被寫回備援名稱。
 *
 * 用法（在本 repo 根目錄）：
 *   node scripts/sitename-cleanup.js            # 只檢查，不寫入
 *   node scripts/sitename-cleanup.js --apply    # 實際刪除
 *
 * 需要：gcloud 已登入、對 arknights-txwy-gacha 有 Firestore 讀寫權限；Node 18 以上（內建 fetch）。
 * 輸出只有筆數與 poolId，不輸出任何使用者 id。
 * 寫入帶 updateTime 前置條件：掃描之後文件若被玩家的登入改過，那一份會跳過，重跑一次即可。
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { decodeLogs } = require(path.resolve(__dirname, '../functions/logstore.js'));

const PROJECT = 'arknights-txwy-gacha';
const ROOT = `projects/${PROJECT}/databases/(default)/documents`;
const API = 'https://firestore.googleapis.com/v1';
const PAGE = 25;
const APPLY = process.argv.includes('--apply');
const BOOT_SITE_NAME = '新人特惠尋訪'; // 和 functions/utils.js 的 fixedSiteName 一致
// 回傳要刪的原因，不用刪就回傳 null
function badReason(r) {
    if (typeof r.siteName !== 'string') return null;
    if (r.siteName.includes('_TC_')) return 'poolId';
    if (typeof r.poolId === 'string' && r.poolId.startsWith('BOOT_') && r.siteName !== BOOT_SITE_NAME) return 'boot';
    return null;
}

function token() {
    return execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
}

// Firestore REST 的 Value 轉成一般的 JS 值（只用在 records 這種舊格式）
function fromValue(v) {
    if ('stringValue' in v) return v.stringValue;
    if ('integerValue' in v) return Number(v.integerValue);
    if ('doubleValue' in v) return v.doubleValue;
    if ('booleanValue' in v) return v.booleanValue;
    if ('nullValue' in v) return null;
    if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
    if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, fromValue(x)]));
    if ('bytesValue' in v) return Buffer.from(v.bytesValue, 'base64');
    throw new Error(`unsupported Firestore value: ${Object.keys(v)}`);
}

async function call(method, url, body) {
    const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
}

// 用 collection group 掃所有 users/{uid}/data/logs（users/{uid} 本身不存在的也掃得到）
async function* allLogsDocs() {
    let last = null;
    for (;;) {
        const structuredQuery = {
            from: [{ collectionId: 'data', allDescendants: true }],
            orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
            limit: PAGE,
        };
        if (last) structuredQuery.startAt = { values: [{ referenceValue: last }], before: false };
        const { status, json } = await call('POST', `${API}/${ROOT}:runQuery`, { structuredQuery });
        if (status !== 200) throw new Error(`runQuery HTTP ${status}: ${JSON.stringify(json).slice(0, 300)}`);
        const docs = json.filter(r => r.document).map(r => r.document);
        if (docs.length === 0) return;
        for (const d of docs) if (d.name.endsWith('/data/logs')) yield d;
        last = docs[docs.length - 1].name;
        if (docs.length < PAGE) return;
    }
}

(async () => {
    console.log(APPLY ? '模式：--apply（會寫入）' : '模式：只檢查（不寫入）');
    const stats = { docs: 0, records: 0, affectedDocs: 0, affectedRecords: 0, written: 0, conflicts: 0, skippedGzip: 0, unreadable: 0 };
    const byPool = { poolId: {}, boot: {} };
    const poolNameLike = {}; // 參考用：siteName 等於非空的 poolName，可能是更早的備援，不處理

    for await (const doc of allLogsDocs()) {
        stats.docs++;
        if (stats.docs % 200 === 0) console.log(`  …已掃 ${stats.docs} 份`);
        const f = doc.fields || {};
        let logs;
        try {
            logs = decodeLogs({
                jsonGzip: f.jsonGzip && fromValue(f.jsonGzip),
                jsonString: f.jsonString && fromValue(f.jsonString),
                records: f.records && fromValue(f.records),
            });
        } catch (e) {
            stats.unreadable++;
            continue;
        }
        stats.records += logs.length;
        let bad = 0;
        for (const r of logs) {
            const reason = badReason(r);
            if (reason) {
                bad++;
                byPool[reason][r.poolId] = (byPool[reason][r.poolId] || 0) + 1;
            } else if (r.siteName && r.poolName && r.siteName === r.poolName) {
                poolNameLike[r.poolId] = (poolNameLike[r.poolId] || 0) + 1;
            }
        }
        if (!bad) continue;
        stats.affectedDocs++;
        stats.affectedRecords += bad;
        if (!APPLY) continue;
        // 只改 jsonString 文件。這支在 2026-12-16 台服改成壓縮寫入（P6-3 第二階段）之前就執行完了，
        // 之後轉成 jsonGzip 的文件跳過、回報，不在這裡處理
        if (f.jsonGzip) { stats.skippedGzip++; continue; }

        for (const r of logs) if (badReason(r)) delete r.siteName;
        // 和壓縮寫入以前的 functions/index.js 補 siteName 時的寫法相同：整份存成 jsonString，舊格式的欄位一起刪掉
        const params = new URLSearchParams();
        for (const p of ['jsonString', 'records', 'jsonGzip']) params.append('updateMask.fieldPaths', p);
        params.append('currentDocument.updateTime', doc.updateTime);
        const { status, json } = await call('PATCH', `${API}/${doc.name}?${params}`, { fields: { jsonString: { stringValue: JSON.stringify(logs) } } });
        if (status === 200) stats.written++;
        else if (status === 400 || status === 409 || status === 412) stats.conflicts++;
        else throw new Error(`PATCH HTTP ${status}: ${JSON.stringify(json).slice(0, 300)}`);
    }

    console.log('\n結果：', JSON.stringify(stats));
    console.log('siteName 含 _TC_ 的紀錄（依 poolId）：', JSON.stringify(byPool.poolId));
    console.log('新人池 siteName 不是「新人特惠尋訪」的紀錄（依 poolId）：', JSON.stringify(byPool.boot));
    console.log('參考：siteName 等於非空 poolName 的紀錄（依 poolId，不處理）：', JSON.stringify(poolNameLike));
    if (APPLY && stats.conflicts) console.log(`有 ${stats.conflicts} 份在掃描後被改過而跳過，請再跑一次 --apply`);
})().catch(e => { console.error(e.message); process.exit(1); });
