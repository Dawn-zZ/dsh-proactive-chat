// lib/delivery.js
// 插件自有投递预算与节奏：只使用宿主 dshIm.listBots / dshIm.send 的最窄发送契约，
// 自己管每条气泡、单轮上限、合并、重试与插话停发，不依赖 dsh-im 内部 reply-outbox / 气泡预算实现。
// 这样宿主升级拆条逻辑时，主动聊天的投递行为不会被改掉。

export const RETRYABLE_CODES = new Set(['channel-rate-limit']);
export const STOP_CODES = /channel-permission|invalid-target|bot-not-connected/;

function stepText(s) {
  return typeof s === 'string' ? s : String(s?.text || '');
}
function stepPause(s) {
  return typeof s === 'string' ? 0 : Math.max(0, Number(s?.pauseMs) || 0);
}

/**
 * 按插件自有预算把拆条结果合并成不超过 maxBubbles 条。
 * 连续相邻段按位置等分归组，保持语义顺序、不静默丢内容；组内停顿累加到该条末尾。
 * @param {Array<string|{text:string,pauseMs?:number}>} steps
 * @param {number} maxBubbles 1–10
 * @returns {{steps:Array<{text:string,pauseMs:number}>, merged:number, original:number, maxChars:number}}
 */
export function budgetSteps(steps, maxBubbles = 3) {
  const list = (Array.isArray(steps) ? steps : [])
    .map((s) => ({ text: stepText(s).trim(), pauseMs: stepPause(s) }))
    .filter((s) => s.text);
  const budget = Math.max(1, Math.min(10, Math.floor(Number(maxBubbles)) || 3));
  if (list.length <= budget) {
    return { steps: list, merged: 0, original: list.length, maxChars: Math.max(0, ...list.map((s) => Array.from(s.text).length)) };
  }
  const n = list.length;
  const groups = [];
  for (let g = 0; g < budget; g += 1) {
    const from = Math.floor(g * n / budget);
    const to = Math.max(from + 1, Math.floor((g + 1) * n / budget));
    let text = '';
    let pauseMs = 0;
    for (let i = from; i < to; i += 1) {
      text += list[i].text;
      if (i < to - 1) pauseMs += list[i].pauseMs;
    }
    groups.push({ text, pauseMs: g < budget - 1 ? pauseMs : 0 });
  }
  return {
    steps: groups,
    merged: n - groups.length,
    original: n,
    maxChars: Math.max(0, ...groups.map((s) => Array.from(s.text).length)),
  };
}

export function planDeliveryWithBudget(steps, maxBubbles = 3) {
  return budgetSteps(steps, maxBubbles).steps;
}

/** 判断一次 send 失败是否值得退避重试一次。 */
export function isRetryableSendError(e) {
  const code = String(e?.code || '');
  if (RETRYABLE_CODES.has(code) || e?.status === 429) return true;
  return /rate.?limit|限流|too many requests|timeout|temporar/i.test(String(e?.message || e));
}

/** 致命通道错误：立即停止本轮余下气泡，避免重复撞墙。 */
export function isStopSendError(e) {
  return STOP_CODES.test(String(e?.code || ''));
}

/**
 * 逐条投递；返回 { ok, fails, stopped, results, planned, merged }。
 * opts: { maxBubbles, send(botId,draft,text), isInterrupted(), sleep(ms), retryDelayMs }
 */
export async function deliverBudgeted(steps, botId, draft, opts = {}) {
  const plan = budgetSteps(steps, opts.maxBubbles);
  const send = typeof opts.send === 'function'
    ? opts.send
    : (b, d, text) => opts.im.send(b, d, text);
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const results = [];
  let ok = 0;
  let fails = 0;
  let stopped = '';

  for (let i = 0; i < plan.steps.length; i += 1) {
    if (opts.isInterrupted?.()) {
      stopped = 'user-interrupted';
      break;
    }
    let sent = false;
    let error = '';
    let failCode = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await send(botId, draft, plan.steps[i].text);
        sent = true;
        break;
      } catch (e) {
        error = String(e?.message || e);
        failCode = String(e?.code || '');
        if (!isRetryableSendError(e) || attempt === 1) break;
        await sleep(Number(opts.retryDelayMs) || 800);
      }
    }
    if (sent) ok += 1; else fails += 1;
    results.push({
      index: i, sent, chars: Array.from(plan.steps[i].text).length,
      at: new Date().toISOString(),
      ...(sent ? {} : { error, code: failCode }),
    });
    if (!sent && isStopSendError({ code: failCode })) {
      stopped = 'channel-error';
      break;
    }
    if (plan.steps[i].pauseMs > 0) await sleep(plan.steps[i].pauseMs);
  }
  return { ok, fails, stopped, results, planned: plan.steps.length, merged: plan.merged, maxChars: plan.maxChars };
}
