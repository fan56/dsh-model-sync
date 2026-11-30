# 57 — O1/C2 独立验证

日期：2026-11-23
角色：独立验证方（实现方 54/55/56 的自述不作为证据）
对象：`feat/opencode-go-sync` 三个 commit（HEAD = `b04c658`）

| commit | 主题 |
|---|---|
| `1e6d871` | O1 如实报告最小集 |
| `0351644` | C2 写前日志 + 对账 |
| `b04c658` | 残余三项（N1 哈希基线 / 锁文案 / 指纹口径） |

## 0. 结论摘要

| 项 | 结论 |
|---|---|
| S1 / S1b | **PASS**：absent 首轮 journal 落真实 store；次轮在迁移门之前对账，账本+记录补齐，门同轮恢复 `applied`，msg/resp 不再永久关，journal 删除 |
| K1 | **PASS**：mutate 后账本前中断 → 3 条 journal；次轮全部收敛、模型转 managed，第三轮正常刷新且幂等 |
| S2 | **PASS**：新增模型账本失败 → 对账后入账本、可刷新，两轮确认后可删，不再 `kept-user-owned` |
| S3 | **PASS**：对账前 rollback `hash-mismatch`；对账后账本哈希 == 现值哈希，rollback `rolled-back`，字节级还原 |
| journal 语义 | **PASS**（含 4 段键、严格解析、孤儿/陈旧/不可解析、profileScope+指纹双校验、零 settings 写、apply/rollback 清理） |
| N1 残留窗口 | **PASS**：mutate 后回读前用户编辑 → 仅 1 次落地 mutate、零追加写入、`settings-changed-during-sync`、journal 保留供下轮作废 |
| 文案诚实性 | **PASS**：settings 已写路径无 `NOT modified`/`Retry the operation`；零写入路径文案逐字不变；`settings-written-unaccounted` 可识别 |
| fingerprint 噪声 | **PASS**：健康首轮/自写轮无 `fingerprint-healed`，真实陈旧指纹仍自愈 |
| journal 写撞锁边界 | **可接受降级**（非新增回归）；触发条件与恢复路径见 §9 |
| 变异矩阵 | **6/6 全红**（每个定点变异都被探针抓住），复位后基线全绿 |
| 全量回归 | `npm run check` exit 0；`npm test` 55/55 pass，0 fail |
| 测试削弱 | 未发现：无测试文件或整条断言被删除，删除行均为语义变更（displayName 归属、锁文案）直接相关并如实记录 |
| 新问题 | 2 个低危（P3），见 §10 |

## 1. 方法与隔离

- 隔离 worktree：`git -C /Users/qingguee/repo/dsh-model-sync worktree add --detach /Users/qingguee/repo/dsh-model-sync-wt-o1verify b04c658`，HEAD 确认为 `b04c658c...`。
- **node_modules 偏差（已在结论中披露）**：按指示把 node_modules 符号链接指向主工作区，但主工作区的 `@deepseek-ai/*` 包是断链（指向已不存在的 `/private/tmp/dsh-wave2-work/closure-rc2/...`），`tsc` 全部报 TS2307。改指向特性 worktree 的已知完好 node_modules（同为符号链接，不写主工作区），`check`/`test` 才通过。未改动主工作区任何内容。
- 自写探针：`/Users/qingguee/repo/.scratch-o1-verify/probe.mjs`、`evidence.mjs`、`mutate.py`。所有输出/临时 store 落 `/Users/qingguee/repo/.scratch-o1-verify/`；`HOME`/`TMPDIR` 指向该 scratch；零网络、零定时器、零真实 `~/.dsh` 写入。
- **真实 store 路径**：journal 与账本分别用 `createFileJournalStore(loadModelsStore(<scratch>/models-store.json))` 与 `createModelsStoreOwnershipStore(<scratch>/models-store.json, PROFILE)`，落在同一真实 JSON 文件，共享原子 tmp+rename 与队列。settings 与迁移记录用内存 seam（故障注入通过包装真实账本 store 的 `write`/`delete` 抛出实现）。
- **边界说明**：K1 用 seam 模拟中断点（非真 SIGKILL）；journal 写撞锁通过让 `journalStore.write` 抛出带 `DSH_STORE_LOCK_TIMEOUT` 的错误模拟（非真实跨进程锁争用）。这两处均为任务允许的方式，局限见 §11。

## 2. 逐条 PASS/FAIL 与证据

复跑：`cd /Users/qingguee/repo/.scratch-o1-verify && HOME=$PWD TMPDIR=$PWD node probe.mjs`。结果：11 scenarios PASS / 0 FAIL（`probe-final.log`）。

### 2.1 S1 / S1b —— 门之前对账

命令：`node probe.mjs`（场景 S1、S1b）。真实 store diff（来自 `evidence.mjs` / `evidence.log`）：

- 首轮（账本+记录均失败）：`reason=write-failed`，settings 只写 `opencode-go`（`['hy4-flash-free']`），store 顶层键仅 `verify-profile#opencode-go#88790d6390954998#journal`，`migration state=legacy-inline`（门关）。
- 对账前快照门仍为 `legacy-inline`（证明门确实会关）。
- 次轮：`reason=completed`，`journal.reconciled=['opencode-go']`，settings 路由扩展为 `[opencode-go, opencode-go-msg, opencode-go-resp]`，msg=`['qwen4-max']`、resp=`['grok-4.7']`，store 键从 journal 变为 3 个账本键，`migration state=applied`。
- S1b（仅记录失败）：首轮 `completed` + `settings-written-unaccounted` + `migration record could not be persisted`，journal 保留；次轮 `journal.reconciled=1`，记录重落、门恢复、journal 删除。

可证伪断言：若移除对账（变异 M1）或把对账移到门后（M2），次轮得到 `migration-gate` → 断言失败。

### 2.2 K1 —— 崩溃窗口

命令：`node probe.mjs`（场景 K1）。已迁移（appliedRecord）+ 账本写 seam 失败：首轮 3 条 `failedRoutes`、3 条 journal、settings 已落地；次轮 `journal.reconciled=3`、账本出现 `managed['hy4-flash-free']`；第三轮 `overwrote-managed`（正常刷新）、journal 空、settings 字节不变（幂等）。

### 2.3 S2 —— 新增模型

命令：`node probe.mjs`（场景 S2）。上游新增 `new-model` + 账本失败：首轮 settings 含 `new-model`，`added` 行被抑制；次轮 `journal.reconciled=3`，账本 `managed['new-model']=true`；随后两轮确认删除，`new-model` 从 settings 消失（不再 `kept-user-owned`）。

### 2.4 S3 —— 刷新 + 回滚

命令：`node evidence.mjs`（`evidence.log`）：

```
S3 rollback BEFORE reconcile: ok=false hash-mismatch
ledger hash before:    be7fdb63...  settings hash before: e6d0ae2b...
ledger hash after reconcile: e6d0ae2b...  settings hash after: e6d0ae2b...  (相等)
S3 rollback AFTER reconcile: ok=true rolled-back
settings model after rollback: {"id":"hy4-flash-free","name":"hy4-flash-free","input":["text"]}
original model:                {"id":"hy4-flash-free","name":"hy4-flash-free","input":["text"]}
```

字节级还原成立。

### 2.5 journal 语义

命令：`node probe.mjs`（场景 journal semantics）。

- 键：`goJournalKey` 4 段，`isUnscopedStoreKey(key)===false`，`isJournalKey(key, PROFILE)===true`、别的 profile 为 false。
- 严格解析：version/profileKey/modelIds/entry/类型 5 类畸形均 error。
- 孤儿：keyFingerprint 不符与 profileKey 不符两条路径都产出 `journal-orphan`、删除、不写账本，且不串到别的 profile。
- 陈旧：用户改现值 → `journal-stale`、journal 删除、用户值保留、账本不认领用户新 id。
- 不可解析（对象形）：`journal-unparseable`、轮 `completed`、槽清理。
- 对账写失败：`journal-reconcile-failed`、journal 保留。
- 零 settings 写：用真实 hash 匹配的 journal 直接调 `reconcileJournals`，`reconciled=3`、`onRecord` 调用 3 次，而 `settings.mutations` 计数与 settings 字节完全不变。
- 清理：apply 成功、apply 失败字节还原、rollback 三条路径均清空本 profile journal。

### 2.6 N1 残留窗口

命令：`node probe.mjs`（场景 N1）。`afterMutate` seam 在第一次 mutate 落地后、回读前注入用户编辑：结果 `reason=settings-changed-during-sync`，`settings.mutations.length=1`（零追加写入），消息含 `already written this round` 与 `discarded with no settings write`，journal 保留；次轮因现值哈希不符走 `journal-stale` 作废，用户值保留。

### 2.7 文案诚实性

命令：`node probe.mjs`（场景 text honesty）。

- settings 已写 + 账本锁超时：`reason=write-failed`，文本含 `settings-written-unaccounted`，**不含** `The store was NOT modified` / `Retry the operation`，保留 `models-store lock (` 诊断路径。
- 零写入（账本读锁超时）：3 条 `store-lock-timeout`，文本**逐字保留** `The store was NOT modified` / `Retry the operation`，`settings.mutations=[]`。

### 2.8 fingerprint 噪声

命令：`node probe.mjs`（场景 fingerprint noise）。用真实账本 id 集合与 onOwnWrite 口径构造的记录：`migrationStatusOf(...).fingerprintHealed=false`（健康）；把 `appliedFingerprint` 改旧后 `fingerprintHealed=true`（真实漂移仍自愈）。

### 2.9 journal 写撞锁边界

命令：`node probe.mjs`（场景 BOUNDARY）。让 `journalStore.write` 抛出 `DSH_STORE_LOCK_TIMEOUT`：首轮 `reason=write-failed` + `settings-written-unaccounted`，无 journal；次轮状态 `legacy-inline` → `reason=migration-gate`，无对账。详见 §9。

## 3. 变异矩阵

脚本：`python3 mutate.py`（每次定点改源码 → `npm run build` → 跑探针 → 记录变红场景 → `git checkout -- src/` 复位 → 重建）。结果：

| # | 变异 | 是否抓住 | 变红场景 |
|---|---|---|---|
| M1 | 移除 journal 对账（禁用对账条件） | **是** | S1, S1b, K1, S2, S3, journal semantics, N1 residual |
| M2 | 把对账移到迁移门之后（旧快照先判门，门关则提前返回） | **是** | S1, S1b, S3, N1 residual |
| M3 | journal 失败后仍删除 journal（记录失败也删） | **是** | S1b |
| M4 | 移除 mutate 后内容哈希比对（直接用回读 revision 推进基线） | **是** | N1 residual |
| M5 | 恢复误导锁文案（`truthfulLockDetail` 直接返回原文） | **是** | text honesty |
| M6 | 恢复旧指纹口径（缺账本条目时伪造 `<route>: []`） | **是** | fingerprint noise |

复位后基线探针 **GREEN**（`BASELINE-AFTER-RESET: GREEN`）。**6/6 全红**，所有 defense 都是承重结构，无冗余装饰。

## 4. 全量回归与测试削弱检查

- `npm run check`：exit 0（隔离 worktree，复位后）。
- `npm test`：exit 0，`tests 55 / pass 55 / fail 0`（pretest tsc 通过）。
- 测试 diff（`git diff --stat`）：
  - `1e6d871`：`+407 / -17`（3 个文件）
  - `0351644`：`+678 / -0`（新增 journal 测试文件）
  - `b04c658`：`+129 / -9`（2 个文件）
- 无测试文件删除、无整条断言静默移除。删除行集中在：
  - `displayName` 从 writer `OWNED_FIELDS` 移出（`O1` 报告 §1 第 6 条有明确设计取舍说明，身份指纹仍保留该字段）；
  - 锁文案更新（`settings-written-unaccounted` 替代 `store-lock-timeout`），原 `Retry the operation` 断言仅从「settings 已写」路径移除，零写入路径的同类断言仍在（本项目探针 text honesty 双向验证）。
- 结论：测试未被削弱；语义变更有如实记录且配套新断言覆盖更强。

## 5. 新问题清单

### N-1（P3 / 低）原始类型损坏的 journal 槽被静默跳过且不清理

- 位置：`src/opencode-go-journal.ts:153-165`（`createFileJournalStore.read`）、`src/remote-catalog.ts:604-609`（`readRaw` 只返回 object 型值）、`src/opencode-go-journal.ts:296-297`（`journal === undefined` → `continue`）。
- 现象：若 `models-store.json` 中某个 `<profile>#...#journal` 槽的值是非对象（字符串/数字，例如历史脏数据或人工写入），`readRaw` 返回 `undefined`，`read()` 返回 `{}`，对账既不发 `journal-unparseable` 警告，也不删除该槽。对象形损坏（缺字段）则正常报 `journal-unparseable` 并清理，两条路径不一致。
- 影响：不会误入账、不阻塞轮次；但脏槽长期残留且无告警，与 55 §8「孤儿 journal 累积」同类。可演进为 `readRawPrimitive`/在 `list` 阶段做类型校验并清理。
- 证据：`probe.mjs` primitive-journal 子场景断言槽残留 1、无 `journal-unparseable`。

### N-2（P3 / 低）`journal-list-failed` 对生产 file store 不可达

- 位置：`src/opencode-go-journal.ts:172-177`（`list` 内部 `catch { return [] }`）与 `src/opencode-go-journal.ts:256-267`（对账处 `journal-list-failed` notice）。
- 现象：`createFileJournalStore.list` 自己吞掉 `listRawKeys` 异常并返回空数组，对账外层 `try/catch` 永不触发。当 `models-store.json` 损坏/不可读时，对账被静默跳过且无任何 notice。
- 影响：fail-safe（不做错误入账），但可观测性缺口：用户/运维看不到「本轮未对账」。建议让 `list` 抛出异常或在 `list` 内部产出 notice。
- 证据：代码路径静态分析（两处 catch），与 N-1 共享同一「file store 吞异常」根因。

## 6. 残余风险（非本轮新增）

1. **journal 内容哈希只覆盖 `models` 数组**（`journal.ts:107-110`，55 §8 已记）：用户仅改 `api/baseURL/apiKeyEnv` 时哈希仍相等，对账会补账本、并由 `onRecord` 按现值重算身份；后续 planner conflict 检测会拦住覆盖，无静默数据丢失，但需人工裁决。
2. **K1 未真 SIGKILL**：仅 seam 模拟；原子性依赖 `writeRaw` 的 tmp+rename。
3. **N1 哈希覆盖整个 `llm-pi-ai user` 对象**（`writer.ts:897-905`）：若宿主 mutate seam 注入 schema 默认值，可能误判为外部编辑而放弃整轮；后果是零追加写入、下轮重规划，不丢数据。
4. **孤儿 journal 无独立定时清扫**（55 §8）：靠对账遇即丢 + migrate 清 profile。
5. **displayName 字段口径**：writer 不再写它，但它仍在 `IDENTITY_FIELDS`；用户改显示名会关闭门，需 `migrate plan/apply` 重新确认（安全设计，53 已评审）。

## 7. 清理状态

- 隔离 worktree `/Users/qingguee/repo/dsh-model-sync-wt-o1verify`：源码 `git checkout -- src/` 复位，`git status` 仅剩未跟踪的 `node_modules` 符号链接；HEAD 仍为 `b04c658`。验证完成后已移除该 worktree。
- scratch：`/Users/qingguee/repo/.scratch-o1-verify/`（探针、日志、临时 store）为本次验证产物，保留供复核。
- 主工作区 `/Users/qingguee/repo/dsh-model-sync`：仅新增本报告；其余无改动（验证全程 `?? research/` 状态未变）。
- 其他 worktree（含 `dsh-model-sync-wt-opencode-go`、`-dlock`、`-dprofile`）：未改动；未 push；未写真实 `~/.dsh`。
