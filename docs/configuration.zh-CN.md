# 配置与参考

dsh-model-sync 技术参考：全部配置键、环境变量、命令、同步流水线、覆盖值、卸载行为与开发说明。事实与远端 `main` 分支一致（核对日期 2026-12-22）。

## 配置方式

在 `dsh-model-sync` 设置条目下配置本插件——dsh 0.1.7+ 的 entry id（与 bundle patch 一直使用的稳定 id 相同）即 settings 命名空间，在设置 UI 或 profile patch 中编辑即可。每个键都是可选的，且全部是 volatile 字段，改动无需重启插件即可生效。

从 0.1.7 之前升级：旧 `settings.yaml` 里的 `model-sync:` 段会在下次插件 boot 时一次性自动迁入新条目（审计档在 `~/.dsh/storages/dsh-model-sync/legacy-import.json`）。

## 配置键

| 键 | 默认值 | 说明 |
|---|---|---|
| `writeMode` | `'settings'` | 零补丁流水线；`'overlay'` 是旧的补丁适配器模式，**已废弃**——dsh 0.2.1 彻底移除了 `piAiCatalog` 接缝（pi-ai 1.3.0 ModelsStore 重构），每轮 overlay 都会退化为一条通知 |
| `intervalMinutes` | `240`（4 小时） | 自动刷新间隔（分钟）；`0` = 仅启动时刷新 |
| `startupDelaySeconds` | `5` | 首次自动刷新前的延迟，等 llm 适配器就绪 |
| `refreshTimeoutMs` | `120000` | 单轮刷新网络请求的中断预算（最小 `1000`） |
| `managedRoutes` | `[]` | 要同步的路由；为空 = 默认 pi.dev 路由（`opencode-go`、`zai-coding-cn`、`minimax-cn`、`xiaomi-token-plan-cn`） |
| `catalogBaseUrl` | `https://pi.dev` | pi.dev 目录源地址覆盖，用于离线/e2e 注入。环境变量优先于本键：`DSH_CATALOG_BASE_URL`；空白值视为未设置 |
| `keepBuiltinOnly` | `true` | 保留 pi.dev 上没有的内置模型（平滑迁移） |
| `dropUnserviceable` | `true` | 丢弃不可服务的条目；`false` 改为中止整条路由，不写残缺列表 |
| `providerNativeFetch` | `true` | 把各厂商自家的 `/models` 列表并入 pi.dev 结果（只增不减） |
| `syncNotify` | `false` | 有变更时通知（logger + `/model-sync` 报告） |
| `forceMaxReasoningEffort` | `false` | 对 `thinkingFormat` 非空的模型强制 max reasoning effort（确保 `reasoningEfforts` 包含 `max`，并在 `openai-completions` 上强制 `compat.supportsReasoningEffort = true`） |
| `keepDeprecatedBuiltin` | `false` | 重新同步官方默认列表已移除的内置 id（dsh 0.1.7 移除了 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp`；dsh 0.2.0 移除了 opencode-go 的 `omen-alpha` 与 zai-coding-cn 的 `glm-4.7` / `glm-5-turbo` / `glm-5.1` / `glm-5.2` / `glm-5.2-highspeed` / `glm-5v-turbo`；快照保留数据但默认不再同步） |
| `officialSync.opencode-go.intervalMinutes` | `60` | 迁移后自动同步间隔（分钟）；`0` = 仅手动 `/model-sync go` |
| `officialSync.opencode-go.modelsUrl` | `https://opencode.ai/inference/go/v1/models` | OpenCode Go 官方 `/v1/models` 接口 |
| `officialSync.opencode-go.sessionHeader` | `'auto'` | `'auto'` 探测宿主 `pi-ai` 版本，仅在缺少原生注入时补静态 `x-opencode-session` 头（pi-ai 1.6.0 起原生支持）；`'static'` 总是注入；`'none'` 从不 |
| `officialSync.opencode-go.routes` | `opencode-go-{chat,msg,resp,google}` | 各协议槽位对应的 Custom Provider 路由 id |
| `officialSync.zai-coding-cn.intervalMinutes` | `60` | Z.AI 国内版迁移后自动同步间隔（分钟）；`0` = 仅手动 `/model-sync zai-cn` |
| `officialSync.zai-coding-cn.modelsUrl` | `https://open.bigmodel.cn/api/coding/paas/v4/models` | 智谱 Coding Plan 官方 `/models` 接口 |
| `officialSync.zai-coding-cn.routes.chat` | `zai-coding-cn-chat` | Z.AI 国内版 Custom Provider 路由 id |
| `officialSync.zai.intervalMinutes` | `60` | Z.AI 国际版迁移后自动同步间隔（分钟）；`0` = 仅手动 `/model-sync zai` |
| `officialSync.zai.modelsUrl` | `https://api.z.ai/api/coding/paas/v4/models` | Z.AI 国际版官方 `/models` 接口 |
| `officialSync.zai.routes.chat` | `zai-chat` | Z.AI 国际版 Custom Provider 路由 id |

环境变量覆盖：`DSH_CATALOG_BASE_URL`（对应 `catalogBaseUrl`；环境变量优先于配置值）。其余键没有环境变量回退。

示例（settings 段名 `dsh-model-sync`）：

```yaml
dsh-model-sync:
  writeMode: settings
  intervalMinutes: 30
  managedRoutes:
    - opencode-go
    - zai-coding-cn
```

## 命令

插件经共享的 dsh 命令注册表（`@deepseek-ai/dsh-commands`）注册命令，所有交互式 UI 自动发现——无需 UI 侧接线。

| 命令 | 行为 |
| --- | --- |
| `/model-sync` | 对 Builtin Provider 跑一轮 `pi.dev` 同步（自动跳过已迁移到官方轨道的 provider）。`settings` 模式下，若仍有受支持 provider 未迁移、且你之前没有拒绝过，会先问 Yes/No：答**否**按 profile 记住，之后裸跑不再询问；答**是**弹出多选列表并自动迁移勾选项 |
| `/model-sync <provider>` | 手动从厂商官方 models API 同步一个官方托管 provider。可选：`go` / `opencode-go`、`zai-cn` / `zai-coding-cn`、`zai`。未适配的 provider 显式返回「不支持」 |
| `/model-sync migrate [provider] [--all-profiles] [--confirm]` | 把 Builtin Provider 拆分为按协议独立的 Managed Custom Provider。省略 `<provider>` 时弹出多选窗口（别名 `migrate-go` 等价于 `migrate go`）。要求 profile 已存在 `providers.opencode-go` 段；提取其 `apiKeyEnv`，先备份，单次确认（非交互宿主需显式 `--confirm`），删除旧 Builtin Provider，`agent-default-model` 指向被删 id 时自动改写，并启用每 60 分钟自动同步 |
| `/model-sync rollback <provider> [--confirm]` | 备份并确认后，还原原 Builtin Provider 与 `agent-default-model`，删除新建的 Managed Custom Provider，停止官方同步 |
| `/model-sync status [provider]` | 只读诊断：迁移状态与官方模型清单实时检查（默认 `opencode-go`） |
| `/opencode-status` | `/model-sync status go` 的别名 |

迁移备份：在原文件旁生成 `cordis.patch.yml.bak.<stamp>` 与 `models-store.json.bak.<stamp>`，每类保留最新 3 份，应用中途失败按字节还原。

插件同时暴露 `modelSync` 服务（`syncNow()`，以及 `syncOfficial` / `migrate` / `rollback` / `status`），UI 可编程调用。

## 一轮同步怎么跑

1. **拉取。** 从 `<catalogBaseUrl>/api/models/providers/<route>` 拉取每条受管路由的模型列表，带 ETag/304 revalidation，缓存在 `~/.dsh/models-store.json`（按 provider 持久化）。瞬时故障与中断保留上次成功的缓存（last-good）；404/501 视为该路由本轮不存在（`remote-catalog.ts`）。
2. **并入厂商一手列表**（`providerNativeFetch`，默认开）：DeepSeek、Moonshot/Kimi（`moonshotai`、`moonshotai-cn`、`kimi-coding`）、智谱（`zai`、`zai-coding-cn`）、小米 MiMo（`xiaomi`、`xiaomi-token-plan-cn/ams/sgp`，`api-key` 请求头认证）。合并只增不减——pi.dev 已有的 id 保留其元数据；仅厂商列表独有的 id 以最小条目进入。未知容量一律不写，落到路由的 `defaultContextWindow` / `defaultMaxTokens` 兜底。拉取失败降级为纯 pi.dev 结果，绝不丢模型。
3. **翻译**（`translate.ts`）：pi.dev 条目转为 settings 可写的模型 profile——base-matching 与 base-less 分类、`reasoningEfforts` 推导、`compat` 门控到 `openai-completions`、混合协议路由的丢弃逻辑。容量值另有卫生门：非正整数的 `contextWindow`，或不是「严格小于 contextWindow 的正整数」的 `maxTokens`，一律跳过不写，并在报告中降级说明。
4. **写入**（`writer.ts`）：writer 先与当前 settings 的原始 user 段比较，无变化即整条跳过。写入经官方 settings 接缝落到 `llm-pi-ai` 命名空间（`providers.<route>.models`）——只写它管理的路由——携带 settings revision，遇 `SETTINGS_CONFLICT` 自动重试一次。
5. **报告。** 每轮报告新增/移除的模型 id（`diffModelIds`）；`settings` 模式下还会对照原始 settings 报告新增/移除/变更的条目（`diffEntries`），丢弃与降级条目连同原因一并列出。自动轮输出的报告与手动刷新完全相同。

## 覆盖值持久不丢

`modelOverrides` 是你自己的按模型调整通道（思考档位、收窄 context window 等）。dsh 拒绝 models 列表与非空 modelOverrides 并存，因此同步会把覆盖字段折叠进写入的 models、在同一次写入中清掉该键，并把原值存进 `~/.dsh/models-store.json` 逐轮回放——只要路由仍被托管，覆盖就持续压过同步值：

```yaml
providers:
  zai-coding-cn:
    modelOverrides:
      glm-5.3:
        contextWindow: 32768
```

## 容量值是模型上限，不是你的运行时实配

同步进来的 `contextWindow` / `maxTokens` 描述的是**模型**在网关列表里宣称的上限，不是你的部署实际配置的值。dsh 解析时 settings 写入的值压过内置目录，且写入的 `maxTokens` 会成为请求级默认值。路由实际指向上下文更小的本地/代理端点（vLLM / Ollama 之类）却带着目录级容量值，正是 "output token limit reached" 一族故障的常见配方。需要更小预算时用 `modelOverrides`（见上）；被剥离的值会在同步报告里以 `DEGRADED` 行连同原因出现。

## 官方独立托管同步（OpenCode Go、Z.AI）

迁移完成后，原 Builtin Provider 被删除，替换为按协议独立的 Managed Custom Provider（`opencode-go-{chat,msg,resp,google}`；`zai-coding-cn-chat`；`zai-chat`），按 `officialSync.<provider>.intervalMinutes` 分钟从厂商官方 `/models` API 同步（`0` = 仅手动）。官方模型绝不被 `pi-ai` 或 pi.dev 过滤：已知模型从宿主 `pi-ai` 数据文件补齐元数据（不过滤），全新官方模型以路由默认值干净上线。OpenCode Go 的 `sessionHeader: 'auto'` 仅在宿主缺少原生注入时补静态 `x-opencode-session` 头（pi-ai >= 1.6.0 原生注入）。

设计取舍见 [ADR 0002：Detach official-API providers into per-protocol Managed Custom Providers](https://github.com/fan56/dsh-model-sync/blob/main/docs/adr/0002-detach-to-per-protocol-custom-providers.md)。

## 卸载

```bash
dsh plugin remove @aiwayds/dsh-model-sync
```

宿主自动清理：bundles 条目从 profile 摘除，插件的 patch 层随包消失，同步轮次与 `/model-sync` 命令就此停止。有三样东西刻意留在磁盘上：

1. **`~/.dsh/models-store.json`——清除前先备份这个文件。** 它保存目录缓存**以及**你的 `modelOverrides`：在 store-first 不变式下，插件把覆盖值折叠进写入的 models 并清掉 settings 里的键，因此对受管路由而言 store 可能是覆盖值的**唯一**副本。删文件就等于删掉它们。
2. **settings 文档里已同步的模型列表。** 插件经官方 settings 接缝把它们写进了宿主持有的 `llm-pi-ai` 命名空间（`providers.<route>.models`）。卸载后它们保留，仍是合法宿主配置——dsh 照常消费，就像你手写的一样。不想要就手动删除对应条目。
3. **极少数情况下的残留暂存文件。** store 写入走临时文件 + rename；进程在写入中途死掉可能留下 `~/.dsh/models-store.json.<pid>.tmp`。直接删除是安全的。

## 开发

```bash
npm run build   # tsc → lib/
npm run check   # tsc --noEmit 类型检查
npm test        # node --test（pretest 先构建）
npm run smoke   # scripts/smoke-boot.mjs
```

测试使用 `test/fixtures/` 下按路由组织的 pi.dev fixtures，并用临时目录充当 models store——绝不触碰真实的 `~/.dsh`。

`scripts/` 下的工具脚本：

- `generate-builtin-snapshot.mjs`——从已安装的 `@deepseek-ai/dsh-llm-pi-ai` catalog 重新生成 `src/builtin-catalog-snapshot.ts`（`--generate` 开发用，`--check` CI 用）。手工维护的 `deprecated: true` 标记按 id 在重新生成时保留。
- `verify-no-patch.mjs`——若已安装的 `dsh-llm-pi-ai` 仍带 overlay 补丁签名（`withRemoteCatalog` / `piAiCatalog`）则非零退出。
- `backup/backup-patched.mjs` / `backup/restore-official.mjs`——备份 / 恢复打过补丁的 `dsh-llm-pi-ai/lib/index.js`（恢复时对照补丁校验，支持 `--dry-run`）。

仓库还保存记录旧 overlay 行为的参考补丁：`docs-dsh-llm-pi-ai.patch` 与 `docs-dsh-llm-pi-ai-compat.patch`。

---

本项目基于 [Apache 2.0-NC 许可证](../LICENSE) 发布（标识：LicenseRef-Apache-2.0-NC；NC 指 No Claude，不是 Non-Commercial）。该许可证为 source-available 许可，不是 OSI 认可的开源许可证。许可证文本取自 [try-works/apachenc](https://github.com/try-works/apachenc)，仅删去了其中可选的自动化代理提示段。Copyright 2026 fan56。
