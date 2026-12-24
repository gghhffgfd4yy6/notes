const { setTimeout: delay } = require('node:timers/promises')
// R2-1：文件常量只认**本模块** require 的 node:fs。createApp 的 fs 是「按需注入的能力子集」，
// 单测桩只实现被调用到的方法（默认桩仅 existsSync），不保证带 constants / fstatSync / writeFileSync。
const nodeFs = require('node:fs')
const { timingSafeEqualStr, shanghaiStamp } = require('./xbk_utils')
// S2：状态 schema 与派生口径的单一真源（report.state / channel-health.state / run.log 摘要行）。
// 生产侧只做「写盘时机 + 告警文案」，校验/归一化/格式化全部转调本模块——此前 xbk_app 与
// scripts/status.js 各写一份镜像实现，改一处必漏另一处（同一份 report.state 两边结论相反）。
const {
  REPORT_COUNTERS,
  safeCounter,
  blankReportState,
  pickReportCounters,
  isValidReportDate,
  validateReportState,
  reportPendingNeedsReset,
  normalizeReportState,
  validateChannelHealth,
  formatRunSummaryLine
} = require('./xbk_state_schema')
const Similar = require('./scripts/similar-dedupe.js')
const LogArchive = require('./scripts/log-archive.js')
// v3.549（xbk-batch）：攒批推送。关闭（默认）时 _runBatchPush 直接返回 false，下面的逐条推送路径
// 一字不改；打开后本模块接管「推送」阶段：先入队（落盘），到点（时间/条数/07:00 补发）再发一条合集。
const Batch = require('./scripts/xbk-batch.js')

// F3-2：近似去重窗口读取上限的**唯一**常量。SYSTEM_CONTRACT.md 的「近似去重」条目必须写同一个数值，
// 由 test_app_unit.js 直接解析契约文本断言——旧实现代码写死 2 MiB、契约写 256 KiB，两侧漂移无任何门禁。
// 300 条窗口实测约 400 KB（标题 120 字 + 正文 200 字/条），512 KiB 留出余量。
const SIMILAR_WINDOW_MAX_BYTES = 512 * 1024
// F3-1：`replaced` / `ioError` 是并发瞬时事实（另一进程原子 rename 覆盖窗口文件的那一瞬），
// 退避后重读一次即足；50ms 与 xbk_filter_store.js 的 F4-3（TRANSIENT_READ_RETRY_MS）同口径。
const SIMILAR_WINDOW_RETRY_MS = 50
// F3-3：近似去重窗口的 `<name>.corrupt-<ts>` 隔离件保留上限。与 xbk_message_store.js 的
// CORRUPT_BACKUP_KEEP（10，模块内私有）同值：两侧都由 SYSTEM_CONTRACT 的「每个缓存文件最多 10 份」约束。
const SIMILAR_CORRUPT_BACKUP_KEEP = 10
// v3.410：近似去重拦截明细（`<cacheDir>/similar-blocked.ndjson`）的三个上限。只做留痕、不参与判定：
//   · 每轮最多记 SIMILAR_BLOCKED_MAX_RECORDS 条，超出只计数（similarOverflow）不落盘——单轮爆发
//     （例如窗口被误配成空）不该把明细写成几十 MB；
//   · 单文件超 SIMILAR_BLOCKED_MAX_BYTES 先 rename 成 `.1`（覆盖旧 .1）再新建 ⇒ 磁盘上至多 2 份
//     （现行 + `.1`），最坏约 4 MiB；
//   · 标题只截 160 字：正文/HTML/URL 一律不记（体积与敏感信息）。
const SIMILAR_BLOCKED_MAX_RECORDS = 200
const SIMILAR_BLOCKED_MAX_BYTES = 2 * 1024 * 1024
const SIMILAR_BLOCKED_TITLE_MAX = 160

// 同步退避（窗口读取在 run() 里是同步路径，不能 await）：Atomics.wait 不占 CPU，
// 与 xbk_filter_store.js 的 sleepMs 同实现；无 SharedArrayBuffer 的极端环境退化为短忙等。
function sleepSync (ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch (e) {
    const until = Date.now() + ms
    while (Date.now() < until) { /* 忙等兜底 */ }
  }
}

// R1：run 级锁 busy 提示的**唯一**文案。三个入口（runSingleEntry / runResident / runDryRunOnce）
// 共用同一句，避免三处各写一遍然后漂移；started 用与 run.log 同源的 Asia/Shanghai 口径
// （APP-05），运维在 cron 日志里看到的时刻与 run.log 对得上。
function formatRunBusyLine (summary) {
  const holder = summary && summary.holder && typeof summary.holder === 'object' ? summary.holder : null
  const pidNum = holder ? Number(holder.pid) : NaN
  const startedNum = holder ? Number(holder.startedAt) : NaN
  const pid = Number.isSafeInteger(pidNum) && pidNum > 0 ? String(pidNum) : '未知'
  let started = '未知'
  if (Number.isSafeInteger(startedNum) && startedNum > 0) {
    try { started = shanghaiStamp(new Date(startedNum)) } catch (e) { started = '未知' }
  }
  // 「内容不可判定」已不再靠这条提示（A1 起直接抛 RUN_LOCK_UNREADABLE 并自带路径）；holder 为 null
  // 只剩「持有者活着但帧里没带身份」这一种历史形态，仍显示「pid=未知」。
  return `已有运行在跑（pid=${pid}, started=${started}），本轮跳过`
}

// A4（C-027）：帧里 pid 的**硬上限**（Linux pid_max 的最大量级）。超上限的 pid 不可能是真实进程，
// 属「帧非法」（内容不可判定），绝不能当成「持有者已死」去接管。
// 为什么还要叠加内核 /proc/sys/kernel/pid_max：容器/pid namespace 里 pid_max 可能远小于 4194304
// （如 32768），此时「帧里 pid=3000000」同样不可能是真实进程；只按硬上限判，会把它交给 kill() 得
// ESRCH ⇒ 判死 ⇒ 接管（fail-open，与 A4 要堵的是同一个洞）。
const RUN_LOCK_PID_MAX = 4194304
/** 帧 pid 的有效上限 = min(硬上限, 内核 pid_max)。纯函数（导出给单测）；入参是 /proc 原文或已解析值，
 *  读不到/脏值（null、''、0、非整数）一律回退硬上限——宁可不误判，不可把活锁判死。 */
function runLockPidLimit (kernelPidMax) {
  const v = Number(kernelPidMax)
  const bound = Number.isSafeInteger(v) && v > 0 ? v : RUN_LOCK_PID_MAX
  return Math.min(RUN_LOCK_PID_MAX, bound)
}

// g1/A5：条件请求「周期兜底」的两个旋钮（约 30 分钟 / 360 轮，任一先到即无条件全量拉一次）。
// 只接受正整数：0/负数/小数/非数字/空白一律回落默认值并**告警一次**——这里正是「上游一直 304 时
// 靠它把全量拉兜回来」的时间闸，静默回退会让「我明明设了 60 秒」变成另一个数却无从察觉。
const CONDITIONAL_FULL_FETCH_ROUNDS_DEFAULT = 360
const CONDITIONAL_FULL_FETCH_MS_DEFAULT = 30 * 60 * 1000
// 告警「只发一次」的集合：按变量名去重、进程级共享（同一进程里 app 实例重跑也只有第一条告警）。
const warnedEnvironmentNames = new Set()

function createApp ({
  Config, Utils, Formatter, RuleEngine, FilterEngine, MessageStore, FilterStore, Network, Pusher,
  fs, path, crypto, readSafeTextResult, writeAtomic, isRegularOrMissing,
  STATE_TEXT_MAX_BYTES, DEFAULT_MAX_SIZE, RE2C, RE2_WARN_STATE_FILE, RE2_MISSING_WARNING,
  summarizeError, PROFILE3, PROFILE3_BOOT_MARKS, prewarmDns, prewarmTls,
  getNotify, PKG_VERSION, trimTrailingSlashes, compileUserRegex, clearUserRegexCache = () => {}
}) {
  // C1-026：parallelLimit 的**唯一**夹取口径。此前三处各自夹取（预热窗口按 10、并行 worker 按 50、
  // 0/负数按 items.length），于是「预热连接数与并发窗口对齐」的注释不成立：窗口 >10 时预热恒定只开
  // 10 条连接。规则收敛为：正数向下取整；0/负数/非法回退「按消息总数」（调用方拿不到条目数时传
  // 单轮上限，语义仍是同一上限）；统一受 MAX_PARALLEL_WORKERS 约束，空批次兜底 1。
  const MAX_PARALLEL_WORKERS = 50
  // v3.531（O4-3）：TLS 预热的连接数上限。预热发生在拿到数据之前，旧实现按并发窗口预建
  // （默认 10 条）⇒ 每 5 s 一轮即 120 条/分钟，而 96.6% 的轮次没有任何推送（空转也照开）。
  // 固定 2 条：首轮真推送最多多 1 个握手 RTT（~100 ms 量级，未在本机对 wxpusher 实测），
  // 稳态连接数降到 24 条/分钟；实际值仍受 resolveParallelWindow 约束（parallelLimit=1 ⇒ 1 条）。
  const PREWARM_TLS_CONNECTIONS = 2
  const resolveParallelWindow = (configured, totalItems) => {
    const pl = Utils.num(configured, 0)
    const items = Number.isFinite(totalItems) && totalItems > 0 ? Math.floor(totalItems) : 0
    const base = pl > 0 ? Math.floor(pl) : items
    return Math.max(1, Math.min(base, MAX_PARALLEL_WORKERS))
  }
  // g1/A5：条件请求「周期兜底」环境变量解析。SYSTEM_CONTRACT 的硬约束：新数值配置统一走
  // `Utils.num`（只做校验与回退默认，范围/取整由调用点负责）。旧实现用裸 `Number`，于是
  // `Number('')`/`Number('  ')` 这类空白值静默变成 0 再被 `> 0` 判掉、连告警都没有，
  // 用户设了却看不到「没生效」；`Number('1e3')`/`'0x10'` 等隐式形态也与其它配置口径不一致。
  // 这里统一：合法正整数原样用；其余（含空白/非法/0/负数/小数）回落默认并**告警一次**。
  const readPositiveIntEnv = (name, fallback) => {
    const raw = process.env[name]
    if (raw === undefined || raw === null) return fallback
    const value = Utils.num(raw, NaN)
    if (Number.isSafeInteger(value) && value > 0) return value
    if (!warnedEnvironmentNames.has(name)) {
      warnedEnvironmentNames.add(name)
      let text
      try { text = String(raw).trim().slice(0, 40) } catch (e) { text = '<不可转换值>' }
      console.warn(`⚠️ 环境变量 ${name} 值非法（${text === '' ? '空白' : text}），应为正整数；已回落到默认 ${fallback}`)
    }
    return fallback
  }
  const lockWaiter = new Int32Array(new SharedArrayBuffer(4))
  // O1：规则签名短路的进程内状态——**只有**本 App 实例的「上一轮」。
  // 常驻 worker 同一进程多轮共用（命中时连编译产物/告警一起复用）；控制台每轮 spawn 的新进程
  // 天然没有上一轮（首轮 miss 是预期形态）。禁止持久化到磁盘：跨进程的「上一轮」不存在。
  const rulesReuse = {
    cache: FilterStore && typeof FilterStore.createRulesReuseCache === 'function' ? FilterStore.createRulesReuseCache() : null,
    compiled: null, // 上一轮 compileRules 的产物（与 cache.active 同一份规则的编译结果）
    hash: '', // 上一轮 Utils.filterHash 的结果
    warnings: null, // 上一轮 validateConfig 的告警数组（同一份规则 + 同一份 Config ⇒ 逐字相同）
    // v3.531（O4-5）：上一轮生效规则的 revision 键。变了就整表清空用户正则编译缓存
    // （clearUserRegexCache）——旧实现按源码键只增不减，规则保存后的旧条目永久留在进程里
    // （每次保存约 +0.93~1.95 MB，140 次保存 RSS 68 → 198.6 MB）。
    revisionKey: null
  }
  // C1-013：O_EXCL 文件锁的**唯一**实现与唯一常数来源。run.log / RE2 标记 / 通道健康此前各写
  // 一遍「独占创建 + pid:start 令牌 + mtime 超龄 + 持有进程存活复核 + 抢占重开」，常数也各写一份
  // （通道健康把 10000 写死成字面量，run.log 与 RE2 各有一份 LOCK_STALE_MS，deadline/退避也是
  // 各自写死的 3000/10）。三处的真实差异只有「拿不到锁时怎么办」：run.log 与 RE2 标记的临界区都
  // 只有几毫秒，短退避重试到 deadline；通道健康是观测性写入，只试一次（不为拿锁阻塞事件循环）
  // ⇒ 由调用方选择 tryLockOnce / acquireLockWithRetry 表达，而不是第三份实现。
  const LOCK_STALE_MS = 10000
  const LOCK_ACQUIRE_DEADLINE_MS = 3000
  const LOCK_RETRY_INTERVAL_MS = 10
  const lockTokenOf = () => `${process.pid}:${MessageStore._getTombstoneProcessStart(process.pid) || ''}`

  /** 单次 O_EXCL 尝试（含陈旧锁回收）。成功返回 { fd, token }，失败返回 { reason, error }：
   *  reason='open' 非 EEXIST 的 open 失败；'busy' 锁被活跃或未超龄的持有者占着；
   *  'unlink' 陈旧锁回收失败；'reopen' 回收后二次 open 失败。
   *  C1-020：token 随 fd 一起回传——释放时要用它证明「锁文件里仍是我的令牌」。
   *  token 在写盘**之前**就固定下来：写失败时文件内容为空，释放时按「不属于我」处理（只关闭、
   *  不删除），而不是退回按路径删除——那正是误删接管者锁的入口。 */
  const tryLockOnce = (lockPath) => {
    try {
      // 0o600：锁文件内容只是 pid:starttime 令牌，没有任何理由让同组/其他用户可读；
      // 显式收紧 mode 也结构上消除 CodeQL js/insecure-temporary-file 的判定面——该查询只把
      // 「没给 mode」或「mode 低 6 位非 0」的文件创建当 sink（isSecureMode），给足 0o600 后
      // 无论 lockPath 来自哪里都不再命中（此前命中来自测试用 os.tmpdir() 建目录后把路径传进来）。
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      const token = lockTokenOf()
      try { fs.writeSync(fd, token) } catch (e) { /* 锁内容仅供排查及归属校验，失败不影响持有 */ }
      return { fd, token }
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return { reason: 'open', error: e }
      let stale = false
      // 锁文件刚被释放/删除（statSync 失败）：当作空位重试。
      try { stale = Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS } catch (e2) { stale = true }
      // APP-02：mtime 超龄只说明「可能陈旧」，还须持有进程已确认退出才可回收。进程仍存活
      // （如被暂停 >10s）时绝不抢占——否则双进程同时进入临界区，截尾读改写会冲掉并发追加的行。
      if (!stale || MessageStore._isTombstoneLockProcessAlive(lockPath)) return { reason: 'busy', error: e }
      try { fs.unlinkSync(lockPath) } catch (e2) { return { reason: 'unlink', error: e2 } }
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600)
        const token = lockTokenOf()
        try { fs.writeSync(fd, token) } catch (e2) { /* 同上 */ }
        return { fd, token }
      } catch (e2) { return { reason: 'reopen', error: e2 } }
    }
  }

  /** 带短退避重试的获取：deadline 内反复尝试，超过 deadline 或遇非 EEXIST 的 open 错误立刻返回
   *  最后一次失败（调用方按 fail-open 处理：日志只追加不截尾 / 标记跳过本轮）。 */
  const acquireLockWithRetry = (lockPath) => {
    const deadline = Date.now() + LOCK_ACQUIRE_DEADLINE_MS
    for (;;) {
      const attempt = tryLockOnce(lockPath)
      if (typeof attempt.fd === 'number') return attempt
      if (attempt.reason === 'open') return attempt // 权限/只读：重试无意义，直接 fail-open
      if (Date.now() >= deadline) return attempt
      try { Atomics.wait(lockWaiter, 0, 0, LOCK_RETRY_INTERVAL_MS) } catch (e) { /* 非主线程/受限：直接重试 */ }
    }
  }
  /** 释放锁：只关 fd 还不够——必须确认「锁文件里仍是我写入的令牌」才删除。C1-020：旧实现按
   *  路径无条件 unlink。持锁者的令牌为空（写盘失败）时 _isTombstoneLockProcessAlive 解析不出存活
   *  证据，另一进程在 mtime 超龄后会 unlink 重建接管；接管者正常释放、第三方取到同一把锁之后，
   *  先来者的迟到释放会把第三方手里的锁文件删掉 ⇒ 互斥当场失效（本仓 _releaseTombstoneLock 早已
   *  是 token 校验口径）。判据同源：读回内容做定时安全比较，不匹配只关 fd、保留别人的锁；
   *  读不到（ENOENT/权限/io）同样不删——锁残留由 stale + 持有进程存活复核在 10s 后回收，误删
   *  别人的锁则是立即破坏互斥。令牌未知（直接调用本方法、注入的 fs 替身没有读能力）时退回旧行为
   *  （按路径删除）：生产路径上两者恒不成立（令牌由 tryLockOnce 一路带出，真实 fs 必有 readFileSync）。 */
  const releaseLock = (lockPath, fd, token) => {
    // 只关真锁 fd：0/1/2 是 stdio，宁可漏关一个不该出现的锁 fd，也不能关掉进程输出。
    if (typeof fd === 'number' && fd > 2) {
      try { fs.closeSync(fd) } catch (e) { /* 锁 fd 关闭失败忽略 */ }
    }
    let owned = true
    if (typeof token === 'string' && token !== '' && typeof fs.readFileSync === 'function') {
      try {
        owned = timingSafeEqualStr(fs.readFileSync(lockPath, 'utf8'), token, crypto)
      } catch (e) {
        owned = false // 已不存在（ENOENT）无需删除；其余读错误无法判定归属 ⇒ 不删
      }
    }
    if (!owned) return
    try { fs.unlinkSync(lockPath) } catch (e) { /* 锁已被外部清理时忽略 */ }
  }

  // ── R1：run 级跨进程单飞锁 ────────────────────────────────────────────────
  // 与控制台的 `console-trigger.lock` 是**两层**，互不替代：那层只管「第二个手动触发立刻 409」
  // 的体验，这层防的是**所有入口**（青龙定时 qinglong/xbk_push.js、xbk_function_v3.js 直跑、
  // 控制台拉起的子进程）重叠双跑。判据有意**不复用**上面 tryLockOnce 的 10s 超时：那套给的是
  // 「几毫秒临界区」，而一轮 run 跑几分钟是正常的——按时间抢锁必然双跑。这里只认「持有进程已死」
  // （含 PID 复用：token 里带 /proc starttime）。
  const RUN_LOCK_FILE = 'run.lock'
  const RUN_LOCK_TAKEOVER_SUFFIX = '.takeover'
  // 锁帧读取上限：正常帧约 100 字节；超限一律按「内容不可判定」fail-closed（不整读未知大小文件）。
  const RUN_LOCK_MAX_BYTES = 4096
  // A4（C-027）：帧 pid 的有效上限见模块级 RUN_LOCK_PID_MAX / runLockPidLimit（硬上限 + 内核 pid_max）。
  const RUN_LOCK_EMPTY_RETRY = 3
  const RUN_LOCK_EMPTY_RETRY_MS = 15
  // R1 返工 #1：读/删锁一律带 O_NONBLOCK。裸 O_RDONLY 打开**无写者的 FIFO** 会一直阻塞在 open
  // （等写端），进程在「取锁」这一步永久挂死：没有 run.log、没有退出码、任何告警都发不出来。
  // 加 O_NONBLOCK 后 FIFO 的 open 立刻返回（ENXIO 只出现在 O_WRONLY 上，这里一并兜底），
  // fstat 判非普通文件后走已有的 {state:'busy',corrupted:true} fail-closed 分支；普通文件语义不变。
  const RUN_LOCK_OPEN_FLAGS = nodeFs.constants.O_RDONLY | nodeFs.constants.O_NONBLOCK |
    (nodeFs.constants.O_NOFOLLOW || 0)
  // 打开成功但读不出内容（FIFO 无写者时的 EAGAIN 等）：同样按「内容不可判定」收口，不当成 IO 故障抛。
  const RUN_LOCK_UNREADABLE_CODES = ['ENXIO', 'EAGAIN', 'EWOULDBLOCK']

  // 进程启动时钟（Linux /proc/<pid>/stat 第 22 字段 starttime）：**PID 复用判别**的唯一来源。
  // 非 Linux / 读不到 ⇒ null——调用方按「PID 存活即活跃」的保守口径处理（宁可留着也不抢活锁）。
  const runLockProcessStart = (pid) => {
    if (process.platform !== 'linux') return null
    // /proc 读取固定用本模块 require 的 node:fs：注入的 fs 是能力子集，缺 readFileSync 时
    // 会让「持有者死活」判不了（那会退化成永久 busy 或误抢）。
    try {
      const stat = nodeFs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      if (close < 0) return null
      const fields = stat.slice(close + 1).trim().split(/\s+/)
      return /^[0-9]+$/.test(fields[19] || '') ? fields[19] : null
    } catch (e) { return null }
  }
  /** 进程状态字符（/proc/<pid>/stat 第 3 字段：R/S/D/Z/T…）。**只用于僵尸判定**（A4/C-027）：
   *  `kill(pid, 0)` 对僵尸返回「存活」——僵尸已经退出、只剩待回收的 task 结构，永远跑不完一轮，
   *  按「活着」尊重它就会让该缓存目录永久 busy（每轮只打「已有运行在跑（pid=…）」后 exit 0）。
   *  读不到（非 Linux / 已消失 / 权限）时返回 null：那是**没有证据**，交给调用方按原口径处理。 */
  const runLockProcessState = (pid) => {
    if (process.platform !== 'linux') return null
    try {
      const stat = nodeFs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      if (close < 0) return null
      const state = stat.slice(close + 1).trim()[0]
      return state && /^[A-Za-z]$/.test(state) ? state : null
    } catch (e) { return null }
  }
  // 内核 pid_max（每 App 实例缓存一次；pid_max 在进程生命周期内不会变）。读不到 ⇒ 回退硬上限。
  let runLockPidBoundCache
  const runLockPidBound = () => {
    if (runLockPidBoundCache === undefined) {
      let raw = null
      try { raw = nodeFs.readFileSync('/proc/sys/kernel/pid_max', 'utf8') } catch (e) { raw = null }
      runLockPidBoundCache = runLockPidLimit(raw)
    }
    return runLockPidBoundCache
  }
  // 创建窗口重试用的是模块级 sleepSync（Atomics.wait；极端环境退化忙等）——取锁是同步临界区，
  // 不能引入 await 点，否则别的轮次会挤进来。
  /** 从**已打开的 fd** 按 position 0 读全文（最多 RUN_LOCK_MAX_BYTES）。
   *  为什么不用 readFileSync(fd)：它只读「当前位置」，重试的第二次会读到空串；
   *  为什么不用 st.size 分配：文件可能在两次读之间从 0 字节长成完整帧（创建窗口）。 */
  const readLockContent = (fd) => {
    const buf = Buffer.alloc(RUN_LOCK_MAX_BYTES)
    let off = 0
    while (off < buf.length) {
      const n = nodeFs.readSync(fd, buf, off, buf.length - off, off)
      if (!n) break
      off += n
    }
    return buf.subarray(0, off).toString('utf8')
  }

  // 随机段只求唯一性、不求不可预测性（token 不是凭据）；crypto 不可用时回退高分辨时钟。
  const runLockRandom = () => (crypto && typeof crypto.randomBytes === 'function')
    ? crypto.randomBytes(6).toString('hex')
    : process.hrtime.bigint().toString(16)
  const runLockToken = () => `${process.pid}:${runLockProcessStart(process.pid) || '0'}:${runLockRandom()}`
  /** 锁帧的**唯一**构造点。`startTicks` 与 token 分开存：
   *   · token 只用于「这把锁是不是我的」的归属比较（释放/接管时按 pid+token 匹配）；
   *   · 死活判定只认 `pid` + `startTicks`（/proc starttime）。
   *  为什么必须拆开（R1 返工 #5）：旧实现把 starttime 编进 token，再解析 token 判 PID 复用——于是
   *  一个构造/损坏的 token（例如随手写成 `1:1:x`）就能把**活锁**判成死主并接管，等于 fail-open。
   *  现在 token 里的任何内容都不参与死活判定。 */
  const runLockFrame = (token) => JSON.stringify({
    pid: process.pid,
    startedAt: Date.now(),
    token,
    startTicks: runLockProcessStart(process.pid) || '0'
  })

  // R1 返工 #7：锁操作一律用**本模块** require 的 node:fs，不用注入的能力子集（fs 形参只按需实现
  // 业务用例用到的方法）。旧实现调用方只注入部分 fs 时，writeRunLockFrame 缺 openSync/linkSync
  // 会在 App.run() 建锁时直接 TypeError——锁是基础设施，不该依赖业务侧的能力注入面。
  // fsync 单独兜底：FUSE/部分网络卷对 fsync 返回 ENOTSUP/EINVAL，那是「耐久性不可用」而不是
  // 「锁建不起来」；旧实现让这类卷每一轮都硬失败（R1 返工 #7 后半）。降级只告警，60s 限频。
  let runLockFsyncWarnAt = 0
  const warnRunLockFsyncUnsupported = (err) => {
    const now = Date.now()
    if (runLockFsyncWarnAt && now - runLockFsyncWarnAt < 60 * 1000) return
    runLockFsyncWarnAt = now
    console.warn(`⚠️ run 锁文件 fsync 不被当前文件系统支持（${(err && err.code) || '未知错误'}）：继续运行（锁仍独占创建，仅掉电耐久性降级）`)
  }

  /** 写一帧到**已打开的 fd**。fsync 不支持只降级告警（耐久性不可用 ≠ 锁建不起来）。 */
  const writeRunLockFrameToFd = (fd, frame) => {
    nodeFs.writeFileSync(fd, frame)
    try {
      nodeFs.fsyncSync(fd)
    } catch (e) {
      if (!e || !['ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS'].includes(e.code)) throw e
      warnRunLockFsyncUnsupported(e)
    }
  }

  /** 写锁帧：独占创建（O_EXCL）+ 0o600。内容只是一帧 JSON，没有任何理由让同组/其他用户可读，
   *  显式 mode 同时消掉 Sonar/CodeQL 的「过宽权限」判定面。
   *  只用于**唯一临时名**：写失败时调用方（createRunLockFile 的 finally）会删掉半成品，
   *  读取侧永远看不到这个文件名，所以这里不必自己善后。 */
  const writeRunLockFrame = (filePath, frame) => {
    const fd = nodeFs.openSync(filePath, 'wx', 0o600)
    try {
      writeRunLockFrameToFd(fd, frame)
    } finally {
      try { nodeFs.closeSync(fd) } catch (e) { /* fd 已失效 */ }
    }
  }

  /** 半写锁的善后：**只有名字仍指向刚创建的那个 inode** 才删。
   *  为什么必须先复核：这条路径上的名字是**正式锁名**，两步之间可能已被别的进程摘掉并建了
   *  自己的活锁——按路径盲删就是仓库 CodeQL 铁律禁止的「check 之后按路径 unlink」，也是双跑。
   *  复核不到（lstat 报错/inode 不符/不是普通文件）就什么都不做，锁是否残留交给下一轮读取侧
   *  如实判定（fail-closed），绝不猜。 */
  const discardRunLockFile = (filePath, created) => {
    if (!created || typeof created.dev !== 'number' || typeof created.ino !== 'number') return
    try {
      const now = nodeFs.lstatSync(filePath)
      if (!now || now.dev !== created.dev || now.ino !== created.ino) return
      nodeFs.unlinkSync(filePath)
    } catch (e) { /* 复核/清理失败不改写原错误：至少让入口看到真实故障（R1-r5 #2） */ }
  }

  /** link 不支持时的回退分支：`open('wx')` 独占占名 + 直接写。
   *  为什么写失败必须删掉刚占的名字（R1-r5 #2）：open 先把名字占住，write 若 ENOSPC/EIO 就留下
   *  0 字节或半帧锁；读取侧对「内容不可判定」按 fail-closed **判永久失败**（v3.437 起；旧实现折叠
   *  成 busy），于是该缓存目录下**所有入口**此后每一轮都失败停机，直到人工删掉那把锁——不再静默
   *  零推送。占名与写帧之间被并发读者看到 0 字节的窗口，读取侧用 3×15ms 有界重试吸收。
   *  故写失败时按 fd 的 (dev,ino) 复核后删掉刚建的那个名字再抛出（见 discardRunLockFile）。
   *  为什么不改成「tmp 写全再 rename 占名」：rename 是**覆盖**语义，两个进程同时回退时后一个会
   *  盖掉前一个刚占好的锁（互斥直接失效）；要保留独占占名只能靠 link，而这条分支的前提正是
   *  「这个卷不支持 link」。残留窗口只剩「open 与 write 之间被 SIGKILL/掉电」，那不是可捕获错误，
   *  任何占名式的锁都躲不掉（rename 也一样躲不掉被 kill 在写 tmp 之前）。 */
  const writeRunLockFallback = (filePath, frame) => {
    let fd = null
    let created = null
    let failure = null
    try {
      fd = nodeFs.openSync(filePath, 'wx', 0o600)
      created = nodeFs.fstatSync(fd)
      writeRunLockFrameToFd(fd, frame)
    } catch (e) {
      failure = e
    } finally {
      // 先关 fd 再清理：Windows 上「打开中的文件」删不掉，关掉后同一 (dev,ino) 仍可复核。
      if (fd !== null) { try { nodeFs.closeSync(fd) } catch (e) { /* fd 已失效 */ } }
    }
    if (!failure) return
    // 只清理「自己刚占名并写坏」的那一个 inode；EEXIST（名字被占、我们什么都没建）时 created 为
    // null，这里什么都不做——绝不能碰别人的锁。
    discardRunLockFile(filePath, created)
    throw failure
  }

  /** 独占创建锁文件：内容先写进唯一临时名，再 link 占名——与 open(p,'wx') 同为原子独占，但
   *  **不会留下「名字已占、内容还没写」的空锁**。为什么这点必须守：读取侧对无法解析的锁按
   *  fail-closed 处理（R1 设计约束 3），一个 0 字节锁会永久挡住所有入口。
   *  不支持硬链接的卷（部分网络卷/容器层）回退「独占创建 + 直接写」，且该分支**写失败会删掉自己
   *  刚占的名字再抛**（R1-r5 #2，见 writeRunLockFallback），不会留下空锁。 */
  const createRunLockFile = (filePath, frame) => {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${runLockRandom()}.tmp`
    try {
      writeRunLockFrame(tmp, frame)
      try {
        nodeFs.linkSync(tmp, filePath)
      } catch (e) {
        // EEXIST = 锁已存在（正常竞争，上抛给调用方判定）；其余不支持 link 的 errno 才回退。
        if (!e || e.code === 'EEXIST') throw e
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EACCES'].includes(e.code)) throw e
        writeRunLockFallback(filePath, frame)
      }
    } finally {
      try { nodeFs.unlinkSync(tmp) } catch (e) { /* 已被 link 消费或未建成 */ }
    }
  }

  /** 严格解析锁帧：**不**用 Number() 强转（R1 返工 #5）。
   *  旧实现 `Number(frame.pid)` 会把 `pid:true` 读成 PID 1、把 `startedAt:'123'` 当合法数字，
   *  于是一帧手写/损坏的内容就能指认出别的进程，进而把活锁判成可接管。这里只接受
   *  「number + safe integer + > 0」的 pid/startedAt 与「非空字符串」的 token；
   *  任何一项不满足 ⇒ null（调用方按内容不可判定 fail-closed）。
   *  A4（C-027）：pid 还必须 < `min(4194304, /proc/sys/kernel/pid_max)`（实际判据见 runLockPidBound /
   *  runLockPidLimit，常量 RUN_LOCK_PID_MAX 只是硬上限）。pid_max 是**排他上界**（有效 pid 只能小于
   *  它），pid **等于或超过**上界都不可能是真实进程，属**帧非法**（不可判定）；绝不能当成
   *  「持有者已死」去接管（那是 fail-open）。 */
  const parseRunLockFrame = (raw) => {
    let frame = null
    try { frame = JSON.parse(raw) } catch (e) { return null }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return null
    const { pid, startedAt, token } = frame
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
    // Linux 的 pid_max 是**排他上界**（有效 pid 只能小于它），故用 >=：pid 恰好等于上界同样不可能是真进程。
    if (pid >= runLockPidBound()) return null
    if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt <= 0) return null
    if (typeof token !== 'string' || token.trim() === '') return null
    // startTicks 只认十进制数字串；形态不对 = 没有证据（不是「复用证据」），死活在下面另判。
    const ticks = typeof frame.startTicks === 'string' && /^[0-9]+$/.test(frame.startTicks)
      ? frame.startTicks
      : null
    return { pid, startedAt, token, startTicks: ticks }
  }

  /** 读一把锁的归属与死活。**只走 fd**（open → fstat → read 共用同一 fd）：
   *  不做「按路径 stat/exists 判断 → 再按路径读写」的 check-then-use（CodeQL js/file-system-race）；
   *  O_NOFOLLOW 顺带拒绝把锁路径做成符号链接去读/接管别处的文件。
   *  返回：
   *    { state: 'missing' }                              锁刚消失（调用方重试独占创建）
   *    { state: 'stale', holder, token, startTicks }      持有进程已死 / PID 已复用 ⇒ 可接管
   *    { state: 'busy', holder, token, startTicks }       持有进程仍活着 ⇒ **即使锁很旧也不抢**
   *    { state: 'busy', holder: null, corrupted: true, reason }  内容不可判定 ⇒ 调用方必须**响亮失败**
   *  A1（C-009）：`reason` 是「不可判定」的**唯一归因来源**（`not_regular_file` / `too_large` /
   *  `frame_invalid` / `unreadable_open` / `unreadable_read`），错误消息与 `error.lockIssue` 都取自它。
   *  这条契约的关键变化：不可判定**不再等于 busy**——旧实现把它折叠成「另一轮在跑」，入口 exit 0，
   *  常驻当正常轮 ⇒ 永久静默零推送。判定谁该抛是调用方的事（`_acquireRunLock`）。
   *  `startTicks` 只是把「帧里那条独立时钟证据」一并交回调用方（R1-r5 #1 用它判定「哨兵是不是
   *  本进程自己的残留」）；死活判定仍只在上面的 kill/时钟比较里做，token 内容依旧不参与。
   *  EACCES/EISDIR/EIO 等**读取错误不折叠成 busy**：那是真实文件系统故障，如实抛出（fail-loud）。 */
  const readRunLockState = (filePath, opts) => {
    // quietZombie：接管路径会**再读一次**同一把锁（复判 `again`），僵尸告警只由第一次判定打一条；
    // 否则一轮接管会打两条一模一样的 ⚠️（评审 nit：运维会以为出了两次问题）。
    const quietZombie = Boolean(opts) && opts.quietZombie === true
    let fd = null
    try {
      fd = nodeFs.openSync(filePath, RUN_LOCK_OPEN_FLAGS)
    } catch (e) {
      if (!e) throw e
      if (e.code === 'ENOENT') return { state: 'missing' }
      // FIFO 没有写者时（某些平台/flag 组合）open 直接 ENXIO/EAGAIN：等不到内容 ⇒ 不可判定。
      if (RUN_LOCK_UNREADABLE_CODES.includes(e.code)) {
        return { state: 'busy', holder: null, corrupted: true, reason: 'unreadable_open' }
      }
      // O_NOFOLLOW 撞上符号链接（锁路径被人换成了链接）：ELOOP 同样「不是普通文件、读不出归属」，
      // 必须按不可判定收口并把 lockPath 带进错误——裸 ELOOP 只会让入口看到一句 errno，没有处置路径。
      if (e.code === 'ELOOP') {
        return { state: 'busy', holder: null, corrupted: true, reason: 'not_regular_file' }
      }
      throw e
    }
    try {
      const st = nodeFs.fstatSync(fd)
      // 锁必须是普通文件：目录/FIFO/设备一律是「不可判定」，按损坏锁收口。
      if (!st || typeof st.isFile !== 'function' || !st.isFile()) {
        return { state: 'busy', holder: null, corrupted: true, reason: 'not_regular_file' }
      }
      // 超限同样不可判定：正常帧约 100 字节，4 KiB 以上的内容不可能是本模块写的那一帧
      // （锁路径被换成日志/镜像/别的程序误写），也不该整读进内存。
      if (st.size > RUN_LOCK_MAX_BYTES) {
        return { state: 'busy', holder: null, corrupted: true, reason: 'too_large' }
      }
      let raw
      let frame = null
      try {
        raw = readLockContent(fd)
        frame = parseRunLockFrame(raw)
        // 创建窗口（评审 MF-1）：link 不支持的回退分支是「open('wx') 占名 → 再写帧」，两步之间并发
        // 读者会看到 0 字节锁。A1 之前那被折叠成 busy（无害）；现在会被判成永久失败并劝人删锁——
        // 那是在删一把**正在被创建**的活锁。故只在「读到 0 字节」时做有界重试（3×15ms）：写侧总在
        // 几毫秒内写完，而真损坏的锁（一直为空/半帧）重试完仍按不可判定收口，不改变 A1 的响亮失败。
        for (let i = 0; !frame && raw === '' && i < RUN_LOCK_EMPTY_RETRY; i++) {
          sleepSync(RUN_LOCK_EMPTY_RETRY_MS)
          raw = readLockContent(fd)
          frame = parseRunLockFrame(raw)
        }
      } catch (e) {
        if (e && RUN_LOCK_UNREADABLE_CODES.includes(e.code)) {
          return { state: 'busy', holder: null, corrupted: true, reason: 'unreadable_read' }
        }
        throw e
      }
      // 无合法 pid/startedAt/token 就无从判断持有者 ⇒ 不可判定（R1 设计约束 3 + A4 的 pid 上限）。
      if (!frame) return { state: 'busy', holder: null, corrupted: true, reason: 'frame_invalid' }
      const holder = { pid: frame.pid, startedAt: frame.startedAt }
      let alive
      try {
        process.kill(frame.pid, 0)
        alive = true
      } catch (e) {
        // ESRCH = 已退出；EPERM = 存在但无权限（唯一能确定「活着」的错误）。其它错误（EINVAL 等）
        // 既不能证明活着、也不能证明死了 ⇒ 按「活着」保守处理（fail-closed，绝不再因畸形 pid 抢锁）。
        alive = Boolean(e) && e.code !== 'ESRCH'
      }
      if (!alive) return { state: 'stale', holder, token: frame.token, startTicks: frame.startTicks }
      // A4（C-027）行为 1：僵尸持有者必须按已退出处理。`kill(pid, 0)` 对僵尸返回成功，而僵尸
      // 已经跑不完任何一轮——判活就是永久 busy（零推送且看起来正常）。只认 /proc 的 'Z'；
      // 读不到状态（非 Linux）时**没有证据**，保持原口径（按存活处理）。
      if (runLockProcessState(frame.pid) === 'Z') {
        if (!quietZombie) console.warn(`⚠️ run 锁持有进程是僵尸（pid=${frame.pid}），按已退出处理（随后尝试接管）：${filePath}`)
        return { state: 'stale', holder, token: frame.token, startTicks: frame.startTicks }
      }
      // 活着就结束判定：**不按 startedAt/mtime 判陈旧**——长时间运行是正常的，抢锁就是双跑。
      // 只有「pid 还活着但启动时钟对不上」（PID 被复用）才算死主。时钟只认帧里独立的 startTicks；
      // '0'/缺失表示写入方读不到 starttime（非 Linux / 旧帧），那是**没有证据** ⇒ 按存活处理。
      if (frame.startTicks && frame.startTicks !== '0') {
        const actualStart = runLockProcessStart(frame.pid)
        if (actualStart && actualStart !== frame.startTicks) {
          return { state: 'stale', holder, token: frame.token, startTicks: frame.startTicks }
        }
      }
      return { state: 'busy', holder, token: frame.token, startTicks: frame.startTicks }
    } finally {
      try { nodeFs.closeSync(fd) } catch (e) { /* fd 已失效 */ }
    }
  }

  /** A1（C-009）：「run 锁内容不可判定」的**唯一**错误构造点。
   *  为什么必须抛而不是返回 busy：入口把 busy 当「另一轮在跑」⇒ 打印「已有运行在跑（pid=未知）」
   *  并 **exit 0**，常驻把它当正常轮 ⇒ 永久静默零推送（既不推也不报错，还不自愈）。这条路只能靠
   *  人工介入删锁，所以必须带上 failureKind=permanent（常驻据此停机而不是指数退避重试）与
   *  明确的处置指令（删哪个文件）。
   *  `console.warn('⚠️ ' + message)` 在抛出前无条件打一条：即使调用方只把错误写进日志/吞掉异常，
   *  运维也能在 stdout 上看到告警（`lockUnreadable` / `lockPath` / `lockIssue` 供程序化判定）。 */
  const runLockUnreadableError = (lockPath, reason) => {
    const e = new Error(`run 锁内容不可判定（${reason}）：无法确认是否有另一轮在跑；这不是「另一轮在跑」。请检查并删除 ${lockPath}（不修好会持续零推送）`)
    e.failureKind = 'permanent'
    e.failureReason = 'RUN_LOCK_UNREADABLE'
    e.lockUnreadable = true
    e.lockPath = lockPath
    e.lockIssue = reason
    console.warn('⚠️ ' + e.message)
    return e
  }

  /** A2（C-040）：接管哨兵（`run.lock.takeover`）内容不可判定。
   *  与主锁分开一条 failureReason 是刻意的：处置动作完全不同——**删 run.lock 不解决问题**，
   *  挡路的是哨兵本身（它带着一个不可判定的持有者身份，`_takeoverStaleRunLock` 既不能当活哨兵
   *  尊重，也不能当死哨兵回收）。所以消息必须同时点名哨兵路径与「删 run.lock 无效」。 */
  const runLockSentinelUnreadableError = (sentinelPath, reason) => {
    const e = new Error(`run 锁接管哨兵内容不可判定（${reason}）：无法确认是否有另一轮正在接管这把陈旧锁；这不是「另一轮在跑」。删 run.lock 无效——挡路的是 run.lock.takeover（${sentinelPath}），请检查并删除它（不修好会持续零推送）`)
    e.failureKind = 'permanent'
    e.failureReason = 'RUN_LOCK_SENTINEL_UNREADABLE'
    e.lockUnreadable = true
    e.sentinelUnreadable = true
    e.lockPath = sentinelPath
    e.sentinelPath = sentinelPath
    e.lockIssue = reason
    console.warn('⚠️ ' + e.message)
    return e
  }

  /** 按归属释放锁文件（pid + token 双匹配）：**只删内容仍属于自己的锁**，别人的锁一个字节都不碰
   *  （R1 设计约束 4 / 仓库 CodeQL 铁律：禁止按路径无条件 unlink）。
   *  R1 返工 #6：归属判定与删除必须基于**同一个 inode**。旧实现先 open/read/close 判归属、再按路径
   *  unlink，中间锁路径可能被替换成别人的活锁 ⇒ 误删。现在 fd 一直开着，unlink 前用 lstat 复核
   *  「这个名字现在还指向刚校验过的那个 (dev, ino)」，不一致就不删（调用方只告警），不盲删。
   *  `pid` 形参只给「接管死锁」用（按旧持有者的 pid 摘除）；默认本进程。
   *  R1-r3 #3：**判据与处置必须同一条上限**。判据（readRunLockState）早已按 RUN_LOCK_MAX_BYTES
   *  拒绝超限锁，处置这里却用 readFileSync 整读——锁路径被换成大文件（日志、镜像、别的程序
   *  误写）时，释放路径会把它整块读进内存（可能 OOM），而它按定义就不是本进程写的那一帧。
   *  R1-r4 #2/#3：返回值从 bool 改成**四态结果**。旧实现把三类完全不同的情形压成同一个 false：
   *    ① 盘上已经是别人的锁 / 名字已换成别的 inode（本进程那把锁早已不在盘上——不该删、也不是故障）；
   *    ② unlink/lstat/open 的真实 IO 故障（EACCES/EROFS/EIO…，锁确实可能还留在盘上）；
   *    ③ 读不出内容 / 超过 4 KiB（按「不是我的帧」处理）。
   *  `App.run()` 的 finally 曾把三者一律标成 lockReleaseFailed，常驻入口据此按不可恢复错误停机
   *  （qinglong/xbk_push.js）：运维按 README 删掉一把看起来卡住的锁、同轮又有入口建了新锁时，
   *  本进程释放读到别人的帧 ⇒ 误判成「锁没删掉」⇒ 常驻直接退出。故只有 ② 才配叫失败：
   *    { state: 'released' }        按归属删掉了自己的锁
   *    { state: 'missing' }         锁已不在盘上（别人删了 / 随缓存目录消失）
   *    { state: 'foreign' }         盘上这把不是本进程写的那一帧（别人的锁、名字已换、非普通文件、
   *                                 超 4 KiB）——**不删**，调用方只告警
   *    { state: 'failed', error }   真实文件系统故障（open/read/lstat/unlink 报错），锁可能仍在盘上
   *  接管路径（_takeoverStaleRunLock）按 specs/R1.md 约束 7 把 failed 原样抛给入口，绝不折叠成 busy。 */
  const releaseOwnedLockFile = (filePath, token, pid = process.pid) => {
    if (typeof token !== 'string' || token === '') return { state: 'foreign' }
    let fd = null
    try {
      fd = nodeFs.openSync(filePath, RUN_LOCK_OPEN_FLAGS)
    } catch (e) {
      if (!e) return { state: 'failed', error: null }
      // ENOENT = 锁已不在（无需释放）。
      if (e.code === 'ENOENT') return { state: 'missing' }
      // 名字已不是普通文件（符号链接 O_NOFOLLOW 给 ELOOP、目录给 EISDIR、FIFO 给 ENXIO/EAGAIN）：
      // 那是「盘上这把不是我的帧」，不是 IO 故障——不删，也不该据此停机。
      if (e.code === 'ELOOP' || e.code === 'EISDIR' || RUN_LOCK_UNREADABLE_CODES.includes(e.code)) {
        return { state: 'foreign' }
      }
      // EACCES/EROFS/EIO/EMFILE/ENOTDIR…：连归属都读不到，锁可能还在盘上 ⇒ 如实上报故障。
      return { state: 'failed', error: e }
    }
    try {
      const st = nodeFs.fstatSync(fd)
      if (!st || typeof st.isFile !== 'function' || !st.isFile()) return { state: 'foreign' }
      // 与 readRunLockState 同一条上限（R1-r3 #3）：超限就不可能是本进程写的那帧（正常约 100 字节），
      // 不整读、不删——否则「锁路径被换成大文件」会把释放路径变成一次无界读。
      if (st.size > RUN_LOCK_MAX_BYTES) return { state: 'foreign' }
      let raw = null
      try {
        raw = nodeFs.readFileSync(fd, 'utf8')
      } catch (e) {
        // 打不开内容（FIFO 无写者等）= 不是我的帧；其余读错误 = 真故障（锁还在）。
        if (e && RUN_LOCK_UNREADABLE_CODES.includes(e.code)) return { state: 'foreign' }
        return { state: 'failed', error: e }
      }
      const frame = parseRunLockFrame(raw)
      if (!frame || frame.token !== token || frame.pid !== pid) return { state: 'foreign' }
      // 按路径 lstat 复核：名字已换成另一个 inode（别人刚建的新锁）⇒ 不删。
      let now = null
      try { now = nodeFs.lstatSync(filePath) } catch (e) {
        if (e && e.code === 'ENOENT') return { state: 'missing' }
        return { state: 'failed', error: e }
      }
      if (!now || now.isSymbolicLink() || now.dev !== st.dev || now.ino !== st.ino) return { state: 'foreign' }
      try {
        nodeFs.unlinkSync(filePath)
        return { state: 'released' }
      } catch (e) {
        if (e && e.code === 'ENOENT') return { state: 'missing' }
        return { state: 'failed', error: e }
      }
    } catch (e) {
      // fstat 等非预期异常：归属没判完、锁可能还在盘上。
      return { state: 'failed', error: e }
    } finally {
      try { nodeFs.closeSync(fd) } catch (e) { /* fd 已失效 */ }
    }
  }

  // C1-028：_writeRunLog 允许写入的**唯一**文件名名单（见该方法头注释）。新增日志只改这里。
  const LOG_FILES = Object.freeze(new Set(['run.log', 'filter-diagnostics.ndjson']))
  // C1-014 / S2：日报计数器的名单与清零/搬运实现已收进 xbk_state_schema.js（单一真源）。
  // 本文件只引用 REPORT_COUNTERS（跨天结转的 reportKeys、校验循环已改由 validateReportState 承担），
  // 不再自带 blankCounters / pickCounters 的镜像实现——旧实现把同一串 7 个名字在 9 处各写一遍，
  // 加字段必漏一处：漏掉归一化的那处会静默丢计数。
  // FX3：通道恢复告警的「送达认领」租约。Pusher.send 自带 10s 超时（xbk_pusher.js），60s 留 6 倍
  // 余量；认领超租约即视为持有方已崩溃/被挂起，允许后续轮次接管重发（有界可恢复，不永久卡死）。
  const CHANNEL_RECOVER_CLAIM_LEASE_MS = 60000
  let channelRecoverClaimSeq = 0 // 同进程内单调序号，配合 pid/时刻/随机数保证令牌唯一
  // C1-010：Markdown 转换输入窗口的安全余量——前缀产物必须比 contentMax 多出这么多字符，
  // 才能保证切点尾部的差异（未闭合标签/半个实体）落在被保留的正文之外。
  const MD_BOUND_MARGIN = 64
  // APP-05：所有「按天/按时刻」的呈现口径统一到硬编码 Asia/Shanghai——日志与台账时间戳
  // （_localStamp）、日报日界（_reportToday）、运行异常告警正文的时间、RE2 标记保留期的 cutoff。
  // 进程本地时区（如 CI runner 的 UTC）不参与其中：混用会让同一时刻的 run.log 行、日报日界与
  // 告警时间互相错位一天/八小时。实现收敛到 xbk_utils 顶层的 shanghaiStamp（sv-SE + 24 小时制，
  // 输出 YYYY-MM-DD HH:mm:ss 与历史格式逐字符一致），控制台访问日志共用同一份。

  const App = {
  // v3.176：运行日志时间戳本地化——曾 toISOString（UTC），UTC+8 用户凌晨 cron 排查时
  // UTC 行与本地日期混排易误判（系统审查 #9）。
  // APP-05：修正口径不一致——原先用 getHours 等进程本地时区，注释却称与日报/告警「本地口径
  // 一致」（_reportToday 硬编码 Asia/Shanghai）；现统一为同一 Asia/Shanghai 口径，格式不变。
    _localStamp () {
      return shanghaiStamp(new Date())
    },

    // 文件级安全检查：缓存目录安全并不等于目录内的单个文件安全。
    // 拒绝符号链接/目录作为文件目标，避免 filter.hash/run.log 等路径跟随链接逃逸。
    _isRegularOrMissing (filePath) {
      return isRegularOrMissing(filePath)
    },

    // R1-1：日志周标记（<log>.week）的**唯一**写入口——非阻塞 + 普通文件校验。
    // 为什么不能直接 writeFileSync：marker 被替换成没有写者的 FIFO 时，同步 open(O_WRONLY) 会
    // 永久阻塞（无日志、无退出码），整轮运行挂死；读侧改成 O_NONBLOCK 只是让 readMarker 返回空串，
    // 紧接着的写分支照旧把进程钉住。
    // 做法：O_NONBLOCK 让 open 对无写者的 FIFO 立刻 ENXIO、对目录/符号链接（O_NOFOLLOW）立刻
    // ELOOP/ENOTDIR，再用 fstat 复核「打开后的这个 fd 真是普通文件」——FIFO 有读者时 open 会成功，
    // 只有 fstat 能拦住「把周键写进管道」。
    // 失败只告警（run.log 照常写，归档下一轮重试），绝不抛穿 _writeRunLog。
    // R2-1：注入的 fs 是**能力子集**，不是 node:fs 的完整替身。原先在 try 之外读 `fs.constants`，
    // 桩上一抛 TypeError 就穿出本方法、被 _writeRunLog 最外层 catch 吞掉 ⇒ 整行日志连 append 都没做
    // （test_app_unit 28 例红）。常量一律取本模块 require 的 node:fs；能力先探测再调用，缺任何一项
    // 就本轮不写（没有 fstat 就无法排除「把周键写进管道」，宁可下一轮归档时重试）。
    _writeWeekMarker (markerPath, weekKey) {
      const capable = ['openSync', 'fstatSync', 'writeFileSync', 'closeSync']
        .every((name) => typeof fs[name] === 'function')
      if (!capable) return false
      const flags = nodeFs.constants.O_WRONLY | nodeFs.constants.O_CREAT | nodeFs.constants.O_TRUNC |
        nodeFs.constants.O_NONBLOCK | (nodeFs.constants.O_NOFOLLOW || 0)
      let fd = null
      let opened = false
      try {
        fd = fs.openSync(markerPath, flags, 0o600)
        opened = true
        const st = fs.fstatSync(fd)
        if (!st || typeof st.isFile !== 'function' || !st.isFile()) {
          this._warnWeekMarkerOnce(markerPath, `⚠️ 日志周标记不是普通文件，拒绝写入（归档下一轮重试）：${markerPath}`)
          return false
        }
        fs.writeFileSync(fd, weekKey, { encoding: 'utf8' })
        return true
      } catch (e) {
        this._warnWeekMarkerOnce(markerPath, `⚠️ 日志周标记写入失败（归档下一轮重试）：${markerPath}：${Utils.safeErrorText(e, '未知错误')}`)
        return false
      } finally {
        // R2-1：只关「本函数确实 open 成功的那个 fd」。openSync 抛错时 fd 保持 null；桩的 openSync
        // 恒返同一个号数时，无条件 close 会去关别人（例如同一调用链里的锁 fd）。
        if (opened && fd !== null) { try { fs.closeSync(fd) } catch (e) { /* fd 已失效时忽略 */ } }
      }
    },

    // R2-2：周标记写失败告警的 60s 限频——与相邻的归档失败告警（_archiveWarnAtByKey）同一口径。
    // 为什么必须限频：标记写不进去时 readMarker 恒返回空串，于是**每次** _writeRunLog 都会重试
    // _writeWeekMarker 并再告警；一轮 19 个调用点、控制台 auto-run 每 5 秒一轮 ⇒ 同一条告警刷屏
    // （FIFO / 只读缓存目录期间）。故障必须可见，但不能变成日志风暴。键 = 标记路径
    // （run.log.week 与 filter-diagnostics.ndjson.week 各自独立窗口，互不刷新）。
    _warnWeekMarkerOnce (markerPath, line) {
      const now = Date.now()
      const lastWarnAt = this._weekMarkerWarnAtByKey.get(markerPath) || 0
      if (lastWarnAt && now - lastWarnAt < 60 * 1000) return false
      // 与归档告警同样的自清理：键只随「日志路径」增长（白名单日志数量有限），超过 64 条时清掉过期项。
      if (this._weekMarkerWarnAtByKey.size > 64) {
        for (const [k, at] of this._weekMarkerWarnAtByKey) if (now - at >= 60 * 1000) this._weekMarkerWarnAtByKey.delete(k)
      }
      this._weekMarkerWarnAtByKey.set(markerPath, now)
      console.warn(line)
      return true
    },

    // C1-027/CR-03：MessageStore.cacheDir 是带 realpath 校验的 getter（existsSync 逐级回溯 + lstat + realpathSync），
    // **每次访问都要重新求值**——「运行期间父目录被换成指向项目外的符号链接」只在求值那一刻可见。
    // 本 PR 曾把重复求值优化成 run() 里解析一次并钉到 _cacheDirForRun（单轮内 cache.dir 是静态配置），
    // 代价是轮次内的日志/状态写入不再过 lstat/realpath 校验：写路径会跟着被替换的链接走，符号链接
    // 防御从「每次写入」降级成「只看启动那一刻」。现撤回该缓存：配置在单轮内静态，目录本身不是。
    _cacheDir () {
      return MessageStore.cacheDir
    },

    // 状态/哈希文件安全读取：保持 readSafeTextResult 的 status 区分（missing/ioError/
    // unsafe/replaced/tooLarge），并强制大小上限，杜绝异常膨胀文件被整读入内存。
    // F4-2：openNonBlocking —— report.state / filter.hash / channel-health.state 被替换成 FIFO 时，
    // 裸 O_RDONLY 会同步阻塞等写者（整轮挂死、无日志无退出码）；O_NONBLOCK 让 open 立刻 ENXIO ⇒ unsafe。
    _readSafeState (filePath) {
      return readSafeTextResult(filePath, STATE_TEXT_MAX_BYTES, { openNonBlocking: true })
    },

    _writeTextAtomic (filePath, text, options) {
    // v3.245 P1：writeAtomic 内部有 try/catch（失败会 console.error 后返回 false），正常不抛；
    // 这一层只兜「String 化异常」等意外，任何异常都不向调用链冒泡。
    // C1-016：旧实现 `catch (e) { return false }` 把原因整条丢掉——调用方与运维只看到 false，
    // 分不清「磁盘/权限失败」与「text 无法字符串化」。不冒泡的契约不变，原因必须留痕。
    // v3.531（O4-2）：options 原样作为第 4 参透传给 writeAtomic（当前只有 { durable: false } 一
    // 种用法，来自 _persistReportState）；不传即 undefined ⇒ 存储层按 durable=true 处理。
      try {
        return writeAtomic(filePath, text, '缓存文件', options)
      } catch (e) {
      // 原因自己安全字符串化（不依赖 Utils：本方法的既有单测用最小 Utils 替身，且这里正好是
      // 「text 不可字符串化」的兜底路径，取原因本身也不能再抛一次）。
        let reason = ''
        try { reason = String((e && e.message) || e) } catch (e2) { reason = '<不可字符串化的异常>' }
        console.warn(`⚠️ 缓存文件写入异常（已拦截，不冒泡）：${filePath}: ${reason}`)
        return false
      }
    },

    // F3-1：近似去重窗口（`similar-<cacheName>.json`）的读取判据。返回
    // `{ status, entries, corrupt, error }`；`corrupt: true` **只**表示「确定性不可恢复、允许隔离」：
    //   · `unsafe`（open ELOOP / fstat 非普通文件）与 `tooLarge`：确定性判据，但隔离前同样复核一次
    //     「此刻仍是同一状态」（F1 返工 R1 的「复核自己的前提」）；
    //   · `invalid`（重读后仍解析失败/非数组）：复核读是硬要求——否则会把别的进程/编辑器写到一半的内容搬走；
    //   · `replaced` / `ioError`：并发瞬时事实，先退避 50ms 重读一次，成功即正常使用；仍失败则本轮按空窗口
    //     处理，**绝不 rename**（旧实现按「非 ok 且非 missing」一律置位隔离，会把另一进程刚写入的有效窗口搬走）。
    _readSimilarWindow (filePath) {
      const readOnce = () => {
        const loaded = readSafeTextResult(filePath, SIMILAR_WINDOW_MAX_BYTES, { openNonBlocking: true })
        if (!loaded || loaded.status !== 'ok') {
          return { status: (loaded && loaded.status) || 'ioError', error: (loaded && loaded.error) || null }
        }
        // 0 字节窗口（进程被杀留下的空文件）不是损坏：按空窗口处理、不解析也不隔离（保持 v3.397 行为）。
        if (!loaded.text) return { status: 'empty', entries: [], error: null }
        try {
          const parsed = JSON.parse(loaded.text)
          if (!Array.isArray(parsed)) return { status: 'invalid', error: new Error('近似去重缓存不是数组') }
          return { status: 'ok', entries: parsed, error: null }
        } catch (e) {
          return { status: 'invalid', error: e }
        }
      }
      let outcome = readOnce()
      if (outcome.status === 'replaced' || outcome.status === 'ioError' || outcome.status === 'invalid') {
        // 瞬时读失败与解析失败都必须重读复核：只有「重读后仍是同一个坏结论」才算确定性损坏。
        sleepSync(SIMILAR_WINDOW_RETRY_MS)
        outcome = readOnce()
      } else if (outcome.status === 'unsafe' || outcome.status === 'tooLarge') {
        // 隔离前复核：此刻仍非普通文件/仍超限才隔离，否则按瞬时变化处理（不搬走别人的文件）。
        outcome = readOnce()
      }
      if (outcome.status === 'ok') return { status: 'ok', entries: outcome.entries, corrupt: false, error: null }
      if (outcome.status === 'empty' || outcome.status === 'missing') {
        return { status: outcome.status, entries: [], corrupt: false, error: null }
      }
      const deterministic = outcome.status === 'unsafe' || outcome.status === 'tooLarge' || outcome.status === 'invalid'
      return { status: outcome.status, entries: [], corrupt: deterministic, error: outcome.error || null }
    },

    // F3-1/F3-3：把确定性损坏的窗口原件改名隔离（**只隔离、绝不删除**）。返回备份路径；
    // 原件已不存在返回 ''（可安全重建）；改名失败返回 false —— 调用方不得再覆写，否则会把
    // 没隔离成功的原件（唯一副本）覆盖掉。隔离后按每窗口 SIMILAR_CORRUPT_BACKUP_KEEP 份回收更旧的隔离件。
    _isolateSimilarWindow (filePath) {
      const backupPath = `${filePath}.corrupt-${Date.now()}`
      try {
        fs.renameSync(filePath, backupPath)
      } catch (e) {
        if (e && e.code === 'ENOENT') return ''
        const reason = Utils.safeErrorText(e, '未知错误')
        console.warn(`⚠️ 近似去重损坏件隔离失败（${reason}），本轮不覆写窗口以保留原件：${filePath}`)
        this._writeRunLog(`${this._localStamp()} WARN 近似去重损坏件隔离失败：${reason}（本轮不覆写窗口，保留原件）${filePath}\n`)
        return false
      }
      this._writeRunLog(`${this._localStamp()} WARN 近似去重窗口原件已改名隔离：${filePath} → ${backupPath}（重建空窗口）\n`)
      try { this._pruneSimilarBackups(filePath) } catch (e) { /* 保留策略失败不影响本次重建 */ }
      return backupPath
    },

    // F3-3：`<name>.corrupt-<ts>` 隔离件只增不减 ⇒ 长期反复损坏会把缓存目录撑大。按「每窗口最多
    // SIMILAR_CORRUPT_BACKUP_KEEP 份、最旧先删」收敛；只认本模块命名口径（后缀必须是纯数字时间戳）
    // 且只删普通文件，目录/符号链接一律不碰。清理失败不阻断（单份失败跳过，下一轮再来）。
    _pruneSimilarBackups (filePath) {
      if (typeof fs.readdirSync !== 'function' || typeof fs.lstatSync !== 'function' || typeof fs.unlinkSync !== 'function') return 0
      const dir = path.dirname(filePath)
      const prefix = path.basename(filePath) + '.corrupt-'
      let names
      try { names = fs.readdirSync(dir) } catch (e) { return 0 }
      if (!Array.isArray(names)) return 0
      const found = []
      for (const name of names) {
        if (typeof name !== 'string' || !name.startsWith(prefix)) continue
        const stamp = name.slice(prefix.length)
        if (!/^[0-9]+$/.test(stamp)) continue
        const full = path.join(dir, name)
        try {
          const st = fs.lstatSync(full)
          if (!st || !st.isFile()) continue // 目录/符号链接（可能是别人的东西）一律不碰
          found.push({ full, stamp: Number(stamp) || 0, mtime: Number(st.mtimeMs) || 0 })
        } catch (e) { /* 读不到就跳过，不阻断本次隔离 */ }
      }
      if (found.length <= SIMILAR_CORRUPT_BACKUP_KEEP) return 0
      // 新 → 旧；同一毫秒落地的多份（mtime 相同）按文件名里的时间戳倒序兜底，保证「谁算最旧」确定。
      found.sort((a, b) => (b.mtime - a.mtime) || (b.stamp - a.stamp))
      let removed = 0
      for (const victim of found.slice(SIMILAR_CORRUPT_BACKUP_KEEP)) {
        try { fs.unlinkSync(victim.full); removed++ } catch (e) { /* 单份失败不阻断 */ }
      }
      if (removed > 0) {
        console.warn(`近似去重隔离件超过保留上限（每窗口 ${SIMILAR_CORRUPT_BACKUP_KEEP} 份），已清理最旧 ${removed} 份：${dir}`)
      }
      return removed
    },

    // F3-4：窗口落盘失败此前只有 console.warn——cron 场景看不到，摘要也读不出「本轮窗口没落盘」。
    // 这里补 run.log WARN；调用方按返回 false 把未落盘条数记进摘要行 `similardrop=N`
    // （N = 本轮窗口条数，即「下次可能重复推送同类标题」的上界）。
    _writeSimilarWindow (filePath, list) {
      if (this._writeTextAtomic(filePath, JSON.stringify(list))) return true
      const drop = Array.isArray(list) ? list.length : 0
      this._writeRunLog(`${this._localStamp()} WARN 近似去重窗口写入失败：${drop} 条窗口记录未落盘（下次可能重复推送同类标题）${filePath}\n`)
      console.warn('⚠️ 近似去重缓存写入失败（不影响本轮推送，最坏结果是下次再发一遍同类标题）')
      return false
    },

    // v3.410：把本轮的近似去重拦截明细追加到 `<cacheDir>/similar-blocked.ndjson`（每行一条 JSON）。
    // 只加留痕：任何失败都只 console.warn，返回「实际写入条数」，绝不改变本轮推送结果与退出码。
    // 写入口径：
    //   · 目标是符号链接/目录/FIFO 时拒写——缓存目录安全不等于目录内文件安全（与 _isRegularOrMissing
    //     同口径）；FIFO 尤其致命：appendFileSync 会一直等写者，把整轮钉住；
    //   · 落盘前 lstat 一次（同时给出文件类型与大小，规格里的「写前 stat」就在这里）：非普通文件
    //     拒写，≥ SIMILAR_BLOCKED_MAX_BYTES 先把旧件 rename 成 `.1`（覆盖旧 .1）再新建，
    //     磁盘上恒为「现行 + .1」两份；
    //   · 逐行 append（mode 0o600）；某行失败即停并告警——不再重试，避免磁盘满时刷 200 条告警；
    //   · **整段（含 this._cacheDir() 求值）都必须包在 try 里**：cacheDir 是带 realpath 校验的 getter，
    //     目录被换成项目根外符号链接、或四层候选目录全不可用时会直接 throw。裸求值会让异常冒泡到
    //     run() 顶层 catch ⇒ 落 ERROR 行 + 发「运行异常」告警 + rethrow（退出码非 0），而这一轮推送
    //     其实已经全部成功——与「写失败只 console.warn」的契约相反（与 _writeRunLog 同口径）。
    _writeSimilarBlockedLog (records) {
      if (!Array.isArray(records) || records.length === 0) return 0
      // file 留空串：目录求值就失败时 catch 里用它区分「还没算出路径」与「路径已知但写失败」。
      let file = ''
      let written = 0
      try {
        const dir = this._cacheDir()
        if (!dir) return 0
        file = path.join(dir, 'similar-blocked.ndjson')
        const capable = ['lstatSync', 'appendFileSync', 'renameSync'].every((name) => typeof fs[name] === 'function')
        if (!capable) {
          console.warn('⚠️ 近似去重拦截明细未写入：当前 fs 缺少 appendFileSync/renameSync/lstatSync 能力')
          return 0
        }
        let size = 0
        try {
          const st = fs.lstatSync(file)
          if (!st || typeof st.isFile !== 'function' || !st.isFile()) {
            console.warn(`⚠️ 近似去重拦截明细不是普通文件，跳过本轮记录：${file}`)
            return 0
          }
          size = Number(st.size) || 0
        } catch (e) {
          if (!e || e.code !== 'ENOENT') throw e
        }
        if (size >= SIMILAR_BLOCKED_MAX_BYTES) fs.renameSync(file, `${file}.1`)
        for (const rec of records) {
          let line
          try {
            line = JSON.stringify(rec) + '\n'
          } catch (e) {
            console.warn(`⚠️ 近似去重拦截明细序列化失败（已跳过该条）：${Utils.safeErrorText(e, '未知错误')}`)
            continue
          }
          try {
            fs.appendFileSync(file, line, { mode: 0o600 })
            written += 1
          } catch (e) {
            console.warn(`⚠️ 近似去重拦截明细写入失败（不影响本轮推送）：${file}：${Utils.safeErrorText(e, '未知错误')}`)
            break
          }
        }
      } catch (e) {
        // 统一失败出口：目录求值/轮转等意外异常只告警一次并返回已写入条数（目录求值失败时恒为 0），
        // 绝不向 run() 冒泡——推送结果、缓存与退出码都不受影响。
        const where = file || '缓存目录不可用'
        console.warn(`⚠️ 近似去重拦截明细写入失败（不影响本轮推送）：${where}：${Utils.safeErrorText(e, '未知错误')}`)
      }
      return written
    },

    // 状态文件统一原子写入（tmp + rename）：避免进程中断留下半写 JSON，导致告警限频/日报累计状态损坏。
    // v3.531（O4-1）：序列化前的类型守卫 + JSON.stringify 抽成 _serializeState，供「写前比较」
    // （_writeStateIfChanged）复用同一份守卫与文案——两处各写一份必然漂移。
    _serializeState (filePath, state) {
    // v3.179：类型守卫——state 为 undefined/null/非对象时 JSON.stringify 会静默产出
    // "null"/undefined 文本或抛错，明确告警并拒绝写入，避免状态文件被污染
    // v3.246：数组 typeof 'object' 同样穿透守卫被序列化写入（产出 '[]'），一并拒绝
      if (state === undefined || state === null || typeof state !== 'object' || Array.isArray(state)) {
        const kind = Array.isArray(state) ? 'array' : (state === null ? 'null' : typeof state)
        console.warn(`_writeState: state 必须是非空对象, 实际为 ${kind}, 拒绝写入 ${filePath}`)
        return null
      }
      try { return JSON.stringify(state) } catch (e) {
        console.error(`状态序列化失败 ${filePath}:`, e.message)
        return null
      }
    },

    _writeState (filePath, state, options) {
      const text = this._serializeState(filePath, state)
      if (text === null) return false
      return this._writeTextAtomic(filePath, text, options)
    },

    // v3.531（O4-1）：内容没变就不落盘——channel-health.state 每轮无条件原子写 104 B（含两次
    // fsync），而 93% 的轮次内容与磁盘上那份逐字节相同（没有失败/恢复/告警时间变化）。
    // previousText 不是字符串（文件 missing，或调用方未给文本）时退回无条件 _writeState：不拿
    // 「读不到」当「内容相同」。生产调用点 _updateChannelHealth 只放行 missing，其它读失败
    // （ioError/unsafe/tooLarge/replaced）已在读入口就地跳过本轮（fail-closed，原文件逐字节保留），
    // 到不了这里。
    // 语义：内容没变 ⇒ inode/mtime 都不变（**不得**据此判活，见 SYSTEM_CONTRACT）；内容变
    // （计数器 +1、告警时间、恢复认领）⇒ 必写。alerts 非空必然伴随 lastAlertAt/lastRecoveredAt
    // 变化，故不存在「有告警却跳过写」的路径。
    _writeStateIfChanged (filePath, state, previousText) {
      if (typeof previousText !== 'string') return this._writeState(filePath, state)
      const text = this._serializeState(filePath, state)
      if (text === null) return false
      if (text === previousText) return true
      return this._writeTextAtomic(filePath, text)
    },

    // 定位截尾后的保留段起点：从「size - keep」起**向后**找第一个换行，返回该换行之后的位置
    // （保留最新 keep 字节、从行首对齐）。KEEP 窗口里一条换行都没有（单条超长行横跨整个窗口）时
    // 回退到窗口之前最后一个换行之后——保留段会超过 keep，由调用方流式重写；整份文件连一个换行
    // 都没有才返回 -1（任何位置写回都会得到半行，只能保留原文件并退避）。
    // 「从 EOF 向前找最后一个换行」是 8b3bd07 的数据丢失回归：run.log 几乎总以 '\n' 结尾，
    // 那样 cut == size、保留 0 字节，等于每次超限就把整份日志清空（Sourcery PRRT_kwDOT8kkjs61Mcxl
    // 修的是「超长行不该让日志停在限额之上」，不该反过来丢掉整个文件）。
    _logTrimCut (fd, size, keep = 10 * 1024 * 1024) {
      const CHUNK = 4 * 1024 * 1024
      const readChunk = (from, len) => {
        const buf = Buffer.alloc(len)
        let got = 0
        while (got < len) {
          const n = fs.readSync(fd, buf, got, len - got, from + got)
          if (n <= 0) break
          got += n
        }
        return got === len ? buf : null
      }
      const start = Math.max(0, size - keep)
      // 1) 向后：KEEP 窗口里的第一个换行。换行正好是文件最后一个字节时不算——它之后没有内容，
      //    保留段会是 0 字节；此时必须回退到前一个换行，绝不能把整份日志清空。
      for (let pos = start; pos < size;) {
        const len = Math.min(CHUNK, size - pos)
        const buf = readChunk(pos, len)
        if (!buf) return -1
        const i = buf.indexOf(0x0a)
        if (i >= 0) {
          if (pos + i + 1 < size) return pos + i + 1
          break
        }
        pos += len
      }
      // 2) 向前：窗口之前最后一个换行（超长行只能整行保留，保留段可能 > keep）。
      for (let end = start; end > 0;) {
        const from = Math.max(0, end - CHUNK)
        const buf = readChunk(from, end - from)
        if (!buf) return -1
        const i = buf.lastIndexOf(0x0a)
        if (i >= 0) return from + i + 1
        end = from
      }
      return -1
    },

    // 把 [from, EOF) 流式写进同目录临时文件再原子替换：保留段可能远超 10MiB（最后一个换行在
    // 窗口之外），整段读进内存会放大峰值；复制按 1MiB 块进行，失败返回 false 并清理临时文件。
    _rewriteLogFrom (logPath, from) {
      const tmp = logPath + '.' + process.pid + '.' + Date.now() + '.' + crypto.randomBytes(6).toString('hex') + '.trim'
      let fdIn = null
      let fdOut = null
      try {
        fdIn = fs.openSync(logPath, 'r')
        fdOut = fs.openSync(tmp, 'wx', 0o600)
        const buf = Buffer.alloc(1024 * 1024)
        let pos = from
        for (;;) {
          const n = fs.readSync(fdIn, buf, 0, buf.length, pos)
          if (n <= 0) break
          let off = 0
          while (off < n) {
            const w = fs.writeSync(fdOut, buf, off, n - off)
            if (!(w > 0)) throw new Error('short write')
            off += w
          }
          pos += n
        }
        fs.fsyncSync(fdOut)
        fs.closeSync(fdOut)
        fdOut = null
        fs.closeSync(fdIn)
        fdIn = null
        fs.renameSync(tmp, logPath)
        return true
      } catch (e) {
        if (fdOut !== null) { try { fs.closeSync(fdOut) } catch (e2) {} }
        if (fdIn !== null) { try { fs.closeSync(fdIn) } catch (e2) {} }
        try { fs.unlinkSync(tmp) } catch (e2) {} // nosemgrep（tmp 由 logPath + pid + 时间 + 随机后缀构成）
        return false
      }
    },

    // 运行日志：追加一行到缓存目录 run.log（成功摘要/失败 ERROR 共用），超过 1MB 截断保留尾部（防无限增长；写失败静默不中断）
    // v3.xxx P3 并发安全：appendFileSync 在单进程内全程同步无交错；真正竞态在跨进程（重叠 cron/
    // 常驻实例共用同一 cacheDir）——进程 A「追加→读尾→原子改写」的读改写间隙里，B 刚追加的行会被
    // A 的整文件覆盖冲掉（丢日志）。修复：用 run.log.lock（O_EXCL）把「追加 + 超限截尾」包成互斥
    // 临界区；拿不到锁（竞争/陈旧锁/异常）时 fail-open 只追加不截尾，日志绝不因锁而丢。
    // 日志记录名仅接受**白名单内的基名**：光挡 ../ 与绝对路径不够（C1-028）——任何「同名基名」
    // 都能穿过旧判据，内部调用一旦传 'push.json' 就会把一行文本追加进判重缓存。缓存是整份 JSON
    // 数组，坏文本会被读侧判 corrupt ⇒ 原件改名隔离、缓存重建为空 ⇒ 判重身份全丢、全量重推。
    // 新增日志文件必须显式加进 LOG_FILES（越界即回退 run.log 并点名，不静默丢弃）。
    // C1-006：opts.truncateError=false 关闭「单行 ERROR 截断」启发式——_writeFilterDiagnostics 传的是
    // 整批 NDJSON（lines.join('\n')），按整串首个 " ERROR " 截到 512 字符会把后面的记录连同其 JSON
    // 结构一起切掉，末行留下半条非法 JSON（13 条只落 4~7 行）。批量写入必须逐条整行落盘，截断只在
    // 单条日志自己身上发生。
    _writeRunLog (line, filename = 'run.log', opts = {}) {
      try {
        const isWhitelisted = typeof filename === 'string' && LOG_FILES.has(filename)
        if (!isWhitelisted && typeof filename === 'string') {
          console.error(`拒绝写入非白名单日志文件 ${filename}（仅允许 ${[...LOG_FILES].join(' / ')}），已改回 run.log`)
        }
        const safeFilename = isWhitelisted ? filename : 'run.log'
        const logPath = path.join(this._cacheDir(), safeFilename)
        if (!this._isRegularOrMissing(logPath)) {
          console.error(`拒绝写入非普通运行日志文件 ${logPath}`)
          return
        }
        // v3.396 审查加固：截尾失败（临时文件写不进/rename 失败，多见于磁盘将满）后 60s 内不再追加，
        // 只回显 stdout——否则每次调用都「先追加、再截尾失败」，超限日志会继续长到把盘吃光。
        // v3.405（Sourcery PRRT_kwDOT8kkjs61Mcx6）：退避必须按日志路径分开记。共享一个字段时，
        // 一条日志截尾放弃会让另一条白名单日志的写入也静默跳过 60s（只回显 stdout）。
        const rotateBackoffUntil = this._logRotateBackoffByPath.get(logPath) || 0
        if (rotateBackoffUntil && Date.now() < rotateBackoffUntil) {
          console.log(String(line).replace(/\n$/, ''))
          return
        }
        const lockPath = logPath + '.lock'
        // null 哨兵（与 _updateChannelHealth 同口径）：-1 这类数值哨兵在变异测试里会被 UnaryOperator
        // 改成 +1，release 分支把 1 当锁 fd 去 close，直接关掉 stdout、进程崩成 RuntimeError。
        // close 另加 >2 守卫：stdio 已被外部关闭时 openSync 本就会返回 0/1/2 这样的真 fd。
        let lockFd = null
        let lockToken = null
        try {
        // 跨进程互斥锁：O_EXCL 原子创建，带短退避重试与陈旧锁兜底；崩溃遗留的锁靠「mtime 超龄
        // 且持有进程已退出」抢占（APP-02：写入 pid:starttime 令牌供存活复核与 PID 复用判别）。
        // C1-013：实现与常数统一在 tryLockOnce/acquireLockWithRetry，三处锁共用同一份判据。
          const lock = acquireLockWithRetry(lockPath)
          if (typeof lock.fd === 'number') { lockFd = lock.fd; lockToken = lock.token }
          // v3.403：自然周切档（周一 00:00 CST）。只在持锁时做——两个进程同时封档会把同一份
          // 明文压两遍。首次升级（没有 .week 标记）只记下当前周、不封档，避免把已有日志误判成
          // 上一周；之后跨周时把上一周压成多成员 gz + idx（控制台按页只解一个 1MiB 成员）。
          let archivePending = false
          if (lockFd !== null) {
            const weekKey = LogArchive.weekRange(Date.now()).key
            const marker = LogArchive.readMarker(logPath)
            if (!marker) {
              // R1-1：读侧 O_NONBLOCK 只证明「读不阻塞」，写侧仍是裸 writeFileSync ⇒ 无写者的
              // FIFO 上 open(O_WRONLY) 永久阻塞，整轮照旧挂死。改走非阻塞 + 普通文件校验的写入。
              this._writeWeekMarker(LogArchive.weekMarkerPath(logPath), weekKey)
            } else if (marker !== weekKey) {
              // 跨周：上一周还在明文里。归档没成功前不许截尾（否则整周数据被 KEEP 覆盖掉）。
              archivePending = true
              try {
                const sealed = LogArchive.sealLog(logPath, this._cacheDir(), marker, weekKey)
                if (sealed) {
                  archivePending = false
                  LogArchive.pruneArchives(this._cacheDir(), path.basename(logPath))
                }
              } catch (e) {
                // 失败要留痕（不递归写日志，避免归档故障放大成日志风暴）：archivePending 保持为真，
                // 下一轮重试。_writeRunLog 每写一行都会走到这段，故「同一日志 + 同一周键」的失败
                // 60s 内只告警一次，否则 stderr 会被同一条错误刷屏（F1-2：故障必须可见，但不能变成日志风暴）。
                const now = Date.now()
                // v3.405（Sourcery PRRT_kwDOT8kkjs61McyA）：限频状态必须按「日志路径|周键」分开记
                // （与 log-archive.js 的 warnArchive 同口径）。单个标量槽位时，run.log 与
                // filter-diagnostics.ndjson 交替失败会把槽位来回覆盖，每次写入都重新告警——
                // 两条日志都坏时 60s 限频完全失效，正是要防的 stderr 刷屏。
                const warnKey = logPath + '|' + marker
                const lastWarnAt = this._archiveWarnAtByKey.get(warnKey) || 0
                if (!lastWarnAt || now - lastWarnAt >= 60 * 1000) {
                  if (this._archiveWarnAtByKey.size > 64) {
                    for (const [k, at] of this._archiveWarnAtByKey) if (now - at >= 60 * 1000) this._archiveWarnAtByKey.delete(k)
                  }
                  this._archiveWarnAtByKey.set(warnKey, now)
                  console.warn(`⚠️ 日志归档失败（下一轮重试，本轮禁用截尾）：${path.basename(logPath)} ${(e && e.message) || (e && e.code) || e}`)
                }
              }
            }
          }
          // C043：ERROR 行 errMsg 截断到 512 字符（与日志行口径一致），防止超长异常 message 撑爆日志行
          // C1-006：仅对单行日志启用；批量 NDJSON 显式传 opts.truncateError=false，见方法头注释
          let out = line
          const errSep = opts.truncateError === false ? -1 : line.indexOf(' ERROR ')
          if (errSep >= 0 && line.length > 512) {
            const prefix = line.slice(0, errSep + 7)
            let rest = line.slice(errSep + 7)
            const trailingNl = rest.endsWith('\n')
            if (trailingNl) rest = rest.slice(0, -1)
            out = prefix + Utils.truncateUtf16(rest, 512) + (trailingNl ? '\n' : '')
          }
          // C1-011：fail-open（拿不到锁）分支的**次级上限**。旧实现只在锁内截尾（下方
          // `lockFd !== null` 才是截尾前提），拿不到锁就无限追加：锁文件属主/权限异常（EACCES）
          // 时锁永远拿不到，run.log 无界增长，能占满缓存盘。这里给无锁路径一个硬上限
          // （8×1MiB）：超过后不再写盘、整行回显 stdout（青龙任务日志仍可见，行不丢）。
          // 真正的截尾仍只在锁内做——无锁读改写会冲掉并发追加的行，那条边界不放宽。
          // v3.396 审查加固：日志不得侵占缓存/状态所需空间。余量低于 minFreeBytes 时整行只回显
          // stdout（青龙任务日志仍可见），不追加——fail-open 路径同样受这道闸约束，否则无锁写盘
          // 可能把缓存写不进去，导致已推送消息重复发送（拿不到 _f 标记）。
          const logMinFree = this._diskMinFree(Config)
          if (logMinFree !== null) {
            const disk = Utils.diskSpace(this._cacheDir())
            if (disk && Number.isFinite(disk.freeBytes) && disk.freeBytes < logMinFree) {
              console.log(out.endsWith('\n') ? out.slice(0, -1) : out)
              return
            }
          }
          // v3.396：诊断日志单条已折叠到 ~700 字节，容量阈值同步放大到 20 MiB（截尾保留 10 MiB）。
          // 实测截尾成本：10 MB 30ms / 20 MB 57ms / 40 MB 128ms（读尾部 KEEP + 原子写回），
          // 而截尾每写满 KEEP 才发生一次，摊薄后可忽略；status 侧仍只读尾部 1 MiB（~8ms），
          // 所以放大上限只增加保留时长，不影响响应速度。
          // v3.403：单测用 XBK_LOG_LIMIT_BYTES 注入 20MiB 的桩（否则要造 200MB 夹具）；生产默认 100MiB
          const LIMIT = (() => {
            const v = Number(process.env.XBK_LOG_LIMIT_BYTES)
            return Number.isFinite(v) && v > 0 ? v : 100 * 1024 * 1024
          })()
          // fail-open（拿不到锁）硬上限：旧实现是 8×LIMIT；LIMIT 放大后 8× 会到 160 MiB，
          // 磁盘余量闸只有 50 MiB，改成 4×（80 MiB）仍然远大于正常窗口。
          const FAIL_OPEN_HARD_LIMIT = 4 * LIMIT
          // CodeQL js/file-system-race #138（CWE-367）：追加、取长度、截尾读回必须落在**同一个 fd** 上。
          // 旧实现 `appendFileSync(路径) → statSync(路径) → openSync(路径,'r+')` 是 check-by-path →
          // use-by-path：两次路径解析之间文件可能被换名/替换，截尾读到的就不是刚追加的那个 inode。
          // 'a+' = O_RDWR|O_APPEND|O_CREAT：写入恒追加到 EOF，同时可读（截尾定位与读回复用这一个 fd）。
          const fd = fs.openSync(logPath, 'a+')
          try {
            if (lockFd === null) {
              // FAIL_OPEN_HARD_LIMIT 的判定口径不变，长度改从同一个 fd 取（fstat 不解析路径）。
              let oversized = false
              try { oversized = fs.fstatSync(fd).size > FAIL_OPEN_HARD_LIMIT } catch (e) { oversized = false }
              if (oversized) {
                console.log(out.endsWith('\n') ? out.slice(0, -1) : out)
                return
              }
            }
            // 短写兜底：旧实现 appendFileSync 内部是「循环写到写满」，改成单 fd 后必须自己补循环，
            // 否则 writeSync 的返回值被忽略 ⇒ 落半行、尾部字节静默丢失。判据与 _rewriteLogFrom 同一写法。
            const buf = Buffer.from(out, 'utf8')
            let off = 0
            while (off < buf.length) {
              const w = fs.writeSync(fd, buf, off, buf.length - off)
              if (!(w > 0)) throw new Error('short write')
              off += w
            }
            const st = fs.fstatSync(fd)
            // v3.257：截尾（读改写）仅在有锁时执行——锁失败/超时 fail-open 分支只追加，
            // 与注释口径一致（无锁的读改写会在跨进程竞态下冲掉并发追加的行）。
            // 截尾目标是「保留最新 KEEP=10MiB、从换行处对齐」；文件没超过 KEEP 时无需截尾
            // （XBK_LOG_LIMIT_BYTES 调到 10MiB 以下的测试配置不会把整份日志重写一遍）。
            const KEEP = 10 * 1024 * 1024
            if (lockFd !== null && !archivePending && st.size > LIMIT && st.size > KEEP) {
            // v3.246：只读取并保留尾部，替代全量 readFileSync+重写——避免每次超限都做
            // O(n) 全量读入 + 512KB 重写的读写放大（每次追加超 1MB 反复全读）
            // v3.405（Sourcery PRRT_kwDOT8kkjs61Mcxl）：旧实现只看「尾部 10MiB」窗口，
            // 窗口里没有换行就整轮放弃；一条跨窗口的超长行会让文件长期停在 LIMIT 之上，
            // 60s 退避后每追加一行又重复一次。现在从 size-KEEP 向后找第一个换行，保留其后的
            // 最新内容；窗口里没有换行才回退到窗口之前的最后一个换行（整行保留、流式重写）；
            // 只有整份文件连一个换行都没有（单条巨行）才放弃并告警。
              const cut = this._logTrimCut(fd, st.size, KEEP)
              const trimmedLen = cut >= 0 ? st.size - cut : -1
              if (cut < 0) {
                // 整份文件没有任何换行：无法在不写半行的前提下截断，保留原文件并退避。
                this._logRotateBackoffByPath.set(logPath, Date.now() + 60 * 1000)
                console.warn(`⚠️ 日志截尾放弃（整份文件无换行，原文件保留，暂停追加 60s）：${logPath}`)
              } else if (trimmedLen > KEEP) {
                // 保留段超过 10MiB（最后一个换行在窗口之外）：流式重写，避免把整段读进内存。
                if (this._rewriteLogFrom(logPath, cut)) {
                  this._logRotateBackoffByPath.delete(logPath)
                } else {
                  this._logRotateBackoffByPath.set(logPath, Date.now() + 60 * 1000)
                  console.warn(`⚠️ 日志截尾失败，暂停追加 60s：${logPath}`)
                }
              } else {
                const buf = Buffer.alloc(trimmedLen)
                let got = 0
                while (got < trimmedLen) {
                  const n = fs.readSync(fd, buf, got, trimmedLen - got, cut + got)
                  if (n <= 0) break
                  got += n
                }
                let trimmed = got === trimmedLen ? buf.toString('utf8') : ''
                // v3.178：尾部切片可能切在代理对中间（尾字符为孤立高代理）→ 写回后文件含
                // 非法 UTF-8 序列。起点固定在换行之后，不会出现开头孤立低代理。
                const last = trimmed.charCodeAt(trimmed.length - 1)
                if (last >= 0xD800 && last <= 0xDBFF) trimmed = trimmed.slice(0, -1)
                if (got === trimmedLen && this._writeTextAtomic(logPath, trimmed)) {
                  this._logRotateBackoffByPath.delete(logPath)
                } else {
                  // 截尾失败：文件仍是超限大小，别再继续追加（入口的 60s 退避会接管）
                  this._logRotateBackoffByPath.set(logPath, Date.now() + 60 * 1000)
                  console.warn(`⚠️ 日志截尾失败，暂停追加 60s：${logPath}`)
                }
              }
            }
          } finally {
            fs.closeSync(fd)
          }
        } finally {
          if (lockFd !== null) {
            // C1-020：close 只对真锁 fd（0/1/2 是 stdio）；unlink 交给 releaseLock 按令牌判定——
            // 锁文件若已被别人接管（内容不再是本进程令牌），删掉它就会让第三方与我们同时进临界区。
            releaseLock(lockPath, lockFd, lockToken)
          }
        }
      } catch (e) { /* 日志写失败静默（磁盘只读/权限等，不中断推送） */ }
    },

    _writeFilterDiagnostics (records) {
      if (!Array.isArray(records) || records.length === 0) return
      const cfg = Config.diagnostics && Config.diagnostics.filterLog
      if (!this._enabledFlag(cfg)) return
      const lines = []
      for (const record of records) {
        try { lines.push(JSON.stringify(record)) } catch (e) { /* 单条异常不阻断整轮 */ }
      }
      if (lines.length > 0) this._writeRunLog(lines.join('\n') + '\n', 'filter-diagnostics.ndjson', { truncateError: false })
    },

    _diskWarningAt: 0,
    _logRotateBackoffByPath: new Map(),
    // 归档失败告警的限频状态：键 = 日志路径 + '|' + 周键（每个日志每周各一条 60s 窗口）。
    _archiveWarnAtByKey: new Map(),
    // R2-2：周标记写失败告警的限频状态：键 = 标记路径（每条白名单日志各一条 60s 窗口）。
    _weekMarkerWarnAtByKey: new Map(),
    _alertLastAtByPath: new Map(),
    _reportMemoryStateByPath: new Map(),

    // P3（常驻 worker）：把「一轮运行会写」的进程内可变状态恢复到新进程的初值。
    // 一次性 spawn 每轮都是新进程，这些限频/告警去重状态天然从零开始；常驻进程若不清，
    // 上一轮的告警窗口会压住下一轮（例如低磁盘告警、日志轮转退避、日报内存态）。
    // ⚠️ 只重置**限频/告警**类状态：判重缓存（MessageStore._memoryCache）与 DNS 在飞计数
    // 不在此处——前者是常驻方案要复用的热数据（另有文件签名新鲜度校验），后者的 +1/-1
    // 必须在真实回调里结算，强行清零会把计数减成负数。
    _resetRunState () {
      this._diskWarningAt = 0
      this._logRotateBackoffByPath.clear()
      this._archiveWarnAtByKey.clear()
      this._weekMarkerWarnAtByKey.clear()
      this._alertLastAtByPath.clear()
      this._reportMemoryStateByPath.clear()
      this._lastChannelHealthLockFailure = null
      this._lastChannelHealthLockToken = null
      // 通道恢复令牌序号：进程内单调，跨轮复用不会影响唯一性，但归零与新进程口径一致。
      channelRecoverClaimSeq = 0
      return true
    },

    // 磁盘余量只告警不阻断：statfs 不可用或读取失败时静默跳过。
    // 配置启用开关解析（v3.173 口径，供 _sendAlert/_updateReport 共用，v3.258 提取）：
    // !enabled（数字0/空串）或 'false'/'0' 字符串均关闭；'0' 字符串是 truthy 曾漏；
    // C016：trim + 小写，空格/大小写变体也关闭
    _enabledFlag (cfg) {
    // v3.267：纯空白字符串（' '）此前被误判为启用（trim 后为空串但原值 truthy），与 C016 注释矛盾；统一关闭
    // v3.267（评审建议）：移除原始 truthiness 与规范化条件的重叠——Boolean(en) 兜底原始 falsy（0/false/''/NaN），
    // 规范化 s 兜底空白变体与 'false'/'0' 字符串，各关闭条件仅出现一次
      if (!cfg) return false
      const en = cfg.enabled
      const s = en == null ? '' : String(en).trim().toLowerCase()
      return Boolean(en) && s !== '' && s !== 'false' && s !== '0'
    },

    // v3.258 提取：磁盘阈值解析（行为不变，供测试直接打纯函数）
    // Utils.num 口径：字符串配置（'5000'）有效；非有限/<=0 视为未配置（不告警）
    _diskMinFree (cfg) {
      const minFree = Utils.num(cfg && cfg.storage && cfg.storage.minFreeBytes, 50 * 1024 * 1024)
      return Number.isFinite(minFree) && minFree > 0 ? minFree : null
    },

    // v3.258 提取：模板配置校验（占位符支持列表），返回警告消息数组（行为不变）
    _validateTplConfig () {
      const warns = []
      // 模板校验（v3.80）：非字符串回退默认（pushOne 已有回退，配置层补提示）
      if (typeof Config.template.title !== 'string' || typeof Config.template.content !== 'string') {
        warns.push('⚠️ 配置「template.title/content」应为字符串，已回退默认模板')
      }
      // v3.159：模板占位符有效性检查——{价格}/{商城}/{品牌}/{图片} 已由 tuisong_replace 实际支持
      // v3.538（CB1）：新增 {链接原文}（HTML 属性用的原样绝对 URL），与 xbk_formatter 的 map 键同步
      // v3.539（CB2）：新增 {纯文本内容}（正文纯文本，供复制按钮等 HTML 属性使用），同样与 map 键同步
      const SUPPORTED_TPL_KEYS = ['分类名', '分类ID', '标题', '链接', '链接原文', '日期', '时间', '楼主', '类目', '内容', '价格', '商城', '品牌', '图片', 'Html内容', 'Markdown内容', '纯文本内容']
      for (const tplName of ['title', 'content']) {
        const tpl = Config.template[tplName]
        if (typeof tpl !== 'string') continue
        const used = new Set()
        const tplRe = /\{([^{}]+)\}/g
        let tplM
        while ((tplM = tplRe.exec(tpl))) used.add(tplM[1])
        for (const k of used) {
          if (!SUPPORTED_TPL_KEYS.includes(k)) {
            warns.push(`⚠️ 模板「template.${tplName}」含占位符「{${k}}」——接口真实字段不提供该数据，将输出为空。支持占位符：{${SUPPORTED_TPL_KEYS.join('} {')}}`)
          }
        }
      }
      return warns
    },

    // C1-010：content_html 的**有界前缀**（Markdown 转换的输入窗口）。htmlToMarkdown 会把最多
    // 10 万字符 HTML 全量转成 Markdown（实测 tag 密集样本 42.66ms/条），而产物随后立刻被
    // contentMax（默认 3000）截断——只有 5.71% 会留在推送正文里。转换是顺序变换：前缀的产物
    // 就是全量产物的前缀（差异只可能落在切点尾部），所以只要「前缀正文 ≥ contentMax + 余量」，
    // 被保留的那段与全量转换逐字符相同；不足就退回全量（老路径），不改任何一条消息的内容。
    // 只在 HTML 超过候选窗口时才做这次探针（窗口内本来就是全量转换，多探一次反而更慢）。
    // 模板用到 {Html内容} 时调用方不得走这里——那一路是把 HTML 原样发出（10 万上限），截前缀
    // 会真丢内容。
    // C1-010 返工（评审）：探针必须**清掉 url** 再转换。htmlToMarkdown 在产物尾部追加
    // `\n\n原文链接：[url](url)`（约 2×urlLen+11 字符），默认模板 `{Markdown内容}` 下这段就是
    // 推送正文的一部分；把它算进探针长度等于拿「正文 + 尾巴」去比「正文余量」——正文只有
    // 2907–2997 字符（< contentMax）的样本会凭 ~161 字符的尾巴越过 contentMax+64，于是窗口被
    // 保留，截断后的正文尾部落进被切掉的链接（`…原文链接：[https://`），而 pushOne 的
    // 「原文链接缺失才补链」看到 '原文链接' 已存在便不再补，收件人拿到一条坏链接。清 url 后
    // 探针长度即纯正文长度（_finalizeMd 的 trim 只会让它偏小 ⇒ 方向保守，最坏是多做一次全量）。
    _boundMarkdownHtml (item, contentMax) {
      if (!Formatter || typeof Formatter.htmlToMarkdown !== 'function') return item
      const html = item && typeof item.content_html === 'string' ? item.content_html : ''
      const window = Math.max(4096, Math.floor(contentMax * 3))
      if (html.length <= window) return item
      let probe
      try {
        probe = Formatter.htmlToMarkdown(Object.assign({}, item, { content_html: html.slice(0, window), url: '' }))
      } catch (e) {
        return item // 探针异常：按老路径全量转换（渲染失败由 pushOne 的既有 catch 兜住）
      }
      if (typeof probe !== 'string' || probe.length < contentMax + MD_BOUND_MARGIN) return item
      return Object.assign({}, item, { content_html: html.slice(0, window) })
    },

    _warnLowDisk () {
      const minFree = this._diskMinFree(Config)
      if (minFree === null) return
      const now = Date.now()
      // 同一进程最多每小时提示一次，避免磁盘低时刷屏；限流前置，避免高频写入时每次都无谓同步 statfs 阻塞事件循环。
      if (now - this._diskWarningAt < 3600000) return
      const info = Utils.diskSpace(this._cacheDir())
      // freeBytes 需有限性校验：NaN 时 >=minFree 为 false 会误入告警并在 toFixed 抛 RangeError。
      if (!info || !Number.isFinite(info.freeBytes) || info.freeBytes >= minFree) return
      this._diskWarningAt = now
      const freeMiB = (info.freeBytes / 1024 / 1024).toFixed(1)
      const minMiB = (minFree / 1024 / 1024).toFixed(1)
      console.warn(`⚠️ 缓存所在磁盘余量不足：${freeMiB} MiB（告警阈值 ${minMiB} MiB），写入状态/缓存可能失败`)
    },

    // 接口异常告警（v3.123）：限频 + 静默——不影响主流程；告警也走推送通道（通道挂了就静默，无解）
    // C1-004：限频按**告警类别**各自计时（alertKey）。此前五类告警共用 alert.state 的单一 lastAt，
    // 「截断」这类低危告警发过一次后，同一个 intervalMs 窗口内的「推送全部失败」「接口异常」会被
    // 整段压掉（verify 实测：第二类返回 undefined、实发数仍为 1）——防轰炸保留，但异类不再互相压制。
    // 状态文件向后兼容：顶层 lastAt 仍是「最近一次告警」的时间（status/旧版本读取口径不变），新增
    // classes.<key> 逐类时间戳；只有 lastAt、没有 classes 的旧文件按「未知类」保守沿用（升级后第一个
    // 窗口不放宽）。压制不等于零留痕：各调用点在 run.log 另有自己的行（截断摘要 truncated=、ERROR 推送
    // 全部失败、WARN 缓存读取失败…），由 ALERT-5 用例钉住。
    _sendAlert (errMsg, alertKey = 'alert') {
      try {
      // v3.258：启用判断提取到 _enabledFlag（口径不变，供测试直接打纯函数）
        if (!this._enabledFlag(Config.alert)) return
        const classKey = typeof alertKey === 'string' && alertKey ? alertKey : 'alert'
        const statePath = path.join(this._cacheDir(), 'alert.state')
        const alertMemory = this._alertLastAtByPath.get(statePath)
        let lastAt = alertMemory ? alertMemory.lastAt : 0
        let classes = alertMemory && alertMemory.classes && typeof alertMemory.classes === 'object'
          ? Object.assign({}, alertMemory.classes)
          : null
        // 状态文件被外部删除时，已持久化的旧内存状态不应继续生效；写失败的内存状态仍用于本进程限频。
        if (alertMemory && alertMemory.persisted && !fs.existsSync(statePath)) {
          this._alertLastAtByPath.delete(statePath)
          lastAt = 0
          classes = null
        }
        const stateResult = this._readSafeState(statePath)
        if (stateResult.status === 'ok') {
          try {
            const parsed = JSON.parse(stateResult.text)
            lastAt = Math.max(Number.isFinite(lastAt) ? lastAt : 0, parsed.lastAt || 0)
            if (parsed.classes && typeof parsed.classes === 'object' && !Array.isArray(parsed.classes)) {
              const diskClasses = {}
              for (const k of Object.keys(parsed.classes)) {
                const v = parsed.classes[k]
                if (Number.isFinite(v) && v > 0) diskClasses[k] = v
              }
              // 磁盘值权威（别的进程可能刚写过）；本进程写失败时内存里的更晚时间仍然生效
              classes = Object.assign(diskClasses, classes || {})
            }
          } catch (e) { /* 损坏状态=忽略 */ }
        } else if (stateResult.status !== 'missing') {
        // ioError/unsafe/tooLarge：无法确认真实限频状态。若按"无状态文件"处理会重置
        // lastAt 导致限频失效、重复推送；保守跳过本次告警，下次运行再重试。
          console.error(`告警限频状态读取失败(${stateResult.status})，跳过本次告警以免限频被重置导致重复推送 ${statePath}`)
          return
        }
        // 逐类取限频时间：有 classes 时只认本类（异类互不压制）；旧文件没有 classes 时沿用单一 lastAt。
        // v3.251：校验 lastAt——NaN/Infinity 或未来时间戳会令限频失效或告警永久静默，视为 0 以恢复正常限频
        const classLastAt = classes && Object.keys(classes).length > 0 ? classes[classKey] : lastAt
        lastAt = Number.isFinite(classLastAt) && classLastAt <= Date.now() ? classLastAt : 0
        const intervalMs = Utils.num(Config.alert.intervalMs, 3600000) // v3.167: 非法字符串'abc'曾>0比较false→0不限频轰炸（其他数值配置均num回退）
        const interval = intervalMs > 0 ? intervalMs : 0 // <=0(含-1) = 不限频（每次异常都发）
        if (interval > 0 && Date.now() - lastAt < interval) return // 限频：间隔内不重复轰炸
        const alertText = '⚠️ xbk-push 运行异常'
        const safeReason = Utils.safeErrorText(errMsg, '未知错误')
        // v3.159：段落分隔 \n\n（与主推送/日报口径一致）——wxpusher Markdown 渲染单个 \n 可能挤成一行
        // APP-05：正文里的「时间」也必须是上海口径——同一轮里 run.log 时间戳（上海）与告警正文时间
        // （原为进程本地）会错开 8 小时/一天，CI runner（TZ=UTC）上告警显示的日期比日志早一天。
        // 保持 zh-CN 的人类可读格式不变，只补 timeZone。
        const alertDesp = `接口/推送异常，请检查。\n\n时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}\n\n原因：${safeReason.slice(0, 500)}`
        // v3.156：发送成功才写状态+打印——曾先写 lastAt（发送失败也限频，60s 内挡住重试，信息丢失）
        // v3.157：走 Pusher.send（曾直接 notify.sendNotify——无 10s 超时、无 surrogate 清洗，与主推送不一致）
        // v3.164：返回 promise 供 App.run catch await——曾 fire-and-forget，接口异常时主入口同步 process.exit(1)
        // 杀死未完成的告警 HTTP（cron 直接运行收不到告警，#10）
        // R1（v3.269）：告警本地留痕——发送前先写一行摘要到 run.log（无论成败），
        // 这样告警通道挂掉/退出连败时仍有痕可查；发送失败时下方 catch 再补一行原因。
        // APP-01：版本取入口注入的 PKG_VERSION（曾 require('./package.json')——缺 package.json
        // 的青龙部署下此处抛 MODULE_NOT_FOUND，告警静默失效且连本地留痕都没有）。
        this._writeRunLog(`${this._localStamp()} ALERT [v${PKG_VERSION}] ${alertText.slice(0, 100)} 原因：${safeReason.replace(/[\r\n]+/g, ' ').slice(0, 200)}\n`)
        return Pusher.send(alertText, alertDesp)
          .then(() => {
            const sentAt = Date.now()
            // C1-004：逐类时间戳 + 顶层 lastAt=全类最近一次（旧读者只认 lastAt，语义仍是「最近告警时间」）
            const nextClasses = Object.assign({}, classes || {})
            nextClasses[classKey] = sentAt
            let latest = 0
            for (const k of Object.keys(nextClasses)) {
              if (Number.isFinite(nextClasses[k]) && nextClasses[k] > latest) latest = nextClasses[k]
            }
            const persisted = this._writeState(statePath, { lastAt: latest, classes: nextClasses })
            this._alertLastAtByPath.set(statePath, { lastAt: latest, classes: nextClasses, persisted })
            if (!persisted) {
              this._warnLowDisk()
              console.warn('⚠️ 运行异常告警已发送，但 alert.state 持久化失败；本进程将继续使用内存限频')
            } else {
              console.log('已发送运行异常告警（限频 ' + Math.ceil(interval / 60000) + ' 分钟）')
            }
            return true // 发送成功
          })
          .catch((sendError) => {
          // R1（v3.269）：仅在告警通道失败时本地留痕，避免成功告警被误记为失败。
            const reason = Utils.safeErrorText(sendError || errMsg, safeReason).replace(/[\r\n]+/g, ' ').slice(0, 200)
            // J1（v3.269 审查）：留痕写日志自身也可能抛错（磁盘/权限），必须包住——
            // 否则 handler 自身 reject，_sendAlert 不会返回 false，调用方 await 会中断。
            try {
              this._writeRunLog(`${this._localStamp()} ALERT [v${PKG_VERSION}] ${alertText.slice(0, 100)} 原因：${reason}\n`)
            } catch (logError) { /* 留痕失败静默 */ }
            /* v3.135：告警通道也挂了，静默（防 unhandledRejection）；不写状态→下次可重试 */
            return false // 发送失败（供 _warnMissingRe2 等调用方决定是否撤销标记/重试）
          })
      } catch (e) {
      // F1（v3.269 审查）：同步异常（run.log 写失败 / Pusher.send 同步抛错）时
      // 不能只静默——补写失败原因留痕并返回 false，让调用方能区分
      // “发送失败”(false)与“跳过”(undefined：禁用/限频/状态读取失败)。
        const reason = Utils.safeErrorText(e || errMsg, '未知错误').replace(/[\r\n]+/g, ' ').slice(0, 200)
        try {
          this._writeRunLog(`${this._localStamp()} ALERT [v${PKG_VERSION}] ⚠️ xbk-push 运行异常 原因：${reason}\n`)
        } catch (logError) { /* 留痕失败静默 */ }
        return false
      }
    },

    // 当前日期标记原子写入（J2：临时文件 + rename，避免 writeFileSync 半写留下截断 JSON，
    // 导致 _isRe2WarnMarkerStale 无法解析而永久压制当天提醒）。
    // 调用方必须在 per-date 锁内调用：Windows 上 rename 到已存在目标会失败（EEXIST/EPERM），
    // 此时先删目标再 rename——锁内无并发，删除窗口不构成竞态（Sourcery 第十二轮）。
    _writeRe2WarnMarkerAtomic (statePath, text) {
      const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`
      try {
        fs.writeFileSync(tmp, text, { flag: 'wx' })
        try {
          fs.renameSync(tmp, statePath)
        } catch (renameError) {
        // Windows：目标已存在时 rename 失败，先移除目标再重试；
        // 其他平台 rename 天然覆盖，不会进此分支。
          try { fs.unlinkSync(statePath) } catch (unlinkError) { /* 目标已被删/不存在则忽略 */ }
          fs.renameSync(tmp, statePath)
        }
        return true
      } catch (e) {
        try { fs.unlinkSync(tmp) } catch (ignored) { /* 清理失败临时文件 */ }
        return false
      }
    },

    // 发送完成（成功/跳过）后把标记置 completed：加锁 + 校验仍是自己的 token + 原子写。
    // 放在锁内执行，与创建/回收共用同一 per-date 锁，避免锁外写导致并发交错（Sourcery 第十二轮）。
    _completeRe2WarnMarker (statePath, token) {
      const acquired = this._acquireRe2WarnLock(statePath)
      if (!acquired) return
      try {
        try {
          if (timingSafeEqualStr(fs.readFileSync(statePath, 'utf8'), token, crypto)) {
            const completed = JSON.parse(token)
            completed.status = 'completed'
            this._writeRe2WarnMarkerAtomic(statePath, JSON.stringify(completed))
          }
        } catch (ignore) { /* 读取/解析失败不影响主流程 */ }
      } finally {
        this._releaseRe2WarnLock(statePath, acquired)
      }
    },

    // 发送失败后删除自己的 pending 标记（锁内 + 完整 token 校验，防误删并发进程的标记）。
    _removeRe2WarnMarker (statePath, token) {
      const acquired = this._acquireRe2WarnLock(statePath)
      if (!acquired) return
      try {
        try {
          if (timingSafeEqualStr(fs.readFileSync(statePath, 'utf8'), token, crypto)) fs.unlinkSync(statePath)
        } catch (ignore) { /* 删除失败不影响主流程 */ }
      } finally {
        this._releaseRe2WarnLock(statePath, acquired)
      }
    },

    async _warnMissingRe2 (opts = {}) {
    // Sourcery 第八轮：RE2C 可用时也要顺带清理残留旧标记文件，否则安装 re2 后堆积文件永不清理。
      if (RE2C) {
        this._cleanupStaleRe2WarnMarkers()
        return
      }
      // C1-009：dry-run 也必须**本地**留痕。旧实现由调用方 `if (!dryRun)` 整段跳过，于是预演时
      // 「用户过滤正则一条都没生效」既不打日志也不进 run.log——而 dry-run 恰恰是排障时最常跑的
      // 形态。这里不做任何通知副作用（不写标记、不发告警），只保留 console.warn + run.log 两处
      // 本地痕迹（dry-run 本来就会写 run.log 摘要，不引入新的写盘语义）。
      if (opts.dryRun === true) {
        console.warn(RE2_MISSING_WARNING)
        this._writeRunLog(`${this._localStamp()} WARN ${RE2_MISSING_WARNING}\n`)
        return
      }
      // 跨进程防重（终版）：按天命名的标记文件 + per-date 互斥锁。
      // 锁串行化「读-判-写」标记，杜绝并发创建/回收竞态（CodeRabbit F2/第七轮）；
      // 标记记录 pid + 进程启动时钟（incarnation）+ 状态（pending/completed）：
      // 已完成的标记永不回收，只有 pending（崩溃未完成）才允许回收（CodeRabbit 第八轮）。
      const stamp = this._localStamp().slice(0, 10) // YYYY-MM-DD
      const statePath = path.join(this._cacheDir(), `${RE2_WARN_STATE_FILE}.${stamp}`)
      const token = JSON.stringify({
        warnedAt: Date.now(),
        pid: process.pid,
        start: MessageStore._getTombstoneProcessStart(process.pid) || '', // Linux 启动时钟；非 Linux 为空
        status: 'pending'
      })
      const acquired = this._acquireRe2WarnLock(statePath)
      if (!acquired) return // 拿不到锁（并发竞争/超时）：跳过本次
      let shouldWarn = false
      try {
      // 锁内重读标记：缺失→创建；残留(pending+已退出)→删除重建；活跃/已完成→跳过
        let exists = false
        try { exists = fs.existsSync(statePath) } catch (e) { exists = false }
        if (!exists) {
          shouldWarn = this._writeRe2WarnMarkerAtomic(statePath, token)
        } else {
          if (this._isRe2WarnMarkerStale(statePath)) {
            try {
              fs.unlinkSync(statePath)
              shouldWarn = this._writeRe2WarnMarkerAtomic(statePath, token)
            } catch (e) { shouldWarn = false }
          } else {
            shouldWarn = false // 活跃标记或已完成：今天已处理过
          }
        }
      } finally {
        this._releaseRe2WarnLock(statePath, acquired)
      }
      if (!shouldWarn) return
      // 锁外：清理 7 天前旧文件 + 提醒 + 发送（发送不在锁内，避免长 HTTP 阻塞其他进程拿锁）
      this._cleanupStaleRe2WarnMarkers()
      console.warn(RE2_MISSING_WARNING)
      this._writeRunLog(`${this._localStamp()} WARN ${RE2_MISSING_WARNING}\n`)
      // 发送结果三态：true 成功 / false 失败删标记重试 /
      // undefined 跳过（禁用/限频）——成功与「用户主动关闭告警」都视为当天已处理，标记置 completed
      // （CodeRabbit 第八轮：防止正常进程退出后被误判为残留造成同一天重复提醒）。
      // C1-009：旧实现把 undefined 一律当「已处理」——限频窗口内（intervalMs 默认 1h）或限频状态
      // 读取失败时告警根本没发出去，标记却被置 completed，于是这一天的提醒被永久吞掉（下一轮连
      // run.log 的 WARN 行都不会再写）。现在只有「确实送达」或「用户关掉了告警」才置 completed；
      // 「启用但本轮被跳过」保留 pending，让后续轮次在限频窗口过后重发（本进程内 pending+自身 pid
      // 存活 ⇒ 不会重复提醒，进程退出后下一轮才回收重试）。
      const alertsEnabled = this._enabledFlag(Config.alert)
      const sent = await this._sendAlert(RE2_MISSING_WARNING, 're2-missing')
      if (sent === false) {
      // 发送失败：锁内删除自己的 pending 标记（完整 token 校验），下次运行可重试
        this._removeRe2WarnMarker(statePath, token)
      } else if (sent === true || !alertsEnabled) {
      // 发送成功，或用户明确关闭告警（本地已留痕，不必每轮重试）：锁内把标记置 completed
        this._completeRe2WarnMarker(statePath, token)
      }
      // 其余情况（告警启用但本轮被限频/限频状态不可读）：保留 pending 供下一轮重试。
    },

    // 单个日期标记的跨进程互斥锁（O_EXCL 独占创建 + 短退避 + 陈旧锁抢占）：
    // 把「读-判-写」标记串行化，使同一时刻只有一个进程能创建/回收当天的标记。
    // C1-013：实现与常数统一在 tryLockOnce/acquireLockWithRetry（与 run.log / 通道健康同一份）。
    _acquireRe2WarnLock (statePath) {
      const lockPath = statePath + '.lock'
      const lock = acquireLockWithRetry(lockPath)
      return typeof lock.fd === 'number' ? { lockPath, fd: lock.fd, token: lock.token } : null
    },

    _releaseRe2WarnLock (statePath, acquired) {
      if (!acquired) return
      // C1-020：令牌校验后才删除（同 releaseLock），不按路径无条件 unlink。
      releaseLock(acquired.lockPath, acquired.fd, acquired.token)
    },

    // 清理超过保留期的 re2 标记文件（best-effort；仅删除严格早于 cutoff 的日期）：
    // - re2warn.state.YYYY-MM-DD（正常按天标记）
    // - re2warn.state.YYYY-MM-DD.lock（_acquireRe2WarnLock 的 per-date 锁）
    // - re2warn.state.YYYY-MM-DD.<pid>.<time>.reclaim（F3：崩溃残留的认领临时文件，
    //   进程在 rename 后、删除前退出会遗留；同样按日期兜底清理，避免永久累积）
    // - re2warn.state.YYYY-MM-DD.<pid>.<time>.tmp（_writeRe2WarnMarkerAtomic 崩溃残留：临时文件
    //   已写、rename 前进程退出。命名是 `<statePath>.<pid>.<ts>.tmp`——纯数字段，**没有 hex 段**；
    //   xbk_storage.writeAtomic 的 `<path>.<pid>.<ts>.<hex12>.tmp` 形态在本前缀下只可能属于判重缓存
    //   （`<名字>.json.<pid>.<ts>.<hex12>.tmp`），多出 `.json` 段，不得当作标记残留删除）
    // C1-002：旧判据是「前缀 + 首段是日期」，凡同形名字一律 unlink——自定义 pushUrl 末段恰为
    // re2warn.state.<date> 时，getFileName 得到的合法判重缓存 re2warn.state.<date>.json 与其
    // .json.seen.json 墓碑都落在这个前缀下，会被启动清理静默删除（下轮全量重推、裁剪墓碑失效）。
    // 改为**精确形状白名单**（与 xbk_message_store._isResidualTombstoneLockName 同口径）：只删
    // 本模块自己写出的四种名字，任何含额外点段（`.json`/`.json.seen.json` 等）的名字一律跳过。
    _isRe2WarnCleanupCandidateName (name) {
      if (typeof name !== 'string' || !name.startsWith(RE2_WARN_STATE_FILE + '.')) return false
      const rest = name.slice(RE2_WARN_STATE_FILE.length + 1)
      if (/^\d{4}-\d{2}-\d{2}$/.test(rest)) return true
      if (/^\d{4}-\d{2}-\d{2}\.lock$/.test(rest)) return true
      if (/^\d{4}-\d{2}-\d{2}\.\d+\.\d+\.reclaim$/.test(rest)) return true
      return /^\d{4}-\d{2}-\d{2}\.\d+\.\d+\.tmp$/.test(rest)
    },

    _cleanupStaleRe2WarnMarkers () {
      try {
        const cacheDir = this._cacheDir()
        const prefix = RE2_WARN_STATE_FILE + '.'
        const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) // 保留 7 天
        // APP-05：cutoff 与标记名必须同用上海日界。标记名来自 _localStamp()（已是上海），
        // 而这里原先用进程本地的 getFullYear/getMonth/getDate——修复只统一了标记名，
        // 日界基准被拆成两个：TZ=UTC 时标记名按 09-16 命名、cutoff 按 09-15 计算，保留期判定
        // 随之偏移一天（该删的留着、不该删的先删）。sv-SE 的 YYYY-MM-DD 前缀与标记名同格式，
        // 故直接复用 shanghaiStamp，字符串比较口径不变。
        const cutoffStamp = shanghaiStamp(cutoff).slice(0, 10)
        for (const name of fs.readdirSync(cacheDir)) {
          if (!this._isRe2WarnCleanupCandidateName(name)) continue
          const markerStamp = name.slice(prefix.length, prefix.length + 10) // 白名单已保证这 10 字符是日期段
          try {
            if (markerStamp < cutoffStamp) {
              fs.unlinkSync(path.join(cacheDir, name))
            }
          } catch (ignore) { /* best effort */ }
        }
      } catch (ignore) { /* best effort */ }
    },

    // re2 提醒标记是否属于可回收的崩溃残留（CodeRabbit 第八轮）：
    // - 仅当标记为 pending（未完成发送）且持有进程已退出时才允许回收；
    //   completed（已成功发送/跳过）即使进程退出也永不回收，避免同一天重复提醒。
    // - PID 不存在 → pending 即残留；PID 存活但启动时钟不一致（PID 复用）→ 残留
    // - 无法解析/PID 无效/状态非 pending → 保守保留
    _isRe2WarnMarkerStale (statePath) {
      let content
      try { content = fs.readFileSync(statePath, 'utf8') } catch (e) { return false }
      let parsed
      try { parsed = JSON.parse(content) } catch (e) { return false }
      if (!parsed || parsed.status !== 'pending') return false // completed/未知：不回收
      const pid = Number.isInteger(parsed.pid) ? parsed.pid : 0
      if (pid <= 0) return false
      let alive
      try {
        process.kill(pid, 0)
        alive = true
      } catch (err) {
        alive = err && err.code === 'EPERM' // EPERM=存在但无权限；ESRCH=不存在
      }
      if (!alive) return true // PID 不存在 = 崩溃残留
      // PID 存活时用启动时钟识别 incarnation：标记里的 start 与当前进程实际 start 不一致 = PID 被复用
      const expectedStart = parsed.start
      if (expectedStart && /^[0-9]+$/.test(expectedStart)) {
        const actualStart = MessageStore._getTombstoneProcessStart(pid)
        if (actualStart !== null && actualStart !== expectedStart) return true
      }
      return false
    },

    // v3.258 提取：日报状态归一化（行为不变，供测试直接打纯函数）
    // S2：实现收进 xbk_state_schema（生产写入与控制台读取共用同一份口径），这里只留**薄 wrapper**：
    // 归一化结果与告警条件都来自共享模块，本文件不再有第二份默认值/名单/日期校验。
    _blankReportState () {
      return blankReportState()
    },
    // _safeCounter 是写侧「尽力取值」口径（缺失/非数/负数/布尔/超界 → 0），与 schema 校验的严格
    // 口径（isValidCounter，文件里存了非法值即判损坏）是两件事，不要合并。
    _safeCounter (v) {
      return safeCounter(v)
    },
    // 保留方法名（单测与历史调用点直接打它）——语义等同共享模块的 isValidReportDate。
    _isValidReportDate (value) {
      return isValidReportDate(value)
    },
    _normalizeReportState (raw) {
      // pending 存在但非普通对象（状态文件损坏/结构异常）：不能静默丢弃跨天累计，保留其占位并
      // 大声告警，让下游按 blankState 处理而不崩溃。归一化结果与条件同出 xbk_state_schema。
      if (reportPendingNeedsReset(raw)) {
        console.warn('⚠️ report.state 的 pending 字段格式异常，已重置为空累计（原值被丢弃）')
      }
      return normalizeReportState(raw)
    },

    // 运行日报（v3.125）：跨天时发"昨日日报"，当天累加统计；静默不影响主流程
    _reportToday () {
      const d = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
      return d
    },

    _persistReportState (statePath, state) {
      const normalized = this._normalizeReportState(state)
      // v3.531（O4-2）：report.state 每轮只为把计数器 +1 而整份原子写（含两次 fsync，本机实测
      // 4.6~9.3 ms/轮）。
      // 保留 tmp+rename 的原子提交（进程崩溃不丢），但跳过 fsync：这份状态是「可丢的当天累计」，
      // 整机掉电最多丢最后一次 +1，重启后从最后一次落盘值继续。不要改成 60 秒去抖——那需要跨轮
      // 内存态，而常驻 worker 每轮 _resetRunState 会清 _reportMemoryStateByPath，窗口内会丢计数。
      const ok = this._writeState(statePath, normalized, { durable: false })
      // 状态写失败时保留进程内已知状态；重启后仍会重试并发出低磁盘告警。
      this._reportMemoryStateByPath.set(statePath, { state: normalized, persisted: ok })
      if (!ok) {
        this._warnLowDisk()
        console.warn('⚠️ 日报发送/累计状态持久化失败；本进程将继续使用内存状态')
      }
      return ok
    },

    _loadReportState (statePath) {
      let memoryState = this._reportMemoryStateByPath.get(statePath)
      if (memoryState && memoryState.persisted && !fs.existsSync(statePath)) {
        this._reportMemoryStateByPath.delete(statePath)
        memoryState = null
      }
      if (memoryState) return this._normalizeReportState(memoryState.state)

      const stateResult = this._readSafeState(statePath)
      if (stateResult.status === 'ok') {
        try {
          const raw = JSON.parse(stateResult.text)
          // S2：整份 schema 校验（顶层/date/七项计数/pending 段）与 --status 的读侧口径是同一份实现
          // （xbk_state_schema.validateReportState），错误文案逐字保留供排障定位。
          const checked = validateReportState(raw)
          if (!checked.ok) throw new Error(checked.error)
          return this._normalizeReportState(raw)
        } catch (e) {
          console.error(`日报累计状态损坏，跳过本次日报更新以保留原文件 ${statePath}: ${Utils.safeErrorText(e, '解析失败')}`)
          return null
        }
      }
      if (stateResult.status !== 'missing') {
        console.error(`日报累计状态读取失败(${stateResult.status})，跳过本次日报更新以免累计状态被重置 ${statePath}`)
        return null
      }
      return this._blankReportState()
    },

    _accumulateReport (state, summary) {
      const add = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0 }
      state.runs += 1
      state.total += add(summary.total)
      state.dedup += add(summary.dedup)
      state.filtered += add(summary.filtered)
      state.pushed += add(summary.pushed)
      state.failed += add(summary.failed)
      state.truncated += add(summary.truncated)
    },

    async _sendCrossDayReport (statePath, state, summary, today) {
      const reportText = `📊 xbk-push 日报（${state.date}）`
      const pending = state.pending || this._blankReportState()
      const pendingState = { ...state, pending: { ...pending } }
      this._accumulateReport(pendingState.pending, summary)
      const reportBody = `运行 ${state.runs} 轮 | 推送 ${state.pushed} 条 | 失败 ${state.failed} 条\n\n获取 ${state.total} | 去重 ${state.dedup} | 过滤 ${state.filtered}${state.truncated ? ` | 待推送 ${state.truncated}` : ''}${pendingState.pending.runs || pendingState.pending.total || pendingState.pending.dedup || pendingState.pending.filtered || pendingState.pending.pushed || pendingState.pending.failed || pendingState.pending.truncated ? `\n\n今日待结转：运行 ${pendingState.pending.runs} 轮 | 推送 ${pendingState.pending.pushed} 条 | 失败 ${pendingState.pending.failed} 条\n获取 ${pendingState.pending.total} | 去重 ${pendingState.pending.dedup} | 过滤 ${pendingState.pending.filtered}${pendingState.pending.truncated ? ` | 待推送 ${pendingState.pending.truncated}` : ''}` : ''}`
      const pendingSaved = this._persistReportState(statePath, pendingState)
      if (!pendingSaved) console.warn('⚠️ 日报待发送状态未持久化，继续发送但失败时将保留旧状态')
      try {
      // 单次青龙入口会在 App.run 返回后退出，必须等待日报发送完成。
        await Pusher.send(reportText, reportBody)
        const nextState = Object.assign({ date: today }, pickReportCounters(pendingState.pending))
        const nextSaved = this._persistReportState(statePath, nextState)
        if (nextSaved) console.log('已发送昨日运行日报')
        else console.warn('⚠️ 昨日日报已发送，但最终状态未持久化，重启后可能重复发送')
      } catch (e) {
      // 失败保留旧日期和 pending，下一次运行继续重试；记录脱敏后的摘要便于排查。
        console.error('发送昨日运行日报失败:', Utils.safeErrorText(e, '未知错误'))
      }
    },

    // 运行日报更新：跨天日报发送完成后才返回，失败不影响主推送结果。
    async _updateReport (summary) {
      try {
        if (!this._enabledFlag(Config.report)) return
        const statePath = path.join(this._cacheDir(), 'report.state')
        const state = this._loadReportState(statePath)
        if (!state) return
        const today = this._reportToday()
        if (state.date && state.date !== today) {
          const reportKeys = REPORT_COUNTERS
          const hasCounters = value => Boolean(value && reportKeys.some(k => value[k] > 0))
          if (hasCounters(state) || hasCounters(state.pending)) {
            await this._sendCrossDayReport(statePath, state, summary, today)
            return
          }
          const pending = state.pending
          const nextState = Object.assign({ date: today }, pickReportCounters(pending))
          this._accumulateReport(nextState, summary)
          this._persistReportState(statePath, nextState)
          return
        }
        if (!state.date) state.date = today
        this._accumulateReport(state, summary)
        this._persistReportState(statePath, state)
      } catch (e) {
      // APP2-06：「不影响主流程」不等于隐身——整体异常留一行 WARN 到 run.log，便于回溯日报长期不再累计。
        try { this._writeRunLog(`${this._localStamp()} WARN 日报更新异常: ${Utils.safeErrorText(e, '未知错误').replace(/[\r\n]+/g, ' ')}\n`) } catch (logError) { /* 留痕失败静默 */ }
      }
    },

    /** 通道健康状态锁：O_EXCL 独占创建，陈旧判定与 run.log / RE2 锁同口径——mtime 超龄且持有
     *  进程已确认退出（含损坏/无主锁）才回收，进程仍存活（如被暂停 >10s）绝不抢占（APP-02；锁内
     *  写入 pid:starttime 令牌供存活复核与 PID 复用判别）。返回 lockFd，-1 表示本轮未取得；失败原因
     *  写进 this._lastChannelHealthLockFailure = { reason, code, message }，供调用点按 errno 分流日志
     *  （C1-008：只有 EEXIST 且持有进程存活才是「另一轮在更新」；EACCES/ENOSPC/EROFS/EMFILE 等
     *  open 失败、unlink 失败、二次 open 失败都是真实故障，此前全折叠成 -1 被谎报成并发）。 */
    _tryAcquireChannelHealthLock (lockPath) {
      this._lastChannelHealthLockFailure = null
      // C1-020：令牌与本轮 fd 成对保存——释放时用它证明锁仍是自己的（见 releaseLock）。
      this._lastChannelHealthLockToken = null
      // C1-013：单次尝试（观测性写入不为拿锁阻塞事件循环），与 run.log / RE2 标记共用同一份
      // tryLockOnce；失败原因按 reason 分流，供调用点区分「另一轮在更新」与真实故障（C1-008）。
      const attempt = tryLockOnce(lockPath)
      if (typeof attempt.fd === 'number') {
        this._lastChannelHealthLockToken = attempt.token
        return attempt.fd
      }
      this._lastChannelHealthLockFailure = {
        reason: attempt.reason,
        code: (attempt.error && attempt.error.code) || '',
        message: (attempt.error && attempt.error.message) || ''
      }
      return -1
    },

    _releaseChannelHealthLock (lockPath, lockFd) {
      // 未取到锁（null / -1）时整段跳过。
      if (typeof lockFd !== 'number' || lockFd < 0) return
      // C1-020：close 只接受 >2（0/1/2 是 stdio，见 _writeRunLog 同口径注释）；unlink 由
      // releaseLock 按令牌判定——锁若已被接管，按路径删除会让第三方与本轮同时进临界区。
      releaseLock(lockPath, lockFd, this._lastChannelHealthLockToken)
    },

    /** FX3：生成一次恢复告警发送尝试的唯一认领令牌（pid+时刻+序号+随机，跨进程/跨轮次不撞）。
     *  与 recoverAlertClaimAt 一起在健康状态锁内落盘，构成「本次尝试已认领这次恢复」的证据。
     *  熵源选择：令牌只需要**唯一性**、不需要不可预测性（它不是凭据），故 crypto 可用时取
     *  randomBytes；不可用时（crypto 是注入依赖，测试/异常环境可能为 null）回退用单调高分辨的
     *  hrtime 而不是任何弱随机数——既保证唯一性，也不引入「弱随机数」这一静态告警形态。 */
    _newChannelRecoverClaim () {
      channelRecoverClaimSeq = (channelRecoverClaimSeq + 1) % 0xffffff
      const rand = crypto && typeof crypto.randomBytes === 'function'
        ? crypto.randomBytes(6).toString('hex')
        : process.hrtime.bigint().toString(16)
      return `${process.pid}-${Date.now()}-${channelRecoverClaimSeq}-${rand}`
    },

    /** FX3：认领是否仍在租约内。缺字段/类型异常一律视为「已失效」——宁可重发一次，也不因
     *  状态损坏让恢复通知永久卡住（与 APP-02 锁的「无主锁可回收」同向）。 */
    _isChannelRecoverClaimAlive (entry, now) {
      if (!entry || typeof entry !== 'object') return false
      const claim = entry.recoverAlertClaim
      if (typeof claim !== 'string' || !claim) return false
      const claimedAt = this._safeCounter(entry.recoverAlertClaimAt)
      return claimedAt > 0 && now - claimedAt < CHANNEL_RECOVER_CLAIM_LEASE_MS
    },

    /** 恢复告警确认送达后清零该通道健康状态（重新加锁读改写；APP2-02）。加锁失败或状态不可读时
     *  保持 pending 不动，下一轮仍会重发恢复告警。
     *  FX3：仅当认领仍属于本次尝试（claim 匹配）才允许清零——迟到的成功不得清掉后继尝试已
     *  重新认领的 pending，否则后继发送失败时该恢复通知会被永久吞掉。 */
    _clearChannelRecoverPending (statePath, channel, claim) {
      const lockPath = statePath + '.lock'
      const lockFd = this._tryAcquireChannelHealthLock(lockPath)
      if (lockFd < 0) return
      try {
        const stateResult = this._readSafeState(statePath)
        if (stateResult.status !== 'ok') return
        let state
        try { state = JSON.parse(stateResult.text) } catch (e) { return }
        if (!state || typeof state !== 'object' || Array.isArray(state)) return
        const entry = state[channel]
        if (!entry || typeof entry !== 'object' || entry.recoverAlertPending !== true) return
        if (typeof claim === 'string' && claim && entry.recoverAlertClaim !== claim) return
        state[channel] = { consecutiveFailures: 0, lastFailureAt: 0, lastAlertAt: 0, lastRecoveredAt: Date.now() }
        this._writeState(statePath, state)
      } catch (e) { /* 清零失败：保留 pending，下一轮重发 */ } finally {
        this._releaseChannelHealthLock(lockPath, lockFd)
      }
    },

    /** FX3：发送失败时在锁内释放本次认领（保留 pending 与失败计数）——下一轮无需等租约到期即可
     *  重发，守住 APP2-02「不丢」。认领已被后继尝试接管（令牌不匹配）时不动作。 */
    _releaseChannelRecoverClaim (statePath, channel, claim) {
      const lockPath = statePath + '.lock'
      const lockFd = this._tryAcquireChannelHealthLock(lockPath)
      if (lockFd < 0) return
      try {
        const stateResult = this._readSafeState(statePath)
        if (stateResult.status !== 'ok') return
        let state
        try { state = JSON.parse(stateResult.text) } catch (e) { return }
        if (!state || typeof state !== 'object' || Array.isArray(state)) return
        const entry = state[channel]
        if (!entry || typeof entry !== 'object' || entry.recoverAlertPending !== true) return
        if (entry.recoverAlertClaim !== claim) return
        state[channel] = {
          consecutiveFailures: this._safeCounter(entry.consecutiveFailures),
          lastFailureAt: this._safeCounter(entry.lastFailureAt),
          lastAlertAt: this._safeCounter(entry.lastAlertAt),
          lastRecoveredAt: this._safeCounter(entry.lastRecoveredAt),
          recoverAlertPending: true
        }
        this._writeState(statePath, state)
      } catch (e) { /* 释放失败：租约到期后由后续轮次接管，仍不会永久卡死 */ } finally {
        this._releaseChannelHealthLock(lockPath, lockFd)
      }
    },

    async _updateChannelHealth (outcome) {
      // null 哨兵：避免 UnaryOperator 把 -1 改成 +1 后，早退路径在 finally 里 close(1)。
      let lockFd = null
      let lockPath = ''
      let statePath = ''
      const pendingAlerts = []
      try {
        if (!this._enabledFlag(Config.channelHealth)) return
        statePath = path.join(this._cacheDir(), 'channel-health.state')
        lockPath = statePath + '.lock'
        lockFd = this._tryAcquireChannelHealthLock(lockPath)
        if (lockFd < 0) {
          const lockFailure = this._lastChannelHealthLockFailure || { reason: 'open', code: '', message: '' }
          if (lockFailure.reason === 'busy') {
          // 单实例仍可能因手工重复启动/重叠 cron 短暂重入；宁可本轮跳过健康观测，也不能覆盖另一轮状态。
            console.warn(`通道健康状态正由另一轮更新，跳过本轮健康更新 ${statePath}`)
          } else {
          // C1-008：非 EEXIST、unlink 失败、二次 open 失败此前全折叠成 -1 并被一律说成「另一轮更新」，
          // 排障会被引向完全错误的方向（0555 目录下 open 直接 EACCES，根本没有锁文件）。按 errno 透出。
            const code = lockFailure.code || '未知错误'
            console.error(`通道健康状态锁获取失败（${lockFailure.reason}/${code}${lockFailure.message ? ': ' + lockFailure.message : ''}），跳过本轮健康更新 ${statePath}`)
          }
          return
        }
        const stateResult = this._readSafeState(statePath)
        if (stateResult.status !== 'ok' && stateResult.status !== 'missing') {
          console.error(`通道健康状态读取失败(${stateResult.status})，跳过本轮健康更新 ${statePath}`)
          return
        }
        let state = {}
        if (stateResult.status === 'ok') {
          try {
            state = JSON.parse(stateResult.text)
            if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('状态顶层必须是对象')
            // S2：整表校验口径与 --status 同源（xbk_state_schema.validateChannelHealth：空表 ok /
            // 至少一条合格 ok / 有记录但全坏 invalid）。旧实现只判顶层类型，一张全是坏记录的表会被
            // 当成可用状态继续叠加，而 --status 同一时刻把它显示成「不可读（invalid）」——同一份文件
            // 两处结论相反。全坏表按**读失败**处理：与紧邻的「JSON 损坏」分支同方向 fail-closed——
            // 留一行 error、跳过本轮、原文件逐字节保留。不得改成「按空表重建后覆盖写盘」：整表丢弃会
            // 连其它通道的记录与 recoverAlertPending/recoverAlertClaim 一起抹掉（恢复告警认领字段须
            // 原样保留），也与 SYSTEM_CONTRACT「读失败时写侧 fail-closed，不得以空状态覆盖」相抵。
            if (!validateChannelHealth(state)) {
              console.error(`通道健康状态校验失败（有记录但均不合格），跳过本轮健康更新以保留原文件 ${statePath}`)
              return
            }
          } catch (e) {
            console.error(`通道健康状态损坏，跳过本轮健康更新以保留原文件 ${statePath}`)
            return
          }
        }
        const succeeded = new Set(Array.isArray(outcome && outcome.successfulChannels) ? outcome.successfulChannels.filter(x => typeof x === 'string' && x) : [])
        // C1-025：外层是「失败对象数组」，与下面按通道累计的「连续失败次数」是两种东西。
        // 旧实现两处都叫 failures（相隔十余行），内层把外层遮住——读代码时极易把数组当计数用；
        // 现分别命名为 failureList（数组）与 failCount（次数）。
        const failureList = Array.isArray(outcome && outcome.failures) ? outcome.failures : []
        const failed = new Map()
        for (const failure of failureList) {
          const channel = failure && typeof failure.channel === 'string' ? failure.channel : ''
          if (channel) failed.set(channel, summarizeError(failure))
        }
        const threshold = Math.max(1, Math.floor(Utils.num(Config.channelHealth.consecutiveFailures, 3)))
        const interval = Math.max(0, Utils.num(Config.channelHealth.intervalMs, 3600000))
        const now = Date.now()
        const alerts = []
        // C1-007：**先按失败计，再按成功恢复**。旧实现先跑成功分支、再在失败分支里
        // `if (succeeded.has(channel)) continue` 短路——同一轮里「推 1 条成功 + 1 条失败」的通道
        // 只走成功分支被清零，间歇失败永远攒不满阈值，这类「半可用」通道既不告警也不进健康台账。
        // 现在成功只在本轮**零失败**时才算恢复；本轮有失败就计数 +1（成功不覆盖失败）。
        for (const [channel, failure] of failed) {
          const entry = state[channel] && typeof state[channel] === 'object' ? state[channel] : {}
          const count = this._safeCounter(entry.consecutiveFailures) + 1
          const lastAlertAt = this._safeCounter(entry.lastAlertAt)
          // APP2-01：限频按「告警尝试」计时——告警通道本身不可用时发送必然失败，若只在发送成功后
          // 回填 lastAlertAt，intervalMs（默认 1h）限频完全失效，每轮都重发。故在排入告警时即落盘。
          const alertDue = count >= threshold && (!interval || now - lastAlertAt >= interval)
          const next = { consecutiveFailures: count, lastFailureAt: now, lastAlertAt: alertDue ? now : lastAlertAt }
          // APP2-02：失败不得抹掉**已认领**的恢复通知——否则「恢复告警还没送出就遇到一次失败」
          // 会把 pending/claim 一起丢掉，之后再也不会有恢复通知（不丢契约）。原样保留待下一次
          // 零失败的轮次由成功分支处理。
          if (entry.recoverAlertPending === true) {
            next.recoverAlertPending = true
            next.recoverAlertClaim = entry.recoverAlertClaim
            next.recoverAlertClaimAt = this._safeCounter(entry.recoverAlertClaimAt)
            next.lastRecoveredAt = this._safeCounter(entry.lastRecoveredAt)
          }
          state[channel] = next
          if (alertDue) alerts.push({ type: 'failed', channel, count, failure })
        }
        for (const channel of succeeded) {
          // 本轮也失败过 ⇒ 已按失败计数（见上），不得再按「恢复」清零。
          if (failed.has(channel)) continue
          const entry = state[channel] && typeof state[channel] === 'object' ? state[channel] : {}
          const failCount = this._safeCounter(entry.consecutiveFailures)
          const recoverPending = entry.recoverAlertPending === true
          if (recoverPending && this._isChannelRecoverClaimAlive(entry, now)) {
            // FX3：另一轮已认领这次恢复告警且租约未过期（它的发送还在飞）——本轮不得重复入队，
            // 且必须原样保留认领字段，否则后继轮次会当成「无主认领」重复发送。
            state[channel] = {
              consecutiveFailures: failCount,
              lastFailureAt: this._safeCounter(entry.lastFailureAt),
              lastAlertAt: this._safeCounter(entry.lastAlertAt),
              lastRecoveredAt: this._safeCounter(entry.lastRecoveredAt),
              recoverAlertPending: true,
              recoverAlertClaim: entry.recoverAlertClaim,
              recoverAlertClaimAt: this._safeCounter(entry.recoverAlertClaimAt)
            }
          } else if (failCount >= threshold || recoverPending) {
            // APP2-02：恢复告警只能在「确认送达」后清零计数——此处先保留失败计数与
            // recoverAlertPending（发送成功后再于告警循环里清零落盘）。原实现发送前即清零点外写盘，
            // 恢复通知一旦发送失败就永久丢失（后续轮次因计数已清零不再触发恢复告警）。
            // FX3：入队的同时在锁内原子认领（令牌+租约），堵住「保持 pending → 释放锁 → 锁外发送」
            // 期间第二个重叠运行看到同一 pending 而各发一条的重复通知竞态；陈旧认领超租约后可接管。
            state[channel] = {
              consecutiveFailures: failCount,
              lastFailureAt: this._safeCounter(entry.lastFailureAt),
              lastAlertAt: this._safeCounter(entry.lastAlertAt),
              lastRecoveredAt: now,
              recoverAlertPending: true,
              recoverAlertClaim: this._newChannelRecoverClaim(),
              recoverAlertClaimAt: now
            }
            alerts.push({ type: 'recovered', channel, claim: state[channel].recoverAlertClaim })
          } else {
            state[channel] = { consecutiveFailures: 0, lastFailureAt: 0, lastAlertAt: 0, lastRecoveredAt: now }
          }
        }
        if (!this._writeStateIfChanged(statePath, state, stateResult.status === 'ok' ? stateResult.text : null)) return
        for (const alert of alerts) pendingAlerts.push(alert)
      } catch (e) {
      // APP2-06：「仅作观测」不等于隐身——整体异常留一行 WARN，避免通道健康状态永久不更新却一切「正常」。
        try { this._writeRunLog(`${this._localStamp()} WARN 通道健康更新异常: ${Utils.safeErrorText(e, '未知错误').replace(/[\r\n]+/g, ' ')}\n`) } catch (logError) { /* 留痕失败静默 */ }
      } finally {
        this._releaseChannelHealthLock(lockPath, lockFd)
      }
      // APP-02：告警发送（网络 await，可能长阻塞）必须在跨进程锁之外——否则发送期间其他轮次
      // 全部被锁挡在门外并跳过本轮健康更新（原实现把 await Pusher.send 放在持锁临界区内）。
      for (const alert of pendingAlerts) {
        try {
          const text = alert.type === 'recovered' ? '✅ xbk-push 通道恢复' : '⚠️ xbk-push 通道异常'
          const desp = alert.type === 'recovered'
            ? `通道：${alert.channel}\n\n已恢复正常推送。`
            : `通道：${alert.channel}\n\n连续失败：${alert.count} 次\n\n原因：${Utils.safeErrorText(alert.failure && alert.failure.message, '未知错误').slice(0, 300)}`
          await Pusher.send(text, desp)
          // APP2-01：失败告警的 lastAlertAt 已在排入告警时落盘（按尝试计时），此处不再回填，
          // 避免发送成功与否改变限频口径。
          // APP2-02：恢复通知确认送达后才清零计数并落盘；发送失败走 catch，保留 pending 供下轮重发。
          if (alert.type === 'recovered') this._clearChannelRecoverPending(statePath, alert.channel, alert.claim)
        } catch (e) {
          // 健康告警失败不得影响主推送、缓存或下一次重试。
          // C1-022：发送失败此前完全无痕——既不写 run.log 也不打印，于是「通道连续失败」与「连告警都发不出去」
          // 在日志上长得一样，排障只能靠猜。两处都留（stdout 供青龙任务日志，run.log 供事后回溯）。
          const reason = Utils.safeErrorText(e, '未知错误').replace(/[\r\n]+/g, ' ').slice(0, 200)
          const alertLabel = alert.type === 'recovered' ? '恢复' : '异常'
          const failureText = `通道健康${alertLabel}告警发送失败（${alert.channel}）：${reason}`
          console.warn(`⚠️ ${failureText}`)
          try { this._writeRunLog(`${this._localStamp()} WARN ${failureText}\n`) } catch (logError) { /* 留痕失败静默 */ }
          // FX3：恢复通知发送失败须释放本次认领（保留 pending），否则下一轮会被自己的租约挡到
          // 租约到期才重发——APP2-02「不丢」的即时重试语义会被破坏。
          if (alert.type === 'recovered') this._releaseChannelRecoverClaim(statePath, alert.channel, alert.claim)
        }
      }
    },

    // C1-018 阶段边界：③b「规则变更 ⇒ 失效过滤写入缓存」独立成方法，run() 里以单条调用表达
    // 「必须在读取缓存做判重之前」。这三条阶段间顺序不变式（_f 清理先于读缓存、toCache 晚于
    // pushedKeys、通道健康更新晚于 saveBatch）此前只写在注释里，挪行没有任何测试会红。
    // 覆盖文件损坏（active.degraded）时**整段跳过**：降级不能放宽规则，也就不能触发「之前被过滤的
    // 条目重新评估」，否则一次文件损坏就会补推一堆历史条目。
    _invalidateFilteredCache ({ active, cacheName, filterHash, dryRun }) {
      // C1-021：dry-run 是**诊断**形态，不得改写任何影响后续运行的判重/过滤状态（缓存里的 _f、
      // 判重缓存本身、filter.hash；run.log、过滤诊断、生效快照等留痕文件仍照写）。旧实现照常清 _f、
      // 写回缓存并推进 filter.hash —— 跑一次 --dry-run 就把「规则变更」这个一次性事件消费掉：缓存里的 _f
      // 已被清（这些条目原本要靠它重新评估），hash 也已对齐，之后真跑不再重评、不再补推。这里整体
      // 跳过。代价如实登记：dry-run 的预览不再含「因规则变更才被清 _f」的条目，会比真跑少报几条 ——
      // 诊断只读语义优先，宁可少报也不改缓存/hash。
      if (dryRun === true || !active || active.degraded) return
      const hashPath = path.join(this._cacheDir(), 'filter.hash')
      let lastFile = ''
      let lastHash = ''
      let filterStateReady = true
      const hashResult = this._readSafeState(hashPath)
      if (hashResult.status === 'ok') {
      // v3.262 P2：filter.hash 记录「上次清理的缓存文件名 + 规则哈希」两行。
      // 切 pushUrl 后旧缓存文件的 _f 条目也能被重新评估——此前全局 hash 被别的源
      // 推进后，旧文件 _f 永久失效（改宽规则静默漏推）。兼容旧格式（单行纯 hash）：
      // 文件名段视为与当前不符，触发一次安全重评（宁可多推）。
        const parts = (hashResult.text || '').trim().split('\n')
        lastFile = (parts[0] || '').trim()
        lastHash = (parts[1] || '').trim()
      } else if (hashResult.status !== 'missing') {
      // ioError/unsafe/tooLarge：读不到已存 hash。若当"无 hash"处理会静默跳过规则
      // 变更检测且立即覆写 hash；保守视为未就绪，本次不检测也不推进 hash，下次重试。
        console.error(`过滤规则 hash 读取失败(${hashResult.status})，跳过本次规则变更检测 ${hashPath}`)
        filterStateReady = false
      }
      // 规则哈希变化（正常失效）或「上次清理的文件 ≠ 当前缓存文件」（切源后回到本文件也重评）
      const hashKnown = hashResult.status === 'ok' && lastFile !== '' && lastHash !== ''
      if (!hashKnown || lastHash !== filterHash || lastFile !== cacheName) {
        const fp = MessageStore.getFilePath(cacheName)
        const msgs = MessageStore.readMessages(fp)
        const kept = msgs.filter(m => !(m && typeof m === 'object' && m._f === true))
        if (kept.length !== msgs.length) {
          filterStateReady = MessageStore.saveMessages(fp, kept)
          if (filterStateReady) {
            console.warn(`⚠️ 检测到过滤规则/只看它变更或缓存文件切换（${(lastHash || lastFile || '?').slice(0, 8)} → ${filterHash.slice(0, 8)}），已清除 ${msgs.length - kept.length} 条「过滤写入」缓存——之前被过滤的条目将重新评估（改宽后即重新推送）`)
          } else {
            console.warn('⚠️ 过滤缓存失效写入失败，本次不更新 filter.hash，下次运行将继续重试规则变更处理')
          }
        }
      }
      // 只有过滤缓存清理成功后才推进 hash；否则下次运行必须继续重试，避免旧 _f 永久失效。
      // P2（审查 2026-08-15）：缓存读失败时 readMessages 返回 [] 且置 _readFailed，kept.length===msgs.length
      // （0===0）不会进清理分支，filterStateReady 保持 true 曾导致 hash 照常覆写——缓存修复后规则变更
      // 检测永不再次触发（改宽过滤规则后旧条目永远不再重新评估/推送）。与 hash 读失败同口径：不推进，下轮重试。
      if (filterStateReady && !MessageStore._readFailed[MessageStore.getFilePath(cacheName)]) {
      // C1-016：写入结果此前被丢弃——hash 没落盘就等于本轮没记录「已生效规则」，下一轮会
      // 重新走规则变更检测（清 _f 后重复推送的风险方向是「多推」，不是漏推），但运维看不到
      // 「规则改了却没生效记录」。这里接住失败并留痕，语义不变（不会因失败改判本轮推送）。
      // O1：内容没变就不写盘——这 31 B 的原子重写要建临时文件 + 写 + fsync(fd) + rename + 目录
      // fsync（实测 7.39 ms/轮），而内容在两次规则变更之间恒定（线上 inode 每 5.3 s 变一次）。
      // 判据是「磁盘现有内容读起来就是本轮要写的那两行」：逐字比较，只额外容忍末尾恰好多一个换行
      // （读侧是 trim().split('\n')，对它和少一个换行等价，为它重写一次没有意义）；其余任何差异
      // （多一行、多空格、别的 hash）都照旧写。读不到旧内容（missing/ioError/unsafe/tooLarge）时
      // 一律照旧写，绝不因为「比不出来」而跳过。
        const nextHashText = `${cacheName}\n${filterHash}`
        const currentHashText = hashResult.status === 'ok' && typeof hashResult.text === 'string' ? hashResult.text : null
        const hashAlreadyCurrent = currentHashText === nextHashText || currentHashText === nextHashText + '\n'
        if (!hashAlreadyCurrent && !this._writeTextAtomic(hashPath, nextHashText)) {
          console.warn(`⚠️ 过滤规则 hash 写入失败（${hashPath}），本轮不记录已生效规则；下次运行会重新检测规则变更并重试`)
          this._writeRunLog(`${this._localStamp()} WARN 过滤规则 hash 写入失败：${hashPath}（下次运行重新检测并重试）\n`)
        }
      }
    },

    /** 锁文件路径的**唯一**真源（R1 返工 #4）：缓存目录 realpath 规范化后再拼 `run.lock`。
     *  为什么必须规范化：锁的互斥承诺建立在「同一物理目录 ⇒ 同一把锁」上，而配置里给的是字符串——
     *  同一目录经符号链接/不同拼写访问时，按原字符串拼会得到两条不同的路径，两个进程各建一把锁，
     *  互斥静默失效。realpath 失败（ENOENT/EACCES/ELOOP…）是**真实 IO 故障**，如实抛出：
     *  静默退回原路径等于在最需要互斥的故障态里把承诺降级成「看起来有锁」。 */
    _runLockPath () {
      const real = typeof nodeFs.realpathSync.native === 'function'
        ? nodeFs.realpathSync.native(this._cacheDir())
        : nodeFs.realpathSync(this._cacheDir())
      return path.join(real, RUN_LOCK_FILE)
    },

    /** run 级单飞锁：获取。成功 `{ ok:true, token }`；有人正在跑 `{ ok:false, busy:true, holder }`；
     *  **真实文件系统错误（EACCES/EROFS/ENOSPC/ENOTDIR…）直接抛**——那是故障，不是 busy
     *  （R1 设计约束 7：不能把权限/磁盘问题伪装成「已有运行」静默跳过）。
     *  **内容不可判定也抛**（A1/A2）：`failureKind='permanent'` + `failureReason` 为
     *  `RUN_LOCK_UNREADABLE`（主锁）/ `RUN_LOCK_SENTINEL_UNREADABLE`（接管哨兵），并自带 `lockPath`
     *  与处置指令——这类状态只能人工删文件，静默跳过就是永久零推送。
     *  `sentinelReleaseFailed: true` = 接管时哨兵没删掉（R1-r5 #1）：主锁仍归本轮，但
     *  `run.lock.takeover` 以本进程 pid 留在盘上，事实必须交给入口（见 _takeoverStaleRunLock）。 */
    _acquireRunLock () {
      // 锁目录 = 运行时缓存目录（与 run.log/判重缓存同源）。首轮部署目录可能还不存在，而
      // MessageStore.init() 要到 run 主体里才建 ⇒ 锁必须先保证目录在。recursive:true 对已存在
      // 目录是 no-op；不做 existsSync 预检（那才是 check-then-use）。
      // 一律用本模块的 node:fs：注入的 fs 只是业务侧的能力子集（R1 返工 #7）。
      const dir = this._cacheDir()
      nodeFs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const lockPath = this._runLockPath()
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = runLockToken()
        const frame = runLockFrame(token)
        try {
          createRunLockFile(lockPath, frame)
          return { ok: true, token }
        } catch (e) {
          // 只有「名字已被占」才是竞争；其余（EACCES/EROFS/ENOSPC…）原样抛给入口。
          if (!e || e.code !== 'EEXIST') throw e
        }
        const judged = readRunLockState(lockPath)
        // 锁在两次尝试之间被释放：重试一次独占创建（不判陈旧、不接管）。
        if (judged.state === 'missing') continue
        // A1（C-009）：**内容不可判定 ≠ 有人正在跑**。旧实现把两者都折叠成 busy ⇒ 入口打印
        // 「已有运行在跑（pid=未知）」并 exit 0，常驻把它当正常轮 ⇒ 永久静默零推送。这里必须响亮
        // 失败（permanent + RUN_LOCK_UNREADABLE），把「删哪个文件」直接写进错误消息。真正的 busy 不变。
        if (judged.corrupted) throw runLockUnreadableError(lockPath, judged.reason || 'frame_invalid')
        // 持有者活着：busy。**不按时间抢**。
        if (judged.state !== 'stale') return { ok: false, busy: true, holder: judged.holder || null }
        const taken = this._takeoverStaleRunLock(lockPath, frame, token)
        // A2（C-040）：接管哨兵内容不可判定同样响亮失败——它不是「另一轮在跑」，删 run.lock 也不解决。
        if (taken.sentinelUnreadable) {
          throw runLockSentinelUnreadableError(taken.sentinelPath || (lockPath + RUN_LOCK_TAKEOVER_SUFFIX), taken.reason)
        }
        // 哨兵释放失败必须一路带到入口（R1-r5 #1）：吞在这里等于「主锁拿到了，但下一次接管永远 busy」。
        const sentinelFailed = taken.sentinelReleaseFailed === true
        if (taken.ok) {
          return sentinelFailed ? { ok: true, token, sentinelReleaseFailed: true } : { ok: true, token }
        }
        const busy = { ok: false, busy: true, holder: taken.holder || judged.holder || null }
        if (sentinelFailed) busy.sentinelReleaseFailed = true
        return busy
      }
      // 两轮都撞上「刚被释放又刚被抢」：按 busy 收口，不在启动路径上无限重试（下一轮再看）。
      return { ok: false, busy: true, holder: null }
    },

    /** 哨兵是不是**本进程自己**上一轮没删掉的残留（R1-r5 #1）。
     *  判据两条独立证据：`pid == 本进程` + 帧里的 `startTicks == 本进程真实启动时钟`；token 内容
     *  一律不参与（R1 返工 #5：构造的 token 不能成为「这把锁是我的」的证据）。
     *  为什么这件回收是安全的：`_takeoverStaleRunLock` 是同步临界区（无 await、无回调让出），同一
     *  进程不可能有两个自己在接管；而 pid+启动时钟唯一确定一个进程身份，所以「本进程 pid + 本进程
     *  启动时钟」的哨兵只可能是自己上一轮释放失败留下的残留，不可能是并发持有者。
     *  为什么要回收：这种哨兵带着**本进程活 pid**，readRunLockState 对它永远返回 busy ⇒ 该缓存目录
     *  下所有入口（含本进程下一轮、别的入口）再也接管不了任何死锁，每轮只打「已有运行在跑
     *  （pid=自己）」并 exit 0——正是本 PR 要消灭的「永久空转零推送」。 */
    _isOwnSentinelLeftover (judged) {
      if (!judged || judged.state !== 'busy' || !judged.holder) return false
      if (judged.holder.pid !== process.pid) return false
      const ownStart = runLockProcessStart(process.pid)
      // 读不到自己的启动时钟（非 Linux / /proc 不可用）就没有证据，按「不是我的」处理（fail-closed）。
      if (!ownStart) return false
      return judged.startTicks === ownStart
    },

    /** 陈旧锁接管：用 `<lock>.takeover` 哨兵（独占创建，帧里带自己的 token）**串行化**。
     *  为什么必须有哨兵：两个进程同时判定「持有者已死」时，若各自替换锁就会双双开跑；
     *  哨兵是唯一原子 CAS——抢不到哨兵的一律按 busy 收口。
     *  拿到哨兵后**必须重新判定一次**主锁：这中间可能已有别人跑完释放、又有人新建了活锁。
     *  R1 返工 #3：换代**只用 O_EXCL 创建**，不再「写临时帧 + rename 覆盖」——read 与 rename 之间
     *  若锁刚好 missing，别的进程可以在这条缝里用 O_EXCL 建好活锁，而 rename 会直接把那把活锁
     *  盖掉，两个进程同时开跑。现在：missing ⇒ 直接 O_EXCL 竞争（EEXIST 即 busy）；stale ⇒ 先按
     *  pid+token 原子摘掉**刚才复判到的那一把**旧锁，再 O_EXCL 创建。任何一步竞争失败都收口 busy。 */
    _takeoverStaleRunLock (lockPath, frame, token) {
      const sentinelPath = lockPath + RUN_LOCK_TAKEOVER_SUFFIX
      const sentinelFrame = runLockFrame(token)
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          createRunLockFile(sentinelPath, sentinelFrame)
        } catch (e) {
          if (!e || e.code !== 'EEXIST') throw e
          // 已有接管者在场：活着就让它做完（busy）；只有**哨兵持有者已死**才回收。
          const judged = readRunLockState(sentinelPath)
          if (judged.state === 'missing') continue
          if (judged.state !== 'stale') {
            // A2（C-040）：哨兵内容不可判定 ⇒ 既不能当「活着的接管者」尊重（它可能早就死了），
            // 也不能当「死哨兵」回收（回收要 rename 成唯一名再复核，前提是能判定归属）。
            // 旧实现折叠成 busy ⇒ 入口 exit 0、该目录永久零推送，而运维按提示删 run.lock 毫无作用：
            // 挡路的是 run.lock.takeover。这里把事实带回 _acquireRunLock，由它抛永久失败。
            if (judged.corrupted) {
              return { ok: false, sentinelUnreadable: true, sentinelPath, reason: judged.reason || 'frame_invalid' }
            }
            // 哨兵若是本进程自己的残留（上一轮释放哨兵失败），按归属回收后重试；否则 busy。
            if (this._isOwnSentinelLeftover(judged)) {
              const own = releaseOwnedLockFile(sentinelPath, judged.token)
              if (own.state === 'failed') {
                const err = own.error || new Error('接管哨兵残留回收失败：无法删除本进程遗留的 run.lock.takeover（文件系统错误）')
                // A3（C-057）：与 finally 里的口径一致——这个错误必须带 sentinelReleaseFailed，
                // 让常驻入口按 permanent 停机（qinglong/xbk_push.js 的既有分支），而不是退避重试。
                // 旧实现抛的是裸错误：常驻按可重试处理，而哨兵带着本进程活 pid 永远挡路 ⇒ 永久 skipped。
                try { err.sentinelReleaseFailed = true } catch (e) { /* 不可写（冻结/代理错误对象）：至少已告警 */ }
                console.warn(`⚠️ 接管哨兵残留回收失败（${sentinelPath}）：删不掉本进程遗留的 run.lock.takeover，该目录后续接管会一直被它挡住；删 run.lock 无效（挡路的是哨兵）`)
                throw err
              }
              if (own.state !== 'foreign') continue // released / missing：重试独占创建
            }
            return { ok: false, busy: true, holder: judged.holder || null }
          }
          // 回收走「rename 成唯一回收名 → 复核」：只有抢到 rename 的那个进程能回收，
          // 复核发现搬走的是活哨兵必须原样搬回（同 xbk_message_store 的 C3-012 口径）。
          const reclaim = `${sentinelPath}.${process.pid}.${Date.now()}.reclaim`
          try {
            nodeFs.renameSync(sentinelPath, reclaim)
          } catch (e2) {
            if (e2 && e2.code === 'ENOENT') continue
            throw e2
          }
          const reclaimed = readRunLockState(reclaim)
          if (reclaimed.state === 'busy') {
            try { nodeFs.renameSync(reclaim, sentinelPath) } catch (e3) { /* 搬不回也不删：里面是别人的活令牌 */ }
            return { ok: false, busy: true, holder: reclaimed.holder || null }
          }
          try { nodeFs.unlinkSync(reclaim) } catch (e3) { /* 残留回收名由下一轮接管者再回收 */ }
          continue
        }
        // R1-r5 #1：**哨兵释放结果不能再被 finally 丢掉**。'failed'（EACCES/EIO/EMFILE…）意味着
        // run.lock.takeover 会以本进程 pid 留在缓存目录；旧实现既不告警也不进结果 ⇒ 入口照旧返回
        // 成功/跳过，而下一次接管永远 busy（见 _isOwnSentinelLeftover 的注释）。这里把事实既告警又
        // 标进本轮结果（抛错时标在错误对象上，与 runLockReleaseFailed 同口径），由常驻入口按不可恢复
        // 错误停机重启——新进程的 pid 对不上，残留哨兵按陈旧可回收。
        let outcome = null
        let bodyError = null
        try {
          const again = readRunLockState(lockPath, { quietZombie: true })
          // A1 同口径：复判到「内容不可判定」同样是**永久失败**——折叠成 busy 就又回到
          // 「入口 exit 0、常驻当正常轮、永久零推送」。哨兵会在下面的 finally 里按归属释放。
          if (again.corrupted) throw runLockUnreadableError(lockPath, again.reason || 'frame_invalid')
          // 复判：锁已换主/持有者复活 ⇒ 不接管（这一条是「只判断一次」与双跑之间的唯一屏障）。
          if (again.state === 'busy') {
            outcome = { ok: false, busy: true, holder: again.holder || null }
          } else {
            if (again.state === 'stale') {
              // 按刚才复判到的 pid+token 原子摘除旧锁：摘不掉（别人已接管/内容已换）⇒ busy。
              // 这里绝不能按路径无条件 unlink——那是仓库 CodeQL 铁律，也会误删别人刚建好的活锁。
              // R1-r4 #3：**只有「不是我的锁」才收口 busy**。unlink/lstat 的真实失败（EACCES/EROFS/EIO）
              // 必须原样抛出（specs/R1.md 约束 7）：折叠成 busy 时入口把它当「另一轮在跑」继续等，
              // 重启后的进程回到同一处又拿回 busy ⇒ 常驻永久空转，只是多了一次重启。
              const rel = releaseOwnedLockFile(lockPath, again.token, again.holder.pid)
              if (rel.state === 'failed') {
                throw rel.error || new Error('接管陈旧 run 锁失败：无法摘除旧锁（文件系统错误）')
              }
              if (rel.state === 'foreign') outcome = { ok: false, busy: true, holder: again.holder || null }
              // released / missing：旧锁已不在盘上，继续下面的独占创建。
            }
            if (!outcome) {
              // missing（或旧锁刚被本进程摘掉）：独占创建。别人在这条缝里抢先建好活锁时
              // link 返回 EEXIST ⇒ 按 busy 收口，绝不覆盖。
              try {
                createRunLockFile(lockPath, frame)
                outcome = { ok: true, token }
              } catch (e) {
                if (e && e.code === 'EEXIST') outcome = { ok: false, busy: true, holder: null }
                else throw e
              }
            }
          }
        } catch (e) {
          bodyError = e
          throw e
        } finally {
          // 只释放自己那把哨兵（pid+token 归属判定，不按路径无条件删）。返回值必须接住。
          const sentinelRel = releaseOwnedLockFile(sentinelPath, token)
          if (sentinelRel.state === 'failed') {
            console.warn('⚠️ 接管哨兵释放失败（缓存目录的 run.lock.takeover 仍记着本进程 pid）：该目录后续接管会被它挡住；下一轮先按「本进程残留」自动回收，回收不掉则按失败退出交由重启器清理')
            if (bodyError) {
              try { bodyError.sentinelReleaseFailed = true } catch (e) { /* 不可写（冻结/代理错误对象）：至少已告警 */ }
            } else if (outcome) {
              outcome.sentinelReleaseFailed = true
            }
          }
        }
        return outcome
      }
      return { ok: false, busy: true, holder: null }
    },

    /** run 级单飞锁：释放。返回四态结果（见 releaseOwnedLockFile 的契约）：
     *  `released` / `missing` 都表示本进程的锁已不占盘；`foreign` = 盘上那把是别人的（不删、只告警）；
     *  `failed` = 真实 IO 故障（锁可能仍在盘上，常驻入口据此停机）。 */
    _releaseRunLock (token) {
      let lockPath = null
      try { lockPath = this._runLockPath() } catch (e) {
        // 锁路径解析不出来：缓存目录连名字都没了（ENOENT）⇒ 锁随目录一起消失；其余是真故障。
        if (e && e.code === 'ENOENT') return { state: 'missing' }
        return { state: 'failed', error: e }
      }
      return releaseOwnedLockFile(lockPath, token)
    },

    async run () {
      // R1：**先拿锁再碰任何** run.log / filter.hash / 缓存 / 网络。busy 不是失败：返回
      // skipped 摘要（入口据此打一行提示、退出码 0），并且本轮不写任何缓存/日志/状态。
      // A1/A2：只有**真正的 busy（持有者活着）**会走到下面的 skipped 分支——锁内容不可判定在
      // _acquireRunLock 里就抛 permanent 错误了（绝不能再被折叠成「另一轮在跑」）。
      const lock = this._acquireRunLock()
      if (!lock.ok) {
        const busy = {
          total: 0,
          dedup: 0,
          filtered: 0,
          pushed: 0,
          failed: 0,
          skipped: true,
          reason: 'RUN_BUSY',
          holder: lock.holder || null
        }
        // R1-r5 #1：busy 轮也可能带着「哨兵没删掉」这个事实（接管被复判挡回时哨兵已建）。
        // 入口据此走失败路径，而不是把这一轮当成「另一轮在跑」静默跳过。
        if (lock.sentinelReleaseFailed) busy.sentinelReleaseFailed = true
        return busy
      }
      // 本轮结果先落局部变量、finally 里补「锁没释放」的标记，最后再返回：这样标记与返回走同一个
      // 对象引用（`return await ...` 写在 try 里时，返回的是 finally 执行前的那个值，容易误判）。
      let summary = null
      let bodyError = null
      // v3.554：攒批快轮询在「本轮管线跑着」时让路（shouldTick 读这个标记），
      // 免得 100ms 定时器在本轮入队临界区里抢批锁、把一次正常入队挤成 busy。
      this._batchRunActive = true
      try {
        summary = await this._runLocked()
      } catch (e) {
        bodyError = e
        throw e
      } finally {
        this._batchRunActive = false
        let rel
        try { rel = this._releaseRunLock(lock.token) } catch (e) { rel = { state: 'failed', error: e } }
        // 释放失败不能静默：锁会留到下一轮。本进程仍存活 ⇒ 下一轮会看到「活着的持有者」而跳过；
        // 等本进程退出（或异常终止）后，下一轮才会按「持有进程已死」自动接管，不需要人工删锁。
        // R1-r3 #6：一次性入口（cron 直跑 / 控制台的一次性子进程）跑完即退出，残留锁随进程消失
        // 自动变成陈旧锁，所以只告警足够；**常驻入口不适用**——它两轮之间不退出，锁会一直以本进程
        // pid「活着」留在盘上，下一轮 run() 只会判定 busy ⇒ 每轮 skipped，而常驻循环把 skipped 当
        // 正常轮 ⇒ 永久空转（既不推送也不报错）。故把「锁没释放」这件事实标进本轮结果
        // （summary.lockReleaseFailed / error.runLockReleaseFailed），由常驻入口按不可恢复错误停机：
        // 退出码非零 → systemd/青龙重启 → 新进程按「持有者已死」接管，而不是静默续跑。
        // R1-r4 #2：**只有 failed 才是「锁没删掉」**。foreign 是「盘上这把已经是别人的」——本进程那把
        // 锁早就不在了，下一轮要么正常 busy 要么接管，重启毫无帮助；旧实现把 foreign 也标成失败，
        // 运维按 README 删锁后同轮又有入口新建锁 ⇒ 常驻直接 exit 1，把「一次误删」升级成「常驻停机」。
        if (rel.state === 'failed') {
          console.warn('⚠️ run 锁释放失败（缓存目录的 run.lock 仍在）：本进程存活期间下一轮会按「已有运行在跑」跳过，进程退出后自动接管')
          if (bodyError) {
            try { bodyError.runLockReleaseFailed = true } catch (e) { /* 不可写（冻结/代理错误对象）：至少已告警 */ }
          } else if (summary && typeof summary === 'object') {
            summary.lockReleaseFailed = true
          }
        } else if (rel.state === 'foreign') {
          console.warn('⚠️ run 锁释放跳过：缓存目录里的 run.lock 已不是本进程写的那一把（未删除；下一轮按持有者死活 busy 或接管，不需要重启）')
        }
        // R1-r5 #1：接管哨兵没删掉（releaseOwnedLockFile 返回 failed）这件事同样不能静默——它会
        // 以本进程活 pid 留在缓存目录，挡住该目录后续所有入口的接管。标进本轮结果，由常驻入口
        // 按不可恢复错误停机重启（新进程 pid 对不上，残留哨兵按陈旧可回收）；一次性入口只留告警。
        if (lock.sentinelReleaseFailed) {
          if (bodyError) {
            try { bodyError.sentinelReleaseFailed = true } catch (e) { /* 不可写：至少已告警 */ }
          } else if (summary && typeof summary === 'object') {
            summary.sentinelReleaseFailed = true
          }
        }
      }
      return summary
    },

    // 原 run() 主体：锁已在 run() 里拿到并保证 finally 释放，这里只跑业务。
    // ============================================================
    // 运行阶段管线（P1）
    // ============================================================
    // `_runLocked` 原本是一段 1000+ 行的方法体：配置校验、抓取、去重、过滤、推送、落盘、
    // 统计挤在同一层作用域里，任何一处改动都要重读全文，评审也无法从签名看出边界。这里拆成
    // prepare → fetch → ingest → filter → push → finalize 六个具名阶段，`_runLocked` 只负责
    // 按序编排与错误映射。
    //
    // 约束（P1 验收口径）：
    //   · 阶段之间只通过 `runCtx` 传状态，不把 `this` 当背包；字段归属见 `_createRunContext`。
    //   · 行为必须与原实现一致：摘要字段、run.log 行格式、通知标题、重试/退避、推送顺序全部
    //     沿用原逻辑（本提交只搬运，不重写业务）。
    //   · 早退协议：阶段返回 `false` 表示「本轮到此为止」，此时 `ctx.summary` 已由该阶段写好，
    //     `_runLocked` 直接返回这个摘要；其余情况继续下一阶段。异常照旧冒泡到 `_runLocked`
    //     的 catch（写 ERROR 日志、发告警、重抛），与拆开前完全一致。
    // ============================================================

    // 原 run() 主体：锁已在 run() 里拿到并保证 finally 释放，这里只跑业务（按阶段编排）。
    async _runLocked () {
      const ctx = this._createRunContext()
      try {
        await this._runPrepare(ctx)
        // v3.549（xbk-batch）：攒批到点就发。放在抓取之前是对的——条件请求返回 304 的轮次
        // 根本不进推送阶段，而 07:00 的夜间补发与「时间到」必须与有没有新线报无关。
        await this._runBatchTick(ctx)
        await this._runFetch(ctx)
        // g1/S6：抓取结果已经决定「本轮要不要投递」——放行预热闸门（200 才真发 DNS/TLS 预热，
        // reused 路径由 _startNotifyWarmup 自己跳过）。抛错路径由 finally 兜底 resolve。
        ctx.warmupGate.resolve()
        // g1（条件请求）：304 = 内容未修改 ⇒ 本轮到此为止——不解析、不去重、不写缓存、不推送。
        // 只落一行带 reused=1 的摘要（控制台的「最近运行」与运行历史都按摘要行推导，96% 的轮次
        // 若一行都不写，面板会显示成「上次运行 6 分钟前」，看起来像停摆）。
        if (ctx.reused) return this._runReused(ctx)
        // ingest 是唯一有「本轮不再继续」的业务早退（缓存读取失败，防重复轰炸）的阶段，
        // 它在返回 false 前把摘要写进 ctx.summary；这里显式映射，避免 return 穿透到错误的阶段。
        if (await this._runIngest(ctx) === false) return ctx.summary
        await this._runFilter(ctx)
        await this._runPush(ctx)
        return await this._runFinalize(ctx)
      } catch (error) {
        // g1/A3：抛错轮同样算「留下待办」——过滤/推送/落盘炸了，这轮没做完的活不能被下一轮的 304
        // 早退跳过去。保留 _runFetch 护栏已记下的原因（别把清单覆盖成只有 run-error）。
        // g1/S3：dry-run 是诊断形态——它不推送、不写缓存，一轮失败不是「没做完的活」；改待办/强制
        // 全量会把预演失败污染到下一真轮（凭空全量拉 + 凭空告警），与 _recordPendingWork 的语义一致。
        if (!ctx.dryRun && !this._pendingWork.includes('run-error')) this._setPendingWork([...this._pendingWork, 'run-error'])
        else if (!ctx.dryRun) this._forceFullFetch = true
        // 非 Error 抛出（如字符串）时兜底，避免 error.message undefined
        const errMsg = Utils.safeErrorText(error, Utils.safeText(error, '未知错误'))
        if (error && error.response) {
          console.log('请求失败，状态码:', error.response.statusCode)
        } else if (error && error.code === 'ETIMEDOUT') {
          console.log('请求超时:', errMsg)
        } else {
          console.log('请求错误:', errMsg)
        }
        ctx.dumpCheckpoints()
        // 失败也写运行日志（cron 可回溯失败原因；错误信息去换行避免破坏日志行）
        this._writeRunLog(`${this._localStamp()} ERROR ${String(errMsg).replace(/[\r\n]+/g, ' ')}\n`)
        // v3.123：接口异常告警（限频 + 静默，不影响主流程）
        // v3.164：await 告警完成——主入口 process.exit(1) 前需确保告警 HTTP 送达（#10）
        // dry-run 不允许任何通知副作用；失败仍重抛给调用方/调度器。
        if (!ctx.dryRun) {
          try { await this._sendAlert(errMsg, 'run-error') } catch (e) { /* 告警失败不阻塞重抛 */ }
        }
        throw error // 重新抛出，让外层/调度感知失败（cron 场景 exit code 非 0）
      } finally {
      // 后台 DNS/TLS 预热不是业务结果，运行结束或失败时取消未完成请求，避免拖住进程退出。
      // v3.233：flag 兜底 getNotify() 未 resolve 的竞态——controller 尚未创建时主流程已结束，
      // then 回调稍后凭 flag 跳过启动，防止预热请求拖住退出。
      // g1/S6：闸门兜底放行（早退/抛错都没走到 _runFetch 之后的 resolve），否则预热的 then 回调
      // 会一直挂在 await 上——进程虽能退出，但「预热永不结束」会让观测里少一条 warmup-skipped。
        ctx.warmup.cancelled = true
        ctx.warmupGate.resolve()
        if (ctx.warmup.controller) ctx.warmup.controller.abort()
      }
    },

    // 本轮运行上下文：阶段之间**唯一**的状态载体。字段按阶段归属分组，避免把整个 `this` 传来传去：
    //   config/rules      —— prepare 读入的配置引用与「本轮生效」的过滤规则/编译产物/哈希；
    //   fetched           —— fetch 的抓取结果（数组）；
    //   counters/candidates/newMessages —— ingest/filter 的去重、过滤、候选集与写缓存数据；
    //   similar/dedupe/diag —— 近似去重窗口、判重缓存名、过滤诊断收集器；
    //   push/errors       —— 推送结果、错误收集（摘要 failures 的唯一来源）；
    //   summary           —— 本轮摘要（finalize 或早退阶段写入，_runLocked 原样返回）。
    // 计时/预热/checkpoint 也挂在这里：它们跨阶段使用，且必须与旧实现共用同一份闭包状态。
    _createRunContext () {
      const runStart = Date.now()
      const detailedProfile = process.env.XBK_PROFILE === '2' || PROFILE3
      const checkpointProfile = PROFILE3
      const runMarks = []
      let lastRunMarkMs = runStart
      // 所有阶段共用同一组 checkpoint 闭包：mark 的「相对本轮开始」与 delta 口径必须与旧实现
      // 逐字一致，故基准只在这里取一次，阶段内不得自行 Date.now() 建基准。
      const checkpoint = (name, extra = '') => {
        if (!checkpointProfile) return
        const now = Date.now()
        runMarks.push({ name, atMs: now - runStart, deltaMs: now - lastRunMarkMs, extra })
        lastRunMarkMs = now
      }
      const dumpCheckpoints = () => {
        if (!checkpointProfile) return
        console.log('  [profile checkpoints]')
        for (const mark of runMarks) {
          console.log(`    ${mark.name}: +${mark.atMs}ms (delta ${mark.deltaMs}ms)${mark.extra ? ` ${mark.extra}` : ''}`)
        }
        console.log('  [profile boot]')
        for (const mark of PROFILE3_BOOT_MARKS) {
          const delta = mark.deltaMs === undefined ? '' : ` (delta ${Math.round(mark.deltaMs)}ms)`
          console.log(`    ${mark.name}: +${Math.round(mark.ms)}ms${delta}`)
        }
      }
      const dryRun = process.env.XBK_DRY_RUN === '1'
      return {
        runStart,
        dryRun,
        detailedProfile,
        checkpointProfile,
        checkpoint,
        dumpCheckpoints,
        // dry-run 预览：只打一行 console，返回 true 让 pushOne 判「预览不算推送成功」
        preview: (text, desp) => {
          if (!dryRun) return false
          console.log(`🧪 预览：${text}\n${desp}`)
          return true
        },
        // 配置引用（本轮只读）：阶段统一经 ctx.config 读取。唯一例外是 pushInterval 的解析——
        // C1-017 源码闸门按字面量锁定「解析只有一处」，故 _runPush 仍写 Utils.num(Config.timing.pushInterval, 0)。
        config: Config,
        // 配置告警的安全字符串化：脏值（Symbol / 异常 valueOf）不能让告警路径再次崩溃
        safeConfigText: (value) => {
          try { return String(value) } catch (e) { return '<不可转换值>' }
        },
        // 生效过滤规则：每轮只绑定一次、调用方必须只读不得原地修改（O1 命中时 active/compiled/hash 都是上一轮同一个对象，跨轮共享）
        rules: { active: null, compiled: null, hash: '' },
        // 计时（抓取/预处理/落盘三段，统计行与 profile 行共用）
        timings: { fetchMs: null, preprocessMs: null, cacheMs: null },
        // 通知通道后台预热（DNS/TLS）：主流程不等它，finally 里取消未完成请求。
        // g1/S6：`warmupGate` 是「本轮到底要不要投递」的闸门——预热请求必须等抓取结果（304 跳过轮
        // 一条都不该发）；闸门在 _runFetch 返回后 resolve，finally 再兜底 resolve 一次（早退/抛错）。
        warmup: { dns: null, tls: null, dnsSettled: false, tlsSettled: false, controller: null, cancelled: false },
        warmupGate: (() => {
          let release = null
          const promise = new Promise((resolve) => { release = resolve })
          return { promise, resolve: () => release() }
        })(),
        // 抓取结果（数组；非数组在 fetch 阶段当场抛错，不会写进这里）
        fetched: null,
        // g1：本轮是否「内容未修改（304）⇒ 整轮跳过」（_runFetch 置位，_runLocked 据此早退）
        reused: false,
        // 本轮计数器：与摘要/run.log 字段一一对应，阶段内不得另开同名局部变量
        counters: { dedup: 0, similar: 0, filtered: 0, truncated: 0, bad: 0, noIdentity: 0, regTime: 0 },
        // 候选项（过了规则过滤、待推送）与本轮全量新数据（写缓存用）
        candidates: [],
        newMessages: [],
        // 近似去重窗口（标题/内容指纹）+ 拦截明细：读取在 ingest，落盘在 finalize
        similar: { path: '', now: 0, recent: [], batch: [], blocked: [], overflow: 0, blockedAt: '', drop: 0, corrupt: false, logged: 0 },
        // 判重缓存名（按推送源派生）：ingest 建索引、finalize 落盘都用它，故跨阶段显式传递
        dedupe: { cacheName: '' },
        // 过滤诊断收集器（条数/字节预算、reason 计数、明细数组），由 _createFilterDiagnostics 建
        diag: null,
        // 推送：渲染/发送函数、成功键、截断键、逐条结果（摘要 failures 见 errors）
        push: { keyOf: null, urlOf: null, itemLogText: null, pushOne: null, results: [], pushedKeys: new Set(), truncatedKeys: new Set(), success: 0, startTime: null, notifyModule: null },
        // 错误收集：summarizeError 的结果（摘要 failures 的唯一来源）
        errors: [],
        // 本轮摘要：finalize 或早退阶段写入，_runLocked 原样返回
        summary: null
      }
    },

    // 通知通道预热（DNS/TLS）：与主流程并行，失败一律吞掉、不影响本轮（旧实现同口径）。
    // 单独成方法而不是塞进 _runPrepare，是因为它持有跨阶段的 controller/cancelled 状态、由
    // finally 取消：阶段函数只读 ctx.warmup 的结果，不直接碰这个 Promise。
    _startNotifyWarmup (ctx) {
      const warmup = ctx.warmup
      const dryRun = ctx.dryRun
      const checkpoint = ctx.checkpoint
      const warmupPromise = getNotify().then(async (notifyModule) => {
      // dry-run 只保留主数据抓取；通知通道的 DNS/TLS 预热也会发起外部连接，必须跳过。
        if (dryRun) {
          warmup.dns = { ok: true, skipped: true }
          warmup.tls = { ok: true, skipped: true, okCount: 0, count: 0 }
          warmup.dnsSettled = true
          warmup.tlsSettled = true
          checkpoint('warmup-skipped', 'dry-run')
          return null
        }
        const hasWxPusher = Boolean(notifyModule && typeof notifyModule.hasWxPusherConfigured === 'function' &&
                    notifyModule.hasWxPusherConfigured())
        if (!hasWxPusher) {
          warmup.dns = { ok: true, skipped: true }
          warmup.tls = { ok: true, skipped: true, okCount: 0, count: 0 }
          warmup.dnsSettled = true
          warmup.tlsSettled = true
          checkpoint('warmup-skipped', 'wxpusher=unconfigured')
          return null
        }
        // v3.233：主流程已结束（finally 置位）但 getNotify() 此刻才 resolve——不再启动预热，
        // 否则 controller 刚创建而 run 已退出，无人取消请求会拖住进程。
        if (warmup.cancelled) {
          warmup.dns = { ok: true, skipped: true }
          warmup.tls = { ok: true, skipped: true, okCount: 0, count: 0 }
          warmup.dnsSettled = true
          warmup.tlsSettled = true
          checkpoint('warmup-cancelled', 'run-finished-before-load')
          return null
        }
        warmup.controller = typeof AbortController === 'function' ? new AbortController() : null
        const signal = warmup.controller ? warmup.controller.signal : null
        // g1/S6：预热请求必须等「本轮到底要不要投递」的结论——304 跳过轮不推送，发出去的
        // DNS/TLS 连接纯属空转（96% 的轮次是 304/空轮，按 5 s 一轮算就是每分钟上百条连接）。
        // 闸门在 _runFetch 返回后放行（见 _runLocked），这里只做等待与跳过判定。
        if (ctx.warmupGate && ctx.warmupGate.promise) {
          await ctx.warmupGate.promise
          if (warmup.cancelled) {
            warmup.dns = { ok: true, skipped: true }
            warmup.tls = { ok: true, skipped: true, okCount: 0, count: 0 }
            warmup.dnsSettled = true
            warmup.tlsSettled = true
            checkpoint('warmup-cancelled', 'run-finished-before-warmup')
            return null
          }
          if (ctx.reused === true) {
            warmup.dns = { ok: true, skipped: true }
            warmup.tls = { ok: true, skipped: true, okCount: 0, count: 0 }
            warmup.dnsSettled = true
            warmup.tlsSettled = true
            checkpoint('warmup-skipped', 'content-not-modified-304')
            return null
          }
        }
        const dnsWarmupPromise = Promise.resolve(prewarmDns('wxpusher.zjiecode.com', signal))
          .then((result) => { warmup.dns = result; warmup.dnsSettled = true; return result })
          .catch((error) => { warmup.dns = { ok: false, error: String(error) }; warmup.dnsSettled = true; return warmup.dns })
        const prewarmCount = (() => {
          // C1-026：预热发生在拿到数据之前，条目数未知——把单轮上限 maxPerRun 作为「消息总数」输入，
          // 走与并行 worker 同一个 resolveParallelWindow（不再单独夹到 10，连接数才真的与并发窗口一致）。
          // v3.531（O4-3）：再夹一道 PREWARM_TLS_CONNECTIONS=2——96.6% 的轮次没有任何推送，按并发
          // 窗口预建连接纯属空转（实测 120 条/分钟）；有推送时最多多 1 个握手 RTT。
          const maxPerRun = Utils.num(ctx.config.push.maxPerRun, 100)
          const batch = Number.isInteger(maxPerRun) && maxPerRun > 0 ? maxPerRun : 100
          return Math.min(resolveParallelWindow(ctx.config.push.parallelLimit, batch), PREWARM_TLS_CONNECTIONS)
        })()
        // HEAD 预取：连接数与并发窗口对齐；signal 允许主流程结束/失败时取消未完成请求。
        const tlsWarmupPromise = Promise.resolve(prewarmTls('wxpusher.zjiecode.com', 5000, prewarmCount, signal))
          .then((result) => { warmup.tls = result; warmup.tlsSettled = true; return result })
          .catch((error) => { warmup.tls = { ok: false, okCount: 0, count: prewarmCount, error: String(error) }; warmup.tlsSettled = true; return warmup.tls })
        checkpoint('warmup-started', `tlsCount=${prewarmCount}`)
        return Promise.all([dnsWarmupPromise, tlsWarmupPromise])
      }).catch((error) => {
        warmup.dns = { ok: false, error: String(error) }
        warmup.tls = { ok: false, okCount: 0, count: 0, error: String(error) }
        warmup.dnsSettled = true
        warmup.tlsSettled = true
        return null
      })
      // 显式接住后台预热 Promise；主流程不等待它。
      warmupPromise.catch(() => {})
      return warmupPromise
    },

    // 过滤诊断收集器：条数上限 + 单轮字节预算 + 按 reason 计数 + 明细数组。
    // 抽成独立工厂而不是散在 ingest/filter 里，是因为「谁先被评估谁先占坑」的预算语义跨两个
    // 阶段（④ 规则过滤与 ⑤ 只看它）：拆开各带一份计数器，被挤掉的条数就会双计（C1-029）。
    _createFilterDiagnostics (ctx) {
      const active = ctx.rules.active
      const filterLogCfg = ctx.config.diagnostics && ctx.config.diagnostics.filterLog
      const includePassedDiagnostics = this._enabledFlag({ enabled: filterLogCfg && filterLogCfg.includePassed })
      const maxDiagnosticDetails = (() => {
        const value = Utils.num(filterLogCfg && filterLogCfg.maxDetailsPerRun, 100)
        return Number.isInteger(value) && value > 0 ? Math.min(value, 1000) : 100
      })()
      // v3.395：诊断明细不再写整份规则文本。`explainFilter` 的 reason.rule 对「### 多行规则」
      // 是命中行（有价值，原样保留），但对按行写的简单字段是**整段配置**（实测 3374 字符/688 行），
      // 一条 item 被放大到约 7 KB，1 MiB 日志窗口只够装约 35 分钟。这里在序列化边界折叠：
      // 短规则原样透传（既有断言与预览语义不变）；超长规则截断并附长度/行数/两个指纹：
      //   · ruleHash  —— 命中行（reason.rule）的 sha1 前 8 位；
      //   · fieldHash —— 整个字段配置的 sha1 前 8 位，配合 ruleRev 回查 filter-rules.applied.json
      //                  / .bak.<rev>.json 的 filter[configKey] 原文（### 命中行也定位得到）。
      const DIAG_RULE_TEXT_MAX = 120
      // 单轮明细总字节预算：保证「汇总 + 明细」不会写满 1 MiB 日志、把写在最前的 run 汇总挤掉
      // （_writeRunLog 超限只保留尾部 512 KiB，旧实现里一轮 1000 条 × 长规则足够触发）。
      const DIAG_BATCH_MAX_BYTES = 192 * 1024
      const sha1Short = (text) => {
        try { return crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 8) } catch (e) { return '' }
      }
      // 行数按规则解析器认的分隔符统计（\r\n / \r / \n / <br>），并忽略结尾空行
      const ruleLineCount = (text) => {
        const parts = String(text).split(/\r\n|\r|\n|<br\s*\/?>/i)
        while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
        return parts.length
      }
      const thinReason = (value) => {
        if (!value || typeof value !== 'object') return value
        const raw = typeof value.rule === 'string' ? value.rule : (value.rule == null ? '' : String(value.rule))
        const fieldText = active && active.filter && value.configKey ? String(active.filter[value.configKey] || '') : ''
        const out = { ...value }
        if (active && Number.isInteger(active.revision)) out.ruleRev = active.revision
        if (raw.length <= DIAG_RULE_TEXT_MAX) return out
        out.rule = Utils.truncateUtf16(raw, DIAG_RULE_TEXT_MAX)
        out.ruleLen = raw.length
        out.ruleLines = ruleLineCount(raw)
        out.ruleHash = sha1Short(raw)
        out.fieldHash = sha1Short(fieldText || raw)
        return out
      }
      const thinReasonList = (list) => (Array.isArray(list) ? list.map(thinReason) : list)
      const diagnosticItem = (item, decision, explanation) => ({
        type: 'item',
        at: this._localStamp(),
        decision,
        id: Utils.safeText(Utils.safeGet(item, 'id'), ''),
        title: Utils.truncateUtf16(Utils.safeText(Utils.safeGet(item, 'title'), ''), 200),
        category: Utils.truncateUtf16(Utils.safeText(Utils.safeGet(item, 'catename'), ''), 100),
        reason: thinReason(explanation.reason),
        protections: thinReasonList(explanation.protections),
        skipped: thinReasonList(explanation.skipped)
      })
      let diagnosticBytes = 0
      const records = []
      // 统一入队口：条数上限 + 单轮字节预算，超限返回 false 交给调用方记 detailsDropped
      const pushDiagnostic = (item, decision, explanation) => {
        const record = diagnosticItem(item, decision, explanation)
        let size = 0
        try { size = Buffer.byteLength(JSON.stringify(record), 'utf8') } catch (e) { size = 0 }
        if (diagnosticBytes + size > DIAG_BATCH_MAX_BYTES) return false
        diagnosticBytes += size
        records.push(record)
        return true
      }
      return {
        records,
        drops: { passed: 0, filtered: 0 },
        passedDropItems: new Set(),
        reasonCounts: {},
        explanations: new Map(),
        includePassed: includePassedDiagnostics,
        maxDetails: maxDiagnosticDetails,
        push: pushDiagnostic,
        thinReason,
        thinReasonList
      }
    },

    /** O1：读本轮生效规则——覆盖文件签名没变就复用上一轮的 active（不读文件、不深校验、不写 LKG）。
     *  返回 `{ active, reused, forcedRecheck, counters }`；counters 是**本进程累计**的
     *  reused/reloaded/forcedRecheck（并入 ctx.timings，供常驻形态观测命中率）。
     *  FilterStore 没有签名入口时（单测桩只实现 loadFilterRules）退回每轮完整加载，语义不变。 */
    _loadActiveRules (config) {
      const options = {
        cacheDir: this._cacheDir(),
        defaults: config.filter,
        keyword: config.keyword,
        // Sourcery #256 A1：读路径也做深度校验（非法正则/嵌套量词）。只过结构校验的手工编辑文件
        // 会被当成 last-known-good，而运行期 compileRules 跳过坏规则后本方法仍推进 filter.hash
        // 并清 _f ⇒ 被过滤记录补推且无损坏告警。缺 RE2 时 FilterStore 自行跳过深度校验
        // （读路径仍能读合法文件），故这里传 re2Available 而不是让存储层猜。
        deps: { RuleEngine, compileUserRegex, re2Available: Boolean(RE2C) }
      }
      // 测试可注入时钟（同 _batchNow）：TTL 到期判定/缓存强制重载都走 store 的 now 注入，
      // 集成用例用确定性时钟推进到期，不依赖真实墙钟等待。
      if (typeof this._filterNow === 'function') options.now = () => this._filterNow()
      if (rulesReuse.cache && typeof FilterStore.loadFilterRulesCached === 'function') {
        return FilterStore.loadFilterRulesCached({ ...options, cache: rulesReuse.cache })
      }
      return { active: FilterStore.loadFilterRules(options), reused: false, forcedRecheck: false, counters: null }
    },

    // ① 准备：缓存目录/磁盘自检、读本轮生效的过滤规则、校验配置、编译规则、写生效快照。
    // 同时启动通知通道后台预热（旧实现在业务体之前就发起，这里顺序不变）。
    async _runPrepare (ctx) {
      const { dryRun, checkpoint } = ctx
      const config = ctx.config
      console.debug('开始获取线报酷数据...')
      checkpoint('run-start')
      // ③ 拉取数据：仅在实际配置 WxPusher 时预解析域名并后台预建 HTTPS 连接。
      // 预热可被主流程结束时取消，避免“未 await”仍因活动 socket 延长进程退出。
      this._startNotifyWarmup(ctx)
      MessageStore.init()
      // CR-03：不在此处缓存 cacheDir——init 只保证「此刻」目录可用，后续每行日志/状态文件都要
      // 重新过 getter 的 lstat+realpath 校验（运行期目录被替换成外部符号链接时必须当场失败）。
      checkpoint('cache-init')
      // C1-009：dry-run 也走这条链（内部 dryRun 分支只写 console/run.log，不发告警、不写标记）
      await this._warnMissingRe2({ dryRun })
      this._warnLowDisk()
      checkpoint('disk-check')

      // ①′ 读取过滤规则覆盖文件（<cacheDir>/filter-rules.json）——「保存后下一轮生效」的唯一入口。
      // 每轮只读一次：正在跑的一轮始终使用同一个局部 active，不在中途换规则。
      // O1：常驻进程内按覆盖文件签名短路——签名（dev/ino/size/mtimeNs/ctimeNs）与上一轮相同就
      // 直接复用上一轮的 active（不读 82 KB、不深校验、不写 LKG），每 60 轮另按内容 sha256 强制
      // 复核一次。状态挂在 createApp 闭包里（进程内「上一轮」），绝不跨进程持久化：控制台每 5 秒
      // spawn 的新进程没有上一轮，首轮 miss 是预期形态。控制台保存走原子 rename ⇒ ino 必变 ⇒
      // 下一轮必然重载，这条语义由 loadFilterRulesCached 与用例同时守住。
      // FilterStore.loadFilterRules 契约不抛错：覆盖文件损坏时返回 source:'corrupt' + degraded:true，
      // 降级顺序是「进程内缓存 → 持久 LKG <缓存目录>/filter-rules.lastgood.json → 代码默认」：
      // 新进程（控制台 auto-run 每 5 秒 spawn 一轮）没有进程内缓存，仍会先读持久 LKG，
      // 只有连持久 LKG 也不可用时才回代码默认。degraded 轮不建复用基线（每轮都会重试）。
      const prepared = this._loadActiveRules(config)
      const active = prepared.active
      // v3.531（O4-5）：规则 revision 变化 ⇒ 整表清空用户正则编译缓存（每条编译产物在 1 MB 量级，
      // 旧条目按源码键永不归还）。同一 revision 内**不清**——保证「同一份规则重复编译仍命中缓存」
      // 的既有语义（O1 短路下每轮只编译一次，缓存命中率不受影响）；首轮基线也清一次（缓存本为空）。
      // degraded/source 一起进键：降级轮会换用 LKG 或代码默认，规则内容变了但 revision 可能不变。
      const ruleRevisionKey = [
        active.revision == null ? '' : active.revision,
        active.degraded === true ? 'degraded' : 'ok',
        typeof active.source === 'string' ? active.source : ''
      ].join('|')
      if (rulesReuse.revisionKey !== ruleRevisionKey) {
        clearUserRegexCache()
        rulesReuse.revisionKey = ruleRevisionKey
      }
      ctx.rules.active = active
      // O1 可观测：reused / reloaded / forcedRecheck 是本进程累计计数（run.log 字段只加不改，这里只进
      // ctx.timings 与 profile detail 行，不改摘要行）。
      if (prepared.counters) {
        ctx.timings.rulesReused = prepared.counters.reused
        ctx.timings.rulesReloaded = prepared.counters.reloaded
        ctx.timings.rulesForcedRecheck = prepared.counters.forcedRecheck
      }
      if (active.degraded) {
        // 三处告警之一（console.warn / run.log WARN / 控制台红条由 console 侧读 GET source 呈现）。
        // 降级不放宽规则、不把规则置空，也不进入下方的 filter.hash 比对/_f 清理（见 ③b 的 !active.degraded 闸）。
        const corruptReason = (active.error && active.error.message) || '未知原因'
        const corruptCode = (active.error && active.error.code) || 'store_corrupt'
        console.warn(`⚠️ 过滤规则覆盖文件损坏（source=corrupt, code=${corruptCode}, lastGoodUsed=${active.lastGoodUsed}）：${corruptReason}——本轮沿用${active.lastGoodUsed ? '上一次合法规则' : '代码默认规则'}，不清 _f、不推进 filter.hash`)
        this._writeRunLog(`${this._localStamp()} WARN 过滤规则覆盖文件损坏：${String(corruptReason).replace(/[\r\n]+/g, ' ')}（source=corrupt, lastGoodUsed=${active.lastGoodUsed}，本轮不清 _f、不推进 filter.hash）\n`)
      }

      // ① 校验配置
      // O1：命中签名短路时复用上一轮的告警数组——同一份规则字节 + 同一份 Config ⇒ validateConfig
      // 的产物逐字相同；未命中才真跑一遍。两种情况都按同一顺序打印，线上告警文案与频率不变
      // （zkt_gjc 仍从本轮生效的 keyword 传入，口径不变）。
      const reuseWarnings = prepared.reused === true && Array.isArray(rulesReuse.warnings)
      const warnings = reuseWarnings
        ? rulesReuse.warnings
        : RuleEngine.validateConfig({ ...active.filter, zkt_gjc: active.keyword.zkt_gjc })
      // CodeRabbit：zkt_gjc 在 keyword 下（validateConfig 只收 filter 配置时该字段恒为 undefined，
      // 首尾空白/非法正则告警在正常执行时永不触发）——显式传入本轮生效的 keyword 使告警生效
      for (const w of warnings) console.warn(w)
      if (!reuseWarnings) rulesReuse.warnings = warnings

      // 校验缓存 maxSize（#7）：函数层已回退默认，配置层补提示（validateConfig 只接收 filter，此处兜底完整 Config）
      // v3.175：字符串 maxSize（'10000' 环境变量）曾误报——用 Utils.num 口径
      if (!Number.isInteger(Utils.num(config.cache.maxSize, -1)) || Utils.num(config.cache.maxSize, -1) <= 0) {
        console.warn(`⚠️ 配置「cache.maxSize」为「${ctx.safeConfigText(config.cache.maxSize)}」不是正整数，已回退默认 ${DEFAULT_MAX_SIZE}`)
      }

      // 域名校验（v3.73）：非法 URL 会让 fetchData 重试耗尽才报错，配置层提前提示
      // v3.265：先 trim 再校验——与 baseUrl/pushUrl 的 trimTrailingSlashes(trim()) 使用口径一致，
      // 避免「带首尾空格的合法 domain」被误报非法（CodeAnt PR24 完整审核）
      if (typeof config.domain !== 'string' || !/^https?:\/\//.test(config.domain.trim())) {
        console.warn(`⚠️ 配置「domain」为「${ctx.safeConfigText(config.domain)}」不是 http(s):// 开头的合法地址`)
      }

      // 模板校验（v3.80 + v3.159）：v3.258 提取到 _validateTplConfig（口径不变，返回警告数组）
      for (const w of this._validateTplConfig()) console.warn(w)

      // 运行时数值配置校验（函数层已有防御，配置层补提示——#7 同款精神，v3.64）
      // v3.175：校验用 Utils.num 口径——字符串配置（'5000' 环境变量场景）曾误报「不是有效值」
      // （Number.isFinite('5000')=false，但 Utils.num 已生效——假警告误导用户）
      const numConfig = [
        ['api.timeout', config.api.timeout, (v) => Utils.num(v, -1) > 0],
        ['api.retry', config.api.retry, (v) => { const n = Utils.num(v, -1); return Number.isInteger(n) && n >= 0 }],
        ['timing.pushInterval', config.timing.pushInterval, (v) => Utils.num(v, -1) >= 0],
        ['timing.finalWait', config.timing.finalWait, (v) => Utils.num(v, -1) >= 0],
        ['push.parallelLimit', config.push.parallelLimit, (v) => Utils.num(v, -1) >= 0],
        ['push.maxPerRun', config.push.maxPerRun, (v) => { const n = Utils.num(v, -1); return Number.isInteger(n) && n > 0 }]
      ]
      for (const [name, val, ok] of numConfig) {
        if (!ok(val)) {
          let display
          try { display = String(val) } catch (e) { display = '<不可转换值>' }
          console.warn(`⚠️ 配置「${name}」为「${display}」不是有效值，已按内部防御逻辑处理（建议修正）`)
        }
      }
      checkpoint('config-validated')

      // ② 预编译规则（只执行一次）
      // O1：命中签名短路时复用上一轮的编译产物与哈希——同一份 active（对象都还是同一个）必然编译出
      // 同一份结果，filterHash 也只由它派生。未命中才真编译一次。
      if (prepared.reused && rulesReuse.compiled) {
        ctx.rules.compiled = rulesReuse.compiled
      } else {
        const compiledRules = RuleEngine.compileRules(active.filter)
        ctx.rules.compiled = compiledRules
        rulesReuse.compiled = compiledRules
      }
      checkpoint('rules-compiled')

      // 生效哈希只算一次：既用于写 applied 快照，也用于 ③b 的 filter.hash 比对（原 1125 处复用本值）。
      // O1：命中短路时连哈希一起复用（它只由 active.filter / zkt_gjc / 编译状态派生，三者都没变）。
      if (prepared.reused && rulesReuse.hash) {
        ctx.rules.hash = rulesReuse.hash
      } else {
        // 临时屏蔽词（TTL）：hash 口径用「剔除全部 TTL 管理行」的 filterForHash，且编译维度也按它算——
        // 否则到期剔除/物理清理会让 compileStateOf 从 multi:2 变 re，hash 变化触发全量重评与补推，
        // 违背「临时屏蔽词到期只是少一条过滤、不重评 _f」的语义。无 TTL 时 filterForHash === filter，逐字不变。
        const hashFilter = active.filterForHash && typeof active.filterForHash === 'object' ? active.filterForHash : active.filter
        let hashCompiled = ctx.rules.compiled
        if (hashFilter !== active.filter) {
          try { hashCompiled = RuleEngine.compileRules(hashFilter) } catch (e) { hashCompiled = ctx.rules.compiled }
        }
        const filterHash = Utils.filterHash(hashFilter, active.keyword.zkt_gjc, RuleEngine.compileStateOf(hashCompiled))
        ctx.rules.hash = filterHash
        rulesReuse.hash = filterHash
      }
      // 生效快照：证明「本轮实际用的是哪一版规则」，供控制台显示「已生效 rN」。写失败只告警，绝不抛穿本轮推送。
      if (!FilterStore.writeAppliedSnapshot({
        cacheDir: this._cacheDir(),
        filter: active.filter,
        keyword: active.keyword,
        revision: active.revision,
        source: active.source,
        hash: ctx.rules.hash,
        // F4-1：把「本轮是否沿用了持久 LKG」一起写进快照——控制台 GET 只认这个运行侧事实，
        // 不得用控制台进程自己的 lastGood 冒充。
        lastGoodUsed: active.lastGoodUsed,
        // TTL 诊断（仅计数与最近到期时刻；不复制条目正文）
        ttlStats: active.ttlStats,
        nextExpiryAt: active.nextExpiryMs
      })) {
        console.warn('⚠️ 过滤规则生效快照写入失败（不影响本轮过滤/推送，下一轮会重试）')
        this._writeRunLog(`${this._localStamp()} WARN 过滤规则生效快照写入失败（不影响本轮过滤/推送）\n`)
      }
    },

    // g1（条件请求）的进程内状态：只存内存、不落盘——重启/换源后自然回到「无本地副本」，
    // 首轮不带条件头、直接全量拉。字段：
    //   url                 —— 验证码属于哪个 pushUrl（换源后旧码对不上新资源，必须当作无副本）
    //   etag / lastModified —— 上一轮 200 的验证码（ETag 优先，没有才用 Last-Modified）
    //   body                —— 上一轮 200 的内容副本；只为「304 时确实有内容可对号」这条护栏存在
    //                          （304 轮整轮跳过、不读它，也不拿它替代本轮数据）
    _conditionalFetch: { url: '', etag: null, lastModified: null, body: null },

    // g1/S2：上面那份验证码是「在哪个过滤规则指纹下拿到的」。规则指纹变了 ⇒ 缓存的 `_f` 行要重新
    // 评估，而重评估发生在 ingest——304 早退会把它整段跳过去。故下一轮先无条件全量拉一次。
    // 与 _conditionalFetch 同为进程内状态（重启后没有验证码，自然全量拉）。
    _conditionalFilterHash: null,

    // g1/A3：上一轮留下的待办（原因清单，如 `failed:2` / `truncated:1` / `ingest-aborted` / `run-error`）。
    // 非空 ⇒ 下一轮**必须不带条件头全量拉一次**：304 早退跑在 ingest/filter/push 之前，若照常跳过，
    // 「上一轮没推完的消息」要等到内容真变了的那一轮才会重推（违背 SYSTEM_CONTRACT「推送失败不写缓存
    // ⇒ 下次运行重新推送」），而 304 摘要的 failed=0 还会把常驻层的连续失败计数清零、抹平重试节奏。
    _pendingWork: [],
    // g1/A3：本轮强制全量拉（进程内标记；成功全量拉一次后清掉，失败/抛错则留到下一轮）。
    _forceFullFetch: false,
    // g1/A5：周期兜底——即使上游一直 304（或验证码失效但内容在变），也每 N 轮 / 每 30 分钟无条件
    // 全量拉一次。rounds 只累计「真的带了条件头」的轮次，所以「上游永远 304」时它也照样走满。
    _conditionalGuard: { rounds: 0, lastFullAt: Date.now() },

    // g1：一键开关（默认开启）。只认 '0' 关闭——写成 `=== '1'` 会把默认值变成「关」，
    // 等于把新功能默认停用（这正是本次要做的能力）。
    _conditionalEnabled () {
      return process.env.XBK_CONDITIONAL_FETCH !== '0'
    },

    // g1：pushUrl 的安全取值（配置可能是脏值；单测里 createApp 也可能没有 Config.api）
    _conditionalPushUrl () {
      const api = Config && typeof Config === 'object' ? Config.api : null
      return api && typeof api.pushUrl === 'string' ? api.pushUrl : ''
    },

    // g1/A3：记录本轮的「待办」。只影响下一轮要不要强制全量拉，**不改**摘要/退出码口径。
    // `cacheSaved === false` 也计入：判重缓存没记下这批成功记录 ⇒ 下一轮它们仍是「待重推」的活。
    _recordPendingWork ({ failed = 0, truncated = 0, cacheSaved = true, dryRun = false } = {}) {
      // dry-run 按设计不推送、不写缓存：它既不产生新待办（否则每次预演都会污染下一轮），
      // 也**不得清掉既有待办**——待办描述的是「真实轮次没做完的活」，一次预演不该让下一轮
      // 误以为已经做完（连同 _forceFullFetch 一起原样保留）。
      if (dryRun) return this._pendingWork.slice()
      const pending = []
      const failedCount = Number(failed) > 0 ? Number(failed) : 0
      const truncatedCount = Number(truncated) > 0 ? Number(truncated) : 0
      if (failedCount > 0) pending.push(`failed:${failedCount}`)
      if (truncatedCount > 0) pending.push(`truncated:${truncatedCount}`)
      if (cacheSaved === false) pending.push('cache-save-failed')
      return this._setPendingWork(pending)
    },

    // g1/A3：直接设定待办清单（早退/抛错路径用），并同步「下一轮强制全量」标记。
    // 去重：同一原因（如每轮都撞上的 conditional-304）反复追加不会让清单无限增长。
    _setPendingWork (pending) {
      const list = Array.isArray(pending) ? pending.filter(reason => typeof reason === 'string' && reason !== '') : []
      this._pendingWork = [...new Set(list)]
      this._forceFullFetch = this._pendingWork.length > 0
      return this._pendingWork
    },

    // g1/A5：周期兜底是否到期（轮数 / 时间任一先到）。开关关闭时永不触发。
    _conditionalGuardDue () {
      if (!this._conditionalEnabled()) return false
      const guard = this._conditionalGuard
      const roundsLimit = readPositiveIntEnv('XBK_CONDITIONAL_FULL_FETCH_ROUNDS', CONDITIONAL_FULL_FETCH_ROUNDS_DEFAULT)
      const ageLimitMs = readPositiveIntEnv('XBK_CONDITIONAL_FULL_FETCH_MS', CONDITIONAL_FULL_FETCH_MS_DEFAULT)
      return guard.rounds >= roundsLimit || Date.now() - guard.lastFullAt >= ageLimitMs
    },

    // g1/A5：全量拉成功一次 ⇒ 清掉强制标记、把兜底窗口重新计时。
    _markFullFetchDone () {
      this._forceFullFetch = false
      this._conditionalGuard.rounds = 0
      this._conditionalGuard.lastFullAt = Date.now()
    },

    // g1：本轮该带的验证码；开关关闭 / 强制全量 / 换源 / 没有验证码时返回 null（= 不带条件头，等价旧行为）。
    // 空串与非字符串都不算验证码：空的 If-None-Match 会被服务端当通配符判 304 ⇒ 永远看不到新内容。
    _conditionalValidators () {
      if (!this._conditionalEnabled()) return null
      // A3：上一轮留了待办（或护栏要求下一轮全量）⇒ 不带条件头，强制全量拉——只有全量拉才能把
      // 「上一轮没推完的消息」重新拿回来重推。判据同时看清单本身：`_forceFullFetch` 是派生标志，
      // 可能被别处清掉（一次预演轮真的全量拉过就会清），而「有清单 ⇒ 不带条件头」必须独立成立。
      if (this._pendingWork.length > 0) return null
      if (this._forceFullFetch) return null
      const state = this._conditionalFetch
      if (!state || state.url !== this._conditionalPushUrl()) return null
      const etag = typeof state.etag === 'string' ? state.etag : ''
      const lastModified = typeof state.lastModified === 'string' ? state.lastModified : ''
      if (etag) return { etag }
      if (lastModified) return { lastModified }
      return null
    },

    // g1：把 Network.fetchData 的返回值归一成 meta 形状。注入的 Network（旧版本 / 测试替身）会忽略
    // options、直接把数据数组返回 ⇒ 按「全量拉到数据、没有验证码」处理（不误判 304、下一轮自然继续全量拉）。
    _normalizeFetchResult (raw) {
      return raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw
        : { notModified: false, data: raw, etag: null, lastModified: null }
    },

    // g1/A5：304 只有在「本轮确实带了条件头 + 本地有内容副本 + 没有待办」时才是可信的「内容未修改」。
    // 任何一条不满足都不能当「未修改」——尤其是首轮根本没发条件头（validators===null）却回 304 的情形：
    // 那说明上游/代理不按 HTTP 语义办事，静默按「跳过」处理就是永久零推送且 run.log 与正常 304 无法区分。
    _isTrustedNotModified (validators) {
      return Boolean(validators) && Array.isArray(this._conditionalFetch.body) && this._pendingWork.length === 0
    },

    // ③ 抓取：只负责网络取数与「返回必须是数组」的契约校验。
    // 分页/重试/退避参数全在 Network.fetchData 内部（本阶段不复制、不改动）。
    async _runFetch (ctx) {
      const fetchStart = Date.now()
      // g1（条件请求）：上一轮留了验证码就带上条件头（服务端判未修改 ⇒ 本轮跳过）；没有就照旧全量拉，
      // 只顺带把验证码收回来给下一轮用。开关关闭时连 withMeta 都不传——请求与改动前逐字一致。
      const conditionalEnabled = this._conditionalEnabled()
      // 本轮是否「必须不带条件头」（派生自实例标记 + 下面两条判据；dry-run 只影响写回，不改实例标记）。
      let forceFullThisRound = this._forceFullFetch
      // A5：周期兜底到期 ⇒ 本轮无条件全量拉（兜住「上游永远 304 / 验证码失效但内容在变」）。
      if (conditionalEnabled && !this._forceFullFetch && this._conditionalGuardDue()) {
        forceFullThisRound = true
        // g1/S3：dry-run 一律不改 force——它不推送、不写缓存，一条待办也没做掉；置了标记会让
        // 下一真轮凭空全量拉。本轮「不带条件头」由上面的局部变量保证。
        if (!ctx.dryRun) this._forceFullFetch = true
        const guardAge = Math.round((Date.now() - this._conditionalGuard.lastFullAt) / 1000)
        console.warn('⚠️ 条件请求周期兜底到期：本轮无条件全量拉一次（防上游一直 304 / 验证码失效而内容在变）')
        this._writeRunLog(`${this._localStamp()} WARN 条件请求周期兜底到期（已连续 ${this._conditionalGuard.rounds} 轮条件请求、距上次全量 ${guardAge}s）：本轮无条件全量拉一次\n`)
      }
      // A3：上一轮留了待办 ⇒ 本轮强制全量拉。run.log 记下原因，事后能回答「这轮为什么没走 304」。
      // 判据只认清单本身、不要求 `_forceFullFetch` 也为真：那是派生标志，可能被别处提前清掉（例如一次
      // 预演轮真的全量拉过）。预演轮与真轮走同一判据、同一文案——预演也得让人看见「这轮为什么全量拉」。
      if (conditionalEnabled && this._pendingWork.length > 0) {
        console.warn(`⚠️ 上一轮留下待办（${this._pendingWork.join(',')}）：本轮强制全量拉，先把没做完的活做完`)
        this._writeRunLog(`${this._localStamp()} WARN 上一轮留下待办（${this._pendingWork.join(',')}）：本轮强制全量拉（不带条件头）\n`)
      }
      // ② g1/S2：过滤规则指纹变了 ⇒ 本轮不许走 304 早退。304 早退跑在 _runIngest 之前，而「规则变更
      // ⇒ 清 _f 缓存、重新评估之前被过滤的条目」正是在 ingest 里做的：若这轮 304，改动后的规则要等到
      // 上游内容真的变了那一轮才生效（改宽规则后该补推的条目静默漏推）。判据用「上一轮落盘验证码时的
      // 规则指纹」与「本轮生效规则指纹」比对；两者都取得到且有差异才算变化（单元测试直接调 _runFetch
      // 时没有规则维度，不误触发）。
      const filterHash = ctx.rules && typeof ctx.rules.hash === 'string' && ctx.rules.hash !== '' ? ctx.rules.hash : null
      const filterChanged = conditionalEnabled && filterHash !== null &&
        this._conditionalFilterHash !== null && this._conditionalFilterHash !== filterHash
      if (filterChanged) {
        forceFullThisRound = true
        if (!ctx.dryRun) this._forceFullFetch = true
        console.warn(`⚠️ 过滤规则已变更（${this._conditionalFilterHash.slice(0, 8)} → ${filterHash.slice(0, 8)}）：本轮不带条件头全量拉，先让新规则重新评估缓存里的条目`)
        this._writeRunLog(`${this._localStamp()} WARN 过滤规则指纹变化（${this._conditionalFilterHash.slice(0, 8)} → ${filterHash.slice(0, 8)}）：本轮无条件全量拉（不带条件头），避免 304 早退跳过 _f 重评估\n`)
      }
      const validators = forceFullThisRound ? null : this._conditionalValidators()
      const requestOptions = validators ? { conditional: validators } : (conditionalEnabled ? { meta: true } : undefined)
      let fetched = this._normalizeFetchResult(await Network.fetchData(requestOptions))
      // g1/S4：记录「产出成功响应的那次请求是否无条件」——护栏重拉（`{meta:true}`）本身就是一次
      // 无条件全量拉，成功后必须按「全量拉成功」重置兜底窗口；否则 `_conditionalGuard.rounds`
      // 只增不减（`_markFullFetchDone` 曾被 `!validators` 判据挡掉），下一轮立刻又判「兜底到期」，
      // 做一次不必要的全量拉。
      let successWasUnconditional = !validators
      // g1/A5 护栏：不可信的 304 一律不认——最多无条件重拉一次（同一轮不允许循环）。
      // 重拉仍是 304 ⇒ 按协议异常处理（置待办 + 下一轮强制全量 + 抛错走既有告警/退出码路径），
      // 绝不静默按「跳过」处理：那会让「永远 304」的上游变成永久零推送且看起来一切正常。
      if (fetched.notModified === true && !this._isTrustedNotModified(validators)) {
        successWasUnconditional = true
        fetched = this._normalizeFetchResult(await Network.fetchData({ meta: true }))
        if (fetched.notModified === true) {
          const why = validators ? '本地没有内容副本' : '本轮没有携带条件头'
          // g1/S3：dry-run 不留下待办（同 _recordPendingWork 的语义）——它的失败不该让下一真轮
          // 凭空全量拉 + 凭空写待办告警；抛错仍照旧，让预演当场显红。
          if (!ctx.dryRun) this._setPendingWork([...this._pendingWork, 'conditional-304'])
          this._writeRunLog(`${this._localStamp()} WARN 条件请求护栏：上游返回 304 但${why}——不当作「内容未修改」，下一轮强制全量拉\n`)
          const error = new Error(`上游返回 304 但${why}：无法确认内容未修改（本轮按失败处理，下一轮无条件全量拉）`)
          error.code = 'CONDITIONAL_FETCH_304_UNEXPECTED'
          error.failureKind = 'retryable'
          throw error
        }
      }
      ctx.timings.fetchMs = Date.now() - fetchStart
      // A5：带了条件头（304 或 200 都算）⇒ 累计兜底轮次；不带条件头说明本轮就是一次全量拉。
      if (validators) this._conditionalGuard.rounds += 1
      if (fetched.notModified === true) {
        // 内容未变：不 JSON.parse（fetchJson 的 304 分支已跳过解析）、不去重、不写缓存、不推进任何水位
        ctx.reused = true
        ctx.checkpoint('api-fetch-reused', `fetchMs=${ctx.timings.fetchMs}`)
        return
      }
      const xbkdata = fetched.data
      ctx.checkpoint('api-fetch-complete', `items=${Array.isArray(xbkdata) ? xbkdata.length : 'invalid'} fetchMs=${ctx.timings.fetchMs}`)
      ctx.checkpoint('dns-warmup-observed', ctx.warmup.dnsSettled && ctx.warmup.dns ? `ok=${ctx.warmup.dns.ok} elapsedMs=${ctx.warmup.dns.elapsedMs}` : 'pending')
      if (!Array.isArray(xbkdata)) {
      // 接口返回格式异常时不盲跑 for 循环，抛错让调度感知
        throw new Error(`接口返回数据格式异常：期望数组，实际为 ${xbkdata === null ? 'null' : typeof xbkdata}`)
      }
      // 200 且确实是数组：把验证码与内容副本记进进程内状态，供下一轮带上条件头。
      // 服务端没给验证码时两个字段都清空 ⇒ 下一轮退回无条件全量拉（自动降级，不发空条件头）。
      // g1/S1：**dry-run 一律不写这份状态**——预演轮不处理、不缓存消息，若把它看到的「新 ETag +
      // 新内容」存下来，下一真轮带着这个验证码就会 304（上游内容确实没变），把预演看到的那批
      // 消息整轮跳过（真轮首次全量拉才会处理它们）。真轮必须自己拉一次。
      const state = this._conditionalFetch
      if (!ctx.dryRun) {
        state.url = this._conditionalPushUrl()
        state.etag = typeof fetched.etag === 'string' ? fetched.etag : null
        state.lastModified = typeof fetched.lastModified === 'string' ? fetched.lastModified : null
        state.body = xbkdata
        // g1/S2：这份验证码配的是本轮生效的过滤规则指纹——下一轮若指纹变了就必须重新全量拉。
        this._conditionalFilterHash = filterHash
      }
      // A3/A5：真正全量拉到数据 ⇒ 强制标记清掉、兜底窗口重新计时（下一轮可以继续带条件头）。
      // 预演轮（dry-run）**不算**：它不推送、不写缓存，一条待办也没做掉 ⇒ 不得消耗「下一轮强制全量」
      // 的语义。旧实现在这里无条件清标记，于是预演之后的第一真轮首跳又带上 If-None-Match，
      // 只能靠 304 护栏重拉兜底（待办被白吞一跳）。
      // g1/S4：判据是「产出这次成功响应的请求是否无条件」——护栏重拉（validators 非空）同样算一次
      // 全量拉成功，必须重置兜底窗口，否则下一轮立刻又到期、白做一次全量拉。
      if (successWasUnconditional && !ctx.dryRun) this._markFullFetchDone()
      ctx.fetched = xbkdata
    },

    // g1：304 早退——只写一行摘要（带 reused=1 这个可核对标记），其余一切不碰：不解析、不去重、
    // 不写判重缓存/近似去重窗口/日报累计、不推送、不推进任何水位。
    // 为什么仍写摘要行：控制台的「最近运行」与运行历史都按 run.log 摘要行推导，96% 的轮次一行
    // 都不写会让面板显示成「上次运行 N 分钟前」，看起来像停摆。
    // cacheSaved 记 true：本轮没有「推送成功记录」需要落盘，与「全部去重」的轮次同语义；写成 false
    // 会被 classifySummary 判成可重试失败 ⇒ 非零退出码 + 告警（把正常跳过变成故障）。
    _runReused (ctx) {
      const elapsed = ((Date.now() - ctx.runStart) / 1000).toFixed(1)
      const summary = { total: 0, dedup: 0, filtered: 0, truncated: 0, pushed: 0, failed: 0, cacheSaved: true, failures: [], reused: true }
      ctx.summary = summary
      // A3：走到这里必须没有待办（有待办时 _runFetch 会强制全量拉，无条件下仍回 304 则按护栏抛错）。
      // 真出现说明两条防线都被改坏了——至少不能让摘要装作「一切正常」，留一行 WARN 让它可查。
      if (this._pendingWork.length > 0) {
        this._writeRunLog(`${this._localStamp()} WARN 304 跳过轮仍有待办未处理：${this._pendingWork.join(',')}\n`)
      }
      console.log('内容未修改（HTTP 304），本轮跳过：不解析、不去重、不写缓存、不推送')
      this._writeRunLog(`${formatRunSummaryLine({
        stamp: this._localStamp(),
        counters: { total: 0, dedup: 0, filtered: 0, truncated: 0, pushed: 0, failed: 0 },
        elapsed: `${elapsed}s`,
        extras: { reused: 1, dryRun: ctx.dryRun, cachesaved: true }
      })}\n`)
      return summary
    },

    // ③b 摄入 + ④ 去重/全局过滤（合并为一次遍历，顺序保证：校验→归一化→判重）。
    // 读近似去重窗口、读判重缓存、建索引、逐条判重与规则过滤都在这里完成；候选集写入
    // ctx.candidates，本轮全量新数据（含被过滤/近似重复的）写入 ctx.newMessages 供落盘。
    //
    // 早退：判重缓存读取失败时本轮不推送（防重复轰炸）。该分支在旧实现里直接 return 摘要，
    // 这里显式写 ctx.summary 并返回 false，由 _runLocked 映射——不走 finalize（不写缓存/日报）。
    async _runIngest (ctx) {
      const active = ctx.rules.active
      const counters = ctx.counters
      const similarState = ctx.similar
      // 判重缓存名按推送源派生（与判重文件同源）；finalize 落盘也用这一个名字
      const cacheName = MessageStore.getFileName(ctx.config.api.pushUrl)
      ctx.dedupe.cacheName = cacheName
      // 与判重缓存同源命名：一个推送源一份窗口，避免不同来源互相压制（也让测试按 pushUrl 天然隔离）
      const similarPath = path.join(this._cacheDir(), `similar-${cacheName}`)
      similarState.path = similarPath
      similarState.now = Date.now()
      // F3-1：只有确定性损坏（unsafe / tooLarge / 重读后仍解析失败）才会置位并在轮末隔离；
      // replaced / ioError 重读后仍失败只按空窗口处理，绝不 rename。
      const similarWindow = this._readSimilarWindow(similarPath)
      similarState.corrupt = similarWindow.corrupt
      if (similarWindow.status !== 'ok' && similarWindow.status !== 'missing' && similarWindow.status !== 'empty') {
        const detail = similarWindow.status === 'invalid'
          ? `解析失败：${Utils.safeErrorText(similarWindow.error, '未知错误')}`
          : `不可用（${similarWindow.status}）`
        console.warn(`⚠️ 近似去重缓存${detail}，本轮按空窗口处理${similarState.corrupt ? '（确定性损坏，轮末隔离原件并重建）' : '（瞬时读失败，保留原文件、绝不隔离）'}：${similarState.path}`)
      }
      if (similarWindow.status === 'ok') {
        // v3.398 之前的窗口没有档位字段 c，无法判断满减冲突；直接丢弃让窗口自然重建（最坏少拦一次重复）
        // 只要求 c（v3.398 起的行都有）；p/x 缺失按空串处理，升级时不丢最近窗口
        similarState.recent = Similar.pruneRecent(similarWindow.entries.filter(e => e && typeof e.c === 'string'), similarState.now)
      }
      // v3.159：过滤规则哈希比对——规则变更时失效「过滤写入」缓存（改宽过滤后旧条目重新评估/推送，
      // 无需手动清缓存；「推送成功」缓存不受影响，防重复推送）
      // FILTER-01 / RULES-05：哈希除配置字节外还折入「规则实际编译生效」维度
      // （RuleEngine.compileStateOf(compiledRules)：re2 可用性 + 各字段是否真的编译出规则）。
      // 否则同一份配置下 re2 缺失/规则被 ReDoS 守卫丢弃时哈希不变，已打 _f 的条目永不重评、
      // 改宽后静默漏推。该维度随环境稳定，不会每轮清 _f。
      // ③b 规则变更 ⇒ 失效「过滤写入」缓存（覆盖文件损坏时的跳过判据在方法内）。**顺序不变式**：
      // 必须先于下方 MessageStore.readMessages(cacheFilePath) 建判重索引——否则被清掉 _f 的条目
      // 已经进了 cacheIds/墓碑索引，本轮仍被判重跳过，改宽规则后静默漏推（回归用例 ORD-1 锁住这条）。
      this._invalidateFilteredCache({ active, cacheName, filterHash: ctx.rules.hash, dryRun: ctx.dryRun })
      // v3.179：缓存索引化——曾逐条 MessageStore.has()（每条 O(M) findIndex，共 O(N×M)）：
      // 接口异常返回海量数据（maxPerRun 想防的同一场景）时判重卡死——实测 N=2万/M=1万 → 11.6s，
      // 外推 N=10万 → ~60s（cron 长时间挂起）。改为循环前一次性构建缓存三索引（O(M)），
      // 与批内三索引合并判重 → 全程 O(N+M)。三个 Set 与 _findDedupIndex 三条件同构，
      // 等价性由属性测试证明（800 轮含缓存非空场景，0 失配）
      const cacheFilePath = MessageStore.getFilePath(cacheName)
      const cacheMsgs = MessageStore.readMessages(cacheFilePath)
      // F1（P1）：读侧可能已把「坏/超限缓存」改名隔离并重建（只隔离不删除）。旧行为下这种情形走
      // 下面的零推送闸门（run.log ERROR + 告警 + 非零退出码），修复后本轮照常推送——若不留痕，
      // 磁盘上多出的 .corrupt.*.bak 与「未读到的旧身份未落墓碑 ⇒ 可能重推」就成了静默降级。
      // 摘要/退出码口径刻意不动（APP-03 契约：cacheSaved 只说落盘，隔离不等于本轮失败），
      // 只补 run.log 一行 WARN + 控制台告警。
      for (const ev of MessageStore._drainRecoveryEvents()) {
        this._writeRunLog(`${this._localStamp()} WARN 缓存${ev.label}：原件已改名隔离保留为 ${ev.backupPath}（重建 ${ev.recovered} 条、落墓碑 ${ev.dropped} 条；未读到的旧身份可能重推）\n`)
        console.warn(`⚠️ 缓存${ev.label}：原件已隔离保留为 ${ev.backupPath}（重建 ${ev.recovered} 条，判错方向 = 可能重推）`)
      }
      if (MessageStore._readFailed[cacheFilePath]) {
        console.error('缓存读取失败，跳过本轮推送以防重复轰炸')
        // P1（审查 2026-08-15）：此路径曾直接 return undefined——退出码 0 + 零告警 + 零日志，
        // 缓存持续损坏时 cron 每次「绿色成功」却零推送零告警，静默漏推。与 catch 路径同口径可观测：
        // 写 run.log ERROR + 告警（测试默认关 alert 不污染推送计数）+ 返回带失败语义的摘要，
        // 使 classifySummary 判可重试失败 → runSingleEntry 置非零退出码，调度感知失败。
        this._writeRunLog(`${this._localStamp()} ERROR 缓存读取失败，跳过本轮推送（防重复轰炸）${cacheFilePath}\n`)
        try { await this._sendAlert(`缓存读取失败，本轮推送已跳过（防重复轰炸）：${cacheFilePath}`, 'cache-read') } catch (e) { /* 告警失败不阻塞 */ }
        // A3：这是「本轮没做完的活」——判重缓存没读成，上一轮的推送/落盘都可能没到位。
        // 下一轮不许因为上游 304 就把这轮跳过（尤其是 fetched.length===0 时摘要 failed=0 看起来像成功）。
        // g1/S3：dry-run 不写待办（它不推送、不写缓存，一轮读失败不是「没做完的活」；写了会让下一
        // 真轮凭空全量拉 + 凭空告警）。摘要仍如实报 failed，预演当场显红。
        if (!ctx.dryRun) this._setPendingWork(['ingest-aborted'])
        ctx.summary = {
          total: ctx.fetched.length,
          dedup: 0,
          filtered: 0,
          truncated: 0,
          pushed: 0,
          failed: ctx.fetched.length,
          failures: []
        }
        return false
      }
      // 缓存中有 id 条目的 String(id) / 所有有 URL 条目的 validUrl / 无 id 有 URL 条目的 validUrl /
      // 无 id/URL 条目的 anonKey
      const cacheIds = new Set()
      const cacheUrls = new Set()
      const cacheNoIdUrls = new Set()
      const cacheAnonKeys = new Set()
      for (const m of cacheMsgs) {
        const identity = Utils.getMessageIdentity(m)
        if (!identity.valid) continue
        if (identity.kind === 'id') cacheIds.add(identity.idKey)
        if (identity.url) {
          cacheUrls.add(identity.url)
          if (identity.kind === 'url') cacheNoIdUrls.add(identity.url)
        }
        if (identity.kind === 'anon') cacheAnonKeys.add(identity.key)
      }
      // P4（CodeAnt）：并入墓碑身份——字节/条数裁剪丢弃的记录身份仍参与判重，防重放重复推送。
      // 统一走 MessageStore._tombstoneSetsHas（与 has/save/saveBatch 同一判重接口，避免语义漂移）
      // v3.228：批内与跨运行统一使用 getMessageIdentity；保留 id/url 的双向 fallback，
      // 另为无标识数据维护 anonKey 集合，避免各入口各自拼接 url:/id: 键。
      const batchIds = new Set()
      const batchUrls = new Set()
      const batchNoIdUrls = new Set()
      const batchAnonKeys = new Set()
      const diag = this._createFilterDiagnostics(ctx)
      ctx.diag = diag
      const xbkdata = ctx.fetched
      for (const item of xbkdata) {
      // 元素级校验：非对象元素跳过（v3.176：不再计入 filteredCount——「过滤屏蔽」专指规则过滤，
      // 非对象元素有独立「非对象元素」行，曾双计误导诊断）
        if (!Utils.isValidItem(item)) { counters.bad++; continue }
        // 字段归一化：通过安全 getter 读取别名字段，避免脏 getter 破坏整批一致性。
        const categoryName = Utils.safeGet(item, 'catename')
        const categoryAlias = Utils.safeGet(item, 'category_name')
        if (!categoryName && categoryAlias) Utils.safeSet(item, 'catename', categoryAlias)
        const categoryId = Utils.safeGet(item, 'cateid')
        const categoryIdAlias = Utils.safeGet(item, 'category_id')
        if (!categoryId && categoryIdAlias) Utils.safeSet(item, 'cateid', categoryIdAlias)
        const louzhuRegTime = Utils.safeGet(item, 'louzhuregtime')
        if (louzhuRegTime !== undefined && louzhuRegTime !== null && louzhuRegTime !== '') counters.regTime++

        const identity = Utils.getMessageIdentity(item)
        if (!identity.valid) { counters.noIdentity++; continue }
        let dup = false
        if (identity.kind === 'id') {
          dup = cacheIds.has(identity.idKey) || (identity.url && cacheNoIdUrls.has(identity.url)) ||
                       batchIds.has(identity.idKey) || (identity.url && batchNoIdUrls.has(identity.url)) ||
                       MessageStore._tombstoneSetsHas(cacheFilePath, identity)
        } else if (identity.kind === 'url') {
          dup = cacheUrls.has(identity.url) || batchUrls.has(identity.url) ||
                       MessageStore._tombstoneSetsHas(cacheFilePath, identity)
        } else {
          dup = cacheAnonKeys.has(identity.key) || batchAnonKeys.has(identity.key) ||
                       MessageStore._tombstoneSetsHas(cacheFilePath, identity)
        }
        if (dup) { counters.dedup++; continue }
        // 收录进批内索引，字段身份与 MessageStore/saveBatch 完全相同。
        if (identity.kind === 'id') batchIds.add(identity.idKey)
        if (identity.url) {
          batchUrls.add(identity.url)
          if (identity.kind === 'url') batchNoIdUrls.add(identity.url)
        }
        if (identity.kind === 'anon') batchAnonKeys.add(identity.key)
        const explanation = FilterEngine.explainFilter(item, ctx.rules.compiled, active.filter)
        diag.explanations.set(item, explanation)
        if (explanation.passed) {
          // v3.397：与时间窗内已推标题近似重复 → 不再重复推送（仍进 newMessages，按已处理落缓存）
          const titleText = Utils.safeText(Utils.safeGet(item, 'title'), '')
          const contentText = Utils.safeText(Utils.safeGet(item, 'content'), '')
          // v3.410：用 findSimilarTitle 取「和哪一条撞了」——判定与 isSimilarTitle 同一份逻辑
          // （isSimilarTitle ≡ findSimilarTitle !== null），这里不多做任何判断。
          const similarHit = Similar.findSimilarTitle(titleText, similarState.recent.concat(similarState.batch), { now: similarState.now, content: contentText })
          if (similarHit) {
            counters.similar++
            // 拦截明细：只记标题与价格签名（正文/HTML/URL 一律不记）。每轮上限 200 条，
            // 超出只计数不落盘——明细是排障用的旁证，不能因为一轮爆发写成大文件。
            if (similarState.blocked.length < SIMILAR_BLOCKED_MAX_RECORDS) {
              if (!similarState.blockedAt) similarState.blockedAt = this._localStamp()
              similarState.blocked.push({
                at: similarState.blockedAt,
                title: Utils.truncateUtf16(titleText, SIMILAR_BLOCKED_TITLE_MAX),
                // 窗口里存的是归一化标题（原文不入窗口，格式不动），matched 只能是它
                matched: Utils.truncateUtf16(typeof similarHit.t === 'string' ? similarHit.t : '', SIMILAR_BLOCKED_TITLE_MAX),
                price: Similar.priceSignature(titleText) || null,
                mprice: typeof similarHit.p === 'string' && similarHit.p !== '' ? similarHit.p : null
              })
            } else {
              similarState.overflow += 1
            }
            ctx.newMessages.push(item)
            continue
          }
          ctx.candidates.push(item)
          similarState.batch.push({ t: Similar.normalizeTitle(titleText), at: similarState.now, c: Similar.couponRange(titleText), p: Similar.priceSignature(titleText), x: Similar.normalizeContent(contentText) })
          if (explanation.protections.length > 0 || explanation.skipped.length > 0 || diag.includePassed) {
            if (!(diag.records.length < diag.maxDetails && diag.push(item, 'passed', explanation))) {
              diag.drops.passed++
              diag.passedDropItems.add(item) // ⑤ 若随后拒掉，按最终决策改记 filtered
            }
          }
        } else {
          counters.filtered++
          Utils.safeSet(item, '_f', true) // v3.159：过滤写入标记（规则变更时失效）
          const reasonKey = `${explanation.reason.stage}.${explanation.reason.kind}.${explanation.reason.configKey}`
          diag.reasonCounts[reasonKey] = (diag.reasonCounts[reasonKey] || 0) + 1
          if (!(diag.records.length < diag.maxDetails && diag.push(item, 'filtered', explanation))) diag.drops.filtered++
        }
        ctx.newMessages.push(item)
      }
    },

    // ⑤ 只看它（zkt_gjc）过滤 + 过滤诊断汇总落盘。
    // 它是「通过规则过滤之后再按关键词拒掉」的独立步骤，顺序与计数口径（filtered 含这一步）
    // 与旧实现一致；诊断明细的预算/被挤掉计数复用 ingest 建好的同一个收集器。
    async _runFilter (ctx) {
      const active = ctx.rules.active
      const counters = ctx.counters
      const diag = ctx.diag
      let items = ctx.candidates

      // v3.159：接口未提供注册时间字段时 pingbitime 过滤不生效——运行期警告（配置无效不感知）
      const pbCfg = active.filter && active.filter.pingbitime
      const pbText = Utils.safeText(pbCfg, '')
      if (pbCfg !== undefined && pbCfg !== null && pbText.trim() !== '' && ctx.fetched.length > 0) {
        const missing = ctx.fetched.length - counters.regTime
        if (missing / ctx.fetched.length > 0.5) {
          console.warn(`⚠️ 接口返回「louzhuregtime」注册时间字段缺失 ${missing}/${ctx.fetched.length} 条（>50%）——配置的「pingbitime」过滤基本不会生效（接口可能不提供该字段）`)
        }
      }

      // ⑤ 只看它过滤（独立白名单函数，keyword 正则预编译一次）
      const beforeKwd = items.length
      const kw = active.keyword.zkt_gjc
      // R11-1：非字符串 zkt_gjc（对象/数字脏配置）→ 警告并跳过过滤（String 化会把 '[object Object]' 当正则，静默怪行为）
      if (kw !== undefined && kw !== null && typeof kw !== 'string') {
        console.warn(`⚠️ 配置「zkt_gjc」应为字符串，当前为 ${typeof kw}，已忽略只看它过滤`)
      } else if (kw) {
        if (String(kw).trim() === '') {
        // 空白关键词 = 误配置，忽略过滤（避免只推含空格的标题）
          console.warn('⚠️ 配置「zkt_gjc」为空白字符，已忽略只看它过滤')
        } else {
          let kwRe = null
          if (RuleEngine.hasNestedQuantifier(kw)) {
            console.warn('⚠️ 配置「zkt_gjc」的正则含灾难性回溯结构（嵌套量词，或组内交替/无限量词 + 组后重复，如 (a+)+、(a|aa)+），已忽略只看它过滤')
          } else {
          // C1-023：编译闸门本身不抛错（内部 catch 后返回 null），失败原因经 onError 回传；旧实现用一个
          // 空 catch 包住调用，既拿不到唯一失败原因，告警又只剩「无效或环境不支持」——
          // 「正则写错」与「没装 re2」这两种完全不同的处置在日志里无法区分。
            let kwReError = null
            try {
              kwRe = compileUserRegex(kw, 'i', (e) => { kwReError = e })
            } catch (e) {
              kwReError = e // 闸门自身异常（契约外）：同样作为告警原因，不静默吞掉
            }
            if (!kwRe) {
              const reason = Utils.safeErrorText(kwReError, '原因未知').replace(/[\r\n]+/g, ' ').slice(0, 200)
              console.warn(`⚠️ 配置「zkt_gjc」包含无效或当前环境不支持的正则表达式（${reason}），已忽略只看它过滤`)
            }
          }
          if (kwRe) {
          // 只看它过滤：统一走 FilterEngine.whitelistFilter（P2 审查 2026-08-15：消除两套漂移实现——
          // 内联版曾 0/false 标题一律放行、无 4096 长输入截断、无正则缓存；whitelistFilter 均覆盖：
          // 仅 undefined/null/空串视为字段缺失，0/false 参与匹配、完整输入归一化、正则缓存复用）
          // CodeRabbit：单次遍历评估 + 标记被拒项（曾 filter+includes 为 O(n²)），行为等价
            const kept = []
            for (const it of items) {
              if (FilterEngine.whitelistFilter(it, 'title', kw)) {
                kept.push(it)
              } else {
                Utils.safeSet(it, '_f', true) // v3.159：只看它滤掉的同样标记（规则变更失效）
                const whitelistReason = { stage: 'title', kind: 'whitelist', configKey: 'zkt_gjc', rule: kw }
                const reasonKey = `${whitelistReason.stage}.${whitelistReason.kind}.${whitelistReason.configKey}`
                diag.reasonCounts[reasonKey] = (diag.reasonCounts[reasonKey] || 0) + 1
                if (diag.records.length < diag.maxDetails) {
                  const explanation = diag.explanations.get(it) || { protections: [], skipped: [] }
                  const pushed = diag.push(it, 'filtered', {
                    reason: diag.thinReason(whitelistReason),
                    protections: diag.thinReasonList(explanation.protections),
                    skipped: diag.thinReasonList(explanation.skipped)
                  })
                  if (!pushed) {
                    if (diag.passedDropItems.delete(it)) diag.drops.passed--
                    diag.drops.filtered++
                    continue
                  }
                } else {
                  // C1-029：该条若在④已按「通过项被挤掉」记过，这里改记 filtered——最终决策是被
                  // 「只看它」拒掉，两个计数器各记一次会把被挤掉条数算成条目数的两倍。
                  if (diag.passedDropItems.delete(it)) diag.drops.passed--
                  diag.drops.filtered++
                }
              }
            }
            items = kept
          }
        // 非法正则时 kwRe 为 null：items 不过滤，继续正常推送（避免静默清空）
        }
      }
      ctx.candidates = items
      counters.filtered += (beforeKwd - items.length)
      this._writeFilterDiagnostics([
        {
          type: 'run',
          at: this._localStamp(),
          total: ctx.fetched.length,
          dedup: counters.dedup,
          filtered: counters.filtered,
          passed: items.length,
          // 不能从受 maxDetailsPerRun 截断的明细反算，否则汇总会少计。
          byReason: diag.reasonCounts,
          detailCount: diag.records.length,
          // C1-029：本轮明细预算与「被预算挤掉」的分类条数——被截断必须能从文件里看出来。
          detailsBudget: diag.maxDetails,
          detailsDropped: diag.drops
        },
        ...diag.records
      ])
      ctx.checkpoint('data-processed', `items=${items.length} dedup=${counters.dedup} filtered=${counters.filtered} bad=${counters.bad}`)
    },

    // ⑥ 推送准备：单轮上限截断 + 渲染/发送函数（pushOne）与模板/长度口径。
    // 与「真正发」分开是因为截断告警要 await，而发送循环按 push.mode 走顺序/并行两条路径；
    // 两条路径共用同一个 pushOne：成功才写 pushedKeys（落缓存依据），失败只记 ctx.errors。
    async _preparePush (ctx) {
      const config = ctx.config
      const counters = ctx.counters
      const push = ctx.push
      const dryRun = ctx.dryRun
      let items = ctx.candidates
      // v3.129：单次推送上限（防接口异常返回海量 → 推送风暴/8 分钟运行；正常 ~20 条无影响）
      // maxPerRun 必须是正整数；小数先取整可能变成 0（如 0.5），会静默跳过全部推送，非法值统一回退默认
      const maxPerRun = (() => { const v = Utils.num(config.push.maxPerRun, -1); return Number.isInteger(v) && v > 0 ? v : 100 })()
      if (items.length > maxPerRun) {
        counters.truncated = items.length - maxPerRun
        console.warn(`⚠️ 单次待推送 ${items.length} 条超过上限 ${maxPerRun}，只推前 ${maxPerRun} 条（防接口异常推送风暴；调整 Config.push.maxPerRun）`)
        // v3.239：截断告警推送（复用 alert 限频，防轰炸）——静默丢失曾无感知，手机端可及时发现
        // v3.240：await 告警（v3.164 曾修复 fire-and-forget 导致告警 HTTP 未送达被杀，子代理审查发现本轮修复回归该模式）
        // v3.241：文案改为「已暂存待补推」（下轮接口重放时补推，非永久丢弃；子代理审查提示避免误导）
        // P3（审查 2026-08-15）：再修正——截断条目并未暂存（不入缓存、无任何持久化），仅依赖接口下轮重放，
        // 「已暂存」仍会误导用户以为已持久化；改为如实描述「待下轮接口重放时补推」
        if (!dryRun) {
          try { await this._sendAlert(`⚠️ 线报酷截断：单次待推送 ${items.length} 条超上限 ${maxPerRun}，截断 ${counters.truncated} 条待下轮接口重放时补推（防推送风暴）`, 'truncate') } catch (e) { /* 告警失败不阻塞主流程 */ }
        }
        // v3.134：截断掉的不写缓存——否则下次运行去重跳过导致静默丢失（缓存当"已处理"）；下次运行推剩余
        // keyOf 在 ⑥ 才定义，此处用同口径（id 优先 + url 归一）构造截断 key
        push.truncatedKeys = new Set(items.slice(maxPerRun).map(it => Utils.getMessageIdentity(it).key))
        items = items.slice(0, maxPerRun)
      }
      ctx.candidates = items

      // ⑥ 推送（sequential=顺序逐条 / parallel=并行滑动窗口；失败不中断、不写缓存，下次重试）
      const pushModeForProfile = (() => {
      // v3.250：Config.push 缺失/未配置 mode 时 String(undefined) 会产出字面量 "undefined"；
      // 显式回退默认顺序模式，仅用于 push-start 日志（不改变实际推送语义）
        try { const m = config.push && config.push.mode; return (m == null || m === '') ? 'sequential' : String(m) } catch (e) { return '<不可转换值>' }
      })()
      ctx.checkpoint('push-start', `count=${items.length} mode=${pushModeForProfile}`)
      push.startTime = Date.now()
      ctx.timings.preprocessMs = push.startTime - ctx.runStart - (ctx.timings.fetchMs || 0)
      // v3.250：预计算每条 items 的 identity key 并缓存（含 newMessages 惰性缓存），
      // keyOf 复用，避免 getMessageIdentity 对同一对象反复重算（pushedKeys/itemsKeys/toCache 均调用）
      const itemKeyCache = new Map(items.map(it => [it, Utils.getMessageIdentity(it).key]))
      const keyOf = (it) => {
        if (!itemKeyCache.has(it)) itemKeyCache.set(it, Utils.getMessageIdentity(it).key)
        return itemKeyCache.get(it)
      }
      // domain 去尾斜杠后与相对路径统一拼接（避免 'https://x.com//rel' 双斜杠）
      // R2：非字符串 domain（脏配置）→ 空串 baseUrl（相对路径不拼前缀，避免 .replace 崩溃）
      const baseUrl = (typeof config.domain === 'string') ? trimTrailingSlashes(config.domain.trim()) : '' // v3.158: trim
      // url 类型防御：非字符串(null/undefined/对象/数字)视为无链接——避免 .includes 崩溃或 [object Object]
      // 与 htmlToMarkdown 的 content_html 口径一致（非字符串视为空）
      const urlOf = (it) => {
        const u = Utils.safeUrl(it && it.url)
        if (!u) return ''
        // 含协议或协议相对(//)不拼前缀；相对路径拼 domain（补斜杠）
        return (u.includes('://') || u.startsWith('//') ? u : baseUrl + (u.startsWith('/') ? u : '/' + u))
      }
      const pushedKeys = push.pushedKeys
      const failureInfos = ctx.errors
      const readItemField = (item, field) => {
        try { return item && item[field] } catch (e) { return undefined }
      }
      // v3.250：日志边界——超长字段值（脏数据/整段内容/大对象 JSON）原样入日志会撑爆日志行；
      // 与推送内容截断同口径，仅限制日志显示长度，不影响实际推送内容
      const ITEM_LOG_MAX = 100
      // APP2-07：stdout 回显专用的控制字符清洗（U+0000–U+001F、U+007F → 空格）——青龙任务日志
      // 按行解析，接口返回的 title/catename 含 \n 或 ANSI ESC 可伪造日志行；推送正文不经此函数
      // （safeText 不动，推送内容保留换行）。
      // eslint-disable-next-line no-control-regex -- 控制字符清洗本身就需要匹配控制字符（白名单式替换）
      const stripLogControl = (text) => text.replace(/[\u0000-\u001F\u007F]/g, ' ')
      const itemLogText = (item, field, fallback = '') => {
        const text = Utils.safeText(readItemField(item, field), fallback)
        const safe = typeof text === 'string' ? stripLogControl(text) : text
        return typeof safe === 'string' && safe.length > ITEM_LOG_MAX ? Utils.truncateUtf16(safe, ITEM_LOG_MAX) : safe
      }

      // 推送模板（v3.68 可配置）：非法/缺失回退默认（默认值与历史硬编码完全一致，现有测试锁定）
      const titleTpl = (typeof config.template.title === 'string' && config.template.title) ? config.template.title : '【{分类名}】{标题}'
      const contentTpl = (typeof config.template.content === 'string' && config.template.content) ? config.template.content : '{Markdown内容}'
      // 推送截断长度（v3.69 可配置）：非正数/非数字回退默认（负数会让 slice(0,-1) 误截尾字符）
      const titleMax = (() => { const v = Math.floor(Utils.num(config.push.titleMax, 100)); return v > 0 ? v : 100 })()
      const contentMax = (() => { const v = Math.floor(Utils.num(config.push.contentMax, 3000)); return v > 0 ? v : 3000 })()
      const preview = ctx.preview

      // 单条推送（两种模式共用）：成功返回 {ok:true} 并记录；失败警告且不写缓存(下次重试)
      // APP-06：渲染段（safeObjectCopy/urlOf/Formatter.tuisong_replace/sanitizeSurrogates/
      // truncateUtf16/链接保留 + dry-run preview）与发送段一样受 try 保护——渲染期异常按「单条
      // 推送失败」处理（警告、不写缓存、下次重试），不再冒泡中止整轮：并行模式 Promise.all 会
      // 整体 reject，saveBatch 根本不执行，本轮所有新数据都会漏写缓存。
      const pushOne = async (item, notifyModule) => {
        let text = ''
        let desp = ''
        try {
          // 推送内容截断：避免超长标题/内容被推送 API 拒绝（长度可配置，默认 100/3000）
          // 用 UTF-16 安全截断（不切断 emoji 代理对）
          // R9：title/content 非字符串（对象等脏数据）→ 空标题占位/空内容（避免 '[object Object]' 泄漏）
          const pushItem = {
            ...Utils.safeObjectCopy(item),
            url: urlOf(item),
            // v3.110：孤立代理清洗（encodeURIComponent 对孤立代理抛 URIError → 推送失败）
            // R9/审查9-C 语义保留：非字符串或空串 title → (无标题) 占位；content 空串置空
            title: (() => {
              const value = readItemField(item, 'title')
              return Utils.truncateUtf16(Utils.sanitizeSurrogates(typeof value === 'string' && value !== '' ? value : '(无标题)'), titleMax)
            })(),
            content: (() => {
              const value = readItemField(item, 'content')
              return Utils.truncateUtf16(Utils.sanitizeSurrogates(typeof value === 'string' ? value : ''), contentMax)
            })()
          }
          // C1-010：只对「要转 Markdown」的渲染做有界前缀（{Html内容} 原样发 HTML，截前缀会丢内容）。
          const renderItem = contentTpl.includes('{Html内容}') ? pushItem : this._boundMarkdownHtml(pushItem, contentMax)
          // 标题兜底截断（v3.70）：text 由「分类名+标题」拼接，分类名超长时整体可超 titleMax——
          // 与 desp 同口径，titleMax 语义统一为「推送标题最终长度上限」
          text = Utils.truncateUtf16(Formatter.tuisong_replace(titleTpl, renderItem), titleMax)
          // desp 兜底截断：contentMax 统一作用于推送内容最终长度（v3.69 修复——原只截断 {内容} 字段，
          // {Markdown内容} 走 content_html 转换从不截断，超长 HTML 会撑爆推送 API）
          // v3.110：desp 也清洗孤立代理（content_html 可能含脏代理）
          const rawDesp = Formatter.tuisong_replace(contentTpl, renderItem)
          const rawClean = Utils.sanitizeSurrogates(rawDesp)
          desp = Utils.truncateUtf16(rawClean, contentMax)
          // v3.539：默认模板把正文同时放进 {Html内容} 与 data-clipboard-text="{纯文本内容}"，desp
          // 长度约翻倍，contentMax 切点会落进 <copy data-clipboard-text="…"> 属性内部——按钮与
          // </copy> 一起消失，还留下未闭合属性。截断后按剩余预算重建完整标签，预算不足则整段省略。
          if (typeof Formatter.fitTrailingCopyTag === 'function') {
            desp = Formatter.fitTrailingCopyTag(rawClean, desp, contentMax)
          }
          // v3.152：长内容截断曾把尾部"原文链接"截掉（用户看不到链接）——检测并保留
          const safePushUrl = Utils.safeUrl(pushItem.url)
          if (rawClean.includes('原文链接') && !desp.includes('原文链接') && safePushUrl) {
            const link = `原文链接：[${safePushUrl}](<${safePushUrl}>)`
            // 链接本身超过 contentMax 时不保留（尊重截断配置）；否则内容截短补链接（仍 ≤ contentMax）
            // v3.177：边界修正——link 接近 contentMax 时 contentMax-link-2 曾 ≤0，truncateUtf16 对非正
            // max 返回原串 → desp 全量+链接显著超限（系统验证反证 #3）；改为「链接+分隔符完整容纳
            // 才补」+ keep≥1 保证总长 ≤ contentMax（link+2 == contentMax 时 keep=0 会触发上述缺陷）
            if (link.length + 2 < contentMax) {
              const keep = contentMax - link.length - 2
              let body = Utils.truncateUtf16(desp, keep)
              // v3.539：链接补回前的二次截断同样可能切进 copy 标签（自定义模板把链接排在按钮之后时
              // 才会走到这里）；先在 keep 预算内把按钮复原/省略，再拼链接，标签与链接都不残缺。
              if (typeof Formatter.fitTrailingCopyTag === 'function') {
                body = Formatter.fitTrailingCopyTag(desp, body, keep)
              }
              desp = body + '\n\n' + link
            }
          }
          // v3.539：纯图片帖（content_html 只有图片、content 为空）⇒ `{纯文本内容}` 是空串，默认模板会
          // 渲染出 `data-clipboard-text=""` 的死按钮（生产缓存 10k 条中 1143 条、11.4%）。desp 最终形态
          // 确定后整段删掉该按钮（连同前导 `<br>`）；只删不改，长度只会变短，contentMax 上限仍成立。
          // 放在 v3.152 链接补回之后：补链只会加文本、不会凭空生出空值按钮，最后统一收口一次。
          if (typeof Formatter.stripEmptyCopyTag === 'function') {
            desp = Formatter.stripEmptyCopyTag(desp)
          }
          if (preview(text, desp)) return { item, ok: false, preview: true }
        } catch (e) {
          // 非 Error 兜底（R1）：与发送段同口径，内容渲染异常不得中止整轮推送
          const failure = summarizeError(e)
          failureInfos.push(failure)
          console.log(`⚠️ 推送失败（内容渲染异常，不写入缓存，下次运行重试）: ${itemLogText(item, 'title', '(无标题)')}【${itemLogText(item, 'catename')}】 ${failure.message || Utils.safeText(e)}`)
          return { item, ok: false, failure }
        }
        try {
          const sent = await Pusher.send(text, desp, notifyModule)
          pushedKeys.add(keyOf(item))
          // v3.159：推送成功 → 清除过滤写入标记（否则 _f 随对象写回缓存，下次规则变更又误清）
          // 标记属性异常不能把已送达消息改判为失败；即使无法删除，后续缓存仍按成功处理。
          try { delete item._f } catch (e) { /* 非可配置脏属性不影响已成功推送 */ }
          return { item, ok: true, sent }
        } catch (e) {
        // 非 Error 兜底（R1）：notify 抛字符串等非 Error 时避免 e.message undefined（与 v3.31/73/81 口径一致）
          const failure = summarizeError(e)
          failureInfos.push(failure)
          console.log(`⚠️ 推送失败（不写入缓存，下次运行重试）: ${itemLogText(item, 'title', '(无标题)')}【${itemLogText(item, 'catename')}】 ${failure.message || Utils.safeText(e)}`)
          return { item, ok: false, failure }
        }
      }
      push.keyOf = keyOf
      push.urlOf = urlOf
      push.itemLogText = itemLogText
      push.pushOne = pushOne
    },

    // ============================================================
    // 📦 攒批（v3.549 · xbk-batch）
    // ============================================================
    // 运行时按缓存目录缓存一份：配置按 (mtime,size,ino) 签名缓存、状态每次读盘（几 KB）。
    // 关闭时这里只会读到 enabled=false 就返回，不碰状态文件、不写任何东西。
    _batchRuntime () {
      const dir = this._cacheDir()
      if (this._batchRuntimeCache && this._batchRuntimeCache.dir === dir) return this._batchRuntimeCache
      try {
        const runtime = Batch.createRuntime({
          dir,
          // 测试可注入时钟（v3.550 #6）：不注入时 createRuntime 自己用 Date.now()。
          // 旧实现 app 侧恒用真实时钟，集成用例在 03:00 CST 跑就会撞上夜间静默（65/1 抖动）。
          // 用闭包转发（而不是直接传函数引用）：测试可以在同一 runtime 生命周期内改 app._batchNow 推进时间。
          now: typeof this._batchNow === 'function' ? () => this._batchNow() : undefined,
          log: (line) => console.log(line),
          send: (title, html) => Pusher.send(title, html)
        })
        // 缓存目录变了：旧 runtime 的 ticker 必须停掉，否则它会继续对着旧目录发送。
        if (this._batchTicker && this._batchTicker.runtime !== runtime) {
          try { this._batchTicker.ctl.stop() } catch (e) { /* 已停 */ }
          this._batchTicker = null
        }
        this._batchRuntimeCache = runtime
        return runtime
      } catch (e) {
        this._batchRuntimeCache = null
        console.warn(`⚠️ 攒批初始化失败（本轮按逐条推送处理）：${Utils.safeErrorText(e, '未知错误')}`)
        return null
      }
    },

    // v3.554（审查掉回 #2）：快轮询必须挂在**真正入队的那个进程**里。
    // 旧实现只有独立进程 `--watch` 起 ticker，而内存镜像只在本进程内同步 ⇒ 独立 --watch
    // 看不到 app 入队的条目（镜像永远是 empty），一条都发不出去；文档却说 systemd 跑 --watch 就够。
    // 现在由 app 进程（控制台/青龙的常驻入口）在第一次看到「攒批开启」时启动自己的 ticker：
    //   · 未到点仍只做纯内存比较（0 次 fs 读、不拿锁），到点才走 maybeFlush；
    //   · 入队/发送用的是同一个 runtime 实例，镜像天然同步（enqueue/withState 里 syncMirror）；
    //   · 本进程正在跑一轮（抓取/入队/推送）时 shouldTick 返回 false，避免快轮询与入队抢批锁。
    _ensureBatchTicker (runtime, view) {
      if (!runtime || !view || view.enabled !== true) return null
      if (this._batchTicker && this._batchTicker.runtime === runtime) return this._batchTicker
      const intervalMs = view.config && Number.isInteger(view.config.tickIntervalMs) ? view.config.tickIntervalMs : undefined
      const ctl = runtime.startTicker({
        intervalMs,
        shouldTick: () => this._batchRunActive !== true,
        onSent: (res) => {
          const result = res && res.result ? res.result : {}
          console.log(`📤 攒批已发送（快轮询）：${result.count} 条线报 / ${result.messages} 条消息（${Batch.reasonText(result.reason)}）`)
        },
        onError: (e) => {
          const message = (e && e.message) || String(e)
          this._reportBatchFailure({ message, remaining: '?' }).catch(() => {})
        }
      })
      this._batchTicker = { runtime, ctl, intervalMs: ctl.intervalMs }
      console.log(`⏱️ 攒批快轮询已启动：每 ${ctl.intervalMs} ms 一轮（与上游抓取解耦，未到点 0 次 fs 读）`)
      return this._batchTicker
    },

    // 攒批发送失败：条目不丢（保留在 state 里下次重试），但要响亮——run.log ERROR + 限频告警。
    // v3.550 #10：文案统一经 summarizeError 脱敏（sender 异常里常带 appToken/token），
    // 与 scripts/xbk-batch.js 写 lastError/日志的口径一致；result.message 已是脱敏过的，再抹一次是幂等的。
    async _reportBatchFailure (result) {
      const raw = (result && (result.message || (result.error && result.error.message))) || '未知错误'
      const message = summarizeError(new Error(String(raw))).message.slice(0, 300)
      const remaining = Number.isFinite(result && result.remaining) ? result.remaining : '?'
      this._writeRunLog(`${this._localStamp()} ERROR 攒批发送失败（${remaining} 条保留待重试）：${message.replace(/[\r\n]+/g, ' ').slice(0, 300)}\n`)
      try { await this._sendAlert(`⚠️ 攒批推送失败（${remaining} 条待发，下次自动重试）：${message}`, 'batch-flush') } catch (e) { /* 告警失败不阻塞主流程 */ }
    },

    // 每轮固定检查：到点（时间/条数/07:00 夜间补发）就发。与抓取结果无关，304 轮也照查。
    async _runBatchTick (ctx) {
      if (ctx.dryRun) return
      const runtime = this._batchRuntime()
      if (!runtime) return
      if (runtime.isDisabled()) return
      // v3.566：把本轮生效的关键词白名单 / 默认层交给批处理运行时（重判与入队过滤同口径）。
      if (typeof runtime.setFilterContext === 'function' && ctx.config) {
        runtime.setFilterContext({ keyword: ctx.config.keyword, defaults: ctx.config.filter })
      }
      let view
      try {
        view = runtime.status()
      } catch (e) {
        console.warn(`⚠️ 攒批状态读取失败（本轮不发送）：${Utils.safeErrorText(e, '未知错误')}`)
        return
      }
      if (!view.enabled) return
      // v3.554（审查掉回 #2）：攒批开启时由 app 进程自己起快轮询——条目就是在这个进程里入队的，
      // 镜像天然同步；独立进程 --watch 只作调试口（见 XBK_BATCH.md 部署一节）。
      this._ensureBatchTicker(runtime, view)
      for (const err of view.configErrors) console.warn(`⚠️ 攒批配置不合法：${err}`)
      let result
      try {
        result = await runtime.maybeFlush()
      } catch (e) {
        await this._reportBatchFailure({ message: summarizeError(e).message, remaining: view.pending })
        return
      }
      if (result.sent) {
        console.log(`📤 攒批已发送：${result.count} 条线报 / ${result.messages} 条消息（${Batch.reasonText(result.reason)}）`)
      } else if (result.error) {
        await this._reportBatchFailure(result)
      }
    },

    // 推送阶段的攒批分支。返回 true = 已接管（调用方不得再走逐条推送）；false = 攒批关闭，走原路径。
    // 需求⑧：enabled=false 时这一分支在读完配置那一行就返回，原逐条推送路径（含日志/顺序/并行/间隔）
    // 一行都不执行改动。
    async _runBatchPush (ctx) {
      const runtime = this._batchRuntime()
      if (!runtime) return false
      if (runtime.isDisabled()) return false
      if (typeof runtime.setFilterContext === 'function' && ctx.config) {
        runtime.setFilterContext({ keyword: ctx.config.keyword, defaults: ctx.config.filter })
      }
      let view
      try {
        view = runtime.status()
      } catch (e) {
        console.warn(`⚠️ 攒批状态读取失败（本轮按逐条推送）：${Utils.safeErrorText(e, '未知错误')}`)
        return false
      }
      if (!view.enabled) return false
      // 下面是攒批开启后的唯一路径：先按原实现做预处理（maxPerRun 截断、身份键、keyOf/urlOf）。
      await this._preparePush(ctx)
      const items = ctx.candidates
      if (ctx.dryRun) {
        console.log(`📦 攒批（dry-run）：本轮 ${items.length} 条只预览不入队（当前待发 ${view.pending} 条，${Batch.reasonText(view.nextReason)}）`)
        ctx.push.success = items.length
        return true
      }
      if (items.length > 0) {
        const baseUrl = (typeof ctx.config.domain === 'string') ? trimTrailingSlashes(ctx.config.domain.trim()) : ''
        let queued
        // 临界区可能正被另一个入口（cron --tick / 手动 --flush-now）的发送占着：短暂等待再试，
        // 避免「发送中的那几秒恰好跑一轮」被当成入队失败。仍拿不到锁时按「本轮跳过」处理
        // （不写缓存 ⇒ 下轮接口重放时重新入队，不丢条目、也不会假报推送失败）。
        for (let attempt = 1; attempt <= 6; attempt++) {
          try {
            queued = runtime.enqueue(items, { baseUrl })
          } catch (e) {
            queued = { ok: false, error: e }
          }
          if (!queued || queued.ok === true || queued.busy !== true) break
          if (attempt < 6) await delay(500)
        }
        if (queued && queued.ok !== true && queued.busy === true) {
          // v3.550 #3：拿不到临界区**不得假报成功**。旧实现计 success 且不写 pushedKeys——
          // 下一轮若接口回 304 就整轮跳过，这批条目既没入队也不会被重抓，等于静默丢失。
          // 现在按失败收尾（success 不增、不写判重缓存、ctx.errors 记一条），并登记 pendingWork：
          // 下一轮强制全量拉（不带条件头），保证条目被重新抓到并入队。
          console.warn(`⏸️ 攒批正忙（另一处正在发送），本轮 ${items.length} 条未入队：不写缓存，下一轮强制全量重抓`)
          this._setPendingWork([...this._pendingWork, 'batch-lock-busy'])
          ctx.errors.push(summarizeError(new Error('攒批临界区被占用（另一处正在发送），本轮未入队')))
          return true
        }
        const counts = (queued && queued.result) || {}
        if (queued && queued.ok !== true && queued.partial === true) {
          // v3.551 #1：撞待发硬上限（1000/5000 条）时 enqueue 只收下了一部分。旧实现把整批
          // candidates 都写进 pushedKeys、计 success，没进队的那几条永久丢（下轮 304 直接跳过），
          // 日志还写「条目不丢」。现在只为 acceptedIndexes 里的条目写判重缓存、按已受理条数计成功，
          // capped 计入失败并登记 pendingWork —— 下一轮强制全量重抓，被上限挡掉的条目还有机会入队。
          const accepted = Array.isArray(counts.acceptedIndexes) ? counts.acceptedIndexes : []
          for (const index of accepted) {
            const item = items[index]
            if (item) ctx.push.pushedKeys.add(ctx.push.keyOf(item))
          }
          const capped = Number.isFinite(counts.capped) ? counts.capped : items.length - accepted.length
          ctx.push.success = accepted.length
          this._setPendingWork([...this._pendingWork, 'batch-capped'])
          ctx.errors.push(summarizeError(new Error(`攒批待发已达硬上限 ${Batch.MAX_PENDING} 条：本轮 ${capped} 条未入队（下轮强制全量重抓）`)))
          console.warn(`⚠️ 攒批待发已达硬上限 ${Batch.MAX_PENDING} 条：本轮 ${capped} 条未入队（不写判重缓存，按失败计；下轮强制全量重抓），已入队 ${accepted.length} 条`)
        } else if (!queued || queued.ok !== true) {
          // 入队失败 = 这批没被受理：不写缓存（下轮接口会重放），本轮按失败收尾（退出码非 0）。
          // v3.550 #2：状态落盘失败也走这条（enqueue 返回 ok:false / persisted:false），
          // 绝不再「内存里成功、重启即丢」。
          const failure = summarizeError((queued && (queued.error || (queued.lock && queued.lock.error))) || new Error('攒批状态写入失败'))
          ctx.errors.push(failure)
          console.warn(`⚠️ 攒批入队失败（${items.length} 条不写缓存，下轮重试）：${failure.message || Utils.safeErrorText(queued && queued.error, '状态写入失败')}`)
          return true
        } else {
          // 受理 = 已处理：写进判重缓存，避免下轮重复抓到同一批；条目本身已落在 batch.state.json。
          for (const item of items) ctx.push.pushedKeys.add(ctx.push.keyOf(item))
          ctx.push.success = items.length
        }
        const pending = Number.isFinite(counts.pending) ? counts.pending : view.pending
        const hourly = view.config.hourlyEnabled
          ? `每小时 ${view.config.hourlyMinute} 分 ${String(view.config.hourlySecond).padStart(2, '0')} 秒`
          : ''
        const early = view.config.earlyStartMinute !== view.config.earlyEndMinute
          ? `每小时 ${view.config.earlyStartMinute} 分提前释放（${view.config.earlyEndMinute} 分恢复）`
          : ''
        const rule = [view.config.timeEnabled ? `时间 ${view.config.timeMinutes} 分钟` : '', view.config.countEnabled ? `条数 ${view.config.count}` : '', hourly, early].filter(Boolean).join(' / ')
        console.log(`📦 攒批：本轮 +${Number.isFinite(counts.added) ? counts.added : 0} 条（待发 ${pending} 条，${rule || '无触发条件'}）`)
      }
      let result
      try {
        result = await runtime.maybeFlush()
      } catch (e) {
        await this._reportBatchFailure({ message: summarizeError(e).message, remaining: view.pending + items.length })
        return true
      }
      if (result.sent) {
        console.log(`📤 攒批已发送：${result.count} 条线报 / ${result.messages} 条消息（${Batch.reasonText(result.reason)}）`)
      } else if (result.error) {
        await this._reportBatchFailure(result)
      }
      return true
    },

    // ⑥ 推送：等通知模块加载完成，按 push.mode 顺序或并行发送。
    // 推送顺序、失败不中断、间隔语义（per-worker）全部沿用旧实现；成功日志按数据顺序输出。
    async _runPush (ctx) {
      // v3.549（xbk-batch）：攒批模式接管推送阶段。关闭时返回 false —— 下面原有的逐条推送路径
      // 一行都不改（需求⑧「关闭后行为与现在逐字一致」）。
      if (await this._runBatchPush(ctx)) return
      const config = ctx.config
      const push = ctx.push
      await this._preparePush(ctx)
      // 截断在本阶段内完成（_preparePush 会改写 ctx.candidates）——必须在它之后取候选集，
      // 否则会把已截断的条目也发出去（TR-1 回归用例锁这条）。
      const items = ctx.candidates
      // v3.223：推送模块（含 got）已与接口并行加载，首推前确保完成（接口快时最多等剩余加载时间）
      // APP2-04（已知缺口，未收紧）：dry-run 仍在此 await getNotify()，且上方预热 Promise 也调用
      // getNotify()，故 dry-run 依旧依赖推送模块可加载（.then 内只是跳过 DNS/TLS 预热）。改为按需
      // 加载需同步重排预热 Promise/checkpoint/PROFILE3 摘要（notifyModule 也可能为 null），留待专门变更。
      const notifyModule = await getNotify()
      ctx.checkpoint('notify-module-loaded')

      let successCount = 0
      const pushResults = push.results
      // C1-017：并行/顺序两条循环的**共用**口径（成功日志、成功计数、补位间隔）收敛到一处。
      // 旧实现里每个分支各写一遍控制台文案、`successCount` 口径与 `pushInterval` 解析——文案改一处
      // 就漂移（并行分支曾漏掉 `!r.preview` 的等价改写），间隔语义也容易只改一边。
      // per-worker 语义保留：并行分支每完成一条（且还有待推条目）等一次间隔，全局速率 =
      // parallelLimit × interval；顺序分支每条之后都等（含最后一条，与旧行为逐字一致）。
      const pushInterval = Utils.num(Config.timing.pushInterval, 0)
      const waitPushSlot = async () => { if (pushInterval > 0) await delay(pushInterval) }
      // 成功才打日志并计数：preview/失败都不算成功（旧并行分支 `r.ok && !r.preview` 的 !preview 恒真）。
      const logPushed = (r) => {
        if (!r || !r.ok) return 0
        console.log(`发现到新数据：${push.itemLogText(r.item, 'title', '(无标题)')}【${push.itemLogText(r.item, 'catename')}】${push.urlOf(r.item)}`)
        return 1
      }
      // push.mode 非法值提示（防静默降级：用户配 'PARALLEL' 等会按顺序执行）
      if (config.push && config.push.mode && config.push.mode !== 'sequential' && config.push.mode !== 'parallel') {
        console.warn(`⚠️ 配置「push.mode」值无效：「${ctx.safeConfigText(config.push.mode)}」（应为 sequential/parallel），已按顺序模式执行`)
      }
      if (config.push && config.push.mode === 'parallel') {
      // 并行推送：滑动窗口限并发；任意一条完成后立即补下一条。
      // parallelLimit 防御：夹取口径只在 resolveParallelWindow（取整（0.5 取 0 后回退 1）、0/负数按消息总数、硬性上限 50）。
        const limit = resolveParallelWindow(config.push.parallelLimit, items.length)
        const results = new Array(items.length)
        let nextIndex = 0
        const worker = async () => {
          while (true) {
            const index = nextIndex++
            if (index >= items.length) return
            results[index] = await push.pushOne(items[index], notifyModule)
            // 保留可配置的补位间隔（per-worker 语义：每个 worker 完成一条后等 pushInterval 再补下一条，
            // 并行全局速率 = parallelLimit × interval；已知取舍，量小+重试兜底不改），pushInterval=0 即完成即补。
            if (nextIndex < items.length) await waitPushSlot()
          }
        }
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
        pushResults.push(...results)
        // 按原顺序输出成功日志（并发完成顺序不定，日志保持数据顺序）
        for (const r of results) successCount += logPushed(r)
      } else {
      // 顺序推送（默认）：逐条 await；仅在显式配置正间隔时等待。
        for (const item of items) {
          const r = await push.pushOne(item, notifyModule)
          pushResults.push(r)
          successCount += logPushed(r)
          await waitPushSlot()
        }
      }
      push.success = successCount
      ctx.checkpoint('push-complete', `success=${successCount} failed=${items.length - successCount}`)
      if (PROFILE3 && notifyModule && typeof notifyModule.printWxPusherProfileSummary === 'function') {
        notifyModule.printWxPusherProfileSummary()
      }
    },

    // ⑦ 收尾：写缓存（只收录「被过滤的」+「推送成功的」）、近似去重窗口、通道健康、
    // 统计与 profile、run.log 摘要行、脏数据告警、运行日报，最后返回本轮摘要。
    async _runFinalize (ctx) {
      const config = ctx.config
      const counters = ctx.counters
      const push = ctx.push
      const similarState = ctx.similar
      const items = ctx.candidates
      const keyOf = push.keyOf

      // ⑦ 写缓存：只收录「被过滤的数据」+「推送成功的数据」
      //    推送失败的排除在外 → 下次运行重新推送（避免消息永久丢失）
      const channelSuccessful = new Set()
      const channelFailures = []
      const recordChannelOutcome = (result) => {
        if (!result) return
        const sent = result.sent
        if (sent && Array.isArray(sent.successfulChannels)) {
          for (const channel of sent.successfulChannels) channelSuccessful.add(channel)
        }
        if (sent && Array.isArray(sent.failures)) channelFailures.push(...sent.failures)
        if (result.failure) {
          // APP2-03 / C1-015：result.failure 的来源是 summarizeError(e)（xbk_failure_policy.js）。
          // 「全部通道失败」在投递层是**抛错**（xbk_sendNotify_slim.js 的 `okCount === 0` ⇒
          // ALL_CHANNELS_FAILED，错误对象挂 failures=[逐通道失败]），所以这时 sent 恒不存在，
          // 下面这段 failure.failures 是这类失败**唯一**能进 _updateChannelHealth 通道健康统计的
          // 入口（sent.failures 那条路走不到）。旧注释称整段「分支不可达」并据此保留了一段
          // 死分支——按那个论证删代码会把这条在跑的路一起删掉，健康统计从此静默漏记整轮全通道失败。
          // 真正不可达的只有 successfulChannels 半边：summarizeError 只透出 code/name/statusCode/
          // providerCode/channel/message/failureKind/failures（不拷贝 successfulChannels），且
          // okCount===0 路径上该数组恒为空；即便日后透出也**不该**记成功（会把「全部失败」记成
          // 「部分成功」并污染健康统计）⇒ 该半边已删除，不再保留会被误读为可删死代码的形态。
          const failedChannels = result.failure.failures
          if (Array.isArray(failedChannels)) {
            channelFailures.push(...failedChannels)
          } else if (result.failure.code === 'ALL_CHANNELS_FAILED') {
          // 聚合失败的载荷就是 error.failures，摘要里缺失说明摘要链路被改坏：此时健康统计会静默
          // 漏掉整轮失败（不报警、不累计），必须响亮而不是当作「没有失败通道」吞掉。
            console.warn('⚠️ 全通道失败的摘要缺少 failures 明细（摘要链路异常），本轮通道健康统计将漏记这些通道')
          }
        }
      }
      for (const result of push.results) recordChannelOutcome(result)
      // 健康观测在成功缓存持久化后执行；其自身失败被完全隔离：绝不改变推送成功语义。
      const itemsKeys = new Set(items.map(keyOf))
      // v3.134：排除截断未推的（下次运行推剩余，防静默丢失）
      const toCache = ctx.dryRun
        ? []
        : ctx.newMessages.filter(m => !push.truncatedKeys.has(keyOf(m)) && (!itemsKeys.has(keyOf(m)) || push.pushedKeys.has(keyOf(m))))
      const cacheStart = Date.now()
      // APP-03：落盘结果必须可观测——saveBatch 的返回值（xbk_message_store.js 已随 B8 改为
      // 返回 true/false）此前被丢弃，缓存落盘失败时摘要与退出码仍报成功，运维看不到「本轮
      // 推送成功但成功记录没落盘」（下次运行会重推）。这里接住失败并写 run.log 告警；
      // result.cacheSaved 同时进摘要（false 表示本轮缓存未落盘）。
      // APP-03 返工：不得给 cacheSaved 预设初值——下方 try 的成功分支与 catch 分支都必然赋值
      // （saveBatch 抛错走 catch → false），预设的 `= true` 是死存储（CodeQL js/useless-assignment-to-local
      // 实测命中：The initial value of cacheSaved is unused, since it is always overwritten）。
      // 去掉初值不改语义：两分支覆盖后读取点（下方告警与摘要）拿到的仍是真实落盘结果。
      let cacheSaved
      try { cacheSaved = MessageStore.saveBatch(toCache, ctx.dedupe.cacheName) !== false } catch (e) { cacheSaved = false } // 契约：undefined 视为成功（兼容旧实现）
      ctx.timings.cacheMs = Date.now() - cacheStart
      if (!cacheSaved) {
        this._writeRunLog(`${this._localStamp()} WARN 缓存落盘失败：本轮 ${toCache.length} 条记录未能写入 ${ctx.dedupe.cacheName}，下次运行将对它们重新判重（可能重复推送）\n`)
        console.warn(`⚠️ 缓存落盘失败：本轮 ${toCache.length} 条记录未写入缓存文件（下次运行会重新推送）`)
      }
      ctx.checkpoint('cache-write-complete', `cached=${toCache.length} cacheMs=${ctx.timings.cacheMs}`)

      // v3.397：把本轮推送成功的标题写进近似去重窗口（失败的标题不写，下次还能正常推）
      if (!ctx.dryRun) {
        try {
          const savedAt = Date.now() // 写入时刻而非本轮开始时刻：单轮超过 10 分钟时不至于一落盘就过期
          let list = similarState.recent
          for (const m of items) {
            if (push.pushedKeys.has(keyOf(m))) list = Similar.appendRecent(list, Utils.safeText(Utils.safeGet(m, 'title'), ''), savedAt, Utils.safeText(Utils.safeGet(m, 'content'), ''))
          }
          // F3-1：只有确定性损坏件才隔离（瞬时读失败已在读取处排除，绝不 rename）。
          // F3-3：隔离件按每窗口 SIMILAR_CORRUPT_BACKUP_KEEP 份回收（见 _pruneSimilarBackups）。
          const isolated = similarState.corrupt ? this._isolateSimilarWindow(similarState.path) : ''
          // 隔离失败（false）时不得再写：原件没搬走，覆写等于删掉唯一副本。
          if (isolated !== false && (similarState.corrupt || list !== similarState.recent)) {
            similarState.recent = list
            if (!this._writeSimilarWindow(similarState.path, list)) similarState.drop = list.length
          }
        } catch (e) {
          console.warn(`⚠️ 近似去重缓存更新失败（不影响本轮推送）：${Utils.safeErrorText(e, '未知错误')}`)
        }
      }
      // v3.410：本轮近似去重拦截明细落盘（`similar-blocked.ndjson`）。只加日志：写失败只 console.warn，
      // 返回实际写入条数供摘要行 `similarlogged=N` 对账；推送结果、缓存、退出码一概不受影响。
      similarState.logged = this._writeSimilarBlockedLog(similarState.blocked)
      if (similarState.overflow > 0) {
        console.warn(`⚠️ 近似去重拦截明细超过每轮上限 ${SIMILAR_BLOCKED_MAX_RECORDS} 条，另有 ${similarState.overflow} 条只计数未记录`)
      }

      await this._updateChannelHealth({ successfulChannels: [...channelSuccessful], failures: channelFailures })

      // 预取收尾：只观察已完成结果，不等待后台预取，避免它拖慢主流程退出。
      ctx.checkpoint('tls-warmup-observed', ctx.warmup.tlsSettled && ctx.warmup.tls
        ? `ok=${ctx.warmup.tls.ok} okCount=${ctx.warmup.tls.okCount || 0}/${ctx.warmup.tls.count || 0} elapsedMs=${ctx.warmup.tls.elapsedMs}`
        : 'pending')

      // ⑧ 统计
      const pushMs = Date.now() - push.startTime
      const elapsed = (pushMs / 1000).toFixed(1)
      console.log('\n══════════ 本次运行 ══════════')
      console.log(`  获取:     ${ctx.fetched.length} 条`)
      console.log(`  去重跳过:  ${counters.dedup} 条`)
      if (counters.similar > 0) console.log(`  近似重复:  ${counters.similar} 条（10 分钟内标题相似，已跳过）`)
      console.log(`  过滤屏蔽:  ${counters.filtered} 条`)
      if (counters.truncated > 0) console.log(`  截断待推:  ${counters.truncated} 条（下次运行推送，防推送风暴）`)
      if (counters.bad > 0) console.log(`  非对象元素: ${counters.bad} 条（接口脏数据，已跳过）`)
      if (counters.noIdentity > 0) console.log(`  身份无效:  ${counters.noIdentity} 条（无 id/有效 url，已跳过）`)
      // APP2-04：dry-run 从未尝试推送，不能与真实失败共用「N 条失败，下次运行重试」文案
      // （summary.failed 已显式判 0，日志/终端口径与返回值必须一致）。
      const pushResultText = ctx.dryRun
        ? (items.length > push.success ? `（dry-run 未推送 ${items.length - push.success} 条）` : '')
        : (push.success < items.length ? `（${items.length - push.success} 条失败，下次运行重试）` : '')
      console.log(`  推送:     ${push.success} 条${pushResultText}`)
      if (!cacheSaved) console.log(`  缓存:     落盘失败（${toCache.length} 条未写入缓存，下次运行会重新推送）`)
      console.log(`  耗时:     ${elapsed}s`)
      if (process.env.XBK_PROFILE === '1' || ctx.detailedProfile) {
        const totalMs = Date.now() - ctx.runStart
        console.log(`  [profile] 接口: ${typeof ctx.timings.fetchMs === 'number' ? (ctx.timings.fetchMs / 1000).toFixed(3) + 's' : 'n/a'} | 推送: ${(pushMs / 1000).toFixed(3) + 's'} | 总计: ${(totalMs / 1000).toFixed(3) + 's'}`)
        if (ctx.detailedProfile) {
          // APP2-05：预热被跳过（skipped）或未采集 elapsedMs 时，曾 (undefined/1000).toFixed(3) → "NaN"；
          // 有限性判定后回退 n/a，skipped 路径显式输出「跳过」。
          const dnsWarmup = ctx.warmup.dns
          const tlsWarmup = ctx.warmup.tls
          const warmupElapsed = (w) => Number.isFinite(w && w.elapsedMs) ? `${(w.elapsedMs / 1000).toFixed(3)}s` : 'n/a'
          const warmupText = dnsWarmup ? `${dnsWarmup.skipped ? '跳过' : (dnsWarmup.ok ? '成功' : '失败')} ${warmupElapsed(dnsWarmup)}${dnsWarmup.family ? ` IPv${dnsWarmup.family}` : ''}` : 'n/a'
          const tlsText = tlsWarmup ? `${tlsWarmup.skipped ? '跳过' : `${tlsWarmup.okCount}/${tlsWarmup.count} 成功`} ${warmupElapsed(tlsWarmup)}` : 'n/a'
          // O1：规则签名短路的进程内累计命中率（只加字段，既有字段一字不改）。
          const rulesReuseText = Number.isFinite(ctx.timings.rulesReused)
            ? ` | 规则复用: reuse=${ctx.timings.rulesReused} reload=${ctx.timings.rulesReloaded} recheck=${ctx.timings.rulesForcedRecheck}`
            : ''
          console.log(`  [profile detail] DNS预热: ${warmupText} | TLS预取: ${tlsText} | 预处理: ${(Math.max(0, ctx.timings.preprocessMs || 0) / 1000).toFixed(3)}s | 缓存写入: ${(ctx.timings.cacheMs || 0) / 1000}s | 收尾等待: ${(Utils.num(config.timing.finalWait, 0) / 1000).toFixed(3)}s${rulesReuseText}`)
        }
      }
      ctx.dumpCheckpoints()
      console.log('══════════════════════════════')
      await delay(Utils.num(config.timing.finalWait, 0))

      // v3.163：#9 推送全部失败无告警（v3.123 声称覆盖密钥失效但只实现接口挂）——
      // 补告警推送（限频复用 alert.state，防轰炸）+ run.log ERROR 行（cron 翻日志可见）
      // v3.170：await 告警完成（与 catch 路径 v3.164 同口径）——曾 fire-and-forget，
      // run() 返回后进程退出时序不确定（虽然内部 .catch 兜底不丢，但行为不一致）
      // C9-002：失败计数是**消息**级（successCount 来自 pushOne 结果）。旧判据 `successCount === 0`
      // 只覆盖全灭：1 条成功 + 99 条失败时既不告警也不写 ERROR 行，配上分类器「pushed>0 即成功」
      // 就是「99 条被静默吞掉」。现在只要还有消息没送达就告警；全失败的文案保持不变
      // （console/status 的 run.log 解析以「推送全部失败」为锚点），部分失败另写带条数的行。
      // 合并 b1：本处在两类文案上都带 'push-fail' 告警类别（C1-004），与截断/接口异常等
      // 其他类别各计各的限频窗口。
      const failedMessages = items.length - push.success
      if (!ctx.dryRun && items.length > 0 && failedMessages > 0) {
        const allFailed = push.success === 0
        try {
          await this._sendAlert(allFailed
            ? `推送全部失败（${items.length} 条）：推送通道可能失效（key/限流/API）`
            : `推送部分失败（成功 ${push.success} 条 / 失败 ${failedMessages} 条）：未送达的消息下轮重试，通道可能部分失效`, 'push-fail')
        } catch (e) { /* 告警失败不阻塞主流程 */ }
        this._writeRunLog(`${this._localStamp()} ERROR ${allFailed
          ? `推送全部失败 ${items.length} 条（通道可能失效）`
          : `推送部分失败 ${failedMessages}/${items.length} 条（未送达消息下轮重试）`}\n`)
      }
      // 运行摘要持久化到缓存目录 run.log（cron 场景回溯/失败趋势；写失败不影响主流程）
      // APP2-04：dry-run 的 failed 恒为 0（与 summary 口径一致），未推送条数另记；APP-04：身份无效条目单独可对账。
      // S2：这一行与读侧的 RUN_SUMMARY_LINE_RE / parseRunSummaryLine 同出 xbk_state_schema
      // （formatRunSummaryLine）——此前「写的模板字符串」与「读的正则」是两份，加字段两边各改一次。
      this._writeRunLog(`${formatRunSummaryLine({
        stamp: this._localStamp(),
        counters: {
          total: ctx.fetched.length,
          dedup: counters.dedup,
          filtered: counters.filtered,
          truncated: counters.truncated,
          pushed: push.success,
          failed: ctx.dryRun ? 0 : items.length - push.success
        },
        elapsed: `${elapsed}s`,
        extras: {
          // v3.531（O4-4）：preprocess 毫秒写进摘要行（`pp=`）——elapsed 分辨率 0.1 s，O1/O2/O3 的
          // 收益在里面看不见。只加不改：无 timings / 非数字时不写该字段。
          preprocessMs: ctx.timings && ctx.timings.preprocessMs,
          dryRun: ctx.dryRun,
          dryRunUnpushed: items.length - push.success,
          noidentity: counters.noIdentity,
          bad: counters.bad,
          cachesaved: cacheSaved,
          similar: counters.similar,
          similarlogged: similarState.logged,
          similardrop: similarState.drop
        }
      })}\n`)
      // C1-005：100% 脏数据（全部非法元素 / 全部无有效身份）时 items 为空——pushed=0/failed=0、
      // 退出码 0，而「failed 只统计已进入推送的条目」与「空数组不告警」两条既定契约都不允许改，
      // 于是旧实现零告警零留痕：上游改字段名/返回模板页时脚本整天「绿色成功」却一条没推。
      // 只在「确实抓到了数据、且全部在摄入阶段被丢弃」时告警；空数组、全量去重、全量规则过滤
      // 都不满足 bad+noidentity === total，因此不会被误报。
      const droppedAsDirty = ctx.fetched.length > 0 && items.length === 0 &&
        (counters.bad + counters.noIdentity) === ctx.fetched.length
      if (droppedAsDirty) {
        const dirtyDetail = `非法元素 ${counters.bad} 条 / 无有效身份 ${counters.noIdentity} 条`
        this._writeRunLog(`${this._localStamp()} WARN 本轮抓取 ${ctx.fetched.length} 条全部为脏数据（${dirtyDetail}），无可推送条目\n`)
        console.warn(`⚠️ 本轮抓取 ${ctx.fetched.length} 条全部为脏数据（${dirtyDetail}），无可推送条目（接口字段可能已变更）`)
        if (!ctx.dryRun) {
          try { await this._sendAlert(`本轮抓取 ${ctx.fetched.length} 条全部为脏数据（${dirtyDetail}），无可推送条目——接口字段可能已变更`, 'dirty-data') } catch (e) { /* 告警失败不阻塞主流程 */ }
        }
      }

      // v3.125：运行日报（跨天发昨日汇总 + 当天累加；静默）
      const summary = {
        total: ctx.fetched.length,
        dedup: counters.dedup,
        filtered: counters.filtered,
        truncated: counters.truncated, // v3.145：截断数（下次推送）
        pushed: push.success,
        failed: ctx.dryRun ? 0 : items.length - push.success,
        // APP-03：缓存落盘可观测（false = 本轮成功记录未落盘，下次运行将重推）
        cacheSaved,
        failures: ctx.errors
      }
      ctx.summary = summary
      // g1/A3：把本轮「留下来的活」记成待办（推送失败 / 被截断 / 成功记录没落盘）。
      // 只影响下一轮「要不要强制全量拉」，摘要字段与退出码口径一字不改。
      this._recordPendingWork({
        failed: summary.failed,
        truncated: summary.truncated,
        cacheSaved,
        dryRun: ctx.dryRun
      })
      if (!ctx.dryRun) await this._updateReport(summary)

      // 返回运行摘要（供外部/测试观测，cron 可据此判断）
      return summary
    }
  }
  return App
}

module.exports = { createApp, SIMILAR_WINDOW_MAX_BYTES, formatRunBusyLine, runLockPidLimit }
