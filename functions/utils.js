const axios = require('axios');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 時間戳（秒）→ `YYYY/MM/DD HH:mm:ss`，依固定的 UTC 位移計算。
// 一律用 getUTC*：getHours() 等本地時間函式會跟著執行環境的時區變，Cloud Functions 和本機模擬器都是 UTC。
function formatWithOffset(timestamp, offsetHours) {
    const date = new Date((Number(timestamp) + offsetHours * 3600) * 1000);
    const yr = date.getUTCFullYear();
    const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
    const da = String(date.getUTCDate()).padStart(2, '0');
    const hr = String(date.getUTCHours()).padStart(2, '0');
    const mi = String(date.getUTCMinutes()).padStart(2, '0');
    const se = String(date.getUTCSeconds()).padStart(2, '0');
    return `${yr}/${mo}/${da} ${hr}:${mi}:${se}`;
}

// 存進資料庫、匯出檔裡的 time：一律 UTC。頁面不讀它，改由 ts 換算（formatServerTime）
function formatDateTime(timestamp) {
    return formatWithOffset(timestamp, 0);
}

// 頁面顯示用：台服的伺服器時間是 UTC+8（台灣沒有日光節約時間）
function formatServerTime(timestamp) {
    return formatWithOffset(timestamp, 8);
}

function hasTs(item) {
    return item.ts !== undefined && item.ts !== null && item.ts !== '' && Number.isFinite(Number(item.ts));
}

// 頁面上一筆紀錄的時間：有 ts 就換算成伺服器時間；沒有才退回存下的字串（例如上傳的舊格式紀錄）
function displayTime(item) {
    return hasTs(item) ? formatServerTime(item.ts) : item.time;
}

// 「自 YYYY/MM/DD 起」：最早的 ts 換算成伺服器時間的日期。沒有任何紀錄帶 ts 時回傳 null，由樣板退回原本的寫法
function earliestServerDate(logs) {
    let min = Infinity;
    for (const item of logs) {
        if (hasTs(item)) min = Math.min(min, Number(item.ts));
    }
    return min === Infinity ? null : formatServerTime(min).split(' ')[0];
}

// 匯出檔：有 ts 的紀錄，time 一律由 ts 重算成 UTC。資料庫裡改版前的舊字串可能是別的時區；只改輸出，不動資料庫
function withUtcTime(logs) {
    return logs.map(item => hasTs(item) ? { ...item, time: formatDateTime(item.ts) } : item);
}

async function getUid(roleToken = '', userCookie = '') {
    const url = 'https://ak.gryphline.com/user/api/redeem/info';
    const CookieStr = `cookiePref=all; ak-user-tw=${userCookie}`;
    
    const response = await axios.get(url, {
        headers: {
            'X-Role-Token': roleToken,
            'Cookie': CookieStr
        }
    });
    
    const js = response.data;

    // 先檢查 code 再碰 data：官方回錯誤時 data 是 null，先寫 lastFetched 會變成看不懂的 TypeError（TODO P6-6）
    if (js.code !== 0) {
        throw new Error(`API code=${js.code}`);
    }

    // add a timestamp
    js.data.lastFetched = Math.floor(Date.now() / 1000);

    return [js.data.uid, js.data];
}

async function fetchVisitLogPage(uid, page, roleToken, userCookie) {
    const url = 'https://ak.gryphline.com/user/api/redeem/visitLog';
    const payload = { uid: uid, page: page };
    const CookieStr = `cookiePref=all; ak-user-tw=${userCookie}`;
    
    const response = await axios.post(url, payload, {
        headers: {
            'Content-Type': 'application/json',
            'X-Role-Token': roleToken,
            'Cookie': CookieStr
        }
    });
    
    const js = response.data;
    if (js.code !== 0) {
        throw new Error(`API code=${js.code}`);
    }
    
    return js.data.list;
}

async function fetchAllLogsSlowly(uid, roleToken = '', userCookie = '') {
    let allLogs = [];
    let page = 1;
    while (true) {
        const lst = await fetchVisitLogPage(uid, page, roleToken, userCookie);
        if (!lst || lst.length === 0) {
            break;
        }
        allLogs = allLogs.concat(lst);
        page += 1;
        // 2026-12-11 拿掉每頁之間的 sleep(200)（TODO P6-8）：正式站每個請求約 0.17 秒，休息佔了抓取時間約一半，
        // 近 90 天約 1,600 筆的帳號會撞到 60 秒上限。不休息時一個人約每秒 6 個請求；以開發者帳號從本機用固定速率實測，
        // 每秒 20 個都正常。Cloud Logging 若出現 HTTP 429／403、非 JSON 的回應或 API code 錯誤，取消下一行的註解即可恢復。
        // await sleep(200);
    }
    
    for (let item of allLogs) {
        item.time = formatDateTime(item.ts);
    }
    return allLogs;
}

function mergeLogs(records, previousRecords) {
    let cursorNow = 0;
    let cursorPrev = 0;
    
    while (cursorNow < records.length && cursorPrev < previousRecords.length) {
        let cursorNowBak = cursorNow;
        let cursorPrevBak = cursorPrev;
        
        let clusterNow = [records[cursorNow]];
        let clusterPrev = [previousRecords[cursorPrev]];
        
        cursorNow += 1;
        cursorPrev += 1;
        
        while (cursorNow < records.length && records[cursorNow].ts === clusterNow[0].ts) {
            clusterNow.push(records[cursorNow]);
            cursorNow += 1;
        }
        
        while (cursorPrev < previousRecords.length && previousRecords[cursorPrev].ts === clusterPrev[0].ts) {
            clusterPrev.push(previousRecords[cursorPrev]);
            cursorPrev += 1;
        }
        
        if (clusterNow.length === 0 || clusterPrev.length === 0) {
            break;
        } else if (clusterNow[0].ts === clusterPrev[0].ts) {
            if (clusterNow.length > 10 || clusterPrev.length > 10) {
                console.warn(`Warning: too many records in the same time cluster, ${clusterNow.length} vs ${clusterPrev.length}, please check manually.`);
            }
            if (clusterNow.length === clusterPrev.length) {
                for (let i = 0; i < clusterPrev.length; i++) {
                    if (previousRecords[cursorPrevBak].charName === clusterNow[i].charName) {
                        previousRecords.splice(cursorPrevBak, 1);
                    } else {
                        console.warn(`Warning: oprator name not matching, ${previousRecords[cursorPrevBak].charName} vs ${clusterNow[i].charName}`);
                        previousRecords.splice(cursorPrevBak, 1);
                    }
                }
                cursorPrev = cursorPrevBak;
            } else {
                console.warn(`Warning: records length not matching, ${clusterNow.length} vs ${clusterPrev.length}, keep the longer one`);
                if (clusterNow.length > clusterPrev.length) {
                    for (let i = 0; i < clusterPrev.length; i++) {
                        previousRecords.splice(cursorPrevBak, 1);
                        cursorPrev = cursorPrevBak;
                    }
                } else {
                    for (let i = 0; i < clusterNow.length; i++) {
                        records.splice(cursorNowBak, 1);
                        cursorNow = cursorNowBak;
                    }
                }
                break;
            }
        } else {
            cursorPrev = cursorPrevBak;
        }
    }
    return records.concat(previousRecords);
}

function classifyPool(poolId) {
    if (!poolId) return '其他尋訪';
    
    const categories = {
        '所有卡池': [],
        '限定尋訪': ['LIMITED', 'LINKAGE'],
        '標準尋訪': ['NORM', 'SINGLE', 'DOUBLE', 'SPECIAL'],
        '中堅尋訪': ['CLASSIC', 'FESCLASSIC', 'CLASSIC_DOUBLE'],
        '其他尋訪': ['ATTAIN_CLASSIC', 'CLASSIC_ATTAIN', 'ATTAIN', 'BOOT'],
    };
    
    for (let cat of ['其他尋訪', '中堅尋訪', '標準尋訪', '限定尋訪']) {
        for (let pre of categories[cat]) {
            if (poolId.toUpperCase().startsWith(pre)) {
                return cat;
            }
        }
    }
    return '其他尋訪';
}

function analyzeLogs(logs) {
    let logsCopy = logs;
    logsCopy.reverse();
    
    let n = logsCopy.length;
    let starcounts = {
        '所有卡池': { '5': 0, '4': 0, '3': 0, '2': 0 },
        '限定尋訪': { '5': 0, '4': 0, '3': 0, '2': 0 },
        '標準尋訪': { '5': 0, '4': 0, '3': 0, '2': 0 },
        '中堅尋訪': { '5': 0, '4': 0, '3': 0, '2': 0 },
        '其他尋訪': { '5': 0, '4': 0, '3': 0, '2': 0 }
    };
    let starcountsPool = {};
    let countAcc = { '標準尋訪': 0, '中堅尋訪': 0 };
    
    for (let i = 0; i < n; i++) {
        let item = logsCopy[i];
        let rarity = String(item.rarity);
        
        starcounts['所有卡池'][rarity]++;
        let pool = (item.poolId || '').toUpperCase();
        let category = classifyPool(pool);
        starcounts[category][rarity]++;
        
        if (!starcountsPool[pool]) {
            starcountsPool[pool] = { '5': 0, '4': 0, '3': 0, '2': 0 };
        }
        starcountsPool[pool][rarity]++;
        
        if (category === "標準尋訪") {
            countAcc['標準尋訪']++;
            if (rarity === "5") {
                logsCopy[i].interval = countAcc['標準尋訪'];
                countAcc['標準尋訪'] = 0;
            }
        } else if (category === "中堅尋訪") {
            countAcc['中堅尋訪']++;
            if (rarity === "5") {
                logsCopy[i].interval = countAcc['中堅尋訪'];
                countAcc['中堅尋訪'] = 0;
            }
        } else {
            if (countAcc[pool] === undefined) {
                countAcc[pool] = 0;
            }
            countAcc[pool]++;
            if (rarity === "5") {
                logsCopy[i].interval = countAcc[pool];
                countAcc[pool] = 0;
            }
        }
    }
    
    logsCopy.reverse();
    let lastPullItem = logsCopy[0] || {};
    let lastPullName = lastPullItem.poolName ? lastPullItem.poolName : lastPullItem.poolId;
    let lastSiteName = lastPullItem.siteName || lastPullName;
    let lastPullId = lastPullItem.poolId || '';
    let category = classifyPool(lastPullId);
    let accumulation = countAcc[category] !== undefined ? countAcc[category] : (countAcc[lastPullId] !== undefined ? countAcc[lastPullId] : 0);
    
    return {
        logs: logsCopy,
        starcounts,
        starcountsPool,
        lastPullName,
        lastSiteName,
        lastPullId,
        accumulation,
        countAcc: countAcc,
        totalPulls: logsCopy.length
    };
}

// 卡池表：兩份台服資料一起抓、合併成一張。新卡池剛開時，公開的資料表常常還沒收錄，
// 查不到的紀錄就先不補 siteName（頁面會顯示「名稱未顯示」），等表收錄之後再補。
const GACHA_TABLE_SOURCES = [
    // 先列的優先：自動抓取、更新較快
    'https://raw.githubusercontent.com/ArknightsAssets/ArknightsGamedata/master/tw/gamedata/excel/gacha_table.json',
    // 2026-11-02 之後沒再更新，留著當備援
    'https://raw.githubusercontent.com/arkntools/arknights-data-tw-for-maa/main/gacha_table.json',
];
const GACHA_TABLE_TTL = 24 * 60 * 60 * 1000;   // 一切正常時，每 24 小時重抓一次
const GACHA_TABLE_MISS_RETRY = 30 * 60 * 1000; // 抓得到、但表裡沒有某個池（上游還沒收錄）：最快 30 分鐘再抓
const GACHA_TABLE_FAIL_RETRY = 60 * 1000;      // 抓不到（GitHub 下線、逾時、HTTP 錯誤、格式不對）：最快 1 分鐘再抓
const GACHA_TABLE_TIMEOUT = 5000;              // 每份的逾時，GitHub 卡住時才不會拖住整個頁面

// 每份各自記錄；失敗的那份沿用上次成功的內容。只有需要補名稱的頁面請求才會觸發重抓，沒有背景排程
const gachaTableSources = GACHA_TABLE_SOURCES.map(url => ({ url, dict: null, fetchedAt: 0, attemptAt: 0, failed: false }));

async function fetchGachaTableSource(url) {
    const response = await axios.get(url, { timeout: GACHA_TABLE_TIMEOUT });
    const pools = response.data && response.data.gachaPoolClient;
    // 格式不對或是空表都當成失敗，不可當成「所有池都查不到」快取起來
    if (!Array.isArray(pools) || pools.length === 0) {
        throw new Error('gacha_table has no gachaPoolClient');
    }
    const dict = {};
    for (const pool of pools) {
        dict[pool.gachaPoolId] = {
            name: pool.gachaPoolName || "",
            rule: pool.gachaRuleType || "",
            guaranteeName: pool.guaranteeName || ""
        };
    }
    return dict;
}

async function refreshGachaTableSource(src, now) {
    src.attemptAt = now;
    try {
        src.dict = await fetchGachaTableSource(src.url);
        src.fetchedAt = now;
        src.failed = false;
    } catch (e) {
        src.failed = true;
        console.error(`Failed to fetch gacha_table (${src.url}):`, e.message);
    }
}

// force：表裡查不到某個池時傳 true
async function getGachaTable(force = false) {
    const now = Date.now();
    const due = gachaTableSources.filter(src => {
        if (!force && now - src.fetchedAt < GACHA_TABLE_TTL) return false;
        return now - src.attemptAt >= (src.failed ? GACHA_TABLE_FAIL_RETRY : GACHA_TABLE_MISS_RETRY);
    });
    await Promise.all(due.map(src => refreshGachaTableSource(src, now)));
    // 同一個池兩份都有時，用先列的那份
    const merged = {};
    for (const src of [...gachaTableSources].reverse()) {
        Object.assign(merged, src.dict || {});
    }
    return merged;
}

// 不必查卡池表、名稱固定的池。新人池（BOOT_0_1_1 等）不在任何一份卡池表裡，只能這樣命名
function fixedSiteName(poolId) {
    if (poolId.startsWith("BOOT_")) return "新人特惠尋訪";
    return null;
}

function generateSiteName(poolId, rawName, guaranteeName) {
    const fixed = fixedSiteName(poolId);
    if (fixed) return fixed;
    if (poolId.startsWith("NORM_TC_") || poolId.startsWith("DOUBLE_TC_")) {
        if (rawName !== "適合多種場合的強力幹員") {
            if (rawName === "聯合行動") return "聯合行動（四UP池）";
            if (rawName === "前路迴響") return "前路迴響（三UP池）";
            return `${rawName}（舊卡池）`;
        } else {
            return "常規尋訪（輪換池）";
        }
    }
    if (poolId.startsWith("SINGLE_")) return `${rawName}（單UP池）`;
    if (poolId.startsWith("SPECIAL_TC_") && rawName === "定向甄選") {
        return "定向甄選（六選三）";
    }
    if (poolId.startsWith("FESCLASSIC_TC_")) return "中堅甄選（自選池）";
    if (poolId.startsWith("CLASSIC_TC_")) return "中堅尋訪（輪換池）";
    if (poolId.startsWith("CLASSIC_DOUBLE_TC_")) return "中堅選調（雙UP池）";
    if (poolId.startsWith("LIMITED_")) return `${rawName}（限定池）`;
    if (poolId.startsWith("LINKAGE_")) return `${rawName}（連動池）`;
    if (poolId.startsWith("ATTAIN_TC_") || poolId.startsWith("CLASSIC_ATTAIN_TC_")) {
        return `${rawName}（必NEW池）`;
    }
    
    return guaranteeName ? `${guaranteeName}-${rawName}` : rawName;
}

async function patchMissingSiteNames(logs) {
    let isDirty = false;
    const missing = [];
    for (const log of logs) {
        if (log.siteName || !log.poolId) continue;
        const fixed = fixedSiteName(log.poolId);
        if (fixed) {
            log.siteName = fixed;
            isDirty = true;
        } else {
            missing.push(log);
        }
    }
    if (missing.length === 0) {
        return { patchedLogs: logs, isDirty };
    }

    let poolDict = await getGachaTable();
    if (missing.some(log => !poolDict[log.poolId])) {
        poolDict = await getGachaTable(true);
    }
    for (const log of missing) {
        const poolInfo = poolDict[log.poolId];
        // 查不到就不補。不可拿 poolName 或 poolId 當備援名稱：補上的 siteName 會跟著整份紀錄寫回資料庫，
        // 之後只補「沒有 siteName」的紀錄，備援名稱就再也不會被更正（官方 API 近期的 poolName 是空字串，備援會變成 poolId）
        if (!poolInfo) continue;
        log.siteName = generateSiteName(log.poolId, poolInfo.name, poolInfo.guaranteeName);
        isDirty = true;
    }
    return { patchedLogs: logs, isDirty };
}

module.exports = {
    getUid,
    fetchVisitLogPage,
    fetchAllLogsSlowly,
    mergeLogs,
    analyzeLogs,
    patchMissingSiteNames,
    displayTime,
    earliestServerDate,
    withUtcTime
};
