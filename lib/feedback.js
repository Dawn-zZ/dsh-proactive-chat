// lib/feedback.js
// P1-1 回复率反馈与自动冷却：从会话事件流判定「发出后用户是否回复」，
// 连续无回复自动降频/冷却，热聊连续回复则适度提频。纯逻辑 + 状态读写，便于单测。

import { DEFAULTS, feedbackConfig } from './scope.js';
import { appendEvent, writeState } from './state.js';
import { applyTargetFeedback, skipPanel, targetOf } from './targets.js';

export { feedbackConfig };

function textChars(message) {
  const content = message?.content;
  if (typeof content === 'string') return Array.from(content).length;
  if (!Array.isArray(content)) return 0;
  return content.filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .reduce((n, p) => n + Array.from(p.text).length, 0);
}

/**
 * 在会话事件里找「本轮主动发出之后」的真实用户回复。
 * 排除主动提示自身（同 promptId）与自动续写回声；时间窗由调用方校验。
 */
export function findUserReply(events, pending) {
  for (const e of events || []) {
    if (!e || e.type !== 'user/message') continue;
    if ((Number(e.seq) || 0) <= (Number(pending.afterSeq) || 0)) continue;
    const data = e.data || {};
    if (pending.promptId && data.id === pending.promptId) continue;
    if (data.source?.kind === 'auto-continue' || data.source?.kind === 'proactive') continue;
    const at = Number.isFinite(e.time) ? e.time : 0;
    if (at < (Number(pending.at) || 0) - 1000) continue;
    return {
      seq: Number(e.seq) || 0,
      at,
      chars: textChars(data),
      kind: data.source?.kind || 'user',
    };
  }
  return null;
}

/**
 * 结算所有待判定发送。lookupEvents(sessionId) 返回该会话的事件数组（可异步）。
 * 返回 { changed, resolved }；每种结算都会追加 send—reply 事件流记录。
 */
export async function resolvePending(state, lookupEvents, cfg, now = Date.now()) {
  const fb = feedbackConfig(cfg);
  if (!fb.enabled) return { changed: false, resolved: [] };
  const pending = Array.isArray(state.pending) ? state.pending : [];
  if (!pending.length) return { changed: false, resolved: [] };
  const remaining = [];
  const resolved = [];

  for (const p of pending) {
    const id = p.pendingId || `${p.at}-${p.sessionId}`;
    let events = [];
    try { events = (await lookupEvents(p.sessionId)) || []; }
    catch { events = []; }
    const reply = findUserReply(events, p);
    if (reply && reply.at <= (Number(p.at) || 0) + fb.windowMs) {
      const delayMs = Math.max(0, reply.at - (Number(p.at) || 0));
      state.consecutiveReplies = (Number(state.consecutiveReplies) || 0) + 1;
      state.consecutiveMisses = 0;
      const targetFb = applyTargetFeedback(state, p.sessionId, 'reply', fb, cfg, now);
      const globalWarm = state.consecutiveReplies >= fb.warmAfterReplies;
      const warmUntil = globalWarm
        ? now + Math.max(30 * 60_000, Number(cfg?.intervalMs) || DEFAULTS.intervalMs) * 2
        : (Number(state.warmUntil) || 0);
      if (targetFb.warming) {
        appendEvent(state, {
          type: 'skip', pendingId: id, sessionId: p.sessionId, reason: 'feedback-warm',
          detail: { scope: 'target', consecutiveReplies: fb.warmAfterReplies, warmUntil: targetOf(state, p.sessionId).warmUntil, warmFactor: fb.warmFactor },
        });
      } else if (globalWarm && warmUntil > (Number(state.warmUntil) || 0)) {
        state.consecutiveReplies = 0;
        appendEvent(state, {
          type: 'skip', pendingId: id, sessionId: p.sessionId, reason: 'feedback-warm',
          detail: { scope: 'global', consecutiveReplies: fb.warmAfterReplies, warmUntil, warmFactor: fb.warmFactor },
        });
      }
      state.warmUntil = warmUntil;
      appendEvent(state, {
        type: 'reply', pendingId: id, sessionId: p.sessionId,
        replied: true, replyChars: reply.chars, replyDelayMs: delayMs,
        segments: p.segments || 0, model: p.model || '',
      });
      resolved.push({ pendingId: id, status: 'replied', replyChars: reply.chars, replyDelayMs: delayMs });
      continue;
    }

    if (now - (Number(p.at) || 0) >= fb.windowMs) {
      state.consecutiveMisses = (Number(state.consecutiveMisses) || 0) + 1;
      state.consecutiveReplies = 0;
      const targetFb = applyTargetFeedback(state, p.sessionId, 'no-reply', fb, cfg, now);
      appendEvent(state, {
        type: 'skip', pendingId: id, sessionId: p.sessionId, reason: 'no-reply',
        replied: false, segments: p.segments || 0, model: p.model || '',
        detail: {
          consecutiveMisses: state.consecutiveMisses,
          targetConsecutiveMisses: targetOf(state, p.sessionId).consecutiveMisses,
          windowMs: fb.windowMs,
        },
      });
      // 目标级连续未回复只冷却该会话；全局连续未回复达到阈值才打开全局冷却，互不牵连。
      if (targetFb.cooling) {
        appendEvent(state, {
          type: 'skip', pendingId: id, sessionId: p.sessionId, reason: 'target-cooldown',
          detail: { scope: 'target', coolMs: fb.coolMs, coolUntil: targetOf(state, p.sessionId).cooldownUntil, coolFactor: fb.coolFactor },
        });
      }
      const globalCooling = state.consecutiveMisses >= fb.coolAfterMisses;
      if (globalCooling) {
        state.cooldownUntil = now + fb.coolMs;
        state.consecutiveMisses = 0;
        appendEvent(state, {
          type: 'skip', pendingId: id, sessionId: p.sessionId, reason: 'auto-cooldown',
          detail: { scope: 'global', coolMs: fb.coolMs, coolUntil: state.cooldownUntil, coolFactor: fb.coolFactor },
        });
      }
      resolved.push({ pendingId: id, status: globalCooling ? 'auto-cooldown' : targetFb.cooling ? 'target-cooldown' : 'no-reply' });
      continue;
    }
    remaining.push(p);
  }

  state.pending = remaining;
  if (resolved.length) writeState(state);
  return { changed: resolved.length > 0, resolved };
}

/** 按全局与目标级冷却/热聊状态折算实际触发间隔（毫秒），下限 30 秒。 */
export function effectiveInterval(raw, state, now = Date.now(), sessionId = '') {
  const fb = feedbackConfig(raw);
  let interval = Math.max(30_000, Number(raw?.intervalMs) || DEFAULTS.intervalMs);
  if (fb.enabled) {
    const t = sessionId ? targetOf(state, sessionId) : null;
    const cooling = Number(state?.cooldownUntil) > now || Number(t?.cooldownUntil) > now;
    const warming = Number(state?.warmUntil) > now || Number(t?.warmUntil) > now;
    if (cooling) interval = interval * fb.coolFactor;
    else if (warming) interval = interval * fb.warmFactor;
  }
  return Math.round(interval);
}

/** 设置页展示用的反馈摘要，口径与事件流同源。 */
export function feedbackSummary(state, cfg, now = Date.now()) {
  const fb = feedbackConfig(cfg);
  const events = Array.isArray(state?.events) ? state.events : [];
  const byPending = new Map();
  for (const e of events) {
    if (!e?.pendingId) continue;
    if (e.type === 'send') byPending.set(e.pendingId, { status: 'pending', at: e.at });
    else if (e.type === 'reply') byPending.set(e.pendingId, {
      status: 'replied', at: e.at, replyChars: Number(e.replyChars) || 0,
      replyDelayMs: Number(e.replyDelayMs) || 0,
    });
    else if (e.type === 'skip' && (e.reason === 'no-reply' || e.reason === 'sent-failed')) {
      byPending.set(e.pendingId, { status: 'no-reply', at: e.at });
    }
  }
  const all = [...byPending.values()].filter((x) => x.status !== 'pending');
  const recent = all.slice(-10);
  const rate = (list) => {
    if (!list.length) return null;
    return Math.round(list.filter((x) => x.status === 'replied').length / list.length * 100);
  };
  const delays = all.filter((x) => x.status === 'replied' && x.replyDelayMs > 0)
    .map((x) => x.replyDelayMs);
  const cooling = fb.enabled && Number(state?.cooldownUntil) > now;
  const warming = fb.enabled && !cooling && Number(state?.warmUntil) > now;
  const byTarget = skipPanel(state, now).byTarget;
  const targetCooling = byTarget.some((t) => t.status === 'cooling');
  return {
    enabled: fb.enabled,
    status: !fb.enabled ? 'off' : cooling ? 'cooling' : warming ? 'warming' : 'normal',
    total: all.length,
    replied: all.filter((x) => x.status === 'replied').length,
    missed: all.filter((x) => x.status === 'no-reply').length,
    replyRate: rate(all),
    recentReplyRate: rate(recent),
    avgReplyDelayMs: delays.length ? Math.round(delays.reduce((a, b) => a + b, 0) / delays.length) : 0,
    consecutiveMisses: Number(state?.consecutiveMisses) || 0,
    consecutiveReplies: Number(state?.consecutiveReplies) || 0,
    pendingCount: Array.isArray(state?.pending) ? state.pending.length : 0,
    coolAfterMisses: fb.coolAfterMisses,
    coolUntil: Number(state?.cooldownUntil) || 0,
    warmUntil: Number(state?.warmUntil) || 0,
    windowMs: fb.windowMs,
    coolMs: fb.coolMs,
    coolFactor: fb.coolFactor,
    warmFactor: fb.warmFactor,
    effectiveIntervalMs: effectiveInterval(cfg, state, now),
    targetCooling,
    byTarget,
  };
}
