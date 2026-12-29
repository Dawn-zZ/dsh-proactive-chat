// dsh-proactive-chat 验收测试（node --test test/verify.mjs）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-proactive-chat-test-'));
process.env.DSH_HOME = TMP;

const { splitReply, sanitizeSegments, planDelivery } = await import('../lib/split.js');
const { DEFAULTS, DEFAULT_MOOD, LEGACY_DEFAULT_MOODS, resolveMood, resolveConfig } = await import('../lib/scope.js');
const { localDayKey, readState, writeState, appendEvent, appendReceipt, runtimeSummary, STATE_FILE } =
  await import('../lib/state.js');
const { resolvePending, effectiveInterval, feedbackSummary, feedbackConfig } = await import('../lib/feedback.js');
const { apply } = await import('../lib/index.js');
const { LIMITS, MOOD_MAX, PREVIEW_MAX, QUIET_MAX_RANGES, QUIET_MAX_LEN, WX_FIELD_MAX, MAP_MAX_KEYS, KEY_MAX_LEN, normalizeQuietHours, validatePatch } = await import('../lib/limits.js');
const { PROACTIVE_TONE, recentContext, unansweredCount, occasionGate, buildProactivePrompt } = await import('../lib/occasion.js');
const { budgetSteps, deliverBudgeted } = await import('../lib/delivery.js');

function resetState() {
  try { fs.unlinkSync(STATE_FILE); } catch { /* noop */ }
}

function mount(config = {}, svc = {}) {
  const ctx = {
    inject(names, cb) {
      if (names.includes('dshIm') || names.includes('webServer')
        || names.includes('sessionQuery') || names.includes('tools')) cb(ctx);
      return ctx;
    },
    effect(cb) { cb(); return () => {}; },
    get: (name) => svc[name],
    agents: svc.agents || {},
    sessions: svc.sessions || {},
    dshIm: svc.im || {},
    tools: svc.tools || {},
    webServer: svc.webServer || { register() {} },
    sessionQuery: {},
  };
  const plugin = apply(ctx, config);
  return { plugin, engine: plugin.getEngine() };
}

function makeAgent(replyText, options = {}) {
  const events = [];
  const agent = {
    status: 'idle',
    model: 'test-model',
    session: { events, get seq() { return events.length; } },
    whenIdle: async () => {},
    followup(msg) {
      events.push({ seq: events.length + 1, type: 'user/message', data: { message: { content: [{ type: 'text', text: msg.content[0].text }] } } });
      events.push({ seq: events.length + 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: replyText }] } } });
      events.push({ seq: events.length + 1, type: 'turn/end', data: { reason: 'stop' } });
      if (options.onFollowup) options.onFollowup(events);
    },
  };
  return { agents: { get: () => agent, resume: async () => ({ agent }) }, events, agent };
}

function target(cfg) {
  return { sessionId: 'session-1', userId: 'user-1', cwd: '/tmp', cfg: { ...DEFAULTS, ...cfg } };
}

const FAST = { splitEnabled: true, humanPace: true, paceBaseMs: 0, pacePerCharMs: 0, paceJitter: 0 };

test('splitReply 按换行与句末标点拆条，sanitizeSegments 过滤空气泡并合并超短碎片', () => {
  const text = '诶，上次那个 PPT 写好了没？\n我刚顺手看了一眼……\n……\n嗯\n还在改呢。';
  const segs = sanitizeSegments(splitReply(text, { maxChars: 180, minChars: 15 }), { maxChars: 180 });
  assert.equal(segs.length, 2);
  assert.ok(segs[0].includes('PPT'));
  assert.ok(segs[1].endsWith('嗯还在改呢。'));
  assert.ok(segs.every((s) => !s.includes('\n')));
  assert.deepEqual(sanitizeSegments(['……', '（旁白）', '没什么想说的'], {}), []);
  assert.equal(planDelivery(['第一条。', '第二条。'], { baseDelayMs: 0, perCharMs: 0, jitterRatio: 0 }).length, 2);
});

test('状态落盘：重启后 dayCount 不清零，本地日切与事件/回执读回', () => {
  resetState();
  let s = readState();
  assert.equal(s.dayCount, 0);
  s.dayCount = 3;
  s.dayKey = localDayKey();
  s.lastFireAt = 12345;
  writeState(s);
  appendEvent(s, { type: 'send', segments: 2, ok: 2, fails: 0 });
  appendReceipt(s, { total: 2, ok: 2, fails: 0, results: [] });
  const again = readState();
  assert.equal(again.dayCount, 3);
  assert.equal(again.lastFireAt, 12345);
  assert.equal(again.events.length, 1);
  assert.equal(again.receipts.length, 1);
  const summary = runtimeSummary(again, { maxPerDay: 6 });
  assert.equal(summary.dayCount, 3);
  assert.equal(summary.todaySent, 2);
});

test('dryRun 预览不调用模型、不投递、不写状态', () => {
  resetState();
  const sent = [];
  const { engine } = mount({ enabled: true }, {
    im: { listBots: async () => [{ botId: 'bot-1', channel: 'weixin' }], send: async (b, t, text) => { sent.push(text); } },
  });
  const preview = engine.previewSegments('诶，上次那个 PPT 写好了没？\n我顺手看了一眼，还在改呢。', FAST);
  assert.equal(preview.total, 2);
  assert.equal(sent.length, 0);
  assert.equal(readState().receipts.length, 0);
});

test('手动触发 dryRun 与 respectLimits 遵守上限', async () => {
  resetState();
  const sent = [];
  const im = { listBots: async () => [{ botId: 'bot-1', channel: 'weixin' }], send: async (b, t, text) => { sent.push(text); } };
  const s = readState();
  s.dayKey = localDayKey(); s.dayCount = 1; writeState(s);
  const { engine } = mount({ enabled: true, maxPerDay: 1 }, { im });
  const skipped = await engine.fireOne(target(FAST), true, { dryRun: true, respectLimits: true });
  assert.equal(skipped.skipped, 'daily-cap');
  assert.equal(sent.length, 0);
});

test('逐条投递落回执，重启后 maxPerDay 仍生效', async () => {
  resetState();
  const sent = [];
  const im = { listBots: async () => [{ botId: 'bot-1', channel: 'weixin' }], send: async (b, t, text) => { sent.push(text); } };
  const a = makeAgent('诶，上次那个 PPT 写好了没？\n我顺手看了一眼，还在改呢。');
  const first = mount({ enabled: true, maxPerDay: 1, ...FAST }, { im, agents: a.agents });
  const r1 = await first.engine.fireOne(target(FAST), true);
  assert.equal(r1.ok, 2);
  assert.equal(sent.length, 2);
  assert.equal(sent.some((t) => t.includes('\n')), false);
  const persisted = readState();
  assert.equal(persisted.dayCount, 1);
  assert.equal(persisted.receipts.length, 1);
  assert.equal(persisted.events.length, 1);
  assert.equal(persisted.events[0].model, 'test-model');

  // 模拟重启：重新 mount，force=false 的正常定时触发应被日上限挡住
  const second = mount({ enabled: true, maxPerDay: 1, ...FAST }, { im, agents: a.agents });
  const r2 = await second.engine.fireOne(target(FAST), false);
  assert.equal(r2.skipped, 'daily-cap');
  assert.equal(sent.length, 2);
});

test('单条限流只重试该条，不整轮重发；用户插话立即停发', async () => {
  resetState();
  const sent = [];
  let rateLimitOnce = true;
  let okCount = 0;
  let eventsRef = null;
  const im = {
    listBots: async () => [{ botId: 'bot-1', channel: 'weixin' }],
    send: async (b, t, text) => {
      if (rateLimitOnce && text.includes('第一条')) {
        rateLimitOnce = false;
        const e = new Error('rate limited'); e.code = 'channel-rate-limit'; throw e;
      }
      sent.push(text);
      okCount += 1;
      if (okCount === 2 && eventsRef) {
        eventsRef.push({ seq: eventsRef.length + 1, type: 'user/message', data: { message: { content: [{ type: 'text', text: '别发了' }] } } });
      }
    },
  };
  const a = makeAgent('第一条是这个。\n第二条是这个。\n第三条是这个。', {
    onFollowup(ev) { eventsRef = ev; },
  });
  const { engine } = mount({ enabled: true, maxBubblesPerRound: 3, ...FAST }, { im, agents: a.agents });
  const r = await engine.fireOne(target({ ...FAST, maxBubblesPerRound: 3 }), true);
  assert.equal(r.ok, 2);
  assert.equal(r.fails, 0);
  assert.equal(r.stopped, 'user-interrupted');
  assert.equal(sent.length, 2); // 第一条重试一次成功 + 第二条成功后检测到插话，第三条停发
  const receipt = readState().receipts.at(-1);
  assert.equal(receipt.results[0].sent, true);
  assert.equal(receipt.results.length, 2);
  assert.equal(receipt.stopped, 'user-interrupted');
});

test('P1-1 回复判定：真实用户回复计入回复率，连续回复触发提频', async () => {
  resetState();
  const cfg = { ...FAST, intervalMs: 30 * 60_000, feedbackEnabled: true, warmAfterReplies: 2 };
  const s = readState();
  const now = Date.now();
  s.pending = [
    { pendingId: 'p1', sessionId: 's1', at: now - 60_000, afterSeq: 2, promptId: 'prompt-1', segments: 2 },
    { pendingId: 'p2', sessionId: 's1', at: now - 30_000, afterSeq: 4, promptId: 'prompt-2', segments: 2 },
  ];
  appendEvent(s, { type: 'send', pendingId: 'p1', sessionId: 's1', segments: 2 });
  appendEvent(s, { type: 'send', pendingId: 'p2', sessionId: 's1', segments: 2 });
  const lookup = async () => [
    { seq: 2, type: 'user/message', time: now - 120_000, data: { id: 'prompt-1', source: { kind: 'user' }, content: [{ type: 'text', text: '主动提示' }] } },
    { seq: 3, type: 'assistant/message', time: now - 61_000, data: { message: { content: [{ type: 'text', text: '诶，忙完了吗' }] } } },
    { seq: 4, type: 'user/message', time: now - 40_000, data: { id: 'real-1', source: { kind: 'user' }, content: [{ type: 'text', text: '刚忙完' }] } },
    { seq: 5, type: 'assistant/message', time: now - 31_000, data: { message: { content: [{ type: 'text', text: '那歇会儿吧' }] } } },
    { seq: 6, type: 'user/message', time: now - 10_000, data: { id: 'real-2', source: { kind: 'user' }, content: [{ type: 'text', text: '好呀' }] } },
  ];
  const r = await resolvePending(s, lookup, cfg, now);
  assert.equal(r.resolved.length, 2);
  assert.equal(r.resolved[0].status, 'replied');
  assert.equal(r.resolved[0].replyChars, 3);
  assert.ok(r.resolved[0].replyDelayMs >= 19_000 && r.resolved[0].replyDelayMs <= 21_000);
  const fb = feedbackSummary(s, cfg, now);
  assert.equal(fb.replyRate, 100);
  assert.equal(fb.status, 'warming');
  assert.ok(effectiveInterval(cfg, s, now) < cfg.intervalMs);
  assert.ok(s.events.some((e) => e.reason === 'feedback-warm'));
});

test('P1-1 连续无回复触发自动冷却，冷却态阻止触发，解除冷却后恢复', async () => {
  resetState();
  const cfg = {
    ...FAST, intervalMs: 30 * 60_000,
    feedbackEnabled: true, replyWindowMs: 60_000, coolAfterMisses: 2, coolMs: 2 * 3600_000,
  };
  const s = readState();
  const now = Date.now();
  s.pending = [
    { pendingId: 'm1', sessionId: 's1', at: now - 120_000, afterSeq: 2, segments: 1 },
    { pendingId: 'm2', sessionId: 's1', at: now - 70_000, afterSeq: 4, segments: 1 },
  ];
  for (const id of ['m1', 'm2']) appendEvent(s, { type: 'send', pendingId: id, sessionId: 's1', segments: 1 });
  const r = await resolvePending(s, async () => [], cfg, now);
  assert.equal(r.resolved.length, 2);
  assert.ok(s.cooldownUntil > now);
  assert.ok(s.events.some((e) => e.reason === 'auto-cooldown'));
  const fb = feedbackSummary(s, cfg, now);
  assert.equal(fb.status, 'cooling');
  assert.equal(fb.replyRate, 0);
  assert.ok(effectiveInterval(cfg, s, now) > cfg.intervalMs);

  const { engine } = mount({ ...cfg, enabled: true }, {
    im: { listBots: async () => [{ botId: 'bot-1', channel: 'weixin' }], send: async () => {} },
  });
  const blocked = await engine.fireOne(target(cfg), false);
  assert.equal(blocked.skipped, 'auto-cooldown');
  const cleared = engine.clearCooldown();
  assert.equal(cleared.status, 'normal');
  assert.equal(effectiveInterval(cfg, readState(), Date.now()), cfg.intervalMs);
  assert.equal(feedbackConfig(cfg).coolAfterMisses, 2);
});

test('设置页家族化头部、GitHub 帮助与反馈、重载按钮与分钟口径', () => {
  const client = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.ok(client.includes('https://github.com/Dawn-zZ/dsh-proactive-chat'));
  assert.ok(client.includes('帮助与反馈 · 前往 GitHub'));
  assert.ok(client.includes("'/api/dsh-proactive-chat/reload'"));
  assert.ok(client.includes('重载插件'));
  assert.ok(client.includes('主动间隔（分钟）'));
  assert.ok(client.includes('最小空闲（分钟）'));
  assert.ok(client.includes('intervalMin') && client.includes('minToMs'));
  assert.ok(client.includes('--dsw-alias-border-l2') && client.includes('heroHeader'));
  assert.equal(/主动间隔（毫秒）|最小空闲（毫秒）/.test(client), false);
  // 家族化改版：页签、菜单图标槽位、语气恢复默认按钮都在。
  assert.ok(client.includes('settings.section.icon'));
  assert.ok(client.includes('moodReset'));
  for (const id of ['basic', 'timing', 'delivery', 'runtime']) assert.ok(client.includes(`id: '${id}'`), id);

  const routes = [];
  const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.ok(indexSrc.includes("'/api/dsh-proactive-chat/reload'"));
  assert.ok(indexSrc.includes('reconcileProfile'));
  void routes;
});

function mountSettingsClient() {
  const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const createElement = (type, props, ...children) => {
    const p = { ...(props || {}) };
    if (children.length) p.children = children.length === 1 ? children[0] : children;
    // 轻量渲染：函数组件（Field/Toggle/Segmented/Chip/StatTile）直接展开，贴近 React 传入 props.children 的行为。
    if (typeof type === 'function') return type(p);
    if (VOID.has(type) && children.some((c) => c !== null && c !== undefined && c !== false)) {
      throw new Error(`void element <${type}> must not have children`);
    }
    return { type, props: p, children };
  };
  let hookIndex = 0;
  let forced = null;
  const React = {
    createElement,
    useState(init) {
      const i = hookIndex++;
      if (forced && Object.prototype.hasOwnProperty.call(forced, i)) return [forced[i], () => {}];
      return [typeof init === 'function' ? init() : init, () => {}];
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
  };
  const ctx = {
    locale: { register(ns, dictionaries) { ctx.dict = dictionaries.zh; }, bind: () => (k) => (ctx.dict && ctx.dict[k] !== undefined ? ctx.dict[k] : k) },
    effect(cb) { return cb(); },
    slots: { inject() {}, register() { return {}; } },
  };
  let exported;
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { exported = factory((name) => (name === 'react' ? React : undefined)); } } },
    fetch: () => Promise.resolve({}),
    setTimeout,
    console,
  };
  vm.runInNewContext(src, sandbox, { filename: 'client.js' });
  exported.apply(ctx);
  const t = (k) => (ctx.dict && ctx.dict[k] !== undefined ? ctx.dict[k] : k);
  const render = (state) => { forced = state; hookIndex = 0; return exported.SettingsSection({ t }); };
  return { src, render, t, exported };
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  visit(node);
  (node.children || []).forEach((c) => walk(c, visit));
}

function textOf(node) {
  let out = '';
  walk(node, (n) => {
    // 不展开函数组件（如 Chip），文本就在它的 children 里。
    for (const c of n.children || []) if (typeof c === 'string' || typeof c === 'number') out += String(c) + '\n';
  });
  return out;
}

function findNodes(node, pred) {
  const hits = [];
  walk(node, (n) => { if (pred(n)) hits.push(n); });
  return hits;
}

const SETTINGS = mountSettingsClient();
/* 与客户端 normalizeDraftConfig 同口径：真实读取配置后表单持有分钟草稿值。 */
function draftOf(cfg) {
  const mins = (ms) => String(Math.round((Number(ms) / 60000) * 100) / 100);
  return {
    ...cfg,
    intervalMin: mins(cfg.intervalMs), minIdleMin: mins(cfg.minIdleMs),
    replyWindowMin: mins(cfg.replyWindowMs), coolMin: mins(cfg.coolMs),
  };
}

test('设置页渲染不把子节点传给 void 元素（React #137 回归）', () => {
  const { render } = SETTINGS;
  const loading = render({ 0: { status: 'loading' } });
  assert.equal(loading.type, 'p', '读取期间纯文本提示，不带卡片框');
  assert.equal(loading.children[0], '正在读取配置…', '统一提示语');
  assert.equal(loading.props.style.fontSize, '12px', '提示字号与其他设置页一致');
  assert.equal(loading.props.style.margin, 0, '提示无外框内边距');
  // 四个页签都渲染一遍，任何 void 元素带子节点都会在此抛错。
  for (const [i, tab] of ['basic', 'timing', 'delivery', 'runtime'].entries()) {
    const tree = render({ 0: { status: 'ready' }, 1: { ...DEFAULTS, enabled: true }, 13: tab });
    assert.equal(tree.type, 'div');
    assert.ok(tree.children.length > 0, tab);
    const pane = findNodes(tree, (n) => n.props && n.props.role === 'tabpanel');
    assert.equal(pane.length, 1, tab);
    assert.equal(pane[0].props.id, 'dpc-pane-' + tab);
    assert.equal(pane[0].props['aria-labelledby'], 'dpc-tab-' + tab);
    void i;
  }
});

test('设置页栏目内排布对齐桌宠提醒：每张卡片两列等宽、标签在前提示在后、整宽字段跨列', () => {
  const { render } = SETTINGS;
  const base = draftOf({ ...DEFAULTS, enabled: true });
  const loaded = { 0: { status: 'ready' }, 1: base, 4: true, 18: JSON.stringify(base) };
  for (const tab of ['basic', 'timing', 'delivery']) {
    const tree = render({ ...loaded, 13: tab });
    const panes = findNodes(tree, (n) => n.props && n.props.role === 'tabpanel');
    assert.equal(panes.length, 1);
    const grids = findNodes(panes[0], (n) => n.props && n.props.style && n.props.style.display === 'grid'
      && n.props.style.gridTemplateColumns === 'repeat(2, minmax(0, 1fr))');
    assert.ok(grids.length >= 1, tab + ' 应有字段网格');
    for (const grid of grids) {
      assert.equal(grid.props.style.gridTemplateColumns, 'repeat(2, minmax(0, 1fr))', tab);
      assert.equal(grid.props.style.gap, '10px 16px', tab);
      const fields = (grid.children || []).filter(Boolean);
      assert.ok(fields.length >= 2, tab + ' 网格内应有字段');
      for (const f of fields) {
        const s = f.props.style;
        assert.equal(s.display, 'flex', tab);
        assert.equal(s.flexDirection, 'column', tab);
        assert.equal(s.gap, 4, tab);
        assert.equal(s.minWidth, 0, tab);
        const kids = (f.children || []).flat(Infinity).filter(Boolean);
        const first = kids[0];
        if (first.type === 'label') {
          // 内联开关：控件在 label 里，文字在右，提示在下方；整行开关横跨两列。
          assert.equal(s.gridColumn, '1 / -1', tab + ' 内联开关应跨两列');
          assert.ok(kids.at(-1).props.style.fontSize === '11px', tab + ' 提示应在最后');
        } else {
          // 普通字段：先是标签，再是控件，有提示则在最后，顺序不能挪到控件上方。
          assert.equal(first.type, 'div', tab);
          assert.equal(first.props.style.fontSize, '12px', tab);
          assert.equal(findNodes(first, (n) => n.type === 'input' || n.type === 'textarea' || n.type === 'select').length, 0, tab);
          assert.ok(['input', 'textarea', 'select', 'div', 'button'].includes(kids[1].type), tab + ' 控件在标签后面');
          if (kids.length > 2) {
            assert.equal(kids.at(-1).props.style.fontSize, '11px', tab + ' 提示在控件后');
          }
        }
        if (s.gridColumn) assert.equal(s.gridColumn, '1 / -1', tab);
      }
    }
    assert.ok(findNodes(panes[0], (n) => n.props && n.props.style && n.props.style.gridColumn === '1 / -1').length >= 1, tab + ' 至少有一个整宽字段');
  }
});

test('页签切换时页面宽度稳定：根容器始终撑到对话框高度，宿主滚动条不会因运行页较短而消失', () => {
  const { render } = SETTINGS;
  const base = draftOf({ ...DEFAULTS, enabled: true });
  const loaded = { 0: { status: 'ready' }, 1: base, 4: true, 18: JSON.stringify(base) };
  for (const tab of ['basic', 'timing', 'delivery', 'runtime']) {
    const tree = render({ ...loaded, 13: tab });
    assert.equal(tree.props.style.width, '100%', tab);
    assert.equal(tree.props.style.maxWidth, '1080px', tab);
    assert.equal(tree.props.style.minHeight, 'calc(100vh - 136px)', tab + ' 应保留固定滚动条槽位');
    // 页签内容仍只在根容器内切换，不能给某个页签单独加重叠宽度或更宽的 maxWidth。
    const pane = findNodes(tree, (n) => n.props && n.props.role === 'tabpanel');
    assert.equal(pane.length, 1, tab);
    assert.equal(pane[0].props.style.width, '100%', tab);
    assert.equal(pane[0].props.style.marginRight, undefined, tab);
  }
});

test('设置页引擎状态常驻头部，保存栏按脏态提示且每个页签只有一处保存', () => {
  const { render, src } = SETTINGS;
  const cfg = draftOf({ ...DEFAULTS, enabled: true });
  const loaded = { 0: { status: 'ready' }, 1: cfg, 4: true, 18: JSON.stringify(cfg) };
  const tabs = { basic: '基本', timing: '时间', delivery: '投递', runtime: '运行', session: '会话' };
  for (const tab of Object.keys(tabs)) {
    const tree = render({ ...loaded, 13: tab });
    const text = textOf(tree);
    assert.ok(text.includes('主动聊天'), tab);
    assert.ok(text.includes('引擎运行中'), tab + ' 头部要有引擎状态');
    assert.equal(text.includes('engine'), false, tab + ' 不再单独渲染引擎状态行');
    const saveButtons = findNodes(tree, (n) => n.type === 'button' && (n.children || []).includes('保存设置'));
    assert.equal(saveButtons.length, 1, tab + ' 只有一处保存');
    assert.equal(saveButtons[0].props.disabled, true, tab + ' 无改动时保存禁用');
    assert.ok(text.includes('所有改动已保存'), tab);
    const status = findNodes(tree, (n) => n.type === 'span' && n.props && n.props.role === 'status');
    assert.equal(status.length, 1, tab);
    assert.deepEqual(status[0].children, ['所有改动已保存']);
    const tabsNodes = findNodes(tree, (n) => n.type === 'button' && n.props && n.props.role === 'tab');
    assert.equal(tabsNodes.length, 5);
    for (const t of tabsNodes) assert.equal(t.props['aria-controls'], 'dpc-pane-' + t.props.id.replace('dpc-tab-', ''));
  }
  // 停用且引擎未运行：徽标同样常驻在头部。
  const idle = render({ 0: { status: 'ready' }, 1: cfg, 4: false, 13: 'timing' });
  assert.ok(textOf(idle).includes('引擎未运行'));
  // 有未保存改动：保存可用并提示未保存。
  const dirty = render({ 0: { status: 'ready' }, 1: { ...cfg, scope: 'session' }, 4: true, 18: JSON.stringify(cfg), 13: 'basic' });
  const dirtyText = textOf(dirty);
  assert.ok(dirtyText.includes('有未保存的改动'));
  const dirtySave = findNodes(dirty, (n) => n.type === 'button' && (n.children || []).includes('保存设置'))[0];
  assert.equal(dirtySave.props.disabled, false);
  // 保存结果消息优先于脏态提示。
  const okMsg = render({ ...loaded, 6: { ok: true, text: '已保存' }, 13: 'runtime' });
  assert.ok(textOf(okMsg).includes('已保存'));
  // 不再保留旧的重复状态行与底部提示条。
  for (const dead of ['statRow', 'noteRow', 'saveBar', 'footerBar']) assert.equal(src.includes(dead), false, dead);
  assert.ok(src.includes('styles.statGrid') && src.includes('styles.statTile'));
});

test('设置页作用域按档位展示：全局只给提示，工作区可多选，会话可搜索登记', () => {
  const { render, src } = SETTINGS;
  // 切换作用域只改 scope，不清空已登记的工作区/会话。
  assert.ok(src.includes("onChange: (v) => set('scope', v)"));
  assert.equal(/scope: v\.value/.test(src), false);
  assert.ok(src.includes("toggleKeyIn('workspaces', cwd)") && src.includes("toggleKeyIn('sessions', s.sessionId)"));
  const workspaces = [{ cwd: '/w/alpha', ts: 1 }, { cwd: '/w/beta', ts: 2 }];
  const sessions = [{ sessionId: 's1', title: '工作会话一', cwd: '/w/alpha' }, { sessionId: 's2', title: '生活会话二', cwd: '/w/beta' }];
  const base = { 0: { status: 'ready' }, 4: true, 2: sessions, 3: workspaces, 13: 'basic' };

  // 全局：不展示工作区和会话登记信息，只说明包含全部与新建工作区。
  const globalCfg = { ...DEFAULTS, enabled: true, scope: 'global', workspaces: { '/w/alpha': {} }, sessions: { s1: {} } };
  const g = render({ ...base, 1: globalCfg });
  const gText = textOf(g);
  assert.ok(gText.includes('对所有工作区和会话生效；现在和以后新建的工作区都自动包含在内。'));
  assert.equal(gText.includes('/w/alpha'), false);
  assert.equal(gText.includes('工作会话一'), false);
  assert.equal(gText.includes('还没有勾选工作区'), false);
  assert.equal(gText.includes('还没有登记会话'), false);
  // 全局生效包含从未登记过的新工作区。
  const fresh = resolveConfig({ ...DEFAULTS, enabled: true, scope: 'global', workspaces: { '/w/alpha': {} } }, { cwd: '/w/brand-new', sessionId: 'brand-new' });
  assert.equal(fresh.effective, true);
  assert.equal(fresh.match, 'global');
  // 工作区档：展开工作区多选并保留勾选，不展示会话登记区。
  const wEmpty = render({ ...base, 1: { ...DEFAULTS, enabled: true, scope: 'workspace' } });
  assert.ok(textOf(wEmpty).includes('还没有勾选工作区'));
  const w = render({ ...base, 1: { ...DEFAULTS, enabled: true, scope: 'workspace', workspaces: { '/w/alpha': {} } } });
  const wText = textOf(w);
  assert.ok(wText.includes('只对下面勾选的工作区生效'));
  assert.deepEqual(findNodes(w, (n) => n.props && n.props.title && n.props.title.startsWith('/w/')).map((n) => n.props.title).sort(), ['/w/alpha', '/w/beta']);
  assert.equal(wText.includes('工作会话一'), false);
  assert.equal(wText.includes('还没有登记会话'), false);
  // 工作区多选：切回工作区档后已选项仍在（workspaces 保留两项）。
  const wMulti = render({ ...base, 1: { ...DEFAULTS, enabled: true, scope: 'workspace', workspaces: { '/w/alpha': {}, '/w/beta': {} } } });
  const chips = findNodes(wMulti, (n) => n.props && n.props.title && (n.props.title === '/w/alpha' || n.props.title === '/w/beta'));
  assert.equal(chips.length, 2);
  // 后端选人：工作区/会话档按已勾选的键过滤，全局档不过滤——所以新建工作区天然包含在全局里。
  const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.ok(indexSrc.includes("mode === 'workspace' && !Object.prototype.hasOwnProperty.call(raw.workspaces || {}, c.cwd)"));
  assert.ok(indexSrc.includes("mode === 'session' && !Object.prototype.hasOwnProperty.call(raw.sessions || {}, c.sessionId)"));
  assert.equal(/mode === 'global' && !Object\.prototype/.test(indexSrc), false);
  // 会话档：展示已登记会话胶囊，不展示工作区勾选区。
  const s = render({ ...base, 1: { ...DEFAULTS, enabled: true, scope: 'session', workspaces: { '/w/alpha': {} }, sessions: { s1: {} } }, 13: 'basic' });
  const sText = textOf(s);
  assert.ok(sText.includes('只对下面登记过的会话生效'));
  assert.ok(sText.includes('工作会话一'));
  assert.equal(sText.includes('生活会话二'), false);
  assert.equal(sText.includes('还没有勾选工作区'), false);
  const sEmpty = render({ ...base, 1: { ...DEFAULTS, enabled: true, scope: 'session' } });
  assert.ok(textOf(sEmpty).includes('还没有登记会话'));
});

test('设置页控件统一挂家族样式类（输入框、焦点态、按钮禁用态）', () => {
  const { src } = SETTINGS;
  for (const cls of ['.dpc-control:hover', '.dpc-control:focus', '.dpc-toggle', '.dpc-btn:hover', '.dpc-btn-ghost:hover']) {
    assert.ok(src.includes(cls), cls);
  }
  assert.ok(src.includes("className: 'dpc-control'"));
  assert.ok(src.includes("className: 'dpc-toggle'"));
  assert.ok(src.includes('aria-checked'));
  assert.ok(src.includes('fontVariantNumeric'));
  assert.ok(src.includes('StatTile'));
});

test('默认语气是大肥鱼人设；空值与旧默认文案归一化，自定义不动', () => {
  assert.equal(DEFAULTS.mood, DEFAULT_MOOD);
  assert.ok(DEFAULT_MOOD.includes('大肥鱼'));
  assert.ok(DEFAULT_MOOD.includes('白饭'));
  assert.ok(LEGACY_DEFAULT_MOODS.length >= 1);
  const legacy = LEGACY_DEFAULT_MOODS[0];
  assert.equal(resolveMood(''), DEFAULT_MOOD);
  assert.equal(resolveMood('   '), DEFAULT_MOOD);
  assert.equal(resolveMood(undefined), DEFAULT_MOOD);
  assert.equal(resolveMood(null), DEFAULT_MOOD);
  assert.equal(resolveMood(legacy), DEFAULT_MOOD);
  assert.equal(resolveMood('我自己写的语气'), '我自己写的语气');
  assert.equal(resolveConfig({ mood: legacy }).mood, DEFAULT_MOOD);
  assert.equal(resolveConfig({ mood: '自定义' }).mood, '自定义');
  assert.equal(
    resolveConfig({ scope: 'session', mood: '全局自定义', sessions: { s1: { mood: '会话自定义' } } }, { sessionId: 's1' }).mood,
    '会话自定义',
  );
  assert.equal(
    resolveConfig({ scope: 'workspace', mood: '全局自定义', workspaces: { '/w': { mood: legacy } } }, { cwd: '/w' }).mood,
    DEFAULT_MOOD,
  );
});

test('配置读取层：存量旧默认语气显示为新默认，用户自定义原样保留', () => {
  resetState();
  const old = mount({ mood: LEGACY_DEFAULT_MOODS[0] });
  assert.equal(old.plugin.getConfig().mood, DEFAULT_MOOD);
  const empty = mount({ mood: '' });
  assert.equal(empty.plugin.getConfig().mood, DEFAULT_MOOD);
  const mine = mount({ mood: '只聊工作，别卖萌' });
  assert.equal(mine.plugin.getConfig().mood, '只聊工作，别卖萌');
});

test('设置页侧栏菜单图标注册为与头部同源的大肥鱼头像', () => {
  const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
  };
  const registrations = [];
  let exported;
  const sandbox = {
    window: { __ModuleLoader__: { load: ({ factory }) => { exported = factory((name) => (name === 'react' ? React : undefined)); } } },
    fetch: () => Promise.resolve({}),
    setTimeout,
    console,
  };
  vm.runInNewContext(src, sandbox, { filename: 'client.js' });
  const ctx = {
    locale: { register() {}, bind: () => (k) => k },
    effect() {},
    slots: {
      inject(name, fn) { fn(); return () => {}; },
      register(slot, component) { registrations.push({ slot, component }); return {}; },
    },
  };
  exported.apply(ctx);
  const section = registrations.find((r) => r.slot.name === 'settings.section');
  const icon = registrations.find((r) => r.slot.name === 'settings.section.icon');
  assert.ok(section, 'settings.section registered');
  assert.ok(icon, 'settings.section.icon registered');
  assert.equal(icon.slot.id, exported.SECTION_ID);
  assert.equal(section.slot.id, exported.SECTION_ID);
  const big = icon.component({ size: 20 });
  assert.equal(big.type, 'img');
  // 图标必须是本插件自己的 icon.svg，不能再是大肥鱼人设的 PNG 头像
  const ownIcon = fs.readFileSync(new URL('../icon.svg', import.meta.url), 'utf8').trim();
  assert.match(big.props.src, /^data:image\/svg\+xml;charset=utf-8,/);
  assert.equal(decodeURIComponent(big.props.src.slice(big.props.src.indexOf(',') + 1)), ownIcon, '侧栏图标与 icon.svg 不同源');
  assert.ok(!big.props.src.includes('data:image/png;base64,'), '仍在使用人设 PNG 头像');
  assert.equal(big.props.width, 20);
  assert.equal(big.props.height, 20);
  assert.equal(big.props.alt, '');
  // 头部头像与侧栏图标同一张图
  assert.ok(src.includes(`src: LOGO_DATA_URI, alt: ''`));
});

test('输入边界表：后端 validatePatch 拒绝越界、错类型与跨字段矛盾，整包拒绝不静默截断', () => {
  // 数值字段：每个边界的最小值以下、最大值以上都拒绝，边界本身接受。
  for (const [key, spec] of Object.entries(LIMITS)) {
    // minChars 的合法上界 500 需要配合一个足够大的 maxChars；默认 maxChars 时 500 会因跨字段约束被拒。
    const ctx = key === 'minChars' ? { ...DEFAULTS, maxChars: 500, minChars: DEFAULTS.minChars } : DEFAULTS;
    const mid = spec.integer ? Math.max(spec.min, 1) : spec.min;
    if (spec.integer) {
      assert.equal(validatePatch({ [key]: mid }, ctx).ok, true, key + ' min accepted');
      assert.equal(validatePatch({ [key]: spec.max }, ctx).ok, true, key + ' max accepted');
      assert.equal(validatePatch({ [key]: spec.max + 1 }, ctx).ok, false, key + ' above max');
      if (spec.min > 0) assert.equal(validatePatch({ [key]: spec.min - 1 }, ctx).ok, false, key + ' below min');
      assert.equal(validatePatch({ [key]: mid + 0.5 }, ctx).ok, false, key + ' non-integer');
    } else {
      assert.equal(validatePatch({ [key]: spec.max }, ctx).ok, true, key + ' max accepted');
      assert.equal(validatePatch({ [key]: spec.max + 0.01 }, ctx).ok, false, key + ' above max');
      assert.equal(validatePatch({ [key]: spec.min }, ctx).ok, true, key + ' min accepted');
      if (spec.min > 0) assert.equal(validatePatch({ [key]: spec.min - 0.01 }, ctx).ok, false, key + ' below min');
    }
    assert.equal(validatePatch({ [key]: String(mid) }, ctx).ok, false, key + ' string rejected');
    assert.equal(validatePatch({ [key]: null }, ctx).ok, false, key + ' null rejected');
  }
  assert.equal(LIMITS.intervalMs.min, 30000, '最短 30 秒与界面 0.5 分钟一致');
  assert.equal(LIMITS.intervalMs.max, 1440 * 60000);
  assert.equal(validatePatch({ intervalMs: 30000 }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ intervalMs: 86400000 }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ paceJitter: 0.3, paceBaseMs: 0, pacePerCharMs: 0 }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ maxPerDay: 0, minIdleMs: 0 }, DEFAULTS).ok, true);

  // 枚举 / 布尔 / 未知字段。
  for (const k of ['enabled', 'splitEnabled', 'humanPace', 'feedbackEnabled']) {
    assert.equal(validatePatch({ [k]: true }, DEFAULTS).ok, true, k);
    assert.equal(validatePatch({ [k]: 'yes' }, DEFAULTS).ok, false, k + ' non-boolean');
  }
  assert.equal(validatePatch({ scope: 'session' }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ scope: 'everything' }, DEFAULTS).ok, false);
  const unknown = validatePatch({ notAField: 1, intervalMs: 60000 }, DEFAULTS);
  assert.equal(unknown.ok, true);
  assert.deepEqual(Object.keys(unknown.value), ['intervalMs'], '未知字段忽略，不进入写入值');
  // 清冷却标记走独立分支，不被校验误伤。
  assert.equal(validatePatch({ clearCooldown: true }, DEFAULTS).ok, true);

  // 字符 / 语气长度。
  assert.equal(validatePatch({ maxChars: 20, minChars: 20 }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ maxChars: 500 }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ minChars: 4 }, DEFAULTS).ok, true);
  const cross = validatePatch({ minChars: DEFAULTS.maxChars + 1 }, DEFAULTS);
  assert.equal(cross.ok, false);
  assert.ok(cross.error.includes('不能大于'));
  assert.equal(validatePatch({ minChars: 30, maxChars: 20 }, DEFAULTS).ok, false, '同包跨字段也要查');
  assert.equal(validatePatch({ minChars: 30, maxChars: 40 }, DEFAULTS).ok, true, '同包合法组合');
  assert.equal(validatePatch({ mood: '字'.repeat(MOOD_MAX) }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ mood: '字'.repeat(MOOD_MAX + 1) }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ mood: '😀'.repeat(MOOD_MAX) }, DEFAULTS).ok, true, '按字符计不是 UTF-16 码元');
  assert.equal(validatePatch({ mood: 42 }, DEFAULTS).ok, false);

  // 静默时段：规范化、最多 4 段、跨午夜、首尾相同与格式错误。
  assert.deepEqual(normalizeQuietHours('9:00-10:00；22:30-7:00'), { value: '09:00-10:00,22:30-07:00' });
  assert.deepEqual(normalizeQuietHours('   '), { value: '' });
  assert.equal(normalizeQuietHours('01:00-02:00,03:00-04:00,05:00-06:00,07:00-08:00').value.split(',').length, QUIET_MAX_RANGES);
  assert.ok(normalizeQuietHours('01:00-02:00,03:00-04:00,05:00-06:00,07:00-08:00,09:00-10:00').error);
  assert.ok(normalizeQuietHours('08:00-08:00').error);
  assert.ok(normalizeQuietHours('25:00-07:00').error);
  assert.ok(normalizeQuietHours('23:00').error);
  assert.ok(normalizeQuietHours('9'.repeat(QUIET_MAX_LEN + 1)).error, '超长静默串被拒');
  const quiet = validatePatch({ quietHours: '23:00-07:00' }, DEFAULTS);
  assert.equal(quiet.ok, true);
  assert.equal(quiet.value.quietHours, '23:00-07:00');

  // 微信与登记表上限。
  assert.equal(validatePatch({ weixin: { enabled: true, userId: 'u'.repeat(WX_FIELD_MAX), sessionId: 's1' } }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ weixin: { userId: 'u'.repeat(WX_FIELD_MAX + 1) } }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ weixin: { enabled: 'yes' } }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ weixin: [] }, DEFAULTS).ok, false);
  const many = {};
  for (let i = 0; i <= MAP_MAX_KEYS; i++) many['/w/' + i] = {};
  assert.equal(validatePatch({ workspaces: many }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ sessions: { ['k'.repeat(KEY_MAX_LEN + 1)]: {} } }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ sessions: JSON.parse('{"__proto__":{}}') }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ sessions: { s1: true } }, DEFAULTS).ok, false);

  // 覆盖层同样受范围表约束，不能借登记表绕过顶层限制；保留键在层内也不允许。
  const badLayer = { intervalMs: 1, maxChars: 99999, minChars: 90000, quietHours: 'bad' };
  for (const scoped of [{ workspaces: { '/w': badLayer } }, { sessions: { s1: badLayer } }]) {
    const r = validatePatch(scoped, DEFAULTS);
    assert.equal(r.ok, false);
    assert.ok(r.error.includes('不合法'), r.error);
  }
  assert.equal(validatePatch({ workspaces: { '/w': { maxChars: 10 } } }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ sessions: { s1: { minChars: 100 } } }, DEFAULTS).ok, false, '层内最小字符对比当前最大字符');
  assert.equal(validatePatch({ workspaces: { '/w': { weixin: { userId: 'u'.repeat(WX_FIELD_MAX + 1) } } } }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ sessions: { s1: { enabled: 'yes' } } }, DEFAULTS).ok, false);
  const nestedProto = {};
  Object.defineProperty(nestedProto, '__proto__', { value: {}, enumerable: true });
  assert.equal(validatePatch({ sessions: { s1: nestedProto } }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ sessions: { s1: { workspaces: { '/nested': { intervalMs: 1 } } } } }, DEFAULTS).ok, true, '层内未知字段忽略');
  const layer = validatePatch({ workspaces: { '/w': { intervalMs: 60000, maxChars: 60, minChars: 10, mood: '  覆盖  ', quietHours: '9:00-10:00', extra: 1 } } }, DEFAULTS);
  assert.equal(layer.ok, true, layer.error);
  assert.deepEqual(layer.value.workspaces['/w'], { intervalMs: 60000, maxChars: 60, minChars: 10, mood: '覆盖', quietHours: '09:00-10:00' });
  const eff = resolveConfig({ ...DEFAULTS, ...layer.value, scope: 'workspace' }, { cwd: '/w' });
  assert.equal(eff.intervalMs, 60000);
  assert.equal(eff.mood, '覆盖');
  assert.equal(eff.quietHours, '09:00-10:00');
  const samePack = validatePatch({ maxChars: 500, workspaces: { '/w': { minChars: 500, scope: 'session' } } }, DEFAULTS);
  assert.equal(samePack.ok, true, '覆盖层跨字段校验采用同包顶层新值');
  assert.deepEqual(samePack.value.workspaces['/w'], { minChars: 500 }, '作用域不能藏在覆盖层里');
  // 毫秒字段的错误文案按分钟展示，不再把 0.5 分钟四舍五入成 1。
  assert.ok(validatePatch({ intervalMs: 15000 }, DEFAULTS).error.includes('0.5–1440'));
  assert.equal(validatePatch({ intervalMs: 15000 }, DEFAULTS).error.includes(' 之间'), false, '数字与单位间不留多余空格');
});

test('设置页输入限制：范围表与后端一致，输入框带原生属性，非法草稿禁用保存并提示', () => {
  const { render, src } = SETTINGS;
  const block = src.match(/const INPUT_LIMITS = (\{[\s\S]*?\n    \});/);
  assert.ok(block, 'INPUT_LIMITS found');
  const clientLimits = vm.runInNewContext('(' + block[1] + ')');
  const NATIVE = {
    intervalMin: ['intervalMs', 60000], intervalJitter: ['intervalJitter', 1],
    maxUnanswered: ['maxUnanswered', 1], contextMessages: ['contextMessages', 1],
    minIdleMin: ['minIdleMs', 60000], maxPerDay: ['maxPerDay', 1],
    maxPerTargetPerDay: ['maxPerTargetPerDay', 1],
    replyWindowMin: ['replyWindowMs', 60000], coolAfterMisses: ['coolAfterMisses', 1], coolMin: ['coolMs', 60000],
    warmAfterReplies: ['warmAfterReplies', 1], maxChars: ['maxChars', 1], minChars: ['minChars', 1],
    maxBubblesPerRound: ['maxBubblesPerRound', 1],
    paceBaseMs: ['paceBaseMs', 1], pacePerCharMs: ['pacePerCharMs', 1], paceJitter: ['paceJitter', 1],
  };
  assert.deepEqual(Object.keys(clientLimits).sort(), Object.keys(NATIVE).sort());
  // 后端范围表里只有这两个隐藏字段允许不出现在界面；其余字段少一个都会在这里失败。
  const NON_UI_FIELDS = new Set(['coolFactor', 'warmFactor']);
  assert.deepEqual(
    Object.keys(LIMITS).filter((k) => !NON_UI_FIELDS.has(k)).sort(),
    Object.values(NATIVE).map(([nativeKey]) => nativeKey).sort(),
  );
  for (const [uiKey, [nativeKey, factor]] of Object.entries(NATIVE)) {
    const spec = LIMITS[nativeKey];
    assert.equal(clientLimits[uiKey].min, spec.min / factor, uiKey + ' min');
    assert.equal(clientLimits[uiKey].max, spec.max / factor, uiKey + ' max');
    // 毫秒整数换算成分钟允许一位小数（如 0.5 分钟 = 30000ms）；其余字段整性必须与后端一致。
    if (factor === 60000) {
      assert.equal(clientLimits[uiKey].integer, false, uiKey + ' minutes may be fractional');
      assert.equal(clientLimits[uiKey].step, 'any', uiKey + ' step');
    } else {
      assert.equal(clientLimits[uiKey].integer, spec.integer, uiKey + ' integer');
    }
  }
  assert.ok(src.includes(`const MOOD_MAX = ${MOOD_MAX}`));
  assert.ok(src.includes(`const PREVIEW_MAX = ${PREVIEW_MAX}`));
  assert.ok(src.includes(`const QUIET_MAX_RANGES = ${QUIET_MAX_RANGES}`));
  assert.ok(src.includes(`const QUIET_MAX_LEN = ${QUIET_MAX_LEN}`));

  const base = draftOf({ ...DEFAULTS, enabled: true });
  const loaded = { 0: { status: 'ready' }, 1: base, 4: true, 18: JSON.stringify(base) };
  // 每个页签渲染出来，找到所有带 aria-label 的数字输入框，核对 min/max/step 与回显值。
  const found = {};
  for (const tab of ['timing', 'delivery']) {
    const tree = render({ ...loaded, 13: tab });
    walk(tree, (n) => {
      if (n.type === 'input' && n.props && n.props.type === 'number') {
        const key = Object.keys(NATIVE).find((k) => n.props['aria-label'] === SETTINGS.t(k));
        if (key) found[key] = n.props;
      }
    });
  }
  for (const key of Object.keys(NATIVE)) {
    const p = found[key];
    assert.ok(p, key + ' input rendered');
    assert.equal(p.min, clientLimits[key].min, key + ' min attr');
    assert.equal(p.max, clientLimits[key].max, key + ' max attr');
    assert.equal(p.step, clientLimits[key].step, key + ' step attr');
    assert.equal(p['aria-label'], SETTINGS.t(key), key + ' aria-label matches translated label');
  }
  assert.equal(found.intervalMin.value, '40', '分钟回显来自毫秒配置，不是空值');
  assert.equal(found.minIdleMin.value, '5');
  assert.equal(found.replyWindowMin.value, '30');
  assert.equal(found.coolMin.value, '120');

  // 文本域与搜索框的长度上限。
  const allText = [];
  for (const tab of ['basic', 'timing', 'delivery', 'runtime']) walk(render({ ...loaded, 2: [{ sessionId: 's1', title: '会话', cwd: '/w' }], 3: [{ cwd: '/w' }], 13: tab }), (n) => {
    if ((n.type === 'textarea' || n.type === 'input') && n.props) allText.push(n.props);
  });
  const moodBox = allText.find((p) => p.maxLength === MOOD_MAX);
  assert.ok(moodBox && moodBox['aria-label'] === SETTINGS.t('mood'), '语气 textarea maxLength 2000');
  const previewBox = allText.find((p) => p.maxLength === PREVIEW_MAX);
  assert.ok(previewBox && previewBox['aria-label'] === SETTINGS.t('previewTitle'), '预览 textarea maxLength 20000');
  const quietBox = allText.find((p) => p.type === 'text' && p.maxLength === QUIET_MAX_LEN);
  assert.ok(quietBox, '静默时段 maxLength 64');
  const searchTree = render({ ...loaded, 1: { ...base, scope: 'session' }, 2: [{ sessionId: 's1', title: '会话', cwd: '/w' }], 3: [{ cwd: '/w' }], 13: 'basic', 19: 's' });
  const search = allText.find((p) => p.type === 'search');
  assert.equal(search, undefined, '全局档不渲染搜索框');
  let searchProps = null;
  walk(searchTree, (n) => { if (n.type === 'input' && n.props && n.props.type === 'search') searchProps = n.props; });
  assert.ok(searchProps && searchProps.maxLength === 100, '会话搜索框 maxLength 100');
  assert.equal(src.includes('previewBusy || !previewText.trim()'), true, '预览为空时不发请求');

  // 非法草稿：状态栏给出具体原因，保存按钮禁用。
  const saveOf = (tree) => findNodes(tree, (n) => n.type === 'button' && (n.children || []).includes('保存设置'))[0];
  const statusOf = (tree) => findNodes(tree, (n) => n.type === 'span' && n.props && n.props.role === 'status')[0].children.join('');
  const badMax = render({ ...loaded, 1: { ...base, maxChars: '10' }, 13: 'delivery' });
  assert.equal(saveOf(badMax).props.disabled, true);
  assert.ok(statusOf(badMax).includes('每条最大字符须为 20–500 之间的整数'));
  const emptyInterval = render({ ...loaded, 1: { ...base, intervalMin: '' }, 13: 'timing' });
  assert.equal(saveOf(emptyInterval).props.disabled, true);
  assert.ok(statusOf(emptyInterval).includes('主动间隔（分钟）须为 0.5–1440 之间的数字'));
  const frac = render({ ...loaded, 1: { ...base, maxPerDay: '2.5' }, 13: 'timing' });
  assert.ok(statusOf(frac).includes('每天最多主动（次）须为 0–1000 之间的整数'));
  const crossed = render({ ...loaded, 1: { ...base, maxChars: '60', minChars: '61' }, 13: 'delivery' });
  assert.equal(saveOf(crossed).props.disabled, true);
  assert.ok(statusOf(crossed).includes('每条最小字符不能大于每条最大字符'));
  const moodTooLong = render({ ...loaded, 1: { ...base, mood: '字'.repeat(MOOD_MAX + 1) }, 13: 'basic' });
  assert.ok(statusOf(moodTooLong).includes('语气引导最多 2000 个字符'));
  for (const badQuiet of ['08:00-08:00', '1:00-2:00,3:00-4:00,5:00-6:00,7:00-8:00,9:00-10:00', '23:00']) {
    const tree = render({ ...loaded, 1: { ...base, quietHours: badQuiet }, 13: 'timing' });
    assert.equal(saveOf(tree).props.disabled, true, badQuiet);
    assert.ok(statusOf(tree).includes('静默时段最多 4 段'), badQuiet);
  }
  const validDirty = render({ ...loaded, 1: { ...base, maxChars: '60' }, 13: 'delivery' });
  assert.equal(saveOf(validDirty).props.disabled, false, '合法改动可保存');
  assert.equal(statusOf(validDirty), '有未保存的改动');
  // 已保存的归一化草稿与快照一致，不带验证报错。
  assert.equal(statusOf(render({ ...loaded, 13: 'delivery' })), '所有改动已保存');
});

test('写入闸门端到端：非法补丁 400 且不落盘，合法补丁写入并即时可读', async () => {
  resetState();
  const routes = [];
  const { plugin } = mount({}, { webServer: { register(route) { routes.push(route); return () => {}; } } });
  const route = routes.find((r) => String(r.path).endsWith('/mutate'));
  assert.ok(route, 'mutate bridge registered');
  const call = async (patch, headers = {}) => {
    let status = 0;
    let body = null;
    const req = Readable.from([Buffer.from(JSON.stringify({ patch }))]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json', host: '127.0.0.1:1234', ...headers };
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = { writeHead(s) { status = s; }, end(b) { body = JSON.parse(String(b)); } };
    await route.handler(req, res);
    return { status, body };
  };
  const ok = await call({ maxChars: 60, minChars: 30 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(plugin.getConfig().maxChars, 60);
  assert.equal(plugin.getConfig().minChars, 30);

  const enabledBefore = plugin.getConfig().enabled;
  const bad = await call({ maxChars: 10, enabled: !enabledBefore });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.ok, false);
  assert.ok(bad.body.error.includes('每条最大字符'));
  assert.equal(plugin.getConfig().maxChars, 60, '非法值不写入');
  assert.equal(plugin.getConfig().enabled, enabledBefore, '同包合法字段也一并拒绝');

  const cross = await call({ minChars: 80 });
  assert.equal(cross.status, 400);
  assert.ok(cross.body.error.includes('不能大于'));
  assert.equal(plugin.getConfig().minChars, 30);

  const wrongType = await call({ paceJitter: '0.5' });
  assert.equal(wrongType.status, 400);
  assert.equal(plugin.getConfig().paceJitter, DEFAULTS.paceJitter);

  const quiet = await call({ quietHours: '9:00-10:00；22:30-7:00' });
  assert.equal(quiet.status, 200);
  assert.equal(plugin.getConfig().quietHours, '09:00-10:00,22:30-07:00');

  const crossSite = await call({ maxChars: 80 }, { 'sec-fetch-site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  assert.equal(plugin.getConfig().maxChars, 60);
});

test('会话目录：只列未归档、补实时标题、事件推送合并，注册表不可用时 fail-closed', async () => {
  resetState();
  const routes = [];
  const listeners = new Map();
  const cleanups = [];
  let registry = { archivedSessionIds: ['session-archived'] };
  const rows = [
    { header: { id: 'session-aaaabbbb-cccc-dddd-000011112222', cwd: '/w/alpha', title: '' } },
    { header: { id: 'session-archived', cwd: '/w/old', title: '已归档' } },
    { header: { id: 'mnemon-internal', cwd: '/w/alpha', title: '反刍' } },
    { header: { id: 'session-subagent', cwd: '/w/alpha', origin: 'subagent', title: '子代理' } },
    { header: { id: 'session-99998888-7777-6666-555544443333', cwd: '/w/beta', title: '已有标题' } },
  ];
  const observedTitles = new Map([['session-aaaabbbb-cccc-dddd-000011112222', '修复登录问题']]);
  const titleReads = [];
  const sessionQuery = {
    async listSessions() { return rows; },
    async readTitleSnapshots(ids) {
      titleReads.push([...ids]);
      return ids.map((id) => observedTitles.has(id)
        ? { sessionId: id, status: 'fulfilled', value: { title: { title: observedTitles.get(id) } } }
        : { sessionId: id, status: 'rejected', reason: new Error('no title') });
    },
  };
  const ctx = {
    inject(names, cb) { if (names.includes('sessionQuery') || names.includes('webServer')) cb(ctx); return ctx; },
    effect(cb) { const d = cb(); if (typeof d === 'function') cleanups.push(d); return d; },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {};
    },
    get(name) {
      if (name === 'workspaceRegistry') return registry;
      if (name === 'sessionQuery') return sessionQuery;
      return undefined;
    },
    sessionQuery,
    webServer: { register(route) { routes.push(route); return () => {}; } },
  };
  const emit = (name, ...args) => { for (const fn of listeners.get(name) || []) fn(...args); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  apply(ctx, { enabled: false });

  const statusRoute = routes.find((r) => String(r.path).endsWith('/status'));
  const eventsRoute = routes.find((r) => String(r.path).endsWith('/events'));
  assert.ok(statusRoute && eventsRoute, 'status 与 events 桥均已注册');

  const getStatus = async () => {
    let status = 0;
    let raw = '';
    const req = Readable.from([]);
    req.method = 'GET'; req.headers = { host: '127.0.0.1:1234' }; req.socket = { remoteAddress: '127.0.0.1' };
    const res = { writeHead(s) { status = s; }, end(b) { raw = String(b); } };
    await statusRoute.handler(req, res);
    return { status, body: JSON.parse(raw) };
  };
  const initial = await getStatus();
  assert.equal(initial.status, 200);
  const first = initial.body.value;
  assert.deepEqual(first.sessions.map((s) => s.sessionId), [
    'session-aaaabbbb-cccc-dddd-000011112222',
    'session-99998888-7777-6666-555544443333',
  ]);
  assert.deepEqual(first.sessions.map((s) => s.title), ['修复登录问题', '已有标题']);
  assert.deepEqual(first.workspaces.map((w) => w.cwd), ['/w/alpha', '/w/beta']);
  assert.equal(titleReads.at(-1).includes('session-archived'), false, '已归档会话不读取标题');
  assert.equal(titleReads.at(-1).includes('mnemon-internal'), false, '内部会话不读取标题');

  const openEvents = async (headers = {}) => {
    const res = new EventEmitter();
    res.chunks = []; res.status = 0; res.headersOut = {};
    res.writeHead = (s, h) => { res.status = s; res.headersOut = h || {}; };
    res.flushHeaders = () => {};
    res.write = (chunk) => { res.chunks.push(String(chunk)); return true; };
    res.end = (chunk) => { if (chunk != null) res.chunks.push(String(chunk)); res.emit('close'); };
    const req = Readable.from([]);
    req.method = 'GET'; req.headers = { host: '127.0.0.1:1234', ...headers }; req.socket = { remoteAddress: '127.0.0.1' };
    await eventsRoute.handler(req, res);
    return res;
  };
  const catalogOf = (res) => {
    const frames = res.chunks.join('').split('\n\n').map((part) => {
      const data = part.split('\n').find((line) => line.startsWith('data: '));
      if (!data) return null;
      try { return JSON.parse(data.slice(6)); } catch { return null; }
    }).filter((frame) => frame && frame.type === 'catalog');
    return frames.at(-1)?.value;
  };

  const sse = await openEvents({ accept: 'text/event-stream' });
  assert.equal(sse.status, 200);
  assert.equal(sse.headersOut['Content-Type'], 'text/event-stream; charset=utf-8');
  assert.ok(sse.chunks.join('').includes('retry: 1500'));
  await sleep(20);
  assert.equal(catalogOf(sse).sessions.length, 2);

  // 标题事件：在场会话原地换标题，连续事件合并后推送，不重新拉目录也可生效。
  observedTitles.set('session-aaaabbbb-cccc-dddd-000011112222', '修复登录问题 · 新标题');
  emit('session/event', { id: 'session-aaaabbbb-cccc-dddd-000011112222' }, { type: 'session/title', data: { title: '修复登录问题 · 新标题' } });
  await sleep(80);
  assert.equal(catalogOf(sse).sessions[0].title, '修复登录问题 · 新标题');

  // 已归档会话的标题事件忽略，不推送。
  const framesBefore = sse.chunks.join('').split('event: catalog').length;
  emit('session/event', { id: 'session-archived' }, { type: 'session/title', data: { title: '不该出现' } });
  await sleep(120);
  assert.equal(sse.chunks.join('').split('event: catalog').length, framesBefore);
  assert.equal(catalogOf(sse).sessions.some((s) => s.sessionId === 'session-archived'), false);

  // 归档 → 从候选消失；恢复归档 → 带最新标题重新出现。
  registry = { archivedSessionIds: ['session-archived', 'session-aaaabbbb-cccc-dddd-000011112222'] };
  emit('workspace/session-archived', {});
  await sleep(110);
  assert.deepEqual(catalogOf(sse).sessions.map((s) => s.sessionId), ['session-99998888-7777-6666-555544443333']);

  registry = { archivedSessionIds: ['session-archived'] };
  emit('workspace/session-unarchiving', {});
  await sleep(110);
  assert.deepEqual(catalogOf(sse).sessions.map((s) => s.sessionId), [
    'session-aaaabbbb-cccc-dddd-000011112222',
    'session-99998888-7777-6666-555544443333',
  ]);
  assert.equal(catalogOf(sse).sessions[0].title, '修复登录问题 · 新标题');

  // 新会话先有标题事件、后进目录：补一次刷新，仍不带归档会话。
  rows.push({ header: { id: 'session-new', cwd: '/w/gamma', title: '' } });
  observedTitles.set('session-new', '新开会话');
  emit('session/event', { id: 'session-new' }, { type: 'session/title', data: { title: '新开会话' } });
  await sleep(140);
  assert.ok(catalogOf(sse).sessions.some((s) => s.sessionId === 'session-new' && s.title === '新开会话'));

  // 注册表暂不可用：status 与推送都不暴露任何旧候选。
  registry = null;
  const empty = await getStatus();
  assert.deepEqual(empty.body.value.sessions, []);
  assert.deepEqual(empty.body.value.workspaces, []);
  emit('workspace/session-deleted', {});
  await sleep(110);
  assert.deepEqual(catalogOf(sse).sessions, []);

  // 跨站订阅拒绝。
  const blocked = await openEvents({ 'sec-fetch-site': 'cross-site' });
  assert.equal(blocked.status, 403);

  // 清理 SSE 连接与心跳，避免测试进程残留。
  sse.emit('close');
  sse.end();
  for (const dispose of cleanups) { try { dispose(); } catch { /* noop */ } }
});

test('设置页会话展示：有标题用标题 + 目录名·末尾8位，无标题用目录名·短ID，已归档登记仍可取消', () => {
  const { src, render, exported } = SETTINGS;
  const idTitle = 'session-07d59b50-ff1a-4f64-8896-343178002b79';
  const idPlain = 'session-11112222-3333-4444-5555-666677778888';
  const idGone = 'session-deadbeef-0000-0000-0000-00000000abcd';
  const longTitle = '这是一条特别特别长、长到会把胶囊或下拉撑破的会话标题';
  const sessions = [
    { sessionId: idTitle, title: longTitle, cwd: '/work/alpha' },
    { sessionId: idPlain, title: '', cwd: '/work/beta/' },
  ];
  const workspaces = [{ cwd: '/work/alpha' }, { cwd: '/work/beta' }];
  const cfgAll = { ...DEFAULTS, enabled: true, scope: 'session', sessions: { [idTitle]: {}, [idPlain]: {}, [idGone]: {} } };
  const tree = render({ 0: { status: 'ready' }, 1: cfgAll, 2: sessions, 3: workspaces, 13: 'basic' });
  const chips = findNodes(tree, (n) => n.props && n.type === 'button' && n.props.className === 'dpc-chip');
  const chipOf = (id) => chips.find((n) => String(n.props.title || '').includes(id));
  const titled = chipOf(idTitle);
  const plain = chipOf(idPlain);
  const gone = chipOf(idGone);
  assert.ok(titled && plain && gone, '三条已登记会话都渲染为胶囊');
  const titledText = textOf(titled);
  assert.ok(titledText.includes(longTitle + '\n'), '有标题显示完整标题，由样式负责省略');
  assert.ok(titledText.includes('alpha · 78002b79\n'), '标题下方补目录名与末尾 8 位');
  assert.equal(titled.props.title, `${longTitle} · /work/alpha · ${idTitle}`, '悬停可看完整标题、目录与 ID');
  const plainText = textOf(plain);
  assert.ok(plainText.includes('beta · 77778888\n'));
  assert.equal(plainText.includes('beta · 77778888\nbeta · 77778888'), false, '无标题时回退只显示一次');
  const goneText = textOf(gone);
  assert.ok(goneText.includes('0000abcd\n'));
  assert.equal(goneText.includes('session-deadbeef'), false, '不在界面露出长会话 ID');
  assert.equal(gone.props.title, idGone, '已归档会话仍可凭悬停完整 ID 辨认并点击 × 取消登记');
  assert.ok(src.includes('function shortSessionId(sessionId)'));
  assert.ok(src.includes("return text.length > 12 ? text.slice(-8) : text;"));
  assert.ok(src.includes('function sessionWorkspaceLabel(cwd)'));
  assert.equal(src.includes('function sessionName('), false);
  assert.ok(src.includes('styles.sessionChipTitle') && src.includes("textOverflow: 'ellipsis'"));

  // 下拉候选：未登记的无标题会话用同一个回退；有标题的候选带第二行元信息。
  const cfgTitleOnly = { ...DEFAULTS, enabled: true, scope: 'session', sessions: { [idTitle]: {} } };
  const open = render({ 0: { status: 'ready' }, 1: cfgTitleOnly, 2: sessions, 3: workspaces, 13: 'basic', 15: '', 16: true });
  const options = findNodes(open, (n) => n.props && n.props.role === 'option');
  assert.equal(options.length, 1);
  assert.ok(textOf(options[0]).includes('beta · 77778888\n'));
  assert.equal(textOf(options[0]).includes('beta · 77778888\nbeta · 77778888'), false);
  const cfgPlainOnly = { ...DEFAULTS, enabled: true, scope: 'session', sessions: { [idPlain]: {} } };
  const open2 = render({ 0: { status: 'ready' }, 1: cfgPlainOnly, 2: sessions, 3: workspaces, 13: 'basic', 15: '', 16: true });
  const opt2 = findNodes(open2, (n) => n.props && n.props.role === 'option');
  assert.equal(opt2.length, 1);
  const opt2Text = textOf(opt2[0]);
  assert.ok(opt2Text.includes(longTitle + '\n'));
  assert.ok(opt2Text.includes('alpha · 78002b79\n'));
  assert.equal(opt2[0].props.title, `${longTitle} · /work/alpha · ${idTitle}`);

  // 实时目录：只合并 sessions / workspaces，不调 applyValue / setCfg，不动未保存草稿与已登记键。
  assert.equal(exported.EVENTS_PATH, '/api/dsh-proactive-chat/events');
  assert.ok(src.includes('new EventSource(EVENTS_PATH)'));
  const mergeBlock = src.slice(src.indexOf('const onCatalog ='), src.indexOf("source.addEventListener('catalog'"));
  assert.ok(mergeBlock.includes('setSessions(nextSessions)'));
  assert.ok(mergeBlock.includes('setWorkspaces('));
  assert.equal(/setCfg|applyValue|setSavedSnap|setQuery\(|setPickerOpen/.test(mergeBlock), false);
  assert.ok(src.includes("source.removeEventListener('catalog', onCatalog)") && src.includes('source.close()'));
});

/* ── 按目标反馈与配额 / 候选顺延 / 跳过原因面板 ─────────────────────── */
const {
  targetOf, bumpTargetSent, recordSkip, clearDeferred, targetLimit,
  rankCandidates, applyTargetFeedback, skipPanel,
} = await import('../lib/targets.js');

test('按目标统计与配额：单会话独立计数，超限只跳过该会话且原因码可回放', () => {
  resetState();
  const s = readState();
  const cfg = { ...DEFAULTS, enabled: true, minIdleMs: 0, maxPerDay: 10, maxPerTargetPerDay: 2, quietHours: '' };
  const now = Date.now();
  assert.equal(targetLimit(cfg, s, 's1', now), '');

  bumpTargetSent(s, 's1', now);
  assert.equal(targetOf(s, 's1').dayCount, 1);
  assert.equal(targetOf(s, 's2').dayCount, 0);
  assert.equal(targetLimit(cfg, s, 's1', now + 1000), '');

  bumpTargetSent(s, 's1', now + 2000);
  s.lastFireAt = now;
  assert.equal(targetLimit(cfg, s, 's1', now + 3000), 'target-daily-cap');
  assert.equal(targetLimit(cfg, s, 's2', now + 3000), '', '另一个会话不受影响');

  // 静默 / 全局配额 / 空闲优先于目标级限制
  assert.equal(targetLimit({ ...cfg, quietHours: '00:00-23:59' }, s, 's2', now), 'quiet');
  assert.equal(targetLimit({ ...cfg, maxPerDay: 2 }, { ...s, dayCount: 2 }, 's2', now), 'daily-cap');
  assert.equal(targetLimit({ ...cfg, minIdleMs: 60000 }, s, 's2', now), 'idle');

  recordSkip(s, 's1', 'target-daily-cap', now + 3000);
  recordSkip(s, 's1', 'target-daily-cap', now + 4000);
  writeState(s);
  const reloaded = readState();
  assert.equal(targetOf(reloaded, 's1').dayCount, 2, 'byTarget 落盘可回放');
  const panel = skipPanel(reloaded, now + 4000);
  assert.equal(panel.deferred.length, 1);
  assert.equal(panel.deferred[0].sessionId, 's1');
  assert.equal(panel.deferred[0].count, 2);
  assert.equal(panel.deferred[0].reason, 'target-daily-cap');
  assert.equal(panel.recent.length, 2);
  assert.equal(panel.byTarget.find((x) => x.sessionId === 's1').dayCount, 2);

  clearDeferred(reloaded, 's1');
  assert.equal(skipPanel(reloaded).deferred.length, 0);
});

test('候选顺延与反馈面板：顺延目标优先，按目标冷却/提频互不牵连', () => {
  resetState();
  const s = readState();
  const now = Date.now();
  const cfg = { ...DEFAULTS, enabled: true, intervalMs: 30 * 60_000, minIdleMs: 0 };
  const fb = feedbackConfig(cfg);

  recordSkip(s, 's2', 'agent-busy', now - 1000);
  s.lastFireBySession = { s1: now - 60000, s2: now - 600000, s3: now - 600000 };
  const ranked = rankCandidates([{ sessionId: 's1' }, { sessionId: 's2' }, { sessionId: 's3' }], s, now);
  assert.deepEqual(ranked.map((x) => x.sessionId), ['s2', 's3', 's1'], '顺延的 s2 排最前，其余按最久未触发');

  // s1 连续无回复只冷却 s1
  applyTargetFeedback(s, 's1', 'no-reply', fb, cfg, now);
  applyTargetFeedback(s, 's1', 'no-reply', fb, cfg, now + 1000);
  const r = applyTargetFeedback(s, 's1', 'no-reply', fb, cfg, now + 2000);
  assert.equal(r.cooling, true);
  assert.equal(targetLimit(cfg, s, 's1', now + 3000), 'target-cooldown');
  assert.equal(targetLimit(cfg, s, 's2', now + 3000), '');
  assert.ok(effectiveInterval(cfg, s, now + 3000, 's1') > effectiveInterval(cfg, s, now + 3000, 's2'));

  // 解除冷却后 s2 连续回复只提频 s2
  s.byTarget.s1.cooldownUntil = 0;
  applyTargetFeedback(s, 's2', 'reply', fb, cfg, now + 4000);
  const warm = applyTargetFeedback(s, 's2', 'reply', fb, cfg, now + 5000);
  assert.equal(warm.warming, true);
  assert.equal(skipPanel(s, now + 5000).byTarget.find((x) => x.sessionId === 's2').status, 'warming');
  assert.ok(effectiveInterval(cfg, s, now + 5000, 's2') < effectiveInterval(cfg, s, now + 5000, 's1'));
  assert.ok(feedbackSummary(s, cfg, now + 5000).byTarget.some((x) => x.sessionId === 's2'));
});

test('tick 遍历全候选：受限目标记录跳过原因，顺延目标下一轮优先', async () => {
  resetState();
  const wxDir = path.join(TMP, 'integrations', 'dsh-weixin');
  fs.mkdirSync(wxDir, { recursive: true });
  fs.writeFileSync(path.join(wxDir, 'config.json'), JSON.stringify({ accounts: [{ botId: 'bot-1' }] }));
  fs.mkdirSync(path.join(wxDir, 'accounts', 'bot-1'), { recursive: true });
  fs.writeFileSync(path.join(wxDir, 'accounts', 'bot-1', 'state.json'),
    JSON.stringify({ sessions: { 'p2p:u1': 's1', 'p2p:u2': 's2' } }));
  const eventsA = [], eventsB = [];
  const agents = {
    get: (sid) => ({
      status: 'idle', model: 'm',
      session: { events: sid === 's1' ? eventsA : eventsB, get seq() { return (sid === 's1' ? eventsA : eventsB).length; } },
      whenIdle: async () => {},
      followup(msg) {
        const evs = sid === 's1' ? eventsA : eventsB;
        evs.push({ seq: evs.length + 1, type: 'user/message', data: { message: { content: [{ type: 'text', text: msg.content[0].text }] } } });
        evs.push({ seq: evs.length + 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '老大，这条是 s1/s2 的主动问候，今天怎么样？' }] } } });
        evs.push({ seq: evs.length + 1, type: 'turn/end', data: { reason: 'stop' } });
      },
    }),
  };
  const sent = [];
  const im = { listBots: async () => [{ botId: 'bot-1', channel: 'weixin' }], send: async (bot, draft, text) => { sent.push({ draft, text }); return { id: 'ok' }; } };
  const catalog = {
    list: async () => [
      { sessionId: 's1', cwd: '/w', title: 'A', userId: 'u1', updatedAt: 100 },
      { sessionId: 's2', cwd: '/w', title: 'B', userId: 'u2', updatedAt: 90 },
    ],
  };
  const cfg = { ...DEFAULTS, ...FAST, enabled: true, scope: 'global', activeHours: '', quietHours: '', minIdleMs: 0, maxPerDay: 10, maxPerTargetPerDay: 1 };
  const { engine } = mount(cfg, { agents, im, sessionRegistry: catalog, sessions: catalog });
  engine.stop();

  const first = await engine.tick();
  assert.ok(first.ok > 0, '首轮触发一个目标');
  const firedSid = first.session || (sent[0]?.draft?.route?.toUserId === 'u1' ? 's1' : 's2');
  assert.equal(Object.keys(engine.getState().byTarget).length, 1);
  assert.equal(skipPanel(engine.getState()).recent.length, 0);

  // 第二轮：已触发目标达到单会话上限被跳过，另一个目标成功，且顺延队列清掉它
  const second = await engine.tick();
  assert.ok(second.ok > 0, '另一个候选不受影响');
  assert.equal(sent.length, first.ok + second.ok);
  const panel = skipPanel(engine.getState());
  assert.ok(panel.recent.some((x) => x.reason === 'target-daily-cap'), '记录跳过原因');
  assert.ok(panel.deferred.some((x) => x.sessionId === firedSid && x.reason === 'target-daily-cap'));

  // 第三轮：两个目标都达上限，全部跳过并保留原因
  const third = await engine.tick();
  assert.equal(third.skipped, 'all-limited');
  assert.equal(sent.length, first.ok + second.ok, '未新增投递');
  assert.equal(skipPanel(engine.getState()).deferred.length, 2);
});

test('设置页运行页展示跳过原因面板与单会话配额输入', () => {
  const { render, src } = SETTINGS;
  const base = draftOf({ ...DEFAULTS, enabled: true, maxPerTargetPerDay: 3 });
  const loaded = { 0: { status: 'ready' }, 1: base, 4: true, 18: JSON.stringify(base), 13: 'timing' };
  const inputs = findNodes(render(loaded), (n) => n.type === 'input' && n.props && n.props['aria-label'] === '单会话每天最多（次）');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].props.value, 3);
  assert.equal(inputs[0].props.min, 0);
  assert.equal(inputs[0].props.max, 20);

  const runtimeLoaded = {
    0: { status: 'ready' }, 1: base, 4: true, 18: JSON.stringify(base), 13: 'runtime',
    19: {
      recent: [{ at: '2026-12-29T10:00:00Z', sessionId: 'abcdef123456', reason: 'target-daily-cap' }],
      deferred: [{ sessionId: 'abcdef123456', at: 1000, reason: 'target-daily-cap', count: 2 }],
      byTarget: [{ sessionId: 'abcdef123456', status: 'cooling', dayCount: 2, consecutiveMisses: 3 }],
    },
    2: [{ sessionId: 'abcdef123456', title: '常联系的人', cwd: '/w/chat' }],
  };
  const text = textOf(render(runtimeLoaded));
  assert.ok(text.includes('跳过原因与候选顺延'));
  assert.ok(text.includes('该会话今日配额已满'));
  assert.ok(text.includes('顺延中的候选'));
  assert.ok(text.includes('按会话反馈'));
  assert.ok(src.includes('function skipLabelKey(reason)'));
  assert.ok(text.includes('常联系的人'), '用可读会话名而不是 ID');
  assert.equal(text.includes('123456'), false, '诊断列表不露出 sessionId');
  assert.ok(text.includes('顺延 2 次'), '展示顺延次数');
  const tree = render(runtimeLoaded);
  const logBoxes = findNodes(tree, (n) => n.props && n.props.style && n.props.style.maxHeight === '300px' && n.props.style.overflowY === 'auto');
  assert.equal(logBoxes.length, 1, '三块列表合并在一个日志框里');
  const boxText = textOf(logBoxes[0]);
  assert.ok(boxText.includes('最近跳过') && boxText.includes('顺延中的候选') && boxText.includes('按会话反馈'), '三段都在同一个框里');
  const logLines = findNodes(logBoxes[0], (n) => n.props && n.props.style && n.props.style.flexWrap === 'wrap' && n.props.style.padding === '2px 0');
  assert.ok(logLines.length >= 3, '每条记录是框内普通一行');
  assert.equal(logLines[0].props.style.border, undefined, '行不带独立边框');
  const clear = findNodes(render(runtimeLoaded), (n) => n.type === 'button' && n.props && n.props['aria-label'] === '清空记录');
  assert.equal(clear.length, 1, '运行页提供清空记录按钮');
  assert.equal(clear[0].props.disabled, false);
  const emptyClear = findNodes(render({ ...runtimeLoaded, 19: { recent: [], deferred: [], byTarget: [] } }),
    (n) => n.type === 'button' && n.props && n.props['aria-label'] === '清空记录')[0];
  assert.equal(emptyClear.props.disabled, true, '无记录时清空按钮禁用');
  assert.ok(src.includes("action: 'clearSkip'"), '清空走独立 mutate 动作');
});

test('清空跳过记录只清 skipLog/deferred，不动配额与反馈', async () => {
  resetState();
  const now = Date.now();
  const s = readState();
  s.skipLog = [{ at: now, sessionId: 's1', reason: 'target-daily-cap' }];
  s.deferred = [{ sessionId: 's1', at: now, reason: 'target-daily-cap', count: 2 }];
  s.byTarget = { s1: { dayCount: 2, dayKey: localDayKey(new Date(now)), consecutiveMisses: 3, cooldownUntil: now + 60000 } };
  writeState(s);
  const routes = [];
  mount({}, { webServer: { register(route) { routes.push(route); return () => {}; } } });
  const route = routes.find((r) => String(r.path).endsWith('/mutate'));
  const req = Readable.from([Buffer.from(JSON.stringify({ action: 'clearSkip' }))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', host: '127.0.0.1:1234' };
  req.socket = { remoteAddress: '127.0.0.1' };
  let status = 0;
  let body = null;
  const res = { writeHead(s) { status = s; }, end(b) { body = JSON.parse(String(b)); } };
  await route.handler(req, res);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.value.recent.length, 0);
  assert.equal(body.value.deferred.length, 0);
  const after = readState();
  assert.equal(after.skipLog.length, 0);
  assert.equal(Object.keys(after.deferred).length, 0);
  assert.equal(after.byTarget.s1.dayCount, 2, '今日配额不动');
  assert.equal(after.byTarget.s1.consecutiveMisses, 3, '连续未回复反馈不动');
});

test('审查回归：重启保留按目标统计/顺延/跳过日志，目标冷却不牵连全局', async () => {
  resetState();
  const now = Date.now();
  const s = readState();
  s.byTarget = { s1: { dayKey: localDayKey(), dayCount: 2, consecutiveMisses: 1, cooldownUntil: 0, warmUntil: 0, lastFireAt: now - 1000 } };
  s.deferred = { s2: { at: now - 5000, reason: 'agent-busy', count: 1 } };
  s.skipLog = [{ at: now - 5000, sessionId: 's2', reason: 'agent-busy' }];
  writeState(s);

  const { engine } = mount({ enabled: true }, {});
  engine.start();
  try {
    const live = engine.getState();
    assert.equal(live.byTarget.s1.dayCount, 2, '重启后目标统计不丢');
    assert.equal(live.deferred.s2.reason, 'agent-busy', '重启后顺延队列不丢');
    assert.equal(live.skipLog.length, 1, '重启后跳过日志不丢');
  } finally {
    engine.stop();
  }

  // s1 连续 3 次未回复只冷却 s1，s2 穿插回复使全局 misses 归零，不打开全局冷却
  resetState();
  const f = readState();
  const cfg = { ...DEFAULTS, enabled: true, coolAfterMisses: 3, coolMs: 3600_000, replyWindowMs: 1000 };
  const fb = feedbackConfig(cfg);
  const events = [];
  const lookup = async (sid) => (sid === 's2' ? events : []);
  const pending = [
    { pendingId: 'p1', sessionId: 's1', at: now - 150000 },
    { pendingId: 'p2', sessionId: 's2', at: now - 130000 },
    { pendingId: 'p3', sessionId: 's1', at: now - 110000 },
    { pendingId: 'p4', sessionId: 's1', at: now - 90000 },
  ];
  await resolvePending(f, lookup, cfg, now - 6000);
  f.pending = pending;
  events.push({ seq: 1, type: 'user/message', time: now - 125000, data: { id: 'x', source: { kind: 'user' }, content: [{ type: 'text', text: '嗯' }] } });
  const outcome = await resolvePending(f, lookup, cfg, now);
  assert.equal(f.cooldownUntil, 0, '目标级冷却不打开全局冷却');
  assert.ok(f.byTarget.s1.cooldownUntil > now, 's1 仍处于目标级冷却');
  assert.equal(targetLimit(cfg, f, 's1', now), 'target-cooldown');
  assert.equal(targetLimit(cfg, f, 's2', now), '', 's2 不受 s1 目标级冷却牵连');
  assert.ok(outcome.resolved.some((r) => r.status === 'target-cooldown'));
  assert.equal(feedbackSummary(f, cfg, now).targetCooling, true);

  // 手动解除冷却同时清掉目标级冷却
  const { engine: e2 } = mount(cfg, {});
  e2.start();
  Object.assign(e2.getState(), { byTarget: { s1: f.byTarget.s1 }, cooldownUntil: now + 60000, warmUntil: now + 60000 });
  const fbAfter = e2.clearCooldown();
  assert.equal(e2.getState().byTarget.s1.cooldownUntil, 0, '解除冷却清掉目标级冷却');
  assert.equal(fbAfter.targetCooling, false);
  e2.stop();
});

test('审查回归：顺延首次入队时间稳定、表单保存字段齐全、文案同源', () => {
  const { render, src } = SETTINGS;
  const s = readState();
  const now = Date.now();
  recordSkip(s, 's1', 'agent-busy', now - 5000);
  recordSkip(s, 's1', 'agent-busy', now - 1000);
  assert.equal(s.deferred.s1.at, now - 5000, '重复受限不刷新首次入队时间');
  assert.equal(s.deferred.s1.count, 2);

  assert.ok(/maxPerTargetPerDay:\s*Number\(cfg\.maxPerTargetPerDay\)/.test(src), '保存补丁包含单会话上限');
  assert.ok(src.includes('fbTargetCoolActive') && src.includes('fbMisses'), '目标级冷却与连续未回复文案同源');
  assert.ok(!/t\('fbPending'\)\s*\+\s*'\s*'\s*\+\s*s\.consecutiveMisses/.test(src));

  const base = { 0: { status: 'ready' }, 1: draftOf({ ...DEFAULTS, enabled: true }), 4: true,
    18: JSON.stringify(draftOf({ ...DEFAULTS, enabled: true })),
    8: { status: 'normal', targetCooling: true, coolAfterMisses: 3, consecutiveMisses: 0, pendingCount: 0, byTarget: [] },
    19: { byTarget: [{ sessionId: 'abcdef123456', status: 'cooling', dayCount: 1, consecutiveMisses: 3 }] },
  };
  const text = textOf(render({ ...base, 13: 'runtime' }));
  assert.ok(text.includes('连续未回复 3'), '目标行用连续未回复而非待判定');
  const clearBtns = findNodes(render({ ...base, 13: 'timing' }), (n) => n.type === 'button'
    && (n.children || []).includes('立即解除冷却'));
  assert.equal(clearBtns.length, 1, '目标级冷却可手动解除');
});

test('复验回归：覆盖层限流生效、热聊目标提权且不受最小空闲误拒', async () => {
  const { rankCandidates, targetLimit } = await import('../lib/targets.js');
  const now = Date.now();
  const st = {
    lastFireAt: now - 60_000,
    lastFireBySession: { s1: now - 60_000, s2: now - 10 * 60_000 },
    byTarget: { s2: { warmUntil: now + 10 * 60_000 } },
  };
  const ranked = rankCandidates([{ sessionId: 's1' }, { sessionId: 's2' }], st, now);
  assert.equal(ranked[0].sessionId, 's2', '热聊目标在非顺延组优先');
  const cfg = { ...DEFAULTS, enabled: true, intervalMs: 30 * 60_000, minIdleMs: 5 * 60_000, warmFactor: 0.7 };
  assert.equal(targetLimit(cfg, st, 's2', now), '', '热聊目标按较小的最小空闲判定，不被长冷却间隔误拒');
  assert.equal(targetLimit(cfg, st, 's1', now), 'idle', '普通目标仍遵守最小空闲');

  resetState();
  const cfgOverride = { ...DEFAULTS, enabled: true, quietHours: '00:00-23:59' };
  assert.equal(targetLimit(cfgOverride, {}, 's-ws', now), 'quiet', '覆盖层静默时段生效');
  const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf-8');
  assert.ok(/'maxPerDay',\s*'quietHours',\s*'minIdleMs'/.test(indexSrc), 'limitConfigOf 转发覆盖层全局限流字段');
});

test('场景化：活跃时段、对方在聊、待回复与沉默选择', async () => {
  const { buildProactivePrompt, occasionGate, recentUserMessage, DECLINE_RE, PROACTIVE_TONE } =
    await import('../lib/occasion.js');
  const cfg = { ...DEFAULTS, sceneAware: true, activeHours: '11:00-13:00,17:30-22:00' };
  const noon = new Date(2026, 11, 29, 12, 10).getTime();
  const lateNight = new Date(2026, 11, 29, 23, 10).getTime();

  assert.equal(occasionGate(cfg, {}, 's1', null, lateNight).code, 'outside-active-hours');
  assert.equal(occasionGate(cfg, {}, 's1', null, noon).ok, true, '活跃时段允许');
  assert.equal(occasionGate(cfg, { pending: [{ sessionId: 's1' }] }, 's1', null, noon).code, 'awaiting-reply');
  assert.equal(occasionGate(cfg, {}, 's1', { text: '在', at: noon - 60_000 }, noon).code, 'user-active');
  assert.equal(occasionGate({ ...cfg, sceneAware: false }, {}, 's1', null, lateNight).ok, true, '关闭场景化后不按时段拦');
  assert.equal(occasionGate(cfg, {}, 's1', null, noon, { force: true }).code, 'manual', '手动触发可绕过时段');

  const events = [
    { seq: 1, type: 'user/message', time: noon - 3600_000, data: { content: [{ type: 'text', text: '上次那个方案我改好了' }] } },
    { seq: 2, type: 'user/message', time: noon - 3000_000, data: { content: [{ type: 'text', text: buildProactivePrompt(PROACTIVE_TONE) }], source: { kind: 'proactive' } } },
  ];
  assert.equal(recentUserMessage(events).text, '上次那个方案我改好了', '注入的主动提示不算真人发言');
  assert.equal(recentUserMessage([
    { seq: 9, type: 'user/message', time: new Date(noon - 30_000).toISOString(), data: { content: [{ type: 'text', text: '刚出门' }] } },
  ]).at, noon - 30_000, '字符串时间戳也能解析');

  const prompt = buildProactivePrompt(PROACTIVE_TONE, {
    date: new Date(noon), label: '12:10', scene: 'follow-up', recentUser: recentUserMessage(events), pendingForTarget: 0,
  });
  assert.ok(!prompt.includes('主动找老大聊天') && !prompt.includes('PPT 写好了没'), '去掉元指令与写死范例');
  assert.ok(prompt.includes('上次那个方案我改好了') && prompt.includes('12:10'), '给真实上下文与时间');
  assert.ok(prompt.includes('不发送'), '允许模型判断没话可说就沉默');
  assert.equal(DECLINE_RE.test('不发送。'), true);
  assert.equal(DECLINE_RE.test('不发送，今天太累了'), true, '带理由的沉默也不外发');
  assert.equal(DECLINE_RE.test('不发这个，帮我查一下'), false);

  const idx = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf-8');
  assert.ok(idx.includes("source: { kind: 'proactive' }") && idx.includes("'scene-decline'"), '引擎标记注入并尊重沉默决定');
  assert.ok(idx.includes("Math.random() * 2 - 1) * jitter"), '轮询按 intervalJitter 随机浮动');
  assert.equal(validatePatch({ activeHours: '25:00-26:00' }, DEFAULTS).ok, false, '非法活跃时段被拒');
  assert.equal(validatePatch({ activeHours: '11:00-13:00,17:30-22:00', sceneAware: true }, DEFAULTS).ok, true);
});

test('设置页场景开关与活跃时段：草稿、校验与保存补丁同源', () => {
  const { render, src } = SETTINGS;
  const base = render({ 0: { status: 'ready' }, 1: draftOf({ ...DEFAULTS, enabled: true }), 13: 'timing' });
  const body = textOf(base);
  assert.ok(body.includes('按场景决定是否开口') && body.includes('适合主动的时段'), '节奏页展示场景开关与时段');
  const bad = render({ 0: { status: 'ready' }, 1: draftOf({ ...DEFAULTS, enabled: true, activeHours: '99:00-99:01' }), 13: 'timing' });
  assert.ok(findNodes(bad, (n) => n.type === 'button' && n.props?.disabled === true).length > 0, '非法时段禁用保存');
  assert.ok(src.includes('sceneAware: cfg.sceneAware !== false') && src.includes('activeHours: typeof cfg.activeHours'), '保存补丁带场景配置');
  const timing = textOf(render({ 0: { status: 'ready' }, 1: draftOf({ ...DEFAULTS, enabled: true }), 13: 'timing' }));
  assert.ok(timing.includes('下一次开口') && timing.includes('实际随机区间') && timing.includes('参考近几条对话') && timing.includes('连续未回复上限'), '节奏页展示下次触发、随机区间与上下文/未回复限额');
  const delivery = textOf(render({ 0: { status: 'ready' }, 1: draftOf({ ...DEFAULTS, enabled: true }), 13: 'delivery' }));
  assert.ok(delivery.includes('单轮气泡预算'), '投递页展示插件自有气泡预算');
  const legacy = { ...DEFAULTS, enabled: true };
  for (const k of ['intervalJitter', 'maxUnanswered', 'contextMessages', 'maxBubblesPerRound']) delete legacy[k];
  const fnBlock = src.match(/function normalizeDraftConfig\(config\) \{[\s\S]*?\n    \}/);
  assert.ok(fnBlock, 'normalizeDraftConfig found');
  const fdBlock = src.match(/const FIELD_DEFAULTS = Object\.freeze\(\{[\s\S]*?\}\);/);
  assert.ok(fdBlock, 'FIELD_DEFAULTS found');
  const clientFieldDefaults = vm.runInNewContext('(' + fdBlock[0].replace(/^const FIELD_DEFAULTS = /, '').replace(/;\s*$/, '') + ')');
  const norm = vm.runInNewContext('(' + fnBlock[0] + ')', { msToMin: (ms) => ms / 60000, FIELD_DEFAULTS: clientFieldDefaults });
  const normalized = norm(legacy);
  assert.equal(normalized.intervalJitter, 0.25);
  assert.equal(normalized.maxUnanswered, 3);
  assert.equal(normalized.contextMessages, 6);
  assert.equal(normalized.maxBubblesPerRound, DEFAULTS.maxBubblesPerRound);
  assert.deepEqual({ ...clientFieldDefaults }, {
    intervalJitter: DEFAULTS.intervalJitter,
    maxUnanswered: DEFAULTS.maxUnanswered,
    contextMessages: DEFAULTS.contextMessages,
    maxBubblesPerRound: DEFAULTS.maxBubblesPerRound,
  }, '设置页新增字段默认与后端 DEFAULTS 同源');
  const statusOf = (tree) => findNodes(tree, (n) => n.type === 'span' && n.props && n.props.role === 'status')[0].children.join('');
  const normalizedDraft = draftOf(normalized);
  assert.equal(statusOf(render({ 0: { status: 'ready' }, 1: normalizedDraft, 18: JSON.stringify(normalizedDraft), 13: 'timing' })), '所有改动已保存', '旧配置补默认值后草稿合法');
});

test('多轮真实上下文与未回复次数：注入提示词且达到上限就跳过', () => {
  const now = new Date('2026-12-29T12:00:00+08:00').getTime();
  const sid = 'sess-ctx';
  const msg = (type, minutesAgo, text, source) => ({
    type, time: new Date(now - minutesAgo * 60_000).toISOString(),
    data: { source: source || {}, content: [{ type: 'text', text }] },
  });
  const events = [
    msg('user/message', 40, '昨天那个方案我改好了'),
    msg('assistant/message', 38, '改完啦？要不要一起过一遍'),
    msg('user/message', 20, '等下我先看两眼'),
    msg('assistant/message', 19, '不发送'),
  ];
  const ctx = recentContext(events, { limit: 6 });
  assert.equal(ctx.length, 3, '过滤沉默与注入标记，保留真人及自己的主动消息');
  assert.deepEqual(ctx.map((m) => m.role), ['user', 'bot', 'user']);
  const state = {
    events: [
      { type: 'send', sessionId: sid, at: now - 90 * 60_000, ok: 2 },
      { type: 'send', sessionId: sid, at: now - 60 * 60_000, ok: 1 },
      { type: 'send', sessionId: sid, at: now - 30 * 60_000, ok: 3 },
    ],
    lastOpenings: [{ at: new Date(now - 90 * 60_000).toISOString(), sessionId: sid, text: '昨天那个方案改好了吗' }],
  };
  assert.equal(unansweredCount(state, sid), 3);
  const gate = occasionGate({ ...DEFAULTS, maxUnanswered: 3, activeHours: '' }, state, sid, ctx[ctx.length - 1], now, { events });
  assert.equal(gate.ok, false);
  assert.equal(gate.code, 'unanswered-limit');
  const prompt = buildProactivePrompt(PROACTIVE_TONE, gate);
  assert.ok(prompt.includes('已连续 3 次主动消息没收到对方回复'), '未回复次数进提示词');
  assert.ok(prompt.includes('昨天那个方案我改好了') && prompt.includes('改完啦？要不要一起过一遍'), '多轮上下文进提示词');
  assert.ok(prompt.includes('不发送'));
  assert.equal(occasionGate({ ...DEFAULTS, maxUnanswered: 0, activeHours: '' }, state, sid, ctx[ctx.length - 1], now, { events }).ok, true, '0 表示不限制');
});

test('插件自有气泡预算：合并相邻段不丢内容、限流重试、插话停发', async () => {
  const steps = [
    { text: '诶，', pauseMs: 300 }, { text: '昨天那个方案', pauseMs: 400 },
    { text: '改完了吗？', pauseMs: 500 }, { text: '我刚看到', pauseMs: 300 },
    { text: '你发的那版。', pauseMs: 0 },
  ];
  const plan = budgetSteps(steps, 2);
  assert.equal(plan.steps.length, 2, '预算 2 条');
  assert.equal(plan.steps.map((s) => s.text).join(''), steps.map((s) => s.text).join(''), '合并后不丢内容');
  assert.equal(plan.merged, 3);
  const sent = [];
  let interrupted = false;
  const res = await deliverBudgeted(steps, 'bot-1', { kind: 'user' }, {
    maxBubbles: 2,
    send: async (b, d, text) => { sent.push(text); },
    isInterrupted: () => interrupted,
    sleep: () => {},
    retryDelayMs: 1,
  });
  assert.equal(sent.length, 2);
  assert.equal(res.ok, 2);
  assert.equal(res.merged, 3);

  let calls = 0;
  const retry = await deliverBudgeted([{ text: 'hi', pauseMs: 0 }], 'bot-1', {}, {
    maxBubbles: 3,
    send: async () => { calls += 1; if (calls === 1) { const e = new Error('429'); e.code = 'channel-rate-limit'; throw e; } },
    sleep: () => {}, retryDelayMs: 1,
  });
  assert.equal(retry.ok, 1);
  assert.equal(calls, 2, '单条限流退避重试一次');

  const stopped = await deliverBudgeted(steps, 'bot-1', {}, {
    maxBubbles: 5,
    send: async () => { interrupted = true; },
    isInterrupted: () => interrupted,
    sleep: () => {},
  });
  assert.equal(stopped.ok, 1, '首条发出后检测到插话');
  assert.equal(stopped.results.length, 1, '余下气泡不再发');
  assert.equal(stopped.stopped, 'user-interrupted', '用户插话立即停发');
});

test('新配置范围与下次调度时间落盘可被状态接口读出', async () => {
  assert.equal(validatePatch({ intervalJitter: 0.25, maxBubblesPerRound: 3, contextMessages: 6, maxUnanswered: 3 }, DEFAULTS).ok, true);
  assert.equal(validatePatch({ intervalJitter: 0.9 }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ maxBubblesPerRound: 0 }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ contextMessages: 99 }, DEFAULTS).ok, false);
  assert.equal(validatePatch({ maxUnanswered: -1 }, DEFAULTS).ok, false);
  resetState();
  writeState({ ...readState(), nextFireAt: Date.now() + 600_000 });
  const routes = [];
  const { engine } = mount({ enabled: false }, { webServer: { register: (r) => { routes.push(r); return () => {}; } } });
  const statusRoute = routes.find((r) => String(r.path).endsWith('/status'));
  assert.ok(statusRoute, '/status 路由已注册');
  let raw = '';
  const req = Readable.from([]);
  req.method = 'GET'; req.headers = { host: '127.0.0.1:1234' }; req.socket = { remoteAddress: '127.0.0.1' };
  await statusRoute.handler(req, { writeHead() {}, end(b) { raw = String(b); } });
  const data = JSON.parse(raw).value;
  assert.ok(data.runtime.nextFireAt > Date.now(), '/status 暴露落盘的下次触发时间');
  assert.equal(data.config.intervalJitter, DEFAULTS.intervalJitter);
  assert.equal(data.config.maxBubblesPerRound, DEFAULTS.maxBubblesPerRound);
  engine.stop();
});

test('会话覆写在全局生效范围下依然独立生效，含备注名', () => {
  const raw = {
    ...DEFAULTS, enabled: true, scope: 'global', intervalMs: 1_800_000,
    sessions: { s1: { remark: '常联系的人', intervalMs: 300_000, enabled: false, activeHours: '14:00-16:00' } },
  };
  const one = resolveConfig(raw, { cwd: '/w', sessionId: 's1' });
  assert.equal(one.remark, '常联系的人');
  assert.equal(one.intervalMs, 300_000);
  assert.equal(one.enabled, false);
  assert.equal(one.activeHours, '14:00-16:00');
  assert.equal(one.match, 'session');
  const other = resolveConfig(raw, { cwd: '/w', sessionId: 's2' });
  assert.equal(other.intervalMs, 1_800_000);
  assert.equal(other.match, 'global');
});

test('设置页会话页可编辑备注与单独覆写，非法覆写阻止保存', () => {
  const { render, t } = SETTINGS;
  const cfg = draftOf({ ...DEFAULTS, enabled: true, sessions: { s1: { remark: '常联系的人', intervalMs: 300_000 } } });
  const loaded = { 0: { status: 'ready' }, 1: cfg, 4: true, 18: JSON.stringify(cfg), 13: 'session' };
  loaded[2] = [{ sessionId: 's1', cwd: '/w', title: '原会话标题' }];
  const tree = render(loaded);
  const text = textOf(tree);
  assert.ok(text.includes(t('sessionOverride')));
  assert.ok(text.includes('常联系的人'), '备注名显示在会话下拉');
  assert.ok(text.includes('5'), '单独间隔 300000ms 显示为 5 分钟');
  const bad = render({ ...loaded, 1: draftOf({ ...DEFAULTS, sessions: { s1: { remark: 'x'.repeat(41) } } }) });
  assert.ok(textOf(bad).includes(t('invalidRemark').replace('{n}', '40')), '超长备注给出校验提示');
  const save = findNodes(bad, (n) => n.type === 'button' && (n.children || []).includes(t('save')))[0];
  assert.equal(save.props.disabled, true, '非法覆写禁用保存');
});

test('会话下拉选中第二项后表单切到该会话，不会被重置回第一项', () => {
  const { render, t } = SETTINGS;
  const cfg = draftOf({ ...DEFAULTS, enabled: true, sessions: {
    s1: { remark: '第一位' },
    s2: { remark: '第二位', intervalMs: 600_000 },
  } });
  const loaded = {
    0: { status: 'ready' }, 1: cfg, 4: true, 18: JSON.stringify(cfg), 13: 'session',
    2: [{ sessionId: 's1', cwd: '/w', title: '会话一' }, { sessionId: 's2', cwd: '/w', title: '会话二' }],
  };
  const selected = render({ ...loaded, 20: 's2' });
  const select = findNodes(selected, (n) => n.type === 'select' && n.props && n.props['aria-label'] === t('chooseSession'))[0];
  assert.equal(select.props.value, 's2', '下拉保持用户选中的会话');
  const remark = findNodes(selected, (n) => n.type === 'input' && n.props && n.props['aria-label'] === t('remark'))[0];
  assert.equal(remark.props.value, '第二位', '备注名跟着选中会话切换');
  assert.equal(textOf(selected).includes('10'), true, '单独间隔跟着选中会话切换');
});

test('真人开口即时重排并推送倒计时 runtime 帧', async () => {
  resetState();
  const wxDir = path.join(TMP, 'integrations', 'dsh-weixin');
  fs.mkdirSync(wxDir, { recursive: true });
  fs.writeFileSync(path.join(wxDir, 'config.json'), JSON.stringify({ accounts: [{ botId: 'bot-1' }] }));
  fs.mkdirSync(path.join(wxDir, 'accounts', 'bot-1'), { recursive: true });
  fs.writeFileSync(path.join(wxDir, 'accounts', 'bot-1', 'state.json'),
    JSON.stringify({ sessions: { 'p2p:u1': 's1' } }));
  const routes = [];
  const catalog = { list: async () => [{ sessionId: 's1', cwd: '/w', title: 'A', userId: 'u1', updatedAt: 100 }] };
  const cfg = { ...DEFAULTS, ...FAST, enabled: true, scope: 'global', activeHours: '', quietHours: '' };
  const { engine } = mount(cfg, {
    agents: { get: () => ({ status: 'idle', model: 'm', session: { events: [], seq: 0 }, whenIdle: async () => {} }) },
    im: { listBots: async () => [{ botId: 'bot-1', channel: 'weixin' }], send: async () => ({ id: 'ok' }) },
    sessionQuery: catalog, sessions: catalog,
    webServer: { register: (r) => { routes.push(r); return () => {}; } },
  });
  const eventsRoute = routes.find((r) => String(r.path).endsWith('/events'));
  assert.ok(eventsRoute, '/events 路由已注册');
  const frames = [];
  let ended = false;
  const client = {
    write: (f) => frames.push(String(f)),
    writeHead() {}, flushHeaders() {},
    on: (ev, cb) => { if (ev === 'close') client.closeCb = cb; },
    end: () => { ended = true; },
  };
  const req = Object.assign(new EventEmitter(), { method: 'GET', headers: { host: '127.0.0.1:1234' }, socket: { remoteAddress: '127.0.0.1' } });
  await eventsRoute.handler(req, client);
  assert.equal(frames.some((f) => f.startsWith('event: catalog')), true, '连接时先推目录');
  const before = engine.getState().nextFireAt;
  assert.ok(before > 0, '启动时已排定下次触发');
  assert.equal(engine.onUserMessage('s1'), true, '真人消息触发重排');
  await new Promise((r) => setTimeout(r, 60));
  assert.notEqual(engine.getState().nextFireAt, before, '下次触发时间被重新排定');
  assert.ok(frames.some((f) => f.startsWith('event: runtime')), 'runtime 帧已推送，倒计时即时刷新');
  req.emit('close');
  assert.equal(ended, false, '客户端断开由 SSE 流自行清理');
  engine.stop();
});

test('默认配置贴合真实低压节奏：时段不撞静默、限额克制、与 README 同源', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.equal(DEFAULTS.quietHours, '20:00-09:00');
  assert.equal(DEFAULTS.enabled, true, '默认与本机当前启用状态一致');
  assert.equal(DEFAULTS.scope, 'workspace', '默认与本机当前生效范围一致');
  assert.equal(DEFAULTS.intervalMs, 40 * 60 * 1000, '默认与本机当前主动间隔一致');
  assert.equal(DEFAULTS.activeHours, '09:30-11:30,13:30-20:00');
  assert.equal(DEFAULTS.maxPerDay, 6);
  assert.equal(DEFAULTS.maxChars, 45);
  assert.equal(DEFAULTS.minChars, 10);
  assert.equal(DEFAULTS.pacePerCharMs, 60);
  assert.equal(DEFAULTS.intervalJitter, 0.25);
  assert.equal(DEFAULTS.maxUnanswered, 3);
  assert.equal(DEFAULTS.maxBubblesPerRound, 2);
  assert.equal(DEFAULTS.contextMessages, 6);
  assert.equal(DEFAULTS.enabled, true, '默认配置与本机当前配置对齐');
  // 活跃时段的每一分钟都不落在静默时段里
  const mins = (s) => s.split(',').map((r) => {
    const [a, b] = r.trim().split('-').map((x) => {
      const [h, m] = x.split(':').map(Number);
      return h * 60 + m;
    });
    return [a, b < a ? b + 1440 : b];
  });
  const activeRanges = mins(DEFAULTS.activeHours);
  const quietRanges = mins(DEFAULTS.quietHours).map(([a, b]) => (b > 1440 ? [a - 1440, b - 1440] : [a, b]));
  for (const [a, b] of activeRanges) {
    for (let m = a; m < b; m++) {
      assert.ok(!quietRanges.some(([qa, qb]) => m >= qa && m < qb), `${m} 分钟不应同时活跃又静默`);
    }
  }
  for (const token of ['`20:00-09:00`', '`09:30-11:30,13:30-20:00`', '6 轮', '45', '10', '60 毫秒', '40 分钟', '2 条']) {
    assert.ok(readme.includes(token), 'README 写明默认 ' + token);
  }
});

test('摘要页描述不写定时与默认关闭，README 不带版本信息', () => {
  const zh = JSON.parse(fs.readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  assert.ok(zh.meta.description.includes('主动找你聊天'), '摘要保留主动聊天定位');
  assert.ok(!zh.meta.description.includes('定时'), '摘要不写定时');
  assert.ok(!zh.meta.description.includes('默认关闭'), '摘要与默认开启一致');
  const en = JSON.parse(fs.readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'));
  assert.ok(!/on a timer|Off by default/i.test(en.meta.description), '英文摘要同步去定时与默认关闭');
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(!/v\d+\.\d+\.\d+/.test(readme), 'README 不写版本信息');
  assert.ok(readme.includes('一个可滚动日志框'), 'README 与跳过日志展示一致');
});
