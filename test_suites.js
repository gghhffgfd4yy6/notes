'use strict'
const fs = require('node:fs') // 仅供下方「注册表自身不得含用例」的加载期扫描（读自身源码）
// 测试套件清单：run_tests.js 和 run_unit_tests.js 共用
//
// C5-074（命名口径）：本文件名形如 test_*.js，但它**不是测试套件** —— 0 断言、只导出 SUITES，故在
// test_suite_registry.js 的 REGISTRY_EXEMPTIONS 里以「注册表自身」显式豁免。改名要同步 7 处 require
// （run_tests / run_unit_tests / run_mutation / test_ci_skip_suites / test_suite_registry /
// stryker.tap.config / scripts/tap-shim）+ run_mutation.js 的两处字面文件名清单，代价与收益不成比例
// ⇒ 保留名字，改用下方「注册表不得含用例」的加载期门禁让豁免前提自证（0 断言这件事由代码而非注释保证）。
// integration: true 表示集成测试（慢/可能有网络），单元测试入口（run_unit_tests.js）会跳过
// mutationSkip: true 表示在 Stryker 沙箱内无法运行（被 --mutate 目标插桩后行数膨胀，
//   导致 test_mutation_ranges/check-mutation-ranges 的行段元校验误报），同样由单元入口跳过
//
// ⚠️ 被标记 integration / mutationSkip 的套件不会进入 run_unit_tests.js，
//    因此必须在 .github/workflows/test.yml 中显式列出对应步骤，否则将脱离 CI 门禁
//    （相关代码回归可通过 PR，历史上多次发生）。反之，未标记的套件由 run_unit_tests.js
//    统一执行，CI 中即便不再单独列出也不会漏网。
const SUITES = [
  { name: '依赖预检', file: 'test_check_deps.js', desc: 'checkDependencies 缺失/损坏分支' },
  { name: '常驻循环', file: 'test_loop.js', desc: '长驻调度、单轮异常隔离、停止信号', integration: true },
  { name: '循环工具函数', file: 'test_loop_utils.js', desc: 'sleep 信号/超时边界 + runLoop TypeError/错误隔离' },
  { name: '安全文件存储', file: 'test_storage.js', desc: '原子写入/独占创建/安全读取/符号链接拦截' },
  { name: '常驻失败策略', file: 'test_failure_policy.js', desc: '网络/永久错误分类、持续退避重试、摘要失败和恢复' },
  { name: 'DNS失效回归', file: 'test_dns_cache.js', desc: '连接错误后清除主机 DNS 缓存并重新解析', integration: true },
  { name: 'TLS预热回归', file: 'test_tls_prewarm.js', desc: 'TLS 预热 aggregate ok 与连接成功数保持一致', integration: true },
  { name: '延迟加载回归', file: 'test_lazy_notify.js', desc: '验证接口请求先于推送模块加载', integration: true },
  { name: 'Agent辅助函数', file: 'test_agents.js', desc: 'DNS 失效判定/profile 计时/请求选项/缓存清理' },
  { name: '网络重试', file: 'test_network.js', desc: 'fetchData 重试/4xx 例外/retry 非法值兜底' },
  { name: 'HTTP封装', file: 'test_http.js', desc: 'fetchJson 响应体限流/HTTP 错误/JSON 解析' },
  { name: '推送工具函数', file: 'test_sendnotify_utils.js', desc: 'mdToPlain/脱敏/安全截断/通道统计 + 失败聚合形状/channelError 状态码优先级/WxPusher 退避算术与时间窗边界/abort 监听器卫生' },
  { name: '推送层Pusher', file: 'test_pusher.js', desc: 'createPusher 超时分支+failures构造 + htmlTagNameEnd/isTagNameBoundary 纯函数边界' },
  { name: '青龙命令行', file: 'test_cli.js', desc: '--check/--dry-run/--status 参数和诊断逻辑', integration: true },
  { name: '青龙工具函数', file: 'test_qinglong_utils.js', desc: '退避/刷新计数/间隔/依赖恢复边界/缓存目录' },
  { name: '青龙常驻', file: 'test_qinglong_resident.js', desc: 'refreshConnections DNS/TLS 预热 mock + runResident 正常/permanent/可重试退避', integration: true },
  { name: '青龙诊断', file: 'test_qinglong_runcheck.js', desc: 'runCheck 全部通过/过滤警告/init失败/无通道/无方法 五种返回码', integration: true },
  { name: '常驻worker协议', file: 'test_worker_protocol.js', desc: '控制台常驻 worker：stdin 协议/崩溃恢复/降级/超时/跨轮隔离', integration: true },
  { name: '状态面板', file: 'test_status.js', desc: '--status 只读聚合运行状态', integration: true },
  { name: '状态报告解析', file: 'test_status_report.js', desc: 'scripts/status.js parseLastRun 多行取最后匹配 + parseDiagnostics 跳过损坏行 + formatStatus 降级' },
  { name: '规则引擎校验', file: 'test_rules.js', desc: 'xbk_rules.js 嵌套量词检测/pingbitime 首尾空白/缺少分隔符' },
  // C5-073（口径登记，**不合并套件**）：套件边界按**文件**切而非按职责切 —— 本文件与 test_utils_pure.js
  // 同测 xbk_utils.js。「每条门禁起进程」只在**套件**粒度成立（run_tests.js / run_unit_tests.js 每个套件
  // 一个子进程；本文件自身 0 次 spawn、131 行）。实测 37 条断言，其中约 11 条为本套件独有（8 条无引号
  // srcset 多候选 + 3 条 CSS 转义上下文），其余与 test_utils_pure.js 重叠。合并两套件必须同步
  // stryker.tap.config.js 的 testFiles 显式清单（逐元素含顺序），而收益只是每轮少一个子进程
  // ⇒ 保留现状并在此登记口径（desc 不再写「9 个纯函数分支」这种与实际断言数无关的说法）。
  { name: '工具函数', file: 'test_utils.js', desc: 'xbk_utils.js 37 条断言（parseTime 11/CSS 转义 6/无引号 srcset 多候选 8/safeErrorText 3/filterHash 9）；与 test_utils_pure.js 重叠约 26 条，独有约 11 条' },
  { name: '工具函数纯函数扩展', file: 'test_utils_pure.js', desc: 'xbk_utils.js add0/daysFrom/num/safeText/safeGet/truncateUtf16/isDangerousUrl/validUrl/normUrl/anonKey 等纯函数边界（提升变异分数）' },
  { name: '格式化器', file: 'test_formatter.js', desc: 'xbk_formatter.js HTML→Markdown转换+模板替换+内部方法边界（提升变异分数）' },
  { name: '规则引擎扩展', file: 'test_rules_extended.js', desc: 'xbk_rules.js compileRules/matchesCompiled/checkTimeCompiled/validateConfig 边界（提升变异分数）' },
  { name: '消息存储纯函数', file: 'test_message_store_utils.js', desc: 'xbk_message_store.js getFilePath/getFileName 路径安全与URL提取边界（提升变异分数）' },
  { name: '判重日志与合并', file: 'test_message_store_journal.js', desc: '判重缓存追加日志：500 轮等价性/崩溃恢复/fail-closed/合并顺序/写盘体积' },
  { name: '通知纯函数', file: 'test_sendnotify_pure.js', desc: 'xbk_sendNotify_slim.js 纯函数边界 + 九通道响应判定/传输错误/结构异常/限频窗口与退避/profile 归因（提升变异分数）' },
  { name: '推送响应体上限', file: 'test_sendnotify_bodylimit.js', desc: 'xbk_sendNotify_slim.js $.post 流式响应体上限（EBODYLIMIT/销毁流）+ 无 stream 替身回退 promise 路径 + 官方 got 回环端到端' },
  { name: '单元测试', file: 'test_filter.js', desc: '主代码导出函数逐函数逻辑' },
  { name: '变异报告读取', file: 'test_mutation_json.js', desc: '超大 mutation.json 剥离 statusReason 解析（v3.264）' },
  { name: '变异报告渲染', file: 'test_mutation_report.js', desc: 'render 函数 markdown 输出快照（v3.266 重构验证）' },
  { name: '本地变异禁令', file: 'test_local_mutation_guard.js', desc: 'npm/直跑入口 fail-closed、放行开关与文档禁令（用户指示本机不跑变异）' },
  { name: '变异报告CLI', file: 'test_mutation_report_cli.js', desc: 'scripts/mutation-report.js main() 入口：无参数/不存在目录/有效目录 3种子进程场景' },
  // 审查 F6：.github/analyze-artifacts.js 此前无任何测试/CI 覆盖，失效常量（硬编码行数阈值）无人守护
  { name: '变异产物分析', file: 'test_analyze_artifacts.js', desc: '.github/analyze-artifacts.js 子进程：目录缺失/空目录/坏报告/合法报告 + V3 存活统计与实际行数' },
  { name: '变异调度器', file: 'test_run_mutation.js', desc: 'generateMutants 词法扫描/注释字符串跳过 + extractTestSummary 输出解析' },
  { name: '变异内部函数', file: 'test_run_mutation_internal.js', desc: 'lineColumn/isIdent/lineTriple/numberBefore/numberAfter/mapLimit/saveCheckpoint/loadCheckpoint/copyProject/applyMutants 11个内部函数' },
  { name: '变异运行时', file: 'test_run_mutation_cli.js', desc: 'run_mutation.js runTests（通过/失败/超时）+ evaluate（复制项目→应用变异→运行测试→清理）' },
  { name: '变异超时竞态', file: 'test_run_mutation_race.js', desc: 'runTests 超时兜底/close 透传注入式回归' },
  { name: '变异范围校验', file: 'test_check_mutation_ranges.js', desc: 'check-mutation-ranges.js 子进程：全覆盖/漏测/不连续/越界 exit code', mutationSkip: true },
  { name: '变异范围', file: 'test_mutation_ranges.js', desc: '生产模块及行段必须完整纳入 mutation 矩阵', mutationSkip: true },
  { name: 'CI跳过清单对账', file: 'test_ci_skip_suites.js', desc: 'SKIP_SUITES ↔ test.yml 显式步骤双向一致 + 入口过滤/summary 行为 + test_app.js --only 过滤契约' },
  { name: '注册表对账', file: 'test_suite_registry.js', desc: '根目录 test_*.js ↔ SUITES 双向一致（漏注册/幽灵条目/白名单陈旧）' },
  { name: '主机干净度接线', file: 'test_host_clean_gates.js', desc: 'check:host-clean 入口 guard（run_tests + run_unit_tests）+ 子进程跳过/过期沙箱/reparent 判据不回退 + 挂死夹具 90s 有界自杀' },
  // v3.435：测试入口公共层（scripts/test-harness.js）的专项套件。两个入口此前各有一份逐字相同的
  // 底层实现；收敛之后「又偷偷长回一份」不会有任何行为断言变红（两份一致时跑什么都是绿的），
  // 故本套件同时锁纯逻辑与源码形状。普通单元套件（不 integration / 不 mutationSkip）：纯同步、
  // 无网络、无子进程，沙箱内可跑。
  { name: '测试入口公共层', file: 'test_test_harness.js', desc: 'scripts/test-harness.js：displayWidth/padEndWidth（中文 2 列）、positiveIntEnv 非法值告警回退、prepareSuiteEnv 只删 XBK_CACHE_DIR、guard 加载（missing 不抛/内部依赖缺失照常抛）、killSuiteGroup 非法 pid；另断言两个入口只 require 一份公共层、不再各自定义' },
  // mutationSkip（v3.280）：本套件断言 .githooks/pre-commit、pre-push 与 test.yml 的接线内容，
  // 而变异沙箱（copyProject）不复制 .githooks/ ⇒ 沙箱内必 ENOENT 假红（同 test_install_hooks 的
  // 登记先例）。CI 覆盖由 test.yml **quality job** 的显式步骤「静态扫描接线断言」承担
  // （v3.447 从 policy 挪来：本套件 import test_support/source_model.js，需 acorn + js-yaml，
  // 而 policy 刻意零依赖；两个 job 的挂载由 test_ci_skip_suites.js 的正向锁对账）。
  { name: '静态扫描接线', file: 'test_ci_static_gates.js', desc: 'check:ci-static 三处接线（check 链 / pre-commit 第4道 / test.yml 步骤）内容断言 + 首轮扫描修复不回退', mutationSkip: true },
  // mutationSkip（v3.281）：同 test_ci_static_gates 的理由——本套件断言 `.githooks/pre-commit` 与
  // `test.yml` 的接线内容，而变异沙箱不复制 `.githooks/` ⇒ 沙箱内必 ENOENT 假红。
  // CI 覆盖由 test.yml 的显式步骤「文档行长接线断言」承担。
  { name: '文档行长接线', file: 'test_doc_line_gates.js', desc: 'check:doc-lines 三处接线（check 链 / pre-commit 第6道 / test.yml 步骤）内容断言 + 阈值与空扫描面 fail-closed 口径不回退', mutationSkip: true },
  // mutationSkip（PR #156 起）：本套件的 pre-push 端到端用例要读**仓库的** `.githooks/pre-push`
  // 并真跑 npm + git worktree，而变异沙箱（run_mutation.copyProject）只复制 scripts/qinglong/.github
  // 与各 test_*.js/xbk_*.js，不复制 `.githooks/` ⇒ 在沙箱内必然 ENOENT，使「沙箱内单元测试应整体通过」
  // 断言假红（test_run_mutation_cli.js）。同时本套件不覆盖任何被变异文件（它只测 scripts/install-hooks.js），
  // 每个变异批次都跑一遍纯属白耗时间，故按本文件的 mutationSkip 语义排除；CI 覆盖由 test.yml 的显式步骤承担。
  { name: 'Hooks 自检', file: 'test_install_hooks.js', desc: 'scripts/install-hooks.js --verify 只读自检 + pre-push 门禁对象端到端用例（快路径/隔离/fail-closed）', mutationSkip: true },
  { name: 'Release tag 校验', file: 'test_tag_validator.js', desc: 'tag semver 正则与 release.yml 逐字同源断言' },
  { name: '版本闸门', file: 'test_check_version.js', desc: 'check-version.js 四方一致性 + 补丁段必须 .0（qodo #143-4 回归，夹具驱动）' },
  // v3.172：集成测试走并行调度器（worker 独立缓存目录 + 失败片串行重跑）。
  // 需要完整串行验证时直接 node test_app.js（CI 即如此）
  { name: '集成测试', file: 'test_app_p.js', desc: 'App.run 完整主流程(并行调度,失败自动重跑)', integration: true },
  // C5-008 登记（有此条即口径，勿再当「漏接线」重开）：本套件是 1600 行 integration 套件，被
  // run_unit_tests.js（UNIT_SUITES 过滤 integration/mutationSkip）与 TAP 档的显式清单（同口径过滤）
  // 两档排除 ⇒ **对变异门禁零贡献**，只在 test.yml 的显式步骤「通道测试（test_notify.js）」里跑。
  // 这是有意的测试集边界（同 test_app.js / test_app_p.js 不进变异集，已知边界见 AGENTS.md），不是接线漏项。
  // 代价：本套件独有的通道分支零变异覆盖 —— 新增/改动通道判定时，请在 test_sendnotify_pure.js 补等价
  // 单元断言（先例：isCode 的 String 侧由 SNB-09 在单元档击杀，不依赖本套件）。
  { name: '通道测试', file: 'test_notify.js', desc: '推送通道请求构造+脱敏', integration: true },
  // v3.276 补：xbk_app.js 此前无任何单元套件（test_app.js 是集成套件、不进变异测试集），
  // 其报告/状态簇的存活变异体无人认领。本套件在**进程内**用最小桩构造 createApp(...) 后直接
  // 调用目标方法（不走子进程 ⇒ 可被变异测试的 perTest 覆盖归因）。
  // C5-083（口径）：desc 此前只列 3 个方法（_isValidReportDate/_loadReportState/_normalizeReportState），
  // 与套件的真实覆盖严重不符 —— 实测 243 例，覆盖报告/状态、日志写入、告警/模板三大簇 + RE2 警告标记
  // 生命周期 + 通道健康降级 + 覆盖文件按轮生效。desc 按簇列出，避免读者把它当成「只测 3 个方法」。
  // v3.544：线报时段汇总推送（scripts/xbk-digest.js）。纯进程内断言 + 4 个 CLI 子进程端到端
  // （本机回环假控制台 + 注入的推送夹具，零真实网络）。不设 integration/mutationSkip：
  // xbk-digest.js 不是 mutation 矩阵的 mutate 目标，本套件买的是行为契约与降级口径的回归保护。
  { name: '线报汇总推送', file: 'test_digest.js', desc: 'xbk-digest.js：四场景参数/上海时区边界/真实日期校验 + 条目归一去重排序（emoji 安全）+ 完整卡片与外观（无裸 URL/去重/分隔/分类截短/价格去重不拆行/参数墙替换/深浅底对比度）+ 按字节贪心分条与守恒（Σ条目数==总数、无重复、每条≤65023 留 512B）+ 页头页脚（本条 N 条/第 k/n 条消息）+ 0条/5000字正文/30000字正文截断（超大+普通同批）/70000字标题 + 多条发送顺序与间隔/中途失败 + 令牌缺失(2)/控制台不可达(3)/抓取不完整(3)/推送拒收(5) + URL 实体注入/预览控制字符 + CLI 端到端' },
  { name: '应用状态与日报单元', file: 'test_app_unit.js', desc: 'xbk_app.js 进程内 344 例：报告/状态簇（_isValidReportDate/_blankReportState/_safeCounter/_normalizeReportState/_loadReportState/_reportToday/_persistReportState）+ 日志写入簇（_writeRunLog/_warnLowDisk/_writeState/_writeTextAtomic/_isRegularOrMissing/_localStamp）+ 告警/模板簇（_enabledFlag/_validateTplConfig/_accumulateReport/_sendCrossDayReport/_updateReport/_sendAlert）+ 近似去重窗口隔离/读取上限/隔离件回收/写失败留痕 + 拦截明细 similar-blocked.ndjson（追加/轮转/摘要 similarlogged）+ RE2 警告标记生命周期/通道健康降级/PID 复用/覆盖文件按轮生效 FR-1..3/DR-1 dry-run + run 级单飞锁（获取/释放/业务全程持锁/陈旧接管/fail-closed/归属判定/哨兵）' },
  // G11：scripts/audit-gate.js 是 fail-closed 安全门禁（v3.276 续 / PR #194 引入），此前**零测试**
  // ——只在 test.yml:218 被 `node scripts/audit-gate.js` 调用过，仓库里没有任何断言指向它。
  // 于是「豁免只针对 GHSA-CH52-4W7C-C8XP、其余高危一律拦」这条契约无人守护：放宽 ALLOWED_ADVISORIES、
  // 把 every 写成 some、把「schema 漂移即拒」改成静默放行，CI 都不会红。
  // 注册口径：不设 integration / mutationSkip ⇒ 进 run_unit_tests.js 与 TAP 变异测试集；本套件是
  // 约 10 次 spawn 的子进程夹具套件（≈2-3s，照 test_analyze_artifacts.js 先例），增量可接受。
  // ⚠️ 但它测的 audit-gate.js 不是 mutation 矩阵的 mutate 目标、子进程断言也拿不到 TAP perTest 归因
  // ⇒ 这 10 条买的是「门禁不被静默改坏」的回归保护，**不是**变异分数（该口径在套件文件头同样登记）。
  { name: '安全审计门禁', file: 'test_audit_gate.js', desc: 'scripts/audit-gate.js 子进程：夹具缺失/非法 JSON/schema 漂移四态/大小写 severity/豁免显形带理由/间接链三类断链/every 口径/GHSA 归一' },
  // v3.284：scripts/console.js 网页控制台。同 G11 先例——console.js 不在 mutation 矩阵
  // （只读编排层，无核心算法；HTTP/spawn 编排对变异测试价值低），本套件买的是行为契约回归保护。
  // 不设 integration：触发用例拉起的是 `--check`（只做环境检查、秒级、不碰网络业务），
  // 单元入口可跑。不设 mutationSkip：套件不读 mutation.yml/.githooks，沙箱内可运行。
  { name: '网页控制台', file: 'test_console.js', desc: 'scripts/console.js token fail-closed/单飞锁（损坏锁保守+陈旧接管）/动作解析/HTML 转义/HTTP 端到端（401/看板降级/202/409/锁生命周期/404）' },
  { name: '通知自检', file: 'test_notify_selfcheck.js', desc: '--notify-test 直跑自检：argv/env 互斥/HITOKOTO 抑制与恢复/单次广播/消息固定形态/退出码 0 与 1/脱敏出口形态（进程内 mock 注入，零真实网络）' },
  // S1-store：过滤规则覆盖文件存储层（xbk_filter_store.js）。纯同步、临时 cacheDir 驱动，
  // 不 require xbk_function_v3、不触碰 Config.filter ⇒ 进单元入口与 TAP 变异测试集。
  { name: '过滤规则存储', file: 'test_filter_store.js', desc: '覆盖文件校验五道闸（白名单/schema/revision/长度/控制字符、### 行语法、嵌套量词与 RE2、编译对账、整份字节预算；末道只约束保存入参）+ 默认合并/last-known-good 降级/生效快照往返/路径 helper' },
  // v3.410：scripts/similar-dedupe.js 此前没有专属套件（只在 test_app_unit.js 里顺带 6 例），
  // 而拦截明细 similar-blocked.ndjson 依赖 findSimilarTitle 返回「命中的哪一条」——判定正确但明细
  // 记错条目的偏差抓不到。本套件直测纯函数（无 IO、无 fs），不设 integration/mutationSkip。
  { name: '近似去重纯函数', file: 'test_similar_dedupe.js', desc: 'scripts/similar-dedupe.js findSimilarTitle 命中返回整条条目/未命中 null/价格与券档护栏 + isSimilarTitle 与 findSimilarTitle 结论一致（固定种子随机 200 组）' },
  // S2：状态 schema 与派生口径单源化的靶向套件（xbk_state_schema.js 纯函数 + 生产侧「不得再长出
  // 第二份定义」的源码形状断言）。纯函数、无 IO、无网络 ⇒ 不设 integration/mutationSkip。
  { name: '状态口径', file: 'test_state_schema.js', desc: 'xbk_state_schema.js：日报日期/七项计数/pending 段校验与归一化、通道逐条容错、摘要行解析/格式化逐字与回环、今日/近7天派生统计；另断言生产文件不得再有第二份名单/正则' },
  // D1：`dispatchRequest` 拆成「薄 ingress + scripts/console-routes.js 有序路由表 + scripts/console-handlers/*
  // 按域 handler」。本套件断言**路由清单与真实 HTTP 行为**（清单一一对应/顺序、重复检测、matchRoute 语义、
  // 代表性端点的 method/path/status、写端点 Bearer-only 拒绝、未匹配仍 404），不靠 console.js 源码文本。
  // 纯进程内 + 本机 HTTP 回环（每例自建实例、退出即关服务器），不设 integration / mutationSkip。
  { name: '控制台路由表', file: 'test_console_routes.js', desc: 'scripts/console-routes.js：路由清单与拆分前 endpoint 一一对应（含顺序）/无重复与冲突/坏条目抛错 + matchRoute 语义（method 先比、精确与正则、先命中先返回、未命中 null）+ HTTP 行为（status/写面 query token 400/动态 runs:id 404/未匹配 404/无凭证 401）' },
  // S0（v3.444）：反回归闸**自身**的用例。闸门漏检不会让任何东西变红（旧实现 857/857 全绿却漏掉
  // helper 链 / 模板 / `/re/.test` / 多跳 / 重赋值 / 函数参数 / split 行 / codeOf 套壳 等写法），
  // 故把每个形态做成「正向必红 / 反向必绿」。全部在 mkdtemp 隔离工作区里跑（复制闸脚本 + 软链
  // node_modules，跑完 rmSync），不读 .githooks、不碰真实白名单 ⇒ 沙箱内可运行（不设 mutationSkip）。
  // 成本是约 30 次子进程（每个夹具 0.1-0.3s），照 test_check_version.js 的子进程夹具先例。
  // r12-5 / r22-C4：desc 与这里的注释必须与**实测**一致（旧文案停在 v3.444 的「17 种」，而判据早已从
  // 「多重集超次数」改成「按文件计数」，三处数字互不一致）。数字由 test_check_source_text_asserts.js
  // 的「套件说明不得漂移」用例**机械对账**：该用例 require 本文件、取这一条的 desc，比对「（N 检查）」
  // 与每个形状的实测条数——改用例数而不同步改 desc，那一条立即红。
  { name: '源码文本断言闸', file: 'test_check_source_text_asserts.js', desc: 'check-source-text-asserts.js（41 检查）：5 种形状各一条正向必红（①直接字面量 +1 / ②变量锚点/比较 +3 / ③模板插值 +1 / ④reader 别名 +4 / ⑤helper 源码/形参 +1），断言 exit 1、点名「文件 基线0/实测N/+N」（N 随形状不同）并标出形状与命中行，删掉后恢复 exit 0；数据流边界（异步 await 与回调读取、同文件 helper 形参、map/join 链式 reader、loadModel().code 与 .codeOnly、解构 strictEqual 别名、函数声明提升——调用点在 function 声明之前（返回值/形参两条路）与声明在前的对照组都必须红，实参非源码文本时仍绿）；反向必绿（AST 结构断言·配置解析·行为断言不入账、scripts/ 与生产 .js 不在扫描面）；基线段（增长拒绝且不改盘、--allow-growth 须配 --reason 且写进 growth 段留痕、total≠sum(by_file) exit 2、新文件按 0 算、下降只报 shortfall、无旧基线直接写盘、写盘失败清 .tmp 且原文件不动、必须 rename 不得 writeFileSync(基线)、旧 schema/损坏 JSON 可重生成而门禁仍 exit 2）；参照接线（无 git / 无任何 base 引用 ⇒ CI exit 2、本机打印「无法核对增长」；HEAD 不得当参照——main 指向被判定提交时改用它的父提交，手改 by_file+total 等量抬高在 CI 形态必须 exit 1 并逐文件点名；参照树里没有基线文件 ⇒ 可证明的首次引入（git 证明本变更新增 + 基线逐文件==实测）放行且只说「无法核对增长」、同夹具等量抬高仍 CI exit 2；本机降级且 --allow-growth 也不打印 ✓；显式参照不可用（--baseline-ref / SOURCE_TEXT_ASSERT_BASELINE_REF）一律 exit 2、可用时真的核对增长）；端到端（真实仓库 exit 0、打印 基线 total 与 实测 total、基线无生产文件）；r26 检测面与判据（逐元素回调 some/forEach/find/findIndex/every/filter/map/flatMap/reduce 的元素形参与 reduce 累加器入账、非源码数组不计；两跳/三跳 pass-through helper 在调用点写在声明之前也入账、声明在前与单跳对照组同值、实参非源码仍绿；扫描面表述——scripts/ 下被 require 的 helper 逐条告警且成功文案限定「扫描面内」、每行 ✅ 都必须带「扫描面」；基线文件搬出扫描面 ⇒ exit 1 点名「基线文件不在扫描面」、显式 --write-allowlist 才放行）；r28 检测面与排序（正则 receiver 不只字面量——RE.test / RE.exec / new RegExp(…).test / 经 helper 形参收到正则都必须入账，非正则 receiver 与非源码实参不误报；String / toString / 模板插值 / `||` / `??` / String.raw / `JSON.stringify(源码文本)` 穿透，String(非源码值) 与 JSON.parse 后的字段比对不误报；面外告警的行序与「被谁 require」都按 UTF-16 码元序（夹具名在码元序与 localeCompare 下结论相反，区分力本身也写成断言——任一比较器换成 localeCompare 即红）；r30 绕过口（多实参字符串化——JSON.stringify(src,null,2) / String(src, "") 与单参形态同值必须入账、只写多参形态的夹具必须 exit 1、非源码实参在多参形态下仍 0 条；顶层源码变量的声明顺序不改变结论——const 在前/在后与「返回源码的 helper」两种顺序都必须红、普通字符串常量两种顺序都绿；growth 登记钉参照本身而非 `<ref>^`——HEAD==origin/main 时写盘，提交后 CI 形态必须接受该登记、把增量等量抬高仍 exit 1；入账明细的行号边界——输出里只有 `:50` 时不得判成 `:5`，且断言裸子串判定确实会被骗到）' },
  // S0（v3.446，r4 评审 must_fix r4-4）：工具层自身的用例。此前 test_support/source_model.js 零断言——
  // 它是后续每个包做结构断言的唯一入口，而 `assert.ok(!hasFunction(f, '旧实现'))` 这类否定断言在 model
  // 退化时会**静默变绿**（与 S0 要治的失效同源）。夹具全在 mkdtemp 里写、跑完 rmSync，不读仓库源码
  // ⇒ 不设 integration / mutationSkip（沙箱内可运行）。
  { name: '源码结构视图', file: 'test_source_model.js', desc: 'test_support/source_model.js：loadModel 八件套/缓存 + 注释与字符串不算（含集合规模下界）+ funcs 六类（声明/箭头/表达式/类方法/静态/对象方法）+ calls 与 members（成员链/计算成员/动态键）+ exports 的 CJS 三态与 ESM 四态 + codeOnly 去注释保字符串 + parseShell 引号/$(…)/注释/元字符/未闭合抛错 + loadYaml 按字段取值 + 坏语法必抛 + 12 个公共导出面（另 2 个内部件 shellTokens/_cache 单列，导出集合与登记表逐项相等——新增导出未登记即红）；另含 test_support/markup.js 自测（12 条：嵌套/属性静态值与表达式绑定/void 与自闭合/raw text/注释与 doctype 丢弃/htm 组件标签与无名闭合/未闭合宽进/expandTemplates 最外层展开/hasClass 整类名相等与 attrOf 缺失返回 null/入参 TypeError）' },
  // v3.549：线报攒批推送（scripts/xbk-batch.js）——需求 xbk-batch-spec.md 的验收条目逐条对应。
  // 纯进程内断言 + 4 个 CLI 子进程（注入 test_support/batch-fake-sender.js 替身，绝不发真实消息）。
  { name: '线报攒批', file: 'test_batch.js', desc: 'xbk-batch：数字边界（1/2/120 与 5/50 合法；0/121/1.5/-5/2-3/1e5/空格/符号非法且报范围）+ 整点定点（分/秒 0 与 59 合法、60/-1/1.5/5-10 被拒且报 0–59、默认 30 分 00 秒、只开定点 09:29:59 不发 / 09:30:00 发并清零 / 09:31 之后等下一个小时、显式 0 仍按整点、到点空批不发、02:30 静默不发而 07:00 补发、三条件同开谁先到、跨小时跨日）+ 默认值与未知字段 + 非法配置不落盘/不生效（回落 lastGoodConfig）+ 提前释放窗口（A/B 0 与 59 边界、09:55:00 只 1 条也发、56–10 每个分钟边界一条聚合且只含该分钟条目、同一分钟不双发、空分钟跳过、窗口内三条规则全压住、过 B 按条数/间隔恢复、从 B 重新计时、A=B 关闭且不死锁不重复、静默优先且 07:00 这一分钟不二次、窗口内失败立刻重试、跨午夜/跨月、A=59/B=0 的 1 分钟窗口、149 条 Σ 守恒、状态人话（当前第几分钟/本分钟发没发/下一分钟会不会发）、CLI 拒绝非法 A/B）+ 组合语义（只时间/只条数/谁先到/窗口起点）+ 夜间静默（01:59 不发、02:00–06:59 即使够条数也不发、07:00 补发并清零、静默内手动可发）+ 空批不发 + 发完清零 + 合集与 xbk-digest 同 HTML + 200 条双预算分条守恒 + 关闭开关（运行时 disabled、应用分支返回 false）+ 失败不丢（整批重试全发；多分条只丢已发部分且每条恰好一次）+ 失败之后语义（条数条件仍成立下一次就重试、windowStart 只在成功后归零、整点失败不标记这一小时且同小时重试、部分成功不推进窗口、失败后重启条目与窗口原样）+ 重启不丢 + 坏状态留证 + 入队幂等 + 状态四项（待发/最早/上次/下次与原因）+ xbk_app 集成缝（入队写判重缓存、到阈值即发、dry-run 零写入）+ CLI 端到端（--set/--status/--flush-now/--tick、非法 --set 退出 2 且配置不变、发送失败退出 3 且条目保留）+ v3.550 三路复审回归 20 例（跨重启 07:00 补发、落盘失败 fail-closed、busy 不假报成功、锁 token 归属与发送期刷新、缺配置=关闭、显式关闭优先、03:00 CST 注入时钟、条数未达标人话、关闭但队列非空、文档命令每小时一次、批次层脱敏、相对 XBK_CACHE_DIR 同口径、状态过大 fail-closed、FIFO 不阻塞、待发硬上限）+ v3.551 窄复核回归 8 例（撞硬上限 added=0/added>0 都返回 ok:false/partial:true 且只为已入队条目写判重缓存 + 登记 batch-capped 待办、--tick --json 的 stdout 不含凭据且错误视图只留 code/message/failures.message、pending=0 三种模式文案、enabled:"false" 与截断 JSON 里的关闭意图生效、发送成功但落盘失败的已知窗口语义、--tick「还差 N 条」人话、临时目录收尾无残留）+ v3.552 规格回归（55 分立即发、56–10 每分钟一条、空分钟/同分钟不双发、窗口内三规则不触发、过 B 恢复并重新计时、静默叠加 07:00 补发、A=B、跨午夜/跨月、Σ 守恒、默认 30 分）+ v3.553 步长与快轮询（earlyStepSeconds 30–600 与非法值、N=120/130/150/600/30 的发送点网格、跨小时 57:30→00:00、空段/同点不双发、210 条 Σ 守恒、静默叠加、过 B 恢复、tickIntervalMs 100–5000、200 轮未到点 0 次 fs 读、同点 30 次 tick 只发一条、3 秒长发送不叠加、假定时器启动/停止）+ 可见面 5 条（快照标题/页头、状态三态、--tick 单括号、--set 窗口提示）+ v3.554 复审 5 条（--set 按真实 status() 三态、空点标记后段中不插播、本窗口已发按实际消息/线报计、quiet-end 自有标签、app 内 ticker 与 spawn 进程级跨进程可见）' }
]

// 注册表自身的加载期形状校验：本文件被 run_tests.js / run_unit_tests.js / run_mutation.js 与
// stryker.tap.config.js 直接 require，加载即执行。test_suite_registry.js 的「漏注册 / 幽灵条目」双向对账
// 只比 file **集合**，看不见另外两类漏网情形——① 条目缺 name/desc（汇总行会渲染成 undefined，且
// 不进变异 testFiles 对账的 file 维度：它按 file 推导，仍会「通过」）；② 重复注册同一文件/同名套件
// （同一套件被跑两次、汇总/日报无法区分）。这两类必须在注册表加载处响亮失败——照抄对照
// stryker.tap.config.js 的加载期 throw 口径（不一致即 throw，而非静默少跑/重跑）。
{
  const badShape = SUITES.filter(s => !s || typeof s.name !== 'string' || !s.name ||
    typeof s.file !== 'string' || !/^test_.*\.js$/.test(s.file) || typeof s.desc !== 'string' || !s.desc)
  if (badShape.length) {
    throw new Error('test_suites.js 注册表条目缺字段：每条必须同时有非空 name/file/desc 且 file 形如 test_*.js；' +
      `问题条目：${badShape.map(s => (s && s.file) || JSON.stringify(s)).join(', ')}`)
  }
  const files = SUITES.map(s => s.file)
  const dupFiles = [...new Set(files.filter((f, i) => files.indexOf(f) !== i))]
  if (dupFiles.length) throw new Error(`test_suites.js 重复注册同一文件（该套件会被执行两次）：${dupFiles.join(', ')}`)
  const names = SUITES.map(s => s.name)
  const dupNames = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))]
  if (dupNames.length) throw new Error(`test_suites.js 存在重复的套件名（汇总/日报无法区分）：${dupNames.join(', ')}`)
}

// C5-074：注册表自身**不得**含用例（fail-closed）。这条门禁让 test_suite_registry.js 白名单里
// 「注册表自身，不是测试套件（0 断言）」这个豁免前提由代码保证，而不是靠注释自觉：
//   * run_tests.js / run_unit_tests.js 只跑 SUITES 里 file 指向的文件；stryker.tap.config.js 的
//     tap.testFiles 是同一份推导 ⇒ 本文件里的任何用例**永远不会被执行**；
//   * 而 test_suite_registry.js 又把它列进 REGISTRY_EXEMPTIONS（不注册自己）⇒ 没人会红。
// 也就是说「往注册表里加个用例」= 静默零运行。扫描用的是**行首**判定（trim 后以用例注册器开头），
// 不会命中本块自身或注释：真实的用例文件里调用也都在行首/缩进首位。
{
  const CASE_LINE_RE = /^\s*(?:await\s+)?(?:check|checkAsync|test|describe|it)\s*\(/
  const caseLines = fs.readFileSync(__filename, 'utf8').split(/\r?\n/) // nosemgrep（读的是本文件自身，非外部输入）
    .map((text, i) => ({ text: text.trim(), no: i + 1 }))
    .filter(x => CASE_LINE_RE.test(x.text))
  if (caseLines.length) {
    throw new Error('test_suites.js 是**注册表**不是测试套件（它被 test_suite_registry.js 白名单豁免，' +
      '也不在任何 runner 的执行清单里）⇒ 把用例写在这里永远不会被执行，等于静默零运行。' +
      '请把用例挪到独立的 test_*.js 并注册进 SUITES。命中的用例行：' +
      caseLines.map(x => `:${x.no} ${x.text.slice(0, 60)}`).join(' / '))
  }
}

module.exports = { SUITES }
