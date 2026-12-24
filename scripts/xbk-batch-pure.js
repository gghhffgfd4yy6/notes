'use strict'
// ============================================================
// 线报攒批推送 —— 纯判定层（无 IO、无时钟、无进程状态）
// ============================================================
// 从 scripts/xbk-batch.js 拆出来的原因（v3.550，三路复审第 12 条）：
//   旧实现把「配置校验 / 静默判定 / 整点与提前释放窗口 / 触发判定 / 下次预计 / 人话状态」
//   全部塞在 scripts/xbk-batch.js 里，而该文件与 fs、系统时钟强耦合 ⇒ 整文件只能进
//   MUTATION_EXEMPT（零变异覆盖）。本文件只保留**输入 → 输出**的纯函数（同样的输入永远
//   得到同样的输出，不读盘、不读 process.env、不调 Date.now），因此可以整文件进变异矩阵
//   （mutation.yml 的 batch-pure 段，TAP 档 perTest），由 test_batch.js 直测。
//   IO 编排（配置/状态读写、锁、发送、CLI）仍在 scripts/xbk-batch.js，那份豁免继续登记。
//
// 这里的常量是**唯一真源**：xbk-batch.js 与测试都从本模块取，避免「校验范围写一份、
// 文档写一份、状态文案再写一份」的三方漂移。
const SCHEMA = 1
const TZ_OFFSET_MS = 8 * 3600 * 1000
const DAY_MS = 24 * 3600 * 1000
const QUIET_START_HOUR = 2
const QUIET_END_HOUR = 7
const QUIET_HOURS = QUIET_END_HOUR - QUIET_START_HOUR

// 需求第 1 条：时间 1–120 分钟、条数 5–50 条；需求第 11 条：整点定时的分/秒 0–59。
// 全部是闭区间整数（整点定时的 0 合法，其余不接受 0）。
// 需求第 12 条（v3.553）：提前释放窗口 A→B 内按 earlyStepSeconds（30–600 秒）等间隔切段，每个发送点一条聚合。
// v3.553：快轮询 tickIntervalMs（100–5000 ms）只做纯内存的「到点没有」比较。
const LIMITS = Object.freeze({
  timeMinutes: Object.freeze({ min: 1, max: 120 }),
  count: Object.freeze({ min: 5, max: 50 }),
  hourlyMinute: Object.freeze({ min: 0, max: 59 }),
  hourlySecond: Object.freeze({ min: 0, max: 59 }),
  earlyStartMinute: Object.freeze({ min: 0, max: 59 }),
  earlyEndMinute: Object.freeze({ min: 0, max: 59 }),
  earlyStepSeconds: Object.freeze({ min: 30, max: 600 }),
  tickIntervalMs: Object.freeze({ min: 100, max: 5000 })
})

// 每个整数字段的叫法与口径（错误文案要让人一眼看懂是哪个字段、合法范围多少）。
const INT_FIELDS = Object.freeze({
  timeMinutes: Object.freeze({ label: '时间间隔 timeMinutes', hint: '纯正整数（分钟）' }),
  count: Object.freeze({ label: '条数阈值 count', hint: '纯正整数（条）' }),
  hourlyMinute: Object.freeze({ label: '整点定时的分钟 hourlyMinute', hint: '整数（分钟，0 表示整点）' }),
  hourlySecond: Object.freeze({ label: '整点定时的秒 hourlySecond', hint: '整数（秒，0 表示 0 秒）' }),
  earlyStartMinute: Object.freeze({ label: '提前释放的起点分钟 earlyStartMinute', hint: '整数（0–59 分，55 表示每小时 55 分）' }),
  earlyEndMinute: Object.freeze({ label: '提前释放的恢复分钟 earlyEndMinute', hint: '整数（0–59 分，10 表示下一小时 10 分）' }),
  earlyStepSeconds: Object.freeze({ label: '提前释放的步长 earlyStepSeconds', hint: '整数（秒，30–600，120 = 每 2 分钟）' }),
  tickIntervalMs: Object.freeze({ label: '快轮询间隔 tickIntervalMs', hint: '整数（毫秒，100–5000）' })
})

// 需求第 9 条（文档）：默认值。enabled 默认 false —— 不打开就完全等于现有行为。
// v3.552：整点定时的默认时刻改为每小时 30 分 00 秒（原 0 分 0 秒）；自定义能力不变。
// v3.553：提前释放步长默认 120 秒（=2 分钟）；快轮询默认 100ms。
const DEFAULTS = Object.freeze({
  enabled: false,
  timeEnabled: true,
  timeMinutes: 10,
  countEnabled: true,
  count: 20,
  hourlyEnabled: false,
  hourlyMinute: 30,
  hourlySecond: 0,
  earlyStartMinute: 55,
  earlyEndMinute: 10,
  earlyStepSeconds: 120,
  tickIntervalMs: 100
})

function typeName (value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  return typeof value
}

// ── 需求②：输入合法性（纯函数，逐项给可读原因）────────────────────────────────
// 口径：数字只认 Number.isInteger；字符串只认 /^\d+$/（不 trim ⇒ 前导/尾随空格一律非法）。
// 因此 '1e5'、'2/3'、'1.5'、'-5'、'+5'、' 5'、'5 '、'0x10' 全部拒绝——不做任何隐式转换。
function parseIntValue (raw, field, range) {
  const meta = INT_FIELDS[field] || { label: field, hint: '整数' }
  const label = meta.label
  const window = `${range.min}–${range.max}`
  const shape = meta.hint
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return { ok: false, error: `${label} 必须是 ${window} 的${shape}，当前是小数 ${raw}` }
    if (raw < range.min || raw > range.max) return { ok: false, error: `${label} 超出范围：必须是 ${window} 的${shape}，当前 ${raw}` }
    return { ok: true, value: raw }
  }
  if (typeof raw === 'string') {
    if (!/^\d+$/.test(raw)) return { ok: false, error: `${label} 必须是 ${window} 的${shape}（只允许 0-9 数字，不接受小数/负号/空格/e 记数/分数），当前是 ${JSON.stringify(raw)}` }
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < range.min || value > range.max) {
      return { ok: false, error: `${label} 超出范围：必须是 ${window} 的${shape}，当前是 ${JSON.stringify(raw)}` }
    }
    return { ok: true, value }
  }
  return { ok: false, error: `${label} 必须是 ${window} 的${shape}，当前类型是 ${typeName(raw)}` }
}

function parseBool (raw, field) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'boolean') return { ok: false, error: `${field} 必须是布尔值 true/false，当前类型是 ${typeName(raw)}` }
  return { ok: true, value: raw }
}

const CONFIG_KEYS = Object.freeze(['schema', 'enabled', 'timeEnabled', 'timeMinutes', 'countEnabled', 'count', 'hourlyEnabled', 'hourlyMinute', 'hourlySecond', 'earlyStartMinute', 'earlyEndMinute', 'earlyStepSeconds', 'tickIntervalMs', 'updatedAt'])

// 校验一份**完整**配置。返回 { ok, config, errors }：errors 逐条说明哪个字段不合法、合法范围是多少。
// 口径（v3.550 修正注释）：**所有字段都校验**，包括 enabled=false 时——关闭状态下写进非法数字，
// 将来重新开启会带着坏值生效，属于「静默埋雷」，所以在写入时就拒绝。
// 「关闭不被坏字段拖成开启」是**读路径**的职责（effectiveConfig 见 xbk-batch.js）：文件里显式写了
// enabled:false 时，其它字段再坏也按关闭生效，不会整份回退到 lastGoodConfig（那份可能 enabled:true）。
function validateConfig (input) {
  const errors = []
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, config: null, errors: [`配置必须是 JSON 对象，当前是 ${typeName(input)}`] }
  }
  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.includes(key)) errors.push(`未知配置项 ${JSON.stringify(key)}（可用：enabled/timeEnabled/timeMinutes/countEnabled/count/hourlyEnabled/hourlyMinute/hourlySecond/earlyStartMinute/earlyEndMinute/earlyStepSeconds/tickIntervalMs）`)
  }
  const enabledRead = parseBool(input.enabled, 'enabled')
  if (!enabledRead.ok) errors.push(enabledRead.error)
  const enabled = enabledRead.ok && enabledRead.value !== undefined ? enabledRead.value : DEFAULTS.enabled
  const timeEnabledRead = parseBool(input.timeEnabled, 'timeEnabled')
  if (!timeEnabledRead.ok) errors.push(timeEnabledRead.error)
  const timeEnabled = timeEnabledRead.ok && timeEnabledRead.value !== undefined ? timeEnabledRead.value : DEFAULTS.timeEnabled
  const countEnabledRead = parseBool(input.countEnabled, 'countEnabled')
  if (!countEnabledRead.ok) errors.push(countEnabledRead.error)
  const countEnabled = countEnabledRead.ok && countEnabledRead.value !== undefined ? countEnabledRead.value : DEFAULTS.countEnabled

  let timeMinutes = DEFAULTS.timeMinutes
  if (input.timeMinutes !== undefined) {
    const read = parseIntValue(input.timeMinutes, 'timeMinutes', LIMITS.timeMinutes)
    if (!read.ok) errors.push(read.error)
    else timeMinutes = read.value
  }
  let count = DEFAULTS.count
  if (input.count !== undefined) {
    const read = parseIntValue(input.count, 'count', LIMITS.count)
    if (!read.ok) errors.push(read.error)
    else count = read.value
  }
  const hourlyEnabledRead = parseBool(input.hourlyEnabled, 'hourlyEnabled')
  if (!hourlyEnabledRead.ok) errors.push(hourlyEnabledRead.error)
  const hourlyEnabled = hourlyEnabledRead.ok && hourlyEnabledRead.value !== undefined ? hourlyEnabledRead.value : DEFAULTS.hourlyEnabled
  let hourlyMinute = DEFAULTS.hourlyMinute
  if (input.hourlyMinute !== undefined) {
    const read = parseIntValue(input.hourlyMinute, 'hourlyMinute', LIMITS.hourlyMinute)
    if (!read.ok) errors.push(read.error)
    else hourlyMinute = read.value
  }
  let hourlySecond = DEFAULTS.hourlySecond
  if (input.hourlySecond !== undefined) {
    const read = parseIntValue(input.hourlySecond, 'hourlySecond', LIMITS.hourlySecond)
    if (!read.ok) errors.push(read.error)
    else hourlySecond = read.value
  }
  let earlyStartMinute = DEFAULTS.earlyStartMinute
  if (input.earlyStartMinute !== undefined) {
    const read = parseIntValue(input.earlyStartMinute, 'earlyStartMinute', LIMITS.earlyStartMinute)
    if (!read.ok) errors.push(read.error)
    else earlyStartMinute = read.value
  }
  let earlyEndMinute = DEFAULTS.earlyEndMinute
  if (input.earlyEndMinute !== undefined) {
    const read = parseIntValue(input.earlyEndMinute, 'earlyEndMinute', LIMITS.earlyEndMinute)
    if (!read.ok) errors.push(read.error)
    else earlyEndMinute = read.value
  }
  let earlyStepSeconds = DEFAULTS.earlyStepSeconds
  if (input.earlyStepSeconds !== undefined) {
    const read = parseIntValue(input.earlyStepSeconds, 'earlyStepSeconds', LIMITS.earlyStepSeconds)
    if (!read.ok) errors.push(read.error)
    else earlyStepSeconds = read.value
  }
  let tickIntervalMs = DEFAULTS.tickIntervalMs
  if (input.tickIntervalMs !== undefined) {
    const read = parseIntValue(input.tickIntervalMs, 'tickIntervalMs', LIMITS.tickIntervalMs)
    if (!read.ok) errors.push(read.error)
    else tickIntervalMs = read.value
  }
  // 需求⑫：提前释放窗口（A≠B）本身就是一种「会主动发」的触发，所以它也算「启用了一个触发条件」。
  const earlyOn = earlyStartMinute !== earlyEndMinute
  if (enabled && !timeEnabled && !countEnabled && !hourlyEnabled && !earlyOn) {
    errors.push('至少需要启用一个触发条件：timeEnabled、countEnabled、hourlyEnabled 至少有一个是 true，或者把提前释放窗口的 earlyStartMinute/earlyEndMinute 设成不同的值（否则永远不会发送）')
  }
  const config = {
    schema: SCHEMA,
    enabled,
    timeEnabled,
    timeMinutes,
    countEnabled,
    count,
    hourlyEnabled,
    hourlyMinute,
    hourlySecond,
    earlyStartMinute,
    earlyEndMinute,
    earlyStepSeconds,
    tickIntervalMs
  }
  return { ok: errors.length === 0, config, errors }
}

function configFromInput (input) {
  const out = {}
  for (const key of Object.keys(input || {})) {
    if (CONFIG_KEYS.includes(key)) out[key] = input[key]
  }
  return out
}

// ── 需求③：夜间静默（固定 02:00–07:00，Asia/Shanghai）──────────────────────────
// 全部按「UTC+8 的墙上时间」算，不读宿主时区，也不受 DST 影响（中国无夏令时）。
function shanghaiClock (nowMs) {
  const local = Number(nowMs) + TZ_OFFSET_MS
  const day = Math.floor(local / DAY_MS) * DAY_MS
  const rest = local - day
  return {
    dayStartLocal: day,
    hour: Math.floor(rest / 3600000),
    minute: Math.floor((rest % 3600000) / 60000),
    second: Math.floor((rest % 60000) / 1000)
  }
}

// 静默窗口信息：inQuiet 为 true 时 endsAt = 本次静默的 07:00；startsAt = 当天 02:00。
function quietInfo (nowMs) {
  const clock = shanghaiClock(nowMs)
  const inQuiet = clock.hour >= QUIET_START_HOUR && clock.hour < QUIET_END_HOUR
  const startsAt = clock.dayStartLocal - TZ_OFFSET_MS + QUIET_START_HOUR * 3600000
  const endsAt = clock.dayStartLocal - TZ_OFFSET_MS + QUIET_END_HOUR * 3600000
  return {
    inQuiet,
    startsAt,
    endsAt: nowMs < endsAt ? endsAt : endsAt + DAY_MS,
    todayEndsAt: endsAt,
    hours: QUIET_HOURS
  }
}

// ── 需求⑪：整点定点（每小时的第 mm 分第 ss 秒，Asia/Shanghai）────────────────
// 返回「不早于 fromMs 的第一个 mm:ss」：窗口里已经过了今天这个点就顺延到下一个小时。
// 用 UTC+8 墙上时间算，与宿主 TZ 无关；跨日/跨月由 3600000ms 顺延处理。
function hourlyOccurrenceAtOrAfter (fromMs, minute, second) {
  const local = Number(fromMs) + TZ_OFFSET_MS
  const day = Math.floor(local / DAY_MS) * DAY_MS
  const hour = Math.floor((local - day) / 3600000)
  let at = day + hour * 3600000 + minute * 60000 + second * 1000 - TZ_OFFSET_MS
  if (at < fromMs) at += 3600000
  return at
}

// ── 需求⑫：每小时「提前释放窗口」A 分 → 下一小时 B 分（Asia/Shanghai）──────────
// A = earlyStartMinute（默认 55）：到点不管三条规则是否满足，立刻把攒的全发出去（只有 1 条也发）。
// B = earlyEndMinute（默认 10）：窗口在这之后的「下一小时 B 分」结束（A=55,B=10 ⇒ 09:55–10:10）。
// 窗口长度 = (B − A + 60) % 60 分钟：A=55,B=10 ⇒ 15 分钟；A=10,B=55 ⇒ 45 分钟（同小时）；A=B ⇒ 无窗口（关闭）。
//
// v3.553：窗口内按 **earlyStepSeconds**（默认 120 秒 = 2 分钟，范围 30–600）等间隔切段：
//   · k = 0 的那一条（openAt 本身）是「A 分整释放」，内容是 A 之前攒的全部；
//   · 之后第 k 个发送点 = openAt + k×N 秒（k = 1..floor(窗口长度/N)），发「上一段里攒的」聚合；
//   · 空段不发；同一个发送点绝不发两条；每个条目只发一次。
//   · 发送点**不越过 B**：`A=55,B=10,N=120` ⇒ 55:00/57:00/…/09:00 + 结束点 B（10:10）收尾（9 个点）；
//     把点铺满时 `N=150` ⇒ 55:00/57:30/00:00/…/10:10（7 个点，最后一个正好 B，跨小时按秒实际相加）；
//   · B 永远是发送点：落在网格上时就是最后一个网格点；不在网格上时单独补一个 10:10 收尾点，
//     把「最后一个网格点到 B 之间」的新增条目在 B 发出（不再等到 30 分整点/间隔）。
//     收尾期 60 秒（B 到 B+60s）用于失败/进程刚醒的重试，之后恢复常规规则。
// 静默 02:00–07:00 优先：窗口落在静默里也不发，07:00 补发（并记为「当前所在那一段」已发）。
function normalizeStepSeconds (stepSeconds) {
  if (!Number.isInteger(stepSeconds)) return DEFAULTS.earlyStepSeconds
  if (stepSeconds < LIMITS.earlyStepSeconds.min || stepSeconds > LIMITS.earlyStepSeconds.max) return DEFAULTS.earlyStepSeconds
  return stepSeconds
}

function earlyWindowInfo (nowMs, a, b, stepSeconds) {
  const step = normalizeStepSeconds(stepSeconds)
  const stepMs = step * 1000
  if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) {
    return {
      disabled: true,
      active: false,
      closing: false,
      openAt: 0,
      closeAt: 0,
      prevCloseAt: 0,
      slotAt: 0,
      slotEnd: 0,
      slotIndex: -1,
      slotCount: 0,
      stepSeconds: step,
      stepMs,
      pointCount: 0,
      isOpen: false,
      nextSlotAt: 0,
      nextOpenAt: 0
    }
  }
  const lengthMin = (b - a + 60) % 60
  const lengthMs = lengthMin * 60000
  const clock = shanghaiClock(nowMs)
  const base = clock.dayStartLocal - TZ_OFFSET_MS
  let openAt = base + (clock.hour * 60 + a) * 60000
  if (openAt > nowMs) openAt -= 3600000
  const closeAt = openAt + lengthMs
  // 最后一个网格点相对 openAt 的偏移：k×N 不超过窗口长度；B 不在网格上时再补一个结束点。
  const spanMs = Math.floor(lengthMs / stepMs) * stepMs
  const hasTailSlot = spanMs < lengthMs
  const gridSlotCount = spanMs / stepMs
  const slotCount = gridSlotCount + (hasTailSlot ? 1 : 0)
  // active：三条规则被压住的区间 [openAt, closeAt)；closing：B 边界后的 60s 收尾期（B 永远是发送点）。
  const active = nowMs >= openAt && nowMs < closeAt
  const closing = nowMs >= closeAt && nowMs < closeAt + 60000
  const prevCloseAt = nowMs >= closeAt ? closeAt : closeAt - 3600000
  let slotIndex = -1
  let slotAt = 0
  if (active) {
    // active ⇒ 0 ≤ elapsed < lengthMs；最后一段（尾巴）夹到最后一个网格点，等结束点 B 收尾。
    slotIndex = Math.min(gridSlotCount, Math.floor((nowMs - openAt) / stepMs))
    slotAt = openAt + slotIndex * stepMs
  } else if (closing) {
    slotIndex = slotCount
    slotAt = closeAt
  }
  const slotEnd = slotAt > 0 ? (slotAt === closeAt ? closeAt + 60000 : Math.min(slotAt + stepMs, closeAt)) : 0
  const nextSlotAt = slotAt > 0 && slotAt < closeAt
    ? Math.min(slotAt + stepMs, closeAt)
    : 0
  return {
    disabled: false,
    active,
    closing,
    openAt,
    closeAt,
    prevCloseAt,
    slotAt,
    slotEnd,
    slotIndex,
    slotCount,
    stepSeconds: step,
    stepMs,
    pointCount: slotCount + 1,
    isOpen: slotAt > 0 && slotAt === openAt,
    nextSlotAt,
    nextOpenAt: openAt + 3600000
  }
}

// 窗口是否生效（A=B ⇒ 关闭）；配置里两个值总是整数，这里只做防御。
function earlyEnabled (config) {
  return !!config && config.earlyStartMinute !== config.earlyEndMinute
}

// 本轮窗口里「已经发到哪个分钟边界」。v3.552 起每个分钟边界各发一条，所以判据从「整个窗口一个
// lastEarlyAt=openAt」换成「最近一次成功释放的 slotAt」；旧状态只有 lastEarlyAt（=openAt）时按
// 开窗那一条已发处理（迁移不重发）。
function lastEarlySlotOf (state) {
  if (!state || typeof state !== 'object') return 0
  if (Number.isFinite(state.lastEarlySlotAt) && state.lastEarlySlotAt > 0) return state.lastEarlySlotAt
  if (Number.isFinite(state.lastEarlyAt) && state.lastEarlyAt > 0) return state.lastEarlyAt
  return 0
}

// 本批的计时起点：正常是第一条入队时间；状态被手工改坏（windowStart=0 但有条目）时兜底用最早一条。
function windowStartOf (state, nowMs) {
  if (Number.isFinite(state.windowStart) && state.windowStart > 0) return state.windowStart
  const first = Array.isArray(state.items) && state.items.length > 0 ? state.items[0] : null
  const addedAt = first && Number.isFinite(first.addedAt) ? first.addedAt : 0
  return addedAt > 0 ? addedAt : nowMs
}

// ── 需求⑫：发送点只发「到点之前就攒着的」条目（v3.554 修复「段中到达即发、不在网格上」）──────
// 旧实现只看 `lastEarlySlotAt < 当前点`：空点没被标记时，09:56:10 入队的条目会立刻发一条
// 「开窗」，实测 210 条 / N=30 出现 31 次发送、4 次不在网格上。现在一个发送点能否发，取决于
// 这一段里有没有**在该点之前（含该点整）**就已经入队的条目：
//   · 开窗 A 分整：发 A 之前攒的全部（正常情形）；
//   · 段中（A 分整之后）才入队的条目：留到下一个发送点，绝不在两格之间插一条；
//   · 空点由调用方写 lastEarlySlotAt 标记已处理（见 xbk-batch.js 的 earlySlotToAdvance），
//     这里再判一次是兜底：进程在那个点没运行、标记没写进去时也不会发到网格外。
// 缺 addedAt 的旧状态/手改条目按「已到点」处理（保持升级前的行为）。
function hasPreSlotItems (state, slotAt) {
  const items = state && Array.isArray(state.items) ? state.items : []
  if (!(Number.isFinite(slotAt) && slotAt > 0)) return items.length > 0
  for (const entry of items) {
    const addedAt = entry && Number.isFinite(entry.addedAt) ? entry.addedAt : 0
    if (!(addedAt > 0) || addedAt <= slotAt) return true
  }
  return false
}

// 三个触发（间隔 / 条数 / 整点）里最早到点的那一个；只开一个就只有它。
function nextDeadline ({ state, config, nowMs }) {
  // 需求⑫③：过了 B「重新计时」——窗口恢复点（closeAt）之后才算起点，避免把窗口里被忽略的整点/
  // 间隔补发一遍。closeAt 在窗口内是「未来」、窗口外是「最近一次结束」，两种情形都正好是常规规则的起算点。
  const win = earlyEnabled(config) ? earlyWindowInfo(nowMs, config.earlyStartMinute, config.earlyEndMinute, config.earlyStepSeconds) : null
  const closeAt = win && !win.disabled ? win.closeAt : 0
  const start = Math.max(windowStartOf(state, nowMs), closeAt)
  const list = []
  if (config.timeEnabled) list.push({ at: start + config.timeMinutes * 60000, reason: 'time' })
  if (config.hourlyEnabled) {
    list.push({ at: hourlyOccurrenceAtOrAfter(start, config.hourlyMinute, config.hourlySecond), reason: 'hourly' })
  }
  if (list.length === 0) return null
  list.sort((a, b) => (a.at === b.at ? (a.reason === 'time' ? -1 : 1) : a.at - b.at))
  return list[0]
}

// ── 需求③「07:00 补发」的可靠判据（v3.550 must-fix #1）────────────────────────
// 旧实现只看运行期标记 state.quietSuppressed：它只在「进程于 02:00–07:00 跑过且当时有待发条目」
// 时才被置 true。服务器整夜没跑（重启/宕机/cron 半夜没触发）时没人置标记，07:00 第一轮判
// waiting，夜里攒的条目要一直等到别的触发条件满足才发——正是「跨重启就补发不了」。
// 现在改为**从数据本身推导**：只要有一条待发条目的入队时间早于「今天 07:00」，就属于夜里攒下的。
// 判据是幂等的、跨进程/跨重启成立，不依赖任何运行期状态；quietSuppressed 仍保留（兼容旧状态，
// 并在静默期内继续打标记），但不再是补发的唯一依据。
function quietCarryDue (state, nowMs) {
  const items = state && Array.isArray(state.items) ? state.items : []
  if (items.length === 0) return false
  const quiet = quietInfo(nowMs)
  // 还没到今天 07:00（含仍在静默期内）：交给 quiet 分支处理，这里不判。
  if (nowMs < quiet.todayEndsAt) return false
  let oldest = 0
  for (const entry of items) {
    const addedAt = entry && Number.isFinite(entry.addedAt) ? entry.addedAt : 0
    if (addedAt > 0 && (oldest === 0 || addedAt < oldest)) oldest = addedAt
  }
  // 条目缺 addedAt（旧状态/手改）时退回 windowStart：它同样记录「本批第一条」的时间。
  if (oldest === 0) oldest = Number.isFinite(state.windowStart) ? state.windowStart : 0
  return oldest > 0 && oldest < quiet.todayEndsAt
}

// ── 需求①：触发判定（纯函数）─────────────────────────────────────────────────
// 返回 { due, reason }。reason 用于日志与「下次预计发送」的人话：
//   disabled / empty / quiet / quiet-end / count / time / hourly / waiting
function evaluateDue ({ state, config, nowMs }) {
  if (!config || !config.enabled) return { due: false, reason: 'disabled' }
  const pending = Array.isArray(state && state.items) ? state.items.length : 0
  if (pending === 0) return { due: false, reason: 'empty' }
  const quiet = quietInfo(nowMs)
  if (quiet.inQuiet) return { due: false, reason: 'quiet' }
  // 夜里攒过东西：静默一结束的第一轮就补发（运行期标记或「最早一条早于今天 07:00」都算）。
  if (state.quietSuppressed === true || quietCarryDue(state, nowMs)) return { due: true, reason: 'quiet-end' }
  // 需求⑫：窗口内按发送点聚合，三条规则一律不参与。
  //   · 当前发送点还没处理、且有**到点前就攒着**的条目 ⇒ 立刻发这一条（A 分整 / 第 k 点聚合）；
  //   · 已处理过 ⇒ 本段不再发（等下一个发送点）；
  //   · 还没处理但队列里的条目都是本段内新增的（到点之后才入队）⇒ 留到下一个发送点，
  //     不在两格之间插一条（v3.554：否则会发出一条不在网格上的「开窗」）。
  if (earlyEnabled(config)) {
    const win = earlyWindowInfo(nowMs, config.earlyStartMinute, config.earlyEndMinute, config.earlyStepSeconds)
    if (!win.disabled && win.slotAt > 0) {
      if (lastEarlySlotOf(state) < win.slotAt) {
        if (hasPreSlotItems(state, win.slotAt)) return { due: true, reason: win.isOpen ? 'early' : 'early-minute' }
        return { due: false, reason: 'early-wait' }
      }
      if (win.active || win.closing) return { due: false, reason: 'early-wait' }
    }
  }
  if (config.countEnabled && pending >= config.count) return { due: true, reason: 'count' }
  const deadline = nextDeadline({ state, config, nowMs })
  if (deadline && nowMs >= deadline.at) return { due: true, reason: deadline.reason }
  return { due: false, reason: 'waiting' }
}

// 需求⑩：下次预计发送时间（null = 无法预计：没攒东西 / 只开条数且还没到阈值 / 已关闭）。
// 返回 { at, reason } 或 null；reason 与 evaluateDue 同词表（另加 'empty'/'waiting-count'）。
function nextSendAt ({ state, config, nowMs }) {
  if (!config || !config.enabled) return null
  const pending = Array.isArray(state && state.items) ? state.items.length : 0
  const quiet = quietInfo(nowMs)
  if (pending === 0) return { at: null, reason: 'empty' }
  if (quiet.inQuiet) return { at: quiet.todayEndsAt, reason: 'quiet-end' }
  if (state.quietSuppressed === true || quietCarryDue(state, nowMs)) return { at: nowMs, reason: 'quiet-end' }
  const win = earlyEnabled(config) ? earlyWindowInfo(nowMs, config.earlyStartMinute, config.earlyEndMinute, config.earlyStepSeconds) : null
  if (win && !win.disabled) {
    // 当前发送点还没处理：有到点前积压就是「本轮检查即发」；只有本段内新增的条目则等下一个点。
    if (win.slotAt > 0 && lastEarlySlotOf(state) < win.slotAt) {
      if (hasPreSlotItems(state, win.slotAt)) return { at: nowMs, reason: win.isOpen ? 'early' : 'early-minute' }
      if (win.nextSlotAt > 0) return { at: win.nextSlotAt, reason: 'early-minute' }
    }
    // 本段已处理：下一次是下一个发送点（窗口内）。
    if (win.active && win.nextSlotAt > 0) return { at: win.nextSlotAt, reason: 'early-minute' }
  }
  // 窗口内三条规则不参与：B 收尾期最早 closeAt+60s 恢复（B 永远是发送点）。
  // v3.553：尾部一段（最后一个发送点已发、还没到 B）也必须压住常规规则，下次预计只能等 closeAt。
  const releaseAt = win && !win.disabled && (win.active || win.closing)
    ? (win.closing ? win.closeAt + 60000 : win.closeAt)
    : 0
  if (config.countEnabled && pending >= config.count) return { at: Math.max(nowMs, releaseAt), reason: 'count' }
  const deadline = nextDeadline({ state, config, nowMs })
  let best = deadline ? { at: Math.max(nowMs, releaseAt, deadline.at), reason: deadline.reason } : null
  // 还没开窗 / 窗口收尾已发完时，下一次开窗也可能比「间隔/整点」更早到：一起参与比较。
  if (win && !win.disabled && (!best || win.nextOpenAt < best.at)) best = { at: win.nextOpenAt, reason: 'early' }
  if (!best) return { at: null, reason: 'waiting-count' }
  return best
}

// ── 需求⑫「状态页能看出窗口内每 N 秒一发」────────────────────────────────────
// 返回当前处于窗口的哪个发送点、这一段发没发、下一个发送点会不会发。纯读，不改状态。
//   slotIndex：0 = A 分整释放；1..slotCount = 第 k 个发送点（B 正好在网格上时最后一个是 B 边界）。
//   nextWillSend / nextCount：按「当前队列 + 这一段是否已发」推断——这一段已发时，队列里这些
//   条目都会留到下一段（会发）；这一段还没发时，这些条目现在就会发掉，下一段要等新增（空段不发）。
function earlySlotStatus ({ state, config, nowMs }) {
  if (!config || !earlyEnabled(config)) return { enabled: false, active: false }
  const win = earlyWindowInfo(nowMs, config.earlyStartMinute, config.earlyEndMinute, config.earlyStepSeconds)
  const base = {
    enabled: true,
    active: win.active,
    closing: win.closing,
    openAt: win.openAt || null,
    closeAt: win.closeAt || null,
    nextOpenAt: win.nextOpenAt || null,
    slotCount: win.slotCount,
    pointCount: win.pointCount,
    stepSeconds: win.stepSeconds
  }
  if (win.disabled || win.slotAt <= 0) {
    return { ...base, slotAt: null, slotEnd: null, slotIndex: null, isOpen: false, served: false, pending: 0, pendingInSlot: 0, nextSlotAt: null, nextWillSend: false, nextCount: 0 }
  }
  const items = Array.isArray(state && state.items) ? state.items : []
  const served = lastEarlySlotOf(state) >= win.slotAt
  // v3.554：本段能不能「本轮就发」取决于有没有到点前积压的条目——只含本段内新增的要等下一个点。
  const dueNow = !served && hasPreSlotItems(state, win.slotAt)
  let pendingInSlot = 0
  for (const entry of items) {
    const addedAt = entry && Number.isFinite(entry.addedAt) ? entry.addedAt : 0
    if (addedAt >= win.slotAt && addedAt < win.slotEnd) pendingInSlot += 1
  }
  const nextCount = served || !dueNow ? items.length : 0
  return {
    ...base,
    slotAt: win.slotAt,
    slotEnd: win.slotEnd,
    slotIndex: win.slotIndex,
    isOpen: win.isOpen,
    served,
    dueNow,
    pending: items.length,
    pendingInSlot,
    nextSlotAt: win.nextSlotAt || null,
    nextWillSend: win.nextSlotAt > 0 && nextCount > 0,
    nextCount
  }
}

// ── 时间格式化（给人看的一律北京时间）─────────────────────────────────────────
function formatTime (ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms + TZ_OFFSET_MS)
  if (!Number.isFinite(d.getTime())) return '—'
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

// 整点定时要精确到秒：单独给一个带秒的格式化（「下次预计」在整点模式下用它）。
// 有限但超出 Date 范围的时刻（如 2^53）仍是 Invalid Date，getter 全为 NaN ⇒ 统一写 —，
// 不让「NaN-NaN-NaN NaN:NaN:NaN」出现在状态页与快照标签里。
function formatTimeSec (ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms + TZ_OFFSET_MS)
  if (!Number.isFinite(d.getTime())) return '—'
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

const REASON_TEXT = Object.freeze({
  time: '时间到',
  hourly: '整点定时到',
  early: '提前释放窗口开启',
  'early-minute': '窗口内发送点聚合',
  'early-wait': '本段已聚合（等下一个发送点）',
  count: '条数到',
  'quiet-end': '静默结束补发',
  manual: '手动发送',
  quiet: '夜间静默中',
  empty: '没有待发线报',
  disabled: '攒批已关闭',
  waiting: '等待触发条件',
  'waiting-count': '等待攒满条数',
  busy: '另一处正在发送',
  'state-write-failed': '被拦条目落盘失败，本轮不发送'
})

function reasonText (reason) {
  return REASON_TEXT[reason] || reason
}

// v3.551 #3/#6：只开条数、还没攒够时的「还差 N 条」人话。--status 与 --tick 共用这一份，
// 避免两处各写一套导致口径漂移（旧 --tick 只会打印 reason 词表里的「等待触发条件」）。
// 返回 '' 表示不适用（启用了别的触发条件 / 已达阈值 / 入参非法）。
function countWaitText (config, pending) {
  if (!config || !config.countEnabled || config.timeEnabled || config.hourlyEnabled || config.earlyEnabled) return ''
  const have = Number(pending)
  if (!Number.isFinite(have) || have >= config.count) return ''
  return `攒满 ${config.count} 条才发（当前 ${have} 条，还差 ${Math.max(0, config.count - have)} 条）`
}

// 需求⑩「可观测」：人话状态。三条 v3.550 复审修复直接体现在这里：
//   ⑦ 只开条数且未达阈值时不再打印英文 token `waiting-count`，而是「攒满 N 条才发（当前 X 条，还差 Y 条）」；
//   ⑧ 关闭但队列非空时不再自相矛盾（「待发 7 条」+「没有待发线报」），明确写出「不会自动发送」与
//      两条出路（--flush-now / 重新开启），且「下次预计」写「—（攒批已关闭）」。
// v3.552：窗口生效时多一行「窗口内逐分钟发送」，写明当前处于第几分钟、本分钟发没发、下一分钟会不会发。
// v3.553：改为「窗口内每 N 秒（m:ss）一发」，并显示第几个发送点与下一个发送点。
function formatClock (ms) {
  const text = formatTime(ms)
  return text === '—' ? '—' : text.slice(11)
}

function formatClockSec (ms) {
  const text = formatTimeSec(ms)
  return text === '—' ? '—' : text.slice(11)
}

// 「120 秒（2:00）」这种两种读法都给的人话：整分值看分钟、非整分值看 m:ss。
function stepLabel (stepSeconds) {
  const seconds = Number.isInteger(stepSeconds) && stepSeconds > 0 ? stepSeconds : DEFAULTS.earlyStepSeconds
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${seconds} 秒（${m}:${String(s).padStart(2, '0')}）`
}

function formatEarlySlotLine (slot) {
  const at = formatClockSec(slot.slotAt)
  const end = formatClockSec(slot.slotEnd)
  const index = Number.isInteger(slot.slotIndex) ? slot.slotIndex + 1 : 1
  const total = Number.isInteger(slot.pointCount) && slot.pointCount > 0 ? slot.pointCount : index
  let position
  if (slot.isOpen) position = `${at}（A 分整释放，第 1/${total} 个发送点）`
  else if (slot.closing) position = `${at}（B 分收尾，第 ${index}/${total} 个发送点）`
  else position = `${at}（第 ${index}/${total} 个发送点，${at}–${end}）`
  let self
  if (slot.served) {
    self = slot.pendingInSlot > 0
      ? `本段已处理，另有 ${slot.pendingInSlot} 条留到下一段`
      : '本段已处理（空点不发）'
  } else if (slot.dueNow) {
    self = `本段待发 ${slot.pending} 条（本轮检查即发）`
  } else {
    // v3.554：到点之后才入队的条目不在本段插播，统一留到下一个发送点。
    const next = slot.nextSlotAt ? `${formatClockSec(slot.nextSlotAt)} 的下一个发送点` : '下一个发送点'
    self = `本段发送点已过，${slot.pending} 条留到 ${next}（不插播）`
  }
  let next
  if (!slot.nextSlotAt) {
    const resumeAt = slot.closing ? slot.closeAt + 60000 : slot.closeAt
    next = `${formatClockSec(resumeAt)} 起恢复间隔/条数/整点规则`
  } else if (slot.nextWillSend) {
    next = `下一个发送点 ${formatClockSec(slot.nextSlotAt)}：会发（已攒 ${slot.nextCount} 条）`
  } else {
    next = `下一个发送点 ${formatClockSec(slot.nextSlotAt)}：不会发（空段，除非到点前有新增）`
  }
  return `窗口内每 ${stepLabel(slot.stepSeconds)}一发：现在 ${position} · ${self} · ${next}`
}

// v3.553（审查可见面 #3/#5）：窗口状态常驻两行。
//   ① 「提前释放窗口：55→10 · 每 120 秒（2:00） · 本窗口已发 6 条」——参数 + 本窗口进度，
//      关闭时写「提前释放窗口：关闭（A=B）」，让人一眼知道为什么没有窗口聚合。
//   ② 「窗口内聚合：…」——必须和总开关/夜间静默/队列为空一致：
//      关闭 ⇒ 已关闭不会发；静默 ⇒ 夜间静默中 07:00 补发；空队列 ⇒ 本段无新增不会发。
function earlyStatusLines (st) {
  const cfg = st.config
  const a = cfg.earlyStartMinute
  const b = cfg.earlyEndMinute
  const slot = st.earlySlot || { enabled: false }
  if (!st.enabled) return ['提前释放窗口：关闭（攒批总开关已关闭）', '窗口内聚合：已关闭，不会发']
  if (!slot.enabled) {
    const why = a === b ? `A=B=${a}` : 'earlyStartMinute/earlyEndMinute 未形成窗口'
    return [`提前释放窗口：关闭（${why}）`, '窗口内聚合：已关闭，不会发']
  }
  // v3.554：进度按**实际发出的消息/线报**计，不再拿「发到第几个点」当条数。
  // 旧实现用 (lastEarlySlotAt-openAt)/step+1 算点序号 ⇒ 新目录第一次发送就写「已发 2 条」，
  // 与同屏「上次发送 1 条」自相矛盾；空点被标记后还会把没发过的点也算进去。
  const sentStat = st.earlyWindowSent && slot.openAt && st.earlyWindowSent.openAt === slot.openAt
    ? st.earlyWindowSent
    : null
  const sentMessages = sentStat && Number.isFinite(sentStat.messages) ? sentStat.messages : 0
  const sentItems = sentStat && Number.isFinite(sentStat.items) ? sentStat.items : 0
  const progress = slot.active || slot.closing
    ? (sentMessages > 0
        ? `本窗口已发 ${sentMessages} 条消息 / ${sentItems} 条线报`
        : '本窗口还没发（空点不发）')
    : `下一次 ${formatClock(slot.nextOpenAt)} 开窗`
  const head = `提前释放窗口：${a}→${b} · 每 ${stepLabel(cfg.earlyStepSeconds)} · ${progress}`
  let detail
  if (st.quiet && st.quiet.inQuiet) detail = '窗口内聚合：夜间静默中，07:00 补发'
  else if (!slot.active && !slot.closing) detail = `窗口内聚合：当前不在窗口，${formatClock(slot.nextOpenAt)} 开窗后按段发`
  else if (!slot.slotAt) detail = '窗口内聚合：本段无新增，不会发'
  else if (slot.pending === 0) detail = '窗口内聚合：本段无新增，不会发'
  else detail = formatEarlySlotLine(slot)
  return [head, detail]
}

function formatStatus (st) {
  const lines = []
  const cfg = st.config
  const triggers = []
  if (cfg.timeEnabled) triggers.push(`每 ${cfg.timeMinutes} 分钟`)
  if (cfg.countEnabled) triggers.push(`攒满 ${cfg.count} 条`)
  if (cfg.earlyEnabled) triggers.push(`每小时 ${cfg.earlyStartMinute} 分提前释放（${cfg.earlyStartMinute}→${cfg.earlyEndMinute} 分每 ${stepLabel(cfg.earlyStepSeconds)}一个发送点）`)
  if (cfg.hourlyEnabled) {
    const ss = String(cfg.hourlySecond).padStart(2, '0')
    triggers.push(`每小时 ${cfg.hourlyMinute} 分 ${ss} 秒`)
  }
  lines.push(`攒批：${st.enabled ? '开启' : '关闭'}${st.enabled ? `（${triggers.join(' / ')}，谁先到就发）` : '（逐条立即推送）'}`)
  for (const err of st.configErrors) lines.push(`❌ 配置不合法：${err}`)
  if (st.configErrors.length) lines.push(`   当前生效的是${st.configSource === 'last-good' ? '上一次合法配置' : st.configSource === 'file-disabled' ? '配置里的关闭开关（其它字段有错也不影响关闭）' : '默认配置（全关）'}；修正配置后自动恢复。`)
  if (st.stateFatal) lines.push('❌ 状态文件过大/无法安全读取：本轮不会写入（保护待发条目不被空状态覆盖），请人工检查 batch.state.json')
  lines.push(`待发：${st.pending} 条${st.blocked ? `（另有 ${st.blocked} 条被当前规则拦下，发送前会移出队列）` : ''}${st.pending ? ` · 最早 ${formatTime(st.oldestAt)}` : ''}`)
  if (!st.enabled && st.pending > 0) {
    lines.push(`⚠️ 这 ${st.pending} 条不会自动发送：用 --flush-now 手动发，或重新开启（--set enabled=true）`)
  }
  if (st.quiet.inQuiet) lines.push(`夜间静默中（02:00–07:00），${formatTime(st.quiet.endsAt)} 结束后补发`)
  // v3.553（审查可见面 #3/#5）：窗口状态常驻两行——
  //   ① 参数与进度（关闭时也写一行，说明为什么关）；
  //   ② 本段会不会发：接上总开关/夜间静默/队列为空，不再出现「本段待发 0 条（本轮检查即发）」这种自相矛盾。
  lines.push(...earlyStatusLines(st))
  lines.push(`上次发送：${st.lastSentAt ? `${formatTime(st.lastSentAt)} · ${st.lastSentCount} 条` : '从未发送'}`)
  if (!st.enabled) {
    lines.push('下次预计：—（攒批已关闭）')
  } else if (st.pending === 0) {
    // v3.551 #3：队列为空时不存在「发送计划」——旧文案「攒到第一条后才有预计时间」在 hourly/time
    // 固定时刻表下是误导（会让人以为已经排好了时刻）。只开条数时给出「还差 N 条」才是有用信息。
    lines.push(`下次预计：${countWaitText(cfg, 0) || '—（队列为空，暂无发送计划）'}`)
  } else if (st.nextSendAt) {
    const at = st.nextReason === 'hourly' ? formatTimeSec(st.nextSendAt) : formatTime(st.nextSendAt)
    lines.push(`下次预计：${at}（${reasonText(st.nextReason)}）`)
  } else if (st.nextReason === 'waiting-count') {
    const need = Math.max(0, Number(cfg.count) - Number(st.pending))
    lines.push(`下次预计：攒满 ${cfg.count} 条才发（当前 ${st.pending} 条，还差 ${need} 条）`)
  } else {
    lines.push(`下次预计：${reasonText(st.nextReason)}`)
  }
  if (st.lastError) lines.push(`上次失败：${formatTime(st.lastError.at)} · ${st.lastError.message}`)
  return lines.join('\n')
}

// ── CLI --set 解析（纯函数）───────────────────────────────────────────────────
function parseSetArgs (text) {
  const patch = {}
  const errors = []
  for (const pair of String(text || '').split(',')) {
    if (pair.trim() === '') continue
    const at = pair.indexOf('=')
    if (at <= 0) { errors.push(`--set 需要 k=v 形式，收到 ${JSON.stringify(pair)}`); continue }
    const key = pair.slice(0, at).trim()
    const value = pair.slice(at + 1)
    if (key === 'enabled' || key === 'timeEnabled' || key === 'countEnabled' || key === 'hourlyEnabled') {
      if (value !== 'true' && value !== 'false') { errors.push(`${key} 只接受 true 或 false，收到 ${JSON.stringify(value)}`); continue }
      patch[key] = value === 'true'
    } else if (key === 'timeMinutes' || key === 'count' || key === 'hourlyMinute' || key === 'hourlySecond' ||
      key === 'earlyStartMinute' || key === 'earlyEndMinute' || key === 'earlyStepSeconds' || key === 'tickIntervalMs') {
      patch[key] = value
    } else {
      errors.push(`未知配置项 ${JSON.stringify(key)}（可用：enabled/timeEnabled/timeMinutes/countEnabled/count/hourlyEnabled/hourlyMinute/hourlySecond/earlyStartMinute/earlyEndMinute/earlyStepSeconds/tickIntervalMs）`)
    }
  }
  return { patch, errors }
}

module.exports = {
  SCHEMA,
  TZ_OFFSET_MS,
  DAY_MS,
  QUIET_START_HOUR,
  QUIET_END_HOUR,
  QUIET_HOURS,
  LIMITS,
  INT_FIELDS,
  DEFAULTS,
  CONFIG_KEYS,
  typeName,
  parseIntValue,
  parseBool,
  validateConfig,
  configFromInput,
  shanghaiClock,
  quietInfo,
  hourlyOccurrenceAtOrAfter,
  earlyWindowInfo,
  earlyEnabled,
  lastEarlySlotOf,
  hasPreSlotItems,
  windowStartOf,
  nextDeadline,
  quietCarryDue,
  evaluateDue,
  nextSendAt,
  earlySlotStatus,
  formatTime,
  formatTimeSec,
  formatClock,
  formatClockSec,
  stepLabel,
  REASON_TEXT,
  reasonText,
  countWaitText,
  formatStatus,
  parseSetArgs
}
