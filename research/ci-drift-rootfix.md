# 上游 pi-ai 发版导致定时 CI 必红：根因与治本方案

调查对象：`~/repo/dsh-model-sync`（GitHub `fan56/dsh-model-sync`）
调查时间：2026-11-10
工作区 HEAD：`19d1892 chore: refresh builtin catalog snapshot for pi-ai 1.5.1`（2026-11-10 20:04 +0800）
说明：调查过程中 HEAD 从 `7f59728`（v0.9.0）前进到 `19d1892`，这是维护者对 11-10 红灯的又一次手工修绿，正好是本文要消除的循环。

---

## 0. 结论摘要

**根因不是"某一步写错了"，而是结构性的**：

1. 仓内提交了一份上游数据的完整镜像 `src/builtin-catalog-snapshot.ts`（4 条路由的模型清单）；
2. 这份镜像的源头是浮动的——CI 装的是当天 `next/latest` 的 dsh，pi-ai 又经 `@deepseek-ai/dsh-llm-pi-ai` 的 `^1.3.0` 浮动到最新版；
3. CI 用一个**阻塞式**的 `--check` 把"仓内镜像"与"当天浮动装到的 pi-ai 数据文件"做逐 id / api / maxTokens 比对，不一致就 `exit 1`；
4. 这个 `--check` 排在 build / test / boot-smoke **之前**，它一红，三个真正的闸门全部 `skipped`（已用 CI 运行记录实证）。

同时，运行时从 2026-09-02（`892bab4`）起已经改成 **live-first**：优先读宿主安装的 pi-ai 数据，仓内快照只是"找不到宿主 pi-ai 时的 fallback"（`src/live-catalog.ts:1-12`、`src/index.ts:636-638`）。而且已发布版本里的快照在发布时冻结，CI 再怎么重新生成也修不了旧版本。**所以这个闸门对"用户运行时正确性"的保护价值已经很薄，但误报成本极高。**

**推荐（一句话）**：把 `--check` 从阻塞主链路挪出去，改成独立、非阻塞的 advisory 作业，漂移只维护一个 issue；同时把比对策略改成"只对删除/api/maxTokens 变化红，纯新增不红"。不要单独把 pi-ai 钉死（那会把"用户实际装机"的覆盖也一起钉死）。二期再用自动 PR 降低人工量。

---

## 1. 事实一：快照的消费方，以及陈旧对运行时的实际影响

### 1.1 谁读这份快照

全仓 grep 结果（`grep -rn "builtin-catalog-snapshot\|BUILTIN_CATALOG_SNAPSHOT" src test scripts lib .github package.json`）只有以下几类消费方：

| 消费方 | 位置 | 用途 |
| --- | --- | --- |
| 运行时 `index.ts` | `src/index.ts:50` 导入；`src/index.ts:636-638` 使用 | `getLiveBuiltinCatalogForRoute(route) ?? BUILTIN_CATALOG_SNAPSHOT[route] ?? []`，**live 优先，快照仅 fallback** |
| 单元测试 | `test/translate.test.mjs:13,39-42,833-933`；`test/serviceability.test.mjs:21,48` | 直接拿快照当"内置目录"测试翻译规则 |
| 生成脚本 | `scripts/generate-builtin-snapshot.mjs:23,343-369` | `--generate` 写回该文件；`--check` 读它做比对 |
| 编译产物 | `lib/builtin-catalog-snapshot.js`（`lib/` 被 `.gitignore` 忽略，发布时由 `pnpm build` 生成） | npm 包内的运行时代码 |

没有其他运行时消费方。`src/live-catalog.ts` 本身不读快照，只读宿主 pi-ai 的 `dist/providers/data/*.json`（`src/live-catalog.ts:34,123-137`）。

### 1.2 运行时取数链路

`syncNow` 每一轮开始先 `await refreshLiveCatalog(routes)`（`src/index.ts:484`）；这个函数按 `DSH_CLOSURE_DIR` → `which dsh` → `npm root -g` 三个探针找宿主安装的 `@earendil-works/pi-ai`，找到就加载四条路由的数据文件（`src/live-catalog.ts:71-120,149-162`）。随后：

- `const builtinData = getBuiltinCatalogForRoute(route)`（`src/index.ts:329`）——live 优先、快照兜底；
- `builtinData` 被传进 `translateEntries`（`src/index.ts:373-381`），用于：
  - `isBaseMatching` 判定（`src/translate.ts:153`）；
  - `resolvedApi` 选择（`src/translate.ts:156-158`）；
  - 混合协议路由判定（`src/translate.ts:150,174-180`）；
  - maxTokens 的 strip/keep 决策（`src/translate.ts:212-239`）；
  - `compat` 写入的 S5 闸门（`src/translate.ts:253`）；
  - `keepBuiltinOnly` 的补录（`src/index.ts:653-661`，`src/translate.ts:288-296`）。

### 1.3 快照陈旧的实际后果

**正常情况：零运行时影响。** 只要 live 探针成功，快照根本不参与。本机实测（`which dsh` 指向 `/opt/homebrew/bin/dsh`，realpath 到 `/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js`，其嵌套 `node_modules/@earendil-works/pi-ai` 存在，版本 1.5.0）说明 npm 全局安装布局下探针 1 就能命中。pnpm 全局或非常规布局下的命中率未测，标为不确定。

**fallback 情况（探针全失败）**，后果按严重度排序：

1. **上游已删除的模型被重新写回（最严重）。** 快照里仍有、且没被手工标 `deprecated: true` 的 id，会被 `getBuiltinOnlyEntries` 补录（`src/index.ts:653-661`），`keepBuiltinOnly` 默认开启（`src/index.ts:105`），于是写进 `llm-pi-ai` 的模型列表。宿主侧严格注册可能因此拒绝整个命名空间、所有 provider 从 TUI 消失——这正是 `src/live-catalog.ts:6-9` 记录的 grok-4.5 事故。
2. **上游新增的模型被误判为 base-less。** `isBaseMatching=false` 后走 base-less 分支：在混合协议路由（`opencode-go` 的快照里同时存在 `openai-completions` / `openai-responses` / `google-generative-ai` / `anthropic-messages`）会被整条丢弃，理由固定为 `base-less entry ... has no addressable api`（`src/translate.ts:174-180`）。也就是说**新模型不是"缺字段"，而是直接不写**。单协议路由（如 `minimax-cn`）则改用 listing 的 api，并把 maxTokens 走"仅当值合理才写"的分支（`src/translate.ts:212-239`），而不是 base-matching 的 strip。
3. **api 协议漂移被误用。** 陈旧快照里记录的 api 会覆盖 listing 的 api 参与 compat 闸门（`src/translate.ts:156-158`），可能导致该写的 compat 没写、或按错误协议写。
4. **deprecated 状态过期。** `keepDeprecatedBuiltin` 的 opt-in 语义（`src/index.ts:130,653-661`）会作用在过期的集合上。
5. **测试无法发现陈旧。** 测试直接 import 快照（`test/translate.test.mjs:13` 等），所以"快照与宿主不一致"这件事测试永远测不出来；反过来，重新生成快照又可能要求改测试（`efa2c2a` 就同时改了 `test/translate.test.mjs`）。
6. **已发布版本无法被 CI 修复。** 快照随 `lib/` 打进 npm 包（`package.json:26-31` 的 `files` 含 `lib` 和 `src`），发布后冻结。CI 重新生成只影响下一次发布，不影响已经在用户机器上的版本。

> 结论：这个 `--check` 的原始动机（防止 fallback 写出死 id）在 live-first 之后只对"探针失败 + 已发布版本"这一窄路径有效；它挡不住用户侧的真实运行时问题，因为用户装的 pi-ai 永远比仓内快照新。

---

## 2. 事实二：ci.yml 全文逻辑

文件：`.github/workflows/ci.yml`（161 行）

### 2.1 触发与权限

- 触发（`ci.yml:25-31`）：push 到 `main`、所有 PR、每日 schedule `cron '41 3 * * *'`（03:41 UTC）。
- 权限（`ci.yml:33-34`）：`permissions: contents: read`。**没有任何写权限**，这是后面自动自愈方案必须先改的地方。
- 并发（`ci.yml:36-38`）：同 workflow + ref 取消旧跑。
- 单个 job（`ci.yml:40-44`）：`ubuntu-latest`，15 分钟超时。

### 2.2 步骤顺序与 install 细节

| # | 步骤 | 行号 | 做什么 |
| --- | --- | --- | --- |
| 1 | checkout | 46 | |
| 2 | Install pnpm | 48-54 | pnpm 10 |
| 3 | Setup Node | 56-62 | Node 22，pnpm cache |
| 4 | Install dependencies (frozen lockfile) | 64-65 | `pnpm install --frozen-lockfile`，只装仓自身的 devDeps（**不含 pi-ai**，`pnpm-lock.yaml` 里 grep 不到 pi-ai） |
| 5 | Install dsh CLI (rolling) | 67-142 | 装一个临时 dsh 闭包到 `$RUNNER_TEMP/dsh-cli-install` |
| 6 | Link the @deepseek-ai/* closure | 144-145 | `scripts/link-dsh-closure.mjs` 把仓内 `node_modules/@deepseek-ai/*` 指向临时闭包 |
| 7 | Check builtin snapshot freshness | 147-150 | `node scripts/generate-builtin-snapshot.mjs --check` |
| 8 | Build & Check (tsc) | 152-155 | `pnpm build && pnpm check` |
| 9 | Test (unit + real-cordis) | 157-158 | `pnpm test` |
| 10 | Boot smoke (real dsh host) | 160-161 | `node scripts/smoke-boot.mjs` |

**install dsh 的细节（`ci.yml:67-142`）：**

- 先 `npm view @deepseek-ai/dsh@latest version` 和 `@next version`，用带 prerelease 语义的 node 比较器取较新者（73-90），并用另一个 dist-tag 做安装失败回退（102-139）。
- 生成临时 `package.json` 时，只把 **dsh 的直接依赖** 里 `@deepseek-ai/*` 且以 `~`/`^` 开头的 range 去符号钉死（111-119）：
  ```js
  for (const [name, range] of Object.entries(deps ?? {})) {
    if (name.startsWith("@deepseek-ai/") && /^[~^]/.test(range)) overrides[name] = range.replace(/^[~^]/, "")
  }
  ```
- 实测 `@deepseek-ai/dsh@0.2.2-rc.1` 的 `dependencies` 里**没有** `@deepseek-ai/dsh-llm-pi-ai`（`npm view` 输出，90 个 key，过滤 `llm|pi` 为空）；链路是 `dsh → dsh-base@0.2.2-rc.1（精确）→ dsh-llm-pi-ai@0.2.2-rc.1（精确）→ @earendil-works/pi-ai ^1.3.0（浮动）`。所以这段 overrides 实际上**钉不到 pi-ai**，pi-ai 永远按 caret 解析到安装当天的最新版。
- 步骤最后导出 `DSH_CLOSURE_DIR=<scratch>/node_modules/@deepseek-ai`（`ci.yml:142`），check 脚本正是靠它找到 `@earendil-works/pi-ai`。

### 2.3 check 失败后的行为（已实证）

`--check` 是普通 step，没有 `continue-on-error`、没有 `if: always()`。GitHub Actions 的默认语义是：step 非零退出 → job 失败 → 后续无 `if` 的 step 全部 `skipped`。

CI 运行记录直接印证（`gh run view <id> --json jobs`）：

- 11-10 失败 run `42810304247`：step 8 `Check builtin snapshot freshness` 失败，step 9 `Build & Check (tsc)` / 10 `Test` / 11 `Boot smoke` 全部 `skipped`；
- 11-02 失败 run `41438722450`：同样 pattern；
- 10-17 失败 run `39015854110`：同样 pattern。

失败日志（11-10）：

```
pi-ai data dir: /home/runner/work/_temp/dsh-cli-install/node_modules/@earendil-works/pi-ai/dist/providers/data
FAIL: Snapshot differs from installed catalog:
  opencode-go: missing in snapshot: hy4, longcat-2.5-free
```

**含义：上游每改一次目录，CI 不仅红，还当天完全没有跑 build / test / boot-smoke。** 这等于用一个低价值的检查，制造了高价值闸门的漏报窗口：如果同一天 dsh 的新版本破坏了插件加载，这个红灯不会告诉你。

### 2.4 同一段逻辑在 release.yml 里还有一份

`.github/workflows/release.yml:58-156` 复制了几乎相同的 install 块，`:161-164` 也有同样的 `--check`。差异只在 overrides 生成（release 把 `dsh` / `dsh-*` 钉到 `ver`，其余 `@deepseek-ai/*` 去符号，`release.yml:121-133`），**两边都不钉 pi-ai**。任何方案改了一边而忘了另一边，发版仍会被同一个红挡住。

### 2.5 check 并不只跑在 schedule 上

`ci.yml:149-150` 没有 `if`，所以 push 和 PR 也会跑。上游一发版，任何恰好在窗口期打开的 PR 都会因为与改动无关的目录漂移而红。这是当前"痛感"的另一个来源。

---

## 3. 事实三：npm 侧 range 与发版频率

查询全部显式使用官方源 `--registry=https://registry.npmjs.org`（本机默认源是 npmmirror，未使用）。

### 3.1 `@deepseek-ai/dsh-llm-pi-ai` 对 pi-ai 的 range

命令：`npm view "@deepseek-ai/dsh-llm-pi-ai@<ver>" 'dependencies.@earendil-works/pi-ai' --registry=https://registry.npmjs.org`

| dsh-llm-pi-ai 版本 | 发布时间（官方源） | 对 `@earendil-works/pi-ai` 的 range |
| --- | --- | --- |
| 0.2.1-rc.1 | 2026-10-17T03:03Z | `^1.1.0` |
| 0.2.1-rc.2 | 2026-10-17T08:22Z | `^1.1.0` |
| 0.2.1-rc.3 | 2026-10-23T07:40Z | `^1.1.0` |
| 0.2.1-rc.4 | 2026-10-26T15:09Z | `^1.1.0` |
| 0.2.1-rc.5 | 2026-10-29T13:57Z | `^1.1.0` |
| 0.2.2-rc.1 | 2026-11-04T09:05Z | `^1.3.0` |

当前 dsh dist-tags：`latest = next = 0.2.2-rc.1`（`npm view @deepseek-ai/dsh dist-tags`）。所以 CI 现在选中 `dsh-llm-pi-ai@0.2.2-rc.1`，pi-ai 浮动在 `^1.3.0`，`1.5.1` 满足该 range。

### 3.2 pi-ai 自身的发版频率

命令：`npm view @earendil-works/pi-ai time --registry=https://registry.npmjs.org --json`

最近 10 个版本（2026-10-03 → 2026-11-09，37 天）：

| 版本 | 发布时间 |
| --- | --- |
| 1.0.1 | 2026-10-03T12:30Z |
| 1.0.2 | 2026-10-04T00:52Z |
| 1.0.3 | 2026-10-05T08:30Z |
| 1.0.4 | 2026-10-05T21:44Z |
| 1.1.0 | 2026-10-07T22:12Z |
| 1.2.0 | 2026-10-12T23:01Z |
| 1.3.0 | 2026-10-15T19:11Z |
| 1.4.0 | 2026-10-21T22:43Z |
| 1.5.0 | 2026-11-02T10:57Z |
| 1.5.1 | 2026-11-09T23:41Z |

补充：再往前还有 0.99.0（09-29）、0.99.1、0.99.2、1.0.0（10-01）。整体是**每周一到两次**的节奏，且每个版本都改模型目录数据（从下面四次红灯的 diff 看）。

### 3.3 实际解析结果对照

- 本机 dsh 安装（11-06）：`npm ls @earendil-works/pi-ai` 显示 `dsh → dsh-llm-pi-ai@0.2.2-rc.1 → @earendil-works/pi-ai@1.5.0`；
- CI 11-10 运行：check 报 `hy4, longcat-2.5-free` 缺失，而 `19d1892` 的提交信息写明这两个 id 来自 pi-ai 1.5.1。**推断** 11-10 CI 解析到 1.5.1（install 步骤把 npm 输出重定向到 `/dev/null`，没有直接的版本日志，所以标为推断而非实证）。

---

## 4. 红灯史与真实代价

`gh run list -R fan56/dsh-model-sync -L 60 --json ...` 中 `conclusion=failure` 的记录：

| 日期（UTC） | 事件 | 失败步骤 | 对应的上游目录变更 |
| --- | --- | --- | --- |
| 2026-10-17T08:03Z | schedule | snapshot check | pi-ai 1.3.0：`opencode-go` 少 7 个、多 6 个（`glm-5.1`、`grok-4.6`、`kimi-k2.6`、`minimax-m2.7`、`qwen3.6-plus`、`qwen3.7-max`） |
| 2026-10-22T08:56Z | schedule | snapshot check | pi-ai 1.4.0：新增/改名/`minimax-cn/MiniMax-M3` maxTokens `512000 -> 524288`/`xiaomi-token-plan-cn` 删 `mimo-v2.5`、`mimo-v2.5-pro` |
| 2026-10-23T08:49Z | schedule | snapshot check | 同上，未修 |
| 2026-10-24T08:24Z | schedule | snapshot check | 同上，未修 |
| 2026-10-25T08:43Z | schedule | snapshot check | 同上，未修（当天 `efa2c2a` 修绿） |
| 2026-11-02T11:40Z | schedule | snapshot check | pi-ai 1.5.0：改名 `gemini-4-argon-contributor -> gemini-4-argon`、`minimax-m3.1-flash-free -> minimax-m3.1-flash`，删 `longcat-2.5-preview-free` |
| 2026-11-10T11:47Z | schedule | snapshot check | pi-ai 1.5.1：新增 `hy4`、`longcat-2.5-free`（当天 `19d1892` 修绿） |

补充说明：

- 用户给的三次（1.4.0 / 1.5.0 / 1.5.1）之外，10-17 还有一次同型的 1.3.0 红灯（`gh run view 39015854110`）。**实际上约 3 周半内是 4 次上游目录变更、7 个红色 schedule run，其中 1.4.0 连续红 4 天。**
- 11-10 的红灯从 11:47Z 到 12:04Z 的修复提交，只红了 17 分钟；痛感主要是打断，不是长时间红。1.4.0 那种连续 4 天才是真正的成本。
- 每次红灯当天，build / test / boot-smoke 都没跑（见 2.3）。
- 修复提交的语义工作量并不均匀：
  - `8acc63e`（1.3.0）：regen + deprecated 标记；
  - `efa2c2a`（1.4.0）：regen + 把删除历史写进生成器模板 + 改 `test/translate.test.mjs`；
  - `d2d1f96`（1.5.0）：只 regen；
  - `19d1892`（1.5.1）：只 regen，纯新增。
- 从四次失败日志看，**只有 11-10 是"纯新增"**；其余三次都含删除或改名，需要人判断哪些 id 要保留并标 `deprecated`（例如 1.4.0 那批 `cat-jam-free` / `space-bunny` / `step-5-preview-free` 最后是被直接丢掉、没有标 deprecated，只在 `src/builtin-catalog-snapshot.ts:19-23` 的注释里留了记录）。这直接决定了"自动自愈"能做到什么程度。

---

## 5. 根因归纳

```
上游 pi-ai 每周 1-2 版（目录数据频繁变）
        │
        ▼
CI 每天装 newest(latest,next) 的 dsh → pi-ai 按 ^ 浮动到最新
        │
        ▼
--check 要求"仓内快照" == "当天最新 pi-ai 数据"（逐 id/api/maxTokens）
        │  不一致
        ▼
exit 1（阻塞位，位于 build/test/smoke 之前）
        │
        ▼
当天真闸门全部 skipped + 维护者手工 regen（有时还要改测试/deprecated 标记）
        │
        ▼
下一个 pi-ai 版本 → 回到起点
```

两个结构性事实让这个循环无法靠"更勤快地 regen"解决：

1. **镜像 vs 浮动源**：只要仓内提交镜像、又拿它和浮动源比，任何上游目录变更都必然触发。
2. **运行时已经 live-first**：镜像的主要运行时职责已经消失，剩下的 fallback 职责又只在探针失败时生效，且已发布版本无法被 CI 修复。**闸门的边际价值低，但它的位置让它能一票否决高价值闸门。**

出路只有三类：把源钉住（A）、把闸门挪开/降级（C/D）、把镜像去掉（E）。自动自愈（B）是降低人工量的补丁，不改变结构。

---

## 6. 候选方案

所有草案均为"未应用的改动建议"，不涉及本次调查的写操作。行号以当前 HEAD 为准。

### A. 把 pi-ai 纳入 CI 钉住（overrides / pin 文件）

#### 改动草案

新增 `.github/pi-ai-pin.json`（两个 workflow 共用的单一事实源）：

```json
{ "@earendil-works/pi-ai": "1.5.1" }
```

`ci.yml` 的 `install_dsh` 里，生成 overrides 的 node 脚本增加（`ci.yml:111-127` 内）：

```js
const { readFileSync } = require("node:fs")
const pins = JSON.parse(readFileSync(".github/pi-ai-pin.json", "utf8"))
for (const [name, version] of Object.entries(pins)) overrides[name] = version
```

并加一个断言步骤，确保 override 真的生效（npm 对"传递依赖的 override"行为需要一次实跑验证）：

```yaml
- name: Assert the pinned pi-ai is what got installed
  run: |
    ACTUAL="$(node -p "require(process.env.DSH_CLOSURE_DIR + '/../@earendil-works/pi-ai/package.json').version")"
    PIN="$(node -p "require('./.github/pi-ai-pin.json')['@earendil-works/pi-ai']")"
    if [ "$ACTUAL" != "$PIN" ]; then
      echo "::error::pi-ai $ACTUAL != pinned $PIN"
      exit 1
    fi
```

建议顺手给生成器加一个显式数据源参数，避免依赖探针顺序（`scripts/generate-builtin-snapshot.mjs:45-77`）：

```js
const dirArg = process.argv.indexOf('--pi-ai-dir')
if (dirArg !== -1 && process.argv[dirArg + 1] !== undefined) {
  candidates.unshift(process.argv[dirArg + 1])
}
```

CI：

```yaml
run: node scripts/generate-builtin-snapshot.mjs --check \
  --pi-ai-dir "$(dirname "$DSH_CLOSURE_DIR")/@earendil-works/pi-ai"
```

本地重新生成（不再依赖全局 dsh 恰好是新版——本机 dsh 是 pi-ai 1.5.0，CI 当天是 1.5.1（推断，见 3.3），这种错位正是当前隐痛）：

```sh
npm i --prefix /tmp/pi-ai-pin --no-save @earendil-works/pi-ai@1.5.1
node scripts/generate-builtin-snapshot.mjs --generate \
  --pi-ai-dir /tmp/pi-ai-pin/node_modules/@earendil-works/pi-ai
```

`release.yml:121-133` 的 overrides 生成同样要读同一个 pin 文件。

#### 优点

- 例行红灯消失，CI 变成确定性。
- `--check` 可以保持阻塞，且语义清晰："仓内快照必须与仓内 pin 一致"。
- 本地 regen 可复现，不再受全局 dsh 版本影响。
- 不需要发版。

#### 缺点 / 风险

- **闸门语义退化**：check 不再发现"用户装机（浮动）"的漂移，只发现"有人改了快照忘了改 pin / 改了 pin 忘了 regen"。对原始设计意图（`ci.yml:147-148`："snapshot drifted from the host live catalog"）来说，**保留度大约只有 20%**。
- **同时钉掉了宿主覆盖**：daily schedule 原本还承担"最新 dsh/pi-ai 会不会破坏插件"的职责（`ci.yml:19-22` 自述）。钉住 pi-ai 后，build/test/boot-smoke 也不再跑最新 pi-ai。要保留这个覆盖，必须再加一个浮动的 canary job（见 D2），否则是净损失。
- **pin 值的改动只有一处，但读取代码要落在三处**：pin 文件、`ci.yml`、`release.yml`。两个 workflow 的 install 块仍是复制粘贴（这个重复本身就该抽成 `scripts/install-dsh-closure.sh`）。
- **上游大版本跃迁时**可能需要对 pin 做兼容性验证；npm override 会强制装一个可能超出上游声明 range 的版本，运行时不兼容只能靠 test/smoke 发现。
- 钉住后，快照会随 pin 老化；fallback 数据的新鲜度变成"上次 bump pin 的时间"。

#### 实现量估计

2-4 小时（pin 文件 + 两个 workflow + 断言 + 生成器参数 + 文档），加一次 CI 实跑验证 override 是否真的覆盖传递依赖。

#### 是否需要发版

不需要。只改 CI 和脚本；快照文件本身的更新是否随下一次发版出去，取决于是否要刷新已发布包的 fallback。

#### 对"闸门发现上游漂移"原始意图的保留程度

约 20%。纯 A 方案等于把"发现漂移"换成了"保证自洽"。必须配 D2 的浮动 canary 才能把检测能力补回来。

---

### B. schedule 自动自愈（重新生成 + 自动提交 / 自动 PR）

#### 改动草案

**B1：自动 PR（推荐形态）**

```yaml
permissions:
  contents: write
  pull-requests: write

steps:
  # ... 前面的 install 不变 ...
  - name: Snapshot check
    id: snapshot
    continue-on-error: true
    run: node scripts/generate-builtin-snapshot.mjs --check

  - name: Regenerate on drift
    if: steps.snapshot.outcome == 'failure'
    run: node scripts/generate-builtin-snapshot.mjs --generate

  - name: Verify the regenerated snapshot
    if: steps.snapshot.outcome == 'failure'
    run: pnpm build && pnpm check && pnpm test

  - name: Open the refresh PR
    if: steps.snapshot.outcome == 'failure' && github.event_name == 'schedule'
    uses: peter-evans/create-pull-request@v7
    with:
      branch: bot/builtin-snapshot-refresh
      delete-branch: true
      title: 'chore: refresh builtin catalog snapshot'
      commit-message: 'chore: refresh builtin catalog snapshot'
      body: |
        Automated regeneration after upstream pi-ai catalog drift.
        Review removed ids: historical ones should be marked `deprecated: true`
        instead of silently dropped. If the verify step fails, this PR is not
        opened — the fixture assertions need a hand edit first.
```

注意 `pnpm build && pnpm test` 放在 PR 之前：先验证刷新后的快照能让测试通过；测试不过就不开 PR（见下面的风险）。

**B2：直接 push main（不推荐）**

```yaml
- name: Commit and push on drift
  if: steps.snapshot.outcome == 'failure' && github.event_name == 'schedule'
  run: |
    git config user.name "github-actions[bot]"
    git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
    node scripts/generate-builtin-snapshot.mjs --generate
    pnpm build && pnpm check && pnpm test
    git add src/builtin-catalog-snapshot.ts
    git diff --cached --quiet && exit 0
    git commit -m "chore: refresh builtin catalog snapshot"
    git push
```

**B3：只对"纯新增"自动处理（可以叠加在 B1 上）**

`--check` 里把"新增"从阻塞集合里拿掉，或者在 check 失败后先判断 diff 方向：

```js
const blocking = diffs.filter((d) =>
  d.type === 'field-diff' ||
  (d.type === 'model-ids' && d.extraInExisting.length > 0)
)
const additiveOnly = blocking.length === 0 && diffs.length > 0
if (additiveOnly) {
  console.warn('WARN: snapshot is behind on new ids only — not fatal')
  process.exit(0)   // 或者在这里调用 --generate 并 commit
}
```

#### 优点

- 把维护者的动作从"看到红 → 本地装对版本 → regen → 改测试 → commit"压缩成"看一眼 PR → merge"。
- 生成所需闭包已经在 CI 里装好（`DSH_CLOSURE_DIR`），不需要额外安装。
- PR 形态保留人工判断点：删除/改名/deprecated 标记仍然由人决定。
- 纯新增场景（11-10）可以完全自动，且风险确实低。

#### 缺点 / 风险

- **GITHUB_TOKEN 创建的 PR/push 不会再触发 workflow**（GitHub 的防递归规则），所以自动 PR 上不会自动跑 CI；要么接受"同一个 job 里已经跑过 build/test"作为验证，要么改用 PAT / GitHub App token（多一个长期 secret）。
- **权限面变大**：`contents: write` 或 `pull-requests: write`。一个被投毒的 workflow 或依赖可以借这个权限写仓库。
- **语义工作并不能全自动**：4 次历史事件里 3 次含删除/改名，需要人决定保留哪些 id、是否标 deprecated、是否改测试。自动 regen 会把"上游删掉的 id"直接从快照里抹掉（生成器只继承已有的 `deprecated` 标记，不会把新删除的 id 自动标上，`scripts/generate-builtin-snapshot.mjs:154-166,343-369`），从而**静默丢失历史用户配置所依赖的数据**。
- **测试可能挡路**：`efa2c2a` 证明某些漂移必须同时改 `test/translate.test.mjs`。自动 regen 后测试失败，B1 就不开 PR；于是"自愈"退化成"红转红"，还得人工介入。B3 的纯新增分支不受影响。
- **注入面**：生成器把上游 id 直接插进单引号 TS 字符串（`scripts/generate-builtin-snapshot.mjs:231`），没有转义。上游数据是第三方输入；自动提交等于把第三方字符串直接写进源码。最坏结果是编译失败，不是任意代码执行，但仍是供应链面。
- 自动 push 还会撞上分支保护（本仓 main 的保护规则未确认，见第 10 节）。

#### 实现量估计

B1 3-6 小时（含一次真跑验证权限、PR 行为、测试失败分支）；B2 1-2 小时；B3 1-2 小时。

#### 是否需要发版

不需要。

#### 对原始意图的保留程度

B1 约 80-90%（检测 + 提出修复，人只做判断）；B2 约 50%（自动改数据但不判断语义，且有静默丢数据的风险）；B3 只解决纯新增，约 60%（其余仍红）。

---

### C. 失败降级：不红，改开 issue / 发通知

#### 改动草案

```yaml
permissions:
  contents: read
  issues: write

steps:
  - name: Snapshot check (advisory)
    id: snapshot
    continue-on-error: true
    run: node scripts/generate-builtin-snapshot.mjs --check

  - name: Annotate the drift
    if: steps.snapshot.outcome == 'failure'
    run: echo "::warning::builtin snapshot drifted from the host catalog — see the check log"

  - name: Open or update the drift issue
    if: steps.snapshot.outcome == 'failure'
    uses: actions/github-script@v7
    with:
      script: |
        const label = 'snapshot-drift'
        const title = 'builtin snapshot drift (automated)'
        const { data: open } = await github.rest.issues.listForRepo({
          ...context.repo, state: 'open', labels: label,
        })
        const body = `Drift detected in run ${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`
        if (open.length > 0) {
          await github.rest.issues.createComment({ ...context.repo, issue_number: open[0].number, body })
        } else {
          await github.rest.issues.create({ ...context.repo, title, body, labels: [label] })
        }

  - name: Close the drift issue when green
    if: steps.snapshot.outcome == 'success'
    uses: actions/github-script@v7
    with:
      script: |
        const { data: open } = await github.rest.issues.listForRepo({
          ...context.repo, state: 'open', labels: 'snapshot-drift',
        })
        for (const issue of open) {
          await github.rest.issues.update({ ...context.repo, issue_number: issue.number, state: 'closed' })
        }
```

#### 优点

- 保持 100% 的检测能力，但不再一票否决 build/test/smoke。
- 一个 issue 承载多次漂移（comment 累积），比每天一封红色邮件安静。
- 实现小、无发版、无写仓库权限（只写 issue）。
- 能立刻解决"红的时候真闸门不跑"这个最糟糕的副作用。

#### 缺点 / 风险

- `continue-on-error: true` 后 job 是绿的，**scheduled workflow 的失败邮件也不会发**；issue 成为唯一通知渠道。如果 issue 创建失败（权限/限流），信号完全丢失。建议把"issue 创建失败"显式升级为红。
- 快照可以无限期腐化；如果 fallback 真的被触发，死 id/新模型误判的风险随腐化时间上升。考虑到 live-first + 发布冻结，这个风险可接受，但不是零。
- issue 自动开/关本身也有维护成本；一个人维护时，"一个常开的 issue"可能比"一个红 X"更容易被忽略。
- 仍然需要人决定什么时候 regen；只是不再被打断。

#### 实现量估计

1-2 小时（workflow + 一次模拟漂移验证 outcome 分支）。

#### 是否需要发版

不需要。

#### 对原始意图的保留程度

检测保留 100%，阻塞 0%。如果维护者会看 issue，实际保护约等于原方案的检测部分；如果忽略，则趋近 0。

---

### D. 组合 / 节奏方案

#### D1. 检查从主 job 挪到独立 advisory job

```yaml
jobs:
  ci:
    # 删掉 ci.yml:147-150 的 snapshot check，其余不动

  snapshot-drift:
    name: Snapshot drift (advisory)
    if: github.event_name == 'schedule'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
        with: { version: 10 }
      - uses: actions/setup-node@v7
        with: { node-version: 22 }
      - name: Install dsh closure (the same block as ci.yml:67-145)
        run: ./scripts/install-dsh-closure.sh   # 建议新抽出的共用脚本
      - run: node scripts/generate-builtin-snapshot.mjs --check
```

- 优点：主 job 的 build/test/smoke 永远跑；漂移信号独立、命名清晰，不会把"插件坏了"和"上游加了个模型"混为一谈。
- 缺点：多装一次 dsh 闭包（约 1-2 分钟 + npm 流量）；独立 job 仍然是红的，每天一封邮件（除非叠加 C 的 issue 化）。
- 实现量：1-2 小时；建议同时把 install 块抽成脚本（当前 ci.yml 和 release.yml 已重复）。
- 发版：不需要。
- 闸门保留度：检测 100%，阻塞 100%（但只阻塞它自己）。

#### D2. 钉住日常 + 每月一次"故意浮动"的 canary

```yaml
on:
  schedule:
    - cron: '41 3 * * *'    # 每日：pin 住 pi-ai，确定性
    - cron: '41 3 1 * *'    # 每月 1 日：不 pin，故意浮动

jobs:
  ci:
    if: github.event.schedule != '41 3 1 * *'
    # 读 .github/pi-ai-pin.json
  canary:
    if: github.event.schedule == '41 3 1 * *'
    # 不读 pin，装最新闭包；check 失败 → 开 issue / 自动 PR
```

- 优点：日常不再被上游打断；每月一次集中处理漂移；保留"最新 pi-ai 会不会破坏插件"的覆盖（因为 canary 跑最新）。
- 缺点：漂移最多晚一个月被发现；`github.event.schedule` 的字符串匹配要写对（push/PR 时该字段为空，`!=` 成立，主 job 会跑，canary 不跑，行为正确）；两个 job 有 install 重复。
- 实现量：2-3 小时（依赖 A 的 pin 文件）。
- 发版：不需要。
- 闸门保留度：约 90%（节奏可控）。

#### D3. 只把 check 挪到最后（5 分钟止血）

把 `ci.yml:147-150` 整段移到 `ci.yml:160-161` 的 boot smoke 之后。语义不变，仍然是红的，但 build/test/smoke 一定跑过。

- 优点：改动最小；立刻消除"红灯掩盖真闸门"的最坏后果；不需要任何决策。
- 缺点：红灯和打断仍在；快照仍会每天漂。
- 实现量：5 分钟。
- 发版：不需要。
- 闸门保留度：100%（阻塞），且不再制造漏报窗口。

---

### E. 去掉"仓内镜像"（额外方案，最治本）

#### 改动草案

E1：删除 fallback，只保留 live：

```ts
// src/index.ts:636-638
function getBuiltinCatalogForRoute(route: string): BuiltinModelData[] {
  return getLiveBuiltinCatalogForRoute(route) ?? []
}
```

然后删除 `src/builtin-catalog-snapshot.ts`、`scripts/generate-builtin-snapshot.mjs`、CI/release 里的 check；测试改用 `test/fixtures/builtin-catalog.json` 这样的小型手写夹具。

E2（更保守）：保留快照，但**只在发布时生成**，CI 不再比对：

```yaml
# release.yml，在 Build & Check & Test 之前
- name: Generate the builtin snapshot for the tarball
  run: node scripts/generate-builtin-snapshot.mjs --generate
```

#### 优点

- 从结构上消灭"镜像 vs 浮动源"这一类红灯；以后任何 pi-ai 发版都不会红。
- E2 能保证发布出去的 fallback 在发布时刻是新鲜的，同时 CI 完全安静。
- 顺带修正一个隐藏问题：混合协议路由上，base-less 新模型会被整条丢弃（`src/translate.ts:174-180`）。如果 fallback 变成空数组，`builtinApis.size > 1` 不成立，新模型会按 listing 的 api 正常写入——但这是一次行为变更，需要测试验证。

#### 缺点 / 风险

- 失去 no-host 场景下的 base-matching 分类、maxTokens strip 和 keepBuiltinOnly 保留能力；`dropUnserviceable` 等规则的行为会变。
- 测试需要重建夹具，工作量不小。
- E1 是运行时行为变更，**必须发版**，且要按 semver 考虑 minor/major。
- E2 会导致 git 里的 `src/builtin-catalog-snapshot.ts` 与发布 tarball 里的内容不一致（release workflow 本来就会改写 package.json 版本号，所以不算破坏先例，但需要接受）。

#### 实现量估计

E1 4-8 小时（含测试夹具和回归）；E2 20-30 分钟。

#### 是否需要发版

E1 需要；E2 不需要（只改 release workflow）。

#### 对原始意图的保留程度

E1 为 0（连闸门一起删除，但漂移类别也消失）；E2 为 0 检测、但发布时保证 fallback 新鲜。

---

### F. 非对称闸门：纯新增不红（额外方案，成本最低）

#### 改动草案

`scripts/generate-builtin-snapshot.mjs:315-341` 的 check 分支：

```js
const blocking = diffs.filter((d) =>
  d.type === 'field-diff' ||
  (d.type === 'model-ids' && d.extraInExisting.length > 0)
)
if (blocking.length === 0) {
  const additive = diffs.filter((d) =>
    d.type === 'model-ids' && d.missingInExisting.length > 0
  )
  for (const d of additive) {
    console.warn(`WARN: ${d.route}: snapshot is behind on new ids: ${d.missingInExisting.join(', ')}`)
  }
  console.log('OK: no removals / api / maxTokens drift')
  process.exit(0)
}
// 其余走原来的失败输出
```

#### 优点

- 一次性消灭"上游只加模型"这类误报（11-10 就是这一类）。
- 保留真正危险的方向：`extra in snapshot`（上游删了但仓内还有 → fallback 会写死 id）、`api` / `maxTokens` 变化。
- 5-10 行，不需要权限、不需要发版、不改变运行时。
- 与任何其他方案正交，可以立刻叠加。

#### 缺点 / 风险

- 只覆盖 4 次历史事件里的 1 次；另外 3 次仍红。
- 快照在"新增"方向上继续老化：fallback 会把新模型当 base-less（混合协议路由上直接丢）。影响有限但非零。
- 需要明确"新增"的判定口径（`missingInExisting` 为空、`extraInExisting` 非空才算阻塞）。

#### 实现量估计

0.5 小时。

#### 是否需要发版

不需要（脚本不在 npm `files` 里；`npm pack --dry-run` 显示 48 个文件，只有 lib/src/locale 等，没有 scripts）。

#### 对原始意图的保留程度

约 80%（保留危险方向，放过无害方向）。

---

## 7. 方案对比

| 方案 | 例行红灯 | 是否跳过 build/test/smoke | 漂移检出 | 维护者每次动作 | 实现量 | 发版 | 主要风险 | 原始意图保留 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 现状 | 每次上游目录变更 | 是（实证） | 100% | 本地 regen + 有时改测试 | - | - | 掩盖真闸门；打断 | 100% |
| A 钉住 | 无（除非 pin 与快照不一致） | 否 | 0（对用户装机） | 定期 bump pin + regen | 2-4h | 否 | 丢失最新 pi-ai 覆盖；pin 读取点分散在三个文件 | ~20% |
| B1 自动 PR | 无（PR 代替红） | 否 | 100% | review/merge PR，删改需判断 | 3-6h | 否 | GITHUB_TOKEN 不触发 CI；权限面；语义不能全自动 | ~80-90% |
| B2 自动 push | 无 | 否 | 100% | 几乎无 | 1-2h | 否 | 未经审的数据进 main；静默丢历史 id；分支保护 | ~50% |
| B3 纯新增自愈 | 部分 | 否 | 100% | 删改仍需人工 | 1-2h | 否 | 只覆盖加法 | ~60% |
| C 降级 issue | 无（转 issue） | 否 | 100% | 看 issue，择期 regen | 1-2h | 否 | 通知依赖 issue；快照腐化 | 检测 100%，阻塞 0 |
| D1 独立 advisory job | 独立 job 红 | 否 | 100% | 看独立 job | 1-2h | 否 | 重复安装；仍每日红 | 100%（不阻塞主链） |
| D2 pin + 月度浮动 | 每月一次 | 否（主 job 不红） | 90% | 每月集中处理 | 2-3h | 否 | 漂移延迟；依赖 A | ~90% |
| D3 只挪到最后 | 仍红 | **否** | 100% | 同现状 | 5min | 否 | 打断仍在 | 100% |
| E1 删 fallback | 无 | 否 | 0 | 无 | 4-8h | 是 | 运行时行为变更；夹具重建 | 0（类别消失） |
| E2 发布时生成 | 无 | 否 | 0 | 无 | 20-30min | 否 | 失去检测；git 与 tarball 不一致 | 0 |
| F 非对称闸门 | 仅删改时 | 是（若仍在原位置） | 80% | 同现状但更少 | 0.5h | 否 | 新增方向老化 | ~80% |

> 表中的"原始意图保留"是判断值，不是测量值；判定依据是：该方案还能不能在"上游目录变了"这件事上给人一个可信信号，以及这个信号是否对应真实用户影响。

---

## 8. 推荐排序与理由

### 推荐（一句话）

**先做 D3（5 分钟止血），再做 D1 + C + F 的组合（一期，1 天内）：把 check 变成独立、非阻塞的 advisory 作业，漂移只维护一个 issue，并且只对删除 / api / maxTokens 变化报警；B1 自动 PR 作为二期；A 钉住只在坚持要"阻塞式日常检查"时使用，且必须配 D2 月度浮动 canary。**

### 排序

1. **D1 + C + F（主力方案）**
   - 直接解决痛感：不再每天红、不再打断、不再跳过真闸门。
   - 保留 100% 检测，且把"危险方向"（删除/协议/容量）与"无害方向"（新增）分开。
   - 成本最低（1 天内），不涉及写仓库权限，不发版。
   - 对单人维护者最友好：漂移变成"一个 issue / 一次批量处理"，而不是"每天一次上下文切换"。

2. **B1（自动 PR）/ B3（纯新增自愈）**
   - 在 D1+C 之上进一步降低人工量；PR 形态保留了人对 deprecated/测试的判断点。
   - 排在第二是因为它有真实的安全/权限成本，且 3/4 的历史事件仍需要人改语义；先把噪音降下来再做自动化，收益更清晰。

3. **A + D2（钉住 + 月度浮动 canary）**
   - 如果你更想要"日常绝对确定、漂移按月集中处理"，这是最稳的节奏。
   - 单独 A 排在后面：它把"最新 pi-ai 的宿主覆盖"一起钉掉，闸门退化为自洽检查；只有配上 D2 才重新完整。
   - 代价是 pin 读取点分散在三个文件，以及一次 npm override 行为的实跑验证。

4. **C 单独（最小急救）**
   - 如果只想改一处，C 比 A 好：保留检测、恢复真闸门、不动依赖解析。
   - 缺点是快照会长期腐化，且通知依赖 issue 是否被看到。

5. **E2（发布时生成）/ 直接删掉 check（等价于 E2，但不刷新发布物）**
   - 极简止血，20-30 分钟，适合"我现在完全不想维护这个闸门"。
   - 代价是彻底失去漂移信号；E2 至少保证发布出去的 fallback 是新鲜的。

6. **E1（删除 fallback）**
   - 结构上最干净，但改动面最大、需要发版、会改变 no-host 行为；建议等 D1+C 跑一段时间、确认 fallback 从未被触发后再做。

### 为什么这样排（误报 vs 漏报）

- **误报成本（当前）**：约 3 周半内 4 次上游目录变更、7 个红色 schedule run、1 次连续红 4 天；每次红灯都让 build/test/smoke 当天不跑。对单人维护者，这是反复的上下文切换，而且红灯本身**制造了更高价值闸门的漏报窗口**——这是当前设计最实质的问题。
- **漏报成本（降级后）**：快照腐化只在"live 探针全失败"时影响运行时；本机 npm 全局布局下探针 1 命中（已实测），说明这是窄路径。已发布版本的快照本来就冻结，CI 重新生成也修不了旧版本。因此"闸门红得及时"对用户的边际价值，远小于"每天不打断维护者、真闸门始终运行"的价值。
- **结论**：应该保留"知道上游变了"的能力，但不应该让它有权阻止 build/test/smoke；更不应该为了让它不红而把 pi-ai 钉死（那会把"用户实际装机"的覆盖也一起丢掉）。

---

## 9. 建议落地路线（不改本次代码，仅方案）

### Phase 0（当天，5 分钟）

- 把 `ci.yml:147-150` 整段移到 `ci.yml:160-161` 之后（D3）。
- 验证：下一次上游漂移时，build/test/smoke 仍然执行；红灯只代表快照不一致。

### Phase 1（1 天内）

- 新增独立 advisory job（D1），或保留主 job 但 `continue-on-error` + issue（C）。
- 加 F 的非对称判断。
- 主 job 去掉 check 后，`ci.yml` 的 build/test/smoke 不再受漂移影响。
- `release.yml` 的 check 同样降级（否则发版仍被挡）。
- 验证方法：
  1. 在分支上用一份旧版 pi-ai 数据目录（若已实现 `--pi-ai-dir` 就直接指过去；否则用 `DSH_CLOSURE_DIR` 指向一个手工装的 1.5.0 闭包）制造已知漂移；
  2. 确认 advisory job 绿/红符合预期、issue 只开一个并追加 comment；
  3. 确认主 job 的 build/test/smoke 全绿；
  4. 恢复后确认 issue 自动关闭。

### Phase 2（可选，1-2 天）

- B1 自动 PR（schedule-only），B3 纯新增自动处理。
- 如果选 A：加 `.github/pi-ai-pin.json`、两个 workflow 读同一文件、加 pin 断言、给生成器加 `--pi-ai-dir`；再加 D2 的月度浮动 canary。
- 建议同时把重复的 install 块抽成 `scripts/install-dsh-closure.sh`，让 `ci.yml`、`release.yml`、advisory job 共用，避免三处漂移。

### Phase 3（可选）

- 评估 E1：统计 fallback 的实际触发率（可以在 `getBuiltinCatalogForRoute` 走 fallback 时打一条 debug 日志，观察一个版本周期）。如果从未触发，删除快照、生成器和 check，测试改用 fixture。
- 这是唯一能让"这类红灯"永久消失的方案，但需要发版和行为验证。

---

## 10. 不确定项（明确标注）

1. **main 分支保护规则未确认**：`gh api repos/fan56/dsh-model-sync/branches/main/protection` 在本次调查中 TLS handshake timeout。B2 的 `git push` 是否会被拒、B1 的 PR 是否要求 checks，都取决于这项配置。
2. **11-10 CI 实际解析到的 pi-ai 版本是推断**：install 步骤把 npm 输出重定向到 `/dev/null`；依据是 check 报 `hy4, longcat-2.5-free` 缺失 + `19d1892` 提交信息称这两个 id 来自 1.5.1。不是直接日志。
3. **1.4.0 与 10-22 红灯的归因是时间推断**：`efa2c2a` 提交信息自述"red since 2026-10-22"，pi-ai 1.4.0 发布于 10-21T22:43Z；未逐版本下载数据文件做字节比对。
4. **fallback 在真实安装布局下的触发率未测**：只在本机 npm 全局布局验证了 `which dsh` 探针命中；pnpm 全局、Homebrew 以外的安装方式、GUI 启动时的 PATH 都可能不同。
5. **npm override 覆盖传递依赖的行为未在本仓实跑**：npm 文档语义支持 root `overrides` 覆盖任意深度的依赖，但 A 方案上线前应跑一次 CI 验证 `npm ls` 的结果。
6. **schedule 的实际触发时间与 cron 不一致**：cron 是 `41 3 * * *`（03:41 UTC），`gh run list` 观察到的 schedule 运行集中在 08:24-11:47Z。这是 GitHub 的调度延迟，不影响方案，但不要用它做精确的时间断言。
7. **"闸门保留度"的百分比是判断值**，不是测量值；判断依据已写在每个方案里。
8. **上游数据的可信度**：本文把 `@earendil-works/pi-ai` 的数据文件当作第三方输入；自动提交方案需要额外考虑供应链风险（生成器当前不做字符串转义，`scripts/generate-builtin-snapshot.mjs:231`）。

---

## 附录 A：关键证据索引

| 结论 | 证据 |
| --- | --- |
| 快照仅 fallback，live 优先 | `src/index.ts:636-638`；`src/index.ts:480-484`；`src/live-catalog.ts:1-12` |
| 快照的消费者只有 index、两个测试、生成器 | `grep -rn "builtin-catalog-snapshot\|BUILTIN_CATALOG_SNAPSHOT" ...` 输出 |
| 新模型在混合协议路由被整条丢弃 | `src/translate.ts:174-180` |
| 上游已删 id 会被 keepBuiltinOnly 补录 | `src/index.ts:653-661`；`src/index.ts:105` |
| CI 只在直接依赖上钉 `@deepseek-ai/*` | `ci.yml:111-119` |
| 链路 dsh → dsh-base → dsh-llm-pi-ai → pi-ai ^1.3.0 | `npm view` 输出；`npm ls @earendil-works/pi-ai` |
| check 失败后 build/test/smoke 跳过 | `gh run view 42810304247/41438722450/39015854110 --json jobs` |
| schedule 每天 03:41 UTC | `ci.yml:29-31` |
| release 也跑同一个 check | `release.yml:161-164` |
| pi-ai 最近 10 版在 37 天内发完 | `npm view @earendil-works/pi-ai time` |
| 四次漂移的具体 diff | 四次 `gh run view --log-failed` 输出 |
| 1.4.0 修绿同时改了测试 | `git show efa2c2a --stat` |
| 11-10 修绿提交只加两个 id | `git show 19d1892` |

## 附录 B：本次使用的关键命令

```sh
# 官方源（本机默认是 npmmirror）
npm view @deepseek-ai/dsh-llm-pi-ai versions --registry=https://registry.npmjs.org --json
npm view "@deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.1" 'dependencies.@earendil-works/pi-ai' --registry=https://registry.npmjs.org
npm view @earendil-works/pi-ai time --registry=https://registry.npmjs.org --json
npm view @deepseek-ai/dsh dist-tags --registry=https://registry.npmjs.org --json
npm view @earendil-works/pi-ai@1.5.1 dist.unpackedSize dist.fileCount dependencies --registry=https://registry.npmjs.org --json

# CI 运行历史与失败步骤
gh run list -R fan56/dsh-model-sync -L 60 --json conclusion,createdAt,event,displayTitle
gh run view <id> -R fan56/dsh-model-sync --json jobs
gh run view <id> -R fan56/dsh-model-sync --log-failed

# 本机 live 探针
which dsh
node -e '... realpath + existsSync(dist/providers/data) ...'
npm ls @earendil-works/pi-ai --prefix /opt/homebrew/lib/node_modules/@deepseek-ai/dsh
```
