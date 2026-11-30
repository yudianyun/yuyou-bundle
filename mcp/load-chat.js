'use strict';
/**
 * load-chat.js — 把「她聊过什么」从两处数据源合并成一份
 *
 * 为什么单独抽出来：这段逻辑之前在 mcp-memory.js 和 mem_engine.py 里各有一份，
 * 改一处忘一处就会出现"向量检索有新数据、字面检索没有"这种静默缺口。
 * 现在 JS 侧只有这一份，mcp-memory 引它。
 * （Python 那份在 mem_engine.py 的 _rows_live()，跨语言没法共用，改动时两处一起改。）
 */

const fs = require('fs');

function readJson(p, fallback) {
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    return d && typeof d === 'object' ? d : fallback;
  } catch {
    return fallback;
  }
}

/**
 * @param {{ liveFile: string, legacyFile?: string }} opts
 *   liveFile   桥接自己的 state.json（迁移后所有对话写这里）
 *   legacyFile SurfCore 时代的 social-v2.json（只作历史并入）
 * @returns {Array<{space:string,when:number|null,key:string,who:string,text:string}>}
 */
function loadChat({ liveFile, legacyFile } = {}) {
  const rows = [];
  const seen = new Set();

  const push = (key, who, text, when) => {
    const t = String(text).slice(0, 300);
    const sig = `${who}|${t}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    rows.push({ space: 'chat', when: when || null, key, who, text: t });
  };

  // 1) 活状态
  const live = liveFile ? readJson(liveFile, {}) : {};
  for (const [key, st] of Object.entries(live.conversations || {})) {
    for (const m of (st.messages || [])) {
      if (!m || !m.text) continue;
      const t = Number(m.at) || 0;
      push(key, m.isSelf ? '我' : (m.from || '对方'), m.text, t > 1e12 ? t / 1000 : (t || null));
    }
  }

  // 2) 旧快照：当历史并入，重复的按「谁说的 + 内容」去掉
  const legacy = legacyFile ? readJson(legacyFile, {}) : {};
  for (const [key, st] of Object.entries(legacy.conversations || {})) {
    for (const m of (st.recentMessages || [])) {
      if (!m || !m.text) continue;
      push(key, m.isSelf ? '我' : (m.sender || '对方'), m.text, Number(m.time) || null);
    }
  }

  return rows;
}

module.exports = { loadChat, readJson };
