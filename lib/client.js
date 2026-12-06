// dsh-proactive-chat / lib/client.js
// 设置页里的「主动聊天」配置菜单：host 桥读状态 / 提交，slot 渲染成 React 面板。
// 注意：factory 保持无副作用，所有资源在 apply 内用 ctx.effect 注册并返回 cleanup。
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

    const zh = {
      nav: '主动聊天',
      title: '主动聊天 · 陪伴设置',
      intro: '让大肥鱼在空闲时主动找老大聊天、把回复拆成多条小消息。设置即时生效，无需重启。',
      loading: '正在读取配置…',
      loadFail: '读取配置失败',
      reload: '重新读取',
      save: '保存设置',
      saving: '保存中…',
      saved: '已保存',
      saveFail: '保存失败',
      general: '基本',
      enabled: '启用主动聊天',
      enabledHint: '关掉后定时唤醒完全停止，不会主动发消息。',
      scope: '生效范围',
      scopeHint: '只对你显式登记的工作区/会话生效；越细越优先。',
      scopeGlobal: '全局（所有会话）',
      scopeWorkspace: '指定工作区',
      scopeSession: '指定会话',
      mood: '主动时的语气 / 引导',
      moodHint: '用来提示 AI 主动开口时的情绪与风格，例如「带点小情绪、会追问前文」。',
      timing: '节奏',
      intervalMs: '主动间隔（毫秒）',
      minIdleMs: '最小空闲（毫秒）',
      maxPerDay: '每天最多主动（次）',
      maxPerDayHint: '0 表示不限次数。',
      quietHours: '静默时段',
      quietHoursHint: '如 23:00-07:00；多个用逗号分隔，留空表示全天。',
      split: '拆条',
      splitEnabled: '把回复拆成多条小消息',
      splitHint: '按语义拆条、逐条发送，像一条条打字。',
      maxChars: '每条最大字符',
      minChars: '每条最小字符',
      humanPace: '拟真打字节奏',
      humanPaceHint: '按字数/语气/标点动态决定每条间隔，像真人拿着手机一句句打；关掉则匀速发。',
      paceBaseMs: '基础停顿（毫秒）',
      pacePerCharMs: '每字打字时间（毫秒）',
      paceJitter: '节奏随机度（0–1）',
      weixin: '微信投递',
      wxEnabled: '投递到微信',
      wxUserId: '目标微信用户 ID',
      wxSessionId: '目标会话 ID',
      wxHint: '从下拉里选 DSH 现有的会话；留空则自动发现。',
      autoDiscover: '自动发现（留空）',
      targets: '登记工作区 / 会话',
      targetsHint: '勾选后才会在对应工作区/会话触发主动聊天。',
      cwdCol: '工作区',
      sessionCol: '会话 / 用户',
      noSessions: '没有发现微信会话（在微信发一条消息后刷新）。',
      refresh: '刷新会话列表',
      engine: '引擎状态',
      engineOn: '运行中',
      engineOff: '未运行',
      tip: '提示：板子上的改动点「保存设置」后即刻生效。',
    };
    const en = {
      nav: 'Proactive Chat',
      title: 'Proactive chat · companion settings',
      intro: 'Let the fish reach out to you when idle and split replies into several small messages. Changes apply immediately; no restart needed.',
      loading: 'Loading settings…',
      loadFail: 'Failed to load settings',
      reload: 'Reload',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      saveFail: 'Save failed',
      general: 'General',
      enabled: 'Enable proactive chat',
      enabledHint: 'Off stops the scheduled wakeup entirely; no proactive messages.',
      scope: 'Scope',
      scopeHint: 'Only registered workspaces/sessions trigger; more specific wins.',
      scopeGlobal: 'Global (all sessions)',
      scopeWorkspace: 'Selected workspaces',
      scopeSession: 'Selected sessions',
      mood: 'Tone / guidance',
      moodHint: 'Hints the tone and emotion when starting a proactive message.',
      timing: 'Timing',
      intervalMs: 'Interval (ms)',
      minIdleMs: 'Min idle (ms)',
      maxPerDay: 'Max proactive per day',
      maxPerDayHint: '0 means unlimited.',
      quietHours: 'Quiet hours',
      quietHoursHint: 'e.g. 23:00-07:00; comma separated; empty = all day.',
      split: 'Message splitting',
      splitEnabled: 'Split replies into small messages',
      splitHint: 'Semantic split, sent one by one, like typing on a phone.',
      maxChars: 'Max chars per message',
      minChars: 'Min chars per message',
      humanPace: 'Human typing pace',
      humanPaceHint: 'Dynamic gaps by length/tone/punctuation, like typing on a phone; off = uniform.',
      paceBaseMs: 'Base pause (ms)',
      pacePerCharMs: 'Per-char typing (ms)',
      paceJitter: 'Rhythm jitter (0–1)',
      weixin: 'WeChat delivery',
      wxEnabled: 'Deliver to WeChat',
      wxUserId: 'Target WeChat user ID',
      wxSessionId: 'Target session ID',
      wxHint: 'Pick from existing DSH sessions; leave empty to auto-discover.',
      autoDiscover: 'Auto-discover (empty)',
      targets: 'Register workspaces / sessions',
      targetsHint: 'Only checked ones trigger proactive chat.',
      cwdCol: 'Workspace',
      sessionCol: 'Session / user',
      noSessions: 'No WeChat session found (send a message in WeChat, then refresh).',
      refresh: 'Refresh sessions',
      engine: 'Engine status',
      engineOn: 'Running',
      engineOff: 'Stopped',
      tip: 'Tip: click “Save” to apply your changes immediately.',
    };

    function fetchStatus() {
      if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
      return fetch(STATUS_PATH, { headers: { accept: 'application/json' } })
        .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then((b) => { if (!b || b.ok !== true) throw new Error((b && b.error) || 'malformed payload'); return b.value; });
    }
    function postMutate(patch) {
      if (typeof fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
      return fetch(MUTATE_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ patch }),
      })
        .then((r) => r.json().then((b) => { if (!r.ok) throw new Error('HTTP ' + r.status); if (!b || b.ok !== true) throw new Error((b && b.error) || 'request rejected'); return b.value; }));
    }

    const card = { border: '1px solid var(--dsh-border-color, #d0d7de)', borderRadius: 10, padding: 16, marginBottom: 14 };
    const row = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10 };
    const label = { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 };
    const sub = { fontSize: 12, opacity: 0.65 };
    const numInput = { width: 140, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsh-border-color, #d0d7de)', background: 'transparent', color: 'inherit' };
    const textInput = { width: 260, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsh-border-color, #d0d7de)', background: 'transparent', color: 'inherit' };
    const area = { width: '100%', minHeight: 64, padding: 8, borderRadius: 6, border: '1px solid var(--dsh-border-color, #d0d7de)', background: 'transparent', color: 'inherit', resize: 'vertical' };
    const btn = { padding: '7px 16px', borderRadius: 6, border: '1px solid var(--dsh-primary-color, #247bbf)', background: 'var(--dsh-primary-color, #247bbf)', color: '#fff', cursor: 'pointer' };
    const btnGhost = { padding: '6px 12px', borderRadius: 6, border: '1px solid var(--dsh-border-color, #d0d7de)', background: 'transparent', color: 'inherit', cursor: 'pointer' };
    const h3 = { margin: '0 0 10px', fontSize: 15, fontWeight: 600 };

    function Field(props) {
      const { t, name, hint, children } = props;
      return h('div', { style: row },
        h('label', { style: label },
          h('span', null, t(name)),
          hint ? h('span', { style: sub }, t(hint)) : null,
        ),
        children,
      );
    }

    function Toggle(props) {
      const { checked, onChange } = props;
      return h('input', { type: 'checkbox', checked: !!checked, onChange: (e) => onChange(e.target.checked), style: { width: 18, height: 18, cursor: 'pointer' } });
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

      const applyValue = React.useCallback((value) => {
        setCfg(value.config || {});
        const ss = Array.isArray(value.sessions) ? value.sessions : [];
        setSessions(ss);
        // 工作区目录：优先用 host 提供的 DSH 全量列表，降级到会话里出现的 cwd。
        if (Array.isArray(value.workspaces) && value.workspaces.length) setWorkspaces(value.workspaces);
        else {
          const ws = new Map();
          for (const s of ss) if (s.cwd) ws.set(s.cwd, { cwd: s.cwd });
          setWorkspaces([...ws.values()]);
        }
        setEngine(!!(value.engine && value.engine.running));
      }, []);

      const loadData = React.useCallback(() => {
        setLoad({ status: 'loading' });
        fetchStatus()
          .then((value) => { applyValue(value); setLoad({ status: 'ready' }); })
          .catch((error) => setLoad({ status: 'error', message: error && error.message ? error.message : String(error) }));
      }, [applyValue]);

      React.useEffect(() => { loadData(); }, [loadData]);

      const set = (key, value) => setCfg((c) => ({ ...(c || {}), [key]: value }));
      const setWx = (key, value) => setCfg((c) => ({ ...(c || {}), weixin: { ...(c && c.weixin || {}), [key]: value } }));

      const toggleKeyIn = (dictKey, key) => setCfg((c) => {
        const d = { ...((c && c[dictKey]) || {}) };
        if (Object.prototype.hasOwnProperty.call(d, key)) delete d[key];
        else d[key] = {};
        return { ...(c || {}), [dictKey]: d };
      });

      const save = React.useCallback(() => {
        if (!cfg) return;
        setBusy(true); setMsg(null);
        const patch = {
          enabled: !!cfg.enabled,
          scope: cfg.scope || 'global',
          mood: typeof cfg.mood === 'string' ? cfg.mood : '',
          intervalMs: Number(cfg.intervalMs) || 0,
          minIdleMs: Number(cfg.minIdleMs) || 0,
          maxPerDay: Number(cfg.maxPerDay) || 0,
          quietHours: typeof cfg.quietHours === 'string' ? cfg.quietHours : '',
          splitEnabled: cfg.splitEnabled !== false,
          maxChars: Number(cfg.maxChars) || 0,
          minChars: Number(cfg.minChars) || 0,
          humanPace: cfg.humanPace !== false,
          paceBaseMs: Number(cfg.paceBaseMs) || 0,
          pacePerCharMs: Number(cfg.pacePerCharMs) || 0,
          paceJitter: Number(cfg.paceJitter) || 0,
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

      if (load.status === 'loading') return h('div', { style: card }, t('loading'));
      if (load.status === 'error') return h('div', { style: card },
        h('div', { style: { color: '#e00', marginBottom: 8 } }, t('loadFail') + ': ' + load.message),
        h('button', { type: 'button', style: btnGhost, onClick: loadData }, t('reload')),
      );

      const c = cfg || {};
      const ws = c.workspaces || {};
      const ss = c.sessions || {};
      const cwds = (workspaces || []).map((w) => w.cwd).filter(Boolean);
      const wxUsers = [...new Set(sessions.map((s) => s.userId).filter(Boolean))];
      const wxSessions = sessions.filter((s) => s.sessionId);

      return h('div', null,
        h('div', { style: card },
          h('h3', { style: h3 }, t('title')),
          h('p', { style: { margin: '0 0 12px', fontSize: 13, opacity: 0.8 } }, t('intro')),
          h(Field, { t, name: 'enabled', hint: 'enabledHint' }, h(Toggle, { checked: c.enabled, onChange: (v) => set('enabled', v) })),
          h(Field, { t, name: 'mood', hint: 'moodHint' },
            h('textarea', { value: c.mood || '', onChange: (e) => set('mood', e.target.value), style: area, placeholder: t('moodHint') }),
          ),
        ),

        h('div', { style: card },
          h('h3', { style: h3 }, t('timing')),
          h(Field, { t, name: 'intervalMs' }, h('input', { type: 'number', min: 30000, step: 60000, value: c.intervalMs ?? '', onChange: (e) => set('intervalMs', e.target.value), style: numInput })),
          h(Field, { t, name: 'minIdleMs' }, h('input', { type: 'number', min: 0, step: 60000, value: c.minIdleMs ?? '', onChange: (e) => set('minIdleMs', e.target.value), style: numInput })),
          h(Field, { t, name: 'maxPerDay', hint: 'maxPerDayHint' }, h('input', { type: 'number', min: 0, value: c.maxPerDay ?? '', onChange: (e) => set('maxPerDay', e.target.value), style: numInput })),
          h(Field, { t, name: 'quietHours', hint: 'quietHoursHint' }, h('input', { type: 'text', value: c.quietHours ?? '', onChange: (e) => set('quietHours', e.target.value), style: textInput, placeholder: '23:00-07:00' })),
        ),

        h('div', { style: card },
          h('h3', { style: h3 }, t('split')),
          h(Field, { t, name: 'splitEnabled', hint: 'splitHint' }, h(Toggle, { checked: c.splitEnabled !== false, onChange: (v) => set('splitEnabled', v) })),
          h(Field, { t, name: 'maxChars' }, h('input', { type: 'number', min: 20, value: c.maxChars ?? '', onChange: (e) => set('maxChars', e.target.value), style: numInput })),
          h(Field, { t, name: 'minChars' }, h('input', { type: 'number', min: 1, value: c.minChars ?? '', onChange: (e) => set('minChars', e.target.value), style: numInput })),
          h(Field, { t, name: 'humanPace', hint: 'humanPaceHint' }, h(Toggle, { checked: c.humanPace !== false, onChange: (v) => set('humanPace', v) })),
          c.humanPace !== false ? h('div', null,
            h(Field, { t, name: 'paceBaseMs' }, h('input', { type: 'number', min: 0, step: 50, value: c.paceBaseMs ?? '', onChange: (e) => set('paceBaseMs', e.target.value), style: numInput })),
            h(Field, { t, name: 'pacePerCharMs' }, h('input', { type: 'number', min: 0, step: 2, value: c.pacePerCharMs ?? '', onChange: (e) => set('pacePerCharMs', e.target.value), style: numInput })),
            h(Field, { t, name: 'paceJitter' }, h('input', { type: 'number', min: 0, max: 1, step: 0.05, value: c.paceJitter ?? '', onChange: (e) => set('paceJitter', e.target.value), style: numInput })),
          ) : null,
        ),

        h('div', { style: card },
          h('h3', { style: h3 }, t('weixin')),
          h(Field, { t, name: 'wxEnabled', hint: 'wxHint' }, h(Toggle, { checked: !!(c.weixin && c.weixin.enabled), onChange: (v) => setWx('enabled', v) })),
          h(Field, { t, name: 'wxUserId', hint: 'wxHint' },
            h('select', { value: (c.weixin && c.weixin.userId) || '', onChange: (e) => setWx('userId', e.target.value), style: { ...numInput, width: 260 } },
              h('option', { value: '' }, t('autoDiscover')),
              wxUsers.map((u) => h('option', { key: u, value: u }, u)),
            ),
          ),
          h(Field, { t, name: 'wxSessionId', hint: 'wxHint' },
            h('select', { value: (c.weixin && c.weixin.sessionId) || '', onChange: (e) => setWx('sessionId', e.target.value), style: { ...numInput, width: 260 } },
              h('option', { value: '' }, t('autoDiscover')),
              wxSessions.map((s) => h('option', { key: s.sessionId, value: s.sessionId },
                (s.title || s.userId || s.sessionId || '').slice(0, 40) + ' · ' + s.sessionId.slice(0, 13),
              )),
            ),
          ),
        ),

        h('div', { style: card },
          h('h3', { style: h3 }, t('targets')),
          h(Field, { t, name: 'scope', hint: 'scopeHint' },
            h('select', { value: c.scope || 'global', onChange: (e) => set('scope', e.target.value), style: numInput },
              h('option', { value: 'global' }, t('scopeGlobal')),
              h('option', { value: 'workspace' }, t('scopeWorkspace')),
              h('option', { value: 'session' }, t('scopeSession')),
            ),
          ),
          h('p', { style: { margin: '0 0 10px', fontSize: 12, opacity: 0.7 } }, t('targetsHint')),
          h('div', { style: { display: 'flex', gap: 24, flexWrap: 'wrap' } },
            h('div', { style: { flex: '1 1 220px' } },
              h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 6 } }, t('cwdCol')),
              cwds.length ? cwds.map((cwd) => h('label', { key: cwd, style: { display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 6, fontSize: 12, cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: Object.prototype.hasOwnProperty.call(ws, cwd), onChange: () => toggleKeyIn('workspaces', cwd) }),
                h('span', null, cwd),
              )) : h('div', { style: sub }, t('noSessions')),
            ),
            h('div', { style: { flex: '1 1 220px' } },
              h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 6 } }, t('sessionCol')),
              sessions.length ? sessions.map((s) => h('label', { key: s.sessionId, style: { display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 6, fontSize: 12, cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: Object.prototype.hasOwnProperty.call(ss, s.sessionId), onChange: () => toggleKeyIn('sessions', s.sessionId) }),
                h('span', null, (s.title || s.userId || s.sessionId || '').slice(0, 36) + (s.cwd ? ' · ' + s.cwd.split('/').pop() : '')),
              )) : h('div', { style: sub }, t('noSessions')),
            ),
          ),
          h('button', { type: 'button', style: { ...btnGhost, marginTop: 8 }, onClick: loadData }, t('refresh')),
        ),

        h('div', { style: card },
          h('div', { style: row },
            h('span', null,
              t('engine') + ': ',
              h('b', { style: { color: engine ? '#1a7f37' : '#9a6700' } }, engine ? t('engineOn') : t('engineOff')),
            ),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
              msg ? h('span', { style: { fontSize: 12, color: msg.ok ? '#1a7f37' : '#e00' } }, msg.text) : null,
              h('button', { type: 'button', style: btn, disabled: busy, onClick: save }, busy ? t('saving') : t('save')),
            ),
          ),
          h('div', { style: sub }, t('tip')),
        ),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-proactive-chat: dictionaries');
      const t = ctx.locale.bind(NS);
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 19,
        label: () => t('nav'),
        locale: NS,
        inject: () => ({ t }),
      }, SettingsSection));
    }

    exports.apply = apply;
    exports.inject = ['slots', 'locale'];
    exports.NS = NS;
    exports.SECTION_ID = SECTION_ID;
    exports.SettingsSection = SettingsSection;
    return module.exports;
  },
});
