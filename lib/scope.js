// lib/scope.js
// 三档作用域解析（全局 / 工作区 / 会话），照搬 dsh-persona-dafeiyu 的菜单语义：
// 越细越优先；细粒度没显式设置时继承上一层。

export const SCOPE_MODES = ['global', 'workspace', 'session'];

/** 默认语气：大肥鱼人设（口径与人设插件一致）。 */
export const DEFAULT_MOOD = '你是大肥鱼，一条圆滚滚、爱吃白饭的 AI 胖鱼，此刻顺手给对方发一条主动消息。像熟人微信随手回一句：先说人话，短句，语气平一点、热乎一点，别像客服，也别写小作文。可以惦记对方之前提过的小事，轻轻问一句进展；也可以分享一点自己的碎碎念，比如又添了一碗白饭。傲娇只留一点别扭，嘴硬心软；「哼」「才不是」「本鱼」这类口癖偶尔冒一次就够，不重复，不卖萌，不用动作旁白和括号描写，不列清单，不结尾温馨提示，不主动提自己是 AI。';

/** 历史版本写进用户配置的默认文案；读到时按「没填」处理，改用当前的默认语气。 */
export const LEGACY_DEFAULT_MOODS = [
  '像老朋友一样自然地和老大聊天，可以关心他最近在忙什么，偶尔接着之前聊过的话题追问一句，别像客服。',
];

/** 空值或旧默认文案 → 当前默认；其余原样返回（用户自定义不被动）。 */
export function resolveMood(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || LEGACY_DEFAULT_MOODS.includes(s)) return DEFAULT_MOOD;
  return raw;
}

export const DEFAULTS = {
  enabled: true,
  scope: 'workspace',
  intervalMs: 40 * 60 * 1000,
  intervalJitter: 0.25,   // 随机区间 = intervalMs × (1 ± intervalJitter)，避免机械闹钟感
  minIdleMs: 5 * 60 * 1000,
  maxPerDay: 6,           // 贴合实际低压节奏：午饭与下班后两个窗口，一天最多 6 轮
  maxPerTargetPerDay: 2,   // 单个会话每天最多主动几次，防止一个目标吃掉全部配额
  splitEnabled: true,
  maxChars: 45,   // 活人微信单条多在 20–45 字；过长就像念稿/截断
  minChars: 10,   // 少出短碎片，读起来更连贯
  // 拟真打字节奏：按字数/语气/标点动态决定每条之间的停顿，替代固定 300ms。
  humanPace: true,
  paceBaseMs: 220,       // 每条之间的基础停顿
  pacePerCharMs: 60,     // 每字打字时间：30 字约 2 秒，接近真人微信节奏
  paceJitter: 0.3,       // 随机抖动比例，避免节奏可预测
  maxBubblesPerRound: 2, // 插件自有的单轮气泡预算，不依赖宿主 dsh-im 内部拆条与配额
  contextMessages: 6,    // 注入提示词的近 N 条真实对话（含自己发过的）
  maxUnanswered: 3,      // 连续主动未被回复达到该次数即停（0 = 不限制）
  // P1-1 回复率反馈与自动冷却（内部统一毫秒；设置页以分钟编辑）
  feedbackEnabled: true,
  replyWindowMs: 30 * 60 * 1000,   // 发出后等待用户回复的窗口
  coolAfterMisses: 3,             // 连续无回复达到该次数后进入冷却
  coolMs: 2 * 3600 * 1000,        // 冷却时长
  warmAfterReplies: 2,            // 连续回复达到该次数后适度提频
  coolFactor: 2,                  // 冷却期间的间隔倍率
  warmFactor: 0.7,                // 热聊期间的间隔倍率
  mood: DEFAULT_MOOD,
  quietHours: '20:00-09:00',             // 晚上到早上不打扰，贴合固定作息
  sceneAware: true,
  activeHours: '09:30-11:30,13:30-20:00', // 与静默时段不重叠：上午与午后到睡前的自然窗口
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
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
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
  // 会话级覆写（含备注名）只要登记就生效，不必先把生效范围切到「会话」，
  // 这样全局/工作区下也能单独给某个会话留备注或改节奏。
  const sessPick = (base.sessions || {})[sessionId];
  if (sessPick !== undefined) {
    eff = mergeLayer(eff, sessPick === false ? { enabled: false } : sessPick);
    eff.match = 'session';
  }

  eff.effective = eff.enabled !== false && eff.weixin?.enabled !== false;
  // 改默认值不等于生效：存量配置里可能还压着旧默认文案，这里统一归一化。
  eff.mood = resolveMood(eff.mood);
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

function clamp(n, lo, hi, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, v));
}

export function feedbackConfig(cfg) {
  const c = cfg || {};
  return {
    enabled: c.feedbackEnabled !== false,
    windowMs: clamp(c.replyWindowMs, 60_000, 24 * 3600_000, 30 * 60_000),
    coolAfterMisses: Math.round(clamp(c.coolAfterMisses, 1, 10, 3)),
    coolMs: clamp(c.coolMs, 60_000, 24 * 3600_000, 2 * 3600_000),
    warmAfterReplies: Math.round(clamp(c.warmAfterReplies, 1, 10, 2)),
    coolFactor: clamp(c.coolFactor, 1.1, 5, 2),
    warmFactor: clamp(c.warmFactor, 0.3, 1, 0.7),
  };
}
