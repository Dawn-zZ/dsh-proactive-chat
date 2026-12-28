// lib/split.js
// 语义拆条：把一段 AI 回复拆成若干条「像真人一条条发」的短消息。
// 规则：按句末标点切、引号内不切、短句合并、超长句按逗号二次切。
// 确定性实现（不做概率合并），可控可测。

const OPEN_Q = ['“', '‘', '「', '『', '《', '（', '【', '〔', '〖'];
const CLOSE_Q = ['”', '’', '」', '』', '》', '）', '】', '〕', '〗'];
const SENTENCE_END = ['。', '！', '？', '；', '!', '?', ';', '～'];
const CLAUSE = ['，', '、', ',', '：', ':'];

function qDelta(ch) {
  if (OPEN_Q.includes(ch)) return 1;
  if (CLOSE_Q.includes(ch)) return -1;
  return 0;
}

function splitByBlankLine(text) {
  // 空行 = 强分段；单个换行也保留为断句线索，避免模型按短句换行后被合并成一坨。
  return String(text)
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 按句末标点切成句子，引号/括号内的标点不切。
function splitSentences(text) {
  const out = [];
  let buf = '';
  let depth = 0;
  for (const ch of text) {
    buf += ch;
    const d = qDelta(ch);
    if (d > 0) depth += d;
    else if (d < 0 && depth > 0) depth -= 1;
    if (SENTENCE_END.includes(ch) && depth === 0) {
      out.push(buf);
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf);
  return out;
}

// 单个超长句按逗号/顿号二次切，仍过长则硬切。
function splitLong(sentence, maxChars) {
  if (sentence.length <= maxChars) return [sentence];
  const rough = [];
  let buf = '';
  let depth = 0;
  for (const ch of sentence) {
    buf += ch;
    const d = qDelta(ch);
    if (d > 0) depth += d;
    else if (d < 0 && depth > 0) depth -= 1;
    if (CLAUSE.includes(ch) && depth === 0 && buf.length >= maxChars * 0.5) {
      rough.push(buf);
      buf = '';
    }
  }
  if (buf.trim()) rough.push(buf);

  const out = [];
  for (let piece of rough) {
    if (piece.length <= maxChars) {
      out.push(piece);
      continue;
    }
    // 仍超长：按 maxChars 硬切，尽量不留下孤字
    while (piece.length > maxChars) {
      out.push(piece.slice(0, maxChars));
      piece = piece.slice(maxChars);
    }
    if (piece.trim()) out.push(piece);
  }
  return out.filter(Boolean);
}

// 贪心合并短句：每条尽量落在 [minChars, maxChars]。
function mergeShort(sents, minChars, maxChars) {
  const out = [];
  let buf = '';
  for (const s of sents) {
    if (!buf) {
      buf = s;
      continue;
    }
    const cand = buf + s;
    if (cand.length <= maxChars) {
      buf = cand;
    } else if (buf.length < minChars) {
      // 当前条太短，即使略超也并进去，避免碎成单字
      buf = cand;
    } else {
      out.push(buf);
      buf = s;
    }
  }
  if (buf.trim()) out.push(buf);
  return out;
}

/**
 * 把一段回复拆成多条。
 * @param {string} text
 * @param {{maxChars?:number, minChars?:number}} opts
 * @returns {string[]}
 */
export function splitReply(text, opts = {}) {
  const maxChars = Math.max(20, Number(opts.maxChars) || 180);
  const minChars = Math.max(4, Math.min(Number(opts.minChars) || 15, maxChars));
  if (!text || !String(text).trim()) return [];

  const result = [];
  for (const block of splitByBlankLine(text)) {
    const sents = splitSentences(block).flatMap((s) => splitLong(s, maxChars));
    result.push(...mergeShort(sents, minChars, maxChars));
  }
  return result.map((s) => s.trim()).filter(Boolean);
}

export default splitReply;

/* ------------------------------------------------------------------ *
 * 投递前净化：过滤空气泡、超短碎片并入相邻条。
 * ------------------------------------------------------------------ */
const EMPTY_OR_STAGE = /^(?:[.。!！?？,，、;；:：~～…·\s「」『』“”‘’()（）[\]【】]+|(?:我)?没什么(?:想)?说的|（[^）]{0,20}）|\([^)]{0,20}\))$/;

/**
 * @param {string[]} segs
 * @param {{maxChars?:number, minFragment?:number}} opts
 * @returns {string[]}
 */
export function sanitizeSegments(segs, opts = {}) {
  const maxChars = Math.max(20, Number(opts.maxChars) || 180);
  const minFragment = Math.max(2, Number(opts.minFragment) || 6);
  const clean = (segs || []).map((s) => String(s || '').trim())
    .filter((s) => s && !EMPTY_OR_STAGE.test(s));
  if (!clean.length) return [];

  const len = (s) => Array.from(s).length;
  const out = [];
  for (const s of clean) {
    if (out.length && len(s) < minFragment) {
      const prev = out[out.length - 1];
      const cand = prev + s;
      if (len(cand) <= maxChars) { out[out.length - 1] = cand; continue; }
    }
    out.push(s);
  }
  // 末条仍过短时向前并入，避免末尾单独蹦出「嗯」「哈哈」
  if (out.length > 1 && len(out[out.length - 1]) < minFragment) {
    const last = out.pop();
    const prev = out[out.length - 1];
    if (len(prev + last) <= maxChars) out[out.length - 1] = prev + last;
    else out.push(last);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 拟真打字节奏：把「一条条匀速发」变成「像拿着手机一句句打」。
 * 不依赖模型输出格式，纯发送层演：按字数算打字时间 → 看句尾/开头标点
 * 决定喘气还是紧接 → 加随机抖动。关掉 humanPace 时退回固定 300ms。
 * ------------------------------------------------------------------ */

// 句末/句中停顿的语气标记（句尾算「这话说完了」，句中算「还在想」）
const REFLECTIVE_END = ['？', '?', '……', '···', '…', '～', '~', '嗯', '呢', '吗', '吧'];
const CONTINUE_END = ['，', '、', ',', '：', ':'];
const BURST_START = ['诶', '哎', '啊', '哦', '等等', '不是', '哈哈', '嘿嘿', '对', '嗯', '靠', '我去', '真的', '说真的', '不过', '其实'];
const PAUSE_START = ['然后', '接着', '话说', '对了', '结果', '所以', '但是', '不过', '其实', '说起来'];
const PAUSE_WORDS = ['……', '···', '…'];

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function endsWithAny(s, arr) {
  return arr.some((x) => s.endsWith(x));
}

function startsWithAny(s, arr) {
  return arr.some((x) => s.startsWith(x));
}

/**
 * 按一条消息的内容给出「下一条之前的停顿」（毫秒）。
 * @param {string} text 当前这条（已发/将发）
 * @param {string} next 下一条（可为 '' 表示最后一条）
 * @param {{baseDelayMs?:number, perCharMs?:number, jitterRatio?:number}} opts
 */
export function delayBeforeNext(text, next = '', opts = {}) {
  const base = Math.max(0, Number(opts.baseDelayMs) || 220);
  const perChar = Math.max(0, Number(opts.perCharMs) || 14);
  const jitter = Math.max(0, Number(opts.jitterRatio) || 0.3);
  const len = Array.from(String(text || '')).length;
  let d = base + len * perChar; // 打字时间：长句自然慢

  // 句尾语气：省略号/问号/语气词 = 在想着，多喘会
  if (endsWithAny(text, REFLECTIVE_END)) d += rand(360, 760);
  // 句尾是逗号 = 还在继续说，紧接
  else if (endsWithAny(text, CONTINUE_END)) d *= 0.45;

  // 下一条开头是语气词/转折 = 卖个关子
  if (next && startsWithAny(next, BURST_START)) d += rand(180, 420);
  if (next && startsWithAny(next, PAUSE_START)) d += rand(220, 520);
  // 下一条以省略号开头 = 犹豫
  if (next && startsWithAny(next, PAUSE_WORDS)) d += rand(300, 700);

  // 随机抖动，避免节奏可预测
  d *= 1 + (Math.random() * 2 - 1) * jitter;

  // 天花板：别真让人等太久（最多 3.2s）
  return Math.max(60, Math.min(3200, Math.round(d)));
}

/**
 * 为整段拆条结果规划节奏，返回 [{text, pauseMs}]。
 * pauseMs = 发完这条后、发下一条前的等待；最后一条为 0。
 */
export function planDelivery(segments, opts = {}) {
  return (segments || []).map((text, i) => ({
    text,
    pauseMs: i < segments.length - 1 ? delayBeforeNext(text, segments[i + 1], opts) : 0,
  }));
}
