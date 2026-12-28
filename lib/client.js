// dsh-proactive-chat / lib/client.js
// 设置页里的「主动聊天」配置菜单：host 桥读状态 / 提交，slot 渲染成 React 面板。
// 头部沿用大肥鱼人设插件的家族化设计语言；factory 保持无副作用，资源在 apply 内注册并返回 cleanup。
window.__ModuleLoader__.load({
  id: 'dsh-proactive-chat',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    const NS = 'proactiveChat';
    const SECTION_ID = 'dsh-proactive-chat';
    const STATUS_PATH = '/api/dsh-proactive-chat/status';
    const MUTATE_PATH = '/api/dsh-proactive-chat/mutate';
    const PREVIEW_PATH = '/api/dsh-proactive-chat/preview';
    const RELOAD_PATH = '/api/dsh-proactive-chat/reload';
    const EVENTS_PATH = '/api/dsh-proactive-chat/events';
    const GITHUB_URL = 'https://github.com/Dawn-zZ/dsh-proactive-chat';
    const STYLE_ID = 'dsh-proactive-chat-hover-styles';
    // 本插件自己的图标：与 icon.svg 同源（绿色对话气泡），不再借用大肥鱼人设头像。
    const LOGO_DATA_URI = 'data:image/svg+xml;charset=utf-8,%3Csvg%20width%3D%2236%22%20height%3D%2236%22%20viewBox%3D%220%200%2036%2036%22%20fill%3D%22none%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%0A%20%20%3Cdefs%3E%0A%20%20%20%20%3ClinearGradient%20id%3D%22pcb%22%20x1%3D%227%22%20y1%3D%228%22%20x2%3D%2227%22%20y2%3D%2227%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%20%20%20%20%20%20%3Cstop%20stop-color%3D%22%235FD8A0%22%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%221%22%20stop-color%3D%22%2312A173%22%2F%3E%0A%20%20%20%20%3C%2FlinearGradient%3E%0A%20%20%3C%2Fdefs%3E%0A%20%20%3Cpath%20d%3D%22M8%2010.5C8%208.6%209.6%207%2011.5%207H24.5C26.4%207%2028%208.6%2028%2010.5V21.5C28%2023.4%2026.4%2025%2024.5%2025H16.8L11.3%2029C10.5%2029.6%209.4%2029%209.4%2028V25H11.5C9.6%2025%208%2023.4%208%2021.5V10.5Z%22%20fill%3D%22url(%23pcb)%22%2F%3E%0A%20%20%3Cpath%20d%3D%22M13%2015.5H23M13%2019.5H19.5%22%20stroke%3D%22%23FFFFFF%22%20stroke-width%3D%222%22%20stroke-linecap%3D%22round%22%20opacity%3D%220.95%22%2F%3E%0A%20%20%3Cpath%20d%3D%22M27%206.5C29%207.8%2030%2010.1%2030%2012.5%22%20stroke%3D%22%2312A173%22%20stroke-width%3D%221.8%22%20stroke-linecap%3D%22round%22%20opacity%3D%220.8%22%2F%3E%0A%20%20%3Cpath%20d%3D%22M28%204C31%205.7%2033%208.8%2033%2012.2%22%20stroke%3D%22%2312A173%22%20stroke-width%3D%221.8%22%20stroke-linecap%3D%22round%22%20opacity%3D%220.5%22%2F%3E%0A%3C%2Fsvg%3E';

    const zh = {
      nav: '主动聊天',
      title: '主动聊天',
      intro: '让大肥鱼在空闲时主动找老大聊天、把回复拆成多条小消息。设置即时生效，无需重启。',
      loading: '正在读取配置…',
      loadFail: '读取配置失败',
      reload: '重新读取',
      reloadPlugin: '重载插件',
      reloading: '重载中…',
      reloadPluginFail: '重载失败',
      reloadPluginDone: '已重载，正在同步设置',
      helpFeedback: '帮助与反馈 · 前往 GitHub',
      enabled: '已启用',
      inactiveStatus: '已停用',
      save: '保存设置',
      saving: '保存中…',
      saved: '已保存',
      savedState: '所有改动已保存',
      unsaved: '有未保存的改动',
      saveFail: '保存失败',
      general: '基本',
      enabledLabel: '启用主动聊天',
      enabledHint: '关掉后定时唤醒完全停止，不会主动发消息。',
      scope: '生效范围',
      scopeHintGlobal: '对所有工作区和会话生效；现在和以后新建的工作区都自动包含在内。',
      scopeHintWorkspace: '只对下面勾选的工作区生效，可多选；没勾选的工作区不会触发。',
      scopeHintSession: '只对下面登记过的会话生效；可搜索添加，点胶囊上的 × 取消。',
      scopeGlobal: '全局',
      scopeWorkspace: '工作区',
      scopeSession: '会话',
      wsPickHint: '还没有勾选工作区，至少选一个才会触发。',
      ssPickHint: '还没有登记会话，在下方搜索添加。',
      mood: '主动时的语气 / 引导',
      moodHint: '用来提示 AI 主动开口时的情绪与风格；留空则使用默认的大肥鱼语气。最多 2000 字。',
      timing: '节奏',
      intervalMin: '主动间隔（分钟）',
      intervalMinHint: '0.5–1440 分钟，最低 30 秒。',
      minIdleMin: '最小空闲（分钟）',
      minIdleMinHint: '0–1440 分钟；0 表示使用默认 5 分钟。',
      maxPerDay: '每天最多主动（次）',
      maxPerDayHint: '0–1000 的整数；0 表示不限次数。',
      quietHours: '静默时段',
      quietHoursHint: '最多 4 段，如 23:00-07:00；多段用逗号分隔，留空表示全天。',
      feedback: '回复率反馈与自动冷却',
      feedbackEnabled: '开启回复率反馈',
      feedbackEnabledHint: '按用户是否回复自动降频/冷却或提频，避免打扰。',
      replyWindowMin: '等待回复（分钟）',
      replyWindowMinHint: '1–1440 分钟。',
      coolAfterMisses: '连续无回复几次后冷却',
      coolAfterMissesHint: '1–10 的整数。',
      coolMin: '冷却时长（分钟）',
      coolMinHint: '1–1440 分钟。',
      warmAfterReplies: '连续回复几次后提频',
      warmAfterRepliesHint: '1–10 的整数。',
      feedbackStatusNormal: '反馈正常',
      feedbackStatusCooling: '自动冷却中',
      feedbackStatusWarming: '热聊提频中',
      feedbackStatusOff: '反馈已关闭',
      fbRate: '总回复率',
      fbRecentRate: '近 10 次回复率',
      fbAvgDelay: '平均回复耗时',
      fbEffective: '当前实际间隔',
      fbPending: '待判定',
      fbCoolProgress: '再无回复 {n} 次即冷却',
      fbCoolUntil: '冷却至 {time}，期间不主动；间隔自动放慢',
      fbWarmUntil: '热聊提频至 {time}，间隔自动缩短',
      fbClearCooldown: '立即解除冷却',
      fbNote: '回复判定来自会话事件流，不读取消息正文；冷却与提频状态落盘，重启后保留。',
      split: '拆条',
      splitEnabled: '把回复拆成多条小消息',
      splitHint: '按语义拆条、逐条发送，像一条条打字。',
      maxChars: '每条最大字符',
      maxCharsHint: '20–500 的整数。',
      minChars: '每条最小字符',
      minCharsHint: '4–500 的整数，且不能大于最大字符。',
      humanPace: '拟真打字节奏',
      humanPaceHint: '按字数/语气/标点动态决定每条间隔，像真人拿着手机一句句打；关掉则匀速发。',
      paceBaseMs: '基础停顿（毫秒）',
      paceBaseMsHint: '0–10000 毫秒，建议按 50 递增。',
      pacePerCharMs: '每字打字时间（毫秒）',
      pacePerCharMsHint: '0–500 毫秒。',
      paceJitter: '节奏随机度（0–1）',
      paceJitterHint: '0–1，按 0.05 步进。',
      weixin: '微信投递',
      wxEnabled: '投递到微信',
      wxUserId: '目标微信用户 ID',
      wxSessionId: '目标会话 ID',
      wxHint: '从下拉里选 DSH 现有的会话；留空则自动发现。',
      autoDiscover: '自动发现（留空）',
      targets: '生效范围',
      cwdCol: '工作区',
      sessionCol: '会话 / 用户',
      noSessions: '没有发现微信会话（在微信发一条消息后刷新）。',
      refresh: '刷新会话列表',
      engine: '引擎状态',
      engineOn: '运行中',
      engineOff: '未运行',
      engineBadgeOn: '引擎运行中',
      engineBadgeOff: '引擎未运行',
      runtime: '运行与投递回执',
      rtToday: '今日主动',
      rtOk: '成功',
      rtFails: '失败',
      rtLast: '上次投递',
      rtFailure: '最近异常',
      rtNone: '暂无投递记录',
      rtNote: '每轮主动都会唤醒一次模型并投递到微信；状态已落盘，重启不清零。',
      previewTitle: '拆条预览',
      previewHint: '输入一段文字，看看会拆成几条、每条间隔多久；最多 20000 字，只本地计算，不调用模型也不发送。',
      previewBtn: '预览拆条',
      previewing: '预览中…',
      previewTotal: '共 {n} 条，总停顿 {time}',
      privacyNote: '隐私提示：主动唤醒的内容会发往当前所选模型服务，请按模型服务的数据政策使用。',
      tip: '提示：板子上的改动点「保存设置」后即刻生效。',
      moodReset: '恢复默认语气',
      invalidRange: '{name}须为 {min}–{max} 之间的{kind}',
      kindInt: '整数',
      kindNum: '数字',
      invalidMinMax: '每条最小字符不能大于每条最大字符',
      invalidQuiet: '静默时段最多 4 段，每段如 23:00-07:00，开始和结束不能相同',
      moodTooLong: '语气引导最多 {n} 个字符',
      tabsLabel: '主动聊天设置分组',
      tabBasic: '基本',
      tabTiming: '节奏',
      tabDelivery: '投递',
      tabRuntime: '运行',
      registered: '已登记 {n}',
      ofTotal: '共 {n} 个',
      wsSection: '工作区',
      sessionSection: '会话',
      searchSession: '搜索会话标题或工作区…',
      noMatch: '没有匹配的会话',
      moreMatch: '还有 {n} 个匹配，输入关键字缩小范围',
      noPickedSession: '还没有登记会话',
      showAll: '显示全部 {n} 个',
      collapse: '收起',
    };
    const en = {
      nav: 'Proactive Chat',
      title: 'Proactive Chat',
      intro: 'Let the fish reach out to you when idle and split replies into several small messages. Changes apply immediately; no restart needed.',
      loading: 'Loading settings…',
      loadFail: 'Failed to load settings',
      reload: 'Reload',
      reloadPlugin: 'Reload plugin',
      reloading: 'Reloading…',
      reloadPluginFail: 'Reload failed',
      reloadPluginDone: 'Reloaded, syncing settings',
      helpFeedback: 'Help & feedback · GitHub',
      enabled: 'Enabled',
      inactiveStatus: 'Disabled',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      savedState: 'All changes saved',
      unsaved: 'Unsaved changes',
      saveFail: 'Save failed',
      general: 'General',
      enabledLabel: 'Enable proactive chat',
      enabledHint: 'Off stops the scheduled wakeup entirely; no proactive messages.',
      scope: 'Scope',
      scopeHintGlobal: 'Applies to every workspace and session; new workspaces are included automatically.',
      scopeHintWorkspace: 'Only the workspaces checked below trigger; pick one or more.',
      scopeHintSession: 'Only the sessions registered below trigger; search to add, click × to remove.',
      scopeGlobal: 'Global',
      scopeWorkspace: 'Workspaces',
      scopeSession: 'Sessions',
      wsPickHint: 'No workspace checked yet — pick at least one.',
      ssPickHint: 'No session registered yet — search below to add one.',
      mood: 'Tone / guidance',
      moodHint: 'Hints the tone and emotion when starting a proactive message. Leave empty to use the default tone. Up to 2000 characters.',
      timing: 'Timing',
      intervalMin: 'Interval (minutes)',
      intervalMinHint: '0.5–1440 minutes; minimum 30 seconds.',
      minIdleMin: 'Min idle (minutes)',
      minIdleMinHint: '0–1440 minutes; 0 uses the default 5 minutes.',
      maxPerDay: 'Max proactive per day',
      maxPerDayHint: 'Whole number 0–1000; 0 means unlimited.',
      quietHours: 'Quiet hours',
      quietHoursHint: 'Up to 4 ranges like 23:00-07:00, comma separated; empty = all day.',
      feedback: 'Reply-rate feedback & auto-cooldown',
      feedbackEnabled: 'Enable reply-rate feedback',
      feedbackEnabledHint: 'Slow down or cool off after misses; speed up when chatting.',
      replyWindowMin: 'Reply window (minutes)',
      replyWindowMinHint: '1–1440 minutes.',
      coolAfterMisses: 'Misses before cooldown',
      coolAfterMissesHint: 'Whole number 1–10.',
      coolMin: 'Cooldown (minutes)',
      coolMinHint: '1–1440 minutes.',
      warmAfterReplies: 'Replies before warm-up',
      warmAfterRepliesHint: 'Whole number 1–10.',
      feedbackStatusNormal: 'Feedback normal',
      feedbackStatusCooling: 'Cooling down',
      feedbackStatusWarming: 'Warm pace',
      feedbackStatusOff: 'Feedback off',
      fbRate: 'Reply rate',
      fbRecentRate: 'Last 10 reply rate',
      fbAvgDelay: 'Avg reply delay',
      fbEffective: 'Effective interval',
      fbPending: 'Pending',
      fbCoolProgress: 'Cool down after {n} more miss(es)',
      fbCoolUntil: 'Cooling until {time}; interval slowed',
      fbWarmUntil: 'Warm pace until {time}; interval shortened',
      fbClearCooldown: 'Clear cooldown now',
      fbNote: 'Replies are detected from session events, never message bodies; cooldown persists across restarts.',
      split: 'Message splitting',
      splitEnabled: 'Split replies into small messages',
      splitHint: 'Semantic split, sent one by one, like typing on a phone.',
      maxChars: 'Max chars per message',
      maxCharsHint: 'Whole number 20–500.',
      minChars: 'Min chars per message',
      minCharsHint: 'Whole number 4–500, and no larger than max chars.',
      humanPace: 'Human typing pace',
      humanPaceHint: 'Dynamic gaps by length/tone/punctuation, like typing on a phone; off = uniform.',
      paceBaseMs: 'Base pause (ms)',
      paceBaseMsHint: '0–10000 ms; steps of 50 recommended.',
      pacePerCharMs: 'Per-char typing (ms)',
      pacePerCharMsHint: '0–500 ms.',
      paceJitter: 'Rhythm jitter (0–1)',
      paceJitterHint: '0–1, in 0.05 steps.',
      weixin: 'WeChat delivery',
      wxEnabled: 'Deliver to WeChat',
      wxUserId: 'Target WeChat user ID',
      wxSessionId: 'Target session ID',
      wxHint: 'Pick from existing DSH sessions; leave empty to auto-discover.',
      autoDiscover: 'Auto-discover (empty)',
      targets: 'Active scope',
      cwdCol: 'Workspace',
      sessionCol: 'Session / user',
      noSessions: 'No WeChat session found (send a message in WeChat, then refresh).',
      refresh: 'Refresh sessions',
      engine: 'Engine status',
      engineOn: 'Running',
      engineOff: 'Stopped',
      engineBadgeOn: 'Engine running',
      engineBadgeOff: 'Engine stopped',
      runtime: 'Runtime & delivery receipts',
      rtToday: 'Proactive today',
      rtOk: 'Delivered',
      rtFails: 'Failed',
      rtLast: 'Last delivery',
      rtFailure: 'Recent issue',
      rtNone: 'No delivery yet',
      rtNote: 'Each round wakes the model once and delivers to WeChat; state persists across restarts.',
      previewTitle: 'Split preview',
      previewHint: 'Type a reply to see how many messages it becomes and the pauses; up to 20000 characters, local only, no model call and no send.',
      previewBtn: 'Preview split',
      previewing: 'Previewing…',
      previewTotal: '{n} messages, total pause {time}',
      privacyNote: 'Privacy: proactive turns send content to the configured model service; follow its data policy.',
      tip: 'Tip: click "Save" to apply your changes immediately.',
      moodReset: 'Restore default tone',
      invalidRange: '{name} must be a {kind} between {min} and {max}',
      kindInt: 'whole number',
      kindNum: 'number',
      invalidMinMax: 'Min chars per message cannot exceed max chars',
      invalidQuiet: 'Quiet hours allow up to 4 ranges like 23:00-07:00; start and end must differ',
      moodTooLong: 'Tone guidance can be at most {n} characters',
      tabsLabel: 'Proactive chat settings groups',
      tabBasic: 'Basic',
      tabTiming: 'Pacing',
      tabDelivery: 'Delivery',
      tabRuntime: 'Status',
      registered: '{n} registered',
      ofTotal: '{n} total',
      wsSection: 'Workspaces',
      sessionSection: 'Sessions',
      searchSession: 'Search sessions by title or workspace…',
      noMatch: 'No matching sessions',
      moreMatch: '{n} more matches — type to narrow down',
      noPickedSession: 'No session registered yet',
      showAll: 'Show all {n}',
      collapse: 'Collapse',
    };

    function msToMin(ms) {
      const n = Number(ms) / 60000;
      if (!Number.isFinite(n)) return '';
      return String(Math.round(n * 100) / 100);
    }
    function minToMs(min) {
      const n = Number(min);
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 60000) : 0;
    }
    function fmtDuration(ms) {
      const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
      const m = Math.floor(total / 60);
      const s = total % 60;
      return m > 0 ? `${m}分${String(s).padStart(2, '0')}秒` : `${s}秒`;
    }
    function fmtClock(ts) {
      if (!ts) return '-';
      const d = new Date(Number(ts));
      return Number.isNaN(d.getTime()) ? '-' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    function fmtTime(iso) {
      if (!iso) return '-';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString();
    }

    /* 输入边界：对应 lib/limits.js 的 LIMITS 中可在界面编辑的 12 个数值字段及常量（test/verify.mjs 对表）；coolFactor/warmFactor 只由后端范围表校验，不在界面暴露。后端是最终闸门。 */
    const INPUT_LIMITS = {
      intervalMin: { min: 0.5, max: 1440, integer: false, step: 'any' },
      minIdleMin: { min: 0, max: 1440, integer: false, step: 'any' },
      maxPerDay: { min: 0, max: 1000, integer: true, step: 1 },
      replyWindowMin: { min: 1, max: 1440, integer: false, step: 'any' },
      coolAfterMisses: { min: 1, max: 10, integer: true, step: 1 },
      coolMin: { min: 1, max: 1440, integer: false, step: 'any' },
      warmAfterReplies: { min: 1, max: 10, integer: true, step: 1 },
      maxChars: { min: 20, max: 500, integer: true, step: 1 },
      minChars: { min: 4, max: 500, integer: true, step: 1 },
      paceBaseMs: { min: 0, max: 10000, integer: true, step: 'any' },
      pacePerCharMs: { min: 0, max: 500, integer: true, step: 1 },
      paceJitter: { min: 0, max: 1, integer: false, step: 0.05 },
    };
    const MOOD_MAX = 2000;
    const PREVIEW_MAX = 20000;
    const QUIET_MAX_RANGES = 4;
    const QUIET_MAX_LEN = 64;
    const QUIET_RE = /^([01]?\d|2[0-3]):([0-5]\d)\s*[-–—~至]\s*([01]?\d|2[0-3]):([0-5]\d)$/;

    /* 服务端只存毫秒；表单用分钟草稿值，读取时由毫秒算出，避免回显空值或把旧值存回去。 */
    function normalizeDraftConfig(config) {
      const c = config && typeof config === 'object' ? { ...config } : {};
      const fromMs = (minKey, msKey) => {
        const ms = Number(c[msKey]);
        c[minKey] = Number.isFinite(ms) ? msToMin(ms) : '';
      };
      fromMs('intervalMin', 'intervalMs');
      fromMs('minIdleMin', 'minIdleMs');
      fromMs('replyWindowMin', 'replyWindowMs');
      fromMs('coolMin', 'coolMs');
      return c;
    }

    /* 返回当前草稿的全部问题；空数组才允许保存。 */
    function validateDraft(c, t) {
      const issues = [];
      const badKeys = new Set();
      for (const [key, spec] of Object.entries(INPUT_LIMITS)) {
        const raw = c[key];
        const n = Number(raw);
        const empty = raw === '' || raw === undefined || raw === null;
        if (empty || !Number.isFinite(n) || n < spec.min || n > spec.max || (spec.integer && !Number.isInteger(n))) {
          badKeys.add(key);
          issues.push(t('invalidRange').replace('{name}', t(key)).replace('{min}', String(spec.min)).replace('{max}', String(spec.max)).replace('{kind}', t(spec.integer ? 'kindInt' : 'kindNum')));
        }
      }
      if (Array.from(String(c.mood || '')).length > MOOD_MAX) issues.push(t('moodTooLong').replace('{n}', String(MOOD_MAX)));
      const quiet = String(c.quietHours || '').trim();
      if (quiet) {
        const tokens = quiet.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean);
        const bad = quiet.length > QUIET_MAX_LEN || tokens.length > QUIET_MAX_RANGES || tokens.some((tok) => {
          const m = QUIET_RE.exec(tok);
          if (!m) return true;
          return m[1].padStart(2, '0') === m[3].padStart(2, '0') && m[2] === m[4];
        });
        if (bad) issues.push(t('invalidQuiet'));
      }
      if (!badKeys.has('maxChars') && !badKeys.has('minChars') && Number(c.minChars) > Number(c.maxChars)) issues.push(t('invalidMinMax'));
      return issues;
    }

    function fetchStatus() {
      if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
      return fetch(STATUS_PATH, { headers: { accept: 'application/json' } })
        .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then((b) => { if (!b || b.ok !== true) throw new Error((b && b.error) || 'malformed payload'); return b.value; });
    }
    function postPath(path, payload) {
      if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
      return fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
        .then((r) => r.json().then((b) => {
          if (!r.ok) throw new Error('HTTP ' + r.status + (b && b.error ? ': ' + b.error : ''));
          if (!b || b.ok !== true) throw new Error((b && b.error) || 'request rejected');
          return b.value;
        }));
    }
    const postMutate = (patch) => postPath(MUTATE_PATH, { patch });
    const postPreview = (text) => postPath(PREVIEW_PATH, { text });
    const postReload = () => postPath(RELOAD_PATH, {});

    /* 家族化设计语言：与大肥鱼人设插件设置页保持一致的主题变量、头部、页签与圆角卡片。 */
    const styles = {
      page: {
        display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0, width: '100%', maxWidth: '1080px',
        /* 运行页较短，若不撑满容器，宿主的竖向滚动条会随页签切换出现/消失，顶部内容随之左右跳 5px。保持最小高度让滚动条槽位始终存在。 */
        minHeight: 'calc(100vh - 136px)',
        color: 'var(--dsw-alias-label-primary)',
      },
      heroHeader: {
        display: 'flex',
        alignItems: 'center',
        gap: '14px',
        padding: '16px 18px',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '16px',
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4b7bec) 5%, transparent)',
        flexWrap: 'wrap',
      },
      heroAvatar: { width: '42px', height: '42px', borderRadius: '12px', objectFit: 'cover', flexShrink: 0 },
      heroBody: { flex: '1 1 240px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' },
      heroTopRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px 12px', flexWrap: 'wrap', minWidth: 0 },
      heroTitleLine: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0 },
      heading: { margin: 0, fontSize: '20px', fontWeight: 600, lineHeight: 1.4 },
      intro: { margin: 0, fontSize: '13px', lineHeight: 1.6, color: 'var(--dsw-alias-label-tertiary)' },
      heroPill: {
        fontSize: '12px', fontWeight: 600, padding: '4px 12px', borderRadius: '999px',
        border: '1px solid var(--dsw-alias-state-success-primary, #389e0d)',
        color: 'var(--dsw-alias-state-success-primary, #389e0d)', whiteSpace: 'nowrap',
      },
      heroPillOff: {
        fontSize: '12px', fontWeight: 600, padding: '4px 12px', borderRadius: '999px',
        border: '1px solid var(--dsw-alias-state-error-primary, #d4380d)',
        color: 'var(--dsw-alias-state-error-primary, #d4380d)', whiteSpace: 'nowrap',
      },
      heroEngine: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', lineHeight: 1.4,
        color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap',
      },
      engineDot: (on) => ({
        display: 'inline-block', width: 7, height: 7, borderRadius: '50%',
        background: on ? 'var(--dsw-alias-state-success-primary, #389e0d)' : 'var(--dsw-alias-state-warning-primary, #d48806)',
      }),
      familyActions: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' },
      iconAction: { position: 'relative', display: 'inline-flex', flex: 'none' },
      iconButton: {
        width: '32px', height: '32px', display: 'grid', placeItems: 'center', padding: 0,
        border: '1px solid var(--dsw-alias-border-l2, #dfe1e5)', borderRadius: '9px',
        color: 'var(--dsw-alias-label-secondary, #646a73)',
        background: 'var(--dsw-alias-bg-layer-1, #fff)',
        textDecoration: 'none', cursor: 'pointer', boxSizing: 'border-box',
      },
      iconTooltip: { position: 'absolute', top: 'calc(100% + 8px)', right: 0, zIndex: 30 },
      tabs: {
        display: 'flex', alignItems: 'center', gap: '4px',
        borderBottom: '1px solid var(--dsw-alias-border-l2, #dfe1e5)', margin: '2px 0 0',
      },
      tab: {
        padding: '9px 18px', border: 'none', borderBottom: '2px solid transparent', background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary, #646a73)', fontSize: '13.5px', fontWeight: 500,
        cursor: 'pointer', marginBottom: '-1px', borderRadius: '6px 6px 0 0',
      },
      tabActive: {
        color: 'var(--dsw-alias-state-business-primary, #4b7bec)',
        borderBottom: '2px solid var(--dsw-alias-state-business-primary, #4b7bec)',
        fontWeight: 600,
      },
      tabPane: { display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0, width: '100%' },
      card: {
        display: 'flex', flexDirection: 'column', gap: '12px',
        padding: '16px 18px', border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '14px', background: 'color-mix(in srgb, currentColor 2%, transparent)',
        minWidth: 0, boxSizing: 'border-box',
      },
      cardHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px 12px', minWidth: 0, flexWrap: 'wrap' },
      h3: { margin: 0, fontSize: '15px', fontWeight: 600, lineHeight: 1.4 },
      count: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' },
      /* 栏目内排布照桌宠提醒：卡片内两列网格，每格上标签、下控件、再提示，整宽字段跨两列。 */
      grid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px 16px', minWidth: 0 },
      full: { gridColumn: '1 / -1' },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      fieldLabel: { fontSize: '12px', lineHeight: 1.4, color: 'var(--dsw-alias-label-secondary, #646a73)' },
      fieldHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px 12px', minWidth: 0, flexWrap: 'wrap' },
      checkLabel: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', lineHeight: 1.5, minHeight: '30px' },
      sub: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      hint: { fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      paragraph: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
      numInput: {
        width: '100%', maxWidth: '100%', padding: '6px 10px', borderRadius: '8px', fontSize: '13px', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit',
        fontVariantNumeric: 'tabular-nums',
      },
      textInput: {
        width: '100%', maxWidth: '100%', padding: '6px 10px', borderRadius: '8px', fontSize: '13px', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit',
      },
      selectInput: {
        width: '100%', maxWidth: '100%', padding: '6px 10px', borderRadius: '8px', fontSize: '13px', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit',
      },
      area: {
        display: 'block', width: '100%', minHeight: 88, padding: '8px 10px', borderRadius: '8px', fontSize: '13px', lineHeight: 1.6,
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit',
        resize: 'vertical', boxSizing: 'border-box', fontFamily: 'inherit',
      },
      btn: {
        padding: '7px 20px', borderRadius: '9px', border: '1px solid var(--dsw-alias-state-business-primary, #247bbf)',
        background: 'var(--dsw-alias-state-business-primary, #247bbf)', color: '#fff', cursor: 'pointer', fontSize: '13px', fontWeight: 600,
      },
      btnGhost: {
        padding: '6px 12px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '13px',
      },
      btnSmall: {
        padding: '4px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '12px', flex: 'none',
      },
      linkBtn: {
        padding: 0, border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '12px', lineHeight: 1.5,
        color: 'var(--dsw-alias-state-business-primary, #4b7bec)',
      },
      segmented: {
        display: 'inline-flex', gap: '2px', padding: '3px', borderRadius: '10px', alignSelf: 'flex-start', flexWrap: 'wrap',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'color-mix(in srgb, currentColor 3%, transparent)',
      },
      seg: {
        padding: '5px 16px', borderRadius: '8px', border: '1px solid transparent', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary, inherit)', cursor: 'pointer', fontSize: '12.5px', fontWeight: 500,
      },
      segActive: {
        padding: '5px 16px', borderRadius: '8px', fontSize: '12.5px', fontWeight: 600, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-state-business-primary, #4b7bec)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4b7bec) 10%, transparent)',
        color: 'var(--dsw-alias-state-business-primary, #4b7bec)',
      },
      targetBlock: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 },
      blockHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px 12px', minWidth: 0, flexWrap: 'wrap' },
      blockTitle: { fontSize: '13px', fontWeight: 600, lineHeight: 1.4 },
      chipWrap: { display: 'flex', flexWrap: 'wrap', gap: '8px', minWidth: 0 },
      chip: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', maxWidth: '100%', padding: '5px 12px',
        borderRadius: '999px', fontSize: '12.5px', lineHeight: 1.4, whiteSpace: 'nowrap',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'inherit', cursor: 'pointer',
      },
      chipOn: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', maxWidth: '100%', padding: '5px 12px',
        borderRadius: '999px', fontSize: '12.5px', lineHeight: 1.4, fontWeight: 600, whiteSpace: 'nowrap',
        border: '1px solid var(--dsw-alias-state-business-primary, #4b7bec)', cursor: 'pointer',
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4b7bec) 10%, transparent)',
        color: 'var(--dsw-alias-state-business-primary, #4b7bec)',
      },
      chipX: { fontSize: '14px', lineHeight: 1, opacity: 0.75 },
      sessionChipText: { display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, maxWidth: '100%', textAlign: 'left' },
      sessionChipTitle: { maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      sessionChipMeta: { maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '10.5px', fontWeight: 400, lineHeight: 1.35, opacity: 0.78 },
      picker: { position: 'relative', maxWidth: 420, minWidth: 0 },
      pickerInput: {
        width: '100%', padding: '7px 12px', borderRadius: '999px', fontSize: '12.5px', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
      },
      menu: {
        position: 'absolute', left: 0, right: 0, top: 'calc(100% + 6px)', zIndex: 20, display: 'flex', flexDirection: 'column',
        maxHeight: 240, overflowY: 'auto', padding: '4px', borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-1, #fff))',
        boxShadow: '0 8px 24px rgba(31, 35, 41, 0.14)',
      },
      option: {
        display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '10px', width: '100%',
        padding: '7px 10px', borderRadius: '7px', border: 'none', background: 'transparent', color: 'inherit',
        cursor: 'pointer', fontSize: '12.5px', textAlign: 'left',
      },
      optionTitle: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      optionSub: { flex: 'none', fontSize: '11.5px', color: 'var(--dsw-alias-label-tertiary)' },
      optionEmpty: { padding: '8px 10px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' },
      pill: (tone) => ({
        fontSize: '12px', fontWeight: 600, padding: '3px 10px', borderRadius: '999px',
        border: `1px solid var(--dsw-alias-state-${tone}-primary, ${tone === 'success' ? '#389e0d' : tone === 'error' ? '#d4380d' : '#d48806'})`,
        color: `var(--dsw-alias-state-${tone}-primary, ${tone === 'success' ? '#389e0d' : tone === 'error' ? '#d4380d' : '#d48806'})`,
        whiteSpace: 'nowrap',
      }),
      statGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(124px, 1fr))', gap: '8px', minWidth: 0 },
      statTile: {
        display: 'flex', flexDirection: 'column', gap: '2px', padding: '9px 12px', borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'color-mix(in srgb, currentColor 2%, transparent)', minWidth: 0,
      },
      statLabel: { fontSize: '12px', lineHeight: 1.4, color: 'var(--dsw-alias-label-tertiary)' },
      statValue: { fontSize: '15px', fontWeight: 600, lineHeight: 1.5, fontVariantNumeric: 'tabular-nums', wordBreak: 'break-word' },
      listItem: {
        fontSize: '12px', lineHeight: 1.5, padding: '8px 12px', border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '10px', background: 'color-mix(in srgb, currentColor 2%, transparent)',
      },
      actionBar: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px 16px', flexWrap: 'wrap',
        padding: '12px 2px 2px', borderTop: '1px solid var(--dsw-alias-border-l2)', minWidth: 0,
      },
      actionNote: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
    };

    const TABS = [
      { id: 'basic', label: 'tabBasic' },
      { id: 'timing', label: 'tabTiming' },
      { id: 'delivery', label: 'tabDelivery' },
      { id: 'runtime', label: 'tabRuntime' },
    ];

    /* 家族头部动作图标：与大肥鱼人设插件同一套线性图标。 */
    const ICON_REFRESH = ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'];
    const ICON_RELOAD = ['M20 11a8 8 0 1 0-2.3 6.1', 'M20 4v7h-7', 'M12 8v5l3 2'];
    const ICON_GITHUB = ['M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21'];

    function Glyph(paths) {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      }, paths.map((d, i) => h('path', { key: i, d })));
    }

    function folderName(p) {
      const s = String(p || '').replace(/\/+$/, '');
      const i = s.lastIndexOf('/');
      return i >= 0 ? (s.slice(i + 1) || s) : s;
    }
    function shortSessionId(sessionId) {
      const text = typeof sessionId === 'string' ? sessionId : '';
      return text.length > 12 ? text.slice(-8) : text;
    }
    function sessionWorkspaceLabel(cwd) {
      const text = String(cwd || '').replace(/[\\/]+$/, '');
      const parts = text.split(/[\\/]/);
      return parts[parts.length - 1] || '';
    }
    /** 有标题用标题；没标题用「工作区目录名 · 末尾 8 位」，目录也没有时只留短 ID。 */
    function sessionDisplayMeta(s) {
      if (!String((s && s.title) || '').trim()) return '';
      return [sessionWorkspaceLabel(s.cwd), shortSessionId(s.sessionId)].filter(Boolean).join(' · ');
    }
    function sessionDisplayTitle(s) {
      const title = String((s && s.title) || '').trim();
      if (title) return title;
      return [sessionWorkspaceLabel(s && s.cwd), shortSessionId(s && s.sessionId)].filter(Boolean).join(' · ') || String((s && s.sessionId) || '');
    }
    function sessionTooltip(s) {
      return [String((s && s.title) || '').trim(), s && s.cwd, s && s.sessionId].filter(Boolean).join(' · ');
    }
    function hasKey(obj, key) {
      return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
    }

    let styleRefs = 0;
    function injectStyles() {
      if (typeof document === 'undefined' || !document) return () => {};
      styleRefs += 1;
      if (!document.getElementById(STYLE_ID)) {
        const el = document.createElement('style');
        el.id = STYLE_ID;
        el.textContent = [
          /* 家族顶部栏：纯图标动作 + 悬停提示气泡（与大肥鱼人设插件同一套规则）。 */
          '.dpc-icon-action { position: relative; display: inline-flex; flex: none; }',
          '.dpc-icon-btn { width: 32px; height: 32px; display: grid; place-items: center; padding: 0; border: 1px solid var(--dsw-alias-border-l2, #dfe1e5); border-radius: 9px; color: var(--dsw-alias-label-secondary, #646a73); background: var(--dsw-alias-bg-layer-1, #fff); text-decoration: none; cursor: pointer; transition: border-color 140ms ease, color 140ms ease, background-color 140ms ease; }',
          '.dpc-icon-btn:hover:not(:disabled) { border-color: #aeb3bb; color: var(--dsw-alias-label-primary, #1f2329); background: var(--dsw-alias-interactive-bg-hover, #f7f8fa); }',
          '.dpc-icon-btn:disabled { opacity: 0.5; cursor: default; }',
          '.dpc-icon-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4b7bec); outline-offset: 2px; }',
          '.dpc-icon-btn svg { display: block; }',
          '.dpc-icon-tooltip { width: max-content; max-width: min(240px, 80vw); padding: 6px 9px; border: 1px solid var(--dsw-alias-border-l2, #dfe1e5); border-radius: 7px; color: var(--dsw-alias-label-primary, #1f2329); background: var(--dsw-alias-bg-layer-3, #fff); box-shadow: 0 8px 24px rgb(31 35 41 / 14%); font-size: 11px; line-height: 16px; font-weight: 500; white-space: nowrap; opacity: 0; visibility: hidden; transform: translateY(-3px); pointer-events: none; transition: opacity 140ms ease, transform 140ms ease, visibility 140ms ease; }',
          '.dpc-icon-action:hover .dpc-icon-tooltip, .dpc-icon-action:focus-within .dpc-icon-tooltip { opacity: 1; visibility: visible; transform: translateY(0); }',
          /* 页签悬停轻提亮，当前项由主色文字 + 下划线标示。 */
          '.dpc-tab:hover { background: var(--dsw-alias-interactive-bg-hover, #f7f8fa); color: var(--dsw-alias-label-primary, #1f2329); }',
          /* 输入控件：同家族低对比描边，聚焦时主色描边 + 柔和光晕。 */
          '.dpc-control { transition: border-color 140ms ease, box-shadow 140ms ease; }',
          '.dpc-control:hover { border-color: #aeb3bb; }',
          '.dpc-control:focus { outline: none; border-color: var(--dsw-alias-state-business-primary, #4b7bec); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4b7bec) 14%, transparent); }',
          '.dpc-toggle { accent-color: var(--dsw-alias-state-business-primary, #4b7bec); }',
          /* 按钮：主按钮轻提亮，禁用时降透明度。 */
          '.dpc-btn { transition: filter 140ms ease, opacity 140ms ease; }',
          '.dpc-btn:hover:not(:disabled) { filter: brightness(1.08); }',
          '.dpc-btn:disabled, .dpc-btn-ghost:disabled { opacity: 0.5; cursor: default; }',
          '.dpc-btn-ghost { transition: border-color 140ms ease, background-color 140ms ease; }',
          '.dpc-btn-ghost:hover:not(:disabled) { border-color: #aeb3bb; background: var(--dsw-alias-interactive-bg-hover, #f7f8fa); }',
          /* 登记项胶囊与下拉候选：悬停可感知。 */
          '.dpc-chip:hover { border-color: var(--dsw-alias-state-business-primary, #4b7bec); }',
          '.dpc-seg:hover { background: var(--dsw-alias-interactive-bg-hover, #f7f8fa); }',
          '.dpc-option:hover { background: var(--dsw-alias-interactive-bg-hover, #f7f8fa); }',
          '.dpc-link-btn:hover { text-decoration: underline; }',
        ].join('\n');
        document.head.appendChild(el);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        styleRefs -= 1;
        if (styleRefs <= 0) {
          styleRefs = 0;
          document.getElementById(STYLE_ID)?.remove?.();
        }
      };
    }

    function Field(props) {
      const { t, name, label, hint, children, full, inline } = props;
      return h('div', { style: full ? { ...styles.field, ...styles.full } : styles.field },
        inline
          ? h('label', { style: styles.checkLabel }, children, h('span', null, label || t(name)))
          : h('div', { style: styles.fieldLabel }, label || t(name)),
        inline ? null : children,
        hint ? h('div', { style: styles.hint }, t(hint)) : null,
      );
    }

    function Toggle(props) {
      const { checked, onChange } = props;
      return h('input', {
        type: 'checkbox', checked: !!checked, className: 'dpc-toggle',
        'aria-checked': !!checked,
        onChange: (e) => onChange(e.target.checked),
        style: { width: 18, height: 18, cursor: 'pointer', margin: 0, flex: 'none' },
      });
    }

    function Segmented(props) {
      const { value, onChange, options } = props;
      return h('div', { style: styles.segmented, role: 'group' },
        options.map((o) => h('button', {
          key: o.value, type: 'button', 'aria-pressed': value === o.value,
          className: 'dpc-seg', style: value === o.value ? styles.segActive : styles.seg,
          onClick: () => onChange(o.value),
        }, o.label)));
    }

    function Chip(props) {
      const { active, onClick, title, children, removable } = props;
      return h('button', {
        type: 'button', title: title || undefined,
        'aria-pressed': removable ? undefined : !!active,
        className: 'dpc-chip', style: active ? styles.chipOn : styles.chip, onClick: onClick,
      }, children, removable ? h('span', { key: 'x', 'aria-hidden': 'true', style: styles.chipX }, '×') : null);
    }

    function StatTile(props) {
      const { label, value } = props;
      return h('div', { style: styles.statTile },
        h('span', { style: styles.statLabel }, label),
        h('span', { style: styles.statValue }, value),
      );
    }

    function SettingsSection(props) {
      const t = typeof props.t === 'function' ? props.t : (k) => k;
      const [load, setLoad] = React.useState({ status: 'loading' });
      const [cfg, setCfg] = React.useState(null);
      const [sessions, setSessions] = React.useState([]);
      const [workspaces, setWorkspaces] = React.useState([]);
      const [engine, setEngine] = React.useState(false);
      const [msg, setMsg] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [runtime, setRuntime] = React.useState(null);
      const [feedback, setFeedback] = React.useState(null);
      const [reloadBusy, setReloadBusy] = React.useState(false);
      const [previewText, setPreviewText] = React.useState('');
      const [preview, setPreview] = React.useState(null);
      const [previewBusy, setPreviewBusy] = React.useState(false);
      const [tab, setTab] = React.useState('basic');
      const [defaultMood, setDefaultMood] = React.useState('');
      const [query, setQuery] = React.useState('');
      const [pickerOpen, setPickerOpen] = React.useState(false);
      const [wsExpanded, setWsExpanded] = React.useState(false);
      const [savedSnap, setSavedSnap] = React.useState('');

      const applyValue = React.useCallback((value) => {
        const draft = normalizeDraftConfig(value.config || {});
        setCfg(draft);
        setSavedSnap(JSON.stringify(draft));
        setDefaultMood((value.defaults && value.defaults.mood) || '');
        const ss = Array.isArray(value.sessions) ? value.sessions : [];
        setSessions(ss);
        if (Array.isArray(value.workspaces) && value.workspaces.length) setWorkspaces(value.workspaces);
        else {
          const ws = new Map();
          for (const s of ss) if (s.cwd) ws.set(s.cwd, { cwd: s.cwd });
          setWorkspaces([...ws.values()]);
        }
        setEngine(!!(value.engine && value.engine.running));
        setRuntime(value.runtime || null);
        setFeedback(value.feedback || null);
      }, []);

      const loadData = React.useCallback(() => {
        setLoad({ status: 'loading' });
        fetchStatus()
          .then((value) => { applyValue(value); setLoad({ status: 'ready' }); })
          .catch((error) => setLoad({ status: 'error', message: error && error.message ? error.message : String(error) }));
      }, [applyValue]);

      React.useEffect(() => { loadData(); }, [loadData]);

      /* 目录实时刷新：只合并会话 / 工作区列表，不重写正在编辑的配置草稿。 */
      React.useEffect(() => {
        if (typeof EventSource !== 'function') return undefined;
        let source = null;
        try { source = new EventSource(EVENTS_PATH); } catch { return undefined; }
        const onCatalog = (event) => {
          try {
            const frame = JSON.parse(String((event && event.data) || ''));
            if (!frame || frame.type !== 'catalog' || !frame.value || typeof frame.value !== 'object') return;
            const nextSessions = Array.isArray(frame.value.sessions) ? frame.value.sessions : [];
            setSessions(nextSessions);
            if (Array.isArray(frame.value.workspaces)) setWorkspaces(frame.value.workspaces);
            else {
              const seen = new Map();
              for (const s of nextSessions) if (s && s.cwd) seen.set(s.cwd, { cwd: s.cwd });
              setWorkspaces([...seen.values()]);
            }
          } catch { /* 忽略坏帧，等下一次合法目录 */ }
        };
        source.addEventListener('catalog', onCatalog);
        return () => {
          try { source.removeEventListener('catalog', onCatalog); source.close(); } catch { /* already closed */ }
        };
      }, []);

      const set = (key, value) => setCfg((c) => ({ ...(c || {}), [key]: value }));
      const setWx = (key, value) => setCfg((c) => ({ ...(c || {}), weixin: { ...(c && c.weixin || {}), [key]: value } }));

      const toggleKeyIn = (dictKey, key) => setCfg((c) => {
        const d = { ...((c && c[dictKey]) || {}) };
        if (Object.prototype.hasOwnProperty.call(d, key)) delete d[key];
        else d[key] = {};
        return { ...(c || {}), [dictKey]: d };
      });

      const reloadPlugin = React.useCallback(() => {
        if (reloadBusy) return;
        setReloadBusy(true);
        setMsg(null);
        postReload()
          .then(() => {
            setMsg({ ok: true, text: t('reloadPluginDone') });
            return new Promise((r) => setTimeout(r, 1200));
          })
          .then(() => loadData())
          .catch((error) => setMsg({ ok: false, text: t('reloadPluginFail') + ': ' + (error?.message || String(error)) }))
          .then(() => setReloadBusy(false));
      }, [reloadBusy, loadData, t]);

      const clearCooldown = React.useCallback(() => {
        setBusy(true); setMsg(null);
        postMutate({ clearCooldown: true })
          .then(() => fetchStatus())
          .then((value) => { applyValue(value); setMsg({ ok: true, text: t('saved') }); })
          .catch((error) => setMsg({ ok: false, text: error?.message || String(error) }))
          .then(() => setBusy(false));
      }, [applyValue, t]);

      const save = React.useCallback(() => {
        if (!cfg) return;
        const problems = validateDraft(cfg, t);
        if (problems.length) {
          setMsg({ ok: false, text: problems.join('；') });
          return;
        }
        setBusy(true); setMsg(null);
        const patch = {
          enabled: !!cfg.enabled,
          scope: cfg.scope || 'global',
          mood: typeof cfg.mood === 'string' ? cfg.mood : '',
          intervalMs: minToMs(cfg.intervalMin) || 30 * 60 * 1000,
          minIdleMs: minToMs(cfg.minIdleMin),
          maxPerDay: Number(cfg.maxPerDay) || 0,
          quietHours: typeof cfg.quietHours === 'string' ? cfg.quietHours : '',
          splitEnabled: cfg.splitEnabled !== false,
          maxChars: Number(cfg.maxChars) || 0,
          minChars: Number(cfg.minChars) || 0,
          humanPace: cfg.humanPace !== false,
          paceBaseMs: Number(cfg.paceBaseMs) || 0,
          pacePerCharMs: Number(cfg.pacePerCharMs) || 0,
          paceJitter: Number(cfg.paceJitter) || 0,
          feedbackEnabled: cfg.feedbackEnabled !== false,
          replyWindowMs: minToMs(cfg.replyWindowMin) || 30 * 60 * 1000,
          coolAfterMisses: Number(cfg.coolAfterMisses) || 3,
          coolMs: minToMs(cfg.coolMin) || 2 * 3600 * 1000,
          warmAfterReplies: Number(cfg.warmAfterReplies) || 2,
          workspaces: cfg.workspaces && typeof cfg.workspaces === 'object' ? cfg.workspaces : {},
          sessions: cfg.sessions && typeof cfg.sessions === 'object' ? cfg.sessions : {},
          weixin: {
            enabled: !!(cfg.weixin && cfg.weixin.enabled),
            userId: (cfg.weixin && cfg.weixin.userId) || '',
            sessionId: (cfg.weixin && cfg.weixin.sessionId) || '',
          },
        };
        postMutate(patch)
          .then(() => fetchStatus())
          .then((value) => { applyValue(value); setMsg({ ok: true, text: t('saved') }); })
          .catch((error) => setMsg({ ok: false, text: error && error.message ? error.message : String(error) }))
          .then(() => setBusy(false));
      }, [cfg, applyValue, t]);

      if (load.status === 'loading') return h('div', { style: styles.card }, t('loading'));
      if (load.status === 'error') return h('div', { style: styles.card },
        h('div', { style: { color: '#e00', marginBottom: 8 } }, t('loadFail') + ': ' + load.message),
        h('button', { type: 'button', style: styles.btnGhost, onClick: loadData }, t('reload')),
      );

      const c = cfg || {};
      const dirty = JSON.stringify(c) !== savedSnap;
      const fb = feedback || {};
      const ws = c.workspaces || {};
      const ss = c.sessions || {};
      const cwds = (workspaces || []).map((w) => w.cwd).filter(Boolean);
      const wxUsers = [...new Set(sessions.map((s) => s.userId).filter(Boolean))];
      const wxSessions = sessions.filter((s) => s.sessionId);
      const fbTone = fb.status === 'cooling' ? 'warning' : fb.status === 'warming' || fb.status === 'normal' ? 'success' : 'error';
      const fbStatusKey = fb.status === 'cooling' ? 'feedbackStatusCooling'
        : fb.status === 'warming' ? 'feedbackStatusWarming'
          : fb.status === 'off' ? 'feedbackStatusOff' : 'feedbackStatusNormal';
      const moodValue = (typeof c.mood === 'string' && c.mood.trim()) ? c.mood : defaultMood;
      const wsCount = Object.keys(ws).length;
      const ssCount = Object.keys(ss).length;

      /* 已登记会话：目录里能找到的用实时标题，找不到（会话已归档/清掉）仍按短 ID 展示，便于取消登记。 */
      const pickedSessions = Object.keys(ss).map((id) => sessions.find((s) => s.sessionId === id) || { sessionId: id, title: '', cwd: '' });
      /* 候选会话：只列未登记的，按关键字过滤标题 / 工作区 / id，一次最多露出 8 条。 */
      const q = String(query || '').trim().toLowerCase();
      const candidates = sessions.filter((s) => !hasKey(ss, s.sessionId)
        && (!q || [s.title, s.cwd, s.sessionId, s.userId].some((v) => String(v || '').toLowerCase().includes(q))));
      const shownSessions = candidates.slice(0, 8);
      const moreSessions = Math.max(0, candidates.length - shownSessions.length);
      const shownCwds = wsExpanded ? cwds : cwds.slice(0, 10);

      /* ── 基本：启用、语气引导与按作用域展开的登记区 ─────────────────── */
      const scope = c.scope || 'global';
      const scopeHintKey = scope === 'workspace' ? 'scopeHintWorkspace' : scope === 'session' ? 'scopeHintSession' : 'scopeHintGlobal';
      const showWorkspaces = scope === 'workspace';
      const showSessions = scope === 'session';
      const canResetMood = !!(defaultMood && c.mood !== defaultMood);
      const numField = (key, onChange) => {
        const spec = INPUT_LIMITS[key];
        return h(Field, { t, name: key, hint: key + 'Hint' }, h('input', {
          type: 'number', min: spec.min, max: spec.max, step: spec.step, value: c[key] ?? '',
          onChange: (e) => onChange(e.target.value), className: 'dpc-control', style: styles.numInput,
          'aria-label': t(key), inputMode: spec.integer ? 'numeric' : 'decimal',
        }));
      };

      const basicPane = h('div', { style: styles.tabPane, role: 'tabpanel', id: 'dpc-pane-basic', 'aria-labelledby': 'dpc-tab-basic' },
        h('div', { style: styles.card },
          h('h3', { style: styles.h3 }, t('general')),
          h('div', { style: styles.grid },
            h(Field, { t, name: 'enabledLabel', hint: 'enabledHint', full: true, inline: true }, h(Toggle, { checked: c.enabled, onChange: (v) => set('enabled', v) })),
            h(Field, { t, name: 'mood', hint: 'moodHint', full: true },
              h('textarea', {
                className: 'dpc-control', value: moodValue, onChange: (e) => set('mood', e.target.value),
                style: styles.area, placeholder: t('moodHint'), rows: 4, maxLength: MOOD_MAX, 'aria-label': t('mood'),
              }),
              canResetMood
                ? h('button', { type: 'button', className: 'dpc-link-btn', style: { ...styles.linkBtn, alignSelf: 'flex-end' }, onClick: () => set('mood', defaultMood) }, t('moodReset'))
                : null,
            ),
          ),
        ),

        h('div', { style: styles.card },
          h('h3', { style: styles.h3 }, t('targets')),
          h(Field, { t, name: 'scope', hint: scopeHintKey, full: true },
            h(Segmented, {
              value: scope, onChange: (v) => set('scope', v),
              options: [
                { value: 'global', label: t('scopeGlobal') },
                { value: 'workspace', label: t('scopeWorkspace') },
                { value: 'session', label: t('scopeSession') },
              ],
            }),
          ),

          /* 全局：默认覆盖全部工作区（含以后新建的），不展开任何登记列表。 */
          /* 工作区：只展示工作区多选；会话：只展示已登记会话与搜索框。未选中的旧登记保留在配置里，切回即可恢复。 */
          showWorkspaces
            ? h('div', { style: styles.targetBlock },
                h('div', { style: styles.blockHead },
                  h('span', { style: styles.blockTitle }, t('wsSection')),
                  h('span', { style: styles.count }, t('registered').replace('{n}', String(wsCount)) + ' · ' + t('ofTotal').replace('{n}', String(cwds.length))),
                ),
                cwds.length
                  ? h('div', { style: styles.chipWrap },
                      shownCwds.map((cwd) => h(Chip, {
                        key: cwd, active: hasKey(ws, cwd), title: cwd,
                        onClick: () => toggleKeyIn('workspaces', cwd),
                      }, folderName(cwd))))
                  : h('span', { style: styles.sub }, t('noSessions')),
                cwds.length > 10
                  ? h('button', { type: 'button', className: 'dpc-link-btn', style: { ...styles.linkBtn, alignSelf: 'flex-start' }, onClick: () => setWsExpanded(!wsExpanded) },
                      wsExpanded ? t('collapse') : t('showAll').replace('{n}', String(cwds.length)))
                  : null,
                cwds.length && !wsCount ? h('div', { style: styles.sub }, t('wsPickHint')) : null,
              )
            : null,

          showSessions
            ? h('div', { style: styles.targetBlock },
                h('div', { style: styles.blockHead },
                  h('span', { style: styles.blockTitle }, t('sessionSection')),
                  h('span', { style: styles.count }, t('registered').replace('{n}', String(ssCount))),
                ),
                pickedSessions.length
                  ? h('div', { style: styles.chipWrap },
                      pickedSessions.map((s) => {
                        const meta = sessionDisplayMeta(s);
                        return h(Chip, {
                          key: s.sessionId, active: true, removable: true, title: sessionTooltip(s),
                          onClick: () => toggleKeyIn('sessions', s.sessionId),
                        }, h('span', { key: 'label', style: styles.sessionChipText },
                          h('span', { key: 'title', style: styles.sessionChipTitle }, sessionDisplayTitle(s)),
                          meta ? h('span', { key: 'meta', style: styles.sessionChipMeta }, meta) : null,
                        ));
                      }))
                  : h('span', { style: styles.sub }, t(sessions.length ? 'ssPickHint' : 'noSessions')),
                sessions.length
                  ? h('div', {
                      style: styles.picker,
                      onBlur: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setPickerOpen(false); },
                      onFocusCapture: () => setPickerOpen(true),
                    },
                      h('input', {
                        type: 'search', className: 'dpc-control', value: query, style: styles.pickerInput, placeholder: t('searchSession'),
                        'aria-label': t('searchSession'), 'aria-expanded': pickerOpen, maxLength: 100,
                        onChange: (e) => { setQuery(e.target.value); setPickerOpen(true); },
                      }),
                      pickerOpen ? h('div', { style: styles.menu, role: 'listbox' },
                        shownSessions.length
                          ? shownSessions.map((s) => h('button', {
                              key: s.sessionId, type: 'button', role: 'option', className: 'dpc-option', style: styles.option,
                              title: sessionTooltip(s),
                              onClick: () => toggleKeyIn('sessions', s.sessionId),
                            },
                              h('span', { key: 't', style: styles.optionTitle }, sessionDisplayTitle(s)),
                              sessionDisplayMeta(s) ? h('span', { key: 'm', style: styles.optionSub }, sessionDisplayMeta(s)) : null,
                            ))
                          : h('div', { style: styles.optionEmpty }, t('noMatch')),
                        moreSessions > 0
                          ? h('div', { key: 'more', style: styles.optionEmpty }, t('moreMatch').replace('{n}', String(moreSessions)))
                          : null,
                      ) : null,
                    )
                  : null,
              )
            : null,
        ),
      );

      /* ── 节奏：触发频率、静默时段与回复率反馈 ─────────────────────── */
      const timingPane = h('div', { style: styles.tabPane, role: 'tabpanel', id: 'dpc-pane-timing', 'aria-labelledby': 'dpc-tab-timing' },
        h('div', { style: styles.card },
          h('h3', { style: styles.h3 }, t('timing')),
          h('div', { style: styles.grid },
            numField('intervalMin', (v) => set('intervalMin', v)),
            numField('minIdleMin', (v) => set('minIdleMin', v)),
            numField('maxPerDay', (v) => set('maxPerDay', v)),
            h(Field, { t, name: 'quietHours', hint: 'quietHoursHint' }, h('input', {
              type: 'text', value: c.quietHours ?? '', maxLength: QUIET_MAX_LEN, 'aria-label': t('quietHours'),
              onChange: (e) => set('quietHours', e.target.value), className: 'dpc-control', style: styles.textInput, placeholder: '23:00-07:00',
            })),
          ),
        ),

        h('div', { style: styles.card },
          h('div', { style: styles.cardHead },
            h('h3', { style: styles.h3 }, t('feedback')),
            h('span', { style: styles.pill(fbTone) }, t(fbStatusKey)),
          ),
          h('div', { style: styles.grid },
            h(Field, { t, name: 'feedbackEnabled', hint: 'feedbackEnabledHint', full: true, inline: true },
              h(Toggle, { checked: c.feedbackEnabled !== false, onChange: (v) => set('feedbackEnabled', v) }),
            ),
            numField('replyWindowMin', (v) => set('replyWindowMin', v)),
            numField('coolAfterMisses', (v) => set('coolAfterMisses', v)),
            numField('coolMin', (v) => set('coolMin', v)),
            numField('warmAfterReplies', (v) => set('warmAfterReplies', v)),
          ),
          h('div', { style: styles.statGrid },
            h(StatTile, { label: t('fbRate'), value: fb.replyRate == null ? '-' : fb.replyRate + '%' }),
            h(StatTile, { label: t('fbRecentRate'), value: fb.recentReplyRate == null ? '-' : fb.recentReplyRate + '%' }),
            h(StatTile, { label: t('fbAvgDelay'), value: fb.avgReplyDelayMs ? fmtDuration(fb.avgReplyDelayMs) : '-' }),
            h(StatTile, { label: t('fbEffective'), value: fmtDuration(fb.effectiveIntervalMs) }),
            h(StatTile, { label: t('fbPending'), value: String(fb.pendingCount || 0) }),
          ),
          fb.status === 'cooling'
            ? h('div', { style: { ...styles.sub, color: 'var(--dsw-alias-state-warning-primary, #d48806)' } },
                t('fbCoolUntil').replace('{time}', fmtClock(fb.coolUntil)),
                h('button', { type: 'button', className: 'dpc-btn-ghost', style: { ...styles.btnSmall, marginLeft: 8 }, disabled: busy, onClick: clearCooldown }, t('fbClearCooldown')),
              )
            : fb.status === 'warming'
              ? h('div', { style: styles.sub }, t('fbWarmUntil').replace('{time}', fmtClock(fb.warmUntil)))
              : fb.status === 'normal'
                ? h('div', { style: styles.sub }, t('fbCoolProgress').replace('{n}', String(Math.max(1, (fb.coolAfterMisses || 3) - (fb.consecutiveMisses || 0)))))
                : null,
          h('div', { style: styles.sub }, t('fbNote')),
        ),
      );

      /* ── 投递：拆条、拟真节奏、微信目标与拆条预览 ─────────────────── */
      const deliveryPane = h('div', { style: styles.tabPane, role: 'tabpanel', id: 'dpc-pane-delivery', 'aria-labelledby': 'dpc-tab-delivery' },
        h('div', { style: styles.card },
          h('h3', { style: styles.h3 }, t('split')),
          h('div', { style: styles.grid },
            h(Field, { t, name: 'splitEnabled', hint: 'splitHint', full: true, inline: true }, h(Toggle, { checked: c.splitEnabled !== false, onChange: (v) => set('splitEnabled', v) })),
            numField('maxChars', (v) => set('maxChars', v)),
            numField('minChars', (v) => set('minChars', v)),
            h(Field, { t, name: 'humanPace', hint: 'humanPaceHint', full: true, inline: true }, h(Toggle, { checked: c.humanPace !== false, onChange: (v) => set('humanPace', v) })),
            c.humanPace !== false ? numField('paceBaseMs', (v) => set('paceBaseMs', v)) : null,
            c.humanPace !== false ? numField('pacePerCharMs', (v) => set('pacePerCharMs', v)) : null,
            c.humanPace !== false ? numField('paceJitter', (v) => set('paceJitter', v)) : null,
          ),
        ),

        h('div', { style: styles.card },
          h('h3', { style: styles.h3 }, t('weixin')),
          h('div', { style: styles.grid },
            h(Field, { t, name: 'wxEnabled', hint: 'wxHint', full: true, inline: true }, h(Toggle, { checked: !!(c.weixin && c.weixin.enabled), onChange: (v) => setWx('enabled', v) })),
            h(Field, { t, name: 'wxUserId', full: true },
              h('select', { value: (c.weixin && c.weixin.userId) || '', onChange: (e) => setWx('userId', e.target.value), className: 'dpc-control', style: styles.selectInput, 'aria-label': t('wxUserId') },
                h('option', { value: '' }, t('autoDiscover')),
                wxUsers.map((u) => h('option', { key: u, value: u }, u)),
              ),
            ),
            h(Field, { t, name: 'wxSessionId', full: true },
              h('select', { value: (c.weixin && c.weixin.sessionId) || '', onChange: (e) => setWx('sessionId', e.target.value), className: 'dpc-control', style: styles.selectInput, 'aria-label': t('wxSessionId') },
                h('option', { value: '' }, t('autoDiscover')),
                wxSessions.map((s) => h('option', { key: s.sessionId, value: s.sessionId },
                  (s.title || s.userId || s.sessionId || '').slice(0, 40) + ' · ' + s.sessionId.slice(0, 13),
                )),
              ),
            ),
          ),
        ),

        h('div', { style: styles.card },
          h('h3', { style: styles.h3 }, t('previewTitle')),
          h('p', { style: styles.paragraph }, t('previewHint')),
          h('textarea', { value: previewText, maxLength: PREVIEW_MAX, onChange: (e) => setPreviewText(e.target.value), className: 'dpc-control', style: { ...styles.area, minHeight: 64 }, placeholder: '诶，上次说的那个 PPT 写好了没？…', 'aria-label': t('previewTitle') }),
          h('div', { style: { ...styles.hint, alignSelf: 'flex-end' } }, Array.from(previewText || '').length + ' / ' + PREVIEW_MAX),
          h('button', {
            type: 'button', className: 'dpc-btn-ghost', style: { ...styles.btnGhost, alignSelf: 'flex-start' }, disabled: previewBusy || !previewText.trim(),
            onClick: () => {
              if (!previewText.trim()) return;
              setPreviewBusy(true);
              postPreview(previewText)
                .then((v) => setPreview(v))
                .catch((e) => setPreview({ error: e && e.message ? e.message : String(e) }))
                .then(() => setPreviewBusy(false));
            },
          }, previewBusy ? t('previewing') : t('previewBtn')),
          preview ? (preview.error
            ? h('div', { style: { color: '#e00', fontSize: 12 } }, preview.error)
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: styles.sub }, t('previewTotal').replace('{n}', String(preview.total || 0)).replace('{time}', fmtDuration(preview.totalPauseMs))),
                (preview.steps || []).map((s, i) => h('div', {
                  key: i,
                  style: styles.listItem,
                }, (i + 1) + '. ' + s.text + ' · ' + s.chars + '字 / +' + fmtDuration(s.pauseMs))),
              )) : null,
        ),
      );

      /* ── 运行：引擎状态、今日投递统计与回执 ──────────────────────── */
      const runtimePane = h('div', { style: styles.tabPane, role: 'tabpanel', id: 'dpc-pane-runtime', 'aria-labelledby': 'dpc-tab-runtime' },
        h('div', { style: styles.card },
          h('h3', { style: styles.h3 }, t('runtime')),
          h('div', { style: styles.statGrid },
            h(StatTile, { label: t('rtToday'), value: String(runtime ? runtime.dayCount : 0) }),
            h(StatTile, { label: t('rtOk'), value: String(runtime ? runtime.todaySent : 0) }),
            h(StatTile, { label: t('rtFails'), value: String(runtime ? runtime.todayFails : 0) }),
            h(StatTile, { label: t('rtLast'), value: fmtTime(runtime && runtime.lastDeliveryAt) }),
          ),
          runtime && runtime.lastFailureReason
            ? h('div', { style: { fontSize: 12, color: '#9a6700' } }, t('rtFailure') + ': ' + runtime.lastFailureReason)
            : null,
          h('div', { style: styles.sub }, t('rtNote')),
          runtime && Array.isArray(runtime.receipts) && runtime.receipts.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                runtime.receipts.map((r, i) => h('div', {
                  key: (r.at || '') + i,
                  style: styles.listItem,
                },
                  fmtTime(r.at) + ' · ' + t('rtOk') + ' ' + (r.ok || 0) + '/' + (r.total || 0)
                    + (r.fails ? ' · ' + t('rtFails') + ' ' + r.fails : '')
                    + (r.stopped ? ' · ' + r.stopped : '')
                    + (r.opening ? ' · ' + r.opening : ''),
                )),
              )
            : h('div', { style: styles.sub }, t('rtNone')),
          h('div', { style: styles.sub }, t('privacyNote')),
        ),
      );

      const issues = validateDraft(c, t);
      return h('div', { style: styles.page },
        h('div', { style: styles.heroHeader },
          h('img', { src: LOGO_DATA_URI, alt: '', 'aria-hidden': 'true', style: styles.heroAvatar }),
          h('div', { style: styles.heroBody },
            h('div', { style: styles.heroTopRow },
              h('div', { style: styles.heroTitleLine },
                h('h2', { style: styles.heading }, t('title')),
                h('span', { style: c.enabled ? styles.heroPill : styles.heroPillOff }, c.enabled ? t('enabled') : t('inactiveStatus')),
                h('span', { style: styles.heroEngine, title: t('engine') + ': ' + (engine ? t('engineOn') : t('engineOff')) },
                  h('span', { 'aria-hidden': 'true', style: styles.engineDot(engine) }),
                  engine ? t('engineBadgeOn') : t('engineBadgeOff'),
                ),
              ),
              h('div', { style: styles.familyActions },
                h('span', { className: 'dpc-icon-action', style: styles.iconAction },
                  h('button', {
                    type: 'button', className: 'dpc-icon-btn', style: styles.iconButton, disabled: load.status === 'loading',
                    'aria-label': t('reload'), 'aria-describedby': 'dpc-tip-refresh', onClick: loadData,
                  }, Glyph(ICON_REFRESH)),
                  h('span', { id: 'dpc-tip-refresh', role: 'tooltip', className: 'dpc-icon-tooltip', style: styles.iconTooltip }, t('reload')),
                ),
                h('span', { className: 'dpc-icon-action', style: styles.iconAction },
                  h('button', {
                    type: 'button', className: 'dpc-icon-btn', style: styles.iconButton, disabled: reloadBusy,
                    'aria-label': t('reloadPlugin'), 'aria-describedby': 'dpc-tip-reload', onClick: reloadPlugin,
                  }, Glyph(ICON_RELOAD)),
                  h('span', { id: 'dpc-tip-reload', role: 'tooltip', className: 'dpc-icon-tooltip', style: styles.iconTooltip }, reloadBusy ? t('reloading') : t('reloadPlugin')),
                ),
                h('span', { className: 'dpc-icon-action', style: styles.iconAction },
                  h('a', {
                    className: 'dpc-icon-btn', style: styles.iconButton, href: GITHUB_URL, target: '_blank', rel: 'noopener noreferrer',
                    'aria-label': t('helpFeedback'), 'aria-describedby': 'dpc-tip-github',
                  }, Glyph(ICON_GITHUB)),
                  h('span', { id: 'dpc-tip-github', role: 'tooltip', className: 'dpc-icon-tooltip', style: styles.iconTooltip }, t('helpFeedback')),
                ),
              ),
            ),
            h('p', { style: styles.intro }, t('intro')),
          ),
        ),

        h('div', { style: styles.tabs, role: 'tablist', 'aria-label': t('tabsLabel') },
          TABS.map((tabDef) => h('button', {
            key: tabDef.id, id: 'dpc-tab-' + tabDef.id, type: 'button', role: 'tab', 'aria-selected': tab === tabDef.id,
            'aria-controls': 'dpc-pane-' + tabDef.id,
            className: 'dpc-tab', style: tab === tabDef.id ? { ...styles.tab, ...styles.tabActive } : styles.tab,
            onClick: () => setTab(tabDef.id),
          }, t(tabDef.label))),
        ),

        tab === 'timing' ? timingPane : tab === 'delivery' ? deliveryPane : tab === 'runtime' ? runtimePane : basicPane,

        h('div', { style: styles.actionBar },
          h('span', {
            role: 'status',
            style: { ...styles.actionNote, color: issues.length || (msg && !msg.ok) ? '#e00' : msg ? '#1a7f37' : dirty ? '#9a6700' : undefined, flex: '1 1 260px', minWidth: 0 },
          }, issues.length ? issues.join('；') : msg ? msg.text : dirty ? t('unsaved') : t('savedState')),
          h('button', { type: 'button', className: 'dpc-btn', style: styles.btn, disabled: busy || !dirty || issues.length > 0, onClick: save }, busy ? t('saving') : t('save')),
        ),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-proactive-chat: dictionaries');
      ctx.effect(injectStyles, 'dsh-proactive-chat: styles');
      const t = ctx.locale.bind(NS);
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 19,
        label: () => t('nav'),
        locale: NS,
        inject: () => ({ t }),
      }, SettingsSection));
      // 设置页左侧栏图标：与大肥鱼人设插件同一张头像，家族其它设置页不再落回默认齿轮。
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: SECTION_ID,
      }, function SettingsIcon(props) {
        const size = (props && props.size) || 16;
        return h('img', {
          src: LOGO_DATA_URI, alt: '', 'aria-hidden': 'true', draggable: false,
          width: size, height: size,
          style: { display: 'block', width: size, height: size, borderRadius: 4, objectFit: 'cover', flexShrink: 0 },
        });
      }));
    }

    exports.apply = apply;
    exports.inject = ['slots', 'locale'];
    exports.NS = NS;
    exports.SECTION_ID = SECTION_ID;
    exports.SettingsSection = SettingsSection;
    exports.GITHUB_URL = GITHUB_URL;
    exports.RELOAD_PATH = RELOAD_PATH;
    exports.EVENTS_PATH = EVENTS_PATH;
    return module.exports;
  },
});
