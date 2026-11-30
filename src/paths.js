/**
 * paths.js — 落盘位置解析（ESM 版，给桥接本体用）
 *
 * 与 mcp/paths.js 同一套规则：环境变量 > config.json 的 paths 段 > <包目录>/data/
 * 两处都改的时候要一起改，别只改一边。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const PKG = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PKG, 'config.json'), 'utf8')) || {};
  } catch {
    return {};
  }
}

export const cfg = readConfig();
const pp = cfg.paths || {};

function expand(value) {
  if (!value) return '';
  let s = String(value).trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  if (path.isAbsolute(s)) return path.normalize(s);
  return path.resolve(PKG, s);
}

function pick(envName, cfgValue, fallback) {
  if (process.env[envName]) return expand(process.env[envName]);
  const fromCfg = expand(cfgValue);
  if (fromCfg) return fromCfg;
  return fallback;
}

export const DATA = pick('YUYOU_DATA', pp.data, path.join(PKG, 'data'));
export const DIARY = pick('YUYOU_DIARY', pp.diary, path.join(DATA, 'diary'));
export const DRAWINGS = pick('YUYOU_DRAWINGS', pp.drawings, path.join(DATA, 'drawings'));
export const STATE_DIR = pick('YUYOU_STATE', pp.state, path.join(DATA, 'state'));
export const MODEL_DIR = pick('YUYOU_MODEL_DIR', pp.modelDir, path.join(DATA, 'models', 'bge-small-zh'));
export const MEMORY_INDEX = pick('YUYOU_MEMORY_INDEX', pp.memoryIndex, path.join(DATA, 'memory-index.npz'));

/**
 * DeepSeek key 的来源，按优先级：
 *   1. 环境变量 DEEPSEEK_API_KEY
 *   2. config.json 的 deepseek.apiKey（明文，不推荐）
 *   3. config.json 的 deepseek.keyFile（DPAPI 加密文件，默认 <data>/deepseek-api-key.dpapi）
 * 返回 { apiKey } 或 { keyFile }，让调用方决定怎么解。
 */
export function deepseekKeySource() {
  const env = process.env.DEEPSEEK_API_KEY;
  if (env) return { apiKey: String(env).trim(), from: 'env' };
  const d = cfg.deepseek || {};
  if (d.apiKey) return { apiKey: String(d.apiKey).trim(), from: 'config' };
  const file = d.keyFile ? expand(d.keyFile) : path.join(DATA, 'deepseek-api-key.dpapi');
  return { keyFile: file, from: 'file' };
}
