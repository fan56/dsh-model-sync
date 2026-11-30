# 58 — B5 五类样本 + D4 真机核实（独立真机验证方）

- 执行日期：2026-11-23（本地时区 UTC+8）
- 被测基线：`b04c658`（`feat/opencode-go-sync`，`fix(opencode-go): close post-mutate baseline window, accurate lock detail, stable fingerprint route set`），detached worktree
- 隔离 worktree：`/Users/qingguee/repo/dsh-model-sync-wt-b5`（`git worktree add --detach`）；`node_modules` 以符号链接只读复用 `/Users/qingguee/repo/dsh-model-sync-wt-opencode-go/node_modules`
- scratch DSH_HOME：`/Users/qingguee/repo/.scratch-b5-home/homes/<场景>/`（每场景独立 HOME + DSH_HOME；dual 场景刻意共用一套 HOME 以复现共享 store）
- 宿主：`dsh 0.2.2-rc.5`（`/opt/homebrew/bin/dsh`），Node v26.8.1；真实 boot，非 mock。被测插件是 `npm pack` 的真实 tarball，经 `cordis.patch.yml` bundle patch 挂载；runner 插件仅替换「输入通道 + 观测」，被测的 `dsh-commands` 注册表、`dsh-settings`、credentials、pi-ai 全为宿主真实实现
- 凭据：`OPENCODE_GO_API_KEY` 由 `python3 -I`  wrapper 从真实凭据库读取，**仅经 env 注入** dsh 进程，不打印、不落盘。泄漏扫描 `LEAKSCAN files=114 findings=0`（脚本 `/Users/qingguee/repo/.scratch-b5-home/harness/leakscan.py`）
- 网络：仅访问官方公开清单 `GET https://opencode.ai/inference/go/v1/models`；所有请求 200，无其他域名；逐场景请求计数见 §2.7
- 主工作区除本报告外未做任何写操作；未 git add/commit/checkout/stash/切分支；未 push

---

## 1. 结论总表

| # | 样本 | 结论 | 一句话依据 |
|---|---|---|---|
| 1 | absent 起源 | **PASS** | scratch 无迁移记录/无 opencode-go 手写配置 → status=absent；首轮 go 真实写入 9/1/1 三路由、建账本 3 键 + `pabsent#migration:opencode-go` → 自动转 applied；第二轮 no-change/no-drift。C2/journal 引入后 happy path 无行为变化：无残留 journal 键（写前写、全成功删） |
| 2 | apply 后真实写入 + rollback 字节还原 | **PASS** | `migrate plan`（零写）→ 无 `--ack-managed` 被拒 → 正确 apply 写 2 路由（chat 因已是目标态正确 no-op）→ settings 文件 SHA-256 经 apply 改变、经 rollback **逐字节还原**（`ec6bf419…` → `9aad5200…` → `ec6bf419…`） |
| 3 | 双 profile（V18） | **PASS** | A/B 共用一份 models-store.json：A apply 后仅出现 `pduala#…` 键；B 读 A 记录判 `foreign-profile`、owner=none、go 零写零 fetch；B 用 A 的 planHash rollback 被拒；A 的记录/账本未被 B 认领。profileKey 来自真实宿主 `profileContext.name`（见样本6） |
| 4 | legacy-inherit + 旧无前缀/外来记录 | **PASS** | 继承形态（路由只有 apiKeyEnv、无 models）→ `legacy-inherit`、owner=none、go 零写零 fetch、rollback no-record 拒绝；预置无前缀记录 → `legacy-store`；预置外来 stamp 记录 → `foreign-profile`；两者均零认领、旧键值不变、不可回滚删除 |
| 5 | V21（web 与 opentui 均可 migrate） | **PASS（限界见下）** | 真实注册表 `commands.list()` 含 `model-sync`（7 个命令之一）；用两个不同客户端身份（web-client / opentui-client agent id）经同一全局注册表完成 plan / apply / rollback，全 success。**限界**：未启动真正的 web/opentui 客户端进程（见 §2.5 与残余风险 R5） |
| 6 | D4 真机核实（U1/U2） | **PASS** | U1：真机 boot 中 `ctx.get('profileContext')` 存在，`name=pd4`、`dir=<scratch profile 路径>`；U2：`launchEnvironment` 服务存在但 `get('DSH_PROFILE')`/`get('DSH_PROFILE_DIR')` 均返回 undefined，进程 env 亦无；无身份的 bare-cordis 组合下 plan/apply/rollback/status 全部 fail-closed 报身份错误，零 settings mutate、零 fetch、**不落 default 键**（store 文件根本未创建） |

新发现问题 2 项（W1 观察面标签不一致、W2 真实 ~/.dsh 外部写入），见 §5。

---

## 2. 逐样本证据

所有 runner 原始产物在 `/Users/qingguee/repo/.scratch-b5-home/out/<场景>/<profile>.json`，trace 在同目录 `.trace.log`。下列命令均为可复现命令（`python3 -I` 凭据 wrapper 全程只传 env）。

### 2.1 样本1 absent 起源 — PASS

复现命令：
```bash
python3 -I $SC/harness/bin_withkey.py absent pabsent
```
初始 profile：`llm-pi-ai.config.providers: {}`（无 opencode-go 手写段）、`opencode.go.enabled=true`；scratch store 初始不存在。

证据（`out/absent/pabsent.json`）：
- s0 status：`model-sync migrate status: absent`，四路由均 `state=absent owner=go write`；`migKeys=[]`、账本键 0、store 不存在
- go 首轮：CMD success，输出 `opencode-go: source ok (11 models, key=30f1d36712741fc3, hash=ce17deab952e)` → `opencode-go: wrote / opencode-go-msg: wrote / opencode-go-resp: wrote`
  - id 集合：`opencode-go` = 9 个官方 chat；`opencode-go-msg` = [`qwen4-max`]；`opencode-go-resp` = [`grok-4.7`]；google = null
  - store 键从无到 `["pabsent#migration:opencode-go", "pabsent#opencode-go#30f1d36712741fc3", "pabsent#opencode-go-msg#30f1d36712741fc3", "pabsent#opencode-go-resp#30f1d36712741fc3"]`
  - 迁移记录 `pabsent#migration:opencode-go`：`profileKey=pabsent`、有 `appliedIdentity`/`appliedFingerprint`、`appliedIdentityRoutes=["opencode-go"]`、`appliedManagedIds` 覆盖 9+1+1、`applying=false`、`hasBackup=false`
  - `journalKeys=[]`（C2 journal 为写前临时槽，全成功路径写后即删，见 `src/opencode-go-writer.ts:855-877`）
  - fetch：1 次 `GET .../go/v1/models` 200
- status-after-go：整体 `applied`，三路由 `state=applied owner=go write (migration applied; identity/fingerprint matched)`
- go 第二轮：CMD success，三路由 `no-change`，id 集合不变、账本/记录字节稳定、无 `drifted`；fetch 再 1 次 200

判定：与设计 §14.2「absent 不走 migrate，首轮同步创建并认领 desired」一致；31 B5 指出的「带迁移门 HEAD 上 absent 起源从未上真机」缺口已用真机闭合。

### 2.2 样本2 apply 后真实写入 + rollback 字节还原 — PASS

复现命令：
```bash
python3 -I $SC/harness/bin_withkey.py apply papply
```
初始 profile：opencode-go 手写 33 条 id（9 官方 chat + 2 协议目标 + 22 自造，按 id 排序）、`go.enabled=true`、无迁移记录 → `legacy-inline`。

证据（`out/apply/papply.json`）：
- plan：`legacy-inline (read-only, nothing written)`；含 `[managed-after-migration]` 与 `/model-sync migrate rollback`；`planHash=ec494e7fe10cf562bdc6cc13b35fdca0b2ef328a86f65fbc03adccd1013d8d12`、`confirmCode=771276`；plan 前后 settings/patch/store 哈希全等（零写）
- apply 无 ack：`migrate apply refused (ack-required): ack-required; zero writes`，kind=error，零写（V17 同意门）
- apply 正确：`migrate apply: 2 routes written, fingerprint persisted`
  - 路由：`opencode-go: skipped (no-op: route already matches the plan)`、`opencode-go-msg: wrote`、`opencode-go-resp: wrote`；逐 id 表显示 `SKIPPED UPDATE opencode-go/beam-free — user-modified desired value …`、`KEPT custom-test-model — user-written id, never auto-deleted`，即保守模式不覆盖用户改过的托管值（符合 §14.2/§19）
  - settings 文件（cordis.patch.yml）SHA-256：`ec6bf419bae53e9ea1a95b9c43c7e2db96e96aea99f1412221be00eae1ac2ff0`（前）→ `9aad5200ec1e8033431a8a44c8ce74852af00e53c4cd8045edbbc363e9788dcc`（apply 后）
  - 账本键 3：`papply#opencode-go#…`、`papply#opencode-go-msg#…`、`papply#opencode-go-resp#…`，均 `hasPreManagedSection=true`、`hasAppliedAddedIds=true`（B6 入账本）
  - 迁移记录 `papply#migration:opencode-go`：`profileKey=papply`、有 identity/fingerprint/backup、`appliedManagedIds={opencode-go:[], opencode-go-msg:[qwen4-max], opencode-go-resp:[grok-4.7]}`、`applying=false`、planHash 与上同
  - status 转 `applied`、owner=go write
- go-after-apply：三路由 `no-change`，settings 哈希稳定，无 drift
- rollback：`migrate rollback: restored 3 routes, cleared ledger + fingerprint, write authority re-locked`
  - settings 文件 SHA-256 **回到 `ec6bf419…`**（与 s0 逐字节相同）；`sectionsByteExact=true`、`idsRestored=true`、`msgRespAbsent=true`
  - 账本键清零（`ledgerKeys=0`）；迁移记录保留槽但已清 applied 状态（无 identity/fingerprint/backup）；status 回到 `legacy-inline`（写权重锁）
  - 注：store 文件整体 SHA 不等（s0 时 store 不存在，rollback 后留存一个已清空 applied 状态的迁移记录槽），但**任务要求的 settings 文件字节级还原已逐字节成立**；这与设计「rollback 清除/回落指纹并收写权、保留审计槽」一致

### 2.3 样本3 双 profile（V18）— PASS

复现命令：
```bash
python3 -I $SC/harness/bin_withkey.py dual pduala
A_HASH=$(node -e '…从 out/dual/pduala.json 取 A-plan.planHash…')   # = ec494e7f…
B5_A_PLAN_HASH=$A_HASH python3 -I $SC/harness/bin_withkey.py dual pdualb
```
两个 profile `pduala`/`pdualb` 共用 `homes/dual/home/.dsh/models-store.json`。

证据：
- A（pduala）：legacy-inline → plan（planHash `ec494e7f…`）→ apply（2 路由写）→ status `applied`；store 键仅 `pduala#migration:opencode-go` 与 3 个 `pduala#opencode-go*#…` 账本键，记录 `profileKey=pduala`
- B（pdualb）：s0 status 直接 `state=foreign-profile`（读到 A 的 scoped 记录，stamp 不符），四路由 `owner=none skip`
  - B go：`migration gate — zero settings writes, no /v1/models request`；settings/patch 哈希不变、fetch=0（断言 `Bgo.notApplied=true, zeroSettingsWrites=true, zeroFetch=true`）
  - B 用 A 的 planHash rollback：`migrate rollback refused (no-record)`，零写（断言 `Broll.refused=true, zeroWrites=true`）
  - B 结束后共享 store 仍只有 `pduala#…` 四类键，未产生任何 `pdualb#…` 键 → A 的记录/账本未被 B 认领，且 B 未反向污染
- profileKey 来源：store 键前缀 `pduala`/`pdualb` 与两个 profile 的真实 `profileContext.name` 逐一相等（见样本6）

判定：V18「两 profile 共用 store 时 A 记录不得让 B 判 applied；外来 profileScope → foreign-profile 拒绝 apply/rollback；零认领」真机闭合。

### 2.4 样本4 legacy-inherit + 旧无前缀/外来记录 — PASS

三个子场景，均用 `plegacy`（opencode-go 只有 apiKeyEnv，无 models）：

```bash
python3 -I $SC/harness/bin_withkey.py legacy plegacy
python3 -I $SC/harness/bin_withkey.py legacystore plegacy   # 预置 store: {migration:opencode-go: {无 profileKey}}
python3 -I $SC/harness/bin_withkey.py foreignprof plegacy  # 预置 store: {otherprofile#migration:opencode-go: {profileKey:otherprofile}}
```

证据：
- `legacy`：status `legacy-inherit`、四路由 `owner=none skip`、含「检测到未迁移配置，已跳过写入；运行 /model-sync migrate plan」；go：零 settings 写、fetch=0（输出 `migration gate — zero settings writes, no /v1/models request`）；rollback：`no-record` 拒绝、零写
- `legacystore`：status `legacy-store`（`statusLabel.expect=legacy-store, got=true`）、owner=none；go 零写零 fetch；rollback 拒绝；预置键 `migration:opencode-go` 字节不变、无新 C# 键
- `foreignprof`：status `foreign-profile`（`got=true`）、owner=none；go 零写零 fetch；rollback 拒绝；预置键 `otherprofile#migration:opencode-go` 字节不变、无新键

判定：标签与 07-design §14.1 / 31 B1 / D6 一致；旧格式不认领、不授予写权、不可回滚删除。

### 2.5 样本5 V21 — PASS（限界）

复现命令：
```bash
python3 -I $SC/harness/bin_withkey.py v21 pv21
```
runner 以 `agent.id='web-client'` 执行 plan、以 `'opentui-client'` 执行 apply、再以 `'web-client'` 执行 rollback（两者都经同一个 `ctx.get('commands')` 真实注册表）。

证据（`out/v21/pv21.json`）：
- `commands.list()` = `["compact","feedback","goal","model-sync","opencode-status","permission","plan"]`，`hasModelSync=true` → 命令注册面全局、客户端无关（07-design §14.5 / index.ts:1318 全局 register）
- web-client plan：success（legacy-inline plan，planHash 有效）
- opentui-client apply：success（`2 routes written, fingerprint persisted`），`pv21#migration:opencode-go` 记录建立
- web-client rollback：success，账本键清零

限界：V21 的设计语义是「web 与 opentui 都能执行 migrate（命令注册面一致）」。本次证明的是**全局注册面存在且可被两个不同客户端身份经真实注册表调用**；未启动真正的 web / opentui 客户端进程（本机 scratch 环境未解除对应 UI 进程）。因此结论为 PASS 但标注此限界，不冒充两客户端 UI 端到端。

### 2.6 样本6 D4 真机核实（U1/U2）— PASS

#### U1：真实 launcher 启动快照里 `profileContext` 是否存在

- 真机 runner（`out/d4/pd4.json`）在真实 dsh boot 中读 `ctx.get('profileContext')`：`{name:"pd4", dir:"/Users/qingguee/repo/.scratch-b5-home/homes/d4/dsh-home/profiles/pd4", hasName:true, hasDir:true}`
- 源码交叉印证：`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/profile-boot-QhDEDXsF.js:301-315` 构造 `profileContext`（`name: options.profile`、`dir: composed.profile.dir`）并 `hostCtx.provide("profileContext", profileContext)`
- 结论：**存在**，且 name/dir 均为非空；B1 主路径身份来源成立

#### U2：`DSH_PROFILE`/`DSH_PROFILE_DIR` 是否可见；无身份时是否真 fail-closed

- 真机 runner 读 `ctx.get('launchEnvironment')`：服务存在，但 `get('DSH_PROFILE')` 与 `get('DSH_PROFILE_DIR')` 均返回 undefined；进程 `process.env` 中两者亦不存在（`env` 字段为 `{}`）
- 源码交叉印证：这两个变量只在 `dsh-shell-env` 的 **per-execution shell 快照**（`collect(execution)`，`dsh-shell-env/lib/index.js:114-118`）里从 `profileContext` 派生，并不进入 `launchEnvironment`（`options.environment`）。即插件里 `ctx.launchEnvironment.get('DSH_PROFILE')` 兜底在真实 launcher 中为空，但**不影响主路径**（profileContext 可用）
- 无身份 fail-closed（bare-cordis 组合，脚本 `/Users/qingguee/repo/.scratch-b5-home/harness/noidentity.mjs`，产物 `out/noidentity-result.json`）：
  - 不 provide `profileContext`、不 provide `launchEnvironment`、不注入任何 store seam；HOME 指向全新 scratch（无 `.dsh`）
  - `modelSync.migratePlan/migrateApply/migrateRollback/migrateStatus` 四个方法全部返回含 `cannot resolve the dsh profile identity` 的错误文本（`hasIdentityError=true` ×4）
  - `zeroSettingsMutations=true`（mutateCalls=0）、`zeroFetches=true`（fetchCalls=0）
  - `storeFileExists=false`、`noDefaultCollapse=true` —— 没有创建 `~/.dsh/models-store.json`，更没有 `default#…` 键

结论：U1 PASS、U2 PASS。34 号报告的 D4 残余风险「无上下文塌缩到 default」在 `b04c658` 上已被 fail-closed 实现关闭（对应源码 `src/opencode-go-profile.ts:39-46`、`src/index.ts:487-506`）；`DSH_PROFILE` 兜底在真实 launcher 中不可见，属于「设计未依赖它」的既成事实，非新缺陷。

### 2.7 网络请求计数与响应码

| 场景 | fetch 次数 | URL | 响应码 |
|---|---|---|---|
| absent | 2 | `https://opencode.ai/inference/go/v1/models` | 200 ×2 |
| apply | 7 | 同上 | 200 ×7 |
| legacy | 0 | — | — |
| dual A | 4 | 同上 | 200 ×4 |
| dual B | 0 | — | — |
| v21 | 4 | 同上 | 200 ×4 |
| d4 | 2 | 同上 | 200 ×2 |
| legacystore | 0 | — | — |
| foreignprof | 0 | — | — |
| noidentity | 0 | — | — |

所有 fetch 均为 runner 进程内包裹 `globalThis.fetch` 观测到的真实外呼；授权头未记录明文（泄漏扫描 0 命中）。无 mock 请求、无其他域名。

---

## 3. 真实 `~/.dsh` 未变证明

- 开始基线：`/Users/qingguee/repo/.scratch-b5-home/evidence/real-dsh-baseline-START.sha256`（14,779 个文件，`# dir mtime: 2026-11-23T21:17:25`；采集时刻 `13:21:21Z`）
- 结束对照：`/Users/qingguee/repo/.scratch-b5-home/evidence/real-dsh-baseline-END.sha256`（采集时刻见文件头）
- 全量 diff 结果：**14,779 个文件中仅 1 个文件的 SHA-256 不同**——`.dsh/models-store.json`：`f4c309dd…` → `77c3f8f6…`。其余 14,778 个文件（含 `.credentials.yaml`、`model-profiles.json`、全部 `profiles/` 配置）逐字节一致；`.credentials.yaml` SHA-256 全程 `6632f55b…`
- 该单一变化文件的归因与隔离证据：
  - 变化 mtime 为 `2026-11-23T21:23:06`，发生在 harness 搭建阶段、我的**第一个带 runner 的 scratch boot（21:24）之前**
  - 变化后的真实 store 顶层键为 `['opencode-go','zai-coding-cn','minimax-cn','xiaomi-token-plan-cn','test-route','test-route-2']`（pi.dev 常规 provider 缓存），**无任何 B5 标记**（无 `pabsent#`/`pduala#`/`migration:opencode-go` 等）
  - 我执行的每一次 scratch boot 都做真实 store 哈希前后对照，**全部前后相等**（例如 absent 前/后均 `77c3f8f6…`；apply、legacy、dual、v21、d4 逐场景同），证明 scratch boot 未写真实 store
  - 所有 B5 作用域键只出现在 scratch store（如 `homes/absent/home/.dsh/models-store.json` 含 `pabsent#…` 4 键）
- 结论：**没有证据表明我的任何命令写过真实 `~/.dsh`**；credentials 与全部配置文件字节未变。唯一变化的 `models-store.json` 是易失的 provider 缓存，发生在我启动 scratch boot 之前、内容无任何 B5 痕迹，最可能是本机另一个 dsh/opentui 进程在同一时间窗重写（见 W2 / 残余风险）。如实记录，不宣称「该文件字节未变」。

---

## 4. D4 / U1 / U2 结论

- **U1（launcher 启动快照 profileContext 是否存在）**：存在。真机 boot 实测 `{name, dir}` 均非空；launcher 源码 `profile-boot-QhDEDXsF.js:301-315` 明确 `provide("profileContext", …)`。B1 隔离的主身份来源成立。
- **U2（DSH_PROFILE/DSH_PROFILE_DIR 可见性 + 无身份 fail-closed）**：
  - 可见性：`launchEnvironment` 服务存在，但这两个键在其 `get()` 中返回 undefined，进程 env 也无；它们只存在于 `dsh-shell-env` 的 shell 执行快照，不进入 cordis `launchEnvironment`。插件对该兜底的依赖为零（profileContext 主路径可用）。
  - fail-closed：无身份的 bare-cordis 组合下，四个 migrate 入口全部拒绝并给出可操作错误；零 settings 写、零 fetch、不创建 store 文件、不产生 `default#…` 键。34 号报告 D4 的「塌缩到 default」风险在 `b04c658` 上已消除。
  - 残留：`src/opencode-go-profile.ts` 的注释把 DSH_PROFILE 描述为 launcher 提供的兜底；在真实 launcher 中它并不通过 `launchEnvironment` 暴露，注释措辞略宽（不影响行为，归类为文档偏差，不单列缺陷）。

---

## 5. 新发现问题

### W1（轻微，观察面）双 label 不一致：`migrate status` 报 `foreign-profile`，同一状态的 `/model-sync go` 报表报 `legacy-inline`
- 现象：dual B 的 s0 status 为 `state=foreign-profile`，但同一 boot 的 go 报表行为 `skipped-route-owner: none (migration gate: legacy-inline; …)`。两者写权都正确为 none、零写零 fetch，仅标签不同。
- 根因：`src/opencode-go-migrate.ts:1634-1638` 的 `migrationStatusReport` 用 `unclaimedRecords()` 计算 `recordState`（能识别 foreign/legacy），而 `src/opencode-go-migration.ts:442` 的 `routeWriter` 用读不到的 record 回退到 `migration.state`（section 形态 legacy-inline）。自动化消费者若按 go 报表判断会被误导为「普通未迁移」而非「外来记录」。
- 影响：低（行为 fail-closed 正确）；建议统一 label 来源。

### W2（环境观察，非插件缺陷）真实 `~/.dsh/models-store.json` 在验证窗口内被外部进程重写
- 现象见 §3：单一文件 `f4c309dd… → 77c3f8f6…`，mtime 21:23:06，无 B5 标记，发生在我第一个 scratch boot 之前；我的全部 scratch boot 前后哈希相等。
- 影响：无法把该文件列入「字节未变」证明；其余 14,778 文件（含凭据）字节未变。属于本机并发 dsh 进程的外部写入，非本测试造成。

---

## 6. 残余风险

1. **V21 限界**：未启动真正的 web/opentui 客户端 UI 进程；仅证明全局注册面存在且可被两个客户端身份经真实注册表执行（见 §2.5）。
2. **真实 store 外部写入**（W2）：本机其他 dsh 进程可能在任意时刻重写 `~/.dsh/models-store.json`， retrospective 归因只能靠内容标记 + boot 前后哈希，不能 100% 排除并发竞态。
3. **多 profile 并发写竞态**：本次 dual 场景是 A、B 顺序 boot（共享 store 已验证键隔离），未做两个进程同时写；跨进程锁的 2 s fail-open / 陈旧锁竞态（34 号 D2/D3）未在真机并发下重测。
4. **C2 journal 只观测到 happy path**：absent/apply 的成功写未留 journal 槽；journal 的失败重放/跨轮对账路径未上真机（源码生命周期见 `src/opencode-go-writer.ts:855-877`、`src/opencode-go-journal.ts:258-334`）。
5. **legacy-inline 的用户改值处理**：样本2 中 9 个官方 chat id 因 name 被改成小写 id 而被保守 apply 判为 `user-modified desired` 并 SKIPPED，`appliedManagedIds.opencode-go=[]`；这是 fixture 形态所致，符合设计「不覆盖用户改值」，但意味着该样本未覆盖「干净官方 chat 被 apply 全量认领」的形态（absent 样本覆盖了全量认领）。

---

## 7. 清理状态

- 隔离 worktree `/Users/qingguee/repo/dsh-model-sync-wt-b5`：本轮结束前移除（`git worktree remove`），不 push、不改主树源码。
- scratch `/Users/qingguee/repo/.scratch-b5-home/`：**保留**供复现（harness 脚本、各场景 `out/*.json`、trace、基线清单均在）；凭据 wrapper 不落盘密钥，scratch 内无密钥明文（泄漏扫描 0 命中），无需额外清空凭据文件；tarball 与 plugin-lib 为构建产物，无敏感数据。
- 主工作区：除本报告（及同级目录创建）外零写入。
