/**
 * 後端共用工具：Supabase 連線（secret key）、密碼驗證、回應格式、操作紀錄
 * 檔名以底線開頭 → Vercel 不會把它當成 API 路由
 */
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
// 後端用「secret key」（可繞過 RLS 寫入）；舊名稱 SUPABASE_KEY 保留相容
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;

let _client = null;
function getSupabase() {
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
        throw new Error('伺服器尚未設定 SUPABASE_URL / SUPABASE_SECRET_KEY 環境變數');
    }
    if (!_client) {
        _client = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
            auth: { persistSession: false, autoRefreshToken: false }
        });
    }
    return _client;
}

/** 統一的 JSON 回應 */
function send(res, status, body) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).send(JSON.stringify(body));
}

/** 只接受 POST，其餘回 405 */
function requirePost(req, res) {
    if (req.method === 'OPTIONS') {
        res.status(204).end();
        return false;
    }
    if (req.method !== 'POST') {
        send(res, 405, { ok: false, error: '只接受 POST 請求' });
        return false;
    }
    return true;
}

/** 取得 body（Vercel 已自動解析 JSON；保險起見處理字串） */
function getBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'string') {
        try { return JSON.parse(req.body); } catch (e) { return {}; }
    }
    return req.body;
}

/**
 * 驗證密碼並回傳角色：'admin' | 'assistant' | null
 * 密碼存在 bowling_auth 表，前端讀不到
 */
// 密碼表在同一個函式實體內快取 30 秒：每次請求都要驗密碼，資料庫一趟往返實測要 0.7 秒，
// 快取後暖機中的實體幾乎免費。代價是改密碼最多 30 秒後才生效。
let _authCache = { rows: null, at: 0 };
const AUTH_CACHE_MS = 30 * 1000;
async function resolveRole(pin) {
    const clean = String(pin || '').trim();
    if (!clean) return null;
    let rows = _authCache.rows;
    if (!rows || Date.now() - _authCache.at > AUTH_CACHE_MS) {
        const sb = getSupabase();
        const { data, error } = await sb.from('bowling_auth').select('role, pin');
        if (error) throw new Error('讀取密碼設定失敗: ' + error.message);
        rows = data || [];
        _authCache = { rows, at: Date.now() };
    }
    const hit = rows.find(r => String(r.pin).trim() === clean);
    return hit ? hit.role : null;
}
/** 密碼有更動時呼叫，讓本實體立刻重新讀取 */
function clearAuthCache() { _authCache = { rows: null, at: 0 }; }

/**
 * 要求特定權限。allowed 例如 ['admin'] 或 ['admin','assistant']
 * 失敗時直接回應 401/403 並回傳 null
 */
async function requireRole(req, res, body, allowed) {
    const pin = body.pin || req.headers['x-bowling-pin'];
    let role;
    try {
        role = await resolveRole(pin);
    } catch (e) {
        send(res, 500, { ok: false, error: e.message });
        return null;
    }
    if (!role) {
        send(res, 401, { ok: false, error: '密碼錯誤或尚未登入，請重新輸入授權密碼', code: 'UNAUTHORIZED' });
        return null;
    }
    if (!allowed.includes(role)) {
        send(res, 403, { ok: false, error: '您的身分（' + (role === 'assistant' ? '助理計分員' : role) + '）沒有執行此操作的權限', code: 'FORBIDDEN' });
        return null;
    }
    return role;
}

async function logAction({ lane = null, playerOrder = null, action, details = '', role = null }) {
    try {
        const sb = getSupabase();
        await sb.from('bowling_logs').insert({
            lane, player_order: playerOrder, action,
            details: typeof details === 'string' ? details.slice(0, 2000) : JSON.stringify(details).slice(0, 2000),
            actor_role: role
        });
    } catch (e) {
        console.warn('[log] 寫入操作紀錄失敗:', e.message);
    }
}

/** 分數清理：'' / null → null；其餘 0~300 整數 */
function cleanScore(v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = parseInt(v, 10);
    if (isNaN(n)) return null;
    return Math.max(0, Math.min(300, n));
}
function cleanCount(v) {
    const n = parseInt(v, 10);
    return isNaN(n) ? 0 : Math.max(0, n);
}
function cleanText(v, max = 100) {
    return String(v === null || v === undefined ? '' : v).trim().slice(0, max);
}
function cleanGender(v) {
    return String(v || '').includes('女') ? '女' : '男';
}
function cleanIdentity(v) {
    const s = String(v || '').trim();
    // 「來賓」可上場計分但不列入任何排名
    return ['社友', '寶尊眷', '子女', '來賓'].includes(s) ? s : '社友';
}

/** 把前端的 player 物件轉成資料表欄位（完整覆寫用） */
function toPlayerRow(lane, order, p) {
    return {
        lane,
        player_order: order,
        name: cleanText(p.name),
        title: cleanText(p.title, 30),
        nickname: cleanText(p.nickname),
        gender: cleanGender(p.gender),
        club: cleanText(p.club),
        identity: cleanIdentity(p.identity),
        g1: cleanScore(p.g1),
        g2: cleanScore(p.g2),
        g3: cleanScore(p.g3),
        turkeys: cleanCount(p.turkeys),
        flowers: cleanCount(p.flowers)
    };
}

/** 讀取整個球道（回傳給前端的格式） */
async function fetchLane(lane) {
    const sb = getSupabase();
    const { data, error } = await sb.from('bowling_players').select('*').eq('lane', lane).order('player_order');
    if (error) throw new Error(error.message);
    return (data || []).map(rowToPlayer);
}

/** 一次抓全部選手，依球道分組回傳 { [lane]: players[] }。拍照辨識在 AI 判讀的同時先抓好，AI 讀出球道後就不用再等一趟資料庫 */
async function fetchAllLanes() {
    const sb = getSupabase();
    const { data, error } = await sb.from('bowling_players').select('*').order('lane').order('player_order');
    if (error) throw new Error(error.message);
    const lanes = {};
    for (const row of (data || [])) (lanes[row.lane] = lanes[row.lane] || []).push(rowToPlayer(row));
    return lanes;
}

function rowToPlayer(row) {
    return {
        id: row.player_order,
        name: row.name || '',
        title: row.title || '',
        nickname: row.nickname || '',
        gender: row.gender || '男',
        club: row.club || '',
        identity: row.identity || '社友',
        g1: row.g1 === null || row.g1 === undefined ? '' : row.g1,
        g2: row.g2 === null || row.g2 === undefined ? '' : row.g2,
        g3: row.g3 === null || row.g3 === undefined ? '' : row.g3,
        turkeys: row.turkeys || 0,
        flowers: row.flowers || 0,
        updated_at: row.updated_at
    };
}

// ==========================================
// 計分板照片備份（Supabase Storage 私有 bucket）
//   儲存鍵用英數（避免物件名稱相容問題），顯示與下載檔名一律是「第x球道第x局.JPG」
//   - 最新一張：lane-01/game-2.JPG（同球道同局重拍會覆蓋）
//   - 歷史留存：history/lane-01-game-2_20261205-143012.JPG（每一張都保留，供查驗）
// ==========================================
const PHOTO_BUCKET = process.env.PHOTO_BUCKET || 'bowling-photos';

function photoKey(lane, game) {
    // 球道或局數尚未確定（拍照時未選、AI 也沒讀到）時先放 unsorted/，儲存成績時會搬到正確位置
    if (!(lane >= 1) || !(game >= 1)) return `unsorted/${taipeiStamp()}.JPG`;
    return `lane-${String(lane).padStart(2, '0')}/game-${game}.JPG`;
}
function photoLabel(lane, game) {
    if (!(lane >= 1) || !(game >= 1)) return '待分類照片.JPG';
    return `第${lane}球道第${game}局.JPG`;
}
/** 從儲存鍵解析出球道與局數；不符合格式回 null */
function parsePhotoKey(key) {
    const m = String(key).match(/lane-(\d+)[\/-]game-(\d)(?:_(\d{8}-\d{6}))?\.JPG$/i);
    if (!m) return null;
    return { lane: parseInt(m[1], 10), game: parseInt(m[2], 10), stamp: m[3] || null };
}
function taipeiStamp(d = new Date()) {
    const parts = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(d).reduce((o, x) => { o[x.type] = x.value; return o; }, {});
    return `${parts.year}${parts.month}${parts.day}-${parts.hour.replace('24', '00')}${parts.minute}${parts.second}`;
}

let _bucketReady = false;
async function ensurePhotoBucket(sb) {
    if (_bucketReady) return;
    const { data } = await sb.storage.getBucket(PHOTO_BUCKET);
    if (!data) {
        const { error } = await sb.storage.createBucket(PHOTO_BUCKET, { public: false, fileSizeLimit: 8 * 1024 * 1024 });
        if (error && !/already exists/i.test(error.message)) throw new Error('建立照片 bucket 失敗: ' + error.message);
    }
    _bucketReady = true;
}

/**
 * 把一張照片存成「第lane球道第game局」：覆蓋最新版 + 新增一份歷史留存
 * 回傳 { path, label, historyPath }
 */
async function backupPhoto({ lane, game, buffer, mimeType = 'image/jpeg' }) {
    const sb = getSupabase();
    await ensurePhotoBucket(sb);
    const latest = photoKey(lane, game);
    const known = lane >= 1 && game >= 1;
    const hist = `history/lane-${String(lane).padStart(2, '0')}-game-${game}_${taipeiStamp()}.JPG`;
    // 最新版與歷史留存同時上傳，縮短等待時間
    const [r1, r2] = await Promise.all([
        sb.storage.from(PHOTO_BUCKET).upload(latest, buffer, { contentType: mimeType, upsert: true }),
        known ? sb.storage.from(PHOTO_BUCKET).upload(hist, buffer, { contentType: mimeType, upsert: false }) : Promise.resolve({ error: { message: 'skip' } })
    ]);
    if (r1.error) throw new Error('照片備份失敗: ' + r1.error.message);
    if (r2.error && known) console.warn('[photo] 歷史留存寫入失敗:', r2.error.message);
    return { path: latest, label: photoLabel(lane, game), historyPath: r2.error ? null : hist };
}

/** 列出某資料夾底下全部檔案鍵（遞迴一層：根目錄的 lane-xx 資料夾 + history） */
async function listPhotoKeys(sb, prefix = '') {
    const keys = [];
    let offset = 0;
    while (true) {
        const { data, error } = await sb.storage.from(PHOTO_BUCKET).list(prefix, { limit: 1000, offset });
        if (error) {
            if (/not found|does not exist/i.test(error.message)) return keys;   // bucket 還沒建立
            throw new Error(error.message);
        }
        for (const f of (data || [])) {
            const full = prefix ? `${prefix}/${f.name}` : f.name;
            if (f.id) keys.push(full);                         // 檔案
            else keys.push(...await listPhotoKeys(sb, full));  // 資料夾 → 往下找
        }
        if (!data || data.length < 1000) break;
        offset += 1000;
    }
    return keys;
}

/** 刪掉全部備份照片（最新版 + 歷史留存）；回傳刪除數量。清空分數 / 重置名冊時呼叫 */
async function deleteAllPhotos() {
    const sb = getSupabase();
    const keys = await listPhotoKeys(sb, '');
    let deleted = 0;
    for (let i = 0; i < keys.length; i += 100) {
        const batch = keys.slice(i, i + 100);
        const { error } = await sb.storage.from(PHOTO_BUCKET).remove(batch);
        if (error) throw new Error('刪除照片失敗: ' + error.message);
        deleted += batch.length;
    }
    return deleted;
}

/** 記分員在核對視窗改了球道/局數 → 把已備份的照片複製到正確名稱 */
async function relocatePhoto(fromPath, lane, game) {
    const expected = photoKey(lane, game);
    if (!fromPath || fromPath === expected) return { path: expected, label: photoLabel(lane, game), moved: false };
    const sb = getSupabase();
    const { data, error } = await sb.storage.from(PHOTO_BUCKET).download(fromPath);
    if (error) throw new Error('讀取原備份照片失敗: ' + error.message);
    const buffer = Buffer.from(await data.arrayBuffer());
    const r = await backupPhoto({ lane, game, buffer, mimeType: data.type || 'image/jpeg' });
    return Object.assign(r, { moved: true, from: fromPath });
}

/** 讀取 bowling_settings 的單一設定值（讀不到回預設值，不拋錯） */
async function getSettingValue(key, fallback = '') {
    try {
        const sb = getSupabase();
        const { data } = await sb.from('bowling_settings').select('value').eq('key', key).maybeSingle();
        return data && data.value !== null && data.value !== undefined ? String(data.value) : fallback;
    } catch (e) { return fallback; }
}

module.exports = {
    getSettingValue,
    getSupabase, send, requirePost, getBody, resolveRole, requireRole, clearAuthCache, logAction,
    cleanScore, cleanCount, cleanText, cleanGender, cleanIdentity, toPlayerRow, fetchLane, fetchAllLanes, rowToPlayer,
    PHOTO_BUCKET, photoKey, photoLabel, parsePhotoKey, backupPhoto, relocatePhoto, deleteAllPhotos
};
