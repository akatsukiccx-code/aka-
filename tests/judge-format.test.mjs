import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeFloor } from '../profile-judge.js';
import { JudgeConfigError } from '../judge-api.js';

const official = 'https://api.deepseek.com/v1/chat/completions';
const line = '行|一般|中性|*|目标：修好计分器，依据：已有工具';
const story = '计分器又亮了，观众鼓起掌来。';
const rows = (...values) => JSON.stringify({rows:values});
const game = content => '<game>\n' + content + '\n</game>';
const fence = content => ['```text',content,'```'].join('\n');

function fixture(t, address = official, model = 'deepseek-flash') {
    const context = text => '<think>私下分析</think>' + game(text) +
        '<status_panel>面板内容</status_panel><!--FD-1234567890abcdef 略|旧判定 -->';
    const ctx = {
        extensionSettings:{}, getRequestHeaders:()=>({}),
        getCharacterCardFields:()=>({description:context('球场维修员')}),
        chat:[{mes:context('桌上有一套工具。')},{is_user:true,mes:'我试着修好计分器。'}],
    };
    const cfg = {judgeRoute:'custom', judgeAddress:address, judgeModel:model};
    const dice = [37,14,82,69,3,27,11,90,55,63];
    const turn = {token:'fedcba0987654321',die:dice[0],dice,events:{items:[],order:[]},reactions:{items:[],order:[]}};
    const calls = [];
    const saved = globalThis.fetch;
    let reply;
    globalThis.fetch = async (path, options) => {
        assert.equal(path,'/api/backends/chat-completions/generate');
        calls.push(JSON.parse(options.body));
        return Response.json({choices:[{finish_reason:'stop',message:{content:reply}}]});
    };
    t.after(()=>{ globalThis.fetch = saved; });
    const judge = content => {
        reply = content;
        return judgeFloor(ctx,cfg,turn,new Set(),new AbortController().signal);
    };
    return {calls,judge,turn};
}

test('official DeepSeek asks for JSON rows while keeping only visible scene material', async t => {
    const {calls,judge} = fixture(t);
    const verdict = await judge(rows(line));
    assert.equal(calls.length,1);
    const body = calls[0];
    assert.equal(body.json_schema?.value?.properties?.rows?.type,'array');
    const instruction = body.messages.find(m=>m.role==='system').content;
    assert.match(instruction,/JSON/i);
    assert.match(instruction,/rows/);
    const scene = body.messages.find(m=>m.role==='user').content;
    assert.doesNotMatch(scene,/<\/?(?:game|think|status_panel)\b|<!--FD-|私下分析|面板内容|旧判定/i);
    for (const fact of ['球场维修员','桌上有一套工具','我试着修好计分器']) assert.ok(scene.includes(fact),fact);
    assert.equal(verdict.length,1);
    assert.match(verdict[0],/修好计分器.*37 ≤ 50，成功/);
});

test('one complete game wrapper or code fence around a verdict is harmless', async t => {
    const {calls,judge} = fixture(t);
    for (const reply of [game(line),fence(line)]) {
        const verdict = await judge(reply);
        assert.equal(verdict.length,1);
        assert.match(verdict[0],/37 ≤ 50，成功/);
    }
    assert.equal(calls.length,2);
});

test('story prose and mixed responses trigger one corrective retry and never count as a verdict or skip', async t => {
    const {calls,judge,turn} = fixture(t);
    const before = [...turn.dice];
    for (const reply of [
        game(story), game(story+'\n'+line), game(line+'\n'+story), story+'\n'+game(line),
        line+'\n'+story, fence(line)+'\n'+story, rows(line,story), rows(story,line),
    ]) {
        const previous = calls.length;
        await assert.rejects(judge(reply),JudgeConfigError,reply);
        assert.equal(calls.length,previous+2);
        assert.equal(turn.verdict,undefined);
        assert.deepEqual(turn.dice,before);
    }
});

test('a ten-die floor rejects a 25th row even when the extra conditions spend no dice', async t => {
    const {calls,judge} = fixture(t);
    // Roll 37 succeeds, so each conditional failure branch would be skipped.
    const excessive = [line,...Array(24).fill('?1败:'+line)];
    await assert.rejects(judge(rows(...excessive)),/25 行.*24 行/);
    await assert.rejects(judge(excessive.join('\n')),/25 行.*24 行/);
    assert.equal(calls.length,4);
});

test('empty rows or malformed format auto-retries once with correction while preserving original dice', async t => {
    const ctx = {
        extensionSettings:{}, getRequestHeaders:()=>({}),
        getCharacterCardFields:()=>({description:'A'.repeat(260) + '【公平骰独立裁判硬锚点】场外行动必须单列检定' + 'B'.repeat(260)}),
        chat:[{is_user:true,mes:'我试着修好计分器。'}],
    };
    const cfg = {judgeRoute:'custom', judgeAddress:'http://45.159.50.67:2048/v1', judgeModel:'gemini3.8f'};
    const dice = [37,14,82,69,3,27,11,90,55,63];
    const turn = {token:'retry01',die:dice[0],dice,events:{items:[],order:[]},reactions:{items:[],order:[]}};
    const calls = [];
    const saved = globalThis.fetch;
    globalThis.fetch = async (path, options) => {
        const body = JSON.parse(options.body);
        calls.push(body);
        const content = calls.length === 1 ? rows() : '1. 行|中等|顺风|*|' + '修好计分器／依据充分'.repeat(20);
        return Response.json({choices:[{finish_reason:'stop',message:{content}}]});
    };
    t.after(()=>{ globalThis.fetch = saved; });
    const logs = [];
    const verdict = await judgeFloor(ctx,cfg,turn,new Set(),new AbortController().signal,msg=>logs.push(msg));
    assert.equal(calls.length,2);
    assert.equal(calls[0].reverse_proxy,'http://45.159.50.67:2048/v1');
    assert.equal(calls[0].max_tokens,4096);
    assert.match(calls[0].messages[1].content,/【公平骰独立裁判硬锚点】场外行动必须单列检定/);
    assert.match(calls[1].messages.at(-1).content,/未通过核验/);
    assert.match(verdict[0],/37 ≤ 65，成功/);
    assert.deepEqual(turn.dice,dice);
    assert.ok(logs.some(m=>m.includes('自动打回重判 1 次')));
});

test('a valid retry after a bad wrapper preserves the original roll without accepting incomplete JSON', async t=>{
    const {calls,judge,turn}=fixture(t);
    await assert.rejects(judge(game(story)),/游戏正文/);
    for(const record of [rows(),rows(''),rows(line+'\n'+line),rows(null),rows(line).slice(0,-1),
        JSON.stringify({rows:[line],game:story}),game(line)+game(line),'<game>'+line]){
        await assert.rejects(judge(record),JudgeConfigError);
    }
    assert.equal(calls.length,18);
    assert.equal(turn.die,37);
    const verdict=await judge(game(fence(rows(line))));
    assert.match(verdict[0],/37 ≤ 50，成功/);
    assert.equal(calls.length,19);
    assert.ok(calls.every(c=>c.max_tokens===4096));
});

for (const [address,model] of [
    ['https://api.deepseek.com.example.invalid/v1','deepseek-flash'],
    ['https://api.openai.com/v1','gpt-4o-mini'],
]) {
    test('text-only judging stays available on '+address, async t => {
        const {calls,judge} = fixture(t,address,model);
        assert.match((await judge(line))[0],/37 ≤ 50，成功/);
        assert.equal(calls.length,1);
        assert.equal(Object.hasOwn(calls[0],'json_schema'),false);
        assert.doesNotMatch(calls[0].messages.find(m=>m.role==='system').content,/\bJSON\b|["']rows["']/i);
    });
}

test('commented closing think tags do not swallow story or npc_life and stray closers are stripped', async t => {
    const { sceneText } = await import('../judge-format.js');
    const sample = '<think>\n<think_nya>私密猫猫思考</think_nya>\n<!--</think>-->\n<game>二楼露台等待消息。</game>\n<npc_life>\n冯蒂妮｜地下截战｜拦截变异活体\n</npc_life>\n<!--FD-abcdef0123456789 略|旧判定 -->';
    const cleaned = sceneText(sample);
    assert.ok(cleaned.includes('二楼露台等待消息。'));
    assert.ok(cleaned.includes('<npc_life>'));
    assert.ok(cleaned.includes('冯蒂妮｜地下截战｜拦截变异活体'));
    assert.doesNotMatch(cleaned, /私密猫猫思考|旧判定|<\/?think/i);

    const lone = '正常正文<!--</think>-->后续正文';
    const loneCleaned = sceneText(lone);
    assert.equal(loneCleaned, '正常正文 后续正文');
    assert.doesNotMatch(loneCleaned, /<\/?think/i);
});

test('sceneText strips non-narrative auxiliary blocks and judgeFloor injects live stat_data snapshot', async t => {
    const { sceneText } = await import('../judge-format.js');
    const noisy = '<game>白灵右肩带伤。</game><options><option>选项1</option></options><comment>弹幕</comment><mise-en-scene>镜头说明</mise-en-scene><GM变量>{"日期":"2026-9-26"}</GM变量><npc_life>桃华｜蹲守</npc_life>```chat\n微信气泡\n```<StatusPlaceHolderImpl/>';
    const cleaned = sceneText(noisy);
    assert.ok(cleaned.includes('白灵右肩带伤。'));
    assert.ok(cleaned.includes('桃华｜蹲守'));
    assert.doesNotMatch(cleaned, /选项1|弹幕|镜头说明|GM变量|微信气泡|StatusPlaceHolderImpl/i);

    const ctx = {
        extensionSettings:{}, getRequestHeaders:()=>({}),
        getCharacterCardFields:()=>({description:'猫女老师'}),
        chat:[
            {
                is_user:false, name:'cat', mes:noisy, swipe_id:0,
                variables:[{stat_data:{基础状态:{时段:'周六晚（22:26）', 白灵状态:'右肩疑似骨裂失血', 装备与伤势:['T1猫衣报废','右肩渗血']}}}],
            },
            {is_user:true, name:'User', mes:'开车撞门突围'},
        ],
    };
    const cfg = {judgeRoute:'custom', judgeAddress:'https://api.openai.com/v1', judgeModel:'gpt-4o-mini'};
    const turn = {token:'snap01', die:95, dice:[95], events:{items:[], order:[]}, reactions:{items:[], order:[]}};
    const calls = [];
    const saved = globalThis.fetch;
    globalThis.fetch = async (_path, options) => {
        calls.push(JSON.parse(options.body));
        return Response.json({choices:[{finish_reason:'stop', message:{content:'行|一般|不利|*|驾车撞门突围／白灵重伤'}}]});
    };
    t.after(()=>{ globalThis.fetch = saved; });
    const verdict = await judgeFloor(ctx, cfg, turn, new Set(), new AbortController().signal);
    assert.match(verdict[0], /95 > 35，失败/);
    const material = calls[0].messages[1].content;
    assert.match(material, /当前状态：时段:周六晚（22:26）｜白灵状态:右肩疑似骨裂失血｜装备与伤势:T1猫衣报废；右肩渗血/);
    assert.doesNotMatch(material, /选项1|镜头说明|微信气泡/);
});
