/**
 * 正式名冊匯入腳本：把 CSV 名單寫進線上資料庫（/api/roster mode=import）
 *
 * 用法（在 bowling-tournament 資料夾內執行）：
 *   ADMIN_PIN=管理者密碼 node scripts/import-roster.js ../保齡球選手名單_2026正式_1201.csv [--clear-scores] [--dry-run]
 *
 *   --clear-scores  匯入後再呼叫「清空所有分數與照片備份」，讓正式賽從零開始
 *   --dry-run       只解析 CSV 並印出摘要，不送任何請求
 *   BASE_URL        預設 https://bowling-tournament.vercel.app，本機測試可改 http://localhost:3344
 *
 * CSV 欄位（第一列為標題，順序不限）：球道、席位(或序號)、姓名、英文職稱、Nickname、所屬社、性別、身份
 */
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE_URL || 'https://bowling-tournament.vercel.app';
const PIN = process.env.ADMIN_PIN || '';
const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const clearScores = args.includes('--clear-scores');
const dryRun = args.includes('--dry-run');

if (!file) { console.error('請指定 CSV 檔案路徑'); process.exit(1); }
if (!dryRun && !PIN) { console.error('請以環境變數 ADMIN_PIN 提供管理者密碼，例如：ADMIN_PIN=xxxx node scripts/import-roster.js 檔案.csv'); process.exit(1); }

/** 簡單的 CSV 解析（支援雙引號包住含逗號的欄位） */
function parseCsv(text) {
    const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim() !== '');
    return lines.map(line => {
        const cells = []; let cur = '', q = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
            else if (ch === ',' && !q) { cells.push(cur); cur = ''; }
            else cur += ch;
        }
        cells.push(cur);
        return cells.map(c => c.trim());
    });
}

const table = parseCsv(fs.readFileSync(path.resolve(file), 'utf8'));
const header = table[0].map(h => h.replace(/\s/g, '').toLowerCase());
// 依名稱順序找欄位：先找「席位」，找不到才退回「序號」
const col = (...names) => { for (const n of names) { const i = header.indexOf(n.toLowerCase()); if (i >= 0) return i; } return -1; };
const iLane = col('球道'), iSeat = col('席位', '序號'), iName = col('姓名'), iTitle = col('英文職稱', '職稱'),
      iNick = col('nickname', '英文名'), iClub = col('所屬社', '社團', '社名'), iGender = col('性別'), iIdent = col('身份');
if (iLane < 0 || iSeat < 0 || iName < 0) { console.error('CSV 缺少必要欄位（球道 / 席位 / 姓名），目前標題：', table[0]); process.exit(1); }

const players = table.slice(1).map(r => ({
    lane: parseInt(r[iLane], 10), id: parseInt(r[iSeat], 10),
    name: r[iName] || '', title: iTitle >= 0 ? r[iTitle] : '', nickname: iNick >= 0 ? r[iNick] : '',
    club: iClub >= 0 ? r[iClub] : '', gender: iGender >= 0 ? r[iGender] : '男', identity: iIdent >= 0 ? r[iIdent] : '社友'
})).filter(p => p.name);

// 匯入前自我檢查：球道/席位範圍、同席位重複
const seen = new Map(); const problems = [];
for (const p of players) {
    if (!(p.lane >= 1 && p.lane <= 60) || !(p.id >= 1 && p.id <= 4)) problems.push(`球道/席位超出範圍：${JSON.stringify(p)}`);
    const k = `${p.lane}-${p.id}`;
    if (seen.has(k)) problems.push(`席位重複 第${p.lane}道 P${p.id}：${seen.get(k)} 與 ${p.name}`);
    seen.set(k, p.name);
}
const count = (key) => players.reduce((m, p) => (m[p[key] || '(空)'] = (m[p[key] || '(空)'] || 0) + 1, m), {});
const maxLane = Math.max(...players.map(p => p.lane));
console.log(`讀到 ${players.length} 位選手，使用球道 1～${maxLane}`);
console.log('性別：', count('gender'), ' 身份：', count('identity'));
if (problems.length) { console.error('發現問題，未匯入：\n  ' + problems.join('\n  ')); process.exit(1); }
if (dryRun) { console.log('（dry-run，未送出）'); process.exit(0); }

async function post(mode, extra = {}) {
    const res = await fetch(`${BASE}/api/roster`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: PIN, mode, ...extra }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) throw new Error(`${mode} 失敗 (${res.status})：${body.error || JSON.stringify(body)}`);
    return body;
}

(async () => {
    const r = await post('import', { players });
    console.log('✅ 匯入：', r.message || JSON.stringify(r));
    if (clearScores) {
        const c = await post('clear_scores');
        console.log('✅ 清空：', c.message || JSON.stringify(c));
    }
    console.log(`完成，請開 ${BASE} 檢查看板。`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
