'use strict'

// 回归测试（v3.266）：scripts/mutation-report.js 的 render 函数输出快照
// 目标：拆 render 之前先固化为 markdown 快照；拆分后行为必须字节级一致。
// 同时覆盖日报日期的 Asia/Shanghai 跨 UTC 日期边界。
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  render, validateSegments, validateFreshness, resolveMaxSkewMs, resolveRunStartedAtMs, shanghaiDate, escCell, countMutant,
  collectStats, findReportJson, analyzeSegment, analyze, postIssue,
  parseReuseFromLog, buildReuseMeta, normalizeReuseMeta, readReuseMeta, writeReuseMeta, runReuseMode, parseReuseArgs,
  formatReuseCell, stripAnsi, reuseUnaccountedCount, reuseOriginSuffix,
  REUSE_MODE_FULL, REUSE_MODE_PARTIAL, REUSE_MODE_UNKNOWN, HIGH_REUSE_RATIO,
  CACHE_HIT_PRIMARY, CACHE_HIT_FALLBACK, CACHE_HIT_NONE, mapCacheHitArg, normalizeCacheHitField,
  coveredScore, coveredDenominator, formatCovered, NO_COVERAGE_PLACEHOLDER, validMutantCount, formatTotalCell,
  parseMatrixRunnerConfigs, readMatrixRunnerConfigs, formatSegmentLabel, scoreOf, COMMAND_RUNNER_CONFIG, COMMAND_SEGMENT_MARK,
  parseMatrixTimeouts, readMatrixTimeouts, readTimeoutStats, formatTimeoutLimit, timeoutKindCell, formatTimeoutCell,
  DEFAULT_SEGMENT_TIMEOUT_MS, TIMEOUT_STATS_FILENAME, EXPECTED_SEGMENTS,
  // 历史日报清理（卫生项）：谓词 + 关闭循环
  findClosableDailyIssues, isRealDayKey, closeDailyIssues, MAX_CLOSE_PER_RUN,
  // 固定跟踪 issue（v3.388）：标题常量 + 同日去重锚点/谓词
  TRACKER_ISSUE_TITLE, DAILY_REPORT_TITLE_RE, DAILY_COMMENT_MARKER_PREFIX, findTrackerIssue, withDailyMarker, hasDailyMarker,
  hasDailyComment,
  hasCommentedToday
} = require('./scripts/mutation-report.js')

// 报告文本/文件读取的唯一实现（C5-044）：`run: |` 正文、表格行归一化、fd 读循环原先各有 2–4 份副本
// （规则已分叉），现统一放到 test/_yaml.js。readViaFd = 同一路径只按 fd 访问一次，与
// scripts/mutation-json.js 的 readGuardedBytes（STG-01 修法）同口径，不再「statSync 检查 → readFileSync 使用」。
const { tableRowOf, readViaFd: readAllViaFd } = require('./test/_yaml')
// 段汇总表的行提取（同一实现三处共用）：`复用` 单元格按内容锚定剥掉，其余列逐字比较。
const rowOf = tableRowOf

// 键序比较器：显式码元序（与 `Array#sort` 默认序等价），与 run_mutation.js / test_mutation_ranges.js 的
// byCodeUnit 同口径——不用 localeCompare（collation 随宿主 ICU/locale 变），也不留隐式默认序（Sonar S2871）。
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

// Fixture：3 段（正常 + 错误 + 全被杀）→ 覆盖全部 6 条核心分支
//   1) 段汇总表（正常行）
//   2) 段汇总表（error 行：含 ❌ 前缀）
//   3) 段合计行（含 timeout 计入）
//   4) 存活最多文件 Top 10（按数量降序，含 escCell 处理）
//   5) 存活变异类型分布 Top 15
//   6) 存活变异体清单（>30 时显示"还有 N 个"，否则列全部）
// 附带："无存活变异体"分支（🎉）由含全被杀段的 case2 验证。
const FIXTURE = [
  {
    seg: 'part2',
    total: 20,
    killed: 8,
    survived: 4,
    noCoverage: 2,
    timeout: 6,
    score: 70,
    // 本 PR 新增列：生效上限（矩阵 timeout_ms）+ Timeout 两类取证（守卫落盘的 timeout-stats.json）
    timeoutMs: 300000,
    timeoutStats: { total: 6, hang: 2, hitLimit: 4, other: 0 },
    survivedMutants: [
      { file: 'src/a.js', line: 10, mutator: 'BinaryExpression', replacement: 'a + b' },
      { file: 'src/a.js', line: 20, mutator: 'Block', replacement: 'foo()' },
      { file: 'src/b.js', line: 5, mutator: 'ConditionalExpression', replacement: 'x ? y : z' },
      { file: 'src/c.js', line: 100, mutator: 'StringLiteral', replacement: '"foo"' }
    ]
  },
  { seg: 'part3-broken', error: '缺 mutation-report.json' },
  {
    seg: 'part4-all-killed',
    total: 5,
    killed: 5,
    survived: 0,
    noCoverage: 0,
    timeout: 0,
    score: 100,
    timeoutMs: 60000,
    survivedMutants: []
  }
]

const EMPTY_CASE = [
  {
    seg: 'clean',
    total: 3,
    killed: 3,
    survived: 0,
    noCoverage: 0,
    timeout: 0,
    score: 100,
    timeoutMs: 300000,
    survivedMutants: []
  }
]

// console 段清单**从生产常量推导**（C5-042）：旧写法把段数写死成 9（测试名、注释、循环三处），矩阵扩到
// 12 段后三处一起过期；而 `map.size === EXPECTED_SEGMENTS.length` 抓不住这种漏——`parseMatrixTimeouts`
// 对缺 `timeout_ms` 的段会回落缺省 300000，段数照样对得上（实测：摘掉 console-part10..12 的 timeout_ms，
// 旧套件仍 114/114 全绿）。段名与顺序一律沿 EXPECTED_SEGMENTS，不另立第二份清单。
const CONSOLE_SEGMENTS = EXPECTED_SEGMENTS.filter((seg) => /^console-part\d+$/.test(seg))

// 表下 6 行口径说明（C5-045）：两份快照原先各逐字抄一份（同一段 markdown 在源码里出现 2 次），
// 改一个标点要同步两处、漏一处就红在「另一个快照」上。说明本身是生产 render 的输出，两个快照都必须逐字
// 包含它，所以抽成常量：只有一处可改，语义仍由两个快照的整串比较 + F-5 的接线断言钉住。
// PR-1 双口径：表下必须给出「两列为何不同」的口径说明（NoCoverage > 0 ⇒ covered 剔除该段 NoCoverage）。
const NOTE_COMMON = '> **两种口径**：`分数` = (被杀 + 超时) / **全部**变异体（含 NoCoverage，保守口径）；`covered 口径` = (被杀 + 超时) / (被杀 + 超时 + 存活)（**剔除** NoCoverage，只反映已覆盖部分的检出能力）。`无覆盖` 列即 NoCoverage 计数：某段 NoCoverage > 0 时 covered ≥ 分数（分母更小），**但两列未必不同**——分子（被杀 + 超时）为 0 **且存活 > 0** 时两列都是 0%（例如 1 个存活 + 1 个无覆盖）；NoCoverage = 0 且无其它未计入状态（RuntimeError / CompileError / Ignored / Pending 同样不在 covered 分母里）时两列相等；整段 NoCoverage（分母为 0）时 `covered 口径` 显示 `—`（不显示 NaN / 0%）。\n' +
// 本 PR：Timeout 计入 detected 这句必须留在分数口径说明里（改的是等待上限，不是判据）。
'> **`Timeout` 计入 detected**（`分数` 分子含 timeout）：本改只降低 console 段的**单次等待上限**（见 `超时上限` 列），**不改判据**——上限调低后，「慢但通过」的变异体可能被记为 Timeout 而算作已检出，故 `真挂死` / `上限触发` 两列必须与 `分数` 一起读。\n' +
// 审查 A2 · F-2：夹具没带 runnerConfig ⇒ 走**通用**的 command 档说明（不带段名/计数），
// 但这句话本身不得省略——「runner 看不见覆盖」必须在表下显式声明，否则新列会被读成「不存在未覆盖」。
'> ⚠️ **command 档段（`coverageAnalysis:\'off\'`）的 `无覆盖` 恒为 0 是 runner 语义，不代表已全部覆盖**：这类段的 `covered 口径` 必然等于 `分数`，与 TAP 档段**不同口径**，**跨段比较必须排除**。\n' +
'\n' +
'> **超时三类**：`真挂死` = Timeout 且 statusReason 为空（TimeoutDecorator 杀掉，变异体跑不动）**或** Killed 且 statusReason 命中 `TAP file timeout after` / `TAP file memory limit reached`（per-file 看门狗先触发，tap-runner 记该文件失败）；`上限触发` = Timeout 且 statusReason 以 `Hit limit reached` 开头（tap-runner 的命中上限 `(n/m)`）；其余非空 reason 归第三类 `其他超时`（不在两列里，只在 `超时` 格括号内注明）。⚠️ 看门狗计入的变异体 status 是 Killed、**不在 `超时` 列** ⇒ `真挂死` 可能大于 `超时`，差额就是看门狗先触发的数。取证 = 段 job 的 fail-closed 守卫在**剥离 statusReason 之前**落盘的 `timeout-stats.json`（随 artifact 到汇总 job）；`—` = 该段**有 Timeout 但没有可用取证**（文件缺失/非法/与报告计数不符），**不得读作 0**。\n'

// 「本次矩阵取值」是本段唯一随夹具变化的一行（A 夹具 300s+60s、B 夹具只有 300s），单独参数化；
// 其余 5 行共用 NOTE_COMMON。
function noteTimeoutLimit (values) {
  return '> **本段生效 timeoutMS**（`超时上限` 列）= `mutation.yml` 矩阵的 `timeout_ms`，经 CLI `--timeoutMS` 覆盖配置文件的 300000ms；它只改单次等待上限，**不进缓存身份**、**不改分数口径**。本次矩阵取值：' + values + '（缺省 `300s`）。\n'
}

let pass = 0
let fail = 0
/**
 * 执行一项同步断言并累计通过数量。
 * @param {string} name 测试名称
 * @param {Function} fn 测试函数
 */
function check (name, fn) {
  try { fn(); pass++ } catch (e) { fail++; console.error(`❌ ${name}\n   ${e.message}`); process.exitCode = 1 }
}

check('render 输出快照（含 error 段 + 正常段 + 全被杀段）', () => {
  const expected = '## 🧬 变异测试日报\n' +
'\n' +
'| 段 | 变异体 | 被杀 | 超时 | 存活 | 无覆盖 | 分数 | covered 口径 | 复用 | 真挂死 | 上限触发 | 超时上限 |\n' +
'|---|---|---|---|---|---|---|---|---|---|---|---|\n' +
'| part2 | 20 | 8 | 6 | 4 | 2 | 70% | 77.78% | 未记录 | 2 | 4 | 300s |\n' +
'| part3-broken | ❌ 缺 mutation-report.json | - | - | - | - | - | - | - | - | - | - |\n' +
'| part4-all-killed | 5 | 5 | 0 | 0 | 0 | 100% | 100% | 未记录 | 0 | 0 | 60s |\n' +
'| **合计** | **25** | **13** | **6** | **4** | **2** | **76%** | **82.61%** | **0 段复用** | **2** | **4** | **—** |\n' +
'\n' +
NOTE_COMMON +
noteTimeoutLimit('`300s`、`60s`') +
'\n' +
// PR #158 Qodo Medium / Correctness：夹具没带 reuse 元信息 ⇒ 必须走「没有任何段的复用状态记录」分支。
// 这一段不能省：省掉之后「没记录」与「没复用」在日报里长得完全一样，正是 Qodo 指出的缺陷本身。
'## ♻️ 复用状态（结果是否对应当前测试状态）\n' +
'\n' +
'⚠️ 本次日报**没有任何段的复用状态记录**（reuse.json 缺失或无法解析）⇒ 无法判定哪些段复用了旧结果；**不要把这些段的分数/存活清单当作「本 commit 测试状态」下的结果**。\n' +
'\n' +
'未记录复用状态的段（2）：`part2`、`part4-all-killed`\n' +
'\n' +
'## 存活最多的文件 Top 10\n' +
'\n' +
'| 文件 | 存活变异体数 |\n' +
'|---|---|\n' +
'| `src/a.js` | 2 |\n' +
'| `src/b.js` | 1 |\n' +
'| `src/c.js` | 1 |\n' +
'\n' +
'## 存活变异类型分布 Top 15\n' +
'\n' +
'| 变异类型 | 存活数 |\n' +
'|---|---|\n' +
'| BinaryExpression | 1 |\n' +
'| Block | 1 |\n' +
'| ConditionalExpression | 1 |\n' +
'| StringLiteral | 1 |\n' +
'\n' +
'## 存活变异体（4 个）\n' +
'\n' +
'- `src/a.js:10` BinaryExpression → `a + b`\n' +
'- `src/a.js:20` Block → `foo()`\n' +
'- `src/b.js:5` ConditionalExpression → `x ? y : z`\n' +
'- `src/c.js:100` StringLiteral → `"foo"`\n' +
'\n' +
'> 由 mutation-report.js 自动生成'
  assert.strictEqual(render(FIXTURE), expected)
})

check('render 输出快照（全被杀 → 🎉 无存活变异体分支）', () => {
  const expected = '## 🧬 变异测试日报\n' +
'\n' +
'| 段 | 变异体 | 被杀 | 超时 | 存活 | 无覆盖 | 分数 | covered 口径 | 复用 | 真挂死 | 上限触发 | 超时上限 |\n' +
'|---|---|---|---|---|---|---|---|---|---|---|---|\n' +
'| clean | 3 | 3 | 0 | 0 | 0 | 100% | 100% | 未记录 | 0 | 0 | 300s |\n' +
'| **合计** | **3** | **3** | **0** | **0** | **0** | **100%** | **100%** | **0 段复用** | **0** | **0** | **—** |\n' +
'\n' +
NOTE_COMMON +
noteTimeoutLimit('`300s`') +
'\n' +
'## ♻️ 复用状态（结果是否对应当前测试状态）\n' +
'\n' +
'⚠️ 本次日报**没有任何段的复用状态记录**（reuse.json 缺失或无法解析）⇒ 无法判定哪些段复用了旧结果；**不要把这些段的分数/存活清单当作「本 commit 测试状态」下的结果**。\n' +
'\n' +
'未记录复用状态的段（1）：`clean`\n' +
'\n' +
'## 🎉 无存活变异体！\n' +
'\n' +
'> 由 mutation-report.js 自动生成'
  assert.strictEqual(render(EMPTY_CASE), expected)
})

// ===== 复用状态（PR #158 Qodo Medium / Correctness）===========================================
// Qodo 的原始意见：缓存 key 去掉测试指纹 + coverageAnalysis:'off' 的无条件复用 ⇒ 被复用的段描述的是
// **旧测试套件**，而日报/artifact 把它呈现为「本 commit 的结果」，读者无法分辨。
// 本 PR 的有意取舍是**不恢复测试指纹**（拦不住真根因 + 真全量跑不完 + 当前无分数门禁），但「读者无法
// 分辨」这一层必须处理 ⇒ 让复用**可见**。下列用例锁定这条链路的每一环：
//   ① 判定源（stryker 日志两行，实测原文）；② 落盘（reuse.json，含「无报告不得落盘」这条硬闸门）；
//   ③ 读取与渲染（每段标注 + 高复用提示 + 未记录不得被读成全量）；④ 分数口径零变化。

// 实测原文（本机最小 stryker 工程 + @stryker-mutator/core@10.0.0，--incremental --fileLogLevel info）：
//   全量分支（无 inc 文件）：INFO ProjectReader No incremental result file found at inc.json, a full mutation testing run will be performed.
//   复用分支（inc 在）：INFO IncrementalDiffer Incremental report:\n\tMutants:\t0 files changed (+0 -0)\n\tResult:\t\t10 of 13 mutant result(s) are reused.
const REAL_FULL_LOG = '11:21:25 (8643) INFO ProjectReader No incremental result file found at inc.json, a full mutation testing run will be performed.\n' +
  '11:21:25 (8643) INFO Instrumenter Instrumented 1 source file(s) with 10 mutant(s)\n'
const REAL_REUSE_LOG = '11:21:39 (9070) INFO IncrementalDiffer Incremental report:\n' +
  '\tMutants:\t0 files changed (+0 -0)\n' +
  '\tResult:\t\t10 of 13 mutant result(s) are reused.\n' +
  '11:21:39 (9070) INFO JsonReporter Your report can be found at: file:///x/reports/mutation/mutation.json\n'

check('复用判定：全量分支（实测日志原文）', () => {
  const r = parseReuseFromLog(REAL_FULL_LOG)
  assert.strictEqual(r.mode, REUSE_MODE_FULL)
  assert.match(r.evidence, /No incremental result file found at inc\.json, a full mutation testing run will be performed\./)
})

check('复用判定：复用分支（实测日志原文，含制表符多行）', () => {
  const r = parseReuseFromLog(REAL_REUSE_LOG)
  assert.strictEqual(r.mode, REUSE_MODE_PARTIAL)
  assert.strictEqual(r.reused, 10, '应解析出复用的变异体数')
  assert.strictEqual(r.total, 13, '应解析出本段变异体总数')
})

check('复用判定：10 of 10（全部复用）仍是 partial —— 这是最危险的一种，不得被当成「全量」', () => {
  const r = parseReuseFromLog('\tResult:\t\t10 of 10 mutant result(s) are reused.\n')
  assert.strictEqual(r.mode, REUSE_MODE_PARTIAL)
  assert.strictEqual(r.reused, r.total)
})

check('复用判定：0 of M ⇒ 全量（增量文件在但没有任何结果可复用）', () => {
  const r = parseReuseFromLog('\tResult:\t\t0 of 13 mutant result(s) are reused.\n')
  assert.strictEqual(r.mode, REUSE_MODE_FULL)
  assert.strictEqual(r.reused, 0)
  assert.match(r.note, /增量运行无结果可复用/)
})

check('复用判定：日志是追加写的 ⇒ 必须取最后一次事件（取首个会把上一轮的「全量」当成结论）', () => {
  // 实测：同一份 stryker.log 里三次运行的三行叠在一起（flags: 'a'）
  const appended = REAL_FULL_LOG + REAL_REUSE_LOG
  const r = parseReuseFromLog(appended)
  assert.strictEqual(r.mode, REUSE_MODE_PARTIAL, '最后一次事件是复用 ⇒ 结论必须是复用')
  assert.strictEqual(r.reused, 10)
  // 反向：最后一次是全量（先复用后全量）⇒ 结论必须是全量
  const reversed = REAL_REUSE_LOG + REAL_FULL_LOG
  assert.strictEqual(parseReuseFromLog(reversed).mode, REUSE_MODE_FULL)
})

check('复用判定：消息里的 ANSI 着色（纵深防御）不得让解析失效', () => {
  // **已实测核实（结论与直觉相反，勿照抄「文件日志带 ANSI」的说法）**：chalk.yellowBright 在消息构造时
  // 着色，CI（chalk.level>0）下**消息**确实带 ESC[93m…ESC[39m——本机 `FORCE_COLOR=1` 跑真 stryker 时，
  // stdout 上是 `^[[93m14^[[39m of 14 mutant result(s) are reused.`。但**写文件的 `LoggingEvent.format()`
  // 显式 `.replace(ansiRegex,'')`**（@stryker-mutator/core 的 logging/logging-event.js），只有写 stdout 的
  // formatColorized() 保留颜色 ⇒ 同一实验里 stryker.log 全文件 0 个 ESC 字节。
  // 故本用例锁定的是**纵深防御**（防 stryker 改掉 format()、或有人把 stdout 文本喂进本解析器），
  // 不是当前文件格式的必要条件；stripAnsi 若被误删，本用例仍应红——这正是留着它的意义。
  const esc = String.fromCharCode(27)
  const colored = `${esc}[32m11:21:39 (9070) INFO IncrementalDiffer${esc}[39m Incremental report:\n` +
    `\tResult:\t\t${esc}[93m10${esc}[39m of ${esc}[93m13${esc}[39m mutant result(s) are reused.\n`
  const r = parseReuseFromLog(colored)
  assert.strictEqual(r.mode, REUSE_MODE_PARTIAL, 'ANSI 未剥离会让正则失配 ⇒ 降级成「未记录」')
  assert.strictEqual(r.reused, 10)
  assert.strictEqual(r.total, 13)
  assert.strictEqual(stripAnsi(colored).includes(esc), false, 'stripAnsi 必须剥掉全部转义序列')
  // 真文件日志的形态（无 ANSI）也必须解析成功——两种输入都要过，才不依赖「文件一定带/一定不带颜色」这一前提
  assert.strictEqual(parseReuseFromLog(stripAnsi(colored)).mode, REUSE_MODE_PARTIAL)
})

check('复用判定：无任何记录 / 日志缺失 ⇒ unknown + 原因（绝不猜成全量）', () => {
  for (const empty of ['', undefined, null, 'INFO Stryker nothing to see here\n']) {
    const r = parseReuseFromLog(empty)
    assert.strictEqual(r.mode, REUSE_MODE_UNKNOWN, `输入 ${JSON.stringify(empty)} 应判 unknown`)
    assert.ok(r.reason && r.reason.length > 0, 'unknown 必须带原因（便于排障：是没开 --fileLogLevel info 还是日志缺失）')
  }
})

check('复用判定：自报数字形状异常 ⇒ unknown（不渲染成看似可信的比例）', () => {
  for (const bad of ['\tResult:\t\t5 of 0 mutant result(s) are reused.\n', '\tResult:\t\t9 of 3 mutant result(s) are reused.\n']) {
    const r = parseReuseFromLog(bad)
    assert.strictEqual(r.mode, REUSE_MODE_UNKNOWN, `异常计数 ${JSON.stringify(bad)} 应判 unknown`)
    assert.match(r.reason, /形状异常/)
  }
})

// SonarCloud S1244（浮点精确相等）：复用比例与阈值都是 5/10、4/10 这类确定值，改用**区间**判定。
// 容差 1e-9 远小于任何有意义的口径漂移（这些量都是 0.1 的整数倍），故契约强度不变：
// 0.5 被改成 0.4 / 0.6、连 0.5000000001 都会被这条断言拦住。
const RATIO_EPS = 1e-9
function assertRatio (actual, expected, msg) {
  assert.ok(Math.abs(actual - expected) < RATIO_EPS,
    `${msg}（期望 ${expected}，实际 ${actual}，容差 ${RATIO_EPS}）`)
}

check('buildReuseMeta：阈值边界（复用比例高 = ≥50%）', () => {
  const at = buildReuseMeta('app', '\tResult:\t\t5 of 10 mutant result(s) are reused.\n')
  assert.strictEqual(at.mode, REUSE_MODE_PARTIAL)
  assertRatio(at.reuseRatio, 0.5, '5/10 的复用比例必须是 0.5')
  assert.strictEqual(at.highReuse, true, '恰好 50% 应算「复用比例高」（阈值语义为 ≥）')
  const below = buildReuseMeta('app', '\tResult:\t\t4 of 10 mutant result(s) are reused.\n')
  assert.strictEqual(below.highReuse, false)
  assertRatio(below.reuseRatio, 0.4, '4/10 的复用比例必须是 0.4')
  // 阈值本身也是契约的一部分（日报文案里逐字写着「≥50.00%」）：「逐字」那一半由本文件的 render 用例
  // 单独锁定（`- \`app\`：复用 98/100（98.00%） ⚠️ **复用比例高**（≥50.00%）`），本行只需拦住阈值被改动，
  // 区间判定足以做到（见上方 RATIO_EPS 注释），故同样不用浮点精确相等。
  assertRatio(HIGH_REUSE_RATIO, 0.5, 'HIGH_REUSE_RATIO 必须是 0.5（日报逐字写 ≥50.00%）')
  const full = buildReuseMeta('app', REAL_FULL_LOG, { generatedAt: '2026-09-20T00:00:00.000Z' })
  assert.deepStrictEqual(full, {
    segment: 'app',
    mode: REUSE_MODE_FULL,
    evidence: 'No incremental result file found at inc.json, a full mutation testing run will be performed.',
    generatedAt: '2026-09-20T00:00:00.000Z'
  }, '全量分支不得凭空补 reused/total/highReuse 字段')
})

check('normalizeReuseMeta：形状非法一律降级为「未记录 + 原因」', () => {
  const cases = [
    [null, /顶层不是 JSON 对象/],
    [[], /顶层不是 JSON 对象/],
    [{ mode: 'Bogus' }, /mode 非法/],
    [{ segment: 'other', mode: REUSE_MODE_FULL }, /段名不一致/],
    [{ mode: REUSE_MODE_PARTIAL, reused: 0, total: 10 }, /partial 计数非法/],
    [{ mode: REUSE_MODE_PARTIAL, reused: 11, total: 10 }, /partial 计数非法/],
    [{ mode: REUSE_MODE_PARTIAL, reused: '9', total: 10 }, /partial 计数非法/],
    [{ mode: REUSE_MODE_PARTIAL, total: 10 }, /partial 计数非法/]
  ]
  for (const [raw, re] of cases) {
    const meta = normalizeReuseMeta(raw, 'app')
    assert.strictEqual(meta.mode, REUSE_MODE_UNKNOWN, `${JSON.stringify(raw)} 应判 unknown`)
    assert.match(meta.reason, re)
  }
  // 合法：段名一致 + partial
  const ok = normalizeReuseMeta({ segment: 'app', mode: REUSE_MODE_PARTIAL, reused: 9, total: 10, reuseRatio: 0.9 }, 'app')
  assert.deepStrictEqual(ok, { mode: REUSE_MODE_PARTIAL, reused: 9, total: 10, ratio: 0.9, high: true })
})

check('readReuseMeta：缺文件 / 坏 JSON 一律 unknown（不抛、不伪装成全量）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-reuse-read-'))
  try {
    const miss = readReuseMeta(dir, 'app')
    assert.strictEqual(miss.mode, REUSE_MODE_UNKNOWN)
    assert.match(miss.reason, /缺 reuse\.json/)
    fs.writeFileSync(path.join(dir, 'reuse.json'), '{ not json')
    const broken = readReuseMeta(dir, 'app')
    assert.strictEqual(broken.mode, REUSE_MODE_UNKNOWN)
    assert.match(broken.reason, /无法解析/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('writeReuseMeta：无 mutation.json 时**不得**落盘（保住上传步的 if-no-files-found: error）', () => {
  // 这是本 PR 最容易被顺手改坏的一环：一旦崩溃段也被写出 reuse.json，reports/mutation/ 就不再是空目录，
  // 上传步的 `if-no-files-found: error` 失效，「stryker 没产出报告 ⇒ 段 job 响亮变红」被降级成
  // 「汇总 job 缺段才暴露」（PR #156 有意前移的故障信号）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-reuse-write-'))
  try {
    const log = path.join(dir, 'stryker.log')
    fs.writeFileSync(log, REAL_REUSE_LOG)
    const out = path.join(dir, 'reports', 'mutation', 'reuse.json')
    const r = writeReuseMeta({ segment: 'app', logPath: log, outPath: out, now: new Date('2026-09-20T00:00:00Z') })
    assert.strictEqual(r.written, false, '无 mutation.json ⇒ 不得写 reuse.json')
    assert.strictEqual(fs.existsSync(out), false, '不得留下 reuse.json')
    assert.strictEqual(fs.existsSync(path.dirname(out)), false, '连目录都不该创建（否则上传步同样不再是「无文件」）')
    assert.strictEqual(r.meta.mode, REUSE_MODE_PARTIAL, '跳过写盘不影响已判定出的元信息（便于日志排障）')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('writeReuseMeta：有报告时落盘，且日志缺失 ⇒ unknown 落盘（日报显示「未记录」而非「全量」）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-reuse-write2-'))
  try {
    const out = path.join(dir, 'reports', 'mutation', 'reuse.json')
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(path.join(path.dirname(out), 'mutation.json'), '{"files":{}}')
    // ① 日志在 ⇒ 复用状态如实落盘
    const log = path.join(dir, 'stryker.log')
    fs.writeFileSync(log, REAL_REUSE_LOG)
    const ok = writeReuseMeta({ segment: 'app', logPath: log, outPath: out, now: new Date('2026-09-20T00:00:00Z') })
    assert.strictEqual(ok.written, true)
    const written = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.strictEqual(written.mode, REUSE_MODE_PARTIAL)
    assert.strictEqual(written.reused, 10)
    assert.strictEqual(written.total, 13)
    assert.strictEqual(written.highReuse, true)
    assert.match(written.evidence, /10 of 13 mutant result\(s\) are reused\./, 'evidence 必须留原文（人工可复核判定源）')
    assert.strictEqual(written.generatedAt, '2026-09-20T00:00:00.000Z')
    // ② 日志缺失 ⇒ 仍落盘，但必须是 unknown + 原因（可观测性 fail-soft，绝不伪装成全量）
    fs.rmSync(log)
    const noLog = writeReuseMeta({ segment: 'app', logPath: log, outPath: out, now: new Date('2026-09-20T00:00:00Z') })
    assert.strictEqual(noLog.written, true, '日志缺失不阻止落盘（否则日报该段仍是空白，无法区分「没记录」与「没复用」）')
    const meta2 = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.strictEqual(meta2.mode, REUSE_MODE_UNKNOWN)
    assert.match(meta2.reason, /无法读取日志/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('runReuseMode：参数非法 exit 1（fail-closed，不静默空转），正常 exit 0', () => {
  const io = () => ({ stdout: { write: () => {} }, stderr: { write: () => {} } })
  assert.strictEqual(runReuseMode(['--segment', 'app'], io()), 1, '缺 --log 应 exit 1')
  assert.strictEqual(runReuseMode(['--segment', 'app', '--log'], io()), 1, '--log 缺取值应 exit 1')
  assert.strictEqual(runReuseMode(['--segmnt', 'app', '--log', 'x'], io()), 1, '参数笔误应 exit 1（不得静默按默认值跑）')
  assert.strictEqual(runReuseMode(['--segment', 'app', '--log', 'x', '--extra', 'y'], io()), 1, '未知参数应 exit 1')
  // 正常路径（无报告 ⇒ 跳过写盘，仍 exit 0：复用状态是可观测性，不是门禁）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-reuse-cli-'))
  try {
    const log = path.join(dir, 'stryker.log')
    fs.writeFileSync(log, REAL_REUSE_LOG)
    assert.strictEqual(runReuseMode(['--segment', 'app', '--log', log, '--out', path.join(dir, 'r', 'reuse.json')], io()), 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('render：复用段逐段标注「复用 N/M」，高复用段给出显式提示', () => {
  const out = render([
    { seg: 'app', total: 100, killed: 50, survived: 45, noCoverage: 0, timeout: 5, score: 55, survivedMutants: [], reuse: { mode: REUSE_MODE_PARTIAL, reused: 98, total: 100, ratio: 0.98, high: true } },
    { seg: 'utils', total: 10, killed: 5, survived: 5, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } },
    { seg: 'rules', total: 4, killed: 2, survived: 2, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_UNKNOWN, reason: '缺 reuse.json' } }
  ])
  assert.ok(out.includes('| app | 100 | 50 | 5 | 45 | 0 | 55% | 55% | 复用 98/100 |'), `app 行应标注复用数：\n${out}`)
  assert.ok(out.includes('| utils | 10 | 5 | 0 | 5 | 0 | 50% | 50% | 全量 |'), '全量段应标「全量」')
  assert.ok(out.includes('| rules | 4 | 2 | 0 | 2 | 0 | 50% | 50% | 未记录 |'), '无元信息应标「未记录」')
  assert.ok(out.includes('| **合计** | **114** | **57** | **5** | **52** | **0** | **54.39%** | **54.39%** | **1 段复用** |'), `合计行应给出复用段数：\n${out}`)
  assert.ok(out.includes('## ♻️ 复用状态（结果是否对应当前测试状态）'), '必须有独立的复用状态小节')
  assert.ok(out.includes('本次日报含未重算的结果'), '有复用段时必须给出显式警示')
  // 机制括注必须限定到 command 档（独立复核发现：原措辞把 `coverageAnalysis:'off'` 的无条件复用说成通用机制，
  // 而该警示会连同 TAP 段一起列出——TAP 是 perTest、有覆盖信息、不走这条分支，见 AGENTS.md/issue #170）。
  assert.ok(out.includes('**command 档**才会在 `coverageAnalysis:\'off\'` 下'),
    `机制括注必须限定到 command 档（TAP 段不走无条件复用）：\n${out}`)
  assert.ok(out.includes('- `app`：复用 98/100（98.00%） ⚠️ **复用比例高**（≥50.00%）'), '高复用段必须点名')
  assert.ok(out.includes('另有 1 段没有复用状态记录'), '未记录的段必须单独点名')
  assert.ok(out.includes('不要假定它们是全量重算'), '「未记录」不得被读者读成「全量」')
})

check('render：全部全量 ⇒ 明确写出「对应本 commit 的测试状态」', () => {
  const out = render([
    { seg: 'a', total: 2, killed: 1, survived: 1, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } },
    { seg: 'b', total: 2, killed: 2, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  assert.ok(out.includes('本轮 2 段全部全量重算（无复用）⇒ 分数与存活清单对应本 commit 的测试状态。'), `应给出全量结论：\n${out}`)
  assert.ok(!out.includes('含未重算的结果'), '无复用段时不得出现复用警示')
})

// C10-022（audit38 · P2）：判据缺 `unknown.length === usable.length`。
// 旧实现在「2 段全量 + 1 段未记录」时也走「本次日报没有任何段的复用状态记录」分支——而 2 段明明有记录，
// 且它只列未记录的那 1 段，与同函数末行「其余 2 段本轮为全量重算（共 3 段：0 段含复用、1 段未记录）」
// 自相矛盾（对外日报里的事实错误）。「没有任何段」只允许在**所有**可用段都未记录时出现。
check('render：全量 + 未记录混合时不得宣称「没有任何段的复用状态记录」（C10-022）', () => {
  const full = (seg) => ({ seg, total: 2, killed: 2, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } })
  const unknown = { seg: 'rules', total: 2, killed: 1, survived: 1, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_UNKNOWN, reason: '缺 reuse.json' } }
  const out = render([full('a'), full('b'), unknown])
  assert.ok(!out.includes('没有任何段的复用状态记录'),
    `2 段有复用记录时不得说「没有任何段」：\n${out}`)
  assert.ok(out.includes('另有 1 段没有复用状态记录'), `未记录的 1 段必须走增量分支点名：\n${out}`)
  // 文案里的段数必须与真正列出的段数一致（旧实现写「没有任何段」却只列 1 段）
  const unknownLine = out.split('\n').find(l => l.includes('另有 1 段没有复用状态记录'))
  assert.strictEqual((unknownLine.match(/`[^`]+`/g) || []).length, 1,
    `「另有 1 段」必须恰好点名 1 段，实际：${unknownLine}`)
  assert.ok(out.includes('其余 2 段本轮为全量重算（共 3 段：0 段含复用、1 段未记录）。'),
    `末行必须如实给出「其余 2 段全量重算」（旧实现只在这句里出现，却与上面互斥）：\n${out}`)
})

check('render：全部段都未记录时仍须说「没有任何段的复用状态记录」并逐段点名（C10-022 边界）', () => {
  const unknown = (seg) => ({ seg, total: 1, killed: 1, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [], reuse: { mode: REUSE_MODE_UNKNOWN, reason: '缺 reuse.json' } })
  const out = render([unknown('a'), unknown('b')])
  assert.ok(out.includes('没有任何段的复用状态记录'), `全部未记录时该结论才成立：\n${out}`)
  const listed = out.split('\n').find(l => l.startsWith('未记录复用状态的段（2）：'))
  assert.ok(listed, `必须给出未记录段清单（2 段）：\n${out}`)
  assert.strictEqual((listed.match(/`[^`]+`/g) || []).length, 2, `清单段数必须与「2 段」一致，实际：${listed}`)
})

check('render：全量 + 未记录 + 复用混合时三类计数互斥且段数自洽（C10-022 边界）', () => {
  const out = render([
    { seg: 'a', total: 2, killed: 2, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } },
    { seg: 'b', total: 4, killed: 2, survived: 2, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_PARTIAL, reused: 2, total: 4, ratio: 0.5, high: true } },
    { seg: 'c', total: 2, killed: 1, survived: 1, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_UNKNOWN, reason: '缺 reuse.json' } }
  ])
  assert.ok(!out.includes('没有任何段的复用状态记录'), `有复用段时不得说「没有任何段」：\n${out}`)
  assert.ok(out.includes('- `b`：复用 2/4（50.00%）'), `含复用段必须逐段标注：\n${out}`)
  assert.ok(out.includes('另有 1 段没有复用状态记录'), `未记录段必须单列：\n${out}`)
  assert.ok(out.includes('其余 1 段本轮为全量重算（共 3 段：1 段含复用、1 段未记录）。'),
    `三类计数必须互斥且合计为 3 段：\n${out}`)
})

// C10-023（audit38 · P2）：全段 RuntimeError/CompileError 时 countMutant 只抬 total、四个桶全 0，
// analyzeSegment 不报错（只拦 total===0），render 因 allSurvived 为空输出「🎉 无存活变异体！」——
// 而 report job 是 `if: always()`，守卫变红也照发日报 ⇒ 读到的是「全绿」。这里锁死：没有有效变异体
// （killed+timeout+survived+noCoverage === 0）的段必须被点名，且**不得**出现任何绿话术。
check('render：全 RuntimeError 段不得输出「无存活变异体」绿话术（C10-023）', () => {
  const out = render([
    { seg: 'app', total: 5, killed: 0, survived: 0, noCoverage: 0, timeout: 0, score: 0, runtimeError: 5, compileError: 0, survivedMutants: [] }
  ])
  assert.ok(!out.includes('🎉'), `全 RuntimeError 时不得出现 🎉：\n${out}`)
  assert.ok(!out.includes('无存活变异体！'), `不得把「没有结果」说成「没有存活变异体」：\n${out}`)
  assert.ok(out.includes('无有效变异体'), `必须点名「无有效变异体」：\n${out}`)
  assert.ok(out.includes('本段不构成判据'), `必须明说不构成判据：\n${out}`)
  assert.match(out, /RuntimeError 5/, `必须给出 RuntimeError 计数：\n${out}`)
  // 变异体列的括号披露：读者在表里就能看到 5 个变异体里有 5 个是 RuntimeError
  assert.ok(out.includes('| app | 5（RE 5） |'), `变异体列必须披露不可计入状态：\n${out}`)
  // 结构断言：说明文字不得插在表格中间——合计行必须**紧接**段行（放错位置会把表格截断，
  // 合计行变成游离行；本组实现的第一版正是踩了这个坑，靠这条断言锁住）
  assert.ok(/\| app \|[^\n]*\n\| \*\*合计\*\* \|/.test(out), `合计行必须紧跟段行（表格不得被说明文字截断）：\n${out}`)
  assert.ok(out.includes('`变异体` 列括号 = 不可计入状态'), '括号口径必须在表后解释')
  assert.ok(out.indexOf('`变异体` 列括号 = 不可计入状态') > out.indexOf('| **合计** |'), '说明文字必须在合计行之后')
})

check('render：部分段全 RuntimeError + 部分段全被杀时仍不得说「无存活变异体」（C10-023 混合边界）', () => {
  const out = render([
    { seg: 'utils', total: 3, killed: 3, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [] },
    { seg: 'app', total: 4, killed: 0, survived: 0, noCoverage: 0, timeout: 0, score: 0, runtimeError: 3, compileError: 1, survivedMutants: [] }
  ])
  assert.ok(!out.includes('🎉'), `有段无有效变异体时不得给绿话术：\n${out}`)
  assert.ok(!out.includes('无存活变异体！'), `不得让读者以为全部变异体都被检出：\n${out}`)
  assert.ok(out.includes('无有效变异体的段'), `必须给出专门小节：\n${out}`)
  assert.ok(out.includes('- `app`：变异体 4 个（RuntimeError 3 / CompileError 1），有效变异体 0'), `必须逐段给出计数：\n${out}`)
  assert.ok(out.includes('不得读作「全部变异体被检出」'), `必须堵死「全绿」误读：\n${out}`)
})

check('render：有效变异体 > 0 且无存活时仍保留原有 🎉 分支（C10-023 非回归）', () => {
  const out = render([
    { seg: 'utils', total: 3, killed: 3, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [] }
  ])
  assert.ok(out.includes('## 🎉 无存活变异体！'), `真正的全被杀仍走原分支：\n${out}`)
  assert.ok(!out.includes('无有效变异体'), `不得在正常段上误加警示：\n${out}`)
})

check('validMutantCount：只数四个可计入桶（RuntimeError/CompileError 不算有效）', () => {
  assert.strictEqual(validMutantCount({ killed: 1, timeout: 2, survived: 3, noCoverage: 4 }), 10)
  assert.strictEqual(validMutantCount({ total: 5, runtimeError: 5 }), 0, '全 RuntimeError ⇒ 0 个有效变异体')
  assert.strictEqual(validMutantCount({}), 0)
  assert.strictEqual(validMutantCount(null), 0)
})

// ===== sticky 分支 / 计数口径不符（本代理补：前任漏掉的「N/M 只是下界」这一层）=================
// 实测依据（本机最小 stryker 工程 + @stryker-mutator/core@10.0.0，src.js 内容不变）：
//   `--mutate "src.js:1-4"` 跑一次 ⇒ 再用 `--mutate "src.js:1-3"`（范围收窄，缓存 key 不含范围 ⇒ 旧 inc 命中）
//   ⇒ 日志 `Result:\t\t6 of 6 mutant result(s) are reused.`，报告里却有 8 个变异体；多出的 2 个是第 4 行
//   （已不在当前范围）的旧变异体，status 沿用旧运行，且既不计入 N 也不计入 M。对照组（删 inc 全量跑）恰好 6 个。
// 前任的实现只信 N/M ⇒ 这种段的 `N/M` 被当作旧结果占比的**全部**，实际只是下界。这里锁定交叉校验。
check('reuseUnaccountedCount：只在可比且不一致时返回差值（口径一致/不可比一律 null）', () => {
  assert.strictEqual(reuseUnaccountedCount({ total: 8, reuse: { mode: REUSE_MODE_PARTIAL, reused: 6, total: 6 } }), 2, '报告多 2 个 ⇒ +2')
  assert.strictEqual(reuseUnaccountedCount({ total: 5, reuse: { mode: REUSE_MODE_PARTIAL, reused: 5, total: 6 } }), -1, '报告比口径还少 ⇒ -1')
  assert.strictEqual(reuseUnaccountedCount({ total: 6, reuse: { mode: REUSE_MODE_PARTIAL, reused: 6, total: 6 } }), null, '一致 ⇒ null')
  // 「全量」也有 M（0 of M 分支带 total）⇒ 同样参与比对；真全量（无 inc 文件）没有 total ⇒ 不可比
  assert.strictEqual(reuseUnaccountedCount({ total: 8, reuse: { mode: REUSE_MODE_FULL, reused: 0, total: 6 } }), 2, '0 of M 也要比')
  assert.strictEqual(reuseUnaccountedCount({ total: 8, reuse: { mode: REUSE_MODE_FULL } }), null, '无 M ⇒ 不可比')
  assert.strictEqual(reuseUnaccountedCount({ total: 8, reuse: { mode: REUSE_MODE_UNKNOWN, reason: 'x' } }), null, '未记录 ⇒ 不可比')
  assert.strictEqual(reuseUnaccountedCount({ total: 8 }), null, '无 reuse ⇒ 不可比')
  assert.strictEqual(reuseUnaccountedCount(null), null)
})

check('render：计数口径不符必须点名，且不得把该段并进「全量重算」', () => {
  const out = render([
    { seg: 'app', total: 8, killed: 4, survived: 4, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_PARTIAL, reused: 6, total: 6, ratio: 1, high: true } },
    { seg: 'utils', total: 3, killed: 3, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  assert.ok(out.includes('复用口径与报告不一致 ⇒ 上列/下列比例只是下界'), `必须点出口径不符：\n${out}`)
  assert.ok(out.includes('- `app`：报告 8 个变异体 vs 日志复用口径 6 个（多 2 个未计入）'), '必须给出具体差值')
  assert.ok(out.includes('不计入 N 也不计入 M'), '必须解释 sticky 分支为何不被计数')
  // 末行必须是**互斥**口径（本代理在端到端验证时实测到旧公式给出「其余 -1 段」）：app 既含复用又口径不符，
  // 只能算进「含复用」一次；四类之和恒等于段数。
  assert.ok(out.includes('其余 1 段本轮为全量重算（共 2 段：1 段含复用、0 段未记录）。'),
    `末行计数必须互斥且不得为负：\n${out}`)
  assert.ok(!/其余 -\d+ 段/.test(out), '不得出现负数段数')
  // 表格：partial 段仍显示复用数（口径细节在小节里）；不新增第四态
  assert.ok(out.includes('| app | 8 | 4 | 0 | 4 | 0 | 50% | 50% | 复用 6/6 |'), '表格保持三态')
})

check('render：**0 of M 且有未计入变异体**时不得宣称「全部全量重算」（前任会在这里给出假结论）', () => {
  // 这是本代理补的关键反例：partial=0 且 unknown=0 时，前任无条件走「本轮 N 段全部全量重算（无复用）
  // ⇒ 分数与存活清单对应本 commit 的测试状态」——但 reuse.total=6 而报告有 8 个变异体，
  // 多出的 2 个正是旧状态，结论就是错的。
  const out = render([
    { seg: 'rules', total: 8, killed: 5, survived: 3, noCoverage: 0, timeout: 0, score: 62.5, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL, reused: 0, total: 6, ratio: 0 } }
  ])
  assert.ok(!out.includes('全部全量重算（无复用）⇒ 分数与存活清单对应本 commit 的测试状态'),
    `有未计入变异体时不得给出「对应本 commit 测试状态」的结论：\n${out}`)
  assert.ok(out.includes('- `rules`：报告 8 个变异体 vs 日志复用口径 6 个（多 2 个未计入）'), `必须点名：\n${out}`)
  assert.ok(out.includes('复用口径与报告不一致'), '必须出现口径不符小节')
  // 表格里这一格也**不得**写「全量」——报告里确实还有旧变异体，写「全量」就是本 PR 要消灭的那种误导
  assert.ok(out.includes('| rules | 8 | 5 | 0 | 3 | 0 | 62.5% | 62.5% | 全量(口径不符) |'), `表格单元格必须标注口径不符：\n${out}`)
  assert.ok(out.includes('其余 0 段本轮为全量重算（共 1 段：0 段含复用、0 段未记录、1 段标为全量但复用口径与报告不一致）。'),
    `末行不得把该段算作全量重算：\n${out}`)
})

check('render：口径不符**不改变**任何分数/统计口径（与只加一列同口径）', () => {
  const base = [
    { seg: 'app', total: 8, killed: 4, survived: 4, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [] },
    { seg: 'utils', total: 2, killed: 2, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [] }
  ]
  const withMismatch = base.map((r, i) => ({ ...r, reuse: i === 0 ? { mode: REUSE_MODE_PARTIAL, reused: 6, total: 6, ratio: 1, high: true } : { mode: REUSE_MODE_FULL } }))
  // 只摘掉 `复用` 单元格（按内容锚定），不摘后面的新增列：`$` 行尾锚点已去掉——
  // `真挂死/上限触发/超时上限` 三列追加在 `复用` 之后，行尾不再是复用列。
  const a = render(base)
  const b = render(withMismatch)
  assert.strictEqual(rowOf(a, 'app'), rowOf(b, 'app'), '分数行不得因口径不符而变化')
  assert.ok(a.includes('| **合计** | **10** | **6** | **0** | **4** | **0** | **60%** | **60%** |'), '合计统计值不得变化')
  assert.ok(b.includes('| **合计** | **10** | **6** | **0** | **4** | **0** | **60%** | **60%** |'), '合计统计值不得变化')
})

check('render：复用元信息**不改变**任何分数/统计口径（只多一列）', () => {
  const base = [
    { seg: 'app', total: 100, killed: 50, survived: 45, noCoverage: 0, timeout: 5, score: 55, survivedMutants: [] },
    { seg: 'utils', total: 10, killed: 5, survived: 5, noCoverage: 0, timeout: 0, score: 50, survivedMutants: [] }
  ]
  const withReuse = base.map((r, i) => ({ ...r, reuse: i === 0 ? { mode: REUSE_MODE_PARTIAL, reused: 100, total: 100, ratio: 1, high: true } : { mode: REUSE_MODE_FULL } }))
  // 分数行与合计行必须逐字相同（本 PR 明确不改 (killed+timeout)/total 口径）
  // 只摘掉 `复用` 单元格（按内容锚定），不摘后面的新增列：`$` 行尾锚点已去掉——
  // `真挂死/上限触发/超时上限` 三列追加在 `复用` 之后，行尾不再是复用列。
  const a = render(base)
  const b = render(withReuse)
  assert.strictEqual(rowOf(a, 'app'), rowOf(b, 'app'), '同一统计下分数行必须一致（复用只增加标注）')
  assert.strictEqual(rowOf(a, 'utils'), rowOf(b, 'utils'))
  assert.ok(a.includes('| **合计** | **110** | **55** | **5** | **50** | **0** | **54.55%** | **54.55%** |'), '合计行统计值不得变化')
  assert.ok(b.includes('| **合计** | **110** | **55** | **5** | **50** | **0** | **54.55%** | **54.55%** |'), '合计行统计值不得变化')
})

// ===== 溯源三态（v3.276 续 · issue #167）=====================================================
// 缺陷：日报只有「复用 N/M」，读者无法区分「主 key 命中（hashFiles 覆盖的输入真没变）」与
// 「兜底缓存复原（输入变了却没重算）」。实测案例 run 35775812104（issue #167）：19/19 段 100% 复用，
// 其中依赖 fast-check 4.10.0→4.10.1 的变化被兜底缓存吞掉、从未重算，而日报完全看不出来。
// 下列用例逐条锁定：字段归一（缺失/非法一律 undefined）、表格后缀（只改 fallback）、渲染三种溯源后缀、
// fallback 专用小节、none+partial 矛盾点名、末行兜底计数，以及「字段缺失 ≠ 主 key 命中」这条关键否定。

check('mapCacheHitArg/normalizeCacheHitField：只认三态，缺失或非法一律 undefined（不抛）', () => {
  // 期望值用**字面量**而非实现导出的 CACHE_HIT_* 常量（独立审查 R4-F8）：用常量做期望等于
  // 「改常量即改契约」——常量到 'primary'/'fallback'/'none' 的映射只由另一个文件锁定。
  assert.strictEqual(mapCacheHitArg('true'), 'primary')
  assert.strictEqual(mapCacheHitArg('false'), 'fallback')
  assert.strictEqual(mapCacheHitArg('none'), 'none')
  for (const bad of [undefined, null, '', 'yes', 'PRIMARY', 'True', 'primary', 1, true, 0]) {
    assert.strictEqual(mapCacheHitArg(bad), undefined, `CLI 取值 ${JSON.stringify(bad)} 不得映射成三态`)
  }
  for (const v of ['primary', 'fallback', 'none']) assert.strictEqual(normalizeCacheHitField(v), v)
  for (const bad of [undefined, null, '', 'yes', 'PRIMARY', 'True', 1, true, {}]) {
    assert.strictEqual(normalizeCacheHitField(bad), undefined, `reuse.json 的 cacheHit=${JSON.stringify(bad)} 必须降级为 undefined`)
  }
})

check('normalizeReuseMeta：cacheHit 缺失/非法降级为 undefined 且**不影响 mode 判定**', () => {
  for (const raw of [CACHE_HIT_PRIMARY, CACHE_HIT_FALLBACK, CACHE_HIT_NONE]) {
    const partial = normalizeReuseMeta({ segment: 'app', mode: REUSE_MODE_PARTIAL, reused: 9, total: 10, cacheHit: raw }, 'app')
    assert.strictEqual(partial.mode, REUSE_MODE_PARTIAL, 'cacheHit 不得影响 mode 判定')
    assert.strictEqual(partial.cacheHit, raw, '合法三态必须原样带出')
  }
  // 字段缺失 ⇒ 不得凭空补（保持旧形状，向后兼容旧 artifact）
  const missing = normalizeReuseMeta({ segment: 'app', mode: REUSE_MODE_PARTIAL, reused: 9, total: 10 }, 'app')
  assert.strictEqual(missing.mode, REUSE_MODE_PARTIAL)
  assert.ok(!('cacheHit' in missing), '字段缺失时不得补出 cacheHit（否则旧 artifact 会被读成某个具体来源）')
  // 非法取值 ⇒ undefined，但 mode/计数照旧（既不抛、也不影响 mode）
  for (const bad of ['yes', 'PRIMARY', 'true', 'True', 1, true, {}, null, '']) {
    const m = normalizeReuseMeta({ segment: 'app', mode: REUSE_MODE_PARTIAL, reused: 9, total: 10, cacheHit: bad }, 'app')
    assert.strictEqual(m.mode, REUSE_MODE_PARTIAL, `cacheHit=${JSON.stringify(bad)} 不得影响 mode 判定`)
    assert.strictEqual(m.cacheHit, undefined, `cacheHit=${JSON.stringify(bad)} 必须降级为 undefined`)
  }
  // full 分支同样只认三态
  assert.strictEqual(normalizeReuseMeta({ mode: REUSE_MODE_FULL, cacheHit: CACHE_HIT_FALLBACK }, 'app').cacheHit, CACHE_HIT_FALLBACK)
  assert.strictEqual(normalizeReuseMeta({ mode: REUSE_MODE_FULL, cacheHit: 'yes' }, 'app').cacheHit, undefined)
})

check('formatReuseCell：仅 partial+fallback 加「·兜底」，其余情形一字不改', () => {
  const partial = (cacheHit) => ({ mode: REUSE_MODE_PARTIAL, reused: 8, total: 10, cacheHit })
  assert.strictEqual(formatReuseCell(partial(CACHE_HIT_FALLBACK), 10), '复用 8/10·兜底')
  assert.strictEqual(formatReuseCell(partial(CACHE_HIT_PRIMARY), 10), '复用 8/10')
  assert.strictEqual(formatReuseCell(partial(CACHE_HIT_NONE), 10), '复用 8/10')
  assert.strictEqual(formatReuseCell(partial(undefined), 10), '复用 8/10')
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_FULL, cacheHit: CACHE_HIT_FALLBACK }, 10), '全量', 'full 段不得因 cacheHit 改文案')
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_UNKNOWN, cacheHit: CACHE_HIT_FALLBACK }, 10), '未记录')
  assert.strictEqual(formatReuseCell(null, 10), '未记录')
})

check('reuseOriginSuffix：三种溯源后缀逐字（primary / fallback / 其余）', () => {
  assert.strictEqual(reuseOriginSuffix({ cacheHit: CACHE_HIT_PRIMARY }), '（主 key 命中：hashFiles 覆盖的输入未变）')
  assert.strictEqual(reuseOriginSuffix({ cacheHit: CACHE_HIT_FALLBACK }), '（**兜底复原**：主 key 未命中，结果 = 旧缓存 + 按内容差分复用）')
  assert.strictEqual(reuseOriginSuffix({ cacheHit: CACHE_HIT_NONE }), '（复用来源未记录）')
  assert.strictEqual(reuseOriginSuffix({}), '（复用来源未记录）')
  assert.strictEqual(reuseOriginSuffix(null), '（复用来源未记录）')
})

// partial 段夹具（复用 8/10、比例 80% ⇒ 触发「复用比例高」分支）；cacheHit 为 undefined 时**不写**该字段。
const partialSeg = (seg, cacheHit, over = {}) => ({
  seg,
  total: 10,
  killed: 5,
  survived: 5,
  noCoverage: 0,
  timeout: 0,
  score: 50,
  survivedMutants: [],
  reuse: { mode: REUSE_MODE_PARTIAL, reused: 8, total: 10, ratio: 0.8, high: true, ...(cacheHit === undefined ? {} : { cacheHit }) },
  ...over
})

// 低/边界复用比例夹具：**有意不写 `high` 字段** ⇒ 只能走 render 里的 `ratio >= HIGH_REUSE_RATIO`
// **兜底分支**。该分支在生产路径上不可达——生产里 `reuse.high` 一律由 `normalizeReuseMeta` 给出
// （`high: ratio >= HIGH_REUSE_RATIO`），故本夹具只锁「防御纵深」；阈值本身的**生产路径锁**是紧随其后的
// normalizeReuseMeta 用例（独立审查 V2 · G1：把实现改成 `high: true` 时两侧曾都存活）。
const lowRatioSeg = (seg, reused, total) => partialSeg(seg, undefined, {
  reuse: { mode: REUSE_MODE_PARTIAL, reused, total, ratio: reused / total }
})

check('render：复用比例 <50% 不得打「复用比例高」，恰好 50% 必须打（阈值两侧都有判别力）', () => {
  // 反例靶子（独立审查 R4-F4）：此前所有新夹具恒 80% 复用 ⇒ 把 `const high = true` 写死
  // （低复用段也无条件打提示）的变异**全绿**。这里从阈值两侧各取一个反例。
  // ⚠️ 本用例走的是 render 的**兜底分支**（夹具不写 `high`）；生产里 `high` 由 normalizeReuseMeta 决定
  // ⇒ 阈值在生产路径上的判别力由下一条用例负责，别把这条读成生产路径的锁。
  const low = render([lowRatioSeg('app', 2, 10)])
  assert.ok(low.includes('- `app`：复用 2/10（20.00%）'), `低复用段必须照示真实比例：\n${low}`)
  assert.ok(!low.includes('复用比例高'), `20% 复用不得打「复用比例高」提示：\n${low}`)
  // 边界：恰好 50% 必须打（buildReuseMeta/normalizeReuseMeta 的口径同为 ≥）
  const edge = render([lowRatioSeg('app', 5, 10)])
  assert.ok(edge.includes('- `app`：复用 5/10（50.00%） ⚠️ **复用比例高**（≥50.00%）（复用来源未记录）'),
    `恰好 50% 必须打「复用比例高」：\n${edge}`)
})

check('normalizeReuseMeta：复用比例高阈值（≥50%）的**生产路径**锁，两侧都可判别（独立审查 V2 · G1）', () => {
  // 为什么必须单开一条：`render` 只在 `reuse.high` **缺失**时才回落到 `ratio >= HIGH_REUSE_RATIO`，
  // 而生产里 `high` 一律由本函数给出（`scripts/mutation-report.js` 的 partial 分支）⇒ 只测 render
  // 的兜底分支时，把该处写死成 `high: true`（或 `high: false`）两侧都存活（V2 实测）。
  // 期望值用**字面量** `false`/`true`（R4-F8）：不得用实现常量或 `reused/total >= …` 之类的表达式复述实现。
  const meta = (reused, total) => normalizeReuseMeta({ segment: 'app', mode: REUSE_MODE_PARTIAL, reused, total }, 'app')
  assert.strictEqual(meta(2, 10).high, false, '20% ⇒ 不得标为复用比例高')
  assert.strictEqual(meta(4, 10).high, false, '40%（贴边）⇒ 不得标为复用比例高')
  assert.strictEqual(meta(5, 10).high, true, '恰好 50% ⇒ 必须标为复用比例高（阈值是 ≥）')
  assert.strictEqual(meta(6, 10).high, true, '60%（贴边）⇒ 必须标为复用比例高')
  // 阈值紧下侧再取一点：上面四点只把阈值夹在 (0.4, 0.5]，把比较写成区间内的魔数（如 `ratio >= 0.45`）
  // 会全部存活（独立验证 V2b 实测）⇒ 补 49% 与另一种分母的 50% 两点，夹死 (0.4, 0.5) 区间。
  assert.strictEqual(meta(49, 100).high, false, '49%（阈值紧下侧）⇒ 不得标为复用比例高')
  assert.strictEqual(meta(50, 100).high, true, '恰好 50%（另一种分母）⇒ 必须标为复用比例高（阈值是 ≥）')
})

check('render 溯源三态 · primary：行尾标「主 key 命中」，无兜底小节/矛盾点名，末行逐字不变', () => {
  const out = render([partialSeg('app', CACHE_HIT_PRIMARY)])
  assert.ok(out.includes('- `app`：复用 8/10（80.00%） ⚠️ **复用比例高**（≥50.00%）（主 key 命中：hashFiles 覆盖的输入未变）'),
    `primary 段行尾必须逐字给出主 key 命中溯源：\n${out}`)
  assert.ok(!out.includes('主 key 未命中却仍在复用'), 'primary 段不得触发兜底小节')
  assert.ok(!out.includes('复用溯源与复用计数自相矛盾'), 'primary 段不得触发矛盾点名')
  assert.ok(!out.includes('由兜底缓存复原'), '无兜底段时末行不得追加兜底计数')
  assert.ok(out.includes('其余 0 段本轮为全量重算（共 1 段：1 段含复用、0 段未记录）。'),
    `无兜底段时末行必须逐字保持旧形状：\n${out}`)
  assert.ok(out.includes('| app | 10 | 5 | 0 | 5 | 0 | 50% | 50% | 复用 8/10 |'), 'primary 段表格不得加后缀')
})

check('render 溯源三态 · fallback：专用小节点名 + 表格「·兜底」+ 末行兜底计数', () => {
  const out = render([partialSeg('app', CACHE_HIT_FALLBACK), partialSeg('utils', CACHE_HIT_PRIMARY), partialSeg('rules')])
  assert.ok(out.includes('- `app`：复用 8/10（80.00%） ⚠️ **复用比例高**（≥50.00%）（**兜底复原**：主 key 未命中，结果 = 旧缓存 + 按内容差分复用）'),
    `fallback 段行尾必须逐字给出兜底复原溯源：\n${out}`)
  assert.ok(out.includes('⚠️ **下列段主 key 未命中却仍在复用 ⇒ 本段不是全量重算**：主 key 未命中说明 `hashFiles` 覆盖的输入已变化（或缓存已过期/被逐出），而这些段仍在沿用旧缓存的 killed/survived（增量差分只保证被复用变异体所在的**文件内容**未变，不保证依赖等全局输入未变；依赖已进兜底前缀 ⇒ 依赖变化不会再落到这里）：'),
    `fallback 段必须触发专用小节（首行逐字）：\n${out}`)
  assert.ok(out.includes('\n- `app`：复用 8/10（80.00%）\n'), '兜底小节必须逐段点名（段名 + 复用 N/M（x%））')
  assert.ok(out.includes('| app | 10 | 5 | 0 | 5 | 0 | 50% | 50% | 复用 8/10·兜底 |'), `表格必须加「·兜底」：\n${out}`)
  assert.ok(out.includes('其余 0 段本轮为全量重算（共 3 段：3 段含复用、0 段未记录、其中 1 段由兜底缓存复原（主 key 未命中））。'),
    `末行必须追加兜底计数且四类互斥计数不变：\n${out}`)
})

check('render 溯源三态 · none+partial：矛盾点名出现，且不得误触发兜底小节', () => {
  const out = render([partialSeg('app', CACHE_HIT_NONE)])
  assert.ok(out.includes('（复用来源未记录）'), 'none 段行尾给出「复用来源未记录」文案')
  assert.ok(out.includes('⚠️ 复用溯源与复用计数自相矛盾（cache-hit=none 却记录了复用 N/M）——接线可能坏了：'),
    `none+partial 必须触发矛盾点名（首行逐字）：\n${out}`)
  assert.ok(out.includes('\n- `app`\n'), '矛盾点名必须逐段列出段名')
  assert.ok(!out.includes('主 key 未命中却仍在复用'), 'none ≠ fallback ⇒ 不得触发兜底小节')
  assert.ok(!out.includes('由兜底缓存复原'), 'none ≠ fallback ⇒ 末行不得追加兜底计数')
})

check('render 溯源三态 · 字段缺失：显示「复用来源未记录」，**不得**被读成「主 key 命中」', () => {
  const out = render([partialSeg('app')])
  assert.ok(out.includes('（复用来源未记录）'), '字段缺失必须显示「复用来源未记录」')
  assert.ok(!out.includes('主 key 命中'), '字段缺失绝不能被渲染成主 key 命中（旧 artifact 兼容的关键否定）')
  assert.ok(!out.includes('由兜底缓存复原'), '字段缺失不得被读成兜底复原')
  assert.ok(!out.includes('复用溯源与复用计数自相矛盾'), '字段缺失不是 none ⇒ 不得触发矛盾点名')
  // 旧 artifact（无 cacheHit）的表格文案必须与本次改动前逐字一致
  assert.ok(out.includes('| app | 10 | 5 | 0 | 5 | 0 | 50% | 50% | 复用 8/10 |'), '字段缺失时表格文案不得变化')
})

check('render 溯源三态 · full 段即使带 cacheHit=fallback 也不得触发溯源渲染（只谈 partial）', () => {
  // 反例靶子（独立审查 R4-F1）：早期夹具**只有 1 个 full 段**，先命中「本轮 1 段全部全量重算（无复用）」
  // 的早退分支 ⇒ `fallback` 分组根本走不到，把实现的 `partial.filter(...)` 改成 `usable.filter(...)`
  // （变异 S）后本用例曾**全绿**（85/85）——断言结构上不可能红。现改为**混合夹具**：
  // ① 一个 `mode:'full'` 且 `cacheHit:'fallback'` 的段；② 真的会触发兜底分组的 partial+fallback 段。
  const fullFallback = { seg: 'app', total: 10, killed: 10, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL, cacheHit: CACHE_HIT_FALLBACK } }
  const out = render([fullFallback, partialSeg('utils', CACHE_HIT_FALLBACK), partialSeg('rules', CACHE_HIT_PRIMARY)])
  // ① full 段表格不得因 cacheHit 加「·兜底」后缀
  assert.ok(out.includes('| app | 10 | 10 | 0 | 0 | 0 | 100% | 100% | 全量 |'), `full 段表格不得加后缀：\n${out}`)
  assert.ok(!out.includes('全量·兜底'), 'full 段不得出现「全量·兜底」')
  // ①′ **行级**锁（独立审查 V2 · Y2）：full 段的表格行里不得出现任何兜底溯源缀。
  //     为何不用全输出级 `!out.includes('兜底')`：下方 partial 段的兜底小节**本来就含**「兜底」，
  //     全输出级断言会被它误伤（HEAD 里被删的那条正是这种过宽写法，且换成正例表格行逐字后仍留逃逸：
  //     在 full 段表格行尾追加 `reuseOriginSuffix(...)` 时曾 86/86 全绿）。故只钉 `app` 那一行。
  assert.ok(!/\| app \|.*兜底/.test(out), `full 段表格行不得带任何兜底溯源缀：\n${out}`)
  // ② full 段不得进「复用 N/M」逐段清单（复用小节与兜底小节都不行）；变异 S 下这里会多出 `app`
  assert.ok(!out.includes('- `app`：复用'), `full 段不得被写进「复用 N/M」逐段清单：\n${out}`)
  // ③ 兜底小节必须存在，且只能逐段点名 partial+fallback 的那一段
  assert.ok(out.includes('⚠️ **下列段主 key 未命中却仍在复用 ⇒ 本段不是全量重算**'),
    `partial+fallback 段必须触发兜底小节：\n${out}`)
  assert.ok(out.includes('\n- `utils`：复用 8/10（80.00%）\n'), `兜底小节只能点名 partial+fallback 段：\n${out}`)
  // ④ 末行兜底计数**只数 partial**（1 段，= utils）；变异 S 会把 full 段也算进去 ⇒ 变成 2
  assert.ok(out.includes('其余 1 段本轮为全量重算（共 3 段：2 段含复用、0 段未记录、其中 1 段由兜底缓存复原（主 key 未命中））。'),
    `末行兜底计数只数 partial：\n${out}`)
  // ⑤ 变异 S 下的实际产物是「- `app`：复用 undefined/undefined（NaN%）」——整个输出里不得出现
  assert.ok(!/undefined\/undefined|NaN%/.test(out), `不得出现未定义复用计数/NaN 比例：\n${out}`)
})

check('render 溯源三态 · cacheHit 不改变任何分数/统计口径（只多溯源标注）', () => {
  // 夹具经**真实管线** normalizeReuseMeta 构造（生产里 render 拿到的 reuse 正是它的产物）：
  // 这样「cacheHit 在归一层被丢弃/忽略」（改 normalizeCacheHitField 或 normalizeReuseMeta）也能被
  // 下面方向二的整输出比较抓住——若夹具直接塞裸对象，那个原点上的变异就绕过了本用例（独立审查 R4-F2）。
  const seg = (name, cacheHit) => partialSeg(name, undefined, {
    reuse: normalizeReuseMeta({ segment: name, mode: REUSE_MODE_PARTIAL, reused: 8, total: 10, ...(cacheHit ? { cacheHit } : {}) }, name)
  })
  const base = [seg('app'), seg('utils', CACHE_HIT_PRIMARY)]
  const withFallback = [seg('app', CACHE_HIT_FALLBACK), seg('utils', CACHE_HIT_PRIMARY)]
  const a = render(base)
  const b = render(withFallback)
  // 方向一：数字列/合计行逐字相同（cacheHit **泄漏进统计** ⇒ 这里红）
  assert.strictEqual(rowOf(a, 'app'), rowOf(b, 'app'), '同一统计下分数行必须一致（溯源只增加标注）')
  assert.strictEqual(rowOf(a, 'utils'), rowOf(b, 'utils'))
  assert.ok(a.includes('| **合计** | **20** | **10** | **0** | **10** | **0** | **50%** | **50%** | **2 段复用** |'), '合计统计值不得变化')
  assert.ok(b.includes('| **合计** | **20** | **10** | **0** | **10** | **0** | **50%** | **50%** | **2 段复用** |'), '合计统计值不得变化')
  // 方向二：cacheHit **必须**真的改变渲染产物（独立审查 R4-F2）：只做方向一时 rowOf 把末列整格剥掉、
  // 两侧数字必然相同 ⇒ 「cacheHit 被完全忽略」的变异无一能击穿（31 个变异里无一能红）。
  assert.notStrictEqual(a, b, 'cacheHit=fallback 必须让渲染产物真的不同（否则溯源标注形同虚设）')
  // 且差异**只**允许落在四处：复用列「·兜底」后缀、行尾溯源后缀、兜底小节、末行兜底计数。
  // 把这几处归一后两边必须逐字相同 ⇒ 任何其它行（尤其数字列）都不许被 cacheHit 影响。
  const FALLBACK_HEAD = '⚠️ **下列段主 key 未命中却仍在复用'
  const FALLBACK_SUFFIX = '（**兜底复原**：主 key 未命中，结果 = 旧缓存 + 按内容差分复用）'
  const stripOrigin = (out) => {
    const lines = out.split('\n')
    const start = lines.findIndex(l => l.startsWith(FALLBACK_HEAD))
    if (start !== -1) {
      let end = start + 1
      while (end < lines.length && (lines[end] === '' || lines[end].startsWith('- `'))) end++
      lines.splice(start, end - start)
    }
    return lines.map(l => l
      .replace('·兜底', '')
      .replace(FALLBACK_SUFFIX, '（复用来源未记录）')
      .replace('、其中 1 段由兜底缓存复原（主 key 未命中）', '')).join('\n')
  }
  assert.strictEqual(stripOrigin(b), stripOrigin(a), 'cacheHit 只允许影响复用列/溯源文案，不得渗进任何其它一行')
})

check('writeReuseMeta/runReuseMode：--cache-hit 三值落盘映射、缺席不写字段、非法 fail-closed 且不写 reuse.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-reuse-cachehit-'))
  try {
    const log = path.join(dir, 'stryker.log')
    fs.writeFileSync(log, REAL_REUSE_LOG)
    const reportDir = path.join(dir, 'reports', 'mutation')
    fs.mkdirSync(reportDir, { recursive: true })
    fs.writeFileSync(path.join(reportDir, 'mutation.json'), '{"files":{}}')
    const out = path.join(reportDir, 'reuse.json')
    const io = () => ({ stdout: { write: () => {} }, stderr: { write: () => {} } })
    // 三值落盘映射（CLI 取值 → reuse.json 字段）；期望值用字面量而非 CACHE_HIT_* 常量（R4-F8）
    for (const [arg, want] of [['true', 'primary'], ['false', 'fallback'], ['none', 'none']]) {
      assert.strictEqual(runReuseMode(['--segment', 'app', '--log', log, '--out', out, '--cache-hit', arg], io()), 0, `--cache-hit ${arg} 应 exit 0`)
      const meta = JSON.parse(fs.readFileSync(out, 'utf8'))
      assert.strictEqual(meta.cacheHit, want, `--cache-hit ${arg} ⇒ cacheHit=${want}`)
      assert.strictEqual(meta.mode, REUSE_MODE_PARTIAL, 'cacheHit 不得影响 mode')
    }
    // 缺席 ⇒ 字段不存在（保持旧形状，向后兼容）
    assert.strictEqual(runReuseMode(['--segment', 'app', '--log', log, '--out', out], io()), 0)
    assert.ok(!('cacheHit' in JSON.parse(fs.readFileSync(out, 'utf8'))), '未传 --cache-hit 时不得写 cacheHit 字段')
    // 非法 ⇒ fail-closed：exit 1 + stderr 提示 + **不写** reuse.json（先删掉上一次的产物，证明没被重写）
    fs.rmSync(out)
    for (const bad of ['yes', '1', 'TRUE', 'primary', 'false ']) {
      const errs = []
      const io2 = { stdout: { write: () => {} }, stderr: { write: (s) => errs.push(s) } }
      assert.strictEqual(runReuseMode(['--segment', 'app', '--log', log, '--out', out, '--cache-hit', bad], io2), 1, `--cache-hit ${JSON.stringify(bad)} 必须 exit 1`)
      assert.ok(errs.join('').includes('参数非法'), `必须给出参数非法提示：${errs.join('')}`)
      assert.strictEqual(fs.existsSync(out), false, `--cache-hit ${JSON.stringify(bad)} 不得写 reuse.json`)
    }
    // 缺取值 / 未知参数 / 笔误照旧 fail-closed
    assert.strictEqual(runReuseMode(['--segment', 'app', '--log', log, '--out', out, '--cache-hit'], io()), 1, '--cache-hit 缺取值应 exit 1')
    assert.strictEqual(runReuseMode(['--segment', 'app', '--log', log, '--out', out, '--cache-hitt', 'true'], io()), 1, '参数笔误应 exit 1')
    assert.strictEqual(fs.existsSync(out), false, '任何非法参数都不得写 reuse.json')
    // parseReuseArgs 直接断言：缺席 ⇒ undefined（不是空串/布尔），三值原样，`=` 形式同样支持
    assert.strictEqual(parseReuseArgs(['--segment', 'app', '--log', 'x']).cacheHit, undefined)
    assert.strictEqual(parseReuseArgs(['--segment', 'app', '--log', 'x', '--cache-hit=true']).cacheHit, 'true')
    assert.strictEqual(parseReuseArgs(['--segment', 'app', '--log', 'x', '--cache-hit', 'none']).cacheHit, 'none')
    assert.throws(() => parseReuseArgs(['--segment', 'app', '--log', 'x', '--cache-hit', 'yes']), /取值非法/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ===== 双口径（PR-1 · A2 决策）：既有「分数」与新增「covered 口径」===============================
// 背景：CI 从 command runner 切到 tap-runner（coverageAnalysis:'perTest'）后，日报里会首次出现大量
// NoCoverage（19 段合计 4017/15302 ≈ 26%）。同一个段在两种口径下回答不同问题：
//   `分数`（既有列，语义**一字不改**）= (killed+timeout)/total，total **含** NoCoverage；
//   `covered 口径`（新增列）=(killed+timeout)/(killed+timeout+survived)，**剔除** NoCoverage。
// 下列用例逐条锁定新列的边界；其中第 1/4/5 条同时是**破坏性反例**的靶子——把新列写错口径（换成
// killed/total、或合计取各段百分比平均）或把 `分数` 列改成 covered 口径时，它们必须红（已实跑验证，
// 见本工作流的收尾报告）。

// 取 markdown 行的单元格（`| a | b |` → ['a','b']），便于按列断言而不是按整行字符串断言。
function cellsOf (out, prefix) {
  const line = out.split('\n').find(l => l.startsWith(prefix))
  assert.ok(line, `未找到以 ${JSON.stringify(prefix)} 开头的行：\n${out}`)
  return line.split('|').slice(1, -1).map(s => s.trim())
}
// 合计行的单元格带 `**` 加粗，取值前先剥掉。
function numOf (cell) {
  return Number.parseFloat(String(cell).replaceAll('*', ''))
}

check('coveredScore/formatCovered：分母为 0（整段 NoCoverage）一律占位符，绝不产出 NaN/Infinity/0%', () => {
  // 分母 killed+timeout+survived === 0 ⇒ 口径无定义：不得给 0（会把「整段没覆盖」读成「0% 检出」），
  // 也不得让 0/0 漏成 NaN。
  assert.strictEqual(coveredScore({ killed: 0, timeout: 0, survived: 0 }), null)
  assert.strictEqual(formatCovered({ killed: 0, timeout: 0, survived: 0, noCoverage: 12 }), NO_COVERAGE_PLACEHOLDER)
  assert.strictEqual(formatCovered({ killed: 0, timeout: 0, survived: 0 }), '—')
  assert.strictEqual(coveredScore({}), null, '缺字段按分母 0 处理（不抛、不 NaN）')
  assert.strictEqual(formatCovered({ killed: 0, timeout: 0, survived: 0, noCoverage: 0 }), NO_COVERAGE_PLACEHOLDER)
  // 有定义时两位小数，与 TAP 基线表逐位一致（app：199+2 / (199+2+364) = 35.5750% → 35.58）
  // 浮点比较一律给容差（Sonar S1244：不得对浮点做精确相等判定）
  assert.ok(Math.abs(coveredScore({ killed: 199, timeout: 2, survived: 364 }) - 35.58) < 1e-9, 'covered 口径应为 35.58（app 段真实数字）')
  // 类型断言（审查 A4-3 实测假绿）：容差比较**不能**替代类型校验——`Math.abs('35.58' - 35.58) === 0`
  // 成立，故把实现误改成 `return String(...)`（违反 JSDoc `@returns {number|null}`）时，上面那条仍绿。
  // 这里显式钉住返回类型；有定义时必须是 number，无定义时必须是 null（占位符语义由 formatCovered 承担）。
  assert.strictEqual(typeof coveredScore({ killed: 199, timeout: 2, survived: 364 }), 'number',
    'coveredScore 必须返回 number（容差比较不能把类型错误放过）')
  assert.strictEqual(typeof coveredScore({ killed: 3, timeout: 1, survived: 2 }), 'number', 'coveredScore 的返回值必须是 number')
  assert.strictEqual(formatCovered({ killed: 106, timeout: 3, survived: 64 }), '63.01%')
  assert.strictEqual(formatCovered({ killed: 5, timeout: 0, survived: 0 }), '100%')
  // 计数求和后的合计对象走同一条判定（段行与合计行不得各写一份而漂移）
  assert.strictEqual(coveredDenominator({ killed: 3, timeout: 1, survived: 2 }), 6)
})

check('render：NoCoverage > 0 的段 covered 口径 > 分数，且两列/NoCoverage 计数同时可见（破坏性反例靶子）', () => {
  // app 段用 TAP 基线真实数字（.local/tap-baseline-REPORT.md）：2651 变异体、NC=2086、score 7.58%。
  const out = render([
    { seg: 'app', total: 2651, killed: 199, survived: 364, noCoverage: 2086, timeout: 2, score: 7.58, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  assert.ok(out.includes('| 分数 | covered 口径 |'), '表头必须同时列出两个口径列（新增，不是替换）')
  const cells = cellsOf(out, '| app |')
  assert.strictEqual(cells[5], '2086', 'NoCoverage 计数必须与两个口径同排可见（读者据此看出两列为何不同）')
  assert.strictEqual(cells[6], '7.58%', '既有分数列语义不变：含 NoCoverage 的 (199+2)/2651')
  assert.strictEqual(cells[7], '35.58%', 'covered 口径 = (199+2)/(199+2+364)')
  assert.ok(numOf(cells[7]) > numOf(cells[6]), 'NoCoverage > 0 时 covered 口径必须严格大于分数口径')
  // 反例方向：若新列被写成 killed/total（199/2651=7.51%）或直接等于分数，上面的等式与不等关系都会红
})

check('render：NoCoverage = 0 的段两列相等（宽口径不产生假差异）', () => {
  // loop 段（TAP 基线）：173 变异体、NC=0、106 被杀、3 超时、64 存活 ⇒ 两个口径分母相同。
  const out = render([
    { seg: 'loop', total: 173, killed: 106, survived: 64, noCoverage: 0, timeout: 3, score: 63.01, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  const cells = cellsOf(out, '| loop |')
  assert.strictEqual(cells[6], '63.01%')
  assert.strictEqual(cells[7], '63.01%', 'NoCoverage = 0 ⇒ 两列必须相等（否则就是假差异）')
  assert.strictEqual(cells[7], cells[6])
})

check('render：整段 NoCoverage ⇒ covered 列显示 —，表格里不得出现 NaN/Infinity/0%', () => {
  const out = render([
    { seg: 'all-nocov', total: 40, killed: 0, survived: 0, noCoverage: 40, timeout: 0, score: 0, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  const cells = cellsOf(out, '| all-nocov |')
  assert.strictEqual(cells[7], '—', `分母为 0 必须显式占位，实际 ${JSON.stringify(cells[7])}`)
  // 只看表格行（表下的口径说明文字里**有意**提到 "NaN / 0%" 这两个词，不能把说明本身当成缺陷）
  const table = out.split('\n').filter(l => l.startsWith('|')).join('\n')
  assert.ok(!/NaN|Infinity/.test(table), '表格里不得出现 NaN / Infinity')
  // 既有 `分数` 列仍是 0%（0/40）——「整段没被覆盖」与「已覆盖部分 0% 检出」是两件事，语义一字不改；
  // 被显式处理成占位符的只有新增的 covered 口径列。
  assert.strictEqual(cells[6], '0%')
})

check('render：整批全 NoCoverage ⇒ 合计的 covered 口径同样是占位符（不得算出 0%）', () => {
  const out = render([
    { seg: 'a1', total: 10, killed: 0, survived: 0, noCoverage: 10, timeout: 0, score: 0, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } },
    { seg: 'a2', total: 5, killed: 0, survived: 0, noCoverage: 5, timeout: 0, score: 0, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  const cells = cellsOf(out, '| **合计** |')
  assert.strictEqual(cells[5], '**15**', '合计 NoCoverage = 各段计数求和')
  assert.strictEqual(cells[7], '**—**', '合计分母为 0 时同样占位（NaN/0% 都不得出现）')
})

check('render：合计行按各段**计数求和后再算**口径（不是各段百分比的平均）', () => {
  // 两段刻意让两种算法结果不同（破坏性反例靶子）：
  //   按计数：分数 = (50+10)/110 = 54.55%；covered = (50+0+10+0)/(50+0+30+10+0+0) = 60/90 = 66.67%
  //   按各段百分比平均：分数 = (50+100)/2 = 75%；covered = (62.5+100)/2 = 81.25%
  const out = render([
    { seg: 'big-half', total: 100, killed: 50, survived: 30, noCoverage: 20, timeout: 0, score: 50, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } },
    { seg: 'small-full', total: 10, killed: 10, survived: 0, noCoverage: 0, timeout: 0, score: 100, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  const cells = cellsOf(out, '| **合计** |')
  assert.strictEqual(cells[5], '**20**', '合计 NoCoverage = 20（计数求和）')
  assert.ok(Math.abs(numOf(cells[6]) - 54.55) < 1e-9, '合计分数 = 按计数求和后再算')
  assert.ok(Math.abs(numOf(cells[7]) - 66.67) < 1e-9, '合计 covered 口径 = 按计数求和后再算')
  assert.ok(Math.abs(numOf(cells[6]) - 75) > 1e-9, '不得取各段百分比的平均（75%）')
  assert.ok(Math.abs(numOf(cells[7]) - 81.25) > 1e-9, '不得取各段百分比的平均（81.25%）')
  // 段级口径同时给（大段 50%/62.5%，小段 100%/100%）
  assert.strictEqual(cellsOf(out, '| big-half |')[6], '50%')
  assert.ok(Math.abs(numOf(cellsOf(out, '| big-half |')[7]) - 62.5) < 1e-9, '大段 covered 口径 = 62.5')
  assert.strictEqual(cellsOf(out, '| small-full |')[6], '100%')
  assert.strictEqual(cellsOf(out, '| small-full |')[7], '100%')
})

check('render：既有「分数」列语义一字不改（含 NoCoverage 的 (被杀+超时)/全部）', () => {
  // 破坏性反例靶子：若有人把 `分数` 列改成 covered 口径（本工作流明确禁止的「替换」），
  // 期望值 25% 会变成 50% ⇒ 本用例立刻红。
  const out = render([
    { seg: 'score-keep', total: 100, killed: 20, survived: 25, noCoverage: 50, timeout: 5, score: 25, survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }
  ])
  const cells = cellsOf(out, '| score-keep |')
  assert.strictEqual(cells[6], '25%', '分数 = (20+5)/100，分母含 50 个 NoCoverage')
  assert.strictEqual(cells[7], '50%', 'covered 口径 = (20+5)/(20+5+25)')
  assert.notStrictEqual(cells[6], cells[7], '两个口径在这一段本就不同（NC=50），不得被合并/替换')
})

check('formatReuseCell：三态文案 + 「0 of M 且计数对不上」不得写成「全量」', () => {
  assert.strictEqual(formatReuseCell(undefined), '未记录')
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_UNKNOWN, reason: 'x' }), '未记录')
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_FULL }), '全量')
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_PARTIAL, reused: 1, total: 3 }), '复用 1/3')
  // 0 of M 的「全量」只有在报告数与口径一致时才成立；对不上时必须显式标注（否则表格就在说谎）
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_FULL, reused: 0, total: 6 }, 6), '全量', '口径一致 ⇒ 全量')
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_FULL, reused: 0, total: 6 }, 8), '全量(口径不符)', '报告多 2 个 ⇒ 不得写全量')
  assert.strictEqual(formatReuseCell({ mode: REUSE_MODE_FULL, reused: 0, total: 6 }, undefined), '全量', '未传报告数时退回旧行为（纯展示函数）')
})

// ===== `分数` 的段行/合计行共用同一四舍五入口径（审查 A2 · 小建议）============================
// 审查发现：`covered` 已抽成单一函数，`分数` 的四舍五入却在 analyzeSegment 与合计行**各写一份**——
// 两条式子当前等价且有测试覆盖，但只改一处会静默漂移。抽成 scoreOf 后由本用例锁死「调用点必须
// 走同一函数」：任一调用点换成另一条式子，渲染出的单元格就与 scoreOf 的结果不一致 ⇒ 红。
check('scoreOf：段行与合计行共用同一 `分数` 四舍五入函数（防只改一处的静默漂移）', () => {
  const segs = [
    { seg: 'drift-a', total: 3, killed: 1, timeout: 0, survived: 1, noCoverage: 1 },
    { seg: 'drift-b', total: 7, killed: 3, timeout: 1, survived: 2, noCoverage: 1 }
  ]
  const withScore = segs.map(s => ({ ...s, score: scoreOf(s), survivedMutants: [], reuse: { mode: REUSE_MODE_FULL } }))
  const out = render(withScore)
  for (const s of withScore) {
    assert.strictEqual(cellsOf(out, `| ${s.seg} |`)[6], `${scoreOf(s)}%`, `${s.seg} 的分数列必须等于 scoreOf 的结果`)
  }
  // 合计行（计数求和后再算）同样必须等于同一函数的结果——若合计行被换回另一条式子，此处红。
  const totalCells = cellsOf(out, '| **合计** |')
  assert.strictEqual(totalCells[6], `**${scoreOf({ total: 10, killed: 4, timeout: 1 })}%**`,
    '合计行的分数必须等于共用函数（计数求和后）的结果')
  // 反例方向：本夹具的段级分数是 33.33% / 57.14%，其平均 45.24% ≠ 计数求和 50% ⇒ 把合计改成
  // 「各段百分比平均」会被上面这条等式当场判红（浮点比较给容差，S1244）。
  const avgOfSegs = (scoreOf(segs[0]) + scoreOf(segs[1])) / 2
  assert.ok(Math.abs(numOf(totalCells[6]) - avgOfSegs) > 1e-9, '合计不得取各段百分比的平均')
  assert.ok(Math.abs(numOf(totalCells[6]) - 50) < 1e-9, '合计分数 = 计数求和 (1+0+3+1)/(3+7) = 50%')
  // 真实数字与边界（字符串比较，避免浮点精确相等判定 S1244）
  assert.strictEqual(`${scoreOf({ total: 285, killed: 166, timeout: 1 })}%`, '58.6%', 'storage 段真实分数')
  assert.strictEqual(`${scoreOf({ total: 561, killed: 177, timeout: 9 })}%`, '33.16%', 'qinglong-push 段真实分数')
  assert.strictEqual(`${scoreOf({ total: 0, killed: 0, timeout: 0 })}%`, '0%', '无数据不报 100%（total=0 ⇒ 0）')
})

// ===== 口径说明 ⇔ 行为 门禁（审查 A2 · F-5）===================================================
// 为什么需要：口径说明是本 PR 的主要交付物之一，但此前只有「字符串快照」——只改文案不改实现时
// 全套用例仍然全绿。历史上确有实例：`2a21ab0` 的文案写「某段 NoCoverage > 0 时两列**必然不同**」，
// 而实现在 `{K:0,T:0,S:1,NC:1}` 下两列**都是 0%**（该版次实测 70/70 全绿，只把错误文案钉成期望值）。
// 本用例把说明里每条可判定的断言**逐条对夹具**验证：夹具 → 真渲染出的两个单元格 → 断言是否成立。
// 文案改错（含改回「必然不同」、或写无条件的「分子为 0 时两列都是 0%」）即红。
const NOTE_FIXTURES = [
  { id: 'nc-a', k: 199, t: 2, s: 364, nc: 2086, why: 'NC>0 且分子>0（TAP 真实数字 app）' },
  { id: 'nc-c', k: 3, t: 1, s: 0, nc: 2, why: 'NC>0 且分子>0 且存活=0' },
  { id: 'zero-mol', k: 0, t: 0, s: 1, nc: 1, why: 'NC>0 且分子=0 且存活>0' },
  { id: 'all-nocov', k: 0, t: 0, s: 0, nc: 5, why: '分母=0（整段无覆盖）' },
  { id: 'no-nc', k: 4, t: 0, s: 4, nc: 0, why: 'NC=0' }
]

check('口径说明 ⇔ 行为：说明里每条断言逐条对夹具验证（F-5 门禁，F-1 的靶子）', () => {
  // 1) 夹具 → 真渲染。score 按口径公式**独立**复算（不消费生产 scoreOf），避免同源污染掩盖漂移。
  for (const f of NOTE_FIXTURES) {
    const total = f.k + f.t + f.s + f.nc
    const score = Math.round((((f.k + f.t) / total) * 100) * 100) / 100
    const out = render([{
      seg: f.id,
      total,
      killed: f.k,
      timeout: f.t,
      survived: f.s,
      noCoverage: f.nc,
      score,
      survivedMutants: [],
      reuse: { mode: REUSE_MODE_FULL }
    }])
    const cells = cellsOf(out, `| ${f.id} |`)
    f.cells = { nc: cells[5], score: cells[6], covered: cells[7] }
    assert.strictEqual(f.cells.score, `${score}%`, `夹具 ${f.id} 的既有分数列必须等于独立复算值`)
    assert.strictEqual(f.cells.nc, String(f.nc), `夹具 ${f.id} 的 NoCoverage 列必须可见（读者据此看出两列为何不同）`)
  }
  // 说明文本（表下的 `>` 行；排除页脚），后续断言句逐条对夹具验证。
  const note = render([{
    seg: 'note-src',
    total: 1,
    killed: 1,
    timeout: 0,
    survived: 0,
    noCoverage: 0,
    score: 100,
    survivedMutants: [],
    reuse: { mode: REUSE_MODE_FULL }
  }]).split('\n').filter(l => l.startsWith('> ') && !l.includes('自动生成')).join('\n')
  const CLAIMS = [
    {
      id: 'NC>0 且分子（被杀+超时）>0 ⇒ 两列不同',
      note: /某段 NoCoverage > 0 时 covered ≥ 分数/,
      when: f => f.nc > 0 && f.k + f.t > 0,
      verify: f => assert.notStrictEqual(f.cells.score, f.cells.covered, `${f.id}（${f.why}）⇒ 两列必须不同`)
    },
    {
      id: 'NC>0 且分子=0 且存活>0 ⇒ 两列同为 0%',
      note: /为 0 \*\*且存活 > 0\*\* 时两列都是 0%/,
      when: f => f.nc > 0 && f.k + f.t === 0 && f.s > 0,
      verify: f => {
        assert.strictEqual(f.cells.score, '0%', `${f.id}（${f.why}）⇒ 分数 0%`)
        assert.strictEqual(f.cells.covered, '0%', `${f.id}（${f.why}）⇒ covered 同为 0%`)
      }
    },
    {
      id: '分母=0（整段无覆盖）⇒ covered 显示 —',
      note: /整段 NoCoverage（分母为 0）时 `covered 口径` 显示 `—`/,
      when: f => f.k + f.t + f.s === 0,
      verify: f => assert.strictEqual(f.cells.covered, '—', `${f.id}（${f.why}）⇒ 必须占位符，不得 0% 或 NaN`)
    },
    {
      id: 'NC=0 且无其它未计入状态 ⇒ 两列相等',
      note: /NoCoverage = 0 且无其它未计入状态（[^）]*）时两列相等/,
      when: f => f.nc === 0,
      verify: f => assert.strictEqual(f.cells.score, f.cells.covered, `${f.id}（${f.why}）⇒ 两列必须相等`)
    }
  ]
  for (const c of CLAIMS) {
    assert.ok(c.note.test(note), `口径说明必须给出这条断言：${c.id}`)
    const matched = NOTE_FIXTURES.filter(c.when)
    assert.ok(matched.length > 0, `夹具必须覆盖该断言的成立条件：${c.id}`)
    for (const f of matched) c.verify(f)
  }
  // 2) 全称断言的反例（F-1）：「分子为 0」这一类里既有「两列都是 0%」（存活>0）又有 covered=—
  //    （存活=0）⇒ 任何**无条件**的「分子为 0 时两列都是 0%」都与夹具矛盾；文案必须带「且存活 > 0」。
  const zeroMolecule = NOTE_FIXTURES.filter(f => f.nc > 0 && f.k + f.t === 0)
  assert.ok(zeroMolecule.some(f => f.cells.covered === '—'), '夹具必须含「分子=0 且存活=0 ⇒ —」的反例')
  assert.ok(zeroMolecule.some(f => f.cells.covered === '0%'), '夹具必须含「分子=0 且存活>0 ⇒ 0%」')
  assert.ok(!/为 0 时两列都是 0%/.test(note), '文案不得写无条件的「分子为 0 时两列都是 0%」（被 all-nocov 夹具证伪）')
  // 3) 破坏性反例靶子：改回 2a21ab0 的「NoCoverage > 0 时两列必然不同」即失配（claim 1 的红通道）。
  assert.ok(!/NoCoverage > 0 时两列必然不同/.test(note), '文案不得写「NoCoverage > 0 时两列必然不同」')
})

// ===== runner 档位逐段披露（审查 A2 · F-2）====================================================
// 为什么必须：command 档段（`coverageAnalysis:'off'`）结构上**不产出 NoCoverage** ⇒ 该段「无覆盖」
// 恒为 0、covered 必然等于分数。不披露 runner 会让读者（尤其是只看新列的读者）把「runner 看不见
// 覆盖」读成「不存在未覆盖区域」——与本 PR 立意相反（CI 实例：qinglong-push 表内 0/33.16%，
// 而同段 TAP 真报告是 NC 274/561、covered 59.58%）。
check('parseMatrixRunnerConfigs：从 matrix include 解析逐段 config（含 steps 干扰与降级）', () => {
  const yml = [
    'jobs:',
    '  mutation:',
    '    strategy:',
    '      matrix:',
    '        include:',
    '          # 注释行不参与解析',
    '          - name: storage',
    '            src: "xbk_storage.js"',
    '            mutate: "xbk_storage.js"',
    '            config: "stryker.config.js"',
    '          - name: app',
    '            src: "xbk_app.js"',
    '            config: "stryker.tap.config.js"',
    '      fail-fast: false',
    '    steps:',
    '      - name: 变异测试（$' + '{{ matrix.name }}）',
    '        run: npx stryker run $' + '{{ matrix.config }}'
  ].join('\n')
  const map = parseMatrixRunnerConfigs(yml)
  assert.strictEqual(map.get('storage'), COMMAND_RUNNER_CONFIG)
  assert.strictEqual(map.get('app'), 'stryker.tap.config.js')
  assert.strictEqual(map.size, 2, 'include 块之外的 steps/config 引用不得被当成矩阵条目')
  // 降级：非字符串 / 空 / 无 include / 文件读不到 ⇒ 空 Map（调用侧据此不标注，绝不抛、绝不崩）
  assert.strictEqual(parseMatrixRunnerConfigs('').size, 0)
  assert.strictEqual(parseMatrixRunnerConfigs(undefined).size, 0)
  assert.strictEqual(parseMatrixRunnerConfigs('jobs:\n  x:\n').size, 0, '没有 include: 块 ⇒ 空 Map')
  assert.strictEqual(readMatrixRunnerConfigs(path.join(__dirname, 'no-such-mutation.yml')).size, 0, '读不到文件必须降级为空 Map')
  // 单引号 + 行内注释（与 check-mutation-ranges.js 的标量口径一致）
  const quoted = parseMatrixRunnerConfigs("include:\n  - name: s1\n    config: 'stryker.config.js' # command\n")
  assert.strictEqual(quoted.get('s1'), COMMAND_RUNNER_CONFIG)
})

// C10-060：引号**未闭合**曾「静默回退」成「去掉开引号、后半行全算值」——对两个解析器来说，结果都是
// **看起来完全合法**的取值：`config: "stryker.tap.config.js` 与正常闭合逐字相同，`timeout_ms: "60000`
// 也照样得到 60000。矩阵被改坏时日报仍给出「这一段走 TAP 档 / 上限 60s」的确定结论，没有任何信号提示
// 「这行 yml 本身是坏的」。契约：未闭合 ⇒ 该标量视为**无取值**（条目不计入；timeout 回落缺省），绝不猜。
check('C10-060 引号未闭合不得回退成看似合法的值（runner 档位 + timeout 同口径）', () => {
  const yml = [
    'include:',
    '  - name: bad-double',
    '    config: "stryker.tap.config.js',
    '    timeout_ms: "60000',
    '  - name: bad-single',
    "    config: 'stryker.config.js",
    '  - name: ok-quoted',
    '    config: "stryker.tap.config.js"  # 正常闭合',
    '    timeout_ms: "45000"'
  ].join('\n')
  const configs = parseMatrixRunnerConfigs(yml)
  assert.strictEqual(configs.has('bad-double'), false,
    '双引号未闭合的 config 必须视为无值（修前会被读成 stryker.tap.config.js，与正常值无法区分）')
  assert.strictEqual(configs.has('bad-single'), false, '单引号未闭合同理')
  assert.strictEqual(configs.get('ok-quoted'), 'stryker.tap.config.js', '正常闭合的引号（带行内注释）必须照旧解析')
  const timeouts = parseMatrixTimeouts(yml)
  assert.strictEqual(timeouts.get('bad-double'), DEFAULT_SEGMENT_TIMEOUT_MS,
    '未闭合的 timeout_ms 必须回落缺省 300000（修前会被读成 60000）')
  assert.strictEqual(timeouts.get('ok-quoted'), 45000, '正常闭合的 timeout_ms 必须照旧解析')
})

check('render/analyze：command 档段被标注、TAP 档段不被标注（F-2 靶向用例）', () => {
  // 纯函数层
  assert.strictEqual(formatSegmentLabel('storage', COMMAND_RUNNER_CONFIG), `storage${COMMAND_SEGMENT_MARK}`)
  assert.strictEqual(formatSegmentLabel('app', 'stryker.tap.config.js'), 'app', 'TAP 档不得被标注')
  assert.strictEqual(formatSegmentLabel('unknown-seg', undefined), 'unknown-seg', '未知 runner ⇒ 不标注')
  // 端到端：真夹具树 + 真仓库 mutation.yml（analyze 自行读取矩阵）
  const fixtureReport = (seg) => ({
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60, break: null },
    files: {
      [`${seg}.js`]: {
        language: 'javascript',
        source: 'const x = 1\n',
        mutants: [
          { id: '0', mutatorName: 'BlockStatement', replacement: '{}', status: 'Killed', location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } },
          { id: '1', mutatorName: 'BooleanLiteral', replacement: 'false', status: 'Survived', location: { start: { line: 2, column: 1 }, end: { line: 2, column: 2 } } }
        ]
      }
    }
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-runner-'))
  try {
    const commandSegs = ['storage-part1', 'storage-part2', 'qinglong-push-part1', 'qinglong-push-part2', 'qinglong-push-part3', 'qinglong-push-part4', 'check-deps-part1', 'check-deps-part2', 'check-deps-part3']
    for (const seg of [...commandSegs, 'app', 'utils']) {
      const d = path.join(dir, `mutation-report-${seg}`, 'reports', 'mutation')
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, 'mutation.json'), JSON.stringify(fixtureReport(seg)))
    }
    const out = render(analyze(dir))
    for (const seg of commandSegs) {
      assert.ok(out.includes(`| ${seg}${COMMAND_SEGMENT_MARK} |`), `${seg} 是 command 档，必须被标注：\n${out}`)
      assert.ok(out.includes(`\`${seg}\``), `表下说明必须点名 command 档段 ${seg}`)
    }
    for (const seg of ['app', 'utils']) {
      assert.ok(out.includes(`| ${seg} |`), `${seg} 是 TAP 档，行不得被改动`)
      assert.ok(!out.includes(`${seg}${COMMAND_SEGMENT_MARK}`), `${seg} 不得带 command 档标注`)
    }
    assert.ok(out.includes('本表已逐段标注'), '表下说明必须给出「已逐段标注」的结论')
    assert.ok(out.includes('这 9 段的 score 与其余 2 段**不同口径**'), '说明必须由夹具推导出档位数（9 command / 2 TAP）')
    // 降级：矩阵读不到 ⇒ 不标注，但日报照常渲染（不得崩），且通用口径说明不得整句消失
    const degraded = render(analyze(dir, { matrixPath: path.join(dir, 'no-such-mutation.yml') }))
    for (const seg of [...commandSegs, 'app', 'utils']) {
      assert.ok(!degraded.includes(`${seg}${COMMAND_SEGMENT_MARK}`), `矩阵不可读时必须降级为不标注：${seg}`)
    }
    assert.ok(degraded.includes('这类段的 `covered 口径` 必然等于 `分数`'), '降级时仍须给出通用口径说明')
    assert.ok(!degraded.includes('本表已逐段标注'), '降级时不得声称已逐段标注')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('analyzeSegment：reuse.json 随报告目录被读入（含段名交叉校验）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-reuse-analyze-'))
  try {
    const report = (seg) => ({
      schemaVersion: '1.0',
      thresholds: { high: 80, low: 60, break: null },
      files: { [`${seg}.js`]: { language: 'javascript', source: 'const x = 1\n', mutants: [{ id: '0', mutatorName: 'BlockStatement', replacement: '{}', status: 'Killed', location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } } }] } }
    })
    for (const seg of ['a', 'b', 'c']) {
      const d = path.join(dir, `mutation-report-${seg}`, 'reports', 'mutation')
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, 'mutation.json'), JSON.stringify(report(seg)))
    }
    fs.writeFileSync(path.join(dir, 'mutation-report-a', 'reports', 'mutation', 'reuse.json'), JSON.stringify({ segment: 'a', mode: REUSE_MODE_PARTIAL, reused: 9, total: 10, reuseRatio: 0.9, highReuse: true }))
    fs.writeFileSync(path.join(dir, 'mutation-report-b', 'reports', 'mutation', 'reuse.json'), JSON.stringify({ segment: 'b', mode: REUSE_MODE_FULL }))
    // c：reuse.json 的段名与目录不符（artifact 串段/错标）⇒ 必须降级为未记录，绝不把别段状态安到本段
    fs.writeFileSync(path.join(dir, 'mutation-report-c', 'reports', 'mutation', 'reuse.json'), JSON.stringify({ segment: 'WRONG', mode: REUSE_MODE_PARTIAL, reused: 1, total: 3 }))
    const a = analyzeSegment(dir, { name: 'mutation-report-a' })
    assert.deepStrictEqual(a.reuse, { mode: REUSE_MODE_PARTIAL, reused: 9, total: 10, ratio: 0.9, high: true })
    assert.strictEqual(analyzeSegment(dir, { name: 'mutation-report-b' }).reuse.mode, REUSE_MODE_FULL)
    const c = analyzeSegment(dir, { name: 'mutation-report-c' })
    assert.strictEqual(c.reuse.mode, REUSE_MODE_UNKNOWN)
    assert.match(c.reuse.reason, /段名不一致/)
    // 段目录里没有 reuse.json（本轮没落盘）时也必须是「未记录」而不是「全量」
    const d = path.join(dir, 'mutation-report-d', 'reports', 'mutation')
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'mutation.json'), JSON.stringify(report('d')))
    const noMeta = analyzeSegment(dir, { name: 'mutation-report-d' })
    assert.strictEqual(noMeta.reuse.mode, REUSE_MODE_UNKNOWN)
    assert.match(noMeta.reuse.reason, /缺 reuse\.json/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * 验证日报在上海时区跨 UTC 日期边界时仍使用正确自然日。
 */
function testShanghaiDate () {
  // UTC 16:17 已是北京时间次日 00:17，不能继续使用 UTC 日期。
  assert.strictEqual(shanghaiDate(new Date('2026-08-28T16:17:00.000Z')), '2026-08-29')
  assert.strictEqual(shanghaiDate(new Date('2026-08-29T04:17:00.000Z')), '2026-08-29')
}
check('日报日期按 Asia/Shanghai 自然日计算', testShanghaiDate)

check('缺少变异测试分段时拒绝发布不完整日报', () => {
  assert.throws(
    () => validateSegments([{ seg: 'v3-part1' }], ['v3-part1', 'v3-part2']),
    /缺少分段：v3-part2/
  )
})

check('包含错误变异测试分段时拒绝发布不完整日报', () => {
  const results = [{ seg: 'v3-part1', error: '缺 mutation.json' }]
  assert.throws(
    () => validateSegments(results, ['v3-part1']),
    /包含错误分段：v3-part1/
  )
})

check('生产默认分段完整时允许生成日报', () => {
  const results = [
    'v3-entry', 'app', 'log-trim', 'filter', 'formatter', 'message-store', 'network', 'pusher', 'rules', 'utils',
    'sendnotify-part1', 'sendnotify-part2',
    'failure-policy', 'storage-part1', 'storage-part2', 'agents', 'http', 'loop',
    'qinglong-push-part1', 'qinglong-push-part2', 'qinglong-push-part3', 'qinglong-push-part4',
    'check-deps-part1', 'check-deps-part2', 'check-deps-part3', 'status',
    'console-part1', 'console-part2', 'console-part3', 'console-part4', 'console-part5', 'console-part6', 'console-part7', 'console-part8', 'console-part9', 'console-part10', 'console-part11', 'console-part12', 'console-part13',
    'filter-store-part1', 'filter-store-part2', 'filter-store-part3', 'state-schema', 'batch-pure'
  ].map(seg => ({ seg }))
  assert.deepStrictEqual(validateSegments(results), results)
})

// ===== validateSegments 反向校验（F5）：额外/陌生段与重复段不得静默计入合计 =====
check('validateSegments 出现预期之外的分段时拒绝发布', () => {
  // 旧实现只做单向包含检查（missing），多余段被静默聚合进合计 → 分数口径失真
  const results = [{ seg: 'v3-part1' }, { seg: 'v3-part2' }, { seg: 'rogue-residual' }]
  assert.throws(
    () => validateSegments(results, ['v3-part1', 'v3-part2']),
    /预期之外的分段：rogue-residual/
  )
})

check('validateSegments 分段重复时拒绝发布', () => {
  // 同一段出现两次会让合计静默翻倍；该段本身在预期内，故与"预期之外"分支互不覆盖
  const results = [{ seg: 'v3-part1' }, { seg: 'v3-part1' }, { seg: 'v3-part2' }]
  assert.throws(
    () => validateSegments(results, ['v3-part1', 'v3-part2']),
    /分段重复：v3-part1/
  )
})

// ===== F1：新鲜度闸门（缓存回填的陈旧报告）=====
// 报告内容与 stryker schema 完全合法，但文件时间远早于当日其它段——这正是「某段 stryker 崩溃/被 6h
// 取消 → artifact 里是 actions/cache 恢复的上一次运行产物」的形态。旧实现只做名称级校验 → 照发日报。
check('validateFreshness 正常跨度放行、陈旧段拒绝、可显式关闭', () => {
  const H = 3600 * 1000
  const now = Date.now()
  const fresh = [{ seg: 'a', reportMtimeMs: now }, { seg: 'b', reportMtimeMs: now - 5.9 * H }]
  assert.deepStrictEqual(validateFreshness(fresh), fresh, '6h 内的正常跨度（单 job 上限）必须放行')
  const withinThreshold = [{ seg: 'a', reportMtimeMs: now }, { seg: 'b', reportMtimeMs: now - 11.9 * H }]
  assert.deepStrictEqual(validateFreshness(withinThreshold), withinThreshold, '阈值内的跨度放行')
  const stale = [{ seg: 'a', reportMtimeMs: now }, { seg: 'b', reportMtimeMs: now - 24 * H }]
  assert.throws(
    () => validateFreshness(stale),
    /疑似缓存回填（陈旧）：b（报告文件时间比最新报告早 24 小时）/,
    '跨日缓存回填（24h）必须拒绝发布并指出段名与偏差'
  )
  // 阈值确实在起作用（把窗口压到 1h，5.9h 的跨度即判陈旧）——证明结论来自阈值比较而非巧合
  assert.throws(() => validateFreshness(fresh, 1 * H), /疑似缓存回填（陈旧）：b/)
  // 可比对象不足 / error 段 / 缺 mtime 的段不得被当成「陈旧」误红（误红会阻断正常日报）
  assert.deepStrictEqual(validateFreshness([{ seg: 'a', reportMtimeMs: now }]), [{ seg: 'a', reportMtimeMs: now }])
  const mixed = [{ seg: 'a', reportMtimeMs: now }, { seg: 'b', error: '缺 mutation-report.json' }, { seg: 'c' }]
  assert.deepStrictEqual(validateFreshness(mixed), mixed, 'error 段/无 mtime 段不参与比较')
  // 显式关闭（≤0）
  assert.deepStrictEqual(validateFreshness(stale, 0), stale, 'maxSkewMs=0 关闭闸门')
})

check('resolveMaxSkewMs 阈值解析（默认 12h / off 与 ≤0 关闭 / 非法值回落默认）', () => {
  const DEFAULT = 12 * 3600 * 1000
  assert.strictEqual(resolveMaxSkewMs(undefined), DEFAULT, '缺省 12h')
  assert.strictEqual(resolveMaxSkewMs(null), DEFAULT, 'null 按缺省')
  assert.strictEqual(resolveMaxSkewMs(''), DEFAULT, '空串按缺省')
  assert.strictEqual(resolveMaxSkewMs('   '), DEFAULT, '全空白按缺省')
  assert.strictEqual(resolveMaxSkewMs('off'), 0, 'off 关闭')
  assert.strictEqual(resolveMaxSkewMs(' OFF '), 0, '大小写与空白不敏感')
  assert.strictEqual(resolveMaxSkewMs('0'), 0, '0 关闭')
  assert.strictEqual(resolveMaxSkewMs('-5'), 0, '负数关闭')
  assert.strictEqual(resolveMaxSkewMs('3600000'), 3600000, '显式毫秒生效')
  assert.strictEqual(resolveMaxSkewMs('abc'), DEFAULT, '无法解析 → 回落默认（不得静默关掉闸门）')
})

// ===== F1 返工（V4 打回）：同族反例——全体回填 + 跨轮同日回填 =====
// 打回现场：闸门基准是「本批最新报告」而非 wall-clock，于是
//   ① 全体回填（所有段 mtime 都很旧、互差≈0）→ 跨段偏斜恒为 0 → 放行并照发日报；
//   ② 跨轮 <12h 的同日回填（实测 11h）→ 同样互差≈0 → 照发。
// 返工后 ① 由「相对现在的年龄」层拦下，② 由「本轮运行起点」层拦下（CI 侧该值由 mutation.yml 的
// 「解析本轮运行起点」步骤经 REST API 取 run_started_at、写 $GITHUB_ENV 注入——不是 github 上下文
// 的表达式，那属性不存在、恒为空串）。
check('F1 返工：全体回填（互差≈0、全体 26h 前）必须拒绝；全新鲜/边界必须放行', () => {
  const H = 3600 * 1000
  const now = Date.now()
  const backfilled = [1, 2, 3, 4].map(i => ({ seg: 'seg' + i, reportMtimeMs: now - 26 * H }))
  // 跨段互差恰为 0 —— 旧实现（只看 skew）在此恒放行
  assert.throws(
    () => validateFreshness(backfilled),
    /疑似缓存回填.*全体陈旧.*超出本轮最大跨度 12 小时.*seg1（报告文件时间距今 26 小时）/,
    '全体回填必须被年龄层拒绝，并点名段名与距今小时数'
  )
  // 反向：同样「互差≈0」但全部新鲜 → 必须放行（证明拒绝来自年龄，而不是「互差≈0」本身）
  const allFresh = [1, 2, 3, 4].map(i => ({ seg: 'seg' + i, reportMtimeMs: now }))
  assert.deepStrictEqual(validateFreshness(allFresh), allFresh, '互差为 0 的全新鲜报告必须放行')
  // 边界：阈值内（11.9h）放行、超阈值（12.1h）拒绝
  const justInside = [{ seg: 'a', reportMtimeMs: now }, { seg: 'b', reportMtimeMs: now - 11.9 * H }]
  assert.deepStrictEqual(validateFreshness(justInside), justInside, '阈值内的年龄跨度必须放行')
  const justOver = [{ seg: 'a', reportMtimeMs: now }, { seg: 'b', reportMtimeMs: now - 12.1 * H }]
  assert.throws(() => validateFreshness(justOver), /疑似缓存回填/, '超出年龄上限必须拒绝')
  // 单个极旧段（无别的段可比）同样必须被年龄层拦下——旧实现在 dated.length<2 时直接 return
  assert.throws(() => validateFreshness([{ seg: 'only', reportMtimeMs: now - 30 * H }]), /全体陈旧/,
    '单段且极旧时不得因「无可比较对象」直接放行')
})

check('F1 返工：跨轮同日回填（互差≈0、全体 11h 前）须由本轮运行起点拦下', () => {
  const H = 3600 * 1000
  const now = Date.now()
  const sameDayBackfill = [1, 2, 3].map(i => ({ seg: 'seg' + i, reportMtimeMs: now - 11 * H }))
  // ① 无本轮起点（本地手工运行日报）：11h 在 12h 阈值内、互差≈0 → 放行（不得误红）
  assert.deepStrictEqual(validateFreshness(sameDayBackfill, 12 * H, undefined), sameDayBackfill,
    '未提供本轮起点时该层不生效')
  // ② 提供本轮起点（= 现在）→ 报告早于起点 11h → 必须拒绝（CI 形态）
  assert.throws(
    () => validateFreshness(sameDayBackfill, 12 * H, now),
    /疑似缓存回填.*早于本轮运行起点.*seg1（报告文件时间早于本轮运行起点 11 小时）/,
    '同日跨轮回填必须被运行起点层拒绝，并给出折算小时数'
  )
  // ③ 本轮真实产物（晚于起点）必须放行
  const producedThisRun = [{ seg: 'a', reportMtimeMs: now + 60 * 1000 }]
  assert.deepStrictEqual(validateFreshness(producedThisRun, 12 * H, now), producedThisRun,
    '本轮产出（晚于起点）必须放行')
  // ④ 起点解析：只有可解析的时间才启用该层
  assert.strictEqual(resolveRunStartedAtMs('2026-09-17T04:17:00Z'), Date.parse('2026-09-17T04:17:00Z'))
  assert.strictEqual(resolveRunStartedAtMs(''), undefined, '空串 → 该层不生效')
  assert.strictEqual(resolveRunStartedAtMs('昨天'), undefined, '不可解析 → 该层不生效（不误红）')
})

// ===== escCell：Markdown 表格单元格转义 =====
check('escCell 转义竖线/反斜杠/换行/反引号', () => {
  assert.strictEqual(escCell('hello'), 'hello')
  assert.strictEqual(escCell('a|b'), 'a\\|b')
  assert.strictEqual(escCell('a\\b'), 'a\\\\b')
  assert.strictEqual(escCell('a\nb'), 'a b')
  assert.strictEqual(escCell('a`b'), "a'b")
  // 反斜杠先行，避免 \| 被二次转义
  assert.strictEqual(escCell('a\\|b'), 'a\\\\\\|b')
  assert.strictEqual(escCell(123), '123')
})

// ===== countMutant：变异体分类计数 =====
check('countMutant 正确分类 Killed/Survived/NoCoverage/Timeout', () => {
  const mk = () => ({ total: 0, killed: 0, survived: 0, noCoverage: 0, timeout: 0, survivedMutants: [] })
  const s1 = mk(); countMutant(s1, 'f.js', { status: 'Killed' })
  assert.strictEqual(s1.killed, 1); assert.strictEqual(s1.total, 1)
  const s2 = mk(); countMutant(s2, 'f.js', { status: 'Survived', mutatorName: 'B', replacement: 'y', location: { start: { line: 10 } } })
  assert.strictEqual(s2.survived, 1); assert.strictEqual(s2.survivedMutants.length, 1)
  assert.deepStrictEqual(s2.survivedMutants[0], { file: 'f.js', line: 10, mutator: 'B', replacement: 'y' })
  const s3 = mk(); countMutant(s3, 'f.js', { status: 'Survived', mutatorName: 'X', replacement: 'z' })
  assert.strictEqual(s3.survivedMutants[0].line, '?', '无 location 时 line 应为 ?')
  const s4 = mk(); countMutant(s4, 'f.js', { status: 'NoCoverage' }); assert.strictEqual(s4.noCoverage, 1)
  const s5 = mk(); countMutant(s5, 'f.js', { status: 'Timeout' }); assert.strictEqual(s5.timeout, 1)
  const s6 = mk(); countMutant(s6, 'f.js', { status: 'Unknown' })
  assert.strictEqual(s6.total, 1); assert.strictEqual(s6.killed + s6.survived + s6.noCoverage + s6.timeout, 0)
})

// ===== collectStats：汇总存活变异体 =====
check('collectStats 按文件/类型汇总存活变异体', () => {
  const empty = collectStats([])
  assert.strictEqual(empty.allSurvived.length, 0)
  const stats = collectStats([
    { seg: 'a', survivedMutants: [{ file: 'x.js', mutator: 'Bin', line: 1, replacement: 'r' }] },
    { seg: 'b', survivedMutants: [{ file: 'x.js', mutator: 'Bin', line: 2, replacement: 's' }, { file: 'y.js', mutator: 'Bool', line: 3, replacement: 't' }] }
  ])
  assert.strictEqual(stats.allSurvived.length, 3)
  assert.strictEqual(stats.byFile['x.js'], 2)
  assert.strictEqual(stats.byFile['y.js'], 1)
  assert.strictEqual(stats.byKind.Bin, 2)
  assert.strictEqual(stats.byKind.Bool, 1)
})

// ===== findReportJson / analyzeSegment：临时目录 =====
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-mr-'))
try {
  check('findReportJson 递归找到 mutation.json / 旧名 / 无报告返回 null', () => {
    const d1 = path.join(tmp, 'mutation-report-a'); fs.mkdirSync(d1, { recursive: true })
    fs.writeFileSync(path.join(d1, 'mutation.json'), '{}')
    assert.strictEqual(findReportJson(d1), path.join(d1, 'mutation.json'))
    const d2 = path.join(tmp, 'mutation-report-b', 'reports', 'mutation'); fs.mkdirSync(d2, { recursive: true })
    fs.writeFileSync(path.join(d2, 'mutation.json'), '{}')
    assert.strictEqual(findReportJson(path.join(tmp, 'mutation-report-b')), path.join(d2, 'mutation.json'))
    const d3 = path.join(tmp, 'mutation-report-c'); fs.mkdirSync(d3, { recursive: true })
    fs.writeFileSync(path.join(d3, 'mutation-report.json'), '{}')
    assert.strictEqual(findReportJson(d3), path.join(d3, 'mutation-report.json'))
    const d4 = path.join(tmp, 'mutation-report-d'); fs.mkdirSync(d4, { recursive: true })
    assert.strictEqual(findReportJson(d4), null)
    assert.strictEqual(findReportJson(path.join(tmp, 'not-exist')), null)
  })

  // C10-052：`findReportJson` / `findReuseJson` 原是逐字复制的两份递归查找（只差文件名），
  // `readMatrixRunnerConfigs` / `readMatrixTimeouts` 是逐字复制的两份「读 mutation.yml + 解析 +
  // 任何失败降级空 Map」。副本一旦分叉，日报的「有报告/无报告」与「矩阵读不到」判据就会各说各话。
  // 门禁：树查找实现只准 1 处、矩阵读取实现只准 1 处（分析器的目录枚举是另一回事，故 withFileTypes 计 2）。
  check('C10-052 目录树查找 / 矩阵读取各自只有一处实现（禁止再出现逐字副本）', () => {
    const src = fs.readFileSync(path.join(__dirname, 'scripts', 'mutation-report.js'), 'utf8')
    const countOf = (needle) => src.split(needle).length - 1
    assert.strictEqual(countOf('fs.readFileSync(resolved, \'utf8\')'), 1,
      '「读 mutation.yml」只准一处实现（readMatrixYml）；矩阵读取副本会各自漂移')
    assert.strictEqual(countOf('fs.readdirSync(dir, { withFileTypes: true })'), 2,
      '递归目录遍历只准共享实现 1 处 + analyze 的入口枚举 1 处；多出来的那份就是 findReportJson/findReuseJson 的副本')
    // 两对 helper 必须都还导出且仍走共享实现（删名字会让上面的计数假绿）
    for (const name of ['findReportJson', 'findReuseJson', 'readMatrixRunnerConfigs', 'readMatrixTimeouts']) {
      assert.strictEqual(typeof require('./scripts/mutation-report.js')[name], 'function', `${name} 必须仍然导出`)
    }
  })

  check('analyzeSegment 正确解析统计 / 缺报告返回 error', () => {
    const d = path.join(tmp, 'mutation-report-utils'); fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'mutation.json'), JSON.stringify({
      files: {
        'u.js': {
          mutants: [
            { status: 'Killed' },
            { status: 'Survived', mutatorName: 'B', replacement: 'y', location: { start: { line: 5 } } },
            { status: 'NoCoverage' },
            { status: 'Timeout' }
          ]
        }
      }
    }))
    const r = analyzeSegment(tmp, { name: 'mutation-report-utils' })
    assert.strictEqual(r.seg, 'utils'); assert.strictEqual(r.total, 4)
    assert.strictEqual(r.killed, 1); assert.strictEqual(r.survived, 1)
    assert.strictEqual(r.noCoverage, 1); assert.strictEqual(r.timeout, 1)
    assert.strictEqual(r.score, 50)
    // F1：正常段必须带上报告文件时间（新鲜度闸门的输入）；取不到时间的段会被排除在比较之外
    assert.strictEqual(r.reportPath, path.join(d, 'mutation.json'), '正常段应返回报告路径')
    assert.ok(Number.isFinite(r.reportMtimeMs), `正常段应返回可比较的 mtime，实际 ${r.reportMtimeMs}`)
    assert.ok(Math.abs(r.reportMtimeMs - fs.statSync(path.join(d, 'mutation.json')).mtimeMs) < 1,
      '返回的 mtime 必须是该报告文件自身的时间')
    const missing = analyzeSegment(tmp, { name: 'mutation-report-nonexist' })
    assert.strictEqual(missing.error, '缺 mutation-report.json')
    assert.strictEqual(missing.reportMtimeMs, undefined, '缺报告的段不带时间（不参与新鲜度比较）')
  })

  // C10-023：不可计入状态必须被计数出来，否则 render 无从判断「这段其实没有有效变异体」。
  check('analyzeSegment 统计 RuntimeError / CompileError（C10-023 的输入）', () => {
    const d = path.join(tmp, 'mutation-report-all-re'); fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'mutation.json'), JSON.stringify({
      files: {
        'r.js': {
          mutants: [
            { status: 'RuntimeError', statusReason: 'boom' },
            { status: 'RuntimeError' },
            { status: 'RuntimeError' },
            { status: 'CompileError' },
            { status: 'Killed' }
          ]
        }
      }
    }))
    const r = analyzeSegment(tmp, { name: 'mutation-report-all-re' })
    assert.strictEqual(r.error, undefined, `合法报告不得被判错：${r.error}`)
    assert.strictEqual(r.total, 5, '不可计入状态同样计入 total（口径不变）')
    assert.strictEqual(r.runtimeError, 3, 'RuntimeError 必须单独计数')
    assert.strictEqual(r.compileError, 1, 'CompileError 必须单独计数')
    assert.strictEqual(validMutantCount(r), 1, '有效变异体只数 killed/timeout/survived/noCoverage')
    // 变异体列披露（C10-023 建议项）：只有存在不可计入状态时才加括号，正常段输出一字不变
    assert.strictEqual(formatTotalCell(r), '5（RE 3/CE 1）')
    assert.strictEqual(formatTotalCell({ total: 7, killed: 7 }), '7', '正常段不得出现括号（快照零漂移）')
  })

  // F1（mutation-json 返工）：预读大小上限必须由**生产调用方**注入——本用例把生产入口
  // analyzeSegment 的注入点钉死：设 XBK_MUTATION_REPORT_MAX_BYTES=4 时，7 字节的正常报告必须被
  // 「超过预读上限」拒绝；不设时同一报告正常解析。若调用方退回 readReportJson(path)（V3 打回的
  // 「护栏只在测试里成立」形态），前者会照常解析成功 → 本条红。
  check('analyzeSegment 经 XBK_MUTATION_REPORT_MAX_BYTES 注入预读上限（生产调用方不得省略）', () => {
    const d = path.join(tmp, 'mutation-report-cap-injection'); fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'mutation.json'), JSON.stringify({
      schemaVersion: '1.0',
      thresholds: { high: 80, low: 60, break: 65 },
      files: { 'cap.js': { language: 'javascript', source: 'x\n', mutants: [{ status: 'Killed' }] } }
    }))
    const prev = process.env.XBK_MUTATION_REPORT_MAX_BYTES
    try {
      delete process.env.XBK_MUTATION_REPORT_MAX_BYTES
      const ok = analyzeSegment(tmp, { name: 'mutation-report-cap-injection' })
      assert.strictEqual(ok.error, undefined, `默认上限下正常报告应解析成功，实际 ${ok.error}`)
      assert.ok(ok.total > 0, '正常段应统计出变异体')
      process.env.XBK_MUTATION_REPORT_MAX_BYTES = '4'
      const capped = analyzeSegment(tmp, { name: 'mutation-report-cap-injection' })
      assert.ok(capped.error && capped.error.includes('超过预读上限'),
        `生产调用方必须把环境变量里的预读上限传下去（4 字节上限应拒绝 7 字节报告），实际 error=${capped.error}`)
      assert.ok(capped.error.includes('4 字节'), `报错应带上限值，实际 ${capped.error}`)
    } finally {
      if (prev === undefined) delete process.env.XBK_MUTATION_REPORT_MAX_BYTES
      else process.env.XBK_MUTATION_REPORT_MAX_BYTES = prev
    }
  })

  // F4：报告顶层为 null/原始值时显式失败并走段级隔离。
  // 旧实现 report.files 在 try 外求值 → 裸 TypeError 逃出 analyzeSegment，整份日报一起崩；
  // 新实现把解析+聚合同处 try 内，返回带报告路径的 error（且不得伪装成 0 变异体的正常段）。
  check('analyzeSegment 报告顶层为 null 时返回带上下文的 error（不抛 TypeError）', () => {
    const d = path.join(tmp, 'mutation-report-null-report'); fs.mkdirSync(d, { recursive: true })
    const reportPath = path.join(d, 'mutation.json')
    fs.writeFileSync(reportPath, 'null')
    const r = analyzeSegment(tmp, { name: 'mutation-report-null-report' })
    assert.strictEqual(r.seg, 'null-report')
    assert.ok(/报告顶层结构非法（null）/.test(r.error), `error 应说明顶层结构非法，实际：${r.error}`)
    assert.ok(r.error.includes(reportPath), `error 应携带报告路径便于定位，实际：${r.error}`)
    assert.strictEqual(r.total, undefined, '损坏报告不得伪装成 0 变异体的正常段')
  })

  check('analyzeSegment 报告顶层为原始值时返回带上下文的 error', () => {
    const d = path.join(tmp, 'mutation-report-primitive-report'); fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'mutation.json'), '42')
    const r = analyzeSegment(tmp, { name: 'mutation-report-primitive-report' })
    assert.strictEqual(r.seg, 'primitive-report')
    assert.ok(/报告顶层结构非法（number）/.test(r.error), `error 应说明顶层结构非法，实际：${r.error}`)
    assert.strictEqual(r.total, undefined, '损坏报告不得伪装成 0 变异体的正常段')
  })

  check('analyze 遍历 mutation-report-* 子目录并跳过普通目录', () => {
    // 显式创建一个普通目录（非 mutation-report-* 前缀），验证被跳过
    const plainDir = path.join(tmp, 'reports')
    fs.mkdirSync(plainDir, { recursive: true })
    fs.writeFileSync(path.join(plainDir, 'mutation.json'), '{}') // 即使有 mutation.json 也不应被收录

    const results = analyze(tmp)
    assert.ok(Array.isArray(results), '应返回数组')
    assert.ok(results.length > 0, 'tmp 下有多个 mutation-report-* 子目录')
    // 所有 seg 已去除 mutation-report- 前缀
    assert.ok(results.every(r => !r.seg.startsWith('mutation-report-')), 'seg 应去除前缀')
    // 包含已知段
    const segs = results.map(r => r.seg)
    assert.ok(segs.includes('utils'), '应包含 utils 段')
    // 普通目录（如 reports/）不应被包含——精确匹配 seg 名，而非宽松 includes
    assert.ok(!segs.includes('reports'), '应跳过非 mutation-report-* 目录（reports 不应出现在结果中）')
  })

  // F4：段级隔离——null 报告段以 error 形式隔离，其余段正常返回（旧实现整个 analyze 抛 TypeError）
  check('analyze 遇损坏段只隔离该段，其余段仍正常返回', () => {
    const results = analyze(tmp)
    const broken = results.find(r => r.seg === 'null-report')
    assert.ok(broken, 'null 报告段应出现在结果中')
    assert.ok(/报告顶层结构非法/.test(broken.error), 'null 报告段应以 error 形式隔离')
    const utils = results.find(r => r.seg === 'utils')
    assert.ok(utils && utils.total === 4, '其余正常段（utils.total=4）不受损坏段影响')
  })

  check('analyze 空目录返回空数组', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-mr-empty-'))
    try {
      const results = analyze(emptyDir)
      assert.deepStrictEqual(results, [], '空目录应返回空数组')
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true })
    }
  })

  // C10-058：analyze() 是导出的**库函数**（测试与将来的调用方都直接用它），里面 process.exit(1) 会让
  // 调用方无法兜住：既不能降级、也不能把「参数写错」与「报告有问题」分开处理，整个宿主进程直接消失。
  // 契约改为抛 Error（消息与 CLI 文案一致），退出码由 main 的 catch 统一决定（仍 exit 1、文案不变）。
  check('C10-058 analyze 遇到坏目录抛错而不是 process.exit（调用方可兜住）', () => {
    const missing = path.join(tmp, 'c10058-not-exist')
    let err = null
    try { analyze(missing) } catch (e) { err = e }
    assert.ok(err instanceof Error, '不存在的目录必须抛错（process.exit 会让调用方拿不到控制权）')
    assert.ok(/报告目录不存在或不可访问/.test(err.message), `错误文案须与 CLI 一致，实际：${err.message}`)

    const filePath = path.join(tmp, 'c10058-a-file')
    fs.writeFileSync(filePath, 'x')
    let err2 = null
    try { analyze(filePath) } catch (e) { err2 = e }
    assert.ok(err2 instanceof Error, '传普通文件也必须抛错')
    assert.ok(/不是目录/.test(err2.message), `错误文案须点名「不是目录」，实际：${err2.message}`)
  })
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

// ===== F-04：落盘剥离 statusReason（writeStrippedReport）=====
// 根因（REV-CI）：stryker 的 command runner 把每个变异体的**整段测试输出**写进 statusReason——真实
// artifact 实测占 mutation-report.json 的 99.89%（103,101,102 字节 → 剥离后 116,206 字节）；而全仓两个
// 消费方（本文件的聚合与闸门 / readReportJson）都只在**内存**里剥掉它、从不写回 ⇒ 每份上传 artifact 与
// actions/cache 增量基线都白背这份废重。本组锁住「剥离后落盘」这一半的三条不变量：
//   ① 落盘报告不再含非空 statusReason；② 消费方读到的对象与剥离前**逐字段一致**（否则等于改了门禁输入）；
//   ③ 既有护栏（非普通文件拒绝 / 预读上限 / 绝不写半份报告）在写侧同样成立、不被绕过。
const { writeStrippedReport, readReportJson } = require('./scripts/mutation-json.js')

// 夹具：真 stryker schema 形状 + 量级贴近真实的「整段测试输出」（真实 avg 283,709 字节/条）。
// reason 里刻意含转义引号/反斜杠/换行——字节扫描的 stringEnd 必须按转义跳读，否则会截错边界。
const LONG_REASON = 'suite output "quoted" \\ backslash\nline\n'.repeat(10000) // ≈ 360 KB
// 该 reason 在 JSON 文本里的**转义后**字节序列：断言「原文件带着它 / 落盘文件不再带它」必须比对它，
// 直接比对未转义的 LONG_REASON 会因引号与换行被 JSON 转义而恒假（恒假断言等于没断言）。
const ESCAPED_REASON = JSON.stringify(LONG_REASON).slice(1, -1)
function stripFixture (reason) {
  const mutant = (over) => ({
    id: '0',
    mutatorName: 'BlockStatement',
    replacement: '{}',
    status: 'Killed',
    location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
    ...over
  })
  return {
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60, break: null },
    files: {
      'xbk_strip.js': {
        language: 'javascript',
        source: 'const x = 1\n',
        mutants: [
          mutant({ id: '0', statusReason: reason }),
          mutant({
            id: '1',
            mutatorName: 'BooleanLiteral',
            replacement: 'false',
            status: 'Survived',
            statusReason: reason,
            location: { start: { line: 3, column: 1 }, end: { line: 3, column: 2 } }
          })
        ]
      }
    }
  }
}

const stripTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-mr-strip-'))
try {
  check('writeStrippedReport 落盘报告不含 statusReason，且消费方读到的对象逐字段一致', () => {
    assert.strictEqual(typeof writeStrippedReport, 'function',
      'mutation-json.js 必须导出 writeStrippedReport（旧实现只在内存剥离、无写回 ⇒ 本条真红）')
    const p = path.join(stripTmp, 'mutation.json')
    fs.writeFileSync(p, JSON.stringify(stripFixture(LONG_REASON)))
    const beforeBytes = fs.readFileSync(p)
    // 消费方视角（经 readReportJson 内存剥离后的报告对象）：作为「语义未变」的比对基准
    const beforeParsed = JSON.parse(JSON.stringify(readReportJson(p)))
    assert.ok(beforeBytes.includes(Buffer.from(ESCAPED_REASON)), '夹具前提：原文件确实带着整段测试输出')

    const r = writeStrippedReport(p)
    assert.strictEqual(r.changed, true, '含非空 statusReason 时必须判定为已改写')
    assert.strictEqual(r.before, beforeBytes.length, 'before 必须等于剥离前的真实字节数')
    // 落盘后的大小/字节一次按 fd 取回（同一对象），不再「statSync 检查 → readFileSync 使用」二次按路径查找
    const afterRead = readAllViaFd(p)
    const afterBytes = afterRead.bytes
    assert.strictEqual(r.after, afterRead.size, 'after 必须等于落盘后的真实字节数')
    assert.strictEqual(r.saved, beforeBytes.length - r.after)
    assert.ok(r.after < beforeBytes.length / 100,
      `剥离后应缩到 1% 以下，实际 ${beforeBytes.length} → ${r.after}`)

    assert.ok(!afterBytes.includes(Buffer.from(ESCAPED_REASON)), '落盘文件不得再含 statusReason 原文')
    assert.ok(!/"statusReason"\s*:\s*"[^"]/.test(afterBytes.toString('utf8')),
      '落盘文件不得含非空 statusReason 值')
    assert.strictEqual((afterBytes.toString('utf8').match(/"statusReason":""/g) || []).length, 2,
      '两个 statusReason 字段都应保留为空串（不删字段，消费方逐字段一致）')
    assert.doesNotThrow(() => JSON.parse(afterBytes.toString('utf8')), '落盘文件必须是合法 JSON')

    // ①/②：消费方读到的对象逐字段一致（剥离前后同一读取路径）
    assert.deepStrictEqual(readReportJson(p), beforeParsed, '剥离不得改变任何消费方读到的字段')

    // 幂等：已剥离的文件再剥一次必须是「不改写」（否则每次跑都会白刷 mtime）
    const again = writeStrippedReport(p)
    assert.strictEqual(again.changed, false, '已剥离文件重复剥离必须判定为无需改写')
    assert.deepStrictEqual(readAllViaFd(p).bytes, afterBytes, '幂等调用不得改动字节')
  })

  check('剥离前后 analyzeSegment 聚合结果逐字段一致（门禁输入语义零变化）', () => {
    const segName = 'mutation-report-strip'
    const d = path.join(stripTmp, segName)
    fs.mkdirSync(d, { recursive: true })
    const p = path.join(d, 'mutation.json')
    fs.writeFileSync(p, JSON.stringify(stripFixture(LONG_REASON)))
    const before = analyzeSegment(stripTmp, { name: segName })
    assert.strictEqual(before.error, undefined, `夹具必须能被正常解析，实际 error=${before.error}`)
    assert.strictEqual(before.total, 2)
    writeStrippedReport(p)
    const after = analyzeSegment(stripTmp, { name: segName })
    // reportMtimeMs 是唯一允许变化的字段：文件被原子替换，mtime 本就该是「本次改写时刻」——新鲜度闸门
    // 只用它判「是否本轮产出」（剥离发生在 stryker 刚产出之后，仍晚于 run_started_at），其余字段必须逐字相同。
    assert.deepStrictEqual({ ...after, reportMtimeMs: 0 }, { ...before, reportMtimeMs: 0 },
      '聚合结果必须逐字段一致（仅 reportMtimeMs 因原子替换而变）')
    assert.strictEqual(after.score, before.score, '分数必须一致')
    assert.strictEqual(after.survivedMutants.length, before.survivedMutants.length, '存活清单条数必须一致')
  })

  check('写侧不得绕过护栏：非普通文件（目录/符号链接）一律拒写且目标不被破坏', () => {
    const dir = path.join(stripTmp, 'a-dir'); fs.mkdirSync(dir, { recursive: true })
    assert.throws(() => writeStrippedReport(dir), /不是普通文件/, '目录必须拒写')

    // 符号链接：写回走同目录临时文件 + rename，跟随链接会「把链接换成普通文件而真实目标不变」——
    // 那是静默写错对象，必须 fail-closed 拒绝（与「不是普通文件一律拒绝」同一口径）。
    const target = path.join(stripTmp, 'link-target.json')
    fs.writeFileSync(target, JSON.stringify(stripFixture(LONG_REASON)))
    const beforeTarget = fs.readFileSync(target)
    const link = path.join(stripTmp, 'link.json')
    fs.symlinkSync(target, link)
    assert.throws(() => writeStrippedReport(link), /不是普通文件/, '符号链接必须拒写')
    assert.ok(fs.lstatSync(link).isSymbolicLink(), '拒写后链接必须仍是链接（不得被换成普通文件）')
    assert.deepStrictEqual(fs.readFileSync(target), beforeTarget, '拒写后真实目标必须逐字节不变')
  })

  check('写侧不得绕过护栏：超过预读上限时拒绝且原文件不被改动', () => {
    const p = path.join(stripTmp, 'capped.json')
    fs.writeFileSync(p, JSON.stringify(stripFixture(LONG_REASON)))
    const before = fs.readFileSync(p)
    // 写侧复用 readGuardedBytes ⇒ 预读上限（默认 2 GiB，生产调用方经 XBK_MUTATION_REPORT_MAX_BYTES 注入）
    // 与读侧同一条代码路径；这里给一个 1 KiB 的注入值钉死该分支。
    assert.throws(() => writeStrippedReport(p, { maxFileBytes: 1024 }), /超过预读上限/,
      '超过预读上限必须拒绝（写侧不得绕过大小守卫）')
    assert.deepStrictEqual(fs.readFileSync(p), before, '拒绝后原文件必须逐字节不变')
  })

  check('fail-closed：剥离后 JSON 非法时绝不落盘（不留半份报告、无 .tmp 残留）', () => {
    const p = path.join(stripTmp, 'corrupt.json')
    // 含字符串型 statusReason 字段、但整体不是合法 JSON（截断）。写侧必须「发现了字段也不写」：
    // 报告是 validateSegments/validateFreshness 的门禁输入，宁可显式失败也不能把不可解析的内容写到磁盘。
    const corrupt = '{"statusReason":"' + 'X'.repeat(1000) + '"'
    fs.writeFileSync(p, corrupt)
    const before = fs.readFileSync(p)
    assert.throws(() => writeStrippedReport(p), /拒绝落盘/, '剥离后 JSON 非法必须拒绝落盘')
    assert.deepStrictEqual(fs.readFileSync(p), before, '原文件必须逐字节不变（不得写半份）')
    assert.deepStrictEqual(fs.readdirSync(stripTmp).filter(f => f.startsWith('.corrupt.json')), [],
      '失败路径不得残留临时文件')
  })

  check('fail-closed：无 statusReason 的损坏报告（输入本身不是合法 JSON）同样响亮失败，不得当成「未改写」', () => {
    const p = path.join(stripTmp, 'corrupt-no-reason.json')
    // 截断的报告：没有任何字符串型 statusReason ⇒ strippedLength === buf.length，旧实现据此走「无变化」
    // 快路径直接 return changed:false（不做任何 JSON 校验），CLI 于是 exit 0 并打印「无 statusReason 可剥」，
    // 把「文件已损坏」谎报成「无须改写」的成功。报告是 validateSegments/validateFreshness 的门禁输入，
    // 这种静默成功必须变成响亮失败。
    const truncated = '{"schemaVersion":"1.0","files":{"a.js":{"mutants":['
    fs.writeFileSync(p, truncated)
    const before = readAllViaFd(p)
    assert.throws(
      () => writeStrippedReport(p),
      (err) => {
        assert.ok(/不是合法 JSON（无可剥离内容/.test(err.message),
          `报错应说明「输入本身不是合法 JSON、无可剥离内容」，不得说「剥离后非法」（其实没剥离），实际：${err.message}`)
        assert.ok(err.message.includes(p), `报错应携带文件路径便于定位，实际：${err.message}`)
        assert.ok(err.message.includes(`原始 ${before.size} 字节`), `报错应携带原始尺寸，实际：${err.message}`)
        return true
      },
      '无 statusReason 的损坏报告必须抛错（旧实现返回 changed:false ⇒ 本条真红）'
    )
    const after = readAllViaFd(p)
    assert.deepStrictEqual(after.bytes, before.bytes, '失败路径必须逐字节不改动文件（不得改写损坏报告）')
    assert.strictEqual(after.mtimeMs, before.mtimeMs, '失败路径不得触碰 mtime（新鲜度闸门判据）')
    assert.deepStrictEqual(fs.readdirSync(stripTmp).filter(f => f.startsWith('.corrupt-no-reason.json')), [],
      '失败路径不得残留 .tmp 临时文件')
  })

  check('无 statusReason 时不改写文件也不动 mtime（避免无谓刷新新鲜度判据）', () => {
    const p = path.join(stripTmp, 'no-reason.json')
    const payload = JSON.stringify(stripFixture(undefined)) // 值为 undefined ⇒ JSON.stringify 省略该键
    fs.writeFileSync(p, payload)
    const before = readAllViaFd(p)
    const r = writeStrippedReport(p)
    assert.strictEqual(r.changed, false, '无 statusReason 时必须判定为无需改写')
    assert.strictEqual(r.saved, 0)
    const after = readAllViaFd(p)
    assert.strictEqual(after.bytes.toString('utf8'), payload, '字节必须逐字不变')
    assert.strictEqual(after.mtimeMs, before.mtimeMs, '未改写时 mtime 必须不变')
  })
} finally {
  fs.rmSync(stripTmp, { recursive: true, force: true })
}

// 回归测试：大数量截断分支——Top10 文件 / Top15 变异类型 / 30+ 存活变异体
// 构造 31 个存活变异体，每个 file 和 mutator 都不同，一次覆盖三个截断边界。
check('render 大数量截断：Top10 文件 + Top15 变异类型 + 30+ 存活变异体', () => {
  const mutants = []
  for (let i = 1; i <= 31; i++) {
    const idx = String(i).padStart(2, '0')
    mutants.push({
      file: `src/file${idx}.js`,
      line: i,
      mutator: `Mutator${idx}`,
      replacement: `repl${idx}`
    })
  }
  const bigFixture = [{
    seg: 'big-seg',
    total: 100,
    killed: 69,
    survived: 31,
    noCoverage: 0,
    timeout: 0,
    score: 69,
    survivedMutants: mutants
  }]
  const out = render(bigFixture)
  const lines = out.split('\n')
  // Top10 文件表格：定位"存活最多的文件 Top 10"段，数数据行（排除表头/分隔/空行）
  const fileStart = lines.findIndex(l => l.includes('存活最多的文件 Top 10'))
  const fileRows = []
  for (let i = fileStart + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) break
    if (lines[i].startsWith('| `')) fileRows.push(lines[i])
  }
  assert.strictEqual(fileRows.length, 10, `Top10 文件表格应只有10行，实际${fileRows.length}行`)
  // 计数全为 1 时并列名次无稳定先后，故只做集合断言（10 个互不相同的合法文件项），
  // 不依赖 Array.prototype.sort 稳定性 / Object 键插入序，避免实现细节变更引发 flake。
  const fileNames = fileRows.map(l => l.match(/`([^`]+)`/)[1])
  assert.strictEqual(new Set(fileNames).size, 10, 'Top10 表格应含 10 个互不重复的文件')
  assert.ok(fileNames.every(f => /^src\/file\d{2}\.js$/.test(f)), '每行应是合法的 src/fileNN.js 项')
  // Top15 变异类型表格：定位"存活变异类型分布 Top 15"段，数数据行
  const kindStart = lines.findIndex(l => l.includes('存活变异类型分布 Top 15'))
  const kindRows = []
  for (let i = kindStart + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) break
    if (lines[i].startsWith('| Mutator')) kindRows.push(lines[i])
  }
  assert.strictEqual(kindRows.length, 15, `Top15 变异类型表格应只有15行，实际${kindRows.length}行`)
  const kindNames = kindRows.map(l => l.match(/\| (Mutator\d+) \|/)[1])
  assert.strictEqual(new Set(kindNames).size, 15, 'Top15 表格应含 15 个互不重复的变异类型')
  assert.ok(kindNames.every(k => /^Mutator\d{2}$/.test(k)), '每行应是合法的 MutatorNN 项')
  // 30+ 存活变异体：显示前 30 个 + "还有 1 个"
  assert.ok(out.includes('存活变异体（31 个）'), '应显示总存活数 31')
  assert.ok(out.includes('src/file01.js:1'), '应包含第1个存活变异体')
  assert.ok(out.includes('src/file30.js:30'), '应包含第30个存活变异体')
  assert.ok(!out.includes('src/file31.js:31'), '不应包含第31个存活变异体（>30截断）')
  assert.ok(out.includes('还有 1 个'), '应显示"还有 1 个"截断提示')
})

// === postIssue 单元测试（mock global.fetch，async IIFE 按顺序执行）===
;(async function runPostIssueTests () {
  const ORIG_TOKEN = process.env.GITHUB_TOKEN
  const ORIG_REPO = process.env.GITHUB_REPOSITORY
  const ORIG_FETCH = global.fetch
  let asyncPass = 0

  function mockFetch (responses) {
    let callIdx = 0
    // 记录真实发出的请求序列（方法 + URL）：跟踪 issue 的口径里「先重开还是先追评」「有没有偷偷新建
    // 第二条 issue」都只能从调用顺序看出来，响应对象顺序本身证明不了。
    const calls = []
    global.fetch = async function (url, opts) {
      const r = responses[callIdx++]
      if (!r) throw new Error(`unexpected fetch call #${callIdx}: ${url}`)
      if (r instanceof Error) throw r // F7：模拟网络异常/超时拒绝（不是响应对象）
      r.capturedUrl = url
      r.capturedOpts = opts
      calls.push({ method: (opts && opts.method) || 'GET', url: String(url) })
      return r
    }
    return calls
  }

  function makeRes (ok, status, body) {
    return {
      ok,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body)
    }
  }

  async function acheck (name, fn) {
    try { await fn(); asyncPass++; pass++ } catch (e) { fail++; console.error(`❌ ${name}\n   ${e.message}`); process.exitCode = 1 }
  }

  await acheck('postIssue 缺少 GITHUB_TOKEN 时抛错', async () => {
    delete process.env.GITHUB_TOKEN
    await assert.rejects(() => postIssue('body'), /缺少 GITHUB_TOKEN/)
  })

  // C10-026：缺 GITHUB_REPOSITORY 时绝不回落到硬编码的他仓。旧实现 `process.env.GITHUB_REPOSITORY ||
  // 'junhanw868-bot/notes'`：CI 漏传该变量（本地 `--issue` 也常见）时，日报会被静默 POST 到另一个
  // 仓库——既污染他仓，又让本仓永远看不到日报，属于「配置缺失被伪装成正常工作」。口径与上面缺 token
  // 一致：fail-closed 抛错，且**一个请求都不发**（不允许用空仓库名先探一次）。
  await acheck('C10-026 postIssue 缺少 GITHUB_REPOSITORY 时抛错且不发出任何请求（不得回落硬编码他仓）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    delete process.env.GITHUB_REPOSITORY
    const calls = []
    global.fetch = async function (url) {
      calls.push(String(url))
      throw new Error(`缺仓库变量时不应发出任何请求：${url}`)
    }
    try {
      await assert.rejects(() => postIssue('body'), /GITHUB_REPOSITORY/)
    } finally {
      process.env.GITHUB_REPOSITORY = 'owner/repo'
    }
    assert.deepStrictEqual(calls, [], `缺仓库变量时必须直接失败，实际发出：${calls.join(', ')}`)
  })

  // ===== 固定跟踪 issue（v3.388）：日报不再每天新建一条，当日正文作为评论追加 ===================
  // 去重锚点是评论正文里的 `<!-- mutation-daily:YYYY-MM-DD -->`（上海日期）——标题已不含日期，靠标题
  // 去重在这套形态下必然失效。下面五类口径各一条：无则新建 / 有则追评 / 同日跳过 / 关闭后重开 / 只读
  // 查询失败仍照发（fail-open）。
  const trackerOf = (over = {}) => ({
    number: 42,
    state: 'open',
    title: TRACKER_ISSUE_TITLE,
    html_url: 'https://github.com/owner/repo/issues/42',
    ...over
  })
  const yesterdayKey = () => shanghaiDate(new Date(Date.now() - 86400000))

  await acheck('postIssue 跟踪 issue 存在且当日评论已追加过时跳过发布', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const today = shanghaiDate()
    const tracker = trackerOf()
    const listRes = makeRes(true, 200, [tracker])
    const commentsRes = makeRes(true, 200, [{ id: 1, body: `<!-- mutation-daily:${today} -->\n\n## 🧬 变异测试日报` }])
    // 历史日报清理会单独拉一次 open 列表（见 postIssue 的调用点）；本轮没有更早的日报 ⇒ 空列表。
    const cleanupRes = makeRes(true, 200, [])
    const calls = mockFetch([listRes, commentsRes, cleanupRes])
    const result = await postIssue('test body')
    assert.strictEqual(result.skipped, true)
    assert.strictEqual(result.number, 42)
    assert.strictEqual(result.html_url, tracker.html_url)
    assert.ok(listRes.capturedUrl.includes('/issues?state=all'), '应调用列表查询 API')
    assert.ok(commentsRes.capturedUrl.includes('/issues/42/comments?per_page=100&since='),
      `去重前应拉评论列表（只取当日起），实际：${commentsRes.capturedUrl}`)
    assert.ok(cleanupRes.capturedUrl.includes('state=open'), '清理候选必须单独查 open 列表（不复用 state=all 的 100 条窗口）')
    assert.deepStrictEqual(calls.map(c => c.method), ['GET', 'GET', 'GET'], '跳过分支不得产生任何写请求')
  })

  await acheck('postIssue 无跟踪 issue 时按固定标题新建（body 即当日日报）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [])
    const createdIssue = { number: 99, html_url: 'https://github.com/owner/repo/issues/99', title: TRACKER_ISSUE_TITLE }
    const createRes = makeRes(true, 201, createdIssue)
    const cleanupRes = makeRes(true, 200, [])
    mockFetch([listRes, createRes, cleanupRes])
    const result = await postIssue('test body content')
    assert.strictEqual(result.number, 99)
    assert.strictEqual(result.html_url, createdIssue.html_url)
    assert.strictEqual(result.skipped, undefined)
    const postBody = JSON.parse(createRes.capturedOpts.body)
    assert.strictEqual(postBody.title, TRACKER_ISSUE_TITLE, '首建的就是固定跟踪 issue（标题不带日期）')
    assert.ok(!DAILY_REPORT_TITLE_RE.test(postBody.title), '跟踪标题不得匹配按日日报正则（否则每天被清理逻辑关掉）')
    // 初始 body 必须带同日标记：它承载「第一天」的日报，同日第二次运行时还没有评论，只能靠 body 认出来。
    assert.ok(postBody.body.startsWith(`<!-- mutation-daily:${shanghaiDate()} -->`),
      `首建 body 必须带同日标记，实际：${String(postBody.body).slice(0, 60)}`)
    assert.ok(postBody.body.endsWith('test body content'), '标记之后必须原样跟当日日报正文')
    // #30 修复：验证列表查询和创建请求的 method/per_page/creator 参数（篡改存活）
    // 列表查询：GET 方法，URL 含 per_page=100 和 creator=github-actions[bot]
    assert.ok(listRes.capturedOpts.method === undefined || listRes.capturedOpts.method === 'GET', '列表查询应为 GET（默认或显式）')
    assert.ok(listRes.capturedUrl.includes('per_page=100'), '列表查询 URL 应包含 per_page=100')
    assert.ok(listRes.capturedUrl.includes('creator='), '列表查询 URL 应包含 creator 过滤参数')
    assert.ok(listRes.capturedUrl.includes('github-actions'), 'creator 应为 github-actions[bot]')
    // 创建请求：POST 方法，Content-Type 为 application/json
    assert.strictEqual(createRes.capturedOpts.method, 'POST', '创建 Issue 应为 POST 方法')
    assert.strictEqual(createRes.capturedOpts.headers['Content-Type'], 'application/json', '创建请求 Content-Type 应为 application/json')
    assert.ok(createRes.capturedOpts.headers.Authorization.includes('test-token'), '创建请求应携带 Authorization token')
  })

  // 第一天就重跑（CodeRabbit 评审）：跟踪 issue 是当天新建的，日报在**初始 body** 里、还没有任何评论。
  // 去重必须先看 body——只看评论会再追一条重复日报。
  await acheck('postIssue 首建当天重跑：body 已有当日标记 ⇒ 跳过且不查评论、不写任何东西', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const today = shanghaiDate()
    const tracker = trackerOf({ number: 61, body: withDailyMarker('## 今天的日报', today) })
    const listRes = makeRes(true, 200, [tracker])
    const cleanupRes = makeRes(true, 200, [])
    const calls = mockFetch([listRes, cleanupRes])
    const result = await postIssue('## 今天的日报（重跑）')
    assert.strictEqual(result.skipped, true, 'body 里的当日标记必须被认出来（否则每天多一条评论）')
    assert.strictEqual(result.number, 61)
    assert.deepStrictEqual(calls.map(c => c.method), ['GET', 'GET'],
      `跳过分支只允许两次只读请求（列表 + 清理候选），绝不能去查评论或写评论，实际：${JSON.stringify(calls)}`)
    assert.ok(!calls.some(c => c.url.includes('/comments')), 'body 命中时不必再查评论（省一次请求）')
  })

  await acheck('postIssue 跟踪 issue 存在时追加评论（不新建 issue）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const today = shanghaiDate()
    const tracker = trackerOf({ number: 77, html_url: 'https://github.com/owner/repo/issues/77' })
    const listRes = makeRes(true, 200, [tracker])
    // 昨天的标记不得命中：去重按「当日」判，不是「有任何标记就跳过」。
    const commentsRes = makeRes(true, 200, [{ id: 1, body: `<!-- mutation-daily:${yesterdayKey()} -->\n\n## 昨天` }])
    const commentPost = makeRes(true, 201, { id: 2 })
    const cleanupRes = makeRes(true, 200, [])
    const calls = mockFetch([listRes, commentsRes, commentPost, cleanupRes])
    const result = await postIssue('today body')
    assert.strictEqual(result.number, 77)
    assert.strictEqual(result.html_url, tracker.html_url)
    assert.ok(!('skipped' in result), '追加评论不是跳过，不得标 skipped')
    assert.strictEqual(result.commentAdded, true)
    assert.strictEqual(commentPost.capturedOpts.method, 'POST')
    assert.ok(commentPost.capturedUrl.endsWith('/repos/owner/repo/issues/77/comments'),
      `应 POST 到评论端点（不是新建 issue），实际：${commentPost.capturedUrl}`)
    assert.ok(commentPost.capturedOpts.signal instanceof AbortSignal, '追加评论必须带超时（不得裸奔）')
    const payload = JSON.parse(commentPost.capturedOpts.body)
    assert.ok(payload.body.startsWith(`<!-- mutation-daily:${today} -->`),
      `评论正文必须以同日标记开头，实际：${payload.body.slice(0, 80)}`)
    assert.ok(payload.body.includes('today body'), '评论正文必须带当日日报')
    assert.deepStrictEqual(calls.map(c => c.method), ['GET', 'GET', 'POST', 'GET'], '不得再新建第二条 issue')
  })

  await acheck('postIssue 跟踪 issue 被关闭后先 PATCH state=open 再追加评论', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const tracker = trackerOf({ number: 88, state: 'closed', html_url: 'https://github.com/owner/repo/issues/88' })
    const listRes = makeRes(true, 200, [tracker])
    const reopenRes = makeRes(true, 200, { number: 88, state: 'open' })
    const commentsRes = makeRes(true, 200, [])
    const commentPost = makeRes(true, 201, { id: 3 })
    const cleanupRes = makeRes(true, 200, [])
    const calls = mockFetch([listRes, reopenRes, commentsRes, commentPost, cleanupRes])
    const result = await postIssue('body after reopen')
    assert.strictEqual(result.reopened, true)
    assert.strictEqual(result.commentAdded, true)
    assert.strictEqual(reopenRes.capturedOpts.method, 'PATCH')
    assert.ok(reopenRes.capturedUrl.endsWith('/repos/owner/repo/issues/88'), `重开应 PATCH 该 issue，实际：${reopenRes.capturedUrl}`)
    assert.deepStrictEqual(JSON.parse(reopenRes.capturedOpts.body), { state: 'open' }, '重开请求体只翻 state')
    assert.ok(reopenRes.capturedOpts.signal instanceof AbortSignal, '重开请求必须带超时')
    assert.deepStrictEqual(calls.map(c => c.method), ['GET', 'PATCH', 'GET', 'POST', 'GET'],
      '必须先重开再追评（顺序反了 = 日报打进一条已关闭的 issue）')
  })

  await acheck('跟踪 issue 重开失败（PATCH 500）时只 warn 并仍追加评论（fail-open）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [trackerOf({ number: 66, state: 'closed' })])
    const reopenRes = makeRes(false, 500, { message: 'REMOTE-REOPEN-BODY' })
    const commentsRes = makeRes(true, 200, [])
    const commentPost = makeRes(true, 201, { id: 4 })
    mockFetch([listRes, reopenRes, commentsRes, commentPost, makeRes(true, 200, [])])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    let result
    try {
      result = await postIssue('body')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(result.commentAdded, true, '重开失败不得吞掉当日日报（GitHub 允许评论已关闭 issue）')
    assert.strictEqual(result.reopened, false)
    assert.strictEqual(commentPost.capturedOpts.method, 'POST', '仍必须尝试追加评论')
    assert.strictEqual(warns.length, 1, `应恰好 warn 一次，实际 ${warns.length}：${JSON.stringify(warns)}`)
    assert.ok(warns[0].includes('HTTP 500') && warns[0].includes('重新打开失败'), `warn 应带状态码与根因，实际：${warns[0]}`)
    assert.ok(!warns[0].includes('REMOTE-REOPEN-BODY'), 'S5145：远端响应体不得进日志')
    assert.ok(!/[\r\n]/.test(warns[0]), 'warn 不得含换行（防伪造日志行）')
  })

  // 去重是「别刷两遍」，日报发不出去是「今天什么都没看到」——只读链路失败一律 fail-open，且必须留痕。
  await acheck('跟踪 issue 当日评论查询失败时仍追加（fail-open，不得吞掉日报）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const timeoutErr = new Error('The operation was aborted due to timeout')
    timeoutErr.name = 'TimeoutError'
    const scenarios = [
      makeRes(false, 502, { message: 'bad gateway body' }),
      { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') }, text: async () => '<html>' },
      timeoutErr
    ]
    for (const commentsRes of scenarios) {
      const listRes = makeRes(true, 200, [trackerOf({ number: 55 })])
      const commentPost = makeRes(true, 201, { id: 5 })
      mockFetch([listRes, commentsRes, commentPost, makeRes(true, 200, [])])
      const warns = []
      const origWarn = console.warn
      console.warn = (...args) => { warns.push(args.join(' ')) }
      let result
      try {
        result = await postIssue('body')
      } finally {
        console.warn = origWarn
      }
      assert.strictEqual(result.commentAdded, true, '去重查询失败必须照常追加（否则当天日报被静默吞掉）')
      assert.strictEqual(commentPost.capturedOpts.method, 'POST')
      assert.strictEqual(warns.length, 1, `应恰好 warn 一次，实际 ${warns.length}：${JSON.stringify(warns)}`)
      assert.ok(warns[0].includes('跳过去重直接追加'), `warn 必须说明去重被跳过，实际：${warns[0]}`)
      assert.ok(!warns[0].includes('bad gateway body') && !warns[0].includes('<html>'), 'S5145：远端响应体不得进日志')
      assert.ok(!/[\r\n]/.test(warns[0]), 'warn 不得含换行')
    }
  })

  // hasCommentedToday 的三态（命中 / 未命中 / 失败）单独测：它是去重的唯一判据，失败必须返回 false
  // （「当作没发过」）——返回 true 会把当天日报直接吞掉。
  // 2026-11-01（CodeRabbit 评审）：GitHub 的评论列表**默认按 id 升序**，只用 per_page=100 拿到的是最旧
  // 100 条 ⇒ 这里必须断言 `since` 恰好是「当日 00:00（上海）换算的 UTC 时刻」，而不是「某次请求带了 since」。
  await acheck('hasCommentedToday：命中 / 未命中 / 查询失败三态，失败按「没发过」处理且只 warn 一次', async () => {
    const today = shanghaiDate()
    const sinceIso = new Date(`${today}T00:00:00+08:00`).toISOString()
    assert.ok(sinceIso.endsWith('T16:00:00.000Z'), `上海日 00:00 对应的 UTC 必须是前一日 16:00Z，实际：${sinceIso}`)
    let seenUrl = ''
    let seenOpts = null
    const okRes = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => '' })
    const hit = await hasCommentedToday({
      repo: 'o/r',
      number: 7,
      token: 't',
      today,
      fetchImpl: async (url, opts) => { seenUrl = url; seenOpts = opts; return okRes([{ body: `<!-- mutation-daily:${today} -->` }]) }
    })
    assert.strictEqual(hit, true)
    assert.ok(seenUrl.endsWith(`/repos/o/r/issues/7/comments?per_page=100&since=${encodeURIComponent(sinceIso)}`),
      `评论查询必须只取当日起（since=当日 00:00 上海），实际：${seenUrl}`)
    assert.ok(!seenUrl.includes('&page='), '不得靠翻页拿最新评论（默认升序 + 翻页会在 100 条后失效）')
    assert.ok(seenOpts.signal instanceof AbortSignal, '评论查询必须带超时')
    const miss = await hasCommentedToday({ repo: 'o/r', number: 7, token: 't', today, fetchImpl: async () => okRes([{ body: '无标记' }]) })
    assert.strictEqual(miss, false)
    const notOk = await hasCommentedToday({ repo: 'o/r', number: 7, token: 't', today, fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}), text: async () => '' }) })
    assert.strictEqual(notOk, false, '非 2xx 必须按「没发过」处理（fail-open）')
    // today 形态非法（不是真实日期）⇒ toISOString 抛 RangeError，必须落进既有的 fail-open，不得炸穿调用方
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    let failed
    let badDay
    let badDayCalls = 0
    try {
      failed = await hasCommentedToday({ repo: 'o/r', number: 7, token: 't', today, fetchImpl: async () => { throw new Error('boom-net') } })
      badDay = await hasCommentedToday({
        repo: 'o/r',
        number: 7,
        token: 't',
        today: '2026-13-45',
        fetchImpl: async () => { badDayCalls++; return okRes([]) }
      })
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(failed, false, '异常必须按「没发过」处理（fail-open）')
    assert.strictEqual(badDay, false, '非法 today 也必须按「没发过」处理（fail-open）')
    assert.strictEqual(badDayCalls, 0, '非法 today 应在发请求之前就被 RangeError 拦下（不带坏参数打远端）')
    assert.strictEqual(warns.length, 2, `应恰好 warn 两次，实际 ${warns.length}：${JSON.stringify(warns)}`)
    assert.ok(warns[0].includes('boom-net'), `warn 应带根因，实际：${warns[0]}`)
    assert.ok(!/[\r\n]/.test(warns[1]), 'warn 不得含换行')
  })

  await acheck('postIssue 列表查询失败时跳过去重直接创建', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(false, 500, { message: 'server error' })
    const createdIssue = { number: 100, html_url: 'https://github.com/owner/repo/issues/100' }
    const createRes = makeRes(true, 201, createdIssue)
    mockFetch([listRes, createRes, makeRes(true, 200, [])])
    const result = await postIssue('body')
    assert.strictEqual(result.number, 100, '列表失败时应直接创建')
    // 降级形态：查不到跟踪 issue 时**不能**再建一条同名跟踪 issue（下一天又会找不到），退回旧的按日标题，
    // 由下一次运行的清理逻辑收掉。日报不因为一次查询失败而丢失。
    assert.strictEqual(JSON.parse(createRes.capturedOpts.body).title, `🧬 变异测试日报 ${shanghaiDate()}`,
      '跟踪 issue 查询失败时应退化回按日标题（可被后续清理收掉）')
  })

  // F7：列表查询非 2xx 的静默降级必须有可观测输出（console.warn + 真实状态码）
  await acheck('postIssue 列表查询失败时输出可观测的降级 warn（含状态码）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(false, 503, { message: 'unavailable' })
    const createdIssue = { number: 101, html_url: 'https://github.com/owner/repo/issues/101' }
    const createRes = makeRes(true, 201, createdIssue)
    // 清理查询给空列表：本条只数「去重降级」那一条 warn，历史清理不得额外添噪声
    mockFetch([listRes, createRes, makeRes(true, 200, [])])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    try {
      const result = await postIssue('body')
      assert.strictEqual(result.number, 101, '列表失败时仍应降级为直接创建')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(warns.length, 1, `列表查询失败应恰好 warn 一次，实际 ${warns.length} 次`)
    assert.ok(warns[0].includes('HTTP 503'), `warn 应携带真实状态码，实际：${warns[0]}`)
  })

  await acheck('postIssue 创建 Issue 失败时抛错', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [])
    const createRes = makeRes(false, 403, { message: 'Forbidden' })
    mockFetch([listRes, createRes])
    await assert.rejects(() => postIssue('body'), /发 Issue 失败，HTTP 状态码：403/)
  })

  // F7：列表 API 返回 200 但响应体非 JSON（代理页/限流说明页）——旧实现 `await listRes.json()` 未包 try，
  // SyntaxError 逃出 postIssue，当天日报直接不发。现在必须降级为「跳过去重直接创建」并 warn 留痕，
  // 且 warn 文本不得含换行（防伪造日志行）。
  await acheck('postIssue 列表查询 200 非 JSON 时降级为直接创建并 warn（不再抛 SyntaxError）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = {
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token <\nin JSON at position 0') },
      text: async () => '<html>'
    }
    const createdIssue = { number: 102, html_url: 'https://github.com/owner/repo/issues/102' }
    const createRes = makeRes(true, 201, createdIssue)
    mockFetch([listRes, createRes, makeRes(true, 200, [])])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    try {
      const result = await postIssue('body')
      assert.strictEqual(result.number, 102, '200 非 JSON 的列表响应应降级为直接创建')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(warns.length, 1, `应恰好 warn 一次，实际 ${warns.length} 次：${JSON.stringify(warns)}`)
    assert.ok(warns[0].includes('Unexpected token <'), `warn 应带根因，实际：${warns[0]}`)
    assert.ok(!/[\r\n]/.test(warns[0]), `warn 文本不得含换行，实际：${JSON.stringify(warns[0])}`)
  })

  // F7：列表查询网络异常/超时——旧实现会让整个 postIssue 失败；现按同一口径降级为直接创建。
  await acheck('postIssue 列表查询网络异常时降级为直接创建并 warn', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const timeoutErr = new Error('The operation was aborted due to timeout')
    timeoutErr.name = 'TimeoutError'
    const createdIssue = { number: 103, html_url: 'https://github.com/owner/repo/issues/103' }
    const createRes = makeRes(true, 201, createdIssue)
    mockFetch([timeoutErr, createRes, makeRes(true, 200, [])])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    try {
      const result = await postIssue('body')
      assert.strictEqual(result.number, 103, '列表查询超时应降级为直接创建')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(warns.length, 1, `应恰好 warn 一次，实际 ${warns.length} 次`)
    assert.ok(warns[0].includes('aborted due to timeout'), `warn 应带根因，实际：${warns[0]}`)
  })

  // F7：去重列表查询必须带 AbortSignal 超时（旧实现 fetch 无超时，列表接口挂住会拖死整个 report job）。
  await acheck('postIssue 列表查询携带 AbortSignal 超时', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [])
    const createRes = makeRes(true, 201, { number: 104, html_url: 'https://github.com/owner/repo/issues/104' })
    const cleanupRes = makeRes(true, 200, [])
    mockFetch([listRes, createRes, cleanupRes])
    await postIssue('body')
    assert.ok(listRes.capturedOpts.signal instanceof AbortSignal,
      '列表查询必须带 AbortSignal 超时（无超时会让日报 job 无限等待）')
    // C10-024：POST 也要有自己的超时（见下一条专测）；这里只锁「不被列表查询那一个绑住」——
    // 两者各自独立计时，否则一次 15s 的列表超时会连带把创建请求掐掉。
    assert.notStrictEqual(createRes.capturedOpts.signal, listRes.capturedOpts.signal,
      '发 Issue 请求不应被列表查询的超时信号绑住')
    assert.ok(cleanupRes.capturedOpts.signal instanceof AbortSignal,
      '历史日报清理的查询同样必须带超时（卫生项不得拖死 report job）')
  })

  // C10-024：创建 Issue 的 POST 曾是整条链上**唯一**没有超时的 fetch——列表查询（F7）与逐条 PATCH
  // （CLOSE_BUDGET_MS）都带了 AbortSignal，只有 POST /issues 裸奔。GitHub API 偶发长时间无响应时，
  // report job 会一直挂到 job 级超时（6h）：日报既发不出去、也不会响亮失败，正是本仓反复消灭的
  // 「静默挂住」形态。判据用 in-process 的 opts.signal 类型 + 对象身份（不是耗时墙钟）。
  await acheck('C10-024 postIssue 创建 Issue 的 POST 自带 AbortSignal 超时（不得裸奔）', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [])
    const createRes = makeRes(true, 201, { number: 105, html_url: 'https://github.com/owner/repo/issues/105' })
    const cleanupRes = makeRes(true, 200, [])
    mockFetch([listRes, createRes, cleanupRes])
    await postIssue('body')
    assert.ok(createRes.capturedOpts && createRes.capturedOpts.signal instanceof AbortSignal,
      '创建 Issue 的 POST 必须带 AbortSignal 超时（否则接口挂住会把 report job 一起拖死）')
    assert.notStrictEqual(createRes.capturedOpts.signal, listRes.capturedOpts.signal,
      'POST 必须用自己的超时信号，不能复用列表查询那一个')
  })

  // ===== 本段生效 timeoutMS + Timeout 两类（console 段 60s）====================================
  // 背景：console 段（当前 13 段，段数由 EXPECTED_SEGMENTS 推导）在 mutation.yml 矩阵里带
  // `timeout_ms: 60000`，由「变异测试」step 经 CLI
  // `--timeoutMS` 覆盖配置（缓存 key 不含该值 ⇒ 不需要一次性全量重跑）。日报必须同时展示：
  //   ① 该段**生效**的等待上限（缺省 300000）；② Timeout 的成因两类（真挂死 / 上限触发）——
  //   后者来自段 job 守卫在剥离 statusReason 之前落盘的 timeout-stats.json。
  // 判据不变：分数仍是 (killed+timeout)/total（Timeout 计入 detected）⇒ 下列用例锁死「只加可见性、不改数值」。
  check(`parseMatrixTimeouts：真实矩阵 ⇒ console ${CONSOLE_SEGMENTS.length} 段 60000、其余缺省 300000（不新增第二份硬编码清单）`, () => {
    const text = fs.readFileSync(path.join(__dirname, '.github', 'workflows', 'mutation.yml'), 'utf8')
    const map = parseMatrixTimeouts(text)
    assert.ok(CONSOLE_SEGMENTS.length > 0, 'console 段必须能从 EXPECTED_SEGMENTS 推导出来（否则下面的循环恒真）')
    for (const seg of CONSOLE_SEGMENTS) {
      assert.strictEqual(map.get(seg), 60000, `${seg} 必须显式 60000（否则又等满 300s 偏移）`)
    }
    // 反向对账：矩阵里的 console 段必须与常量里的 console 段一一对应——段数不写死，但「矩阵少一段」
    // 与「常量少一段」都得红（只靠上面的正向循环，漏掉的段永远不会被点名）。
    assert.deepStrictEqual([...map.keys()].filter((seg) => /^console-part\d+$/.test(seg)).sort(byCodeUnit),
      [...CONSOLE_SEGMENTS].sort(byCodeUnit),
      '矩阵里的 console 段必须与 EXPECTED_SEGMENTS 的 console 段一一对应（段数由常量推导，不写死数字）')
    assert.strictEqual(map.get('v3-entry'), DEFAULT_SEGMENT_TIMEOUT_MS,
      '未声明 timeout_ms 的段必须回落 300000（与 GitHub 表达式 matrix.timeout_ms || 300000 同口径）')
    assert.strictEqual(map.get('sendnotify-part2'), DEFAULT_SEGMENT_TIMEOUT_MS, '其余段一律缺省 300000')
    assert.strictEqual(map.size, EXPECTED_SEGMENTS.length,
      '矩阵每段都必须解析出 timeoutMS（段数须与 EXPECTED_SEGMENTS 一致，否则有段不被覆盖）')
    assert.strictEqual(readMatrixTimeouts().get('console-part1'), 60000, 'readMatrixTimeouts 默认读仓库内 mutation.yml')
    assert.strictEqual(readMatrixTimeouts('/no/such/mutation.yml').size, 0, '矩阵不可读 ⇒ 空 Map（日报显示 —，不猜）')
  })

  check('parseMatrixTimeouts：缺字段/非法值/注释/引号/无 include 的边界（永不抛）', () => {
    const ymlText = [
      'jobs:',
      '  m:',
      '    strategy:',
      '      matrix:',
      '        include:',
      '          # timeout_ms: 1  ← 注释不是证据',
      '          - name: a',
      '            config: "stryker.config.js"',
      '          - name: b',
      '            config: "stryker.tap.config.js"',
      '            timeout_ms: "60000"',
      '          - name: c',
      '            config: "stryker.tap.config.js"',
      '            timeout_ms: 0',
      '          - name: d',
      '            config: "stryker.tap.config.js"',
      '            timeout_ms: abc',
      '    steps:',
      '      - run: echo hi'
    ].join('\n')
    const map = parseMatrixTimeouts(ymlText)
    assert.strictEqual(map.get('a'), DEFAULT_SEGMENT_TIMEOUT_MS, '缺 timeout_ms ⇒ 300000')
    assert.strictEqual(map.get('b'), 60000, '引号包裹的数字同样解析')
    assert.strictEqual(map.get('c'), DEFAULT_SEGMENT_TIMEOUT_MS, '0 不是有效上限 ⇒ 回落 300000（不把 0 当有效值）')
    assert.strictEqual(map.get('d'), DEFAULT_SEGMENT_TIMEOUT_MS, '非数字 ⇒ 回落 300000，不产出 NaN')
    assert.strictEqual(map.size, 4, '注释里的 timeout_ms 不得凭空造出条目')
    assert.strictEqual(parseMatrixTimeouts('').size, 0, '空文本 ⇒ 空 Map')
    assert.strictEqual(parseMatrixTimeouts('jobs:\n  m:\n    timeout_ms: 60000').size, 0, '没有 include 块 ⇒ 空 Map（不误读别的 timeout_ms）')
  })

  check('formatTimeoutLimit / timeoutKindCell / formatTimeoutCell：毫秒→秒；缺数据一律占位符（不静默当 0）', () => {
    assert.strictEqual(formatTimeoutLimit(300000), '300s', '缺省 300000ms ⇒ 300s')
    assert.strictEqual(formatTimeoutLimit(60000), '60s', 'console 段 ⇒ 60s')
    assert.strictEqual(formatTimeoutLimit(undefined), NO_COVERAGE_PLACEHOLDER, '矩阵读不到 ⇒ —')
    assert.strictEqual(formatTimeoutLimit(0), NO_COVERAGE_PLACEHOLDER, '非法上限 ⇒ —（不显示 0s）')
    assert.strictEqual(timeoutKindCell({ timeout: 0 }, 'hang'), '0', 'timeout=0 ⇒ 0（报告本身即可证明，不需要取证）')
    assert.strictEqual(timeoutKindCell({ timeout: 3 }, 'hang'), NO_COVERAGE_PLACEHOLDER, '有 Timeout 无取证 ⇒ —（不得读成 0 个真挂死）')
    assert.strictEqual(timeoutKindCell({ timeout: 3, timeoutStats: { total: 3, hang: 1, hitLimit: 2, other: 0 } }, 'hitLimit'), '2', '有取证 ⇒ 实数')
    assert.strictEqual(timeoutKindCell({ timeout: 0, timeoutStats: { total: 0, hang: 0, hitLimit: 0, other: 0, watchdog: 2 } }, 'hang'), '2',
      '只有看门狗 Killed 时真挂死仍显示 2（不得因 timeout=0 归零）')
    assert.strictEqual(timeoutKindCell({ timeout: 1, timeoutStats: { total: 1, hang: 0, hitLimit: 0, other: 1, watchdog: 2 } }, 'hang'), '2',
      '真挂死 = Timeout 的 hang + 看门狗 Killed 的 watchdog')
    // `超时` 格：默认纯数字（既有文本一字不改），只有第三类 other > 0 时才追加注明
    assert.strictEqual(formatTimeoutCell({ timeout: 6, timeoutStats: { total: 6, hang: 2, hitLimit: 4, other: 0 } }), '6',
      'other = 0 ⇒ 纯数字（现有日报格文本不得漂移）')
    assert.strictEqual(formatTimeoutCell({ timeout: 6, timeoutStats: { total: 6, hang: 2, hitLimit: 2, other: 2 } }), '6（其他超时 2）',
      'other > 0 ⇒ 注明第三类数量（否则 hang + hitLimit 与总数对不上账）')
    assert.strictEqual(formatTimeoutCell({ timeout: 3 }), '3', '无取证 ⇒ 只报总数（不猜 other）')
    assert.strictEqual(formatTimeoutCell({}), '0', '缺字段按 0（不产出 undefined / NaN）')
  })

  check('readTimeoutStats：缺失/非法/自相矛盾/与报告计数不符 ⇒ null（宁可占位符，不可错标）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-tstats-'))
    try {
      const statsPath = path.join(dir, TIMEOUT_STATS_FILENAME)
      assert.strictEqual(readTimeoutStats(dir, 5), null, '文件缺失 ⇒ null')
      fs.writeFileSync(statsPath, '{not json')
      assert.strictEqual(readTimeoutStats(dir, 5), null, '不可解析 ⇒ null')
      fs.writeFileSync(statsPath, JSON.stringify({ segment: 'x', total: 5, hang: 2, hitLimit: 2, other: 0 }))
      assert.strictEqual(readTimeoutStats(dir, 5), null, '三类之和 ≠ total ⇒ null（内部自相矛盾）')
      fs.writeFileSync(statsPath, JSON.stringify({ segment: 'x', total: 4, hang: 2, hitLimit: 2, other: 0 }))
      assert.deepStrictEqual(readTimeoutStats(dir, 4), { total: 4, hang: 2, hitLimit: 2, other: 0 }, '合法取证 ⇒ 读出')
      assert.strictEqual(readTimeoutStats(dir, 7), null, '与报告里的 Timeout 数不符 ⇒ null（取证不属于这份报告）')
      fs.writeFileSync(statsPath, JSON.stringify({ segment: 'x', total: 2, hang: 1.5, hitLimit: 0, other: 0.5 }))
      assert.strictEqual(readTimeoutStats(dir, 2), null, '非整数计数 ⇒ null')
      fs.writeFileSync(statsPath, JSON.stringify({ segment: 'x', total: 2, hang: -1, hitLimit: 3, other: 0 }))
      assert.strictEqual(readTimeoutStats(dir, 2), null, '负数计数 ⇒ null')
      fs.writeFileSync(statsPath, JSON.stringify([]))
      assert.strictEqual(readTimeoutStats(dir, 2), null, '顶层数组 ⇒ null')
      // watchdog（must_fix 语义盲点）：旧文件没有该字段 ⇒ 忽略；有则必须是非负整数。
      fs.writeFileSync(statsPath, JSON.stringify({ segment: 'x', total: 1, hang: 0, hitLimit: 1, other: 0, watchdog: 3 }))
      assert.deepStrictEqual(readTimeoutStats(dir, 1), { total: 1, hang: 0, hitLimit: 1, other: 0, watchdog: 3 },
        'watchdog 合法时读出（不计入 total，total 仍与报告 Timeout 数交叉校验）')
      fs.writeFileSync(statsPath, JSON.stringify({ segment: 'x', total: 1, hang: 0, hitLimit: 1, other: 0, watchdog: -1 }))
      assert.strictEqual(readTimeoutStats(dir, 1), null, 'watchdog 负数 ⇒ null')
      fs.writeFileSync(statsPath, JSON.stringify({ segment: 'x', total: 1, hang: 0, hitLimit: 1, other: 0, watchdog: '2' }))
      assert.strictEqual(readTimeoutStats(dir, 1), null, 'watchdog 非整数 ⇒ null')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // Sourcery：writeTimeoutStats 按固定文件名调 fs.writeFileSync，而 writeFileSync 会**跟随**已存在的
  // 符号链接写到链接目标（SymbolicLink overwrite）——同目录里预置一个 `timeout-stats.json -> 别处的文件`
  // 就能让取证把那个文件改写掉。修法是先 rmSync(target) 断链（只删链接本身）再写，落盘的是普通文件。
  // 反例钉子：删掉那行 rmSync，下面「链接目标未被改写」与「must be 普通文件」两条会同时红。
  check('writeTimeoutStats：预置 `timeout-stats.json` 为符号链接 ⇒ 先断链再写，不改写链接目标', () => {
    const { run: runGuard, TIMEOUT_STATS_FILENAME: GUARD_STATS_FILENAME } = require('./scripts/mutation-guard.js')
    assert.strictEqual(GUARD_STATS_FILENAME, TIMEOUT_STATS_FILENAME,
      '守卫与日报必须用同一个取证文件名（否则守卫写了、日报读不到）')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-tstats-link-'))
    try {
      const loc = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
      const reportPath = path.join(dir, 'mutation.json')
      fs.writeFileSync(reportPath, JSON.stringify({
        files: { 'x.js': { mutants: [{ id: '1', mutatorName: 'Block', status: 'Killed', location: loc }] } }
      }))
      // 同目录里「别处的文件」——只有被链接跟随改写才会变
      const victim = path.join(dir, 'victim.json')
      const victimBody = '{"别动我":true}\n'
      fs.writeFileSync(victim, victimBody)
      const statsPath = path.join(dir, GUARD_STATS_FILENAME)
      fs.symlinkSync(victim, statsPath)
      // 用 readlink 而不是 lstat 做对照：既证明是符号链接、还钉住指向，也避开 CodeQL
      // js/file-system-race 对「先 stat 后 read 同一路径」的告警。
      assert.strictEqual(fs.readlinkSync(statsPath), victim, '对照前提：夹具确实是符号链接且指向别处的文件')
      const outw = []
      const code = runGuard(['--segment', 'console-part1', reportPath],
        { stdout: { write: s => outw.push(String(s)) }, stderr: { write: () => {} }, env: {} })
      assert.strictEqual(code, 0, '正常报告仍必须 exit 0（取证落盘不参与判据）')
      assert.strictEqual(fs.readFileSync(victim, 'utf8'), victimBody,
        '链接目标文件不得被改写：说明写之前没有断链（正是 Sourcery 指出的 SymbolicLink overwrite）')
      // 先读内容、再查类型：CodeQL js/file-system-race 对「先 stat 后 read」的 check-then-use 报警，
      // 这里反序（use-then-check）即可，断言强度不变。
      const statsBody = fs.readFileSync(statsPath, 'utf8')
      assert.strictEqual(fs.lstatSync(statsPath).isSymbolicLink(), false, '取证路径不得再是符号链接（先断链再写）')
      assert.strictEqual(fs.lstatSync(statsPath).isFile(), true, '取证文件必须是普通文件')
      assert.strictEqual(JSON.parse(statsBody).segment, 'console-part1',
        '断链后照常写入本次取证内容（文件名固定、内容不变）')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  check('render：两列取自有取证；缺取证/为 0 的段显式占位或 0（合计带「N 段无取证」告警）', () => {
    const results = [
      // 有取证：6 个 Timeout = 2 真挂死 + 4 上限触发，上限 60s（console 段形态）
      {
        seg: 'console-part1',
        total: 20,
        killed: 8,
        survived: 4,
        noCoverage: 2,
        timeout: 6,
        score: 70,
        timeoutMs: 60000,
        timeoutStats: { total: 6, hang: 2, hitLimit: 4, other: 0 },
        survivedMutants: [],
        reuse: { mode: REUSE_MODE_FULL }
      },
      // 有 Timeout 但没取证 ⇒ —（绝不 0）
      {
        seg: 'app',
        total: 10,
        killed: 5,
        survived: 3,
        noCoverage: 0,
        timeout: 2,
        score: 70,
        timeoutMs: 300000,
        survivedMutants: [],
        reuse: { mode: REUSE_MODE_FULL }
      },
      // 没有 Timeout ⇒ 0/0（不需要取证文件），上限未知 ⇒ —
      {
        seg: 'utils',
        total: 4,
        killed: 4,
        survived: 0,
        noCoverage: 0,
        timeout: 0,
        score: 100,
        survivedMutants: [],
        reuse: { mode: REUSE_MODE_FULL }
      }
    ]
    const out = render(results)
    assert.ok(out.includes('| 真挂死 | 上限触发 | 超时上限 |'), '表头必须新增三列（真挂死 / 上限触发 / 超时上限）')
    const c1 = cellsOf(out, '| console-part1 |')
    assert.strictEqual(c1[3], '6', '既有 `超时` 列语义不得改变（仍是 Timeout 总数）')
    assert.strictEqual(c1[8], '全量', '复用列仍在第 9 格（新增列只追加，不插队）')
    assert.deepStrictEqual([c1[9], c1[10], c1[11]], ['2', '4', '60s'], 'console-part1：2 真挂死 / 4 上限触发 / 60s')
    const ca = cellsOf(out, '| app |')
    assert.deepStrictEqual([ca[9], ca[10], ca[11]], ['—', '—', '300s'], '有 Timeout 无取证 ⇒ 两列都是 —；上限照常标 300s')
    const cu = cellsOf(out, '| utils |')
    assert.deepStrictEqual([cu[9], cu[10], cu[11]], ['0', '0', '—'], 'timeout=0 ⇒ 0/0；矩阵无该段 ⇒ 上限 —')
    const total = cellsOf(out, '| **合计** |')
    assert.strictEqual(total[9], '**2（1 段无取证）**', '合计必须把「无取证段」写在格子里，不得只报已取证的 2')
    assert.strictEqual(total[10], '**4（1 段无取证）**', 'hitLimit 合计同理')
    assert.strictEqual(total[11], '**—**', '合计行不给单一上限（各段可能不同）')
    assert.ok(out.includes('本次缺取证：`app`'), '缺取证的段必须被点名（否则读者不知道 — 指的是谁）')
    assert.ok(out.includes('`真挂死` = Timeout 且 statusReason 为空'), '表下必须解释两类的判据')
    assert.ok(out.includes('本次矩阵取值：`60s`、`300s`（缺省 `300s`）'), '表下必须列出本次生效的上限取值')
  })

  // Sourcery：collectTimeoutStats 分三类（hang / hitLimit / other），表里只有前两列 ⇒ other > 0 时
  // 「真挂死 + 上限触发」小于 `超时`，读者按列对账必然对不上，会以为列漏统计。
  // 修法是最小的：不新增列（保持 12 列与既有单元格下标），在该段 `超时` 格里注明「其他超时 N」，
  // 并在表下点名是哪个段。本用例按「三列之和 = 总数」的口径锁死，并给 other=0 的反例钉子。
  check('render：other>0 的段在 `超时` 格注明「其他超时 N」，三列与总数可对账', () => {
    const out = render([{
      seg: 'console-part2',
      total: 10,
      killed: 4,
      survived: 1,
      noCoverage: 0,
      timeout: 5,
      score: 90,
      timeoutMs: 60000,
      timeoutStats: { total: 5, hang: 1, hitLimit: 2, other: 2 },
      survivedMutants: [],
      reuse: { mode: REUSE_MODE_FULL }
    }])
    const cells = cellsOf(out, '| console-part2 |')
    assert.strictEqual(cells[3], '5（其他超时 2）',
      '`超时` 列仍是总数，但必须注明第三类 other 的数量（否则两列之和 3 ≠ 5）')
    assert.deepStrictEqual([cells[9], cells[10], cells[11]], ['1', '2', '60s'],
      '前两列仍只给 hang / hitLimit（不因新增注明而改变取值或列序）')
    assert.strictEqual(numOf(cells[9]) + numOf(cells[10]) + 2, numOf(cells[3]),
      '对账口径：真挂死 + 上限触发 + 其他超时 = 超时总数（1+2+2=5）')
    const total = cellsOf(out, '| **合计** |')
    assert.strictEqual(total[3], '**5（其他超时 2）**', '合计行同样要注明，否则全批层面依然对不上账')
    assert.ok(out.includes('本次另有 2 个 Timeout 属第三类 `其他超时`（`console-part2`=2）'),
      '表下必须点名哪个段有第三类（读者据此定位成因）：\n' + out)
    // 反例钉子：other = 0 时既不得在格子里注明，也不得出现「本次另有 …」的备注
    const plain = render(FIXTURE)
    assert.strictEqual(cellsOf(plain, '| part2 |')[3], '6',
      'other = 0 的段 `超时` 格必须是纯数字（既有快照的语义不能漂移）')
    assert.ok(!plain.includes('本次另有'),
      'other = 0 时不得出现「本次另有 N 个 Timeout 属第三类」的备注（否则注明与备注都成了噪声）')
  })

  check('render：看门狗先触发的 Killed 计入 `真挂死` 列（timeout-stats.watchdog），且不改 `超时` 列', () => {
    const out = render([{
      seg: 'utils',
      total: 10,
      killed: 7,
      survived: 3,
      noCoverage: 0,
      timeout: 1,
      score: 80,
      timeoutMs: 300000,
      timeoutStats: { total: 1, hang: 0, hitLimit: 1, other: 0, watchdog: 2 },
      survivedMutants: [],
      reuse: { mode: REUSE_MODE_FULL }
    }])
    const cells = cellsOf(out, '| utils |')
    assert.strictEqual(cells[3], '1', '`超时` 列仍只报 Timeout 数（看门狗 Killed 不并入）')
    assert.deepStrictEqual([cells[9], cells[10], cells[11]], ['2', '1', '300s'],
      '真挂死 = hang(0) + watchdog(2)；上限触发仍 1；上限 300s')
    const total = cellsOf(out, '| **合计** |')
    assert.strictEqual(numOf(total[9]), 2, '合计的真挂死同样包含 watchdog Killed')
    assert.ok(out.includes('看门狗计入的变异体 status 是 Killed'),
      '表下必须说明看门狗计入项不在 `超时` 列，否则读者按列对账会误判')
  })

  check('render：Timeout 计入 detected 的说明必须留在表下（本改只降上限、不改判据）', () => {
    const out = render([{ seg: 'app', total: 4, killed: 2, survived: 0, noCoverage: 0, timeout: 2, score: 100, survivedMutants: [] }])
    assert.ok(out.includes('**`Timeout` 计入 detected**（`分数` 分子含 timeout）'), '必须显式声明 Timeout 计入 detected')
    assert.ok(out.includes('只降低 console 段的**单次等待上限**'), '必须声明本改只改上限')
    assert.ok(out.includes('**不改判据**'), '必须声明判据不变')
  })

  check('analyzeSegment/analyze：矩阵 timeout_ms 与本目录 timeout-stats.json 都被接上（端到端）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-seg-tstats-'))
    try {
      const reportDir = path.join(dir, 'mutation-report-console-part1')
      fs.mkdirSync(reportDir)
      const loc = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
      const mutants = [
        { id: '1', mutatorName: 'Block', location: loc, status: 'Killed' },
        { id: '2', mutatorName: 'Block', location: loc, status: 'Timeout' }
      ]
      fs.writeFileSync(path.join(reportDir, 'mutation.json'), JSON.stringify({ files: { 'scripts/console.js': { mutants } } }))
      fs.writeFileSync(path.join(reportDir, TIMEOUT_STATS_FILENAME),
        JSON.stringify({ segment: 'console-part1', total: 1, hang: 0, hitLimit: 1, other: 0, mutants: 2 }))
      const matrixPath = path.join(dir, 'mutation.yml')
      fs.writeFileSync(matrixPath, [
        '    strategy:',
        '      matrix:',
        '        include:',
        '          - name: console-part1',
        '            src: "scripts/console.js"',
        '            mutate: "scripts/console.js:1-650"',
        '            config: "stryker.tap.config.js"',
        '            timeout_ms: 60000'
      ].join('\n'))
      const seg = analyzeSegment(dir, { name: 'mutation-report-console-part1' },
        readMatrixRunnerConfigs(matrixPath), readMatrixTimeouts(matrixPath))
      assert.strictEqual(seg.error, undefined, '报告合法时必须解析成功：' + seg.error)
      assert.strictEqual(seg.timeoutMs, 60000, 'timeoutMs 必须来自矩阵的 timeout_ms')
      assert.deepStrictEqual(seg.timeoutStats, { total: 1, hang: 0, hitLimit: 1, other: 0 }, 'timeoutStats 必须从报告同目录的取证文件读出')
      const out = render(analyze(dir, { matrixPath }))
      const cells = cellsOf(out, '| console-part1 |')
      assert.deepStrictEqual([cells[9], cells[10], cells[11]], ['0', '1', '60s'], '端到端渲染：0 真挂死 / 1 上限触发 / 60s')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // ===== 历史日报清理（卫生项）：关闭更早的 open 日报 =============================================
  // 背景：日报每天新建一条 Issue 且从不关闭，#206…#343 积压 20 条 open。清理口径写在
  // scripts/mutation-report.js 的 DAILY_REPORT_TITLE_RE 处：标题严格匹配 + open + bot 创建 + 日期严格
  // 小于今天。四类必测口径：① 关闭成功 ② 单条 500 仍继续且不改退出码 ③ 当天已存在（去重命中）也关
  // ④ 标题不匹配的用户 issue 绝不被关闭。
  const BOT_USER = { login: 'github-actions[bot]' }
  // 不能写死日期：套件会长期跑，今天变了「更早的日报」就变成未来日期。按上海自然日往前推。
  function dayBefore (n) {
    return shanghaiDate(new Date(Date.now() - n * 86400000))
  }
  function dailyFixture (number, day, over = {}) {
    return {
      number,
      state: 'open',
      title: `🧬 变异测试日报 ${day}`,
      user: BOT_USER,
      html_url: `https://github.com/owner/repo/issues/${number}`,
      ...over
    }
  }
  const closesOf = (res) => JSON.parse(res.capturedOpts.body)

  await acheck('历史日报清理：3 条更早的 open 日报全部 PATCH 成 closed', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [])
    const createRes = makeRes(true, 201, { number: 201, html_url: 'https://github.com/owner/repo/issues/201' })
    const cleanupRes = makeRes(true, 200, [
      dailyFixture(11, dayBefore(3)), dailyFixture(12, dayBefore(2)), dailyFixture(13, dayBefore(1))
    ])
    const patches = [makeRes(true, 200, {}), makeRes(true, 200, {}), makeRes(true, 200, {})]
    mockFetch([listRes, createRes, cleanupRes, ...patches])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    let result
    try {
      result = await postIssue('body')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(result.number, 201, '当天日报仍应正常创建')
    assert.ok(cleanupRes.capturedUrl.includes('state=open'), '清理候选必须查 open 列表')
    assert.ok(cleanupRes.capturedUrl.includes('creator=github-actions'), '清理候选必须限定 bot 创建')
    for (const [i, num] of [11, 12, 13].entries()) {
      assert.strictEqual(patches[i].capturedOpts.method, 'PATCH', `第 ${i + 1} 条历史日报应 PATCH`)
      assert.ok(patches[i].capturedUrl.endsWith(`/repos/owner/repo/issues/${num}`), `PATCH 目标应是 issue #${num}，实际：${patches[i].capturedUrl}`)
      assert.deepStrictEqual(closesOf(patches[i]), { state: 'closed', state_reason: 'not_planned' }, '请求体只关 state（not_planned：卫生关闭，不是修完了）')
      assert.ok(patches[i].capturedOpts.signal instanceof AbortSignal, '每条 PATCH 都必须带超时')
    }
    assert.strictEqual(warns.length, 0, `全部成功时不应 warn，实际：${JSON.stringify(warns)}`)
  })

  await acheck('历史日报清理：单条 PATCH 500 只 warn，其余照做且不改退出码', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [])
    const createRes = makeRes(true, 201, { number: 202, html_url: 'https://github.com/owner/repo/issues/202' })
    const cleanupRes = makeRes(true, 200, [
      dailyFixture(21, dayBefore(3)), dailyFixture(22, dayBefore(2)), dailyFixture(23, dayBefore(1))
    ])
    // 第二条失败：既证明「失败不抛」，也证明「失败之后仍然继续」
    const patches = [makeRes(true, 200, {}), makeRes(false, 500, { message: 'boom-remote-body' }), makeRes(true, 200, {})]
    mockFetch([listRes, createRes, cleanupRes, ...patches])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    const beforeExit = process.exitCode
    let result
    try {
      result = await postIssue('body')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(result.number, 202, '清理失败不得影响当天日报的返回值')
    assert.strictEqual(process.exitCode, beforeExit, '清理失败不得改退出码（不是门禁）')
    assert.strictEqual(warns.length, 1, `一条失败应恰好 warn 一次，实际 ${warns.length}：${JSON.stringify(warns)}`)
    assert.ok(warns[0].includes('HTTP 500'), `warn 应带状态码，实际：${warns[0]}`)
    assert.ok(warns[0].includes('第 2/3 条'), `warn 应指出是第几条失败，实际：${warns[0]}`)
    assert.ok(!warns[0].includes('boom-remote-body'), 'S5145：远端响应体不得进日志')
    assert.ok(!/[\r\n]/.test(warns[0]), `warn 不得含换行（防伪造日志行），实际：${JSON.stringify(warns[0])}`)
    assert.strictEqual(patches[1].capturedOpts.method, 'PATCH', '失败的那条确实尝试过')
    assert.strictEqual(patches[2].capturedOpts.method, 'PATCH', '一条失败后必须继续处理其余')
    assert.ok(patches[2].capturedUrl.endsWith('/issues/23'), '按原顺序继续到最后一条')
  })

  await acheck('历史日报清理：跟踪 issue 同日已追加过（去重命中）时同样关闭更早的按日日报', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const today = shanghaiDate()
    const listRes = makeRes(true, 200, [trackerOf({ number: 31, html_url: 'https://github.com/owner/repo/issues/31' })])
    const commentsRes = makeRes(true, 200, [{ id: 1, body: `<!-- mutation-daily:${today} -->\n\n## 今天` }])
    const cleanupRes = makeRes(true, 200, [dailyFixture(32, dayBefore(2)), dailyFixture(33, dayBefore(1))])
    const patches = [makeRes(true, 200, {}), makeRes(true, 200, {})]
    mockFetch([listRes, commentsRes, cleanupRes, ...patches])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    let result
    try {
      result = await postIssue('body')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(result.skipped, true, '当日已追加过 ⇒ 走跳过分支')
    assert.strictEqual(result.number, 31, '跳过分支仍返回跟踪 issue')
    for (const [i, num] of [32, 33].entries()) {
      assert.strictEqual(patches[i].capturedOpts.method, 'PATCH', `跳过分支也必须关闭历史日报（第 ${i + 1} 条）`)
      assert.ok(patches[i].capturedUrl.endsWith(`/issues/${num}`), `PATCH 目标应是 #${num}`)
    }
    assert.strictEqual(warns.length, 0, `正常关闭不应 warn，实际：${JSON.stringify(warns)}`)
  })

  // 硬约束：清理逻辑**绝不能**把跟踪 issue 关掉（它是唯一那条，「关掉」等于把日报归档）。标题结构上就
  // 不匹配 DAILY_REPORT_TITLE_RE，这里再用「它出现在 open 列表里」的真实形态锁一遍。
  await acheck('历史日报清理：按日日报被关而跟踪 issue 一条都不碰', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [trackerOf({ number: 71 })])
    const commentsRes = makeRes(true, 200, [])
    const commentPost = makeRes(true, 201, { id: 9 })
    const cleanupRes = makeRes(true, 200, [
      dailyFixture(72, dayBefore(1)),
      trackerOf({ number: 71 }),
      { number: 73, state: 'open', title: TRACKER_ISSUE_TITLE, user: BOT_USER }
    ])
    const patch = makeRes(true, 200, {})
    const calls = mockFetch([listRes, commentsRes, commentPost, cleanupRes, patch])
    const result = await postIssue('body')
    assert.strictEqual(result.number, 71, '跟踪 issue 仍是日报落点')
    assert.strictEqual(patch.capturedOpts.method, 'PATCH')
    assert.ok(patch.capturedUrl.endsWith('/issues/72'), `只有按日日报该被关闭，实际打到：${patch.capturedUrl}`)
    assert.deepStrictEqual(closesOf(patch), { state: 'closed', state_reason: 'not_planned' })
    assert.strictEqual(calls.filter(c => c.method === 'PATCH').length, 1,
      '跟踪 issue（#71、#73）绝不能被 PATCH——再多一次就说明清理口径把固定 issue 也算了进去')
  })

  await acheck('历史日报清理：标题不匹配 / 非 bot / 非 open / PR / 当天 的 issue 一条都不碰', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const today = shanghaiDate()
    const listRes = makeRes(true, 200, [])
    const createRes = makeRes(true, 201, { number: 203, html_url: 'https://github.com/owner/repo/issues/203' })
    const cleanupRes = makeRes(true, 200, [
      { number: 1, state: 'open', title: `🧬 变异测试日报 ${dayBefore(1)} 手改`, user: BOT_USER }, // 标题多后缀
      { number: 2, state: 'open', title: `【补发】🧬 变异测试日报 ${dayBefore(1)}`, user: BOT_USER }, // 前缀
      { number: 3, state: 'open', title: `🧬 变异测试日报 ${dayBefore(1).replace(/-/g, '/')}`, user: BOT_USER }, // 分隔符不同
      { number: 4, state: 'open', title: `🧬 变异测试日报 ${dayBefore(1)}`, user: { login: 'some-user' } }, // 非 bot 创建
      { number: 5, state: 'closed', title: `🧬 变异测试日报 ${dayBefore(1)}`, user: BOT_USER }, // 已关闭
      { number: 6, state: 'open', title: `🧬 变异测试日报 ${dayBefore(1)}`, user: BOT_USER, pull_request: { url: 'https://api.github.com/x' } }, // PR
      { number: 7, state: 'open', title: '🧬 变异测试日报 2026-13-45', user: BOT_USER }, // 日期不存在
      { number: 8, state: 'open', title: '推送偶发重复消息，怎么排查？', user: { login: 'some-user' } }, // 用户手开的普通 issue
      dailyFixture(9, today), // 当天日报（严格小于今天才关）
      dailyFixture(10, dayBefore(1)) // 唯一应被关闭的
    ])
    const patch = makeRes(true, 200, {})
    mockFetch([listRes, createRes, cleanupRes, patch])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    try {
      await postIssue('body')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(patch.capturedUrl.endsWith('/issues/10'), true,
      `只有严格匹配的旧日报应被 PATCH，实际打到了：${patch.capturedUrl}`)
    assert.deepStrictEqual(closesOf(patch), { state: 'closed', state_reason: 'not_planned' })
    assert.strictEqual(warns.length, 0, `不应有 warn，实际：${JSON.stringify(warns)}`)
  })

  await acheck('历史日报清理：候选查询失败 / 200 非 JSON 时只 warn 并跳过本轮清理', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const scenarios = [
      makeRes(false, 502, { message: 'bad gateway body' }),
      { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <') }, text: async () => '<html>' }
    ]
    for (const cleanupRes of scenarios) {
      const listRes = makeRes(true, 200, [])
      const createRes = makeRes(true, 201, { number: 204, html_url: 'https://github.com/owner/repo/issues/204' })
      mockFetch([listRes, createRes, cleanupRes])
      const warns = []
      const origWarn = console.warn
      console.warn = (...args) => { warns.push(args.join(' ')) }
      let result
      try {
        result = await postIssue('body')
      } finally {
        console.warn = origWarn
      }
      assert.strictEqual(result.number, 204, '候选查询失败不得影响当天日报')
      assert.strictEqual(warns.length, 1, `应恰好 warn 一次，实际 ${warns.length}：${JSON.stringify(warns)}`)
      assert.ok(warns[0].includes('跳过本轮历史日报清理'), `warn 必须说明清理被跳过，实际：${warns[0]}`)
      assert.ok(!warns[0].includes('bad gateway body'), 'S5145：远端响应体不得进日志')
      assert.ok(!/[\r\n]/.test(warns[0]), 'warn 不得含换行')
    }
  })

  await acheck('历史日报清理：PATCH 网络异常只 warn 并继续其余', async () => {
    process.env.GITHUB_TOKEN = 'test-token'
    process.env.GITHUB_REPOSITORY = 'owner/repo'
    const listRes = makeRes(true, 200, [])
    const createRes = makeRes(true, 201, { number: 205, html_url: 'https://github.com/owner/repo/issues/205' })
    const cleanupRes = makeRes(true, 200, [dailyFixture(41, dayBefore(2)), dailyFixture(42, dayBefore(1))])
    const netErr = new Error('socket hang up')
    const patch = makeRes(true, 200, {})
    mockFetch([listRes, createRes, cleanupRes, netErr, patch])
    const warns = []
    const origWarn = console.warn
    console.warn = (...args) => { warns.push(args.join(' ')) }
    let result
    try {
      result = await postIssue('body')
    } finally {
      console.warn = origWarn
    }
    assert.strictEqual(result.number, 205)
    assert.strictEqual(warns.length, 1, `网络异常应 warn 一次，实际：${JSON.stringify(warns)}`)
    assert.ok(warns[0].includes('socket hang up') && warns[0].includes('第 1/2 条'), `warn 应带根因与序号：${warns[0]}`)
    assert.strictEqual(patch.capturedOpts.method, 'PATCH', '异常后必须继续处理剩余条目')
  })

  // 纯谓词：口径本身（不经过 fetch，改动实现时这里是第一道红）
  // 纯谓词：跟踪 issue 标题的「不被清理」契约。这是本改动最容易踩的坑——标题一旦落进
  // DAILY_REPORT_TITLE_RE 的匹配集，cleanup 每天都会把唯一那条 issue 关掉。两向都锁：
  // ① 跟踪标题不匹配；② 正则本身仍然匹配按日标题（否则「不匹配」可以被一个坏掉的正则白送）。
  check('跟踪 issue 标题：永不匹配按日日报正则，而正则本身仍然抓得住按日标题', () => {
    assert.strictEqual(TRACKER_ISSUE_TITLE, '🧬 变异测试日报（持续更新）', '标题是契约（改它必须同时确认不匹配下面的正则）')
    assert.strictEqual(DAILY_REPORT_TITLE_RE.test(TRACKER_ISSUE_TITLE), false,
      '跟踪标题绝不能匹配 DAILY_REPORT_TITLE_RE（否则每轮清理都会把它关掉）')
    assert.strictEqual(DAILY_REPORT_TITLE_RE.test('🧬 变异测试日报 2026-10-20'), true, '正则必须仍匹配按日标题（否则上面的断言是空转）')
    // 方向锁：正则的锚点与分隔符形态都不能被放松成「前缀匹配」
    assert.strictEqual(DAILY_REPORT_TITLE_RE.test(`${TRACKER_ISSUE_TITLE} 2026-10-20`), false)
    assert.strictEqual(DAILY_REPORT_TITLE_RE.test('🧬 变异测试日报2026-10-20'), false)
    assert.strictEqual(findClosableDailyIssues([{ number: 1, state: 'open', title: TRACKER_ISSUE_TITLE, user: { login: 'github-actions[bot]' } }], shanghaiDate()).length, 0,
      '清扫谓词必须直接放行跟踪 issue（纵深防御，不只靠正则）')
  })

  check('findTrackerIssue：按标题精确命中，跳过 PR/非法 number/非对象', () => {
    assert.strictEqual(findTrackerIssue([{ number: 1, title: TRACKER_ISSUE_TITLE }]).number, 1)
    assert.strictEqual(findTrackerIssue([{ number: 1, title: '🧬 变异测试日报 2026-10-20' }]), null, '按日旧日报不是跟踪 issue')
    assert.strictEqual(findTrackerIssue([{ number: 1, title: `${TRACKER_ISSUE_TITLE} ` }]), null, '标题多一个空格也不算（精确匹配）')
    assert.strictEqual(findTrackerIssue([{ number: 1, title: TRACKER_ISSUE_TITLE, pull_request: { url: 'u' } }]), null, 'PR 不算')
    assert.strictEqual(findTrackerIssue([{ number: 0, title: TRACKER_ISSUE_TITLE }]), null, '非法 number')
    assert.strictEqual(findTrackerIssue([null, 42, { number: 2, title: TRACKER_ISSUE_TITLE }]).number, 2, '跳过脏条目继续找')
    assert.strictEqual(findTrackerIssue(null), null, '非数组入参返回 null（不抛）')
  })

  check('withDailyMarker / hasDailyMarker / hasDailyComment：标记只在当日命中，昨天的不算', () => {
    const today = shanghaiDate()
    const yesterday = dayBefore(1)
    const marked = withDailyMarker('## 日报正文', today)
    assert.ok(marked.startsWith(`${DAILY_COMMENT_MARKER_PREFIX}${today} -->`), '标记必须在最前')
    assert.ok(marked.endsWith('## 日报正文'), '正文必须原样跟在标记后面')
    assert.strictEqual(hasDailyComment([{ body: marked }], today), true)
    assert.strictEqual(hasDailyComment([{ body: marked }], yesterday), false, '昨天的标记不能挡住今天的日报')
    assert.strictEqual(hasDailyComment([{ body: '## 没有标记' }], today), false)
    assert.strictEqual(hasDailyComment([{ body: null }, {}], today), false, '脏条目不抛错')
    assert.strictEqual(hasDailyComment(null, today), false, '非数组入参返回 false')
    // 跟踪 issue 的初始 body 与评论正文共用同一判据（第一天只有 body、没有评论）
    assert.strictEqual(hasDailyMarker(marked, today), true)
    assert.strictEqual(hasDailyMarker(marked, yesterday), false)
    assert.strictEqual(hasDailyMarker(null, today), false, 'issue 列表里 body 缺失时返回 false，不抛')
    assert.strictEqual(hasDailyMarker(undefined, today), false)
  })

  check('findClosableDailyIssues：只认「严格标题 + open + bot + 真实日期 + 早于今天」', () => {
    const today = shanghaiDate()
    const older = dayBefore(1)
    const cases = [
      [dailyFixture(1, older), true, '标准历史日报'],
      [dailyFixture(2, today), false, '当天不关（它就是当日日报）'],
      [dailyFixture(3, older, { state: 'closed' }), false, '已关闭'],
      [dailyFixture(4, older, { user: { login: 'someone' } }), false, '非 bot 创建'],
      [dailyFixture(5, older, { user: undefined }), false, '缺 user 字段'],
      [dailyFixture(6, older, { pull_request: { url: 'u' } }), false, 'PR'],
      [dailyFixture(7, older, { number: 0 }), false, '非法 number'],
      [{ number: 8, state: 'open', title: '🧬 变异测试日报 2026-13-45', user: BOT_USER }, false, '日期不存在'],
      [{ number: 9, state: 'open', title: `🧬 变异测试日报 ${older} 手改`, user: BOT_USER }, false, '标题带后缀'],
      [{ number: 10, state: 'open', title: `🧬变异测试日报 ${older}`, user: BOT_USER }, false, '缺空格']
    ]
    for (const [issue, expected, why] of cases) {
      assert.strictEqual(findClosableDailyIssues([issue], today).length === 1, expected, why)
    }
    assert.deepStrictEqual(findClosableDailyIssues(null, today), [], '非数组入参返回空数组（不抛）')
    assert.deepStrictEqual(findClosableDailyIssues([], today), [], '空列表')
    assert.deepStrictEqual(findClosableDailyIssues([dailyFixture(1, older)], undefined), [], 'today 缺失时不做判断')
    // 顺序保持（PATCH 顺序可预期，便于定位第几条失败）
    const many = [dailyFixture(51, older), dailyFixture(52, dayBefore(5))]
    assert.deepStrictEqual(findClosableDailyIssues(many, today).map(i => i.number), [51, 52])
  })

  check('isRealDayKey：拒绝不存在的日期，接受真实日期', () => {
    assert.strictEqual(isRealDayKey('2026-10-20'), true)
    assert.strictEqual(isRealDayKey('2024-02-29'), true, '闰日')
    assert.strictEqual(isRealDayKey('2026-02-29'), false, '非闰年')
    assert.strictEqual(isRealDayKey('2026-13-01'), false)
    assert.strictEqual(isRealDayKey('2026-00-10'), false)
    assert.strictEqual(isRealDayKey('2026-1-01'), false)
    assert.strictEqual(isRealDayKey('abc'), false)
  })

  await acheck('closeDailyIssues：单轮上限 30 条，其余计入 skipped', async () => {
    const cands = Array.from({ length: 35 }, (_, i) => ({ number: 1000 + i }))
    let calls = 0
    const stats = await closeDailyIssues(cands, {
      token: 't',
      repo: 'o/r',
      fetchImpl: async () => { calls++; return { ok: true, status: 200, text: async () => '' } }
    })
    assert.strictEqual(calls, MAX_CLOSE_PER_RUN, `单轮最多关 ${MAX_CLOSE_PER_RUN} 条`)
    assert.deepStrictEqual(stats, { closed: MAX_CLOSE_PER_RUN, failed: 0, skipped: 5 })
  })

  await acheck('closeDailyIssues：总预算用尽后停止发请求，剩余计入 skipped', async () => {
    // 时间只在「请求期间」推进（不是每次读钟都推进）：deadline 在第 0ms 定下，第一条请求吃掉 70s，
    // 于是第二条开始前 remaining < 0 ⇒ 停止发请求。
    let clock = 0
    let calls = 0
    const stats = await closeDailyIssues([{ number: 1 }, { number: 2 }, { number: 3 }], {
      token: 't',
      repo: 'o/r',
      now: () => clock,
      fetchImpl: async () => { calls++; clock += 70000; return { ok: true, status: 200, text: async () => '' } }
    })
    assert.strictEqual(calls, 1, '预算在第一条之后耗尽 ⇒ 只应发一次请求')
    assert.deepStrictEqual(stats, { closed: 1, failed: 0, skipped: 2 })
  })

  // 恢复原始环境变量和 fetch
  // #29 修复：ORIG_TOKEN 为 undefined 时必须 delete，而非赋值字符串 "undefined"
  if (ORIG_TOKEN !== undefined) process.env.GITHUB_TOKEN = ORIG_TOKEN; else delete process.env.GITHUB_TOKEN
  if (ORIG_REPO) process.env.GITHUB_REPOSITORY = ORIG_REPO; else delete process.env.GITHUB_REPOSITORY
  global.fetch = ORIG_FETCH

  // 汇总文案按真实失败计数条件化：存在失败项时不再谎报“全部通过”
  const failSuffix = fail > 0 ? ('，失败 ' + fail + ' 项') : '，全部通过'
  console.log(`\n${fail === 0 ? '🎉' : '⚠️'} test_mutation_report.js 通过 ${pass}/${pass + fail} 项${failSuffix}（含异步 ${asyncPass} 项）`)
})().catch(e => { console.error(e); process.exitCode = 1 })
