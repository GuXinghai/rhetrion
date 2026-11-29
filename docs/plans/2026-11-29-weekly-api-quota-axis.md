---
title: 周等值 API 额度横轴实施计划
date: 2026-11-29
type: plan
status: implemented-source
---

# 范围与核对结果

用户已通过交互预览。本计划以 `5b5ba391ceb1950193edfef041145afe25051200`
的源码调查为起点。已接通额度横轴和派生缓存重建，运行证据以实际测试及本机构建核对为准。
已通过的预览只定义交互与样式，示例数据及其算法不作为产品实现。

变更仅涉及额度页的周等值 API 图及其派生报告。沿用现有索引事实、去重、定价、
套餐选择、时间视图和平滑算法。实施不需要 SQLite 迁移、新 HTTP 路由或全量重扫源日志。
按用户后续确认，采用现有普通刷新对过期派生缓存的一次性重建路径。

# 已核对的依赖链

| 环节 | 现有入口与实施前要处理的接缝 |
|---|---|
| 额度事实 | [local-index-calibration.js](../../src/local-index-calibration.js) 从已提交、已接纳的 `quota_occurrence` 读取额度观测，保留同值段首尾。[accounting-calibration.js](../../src/accounting-calibration.js) 的紧凑投影已经含有观测点、重置计划和使用百分比。现有周额度投影没有逐观测的账户范围证明，继续使用已批准的归属限制。 |
| 区间计算 | [weekly-api-intervals.js](../../src/weekly-api-intervals.js) 在额度锚点上直接看到前后读数，但报告只输出差值。内部 `resets` 表用于 SSH 归属校验，单个重置时间不足以标识同一计划截止点内重复出现的周期。`segment` 还会被缺价、归属或定价变化切断，只供平滑使用。 |
| 计算入口 | [replay-safe-accounting-cache.js](../../src/replay-safe-accounting-cache.js) 全量会计构建、[local-index-calibration.js](../../src/local-index-calibration.js) 独立校准层和 [local-index-accounting-cache.js](../../src/local-index-accounting-cache.js) 的 `projectLocalIndexWeeklyApiIntervals` 都调用同一个构建器。前两处在转移和释放额度语料之前计算，快速投影保留代次前后校验及取消。 |
| 普通刷新 | [local-companion-refresh.js](../../src/local-companion-refresh.js) 通过 `accounting_weekly_refresh` 注入投影器。[local-index-accounting-cache.js](../../src/local-index-accounting-cache.js) 的 `weeklyChartHasNewEvidence` 会跳过只有重复读数的更新。[local-accounting-fast-path.js](../../src/local-accounting-fast-path.js) 在跳过或可恢复失败时保留旧区间和原证据时间。仅改构建器会让已有缓存继续缺字段，直到出现新观测。 |
| 其他复用路径 | [local-index-accounting-reuse.js](../../src/local-index-accounting-reuse.js) 的计算复用目前只要求区间 `available`，会更新报告绑定的代次和指纹。[local-companion-refresh.js](../../src/local-companion-refresh.js) 还有无新增记录时的最后良好缓存回退，时间滚动投影又原样带入区间。这三处都可能延长 v1 留存，必须覆盖无新数据的升级。 |
| 缓存与接口 | [replay-safe-accounting-cache.js](../../src/replay-safe-accounting-cache.js) 和 [local-authoritative-dashboard-snapshot.js](../../src/local-authoritative-dashboard-snapshot.js) 校验区间及来源。[local-companion-data.js](../../src/local-companion-data.js) 投影并在延迟刷新中保留兼容的旧结果。[local-companion-snapshot-contract.js](../../src/local-companion-snapshot-contract.js) 固定了行字段白名单。仅改校验器和构建器仍会漏掉 JSON 字段。 |
| 浏览器入口 | [data-client.js](../../apps/web/public/data-client.js) 经由 [weekly-api-intervals.js](../../apps/web/public/weekly-api-intervals.js) 校验闭合形状、会计代次和指纹，再创建所选套餐的 `selectedWeeklyApiIntervals`。[app.js](../../apps/web/public/app.js) 将其交给 [allowance-page.js](../../apps/web/public/allowance-page.js) 和 [weekly-api-chart.js](../../apps/web/public/weekly-api-chart.js)。浏览器额度观测与区间报告是不同投影，不能连接实时额度卡判断旧区间位置。 |
| 样式、文案与历史 | [styles.css](../../apps/web/public/styles.css) 已有周等值图的黑白灰样式和时间滑条布局。[i18n canonical catalog](../../packages/i18n/index.js) 拥有文案，浏览器镜像由脚本生成。[desktop-calculation-migration.mjs](../../scripts/lib/desktop-calculation-migration.mjs) 和 `desktop-accounting-v024/v025` 输入是历史保存路径，保留原始格式和字节。 |

# 产品与数据契约

## 后端区间位置

- [x] 为派生区间报告引入 `weekly-api-interval-v2`。原字段和金额语义保留。每条 v2 行有 `quotaPosition`，值为 `null` 或固定形状 `{cycleOrdinal, fromUsedPp, toUsedPp}`。序号只在一份报告的同一套餐内有效，不作为跨刷新选择键。横轴使用设备观测到的周额度已使用百分比，两个端点取自同一对区间锚点。
- [x] 在唯一的区间构建器内写位置，同一真实周期的缺价段保留已知位置。新周期建立自己的锚点；历史首次观察已到 18% 时，保留 18% 起点，不能从零补柱。同一周期内低于高水位的旧读数沿用既有处理。
- [x] 周周期依据该投影的重置与连续性证据划分。实现时核对 [reset-events.js](../../packages/quota-analysis/src/reset-events.js) 的共享政策、既有区间的 `reset_boundary` 以及同一计划截止点下重复周期的情况。计划截止时间变化仅证明要断开时，允许断开并等待可定位的锚点；它本身不能证明零点、准确重置时刻或账户连续。已知账户或套餐冲突、读数冲突及不能确认的跨周期段拒绝给位置。不要移植 `app.js` 中为其他图设置的重置容差。
- [x] 正常可定位行满足有限数 `0 ≤ fromUsedPp < toUsedPp ≤ 100`、端点差等于 `quotaPp`，并通过有界序号、时间顺序、同周期区间不重叠验证。价格或来源不足但额度变化已确认的行可有位置。`quotaPp` 未知、重置/套餐/额度边界冲突及待闭合尾段的位置必须为 `null`。无法证明周周期时允许保留旧时间图所需的 `weeklyUsd` 及其有效性，单独拒绝额度位置。金额精度、归属和现有计价政策沿用原实现。

## 图表读取与范围

- [x] 时间为默认视图。保留平滑选项、原始阶梯、曲线、滑条、完整明细及失败/重试状态。按通过的预览移除主图「平滑值」字样，保留原始区间读数和详细的平滑依据。
- [x] 额度视图按报告位置画可变宽柱，柱高取完整区间的 `apiUsd`，不能用 `weeklyUsd`、平滑值、插值或每百分点平均。首版金额可用性沿用现有区间有效性 `reason === null` 的保守边界。`unpriced`、`missing_usage`、`pricing_change` 和归属冲突保留各自现有原因，禁止把部分金额或未知伪装成零。有位置但金额不可用才画斜纹，斜纹上方不加横杠。真正可用的零金额仍可选中。
- [x] 额度视图只呈现一个周周期。进入额度视图时优先沿用当前选中区间所属周期；没有可映射选区时，在当前套餐和全局范围内选最近可定位周期，旧选区不可映射时读数保持空，直到明确选择。周期重叠的相同百分比禁止合并。现有全局时段继续限定候选区间，边缘相交时按原区间端点和整段金额展示，不按可见时长拆分。历史套餐遵循同一规则，无匹配证据时显示现有风格的不可用/空状态。
- [x] 同一报告内按套餐及稳定的区间起止定位选区。刷新后只有匹配原区间或既有显式跟随最新行为才能更新；不能用周期序号、柱下标或最近百分比猜测。保留现有滑条在空档时不借用相邻读数的语义。额度详情可查看该段的原有金额确认状态，额度图、悬停与该模式打开的区间详情均不展示日期范围。
- [x] 固定两视图的图框、网格、主读数和按钮位置，选区随坐标平滑过渡，遵循减少动态效果偏好。额度读数只出现金额和百分比区间，缺失时保留必要状态。刻度已表达单位，移除重复轴说明及「在时间图定位」入口。继续支持键盘、触摸、窄窗口、浅色和深色主题。

# 交付清单

1. **先统一构建器和闭合格式。** 更新生产构建器、服务端校验、快照投影白名单、浏览器校验和测试数据构造。运行时只接受闭合的 v2 区间格式，历史封存及旧迁移测试输入按原格式保留。
2. **再接通自动升级与保留。** 缓存读取门将过期区间子格式判为过期派生结果，旧缓存无法进入快路径、计算复用、时间投影或无新增回退。普通刷新从当前保留索引重建派生会计缓存并原子写回，零新增时同样执行。重建失败时保留磁盘原缓存，展示原有不可用状态。新格式重算后的保留和退避行为按既有规则执行。v2 没有可定位区间也算已升级。保留现有取消、代次核对、行数、序列化体积和内存限制。
3. **最后连上前端。** 在共享的 `weekly-api-chart.js` 中复用已验证区间，`allowance-page.js` 负责现有明细入口与状态联动，`app.js` 和 `data-client.js` 保持同一套餐、同一报告的流向。先更新 `packages/i18n/index.js` 所有已发语言，再重生成受影响的镜像。删除 `allowance.interval.smoothed` 前搜索调用点，区分主图标签与详情里的计算说明。同步维护 [schema-contracts.md](../reference/schema-contracts.md) 的子格式及鲜度契约和 [用户指南](../user-guide.md) 的图表用法，说明相较 [旧时间图实施记录](2026-10-17-weekly-api-interval-primary.md) 的变化。
4. **作为同一项功能验收。** 生产发布端、快照、浏览器校验、升级路径和界面必须在同一组变更中接通。更新后用 `git grep` 复核 `weekly-api-interval-v1`、`weeklyApiIntervals`、`weeklyChartHasNewEvidence`、`allowance.interval.smoothed`，区分固定历史样本及拒绝旧格式测试。普通刷新升级的验收需要覆盖升级后的再次启动。

# 测试与完成条件

| 验证位置 | 必测结果 |
|---|---|
| [区间计算与双端校验](../../test/weekly-api-intervals.test.js) | `8% → 11%`、`$4.50`、`$150` 三个值分别守恒；从非零起点起算；同值、回退、重复观察不多算；同截止点的周周期不能混并；跨重置、跨套餐、已知账户冲突及首尾缺证据明确；已知宽度但未知金额、部分计价、真零、端点归属、乱序和取消；拒绝越界、重叠、伪版本和额外字段。 |
| [快速刷新](../../test/local-accounting-fast-path.test.js)、[计算复用](../../test/local-index-accounting-reuse.test.js)、[刷新编排](../../test/local-companion-refresh.test.js)、[时间投影](../../test/local-accounting-time-projection.test.js) | 合法 v1 安装会在零新增时进到 v2；连续重复读数在 v2 如常跳过；补到定价或新额度时快路径与全量计算一致。模拟投影失败、取消、代次竞争、重启、保留及后续恢复，验证 `exact/retained` 和来源时间。覆盖实际 `accounting_weekly_refresh` 调用链及 [计时回归](../../test/local-refresh-timing.test.js)，不能只调用构建器。 |
| [发布与快照](../../test/local-companion-data.test.js)、[权威快照](../../test/local-authoritative-dashboard-snapshot.test.js)、[浏览器来源检查](../../apps/web/test/weekly-api-source.test.mjs) | 在同一集成测试里让合成 v2 报告穿过真实快照序列化和浏览器规范化，准确保留位置、金额和原因。拒绝旧格式及代次、指纹冲突。快照保留和数据更新过程中不混配另一份额度位置。 |
| [表面交互](../../apps/web/test/weekly-api-chart.test.mjs) 与合成数据渲染 | 两视图切换后周期/选区/按钮和网格位置准确，测试跨周期选择、细柱命中、无匹配周期、真实零、斜纹、快速连续切换和减少动态效果。覆盖所有已发语言的可读性和无多余标签条件，校验键盘与触摸。 |

- 先对上表受影响测试文件运行 `node scripts/run-isolated-tests.mjs -- <files>`，再执行 `pnpm run product:local:test`、`pnpm run product:ui:test`、`pnpm run i18n:browser:check`，依赖边界有改动时执行 `pnpm run architecture:check`。文档检查执行 `pnpm run docs:check` 和 `pnpm run test:preflight`。
- 在 Windows Electron 使用隔离合成状态验证普通刷新和渲染，记录旧 v1、v2 成功、失败保留和恢复各次结果。浏览器检查只证明浏览器表面。后续如要求普通版打包与本机启动，独立验证准确提交、可见窗口及两视图，发布与安装另行验收。测试期间不使用真实私人会话数据，也不以清理用户数据促成升级。
