// lib/wx.js
// 微信会话发现：从 dsh-weixin 的账号 state.json 里读出 p2p 会话用户。
// 出站投递走宿主 dsh-im 的 send()，本模块只负责发现目标用户。

import fs from 'node:fs';
import path from 'node:path';

/** 从 state.json 读出所有 p2p 会话用户（用于自动发现目标）。 */
export function discoverWeixinUsers(accountDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(accountDir, 'state.json'), 'utf-8'));
    const keys = Object.keys(state?.sessions || {});
    const users = [];
    for (const k of keys) {
      if (k.startsWith('p2p:')) users.push(k.slice(4));
    }
    return users;
  } catch {
    return [];
  }
}
