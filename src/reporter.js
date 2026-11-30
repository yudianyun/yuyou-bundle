/**
 * reporter.js — 报错直接发到 QQ
 *
 * 目的：出问题不用翻日志。她那边安静了，你的 QQ 会收到一条带编号的报错。
 *
 * 编号表（以后加新错误就往这里加）：
 *   E001  调 DSH 失败（模型没回/网关错）
 *   E002  发 QQ 失败（网关拒绝/SnowLuma 断）
 *   E003  处理消息时抛异常（代码 bug，带错误类型和位置）
 *   E004  配置有问题（缺字段/格式错）
 *   E005  工具/外部接口失败（TTS、ASR、看图的 API）
 *   E006  闸门/判断本身出错（判不了、超时）
 *   E007  会话太忙 / 超时未回
 *   E008  未捕获异常（进程级兜底）
 */

const CODES = {
  E001: '调 DSH 失败',
  E002: '发 QQ 失败',
  E003: '处理消息时抛异常',
  E004: '配置有问题',
  E005: '外部接口失败',
  E006: '判断/闸门出错',
  E007: '会话忙或超时',
  E008: '未捕获异常',
};

export class Reporter {
  /**
   * @param {{onebot: any, ownerQQ: string, log: Function, throttleMs?: number}} deps
   */
  constructor({ onebot, ownerQQ, log = console.log, throttleMs = 3 * 60 * 1000 }) {
    this.onebot = onebot;
    this.ownerQQ = String(ownerQQ);
    this.log = log;
    this.throttleMs = throttleMs;
    this.lastAt = new Map();   // code → 上次发送时间
    this.counts = new Map();   // code → 累计次数
  }

  /** 发一条报错到主人 QQ（同一个编号 3 分钟内只发一次，但计数照加） */
  async report(code, detail = '', { force = false } = {}) {
    const key = CODES[code] ? code : 'E003';
    const n = (this.counts.get(key) || 0) + 1;
    this.counts.set(key, n);
    const title = CODES[key] || '未知错误';
    const line = `[${key}] ${title}${detail ? '：' + String(detail).slice(0, 120) : ''}`;
    this.log(`[report] ${line}（第 ${n} 次）`);

    const now = Date.now();
    if (!force && now - (this.lastAt.get(key) || 0) < this.throttleMs) return false;
    this.lastAt.set(key, now);

    const times = n > 1 ? `（今天第 ${n} 次）` : '';
    const text = `【自检】${line}${times}`;
    try {
      await this.onebot.send(`private:${this.ownerQQ}`, text);
      return true;
    } catch (e) {
      this.log('[report] 报错本身也没发出去：', e?.message ?? e);
      return false;
    }
  }

  /** 从异常里提炼一句人话 */
  static describe(err) {
    const msg = String(err?.message ?? err ?? '未知');
    const name = err?.name ? `${err.name}: ` : '';
    // 只留第一行，去掉堆栈噪音
    return (name + msg.split('\n')[0]).slice(0, 140);
  }

  /** 进程级兜底 */
  install() {
    process.on('uncaughtException', (e) => {
      void this.report('E008', Reporter.describe(e));
    });
    process.on('unhandledRejection', (e) => {
      void this.report('E008', Reporter.describe(e));
    });
  }
}
