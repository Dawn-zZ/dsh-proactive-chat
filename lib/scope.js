// lib/scope.js
// 三档作用域解析（全局 / 工作区 / 会话），照搬 dsh-persona-dafeiyu 的菜单语义：
// 越细越优先；细粒度没显式设置时继承上一层。

export const SCOPE_MODES = ['global', 'workspace', 'session'];

export const DEFAULTS = {
  enabled: false,
  scope: 'global',
  intervalMs: 30 * 60 * 1000,
  minIdleMs: 5 * 60 * 1000,
  maxPerDay: 8,
  splitEnabled: true,
  maxChars: 42,   // 活人微信单条多在 20–45 字；过长就像念稿/截断
  minChars: 8,
  // 拟真打字节奏：按字数/语气/标点动态决定每条之间的停顿，替代固定 300ms。
  humanPace: true,
  paceBaseMs: 220,       // 每条之间的基础停顿
  pacePerCharMs: 14,     // 每字打字时间（长句自然慢）
  paceJitter: 0.3,       // 随机抖动比例，避免节奏可预测
  mood: '像老朋友一样自然地和老大聊天，可以关心他最近在忙什么，偶尔接着之前聊过的话题追问一句，别像客服。',
  quietHours: '',
  workspaces: {},
  sessions: {},
  weixin: {
    enabled: true,
    userId: '',
    sessionId: '',
  },
};

export function cwdOf(context) {
  try {
    return context?.agent?.session?.header?.cwd || '';
  } catch {
    return '';
  }
}

export function sessionIdOf(context) {
  try {
    return context?.agent?.session?.header?.id || '';
  } catch {
    return '';
  }
}

function mergeLayer(base, layer) {
  if (!layer || typeof layer !== 'object') return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(layer)) {
    if (v === undefined) continue;
    if (k === 'weixin' && v && typeof v === 'object') {
      out.weixin = { ...(out.weixin || {}), ...v };
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 按 runtime 的 cwd/sessionId 解析出实际生效配置。
 * 返回 { ...config, effective:boolean, match:'global'|'workspace'|'session' }。
 */
export function resolveConfig(config, runtime = {}) {
  const base = mergeLayer(DEFAULTS, config || {});
  const cwd = runtime.cwd || '';
  const sessionId = runtime.sessionId || '';

  let eff = { ...base, match: 'global' };
  const mode = SCOPE_MODES.includes(base.scope) ? base.scope : 'global';

  if (mode === 'workspace' || mode === 'session') {
    const wsPick = (base.workspaces || {})[cwd];
    if (wsPick !== undefined) eff = mergeLayer(eff, wsPick === false ? { enabled: false } : wsPick);
    if (mode === 'workspace') eff.match = 'workspace';
  }
  if (mode === 'session') {
    const sessPick = (base.sessions || {})[sessionId];
    if (sessPick !== undefined) {
      eff = mergeLayer(eff, sessPick === false ? { enabled: false } : sessPick);
    }
    eff.match = 'session';
  }

  eff.effective = eff.enabled !== false && eff.weixin?.enabled !== false;
  return eff;
}

/** 判断当前时刻是否落在静默时段。quietHours 形如 "23:00-07:00"（本地时区）。 */
export function inQuietHours(quietHours, now = new Date()) {
  if (!quietHours || typeof quietHours !== 'string') return false;
  const ranges = quietHours.split(',').map((s) => s.trim()).filter(Boolean);
  const mins = now.getHours() * 60 + now.getMinutes();
  for (const r of ranges) {
    const m = r.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (!m) continue;
    const a = Number(m[1]) * 60 + Number(m[2]);
    const b = Number(m[3]) * 60 + Number(m[4]);
    if (a <= b) {
      if (mins >= a && mins < b) return true;
    } else if (mins >= a || mins < b) {
      return true; // 跨午夜
    }
  }
  return false;
}
