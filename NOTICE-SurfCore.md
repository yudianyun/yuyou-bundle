# 关于 SurfCore

本项目从 **SurfCore** 发展而来。 SurfCore 是一个把 DSH 接入 QQ / B 站 / 桌宠的插件，
采用 MIT 许可证。

## 借鉴了什么

| 部分 | 来源 | 说明 |
|---|---|---|
| 「插件内看护桥接」的思路 | SurfCore 的 `lib/bridge.js` + `lib/index.js` | 它示范了如何用 `ctx.get('webServer')` 拿到会变的 DSH 端口，再把地址通过 `DSH_WEB_URL` 传给桥接进程 |
| QQ 会话的预设结构 | SurfCore 的 `presets/qq-chat-v2.patch.yml` | 早期直接复制过；现在 `presets/qq-chat-v2.yml` 已重写 |
| 工具边界守卫 | SurfCore 的 `qq-tool-restrict.mjs` | 原样保留（MIT），用于把本地执行类工具从仿真会话里隐藏 |

## 没有沿用的部分

- SurfCore 的桥接 `src/bridge.js`（约 18,000 行）没有使用；本项目有自己的桥接实现（`src/`）。
- SurfCore 的系统提示词（约 10K 字符、面向已废弃工具协议）没有沿用，改成了 `presets/qq-chat-v2.yml` 里的薄版。
- SurfCore 的 WebUI、B 站同步、桌宠等模块不包含在本项目里。

## SurfCore 的许可

SurfCore 以 MIT 许可证发布。按其要求，下面保留原始声明：

```
MIT License — SurfCore
Copyright (c) SurfCore contributors
```

本项目同样以 MIT 发布，见 `LICENSE`。
