[English](./README.md) | 简体中文

# dsh-model-sync

[![npm version](https://img.shields.io/npm/v/@aiwayds/dsh-model-sync)](https://www.npmjs.com/package/@aiwayds/dsh-model-sync) · [GitHub](https://github.com/fan56/dsh-model-sync)

一个 dsh（DeepSeek Harness）Cordis 插件：把 `llm-pi-ai` 各 provider 路由的模型目录与 pi.dev 网关的模型列表保持同步——经官方 settings 接缝（`settings.mutate`）写入，对 dsh 内部零补丁。

**要求 dsh >= 0.2.0-rc.2** — 本插件只跟随 dsh RC/stable 线（CI 与发版在运行时解析 latest/next 中更新的 dist-tag）。**不再支持 alpha 线。** dsh 0.1.7 起 settings 文档是 profile patch（旧 settings.yaml 导入一次后改名）；本插件始终只经官方 API 写入，两种形态下行为一致。

https://github.com/user-attachments/assets/c3f9c8b1-ea5e-470c-b8a8-60a81fc5c20a

*一段 dsh 会话里运行 `/model-sync` 的实录（MP4，1.5× 速度）——丢弃原因、各路由同步状态与变更报告一览。更多 demo 见 [Demos issue](https://github.com/fan56/dsh-model-sync/issues/1)。*

## 为什么

模型列表会漂移：provider 不断上架新模型、下线旧模型、调整能力字段（`contextWindow`、`input` 模态、`thinkingFormat`、reasoning efforts）。靠手工跟进既枯燥又容易出错，dsh-model-sync 替你做完这一切：

- **只增只改的写入。** pi.dev 上的新模型被合并进来，已有模型按需更新，没有变化的路由完全不动——writer 会先和 settings 里的原始 user 段做比较，无变化即跳过（`writer.ts`、`profilesEqual`、`reason: 'no-change'`）。
- **不再手工维护模型表。** 对受管路由而言，pi.dev remote catalog 就是唯一事实来源，你的 settings（`llm-pi-ai` provider 配置）只是它的投影。
- **定时刷新。** 启动后不久自动跑一轮，之后按可配置的周期持续刷新，目录无需任何手动操作即可保持最新。

## 特性

- **pi.dev 网关同步。** 从 `https://pi.dev/api/models/providers/<route>` 拉取每条受管路由的模型列表，带 ETag/304 revalidation，并在 `~/.dsh/models-store.json` 维护按 provider 持久化的缓存（`remote-catalog.ts`）。瞬时故障与中断保留上次成功的缓存（last-good）；404/501 视为该路由本轮不存在。
- **默认路由。** `managedRoutes` 为空时，同步以下 pi.dev 路由：`opencode-go`、`zai-coding-cn`、`minimax-cn`、`xiaomi-token-plan-cn`（`src/index.ts` 的 `DEFAULT_ROUTES`）。
- **两种写模式**（`writeMode`）：
  - `settings`（默认）——零补丁流水线：fetch → translate → `settings.mutate`。自包含，从不直接改写 settings 文档，只经官方 settings API 落盘。
  - `overlay`（旧方案）——委托打了补丁的 `dsh-llm-pi-ai` 适配器的 `piAiCatalog.refresh()`，把 pi.dev 条目合并进内存（需要可选补丁）。
- **定时刷新。** `intervalMinutes` 周期轮（默认 240，即 4 小时）加 `startupDelaySeconds` 启动延迟（默认 5 秒）；每轮自动刷新输出的报告与手动刷新完全相同。`0` 表示关闭周期（仅启动时刷一次）。配置变更时周期会实时重新挂载（`src/index.ts`）。
- **变更报告 / diff。** 每轮报告新增/移除的模型 id（`diffModelIds`）；`settings` 模式下还会对照当前原始 settings 报告新增/移除/变更的条目（`diffEntries`，`diff.ts`）。被丢弃（dropped）与降级（degraded）的条目连同原因一并报告。
- **`modelSync` 服务。** 对外暴露 `modelSync` 服务（`syncNow()`），UI 调用它即可强制跑一轮刷新并读取报告。
- **`/model-sync` 命令。** 插件自行通过共享的 dsh 命令注册表（`@deepseek-ai/dsh-commands`）注册 `/model-sync` 斜杠命令，所有交互式 UI 自动发现。裸 `/model-sync` 会先检查当前 profile 是否还有已支持但未迁移的 Builtin Provider（且之前未拒绝过迁移）：若存在且宿主支持交互询问，先询问是否迁移——答 **否** 会记住你的选择，后续再跑 `/model-sync` 正常同步且不再询问；答 **是** 会弹出多选列表供勾选要迁移的 Provider 并自动完成迁移——随后执行一轮 `pi.dev` Builtin Provider 同步（自动跳过已迁移到官方同步轨道的 provider）。子命令：
  - `/model-sync <provider>`（如 `/model-sync go`、`/model-sync zai-cn`、`/model-sync zai`）：手动从厂商官方 models API 同步最新模型；未适配的 provider 显式返回「不支持」。
  - `/model-sync migrate [provider] [--all-profiles] [--confirm]`（兼容 `migrate-go`）：省略 `<provider>` 时弹出支持且未迁移的 Provider 多选窗口直接勾选迁移；从已有 Builtin Provider 提取 Key，备份后创建独立 Managed Custom Provider、删除旧 Builtin Provider、自动改写 `agent-default-model`，并启用默认 60 分钟自动更新。
  - `/model-sync rollback <provider> [--confirm]`：还原旧 Builtin Provider 与 `agent-default-model`、删除新建 Custom Provider、停止定时同步。
  - `/model-sync status [provider]`（兼容 `/opencode-status`）：只读诊断状态与官方模型清单。
- **官方独立托管同步（支持 `officialSync.opencode-go`、`officialSync.zai-coding-cn`、`officialSync.zai`）。** 迁移后彻底脱离 `pi-ai` 内置目录，建立独立的 Managed Custom Provider（OpenCode Go 拆为 `opencode-go-{chat,msg,resp,google}`；Z.AI 国内/国际分别建立 `zai-coding-cn-chat` / `zai-chat`），100% 以官方 `/models` 为真源（绝不因宿主内置目录滞后而丢模型），默认每 60 分钟自动同步一次（可配，`0` = 仅手动）。Z.AI 已知模型自动从宿主 `pi-ai` 补齐能力/视觉/思考档位元数据，全新官方模型以最小条目立即上线并继承路由级 `zai` 兼容参数。OpenCode Go 的 `sessionHeader: 'auto'` 会探测当前运行宿主的 `pi-ai` 能力，仅在缺少原生 `getOpenCodeSessionHeaders` 的旧版宿主上自动补静态 `x-opencode-session` 头防止 400。
- **翻译规则。** pi.dev 条目被翻译成 settings 可写的模型 profile（`translate.ts`）：base-matching 与 base-less 分类、`reasoningEfforts` 推导（S2 gate）、`compat` 门控到 `openai-completions`（S5 gate）、`maxTokens` 处理，以及混合协议路由的丢弃逻辑。容量值另有卫生门：非正整数的 `contextWindow`，或不是「严格小于 contextWindow 的正整数」的 `maxTokens`（有的列表会把 context window 回声填进 maxTokens），一律跳过不写，并在报告中以降级警告说明。
- **你的覆盖不会被吃掉。** `modelOverrides` 是你自己的按模型调整通道（think level、收窄 context window 等）。dsh 拒绝 models 列表与非空 modelOverrides 并存，因此同步会把覆盖字段折叠进写入的 models、在同一次写入中清掉该键，并把原值存进 `~/.dsh/models-store.json` 逐轮回放——只要路由仍被托管，覆盖就持续压过同步值。
- **默认安全的开关：**
  - `keepBuiltinOnly: true`——保留内置目录里有、但 pi.dev 上（还）没有的模型，启用同步不会删掉你正在用的模型。
  - `dropUnserviceable: true`——丢弃不可服务的条目并继续；设为 `false` 则改为中止整条路由，而不是写入残缺列表。
  - `forceMaxReasoningEffort`——强制所有 `thinkingFormat` 非空的模型使用 max reasoning effort（确保 `reasoningEfforts` 包含 `max`，并在 `openai-completions` 上强制 `compat.supportsReasoningEffort = true`）。
- **厂商原生列表并入（`providerNativeFetch`，默认开）。** pi.dev 的目录滞后于厂商，所以每轮同步还会拉取映射路由的厂商自家 OpenAI 形状 `GET /models` 列表并做并集：DeepSeek、Moonshot/Kimi（`moonshotai`、`moonshotai-cn`、`kimi-coding`）、智谱（`zai`、`zai-coding-cn`）、小米 MiMo（`xiaomi`、`xiaomi-token-plan-cn/ams/sgp`，用 `api-key` 请求头认证）。合并只增不减——pi.dev 已有的 id 保留其元数据，仅厂商列表独有的 id 以最小条目进入。未知的容量参数一律不写（`contextWindow` 仅当列表自带，如 Moonshot 的 `context_length`；`maxTokens` 从不写），落到路由的 `defaultContextWindow` / `defaultMaxTokens` 兜底。拉取失败降级为纯 pi.dev 结果、绝不丢模型；`providerNativeFetch: false` 恢复旧行为。
- **冲突安全写入。** 写入携带 settings revision，遇 `SETTINGS_CONFLICT` 自动重试一次（`writer.ts`）。

## 安装

需要 Node ≥ 22.19 和一个 dsh profile。作为 dsh 插件安装：

```bash
npm i @aiwayds/dsh-model-sync
dsh plugin add @aiwayds/dsh-model-sync
```

包内附带 `cordis.patch.yml`（经 `dsh.bundle.patch` 接线），它把插件挂载进 profile 的装配树（稳定的插件 id `dsh-model-sync`）——dsh 0.1.7 起该 entry id 即插件 `Config` schema 对应的 settings 命名空间。

本插件独立分发——需要时用 `dsh plugin add @aiwayds/dsh-model-sync` 显式安装即可。

## 卸载

```bash
dsh plugin remove @aiwayds/dsh-model-sync
```

宿主会自动清理：bundles 条目会从 profile 中摘除，插件自带的 patch 层随包一起消失，同步轮次与 `/model-sync` 命令就此停止。有三样东西会刻意留在磁盘上：

1. **`~/.dsh/models-store.json`——清除前请先备份这个文件。** 它保存目录缓存**以及**你的 `modelOverrides`：在 store-first 不变式下，插件把覆盖值折叠进写入的 models 并清掉 settings 里的键，因此对受管路由而言 store 可能是覆盖值的**唯一**副本。删掉文件就等于删掉它们。
2. **settings 文档里已同步的模型列表。** 插件经官方 settings 接缝把它们写进了宿主持有的 `llm-pi-ai` 命名空间（`providers.<route>.models`；dsh ≤0.1.6 在 `~/.dsh/settings.yaml`，0.1.7+ 在 profile patch）。卸载后它们会保留，并且仍是合法的宿主配置——dsh 会照常消费，就像你手写的一样。不想要就手动删除对应条目。
3. **极少数情况下的残留暂存文件。** store 的写入走临时文件 + rename；若进程在写入中途死掉，可能留下 `~/.dsh/models-store.json.<pid>.tmp`。直接删除是安全的。

## 用法

在 `dsh-model-sync` 设置条目下配置本插件——dsh 0.1.7+ 的 entry id（与 bundle patch 一直使用的稳定 id 相同）即 settings 命名空间，在设置 UI 或 profile patch 中编辑即可。每个键都是可选的，且全部是 volatile 字段，改动无需重启插件即可生效。从 0.1.7 之前升级：旧 `settings.yaml` 里的 `model-sync:` 段会在下次插件 boot 时一次性自动迁入新条目（审计档在 `~/.dsh/storages/dsh-model-sync/legacy-import.json`）：

| 键 | 默认值 | 说明 |
|---|---|---|
| `writeMode` | `'settings'` | 零补丁流水线；`'overlay'` 走旧的补丁适配器模式 |
| `intervalMinutes` | `240 (4h)` | 自动刷新间隔（分钟）；`0` = 仅启动时刷新 |
| `startupDelaySeconds` | `5` | 首次自动刷新前的延迟，等 llm 适配器就绪 |
| `refreshTimeoutMs` | `120000` | 单轮刷新网络请求的中断预算（最小 `1000`） |
| `managedRoutes` | `[]` | 要同步的路由；为空 = 默认 pi.dev 路由 |
| `keepBuiltinOnly` | `true` | 保留 pi.dev 上没有的内置模型（平滑迁移） |
| `dropUnserviceable` | `true` | 丢弃不可服务的条目；`false` 改为中止整条路由 |
| `syncNotify` | `false` | 有变更时通知（logger + `/model-sync` 报告） |
| `forceMaxReasoningEffort` | `false` | 对 `thinkingFormat` 非空的模型强制 max reasoning effort |
| `providerNativeFetch` | `true` | 把各厂商自家的 `/models` 列表并入 pi.dev 结果（只增不减） |
| `keepDeprecatedBuiltin` | `false` | 重新同步官方默认列表已移除的内置 id（dsh 0.1.7 移除了 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp`；dsh 0.2.0 移除了 opencode-go 的 `omen-alpha` 与 zai-coding-cn 的 `glm-4.7` / `glm-5-turbo` / `glm-5.1` / `glm-5.2` / `glm-5.2-highspeed` / `glm-5v-turbo`；快照保留数据但默认不再同步） |
| `officialSync.opencode-go.intervalMinutes` | `60` | 迁移后自动同步间隔（分钟）；`0` = 仅手动 `/model-sync go` |
| `officialSync.opencode-go.modelsUrl` | `https://opencode.ai/inference/go/v1/models` | OpenCode Go 官方 `/v1/models` 接口 |
| `officialSync.opencode-go.sessionHeader` | `'auto'` | `'auto'`（仅在缺少原生注入的旧宿主上写静态 `x-opencode-session` 头）、`'static'` 或 `'none'` |
| `officialSync.opencode-go.routes` | `opencode-go-{chat,msg,resp,google}` | 各协议槽位对应的 Custom Provider 名称 |
| `officialSync.zai-coding-cn.intervalMinutes` | `60` | Z.AI 国内版迁移后自动同步间隔（分钟）；`0` = 仅手动 `/model-sync zai-cn` |
| `officialSync.zai-coding-cn.modelsUrl` | `https://open.bigmodel.cn/api/coding/paas/v4/models` | 智谱 Coding Plan 官方 `/models` 接口 |
| `officialSync.zai-coding-cn.routes.chat` | `zai-coding-cn-chat` | Z.AI 国内版 Custom Provider 名称 |
| `officialSync.zai.intervalMinutes` | `60` | Z.AI 国际版迁移后自动同步间隔（分钟）；`0` = 仅手动 `/model-sync zai` |
| `officialSync.zai.modelsUrl` | `https://api.z.ai/api/coding/paas/v4/models` | Z.AI 国际版官方 `/models` 接口 |
| `officialSync.zai.routes.chat` | `zai-chat` | Z.AI 国际版 Custom Provider 名称 |

示例：

示例（settings 段名 `dsh-model-sync`；dsh 0.1.7 宿主本身不会自动导入旧 `settings.yaml` 里的 `model-sync:` 段——插件会在 boot 时一次性迁回，见上文）：

```yaml
dsh-model-sync:
  writeMode: settings
  intervalMinutes: 30
  managedRoutes:
    - opencode-go
    - zai-coding-cn
```

插件写入的是 `llm-pi-ai` 命名空间（`providers.<route>.models`）——与适配器消费的是同一份文档——并且只写它管理的路由。迁移期间，`keepBuiltinOnly` 会保留已安装内置目录中存在、但 pi.dev 上还没有的模型。

### 容量值是模型上限，不是你的运行时实配

同步进来的 `contextWindow` / `maxTokens` 描述的是**模型**在网关列表里宣称的上限，不是你的部署实际配置的值。dsh 解析时 settings 写入的值会压过内置目录，且写入的 `maxTokens` 会成为请求级默认值。如果某条路由实际指向一个上下文更小的本地/代理端点（vLLM / Ollama 之类），却带着目录级的容量值，正是 "Output token limit reached" 一族故障的常见配方（参见上游 #1166）。

需要某个模型在更小的预算下运行时，把它写进同路由的 `modelOverrides`——同步会把字段折叠进同步列表，并从本地 store 逐轮回放：

```yaml
providers:
  zai-coding-cn:
    modelOverrides:
      glm-5.3:
        contextWindow: 32768
```

另外列表数据本身可能有噪声：容量值有卫生门（正整数；`maxTokens` 必须严格小于 `contextWindow`），被剥离的值会在同步报告里以 `DEGRADED` 行连同原因出现。

### 手动刷新与官方同步：`/model-sync`、`/model-sync migrate`、`/model-sync rollback`

在任意交互式 UI 里输入裸 `/model-sync` 即可对 Builtin Provider 跑一轮 `pi.dev` 同步（已迁移到官方轨道的 provider 会自动跳过）。

针对官方独立托管轨道（目前支持 OpenCode Go；未适配的 provider 一律显式提示不支持）：

- `/model-sync migrate go [--all-profiles] [--confirm]`（兼容 `migrate-go`）：要求当前 profile 存在旧 `providers.opencode-go`（空白 profile 不可用 migrate 初始化）；提取其 `apiKeyEnv` 并拉通官方 `/v1/models`；备份 `cordis.patch.yml` 与 `models-store.json`；单次交互确认（无交互通道时需显式传 `--confirm`）；创建按协议拆分的 Managed Custom Provider（`opencode-go-chat` / `opencode-go-msg` / `opencode-go-resp` / `opencode-go-google`），删掉旧 `opencode-go`，自动改写 `agent-default-model` 并提示其他引用，随即启用每 60 分钟自动同步。
- `/model-sync go`：手动立即从官方 `/v1/models` 同步最新模型（全量纳入官方模型，不再受宿主内置目录滞后限制；变空的协议槽位自动移除）。
- `/model-sync rollback go [--confirm]`：备份并单次确认后还原旧 `opencode-go` 与 `agent-default-model`、删除新建的 Custom Provider、停止定时同步。
- `/model-sync status [go]`（或 `/opencode-status`）：只读诊断当前迁移状态、sessionHeader 探测结果与官方模型数。

设计取舍与背景见 [ADR 0002：Detach official-API providers into per-protocol Managed Custom Providers](docs/adr/0002-detach-to-per-protocol-custom-providers.md)。

## 开发

```bash
npm run build   # tsc → lib/
npm run check   # tsc --noEmit 类型检查
npm test        # node --test（pretest 先构建）：diff / translate / writer / remote-catalog / serviceability / command
```

测试使用 `test/fixtures/` 下按路由组织的 pi.dev fixtures，并用临时目录充当 models store——绝不触碰真实的 `~/.dsh`。

`scripts/` 下的工具脚本：

- `generate-builtin-snapshot.mjs`——从已安装的 `@deepseek-ai/dsh-llm-pi-ai` catalog 重新生成 `src/builtin-catalog-snapshot.ts`（`--generate` 用于开发，`--check` 用于 CI）。手工维护的 `deprecated: true` 标记（官方默认列表已移除的 id）在重新生成时按 id 保留。
- `verify-no-patch.mjs`——若已安装的 `dsh-llm-pi-ai` 仍带有 overlay 补丁签名（`withRemoteCatalog` / `piAiCatalog`）则非零退出。
- `backup/backup-patched.mjs`——把打过补丁的 `dsh-llm-pi-ai/lib/index.js` 备份到 `backups/`。
- `backup/restore-official.mjs`——从 npm 恢复官方未打补丁的 `dsh-llm-pi-ai/lib/index.js`，并对照补丁校验（支持 `--dry-run`）。

仓库还保存了记录旧 overlay 行为的参考补丁：`docs-dsh-llm-pi-ai.patch`（`dsh-llm-pi-ai` 的 pi.dev remote-catalog overlay）与 `docs-dsh-llm-pi-ai-compat.patch`（`supportsDeveloperRole` compat 透传）。

## 许可证

Apache-2.0。
