/**
 * POST /api/recognize  { pin, lane, game, image: "data:image/jpeg;base64,..." }
 * 用 AI 視覺模型讀取計分板照片：球道號碼、4 位選手第 10 格最終總分、火雞與霸王花。
 * 引擎順序由後台設定 ocr_engine 決定：gemini（預設，Gemini 3.5 Flash 約 1～3 秒）或 openai（GPT-4o 約 4 秒）。
 * 多個模型採「交錯啟動、先到先贏」：主模型 2 秒內沒回應就同時加叫下一個，誰先成功就用誰，
 * 不再像以前「等主模型 12 秒逾時才換下一個」（2026-12-13 比賽現場因此每張都等 15 秒）。
 * lane / game 可為 0（未選）：球道由 AI 從照片判讀、局數依該球道已登錄成績推斷。
 * 所有金鑰只放在伺服器環境變數，前端完全接觸不到。管理計分員與助理計分員皆可使用。
 */
const { GoogleGenAI, Type } = require('@google/genai');
const Anthropic = require('@anthropic-ai/sdk');
const { send, requirePost, getBody, requireRole, logAction, fetchLane, fetchAllLanes, cleanScore, backupPhoto, getSettingValue } = require('./_lib');

/** 不必等完成就能回應的工作（寫操作紀錄）：在 Vercel 上交給 waitUntil 背景跑完；本機沒有這個機制就照常等。
 *  讀取方式與 @vercel/functions 的 getContext 相同（它沒把 getContext 公開匯出，所以自己讀同一個全域符號） */
function inBackground(promise) {
    const holder = globalThis[Symbol.for('@vercel/request-context')];
    const ctx = (holder && typeof holder.get === 'function' && holder.get()) || {};
    if (typeof ctx.waitUntil === 'function') { ctx.waitUntil(promise.catch(() => {})); return Promise.resolve(); }
    return promise;
}

// Gemini 模型順序。2026-12-05 體檢 3.5-flash 1.4 秒最佳；但 2026-12-13 三次體檢 3.5-flash 皆 12 秒逾時、
// 3.5-flash-lite 503，只有 3.1-flash-lite（1.7～2.6 秒）穩定，故改排第一。3.8 / 3.7 / 3.6-flash 無回應，2.x 已下架。
// 注意：目前 Gemini 金鑰是免費層（每模型每天 20 次），只當備援。
const MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'];

/** 給 AI 的等待上限：超過就放棄，避免卡到 Vercel 60 秒上限 */
function withTimeout(promise, ms, label) {
    let timer;
    const t = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} 逾時（${Math.round(ms / 1000)} 秒）`)), ms); });
    return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

/** 一開始就同時叫幾個模型；之後每隔多少毫秒沒結果就再加叫一個。2026-12-13 實測主模型常 503 或卡住，
 *  只叫一個再等 2 秒才補第二個仍要 5～6 秒，改成兩個同時出發、1.5 秒補第三個（多花的 token 很便宜） */
const HEDGE_INITIAL_PARALLEL = 2;
const HEDGE_STAGGER_MS = 1500;

/**
 * 「交錯啟動、先到先贏」：先叫第一個模型；它若在 staggerMs 內沒回應，就同時再叫下一個（第一個照跑），
 * 誰先成功回來就用誰；某個模型直接失敗（例如 503 高流量、404 下架）則不等、立刻啟動下一個。
 * 全部失敗才 reject（帶最後一個錯誤）。贏家出現後對其餘還在跑的送 abort 訊號，省費用也省函式執行時間。
 * tasks: [{ label, run: (abortSignal) => Promise<結果> }]
 */
function raceHedged(tasks, staggerMs, initialParallel = 1) {
    return new Promise((resolve, reject) => {
        if (!tasks.length) return reject(new Error('沒有可用的 AI 模型'));
        const controllers = [];
        let next = 0, running = 0, settled = false, lastErr = null, timer = null;
        const finish = (ok, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            controllers.forEach(c => { try { c.abort(); } catch (_) { /* 忽略 */ } });
            ok ? resolve(value) : reject(value);
        };
        const startNext = () => {
            clearTimeout(timer);
            if (settled || next >= tasks.length) return;
            const task = tasks[next++];
            const ctrl = new AbortController();
            controllers.push(ctrl);
            running++;
            const t0 = Date.now();
            Promise.resolve().then(() => task.run(ctrl.signal)).then(r => {
                if (settled) return;                                       // 已有贏家，晚到的結果不用理
                console.log(`[recognize] ${task.label} 回應 ${Date.now() - t0}ms（勝出，共啟動 ${next} 個模型）`);
                finish(true, r);
            }, e => {
                running--;
                lastErr = e;
                if (!ctrl.signal.aborted) console.warn(`[recognize] ${task.label} 失敗 ${Date.now() - t0}ms:`, e && e.message);
                if (settled) return;
                if (next < tasks.length) startNext();                       // 直接失敗 → 不等，立刻換下一個
                else if (running === 0) finish(false, lastErr || new Error('AI 無回應'));
            });
            if (next < tasks.length) timer = setTimeout(startNext, staggerMs);   // 沒回應 → 時間到加叫下一個
        };
        for (let i = 0; i < Math.max(1, initialParallel); i++) startNext();   // 一開始同時出發的模型數
    });
}

/** 靜態清單全部失敗時，向 Google 查目前帳號可用的 flash 模型（版本新的優先），避免下次下架又卡住 */
async function discoverGeminiModels(ai) {
    try {
        const names = [];
        const pager = await ai.models.list({ config: { pageSize: 100 } });
        for await (const m of pager) {
            const name = String(m.name || '').replace(/^models\//, '');
            const actions = m.supportedActions || m.supportedGenerationMethods || [];
            if (/^gemini-[\d.]+-flash(-lite)?$/.test(name) && (!actions.length || actions.includes('generateContent'))) names.push(name);
        }
        const ver = n => parseFloat((n.match(/gemini-([\d.]+)/) || [0, 0])[1]) + (/-lite$/.test(n) ? -0.01 : 0);
        return names.filter(n => !MODELS.includes(n)).sort((a, b) => ver(b) - ver(a)).slice(0, 3);
    } catch (e) {
        console.warn('[recognize] 查詢 Gemini 模型清單失敗:', e.message);
        return [];
    }
}

function buildPrompt(selectedLane) {
    return `你是保齡球賽事的計分板影像辨識專家。這張照片拍的是保齡球館某一球道的電視計分螢幕，上方或旁邊可能有紅色的球道號碼牌。

請讀出以下資訊：
1. lane：球道號碼（非常重要）。請仔細找螢幕上方懸掛或牆上的大字球道號碼牌，也可能出現在螢幕角落的「LANE 12」或「12」字樣；${selectedLane ? `若真的看不到或不確定，填 ${selectedLane}` : '若真的看不到或不確定，填 null，不要亂猜'}。
2. 四位選手的「最終累積總分」p1_score ~ p4_score：
   - 螢幕由上到下有 4 列，分別是第 1~4 位選手。
   - 每一列最右邊是第 10 格，第 10 格「下方」的大字數字才是該局最終總分（0~300）。
   - 第 10 格「上方」的 2~3 個小格是每球擊倒瓶數（例如 9 -、X 7 2），絕對不要讀那些。
   - 數字可能是空心字體（白色外框、黑色內部），請依線條形狀判讀。
   - 若某一列沒有選手或總分看不清楚，該欄位填 null，不要猜。
3. 每位選手的 turkeys（連續三次全倒 X X X 的次數）與 flowers（第一球剩 5、7、10 號瓶的次數）。看不出來就填 0。

只輸出 JSON，不要任何說明文字。`;
}

const RESPONSE_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        lane: { type: Type.INTEGER, nullable: true },
        p1_score: { type: Type.INTEGER, nullable: true },
        p2_score: { type: Type.INTEGER, nullable: true },
        p3_score: { type: Type.INTEGER, nullable: true },
        p4_score: { type: Type.INTEGER, nullable: true },
        p1_turkeys: { type: Type.INTEGER }, p2_turkeys: { type: Type.INTEGER },
        p3_turkeys: { type: Type.INTEGER }, p4_turkeys: { type: Type.INTEGER },
        p1_flowers: { type: Type.INTEGER }, p2_flowers: { type: Type.INTEGER },
        p3_flowers: { type: Type.INTEGER }, p4_flowers: { type: Type.INTEGER },
        confidence: { type: Type.NUMBER },
        description: { type: Type.STRING }
    },
    required: ['p1_score', 'p2_score', 'p3_score', 'p4_score']
};

const OPENAI_MODELS = ['gpt-4o'];
/** Claude 模型（Anthropic）。2026-12-13 正式站體檢三次、讀數全對：Sonnet 5.5 2.2～3.2 秒最快，
 *  Opus 5.5 3.5～4.9 秒，Haiku 5.5 反而 3.3～4.5 秒；故 Sonnet 與 Opus 先同時出發，Haiku 殿後 */
const CLAUDE_MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
/** Claude 結構化輸出的 JSON Schema（與 Gemini 的 RESPONSE_SCHEMA 同欄位） */
const CLAUDE_SCHEMA = (() => {
    const intOrNull = { anyOf: [{ type: 'integer' }, { type: 'null' }] };
    const props = { lane: intOrNull };
    for (let i = 1; i <= 4; i++) { props[`p${i}_score`] = intOrNull; props[`p${i}_turkeys`] = { type: 'integer' }; props[`p${i}_flowers`] = { type: 'integer' }; }
    props.confidence = { type: 'number' };
    props.description = { type: 'string' };
    return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
})();
const CLAUDE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

/** 組出送給 Claude 的請求內容（拆出來方便單元測試，不需金鑰） */
function buildClaudeRequest(model, base64, mimeType, selectedLane, opts = {}) {
    const req = {
        model,
        max_tokens: 4096,                                   // 輸出只是一小段 JSON，但自適應思考的 token 也算在內，留寬一點
        output_config: { effort: 'low', format: { type: 'json_schema', schema: CLAUDE_SCHEMA } },   // 讀大字數字不需要深思，低 effort 最快
        messages: [{
            role: 'user',
            content: [
                { type: 'image', source: { type: 'base64', media_type: CLAUDE_IMAGE_TYPES.includes(mimeType) ? mimeType : 'image/jpeg', data: base64 } },
                { type: 'text', text: buildPrompt(selectedLane) }
            ]
        }]
    };
    // Opus / Sonnet 5.5 若被安全分類器拒絕，由伺服器端自動改用備援模型完成（Haiku 5.5 不支援此參數）
    if (/opus|sonnet/.test(model)) { req.betas = ['server-side-fallback-2026-07-01']; req.fallbacks = 'default'; }
    // 關閉思考（體檢用，看能快多少）：Sonnet 5.5 只能用 between_tools、Haiku 5.5 可 disabled（都限 effort high 以下）；Opus 5.5 不能關
    if (opts.noThinking) {
        if (/sonnet/.test(model)) req.thinking = { type: 'between_tools' };
        else if (/haiku/.test(model)) req.thinking = { type: 'disabled' };
    }
    return req;
}

/** 呼叫單一 Claude 模型 */
async function recognizeWithClaudeModel(apiKey, model, base64, mimeType, selectedLane, signal, opts = {}) {
    const client = new Anthropic({ apiKey, maxRetries: 0, timeout: 25000 });   // 不自動重試：備援交給 raceHedged 處理
    const res = await client.beta.messages.create(buildClaudeRequest(model, base64, mimeType, selectedLane, opts), { signal });
    if (res.stop_reason === 'refusal') throw new Error(`${model} 拒絕處理這張照片${res.stop_details && res.stop_details.explanation ? '：' + res.stop_details.explanation : ''}`);
    let text = (res.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    const m = text.match(/\{[\s\S]*\}/);
    if (m) text = m[0];
    const data = JSON.parse(text);
    return { model: `Anthropic ${res.model || model}`, data, raw: text };
}
const GEMINI_MODEL_TIMEOUT_MS = 12000;   // 單一 Gemini 模型最多等 12 秒，不回應就換下一個（之前整體卡到 35 秒才放棄）

/** 呼叫單一 OpenAI 模型 */
async function recognizeWithOpenAIModel(apiKey, model, base64, mimeType, selectedLane, signal) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({
            model,
            temperature: 0.1,
            max_tokens: 400,
            response_format: { type: 'json_object' },
            messages: [{
                role: 'user',
                content: [
                    { type: 'text', text: buildPrompt(selectedLane) + '\n輸出 JSON 欄位：lane, p1_score, p2_score, p3_score, p4_score, p1_turkeys..p4_turkeys, p1_flowers..p4_flowers, confidence, description。' },
                    { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}`, detail: 'high' } }
                ]
            }]
        })
    });
    const json = await res.json();
    if (!res.ok) throw new Error((json.error && json.error.message) || `HTTP ${res.status}`);
    let text = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '';
    const m = text.match(/\{[\s\S]*\}/);
    if (m) text = m[0];
    const data = JSON.parse(text);
    return { model: `OpenAI ${model}`, data, raw: text };
}

/** 呼叫單一 Gemini 模型：先關閉「思考」加速，參數不被接受就不帶再試一次；單一模型最多等 GEMINI_MODEL_TIMEOUT_MS */
async function recognizeWithGeminiModel(ai, model, base64, mimeType, selectedLane, signal) {
    const call = (withThinking) => ai.models.generateContent({
        model,
        contents: [{
            role: 'user',
            parts: [
                { text: buildPrompt(selectedLane) },
                { inlineData: { mimeType, data: base64 } }
            ]
        }],
        config: Object.assign({
            abortSignal: signal,
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: RESPONSE_SCHEMA
        }, withThinking ? {} : { thinkingConfig: { thinkingBudget: 0 } })
    });
    let response;
    try { response = await withTimeout(call(false), GEMINI_MODEL_TIMEOUT_MS, model); }
    catch (e) {
        if (/thinking|INVALID_ARGUMENT|not supported/i.test(e.message)) response = await withTimeout(call(true), GEMINI_MODEL_TIMEOUT_MS, model);
        else throw e;
    }
    let text = (response.text || '').trim();
    const m = text.match(/\{[\s\S]*\}/);
    if (m) text = m[0];
    const data = JSON.parse(text);
    return { model: `Google ${model}`, data, raw: text };
}

/** 依照球道目前已登錄的分數，推斷這張照片應該是第幾局：第一個「多數有名字的選手都還沒有分數」的局 */
function suggestGame(players) {
    const named = (players || []).filter(p => (p.name && String(p.name).trim()) || (p.nickname && String(p.nickname).trim()));
    if (!named.length) return { game: 1, full: false, reason: '此球道尚未登記選手，預設第 1 局' };
    for (const g of [1, 2, 3]) {
        const empty = named.filter(p => p[`g${g}`] === '' || p[`g${g}`] === null || p[`g${g}`] === undefined).length;
        if (empty * 2 >= named.length) {
            return { game: g, full: false, reason: g === 1 ? '此球道尚無任何成績，判定為第 1 局' : `此球道前 ${g - 1} 局已有成績，判定為第 ${g} 局` };
        }
    }
    return { game: 3, full: true, reason: '此球道三局都已有成績，將覆蓋第 3 局，請務必確認' };
}

module.exports = async (req, res) => {
    if (!requirePost(req, res)) return;
    const body = getBody(req);
    const startedAt = Date.now();
    const timing = {};   // 各階段毫秒數，回傳給前端也寫進紀錄，方便日後查慢在哪
    const enginePrefPromise = getSettingValue('ocr_engine', 'gemini');   // 與驗證密碼同時查，省一趟資料庫往返
    const role = await requireRole(req, res, body, ['admin', 'assistant']);
    if (!role) return;
    timing.auth = Date.now() - startedAt;

    const openaiKey = process.env.OPENAI_API_KEY || process.env.OPENAI_KEY;
    const geminiKey = process.env.GEMINI_API_KEY || process.env.GEMINI_KEY;
    const anthropicKey = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_KEY;

    // 球道與局數現在都可以不選：0 代表「請 AI / 系統判斷」
    const selectedLane = Math.max(0, parseInt(body.lane, 10) || 0);
    const selectedGame = [1, 2, 3].includes(parseInt(body.game, 10)) ? parseInt(body.game, 10) : 0;
    const image = String(body.image || '');
    const match = image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) return send(res, 400, { ok: false, error: '沒有收到照片資料，請重新拍攝' });
    const mimeType = match[1];
    const base64 = match[2];
    if (base64.length > 6 * 1024 * 1024) return send(res, 413, { ok: false, error: '照片太大，請重新拍攝（系統會自動壓縮，若仍過大請換較低解析度）' });

    if (!openaiKey && !geminiKey && !anthropicKey) return send(res, 503, { ok: false, error: '伺服器尚未設定 AI 金鑰（GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY 任一），無法使用拍照辨識，請改用手動輸入。' });

    // 管理者體檢模式：逐一測每個模型對這張照片的回應時間與讀數，不備份、不寫紀錄
    if (body.mode === 'probe') {
        if (role !== 'admin') return send(res, 403, { ok: false, error: '只有管理者可以執行引擎體檢' });
        const results = [];
        const tryOne = async (label, fn) => {
            const t0 = Date.now();
            try { const r = await withTimeout(fn(), 25000, label); results.push({ model: label, ok: true, ms: Date.now() - t0, lane: r.data.lane, scores: [r.data.p1_score, r.data.p2_score, r.data.p3_score, r.data.p4_score] }); }
            catch (e) { results.push({ model: label, ok: false, ms: Date.now() - t0, error: String(e.message).slice(0, 200) }); }
        };
        if (anthropicKey) {
            for (const m of CLAUDE_MODELS) await tryOne(`Anthropic ${m}`, () => recognizeWithClaudeModel(anthropicKey, m, base64, mimeType, selectedLane));
            for (const m of CLAUDE_MODELS.filter(x => /sonnet|haiku/.test(x))) await tryOne(`Anthropic ${m} (不思考)`, () => recognizeWithClaudeModel(anthropicKey, m, base64, mimeType, selectedLane, undefined, { noThinking: true }));
        }
        if (openaiKey) for (const m of OPENAI_MODELS) await tryOne(`OpenAI ${m}`, () => recognizeWithOpenAIModel(openaiKey, m, base64, mimeType, selectedLane));
        if (geminiKey) {
            const ai = new GoogleGenAI({ apiKey: geminiKey });
            const list = [...MODELS, ...(await discoverGeminiModels(ai))];
            for (const m of list) await tryOne(`Google ${m}`, () => recognizeWithGeminiModel(ai, m, base64, mimeType, selectedLane));
        }
        return send(res, 200, { ok: true, probe: results, enginePref: await getSettingValue('ocr_engine', 'gemini') });
    }

    // 引擎順序由後台設定 ocr_engine 決定（預設 gemini 較快）；所有模型排成一列交錯啟動、先到先贏
    const enginePref = await enginePrefPromise;   // 2026-12-05 體檢：Gemini 3.5 Flash 約 1.4 秒且讀數較準，GPT-4o 約 4 秒
    const ai = geminiKey ? new GoogleGenAI({ apiKey: geminiKey }) : null;
    const geminiTask = (m) => ({ label: `Google ${m}`, run: (signal) => recognizeWithGeminiModel(ai, m, base64, mimeType, selectedLane, signal) });
    const geminiTasks = ai ? MODELS.map(geminiTask) : [];
    const openaiTasks = openaiKey ? OPENAI_MODELS.map(m => ({ label: `OpenAI ${m}`, run: (signal) => recognizeWithOpenAIModel(openaiKey, m, base64, mimeType, selectedLane, signal) })) : [];
    const claudeTasks = anthropicKey ? CLAUDE_MODELS.map(m => ({ label: `Anthropic ${m}`, run: (signal) => recognizeWithClaudeModel(anthropicKey, m, base64, mimeType, selectedLane, signal) })) : [];
    const byEngine = { gemini: geminiTasks, openai: openaiTasks, claude: claudeTasks };
    const order = [enginePref, ...Object.keys(byEngine).filter(k => k !== enginePref)];   // 偏好的引擎排前面，其餘接在後面當備援
    const tasks = order.flatMap(k => byEngine[k] || []);

    const runAI = async () => {
        try { return await withTimeout(raceHedged(tasks, HEDGE_STAGGER_MS, HEDGE_INITIAL_PARALLEL), 30000, 'AI 辨識'); }
        catch (e) {
            // 靜態清單全部失敗（例如模型又被下架）→ 動態查 Google 目前可用的模型再試一輪
            if (!ai) throw e;
            const extra = await discoverGeminiModels(ai);
            if (!extra.length) throw e;
            console.warn('[recognize] 改試動態查到的模型:', extra.join(', '));
            return withTimeout(raceHedged(extra.map(geminiTask), HEDGE_STAGGER_MS, HEDGE_INITIAL_PARALLEL), 15000, 'AI 辨識（備援模型）');
        }
    };
    // 照片備份與 AI 辨識「同時」進行（之前是先備份再辨識，白白多等幾秒）
    const runBackup = () => backupPhoto({ lane: selectedLane, game: selectedGame, buffer: Buffer.from(base64, 'base64'), mimeType });

    const tAi = Date.now();
    const timed = (p, key) => p.finally(() => { timing[key] = Date.now() - tAi; });
    // 全部選手名單也同時抓（AI 讀出球道後要用來推斷局數），省掉 AI 之後再等一趟資料庫
    const [aiResult, backupResult, lanesResult] = await Promise.allSettled([timed(runAI(), 'ai'), timed(runBackup(), 'backup'), timed(fetchAllLanes(), 'lanes')]);

    let backup;
    if (backupResult.status === 'fulfilled') backup = { saved: true, path: backupResult.value.path, label: backupResult.value.label, historyPath: backupResult.value.historyPath };
    else {
        backup = { saved: false, error: backupResult.reason && backupResult.reason.message };
        console.warn('[recognize] 照片備份失敗:', backup.error);
        await logAction({ lane: selectedLane || null, action: 'PHOTO_BACKUP_FAIL', details: `game=${selectedGame} ${backup.error}`, role });
    }

    if (aiResult.status === 'rejected') {
        const e = aiResult.reason || new Error('AI 無回應');
        console.error('[recognize] 失敗:', e);
        const msg = /API key|PERMISSION_DENIED|API_KEY_INVALID|Incorrect API key|invalid_api_key|insufficient_quota/i.test(e.message)
            ? 'AI 金鑰無效、過期或額度用完，請通知大會管理員更新金鑰；目前請改用手動輸入。'
            : ('AI 辨識失敗：' + e.message);
        await logAction({ lane: selectedLane || null, action: 'AI_RECOGNIZE_FAIL', details: `${e.message} (${Date.now() - startedAt}ms)`, role });
        return send(res, 502, { ok: false, backup, error: msg });
    }

    const { model, data, raw } = aiResult.value;
    let detectedLane = parseInt(data.lane, 10);
    const laneFromPhoto = !isNaN(detectedLane) && detectedLane >= 1 && detectedLane <= 60;
    if (!laneFromPhoto) detectedLane = selectedLane;   // 可能是 0 = 仍不知道，交給前端請記分員選

    const scores = [data.p1_score, data.p2_score, data.p3_score, data.p4_score].map(s => {
        const c = cleanScore(s);
        return c === null ? '' : c;
    });
    const turkeys = [data.p1_turkeys, data.p2_turkeys, data.p3_turkeys, data.p4_turkeys].map(v => Math.max(0, parseInt(v, 10) || 0));
    const flowers = [data.p1_flowers, data.p2_flowers, data.p3_flowers, data.p4_flowers].map(v => Math.max(0, parseInt(v, 10) || 0));

    let players = [];
    if (detectedLane >= 1) {
        if (lanesResult.status === 'fulfilled') players = lanesResult.value[detectedLane] || [];
        else { try { players = await fetchLane(detectedLane); } catch (e) { players = []; } }   // 預抓失敗才補查一次
    }

    // 局數：記分員有選就照選的；沒選就依該球道目前成績推斷
    let game = selectedGame, gameAuto = false, gameReason = '依記分員選擇', gameFull = false;
    if (!game) {
        const sg = suggestGame(players);
        game = sg.game; gameAuto = true; gameReason = sg.reason; gameFull = sg.full;
    }

    const elapsed = Date.now() - startedAt;
    timing.total = elapsed;
    // 操作紀錄改在背景寫，不讓記分員多等一趟資料庫往返
    await inBackground(logAction({ lane: detectedLane || null, action: 'AI_RECOGNIZE', details: `model=${model} game=${game}${gameAuto ? '(auto)' : ''} lane=${detectedLane}${laneFromPhoto ? '(photo)' : '(selected)'} scores=${scores.join(',')} photo=${backup.path || 'none'} ${elapsed}ms timing=${JSON.stringify(timing)} raw=${raw}`, role }));

    return send(res, 200, {
        ok: true,
        backup,
        engine: model,
        elapsedMs: elapsed,
        timing,
        detectedLane,                       // 0 = AI 與記分員都沒給球道
        laneFromPhoto,
        selectedLane,
        laneMatched: !selectedLane || detectedLane === selectedLane,
        selectedGame: game,
        gameAuto, gameReason, gameFull,
        scores,
        turkeys,
        flowers,
        confidence: typeof data.confidence === 'number' ? data.confidence : 0.9,
        message: data.description || 'AI 已讀取計分板',
        players
    });
};

// 供 test/race-hedged-test.js 單元測試使用
module.exports.raceHedged = raceHedged;
module.exports.buildClaudeRequest = buildClaudeRequest;
module.exports.inBackground = inBackground;
