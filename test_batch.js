#!/usr/bin/env node
'use strict'
// scripts/xbk-batch.js 与 xbk_app 集成缝的套件（线报攒批推送）。
//
// 覆盖重点（与 xbk-batch-spec.md 的验收条目一一对应）：
//   ① 数字边界：时间 1/2/120 合法、0/121/1.5/-5/'2/3' 非法；条数 5/50 合法、4/51/0/2.5 非法；
//      非法时逐项可读原因（含合法范围）且配置不变。
//   ② 组合语义：只开时间 / 只开条数 / 两个都开（谁先到就发）。
//   ③ 静默：01:59 不发、02:00–06:59 不发（条数已够也不发）、07:00 补发夜里攒的并清零。
//   ④ 空批不发；⑤ 发完清零；⑥ 手动立即发（不受静默限制）。
//   ⑦ 合集排版与 xbk-digest 逐字一致（同一份条目渲染结果相同）+ 双预算分条守恒。
//   ⑧ 关闭开关：enabled=false 时运行时不发送，且 xbk_app 的攒批分支返回 false（走原逐条路径）。
//   ⑨ 失败不丢（整批失败 / 多分条中途失败都只丢「已发出」的部分）、重启不丢（同一目录新实例恢复）。
//   ⑩ 可观测：待发条数、最早一条、上次发送、下次预计发送与原因。
//
// 全部判据落在可执行行为上：不读生产源码文本做断言，不访问网络，不碰生产缓存目录。
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { execFile, execFileSync, spawn, spawnSync } = require('node:child_process')

const Batch = require('./scripts/xbk-batch.js')
const Digest = require('./scripts/xbk-digest.js')
const { createApp } = require('./xbk_app.js')

const CLI = path.join(__dirname, 'scripts', 'xbk-batch.js')
const BASE = 'https://new.ixbk.net'
// 固定时钟：2026-12-07（周一）各时刻，全部为 UTC 毫秒；北京时间 = UTC+8。
const T = (h, m = 0, s = 0, ms = 0) => Date.UTC(2026, 11, 7, h - 8, m, s) + ms
const T0129 = T(1, 29)
const T0159 = T(1, 59)
const T0200 = T(2, 0)
const T0359 = T(3, 59)
const T0659 = T(6, 59)
const T0700 = T(7, 0)
const T0900 = T(9, 0)
const T0910 = T(9, 10)

let passed = 0
let failed = 0
const failures = []

function check (name, fn) {
  try {
    fn()
    passed += 1
  } catch (e) {
    failed += 1
    failures.push(`${name} :: ${e.message}`)
  }
}

const asyncCases = []
function checkAsync (name, fn) {
  asyncCases.push({ name, fn })
}

// ---------------- 夹具 ----------------
function mkRaw (id, over = {}) {
  return {
    id,
    title: `线报 ${id} 9.9元包邮`,
    content: `正文 ${id}`,
    datetime: '2026-12-07',
    shorttime: '09:00',
    shijianchuo: Math.floor(T0900 / 1000) + id,
    catename: '酷安',
    price: '9.9',
    url: `/kuan/${id}.html`,
    ...over
  }
}

// v3.551 #7：门禁偶发在仓库根留下未跟踪的 .tmp-batch-* 目录（用例被 kill / 异常退出时 try/finally
// 走不到）。这里建目录时就登记，进程退出时再统一删一次；.gitignore 也盖一层，git status 始终干净。
const tmpDirs = new Set()
function tmpDir () {
  const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-batch-'))
  tmpDirs.add(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) { /* 已删或不可删：交给 .gitignore */ }
  }
  tmpDirs.clear()
})

function mkRuntime (dir, { now = () => T0900, sender, config } = {}) {
  const sent = []
  const logs = []
  const runtime = Batch.createRuntime({
    dir,
    env: {},
    now,
    log: (line) => logs.push(line),
    send: sender === undefined
      ? async (title, html) => { sent.push({ title, html }) }
      : sender
  })
  if (config) {
    const written = runtime.writeConfig(config)
    assert.ok(written.ok, `夹具配置写入失败：${JSON.stringify(written.errors)}`)
  }
  return { runtime, sent, logs, dir }
}

function readConfigText (dir) {
  return fs.readFileSync(path.join(dir, 'batch.config.json'), 'utf8')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 进程级用例的等待一律走条件轮询（不是赌固定 sleep）：CI 负载高时子进程启动/落盘都可能
// 超过 1 秒，固定 sleep 会让「已处理」与「入队」赛跑，红得没有信息量。
async function waitUntil (fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时 ${timeoutMs}ms：${label}`)
    await sleep(50)
  }
}

function cleanup (dir) {
  tmpDirs.delete(dir)
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) { /* 已删 */ }
}

// ---------------- ① 数字边界 ----------------
check('① 时间边界：1/2/120 合法，0/121/1.5/-5/"2/3"/"1e5"/" 5"/"+5" 非法', () => {
  for (const value of [1, 2, 120, '1', '120']) {
    const read = Batch.parseIntValue(value, 'timeMinutes', Batch.LIMITS.timeMinutes)
    assert.ok(read.ok, `${JSON.stringify(value)} 应合法`)
    assert.strictEqual(read.value, Number(value))
  }
  for (const value of [0, 121, 1.5, -5, '2/3', '1e5', ' 5', '5 ', '+5', '0x10', '', null, true, {}]) {
    const read = Batch.parseIntValue(value, 'timeMinutes', Batch.LIMITS.timeMinutes)
    assert.ok(!read.ok, `${JSON.stringify(value)} 应非法`)
    assert.ok(/1–120/.test(read.error), `错误应写明合法范围，实际：${read.error}`)
  }
})

check('① 条数边界：5/50 合法，4/51/0/2.5 非法', () => {
  for (const value of [5, 50, '5', '50']) {
    assert.ok(Batch.parseIntValue(value, 'count', Batch.LIMITS.count).ok, `${JSON.stringify(value)} 应合法`)
  }
  for (const value of [4, 51, 0, 2.5, '4', '51', '2/3']) {
    const read = Batch.parseIntValue(value, 'count', Batch.LIMITS.count)
    assert.ok(!read.ok, `${JSON.stringify(value)} 应非法`)
    assert.ok(/5–50/.test(read.error), `错误应写明合法范围，实际：${read.error}`)
  }
})

check('① 整数以外的数字一律非法：NaN/Infinity/极大值不算纯正整数', () => {
  for (const value of [Number.NaN, Infinity, Number.MAX_SAFE_INTEGER, '99999999999999999999']) {
    assert.ok(!Batch.parseIntValue(value, 'timeMinutes', Batch.LIMITS.timeMinutes).ok, `${value} 应非法`)
  }
})

check('① 配置整体：非法时不返回可用配置，逐项列出原因', () => {
  const bad = Batch.validateConfig({ enabled: true, timeEnabled: true, timeMinutes: 0, countEnabled: true, count: 3 })
  assert.strictEqual(bad.ok, false)
  assert.strictEqual(bad.errors.length, 2)
  assert.ok(bad.errors.some((e) => /timeMinutes/.test(e)))
  assert.ok(bad.errors.some((e) => /count/.test(e)))
})

check('① 配置整体：两个触发都关掉且 enabled=true 是非法配置（永远不会发送）', () => {
  const bad = Batch.validateConfig({ enabled: true, timeEnabled: false, countEnabled: false, earlyStartMinute: 30, earlyEndMinute: 30 })
  assert.strictEqual(bad.ok, false)
  assert.ok(/至少需要启用一个触发条件/.test(bad.errors.join('')))
})

check('① 未知配置项按错误处理（拼错字段不会被静默忽略）', () => {
  const bad = Batch.validateConfig({ enabled: true, timeEnable: true, timeMinutes: 5 })
  assert.strictEqual(bad.ok, false)
  assert.ok(/未知配置项/.test(bad.errors.join('')))
})

check('① 默认值：关闭、时间 10 分钟、条数 20 条、整点定时关（默认 30 分 00 秒）、步长 120 秒、tick 100ms', () => {
  assert.deepStrictEqual({ ...Batch.DEFAULTS }, {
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
  const cfg = Batch.validateConfig({ done: undefined })
  assert.strictEqual(cfg.ok, false) // done 是未知项
  const empty = Batch.validateConfig({})
  assert.strictEqual(empty.ok, true)
  assert.strictEqual(empty.config.enabled, false)
  assert.strictEqual(empty.config.timeMinutes, 10)
  assert.strictEqual(empty.config.count, 20)
  assert.strictEqual(empty.config.hourlyMinute, 30, '整点定时默认 30 分（v3.552 由 0 分改为 30 分）')
  // 自定义能力不变：显式写 0 / 59 仍按写入值生效。
  const custom = Batch.validateConfig({ enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 0 })
  assert.strictEqual(custom.ok, true, JSON.stringify(custom.errors))
  assert.strictEqual(custom.config.hourlyMinute, 0)
  const later = Batch.validateConfig({ enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 59, hourlySecond: 59 })
  assert.strictEqual(later.config.hourlyMinute, 59)
  assert.strictEqual(later.config.hourlySecond, 59)
})

check('① 非法配置写入被拒绝且文件保持原样（保持原配置）', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { config: { enabled: true, timeEnabled: true, timeMinutes: 5, countEnabled: true, count: 10 } })
    const before = readConfigText(dir)
    for (const patch of [{ timeMinutes: 0 }, { timeMinutes: 121 }, { count: 4 }, { count: 51 }, { timeMinutes: 1.5 }, { count: '2/3' }]) {
      const written = runtime.writeConfig(patch)
      assert.strictEqual(written.ok, false, `${JSON.stringify(patch)} 应被拒绝`)
      assert.ok(written.errors.length > 0)
      assert.strictEqual(readConfigText(dir), before, '非法写入不得改动配置文件')
    }
    // 生效配置仍是原来的合法配置
    const st = runtime.status()
    assert.strictEqual(st.enabled, true)
    assert.strictEqual(st.config.timeMinutes, 5)
    assert.strictEqual(st.configErrors.length, 0)
  } finally { cleanup(dir) }
})

check('① 配置文件被手改成非法值：不静默生效，回落到上一次合法配置并报错', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { config: { enabled: true, timeEnabled: true, timeMinutes: 7, countEnabled: false, count: 20 } })
    assert.strictEqual(runtime.enqueue([mkRaw(1), mkRaw(2)]).ok, true) // 让状态里记住 lastGoodConfig
    fs.writeFileSync(path.join(dir, 'batch.config.json'), JSON.stringify({ enabled: true, timeEnabled: true, timeMinutes: 0, countEnabled: false }))
    const st = runtime.status()
    assert.strictEqual(st.enabled, true, '非法配置不得把开关关掉')
    assert.strictEqual(st.config.timeMinutes, 7, '应沿用上一次合法配置')
    assert.strictEqual(st.configSource, 'last-good')
    assert.ok(st.configErrors.some((e) => /timeMinutes/.test(e)))
  } finally { cleanup(dir) }
})

// ---------------- ② 组合语义 ----------------
// 纯触发判定的用例把「提前释放窗口」显式关掉（A=B），窗口本身另有专门用例。
const cfgOf = (over) => ({ ...Batch.DEFAULTS, enabled: true, earlyStartMinute: 55, earlyEndMinute: 55, ...over })
const stateOf = (count, over = {}) => ({ ...Batch.emptyState(), items: new Array(count).fill(null).map((_, i) => ({ key: `k${i}`, addedAt: T0900, digest: {} })), windowStart: T0900, ...over })

check('② 只开时间：条数早已超过阈值也不发（条数不参与判定），时间到才发', () => {
  const config = cfgOf({ countEnabled: false, timeMinutes: 5 })
  const state = stateOf(30)
  assert.strictEqual(Batch.evaluateDue({ state, config, nowMs: T0900 + 4 * 60000 }).due, false)
  const due = Batch.evaluateDue({ state, config, nowMs: T0900 + 5 * 60000 })
  assert.deepStrictEqual(due, { due: true, reason: 'time' })
})

check('② 只开条数：时间过去多久都不发（时间不参与判定），条数到才发', () => {
  const config = cfgOf({ timeEnabled: false, count: 5 })
  assert.strictEqual(Batch.evaluateDue({ state: stateOf(4), config, nowMs: T0900 + 120 * 60000 }).due, false)
  const due = Batch.evaluateDue({ state: stateOf(5), config, nowMs: T0900 })
  assert.deepStrictEqual(due, { due: true, reason: 'count' })
})

check('② 两个都开：谁先到就发（条数先到按条数，时间先到按时间）', () => {
  const config = cfgOf({ timeMinutes: 10, count: 5 })
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(5), config, nowMs: T0900 + 60000 }), { due: true, reason: 'count' })
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(3), config, nowMs: T0900 + 10 * 60000 }), { due: true, reason: 'time' })
  assert.strictEqual(Batch.evaluateDue({ state: stateOf(4), config, nowMs: T0900 + 9 * 60000 }).due, false)
})

check('② 窗口起点=第一条入队时间：后加入的条目不会把计时往后推', () => {
  const dir = tmpDir()
  try {
    let NOW = T0900
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { enabled: true, timeEnabled: true, timeMinutes: 1, countEnabled: false } })
    runtime.enqueue([mkRaw(1)])
    const start = runtime.status().windowStart
    NOW = T0900 + 30000
    runtime.enqueue([mkRaw(2)])
    assert.strictEqual(runtime.status().windowStart, start)
  } finally { cleanup(dir) }
})

// ---------------- ③ 夜间静默 ----------------
check('③ 静默窗口边界：02:00:00 起、07:00:00 止（上海时间，与宿主 TZ 无关）', () => {
  assert.strictEqual(Batch.quietInfo(T0159).inQuiet, false)
  assert.strictEqual(Batch.quietInfo(T0200).inQuiet, true)
  assert.strictEqual(Batch.quietInfo(T(6, 59, 59)).inQuiet, true)
  assert.strictEqual(Batch.quietInfo(T0700).inQuiet, false)
  const quiet = Batch.quietInfo(T0359)
  assert.strictEqual(quiet.todayEndsAt, T0700)
  assert.strictEqual(Batch.quietInfo(T0129).inQuiet, false)
})

check('③ 01:59 未到条数阈值不发；02:00 已够条数也不发（静默优先于条数）', () => {
  const config = cfgOf({ timeEnabled: false, count: 5 })
  assert.strictEqual(Batch.evaluateDue({ state: stateOf(4), config, nowMs: T0159 }).due, false)
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(9), config, nowMs: T0200 }), { due: false, reason: 'quiet' })
  assert.strictEqual(Batch.evaluateDue({ state: stateOf(9), config, nowMs: T0659 }).due, false)
})

checkAsync('③ 02:00–06:59 一条都不发；07:00 补发夜里攒的并清零（时间/条数都满足也不提前）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T0200
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { enabled: true, timeEnabled: true, timeMinutes: 1, countEnabled: true, count: 5 } })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(4), mkRaw(5), mkRaw(6)])
    for (const now of [T0200, T(3, 30), T0659]) {
      NOW = now
      const result = await runtime.maybeFlush()
      assert.strictEqual(result.sent, false, `${Batch.formatTime(now)} 不应发送`)
      assert.strictEqual(result.reason, 'quiet')
    }
    assert.strictEqual(sent.length, 0)
    const before = runtime.status()
    assert.strictEqual(before.pending, 6)
    assert.strictEqual(before.nextSendAt, T0700, '下次预计必须是 07:00')
    assert.strictEqual(before.nextReason, 'quiet-end')

    NOW = T0700
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, true, '07:00 必须补发')
    assert.strictEqual(result.reason, 'quiet-end')
    assert.strictEqual(result.count, 6)
    assert.strictEqual(sent.length, 1)
    const after = runtime.status()
    assert.strictEqual(after.pending, 0)
    assert.strictEqual(after.lastSentAt, T0700)
    assert.strictEqual(after.quietSuppressed, false)
  } finally { cleanup(dir) }
})

checkAsync('③ 静默内手动发送不受限制（用户主动行为）', async () => {
  const dir = tmpDir()
  try {
    const { runtime, sent } = mkRuntime(dir, { now: () => T0359, config: { enabled: true, timeEnabled: false, countEnabled: true, count: 10 } })
    runtime.enqueue([mkRaw(1), mkRaw(2)])
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
    const manual = await runtime.flush({ manual: true })
    assert.strictEqual(manual.sent, true)
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

// ---------------- ④⑤⑥ ----------------
checkAsync('④ 空批不发：没有待发条目时到点也不调用发送（不构造「暂无」消息）', async () => {
  const dir = tmpDir()
  try {
    let calls = 0
    const { runtime } = mkRuntime(dir, { now: () => T0900, sender: async () => { calls += 1 }, config: { enabled: true, timeEnabled: true, timeMinutes: 1, countEnabled: true, count: 5 } })
    // v3.554：空发送点会落盘一个 lastEarlySlotAt 标记（本用例只关心「不发」），逐字段断言。
    const empty = await runtime.maybeFlush()
    assert.strictEqual(empty.sent, false)
    assert.strictEqual(empty.reason, 'empty')
    assert.strictEqual(empty.pending, 0)
    assert.strictEqual((await runtime.flush()).reason, 'empty')
    assert.strictEqual(calls, 0, '空批不得发送任何消息')
  } finally { cleanup(dir) }
})

checkAsync('⑤⑥ 发完清零 + 手动立即发：计时和计数都归零，下一条重新起窗口', async () => {
  const dir = tmpDir()
  try {
    let NOW = T0900
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { enabled: true, timeEnabled: true, timeMinutes: 30, countEnabled: true, count: 50, earlyStartMinute: 55, earlyEndMinute: 55 } })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3)])
    const first = await runtime.flush({ manual: true })
    assert.strictEqual(first.sent, true)
    assert.strictEqual(first.count, 3)
    let st = runtime.status()
    assert.strictEqual(st.pending, 0)
    assert.strictEqual(st.windowStart, null, '发完 windowStart 必须归零')
    assert.strictEqual(st.lastSentAt, T0900)
    assert.strictEqual(st.lastSentCount, 3)

    NOW = T0910
    runtime.enqueue([mkRaw(4)])
    st = runtime.status()
    assert.strictEqual(st.pending, 1)
    assert.strictEqual(st.windowStart, T0910, '新一批从这一条的时间重新计时')
    assert.strictEqual(st.nextSendAt, T0910 + 30 * 60000)
    assert.strictEqual(st.nextReason, 'time')
    assert.strictEqual(sent.length, 1)
  } finally { cleanup(dir) }
})

// ---------------- ⑦ 排版与分条 ----------------
check('⑦ 合集排版与 xbk-digest 逐字一致（同一批条目 → 同一份 HTML）', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir)
    const raws = [mkRaw(11), mkRaw(12, { title: '另一条 19.9元', catename: '微博线报-线报活动-淘宝', price: '19.9', url: 'https://example.com/a?x=1' }), mkRaw(13, { content: '' })]
    runtime.enqueue(raws, { baseUrl: BASE })
    const state = runtime.readState().state
    const rendered = Batch.renderBatch(state.items, { now: T0900 })

    const normalized = Digest.sortItems(Digest.dedupeItems(raws.map((raw) => Digest.normalizeItem(raw, BASE))))
    const packed = Digest.packChunks(normalized, { title: '线报汇总 · 2026-12-07', label: '2026-12-07', total: normalized.length, span: Digest.spanOf(normalized) })
    assert.strictEqual(rendered.messages, packed.count)
    assert.deepStrictEqual(rendered.chunks.map((c) => c.html), packed.chunks.map((c) => c.html))
    assert.strictEqual(rendered.title, '线报汇总 · 2026-12-07')
  } finally { cleanup(dir) }
})

check('⑦ 外观不降级：时间/分类/价格/正文/「打开原文 ›」都在，且没有裸 URL', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir)
    runtime.enqueue([mkRaw(21)], { baseUrl: BASE })
    const html = Batch.renderBatch(runtime.readState().state.items, { now: T0900 }).chunks[0].html
    assert.ok(/09:00/.test(html), '缺时间')
    assert.ok(/酷安/.test(html), '缺分类')
    assert.ok(/¥\s*9\.9|9\.9/.test(html), '缺价格')
    assert.ok(/正文 21/.test(html), '缺正文')
    assert.ok(/打开原文 ›/.test(html), '缺原文入口')
    assert.ok(html.includes(`href="${BASE}/kuan/21.html"`), '链接应拼成绝对地址')
    assert.ok(!/>\s*https?:\/\//.test(html.replace(/<a [^>]*>/g, '')), '正文里不得出现裸 URL')
  } finally { cleanup(dir) }
})

check('⑦ 分条守恒：200 条按整条切分，Σ条数==200、每条不超双预算、无重复', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir)
    const raws = []
    for (let i = 0; i < 200; i++) {
      raws.push(mkRaw(1000 + i, { content: `第 ${i} 条正文 `.repeat(20) }))
    }
    runtime.enqueue(raws, { baseUrl: BASE })
    const rendered = Batch.renderBatch(runtime.readState().state.items, { now: T0900 })
    assert.ok(rendered.messages > 1, `200 条应切多条，实际 ${rendered.messages}`)
    const total = rendered.chunks.reduce((sum, c) => sum + c.items.length, 0)
    assert.strictEqual(total, 200)
    const keys = new Set()
    for (const chunk of rendered.chunks) {
      assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `第 ${chunk.index} 条字节超限 ${chunk.bytes}`)
      assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `第 ${chunk.index} 条字符超限 ${chunk.chars}`)
      for (const item of chunk.items) {
        assert.ok(!keys.has(item.key), `条目 ${item.key} 重复出现`)
        keys.add(item.key)
      }
    }
    assert.strictEqual(keys.size, 200)
  } finally { cleanup(dir) }
})

// ---------------- ⑨b 失败之后（用户补的硬验收：失败不推进、不清零、立刻重试）----------------
checkAsync('⑨b-1 条数触发发送失败：条目全留、计数条件仍成立，下一次检查（+60 s）立刻重试，不需要攒到 60 条', async () => {
  const dir = tmpDir()
  try {
    let NOW = T0900
    let fail = true
    const sent = []
    const sender = async (title, html) => { if (fail) throw new Error('通道 502'); sent.push(html) }
    const { runtime } = mkRuntime(dir, { now: () => NOW, sender, config: { enabled: true, timeEnabled: false, countEnabled: true, count: 30, earlyStartMinute: 55, earlyEndMinute: 55 } })
    runtime.enqueue(new Array(30).fill(null).map((_, i) => mkRaw(3000 + i)), { baseUrl: BASE })
    const windowBefore = runtime.status().windowStart
    const first = await runtime.flush({ reason: 'count' })
    assert.strictEqual(first.sent, false)
    assert.strictEqual(runtime.status().pending, 30, '失败后 30 条一条都不能少')
    assert.strictEqual(runtime.status().windowStart, windowBefore, '失败不推进窗口')
    assert.strictEqual(runtime.status().lastSentAt, null, '失败不算「已发送」')

    NOW = T0900 + 60000
    const cfg30 = runtime.effectiveConfig(runtime.readState().state).config
    assert.deepStrictEqual(Batch.evaluateDue({ state: runtime.readState().state, config: cfg30, nowMs: NOW }), { due: true, reason: 'count' })
    fail = false
    const retry = await runtime.maybeFlush()
    assert.strictEqual(retry.sent, true, '条件仍成立 ⇒ 下一次检查必须直接重试')
    assert.strictEqual(retry.count, 30)
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('⑨b-2 计时窗口只在发送成功后归零：失败时 windowStart 原样，成功后才变 0', async () => {
  const dir = tmpDir()
  try {
    let NOW = T0900
    let fail = true
    const { runtime } = mkRuntime(dir, { now: () => NOW, sender: async () => { if (fail) throw new Error('超时') }, config: { enabled: true, timeEnabled: true, timeMinutes: 10, countEnabled: false, earlyStartMinute: 55, earlyEndMinute: 55 } })
    runtime.enqueue([mkRaw(3101), mkRaw(3102)], { baseUrl: BASE })
    const start = runtime.status().windowStart
    assert.strictEqual(start, T0900)
    NOW = T0910
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
    assert.strictEqual(runtime.status().windowStart, T0900, '失败不得归零/推进 windowStart')
    // 窗口一直是 09:00 ⇒ 09:11 仍判「时间到」，立刻重试
    NOW = T(9, 11)
    const cfg = runtime.effectiveConfig(runtime.readState().state).config
    assert.deepStrictEqual(Batch.evaluateDue({ state: runtime.readState().state, config: cfg, nowMs: NOW }), { due: true, reason: 'time' })
    fail = false
    assert.strictEqual((await runtime.maybeFlush()).sent, true)
    assert.strictEqual(runtime.status().windowStart, null, '成功后才归零')
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('⑨b-3 整点定点发送失败：不标记这一小时已发，下一次检查立刻重试，绝不干等到下一个小时', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 10)
    let fail = true
    const sent = []
    const sender = async (title, html) => { if (fail) throw new Error('gateway timeout'); sent.push(html) }
    const { runtime } = mkRuntime(dir, { now: () => NOW, sender, config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 55, earlyEndMinute: 55 } })
    runtime.enqueue([mkRaw(3201), mkRaw(3202)], { baseUrl: BASE })
    NOW = T0945
    const failed = await runtime.maybeFlush()
    assert.strictEqual(failed.sent, false)
    assert.strictEqual(failed.reason, 'hourly')
    assert.strictEqual(runtime.status().pending, 2)
    assert.strictEqual(runtime.status().lastSentAt, null, '失败不得写「已发送」')
    assert.strictEqual(runtime.status().lastFlush, null, '失败不得留下成功记录（不能拿它当「这一小时已发」）')
    // 同一小时内（09:45:30）就必须再试，而不是等 10:45
    NOW = T(9, 45, 30)
    const st = runtime.status()
    assert.strictEqual(st.nextReason, 'hourly')
    assert.ok(st.nextSendAt <= NOW, `失败后下次预计必须是「现在/已过点」，实际 ${Batch.formatTimeSec(st.nextSendAt)}`)
    fail = false
    const retry = await runtime.maybeFlush()
    assert.strictEqual(retry.sent, true)
    assert.strictEqual(retry.reason, 'hourly')
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(runtime.status().pending, 0)
    // 成功之后才轮到下一个小时
    NOW = T(9, 50)
    runtime.enqueue([mkRaw(3203)])
    assert.strictEqual(runtime.status().nextSendAt, T(10, 45))
  } finally { cleanup(dir) }
})

checkAsync('⑨b-4 部分成功：只移除已成功分条的条目，剩余保留重试；窗口与计数条件都不推进', async () => {
  const dir = tmpDir()
  try {
    let NOW = T0900
    let failAt = -1
    const calls = []
    const sender = async (title, html) => { const i = calls.length + 1; if (i === failAt) throw new Error('第二条消息失败'); calls.push(html) }
    const { runtime } = mkRuntime(dir, { now: () => NOW, sender, config: { enabled: true, timeEnabled: true, timeMinutes: 10, countEnabled: true, count: 50, earlyStartMinute: 55, earlyEndMinute: 55 } })
    const raws = []
    for (let i = 0; i < 180; i++) raws.push(mkRaw(3300 + i, { content: `长正文 ${i} `.repeat(40) }))
    runtime.enqueue(raws, { baseUrl: BASE })
    const start = runtime.status().windowStart
    const total = Batch.renderBatch(runtime.readState().state.items, { now: NOW })
    assert.ok(total.messages >= 3)
    const firstChunk = total.chunks[0].items.length
    failAt = 2
    const failed = await runtime.flush({ reason: 'count' })
    assert.strictEqual(failed.sent, false)
    assert.strictEqual(failed.sentMessages, 1)
    const st = runtime.status()
    assert.strictEqual(st.pending, 180 - firstChunk)
    assert.strictEqual(st.windowStart, start, '部分成功也不推进窗口')
    assert.strictEqual(st.lastSentAt, null)
    // 计数条件仍成立（剩余 > 50）⇒ 立刻重试；重试不再发已成功的部分
    failAt = -1
    NOW = T0900 + 60000
    const cfg = runtime.effectiveConfig(runtime.readState().state).config
    assert.strictEqual(Batch.evaluateDue({ state: runtime.readState().state, config: cfg, nowMs: NOW }).reason, 'count')
    const retry = await runtime.maybeFlush()
    assert.strictEqual(retry.sent, true)
    assert.strictEqual(runtime.status().pending, 0)
    const all = calls.join('')
    for (let i = 0; i < 180; i++) {
      const hits = (all.match(new RegExp(`线报 ${3300 + i} 9\\.9元包邮`, 'g')) || []).length
      assert.strictEqual(hits, 1, `条目 ${3300 + i} 应恰好出现一次，实际 ${hits}`)
    }
  } finally { cleanup(dir) }
})

checkAsync('⑨b-5 失败后重启：新实例读到的条目与窗口原样，条件仍成立并照常重试', async () => {
  const dir = tmpDir()
  try {
    const fail = true
    const first = mkRuntime(dir, { now: () => T0900, sender: async () => { if (fail) throw new Error('断网') }, config: { enabled: true, timeEnabled: true, timeMinutes: 5, countEnabled: false, earlyStartMinute: 55, earlyEndMinute: 55 } })
    first.runtime.enqueue([mkRaw(3401), mkRaw(3402), mkRaw(3403)], { baseUrl: BASE })
    const start = first.runtime.status().windowStart
    assert.strictEqual((await first.runtime.flush({ reason: 'time' })).sent, false)
    assert.strictEqual(first.runtime.status().pending, 3)

    // 模拟进程重启：只有磁盘状态
    const second = mkRuntime(dir, { now: () => T(9, 11) })
    const st = second.runtime.status()
    assert.strictEqual(st.pending, 3, '重启后失败留下的条目必须还在')
    assert.strictEqual(st.windowStart, start, '重启后窗口不推进')
    assert.ok(st.lastError && /断网/.test(st.lastError.message), '失败原因也要能跨重启看到')
    assert.strictEqual(st.nextReason, 'time')
    const retry = await second.runtime.maybeFlush()
    assert.strictEqual(retry.sent, true)
    assert.strictEqual(retry.count, 3)
    assert.strictEqual(second.sent.length, 1)
    assert.strictEqual(second.runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

// ---------------- ⑪ 每小时定点（新增第 11 条；验收第 10 条）----------------
const T0944 = T(9, 44, 59)
const T0945 = T(9, 45, 0)

check('⑪ 分/秒边界：0 与 59 合法；60/-1/1.5/2.5/5-10/空串/布尔 非法且写明 0–59', () => {
  for (const field of ['hourlyMinute', 'hourlySecond']) {
    for (const value of [0, 59, '0', '59', '30']) {
      const read = Batch.parseIntValue(value, field, Batch.LIMITS[field])
      assert.ok(read.ok, `${field}=${JSON.stringify(value)} 应合法`)
      assert.strictEqual(read.value, Number(value))
    }
    for (const value of [60, -1, 1.5, 2.5, '5/10', '60', '-1', '1.5', '', null, true, {}]) {
      const read = Batch.parseIntValue(value, field, Batch.LIMITS[field])
      assert.ok(!read.ok, `${field}=${JSON.stringify(value)} 应非法`)
      assert.ok(/0–59/.test(read.error), `${field} 的错误应写明 0–59，实际：${read.error}`)
    }
  }
})

check('⑪ 配置整体：分 60 / 秒 60 / 负数 / 小数 / 分数 都被拒，逐项报原因', () => {
  const cases = [
    { hourlyMinute: 60 }, { hourlyMinute: -1 }, { hourlyMinute: 1.5 }, { hourlyMinute: '5/10' },
    { hourlySecond: 60 }, { hourlySecond: -1 }, { hourlySecond: 1.5 }, { hourlySecond: '5/10' }
  ]
  for (const patch of cases) {
    const read = Batch.validateConfig({ enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, ...patch })
    assert.strictEqual(read.ok, false, JSON.stringify(patch))
    assert.ok(read.errors.some((e) => /0–59/.test(e)), JSON.stringify(read.errors))
  }
  // 只开定点（主用法）是合法配置
  const ok = Batch.validateConfig({ enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0 })
  assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors))
  assert.deepStrictEqual(
    { t: ok.config.timeEnabled, c: ok.config.countEnabled, h: ok.config.hourlyEnabled, m: ok.config.hourlyMinute, sec: ok.config.hourlySecond },
    { t: false, c: false, h: true, m: 45, sec: 0 }
  )
})

check('⑪ 定点时刻计算：不早于起点的第一个 mm:ss（含刚好等于、跨小时、跨日）', () => {
  assert.strictEqual(Batch.hourlyOccurrenceAtOrAfter(T(9, 45, 0), 45, 0), T(9, 45, 0), '刚好到点应就地命中')
  assert.strictEqual(Batch.hourlyOccurrenceAtOrAfter(T(9, 10), 45, 0), T(9, 45, 0))
  assert.strictEqual(Batch.hourlyOccurrenceAtOrAfter(T(9, 46), 45, 0), T(10, 45, 0), '这个点过了就顺延到下一个小时')
  assert.strictEqual(Batch.hourlyOccurrenceAtOrAfter(T(9, 45, 1), 45, 0), T(10, 45, 0))
  assert.strictEqual(Batch.hourlyOccurrenceAtOrAfter(T(23, 50), 45, 0), Date.UTC(2026, 11, 7, 16, 45, 0), '跨日：次日 00:45')
  assert.strictEqual(Batch.hourlyOccurrenceAtOrAfter(T(9, 0), 0, 59), T(9, 0, 59), '秒也参与比较')
})

check('⑪ 只开定点（主用法）：间隔与条数都关，只有到点才发，其它条件完全不参与', () => {
  const config = { ...Batch.DEFAULTS, enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 55, earlyEndMinute: 55 }
  // 攒了 40 条、已经过去 12 小时，都不该触发（条数/间隔都关着）
  assert.strictEqual(Batch.evaluateDue({ state: stateOf(40), config, nowMs: T0944 }).due, false)
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(40), config, nowMs: T0945 }), { due: true, reason: 'hourly' })
  assert.strictEqual(Batch.nextSendAt({ state: stateOf(1), config, nowMs: T(9, 10) }).at, T0945)
})

checkAsync('⑪ 只开定点：09:45:00 把这一小时攒的合成一条发出并清零；09:46 之后入队的等 10:45', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 10)
    const { runtime, sent } = mkRuntime(dir, {
      now: () => NOW,
      config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 55, earlyEndMinute: 55 }
    })
    runtime.enqueue([mkRaw(701), mkRaw(702), mkRaw(703)], { baseUrl: BASE })
    NOW = T0944
    assert.strictEqual((await runtime.maybeFlush()).sent, false, '09:44:59 不能发')
    assert.strictEqual(runtime.status().nextSendAt, T0945)
    assert.strictEqual(runtime.status().nextReason, 'hourly')

    NOW = T0945
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'hourly')
    assert.strictEqual(fired.count, 3)
    assert.strictEqual(sent.length, 1)
    assert.strictEqual((sent[0].html.match(/打开原文/g) || []).length, 3, '3 条应在同一条合集里')
    assert.strictEqual(runtime.status().pending, 0)
    assert.strictEqual(runtime.status().windowStart, null)

    NOW = T(9, 46)
    runtime.enqueue([mkRaw(704)])
    assert.strictEqual(runtime.status().nextSendAt, T(10, 45), '错过本小时的点就等下一个小时')
    assert.strictEqual(runtime.status().nextReason, 'hourly')
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
  } finally { cleanup(dir) }
})

checkAsync('⑪ 到点没攒到条目就不发（没东西可发不构造消息）', async () => {
  const dir = tmpDir()
  try {
    let calls = 0
    const { runtime } = mkRuntime(dir, {
      now: () => T0945,
      sender: async () => { calls += 1 },
      config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 55, earlyEndMinute: 55 }
    })
    const empty = await runtime.maybeFlush()
    assert.strictEqual(empty.sent, false)
    assert.strictEqual(empty.reason, 'empty')
    assert.strictEqual(empty.pending, 0)
    assert.strictEqual(calls, 0)
    assert.strictEqual(runtime.status().nextReason, 'empty')
  } finally { cleanup(dir) }
})

checkAsync('⑪ 静默约束：02:30 到点也不发，07:00 补发夜里攒的（定点仍然受 02:00–07:00 限制）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(1, 50)
    const { runtime, sent } = mkRuntime(dir, {
      now: () => NOW,
      config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 30, hourlySecond: 0 }
    })
    runtime.enqueue([mkRaw(801), mkRaw(802)], { baseUrl: BASE })
    for (const now of [T(2, 30), T(3, 30), T(6, 59)]) {
      NOW = now
      const result = await runtime.maybeFlush()
      assert.strictEqual(result.sent, false, `${Batch.formatTime(now)} 静默期不得发送`)
      assert.strictEqual(result.reason, 'quiet')
    }
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(runtime.status().nextSendAt, T0700, '静默里下次预计必须是 07:00')
    assert.strictEqual(runtime.status().nextReason, 'quiet-end')
    NOW = T0700
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'quiet-end')
    assert.strictEqual(fired.count, 2)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

check('⑪ 三条件同开：谁先到就发（条数先到 / 间隔先到 / 定点先到）', () => {
  const config = { ...Batch.DEFAULTS, enabled: true, timeEnabled: true, timeMinutes: 30, countEnabled: true, count: 5, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 55, earlyEndMinute: 55 }
  // 条数先到：09:10 就有 5 条，间隔要 09:30、定点要 09:45
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(5), config, nowMs: T(9, 10) }), { due: true, reason: 'count' })
  // 间隔先到：2 条，09:30 到间隔（定点 09:45 还没到）
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(2), config, nowMs: T(9, 30) }), { due: true, reason: 'time' })
  // 定点先到：09:45 到定点时，间隔（09:30）其实也过了 —— 最早的那个是间隔，所以这里要先验证「间隔比定点晚」的组合
  const laterInterval = { ...config, timeMinutes: 60 }
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(2), config: laterInterval, nowMs: T0945 }), { due: true, reason: 'hourly' })
  // 三个都到点时按最早的算：间隔 09:30 < 定点 09:45
  assert.deepStrictEqual(Batch.evaluateDue({ state: stateOf(2), config, nowMs: T0945 }), { due: true, reason: 'time' })
  // 都没到：不发
  assert.strictEqual(Batch.evaluateDue({ state: stateOf(2), config, nowMs: T(9, 20) }).due, false)
})

check('⑪ 三个触发都关掉且 enabled=false：完全关闭是合法配置（回到逐条推送）', () => {
  const read = Batch.validateConfig({ enabled: false, timeEnabled: false, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 30, earlyEndMinute: 30 })
  assert.strictEqual(read.ok, true, JSON.stringify(read.errors))
  assert.strictEqual(read.config.enabled, false)
  // 但 enabled=true 且三个都关 → 非法（永远发不出去）
  const bad = Batch.validateConfig({ enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 30, earlyEndMinute: 30 })
  assert.strictEqual(bad.ok, false)
  assert.ok(/至少需要启用一个触发条件/.test(bad.errors.join('')))
  assert.ok(/hourlyEnabled/.test(bad.errors.join('')))
})

check('⑪ 人话状态：触发列表与「下次预计」都体现整点（精确到秒）', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, {
      now: () => T(9, 10),
      config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 55, earlyEndMinute: 55 }
    })
    runtime.enqueue([mkRaw(901)], { baseUrl: BASE })
    const st = runtime.status()
    assert.deepStrictEqual(
      { h: st.config.hourlyEnabled, m: st.config.hourlyMinute, s: st.config.hourlySecond, at: st.nextSendAt, why: st.nextReason },
      { h: true, m: 45, s: 0, at: T0945, why: 'hourly' }
    )
    const text = Batch.formatStatus(st)
    assert.ok(/每小时 45 分 00 秒/.test(text), text)
    assert.ok(/下次预计：2026-12-07 09:45:00（整点定时到）/.test(text), text)
    assert.ok(/待发：1 条/.test(text))
  } finally { cleanup(dir) }
})

check('⑪ CLI --set 支持整点三项；非法分/秒退出 2 且配置不变', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { config: { enabled: true, timeEnabled: true, timeMinutes: 5, countEnabled: false } })
    const before = readConfigText(dir)
    const parsed = Batch.parseSetArgs('hourlyEnabled=true,hourlyMinute=45,hourlySecond=0')
    assert.deepStrictEqual(parsed, { patch: { hourlyEnabled: true, hourlyMinute: '45', hourlySecond: '0' }, errors: [] })
    const applied = runtime.writeConfig(parsed.patch)
    assert.strictEqual(applied.ok, true, JSON.stringify(applied.errors))
    assert.strictEqual(runtime.status().config.hourlyMinute, 45)
    for (const bad of ['hourlyMinute=60', 'hourlySecond=60', 'hourlyMinute=-1', 'hourlySecond=1.5', 'hourlyMinute=5/10']) {
      const read = Batch.parseSetArgs(bad)
      const write = runtime.writeConfig(read.patch || {})
      assert.strictEqual(write.ok, false, bad)
      assert.ok(/0–59/.test(write.errors.join('')), `${bad} → ${write.errors.join('')}`)
    }
    assert.strictEqual(runtime.status().config.hourlyMinute, 45, '非法写入不得改动配置')
    assert.strictEqual(JSON.parse(readConfigText(dir)).hourlyMinute, 45)
    assert.notStrictEqual(before, readConfigText(dir))
  } finally { cleanup(dir) }
})

checkAsync('⑪ 应用分支：只开定点时 xbk_app 接管推送（入队但不发），关闭三项后交回逐条路径', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T(9, 10), log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 55, earlyEndMinute: 55 })
    const app = createApp(appDeps(dir))
    app._batchNow = () => T(9, 10)
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    const ctx = fakeCtx()
    ctx.candidates = [mkRaw(1001), mkRaw(1002)]
    assert.strictEqual(await bound._runBatchPush(ctx), true, '只开定点也必须接管（否则会又攒又逐条发）')
    assert.strictEqual(runtime.status().pending, 2)
    assert.strictEqual(ctx.push.success, 2)

    runtime.writeConfig({ enabled: false, timeEnabled: false, countEnabled: false, hourlyEnabled: false })
    app._batchRuntimeCache = null
    const ctx2 = fakeCtx()
    ctx2.candidates = [mkRaw(1003)]
    assert.strictEqual(await bound._runBatchPush(ctx2), false, '全关后必须交回原逐条路径')
    assert.strictEqual(runtime.status().pending, 2)
  } finally { cleanup(dir) }
})

// ---------------- ⑫ 提前释放窗口（新增第 12 条；验收第 11 条）----------------
const T0954 = T(9, 54, 59)
const T0955 = T(9, 55, 0)
const T1009 = T(10, 9, 59)
const T1010 = T(10, 10, 0)
const T1020 = T(10, 20, 0)
// v3.553：步长按秒（earlyStepSeconds）。老用例的「每分钟一条」= 60 秒，显式钉在这里；
// 默认值（120 秒）由 ⑬ 组单独覆盖。
const EARLY = { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 55, earlyEndMinute: 10, earlyStepSeconds: 60 }

check('⑫ A/B 边界：0 与 59 合法；60/-1/1.5/5-10/空串 非法且写明 0–59', () => {
  for (const field of ['earlyStartMinute', 'earlyEndMinute']) {
    for (const value of [0, 59, '0', '59', '55', '10']) {
      const read = Batch.parseIntValue(value, field, Batch.LIMITS[field])
      assert.ok(read.ok, `${field}=${JSON.stringify(value)} 应合法`)
      assert.strictEqual(read.value, Number(value))
    }
    for (const value of [60, -1, 1.5, '5/10', '60', '-1', '1.5', '', null, true, {}]) {
      const read = Batch.parseIntValue(value, field, Batch.LIMITS[field])
      assert.ok(!read.ok, `${field}=${JSON.stringify(value)} 应非法`)
      assert.ok(/0–59/.test(read.error), `${field} 的错误应写明 0–59，实际：${read.error}`)
    }
  }
  const ok = Batch.validateConfig({ ...EARLY, earlyStartMinute: 0, earlyEndMinute: 59 })
  assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors))
  const bad = Batch.validateConfig({ ...EARLY, earlyStartMinute: 60, earlyEndMinute: -1 })
  assert.strictEqual(bad.ok, false)
  assert.strictEqual(bad.errors.filter((e) => /0–59/.test(e)).length, 2, JSON.stringify(bad.errors))
})

check('⑫ 窗口计算：A=55/B=10（N=60 秒）⇒ 09:55–10:10 共 16 个发送点；A=59/B=0 ⇒ 1 分钟；A=0/B=59 ⇒ 59 分钟；A=B ⇒ 关闭', () => {
  const win = Batch.earlyWindowInfo(T0955, 55, 10, 60)
  assert.strictEqual(win.disabled, false)
  assert.strictEqual(win.active, true)
  assert.strictEqual(win.openAt, T0955)
  assert.strictEqual(win.closeAt, T1010)
  assert.strictEqual(win.stepSeconds, 60)
  assert.strictEqual(win.slotCount, 15, '15 分钟的窗口、60 秒步长 ⇒ 开窗 + 15 个点（最后一个正好落在 closeAt）')
  assert.strictEqual(win.pointCount, 16)
  assert.strictEqual(win.slotIndex, 0)
  assert.strictEqual(win.isOpen, true, 'A 分整这一条是「开窗释放」')
  assert.strictEqual(win.slotAt, T0955)
  assert.strictEqual(win.slotEnd, T(9, 56))
  assert.strictEqual(win.nextSlotAt, T(9, 56))
  assert.strictEqual(Batch.earlyWindowInfo(T0954, 55, 10, 60).active, false)
  assert.strictEqual(Batch.earlyWindowInfo(T1009, 55, 10, 60).active, true)
  assert.strictEqual(Batch.earlyWindowInfo(T1009, 55, 10, 60).slotIndex, 14)
  assert.strictEqual(Batch.earlyWindowInfo(T1010, 55, 10, 60).active, false)
  // closeAt（B 边界）那一分钟要能发出去：保留 60s 收尾期，slotAt 指向 B 边界本身。
  const closing = Batch.earlyWindowInfo(T(10, 10, 30), 55, 10, 60)
  assert.strictEqual(closing.closing, true)
  assert.strictEqual(closing.slotAt, T1010)
  assert.strictEqual(closing.slotIndex, 15)
  assert.strictEqual(Batch.earlyWindowInfo(T(10, 11), 55, 10, 60).slotAt, 0, '收尾期过后回到常规规则')
  assert.strictEqual(Batch.earlyWindowInfo(T(10, 20), 55, 10, 60).prevCloseAt, T1010, '过点后最近一次恢复点是 10:10')
  assert.strictEqual(Batch.earlyWindowInfo(T(9, 40), 55, 10, 60).prevCloseAt, T(9, 10), '09:00 那个窗口在 09:10 结束')

  const oneMin = Batch.earlyWindowInfo(T(9, 59, 30), 59, 0, 60)
  assert.strictEqual(oneMin.active, true)
  assert.strictEqual(oneMin.openAt, T(9, 59))
  assert.strictEqual(oneMin.closeAt, T(10, 0))
  assert.strictEqual(oneMin.slotCount, 1)
  assert.strictEqual(Batch.earlyWindowInfo(T(10, 0), 59, 0, 60).active, false)
  assert.strictEqual(Batch.earlyWindowInfo(T(10, 0), 59, 0, 60).slotAt, T(10, 0), '1 分钟窗口的收尾聚合就是 B 边界')

  const longWindow = Batch.earlyWindowInfo(T(9, 30), 0, 59, 60)
  assert.strictEqual(longWindow.active, true)
  assert.strictEqual(longWindow.openAt, T(9, 0))
  assert.strictEqual(longWindow.closeAt, T(9, 59))
  assert.strictEqual(longWindow.slotCount, 59)

  const off = Batch.earlyWindowInfo(T0955, 30, 30, 60)
  assert.strictEqual(off.disabled, true)
  assert.strictEqual(off.active, false)
  assert.strictEqual(off.slotAt, 0)
  assert.strictEqual(off.nextOpenAt, 0)
  assert.strictEqual(Batch.earlyEnabled({ earlyStartMinute: 30, earlyEndMinute: 30 }), false)
  assert.strictEqual(Batch.earlyEnabled({ earlyStartMinute: 55, earlyEndMinute: 10 }), true)
  assert.strictEqual(Batch.earlyEnabled({ earlyStartMinute: 55, earlyEndMinute: 10, earlyStepSeconds: 120 }), true, '步长不影响窗口开关')

  // 状态辅助：关闭 / 窗口外 / 旧字段迁移 三种形态都要给出确定结果（不抛、不误报「本分钟待发」）。
  assert.strictEqual(Batch.lastEarlySlotOf(null), 0)
  assert.strictEqual(Batch.lastEarlySlotOf({}), 0)
  assert.strictEqual(Batch.lastEarlySlotOf({ lastEarlyAt: T0955 }), T0955, '旧状态：只有 lastEarlyAt 时按开窗那一条已发')
  assert.strictEqual(Batch.lastEarlySlotOf({ lastEarlySlotAt: T(9, 56), lastEarlyAt: T0955 }), T(9, 56))
  const offSlot = Batch.earlySlotStatus({ state: { items: [] }, config: { ...Batch.DEFAULTS, earlyStartMinute: 30, earlyEndMinute: 30 }, nowMs: T0955 })
  assert.strictEqual(offSlot.enabled, false)
  const outside = Batch.earlySlotStatus({ state: { items: [] }, config: { ...Batch.DEFAULTS }, nowMs: T(10, 20) })
  assert.strictEqual(outside.enabled, true)
  assert.strictEqual(outside.slotAt, null)
  assert.strictEqual(outside.nextSlotAt, null)
  assert.strictEqual(outside.served, false)
})

checkAsync('⑫① 到 A 分立刻发：间隔 120 分钟、条数 20 条都不满足，只有 1 条也发（09:54:59 不发 / 09:55:00 发）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, timeEnabled: true, timeMinutes: 120, countEnabled: true, count: 20 } })
    runtime.enqueue([mkRaw(4001)], { baseUrl: BASE })
    NOW = T0954
    assert.strictEqual((await runtime.maybeFlush()).sent, false, '差 1 秒不能发')
    assert.strictEqual(runtime.status().nextReason, 'early')
    NOW = T0955
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'early')
    assert.strictEqual(fired.count, 1, '只有 1 条也要发')
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(runtime.status().pending, 0)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T0955, '窗口内每个分钟边界各记一次')
    assert.strictEqual(runtime.status().lastEarlyAt, T0955, '兼容旧字段：含义改为最近一次窗口释放的分钟边界')
  } finally { cleanup(dir) }
})

checkAsync('⑫① 56–10 每分钟一条：15 个分钟边界各发一条，每条只含该分钟攒的条目（不提前/不重复）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY } })
    runtime.enqueue([mkRaw(7001)], { baseUrl: BASE })
    NOW = T(9, 55)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early')
    const labels = []
    for (let k = 0; k < 15; k++) {
      const now = k < 4 ? T(9, 56 + k) : T(10, k - 4)
      NOW = now
      runtime.enqueue([mkRaw(7100 + k)], { baseUrl: BASE })
      const r = await runtime.maybeFlush()
      assert.strictEqual(r.sent, true, `${Batch.formatTime(now)} 必须发一条`)
      assert.strictEqual(r.reason, 'early-minute')
      assert.strictEqual(r.count, 1, `${Batch.formatTime(now)} 只发这一分钟的新条目`)
      assert.strictEqual((sent[sent.length - 1].html.match(/打开原文/g) || []).length, 1)
      labels.push(Batch.formatTime(now).slice(11))
    }
    assert.deepStrictEqual(labels, ['09:56', '09:57', '09:58', '09:59', '10:00', '10:01', '10:02', '10:03', '10:04', '10:05', '10:06', '10:07', '10:08', '10:09', '10:10'])
    assert.strictEqual(sent.length, 16, '1 次 A 分整释放 + 15 次分钟聚合')
    assert.strictEqual(runtime.status().pending, 0)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(10, 10))
  } finally { cleanup(dir) }
})

checkAsync('⑫② 窗口内每分钟一条聚合：09:56 的 30 条在 09:56 边界发出（不再等到 10:10）；同一分钟绝不发第二条', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, timeEnabled: true, timeMinutes: 1, countEnabled: true, count: 5, hourlyEnabled: true, hourlyMinute: 0, hourlySecond: 0 } })
    runtime.enqueue([mkRaw(4101)], { baseUrl: BASE })
    NOW = T0955
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early')
    assert.strictEqual(sent.length, 1)
    // 09:56 边界：这一分钟攒的 30 条聚合成一条（间隔 1 分钟早到了、条数 30≥5、10:00 整点也快到了，都不参与）
    NOW = T(9, 56)
    runtime.enqueue(new Array(30).fill(null).map((_, i) => mkRaw(4200 + i)), { baseUrl: BASE })
    const minute = await runtime.maybeFlush()
    assert.strictEqual(minute.sent, true, '窗口内每分钟边界必须发一条聚合')
    assert.strictEqual(minute.reason, 'early-minute')
    assert.strictEqual(minute.count, 30)
    assert.strictEqual(minute.messages, 1)
    assert.strictEqual(sent.length, 2, '一分钟只发一条（不是 30 条单发）')
    assert.strictEqual((sent[1].html.match(/打开原文/g) || []).length, 30, '30 条必须都在同一条合集里')
    // 同一分钟内又来 2 条 + 再检查两次：本分钟已经发过，不得再发（同一分钟绝不发两条）
    NOW = T(9, 56, 30)
    runtime.enqueue([mkRaw(4301), mkRaw(4302)], { baseUrl: BASE })
    for (const now of [T(9, 56, 31), T(9, 56, 59)]) {
      NOW = now
      const r = await runtime.maybeFlush()
      assert.strictEqual(r.sent, false, `${Batch.formatTimeSec(now)} 同一分钟不得再发`)
      assert.strictEqual(r.reason, 'early-wait')
    }
    assert.strictEqual(sent.length, 2)
    assert.strictEqual(runtime.status().pending, 2)
    // 下一分钟到点：这 2 条聚合成新的一条
    NOW = T(9, 57)
    const next = await runtime.maybeFlush()
    assert.strictEqual(next.sent, true)
    assert.strictEqual(next.reason, 'early-minute')
    assert.strictEqual(next.count, 2)
    assert.strictEqual((sent[2].html.match(/打开原文/g) || []).length, 2)
    assert.strictEqual(runtime.status().pending, 0)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(9, 57))
  } finally { cleanup(dir) }
})

checkAsync('⑫③ 过 B 重新计时：窗口内发送失败留下的条目，B(10:10) 之后按 B + 间隔 10 分 = 10:20，不按入队时间 10:09', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    let fail = false
    const sent = []
    const sender = async (title, html) => { if (fail) throw new Error('502'); sent.push(html) }
    const { runtime } = mkRuntime(dir, { now: () => NOW, sender, config: { ...EARLY, timeEnabled: true, timeMinutes: 10, countEnabled: false } })
    runtime.enqueue([mkRaw(4301)], { baseUrl: BASE })
    NOW = T0955
    assert.strictEqual((await runtime.maybeFlush()).sent, true)
    // 10:08 这一段的聚合发送失败：条目保留，窗口内继续重试；过了 B 之后按 closeAt 重新计时。
    NOW = T(10, 8, 30)
    runtime.enqueue([mkRaw(4302)], { baseUrl: BASE })
    fail = true
    NOW = T(10, 9, 30)
    const failed = await runtime.maybeFlush()
    assert.strictEqual(failed.sent, false)
    assert.strictEqual(failed.reason, 'early-minute')
    assert.strictEqual(runtime.status().pending, 1, '失败不丢')
    assert.strictEqual(runtime.status().lastEarlySlotAt, T0955, '失败不标记这一分钟已发')
    NOW = T(10, 10, 30)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute', 'B 边界那一条仍要（重）试')
    // 10:11 收尾期结束：常规规则从 B(10:10) 起算，10:09:30 入队的条目也是 10:20 才到间隔
    NOW = T(10, 11, 10)
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
    const st = runtime.status()
    assert.strictEqual(st.nextSendAt, T1020)
    assert.strictEqual(st.nextReason, 'time')
    fail = false
    NOW = T1020
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'time')
    assert.strictEqual(fired.count, 1)
  } finally { cleanup(dir) }
})

checkAsync('⑫④ A=B 视为无窗口：不提前发、不压规则、不死锁、不重复发', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const off = { ...EARLY, earlyStartMinute: 30, earlyEndMinute: 30, timeEnabled: true, timeMinutes: 10, countEnabled: false }
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: off })
    runtime.enqueue([mkRaw(4401)], { baseUrl: BASE })
    NOW = T(9, 55)
    assert.strictEqual((await runtime.maybeFlush()).sent, false, 'A=B 时 09:55 什么也不做')
    assert.strictEqual(runtime.status().earlyWindow.enabled, false)
    assert.strictEqual(runtime.status().nextReason, 'time')
    NOW = T(10, 4)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true, '按普通间隔触发（09:54 + 10 分钟 = 10:04）')
    assert.strictEqual(fired.reason, 'time')
    assert.strictEqual(sent.length, 1, '只发一条，不重复')
    // 连续调用不会卡住/重复
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
    assert.strictEqual(sent.length, 1)
  } finally { cleanup(dir) }
})

checkAsync('⑫⑤ 静默优先：02:55 窗口到点也不发，07:00 补发一次并记到 07:00 这一分钟；此后每分钟照常聚合', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(1, 50)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, timeEnabled: true, timeMinutes: 60, countEnabled: true, count: 50 } })
    runtime.enqueue([mkRaw(4501), mkRaw(4502)], { baseUrl: BASE })
    for (const now of [T(2, 55), T(3, 0), T(4, 55), T(6, 59)]) {
      NOW = now
      const r = await runtime.maybeFlush()
      assert.strictEqual(r.sent, false, `${Batch.formatTime(now)} 静默期不得发送`)
      assert.strictEqual(r.reason, 'quiet')
    }
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(runtime.status().nextSendAt, T0700)
    NOW = T0700
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'quiet-end')
    assert.strictEqual(fired.count, 2)
    // 07:00 仍在 06:55–07:10 窗口里：这一次补发算「07:00 这一分钟已发」，同一分钟不再发第二条
    assert.strictEqual(runtime.status().lastEarlySlotAt, T0700)
    NOW = T(7, 0, 30)
    runtime.enqueue([mkRaw(4503)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait', '同一分钟不得因为补发后再发一次')
    // 下一分钟（07:01）到点：这 1 条作为 07:01 的分钟聚合发出
    NOW = T(7, 1)
    const minute = await runtime.maybeFlush()
    assert.strictEqual(minute.sent, true)
    assert.strictEqual(minute.reason, 'early-minute')
    assert.strictEqual(minute.count, 1)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(7, 1))
    assert.strictEqual(sent.length, 2)
  } finally { cleanup(dir) }
})

checkAsync('⑫ 窗口内发送失败：不标记已释放，同一窗口内下一次检查立刻重试', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    let fail = true
    const sent = []
    const sender = async (title, html) => { if (fail) throw new Error('502'); sent.push(html) }
    const { runtime } = mkRuntime(dir, { now: () => NOW, sender, config: { ...EARLY } })
    runtime.enqueue([mkRaw(4601), mkRaw(4602)], { baseUrl: BASE })
    NOW = T0955
    const failed = await runtime.maybeFlush()
    assert.strictEqual(failed.sent, false)
    assert.strictEqual(runtime.status().pending, 2)
    assert.strictEqual(runtime.status().lastEarlySlotAt, null, '失败不得标记这一分钟已发')
    NOW = T(9, 55, 30)
    assert.strictEqual(runtime.status().nextReason, 'early')
    fail = false
    const retry = await runtime.maybeFlush()
    assert.strictEqual(retry.sent, true, '窗口内必须立刻重试')
    assert.strictEqual(retry.reason, 'early')
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T0955)
  } finally { cleanup(dir) }
})

checkAsync('⑫ 窗口内整点不额外触发：10:00 边界只发一条分钟聚合（reason 不是 hourly），整点线顺延到 11:00', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, hourlyEnabled: true, hourlyMinute: 0, hourlySecond: 0 } })
    runtime.enqueue([mkRaw(4701)], { baseUrl: BASE })
    NOW = T0955
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early')
    // 09:59:30 入队，10:00 边界（整点 + 分钟聚合同时到）只发一条分钟聚合，不额外发整点
    NOW = T(9, 59, 30)
    runtime.enqueue([mkRaw(4702)], { baseUrl: BASE })
    NOW = T(10, 0)
    const atTen = await runtime.maybeFlush()
    assert.strictEqual(atTen.sent, true)
    assert.strictEqual(atTen.reason, 'early-minute', '整点触发在窗口内必须被压住')
    assert.strictEqual(atTen.count, 1)
    assert.strictEqual(sent.length, 2, '10:00 只发一条（整点不额外再来一条）')
    // 10:15（窗口已结束）又来了新条目：整点这条线排到 11:00；下一次开窗 10:55 更早，所以「下次预计」是 10:55
    NOW = T(10, 15)
    runtime.enqueue([mkRaw(4703)], { baseUrl: BASE })
    const cfg = runtime.effectiveConfig(runtime.readState().state).config
    assert.deepStrictEqual(Batch.nextDeadline({ state: runtime.readState().state, config: cfg, nowMs: NOW }), { at: T(11, 0), reason: 'hourly' })
    assert.strictEqual(runtime.status().nextSendAt, T(10, 55))
    assert.strictEqual(runtime.status().nextReason, 'early')
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
  } finally { cleanup(dir) }
})

checkAsync('⑫ 状态与人话：窗口触发行、当前分钟、下一分钟会不会发、下次预计原因', async () => {
  const dir = tmpDir()
  try {
    let NOW = T0955
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, timeEnabled: true, timeMinutes: 30 } })
    runtime.enqueue([mkRaw(4801)], { baseUrl: BASE })
    const st = runtime.status()
    assert.deepStrictEqual(
      { a: st.config.earlyStartMinute, b: st.config.earlyEndMinute, on: st.config.earlyEnabled, active: st.earlyWindow.active, why: st.nextReason },
      { a: 55, b: 10, on: true, active: true, why: 'early' }
    )
    const text = Batch.formatStatus(st)
    assert.ok(/每小时 55 分提前释放（55→10 分每 60 秒（1:00）一个发送点）/.test(text), text)
    assert.ok(/下次预计：.*（提前释放窗口开启）/.test(text), text)
    assert.ok(/窗口内每 60 秒（1:00）一发：现在 09:55:00（A 分整释放，第 1\/16 个发送点）/.test(text), text)
    assert.ok(/下一个发送点 09:56:00：不会发（空段，除非到点前有新增）/.test(text), text)

    // 09:55 发完、09:56:10 才入队 2 条：v3.554 起不在两格之间插播，统一等 09:57 这个点。
    NOW = T0955
    await runtime.maybeFlush()
    NOW = T(9, 56, 10)
    runtime.enqueue([mkRaw(4802), mkRaw(4803)], { baseUrl: BASE })
    const pendingText = Batch.formatStatus(runtime.status())
    assert.ok(/现在 09:56:00（第 2\/16 个发送点，09:56:00–09:57:00）/.test(pendingText), pendingText)
    assert.ok(/本段发送点已过，2 条留到 09:57:00 的下一个发送点（不插播）/.test(pendingText), pendingText)
    assert.ok(/下一个发送点 09:57:00：会发（已攒 2 条）/.test(pendingText), pendingText)
    assert.strictEqual((await runtime.maybeFlush()).sent, false, '段中到达的条目不得立刻发（不在网格上）')
    NOW = T(9, 57)
    const gridText = await runtime.maybeFlush()
    assert.strictEqual(gridText.sent, true, '下一个发送点照常发')
    assert.strictEqual(gridText.reason, 'early-minute')
    // 09:57 这一点处理完之后，仍在本段里的新条目留到下一段（下一段会发）
    NOW = T(9, 57, 20)
    runtime.enqueue([mkRaw(4804), mkRaw(4805), mkRaw(4806)], { baseUrl: BASE })
    const servedText = Batch.formatStatus(runtime.status())
    assert.ok(/本段已处理，另有 3 条留到下一段/.test(servedText), servedText)
    assert.ok(/下一个发送点 09:58:00：会发（已攒 3 条）/.test(servedText), servedText)
    assert.strictEqual(Batch.reasonText('early'), '提前释放窗口开启')
    assert.strictEqual(Batch.reasonText('early-minute'), '窗口内发送点聚合')
    assert.strictEqual(Batch.reasonText('early-wait'), '本段已聚合（等下一个发送点）')
    // B 收尾那一分钟：状态里明确写 B 分收尾，之后窗口结束
    NOW = T(10, 10, 30)
    const closingText = Batch.formatStatus(runtime.status())
    assert.ok(/现在 10:10:00（B 分收尾，第 16\/16 个发送点）/.test(closingText), closingText)
    assert.ok(/10:11:00 起恢复间隔\/条数\/整点规则/.test(closingText), closingText)
  } finally { cleanup(dir) }
})

checkAsync('⑫ 过 B 恢复条数：10:10 收尾这一分钟仍压住三条规则，10:11 起按条数发', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, countEnabled: true, count: 5 } })
    runtime.enqueue([mkRaw(7501)], { baseUrl: BASE })
    NOW = T(9, 55)
    await runtime.maybeFlush()
    NOW = T(10, 9, 55)
    runtime.enqueue([mkRaw(7502)], { baseUrl: BASE })
    NOW = T(10, 10, 5)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute', 'B 收尾聚合照发')
    NOW = T(10, 10, 20)
    runtime.enqueue([7503, 7504, 7505, 7506, 7507].map((id) => mkRaw(id)), { baseUrl: BASE })
    const blocked = await runtime.maybeFlush()
    assert.strictEqual(blocked.sent, false, 'B 这一分钟发完后，下一分钟才恢复规则')
    assert.strictEqual(blocked.reason, 'early-wait')
    assert.strictEqual(runtime.status().nextSendAt, T(10, 11))
    assert.strictEqual(runtime.status().nextReason, 'count')
    NOW = T(10, 11)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true, '10:11 恢复：条数已满足立刻发')
    assert.strictEqual(fired.reason, 'count')
    assert.strictEqual(fired.count, 5)
  } finally { cleanup(dir) }
})

checkAsync('⑫ A=59/B=0（1 分钟窗口）：09:59 开窗、10:00 收尾各一条，收尾后回常规规则', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 58)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, earlyStartMinute: 59, earlyEndMinute: 0 } })
    runtime.enqueue([mkRaw(4901)], { baseUrl: BASE })
    NOW = T(9, 59)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early')
    NOW = T(9, 59, 30)
    runtime.enqueue([mkRaw(4902)], { baseUrl: BASE })
    NOW = T(10, 0)
    const tail = await runtime.maybeFlush()
    assert.strictEqual(tail.sent, true)
    assert.strictEqual(tail.reason, 'early-minute', '1 分钟窗口的 B 边界也要发一条聚合')
    assert.strictEqual(tail.count, 1)
    assert.strictEqual(sent.length, 2)
    NOW = T(10, 0, 30)
    runtime.enqueue([mkRaw(4903)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).sent, false, '收尾后不再有窗口聚合')
    assert.strictEqual(runtime.status().nextSendAt, T(10, 59), '下一次开窗是下一小时 59 分')
    assert.strictEqual(runtime.status().pending, 1)
  } finally { cleanup(dir) }
})

checkAsync('⑫ 跨午夜：23:55 开窗 → 23:56…00:00 每分钟一条 → 00:10 收尾，00:11 回常规规则', async () => {
  const dir = tmpDir()
  try {
    const TD = (day, h, m = 0, s = 0) => Date.UTC(2026, 11, day, h - 8, m, s)
    let NOW = TD(7, 23, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY } })
    runtime.enqueue([mkRaw(5001)], { baseUrl: BASE })
    NOW = TD(7, 23, 55)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early')
    NOW = TD(7, 23, 56)
    runtime.enqueue([mkRaw(5002)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute')
    NOW = TD(7, 23, 59, 30)
    runtime.enqueue([mkRaw(5003)], { baseUrl: BASE })
    NOW = TD(8, 0, 0)
    const atMidnight = await runtime.maybeFlush()
    assert.strictEqual(atMidnight.reason, 'early-minute')
    assert.strictEqual(atMidnight.count, 1)
    NOW = TD(8, 0, 9, 30)
    runtime.enqueue([mkRaw(5004)], { baseUrl: BASE })
    NOW = TD(8, 0, 10, 10)
    const closing = await runtime.maybeFlush()
    assert.strictEqual(closing.reason, 'early-minute', '跨午夜后 B 收尾仍按 00:10 这一分钟发')
    assert.strictEqual(closing.count, 1)
    assert.strictEqual(sent.length, 4)
    NOW = TD(8, 0, 11)
    runtime.enqueue([mkRaw(5005)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
    assert.strictEqual(runtime.status().nextSendAt, TD(8, 0, 55), '00:11 之后等下一小时 55 分开窗')
    assert.strictEqual(runtime.status().pending, 1)
  } finally { cleanup(dir) }
})

checkAsync('⑫ 跨月：12-31 23:55 开窗，01-01 00:10 收尾聚合照发', async () => {
  const dir = tmpDir()
  try {
    const TJ = (h, m = 0, s = 0) => Date.UTC(2027, 0, 1, h - 8, m, s)
    const TNYE = (h, m = 0, s = 0) => Date.UTC(2026, 11, 31, h - 8, m, s)
    let NOW = TNYE(23, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY } })
    runtime.enqueue([mkRaw(5101)], { baseUrl: BASE })
    NOW = TNYE(23, 55)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early')
    NOW = TNYE(23, 56)
    runtime.enqueue([mkRaw(5102)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute')
    NOW = TJ(0, 9, 30)
    runtime.enqueue([mkRaw(5103)], { baseUrl: BASE })
    NOW = TJ(0, 10, 10)
    const closing = await runtime.maybeFlush()
    assert.strictEqual(closing.reason, 'early-minute')
    assert.strictEqual(closing.count, 1)
    assert.ok(/^2027-01-01 00:10/.test(Batch.formatTime(runtime.status().lastSentAt)), '跨月后日期必须正确')
    assert.strictEqual(sent.length, 3)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('⑫ 空分钟跳过 + Σ 守恒（149 条跨 9 个分钟边界，每条恰好一次）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const sent = []
    const ids = []
    // 用手工 sender 记录每条消息：便于按「打开原文」计数与 Σ 对账。
    const rt = Batch.createRuntime({ dir, env: {}, now: () => NOW, log: () => {}, send: async (title, html) => { sent.push(html) } })
    rt.writeConfig({ ...EARLY, timeEnabled: true, timeMinutes: 10, countEnabled: false })
    const add = (list) => { for (const id of list) ids.push(id); assert.strictEqual(rt.enqueue(list.map((id) => mkRaw(id)), { baseUrl: BASE }).ok, true) }
    const flush = async () => rt.maybeFlush()
    add([6001, 6002, 6003])
    NOW = T(9, 55); assert.strictEqual((await flush()).reason, 'early')
    NOW = T(9, 56); add(Array.from({ length: 120 }, (_, i) => 6100 + i)); const big = await flush()
    assert.strictEqual(big.sent, true); assert.strictEqual(big.count, 120, '100+ 条一分钟内必须整批聚合（可拆多条消息，但不丢）')
    NOW = T(9, 57); assert.strictEqual((await flush()).reason, 'empty', '空分钟不发')
    NOW = T(9, 58); add([6301, 6302, 6303, 6304, 6305]); await flush()
    NOW = T(9, 59); add([6401, 6402, 6403, 6404, 6405, 6406, 6407]); await flush()
    NOW = T(10, 0); add([6501, 6502]); await flush()
    for (let m = 1; m <= 8; m++) { NOW = T(10, m); assert.strictEqual((await flush()).reason, 'empty') }
    NOW = T(10, 9, 30); add([6601, 6602, 6603, 6604]); await flush()
    NOW = T(10, 10); add([6701, 6702, 6703, 6704, 6705, 6706]); const closing = await flush()
    assert.strictEqual(closing.reason, 'early-minute')
    NOW = T(10, 10, 30); add([6801, 6802]); assert.strictEqual((await flush()).sent, false, '收尾已发后不再发')
    NOW = T(10, 20, 30); const resumed = await flush()
    assert.strictEqual(resumed.reason, 'time')
    assert.strictEqual(rt.status().pending, 0)
    // Σ：渲染进消息的条目数之和 === 入队条数，且每个 id 恰好出现一次（不重不漏）。
    const rendered = sent.reduce((sum, html) => sum + (html.match(/打开原文/g) || []).length, 0)
    assert.strictEqual(rendered, ids.length, `Σ 渲染条目必须守恒：${rendered} vs ${ids.length}`)
    const all = sent.join('\n')
    for (const id of ids) {
      // digest 卡片里 URL 出现两次（标题链接 + 「打开原文」），出现两次 = 恰好渲染了一次条目。
      const hits = all.split(`/kuan/${id}.html`).length - 1
      assert.strictEqual(hits, 2, `条目 ${id} 必须恰好渲染一次（URL 应出现 2 次，实际 ${hits}）`)
    }
    assert.strictEqual(new Set(ids).size, ids.length)
  } finally { cleanup(dir) }
})

check('⑫ CLI --set 支持 A/B；非法值退出 2 且配置不变（写盘拒绝）', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { config: { enabled: true, timeEnabled: true, timeMinutes: 5, countEnabled: false } })
    const parsed = Batch.parseSetArgs('earlyStartMinute=55,earlyEndMinute=10')
    assert.deepStrictEqual(parsed, { patch: { earlyStartMinute: '55', earlyEndMinute: '10' }, errors: [] })
    assert.strictEqual(runtime.writeConfig(parsed.patch).ok, true)
    assert.strictEqual(runtime.status().config.earlyStartMinute, 55)
    for (const bad of ['earlyStartMinute=60', 'earlyEndMinute=60', 'earlyStartMinute=-1', 'earlyEndMinute=1.5', 'earlyStartMinute=5/10']) {
      const read = Batch.parseSetArgs(bad)
      const write = runtime.writeConfig(read.patch || {})
      assert.strictEqual(write.ok, false, bad)
      assert.ok(/0–59/.test(write.errors.join('')), `${bad} → ${write.errors.join('')}`)
    }
    assert.strictEqual(runtime.status().config.earlyEndMinute, 10)
    // v3.553：步长（秒）也走 --set；150 这类非整分值必须接受。
    assert.deepStrictEqual(Batch.parseSetArgs('earlyStepSeconds=150'), { patch: { earlyStepSeconds: '150' }, errors: [] })
    assert.strictEqual(runtime.writeConfig({ earlyStepSeconds: '150' }).ok, true)
    assert.strictEqual(runtime.status().config.earlyStepSeconds, 150)
    for (const bad of ['earlyStepSeconds=0', 'earlyStepSeconds=29', 'earlyStepSeconds=601', 'earlyStepSeconds=1.5', 'earlyStepSeconds=5/10']) {
      const read = Batch.parseSetArgs(bad)
      const write = runtime.writeConfig(read.patch || {})
      assert.strictEqual(write.ok, false, bad)
      assert.ok(/30–600/.test(write.errors.join('')), `${bad} → ${write.errors.join('')}`)
    }
    assert.strictEqual(runtime.status().config.earlyStepSeconds, 150, '非法写入不得改动配置')
  } finally { cleanup(dir) }
})

// ---------------- ⑬ 提前释放步长（earlyStepSeconds，v3.553） ----------------
// 规格：发送点 = A 分整 + k×N 秒（N 默认 120、范围 30–600），直到不超过 B 分；
// 每个点把「这一段内攒的」聚合成一条（空段不发、同点不双发）；窗口内压住三条规则，过 B 恢复。
const EARLY2 = { ...EARLY, earlyStepSeconds: 120 }

check('⑬ 步长：默认 120 秒、范围 30–600；30/60/120/150/600 合法，0/29/601/1.5/-1/「5/10」非法且写明 30–600', () => {
  assert.strictEqual(Batch.DEFAULTS.earlyStepSeconds, 120)
  assert.deepStrictEqual({ ...Batch.LIMITS.earlyStepSeconds }, { min: 30, max: 600 })
  for (const value of [30, 60, 120, 150, 600, '120', '150', '30']) {
    const read = Batch.parseIntValue(value, 'earlyStepSeconds', Batch.LIMITS.earlyStepSeconds)
    assert.ok(read.ok, `${JSON.stringify(value)} 应合法：${read.error}`)
    assert.strictEqual(read.value, Number(value))
  }
  for (const value of [0, 29, 601, 1.5, -1, '5/10', '2/3', '1e3', ' 120', '120 ', '', null, true, {}]) {
    const read = Batch.parseIntValue(value, 'earlyStepSeconds', Batch.LIMITS.earlyStepSeconds)
    assert.ok(!read.ok, `${JSON.stringify(value)} 应非法`)
    assert.ok(/30–600/.test(read.error), `错误应写明 30–600，实际：${read.error}`)
  }
  // 不写 = 默认 120 秒；非法值整份拒绝，且错误里点名 earlyStepSeconds。
  const base = { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 55, earlyEndMinute: 10 }
  const dflt = Batch.validateConfig(base)
  assert.strictEqual(dflt.ok, true, JSON.stringify(dflt.errors))
  assert.strictEqual(dflt.config.earlyStepSeconds, 120)
  assert.strictEqual(dflt.config.tickIntervalMs, 100)
  const bad = Batch.validateConfig({ ...base, earlyStepSeconds: 601 })
  assert.strictEqual(bad.ok, false)
  assert.ok(bad.errors.some((e) => /earlyStepSeconds/.test(e) && /30–600/.test(e)), JSON.stringify(bad.errors))
  assert.ok(/earlyStepSeconds/.test(Batch.validateConfig({ enabled: true, timeEnable: true }).errors.join('')), '未知项提示要列出 earlyStepSeconds')
})

check('⑬ 发送点网格：N=120 ⇒ 55/57/59/01/03/05/07/09；N=150 跨小时到 00/02:30/…/10；N=130 到 08:00；N=600 只有 55/05；N=30 每 30 秒', () => {
  const w = (step, h = 9, m = 55, s = 0) => Batch.earlyWindowInfo(T(h, m, s), 55, 10, step)

  // N=120（默认）：窗口 900 秒 / 120 = 7 个间隔 ⇒ 8 个网格点（最后一个 09:00+840s = 10:09），
  // 再加「窗口结束点 B(10:10)」收尾 ⇒ 9 个发送点。
  const n120 = w(120)
  assert.strictEqual(n120.stepSeconds, 120)
  assert.strictEqual(n120.slotCount, 8)
  assert.strictEqual(n120.pointCount, 9)
  assert.strictEqual(n120.slotAt, T(9, 55))
  assert.strictEqual(n120.slotEnd, T(9, 57))
  assert.strictEqual(n120.nextSlotAt, T(9, 57))
  assert.strictEqual(w(120, 9, 56, 59).slotAt, T(9, 55), '57:00 之前仍属 55:00 那一段')
  assert.strictEqual(w(120, 9, 57).slotAt, T(9, 57))
  assert.strictEqual(w(120, 9, 58).slotAt, T(9, 57))
  assert.strictEqual(w(120, 9, 59).slotAt, T(9, 59))
  assert.strictEqual(w(120, 10, 0, 30).slotAt, T(9, 59), '10:00:30 落在 59:00–01:00 这一段')
  assert.strictEqual(w(120, 10, 1).slotAt, T(10, 1))
  assert.strictEqual(w(120, 10, 9, 59).slotIndex, 7)
  assert.strictEqual(w(120, 10, 9, 59).nextSlotAt, T(10, 10), '最后一个网格点之后的下一点是窗口结束点 B')
  const closing120 = w(120, 10, 10)
  assert.strictEqual(closing120.closing, true, 'B 不在网格上也要补一个收尾发送点')
  assert.strictEqual(closing120.slotAt, T(10, 10))
  assert.strictEqual(closing120.slotIndex, 8)
  assert.strictEqual(w(120, 10, 11).closing, false, '收尾期 60s 过后恢复常规规则')

  // N=150（2:30）：55:00 + 300s = 10:00:00（跨小时按实际算），最后一个点正好是 B。
  const n150 = w(150)
  assert.strictEqual(n150.pointCount, 7)
  assert.strictEqual(n150.slotCount, 6)
  assert.strictEqual(w(150, 9, 57, 30).slotAt, T(9, 57, 30))
  assert.strictEqual(w(150, 9, 57, 29).slotAt, T(9, 55))
  assert.strictEqual(w(150, 9, 59, 59).slotAt, T(9, 57, 30))
  assert.strictEqual(w(150, 10, 0).slotAt, T(10, 0), '55:00 + 300 秒 = 10:00:00（跨小时）')
  assert.strictEqual(w(150, 10, 2, 30).slotAt, T(10, 2, 30))
  assert.strictEqual(w(150, 10, 7, 30).slotAt, T(10, 7, 30))
  const closing150 = w(150, 10, 10, 30)
  assert.strictEqual(closing150.closing, true, 'B 正好在网格上 ⇒ 保留 60s 收尾期')
  assert.strictEqual(closing150.slotAt, T(10, 10))
  assert.strictEqual(closing150.slotIndex, 6)

  // N=130（2:10）：非整分步长，最后一个网格点 10:08，窗口结束点 10:10 收尾。
  assert.strictEqual(w(130).pointCount, 8)
  assert.strictEqual(w(130, 9, 57, 10).slotAt, T(9, 57, 10))
  assert.strictEqual(w(130, 9, 57, 9).slotAt, T(9, 55))
  assert.strictEqual(w(130, 9, 59, 20).slotAt, T(9, 59, 20))
  assert.strictEqual(w(130, 10, 1, 30).slotAt, T(10, 1, 30))
  assert.strictEqual(w(130, 10, 8).slotAt, T(10, 8))
  assert.strictEqual(w(130, 10, 8).nextSlotAt, T(10, 10), '10:08 + 2:10 越过 B ⇒ 下一点直接是 B')
  assert.strictEqual(w(130, 10, 9, 30).slotAt, T(10, 8), '最后一段延续到 B（不丢条目）')
  assert.strictEqual(w(130, 10, 10).closing, true)
  assert.strictEqual(w(130, 10, 10).slotAt, T(10, 10))

  // N=600（10 分钟）：网格点 55:00 与 10:05:00，再加结束点 10:10。
  const n600 = w(600)
  assert.strictEqual(n600.pointCount, 3)
  assert.strictEqual(n600.slotAt, T(9, 55))
  assert.strictEqual(n600.nextSlotAt, T(10, 5))
  assert.strictEqual(w(600, 10, 5).slotIndex, 1)
  assert.strictEqual(w(600, 10, 6).slotAt, T(10, 5))
  assert.strictEqual(w(600, 10, 6).nextSlotAt, T(10, 10))

  // N=30：30 秒一点，15 分钟窗口共 31 个点，最后一个正好 B。
  const n30 = w(30)
  assert.strictEqual(n30.pointCount, 31)
  assert.strictEqual(w(30, 9, 55, 30).slotAt, T(9, 55, 30))
  assert.strictEqual(w(30, 10, 9, 30).slotAt, T(10, 9, 30))
  assert.strictEqual(w(30, 10, 9, 30).nextSlotAt, T(10, 10))

  // 窗口比步长还短：A=59/B=0（1 分钟）N=120 ⇒ 开窗点 + 结束点 B(10:00)。
  const tiny = Batch.earlyWindowInfo(T(9, 59), 59, 0, 120)
  assert.strictEqual(tiny.pointCount, 2)
  assert.strictEqual(tiny.slotCount, 1)
  assert.strictEqual(tiny.nextSlotAt, T(10, 0))
})

checkAsync('⑬ N=120（默认）：55 首条 + 57/59/01/03/05/07/09 各一条；空段跳过、同点不双发', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2 } })
    runtime.enqueue([mkRaw(8101)], { baseUrl: BASE })
    NOW = T(9, 55)
    const open = await runtime.maybeFlush()
    assert.strictEqual(open.reason, 'early')
    assert.strictEqual(open.count, 1)
    const labels = []
    // 56:00 入队：本段（55:00–57:00）还没到点，不发。
    NOW = T(9, 56)
    runtime.enqueue([mkRaw(8102)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait')
    NOW = T(9, 57)
    const first = await runtime.maybeFlush()
    assert.strictEqual(first.reason, 'early-minute')
    assert.strictEqual(first.count, 1, '只发这一段攒的 1 条')
    labels.push('09:57')
    // 同一点再来一次（还有新条目）：绝不能再发一条。
    NOW = T(9, 57, 30)
    runtime.enqueue([mkRaw(8103)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait')
    assert.strictEqual(sent.length, 2)
    NOW = T(9, 59)
    assert.strictEqual((await runtime.maybeFlush()).count, 1)
    labels.push('09:59')
    // 10:00 这一段没有任何条目：10:01 的检查不发（空段跳过）。
    NOW = T(10, 0, 30)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'empty')
    for (const [h, m, id] of [[10, 1, 8104], [10, 3, 8105], [10, 5, 8106], [10, 7, 8107], [10, 9, 8108]]) {
      NOW = T(h, m)
      runtime.enqueue([mkRaw(id)], { baseUrl: BASE })
      const r = await runtime.maybeFlush()
      assert.strictEqual(r.sent, true, `${h}:${m} 必须发`)
      assert.strictEqual(r.reason, 'early-minute')
      assert.strictEqual(r.count, 1)
      labels.push(`10:${String(m).padStart(2, '0')}`)
    }
    assert.deepStrictEqual(labels, ['09:57', '09:59', '10:01', '10:03', '10:05', '10:07', '10:09'])
    assert.strictEqual(sent.length, 8, '1 次开窗 + 7 个网格发送点')
    // 10:09 之后、窗口结束前入队的条目：B(10:10) 再来收尾发一次（不再漏到 10:30）。
    NOW = T(10, 9, 50)
    runtime.enqueue([mkRaw(8109)], { baseUrl: BASE })
    NOW = T(10, 10)
    const closing = await runtime.maybeFlush()
    assert.strictEqual(closing.sent, true, 'B(10:10) 是收尾发送点')
    assert.strictEqual(closing.reason, 'early-minute')
    assert.strictEqual(closing.count, 1)
    assert.strictEqual(sent.length, 9, '1 次开窗 + 7 个网格点 + B 收尾')
    assert.strictEqual(runtime.status().pending, 0)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(10, 10))
  } finally { cleanup(dir) }
})

checkAsync('⑬ N=150（2:30）跨小时：55:00 → 57:30 → 10:00:00 → 02:30 → … → 10:10 收尾，不错点', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, earlyStepSeconds: 150 } })
    runtime.enqueue([mkRaw(8201)], { baseUrl: BASE })
    NOW = T(9, 55)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early')

    NOW = T(9, 56)
    runtime.enqueue([mkRaw(8202)], { baseUrl: BASE })
    NOW = T(9, 57, 29)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait', '57:30 之前不得提前发')
    const st = runtime.status()
    assert.strictEqual(st.nextSendAt, T(9, 57, 30))
    assert.strictEqual(st.nextReason, 'early-minute')
    NOW = T(9, 57, 30)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute')
    assert.strictEqual(sent[sent.length - 1].html.includes('/kuan/8202.html'), true)

    // 下一段跨小时：55:00 + 300 秒 = 10:00:00（不是 00:00 之外的错点）
    NOW = T(9, 58)
    runtime.enqueue([mkRaw(8203)], { baseUrl: BASE })
    NOW = T(9, 59, 59)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait')
    NOW = T(10, 0)
    const cross = await runtime.maybeFlush()
    assert.strictEqual(cross.reason, 'early-minute')
    assert.strictEqual(cross.count, 1)

    // 之后的发送点：02:30 / 05:00 / 07:30 / 10:00（10:00 正好是 B，收尾期照发）。
    for (const [enqueueAt, at, id] of [
      [T(10, 1), T(10, 2, 30), 8204],
      [T(10, 3), T(10, 5), 8205],
      [T(10, 6), T(10, 7, 30), 8206],
      [T(10, 8), T(10, 10), 8207]
    ]) {
      NOW = enqueueAt
      runtime.enqueue([mkRaw(id)], { baseUrl: BASE })
      NOW = at - 1000
      assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait', `${Batch.formatTimeSec(at - 1000)} 不得提前发`)
      NOW = at
      const point = await runtime.maybeFlush()
      assert.strictEqual(point.sent, true, `${Batch.formatTimeSec(at)} 必须发`)
      assert.strictEqual(point.reason, 'early-minute')
      assert.notStrictEqual((await runtime.maybeFlush()).sent, true, '同一时刻再查：同点不双发')
    }
    assert.strictEqual(sent.length, 7, '开窗 + 57:30/00/02:30/05/07:30/10 共 7 条')
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(10, 10))
  } finally { cleanup(dir) }
})

checkAsync('⑬ N=130（2:10）：57:10/59:20/01:30/03:40/05:50/08:00 逐点发，10:08 之后不再有点', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, earlyStepSeconds: 130 } })
    runtime.enqueue([mkRaw(8301)], { baseUrl: BASE })
    NOW = T(9, 55)
    await runtime.maybeFlush()
    const checks = [
      [T(9, 56), T(9, 57, 9), T(9, 57, 10), 8302],
      [T(9, 58), T(9, 59, 19), T(9, 59, 20), 8303],
      [T(10, 0), T(10, 1, 29), T(10, 1, 30), 8304],
      [T(10, 2), T(10, 3, 39), T(10, 3, 40), 8305],
      [T(10, 4), T(10, 5, 49), T(10, 5, 50), 8306],
      [T(10, 7), T(10, 7, 59), T(10, 8, 0), 8307]
    ]
    for (const [enqueueAt, before, at, id] of checks) {
      NOW = enqueueAt
      runtime.enqueue([mkRaw(id)], { baseUrl: BASE })
      NOW = before
      assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait', `${Batch.formatTimeSec(before)} 不得提前发`)
      NOW = at
      const r = await runtime.maybeFlush()
      assert.strictEqual(r.sent, true, `${Batch.formatTimeSec(at)} 必须发`)
      assert.strictEqual(r.reason, 'early-minute')
    }
    assert.strictEqual(sent.length, 7)
    // 10:08 之后最后一段：10:09 入队等 B(10:10) 收尾发，不拖到下一个整点。
    NOW = T(10, 9)
    runtime.enqueue([mkRaw(8308)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait')
    NOW = T(10, 10)
    const tail = await runtime.maybeFlush()
    assert.strictEqual(tail.sent, true, 'B(10:10) 必须发最后一段')
    assert.strictEqual(tail.reason, 'early-minute')
    assert.strictEqual(tail.count, 1)
    assert.strictEqual(sent.length, 8)
    const st = runtime.status()
    assert.strictEqual(st.pending, 0)
    assert.strictEqual(st.lastEarlySlotAt, T(10, 10))
  } finally { cleanup(dir) }
})

checkAsync('⑬ N=600（10 分钟）与 N=30（30 秒）：长步长只发两个点、短步长每 30 秒一点', async () => {
  const dir = tmpDir()
  const dir2 = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, earlyStepSeconds: 600 } })
    runtime.enqueue([mkRaw(8401)], { baseUrl: BASE })
    NOW = T(9, 55)
    await runtime.maybeFlush()
    NOW = T(10, 0)
    runtime.enqueue([mkRaw(8402)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait', 'N=600 时 10:00 不是发送点')
    assert.strictEqual(runtime.status().nextSendAt, T(10, 5))
    NOW = T(10, 5)
    const long = await runtime.maybeFlush()
    assert.strictEqual(long.sent, true)
    assert.strictEqual(long.count, 1)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(10, 5))

    let NOW2 = T(9, 54)
    const { runtime: short, sent: sentShort } = mkRuntime(dir2, { now: () => NOW2, config: { ...EARLY2, earlyStepSeconds: 30 } })
    short.enqueue([mkRaw(8501)], { baseUrl: BASE })
    NOW2 = T(9, 55)
    await short.maybeFlush()
    NOW2 = T(9, 55)
    short.enqueue([mkRaw(8502)], { baseUrl: BASE })
    NOW2 = T(9, 55, 29)
    assert.strictEqual((await short.maybeFlush()).reason, 'early-wait')
    NOW2 = T(9, 55, 30)
    assert.strictEqual((await short.maybeFlush()).reason, 'early-minute')
    assert.strictEqual(sentShort.length, 2)
    assert.strictEqual(short.status().lastEarlySlotAt, T(9, 55, 30))
  } finally { cleanup(dir); cleanup(dir2) }
})

checkAsync('⑬ Σ 守恒：210 条跨 5 个发送点（N=150），每条恰好渲染一次、不丢不重', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const sent = []
    const ids = []
    const rt = Batch.createRuntime({ dir, env: {}, now: () => NOW, log: () => {}, send: async (title, html) => { sent.push(html) } })
    rt.writeConfig({ ...EARLY2, earlyStepSeconds: 150, timeEnabled: true, timeMinutes: 10, countEnabled: false })
    const add = (list) => { for (const id of list) ids.push(id); assert.strictEqual(rt.enqueue(list.map((id) => mkRaw(id)), { baseUrl: BASE }).ok, true) }
    add([9001, 9002, 9003])
    NOW = T(9, 55); assert.strictEqual((await rt.maybeFlush()).reason, 'early')
    NOW = T(9, 56); add(Array.from({ length: 40 }, (_, i) => 9100 + i))
    NOW = T(9, 57, 30); assert.strictEqual((await rt.maybeFlush()).count, 40)
    NOW = T(9, 58); add(Array.from({ length: 50 }, (_, i) => 9200 + i))
    NOW = T(10, 0); assert.strictEqual((await rt.maybeFlush()).count, 50)
    NOW = T(10, 1); add(Array.from({ length: 60 }, (_, i) => 9300 + i))
    NOW = T(10, 2, 30); assert.strictEqual((await rt.maybeFlush()).count, 60)
    NOW = T(10, 3); add(Array.from({ length: 57 }, (_, i) => 9400 + i))
    NOW = T(10, 5); assert.strictEqual((await rt.maybeFlush()).count, 57)
    assert.strictEqual(rt.status().pending, 0)
    const rendered = sent.reduce((sum, html) => sum + (html.match(/打开原文/g) || []).length, 0)
    assert.strictEqual(rendered, ids.length, `Σ 渲染条目必须守恒：${rendered} vs ${ids.length}`)
    const all = sent.join('\n')
    for (const id of ids) {
      const hits = all.split(`/kuan/${id}.html`).length - 1
      assert.strictEqual(hits, 2, `条目 ${id} 必须恰好渲染一次（URL 应出现 2 次，实际 ${hits}）`)
    }
    assert.strictEqual(new Set(ids).size, ids.length)
  } finally { cleanup(dir) }
})

checkAsync('⑬ 静默叠加（N=120）：02:55 窗口不发，07:00 补发并记到 06:59 这一段，07:01 起照常', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(1, 50)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, timeEnabled: true, timeMinutes: 60, countEnabled: true, count: 50 } })
    runtime.enqueue([mkRaw(8601), mkRaw(8602)], { baseUrl: BASE })
    for (const now of [T(2, 55), T(3, 0), T(4, 55), T(6, 59)]) {
      NOW = now
      const r = await runtime.maybeFlush()
      assert.strictEqual(r.sent, false)
      assert.strictEqual(r.reason, 'quiet')
    }
    NOW = T(7, 0)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.reason, 'quiet-end')
    assert.strictEqual(fired.count, 2)
    // 07:00 落在 06:55 + 300 秒 = 06:59 那一段（N=120），记这一段已发。
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(6, 59))
    NOW = T(7, 0, 30)
    runtime.enqueue([mkRaw(8603)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait', '同一段不得因补发后再发一次')
    NOW = T(7, 1)
    const next = await runtime.maybeFlush()
    assert.strictEqual(next.sent, true)
    assert.strictEqual(next.reason, 'early-minute')
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(7, 1))
    assert.strictEqual(sent.length, 2)
  } finally { cleanup(dir) }
})

checkAsync('⑬ 窗口结束点 B 收尾（N=120，B 不在网格）：10:09:50 入队在 B(10:10) 就发，不等 10:30 整点', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, timeEnabled: true, timeMinutes: 30, hourlyEnabled: true, hourlyMinute: 30, hourlySecond: 0, countEnabled: true, count: 30 } })
    runtime.enqueue([mkRaw(8701)], { baseUrl: BASE })
    NOW = T(9, 55)
    await runtime.maybeFlush()
    // 10:09 这个网格点先发掉，保证接下来的条目落在「最后一段」里。
    NOW = T(10, 8, 50)
    runtime.enqueue([mkRaw(8702)], { baseUrl: BASE })
    NOW = T(10, 9)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute')
    NOW = T(10, 9, 50)
    runtime.enqueue([8703, 8704, 8705, 8706, 8707].map((id) => mkRaw(id)), { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait', 'B 之前的最后一段不发')
    const st = runtime.status()
    assert.strictEqual(st.nextSendAt, T(10, 10), '下一发送点就是 B(10:10)')
    assert.strictEqual(st.nextReason, 'early-minute')
    NOW = T(10, 10)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true, 'B(10:10) 必须收尾发')
    assert.strictEqual(fired.reason, 'early-minute')
    assert.strictEqual(fired.count, 5)
    assert.strictEqual(runtime.status().pending, 0)
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(10, 10))
    // 收尾期过后恢复常规规则：10:11 入队的条目按 10:30 整点/整点定时走，不再被窗口压住到未知时间。
    NOW = T(10, 11)
    runtime.enqueue([mkRaw(8708)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).sent, false)
    assert.strictEqual(runtime.status().nextSendAt, T(10, 30))
  } finally { cleanup(dir) }
})

checkAsync('⑬ 精度：到点后下一次检查就发（55:00:04 发），未到点不发；57:00:02 补发 57 点', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54, 59)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2 } })
    runtime.enqueue([mkRaw(8801)], { baseUrl: BASE })
    NOW = T(9, 55, 4)
    const late = await runtime.maybeFlush()
    assert.strictEqual(late.reason, 'early', '5 秒轮询偏差内仍按 55:00 这一点发')
    NOW = T(9, 56, 59, 900)
    runtime.enqueue([mkRaw(8802)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-wait')
    NOW = T(9, 57, 2)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute')
  } finally { cleanup(dir) }
})

// ---------------- ⑭ 100ms 快轮询（tickIntervalMs，v3.553） ----------------
check('⑭ tickIntervalMs：默认 100、范围 100–5000；99/5001/1.5/0 非法且写明 100–5000', () => {
  assert.strictEqual(Batch.DEFAULTS.tickIntervalMs, 100)
  assert.deepStrictEqual({ ...Batch.LIMITS.tickIntervalMs }, { min: 100, max: 5000 })
  for (const value of [100, 500, 5000, '100', '5000']) {
    const read = Batch.parseIntValue(value, 'tickIntervalMs', Batch.LIMITS.tickIntervalMs)
    assert.ok(read.ok, `${JSON.stringify(value)} 应合法：${read.error}`)
    assert.strictEqual(read.value, Number(value))
  }
  for (const value of [0, 99, 5001, 1.5, -100, '5/10', '', null]) {
    const read = Batch.parseIntValue(value, 'tickIntervalMs', Batch.LIMITS.tickIntervalMs)
    assert.ok(!read.ok, `${JSON.stringify(value)} 应非法`)
    assert.ok(/100–5000/.test(read.error), `错误应写明 100–5000，实际：${read.error}`)
  }
  const bad = Batch.validateConfig({ ...EARLY2, tickIntervalMs: 5001 })
  assert.strictEqual(bad.ok, false)
  assert.ok(bad.errors.some((e) => /tickIntervalMs/.test(e) && /100–5000/.test(e)), JSON.stringify(bad.errors))
})

checkAsync('⑭ 快轮询不读盘：未到点的 tick 每轮 0 次 fs 读（readFile/stat/open 全部计数）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 55)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, timeEnabled: true, timeMinutes: 120, countEnabled: false } })
    runtime.enqueue([mkRaw(8901)], { baseUrl: BASE })
    await runtime.maybeFlush() // 55 点先发掉（镜像随之同步）
    NOW = T(9, 56)
    runtime.enqueue([mkRaw(8902)], { baseUrl: BASE }) // 新条目落在 55–57 这一段，未到点
    const originals = { readFileSync: fs.readFileSync, statSync: fs.statSync, openSync: fs.openSync, readdirSync: fs.readdirSync }
    let reads = 0
    const boom = () => { reads += 1; throw new Error('快轮询未到点不得读盘') }
    fs.readFileSync = boom
    fs.statSync = boom
    fs.openSync = boom
    fs.readdirSync = boom
    try {
      for (let i = 0; i < 200; i++) {
        NOW = T(9, 56) + i * 100
        const r = await runtime.tickOnce()
        assert.strictEqual(r.due, false, `${Batch.formatTimeSec(NOW)} 未到点不得判 due`)
      }
    } finally {
      fs.readFileSync = originals.readFileSync
      fs.statSync = originals.statSync
      fs.openSync = originals.openSync
      fs.readdirSync = originals.readdirSync
    }
    assert.strictEqual(reads, 0, `200 轮未到点的 tick 必须 0 次 fs 读，实际 ${reads}`)
    // 到点后照常发：一次 tick 只发一条，发完镜像同步（下一 tick 不重复）。
    NOW = T(9, 57)
    const fired = await runtime.tickOnce()
    assert.strictEqual(fired.due, true)
    assert.strictEqual(fired.result.sent, true)
    assert.strictEqual(fired.result.count, 1)
    const again = await runtime.tickOnce()
    assert.strictEqual(again.due, false)
  } finally { cleanup(dir) }
})

checkAsync('⑭ 100ms 下同一点不重复触发：同一点连打 30 次 tick 只发一条', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 56)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2 } })
    runtime.enqueue([mkRaw(9001)], { baseUrl: BASE })
    NOW = T(9, 57)
    let fired = 0
    for (let i = 0; i < 30; i++) {
      NOW = T(9, 57) + i * 100
      const r = await runtime.tickOnce()
      if (r.due) fired += 1
    }
    assert.strictEqual(fired, 1, '同一个发送点只允许触发一次')
    assert.strictEqual(sent.length, 1)
    // 下一段到点照常：58:59 起入队，59:00 发。
    NOW = T(9, 58)
    runtime.enqueue([mkRaw(9002)], { baseUrl: BASE })
    for (let i = 0; i < 20; i++) {
      NOW = T(9, 58, 59) + i * 100
      await runtime.tickOnce()
    }
    assert.strictEqual(sent.length, 2, '下一个发送点照常触发')
  } finally { cleanup(dir) }
})

checkAsync('⑭ 防重入：发送耗时 3 秒期间 tick 不叠加（只发一条），结束后不补发第二条', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 56)
    let sends = 0
    let release = null
    const sender = async () => {
      sends += 1
      await new Promise((resolve) => { release = resolve })
    }
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => NOW, log: () => {}, send: sender })
    runtime.writeConfig({ ...EARLY2 })
    runtime.enqueue([mkRaw(9101)], { baseUrl: BASE })
    NOW = T(9, 57)
    const first = runtime.tickOnce()
    // 发送还没结束：这一轮 tick 必须直接返回 busy，不得再进发送。
    const during = await runtime.tickOnce()
    assert.strictEqual(during.due, false)
    assert.strictEqual(during.busy, true)
    assert.strictEqual(sends, 1, '3 秒发送期间只允许一条在飞')
    // 推进 3 秒（模拟慢渲染+HTTP），仍不得叠加。
    NOW = T(9, 57, 3)
    const during2 = await runtime.tickOnce()
    assert.strictEqual(during2.busy, true)
    assert.strictEqual(sends, 1)
    release()
    const done = await first
    assert.strictEqual(done.result.sent, true)
    NOW = T(9, 57, 3)
    const after = await runtime.tickOnce()
    assert.strictEqual(after.due, false, '发完同一点不得补发第二条')
    assert.strictEqual(sends, 1)
  } finally { cleanup(dir) }
})

checkAsync('⑭ 独立定时器：按配置周期启动（默认 100ms）、驱动 tick、stop 后不再触发', async () => {
  const dir = tmpDir()
  const dir2 = tmpDir()
  try {
    let NOW = T(9, 56)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2 } })
    runtime.enqueue([mkRaw(9201)], { baseUrl: BASE })
    const list = []
    const cleared = []
    const timers = {
      setInterval (fn, ms) { list.push({ fn, ms }); return list.length },
      clearInterval (id) { cleared.push(id) }
    }
    const ctl = runtime.startTicker({ timers })
    assert.strictEqual(ctl.intervalMs, 100)
    assert.strictEqual(list.length, 1)
    assert.strictEqual(list[0].ms, 100)
    NOW = T(9, 57)
    for (let i = 0; i < 3; i++) await list[0].fn()
    assert.strictEqual(sent.length, 1, '同一点只发一条（定时器连打三次）')
    ctl.stop()
    assert.deepStrictEqual(cleared, [1])
    // 配置里写 250：新实例按 250 起定时器。
    const { runtime: r2 } = mkRuntime(dir2, { now: () => T(9, 56), config: { ...EARLY2, tickIntervalMs: 250 } })
    const list2 = []
    const ctl2 = r2.startTicker({ timers: { setInterval (fn, ms) { list2.push({ fn, ms }); return 1 }, clearInterval () {} } })
    assert.strictEqual(ctl2.intervalMs, 250)
    assert.strictEqual(list2[0].ms, 250)
    ctl2.stop()

    // 定时器 unref 策略：库内嵌默认 unref（不吊住宿主进程）；--watch 传 unref:false 必须不 unref。
    const dir3 = tmpDir()
    let unrefs = 0
    const objTimer = { unref () { unrefs += 1 } }
    const { runtime: r3 } = mkRuntime(dir3, { now: () => T(9, 56), config: { ...EARLY2 } })
    const ctl3 = r3.startTicker({ timers: { setInterval () { return objTimer }, clearInterval () {} } })
    assert.strictEqual(unrefs, 1, '默认应 unref（内嵌在常驻 app 里）')
    ctl3.stop()
    const dir4 = tmpDir()
    const { runtime: r4 } = mkRuntime(dir4, { now: () => T(9, 56), config: { ...EARLY2 } })
    const ctl4 = r4.startTicker({ unref: false, timers: { setInterval () { return objTimer }, clearInterval () {} } })
    assert.strictEqual(unrefs, 1, '--watch 传 unref:false 时不得 unref（否则进程启动即退出）')
    ctl4.stop()
    cleanup(dir3); cleanup(dir4)
  } finally { cleanup(dir); cleanup(dir2) }
})

// ---------------- ⑮ 用户可见面（v3.553 审查 5 条） ----------------
checkAsync('⑮ 窗口聚合有自己的快照标题/页头：开窗与每段各不相同；条数触发仍是日汇总', async () => {
  const dir = tmpDir()
  const dir2 = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, countEnabled: false } })
    runtime.enqueue([7001, 7002, 7003].map((id) => mkRaw(id)), { baseUrl: BASE })
    NOW = T(9, 55)
    await runtime.maybeFlush()
    assert.strictEqual(sent[0].title, '线报快照 · 09:55 开窗 · 3 条', '开窗那条要写明是开窗，不是「共 3 条 · 09:03 – 09:03」')
    // v3.558（Sourcery）：页头写**实际**入库跨度（03 条都是 09:54 入队），计划窗口只留在标题里。
    assert.ok(sent[0].html.includes('本段 3 条 · 09:54 – 09:54'), sent[0].html.slice(0, 300))

    NOW = T(9, 56)
    runtime.enqueue([mkRaw(7004)], { baseUrl: BASE })
    NOW = T(9, 57)
    await runtime.maybeFlush()
    assert.strictEqual(sent[1].title, '线报快照 · 09:57–09:59 · 1 条')
    assert.ok(sent[1].html.includes('本段 1 条 · 09:56 – 09:56'), sent[1].html.slice(0, 300))
    // 页头不得再把计划窗口（09:57–09:59）当成实际跨度：这条 09:56 就入队了。
    const headerLine = sent[1].html.split('</b>')[1] || ''
    assert.ok(!headerLine.includes('09:57–09:59'), `页头不得写计划窗口：${headerLine.slice(0, 200)}`)
    assert.ok(!/共 1 条 · /.test(sent[1].html), '页头不得再拿条目自身时间拼「共 1 条 · 09:03 – 09:03」')
    assert.ok(!sent[1].title.includes('线报汇总'), '窗口聚合不能和日汇总同名')

    // 常规触发（条数）：仍是「线报汇总 · 日期」，日汇总口径不动。
    const NOW2 = T(10, 20)
    const { runtime: rt2, sent: sent2 } = mkRuntime(dir2, { now: () => NOW2, config: { ...EARLY2, timeEnabled: false, countEnabled: true, count: 5 } })
    rt2.enqueue([7101, 7102, 7103, 7104, 7105].map((id) => mkRaw(id)), { baseUrl: BASE })
    const counted = await rt2.maybeFlush()
    assert.strictEqual(counted.reason, 'count')
    assert.ok(/^线报汇总 · \d{4}-\d{2}-\d{2}$/.test(sent2[0].title), sent2[0].title)
    assert.ok(sent2[0].html.includes('共 5 条 ·'), '非窗口发送的页头保持原样')
    cleanup(dir2)
  } finally { cleanup(dir) }
})

checkAsync('⑮ 状态页三态：关闭 / 夜间静默 / 本段无新增，都不再说「本轮检查即发」', async () => {
  // ① A=B ⇒ 窗口关闭
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T(9, 57), config: { ...EARLY2, earlyEndMinute: 55, timeEnabled: true } })
    const text = Batch.formatStatus(runtime.status())
    assert.ok(text.includes('提前释放窗口：关闭（A=B=55）'), text)
    assert.ok(text.includes('窗口内聚合：已关闭，不会发'), text)
  } finally { cleanup(dir) }

  // ② 夜间静默（03:00 落在 A=50/B=20 的窗口里）
  const dir2 = tmpDir()
  try {
    const NOW = T(3, 0)
    const { runtime } = mkRuntime(dir2, { now: () => NOW, config: { ...EARLY2, earlyStartMinute: 50, earlyEndMinute: 20, timeMinutes: 120 } })
    runtime.enqueue([mkRaw(7201)], { baseUrl: BASE })
    const text = Batch.formatStatus(runtime.status())
    assert.ok(text.includes('窗口内聚合：夜间静默中，07:00 补发'), text)
    assert.ok(text.includes('提前释放窗口：50→20 · 每 120 秒（2:00）'), text)
  } finally { cleanup(dir2) }

  // ③ 窗口内但队列为空
  const dir3 = tmpDir()
  try {
    const { runtime } = mkRuntime(dir3, { now: () => T(9, 57), config: { ...EARLY2 } })
    const text = Batch.formatStatus(runtime.status())
    assert.ok(text.includes('窗口内聚合：本段无新增，不会发'), text)
    assert.ok(!/本段待发 0 条/.test(text), '空队列不得写「待发 0 条（本轮检查即发）」')
  } finally { cleanup(dir3) }

  // ④ 有进度时写「本窗口已发 N 条」（第 1 个点开窗后 ⇒ 1 条）
  const dir4 = tmpDir()
  try {
    let NOW = T(9, 54)
    const { runtime } = mkRuntime(dir4, { now: () => NOW, config: { ...EARLY2 } })
    runtime.enqueue([mkRaw(7301)], { baseUrl: BASE })
    NOW = T(9, 55)
    await runtime.maybeFlush()
    NOW = T(9, 57)
    runtime.enqueue([mkRaw(7302)], { baseUrl: BASE })
    const text = Batch.formatStatus(runtime.status())
    assert.ok(text.includes('提前释放窗口：55→10 · 每 120 秒（2:00） · 本窗口已发 1 条'), text)
    assert.ok(text.includes('窗口内每 120 秒（2:00）一发'), text)
    assert.ok(text.includes('本段待发 1 条（本轮检查即发）'), text)
  } finally { cleanup(dir4) }
})

check('⑮ --tick 未发送：带括号的原因不再叠出「）（」', () => {
  const merged = Batch.formatTickNoSend('本段已聚合（等下一个发送点）', 1)
  assert.strictEqual(merged, '本段已聚合（等下一个发送点，待发 1 条）')
  assert.ok(!merged.includes('）（'), merged)
  assert.strictEqual(Batch.formatTickNoSend('攒满 20 条才发（当前 7 条，还差 13 条）', 7), '攒满 20 条才发（当前 7 条，还差 13 条）')
  assert.strictEqual(Batch.formatTickNoSend('夜间静默中（07:00 后补发）', 2), '夜间静默中（07:00 后补发，待发 2 条）')
  assert.strictEqual(Batch.formatTickNoSend('队列为空', 0), '队列为空')
  assert.strictEqual(Batch.formatTickNoSend('队列为空', undefined), '队列为空')
})

checkAsync('⑮ --set 窗口提示：三种情形按真实 runtime.status() 判定（A=B 关闭 / 仍有窗口 / 窗口内改参当前段移出）', async () => {
  // v3.554（审查掉回 #1）：旧用例用手搓的 status 对象（顶层带 earlyEnabled），所以永远走「已关闭」
  // 分支也能绿；真实 status() 顶层没有 earlyEnabled ⇒ 任何窗口参数改动都提示「已关闭（A=B=…）」。
  // 这里全部走真实 runtime.status()：先真的发掉 09:57 这个点，再在 09:58:10 入队一条，
  // 然后把步长改成 300 秒（新网格把当前时段算作已处理 ⇒ 当前段不再发送）。
  const dir = tmpDir()
  const dirOut = tmpDir()
  try {
    let NOW = T(9, 57)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, timeEnabled: true, timeMinutes: 120, countEnabled: false } })
    runtime.enqueue([mkRaw(9301)], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'early-minute')
    NOW = T(9, 58, 10)
    runtime.enqueue([mkRaw(9302)], { baseUrl: BASE })
    const before = runtime.status()
    assert.strictEqual(before.pending, 1)
    assert.strictEqual(before.earlySlot.active, true, '夹具必须真的在窗口里')

    const env = { XBK_BATCH_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const widen = await runMainInProcess(['--set', 'earlyStepSeconds=300'], env, NOW)
    assert.strictEqual(widen.code, 0, widen.stderr)
    assert.ok(/已改窗口，当前段不再发送（1 条留到 10:00:00 的下一个发送点/.test(widen.stdout), widen.stdout)
    assert.ok(!/已关闭/.test(widen.stdout), `仍有窗口时绝不能提示「已关闭」：${widen.stdout}`)

    // 真实 status() 也要能自证：改后当前段已按新网格算作处理，下一次发送点 10:00。
    const after = runtime.status()
    assert.strictEqual(after.config.earlyStepSeconds, 300)
    assert.strictEqual(after.earlySlot.served, true)
    assert.strictEqual(after.nextSendAt, T(10, 0))

    // A=B ⇒ 关闭（这才是关窗口的官方开关），提示里的 A/B 必须来自真实字段，不能是 undefined。
    const close = await runMainInProcess(['--set', 'earlyEndMinute=55'], env, NOW)
    assert.strictEqual(close.code, 0, close.stderr)
    assert.ok(/提示：提前释放窗口已关闭（A=B=55）/.test(close.stdout), close.stdout)
    assert.ok(!/undefined/.test(close.stdout), close.stdout)
    assert.ok(/提前释放窗口：关闭（A=B=55）/.test(close.stdout), '同屏 --status 也要写关闭原因')

    // 仍有窗口、但当前不在窗口内 ⇒ 只提示「按新参数生效」，不编造「当前段不再发送」。
    let NOW2 = T(9, 45)
    const { runtime: rt2 } = mkRuntime(dirOut, { now: () => NOW2, config: { ...EARLY2, earlyStartMinute: 55, earlyEndMinute: 10 } })
    NOW2 = T(9, 45)
    const env2 = { XBK_BATCH_DIR: dirOut, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const open = await runMainInProcess(['--set', 'earlyStartMinute=50'], env2, NOW2)
    assert.strictEqual(open.code, 0, open.stderr)
    assert.ok(/提示：提前释放窗口已按新参数生效（50→10 · 每 120 秒（2:00）一个发送点）/.test(open.stdout), open.stdout)
    assert.ok(!/已关闭|当前段不再发送/.test(open.stdout), open.stdout)
    assert.strictEqual(rt2.status().config.earlyStartMinute, 50)
    assert.ok(sent.length >= 1)
  } finally { cleanup(dir); cleanup(dirOut) }
})

// ---------------- ⑧ 关闭开关 ----------------
checkAsync('⑧ 关闭时运行时不发送：enabled=false 的 maybeFlush 直接返回 disabled', async () => {
  const dir = tmpDir()
  try {
    let calls = 0
    const { runtime } = mkRuntime(dir, { now: () => T0900, sender: async () => { calls += 1 }, config: { enabled: false } })
    assert.strictEqual(runtime.isDisabled(), true)
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, false)
    assert.strictEqual(result.reason, 'disabled')
    assert.strictEqual(calls, 0)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('⑧ xbk_app 的攒批分支：关闭 → 返回 false（原逐条路径接管），且不写请求状态', async () => {
  const dir = tmpDir()
  try {
    const app = createApp(appDeps(dir))
    app._batchNow = () => T0900
    const ctx = fakeCtx()
    app._batchRuntimeCache = null
    const handled = await app._runBatchPush.call(Object.assign(Object.create(app), { _cacheDir: () => dir }), ctx)
    assert.strictEqual(handled, false, '关闭时必须交回原逐条推送路径')
    assert.strictEqual(ctx.push.success, 0)
    assert.strictEqual(ctx.push.pushedKeys.size, 0)
  } finally { cleanup(dir) }
})

// ---------------- ⑨ 失败不丢 / 重启不丢 ----------------
checkAsync('⑨ 整批发送失败：条目全保留、记下原因，下次重试一次发全（不重复不遗漏）', async () => {
  const dir = tmpDir()
  try {
    let fail = true
    const sent = []
    const sender = async (title, html) => {
      if (fail) throw new Error('模拟通道故障')
      sent.push({ title, html })
    }
    const { runtime, logs } = mkRuntime(dir, { now: () => T0900, sender, config: { enabled: true, timeEnabled: true, timeMinutes: 1, countEnabled: true, count: 5 } })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(4), mkRaw(5)], { baseUrl: BASE })
    const first = await runtime.flush({ reason: 'count' })
    assert.strictEqual(first.sent, false)
    assert.ok(/模拟通道故障/.test(first.message))
    let st = runtime.status()
    assert.strictEqual(st.pending, 5, '失败后条目必须全部保留')
    assert.ok(st.lastError && /模拟通道故障/.test(st.lastError.message))
    assert.ok(logs.some((line) => /发送失败/.test(line)))

    fail = false
    const second = await runtime.flush({ reason: 'count' })
    assert.strictEqual(second.sent, true)
    st = runtime.status()
    assert.strictEqual(st.pending, 0)
    assert.strictEqual(st.lastError, null)
    assert.strictEqual(sent.length, 1)
    // 重试的那一条里必须 5 条都在
    assert.strictEqual((sent[0].html.match(/打开原文/g) || []).length, 5)
  } finally { cleanup(dir) }
})

checkAsync('⑨ 多分条中途失败：只丢已发出的分条，剩余保留且不重发已成功部分', async () => {
  const dir = tmpDir()
  try {
    let failAt = -1
    const byMessage = []
    const sender = async (title, html) => {
      const index = byMessage.length + 1
      if (index === failAt) throw new Error('第 2 条消息失败')
      byMessage.push({ title, html })
    }
    const { runtime } = mkRuntime(dir, { now: () => T0900, sender, config: { enabled: true, timeEnabled: true, timeMinutes: 1, countEnabled: true, count: 50 } })
    const raws = []
    for (let i = 0; i < 180; i++) raws.push(mkRaw(2000 + i, { content: `长正文 ${i} `.repeat(40) }))
    runtime.enqueue(raws, { baseUrl: BASE })
    const before = runtime.status().pending
    assert.ok(before >= 100, `夹具应攒够多条，实际 ${before}`)
    const total = Batch.renderBatch(runtime.readState().state.items, { now: T0900 })
    assert.ok(total.messages >= 2, `夹具应切出多条消息，实际 ${total.messages}`)
    const firstChunkCount = total.chunks[0].items.length

    failAt = 2
    const failed = await runtime.flush({ reason: 'count' })
    assert.strictEqual(failed.sent, false)
    assert.strictEqual(failed.sentMessages, 1)
    assert.strictEqual(failed.sentCount, firstChunkCount)
    const remaining = runtime.status().pending
    assert.strictEqual(remaining, before - firstChunkCount, '只移除已成功发出的那一条分条')

    failAt = -1
    const retried = await runtime.flush({ reason: 'count' })
    assert.strictEqual(retried.sent, true)
    assert.strictEqual(runtime.status().pending, 0)
    // 两轮加起来恰好覆盖 every 条一次：按 id 收集两轮 HTML 里出现的条目
    const allHtml = byMessage.map((m) => m.html).join('')
    for (let i = 0; i < 180; i++) {
      const id = 2000 + i
      // 标题在一条卡片里只出现一次（URL 会出现两次：标题链接 + 「打开原文」），故按标题计数。
      const hits = (allHtml.match(new RegExp(`线报 ${id} 9\\.9元包邮`, 'g')) || []).length
      assert.strictEqual(hits, 1, `条目 ${id} 应恰好出现一次，实际 ${hits}`)
    }
  } finally { cleanup(dir) }
})

checkAsync('⑨ 重启不丢：同一目录换一个运行时实例，待发条目仍在并照常发出', async () => {
  const dir = tmpDir()
  try {
    const first = mkRuntime(dir, { now: () => T0900, config: { enabled: true, timeEnabled: true, timeMinutes: 60, countEnabled: true, count: 50 } })
    first.runtime.enqueue([mkRaw(31), mkRaw(32), mkRaw(33)], { baseUrl: BASE })
    assert.strictEqual(first.runtime.status().pending, 3)
    // 模拟进程重启：新实例、新内存，只有磁盘状态
    const second = mkRuntime(dir, { now: () => T0900 })
    const st = second.runtime.status()
    assert.strictEqual(st.pending, 3, '重启后待发条目必须还在')
    assert.strictEqual(st.oldestAt, T0900)
    const result = await second.runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true)
    assert.strictEqual(result.count, 3)
    assert.strictEqual(second.sent.length, 1)
    assert.strictEqual(mkRuntime(dir).runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('⑨ 状态文件损坏：留一份 .corrupt 副本，不崩溃，从空状态继续', async () => {
  const dir = tmpDir()
  try {
    const { runtime, logs } = mkRuntime(dir, { now: () => T0900, config: { enabled: true } })
    runtime.enqueue([mkRaw(41)])
    fs.writeFileSync(path.join(dir, 'batch.state.json'), '{坏 JSON')
    const st = runtime.status()
    assert.strictEqual(st.pending, 0)
    assert.ok(logs.some((line) => /状态文件损坏/.test(line)))
    const kept = fs.readdirSync(dir).filter((name) => name.startsWith('batch.state.json.corrupt-'))
    assert.strictEqual(kept.length, 1, '坏状态必须留证')
  } finally { cleanup(dir) }
})

check('⑨ 入队幂等：同一批条目重复入队不会重复攒（跨轮接口重放也不会发两遍）', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900, config: { enabled: true } })
    const raws = [mkRaw(51), mkRaw(52)]
    assert.strictEqual(runtime.enqueue(raws, { baseUrl: BASE }).result.added, 2)
    assert.strictEqual(runtime.enqueue(raws, { baseUrl: BASE }).result.added, 0)
    assert.strictEqual(runtime.status().pending, 2)
  } finally { cleanup(dir) }
})

// ---------------- ⑩ 可观测 ----------------
checkAsync('⑩ 状态字段：待发条数、最早一条、上次发送、下次预计（时间/条数/静默三种原因）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T0900
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { enabled: true, timeEnabled: true, timeMinutes: 5, countEnabled: true, count: 10, earlyStartMinute: 55, earlyEndMinute: 55 } })
    let st = runtime.status()
    assert.strictEqual(st.enabled, true)
    assert.strictEqual(st.pending, 0)
    assert.strictEqual(st.oldestAt, null)
    assert.strictEqual(st.lastSentAt, null)
    assert.strictEqual(st.nextReason, 'empty')

    runtime.enqueue([mkRaw(61), mkRaw(62)])
    NOW = T0900 + 60000
    runtime.enqueue([mkRaw(63)])
    st = runtime.status()
    assert.strictEqual(st.pending, 3)
    assert.strictEqual(st.oldestAt, T0900)
    assert.strictEqual(st.newestAt, T0900 + 60000)
    assert.strictEqual(st.nextSendAt, T0900 + 5 * 60000)
    assert.strictEqual(st.nextReason, 'time')

    NOW = T0900 + 5 * 60000
    assert.strictEqual(runtime.status().nextSendAt, NOW)
    assert.strictEqual(runtime.status().nextReason, 'time')

    runtime.enqueue(new Array(7).fill(null).map((_, i) => mkRaw(70 + i)))
    assert.strictEqual(runtime.status().nextReason, 'count')
    assert.strictEqual(runtime.status().nextSendAt, NOW)

    await runtime.flush({ reason: 'count' })
    st = runtime.status()
    assert.strictEqual(st.pending, 0)
    assert.ok(st.lastFlush && st.lastFlush.count === 10)
  } finally { cleanup(dir) }
})

check('⑩ 人话状态行包含全部四项（条数/最早/上次/下次）', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900, config: { enabled: true, timeEnabled: true, timeMinutes: 5, countEnabled: false, earlyStartMinute: 55, earlyEndMinute: 55 } })
    runtime.enqueue([mkRaw(81)], { baseUrl: BASE })
    const text = Batch.formatStatus(runtime.status())
    assert.ok(/攒批：开启/.test(text))
    assert.ok(/每 5 分钟/.test(text))
    assert.ok(/待发：1 条 · 最早 2026-12-07 09:00/.test(text))
    assert.ok(/上次发送：从未发送/.test(text))
    assert.ok(/下次预计：2026-12-07 09:05（时间到）/.test(text))
  } finally { cleanup(dir) }
})

// ---------------- xbk_app 集成缝 ----------------
const appDeps = (cacheDir, send) => ({
  Config: { cache: { dir: cacheDir }, timing: { pushInterval: 0, finalWait: 0 }, push: { mode: 'sequential', titleMax: 100, contentMax: 3000, maxPerRun: 100 }, template: { title: '{标题}', content: '{Html内容}' }, filter: { pingbitime: '5' }, keyword: { zkt_gjc: '' }, alert: { enabled: false } },
  Utils: {
    num: (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d),
    safeText: (v, d) => (typeof v === 'string' ? v : d),
    safeGet: (o, k) => (o ? o[k] : undefined),
    safeErrorText: (e, d) => (e && e.message ? e.message : d),
    getMessageIdentity: (m) => ({ key: String(m.id) }),
    safeObjectCopy: (o) => ({ ...o }),
    sanitizeSurrogates: (s) => s,
    truncateUtf16: (s) => s,
    safeUrl: (u) => (typeof u === 'string' ? u : ''),
    decodeHtmlEntities: (s) => s
  },
  Formatter: {
    tuisong_replace: () => '',
    fitTrailingCopyTag: (s) => s,
    stripEmptyCopyTag: (s) => s
  },
  RuleEngine: {},
  FilterEngine: {},
  MessageStore: { cacheDir },
  FilterStore: {},
  Network: {},
  Pusher: { send: send || (async () => ({})) },
  fs: require('node:fs'),
  path: require('node:path'),
  crypto: require('node:crypto'),
  readSafeTextResult: () => ({ status: 'missing' }),
  writeAtomic: () => true,
  isRegularOrMissing: () => true,
  STATE_TEXT_MAX_BYTES: 65536,
  DEFAULT_MAX_SIZE: 1000,
  summarizeError: (e) => ({ message: (e && e.message) || String(e) }),
  PROFILE3: false,
  PROFILE3_BOOT_MARKS: [],
  prewarmDns: async () => ({}),
  prewarmTls: async () => ({}),
  getNotify: async () => ({}),
  PKG_VERSION: 'test',
  // S8786：不用 `/\/+$/`（静态分析判超线性回溯），改从尾部线性回退。
  trimTrailingSlashes: (s) => {
    const text = String(s)
    let end = text.length
    while (end > 0 && text[end - 1] === '/') end -= 1
    return text.slice(0, end)
  },
  compileUserRegex: () => null,
  clearUserRegexCache: () => {}
})

function fakeCtx () {
  const starts = []
  return {
    config: { domain: BASE, timing: { finalWait: 0 }, push: { mode: 'sequential', maxPerRun: 100 }, template: { title: '{标题}', content: '{Html内容}' } },
    dryRun: false,
    errors: [],
    candidates: [],
    newMessages: [],
    counters: { dedup: 0, filtered: 0, truncated: 0 },
    runStart: Date.now() - 10,
    push: { started: true, startTime: Date.now(), pushedKeys: new Set(), truncatedKeys: new Set(), results: [], success: 0 },
    timings: {},
    checkpoint: (name) => starts.push(name),
    preview: () => false
  }
}

checkAsync('集成：攒批开启时 xbk_app 入队并写判重缓存，未到阈值不发（push.success 按「已受理」计）', async () => {
  const dir = tmpDir()
  try {
    const app = createApp(appDeps(dir))
    app._batchNow = () => T0900
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: true, timeMinutes: 30, countEnabled: true, count: 50, earlyStartMinute: 55, earlyEndMinute: 55 })
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    const ctx = fakeCtx()
    ctx.candidates = [mkRaw(101), mkRaw(102)]
    const handled = await bound._runBatchPush(ctx)
    assert.strictEqual(handled, true, '开启时必须接管推送阶段')
    assert.strictEqual(ctx.push.success, 2, '已受理的条目按成功计（否则会触发「推送全部失败」告警）')
    assert.deepStrictEqual([...ctx.push.pushedKeys].sort((a, b) => a.localeCompare(b)), ['101', '102'], '受理的条目必须写进判重缓存')
    assert.deepStrictEqual(ctx.errors, [])
    assert.strictEqual(runtime.status().pending, 2, '未到阈值只攒不发')
  } finally { cleanup(dir) }
})

checkAsync('集成：攒批开启且条数到阈值 → 这一轮就发一条合集', async () => {
  const dir = tmpDir()
  try {
    const sent = []
    const app = createApp(appDeps(dir, async (title, html) => { sent.push({ t: title, h: html }) }))
    app._batchNow = () => T0900
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async (t, h) => { sent.push({ t, h }) } })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 55, earlyEndMinute: 55 })
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    const ctx = fakeCtx()
    ctx.candidates = new Array(5).fill(null).map((_, i) => mkRaw(200 + i))
    const handled = await bound._runBatchPush(ctx)
    assert.strictEqual(handled, true)
    assert.strictEqual(sent.length, 1, '条数到阈值应发一条合集')
    assert.strictEqual((sent[0].h.match(/打开原文/g) || []).length, 5)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('集成：dry-run 不入队、不发（状态零变化）', async () => {
  const dir = tmpDir()
  try {
    let calls = 0
    const app = createApp(appDeps(dir))
    app._batchNow = () => T0900
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => { calls += 1 } })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 55, earlyEndMinute: 55 })
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    const ctx = fakeCtx()
    ctx.dryRun = true
    ctx.candidates = new Array(9).fill(null).map((_, i) => mkRaw(300 + i))
    const handled = await bound._runBatchPush(ctx)
    assert.strictEqual(handled, true)
    assert.strictEqual(calls, 0)
    assert.strictEqual(runtime.status().pending, 0, 'dry-run 不得写攒批状态')
  } finally { cleanup(dir) }
})

// ---------------- CLI ----------------
function runCli (args, env, timeout = 30000) {
  // 继承环境要清理：宿主可能已经导出了 XBK_BATCH_DIR / XBK_BATCH_CONFIG（本机实测有），
  // 那会让「用 XBK_CACHE_DIR 指定目录」的用例被静默改道，跑出与生产不符的结论。
  const inherited = { ...process.env }
  delete inherited.XBK_BATCH_DIR
  delete inherited.XBK_BATCH_CONFIG
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...inherited, ...env }, timeout }, (error, stdout, stderr) => {
      resolve({ code: error && typeof error.code === 'number' ? error.code : 0, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

checkAsync('CLI：--status --json 输出机器可读状态；--set 非法值退出 2 且配置不变', async () => {
  const dir = tmpDir()
  try {
    const env = { XBK_BATCH_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const set = await runCli(['--set', 'enabled=true,timeEnabled=true,timeMinutes=5,countEnabled=true,count=10'], env)
    assert.strictEqual(set.code, 0, set.stderr)
    const before = readConfigText(dir)
    const bad = await runCli(['--set', 'timeMinutes=0'], env)
    assert.strictEqual(bad.code, 2)
    assert.ok(/1–120/.test(bad.stderr), `应说明合法范围，实际：${bad.stderr}`)
    assert.strictEqual(readConfigText(dir), before, '非法 --set 不得改动配置')
    const bad2 = await runCli(['--set', 'count=2.5'], env)
    assert.strictEqual(bad2.code, 2)
    const status = await runCli(['--status', '--json'], env)
    assert.strictEqual(status.code, 0, status.stderr)
    const parsed = JSON.parse(status.stdout)
    assert.strictEqual(parsed.enabled, true)
    assert.strictEqual(parsed.config.timeMinutes, 5)
    assert.strictEqual(parsed.pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('CLI：--flush-now 通过注入的推送模块发出一条（不碰真实通道），发完清零', async () => {
  const dir = tmpDir()
  try {
    const inbox = path.join(dir, 'sent.ndjson')
    const env = { XBK_BATCH_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js'), XBK_BATCH_FAKE_OUT: inbox }
    await runCli(['--set', 'enabled=true,timeEnabled=true,timeMinutes=60,countEnabled=false'], env)
    // 直接写状态（CLI 没有入队命令；攒批由运行入口完成）
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {} })
    runtime.enqueue([mkRaw(401), mkRaw(402)], { baseUrl: BASE })
    const flush = await runCli(['--flush-now'], env)
    assert.strictEqual(flush.code, 0, flush.stderr)
    assert.ok(/已发送：2 条/.test(flush.stdout), flush.stdout)
    const lines = fs.readFileSync(inbox, 'utf8').trim().split('\n')
    assert.strictEqual(lines.length, 1)
    const record = JSON.parse(lines[0])
    assert.strictEqual((record.html.match(/打开原文/g) || []).length, 2)
    assert.ok(/线报汇总/.test(record.title))
    assert.strictEqual(Batch.createRuntime({ dir, env: {}, log: () => {} }).status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('CLI：--tick 关闭时不加载推送模块、退出 0；空批不发', async () => {
  const dir = tmpDir()
  try {
    const env = { XBK_BATCH_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(dir, 'does-not-exist.js') }
    await runCli(['--set', 'enabled=false'], env)
    const off = await runCli(['--tick'], env)
    assert.strictEqual(off.code, 0, off.stderr)
    assert.ok(/攒批已关闭/.test(off.stdout), off.stdout)
    await runCli(['--set', 'enabled=true,timeEnabled=true,timeMinutes=1,countEnabled=false'], env)
    const empty = await runCli(['--tick'], env)
    assert.strictEqual(empty.code, 0, empty.stderr)
    assert.ok(/没有待发线报/.test(empty.stdout), empty.stdout)
  } finally { cleanup(dir) }
})

checkAsync('CLI：发送失败退出 3，条目保留（下次还能发）', async () => {
  const dir = tmpDir()
  try {
    const env = {
      XBK_BATCH_DIR: dir,
      XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js'),
      XBK_BATCH_FAKE_FAIL: '1'
    }
    await runCli(['--set', 'enabled=true,timeEnabled=true,timeMinutes=60,countEnabled=false'], env)
    Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {} }).enqueue([mkRaw(501)], { baseUrl: BASE })
    const flush = await runCli(['--flush-now'], env)
    assert.strictEqual(flush.code, 3, flush.stdout + flush.stderr)
    assert.strictEqual(Batch.createRuntime({ dir, env: {}, log: () => {} }).status().pending, 1)
  } finally { cleanup(dir) }
})

// ============================================================
// v3.550 三路复审 must-fix 回归（每条都先红后绿：旧实现的实际输出见提交说明）
// ============================================================

// ---------------- ① 07:00 补发不依赖运行期标记 ----------------
checkAsync('① 07:00 补发不依赖运行期标记：整夜没跑（跨重启、无 quietSuppressed）也补发夜里攒的', async () => {
  const dir = tmpDir()
  try {
    // 01:00 入队后进程就停了：中间不跑任何 maybeFlush，state.quietSuppressed 从未被置 true。
    const first = Batch.createRuntime({ dir, env: {}, now: () => T(1, 0), log: () => {}, send: async () => {} })
    first.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 50, earlyStartMinute: 0, earlyEndMinute: 0 })
    assert.strictEqual(first.enqueue([mkRaw(1), mkRaw(2), mkRaw(3)], { baseUrl: BASE }).ok, true)
    assert.strictEqual(first.status().quietSuppressed, false, '整夜没跑 ⇒ 不应有运行期标记')
    // 07:00 新实例（等价于重启）第一次检查就必须补发
    const sent = []
    const second = Batch.createRuntime({ dir, env: {}, now: () => T0700, log: () => {}, send: async (t, h) => { sent.push({ t, h }) } })
    const result = await second.maybeFlush()
    assert.strictEqual(result.sent, true, '跨重启后 07:00 必须补发')
    assert.strictEqual(result.reason, 'quiet-end')
    assert.strictEqual(result.pending, 0)
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(second.status().pending, 0)
  } finally { cleanup(dir) }
})

check('① 补发判据：最早一条早于今天 07:00 才补发；07:00 之后入队的不触发', () => {
  const config = cfgOf({ timeEnabled: false, count: 50 })
  const night = { ...Batch.emptyState(), items: [{ key: 'a', addedAt: T(6, 30), digest: {} }], windowStart: T(6, 30) }
  assert.strictEqual(Batch.evaluateDue({ state: night, config, nowMs: T0700 }).reason, 'quiet-end')
  const morning = { ...Batch.emptyState(), items: [{ key: 'b', addedAt: T(7, 30), digest: {} }], windowStart: T(7, 30) }
  assert.strictEqual(Batch.evaluateDue({ state: morning, config, nowMs: T(8, 0) }).reason, 'waiting')
  assert.strictEqual(Batch.evaluateDue({ state: night, config, nowMs: T(6, 59) }).reason, 'quiet')
})

// ---------------- ② 落盘失败 fail-closed ----------------
checkAsync('② 状态落盘失败 fail-closed：enqueue 返回 ok:false/persisted:false，app 不写判重缓存、不计 success', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: true, timeMinutes: 30, countEnabled: true, count: 50, earlyStartMinute: 0, earlyEndMinute: 0 })
    fs.mkdirSync(path.join(dir, 'batch.state.json')) // 写入必失败（模拟 ENOSPC / 路径被占位）
    const queued = runtime.enqueue([mkRaw(1), mkRaw(2)], { baseUrl: BASE })
    assert.strictEqual(queued.ok, false, '落盘失败不得返回 ok:true')
    assert.strictEqual(queued.persisted, false)
    assert.strictEqual(queued.wrote, false)

    const app = createApp(appDeps(dir))
    app._batchNow = () => T0900
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    const ctx = fakeCtx()
    ctx.candidates = [mkRaw(1), mkRaw(2)]
    assert.strictEqual(await bound._runBatchPush(ctx), true)
    assert.deepStrictEqual([...ctx.push.pushedKeys], [], '没落盘就不能写判重缓存（否则这批再也抓不回来）')
    assert.strictEqual(ctx.push.success, 0, '没受理就不能计成功')
    assert.strictEqual(ctx.errors.length, 1, '必须按失败收尾（下一轮重试）')
  } finally { cleanup(dir) }
})

// ---------------- ③ 拿不到锁不得假报成功 ----------------
checkAsync('③ 入队拿不到锁：busy 计失败 + 登记 pendingWork（下一轮强制全量，不会 304 跳过）', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: true, timeMinutes: 30, countEnabled: true, count: 50, earlyStartMinute: 0, earlyEndMinute: 0 })
    const holder = Batch.acquireLock(runtime.lockPath)
    assert.strictEqual(holder.ok, true, '夹具必须先拿到锁')
    const app = createApp(appDeps(dir))
    app._batchNow = () => T0900
    app._conditionalFetch = { url: '', etag: 'x', lastModified: null, body: [] }
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    const ctx = fakeCtx()
    ctx.candidates = [mkRaw(11), mkRaw(12)]
    const started = Date.now()
    assert.strictEqual(await bound._runBatchPush(ctx), true)
    const waited = Date.now() - started
    assert.ok(waited >= 2500, `必须真的重试 6 次（每次 500 ms），实际等了 ${waited} ms`)
    Batch.releaseLock(runtime.lockPath, holder.fd, holder.token)
    assert.deepStrictEqual([...ctx.push.pushedKeys], [])
    assert.strictEqual(ctx.push.success, 0, 'busy 不得假报成功')
    assert.strictEqual(ctx.errors.length, 1)
    assert.ok(bound._pendingWork.includes('batch-lock-busy'), '必须登记待办，下一轮才会重抓')
    assert.strictEqual(bound._forceFullFetch, true)
    assert.strictEqual(bound._isTrustedNotModified({ etag: 'x' }), false, '有待办时下一轮不得信 304')
    assert.strictEqual(runtime.status().pending, 0, '本轮确实没入队')
  } finally { cleanup(dir) }
})

// ---------------- ④ 锁的陈旧判定不得重复发送 ----------------
checkAsync('④ 锁：发送 >120 s（mtime 陈旧）但持有者仍存活 ⇒ 第二实例必须 busy，不重发', async () => {
  const dir = tmpDir()
  try {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    let calls = 0
    const NOW = T0900
    const a = Batch.createRuntime({ dir, env: {}, now: () => NOW, log: () => {}, send: async () => { calls += 1; await gate } })
    a.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    a.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(4), mkRaw(5)], { baseUrl: BASE })
    const b = Batch.createRuntime({ dir, env: {}, now: () => NOW, log: () => {}, send: async () => { calls += 100 } })
    const pendingFlush = a.maybeFlush()
    await new Promise((resolve) => setTimeout(resolve, 60))
    // 模拟「已经发了 10 分钟」：把锁 mtime 拨老。旧实现只看 mtime 就会回收 ⇒ 两个实例各发一次。
    const old = new Date(Date.now() - 10 * 60 * 1000)
    fs.utimesSync(a.lockPath, old, old)
    const second = await b.maybeFlush()
    assert.strictEqual(second.busy, true, '持有者进程还活着 ⇒ 第二实例必须 busy')
    assert.strictEqual(second.sent, false)
    release()
    const first = await pendingFlush
    assert.strictEqual(first.sent, true)
    assert.strictEqual(calls, 1, '只允许发一次')
  } finally { cleanup(dir) }
})

check('④ 锁的归属：释放只删自己的 token；死持有者的陈旧锁才可回收', () => {
  const dir = tmpDir()
  try {
    const lockPath = path.join(dir, 'batch.lock')
    const held = Batch.acquireLock(lockPath)
    assert.strictEqual(held.ok, true)
    assert.strictEqual(Batch.lockHolderAlive(lockPath), true)
    assert.strictEqual(Batch.refreshLock(lockPath, 'not-my-token'), false, '别人的 token 不得刷新')
    fs.writeFileSync(lockPath, '999999:0') // 模拟被接管
    assert.strictEqual(Batch.releaseLock(lockPath, held.fd, held.token), false)
    assert.strictEqual(fs.existsSync(lockPath), true, '不是自己的锁不得 unlink')
    const old = new Date(Date.now() - 10 * 60 * 1000)
    fs.utimesSync(lockPath, old, old)
    const reclaimed = Batch.acquireLock(lockPath)
    assert.strictEqual(reclaimed.ok, true, '死持有者 + 陈旧 mtime 必须可回收')
    assert.strictEqual(reclaimed.tookStale, true)
    Batch.releaseLock(lockPath, reclaimed.fd, reclaimed.token)
    assert.strictEqual(fs.existsSync(lockPath), false)
  } finally { cleanup(dir) }
})

check('④ 锁：活持有者 + 陈旧 mtime 不得回收（同一进程的 token 也算活）', () => {
  const dir = tmpDir()
  try {
    const lockPath = path.join(dir, 'batch.lock')
    const held = Batch.acquireLock(lockPath)
    assert.strictEqual(held.ok, true)
    const old = new Date(Date.now() - 10 * 60 * 1000)
    fs.utimesSync(lockPath, old, old)
    assert.strictEqual(Batch.lockHolderAlive(lockPath), true)
    const again = Batch.acquireLock(lockPath)
    assert.strictEqual(again.ok, false)
    assert.strictEqual(again.reason, 'busy')
    Batch.releaseLock(lockPath, held.fd, held.token)
  } finally { cleanup(dir) }
})

// ---------------- ⑤ 关闭开关不得被绕过 ----------------
checkAsync('⑤ 配置缺失 = 关闭：即使 lastGoodConfig 是开启也不继续发（删配置不得重新打开）', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(4), mkRaw(5)], { baseUrl: BASE })
    fs.unlinkSync(path.join(dir, 'batch.config.json'))
    const st = runtime.status()
    assert.strictEqual(st.enabled, false, '缺配置必须按关闭处理')
    assert.strictEqual(st.pending, 5, '条目仍在')
    assert.strictEqual(runtime.isDisabled(), true)
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, false)
    assert.strictEqual(result.reason, 'disabled')
  } finally { cleanup(dir) }
})

checkAsync('⑤ enabled:false + 其它字段非法：按关闭生效，绝不整份回退成开启', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(4), mkRaw(5)], { baseUrl: BASE })
    fs.writeFileSync(path.join(dir, 'batch.config.json'), JSON.stringify({ enabled: false, timeMinutes: 0, count: 999 }))
    const st = runtime.status()
    assert.strictEqual(st.enabled, false, '显式关闭优先于「其它字段非法」')
    assert.strictEqual(st.configSource, 'file-disabled')
    assert.ok(st.configErrors.length > 0, '错误仍要逐条显示，不得静默')
    assert.strictEqual(runtime.isDisabled(), true)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'disabled')
    assert.strictEqual(runtime.status().pending, 5)
  } finally { cleanup(dir) }
})

// ---------------- ⑥ 测试时钟确定（03:00 CST） ----------------
checkAsync('⑥ app 集成：03:00 CST 确定性静默不发；同一 runtime 推进到 07:00 补发', async () => {
  const dir = tmpDir()
  try {
    let nowMs = T(1, 0)
    const sent = []
    const app = createApp(appDeps(dir, async (t, h) => { sent.push({ t, h }) }))
    app._batchNow = () => nowMs
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => nowMs, log: () => {}, send: async (t, h) => { sent.push({ t, h }) } })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(4), mkRaw(5)], { baseUrl: BASE })
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    nowMs = T(3, 0)
    const ctx = fakeCtx()
    assert.strictEqual(await bound._runBatchPush(ctx), true)
    assert.strictEqual(sent.length, 0, '03:00 不得发送（哪怕条数已满足）')
    assert.strictEqual(runtime.status().pending, 5)
    nowMs = T0700
    const ctx2 = fakeCtx()
    assert.strictEqual(await bound._runBatchPush(ctx2), true)
    assert.strictEqual(sent.length, 1, '07:00 必须补发')
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

// ---------------- ⑦ --status 漏英文 token ----------------
check('⑦ 只开条数未达标：状态写人话「攒满 20 条才发（当前 7 条，还差 13 条）」，不出现 waiting-count', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { config: { enabled: true, timeEnabled: false, countEnabled: true, count: 20, earlyStartMinute: 0, earlyEndMinute: 0 } })
    runtime.enqueue(new Array(7).fill(null).map((_, i) => mkRaw(900 + i)), { baseUrl: BASE })
    const text = Batch.formatStatus(runtime.status())
    assert.ok(!/waiting-count/.test(text), text)
    assert.ok(/攒满 20 条才发（当前 7 条，还差 13 条）/.test(text), text)
  } finally { cleanup(dir) }
})

// ---------------- ⑧ 关闭但队列非空时状态自相矛盾 ----------------
check('⑧ 关闭但队列非空：明确「不会自动发送」+ 两条出路；下次预计写「—（攒批已关闭）」', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { config: { enabled: true, timeEnabled: false, countEnabled: true, count: 20, earlyStartMinute: 0, earlyEndMinute: 0 } })
    runtime.enqueue(new Array(7).fill(null).map((_, i) => mkRaw(950 + i)), { baseUrl: BASE })
    assert.strictEqual(runtime.writeConfig({ enabled: false }).ok, true)
    const text = Batch.formatStatus(runtime.status())
    assert.ok(/待发：7 条/.test(text), text)
    assert.ok(/不会自动发送/.test(text), text)
    assert.ok(/--flush-now/.test(text), text)
    assert.ok(/--set enabled=true/.test(text), text)
    assert.ok(/下次预计：—（攒批已关闭）/.test(text), text)
    assert.ok(!/没有待发线报/.test(text), '关闭且有队列时不得自相矛盾')
  } finally { cleanup(dir) }
})

// ---------------- ⑨ 文档主用法不得每小时发两次 ----------------
const DOC_HOURLY_ONLY = 'enabled=true,hourlyEnabled=true,hourlyMinute=30,hourlySecond=0,timeEnabled=false,countEnabled=false,earlyStartMinute=30,earlyEndMinute=30'
checkAsync('⑨ 照文档主用法命令：每小时只发一次（:30 发，默认窗口 A=55 不会再多放一次）', async () => {
  const dir = tmpDir()
  try {
    const env = { XBK_BATCH_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const set = await runCli(['--set', DOC_HOURLY_ONLY], env)
    assert.strictEqual(set.code, 0, set.stderr)
    let NOW = T(9, 10)
    const sent = []
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => NOW, log: () => {}, send: async (t, h) => sent.push({ t, h }) })
    const cfg = runtime.status().config
    assert.strictEqual(cfg.earlyStartMinute, cfg.earlyEndMinute, '文档命令必须显式关掉提前释放窗口（否则每小时 :30 和 :55 各发一次）')
    runtime.enqueue([mkRaw(1)], { baseUrl: BASE })
    NOW = T(9, 30)
    assert.strictEqual((await runtime.maybeFlush()).sent, true, '09:30 必须发')
    NOW = T(9, 31) // 09:31 才来的条目赶不上 09:30（文档口径）
    runtime.enqueue([mkRaw(2)], { baseUrl: BASE })
    NOW = T(9, 55)
    assert.strictEqual((await runtime.maybeFlush()).sent, false, '默认 A=55 会在这里多发一次')
    assert.strictEqual(sent.length, 1)
  } finally { cleanup(dir) }
})

checkAsync('⑨ 默认整点 30 分：不写 hourlyMinute 时 09:29:59 不发、09:30:00 发；显式 0 仍按整点', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 10)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, earlyStartMinute: 0, earlyEndMinute: 0 } })
    assert.strictEqual(runtime.status().config.hourlyMinute, 30)
    runtime.enqueue([mkRaw(9001)], { baseUrl: BASE })
    NOW = T(9, 29, 59)
    assert.strictEqual((await runtime.maybeFlush()).sent, false, '09:29:59 还没到 30 分')
    NOW = T(9, 30, 0)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'hourly')
    assert.strictEqual(sent.length, 1)
  } finally { cleanup(dir) }
  // 自定义 0 分（整点）仍然生效
  const dir2 = tmpDir()
  try {
    let NOW2 = T(9, 10)
    const r2 = mkRuntime(dir2, { now: () => NOW2, config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 0, earlyStartMinute: 0, earlyEndMinute: 0 } })
    r2.runtime.enqueue([mkRaw(9002)], { baseUrl: BASE })
    NOW2 = T(9, 59, 59)
    assert.strictEqual((await r2.runtime.maybeFlush()).sent, false)
    NOW2 = T(10, 0, 0)
    assert.strictEqual((await r2.runtime.maybeFlush()).reason, 'hourly', '显式 hourlyMinute=0 仍在整点发')
    assert.strictEqual(r2.sent.length, 1)
  } finally { cleanup(dir2) }
})

// ---------------- ⑩ 批次层脱敏 ----------------
checkAsync('⑩ 批次层脱敏：sender 抛 appToken/token，lastError/日志/状态都不含明文', async () => {
  const dir = tmpDir()
  try {
    const logs = []
    const runtime = Batch.createRuntime({
      dir,
      env: {},
      now: () => T0900,
      log: (line) => logs.push(line),
      send: async () => { throw new Error('appToken=AT_SECRET_123&token=TKN_SECRET_456 boom') }
    })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(4), mkRaw(5)], { baseUrl: BASE })
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, false)
    // 读回的是状态 JSON（解析后断言对象字段，属于行为断言；不对源码文本做断言）。
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'batch.state.json'), 'utf8'))
    const surfaces = { state: JSON.stringify(state), logs: logs.join('\n'), status: Batch.formatStatus(runtime.status()), message: result.message }
    for (const [name, text] of Object.entries(surfaces)) {
      assert.ok(!/AT_SECRET_123|TKN_SECRET_456/.test(text), `${name} 不得出现明文：${text.slice(0, 200)}`)
    }
    assert.ok(state.lastError.message.includes('appToken=***'), '脱敏要留下可读的字段名（方便定位是哪个凭据）')
    assert.strictEqual(runtime.status().pending, 5)
  } finally { cleanup(dir) }
})

// ---------------- ⑪ CLI 与运行入口同缓存目录 ----------------
check('⑪ 缓存目录口径：XBK_BATCH_DIR > XBK_CACHE_DIR（只认绝对路径）> 仓库默认', () => {
  const dir = tmpDir()
  try {
    assert.strictEqual(Batch.resolveDir({ XBK_CACHE_DIR: dir }), path.resolve(dir))
    assert.strictEqual(Batch.resolveDir({ XBK_BATCH_DIR: dir, XBK_CACHE_DIR: path.join(dir, 'other') }), path.resolve(dir))
    assert.strictEqual(Batch.resolveDir({ XBK_CACHE_DIR: 'relative/cache' }), path.join(__dirname, 'xianbaoku_cache'))
    assert.strictEqual(Batch.resolveDir({ XBK_CACHE_DIR: 'relative/cache', XBK_PARALLEL_ID: '7' }), path.join(__dirname, 'xianbaoku_cache_p7'))
  } finally { cleanup(dir) }
})

checkAsync('⑪ CLI 与运行时同目录：用 XBK_CACHE_DIR 写的配置/状态，CLI --status 能读到', async () => {
  const dir = tmpDir()
  try {
    const env = { XBK_CACHE_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const runtime = Batch.createRuntime({ dir: Batch.resolveDir(env), env, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: true, timeMinutes: 5, countEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([mkRaw(1)], { baseUrl: BASE })
    const status = await runCli(['--status', '--json'], env)
    assert.strictEqual(status.code, 0, status.stderr)
    const parsed = JSON.parse(status.stdout)
    assert.strictEqual(parsed.enabled, true)
    assert.strictEqual(parsed.pending, 1)
    assert.strictEqual(parsed.configFile, path.join(path.resolve(dir), 'batch.config.json'))
  } finally { cleanup(dir) }
})

// ---------------- ⑫ 纯判定层可变异 ----------------
check('⑫ 纯判定层单独成模块（batch-pure 段）：核心判据都在、可重复调用且不改入参', () => {
  const Pure = require('./scripts/xbk-batch-pure.js')
  for (const name of ['validateConfig', 'evaluateDue', 'nextDeadline', 'quietInfo', 'earlyWindowInfo', 'nextSendAt', 'quietCarryDue']) {
    assert.strictEqual(typeof Pure[name], 'function', `${name} 必须在纯模块里（否则只能整文件豁免）`)
  }
  const cfg = Pure.validateConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 20 }).config
  const state = { ...Batch.emptyState(), items: [{ key: 'a', addedAt: T0900, digest: {} }], windowStart: T0900 }
  const snapshot = JSON.stringify(state)
  assert.deepStrictEqual(Pure.evaluateDue({ state, config: cfg, nowMs: T(9, 30) }), Pure.evaluateDue({ state, config: cfg, nowMs: T(9, 30) }))
  assert.strictEqual(JSON.stringify(state), snapshot, '纯函数不得修改入参')
})

// ---------------- ⑬ 状态读取/上限的悬崖 ----------------
checkAsync('⑬ 状态文件过大：不写空 .corrupt、不覆盖原文件（fail-closed，条目留给人工）', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    const statePath = path.join(dir, 'batch.state.json')
    const big = 'x'.repeat(33 * 1024 * 1024)
    fs.writeFileSync(statePath, big)
    const queued = runtime.enqueue([mkRaw(1)], { baseUrl: BASE })
    assert.strictEqual(queued.ok, false)
    assert.strictEqual(queued.fatal, true)
    assert.strictEqual(fs.statSync(statePath).size, big.length, '原文件必须原样保留（不得被空状态覆盖）')
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.includes('.corrupt-')), [], '读不出内容时不得写空的 .corrupt 副本')
    assert.strictEqual(runtime.status().stateFatal, true)
  } finally { cleanup(dir) }
})

checkAsync('⑬ 状态路径被换成 FIFO：不阻塞（openNonBlocking），按坏文件处理', async () => {
  const dir = tmpDir()
  try {
    // S4036：按名调用依赖 PATH，改为在固定目录里解析绝对路径（Linux/macOS 都在 /usr/bin 或 /bin）。
    const mkfifo = ['/usr/bin/mkfifo', '/bin/mkfifo'].find((p) => fs.existsSync(p))
    assert.ok(mkfifo, '本套件需要 mkfifo 构造 FIFO 夹具')
    execFileSync(mkfifo, [path.join(dir, 'batch.state.json')], { timeout: 5000, killSignal: 'SIGKILL' })
    // 裸 O_RDONLY 打开无写者的 FIFO 会永远阻塞：在进程内跑会把整套件挂死（连失败都打不出）。
    // 放进子进程 + 硬 timeout（与 test_filter_store.js 的取数口径一致：15s 强杀、内部 10s 返回），
    // 挂死时 spawnSync 报 ETIMEDOUT 且由 SIGKILL 强杀（status/signal 非 0）；正常路径断言状态仍 unsafe。
    const probe = `
const Batch = require('./scripts/xbk-batch.js')
const dir = process.env.XBK_FIFO_DIR
const runtime = Batch.createRuntime({ dir, env: {}, log: () => {}, send: async () => {} })
const started = Date.now()
const st = runtime.status()
process.stdout.write('\\n' + JSON.stringify({ stateStatus: st.stateStatus, ms: Date.now() - started }) + '\\n')
`
    const run = spawnSync(process.execPath, ['-e', probe], {
      cwd: __dirname,
      encoding: 'utf8',
      timeout: 15000,
      killSignal: 'SIGKILL',
      env: { ...process.env, XBK_FIFO_DIR: dir }
    })
    const out = `${run.stdout || ''}${run.stderr || ''}`
    assert.strictEqual(!!(run.error && run.error.code === 'ETIMEDOUT'), false,
      `FIFO 状态读取挂死（15s 硬杀）：${out.slice(-600)}`)
    assert.strictEqual(run.error === undefined, true, `FIFO 探针启动失败：${run.error && run.error.message}`)
    assert.strictEqual(run.status, 0, `FIFO 探针必须以 0 结束：status=${run.status} signal=${run.signal} ${out.slice(-600)}`)
    const parsed = JSON.parse(String(run.stdout).trim().split('\n').pop())
    assert.ok(parsed.ms < 5000, `FIFO 不得阻塞读取（实测 ${parsed.ms}ms）`)
    assert.strictEqual(parsed.stateStatus, 'unsafe')
  } finally { cleanup(dir) }
})

check('⑬ 待发硬上限存在（避免无限增长把状态文件撑爆）', () => {
  assert.ok(Number.isSafeInteger(Batch.MAX_PENDING), 'MAX_PENDING 必须是整数')
  assert.ok(Batch.MAX_PENDING >= 1000, '硬上限要明显高于日常攒批量')
})

// ---------------- ⑭ v3.551 窄复核 must-fix ----------------

// 把「队列已满」的状态直接写到盘上：MAX_PENDING 条（或 N 条），条目只需 key/addedAt/digest。
function seedFullState (dir, count) {
  const items = []
  for (let i = 0; i < count; i++) items.push({ key: `k${i}`, addedAt: T0900, digest: { key: `k${i}`, id: `k${i}`, title: `旧线报 ${i}`, body: '正文', url: '', ts: 0, date: '2026-12-07', hm: '09:00' } })
  fs.writeFileSync(path.join(dir, 'batch.state.json'), JSON.stringify({ schema: 1, windowStart: T0900, items }))
}

checkAsync('⑭-1 硬上限 added=0/capped>0：enqueue 返回部分失败（不再 ok:true 假成功）', async () => {
  const dir = tmpDir()
  try {
    seedFullState(dir, Batch.MAX_PENDING)
    const { runtime } = mkRuntime(dir, {
      config: { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    })
    const queued = runtime.enqueue([mkRaw(7001)], { baseUrl: BASE })
    assert.strictEqual(queued.ok, false, '有条目没入队就不得报成功（旧码返回 ok:true，app 于是写判重缓存 + 计 success）')
    assert.strictEqual(queued.partial, true, '必须显式标成「部分受理」')
    assert.strictEqual(queued.result.added, 0)
    assert.strictEqual(queued.result.capped, 1, '未入队条数必须显式返回')
    assert.deepStrictEqual(queued.result.acceptedIndexes, [], '一条都没收下')
    assert.strictEqual(runtime.status().pending, Batch.MAX_PENDING, '队列仍是满的')
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'batch.state.json'), 'utf8'))
    assert.ok(!persisted.items.some((entry) => entry && entry.key === '7001'), '没入队就不能落盘')
  } finally { cleanup(dir) }
})

checkAsync('⑭-1b 硬上限 added>0/capped>0：只为真正入队的条目写判重缓存、计成功，capped 计失败并登记待办', async () => {
  const dir = tmpDir()
  try {
    seedFullState(dir, Batch.MAX_PENDING - 1)
    const { runtime } = mkRuntime(dir, {
      config: { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    })
    // 直接看 enqueue 的受理结果：第一条收下、第二条被上限挡掉。
    const queued = runtime.enqueue([mkRaw(7101), mkRaw(7102)], { baseUrl: BASE })
    assert.strictEqual(queued.ok, false)
    assert.strictEqual(queued.partial, true)
    assert.strictEqual(queued.result.added, 1)
    assert.strictEqual(queued.result.capped, 1)
    assert.deepStrictEqual(queued.result.acceptedIndexes, [0], '只受理第 0 条')
    assert.strictEqual(queued.result.pending, Batch.MAX_PENDING)

    // app 侧：同一形态再走一遍 _runBatchPush，判重缓存必须只含已入队的那条。
    seedFullState(dir, Batch.MAX_PENDING - 1)
    const app = createApp(appDeps(dir))
    app._batchNow = () => T0900
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })
    const ctx = fakeCtx()
    ctx.candidates = [mkRaw(7201), mkRaw(7202)]
    assert.strictEqual(await bound._runBatchPush(ctx), true)
    const keyOf = ctx.push.keyOf
    assert.deepStrictEqual([...ctx.push.pushedKeys], [keyOf(mkRaw(7201))], '只有真正入队的条目能写判重缓存')
    assert.strictEqual(ctx.push.success, 1, '成功数必须按已受理条数计，不是 candidates 总数')
    assert.strictEqual(ctx.errors.length, 1, 'capped 必须计入失败（退出码非 0 + 告警）')
    assert.ok(bound._pendingWork.includes('batch-capped'), '必须登记待办 ⇒ 下一轮强制全量重抓')
    assert.strictEqual(bound._forceFullFetch, true)
    assert.strictEqual(bound._isTrustedNotModified({ etag: 'x' }), false, '有待办时下一轮不得信 304（否则被挡掉的条目永久丢）')
  } finally { cleanup(dir) }
})

// 进程内跑 CLI main：固定 09:00，避免用例在 02:00–07:00 跑到夜间静默分支（那会让判据不成立）。
async function runMainInProcess (args, env, nowMs) {
  const out = []
  const err = []
  const stdoutWrite = process.stdout.write
  const stderrWrite = process.stderr.write
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true }
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true }
  try {
    const code = await Batch.main(args, env, { now: () => nowMs })
    return { code, stdout: out.join(''), stderr: err.join('') }
  } finally {
    process.stdout.write = stdoutWrite
    process.stderr.write = stderrWrite
  }
}

checkAsync('⑭-2 --tick --json 不泄密：sender 的 failures[] 只输出脱敏视图（code/message/failures.message）', async () => {
  const dir = tmpDir()
  try {
    const senderPath = path.join(dir, 'leaky-sender.js')
    fs.writeFileSync(senderPath, [
      "'use strict'",
      'module.exports.sendNotify = async () => {',
      "  const err = new Error('all channels failed')",
      "  err.code = 'ALL_CHANNELS_FAILED'",
      "  err.failures = [{ channel: 'app', message: 'appToken=AT_SECRET_123&token=TKN_SECRET_456 boom' }]",
      '  throw err',
      '}'
    ].join('\n'))
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([1, 2, 3, 4, 5].map((id) => mkRaw(id)), { baseUrl: BASE })
    const env = { XBK_BATCH_DIR: dir, XBK_BATCH_SEND_MODULE: senderPath }
    const run = await runMainInProcess(['--tick', '--json'], env, T0900)
    assert.strictEqual(run.code, 3, `发送失败必须退出 3，实际 ${run.code}：${run.stderr}`)
    assert.ok(!/AT_SECRET_123|TKN_SECRET_456/.test(run.stdout), `--tick --json 的 stdout 不得出现凭据：${run.stdout}`)
    const parsed = JSON.parse(run.stdout)
    assert.strictEqual(parsed.sent, false)
    assert.deepStrictEqual(Object.keys(parsed.error).sort((a, b) => a.localeCompare(b)), ['code', 'failures', 'message'], '只允许脱敏视图的字段')
    assert.strictEqual(parsed.error.code, 'ALL_CHANNELS_FAILED')
    assert.ok(!('channel' in parsed.error.failures[0]), 'failures 只留 message')
    assert.ok(/appToken=\*\*\*/.test(parsed.error.failures[0].message), `子通道消息也要脱敏：${parsed.error.failures[0].message}`)
    assert.strictEqual(runtime.status().pending, 5, '失败后条目保留')
  } finally { cleanup(dir) }
})

check('⑭-3 pending=0 的状态文案不再与固定时刻表矛盾', () => {
  // 每种模式各用一个目录：writeConfig 会以当前配置为基线合并，同一目录连写会把上一模式的
  // hourlyEnabled 带进下一模式（夹具互相污染）。
  const dirs = []
  try {
    const mk = (config) => {
      const dir = tmpDir()
      dirs.push(dir)
      return mkRuntime(dir, { config }).runtime
    }
    const hourlyText = Batch.formatStatus(mk({ enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: true, hourlyMinute: 45, hourlySecond: 0, earlyStartMinute: 45, earlyEndMinute: 45 }).status())
    assert.ok(/下次预计：—（队列为空，暂无发送计划）/.test(hourlyText), hourlyText)
    assert.ok(!/攒到第一条后才有预计时间/.test(hourlyText), '旧文案与「每小时 45 分」的固定时刻表矛盾')

    const timedText = Batch.formatStatus(mk({ enabled: true, timeEnabled: true, timeMinutes: 10, countEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }).status())
    assert.ok(/下次预计：—（队列为空，暂无发送计划）/.test(timedText), '按间隔计时同样没有可发的批次')

    const countText = Batch.formatStatus(mk({ enabled: true, timeEnabled: false, countEnabled: true, count: 20, earlyStartMinute: 0, earlyEndMinute: 0 }).status())
    assert.ok(/下次预计：攒满 20 条才发（当前 0 条，还差 20 条）/.test(countText), countText)
  } finally { for (const dir of dirs) cleanup(dir) }
})

checkAsync('⑭-4 关闭意图扩到字符串/截断：enabled:"false" 与坏 JSON 里的 "enabled":false 都按关闭生效', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([1, 2, 3, 4, 5].map((id) => mkRaw(id)), { baseUrl: BASE })
    // 字符串形态：validateConfig 会判类型错，但关闭意图必须优先于「整份回落 lastGood（enabled:true）」。
    fs.writeFileSync(path.join(dir, 'batch.config.json'), JSON.stringify({ enabled: 'false', timeEnabled: false, countEnabled: true, count: 5 }))
    let st = runtime.status()
    assert.strictEqual(st.enabled, false, 'enabled:"false" 必须按关闭生效')
    assert.strictEqual(st.configSource, 'file-disabled')
    assert.ok(st.configErrors.length > 0, '类型错误仍要显示，不得静默')
    assert.strictEqual(runtime.isDisabled(), true)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'disabled', '绝不能拿着 lastGood 继续发')
    assert.strictEqual(runtime.status().pending, 5, '条目仍在')

    // 截断的 JSON（读不出对象）：文本里写着 "enabled": false 时同样必须尊重关闭。
    fs.writeFileSync(path.join(dir, 'batch.config.json'), '{"enabled": false, "timeEnabled": true, "timeMinutes": 10')
    st = runtime.status()
    assert.strictEqual(st.enabled, false, '配置读不出来 + 文本里明确关闭 ⇒ 按关闭生效')
    assert.strictEqual(st.configSource, 'file-disabled')
    assert.strictEqual(runtime.isDisabled(), true)
    assert.strictEqual((await runtime.maybeFlush()).reason, 'disabled')

    // 反面：读不出来且文本里没有关闭意图 ⇒ 仍回落 lastGood（保持 v3.550 的既有语义）。
    fs.writeFileSync(path.join(dir, 'batch.config.json'), '{"timeEnabled": true, "timeMinu')
    assert.strictEqual(runtime.status().configSource, 'last-good', '没有关闭意图时保持原有回落语义')
  } finally { cleanup(dir) }
})

checkAsync('⑭-5 发送成功但状态落盘失败：sent:true/persisted:false（已知窗口：重启最多重发一次）', async () => {
  const dir = tmpDir()
  try {
    const statePath = path.join(dir, 'batch.state.json')
    const backupPath = path.join(dir, 'batch.state.json.bak')
    let sends = 0
    // 发送期间把状态文件挪走、原路径换成目录：writeAtomic 只写普通文件 ⇒ 落盘必然失败。
    // 原文件（含 5 条）原样留在 backupPath，正是真实 ENOSPC/EACCES 下磁盘上的样子。
    const runtime = Batch.createRuntime({
      dir,
      env: {},
      now: () => T0900,
      log: () => {},
      send: async () => {
        sends += 1
        if (sends === 1) {
          fs.renameSync(statePath, backupPath)
          fs.mkdirSync(statePath)
        }
      }
    })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 5, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([1, 2, 3, 4, 5].map((id) => mkRaw(id)), { baseUrl: BASE })
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, true, '消息确实发出去了')
    assert.strictEqual(result.persisted, false, '状态没落盘必须显式告知')
    assert.strictEqual(result.pending, 0)
    assert.strictEqual(sends, 1)

    // 语义锁定（文档「已知窗口」写明）：状态没落盘 ⇒ 重启后同一批还在，最多再重发一次（不会更多）。
    fs.rmdirSync(statePath)
    fs.renameSync(backupPath, statePath)
    const restarted = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => { sends += 1 } })
    assert.strictEqual(restarted.status().pending, 5, '重启后读到的仍是没清零的旧状态')
    assert.strictEqual((await restarted.maybeFlush()).sent, true)
    assert.strictEqual(sends, 2, '至多重复一整批（不会因为重复落盘失败而无限重发）')
    assert.strictEqual(restarted.status().pending, 0, '第二次落盘成功 ⇒ 清零')
  } finally { cleanup(dir) }
})

checkAsync('⑭-6 --tick 只开条数未达标：提示「还差 N 条」，与 --status 同口径', async () => {
  const dir = tmpDir()
  try {
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T0900, log: () => {}, send: async () => {} })
    runtime.writeConfig({ enabled: true, timeEnabled: false, countEnabled: true, count: 20, earlyStartMinute: 0, earlyEndMinute: 0 })
    runtime.enqueue([1, 2, 3, 4, 5, 6, 7].map((id) => mkRaw(id)), { baseUrl: BASE })
    const env = { XBK_BATCH_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const run = await runMainInProcess(['--tick'], env, T0900)
    assert.strictEqual(run.code, 0, run.stderr)
    assert.ok(/未发送：攒满 20 条才发（当前 7 条，还差 13 条）/.test(run.stdout), `--tick 必须给还差多少：${run.stdout}`)
    assert.ok(!/waiting-count|等待攒满条数/.test(run.stdout), `不得回退成英文 token / 含糊文案：${run.stdout}`)
  } finally { cleanup(dir) }
})

// ==================== ⑯ v3.554 审查掉回 5 条（逐条带真实 runtime / CLI / 进程级回归）====================

// #3 空发送点不写 lastEarlySlotAt → 段中到达即发、不在网格上。
checkAsync('⑯-3 空发送点也标记已处理：09:55 空点后 30 秒内入队不发，下一个点到点才发（不插播到网格外）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 55)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY, earlyStepSeconds: 30 } })
    // A=55/B=10/N=30 ⇒ 09:55:00、09:55:30、09:56:00…
    assert.strictEqual(runtime.status().earlySlot.slotAt, T(9, 55))
    const empty = await runtime.maybeFlush()
    assert.strictEqual(empty.sent, false)
    assert.strictEqual(empty.reason, 'empty')
    assert.strictEqual(empty.marked, true, '空的发送点也必须落盘标记')
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(9, 55), '空点必须写 lastEarlySlotAt')

    // 段中（09:55:10）入队：旧实现会立刻发一条「开窗」，现在必须留到 09:55:30。
    NOW = T(9, 55, 10)
    runtime.enqueue([mkRaw(9401)], { baseUrl: BASE })
    const mid = await runtime.maybeFlush()
    assert.strictEqual(mid.sent, false, '空点之后段中入队不得立刻发（不在网格上）')
    assert.strictEqual(mid.reason, 'early-wait')
    NOW = T(9, 55, 29)
    assert.strictEqual((await runtime.maybeFlush()).sent, false, '到点前 1 秒仍不得发')
    assert.strictEqual(sent.length, 0)

    // 下一个点到点：09:55:30 发，快照标题就是这一个点。
    NOW = T(9, 55, 30)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'early-minute')
    assert.strictEqual(fired.count, 1)
    assert.strictEqual(sent[0].title, '线报快照 · 09:55:30–09:56 · 1 条')
    assert.strictEqual(runtime.status().lastEarlySlotAt, T(9, 55, 30))
    assert.strictEqual(sent.length, 1, '整段只发这一条')
  } finally { cleanup(dir) }
})

// #4 「本窗口已发 N 条」虚报：按实际发送计，不再拿点序号当条数。
checkAsync('⑯-4 「本窗口已发 N 条」按实际发送计：第二个点才发第一条时写「1 条消息 / 2 条线报」，不是「2 条」', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 55)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, timeEnabled: true, timeMinutes: 120, countEnabled: false } })
    assert.strictEqual((await runtime.maybeFlush()).marked, true, '09:55 空点先标记')
    NOW = T(9, 56, 10)
    runtime.enqueue([mkRaw(9411), mkRaw(9412)], { baseUrl: BASE })
    NOW = T(9, 57)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.count, 2)
    const st = runtime.status()
    assert.deepStrictEqual(
      { openAt: st.earlyWindowSent.openAt, points: st.earlyWindowSent.points, messages: st.earlyWindowSent.messages, items: st.earlyWindowSent.items },
      { openAt: T(9, 55), points: 1, messages: 1, items: 2 }
    )
    const text = Batch.formatStatus(st)
    assert.ok(/本窗口已发 1 条消息 \/ 2 条线报了?/.test(text), text)
    assert.ok(!/本窗口已发 2 条/.test(text), `不得再拿点序号虚报条数：${text}`)
    assert.ok(/上次发送：2026-12-07 09:57 · 2 条/.test(text), text)
  } finally { cleanup(dir) }
})

// #5 quiet-end 补发被贴上当前窗口快照标签。
checkAsync('⑯-5 quiet-end 补发用自己的标签：03:00–03:03 的条目在 07:00 补发，标题不写 06:59–07:01', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(3, 0)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: { ...EARLY2, timeEnabled: true, timeMinutes: 120, countEnabled: false } })
    runtime.enqueue([9501, 9502, 9503].map((id) => mkRaw(id)), { baseUrl: BASE })
    NOW = T(3, 3)
    runtime.enqueue([9504, 9505].map((id) => mkRaw(id)), { baseUrl: BASE })
    NOW = T(7, 0)
    const fired = await runtime.maybeFlush()
    assert.strictEqual(fired.sent, true)
    assert.strictEqual(fired.reason, 'quiet-end')
    assert.strictEqual(fired.count, 5)
    assert.strictEqual(sent[0].title, '线报补发 · 夜里 03:00–03:03 · 5 条', sent[0].title)
    // v3.558：页头写**实际**入库跨度（条目 03:00/03:03 入队），「夜里 …」这个人为标签只留在标题里。
    assert.ok(sent[0].html.includes('本段 5 条 · 03:00 – 03:03'), sent[0].html.slice(0, 300))
    assert.ok(!/06:59|07:01/.test(sent[0].title + sent[0].html), '补发不得贴当前窗口的时段标签')
    // 同一窗口内的下一个点仍是正常的「线报快照」，两种标签不会互相污染。
    NOW = T(7, 1)
    runtime.enqueue([mkRaw(9506)], { baseUrl: BASE })
    await runtime.maybeFlush()
    assert.strictEqual(sent[1].title, '线报快照 · 07:01–07:03 · 1 条', sent[1].title)
  } finally { cleanup(dir) }
})

// #2 app 进程自己起 ticker：生产不再依赖独立 --watch。
checkAsync('⑯-2a app 进程内启动快轮询：同进程入队的条目到点由 ticker 发出（不再需要独立 --watch）', async () => {
  const dir = tmpDir()
  try {
    let NOW = T(9, 54)
    const sent = []
    const app = createApp(appDeps(dir, async (title, html) => { sent.push({ title, html }) }))
    app._batchNow = () => NOW
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => NOW, log: () => {}, send: async () => {} })
    runtime.writeConfig({ ...EARLY2, timeEnabled: true, timeMinutes: 120, countEnabled: false })
    app._batchRuntimeCache = null
    const bound = Object.assign(Object.create(app), { _cacheDir: () => dir })

    const realSetInterval = global.setInterval
    const timers = []
    global.setInterval = (fn, ms) => { timers.push({ fn, ms }); return { unref () {} } }
    try {
      await bound._runBatchTick(fakeCtx())
      const ticks = timers.filter((t) => t.ms === 100)
      assert.strictEqual(ticks.length, 1, `攒批开启时必须由 app 进程起一个 100ms 快轮询定时器（实际 ${JSON.stringify(timers.map((t) => t.ms))}）`)

      // 入队走 app 的真实路径（同一个 runtime 实例 ⇒ 镜像同步，独立进程 --watch 看不到就是这个原因）。
      const pushCtx = fakeCtx()
      pushCtx.candidates = [mkRaw(9601), mkRaw(9602)]
      assert.strictEqual(await bound._runBatchPush(pushCtx), true)
      assert.strictEqual(sent.length, 0, '09:54 不在窗口里，入队不发')

      NOW = T(9, 55)
      await ticks[0].fn()
      assert.strictEqual(sent.length, 1, 'app 进程内的 ticker 必须把同一进程入队的条目发出去')
      assert.strictEqual(sent[0].title, '线报快照 · 09:55 开窗 · 2 条', sent[0].title)
      // 同一点连打三次也只发一条（镜像已同步）。
      await ticks[0].fn()
      await ticks[0].fn()
      assert.strictEqual(sent.length, 1, '同一个发送点不得重复')
    } finally {
      global.setInterval = realSetInterval
    }
  } finally { cleanup(dir) }
})

// #2 进程级：独立 --watch 进程看不到「别人入队」是旧实现的核心故障；这里用真实子进程复现修复。
checkAsync('⑯-2b 进程级：另一个进程入队的条目，独立 --watch 进程按状态文件变化重读镜像并在网格上发出', async () => {
  const dir = tmpDir()
  const clockFile = path.join(dir, 'sim-clock.txt')
  const shim = path.join(dir, 'clock-shim.js')
  const inbox = path.join(dir, 'inbox.ndjson')
  const senderPath = path.join(dir, 'sender.js')
  let child = null
  try {
    // 两个进程共用一份「模拟时钟」文件：Date.now 读它 ⇒ 整条时间线可控（墙钟只驱动 100ms 定时器）。
    fs.writeFileSync(shim, [
      "'use strict'",
      "const fs = require('node:fs')",
      'const file = process.env.XBK_TEST_CLOCK_FILE',
      'Date.now = () => { try { return Number(fs.readFileSync(file, "utf8")) } catch (e) { return 0 } }'
    ].join('\n'))
    fs.writeFileSync(senderPath, [
      "'use strict'",
      "const fs = require('node:fs')",
      'exports.sendNotify = async (title, html) => {',
      "  fs.appendFileSync(process.env.XBK_BATCH_FAKE_OUT, JSON.stringify({ title, html }) + '\\n')",
      '}'
    ].join('\n'))
    const setClock = (ms) => fs.writeFileSync(clockFile, String(ms))
    setClock(T(9, 54))
    const runtime = Batch.createRuntime({ dir, env: {}, now: () => T(9, 54), log: () => {}, send: async () => {} })
    runtime.writeConfig({ ...EARLY2, timeEnabled: true, timeMinutes: 120, countEnabled: false })

    const env = {
      ...process.env,
      XBK_BATCH_DIR: dir,
      XBK_BATCH_SEND_MODULE: senderPath,
      XBK_BATCH_FAKE_OUT: inbox,
      XBK_TEST_CLOCK_FILE: clockFile
    }
    child = spawn(process.execPath, ['-r', shim, CLI, '--watch', '--interval', '100'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(String(d)))
    child.stderr.on('data', (d) => err.push(String(d)))
    // 等启动横幅，而不是赌 700ms：子进程 require + 首轮 scan 在慢机上可能超过 1s，
    // 旧写法会让「09:55 已处理」与下面的入队赛跑，段中入队被误判成插播。
    await waitUntil(() => /调试模式/.test(out.join('') + err.join('')), 15000, '--watch 启动横幅')

    // 09:55 空点：watcher 自己把它标记成已处理（等状态文件真的写上 lastEarlySlotAt）。
    setClock(T(9, 55))
    const statePath = path.join(dir, 'batch.state.json')
    await waitUntil(() => {
      try { return Number(JSON.parse(fs.readFileSync(statePath, 'utf8')).lastEarlySlotAt) >= T(9, 55) } catch (e) { return false }
    }, 15000, '09:55 空点被标记为已处理')

    // 另一个真实进程入队（09:55:10，落在 09:55 这一段里）。
    setClock(T(9, 55, 10))
    const raw = JSON.stringify([mkRaw(9701)])
    const producer = execFileSync(process.execPath, ['-r', shim, '-e',
      `const B = require(${JSON.stringify(CLI)}); const rt = B.createRuntime({ dir: process.env.XBK_BATCH_DIR, env: process.env, log: () => {} }); const r = rt.enqueue(${raw}, { baseUrl: ${JSON.stringify(BASE)} }); process.stdout.write(JSON.stringify(r.result || {}))`
    ], { env, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' })
    assert.strictEqual(JSON.parse(producer).added, 1, `生产者进程必须把条目入队：${producer}`)

    // watcher 必须看得到（重读镜像），但这一段已处理 ⇒ 不发。这里是「不该发生」的判定，
    // 只能给一个收敛窗（≈9 个 100ms 轮次），窗内 watcher 有充分机会把状态重读一遍。
    await sleep(1200)
    const early = fs.existsSync(inbox) ? fs.readFileSync(inbox, 'utf8').trim().split('\n').filter(Boolean) : []
    assert.strictEqual(early.length, 0, '段中入队不得插播一条')

    // 下一个发送点 09:57：watcher 把这条发出，快照标题是 09:57 这一段。
    setClock(T(9, 57))
    await waitUntil(() => fs.existsSync(inbox) && fs.readFileSync(inbox, 'utf8').trim().length > 0, 15000,
      `09:57 到点发送（stderr: ${err.join('')}）`)
    // 收敛窗：确认整段只发一条（第二波会在这 300ms 内落盘）。
    await sleep(300)
    const messages = fs.readFileSync(inbox, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    assert.strictEqual(messages.length, 1, `整段只发一条：${JSON.stringify(messages.map((m) => m.title))}`)
    assert.strictEqual(messages[0].title, '线报快照 · 09:57–09:59 · 1 条', messages[0].title)

    // 真实 CLI --status 对账：进度按实际发送计，和「上次发送」一致。
    // 发送成功到状态落盘有一个毫秒级窗口，这里轮询到两个口径同时成立（最多 5s）。
    setClock(T(9, 57, 5))
    const status = await waitUntil(() => {
      const text = execFileSync(process.execPath, ['-r', shim, CLI, '--status'], { env, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' })
      return (/本窗口已发 1 条消息 \/ 1 条线报/.test(text) && /上次发送：2026-12-07 09:57 · 1 条/.test(text)) ? text : null
    }, 5000, '--status 对账（本窗口已发/上次发送）')
    assert.ok(/本窗口已发 1 条消息 \/ 1 条线报/.test(status), status)
    assert.ok(/上次发送：2026-12-07 09:57 · 1 条/.test(status), status)
    // 该进程只作调试口：启动横幅必须自己说清楚（生产的自动发送在 app 进程内）。
    assert.ok(/调试模式/.test(out.join('')), `--watch 必须自报是调试口：${out.join('')}${err.join('')}`)
  } finally {
    if (child) {
      try { child.kill('SIGTERM') } catch (e) { /* 已退出 */ }
      await sleep(200)
      try { child.kill('SIGKILL') } catch (e) { /* 已退出 */ }
    }
    cleanup(dir)
  }
})

// ---------------- ⑰ v3.556：页头按入库时间 / 旧帖标注 ----------------
// 源站会把旧内容重贴并保留原发布时间（12-03 19:40），入库却是今天：页头必须用入库时间，
// 旧帖只在元信息行单独标注「源站标 MM-DD HH:MM」，不能把页头拉成几天前、也不能让旧帖看着像新线报。
function rawAt (id, { date = '2026-12-03', hm = '19:40', ...over } = {}) {
  const [y, mo, d] = date.split('-').map(Number)
  const [h, mi] = hm.split(':').map(Number)
  return mkRaw(id, {
    datetime: date,
    shorttime: hm,
    shijianchuo: Math.floor(Date.UTC(y, mo - 1, d, h - 8, mi) / 1000),
    ...over
  })
}

check('⑰-1 页头跨度按入库时间（同日）：源站回填的旧时间不再把页头拉成 12-03', () => {
  const dir = tmpDir()
  try {
    let NOW = T0900
    const { runtime } = mkRuntime(dir, { now: () => NOW })
    runtime.enqueue([rawAt(41)], { baseUrl: BASE })
    NOW = T0910
    runtime.enqueue([rawAt(42)], { baseUrl: BASE })
    const html = Batch.renderBatch(runtime.readState().state.items, { now: NOW }).chunks[0].html
    assert.ok(html.includes('09:00 – 09:10'), `页头必须是入库时间跨度：${html}`)
    assert.ok(!html.includes('19:40 – 19:40'), `页头不得再用源站时间：${html}`)
    assert.ok(html.includes('· 源站标 12-03 19:40'), `旧帖必须在元信息行标注源站时间：${html}`)
  } finally { cleanup(dir) }
})

check('⑰-2 页头跨度按入库时间（跨天）：两侧都带日期，跨午夜不断链', () => {
  const dir = tmpDir()
  try {
    let NOW = Date.UTC(2026, 11, 7, 15, 59) // 12-07 23:59 CST
    const { runtime } = mkRuntime(dir, { now: () => NOW })
    runtime.enqueue([mkRaw(43)], { baseUrl: BASE })
    NOW = Date.UTC(2026, 11, 7, 16, 2) // 12-08 00:02 CST
    runtime.enqueue([mkRaw(44)], { baseUrl: BASE })
    const html = Batch.renderBatch(runtime.readState().state.items, { now: NOW }).chunks[0].html
    assert.ok(html.includes('2026-12-07 23:59 – 2026-12-08 00:02'), `跨天页头必须带两侧日期：${html}`)
  } finally { cleanup(dir) }
})

check('⑰-3 旧状态缺 addedAt → 整批回退源站时间（行为不变，不出现半新半旧页头）', () => {
  const raws = [rawAt(51), rawAt(52, { hm: '20:05' })]
  const rendered = Batch.renderBatch(raws, { now: T0900 })
  const html = rendered.chunks[0].html
  assert.ok(html.includes('19:40 – 20:05'), `旧状态必须按源站时间：${html}`)
  assert.ok(!html.includes('源站标'), '没有入库时间就无从判断新旧，不得凭空标注')
  // 混合（一条有入库时间、一条没有）同样整批回退：页头里不能一半入库时间、一半源站时间。
  const mixed = [
    { key: '51', addedAt: T0900, digest: Digest.normalizeItem(rawAt(51), BASE) },
    { key: '52', digest: Digest.normalizeItem(rawAt(52, { hm: '20:05' }), BASE) }
  ]
  const mixedHtml = Batch.renderBatch(mixed, { now: T0900 }).chunks[0].html
  assert.ok(mixedHtml.includes('19:40 – 20:05'), `混合状态也必须整批回退：${mixedHtml}`)
})

check('⑰-4 旧帖标注阈值：早 2 小时以上才标（早 1:59:59 不标、整 2 小时标）', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900 })
    // 两条的源站时间要能分辨（07:01 / 07:00），否则「证明未标注那条自己写了时间」等于没证。
    const justUnder = mkRaw(61, { shijianchuo: Math.floor(T0900 / 1000) - 7200 + 60 })
    const exact = mkRaw(62, { shijianchuo: Math.floor(T0900 / 1000) - 7200 })
    runtime.enqueue([justUnder, exact], { baseUrl: BASE })
    const html = Batch.renderBatch(runtime.readState().state.items, { now: T0900 }).chunks[0].html
    assert.strictEqual((html.match(/源站标/g) || []).length, 1, `只有整 2 小时那条该标：${html}`)
    // 断言必须落在条目自己的元信息行：「09:00」也出现在批次页头（09:00 – 09:00）与标题里，
    // 全串搜索会在元信息行丢字/写错时照样通过（Sourcery 评审：⑰-4 没验到它声称的行为）。
    const segOf = (id) => html.split(/<hr [^>]*>/).find((seg) => seg.includes(`线报 ${id} 9.9元包邮`))
    const marked = segOf(62)
    const unmarked = segOf(61)
    assert.ok(marked && marked.includes('源站标 12-07 07:00'), `整 2 小时那条要标注：${marked}`)
    assert.ok(unmarked && unmarked.includes(`<span style="${Digest.STYLE.meta}">07:01 · 酷安</span>`),
      `未标注那条的元信息行必须原样写源站时间：${unmarked}`)
    assert.ok(!unmarked.includes('源站标'), `未标注那条不得带标注：${unmarked}`)
  } finally { cleanup(dir) }
})

check('⑰-5 标注与跨度不改变条数：120 条旧帖 Σ 守恒、不超预算、可重复渲染且不回写状态', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900 })
    const raws = []
    for (let i = 0; i < 120; i++) {
      raws.push(rawAt(700 + i, { hm: `19:${String(i % 60).padStart(2, '0')}`, content: `旧帖正文 ${i} `.repeat(10) }))
    }
    runtime.enqueue(raws, { baseUrl: BASE })
    const state = runtime.readState().state
    const first = Batch.renderBatch(state.items, { now: T0900 })
    const sum = first.chunks.reduce((acc, chunk) => acc + chunk.items.length, 0)
    assert.strictEqual(sum, 120, 'Σ 条目数必须仍等于 120')
    for (const chunk of first.chunks) {
      assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `第 ${chunk.index} 条字节超限 ${chunk.bytes}`)
      assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `第 ${chunk.index} 条字符超限 ${chunk.chars}`)
      assert.strictEqual((chunk.html.match(/源站标/g) || []).length, chunk.items.length, '每条旧帖都要标')
    }
    const second = Batch.renderBatch(state.items, { now: T0900 })
    assert.deepStrictEqual(second.chunks.map((c) => c.html), first.chunks.map((c) => c.html), '同一状态重复渲染必须逐字一致')
    assert.ok(state.items.every((e) => e.digest && e.digest.sourceStaleAt === undefined), '标注不得回写状态对象')
    assert.ok(state.items.every((e) => e.digest && e.digest.addedAtMs === undefined), '入库时间不得回写状态对象')
  } finally { cleanup(dir) }
})

check('⑰-6 v3.557 可见面：热区 ≥40px / 条目后无空行 / 标题 16px，且与 xbk-digest 同源', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900 })
    runtime.enqueue([mkRaw(71), mkRaw(72), mkRaw(73)], { baseUrl: BASE })
    const html = Batch.renderBatch(runtime.readState().state.items, { now: T0900 }).chunks[0].html
    // 热区：样式直接用 Digest.STYLE.link（攒批与日汇总共用同一份渲染，改一处两边生效）。
    assert.ok(html.includes(`style="${Digest.STYLE.link}"`), `原文入口必须用 Digest.STYLE.link：${html}`)
    assert.ok(/padding:11px 0 11px 16px/.test(Digest.STYLE.link), `触控区必须撑到 ≥40px：${Digest.STYLE.link}`)
    // 空行：条目与分隔线之间不再多一个 <br>。
    assert.ok(!html.includes('</div><br><hr'), `条目底部仍多空行：${html}`)
    assert.strictEqual((html.match(/<\/div><hr /g) || []).length, 2, '3 条之间必须正好 2 条分隔线')
    // 标题字号：来自同一份 STYLE.title（16px/24px），不随客户端基准浮动。
    assert.ok(html.includes(`style="${Digest.STYLE.title}"><b>`), `标题必须带 Digest.STYLE.title：${html}`)
    assert.ok(/font-size:16px;line-height:24px/.test(Digest.STYLE.title), Digest.STYLE.title)
    // Σ 不因样式变长而丢条目。
    assert.strictEqual((html.match(/打开原文 ›/g) || []).length, 3)
  } finally { cleanup(dir) }
})

// v3.558（Sourcery）：页头跨度只算**渲染出来的条目**（去重后），被丢掉的重复条目不得拉宽页头。
check('⑰-7 页头跨度只算留下来的条目：被去重丢掉的重复 key 不得把跨度拉宽', () => {
  const raw = mkRaw(9001)
  const kept = { key: '9001', addedAt: T0900, digest: Digest.normalizeItem(raw, BASE) }
  const dup = {
    key: '9001',
    addedAt: T(9, 30),
    digest: Digest.normalizeItem({ ...raw, title: '线报 9001 重复入库' }, BASE)
  }
  const rendered = Batch.renderBatch([kept, dup], { now: T(9, 30) })
  assert.strictEqual(rendered.count, 1, '同一 key 只渲染一条')
  const html = rendered.chunks[0].html
  assert.ok(html.includes('共 1 条 · 09:00 – 09:00'), `页头只能覆盖留下来的那条：${html.slice(0, 300)}`)
  assert.ok(!html.includes('09:00 – 09:30'), `被丢掉的 09:30 不得算进跨度：${html.slice(0, 300)}`)
})

// v3.558（Sourcery）：有限但超出 Date 范围的时间戳不得渲染成 NaN（状态页 / 快照标签 / 页头同一口径）。
check('⑰-8 超范围时间戳：formatTime/formatTimeSec 与页头都写 —，不出 NaN', () => {
  const huge = Number.MAX_SAFE_INTEGER
  assert.strictEqual(Batch.formatTime(huge), '—')
  assert.strictEqual(Batch.formatTimeSec(huge), '—')
  const html = Batch.renderBatch(
    [{ key: '91', addedAt: huge, digest: Digest.normalizeItem(mkRaw(91), BASE) }],
    { now: T0900 }
  ).chunks[0].html
  assert.ok(!html.includes('NaN'), `页头不得出现 NaN：${html.slice(0, 300)}`)
  assert.ok(html.includes('共 1 条 · —'), `超范围入库时间只能写占位符：${html.slice(0, 300)}`)
})

// ==================== DR1：removeKeys（汇总发送后释放攒批队列） ====================
check('DR1-1 removeKeys：按 key 精确移除，其余条目与状态字段保留，锁释放', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900, config: { enabled: true, timeEnabled: true, timeMinutes: 10, countEnabled: true, count: 20, earlyStartMinute: 55, earlyEndMinute: 55 } })
    runtime.enqueue([mkRaw(1), mkRaw(2), mkRaw(3), mkRaw(10)], { baseUrl: BASE })
    const statePath = path.join(dir, 'batch.state.json')
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    raw.windowStart = T(8, 50)
    raw.lastSentAt = T(9, 10)
    raw.lastSentCount = 7
    raw.lastFlush = { at: T(9, 10), count: 7, messages: 1, reason: 'hourly' }
    raw.lastError = { at: T(9, 10), message: '旧错误', reason: 'manual', sentChunks: 0, messages: 1 }
    raw.lastEarlySlotAt = T0900
    raw.lastEarlyAt = T0900
    raw.earlyWindowSent = { openAt: T0900, points: 1, messages: 1, items: 2, at: T(9, 10) }
    fs.writeFileSync(statePath, JSON.stringify(raw))
    const res = runtime.removeKeys(['1', '2'])
    assert.strictEqual(res.ok, true)
    assert.strictEqual(res.removed, 2)
    assert.deepStrictEqual(res.removedKeys, ['1', '2'])
    assert.strictEqual(res.pending, 2)
    const after = runtime.readState().state
    assert.deepStrictEqual(after.items.map((e) => e.key), ['3', '10'], '只移除精确匹配的 key（1 不得误删 10）')
    assert.strictEqual(after.windowStart, T(8, 50), '未清空时 windowStart 不动')
    assert.strictEqual(after.lastSentAt, T(9, 10))
    assert.strictEqual(after.lastSentCount, 7)
    assert.deepStrictEqual(after.lastFlush, { at: T(9, 10), count: 7, messages: 1, reason: 'hourly' })
    assert.deepStrictEqual(after.lastError, { at: T(9, 10), message: '旧错误', reason: 'manual', sentChunks: 0, messages: 1 })
    assert.strictEqual(after.lastEarlySlotAt, T0900)
    assert.deepStrictEqual(after.earlyWindowSent, { openAt: T0900, points: 1, messages: 1, items: 2, at: T(9, 10) })
    assert.ok(!fs.existsSync(path.join(dir, 'batch.lock')), '清理后必须释放锁')
  } finally { cleanup(dir) }
})

check('DR1-2 removeKeys：清空队列时 windowStart 归零、quietSuppressed 清掉（与发完清零同口径），其它字段保留', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0359, config: { enabled: true, timeEnabled: true, timeMinutes: 10, countEnabled: true, count: 20, earlyStartMinute: 55, earlyEndMinute: 55 } })
    runtime.enqueue([mkRaw(1), mkRaw(2)], { baseUrl: BASE })
    const statePath = path.join(dir, 'batch.state.json')
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    raw.windowStart = T(3, 59)
    raw.quietSuppressed = true
    raw.lastFlush = { at: T(3, 0), count: 1, messages: 1, reason: 'manual' }
    fs.writeFileSync(statePath, JSON.stringify(raw))
    const res = runtime.removeKeys(['1', '2'])
    assert.strictEqual(res.ok, true)
    assert.strictEqual(res.removed, 2)
    assert.strictEqual(res.pending, 0)
    const after = runtime.readState().state
    assert.deepStrictEqual(after.items, [])
    assert.strictEqual(after.windowStart, 0, '队列清空后 windowStart 必须归零（下一条重新起窗口）')
    assert.strictEqual(after.quietSuppressed, false, '队列清空后不得残留夜间补发标记')
    assert.deepStrictEqual(after.lastFlush, { at: T(3, 0), count: 1, messages: 1, reason: 'manual' }, '其它字段保留')
  } finally { cleanup(dir) }
})

check('DR1-3 removeKeys：无匹配 / 空 keys / 状态文件不存在时都不写盘、不建文件', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900 })
    const statePath = path.join(dir, 'batch.state.json')
    const missing = runtime.removeKeys(['1'])
    assert.strictEqual(missing.ok, true)
    assert.strictEqual(missing.removed, 0)
    assert.strictEqual(missing.pending, 0)
    assert.ok(!fs.existsSync(statePath), '没有队列文件时不得创建 batch.state.json')
    assert.ok(!fs.existsSync(path.join(dir, 'batch.lock')), '没有队列文件时不得留下锁')
    runtime.enqueue([mkRaw(1)], { baseUrl: BASE })
    const before = fs.readFileSync(statePath, 'utf8')
    const noMatch = runtime.removeKeys(['999', '1x'])
    assert.strictEqual(noMatch.ok, true)
    assert.strictEqual(noMatch.removed, 0)
    assert.strictEqual(noMatch.pending, 1)
    assert.strictEqual(fs.readFileSync(statePath, 'utf8'), before, '无命中不得重写状态文件')
    fs.writeFileSync(path.join(dir, 'batch.lock'), `${process.pid}:`)
    const skipped = runtime.removeKeys([])
    assert.strictEqual(skipped.ok, true)
    assert.strictEqual(skipped.removed, 0)
    assert.strictEqual(skipped.skipped, true)
    assert.ok(fs.existsSync(path.join(dir, 'batch.lock')), '空 keys 不应触碰锁')
    fs.unlinkSync(path.join(dir, 'batch.lock'))
  } finally { cleanup(dir) }
})

check('DR1-4 removeKeys：损坏状态不覆盖原文件（留证）；锁被占用返回 busy 且不写', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900 })
    const statePath = path.join(dir, 'batch.state.json')
    fs.writeFileSync(statePath, '{broken json')
    const brokenBefore = fs.readFileSync(statePath, 'utf8')
    const res = runtime.removeKeys(['1'])
    assert.strictEqual(res.ok, true)
    assert.strictEqual(res.removed, 0)
    assert.strictEqual(fs.readFileSync(statePath, 'utf8'), brokenBefore, '损坏状态不得被覆盖')
    const copies = fs.readdirSync(dir).filter((f) => f.startsWith('batch.state.json.corrupt-'))
    assert.strictEqual(copies.length, 1, '按攒批 readState 口径留证')
    fs.unlinkSync(path.join(dir, copies[0]))
    fs.unlinkSync(statePath)
    const runtime2 = mkRuntime(dir, { now: () => T0900 }).runtime
    runtime2.enqueue([mkRaw(1)], { baseUrl: BASE })
    const before = fs.readFileSync(statePath, 'utf8')
    const lockPath = path.join(dir, 'batch.lock')
    fs.writeFileSync(lockPath, `${process.pid}:`)
    const lockBefore = fs.readFileSync(lockPath, 'utf8')
    const busy = runtime2.removeKeys(['1'])
    assert.strictEqual(busy.ok, false)
    assert.strictEqual(busy.busy, true)
    assert.strictEqual(fs.readFileSync(statePath, 'utf8'), before, 'busy 不得改队列')
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), lockBefore, '不得删别人的锁')
    assert.strictEqual(runtime2.readState().state.items.length, 1, '队列条目仍在')
  } finally { cleanup(dir) }
})

check('DR1-5 removeKeys(keys, expectedDigests)：队列条目内容与已发版本不符时保留，匹配才删', () => {
  const dir = tmpDir()
  try {
    const { runtime } = mkRuntime(dir, { now: () => T0900 })
    runtime.enqueue([mkRaw(1)], { baseUrl: BASE })
    const statePath = path.join(dir, 'batch.state.json')
    const before = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    const digestJson = JSON.stringify(before.items[0].digest)
    const oldJson = JSON.stringify({ ...before.items[0].digest, title: '修订前的旧标题' })
    const mismatch = runtime.removeKeys(['1'], { 1: oldJson })
    assert.strictEqual(mismatch.ok, true)
    assert.strictEqual(mismatch.removed, 0, '版本不符不得删除（修订版留在队列）')
    assert.strictEqual(runtime.readState().state.items.length, 1)
    const match = runtime.removeKeys(['1'], { 1: digestJson })
    assert.strictEqual(match.ok, true)
    assert.strictEqual(match.removed, 1, '版本一致才按 key 删除')
    assert.strictEqual(runtime.readState().state.items.length, 0)
  } finally { cleanup(dir) }
})

// ---------------- v3.562：攒批同样显示每斤价 ----------------
check('v3.562 攒批出口走 renderItem：computed 显示每斤价（标题下、正文前），skip 不显示', () => {
  const items = [
    mkRaw(7001, { title: '沃隆坚果礼盒1.32kg 99.9元', content: '礼盒装', price: '', catename: '好单线报-食品饮料-京东' }),
    mkRaw(7002, { title: '无价格线报', content: '随便写写', price: '' })
  ]
  const res = Batch.renderBatch(items, { now: T0900, baseUrl: BASE })
  const html = res.chunks[0].html
  const span = `<br><span style="${Digest.STYLE.perJin}">≈37.84元/斤</span>`
  const at = html.indexOf(span)
  assert.ok(at > 0, `攒批必须显示每斤价：${html}`)
  assert.ok(html.indexOf('</a>') + 4 === at, '每斤价必须紧跟在标题链接之后')
  assert.ok(html.indexOf('礼盒装') > at, '每斤价必须在正文之前')
  assert.strictEqual((html.split(Digest.STYLE.perJin).length - 1), 1, 'skip 条目不得显示每斤价')
  // 与汇总共用同一份渲染：同一批条目经两个入口的 HTML 逐字一致。
  const normalized = items.map((raw) => Digest.normalizeItem(raw, BASE)).filter(Boolean)
  const digestHtml = Digest.packChunks(Digest.sortItems(Digest.dedupeItems(normalized)), {
    title: '线报汇总 · 2026-12-07', label: '2026-12-07', total: 2, span: '09:00 – 09:00'
  }).chunks[0].html
  assert.ok(digestHtml.includes(span), '汇总侧也必须显示同一行每斤价')
})

// ==================== v3.566 发送前重匹配 ====================
// 入队之后用户又加了屏蔽词（或 TTL 临时词）——到点发送前必须用当前生效规则再判一次，
// 被拦下的移出队列且落盘；规则读不到/坏了时按 fail-open 一条都不删。
function writeFilterRulesFile (dir, filter, ttl) {
  const data = { schema: 1, revision: 1, filter }
  if (ttl) data.ttl = ttl
  fs.writeFileSync(path.join(dir, 'filter-rules.json'), JSON.stringify(data), { mode: 0o600 })
}

checkAsync('v3.566 入队后新增的屏蔽词：发送前拦掉，剩下的照发', async () => {
  const dir = tmpDir()
  try {
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false } })
    assert.strictEqual(runtime.enqueue([
      mkRaw(7001, { title: '9.9找搭子' }),
      mkRaw(7002, { title: '抽纸 24包 29.9元' })
    ], { baseUrl: BASE }).ok, true)
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true)
    assert.strictEqual(result.count, 1, '被当前规则拦下的那条不能发')
    assert.strictEqual(runtime.status().pending, 0)
    assert.strictEqual(sent.length, 1)
    assert.ok(!sent[0].html.includes('找搭子'), '被拦条目不得出现在已发消息里')
    assert.ok(sent[0].html.includes('抽纸'), '未命中规则的条目照常发送')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 全部被拦：不发消息、队列清空并落盘', async () => {
  const dir = tmpDir()
  try {
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false } })
    runtime.enqueue([mkRaw(7011, { title: '9.9找搭子' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, false)
    assert.strictEqual(result.reason, 'empty')
    assert.strictEqual(sent.length, 0, '空批不发')
    assert.strictEqual(runtime.status().pending, 0, '被拦条目已移出队列')
    // 落盘：同一目录新实例也看不到被拦条目
    const fresh = Batch.createRuntime({ dir, env: {}, now: () => T(9, 10), log: () => {}, send: async () => {} })
    assert.strictEqual(fresh.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 规则文件损坏：fail-open 不删条目，照原样发送', async () => {
  const dir = tmpDir()
  try {
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false } })
    runtime.enqueue([mkRaw(7021, { title: '9.9找搭子' }), mkRaw(7022, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    fs.writeFileSync(path.join(dir, 'filter-rules.json'), '{ 这不是 JSON', { mode: 0o600 })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true)
    assert.strictEqual(result.count, 2, '规则读坏时一条都不许丢')
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 没有规则文件：不受影响（照原样发送）', async () => {
  const dir = tmpDir()
  try {
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false } })
    runtime.enqueue([mkRaw(7031), mkRaw(7032)], { baseUrl: BASE })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true)
    assert.strictEqual(result.count, 2)
    assert.strictEqual(sent.length, 1)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 过期的 TTL 词不再拦截；未过期的照拦', async () => {
  const dir = tmpDir()
  try {
    const nowMs = Date.now()
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: { enabled: true, timeEnabled: false, countEnabled: false, hourlyEnabled: false } })
    runtime.enqueue([
      mkRaw(7041, { title: '9.9找搭子' }),
      mkRaw(7042, { title: '蓝月亮洗衣液 10元' }),
      mkRaw(7043, { title: '抽纸 24包 29.9元' })
    ], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子\n蓝月亮', pingbineirong: '' }, {
      schema: 1,
      entries: [
        { field: 'pingbibiaoti', line: '找搭子', createdAt: nowMs - 7200000, expiresAt: nowMs - 3600000 },
        { field: 'pingbibiaoti', line: '蓝月亮', createdAt: nowMs - 3600000, expiresAt: nowMs + 86400000 }
      ]
    })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.count, 2, '过期 TTL 词放行、未过期 TTL 词照拦')
    assert.ok(sent[0].html.includes('找搭子'), '过期 TTL 词对应条目应照发')
    assert.ok(!sent[0].html.includes('蓝月亮'), '未过期 TTL 词对应条目应被拦')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 全部被拦清空后重设 quietSuppressed，新条目不被 quiet-end 立即发', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    let NOW = T(3, 30)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: cfg })
    runtime.enqueue([mkRaw(7051, { title: '9.9找搭子' })], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'quiet')
    assert.strictEqual(runtime.status().quietSuppressed, true)
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    NOW = T(7, 0)
    const cleared = await runtime.maybeFlush()
    assert.strictEqual(cleared.sent, false)
    assert.strictEqual(cleared.reason, 'empty')
    assert.strictEqual(runtime.status().quietSuppressed, false, '队列被清空时必须清 quietSuppressed')
    NOW = T(9, 5)
    runtime.enqueue([mkRaw(7052, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    const again = await runtime.maybeFlush()
    assert.strictEqual(again.sent, false, '新条目不得被当成 07:00 补发立刻发出去')
    assert.strictEqual(runtime.status().pending, 1)
    assert.strictEqual(sent.length, 0)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 部分被拦：windowStart 按剩余条目最早入队时间重算', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 60, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    let NOW = T(10, 0)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: cfg })
    runtime.enqueue([mkRaw(7061, { title: '9.9找搭子' })], { baseUrl: BASE })
    NOW = T(10, 50)
    runtime.enqueue([mkRaw(7062, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    assert.strictEqual(runtime.status().windowStart, T(10, 0))
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    NOW = T(11, 0)
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, false, '剩余条目只等了 10 分钟，不触发 60 分钟窗口')
    assert.strictEqual(runtime.status().pending, 1)
    assert.strictEqual(runtime.status().windowStart, T(10, 50), '窗口起点要跟着剩余条目走')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 楼主/大类/时间规则在重判时也生效，白名单不被误删', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([
      mkRaw(7071, { title: '楼主帖一', louzhu: '张三' }),
      mkRaw(7072, { title: '楼主帖二', louzhu: '李四' }),
      mkRaw(7073, { title: '好价商品', catename: '好单线报-食品饮料-京东', cate_names: ['食品饮料'] })
    ], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '', pingbineirong: '', pingbilouzhu: '张三', zhanxianlouzhu: '李四', pingbifenlei: '大类:食品饮料' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true)
    assert.strictEqual(result.count, 1, '楼主屏蔽与分类屏蔽必须命中，白名单那条保留')
    assert.strictEqual(sent.length, 1)
    assert.ok(sent[0].html.includes('楼主帖二'), 'zhanxianlouzhu 白名单不得被误删')
    assert.ok(!sent[0].html.includes('楼主帖一'))
    assert.ok(!sent[0].html.includes('好价商品'))
  } finally { cleanup(dir) }
})

checkAsync('v3.566 没有入队快照的旧条目按不判处理（不误删）', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7081, { title: '9.9找搭子' })], { baseUrl: BASE })
    // 模拟升级前入队的旧条目：删掉 match 快照
    const statePath = path.join(dir, 'batch.state.json')
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    for (const entry of state.items) delete entry.match
    fs.writeFileSync(statePath, JSON.stringify(state))
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true)
    assert.strictEqual(result.count, 1, '旧条目缺快照时不得被重判误删')
    assert.strictEqual(sent.length, 1)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 规则文件损坏：跳过重匹配并留告警（同一告警只打一次）', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, logs } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7091), mkRaw(7092)], { baseUrl: BASE })
    fs.writeFileSync(path.join(dir, 'filter-rules.json'), '{not json', { mode: 0o600 })
    const first = await runtime.flush({ manual: true })
    assert.strictEqual(first.sent, true, '损坏时 fail-open：照原样发送')
    assert.strictEqual(first.count, 2)
    const warns = () => logs.filter((line) => line.includes('重匹配跳过')).length
    assert.strictEqual(warns(), 1, '损坏时要有告警')
    runtime.enqueue([mkRaw(7093, { title: '新入队一条' })], { baseUrl: BASE })
    await runtime.maybeFlush()
    assert.strictEqual(warns(), 1, '同一告警每 runtime 只打一次，不能每轮刷')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 非法正则的规则文件按 App 口径判损坏（fail-open 不删条目）', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7095, { title: '9.9找搭子' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '[' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true, 'App 判 corrupt 的文件，重判也判 corrupt → 不删条目')
    assert.strictEqual(result.count, 1)
    assert.ok(sent[0].html.includes('9.9找搭子'))
  } finally { cleanup(dir) }
})

checkAsync('v3.566 没有覆盖文件按代码默认层运行：不重判、不刷告警', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, logs } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    const recent = Math.floor((Date.now() - 3600000) / 1000)
    runtime.enqueue([mkRaw(7096, { title: '新号帖', louzhuregtime: recent }), mkRaw(7097)], { baseUrl: BASE })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true)
    assert.strictEqual(result.count, 2, '没有覆盖文件时按默认层运行、不重判（否则默认 pingbitime=5 会拦掉新号帖）')
    assert.ok(!logs.some((line) => line.includes('重匹配跳过')), '没有覆盖文件是正常默认态，不得当不可用告警')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 部分被拦后重算 quietSuppressed：07:00 后的新条目不得被当补发发出去', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    let NOW = T(3, 30)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: cfg })
    runtime.enqueue([mkRaw(7098, { title: '9.9找搭子' })], { baseUrl: BASE })
    assert.strictEqual((await runtime.maybeFlush()).reason, 'quiet')
    assert.strictEqual(runtime.status().quietSuppressed, true)
    NOW = T(7, 5)
    runtime.enqueue([mkRaw(7099, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, false, '夜里那条被拦掉后，07:00 后入队的条目不该被当 07:00 补发立刻发')
    assert.strictEqual(runtime.status().pending, 1)
    assert.strictEqual(runtime.status().quietSuppressed, false)
    assert.strictEqual(sent.length, 0)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 快照字段与整体预算有上限（防状态超 32MiB）', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    const big = '食'.repeat(5000)
    runtime.enqueue([mkRaw(7101, {
      title: big,
      content: big,
      louzhu: big,
      catename: big,
      catename_legacy: big,
      cate_names: Array.from({ length: 50 }, (_, i) => `分类${i}${big}`),
      subcate_names: Array.from({ length: 50 }, (_, i) => `子类${i}${big}`)
    })], { baseUrl: BASE })
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'batch.state.json'), 'utf8'))
    const match = state.items[0].match
    assert.ok(match && typeof match === 'object')
    assert.ok(JSON.stringify(match).length <= 256, `快照序列化后不得超过 256 字符，实际 ${JSON.stringify(match).length}`)
    assert.ok(typeof match.content !== 'string' || match.content.length <= 1024)
    assert.ok(!Array.isArray(match.cate_names) || match.cate_names.length <= 8)
    assert.ok(runtime.status().stateFatal !== true)
    // 形态不对的字段（数组形态的 louzhu、字符串形态的 louzhuregtime、大数字时间戳）也不能撑破上限
    runtime.enqueue([mkRaw(7102, {
      title: '抽纸 24包 29.9元',
      content: 'x',
      louzhu: Array.from({ length: 8 }, () => '楼主'.repeat(40)),
      louzhuregtime: 'R'.repeat(300),
      catename: '食品'.repeat(80)
    })], { baseUrl: BASE })
    const state2 = JSON.parse(fs.readFileSync(path.join(dir, 'batch.state.json'), 'utf8'))
    const m2 = state2.items[1].match
    assert.ok(!Array.isArray(m2.louzhu), 'louzhu 只收字符串')
    assert.ok(JSON.stringify(m2).length <= 256, `异常形态字段也不得超过 256，实际 ${JSON.stringify(m2).length}`)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 --status 的待发数与实发同口径（按当前规则只读重判，报 blocked）', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7102, { title: '9.9找搭子' }), mkRaw(7103, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const st = runtime.status()
    assert.strictEqual(st.pending, 1, '状态页不能把将被拦下的条目算进待发')
    assert.strictEqual(st.blocked, 1)
    assert.strictEqual(runtime.status().pending, 1, 'status 只读，不得改状态')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 只有 content_html 的条目不得被正文规则误删', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7104, { title: '普通帖子', content: undefined, content_html: '<p>9.9找搭子超值</p>' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '', pingbineirong: '找搭子' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, true, 'App 入队判定只看 content，重判不得拿 content_html 派生文本删条目')
    assert.strictEqual(result.count, 1)
    assert.strictEqual(sent.length, 1)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 正文规则按原文判定（digest 剥掉重复标题前缀也不漏）', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7101, { title: '9.9找搭子超值好物推荐', content: '9.9找搭子超值好物推荐 详细说明' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '', pingbineirong: '好物推荐' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.sent, false, '入队判定会拦的正文词，重判也必须拦下')
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(runtime.status().pending, 0)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 登记时间规则（pingbitime）在重判时生效', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([
      mkRaw(7111, { title: '新号帖', louzhuregtime: Date.now() - 2 * 86400000 }),
      mkRaw(7112, { title: '老号帖', louzhuregtime: Date.now() - 100 * 86400000 })
    ], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '', pingbineirong: '', pingbitime: '5' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.count, 1, '注册不足 5 天的帖子要被重判拦下，老号保留')
    assert.ok(sent[0].html.includes('老号帖'))
    assert.ok(!sent[0].html.includes('新号帖'))
  } finally { cleanup(dir) }
})

checkAsync('v3.566 --flush-now --preview 只读重判：pending/blocked 与状态文件一致不变', async () => {
  const dir = tmpDir()
  try {
    const env = { XBK_BATCH_DIR: dir, XBK_CACHE_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const rt = Batch.createRuntime({ dir, env: {}, now: () => Date.now(), log: () => {} })
    rt.writeConfig({ enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 })
    rt.enqueue([mkRaw(7121, { title: '9.9找搭子' }), mkRaw(7122, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const statePath = path.join(dir, 'batch.state.json')
    const before = fs.readFileSync(statePath, 'utf8')
    const out = await runCli(['--flush-now', '--preview'], env)
    assert.strictEqual(out.code, 0, out.stdout + out.stderr)
    const json = JSON.parse(out.stdout)
    assert.strictEqual(json.preview, true)
    assert.strictEqual(json.pending, 1, '预览按重判后的队列报数')
    assert.strictEqual(json.blocked, 1)
    assert.strictEqual(json.chunks[0].count, 1)
    assert.strictEqual(fs.readFileSync(statePath, 'utf8'), before, '预览不得改动状态文件')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 静默窗口之前（00:10–01:00）部分被拦不得打补发标记', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    let NOW = T(0, 10)
    const { runtime, sent } = mkRuntime(dir, { now: () => NOW, config: cfg })
    runtime.enqueue([mkRaw(7131, { title: '9.9找搭子' }), mkRaw(7132, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    NOW = T(0, 40)
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const result = await runtime.maybeFlush()
    assert.strictEqual(result.sent, false, '静默窗口之前不补发，必须等时间窗口')
    assert.strictEqual(runtime.status().quietSuppressed, false)
    assert.strictEqual(runtime.status().pending, 1)
    assert.strictEqual(sent.length, 0)
  } finally { cleanup(dir) }
})

checkAsync('v3.566 status 在夜里条目被拦后不报 quiet-end', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    let NOW = T(3, 30)
    const { runtime } = mkRuntime(dir, { now: () => NOW, config: cfg })
    runtime.enqueue([mkRaw(7135, { title: '9.9找搭子' })], { baseUrl: BASE })
    await runtime.maybeFlush()
    NOW = T(7, 5)
    runtime.enqueue([mkRaw(7136, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const st = runtime.status()
    assert.strictEqual(st.pending, 1)
    assert.strictEqual(st.blocked, 1)
    assert.strictEqual(st.quietSuppressed, false, '夜里那条被拦后剩下的 07:05 条目不带补发标记')
    assert.notStrictEqual(st.nextReason, 'quiet-end')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 关键词白名单（zkt_gjc）收紧后重判也生效', async () => {
  const dir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7143, { title: '抽纸超值装 29.9元' }), mkRaw(7144, { title: '9.9找搭子' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '', pingbineirong: '' })
    runtime.setFilterContext({ keyword: { zkt_gjc: '超值' } })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.count, 1, '当前白名单不命中的条目不继续留着')
    assert.ok(sent[0].html.includes('抽纸超值装'))
  } finally { cleanup(dir) }
})

checkAsync('v3.566 规则文件按 XBK_CACHE_DIR 读（与批处理目录分开时也生效）', async () => {
  const batchDir = tmpDir()
  const cacheDir = tmpDir()
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    let sends = 0
    const runtime = Batch.createRuntime({
      dir: batchDir,
      env: { XBK_CACHE_DIR: cacheDir },
      now: () => T(9, 10),
      log: () => {},
      send: async () => { sends += 1 }
    })
    runtime.writeConfig(cfg)
    runtime.enqueue([mkRaw(7145, { title: '9.9找搭子' }), mkRaw(7146, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    writeFilterRulesFile(cacheDir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const result = await runtime.flush({ manual: true })
    assert.strictEqual(result.count, 1, '规则要去 XBK_CACHE_DIR 找，不是批处理目录')
    assert.strictEqual(sends, 1)
  } finally { cleanup(batchDir); cleanup(cacheDir) }
})

checkAsync('v3.566 落盘失败：不发送、回滚内存、磁盘保持原队列（error 带原因）', async () => {
  const dir = tmpDir()
  const realRename = fs.renameSync
  try {
    const cfg = { enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 }
    const { runtime, sent } = mkRuntime(dir, { now: () => T(9, 10), config: cfg })
    runtime.enqueue([mkRaw(7151, { title: '9.9找搭子' }), mkRaw(7152, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const statePath = path.join(dir, 'batch.state.json')
    fs.renameSync = (from, to) => {
      if (to === statePath) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
      return realRename(from, to)
    }
    let result
    try {
      result = await runtime.maybeFlush()
    } finally {
      fs.renameSync = realRename
    }
    assert.strictEqual(result.sent, false, '被拦条目没落盘就不能继续发')
    assert.strictEqual(result.reason, 'state-write-failed')
    assert.ok(result.error, '要带 error，CLI/App 才能按失败处理')
    assert.strictEqual(sent.length, 0)
    const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    assert.strictEqual(onDisk.items.length, 2, '磁盘上还是原队列')
    assert.strictEqual(runtime.status().pending, 1, '内存已回滚（仍按 2 条原队列，重判后剩 1 条）')
    // 直接验内存队列：删掉规则后手动 flush，回滚到位应发 2 条（没回滚只会剩 1 条）
    fs.unlinkSync(path.join(dir, 'filter-rules.json'))
    const second = await runtime.flush({ manual: true })
    assert.strictEqual(second.count, 2, '失败后内存队列仍是原 2 条（已回滚）')
  } finally { fs.renameSync = realRename; cleanup(dir) }
})

checkAsync('v3.566 全部被拦时 --tick 仍会进 maybeFlush 把被拦条目移出队列', async () => {
  const dir = tmpDir()
  try {
    const env = { XBK_BATCH_DIR: dir, XBK_CACHE_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const rt = Batch.createRuntime({ dir, env: {}, now: () => Date.now(), log: () => {} })
    rt.writeConfig({ enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 })
    rt.enqueue([mkRaw(7161, { title: '9.9找搭子' }), mkRaw(7162, { title: '10.9找搭子' })], { baseUrl: BASE })
    writeFilterRulesFile(dir, { pingbibiaoti: '找搭子', pingbineirong: '' })
    const out = await runCli(['--tick', '--json'], env)
    assert.strictEqual(out.code, 0, out.stdout + out.stderr)
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'batch.state.json'), 'utf8'))
    assert.strictEqual(onDisk.items.length, 0, '全被拦也要真正移出队列（不能因 pending=0 早退）')
  } finally { cleanup(dir) }
})

checkAsync('v3.566 preview 如实报 recheckSkipped（missing 静默 / unavailable 告警）', async () => {
  const dir = tmpDir()
  try {
    const env = { XBK_BATCH_DIR: dir, XBK_CACHE_DIR: dir, XBK_BATCH_SEND_MODULE: path.join(__dirname, 'test_support', 'batch-fake-sender.js') }
    const rt = Batch.createRuntime({ dir, env: {}, now: () => Date.now(), log: () => {} })
    rt.writeConfig({ enabled: true, timeEnabled: true, timeMinutes: 120, countEnabled: false, hourlyEnabled: false, earlyStartMinute: 0, earlyEndMinute: 0 })
    rt.enqueue([mkRaw(7171, { title: '9.9找搭子' }), mkRaw(7172, { title: '抽纸 24包 29.9元' })], { baseUrl: BASE })
    const statePath = path.join(dir, 'batch.state.json')
    const before = fs.readFileSync(statePath, 'utf8')
    const missing = await runCli(['--flush-now', '--preview'], env)
    assert.strictEqual(missing.code, 0, missing.stdout + missing.stderr)
    const jm = JSON.parse(missing.stdout)
    assert.strictEqual(jm.recheckSkipped, 'missing')
    assert.strictEqual(jm.pending, 2)
    assert.strictEqual(jm.blocked, 0)
    assert.ok(!/⚠️ 预览未重判/.test(missing.stderr), '没有覆盖文件是正常默认形态，不告警')
    fs.writeFileSync(path.join(dir, 'filter-rules.json'), '{not json', { mode: 0o600 })
    const broken = await runCli(['--flush-now', '--preview'], env)
    assert.strictEqual(broken.code, 0, broken.stdout + broken.stderr)
    const jb = JSON.parse(broken.stdout)
    assert.strictEqual(jb.recheckSkipped, 'unavailable')
    assert.strictEqual(jb.pending, 2, '规则损坏时按 fail-open 全量预览')
    assert.ok(/⚠️ 预览未重判/.test(broken.stderr), '规则损坏要告警')
    assert.strictEqual(fs.readFileSync(statePath, 'utf8'), before, '预览不得改状态文件')
  } finally { cleanup(dir) }
})

// ==================== 汇总 ====================
;(async () => {
  for (const c of asyncCases) {
    try {
      await c.fn()
      passed += 1
    } catch (e) {
      failed += 1
      failures.push(`${c.name} :: ${e.message}`)
    }
  }
  // v3.551 #7：门禁收尾必须干净——每个用例自己 cleanup，漏掉的在这里判红并补删（否则会在仓库根
  // 留下未跟踪的 .tmp-batch-*，污染 git status）。
  if (tmpDirs.size > 0) {
    failed += 1
    failures.push(`⑭-7 收尾：${tmpDirs.size} 个 .tmp-batch-* 临时目录未清理（${[...tmpDirs].join(',')}）`)
    for (const leftover of [...tmpDirs]) cleanup(leftover)
  }
  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`)
  for (const f of failures) console.log(`  ❌ ${f}`)
  process.exit(failed > 0 ? 1 : 0)
})().catch((err) => {
  console.error(`异步用例汇总失败：${(err && err.stack) || err}`)
  process.exit(1)
})
