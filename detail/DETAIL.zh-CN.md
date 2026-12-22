### 觉得有用？[去 GitHub 点个 Star](https://github.com/fan56/dsh-model-sync/stargazers) · 关注作者[小红书主页](https://xhslink.cn/o/Qf1iWPJZiM)

![功能预览](preview.zh.svg)

让 dsh 的模型目录自动保持最新——从 pi.dev 与厂商官方模型 API 同步，经官方 settings 接缝写入。

## 亮点

- **模型列表自己维护自己。** 启动后不久自动跑一轮，之后按周期持续刷新（默认每 4 小时）；默认路由装完即同步，无需任何配置。
- **对 dsh 零补丁。** 所有写入都走官方 settings API 落到 `llm-pi-ai` 命名空间——只写它管理的路由，没有变化的路由完全不动。
- **你的覆盖不会被吃掉。** 按模型的调整（收窄 context window、思考档位）逐轮压过同步值，一直生效。
- **默认安全。** pi.dev 上（还）没有的模型会保留；不可服务的条目连同原因丢弃；写入冲突按 settings revision 自动重试一次。
- **pi.dev 滞后不拖后腿。** 每条映射路由还会并入厂商自家的一手 `/models` 列表（DeepSeek、Moonshot/Kimi、智谱、小米 MiMo）——只增不减。
- **OpenCode Go 与 Z.AI 官方独立托管。** `/model-sync migrate` 把内置 provider 拆成按协议独立的 Managed Custom Provider，从厂商官方 models API 同步——自动备份、单次确认、`/model-sync rollback` 一键回滚。
- **改了什么、为什么改，看得见。** 每轮报告新增/移除/变更的模型、连同原因的丢弃条目和各路由状态。
- **改配置不用重启。** 每个配置键都是 volatile 字段，改动即时生效。

## 演示

dsh 会话里运行 `/model-sync` 的实录在 GitHub 上：

- [`/model-sync` 实录：丢弃原因、各路由状态、变更报告（MP4）](https://github.com/user-attachments/assets/c3f9c8b1-ea5e-470c-b8a8-60a81fc5c20a)
- [更多 demo 见 Demos issue](https://github.com/fan56/dsh-model-sync/issues/1)

## 安装

要求 dsh >= 0.3.0-rc.1 <0.4.0。

```bash
npm i @aiwayds/dsh-model-sync
dsh plugin add @aiwayds/dsh-model-sync
```

## 开启

| 场景 | 行为 |
|---|---|
| 默认（零配置） | 启动约 5 秒后第一轮自动刷新，之后每 4 小时一轮，覆盖默认 pi.dev 路由 |
| 调整配置 | 编辑 `dsh-model-sync` 设置条目——每个键都可选，改动无需重启即生效 |
| 手动刷新 | 在任意交互式 UI 运行 `/model-sync` |
| 官方轨道 | 运行 `/model-sync migrate` 勾选 provider；`/model-sync rollback go` 回滚 |

完整配置参考：[简体中文](https://github.com/fan56/dsh-model-sync/blob/main/docs/configuration.zh-CN.md) · [English](https://github.com/fan56/dsh-model-sync/blob/main/docs/configuration.md)
