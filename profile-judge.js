import { inspectVerdict, judgePrompt } from './story-turn.js';
import { customJudge, mainJudge, judgeText, JudgeConfigError, JUDGE_TOKEN_LIMIT, judgeBudget, officialDeepSeek, checkCompletion, briefDeepSeek } from './judge-api.js';
import {sceneText,judgeMessages,structuredJudge,judgeRecord} from './judge-format.js';
import { floorDice } from './scene-check.js';

export function supportedProfiles(ctx) {
    try { return (ctx.ConnectionManagerRequestService?.getSupportedProfiles() ?? []).filter(p => p.mode === 'cc'); }
    catch { return []; }
}

async function profileRequest(ctx, profileId, messages, signal, maxTokens, turn, format) {
    const profile = supportedProfiles(ctx).find(p => p.id === profileId);
    if (!profile) throw Error('所选酒馆连接不可用');
    // Older hosts use the active Custom credential, even for a different profile URL.
    const endpoint = value => String(value || '').trim().replace(/\/+$/, '');
    const provider = ctx.CONNECT_API_MAP?.[profile.api]?.source || profile.api;
    if (provider === 'custom' && (!endpoint(profile['api-url']) || endpoint(profile['api-url']) !== endpoint(ctx.chatCompletionSettings?.custom_url))) {
        throw Error('此自定义地址与酒馆当前自定义地址不同；请使用自带凭据的 OpenAI 反向代理连接');
    }
    const address = profile['api-url'] || profile.reverse_proxy;
    const official = address ? officialDeepSeek(address) : provider === 'deepseek';
    const budget = judgeBudget(turn,['profile',profileId,provider,address,profile.model],maxTokens,official);
    // Preserve the finish reason when using DeepSeek. Other connections
    // retain their provider-specific message extraction.
    const schema = official && !profile.proxy && provider==='deepseek' && briefDeepSeek(profile.model)
        ? structuredJudge(messages,turn,format) : null;
    const result = await ctx.ConnectionManagerRequestService.sendRequest(profileId, schema?.messages ?? messages, budget.limit,
        {signal, stream:false, includePreset:false, extractData:!official},
        ...(schema?[{json_schema:schema.json_schema}]:[]));
    checkCompletion(result,budget);
    const first = result?.choices?.[0];
    return first ? judgeText(first.message?.content ?? first.text) : result;
}

function excerpt(value, limit) {
    const text = sceneText(value);
    if (text.length <= limit) return text;
    const head = Math.floor(limit / 3);
    return text.slice(0,head) + '…' + text.slice(-(limit-head-1));
}

function stateSnapshot(ctx, recent) {
    let stat = null;
    for (let i = recent.length - 1; i >= 0; i--) {
        const m = recent[i];
        if (!Array.isArray(m?.variables) || !m.variables.length) continue;
        const idx = Number.isInteger(m.swipe_id) && m.swipe_id >= 0 && m.swipe_id < m.variables.length ? m.swipe_id : 0;
        const candidate = m.variables[idx]?.stat_data ?? m.variables[0]?.stat_data;
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) { stat = candidate; break; }
    }
    if (!stat) {
        const fallback = ctx?.chatMetadata?.variables?.stat_data;
        if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) stat = fallback;
    }
    if (!stat) return '';
    const parts = [];
    const pushEntry = (k, v) => {
        if (v === null || v === undefined || v === '' || k.startsWith('$')) return;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            parts.push(k + ':' + String(v).replace(/\s+/g, ' ').trim());
        } else if (Array.isArray(v)) {
            const flat = v.filter(x => typeof x === 'string' || typeof x === 'number').map(x => String(x).trim()).filter(Boolean);
            if (flat.length) parts.push(k + ':' + flat.slice(0, 6).join('；'));
        }
    };
    const base = stat['基础状态'] ?? stat['状态'] ?? stat.status ?? stat.state;
    if (base && typeof base === 'object' && !Array.isArray(base)) {
        for (const [k, v] of Object.entries(base)) pushEntry(k, v);
    } else {
        for (const [k, v] of Object.entries(stat)) {
            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') pushEntry(k, v);
            else if (Array.isArray(v) && /装备|伤势|状态|道具|buff|debuff/i.test(k)) pushEntry(k, v);
        }
    }
    if (!parts.length) return '';
    const text = parts.join('｜');
    return '当前状态：' + (text.length > 460 ? text.slice(0, 459) + '…' : text);
}

export async function judgeFloor(ctx, cfg, turn, omittedNotes, signal, log) {
    const c = ctx.getCharacterCardFields?.() ?? {};
    const data = ctx.characters?.[ctx.characterId]?.data ?? {};
    const fields = [['玩家',c.persona],['角色',c.description || data.description],['性格',c.personality || data.personality],['场景',c.scenario || data.scenario]];
    const card = fields.map(([name, value]) => [name, excerpt(value, name === '角色' ? 1400 : 600)]).filter(([,value]) => value).map(pair => pair.join('：'));
    const lastUser = ctx.chat.findLastIndex(m => m.is_user);
    const recent = (lastUser < 0 ? ctx.chat : ctx.chat.slice(0,lastUser + 1)).filter(m => !m.is_system && typeof m.mes === 'string').slice(-5);
    const liveState = stateSnapshot(ctx, recent);
    const history = recent.map((m,i) => {
        const limit = i === recent.length - 1 ? 1400 : i === recent.length - 2 ? 1200 : 360;
        return excerpt(m.name || (m.is_user ? '玩家' : '角色'),40) + '：' + excerpt(m.mes,limit);
    });
    const messages = judgeMessages(judgePrompt(turn, omittedNotes), [...card, ...(liveState ? [liveState] : []), ...history].join('\n'));
    const maxTokens = Math.max(JUDGE_TOKEN_LIMIT, 256 + 64 * floorDice(turn).length);
    async function callJudge(reqMessages) {
        if (cfg.judgeRoute === 'main') return await mainJudge(ctx,reqMessages,signal,maxTokens,turn);
        if (cfg.judgeRoute === 'custom') return await customJudge(ctx,cfg,reqMessages,signal,maxTokens,turn);
        if (cfg.judgeRoute === 'profile') return await profileRequest(ctx,cfg.judgeProfileId,reqMessages,signal,maxTokens,turn);
        throw Error('所选酒馆连接不可用');
    }
    const maxFormatRetries = Number.isInteger(cfg.judgeFormatRetries) && cfg.judgeFormatRetries >= 0 ? cfg.judgeFormatRetries : 1;
    let currentMessages = messages;
    for (let attempt = 0; ; attempt++) {
        const result = await callJudge(currentMessages);
        const rawText = judgeText(typeof result === 'string' ? result : result?.content);
        let failure = null;
        try {
            const record = judgeRecord(rawText, turn);
            const review = inspectVerdict(turn, record, true);
            for (const note of review.notes) log?.(note);
            if (review.verdict) return review.verdict;
            for (const line of review.checked ?? []) log?.('此项已核对，整楼尚未锁定：' + line);
            failure = new JudgeConfigError('本楼未锁定。' + review.problem);
        } catch (err) {
            if (!(err instanceof JudgeConfigError)) throw err;
            failure = err;
        }
        if (attempt >= maxFormatRetries || signal?.aborted || /长度上限|鉴权|限流|不存在|拒答|内容过滤|接口未返回 JSON|返回 HTTP/.test(failure.message)) throw failure;
        log?.('独立裁判返回格式未通过核验（' + failure.message + '），自动打回重判 1 次。');
        const correction = '上一条裁定格式未通过核验：' + failure.message +
            ' 请严格核对本楼所有有悬念的行动及角色场外行动（严禁漏检、严禁返回空数组 [] 或剧情正文），只输出合规裁定：行5栏（行|难度|临场|*|目标／依据）、战7栏（战|世界|强弱|临场|敌人数|*|目标／依据）；确无任何悬念时写：略|具体原因。';
        currentMessages = [
            ...messages,
            {role:'assistant', content:rawText.trim() || '{"rows":[]}'},
            {role:'user', content:correction},
        ];
    }
}
