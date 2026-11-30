'use strict';
/**
 * paths.js — 所有落盘位置只在这里算一次（CommonJS 版）
 *
 * 为什么要有这个文件：之前每个 MCP 各写各的绝对路径，换台机器就全崩，
 * 而且写死的路径里带着开发者的用户名。
 *
 * 优先级：环境变量 > config.json 的 paths 段 > <包目录>/data/
 * 相对路径一律按包目录解析，`~` 按用户主目录解析。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const PKG = path.dirname(__dirname);   // 包根目录

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PKG, 'config.json'), 'utf8')) || {};
  } catch {
    return {};
  }
}

const cfg = readConfig();
const pp = cfg.paths || {};

function expand(value) {
  if (!value) return '';
  let s = String(value).trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  if (path.isAbsolute(s)) return path.normalize(s);
  return path.resolve(PKG, s);   // 相对路径按包目录算
}

/** 环境变量 > 配置 > 默认值 */
function pick(envName, cfgValue, fallback) {
  if (process.env[envName]) return expand(process.env[envName]);
  const fromCfg = expand(cfgValue);
  if (fromCfg) return fromCfg;
  return fallback;
}

const DATA = pick('YUYOU_DATA', pp.data, path.join(PKG, 'data'));
const DIARY = pick('YUYOU_DIARY', pp.diary, path.join(DATA, 'diary'));
const DRAWINGS = pick('YUYOU_DRAWINGS', pp.drawings, path.join(DATA, 'drawings'));
const STATE = pick('YUYOU_STATE', pp.state, path.join(DATA, 'state'));
const MODEL_DIR = pick('YUYOU_MODEL_DIR', pp.modelDir, path.join(DATA, 'models', 'bge-small-zh'));
const INDEX = pick('YUYOU_MEMORY_INDEX', pp.memoryIndex, path.join(DATA, 'memory-index.npz'));
const META = path.join(path.dirname(INDEX), 'memory-index-meta.jsonl');
const CHAR = pick('YUYOU_CHAR_MEMORY', pp.charMemory, path.join(DATA, 'memory'));
const MEM_ENGINE = path.join(PKG, 'mcp', 'mem_engine.py');

// Python 解释器是命令不是路径，交给 PATH；要指定就设 YUYOU_PYTHON
const PYTHON = process.env.YUYOU_PYTHON || (cfg.paths && cfg.paths.python) || 'python';

function ensureDir(dir) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return dir;
}

module.exports = {
  PKG, cfg, DATA, DIARY, DRAWINGS, STATE, MODEL_DIR, INDEX, META, CHAR, MEM_ENGINE, PYTHON, ensureDir,
};
