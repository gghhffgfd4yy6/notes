'use strict'

const path = require('node:path')
const { readSafeTextResult, statFileSignature } = require('../xbk_storage')
const { countArchives } = require('./log-archive')
const { defaultMessageSignature } = require('./message-signature')
// 上海日历日（YYYY-MM-DD）：run.log 的时间戳由生产侧固定按 Asia/Shanghai 写，趋势窗口/输出键
// 必须用同一日历日，否则宿主为 UTC 时每天 00:00–08:00 的轮次会被算进前一天/后一天
// （审查 Sourcery PR#227）。实现与 run.log 戳/日报日界同源（xbk_utils.shanghaiDayKey）。
const { shanghaiDayKey } = require('../xbk_utils')
// S2：状态 schema（report.state / channel-health.state）与 run.log 摘要行的**单一真源**。
// 本文件此前是生产侧镜像实现的另一半（isValidReportDate / REPORT_COUNTERS / validPendingReport /
// validReport / RUN_SUMMARY_LINE_RE），两处注释都写着「改任一处必须同步另一处」——那正是漂移源：
// 口径一旦分叉，同一份 report.state 会在生产侧判「损坏」、在 --status 里显示「正常」。
// 现在校验/解析/派生统计全部引用 xbk_state_schema，只读命令也不会因此拉起整个 App 依赖
// （该模块只向下依赖 xbk_utils 的纯函数）。
const {
  isValidCounter,
  validateReportState,
  isValidChannelHealthEntry,
  validateChannelHealth,
  RUN_SUMMARY_LINE_RE,
  parseRunSummaryLines,
  deriveRunStatsFromParsed
} = require('../xbk_state_schema')
// P1：判重缓存的增量日志（journal）口径与回放实现只此一份——运行侧 MessageStore 与这里共用
// 同一组纯函数，禁止控制台各写一套（两套身份语义一旦分叉，控制台就会把更新显示成重复条目）。
const {
  journalPathFor,
  parseJournalText,
  applyJournalRecords,
  JOURNAL_READ_MAX_BYTES,
  // M1：判重缓存文件名的唯一实现（pushUrl → 文件名），与控制台/生产 MessageStore 同一份
  fileNameForUrl
} = require('../xbk_message_store')

// 身份/判重语义只用于 journal 回放；status 不加载 xbk_function_v3（只读命令不拉整套 App 依赖），
// 这里用 xbk_utils 的同一份 createUtils 建一个轻量实例（safeRe 用原生 RegExp 即可：身份计算
// 只用到 validUrl/anonKey/safeGet 等纯函数，不含需要 RE2 防护的用户正则）。
// 实例本身（含 new RegExp 的 safeRe 工厂）单独放在 scripts/status-utils.js：Codacy 的非字面量
// 正则告警只登记那个模块，不整文件排除本文件——否则 900 多行生产读路径的告警会一起静默
// （同 scripts/filter-rules-paths.js 的拆模块口径）。
const { statusUtils } = require('./status-utils')

const FILES = {
  run: 'run.log',
  report: 'report.state',
  channels: 'channel-health.state',
  diagnostics: 'filter-diagnostics.ndjson',
  messages: 'push.json'
}

function result (status, value) {
  return { status, ...(value === undefined ? {} : { value }) }
}

// 上海日历日（YYYY-MM-DD）：run.log 的时间戳由生产侧固定按 Asia/Shanghai 写，趋势窗口/输出键
// 必须用同一日历日，否则宿主为 UTC 时每天 00:00–08:00 的轮次会被算进前一天/后一天
// （审查 Sourcery PR#227）。实现与 run.log 戳/日报日界同源（xbk_utils.shanghaiDayKey）。

// 日志类部件（run.log / filter-diagnostics.ndjson）的读取上限与取尾部选项（审查 SS-03）。
// 读取窗口固定 1 MiB（约 1400 条折叠后的明细，读取+解析实测 ~8ms），与写入侧截尾阈值解耦：
// 写入侧 v3.396 起截尾阈值 20 MiB / 保留 10 MiB，fail-open 时文件还可以更大；旧行为对超限文件
// 一律返回 tooLarge，于是「最近一轮」「过滤诊断」整体变成「不可读（tooLarge）」。日志消费方只关心
// 最近的记录，故超限时读尾部 1 MiB（run 汇总只有几百字节，1 MiB 足够覆盖很多轮）。
const LOG_MAX_BYTES = 1024 * 1024
const LOG_READ_OPTIONS = { tail: true }

function readText (dir, name, maxBytes = LOG_MAX_BYTES, options) {
  // F4-2/R1-2：所有状态文件读取一律 O_NONBLOCK + 普通文件校验，默认值收在这唯一入口。
  // readStatus 的 report.state / channel-health.state 此前调 readText(dir, name, 64*1024) 没传
  // options ⇒ 走 readSafeTextResult 的裸 O_RDONLY：FIFO 上没有写者时同步 open 永久阻塞，
  // 控制台 GET / 与 GET /api/status 的单线程事件循环被钉死、青龙 --status 整条命令挂起。
  // 收成默认（而不是逐个调用点补）也顺手堵住下一个新调用点漏传。
  const opts = { ...(options && typeof options === 'object' ? options : {}), openNonBlocking: true }
  const safe = readSafeTextResult(path.join(dir, name), maxBytes, opts)
  if (safe.status !== 'ok') return result(safe.status)
  const out = result('ok', safe.text)
  // 尾部窗口读取（run.log 超过 1 MiB）会切掉更早行：调用方要能区分「没有旧轮」与
  // 「旧轮被窗口截掉」，统计/运行历史据此标注不完整（Sourcery 统计少算旧摘要）。
  if (safe.truncated === true) out.truncated = true
  return out
}

// report.state / channel-health.state 的读写口径全部来自 xbk_state_schema（S2 单源化）：
//   · validateReportState —— 顶层对象 / date 真实日期 / 七项计数（缺失视为未累计）/ pending 段；
//     与生产侧 _loadReportState 的 throw 分支逐条同源，错误文案同出一处；
//   · validateChannelHealth —— 空表 ok、至少一条合格记录 ok、有记录但全坏 invalid（逐条容错）；
//   · isValidChannelHealthEntry —— formatStatus 逐条过滤用的单条记录判据。
// 之前这里各有镜像实现（validReport / validPendingReport / REPORT_COUNTERS / validChannels），
// 于是同一份文件可能「生产判损坏、这里显示正常」，改一处必漏另一处。

function parseJson (read, validate) {
  if (read.status !== 'ok') return { status: read.status }
  try {
    const value = JSON.parse(read.value)
    return value && typeof value === 'object' && !Array.isArray(value) && validate(value)
      ? result('ok', value)
      : result('invalid')
  } catch (error) { return result('invalid') }
}

// 失败行的强信号判定（审查 SS-01 / D2-M3）：只认独立 ERROR 或「运行异常」，普通 ALERT
// （低磁盘/线报酷截断/缺 re2/日报更新失败）不参与——它们的正文同样含「⚠️ xbk-push 运行异常」，
// 按正文命中会把成功轮误报成中断。轮起止归属见下方 classifyRoundFailures（与 readRunHistory
// 共用同一口径，避免「同一面板两处结论相反」）。
function looksLikeRoundFailure (line) {
  // 「控制台停止：任务 #… 于运行中被停止（SIGTERM）」是控制台侧的取消留痕，不是某一轮的
  // 运行失败：它没有自己的摘要行，把最近的摘要回填成 interrupted 会让每次重启/取消都把
  // 上一轮标成「中断」（评审：手机端整页黄色警告）。取消轮次由 readRunHistory 按 CANCEL
  // 前缀单独成条（cancelled=true），这里一律不算失败。
  if (line.includes('控制台停止：任务 #')) return false
  // 审查 D2-M3：ALERT 的正文固定含「运行异常」（xbk_app.js:324 的告警模板），但线报酷截断、
  // 缺 re2 等**非失败**告警都用同一句正文 ⇒ 不能按正文命中，否则成功轮被标「中断」。
  // ALERT 行里可能内嵌带 ERROR 字样的原因串，先整行排除；独立的中文「运行异常」（无 ALERT
  // 前缀）仍按失败处理，保留状态报告既有口径。
  if (/(?:^|\s)ALERT(?:\s|$)/.test(line)) return false
  return /(?:^|\s)ERROR(?:\s|$)|运行异常/.test(line)
}

// run.log 摘要行正则与解析器：**唯一**定义在 xbk_state_schema（RUN_SUMMARY_LINE_RE /
// parseRunSummaryLine）。写入侧 xbk_app.js 的 run() 末尾用同一模块的 formatRunSummaryLine 拼行，
// 「写得进去、读不出来」（加字段只改一边）结构上不再可能。
// 分组语义：1 = 行首完整时间戳（本地 `YYYY-MM-DD HH:MM:SS` 或历史 ISO，含其后可能的分段后缀）、
// 2..7 = 六项计数、8 = elapsed；日历日一律取 1 的前 10 位（parseRunSummaryLine 已算好 day）。
// 轮界归属（失败行 → 摘要行）那部分**留在本文件**（见下），只有摘要行定义与派生统计共享。

// ── 轮界归属（parseLastRun / readRunHistory 共用）────────────────────────────
// 生产写序（xbk_app.js）：失败行写在所属轮的摘要行**之前**——「推送全部失败」ERROR 后紧跟
// 同秒摘要（:1684 → :1688），「缓存读取失败」ERROR 后本轮仍走完收尾写摘要（:1191）；进程在
// 写摘要前退出则只剩失败行（崩溃轮）。归属判据：
//   ① 近距：与摘要相距 ≤2 行且 |Δt| ≤2s（同一秒写出，防跨轮误挂）；
//   ② 轮内远距：其后第一条摘要在 10 分钟内、且两行之间没有别的摘要（同轮先记错误再写摘要，
//      中间隔着若干行普通日志——旧实现只在 2 行内找，于是同一物理轮多出一条幽灵崩溃行）；
//   ③ 其余 = 无摘要可归属的独立崩溃轮（占位条目），绝不回填「最近一条摘要」（那会把上一轮
//      误标 interrupted，而崩溃轮自己从历史里消失）。
// 10 分钟与 console.js 的单轮超时（PROC_TIMEOUT_MS）同量级：一轮不可能更久；崩溃后下一次
// 调度通常远超此窗，因此不会把上一轮的崩溃行挂到下一轮。
const ROUND_FAILURE_NEAR_LINES = 2
const ROUND_FAILURE_NEAR_MS = 2000
const ROUND_FAILURE_INROUND_MS = 10 * 60 * 1000

function tsOf (line) {
  const m = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/.exec(line)
  return m ? m[1] : ''
}
function tsMs (line) {
  const ts = tsOf(line)
  const v = ts ? Date.parse(ts.replace(' ', 'T') + 'Z') : NaN
  return Number.isFinite(v) ? v : null
}

// 摘要行索引表（0-based 行号 → 摘要时间戳(ms)/null）现在由 readRunLog 的缓存条目一次建好
// （见下方 buildRunLogEntry），parseLastRun / readRunHistory 共用同一份——同一份日志不再各自
// 扫一遍正则。
// 计数器非法/缺失的摘要行不参与归属（否则失败轮会凭空消失）——parseRunSummaryLine 已含
// 「行首锚定 + 六项计数必须是非负安全整数」两道判据（与写入侧同源），故只看它返回 null 与否。

// 失败行 → 所属摘要行（interruptedIdx）或无主崩溃行（crashIdx）。
function classifyRoundFailures (lines, summaryAt) {
  const summaryIdx = [...summaryAt.keys()].sort((a, b) => a - b)
  const interruptedIdx = new Set()
  const crashIdx = new Set()
  for (let i = 0; i < lines.length; i++) {
    if (summaryAt.has(i) || !looksLikeRoundFailure(lines[i])) continue
    const t = tsMs(lines[i])
    let best = null
    if (t === null) {
      // 无时间戳：只认文件序其后的摘要（1–2 行内），不把更早一轮的堆栈行回填给它
      for (let d = 1; d <= ROUND_FAILURE_NEAR_LINES && !best; d++) {
        if (summaryAt.has(i + d)) best = { j: i + d, gap: 0 }
      }
    } else {
      // 同距时优先「其后的摘要」：生产写序是失败行 → 本轮摘要，前一条摘要属于上一轮。
      // 必须把所有 ≤2 行的候选都算完再取最小 Δt，不能找到第一个就停——两轮交错写日志时，
      // 1 行外的上一条摘要可能比 2 行外的本轮摘要更远（Sourcery 失败归属错轮）。
      for (let d = 1; d <= ROUND_FAILURE_NEAR_LINES; d++) {
        for (const j of [i + d, i - d]) {
          if (!summaryAt.has(j)) continue
          const st = summaryAt.get(j)
          if (st === null) continue
          const gap = Math.abs(st - t)
          if (gap > ROUND_FAILURE_NEAR_MS) continue
          if (!best || gap < best.gap) best = { j, gap }
        }
      }
      if (!best) {
        // 轮内远距：其后第一条摘要（之间无其他摘要）且时间差在单轮上限内
        const next = summaryIdx.find((j) => j > i)
        if (next !== undefined) {
          const st = summaryAt.get(next)
          const gap = st === null ? null : st - t
          if (gap !== null && gap >= 0 && gap <= ROUND_FAILURE_INROUND_MS) best = { j: next, gap }
        }
      }
    }
    if (best) interruptedIdx.add(best.j)
    else crashIdx.add(i) // 无摘要可归属 ⇒ 独立崩溃轮占位
  }
  return { interruptedIdx, crashIdx }
}

// ── run.log 读取 + 解析记忆化（v3.533）──────────────────────────────────────
// 取证（perf-20261122/opt-api ④）：/api/status 每拍 52.5 ms CPU，profile 里 parseRunSummaryLine
// 22.9% / grab 15% / tsMs 13% / slice 9% —— 同一份 run.log（672 KB / 6,260 行）被 readStatus、
// readTrends、readRunHistory 各自重读 + split + 逐行正则一遍。
// 这里把「读 → 切行 → 逐行摘要解析 → 轮界归属 → 按日聚合 → 尾窗指纹」收进唯一入口
// readRunLog()，以 (dir, maxBytes/tail, signature) 为键缓存最近 1 份。
// 纪律：
//   · 解析逻辑仍只有一份（xbk_state_schema.parseRunSummaryLines / parseRunSummaryLine），本文件
//     只负责「缓存 + 复用」，不得内联第二套正则或计数校验；
//   · report.state / channel-health.state 不走这里，仍是每次整读（既有新鲜度语义不变）；
//   · signature 来自 xbk_storage.statFileSignature（O_NOFOLLOW 打开 + fstat bigint，
//     dev:ino:size:mtimeNs:ctimeNs）——run.log 只追加（size/mtime 必变）、截尾走 tmp+rename
//     （dev/ino 必变），纳秒时间戳让「同一毫秒内同长度改写」也不再命中旧值；取不到签名
//     （missing/unsafe/ioError/unsupported）就不缓存、每次照读（判不出新鲜度，宁可多解析一遍）；
//   · 读取仍走 readText（= readSafeTextResult：O_NONBLOCK + 普通文件校验的唯一入口），缓存只做
//     「同一份字节别解析第二遍」，不绕过任何防御；读窗口内文件被追加/替换（前后 stat 不一致）
//     时照样返回本次内容，但不缓存。
const RUN_LOG_CACHE_MAX = 1
const runLogCache = new Map() // key → entry；只留最近 1 份（RUN_LOG_CACHE_MAX）
let runLogParses = 0
let runLogHits = 0

// 内省接口（**只给测试用**）：parses = 真正做了解析的次数，hits = 命中缓存的次数，
// cached = 当前缓存条目数（0/1）。不进任何 HTTP 响应、不进 --status 输出——它只回答
// 「这一拍到底有没有重新解析」。reset 同时清空缓存，便于用例从零开始计数。
function runLogParseStats () {
  return { parses: runLogParses, hits: runLogHits, cached: runLogCache.size }
}
function resetRunLogParseStats () {
  runLogParses = 0
  runLogHits = 0
  runLogCache.clear()
}

function statRunLog (dir) {
  // 审计原语（O_NOFOLLOW 打开 + fstat bigint）：返回 { status, signature, contentSignature }。
  // 只有 ok 且签名非空才可用于记忆化；missing / unsafe / ioError / unsupported 一律按 null 处理
  // ⇒ 不缓存、每次照读（与既有「stat 失败就不缓存」语义一致：判不出新鲜度就不拿它当缓存键）。
  try {
    const st = statFileSignature(path.join(dir, FILES.run))
    return st.status === 'ok' && st.signature ? st : null
  } catch (e) { return null }
}

function runLogKeyOf (dir, maxBytes, tail, st) {
  return [dir, maxBytes, tail ? 1 : 0, st.signature].join('\u0000')
}

// 一次解析的全部中间结果（同一份文件版本内只算一次）：
//   lines / summaries（逐行摘要解析结果）/ summaryAt / classification（轮界归属）/
//   byDay（按上海日历日聚合的趋势中间量）/ windowKey（尾窗指纹）/ lastCancelIdx / firstAnchored。
function buildRunLogEntry (read) {
  const text = read.value
  const lines = text.split('\n')
  const summaries = parseRunSummaryLines(lines)
  const summaryAt = new Map()
  const byDay = new Map()
  for (const item of summaries) {
    summaryAt.set(item.i, tsMs(lines[item.i]))
    const day = item.parsed.day
    if (!day) continue
    const counters = item.parsed.counters
    const agg = byDay.get(day) || { date: day, rounds: 0, total: 0, dedup: 0, filtered: 0, truncated: 0, pushed: 0, failed: 0 }
    agg.rounds += 1
    agg.total += counters.total
    agg.dedup += counters.dedup
    agg.filtered += counters.filtered
    agg.truncated += counters.truncated
    agg.pushed += counters.pushed
    agg.failed += counters.failed
    byDay.set(day, agg)
  }
  // 取消留痕的全部行号（升序）：parseLastRun 只要最后一条，readRunHistory 要全部——同一份扫描
  // 结果两处共用（v3.533：8,888 行 × 每请求一次全表扫 + 逐条 isCancelTrace 是 readRunHistory
  // 单次 15 ms 里的一块；缓存条目内只算一次）。
  const cancelIdx = []
  for (let i = 0; i < lines.length; i++) if (isCancelTrace(lines[i])) cancelIdx.push(i)
  const lastCancelIdx = cancelIdx.length > 0 ? cancelIdx[cancelIdx.length - 1] : -1
  // 行 → 游标 key 的记忆表（entryKeyOf 是逐字符 FNV，一次翻页要算上千条；同一文件版本内每条
  // 只算一次，随条目一起失效）。readRunHistory 的 occurrence 去重仍按「本轮参与的条目集合」编号，
  // 那部分是集合语义，不在这里缓存。
  const lineKeys = new Map()
  const lineKeyOf = (i) => {
    const hit = lineKeys.get(i)
    if (hit !== undefined) return hit
    const k = entryKeyOf(lines[i])
    lineKeys.set(i, k)
    return k
  }
  // 首行是否「时间戳锚定」：尾读/截尾后首行可能切在行中，readRunHistory 据此判轮转（[5]）。
  const first = lines[0] || ''
  const firstAnchored = first.trim() === '' || RUN_SUMMARY_LINE_RE.test(first) ||
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(first)
  return {
    status: 'ok',
    // value/text 都是原文（parseLastRun 的既有调用方与测试按 read.value 取文本）。
    value: text,
    text,
    truncated: read.truncated === true,
    lines,
    summaries,
    summaryAt,
    classification: classifyRoundFailures(lines, summaryAt),
    byDay,
    lastCancelIdx,
    cancelIdx,
    lineKeyOf,
    firstAnchored,
    windowKey: windowKeyOf(lines)
  }
}

// run.log 的唯一读取/解析入口：readStatus / readTrends / readRunHistory 共用。
// 返回缓存条目（status 'ok'）或 { status }（missing / unsafe / tooLarge / ioError / replaced）。
function readRunLog (dir, { maxBytes = LOG_MAX_BYTES, tail = true } = {}) {
  const before = statRunLog(dir)
  const key = before === null ? '' : runLogKeyOf(dir, maxBytes, tail, before)
  if (key !== '') {
    const hit = runLogCache.get(key)
    if (hit !== undefined) {
      runLogHits += 1
      return hit
    }
  }
  const read = readText(dir, FILES.run, maxBytes, { tail })
  if (read.status !== 'ok') {
    // 不可读/缺失不缓存（下一次读要重新判状态），顺手丢掉上一份，不给旧条目留内存。
    runLogCache.clear()
    return { status: read.status }
  }
  runLogParses += 1
  const entry = buildRunLogEntry(read)
  const after = statRunLog(dir)
  const stable = before !== null && after !== null && after.signature === before.signature
  if (stable) {
    runLogCache.clear()
    runLogCache.set(runLogKeyOf(dir, maxBytes, tail, after), entry)
    while (runLogCache.size > RUN_LOG_CACHE_MAX) runLogCache.delete(runLogCache.keys().next().value)
  }
  return entry
}

function parseLastRun (runLog) {
  if (runLog.status !== 'ok') return { status: runLog.status }
  // 行数组来自 readRunLog（原始 split('\n')）：旧实现先 trim + filter(Boolean)，但空行既不可能
  // 是摘要行也不可能带 CANCEL 留痕，两者对结果的贡献恒为空，故不再各复制一份数组。
  const { lines, summaries, classification, lastCancelIdx } = runLog
  const lastSummary = summaries.length > 0 ? summaries[summaries.length - 1].i : -1
  // 取消留痕也可能就是「最近一轮」：它没有 counters，旧实现跳过它继续找上一条摘要，
  // 于是刚被停止的任务在状态卡里显示成上一轮「正常」。只取比最后一条摘要更晚的 CANCEL；
  // 取消后若已有新摘要，仍以新摘要为准。
  if (lastCancelIdx > lastSummary) {
    return result('ok', {
      at: tsOf(lines[lastCancelIdx]),
      total: null,
      dedup: null,
      filtered: null,
      truncated: null,
      pushed: null,
      failed: null,
      elapsed: '',
      dryRun: null,
      interrupted: false,
      cancelled: true,
      isPlaceholder: true,
      orphanFailures: 0,
      orphanFailureAt: ''
    })
  }
  // summaries 按行号升序（parseRunSummaryLines 的产出序），最后一条即「最近一条合格摘要」。
  if (summaries.length > 0) {
    const item = summaries[summaries.length - 1]
    const i = item.i
    const parsed = item.parsed
    const counters = parsed.counters
    // 与 readRunHistory 同一归属口径（同一份 classification）：只标「本条摘要自己的轮」是否
    // 中断；其后的无主失败行单独计数上报（旧实现把尾部任意 ERROR 回填给本条摘要 ⇒ 与运行
    // 历史结论相反）。
    let orphanFailures = 0
    let orphanFailureAt = ''
    for (const j of classification.crashIdx) {
      if (j <= i) continue
      orphanFailures += 1
      const at = tsOf(lines[j])
      if (at) orphanFailureAt = at
    }
    return result('ok', {
      at: parsed.at,
      total: counters.total,
      dedup: counters.dedup,
      filtered: counters.filtered,
      truncated: counters.truncated,
      pushed: counters.pushed,
      failed: counters.failed,
      elapsed: parsed.elapsed,
      dryRun: parsed.extras.dryRun,
      // g1：304（内容未修改）轮次的标记透传给控制台——否则「最近一轮」会把 304 轮当成一次
      // 成功的空轮（total=0/pushed=0），看不出它是「上游没变、整轮跳过」。
      reused: parsed.extras.reused,
      interrupted: classification.interruptedIdx.has(i),
      orphanFailures,
      orphanFailureAt
    })
  }
  return result('invalid')
}

// 首屏「今日 / 近 7 天」聚合（v3.307）：与趋势同源同口径（run.log 摘要行 + Asia/Shanghai
// 日历日），只下发计数，不在前端重算。today/week 的 successRate = pushed/(pushed+failed)，
// 无尝试时 null（前端显示「—」而不是编一个 100%）。
// S2：聚合实现收进 xbk_state_schema.deriveRunStatsFromParsed（与摘要行解析同一份实现）；本函数
// 只负责「读结果三态 → 返回形状」的适配，truncated 如实透传日志读取窗口的截断标记。
// v3.533：入参从 readText 的结果换成 readRunLog 的缓存条目——逐行解析已经做过一次，这里只按
// 已解析条目聚合，不再重新 split + exec 正则。
function parseRunStats (runLog, now = Date.now()) {
  if (runLog.status !== 'ok') return { status: runLog.status }
  return result('ok', deriveRunStatsFromParsed(runLog.summaries, now, { truncated: runLog.truncated === true }))
}

function parseDiagnostics (read) {
  if (read.status !== 'ok') return { status: read.status }
  const lines = read.value.trim().split('\n').filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value = JSON.parse(lines[i])
      if (value && value.type === 'run' && isValidCounter(value.total) && isValidCounter(value.dedup) &&
        isValidCounter(value.filtered) && isValidCounter(value.passed) && isValidCounter(value.detailCount) &&
        value.byReason && typeof value.byReason === 'object' && !Array.isArray(value.byReason) &&
        Object.values(value.byReason).every(isValidCounter)) return result('ok', value)
    } catch (error) { /* 忽略单条损坏记录，继续查找最近完整汇总 */ }
  }
  return result('invalid')
}

function readStatus (dir, { now = Date.now() } = {}) {
  const report = parseJson(readText(dir, FILES.report, 64 * 1024), (value) => validateReportState(value).ok)
  const channels = parseJson(readText(dir, FILES.channels, 64 * 1024), validateChannelHealth)
  // report.state / channel-health 是「整份 JSON」，必须整读：超限仍判 tooLarge（读尾部只会得到
  // 半个 JSON，假装可读更危险）。run.log / filter-diagnostics 是追加式日志，取尾部 1 MiB
  // （审查 SS-03）：超限时旧行为让这两个部件整体不可见，而解析本来就是「从最后一行往前找」。
  // run.log 走 readRunLog（v3.533 记忆化）：run 与 stats 共用同一份「切行 + 逐行摘要解析」结果，
  // 不再各解析一遍；report/channels 仍是每次整读（新鲜度语义不变）。
  const runLog = readRunLog(dir)
  const run = parseLastRun(runLog)
  const diagnostics = parseDiagnostics(readText(dir, FILES.diagnostics, LOG_MAX_BYTES, LOG_READ_OPTIONS))
  return { generatedAt: now, report, channels, run, diagnostics, stats: parseRunStats(runLog, now) }
}

// 判重缓存条数（v3.298 附加部件，与 readStatus 同目录同防御）：控制台缓存健康面板的
// 「条目数 / 上限」预警需要它，但 readStatus 形状被 --status 与既有前端锁定（不能改），
// 故独立导出。只回计数不回显条目（调用方要详情另有 readMessages）；超限的缓存数条数
// 要整读 32MiB——tooLarge 时如实返回 tooLarge（null），前端显示「—」而不是编个数。
function readMessageCount (dir, { filename = FILES.messages, maxBytes = 32 * 1024 * 1024 } = {}) {
  const read = readMessages(dir, { filename, maxBytes })
  if (read.status !== 'ok') return { status: read.status, count: null, filteredCount: null }
  // count 用 rawTotal（含 _f 条目）：条数上限约束的是缓存条目总数，而 _f（被过滤、从未推送）
  // 一样占额度。旧实现报 items.length（排除 _f），9000 条 _f + 1500 条正常时报 1500/10000，
  // 实际 10500 已超上限却预警不响（D2-S11）。filteredCount 单列，页面仍可显示「已推送」条数。
  return { status: 'ok', count: read.value.rawTotal, filteredCount: read.value.filteredCount }
}

function describe (part) {
  return part.status === 'missing' ? '缺失' : part.status === 'ok' ? '正常' : `不可读（${part.status}）`
}

function formatStatus (status) {
  const lines = [`📊 xbk-push 运行状态（${new Date(status.generatedAt).toISOString()}）`]
  const report = status.report.value
  lines.push(`日报：${describe(status.report)}${report ? ` | ${report.date || '无日期'} | ${report.runs || 0} 轮 | 推送成功：${report.pushed || 0} 条 | 失败：${report.failed || 0} 条 | 待推送（截断）：${report.truncated || 0} 条` : ''}`)
  const run = status.run.value
  // 审查 SS-01：① 展示摘要行时间戳（旧实现把时间戳丢弃，输出里看不出这一轮是何时跑的、是否已陈旧）；
  // ② 「文件可读」不等于「这一轮正常」——摘要行之后还有 ERROR/运行异常行时说明该轮中断退出，
  //    不再一律渲染成「正常」（崩溃轮此前与正常轮显示完全一致）。
  // C10-006：取消轮（parseLastRun 的占位分支 cancelled/isPlaceholder=true 且五项计数全 null）
  // 旧实现只判 interrupted ⇒ 输出「最近一轮：正常 | … 获取 null … 失败 null」。取消必须排在最前
  // 判定（它与 interrupted 互斥），计数段改写「本轮无计数（已取消）」，不把 null 拼进去。
  const runState = run && run.cancelled === true
    ? '⏹ 上一轮已被取消'
    : (run && run.interrupted ? '⚠️ 上一轮未正常结束' : describe(status.run))
  // 取消轮没有计数：占位分支五项计数全 null，直接拼会输出「获取 null … 失败 null」。
  let runDetail = ''
  if (run) {
    runDetail = run.cancelled === true || run.isPlaceholder === true
      ? ` | 时间 ${run.at || '无时间戳'} | 本轮无计数（已取消）`
      : ` | 时间 ${run.at || '无时间戳'} | 获取 ${run.total} | 去重 ${run.dedup} | 过滤 ${run.filtered} | 推送 ${run.pushed} | 失败 ${run.failed} | 截断 ${run.truncated}${run.truncated > 0 ? ' ⚠️' : ''} | 耗时 ${run.elapsed}`
  }
  lines.push(`最近一轮：${runState}${runDetail}`)
  // 摘要之后的无主失败行（崩溃轮）：不把这轮标成中断（它确实正常写完了摘要），但也不能让
  // 崩溃信号在首屏消失——单独一行如实上报，指向运行历史里的占位条目。
  if (run && run.orphanFailures > 0) {
    lines.push(`⚠️ 其后另有 ${run.orphanFailures} 条失败行未归属任何摘要（独立崩溃轮${run.orphanFailureAt ? `，最近 ${run.orphanFailureAt}` : ''}；见运行历史）`)
  }
  const channels = status.channels.value
  if (channels) {
    // 与 validateChannelHealth 同口径逐条过滤（审查 SS-02）：损坏条目单独计数并明示，健康通道照常展示。
    const all = Object.entries(channels)
    const entries = all.filter(([, value]) => isValidChannelHealthEntry(value))
    const dropped = all.length - entries.length
    const body = entries.length
      ? entries.map(([name, value]) => `${name}：连续失败 ${value.consecutiveFailures} 次`).join('；')
      : '暂无记录'
    lines.push(`通道健康：${body}${dropped > 0 ? `（另有 ${dropped} 条记录损坏已忽略）` : ''}`)
  } else lines.push(`通道健康：${describe(status.channels)}`)
  const diagnostics = status.diagnostics.value
  lines.push(`过滤诊断：${describe(status.diagnostics)}${diagnostics ? ` | 最近 ${diagnostics.at || '未知'} | 原因：${Object.entries(diagnostics.byReason || {}).map(([key, value]) => `${key}=${value}`).join('，') || '无'}` : ''}`)
  return lines.join('\n')
}

// ── 控制台扩展数据（v3.297）：趋势 / 推送记录 ────────────────────────────────
// 与 readStatus 同源同目录、同样只读（readSafeTextResult，符号链接/非常规文件防御继承），
// 不改变 readStatus 返回形状——现有 --status / formatStatus / 前端看板零影响。

function validInt (v) { return Number.isSafeInteger(v) && v >= 0 }

// YYYY-MM-DD「形状对且真存在」的回环校验（C10-053：服务端两份收敛到这一个实现）。
// 2026-02-30 这类键能过正则、但 Date 会把它归一化成 03-02 ⇒ 只测正则会让它进区间模式
// （Sourcery #288）。readTrends 的区间参数与 console 的 parseDayKey 都调本函数。
// 浏览器侧 scripts/console-assets/pages.js 的 isValidDayKey 是同一口径的**镜像**实现
// （跑在浏览器、本仓无构建步骤可共享模块），改这里必须同步那一处。
const DAY_KEY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
function isRealDayKey (v) {
  if (typeof v !== 'string' || !DAY_KEY_RE.test(v)) return false
  const t = Date.parse(v + 'T00:00:00Z')
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v
}

// 近 N 日运行趋势：摘要行按本地日期（YYYY-MM-DD）聚合。文件缺失/不可读返回 { status }，
// 与 readStatus 部件三态（missing/ok/invalid）一致，前端沿用 partTone 归类。
// v3.326：支持自定义日期区间（from/to，上海日历日）。区间优先于 days；跨度上限 92 天
// （一年四分之一的图表已是横向滚动的极限，再长既画不出也没数据）。
// C10-061：窗口天数在入口**自身**钳制到 1..92。此前只有 console 的 TREND_DAYS_ALLOWED
// 白名单兜底（注释还写着「readTrends 对 days 无内部钳制」）：任何别的调用方（CLI/测试/
// 未来的 API）传 NaN/Infinity 都会算出 `now - (days-1)*86400000 = NaN`，然后
// `new Date(NaN).toISOString()` 抛 RangeError，把整个趋势读取打穿。非数回默认 14，
// 小数向下取整，越界钳到边界（与下方 spanDays 的 92 天上限同值）。
const TREND_DAYS_LIMIT = 92
const TREND_DAYS_FALLBACK = 14
function clampTrendDays (v) {
  let n
  try { n = Number(v) } catch (e) { n = Number.NaN } // Number(Symbol) 抛 TypeError，钳制函数本身不许抛
  if (!Number.isFinite(n)) return TREND_DAYS_FALLBACK
  return Math.min(TREND_DAYS_LIMIT, Math.max(1, Math.trunc(n)))
}

function readTrends (dir, { now = Date.now(), days = 14, from = '', to = '' } = {}) {
  // [7] 日志超限读尾部时如实标注：readSafeTextResult 对 tail 读在「起点 >0」（文件大于读取
  // 上限）时置 truncated:true，缓存条目原样透传（见 buildRunLogEntry 的 truncated）。
  // 窗口内的更早摘要若被截掉，趋势只反映尾部日志——前端副标题会注明。
  const runLog = readRunLog(dir)
  if (runLog.status !== 'ok') return { status: runLog.status }
  const truncated = runLog.truncated === true
  const todayKey = shanghaiDayKey(now)
  const rangeMode = isRealDayKey(from) && isRealDayKey(to) && from <= to
  // 区间模式：to 超过今天按今天截；跨度上限 92 天（超出时保留靠近 to 的一端）。
  const endKey = rangeMode ? (to > todayKey ? todayKey : to) : todayKey
  // 显式区间但起点已晚于截断后的终点（未来区间）：区间内没有任何上海日 → 空结果，
  // 不能因为 spanDays 至少 1 就把「今天」当成区间内容返回（Sourcery #288）。
  if (rangeMode && from > endKey) {
    return result('ok', { days: 0, from, to: endKey, byDay: [], truncated, today: todayKey })
  }
  // 显式给了 from/to 但格式非法/颠倒：按「没有窗口」处理（取日志里能覆盖的最大跨度），
  // 不回落到 days——否则调用方以为看的是区间、实际拿到「最近 N 天」子集（Sourcery #288 M2）。
  const wantRange = (typeof from === 'string' && from !== '') || (typeof to === 'string' && to !== '')
  const dayCount = clampTrendDays(days)
  const effDays = rangeMode ? dayCount : (wantRange ? 92 : dayCount)
  const rawStart = rangeMode ? from : shanghaiDayKey(now - (effDays - 1) * 86400000)
  const endMs = Date.parse(endKey + 'T00:00:00Z')
  const startMs = Date.parse(rawStart + 'T00:00:00Z')
  const spanDays = Math.min(92, Math.max(1, Math.round((endMs - startMs) / 86400000) + 1))
  const startKey = new Date(endMs - (spanDays - 1) * 86400000).toISOString().slice(0, 10)
  // 按日聚合是缓存条目的中间结果（readRunLog 建条目时算过一遍，与 parseLastRun / readHist 同一
  // 份逐行解析）：这里只做「窗口过滤 + 拷一份」，绝不改写缓存里的对象（同一份 entry 会被后续
  // 请求复用）。窗口口径不变：只聚合 [startKey, endKey]，旧日志行不进窗口。
  const byDay = new Map()
  for (const [day, agg] of runLog.byDay) {
    if (day < startKey || day > endKey) continue
    byDay.set(day, { ...agg })
  }
  // 输出按日期升序补零：没有记录的日期也给全 0 行，前端画图不用补洞。
  const out = []
  // 补零必须从「截断后的起点」startKey 起算：超过 92 天时 startMs 仍指向原始起点，
  // 照它补零会让 byDay 的日期落在窗口外、聚合值为 0（Sourcery #288 H1）。
  const startKeyMs = Date.parse(startKey + 'T00:00:00Z')
  for (let i = 0; i < spanDays; i++) {
    const key = new Date(startKeyMs + i * 86400000).toISOString().slice(0, 10)
    out.push(byDay.get(key) || { date: key, rounds: 0, total: 0, dedup: 0, filtered: 0, truncated: 0, pushed: 0, failed: 0 })
  }
  // 周档轮转后，run.log 只剩本周：更早的日子不是「真的 0」，而是收进了 logs/ 周档。
  // 如实置 truncated（前端会提示「更早轮次已丢失/见周档」），并给出周档数量。
  // 计数走 log-archive.countArchives（白名单与 listArchives 同源，口径 = 只数文件名）。
  const archivedWeeks = countArchives(dir, FILES.run)
  return result('ok', { days: spanDays, from: rangeMode ? startKey : '', to: rangeMode ? endKey : '', byDay: out, truncated: truncated || archivedWeeks > 0, archivedWeeks, today: todayKey })
}

// ── 逐轮运行历史（v3.299 批次②）：run.log 摘要行 → 时间倒序逐轮条目 ─────────────
// 与 readTrends 同源同纪律：只读（readText = readSafeTextResult 尾读 1MiB 口径）、
// 逐行容错、行首锚定正则（无用户输入进正则）。控制台 /api/run-history 消费。
// 数据完整性边界（有意取舍，README 披露）：崩溃轮无摘要行只能标 interrupted；
// 超 1MiB 后更早轮次已物理轮转丢失（truncated:true 如实标注）。

// 摘要行附加尾组（cachesaved / noidentity / dry-run未推送 等）的解析在
// xbk_state_schema.parseRunSummaryExtras（零正则线性尾部扫描，见其注释）。这里直接取
// parseRunSummaryLine 结果里的 extras，不再各写一份 grab。

// 尾窗指纹（评审 #243-1 / 审查 D1-N6）：before 行号相对「当前 1MiB 尾窗」编号，文件超窗后
// 指纹不符 → stale，前端回第 1 页（宁可重看，不跳/不重复）。
// 旧实现直接哈希首行前 200 字符：空行/空串恒得 811c9dc5（不同的空窗口无法区分），首行第
// 200 字符之后不同也判不出来。现口径：跳过空行取首个非空行，把「行序 + 长度 + 完整内容」
// 并入哈希。行数与总长度刻意不入哈希——append-only 日志每追加一行都会变，那会让翻页永远
// stale（追加安全的游标见 entryKeyOf）。
function windowKeyOf (windowLines) {
  const lines = Array.isArray(windowLines) ? windowLines : [windowLines]
  let n = 0
  while (n < lines.length && String(lines[n] === undefined || lines[n] === null ? '' : lines[n]).trim() === '') n++
  const anchor = n < lines.length ? String(lines[n] === undefined || lines[n] === null ? '' : lines[n]) : ''
  const seed = `${n}:${anchor.length}:${anchor}`
  let h = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

// 条目稳定身份（审查 D1-S3）：尾窗按字节平移，行号（窗口相对）在追加时必变，只有行内容
// 不变。key = 行内容 8 位哈希；客户端翻页回传上一页最旧条目的 key，服务端按 key 定位锚点、
// 取文件序更早的条目——追加新行不再让游标失效；仅当锚点轮已滚出 1MiB 尾窗（物理丢失）
// 时才返回 stale。
function entryKeyOf (line) {
  const text = String(line === undefined || line === null ? '' : line)
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

// 取消留痕（审查 #229 S7 / D1-N3）：控制台停止任务时写 `CANCEL 控制台停止：任务 #…`。
// 它不是运行失败（不参与 interrupted），但也不能让这轮从历史里消失——readRunHistory 给它
// 生成 cancelled 占位条目；相邻轮次不受影响。
function isCancelTrace (line) {
  return /(?:^|\s)CANCEL(?:\s|$)/.test(line) && line.includes('控制台停止：任务 #')
}

function readRunHistory (dir, { limit = 50, before = 0, windowKey = '', excludeCancelled = false } = {}) {
  const lim = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  // before 两种形态（审查 D1-S3）：数字 = 行号游标（兼容旧前端；尾窗平移后需窗口指纹校验），
  // 8 位十六进制 = 条目 key 游标（追加安全，新前端使用）。
  // key 游标：裸 8 位（首次出现）或 `<8位>-<序号>`（同内容重复行，见下方 occurrence 去重）
  const beforeKey = typeof before === 'string' && /^[0-9a-f]{8}(?:-\d{1,4})?$/.test(before) ? before : ''
  const beforeLine = Number.isSafeInteger(before) && before > 0
    ? before
    : (typeof before === 'string' && /^\d{1,9}$/.test(before) ? Number(before) : 0)
  // [5] 超窗/轮转如实标注（Sourcery #229-5）：readSafeTextResult 尾读触发即 truncated
  // （首行可能是半行）；另有写入侧历史上发生过截尾的情形——文件已 ≤1MiB，stat 大小判不出，
  // 但窗口首行不是「时间戳锚定」形态（首行切在行中，退位算法总保完整字符、半行保不住锚），
  // 同样判轮转。两者合并报 truncated，前端如实提示「更早轮次已丢失」。
  // v3.533：两个判据都在 readRunLog 的缓存条目里（truncated / firstAnchored），这里不再重读文件。
  const runLog = readRunLog(dir)
  if (runLog.status !== 'ok') return { status: runLog.status, items: [], hasMore: false, truncated: false }
  let truncated = runLog.truncated === true
  const lines = runLog.lines
  if (!truncated && !runLog.firstAnchored) truncated = true
  const key = runLog.windowKey
  // 行号游标必须配窗口指纹（窗口平移后同一行号指向别的轮次）；key 游标自带身份，不需要。
  if (beforeKey === '' && typeof windowKey === 'string' && windowKey !== '' && windowKey !== key) {
    return { status: 'stale', items: [], hasMore: false, truncated, windowKey: key }
  }

  // 轮界模型（审查 #241 M2 / #242 M3+S2 / #243 / D2-N5，按生产写序 xbk_app.js :1684→:1688）：
  // 一轮的摘要行在**轮末**写出，失败行写在其所属摘要行**之前**。归属判据与 parseLastRun
  // 共用 classifyRoundFailures（近距 ≤2 行且 ≤2s / 轮内远距 ≤10min / 其余为崩溃占位），
  // 同一文件在「上一轮 / 运行历史」两处必须给出同一结论。v3.533：summaryAt 与归属表都是缓存
  // 条目里的同一份（与 parseLastRun 共用），这里只按行号取条目。
  const summaryAt = runLog.summaryAt
  const { interruptedIdx, crashIdx } = runLog.classification

  const roundKey = new Map() // 0-based 行号 → 条目稳定 key（重复内容追加 -N 序号）
  const rounds = []
  for (const item of runLog.summaries) {
    const i = item.i
    const parsed = item.parsed
    const counters = parsed.counters
    rounds.push({
      i,
      // 运行历史沿用「行首 19 字符」口径（无时间戳 → ''）：与 parseLastRun 的 at（保留历史 ISO
      // 的分段后缀）不同，这是既有输出形状，不改。at19 在建条目时已切好（deriveRunStats 同口径）。
      at: parsed.at ? item.at19 : '',
      total: counters.total,
      dedup: counters.dedup,
      filtered: counters.filtered,
      truncated: counters.truncated,
      pushed: counters.pushed,
      failed: counters.failed,
      elapsed: parsed.elapsed,
      cachesaved: parsed.extras.cachesaved,
      noidentity: parsed.extras.noidentity,
      dryRun: parsed.extras.dryRun,
      // g1：304 跳过轮的标记（逐轮历史里显示「未修改跳过」，不把整轮跳过伪装成空轮）
      reused: parsed.extras.reused,
      interrupted: interruptedIdx.has(i), // 同秒/相邻失败行已在预扫描归属到本轮
      cancelled: false,
      isPlaceholder: false
    })
  }
  for (const i of crashIdx) {
    rounds.push({
      i,
      at: tsOf(lines[i]),
      total: null,
      dedup: null,
      filtered: null,
      truncated: null,
      pushed: null,
      failed: null,
      elapsed: '',
      cachesaved: null,
      noidentity: null,
      dryRun: null,
      reused: null,
      interrupted: true,
      cancelled: false,
      isPlaceholder: true
    })
  }
  // 文件序倒置即时间倒序（摘要行在其失败行之后写出；占位行号取失败行自身）。
  // 取消留痕单独成条（cancelled=true），既不标相邻轮中断、也不让这轮消失。
  // 同秒多条停止留痕保持独立：每条的 task/action 都可能是不同请求，不能按时间合并。
  for (const i of runLog.cancelIdx) {
    if (summaryAt.has(i) || crashIdx.has(i)) continue
    rounds.push({
      i,
      at: tsOf(lines[i]),
      total: null,
      dedup: null,
      filtered: null,
      truncated: null,
      pushed: null,
      failed: null,
      elapsed: '',
      cachesaved: null,
      noidentity: null,
      dryRun: null,
      reused: null,
      interrupted: false,
      cancelled: true,
      isPlaceholder: true
    })
  }
  // 游标身份去重（D2-S4 复核）：两条内容完全相同的摘要行 entryKeyOf 相同，`before=<key>`
  // 用 findIndex 只会命中最新的那条 ⇒ 翻页反复返回同一页（[5,4] → [3,2] → [3,2] …）。
  // 同一 key 的第 2..n 次出现追加 `-<序号>`（序号按窗口内文件序，追加新行不改变既有序号）；
  // 首次出现保留裸 8 位 key，旧游标/旧书签仍可定位到第一条。
  const occurrence = new Map()
  for (const r of [...rounds].sort((a, b) => a.i - b.i)) {
    const h = runLog.lineKeyOf(r.i)
    const n = (occurrence.get(h) || 0) + 1
    occurrence.set(h, n)
    roundKey.set(r.i, n === 1 ? h : `${h}-${n}`)
  }
  rounds.sort((a, b) => b.i - a.i)
  // 「仅运行」在服务端先排除取消留痕再套 200 条上限：否则一次批量停止的 CANCEL 会把
  // 较早的真实轮次挤出尾窗，前端再筛也找不回来（Sourcery PR#252）。
  const visibleRounds = excludeCancelled ? rounds.filter((r) => r.cancelled !== true) : rounds
  let pool = visibleRounds
  if (beforeKey !== '') {
    const anchor = visibleRounds.findIndex((r) => roundKey.get(r.i) === beforeKey)
    // 锚点轮已滚出尾窗（或 key 从未存在）：游标无法定位，宁可重看第 1 页
    if (anchor < 0) return { status: 'stale', items: [], hasMore: false, truncated, windowKey: key }
    pool = visibleRounds.slice(anchor + 1)
  } else if (beforeLine > 0) {
    pool = visibleRounds.filter((r) => r.i + 1 <= beforeLine)
  }
  const items = pool.slice(0, lim).map((r) => ({
    at: r.at,
    total: r.total,
    dedup: r.dedup,
    filtered: r.filtered,
    truncated: r.truncated,
    pushed: r.pushed,
    failed: r.failed,
    elapsed: r.elapsed,
    cachesaved: r.cachesaved,
    noidentity: r.noidentity,
    dryRun: r.dryRun,
    reused: r.reused,
    interrupted: r.interrupted,
    cancelled: r.cancelled,
    isPlaceholder: r.isPlaceholder,
    lineNo: r.i + 1,
    key: roundKey.get(r.i)
  }))
  // 同 readTrends：run.log 被周档切走后，更早的轮次不是不存在，而是进了 logs/。
  const archivedWeeks = countArchives(dir, FILES.run)
  return { status: 'ok', items, hasMore: pool.length > items.length, truncated: truncated || archivedWeeks > 0, archivedWeeks, windowKey: key }
}

// push.json（判重缓存主存 = 已推送消息记录）的轻量读取校验：条目必须是带 id/title 的对象。
// 这里不做 readStatus 级别的严格 schema 校验——控制台只读展示，畸形条目跳过并计数即可
// （与 validateChannelHealth「逐条容错」同哲学：一条坏记录不能让整份记录不可见）。
function validMessageEntry (m) {
  return m && typeof m === 'object' && !Array.isArray(m) &&
    (typeof m.title === 'string' || typeof m.content === 'string')
}

// 读取已推送消息列表：push.json 是 MessageStore 判重缓存（最旧在前、最新在后）。
// 返回 { status, items(时间倒序), total, categories } —— 过滤/分页由调用方（HTTP 层）做，
// 本函数只负责「安全读取 + 容错解析 + 排序 + 分类汇总」，保持无查询参数的纯函数可测性。
// ── push.json 解析缓存（D2-S18）─────────────────────────────────────────────
// 25.6MB/6 万条实测：每次请求整读 + parse + 全量排序 250–325ms，全压在 HTTP 事件循环上。
// push.json 只在单轮结束时整份原子替换（MessageStore saveBatch → tmp + rename），
// (ino, size, mtimeMs) 三元组足以识别「同一份文件」（inode 变化能抓到同毫秒同大小的换文件）。
// 叠 60s TTL 兜底；mtime 太新（<100ms）的文件不进缓存——写后立刻读必须看到新内容。
// 缓存的是只读结果对象：调用方全部用 filter/map 派生新数组，不做原地改写。
const MESSAGES_CACHE_TTL_MS = 60 * 1000
const MESSAGES_CACHE_MIN_AGE_MS = 100
const MESSAGES_CACHE_MAX = 4
const messagesCache = new Map()

// 缓存文件名：pushUrl → 判重缓存文件名的**唯一实现**在 xbk_message_store.fileNameForUrl（生产
// MessageStore.getFileName 走同一份）。控制台与 --status 都从这里取，任何一侧都不得再自己拆
// pushUrl 末段——两处口径一旦分叉，控制台就会读 A 文件、运行侧写 B 文件，推送记录看起来「消失」
// （自定义 pushUrl 的部署此前正是这样读错缓存）。纯计算：不读盘、不触发 MessageStore 的撞名告警。
function messagesFileName (pushUrl) {
  return fileNameForUrl(pushUrl, statusUtils)
}

// 落盘前只允许纯文件名（readMessages 的 filename 选项可来自配置/备份等外部输入）：去掉任何目录
// 成分，既防 ../ 穿越，也让 Codacy 的 dynamic path 规则看到显式 basename。
// 注意它**不是** pushUrl 派生（不得再实现一遍那套清洗/后缀规则）——派生只走上面的 messagesFileName；
// 这里只做「已算好的名字 → 安全文件名」的最后一道整形，故像 'url_.json' 这类合法产物不会被再改一次。
function safeMessageFileName (name) {
  if (typeof name !== 'string' || name.length === 0) return FILES.messages
  const base = path.basename(name)
  return base.length > 0 && base !== '.' && base !== '..' ? base : FILES.messages
}

/** P1：把 `<name>.journal.ndjson` 回放进「快照数组」，返回 { status, entries }。
 *  journal 缺失/为空 ⇒ 原样返回快照；读失败（unsafe/ioError/tooLarge/半读）⇒ status 透传，
 *  由调用方按「不可读」呈现——绝不能当成「没有日志」只显示旧快照（那正好是合并窗口内最旧的数据）。
 *  身份语义与运行侧 MessageStore._mergeJournal 共用 applyJournalRecords（同一份实现），且必须逐行
 *  叠加 put + drop：drop 记的是该批被头裁剪掉的身份（含从不落墓碑的 `_f`），只回放 put 会把这些
 *  已裁条目从日志里「复活」，控制台条数、备份导出、nearTrim/overLimit 判定都会与运行侧判重集合
 *  对不上（运行侧 readMessages 只认 c,d，控制台却报 a,b,c,d）。 */
function mergeJournalEntries (dir, name, entries) {
  const jPath = journalPathFor(path.join(dir, name))
  const jr = readSafeTextResult(jPath, JOURNAL_READ_MAX_BYTES, { openNonBlocking: true })
  if (jr.status === 'missing') return { status: 'ok', entries, badLines: 0 }
  if (jr.status !== 'ok' || jr.shortRead === true) {
    return { status: jr.status === 'ok' ? 'ioError' : jr.status, entries }
  }
  if (typeof jr.text !== 'string' || jr.text === '') return { status: 'ok', entries, badLines: 0 }
  const parsed = parseJournalText(jr.text)
  if (parsed.records.length > 0) applyJournalRecords(entries, parsed.records, statusUtils)
  return { status: 'ok', entries, badLines: parsed.badLines }
}

/** P1：控制台需要「含 _f 的原始条目」（过滤预览）与「导出备份的完整判重集合」时的读入口。
 *  与 readMessages 共用同一套安全读取 + journal 回放，但不做 _f 过滤/排序/分类。
 *  返回 { status, items }；items 为 null 表示不可用（status 透传 missing/unsafe/ioError/invalid…）。 */
function readMergedRawMessages (dir, { maxBytes = 32 * 1024 * 1024, filename = FILES.messages } = {}) {
  const name = safeMessageFileName(filename)
  const read = readText(dir, name, maxBytes)
  if (read.status !== 'ok') return { status: read.status, items: null }
  let parsed
  try { parsed = JSON.parse(read.value) } catch (e) { return { status: 'invalid', items: null } }
  if (!Array.isArray(parsed)) return { status: 'invalid', items: null }
  const merged = mergeJournalEntries(dir, name, parsed)
  if (merged.status !== 'ok') return { status: merged.status, items: null }
  return { status: 'ok', items: merged.entries }
}

function readMessages (dir, { maxBytes = 32 * 1024 * 1024, filename = FILES.messages, cache = true } = {}) {
  // filename 可覆盖：运行侧缓存名由 MessageStore.getFileName(Config.api.pushUrl) 决定（pushUrl 末段
  // 去查询串后 + .json）。控制台默认读 push.json（默认配置的产物）；自定义了 pushUrl basename 的部署
  // 显式传 filename（console main 里用 messagesFileName 按同一实现推导），不让「文件改名」静默变成
  // 「记录消失」。
  // cache=false：需要「此刻磁盘内容」的调用方（测试/诊断）显式绕过缓存。
  const name = safeMessageFileName(filename)
  const cacheKey = `${dir}\u0000${name}\u0000${maxBytes}`
  const sig = cache && name === FILES.messages
    ? defaultMessageSignature(dir, maxBytes, MESSAGES_CACHE_MIN_AGE_MS)
    : null
  if (sig) {
    const hit = messagesCache.get(cacheKey)
    if (hit && hit.sig === sig && Date.now() - hit.at < MESSAGES_CACHE_TTL_MS) return hit.value
  }
  const read = readText(dir, name, maxBytes)
  if (read.status !== 'ok') return { status: read.status }
  let parsed
  try { parsed = JSON.parse(read.value) } catch (error) { return result('invalid') }
  if (!Array.isArray(parsed)) return result('invalid')
  // P1：快照 + journal 回放（运行侧每轮只追加，未合并的增量必须在这里看见——否则控制台最多
  // 6 小时看不到新推送记录）。journal 读失败按不可读返回，不拿旧快照冒充完整数据。
  const mergedRead = mergeJournalEntries(dir, name, parsed)
  if (mergedRead.status !== 'ok') return result(mergedRead.status)
  const entries = mergedRead.entries
  const pairs = [] // [entry, rowKey] 绑定排序：键取「原始 parsed 下标」（push.json 只追加不重排，
  // 追加序才是稳定身份；用排序后下标会在新条目插入时整体推移，前端展开状态随之错位）
  let skipped = 0
  let filteredCount = 0
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    // _f 条目是「被过滤、从未推送」的记录（MessageStore 约定），不是推送历史的一部分——
    // 控制台页面是「已推送记录」，混入会让分类计数与历史失真（审查 Sourcery PR#227）。
    if (entry && typeof entry === 'object' && entry._f === true) { filteredCount += 1; continue }
    if (validMessageEntry(entry)) {
      pairs.push([entry, (typeof entry.id === 'string' && entry.id.length > 0) || typeof entry.id === 'number'
        ? String(entry.id)
        : `idx-${i}`])
    } else {
      skipped += 1
    }
  }
  // 时间倒序：shijianchuo（秒）优先，缺失/非法的排最后并按原顺序稳定保留。
  const tsOf = (pair) => (validInt(pair[0].shijianchuo) ? pair[0].shijianchuo : -1)
  pairs.sort((a, b) => tsOf(b) - tsOf(a))
  const items = pairs.map((p) => p[0])
  const keys = pairs.map((p) => p[1])
  // 分类汇总（按条数倒序）：前端筛选下拉直接用。
  const cateCount = new Map()
  for (const m of items) {
    const name = typeof m.catename === 'string' && m.catename.length > 0 ? m.catename : '(未分类)'
    cateCount.set(name, (cateCount.get(name) || 0) + 1)
  }
  const categories = [...cateCount.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }))
  // rawTotal = 文件里的条目总数（含 _f）：缓存健康页的「条目数 / 上限」必须按它算，
  // 否则 _f 条目把缓存撑到超限也报不出来（D2-S11）。total 仍是「已推送记录」条数。
  const value = result('ok', { total: items.length, rawTotal: entries.length, filteredCount, items, keys, categories, skipped })
  if (sig) {
    messagesCache.delete(cacheKey)
    messagesCache.set(cacheKey, { sig, at: Date.now(), value })
    while (messagesCache.size > MESSAGES_CACHE_MAX) messagesCache.delete(messagesCache.keys().next().value)
  }
  return value
}

// runLogParseStats / resetRunLogParseStats：run.log 解析记忆化的**内省接口，只给测试用**
// （parses/hits 计数 + 清缓存），不进任何 HTTP 响应、不进 --status 输出。
module.exports = { readStatus, formatStatus, readTrends, readMessages, readMergedRawMessages, readMessageCount, readRunHistory, RUN_SUMMARY_LINE_RE, isRealDayKey, messagesFileName, runLogParseStats, resetRunLogParseStats }
