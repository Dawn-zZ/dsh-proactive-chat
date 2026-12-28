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
  const { engine } = mount({ enabled: true, ...FAST }, { im, agents: a.agents });
  const r = await engine.fireOne(target(FAST), true);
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
  assert.equal(loading.type, 'div');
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
  const tabs = { basic: '基本', timing: '时间', delivery: '投递', runtime: '运行' };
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
    assert.equal(tabsNodes.length, 4);
    for (const t of tabsNodes) assert.equal(t.props['aria-controls'], 'dpc-pane-' + t.props.id.replace('dpc-tab-', ''));
  }
  // 停用且引擎未运行：徽标同样常驻在头部。
  const idle = render({ 0: { status: 'ready' }, 1: cfg, 4: false, 13: 'timing' });
  assert.ok(textOf(idle).includes('引擎未运行'));
  // 有未保存改动：保存可用并提示未保存。
  const dirty = render({ 0: { status: 'ready' }, 1: { ...cfg, scope: 'workspace' }, 4: true, 18: JSON.stringify(cfg), 13: 'basic' });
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
    // minChars 的合法上界 500 需要配合一个足够大的 maxChars；默认 maxChars=42 时 500 会因跨字段约束被拒。
    const ctx = key === 'minChars' ? { ...DEFAULTS, maxChars: 500, minChars: 8 } : DEFAULTS;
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
  const cross = validatePatch({ minChars: 43 }, DEFAULTS);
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
    intervalMin: ['intervalMs', 60000], minIdleMin: ['minIdleMs', 60000], maxPerDay: ['maxPerDay', 1],
    replyWindowMin: ['replyWindowMs', 60000], coolAfterMisses: ['coolAfterMisses', 1], coolMin: ['coolMs', 60000],
    warmAfterReplies: ['warmAfterReplies', 1], maxChars: ['maxChars', 1], minChars: ['minChars', 1],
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
  assert.equal(found.intervalMin.value, '30', '分钟回显来自毫秒配置，不是空值');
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
