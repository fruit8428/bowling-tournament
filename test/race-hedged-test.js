/**
 * raceHedged 單元測試：模擬多個 AI 模型「交錯啟動、先到先贏」的行為，不需要網路與金鑰。
 * 用法：node test/race-hedged-test.js
 */
const { raceHedged, inBackground, buildClaudeRequest } = require('../api/recognize.js');

let pass = 0, fail = 0;
function check(label, cond, detail) {
    if (cond) { pass++; console.log(`  ✅ ${label}`); }
    else { fail++; console.log(`  ❌ ${label}`, detail !== undefined ? JSON.stringify(detail) : ''); }
}
const wait = (ms, value, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(value), ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
});
const failAfter = (ms, msg) => new Promise((_, reject) => setTimeout(() => reject(new Error(msg)), ms));

(async () => {
    console.log('1. 主模型很快回應 → 只啟動一個，備援根本不用叫');
    {
        const started = [];
        const t0 = Date.now();
        const r = await raceHedged([
            { label: 'A', run: () => { started.push('A'); return wait(100, 'A 的結果'); } },
            { label: 'B', run: () => { started.push('B'); return wait(100, 'B 的結果'); } }
        ], 1000);
        check('結果來自 A', r === 'A 的結果', r);
        check('只有 A 被啟動', started.join(',') === 'A', started);
        check('耗時不到 500ms', Date.now() - t0 < 500, Date.now() - t0);
    }

    console.log('2. 主模型卡住 → 隔 stagger 後啟動備援，備援先回來就用備援');
    {
        const started = [];
        const t0 = Date.now();
        const r = await raceHedged([
            { label: 'A', run: (signal) => { started.push('A'); return wait(5000, 'A 的結果', signal); } },
            { label: 'B', run: () => { started.push('B'); return wait(100, 'B 的結果'); } }
        ], 300);
        const ms = Date.now() - t0;
        check('結果來自 B', r === 'B 的結果', r);
        check('A、B 都有啟動', started.join(',') === 'A,B', started);
        check('耗時約 400ms（300 等待 + 100 回應），不用等 A 的 5 秒', ms >= 350 && ms < 1500, ms);
    }

    console.log('3. 主模型立刻失敗（例如 503）→ 不等 stagger，馬上啟動下一個');
    {
        const started = [];
        const t0 = Date.now();
        const r = await raceHedged([
            { label: 'A', run: () => { started.push('A'); return failAfter(50, '503 high demand'); } },
            { label: 'B', run: () => { started.push('B'); return wait(100, 'B 的結果'); } }
        ], 2000);
        const ms = Date.now() - t0;
        check('結果來自 B', r === 'B 的結果', r);
        check('耗時遠小於 stagger 2000ms', ms < 1000, ms);
    }

    console.log('4. 全部失敗 → 以最後一個錯誤 reject');
    {
        let err = null;
        try {
            await raceHedged([
                { label: 'A', run: () => failAfter(30, 'A 掛了') },
                { label: 'B', run: () => failAfter(30, 'B 掛了') }
            ], 50);
        } catch (e) { err = e; }
        check('有拋出錯誤', !!err);
        check('錯誤訊息是最後失敗者 B', err && /B 掛了/.test(err.message), err && err.message);
    }

    console.log('5. 贏家出現後，其他還在跑的任務會收到 abort 訊號');
    {
        let aborted = false;
        await raceHedged([
            { label: 'A', run: (signal) => { signal.addEventListener('abort', () => { aborted = true; }); return wait(5000, 'A', signal).catch(() => 'x'); } },
            { label: 'B', run: () => wait(50, 'B') }
        ], 100);
        await wait(50);
        check('A 收到 abort', aborted === true);
    }

    console.log('6. initialParallel=2 → 前兩個模型同時出發，第三個等 stagger 才補');
    {
        const started = [];
        const t0 = Date.now();
        const r = await raceHedged([
            { label: 'A', run: (signal) => { started.push(['A', Date.now() - t0]); return wait(5000, 'A', signal).catch(() => 'x'); } },
            { label: 'B', run: () => { started.push(['B', Date.now() - t0]); return wait(150, 'B 的結果'); } },
            { label: 'C', run: () => { started.push(['C', Date.now() - t0]); return wait(10, 'C'); } }
        ], 1000, 2);
        check('結果來自 B', r === 'B 的結果', r);
        check('A、B 幾乎同時啟動（相差 < 50ms）', started.length >= 2 && started[0][0] === 'A' && started[1][0] === 'B' && started[1][1] - started[0][1] < 50, started);
        check('C 沒有被啟動（B 在 stagger 前就贏了）', !started.some(x => x[0] === 'C'), started);
    }

    console.log('7. inBackground：沒有 Vercel 環境就照常等待；有 waitUntil 就交給它、立刻返回');
    {
        let done = false;
        await inBackground(wait(80).then(() => { done = true; }));
        check('本機（無 waitUntil）→ 等到做完才返回', done === true);
        const SYM = Symbol.for('@vercel/request-context');
        let handed = null;
        globalThis[SYM] = { get: () => ({ waitUntil: (p) => { handed = p; } }) };
        let done2 = false;
        const t0 = Date.now();
        await inBackground(wait(200).then(() => { done2 = true; }));
        check('Vercel（有 waitUntil）→ 立刻返回不等待', done2 === false && Date.now() - t0 < 100);
        check('工作已交給 waitUntil', handed && typeof handed.then === 'function');
        delete globalThis[SYM];
        await wait(250);
    }

    console.log('8. buildClaudeRequest：Claude 請求內容（不需金鑰）');
    {
        const r = buildClaudeRequest('claude-opus-5-5', 'AAAA', 'image/jpeg', 0);
        check('模型與圖片正確帶入', r.model === 'claude-opus-5-5' && r.messages[0].content[0].source.data === 'AAAA' && r.messages[0].content[0].source.media_type === 'image/jpeg');
        check('低 effort + JSON Schema 結構化輸出', r.output_config.effort === 'low' && r.output_config.format.type === 'json_schema' && r.output_config.format.schema.required.includes('p4_score'));
        check('Opus 帶 server-side fallback', r.fallbacks === 'default' && r.betas[0] === 'server-side-fallback-2026-07-01');
        const h = buildClaudeRequest('claude-haiku-5-5', 'AAAA', 'image/heic', 12);
        check('Haiku 不帶 fallbacks（不支援）', h.fallbacks === undefined && h.betas === undefined);
        check('不支援的圖片格式改標 image/jpeg', h.messages[0].content[0].source.media_type === 'image/jpeg');
        check('有選球道時提示詞含該球道號', /填 12/.test(h.messages[0].content[1].text));
        const s2 = buildClaudeRequest('claude-sonnet-5-5', 'AAAA', 'image/jpeg', 0, { noThinking: true });
        const h2 = buildClaudeRequest('claude-haiku-5-5', 'AAAA', 'image/jpeg', 0, { noThinking: true });
        const o2 = buildClaudeRequest('claude-opus-5-5', 'AAAA', 'image/jpeg', 0, { noThinking: true });
        check('不思考：Sonnet 用 between_tools、Haiku 用 disabled、Opus 不帶', s2.thinking.type === 'between_tools' && h2.thinking.type === 'disabled' && o2.thinking === undefined);
    }

    console.log(`\n結果：${pass} 通過，${fail} 失敗`);
    process.exit(fail ? 1 : 0);
})();
