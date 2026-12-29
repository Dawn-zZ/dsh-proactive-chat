// lib/state.js
// 主动聊天运行态持久化：日计数、上次触发、发送—回复事件流、投递回执。
// 与 config.json 分开存放，避免设置保存覆盖运行态；写入用临时文件 + rename 原子替换。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const NS = 'dsh-proactive-chat';
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.HOME || os.homedir(), '.dsh');
const STORAGE_DIR = path.join(DSH_HOME, 'storages', NS);
export const STATE_FILE = path.join(STORAGE_DIR, 'state.json');

const MAX_EVENTS = 200;
const MAX_RECEIPTS = 60;
const MAX_OPENINGS = 12;
const MAX_PENDING = 40;
const MAX_TARGETS = 60;
const MAX_DEFERRED = 60;
const MAX_SKIP_LOG = 40;

/** 本地自然日 YYYY-MM-DD，与 quietHours 的本地时间口径一致。 */
export function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function arr(v) { return Array.isArray(v) ? v : []; }
function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }

export function emptyState() {
  return {
    version: 1,
    dayKey: '',
    dayCount: 0,
    lastFireAt: 0,
    lastFireBySession: {},
    nextFireAt: 0,
    lastOpenings: [],
    events: [],
    receipts: [],
    pending: [],
    consecutiveMisses: 0,
    consecutiveReplies: 0,
    cooldownUntil: 0,
    warmUntil: 0,
    byTarget: {},
    deferred: {},
    skipLog: [],
  };
}

function cappedMap(v, max = MAX_TARGETS) {
  const o = obj(v);
  const entries = Object.entries(o).filter(([k]) => Boolean(k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype');
  return Object.fromEntries(entries.slice(-max));
}

export function readState() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); } catch { return emptyState(); }
  const base = emptyState();
  return {
    ...base,
    dayKey: typeof raw?.dayKey === 'string' ? raw.dayKey : '',
    dayCount: Number.isFinite(raw?.dayCount) && raw.dayCount >= 0 ? raw.dayCount : 0,
    lastFireAt: Number.isFinite(raw?.lastFireAt) ? raw.lastFireAt : 0,
    lastFireBySession: obj(raw?.lastFireBySession),
    nextFireAt: Number.isFinite(raw?.nextFireAt) ? raw.nextFireAt : 0,
    lastOpenings: arr(raw?.lastOpenings).slice(-MAX_OPENINGS),
    events: arr(raw?.events).slice(-MAX_EVENTS),
    receipts: arr(raw?.receipts).slice(-MAX_RECEIPTS),
    pending: arr(raw?.pending).slice(-MAX_PENDING),
    consecutiveMisses: Number.isFinite(raw?.consecutiveMisses) && raw.consecutiveMisses >= 0 ? raw.consecutiveMisses : 0,
    consecutiveReplies: Number.isFinite(raw?.consecutiveReplies) && raw.consecutiveReplies >= 0 ? raw.consecutiveReplies : 0,
    cooldownUntil: Number.isFinite(raw?.cooldownUntil) ? raw.cooldownUntil : 0,
    warmUntil: Number.isFinite(raw?.warmUntil) ? raw.warmUntil : 0,
    byTarget: cappedMap(raw?.byTarget, MAX_TARGETS),
    deferred: cappedMap(raw?.deferred, MAX_DEFERRED),
    skipLog: arr(raw?.skipLog).slice(-MAX_SKIP_LOG),
  };
}

export function writeState(state) {
  const clean = {
    version: 1,
    dayKey: typeof state.dayKey === 'string' ? state.dayKey : '',
    dayCount: Number.isFinite(state.dayCount) && state.dayCount >= 0 ? state.dayCount : 0,
    lastFireAt: Number.isFinite(state.lastFireAt) ? state.lastFireAt : 0,
    lastFireBySession: obj(state.lastFireBySession),
    nextFireAt: Number.isFinite(state.nextFireAt) ? state.nextFireAt : 0,
    lastOpenings: arr(state.lastOpenings).slice(-MAX_OPENINGS),
    events: arr(state.events).slice(-MAX_EVENTS),
    receipts: arr(state.receipts).slice(-MAX_RECEIPTS),
    pending: arr(state.pending).slice(-MAX_PENDING),
    consecutiveMisses: Number.isFinite(state.consecutiveMisses) && state.consecutiveMisses >= 0 ? state.consecutiveMisses : 0,
    consecutiveReplies: Number.isFinite(state.consecutiveReplies) && state.consecutiveReplies >= 0 ? state.consecutiveReplies : 0,
    cooldownUntil: Number.isFinite(state.cooldownUntil) ? state.cooldownUntil : 0,
    warmUntil: Number.isFinite(state.warmUntil) ? state.warmUntil : 0,
    byTarget: cappedMap(state.byTarget, MAX_TARGETS),
    deferred: cappedMap(state.deferred, MAX_DEFERRED),
    skipLog: arr(state.skipLog).slice(-MAX_SKIP_LOG),
  };
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n');
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* noop */ }
    throw e;
  }
  return clean;
}

/**
 * 发送—回复事件流：P0 落盘时就把结构定好，供后续回复率反馈与用量面板复用。
 * 字段：at, type('send'|'reply'|'skip'), dayKey, sessionId, replied, replyChars,
 *       replyDelayMs, model, segments, ok, fails, reason。
 */
export function appendEvent(state, event) {
  if (!event || typeof event !== 'object') return writeState(state);
  const entry = { at: new Date().toISOString(), dayKey: localDayKey(), ...event };
  state.events = [...arr(state.events), entry].slice(-MAX_EVENTS);
  return writeState(state);
}

/** 投递回执：一轮一次，含每条结果；设置页读取最近若干条。 */
export function appendReceipt(state, entry) {
  if (!entry || typeof entry !== 'object') return writeState(state);
  const record = { at: new Date().toISOString(), dayKey: localDayKey(), ...entry };
  state.receipts = [...arr(state.receipts), record].slice(-MAX_RECEIPTS);
  return writeState(state);
}

export function rememberOpening(state, text, sessionId = '') {
  const first = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!first) return;
  state.lastOpenings = [...arr(state.lastOpenings), {
    at: new Date().toISOString(), text: first, ...(sessionId ? { sessionId } : {}),
  }]
    .slice(-MAX_OPENINGS);
}

/** 给设置页展示的运行摘要（今日口径跟本地自然日，不做跨日瞬时补发）。 */
export function runtimeSummary(state, cfg) {
  const day = localDayKey();
  const recent = arr(state.receipts).filter((r) => r?.dayKey === day);
  const todaySent = recent.reduce((n, r) => n + (Number(r?.ok) || 0), 0);
  const todayFails = recent.reduce((n, r) => n + (Number(r?.fails) || 0), 0);
  const last = arr(state.receipts).at(-1) || null;
  const lastFailure = [...arr(state.receipts)].reverse()
    .find((r) => (Number(r?.fails) || 0) > 0 || r?.stopped);
  return {
    dayKey: day,
    dayCount: Number(state.dayCount) || 0,
    maxPerDay: Number(cfg?.maxPerDay) || 0,
    lastFireAt: Number(state.lastFireAt) || 0,
    todaySent,
    todayFails,
    lastDeliveryAt: last?.at || '',
    lastFailureReason: lastFailure
      ? (lastFailure.stopped || lastFailure.results?.find((x) => x?.error)?.error || '投递失败')
      : '',
    receipts: arr(state.receipts).slice(-12).reverse(),
    eventsCount: arr(state.events).length,
    nextFireAt: Number(state.nextFireAt) || 0,
  };
}
