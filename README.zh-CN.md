<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-model-sync 图标">

  # dsh-model-sync

  **让 dsh 的模型目录自动保持最新——从 pi.dev 与厂商官方模型 API 同步，经官方 settings 接缝写入。**

  [![npm version](https://img.shields.io/npm/v/@aiwayds/dsh-model-sync.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-model-sync)
  [![requires dsh](https://img.shields.io/badge/dsh-%3E%3D0.3.0--rc.1%20%3C0.4.0-2A7BFF.svg)](https://github.com/deepseek-ai/deepseek-harness)

  [English](README.md) | 简体中文
</div>

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-model-sync/stargazers">去 GitHub 点个 Star</a><br>关注作者<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书主页</a></h3>
</div>

## 亮点

- **模型列表自己维护自己。** 启动后不久自动跑一轮，之后按周期持续刷新（默认每 4 小时），新模型上架、旧模型下线都不用你动手改配置。
- **对 dsh 零补丁。** 所有写入都走官方 settings API（`settings.mutate`）——插件不改 dsh 内部，也不绕过宿主偷改你的配置文件。
- **装完即用。** 无需任何配置：默认路由（`opencode-go`、`zai-coding-cn`、`minimax-cn`、`xiaomi-token-plan-cn`）在安装后立即开始同步。
- **保守写入。** 只增只改：新模型合并进来，没有变化的路由完全不动。
- **你的覆盖不会被吃掉。** 按模型的调整（收窄 context window、思考档位等）逐轮压过同步值，只要路由仍被托管就一直生效。
- **默认安全。** 你在用、但 pi.dev 上（还）没有的模型会保留；不可服务的条目连同原因一起丢弃，而不是弄坏整条路由。
- **pi.dev 滞后不拖后腿。** 每条映射路由还会并入厂商自家的一手 `/models` 列表（DeepSeek、Moonshot/Kimi、智谱、小米 MiMo）——只增不减，全新模型提前上线。
- **OpenCode Go 与 Z.AI 官方独立托管。** 一条命令把内置 provider 拆成按协议独立的 Managed Custom Provider，从厂商官方 models API 同步——自动备份、单次确认、一条命令可回滚。
- **改了什么、为什么改，看得见。** 每轮报告新增/移除/变更的模型、被丢弃的条目和各路由状态。
- **改配置不用重启。** 每个配置键都是 volatile 字段——改动即时生效于运行中的插件。

## 演示

一段 dsh 会话里运行 `/model-sync` 的实录（MP4，1.5× 速度）——丢弃原因、各路由同步状态与变更报告一览：

https://github.com/user-attachments/assets/c3f9c8b1-ea5e-470c-b8a8-60a81fc5c20a

更多 demo 见 [Demos issue](https://github.com/fan56/dsh-model-sync/issues/1)。

## 安装

要求 **dsh >= 0.3.0-rc.1 <0.4.0** — 本插件只跟随 dsh RC/stable 线（CI 与发版在运行时解析 latest/next 中更新的 dist-tag）。**不再支持 alpha 线。**

```bash
npm i @aiwayds/dsh-model-sync
dsh plugin add @aiwayds/dsh-model-sync
```

包内附带 `cordis.patch.yml` bundle patch，把插件挂载在稳定的插件 id `dsh-model-sync` 下；dsh 0.1.7 起该 id 同时是插件配置的 settings 命名空间。

## 开启

| 场景 | 行为 |
|---|---|
| 默认（零配置） | 启动约 5 秒后跑第一轮自动刷新，之后每 4 小时一轮，覆盖默认 pi.dev 路由 |
| 调整配置 | 编辑 `dsh-model-sync` 设置条目（设置 UI 或 profile patch）——每个键都可选，改动无需重启即生效 |
| 手动刷新 | 在任意交互式 UI 运行 `/model-sync`，跑一轮并输出完整变更报告 |
| OpenCode Go / Z.AI 官方轨道 | 运行 `/model-sync migrate` 勾选要拆分的 provider；随时 `/model-sync rollback go` 回滚 |

## 更多细节

- **配置参考、环境变量、命令全表、同步流水线、卸载与开发**——[简体中文](docs/configuration.zh-CN.md) · [English](docs/configuration.md)
- **设计取舍**——[ADR 0002：Detach official-API providers into per-protocol Managed Custom Providers](https://github.com/fan56/dsh-model-sync/blob/main/docs/adr/0002-detach-to-per-protocol-custom-providers.md)

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-model-sync/stargazers">去 GitHub 点个 Star</a><br>关注作者<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书主页</a></h3>
</div>

---

本项目基于 [Apache 2.0-NC 许可证](./LICENSE) 发布（标识：LicenseRef-Apache-2.0-NC；NC 指 No Claude，不是 Non-Commercial）。该许可证为 source-available 许可，不是 OSI 认可的开源许可证。许可证文本取自 [try-works/apachenc](https://github.com/try-works/apachenc)，仅删去了其中可选的自动化代理提示段。Copyright 2026 fan56。
