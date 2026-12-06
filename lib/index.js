// dsh-proactive-chat / lib/index.js
// 主动对话 + 回复拆条 + 走宿主 dshIm 投递。
//  - 定时唤醒微信会话（agent.followup），注入「像真人、带情绪、追问前文」的引导。
//  - 自己抓主动 turn 的 assistant/message，按语义拆条，逐条 ctx.dshIm.send 推送到微信。
//    不依赖入站桥回传（定时唤醒的 turn 不走入站，那是「定时消息只投会话不推微信」的根因）。
//  - 出站走宿主暴露的 ctx.dshIm.send(botId,{kind,route},text)，复用宿主令牌刷新；
//    botId/用户动态发现，不硬编码。
//  - 三档作用域（全局/工作区/会话），仅显式登记的对象纳入触发，越细越优先。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { splitReply, planDelivery } from './split.js';
import { discoverWeixinUsers } from './wx.js';
import { DEFAULTS, resolveConfig, inQuietHours } from './scope.js';

const NS = 'dsh-proactive-chat';
const HOME = process.env.HOME || os.homedir();
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const STORAGE_DIR = path.join(DSH_HOME, 'storages', NS);
const STORAGE_FILE = path.join(STORAGE_DIR, 'config.json');
const WX_ROOT = path.join(DSH_HOME, 'integrations', 'dsh-weixin');
const LOG_FILE = path.join(os.tmpdir(), 'dsh-proactive-chat.log');

function log(...a) {
  const line = `[${NS}] ${new Date().toISOString()} ${a.map((x) => {
    try { return typeof x === 'string' ? x : JSON.stringify(x); } catch { return String(x); }
  }).join(' ')}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* noop */ }
  try { console.log(`[${NS}]`, ...a); } catch { /* noop */ }
}

/* ---------------- 配置持久化兜底 ---------------- */
function readStorage() {
  try { return JSON.parse(fs.readFileSync(STORAGE_FILE, 'utf-8')); } catch { return {}; }
}

/** 写一份配置兜底文件（浅合并；菜单改的值由此优先生效，因为 getRaw 里 storage 排最后）。 */
function writeStorage(patch) {
  try {
    fs.mkdirSync(STORAGE_DIR, { recursive: true });
    const cur = readStorage();
    const next = { ...cur, ...(patch || {}) };
    fs.writeFileSync(STORAGE_FILE, JSON.stringify(next, null, 2) + '\n');
    return next;
  } catch (e) {
    log('writeStorage failed', String(e?.message || e));
    throw e;
  }
}

/* ---------------- 宿主 HTTP 桥的安全防护（照人格插件写法） ---------------- */
function isLoopbackRequest(request) {
  const address = request?.socket?.remoteAddress;
  const okAddress = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address === undefined;
  if (!okAddress) return false;
  const host = request?.headers?.host;
  if (typeof host !== 'string') return true;
  try {
    const hostname = new URL(`http://${host}`).hostname;
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
  } catch { return false; }
}
function hasJsonContentType(request) {
  const header = request?.headers?.['content-type'];
  if (typeof header !== 'string') return false;
  return header.split(';')[0].trim().toLowerCase() === 'application/json';
}
function isSameOriginRequest(request) {
  if (request?.headers?.['sec-fetch-site'] === 'cross-site') return false;
  const origin = request?.headers?.origin;
  if (typeof origin !== 'string' || origin.length === 0) return true;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  const hostname = parsed.hostname;
  const okHost = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
  if (!okHost) return false;
  const host = request?.headers?.host;
  if (typeof host === 'string' && host.length > 0) {
    try { if (new URL(`http://${host}`).port !== parsed.port) return false; } catch { return false; }
  }
  return true;
}
function writeJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead?.(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end?.(body);
}
function readJsonBody(request, limit = 512 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { finish(undefined); request.destroy?.(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (chunks.length === 0) return finish({});
      try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(undefined); }
    });
    request.on('error', () => finish(undefined));
  });
}

const BRIDGE_STATUS_PATH = '/api/dsh-proactive-chat/status';
const BRIDGE_MUTATE_PATH = '/api/dsh-proactive-chat/mutate';

/* ---------------- 微信身份动态发现（不硬编码 botId） ---------------- */
function weixinBots() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(WX_ROOT, 'config.json'), 'utf-8'));
    return Array.isArray(d?.accounts) ? d.accounts : [];
  } catch { return []; }
}
function weixinBotId() {
  return weixinBots()[0]?.botId || '';
}
function weixinAccountDir() {
  const b = weixinBotId();
  return b ? path.join(WX_ROOT, 'accounts', b) : '';
}
function weixinWorkspaceCwd() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(WX_ROOT, 'workspaces.json'), 'utf-8'));
    return Object.values(d?.workspaces || {})[0] || '';
  } catch { return ''; }
}

function discoverSessions() {
  // 返回 [{sessionId, userId, cwd}]；context_token 不再需要（宿主 dshIm 自己管）。
  const cwd = weixinWorkspaceCwd();
  const dir = weixinAccountDir();
  const users = dir ? discoverWeixinUsers(dir) : [];
  let map = {};
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf-8'));
    map = st?.sessions || {};
  } catch { /* noop */ }
  return users.map((uid) => ({
    sessionId: map[`p2p:${uid}`] || '',
    userId: uid,
    cwd,
  }));
}

// 由 ctx.inject(['sessionQuery']) 填充；服务缺失时保持 null，菜单降级到微信自带会话。
let sessionQuerySvc = null;

/**
 * DSH 现有的「工作区 / 会话」目录，供设置页下拉选择。
 * 首选 sessionQuery.listSessions()（header.cwd 是真实路径、无转义歧义）；
 * 拿不到时降级到微信 state.json 里发现的会话。
 */
async function buildCatalog() {
  const out = { workspaces: [], sessions: [] };
  if (sessionQuerySvc && typeof sessionQuerySvc.listSessions === 'function') {
    try {
      const records = await sessionQuerySvc.listSessions();
      const ws = new Map();
      for (const r of records || []) {
        const h = r?.header || {};
        const sid = typeof h.id === 'string' ? h.id : '';
        const cwd = typeof h.cwd === 'string' ? h.cwd : '';
        // 过滤 DSH 内部会话（记忆反刍 / 子代理），它们不是用户能聊天的会话。
        if (/^mnemon-/.test(sid) || h.origin === 'subagent') continue;
        if (sid) out.sessions.push({ sessionId: sid, cwd, title: h.title || '', origin: h.origin || '' });
        if (cwd && !ws.has(cwd)) ws.set(cwd, { cwd });
      }
      out.workspaces = [...ws.values()];
      if (out.sessions.length) return out;
    } catch (e) { log('buildCatalog via sessionQuery failed', String(e?.message || e)); }
  }
  for (const s of discoverSessions()) {
    out.sessions.push({ sessionId: s.sessionId, cwd: s.cwd, userId: s.userId || '', title: '', origin: 'weixin' });
    if (s.cwd && !out.workspaces.some((w) => w.cwd === s.cwd)) out.workspaces.push({ cwd: s.cwd });
  }
  return out;
}

/* ---------------- 自建 UserMessage / 事件汇总（取自 msg-hub 取证） ---------------- */
function createUserMessage(input) {
  const msg = { ...input, role: 'user', id: crypto.randomUUID() };
  try { Object.freeze(msg); } catch { /* noop */ }
  return msg;
}

function sessionEvents(session, fromSeq) {
  if (!session) return [];
  try {
    if (typeof session.snapshotEvents === 'function') {
      const r = session.snapshotEvents(fromSeq);
      if (Array.isArray(r)) return r;
    }
  } catch { /* fall through */ }
  const ev = session?.events;
  if (Array.isArray(ev)) {
    return fromSeq == null ? ev : ev.filter((e) => (e?.seq ?? 0) >= fromSeq);
  }
  if (ev && typeof ev[Symbol.iterator] === 'function') {
    const arr = [...ev];
    return fromSeq == null ? arr : arr.filter((e) => (e?.seq ?? 0) >= fromSeq);
  }
  return [];
}

function summarize(events) {
  let text = '', reason = '';
  for (const e of events) {
    const t = typeof e?.type === 'string' ? e.type : e?.meta?.type;
    if (t === 'assistant/message') {
      const c = e?.data?.message?.content;
      if (Array.isArray(c)) {
        const joined = c.filter((x) => x && x.type === 'text' && typeof x.text === 'string')
          .map((x) => x.text).join('');
        if (joined !== '') text = joined; // 覆盖赋值，与现有桥一致
      }
    }
    if (t === 'turn/end') reason = e?.data?.reason || '';
  }
  return { text, reason };
}

function buildProactivePrompt(mood) {
  const base = String(mood || DEFAULTS.mood);
  return `【主动找老大聊天】现在是你想主动关心老大的时候。${base}
要求：像真人朋友拿着手机打字一样自然地开口，简短、有温度；可以带点小情绪或调侃，也可以顺着你们之前聊过的事追问一句（例如「上次说的那个 PPT 写好了没？」）。用口语，多用短句，一句话一个意思自然换行，想到什么说什么——可以带「诶」「哈哈」「等等」这类口头词，允许自己停顿或改口。不要罗列、不要客服腔、不要写成一整段书面文章、不要解释你在主动发消息。直接说你想说的话。`;
}

/* ---------------- 主动引擎 ---------------- */
function createEngine(ctx, getRaw) {
  // 这些属性已在 ctx.inject([...], cb) 回调里注入，直接读不会再抛 without inject。
  const agents = ctx.agents;
  const sessionsSvc = ctx.sessions;
  const im = ctx.dshIm;
  const state = {
    timer: null,
    busy: false,
    lastFireAt: 0,
    lastFireBySession: {},
    dayKey: '',
    dayCount: 0,
    disposed: false,
  };

  function resetDayIfNeeded() {
    const key = new Date().toISOString().slice(0, 10);
    if (state.dayKey !== key) { state.dayKey = key; state.dayCount = 0; }
  }

  function schedule() {
    if (state.disposed) return;
    clearTimeout(state.timer);
    const interval = Math.max(30_000, Number(getRaw().intervalMs) || DEFAULTS.intervalMs);
    state.timer = setTimeout(async () => {
      try { await tick(); } catch (e) { log('tick error', String(e?.message || e)); }
      finally { schedule(); }
    }, interval);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }

  function pickTargets() {
    const raw = getRaw();
    const mode = ['global', 'workspace', 'session'].includes(raw.scope) ? raw.scope : 'global';
    const candidates = discoverSessions();
    const forcedSid = raw.weixin?.sessionId;
    const picked = [];
    for (const c of candidates) {
      if (forcedSid && c.sessionId !== forcedSid) continue;
      if (mode === 'workspace' && !Object.prototype.hasOwnProperty.call(raw.workspaces || {}, c.cwd)) continue;
      if (mode === 'session' && !Object.prototype.hasOwnProperty.call(raw.sessions || {}, c.sessionId)) continue;
      const cfg = resolveConfig(raw, { cwd: c.cwd, sessionId: c.sessionId });
      if (!cfg.effective) continue;
      picked.push({ ...c, cfg });
    }
    picked.sort((a, b) => (state.lastFireBySession[a.sessionId] || 0) - (state.lastFireBySession[b.sessionId] || 0));
    return picked;
  }

  async function acquireAgent(sessionId, cwd) {
    if (!agents) return null;
    let agent = null;
    try { agent = agents.get(sessionId); } catch { /* noop */ }
    if (agent) return agent;
    try {
      const h = await agents.resume({ resumeSessionId: sessionId, meta: { cwd } });
      if (h?.agent) return h.agent;
    } catch (e) { log('resume failed', String(e?.message || e)); }
    return null;
  }

  async function fireOne(target, force = false) {
    if (state.busy) return { skipped: 'busy' };
    const raw = getRaw();
    if (!force && !raw.enabled) return { skipped: 'disabled' };
    resetDayIfNeeded();
    if (!force && raw.maxPerDay > 0 && state.dayCount >= raw.maxPerDay) return { skipped: 'daily-cap' };
    if (!force && inQuietHours(raw.quietHours)) return { skipped: 'quiet' };

    const now = Date.now();
    if (!force && now - state.lastFireAt < (Number(raw.minIdleMs) || DEFAULTS.minIdleMs)) return { skipped: 'idle' };
    if (!target?.sessionId) return { skipped: 'no-session' };
    if (!im || typeof im.send !== 'function') return { skipped: 'no-dsh-im' };

    const agent = await acquireAgent(target.sessionId, target.cwd);
    if (!agent) return { skipped: 'agent-not-live' };
    if (agent.status && agent.status !== 'idle') return { skipped: 'agent-busy' };

    state.busy = true;
    try {
      const cfg = target.cfg || resolveConfig(raw, { cwd: target.cwd, sessionId: target.sessionId });

      // 动态发现微信 bot；listBots 优先，配置兜底。
      let bots = [];
      try { bots = (await im.listBots()) || []; } catch { /* noop */ }
      const bot = bots.find((b) => b.channel === 'weixin')
        || (weixinBotId() ? { botId: weixinBotId() } : null);
      if (!bot?.botId) return { skipped: 'no-weixin-bot' };
      const userId = cfg.weixin?.userId || target.userId;
      if (!userId) return { skipped: 'no-user' };

      const firstSeq = agent.session?.seq ?? 0;
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: buildProactivePrompt(cfg.mood) }],
        source: { kind: 'user' },
      }));

      if (typeof agent.whenIdle === 'function') await agent.whenIdle();
      else await new Promise((r) => setTimeout(r, 5000));
      try { await sessionsSvc?.flush?.(agent.session); } catch { /* noop */ }

      const { text, reason } = summarize(sessionEvents(agent.session, firstSeq));
      if (!text) return { skipped: 'no-visible-reply' };
      if (reason && /interrupt|cancel|error|abort/i.test(reason)) return { skipped: 'abnormal-turn', reason };

      const segs = cfg.splitEnabled === false
        ? [text]
        : splitReply(text, { maxChars: cfg.maxChars, minChars: cfg.minChars });
      if (!segs.length) return { skipped: 'empty-split' };

      // 走宿主 dsh-im 投递：draft target 无需预先建目标。
      // 拟真节奏：按字数/语气/标点动态决定停顿，替代死板的固定 300ms；
      // humanPace=false 时退回旧的固定 300ms。
      const draft = { kind: 'user', route: { toUserId: userId } };
      const human = cfg.humanPace !== false;
      const steps = human
        ? planDelivery(segs, {
            baseDelayMs: cfg.paceBaseMs,
            perCharMs: cfg.pacePerCharMs,
            jitterRatio: cfg.paceJitter,
          })
        : segs.map((text) => ({ text, pauseMs: 300 }));
      let ok = 0, fails = 0;
      for (let i = 0; i < steps.length; i++) {
        try {
          await im.send(bot.botId, draft, steps[i].text);
          ok += 1;
        } catch (e) {
          fails += 1;
          log('send error', i, String(e?.message || e), e?.code);
        }
        if (steps[i].pauseMs > 0) await new Promise((r) => setTimeout(r, steps[i].pauseMs));
      }

      state.dayCount += 1;
      state.lastFireAt = now;
      state.lastFireBySession[target.sessionId] = now;
      log('proactive done', { ok, total: segs.length, fails, session: target.sessionId });
      return { ok, total: segs.length, fails };
    } finally {
      state.busy = false;
    }
  }

  async function tick() {
    const targets = pickTargets();
    if (!targets.length) { log('no eligible target session'); return { skipped: 'no-target' }; }
    return fireOne(targets[0]);
  }

  function start() {
    resetDayIfNeeded();
    schedule();
    log('engine started', { im: typeof im?.send });
  }
  function stop() {
    state.disposed = true;
    clearTimeout(state.timer);
    log('engine stopped');
  }

  return { start, stop, tick, pickTargets, fireOne };
}

/* ---------------- 命令工具（手动触发 / 调试） ---------------- */
async function registerTools(ctx, engine) {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    const defineTool = mod.defineTool || mod.default?.defineTool;
    if (typeof defineTool !== 'function' || !ctx.tools?.register) return;
    const tool = defineTool({
      name: 'dsh_proactive_trigger',
      description: '手动触发一次主动关怀：唤醒微信会话、生成一句像真人的开场白、拆条后走宿主 dsh-im 投递到微信。用于测试主动对话链路。',
      output: { schema: { type: 'object', properties: { result: { type: 'string' } } } },
      execute: async () => {
        const targets = engine.pickTargets();
        const target = targets[0];
        if (!target) return { result: '没有符合条件的目标会话（检查 enabled / 生效范围 / 会话登记）' };
        const r = await engine.fireOne(target, true);
        return { result: JSON.stringify(r) };
      },
    });
    ctx.tools.register(tool);
  } catch (e) {
    log('tool register skipped', String(e?.message || e));
  }
}

/* ---------------- 入口 ---------------- */
export function apply(ctx, config = {}) {
  // 单一数据源：cordis config（静态） < 本地兜底文件（菜单写入）。
  // 刻意「不」注册 settings 表单：系统表单会和自定义设置页菜单抢同一份配置，
  // 用户一保存就触发 fiber 重启 → 表现为「引擎未运行 + 配置被清空」。
  // 菜单是唯一写入口，走 host HTTP 桥读写 storage 文件，不触碰 settings 服务。
  function getRaw() {
    return { ...DEFAULTS, ...(config || {}), ...readStorage() };
  }

  // 关键：agents/sessions/dshIm/sessionQuery 必须先 inject 才能访问（Cordis 硬约束）。
  // dshIm 是宿主暴露的共享服务，复用它的令牌刷新，不在插件进程直连微信接口。
  // sessionQuery 只读列出 DSH 现有会话，供设置页下拉选工作区/会话。
  ctx.inject?.(['sessionQuery'], (qCtx) => { sessionQuerySvc = qCtx.sessionQuery; });
  let engine = null;
  ctx.inject(['agents', 'sessions', 'dshIm'], (engineCtx) => {
    engine = createEngine(engineCtx, getRaw);

    engineCtx.inject(['tools'], (toolsCtx) => {
      registerTools(toolsCtx, engine);
    });

    engineCtx.effect(() => {
      engine.start();
      return () => engine.stop();
    });
  });

  // 设置页菜单的数据桥：浏览器半侧读状态 / 提交配置变更。
  // 安全防护照人格插件：仅 loopback、仅 JSON content-type、校验同源。
  ctx.inject?.(['webServer'], (bridgeCtx) => {
    bridgeCtx.effect(
      () => bridgeCtx.webServer.register({
        kind: 'exact',
        path: BRIDGE_STATUS_PATH,
        handler: async (request, response) => {
          if (!isLoopbackRequest(request)) { writeJson(response, 403, { ok: false, error: 'loopback only' }); return; }
          if ((request.method ?? 'GET') !== 'GET') { writeJson(response, 405, { ok: false, error: 'method not allowed' }); return; }
          let bots = [];
          try { bots = (weixinBots() || []).map((b) => ({ botId: b.botId, channel: 'weixin' })); } catch { /* noop */ }
          const catalog = await buildCatalog();
          writeJson(response, 200, {
            ok: true,
            value: {
              config: getRaw(),
              defaults: DEFAULTS,
              sessions: catalog.sessions,
              workspaces: catalog.workspaces,
              bots,
              engine: engine ? { running: true } : { running: false },
            },
          });
        },
      }),
      'dsh-proactive-chat: status bridge',
    );

    bridgeCtx.effect(
      () => bridgeCtx.webServer.register({
        kind: 'exact',
        path: BRIDGE_MUTATE_PATH,
        handler: async (request, response) => {
          if (!isLoopbackRequest(request)) { writeJson(response, 403, { ok: false, error: 'loopback only' }); return; }
          if ((request.method ?? '') !== 'POST') { writeJson(response, 405, { ok: false, error: 'method not allowed' }); return; }
          if (!hasJsonContentType(request)) { writeJson(response, 415, { ok: false, error: 'content-type must be application/json' }); return; }
          if (!isSameOriginRequest(request)) { writeJson(response, 403, { ok: false, error: 'cross-origin not allowed' }); return; }
          const body = await readJsonBody(request);
          if (!body || typeof body !== 'object' || !body.patch || typeof body.patch !== 'object') {
            writeJson(response, 400, { ok: false, error: 'expected { patch: {...} }' });
            return;
          }
          // 只接受已知字段，避免把任意键写进存储。
          const ALLOWED = ['enabled', 'scope', 'mood', 'intervalMs', 'minIdleMs', 'maxPerDay', 'quietHours',
            'splitEnabled', 'maxChars', 'minChars', 'humanPace', 'paceBaseMs', 'pacePerCharMs', 'paceJitter',
            'workspaces', 'sessions', 'weixin'];
          const clean = {};
          for (const k of Object.keys(body.patch)) if (ALLOWED.includes(k)) clean[k] = body.patch[k];
          try {
            writeStorage(clean);
            writeJson(response, 200, { ok: true, value: getRaw() });
          } catch (e) {
            writeJson(response, 500, { ok: false, error: String(e?.message || e) });
          }
        },
      }),
      'dsh-proactive-chat: mutate bridge',
    );
  });

  return { getConfig: getRaw, getEngine: () => engine };
}

export default apply;
