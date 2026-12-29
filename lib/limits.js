// lib/limits.js
// 设置页输入的边界与后端校验：所有持久化字段都在这张表里定范围，客户端原生属性只是第一道提示，真正拦截在 validatePatch。
// 客户端 lib/client.js 是独立打包的单文件，无法 import 本模块，INPUT_LIMITS 需与这里保持一致（test/verify.mjs 对表）。

export const LIMITS = Object.freeze({
  intervalMs: Object.freeze({ min: 30_000, max: 86_400_000, integer: true, factor: 60_000, unit: '分钟', label: '主动间隔' }),
  intervalJitter: Object.freeze({ min: 0, max: 0.5, integer: false, factor: 1, unit: '', label: '间隔随机幅度' }),
  minIdleMs: Object.freeze({ min: 0, max: 86_400_000, integer: true, factor: 60_000, unit: '分钟', label: '最小空闲' }),
  maxPerDay: Object.freeze({ min: 0, max: 1000, integer: true, factor: 1, unit: '次', label: '每天最多主动' }),
  maxPerTargetPerDay: Object.freeze({ min: 0, max: 20, integer: true, factor: 1, unit: '次', label: '单会话每天最多主动' }),
  replyWindowMs: Object.freeze({ min: 60_000, max: 86_400_000, integer: true, factor: 60_000, unit: '分钟', label: '等待回复' }),
  coolAfterMisses: Object.freeze({ min: 1, max: 10, integer: true, factor: 1, unit: '次', label: '连续无回复后冷却' }),
  coolMs: Object.freeze({ min: 60_000, max: 86_400_000, integer: true, factor: 60_000, unit: '分钟', label: '冷却时长' }),
  warmAfterReplies: Object.freeze({ min: 1, max: 10, integer: true, factor: 1, unit: '次', label: '连续回复后提频' }),
  maxChars: Object.freeze({ min: 20, max: 500, integer: true, factor: 1, unit: '字符', label: '每条最大字符' }),
  minChars: Object.freeze({ min: 4, max: 500, integer: true, factor: 1, unit: '字符', label: '每条最小字符' }),
  paceBaseMs: Object.freeze({ min: 0, max: 10_000, integer: true, factor: 1, unit: '毫秒', label: '基础停顿' }),
  pacePerCharMs: Object.freeze({ min: 0, max: 500, integer: true, factor: 1, unit: '毫秒', label: '每字打字时间' }),
  paceJitter: Object.freeze({ min: 0, max: 1, integer: false, factor: 1, unit: '', label: '节奏随机度' }),
  maxBubblesPerRound: Object.freeze({ min: 1, max: 10, integer: true, factor: 1, unit: '条', label: '单轮气泡预算' }),
  contextMessages: Object.freeze({ min: 1, max: 20, integer: true, factor: 1, unit: '条', label: '上下文条数' }),
  maxUnanswered: Object.freeze({ min: 0, max: 10, integer: true, factor: 1, unit: '次', label: '未回复上限' }),
  coolFactor: Object.freeze({ min: 1.1, max: 5, integer: false, factor: 1, unit: '倍', label: '冷却倍率' }),
  warmFactor: Object.freeze({ min: 0.3, max: 1, integer: false, factor: 1, unit: '倍', label: '提频倍率' }),
});

export const MOOD_MAX = 2000;
export const REMARK_MAX = 40;
export const QUIET_MAX_RANGES = 4;
export const QUIET_MAX_LEN = 64;
export const WX_FIELD_MAX = 256;
export const MAP_MAX_KEYS = 500;
export const KEY_MAX_LEN = 4096;
export const PREVIEW_MAX = 20_000;

const QUIET_RE = /^([01]?\d|2[0-3]):([0-5]\d)\s*[-–—~至]\s*([01]?\d|2[0-3]):([0-5]\d)$/;
const BOOLEAN_FIELDS = ['enabled', 'splitEnabled', 'humanPace', 'feedbackEnabled', 'sceneAware'];
const SCOPES = ['global', 'workspace', 'session'];
const MAP_FIELDS = ['workspaces', 'sessions'];
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 静默时段：空串或最多 4 段 HH:MM-HH:MM（可用逗号/分号分隔，支持跨午夜），返回规范化串或 { error }。 */
export function normalizeQuietHours(raw) {
  if (typeof raw !== 'string') return { error: '静默时段必须是文本' };
  const text = raw.trim();
  if (!text) return { value: '' };
  if (text.length > QUIET_MAX_LEN) return { error: `静默时段最多 ${QUIET_MAX_LEN} 个字符` };
  const tokens = text.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean);
  if (!tokens.length) return { value: '' };
  if (tokens.length > QUIET_MAX_RANGES) return { error: `静默时段最多 ${QUIET_MAX_RANGES} 段` };
  const out = [];
  for (const tok of tokens) {
    const m = QUIET_RE.exec(tok);
    if (!m) return { error: `静默时段格式应为 23:00-07:00（当前「${tok.length > 20 ? tok.slice(0, 20) + '…' : tok}」）` };
    const sh = m[1].padStart(2, '0');
    const eh = m[3].padStart(2, '0');
    if (sh === eh && m[2] === m[4]) return { error: `静默时段的开始和结束不能相同（${sh}:${m[2]}）` };
    out.push(`${sh}:${m[2]}-${eh}:${m[4]}`);
  }
  return { value: out.join(',') };
}

function rangeMessage(k, spec) {
  const lo = spec.factor === 1 ? spec.min : Number((spec.min / spec.factor).toFixed(4));
  const hi = spec.factor === 1 ? spec.max : Number((spec.max / spec.factor).toFixed(4));
  const unit = spec.unit ? ` ${spec.unit}` : '';
  const range = `${lo}–${hi}${unit}`;
  if (spec.factor !== 1) return `${spec.label}须为 ${range}之间（按毫秒存储）`;
  return `${spec.label}须为 ${range}之间的${spec.integer ? '整数' : '数字'}`;
}

function checkMap(value, name, current) {
  if (!isPlainObject(value)) return { error: `${name}必须是对象` };
  const keys = Object.keys(value);
  if (keys.length > MAP_MAX_KEYS) return { error: `${name}最多登记 ${MAP_MAX_KEYS} 项` };
  const out = {};
  for (const key of keys) {
    if (!key || key.length > KEY_MAX_LEN) return { error: `${name}的键不能为空且最多 ${KEY_MAX_LEN} 个字符` };
    if (RESERVED_KEYS.has(key)) return { error: `${name}包含不允许的键` };
    const v = value[key];
    if (v !== false && !isPlainObject(v)) return { error: `${name}的值只能是 false 或对象` };
    if (v === false) { out[key] = false; continue; }
    // 覆盖层会被 resolveConfig 合并进生效配置，必须和顶层走同一套范围、类型、格式与跨字段校验；层内不再接受嵌套登记表。
    if (Object.keys(v).some((field) => RESERVED_KEYS.has(field))) return { error: `${name}的覆盖层包含不允许的键` };
    const layer = validateFields(v, current, false);
    if (layer.errors.length) {
      const shown = key.length > 32 ? key.slice(0, 32) + '…' : key;
      return { error: `${name}「${shown}」不合法：${layer.errors.join('；')}` };
    }
    Object.defineProperty(out, key, { value: layer.clean, enumerable: true, writable: true, configurable: true });
  }
  return { value: out };
}

function checkWeixin(value) {
  if (!isPlainObject(value)) return { error: '微信投递配置必须是对象' };
  const out = {};
  if (Object.prototype.hasOwnProperty.call(value, 'enabled')) {
    if (typeof value.enabled !== 'boolean') return { error: '投递到微信开关必须是布尔值' };
    out.enabled = value.enabled;
  }
  for (const key of ['userId', 'sessionId']) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const s = value[key];
    if (typeof s !== 'string') return { error: `目标${key === 'userId' ? '微信用户 ID' : '会话 ID'}必须是文本` };
    if (s.length > WX_FIELD_MAX) return { error: `目标${key === 'userId' ? '微信用户 ID' : '会话 ID'}最多 ${WX_FIELD_MAX} 个字符` };
    out[key] = s;
  }
  return { value: out };
}

function validateFields(patch, current, allowMaps) {
  const errors = [];
  const clean = {};

  for (const [key, spec] of Object.entries(LIMITS)) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const v = patch[key];
    const okType = typeof v === 'number' && Number.isFinite(v) && (!spec.integer || Number.isInteger(v));
    if (!okType || v < spec.min || v > spec.max) {
      errors.push(rangeMessage(key, spec));
      continue;
    }
    clean[key] = v;
  }
  for (const key of BOOLEAN_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    if (typeof patch[key] !== 'boolean') { errors.push(`${key} 必须是布尔值`); continue; }
    clean[key] = patch[key];
  }
  if (allowMaps && Object.prototype.hasOwnProperty.call(patch, 'scope')) {
    if (!SCOPES.includes(patch.scope)) errors.push('生效范围只能是 global / workspace / session');
    else clean.scope = patch.scope;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'mood')) {
    if (typeof patch.mood !== 'string') errors.push('语气引导必须是文本');
    else {
      const mood = patch.mood.trim();
      if (Array.from(mood).length > MOOD_MAX) errors.push(`语气引导最多 ${MOOD_MAX} 个字符`);
      else clean.mood = mood;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'remark')) {
    if (typeof patch.remark !== 'string') errors.push('会话备注必须是文本');
    else {
      const remark = patch.remark.trim();
      if (Array.from(remark).length > REMARK_MAX) errors.push(`会话备注最多 ${REMARK_MAX} 个字符`);
      else clean.remark = remark;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'quietHours')) {
    const q = normalizeQuietHours(patch.quietHours);
    if (q.error) errors.push(q.error);
    else clean.quietHours = q.value;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'activeHours')) {
    const a = normalizeQuietHours(patch.activeHours);
    if (a.error) errors.push(a.error);
    else clean.activeHours = a.value;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'weixin')) {
    const w = checkWeixin(patch.weixin);
    if (w.error) errors.push(w.error);
    else clean.weixin = w.value;
  }
  if (allowMaps) {
    for (const key of MAP_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      // 同包顶层更新先与 current 合并，再校验覆盖层，避免如 maxChars 同包放宽到 500 而层内 minChars=500 被旧值 42 误拒。
      const r = checkMap(patch[key], key === 'workspaces' ? '工作区登记' : '会话登记', { ...current, ...clean });
      if (r.error) errors.push(r.error);
      else clean[key] = r.value;
    }
  }

  if (!errors.length) {
    const effMax = Object.prototype.hasOwnProperty.call(clean, 'maxChars') ? clean.maxChars : Number(current.maxChars);
    const effMin = Object.prototype.hasOwnProperty.call(clean, 'minChars') ? clean.minChars : Number(current.minChars);
    if (Number.isFinite(effMax) && Number.isFinite(effMin) && effMin > effMax) {
      errors.push('每条最小字符不能大于每条最大字符');
    }
  }
  return { errors, clean };
}

/**
 * 校验一次配置补丁。未知字段忽略（保持原有行为）；任一已知字段不合法则整包拒绝，不做静默截断。
 * @param {object} patch 客户端提交的 {字段: 值}
 * @param {object} current 当前生效配置（用于跨字段校验，如最小字符 ≤ 最大字符）
 * @returns {{ok:true,value:object}|{ok:false,error:string,errors:string[]}}
 */
export function validatePatch(patch, current = {}) {
  if (!isPlainObject(patch)) return { ok: false, error: 'expected { patch: {...} }', errors: ['patch 必须是对象'] };
  const { errors, clean } = validateFields(patch, current, true);
  if (errors.length) return { ok: false, error: errors.join('；'), errors };
  return { ok: true, value: clean };
}
