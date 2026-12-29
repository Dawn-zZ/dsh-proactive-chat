// lib/targets.js
// 按目标（sessionId）统计反馈与配额、候选顺延以及跳过原因面板的纯逻辑。
// 与 state.js 的全局计数并存：旧档没有 byTarget/deferred/skipLog 时按默认值解释，兼容滚动升级。

import { localDayKey } from './state.js';
import { inQuietHours, feedbackConfig, DEFAULTS } from './scope.js';

const MAX_DEFERRED = 60;
const MAX_SKIP_LOG = 40;

function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
function num(v) { return Number.isFinite(Number(v)) ? Number(v) : 0; }

/** 取某目标的运行统计；不修改入参。 */
export function targetOf(state, sessionId) {
  const all = obj(state?.byTarget);
  const t = obj(all[sessionId]);
  return {
    dayKey: typeof t.dayKey === 'string' ? t.dayKey : '',
    dayCount: Math.max(0, num(t.dayCount)),
    consecutiveMisses: Math.max(0, num(t.consecutiveMisses)),
    consecutiveReplies: Math.max(0, num(t.consecutiveReplies)),
    cooldownUntil: Math.max(0, num(t.cooldownUntil)),
    warmUntil: Math.max(0, num(t.warmUntil)),
    lastFireAt: Math.max(0, num(t.lastFireAt)),
  };
}

/** 在当前 state 上合并某目标的增量，返回同一个 state（便于调用方随后 persist）。 */
export function patchTarget(state, sessionId, patch) {
  if (!sessionId || !patch) return state;
  const all = obj(state.byTarget);
  state.byTarget = { ...all, [sessionId]: { ...targetOf(state, sessionId), ...patch } };
  return state;
}

/** 本轮成功投递后记一次目标级发送。 */
export function bumpTargetSent(state, sessionId, now = Date.now()) {
  if (!sessionId) return state;
  const t = targetOf(state, sessionId);
  const day = localDayKey(new Date(now));
  return patchTarget(state, sessionId, {
    dayKey: day,
    dayCount: t.dayKey === day ? t.dayCount + 1 : 1,
    lastFireAt: now,
  });
}

/** 记录一次跳过原因，并把可重试候选放进顺延队列。 */
export function recordSkip(state, sessionId, reason, now = Date.now(), detail = null) {
  const entry = { at: now, sessionId: sessionId || '', reason, ...(detail ? { detail } : {}) };
  state.skipLog = [...(Array.isArray(state.skipLog) ? state.skipLog : []), entry].slice(-MAX_SKIP_LOG);
  if (sessionId) {
    const deferred = obj(state.deferred);
    const prev = obj(deferred[sessionId]);
    state.deferred = {
      ...deferred,
      // 首次入队时间保留，避免反复受限时刷新时间戳导致顺延 FIFO 退化。
      [sessionId]: { at: num(prev.at) || now, reason, count: num(prev.count) + 1 },
    };
    const keys = Object.keys(state.deferred);
    if (keys.length > MAX_DEFERRED) {
      const drop = keys.sort((a, b) => num(state.deferred[a].at) - num(state.deferred[b].at))
        .slice(0, keys.length - MAX_DEFERRED);
      for (const k of drop) delete state.deferred[k];
    }
  }
  return state;
}

/** 目标成功触发后从顺延队列移出。 */
export function clearDeferred(state, sessionId) {
  if (!sessionId || !obj(state.deferred)[sessionId]) return state;
  const next = { ...obj(state.deferred) };
  delete next[sessionId];
  state.deferred = next;
  return state;
}

/**
 * 判断某目标此刻是否受全局 / 目标级配额、静默与反馈限制。
 * 返回空串表示允许，否则返回跳过原因码。
 */
export function targetLimit(raw, state, sessionId, now = Date.now()) {
  if (raw.enabled === false) return 'disabled';
  const fb = feedbackConfig(raw);
  if (fb.enabled && now < num(state?.cooldownUntil)) return 'auto-cooldown';
  if (num(raw.maxPerDay) > 0 && num(state?.dayCount) >= num(raw.maxPerDay)) return 'daily-cap';
  if (inQuietHours(raw.quietHours, new Date(now))) return 'quiet';

  const t = targetOf(state, sessionId);
  if (fb.enabled && now < t.cooldownUntil) return 'target-cooldown';
  const cap = Number(raw.maxPerTargetPerDay);
  const perTargetCap = Number.isFinite(cap) && cap >= 0 ? cap : 2;
  const day = localDayKey(new Date(now));
  if (perTargetCap > 0 && t.dayKey === day && t.dayCount >= perTargetCap) return 'target-daily-cap';

  // 全局最小空闲与按目标有效间隔分开：目标级热聊/冷却能真实改变该会话的触发节拍。
  const idle = Math.max(0, num(raw.minIdleMs));
  const globalLast = num(state?.lastFireAt);
  // 仅处于目标级冷却/提频时按该目标的折算间隔约束；普通目标沿用 minIdleMs，
  // 避免单个会话的反馈状态牵连其他会话的触发节拍。
  const cooling = fb.enabled && now < t.cooldownUntil;
  const warming = fb.enabled && now < t.warmUntil;
  if (globalLast > 0 && now - globalLast < idle && !warming) return 'idle';
  if (cooling || warming) {
    const factor = cooling ? fb.coolFactor : warming ? fb.warmFactor : 1;
    const interval = Math.max(30_000, num(raw.intervalMs) || DEFAULTS.intervalMs) * factor;
    const last = Math.max(num(state?.lastFireBySession?.[sessionId]), t.lastFireAt);
    const required = cooling ? interval : Math.min(idle, interval);
    if (last > 0 && now - last < required) return 'idle';
  }
  return '';
}

/** 顺延优先：曾在上一轮被跳过的目标排在最前，同组按最久未触发排序。 */
export function rankCandidates(candidates, state, now = Date.now()) {
  const deferred = obj(state?.deferred);
  return [...(candidates || [])].sort((a, b) => {
    const da = obj(deferred[a.sessionId]).at || 0;
    const db = obj(deferred[b.sessionId]).at || 0;
    const ga = da ? 0 : 1;
    const gb = db ? 0 : 1;
    if (ga !== gb) return ga - gb;
    if (ga === 0 && da !== db) return da - db;
    const wa = now < targetOf(state, a.sessionId).warmUntil ? 0 : 1;
    const wb = now < targetOf(state, b.sessionId).warmUntil ? 0 : 1;
    if (wa !== wb) return wa - wb;
    const la = num(state?.lastFireBySession?.[a.sessionId]) || 0;
    const lb = num(state?.lastFireBySession?.[b.sessionId]) || 0;
    if (la !== lb) return la - lb;
    return String(a.sessionId).localeCompare(String(b.sessionId));
  });
}

/** 按回复/未回复结算目标级连续计数，返回是否已进入目标级冷却或提频。 */
export function applyTargetFeedback(state, sessionId, outcome, fb, cfg, now = Date.now()) {
  if (!sessionId) return { cooling: false, warming: false };
  const t = targetOf(state, sessionId);
  if (outcome === 'reply') {
    const replies = t.consecutiveReplies + 1;
    let warmUntil = t.warmUntil;
    let warming = false;
    if (replies >= fb.warmAfterReplies) {
      warmUntil = now + Math.max(30 * 60_000, num(cfg?.intervalMs) || 30 * 60_000) * 2;
      patchTarget(state, sessionId, { consecutiveReplies: 0, consecutiveMisses: 0, warmUntil, cooldownUntil: 0 });
      warming = true;
    } else {
      patchTarget(state, sessionId, { consecutiveReplies: replies, consecutiveMisses: 0, warmUntil });
    }
    return { cooling: false, warming };
  }
  if (outcome === 'no-reply') {
    const misses = t.consecutiveMisses + 1;
    let cooldownUntil = t.cooldownUntil;
    let cooling = false;
    if (misses >= fb.coolAfterMisses) {
      cooldownUntil = now + fb.coolMs;
      patchTarget(state, sessionId, { consecutiveMisses: 0, consecutiveReplies: 0, cooldownUntil, warmUntil: 0 });
      cooling = true;
    } else {
      patchTarget(state, sessionId, { consecutiveMisses: misses, consecutiveReplies: 0, cooldownUntil });
    }
    return { cooling, warming: false };
  }
  return { cooling: false, warming: false };
}

/** 跳过原因面板数据：最近跳过记录 + 顺延队列 + 目标级反馈摘要。 */
export function skipPanel(state, now = Date.now()) {
  const skipLog = (Array.isArray(state?.skipLog) ? state.skipLog : []).slice(-12).reverse();
  const deferred = obj(state?.deferred);
  const queue = Object.entries(deferred)
    .map(([sessionId, v]) => ({ sessionId, at: num(v?.at), reason: String(v?.reason || ''), count: num(v?.count) }))
    .sort((a, b) => a.at - b.at);
  const byTarget = Object.keys(obj(state?.byTarget))
    .map((sessionId) => {
      const t = targetOf(state, sessionId);
      return {
        sessionId,
        dayCount: t.dayCount,
        consecutiveMisses: t.consecutiveMisses,
        consecutiveReplies: t.consecutiveReplies,
        status: now < t.cooldownUntil ? 'cooling' : now < t.warmUntil ? 'warming' : 'normal',
        cooldownUntil: t.cooldownUntil,
        warmUntil: t.warmUntil,
      };
    })
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { recent: skipLog, deferred: queue, byTarget };
}
