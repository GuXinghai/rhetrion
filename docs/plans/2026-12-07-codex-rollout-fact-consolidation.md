---
title: Codex rollout 事实解析归并实施计划与源码调查
date: 2026-12-07
type: plan
status: completed
---

# Codex rollout 事实解析归并实施计划与源码调查

本文件保留实施前调查、复核与当前验收边界。原调查基于
`dc1c14ca35467a4842a6f13ce9d5041481440dc1` 及 2026-12-07 当前工作树。
工作树已包含另一项额度与本地索引保护改动；本次不改动其代码，也不处理无关未跟踪目录。
本文证明源码结构与指定合成测试基线，不证明运行软件、安装包或远端环境已经采用本方案。
2026-12-08 源码实施及下述验收已完成，测试主机 symlink 资格仍受限。没有替换运行软件，
没有新建 SQL 暂存表或升级 collector 数据库。下文旧版本行号、条件方案及工期是实施前
调查快照，不是当前待办或安装状态。本文保留旧入口分裂的源码证据和状态恢复边界，便于
核对本次 parser provenance；稳定合同已并入上述受维护文档。
2026-12-07 门槛复核：下文已撤回“必须新增两张 SSH 表、collector 必须升级数据库、
全部存储演练完成才能启动核心迁移”的预设。先采用兼容现有状态的最小路径；只有具体差异
证明需要持久恢复或不兼容状态时，才启用相应迁移方案。完整入口归并目标不变。
当前架构与恢复约束见[文档索引](../README.md)、
[系统架构](../reference/system-architecture.md)、
[本地恢复](../runbooks/local-index-recovery.md)和
[timing 来源观察决策](../decisions/2026-11-29-timing-source-observations.md)。

## 2026-12-08 实施结果与验收边界

- 完整 JSON 只由 provider 的 `record-facts.js` 经 `source-facts.js` 解码；共同核心拥有
  source/header/thread 归属、legacy proof、声明状态、生效时间和逐字段归并。省略、清除、
  逆序及等时冲突不再由各入口定义。工具身份在剥除内容后仍保留为归属事实。
- 旧 index extractor 和 export checkpoint 模块成为薄组装，collector 和 timing 接入
  同一核心；SSH Python 仅投影闭合结构及旧身份域，业务声明状态由本地 provider 处理。
  架构依赖检查禁止直接绕过 fact facade、访问 private metadata 或反向依赖投影。
- 本地 parser 为 v25、timing 为 26、扫描 v17、checkpoint scan v0.12。
  Checkpoint state v0.4 原子保存独立 context proof 及 model/tier 时间，旧 workspace tuple
  明确拒绝续读；SQL schema 不变。SSH carry v2 的 18 个闭合字段兼容旧 10/13 字段状态，
  缺时间保留未知。Collector 维持 0.3，以 per-source anchor 检测旧 writer 破坏扩展连续性。
- 未知型号的旧 HMAC 指纹字节保持不变：原始 subject 只在 decoder 私有 WeakMap 中瞬态
  存在，导出注入已有 keyed projector，当场变为安全描述符；普通响应、支持的 compaction、
  legacy 及 checkpoint 续读均不把原始型号写入事实或 SQLite。
- 缺父证明只挂起不能证实的 legacy/tool；自有响应和独立额度持续更新。只有已验证健康父
  才建立可排空恢复队列，按既有 8 源/256 MiB 分批；坏 inline 父不隔离 child 自有回执，
  精确 paginated base 损坏仍硬拒绝。报告另行提示已记录的父证明缺口，不增加全局门。
- 历史区间在 source replacement/range rescan/fact correction 改变 usage 后重新定价，
  不要求先收到新额度。缺速度窗口、未知模型和字段冲突不会清除独立核验的 TTFT/整轮时长。
  Timing pending state 保持 128 KiB 上限，不借被淘汰的其他轮次模型。
- Windows x64、Node v24.22.3，隔离合成入口、续读/取消、字段冲突、静态 fork 恢复及
  独立缺口报告已验证；实际 Python 3.11.15 执行结构投影的 SSH 组合 27/27 通过。
  实际本机 Chrome 渲染显示合成 Astra 8 总轮次、5 速度轮次、8 等待轮次。
- 最终跨入口组合 185 项中 184 通过；唯一失败是主机不能建立 symlink fixture 的 EPERM，
  未到产品断言，不能算该安全门通过。最终 local 307/307、未知型号兼容及相关组合
  156/156、全部非环境失败所在文件及独立 quota oracle 68/68 通过；各组合有重叠，不加总。
- 完整 root 首轮 5030 项：4908 通过、49 失败、73 跳过。五项非环境失败已由上述最终组合
  复验修正：公开 API 清单、扫描版本 pin、未知型号指纹，以及两项来源压缩计数元数据。
  剩余 44 项受 symlink fixture 权限影响（含派生父子失败）；没有放宽权限断言或修改系统设置，
  没有将完整 root 标成通过。没有再次执行约 19 分钟全套；最后变化均由其对应精确组合复验。
- 黄金对照的独立原始 occurrence oracle 证明来源端点周窗 342→353、五小时窗
  6534→6575；只适配具名计数，估计、价格、重置、transition、质量字段继续完整对比。
  冻结 `views.json` 和原 SHA-256 不变。架构、Codex/export/i18n 合同、docs/preflight 均通过。
  这些证据不证明已安装包、真实 SSH I/O、签名或发布资格。

## 目标、范围与验收边界

目标是在结构上只有一个 Codex rollout 事实语义所有者：统一解释来源归属、复制历史、
响应与轮次关联、声明时序和证据缺口；扫描、索引、导出、采集与性能不能再各读 raw 字段推断这些事实。
分叉的本源证据可进入对应投影，父级复制证据不增加本源调用；测量资格仍需独立满足。
完成轮次、已归属轮次、速度样本和 TTFT 样本的数量可以不同，不以某个期望总数倒推资格。

本轮保留独立索引/性能库、既有计算方法、身份密钥与命名域。保留本地全源记账 finalization、
性能有界增量、导出冻结源读取等不同读取策略，不要求一次扫描、合并数据库或改造界面。
SSH 记账继续 receipt-only，SSH 性能继续只接主测量；归并不隐含新增远端 legacy 记账或工具自由采样。
账号、方案、额度窗口和重置准入继续由原所有者负责；来源 owner 不是额度账号资格。

最终验收必须同时满足：

- 生产调用全部接入同一事实核心，旧 raw 解析入口和重复的归属/声明解释分支移除，不能留 fallback。
- 本地与 SSH 对同一合成证据给出一致事实；不同投影的差异由明确的资格原因解释。
- 历史键、数量与既有事实守恒，预期新增/修正逐项列明；重试、取消、重启和重复来源不重复计数。
- 历史回放完成前保留旧发布结果；当前缺源保持旧版本与缺口，来源重新出现后可重试。
- 新架构依赖与公共 API 限制生效；回归测试验证实现，不能代替唯一语义边界。

缺口限制到相关事实、字段、指标或来源，不扩散为全局停止更新。历史覆盖完成、全部账号归属
成立、全部性能指标可测，都不是发布其他已证明新数据的前提。

## 调查所得的实际链路

| 入口 | 当前源码证据 | 实施处置 |
|---|---|---|
| 全量扫描 | [logs.js](../../src/providers/codex/logs.js) → [log-ingestion.js](../../src/providers/codex/log-ingestion.js) → [log-parser.js](../../src/providers/codex/log-parser.js)，response plan 调用在后者 322 行 | 统一事实解释和解析前准入；保留发现、lineage、预算与扫描回调 |
| 索引冷建/追加 | [local-index-worker.js](../../src/local-index-worker.js) 251 行、[local-index-refresh.js](../../src/local-index-refresh.js) 1707/1824 行 → [local-index-extract.js](../../src/local-index-extract.js) 695 行 | extractor 内 raw 语义迁入 provider，writer 继续拥有事务和跨源纠正 |
| 精确历史种子 | [local-index-history.js](../../src/local-index-history.js) 205–276 行 | 精确 base 截止重放使用同一核心；祖先模型时间线也不能继续独立解释声明 |
| 导出 checkpoint | [codex-checkpoint.js](../../src/application/export-sources/codex-checkpoint.js) 213/333/394 行 | 保留冻结源、两阶段读取、重启重建计划与资源台账；改为消费统一事实 |
| 被动采集 | [passive-collector.js](../../src/passive-collector.js) 653/788/1190 行 | 包含 tail seed、fork 前缀、model/tier、legacy counter 独立解释，不能漏掉；保留采集开始边界与账号标记的专有投影 |
| 本地主/补充性能 | [model-performance.js](../../src/application/model-performance.js) → [inference-timing.js](../../src/providers/codex/inference-timing.js) | 拆出 raw 解释；保留速度、TTFT、全轮次时长及工具自由资格计算 |
| SSH 记账 | [ssh-codex-rollout-reader.js](../../src/platform/ssh-codex-rollout-reader.js) 132–260 行 Python → [local-index-ssh-rollouts.js](../../src/local-index-ssh-rollouts.js) 132–199 行 | Python 是第三套业务状态机，必须撤掉其竞争语义，不能仅换本地两套 JS |
| SSH 性能 | 同 reader 262–319/514–545 行 → [inference-timing-store.js](../../src/platform/inference-timing-store.js) 407–443 行 | 改闭合证据传输，删除重建伪 raw 的 timingRecord 适配 |
| 历史 SSH 恢复 | [recover-historical-ssh-quota.mjs](../../scripts/recover-historical-ssh-quota.mjs) 14/35–74 行 | 同步迁移 reader 接口，保留已提交前缀逐响应对账；不把受保护人工恢复直接接成自动升级 |
| runtime 关联键 | [local-index-runtime-model-evidence.js](../../src/local-index-runtime-model-evidence.js) 14–15/50–54 行 | 复用身份编码所有者，保留 runtime evidence 的独立证据等级，不提升上下文为成功响应 |
| 报告工具 | [parser.mjs](../../tools/reports/inference-timing/parser.mjs) | 只是公开工厂转出；确保指向唯一新 pipeline，不为名称别名单独保留 parser 实现 |

被动采集的范围须特别分清：桌面刷新在 `local-companion-refresh.js:1199–1209` 传
skipRolloutIngestion，当前主账本要求 unified receipt；CLI 的 collect-once/collect-foreground
仍启用 collector rollout 解析（`cli.js:1108–1142`）。其输出供 prospective transitions 定价，
不是当前桌面主账本的 fallback。迁移为统一核心的 legacy 兼容投影，保持 record 0.3 的消费口径，
不能开启 modern receipt 进入旧 legacy stream 而重复计数。

### 已确认的行为分歧

1. **本地 fork 被性能整源排除。** `inference-timing.js:532–545` 只允许有 SSH adapter
   绑定的 fork；本地即使写入 `ssh_source_owner:true` 也不能自授资格，这一防伪造负例应保留。
   修复应接入本地可信来源绑定，不能直接删 fork 条件。
2. **扫描器比索引/导出更早排除孤立 fork。** `log-ingestion.js:277–329` 缺父累计快照时
   整源跳过，包括 quota/work；`local-index-extract.js:883–894,1028–1046` 和
   `codex-checkpoint.js:532–549,585–600` 则分别处理现代收据和 legacy 历史。
   因而“共享 response plan”没有消除解析前的分裂。
3. **legacy 复制边界仍有三种推断。** scanner/export 看 currentModel，extractor 看
   turnContextSeenHere；继承模型并不证明本源上下文。不能继续由消费者推断 owner。
4. **标识兼容不一致。** `log-normalization.js:169–175` 支持 id、旧 session_id 回退及
   UUID 小写化；`response-usage.js:63–67` 只绑定原始 id；SSH 两条投影也不一致。
   格式准入与历史 key 字节必须分别规定，不能顺手统一重键。
5. **被动采集也是 raw 旁路。** `passive-collector.js:794–798,1043–1065,1165–1174`
   用 context/model 认定 fork 前缀已结束；1195–1205 行还从超大行前缀正则提取 model。
   新核心只能接受已验证的完整结构；缺口必须显式化，不能把不完整内容提升为声明。

## 建议架构与职责

```mermaid
flowchart TD
  L[本地安全读取器] --> LP[provider 本地闭合结构投影]
  R[SSH 安全读取与远端隐私投影] --> WP[闭合协议验证]
  LP --> F[唯一 Codex 事实状态机]
  WP --> F
  B[adapter 来源绑定与精确 lineage 证据] --> F
  F --> A[记账与导出 finalization]
  F --> T[主测量与工具自由资格]
  F --> C[采集与工作事实投影]
  A --> D[既有持久层与跨来源纠正]
  T --> D
  C --> D
```

物理安全、读取游标、预算和取消仍由 platform/orchestration 负责。闭合字段契约、provider
结构解码与事实状态机属于 `src/providers/codex/`；不创建新根目录或不必要的 workspace package。
所有者内部拆成传输结构、事实状态机、投影三层，禁止投影反向访问 raw 解码器。
对外仍从 `logs.js` 暴露受审工厂；工厂内部组装事实与投影，外部 writer 只接收闭合输出。
具体函数名在第一个实施单元确定，不把草拟 API 当成已有实现。
沿用 application facade 组装 provider 与 platform：apps/local 不能为了传投影程序直接导入
provider，platform 也不能反向导入 provider；新工厂/投影程序由 application 组合后注入。

### 来源绑定

绑定是 adapter 的独立参数，不是记录 payload 中可自报的布尔值。
本地复用 filename grammar 与稳定源快照：`log-sources.js:42–60,754–844,897–918`
已经区分 thread UUID、不可变 rollout UUID、压缩表示并校验 metadata 冲突。
性能来源目前没有完整接入该结果，实施时须传递经过校验的绑定，不能让 timing 再读文件名自判。
标准文件名与 header 一致是可复用的证据路径，不是所有输入都必须具备的统一门槛；已有兼容
格式可用其已验证的来源/header/精确 receipt 关联证明归属。缺父文件、缺速度窗口均不自动否定
独立成立的 own receipt。任何路径都不接受 payload 自报的可信 owner 标记。

保留 expected owner、observed header owner、绑定级别及冲突原因；metadata 缺失、复制或冲突
不得覆盖已绑定 owner。非标准文件名/旧格式继续按明确的兼容准入处理；无足够证明时保持未知，
不能为了接受 fork 扩大信任。新工厂不保留 boundSshSource/ssh_source_owner 组合式业务开关。

### 事实契约的最小信息

| 信息 | 必须保留的区别 |
|---|---|
| 来源及顺序 | 来源代际、完整行逻辑 end offset/ordinal、物理顺序；压缩逻辑游标不等于压缩文件 offset |
| 关联标识 | header/receipt/settings/item 的 thread/turn/response 关联；标记 raw 经本地转换或已投影域，防止二次散列 |
| 声明 | model/tier/effort 的 absent、null、recognized、unrecognized、invalid；声明时刻、所在轮次及证据来源 |
| 使用量 | 六类 counters、字段 presence、response 与 turn 累计量；缺少 cache-write 不能在事实层补成“已观测 0” |
| 生命周期与活动 | start/complete/abort、duration、TTFT、item 起止、工具/用户/未知活动类别，不携带内容 |
| 历史与修复 | copied-header 边界、compaction、精确 checkpoint receipt、resume settings、history_base 截止证据 |
| 缺口 | 损坏、超大、未完成、未知类型、时序回退、来源冲突；保留可验证的顶层类别和影响范围 |
| 额度观察 | 闭合 plan/window/reset/percent 等观察，不在 owner 层赋予账号资格或容量“真值” |

原始 ID 只存在于读取/解码瞬时边界，持久解析状态、协议和普通消费者使用现有派生关联键。
未知任意字符串不外传。tier 等已有闭合合同允许的受限分类值需保留兼容，不能一概压成 other
导致 verification proof 改变。需要比较的未知 model 可使用受限分类加瞬时等值关联，不能保留正文。

`inference-timing.js:505–530,559–586` 表明未知/超大活动会影响不同测量。
规范化器若只输出有效 receipt、静默丢掉其余行，会错误提升资格；应输出 content-free gap/activity
事实。`work-lifecycle.js` 不得消费已被速度资格筛过的轮次。

### 唯一事实不意味着唯一最终 model 或资格

核心统一提供声明、归属与关联证据，按证据时点和范围区分：响应请求 model、任务起点 model、
经严格 checkpoint 恢复的历史 model。不能把这些压成一个后来覆盖前面的 model 字段。
记账可在 source-finalization 证明条件下修复响应模型；性能仍需起点、连续性和时窗证明。
absent 保留先前显式设置、null 清空、invalid 使关联不成立等 provider 语义只能定义一次。
价格选择、速度/TTFT资格、采集时间窗和额度账号准入属于不同投影。

### 已证实应放宽的性能门槛

`inference-timing.js:740–743` 的 forkOwned 条件包含 `covered>0`，失败直接丢整轮。
这把速度窗口要求错误扩展到其他指标。合成内存探针保持同一 owner、model、start/complete、
相等 receipt totals 与 TTFT，仅删除 item window：普通来源仍产出一轮、TTFT=100ms、
turn_duration=1000ms、速度为空；已绑定 fork 却产出零轮。加入 window 后 fork 又产出一轮。
本次只运行现有公开 parser，没有修改实现；这是实施必须修正的已证实差异。

| 输出 | 独立资格；不额外要求 |
|---|---|
| 本源完成事实 | 有可证明的 owner、逻辑 turn 与完成记录；不要求速度窗口。模型缺证时不能计入某个已知模型 |
| 全轮次时长 | 自身 start/complete 时序与归属成立；不要求模型响应速度窗口 |
| TTFT | 显式 TTFT、对应 turn 与所需起止界限成立；不要求每个 response 都有速度窗口 |
| 响应速度 | 对应 tokens 和响应时间窗口得到证明；局部窗口与整轮完整覆盖继续按原有方法区分 |
| 模式归属 | 自己的时点/声明证据成立；unknown 留在 unknown，不丢掉独立已知的 token/完成事实 |
| 额度归属 | 原有账号/plan/window/reset 准入成立；缺证不参与该额度计算，保留独立用量 |

不以某个指标缺证否定所有事实；身份冲突、数量冲突和无法证明的复制历史仍需拒绝对应结果。

## 关键兼容与恢复设计

### 记账不能直接改成小状态流式发布

`response-usage.js:39–45` 最多 100,000 responses/250,000 records；72–83、226–326 行
在 finish 处理晚到 checkpoint 修复、modern/legacy 重叠和未知累计前缀。
`local-index-extract.js:721–723` 禁止现代源从非零 offset 直接追加；
`local-index-refresh.js:858–869` 因此整源重放；`codex-checkpoint.js:394–407` 在重启时
重建冻结前缀的 plan 并登记资源。第一轮保留这一 source-finalization 合同，不引入流式撤回账本。
共享核心可被不同读取会话实例使用，不要求各消费者共享一个运行中的对象或保存全源事实。

孤立 fork 统一规则建议：已绑定 own 的现代精确 receipt 按响应证据准入；foreign 不收费；
legacy 缺父级/精确边界证明时留缺口；quota/work 根据各自事实证明范围处理。
移除 scanner 的 blanket skip 时必须同时保留 activeTaskRolloutsAtEnd 的保守忙碌判断，
不能将未证明活动解释为空闲。此项是显式行为修复，不计入“纯等价搬迁”。

### 身份字节保持不变

| 既有身份 | 兼容要求 |
|---|---|
| usage response | `codex-response-usage/v1\0` + 原始 `[thread,response]` JSON；scanner/index 为 SHA256，export 为其 secret 下 HMAC |
| durable index | 在既有 response key 外使用 `unified-index-response` device-local 派生；runtime/SSH 必须保持关联 |
| SSH thread/turn | `codex-ssh-thread/v1\0` / `codex-ssh-turn/v1\0`；thread UUID 小写化，turn 不作同样转换 |
| timing | `inference-timing.js:25–37,283–284` 的投影后 keyed digest；METHOD3 仍共用 METHOD2 命名域和主库 correlationKey |
| 旧 timing alias | 只有源证据证明才关联 pre-v23 key；复用 `inference-timing-store.js:714–726`，不能以时间或指标猜关联 |
| local-only ID | 本地不可 SSH 投影的历史标识保持原身份；不能因新 wire grammar 丢弃或重新编码全部历史 |

来源身份、会话身份、响应身份和时间顺序不能合并。事实工厂内部注入现有 identity profile；
导出 secret 不发给 SSH。SSH 当前不属于 checkpoint 导出输入，归并不扩大该来源范围。

`extractRolloutWorkContexts`（extract:1252–1328）还解析 cwd 和 quota-only 状态。
cwd 的现有本地元数据入口可以保留，不必为了归并用量改造所有 metadata 扫描器；
其中 quota-only/usage 资格判定复用统一事实，不再各写一遍。cwd 仍只走现有 owner-only 通道，
不加入公共事实包、SSH 协议、报表或诊断。parent model fallback 只用于已准入的 legacy 事件，
现代 receipt 不可借祖先最终 model 获得归属。

### 性能回放：复用已存在机制

当前主/补 schema 14/15、parser 25、状态上限 128KiB。实现新事实状态后增加 parser provenance，
不以此为由改物理 schema。旧 blocked 来源在升级时不会被终态快捷分支跳过（store:359）。
有界重放写 `parser_replay_turn`，完成稳定 EOF 后在同一事务替换受影响来源、刷新 projection、
保存 cursor/state/provenance，并更新 revision fence（store:700–826）。
缺源、取消、解码失败保留旧结果；来源重新出现从 pending 重试（worker:82–96）。
普通 append 的 telemetry_revision 与投影 revision 不可混用；controller:37–44,147–168
依赖 revision 使缓存失效。新事实状态与投影状态必须一同提交，不能一边升级一边沿用另一边游标。

### 记账回放：明确受影响 cohort

本地 response recovery 当前版本 2，`local-index-store.js:970–978` 只枚举特定 unknown/foreign
诊断；refresh:809–852 每批最多 8 源/256MiB。纯等价搬迁不触发无意义全史重扫；
行为修复需要用实际旧排除原因枚举 cohort，不能只把常量 2 改 3。
全局 parser stamp、局部 response recovery、扫描/导出兼容版本各有含义，分别更新。
若事实 state 结构变化，旧 carry 不得直接续接；先以旧 committed 边界重建新 state。
没有可靠旧诊断可完整枚举受影响来源时，采用旧语义版本的有界全候选回放，不能以“没有诊断”
认定无需修复；不可用来源继续保留真实旧 provenance。先明确影响，再选局部或全版本调度。
`codex-source-plan.js:131–139` 仍拒绝不支持的分页 continuation，不借归并扩大 admission。

### SSH 协议和历史重放是新增实施单元

reader 当前没有显式 wire/projection version；Python 根据 carry 继承 model/tier/owner，且在
244–245 行提前丢 foreign receipt。timing 投影又丢 settings.model、完整 counters、checkpoint
恢复信息，并把坏事件伪装为 at=0 的 compaction。新 wire 必须传足够的闭合观察，不能重建 raw。

远端只保留安全读取、结构/标量验证、隐私字段剥离及既有身份 digest，不保留归属/继承业务状态机。
response key 继续在远端按既有原始 pair 生成，thread/turn 关联另用既有投影域；接收端接受的是
明确编码的键，不能从两个已经散列的 ID 重算 pair key，也不能要求传 raw ID。
字段白名单、声明分类、枚举/版本由 provider 的一个规范定义；不预先建设通用协议 DSL 或代码生成系统。
若共享字段表足够，直接复用；出现必须维护的双语言重复映射时，再用小型生成器产出必要映射。
Python 保留结构/隐私处理，业务状态规则只在 JS 定义。平台模块执行注入的
受审投影程序，不能反向 import provider 私有实现，避免违反已有依赖方向。

`local-index-ssh-rollouts.js:10,74–104,228–240` 只有 WORK_VERSION 回填；静态来源返回 unchanged，
新语义不会自动生效。新增 fact/projection version 与有界语义重放；旧 carry 不直接盖新版本。
语义重放与物理 replacement 分开，不能生成新来源代际叠加历史冒充升级。
重放到旧 committed 前缀时核对 response/event key、offset、时间、presence 与 tokens；
差异按明确修复规则处理，未知变化拒绝发布；取消/断线保留旧发布视图。
现有 TEMP candidate 不是可直接复用的通用恢复：store:1408、1630–1657 限制 quota/lineage，
且只做等价比较，不是跨重启的 durable staging。源码中不存在可直接调用的 reconcileSourceUsage API。

最小路径先区分三种情况，不预设新增两张表：

| 实际需要 | 首选方式 |
|---|---|
| 等价提取，已有 carry 足以表达同样状态 | 统一核心直接读写兼容状态，保留 existing cursor/事务；不引入新 SQL 表或重发旧事实 |
| 新状态需要重建，但旧发布事实不改 | 捕获 committed 前缀，流式重放/对账；优先复用 source checkpoint 保存有界恢复进度，不暂存全部事实 |
| 已证明要跨批次纠正旧发布事实 | 仅为受影响来源增加 durable control/stage 与原子纠正接口，先证明现有机制确实不足 |

等价性不能靠断言假定：用旧/新公共入口差分验证身份、数量、model/tier/关联与续读状态。
存在影响正确性的差异时列为明确修复，不能为了省流程保留错误语义或永久保留旧 parser。
是否兼容旧 writer 必须单独核对；新增 JSON 状态不等于无需版本保护。

需要重建时先固定旧 committed 前缀，避免持续 append 导致永远追不到 EOF；批次沿用现有预算。
新状态随 checkpoint 原子提交，缺证来源保留旧 provenance/partial，其他来源和新发现来源继续更新。
超出已有前缀/压缩预算时报告该来源缺口，不扩成全局阻塞。

只有第三种情况才启用原调查提出的两表方案：control 保存版本/捕获前缀/进度，stage 仅存闭合
派生事实。EOF 复验后，按 writer 的退 cursor、撤回派生、显式处理 ssh_quota_receipt、
重写事实、恢复可证明 response_work_context、推进 cursor 与记录 impact 的顺序原子发布。
现有 writeUsageEvent 的 duplicate/DO NOTHING 不等于纠错接口。数量冲突继续拒绝；
撤回 canonical 而替代 copy 未保留时，需要相关来源重放，不能凭空恢复。

实际启用不兼容状态/新表时，才确定前向 schema 及所有 feature 谓词、结构/immutable admission、
旧 reader 拒绝和迁移测试。不提前预留 18/19，也不以“所有状态都统一版本”为理由升级整库。

### collector 优先兼容现有 checkpoint

当前 checkpoint/record 均为 0.3。仅把解释逻辑迁入统一核心不自动要求 checkpoint 0.4 或
collector user_version=2。先检查原有 currentModel/tierState/previousTotals/边界字段能否通过
无业务推断的状态映射直接复用；必要时在原 committed 边界重建缺证字段。
默认保持原 records、checkpoint 外形、数据库和同库缓存合同，不新增通用 collector 迁移项目。
状态适配器只能转换结构，不能重新实现归属、声明或复制政策。

只有新状态确实无法安全表示、旧 writer 会误写时，才增加版本化 checkpoint 和存储准入；
只加 factVersion 字段不能解决旧 writer 忽略新状态的问题。启用该条件分支时，必须保持
accounting cache、baseline、设置、记录、身份和采集开始时刻内容不变。

这个拒绝只挡新连接的业务读写：现有 openDatabase:555–562 先 configure 再 validate；
pooled session:1538–1567 只在 open 校验，已打开旧连接可继续 commit。
因此，确需物理版本升级时采用明确冷切换：旧 writer/foreground collector 完全退出、
复用既有排他与受保护副本流程后切换已授权目标；不另建一套并行迁移/审批框架。
不能只把 DDL 放进事务或在 prepareLocalCollectorState 内顺手升级；现有 prepare 早于
collector instance lock（passive:1786–1787），需明确调整迁移/实例锁顺序及失败释放。
新 reader 在修改 journal/configure 前做版本/结构预检，增加未知新版拒绝与已打开旧 writer 的并发演练。

仅当启用新存储版本时，同步检查保护工具准入：
[profile-sqlite-backup.mjs](../../scripts/lib/profile-sqlite-backup.mjs) 24–25 行与
[usage-bundle-freeze.mjs](../../scripts/lib/usage-bundle-freeze.mjs) 28–29 行固定 collector v1，
需明确支持 successor 的完整闭合结构；
[desktop-calculation-migration.mjs](../../scripts/lib/desktop-calculation-migration.mjs) 94–104 行
是 v1/三表专用检查，应保留明确旧版范围，不能通过更新共享常量隐式扩大历史迁移准入。

旧 cursor 以原 committed offset 为边界，读取受限、稳定的结构前缀恢复新 state，不重发旧 records；
无法重建的字段为 unknown，不从 currentModel 推断 ownTurnContextSeen，不重新从 0 计费。
允许后续完整事实建立新锚点，锚点不表示累计已用或已有费用归零。
尾部 prelude 只能作有明确范围的已观测声明/基线，不能补造前缀归属证明。
新 fact state、records 与 checkpoint 进入原有同一事务（local-collector-state:1450–1456,1560–1567），
保留 ack 丢失重试、取消、截断重置和 FULL 批次耐久性。

跨来源冲突继续由持久层处理：index store:1831–1888、timing store:637–697。
单文件解析器无法撤回先前批次发布的数据。补充性能不能增加主轮次，也不能靠多数、最大值或主来源优先消解冲突。

## 实施顺序与每步交付

| 单元 | 交付与完成条件 | 依赖 |
|---|---|---|
| 1. 最小契约与一条贯穿样例 | 固定来源、身份、声明和 gap 合同；用现有状态跑通同一合成 fork，明确真正需要改的持久语义 | 本调查 |
| 2. 核心与本地/性能迁移 | 单一核心接 scanner、extractor/history、checkpoint、collector、主/补性能；修正按指标准入，沿用旧 key/已有性能回放 | 1；可逐消费者集成 |
| 3. SSH 结构投影与接入 | 删除 Python 业务状态和伪 raw；先验证兼容 carry/等价输出，需要重建再加有界 replay，确需纠正才加 stage | 1；与 2 独立推进 |
| 4. 退役与整体验收 | 清除所有绕过核心的实现，收紧架构与公共 API，覆盖实际变化的恢复/来源路径，最后验证目标候选 | 2、3 |

可以分小提交，但中间双实现只能是未交付迁移态；不能把 dual-path fallback 当作完成。
本轮不借重构修改价格、额度公式、账号资格或所有显示规则。

### 防止再次分裂的结构约束

当前 `check-architecture-boundaries.mjs:439–478` 把整个 Codex provider 视作一个 owner，
只限制外部私有 import；它不能阻止 provider 内再长一套 parser。
实施时在同一个机械权威里补充具体的 raw 解码/事实核心/投影依赖区，且不得新增 baseline 逃逸：

- raw 解码只能由事实 pipeline 装配；记账/性能/collector projection 只接受闭合事实和版本化状态。
- 移除 logs.js 中可绕过唯一核心的旧 raw 工厂和独立 owner/fork 推断入口；
  公共名称可直接委托唯一新 pipeline，纯名称别名不必为了改名制造额外迁移，不能藏旧解析分支。
- 外部 extractor、checkpoint、collector 只保留 I/O/事务/输出映射；provider raw 字段解读迁入唯一边界。
- Python 无独立业务 carry；结构投影使用单一字段合同，只有采用生成器时才增加相应生成检查。
- 旧模块若整个退休，登记 retired paths；若保留作纯投影则移除 raw 接口，不能假装同名文件必须全部删除。
- 同步迁移受影响工具、测试 helper、public export 精确集合和 API 文档；保留别名不增加独立政策。

依赖检查能约束入口和数据可达性；它不是自动证明任意新手写代码没有重复语义的定理。
设计的保证来自消费者拿不到 raw、唯一规范生产事实、既有入口确实退役；回归用于确认事实解释正确。

## 验证计划与已执行基线

2026-12-07，Windows x64、Node v24.22.3，通过隔离 runner 执行：

- 第一组 11 文件，158 项通过：provider public boundary、response usage/model recovery、ledger parity、
  performance parser、timing store、SSH receiver/overlap、tool-free、compressed recovery、local retention。
- 第二组 8 文件，171 项通过：checkpoint equivalence/state、paginated ancestry/reset、history cutoff cache、
  rollout hardening、interleaved streams、runtime model evidence。
- 第三组 4 文件，111 项通过、1 项按已有 Windows 条件跳过：passive collector、prospective transitions、
  parent model fallback、collector state；跳过的是 killed-writer hot-journal 用例，不算恢复验证通过。
- SSH 专项 6 文件 17 项通过，部分与前两组重叠，不能加总为独立覆盖数量。

前三组不重复，共 23 文件、440 项通过、1 项跳过。此次文档检查、preflight 和现有架构检查通过；
后者只证明当前依赖规则无违规，不证明计划中的新增边界已经实现。

沙箱内部分 native fixture 因 ACCESS_DENIED/保护目录 acquisition 失败；同一隔离合成测试在
原生 Windows 权限上下文复跑通过。未放宽 ACL 断言，未读真实会话或刷新真实账号。
这些基线仍包含“本地 fork 排除”的旧预期，不能据此声称问题已经修复。

实施新增验证须经过真实生产入口，不仅测新 helper：

1. 同一孤立 fork：copied API header、foreign legacy、own receipts、晚到 context/settings/checkpoint；
   经 scanner、index 冷建/追加、export 重启、collector、实际 SSH 结构投影、性能，逐项解释资格。
2. 不同批次切点/完成次序、同时间异物理顺序、重复/冲突 response、缺字段/null/无效声明、
   compaction、损坏/超大/尾行未完成；读取内容中伪造类型不能创建事实。
3. 旧本地 blocked fork → 新 parser staging → 取消/重启/EOF，旧结果不中断、稳定身份不重复。
4. SSH 旧 cursor/carry + 静态文件语义升级、逐页中断、断线/重连、并发 append、真实物理替换，
   确认语义 replay 不冒充 replacement、不发布半完成版本。
5. source-finalization 在晚到修复下与旧记账相等；历史 key/verification proof、cache-write presence、
   导出 HMAC 和跨源冲突守恒；变化仅限预先列出的行为修复。
6. 有界资源、取消、隐私白名单和状态大小；大文件不得因共享事实而保存 raw 事件队列或使用无界内存；
   持久 stage 只保存受限、闭合的待发布派生事实。

目前 SSH 测试使用伪 spawn 预造 page，未实际执行 embedded Python。SSH 改动必须增加真实结构投影
的合成端到端验证；Python 纯投影与 POSIX 远端文件安全验证是不同门。Windows 主机不能假装
拥有 os.getuid/O_NOFOLLOW 的远端执行环境；真实远端 I/O 资格需要明确测试环境，不能访问真实历史代替。
本次未确认可用的 Python 解释器，仅发现 Windows 应用别名；该环境限制 SSH 改动的验收，
不阻止本地核心开发和验证。原有 POSIX 读取安全机制若未变，不要求重新建设远端测试平台；
执行实际投影程序的纯结构测试加既有接收/续读测试即可覆盖相应改动，改变远端 I/O 安全机制
才扩展其环境资格。未执行的层次如实报告，不能静默 skip 后声称 SSH 全链路已验证。

验证按变化选择：迭代时运行直接受影响文件；集成时运行一次相关跨入口/恢复组合和
`pnpm run architecture:check`，涉及文档再运行 docs/preflight；涉及 provider 合同才运行
`pnpm run codex:contract:check`，按最终影响运行 root/local gate。无需每个小步反复重跑全部基线。
归属、重试/取消、身份冲突、损坏行和缺证等关键负例保留；不要求每个排列经过每种消费者，
用核心语义测试加各真实入口的接线/持久合同测试分工覆盖。
Windows 候选构建与实际渲染留到交付验证，另需精确 Node 26.2.0 和 GUI 上下文；
源码绿灯不等于安装版本、签名、更新或发布资格。

## 必需约束、条件流程与工期

真正的前置条件只有：共享事实能表达当前消费者需要的证据，现有身份/输出在一条代表性贯穿
样例中守恒，并明确状态能否兼容。来源归属、隐私白名单、重复不计数、原子 checkpoint、
未知不补零、旧发布结果保全及唯一语义核心是约束，不能通过减流程取消。

以下流程按触发条件启用，不再互相组成全局前置链：

| 原门槛 | 复核后的安排 |
|---|---|
| 必须新增 SSH 两张表及泛化纠正接口 | 先兼容 carry/流式核对；确有跨批次旧事实纠正才增加持久 stage |
| collector 必须升 checkpoint 0.4、整库 v2 | 先复用既有状态合同；证明不可兼容才升版本并联动保护工具 |
| 所有库必须冷切换 | 只有不兼容存储迁移需要该门；兼容代码替换走正常单写者/停止重启流程 |
| 先完成全部存储/远端环境才能写核心 | 本地和 SSH 独立推进；各自验收对应状态与环境，最终汇合后才称归并完成 |
| 必须建设双语言生成系统 | 先最小闭合字段合同；确有维护重复时使用必要的小生成器 |
| 必须清除全部旧公共名字 | 清除重复实现与可绕过入口；直接委托唯一 pipeline 的别名可保持契约 |
| 全量历史/全部指标齐全才能更新 | 已证明的新事实持续更新，缺口限制在对应字段、指标或来源 |
| 每步都跑跨入口全矩阵、候选资格 | 迭代跑 owning tests，集成跑相关组合，候选与渲染在交付前验证一次 |

先前 **9–14 人日**包含尚未证明必要的两套存储升级，不应作为必然成本。
兼容现有状态、完成全部入口归并与针对性验证的路径暂估 **6–10 人日**；只有实际证明需要
新增持久纠正/不兼容迁移时另加约 **1–3 人日**，按影响复估，不预先锁定文件数量。
这是条件估算，首条贯穿样例和旧/新 state 对照后再收窄；不能因想维持较短估算掩盖真实迁移需要。
完整入口迁移、SSH 业务状态机退役和架构约束仍属于完成条件，不能以简化流程为由永久留双链。

实施完成后将稳定合同并入架构/协议/恢复等受维护文档，删除本计划或只保留有明确恢复价值的证据。
