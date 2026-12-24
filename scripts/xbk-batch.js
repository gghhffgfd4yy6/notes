#!/usr/bin/env node
'use strict'
// ============================================================
// 线报攒批推送（xbk-batch）—— IO 编排层
// ============================================================
// 目的：把「过滤通过就立刻推一条」改成「先攒着，达到条件再一次性发一条合集」，
// 让通知次数可控、内容仍是完整的（合集排版与分条规则完全沿用 xbk-digest）。
//
// 需求文档（唯一验收依据）：xbk-batch-spec.md。实现口径逐条对应：
//   ① 三种触发条件各自可单独启用、也可组合：时间 1–120 整数分钟、条数 5–50 整数条、
//      每小时定点（分 0–59 / 秒 0–59 整数，默认 30 分 00 秒），组合时「谁先到就发」；
//      只开一个就只按那一个判断（evaluateDue / nextDeadline）。只开定点是主用法：
//      其它两个都关掉时，程序只每小时到点把这一小时攒的合成合集发出，到点没东西就不发。
//   ② 输入合法性：只接受纯整数（数字或纯数字串；整点定时的分/秒从 0 起，其余字段不含 0）。
//      负数/小数/2/3/1e5/带符号/带空格/越界一律非法；非法时返回逐项可读原因（含合法范围），
//      调用方不得静默生效（validateConfig）。
//      生效配置永远是「上一次合法配置」（state.lastGoodConfig），坏配置不会把开关打开也不会
//      把攒的条目发出去。**例外（v3.550 #5）**：文件里显式写 enabled:false 时优先尊重关闭，
//      其它字段再坏也不会整份回退成 lastGoodConfig 的 enabled:true。
//   ③ 夜间静默 02:00–07:00（Asia/Shanghai，与宿主 TZ 无关）：这 5 小时一条都不发（条数到也不发），
//      07:00 起第一次检查就把夜里攒的发掉并清零；静默期内手动发送不受限制（manual=true）。
//      补发判据是「最早一条待发条目的入队时间早于今天 07:00」（quietCarryDue），不依赖运行期标记，
//      因此服务器整夜没跑、重启后第一轮也能补发。
//   ④ 空批不发：items 为空时 flush 直接返回 {sent:false, reason:'empty'}，不构造「暂无」消息。
//   ⑤ 发完清零：一批全部发送成功后 items 清空、windowStart 归零、夜间补发标记清掉。
//   ⑥ 手动立即发：flush({manual:true}) / CLI --flush-now，发完同样清零。
//   ⑦ 合集内容：调 xbk-digest 的 normalizeItem / dedupeItems / sortItems / packChunks / verifyPack，
//      排版与双预算分条与「线报时段汇总」逐字一致，不降级内容。
//   ⑧ 可关闭：enabled=false 时调用方（xbk_app）走原来的逐条推送路径，本模块一条都不发。
//   ⑨ 不丢内容：状态落盘（原子写 + fsync）成功才算「入队受理」——落盘失败返回 ok:false，
//      调用方不得写判重缓存；发送失败时只移除「已经成功发出的分条」里的条目，其余原样保留
//      到下次重试；进程/服务器重启后从 state 文件恢复。
//   ⑩ 可观测：status() 给出待发条数、最早一条时间、上次发送时间、下次预计发送时间与原因。
//
// 分层（v3.550 #12）：纯判定（配置校验/静默/整点/窗口/触发/人话状态）全部在
// scripts/xbk-batch-pure.js（无 IO，可进变异矩阵 batch-pure 段）；本文件只做 IO 编排
// （读写配置与状态、文件锁、发送、CLI）。纯函数在本文件底部按原导出面转发，调用方无需改。
//
// 状态与配置（默认都在缓存目录，可用环境变量改写）：
//   batch.config.json  —— 用户配置（CLI --set / 控制台 API 写；原子写）
//   batch.state.json   —— 运行状态（攒的条目、窗口起点、上次发送、夜间补发标记、lastGoodConfig）
//   batch.lock         —— 发送/入队临界区（O_EXCL + 持有者 token；持有者进程仍存活即不回收）
// 环境变量：XBK_BATCH_DIR / XBK_BATCH_CONFIG / XBK_BATCH_SEND_MODULE / XBK_BATCH_SEND_INTERVAL_MS
//
// 退出码（CLI）：0 成功或无事可做；1 未预期异常；2 配置/用法错误；3 发送失败（条目已保留，可重试）。
const fs = require('node:fs')
const path = require('node:path')
const Digest = require('./xbk-digest')
const Pure = require('./xbk-batch-pure')
const { writeAtomic, readSafeTextResult } = require('../xbk_storage')
const { summarizeError } = require('../xbk_failure_policy')

const {
  SCHEMA,
  LIMITS,
  DEFAULTS,
  QUIET_START_HOUR,
  QUIET_END_HOUR,
  parseIntValue,
  validateConfig,
  quietInfo,
  shanghaiClock,
  hourlyOccurrenceAtOrAfter,
  earlyWindowInfo,
  earlyEnabled,
  earlySlotStatus,
  lastEarlySlotOf,
  hasPreSlotItems,
  nextDeadline,
  quietCarryDue,
  evaluateDue,
  nextSendAt,
  formatTime,
  formatTimeSec,
  formatClockSec,
  stepLabel,
  formatStatus,
  reasonText,
  countWaitText,
  parseSetArgs
} = Pure

const FILES = Object.freeze({
  config: 'batch.config.json',
  state: 'batch.state.json',
  lock: 'batch.lock'
})
// 单条状态文件上限：攒批条目是接口原始对象，正常几百 KB；32 MiB 只拦「异常膨胀」而非正常规模。
const STATE_MAX_BYTES = 32 * 1024 * 1024
const CONFIG_MAX_BYTES = 64 * 1024
// 锁的两个时间（v3.550 #4）：mtime 只用来判断「值不值得去看持有者」，不再单独决定回收——
// 旧实现只要 mtime > 120s 就 unlink，一次跨 120s 的多分条发送会让第二个实例把锁抢走并再发一遍。
// 现在回收必须同时满足「mtime 陈旧」与「持有者进程已不在（token 里的 pid + 启动时钟对不上）」；
// 发送期间每 30s 刷新一次 mtime（心跳），即使平台读不到 /proc 也不会误判。
const LOCK_STALE_MS = 120 * 1000
const LOCK_HEARTBEAT_MS = 30 * 1000
// v3.553：快轮询失败后的退避。100ms 一轮若不退避，失败通道会被每秒重试 10 次。
const TICK_RETRY_HOLD_MS = 30 * 1000
const DEFAULT_SEND_INTERVAL_MS = 3000
const MAX_PENDING_WARN = 1000
// 硬上限（v3.550 #13）：状态文件上限 32 MiB，单条 entry 约 1–2 KB ⇒ 5000 条约 5–10 MiB，
// 留足余量。超过后不再入队（下轮接口重放仍会尝试），只告警——避免「一直攒到状态写不进去」。
const MAX_PENDING = 5000

// XBK_CACHE_DIR 相对路径只告警一次（与 MessageStore 的同名告警同口径）。
let warnedRelativeCacheDir = false

class BatchError extends Error {
  constructor (message, exitCode = 2) {
    super(message)
    this.name = 'BatchError'
    this.exitCode = exitCode
  }
}

// ── 需求⑨：错误文本统一脱敏（v3.550 #10）──────────────────────────────────────
// 批次层此前直接把 err.message 写进 state.lastError / 日志 / 告警：sender 抛出的
// `appToken=AT_SECRET_123&token=TKN_SECRET_456` 会明文落盘（--status 可见、跨重启可见）。
// 统一走 xbk_failure_policy.summarizeError：它做 key=value / bearer 脱敏、去控制字符并按
// MAX_FAILURE_MESSAGE_CHARS 截断，与仓库其它失败路径同一口径（不另写一份正则）。
function safeErrorMessage (err) {
  try {
    const info = summarizeError(err)
    if (info && typeof info.message === 'string' && info.message) return info.message
  } catch (e) { /* summarizeError 自身异常时退回固定文案，绝不回吐原始错误对象 */ }
  return '未知错误'
}

// v3.551 #2：交给 CLI 的**纯脱敏视图**。sender 的异常对象常挂 `failures[]`（里面是
// `appToken=…&token=…` 这类子通道 message）：`JSON.stringify(err)` 对 Error 只序列化可枚举自有
// 字段，于是 `--tick --json` 把整个 failures 数组原样打到 stdout（review 复现：clitjson.js 命中
// AT_SECRET/TKN_SECRET）。flushLocked 只返回本函数的结果，字段收窄到 code/message/failures.message，
// 别的一律不带（不认识的结构宁可丢，也不冒把凭据带出去的风险）。
function errorViewOf (err) {
  const view = { code: '', message: '', failures: [] }
  try {
    const info = summarizeError(err)
    view.code = typeof info.code === 'string' ? info.code : ''
    view.message = typeof info.message === 'string' ? info.message : ''
    if (Array.isArray(info.failures)) {
      view.failures = info.failures.map((child) => ({
        message: child && typeof child.message === 'string' ? child.message : ''
      }))
    }
  } catch (e) {
    view.message = '发送失败（错误信息不可用）'
  }
  if (!view.message) view.message = '发送失败（错误信息不可用）'
  return view
}

function itemKeyOf (item) {
  if (!item || typeof item !== 'object') return ''
  const raw = item.id !== undefined && item.id !== null && item.id !== '' ? item.id : item.key
  return raw === undefined || raw === null ? '' : String(raw)
}

// v3.566：重判快照。normalizeItem 只留 title/body/catename，楼主/登记时间/分类别名会被丢掉，
// 而这些字段有对应的规则（pingbilouzhu / pingbilouzhuplus / zhanxianlouzhu / pingbifenlei 的
// 「大类:」「细类:」行 / pingbitime）——发送前重判时拿不到字段就会永不命中。入队时按原样留一份。
const RECHECK_SNAPSHOT_FIELDS = ['louzhu', 'louzhuregtime', 'catename', 'catename_legacy', 'cate_names', 'subcate_names']
// 快照字段一律设上限，避免 feed 可控的超长字段把状态撑到 32MiB fail-closed（整份快照 JSON ≤ 256 字符）。
const RECHECK_FIELD_CAP = 256
const RECHECK_NAMES_MAX = 8
const RECHECK_NAME_CAP = 64
// 标题/正文按原始文本留（App 入队判定读的是 item.title / item.content，digest 的 title/body 已归一化、
// 正文还会剥掉开头重复的标题）；留原文才能与入队判定同口径。上限与展示截断同量级，防超长字段撑大状态。
const RECHECK_TITLE_CAP = 256
const RECHECK_CONTENT_CAP = 1024
// 整个快照（JSON 序列化后）的字符上限：feed 可控的超长字段不能把状态整体撑到 32MiB fail-closed。
const RECHECK_SNAPSHOT_CAP = 256

function recheckSnapshotOf (raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  if (typeof raw.title === 'string') out.title = raw.title.slice(0, RECHECK_TITLE_CAP)
  if (typeof raw.content === 'string') out.content = raw.content.slice(0, RECHECK_CONTENT_CAP)
  for (const field of RECHECK_SNAPSHOT_FIELDS) {
    let value
    try { value = raw[field] } catch (e) { value = undefined }
    if (Array.isArray(value)) {
      // 只有分类名别名允许数组形态；其他字段收数组会绕开字符串上限把快照撑大。
      if (field !== 'cate_names' && field !== 'subcate_names') continue
      const names = []
      for (const name of value) {
        if (typeof name !== 'string') continue
        names.push(name.slice(0, RECHECK_NAME_CAP))
        if (names.length >= RECHECK_NAMES_MAX) break
      }
      if (names.length > 0) out[field] = names
    } else if (typeof value === 'string') {
      // louzhuregtime 只认有限数字；字符串形态按普通文本截断（时间规则读数字，字符串无效）。
      out[field] = value.slice(0, RECHECK_FIELD_CAP)
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[field] = value
    }
  }
  return trimRecheckSnapshot(out)
}

// 超预算时逐级收缩（先正文，再别名数组，再各字符串字段），保证序列化长度 ≤ RECHECK_SNAPSHOT_CAP。
function trimRecheckSnapshot (out) {
  const cap = RECHECK_SNAPSHOT_CAP
  let text = JSON.stringify(out)
  if (text.length <= cap) return out
  if (typeof out.content === 'string') { out.content = out.content.slice(0, 512); text = JSON.stringify(out) }
  if (text.length <= cap) return out
  if (typeof out.content === 'string') { out.content = out.content.slice(0, 128); text = JSON.stringify(out) }
  if (text.length <= cap) return out
  delete out.cate_names
  delete out.subcate_names
  text = JSON.stringify(out)
  if (text.length <= cap) return out
  for (const key of ['content', 'title', 'louzhu', 'catename', 'catename_legacy']) {
    if (typeof out[key] === 'string' && out[key].length > 32) out[key] = out[key].slice(0, 32)
    text = JSON.stringify(out)
    if (text.length <= cap) break
  }
  // 硬兜底：无论字段形态如何（大数字时间戳、数组别名等），逐级删字段/截文本直到真的 ≤ cap。
  const dropOrder = ['catename_legacy', 'louzhu', 'louzhuregtime', 'catename', 'cate_names', 'subcate_names']
  while (JSON.stringify(out).length > cap) {
    let changed = false
    for (const key of dropOrder) {
      if (Object.prototype.hasOwnProperty.call(out, key)) { delete out[key]; changed = true; break }
    }
    if (!changed && typeof out.content === 'string' && out.content.length > 0) {
      out.content = out.content.slice(0, Math.max(0, out.content.length - 64)); changed = true
    }
    if (!changed && typeof out.title === 'string' && out.title.length > 0) {
      out.title = out.title.slice(0, Math.max(0, out.title.length - 32)); changed = true
    }
    if (!changed) break
  }
  return out
}

// 入队前把接口原始条目转成「归档条目」：{ key, addedAt, digest, match }。
// digest 是 xbk-digest 的规范化条目——渲染时直接喂给 packChunks，保证与汇总推送同形。
// match 是重判用的原始字段快照（见 recheckSnapshotOf）；旧状态没有这个键，重判时按「不判」处理。
function toEntry (raw, baseUrl, addedAt) {
  const digest = Digest.normalizeItem(raw, baseUrl)
  if (!digest) return null
  const key = String(digest.key || digest.id || '')
  if (!key) return null
  // digest 原样保存（含 key）：渲染侧 dedupeItems 依赖 key，删掉会让整批退化成「只保留第一条」。
  return { key, addedAt, digest, match: recheckSnapshotOf(raw) }
}

// v3.553：窗口聚合的**快照标题**。整点定点/日汇总仍走「线报汇总 · 日期」，只有窗口内
// 每个发送点发出的那一条改成「线报快照 · 09:57–09:59 · 4 条」——否则 16 条通知标题一模一样，
// 用户分不清是哪一段的（审查可见面 #1）。页头同步写「本段 N 条 · 起止」而不是条目自身时间。
// v3.554：前缀可换（quiet-end 补发用「线报补发」），label 必须是这一批条目的真实时段。
function snapshotOf (win) {
  if (!win || win.disabled || !(win.slotAt > 0)) return null
  const clock = (ms) => {
    const text = formatTimeSec(ms)
    if (text === '—') return '—'
    const hms = text.slice(11)
    return hms.endsWith(':00') ? hms.slice(0, 5) : hms
  }
  const start = clock(win.slotAt)
  const label = win.isOpen ? `${start} 开窗` : `${start}–${clock(win.slotEnd)}`
  return { prefix: '线报快照', label, start, end: win.isOpen ? start : clock(win.slotEnd) }
}

// v3.554（审查掉回 #5）：07:00 补发不能用「当前窗口」的时段当标签。
// 夜里 03:00–03:03 的 4 条在 07:00 补发时，旧实现写「线报快照 · 06:59–07:01 · 4 条」——
// 和内容完全不符。补发按**条目真实入队时间**给标签：「线报补发 · 夜里 03:00–03:03 · 4 条」。
function quietSnapshotOf (entries, nowMs) {
  const clock = (ms) => {
    const text = formatTimeSec(ms)
    if (text === '—') return '—'
    const hms = text.slice(11)
    return hms.endsWith(':00') ? hms.slice(0, 5) : hms
  }
  let oldest = 0
  let newest = 0
  for (const entry of entries) {
    const at = entry && Number.isFinite(entry.addedAt) ? entry.addedAt : 0
    if (!(at > 0)) continue
    if (oldest === 0 || at < oldest) oldest = at
    if (at > newest) newest = at
  }
  const quiet = quietInfo(nowMs)
  const from = oldest > 0 ? oldest : quiet.startsAt
  const to = newest > 0 ? newest : Math.min(nowMs, quiet.todayEndsAt)
  const start = clock(from)
  const end = clock(to)
  const label = start === end ? `夜里 ${start}` : `夜里 ${start}–${end}`
  return { prefix: '线报补发', label, start, end }
}

// ── 需求⑦：合集渲染（复用 xbk-digest，排版/分条逐字一致）───────────────────────
// v3.556：源站会把旧内容重贴并保留原发布时间，若页头用源站时间，「今天这一批」会被写成
// 「12-03 19:40 – 今天 09:10」。所以页头跨度按**入库时间**（entry.addedAt），旧帖只在元信息行
// 单独标注「源站标 MM-DD HH:MM」。2 小时是判定「回填」的阈值：正常抓取延迟是分钟级。
const STALE_SOURCE_MS = 2 * 3600 * 1000

function addedAtOf (entry) {
  const at = entry && Number.isFinite(entry.addedAt) ? entry.addedAt : 0
  return at > 0 ? at : 0
}

// 渲染用副本：带上 addedAtMs（页头/分条跨度）与 sourceStaleAt（旧帖标注）。
// **不改原对象**——entries 来自状态文件，渲染必须是只读的（否则 --preview 会把标注写进 state）。
// clock=false（旧状态/新旧混装）时只算标注、不给 addedAtMs：页头跨度必须整批同一个钟。
function decorateEntry (digest, addedAt, clock) {
  if (!(addedAt > 0)) return digest
  const out = { ...digest }
  if (clock) out.addedAtMs = addedAt
  const srcMs = Number.isFinite(digest.ts) && digest.ts > 0 ? digest.ts * 1000 : 0
  if (srcMs > 0 && addedAt - srcMs >= STALE_SOURCE_MS) out.sourceStaleAt = srcMs
  return out
}

// 页头跨度只看**要渲染的条目**（去重之后）的入库时间极值：同一 key 若两次入库时间不同，
// 被 dedupeItems 丢掉的那条会把页头拉宽到没有任何内容覆盖的时刻。
// 批量 min/max 用手写循环而不是 `Math.min(...arr)`——条目多时 spread 会打爆调用栈。
function intakeSpan (items) {
  let lo = 0
  let hi = 0
  for (const item of items) {
    const at = item && Number.isFinite(item.addedAtMs) ? item.addedAtMs : 0
    if (!(at > 0)) continue
    if (lo === 0 || at < lo) lo = at
    if (at > hi) hi = at
  }
  return lo > 0 && hi > 0 ? Digest.spanOfMs(lo, hi) : '—'
}

function renderBatch (entries, { now = Date.now(), baseUrl = '', snapshot = null } = {}) {
  // 条目可能来自旧状态（只有原始 item）：一律再规范化一次，幂等。
  const prepared = entries.map((entry) => {
    const digest = entry && entry.digest && typeof entry.digest === 'object'
      ? entry.digest
      : Digest.normalizeItem(entry, baseUrl)
    return digest ? { digest, addedAt: addedAtOf(entry) } : null
  }).filter(Boolean)
  // 页头跨度：只有**每条**都读得到入库时间才按入库时间算；旧状态（缺 addedAt）或新旧混装时
  // 整批回退到源站时间——半新半旧的页头比一个旧口径更难看懂。
  const clock = prepared.length > 0 && prepared.every((p) => p.addedAt > 0)
  const digests = prepared.map((p) => decorateEntry(p.digest, p.addedAt, clock))
  const items = Digest.sortItems(Digest.dedupeItems(digests))
  const label = Digest.shanghaiDate(new Date(now))
  const prefix = snapshot && snapshot.prefix ? snapshot.prefix : '线报快照'
  const title = snapshot ? `${prefix} · ${snapshot.label} · ${items.length} 条` : `线报汇总 · ${label}`
  const span = clock ? intakeSpan(items) : Digest.spanOf(items)
  const meta = { title, label, total: items.length, span }
  if (snapshot) meta.snapshot = { label: snapshot.label }
  const packed = Digest.packChunks(items, meta, {})
  const titleOf = (index) => packed.count > 1 ? `${meta.title}（${index}/${packed.count}）` : meta.title
  return {
    label,
    title: meta.title,
    count: items.length,
    messages: packed.count,
    chunks: packed.chunks.map((chunk) => ({ ...chunk, sendTitle: titleOf(chunk.index) }))
  }
}

// ── 文件存储（原子写、坏文件留证、锁）──────────────────────────────────────────
// openNonBlocking（v3.550 #13）：状态/配置文件路径被换成 FIFO 时，裸 O_RDONLY 会同步阻塞等写者
// （整轮挂死、无日志无退出码）；O_NONBLOCK 让 open 立刻 ENXIO ⇒ 判 unsafe 并走坏文件分支。
function readJsonFile (filePath, maxBytes) {
  const read = readSafeTextResult(filePath, maxBytes, { openNonBlocking: true })
  if (read.status === 'missing') return { status: 'missing' }
  if (read.status !== 'ok') return { status: read.status, error: read.error || read.reason || read.status, text: read.text }
  let parsed
  try {
    parsed = JSON.parse(read.text)
  } catch (err) {
    return { status: 'invalid', error: err.message, text: read.text }
  }
  return { status: 'ok', value: parsed, text: read.text }
}

// 坏文件留证：只写**有内容**的副本（v3.550 #13）。tooLarge/unsafe/replaced 时 read.text 是 null，
// 旧实现用空文本写一份 .corrupt —— 既救不回任何条目，又让「已留证」的日志成为假象。
// 调用方按 status 决定是否可继续（tooLarge 直接 fail-closed，见 readState）。
function quarantine (filePath, text, nowMs) {
  if (typeof text !== 'string' || text === '') return ''
  try {
    fs.writeFileSync(`${filePath}.corrupt-${nowMs}`, text, { mode: 0o600 })
    return `${filePath}.corrupt-${nowMs}`
  } catch (e) {
    return ''
  }
}

// ── 文件锁：O_EXCL + 持有者 token（v3.550 #4）──────────────────────────────────
// token = `<pid>:<进程启动时钟>`（Linux 读 /proc/<pid>/stat 的 starttime，防 PID 复用），
// 与 xbk_app.js 的运行锁同一口径。规则：
//   · 拿到锁 → 写 token；
//   · 撞锁 → 只有「mtime 超过 LOCK_STALE_MS **且** 持有者进程已不在」才回收；
//   · 回收用 rename 认领（不是 stat 后直接 unlink），认领后复检 token 归属，避免把别人刚建的新锁删掉；
//   · 释放时读回内容必须是自己的 token，否则只关 fd、保留别人的锁；
//   · 发送期间每 LOCK_HEARTBEAT_MS 刷新 mtime（心跳），长时间发送不会被误判陈旧。
function processStartTimeOf (pid) {
  if (process.platform !== 'linux') return null
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close < 0) return null
    // 字段 22（starttime）；`)` 之后从字段 3 起，故索引 19。
    const fields = stat.slice(close + 2).split(' ')
    const start = fields[19]
    return /^\d+$/.test(start || '') ? start : null
  } catch (e) {
    return null
  }
}

function lockTokenOf () {
  const start = processStartTimeOf(process.pid)
  return `${process.pid}:${start === null ? '' : start}`
}

// 读锁 token 一律走 readSafeTextResult + openNonBlocking：锁路径被换成 FIFO 时，
// 裸 readFileSync 会同步等写者把整轮挂死；O_NONBLOCK 让它立刻 ENXIO ⇒ 读不到 ⇒ 保守当 busy。
function readLockToken (lockPath) {
  try {
    const read = readSafeTextResult(lockPath, 4096, { openNonBlocking: true })
    if (read.status !== 'ok' || typeof read.text !== 'string') return null
    return read.text.trim()
  } catch (e) {
    return null
  }
}

function lockHolderAlive (lockPath) {
  const token = readLockToken(lockPath)
  if (token === null) return true // 读不到内容：保守当作仍被持有，绝不回收（宁可 busy 也不重复发送）
  const parts = token.split(':')
  const pid = Number(parts[0])
  if (!Number.isSafeInteger(pid) || pid <= 0) return false // 内容不是合法 token：视为残留
  let alive
  try {
    process.kill(pid, 0)
    alive = true
  } catch (e) {
    alive = e && e.code === 'EPERM' // EPERM = 存在但无权限；ESRCH = 不存在
  }
  if (!alive) return false
  const expectedStart = parts[1]
  if (!expectedStart || !/^\d+$/.test(expectedStart)) return true
  const actualStart = processStartTimeOf(pid)
  return actualStart === null || actualStart === expectedStart
}

function acquireLock (lockPath, log = null) {
  const token = lockTokenOf()
  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx', 0o600)
    try { fs.writeSync(fd, token) } catch (e) { /* 锁内容仅供排查与归属校验 */ }
    return fd
  }
  try {
    return { ok: true, fd: tryCreate(), token }
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return { ok: false, reason: 'open', error: err }
  }
  let mtime = 0
  try { mtime = fs.statSync(lockPath).mtimeMs } catch (e) { mtime = 0 }
  const stale = mtime > 0 && Date.now() - mtime > LOCK_STALE_MS
  if (!stale || lockHolderAlive(lockPath)) return { ok: false, reason: 'busy' }
  // 原子认领：先 rename 走，再复检认领到的文件里是不是「已经死掉的那个持有者」。
  const claimPath = `${lockPath}.reclaim-${process.pid}-${Date.now()}`
  try {
    fs.renameSync(lockPath, claimPath)
  } catch (e) {
    return { ok: false, reason: 'busy' }
  }
  try {
    if (lockHolderAlive(claimPath)) {
      // 认领到的其实是别人新建的活锁：原样搬回去（搬不回时保留 claim 文件，里面是活 token）。
      try { fs.renameSync(claimPath, lockPath) } catch (e) { /* 保留 claim 文件供人工排查 */ }
      return { ok: false, reason: 'busy' }
    }
    fs.unlinkSync(claimPath)
  } catch (e) {
    try { fs.unlinkSync(claimPath) } catch (ignored) { /* 已删除 */ }
    return { ok: false, reason: 'busy' }
  }
  try {
    return { ok: true, fd: tryCreate(), token, tookStale: true }
  } catch (e2) {
    if (log) log(`⚠️ 攒批锁回收后重新获取失败：${safeErrorMessage(e2)}`)
    return { ok: false, reason: e2 && e2.code === 'EEXIST' ? 'busy' : 'reopen', error: e2 }
  }
}

// 释放：只有锁文件内容仍是本次的 token 才 unlink（被别人回收/接管时保留对方的锁）。
function releaseLock (lockPath, fd, token) {
  try { if (typeof fd === 'number') fs.closeSync(fd) } catch (e) { /* 已关闭 */ }
  const current = readLockToken(lockPath)
  const owned = current !== null && typeof token === 'string' && token !== '' && current === token
  if (!owned) return false
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch (e) {
    return false
  }
}

// 心跳：只在锁仍属于自己时 touch（改 mtime），别人的锁一个字节都不动。
function refreshLock (lockPath, token) {
  const current = readLockToken(lockPath)
  if (current === null || current !== token) return false
  try {
    const now = new Date()
    fs.utimesSync(lockPath, now, now)
    return true
  } catch (e) {
    return false
  }
}

// ── 状态（磁盘契约）────────────────────────────────────────────────────────────
function emptyState () {
  return {
    schema: SCHEMA,
    updatedAt: 0,
    windowStart: 0,
    lastSentAt: 0,
    lastSentCount: 0,
    lastFlush: null,
    lastError: null,
    quietSuppressed: false,
    lastEarlyAt: 0,
    lastEarlySlotAt: 0,
    // v3.554：本窗口**实际**发出去的消息/线报计数（{ openAt, points, messages, items, at }）。
    // 旧版 --status 的「本窗口已发 N 条」是拿点序号算的，新目录第一次发送就显示 2 条，与
    // 同一屏的「上次发送 1 条」直接矛盾。
    earlyWindowSent: null,
    lastGoodConfig: null,
    items: []
  }
}

function normalizeState (raw) {
  const base = emptyState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: base, repaired: raw !== undefined && raw !== null }
  const state = {
    schema: SCHEMA,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    windowStart: Number.isFinite(raw.windowStart) && raw.windowStart > 0 ? raw.windowStart : 0,
    lastSentAt: Number.isFinite(raw.lastSentAt) && raw.lastSentAt > 0 ? raw.lastSentAt : 0,
    lastSentCount: Number.isSafeInteger(raw.lastSentCount) && raw.lastSentCount >= 0 ? raw.lastSentCount : 0,
    lastFlush: raw.lastFlush && typeof raw.lastFlush === 'object' && !Array.isArray(raw.lastFlush) ? raw.lastFlush : null,
    lastError: raw.lastError && typeof raw.lastError === 'object' && !Array.isArray(raw.lastError) ? raw.lastError : null,
    quietSuppressed: raw.quietSuppressed === true,
    lastEarlyAt: Number.isFinite(raw.lastEarlyAt) && raw.lastEarlyAt > 0 ? raw.lastEarlyAt : 0,
    // v3.552：窗口内每分钟各发一条，lastEarlySlotAt 记「发到哪个分钟边界」；旧状态只有
    // lastEarlyAt（= 开窗那一次）时迁移成 slot，保证升级后不会把同一窗口重发一遍。
    lastEarlySlotAt: Number.isFinite(raw.lastEarlySlotAt) && raw.lastEarlySlotAt > 0
      ? raw.lastEarlySlotAt
      : (Number.isFinite(raw.lastEarlyAt) && raw.lastEarlyAt > 0 ? raw.lastEarlyAt : 0),
    // v3.554：只接受结构完整的计数对象；缺字段/坏类型一律当「本窗口还没发」，宁少报不多报。
    earlyWindowSent: raw.earlyWindowSent && typeof raw.earlyWindowSent === 'object' && !Array.isArray(raw.earlyWindowSent) &&
      Number.isFinite(raw.earlyWindowSent.openAt) && raw.earlyWindowSent.openAt > 0 &&
      Number.isSafeInteger(raw.earlyWindowSent.messages) && raw.earlyWindowSent.messages >= 0 &&
      Number.isSafeInteger(raw.earlyWindowSent.items) && raw.earlyWindowSent.items >= 0
      ? {
          openAt: raw.earlyWindowSent.openAt,
          points: Number.isSafeInteger(raw.earlyWindowSent.points) && raw.earlyWindowSent.points >= 0 ? raw.earlyWindowSent.points : 0,
          messages: raw.earlyWindowSent.messages,
          items: raw.earlyWindowSent.items,
          at: Number.isFinite(raw.earlyWindowSent.at) && raw.earlyWindowSent.at > 0 ? raw.earlyWindowSent.at : 0
        }
      : null,
    lastGoodConfig: raw.lastGoodConfig && typeof raw.lastGoodConfig === 'object' && !Array.isArray(raw.lastGoodConfig)
      ? raw.lastGoodConfig
      : null,
    items: []
  }
  // 旧状态里可能存着未脱敏的 lastError（v3.550 #10 之前写入的）：读的时候就抹掉，
  // 保证 --status / 日志无论读的是新状态还是老状态都不回吐明文。
  if (state.lastError && typeof state.lastError.message === 'string') {
    state.lastError = { ...state.lastError, message: safeErrorMessage(new Error(state.lastError.message)) }
  }
  let repaired = false
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      if (!entry || typeof entry !== 'object') { repaired = true; continue }
      if (!entry.key || !entry.digest || typeof entry.digest !== 'object') { repaired = true; continue }
      state.items.push(entry)
    }
  } else if (raw.items !== undefined) {
    repaired = true
  }
  return { state, repaired }
}

// ── 运行时：配置 + 状态 + 触发/发送 ────────────────────────────────────────────
// deps: { dir, fs?, now?, send?, log?, env?, sendIntervalMs?, sleep? }
// ── v3.566：发送前重匹配（入队之后才加的屏蔽词也要生效）─────────────────────────
// 入队时只按当时的规则判过一次；用户随后加的屏蔽词 / 临时屏蔽（TTL）不回溯队列，
// 条目会在到点时照发（2026-12-24「9.9找搭子」实测：17:07 入库、17:10 汇总、17:18 才加词）。
// 这里在发送前用**当前生效规则**再判一次：被拦下的条目移出队列并立即落盘，其余照常发。
// **不做反向**（删掉屏蔽词后把已删条目补回队列）——那需要给被删条目留档，用户明确不做。
let recheckEngine = null

function loadRecheckEngine () {
  if (recheckEngine) return recheckEngine
  // 懒加载：xbk_function_v3 反向 require 本模块所在链条（xbk_app → scripts/xbk-batch），
  // 顶层 require 会成环；只在实际要发送时解析一次。
  const FilterStore = require('../xbk_filter_store')
  const V3 = require('../xbk_function_v3')
  let re2 = null
  try { re2 = require('re2') } catch (e) { re2 = null }
  // 与 App 读面（xbk_app._loadActiveRules）同一份深度校验 deps：含非法正则/嵌套量词的文件
  // 在 App 侧会被判 corrupt（回退默认/LKG、不生效），重判侧必须同样判 corrupt 走 fail-open，
  // 不能拿 App 从未生效的规则删队列条目。
  const deps = {
    RuleEngine: {
      hasNestedQuantifier: V3.hasNestedQuantifier,
      compileRules: V3.compileRules,
      simpleSourceCompiles: V3.simpleSourceCompiles,
      _normalizeReInput: V3._normalizeReInput
    },
    compileUserRegex: V3.compileUserRegex,
    re2Available: Boolean(re2)
  }
  recheckEngine = {
    loadFilterRules: FilterStore.loadFilterRules,
    loadFilterRulesCached: FilterStore.loadFilterRulesCached,
    compileRules: V3.compileRules,
    explainFilter: V3.explainFilter,
    whitelistFilter: V3.whitelistFilter,
    // 与 App 入队判定同一份代码默认层（App 传 defaults: config.filter；缺它 pingbitime 默认值缺失）。
    defaults: (V3.Config && V3.Config.filter) || {},
    // CLI 路径（--tick/--status/--preview）没有 App 的 ctx.config，白名单取代码配置层；App 侧仍可用
    // setFilterContext 覆盖。
    keyword: (V3.Config && V3.Config.keyword) || {},
    deps,
    // 规则签名缓存 + 编译产物缓存：app 每轮（约 5 秒）都会走到重判，不能每轮重读 120KB 规则并重编译。
    rulesCache: FilterStore.createRulesReuseCache(),
    compiled: null,
    compiledOf: null
  }
  return recheckEngine
}

// 重判用的条目视图：title/content 只认入队快照原文（与入队过滤同口径，不回落 digest）；
// 楼主/分类别名/登记时间取入队快照（digest 里没有）。
// **没有快照的旧条目返回 null**——按「不判、保留」处理，避免拿残字段判出假拦截把条目误删。
function recheckViewOf (entry) {
  if (!entry || !entry.match || typeof entry.match !== 'object') return null
  const digest = entry.digest && typeof entry.digest === 'object'
    ? entry.digest
    : Digest.normalizeItem(entry, '')
  if (!digest) return null
  const snap = entry.match
  // 标题/正文只认入队快照的原文（App 入队判定读的就是 item.title / item.content，从不读 content_html
  // 派生的 digest.body；回落 digest 会出现「入队能过、重判误删」）。缺原文按空串，宁可不拦。
  const plain = (v) => (v === undefined || v === null ? '' : String(v))
  const view = {
    title: plain(snap.title),
    content: plain(snap.content),
    catename: String(snap.catename || '')
  }
  if (snap.catename_legacy) view.catename_legacy = String(snap.catename_legacy)
  if (Array.isArray(snap.cate_names)) view.cate_names = snap.cate_names
  if (Array.isArray(snap.subcate_names)) view.subcate_names = snap.subcate_names
  if (snap.louzhu !== undefined) view.louzhu = String(snap.louzhu)
  if (snap.louzhuregtime !== undefined) view.louzhuregtime = snap.louzhuregtime
  return view
}

// 夜间补发标记口径（与 evaluateDue 的 quietCarryDue 同源）：只有在静默期里、或今天 07:00 之后，
// 且队列里确有「今天 07:00 之前」入队的条目时才算「夜里攒的」。
function quietCarryFlag (nowMs, items, windowStart) {
  const q = quietInfo(nowMs)
  if (!q.inQuiet && nowMs < q.todayEndsAt) return false
  // 与 xbk-batch-pure.quietCarryDue 同口径：取 items 中正的 addedAt 最小值，缺了才回退 windowStart，
  // 且必须 > 0（旧状态没 addedAt、windowStart=0 时不能当成「夜里攒的」）。
  let oldest = 0
  for (const entry of items) {
    const at = addedAtOf(entry)
    if (at > 0 && (oldest === 0 || at < oldest)) oldest = at
  }
  if (oldest === 0 && windowStart > 0) oldest = windowStart
  return oldest > 0 && oldest < q.todayEndsAt
}

// 规则文件（filter-rules.json）在缓存目录：优先 XBK_CACHE_DIR（与 App 读面一致），
// 批处理目录只在未设 XBK_CACHE_DIR 时使用（两目录不同时不能去批处理目录找规则）。
function resolveRulesDir (env, dir) {
  const cache = env && typeof env.XBK_CACHE_DIR === 'string' ? env.XBK_CACHE_DIR.trim() : ''
  // 与 resolveDir 同口径：只认绝对路径（相对路径受 cwd 影响，误配时会读到 App 从未生效的规则）。
  return cache && path.isAbsolute(cache) ? cache : dir
}

// 用当前生效规则给队列条目重判一次。
// 返回 { ok:true, kept, blocked } 或 { ok:false, kept:entries, blocked:[], error }；
// ok:false（规则文件损坏降级 / 编译失败 / 读不到）时**一条都不删**——读规则失败绝不能变成丢条目。
function pruneBlockedEntries (entries, { cacheDir = '', engine = null, defaults = null, keyword = null } = {}) {
  const fail = (error) => ({ ok: false, kept: entries, blocked: [], error })
  // 队列里全是升级前的旧条目（没有 match 快照）时不必加载规则/读盘/编译（生产队列里有旧条目，
  // 每轮都白付 60ms 的读+深校验+编译）。
  if (!entries.some((entry) => entry && entry.match && typeof entry.match === 'object')) {
    return { ok: true, kept: entries, blocked: [], skipped: 'no-snapshot' }
  }
  let mod = engine
  try { if (!mod) mod = loadRecheckEngine() } catch (e) { return fail(e) }
  let active
  try {
    // persistLastGood:false —— 只保证不写/不删 last-known-good；读路径仍会走 enforceOwnerOnlyMode
    // 把宽松权限收紧到 0600（幂等，不动内容）。deps 与 App 同口径（深度校验）。
    const defs = defaults && typeof defaults === 'object' ? defaults : (mod.defaults || {})
    const kw = keyword && typeof keyword === 'object' ? keyword : (mod.keyword || {})
    const opts = { cacheDir, defaults: defs, keyword: kw, persistLastGood: false, deps: mod.deps }
    if (typeof mod.loadFilterRulesCached === 'function' && mod.rulesCache) {
      const got = mod.loadFilterRulesCached({ ...opts, cache: mod.rulesCache })
      active = got && got.active ? got.active : got
    } else {
      active = mod.loadFilterRules(opts)
    }
  } catch (e) { return fail(e) }
  if (!active || active.degraded === true) return fail(new Error('过滤规则不可用（降级或损坏）'))
  // 没有覆盖文件（用户从没保存过屏蔽词）是正常默认形态：只有代码默认层，不重判、不告警。
  if (active.source === 'default') return { ok: true, kept: entries, blocked: [], skipped: 'missing' }
  const filter = active.filter && typeof active.filter === 'object' ? active.filter : {}
  const optsKw = keyword && typeof keyword === 'object' ? keyword : (active.keyword && typeof active.keyword === 'object' ? active.keyword : null)
  let compiled
  try {
    if (mod.compiledOf === filter && mod.compiled) {
      compiled = mod.compiled
    } else {
      compiled = mod.compileRules(filter)
      mod.compiled = compiled
      mod.compiledOf = filter
    }
  } catch (e) { return fail(e) }
  const kept = []
  const blocked = []
  for (const entry of entries) {
    const view = recheckViewOf(entry)
    if (!view) { kept.push(entry); continue }
    let passed
    try {
      const verdict = mod.explainFilter(view, compiled, filter)
      passed = !verdict || verdict.passed !== false
      // zkt_gjc 关键词白名单（与 App 入队过滤同一函数）：当前白名单已收紧、标题不再命中的条目
      // 也不该继续留着（空关键词 = 全部通过）。
      if (passed && typeof mod.whitelistFilter === 'function') {
        const whitelist = optsKw && typeof optsKw.zkt_gjc === 'string' ? optsKw.zkt_gjc : ''
        if (whitelist.trim() !== '') passed = mod.whitelistFilter(view, 'title', whitelist) !== false
      }
    } catch (e) { passed = true } // 判定异常按放行处理：不因重判报错丢条目
    if (passed) kept.push(entry); else blocked.push(entry)
  }
  return { ok: true, kept, blocked }
}

function createRuntime (deps = {}) {
  const env = deps.env || process.env
  const log = typeof deps.log === 'function' ? deps.log : () => {}
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const dir = deps.dir || resolveDir(env)
  const rulesDir = resolveRulesDir(env, deps.dir ? dir : resolveDir(env))
  // 当前生效的关键词白名单 / 默认层：App 每轮通过 setFilterContext 传入（对象身份变化即重载规则缓存）。
  const filterContext = {
    keyword: deps.filterKeyword && typeof deps.filterKeyword === 'object' ? deps.filterKeyword : null,
    defaults: deps.filterDefaults && typeof deps.filterDefaults === 'object' ? deps.filterDefaults : null,
    defaultsSig: ''
  }
  // 按内容而不是对象身份更新（App 每轮可能重建 config 对象；身份每次都变会让规则缓存每轮重载）。
  function setFilterContext ({ keyword, defaults } = {}) {
    let changed = false
    if (keyword && typeof keyword === 'object') {
      const next = typeof keyword.zkt_gjc === 'string' ? keyword.zkt_gjc : ''
      if (!filterContext.keyword || filterContext.keyword.zkt_gjc !== next) {
        filterContext.keyword = { zkt_gjc: next }
        changed = true
      }
    }
    if (defaults && typeof defaults === 'object') {
      let sig = ''
      try { sig = JSON.stringify(defaults) } catch (e) { sig = '' }
      if (sig !== '' && sig !== filterContext.defaultsSig) {
        filterContext.defaults = defaults
        filterContext.defaultsSig = sig
        changed = true
      }
    }
    return changed
  }
  const configPath = deps.configPath || env.XBK_BATCH_CONFIG || path.join(dir, FILES.config)
  const statePath = path.join(dir, FILES.state)
  const lockPath = path.join(dir, FILES.lock)
  const send = deps.send || null
  const sendIntervalMs = Number.isFinite(deps.sendIntervalMs)
    ? Math.max(0, deps.sendIntervalMs)
    : resolveSendInterval(env)
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))

  let configCache = null // { sig, read }

  // v3.553：100ms 快轮询的**内存镜像**。只在「启动 / 入队 / 发送 / 状态查询」时同步一次（这些路径本来
  // 就要读盘），未到点的 tick 只拿这份镜像做纯内存比较 ⇒ 不读配置、不读状态、不拿文件锁。
  // 真到点时才走完整的 maybeFlush（读盘 + O_EXCL 锁 + 渲染 + 发送），因此镜像过期的最坏后果是
  // 「多读一次盘」，不会漏发（入队/发送都经本实例同步镜像）。
  // 发送失败后 30s 内不再触发：100ms 轮询若不退避，等于每秒打 10 次失败通道。
  let mirror = null // { state, config, at, fatal? }
  let mirrorSig = ''
  let ticker = null
  let tickBusy = false
  let tickHoldUntil = 0

  // 状态文件的「值不值得重读」签名：只看 stat 元数据，不做 readFile/JSON.parse。
  // v3.554：独立进程（--watch / 另一个 CLI）入队的条目只有文件变了才看得到，重读必须由
  // mtime/size/ino 变化触发——不能每轮无条件读盘（那会破坏「未到点 0 次 fs 读」）。
  function stateSig () {
    try {
      const stat = fs.statSync(statePath)
      return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch (e) {
      return 'missing'
    }
  }

  function syncMirror (state, config) {
    if (!state || !config) {
      mirror = null
      mirrorSig = ''
      return null
    }
    mirror = { state, config, at: now() }
    mirrorSig = stateSig()
    return mirror
  }

  function ensureMirror () {
    if (mirror) return mirror
    const read = readState()
    if (read.fatal) {
      // 状态文件不可安全读取：按「关闭」处理并停止读盘（修好/重启后由运行入口恢复）。
      // mirrorSig 一并更新，避免 --watch 每秒重复读盘 + 重复刷同一条日志。
      mirror = { state: emptyState(), config: { ...DEFAULTS, enabled: false }, at: now(), fatal: true }
      mirrorSig = stateSig()
      log('⚠️ 攒批快轮询：状态文件不可安全读取，暂停自动发送（修好后重启或等下一轮运行入口）')
      return mirror
    }
    return syncMirror(read.state, effectiveConfig(read.state).config)
  }

  // 另一个进程改过状态文件（入队/发送）时重读一次：先 stat 比签名，变了才 readFile + JSON.parse。
  // 返回 true = 确实重读过。CLI --watch 用 reloadMs 控制检查频率（默认 1s 一次 stat）。
  function reloadMirror () {
    const sig = stateSig()
    if (mirror && sig === mirrorSig) return false
    const read = readState()
    if (read.fatal) {
      mirror = { state: emptyState(), config: { ...DEFAULTS, enabled: false }, at: now(), fatal: true }
      mirrorSig = sig
      log('⚠️ 攒批快轮询：状态文件不可安全读取，暂停自动发送（修好后重启或等下一轮运行入口）')
      return true
    }
    syncMirror(read.state, effectiveConfig(read.state).config)
    return true
  }

  // 当前发送点不需要发送（队列为空，或里面只有本段内新增的条目）时，必须把它落盘标记为
  // 「已处理」——否则下一次入队会把这个点当成「还没发」而插播一条不在网格上的消息
  // （v3.554 审查掉回 #3：09:55 空着不发，09:56:10 入队就立刻发了一条「开窗」）。
  function earlySlotToAdvance (state, config, atMs) {
    if (!state || !config || !config.enabled) return 0
    if (!earlyEnabled(config)) return 0
    if (quietInfo(atMs).inQuiet) return 0
    const win = earlyWindowInfo(atMs, config.earlyStartMinute, config.earlyEndMinute, config.earlyStepSeconds)
    if (win.disabled || !(win.slotAt > 0)) return 0
    if (lastEarlySlotOf(state) >= win.slotAt) return 0
    if (hasPreSlotItems(state, win.slotAt)) return 0
    return win.slotAt
  }

  // 一次快轮询：纯内存判定；只有「到点」或「空发送点需要标记」才读盘/加锁。
  // options.reload=true（CLI --watch 按 reloadMs 传）时先按状态文件签名决定是否重读镜像。
  async function tickOnce (atMs, options = {}) {
    if (tickBusy) return { tick: true, due: false, busy: true, reason: 'busy' }
    if (options.reload === true) reloadMirror()
    const snap = ensureMirror()
    const ms = Number.isFinite(atMs) ? atMs : now()
    const due = evaluateDue({ state: snap.state, config: snap.config, nowMs: ms })
    if (!due.due) {
      // 空发送点（或只有段内新增）的落盘点：一个点只写一次，不会每 100ms 读盘。
      if (earlySlotToAdvance(snap.state, snap.config, ms) > 0) {
        tickBusy = true
        try {
          const result = await maybeFlush()
          return { tick: true, due: false, reason: due.reason, marked: true, result }
        } finally {
          tickBusy = false
        }
      }
      return { tick: true, due: false, reason: due.reason }
    }
    if (ms < tickHoldUntil) return { tick: true, due: false, reason: 'retry-hold', holdUntil: tickHoldUntil }
    tickBusy = true
    try {
      const result = await maybeFlush()
      if (result && result.error) tickHoldUntil = ms + TICK_RETRY_HOLD_MS
      return { tick: true, due: true, reason: due.reason, result }
    } catch (e) {
      tickHoldUntil = ms + TICK_RETRY_HOLD_MS
      return { tick: true, due: true, reason: due.reason, error: errorViewOf(e) }
    } finally {
      tickBusy = false
    }
  }

  // 独立定时器：周期只做 tickOnce（纯内存比较），与上游抓取轮询完全无关。
  // options.timers 可注入（测试用假定时器）；options.signal 中止时自动停。
  // options.shouldTick：宿主正忙（app 的一轮抓取/推送还没结束）时返回 false 跳过本轮，
  //   避免快轮询在入队临界区里抢锁、把一次正常入队挤成 busy。
  // options.reloadMs：>0 时每隔这么久 stat 一次状态文件，变了才重读（--watch 用 1000ms）。
  function startTicker (options = {}) {
    if (ticker) return ticker
    const snap = ensureMirror()
    const wanted = Number.isInteger(options.intervalMs) ? options.intervalMs : snap.config.tickIntervalMs
    const intervalMs = Math.min(LIMITS.tickIntervalMs.max, Math.max(LIMITS.tickIntervalMs.min, Number.isInteger(wanted) ? wanted : DEFAULTS.tickIntervalMs))
    const reloadMs = Number.isInteger(options.reloadMs) && options.reloadMs > 0 ? options.reloadMs : 0
    const timers = options.timers || { setInterval, clearInterval }
    let lastReloadAt = 0
    const controller = {
      intervalMs,
      reloadMs,
      running: true,
      stop () {
        if (!controller.running) return
        controller.running = false
        timers.clearInterval(timer)
        if (ticker === controller) ticker = null
      }
    }
    const run = () => {
      if (!controller.running) return Promise.resolve(null)
      if (typeof options.shouldTick === 'function' && options.shouldTick() === false) return Promise.resolve(null)
      let reload = false
      if (reloadMs > 0) {
        const at = now()
        if (lastReloadAt === 0 || at - lastReloadAt >= reloadMs) {
          lastReloadAt = at
          reload = true
        }
      }
      return tickOnce(undefined, { reload }).then((res) => {
        if (res && res.due && res.result && res.result.sent && typeof options.onSent === 'function') options.onSent(res)
        else if (res && res.result && res.result.error && typeof options.onError === 'function') options.onError(res.result)
        else if (res && res.error && typeof options.onError === 'function') options.onError(res.error)
        return res
      }).catch((e) => {
        if (typeof options.onError === 'function') options.onError(errorViewOf(e))
        return null
      })
    }
    const timer = timers.setInterval(run, intervalMs)
    // 库内嵌（app 进程本身常驻）时 unref，避免定时器把进程吊住；CLI `--watch` 传 unref:false，
    // 否则「启动后立刻退出」——只打印一行就没了。
    if (options.unref !== false && timer && typeof timer.unref === 'function') timer.unref()
    if (options.signal && typeof options.signal.addEventListener === 'function') {
      options.signal.addEventListener('abort', () => controller.stop(), { once: true })
    }
    ticker = controller
    return controller
  }

  // 关闭意图（v3.551 #4）：配置是人手写/模板生成的，`"enabled": "false"` 与 `0` 都很常见。
  // 旧实现只认布尔 false ⇒ 字符串形态被 validateConfig 判「类型错」后整份回落 lastGoodConfig
  // （它可能是 enabled:true），关闭意图被静默翻转成「继续发」。
  const FALSE_INTENTS = new Set(['false', '0', 'off', 'no', 'disabled'])
  const isFalseIntent = (value) => {
    if (value === false || value === 0) return true
    if (typeof value === 'string') return FALSE_INTENTS.has(value.trim().toLowerCase())
    return false
  }
  // JSON 读不出来（截断/坏字符）时，只能从原始文本里找关闭意图。只认 `"enabled"` 这个键，
  // 且值必须是 false/0/off/no/disabled（可带引号）——「文件坏了大半、开关还是想关」比
  // 「文件坏了就当没关」安全：后者会拿 lastGoodConfig 继续发。
  // S8786：原实现是一条 `\s*:\s*"?\s*` 的正则，静态分析判为超线性回溯；这里改成
  // 与正则等价的一次性线性扫描（只认 `"enabled"` 键，值取 false/0/off/no/disabled，
  // 大小写不敏感，值后必须是边界），语义与旧正则逐条一致。
  function hasDisabledIntentInText (text) {
    if (typeof text !== 'string') return false
    const KEY = '"enabled"'
    const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v'
    const isWordChar = (ch) => /[A-Za-z0-9_]/.test(ch)
    let from = 0
    for (;;) {
      const at = text.indexOf(KEY, from)
      if (at < 0) return false
      from = at + KEY.length
      let i = from
      while (i < text.length && isSpace(text[i])) i += 1
      if (text[i] !== ':') continue
      i += 1
      while (i < text.length && isSpace(text[i])) i += 1
      if (text[i] === '"') {
        i += 1
        while (i < text.length && isSpace(text[i])) i += 1
      }
      for (const value of FALSE_INTENTS) {
        if (text.slice(i, i + value.length).toLowerCase() !== value) continue
        const after = text[i + value.length]
        if (after === undefined || !isWordChar(after)) return true
      }
    }
  }

  function readConfig () {
    let stat = null
    try { stat = fs.statSync(configPath) } catch (e) { stat = null }
    const sig = stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : 'missing'
    if (configCache && configCache.sig === sig) return configCache.read
    const read = readJsonFile(configPath, CONFIG_MAX_BYTES)
    let result
    if (read.status === 'missing') {
      result = { status: 'missing', ok: false, config: null, errors: ['配置文件不存在（默认关闭）'], explicitDisabled: true }
    } else if (read.status !== 'ok') {
      const text = typeof read.text === 'string' ? read.text : ''
      result = {
        status: read.status,
        ok: false,
        config: null,
        errors: [`配置文件不可读（${read.error || read.status}）`],
        explicitDisabled: hasDisabledIntentInText(text)
      }
    } else {
      const validated = validateConfig(read.value)
      // 用户在文件里显式写了关闭（布尔 false / 字符串 "false" / 0 …）：读路径必须优先尊重关闭。
      const explicitDisabled = Boolean(read.value && typeof read.value === 'object' && !Array.isArray(read.value) &&
        isFalseIntent(read.value.enabled))
      result = { status: 'ok', ok: validated.ok, config: validated.config, errors: validated.errors, explicitDisabled }
    }
    configCache = { sig, read: result }
    return result
  }

  function readState () {
    const read = readJsonFile(statePath, STATE_MAX_BYTES)
    if (read.status === 'missing') return { state: emptyState(), status: 'missing' }
    if (read.status !== 'ok') {
      // 坏状态不能静默丢。但 tooLarge 是**不可恢复**的：内容没读出来（read.text === null），
      // 既留不了证，也不能用空状态继续写盘——下一次 writeState 会把整份待发条目覆盖掉。
      // 故 tooLarge 直接 fail-closed（fatal），由调用方拒绝任何写入，把原文件完整留给人工处理。
      const kept = quarantine(statePath, read.text, now())
      const fatal = read.status === 'tooLarge'
      log(`⚠️ 攒批状态文件${fatal ? '过大（超出 32 MiB 上限）' : `损坏（${read.error || read.status}）`}` +
        `${kept ? `，已保留副本 ${kept}` : ''}，${fatal ? '本轮拒绝写入（保护原文件）' : '本轮从空状态继续'}`)
      return { state: emptyState(), status: read.status, quarantine: kept, fatal }
    }
    const { state, repaired } = normalizeState(read.value)
    if (repaired) log('⚠️ 攒批状态文件字段异常，已按可识别部分修复（坏条目已丢弃）')
    return { state, status: 'ok', repaired, fatal: false }
  }

  function ensureDir () {
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { /* 已存在或权限问题：写盘会给出真实错误 */ }
  }

  function writeState (state) {
    state.schema = SCHEMA
    state.updatedAt = now()
    ensureDir()
    const text = JSON.stringify(state)
    // 写侧也守 32MiB：写出比读上限还大的状态会让下一次 readState fail-closed（队列永久卡死）。
    if (Buffer.byteLength(text, 'utf8') > STATE_MAX_BYTES) {
      log('⚠️ 攒批状态将超过 32 MiB 上限，本轮拒绝写入（请人工清理队列）')
      return false
    }
    const ok = writeAtomic(statePath, text, '攒批状态')
    if (!ok) log('⚠️ 攒批状态落盘失败（本轮改动只在内存里，重启会丢）')
    // 写成功后刷新镜像签名：下一次 reloadMirror 不该把「自己刚写的」当成别人改的。
    mirrorSig = ok ? stateSig() : ''
    return ok
  }

  // 生效配置（v3.550 #5）：
  //   · 配置文件**不存在** ⇒ enabled:false（默认关闭）。绝不回退 lastGoodConfig——删配置不能变成「继续发」；
  //   · 合法 ⇒ 用文件里的值；
  //   · 非法但文件里显式 enabled:false ⇒ 仍按关闭生效（其它字段坏不把开关顶开）；
  //   · 其余非法 ⇒ 回落 lastGoodConfig；再没有就全关（安全默认）。
  // 返回值带 source/errors，调用方（状态接口/日志）必须把这些错误显示出来——需求②「不得静默生效」。
  function effectiveConfig (state) {
    const read = readConfig()
    const lastGood = state && state.lastGoodConfig
    const disabledBase = { ...DEFAULTS, ...(lastGood || {}), enabled: false }
    if (read.status === 'missing') {
      return { config: { ...DEFAULTS, enabled: false }, source: 'defaults', errors: [], fileStatus: 'missing' }
    }
    if (read.ok) return { config: read.config, source: 'file', errors: [], fileStatus: 'ok' }
    if (read.explicitDisabled) {
      return { config: disabledBase, source: 'file-disabled', errors: read.errors, fileStatus: read.status }
    }
    return {
      config: lastGood ? { ...DEFAULTS, ...lastGood } : { ...DEFAULTS, enabled: false },
      source: lastGood ? 'last-good' : 'defaults',
      errors: read.errors,
      fileStatus: read.status
    }
  }

  function rememberConfig (state, config) {
    const current = state.lastGoodConfig
    if (current && current.enabled === config.enabled && current.timeEnabled === config.timeEnabled &&
      current.timeMinutes === config.timeMinutes && current.countEnabled === config.countEnabled &&
      current.count === config.count && current.hourlyEnabled === config.hourlyEnabled &&
      current.hourlyMinute === config.hourlyMinute && current.hourlySecond === config.hourlySecond &&
      current.earlyStartMinute === config.earlyStartMinute && current.earlyEndMinute === config.earlyEndMinute &&
      current.earlyStepSeconds === config.earlyStepSeconds && current.tickIntervalMs === config.tickIntervalMs) return false
    state.lastGoodConfig = {
      enabled: config.enabled,
      timeEnabled: config.timeEnabled,
      timeMinutes: config.timeMinutes,
      countEnabled: config.countEnabled,
      count: config.count,
      hourlyEnabled: config.hourlyEnabled,
      hourlyMinute: config.hourlyMinute,
      hourlySecond: config.hourlySecond,
      earlyStartMinute: config.earlyStartMinute,
      earlyEndMinute: config.earlyEndMinute,
      earlyStepSeconds: config.earlyStepSeconds,
      tickIntervalMs: config.tickIntervalMs
    }
    return true
  }

  // 临界区：拿锁 → 读状态 → 交给 fn(state)（可返回 { result, write }）→ 需要时落盘 → 放锁。
  // v3.550 #2：落盘失败必须 fail-closed —— 返回 ok:false / persisted:false，调用方（xbk_app）
  // 据此不写判重缓存、不计 success、下轮重试；旧实现返回 ok:true，条目只存在内存里，重启即丢。
  function withState (fn) {
    const lock = acquireLock(lockPath, log)
    if (!lock.ok) return { ok: false, busy: lock.reason === 'busy', lock }
    try {
      const read = readState()
      if (read.fatal) return { ok: false, persisted: false, fatal: true, status: read.status, state: read.state }
      const state = read.state
      // 快轮询镜像同步：入队是本进程唯一的新条目来源，这里同步后 100ms tick 才能看到它。
      syncMirror(state, effectiveConfig(state).config)
      // CodeQL js/useless-expression：`fn(...) || {}` 被读成「调用结果恒为真」。
      // 这里要防的是 fn 返回 undefined/null（调用方漏 return），显式判对象形状，语义更直白。
      const rawOutcome = fn(state, now())
      const outcome = (rawOutcome && typeof rawOutcome === 'object') ? rawOutcome : {}
      if (outcome.write === false) return { ok: true, wrote: false, state, status: read.status, result: outcome.result }
      const wrote = writeState(state)
      if (!wrote) return { ok: false, persisted: false, wrote: false, state, status: read.status, result: outcome.result }
      return { ok: true, wrote: true, state, status: read.status, result: outcome.result }
    } finally {
      releaseLock(lockPath, lock.fd, lock.token)
    }
  }

  // 需求⑨：入队（先写盘再算「受理成功」）。同一 key 只入队一次（跨轮重复抓到也不会重复攒）。
  // v3.551 #1：撞硬上限**必须报部分失败**。旧实现对超限条目只是 capped++ 却仍返回 ok:true，
  // app 据此把整批 candidates 写进 pushedKeys 并计 success —— 没入队的条目永久丢（下轮 304 直接跳过），
  // 日志还写「条目不丢」。现在 capped>0 ⇒ ok:false/partial:true + acceptedIndexes（真正落盘的原始下标），
  // 由 app 只为这些下标写判重缓存、把 capped 计入失败并登记 pendingWork。
  function enqueue (items, { baseUrl = '' } = {}) {
    const list = Array.isArray(items) ? items : []
    if (list.length === 0) return { ok: true, added: 0, pending: null, skipped: 0 }
    const outcome = withState((state, nowMs) => {
      const seen = new Set(state.items.map((entry) => entry.key))
      let added = 0
      let skipped = 0
      let capped = 0
      const acceptedIndexes = []
      for (let index = 0; index < list.length; index++) {
        const entry = toEntry(list[index], baseUrl, nowMs)
        if (!entry) { skipped += 1; continue }
        if (seen.has(entry.key)) { skipped += 1; continue }
        // 容量判定放在「条目本身有效且不重复」之后：capped 只统计**本该入队却被上限挡掉**的条目，
        // 把重复/非法条目算成容量不足会让失败计数与日志虚报。
        if (state.items.length >= MAX_PENDING) { capped += 1; continue }
        seen.add(entry.key)
        state.items.push(entry)
        acceptedIndexes.push(index)
        added += 1
      }
      if (added > 0 && state.windowStart === 0) state.windowStart = nowMs
      if (added > 0 && quietInfo(nowMs).inQuiet) state.quietSuppressed = true
      const cfg = effectiveConfig(state)
      rememberConfig(state, cfg.config)
      if (added > 0) log(`📥 攒批 +${added} 条（待发 ${state.items.length} 条，窗口起点 ${formatTime(state.windowStart)}）`)
      if (state.items.length > MAX_PENDING_WARN) {
        log(`⚠️ 攒批待发 ${state.items.length} 条（超过 ${MAX_PENDING_WARN} 条；分条发送会自动拆成多条消息）`)
      }
      if (capped > 0) {
        log(`⚠️ 攒批待发已达硬上限 ${MAX_PENDING} 条：本轮 ${capped} 条未入队（未写进状态文件，按失败计；下一轮强制全量重抓再试）`)
      }
      return {
        result: {
          ok: capped === 0,
          added,
          skipped,
          capped,
          pending: state.items.length,
          windowStart: state.windowStart,
          acceptedIndexes
        }
      }
    })
    if (outcome.ok !== true) return outcome
    if (outcome.result && outcome.result.capped > 0) {
      // 落盘成功但没全收：ok 必须为 false，且显式区分「部分受理」与「完全没受理」。
      return { ...outcome, ok: false, partial: true, persisted: outcome.wrote !== false }
    }
    return outcome
  }

  // 状态文件是否已存在（仅存在性检查，不读内容、不建目录/锁）：xbk-digest 在没有攒批队列时
  // 直接跳过清理。路径归属在 xbk-batch（resolveDir 解析的目录 + FILES.state 常量），
  // 不在调用点用非字面量路径做 fs 探测。
  function hasStateFile () {
    return fs.existsSync(statePath)
  }

  // DR1：汇总推送（xbk-digest --send）已经把某些条目直发出去了，攒批队列里不该再推一遍。
  // 走与攒批自身完全相同的临界区（同一把 batch.lock + readState/writeState 规范化口径）：
  // 读 → 按 key 精确过滤 → 有变化才原子写回，保留状态其它字段（lastSentAt/lastFlush/lastError/
  // lastEarlySlotAt/earlyWindowSent 等都不动）。队列被清空时与「发完清零」同口径把 windowStart
  // 归零并清掉 quietSuppressed——否则下一条入队会沿用旧窗口起点/夜间补发标记而被立刻发出。
  // expectedDigests（可选）：已发送条目的版本快照，[{ key, digest }] 或 { key: 规范化 JSON }。
  // 提供时只在队列条目仍与已发出版本一致时才移除——防止「digest 取到旧内容 → 攒批释放删掉该 key →
  // 入队写入修订版 → digest 清理按 key 误删修订版」把更新丢掉（版本比对不符一律保留在队列，宁可重推不丢）。
  // 快照收进 Map（不按外部字符串直接下标本对象）；无命中/没有条目时 write:false，不重写状态、
  // 不创建文件（含状态文件损坏时只留证、不覆盖）。
  function removeKeys (keys, expectedDigests) {
    const wanted = new Set()
    for (const raw of Array.isArray(keys) ? keys : []) {
      if (raw === undefined || raw === null) continue
      const key = String(raw)
      if (key) wanted.add(key)
    }
    if (wanted.size === 0) return { ok: true, removed: 0, removedKeys: [], pending: null, skipped: true }
    const expected = new Map()
    if (Array.isArray(expectedDigests)) {
      for (const pair of expectedDigests) {
        if (pair && typeof pair.key === 'string' && typeof pair.digest === 'string' && pair.key) {
          expected.set(pair.key, pair.digest)
        }
      }
    } else if (expectedDigests && typeof expectedDigests === 'object') {
      for (const [key, digest] of Object.entries(expectedDigests)) {
        if (typeof digest === 'string' && key) expected.set(key, digest)
      }
    }
    // v3.565：比较已发送版本时忽略展示派生的 perJinText——升级后旧队列条目可能为空、新条目带值；
    // 只比 key/内容，避免“已发出去但因为每斤价字段不同而留在队列再推一次”。
    const comparable = (value) => {
      try {
        const o = typeof value === 'string' ? JSON.parse(value) : value
        if (o && typeof o === 'object') {
          const copy = { ...o }
          delete copy.perJinText
          return JSON.stringify(copy)
        }
      } catch (e) {
        return JSON.stringify(value || null)
      }
      return JSON.stringify(value || null)
    }
    const outcome = withState((state) => {
      const kept = []
      const removedKeys = []
      for (const entry of state.items) {
        const key = itemKeyOf(entry)
        if (!wanted.has(key)) { kept.push(entry); continue }
        if (expected.size > 0) {
          const sent = expected.get(key) || ''
          if (!sent || comparable(entry.digest) !== comparable(sent)) { kept.push(entry); continue }
        }
        removedKeys.push(key)
      }
      if (removedKeys.length === 0) {
        return { write: false, result: { removed: 0, removedKeys: [], pending: state.items.length } }
      }
      state.items = kept
      if (state.items.length === 0) {
        state.windowStart = 0
        state.quietSuppressed = false
      }
      log(`🧹 汇总已发送：攒批队列移除 ${removedKeys.length} 条（待发 ${state.items.length} 条）`)
      return { result: { removed: removedKeys.length, removedKeys, pending: state.items.length } }
    })
    if (outcome.ok !== true) return outcome
    const result = outcome.result || {}
    return {
      ...outcome,
      removed: result.removed || 0,
      removedKeys: Array.isArray(result.removedKeys) ? result.removedKeys : [],
      pending: result.pending === undefined ? null : result.pending
    }
  }

  async function sendChunks (rendered) {
    const sentIndexes = []
    if (typeof send !== 'function') {
      const err = new BatchError('没有可用的发送函数（send 未注入，CLI 请检查推送模块）', 3)
      return { sentIndexes, error: err }
    }
    try {
      for (const chunk of rendered.chunks) {
        if (chunk.index > 1 && sendIntervalMs > 0) await sleep(sendIntervalMs)
        await send(chunk.sendTitle, chunk.html)
        sentIndexes.push(chunk.index)
      }
      return { sentIndexes, error: null }
    } catch (err) {
      return { sentIndexes, error: err }
    }
  }

  // v3.566：发送前按当前生效规则重匹配队列（入队后新增的屏蔽词 / TTL 要即时生效）。
  // 放在 maybeFlush 求 due **之前**（部分被拦后 windowStart 要按剩余条目重算，due 跟着变），
  // 手动 flush 也走这里。被拦条目立刻落盘，发送失败也不会再带回来重试。
  let lastPruneWarn = ''
  function pruneQueue (state, nowMs) {
    if (state.items.length === 0) return { blocked: 0, ok: true }
    const rechecked = pruneBlockedEntries(state.items, {
      cacheDir: rulesDir,
      defaults: filterContext.defaults,
      keyword: filterContext.keyword
    })
    if (!rechecked.ok) {
      // fail-open：读不到/读坏了规则时一条都不删，照原样发送（丢条目比放错更糟）。
      // 同一告警每个 runtime 只打一次（app 每轮都会走到这里，规则坏着不能每 5 秒刷一行）。
      const message = `⚠️ 攒批重匹配跳过（当前规则不可用，队列照原样发送）：${safeErrorMessage(rechecked.error)}`
      if (message !== lastPruneWarn) {
        lastPruneWarn = message
        log(message)
      }
      return { blocked: 0, ok: true }
    }
    lastPruneWarn = ''
    if (rechecked.blocked.length === 0) return { blocked: 0, ok: true }
    const blockedCount = rechecked.blocked.length
    const before = { items: state.items, windowStart: state.windowStart, quietSuppressed: state.quietSuppressed }
    state.items = rechecked.kept
    if (state.items.length === 0) {
      // 与「发完清零」/ removeKeys 同口径：只归零 windowStart 会留下 quietSuppressed=true，
      // evaluateDue 下一轮会把新入队条目当 07:00 补发立刻发出去（绕过时间/条数窗口）。
      state.windowStart = 0
      state.quietSuppressed = false
    } else {
      // 部分被拦：窗口起点按剩余条目最早入队时间重算（旧起点可能正是被删掉的那条）。
      let earliest = 0
      for (const entry of state.items) {
        const at = addedAtOf(entry)
        if (at > 0 && (earliest === 0 || at < earliest)) earliest = at
      }
      if (earliest > 0) state.windowStart = earliest
      // 剩下的条目如果都在今天 07:00 之后入队，就不该再带「夜里攒的」补发标记——
      // 否则 evaluateDue 会凭 quietSuppressed=true 把 07:00 后的新条目立刻当补发发出去。
      // 另外 00:00–02:00（静默窗口之前）不算补发时段：那时入队的条目不能打这个标记，否则立刻被发。
      state.quietSuppressed = quietCarryFlag(nowMs, state.items, state.windowStart)
    }
    if (writeState(state) !== true) {
      // 被拦条目没落盘就不能继续发：磁盘上还是旧队列，重启后会把它们再读回来（重复发）。
      state.items = before.items
      state.windowStart = before.windowStart
      state.quietSuppressed = before.quietSuppressed
      log('⚠️ 攒批重匹配：被拦条目落盘失败，本轮不发送（保留原队列，下轮再试）')
      return { blocked: blockedCount, ok: false, error: new Error('被拦条目落盘失败，本轮不发送') }
    }
    log(`🧹 攒批重匹配：当前规则拦下 ${blockedCount} 条已移出队列（剩余 ${state.items.length} 条）`)
    return { blocked: blockedCount, ok: true }
  }

  // 需求⑥/⑨：发送的**临界区内部**实现（调用方已持锁、已读状态）。
  // manual=true 时忽略静默窗口（用户主动行为）与总开关/触发条件。
  // 失败语义：只移除「已成功发出的分条」里的条目，其余原样保留；绝不整批丢弃、绝不重发已成功部分。
  async function flushLocked (state, nowMs, { manual = false, reason = 'manual' } = {}) {
    const cfg = effectiveConfig(state)
    if (!cfg.config.enabled && !manual) return { sent: false, reason: 'disabled' }
    if (state.items.length === 0) return { sent: false, reason: 'empty' }
    if (!manual && quietInfo(nowMs).inQuiet) {
      if (!state.quietSuppressed) {
        state.quietSuppressed = true
        writeState(state)
      }
      return { sent: false, reason: 'quiet' }
    }
    const windowSend = reason === 'early' || reason === 'early-minute'
    let snapshot = null
    if (reason === 'quiet-end') {
      // v3.554：补发按条目真实入队时段打标签（夜里 03:00–03:03），不能贴当前窗口的 06:59–07:01。
      snapshot = quietSnapshotOf(state.items, nowMs)
    } else if (windowSend && earlyEnabled(cfg.config)) {
      snapshot = snapshotOf(earlyWindowInfo(nowMs, cfg.config.earlyStartMinute, cfg.config.earlyEndMinute, cfg.config.earlyStepSeconds))
    }
    const rendered = renderBatch(state.items, { now: nowMs, snapshot })
    if (rendered.count === 0) return { sent: false, reason: 'empty' }
    const outcome = await sendChunks(rendered)
    const done = new Set()
    for (const chunk of rendered.chunks) {
      if (!outcome.sentIndexes.includes(chunk.index)) continue
      for (const item of chunk.items) done.add(String(item.id || item.key))
    }
    state.items = state.items.filter((entry) => !done.has(entry.key))
    if (outcome.error) {
      // v3.550 #10：lastError / 日志一律脱敏后写（sender 的异常里常带 appToken/token）。
      // v3.551 #2：**返回值也只带脱敏视图**——旧实现把原始 error 对象放进 result.error，
      // `--tick --json` 序列化整个 result 时把可枚举的 failures[]（含 appToken=/token= 明文）打到 stdout。
      const view = errorViewOf(outcome.error)
      const message = view.message
      state.lastError = { at: nowMs, message, reason, sentChunks: outcome.sentIndexes.length, messages: rendered.messages }
      state.lastAttemptAt = nowMs
      writeState(state)
      if (outcome.sentIndexes.length > 0) {
        log(`⚠️ 攒批发到第 ${outcome.sentIndexes.length}/${rendered.messages} 条消息失败：${message}；已发出的 ${done.size} 条不再重发，剩余 ${state.items.length} 条下次重试`)
      } else {
        log(`⚠️ 攒批发送失败（${state.items.length} 条保留，下次重试）：${message}`)
      }
      return {
        sent: false,
        error: view,
        message,
        count: rendered.count,
        messages: rendered.messages,
        sentMessages: outcome.sentIndexes.length,
        sentCount: done.size,
        remaining: state.items.length,
        pending: state.items.length,
        reason
      }
    }
    // 全部成功：清零（需求⑤）。只移除「确实渲染进已发分条」的条目——
    // 万一渲染侧漏掉了某条（键不一致/归一化丢字段），它必须留下重试，不能被一句「成功」清空。
    if (state.items.length > 0) {
      log(`⚠️ 攒批发送成功但仍有 ${state.items.length} 条未进入任何分条（键不一致），保留待下次重试：${state.items.slice(0, 3).map((entry) => entry.key).join(',')}`)
    } else {
      state.windowStart = 0
    }
    // 需求⑫②（v3.552）：窗口内每分钟各有一条聚合，成功发完就把「发到哪个分钟边界」记在
    // lastEarlySlotAt 上——本分钟不再发第二条；下一分钟到点再发新的一条。
    // 只有「整批都发完」才算这一分钟已完成（部分成功留下的条目仍要按失败语义立刻重试）。
    // 任何原因的成功发送（early / early-minute / quiet-end / 手动）落在窗口内都算，避免同一分钟发两条。
    if (state.items.length === 0 && earlyEnabled(cfg.config)) {
      const win = earlyWindowInfo(nowMs, cfg.config.earlyStartMinute, cfg.config.earlyEndMinute, cfg.config.earlyStepSeconds)
      if (!win.disabled && win.slotAt > 0) {
        state.lastEarlySlotAt = win.slotAt
        state.lastEarlyAt = win.slotAt // 兼容 v3.551 及更早的读者：字段含义变为「最近一次窗口释放的分钟边界」
        // v3.554：本窗口**实际**发出的消息/线报计数（--status 的「本窗口已发 N 条」按它显示）。
        // 只有完整发完一条（items 清空）才计一次发送点，避免半途失败被算成「已发」。
        const prev = state.earlyWindowSent
        const base = prev && prev.openAt === win.openAt ? prev : { openAt: win.openAt, points: 0, messages: 0, items: 0 }
        state.earlyWindowSent = {
          openAt: win.openAt,
          points: base.points + 1,
          messages: base.messages + rendered.messages,
          items: base.items + done.size,
          at: nowMs
        }
      }
    }
    state.lastSentAt = nowMs
    state.lastSentCount = done.size
    state.lastFlush = { at: nowMs, count: state.lastSentCount, messages: rendered.messages, reason }
    state.lastError = null
    state.quietSuppressed = false
    const persisted = writeState(state)
    log(`📤 攒批已发：${state.lastSentCount} 条线报 / ${rendered.messages} 条消息（原因 ${reasonText(reason)}）`)
    if (!persisted) log('⚠️ 攒批已发出但状态清零未落盘：下次检查可能重发同一批（请检查磁盘/权限）')
    return {
      sent: true,
      count: state.lastSentCount,
      messages: rendered.messages,
      reason,
      title: rendered.title,
      persisted,
      pending: 0
    }
  }

  // 发送/入队共用的临界区外壳：拿锁 → 心跳 → 执行 → 停心跳 → 按 token 释放。
  async function runLocked (fn) {
    const lock = acquireLock(lockPath, log)
    if (!lock.ok) return { sent: false, busy: lock.reason === 'busy', reason: 'busy', error: null }
    const beat = setInterval(() => { refreshLock(lockPath, lock.token) }, LOCK_HEARTBEAT_MS)
    if (typeof beat.unref === 'function') beat.unref()
    try {
      return await fn()
    } finally {
      clearInterval(beat)
      releaseLock(lockPath, lock.fd, lock.token)
    }
  }

  async function flush ({ manual = false, reason = 'manual' } = {}) {
    return runLocked(async () => {
      const read = readState()
      if (read.fatal) return { sent: false, reason: 'state-unreadable', fatal: true, pending: null }
      const nowMs = now()
      const cfg = effectiveConfig(read.state)
      syncMirror(read.state, cfg.config)
      const pruned = pruneQueue(read.state, nowMs)
      if (!pruned.ok) return { sent: false, reason: 'state-write-failed', error: pruned.error, message: safeErrorMessage(pruned.error), pending: read.state.items.length, remaining: read.state.items.length, due: reason }
      const result = await flushLocked(read.state, nowMs, { manual, reason })
      return { ...result, due: reason }
    })
  }

  async function maybeFlush () {
    return runLocked(async () => {
      const read = readState()
      if (read.fatal) return { sent: false, reason: 'state-unreadable', fatal: true, pending: null }
      const state = read.state
      const nowMs = now()
      const cfg = effectiveConfig(state)
      // 发送（含失败）都会原地改 state：先把镜像指向同一个对象，tick 立刻看到 lastEarlySlotAt/queue 变化。
      syncMirror(state, cfg.config)
      const pruned = pruneQueue(state, nowMs)
      if (!pruned.ok) return { sent: false, reason: 'state-write-failed', error: pruned.error, message: safeErrorMessage(pruned.error), pending: state.items.length, remaining: state.items.length }
      const due = evaluateDue({ state, config: cfg.config, nowMs })
      if (!due.due) {
        // 静默期内「本该发」的批次打上补发标记（07:00 之后第一轮补发）；顺带记住 lastGoodConfig。
        let changed = rememberConfig(state, cfg.config)
        if (due.reason === 'quiet' && state.items.length > 0 && !state.quietSuppressed) {
          state.quietSuppressed = true
          changed = true
        }
        // v3.554：到点但没东西可发（空点，或只有本段内新增）也必须把该点标记为已处理，
        // 否则下一次入队会把它当成「还没发」而插播一条不在网格上的消息。
        const slotAt = earlySlotToAdvance(state, cfg.config, nowMs)
        if (slotAt > 0) {
          state.lastEarlySlotAt = slotAt
          state.lastEarlyAt = slotAt
          changed = true
        }
        if (changed) writeState(state)
        return { sent: false, reason: due.reason, pending: state.items.length, marked: slotAt > 0, lastEarlySlotAt: state.lastEarlySlotAt || null }
      }
      if (rememberConfig(state, cfg.config)) writeState(state)
      const result = await flushLocked(state, nowMs, { reason: due.reason })
      return { ...result, due: due.reason }
    })
  }

  // 快速判据：配置**明确关闭**时不必读状态文件（每 5 s 一轮的常驻运行不该为攒批读盘）。
  // 缺失配置 = 关闭（v3.550 #5）；非法配置里显式 enabled:false 也算关闭；其余交给
  // status()/maybeFlush 走完整判定（可能靠 lastGood 继续攒批）。
  function isDisabled () {
    const read = readConfig()
    if (read.status === 'missing') return true
    if (read.status !== 'ok' || !read.ok) return read.explicitDisabled === true
    return read.config.enabled === false
  }

  // 需求⑩：可观测。纯读（不写盘），任何时刻都能安全调用。
  function status () {
    const read = readState()
    const state = read.state
    const cfg = effectiveConfig(state)
    // 快轮询镜像同步：状态页/运行入口每轮本来就读盘，顺手把镜像更新到最新（不额外读一次）。
    if (!read.fatal) syncMirror(state, cfg.config)
    const nowMs = now()
    const quiet = quietInfo(nowMs)
    // v3.566：状态页与实发同口径——按当前规则只读重判（不写状态），待发条数/下次预计都按剩余条目算，
    // 否则加了屏蔽词后 --status 还会说「条数到·下次预计现在」，实际却不会发。
    let recheckBlocked = 0
    let viewState = state
    if (!read.fatal && state.items.length > 0) {
      const rc = pruneBlockedEntries(state.items, { cacheDir: rulesDir, defaults: filterContext.defaults, keyword: filterContext.keyword })
      if (rc.ok && rc.blocked.length > 0) {
        recheckBlocked = rc.blocked.length
        const kept = rc.kept
        const times = kept.map((entry) => addedAtOf(entry)).filter((at) => at > 0)
        const winStart = times.length ? Math.min(...times) : state.windowStart
        viewState = { ...state, items: kept, windowStart: winStart, quietSuppressed: quietCarryFlag(nowMs, kept, winStart) }
      }
    }
    const next = nextSendAt({ state: viewState, config: cfg.config, nowMs })
    const pending = viewState.items.length
    const addedTimes = viewState.items.map((entry) => entry.addedAt).filter((at) => Number.isFinite(at) && at > 0)
    return {
      enabled: !!cfg.config.enabled,
      config: {
        timeEnabled: cfg.config.timeEnabled,
        timeMinutes: cfg.config.timeMinutes,
        countEnabled: cfg.config.countEnabled,
        count: cfg.config.count,
        hourlyEnabled: cfg.config.hourlyEnabled,
        hourlyMinute: cfg.config.hourlyMinute,
        hourlySecond: cfg.config.hourlySecond,
        earlyStartMinute: cfg.config.earlyStartMinute,
        earlyEndMinute: cfg.config.earlyEndMinute,
        earlyStepSeconds: cfg.config.earlyStepSeconds,
        tickIntervalMs: cfg.config.tickIntervalMs,
        earlyEnabled: earlyEnabled(cfg.config)
      },
      configSource: cfg.source,
      configErrors: cfg.errors,
      pending,
      blocked: recheckBlocked,
      oldestAt: addedTimes.length ? Math.min(...addedTimes) : null,
      newestAt: addedTimes.length ? Math.max(...addedTimes) : null,
      windowStart: viewState.windowStart || null,
      lastSentAt: state.lastSentAt || null,
      lastSentCount: state.lastSentCount || 0,
      lastFlush: state.lastFlush,
      lastError: state.lastError,
      quietSuppressed: viewState.quietSuppressed === true,
      lastEarlyAt: state.lastEarlyAt || null,
      lastEarlySlotAt: state.lastEarlySlotAt || null,
      earlyWindowSent: state.earlyWindowSent || null,
      earlyWindow: (() => {
        if (!earlyEnabled(cfg.config)) return { enabled: false, active: false, openAt: null, closeAt: null }
        const win = earlyWindowInfo(nowMs, cfg.config.earlyStartMinute, cfg.config.earlyEndMinute, cfg.config.earlyStepSeconds)
        return {
          enabled: !win.disabled,
          active: win.active,
          closing: win.closing === true,
          openAt: win.openAt || null,
          closeAt: win.closeAt || null,
          slotAt: win.slotAt || null,
          slotIndex: win.slotIndex,
          slotCount: win.slotCount,
          pointCount: win.pointCount,
          stepSeconds: win.stepSeconds,
          nextSlotAt: win.nextSlotAt || null
        }
      })(),
      // 需求⑫（v3.552）：状态页要能看出「窗口内逐分钟发送」当前处于哪一分钟、下一分钟会不会发。
      earlySlot: earlySlotStatus({ state: viewState, config: cfg.config, nowMs }),
      quiet: { inQuiet: quiet.inQuiet, endsAt: quiet.todayEndsAt },
      nextSendAt: next ? next.at : null,
      nextReason: next ? next.reason : 'empty',
      stateFile: statePath,
      configFile: configPath,
      stateStatus: read.status,
      stateFatal: read.fatal === true
    }
  }

  // 配置写入：先校验全部字段，任何一项非法 ⇒ 不落盘、返回逐项错误（需求②「保持原配置」）。
  // 基线选择（v3.550 #5）：配置缺失时从 DEFAULTS 起（enabled:false）——不能拿 lastGoodConfig
  // 当基线，否则「删了配置再 --set count=30」会悄悄把攒批重新打开。
  function writeConfig (patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, errors: ['配置必须是 JSON 对象'] }
    }
    const currentRead = readConfig()
    const lastGood = readState().state.lastGoodConfig
    let base
    if (currentRead.status === 'missing') base = { ...DEFAULTS }
    else if (currentRead.ok) base = configFromInput(currentRead.config)
    else if (currentRead.explicitDisabled) base = { ...DEFAULTS, ...(lastGood || {}), enabled: false }
    else base = configFromInput(lastGood || DEFAULTS)
    const merged = { ...base, ...configFromInput(patch) }
    const validated = validateConfig(merged)
    if (!validated.ok) return { ok: false, errors: validated.errors, config: null }
    const payload = { schema: SCHEMA, ...validated.config, updatedAt: now() }
    ensureDir()
    const ok = writeAtomic(configPath, JSON.stringify(payload, null, 2), '攒批配置')
    if (!ok) return { ok: false, errors: [`配置落盘失败（${configPath}）`], config: null }
    configCache = null
    return { ok: true, config: validated.config, errors: [] }
  }

  return {
    dir,
    configPath,
    statePath,
    lockPath,
    readConfig,
    readState,
    effectiveConfig,
    isDisabled,
    status,
    enqueue,
    hasStateFile,
    removeKeys,
    flush,
    maybeFlush,
    tickOnce,
    startTicker,
    writeConfig,
    setFilterContext,
    render: (entries, opts) => renderBatch(entries, opts)
  }
}

// readConfig 的 config 已带 schema/updatedAt，写回时只保留可编辑字段（与 Pure.configFromInput 同口径）。
function configFromInput (input) {
  return Pure.configFromInput(input)
}

// 缓存目录（v3.550 #11）：必须与 xbk_app 的 MessageStore.cacheDir 同口径，否则 CLI 写的配置
// 运行侧读不到（生产 systemd 用 XBK_CACHE_DIR=/home/ubuntu/xbk-prod-cache，CLI 旧实现却落到
// <仓库>/xianbaoku_cache ⇒ --status 永远显示「未配置」、--set 写完也不生效）。
//   1) XBK_BATCH_DIR（攒批专用，显式覆盖一切）；
//   2) XBK_CACHE_DIR（与 MessageStore 一致：**只采纳绝对路径**，相对路径告警并忽略）；
//   3) <仓库>/xianbaoku_cache（并行 worker 用 xianbaoku_cache_p<XBK_PARALLEL_ID>，与 MessageStore 的
//      非法值回退目录同名）。
function resolveDir (env = process.env) {
  if (env.XBK_BATCH_DIR) return path.resolve(env.XBK_BATCH_DIR)
  const cache = typeof env.XBK_CACHE_DIR === 'string' ? env.XBK_CACHE_DIR.trim() : ''
  if (cache) {
    if (path.isAbsolute(cache)) return path.resolve(cache)
    if (!warnedRelativeCacheDir) {
      warnedRelativeCacheDir = true
      process.stderr.write(`⚠️ XBK_CACHE_DIR 不是绝对路径（${cache}），已忽略；攒批目录按仓库默认解析\n`)
    }
  }
  const parallel = env.XBK_PARALLEL_ID ? `xianbaoku_cache_p${env.XBK_PARALLEL_ID}` : 'xianbaoku_cache'
  return path.join(__dirname, '..', parallel)
}

function resolveSendInterval (env = process.env) {
  const raw = env.XBK_BATCH_SEND_INTERVAL_MS
  if (raw === undefined || raw === null || raw === '') return DEFAULT_SEND_INTERVAL_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_SEND_INTERVAL_MS
}

// ── 发送模块（可注入；CLI 默认 xbk_sendNotify_slim，测试用替身）─────────────────
function loadSender (env = process.env) {
  const target = env.XBK_BATCH_SEND_MODULE || path.join(__dirname, '..', 'xbk_sendNotify_slim.js')
  let mod
  try {
    mod = require(target) // nosemgrep（发送模块注入点：默认本仓根，测试/自检才换实现）
  } catch (err) {
    throw new BatchError(`推送模块加载失败（${target}）：${safeErrorMessage(err)}`, 3)
  }
  if (!mod || typeof mod.sendNotify !== 'function') {
    throw new BatchError(`推送模块没有导出 sendNotify：${target}`, 3)
  }
  return (title, html) => mod.sendNotify(title, html)
}

// ── CLI ───────────────────────────────────────────────────────────────────────
const USAGE = `线报攒批推送（xbk-batch）

用法：
  node scripts/xbk-batch.js --status [--json]        查看配置、待发条数、最早一条、上次/下次发送
  node scripts/xbk-batch.js --flush-now [--preview]  立刻把攒的发掉（用户主动行为，不受夜间静默限制）
  node scripts/xbk-batch.js --tick [--json]          到点就发（建议 cron 每分钟一次，负责 07:00 补发）
  node scripts/xbk-batch.js --watch [--interval 100] 前台常驻快轮询（**调试/临时替班**；生产的自动发送由 app 进程内 ticker 负责）
  node scripts/xbk-batch.js --config [--json]        查看当前生效配置与校验错误
  node scripts/xbk-batch.js --set k=v[,k=v...]       修改配置（全部合法才落盘，非法时逐项报错且保持原配置）

配置项（默认值）：
  enabled=false        总开关；false = 完全回到逐条立即推送
  timeEnabled=true     是否启用「时间」触发
  timeMinutes=10       时间阈值：1–120 的整数（分钟）
  countEnabled=true    是否启用「条数」触发
  count=20             条数阈值：5–50 的整数（条）
  hourlyEnabled=false  是否启用「整点定点」触发（每小时的第几分第几秒）
  hourlyMinute=30      整点定时的分：0–59 的整数（默认 30 = 每小时 30 分）
  hourlySecond=0       整点定时的秒：0–59 的整数（0 = 0 秒）
  earlyStartMinute=55  提前释放窗口起点（A）：0–59 的整数（每小时 A 分立刻发一次）
  earlyEndMinute=10    提前释放窗口终点（B）：0–59 的整数（下一小时 B 分恢复；A=B 关闭该功能）
  earlyStepSeconds=120 提前释放步长：30–600 的整数（秒，120 = 每 2 分钟一个发送点）
                       窗口 A→B 内从 A 分整起每 N 秒一个发送点（空段不发）；B 永远是发送点：
                       落在网格上就是最后网格点，不在网格上时在 B 单独补一个收尾点，
                       之后 60 秒收尾期，再恢复三条规则
  tickIntervalMs=100   快轮询间隔：100–5000 的整数（毫秒，只影响 --watch 的判定频率）

环境变量：
  XBK_BATCH_DIR                 状态/配置目录（默认读 XBK_CACHE_DIR 的绝对路径，否则 <仓库>/xianbaoku_cache）
  XBK_BATCH_CONFIG              配置文件路径（默认 <XBK_BATCH_DIR>/batch.config.json）
  XBK_BATCH_SEND_MODULE         推送模块路径（默认 <仓库>/xbk_sendNotify_slim.js）
  XBK_BATCH_SEND_INTERVAL_MS    多条消息之间的间隔（默认 3000 ms）

夜间静默固定 02:00–07:00（北京时间）：这 5 小时一条都不发，07:00 第一次检查时补发。
生产部署请显式带 XBK_BATCH_DIR=/home/ubuntu/xbk-prod-cache（与 systemd 的 XBK_CACHE_DIR 同一个目录）。
`

function printJson (value) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

// v3.553（审查可见面 #4）：--tick「未发送」的一句话。原因本身可能带括号，待发数不能再另起一对，
// 否则会出现「本段已聚合（等下一个发送点）（待发 1 条）」。带括号就插到括号里，始终只有一对。
function formatTickNoSend (why, pending) {
  const text = String(why === undefined || why === null ? '' : why)
  const n = Number(pending)
  if (!Number.isFinite(n) || n <= 0 || text.includes('还差 ')) return text
  if (text.endsWith('）')) return `${text.slice(0, -1)}，待发 ${n} 条）`
  return `${text}（待发 ${n} 条）`
}

// v3.553（审查可见面 #5）：--set 改窗口参数后的后果提示。返回空串表示不用提示。
// v3.554（审查掉回 #1）：旧实现读 `after.earlyEnabled`——runtime.status() 顶层根本没有这个字段
// （它在 after.config.earlyEnabled / after.earlyWindow.enabled 里），于是**任何**窗口参数改动都
// 打印「已关闭（A=B=…）」，而且「窗口内改参→当前段不再发送」这一支永远不可达。现在按真实字段判：
//   · 改后 A=B ⇒ 窗口关闭（这就是关窗口的官方开关）；
//   · 改后仍在窗口内、且新参数下当前段已被算作处理过 ⇒ 待发条目留到下一个发送点（不再按原计划发）；
//   · 改后仍在窗口内、当前段还没处理 ⇒ 按新参数在下一个检查点就发（提示新发送点，避免以为没变）；
//   · 不在窗口内 / 队列为空 ⇒ 只提示「按新参数生效」，不编造后果。
function windowChangeHint (before, after, patch) {
  const p = patch || {}
  const touched = p.earlyStartMinute !== undefined || p.earlyEndMinute !== undefined || p.earlyStepSeconds !== undefined
  if (!touched) return ''
  const cfg = after && after.config ? after.config : null
  if (!cfg) return ''
  const a = cfg.earlyStartMinute
  const b = cfg.earlyEndMinute
  if (cfg.earlyEnabled !== true) {
    return a === b
      ? `提前释放窗口已关闭（A=B=${a}），窗口内不再按段聚合。`
      : `提前释放窗口未生效（A=${a} B=${b}）。`
  }
  if (after.enabled !== true) {
    return '攒批总开关是关闭的：窗口参数已保存，但不会发送（先 --set enabled=true）。'
  }
  const prevSlot = before && before.earlySlot ? before.earlySlot : null
  const slot = after.earlySlot || null
  const wasActive = !!(before && before.pending > 0 && prevSlot && prevSlot.active)
  if (!wasActive || !slot || !slot.active) {
    return `提前释放窗口已按新参数生效（${a}→${b} · 每 ${stepLabel(cfg.earlyStepSeconds)}一个发送点）。`
  }
  if (slot.served === true && slot.pending > 0 && !slot.dueNow) {
    const nextAt = slot.nextSlotAt ? formatClockSec(slot.nextSlotAt) : (slot.slotEnd ? formatClockSec(slot.slotEnd) : '下一个发送点')
    return `已改窗口，当前段不再发送（${slot.pending} 条留到 ${nextAt} 的下一个发送点或常规规则）。`
  }
  if (slot.dueNow) {
    return `已改窗口，按新参数当前是第 ${slot.slotIndex + 1}/${slot.pointCount} 个发送点（${formatClockSec(slot.slotAt)}），待发 ${slot.pending} 条本轮检查即发。`
  }
  return `已改窗口，按新参数当前是第 ${slot.slotIndex + 1}/${slot.pointCount} 个发送点（${formatClockSec(slot.slotAt)}）。`
}

// v3.551 #6：--tick 的「未发送」原因与 --status 同口径。旧输出「等待触发条件 / 等待攒满条数」既不给
// 还差多少，也和 --status 的人话（「攒满 20 条才发（当前 7 条，还差 13 条）」）不一致。
// 句式直接复用纯判定层的 countWaitText（countWaitText 不适用时落回 reason 词表）。
function tickReasonText (result, status) {
  const reason = result && result.reason
  const config = status && status.config
  const pending = result && Number.isFinite(result.pending) ? result.pending : null
  if (pending !== null && (reason === 'waiting' || reason === 'waiting-count')) {
    const text = countWaitText(config, pending)
    if (text) return text
  }
  return reasonText(reason)
}

// deps.now 只给测试用（v3.551 #2/#6）：--tick 的两条回归（JSON 不含明文、条数未达标的人话）
// 都要在固定时刻跑，否则落到 02:00–07:00 会变成「夜间静默」、判据就不成立了。
// 生产入口（require.main）不传，仍走 Date.now()。
async function main (argv = process.argv.slice(2), env = process.env, deps = {}) {
  const has = (flag) => argv.includes(flag)
  const valueOf = (flag) => {
    const at = argv.indexOf(flag)
    return at >= 0 ? argv[at + 1] : undefined
  }
  const runtime = createRuntime({
    dir: resolveDir(env),
    env,
    now: deps.now,
    log: (line) => process.stderr.write(line + '\n')
  })
  try {
    if (argv.length === 0 || has('--help') || has('-h')) {
      process.stdout.write(USAGE)
      return 0
    }
    if (has('--config')) {
      const read = runtime.readConfig()
      if (has('--json')) { printJson(read); return read.ok ? 0 : 2 }
      const st = runtime.status()
      process.stdout.write(`配置文件：${runtime.configPath}\n${formatStatus(st)}\n`)
      return st.configErrors.length ? 2 : 0
    }
    if (has('--set')) {
      const parsed = parseSetArgs(valueOf('--set'))
      if (parsed.errors.length) {
        process.stderr.write(parsed.errors.join('\n') + '\n')
        return 2
      }
      const before = runtime.status()
      const written = runtime.writeConfig(parsed.patch)
      if (!written.ok) {
        process.stderr.write('配置未修改（保持原配置）：\n' + written.errors.map((e) => `  ❌ ${e}`).join('\n') + '\n')
        process.stderr.write(USAGE)
        return 2
      }
      const after = runtime.status()
      // v3.553（审查可见面 #5）：改窗口参数的后果要说出来，不能让用户以为「改了还在发」。
      //   · A=B ⇒ 窗口被关掉（这是关窗口的官方开关）；
      //   · 窗口内改 A/B/N ⇒ 当前段已经不存在，攒的条目要等新的发送点/常规规则。
      const touchedWindow = parsed.patch.earlyStartMinute !== undefined || parsed.patch.earlyEndMinute !== undefined || parsed.patch.earlyStepSeconds !== undefined
      if (touchedWindow) {
        const hint = windowChangeHint(before, after, parsed.patch)
        if (hint) process.stdout.write(`提示：${hint}\n`)
      }
      process.stdout.write(`✅ 配置已保存：${runtime.configPath}\n${formatStatus(after)}\n`)
      return 0
    }
    if (has('--status')) {
      const st = runtime.status()
      if (has('--json')) { printJson(st); return 0 }
      process.stdout.write(formatStatus(st) + '\n')
      return 0
    }
    if (has('--flush-now')) {
      if (has('--preview')) {
        const read = runtime.readState()
        // v3.566：预览与实发同口径——实发会先按当前规则重匹配，预览也按同一份规则只读筛一次
        // （不写状态），否则「看到的条数」比真发多。
        const rechecked = pruneBlockedEntries(read.state.items, { cacheDir: resolveRulesDir(env, resolveDir(env)) })
        const kept = rechecked.ok ? rechecked.kept : read.state.items
        // 预览也要如实说明「这次没重判」（规则缺失/损坏），不能静默按未筛队列报数。
        const recheckSkipped = rechecked.ok ? (rechecked.skipped || null) : 'unavailable'
        // 只有规则不可用（损坏/读不到）才告警；没有覆盖文件是正常默认形态，静默（JSON 里仍带 recheckSkipped）。
        if (recheckSkipped === 'unavailable') process.stderr.write(`⚠️ 预览未重判（${safeErrorMessage(rechecked.error)}）\n`)
        const rendered = renderBatch(kept, { now: Date.now() })
        printJson({ preview: true, pending: kept.length, blocked: rechecked.ok ? rechecked.blocked.length : 0, recheckSkipped, messages: rendered.messages, title: rendered.title, chunks: rendered.chunks.map((c) => ({ index: c.index, count: c.items.length, bytes: c.bytes, chars: c.chars })) })
        return 0
      }
      const withSender = createRuntime({ dir: resolveDir(env), env, now: deps.now, log: (line) => process.stderr.write(line + '\n'), send: loadSender(env) })
      const result = await withSender.flush({ manual: true, reason: 'manual' })
      if (result.busy) { process.stderr.write('另一处正在发送，本次未发（条目仍在）\n'); return 0 }
      if (result.fatal) { process.stderr.write('攒批状态文件过大/无法安全读取：本次拒绝写入（请人工检查 batch.state.json）\n'); return 1 }
      if (result.reason === 'empty') { process.stdout.write('没有待发线报，未发送。\n'); return 0 }
      if (result.error) {
        process.stderr.write(`攒批发送失败：${result.message}（已发 ${result.sentCount || 0} 条，剩余 ${result.remaining} 条待重试）\n`)
        return 3
      }
      process.stdout.write(`已发送：${result.count} 条线报 / ${result.messages} 条消息\n`)
      return 0
    }
    if (has('--watch')) {
      // v3.553：前台常驻快轮询。默认每 tickIntervalMs(100) 一轮，只做纯内存「到点没有」判定；
      // 到点才读状态/加锁/渲染/发送。与上游抓取轮询完全分开（抓取仍按原间隔跑）。
      // v3.554（审查掉回 #2）：生产不再依赖这个独立进程——app 进程自己会启动 ticker。
      // 这里保留为**调试口/临时替班**，并每秒按状态文件签名（mtime/size/ino）重读一次镜像，
      // 所以别人（app / 另一个 CLI）入队的条目也能看到；100ms 的轮次本身仍不读盘、不加锁。
      let intervalMs
      const intervalArg = valueOf('--interval')
      if (intervalArg !== undefined) {
        const read = parseIntValue(intervalArg, 'tickIntervalMs', LIMITS.tickIntervalMs)
        if (!read.ok) { process.stderr.write(read.error + '\n'); return 2 }
        intervalMs = read.value
      }
      const withSender = createRuntime({ dir: resolveDir(env), env, now: deps.now, log: (line) => process.stderr.write(line + '\n'), send: loadSender(env) })
      const st = withSender.status()
      if (st.stateFatal) {
        process.stderr.write('攒批状态文件过大/无法安全读取：拒绝写入（请人工检查 batch.state.json）\n')
        return 1
      }
      for (const err of st.configErrors) process.stderr.write(`⚠️ 攒批配置不合法：${err}\n`)
      const ctl = withSender.startTicker({
        intervalMs,
        unref: false,
        // 每秒一次 stat：别人入队/发送后镜像才跟得上（不传 reloadMs 的老调用方仍是零读盘）。
        reloadMs: 1000,
        onSent: (res) => process.stdout.write(`已发送：${res.result.count} 条 / ${res.result.messages} 条消息（${reasonText(res.result.reason)}）\n`),
        onError: (e) => process.stderr.write(`⚠️ 攒批发送失败（条目保留，${Math.round(TICK_RETRY_HOLD_MS / 1000)}s 内不重试）：${(e && e.message) || e}\n`)
      })
      process.stdout.write(`攒批快轮询已启动（调试模式）：每 ${ctl.intervalMs} ms 一轮，每 ${Math.round(ctl.reloadMs / 1000)}s 按状态文件变化重读（${st.enabled ? '攒批开启' : '攒批关闭，不会发送'}）\n`)
      process.stdout.write('提示：生产的自动发送由 xbk_app 进程内的 ticker 负责（systemd 跑控制台/常驻入口即可），本命令只用于调试或临时替班。\n')
      if (!st.enabled) process.stdout.write('提示：先 --set enabled=true 才会真正发送；本进程会一直按当前配置轮询。\n')
      await new Promise((resolve) => {
        const done = () => resolve()
        process.once('SIGINT', done)
        process.once('SIGTERM', done)
      })
      ctl.stop()
      return 0
    }
    if (has('--tick')) {
      const st = runtime.status()
      if (st.stateFatal) {
        process.stderr.write('攒批状态文件过大/无法安全读取：本轮拒绝写入（请人工检查 batch.state.json）\n')
        return 1
      }
      // 注意：st.pending 是「按当前规则只读重判后」的条数；全被拦时 pending=0 但 blocked>0，
      // 这时仍要进 maybeFlush 把被拦条目真正移出队列（否则它们永远留在 batch.state.json）。
      if (!st.enabled || (st.pending === 0 && !st.blocked)) {
        if (has('--json')) printJson({ sent: false, reason: st.enabled ? 'empty' : 'disabled', pending: st.pending, blocked: st.blocked || 0, configErrors: st.configErrors })
        else process.stdout.write(`未发送：${st.enabled ? '没有待发线报' : '攒批已关闭'}${st.configErrors.length ? `（配置不合法：${st.configErrors.join('；')}）` : ''}\n`)
        return st.configErrors.length ? 2 : 0
      }
      const withSender = createRuntime({ dir: resolveDir(env), env, now: deps.now, log: (line) => process.stderr.write(line + '\n'), send: loadSender(env) })
      const result = await withSender.maybeFlush()
      if (has('--json')) { printJson(result); return result.error ? 3 : 0 }
      if (result.sent) process.stdout.write(`已发送：${result.count} 条 / ${result.messages} 条消息（${reasonText(result.reason)}）\n`)
      else {
        const why = tickReasonText(result, st)
        process.stdout.write(`未发送：${formatTickNoSend(why, result.pending)}\n`)
      }
      return result.error ? 3 : 0
    }
    process.stderr.write(`未知参数：${argv.join(' ')}\n\n${USAGE}`)
    return 2
  } catch (err) {
    const code = err instanceof BatchError ? err.exitCode : 1
    process.stderr.write(`xbk-batch 失败（退出码 ${code}）：${safeErrorMessage(err)}\n`)
    return code
  }
}

if (require.main === module) {
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(0)
    throw err
  })
  main().then((code) => { process.exitCode = code }).catch((err) => {
    process.stderr.write(`xbk-batch 未捕获失败：${safeErrorMessage(err)}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  SCHEMA,
  LIMITS,
  DEFAULTS,
  FILES,
  QUIET_START_HOUR,
  QUIET_END_HOUR,
  DEFAULT_SEND_INTERVAL_MS,
  MAX_PENDING,
  BatchError,
  parseIntValue,
  validateConfig,
  quietInfo,
  shanghaiClock,
  hourlyOccurrenceAtOrAfter,
  earlyWindowInfo,
  earlyEnabled,
  earlySlotStatus,
  lastEarlySlotOf,
  nextDeadline,
  quietCarryDue,
  evaluateDue,
  nextSendAt,
  emptyState,
  normalizeState,
  toEntry,
  itemKeyOf,
  renderBatch,
  snapshotOf,
  quietSnapshotOf,
  hasPreSlotItems,
  createRuntime,
  resolveDir,
  resolveSendInterval,
  loadSender,
  formatTime,
  formatTimeSec,
  formatStatus,
  reasonText,
  countWaitText,
  tickReasonText,
  formatTickNoSend,
  windowChangeHint,
  parseSetArgs,
  safeErrorMessage,
  errorViewOf,
  lockTokenOf,
  lockHolderAlive,
  acquireLock,
  releaseLock,
  refreshLock,
  main,
  USAGE
}
