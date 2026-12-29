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
import { splitReply, planDelivery, sanitizeSegments } from './split.js';
import { discoverWeixinUsers } from './wx.js';
import { DEFAULTS, resolveConfig, resolveMood, inQuietHours } from './scope.js';
import { readState, writeState, appendEvent, appendReceipt, rememberOpening, localDayKey, runtimeSummary } from './state.js';
import { resolvePending, effectiveInterval, feedbackSummary, feedbackConfig } from './feedback.js';
import { rankCandidates, targetLimit, recordSkip, clearDeferred, bumpTargetSent, skipPanel } from './targets.js';
import { validatePatch } from './limits.js';
import { buildProactivePrompt, occasionGate, recentUserMessage, DECLINE_RE } from './occasion.js';
import { budgetSteps, deliverBudgeted } from './delivery.js';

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
const BRIDGE_PREVIEW_PATH = '/api/dsh-proactive-chat/preview';
const BRIDGE_RELOAD_PATH = '/api/dsh-proactive-chat/reload';
const BRIDGE_EVENTS_PATH = '/api/dsh-proactive-chat/events';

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
let workspaceRegistrySvc = null;

/** 官方工作区注册表的归档集合；注册表暂不可用时返回 null，调用方按 fail-closed 处理。 */
function archivedSessionIdSet(ctx) {
  try {
    const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : ctx?.workspaceRegistry;
    if (registry && Array.isArray(registry.archivedSessionIds)) return new Set(registry.archivedSessionIds);
  } catch {
    // 服务尚未就绪或读取失败都按不可用处理。
  }
  try {
    if (workspaceRegistrySvc && Array.isArray(workspaceRegistrySvc.archivedSessionIds)) {
      return new Set(workspaceRegistrySvc.archivedSessionIds);
    }
  } catch { /* 同上 */ }
  return null;
}

/**
 * DSH 现有的「工作区 / 会话」目录，供设置页下拉选择。
 * 首选 sessionQuery.listSessions()（header.cwd 是真实路径、无转义歧义）；
 * 只收录未归档会话，并批量读取标题投影补齐 header.title 里没有的当前标题。
 * 服务缺失或读取失败时降级到微信 state.json 里发现的会话；归档状态读不到时不露出任何候选。
 */
async function buildCatalog(ctx) {
  const out = { workspaces: [], sessions: [] };
  if (sessionQuerySvc && typeof sessionQuerySvc.listSessions === 'function') {
    try {
      const archived = archivedSessionIdSet(ctx);
      if (archived === null) return out;
      const records = await sessionQuerySvc.listSessions();
      const ws = new Map();
      const rows = [];
      for (const r of records || []) {
        const h = r?.header || {};
        const sid = typeof h.id === 'string' ? h.id : '';
        const cwd = typeof h.cwd === 'string' ? h.cwd : '';
        // 过滤 DSH 内部会话（记忆反刍 / 子代理），它们不是用户能聊天的会话。
        if (/^mnemon-/.test(sid) || h.origin === 'subagent') continue;
        if (!sid || archived.has(sid)) continue;
        rows.push({ sessionId: sid, cwd, title: typeof h.title === 'string' ? h.title : '', origin: h.origin || '' });
        if (cwd && !ws.has(cwd)) ws.set(cwd, { cwd });
      }
      // header 里通常没有当前标题；单条失败或无标题时保留空串，交给界面回退。
      if (rows.length > 0 && typeof sessionQuerySvc.readTitleSnapshots === 'function') {
        try {
          const observed = await sessionQuerySvc.readTitleSnapshots(rows.map((row) => row.sessionId));
          const titles = new Map();
          for (const result of Array.isArray(observed) ? observed : []) {
            if (result?.status !== 'fulfilled') continue;
            const title = typeof result.value?.title?.title === 'string' ? result.value.title.title.trim() : '';
            if (title.length > 0 && typeof result.sessionId === 'string') titles.set(result.sessionId, title);
          }
          for (const row of rows) {
            if (row.title.trim().length === 0 && titles.has(row.sessionId)) row.title = titles.get(row.sessionId);
          }
        } catch {
          // 标题读取失败不影响目录本身，界面回退到工作区目录名 + 短 ID。
        }
      }
      out.sessions = rows;
      out.workspaces = [...ws.values()];
      return out;
    } catch (e) { log('buildCatalog via sessionQuery failed', String(e?.message || e)); }
  }
  // 降级路径同样只收未归档会话；归档集合拿不到时按 fail-closed 不露候选。
  const archivedFallback = archivedSessionIdSet(ctx);
  if (archivedFallback === null) return out;
  for (const s of discoverSessions()) {
    if (!s.sessionId || archivedFallback.has(s.sessionId)) continue;
    out.sessions.push({ sessionId: s.sessionId, cwd: s.cwd, userId: s.userId || '', title: '', origin: 'weixin' });
    if (s.cwd && !out.workspaces.some((w) => w.cwd === s.cwd)) out.workspaces.push({ cwd: s.cwd });
  }
  return out;
}

/* ---------------- 自建 UserMessage / 事件汇总（取自 msg-hub 取证） ---------------- */
function createUserMessage(input) {
  const msg = { ...input, role: 'user', id: input?.id || crypto.randomUUID() };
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
  let text = '', reason = '', replySeq = 0;
  for (const e of events) {
    const t = typeof e?.type === 'string' ? e.type : e?.meta?.type;
    if (t === 'assistant/message') {
      const c = e?.data?.message?.content;
      if (Array.isArray(c)) {
        const joined = c.filter((x) => x && x.type === 'text' && typeof x.text === 'string')
          .map((x) => x.text).join('');
        if (joined !== '') { text = joined; replySeq = e?.seq ?? 0; } // 覆盖赋值，与现有桥一致
      }
    }
    if (t === 'turn/end') reason = e?.data?.reason || '';
  }
  return { text, reason, replySeq };
}

function userSpokeAfter(session, sinceSeq) {
  if (!session) return false;
  const from = Number.isFinite(sinceSeq) && sinceSeq > 0 ? sinceSeq + 1 : 0;
  return sessionEvents(session, from).some((e) =>
    (typeof e?.type === 'string' ? e.type : e?.meta?.type) === 'user/message');
}

/* ---------------- 主动引擎 ---------------- */
function createEngine(ctx, getRaw, onSchedule) {
  // 这些属性已在 ctx.inject([...], cb) 回调里注入，直接读不会再抛 without inject。
  const agents = ctx.agents;
  const sessionsSvc = ctx.sessions;
  const im = ctx.dshIm;
  const persisted = readState();
  const state = {
    timer: null,
    busy: false,
    lastFireAt: persisted.lastFireAt || 0,
    lastFireBySession: persisted.lastFireBySession || {},
    dayKey: persisted.dayKey || '',
    dayCount: persisted.dayCount || 0,
    pending: persisted.pending || [],
    consecutiveMisses: persisted.consecutiveMisses || 0,
    consecutiveReplies: persisted.consecutiveReplies || 0,
    cooldownUntil: persisted.cooldownUntil || 0,
    warmUntil: persisted.warmUntil || 0,
    byTarget: persisted.byTarget || {},
    deferred: persisted.deferred || {},
    skipLog: persisted.skipLog || [],
    events: persisted.events || [],
    receipts: persisted.receipts || [],
    lastOpenings: persisted.lastOpenings || [],
    nextFireAt: 0,
    disposed: false,
  };

  function persist() {
    try { writeState(state); }
    catch (e) { log('writeState failed', String(e?.message || e)); }
  }

  function resetDayIfNeeded() {
    // 本地自然日：与 quietHours 的本地时间口径一致，重启也不清零日计数。
    const key = localDayKey();
    if (state.dayKey !== key) { state.dayKey = key; state.dayCount = 0; }
  }

  /** 覆盖层显式写过的字段优先；其余仅转发与 raw 不同的解析字段。 */
  function limitConfigOf(raw, cfg, layers = []) {
    if (!cfg || cfg === raw) return raw;
    const out = { ...raw };
    for (const k of ['enabled', 'maxPerDay', 'quietHours', 'minIdleMs',
      'maxPerTargetPerDay', 'intervalMs', 'feedbackEnabled', 'coolFactor', 'warmFactor',
      'intervalJitter', 'sceneAware', 'activeHours', 'maxUnanswered', 'contextMessages']) {
      const explicit = layers.some((l) => l && typeof l === 'object' && Object.prototype.hasOwnProperty.call(l, k));
      if (explicit || (cfg[k] !== undefined && cfg[k] !== DEFAULTS[k] && cfg[k] !== raw[k])) out[k] = cfg[k];
    }
    return out;
  }
  function targetLayers(raw, target) {
    return [raw?.workspaces?.[target?.cwd], raw?.sessions?.[target?.sessionId]];
  }

  function limitStatus(raw) {
    resetDayIfNeeded();
    if (!raw.enabled) return 'disabled';
    if (feedbackConfig(raw).enabled && Date.now() < (Number(state.cooldownUntil) || 0)) return 'auto-cooldown';
    if (raw.maxPerDay > 0 && state.dayCount >= raw.maxPerDay) return 'daily-cap';
    if (inQuietHours(raw.quietHours)) return 'quiet';
    if (Date.now() - state.lastFireAt < (Number(raw.minIdleMs) || DEFAULTS.minIdleMs)) return 'idle';
    return '';
  }

  /** 只读查目标会话事件流：优先 sessionQuery（不唤醒 agent），降级到内存中的 agent.session。 */
  async function lookupEvents(sessionId) {
    if (sessionQuerySvc && typeof sessionQuerySvc.observeSession === 'function') {
      try {
        const obs = await sessionQuerySvc.observeSession(sessionId, { projectionMode: 'all' });
        if (Array.isArray(obs?.events)) return obs.events;
      } catch (e) { log('observeSession failed', String(e?.message || e)); }
    }
    try {
      const agent = agents?.get?.(sessionId);
      if (agent?.session) return sessionEvents(agent.session);
    } catch { /* noop */ }
    return [];
  }

  function checkReplies() {
    return resolvePending(state, lookupEvents, getRaw()).catch((e) => {
      log('checkReplies failed', String(e?.message || e));
      return { changed: false, resolved: [] };
    });
  }

  function clearCooldown() {
    state.cooldownUntil = 0;
    state.consecutiveMisses = 0;
    state.warmUntil = 0;
    state.consecutiveReplies = 0;
    state.byTarget = Object.fromEntries(Object.entries(state.byTarget || {}).map(([sid, t]) => [sid, {
      ...t, cooldownUntil: 0, warmUntil: 0, consecutiveMisses: 0, consecutiveReplies: 0,
    }]));
    appendEvent(state, { type: 'skip', reason: 'manual-cooldown-clear' });
    persist();
    return getFeedback();
  }

  function getFeedback() {
    return feedbackSummary(state, getRaw());
  }

  function planSegments(text, cfg) {
    const rawSegs = cfg.splitEnabled === false
      ? [text]
      : splitReply(text, { maxChars: cfg.maxChars, minChars: cfg.minChars });
    const segs = sanitizeSegments(rawSegs, { maxChars: cfg.maxChars });
    if (!segs.length) return [];
    const human = cfg.humanPace !== false;
    return human
      ? planDelivery(segs, {
          baseDelayMs: cfg.paceBaseMs,
          perCharMs: cfg.pacePerCharMs,
          jitterRatio: cfg.paceJitter,
        })
      : segs.map((t) => ({ text: t, pauseMs: 300 }));
  }

  function previewSegments(text, cfg) {
    const raw = planSegments(text || '', cfg);
    const budgeted = budgetSteps(raw, cfg.maxBubblesPerRound);
    const steps = budgeted.steps;
    return {
      total: steps.length,
      rawTotal: budgeted.original,
      budget: Math.max(1, Math.min(10, Number(cfg.maxBubblesPerRound) || 3)),
      merged: budgeted.merged,
      steps: steps.map((s, i) => ({
        index: i, text: s.text, chars: Array.from(s.text).length, pauseMs: s.pauseMs,
      })),
      totalPauseMs: steps.reduce((n, s) => n + s.pauseMs, 0),
    };
  }

  async function deliverSteps(steps, session, botId, draft, meta) {
    // 走插件自有预算：不依赖宿主 dsh-im 内部 reply-outbox / 气泡拆条 / 配额实现。
    if (meta?.budgetMerge) log('delivery budget merged', meta.budgetMerge);
    return deliverBudgeted(steps, botId, draft, {
      maxBubbles: meta?.maxBubbles,
      send: (b, d, text) => im.send(b, d, text),
      isInterrupted: () => userSpokeAfter(session, meta.replySeq),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
  }


  function schedule() {
    if (state.disposed) return;
    clearTimeout(state.timer);
    const raw = getRaw();
    let interval = effectiveInterval(raw, state);
    const now = Date.now();
    // 目标级热聊时缩短轮询粒度，让按目标的提频真正生效；其余目标仍受各自 targetLimit 约束。
    for (const sid of Object.keys(state.byTarget || {})) {
      if (Number(state.byTarget[sid]?.warmUntil) > now) {
        interval = Math.min(interval, effectiveInterval(raw, state, now, sid));
      }
    }
    // 场景化模式下给轮询加随机浮动，避免固定间隔像闹钟一样机械。
    const jitter = raw.sceneAware === false
      ? 0
      : Math.max(0, Math.min(0.5, Number(raw.intervalJitter ?? DEFAULTS.intervalJitter)));
    if (jitter > 0) interval = Math.max(30_000, Math.round(interval * (1 + (Math.random() * 2 - 1) * jitter)));
    state.nextFireAt = now + interval;
    persist();
    onSchedule?.();
    state.timer = setTimeout(async () => {
      try { await checkReplies(); await tick(); } catch (e) { log('tick error', String(e?.message || e)); }
      finally { schedule(); }
    }, interval);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  }

  /** 真人开口后立刻结算上一轮反馈并重排下一次触发，倒计时无需等到下一个 tick 才刷新。 */
  function onUserMessage(sessionId) {
    if (!sessionId || state.disposed) return false;
    const raw = getRaw();
    if (!raw.enabled) return false;
    const now = Date.now();
    // 同一秒内的多条消息合并成一次重排，避免刷屏事件把定时器反复重置。
    if (now - (state.lastUserActivityAt || 0) < 10_000) return false;
    const candidates = pickTargets();
    if (!candidates.some((c) => c.sessionId === sessionId)) return false;
    state.lastUserActivityAt = now;
    void checkReplies().finally(() => {
      if (!state.disposed) schedule();
    });
    log('user message rescheduled', { session: sessionId });
    return true;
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
    return rankCandidates(picked, state);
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

  async function fireOne(target, force = false, opts = {}) {
    const dryRun = !!opts.dryRun;
    if (state.busy && !(dryRun && opts.text)) return { skipped: 'busy' };
    const raw = getRaw();
    const cfg = target?.cfg || resolveConfig(raw, { cwd: target?.cwd, sessionId: target?.sessionId });
    const limitCfg = limitConfigOf(raw, cfg, targetLayers(raw, target));
    if (!force || opts.respectLimits) {
      const limit = targetLimit(limitCfg, state, target?.sessionId);
      if (limit) {
        recordSkip(state, target?.sessionId, limit, Date.now(), { global: limitStatus(raw) || 'ok' });
        persist();
        return { skipped: limit };
      }
    } else {
      resetDayIfNeeded();
    }

    const now = Date.now();
    if (!target?.sessionId) { recordSkip(state, '', 'no-session', now); return { skipped: 'no-session' }; }
    if (!dryRun && (!im || typeof im.send !== 'function')) return { skipped: 'no-dsh-im' };

    const agent = await acquireAgent(target.sessionId, target.cwd);
    if (!agent) { recordSkip(state, target.sessionId, 'agent-not-live', Date.now()); persist(); return { skipped: 'agent-not-live' }; }
    if (agent.status && agent.status !== 'idle') { recordSkip(state, target.sessionId, 'agent-busy', Date.now(), { status: agent.status }); persist(); return { skipped: 'agent-busy' }; }

    state.busy = true;
    try {
      // 动态发现微信 bot；listBots 优先，配置兜底。
      let bots = [];
      try { bots = (await im.listBots()) || []; } catch { /* noop */ }
      const bot = bots.find((b) => b.channel === 'weixin')
        || (weixinBotId() ? { botId: weixinBotId() } : null);
      if (!bot?.botId) { recordSkip(state, target.sessionId, 'no-weixin-bot', Date.now()); persist(); return { skipped: 'no-weixin-bot' }; }
      const userId = cfg.weixin?.userId || target.userId;
      if (!userId) { recordSkip(state, target.sessionId, 'no-user', Date.now()); persist(); return { skipped: 'no-user' }; }

      let text = '', reason = '', replySeq = 0;
      let promptId = '';
      if (opts.text) {
        text = String(opts.text);
      } else {
        const firstSeq = agent.session?.seq ?? 0;
        promptId = crypto.randomUUID();
        let recentUser = null;
        let events = [];
        try { events = (await lookupEvents(target.sessionId)) || []; } catch { /* noop */ }
        recentUser = recentUserMessage(events);
        const occasion = occasionGate(cfg, state, target.sessionId, recentUser, now, { force, events });
        agent.followup(createUserMessage({
          id: promptId,
          content: [{ type: 'text', text: buildProactivePrompt(cfg.mood, occasion) }],
          source: { kind: 'proactive' },
        }));

        if (typeof agent.whenIdle === 'function') await agent.whenIdle();
        else await new Promise((r) => setTimeout(r, 5000));
        try { await sessionsSvc?.flush?.(agent.session); } catch { /* noop */ }

        ({ text, reason, replySeq } = summarize(sessionEvents(agent.session, firstSeq)));
      }
      if (DECLINE_RE.test(String(text || '').trim())) {
        recordSkip(state, target.sessionId, 'scene-decline', Date.now());
        persist();
        return { skipped: 'scene-decline' };
      }
      if (!text) { recordSkip(state, target.sessionId, 'no-visible-reply', Date.now()); persist(); return { skipped: 'no-visible-reply' }; }
      if (reason && /interrupt|cancel|error|abort/i.test(reason)) {
        recordSkip(state, target.sessionId, 'abnormal-turn', Date.now(), { reason }); persist();
        return { skipped: 'abnormal-turn', reason };
      }

      const planned = planSegments(text, cfg);
      if (!planned.length) { recordSkip(state, target.sessionId, 'empty-split', Date.now()); persist(); return { skipped: 'empty-split' }; }
      // 插件自有气泡预算：合并后不超过 maxBubblesPerRound 条，不依赖宿主拆条配额。
      const budgeted = budgetSteps(planned, cfg.maxBubblesPerRound);
      const steps = budgeted.steps;
      if (dryRun) {
        return {
          dryRun: true,
          target: { sessionId: target.sessionId, userId, cwd: target.cwd },
          ...previewSegments(text, cfg),
          note: opts.text ? '基于传入文本预览，未调用模型也未投递' : '已调用模型生成内容，未投递',
        };
      }

      // 走宿主 dsh-im 投递：draft target 无需预先建目标。
      const draft = { kind: 'user', route: { toUserId: userId } };
      const pendingId = crypto.randomUUID();
      const afterSeq = Math.max(Number(replySeq) || 0, Number(agent.session?.seq) || 0);
      const model = agent.model || agent.agent?.model || '';
      // 投递期间如果用户插话，seq 会大于 afterSeq，判回复时能捕获。
      const { ok, fails, stopped, results } = await deliverSteps(
        steps, agent.session, bot.botId, draft, {
          sessionId: target.sessionId, replySeq,
          maxBubbles: cfg.maxBubblesPerRound,
          budgetMerge: budgeted.merged ? { from: budgeted.original, to: steps.length, maxBubbles: cfg.maxBubblesPerRound } : null,
        },
      );

      if (ok > 0) {
        state.dayCount += 1;
        state.lastFireAt = now;
        state.lastFireBySession[target.sessionId] = now;
        clearDeferred(state, target.sessionId);
        bumpTargetSent(state, target.sessionId, now);
      }
      rememberOpening(state, steps[0].text, target.sessionId);
      appendReceipt(state, {
        sessionId: target.sessionId, userId, botId: bot.botId,
        total: steps.length, ok, fails, stopped,
        budget: cfg.maxBubblesPerRound, merged: budgeted.merged,
        opening: steps[0].text.slice(0, 40), results,
      });
      appendEvent(state, {
        type: 'send', pendingId, sessionId: target.sessionId,
        segments: steps.length, ok, fails, stopped, model,
      });
      if (ok > 0 && feedbackConfig(cfg).enabled) {
        state.pending = [...(state.pending || []), {
          pendingId, sessionId: target.sessionId, at: now, afterSeq, promptId,
          segments: steps.length, model,
        }].slice(-40);
      } else if (ok === 0) {
        appendEvent(state, {
          type: 'skip', pendingId, sessionId: target.sessionId, reason: 'sent-failed',
          replied: false, segments: steps.length, model,
        });
        recordSkip(state, target.sessionId, 'sent-failed', Date.now(), { fails });
      }
      persist();
      log('proactive done', { ok, total: steps.length, fails, stopped, session: target.sessionId });
      return { ok, total: steps.length, fails, ...(stopped ? { stopped } : {}) };
    } catch (e) {
      recordSkip(state, target.sessionId, 'error', Date.now(), { error: String(e?.message || e) });
      persist();
      throw e;
    } finally {
      state.busy = false;
    }
  }

  async function tick() {
    resetDayIfNeeded();
    const targets = pickTargets();
    if (!targets.length) { log('no eligible target session'); return { skipped: 'no-target' }; }
    const now = Date.now();
    // 逐个候选检查限制：受限的目标记入跳过原因与顺延队列，不阻塞其余目标。
    const eligible = [];
    for (const target of targets) {
      const cfg = target.cfg || resolveConfig(getRaw(), { cwd: target.cwd, sessionId: target.sessionId });
      const limit = targetLimit(limitConfigOf(getRaw(), cfg, targetLayers(getRaw(), target)), state, target.sessionId, now);
      if (limit) {
        recordSkip(state, target.sessionId, limit, now, { global: limitStatus(getRaw()) || 'ok' });
        continue;
      }
      let recentUser = null;
      let events = [];
      try { events = (await lookupEvents(target.sessionId)) || []; } catch { /* noop */ }
      recentUser = recentUserMessage(events);
      const occasion = occasionGate(cfg, state, target.sessionId, recentUser, now, { events });
      if (!occasion.ok) {
        recordSkip(state, target.sessionId, occasion.code, now, { global: limitStatus(getRaw()) || 'ok' });
        continue;
      }
      eligible.push(target);
    }
    persist();
    if (!eligible.length) return { skipped: 'all-limited', candidates: targets.length };
    for (const target of eligible.slice(0, 5)) {
      const result = await fireOne(target);
      if (result && !result.skipped) return result;
      if (result?.skipped === 'busy') return result;
    }
    return { skipped: 'all-candidates-skipped', candidates: eligible.length };
  }

  function start() {
    resetDayIfNeeded();
    persist();
    schedule();
    void checkReplies();
    log('engine started', { im: typeof im?.send });
  }
  function stop() {
    state.disposed = true;
    clearTimeout(state.timer);
    log('engine stopped');
  }

  return {
    start, stop, tick, pickTargets, fireOne, previewSegments,
    checkReplies, clearCooldown, getFeedback, onUserMessage, getState: () => state,
  };
}

/* ---------------- 命令工具（手动触发 / 调试） ---------------- */
async function registerTools(ctx, engine) {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    const defineTool = mod.defineTool || mod.default?.defineTool;
    if (typeof defineTool !== 'function' || !ctx.tools?.register) return;
    const tool = defineTool({
      name: 'dsh_proactive_trigger',
      description: '手动触发一次主动关怀：唤醒微信会话、生成开场白、拆条后走宿主 dsh-im 投递到微信。dryRun 只预览不投递；respectLimits 遵守频率/静默限制；text 可直接预览任意文本的拆条结果（不调用模型）。',
      parameters: {
        dryRun: { type: 'boolean', description: '只预览本轮会发什么，不实际投递' },
        respectLimits: { type: 'boolean', description: '遵守 enabled/静默/每日上限/空闲间隔' },
        text: { type: 'string', description: '可选：直接预览给定文本的拆条结果，不调用模型' },
      },
      output: { schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string' } } } },
      execute: async (args) => {
        const a = args || {};
        if (a.dryRun && a.text) {
          return { result: JSON.stringify(engine.previewSegments(a.text, getRaw())) };
        }
        const targets = engine.pickTargets();
        const target = targets[0];
        if (!target) return { result: '没有符合条件的目标会话（检查 enabled / 生效范围 / 会话登记）' };
        const r = a.dryRun
          ? await engine.fireOne(target, true, { dryRun: true, respectLimits: !!a.respectLimits })
          : await engine.fireOne(target, !a.respectLimits);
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
    // 存量配置里的空语气或旧默认文案统一按当前默认（大肥鱼人设）解释；用户自定义原样保留。
    const raw = { ...DEFAULTS, ...(config || {}), ...readStorage() };
    raw.mood = resolveMood(raw.mood);
    return raw;
  }

  /* ---------------- 设置页会话目录：未归档、实时标题 ---------------- */
  let sessionCatalog = [];
  let workspaceCatalog = [];
  const eventClients = new Set();
  let catalogBroadcastTimer = null;
  let catalogRefreshTimer = null;

  const catalogFrame = () => `event: catalog\ndata: ${JSON.stringify({
    type: 'catalog',
    value: { sessions: sessionCatalog, workspaces: workspaceCatalog },
  })}\n\n`;

  const runtimeFrame = () => `event: runtime\ndata: ${JSON.stringify({
    type: 'runtime',
    value: runtimeSummary(readState(), getRaw()),
  })}\n\n`;

  /** 向已打开的设置页推送最新目录；连续事件合并到下一轮，避免每帧重算。 */
  function scheduleCatalogBroadcast() {
    if (eventClients.size === 0 || catalogBroadcastTimer !== null) return;
    catalogBroadcastTimer = setTimeout(() => {
      catalogBroadcastTimer = null;
      if (eventClients.size === 0) return;
      const frame = catalogFrame();
      for (const client of [...eventClients]) {
        try { client.write(frame); } catch { eventClients.delete(client); }
      }
    }, 30);
    catalogBroadcastTimer.unref?.();
  }

  /** 下一次触发时间变化时主动推送给设置页，让用户回复后的倒计时即时更新。 */
  function scheduleRuntimeBroadcast() {
    if (eventClients.size === 0) return;
    const frame = runtimeFrame();
    for (const client of [...eventClients]) {
      try { client.write(frame); } catch { eventClients.delete(client); }
    }
  }

  function scheduleCatalogRefresh() {
    if (catalogRefreshTimer !== null) return;
    catalogRefreshTimer = setTimeout(() => {
      catalogRefreshTimer = null;
      void refreshSessionCatalog();
    }, 40);
    catalogRefreshTimer.unref?.();
  }

  async function refreshSessionCatalog() {
    const catalog = await buildCatalog(ctx);
    sessionCatalog = catalog.sessions;
    workspaceCatalog = catalog.workspaces;
    scheduleCatalogBroadcast();
    return catalog;
  }

  function onSessionTitleEvent(session, event) {
    if (event?.type !== 'session/title') return;
    const sid = typeof session?.id === 'string' ? session.id : (typeof session?.header?.id === 'string' ? session.header.id : '');
    const title = typeof event?.data?.title === 'string' ? event.data.title.trim() : '';
    if (sid.length === 0 || title.length === 0) return;
    // 已归档会话不参与候选，也不为它触发刷新或推送；恢复归档后再按最新标题收录。
    const archived = archivedSessionIdSet(ctx);
    if (archived === null || archived.has(sid)) return;
    const row = sessionCatalog.find((item) => item.sessionId === sid);
    if (!row) {
      // 新会话可能先写标题、后进入目录；补一次目录刷新，归档会话会被挡在门外。
      scheduleCatalogRefresh();
      return;
    }
    if (row.title === title) return;
    row.title = title;
    scheduleCatalogBroadcast();
  }

  function onSessionEvent(session, event) {
    onSessionTitleEvent(session, event);
    const type = typeof event?.type === 'string' ? event.type : event?.meta?.type;
    if (type !== 'user/message') return;
    const sid = typeof session?.id === 'string' ? session.id : (typeof session?.header?.id === 'string' ? session.header.id : '');
    if (sid) engine?.onUserMessage?.(sid);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', onSessionEvent);
    ctx.on('session/created', scheduleCatalogRefresh);
    ctx.on('session/disposed', scheduleCatalogRefresh);
    ctx.on('workspace/session-archived', scheduleCatalogRefresh);
    ctx.on('workspace/session-unarchiving', scheduleCatalogRefresh);
    ctx.on('workspace/session-deleted', scheduleCatalogRefresh);
  }

  // 关键：agents/sessions/dshIm/sessionQuery 必须先 inject 才能访问（Cordis 硬约束）。
  // dshIm 是宿主暴露的共享服务，复用它的令牌刷新，不在插件进程直连微信接口。
  // sessionQuery 只读列出 DSH 现有会话，供设置页下拉选工作区/会话。
  ctx.inject?.(['sessionQuery'], (qCtx) => {
    sessionQuerySvc = qCtx.sessionQuery;
    void refreshSessionCatalog();
  });
  ctx.inject?.(['workspaceRegistry'], (rCtx) => {
    workspaceRegistrySvc = rCtx.workspaceRegistry;
    void refreshSessionCatalog();
  });
  let engine = null;
  ctx.inject(['agents', 'sessions', 'dshIm'], (engineCtx) => {
    engine = createEngine(engineCtx, getRaw, () => scheduleRuntimeBroadcast());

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
          const catalog = await refreshSessionCatalog();
          writeJson(response, 200, {
            ok: true,
            value: {
              config: getRaw(),
              defaults: DEFAULTS,
              sessions: catalog.sessions,
              workspaces: catalog.workspaces,
              bots,
              engine: engine ? { running: true } : { running: false },
              runtime: runtimeSummary(readState(), getRaw()),
              skip: skipPanel(readState()),
              feedback: engine ? engine.getFeedback() : feedbackSummary(readState(), getRaw()),
            },
          });
        },
      }),
      'dsh-proactive-chat: status bridge',
    );

    // 设置页会话目录的只读推送：首帧给当前目录，之后标题 / 归档 / 新建 / 删除由宿主事件驱动。
    bridgeCtx.effect(
      () => {
        const disposeRoute = bridgeCtx.webServer.register({
          kind: 'exact',
          path: BRIDGE_EVENTS_PATH,
          handler: async (request, response) => {
            if (!isLoopbackRequest(request)) { writeJson(response, 403, { ok: false, error: 'loopback only' }); return; }
            if ((request.method ?? 'GET') !== 'GET') { writeJson(response, 405, { ok: false, error: 'method not allowed' }); return; }
            // 只读推送，但属于本机会话信息：只允许同源页面订阅，且不返回 CORS 放行头。
            if (!isSameOriginRequest(request)) { writeJson(response, 403, { ok: false, error: 'cross-origin requests are not allowed' }); return; }
            await refreshSessionCatalog();
            response.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              'Connection': 'keep-alive',
              'X-Accel-Buffering': 'no',
            });
            response.flushHeaders?.();
            response.write('retry: 1500\n\n');
            eventClients.add(response);
            try {
              response.write(catalogFrame());
            } catch {
              eventClients.delete(response);
            }
            const heartbeat = setInterval(() => {
              try { response.write(': keep-alive\n\n'); } catch { eventClients.delete(response); }
            }, 25_000);
            heartbeat.unref?.();
            let closed = false;
            const cleanup = () => {
              if (closed) return;
              closed = true;
              clearInterval(heartbeat);
              eventClients.delete(response);
            };
            response.on?.('close', cleanup);
            response.on?.('error', cleanup);
          },
        });
        return () => {
          try { if (typeof disposeRoute === 'function') disposeRoute(); } catch { /* route may already be released */ }
          if (catalogBroadcastTimer !== null) {
            clearTimeout(catalogBroadcastTimer);
            catalogBroadcastTimer = null;
          }
          if (catalogRefreshTimer !== null) {
            clearTimeout(catalogRefreshTimer);
            catalogRefreshTimer = null;
          }
          for (const client of [...eventClients]) {
            try { client.end?.(); } catch { /* already disconnected */ }
          }
          eventClients.clear();
        };
      },
      'dsh-proactive-chat: catalog events bridge',
    );

    bridgeCtx.effect(
      () => bridgeCtx.webServer.register({
        kind: 'exact',
        path: BRIDGE_PREVIEW_PATH,
        handler: async (request, response) => {
          if (!isLoopbackRequest(request)) { writeJson(response, 403, { ok: false, error: 'loopback only' }); return; }
          if ((request.method ?? '') !== 'POST') { writeJson(response, 405, { ok: false, error: 'method not allowed' }); return; }
          if (!hasJsonContentType(request)) { writeJson(response, 415, { ok: false, error: 'content-type must be application/json' }); return; }
          if (!isSameOriginRequest(request)) { writeJson(response, 403, { ok: false, error: 'cross-origin not allowed' }); return; }
          const body = await readJsonBody(request);
          if (!body || typeof body.text !== 'string' || body.text.length > 20_000) {
            writeJson(response, 400, { ok: false, error: 'expected { text: string <= 20000 }' });
            return;
          }
          const cfg = getRaw();
          const preview = engine
            ? engine.previewSegments(body.text, cfg)
            : (() => {
                const segs = sanitizeSegments(cfg.splitEnabled === false ? [body.text]
                  : splitReply(body.text, { maxChars: cfg.maxChars, minChars: cfg.minChars }),
                { maxChars: cfg.maxChars });
                return {
                  total: segs.length,
                  steps: segs.map((t, i) => ({ index: i, text: t, chars: Array.from(t).length, pauseMs: 0 })),
                  totalPauseMs: 0,
                };
              })();
          writeJson(response, 200, { ok: true, value: preview });
        },
      }),
      'dsh-proactive-chat: preview bridge',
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
          if (!body || typeof body !== 'object') {
            writeJson(response, 400, { ok: false, error: 'expected { patch: {...} }' });
            return;
          }
          if (body.action === 'clearSkip') {
            try {
              const state = readState();
              state.skipLog = [];
              state.deferred = {};
              writeState(state);
              writeJson(response, 200, { ok: true, value: skipPanel(readState()) });
            } catch (e) {
              writeJson(response, 500, { ok: false, error: String(e?.message || e) });
            }
            return;
          }
          if (!body.patch || typeof body.patch !== 'object') {
            writeJson(response, 400, { ok: false, error: 'expected { patch: {...} }' });
            return;
          }
          // 只接受已知字段（未知键忽略），范围/类型/格式校验在 lib/limits.js；任一项不合法整包拒绝，不静默截断。
          const checked = validatePatch(body.patch, getRaw());
          if (!checked.ok) {
            writeJson(response, 400, { ok: false, error: checked.error, errors: checked.errors });
            return;
          }
          const clean = checked.value;
          try {
            writeStorage(clean);
            if (body.patch?.clearCooldown === true && engine) engine.clearCooldown();
            writeJson(response, 200, { ok: true, value: getRaw() });
          } catch (e) {
            writeJson(response, 500, { ok: false, error: String(e?.message || e) });
          }
        },
      }),
      'dsh-proactive-chat: mutate bridge',
    );

    // 重载插件：通过宿主 hmr 重新对账已加载模块，使磁盘上的新代码生效。
    bridgeCtx.effect(
      () => bridgeCtx.webServer.register({
        kind: 'exact',
        path: BRIDGE_RELOAD_PATH,
        handler: async (request, response) => {
          if (!isLoopbackRequest(request)) { writeJson(response, 403, { ok: false, error: 'loopback only' }); return; }
          if ((request.method ?? 'GET') !== 'POST') { writeJson(response, 405, { ok: false, error: 'method not allowed' }); return; }
          if (!isSameOriginRequest(request)) { writeJson(response, 403, { ok: false, error: 'cross-origin not allowed' }); return; }
          const hmr = bridgeCtx.get?.('hmr');
          if (!hmr || typeof hmr.reconcileProfile !== 'function') {
            writeJson(response, 501, { ok: false, error: '当前宿主不支持热重载，请重启 DSH' });
            return;
          }
          try {
            const run = typeof hmr.runExclusive === 'function'
              ? hmr.runExclusive(() => hmr.reconcileProfile([NS]))
              : hmr.reconcileProfile([NS]);
            const report = await run;
            writeJson(response, 200, {
              ok: true,
              value: {
                warnings: Array.isArray(report?.warnings) ? report.warnings : [],
                pending: Array.isArray(report?.pending) ? report.pending : [],
                restartReason: report?.restartReason || '',
              },
            });
          } catch (e) {
            log('reload failed', String(e?.message || e));
            writeJson(response, 500, { ok: false, error: String(e?.message || e) });
          }
        },
      }),
      'dsh-proactive-chat: reload bridge',
    );
  });

  return { getConfig: getRaw, getEngine: () => engine };
}

export default apply;
