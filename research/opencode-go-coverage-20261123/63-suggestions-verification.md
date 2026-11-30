# 63 — 685fab4 五条 oldfox 建议独立收口验证

日期：2026-11-23
角色：独立验证方（只验证，不采信实现方自述）
对象：commit `685fab4`（父 `7a2aa90`），隔离 worktree `/Users/qingguee/repo/dsh-model-sync-wt-sugverify`（detached）
方法：隔离 worktree + 自写独立断言脚本（`/Users/qingguee/repo/.scratch-sug-verify/verify.mjs`，13 条断言）+ 6 组定点回退变异 + 全量回归。主树与其他 worktree 只读（本报告为唯一写入）；未 push；未写真实 `~/.dsh`。

## 0. 结论

**5/5 建议全部 PASS；6/6 变异全部变红、恢复后全绿；无回归。** 实现方 62 号报告的结论成立。

| 建议 | 结论 | 独立证据 |
|---|---|---|
| 1 no-change 非锁账本失败计入失败 | **PASS** | V1a/V1b/V1c；M1/M1b 红 |
| 2 descriptor 不可用独立 code | **PASS** | V2a/V2b；M2 红 |
| 3 writer 异常独立 reason + 无退避 | **PASS** | V3a/V3b；M3 红 |
| 4 journal entry 形状校验 | **PASS** | V4a/b/c/d；M4 红 |
| 5 确定性（locale-proof）排序 | **PASS** | V5a/V5b；M5 红 |

## 1. 验证环境（重要偏差披露）

按任务要求最初把 worktree 的 `node_modules` 符号链接指向主工作区。但主工作区 `node_modules/@deepseek-ai/*` 全是断链（346 个），指向已删除的 `/private/tmp/dsh-wave2-work/closure-rc2`，导致 `npm run check` / `npm test` 因 TS2307/TS7006 直接失败（报告 61 §6.11 已披露此环境问题）。这与本提交无关——提交未改任何 import（`git diff 7a2aa90..685fab4 -- src/index.ts` 无 import 变更），错误全部集中在 index.ts 对缺失模块的引用。

为独立复现实现方环境，在**隔离 worktree 内**把 `node_modules` 改为混合目录：`typescript`/`.bin`/`.pnpm`/`@types` 仍链主工作区，`@deepseek-ai` 链完好副本 `/Users/qingguee/repo/.tmp/dsh-type-closure-rc2/node_modules/@deepseek-ai`。**主工作区 node_modules 未改动**。此后 `npm run check` 退出 0、`npm test` 56/56。

## 2. 逐条验证（自写断言，非实现方测试）

独立脚本 13 条断言：`13 passed, 0 failed`。测试文件均为内存 seam，无网络/真实 `~/.dsh`/定时器。

### 建议 1 — no-change 非锁账本失败
- V1a：构造 settings 已是目标态的 no-change plan，注入账本 `write` 抛普通错误。断言 `settings.mutations.length===0`（真实零写路径）、`failedRoutes===[{route:'opencode-go',reason:'ledger-write-failed'}]`、route `status='no-change'` 且带同 reason、report 中 `ledger-write-failed` 的 `level==='error'`、文案不含 `written but` 且含 `no settings writes were made`、round 文本 `no-change (ledger-write-failed)`、无 `added` 行误广告。**PASS**
- V1b（锁对照）：注入 `StoreLockTimeoutError`。断言 failedRoutes 仅 `store-lock-timeout`、无 `ledger-write-failed`、锁路径与 `Retry the operation` 文案保留。**PASS（锁语义不变）**
- V1c（全链路）：用 source 解析器产出 entry，构造 round 级 no-change + 账本写失败，断言 `ok===false`、`reason==='write-failed'`（命令 surface 据此映射 `kind:'error'`，index.ts:1379-1400）。**PASS**
- 证据位置：`src/opencode-go-writer.ts:834-843`（主路径）、`:976-985`（conflict-retry 同分支）、`:1087-1091`（notClaimed 补 failedRoutes）、`:1135-1140`（文案/level）。

### 建议 2 — descriptor 不可用独立 code
- V2a：settings `describe()` 返回空、seeded journal。断言 notices code **恰为** `['journal-descriptor-unavailable']`、不含 `journal-list-failed`、文案含 `descriptor unavailable`/`journals kept`/`no list error`、journal 仍在 store。**PASS**
- V2b（双向可区分）：journalStore.list 抛错。断言 notices code **恰为** `['journal-list-failed']`、不含新 code。两码在两种条件下互斥。**PASS**
- 证据位置：`src/opencode-go-journal.ts:281-284`（联合类型）、`:356-360`（分支）；保持「全保留、不猜测、零写」。

### 建议 3 — writer 异常独立 reason 与退避
- V3a：在 fetch 后第二次 `describe()` 处抛错，使异常落在 `writeGoPlan` 内。断言 `ok===false`、`reason==='writer-error'`、`!== 'source-failed'`、文本含 `writer error` 与底层错误、零 settings mutate。**PASS**
- V3b（退避行为）：用 `GoScheduler` + 假 timer 驱动。writer-error outcome → `failureStreak===0`、下一定时器按正常 interval（60min）；source-failed 控制组 → `failureStreak===1`、走 backoff（60s）。**PASS**
- 机器字段一致性由 `src/opencode-go-sync.ts:105-109/:451-459` 与 `src/index.ts:1383` 保证；退避门在 `src/opencode-go-scheduler.ts:143-146`（仅 `source-failed` 或 `failureKind!==undefined`）与 `src/index.ts:1042`（仅 source-failed 附 failureKind）。writer-error 两者都不命中。

### 建议 4 — journal entry 形状校验
- V4a：合法 `GoOwnershipEntry` 及全部可选字段类型正确者被接受。**PASS**
- V4b：缺 managed、managed 为数组/字符串、hash 数字/缺失、空 id、routeFields 非 record、preManagedSnapshot 非数组/元素缺 id、preManagedSection 类型错、appliedAddedIds 非数组/元素非串、missing 非 record/非有限数/NaN、unset 带坏 entry——全部 `journal has invalid ledger entry`。**PASS**
- V4c（10 万边界）：`appliedAddedIds` 长度 100000 **接受**、100001 **拒绝**（阈值为 `>`）。**PASS**
- V4d（双 journal）：seeded 一个坏 entry journal + 一个合法 sibling journal。断言坏 journal 被 discarded、`journal-unparseable` 告警、账本零写、槽清理；合法 sibling **仍正常 reconcile 入账**、onRecord 仅记录合法路由。**PASS（不阻塞其它对账）**
- 实现按真实 `GoOwnershipEntry`（`src/opencode-go-planner.ts:147-177`）字段设计：`managed` + 5 个可选字段全覆盖（已逐一核对，无遗漏字段）。证据：`src/opencode-go-journal.ts:138/:148-180/:207-212`。

### 建议 5 — 确定性排序
- V5a：`'Zed'<'alpha'` 的 code-unit 序与 localeCompare 相反；断言 hash 等于独立计算的 SHA-256 参考值且数组顺序无关。**PASS**
- V5b：子进程分别设 `LANG/LC_ALL = C / en_US.UTF-8 / tr_TR.UTF-8` 计算 `['I','i']` 的 hash，三者与父进程完全一致。**PASS**
- 证据：`src/opencode-go-journal.ts:114-120`（`<`/`>` 取代 `localeCompare`）。

## 3. 变异矩阵（逐条定点回退 → 我的用例必须 FAIL）

每个变异只改一处源码，`npm run build` 后跑同一份独立脚本，再 `git checkout -- src/` 恢复 + rebuild 复跑。

| 变异 | 回退内容 | 变异后（应红） | 恢复后 |
|---|---|---|---|
| M1 | no-change 失败不计 failedRoutes | V1a **FAIL**、V1c **FAIL**（V1b 锁对照仍 PASS）— 11/13 | 13/13 |
| M1b | 恢复 `written but` + warn 文案 | V1a **FAIL**（文案/level 断言承重，V1b/V1c 仍 PASS）— 12/13 | 13/13 |
| M2 | descriptor 分支借回 `journal-list-failed` | V2a **FAIL** — 12/13 | 13/13 |
| M3 | writer 异常改回 `source-failed` | V3a **FAIL** — 12/13 | 13/13 |
| M4 | 去掉 entry 校验（`as unknown as`） | V4b/V4c/V4d **FAIL**（V4a 合法对照仍 PASS）— 10/13 | 13/13 |
| M5 | 恢复 `localeCompare` | V5a/V5b **FAIL**（tr_TR 子进程断言确实承重）— 11/13 | 13/13 |

**6/6 变异全部命中预期红色，恢复后 6/6 全绿。** 每个变异只打掉目标断言集，对照断言保持绿色，证明用例有判别力而非整体失效。

## 4. 回归

- `npm run check` 退出 **0**。
- `npm test`：**tests 56 / pass 56 / fail 0 / skipped 0**（含 pretest tsc）。
- 测试无削弱：`git diff 7a2aa90..685fab4 -- test/` numstat 为 `104/0`、`46/0`、`57/0`，**删除行 0**，仅追加新用例。
- 点名语义逐条在测试中仍 PASS：S1/S1b/S2/S3、K1、C2 对账（key/hash/parse/file store）、B4（含 lock 与 fetch-window 双失败区分）、N2/N4 锁、迁移门（V24/drifted/applying/gate）、N1 窗口①②、journal write fail-closed、stale/orphan/N-1/N-2 对账。

## 5. 新问题（文件:行号）

1. **环境依赖脆断（非本提交引入）**：主工作区 `node_modules/@deepseek-ai/*` 346 个断链 → 按任务原样符号链接时 check/test 无法运行（详见 §1）。属于发布说明既有项（报告 61 §6.11），但本验证中确实触发，需 CI/发布环境保证依赖可解析。
2. **M1b 暴露的文案耦合**：`src/opencode-go-writer.ts:1140` 的 `level:'error'` 与 `no settings writes were made` 文案是建议 1 成立的关键组成，M1b 单删即让 V1a 变红。这是承重点而非缺陷，记录在案以防未来误改。

未发现新的逻辑缺陷：校验器覆盖了 `GoOwnershipEntry` 全部字段；unset journal 携带的 entry 也走校验，但生产者均构造合法 entry，且不合格时保守丢弃（方向安全）。

## 6. 残余风险

1. **新机器字段需纳入自动化白名单**：`journal-descriptor-unavailable`（journal.ts:284/359）、`writer-error`（sync.ts:109/457）。旧消费者若按白名单统计会漏计（不会误判为其他失败）。
2. **no-change 账本失败现在令轮 `kind:'error'`**：数据方向仍安全、下轮自愈，但运维会看到一次真实错误——这是纠正原「偏乐观」的预期结果。
3. **writer 异常与 write-failed 分为两个 reason**：按 reason 聚合需分别统计；两者都映射命令 `kind:'error'`，都不触发退避。
4. **entry 校验上限 100000**（journal.ts:138）：保守防御阈值，正常账本远小于此。
5. **hash 算法切换的跨版本边界**（journal.ts:119）：若旧版在大小写混排 id 的路由上留下 journal，升级后首轮可能因 hash 规则变化判 `journal-stale` 丢弃——方向安全（保留用户值、下轮重规划），典型小写 id 不受影响。
6. **崩溃窗口边界不变**：K1 等仍为 seam 模拟 + tmp+rename 原子性论证，未做真实 SIGKILL；本次未触及。

## 7. 清理状态

验证使用的隔离 worktree `/Users/qingguee/repo/dsh-model-sync-wt-sugverify` 将在最终回复前移除；scratch（`/Users/qingguee/repo/.scratch-sug-verify/`，含独立脚本与日志）位于仓库外。主工作区仅本报告被写入；其他 worktree 与主树源码/测试零改动；未 push。
