'use strict'

// xbk_app.js 单元套件（报告/状态簇）：进程内调用 createApp() 返回对象上的
// _isValidReportDate / _normalizeReportState / _loadReportState /
// _blankReportState / _safeCounter / _reportToday 纯函数与方法。
// 断言对着契约与源码意图（SYSTEM_CONTRACT.md「缓存/时间」、README「运行日报」），
// 不硬编码内部快照、不依赖真实文件系统布局与时区、不依赖 new Date() 取真实时间。

const assert = require('assert')
const path = require('path')
const crypto = require('crypto')
const os = require('os')
// 源码结构视图（S0 工具层）：源码形状/插桩判据一律走 AST，不读源码文本做子串/切片
const { loadModel } = require('./test_support/source_model')

// v3.403：日志上限在生产是 100MiB；本套件用桩 fs 造夹具，按 20MiB 注入即可覆盖同一套截尾逻辑
process.env.XBK_LOG_LIMIT_BYTES = String(20 * 1024 * 1024)
const { createApp, SIMILAR_WINDOW_MAX_BYTES, runLockPidLimit } = require('./xbk_app.js')
const LogTrim = require('./xbk_log_trim.js')

// FIFO 子进程探针的统一口径（与 test_filter_store.js 一致）：外部 timeout 15s 强杀判挂死，
// 子进程内部「及时返回」判据 10 秒。硬杀含 node 启动 + require xbk_app.js 的成本，3~8 秒
// 在负载尖峰下会把「慢」误判成「挂死」；只给余量，不丢「挂死必判红」语义。
const FIFO_TIMEOUT_MS = 15000
const FIFO_RETURN_MAX_MS = 10000
// 异步用例的默认墙上界（可经 XBK_TEST_CASE_TIMEOUT_MS 覆盖）：单用例 await 永不返回时
// 在秒级判失败并继续，不让整套件被一条挂死用例拖到 CI step timeout。
const CASE_TIMEOUT_MS = Math.max(1000, Number(process.env.XBK_TEST_CASE_TIMEOUT_MS) || 20000)

let passed = 0
let failed = 0
// 声明数（C5-004）：每注册一条用例（同步 check / 异步 checkAsync）就 +1，与「结算数 passed+failed」
// 对账。asyncChecks 曾靠「for…of 读活数组」顺带跑到 drain 之后注册的用例，一旦 drain 前移或
// 注册前出现真正的异步等待，那些用例会静默不跑且没有任何计数能看出来。
let declared = 0
const failures = []

// 跳过机制：仅用于「在 Stryker 插桩沙箱里没有意义」的源码形状断言（见 sourceShapeGuard）。
// 跳过单独计数，不混进 passed——否则等于把没跑的用例记成通过。
let skipped = 0
const skips = []
function skip (name, why) {
  skipped += 1
  skips.push(`${name} :: ${why}`)
  return 'skip'
}

function check (name, fn) {
  declared += 1
  try {
    if (fn() === 'skip') return
    passed++
  } catch (e) {
    failed++
    failures.push(`${name} :: ${e.message}`)
  }
}

// Stryker 沙箱里被变异文件的源码会被插桩（每个表达式包成 stryMutAct_/stryCov_ 调用），
// 源码形状断言（数命中次数、比对片段）在那里必然失真：实测 'runs', 'total' 1→0、
// fs.openSync(lockPath, 'wx') 2→0（run 41253679046 的 dry run 红）。
// 这类断言守护的是「实现只剩一份」，属评审期红线，只在未插桩的运行（本地 / 单测 / 门禁）里有意义。
//
// 判据走 AST 的**被调名集合**（test_support/source_model 的 loadModel().calls），不再读源码文本找
// 'stryMutAct_' 子串：格式化、注释里出现同名字样都不再影响这个判定，而「有插桩调用」本身仍是
// 结构事实（插桩把表达式包成一次调用，名字带 stryMutAct_/stryCov_ 前缀）。
function sourceShapeGuard (file, name) {
  const instrumented = [...loadModel(file).calls].some(call =>
    call.startsWith('stryMutAct_') || call.startsWith('stryCov_'))
  return instrumented ? skip(name, 'Stryker 沙箱内源码已插桩，源码形状断言不适用') : null
}

// ── 源码形状断言的 AST 基座（S0 起一律数结构，不数文本）────────────────────
// 下面几条用例守的是「只剩一份实现 / 调用点只有 N 处 / 某个名字不得再出现」这类**结构**不变式。
// 用正则在源码文本里数形态会被排版影响（probe-format-coupling：`(` 后多一个空格就全红），
// 而注释里写一遍同样的片段又会假绿。判据换成 AST 上的被调名 / 标识符 / 字面量 / 赋值形态。
function walkAst (node, visit) {
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') return
  visit(node)
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue
    const value = node[key]
    if (Array.isArray(value)) value.forEach(child => walkAst(child, visit))
    else if (value && typeof value === 'object') walkAst(value, visit)
  }
}

// 收集满足条件的节点（顺序 = 源码顺序）
function collectNodes (node, predicate) {
  const found = []
  walkAst(node, candidate => { if (predicate(candidate)) found.push(candidate) })
  return found
}

const isIdentifier = (node, name) => !!node && node.type === 'Identifier' && node.name === name

// 成员路径（a.b.c / this.a）：只认非计算成员，其它形态返回 null（表达不了就不猜）
function memberPathOf (node) {
  if (!node) return null
  if (node.type === 'Identifier') return node.name
  if (node.type === 'ThisExpression') return 'this'
  if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return null
  const base = memberPathOf(node.object)
  return base ? base + '.' + node.property.name : null
}

const isCallTo = (node, path) => !!node && node.type === 'CallExpression' && memberPathOf(node.callee) === path

// 字面量取值：字符串/数字/布尔字面量、无插值模板、以及模板里的静态片段（`'wx'`、`0o600`、`{Html内容}`）
function literalValueOf (node) {
  if (!node) return undefined
  if (node.type === 'Literal') return node.value
  if (node.type === 'TemplateElement') return node.value.cooked
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis.map(q => q.value.cooked).join('')
  return undefined
}

// 对象字面量/类字段里的静态键名
const propertyKeyOf = (prop) => (prop && prop.key ? (prop.key.name !== undefined ? prop.key.name : prop.key.value) : undefined)

// 按名字取对象字面量里的方法（_updateChannelHealth 这类）；找不到返回 null，由调用方断言（不静默当 0）
function findMethodFunction (ast, name) {
  const hits = collectNodes(ast, node =>
    (node.type === 'Property' || node.type === 'MethodDefinition') && propertyKeyOf(node) === name && node.value &&
    (node.value.type === 'FunctionExpression' || node.value.type === 'ArrowFunctionExpression'))
  return hits.length ? hits[0].value : null
}

// 桩：fs / readSafeTextResult 全部由本文件控制，不触碰真实缓存目录
const stub = { exists: false, readResult: { status: 'missing', text: '' }, readCalls: 0, lastMax: null }

function makeApp (over = {}) {
  stub.exists = false
  stub.readResult = { status: 'missing', text: '' }
  stub.readCalls = 0
  stub.lastMax = null
  return createApp({
    Config: Object.assign({}, over.Config),
    // num：与生产 Utils 同口径的最小实现（S7 起 createApp 内部的条件请求旋钮解析要走 Utils.num）
    Utils: Object.assign({ safeErrorText: (e, d) => String((e && e.message) || d), num: (v, d) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d) }, over.Utils),
    Formatter: {},
    RuleEngine: {},
    FilterEngine: {},
    MessageStore: Object.assign({}, over.MessageStore),
    // 过滤规则存储层：默认桩只覆盖 run() 用到的两个入口，避免既有单测因缺依赖而抛错。
    // 真正的「两轮生效 / 损坏降级」回归用例用专用 harness 注入真实 FilterStore（见文件末尾）。
    FilterStore: over.FilterStore || {
      loadFilterRules: () => ({ filter: {}, keyword: { zkt_gjc: '' }, source: 'default', revision: 0, degraded: false, lastGoodUsed: false }),
      writeAppliedSnapshot: () => true,
      readAppliedSnapshot: () => ({ status: 'missing' })
    },
    Network: over.Network || {},
    Pusher: {},
    fs: Object.assign({ existsSync: () => stub.exists }, over.fs),
    path,
    crypto,
    readSafeTextResult: (p, max) => { stub.readCalls++; stub.lastMax = max; return stub.readResult },
    writeAtomic: over.writeAtomic || (() => true),
    isRegularOrMissing: over.isRegularOrMissing || (() => true),
    STATE_TEXT_MAX_BYTES: 262144,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: null,
    RE2_WARN_STATE_FILE: '',
    RE2_MISSING_WARNING: '',
    summarizeError: () => '',
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => null,
    PKG_VERSION: '0.0.0',
    trimTrailingSlashes: (s) => s,
    compileUserRegex: () => {}
  })
}

const app = makeApp()
const blank = { date: '', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }

function withCapture (level, fn) {
  const orig = console[level]
  const msgs = []
  console[level] = (...a) => msgs.push(a.map(String).join(' '))
  try {
    return { value: fn(), msgs }
  } finally {
    console[level] = orig
  }
}

// ===== _isValidReportDate：正则形状 / 界内 / 闰年 / 月天数表 =====
const validDates = [
  '',
  '2024-01-01',
  '2024-01-31',
  '2024-12-31',
  '2024-02-29',
  '2000-02-29',
  '1900-02-28',
  '2023-02-28',
  '0001-01-01',
  '9999-12-31',
  '2024-04-30',
  '2024-06-30',
  '2024-09-30',
  '2024-11-30'
]
for (const v of validDates) {
  check(`_isValidReportDate(${JSON.stringify(v)}) === true`, () => {
    assert.strictEqual(app._isValidReportDate(v), true, `${JSON.stringify(v)} 应合法`)
  })
}

const invalidDates = [
  [null, '非字符串 null 必须为假'],
  [undefined, '非字符串 undefined 必须为假'],
  [20240101, '数字必须为假（typeof 守卫）'],
  [{}, '对象必须为假'],
  ['2024-1-01', '月份必须两位（\\d{2} 形状）'],
  ['2024-01-1', '日必须两位（\\d{2} 形状）'],
  ['24-01-01', '年份必须四位（\\d{4} 形状）'],
  ['2024/01/01', '分隔符必须为 -'],
  ['2024-01-01 ', '尾部空格必须为假'],
  ['x2024-01-01', '首部垃圾必须为假'],
  ['2024-13-01', 'month 13 越界'],
  ['2024-00-01', 'month 0 越界'],
  ['2024-01-00', 'day 0 越界'],
  ['2024-01-32', 'day 32 越界'],
  ['2024-04-31', '4 月只有 30 天'],
  ['2024-06-31', '6 月只有 30 天'],
  ['2024-09-31', '9 月只有 30 天'],
  ['2024-11-31', '11 月只有 30 天'],
  ['2023-02-29', '平年无 2/29'],
  ['1900-02-29', '1900 非闰年（100 倍数且非 400 倍数）'],
  ['2100-02-29', '2100 非闰年'],
  ['2024-02-30', '2 月不存在 30 日'],
  ['0000-01-01', 'year 0 越界']
]
for (const [v, why] of invalidDates) {
  check(`_isValidReportDate(${JSON.stringify(v)}) === false（${why}）`, () => {
    assert.strictEqual(app._isValidReportDate(v), false, `${JSON.stringify(v)} 应非法`)
  })
}

check('_isValidReportDate 拒绝 String 对象/带 toString 的对象（typeof 守卫不可省）', () => {
  // 杀 typeof value !== 'string' 守卫被整体短路掉的变异体（正则 exec 会 ToString 强转）
  assert.strictEqual(app._isValidReportDate(Object('2024-01-01')), false, 'String 对象不是字符串')
  assert.strictEqual(app._isValidReportDate({ toString: () => '2024-01-01' }), false, 'toString 可伪造日期也必须为假')
})

// ===== _blankReportState：8 个字段与 0 初值的精确形状 =====
check('_blankReportState 返回 7 个计数器全 0 且 date 为空的精确对象', () => {
  assert.deepStrictEqual(app._blankReportState(), blank)
})

// ===== _safeCounter：非负安全整数白名单，其余一律 0 =====
check('_safeCounter 接受 0 / 正整数 / 数字字符串 / MAX_SAFE_INTEGER', () => {
  assert.strictEqual(app._safeCounter(0), 0)
  assert.strictEqual(app._safeCounter(5), 5)
  assert.strictEqual(app._safeCounter('7'), 7)
  assert.strictEqual(app._safeCounter(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER)
})
check('_safeCounter 拒绝负数 / 小数 / 超安全整数 / 布尔 / 非数字', () => {
  assert.strictEqual(app._safeCounter(-1), 0)
  assert.strictEqual(app._safeCounter(1.5), 0)
  assert.strictEqual(app._safeCounter(Number.MAX_SAFE_INTEGER + 1), 0)
  assert.strictEqual(app._safeCounter(true), 0)
  assert.strictEqual(app._safeCounter(false), 0)
  assert.strictEqual(app._safeCounter('abc'), 0)
  assert.strictEqual(app._safeCounter(null), 0)
  assert.strictEqual(app._safeCounter(undefined), 0)
  assert.strictEqual(app._safeCounter(Infinity), 0)
  assert.strictEqual(app._safeCounter(Number.NaN), 0)
})
check('_safeCounter(Symbol) 返回 0 而不抛 TypeError', () => {
  assert.strictEqual(app._safeCounter(Symbol('x')), 0)
})

// ===== _normalizeReportState：形状归一 =====
for (const bad of [null, undefined, 42, 'text', true]) {
  check(`_normalizeReportState(${String(bad)}) 归一为空累计`, () => {
    assert.deepStrictEqual(app._normalizeReportState(bad), blank)
  })
}
check('_normalizeReportState 数组（含自建属性）归一为空累计', () => {
  const arr = [1, 2]
  arr.date = '2024-01-01'
  arr.runs = 9
  assert.deepStrictEqual(app._normalizeReportState(arr), blank)
})
check('_normalizeReportState 逐字段走 _safeCounter 且未知键被丢弃', () => {
  const got = app._normalizeReportState({
    date: '2024-01-01',
    runs: '5',
    total: -1,
    dedup: 1.5,
    filtered: true,
    pushed: Infinity,
    failed: 'x',
    truncated: Number.MAX_SAFE_INTEGER,
    extra: 'ignored'
  })
  assert.deepStrictEqual(got, {
    date: '2024-01-01',
    runs: 5,
    total: 0,
    dedup: 0,
    filtered: 0,
    pushed: 0,
    failed: 0,
    truncated: Number.MAX_SAFE_INTEGER
  })
})
check('_normalizeReportState date 非字符串归为空串', () => {
  assert.strictEqual(app._normalizeReportState({ date: 5 }).date, '')
  assert.strictEqual(app._normalizeReportState({ date: '2024-01-01' }).date, '2024-01-01')
})
check('_normalizeReportState 缺失计数器补 0（不保留 undefined）', () => {
  assert.deepStrictEqual(app._normalizeReportState({}), blank)
})
check('_normalizeReportState 无 pending 键时不凭空造 pending', () => {
  assert.strictEqual('pending' in app._normalizeReportState({ runs: 1 }), false)
})
check('_normalizeReportState pending 为对象时逐字段归一', () => {
  const got = app._normalizeReportState({ date: '2024-01-02', pending: { runs: '2', total: -5, pushed: 3 } })
  assert.deepStrictEqual(got.pending, { date: '', runs: 2, total: 0, dedup: 0, filtered: 0, pushed: 3, failed: 0, truncated: 0 })
  assert.strictEqual(got.date, '2024-01-02')
})
check('_normalizeReportState pending 为其它真值时保留占位并 console.warn 告警', () => {
  for (const p of ['x', 5, true, [1]]) {
    const rows = withCapture('warn', () => app._normalizeReportState({ pending: p }))
    assert.strictEqual(rows.msgs.length, 1, `pending=${JSON.stringify(p)} 必须大声告警一次`)
    assert.ok(/pending/.test(rows.msgs[0]), '告警正文必须点名 pending 字段')
    assert.deepStrictEqual(rows.value.pending, blank, 'pending 占位应为空累计')
  }
})
check('_normalizeReportState pending 为 null/缺失时不告警且不设 pending', () => {
  for (const p of [null, undefined]) {
    const rows = withCapture('warn', () => app._normalizeReportState({ pending: p }))
    assert.strictEqual(rows.msgs.length, 0, 'falsy pending 不应告警')
    assert.strictEqual('pending' in rows.value, false)
  }
})
check('_normalizeReportState 每次返回独立对象（不共享 blank 引用）', () => {
  const a = app._normalizeReportState(null)
  const b = app._normalizeReportState(null)
  assert.notStrictEqual(a, b)
  a.runs = 99
  assert.strictEqual(b.runs, 0)
})

// ===== _loadReportState：读状态文件各分支 =====
const P = '/stub/report.state'

check('_loadReportState 文件缺失 ⇒ 空累计，且以 STATE_TEXT_MAX_BYTES 读文件', () => {
  const a = makeApp()
  stub.readResult = { status: 'missing', text: '' }
  assert.deepStrictEqual(a._loadReportState(P), blank)
  assert.strictEqual(stub.readCalls, 1)
  assert.strictEqual(stub.lastMax, 262144)
})

check('_loadReportState 合法文件 ⇒ 归一后的状态', () => {
  const a = makeApp()
  stub.readResult = { status: 'ok', text: JSON.stringify({ date: '2024-01-02', runs: 1, total: 10, dedup: 2, filtered: 3, pushed: 4, failed: 5, truncated: 6 }) }
  assert.deepStrictEqual(a._loadReportState(P), { date: '2024-01-02', runs: 1, total: 10, dedup: 2, filtered: 3, pushed: 4, failed: 5, truncated: 6 })
})

check('_loadReportState 合法文件 + 合法 pending ⇒ pending 只归一 7 个计数器（date 不继承）', () => {
  const a = makeApp()
  stub.readResult = { status: 'ok', text: JSON.stringify({ date: '2024-01-02', runs: 0, pending: { date: '2024-01-01', total: 7 } }) }
  const got = a._loadReportState(P)
  assert.deepStrictEqual(got.pending, { date: '', runs: 0, total: 7, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 })
})

check('_loadReportState 合法文件且 date 缺省/为空串 ⇒ 照常返回（不跳过）', () => {
  const a = makeApp()
  stub.readResult = { status: 'ok', text: JSON.stringify({ runs: 1 }) }
  assert.strictEqual(a._loadReportState(P).runs, 1)
  stub.readResult = { status: 'ok', text: JSON.stringify({ date: '', runs: 2 }) }
  assert.strictEqual(a._loadReportState(P).runs, 2)
})

// 损坏/形状异常 ⇒ null（跳过本轮以保留原文件），并 loud 告警
const corruptTexts = [
  ['not json', 'JSON 解析失败'],
  ['{', '不完整 JSON'],
  ['[]', '顶层数组'],
  ['null', '顶层 null'],
  ['5', '顶层数字'],
  ['"x"', '顶层字符串'],
  ['{"date":"2024-13-01"}', 'date 非法（月 13）'],
  ['{"date":"2024-02-30"}', 'date 非法（2/30）'],
  ['{"date":5}', 'date 非字符串'],
  ['{"runs":-1}', 'runs 为负'],
  ['{"runs":1.5}', 'runs 非整数'],
  ['{"runs":"3"}', 'runs 为字符串'],
  ['{"total":null}', 'total 为 null'],
  ['{"pending":"x"}', 'pending 非对象'],
  ['{"pending":[]}', 'pending 为数组'],
  ['{"pending":{"runs":-1}}', 'pending 计数器为负'],
  ['{"pending":{"dedup":1.5}}', 'pending 计数器非整数']
]
for (const [text, why] of corruptTexts) {
  check(`_loadReportState 损坏状态（${why}）⇒ null 且跳过本轮、告警`, () => {
    const a = makeApp()
    stub.readResult = { status: 'ok', text }
    const rows = withCapture('error', () => a._loadReportState(P))
    assert.strictEqual(rows.value, null, '损坏时必须跳过更新以保留原文件')
    assert.ok(rows.msgs.length >= 1, '必须 console.error 告警')
    assert.ok(rows.msgs.join(' ').includes('跳过本次日报更新'), '告警须说明跳过本轮更新')
  })
}

// 每个字段名都必须被逐字段校验（杀掉把字段名字面量换成 '' / 别的名字的 StringLiteral 变异体）
for (const k of ['runs', 'total', 'dedup', 'filtered', 'pushed', 'failed', 'truncated']) {
  check(`_loadReportState 顶层字段 ${k} 为负 ⇒ null（字段名硬校验）`, () => {
    const a = makeApp()
    stub.readResult = { status: 'ok', text: JSON.stringify({ [k]: -1 }) }
    const rows = withCapture('error', () => a._loadReportState(P))
    assert.strictEqual(rows.value, null, `${k} 为负必须判损坏`)
  })
  check(`_loadReportState pending.${k} 为负 ⇒ null（字段名硬校验）`, () => {
    const a = makeApp()
    stub.readResult = { status: 'ok', text: JSON.stringify({ pending: { [k]: -1 } }) }
    const rows = withCapture('error', () => a._loadReportState(P))
    assert.strictEqual(rows.value, null, `pending.${k} 为负必须判损坏`)
  })
}

check('_loadReportState 读取非 missing 失败（超限/错误）⇒ null 且不重置累计', () => {
  for (const status of ['too-large', 'error', 'denied']) {
    const a = makeApp()
    stub.readResult = { status, text: '' }
    const rows = withCapture('error', () => a._loadReportState(P))
    assert.strictEqual(rows.value, null, `${status} 时不得返回空累计（会静默清账）`)
    assert.ok(rows.msgs.join(' ').includes('跳过本次日报更新'), '告警须说明跳过本轮更新')
  }
})

check('_loadReportState 内存状态已持久化但文件消失 ⇒ 丢弃内存并重新读（空累计）', () => {
  const a = makeApp()
  a._reportMemoryStateByPath.set(P, { state: { date: '2024-01-05', runs: 9 }, persisted: true })
  stub.exists = false
  stub.readResult = { status: 'missing', text: '' }
  assert.deepStrictEqual(a._loadReportState(P), blank)
  assert.strictEqual(a._reportMemoryStateByPath.has(P), false)
  assert.strictEqual(stub.readCalls, 1)
})

check('_loadReportState 内存状态已持久化且文件在 ⇒ 直接用内存状态（不读文件）', () => {
  const a = makeApp()
  a._reportMemoryStateByPath.set(P, { state: { date: '2024-01-05', runs: '9' }, persisted: true })
  stub.exists = true
  assert.strictEqual(a._loadReportState(P).runs, 9)
  assert.strictEqual(stub.readCalls, 0)
})

check('_loadReportState 内存状态未持久化且文件缺失 ⇒ 保留内存状态', () => {
  const a = makeApp()
  a._reportMemoryStateByPath.set(P, { state: { date: '2024-01-05', runs: 9 }, persisted: false })
  stub.exists = false
  assert.strictEqual(a._loadReportState(P).runs, 9)
  assert.strictEqual(a._reportMemoryStateByPath.has(P), true)
  assert.strictEqual(stub.readCalls, 0)
})

// ===== _reportToday：日报日界固定 Asia/Shanghai（与进程 TZ 无关） =====
check('_reportToday 用 Asia/Shanghai 日界，UTC 20:00 已跨到次日', () => {
  const RealDate = Date
  const FIXED = RealDate.UTC(2024, 2, 15, 20, 0, 0) // 2024-03-15T20:00Z = 上海 2024-03-16 04:00
  class FakeDate extends RealDate {
    constructor (...a) { if (a.length === 0) super(FIXED); else super(...a) }
    static now () { return FIXED }
  }
  let got
  global.Date = FakeDate
  try {
    got = makeApp()._reportToday()
  } finally {
    global.Date = RealDate
  }
  assert.strictEqual(got, '2024-03-16', '日界必须是 Asia/Shanghai（UTC 20:00 已进入上海次日）')
  assert.notStrictEqual(got, '2024-03-15', '不得使用 UTC/本地日界')
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(got), '格式必须为 sv-SE 的 YYYY-MM-DD')
})

// ============================================================
// 追加：日志/状态写入簇（_writeRunLog / _warnLowDisk / _writeState /
// _persistReportState / _writeTextAtomic / _isRegularOrMissing / _localStamp）
// 全部经注入桩控制 fs / Utils / Config / MessageStore：不碰真实磁盘、真实余量、
// 真实文件系统布局；时钟口径用固定时刻或相对偏移。
// ============================================================
const CACHE_DIR = '/vcache'
const LOG_PATH = path.join(CACHE_DIR, 'run.log')
const LOCK_PATH = LOG_PATH + '.lock'
const KEEP = 10 * 1024 * 1024
const LIMIT = 20 * 1024 * 1024

function makeLogFs (over = {}) {
  const rec = { append: [], open: [], write: [], read: [], close: [], unlink: [], stat: [] }
  const tailBuf = over.tail === undefined ? null : Buffer.from(over.tail, 'utf8')
  // C1-020：锁文件的真实内容（writeSync 写进去的 pid:start 令牌）。释放路径要靠读回它来证明
  // 「锁仍是本进程的」——桩不模拟这一点，令牌校验就永远不会被这些既有用例执行到。
  let lockText = ''
  // fd → 打开路径：_writeRunLog 改为「openSync('a+') + writeSync + fstatSync/readSync 同一个 fd」后，
  // 桩靠这张表把日志 fd 上的写入仍按 append 语义记录（[路径, 文本, 'utf8']），
  // 既有「整行落盘」断言都断言路径与内容，不必跟着实现细节改写。
  const fdPaths = new Map()
  const stub = {
    existsSync: () => true,
    openSync (p, flag) {
      rec.open.push([p, flag])
      const fd = over.openSync
        ? over.openSync(p, flag)
        : (String(p).endsWith('.week') ? 9 : (flag === 'a+' ? 6 : 7))
      fdPaths.set(fd, p)
      return fd
    },
    // 日志 fd 上的写入按 (fd, data, off, len) 处理：_writeRunLog 把 out 转 Buffer 后循环写到写满，
    // 桩必须按字节切片记录并返回本次实际写入量。over.writeSync 可注入短写/零写（回归用例用），
    // 返回值口径与 fs.writeSync 一致（写入字节数）；锁 fd 的写入仍按原样记成 [fd, 文本]。
    writeSync (fd, data, off, len) {
      const target = fdPaths.get(fd)
      if (typeof target === 'string' && (target.endsWith('.log') || target.endsWith('.ndjson'))) {
        if (over.appendThrows) throw new Error('append 失败')
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
        const start = off === undefined ? 0 : off
        const want = len === undefined ? buf.length - start : len
        const w = over.writeSync ? over.writeSync({ fd, buf, start, want }) : want
        if (!(w > 0)) return w
        rec.append.push([target, buf.toString('utf8', start, start + w), 'utf8'])
        return w
      }
      rec.write.push([fd, String(data)])
      lockText = String(data)
      return Buffer.byteLength(String(data))
    },
    fstatSync (fd) {
      if (over.fstatThrows) throw new Error('fstat 失败')
      return { size: over.size === undefined ? 0 : over.size, mtimeMs: over.mtimeMs === undefined ? Date.now() : over.mtimeMs, isFile: () => true }
    },
    readFileSync (p) {
      if (over.readFileSync) return over.readFileSync(p)
      return lockText
    },
    appendFileSync (p, data, enc) {
      if (over.appendThrows) throw new Error('append 失败')
      rec.append.push([p, String(data), enc])
    },
    statSync (p) {
      rec.stat.push(p)
      if (over.statThrows) throw new Error('stat 失败')
      return { size: over.size === undefined ? 0 : over.size, mtimeMs: over.mtimeMs === undefined ? Date.now() : over.mtimeMs }
    },
    readSync (fd, buf, off, len, pos) {
      rec.read.push([fd, len, pos, buf.length])
      // 位置感知的虚拟文件：size 字节里，尾部 tail.length 字节是 over.tail，其余填 'A'（无换行）。
      // 截尾扫描的起点是 size-KEEP、方向向后（窗口内找不到换行再向前回退），
      // 忽略 pos 的桩会让扫描读到错误的内容。
      const size = over.size === undefined ? 0 : over.size
      buf.fill(0x41, off, off + len)
      if (over.newlineAt !== undefined && over.newlineAt >= pos && over.newlineAt < pos + len) {
        buf[off + over.newlineAt - pos] = 0x0a
      }
      if (tailBuf) {
        const tailStart = size - tailBuf.length
        const from = Math.max(pos, tailStart)
        const to = Math.min(pos + len, tailStart + tailBuf.length)
        if (to > from) tailBuf.copy(buf, off + (from - pos), from - tailStart, to - tailStart)
      }
      return len
    },
    closeSync (fd) { rec.close.push(fd) },
    unlinkSync (p) { rec.unlink.push(p) }
  }
  return { rec, stub, fdPaths }
}

function makeUtils (over = {}) {
  return Object.assign({
    safeErrorText: (e, d) => String((e && e.message) || d),
    num: (v, d) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d),
    diskSpace: () => null,
    truncateUtf16: (s, n) => s.slice(0, n)
  }, over)
}

function makeLogApp (opts = {}) {
  const cap = []
  const app = makeApp({
    Config: opts.Config,
    MessageStore: opts.MessageStore || {
      cacheDir: CACHE_DIR,
      _getTombstoneProcessStart: () => 42,
      _isTombstoneLockProcessAlive: () => false
    },
    fs: opts.rec ? opts.rec.stub : undefined,
    writeAtomic: opts.writeAtomic || ((p, t) => { cap.push([p, t]); return opts.writeOk === undefined ? true : opts.writeOk }),
    isRegularOrMissing: opts.isRegularOrMissing,
    Utils: makeUtils(opts.Utils)
  })
  return { app, cap, rec: opts.rec ? opts.rec.rec : null }
}

function withFixedNow (now, fn) {
  const RN = Date.now
  Date.now = () => now
  try { return fn() } finally { Date.now = RN }
}

// ----- _isRegularOrMissing / _writeTextAtomic：薄封装透传 -----
check('_isRegularOrMissing 透传注入实现（true/false 两侧）', () => {
  let flag = true
  const { app } = makeLogApp({ isRegularOrMissing: () => flag })
  assert.strictEqual(app._isRegularOrMissing('/x'), true)
  flag = false
  assert.strictEqual(app._isRegularOrMissing('/x'), false)
})

check('_writeTextAtomic 透传 (path,text,"缓存文件") 并原样返回 writeAtomic 结果', () => {
  const args = []
  let ret = true
  const { app } = makeLogApp({ writeAtomic: (p, t, label) => { args.push([p, t, label]); return ret } })
  assert.strictEqual(app._writeTextAtomic('/f.json', 'TXT'), true)
  assert.deepStrictEqual(args, [['/f.json', 'TXT', '缓存文件']])
  ret = false
  assert.strictEqual(app._writeTextAtomic('/f.json', 'TXT'), false)
})

check('_writeTextAtomic writeAtomic 抛错 ⇒ 返回 false 不冒泡', () => {
  const { app } = makeLogApp({ writeAtomic: () => { throw new Error('boom') } })
  assert.strictEqual(app._writeTextAtomic('/f.json', 'TXT'), false)
})

// ----- _writeState：类型守卫 / 序列化异常 / 透传 -----
check('_writeState 非对象入参 ⇒ 精确告警 + 拒绝写入（kind 口径）', () => {
  for (const [v, kind] of [[undefined, 'undefined'], [null, 'null'], [42, 'number'], ['s', 'string']]) {
    const { app, cap } = makeLogApp()
    const r = withCapture('warn', () => app._writeState('/p/state.json', v))
    assert.strictEqual(r.value, false, `${kind} 必须拒绝`)
    assert.deepStrictEqual(r.msgs, [`_writeState: state 必须是非空对象, 实际为 ${kind}, 拒绝写入 /p/state.json`])
    assert.strictEqual(cap.length, 0, `${kind} 不得落盘`)
  }
})

check('_writeState 数组（typeof object）⇒ 同样拒绝，kind=array', () => {
  const { app, cap } = makeLogApp()
  const r = withCapture('warn', () => app._writeState('/p/state.json', [1, 2]))
  assert.strictEqual(r.value, false)
  assert.deepStrictEqual(r.msgs, ['_writeState: state 必须是非空对象, 实际为 array, 拒绝写入 /p/state.json'])
  assert.strictEqual(cap.length, 0)
})

check('_writeState 序列化异常（循环引用）⇒ error 告警 + false，不调用 writeAtomic', () => {
  const { app, cap } = makeLogApp()
  const cyc = {}; cyc.self = cyc
  const r = withCapture('error', () => app._writeState('/p/state.json', cyc))
  assert.strictEqual(r.value, false)
  assert.strictEqual(r.msgs.length, 1)
  assert.ok(r.msgs[0].startsWith('状态序列化失败 /p/state.json:'), r.msgs[0])
  assert.strictEqual(cap.length, 0)
})

check('_writeState 正常 ⇒ 落盘 JSON.stringify(state) 文本，返回值透传', () => {
  const { app, cap } = makeLogApp({ writeOk: false })
  assert.strictEqual(app._writeState('/p/s.json', { a: 1 }), false)
  assert.deepStrictEqual(cap, [['/p/s.json', '{"a":1}']])
})

// ----- _localStamp：固定 Asia/Shanghai 口径 -----
check('_localStamp 固定 UTC 时刻 ⇒ Asia/Shanghai 文本（不是 UTC/进程本地口径）', () => {
  const RealDate = Date
  const FIXED = RealDate.UTC(2024, 2, 15, 20, 0, 0)
  class FakeDate extends RealDate {
    constructor (...a) { if (a.length === 0) super(FIXED); else super(...a) }
    static now () { return FIXED }
  }
  let got
  global.Date = FakeDate
  try { got = makeLogApp({ Config: {} }).app._localStamp() } finally { global.Date = RealDate }
  assert.strictEqual(got, '2024-03-16 04:00:00')
  assert.notStrictEqual(got, '2024-03-15 20:00:00')
})

// ----- _writeRunLog：拒绝非普通文件 / 文件名净化 -----
check('_writeRunLog 非普通文件 ⇒ error 告警、拒绝追加、不抛（主流程不受影响）', () => {
  const rec = makeLogFs()
  const { app } = makeLogApp({ rec, isRegularOrMissing: () => false })
  const r = withCapture('error', () => app._writeRunLog('x\n'))
  assert.strictEqual(r.value, undefined)
  assert.deepStrictEqual(r.msgs, [`拒绝写入非普通运行日志文件 ${LOG_PATH}`])
  assert.strictEqual(rec.rec.append.length, 0)
  assert.strictEqual(rec.rec.open.length, 0)
})

check('_writeRunLog filename 含路径分隔 ⇒ 回退 run.log（防 ../ 逃逸）', () => {
  const rec = makeLogFs()
  const seen = []
  const { app } = makeLogApp({ rec, isRegularOrMissing: (p) => { seen.push(p); return true } })
  app._writeRunLog('l\n', '../evil.log')
  assert.deepStrictEqual(seen, [LOG_PATH])
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'l\n', 'utf8']])
})

check('_writeRunLog 合法基名保留：filter-diagnostics.ndjson', () => {
  const rec = makeLogFs()
  const { app } = makeLogApp({ rec })
  app._writeRunLog('l\n', 'filter-diagnostics.ndjson')
  assert.deepStrictEqual(rec.rec.append, [[path.join(CACHE_DIR, 'filter-diagnostics.ndjson'), 'l\n', 'utf8']])
})

check('C1-028 _writeRunLog 只认白名单日志名：push.json 不得被当成日志追加（判重缓存会变坏 JSON）', () => {
  const rec = makeLogFs()
  const seen = []
  const { app } = makeLogApp({ rec, isRegularOrMissing: (p) => { seen.push(p); return true } })
  const r = withCapture('error', () => app._writeRunLog('{"x":1}\n', 'push.json'))
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, '{"x":1}\n', 'utf8']],
    '越界基名必须回退 run.log——追加进 push.json 会让判重缓存读侧判坏、原件被隔离、全量重推')
  assert.deepStrictEqual(seen, [LOG_PATH], '落盘目标只能是白名单里的日志文件')
  assert.ok(r.msgs.some((m) => m.includes('拒绝写入非白名单日志文件 push.json')),
    `越界必须点名告警（否则日志行凭空换位置）：${JSON.stringify(r.msgs)}`)
})

// ----- _writeRunLog：锁语义 / 清理 / 失败静默 -----
check('_writeRunLog 正常追加：默认 run.log、utf8、锁令牌 pid:start、锁清理', () => {
  const rec = makeLogFs()
  const { app } = makeLogApp({ rec })
  app._writeRunLog('hello\n')
  assert.deepStrictEqual(rec.rec.open, [[LOCK_PATH, 'wx'], [LOG_PATH, 'a+']],
    '日志只开一个追加 fd（a+），不得再按路径开 r+')
  assert.deepStrictEqual(rec.rec.write, [[7, `${process.pid}:42`]])
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'hello\n', 'utf8']])
  assert.deepStrictEqual(rec.rec.close, [6, 7], '先关日志 fd、再关锁 fd')
  assert.deepStrictEqual(rec.rec.unlink, [LOCK_PATH])
})

// 回归（P1）：旧实现 appendFileSync 内部循环写到写满；改成单 fd 后若忽略 writeSync 返回值，
// 短写会静默丢尾部字节、run.log 落半行。下面两条用来钉住「循环写满」与「零写不死循环」。
check('_writeRunLog 短写（首次只写 3 字节）⇒ 循环补满，拼接后仍是完整行（回退成单次 writeSync 必红）', () => {
  let calls = 0
  const rec = makeLogFs({
    writeSync: ({ want }) => {
      calls += 1
      // 第一次只落前 3 个字符，第二次写满剩余：模拟真实 fd 的部分写（短写）
      return calls === 1 ? Math.min(3, want) : want
    }
  })
  const { app } = makeLogApp({ rec })
  app._writeRunLog('hello world\n')
  assert.strictEqual(calls, 2, `短写后必须再写一次补满（单次 writeSync 实现只有 1 次）：${calls}`)
  const parts = rec.rec.append.map((a) => a[1])
  assert.deepStrictEqual(parts, ['hel', 'lo world\n'], '必须按短写返回值分片续写，不得整行重写或丢弃')
  assert.strictEqual(parts.join(''), 'hello world\n', '拼接后必须是完整行（不能因为短写落半行）')
  assert.strictEqual(parts.join('').length, 12, '完整行 12 字符，一个字节都不能少')
})

check('_writeRunLog writeSync 恒返回 0 ⇒ 立即放弃（有限次、不挂死）、不抛给调用方', () => {
  let calls = 0
  const rec = makeLogFs({ writeSync: () => { calls += 1; return 0 } })
  const { app } = makeLogApp({ rec })
  const r = withCapture('error', () => app._writeRunLog('hello world\n'))
  assert.strictEqual(r.value, undefined, '外层 catch 必须吞掉（日志写失败不得中断推送）')
  assert.ok(calls <= 3, `零写必须立刻放弃，实际调用 ${calls} 次（无上限的重试会让进程挂死）`)
  assert.strictEqual(rec.rec.append.length, 0, '零写不得被记成已落盘')
  assert.ok(rec.rec.close.includes(6), '日志 fd 仍必须在 finally 里关掉')
})

check('_writeRunLog 锁异常（EACCES）⇒ fail-open 仅追加；超限也不截尾（不得误当持锁）', () => {
  const e = new Error('x'); e.code = 'EACCES'
  const rec = makeLogFs({ openSync: (p, flag) => { if (flag === 'wx') throw e; return 8 }, size: 2 * LIMIT, tail: 'IGNORED' })
  const { app, cap } = makeLogApp({ rec })
  app._writeRunLog('data\n')
  assert.deepStrictEqual(rec.rec.append.map((a) => a[1]), ['data\n'])
  assert.deepStrictEqual(rec.rec.open.map((o) => o[1]), ['wx', 'a+'], '无锁时只开追加 fd，不得开读写截尾 fd')
  assert.strictEqual(rec.rec.read.length, 0)
  assert.strictEqual(cap.length, 0)
  assert.strictEqual(rec.rec.unlink.length, 0)
  assert.deepStrictEqual(rec.rec.close, [8], '只关本函数打开的日志 fd，锁没拿到就没有锁 fd 可关')
})

check('_writeRunLog 陈旧锁且持有进程已退出 ⇒ 抢占 unlink 后重试成功', () => {
  let n = 0
  const rec = makeLogFs({
    openSync: () => { if (n++ === 0) { const e = new Error('busy'); e.code = 'EEXIST'; throw e } return 7 },
    mtimeMs: Date.now() - 20000
  })
  const { app } = makeLogApp({ rec })
  app._writeRunLog('a\n')
  assert.strictEqual(rec.rec.unlink.length, 2)
  assert.strictEqual(rec.rec.unlink[0], LOCK_PATH)
  assert.strictEqual(rec.rec.open.length, 3) // wx 首试(抛) + wx 重试 + 日志 a+
  assert.strictEqual(rec.rec.append.length, 1)
})

check('_writeRunLog 陈旧锁但持有进程仍存活 ⇒ 不抢占，退避重试成功', () => {
  let n = 0
  const rec = makeLogFs({
    openSync: () => { if (n++ === 0) { const e = new Error('busy'); e.code = 'EEXIST'; throw e } return 7 },
    mtimeMs: Date.now() - 20000
  })
  const { app } = makeLogApp({ rec, MessageStore: { cacheDir: CACHE_DIR, _getTombstoneProcessStart: () => 42, _isTombstoneLockProcessAlive: () => true } })
  app._writeRunLog('a\n')
  assert.deepStrictEqual(rec.rec.unlink, [LOCK_PATH])
  assert.strictEqual(rec.rec.append.length, 1)
})

check('_writeRunLog 新鲜锁（mtime 未超龄）⇒ 查 mtime 后退避重试，不抢占', () => {
  let n = 0
  const rec = makeLogFs({
    openSync: () => { if (n++ === 0) { const e = new Error('busy'); e.code = 'EEXIST'; throw e } return 7 },
    mtimeMs: Date.now()
  })
  const { app } = makeLogApp({ rec })
  app._writeRunLog('a\n')
  assert.strictEqual(rec.rec.unlink.length, 1)
  assert.strictEqual(rec.rec.stat.length, 1, '只查锁文件 mtime；日志长度改走 fstat(fd)，不再按路径 stat')
  assert.strictEqual(rec.rec.append.length, 1)
})

check('_writeRunLog 追加失败 ⇒ 静默吞掉、不截尾，锁仍被清理', () => {
  const rec = makeLogFs({ appendThrows: true, size: 2 * LIMIT })
  const { app, cap } = makeLogApp({ rec })
  assert.strictEqual(app._writeRunLog('x\n'), undefined)
  assert.strictEqual(cap.length, 0)
  assert.deepStrictEqual(rec.rec.unlink, [LOCK_PATH])
  assert.deepStrictEqual(rec.rec.close, [6, 7], '日志 fd 与锁 fd 都必须关闭')
})

check('_writeRunLog 追加后 fstatSync 失败 ⇒ 静默，锁清理不跳过', () => {
  const rec = makeLogFs({ fstatThrows: true })
  const { app } = makeLogApp({ rec })
  app._writeRunLog('x\n')
  assert.strictEqual(rec.rec.append.length, 1)
  assert.deepStrictEqual(rec.rec.unlink, [LOCK_PATH])
})

// N1 回归（与 _updateChannelHealth 的 mutRuntimeError 同源）：锁 fd 落在 stdio 区（0/1/2）时绝不 close。
// 旧实现把「未取得锁」编码成 -1，哨兵被 UnaryOperator 改成 +1 后 finally 的 closeSync(1) 会直接关掉
// stdout，测试进程崩成 RuntimeError；且 stdio 已被外部关闭时 openSync 本就会返回 0/1/2 这样的真 fd。
// 这里用 closeSync 观察器把「关 stdio」变成可断言的失败，正常追加与追加抛错（异常路径）两条都要守住。
check('_writeRunLog 锁 fd 落在 stdio（0/1/2）⇒ 不 close，锁文件仍清理（含异常路径）', () => {
  for (const fd of [0, 1, 2]) {
    for (const appendThrows of [false, true]) {
      const rec = makeLogFs({ openSync: (p, flag) => (flag === 'wx' ? fd : 8), appendThrows })
      const { app } = makeLogApp({ rec })
      app._writeRunLog('x\n')
      const tag = `fd=${fd} appendThrows=${appendThrows}`
      assert.deepStrictEqual(rec.rec.close, [8], `${tag}: 不得 close stdio（只关本函数打开的日志 fd），实际 close：${rec.rec.close.join(',')}`)
      assert.deepStrictEqual(rec.rec.unlink, [LOCK_PATH], `${tag}: 锁文件必须清理（漏删会让后续轮次一直被旧锁挡住）`)
    }
  }
})

// ----- R2-1：周标记写入只依赖注入 fs 的**能力子集** -----
// R1-1 的实现直接读注入对象的 constants、无条件调 fstatSync：单测桩（makeLogFs）没有这两样，
// 读 constants 那一步抛的 TypeError 穿出 _writeWeekMarker 后被 _writeRunLog 最外层 catch 静默吞掉，
// 于是「每行日志都走无标记分支」的桩环境下所有 append 变成空数组（test_app_unit 28 例红）。
// 下面两条分别钉住「缺能力不炸」与「能力齐了必须用 node:fs 的真常量 + 只关自己的 fd」。
check('R2-1 _writeWeekMarker 容忍注入 fs 的能力子集：缺 writeFileSync 就不开 fd、不抛、不误报，日志照常追加', () => {
  const rec = makeLogFs() // 该桩无 constants / writeFileSync（fstatSync 只服务日志 fd），能力不齐就不开周标记
  const { app } = makeLogApp({ rec })
  const r = withCapture('warn', () => app._writeRunLog('x\n'))
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'x\n', 'utf8']],
    '整行日志必须照常落盘（能力缺失若抛穿，append 会变成空数组）')
  assert.deepStrictEqual(rec.rec.open, [[LOCK_PATH, 'wx'], [LOG_PATH, 'a+']],
    '能力不足时不得去开周标记：没有 fstat/writeFileSync 就无法排除「把周键写进 FIFO/设备」')
  const markerWarns = r.msgs.filter((m) => m.includes('日志周标记'))
  assert.deepStrictEqual(markerWarns, [], `能力缺失不是运行故障，不得告警：${JSON.stringify(r.msgs)}`)
})

check('R2-1 能力齐备 ⇒ 周标记用 node:fs 常量非阻塞写当周键并只关自己的 fd（不是锁 fd）', () => {
  const nodeFs = require('node:fs')
  const LogArchive = require('./scripts/log-archive.js')
  const markerWrites = []
  const markerFlags = []
  const rec = makeLogFs({
    openSync: (p, flag) => {
      if (p === LOG_PATH + '.week') { markerFlags.push(flag); return 9 }
      return flag === 'wx' ? 7 : 8
    }
  })
  // 同步补上桩缺失的两项能力：fstat 复核 + 按 fd 写。真实 node:fs 恒有它们，桩只实现被调用到的部分。
  rec.stub.fstatSync = (fd) => ({ isFile: () => fd === 9 })
  rec.stub.writeFileSync = (fd, data, opts) => { markerWrites.push([fd, String(data), opts && opts.encoding]) }
  const { app } = makeLogApp({ rec })
  const t0 = 1700000000000
  withFixedNow(t0, () => app._writeRunLog('x\n'))
  assert.deepStrictEqual(markerWrites, [[9, LogArchive.weekRange(t0).key, 'utf8']],
    '无标记时必须把当周键写进 <log>.week')
  assert.strictEqual(markerFlags.length, 1, '只开一次周标记')
  const flags = markerFlags[0]
  for (const name of ['O_WRONLY', 'O_CREAT', 'O_TRUNC', 'O_NONBLOCK', 'O_NOFOLLOW']) {
    const bit = nodeFs.constants[name]
    assert.strictEqual(flags & bit, bit, `flags 必须含 ${name}（常量只能取 node:fs，不得读注入对象）`)
  }
  assert.deepStrictEqual(rec.rec.close, [9, 8, 7],
    `只关「本函数 open 成功的周标记 fd」「日志 fd」与锁 fd 各一次，实际：${JSON.stringify(rec.rec.close)}`)
})

// ----- R2-2：周标记写失败告警必须 60s 限频（与相邻的归档失败告警同口径） -----
// 标记写不进去时 readMarker 恒返回空串 ⇒ 每次 _writeRunLog 都重试并再告警；一轮 19 个调用点、
// 控制台 auto-run 每 5 秒一轮，不限频就是同一条文案刷屏。旧实现每次调用一条 WARN。
function markerFailFs (err) {
  const rec = makeLogFs({
    openSync: (p, flag) => {
      if (String(p).endsWith('.week')) throw err
      return flag === 'wx' ? 7 : 8
    }
  })
  // 让桩具备「写标记所需的全部能力」，但 open 一定失败：测的是告警限频，不是能力探测。
  rec.stub.fstatSync = () => ({ isFile: () => true })
  rec.stub.writeFileSync = () => {}
  return rec
}

check('R2-2 周标记连续写失败 ⇒ 60s 内只 1 条告警，窗口到期后再出第 2 条', () => {
  const rec = markerFailFs(Object.assign(new Error('marker is a fifo'), { code: 'ENXIO' }))
  const { app } = makeLogApp({ rec })
  const t0 = 1700000000000
  const r = withFixedNow(t0, () => withCapture('warn', () => {
    for (let i = 0; i < 5; i++) app._writeRunLog(`l${i}\n`)
  }))
  const warns = r.msgs.filter((m) => m.includes('日志周标记写入失败'))
  assert.strictEqual(warns.length, 1, `连续 5 次写失败只出 1 条告警（旧实现 5 条）：${JSON.stringify(r.msgs)}`)
  assert.ok(warns[0].includes('run.log.week'), `告警必须点名标记路径：${warns[0]}`)
  assert.strictEqual(rec.rec.append.length, 5, '标记写失败不得影响日志本体（每行都要落盘）')
  const r2 = withFixedNow(t0 + 59999, () => withCapture('warn', () => app._writeRunLog('edge\n')))
  assert.strictEqual(r2.msgs.filter((m) => m.includes('日志周标记写入失败')).length, 0, '窗口内（差 1ms）不得重复告警')
  const r3 = withFixedNow(t0 + 60000, () => withCapture('warn', () => app._writeRunLog('again\n')))
  assert.strictEqual(r3.msgs.filter((m) => m.includes('日志周标记写入失败')).length, 1, '60s 窗口到期后必须再告警一次')
})

check('R2-2 限频按标记路径分键：两条日志同时写失败各告警一次，交替不互相刷新', () => {
  const rec = markerFailFs(new Error('EACCES'))
  const { app } = makeLogApp({ rec })
  const t0 = 1700000000000
  const r = withFixedNow(t0, () => withCapture('warn', () => {
    for (let i = 0; i < 3; i++) {
      app._writeRunLog('a\n')
      app._writeRunLog('b\n', 'filter-diagnostics.ndjson')
    }
  }))
  const warns = r.msgs.filter((m) => m.includes('日志周标记写入失败'))
  assert.strictEqual(warns.length, 2, `两条日志各自一条窗口（单槽位会被来回覆盖成 6 条）：${JSON.stringify(r.msgs)}`)
  assert.ok(warns[0].includes('run.log.week'), `第一条必须点名 run.log.week：${warns[0]}`)
  assert.ok(warns[1].includes('filter-diagnostics.ndjson.week'), `第二条必须点名诊断日志的标记：${warns[1]}`)
})

check('R2-2 「不是普通文件」分支同样限频：连续 3 次只 1 条告警', () => {
  const rec = makeLogFs()
  rec.stub.fstatSync = () => ({ isFile: () => false })
  rec.stub.writeFileSync = () => { throw new Error('不应写进非普通文件') }
  const { app } = makeLogApp({ rec })
  const t0 = 1700000000000
  const r = withFixedNow(t0, () => withCapture('warn', () => {
    for (let i = 0; i < 3; i++) app._writeRunLog('x\n')
  }))
  const warns = r.msgs.filter((m) => m.includes('日志周标记不是普通文件'))
  assert.strictEqual(warns.length, 1, `同一标记的同一故障只留一条：${JSON.stringify(r.msgs)}`)
})

// ----- _writeRunLog：ERROR 行只截 errMsg 段 -----
check('_writeRunLog ERROR 行超 512 ⇒ 仅 errMsg 段截到 512，前缀与尾换行保留', () => {
  const rec = makeLogFs()
  const seen = []
  const { app } = makeLogApp({ rec, Utils: { truncateUtf16: (s, n) => { seen.push([s, n]); return s.slice(0, n) } } })
  app._writeRunLog('2024-01-01 00:00:00 ERROR ' + 'E'.repeat(600) + '\n')
  assert.deepStrictEqual(seen, [['E'.repeat(600), 512]])
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, '2024-01-01 00:00:00 ERROR ' + 'E'.repeat(512) + '\n', 'utf8']])
})

check('_writeRunLog ERROR 行恰好 512 字符 ⇒ 不截断（> 而非 >=）', () => {
  const rec = makeLogFs()
  let calls = 0
  const { app } = makeLogApp({ rec, Utils: { truncateUtf16: (s) => { calls++; return s } } })
  const line = ' ERROR ' + 'M'.repeat(505)
  assert.strictEqual(line.length, 512)
  app._writeRunLog(line)
  assert.strictEqual(calls, 0)
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, line, 'utf8']])
})

check('_writeRunLog ERROR 在行首 ⇒ 前缀仍取完整 7 字符分隔符（errSep>=0）', () => {
  const rec = makeLogFs()
  const { app } = makeLogApp({ rec })
  app._writeRunLog(' ERROR ' + 'N'.repeat(600))
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, ' ERROR ' + 'N'.repeat(512), 'utf8']])
})

check('_writeRunLog 多个 " ERROR " ⇒ 按首个分隔（indexOf 而非 lastIndexOf）', () => {
  const rec = makeLogFs()
  const { app } = makeLogApp({ rec })
  app._writeRunLog('A ERROR ' + 'X'.repeat(600) + ' ERROR ' + 'Y'.repeat(10))
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'A ERROR ' + 'X'.repeat(512), 'utf8']])
})

check('_writeRunLog 非 ERROR 长行 ⇒ 完全不截断', () => {
  const rec = makeLogFs()
  let calls = 0
  const { app } = makeLogApp({ rec, Utils: { truncateUtf16: (s) => { calls++; return s } } })
  const line = '2024-01-01 00:00:00 WARN ' + 'W'.repeat(600)
  app._writeRunLog(line)
  assert.strictEqual(calls, 0)
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, line, 'utf8']])
})

// ----- C1-006 回归：整批 NDJSON 必须逐条整行写入，不得被「ERROR 行截断」启发式截出半行 -----
check('_writeFilterDiagnostics 一批 13 条（含含 " ERROR " 的记录）⇒ 13 行完整 JSON，末行不得截断成非法 JSON', () => {
  const rec = makeLogFs()
  const { app } = makeLogApp({ rec, Config: { diagnostics: { filterLog: { enabled: true } } } })
  const records = [{
    type: 'run',
    at: '2026-10-28 10:00:00',
    total: 13,
    dedup: 0,
    filtered: 3,
    passed: 10,
    byReason: { 'keyword.pingbibiaoti': 3 },
    detailCount: 12
  }]
  for (let i = 1; i <= 12; i++) {
    records.push({
      type: 'item',
      id: `diag-${i}`,
      title: i === 3 ? `第3条线报 ERROR ${'E'.repeat(80)}` : `第${i}条线报标题${'标'.repeat(20)}`,
      decision: 'filtered',
      reason: { stage: 'keyword', kind: 'block', configKey: 'pingbibiaoti' }
    })
  }
  app._writeFilterDiagnostics(records)
  assert.strictEqual(rec.rec.append.length, 1, '整批诊断应一次追加')
  const text = rec.rec.append[0][1]
  assert.ok(text.endsWith('\n'), '整批必须以换行结尾（NDJSON 逐行）')
  const lines = text.split('\n').slice(0, -1)
  assert.strictEqual(lines.length, records.length,
    `${records.length} 条记录必须写出 ${records.length} 行（实际 ${lines.length} 行，末行长度 ${(lines[lines.length - 1] || '').length}）`)
  lines.forEach((line, index) => {
    assert.doesNotThrow(() => JSON.parse(line), `第 ${index + 1} 行必须是完整合法 JSON，实际尾部：${line.slice(-40)}`)
  })
  assert.deepStrictEqual(JSON.parse(lines[2]), records[2], '含 " ERROR " 的记录必须原样整条写入（不得截掉 errMsg 之后的 JSON 结构）')
})

// ----- _writeRunLog：超 20MiB 截尾到 10MiB 且按换行对齐 -----
check('_writeRunLog size === LIMIT ⇒ 不截尾（严格大于），但必须照常追加', () => {
  const rec = makeLogFs({ size: LIMIT, tail: 'IGNORED' })
  const { app, cap } = makeLogApp({ rec })
  app._writeRunLog('l\n')
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'l\n', 'utf8']], '边界大小不得静默丢行')
  assert.strictEqual(rec.rec.read.length, 0)
  assert.strictEqual(cap.length, 0)
})

check('_writeRunLog size > 1MiB ⇒ 从 size-KEEP 扫描换行，只写回保留段', () => {
  const head = 'H'.repeat(1000) + '\n'
  const rest = 'T'.repeat(KEEP - head.length)
  const rec = makeLogFs({ size: 2 * LIMIT, tail: head + rest })
  const { app, cap } = makeLogApp({ rec })
  app._writeRunLog('l\n')
  const lastRead = rec.rec.read[rec.rec.read.length - 1]
  assert.deepStrictEqual(lastRead, [6, rest.length, 2 * LIMIT - rest.length, rest.length],
    '扫描定位后只读保留段（最后一个换行之后）')
  assert.ok(rec.rec.read.length > 1, '换行在 10MiB 窗口之外时必须先向前扫描')
  assert.deepStrictEqual(rec.rec.open.map((o) => o[1]), ['wx', 'a+'])
  assert.deepStrictEqual(cap, [[LOG_PATH, rest]])
})

check('_writeRunLog 整份文件无换行 ⇒ 放弃截尾、不写半行、原文件保留并告警', () => {
  const tail = 'N'.repeat(100)
  const rec = makeLogFs({ size: 2 * LIMIT, tail })
  const { app, cap } = makeLogApp({ rec })
  const t0 = 1700000000000
  const r = withFixedNow(t0, () => withCapture('warn', () => app._writeRunLog('l\n')))
  assert.deepStrictEqual(cap, [], '不得写回任何内容——写 trimmed 等于把窗口起点的半行当成新文件头（丢一半 + 首行残缺）')
  assert.deepStrictEqual(rec.rec.open.map((o) => o[1]), ['wx', 'a+'], '仍要读尾部尝试截尾')
  assert.ok(r.msgs.some((m) => m.includes('截尾放弃') && m.includes(LOG_PATH)),
    `放弃截尾必须 WARN 并点名文件：${JSON.stringify(r.msgs)}`)
  assert.strictEqual(app._logRotateBackoffByPath.get(LOG_PATH), t0 + 60 * 1000, '放弃后必须对这条日志退避 60s（否则每次追加都重读 10MiB）')
})

check('_writeRunLog 一条日志的截尾退避不影响另一条白名单日志', () => {
  const rec = makeLogFs({ size: 2 * LIMIT, tail: 'N'.repeat(100) })
  const origFstat = rec.stub.fstatSync
  rec.stub.fstatSync = (fd) => {
    if (rec.fdPaths.get(fd) === LOG_PATH) return origFstat(fd)
    return { size: 0, mtimeMs: Date.now(), isFile: () => true }
  }
  const { app, rec: calls } = makeLogApp({ rec })
  const t0 = 1700000000000
  withFixedNow(t0, () => {
    app._writeRunLog('a\n') // run.log：整份无换行 ⇒ 只给 run.log 设退避
    app._writeRunLog('diag\n', 'filter-diagnostics.ndjson')
  })
  const diagPath = path.join(CACHE_DIR, 'filter-diagnostics.ndjson')
  assert.deepStrictEqual(calls.append[calls.append.length - 1], [diagPath, 'diag\n', 'utf8'],
    'run.log 的退避不得让 filter-diagnostics.ndjson 只回显 stdout（必须照常落盘）')
  assert.ok(app._logRotateBackoffByPath.has(LOG_PATH), 'run.log 自己的退避必须保留')
  assert.ok(!app._logRotateBackoffByPath.has(diagPath), '另一条日志不得被写入退避表')
})

check('_writeRunLog 两条日志同周归档失败 ⇒ 各自告警；交替失败不互相刷新限频', () => {
  const LogArchive = require('./scripts/log-archive.js')
  const origReadMarker = LogArchive.readMarker
  const origSeal = LogArchive.sealLog
  LogArchive.readMarker = () => '20261102-20261108'
  LogArchive.sealLog = () => { throw Object.assign(new Error('归档失败注入'), { code: 'EARCHIVE' }) }
  try {
    const rec = makeLogFs()
    const { app } = makeLogApp({ rec })
    const t0 = 1700000000000
    // 交替各 3 次：单个标量槽位会在两条日志之间来回覆盖，每次都重新告警（6 条）；
    // 按「日志路径|周键」限频时每条日志只在自己的 60s 窗口里告警一次（2 条）。
    const r = withFixedNow(t0, () => withCapture('warn', () => {
      for (let i = 0; i < 3; i++) {
        app._writeRunLog('a\n')
        app._writeRunLog('b\n', 'filter-diagnostics.ndjson')
      }
    }))
    const archiveWarns = r.msgs.filter((m) => m.includes('日志归档失败'))
    assert.strictEqual(archiveWarns.length, 2,
      `两条日志同一周交替失败必须各告警一次（旧标量槽位会 6 条都告警）：${JSON.stringify(r.msgs)}`)
    assert.ok(archiveWarns[0].includes('run.log'), `第一条必须点名 run.log：${archiveWarns[0]}`)
    assert.ok(archiveWarns[1].includes('filter-diagnostics.ndjson'), `第二条必须点名诊断日志：${archiveWarns[1]}`)
    // 窗口到期：两条日志各自的键都要重新告警（键独立存储，不会被对方吞掉）
    const r2 = withFixedNow(t0 + 60 * 1000, () => withCapture('warn', () => {
      app._writeRunLog('a\n')
      app._writeRunLog('b\n', 'filter-diagnostics.ndjson')
    }))
    assert.strictEqual(r2.msgs.filter((m) => m.includes('日志归档失败')).length, 2,
      `60s 窗口到期后每条日志都要重新告警：${JSON.stringify(r2.msgs)}`)
  } finally {
    LogArchive.readMarker = origReadMarker
    LogArchive.sealLog = origSeal
  }
})

check('_writeRunLog 最后换行在 10MiB 窗口之外 ⇒ 流式重写，不整轮放弃', () => {
  // 20MiB 文件：最后换行在 9MiB，之后 11MiB 没有换行。旧实现只看尾部 10MiB ⇒ 判「无换行」放弃；
  // 新实现继续向前找到 9MiB 的换行，保留段 > KEEP，走流式重写。
  const size = 20 * 1024 * 1024 + 100
  const rec = makeLogFs({ size, tail: 'Z'.repeat(10 * 1024 * 1024 + 100), newlineAt: 9 * 1024 * 1024 })
  const { app, cap } = makeLogApp({ rec })
  const rewrites = []
  app._rewriteLogFrom = (p, from) => { rewrites.push([p, from]); return true }
  app._writeRunLog('l\n')
  assert.deepStrictEqual(rewrites, [[LOG_PATH, 9 * 1024 * 1024 + 1]], '必须从最后换行之后流式重写')
  assert.deepStrictEqual(cap, [], '保留段超过 KEEP 时不得整段读进内存再原子写')
  assert.ok(!app._logRotateBackoffByPath.has(LOG_PATH), '成功截尾后必须清除这条日志的退避')
})

check('_writeRunLog 尾部多个换行 ⇒ 保留约 KEEP 字节、从换行处对齐、含最新内容', () => {
  // 8b3bd07 的回归夹具：日志总以 '\n' 结尾，旧实现取「最后一个换行之后」⇒ 只留最后一行 / 0 字节。
  const rest = 'B'.repeat(100) + '\n' + 'C'.repeat(KEEP - 102)
  const rec = makeLogFs({ size: 2 * LIMIT, tail: '\n' + rest })
  const { app, cap } = makeLogApp({ rec })
  app._writeRunLog('l\n')
  assert.strictEqual(cap.length, 1, '超限必须截尾一次')
  const kept = cap[0][1]
  assert.strictEqual(cap[0][0], LOG_PATH)
  // 保留段起点 = 夹具里 '\n' 之后的字节：读位置必须正好跨过那个换行（否则会把半行当新文件头）。
  const lastRead = rec.rec.read[rec.rec.read.length - 1]
  assert.deepStrictEqual(lastRead, [6, rest.length, 2 * LIMIT - rest.length, rest.length],
    '读起点必须是换行之后的第一个字节（从换行处对齐）')
  assert.ok(kept.length > KEEP - 1024 && kept.length <= KEEP,
    `保留段必须约为 KEEP（实际 ${kept.length}，KEEP=${KEEP}）`)
  assert.ok(!kept.startsWith('\n') && kept.startsWith('B'.repeat(100) + '\n'),
    '保留段必须从完整行开始，不能是半行')
  assert.ok(kept.endsWith('C'.repeat(1024)), '最新内容必须在保留段里（尾部不能被吃掉）')
  assert.strictEqual(kept, rest, '夹具里唯一合法的保留段就是最后换行后的整段内容')
})

check('_writeRunLog 真实文件以 \\n 结尾且超限 ⇒ 保留约 10MiB、行首对齐、不丢最新行', () => {
  // 单测桩的 writeSync（日志 fd）只记录不追加，真实场景（写一行让文件以 '\n' 结尾后再截尾）永远不出现：
  // 8b3bd07 的错误语义在桩下全绿。这里用真实临时文件走一遍完整路径。
  const rfs = require('fs')
  const { writeAtomic } = require('./xbk_storage.js')
  // 父目录用 os.tmpdir()（SonarCloud javascript:S5443：不能用 process.env.TMPDIR 之类可被外部改写的
  // 「公开可写目录」拼临时路径）。mkdtempSync 再在平台临时目录下建不可预测的独占子目录，夹具名用
  // `xbkunit-` 前缀（不落进 check-host-clean 的 `xbk-*` 过期沙箱命名空间，见文件内 C5-025 说明）。
  const dir = rfs.mkdtempSync(path.join(os.tmpdir(), 'xbkunit-trim-real-'))
  const logPath = path.join(dir, 'run.log')
  const WIDTH = 1024
  const line = 'x'.repeat(WIDTH - 1) + '\n'
  const lines = Math.ceil((11 * 1024 * 1024) / WIDTH)
  const prevLimit = process.env.XBK_LOG_LIMIT_BYTES
  try {
    const payload = line.repeat(lines)
    rfs.writeFileSync(logPath, payload)
    // 前置长度直接取已写入 payload 的字节数：不为「只取长度」单独按路径 open 一次——那次 open
    // 只用 fstatSync 取 before，close 之后还要按路径 open 读回，正是 CodeQL js/file-system-race
    // （CWE-367）眼里的 check-by-path → use-by-path 配对（alert #137：两次 open 挂在同一路径上）。
    // 这里也不能「整段只 open 一次」：_writeRunLog 走 writeAtomic 重写，可能 rename 换掉 inode，
    // 截尾前拿到的 fd 会读到旧 inode 的内容，故用写入侧已知的字节数。
    const before = Buffer.byteLength(payload)
    assert.ok(before > KEEP, `夹具必须先超过 KEEP（实际 ${before}）`)
    process.env.XBK_LOG_LIMIT_BYTES = String(10 * 1024 * 1024 + 512 * 1024) // 10.5MiB：11MiB 夹具超限
    const app = makeApp({
      fs: rfs,
      writeAtomic,
      Utils: makeUtils(),
      MessageStore: { cacheDir: dir, _getTombstoneProcessStart: () => 42, _isTombstoneLockProcessAlive: () => false }
    })
    const r = withCapture('warn', () => app._writeRunLog('LATEST-LINE-MARKER\n'))
    // CodeQL js/file-system-race（CWE-367，alert #133）修法：截尾后的长度核验与明文读回必须落在
    // 同一个 fd 上（openSync → fstatSync/readSync → finally closeSync）。旧写法先按路径 statSync
    // 取长度、再按路径 readFileSync 读同一路径，构成 check-by-path → use-by-path 的 TOCTOU 配对：
    // 两次路径解析之间文件可能被换名/替换，读回的就不是被检查的那个 inode。断言语义（长度不超过
    // KEEP、保留段约为 KEEP、首行完整、末行保留、前缀按整行丢弃）逐字保留。
    const fdAfter = rfs.openSync(logPath, 'r')
    let after = -1
    let kept = ''
    try {
      after = rfs.fstatSync(fdAfter).size
      const buf = Buffer.alloc(after)
      let got = 0
      while (got < buf.length) {
        const n = rfs.readSync(fdAfter, buf, got, buf.length - got, got)
        if (n <= 0) break
        got += n
      }
      kept = buf.toString('utf8')
    } finally {
      rfs.closeSync(fdAfter)
    }
    assert.deepStrictEqual(r.msgs.filter((m) => m.includes('日志截尾')), [], `正常截尾不得告警：${JSON.stringify(r.msgs)}`)
    assert.ok(after <= KEEP, `截尾后不得超过 KEEP（实际 ${after}）`)
    assert.ok(after > KEEP - WIDTH, `保留段必须约为 KEEP（实际 ${after}）`)
    assert.strictEqual(kept.slice(0, WIDTH - 1).includes('\n'), false, '首行必须是完整行（切点不能落在行中间）')
    assert.ok(kept.endsWith('LATEST-LINE-MARKER\n'), '最新追加的行必须保留')
    assert.strictEqual((before + 'LATEST-LINE-MARKER\n'.length - after) % WIDTH, 0,
      '丢弃的前缀必须正好是整数行（截尾从换行处对齐）')
    assert.strictEqual(rfs.readdirSync(dir).filter((f) => f.endsWith('.trim')).length, 0, '不得残留临时文件')
  } finally {
    if (prevLimit === undefined) delete process.env.XBK_LOG_LIMIT_BYTES
    else process.env.XBK_LOG_LIMIT_BYTES = prevLimit
    rfs.rmSync(dir, { recursive: true, force: true })
  }
})

// ----- 截尾定位/重写（Sourcery PRRT_kwDOT8kkjs61Mcxl）：换行在 10MiB 窗口之外 -----
check('_logTrimCut 跨块回退扫描：最后换行在 10MiB 窗口之外仍返回其结束位置', () => {
  const rfs = require('fs')
  // SonarCloud javascript:S5443（与 M8-1 同规则）：父目录用 os.tmpdir()，不再取可被外部改写的
  // process.env.TMPDIR；前缀 `xbkunit-` 见文件内 C5-025 守卫。
  const dir = rfs.mkdtempSync(path.join(os.tmpdir(), 'xbkunit-trimcut-'))
  const p = path.join(dir, 'run.log')
  const head = Buffer.from('A'.repeat(1024 * 1024) + '\n')
  const tail = Buffer.from('Z'.repeat(11 * 1024 * 1024))
  try {
    rfs.writeFileSync(p, Buffer.concat([head, tail]))
    const fd = rfs.openSync(p, 'r')
    try {
      const app = makeApp({ fs: rfs })
      assert.strictEqual(app._logTrimCut(fd, rfs.fstatSync(fd).size), head.length,
        '必须返回最后换行之后的字节偏移（旧实现只看尾部 10MiB，会误判为「无换行」）')
    } finally { rfs.closeSync(fd) }
  } finally { rfs.rmSync(dir, { recursive: true, force: true }) }
})

check('planLogTrim：abort/stream/atomic 三路径与 trimmedLen 口径', () => {
  // cut < 0（整份无换行）：trimmedLen 仍为 -1，action 取 abort。
  assert.deepStrictEqual(LogTrim.planLogTrim(-1, 100, 10), { cut: -1, trimmedLen: -1, action: 'abort' })
  // cut = 0 是合法起点（真值边界，不能按 falsy 判）：trimmedLen = size，归入 stream。
  assert.deepStrictEqual(LogTrim.planLogTrim(0, 100, 10), { cut: 0, trimmedLen: 100, action: 'stream' })
  // 保留段严格大于 KEEP 才流式重写；恰等于 KEEP 仍走原子写路径。
  assert.deepStrictEqual(LogTrim.planLogTrim(20, 100, 10), { cut: 20, trimmedLen: 80, action: 'stream' })
  assert.deepStrictEqual(LogTrim.planLogTrim(90, 100, 10), { cut: 90, trimmedLen: 10, action: 'atomic' })
  assert.deepStrictEqual(LogTrim.planLogTrim(95, 100, 10), { cut: 95, trimmedLen: 5, action: 'atomic' })
})

check('logTrimCut：整份无换行返回 -1，命中换行返回其后字节偏移', () => {
  const rfs = require('fs')
  const dir = rfs.mkdtempSync(path.join(os.tmpdir(), 'xbkunit-logtrimcut-'))
  const p = path.join(dir, 'run.log')
  try {
    rfs.writeFileSync(p, 'A'.repeat(64) + '\n' + 'B'.repeat(32))
    const fd = rfs.openSync(p, 'r')
    try {
      const app = makeApp({ fs: rfs })
      assert.strictEqual(app._logTrimCut(fd, rfs.fstatSync(fd).size), 65,
        '必须返回第一个换行之后的位置（65）')
    } finally { rfs.closeSync(fd) }
    const p2 = path.join(dir, 'nonl.log')
    rfs.writeFileSync(p2, 'C'.repeat(64))
    const fd2 = rfs.openSync(p2, 'r')
    try {
      const app = makeApp({ fs: rfs })
      assert.strictEqual(app._logTrimCut(fd2, rfs.fstatSync(fd2).size), -1, '整份无换行必须返回 -1')
    } finally { rfs.closeSync(fd2) }
  } finally { rfs.rmSync(dir, { recursive: true, force: true }) }
})

check('_rewriteLogFrom 流式保留 [from, EOF) 并原子替换原文件', () => {
  const rfs = require('fs')
  // SonarCloud javascript:S5443（与 M8-1 同规则）：父目录用 os.tmpdir()，不再取 process.env.TMPDIR。
  const dir = rfs.mkdtempSync(path.join(os.tmpdir(), 'xbkunit-trimwrite-'))
  const p = path.join(dir, 'run.log')
  const cut = 1024 * 1024 + 1
  const head = Buffer.from('A'.repeat(1024 * 1024) + '\n')
  const tail = Buffer.from('Z'.repeat(3 * 1024 * 1024))
  try {
    rfs.writeFileSync(p, Buffer.concat([head, tail]))
    const app = makeApp({ fs: rfs })
    assert.strictEqual(app._rewriteLogFrom(p, cut), true)
    assert.ok(rfs.readFileSync(p).equals(tail), '重写后必须只剩 [from, EOF) 且逐字节一致')
    assert.deepStrictEqual(rfs.readdirSync(dir), ['run.log'], '不得残留 .trim 临时文件')
  } finally { rfs.rmSync(dir, { recursive: true, force: true }) }
})

check('_writeRunLog filename 非字符串 ⇒ 回退 run.log（typeof 守卫不可省）', () => {
  const rec = makeLogFs()
  const seen = []
  const { app } = makeLogApp({ rec, isRegularOrMissing: (p) => { seen.push(p); return true } })
  app._writeRunLog('l\n', 42)
  assert.deepStrictEqual(seen, [LOG_PATH])
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'l\n', 'utf8']])
})

check('_writeRunLog 锁 fd 为 0 仍是有效锁：超限时照样截尾（>=0 而非 >0）', () => {
  const head = 'H'.repeat(10) + '\n'
  const rest = 'T'.repeat(KEEP - head.length)
  const rec = makeLogFs({ openSync: (p, flag) => (flag === 'wx' ? 0 : 9), size: 2 * LIMIT, tail: head + rest })
  const { app, cap } = makeLogApp({ rec })
  app._writeRunLog('l\n')
  assert.deepStrictEqual(rec.rec.open.map((o) => o[1]), ['wx', 'a+'])
  assert.ok(rec.rec.read.length >= 1, '超限时必须真的去定位保留段')
  assert.deepStrictEqual(rec.rec.read[rec.rec.read.length - 1], [9, rest.length, 2 * LIMIT - rest.length, rest.length])
  assert.deepStrictEqual(cap, [[LOG_PATH, rest]])
})

// fd 为 0 是 falsy：旧实现用 `if (lockFd)` 判定「是否取到锁」时会把 fd 0 当成「没取到」而整段跳过
// 释放（锁文件残留）。这里守住「0 是有效 fd、必须走释放」；但 0 也是 stdin，close 必须被 >2 守卫拒绝。
check('_writeRunLog 锁 fd 为 0（falsy）时 finally 仍释放：unlink 照做、不得 close stdio', () => {
  const rec = makeLogFs({ openSync: (p, flag) => (flag === 'wx' ? 0 : 9) })
  const { app } = makeLogApp({ rec })
  app._writeRunLog('l\n')
  assert.deepStrictEqual(rec.rec.write, [[0, `${process.pid}:42`]])
  assert.deepStrictEqual(rec.rec.unlink, [LOCK_PATH], 'fd 0 不得被当成「未取锁」而跳过释放（锁文件会残留）')
  assert.deepStrictEqual(rec.rec.close, [9], 'fd 0 是 stdin，>2 守卫必须拒绝 close（只关日志 fd）')
})

// ----- _warnLowDisk：阈值 / 只告警不阻断 / 限频 -----
check('_warnLowDisk free < minFree ⇒ 精确告警一行（toFixed(1) 口径 + 阈值取 Config.storage.minFreeBytes）', () => {
  const { app } = makeLogApp({ Config: { storage: { minFreeBytes: 32 * 1024 * 1024 } }, Utils: { diskSpace: () => ({ freeBytes: 1572864 }) } })
  const now = 1700000000000
  const r = withFixedNow(now, () => withCapture('warn', () => app._warnLowDisk()))
  assert.strictEqual(r.value, undefined)
  assert.deepStrictEqual(r.msgs, ['⚠️ 缓存所在磁盘余量不足：1.5 MiB（告警阈值 32.0 MiB），写入状态/缓存可能失败'])
  assert.strictEqual(app._diskWarningAt, now)
})

check('_warnLowDisk free === minFree ⇒ 不告警（>= 而非 >），且不更新限频', () => {
  const minFree = 33554432
  let calls = 0
  const { app } = makeLogApp({ Config: { storage: { minFreeBytes: minFree } }, Utils: { diskSpace: () => { calls++; return { freeBytes: minFree } } } })
  const now = 1700000000000
  const r = withFixedNow(now, () => withCapture('warn', () => app._warnLowDisk()))
  assert.deepStrictEqual(r.msgs, [])
  assert.strictEqual(calls, 1)
  assert.strictEqual(app._diskWarningAt, 0)
})

check('_warnLowDisk freeBytes 非有限 / info 缺失 ⇒ 不告警也不记录限频', () => {
  const cfg = { storage: { minFreeBytes: 1024 } }
  for (const info of [null, { freeBytes: Number.NaN }, { freeBytes: Infinity }]) {
    const { app } = makeLogApp({ Config: cfg, Utils: { diskSpace: () => info } })
    const r = withCapture('warn', () => app._warnLowDisk())
    assert.deepStrictEqual(r.msgs, [])
    assert.strictEqual(app._diskWarningAt, 0)
  }
})

check('_warnLowDisk 限频边界 3600000ms：恰好到期告警、差 1ms 跳过', () => {
  let calls = 0
  const { app } = makeLogApp({ Config: { storage: { minFreeBytes: 33554432 } }, Utils: { diskSpace: () => { calls++; return { freeBytes: 1 } } } })
  const now = 1700000000000
  withFixedNow(now, () => {
    app._diskWarningAt = now - 3600000
    assert.strictEqual(withCapture('warn', () => app._warnLowDisk()).msgs.length, 1)
    assert.strictEqual(app._diskWarningAt, now)
    app._diskWarningAt = now - 3599999
    const before = calls
    assert.deepStrictEqual(withCapture('warn', () => app._warnLowDisk()).msgs, [])
    assert.strictEqual(calls, before)
    assert.strictEqual(app._diskWarningAt, now - 3599999)
  })
})

check('_warnLowDisk/_diskMinFree：阈值非正 ⇒ 视为未配置，不查磁盘（minFree>0 守卫）', () => {
  let calls = 0
  const utils = { diskSpace: () => { calls++; return { freeBytes: 0 } } }
  for (const v of [0, -1]) {
    const { app } = makeLogApp({ Config: { storage: { minFreeBytes: v } }, Utils: utils })
    assert.strictEqual(app._diskMinFree({ storage: { minFreeBytes: v } }), null, `${v} 应视为未配置`)
    assert.deepStrictEqual(withCapture('warn', () => app._warnLowDisk()).msgs, [])
  }
  assert.strictEqual(calls, 0)
})

check('_warnLowDisk 默认阈值 50MiB（Config.storage 缺失）：上下两侧各一例', () => {
  const base = 50 * 1024 * 1024
  const a1 = makeLogApp({ Config: {}, Utils: { diskSpace: () => ({ freeBytes: base }) } }).app
  assert.strictEqual(a1._diskMinFree({}), base)
  assert.deepStrictEqual(withCapture('warn', () => a1._warnLowDisk()).msgs, [])
  const a2 = makeLogApp({ Config: {}, Utils: { diskSpace: () => ({ freeBytes: base - 1 }) } }).app
  assert.deepStrictEqual(withCapture('warn', () => a2._warnLowDisk()).msgs,
    ['⚠️ 缓存所在磁盘余量不足：50.0 MiB（告警阈值 50.0 MiB），写入状态/缓存可能失败'])
})

check('_diskMinFree 阈值来自字符串配置（Utils.num 口径）', () => {
  const { app } = makeLogApp({ Config: { storage: { minFreeBytes: '1048576' } } })
  assert.strictEqual(app._diskMinFree({ storage: { minFreeBytes: '1048576' } }), 1048576)
})

// ----- _writeRunLog：磁盘余量闸 / 截尾失败退避（v3.396 审查加固）-----
check('_writeRunLog 磁盘余量 < minFreeBytes ⇒ 不追加，整行只回显 stdout', () => {
  const rec = makeLogFs({ size: 0 })
  const { app } = makeLogApp({ rec, Config: { storage: { minFreeBytes: 50 * 1024 * 1024 } }, Utils: { diskSpace: () => ({ freeBytes: 1024 }) } })
  const r = withCapture('log', () => app._writeRunLog('LOWDISK\n'))
  assert.deepStrictEqual(rec.rec.append, [], '余量不足时不得追加日志')
  assert.deepStrictEqual(r.msgs, ['LOWDISK'], '整行回显 stdout，行不丢')
})

check('_writeRunLog 磁盘余量恰好等于 minFreeBytes ⇒ 仍可追加（>= 口径）', () => {
  const minFree = 50 * 1024 * 1024
  const rec = makeLogFs({ size: 0 })
  const { app } = makeLogApp({ rec, Config: { storage: { minFreeBytes: minFree } }, Utils: { diskSpace: () => ({ freeBytes: minFree }) } })
  app._writeRunLog('OK\n')
  assert.strictEqual(rec.rec.append.length, 1)
})

check('_writeRunLog 截尾失败 ⇒ 60s 内不再追加，窗口过后恢复', () => {
  const t0 = 1700000000000
  const rec = makeLogFs({ size: 2 * LIMIT, tail: 'X'.repeat(KEEP) })
  const { app } = makeLogApp({ rec })
  app._writeTextAtomic = () => false
  withFixedNow(t0, () => app._writeRunLog('A\n'))
  const afterFirst = rec.rec.append.length
  assert.ok(afterFirst >= 1, '首行先追加后才尝试截尾')
  const blocked = withCapture('log', () => withFixedNow(t0 + 1000, () => app._writeRunLog('B\n')))
  assert.strictEqual(rec.rec.append.length, afterFirst, '退避窗口内不得继续追加')
  assert.deepStrictEqual(blocked.msgs, ['B'], '被挡下的行回显 stdout')
  const resumed = withFixedNow(t0 + 61 * 1000, () => app._writeRunLog('C\n'))
  assert.strictEqual(rec.rec.append.length, afterFirst + 1, '窗口过后恢复追加')
  assert.strictEqual(resumed, undefined)
})

// ----- _persistReportState：写成功才更新内存快照；失败保留内存 + 低磁盘告警 -----
check('_persistReportState 写成功 ⇒ 落盘 normalize 后文本、内存快照 persisted:true、不告警', () => {
  const { app, cap } = makeLogApp({ Config: {} })
  const expected = Object.assign({}, blank, { date: '2024-01-05', runs: 9 })
  const r = withCapture('warn', () => app._persistReportState('/p/r.json', { date: '2024-01-05', runs: 9 }))
  assert.strictEqual(r.value, true)
  assert.deepStrictEqual(r.msgs, [])
  assert.deepStrictEqual(cap, [['/p/r.json', JSON.stringify(expected)]])
  assert.deepStrictEqual(app._reportMemoryStateByPath.get('/p/r.json'), { state: expected, persisted: true })
})

check('_persistReportState 写失败 ⇒ 内存状态保留为 persisted:false、发低磁盘告警、返回 false', () => {
  const { app } = makeLogApp({ Config: {} })
  let lowDisk = 0
  app._warnLowDisk = () => { lowDisk++ }
  app._writeState = () => false
  const expected = Object.assign({}, blank, { runs: 3 })
  const r = withCapture('warn', () => app._persistReportState('/p/r.json', { runs: 3 }))
  assert.strictEqual(r.value, false)
  assert.strictEqual(lowDisk, 1)
  assert.deepStrictEqual(r.msgs, ['⚠️ 日报发送/累计状态持久化失败；本进程将继续使用内存状态'])
  assert.deepStrictEqual(app._reportMemoryStateByPath.get('/p/r.json'), { state: expected, persisted: false })
})

check('_persistReportState 落盘前先 normalize（字符串计数转数字、缺失字段补 0）', () => {
  const { app, cap } = makeLogApp({ Config: {} })
  app._persistReportState('/p/r.json', { runs: '9', total: 'abc' })
  assert.deepStrictEqual(JSON.parse(cap[0][1]), Object.assign({}, blank, { runs: 9 }))
})

// ============================================================================
// 报告 / 告警 / 模板校验簇（本段新增，全部对着 SYSTEM_CONTRACT.md「日报日界固定
// Asia/Shanghai；告警/日报失败不得影响主流程」与 README「运行日报与通道健康」）
// 断言纪律：strictEqual / deepStrictEqual 精确值，开关与边界真假两侧各一例。
// 时间一律注入固定时钟（withFixedNowAsync / _localStamp 覆写），从不比较真实时钟。
// ============================================================================

const asyncChecks = []
function checkAsync (name, fn) { declared += 1; asyncChecks.push([name, fn]) }

async function withCaptureAsync (level, fn) {
  const orig = console[level]
  const msgs = []
  console[level] = (...a) => msgs.push(a.map(String).join(' '))
  try {
    return { value: await fn(), msgs }
  } finally {
    console[level] = orig
  }
}

// 注入 Pusher 通知通道（记录每次 title/body）+ 注入 fs/writeAtomic/readSafeTextResult
// 的可控 app；makeApp 不支持 over.Pusher，故此处直接调 createApp。
function makeNotifyApp (opts = {}) {
  const sent = []
  const stateWrites = []
  const runLogs = []
  const app = createApp({
    Config: opts.Config || {},
    // safeErrorText 打桩对齐 xbk_utils.js 口径：字符串 error 直接返回内容（此前用简版桩
    // 会把 '原因：boom' 误判成回退值「未知错误」，属于桩失真）
    Utils: makeUtils(Object.assign({ safeErrorText: faithfulSafeErrorText }, opts.Utils)),
    Formatter: {},
    RuleEngine: {},
    FilterEngine: {},
    MessageStore: Object.assign({ cacheDir: CACHE_DIR }, opts.MessageStore),
    Network: {},
    Pusher: {
      send: (text, desp) => {
        sent.push([text, desp])
        if (opts.sendThrows) throw opts.sendThrows
        if (opts.sendError) return Promise.reject(opts.sendError)
        return Promise.resolve(true)
      }
    },
    fs: Object.assign({ existsSync: () => true, statfsSync: () => ({ bavail: 1 << 20, bsize: 4096 }) }, opts.fs),
    path,
    crypto,
    readSafeTextResult: opts.readSafeTextResult || (() => ({ status: 'missing', text: '' })),
    writeAtomic: (p, t) => { stateWrites.push([p, t]); return opts.writeOk === undefined ? true : opts.writeOk },
    isRegularOrMissing: () => true,
    STATE_TEXT_MAX_BYTES: 262144,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: null,
    RE2_WARN_STATE_FILE: '',
    RE2_MISSING_WARNING: '',
    summarizeError: () => '',
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => Promise.resolve({}),
    PKG_VERSION: '1.2.3',
    trimTrailingSlashes: (s) => s,
    compileUserRegex: () => {}
  })
  // run.log 留痕：覆写为数组收集（_writeRunLog 不是本段被测目标，避免真实磁盘写入）
  app._writeRunLog = (line) => { runLogs.push(line) }
  app._localStamp = () => 'STAMP'
  return { app, sent, stateWrites, runLogs }
}

function faithfulSafeErrorText (e, d) {
  if (typeof e === 'string' && e.trim() !== '') return e
  const m = e && e.message
  return (m !== undefined && m !== null && m !== '') ? String(m) : d
}

// 不需要观测 console 的告警用例：吞掉 _sendAlert 的正向日志，保持套件输出干净
async function silentAlert (app, errMsg) {
  const r = await withCaptureAsync('log', () => app._sendAlert(errMsg))
  return r.value
}

async function withFixedNowAsync (now, fn) {
  const RN = Date.now
  Date.now = () => now
  try { return await fn() } finally { Date.now = RN }
}

const ALERT_PATH = path.join(CACHE_DIR, 'alert.state')
const REPORT_PATH = path.join(CACHE_DIR, 'report.state')
const TPL_SUPPORTED_TAIL = '{分类名} {分类ID} {标题} {链接} {链接原文} {日期} {时间} {楼主} {类目} {内容} {价格} {商城} {品牌} {图片} {Html内容} {Markdown内容} {纯文本内容}'
const SUMMARY1 = { total: 1, dedup: 2, filtered: 3, pushed: 4, failed: 5, truncated: 6 }

// ---------------------------------------------------------------- _enabledFlag
check('_enabledFlag 真值表：原始 falsy/空白/false/0 变体一律关闭', () => {
  // 杀 if (!cfg) 条件取反：缺失/假值配置必须返回 false
  assert.strictEqual(app._enabledFlag(undefined), false)
  assert.strictEqual(app._enabledFlag(null), false)
  assert.strictEqual(app._enabledFlag(0), false)
  assert.strictEqual(app._enabledFlag(''), false)
  // 杀 Boolean(en) 合取项被删除：0/false/''/NaN 必须关闭
  assert.strictEqual(app._enabledFlag({ enabled: 0 }), false)
  assert.strictEqual(app._enabledFlag({ enabled: false }), false)
  assert.strictEqual(app._enabledFlag({ enabled: '' }), false)
  assert.strictEqual(app._enabledFlag({ enabled: Number.NaN }), false)
  assert.strictEqual(app._enabledFlag({ enabled: null }), false)
  // 杀 s !== ''（纯空白）/ trim / toLowerCase 被删；也杀 && 被换成 ||（首项真、其余假）
  assert.strictEqual(app._enabledFlag({ enabled: ' ' }), false)
  assert.strictEqual(app._enabledFlag({ enabled: '\t\n' }), false)
  assert.strictEqual(app._enabledFlag({ enabled: 'false' }), false)
  assert.strictEqual(app._enabledFlag({ enabled: 'FALSE' }), false)
  assert.strictEqual(app._enabledFlag({ enabled: ' False ' }), false)
  assert.strictEqual(app._enabledFlag({ enabled: '0' }), false)
  assert.strictEqual(app._enabledFlag({ enabled: ' 0 ' }), false)
  // 真值侧：任何非关闭值的原始真值都启用
  assert.strictEqual(app._enabledFlag({ enabled: 1 }), true)
  assert.strictEqual(app._enabledFlag({ enabled: true }), true)
  assert.strictEqual(app._enabledFlag({ enabled: '1' }), true)
  assert.strictEqual(app._enabledFlag({ enabled: 'true' }), true)
  assert.strictEqual(app._enabledFlag({ enabled: 'yes' }), true)
  assert.strictEqual(app._enabledFlag({ enabled: ' on ' }), true)
})

// ------------------------------------------------------------ _validateTplConfig
check('_validateTplConfig 两个模板字段的非字符串各自独立告警（|| 而非 &&）', () => {
  // 杀 || → &&：只坏一个字段时仍必须告警
  const onlyTitle = makeApp({ Config: { template: { title: 123, content: '{标题}' } } })
  assert.deepStrictEqual(onlyTitle._validateTplConfig(), ['⚠️ 配置「template.title/content」应为字符串，已回退默认模板'])
  const onlyContent = makeApp({ Config: { template: { title: '{标题}', content: null } } })
  assert.deepStrictEqual(onlyContent._validateTplConfig(), ['⚠️ 配置「template.title/content」应为字符串，已回退默认模板'])
  const bothBad = makeApp({ Config: { template: { title: 1, content: 2 } } })
  assert.deepStrictEqual(bothBad._validateTplConfig(), ['⚠️ 配置「template.title/content」应为字符串，已回退默认模板'])
  // 真值侧：两侧都是字符串 ⇒ 零告警（杀 typeof !== 'string' 取反）
  const bothOk = makeApp({ Config: { template: { title: '{标题}', content: '{内容}' } } })
  assert.deepStrictEqual(bothOk._validateTplConfig(), [])
})

check('_validateTplConfig 支持清单完整、重复占位符去重、title/content 分别定位', () => {
  // 同时锁：支持清单文本、template.{tplName} 名字、Set 去重、includes 方向、\{[^{}]+\} 正则
  const a = makeApp({ Config: { template: { title: '{标题}{未知}{未知}', content: TPL_SUPPORTED_TAIL } } })
  assert.deepStrictEqual(a._validateTplConfig(), [
    `⚠️ 模板「template.title」含占位符「{未知}」——接口真实字段不提供该数据，将输出为空。支持占位符：${TPL_SUPPORTED_TAIL}`
  ])
  const c = makeApp({ Config: { template: { title: '{标题}', content: '{未知}' } } })
  assert.deepStrictEqual(c._validateTplConfig(), [
    `⚠️ 模板「template.content」含占位符「{未知}」——接口真实字段不提供该数据，将输出为空。支持占位符：${TPL_SUPPORTED_TAIL}`
  ])
  // 空占位符 {} 不匹配 [^{}]+（杀 + → * 的 Regex 变异体）
  const empty = makeApp({ Config: { template: { title: '{}', content: '{标题}' } } })
  assert.deepStrictEqual(empty._validateTplConfig(), [])
  // 全部支持占位符 ⇒ 无告警（杀 includes → !includes）
  const ok = makeApp({ Config: { template: { title: '{分类名}', content: '{Markdown内容}' } } })
  assert.deepStrictEqual(ok._validateTplConfig(), [])
})

// ------------------------------------------------------------ _accumulateReport
check('_accumulateReport 逐字段累加精确值（杀 += → -= 与各字段漏加/写错字段）', () => {
  const st = { date: '2024-01-01', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  app._accumulateReport(st, { total: 1, dedup: 2, filtered: 3, pushed: 4, failed: 5, truncated: 6 })
  assert.deepStrictEqual(st, { date: '2024-01-01', runs: 1, total: 1, dedup: 2, filtered: 3, pushed: 4, failed: 5, truncated: 6 })
  // 第二次累加：杀 runs += 1 → runs = 1、以及各字段被覆盖写（= 而非 +=）的变异体
  app._accumulateReport(st, { total: 10, dedup: 20, filtered: 30, pushed: 40, failed: 50, truncated: 60 })
  assert.deepStrictEqual(st, { date: '2024-01-01', runs: 2, total: 11, dedup: 22, filtered: 33, pushed: 44, failed: 55, truncated: 66 })
})

check('_accumulateReport 负数钳为 0、数字字符串入账、非有限值钳为 0', () => {
  const st = { date: '', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  app._accumulateReport(st, { total: -5, dedup: '7', filtered: Number.NaN, pushed: Infinity, failed: undefined, truncated: null })
  // 杀 n >= 0 → n <= 0 与 && → ||：-5 必须被钳成 0 而不是原样写入
  assert.strictEqual(st.total, 0)
  // 杀 Number(v) 被删：'7' 走 Number 后为 7
  assert.strictEqual(st.dedup, 7)
  assert.strictEqual(st.filtered, 0)
  assert.strictEqual(st.pushed, 0)
  assert.strictEqual(st.failed, 0)
  assert.strictEqual(st.truncated, 0)
  assert.deepStrictEqual(st, { date: '', runs: 1, total: 0, dedup: 7, filtered: 0, pushed: 0, failed: 0, truncated: 0 })
  // 空 summary：杀 `? n : 0` 条件取反（会把 0/undefined 变成 NaN）
  const st2 = { date: '', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  app._accumulateReport(st2, {})
  assert.deepStrictEqual(st2, { date: '', runs: 1, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 })
})

// -------------------------------------------------------- _sendCrossDayReport
checkAsync('_sendCrossDayReport 完整路径：标题/正文逐字符精确 + 两次持久化顺序 + 成功日志', async () => {
  const { app, sent, stateWrites, runLogs } = makeNotifyApp({ Config: {} })
  const pending = { runs: 1, total: 2, dedup: 3, filtered: 4, pushed: 5, failed: 6, truncated: 7 }
  const state = { date: '2024-01-01', runs: 3, total: 10, dedup: 2, filtered: 1, pushed: 5, failed: 1, truncated: 4, pending }
  const summary = { total: 10, dedup: 20, filtered: 30, pushed: 40, failed: 50, truncated: 60 }
  const { value, msgs } = await withCaptureAsync('log', () => app._sendCrossDayReport(REPORT_PATH, state, summary, '2024-01-02'))
  assert.strictEqual(value, undefined)
  // 杀标题/正文里全部字符串字面量与两个 ? : 分支（truncated 两侧都为真）
  assert.deepStrictEqual(sent, [[
    '📊 xbk-push 日报（2024-01-01）',
    '运行 3 轮 | 推送 5 条 | 失败 1 条\n\n获取 10 | 去重 2 | 过滤 1 | 待推送 4\n\n今日待结转：运行 2 轮 | 推送 45 条 | 失败 56 条\n获取 12 | 去重 23 | 过滤 34 | 待推送 67'
  ]])
  // 先持久化 pendingState（累计到 pending），再持久化 nextState（结转 + today）
  assert.deepStrictEqual(stateWrites.map(w => w[0]), [REPORT_PATH, REPORT_PATH])
  assert.deepStrictEqual(JSON.parse(stateWrites[0][1]), {
    date: '2024-01-01',
    runs: 3,
    total: 10,
    dedup: 2,
    filtered: 1,
    pushed: 5,
    failed: 1,
    truncated: 4,
    pending: { date: '', runs: 2, total: 12, dedup: 23, filtered: 34, pushed: 45, failed: 56, truncated: 67 }
  })
  assert.deepStrictEqual(JSON.parse(stateWrites[1][1]), {
    date: '2024-01-02',
    runs: 2,
    total: 12,
    dedup: 23,
    filtered: 34,
    pushed: 45,
    failed: 56,
    truncated: 67
  })
  // 杀 `{...state, pending: {...pending}}` 的浅拷贝被删：原 state 的 pending 不得被累计修改
  assert.deepStrictEqual(state.pending, pending)
  assert.deepStrictEqual(msgs, ['已发送昨日运行日报'])
  assert.deepStrictEqual(runLogs, [])
})

checkAsync('_sendCrossDayReport truncated=0 侧：状态与 pending 都不带「待推送」段', async () => {
  const { app, sent, stateWrites } = makeNotifyApp({ Config: {} })
  const state = {
    date: '2024-02-29',
    runs: 0,
    total: 0,
    dedup: 0,
    filtered: 0,
    pushed: 0,
    failed: 0,
    truncated: 0,
    pending: { runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  }
  await withCaptureAsync('log', () => app._sendCrossDayReport(REPORT_PATH, state, {}, '2024-03-01'))
  // pending.runs 经累计必为 1 ⇒ 结转块出现；两个 truncated 都为 0 ⇒ 两处「待推送」段都不出现。
  // 同时杀第一个 || 被换成 &&（1 && 0 ⇒ 结转块整块消失）
  assert.deepStrictEqual(sent, [[
    '📊 xbk-push 日报（2024-02-29）',
    '运行 0 轮 | 推送 0 条 | 失败 0 条\n\n获取 0 | 去重 0 | 过滤 0\n\n今日待结转：运行 1 轮 | 推送 0 条 | 失败 0 条\n获取 0 | 去重 0 | 过滤 0'
  ]])
  assert.deepStrictEqual(JSON.parse(stateWrites[1][1]), {
    date: '2024-03-01',
    runs: 1,
    total: 0,
    dedup: 0,
    filtered: 0,
    pushed: 0,
    failed: 0,
    truncated: 0
  })
})

checkAsync('_sendCrossDayReport 缺 pending ⇒ 以空累计起算（state.pending || blank）', async () => {
  const { app, sent, stateWrites } = makeNotifyApp({ Config: {} })
  const state = { date: '2024-01-01', runs: 1, total: 2, dedup: 0, filtered: 0, pushed: 3, failed: 0, truncated: 0 }
  await withCaptureAsync('log', () => app._sendCrossDayReport(REPORT_PATH, state, { total: 4, pushed: 5 }, '2024-01-02'))
  assert.deepStrictEqual(sent, [[
    '📊 xbk-push 日报（2024-01-01）',
    '运行 1 轮 | 推送 3 条 | 失败 0 条\n\n获取 2 | 去重 0 | 过滤 0\n\n今日待结转：运行 1 轮 | 推送 5 条 | 失败 0 条\n获取 4 | 去重 0 | 过滤 0'
  ]])
  assert.strictEqual(state.pending, undefined, '原 state 不得被凭空补上 pending')
  assert.deepStrictEqual(JSON.parse(stateWrites[1][1]), {
    date: '2024-01-02',
    runs: 1,
    total: 4,
    dedup: 0,
    filtered: 0,
    pushed: 5,
    failed: 0,
    truncated: 0
  })
})

checkAsync('_sendCrossDayReport 持久化失败两侧：pending/next 各自告警，发送照旧', async () => {
  const { app, sent, stateWrites } = makeNotifyApp({ Config: {}, writeOk: false })
  const state = { date: '2024-01-01', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0, pending: { runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 } }
  const { msgs } = await withCaptureAsync('warn', () => app._sendCrossDayReport(REPORT_PATH, state, {}, '2024-01-02'))
  // 杀 if (!pendingSaved) 与 if (nextSaved) 的条件取反/else 归属错乱
  assert.deepStrictEqual(msgs, [
    '⚠️ 日报发送/累计状态持久化失败；本进程将继续使用内存状态',
    '⚠️ 日报待发送状态未持久化，继续发送但失败时将保留旧状态',
    '⚠️ 日报发送/累计状态持久化失败；本进程将继续使用内存状态',
    '⚠️ 昨日日报已发送，但最终状态未持久化，重启后可能重复发送'
  ])
  assert.strictEqual(sent.length, 1, '持久化失败不得阻止日报发送')
  assert.deepStrictEqual(stateWrites.map(w => w[0]), [REPORT_PATH, REPORT_PATH])
})

checkAsync('_sendCrossDayReport 发送失败：只留 pendingState、写 error 行、不抛不回滚状态', async () => {
  const { app, sent, stateWrites } = makeNotifyApp({ Config: {}, sendError: new Error('HTTP 500 通道挂了') })
  const state = { date: '2024-01-01', runs: 1, total: 1, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0, pending: { runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 } }
  const { msgs } = await withCaptureAsync('error', () => app._sendCrossDayReport(REPORT_PATH, state, {}, '2024-01-02'))
  // 杀 catch 块被整体删除 / 错误口径改变：失败保留旧日期与 pending 以便重试
  assert.deepStrictEqual(msgs, ['发送昨日运行日报失败: HTTP 500 通道挂了'])
  assert.strictEqual(sent.length, 1)
  assert.strictEqual(stateWrites.length, 1, '发送失败时不得结转 nextState')
  assert.strictEqual(JSON.parse(stateWrites[0][1]).date, '2024-01-01')
})

// --------------------------------------------------------------- _updateReport
function makeReportApp (opts = {}) {
  const calls = { load: 0, persist: [], cross: [] }
  const base = makeNotifyApp(opts)
  const app = base.app
  app._reportToday = () => opts.today === undefined ? '2024-01-02' : opts.today
  app._loadReportState = () => {
    calls.load++
    if (opts.loadThrows) throw opts.loadThrows
    return opts.loadState
  }
  app._persistReportState = (p, s) => {
    calls.persist.push([p, JSON.parse(JSON.stringify(s))])
    return opts.persistOk === undefined ? true : opts.persistOk
  }
  app._sendCrossDayReport = async (...args) => { calls.cross.push(args) }
  return { app, calls, sent: base.sent, stateWrites: base.stateWrites, runLogs: base.runLogs }
}

checkAsync('_updateReport 开关关闭 ⇒ 不读状态、不累计、不持久化（!enabledFlag 两侧）', async () => {
  const off = makeReportApp({ Config: { report: { enabled: false } }, loadState: { date: '', runs: 0 } })
  assert.strictEqual(await off.app._updateReport(SUMMARY1), undefined)
  assert.strictEqual(off.calls.load, 0)
  assert.deepStrictEqual(off.calls.persist, [])
  assert.deepStrictEqual(off.calls.cross, [])
  const on = makeReportApp({ Config: { report: { enabled: true } }, loadState: null })
  await on.app._updateReport(SUMMARY1)
  assert.strictEqual(on.calls.load, 1, '开关打开必须真的读状态')
})

checkAsync('_updateReport 状态读取失败（null）⇒ 跳过本轮，不覆盖原文件', async () => {
  const { app, calls, runLogs } = makeReportApp({ Config: { report: { enabled: true } }, loadState: null })
  assert.strictEqual(await app._updateReport(SUMMARY1), undefined)
  assert.strictEqual(calls.load, 1)
  assert.deepStrictEqual(calls.persist, [])
  assert.deepStrictEqual(calls.cross, [])
  assert.deepStrictEqual(runLogs, [])
})

checkAsync('_updateReport 同日 ⇒ 就地累加并持久化，日期不变（state.date !== today 取反）', async () => {
  const start = { date: '2024-01-02', runs: 2, total: 10, dedup: 20, filtered: 30, pushed: 40, failed: 50, truncated: 60 }
  const { app, calls } = makeReportApp({ Config: { report: { enabled: true } }, loadState: Object.assign({}, start) })
  await app._updateReport(SUMMARY1)
  assert.deepStrictEqual(calls.cross, [])
  assert.deepStrictEqual(calls.persist, [[REPORT_PATH, {
    date: '2024-01-02',
    runs: 3,
    total: 11,
    dedup: 22,
    filtered: 33,
    pushed: 44,
    failed: 55,
    truncated: 66
  }]])
})

checkAsync('_updateReport date 为空 ⇒ 补上今日再累计（!state.date 取反）', async () => {
  const { app, calls } = makeReportApp({
    Config: { report: { enabled: true } },
    loadState: { date: '', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  })
  await app._updateReport(SUMMARY1)
  assert.deepStrictEqual(calls.cross, [])
  assert.deepStrictEqual(calls.persist, [[REPORT_PATH, {
    date: '2024-01-02',
    runs: 1,
    total: 1,
    dedup: 2,
    filtered: 3,
    pushed: 4,
    failed: 5,
    truncated: 6
  }]])
})

checkAsync('_updateReport 跨天且有计数 ⇒ 调 _sendCrossDayReport(路径,state,summary,today) 后 return', async () => {
  const state = { date: '2024-01-01', runs: 7, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  const { app, calls } = makeReportApp({ Config: { report: { enabled: true } }, loadState: state })
  await app._updateReport(SUMMARY1)
  // 杀 hasCounters 判定与「发送后 return」缺失（否则会重复累计/持久化）
  assert.deepStrictEqual(calls.persist, [], '跨天日报分支不得再走就地累计持久化')
  assert.strictEqual(calls.cross.length, 1)
  assert.strictEqual(calls.cross[0].length, 4)
  assert.strictEqual(calls.cross[0][0], REPORT_PATH)
  assert.deepStrictEqual(calls.cross[0][1], state)
  assert.deepStrictEqual(calls.cross[0][2], SUMMARY1)
  assert.strictEqual(calls.cross[0][3], '2024-01-02')
})

checkAsync('_updateReport 跨天但计数全 0 ⇒ 不发明报，结转后累计（value[k] > 0 而非 >= 0）', async () => {
  const { app, calls } = makeReportApp({
    Config: { report: { enabled: true } },
    loadState: { date: '2024-01-01', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  })
  await app._updateReport(SUMMARY1)
  // 杀 > 0 → >= 0：全 0 会被误判「有计数」而错发空日报
  assert.deepStrictEqual(calls.cross, [])
  assert.deepStrictEqual(calls.persist, [[REPORT_PATH, {
    date: '2024-01-02',
    runs: 1,
    total: 1,
    dedup: 2,
    filtered: 3,
    pushed: 4,
    failed: 5,
    truncated: 6
  }]])
})

checkAsync('_updateReport 跨天 state 无计数但 pending 有 ⇒ 仍发明报（hasCounters(state)||hasCounters(pending)）', async () => {
  const { app, calls } = makeReportApp({
    Config: { report: { enabled: true } },
    loadState: {
      date: '2024-01-01',
      runs: 0,
      total: 0,
      dedup: 0,
      filtered: 0,
      pushed: 0,
      failed: 0,
      truncated: 0,
      pending: { runs: 0, total: 9, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
    }
  })
  await app._updateReport(SUMMARY1)
  // 杀 || → &&（两个 hasCounters 都是一个真一个假）
  assert.strictEqual(calls.cross.length, 1)
  assert.deepStrictEqual(calls.persist, [])
})

checkAsync('_updateReport 跨天结转 pending 各字段用 || 0 兜底（pending 假值不得串进计数器）', async () => {
  // pending 为未归一化的假值 ''（'' || 0 === 0；若 || 被换成 && 则留下 ''，
  // 随后 += 变成字符串拼接 ⇒ 精确断言立刻变红）
  const { app, calls } = makeReportApp({
    Config: { report: { enabled: true } },
    loadState: {
      date: '2024-01-01',
      runs: 0,
      total: 0,
      dedup: 0,
      filtered: 0,
      pushed: 0,
      failed: 0,
      truncated: 0,
      pending: { runs: '', total: '', dedup: '', filtered: '', pushed: '', failed: '', truncated: '' }
    }
  })
  await app._updateReport(SUMMARY1)
  assert.deepStrictEqual(calls.cross, [])
  assert.deepStrictEqual(calls.persist, [[REPORT_PATH, {
    date: '2024-01-02',
    runs: 1,
    total: 1,
    dedup: 2,
    filtered: 3,
    pushed: 4,
    failed: 5,
    truncated: 6
  }]])
})

checkAsync('_updateReport 跨天有 pending 时把它当结转基数（Object.assign 七字段）', async () => {
  const { app, calls } = makeReportApp({
    Config: { report: { enabled: true } },
    loadState: {
      date: '2024-01-01',
      runs: 0,
      total: 0,
      dedup: 0,
      filtered: 0,
      pushed: 0,
      failed: 0,
      truncated: 0,
      pending: { runs: 5, total: 6, dedup: 7, filtered: 8, pushed: 9, failed: 10, truncated: 11 }
    }
  })
  await app._updateReport(SUMMARY1)
  // pending 有计数 ⇒ 走日报分支（不结转），确认分支选择没被 hasCounters 变异体颠倒
  assert.strictEqual(calls.cross.length, 1)
  assert.deepStrictEqual(calls.persist, [])
})

checkAsync('_updateReport 内部异常 ⇒ 写 WARN 留痕且不向主流程冒泡', async () => {
  const { app, runLogs, calls } = makeReportApp({
    Config: { report: { enabled: true } },
    loadThrows: new Error('读取溃败\n第二行')
  })
  // 杀整体 try/catch 被删（会冒泡中断主流程）与 WARN 行格式/换行清洗变异体
  assert.strictEqual(await app._updateReport(SUMMARY1), undefined)
  assert.deepStrictEqual(runLogs, ['STAMP WARN 日报更新异常: 读取溃败 第二行\n'])
  assert.deepStrictEqual(calls.persist, [])
})

// ------------------------------------------------------------------ _sendAlert
checkAsync('_sendAlert 开关/配置缺失 ⇒ 直接跳过：无发送、无留痕、无状态写入', async () => {
  const off = makeNotifyApp({ Config: { alert: { enabled: false } } })
  assert.strictEqual(await off.app._sendAlert('boom'), undefined)
  assert.deepStrictEqual(off.sent, [])
  assert.deepStrictEqual(off.runLogs, [])
  assert.deepStrictEqual(off.stateWrites, [])
  const none = makeNotifyApp({ Config: {} })
  assert.strictEqual(await none.app._sendAlert('boom'), undefined)
  assert.deepStrictEqual(none.sent, [])
})

checkAsync('_sendAlert 成功路径：标题/正文分段/run.log 留痕/alert.state/返回值 true', async () => {
  const now = 1700000000000
  const { app, sent, stateWrites, runLogs } = makeNotifyApp({
    Config: { alert: { enabled: true, intervalMs: 90000 } }
  })
  const { value, msgs } = await withFixedNowAsync(now, async () => {
    return withCaptureAsync('log', () => app._sendAlert('boom'))
  })
  assert.strictEqual(value, true)
  assert.strictEqual(sent.length, 1)
  assert.strictEqual(sent[0][0], '⚠️ xbk-push 运行异常')
  const parts = sent[0][1].split('\n\n')
  // 杀 \n\n 段落分隔、正文前缀、「时间：」「原因：」字面量与原因拼接口径
  assert.strictEqual(parts.length, 3)
  assert.strictEqual(parts[0], '接口/推送异常，请检查。')
  assert.strictEqual(parts[1].slice(0, 3), '时间：')
  assert.strictEqual(parts[2], '原因：boom')
  assert.deepStrictEqual(runLogs, ['STAMP ALERT [v1.2.3] ⚠️ xbk-push 运行异常 原因：boom\n'])
  // C1-004：状态文件有意扩展为 {lastAt, classes.<key>}（仍精确 deepEqual，未放宽）；lastAt 语义不变
  assert.deepStrictEqual(stateWrites, [[ALERT_PATH, '{"lastAt":1700000000000,"classes":{"alert":1700000000000}}']])
  assert.deepStrictEqual(app._alertLastAtByPath.get(ALERT_PATH), { lastAt: now, classes: { alert: now }, persisted: true })
  // 杀 Math.ceil 与 /60000 口径：90000ms ⇒ 2 分钟
  assert.deepStrictEqual(msgs, ['已发送运行异常告警（限频 2 分钟）'])
})

checkAsync('_sendAlert 原因截断 500 与 safeErrorText 缺省（slice/回退字面量）', async () => {
  const now = 1700000000000
  const long = 'x'.repeat(600)
  const { app, sent } = makeNotifyApp({ Config: { alert: { enabled: true } } })
  await withFixedNowAsync(now, () => silentAlert(app, long))
  assert.strictEqual(sent[0][1].split('\n\n')[2], '原因：' + 'x'.repeat(500))
  const dflt = makeNotifyApp({ Config: { alert: { enabled: true } } })
  await withFixedNowAsync(now, () => silentAlert(dflt.app, null))
  assert.strictEqual(dflt.sent[0][1].split('\n\n')[2], '原因：未知错误')
})

async function alertWithLastAt (lastAt, intervalMs, now, extra = {}) {
  const made = makeNotifyApp(Object.assign({
    Config: { alert: { enabled: true, intervalMs } },
    readSafeTextResult: () => ({ status: 'ok', text: JSON.stringify({ lastAt }) })
  }, extra))
  const value = await withFixedNowAsync(now, () => silentAlert(made.app, 'boom'))
  return Object.assign({ value }, made)
}

checkAsync('_sendAlert 限频窗口：lastAt 恰好等于 now 判为未过期（<= 而非 <）', async () => {
  const now = 1700000000000
  const r = await alertWithLastAt(now, 5000, now)
  // 杀 lastAt <= Date.now() → <：未来/相等时间戳不得被当成 0 而无限频重发
  assert.strictEqual(r.value, undefined)
  assert.deepStrictEqual(r.sent, [])
  const stale = await alertWithLastAt(now - 5000, 5000, now)
  // 杀 Date.now() - lastAt < interval → <=：恰好到期必须发送
  assert.strictEqual(stale.value, true)
  assert.strictEqual(stale.sent.length, 1)
})

checkAsync('_sendAlert 限频条件真假两侧（interval>0 && 未到期）', async () => {
  const now = 1700000000000
  const recent = await alertWithLastAt(now - 1000, 5000, now)
  // 真侧：窗口内不重发
  assert.strictEqual(recent.value, undefined)
  assert.deepStrictEqual(recent.sent, [])
  const old = await alertWithLastAt(now - 10000, 5000, now)
  // 杀 && → ||：已过窗口必须发送
  assert.strictEqual(old.value, true)
  assert.strictEqual(old.sent.length, 1)
  const future = await alertWithLastAt(now + 1000000, 5000, now)
  // 杀 lastAt 校验里 && → ||：未来时间戳必须被归零后照常发送
  assert.strictEqual(future.value, true)
  assert.strictEqual(future.sent.length, 1)
  const unlimited = await alertWithLastAt(now - 1000, 0, now)
  // interval <= 0 = 不限频：杀区间判定取反
  assert.strictEqual(unlimited.value, true)
  assert.strictEqual(unlimited.sent.length, 1)
})

checkAsync('_sendAlert intervalMs 非法字符串回落默认 3600000（Utils.num 口径）', async () => {
  const now = 1700000000000
  const r = await alertWithLastAt(now - 1000, 'abc', now)
  // 杀删除 Utils.num 回退：'abc' 会变成 NaN/0 ⇒ 不限频误发
  assert.strictEqual(r.value, undefined)
  assert.deepStrictEqual(r.sent, [])
})

checkAsync('_sendAlert 限频取内存与文件 lastAt 的较大值（Math.max 而非 min）', async () => {
  const now = 1700000000000
  const { app, sent } = makeNotifyApp({
    Config: { alert: { enabled: true, intervalMs: 3600000 } },
    readSafeTextResult: () => ({ status: 'ok', text: JSON.stringify({ lastAt: 0 }) })
  })
  app._alertLastAtByPath.set(ALERT_PATH, { lastAt: now, persisted: true })
  const r = await withFixedNowAsync(now, () => silentAlert(app, 'boom'))
  // 内存里更近的 lastAt 必须胜出；Math.min 会取 0 ⇒ 误发
  assert.strictEqual(r, undefined)
  assert.deepStrictEqual(sent, [])
})

checkAsync('_sendAlert 已持久化内存状态但文件被删 ⇒ 丢弃内存限频并重发', async () => {
  const now = 1700000000000
  const { app, sent } = makeNotifyApp({
    Config: { alert: { enabled: true, intervalMs: 3600000 } },
    fs: { existsSync: () => false }
  })
  app._alertLastAtByPath.set(ALERT_PATH, { lastAt: now - 1000, persisted: true })
  const r = await withFixedNowAsync(now, () => silentAlert(app, 'boom'))
  // 杀 `persisted && !fs.existsSync` 的条件取反：文件没了仍按内存限频 = 静默丢告警
  assert.strictEqual(r, true)
  assert.strictEqual(sent.length, 1)
  assert.deepStrictEqual(app._alertLastAtByPath.get(ALERT_PATH), { lastAt: now, classes: { alert: now }, persisted: true })
})

checkAsync('_sendAlert 未持久化的内存状态不因文件存在与否重置（persisted 合取项）', async () => {
  const now = 1700000000000
  const { app, sent } = makeNotifyApp({
    Config: { alert: { enabled: true, intervalMs: 3600000 } },
    fs: { existsSync: () => false }
  })
  app._alertLastAtByPath.set(ALERT_PATH, { lastAt: now - 1000, persisted: false })
  const r = await withFixedNowAsync(now, () => silentAlert(app, 'boom'))
  // 杀删除 persisted && ：仅写失败的内存状态不因文件缺失而被清零
  assert.strictEqual(r, undefined)
  assert.deepStrictEqual(sent, [])
})

checkAsync('_sendAlert 状态文件 ok 但 JSON 损坏 ⇒ 忽略（catch 不得消失）', async () => {
  const now = 1700000000000
  const { app, sent } = makeNotifyApp({
    Config: { alert: { enabled: true } },
    readSafeTextResult: () => ({ status: 'ok', text: 'not-json' })
  })
  // 杀 JSON.parse 的 try/catch 被删（会冒泡 ⇒ 返回 false 且不发送）
  assert.strictEqual(await withFixedNowAsync(now, () => silentAlert(app, 'boom')), true)
  assert.strictEqual(sent.length, 1)
})

checkAsync('_sendAlert 限频状态读取失败（ioError）⇒ 保守跳过并明示，不发送', async () => {
  const now = 1700000000000
  const { app, sent, runLogs, stateWrites } = makeNotifyApp({
    Config: { alert: { enabled: true } },
    readSafeTextResult: () => ({ status: 'ioError', text: '' })
  })
  const { value, msgs } = await withFixedNowAsync(now, async () => {
    return withCaptureAsync('error', () => silentAlert(app, 'boom'))
  })
  // 杀 `status !== 'missing'` 取反与 console.error 文案：读失败不得当成「无状态」而重置限频
  assert.strictEqual(value, undefined)
  assert.deepStrictEqual(msgs, [`告警限频状态读取失败(ioError)，跳过本次告警以免限频被重置导致重复推送 ${ALERT_PATH}`])
  assert.deepStrictEqual(sent, [])
  assert.deepStrictEqual(runLogs, [])
  assert.deepStrictEqual(stateWrites, [])
})

checkAsync('_sendAlert 发送失败 ⇒ 返回 false、补失败留痕、不写限频状态', async () => {
  const now = 1700000000000
  const { app, sent, stateWrites, runLogs } = makeNotifyApp({
    Config: { alert: { enabled: true } },
    sendError: new Error('通道 500\n第二行')
  })
  const r = await withFixedNowAsync(now, () => silentAlert(app, 'boom'))
  // 杀 catch 分支被删 / 返回 true / 失败也写 lastAt（会导致 60s 内静默丢告警）
  assert.strictEqual(r, false)
  assert.strictEqual(sent.length, 1)
  assert.deepStrictEqual(stateWrites, [])
  assert.strictEqual(app._alertLastAtByPath.size, 0)
  assert.deepStrictEqual(runLogs, [
    'STAMP ALERT [v1.2.3] ⚠️ xbk-push 运行异常 原因：boom\n',
    'STAMP ALERT [v1.2.3] ⚠️ xbk-push 运行异常 原因：通道 500 第二行\n'
  ])
})

checkAsync('_sendAlert 持久化失败 ⇒ 仍返回 true 并告警，内存限频 persisted:false', async () => {
  const now = 1700000000000
  const { app, stateWrites } = makeNotifyApp({ Config: { alert: { enabled: true, intervalMs: 120000 } }, writeOk: false })
  const { value, msgs } = await withFixedNowAsync(now, async () => {
    return withCaptureAsync('warn', () => silentAlert(app, 'boom'))
  })
  // 杀 if (!persisted) 取反与 persisted 标记写错
  assert.strictEqual(value, true)
  assert.deepStrictEqual(msgs, ['⚠️ 运行异常告警已发送，但 alert.state 持久化失败；本进程将继续使用内存限频'])
  assert.deepStrictEqual(stateWrites, [[ALERT_PATH, '{"lastAt":1700000000000,"classes":{"alert":1700000000000}}']])
  assert.deepStrictEqual(app._alertLastAtByPath.get(ALERT_PATH), { lastAt: now, classes: { alert: now }, persisted: false })
})

checkAsync('_sendAlert 同步异常（Pusher.send 抛出）⇒ 返回 false 且不冒泡', async () => {
  const now = 1700000000000
  const { app, runLogs, stateWrites } = makeNotifyApp({
    Config: { alert: { enabled: true } },
    sendThrows: new Error('syncboom')
  })
  // 杀外层 try/catch 被删（同步异常会中断主流程）与 F1 留痕文案
  assert.strictEqual(await withFixedNowAsync(now, () => silentAlert(app, 'boom')), false)
  assert.deepStrictEqual(runLogs, [
    'STAMP ALERT [v1.2.3] ⚠️ xbk-push 运行异常 原因：boom\n',
    'STAMP ALERT [v1.2.3] ⚠️ xbk-push 运行异常 原因：syncboom\n'
  ])
  assert.deepStrictEqual(stateWrites, [])
})

checkAsync('_sendAlert 留痕自身抛错 ⇒ 仍返回 false，不外泄（J1 内层 try/catch）', async () => {
  const now = 1700000000000
  const { app } = makeNotifyApp({ Config: { alert: { enabled: true } }, sendThrows: new Error('syncboom') })
  app._writeRunLog = () => { throw new Error('disk full') }
  // 杀 J1 内层 try/catch 被删：留痕失败会使调用方 await 中断
  assert.strictEqual(await withFixedNowAsync(now, () => silentAlert(app, 'boom')), false)
})

// ============================================================================
// 修复轮：针对第一轮 replay 的 20 个存活变异体逐条补杀（14 条可杀 + 6 条等价）
// ============================================================================

check('_validateTplConfig 非字符串模板不做占位符扫描（typeof 守卫的 continue 不可省）', () => {
  // 324 ConditionalExpression：typeof tpl !== 'string' → false。守卫一旦短路，
  // 下面 /\{([^{}]+)\}/g.exec(tpl) 会把对象/数组强转成字符串并误报占位符。
  const a = makeApp({ Config: { template: { title: { toString: () => '{未知}' }, content: '{标题}' } } })
  assert.deepStrictEqual(a._validateTplConfig(), ['⚠️ 配置「template.title/content」应为字符串，已回退默认模板'])
  const b = makeApp({ Config: { template: { title: ['{未知}'], content: '{标题}' } } })
  assert.deepStrictEqual(b._validateTplConfig(), ['⚠️ 配置「template.title/content」应为字符串，已回退默认模板'])
})

check('_accumulateReport 边界 ±0：n >= 0 对 -0 判真（>= 而非 >）', () => {
  // 968 EqualityOperator：n >= 0 → n > 0。两者只在 n 为 ±0 时分叉：
  // 原式 -0 >= 0 为真 ⇒ 原样返回 -0，-0 + -0 = -0；变异后 -0 > 0 为假 ⇒ 回退 0，-0 + 0 = +0。
  // strictEqual 走 Object.is 口径，±0 可区分。
  const st = { date: '', runs: 0, total: -0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
  app._accumulateReport(st, { total: -0 })
  assert.strictEqual(st.total, -0)
  assert.strictEqual(st.runs, 1)
})

checkAsync('_sendCrossDayReport 持久化成功时不得出现「未持久化」告警（!pendingSaved 取反）', async () => {
  // 1006 ConditionalExpression：!pendingSaved → true。写成功时不得凭空告警。
  const { app, sent } = makeNotifyApp({ Config: {} })
  const state = { date: '2024-01-01', runs: 1, total: 1, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0, pending: { runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 } }
  const cap = await withCaptureAsync('log', () => withCaptureAsync('warn', () => app._sendCrossDayReport(REPORT_PATH, state, {}, '2024-01-02')))
  assert.deepStrictEqual(cap.value.msgs, [])
  assert.strictEqual(sent.length, 1)
})

checkAsync('_sendCrossDayReport pending 计数全假值时不出「今日待结转」块（长 || 链不可换成 true）', async () => {
  // 988 ConditionalExpression：整条 pendingState.pending.* || ... 链 → true。
  // pending.runs 传入 -1，累计后为 0，七个字段全假 ⇒ 原实现不渲染结转块。
  const { app, sent } = makeNotifyApp({ Config: {} })
  const state = { date: '2024-01-01', runs: 1, total: 2, dedup: 0, filtered: 0, pushed: 3, failed: 0, truncated: 0, pending: { runs: -1, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 } }
  await withCaptureAsync('log', () => app._sendCrossDayReport(REPORT_PATH, state, {}, '2024-01-02'))
  assert.deepStrictEqual(sent, [[
    '📊 xbk-push 日报（2024-01-01）',
    '运行 1 轮 | 推送 3 条 | 失败 0 条\n\n获取 2 | 去重 0 | 过滤 0'
  ]])
})

checkAsync('_updateReport 跨天 hasCounters 覆盖 reportKeys 余下 5 个字段（数组字面量逐项不可省）', async () => {
  // 1061-1065 StringLiteral：'dedup'/'filtered'/'pushed'/'failed'/'truncated' → ""。
  // 逐个字段单独置 1，任何一项被替换成空串都会漏判「有计数」而错走结转分支。
  for (const key of ['dedup', 'filtered', 'pushed', 'failed', 'truncated']) {
    const state = { date: '2024-01-01', runs: 0, total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, truncated: 0 }
    state[key] = 1
    const { app, calls } = makeReportApp({ Config: { report: { enabled: true } }, loadState: state })
    await app._updateReport(SUMMARY1)
    assert.strictEqual(calls.cross.length, 1, `仅 ${key} > 0 时也必须走跨天日报分支`)
    assert.deepStrictEqual(calls.persist, [], `仅 ${key} > 0 时不得走就地累计`)
  }
})

checkAsync('_sendAlert 负 intervalMs 视为不限频且日志按 0 分钟口径（区间三元不可省）', async () => {
  // 401 ConditionalExpression：intervalMs > 0 → true，interval 变成 -60000，
  // 日志口径 Math.ceil(-60000/60000) = -1 ⇒ 「限频 -1 分钟」。
  const now = 1700000000000
  const { app, sent } = makeNotifyApp({ Config: { alert: { enabled: true, intervalMs: -60000 } } })
  const { value, msgs } = await withFixedNowAsync(now, async () => {
    return withCaptureAsync('log', () => app._sendAlert(new Error('boom')))
  })
  assert.strictEqual(value, true)
  assert.strictEqual(sent.length, 1)
  assert.deepStrictEqual(msgs, ['已发送运行异常告警（限频 0 分钟）'])
})

checkAsync('_sendAlert 正文时间固定 Asia/Shanghai（toLocaleString 的 timeZone 选项不可省）', async () => {
  // 419 ObjectLiteral：{ timeZone: 'Asia/Shanghai' } → {}。冻结时钟后，丢失 timeZone
  // 在 TZ=UTC 下会渲染成前一天的 22:13:20。
  const now = 1700000000000
  const RealDate = Date
  class FixedDate extends RealDate {
    constructor (...args) { if (args.length === 0) super(now); else super(...args) }
    static now () { return now }
  }
  const { app, sent } = makeNotifyApp({ Config: { alert: { enabled: true } } })
  let value
  try {
    global.Date = FixedDate
    const cap = await withCaptureAsync('log', () => app._sendAlert(new Error('boom')))
    value = cap.value
  } finally {
    global.Date = RealDate
  }
  assert.strictEqual(value, true)
  // 1700000000000 = UTC 2023-11-14T22:13:20Z ⇒ 上海 2023/11/15 06:13:20
  assert.strictEqual(sent[0][1].split('\n\n')[1], '时间：2023/11/15 06:13:20')
})

checkAsync('_sendAlert run.log 原因截断 200（slice 不可省）', async () => {
  // 425 MethodExpression：safeReason.replace(...).slice(0, 200) → 去掉 .slice(0, 200)。
  const now = 1700000000000
  const { app, runLogs } = makeNotifyApp({ Config: { alert: { enabled: true } } })
  await withFixedNowAsync(now, () => silentAlert(app, new Error('A'.repeat(250))))
  assert.deepStrictEqual(runLogs, ['STAMP ALERT [v1.2.3] ⚠️ xbk-push 运行异常 原因：' + 'A'.repeat(200) + '\n'])
})

checkAsync('_sendAlert 留痕把连续换行折叠成一个空格（+ 量词与替换串两侧）', async () => {
  // 426 Regex：/[\r\n]+/g → /[\r\n]/g（每个换行各折叠一次 ⇒ 两个空格）；
  // 428 StringLiteral：替换串 ' ' → ""（换行被删除而非折叠）。
  const now = 1700000000000
  const { app, runLogs } = makeNotifyApp({ Config: { alert: { enabled: true } } })
  await withFixedNowAsync(now, () => silentAlert(app, new Error('前段\n\n后段')))
  assert.deepStrictEqual(runLogs, ['STAMP ALERT [v1.2.3] ⚠️ xbk-push 运行异常 原因：前段 后段\n'])
})

// ===== RE2 缺失警告簇（RE2 警告标记生命周期：pending→completed/回收/7天清理）=====
// 全部经 makeApp 注入的内存 fs 桩运行，不触碰真实缓存目录。
// 锁契约：openSync 'wx' 独占创建；EEXIST 且陈旧且持有进程已退出才抢占。
// 标记契约：pending+已退出进程=残留可回收；completed 永不回收；解析失败保守保留。

// 内存 fs 桩：支持本簇用到的 API（existsSync/openSync/writeSync/closeSync/statSync/
// unlinkSync/readFileSync/readdirSync/writeFileSync），按路径键存内容与 mtime。
function makeMemFs () {
  const files = new Map() // path -> { content, mtime, fd }
  let nextFd = 10
  const now = () => Date.now()
  const fs = {
    existsSync: (p) => files.has(String(p)),
    openSync: (p, flags) => {
      p = String(p)
      if (flags === 'wx') {
        if (files.has(p)) { const e = new Error('EEXIST'); e.code = 'EEXIST'; throw e }
        const fd = nextFd++
        files.set(p, { content: '', mtime: now(), fd })
        return fd
      }
      if (flags === 'r' || flags === undefined) {
        if (!files.has(p)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
        files.get(p).fd = nextFd++
        return files.get(p).fd
      }
      const e = new Error('unsupported flags ' + flags); e.code = 'EINVAL'; throw e
    },
    writeSync: (fd, text) => {
      for (const [, f] of files) if (f.fd === fd) { f.content += String(text); return String(text).length }
      throw Object.assign(new Error('EBADF'), { code: 'EBADF' })
    },
    closeSync: (fd) => { /* fd 保留在 files 中（锁文件内容可读） */ },
    statSync: (p) => {
      p = String(p)
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return { mtimeMs: files.get(p).mtime }
    },
    unlinkSync: (p) => {
      p = String(p)
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      files.delete(p)
    },
    readFileSync: (p) => {
      p = String(p)
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return files.get(p).content
    },
    readdirSync: (dir) => {
      const names = []
      let dp = String(dir)
      while (dp.length > 1 && dp.endsWith('/')) dp = dp.slice(0, -1)
      const dirPrefix = dp + '/'
      for (const p of files.keys()) {
        if (!p.startsWith(dirPrefix)) continue
        const base = p.slice(dirPrefix.length)
        if (base.includes('/')) continue
        names.push(base)
      }
      return names
    },
    writeFileSync: (p, text) => { files.set(String(p), { content: String(text), mtime: now(), fd: nextFd++ }) },
    renameSync: (a, b) => { if (!files.has(String(a))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); files.set(String(b), files.get(String(a))); files.delete(String(a)) },
    _files: files,
    _touch: (p, mtimeMs) => { if (files.has(String(p))) files.get(String(p)).mtime = mtimeMs }
  }
  return fs
}

// 构造带内存 fs 的 app：MessageStore 提供 cacheDir 与 _getTombstoneProcessStart/_isTombstoneLockProcessAlive 桩

checkAsync('RE2 警告: RE2C 可用时 _warnMissingRe2 早退只清理残留标记、不发警告', async () => {
  const mfs = makeMemFs()
  const dir = os.tmpdir()
  mfs.writeFileSync(dir + '/re2warn.state.2026-01-01', '{"status":"pending","pid":1}')
  let alerted = 0
  const app2 = createApp({
    Config: {},
    Utils: { safeErrorText: (e, d) => String((e && e.message) || d) },
    Formatter: {},
    RuleEngine: {},
    FilterEngine: {},
    MessageStore: { cacheDir: dir, _getTombstoneProcessStart: () => '', _isTombstoneLockProcessAlive: () => false },
    Network: {},
    Pusher: { send: async () => { alerted++; return true } },
    fs: mfs,
    path: require('path'),
    crypto: require('crypto'),
    readSafeTextResult: () => ({ status: 'missing', text: '' }),
    writeAtomic: () => true,
    isRegularOrMissing: () => true,
    STATE_TEXT_MAX_BYTES: 262144,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: { ok: true },
    RE2_WARN_STATE_FILE: 're2warn.state',
    RE2_MISSING_WARNING: '[re2 缺失提醒]',
    summarizeError: () => '',
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => null,
    PKG_VERSION: '0.0.0',
    trimTrailingSlashes: (s) => s,
    compileUserRegex: () => {}
  })
  // RE2C 可用时 _warnMissingRe2 早退只清理不发警告——走真实入口而非直接调内部方法（CodeRabbit）
  await app2._warnMissingRe2()
  assert.strictEqual(mfs._files.has(dir + '/re2warn.state.2026-01-01'), false, '陈旧残留必须被清理')
  assert.strictEqual(alerted, 0, 'RE2C 可用时不得发送任何警告')
})

// --- RE2 警告标记生命周期用例组 ---
// 桩约定：app._localStamp() 用真实上海日界（createApp 内部实现），标记名 YYYY-MM-DD。

function makeRe2WarnApp ({ fs, cacheDir, alive = () => false, start = 'abc', sendAlert }) {
  return createApp({
    Config: { alert: { enabled: true } },
    Utils: { safeErrorText: (e, d) => String((e && e.message) || d), num: (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d } },
    Formatter: {},
    RuleEngine: {},
    FilterEngine: {},
    MessageStore: { cacheDir, _getTombstoneProcessStart: () => start, _isTombstoneLockProcessAlive: () => alive() },
    Network: {},
    Pusher: sendAlert ? { send: async () => { const r = await sendAlert(); if (r === false) throw new Error('send failed'); return r } } : {},
    fs,
    path: require('path'),
    crypto: require('crypto'),
    readSafeTextResult: (p, maxBytes) => {
      if (!fs.existsSync(p)) return { status: 'missing', text: '' }
      const text = fs.readFileSync(p)
      if (Buffer.byteLength(text) > maxBytes) return { status: 'oversize', text: '' }
      return { status: 'ok', text: String(text) }
    },
    writeAtomic: (p, text) => { fs.writeFileSync(p, text); return true },
    isRegularOrMissing: () => true,
    STATE_TEXT_MAX_BYTES: 262144,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: null,
    RE2_WARN_STATE_FILE: 're2warn.state',
    RE2_MISSING_WARNING: '[re2 缺失提醒]',
    summarizeError: () => '',
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => null,
    PKG_VERSION: '0.0.0',
    trimTrailingSlashes: (s) => s,
    compileUserRegex: () => {}
  })
}

const dir = os.tmpdir()
const stamp = (() => {
  // 与生产同口径取上海日界（localStamp 未导出，直接读一个已生成标记来取，或用 Intl）
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
})()
const statePath = dir + '/re2warn.state.' + stamp

checkAsync('RE2 警告: 标记缺失时 _warnMissingRe2 创建 pending 标记并触发警告', async () => {
  const mfs = makeMemFs()
  let alerted = 0
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, sendAlert: async () => { alerted++; return true } })
  // createApp 把 _sendAlert 也解构了吗？检查调用形态：直接调内部簇——_warnMissingRe2 未导出为可异步调用入口？
  // 它在 createApp 对象里是 _warnMissingRe2；直接调用。
  await app._warnMissingRe2()
  assert.ok(mfs._files.has(statePath), '必须创建当天的标记文件')
  const parsed = JSON.parse(mfs.readFileSync(statePath))
  assert.strictEqual(parsed.status, 'completed', '发送成功后标记必须置 completed（防同天重复提醒）')
  assert.strictEqual(parsed.pid, process.pid, '标记必须记录 pid')
  assert.strictEqual(alerted, 1, '必须发送一次提醒')
})

checkAsync('RE2 警告: 当天已有 completed 标记时不重复提醒', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(statePath, JSON.stringify({ warnedAt: Date.now(), pid: process.pid, start: 'abc', status: 'completed' }))
  let alerted = 0
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, alive: () => true, sendAlert: async () => { alerted++; return true } })
  await app._warnMissingRe2()
  assert.strictEqual(alerted, 0, 'completed 标记必须压制提醒')
})

checkAsync('RE2 警告: 发送失败(false)时标记被删除、下次可重试', async () => {
  const mfs = makeMemFs()
  let calls = 0
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, sendAlert: async () => { calls++; return false } })
  await app._warnMissingRe2()
  assert.strictEqual(mfs._files.has(statePath), false, '发送失败必须删除 pending 标记（下次运行可重试）')
  assert.strictEqual(calls, 1)
})

checkAsync('RE2 警告: pending 标记+持有进程已退出=残留，删除重建并警告', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(statePath, JSON.stringify({ warnedAt: Date.now(), pid: 999999, start: 'dead', status: 'pending' }))
  let alerted = 0
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, alive: () => false, sendAlert: async () => { alerted++; return true } })
  await app._warnMissingRe2()
  assert.strictEqual(alerted, 1, '残留 pending 必须回收并重新警告')
  const parsed = JSON.parse(mfs.readFileSync(statePath))
  assert.strictEqual(parsed.status, 'completed', '重发成功后新标记应为 completed')
})

checkAsync('RE2 警告: 解析失败的标记保守保留、不回收不警告', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(statePath, 'not-json{{')
  let alerted = 0
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, alive: () => false, sendAlert: async () => { alerted++; return true } })
  await app._warnMissingRe2()
  assert.strictEqual(alerted, 0, '损坏标记必须保守跳过（不回收不重发）')
  assert.strictEqual(mfs._files.has(statePath), true, '损坏标记文件不得被删除')
})

checkAsync('RE2 警告: 7 天前的标记被清理，当天的保留', async () => {
  const mfs = makeMemFs()
  const oldStamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(Date.now() - 9 * 86400000))
  mfs.writeFileSync(dir + '/re2warn.state.' + oldStamp, '{"status":"completed"}')
  mfs.writeFileSync(dir + '/re2warn.state.2099-01-01', '{"status":"completed"}') // 未来日期：不得删
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, alive: () => true })
  app._cleanupStaleRe2WarnMarkers()
  assert.strictEqual(mfs._files.has(dir + '/re2warn.state.' + oldStamp), false, '9 天前的标记必须清理')
  assert.strictEqual(mfs._files.has(dir + '/re2warn.state.2099-01-01'), true, '未来日期标记不得误删')
})

// ----- C1-002 回归：清理只删自身精确形状，同形的合法判重缓存/墓碑必须保留 -----
check('RE2 警告: 清理只删标记自身形状（标记/.lock/.reclaim/.tmp），同形的 .json 判重缓存与其墓碑必须保留', () => {
  const mfs = makeMemFs()
  const oldStamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(Date.now() - 9 * 86400000))
  const base = dir + '/re2warn.state.' + oldStamp
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, alive: () => true })
  // .tmp 残留必须按**生产真实命名**造：直接调 _writeRe2WarnMarkerAtomic，让它停在
  // writeFileSync 之后、rename 之前（rename 抛错 + 兜底 unlink 也失败，等价于进程在此处崩溃）。
  // 该函数命名是 `${statePath}.${process.pid}.${Date.now()}.tmp`——纯数字段、**无 hex 段**；
  // 旧白名单写死 12 位 hex（那是 xbk_storage.writeAtomic 的形态，re2 标记从不走它），会漏清真实残留。
  const origRename = mfs.renameSync
  const origUnlink = mfs.unlinkSync
  mfs.renameSync = () => { const e = new Error('EIO: rename failed'); e.code = 'EIO'; throw e }
  mfs.unlinkSync = (p) => {
    if (String(p).endsWith('.tmp')) { const e = new Error('EPERM: unlink failed'); e.code = 'EPERM'; throw e }
    return origUnlink(p)
  }
  const wrote = app._writeRe2WarnMarkerAtomic(base, '{"status":"pending"}')
  mfs.renameSync = origRename
  mfs.unlinkSync = origUnlink
  const tmpResidues = [...mfs._files.keys()].filter(p => p.startsWith(base + '.') && p.endsWith('.tmp'))
  assert.strictEqual(wrote, false, '模拟写入中途崩溃：_writeRe2WarnMarkerAtomic 必须返回 false')
  assert.strictEqual(tmpResidues.length, 1, `崩溃必须留下一个 .tmp 残留（实际 ${JSON.stringify(tmpResidues)}）`)
  const tmpResidue = tmpResidues[0]
  assert.match(tmpResidue.slice(base.length), /^\.\d+\.\d+\.tmp$/,
    `re2 标记 tmp 的真实形状是 <statePath>.<pid>.<ts>.tmp（无 hex 段），实际 ${tmpResidue}`)
  mfs.writeFileSync(base, '{"status":"completed"}')
  mfs.writeFileSync(base + '.lock', '999999:x')
  mfs.writeFileSync(base + '.1234.1700000000000.reclaim', '')
  // 自定义 pushUrl 末段恰为 re2warn.state.<date> 时，getFileName 得到的合法判重缓存及其墓碑
  // （含其 writeAtomic 临时文件：`<名字>.json.<pid>.<ts>.<hex12>.tmp`——带 .json 段，不属于本模块命名，不得删）
  mfs.writeFileSync(base + '.json', '{"items":[]}')
  mfs.writeFileSync(base + '.json.seen.json', '{"tombstones":[]}')
  mfs.writeFileSync(base + '.json.1234.1700000000000.abcdef123456.tmp', '')
  app._cleanupStaleRe2WarnMarkers()
  for (const suffix of ['', '.lock', '.1234.1700000000000.reclaim']) {
    assert.strictEqual(mfs._files.has(base + suffix), false, `过期残留「${suffix || '(标记)'}」必须清理`)
  }
  assert.strictEqual(mfs._files.has(tmpResidue), false, '崩溃残留的 re2 标记 .tmp 必须按真实形状清理（否则永久累积）')
  assert.strictEqual(mfs._files.has(base + '.json'), true, '同形合法判重缓存不得被启动清理删除（删了下轮全量重推）')
  assert.strictEqual(mfs._files.has(base + '.json.seen.json'), true, '判重缓存的 .seen.json 墓碑不得被删除（删了裁剪墓碑失效）')
  assert.strictEqual(mfs._files.has(base + '.json.1234.1700000000000.abcdef123456.tmp'), true,
    '判重缓存自己的 writeAtomic 临时文件（带 .json 段）不得被当成标记残留删除')
})

check('RE2 警告锁: 独占创建（wx），锁被占用且持锁进程存活时不抢占、超时放弃', () => {
  const mfs = makeMemFs()
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, alive: () => true })
  mfs.writeFileSync(statePath + '.lock', '999999:xyz')
  mfs._touch(statePath + '.lock', Date.now()) // 新鲜锁
  const acquired = app._acquireRe2WarnLock(statePath)
  assert.strictEqual(acquired, null, '新鲜锁+持有进程存活必须放弃（返回 null）')
})

check('RE2 警告锁: 陈旧锁+持有进程已退出时抢占成功', () => {
  const mfs = makeMemFs()
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir, alive: () => false })
  mfs.writeFileSync(statePath + '.lock', '999999:dead')
  mfs._touch(statePath + '.lock', Date.now() - 20000) // 20s 前的陈旧锁（>10s LOCK_STALE_MS）
  const acquired = app._acquireRe2WarnLock(statePath)
  assert.ok(acquired, '陈旧锁+进程已退出必须抢占成功')
  app._releaseRe2WarnLock(statePath, acquired)
  assert.strictEqual(mfs._files.has(statePath + '.lock'), false, '释放后锁文件必须删除')
})

check('RE2 警告锁: 释放时关闭 fd 并删除锁文件；未获取时释放为 no-op', () => {
  const mfs = makeMemFs()
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir })
  const acquired = app._acquireRe2WarnLock(statePath)
  assert.ok(acquired, '无锁时应获取成功')
  app._releaseRe2WarnLock(statePath, acquired)
  assert.strictEqual(mfs._files.has(statePath + '.lock'), false, '锁文件应删除')
  // no-op：null 安全
  app._releaseRe2WarnLock(statePath, null)
})

check('RE2 警告: token 不匹配时 _completeRe2WarnMarker 不得改写他人 pending 标记', () => {
  const mfs = makeMemFs()
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir })
  const otherToken = JSON.stringify({ warnedAt: 123, pid: 424242, start: 'def', status: 'pending' })
  mfs.writeFileSync(statePath, otherToken)
  app._completeRe2WarnMarker(statePath, JSON.stringify({ warnedAt: 999, pid: process.pid, start: 'abc', status: 'pending' }))
  assert.strictEqual(mfs.readFileSync(statePath), otherToken, 'token 不匹配必须原样保留他人标记（防误改并发进程标记）')
  assert.strictEqual(JSON.parse(mfs.readFileSync(statePath)).status, 'pending', '他人标记 status 必须仍是 pending')
})

check('RE2 警告: token 不匹配时 _removeRe2WarnMarker 不得删除他人 pending 标记', () => {
  const mfs = makeMemFs()
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir })
  const otherToken = JSON.stringify({ warnedAt: 123, pid: 424242, start: 'def', status: 'pending' })
  mfs.writeFileSync(statePath, otherToken)
  app._removeRe2WarnMarker(statePath, JSON.stringify({ warnedAt: 999, pid: process.pid, start: 'abc', status: 'pending' }))
  assert.strictEqual(mfs._files.has(statePath), true, 'token 不匹配必须保留他人标记文件（防误删并发进程标记）')
  assert.strictEqual(mfs.readFileSync(statePath), otherToken, '保留的标记内容必须原样不变')
})

// --- 通道健康锁与恢复认领簇（FX3/APP-02：健康状态、认领租约、释放语义）---
// 桩约定同 RE2 簇：makeMemFs + makeRe2App（RE2C=null 但不影响本簇；走 makeRe2WarnApp 同参构造）。
// _updateChannelHealth 依赖 Config.channelHealth + Utils.num + summarizeError —— 用注入参数定制。

function makeHealthApp ({ fs, cacheDir = dir, alive = () => false, start = 'abc', sendAlert, threshold = 3, intervalMs = 3600000 }) {
  return createApp({
    Config: { channelHealth: { enabled: true, consecutiveFailures: threshold, intervalMs } },
    Utils: {
      safeErrorText: (e, d) => String((e && e.message) || d),
      num: (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
    },
    Formatter: {},
    RuleEngine: {},
    FilterEngine: {},
    MessageStore: { cacheDir, _getTombstoneProcessStart: () => start, _isTombstoneLockProcessAlive: () => alive() },
    Network: {},
    Pusher: {},
    fs,
    path: require('path'),
    crypto: require('crypto'),
    readSafeTextResult: (p, maxBytes) => {
      if (!fs.existsSync(p)) return { status: 'missing', text: '' }
      const text = fs.readFileSync(p)
      if (Buffer.byteLength(text) > maxBytes) return { status: 'oversize', text: '' }
      return { status: 'ok', text: String(text) }
    },
    writeAtomic: (p, text) => { fs.writeFileSync(p, text); return true },
    isRegularOrMissing: () => true,
    STATE_TEXT_MAX_BYTES: 262144,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: null,
    RE2_WARN_STATE_FILE: 're2warn.state',
    RE2_MISSING_WARNING: '[re2]',
    summarizeError: (e) => (e && e.message) || 'err',
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => null,
    PKG_VERSION: '0.0.0',
    trimTrailingSlashes: (s) => s,
    compileUserRegex: () => {}
  })
}

const healthPath = dir + '/channel-health.state'

// C1-008：同时抓 warn/error，供「errno 透出 vs 谎报另一轮」两侧断言
async function runHealthWithCapturedConsole (app) {
  const origWarn = console.warn
  const origError = console.error
  const warns = []
  const errs = []
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  console.error = (...a) => errs.push(a.map(String).join(' '))
  try {
    await app._updateChannelHealth({ successfulChannels: ['pushplus'], failures: [] })
  } finally {
    console.warn = origWarn
    console.error = origError
  }
  return { warns, errs }
}

// 变异回归（app mutation RuntimeError）：channelHealth 关闭时 _updateChannelHealth 早退，
// finally 仍会走 _releaseChannelHealthLock。哨兵早已是 null（UnaryOperator 对 null 无从下手），
// 真正挡住「把 stdio 当锁 fd 关掉」的是该方法的 `>2` 守卫：旧实现 -1 → +1 的变异体会在这里
// close(1) 直接关掉 stdout，把测试进程崩成 RuntimeError。
// 这里用 closeSync 观察器把「关 stdio」变成可断言的失败，而不是让进程崩掉。
checkAsync('通道健康锁: 关闭健康观测时不得关闭 stdio fd（>2 守卫回归）', async () => {
  const realFs = require('fs')
  const closed = []
  const spyFs = new Proxy(realFs, {
    get (target, prop) {
      if (prop === 'closeSync') {
        return (fd) => {
          closed.push(fd)
          if (fd > 2) target.closeSync(fd)
        }
      }
      return target[prop]
    }
  })
  const app = makeHealthApp2({ fs: spyFs, enabled: false })
  await app._updateChannelHealth({ successfulChannels: [], failures: [] })
  assert.deepStrictEqual(closed.filter(fd => fd >= 0 && fd <= 2), [],
    `关闭健康观测时清理不得 close stdio fd，实际关闭：${closed.join(',')}`)
})

check('通道健康锁: 释放时拒绝 close stdio fd（0/1/2）', () => {
  const closed = []
  const app = makeHealthApp({
    fs: {
      closeSync: (fd) => closed.push(fd),
      unlinkSync: () => {}
    }
  })
  for (const fd of [0, 1, 2]) app._releaseChannelHealthLock('', fd)
  assert.deepStrictEqual(closed, [], `不得关闭 stdio fd，实际关闭：${closed.join(',')}`)
})

// N2 回归：>2 守卫只管 close，不能把 unlink 一起跳过——fd 落在 stdio 区时锁文件仍必须删除。
// 旧实现把 close 与 unlink 放在同一个 `lockFd > 2` 分支里，0/1/2 时锁文件残留，后续轮次
// 一直被陈旧锁挡在门外（要等 mtime 超龄 + 存活复核才回收，健康状态整段漏更新）。
check('通道健康锁: 释放时 fd 落在 stdio（0/1/2）仍清理锁文件，不得漏 unlink', () => {
  for (const fd of [0, 1, 2]) {
    const closed = []
    const unlinked = []
    const app = makeHealthApp({
      fs: {
        closeSync: (x) => closed.push(x),
        unlinkSync: (p) => unlinked.push(p)
      }
    })
    app._releaseChannelHealthLock(healthPath + '.lock', fd)
    assert.deepStrictEqual(closed, [], `fd=${fd}: 不得关闭 stdio`)
    assert.deepStrictEqual(unlinked, [healthPath + '.lock'], `fd=${fd}: 锁文件必须删除，否则后续轮次一直被挡`)
  }
  // 未取到锁（null / -1）时不得删别人的锁文件
  const unlinked = []
  const app = makeHealthApp({ fs: { closeSync: () => {}, unlinkSync: (p) => unlinked.push(p) } })
  app._releaseChannelHealthLock(healthPath + '.lock', null)
  app._releaseChannelHealthLock(healthPath + '.lock', -1)
  assert.deepStrictEqual(unlinked, [], '未取到锁（null/-1）不得 unlink 他人的锁文件')
})

// N2 回归：>2 分支本身要有牙——此前把 `if (lockFd > 2) closeSync` 整段删掉，套件仍 242/242 全绿。
check('通道健康锁: 释放时 fd>2 必须 close（close 分支不被静默删除）', () => {
  const realFs = require('fs')
  const closed = []
  const app = makeHealthApp({
    fs: {
      closeSync: (fd) => { closed.push(fd); realFs.closeSync(fd) },
      unlinkSync: () => {}
    }
  })
  // 探针必须落在**不可预测**的私有目录里：旧写法 `os.tmpdir() + '/channel-health.state.fdprobe'`
  // 名字可预测、写盘也不带 O_EXCL，同机任何进程都能抢先占位——先建同名目录 ⇒ 这里 `openSync` EISDIR
  // 直接炸（用例在断言前崩），先建同名符号链接 ⇒ `'w'` 打开会把别人的目标文件截成 0 字节而套件照旧
  // 全绿（实测 243/243、受害文件 31 → 0 字节）。CodeQL 视作「Insecure creation of file in the os temp dir」。
  // 前缀按本文件 C5-025 口径用 `xbkunit-`（不是 `xbk-`：后者落进 check-host-clean 的「过期沙箱」命名
  // 空间，被 SIGKILL 后的残留会误拦下一轮 check）；本用例是早期注册的，mkTmpFixture 的 const 尚未初始化，
  // 故就地建目录并在 finally 里整目录删除。
  const tmpDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'xbkunit-fdprobe-'))
  const probePath = path.join(tmpDir, 'probe')
  const probe = realFs.openSync(probePath, 'w')
  try {
    // 前置断言：探针必须真是本用例独占的普通文件（私有目录被同名目录/符号链接顶替时当场点名，
    // 而不是让下面的 EBADF 断言在无关失败形态上给出误导文本）
    assert.ok(realFs.statSync(probePath).isFile(), '探针必须落在 mkdtemp 私有目录里的普通文件上')
    assert.ok(probe > 2, `探针 fd 必须 >2，实际 ${probe}`)
    app._releaseChannelHealthLock(healthPath + '.lock', probe)
    assert.deepStrictEqual(closed, [probe], `fd>2 时必须 close 锁 fd，实际关闭：${closed.join(',') || '无'}`)
    assert.throws(() => realFs.fstatSync(probe), /EBADF/, 'close 之后该 fd 必须已失效')
  } finally {
    try { realFs.closeSync(probe) } catch { /* 已关闭 */ }
    realFs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

check('通道健康锁: 无锁时独占获取成功并写入 pid 令牌；释放删除锁文件', () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs })
  const fd = app._tryAcquireChannelHealthLock(healthPath + '.lock')
  assert.ok(fd >= 0, '无竞争时必须获取成功')
  assert.ok(mfs.readFileSync(healthPath + '.lock').includes(String(process.pid)), '锁文件必须写入 pid 令牌（存活复核/PID 复用判别）')
  app._releaseChannelHealthLock(healthPath + '.lock', fd)
  assert.strictEqual(mfs._files.has(healthPath + '.lock'), false, '释放后锁文件必须删除')
})

check('通道健康锁: 锁被占用且持有进程存活时返回 -1（跳过本轮，不覆盖他人状态）', () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs, alive: () => true })
  mfs.writeFileSync(healthPath + '.lock', '999999:x')
  mfs._touch(healthPath + '.lock', Date.now()) // 新鲜
  assert.strictEqual(app._tryAcquireChannelHealthLock(healthPath + '.lock'), -1, '新鲜锁+存活必须返回 -1')
})

check('通道健康锁: 陈旧锁+持有进程退出时抢占重获', () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs, alive: () => false })
  mfs.writeFileSync(healthPath + '.lock', '999999:dead')
  mfs._touch(healthPath + '.lock', Date.now() - 20000)
  const fd = app._tryAcquireChannelHealthLock(healthPath + '.lock')
  assert.ok(fd >= 0, '陈旧锁必须可抢占')
  app._releaseChannelHealthLock(healthPath + '.lock', fd)
})

check('通道健康锁: 非 EEXIST 异常（如权限）直接返回 -1 不得死循环', () => {
  const mfs = makeMemFs()
  mfs.openSync = (p, flags) => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e }
  const app = makeHealthApp({ fs: mfs })
  assert.strictEqual(app._tryAcquireChannelHealthLock(healthPath + '.lock'), -1, 'EACCES 必须立即放弃')
})

// ----- C1-008 回归：锁失败必须按 errno 分类透出，不得一律谎报「正由另一轮更新」-----
checkAsync('通道健康锁: 非 EEXIST（EACCES）锁失败须打印 errno，不得谎报「正由另一轮更新」', async () => {
  const mfs = makeMemFs()
  mfs.openSync = () => { const e = new Error('EACCES: permission denied, open ...'); e.code = 'EACCES'; throw e }
  const app = makeHealthApp({ fs: mfs })
  const { warns, errs } = await runHealthWithCapturedConsole(app)
  assert.ok(errs.some(m => m.includes('EACCES')), `锁获取失败必须在错误日志里带 errno：errs=${JSON.stringify(errs)}`)
  assert.strictEqual(warns.some(m => m.includes('正由另一轮更新')), false,
    `非 EEXIST 失败不得谎报另一轮占用：warns=${JSON.stringify(warns)}`)
})

checkAsync('通道健康锁: 陈旧锁 unlink 失败（EROFS）须打印 errno，不得谎报「正由另一轮更新」', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(healthPath + '.lock', '999999:dead')
  mfs._touch(healthPath + '.lock', Date.now() - 20000)
  mfs.unlinkSync = () => { const e = new Error('EROFS: read-only file system'); e.code = 'EROFS'; throw e }
  const app = makeHealthApp({ fs: mfs, alive: () => false })
  const { warns, errs } = await runHealthWithCapturedConsole(app)
  assert.ok(errs.some(m => m.includes('EROFS')), `unlink 失败必须在错误日志里带 errno：errs=${JSON.stringify(errs)}`)
  assert.strictEqual(warns.some(m => m.includes('正由另一轮更新')), false,
    `unlink 失败不得谎报另一轮占用：warns=${JSON.stringify(warns)}`)
})

checkAsync('通道健康锁: 抢占后二次 open 失败（EACCES）须打印 errno，不得谎报「正由另一轮更新」', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(healthPath + '.lock', '999999:dead')
  mfs._touch(healthPath + '.lock', Date.now() - 20000)
  const realOpen = mfs.openSync
  let wxCalls = 0
  mfs.openSync = (p, flags) => {
    if (flags === 'wx') {
      wxCalls++
      if (wxCalls === 2) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e }
    }
    return realOpen(p, flags)
  }
  const app = makeHealthApp({ fs: mfs, alive: () => false })
  const { warns, errs } = await runHealthWithCapturedConsole(app)
  assert.strictEqual(wxCalls, 2, '陈旧锁回收后必须再试一次 open')
  assert.ok(errs.some(m => m.includes('EACCES')), `二次 open 失败必须在错误日志里带 errno：errs=${JSON.stringify(errs)}`)
  assert.strictEqual(warns.some(m => m.includes('正由另一轮更新')), false,
    `二次 open 失败不得谎报另一轮占用：warns=${JSON.stringify(warns)}`)
})

checkAsync('通道健康锁: EEXIST+持有者存活仍打印「正由另一轮更新」（真实并发不得被说成故障）', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(healthPath + '.lock', '999999:x')
  mfs._touch(healthPath + '.lock', Date.now())
  const app = makeHealthApp({ fs: mfs, alive: () => true })
  const { warns, errs } = await runHealthWithCapturedConsole(app)
  assert.ok(warns.some(m => m.includes('正由另一轮更新')), `持有者存活必须按并发处理：warns=${JSON.stringify(warns)}`)
  assert.strictEqual(errs.length, 0, `真实并发不应进错误日志：errs=${JSON.stringify(errs)}`)
})

check('恢复认领: _newChannelRecoverClaim 两次生成不重复（含 pid 前缀）', () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs })
  const a = app._newChannelRecoverClaim()
  const b = app._newChannelRecoverClaim()
  assert.notStrictEqual(a, b, '两次认领令牌不得相同')
  assert.ok(a.startsWith(String(process.pid) + '-'), '令牌应以 pid 开头')
})

check('恢复认领: 租约内(60s)的 pending+claim 视为存活', () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs })
  const now = Date.now()
  assert.strictEqual(app._isChannelRecoverClaimAlive({ recoverAlertClaim: 'c1', recoverAlertClaimAt: now - 1000 }, now), true, '1s 前的认领必须在 60s 租约内')
  assert.strictEqual(app._isChannelRecoverClaimAlive({ recoverAlertClaim: 'c1', recoverAlertClaimAt: now - 61000 }, now), false, '61s 前的认领必须已过期')
  assert.strictEqual(app._isChannelRecoverClaimAlive(null, now), false, 'null entry 必须视为失效')
  assert.strictEqual(app._isChannelRecoverClaimAlive({ recoverAlertClaim: '', recoverAlertClaimAt: now }, now), false, '空 claim 必须失效')
  assert.strictEqual(app._isChannelRecoverClaimAlive({ recoverAlertClaim: 'c', recoverAlertClaimAt: 'NaN' }, now), false, '非法 claimedAt 必须失效（宁可重发不卡死）')
})

checkAsync('恢复认领释放: 令牌匹配才清 pending；不匹配不动作', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs })
  mfs.writeFileSync(healthPath, JSON.stringify({
    wxpusher: { consecutiveFailures: 3, lastFailureAt: 1, lastAlertAt: 2, lastRecoveredAt: 0, recoverAlertPending: true, recoverAlertClaim: 'tok-1', recoverAlertClaimAt: Date.now() }
  }))
  // 不匹配的 claim：不得清 pending
  await app._releaseChannelRecoverClaim(healthPath, 'wxpusher', 'other-token')
  let state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.wxpusher.recoverAlertPending, true, 'claim 不匹配不得动作')
  // 匹配：释放认领（FX3 语义=删 claim、保留 pending 与失败计数，下一轮无需等租约即可重发）
  await app._releaseChannelRecoverClaim(healthPath, 'wxpusher', 'tok-1')
  state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.wxpusher.recoverAlertPending, true, '匹配 claim 释放后 pending 必须保留（下一轮重发）')
  assert.strictEqual(state.wxpusher.recoverAlertClaim, undefined, '匹配 claim 释放后 claim 必须删除（允许重发）')
  assert.strictEqual(state.wxpusher.consecutiveFailures, 3, '释放认领必须保留失败计数（下一轮仍可触发恢复）')
})

checkAsync('恢复认领清零: 通道恢复成功后计数清零、lastRecoveredAt 更新', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs })
  const claim = 'tok-9'
  mfs.writeFileSync(healthPath, JSON.stringify({
    wxpusher: { consecutiveFailures: 3, lastFailureAt: 1, lastAlertAt: 2, lastRecoveredAt: 0, recoverAlertPending: true, recoverAlertClaim: claim, recoverAlertClaimAt: Date.now() }
  }))
  await app._clearChannelRecoverPending(healthPath, 'wxpusher', claim)
  const state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.wxpusher.consecutiveFailures, 0, '恢复确认后失败计数必须清零')
  assert.ok(state.wxpusher.lastRecoveredAt > 0, 'lastRecoveredAt 必须更新')
  assert.strictEqual(state.wxpusher.recoverAlertPending, undefined, 'pending 必须清除')
})

// --- _updateChannelHealth 主流程用例（失败计数 / 告警入队 / 恢复认领 / 状态损坏防御）---
// _sendAlert 经 makeHealthApp 无注入——检查其实现依赖 getNotify/Pusher。用 sendAlert 注入参数版本。
function makeHealthApp2 ({ fs, cacheDir = dir, alive = () => false, sendAlert, threshold = 2, intervalMs = 3600000, pusher, writeOk = true, enabled = true, writeLog = null }) {
  return createApp({
    Config: { channelHealth: { enabled, consecutiveFailures: threshold, intervalMs } },
    Utils: {
      safeErrorText: (e, d) => String((e && e.message) || d),
      num: (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
    },
    Formatter: {},
    RuleEngine: {},
    FilterEngine: {},
    MessageStore: { cacheDir, _getTombstoneProcessStart: () => 's', _isTombstoneLockProcessAlive: () => alive() },
    Network: {},
    Pusher: pusher || {},
    fs,
    path: require('path'),
    crypto: require('crypto'),
    readSafeTextResult: (p, maxBytes) => {
      if (!fs.existsSync(p)) return { status: 'missing', text: '' }
      const text = fs.readFileSync(p)
      if (Buffer.byteLength(text) > maxBytes) return { status: 'oversize', text: '' }
      return { status: 'ok', text: String(text) }
    },
    // writeOk（参照 makeLogApp 的 opts.writeOk 先例）：false 模拟 writeAtomic 失败，覆盖 _writeState 短路分支
    // v3.531（O4-1）：writeLog 收集每次写入的 { path, text, options }——用来证明「内容没变就不写」
    // 与「哪些调用点带 durable:false」，不依赖内存 fs 的 mtime 精度。
    writeAtomic: (p, text, label, options) => {
      if (writeLog) writeLog.push({ path: p, text, label, options })
      fs.writeFileSync(p, text)
      return writeOk
    },
    isRegularOrMissing: () => true,
    STATE_TEXT_MAX_BYTES: 262144,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: null,
    RE2_WARN_STATE_FILE: 're2warn.state',
    RE2_MISSING_WARNING: '[re2]',
    summarizeError: (e) => (e && e.message) || 'err',
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => null,
    PKG_VERSION: '0.0.0',
    trimTrailingSlashes: (s) => s,
    compileUserRegex: () => {}
  })
}

checkAsync('健康更新: 单次失败计 1、未达阈值不入告警', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs, threshold: 3 })
  await app._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  const state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.pushdeer.consecutiveFailures, 1, '一次失败必须计 1')
  assert.strictEqual(state.pushdeer.lastFailureAt > 0, true, 'lastFailureAt 必须落盘')
})

checkAsync('健康更新: 连续失败达阈值入告警 + lastAlertAt 即时落盘（APP2-01 限频按尝试计时）', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs, threshold: 2 })
  // 预置已失败 1 次
  mfs.writeFileSync(healthPath, JSON.stringify({ pushdeer: { consecutiveFailures: 1, lastFailureAt: 1, lastAlertAt: 0, lastRecoveredAt: 0 } }))
  await app._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'again' }] })
  const state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.pushdeer.consecutiveFailures, 2, '计数应累到阈值 2')
  assert.ok(state.pushdeer.lastAlertAt > 0, '达到阈值必须即时落盘 lastAlertAt（APP2-01，防告警通道挂掉时限频失效每轮重发）')
})

checkAsync('健康更新: 恢复告警送达确认后清零（APP2-02 闭环：pending/claim/计数全清）', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs, threshold: 2, pusher: { send: async () => {} } })
  mfs.writeFileSync(healthPath, JSON.stringify({ pushdeer: { consecutiveFailures: 2, lastFailureAt: 1, lastAlertAt: 5, lastRecoveredAt: 0, recoverAlertPending: true } }))
  await app._updateChannelHealth({ successfulChannels: ['pushdeer'], failures: [] })
  const state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.pushdeer.consecutiveFailures, 0, '恢复确认送达后失败计数必须清零（APP2-02）')
  assert.ok(state.pushdeer.recoverAlertPending === undefined, '确认送达后 pending 必须清除')
  assert.ok(state.pushdeer.recoverAlertClaim === undefined, '确认送达后 claim 必须清除')
  assert.ok(state.pushdeer.lastRecoveredAt > 0, 'lastRecoveredAt 必须更新')
})

checkAsync('健康更新: 恢复告警发送失败释放认领、保留 pending 与计数（FX3 重发语义）', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs, threshold: 2, pusher: { send: async () => { throw new Error('down') } } })
  mfs.writeFileSync(healthPath, JSON.stringify({ pushdeer: { consecutiveFailures: 2, lastFailureAt: 1, lastAlertAt: 5, lastRecoveredAt: 0, recoverAlertPending: true } }))
  await app._updateChannelHealth({ successfulChannels: ['pushdeer'], failures: [] })
  const state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.pushdeer.consecutiveFailures, 2, '发送失败时失败计数必须保留（APP2-02 不丢）')
  assert.strictEqual(state.pushdeer.recoverAlertPending, true, '发送失败时 pending 必须保留（下一轮重发）')
  assert.ok(state.pushdeer.recoverAlertClaim === undefined, '发送失败必须释放本次认领（FX3：无需等租约即可重发）')
})

checkAsync('健康更新: 状态文件损坏时跳过本轮以保留原文件', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs })
  mfs.writeFileSync(healthPath, 'not-json{{')
  await app._updateChannelHealth({ successfulChannels: ['x'], failures: [] })
  assert.strictEqual(mfs.readFileSync(healthPath), 'not-json{{', '损坏状态必须原样保留（不得覆盖）')
})

// S2 唯一的行为收紧：整表「有记录但无一合格」= 读侧判 invalid 的同一份文件。生产侧必须与
// 紧邻的「JSON 损坏」分支同方向 fail-closed——跳过本轮、原文件逐字节保留；**不得**按空表重建
// 后覆盖写盘（整表丢弃会抹掉其它通道的记录与 recoverAlertPending/recoverAlertClaim，且与
// SYSTEM_CONTRACT「读失败时写侧 fail-closed，不得以空状态覆盖」相抵）。
// 回退即红：把生产侧改回 `if (!validateChannelHealth(state)) state = {}`，本用例第一条断言必红。
checkAsync('健康更新: 全坏表按读失败 fail-closed——跳过本轮、原文件逐字节保留（不重建、不丢恢复认领）', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs, threshold: 1 })
  // 全坏：唯一记录的 consecutiveFailures 是字符串 ⇒ 该条不合格 ⇒ 整表 invalid；
  // 但它同时带着待发送的恢复认领字段，重建路径会把它们一起抹掉。
  const corrupt = JSON.stringify({
    pushdeer: { consecutiveFailures: '2', lastFailureAt: 1, lastAlertAt: 5, lastRecoveredAt: 7, recoverAlertPending: true, recoverAlertClaim: 'tok-1' }
  })
  mfs.writeFileSync(healthPath, corrupt)
  const before = mfs.readFileSync(healthPath)
  const origError = console.error
  const errs = []
  console.error = (...a) => errs.push(a.map(String).join(' '))
  try {
    await app._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  } finally {
    console.error = origError
  }
  assert.strictEqual(mfs.readFileSync(healthPath), before,
    '全坏表必须原样保留（不得以空表重建后覆盖；恢复告警认领字段不得被丢弃）')
  assert.strictEqual(mfs._files.has(healthPath + '.lock'), false, '跳过路径必须释放锁（finally 语义）')
  assert.ok(errs.some(s => s.includes('跳过本轮健康更新')), `必须留一行 error 告警（不得静默跳过），实际：${JSON.stringify(errs)}`)
  // 反向对照：同一份坏记录改成「一条合格记录」后同配置必须照常写入（证明上面的不变来自整表判据，
  // 而不是用例把写入路径整个卡死了）。
  const mfs2 = makeMemFs()
  const app2 = makeHealthApp2({ fs: mfs2, threshold: 1 })
  mfs2.writeFileSync(healthPath, JSON.stringify({ ok: { consecutiveFailures: 0, lastFailureAt: 0, lastAlertAt: 0 } }))
  await app2._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  const after2 = JSON.parse(mfs2.readFileSync(healthPath))
  assert.strictEqual(after2.pushdeer && after2.pushdeer.consecutiveFailures, 1, '合格表必须照常更新（fail-closed 只针对全坏表）')
})

// 边界：一条好一条坏 = 整表可读（validateChannelHealth 的逐条容错），生产侧必须继续写入并原样
// 保留未被本轮触及的坏记录——防止把「全坏才跳过」误收紧成「有任何坏记录就整轮跳过」。
checkAsync('健康更新: 一条好一条坏仍按可用表继续写入（全坏 fail-closed 不得误伤混合表）', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs, threshold: 3 })
  mfs.writeFileSync(healthPath, JSON.stringify({
    good: { consecutiveFailures: 0, lastFailureAt: 0, lastAlertAt: 0 },
    bad: { consecutiveFailures: 'x' }
  }))
  await app._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  const state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.pushdeer.consecutiveFailures, 1, '混合表必须照常累计（不得整轮跳过）')
  assert.deepStrictEqual(state.good, { consecutiveFailures: 0, lastFailureAt: 0, lastAlertAt: 0 }, '合格记录必须原样保留')
  assert.deepStrictEqual(state.bad, { consecutiveFailures: 'x' }, '未被本轮触及的坏记录按逐条容错原样保留（读侧逐条过滤）')
})

checkAsync('健康更新: 锁被他人持有时跳过本轮且不动状态文件', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp2({ fs: mfs, alive: () => true })
  mfs.writeFileSync(healthPath + '.lock', '999999:x')
  mfs._touch(healthPath + '.lock', Date.now())
  mfs.writeFileSync(healthPath, JSON.stringify({ pushdeer: { consecutiveFailures: 1, lastFailureAt: 1, lastAlertAt: 0, lastRecoveredAt: 0 } }))
  const before = mfs.readFileSync(healthPath)
  await app._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'x' }] })
  assert.strictEqual(mfs.readFileSync(healthPath), before, '拿不到锁必须整轮跳过（不能覆盖另一轮状态）')
})

checkAsync('通道健康: 状态写入失败时提前返回（不入队告警、释放锁）', async () => {
  const mfs = makeMemFs()
  const sent = []
  const app = makeHealthApp2({ fs: mfs, threshold: 1, pusher: { send: async (t) => { sent.push(t) } }, writeOk: false })
  await app._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  assert.strictEqual(sent.length, 0, '状态写入失败必须提前返回，告警不得入队发送')
  assert.strictEqual(mfs._files.has(healthPath + '.lock'), false, '提前返回路径必须释放锁（finally 语义）')
  // 反向对照：writeOk 恢复 true 后同轮可正常入队（证明短路来自写入失败而非阈值/桩配置）
  const app2 = makeHealthApp2({ fs: makeMemFs(), threshold: 1, pusher: { send: async (t) => { sent.push(t) } } })
  await app2._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  assert.strictEqual(sent.length, 1, 'writeOk 正常时同配置应入队告警')
})

// --- v3.531（O4-1）：channel-health.state 写前比较 ---
// 回退即红：把生产侧 `_writeStateIfChanged(...)` 改回无条件 `_writeState(...)`，第一条用例的
// 「第二次写入次数为 0」立刻变红；把 previousText 判据改成「缺失也当相同」或直接 return true，
// 第三条（文件 missing ⇒ 首次必写）变红。
checkAsync('O4-1 健康状态写前比较：内容与磁盘逐字节相同 ⇒ 第二次不落盘、文件字节不变', async () => {
  const mfs = makeMemFs()
  const writes = []
  const app = makeHealthApp2({ fs: mfs, writeLog: writes })
  // 首轮：文件缺失 ⇒ 必须写（不得把「读不到」当「内容相同」）
  await app._updateChannelHealth({ successfulChannels: [], failures: [] })
  assert.strictEqual(writes.length, 1, '文件不存在时首次必须落盘（missing ⇒ 退回 _writeState）')
  const afterFirst = mfs.readFileSync(healthPath)
  // 第二轮：state 仍是 {}，与磁盘内容逐字节相同 ⇒ 跳过原子写
  await app._updateChannelHealth({ successfulChannels: [], failures: [] })
  assert.strictEqual(writes.length, 1, `内容没变时不得再落盘（实测又写了 ${writes.length - 1} 次）`)
  assert.strictEqual(mfs.readFileSync(healthPath), afterFirst, '跳过写盘时文件字节必须不变（inode/mtime 也不变）')
  assert.strictEqual(mfs._files.has(healthPath + '.lock'), false, '跳过路径也必须释放锁（finally 语义）')
})

checkAsync('O4-1 健康状态写前比较：计数器变化 ⇒ 必写（内容含 consecutiveFailures:1）', async () => {
  const mfs = makeMemFs()
  const writes = []
  const app = makeHealthApp2({ fs: mfs, writeLog: writes })
  await app._updateChannelHealth({ successfulChannels: [], failures: [] }) // 先落一份 {}
  assert.strictEqual(writes.length, 1)
  await app._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  assert.strictEqual(writes.length, 2, '计数器变化必须落盘（内容与磁盘不同）')
  assert.ok(writes[1].text.includes('"consecutiveFailures":1'), `落盘内容必须含 consecutiveFailures:1：${writes[1].text}`)
  const state = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(state.pushdeer.consecutiveFailures, 1, '磁盘上必须看到本次累计')
})

checkAsync('O4-1 健康状态写前比较：文件 missing ⇒ 首次必写（不得跳过）', async () => {
  const mfs = makeMemFs()
  const writes = []
  const app = makeHealthApp2({ fs: mfs, writeLog: writes })
  assert.strictEqual(mfs.existsSync(healthPath), false, '前置：状态文件不存在')
  await app._updateChannelHealth({ successfulChannels: [], failures: [] })
  assert.strictEqual(writes.length, 1, 'missing 时首次必须写一次')
  assert.deepStrictEqual(Object.keys(JSON.parse(mfs.readFileSync(healthPath))), [], '空表照旧落盘为 {}')
})

// --- v3.531（O4-2）：report.state 跳过 fsync，channel-health 保持 durable ---
// 回退即红：删掉 _persistReportState 里的 { durable: false } ⇒ 本用例第一条断言红；
// 把 channel-health 也改成 durable:false ⇒ 第二条断言红。
checkAsync('O4-2 report.state 去 fsync：_persistReportState 传 {durable:false}，channel-health 不带该选项', async () => {
  const reportWrites = []
  const { app } = makeLogApp({
    writeAtomic: (p, t, label, options) => {
      reportWrites.push({ path: p, text: t, label, options })
      return true
    }
  })
  assert.strictEqual(app._persistReportState('/p/report.state', { runs: 1 }), true)
  assert.strictEqual(reportWrites.length, 1, '日报状态每轮仍写一次（保留 tmp+rename 原子提交）')
  assert.deepStrictEqual(reportWrites[0].options, { durable: false },
    `report.state 必须显式去掉 fsync：${JSON.stringify(reportWrites[0].options)}`)

  const healthWrites = []
  const mfs = makeMemFs()
  const hApp = makeHealthApp2({ fs: mfs, threshold: 1, writeLog: healthWrites })
  await hApp._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  assert.strictEqual(healthWrites.length, 1, '前置：健康状态写入一次')
  assert.ok(!healthWrites[0].options || healthWrites[0].options.durable !== false,
    `channel-health.state 必须保持持久写（不得带 durable:false）：${JSON.stringify(healthWrites[0].options)}`)
})

// 本簇的状态文件路径全部取自**私有 mkdtemp 目录**，不写可预测的 /tmp 文件名
// （Sonar「Make sure publicly writable directories are used safely here」/ CWE-377：公共可写目录里的
// 固定名可被他人抢占/预建；本仓 6369482 已把记账文件统一改成 mkdtemp 私有目录，此处照同一口径）。
// 注意：下面 AP-1…AP-3 用的是**注入的假 fs**，这些路径只是字符串、不落真磁盘，但命名口径仍按真实环境执行。
//
// C5-025：本文件的临时夹具一律走 `xbkunit-` 前缀 + 进程退出兜底清理，不再用 `xbk-`。
// 为什么：scripts/check-host-clean.js 把 <tmp>/xbk-* 当作「套件/变异沙箱」，残留超过 30min 就判
// 主机脏并给出 rm -rf 建议（实测 inspect()：61min 的 xbk-app-unit-* → ok=false、dirs 点名）。本文件
// 的夹具不是那种沙箱，被 SIGKILL 后残留会被下一轮 `npm run check` 误拦。改名后该门禁不再替我们清场，
// 所以用 exit 钩子自己清（与 AP_ROOT 原有兜底同口径）——两条都不丢。
const TMP_FIXTURES = []
function mkTmpFixture (tag) {
  const realFs = require('fs')
  const d = realFs.mkdtempSync(path.join(os.tmpdir(), 'xbkunit-' + tag))
  TMP_FIXTURES.push(d)
  return d
}
process.once('exit', () => {
  const realFs = require('fs')
  for (const d of TMP_FIXTURES) {
    try { realFs.rmSync(d, { recursive: true, force: true }) } catch (e) { /* 退出路径忽略清理失败 */ }
  }
})
const AP_ROOT = (() => {
  const realFs = require('fs')
  const d = mkTmpFixture('app-unit-')
  try { realFs.chmodSync(d, 0o700) } catch (e) { /* 某些 FUSE 挂载不允许 chmod：目录名仍不可预测 */ } // nosemgrep（d 是 mkdtempSync 独占产物，无外部输入）
  return d
})()
// 唯一的动态来源是 mkdtemp 私有目录 + 本文件内硬编码的文件名常量，不接受任何外部输入
// ⇒ Codacy 的 pathtraversal-non-literal-fs-filename 在此是结构性误报（口径同 xbk_storage.js:17 与 .codacy.yml 里 test_storage.js 的说明）
const apPath = (name) => path.join(AP_ROOT, name) // nosemgrep

// C5-025 守卫：本文件的临时夹具（哪怕 61 分钟没动）不得被 check-host-clean 当成过期沙箱。
// 反例：夹具用 xbk- 前缀时，findStaleSandboxes 会把 61min 的目录点名成「过期沙箱」并判主机脏——
// 一次 SIGKILL 残留就能让下一轮 `npm run check` 以「主机脏」拒跑（本机已端到端复现）。
check('C5-025 夹具命名：本文件的临时目录不落进 check-host-clean 的沙箱命名空间', () => {
  const realFs = require('fs')
  const { findStaleSandboxes, activityMtimeMs } = require('./scripts/check-host-clean')
  // ① 行为侧：真建一个夹具、把 mtime 拨到 61 分钟前，门禁的判据不得把它当残留
  const d = mkTmpFixture('namespace-probe-')
  try {
    const past = new Date(Date.now() - 61 * 60000)
    realFs.utimesSync(d, past, past)
    assert.deepStrictEqual(
      findStaleSandboxes([{ p: d, mtimeMs: activityMtimeMs(d) }], Date.now(), 30 * 60000), [],
      `夹具目录 ${d} 落进了 check-host-clean 的沙箱命名空间：残留 >30min 会被判主机脏并误拦 check`)
  } finally {
    realFs.rmSync(d, { recursive: true, force: true })
  }
  // ② 源码侧：不允许再有绕过 mkTmpFixture 的裸 xbk- mkdtemp（注释里的示例不会命中，需带 mkdtempSync(）
  const raw = realFs.readFileSync(__filename, 'utf8').match(/mkdtempSync\(path\.join\(os\.tmpdir\(\), 'xbk-/g) || []
  assert.strictEqual(raw.length, 0, `本文件不得再有裸 xbk- 前缀的 mkdtempSync（应走 mkTmpFixture）：实际 ${raw.length} 处`)
})

// ===== G11-AP：RE2 标记原子写 / PID 复用识别 / 通道健康降级（c8 实测 xbk_app.js 分支 86.06%，
// L341-350 与 L524-530 与 L843-845 与 L917-918 均未达）=====
// 这四条全是「跨平台与故障降级」分支：Linux 上 rename 天然覆盖，Windows 的 EPERM 重试永不执行；
// PID 复用、状态读取非 ok/missing、健康更新整体抛错在正常环境也走不到。它们一旦写坏（例如重试退化成
// 直接写目标），本机全绿、生产的半写状态文件被后续判为损坏 → 当天 re2 提醒被永久压制。
check('AP-1 _writeRe2WarnMarkerAtomic：Windows rename 失败必须先删目标再重试 rename（不得退化为直接写目标）', () => {
  const files = new Map()
  const seq = []
  let renameFails = 1 // 第一次 rename 模拟 Windows「目标已存在」失败
  const fakels = {
    writeFileSync: (p, text, opts) => {
      seq.push('write')
      if (opts && opts.flag === 'wx' && files.has(p)) { const e = new Error('EEXIST'); e.code = 'EEXIST'; throw e }
      files.set(String(p), String(text))
    },
    renameSync: (a, b) => {
      seq.push('rename')
      if (renameFails > 0) {
        renameFails -= 1
        const e = new Error('EPERM: operation not permitted, rename')
        e.code = 'EPERM'
        throw e
      }
      if (!files.has(String(a))) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
      files.set(String(b), files.get(String(a)))
      files.delete(String(a))
    },
    unlinkSync: (p) => {
      seq.push('unlink:' + (String(p).endsWith('.tmp') ? 'tmp' : 'target'))
      if (!files.has(String(p))) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
      files.delete(String(p))
    }
  }
  const a = makeApp({ fs: fakels })
  const statePath = apPath('re2-marker.state')
  files.set(statePath, '旧标记') // 目标已存在 ⇒ Windows 上 rename 必失败
  assert.strictEqual(a._writeRe2WarnMarkerAtomic(statePath, '新标记'), true, '重试成功后必须返回 true')
  assert.strictEqual(files.get(statePath), '新标记', '目标内容必须是本次写入的')
  assert.deepStrictEqual(seq, ['write', 'rename', 'unlink:target', 'rename'],
    `顺序必须是 tmp 独占创建 → rename 失败 → 删目标 → 重试 rename（实际 ${JSON.stringify(seq)}）`)
  assert.ok(![...files.keys()].some(k => k.endsWith('.tmp')), '不得残留 .tmp')
})

check('AP-2 _writeRe2WarnMarkerAtomic：目标删除失败必须被吞掉后仍重试；两次 rename 都失败 ⇒ 清 tmp 返回 false 且不抛穿', () => {
  // 分支①：unlink 抛 ENOENT（目标恰好已被别人删）⇒ 忽略后重试 rename 应成功
  const files = new Map([[apPath('ap2.state'), '旧']])
  let renameFails = 1
  const fsA = {
    writeFileSync: (p, text, opts) => {
      if (opts && opts.flag === 'wx' && files.has(p)) { const e = new Error('EEXIST'); e.code = 'EEXIST'; throw e }
      files.set(String(p), String(text))
    },
    renameSync: (a, b) => {
      if (renameFails > 0) { renameFails -= 1; const e = new Error('EPERM'); e.code = 'EPERM'; throw e }
      files.set(String(b), files.get(String(a)))
      files.delete(String(a))
    },
    unlinkSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
  }
  const aA = makeApp({ fs: fsA })
  assert.strictEqual(aA._writeRe2WarnMarkerAtomic(apPath('ap2.state'), 'x'), true,
    '目标已被他人删除时 unlink 抛 ENOENT 必须被吞掉，重试 rename 仍应成功')
  // 分支②：两次 rename 都失败 ⇒ 外层 catch 尽力清 tmp、返回 false，且 unlink 自身抛错不得外泄
  const unlinkTargets = []
  let threwOutward = null
  const fsB = {
    writeFileSync: (p, text) => { files.set(String(p), String(text)) },
    renameSync: () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e },
    unlinkSync: (p) => { unlinkTargets.push(String(p)); const e = new Error('EPERM'); e.code = 'EPERM'; throw e }
  }
  const aB = makeApp({ fs: fsB })
  try {
    assert.strictEqual(aB._writeRe2WarnMarkerAtomic(apPath('ap2-fail.state'), 'x'), false, '重试仍失败必须返回 false')
  } catch (e) { threwOutward = e }
  assert.strictEqual(threwOutward, null,
    `清理链上的抛错绝不能外泄（调用方在提醒主链上）：${threwOutward && threwOutward.message}`)
  assert.strictEqual(unlinkTargets.length, 2,
    `两次 rename 都失败时必须先试删目标、再清 .tmp（实际 ${JSON.stringify(unlinkTargets)}）`)
  assert.ok(unlinkTargets[1].endsWith('.tmp'), `最后一次清理必须针对本次的 .tmp：${JSON.stringify(unlinkTargets)}`)
  assert.ok(files.has(apPath('ap2-fail.state')) === false, '目标文件绝不得被直接写入（半写状态会让当天提醒被永久压制）')
})

for (const c of [
  { start: '111', actualStart: '222', kill: 'ok', expect: true, why: '同 PID 不同启动时钟 ⇒ PID 已被复用，必须判残留' },
  { start: '111', actualStart: '111', kill: 'ok', expect: false, why: '时钟一致 ⇒ 同一进程，绝不得回收（否则当天重复提醒）' },
  { start: '111', actualStart: null, kill: 'ok', expect: false, why: '读不到进程启动时钟 ⇒ 证据不足，保守保留' },
  { start: 'abc', actualStart: '222', kill: 'ok', expect: false, why: 'start 非纯数字 ⇒ 不做 incarnation 判定' },
  { start: undefined, actualStart: '222', kill: 'ok', expect: false, why: '缺 start 字段 ⇒ 保守保留' },
  { start: '111', actualStart: '222', kill: 'ESRCH', expect: true, why: '进程不存在 ⇒ pending 即崩溃残留' },
  { start: '111', actualStart: '111', kill: 'EPERM', expect: false, why: 'EPERM=存在但无权限 ⇒ 仍按存活处理' }
]) {
  check(`AP-3 _isRe2WarnMarkerStale（start=${String(c.start)} / 实测时钟=${String(c.actualStart)} / kill=${c.kill}）：${c.why}`, () => {
    const marker = JSON.stringify({ warnedAt: 1, status: 'pending', pid: process.pid, start: c.start })
    const a = makeApp({
      fs: { readFileSync: () => marker },
      MessageStore: { _getTombstoneProcessStart: () => c.actualStart }
    })
    const origKill = process.kill
    process.kill = c.kill === 'ok'
      ? origKill
      : () => { const e = new Error('kill'); e.code = c.kill; throw e }
    try {
      assert.strictEqual(a._isRe2WarnMarkerStale(apPath('ap3.state')), c.expect)
    } finally {
      process.kill = origKill
    }
  })
}

checkAsync('AP-4 通道健康：状态读取非 ok/missing（超限）⇒ 跳过本轮并留诊断，绝不当作「无历史」重置', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(healthPath, 'x'.repeat(300000)) // 超 STATE_TEXT_MAX_BYTES(262144) ⇒ oversize
  const before = mfs.readFileSync(healthPath)
  const sent = []
  const a = makeHealthApp2({ fs: mfs, threshold: 1, pusher: { send: async (t) => { sent.push(t) } } })
  const errs = []
  const origErr = console.error
  console.error = (...x) => errs.push(x.map(String).join(' '))
  try {
    await a._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  } finally {
    console.error = origErr
  }
  assert.ok(errs.some(l => l.includes('通道健康状态读取失败') && l.includes('跳过本轮健康更新')),
    `必须点名读取失败与「跳过本轮」：${JSON.stringify(errs)}`)
  assert.ok(errs.some(l => l.includes('(oversize)')), '诊断必须带真实状态码，便于区分超限/损坏/IO')
  assert.strictEqual(sent.length, 0, '状态读不到时不得入队告警（阈值失去依据，误报比沉默更糟）')
  assert.strictEqual(mfs.readFileSync(healthPath), before, '读失败时绝不得覆写状态文件（否则连续失败计数被清零）')
})

checkAsync('AP-5 通道健康：更新过程整体抛错 ⇒ 补一行 WARN 留痕且仍释放锁（“仅作观测”不等于隐身）', async () => {
  const mfs = makeMemFs()
  const a = makeHealthApp2({ fs: mfs, threshold: 1, pusher: { send: async () => {} } })
  const logged = []
  a._writeRunLog = (line) => { logged.push(line); return true }
  a._readSafeState = () => { throw new Error('state read boom') }
  await a._updateChannelHealth({ successfulChannels: [], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  assert.ok(logged.some(l => l.includes('WARN 通道健康更新异常')),
    `异常必须留一行 WARN（旧实现完全静默，通道健康可能永久不更新而无人知）：${JSON.stringify(logged)}`)
  assert.ok(logged.some(l => l.includes('state read boom')), '留痕必须带上根因文本')
  assert.strictEqual(mfs._files.has(healthPath + '.lock'), false, '异常路径也必须释放健康更新锁（finally 语义）')
})

// ============================================================
// 过滤规则覆盖文件（xbk_filter_store）→ App.run 生效 / 损坏降级回归
//
// 与上方纯方法用例不同，这一段**真调 App.run**（同一进程连续多轮）：
//   · 依赖装配走与生产同一批工厂（createUtils/Formatter/RuleEngine/FilterEngine/MessageStore），
//     只有 Network.fetchData 与 Pusher.send 是桩——不触网、不推送；
//   · cacheDir 是 os.tmpdir() 下的临时目录（Config 副本与 XBK_CACHE_DIR 同指向：MessageStore
//     的 getter 只接受根内 cache.dir，临时目录必须走部署开关才真正生效），断言后递归删除；
//   · 覆盖文件按轮改写，证明「保存后下一轮生效」，且代码默认层 Config.filter 全程不被污染。
// ============================================================
function buildFilterRunHarness (cacheDir, over = {}) {
  const realFs = require('fs')
  const nodeCrypto = require('crypto')
  const {
    createUtils, FILTER_FIELDS, DEFAULT_MAX_SIZE, STATE_TEXT_MAX_BYTES, MESSAGE_CACHE_MAX_BYTES,
    TOMBSTONE_MAX_KEYS, TOMBSTONE_MAX_BYTES, TOMBSTONE_LOCK_STALE_MS, normalize, trimTrailingSlashes
  } = require('./xbk_utils')
  const { createFormatter } = require('./xbk_formatter')
  const { createRuleEngine } = require('./xbk_rules')
  const { createFilterEngine } = require('./xbk_filter')
  const { createMessageStore } = require('./xbk_message_store')
  const { readSafeTextResult, writeAtomic, writeAtomicIfAbsent, isRegularOrMissing } = require('./xbk_storage')
  const { summarizeError } = require('./xbk_failure_policy')
  const FilterStore = require('./xbk_filter_store')
  const baseConfig = require('./xbk_function_v3').Config
  // 代码默认层只读：这里深拷贝一份给被测 App，生产 Config 全程不被修改（下方有深比较断言）。
  const Config = JSON.parse(JSON.stringify(baseConfig))
  Config.cache.dir = cacheDir
  Config.domain = 'https://example.invalid'
  Config.api.pushUrl = 'https://example.invalid/plus/json/push.json'
  Config.api.retry = 0
  Config.alert = { enabled: false, intervalMs: 0 }
  Config.report = { enabled: false }
  Config.channelHealth = { enabled: false }
  Config.diagnostics = { filterLog: { enabled: false, maxDetailsPerRun: 100, includePassed: false } }
  Config.push.mode = 'sequential'
  Config.timing.pushInterval = 0
  Config.timing.finalWait = 0

  // 与生产同口径：RE2 优先（用户正则缺 RE2 时一律跳过，测试不应掩盖这一点）
  let RE2C = null
  try { RE2C = require('re2') } catch (e) { RE2C = null }
  const reCache = new Map()
  const safeRe = (src, flags) => {
    const key = src + '\u0000' + flags
    const cached = reCache.get(key)
    if (cached) return cached
    const re = RE2C ? new RE2C(src, flags) : new RegExp(src, flags)
    reCache.set(key, re)
    return re
  }
  const compileUserRegex = (source, flags = 'i') => {
    if (typeof source !== 'string' || !RE2C) return null
    try { return new RE2C(source, flags) } catch (e) { return null }
  }

  const Utils = createUtils({ fs: realFs, safeRe })
  const Formatter = createFormatter({ Utils, safeRe })
  const RuleEngine = createRuleEngine({ Utils, FILTER_FIELDS, compileUserRegex, isRe2Available: () => Boolean(RE2C) })
  const FilterEngine = createFilterEngine({ Utils, RuleEngine, FILTER_FIELDS, compileUserRegex })
  const MessageStore = createMessageStore({
    Config,
    Utils,
    fs: realFs,
    path,
    crypto: nodeCrypto,
    normalize,
    storage: { readSafeTextResult, writeAtomic, writeAtomicIfAbsent, isRegularOrMissing },
    constants: {
      DEFAULT_MAX_SIZE,
      MESSAGE_CACHE_MAX_BYTES,
      TOMBSTONE_MAX_KEYS,
      TOMBSTONE_MAX_BYTES,
      TOMBSTONE_LOCK_STALE_MS
    }
  })
  let items = []
  const sends = []
  // R1-r8 #2：**持锁窗口**观测。fetchData 在 _runLocked 的业务体里，是「锁必须仍被本进程持有」的
  // 天然观测点；旧用例只在 run() 返回后读盘，把 run() 的释放提前到 _runLocked() 之前（取锁后立刻
  // 释放，业务全程无锁）仍全绿——单飞实际已失效而所有套件看不见。这里在抓取瞬间记两条独立证据：
  // ① 盘上 run.lock 仍在；② 此刻再取一次锁必须拿不到（busy）。用例体据此断言。
  const lockAtFetch = []
  // R1-r7 #3：callcounter 必须挂在 harness 自己的抓取桩上——旧写法（无条件 return items）让
  // 「先抓取、后判 busy」的回归完全不可见（B 把 await Network.fetchData() 提到取锁前，套件仍全绿）。
  const Network = {
    fetches: 0,
    async fetchData () {
      Network.fetches += 1
      // 观测本身不得改变被测行为：取锁失败是**预期结果**（锁被本轮持有），不是错误；真实异常照实记下。
      const obs = { lockPresent: false, reacquire: null, error: null }
      try {
        obs.lockPresent = realFs.existsSync(App._runLockPath())
        obs.reacquire = App._acquireRunLock()
        // 若意外真的拿到了（正是「业务全程无锁」的回归形态），立刻释放：观测不能把一把没人释放的锁
        // 留在盘上，那会让后续用例集体 RUN_BUSY，把「一条断言红」变成一串无关失败。事实已原样记进
        // obs.reacquire，用例体据此判红。
        if (obs.reacquire && obs.reacquire.ok) App._releaseRunLock(obs.reacquire.token)
      } catch (e) {
        obs.error = e
      }
      lockAtFetch.push(obs)
      if (over.fetchData) return over.fetchData(items)
      return items
    }
  }
  const Pusher = over.Pusher || {
    send: async (text, desp) => {
      sends.push({ text, desp })
      return { successfulChannels: ['stub'], failures: [] }
    }
  }
  const App = createApp({
    Config,
    Utils,
    Formatter,
    RuleEngine,
    FilterEngine,
    MessageStore,
    FilterStore,
    Network,
    Pusher,
    fs: realFs,
    path,
    crypto: nodeCrypto,
    // v3.407：允许用例替换 App 侧的读/写入口（F3-1 的 replaced/ioError 注入、F3-4 的写失败注入）。
    // MessageStore 仍用真实 storage，只有被测的 App 方法走替身，避免把缓存主存一起改掉。
    readSafeTextResult: over.readSafeTextResult || readSafeTextResult,
    writeAtomic: over.writeAtomic || writeAtomic,
    isRegularOrMissing,
    STATE_TEXT_MAX_BYTES,
    DEFAULT_MAX_SIZE,
    RE2C,
    RE2_WARN_STATE_FILE: 're2warn.state',
    RE2_MISSING_WARNING: 'missing re2',
    summarizeError,
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    // v3.531（O4-3）：预热桩可注入——用例据此记录 prewarmTls 的第 3 参（连接数）；
    // getNotify 也可注入，以便走「已配置 WxPusher」的真实预热分支。
    prewarmDns: over.prewarmDns || (() => ({ ok: true, skipped: true })),
    prewarmTls: over.prewarmTls || (() => ({ ok: true, skipped: true, okCount: 0, count: 0 })),
    getNotify: over.getNotify || (() => Promise.resolve(null)),
    PKG_VERSION: '0.0.0-test',
    trimTrailingSlashes,
    compileUserRegex
  })
  return {
    App,
    Config,
    MessageStore,
    FilterStore,
    Pusher,
    sends,
    baseConfig,
    // R1-r7 #3：本轮抓取调用次数（busy 轮必须是 0 —— spec 目标 2「第二个进程必须不抓取」）。
    fetches () { return Network.fetches },
    // R1-r8 #2：每次抓取瞬间的持锁观测（lockPresent / reacquire / error）。
    lockAtFetch () { return lockAtFetch },
    setItems (next) { items = next },
    cacheName () { return MessageStore.getFileName(Config.api.pushUrl) },
    cacheMessages () { return MessageStore.readMessages(MessageStore.getFilePath(MessageStore.getFileName(Config.api.pushUrl))) }
  }
}

// v3.531（O4-3）：TLS 预热的连接数固定夹到 2（与并发窗口无关）。
// 回退即红：把生产侧的 `Math.min(resolveParallelWindow(...), PREWARM_TLS_CONNECTIONS)` 改回
// `resolveParallelWindow(...)`，第一条断言实测得到 10（parallelLimit=10）。
checkAsync('O4-3 TLS 预热连接数夹到 2：parallelLimit=10 ⇒ count=2；parallelLimit=1 ⇒ 1', async () => {
  const cacheDir = mkTmpFixture('o4-prewarm-')
  const counts = []
  const h = buildFilterRunHarness(cacheDir, {
    prewarmDns: () => ({ ok: true, skipped: true }),
    prewarmTls: (host, timeout, count) => {
      counts.push(count)
      return Promise.resolve({ ok: true, okCount: count, count })
    },
    getNotify: () => Promise.resolve({ hasWxPusherConfigured: () => true })
  })
  const ctxOf = (parallelLimit) => ({
    dryRun: false,
    checkpoint: () => {},
    config: { push: { parallelLimit, maxPerRun: 100 } },
    warmup: { dns: null, tls: null, dnsSettled: false, tlsSettled: false, controller: null, cancelled: false }
  })
  await h.App._startNotifyWarmup(ctxOf(10))
  assert.deepStrictEqual(counts, [2], `并发窗口 10 时预热连接数必须夹到 2（实测 ${JSON.stringify(counts)}）`)
  await h.App._startNotifyWarmup(ctxOf(1))
  assert.deepStrictEqual(counts, [2, 1], `parallelLimit=1 时必须仍是 1（min 生效，实测 ${JSON.stringify(counts)}）`)
})

function makeRunItem (id, title) {
  return { id, title, catename: '测试分类', content: '', shijianchuo: 1760000000 }
}

async function runWithWarnings (app) {
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => { warns.push(args.map(String).join(' ')) }
  try {
    const summary = await app.run()
    return { summary, warns }
  } finally {
    console.warn = origWarn
  }
}

checkAsync('FR-1 覆盖文件按轮生效：同一进程两次 App.run 读到不同规则，applied 快照与第二轮一致，Config.filter 不被污染', async () => {
  const realFs = require('fs')
  const FilterStore = require('./xbk_filter_store')
  FilterStore.resetStoreStateForTests()
  const cacheDir = mkTmpFixture('filter-run-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)
  const rulesFile = FilterStore.filterRulesPaths(cacheDir).file
  const defaultsBefore = JSON.parse(JSON.stringify(h.baseConfig.filter))
  const keywordBefore = JSON.parse(JSON.stringify(h.baseConfig.keyword))
  const writeRules = (revision, filter) => realFs.writeFileSync(rulesFile, JSON.stringify({ schema: 1, revision, filter }), { mode: 0o600 })
  try {
    // 第一轮：屏蔽标题含「屏蔽词」的 1 条
    writeRules(1, { pingbibiaoti: '屏蔽词', pingbitime: '' })
    h.setItems([makeRunItem('fr1-a', '屏蔽词甲'), makeRunItem('fr1-b', '正常乙')])
    const round1 = await runWithWarnings(h.App)
    assert.deepStrictEqual(
      { total: round1.summary.total, dedup: round1.summary.dedup, filtered: round1.summary.filtered, pushed: round1.summary.pushed },
      { total: 2, dedup: 0, filtered: 1, pushed: 1 },
      `第一轮应只屏蔽 1 条并推送 1 条：${JSON.stringify(round1.summary)}`)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.Config.filter)), defaultsBefore,
      'App.run 不得原地修改注入的 Config.filter（覆盖文件只影响局部 active）')

    // 第二轮：换成另一条规则（revision 2），验证「下一轮生效」，而不是本轮热替换
    writeRules(2, { pingbibiaoti: '另一屏蔽', pingbitime: '' })
    h.setItems([makeRunItem('fr2-a', '另一屏蔽丙'), makeRunItem('fr2-b', '正常丁')])
    const round2 = await runWithWarnings(h.App)
    assert.deepStrictEqual(
      { total: round2.summary.total, dedup: round2.summary.dedup, filtered: round2.summary.filtered, pushed: round2.summary.pushed },
      { total: 2, dedup: 0, filtered: 1, pushed: 1 },
      `第二轮必须用 revision 2 的新规则（旧规则会 0 屏蔽、默认规则也会 0 屏蔽）：${JSON.stringify(round2.summary)}`)

    // 生效快照：revision=2、filter 与第二轮实际生效规则逐字段一致
    const applied = FilterStore.readAppliedSnapshot(cacheDir)
    assert.strictEqual(applied.status, 'ok', `applied 快照应可读：${JSON.stringify(applied)}`)
    const expectedFilter = Object.assign({}, defaultsBefore, { pingbibiaoti: '另一屏蔽', pingbitime: '' })
    assert.strictEqual(applied.snapshot.revision, 2, 'applied 快照必须记录第二轮 revision')
    assert.strictEqual(applied.snapshot.source, 'override', 'applied 快照 source 应为 override')
    assert.deepStrictEqual(applied.snapshot.filter, expectedFilter, 'applied 快照 filter 必须等于第二轮生效规则')
    assert.deepStrictEqual(applied.snapshot.keyword, { zkt_gjc: '' }, 'applied 快照必须带只读 keyword')
    assert.ok(typeof applied.snapshot.hash === 'string' && applied.snapshot.hash.length > 0, 'applied 快照必须记录生效哈希')

    // 代码默认层（生产 Config）与注入副本都必须保持原值
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.baseConfig.filter)), defaultsBefore,
      '两轮之后代码默认层 Config.filter 必须逐字段不变（测试/运行都不得把它当持久化）')
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.baseConfig.keyword)), keywordBefore,
      '两轮之后代码默认层 Config.keyword 必须不变')
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

checkAsync('FR-2 覆盖文件损坏：沿用进程内 last-known-good，保留 _f 与 filter.hash，告警含 source/lastGoodUsed', async () => {
  const realFs = require('fs')
  const FilterStore = require('./xbk_filter_store')
  FilterStore.resetStoreStateForTests()
  const cacheDir = mkTmpFixture('filter-run-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)
  const rulesFile = FilterStore.filterRulesPaths(cacheDir).file
  const hashPath = path.join(cacheDir, 'filter.hash')
  const cacheFIds = () => h.cacheMessages().filter(m => m && m._f === true).map(m => m.id).sort()
  try {
    // 先合法加载一次，建立 last-known-good，并让缓存里出现 _f 记录
    realFs.writeFileSync(rulesFile, JSON.stringify({ schema: 1, revision: 2, filter: { pingbibiaoti: '另一屏蔽', pingbitime: '' } }), { mode: 0o600 })
    h.setItems([makeRunItem('fr2-a', '另一屏蔽丙'), makeRunItem('fr2-b', '正常丁')])
    const warm = await runWithWarnings(h.App)
    assert.strictEqual(warm.summary.filtered, 1, '预热轮必须先写出 1 条 _f 记录')
    const hashBefore = realFs.readFileSync(hashPath, 'utf8')
    assert.deepStrictEqual(cacheFIds(), ['fr2-a'], `预热轮后缓存应含 _f 记录：${JSON.stringify(cacheFIds())}`)

    // 损坏覆盖文件：JSON 都解析不了
    realFs.writeFileSync(rulesFile, '{ 这不是 JSON', { mode: 0o600 })
    h.setItems([makeRunItem('fr3-a', '另一屏蔽戊'), makeRunItem('fr3-b', '正常己')])
    const round3 = await runWithWarnings(h.App)
    assert.deepStrictEqual(
      { filtered: round3.summary.filtered, pushed: round3.summary.pushed },
      { filtered: 1, pushed: 1 },
      `损坏时必须继续用 last-known-good 过滤（不得置空/跳过过滤）：${JSON.stringify(round3.summary)}`)
    assert.ok(round3.warns.some(l => l.includes('过滤规则覆盖文件损坏') && l.includes('source=corrupt') && l.includes('lastGoodUsed=true')),
      `console.warn 必须含 source=corrupt 与 lastGoodUsed=true：${JSON.stringify(round3.warns)}`)
    assert.strictEqual(realFs.readFileSync(hashPath, 'utf8'), hashBefore,
      '损坏降级不得推进 filter.hash（否则下一轮规则变更检测被跳过，_f 永久失效）')
    assert.ok(cacheFIds().includes('fr2-a'),
      `损坏降级不得清 _f：上一轮被过滤的 fr2-a 必须仍在缓存中（实际 ${JSON.stringify(cacheFIds())}）`)
    const runLog = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    assert.ok(/WARN 过滤规则覆盖文件损坏/.test(runLog) && /lastGoodUsed=true/.test(runLog),
      `run.log 必须留 WARN 行并带 lastGoodUsed：${runLog.slice(-400)}`)
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

checkAsync('FR-3 首次加载即损坏（无 last-known-good）：回代码默认、告警 lastGoodUsed=false，仍不清 _f/不推进 hash', async () => {
  const realFs = require('fs')
  const FilterStore = require('./xbk_filter_store')
  FilterStore.resetStoreStateForTests() // 关键：清掉 LKG（进程内缓存 + 持久 lastgood.json），模拟「没有任何合法历史规则」
  const cacheDir = mkTmpFixture('filter-run-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)
  const rulesFile = FilterStore.filterRulesPaths(cacheDir).file
  const hashPath = path.join(cacheDir, 'filter.hash')
  const cacheFIds = () => h.cacheMessages().filter(m => m && m._f === true).map(m => m.id).sort()
  const defaultsFilter = JSON.parse(JSON.stringify(h.baseConfig.filter))
  try {
    // 先合法跑一轮：留下 _f 记录与 filter.hash，作为「损坏后不得清理」的基线
    realFs.writeFileSync(rulesFile, JSON.stringify({ schema: 1, revision: 2, filter: { pingbibiaoti: '另一屏蔽', pingbitime: '' } }), { mode: 0o600 })
    h.setItems([makeRunItem('fr2-a', '另一屏蔽丙'), makeRunItem('fr2-b', '正常丁')])
    await runWithWarnings(h.App)
    const hashBefore = realFs.readFileSync(hashPath, 'utf8')
    const fBefore = cacheFIds()
    assert.deepStrictEqual(fBefore, ['fr2-a'], `基线应含 1 条 _f 记录：${JSON.stringify(fBefore)}`)

    // 清 last-known-good 后再损坏：只能回代码默认（pingbitime='5' 因接口无注册时间字段而跳过 → 0 屏蔽）
    FilterStore.resetStoreStateForTests()
    realFs.writeFileSync(rulesFile, '{ 仍然不是 JSON', { mode: 0o600 })
    h.setItems([makeRunItem('fr4-a', '另一屏蔽庚'), makeRunItem('fr4-b', '正常辛')])
    const round4 = await runWithWarnings(h.App)
    assert.deepStrictEqual(
      { filtered: round4.summary.filtered, pushed: round4.summary.pushed },
      { filtered: 0, pushed: 2 },
      `首次损坏应回代码默认（默认 pingbibiaoti 为空 ⇒ 不过滤）：${JSON.stringify(round4.summary)}`)
    assert.ok(round4.warns.some(l => l.includes('过滤规则覆盖文件损坏') && l.includes('source=corrupt') && l.includes('lastGoodUsed=false')),
      `首次损坏必须告警 lastGoodUsed=false：${JSON.stringify(round4.warns)}`)
    assert.strictEqual(realFs.readFileSync(hashPath, 'utf8'), hashBefore,
      '首次损坏同样不得推进 filter.hash')
    assert.deepStrictEqual(cacheFIds(), fBefore,
      `首次损坏同样不得清 _f（实际 ${JSON.stringify(cacheFIds())} vs 基线 ${JSON.stringify(fBefore)}）`)
    const applied = FilterStore.readAppliedSnapshot(cacheDir)
    assert.strictEqual(applied.status, 'ok', `applied 快照应可读：${JSON.stringify(applied)}`)
    assert.strictEqual(applied.snapshot.revision, 0, '首次损坏的 applied 快照 revision 应为 0')
    assert.strictEqual(applied.snapshot.source, 'corrupt', '首次损坏的 applied 快照 source 应为 corrupt')
    assert.deepStrictEqual(applied.snapshot.filter, defaultsFilter, '首次损坏的 applied 快照应记录代码默认规则')
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

// ============================================================
// 运行级回归（App.run 主链）：dry-run / 截断 / 告警分流 / 全脏数据可观测
//
// 为什么放在本文件（C1-001 / C1-003 的根因）：xbk_app.js 的 run() 主链此前只有
// test_app.js（集成套件）覆盖，而 test_app.js 不进变异集（test_suite_registry.js 白名单 +
// integration 过滤 ⇒ run_unit_tests.js / TAP 都不跑它）⇒ dry-run 判据、truncatedKeys 合取项
// 这些「只在 run() 里生效」的分支在变异集内零执行、零断言，改坏也无人红。
// 本段复用 buildFilterRunHarness 的真实装配（真 createApp + 真 MessageStore + 临时 cacheDir），
// 只桩 Network.fetchData / Pusher.send ⇒ 落在单元入口 ⇒ 进 TAP 变异集。
// ============================================================

checkAsync('DR-1 dry-run：预览短路不调 Pusher、toCache 为空、跳过日报（前后两个对照轮证明断言有判别力）', async () => {
  const realFs = require('fs')
  const cacheDir = mkTmpFixture('dryrun-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)
  // 日报必须真的「可写」——report 关着时「dry-run 不写日报」恒真、无判别力
  h.Config.report = { enabled: true }
  const reportPath = path.join(cacheDir, 'report.state')
  const urlControl = 'https://example.invalid/dry-run-control.json'
  const urlDry = 'https://example.invalid/dry-run-preview.json'
  const cacheFileOf = (url) => path.join(cacheDir, h.MessageStore.getFileName(url))
  try {
    // ① 对照轮（非 dry-run）：必须真推送 + 写缓存 + 写日报
    h.Config.api.pushUrl = urlControl
    h.setItems([makeRunItem('dr-ctl-1', '对照甲')])
    const ctl = await runWithWarnings(h.App)
    assert.deepStrictEqual({ pushed: ctl.summary.pushed, failed: ctl.summary.failed }, { pushed: 1, failed: 0 },
      `对照轮摘要异常：${JSON.stringify(ctl.summary)}`)
    assert.strictEqual(h.sends.length, 1, '对照轮必须真调用 Pusher.send（否则「dry-run 不推送」恒真）')
    assert.strictEqual(h.cacheMessages().length, 1, '对照轮必须把成功条目写入缓存')
    assert.ok(realFs.existsSync(reportPath), '对照轮必须写日报状态（否则「dry-run 不写日报」恒真）')

    // ② dry-run：同一夹具、只多一个 XBK_DRY_RUN=1，换 URL 隔离缓存
    realFs.rmSync(reportPath, { force: true })
    const sentBefore = h.sends.length
    h.Config.api.pushUrl = urlDry
    h.setItems([makeRunItem('dr-1', '预览甲'), makeRunItem('dr-2', '预览乙')])
    process.env.XBK_DRY_RUN = '1'
    const logs = []
    const origLog = console.log
    const origWarn = console.warn
    let dry
    try {
      console.log = (...a) => { logs.push(a.map(String).join(' ')) }
      console.warn = () => {}
      dry = await h.App.run()
    } finally {
      console.log = origLog
      console.warn = origWarn
    }
    assert.deepStrictEqual({ total: dry.total, pushed: dry.pushed, failed: dry.failed },
      { total: 2, pushed: 0, failed: 0 }, `dry-run 摘要不得伪造推送/失败：${JSON.stringify(dry)}`)
    assert.strictEqual(h.sends.length, sentBefore,
      'dry-run 不得调用 Pusher.send（preview() 必须在 Pusher.send 之前返回 true）')
    // saveBatch([]) 允许创建空缓存文件（契约未禁止）；断言的是「没有任何条目被写进缓存」
    const cachedInDryRun = realFs.existsSync(cacheFileOf(urlDry)) ? h.cacheMessages().length : 0
    assert.strictEqual(cachedInDryRun, 0,
      'dry-run 的 toCache 必须是空数组（写进缓存 = 下轮判重跳过，等于静默丢消息）')
    assert.ok(!realFs.existsSync(reportPath), 'dry-run 必须整段跳过 _updateReport（不得写日报状态）')
    assert.ok(logs.some(l => l.includes('🧪 预览：')), `dry-run 必须逐条打印预览内容：${JSON.stringify(logs.slice(-8))}`)
    assert.ok(logs.some(l => l.includes('预览甲')), '预览内容必须含待推送条目的正文/标题')

    // ③ 再对照：同一 URL 去掉 dry-run ⇒ 必须推送 2 条、写缓存 2 条、写日报
    delete process.env.XBK_DRY_RUN
    h.setItems([makeRunItem('dr-1', '预览甲'), makeRunItem('dr-2', '预览乙')])
    const after = await runWithWarnings(h.App)
    assert.strictEqual(after.summary.pushed, 2, `去掉 dry-run 后必须真推 2 条：${JSON.stringify(after.summary)}`)
    assert.strictEqual(h.cacheMessages().length, 2,
      '同一 URL 去掉 dry-run 后必须写缓存（证明 ② 的零来自 dryRun 判据，不是夹具不工作）')
    assert.ok(realFs.existsSync(reportPath), '同一 URL 去掉 dry-run 后必须写日报（同上）')

    // ④ dry-run + 1 条被规则拦下的条目：独立子段，专门钉「dry-run 一条都不写缓存」
    //    ② 的条目全部通过过滤 ⇒ newMessages 与 items 同集、pushedKeys 恒空 ⇒ 即使去掉
    //    xbk_app.js:1719 的 `dryRun ? [] : …` 短路，toCache 依然是空（断言无判别力）。
    //    被规则过滤的条目不同：它进 newMessages（:1401）却不进 items/itemsKeys/truncatedKeys，
    //    短路一旦消失就会被写进缓存 ⇒ 下轮判重跳过 ⇒ 被过滤条目永久漏推。
    //    这里换独立 pushUrl（独立缓存文件），不动 ①②③ 的任何断言。
    const urlDryFiltered = 'https://example.invalid/dry-run-filtered.json'
    const rulesFile = h.FilterStore.filterRulesPaths(cacheDir).file
    realFs.writeFileSync(rulesFile,
      JSON.stringify({ schema: 1, revision: 1, filter: { pingbibiaoti: '预览乙', pingbitime: '' } }), { mode: 0o600 })
    realFs.rmSync(reportPath, { force: true }) // ③ 已写过日报：先清掉，「dry-run 不写日报」才有判别力
    h.Config.api.pushUrl = urlDryFiltered
    h.setItems([makeRunItem('pb-1', '预览乙：被规则拦下的条目'), makeRunItem('pb-2', '预览丙：正常条目')])
    process.env.XBK_DRY_RUN = '1'
    const sentBeforeFiltered = h.sends.length
    let dryFiltered
    try {
      console.log = (...a) => { logs.push(a.map(String).join(' ')) }
      console.warn = () => {}
      dryFiltered = await h.App.run()
    } finally {
      console.log = origLog
      console.warn = origWarn
    }
    assert.deepStrictEqual(
      { total: dryFiltered.total, filtered: dryFiltered.filtered, pushed: dryFiltered.pushed, failed: dryFiltered.failed },
      { total: 2, filtered: 1, pushed: 0, failed: 0 },
      `dry-run（含 1 条被过滤条目）摘要异常：${JSON.stringify(dryFiltered)}`)
    assert.strictEqual(h.sends.length, sentBeforeFiltered,
      'dry-run 不得调用 Pusher.send（这一轮同样含待推送条目）')
    const cacheMsgsFiltered = realFs.existsSync(cacheFileOf(urlDryFiltered)) ? h.cacheMessages() : []
    assert.strictEqual(cacheMsgsFiltered.length, 0,
      `dry-run 不得把任何条目写进缓存——包括只进 newMessages、不进 items 的被过滤条目（实际写入：${JSON.stringify(cacheMsgsFiltered.map(m => m && m.id))}）`)
    assert.ok(!realFs.existsSync(reportPath), 'dry-run 这一轮同样不得写日报状态（_updateReport 整段跳过）')
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

checkAsync('C1-021 dry-run 不得清 _f / 写回缓存 / 推进 filter.hash（否则一次诊断就消费掉「规则变更」）', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const hashPath = path.join(cacheDir, 'filter.hash')
    const cachePath = path.join(cacheDir, h.cacheName())
    const prevDryRun = process.env.XBK_DRY_RUN
    try {
      // ① 真跑：规则「甲」拦下条目 ⇒ 缓存留下 _f，filter.hash 落盘（后续两步的对照基线）
      h.Config.filter.pingbibiaoti = '甲'
      h.setItems([makeRunItem('dry-1', '甲条'), makeRunItem('dry-1b', '正常条')])
      await runWithWarnings(h.App)
      const cacheAfterReal = realFs.readFileSync(cachePath, 'utf8')
      const hashAfterReal = realFs.readFileSync(hashPath, 'utf8')
      assert.ok(JSON.parse(cacheAfterReal).some((m) => m._f === true), '前置：被拦下的条目应带 _f 落缓存')
      assert.ok(hashAfterReal.length > 0, '前置：真跑必须写出 filter.hash')

      // ② 改规则后 dry-run：判重缓存与 filter.hash 都必须一字不动
      h.Config.filter.pingbibiaoti = '乙'
      h.setItems([makeRunItem('dry-2', '乙条')])
      process.env.XBK_DRY_RUN = '1'
      await runWithWarnings(h.App)
      assert.strictEqual(realFs.readFileSync(cachePath, 'utf8'), cacheAfterReal,
        'dry-run 不得改写判重缓存——清 _f 也是一次改写：被清掉的条目本应在真跑里重新评估/补推')
      assert.strictEqual(realFs.readFileSync(hashPath, 'utf8'), hashAfterReal,
        'dry-run 不得推进 filter.hash——推进即「规则变更」事件被消费，真跑不再重评')

      // ③ 同一份新规则真跑：必须真的把「规则变更失效」的旧 _f 条目移出缓存、推进 hash
      //    （证明 ② 的「没变」来自 dryRun 判据，而不是「本来就无事发生」）
      delete process.env.XBK_DRY_RUN
      h.setItems([makeRunItem('dry-3', '乙条三')])
      await runWithWarnings(h.App)
      const idsAfterSecondReal = JSON.parse(realFs.readFileSync(cachePath, 'utf8')).map((m) => m.id)
      // 复用的是 JSON.parse 之后的结构化 id 列表（不是源码/日志文本），用 Set 做成员判定
      assert.strictEqual(new Set(idsAfterSecondReal).has('dry-1'), false,
        `真跑必须把旧 _f 条目移出缓存（否则改宽规则后永不重评）：${JSON.stringify(idsAfterSecondReal)}`)
      assert.notStrictEqual(realFs.readFileSync(hashPath, 'utf8'), hashAfterReal, '真跑必须推进 filter.hash')
    } finally {
      if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
      else process.env.XBK_DRY_RUN = prevDryRun
    }
  })
})

checkAsync('TR-1 maxPerRun 截断：被截断条目不得写入缓存（下轮补推不丢不重），摘要 truncated 如实计数', async () => {
  const realFs = require('fs')
  const cacheDir = mkTmpFixture('trunc-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)
  const fiveItems = () => [1, 2, 3, 4, 5].map(i => makeRunItem('tr-' + i, '截断' + i))
  try {
    // 第一轮：上限 2、来 5 条 ⇒ 只推前 2 条，后 3 条既不推也不缓存
    h.Config.push.maxPerRun = 2
    h.setItems(fiveItems())
    const r1 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ total: r1.summary.total, pushed: r1.summary.pushed, truncated: r1.summary.truncated },
      { total: 5, pushed: 2, truncated: 3 }, `第一轮摘要异常：${JSON.stringify(r1.summary)}`)
    assert.ok(r1.warns.some(l => l.includes('超过上限')), `截断必须有 console.warn 提示：${JSON.stringify(r1.warns)}`)
    assert.deepStrictEqual(h.cacheMessages().map(m => m.id).sort(), ['tr-1', 'tr-2'],
      '只有真正推送成功的 2 条可入缓存；被截断的 3 条写入缓存 = 下轮判重跳过 = 永久漏推')
    // run.log 摘要必须如实计数（cron/status 的可观测入口）
    const runLog1 = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    assert.ok(/truncated=3 pushed=2 failed=0/.test(runLog1), `run.log 摘要应记 truncated=3 pushed=2：${runLog1.slice(-400)}`)

    // 第二轮：上限放宽，接口重放同样 5 条 ⇒ 缓存去重 2、补推 3（不丢不重）
    h.Config.push.maxPerRun = 100
    h.setItems(fiveItems())
    const r2 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ pushed: r2.summary.pushed, dedup: r2.summary.dedup, truncated: r2.summary.truncated },
      { pushed: 3, dedup: 2, truncated: 0 }, `第二轮必须补推被截断的 3 条：${JSON.stringify(r2.summary)}`)
    assert.strictEqual(h.cacheMessages().length, 5, '两轮结束后 5 条应全部入缓存（无重复、无遗漏）')
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

checkAsync('TR-2 待推送数恰好等于 maxPerRun：不得判为截断（严格大于），不得多推也不得写截断告警', async () => {
  const realFs = require('fs')
  const cacheDir = mkTmpFixture('trunc-eq-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)
  try {
    h.Config.push.maxPerRun = 2
    h.setItems([makeRunItem('eq-1', '边界甲'), makeRunItem('eq-2', '边界乙')])
    const r = await runWithWarnings(h.App)
    assert.deepStrictEqual({ pushed: r.summary.pushed, truncated: r.summary.truncated },
      { pushed: 2, truncated: 0 }, `恰好等于上限时不得截断：${JSON.stringify(r.summary)}`)
    assert.ok(!r.warns.some(l => l.includes('超过上限')),
      `恰好等于上限不得输出截断告警（>= 会多发一条 0 条截断的告警）：${JSON.stringify(r.warns)}`)
    assert.deepStrictEqual(h.cacheMessages().map(m => m.id).sort(), ['eq-1', 'eq-2'], '两条都必须入缓存')
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

// ===== C1-029：明细预算被挤掉的条数必须随 run 记录落盘 =====
// 审计条目：100 条预算先到先得，通过项与屏蔽项共用一个坑位，被挤掉的整批屏蔽项在文件里没有任何痕迹
// （detailCount 恰好等于预算，看起来「全记下了」）。修法取审计给的第二个选项：run 记录补
// detailsBudget / detailsDropped{passed,filtered}——不改「每轮最多 N 条」的既定配置语义与文件体积上限。
checkAsync('C1-029 明细被预算挤掉必须留痕：detailsDropped 分类计数 + detailsBudget 回显', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const logPath = path.join(cacheDir, 'filter-diagnostics.ndjson')
    const lastRunRecord = () => {
      const text = realFs.existsSync(logPath) ? realFs.readFileSync(logPath, 'utf8').trim() : ''
      if (!text) return null
      const runs = text.split('\n').map((line) => JSON.parse(line)).filter((r) => r.type === 'run')
      return runs[runs.length - 1] || null
    }
    // ① 预算 1 + 三条全被规则拦下 ⇒ 只落 1 条明细，另 2 条必须计入 detailsDropped.filtered
    h.Config.diagnostics.filterLog = { enabled: true, maxDetailsPerRun: 1, includePassed: false }
    h.Config.filter.pingbibiaoti = '预算'
    h.setItems([makeRunItem('bd-1', '预算甲'), makeRunItem('bd-2', '预算乙'), makeRunItem('bd-3', '预算丙')])
    const r1 = await runWithWarnings(h.App)
    assert.strictEqual(r1.summary.filtered, 3, `前置：三条都应被规则拦下：${JSON.stringify(r1.summary)}`)
    const run1 = lastRunRecord()
    assert.ok(run1, '必须写出 run 汇总记录')
    assert.strictEqual(run1.detailCount, 1, '明细条数不得超过预算')
    assert.strictEqual(run1.detailsBudget, 1, `run 记录必须回显本轮预算（否则 1 条明细会被读成全量）：${JSON.stringify(run1)}`)
    assert.deepStrictEqual(run1.detailsDropped, { passed: 0, filtered: 2 },
      `被预算挤掉的屏蔽项必须如实计数：${JSON.stringify(run1)}`)

    // ② 预算放大 ⇒ 换新条目跑同样三条，detailsDropped 必须归零（证明 ① 的 2 来自预算而非固定值）
    h.Config.diagnostics.filterLog = { enabled: true, maxDetailsPerRun: 100, includePassed: false }
    h.setItems([makeRunItem('bd-4', '预算丁'), makeRunItem('bd-5', '预算戊'), makeRunItem('bd-6', '预算己')])
    await runWithWarnings(h.App)
    const run2 = lastRunRecord()
    assert.strictEqual(run2.detailCount, 3, `预算充足时三条明细都应落盘：${JSON.stringify(run2)}`)
    assert.deepStrictEqual(run2.detailsDropped, { passed: 0, filtered: 0 }, '预算充足时不得报被截断')

    // ③ includePassed=true + 预算 1：通过项也占坑，被挤掉的通过项单独计数（不得混进 filtered）
    h.Config.diagnostics.filterLog = { enabled: true, maxDetailsPerRun: 1, includePassed: true }
    h.Config.filter.pingbibiaoti = ''
    h.setItems([makeRunItem('bd-7', '通过甲'), makeRunItem('bd-8', '通过乙')])
    await runWithWarnings(h.App)
    const run3 = lastRunRecord()
    assert.strictEqual(run3.detailCount, 1, `预算 1 时明细只能有 1 条：${JSON.stringify(run3)}`)
    assert.deepStrictEqual(run3.detailsDropped, { passed: 1, filtered: 0 },
      `通过项被预算挤掉必须单独计数：${JSON.stringify(run3)}`)

    // ④ ⑤「只看它」（zkt_gjc）分支的被挤掉计数：includePassed=true + 预算 1，首条通过项先占满预算，
    //    随后两条在该分支被白名单拒 ⇒ 明细只留那 1 条，另 2 条必须计入 detailsDropped.filtered。
    //    这条分支的 else 计数（xbk_app.js ⑤ 段）此前无任何用例覆盖：删掉它 ①/③ 仍全绿，
    //    因为 ① 走的是 ④ 规则过滤分支、③ 走的是通过项分支。
    h.Config.diagnostics.filterLog = { enabled: true, maxDetailsPerRun: 1, includePassed: true }
    h.Config.filter.pingbibiaoti = ''
    h.Config.keyword.zkt_gjc = '白名单'
    h.setItems([makeRunItem('bd-9', '白名单甲'), makeRunItem('bd-10', '别的内容一'), makeRunItem('bd-11', '别的内容二')])
    const r4 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ total: r4.summary.total, filtered: r4.summary.filtered },
      { total: 3, filtered: 2 },
      `前置：只看它过滤应拒 2 留 1：${JSON.stringify(r4.summary)}`)
    const run4 = lastRunRecord()
    assert.strictEqual(run4.passed, 1, `前置：只看它过滤后应剩 1 条通过项：${JSON.stringify(run4)}`)
    assert.strictEqual(run4.detailCount, 1, `预算 1 时明细只能有 1 条：${JSON.stringify(run4)}`)
    assert.deepStrictEqual(run4.detailsDropped, { passed: 0, filtered: 2 },
      `只看它分支被预算挤掉的屏蔽项必须如实计数（落进 passed 也算错）：${JSON.stringify(run4)}`)
    // 被挤掉条数必须是「没写进明细的决策」的一个划分：同一条在④按通过记、到⑤被拒又按屏蔽记，
    // 会报出 4 条被挤掉（实际只有 2 条）——本夹具（预算 1；⑤ 拒掉的两条在④已被预算挤掉、只走
    // passed--/filtered++ 改记）用总数守恒把这种重复计数锁住。
    // 注意：这不是普适恒等式（CHANGELOG v3.388 已如实登记）。④ 已记过 passed 明细的条目若被⑤拒掉，
    // 同一条目会留下两条记录——预算还有余位 ⇒ passed + filtered 两条明细；预算此时已满 ⇒ 一条明细
    // 再加一条 filtered 被挤掉。两种都会让 detailCount + 被挤掉比参与决策的条数多 1；改⑤属于另一件事，
    // 故本断言只锁「预算已满、走改记」这条实际覆盖的路径，断言值（3 = 本夹具参与的 3 条）也不外推。
    assert.strictEqual(run4.detailCount + run4.detailsDropped.passed + run4.detailsDropped.filtered, 3,
      `本夹具（预算已满、走⑤改记分支）：明细 + 被挤掉必须等于 3 条参与决策，不得重复计数：${JSON.stringify(run4)}`)
  })
})

// ===== C1-018：三条阶段间顺序不变式必须有执行物（不再只写在注释里） =====
// 审计条目的根因是「挪行没有测试会红」：这里给两条可观察的顺序不变式补回归 ——
// ORD-1 `_f` 失效先于读缓存（⑤ 判重）、ORD-2 通道健康更新晚于缓存落盘（⑦ saveBatch 之后）。
// 第三条「toCache 晚于 pushedKeys」已由 RUN-1（推送失败不写缓存）与 TR-1（截断不写缓存）锁住。
checkAsync('ORD-1 阶段顺序：_f 失效必须先于读缓存判重（否则改宽规则后仍被判重跳过、静默漏推）', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const cachePath = path.join(cacheDir, h.cacheName())
    // 预置：缓存里有一条被规则拦下过的记录（_f），且没有 filter.hash ⇒ 本轮必须走「规则变更清理」
    realFs.writeFileSync(cachePath, JSON.stringify([Object.assign(makeRunItem('ord-1', '顺序甲'), { _f: true })]), { mode: 0o600 })
    h.setItems([makeRunItem('ord-1', '顺序甲')])
    const r = await runWithWarnings(h.App)
    assert.deepStrictEqual({ dedup: r.summary.dedup, pushed: r.summary.pushed }, { dedup: 0, pushed: 1 },
      `_f 条目必须先移出缓存再建判重索引：顺序反了本轮会判重跳过、永不重推（${JSON.stringify(r.summary)}）`)
    const onDisk = JSON.parse(realFs.readFileSync(cachePath, 'utf8'))
    assert.deepStrictEqual(onDisk.map(m => m.id), ['ord-1'], '清理后重新推送的条目必须重新落进缓存')
    assert.strictEqual(onDisk[0]._f, undefined, '推送成功后 _f 必须消失（否则下次规则变更又被清一次）')
  })
})

checkAsync('ORD-2 阶段顺序：通道健康更新必须在缓存落盘之后（顺序反了会拿空缓存做健康台账）', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const cachePath = path.join(cacheDir, h.cacheName())
    const observed = []
    const realUpdate = h.App._updateChannelHealth
    // 只观察调用时刻的磁盘缓存内容；健康状态写入本身走原实现（channelHealth 夹具默认关闭）
    h.App._updateChannelHealth = async (outcome) => {
      observed.push(realFs.existsSync(cachePath)
        ? JSON.parse(realFs.readFileSync(cachePath, 'utf8')).map((m) => m && m.id)
        : [])
      return realUpdate.call(h.App, outcome)
    }
    h.setItems([makeRunItem('ord-2', '顺序乙')])
    const r = await runWithWarnings(h.App)
    assert.strictEqual(r.summary.pushed, 1, `前置：应推送 1 条：${JSON.stringify(r.summary)}`)
    assert.deepStrictEqual(observed, [['ord-2']],
      `_updateChannelHealth 被调用时缓存必须已含本轮推送成功的条目，实际读到：${JSON.stringify(observed)}`)
  })
})

// 共享夹具：临时 cacheDir + 真装配 harness + 环境变量还原（异常路径也还原，避免污染后续用例）
async function withRunHarness (over, fn) {
  const realFs = require('fs')
  const cacheDir = mkTmpFixture('runh-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir, over)
  try {
    return await fn(h, cacheDir, realFs)
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
}

checkAsync('ALERT-1 异类告警不得互相压制：截断告警限频窗口内的「推送全部失败」必须送达，同类仍限频', async () => {
  const now = 1700000000000
  const { app, sent } = makeNotifyApp({ Config: { alert: { enabled: true, intervalMs: 3600000 } } })
  const r1 = await withFixedNowAsync(now, () => app._sendAlert('截断 3 条', 'truncate'))
  assert.strictEqual(r1, true, '首条截断告警应发送成功')
  assert.strictEqual(sent.length, 1)
  // 5 分钟后换一类：共用单一 lastAt 时这里会被整段压掉（返回 undefined、实发数仍为 1）
  const r2 = await withFixedNowAsync(now + 300000, () => app._sendAlert('推送全部失败（2 条）', 'push-fail'))
  assert.strictEqual(r2, true, '异类告警必须送达（曾被 alert.state 的单一 lastAt 压制）')
  assert.strictEqual(sent.length, 2, `异类告警实发数应为 2，实际 ${sent.length}`)
  // 同类仍在窗口内 ⇒ 必须继续压制（防轰炸是既定设计，不得为了「不压制」把它拆掉）
  const r3 = await withFixedNowAsync(now + 600000, () => app._sendAlert('又一次全失败', 'push-fail'))
  assert.strictEqual(r3, undefined, '同类告警在限频窗口内必须继续压制（防轰炸）')
  assert.strictEqual(sent.length, 2, '同类压制生效，不得多发')
  // 第三类同样不被前两类压制
  const r4 = await withFixedNowAsync(now + 700000, () => app._sendAlert('接口 404', 'run-error'))
  assert.strictEqual(r4, true, '第三类告警同样不得被其他类别压制')
  assert.strictEqual(sent.length, 3)
})

checkAsync('ALERT-2 旧版 alert.state（只有 lastAt、无 classes）升级后仍限频：不得因格式变更放过轰炸', async () => {
  const now = 1700000000000
  const legacy = JSON.stringify({ lastAt: now - 60000 }) // 1 分钟前写过，无 classes 字段
  const { app, sent } = makeNotifyApp({
    Config: { alert: { enabled: true, intervalMs: 3600000 } },
    readSafeTextResult: () => ({ status: 'ok', text: legacy })
  })
  await withFixedNowAsync(now, async () => {
    for (const cls of ['truncate', 'push-fail', 'run-error']) {
      const r = await app._sendAlert('boom', cls)
      assert.strictEqual(r, undefined, `旧状态文件的 lastAt 必须继续压制 ${cls}（升级后第一个窗口不得放宽）`)
    }
  })
  assert.strictEqual(sent.length, 0, '旧状态在窗口内不得触发任何告警')
})

checkAsync('ALERT-3 告警状态向后兼容：顶层 lastAt=最近一次（旧读者口径不变），并逐类记 classes', async () => {
  const now = 1700000000000
  const { app, stateWrites } = makeNotifyApp({ Config: { alert: { enabled: true, intervalMs: 3600000 } } })
  await withFixedNowAsync(now, () => app._sendAlert('截断', 'truncate'))
  await withFixedNowAsync(now + 300000, () => app._sendAlert('全失败', 'push-fail'))
  assert.ok(stateWrites.length >= 2, `两次告警都应持久化状态：${JSON.stringify(stateWrites)}`)
  const last = JSON.parse(stateWrites[stateWrites.length - 1][1])
  assert.strictEqual(last.lastAt, now + 300000, '顶层 lastAt 必须是最近一次告警时间（status/旧版本读取口径不变）')
  assert.deepStrictEqual(last.classes, { truncate: now, 'push-fail': now + 300000 },
    'classes 必须逐类记录最后发送时间（异类分流的数据基础）')
  // 显式码元序比较器：默认 sort() 也是 UTF-16 码元序，但依赖隐式行为在跨 locale/实现时不可确定
  // （且读代码的人得自己推断），localeCompare 反过来会随 ICU/locale 变序 ⇒ 这里写死码元序。
  assert.deepStrictEqual(Object.keys(last).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ['classes', 'lastAt'], '状态字段只增不改（不得丢 lastAt）')
})

checkAsync('ALERT-4 同一轮「截断 + 推送全部失败」两类告警都必须送达（调用点必须各带类别）', async () => {
  const alertSends = []
  const Pusher = {
    send: async (text, desp) => {
      if (text.includes('运行异常')) {
        alertSends.push({ text, desp })
        return { successfulChannels: ['stub'], failures: [] }
      }
      throw new Error('模拟推送通道全失败')
    }
  }
  await withRunHarness({ Pusher }, async (h) => {
    h.Config.alert = { enabled: true, intervalMs: 3600000 }
    h.Config.push.maxPerRun = 2
    h.setItems([1, 2, 3, 4, 5].map(i => makeRunItem('al-' + i, '告警' + i)))
    const r = await runWithWarnings(h.App)
    assert.deepStrictEqual({ pushed: r.summary.pushed, failed: r.summary.failed, truncated: r.summary.truncated },
      { pushed: 0, failed: 2, truncated: 3 }, `夹具前提异常：${JSON.stringify(r.summary)}`)
    assert.strictEqual(alertSends.length, 2,
      `截断（truncate）与全失败（push-fail）是两类告警，都必须送达；共用单一 lastAt 时第二条被压掉（实际 ${alertSends.length}）`)
    assert.ok(alertSends[0].desp.includes('截断'), `第一条应是截断告警：${alertSends[0].desp}`)
    assert.ok(alertSends[1].desp.includes('推送全部失败'), `第二条应是全失败告警：${alertSends[1].desp}`)
  })
})

checkAsync('ALERT-5 同类告警被限频压制时仍必须留痕：run.log 有 truncated= 与 ERROR 推送全部失败', async () => {
  const alertSends = []
  const Pusher = {
    send: async (text) => {
      if (text.includes('运行异常')) {
        alertSends.push(text)
        return { successfulChannels: ['stub'], failures: [] }
      }
      throw new Error('模拟推送通道全失败')
    }
  }
  await withRunHarness({ Pusher }, async (h, cacheDir, realFs) => {
    h.Config.alert = { enabled: true, intervalMs: 3600000 }
    h.Config.push.maxPerRun = 2
    const now = Date.now()
    // 预置「两类都刚发过」的状态 ⇒ 本轮两条告警都被限频吞掉（压制是设计，但不得零留痕）
    realFs.writeFileSync(path.join(cacheDir, 'alert.state'),
      JSON.stringify({ lastAt: now, classes: { truncate: now, 'push-fail': now } }))
    h.setItems([1, 2, 3, 4, 5].map(i => makeRunItem('qs-' + i, '压制' + i)))
    const r = await runWithWarnings(h.App)
    assert.strictEqual(r.summary.truncated, 3, '夹具前提：本轮确实截断 3 条')
    assert.strictEqual(alertSends.length, 0, '限频窗口内同类告警必须被压制（本用例的前提）')
    const log = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    assert.ok(/truncated=3/.test(log), `截断必须在 run.log 摘要行留痕（“被压制=零留痕”不成立）：${log.slice(-400)}`)
    assert.ok(/ERROR 推送全部失败 2 条/.test(log), `全失败必须有 ERROR 行（cron 翻日志可见）：${log.slice(-400)}`)
  })
})

checkAsync('DAT-1 100% 脏数据必须可观测：run.log WARN + bad= 字段 + 告警，而空数组/全量去重不告警', async () => {
  const alertSends = []
  const Pusher = {
    send: async (text, desp) => {
      if (text.includes('运行异常')) {
        alertSends.push({ text, desp })
        return { successfulChannels: ['stub'], failures: [] }
      }
      return { successfulChannels: ['stub'], failures: [] }
    }
  }
  await withRunHarness({ Pusher }, async (h, cacheDir, realFs) => {
    h.Config.alert = { enabled: true, intervalMs: 0 } // 不限频：关注「有没有告警」而不是限频
    const logPath = path.join(cacheDir, 'run.log')
    const readLog = () => (realFs.existsSync(logPath) ? realFs.readFileSync(logPath, 'utf8') : '')
    // 只数 WARN 行：ALERT 行的原因文本里也会出现「全部为脏数据」，按整句计数会把告警自身算进来
    const dirtyLines = () => readLog().split('\n').filter(l => /WARN 本轮抓取 \d+ 条全部为脏数据/.test(l)).length

    // ① 全部非法元素：契约不变（failed 只统计已进入推送的条目 ⇒ 0、退出码 0），但必须留痕 + 告警
    h.setItems([null, 'oops', 123, [], true])
    const r1 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ total: r1.summary.total, pushed: r1.summary.pushed, failed: r1.summary.failed },
      { total: 5, pushed: 0, failed: 0 },
      `既定契约：failed 只统计已进入推送的条目（100% 脏数据时恒为 0），不得改动：${JSON.stringify(r1.summary)}`)
    assert.strictEqual(dirtyLines(), 1, `run.log 必须留一行「全部为脏数据」WARN：${readLog().slice(-500)}`)
    assert.ok(/bad=5/.test(readLog()), `run.log 摘要行必须带 bad=5（非对象元素数）：${readLog().slice(-300)}`)
    assert.strictEqual(alertSends.length, 1,
      `100% 脏数据必须告警（旧实现零告警零留痕，脚本整天「绿色成功」却一条没推）：${JSON.stringify(alertSends)}`)
    assert.ok(alertSends[0].desp.includes('脏数据'), `告警原因必须点名脏数据：${alertSends[0].desp}`)

    // ② 全部无有效身份：同样可观测，并带 noidentity 明细
    h.Config.api.pushUrl = 'https://example.invalid/dirty-noidentity.json'
    h.setItems([{}, {}, { title: '' }])
    const r2 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ total: r2.summary.total, pushed: r2.summary.pushed, failed: r2.summary.failed },
      { total: 3, pushed: 0, failed: 0 }, `全无身份同样不得改 failed 口径：${JSON.stringify(r2.summary)}`)
    assert.strictEqual(dirtyLines(), 2, '全无身份也必须留「全部为脏数据」WARN')
    assert.ok(/noidentity=3/.test(readLog()), `摘要行必须带 noidentity=3：${readLog().slice(-300)}`)
    assert.strictEqual(alertSends.length, 2, '全无身份同样必须告警')

    // ③ 空数组：既定契约「空数据不告警」——不得因本修复被打破
    h.Config.api.pushUrl = 'https://example.invalid/dirty-empty.json'
    h.setItems([])
    const r3 = await runWithWarnings(h.App)
    assert.strictEqual(r3.summary.total, 0, `空数组 total 应为 0：${JSON.stringify(r3.summary)}`)
    assert.strictEqual(dirtyLines(), 2, '空数组不得新增「全部为脏数据」WARN')
    assert.strictEqual(alertSends.length, 2, '空数组不得告警（既定契约，test_app.js「空数据 → 不推送不崩溃」钉住）')

    // ④ 全量去重（items 为空但一条不脏）：不得误报脏数据
    h.Config.api.pushUrl = 'https://example.invalid/dirty-dedup.json'
    h.setItems([makeRunItem('dd-1', '去重甲'), makeRunItem('dd-2', '去重乙')])
    const warm = await runWithWarnings(h.App)
    assert.strictEqual(warm.summary.pushed, 2, `预热轮应推 2 条：${JSON.stringify(warm.summary)}`)
    h.setItems([makeRunItem('dd-1', '去重甲'), makeRunItem('dd-2', '去重乙')])
    const r4 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ dedup: r4.summary.dedup, pushed: r4.summary.pushed },
      { dedup: 2, pushed: 0 }, `预热轮后应全量去重：${JSON.stringify(r4.summary)}`)
    assert.strictEqual(dirtyLines(), 2, '全量去重（非脏数据）不得误报「全部为脏数据」')
    assert.strictEqual(alertSends.length, 2, '全量去重不得告警')
  })
})

// ===== C5-016：「推送失败不写缓存」契约（变异集内唯一覆盖点）=====
// run() 的失败路径此前在 test_app_unit.js 里零覆盖：三处 App.run 全用恒成功桩（Pusher.send
// 永不抛）。该契约只有不进变异集的 test_app.js 守着，于是「推送失败仍写缓存」的变异体
// （xbk_app.js 的 `ok: false` → `ok: true`、toCache 的 `|| pushedKeys.has(keyOf(m))` → `|| true`）
// 在变异矩阵里可存活——后果是失败消息被写进缓存，下轮当「已推送」去重 ⇒ 永久漏推。
// 断言必须落到**缓存文件内容**：只看 summary.failed 杀不掉 toCache 那个变异体。
checkAsync('RUN-1 推送失败不写缓存：失败条目不得进缓存（含文件字节），下一轮必须重推', async () => {
  const realFs = require('fs')
  const FilterStore = require('./xbk_filter_store')
  FilterStore.resetStoreStateForTests()
  const cacheDir = mkTmpFixture('filter-run-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)
  const FAIL_TITLE = '通道失败乙'
  const origSend = h.Pusher.send
  let failTitle = FAIL_TITLE // null = 通道恢复
  h.Pusher.send = async (text, desp) => {
    if (failTitle && text.includes(failTitle)) throw new Error('push boom（模拟通道失败）')
    return origSend(text, desp)
  }
  const cachePath = h.MessageStore.getFilePath(h.cacheName())
  try {
    h.setItems([makeRunItem('run1-a', '正常甲'), makeRunItem('run1-b', FAIL_TITLE)])
    const round1 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ pushed: round1.summary.pushed, failed: round1.summary.failed }, { pushed: 1, failed: 1 },
      `第一轮应是「1 推成功 + 1 推失败」：${JSON.stringify(round1.summary)}`)
    const idsAfterFail = h.cacheMessages().map(m => m && m.id)
    assert.deepStrictEqual(idsAfterFail, ['run1-a'],
      `推送失败的条目绝不能被写进缓存（写进去 ⇒ 下轮被当已推送去重 ⇒ 永久漏推）：实际 ${JSON.stringify(idsAfterFail)}`)
    // 结构化复核：直接读缓存文件并解析成对象数组（不经过 MessageStore 的读取层），失败条目不得出现在里面
    const rawCacheEntries = JSON.parse(realFs.readFileSync(cachePath, 'utf8'))
    assert.deepStrictEqual(rawCacheEntries.filter(m => m && m.id === 'run1-b'), [],
      '缓存文件里不得出现失败条目 id（推送失败不写缓存）')

    // 第二轮：通道恢复。失败条目必须被重推（若上轮被误写进缓存，这里会因去重而 pushed=0）。
    failTitle = null
    const round2 = await runWithWarnings(h.App)
    assert.deepStrictEqual({ pushed: round2.summary.pushed, failed: round2.summary.failed }, { pushed: 1, failed: 0 },
      `第二轮必须重推上轮失败的那条：${JSON.stringify(round2.summary)}`)
    assert.deepStrictEqual(h.cacheMessages().map(m => m && m.id).sort(), ['run1-a', 'run1-b'],
      '重推成功后两条都应进缓存')
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

// ============================================================
// CD-1（CR-03）：cacheDir 必须「每次访问都校验」
//
// 背景：本 PR 的 C1-027 曾把 MessageStore.cacheDir 的 getter 求值优化成 run() 里解析一次并钉到
// _cacheDirForRun，其后同一轮的 run.log / 状态文件写入全部复用这条未经校验的路径。若运行期间
// 缓存目录的父目录被换成指向项目外的符号链接，写入会跟着链接走（符号链接防御从「每次写入」降级
// 成「只看启动那一刻」）。本用例在**运行中**（Pusher.send 时刻，init 之后、本轮日志/状态写入之前）
// 把目录替换成外部符号链接，断言：① 每次访问都真的重新求值 getter；② 替换后当次访问即失败；
// ③ 同一时刻的日志写入不跟随链接、外部目标文件一个字节都不变。
// ============================================================
checkAsync('CD-1 cacheDir 每次访问都重新校验：运行中目录被换成外部符号链接 ⇒ 当次访问失败、写入不跟随链接', async () => {
  const realFs = require('fs')
  const FilterStore = require('./xbk_filter_store')
  FilterStore.resetStoreStateForTests()
  const cacheDir = mkTmpFixture('cachedir-swap-')
  const outsideDir = mkTmpFixture('cachedir-outside-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir)

  // getter 换成「每次求值都 lstat + 计数」的校验版：生产 getter 本身是 existsSync 逐级回溯 + lstat +
  // realpathSync，这里只补上「求值次数」与「目标被换成符号链接即抛错」两个可观测点（XBK_CACHE_DIR
  // 的显式覆盖在真实 getter 里只做 resolve，不参与根内 realpath 校验，故这一维必须由用例自己钉）。
  const realGet = Object.getOwnPropertyDescriptor(h.MessageStore, 'cacheDir').get
  let cacheDirReads = 0
  Object.defineProperty(h.MessageStore, 'cacheDir', {
    configurable: true,
    get () {
      cacheDirReads += 1
      const dir = realGet.call(this)
      if (realFs.lstatSync(dir).isSymbolicLink()) throw new Error('缓存目录安全检查失败：目录已被替换为符号链接')
      return dir
    }
  })

  const outsideLog = path.join(outsideDir, 'run.log')
  realFs.writeFileSync(outsideLog, 'ORIGINAL\n', { mode: 0o600 })
  const outsideListing = realFs.readdirSync(outsideDir).sort()
  const stash = cacheDir + '.stash'
  const observed = { threw: null, outsideLogDuringSwap: null, listingDuringSwap: null }
  const origSend = h.Pusher.send
  let swapped = false
  h.Pusher.send = async (text, desp) => {
    if (!swapped) {
      swapped = true
      // ① 每次访问都必须重新走 getter：run() 已执行过 init，此处若复用「开头解析的路径」则计数不变。
      const before = cacheDirReads
      assert.strictEqual(h.App._cacheDir(), cacheDir, '未替换前应返回缓存目录')
      assert.strictEqual(cacheDirReads, before + 1,
        '运行期每次访问都必须重新求值 MessageStore.cacheDir（不得复用 run() 开头解析的路径）')

      // ② 运行中把缓存目录换成指向项目外的符号链接（父目录有写权限的进程即可做到）。
      realFs.renameSync(cacheDir, stash)
      realFs.symlinkSync(outsideDir, cacheDir, 'dir')
      try {
        try {
          h.App._cacheDir()
        } catch (e) {
          observed.threw = e
        }
        // ③ 同一时刻的日志写入：目录已被替换 ⇒ 必须当场失败，绝不跟随链接写到 outsideDir。
        h.App._writeRunLog('cd1-probe\n')
        observed.outsideLogDuringSwap = realFs.readFileSync(outsideLog, 'utf8')
        observed.listingDuringSwap = realFs.readdirSync(outsideDir).sort()
      } finally {
        realFs.unlinkSync(cacheDir)
        realFs.renameSync(stash, cacheDir)
      }
    }
    return origSend(text, desp)
  }

  try {
    h.setItems([makeRunItem('cd1-a', '正常甲')])
    const round = await runWithWarnings(h.App)
    assert.ok(observed.threw, '目录被替换成符号链接后，当次 cacheDir 访问必须失败（返回旧路径 = 校验被缓存掉了）')
    assert.match(String(observed.threw && observed.threw.message), /安全检查失败/,
      `替换后的访问必须报「安全检查失败」，实际：${observed.threw && observed.threw.message}`)
    assert.strictEqual(observed.outsideLogDuringSwap, 'ORIGINAL\n',
      '目录被替换后，run.log 写入不得跟随符号链接改写项目外文件')
    assert.deepStrictEqual(observed.listingDuringSwap, outsideListing,
      '目录被替换后，不得在项目外目录里留下任何新文件（run.log.lock / 截尾临时文件）')
    assert.strictEqual(realFs.readFileSync(outsideLog, 'utf8'), 'ORIGINAL\n',
      '本轮结束后项目外目标文件仍必须逐字节不变')
    assert.deepStrictEqual({ pushed: round.summary.pushed, failed: round.summary.failed }, { pushed: 1, failed: 0 },
      `目录归位后本轮应正常推送：${JSON.stringify(round.summary)}`)
  } finally {
    if (realFs.existsSync(stash)) realFs.rmSync(stash, { recursive: true, force: true })
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    realFs.rmSync(outsideDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
})

// ===== C1-014：日报计数器名单必须是单一来源（S2 后本体在 xbk_state_schema）=====
// 审计条目：7 个计数器名在 9 处各写一遍，加字段必漏。原断言只看 xbk_app.js 里「只剩一份字面量」；
// S2 把名单搬进 xbk_state_schema（生产写入与控制台读取共用）后，这条不变式的落点变成两句话：
//   ① 字面量只允许在 xbk_state_schema 出现一次（新增计数器改这里）；
//   ② xbk_app.js 里**零**字面量（若又冒出一份，就等于绕过共享模块自己搬字段——正是旧 bug 的形态）。
check('C1-014 计数器名单单一来源：字面量只在 xbk_state_schema 一处，生产侧只引用', () => {
  const appFile = path.join(__dirname, 'xbk_app.js')
  const schemaFile = path.join(__dirname, 'xbk_state_schema.js')
  const sandboxSkip = sourceShapeGuard(appFile, 'C1-014 计数器名单单一来源：字面量只在 xbk_state_schema 一处，生产侧只引用') ||
    sourceShapeGuard(schemaFile, 'C1-014 计数器名单单一来源：字面量只在 xbk_state_schema 一处，生产侧只引用')
  if (sandboxSkip) return sandboxSkip
  // 「名单字面量」= 恰好是这 7 个名字（顺序一致）的数组字面量。只允许在 schema 出现一次（REPORT_COUNTERS 声明），
  // app 里零次。数的是 AST 上的数组元素字面量，不受排版影响：`'runs',  'total'` 这种多一个空格不再假红。
  const COUNTER_LIST = ['runs', 'total', 'dedup', 'filtered', 'pushed', 'failed', 'truncated']
  const isNameArray = (node) => node.type === 'ArrayExpression' && node.elements.length === COUNTER_LIST.length &&
    node.elements.every((el, i) => !!el && literalValueOf(el) === COUNTER_LIST[i])
  const appAst = loadModel(appFile).ast
  const schemaAst = loadModel(schemaFile).ast
  const schemaArrays = collectNodes(schemaAst, isNameArray)
  assert.strictEqual(schemaArrays.length, 1,
    `计数器名单字面量必须只剩 xbk_state_schema 的常量这一处（加字段必漏的根因就是它多份），实测 ${schemaArrays.length} 处`)
  assert.strictEqual(collectNodes(appAst, isNameArray).length, 0,
    'xbk_app.js 不得再写字面量名单（S2 后单一来源是 xbk_state_schema.js）')
  const refs = collectNodes(appAst, node => isIdentifier(node, 'REPORT_COUNTERS'))
  assert.ok(refs.length >= 2, `跨天结转等仍必须引用共享名单，实际引用 ${refs.length} 处`)
  // 引入方式：require('./xbk_state_schema') 必须存在（被判定的调用形态，不是文本片段）
  const requires = collectNodes(appAst, node =>
    node.type === 'CallExpression' && isIdentifier(node.callee, 'require') && literalValueOf(node.arguments[0]) === './xbk_state_schema')
  assert.strictEqual(requires.length, 1, `xbk_app 必须从共享模块引入名单（require('./xbk_state_schema') 恰好 1 处，实际 ${requires.length} 处）`)
  const schemaRefs = collectNodes(schemaAst, node => isIdentifier(node, 'REPORT_COUNTERS'))
  assert.ok(schemaRefs.length >= 5, `清零/归一化/校验/结转都必须引用 REPORT_COUNTERS，实际引用 ${schemaRefs.length} 处`)
  // 手写七字段零值字面量（{ runs: 0, total: 0, … }）不得再出现：AST 上数「同时含 runs:0 与 total:0 的对象」
  const isZeroSummaryObject = (node) => node.type === 'ObjectExpression' &&
    node.properties.some(p => propertyKeyOf(p) === 'runs' && p.value && literalValueOf(p.value) === 0) &&
    node.properties.some(p => propertyKeyOf(p) === 'total' && p.value && literalValueOf(p.value) === 0)
  assert.strictEqual(collectNodes(appAst, isZeroSummaryObject).length, 0,
    '不得再出现手写七字段零值字面量（新增计数器时它会漏掉）')
  assert.strictEqual(collectNodes(schemaAst, isZeroSummaryObject).length, 0,
    '共享模块里也不得手写七字段零值字面量')
})

check('C1-014 _blankReportState 与名单同源：所有计数器为 0、date 为空、无多余键', () => {
  const app = makeApp()
  const blank = app._blankReportState()
  assert.deepStrictEqual(Object.keys(blank), ['date', 'runs', 'total', 'dedup', 'filtered', 'pushed', 'failed', 'truncated'])
  for (const k of ['runs', 'total', 'dedup', 'filtered', 'pushed', 'failed', 'truncated']) {
    assert.strictEqual(blank[k], 0, `${k} 必须清零`)
  }
})

check('C1-014 归一化与跨天结转都按同一名单搬运：丢掉名单外键、保留名单内计数', () => {
  const app = makeApp()
  const st = app._normalizeReportState({ date: '2024-03-15', runs: 2, pending: { pushed: 3, junk: 9 }, junk: 1 })
  assert.strictEqual(st.junk, undefined, '名单外的顶键必须丢弃')
  assert.strictEqual(st.pending.junk, undefined, 'pending 里名单外的键同样丢弃')
  assert.strictEqual(st.pending.pushed, 3, 'pending 的名单内计数必须原样保留')
  assert.strictEqual(st.runs, 2)
})

// ===== C1-009：re2 缺失提醒链的三个静默口 =====
// 审计条目：(a) dry-run 完全不提；(b) _sendAlert 返回 undefined（限频/禁用）被当已处理；(c) 规则侧
// 逐字段告警只在全局提醒链里被覆盖——全局链一静默，规则全量跳过就零痕迹。
// 这里分别钉住 (a)(b)；(c) 由这两条共同覆盖（compileRules 在 re2 缺失时不逐字段告警，见 xbk_rules.js
// 的 `if (!isRe2Available()) { compiled[field] = null; continue }`）。
checkAsync('C1-009 dry-run 时 re2 缺失必须本地留痕（console.warn + run.log），但不发告警、不写标记', async () => {
  const mfs = makeMemFs()
  const dir2 = os.tmpdir()
  let alerted = 0
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir2, sendAlert: async () => { alerted++; return true } })
  const logs = []
  app._writeRunLog = (line) => { logs.push(String(line)) }
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => warns.push(a.map(String).join(' '))
  try {
    await app._warnMissingRe2({ dryRun: true })
  } finally {
    console.warn = origWarn
  }
  assert.strictEqual(alerted, 0, 'dry-run 不得发送告警（无通知副作用）')
  assert.strictEqual(mfs._files.size, 0, 'dry-run 不得写标记文件（否则会把当天的真实告警吞掉）')
  assert.ok(warns.some(m => m.includes('[re2 缺失提醒]')), `dry-run 必须打印 re2 缺失提醒，实际：${JSON.stringify(warns)}`)
  assert.ok(logs.some(l => l.includes('WARN') && l.includes('[re2 缺失提醒]')), `dry-run 必须在 run.log 留一行 WARN，实际：${JSON.stringify(logs)}`)
})

checkAsync('C1-009 告警启用但本轮被限频（_sendAlert 返回 undefined）⇒ 标记保留 pending，不得当已处理', async () => {
  const mfs = makeMemFs()
  const dir3 = os.tmpdir()
  const sp = dir3 + '/re2warn.state.' + stamp
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir3, sendAlert: async () => true })
  app._writeRunLog = () => {}
  // 模拟「告警启用但本轮被限频跳过」：_sendAlert 返回 undefined（限频/状态不可读的唯一出口）
  app._sendAlert = async () => undefined
  await app._warnMissingRe2()
  assert.strictEqual(mfs._files.has(sp), true, '跳过（undefined）时不得删除 pending 标记')
  const parsed = JSON.parse(mfs.readFileSync(sp))
  assert.strictEqual(parsed.status, 'pending', '未送达的提醒必须保持 pending，下一轮才能在限频窗口过后重发')
})

checkAsync('C1-009 用户主动关闭告警（_sendAlert 返回 undefined 且 alert.enabled=false）⇒ 置 completed，不每轮重试', async () => {
  const mfs = makeMemFs()
  const dir4 = os.tmpdir()
  const sp = dir4 + '/re2warn.state.' + stamp
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir4, sendAlert: async () => true })
  app._writeRunLog = () => {}
  app._sendAlert = async () => undefined
  // 关闭告警：Config.alert 由 makeRe2WarnApp 固定为 { enabled: true }，这里直接让开关判定为关
  app._enabledFlag = (cfg) => { if (cfg === undefined) return false; return cfg && cfg.enabled !== true }
  await app._warnMissingRe2()
  const parsed = JSON.parse(mfs.readFileSync(sp))
  assert.strictEqual(parsed.status, 'completed', '用户关闭告警时本地已留痕，标记置 completed 防每轮重跑')
})

// ===== C1-017：并行/顺序两条推送循环的共用口径 =====
// 审计条目：两条循环各自实现日志、成功计数、补位间隔。这里锁住「只剩一份实现」——回退修复后
// 成功日志文案与 pushInterval 解析会各自回到两份，计数立刻变红。
check('C1-017 推送循环共用口径：成功日志文案与 pushInterval 解析各只有一份', () => {
  const appFile = path.join(__dirname, 'xbk_app.js')
  const sandboxSkip = sourceShapeGuard(appFile, 'C1-017 推送循环共用口径：成功日志文案与 pushInterval 解析各只有一份')
  if (sandboxSkip) return sandboxSkip
  const ast = loadModel(appFile).ast
  // 成功日志文案：含「发现到新数据：」的字面量/模板片段只允许出现一处（logPushed 里）
  const logTexts = collectNodes(ast, node => {
    const value = literalValueOf(node)
    return typeof value === 'string' && value.includes('发现到新数据：')
  })
  assert.strictEqual(logTexts.length, 1, `成功日志文案必须只有一处（logPushed），实际 ${logTexts.length} 处`)
  // pushInterval 解析：Utils.num(Config.timing.pushInterval, 0) 只允许一处（两条循环共用这个口径）
  const intervalCalls = collectNodes(ast, node => isCallTo(node, 'Utils.num') &&
    memberPathOf(node.arguments[0]) === 'Config.timing.pushInterval' && literalValueOf(node.arguments[1]) === 0)
  assert.strictEqual(intervalCalls.length, 1, `pushInterval 解析必须只有一处，实际 ${intervalCalls.length} 处`)
  // 成功计数：并行/顺序两条循环都必须经同一个 logPushed 累加 ⇒ `successCount += logPushed(...)` 恰好 2 处
  const countHits = collectNodes(ast, node => node.type === 'AssignmentExpression' && node.operator === '+=' &&
    isIdentifier(node.left, 'successCount') && isCallTo(node.right, 'logPushed'))
  assert.strictEqual(countHits.length, 2, `并行/顺序都必须经同一 logPushed 计数，实际 ${countHits.length} 处`)
})

// ===== C1-011：run.log 的 fail-open 分支必须有次级上限 =====
// 审计条目：≤1MiB + 行完整只在拿到锁时成立；拿不到锁（锁文件 EACCES/属主异常）就无限追加。
// 既有用例（「锁异常（EACCES）⇒ fail-open 仅追加；超限也不截尾」）锁的是 2×1MiB 仍要追加，
// 所以次级上限必须高于它；这里验证超过硬上限后不再写盘、行回显 stdout、且仍不做无锁读改写。
check('C1-011 fail-open 且超过次级上限 ⇒ 不再写盘、行回显 stdout、不做无锁读改写', () => {
  const e = new Error('x'); e.code = 'EACCES'
  // 5×LIMIT：高于 4× 硬上限、低于旧 8×——写成 8× 时这里会误放行，能真正守住新阈值。
  const rec = makeLogFs({ openSync: (p, flag) => { if (flag === 'wx') throw e; return 8 }, size: 5 * LIMIT })
  const { app } = makeLogApp({ rec })
  const logs = []
  const origLog = console.log
  console.log = (...a) => logs.push(a.map(String).join(' '))
  try {
    app._writeRunLog('overflow-line\n')
  } finally {
    console.log = origLog
  }
  assert.deepStrictEqual(rec.rec.append, [], '超过次级上限后不得继续追加（无界增长的根因）')
  assert.deepStrictEqual(logs, ['overflow-line'], '行不得丢：必须回显到 stdout（青龙任务日志可见）')
  assert.strictEqual(rec.rec.read.length, 0, '无锁路径不得做读改写（会冲掉并发追加的行）')
  assert.deepStrictEqual(rec.rec.open.map(o => o[1]), ['wx', 'a+'], '无锁时只开追加 fd，不得开读写截尾 fd')
  assert.strictEqual(rec.rec.unlink.length, 0)
})

check('C1-011 fail-open 恰好 4×LIMIT ⇒ 仍追加（硬上限是严格大于）', () => {
  const e = new Error('x'); e.code = 'EACCES'
  const rec = makeLogFs({ openSync: (p, flag) => { if (flag === 'wx') throw e; return 8 }, size: 4 * LIMIT })
  const { app } = makeLogApp({ rec })
  app._writeRunLog('edge\n')
  assert.deepStrictEqual(rec.rec.append.map(a => a[1]), ['edge\n'], '恰好等于硬上限不得丢行')
})

check('C1-011 次级上限是 fail-open 专属：拿到锁时超 1MiB 仍按锁内截尾（8×1MiB 上限不得误伤）', () => {
  const rec = makeLogFs({ size: 2 * LIMIT, tail: '\nTAIL' })
  const { app, cap } = makeLogApp({ rec })
  app._writeRunLog('l\n')
  assert.strictEqual(rec.rec.append.length, 1, '持锁时照常追加')
  assert.strictEqual(cap.length, 1, '持锁时超 1MiB 必须走原子写回（截尾）')
})

// ===== C1-013：三处 O_EXCL 锁收敛为同一实现 =====
// 审计条目：run.log / RE2 标记 / 通道健康各写一遍同样的独占创建+超龄回收，常数各写一份且已漂移
// （通道健康把 10000 写死）。这里锁住「只剩一份实现」：回退后 openSync('wx') 会回到 4 处、
// LOCK_STALE_MS 会回到 2 份定义，计数立刻变红。语义差异（重试 vs 单次）由调用方选择保留。
check('C1-013 三处 O_EXCL 锁共用同一实现：wx 打开点只剩首试+回收重开两处，锁常数只有一份', () => {
  const appFile = path.join(__dirname, 'xbk_app.js')
  const sandboxSkip = sourceShapeGuard(appFile, 'C1-013 三处 O_EXCL 锁共用同一实现：wx 打开点只剩首试+回收重开两处，锁常数只有一份')
  if (sandboxSkip) return sandboxSkip
  const ast = loadModel(appFile).ast
  // 0o600 是 CodeQL js/insecure-temporary-file 收口后的口径：锁文件只含 pid:starttime，
  // 显式收紧 mode。这里钉两个数：wx 打开点总数（首试 + 回收后重开 = 2）与其中显式带 0o600 的
  // 条数（= 2）。只统计「带 mode」那一条不够——再插一处两参 openSync 时它会照样通过，
  // 而 CodeQL 报的正是那种形态。
  // 判据是 AST 上的调用形态（fs.openSync(lockPath, 'wx'[, mode])），不是源码文本里的括号排版。
  const wxOpenPoints = collectNodes(ast, node => isCallTo(node, 'fs.openSync') &&
    isIdentifier(node.arguments[0], 'lockPath') && literalValueOf(node.arguments[1]) === 'wx')
  assert.strictEqual(wxOpenPoints.length, 2,
    '锁的 wx 打开点必须只有 tryLockOnce 里的两处（首试 + 回收后重开），实际 ' + wxOpenPoints.length + ' 处')
  const wxOpenPointsWithMode = wxOpenPoints.filter(node => literalValueOf(node.arguments[2]) === 0o600)
  assert.strictEqual(wxOpenPointsWithMode.length, 2,
    '两处 wx 打开点都必须显式带 0o600（CodeQL isSecureMode 要求 mode 低 6 位为 0），实际 ' +
      wxOpenPointsWithMode.length + ' 处带 mode')
  assert.strictEqual(collectNodes(ast, node => isIdentifier(node, 'LOCK_STALE_MS')).length, 2,
    'LOCK_STALE_MS 必须只有「定义 + 使用」各一处（原先三份实现各写一份）')
  const hardcodedStale = collectNodes(ast, node => {
    if (node.type !== 'BinaryExpression' || node.operator !== '>') return false
    const left = memberPathOf(node.left)
    const isMtime = left === 'mtimeMs' || (typeof left === 'string' && left.endsWith('.mtimeMs'))
    return isMtime && literalValueOf(node.right) === 10000
  })
  assert.strictEqual(hardcodedStale.length, 0, '不得再出现写死的 10000（通道健康那份的漂移形态）')
  assert.strictEqual(collectNodes(ast, node =>
    isCallTo(node, 'MessageStore._isTombstoneLockProcessAlive') && isIdentifier(node.arguments[0], 'lockPath')).length, 1,
  '持有进程存活复核必须只有一处')
  const acquireFns = collectNodes(ast, node => node.type === 'VariableDeclarator' && isIdentifier(node.id, 'acquireLockWithRetry') &&
    node.init && (node.init.type === 'ArrowFunctionExpression' || node.init.type === 'FunctionExpression') &&
    node.init.params.length === 1 && isIdentifier(node.init.params[0], 'lockPath'))
  assert.strictEqual(acquireFns.length, 1, '重试口径必须来自同一个获取函数 acquireLockWithRetry(lockPath)')
})

// ===== C1-025：_updateChannelHealth 里两种「failures」不再同名互相遮蔽 =====
// 审计条目：外层是失败对象数组（outcome.failures），内层是按通道累计的连续失败次数，相隔十余行
// 却同名——读代码时容易把数组当计数（或反之）。这里锁住两个名字：回退重命名后内层断言立刻变红。
check('C1-025 通道健康：失败对象数组与连续失败次数不同名（内层不得遮蔽外层）', () => {
  const appFile = path.join(__dirname, 'xbk_app.js')
  const sandboxSkip = sourceShapeGuard(appFile, 'C1-025 通道健康：失败对象数组与连续失败次数不同名（内层不得遮蔽外层）')
  if (sandboxSkip) return sandboxSkip
  const health = findMethodFunction(loadModel(appFile).ast, '_updateChannelHealth')
  assert.ok(health, '_updateChannelHealth 必须存在（否则本用例的前置不成立）')
  const declsOf = (name) => collectNodes(health, node => node.type === 'VariableDeclarator' && isIdentifier(node.id, name))
  // 外层：const failureList = Array.isArray(outcome && outcome.failures) ? … : []
  const isFailureListInit = (node) => {
    const init = node.init
    const test = init && init.type === 'ConditionalExpression' ? init.test : init
    return !!test && isCallTo(test, 'Array.isArray') && test.arguments.length === 1 &&
      test.arguments[0].type === 'LogicalExpression' && test.arguments[0].operator === '&&' &&
      isIdentifier(test.arguments[0].left, 'outcome') && memberPathOf(test.arguments[0].right) === 'outcome.failures'
  }
  assert.strictEqual(declsOf('failureList').filter(isFailureListInit).length, 1,
    '外层失败对象数组必须命名为 failureList（不得与次数同名）')
  // 内层：const failCount = this._safeCounter(entry.consecutiveFailures)
  const failCountDecls = declsOf('failCount').filter(node =>
    isCallTo(node.init, 'this._safeCounter') && memberPathOf(node.init.arguments[0]) === 'entry.consecutiveFailures')
  assert.strictEqual(failCountDecls.length, 1, '内层连续失败次数必须命名为 failCount')
  // 遮蔽形态必须彻底消失：同名变量与落盘字段都不许再引用 failures
  assert.strictEqual(declsOf('failures').length, 0, '内层不得再用 failures 遮蔽外层的失败对象数组')
  assert.strictEqual(collectNodes(health, node =>
    (node.type === 'Property' || node.type === 'PropertyDefinition') && propertyKeyOf(node) === 'consecutiveFailures' &&
    isIdentifier(node.value, 'failures')).length, 0, '计数落盘不得再引用被遮蔽的 failures')
})

checkAsync('C1-013 收敛后语义不变：通道健康锁仍单次尝试（EACCES 立即 -1 且带 errno 原因）', async () => {
  const mfs = makeMemFs()
  mfs.openSync = () => { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e }
  const app = makeHealthApp({ fs: mfs })
  assert.strictEqual(app._tryAcquireChannelHealthLock(healthPath + '.lock'), -1)
  assert.strictEqual(app._lastChannelHealthLockFailure.reason, 'open', '非 EEXIST 必须归类 open（C1-008 的分流依据）')
  assert.strictEqual(app._lastChannelHealthLockFailure.code, 'EACCES')
})

// ===== C1-007：同一轮既成功又失败的通道必须按失败累计 =====
// 审计条目：失败分支有 `if (succeeded.has(channel)) continue`，同一轮「推 1 条成功 + 1 条失败」的
// 通道只走成功分支被清零 ⇒ 间歇失败永远攒不满阈值。这里连跑 3 轮（阈值 3）验证计数真的累加。
checkAsync('C1-007 同一轮既成功又失败的通道必须按失败累计（间歇失败也攒满阈值）', async () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs, threshold: 3, intervalMs: 3600000 })
  const outcome = { successfulChannels: ['pushdeer'], failures: [{ channel: 'pushdeer', message: 'boom' }] }
  for (let round = 1; round <= 3; round++) {
    await app._updateChannelHealth(outcome)
    const st = JSON.parse(mfs.readFileSync(healthPath))
    assert.strictEqual(st.pushdeer.consecutiveFailures, round,
      `第 ${round} 轮：本轮有过成功也不得清零失败计数（旧实现短路后恒为 0）`)
  }
  const st = JSON.parse(mfs.readFileSync(healthPath))
  assert.ok(st.pushdeer.lastAlertAt > 0, '达到阈值必须排入异常告警（lastAlertAt 落盘即证据）')
})

checkAsync('C1-007 零失败轮次才算恢复：成功分支排入恢复告警（计数待送达确认后清零）', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(healthPath, JSON.stringify({ pushdeer: { consecutiveFailures: 3, lastFailureAt: 1, lastAlertAt: 2, lastRecoveredAt: 0 } }))
  const app = makeHealthApp({ fs: mfs, threshold: 3, intervalMs: 3600000 })
  await app._updateChannelHealth({ successfulChannels: ['pushdeer'], failures: [] })
  const st = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(st.pushdeer.recoverAlertPending, true, '本轮零失败 ⇒ 必须排入恢复告警（APP2-02）')
  assert.strictEqual(st.pushdeer.consecutiveFailures, 3, '计数只在恢复告警确认送达后清零（此处尚未送达）')
})

checkAsync('C1-007 失败不得抹掉已认领的恢复通知（pending/claim 原样保留）', async () => {
  const mfs = makeMemFs()
  mfs.writeFileSync(healthPath, JSON.stringify({
    pushdeer: { consecutiveFailures: 2, lastFailureAt: 1, lastAlertAt: 0, lastRecoveredAt: 5, recoverAlertPending: true, recoverAlertClaim: 'tok-keep', recoverAlertClaimAt: Date.now() }
  }))
  const app = makeHealthApp({ fs: mfs, threshold: 3, intervalMs: 3600000 })
  await app._updateChannelHealth({ successfulChannels: ['pushdeer'], failures: [{ channel: 'pushdeer', message: 'boom' }] })
  const st = JSON.parse(mfs.readFileSync(healthPath))
  assert.strictEqual(st.pushdeer.consecutiveFailures, 3, '失败计数照常累加')
  assert.strictEqual(st.pushdeer.recoverAlertPending, true, '已认领的恢复通知不得因一次失败被丢弃')
  assert.strictEqual(st.pushdeer.recoverAlertClaim, 'tok-keep', '认领令牌必须原样保留（否则会被当成无主认领重发/吞掉）')
})

// ===== C1-010：Markdown 转换的输入窗口（先截断再转换） =====
// 审计条目：转换发生在截断之前——每条消息最多转换 10 万字符 HTML，实测 tag 密集样本 42.66ms/条、
// 产物 52498 字符，只有 5.71% 留在 3000 字符正文里。修复把「转换输入」限制到 contentMax×3 的
// 有界前缀，并**证明输出不变**：前缀产物 ≥ contentMax+余量 时，被保留的正文与全量转换逐字符相同。
function makeFormatterApp (Formatter, Utils) {
  return createApp({
    Config: {},
    Utils,
    Formatter,
    RuleEngine: {},
    FilterEngine: {},
    MessageStore: { cacheDir: os.tmpdir() },
    Network: {},
    Pusher: {},
    fs: { existsSync: () => false },
    path: require('path'),
    crypto: require('crypto'),
    readSafeTextResult: () => ({ status: 'missing', text: '' }),
    writeAtomic: () => true,
    isRegularOrMissing: () => true,
    STATE_TEXT_MAX_BYTES: 1048576,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: null,
    RE2_WARN_STATE_FILE: '',
    RE2_MISSING_WARNING: '',
    summarizeError: () => '',
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => null,
    PKG_VERSION: '0.0.0',
    trimTrailingSlashes: (s) => s,
    compileUserRegex: () => {}
  })
}

check('C1-010 有界前缀不改变推送正文：窗口化转换与全量转换逐字符相同', () => {
  const { createFormatter } = require('./xbk_formatter')
  const { createUtils } = require('./xbk_utils')
  const safeRe = (src, flags) => new RegExp(src, flags)
  const realUtils = createUtils({ fs: require('fs'), safeRe })
  const F = createFormatter({ Utils: realUtils, safeRe })
  const app = makeFormatterApp(F, realUtils)
  let html = ''
  while (html.length < 100000) html += '<div class="x"><b>标题</b>正文内容一段，含<a href="https://e.com/a">链接</a>与&nbsp;实体。</div>'
  html = html.slice(0, 100000) // 与审计实测同形：转换产物 52498 字符（保留率 5.71%）
  const item = { content_html: html, url: 'https://e.com/m', title: 't', content: 'c' }
  const fullDesp = realUtils.truncateUtf16(F.tuisong_replace('{Markdown内容}', item), 3000)
  const bounded = app._boundMarkdownHtml(item, 3000)
  assert.ok(bounded !== item, '超窗口 HTML 必须走窗口化路径')
  assert.strictEqual(bounded.content_html.length, 9000, '窗口 = max(4096, contentMax×3)')
  const boundedDesp = realUtils.truncateUtf16(F.tuisong_replace('{Markdown内容}', bounded), 3000)
  assert.strictEqual(boundedDesp, fullDesp, '窗口化后推送正文必须与全量转换逐字符相同（不得丢内容）')
})

check('C1-010 窗口化只在安全时启用：短 HTML / 产物不足 / 无 htmlToMarkdown 都走老路径', () => {
  const { createFormatter } = require('./xbk_formatter')
  const { createUtils } = require('./xbk_utils')
  const safeRe = (src, flags) => new RegExp(src, flags)
  const realUtils = createUtils({ fs: require('fs'), safeRe })
  const F = createFormatter({ Utils: realUtils, safeRe })
  const app = makeFormatterApp(F, realUtils)
  const shortItem = { content_html: '正文'.repeat(10), url: '' }
  assert.strictEqual(app._boundMarkdownHtml(shortItem, 3000), shortItem, '窗口内不得改动（避免多算一次）')
  // 纯标签 HTML：窗口内转换产物远不足 contentMax ⇒ 必须退回全量，不能输出半截
  const tagOnly = { content_html: '<div class="bloat">'.repeat(6000), url: '' }
  assert.strictEqual(app._boundMarkdownHtml(tagOnly, 3000), tagOnly, '前缀产物不足时退回全量转换')
  const noFormatter = makeFormatterApp({}, realUtils)
  assert.strictEqual(noFormatter._boundMarkdownHtml({ content_html: 'x'.repeat(50000) }, 3000).content_html.length, 50000,
    'Formatter 没有 htmlToMarkdown 时不得改动（注入依赖可能缺能力）')
})

check('C1-010 {Html内容} 模板不得走 Markdown 窗口（那一路原样发 HTML，截前缀会丢内容）', () => {
  const appFile = path.join(__dirname, 'xbk_app.js')
  const sandboxSkip = sourceShapeGuard(appFile, 'C1-010 {Html内容} 模板不得走 Markdown 窗口（那一路原样发 HTML，截前缀会丢内容）')
  if (sandboxSkip) return sandboxSkip
  // pushOne 必须按「模板是否含 {Html内容}」分流：contentTpl.includes('{Html内容}') ? pushItem : this._boundMarkdownHtml(pushItem, contentMax)
  const branching = collectNodes(loadModel(appFile).ast, node => node.type === 'ConditionalExpression' &&
    isCallTo(node.test, 'contentTpl.includes') && literalValueOf(node.test.arguments[0]) === '{Html内容}' &&
    isIdentifier(node.consequent, 'pushItem') && isCallTo(node.alternate, 'this._boundMarkdownHtml') &&
    isIdentifier(node.alternate.arguments[0], 'pushItem') && isIdentifier(node.alternate.arguments[1], 'contentMax'))
  assert.strictEqual(branching.length, 1,
    `pushOne 必须按模板是否含 {Html内容} 分流（含则原样发 HTML，不走 Markdown 窗口），实际 ${branching.length} 处`)
})

// C1-010 返工（评审 must_fix）：探针长度不得把 htmlToMarkdown 追加的「原文链接」尾巴算进正文余量。
// 构造：10 万字符 HTML，前 9000 字符（窗口）只产出 2965 字符正文（< contentMax=3000），其余部分是
// '**B**' 密集正文（全量 60001 字符）；url 75 字符 ⇒ 尾巴 161 字符把「带 url 的探针」顶到 3126，
// 越过 contentMax + 64 = 3064。旧实现据此保留窗口：截断后的推送正文尾部变成
// `…原文链接：[https://`（首差在下标 2965/3000），而 pushOne 见 '原文链接' 已存在便不再补链 ⇒
// 收件人拿到一条被截断的坏链接。全量转换在同一位置是干净正文，尾部由 pushOne 补完整链接。
check('C1-010 探针不计「原文链接」尾巴：正文略短于 contentMax + 长 url 时必须退回全量转换', () => {
  const { createFormatter } = require('./xbk_formatter')
  const { createUtils } = require('./xbk_utils')
  const safeRe = (src, flags) => new RegExp(src, flags)
  const realUtils = createUtils({ fs: require('fs'), safeRe })
  const F = createFormatter({ Utils: realUtils, safeRe })
  const app = makeFormatterApp(F, realUtils)
  const contentMax = 3000
  const windowLen = Math.max(4096, contentMax * 3)
  const bodyChars = 2965 // < contentMax；且 (windowLen - bodyChars) 可被 '<script></script>'(17) 整除
  const pad = '<script></script>' // 转换产物为空（实测），只用来把窗口填满
  const item = {
    title: 't',
    content: 'c',
    url: 'https://e.com/' + 's'.repeat(61), // 75 字符 ⇒ 尾巴 161 字符
    content_html: 'A'.repeat(bodyChars) + pad.repeat((windowLen - bodyChars) / pad.length) +
      '<b>B</b>'.repeat((100000 - windowLen) / 8)
  }
  const despOf = (it) => realUtils.truncateUtf16(F.tuisong_replace('{Markdown内容}', it), contentMax)
  const windowItem = (over) => Object.assign({}, item, { content_html: item.content_html.slice(0, windowLen) }, over)
  // 前置条件（锁定复现形态）：窗口正文本身短于 contentMax，是 url 尾巴把它顶过阈值的
  assert.strictEqual(F.htmlToMarkdown(windowItem({ url: '' })).length, bodyChars, '前置条件：窗口正文长度 = bodyChars')
  assert.ok(bodyChars < contentMax, '前置条件：窗口正文短于 contentMax')
  assert.ok(F.htmlToMarkdown(windowItem({})).length >= contentMax + 64,
    '前置条件：把 url 尾巴算进探针会越过 contentMax+64（旧实现的误判入口）')
  const fullDesp = despOf(item)
  const bounded = app._boundMarkdownHtml(item, contentMax)
  assert.strictEqual(bounded, item, '正文不足时必须退回全量转换，不得保留窗口')
  assert.strictEqual(despOf(bounded), fullDesp, '推送正文必须与全量转换逐字符相同')
  // 「原文链接」要么整条不在正文里（交给 pushOne 补一条完整链接），要么是完整链接；不得出现被截断的半条
  const brokenLink = (s) => {
    const i = s.lastIndexOf('原文链接：')
    return i !== -1 && !/^原文链接：\[[^\]\n]*\]\(<?https?:\/\/[^)\s]+>?\)/.test(s.slice(i))
  }
  assert.ok(!brokenLink(fullDesp), '前置条件：全量转换的推送正文不含坏链接')
  assert.ok(!brokenLink(despOf(bounded)), '不得把被截断的「原文链接：[https://…」推进正文')
})

// ----- C1-020 回归：锁释放必须先证明「锁里还是我的令牌」，绝不按路径无条件删除 -----
// 旧实现 close + unlinkSync(lockPath) 不看内容：我方令牌为空（写盘失败）时会被别的进程判成
// 陈旧锁并接管（unlink + 重建），而我方的迟到释放会把**接管者/第三方**手里的锁删掉 ⇒ 互斥失效。
// 三处锁（run.log / re2warn / channel-health）统一走 releaseLock，这里逐处钉住。
check('C1-020 run.log 锁：锁已被接管（内容不再是本进程令牌）⇒ 只关 fd、不 unlink', () => {
  const rec = makeLogFs({ readFileSync: () => '999999:1' })
  const { app } = makeLogApp({ rec })
  app._writeRunLog('x\n')
  assert.deepStrictEqual(rec.rec.close, [6, 7], '日志 fd 与锁 fd 仍必须关闭（否则泄漏 fd）')
  assert.deepStrictEqual(rec.rec.unlink, [],
    '锁已不属于本进程时不得删除——删了接管者就会与本进程同时进临界区')
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'x\n', 'utf8']], '日志本身仍必须写进去')
})

check('C1-020 run.log 锁：读锁失败（ENOENT/io）⇒ 不删归属不明的锁，也不抛', () => {
  const e = new Error('gone'); e.code = 'ENOENT'
  const rec = makeLogFs({ readFileSync: () => { throw e } })
  const { app } = makeLogApp({ rec })
  assert.strictEqual(app._writeRunLog('x\n'), undefined)
  assert.deepStrictEqual(rec.rec.unlink, [], '读不到内容就无法证明归属，只能不删（残留由 stale 回收）')
  assert.deepStrictEqual(rec.rec.close, [6, 7])
  assert.deepStrictEqual(rec.rec.append, [[LOG_PATH, 'x\n', 'utf8']])
})

check('C1-020 通道健康锁：锁文件已被接管 ⇒ 保留别人的锁文件', () => {
  const mfs = makeMemFs()
  const app = makeHealthApp({ fs: mfs })
  const fd = app._tryAcquireChannelHealthLock(healthPath + '.lock')
  assert.ok(fd >= 0, '前置：无竞争时必须取到锁')
  mfs.writeFileSync(healthPath + '.lock', '999999:other') // 别人接管后的令牌
  app._releaseChannelHealthLock(healthPath + '.lock', fd)
  assert.strictEqual(mfs._files.has(healthPath + '.lock'), true, '锁归别人时必须保留（否则互斥失效）')
})

check('C1-020 RE2 标记锁：锁文件已被接管 ⇒ 保留别人的锁文件', () => {
  const mfs = makeMemFs()
  const app = makeRe2WarnApp({ fs: mfs, cacheDir: dir })
  const acquired = app._acquireRe2WarnLock(statePath)
  assert.ok(acquired, '前置：无锁时应获取成功')
  mfs.writeFileSync(statePath + '.lock', '999999:other')
  app._releaseRe2WarnLock(statePath, acquired)
  assert.strictEqual(mfs._files.has(statePath + '.lock'), true, '锁归别人时必须保留（否则互斥失效）')
})

// ===== v3.397 近似去重（xbk_similar.js）=====
const Similar = require('./scripts/similar-dedupe.js')

check('近似去重：归一化去空白/标点并小写', () => {
  assert.strictEqual(Similar.normalizeTitle('  大家，都好！！ ABC '), '大家都好abc')
})

check('近似去重：同一句话改几个字判定为重复（实测相似度 0.80）', () => {
  const now = 1_700_000_000_000
  const recent = Similar.appendRecent([], '大家各个平台都看看 如果出现负数就跑吧', now)
  assert.strictEqual(Similar.isSimilarTitle('大家各个平台看看 负数就跑', recent, { now }), true)
})

check('近似去重：不相关商品不判重', () => {
  const now = 1_700_000_000_000
  const recent = Similar.appendRecent([], '大家各个平台都看看 如果出现负数就跑吧', now)
  assert.strictEqual(Similar.isSimilarTitle('伊利高钙奶粉礼盒装30元一罐 61元两罐', recent, { now }), false)
})

check('近似去重：超出 10 分钟窗口不再判重', () => {
  const now = 1_700_000_000_000
  const recent = Similar.appendRecent([], '大家各个平台都看看 如果出现负数就跑吧', now)
  assert.strictEqual(Similar.isSimilarTitle('大家各个平台看看 负数就跑', recent, { now: now + 11 * 60 * 1000 }), false)
})

check('近似去重：同款但价格不同 → 不判重（保住降价）', () => {
  const now = 1_700_000_000_000
  const recent = Similar.appendRecent([], '维达抽纸24包 59.9元 包邮', now)
  assert.strictEqual(Similar.isSimilarTitle('维达抽纸24包 49.9元 包邮', recent, { now }), false)
  const same = Similar.appendRecent([], '维达抽纸24包 59.9元 包邮', now)
  assert.strictEqual(Similar.isSimilarTitle('维达抽纸24包 59.9元 包邮 秒杀', same, { now }), true)
})

check('近似去重：标题不够像但正文几乎一致 → 判重（正文二次确认）', () => {
  const now = 1_700_000_000_000
  const body = '拍2件立减 叠加店铺券 到手更划算 库存有限 先到先得 下单备注不要赠品'
  const recent = Similar.appendRecent([], '洁婷卫生巾拍6件赠4件总到手10包 19.9元', now, body)
  assert.strictEqual(Similar.isSimilarTitle('洁婷卫生巾10包 19.9元', recent, { now, content: body }), true)
  // 正文相同但标题完全不搭（模板复用）→ 不判重
  assert.strictEqual(Similar.isSimilarTitle('胡姬花食用油古法花生油158ml 1.9元', recent, { now, content: body }), false)
})

check('近似去重：空标题/非字符串一律不判重', () => {
  const now = 1_700_000_000_000
  const recent = Similar.appendRecent([], '大家各个平台都看看 如果出现负数就跑吧', now)
  assert.strictEqual(Similar.isSimilarTitle('', recent, { now }), false)
  assert.strictEqual(Similar.isSimilarTitle(undefined, recent, { now }), false)
  assert.strictEqual(Similar.normalizeTitle(null), '')
})

check('近似去重：时间窗裁剪与上限', () => {
  const now = 1_700_000_000_000
  let list = []
  for (let i = 0; i < 5; i++) list = Similar.appendRecent(list, `近似去重测试标题第${i}号商品描述`, now - i * 60 * 1000)
  assert.strictEqual(Similar.pruneRecent(list, now).length, 5)
  assert.strictEqual(Similar.pruneRecent(list, now + 11 * 60 * 1000).length, 0)
  let big = []
  for (let i = 0; i < Similar.MAX_ENTRIES + 20; i++) big = Similar.appendRecent(big, `近似去重上限测试标题${i}号`, now)
  assert.strictEqual(big.length, Similar.MAX_ENTRIES)
})

check('近似去重：档位相同但标题不相似 → 不判重（防止只凭档位判重）', () => {
  const now = 1_700_000_000_000
  const recent = Similar.appendRecent([], '斯凯奇1000-120有价券 点击进入传送门', now)
  assert.strictEqual(Similar.isSimilarTitle('伊利高钙奶粉礼盒装1000-120元 61元两罐', recent, { now }), false)
})

check('近似去重：满减档位不同不判重（1000-150 vs 1000-120）', () => {
  const now = 1_700_000_000_000
  const recent = Similar.appendRecent([], '斯凯奇1000-120有价券 点击进入传送门', now)
  assert.strictEqual(Similar.isSimilarTitle('1000-150有价券 点击进入传送门', recent, { now }), false)
  // 档位相同仍按相似度判重
  const same = Similar.appendRecent([], '斯凯奇1000-120有价券 点击进入传送门', now)
  assert.strictEqual(Similar.isSimilarTitle('1000-120有价券 点击进入传送门 速领', same, { now }), true)
})

check('近似去重：短标题不写入窗口（避免挤掉有效历史）', () => {
  const now = 1_700_000_000_000
  const list = Similar.appendRecent([], '京东神券100元', now)
  assert.strictEqual(list.length, 0)
  assert.strictEqual(Similar.appendRecent([], '这是一个足够长的测试标题内容', now).length, 1)
})

// ===== v3.407：近似去重窗口隔离判据（F3-1）/ 读取上限一致性（F3-2）/ 隔离件保留上限（F3-3）/ 写失败留痕（F3-4）=====
// 与上方 v3.397 的纯函数用例不同，这一段用 buildFilterRunHarness 的真实装配（真 createApp + 临时 cacheDir），
// 只替换 App 侧的 readSafeTextResult / writeAtomic 来注入并发瞬时读失败与写失败。
const { readSafeTextResult: realReadSafeTextResult, writeAtomic: realWriteAtomic } = require('./xbk_storage')

// CodeQL js/file-system-race（CWE-367）修法：同一路径「按路径 stat 检查 → 按路径 read 使用」是
// check-then-use，两次路径解析之间文件可能被 rename 换成另一个 inode；且该查询的 use 集合显式含
// openSync 本身，所以调用点也不能留按路径的 statSync（那会变成 stat→open 配对，告警只是前移）。
// 窗口内容与 mtime 必须从**同一个 fd** 取：openSync 一次 → fstatSync 定长/mtime → readSync 循环
// 读满 → finally closeSync（与 test_storage.js 的 readAllByFd、test_app_unit.js 日志截尾用例同口径）。
const readTextAndMtimeSync = (fs, p) => {
  const fd = fs.openSync(p, 'r')
  try {
    const st = fs.fstatSync(fd)
    const buf = Buffer.alloc(st.size)
    let got = 0
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got)
      if (n <= 0) break
      got += n
    }
    return { text: buf.toString('utf8', 0, got), mtimeMs: st.mtimeMs }
  } finally {
    fs.closeSync(fd)
  }
}

check('F3-2 窗口读取上限：SIMILAR_WINDOW_MAX_BYTES === SYSTEM_CONTRACT.md 的「读取上限 N KiB」', () => {
  const contract = require('fs').readFileSync(path.join(__dirname, 'SYSTEM_CONTRACT.md'), 'utf8')
  const m = contract.match(/窗口按推送源落[\s\S]{0,900}?读取上限\s*(\d+)\s*KiB/)
  assert.ok(m, 'SYSTEM_CONTRACT.md 必须写明近似去重窗口的「读取上限 N KiB」')
  assert.strictEqual(SIMILAR_WINDOW_MAX_BYTES, Number(m[1]) * 1024,
    `代码常量 ${SIMILAR_WINDOW_MAX_BYTES} 字节必须等于契约值 ${m[1]} KiB（旧实现代码 2 MiB / 契约 256 KiB 漂移）`)
})

checkAsync('F3-1 replaced：重读仍失败 ⇒ 空窗口且绝不 rename（内容/mtime 不变），读取上限用常量', async () => {
  let maxSeen = null
  const stub = (p, max, opts) => {
    if (p.includes('similar-')) {
      maxSeen = max
      return { status: 'replaced', text: null, error: new Error('文件读取期间被替换') }
    }
    return realReadSafeTextResult(p, max, opts)
  }
  await withRunHarness({ readSafeTextResult: stub }, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    const original = JSON.stringify([{ t: '窗口里的有效标题甲', at: Date.now(), c: '', p: '', x: '' }])
    realFs.writeFileSync(simPath, original)
    const mtimeBefore = readTextAndMtimeSync(realFs, simPath).mtimeMs
    const res = h.App._readSimilarWindow(simPath)
    assert.strictEqual(res.status, 'replaced', `状态必须保留为 replaced：${JSON.stringify(res)}`)
    assert.strictEqual(res.corrupt, false, '`replaced` 是并发瞬时事实，绝不判成可隔离')
    assert.deepStrictEqual(res.entries, [], '重读仍失败时本轮按空窗口处理')
    assert.strictEqual(maxSeen, SIMILAR_WINDOW_MAX_BYTES, '读取上限必须走常量（512 KiB），不得再写死 2 MiB')
    const keptAfterRead = readTextAndMtimeSync(realFs, simPath)
    assert.strictEqual(keptAfterRead.text, original, '窗口文件内容必须原样保留')
    assert.strictEqual(keptAfterRead.mtimeMs, mtimeBefore, '窗口文件 mtime 必须不变（没被写、没被 rename）')
    const backups = realFs.readdirSync(cacheDir).filter(n => n.includes('.corrupt-'))
    assert.deepStrictEqual(backups, [], `不得产生任何 .corrupt-*：${JSON.stringify(backups)}`)
    // 整轮跑一次（无待推条目 ⇒ 窗口无新增，本就不该写盘）：仍不得 rename/改写。
    h.setItems([])
    await runWithWarnings(h.App)
    const keptAfterRun = readTextAndMtimeSync(realFs, simPath)
    assert.strictEqual(keptAfterRun.text, original, '整轮跑完窗口内容必须不变')
    assert.strictEqual(keptAfterRun.mtimeMs, mtimeBefore, '整轮跑完窗口 mtime 必须不变')
    assert.deepStrictEqual(realFs.readdirSync(cacheDir).filter(n => n.includes('.corrupt-')), [], '整轮不得 rename 窗口')
  })
})

checkAsync('F3-1 replaced 后重读成功 ⇒ 正常使用窗口（不丢历史、不隔离、只重读一次）', async () => {
  let similarCalls = 0
  const stub = (p, max, opts) => {
    if (p.includes('similar-')) {
      similarCalls++
      if (similarCalls === 1) return { status: 'replaced', text: null, error: new Error('瞬时替换') }
    }
    return realReadSafeTextResult(p, max, opts)
  }
  await withRunHarness({ readSafeTextResult: stub }, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    realFs.writeFileSync(simPath, JSON.stringify([{ t: '窗口里的有效标题甲', at: Date.now(), c: '', p: '', x: '' }]))
    const res = h.App._readSimilarWindow(simPath)
    assert.strictEqual(res.corrupt, false)
    assert.strictEqual(res.entries.length, 1, '重读成功必须正常使用窗口（不得当空窗口）')
    assert.strictEqual(similarCalls, 2, `只允许重读一次：${similarCalls}`)
    assert.deepStrictEqual(realFs.readdirSync(cacheDir).filter(n => n.includes('.corrupt-')), [], '不得产生隔离件')
  })
})

checkAsync('F3-1 invalid→ok：首读半写 JSON 解析失败必须重读复核，重读成功即正常使用（不隔离、只重读一次）', async () => {
  let similarReads = 0
  const stub = (p, max, opts) => {
    if (p.includes('similar-')) {
      similarReads++
      // 首读模拟「别的进程还写到一半」：状态 ok、text 是半写 JSON ⇒ 解析失败（invalid）。
      if (similarReads === 1) return { status: 'ok', text: '[{"t":"半写窗口标题' }
    }
    return realReadSafeTextResult(p, max, opts)
  }
  await withRunHarness({ readSafeTextResult: stub }, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    const title = '半写窗口重读确认标题甲乙'
    const original = JSON.stringify([{ t: title, at: Date.now(), c: '', p: '', x: '' }])
    realFs.writeFileSync(simPath, original)
    const mtimeBefore = readTextAndMtimeSync(realFs, simPath).mtimeMs
    h.setItems([makeRunItem('iv-ok-1', title)])
    const { summary } = await runWithWarnings(h.App)
    assert.strictEqual(similarReads, 2, `首读解析失败必须重读复核一次（实际读 ${similarReads} 次）`)
    assert.strictEqual(summary.pushed, 0, '窗口里重读到的标题与本轮条目近似 ⇒ 必须判重不推（证明本轮真的用了重读数据）')
    const log = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    const summaryLine = log.split('\n').find(l => l.includes('total=1') && l.includes('pushed=0'))
    assert.ok(summaryLine, `必须写本轮摘要行：${log.slice(-400)}`)
    assert.ok(/ similar=1/.test(summaryLine), `摘要行必须带 similar=1（重读到的窗口数据被用于判重）：${summaryLine}`)
    assert.deepStrictEqual(realFs.readdirSync(cacheDir).filter(n => n.includes('.corrupt-')), [],
      '首读解析失败但重读成功 ⇒ 不得把有效窗口 rename 成 .corrupt-*')
    const keptAfterRun = readTextAndMtimeSync(realFs, simPath)
    assert.strictEqual(keptAfterRun.text, original, '本轮无新增推送 ⇒ 窗口内容必须原样保留')
    assert.strictEqual(keptAfterRun.mtimeMs, mtimeBefore, '窗口 mtime 必须不变（没被写、没被 rename）')
  })
})

checkAsync('F3-1 两次都 invalid：重读复核后恰好 1 个 .corrupt-*、窗口重建为 []', async () => {
  let similarReads = 0
  const stub = (p, max, opts) => {
    if (p.includes('similar-')) {
      similarReads++
      return { status: 'ok', text: '[{"t":"两次都半写' } // 两次读都是半写 JSON ⇒ 确定性损坏
    }
    return realReadSafeTextResult(p, max, opts)
  }
  await withRunHarness({ readSafeTextResult: stub }, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    const prefix = path.basename(simPath) + '.corrupt-'
    realFs.writeFileSync(simPath, JSON.stringify([{ t: '有效窗口标题甲乙丙丁', at: Date.now(), c: '', p: '', x: '' }]))
    h.setItems([])
    await runWithWarnings(h.App)
    assert.strictEqual(similarReads, 2, `解析失败必须先重读复核（实际读 ${similarReads} 次）`)
    const backups = realFs.readdirSync(cacheDir).filter(n => n.startsWith(prefix))
    assert.strictEqual(backups.length, 1, `两次都 invalid 只允许 1 个隔离件：${JSON.stringify(backups)}`)
    assert.deepStrictEqual(JSON.parse(realFs.readFileSync(simPath, 'utf8')), [], '隔离后必须重建空窗口')
  })
})

checkAsync('F3-1/F3-3 非法 JSON：单轮恰好 1 个 .corrupt-*、窗口重建为 []；连续 12 轮 ≤10 份（真实轮末回收）', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    const prefix = path.basename(simPath) + '.corrupt-'
    const backups = () => realFs.readdirSync(cacheDir).filter(n => n.startsWith(prefix))
    h.setItems([])
    realFs.writeFileSync(simPath, '{ 这不是 JSON')
    await runWithWarnings(h.App)
    assert.strictEqual(backups().length, 1, `单轮损坏只允许 1 个隔离件：${JSON.stringify(backups())}`)
    assert.deepStrictEqual(JSON.parse(realFs.readFileSync(simPath, 'utf8')), [], '损坏窗口必须重建为 []')
    // 11 + 首轮 = 12 轮真实 run()：隔离件会到 11/12 份，只有轮末真实接线（_isolateSimilarWindow →
    // _pruneSimilarBackups）在跑才收得住 ≤10 —— 直接调私有方法的用例证明不了接线没被删。
    for (let i = 0; i < 11; i++) {
      realFs.writeFileSync(simPath, `{ 坏窗口 ${i}`)
      await runWithWarnings(h.App)
    }
    assert.ok(backups().length <= 10, `连续 12 轮损坏后隔离件必须 ≤10（轮末回收真实生效）：${JSON.stringify(backups())}`)
    assert.ok(backups().length >= 1, '隔离件必须保留（只隔离、绝不删除）')
  })
})

checkAsync('F3-3 隔离件保留上限：12 份 ⇒ 保留最新 10 份（最旧先删），目录/异名文件不碰', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    const prefix = path.basename(simPath) + '.corrupt-'
    const base = Date.now() - 100000
    const names = []
    for (let i = 0; i < 12; i++) {
      const p = `${simPath}.corrupt-${base + i}`
      realFs.writeFileSync(p, `坏窗口 ${i}`)
      realFs.utimesSync(p, new Date(base + i), new Date(base + i))
      names.push(path.basename(p))
    }
    const dirName = `${simPath}.corrupt-9999999999999` // 目录：即使名字匹配也不得删
    realFs.mkdirSync(dirName)
    const oddName = `${simPath}.corrupt-not-a-stamp` // 非本模块命名口径：不得删
    realFs.writeFileSync(oddName, 'x')
    const removed = h.App._pruneSimilarBackups(simPath)
    assert.strictEqual(removed, 2, '12 份 + 上限 10 ⇒ 必须删掉最旧 2 份')
    const left = realFs.readdirSync(cacheDir)
      .filter(n => n.startsWith(prefix) && /^[0-9]+$/.test(n.slice(prefix.length)))
      .filter(n => realFs.lstatSync(path.join(cacheDir, n)).isFile())
    assert.strictEqual(left.length, 10, `只允许保留 10 份：${JSON.stringify(left)}`)
    assert.ok(!left.includes(names[0]) && !left.includes(names[1]), `删除的必须是最旧两份：${JSON.stringify(left)}`)
    assert.ok(realFs.statSync(dirName).isDirectory(), '目录不得被删')
    assert.ok(realFs.existsSync(oddName), '非数字时间戳的异名文件不得被删')
  })
})

checkAsync('F3-4 窗口写失败：run.log 落 WARN 且摘要行带 similardrop=N（不再只有 console.warn）', async () => {
  await withRunHarness({
    writeAtomic: (p, text, label) => p.includes('similar-') ? false : realWriteAtomic(p, text, label)
  }, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    h.setItems([makeRunItem('sd-1', '写失败用例标题足够长甲')])
    const { summary } = await runWithWarnings(h.App)
    assert.strictEqual(summary.pushed, 1, '窗口写失败不得影响本轮推送')
    const log = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    assert.ok(/WARN 近似去重窗口写入失败：1 条窗口记录未落盘/.test(log), `run.log 必须落 WARN：${log.slice(-600)}`)
    const summaryLine = log.split('\n').find(l => l.includes('total=1') && l.includes('pushed=1'))
    assert.ok(summaryLine, '必须写摘要行')
    assert.ok(/similardrop=1/.test(summaryLine), `摘要行必须带 similardrop=1：${summaryLine}`)
    assert.ok(!realFs.existsSync(simPath), '写失败时窗口文件不应存在（本用例写入全部失败）')
  })
})

checkAsync('F3-1 两进程并发写窗口 100 次：读取侧不产生 .corrupt-*（replaced 绝不隔离）', async () => {
  const { spawn } = require('child_process')
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const simPath = path.join(cacheDir, `similar-${h.cacheName()}`)
    realFs.writeFileSync(simPath, JSON.stringify([{ t: '并发窗口初始标题甲', at: Date.now(), c: '', p: '', x: '' }]))
    const storagePath = path.join(__dirname, 'xbk_storage.js')
    const script = [
      'const { writeAtomic } = require(process.argv[1])',
      'const file = process.argv[2]',
      'const count = Number(process.argv[3])',
      'const startAt = Number(process.argv[4])',
      'const cell = new Int32Array(new SharedArrayBuffer(4))',
      'const wait = (ms) => { try { Atomics.wait(cell, 0, 0, ms) } catch (e) { /* 忙等兜底 */ } }',
      'wait(Math.max(0, startAt - Date.now()))',
      'for (let i = 0; i < count; i++) {',
      "  if (!writeAtomic(file, JSON.stringify([{ t: '并发窗口标题' + i + '号', at: Date.now(), c: '', p: '', x: '' }]), '并发写用例')) process.exit(2)",
      '  wait(1)',
      '}',
      'process.exit(0)'
    ].join('\n')
    const startAt = Date.now() + 500
    // 两个写进程各写 50 次 = 100 次原子 rename；父进程同时反复读，逼出 replaced/ioError。
    // 硬 deadline 兜底：任一子进程卡死（或父进程轮询等待）时强杀并判红，不让 for(;;) 永久自旋。
    const CHILD_DEADLINE_MS = 15000
    const children = [0, 1].map(() => spawn(process.execPath,
      ['-e', script, storagePath, simPath, '50', String(startAt)], { cwd: __dirname, stdio: 'ignore' }))
    const killChildren = () => {
      for (const c of children) { try { c.kill('SIGKILL') } catch (e) { /* 已退出 */ } }
    }
    // SonarCloud javascript:S9383（R3-4）：`allDone.then(() => { done = true })` 是未 await、无 rejection
    // handler 的浮动 Promise（rejection 会被静默吞掉）。改为子进程退出计数：每个 exit 记 code/signal 并递减
    // pending，归零时 resolve；busy-wait 循环直接看 pending（不再依赖浮动 then 翻标志），
    // `await allDone` 取回与轮询同源的退出结果。
    const exits = new Array(children.length)
    let pending = children.length
    let hardTimer = null
    const allDone = new Promise((resolve, reject) => {
      const settled = new Array(children.length).fill(false)
      const finish = (i, info) => {
        if (settled[i]) return // error/exit 都到过时只计一次
        settled[i] = true
        exits[i] = info
        pending -= 1
        if (pending === 0) resolve(exits)
      }
      children.forEach((c, i) => {
        c.on('error', (err) => {
          // spawn 失败（如 ENOENT）：同样算这个子进程结束，否则 pending 永不归零，
          // 外层 busy-wait 会空转到 15s deadline 并把真实 spawn 错误吞掉。
          finish(i, { code: null, signal: null, error: `${i}: ${err && err.message}` })
        })
        c.on('exit', (code, signal) => {
          finish(i, { code, signal })
        })
      })
      hardTimer = setTimeout(() => {
        killChildren()
        reject(new Error(`并发写子进程 ${CHILD_DEADLINE_MS}ms 内未退出（失败清理：已强杀）`))
      }, CHILD_DEADLINE_MS)
    })
    allDone.catch(() => {}) // 提前抛错时别让 rejected promise 变成 unhandledRejection
    let corruptSeen = 0
    let reads = 0
    try {
      const spinDeadline = Date.now() + CHILD_DEADLINE_MS
      for (;;) {
        const spawnFailure = exits.find(e => e && e.error)
        if (spawnFailure) throw new Error(`并发写子进程启动失败：${spawnFailure.error}`)
        if (pending === 0) break
        if (Date.now() > spinDeadline) throw new Error(`等待并发写子进程退出超时 ${CHILD_DEADLINE_MS}ms`)
        const res = h.App._readSimilarWindow(simPath)
        if (res.corrupt) corruptSeen++
        reads++
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      const codes = await allDone
      const spawnFailure = codes.find(c => c && c.error)
      if (spawnFailure) throw new Error(`并发写子进程启动失败：${spawnFailure.error}`)
      assert.deepStrictEqual(codes.map(c => c.code), [0, 0], `两个写进程必须正常结束：${JSON.stringify(codes)}`)
    } finally {
      if (hardTimer) clearTimeout(hardTimer)
      killChildren()
    }
    assert.ok(reads > 0, '读取侧必须真的读过窗口')
    assert.strictEqual(corruptSeen, 0, '并发替换（replaced/ioError）绝不允许被判成可隔离')
    const backups = realFs.readdirSync(cacheDir).filter(n => n.includes('.corrupt-'))
    assert.deepStrictEqual(backups, [], `并发写不得产生 .corrupt-*：${JSON.stringify(backups)}`)
    const finalList = JSON.parse(realFs.readFileSync(simPath, 'utf8'))
    assert.ok(Array.isArray(finalList) && finalList.length === 1, `窗口内容必须始终是合法数组：${JSON.stringify(finalList)}`)
  })
})

// ===== v3.410：近似去重拦截明细（<cacheDir>/similar-blocked.ndjson）=====
// 背景：近似去重此前只把「这轮拦了几条」写进 run.log（similar=N），没记「拦的是哪两条」，
// 70 条拦截无法逐条复核是否误拦。这里锁三件事：① 一轮拦 1 条 ⇒ 1 行且含两条标题；
// ② 下一轮继续追加（不覆盖）；③ 文件 ≥2 MiB 先轮转成 .1 再新建（保留 2 份）。
// 同时锁「只加日志」：判定与推送结果必须与不带明细时完全一致。
checkAsync('L1-1 拦截明细：一轮拦 1 条 ⇒ similar-blocked.ndjson 恰好 1 行、含两条标题、摘要行带 similarlogged=1', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const blockedPath = path.join(cacheDir, 'similar-blocked.ndjson')
    const pushedTitle = '大家各个平台都看看 如果出现负数就跑吧'
    const blockedTitle = '大家各个平台看看 负数就跑'
    h.setItems([makeRunItem('sb-1', pushedTitle), makeRunItem('sb-2', blockedTitle)])
    const { summary } = await runWithWarnings(h.App)
    assert.deepStrictEqual({ pushed: summary.pushed, dedup: summary.dedup }, { pushed: 1, dedup: 0 },
      `前置：一条推送、一条被近似去重拦下：${JSON.stringify(summary)}`)
    const text = realFs.readFileSync(blockedPath, 'utf8')
    const lines = text.split('\n').filter(Boolean)
    assert.strictEqual(lines.length, 1, `一轮拦 1 条只允许 1 行：${text}`)
    assert.ok(lines[0].includes('如果出现负数就跑吧'), `明细必须含被拦下的原标题：${lines[0]}`)
    assert.ok(lines[0].includes('负数就跑'), `明细必须含被匹配的窗口标题：${lines[0]}`)
    const rec = JSON.parse(lines[0])
    // 显式码元序比较器（Sonar S2871）；刻意不用 localeCompare，避免排序随宿主 locale 变化
    assert.deepStrictEqual(Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), ['at', 'matched', 'mprice', 'price', 'title'],
      `明细字段必须恰好是 at/title/matched/price/mprice（不得夹带正文/HTML/URL）：${lines[0]}`)
    assert.match(rec.at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, `at 必须与 run.log 时间戳同格式：${rec.at}`)
    assert.strictEqual(rec.title, blockedTitle, 'title 必须是原标题')
    assert.strictEqual(rec.matched, Similar.normalizeTitle(pushedTitle), 'matched 必须是窗口里存的归一化标题')
    assert.strictEqual(rec.price, null, '原标题没写价格 ⇒ price 为 null（不是空串）')
    assert.strictEqual(rec.mprice, null, '匹配条没写价格 ⇒ mprice 为 null（不是空串）')
    assert.strictEqual(realFs.statSync(blockedPath).mode & 0o777, 0o600, '明细文件必须是 0600（与缓存文件同口径）')
    const log = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    const summaryLine = log.split('\n').find(l => l.includes('total=2') && l.includes('pushed=1'))
    assert.ok(summaryLine, `必须写摘要行：${log.slice(-400)}`)
    assert.ok(/ similar=1/.test(summaryLine), `摘要行原有 similar=1 不得丢：${summaryLine}`)
    assert.ok(/ similarlogged=1/.test(summaryLine), `写入 1 条明细后摘要行必须带 similarlogged=1：${summaryLine}`)
  })
})

checkAsync('L1-2 拦截明细：下一轮继续追加而非覆盖；无命中的轮次不追加 similarlogged（旧格式兼容）', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const blockedPath = path.join(cacheDir, 'similar-blocked.ndjson')
    h.setItems([makeRunItem('sb-3', '大家各个平台都看看 如果出现负数就跑吧'), makeRunItem('sb-4', '大家各个平台看看 负数就跑')])
    await runWithWarnings(h.App)
    assert.strictEqual(realFs.readFileSync(blockedPath, 'utf8').split('\n').filter(Boolean).length, 1, '前置：第一轮 1 行')
    // 第二轮：完全不同的一对近似标题，必须追加成第 2 行（覆盖会丢掉上一轮的证据）
    h.setItems([makeRunItem('sb-5', '维达抽纸24包 59.9元 包邮'), makeRunItem('sb-6', '维达抽纸24包 59.9元 包邮 秒杀')])
    const r2 = await runWithWarnings(h.App)
    assert.strictEqual(r2.summary.pushed, 1, `前置：第二轮仍只推 1 条：${JSON.stringify(r2.summary)}`)
    const lines = realFs.readFileSync(blockedPath, 'utf8').split('\n').filter(Boolean)
    assert.strictEqual(lines.length, 2, `第二轮必须追加（不得覆盖第一轮）：${lines.join(' | ')}`)
    assert.ok(lines[0].includes('如果出现负数就跑吧'), '第一轮那行必须原样保留')
    assert.ok(lines[1].includes('维达抽纸24包'), '第二轮必须写入自己的那条')
    const second = JSON.parse(lines[1])
    assert.strictEqual(second.price, '59.9', '原标题价格签名必须落进 price')
    assert.strictEqual(second.mprice, '59.9', '匹配条价格签名必须落进 mprice')
    // 第三轮：与窗口完全不相似 ⇒ 本轮没有拦截明细，摘要行不得出现 similarlogged（保持旧格式）
    h.setItems([makeRunItem('sb-7', '伊利高钙奶粉礼盒装30元一罐 61元两罐')])
    await runWithWarnings(h.App)
    assert.strictEqual(realFs.readFileSync(blockedPath, 'utf8').split('\n').filter(Boolean).length, 2, '无命中轮次不得写明细')
    const log = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    const noHitLine = log.split('\n').find(l => l.includes('total=1') && l.includes('pushed=1'))
    assert.ok(noHitLine, `必须写第三轮摘要行：${log.slice(-400)}`)
    assert.ok(!/similarlogged=/.test(noHitLine), `0 条明细时不得追加 similarlogged（旧格式兼容）：${noHitLine}`)
  })
})

checkAsync('L1-3 拦截明细轮转：文件 ≥2 MiB ⇒ 先 rename 成 .1 再新建（磁盘恒为现行 + .1 两份）', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    const blockedPath = path.join(cacheDir, 'similar-blocked.ndjson')
    const limit = 2 * 1024 * 1024
    const filler = 'x'.repeat(limit + 4096) // 略超 2 MiB：边界必须按「>= 上限即轮转」判
    realFs.writeFileSync(blockedPath, filler)
    h.setItems([makeRunItem('sb-8', '洁婷卫生巾拍6件赠4件总到手10包 19.9元'), makeRunItem('sb-9', '洁婷卫生巾拍6件赠4件总到手10包 19.9元 速抢')])
    const { summary } = await runWithWarnings(h.App)
    assert.strictEqual(summary.pushed, 1, `前置：轮转不影响推送结果：${JSON.stringify(summary)}`)
    assert.strictEqual(realFs.readFileSync(`${blockedPath}.1`, 'utf8'), filler, '轮转必须把旧文件整体搬到 .1（内容不变）')
    const lines = realFs.readFileSync(blockedPath, 'utf8').split('\n').filter(Boolean)
    assert.strictEqual(lines.length, 1, `轮转后新文件只允许有本轮那 1 行：${lines.join(' | ')}`)
    assert.strictEqual(JSON.parse(lines[0]).title, '洁婷卫生巾拍6件赠4件总到手10包 19.9元 速抢', '新文件必须是本轮的明细')
    // 再超限一次：旧的 .1 被覆盖（不产生 .2），仍是两份
    realFs.writeFileSync(blockedPath, 'y'.repeat(limit + 1))
    h.setItems([makeRunItem('sb-10', '伊利高钙奶粉礼盒装30元一罐 61元两罐'), makeRunItem('sb-11', '伊利高钙奶粉礼盒装30元一罐 61元两罐 速抢')])
    await runWithWarnings(h.App)
    assert.ok(realFs.readFileSync(`${blockedPath}.1`, 'utf8').startsWith('y'), '第二次轮转必须覆盖旧 .1（保留策略 2 份 × 2 MiB）')
    assert.deepStrictEqual(realFs.readdirSync(cacheDir).filter(n => n.startsWith('similar-blocked.ndjson.')).sort(), ['similar-blocked.ndjson.1'],
      '只允许存在一份 .1（不得产生 .2/.3）')
  })
})

// ===== L1 must_fix：明细日志求值 cacheDir 失败不得把整轮变成运行异常 =====
// 背景：this._cacheDir() 走 MessageStore.cacheDir getter（existsSync 逐级回溯 + lstat + realpathSync），
// 缓存目录被换成项目根外符号链接、或四层候选目录全不可用时**直接 throw**。方法体若把这次求值留在
// try 之外，异常会冒泡到 run() 顶层 catch：写 ERROR 行 + 发「运行异常」告警 + rethrow（退出码非 0），
// 而这一轮推送其实已经全部成功——与「写失败只 console.warn」的契约相反（同 _writeRunLog 的口径）。
// 本用例把 _cacheDir 换成抛错实现后跑完整一轮，断言：① 只 console.warn 且带「不影响本轮推送」；
// ② run() 正常返回、pushed 不变；③ 摘要行不带 similarlogged（失败返回 0，旧格式兼容）；④ run.log 无 ERROR 行。
checkAsync('L1-4 拦截明细：cacheDir 求值抛错 ⇒ 只 warn、run() 正常返回、摘要行不带 similarlogged 且无 ERROR', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    h.setItems([makeRunItem('sb-12', '大家各个平台都看看 如果出现负数就跑吧'), makeRunItem('sb-13', '大家各个平台看看 负数就跑')])
    const origWrite = h.App._writeSimilarBlockedLog
    let cacheDirCalls = 0
    // 只在明细落盘这一次调用里把 _cacheDir 换成抛错实现（run() 其它位置仍要用真实目录），
    // 直接复刻真实 getter 在「目录被换成根外符号链接」时的行为：当次访问即 throw。
    h.App._writeSimilarBlockedLog = function (records) {
      const origCacheDir = this._cacheDir
      this._cacheDir = () => {
        cacheDirCalls += 1
        throw new Error('缓存目录安全检查失败：目录已被替换为符号链接')
      }
      try { return origWrite.call(this, records) } finally { this._cacheDir = origCacheDir }
    }
    const { summary, warns } = await runWithWarnings(h.App)
    assert.strictEqual(cacheDirCalls, 1, '前置：明细落盘必须真的求值过一次 _cacheDir（否则没打到故障点）')
    assert.deepStrictEqual({ pushed: summary.pushed, failed: summary.failed }, { pushed: 1, failed: 0 },
      `明细落盘失败不得改变推送结果与退出码：${JSON.stringify(summary)}`)
    assert.ok(warns.some(l => l.includes('近似去重拦截明细写入失败') && l.includes('不影响本轮推送') && l.includes('缓存目录不可用')),
      `必须只 console.warn 一条「不影响本轮推送」：${JSON.stringify(warns)}`)
    assert.ok(!realFs.existsSync(path.join(cacheDir, 'similar-blocked.ndjson')), '目录求值失败时不得留下明细文件')
    const log = realFs.readFileSync(path.join(cacheDir, 'run.log'), 'utf8')
    const summaryLine = log.split('\n').find(l => l.includes('total=2') && l.includes('pushed=1'))
    assert.ok(summaryLine, `run() 必须正常走完并写摘要行（异常冒泡会 rethrow、这里连摘要都没有）：${log.slice(-400)}`)
    assert.ok(/ similar=1/.test(summaryLine), `拦截计数 similar=1 不得丢：${summaryLine}`)
    assert.ok(!/similarlogged=/.test(summaryLine), `明细写失败（返回 0）时不得追加 similarlogged：${summaryLine}`)
    assert.ok(!log.split('\n').some(l => l.includes(' ERROR ')), `明细写失败不得在 run.log 落 ERROR 行：${log.slice(-400)}`)
  })
})

// ============================================================================
// R1：run 级跨进程单飞锁（_acquireRunLock / _releaseRunLock / App.run 早退）
// ----------------------------------------------------------------------------
// 验收判据（specs/R1.md）：活着的持有者**即使锁很旧也不抢**；死进程留下的锁可接管；内容不可
// 判定时 fail-closed 拒绝；释放只认 token；真实文件系统错误必须抛，不得伪装成 busy。
// 全程用**真实 fs + 临时目录**：锁的全部价值就是跨进程真实互斥，桩 fs 证明不了任何事。
// ============================================================================
const lockFs = require('fs')

function makeLockApp (dir, over = {}) {
  return createApp({
    Config: {},
    Utils: {},
    MessageStore: { get cacheDir () { return dir } },
    fs: over.fs || lockFs,
    path,
    crypto
  })
}

const lockPathOf = (dir) => path.join(dir, 'run.lock')
const readLockFrame = (dir) => JSON.parse(lockFs.readFileSync(lockPathOf(dir), 'utf8'))
/** 找一个**本机确定不存在**的 PID（R1-r3 #5）。
 *  旧写法硬编码 4194300 并假设「它一定没被用」——pid_max 调大过的机器/容器里它可能正好是活进程，
 *  `process.kill(pid, 0)` 成功 ⇒ 「死进程留下的锁可接管」用例随机假红（且红得没法复现）。
 *  这里不猜：读 pid_max 定上界，扫 /proc 收集在册 pid，自上而下取第一个既不在册、`kill(pid,0)` 又
 *  确实返回 ESRCH 的值——两条独立证据都指向「不存在」才用它。极端情况下（/proc 不可用且 kill 行为
 *  异常）直接抛错而不是退化成一个可疑的硬编码值。 */
const findDeadPid = () => {
  let upper = 4194304 // Linux 默认 pid_max；读不到就按它当上界（kill 复核仍然生效）
  try {
    const raw = Number(lockFs.readFileSync('/proc/sys/kernel/pid_max', 'utf8').trim())
    if (Number.isSafeInteger(raw) && raw > 2) upper = raw
  } catch (e) { /* 非 Linux / 无 /proc：用默认上界 */ }
  const live = new Set()
  try {
    for (const name of lockFs.readdirSync('/proc')) {
      if (/^[0-9]+$/.test(name)) live.add(Number(name))
    }
  } catch (e) { /* 无 /proc：只靠 kill(pid,0) 复核 */ }
  for (let pid = upper - 1; pid > 1; pid--) {
    if (live.has(pid)) continue
    try {
      process.kill(pid, 0)
    } catch (e) {
      if (e && e.code === 'ESRCH') return pid
      continue // EPERM 等 = 进程其实存在（无权限），换下一个
    }
  }
  throw new Error('找不到确定不存在的 PID：/proc 与 kill(pid,0) 未给出一致结论')
}
const RUN_LOCK_DEAD_PID = findDeadPid()

check('R1 锁：空目录首次获取成功（0o600 + pid/startedAt/token），且不残留临时文件', () => {
  const dir = mkTmpFixture('runlock-new-')
  const app = makeLockApp(dir)
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, `空缓存目录必须能拿到锁：${JSON.stringify(got)}`)
  const st = lockFs.statSync(lockPathOf(dir))
  assert.strictEqual(st.mode & 0o777, 0o600, '锁文件权限必须是 0o600（同组/其他用户不该读得到）')
  const frame = readLockFrame(dir)
  assert.strictEqual(frame.pid, process.pid, '锁帧必须记持有者 pid')
  assert.ok(Number.isSafeInteger(frame.startedAt) && frame.startedAt > 0, `锁帧必须记合法 startedAt：${JSON.stringify(frame)}`)
  assert.strictEqual(frame.token, got.token, '锁帧里的 token 必须是本次获取返回的那个')
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '不得残留 .tmp/哨兵')
})

check('R1 锁：同进程第二次获取（另一个 token）⇒ busy，holder 带回 pid/startedAt', () => {
  const dir = mkTmpFixture('runlock-second-')
  const app = makeLockApp(dir)
  const first = app._acquireRunLock()
  assert.strictEqual(first.ok, true, '前置：第一次必须成功')
  const second = app._acquireRunLock()
  assert.strictEqual(second.ok, false, `第二次必须 busy：${JSON.stringify(second)}`)
  assert.strictEqual(second.busy, true, 'busy 标志必须置位（入口据此打提示而不是当失败）')
  const frame = readLockFrame(dir)
  assert.deepStrictEqual(second.holder, { pid: process.pid, startedAt: frame.startedAt },
    `holder 必须与盘上的锁帧一致：${JSON.stringify(second.holder)}`)
  assert.strictEqual(readLockFrame(dir).token, first.token, 'busy 时不得改写别人（上一把）的锁')
})

check('R1 锁：释放后可在同一进程再次获取；重复释放返回 missing（已是无锁态）', () => {
  const dir = mkTmpFixture('runlock-release-')
  const app = makeLockApp(dir)
  const first = app._acquireRunLock()
  assert.deepStrictEqual(app._releaseRunLock(first.token), { state: 'released' }, '释放自己的锁必须成功')
  assert.ok(!lockFs.existsSync(lockPathOf(dir)), '释放后不得残留 run.lock')
  assert.deepStrictEqual(app._releaseRunLock(first.token), { state: 'missing' },
    '锁已不在时重复释放必须是 missing（R1-r4 #2：只有 failed 才代表「锁没删掉」，missing 不该让常驻停机）')
  const again = app._acquireRunLock()
  assert.strictEqual(again.ok, true, `释放后必须能再次获取：${JSON.stringify(again)}`)
  assert.notStrictEqual(again.token, first.token, '每次获取必须是新 token（否则归属判定形同虚设）')
})

// A 组（v3.437）：「内容不可判定」不再是 busy——它必须响亮失败（permanent），
// 否则入口打印「已有运行在跑（pid=未知）」并 exit 0，常驻把它当正常轮 ⇒ 永久静默零推送。
// 下面两个助手让用例既能断言告警原文（⚠️ / 路径 / 删除），又不把老用例的告警刷进套件输出。
function captureLockWarn (fn) {
  const realWarn = console.warn
  const warns = []
  console.warn = (...args) => { warns.push(args.map(String).join(' ')) }
  try {
    return { value: fn(), warns }
  } catch (error) {
    return { error, warns }
  } finally {
    console.warn = realWarn
  }
}
async function captureLockWarnAsync (fn) {
  const realWarn = console.warn
  const warns = []
  console.warn = (...args) => { warns.push(args.map(String).join(' ')) }
  try {
    return { value: await fn(), warns }
  } catch (error) {
    return { error, warns }
  } finally {
    console.warn = realWarn
  }
}
const lockPathReal = (dir) => path.join(lockFs.realpathSync(dir), 'run.lock')
const procStartOf = (pid) => {
  const stat = lockFs.readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)
  return fields[19]
}

check('R1 锁：内容损坏 / startedAt 非法 ⇒ 抛 RUN_LOCK_UNREADABLE（不可判定 ≠ 另一轮在跑）且不改写', () => {
  const dir = mkTmpFixture('runlock-corrupt-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  const broken = [
    'not-json',
    '',
    JSON.stringify({ pid: process.pid, startedAt: 0, token: 't' }),
    JSON.stringify({ pid: process.pid, startedAt: 'yesterday', token: 't' }),
    JSON.stringify({ pid: -1, startedAt: Date.now(), token: 't' }),
    JSON.stringify({ pid: process.pid, startedAt: Date.now() })
  ]
  for (const raw of broken) {
    lockFs.writeFileSync(p, raw, { mode: 0o600 })
    const { error: thrown } = captureLockWarn(() => app._acquireRunLock())
    assert.ok(thrown, `无法判定持有者的锁必须响亮失败（旧实现返回 busy ⇒ 入口 exit 0、永久零推送）：${JSON.stringify(raw)}`)
    assert.strictEqual(thrown.failureReason, 'RUN_LOCK_UNREADABLE', `必须标 RUN_LOCK_UNREADABLE：${JSON.stringify(raw)}`)
    assert.strictEqual(thrown.failureKind, 'permanent', '常驻入口按 permanent 停机（退避重试救不回来）')
    assert.strictEqual(thrown.lockUnreadable, true, 'lockUnreadable 必须为 true（程序化判据）')
    assert.strictEqual(thrown.busy, undefined, `不得再把「不可判定」说成 busy：${JSON.stringify(thrown)}`)
    assert.strictEqual(lockFs.readFileSync(p, 'utf8'), raw, '损坏锁内容不得被接管改写')
  }
})

check('R1 锁：持有进程已死 ⇒ 可接管，锁帧换成自己的', () => {
  const dir = mkTmpFixture('runlock-dead-')
  const app = makeLockApp(dir)
  lockFs.writeFileSync(lockPathOf(dir), JSON.stringify({
    pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 3600 * 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead`
  }), { mode: 0o600 })
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, `死进程的锁必须能接管（否则崩一次就永久停摆）：${JSON.stringify(got)}`)
  const frame = readLockFrame(dir)
  assert.strictEqual(frame.pid, process.pid, '接管后锁帧必须是本进程')
  assert.strictEqual(frame.token, got.token, '接管后锁帧必须带本次 token')
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '接管不得残留回收名/哨兵')
})

check('R1 锁：持有进程活着 ⇒ 即使 startedAt 非常旧也不接管', () => {
  const dir = mkTmpFixture('runlock-old-live-')
  const app = makeLockApp(dir)
  const old = { pid: process.pid, startedAt: 1, token: `${process.pid}:0:old` }
  lockFs.writeFileSync(lockPathOf(dir), JSON.stringify(old), { mode: 0o600 })
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, false, `活着的持有者必须被尊重：${JSON.stringify(got)}`)
  assert.strictEqual(got.busy, true, '必须 busy')
  assert.deepStrictEqual(got.holder, { pid: process.pid, startedAt: 1 }, 'holder 必须原样带回锁帧信息')
  assert.deepStrictEqual(readLockFrame(dir), old, '活锁内容一个字都不能改（改了就是双跑）')
})

// A5/F2（评审二轮 M1.3 未闭环）：`kill(pid,0)` 的 errno 判定必须有**可证伪**覆盖。
// 旧判定 `alive = e.code === 'EPERM'` 只认 EPERM：`EINVAL` / `ERR_INVALID_ARG_TYPE` 等一律被当成
// 「已死」⇒ 一帧畸形 pid 就能抢走活锁（fail-open）。三条用例分别钉 EPERM（判活）、EINVAL（判活）、
// ESRCH（判死可接管）；把 alive 回退成 `e.code === 'EPERM'` 时**只有 EINVAL 那条会红**——EPERM 在旧
// 判定下同样是 busy，单靠它锁不住行为，这也是必须补这条的原因。
// 桩只拦 KILL_PROBE_PID 这一个 pid，其余 kill 原样转发；每条用例 finally 里还原。
const killProbePidMax = (() => {
  try { return lockFs.readFileSync('/proc/sys/kernel/pid_max', 'utf8') } catch (e) { return null }
})()
// 取「合法 pid 的最大值」（上界是排他上界）而不是写死 4000001：容器/pid namespace 里 pid_max 可能只有
// 32768，写死的值会先被 parseRunLockFrame 判成帧非法，用例就测不到 errno 判定这条路径。
const KILL_PROBE_PID = runLockPidLimit(killProbePidMax) - 1
const withKillError = (pid, code, fn) => {
  const origKill = process.kill
  process.kill = function (target, sig) {
    if (Number(target) === Number(pid)) {
      const e = new Error(`kill probe ${code}`)
      e.code = code
      throw e
    }
    return origKill.call(process, target, sig)
  }
  try { return fn() } finally { process.kill = origKill }
}
/** 非 ESRCH 的 errno ⇒ 判活：`_acquireRunLock` busy、`run()` skipped、锁内容原样、无接管哨兵。 */
async function assertKillErrnoKeepsLockAlive (code) {
  const dir = mkTmpFixture(`runlock-kill-${code.toLowerCase()}-`)
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  const holder = { pid: KILL_PROBE_PID, startedAt: Date.now() - 3600 * 1000, token: `${KILL_PROBE_PID}:0:live` }
  const raw = JSON.stringify(holder)
  lockFs.writeFileSync(p, raw, { mode: 0o600 })
  let got = null
  let runPromise = null
  withKillError(KILL_PROBE_PID, code, () => {
    got = app._acquireRunLock()
    // async 函数体在首个 await 之前是同步执行的，`run()` 的取锁调用就发生在这里 ⇒ 用的是桩。
    runPromise = app.run()
    return null
  })
  const summary = await runPromise
  assert.strictEqual(got.ok, false,
    `kill 抛 ${code} 既证明不了活着也证明不了死了 ⇒ 必须按存活处理、不得接管：${JSON.stringify(got)}`)
  assert.strictEqual(got.busy, true, `${code} 必须收口 busy（入口据此打「已有运行在跑」并 exit 0）`)
  assert.deepStrictEqual(got.holder, { pid: KILL_PROBE_PID, startedAt: holder.startedAt },
    `${code} 判活时必须原样带回持锁者：${JSON.stringify(got.holder)}`)
  assert.strictEqual(summary.skipped, true, `kill 抛 ${code} 时本轮必须 skipped：${JSON.stringify(summary)}`)
  assert.strictEqual(summary.reason, 'RUN_BUSY', `skipped 原因必须仍是 RUN_BUSY：${JSON.stringify(summary)}`)
  assert.deepStrictEqual(summary.holder, { pid: KILL_PROBE_PID, startedAt: holder.startedAt },
    `${code} 时 skipped 摘要必须带回 holder：${JSON.stringify(summary.holder)}`)
  assert.strictEqual(lockFs.readFileSync(p, 'utf8'), raw, `kill 抛 ${code} 判活时锁内容一个字都不能改`)
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'],
    `kill 抛 ${code} 判活时不得建 run.lock.takeover 哨兵（建了就是已经开始接管）：${JSON.stringify(lockFs.readdirSync(dir))}`)
}

checkAsync('A5/F2：kill(pid,0) 抛 EPERM ⇒ 判活（busy/skipped）、锁内容原样、不建接管哨兵', async () => {
  await assertKillErrnoKeepsLockAlive('EPERM')
})

checkAsync('A5/F2：kill(pid,0) 抛 EINVAL（非 EPERM/ESRCH）⇒ 同样判活不接管（回退成 `=== EPERM` 本条必红）', async () => {
  await assertKillErrnoKeepsLockAlive('EINVAL')
})

check('A5/F2：kill(pid,0) 抛 ESRCH ⇒ 判死可接管（正例：证明上面两条的「判活」不是一律不接管）', () => {
  const dir = mkTmpFixture('runlock-kill-esrch-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  lockFs.writeFileSync(p, JSON.stringify({
    pid: KILL_PROBE_PID, startedAt: Date.now() - 3600 * 1000, token: `${KILL_PROBE_PID}:0:dead`
  }), { mode: 0o600 })
  const got = withKillError(KILL_PROBE_PID, 'ESRCH', () => app._acquireRunLock())
  assert.strictEqual(got.ok, true, `ESRCH = 持有者已退出 ⇒ 必须能接管：${JSON.stringify(got)}`)
  const frame = readLockFrame(dir)
  assert.strictEqual(frame.pid, process.pid, '接管后锁帧必须换成本进程')
  assert.strictEqual(frame.token, got.token, '接管后锁帧必须带本次 token')
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '接管不得残留哨兵/回收名')
})

check('R1 锁：PID 复用（pid 活着但帧里的启动时钟不符）⇒ 判定为死主并可接管', () => {
  const dir = mkTmpFixture('runlock-pidreuse-')
  const app = makeLockApp(dir)
  // 本进程 pid + 一个不可能等于本进程 starttime 的独立时钟段：模拟「同 pid 的上一个 incarnation」。
  lockFs.writeFileSync(lockPathOf(dir), JSON.stringify({
    pid: process.pid, startedAt: Date.now() - 60 * 1000, token: `${process.pid}:999999999:reused`, startTicks: '999999999'
  }), { mode: 0o600 })
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, `PID 复用留下的锁必须能接管：${JSON.stringify(got)}`)
  assert.strictEqual(readLockFrame(dir).token, got.token, '接管后锁帧必须是本次 token')
})

check('R1 锁：token 里的 starttime 段不参与死活判定（构造/损坏的 token 抢不走活锁）', () => {
  const dir = mkTmpFixture('runlock-token-noforce-')
  const app = makeLockApp(dir)
  // 旧实现会解析 token 第二段判 PID 复用，于是这帧「活着 + token 写着不存在的时钟」会被判死主接管
  // ——一帧手写内容就能抢走活锁（fail-open）。现在死活只看 pid + 帧里独立的 startTicks。
  const liveButBogusToken = {
    pid: process.pid,
    startedAt: Date.now(),
    token: `${process.pid}:999999999:forged`
  }
  lockFs.writeFileSync(lockPathOf(dir), JSON.stringify(liveButBogusToken), { mode: 0o600 })
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, false, `token 里的时钟段不得成为接管活锁的证据：${JSON.stringify(got)}`)
  assert.strictEqual(got.busy, true, '必须 busy')
  assert.deepStrictEqual(readLockFrame(dir), liveButBogusToken, '活锁内容一个字都不能改')
})

check('R1 锁：锁帧字段严格校验——Number() 能强转的脏值一律抛 RUN_LOCK_UNREADABLE（pid:true 不得被当成 PID 1）', () => {
  const dir = mkTmpFixture('runlock-strict-frame-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  const now = Date.now()
  const dirty = [
    // pid:true → Number(true)=1（旧实现会把锁帧指认成 PID 1）
    JSON.stringify({ pid: true, startedAt: now, token: 't' }),
    JSON.stringify({ pid: '1', startedAt: now, token: 't' }),
    JSON.stringify({ pid: 1.5, startedAt: now, token: 't' }),
    JSON.stringify({ pid: 0, startedAt: now, token: 't' }),
    JSON.stringify({ pid: process.pid, startedAt: String(now), token: 't' }),
    JSON.stringify({ pid: process.pid, startedAt: -1, token: 't' }),
    JSON.stringify({ pid: process.pid, startedAt: now, token: '' }),
    JSON.stringify({ pid: process.pid, startedAt: now, token: 12345 }),
    JSON.stringify({ pid: process.pid, startedAt: now, token: '   ' }),
    JSON.stringify([1, 2, 3]),
    'null',
    '42'
  ]
  for (const raw of dirty) {
    lockFs.writeFileSync(p, raw, { mode: 0o600 })
    const { error: thrown } = captureLockWarn(() => app._acquireRunLock())
    assert.ok(thrown, `脏锁帧必须响亮失败（不得接管）：${raw}`)
    assert.strictEqual(thrown.failureReason, 'RUN_LOCK_UNREADABLE', `必须是「不可判定」而不是 busy：${raw}`)
    assert.strictEqual(thrown.lockIssue, 'frame_invalid', `归因必须是 frame_invalid：${raw}`)
    assert.strictEqual(lockFs.readFileSync(p, 'utf8'), raw, `脏锁帧不得被改写：${raw}`)
  }
})

check('R1 锁：锁路径是 FIFO 时不得阻塞（15s 硬杀内、取锁/释放各 10s 内返回；O_NONBLOCK + fstat 判非普通文件 ⇒ 抛 RUN_LOCK_UNREADABLE）', () => {
  const mkfifo = ['/usr/bin/mkfifo', '/bin/mkfifo'].find(p => lockFs.existsSync(p))
  if (!mkfifo) return skip('R1 锁：FIFO 实测', '本机没有 mkfifo')
  const dir = mkTmpFixture('runlock-fifo-')
  const p = lockPathOf(dir)
  const res = require('child_process').spawnSync(mkfifo, [p], { timeout: 5000 })
  assert.strictEqual(res.status, 0, `mkfifo 失败：${String(res.stderr)}`)
  // 必须在**子进程**里跑：旧实现（裸 O_RDONLY）会一直等写端，在进程内跑会把整套件挂死而不是判红。
  // 子进程 15s 不返回 = 回归（旧实现裸 O_RDONLY 永久阻塞，被 15s 强杀 ⇒ status 非 0）。
  // v3.437：FIFO 属「不是普通文件」⇒ 不可判定 ⇒ 取锁抛 RUN_LOCK_UNREADABLE（不再是 busy），
  // 故探针要把错误形态一起带回来。
  const probe = [
    'const fs = require("node:fs")',
    `const { createApp } = require(${JSON.stringify(path.join(__dirname, 'xbk_app.js'))})`,
    'const path = require("node:path")',
    'const dir = process.argv[1]',
    'const app = createApp({ Config: {}, Utils: {}, MessageStore: { get cacheDir () { return dir } }, fs, path, crypto: require("node:crypto") })',
    'const t0 = Date.now()',
    'let got = null',
    'let err = null',
    'try { got = app._acquireRunLock() } catch (e) { err = { failureReason: e.failureReason, lockIssue: e.lockIssue, lockUnreadable: e.lockUnreadable, message: e.message } }',
    'const acquireMs = Date.now() - t0',
    'const t1 = Date.now()',
    'const rel = app._releaseRunLock("whatever")',
    'process.stdout.write(JSON.stringify({ got, err, acquireMs, rel, releaseMs: Date.now() - t1 }) + "\\n")'
  ].join('\n')
  const run = require('child_process').spawnSync(process.execPath, ['-e', probe, dir], { timeout: FIFO_TIMEOUT_MS, encoding: 'utf8' })
  assert.strictEqual(run.status, 0,
    `FIFO 锁不得阻塞取锁/释放：旧实现会永久等写端（${FIFO_TIMEOUT_MS / 1000}s 强杀）。实际 status=${run.status} signal=${run.signal} stderr=${String(run.stderr)}`)
  const out = JSON.parse(String(run.stdout).trim())
  assert.ok(out.acquireMs < FIFO_RETURN_MAX_MS, `FIFO 锁的取锁必须在 10 秒内返回（实测 ${out.acquireMs}ms）`)
  assert.ok(out.err, `FIFO 不可判定持有者，必须响亮失败：${JSON.stringify(out)}`)
  assert.strictEqual(out.err.failureReason, 'RUN_LOCK_UNREADABLE', '必须是「不可判定」这一条（不是 busy）')
  assert.strictEqual(out.err.lockIssue, 'not_regular_file', `归因必须是 not_regular_file：${JSON.stringify(out.err)}`)
  assert.strictEqual(out.err.lockUnreadable, true, 'lockUnreadable 必须为 true')
  assert.strictEqual(out.rel.state, 'foreign', 'FIFO 不是本进程写的那一帧：释放必须返回 foreign（不删、不停机）')
  assert.ok(out.releaseMs < FIFO_RETURN_MAX_MS, `FIFO 锁的释放必须在 10 秒内返回（实测 ${out.releaseMs}ms）`)
  assert.ok(lockFs.existsSync(p), 'FIFO 不得被删除（非普通文件只拒绝、不清理）')
})

check('R1 锁：缓存目录经符号链接别名访问时，锁路径按 realpath 规范化（同一物理目录只有一把锁）', () => {
  const root = mkTmpFixture('runlock-alias-')
  const real = path.join(root, 'real')
  const alias = path.join(root, 'alias')
  lockFs.mkdirSync(real, { recursive: true, mode: 0o700 })
  lockFs.symlinkSync(real, alias, 'dir')
  const viaAlias = makeLockApp(alias)
  const viaReal = makeLockApp(real)
  const links = []
  const realLink = lockFs.linkSync
  lockFs.linkSync = (src, dest) => { links.push(String(dest)); return realLink.call(lockFs, src, dest) }
  try {
    const first = viaAlias._acquireRunLock()
    assert.strictEqual(first.ok, true, `别名路径必须能拿到锁：${JSON.stringify(first)}`)
  } finally {
    lockFs.linkSync = realLink
  }
  // 锁文件必须建在 realpath 之后的目录里（dest 字符串里不能还带别名段）——否则「同一目录两种拼写」
  // 会各建一把锁，互斥静默失效。
  assert.ok(links.length > 0, '前置：必须真的走了 link 建锁')
  for (const dest of links) {
    assert.ok(!dest.includes(`${path.sep}alias${path.sep}`), `锁路径必须已规范化（不得含别名段）：${dest}`)
    assert.ok(dest.startsWith(real + path.sep), `锁路径必须落在 realpath 目录下：${dest}（real=${real}）`)
  }
  const second = viaReal._acquireRunLock()
  assert.strictEqual(second.ok, false, `同一物理目录换个拼写必须仍是 busy：${JSON.stringify(second)}`)
  assert.strictEqual(second.busy, true, '必须 busy')
  assert.deepStrictEqual(lockFs.readdirSync(real), ['run.lock'], '同一物理目录只能有一把 run.lock')
})

check('R1 锁：释放前复核 inode——路径在读完到 unlink 之间被换成别人的锁时不得盲删（TOCTOU）', () => {
  const dir = mkTmpFixture('runlock-toctou-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, '前置：必须拿到锁')
  const realLstat = lockFs.lstatSync
  let patched = 0
  lockFs.lstatSync = function (target, ...rest) {
    const st = realLstat.call(lockFs, target, ...rest)
    if (String(target) === p && patched === 0) {
      patched += 1
      // 模拟：归属校验通过后、unlink 之前，这个名字已被换成另一个 inode（别人刚建好的活锁）。
      return { dev: st.dev, ino: st.ino + 1, isSymbolicLink: () => false }
    }
    return st
  }
  let released
  try {
    released = app._releaseRunLock(got.token)
  } finally {
    lockFs.lstatSync = realLstat
  }
  assert.strictEqual(released.state, 'foreign', 'inode 不一致时必须返回 foreign（调用方据此告警，且不算释放失败）')
  assert.ok(lockFs.existsSync(p), '别人的锁必须留在盘上（不得盲删）')
  assert.strictEqual(patched, 1, '前置：释放路径必须做过 inode 复核（没查就等于盲删）')
  // 复核恢复正常后仍能正常释放自己那把（证明不是「永远拒绝释放」）。
  assert.deepStrictEqual(app._releaseRunLock(got.token), { state: 'released' }, 'inode 一致时必须能正常释放')
  assert.ok(!lockFs.existsSync(p), '释放后不得残留 run.lock')
})

check('R1 锁：接管只走 O_EXCL——复判到 missing 后被别人抢先建好活锁时按 busy 收口，绝不 rename 覆盖', () => {
  const dir = mkTmpFixture('runlock-takeover-race-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  // 先放一把死进程的锁，把流程带进「接管」路径。
  lockFs.writeFileSync(p, JSON.stringify({
    pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead`
  }), { mode: 0o600 })
  const rival = { pid: process.pid, startedAt: Date.now(), token: `${process.pid}:0:rival` }
  const realLink = lockFs.linkSync
  const realRename = lockFs.renameSync
  let attempts = 0
  let injected = false
  // 「另一个进程在复判之后、本进程安装新锁之前抢先建好活锁」——按实现实际用的安装原语注入：
  // 正确实现走 link（O_EXCL，会 EEXIST）；旧实现走 rename（直接覆盖，把活锁盖掉）。
  const injectRival = (dest) => {
    if (injected || String(dest) !== p) return
    injected = true
    lockFs.writeFileSync(dest, JSON.stringify(rival), { mode: 0o600 })
  }
  lockFs.linkSync = function (src, dest) {
    if (String(dest) === p) {
      attempts += 1
      // 第 1 次是入口的独占创建（锁已在 ⇒ 让真实 link 抛 EEXIST）；第 2 次发生在接管里。
      if (attempts === 2) injectRival(dest)
    }
    return realLink.call(lockFs, src, dest)
  }
  lockFs.renameSync = function (src, dest) {
    if (String(dest) === p) injectRival(dest)
    return realRename.call(lockFs, src, dest)
  }
  let got
  try {
    got = app._acquireRunLock()
  } finally {
    lockFs.linkSync = realLink
    lockFs.renameSync = realRename
  }
  assert.strictEqual(got.ok, false, `被别人抢先时必须 busy，不得覆盖：${JSON.stringify(got)}`)
  assert.strictEqual(got.busy, true, '必须 busy')
  assert.deepStrictEqual(readLockFrame(dir), rival, '别人刚建好的活锁必须原样保留（rename 会盖掉它 ⇒ 双跑）')
  assert.strictEqual(injected, true, '前置：本用例必须真的把对手的活锁插进竞争窗口')
  assert.strictEqual(attempts, 2, `前置：接管必须用 O_EXCL 重建（实测 link 次数 ${attempts}）`)
})

check('R1 锁：token 不匹配的释放不删别人的锁（归属判定）', () => {
  const dir = mkTmpFixture('runlock-foreign-')
  const app = makeLockApp(dir)
  const foreign = { pid: process.pid, startedAt: Date.now(), token: `${process.pid}:0:another-holder` }
  lockFs.writeFileSync(lockPathOf(dir), JSON.stringify(foreign), { mode: 0o600 })
  assert.deepStrictEqual(app._releaseRunLock('not-my-token'), { state: 'foreign' },
    'token 不匹配必须拒绝释放并返回 foreign（别人的锁：不删、不算失败）')
  assert.ok(lockFs.existsSync(lockPathOf(dir)), '别人的锁必须留在盘上')
  assert.deepStrictEqual(readLockFrame(dir), foreign, '别人的锁内容不得被改写')
})

// R1-r3 #1：这条用例必须同时守住「真实 FS 故障 ⇒ 抛给入口」和「两种身份都成立」。
// 旧写法只靠 chmod 0o500 制造 EACCES——本仓门禁以 root 跑（pid1 guard，见 RUNBOOK gate 阶段），
// root 有 CAP_DAC_OVERRIDE，0500 目录照样能 open('wx') ⇒ assert.throws 落空，整条门禁红。
// 现在分两段：① ENOTDIR 段与身份无关（root 也无法让普通文件充当目录），两种身份都跑；
// ② EACCES 段仅非 root 有意义（root 下 chmod 拦不住写），root 身份如实标注为何不跑，不整条 skip。
check('R1 锁：缓存目录不可用（ENOTDIR / EACCES）必须 fail-loud 抛出，不得伪装成 busy', () => {
  // ① ENOTDIR：缓存目录的**父路径是普通文件**。mkdirSync/openSync 都会得到 ENOTDIR。
  //    这是真实的内核拒绝（不是注入的桩），root 与非 root 表现一致——CAP_DAC_OVERRIDE 能绕过
  //    权限位，但不能让一个普通文件变成目录。
  const notDirRoot = mkTmpFixture('runlock-notdir-')
  const blocker = path.join(notDirRoot, 'blocker')
  lockFs.writeFileSync(blocker, 'not a directory')
  const notDirApp = makeLockApp(path.join(blocker, 'cache'))
  assert.throws(() => notDirApp._acquireRunLock(), (e) => e && e.code === 'ENOTDIR',
    '父路径是普通文件时取锁必须抛 ENOTDIR（被折叠成 busy 就等于「目录坏了却每天静默跳过」）')

  // ② EACCES：让 open('wx') 被内核拒绝。
  //    非 root：目录改成 0o500，DAC 直接生效。
  //    root：CAP_DAC_OVERRIDE 让 0o500 形同虚设，必须换一个**不由 DAC 决定**的拒绝来源——只读
  //    伪文件系统（sysfs）。`/sys/kernel` 下 open(O_CREAT) 对 root 也返回 EACCES（只读挂载 + sysfs
  //    不允许新建节点），失败点仍在「建锁」那一步（createRunLockFile 的 open('wx')），语义与
  //    chmod 段完全一致。若某个环境里找不到这样的目录，则如实打印说明（ENOTDIR 段仍守着同一条语义）。
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    const roDir = ['/sys/kernel', '/sys/fs/cgroup'].find((cand) => {
      try {
        const probe = path.join(cand, `run.lock.probe.${process.pid}.tmp`)
        const fd = lockFs.openSync(probe, 'wx', 0o600) // 竟然能建：这个候选点不是只读，换下一个
        try { lockFs.closeSync(fd) } catch (e) { /* 探测 fd 关不掉不影响判定 */ }
        try { lockFs.unlinkSync(probe) } catch (e) { /* 探测文件删不掉也不影响判定 */ }
        return false
      } catch (e) {
        return Boolean(e) && e.code === 'EACCES'
      }
    })
    if (roDir) {
      const roApp = makeLockApp(roDir)
      assert.throws(() => roApp._acquireRunLock(), (e) => e && e.code === 'EACCES',
        `root 下改用只读伪文件系统（${roDir}）制造 EACCES：写锁的真实故障必须抛给入口`)
      return
    }
    console.log('  ℹ️ 以 root 运行且找不到对 root 也只读的目录：EACCES 段由 ENOTDIR 段代表同一语义')
    return
  }
  const dir = mkTmpFixture('runlock-eacces-')
  const app = makeLockApp(dir)
  const mode = lockFs.statSync(dir).mode & 0o777
  lockFs.chmodSync(dir, 0o500)
  try {
    assert.throws(() => app._acquireRunLock(), (e) => e && e.code === 'EACCES',
      '写锁的真实故障必须抛给入口（被折叠成 busy 就等于「权限坏了却每天静默跳过」）')
  } finally {
    lockFs.chmodSync(dir, mode)
  }
})

// R1-r3 #3：释放路径必须与判据同一条大小上限（RUN_LOCK_MAX_BYTES=4096）。
// 造一把「内容其实是自己的、但体积超限」的锁（合法 JSON + 大段尾部空白，JSON.parse 照样成功）：
// 无上限的旧实现会整读、认领、删除；新实现必须按「不是我写的那一帧」拒绝（返回 false、不删）。
check('R1 锁：锁文件超过 4096 字节时释放拒绝整读（返回 foreign、不删），上限内同一把锁仍能正常释放', () => {
  const dir = mkTmpFixture('runlock-oversize-release-')
  const app = makeLockApp(dir)
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, `前置：必须拿到锁：${JSON.stringify(got)}`)
  const frame = readLockFrame(dir)
  const oversize = JSON.stringify(frame) + ' '.repeat(8 * 1024)
  assert.ok(Buffer.byteLength(oversize) > 4096, '前置：构造的锁文件必须真的超过 4096 字节')
  lockFs.writeFileSync(lockPathOf(dir), oversize, { mode: 0o600 })
  assert.deepStrictEqual(app._releaseRunLock(got.token), { state: 'foreign' },
    '超限锁文件不得被整读并当成自己的锁删掉（判据 4 KiB、处置也必须 4 KiB）；也不是 failed——它不是我们的帧')
  assert.ok(lockFs.existsSync(lockPathOf(dir)), '超限锁文件必须留在盘上（不删）')
  assert.strictEqual(lockFs.readFileSync(lockPathOf(dir), 'utf8'), oversize, '超限锁内容一个字节都不能改')
  // 对照：同一帧压回上限内 ⇒ 正常释放。证明上面的 foreign 是「按上限拒绝」，不是「永远拒绝释放」。
  lockFs.writeFileSync(lockPathOf(dir), JSON.stringify(frame), { mode: 0o600 })
  assert.deepStrictEqual(app._releaseRunLock(got.token), { state: 'released' }, '上限内的同一把锁必须能正常释放')
  assert.ok(!lockFs.existsSync(lockPathOf(dir)), '正常释放后不得残留 run.lock')
})

check('R1 锁：只用注入 fs 的能力子集时锁仍能工作（缺 openSync/linkSync 不得崩），fsync 不支持只降级告警', () => {
  const dir = mkTmpFixture('runlock-subset-fs-')
  // 旧实现把注入的 fs 当 node:fs 用：writeRunLockFrame 缺 openSync/linkSync 直接 TypeError，
  // App.run() 在建锁这一步就崩（业务侧的桩 fs 决定基础设施能不能用）。锁必须只依赖本模块的 node:fs。
  const subsetFs = { existsSync: () => false }
  const app = makeLockApp(dir, { fs: subsetFs })
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, `只注入部分 fs 也必须能拿锁：${JSON.stringify(got)}`)
  assert.deepStrictEqual(app._releaseRunLock(got.token), { state: 'released' }, '释放同样不得依赖注入的 fs')
  // fsync 在 FUSE/网络卷上可能返回 ENOTSUP/EINVAL：只降级（warn），不让每一轮都硬失败。
  // R1-r3 #4：只装**一次**桩、用可变状态切换「这轮要抛哪个错误」。旧写法是「恢复 realFsync →
  // 立刻换上新桩」，两次赋值之间没有任何读取 ⇒ CodeQL 报「Useless assignment to property
  // fsyncSync」（那段「恢复」其实也没恢复过），而且降级分支是否真被驱动看不出来。现在桩一直
  // 装到本节结束、finally 一次性恢复原函数，并用 fsyncCalls 计数证明两个分支都真的走到了桩。
  const realFsync = lockFs.fsyncSync
  let fsyncError = null
  let fsyncCalls = 0
  lockFs.fsyncSync = (fd) => {
    fsyncCalls += 1
    if (fsyncError) throw fsyncError
    return realFsync.call(lockFs, fd)
  }
  const fsyncErrorOf = (code) => { const e = new Error(`${code}: fsync failed`); e.code = code; return e }
  try {
    // ① 降级分支：ENOTSUP ⇒ 只 warn，锁仍算建成（fsync 只关乎掉电耐久性）。
    fsyncError = fsyncErrorOf('ENOTSUP')
    const degraded = app._acquireRunLock()
    assert.strictEqual(degraded.ok, true, `fsync 不支持时必须降级继续（锁已独占创建）：${JSON.stringify(degraded)}`)
    assert.deepStrictEqual(app._releaseRunLock(degraded.token), { state: 'released' }, '降级后仍必须能正常释放')
    // ② 反例：ENOTSUP 之外的 fsync 故障（EIO）是真故障，必须原样抛，不得被降级吞掉。
    fsyncError = fsyncErrorOf('EIO')
    assert.throws(() => app._acquireRunLock(), (e) => e && e.code === 'EIO',
      'fsync 的真实 IO 错误必须抛出（只对 ENOTSUP/EINVAL 一族降级）')
    assert.ok(fsyncCalls >= 2, `前置：两个分支都必须真的调用到 fsync（实测 ${fsyncCalls} 次）`)
  } finally {
    lockFs.fsyncSync = realFsync
  }
  assert.deepStrictEqual(lockFs.readdirSync(dir), [], '失败/降级都不得残留临时文件')
})

check('R1 文案：busy 行判定必须与 formatRunBusyLine 的真实输出同源（控制台自动运行靠它认跳过）', () => {
  const { formatRunBusyLine } = require('./xbk_app.js')
  const Utils = require('./xbk_utils.js')
  const line = formatRunBusyLine({ holder: { pid: 4242, startedAt: 1760000000000 } })
  assert.strictEqual(line, '已有运行在跑（pid=4242, started=2025-10-09 16:53:20），本轮跳过', `文案必须保持不变：${line}`)
  assert.strictEqual(Utils.isRunBusyLine(line), true, 'isRunBusyLine 必须认得 xbk_app 的真实输出（两处漂移即失控）')
  assert.strictEqual(Utils.isRunBusyLine(`前缀 ${line} 后缀`), true, '整段 stdout 里出现该行也必须能认出来')
  assert.strictEqual(Utils.isRunBusyLine('已有运行在跑，本轮跳过'), false, '缺 pid 段的普通文本不得误判成 busy')
  assert.strictEqual(Utils.isRunBusyLine('本轮成功推送 3 条'), false, '正常成功行不得误判成 busy')
  assert.strictEqual(Utils.isRunBusyLine(''), false, '空串不得误判')
  assert.strictEqual(Utils.isRunBusyLine(null), false, '非字符串不得误判')
})

check('R1 锁：接管哨兵——活着则 busy，死透才回收', () => {
  const dir = mkTmpFixture('runlock-sentinel-')
  const app = makeLockApp(dir)
  const lockP = lockPathOf(dir)
  const sentinelP = lockP + '.takeover'
  // 主锁是死的（可接管），但哨兵归一个活着的进程：不能抢（它可能正在接管）。
  lockFs.writeFileSync(lockP, JSON.stringify({ pid: RUN_LOCK_DEAD_PID, startedAt: Date.now(), token: `${RUN_LOCK_DEAD_PID}:0:d` }), { mode: 0o600 })
  lockFs.writeFileSync(sentinelP, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: `${process.pid}:0:live-sentinel` }), { mode: 0o600 })
  let got = app._acquireRunLock()
  assert.strictEqual(got.ok, false, `活哨兵在场必须 busy：${JSON.stringify(got)}`)
  assert.deepStrictEqual(got.holder, { pid: process.pid, startedAt: JSON.parse(lockFs.readFileSync(sentinelP, 'utf8')).startedAt },
    'holder 应指向正在接管的那个进程')
  assert.ok(lockFs.existsSync(sentinelP), '活哨兵不得被删除')
  assert.strictEqual(JSON.parse(lockFs.readFileSync(lockP, 'utf8')).pid, RUN_LOCK_DEAD_PID, '主锁不得被替换')
  // 哨兵持有者也死了（接管者恰在上一次接管中崩溃）：回收它并完成接管。
  lockFs.writeFileSync(sentinelP, JSON.stringify({ pid: RUN_LOCK_DEAD_PID, startedAt: Date.now(), token: `${RUN_LOCK_DEAD_PID}:0:d2` }), { mode: 0o600 })
  got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, `死哨兵必须被回收并接管：${JSON.stringify(got)}`)
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '回收后不得残留哨兵/回收名')
  assert.strictEqual(readLockFrame(dir).token, got.token, '接管后锁帧必须是本次 token')
})

// ============================================================================
// A 组（v3.437）：锁「不可判定」必须响亮失败 + 僵尸/非法 pid 两个方向收口
// ----------------------------------------------------------------------------
// 共同验收口径：**故意把锁文件弄坏 ⇒ 必须出现告警**，且必须是 permanent（常驻停机交人工），
// 绝不能退化回「已有运行在跑（pid=未知）」+ exit 0（那正是永久静默零推送的形态）。
// ============================================================================
checkAsync('A1/C-009：0 字节 run.lock ⇒ app.run() 抛 RUN_LOCK_UNREADABLE，告警含 ⚠️/绝对路径/「删除」，缓存目录零新增', async () => {
  const dir = mkTmpFixture('runlock-a1-empty-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  lockFs.writeFileSync(p, '', { mode: 0o600 })
  const { error, warns } = await captureLockWarnAsync(() => app.run())
  assert.ok(error, '0 字节 run.lock 必须让 app.run() 失败（旧实现返回 skipped:true ⇒ 入口 exit 0、永久静默零推送）')
  assert.strictEqual(error.failureReason, 'RUN_LOCK_UNREADABLE', `失败原因必须可判定：${error.message}`)
  assert.strictEqual(error.lockUnreadable, true, 'lockUnreadable 必须为 true')
  assert.strictEqual(error.failureKind, 'permanent', '常驻入口必须按 permanent 停机（退避重试永远救不回来）')
  assert.strictEqual(error.lockPath, p, '错误必须点名要删的那把锁（绝对路径）')
  const hit = warns.filter((w) => w.includes('⚠️') && w.includes(p) && w.includes('删除'))
  assert.ok(hit.length >= 1,
    `必须至少一条告警同时含 ⚠️、该 run.lock 绝对路径与「删除」指令（实测 ${JSON.stringify(warns)}）`)
  assert.ok(!warns.some((w) => w.includes('已有运行在跑')),
    `不可判定不得再打印 busy 文案（那会把故障伪装成「另一轮在跑」）：${JSON.stringify(warns)}`)
  assert.deepStrictEqual(lockFs.readdirSync(dir).sort(), ['run.lock'],
    '失败轮不得写 run.log / 状态文件（沿用 busy 用例的目录白名单口径：只应有那把坏锁）')
  assert.strictEqual(lockFs.readFileSync(p, 'utf8'), '', '坏锁内容不得被改写（无证据就不动它）')
})

checkAsync('A1/C-009：非 JSON run.lock（\'{oops\'）⇒ 同样抛 RUN_LOCK_UNREADABLE（不判死、不接管）', async () => {
  const dir = mkTmpFixture('runlock-a1-json-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  lockFs.writeFileSync(p, '{oops', { mode: 0o600 })
  const { error, warns } = await captureLockWarnAsync(() => app.run())
  assert.ok(error, '非 JSON 锁帧必须响亮失败')
  assert.strictEqual(error.failureReason, 'RUN_LOCK_UNREADABLE')
  assert.strictEqual(error.lockIssue, 'frame_invalid', `归因必须是 frame_invalid：${error.lockIssue}`)
  assert.ok(warns.some((w) => w.includes('⚠️') && w.includes(p)), `告警必须含 ⚠️ 与锁路径：${JSON.stringify(warns)}`)
  assert.strictEqual(lockFs.readFileSync(p, 'utf8'), '{oops', '不可判定的锁内容一个字都不能改')
})

checkAsync('A1/C-009：超 4 KiB 的**合法** JSON 帧 ⇒ 抛 RUN_LOCK_UNREADABLE / lockIssue=too_large（只超限不脏帧）', async () => {
  const dir = mkTmpFixture('runlock-a1-toolarge-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  // 字段全部合法（pid 是死的真 pid、token/startedAt 都有），只有体积超上限：删掉 size 检查时必须变红，
  // 否则「>4 KiB 一律抛」这一格就是删了也没人知道（评审 M3）。
  const fat = JSON.stringify({ pid: RUN_LOCK_DEAD_PID, startedAt: Date.now(), token: 'x:0:y', startTicks: '0', pad: 'a'.repeat(5000) })
  assert.ok(Buffer.byteLength(fat) > 4096, `前置：样本必须真的超 4 KiB（${Buffer.byteLength(fat)}）`)
  lockFs.writeFileSync(p, fat, { mode: 0o600 })
  const { error, warns } = await captureLockWarnAsync(() => app.run())
  assert.ok(error, '超大锁必须响亮失败（不得整读、不得判死接管）')
  assert.strictEqual(error.failureReason, 'RUN_LOCK_UNREADABLE', `失败原因必须是「不可判定」：${error.message}`)
  assert.strictEqual(error.lockIssue, 'too_large', `归因必须是 too_large：${error.lockIssue}`)
  assert.strictEqual(error.lockPath, p)
  assert.ok(warns.some((w) => w.includes('⚠️') && w.includes('too_large')), `告警必须带 ⚠️ 与原因：${JSON.stringify(warns)}`)
  assert.strictEqual(lockFs.readFileSync(p, 'utf8'), fat, '超大锁内容一个字都不能改')
  assert.deepStrictEqual(lockFs.readdirSync(dir).sort(), ['run.lock'], '失败轮不得新增任何文件')
})

checkAsync('A2/C-040：0 字节 run.lock.takeover ⇒ 抛 RUN_LOCK_SENTINEL_UNREADABLE，消息点名哨兵与「删 run.lock 无效」，主锁不被替换', async () => {
  const dir = mkTmpFixture('runlock-a2-sentinel-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  const sentinelP = p + '.takeover'
  const deadFrame = { pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 3600 * 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead` }
  lockFs.writeFileSync(p, JSON.stringify(deadFrame), { mode: 0o600 })
  lockFs.writeFileSync(sentinelP, '', { mode: 0o600 })
  const { error, warns } = await captureLockWarnAsync(() => app.run())
  assert.ok(error, '哨兵不可判定必须让本轮失败（旧实现 busy ⇒ exit 0、该目录永久零推送）')
  assert.strictEqual(error.failureReason, 'RUN_LOCK_SENTINEL_UNREADABLE',
    `失败原因必须与主锁可区分（处置动作不同）：${error.message}`)
  assert.strictEqual(error.sentinelUnreadable, true, 'sentinelUnreadable 必须为 true')
  assert.strictEqual(error.failureKind, 'permanent', '常驻入口必须按 permanent 停机')
  assert.ok(error.message.includes('run.lock.takeover'), `错误消息必须点名哨兵文件：${error.message}`)
  assert.ok(error.message.includes(sentinelP), `错误消息必须给出哨兵的绝对路径：${error.message}`)
  assert.ok(/删 run\.lock 无效/.test(error.message),
    `错误消息必须说清「删 run.lock 无效」（挡路的是哨兵）：${error.message}`)
  const hit = warns.filter((w) => w.includes('⚠️') && w.includes('run.lock.takeover'))
  assert.ok(hit.length >= 1, `必须至少一条告警含 ⚠️ 与 run.lock.takeover：${JSON.stringify(warns)}`)
  assert.strictEqual(lockFs.readFileSync(p, 'utf8'), JSON.stringify(deadFrame),
    '主锁不得被替换（拿不到可判定的哨兵就不许动主锁）')
  assert.strictEqual(JSON.parse(lockFs.readFileSync(p, 'utf8')).pid, RUN_LOCK_DEAD_PID, '主锁 pid 必须原样')
  assert.strictEqual(lockFs.readFileSync(sentinelP, 'utf8'), '', '不可判定的哨兵不得被改写/回收')
})

check('A3/C-057：回收本进程残留哨兵失败（unlink EACCES）⇒ 错误带 sentinelReleaseFailed，告警含 ⚠️ 与哨兵路径', () => {
  // 哨兵帧要带本进程真实启动时钟（/proc/<pid>/stat）才被判成「本进程残留」；非 Linux 没有这个文件。
  if (process.platform !== 'linux') return skip('A3/C-057：本进程哨兵残留回收失败', '非 Linux：读不到 /proc/self 启动时钟')
  const dir = mkTmpFixture('runlock-a3-own-sentinel-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  const sentinelP = p + '.takeover'
  const ownStart = procStartOf(process.pid)
  // 主锁：死进程（把流程带进接管路径）。哨兵：**本进程自己**上一轮没删掉的残留（pid + 真实启动时钟）。
  lockFs.writeFileSync(p, JSON.stringify({
    pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead`
  }), { mode: 0o600 })
  const ownSentinel = { pid: process.pid, startedAt: Date.now() - 1000, token: `${process.pid}:${ownStart}:own`, startTicks: ownStart }
  lockFs.writeFileSync(sentinelP, JSON.stringify(ownSentinel), { mode: 0o600 })
  // 注入点：只让「删 run.lock.takeover」失败（真实 unlink 调用，只把内核拒绝换成确定 errno）。
  // 与 test_worker_protocol.js 的 release-fail 预载脚本同一手法：node:fs 与 test 里的 fs 是**同一个
  // 模块对象**，xbk_app 的 nodeFs 方法在调用时取属性 ⇒ 猴补真的生效（不需要 chmod，root 身份下也成立）。
  const realUnlink = lockFs.unlinkSync
  let unlinkAttempts = 0
  lockFs.unlinkSync = function (target) {
    if (String(target) === sentinelP) {
      unlinkAttempts += 1
      const e = new Error(`EACCES: permission denied, unlink ${target}`)
      e.code = 'EACCES'
      throw e
    }
    return realUnlink.apply(lockFs, arguments)
  }
  let thrown = null
  let warns = []
  try {
    const res = captureLockWarn(() => app._acquireRunLock())
    thrown = res.error
    warns = res.warns
  } finally {
    lockFs.unlinkSync = realUnlink
  }
  assert.ok(thrown, '回收本进程残留哨兵失败必须抛错（不得静默返回 busy）')
  assert.strictEqual(thrown.sentinelReleaseFailed, true,
    `错误必须带 sentinelReleaseFailed（与 finally 里的口径一致，常驻据此停机）：${thrown.message}`)
  assert.ok(warns.some((w) => w.includes('⚠️') && w.includes(sentinelP)),
    `必须至少一条告警含 ⚠️ 与哨兵路径：${JSON.stringify(warns)}`)
  assert.strictEqual(unlinkAttempts, 1, `前置：必须真的走到「删哨兵」这一步（实测 unlink 尝试 ${unlinkAttempts} 次）`)
  assert.ok(lockFs.existsSync(sentinelP), '前置：哨兵必须仍在盘上（证明是「删不掉」而不是「已删掉」）')
  assert.strictEqual(JSON.parse(lockFs.readFileSync(p, 'utf8')).pid, RUN_LOCK_DEAD_PID,
    '主锁不得被接管（接管在回收哨兵之后才发生）')
})

checkAsync('A4/C-027 行为 1：僵尸持有者（/proc state=Z）⇒ 按已退出接管，告警含「僵尸」与该 pid', async () => {
  // 僵尸判定读 /proc/<pid>/stat（Linux 专有）；macOS 上这条用例必然假红。
  if (process.platform !== 'linux') return skip('A4/C-027 行为 1：僵尸持有者', '非 Linux：读不到 /proc/<pid>/stat 状态')
  const { spawn } = require('child_process')
  const realFs = require('fs')
  // 真造一个僵尸：让 **sh** 当父进程（Node 会自动 wait 回收自己的子进程，拿不到 Z），
  // 它 fork 出 `sleep 0.1` 后立刻 SIGSTOP 自己 ⇒ 子进程退出后无人 wait ⇒ 真僵尸（state=Z，
  // 且 kill(pid,0) 返回「存活」——这正是旧实现判活的形态）。守护子 shell 在 120s 后自杀，
  // 主进程死掉也不会留下永久残留。
  const CMD = 'sleep 0.1 & echo $!; ( i=0; while [ $i -lt 120 ]; do sleep 1; kill -0 $$ 2>/dev/null || exit 0; i=$((i+1)); done; kill -9 $$ ) & kill -STOP $$'
  // Sonar S4036：经 PATH 解析的可执行文件名一律绝对路径（'sh' 会被判「PATH 可写」漏洞）。
  const holder = spawn('/bin/sh', ['-c', CMD], { stdio: ['ignore', 'pipe', 'ignore'] })
  let zombie = null
  try {
    zombie = await new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000
      let buf = ''
      const bail = (e) => { try { holder.kill('SIGKILL') } catch (e2) { /* 已退出 */ } reject(e) }
      holder.on('error', bail)
      holder.stdout.on('data', (d) => {
        buf += String(d)
        const m = buf.match(/^(\d+)/)
        if (!m) return
        const pid = Number(m[1])
        const poll = () => {
          let st = null
          try { st = lockFs.readFileSync(`/proc/${pid}/stat`, 'utf8') } catch (e) { st = null }
          const state = st ? st.slice(st.lastIndexOf(')') + 1).trim()[0] : `ERR:${st === null ? 'gone' : '?'}`
          if (state === 'Z') return resolve({ pid, startTicks: procStartOf(pid) })
          if (Date.now() > deadline) return bail(new Error(`子进程没有变成僵尸（pid=${pid} state=${state}）`))
          setTimeout(poll, 20)
        }
        poll()
      })
    })
    // 僵尸在 /proc 里「活着」：这正是旧实现判活并永久 busy 的机器事实（前置断言）。
    assert.doesNotThrow(() => process.kill(zombie.pid, 0), '前置：僵尸必须让 kill(pid,0) 返回成功')

    const cacheDir = mkTmpFixture('runlock-a4-zombie-')
    const prevEnvDir = process.env.XBK_CACHE_DIR
    process.env.XBK_CACHE_DIR = cacheDir
    try {
      // 锁帧带着僵尸的真实 pid + 真实 starttime ⇒ 启动时钟一致（排除 PID 复用），只能靠 Z 判死。
      realFs.writeFileSync(path.join(realFs.realpathSync(cacheDir), 'run.lock'), JSON.stringify({
        pid: zombie.pid, startedAt: Date.now() - 60 * 1000, token: `${zombie.pid}:${zombie.startTicks}:z`, startTicks: zombie.startTicks
      }), { mode: 0o600 })
      const h = buildFilterRunHarness(cacheDir)
      h.setItems([makeRunItem('zombie-a', '标题僵尸')])
      const { value: summary, warns } = await captureLockWarnAsync(() => h.App.run())
      assert.ok(summary && summary.skipped !== true,
        `僵尸持有者必须按已退出接管（旧实现判活 ⇒ skipped:true + exit 0、永久零推送）：${JSON.stringify(summary)}`)
      // 接管成功的机器证据：run() 结束时锁已释放，故在**抓取瞬间**看持锁者是谁（harness 已有观测点）。
      const obs = h.lockAtFetch()
      assert.ok(obs.length >= 1, '前置：本轮必须真的走到抓取（被判 skipped 时一次都不抓）')
      assert.strictEqual(obs[0].lockPresent, true, '抓取瞬间 run.lock 必须在盘（本轮已接管并持有）')
      assert.strictEqual(obs[0].reacquire && obs[0].reacquire.busy, true,
        `此刻再取锁必须 busy（说明持锁者是本进程）：${JSON.stringify(obs[0])}`)
      assert.strictEqual(obs[0].reacquire.holder && obs[0].reacquire.holder.pid, process.pid,
        '持锁者必须是本进程（僵尸被按已退出处理 ⇒ 锁帧换成我们的 pid）')
      const hit = warns.filter((w) => w.includes('僵尸') && w.includes(String(zombie.pid)))
      // 条数必须**恰好 1**（评审二轮 F6）：接管路径会再读一次同一把锁（复判 again），旧实现那里没带
      // quietZombie ⇒ 一轮接管打两条一模一样的 ⚠️。`>= 1` 对多打一条完全无感；strictEqual 1 才锁得住。
      assert.strictEqual(hit.length, 1,
        `一轮接管里 ⚠️ 僵尸告警必须恰好 1 条（复判那次的 quietZombie 失效就会变 2；实测 ${hit.length}：${JSON.stringify(warns)}）`)
      assert.ok(hit.some((w) => w.includes('⚠️')), `僵尸告警必须带 ⚠️：${JSON.stringify(hit)}`)
    } finally {
      if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
      else process.env.XBK_CACHE_DIR = prevEnvDir
    }
  } finally {
    try { holder.kill('SIGKILL') } catch (e) { /* 已退出 */ }
    // 收尾：杀掉父 shell 后僵尸会被 init 立即回收（残留哨兵/锁随夹具目录删除）。
    if (zombie) {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        let gone = false
        try { lockFs.readFileSync(`/proc/${zombie.pid}/stat`, 'utf8') } catch (e) { gone = true }
        if (gone) break
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
  }
})

checkAsync('A4/C-027 行为 2：pid 超 pid_max（1e15）⇒ 抛 RUN_LOCK_UNREADABLE，不得判死接管（主锁不被替换）', async () => {
  const dir = mkTmpFixture('runlock-a4-pidmax-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  // 旧实现：kill(1e15,0) 抛 ERR_INVALID_ARG_TYPE（Node 22 实测；不是 ESRCH），而死的判定是
  // `alive = e.code === 'EPERM'`——任何非 EPERM 错误都被当成「已死」⇒ 判死主 ⇒ 接管（fail-open）。
  const alien = { pid: 1e15, startedAt: Date.now(), token: 'x:0:y', startTicks: '0' }
  lockFs.writeFileSync(p, JSON.stringify(alien), { mode: 0o600 })
  const { error, warns } = await captureLockWarnAsync(() => app.run())
  assert.ok(error, '超上限 pid 的锁帧必须响亮失败（不得判死接管）')
  assert.strictEqual(error.failureReason, 'RUN_LOCK_UNREADABLE', `失败原因必须是「不可判定」：${error.message}`)
  assert.strictEqual(error.lockIssue, 'frame_invalid', `归因必须是 frame_invalid（pid 超 pid_max 是帧非法）：${error.lockIssue}`)
  assert.ok(warns.some((w) => w.includes('⚠️')), `必须至少一条 ⚠️ 告警：${JSON.stringify(warns)}`)
  assert.deepStrictEqual(readLockFrame(dir), alien, '主锁不得被替换（pid 仍必须是 1e15）')
  assert.strictEqual(readLockFrame(dir).pid, 1e15, '主锁 pid 必须原样保留 1e15')
})

check('A4/C-027 行为 2：pid **恰好等于**上界 min(4194304, 内核 pid_max) ⇒ 判帧非法（pid_max 是排他上界）', () => {
  const dir = mkTmpFixture('runlock-a4-pidmax-eq-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  // 取与实现完全相同的上界来源。pid_max 是**排他**上界（合法 pid 最大是 pid_max-1），所以 pid 等于上界
  // 同样不可能是真进程；`kill(bound,0)` 返回 ESRCH ⇒ 旧写法（`>`）会把它判成死主并接管成功。
  // 直接打 `_acquireRunLock()`（取锁判定的唯一入口）：把 `>=` 改回 `>` 时这里不抛错而是返回 ok:true，
  // 本条立刻变红（走 `app.run()` 会先接管、再在业务体里因为桩缺 Utils.safeText 报无关错误，红得不清楚）。
  const bound = runLockPidLimit((() => {
    try { return lockFs.readFileSync('/proc/sys/kernel/pid_max', 'utf8') } catch (e) { return null }
  })())
  assert.ok(Number.isSafeInteger(bound) && bound > 2, `前置：上界必须可判定（实测 ${bound}）`)
  const edge = { pid: bound, startedAt: Date.now(), token: 'x:0:y', startTicks: '0' }
  const raw = JSON.stringify(edge)
  lockFs.writeFileSync(p, raw, { mode: 0o600 })
  const { error, warns } = captureLockWarn(() => app._acquireRunLock())
  assert.ok(error, `pid 恰好等于上界（${bound}）同样是帧非法：必须抛错、不得判死接管（旧写法会接管成功）`)
  assert.strictEqual(error.failureReason, 'RUN_LOCK_UNREADABLE', `失败原因必须是「不可判定」：${error.message}`)
  assert.strictEqual(error.lockIssue, 'frame_invalid', `归因必须是 frame_invalid：${error.lockIssue}`)
  assert.ok(warns.some((w) => w.includes('⚠️')), `必须至少一条 ⚠️ 告警：${JSON.stringify(warns)}`)
  assert.strictEqual(lockFs.readFileSync(p, 'utf8'), raw, '边界帧不得被接管改写')
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '不得建 run.lock.takeover 哨兵')
})

checkAsync('R1 行为：已有活锁时 App.run 返回 skipped（RUN_BUSY），不写日志/状态、不推送', async () => {
  const realFs = require('fs')
  const cacheDir = mkTmpFixture('runlock-busy-run-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  process.env.XBK_CACHE_DIR = cacheDir
  try {
    const h = buildFilterRunHarness(cacheDir)
    h.setItems([makeRunItem('busy-a', '标题甲')])
    const holderFrame = { pid: process.pid, startedAt: 1760000000000, token: `${process.pid}:0:holder` }
    realFs.writeFileSync(lockPathOf(cacheDir), JSON.stringify(holderFrame), { mode: 0o600 })
    const summary = await h.App.run()
    assert.deepStrictEqual({ ...summary }, {
      total: 0,
      dedup: 0,
      filtered: 0,
      pushed: 0,
      failed: 0,
      skipped: true,
      reason: 'RUN_BUSY',
      holder: { pid: process.pid, startedAt: 1760000000000 }
    }, `busy 摘要形状必须与 spec 一致：${JSON.stringify(summary)}`)
    assert.strictEqual(h.sends.length, 0, 'busy 时不得推送任何消息')
    // R1-r7 #3：spec 目标 2 的第一句就是「第二个进程必须不抓取」。旧用例只断言 sends/三个文件名，
    // 把 await Network.fetchData() 提到 _acquireRunLock() 之前（先抓取后判 busy）整套仍全绿。
    assert.strictEqual(h.fetches(), 0,
      `busy 轮必须一次都不抓取（实测 ${h.fetches()} 次）：抓取不得早于取锁`)
    for (const name of ['run.log', 'report.state', 'filter.hash']) {
      assert.ok(!realFs.existsSync(path.join(cacheDir, name)), `busy 时不得写 ${name}（缓存/日志/状态一律不碰）`)
    }
    // 目录级「无新增」：白名单只有别人的 run.lock（本目录没有 journal/诊断产物），多一个文件即回归。
    const leftovers = realFs.readdirSync(cacheDir).sort()
    assert.deepStrictEqual(leftovers, ['run.lock'],
      `busy 轮缓存目录只应留下别人的 run.lock（实际 ${JSON.stringify(leftovers)}）`)
    assert.deepStrictEqual(realFs.readFileSync(lockPathOf(cacheDir), 'utf8'), JSON.stringify(holderFrame),
      '别人的锁内容不得被改（更不能被删）')
  } finally {
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
  }
})

checkAsync('A1/C-009 补强：0 字节锁在创建窗口内被写完 ⇒ 有界重试后按真 busy 收口（不得判损坏、不得劝人删活锁）', async () => {
  const realFs = require('fs')
  const dir = mkTmpFixture('runlock-a1-window-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  lockFs.writeFileSync(p, '', { mode: 0o600 })
  const frame = JSON.stringify({
    pid: process.pid, startedAt: Date.now(), token: `${process.pid}:0:window`, startTicks: procStartOf(process.pid) || '0'
  })
  // 确定性模拟「link 不支持的回退分支」的两步窗口（open('wx') 占名 → 再写帧）：第一次读空，
  // 同时写侧把帧写完；之后正常读。不能用 setTimeout 造窗口——取锁是同步临界区，定时器根本没机会跑。
  const origReadSync = realFs.readSync
  let armed = true
  realFs.readSync = function (fd, buf, off, len, pos) {
    if (armed) {
      armed = false
      realFs.writeFileSync(p, frame)
      return 0
    }
    return origReadSync.call(realFs, fd, buf, off, len, pos)
  }
  try {
    const summary = await app.run()
    assert.strictEqual(summary.skipped, true,
      '窗口内写完的活锁必须按 busy 跳过（判成 RUN_LOCK_UNREADABLE 会劝人删一把正在被创建的活锁）')
    assert.strictEqual(summary.reason, 'RUN_BUSY')
    assert.deepStrictEqual(summary.holder, { pid: process.pid, startedAt: JSON.parse(frame).startedAt },
      '重试后必须认出真实持有者（不是 holder:null 的降级 busy）')
  } finally {
    realFs.readSync = origReadSync
  }
})

checkAsync('A1/C-009：锁路径是符号链接（O_NOFOLLOW ⇒ ELOOP）⇒ 抛 RUN_LOCK_UNREADABLE（带 lockPath），不得抛裸 errno', async () => {
  const dir = mkTmpFixture('runlock-a1-symlink-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  const target = path.join(dir, 'not-a-lock.txt')
  lockFs.writeFileSync(target, 'x')
  lockFs.symlinkSync(target, p)
  const { error, warns } = await captureLockWarnAsync(() => app.run())
  assert.ok(error, '符号链接锁必须响亮失败（O_NOFOLLOW 拒绝跟链）')
  assert.strictEqual(error.failureReason, 'RUN_LOCK_UNREADABLE',
    `裸 ELOOP 只会让入口看到一句 errno、没有处置路径：${error.message}`)
  assert.strictEqual(error.lockIssue, 'not_regular_file', `归因必须可判定：${error.lockIssue}`)
  assert.strictEqual(error.lockPath, p, '错误必须点名要删的那把锁')
  assert.ok(warns.some((w) => w.includes('⚠️') && w.includes(p)), `告警必须含 ⚠️ 与锁路径：${JSON.stringify(warns)}`)
  assert.strictEqual(lockFs.readFileSync(target, 'utf8'), 'x', '链接目标不得被改写（读锁绝不跟链）')
})

checkAsync('A1/C-009：接管途中复判主锁变为不可判定 ⇒ 同样抛 RUN_LOCK_UNREADABLE（不得折叠成 busy），旧锁不被替换', async () => {
  const realFs = require('fs')
  const dir = mkTmpFixture('runlock-a1-again-')
  const app = makeLockApp(dir)
  const p = lockPathReal(dir)
  const deadFrame = JSON.stringify({ pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 3600 * 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead` })
  lockFs.writeFileSync(p, deadFrame, { mode: 0o600 })
  // 第 1 次「从头读」= _acquireRunLock 判 stale；第 2 次 = 拿到哨兵后的复判（`again`）。
  // 让复判读到坏内容，覆盖「复判到不可判定也必须响亮失败」这条分支（删掉那行 throw 时本用例必红）。
  const origReadSync = realFs.readSync
  let zeroPos = 0
  realFs.readSync = function (fd, buf, off, len, pos) {
    if (pos === 0) {
      zeroPos++
      if (zeroPos === 2) { buf.write('{oops', 0); return 5 }
    }
    return origReadSync.call(realFs, fd, buf, off, len, pos)
  }
  try {
    const { error, warns } = await captureLockWarnAsync(() => app.run())
    assert.ok(error, '复判到不可判定必须响亮失败（折叠成 busy ⇒ 入口 exit 0、永久零推送）')
    assert.strictEqual(error.failureReason, 'RUN_LOCK_UNREADABLE', `失败原因必须可判定：${error.message}`)
    assert.strictEqual(error.lockIssue, 'frame_invalid')
    assert.strictEqual(error.failureKind, 'permanent')
    assert.ok(warns.some((w) => w.includes('⚠️') && w.includes(p)), `告警必须含 ⚠️ 与锁路径：${JSON.stringify(warns)}`)
    assert.strictEqual(lockFs.readFileSync(p, 'utf8'), deadFrame, '没拿到可判定的复判结果前，旧锁一个字都不能改')
    assert.deepStrictEqual(lockFs.readdirSync(dir).sort(), ['run.lock'], '哨兵必须按归属释放（不得残留 run.lock.takeover）')
  } finally {
    realFs.readSync = origReadSync
  }
})

check('A4/C-027：runLockPidLimit = min(硬上限 4194304, 内核 pid_max)；读不到/脏值回退硬上限', () => {
  const { runLockPidLimit } = require('./xbk_app')
  assert.strictEqual(runLockPidLimit('4194304'), 4194304)
  assert.strictEqual(runLockPidLimit('32768'), 32768,
    '容器/pid namespace 的 pid_max 可能只有 32768：此时 pid=3e6 的帧必须判帧非法（否则 kill 判 ESRCH ⇒ 接管，fail-open）')
  assert.strictEqual(runLockPidLimit('9999999'), 4194304, '内核值大于硬上限时按硬上限收口')
  for (const bad of [null, undefined, '', 0, -1, 'abc', 1.5, NaN]) {
    assert.strictEqual(runLockPidLimit(bad), 4194304, `脏值 ${String(bad)} 必须回退硬上限（宁可不误判活锁）`)
  }
})

checkAsync('R1 行为：正常一轮跑完后 run.lock 被释放（finally），摘要不带 skipped', async () => {
  const realFs = require('fs')
  const cacheDir = mkTmpFixture('runlock-normal-run-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  process.env.XBK_CACHE_DIR = cacheDir
  try {
    const h = buildFilterRunHarness(cacheDir)
    h.setItems([makeRunItem('ok-a', '标题甲')])
    const { summary } = await runWithWarnings(h.App)
    assert.strictEqual(summary.skipped, undefined, `正常一轮不得带 skipped：${JSON.stringify(summary)}`)
    assert.strictEqual(summary.pushed, 1, `前置：本轮应真的推了 1 条：${JSON.stringify(summary)}`)
    assert.ok(!realFs.existsSync(lockPathOf(cacheDir)), '正常结束必须释放 run.lock（否则下一轮永远 busy）')
  } finally {
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
  }
})

// R1-r8 #2：spec 约束「整轮业务都持锁」此前零守卫——把 run() 的释放从 finally 提到 _runLocked()
// 之前（取锁后立刻释放、业务全程无锁）后，旧套件仍 343/343、test_app --only=R1 仍 3/3 全绿：
// 现有 5 条 R1 用例都只在 run() 返回后读盘，看不见「持锁窗口」。harness 的 Network.fetchData 在
// _runLocked 体内，是最自然的观测点，桩里已记下两条独立证据（盘上有 run.lock / 再取一次锁必 busy），
// 这里逐条断言，并在 run() 结束后断言已释放。
checkAsync('R1 行为：业务全程持锁——抓取瞬间 run.lock 在盘且再取一次锁必 busy，跑完后已释放', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    h.setItems([makeRunItem('hold-a', '标题甲')])
    const lockPath = path.join(realFs.realpathSync(cacheDir), 'run.lock')
    const { summary } = await runWithWarnings(h.App)
    assert.strictEqual(summary.pushed, 1, `前置：本轮应真的推了 1 条：${JSON.stringify(summary)}`)
    const obs = h.lockAtFetch()
    assert.strictEqual(obs.length, 1,
      `前置：本轮必须恰好观测到 1 次抓取（没观测到就无从证明持锁）：${JSON.stringify(obs)}`)
    assert.strictEqual(obs[0].error, null,
      `抓取瞬间的持锁观测本身不得抛错：${obs[0].error && obs[0].error.message}`)
    assert.strictEqual(obs[0].lockPresent, true,
      '抓取发生在业务体内 ⇒ 此刻 run.lock 必须仍在盘上（回退成「取锁后立刻释放」时这里必红）')
    assert.strictEqual(obs[0].reacquire.ok, false,
      `锁被本轮持有时再取一次必须拿不到（实测拿到了 ⇒ 业务全程无锁）：${JSON.stringify(obs[0].reacquire)}`)
    assert.strictEqual(obs[0].reacquire.busy, true,
      `再取一次的结果必须是 busy（不是别的失败形态）：${JSON.stringify(obs[0].reacquire)}`)
    assert.ok(!realFs.existsSync(lockPath), 'run() 结束后必须已释放 run.lock（否则下一轮永远 busy）')
  })
})

// R1-r7 #2：spec 约束 5「异常/超时/提前 return 都要释放」此前零守卫——把 finally 里的释放改成
// 「仅成功路径释放」，旧套件全绿（B 实测 test_app_unit 341/0 + test_app.js C042 都绿）。这条让业务体
// 内部的抓取步骤真抛错（Pusher.send 的异常被逐条吞成 failed，不会穿透，抓取才是会外抛的步骤），
// 断言异常路径也走到 finally 的释放，且错误对象没有被误标 runLockReleaseFailed。
checkAsync('R1 行为：业务步骤抛错时 run.lock 仍被释放（finally），错误对象不标 runLockReleaseFailed', async () => {
  const realFs = require('fs')
  const cacheDir = mkTmpFixture('runlock-throw-run-')
  const prevEnvDir = process.env.XBK_CACHE_DIR
  process.env.XBK_CACHE_DIR = cacheDir
  const boom = new Error('fetch boom：源站不可用')
  try {
    const h = buildFilterRunHarness(cacheDir, { fetchData: () => { throw boom } })
    h.setItems([makeRunItem('throw-a', '标题甲')])
    await assert.rejects(() => h.App.run(), (err) => {
      assert.strictEqual(err, boom, `业务错误必须原样外抛（不得吞掉/包装）：${err && err.message}`)
      // 释放成功时生产侧不写这个字段（只有 failed 才置 true）⇒ 语义就是 runLockReleaseFailed=false。
      // 归一成布尔后断言为 false：既守住「不得把正常释放误标成失败」，也不强求生产写一个多余字段。
      assert.strictEqual(Boolean(err.runLockReleaseFailed), false,
        `锁已释放 ⇒ 异常对象上 runLockReleaseFailed 必须为 false：${JSON.stringify(err && Object.keys(err))}`)
      return true
    })
    assert.strictEqual(h.fetches(), 1, `前置：本轮确实抓取过（错误发生在持锁的业务体内）：${h.fetches()}`)
    assert.ok(!realFs.existsSync(lockPathOf(cacheDir)),
      '异常路径也必须释放 run.lock（回退成「仅成功路径释放」时这里必红）')
  } finally {
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
  }
})

// R1-r7 #2（续）：异常 + 释放失败同时发生 —— 两个事实都必须保住：业务错误原样外抛（不被释放失败吞掉），
// 且错误对象上 runLockReleaseFailed=true 让常驻入口按不可恢复错误停机（否则锁以活 pid 留盘 ⇒ 永久空转）。
checkAsync('R1 行为：异常路径上释放失败（unlink EACCES）⇒ 错误对象 runLockReleaseFailed=true', async () => {
  const boom = new Error('fetch boom：源站不可用')
  await withRunHarness({ fetchData: () => { throw boom } }, async (h, cacheDir, realFs) => {
    const realUnlink = lockFs.unlinkSync
    let blockedAt = null
    lockFs.unlinkSync = function (target) {
      // 按文件名认锁（不按拼好的绝对路径）：缓存目录可能经 realpath 规范化。
      if (path.basename(String(target)) === 'run.lock') {
        blockedAt = String(target)
        const e = new Error(`EACCES: permission denied, unlink '${target}'`)
        e.code = 'EACCES'
        throw e
      }
      return realUnlink.call(lockFs, target)
    }
    try {
      await assert.rejects(() => h.App.run(), (err) => {
        assert.strictEqual(err, boom, '业务错误必须原样外抛（释放失败不得把它吞掉/替换）')
        assert.strictEqual(err.runLockReleaseFailed, true,
          `释放失败必须标在错误对象上（常驻入口据此停机）：${JSON.stringify(err && err.message)}`)
        return true
      })
      assert.ok(blockedAt, '前置：释放路径必须真的尝试删过 run.lock（否则没打到故障点）')
      assert.ok(realFs.existsSync(blockedAt), '前置：锁确实还留在盘上（这正是常驻会被永久饿死的形态）')
    } finally {
      lockFs.unlinkSync = realUnlink
    }
  })
})

// R1-r3 #6：释放失败（unlink EACCES/EROFS）时锁会以**本进程 pid** 留在盘上，常驻入口必须先看到
// 这个事实才能停机。旧实现只 console.warn：常驻进程下一轮 run() 只看到「活着的持有者」⇒ 每轮
// skipped，而常驻循环把 skipped 当正常轮 ⇒ 永久空转。故 App.run 必须把它写进摘要。
checkAsync('R1 行为：释放 run.lock 失败（EACCES）⇒ 摘要带 lockReleaseFailed，锁仍留在盘上', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    h.setItems([makeRunItem('rel-fail-a', '标题甲')])
    const realUnlink = lockFs.unlinkSync
    let blockedAt = null
    lockFs.unlinkSync = function (target) {
      // 按文件名认锁（不按拼好的绝对路径）：harness 的缓存目录可能经 realpath 规范化。
      if (path.basename(String(target)) === 'run.lock') {
        blockedAt = String(target)
        const e = new Error(`EACCES: permission denied, unlink '${target}'`)
        e.code = 'EACCES'
        throw e
      }
      return realUnlink.call(lockFs, target)
    }
    try {
      const { summary, warns } = await runWithWarnings(h.App)
      assert.ok(blockedAt, '前置：释放路径必须真的尝试删过 run.lock（否则没打到故障点）')
      assert.strictEqual(summary.lockReleaseFailed, true,
        `释放失败必须标在摘要上（常驻入口据此走失败路径停机）：${JSON.stringify(summary)}`)
      assert.strictEqual(summary.pushed, 1, `锁释放失败不得改写本轮推送结果：${JSON.stringify(summary)}`)
      assert.ok(warns.some(l => l.includes('run 锁释放失败')), `原来那条告警必须保留：${JSON.stringify(warns)}`)
      assert.ok(realFs.existsSync(blockedAt), '前置：锁确实还留在盘上（这正是常驻会被永久饿死的形态）')
    } finally {
      lockFs.unlinkSync = realUnlink
    }
  })
})

// R1-r4 #2：**「盘上这把是别人的锁」不等于「释放失败」**。run() 的 finally 旧实现只看 bool，把
// 三类情形一律标成 lockReleaseFailed：真实 IO 故障、盘上已换主（运维按 README 删掉卡住的锁后同轮
// 又有入口新建了自己的锁）、名字被换成别的 inode。常驻入口（qinglong/xbk_push.js）据此按
// permanent 停机 exit 1——本进程那把锁早就不在盘上了，重启解决不了任何问题。这里在「一轮跑到一半
// 时锁被换主」的真实形态下断言：摘要不带 lockReleaseFailed、有明确告警、别人的锁一个字节都不动。
checkAsync('R1 行为：本轮结束时盘上的 run.lock 已换主（运维删锁后别人新建）⇒ 不算释放失败，不标 lockReleaseFailed', async () => {
  const foreign = { pid: process.pid, startedAt: 1700000000000, token: `${process.pid}:0:other-holder` }
  let lockPath = null
  let swapped = 0
  // Pusher.send 在一轮中间被调用：此刻锁仍归本轮所有，正好用来模拟「外部把锁删了/换了一把」。
  const Pusher = {
    send: async () => {
      if (swapped === 0) {
        swapped += 1
        lockFs.writeFileSync(lockPath, JSON.stringify(foreign), { mode: 0o600 })
      }
      return { successfulChannels: ['stub'], failures: [] }
    }
  }
  await withRunHarness({ Pusher }, async (h, cacheDir, realFs) => {
    h.setItems([makeRunItem('rel-foreign-a', '标题甲')])
    lockPath = path.join(realFs.realpathSync(cacheDir), 'run.lock')
    const { summary, warns } = await runWithWarnings(h.App)
    assert.strictEqual(swapped, 1, '前置：本轮必须真的推过一次（换锁发生在轮中）')
    assert.strictEqual(summary.pushed, 1, `前置：本轮应推送 1 条：${JSON.stringify(summary)}`)
    assert.strictEqual(summary.lockReleaseFailed, undefined,
      `盘上已是别人的锁 ⇒ 本进程那把已不在，不得标 lockReleaseFailed（常驻会据此停机）：${JSON.stringify(summary)}`)
    assert.ok(warns.some(l => l.includes('已不是本进程写的那一把')),
      `必须留一条「换主」告警（既不停机也不静默）：${JSON.stringify(warns)}`)
    assert.ok(!warns.some(l => l.includes('run 锁释放失败')), `不得再打「释放失败」：${JSON.stringify(warns)}`)
    assert.deepStrictEqual(JSON.parse(realFs.readFileSync(lockPath, 'utf8')), foreign,
      '别人的锁必须原样留在盘上（内容一个字节都不能改）')
  })
})

// R1-r4 #3：接管陈旧锁时的**真实文件系统故障**不得折叠成 busy（specs/R1.md 约束 7）。
// 旧实现把「不是我的锁」与「unlink 报 EACCES/EROFS/EIO」压成同一个 false，接管收口成 busy：入口
// 把真实故障当「另一轮在跑」继续等，重启后的进程回到同一处又拿回 busy ⇒ 常驻永久空转。
check('R1 锁：接管陈旧锁时 unlink 报 EACCES 必须原样抛出（不得折叠成 busy）', () => {
  const dir = mkTmpFixture('runlock-takeover-eacces-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  lockFs.writeFileSync(p, JSON.stringify({
    pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead`
  }), { mode: 0o600 })
  const realUnlink = lockFs.unlinkSync
  let blockedAt = null
  lockFs.unlinkSync = function (target) {
    if (path.basename(String(target)) === 'run.lock') {
      blockedAt = String(target)
      const e = new Error(`EACCES: permission denied, unlink '${target}'`)
      e.code = 'EACCES'
      throw e
    }
    return realUnlink.call(lockFs, target)
  }
  let thrown = null
  try {
    assert.throws(() => app._acquireRunLock(), (e) => {
      thrown = e
      return Boolean(e) && e.code === 'EACCES'
    }, 'unlink 的真实失败必须抛出（折叠成 busy 就等于「权限坏了却永远静默跳过」）')
  } finally {
    lockFs.unlinkSync = realUnlink
  }
  assert.ok(blockedAt, '前置：接管路径必须真的试过摘除那把陈旧锁')
  assert.strictEqual(thrown.code, 'EACCES', `抛出的必须是原始错误：${thrown && thrown.message}`)
  assert.strictEqual(lockFs.readFileSync(p, 'utf8').includes(`${RUN_LOCK_DEAD_PID}:0:dead`), true,
    '旧锁没被删成，必须原样留在盘上')
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '抛错路径也必须回收接管哨兵（不留 .takeover）')
})

// R1-r5 #1：接管哨兵（`run.lock.takeover`）的释放结果过去被 finally 整个丢弃——`failed` 时既不告警
// 也不进本轮结果，哨兵就以**本进程活 pid + 本进程启动时钟**留在缓存目录；此后 readRunLockState 对它
// 永远返回 busy，该目录下所有入口再也接管不了任何死锁（入口打「已有运行在跑（pid=自己）」、退出码 0、
// 零告警 ⇒ 永久静默停推）。本用例同时咬两件事，缺任意一半都会红：
//   ① 失败必须告警 + 标进本轮结果（`_acquireRunLock` 返回值）；
//   ② 下一轮必须按归属回收自己的残留并完成接管（不是永久 busy）。
check('R1 锁：接管哨兵释放失败（unlink EACCES）⇒ 告警+标进结果，且下一轮能回收自有残留完成接管', () => {
  const dir = mkTmpFixture('runlock-sentinel-release-fail-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  const sentinelP = p + '.takeover'
  const deadFrame = (token) => JSON.stringify({ pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 1000, token })
  lockFs.writeFileSync(p, deadFrame(`${RUN_LOCK_DEAD_PID}:0:dead`), { mode: 0o600 })
  const realUnlink = lockFs.unlinkSync
  const realWarn = console.warn
  const warns = []
  console.warn = (...args) => { warns.push(args.map(String).join(' ')) }
  let blocked = 0
  lockFs.unlinkSync = function (target) {
    if (path.basename(String(target)) === 'run.lock.takeover') {
      blocked += 1
      const e = new Error(`EACCES: permission denied, unlink '${target}'`)
      e.code = 'EACCES'
      throw e
    }
    return realUnlink.call(lockFs, target)
  }
  let got
  try {
    got = app._acquireRunLock()
  } finally {
    console.warn = realWarn
    lockFs.unlinkSync = realUnlink
  }
  assert.strictEqual(blocked, 1, '前置：接管路径必须真的试过删掉自己的哨兵（否则没打到故障点）')
  assert.strictEqual(got.ok, true, `哨兵删不掉不影响本轮持锁（主锁已接管成功）：${JSON.stringify(got)}`)
  assert.strictEqual(got.sentinelReleaseFailed, true,
    `哨兵释放失败必须标进本轮结果（旧实现直接丢弃 ⇒ 入口零告警、此后永久 busy）：${JSON.stringify(got)}`)
  assert.ok(warns.some(l => l.includes('接管哨兵释放失败')), `必须留一条明确告警：${JSON.stringify(warns)}`)
  assert.ok(lockFs.existsSync(sentinelP), '前置：哨兵确实残留在盘上（这正是「下一次接管永远 busy」的形态）')
  assert.strictEqual(JSON.parse(lockFs.readFileSync(sentinelP, 'utf8')).pid, process.pid,
    '残留哨兵必须记着本进程 pid（否则不是「自有残留」这一形态）')
  // 先证明确实是这个形态挡住了自己：本轮已持主锁，按归属释放后再放一把新的死锁。
  assert.deepStrictEqual(app._releaseRunLock(got.token), { state: 'released' }, '前置：本轮主锁必须能正常释放')
  lockFs.writeFileSync(p, deadFrame(`${RUN_LOCK_DEAD_PID}:0:dead2`), { mode: 0o600 })
  // ② 下一轮必须回收自己的哨兵残留并照常接管（旧实现：永久 busy，holder 是自己）。
  const again = app._acquireRunLock()
  assert.strictEqual(again.ok, true,
    `本进程自己的哨兵残留必须按归属回收后继续接管（不是「已有运行在跑（pid=自己）」永久空转）：${JSON.stringify(again)}`)
  assert.strictEqual(again.sentinelReleaseFailed, undefined, '这一轮哨兵能正常删除 ⇒ 不得再带失败标记')
  assert.ok(!lockFs.existsSync(sentinelP), '回收后不得残留 run.lock.takeover')
  assert.strictEqual(readLockFrame(dir).token, again.token, '接管后锁帧必须是本次 token')
})

// R1-r5 #2：link 不支持卷的回退分支（`open('wx')` 占名 + 直接写）此前零覆盖。先证明回退分支本身
// 仍能建锁、且独占语义与主路径一致（第二个入口 EEXIST ⇒ busy，绝不覆盖）。
check('R1 锁：link 不支持（ENOTSUP）时回退分支仍能建锁并保持独占', () => {
  const dir = mkTmpFixture('runlock-fallback-ok-')
  const app = makeLockApp(dir)
  const realLink = lockFs.linkSync
  let linkCalls = 0
  lockFs.linkSync = () => {
    linkCalls += 1
    const e = new Error('ENOTSUP: link not supported')
    e.code = 'ENOTSUP'
    throw e
  }
  let got, second
  try {
    got = app._acquireRunLock()
    second = app._acquireRunLock()
  } finally {
    lockFs.linkSync = realLink
  }
  assert.ok(linkCalls >= 2, `前置：两次取锁都必须真的走到 link 并失败（实测 ${linkCalls} 次）`)
  assert.strictEqual(got.ok, true, `回退分支必须能建锁：${JSON.stringify(got)}`)
  assert.strictEqual(readLockFrame(dir).token, got.token, '回退分支写入的帧必须是本次 token')
  assert.strictEqual(second.ok, false, `回退分支必须保持独占：${JSON.stringify(second)}`)
  assert.strictEqual(second.busy, true, '第二次必须是 busy（回退分支 open wx ⇒ EEXIST）')
  assert.strictEqual(readLockFrame(dir).token, got.token, 'busy 时不得改写已占名的锁')
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '回退分支不得残留临时文件')
  assert.deepStrictEqual(app._releaseRunLock(got.token), { state: 'released' }, '回退分支建的锁必须能正常释放')
})

// R1-r5 #2：回退分支用 `open('wx')` 先把**正式锁名**占住，写失败（ENOSPC/EIO）就会留下 0 字节或
// 半帧 run.lock；读取侧对不可判定内容 fail-closed，此后该目录所有入口每轮只打「已有运行在跑」并
// exit 0（永久静默停推、永不自愈）。必须：写失败 ⇒ 按 (dev,ino) 复核后删掉自己刚占的名字并原样抛出；
// 随后取锁能成功（不是永久 busy）。
check('R1 锁：link 不支持的回退分支写失败（ENOSPC）⇒ 删掉半写的锁并抛出，随后能正常取锁', () => {
  const dir = mkTmpFixture('runlock-fallback-enospc-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  const realLink = lockFs.linkSync
  const realWrite = lockFs.writeFileSync
  let writeCalls = 0
  lockFs.linkSync = () => {
    const e = new Error('ENOTSUP: link not supported')
    e.code = 'ENOTSUP'
    throw e
  }
  lockFs.writeFileSync = function (target, data, ...rest) {
    writeCalls += 1
    // 第 1 次写唯一临时名（必须成功）；第 2 次是回退分支直接写正式锁名 ⇒ 注入 ENOSPC。
    if (writeCalls === 2) {
      const e = new Error('ENOSPC: no space left on device, write')
      e.code = 'ENOSPC'
      throw e
    }
    return realWrite.call(lockFs, target, data, ...rest)
  }
  let thrown = null
  try {
    assert.throws(() => app._acquireRunLock(), (e) => {
      thrown = e
      return Boolean(e) && e.code === 'ENOSPC'
    }, '磁盘满必须原样抛给入口（不是伪装成 busy）')
  } finally {
    lockFs.linkSync = realLink
    lockFs.writeFileSync = realWrite
  }
  assert.ok(thrown && thrown.code === 'ENOSPC', `抛出的必须是原始错误：${thrown && thrown.message}`)
  assert.ok(writeCalls >= 2, `前置：必须真的走到回退分支的写入（实测 ${writeCalls} 次写）`)
  assert.strictEqual(lockFs.existsSync(p), false,
    '半写的锁必须被删掉：0 字节 run.lock 会被判「内容不可判定 ⇒ busy」，该目录此后永久静默跳过')
  assert.deepStrictEqual(lockFs.readdirSync(dir), [], '不得残留临时文件或空锁')
  const got = app._acquireRunLock()
  assert.strictEqual(got.ok, true, `失败那轮过后必须能正常取锁（不是永久 busy）：${JSON.stringify(got)}`)
  assert.deepStrictEqual(app._releaseRunLock(got.token), { state: 'released' }, '之后的正常释放不受影响')
})

// R1-r5 #2：清理半写锁**不能误删别人的锁**——写失败与清理之间，这个名字可能已被别人摘掉并建了
// 自己的活锁。这里让复核看到不同的 inode（模拟「名字已指向别人的锁」），断言一个字节都不动。
check('R1 锁：回退分支写失败时锁名已被换成别的 inode ⇒ 不删除（不误删别人的锁）', () => {
  const dir = mkTmpFixture('runlock-fallback-foreign-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  const realLink = lockFs.linkSync
  const realWrite = lockFs.writeFileSync
  const realLstat = lockFs.lstatSync
  let writeCalls = 0
  let guarded = 0
  lockFs.linkSync = () => {
    const e = new Error('ENOTSUP: link not supported')
    e.code = 'ENOTSUP'
    throw e
  }
  lockFs.writeFileSync = function (target, data, ...rest) {
    writeCalls += 1
    if (writeCalls === 2) {
      const e = new Error('EIO: i/o error, write')
      e.code = 'EIO'
      throw e
    }
    return realWrite.call(lockFs, target, data, ...rest)
  }
  lockFs.lstatSync = function (target, ...rest) {
    const st = realLstat.call(lockFs, target, ...rest)
    if (String(target) === p) {
      guarded += 1
      return { dev: st.dev, ino: st.ino + 1, isFile: () => true }
    }
    return st
  }
  let thrown = null
  try {
    assert.throws(() => app._acquireRunLock(), (e) => {
      thrown = e
      return Boolean(e) && e.code === 'EIO'
    }, '写失败必须原样抛出（不是 busy）')
  } finally {
    lockFs.linkSync = realLink
    lockFs.writeFileSync = realWrite
    lockFs.lstatSync = realLstat
  }
  assert.ok(thrown && thrown.code === 'EIO', `抛出的必须是原始错误：${thrown && thrown.message}`)
  assert.strictEqual(guarded, 1, '前置：清理前必须做过 inode 复核（没查就等于按路径盲删）')
  assert.ok(lockFs.existsSync(p), '名字已不是刚建的那个 inode ⇒ 不得删除（绝不误删别人的锁）')
  assert.deepStrictEqual(lockFs.readdirSync(dir), ['run.lock'], '只应留下那个「别人的」锁文件')
})

// R1-r5 #1：自有残留的回收本身失败（同一处仍在报 EACCES/EIO）时必须原样抛出，不得折叠成 busy。
// 折叠成 busy 的后果与该缺陷同族：入口当成「另一轮在跑」继续等，下一轮回到同一处又是 busy。
check('R1 锁：本进程哨兵残留回收失败必须原样抛出（不得折叠成 busy）', () => {
  if (process.platform !== 'linux') return skip('R1 锁：本进程哨兵残留回收失败', '非 Linux：读不到 /proc/self 启动时钟')
  const stat = lockFs.readFileSync('/proc/self/stat', 'utf8')
  const close = stat.lastIndexOf(')')
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const ownStart = fields[19]
  assert.ok(/^[0-9]+$/.test(ownStart || ''), `前置：必须读得到本进程启动时钟（实测 ${ownStart}）`)
  const dir = mkTmpFixture('runlock-sentinel-reclaim-fail-')
  const app = makeLockApp(dir)
  const p = lockPathOf(dir)
  const sentinelP = p + '.takeover'
  // 直接造出「上一轮释放哨兵失败后」的盘面：哨兵记着本进程 pid + 本进程真实启动时钟。
  lockFs.writeFileSync(sentinelP, JSON.stringify({
    pid: process.pid, startedAt: Date.now() - 1000, token: `${process.pid}:${ownStart}:leftover`, startTicks: ownStart
  }), { mode: 0o600 })
  lockFs.writeFileSync(p, JSON.stringify({
    pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead`
  }), { mode: 0o600 })
  const realUnlink = lockFs.unlinkSync
  let blocked = 0
  lockFs.unlinkSync = function (target) {
    if (path.basename(String(target)) === 'run.lock.takeover') {
      blocked += 1
      const e = new Error(`EACCES: permission denied, unlink '${target}'`)
      e.code = 'EACCES'
      throw e
    }
    return realUnlink.call(lockFs, target)
  }
  let thrown = null
  try {
    assert.throws(() => app._acquireRunLock(), (e) => {
      thrown = e
      return Boolean(e) && e.code === 'EACCES'
    }, '自有残留回收失败必须抛出（折叠成 busy ⇒ 入口永远等下一轮）')
  } finally {
    lockFs.unlinkSync = realUnlink
  }
  assert.strictEqual(blocked >= 1, true, `前置：必须真的试过回收那把自有哨兵（实测 ${blocked} 次）`)
  assert.ok(thrown && thrown.code === 'EACCES', `抛出的必须是原始错误：${thrown && thrown.message}`)
  assert.ok(lockFs.existsSync(sentinelP), '回收失败时哨兵必须原样留在盘上（不删、不覆盖）')
})

// R1-r5 #1：标记必须真的进「本轮结果」——常驻入口只看 App.run 的摘要（不看 _acquireRunLock 的返回值）。
checkAsync('R1 行为：接管哨兵释放失败 ⇒ App.run 本轮摘要带 sentinelReleaseFailed，且照常推完', async () => {
  await withRunHarness({}, async (h, cacheDir, realFs) => {
    h.setItems([makeRunItem('sentinel-fail-a', '标题甲')])
    const lockPath = path.join(realFs.realpathSync(cacheDir), 'run.lock')
    realFs.writeFileSync(lockPath, JSON.stringify({
      pid: RUN_LOCK_DEAD_PID, startedAt: Date.now() - 1000, token: `${RUN_LOCK_DEAD_PID}:0:dead`
    }), { mode: 0o600 })
    const realUnlink = lockFs.unlinkSync
    let blocked = 0
    lockFs.unlinkSync = function (target) {
      if (path.basename(String(target)) === 'run.lock.takeover') {
        blocked += 1
        const e = new Error(`EACCES: permission denied, unlink '${target}'`)
        e.code = 'EACCES'
        throw e
      }
      return realUnlink.call(lockFs, target)
    }
    let round
    try {
      round = await runWithWarnings(h.App)
    } finally {
      lockFs.unlinkSync = realUnlink
    }
    assert.strictEqual(blocked, 1, '前置：本轮必须真的走到「删自己的哨兵」这一步')
    assert.strictEqual(round.summary.pushed, 1, `前置：本轮应正常推完 1 条：${JSON.stringify(round.summary)}`)
    assert.strictEqual(round.summary.sentinelReleaseFailed, true,
      `哨兵释放失败必须写进本轮摘要（常驻入口据此走失败路径）：${JSON.stringify(round.summary)}`)
    assert.strictEqual(round.summary.lockReleaseFailed, undefined, '这不是 run.lock 释放失败，不得混标')
    assert.ok(round.warns.some(l => l.includes('接管哨兵释放失败')), `必须留明确告警：${JSON.stringify(round.warns)}`)
    assert.ok(realFs.existsSync(lockPath + '.takeover'), '前置：哨兵确实残留（下一轮接管会被它挡住）')
    assert.ok(!realFs.existsSync(lockPath), '主锁必须照常释放')
  })
})

// ============================================================
// P1：_runLocked 阶段管线（prepare → fetch → ingest → filter → push → finalize）
//
// 这些用例锁的是**行为快照**与**编排协议**，不是源码文本：
//   · 成功一轮：summary 的字段集合/顺序与 run.log 摘要行格式不变；
//   · 抓取失败：错误对象原样重抛（错误码不变）、只留 ERROR 行与 run-error 告警、不进入推送；
//   · 判重缓存读取失败：ingest 早退返回失败摘要（failed=total），后续阶段一律不执行；
//   · 阶段顺序：用注入计数器包住六个阶段方法，断言调用顺序与「同一个 runCtx」；
//   · 推送部分失败：summary.failed/failures 与 run.log ERROR 行语义不变，且失败条目不写缓存。
// ============================================================
const PIPELINE_STAGES = ['_runPrepare', '_runFetch', '_runIngest', '_runFilter', '_runPush', '_runFinalize']

// 阶段调用的观测器：把阶段方法包一层计数器（不改被测逻辑，仍调用原方法）。
function spyPipelineStages (App) {
  const calls = []
  const ctxs = []
  for (const name of PIPELINE_STAGES) {
    const orig = App[name]
    App[name] = async function (ctx) {
      calls.push(name)
      ctxs.push(ctx)
      assert.strictEqual(arguments.length, 1, `${name} 必须只接收 runCtx 一个参数（禁止把整个 App 当背包）`)
      assert.notStrictEqual(ctx, this, `${name} 不得把 this（App）当运行上下文传入`)
      return await orig.call(this, ctx)
    }
  }
  return { calls, ctxs }
}

// 告警类别观测：_sendAlert 在 Config.alert.enabled=false 时会提前返回，故先记录再转调。
function spyAlerts (App) {
  const seen = []
  const orig = App._sendAlert
  App._sendAlert = async function (errMsg, alertKey = 'alert') {
    seen.push({ text: errMsg, reason: alertKey })
    return orig.call(this, errMsg, alertKey)
  }
  return seen
}

function readRunLogLines (realFs, cacheDir) {
  const file = path.join(cacheDir, 'run.log')
  return realFs.existsSync(file) ? realFs.readFileSync(file, 'utf8').split('\n').filter(l => l !== '') : []
}

// 管线用例的公共夹具：临时缓存目录 + 与生产同一批业务模块，只桩掉 Network/Pusher。
// XBK_CACHE_DIR 是唯一能让 MessageStore 采纳根外临时目录的部署开关（与 FR-* 用例同口径）。
async function withPipelineFixture (tag, over, fn) {
  const realFs = require('fs')
  const FilterStore = require('./xbk_filter_store')
  FilterStore.resetStoreStateForTests()
  const cacheDir = mkTmpFixture(tag)
  const prevEnvDir = process.env.XBK_CACHE_DIR
  const prevDryRun = process.env.XBK_DRY_RUN
  process.env.XBK_CACHE_DIR = cacheDir
  delete process.env.XBK_DRY_RUN
  const h = buildFilterRunHarness(cacheDir, over)
  try {
    return await fn(h, cacheDir, realFs)
  } finally {
    realFs.rmSync(cacheDir, { recursive: true, force: true })
    if (prevEnvDir === undefined) delete process.env.XBK_CACHE_DIR
    else process.env.XBK_CACHE_DIR = prevEnvDir
    if (prevDryRun === undefined) delete process.env.XBK_DRY_RUN
    else process.env.XBK_DRY_RUN = prevDryRun
  }
}

checkAsync('P1-1 阶段管线成功一轮：summary 字段顺序与 run.log 摘要行格式不变', async () => {
  const { RUN_SUMMARY_LINE_RE, parseRunSummaryLine } = require('./xbk_state_schema')
  await withPipelineFixture('pipeline-ok-', {}, async (h, cacheDir, realFs) => {
    h.setItems([makeRunItem('p1-a', '正常甲'), makeRunItem('p1-b', '正常乙')])
    const round = await runWithWarnings(h.App)
    // 字段集合与插入顺序都是对外契约（JSON.stringify / worker 协议 / 测试快照都按它）
    assert.deepStrictEqual(Object.keys(round.summary),
      ['total', 'dedup', 'filtered', 'truncated', 'pushed', 'failed', 'cacheSaved', 'failures'],
      `summary 字段集合/顺序必须与拆分前一致：${JSON.stringify(round.summary)}`)
    assert.deepStrictEqual(
      {
        total: round.summary.total,
        dedup: round.summary.dedup,
        filtered: round.summary.filtered,
        truncated: round.summary.truncated,
        pushed: round.summary.pushed,
        failed: round.summary.failed,
        cacheSaved: round.summary.cacheSaved,
        failures: round.summary.failures
      },
      { total: 2, dedup: 0, filtered: 0, truncated: 0, pushed: 2, failed: 0, cacheSaved: true, failures: [] },
      `成功一轮的摘要值必须不变：${JSON.stringify(round.summary)}`)
    assert.strictEqual(h.sends.length, 2, '两条都应经 Pusher 发出（顺序推送）')
    assert.deepStrictEqual(h.cacheMessages().map(m => m.id).sort(), ['p1-a', 'p1-b'],
      '推送成功的条目必须写回缓存（下轮判重）')

    const lines = readRunLogLines(realFs, cacheDir)
    const summaryLines = lines.filter(l => RUN_SUMMARY_LINE_RE.test(l))
    assert.strictEqual(summaryLines.length, 1, `本轮必须恰好一行摘要：${JSON.stringify(lines)}`)
    // 关键行格式：戳 + 六项计数（固定顺序）+ elapsed + 条件尾部。v3.531（O4-4）起 elapsed 之后
    // 必有 ` pp=<ms>`（preprocess 毫秒，真跑恒有 timings，缺 pp 即应红），其余片段顺序不变（本场景只有 cachesaved）。
    assert.match(summaryLines[0],
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} total=2 dedup=0 filtered=0 truncated=0 pushed=2 failed=0 elapsed=\d+\.\ds pp=(?:0|[1-9]\d*)(?:\.\d)? cachesaved=1$/,
      `run.log 摘要行格式必须不变（pp= 只加在 elapsed 之后）：${summaryLines[0]}`)
    const parsed = parseRunSummaryLine(summaryLines[0])
    assert.ok(parsed, `摘要行必须能被读侧解析：${summaryLines[0]}`)
    assert.deepStrictEqual(
      [parsed.counters.total, parsed.counters.dedup, parsed.counters.filtered, parsed.counters.truncated, parsed.counters.pushed, parsed.counters.failed],
      [2, 0, 0, 0, 2, 0],
      '读侧解析出的六项计数必须与写入侧一致')
  })
})

checkAsync('P1-2 阶段管线抓取失败：错误码原样重抛、只留 ERROR 行与 run-error 告警、不进入推送', async () => {
  const boom = new Error('抓取爆炸')
  boom.code = 'ETIMEDOUT'
  await withPipelineFixture('pipeline-fetchfail-', { fetchData: () => { throw boom } }, async (h, cacheDir, realFs) => {
    const alerts = spyAlerts(h.App)
    let caught = null
    try { await runWithWarnings(h.App) } catch (e) { caught = e }
    assert.strictEqual(caught, boom, '必须重抛同一个错误对象（错误码/堆栈不得被包装）')
    assert.strictEqual(caught.code, 'ETIMEDOUT', '错误码必须原样保留')
    assert.strictEqual(h.sends.length, 0, '抓取失败不得进入推送阶段')

    const lines = readRunLogLines(realFs, cacheDir)
    const errLines = lines.filter(l => l.includes(' ERROR '))
    assert.strictEqual(errLines.length, 1, `失败轮只应写一行 ERROR：${JSON.stringify(lines)}`)
    assert.match(errLines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ERROR 抓取爆炸$/,
      `ERROR 行格式必须不变：${errLines[0]}`)
    assert.strictEqual(lines.filter(l => /total=\d+ dedup=/.test(l)).length, 0, '失败轮不得写运行摘要行')
    assert.deepStrictEqual(alerts, [{ text: '抓取爆炸', reason: 'run-error' }],
      `必须按 run-error 类别发一次告警：${JSON.stringify(alerts)}`)
  })
})

checkAsync('P1-3 阶段管线判重缓存读取失败：ingest 早退返回失败摘要（failed=total），后续阶段不执行', async () => {
  await withPipelineFixture('pipeline-cachefail-', {}, async (h, cacheDir, realFs) => {
    h.setItems([makeRunItem('p1-c', '正常丙'), makeRunItem('p1-d', '正常丁')])
    // 让真实 readMessages 跑完后带上「读失败」标记（生产里由 ioError/损坏触发）
    const origRead = h.MessageStore.readMessages
    h.MessageStore.readMessages = function (readPath) {
      const result = origRead.call(this, readPath)
      this._readFailed[readPath] = true
      return result
    }
    const { calls } = spyPipelineStages(h.App)
    const alerts = spyAlerts(h.App)
    const round = await runWithWarnings(h.App)

    // 早退摘要沿用原字段集合（没有 cacheSaved，因为没有走到 finalize）
    assert.ok(round.summary && typeof round.summary === 'object',
      `缓存读失败必须返回摘要对象（不得返回 null/undefined）：${JSON.stringify(round.summary)}`)
    assert.deepStrictEqual(Object.keys(round.summary),
      ['total', 'dedup', 'filtered', 'truncated', 'pushed', 'failed', 'failures'],
      `早退摘要字段必须与拆分前一致：${JSON.stringify(round.summary)}`)
    assert.deepStrictEqual(round.summary,
      { total: 2, dedup: 0, filtered: 0, truncated: 0, pushed: 0, failed: 2, failures: [] },
      `缓存读失败必须给出 failed=total 的摘要（退出码语义由外层分类器派生）：${JSON.stringify(round.summary)}`)
    assert.deepStrictEqual(calls, ['_runPrepare', '_runFetch', '_runIngest'],
      `早退后 filter/push/finalize 一律不得执行：${JSON.stringify(calls)}`)
    assert.strictEqual(h.sends.length, 0, '缓存读失败不得推送')
    const lines = readRunLogLines(realFs, cacheDir)
    assert.ok(lines.some(l => /ERROR 缓存读取失败，跳过本轮推送（防重复轰炸）/.test(l)),
      `run.log 必须留 ERROR 行：${JSON.stringify(lines)}`)
    assert.strictEqual(lines.filter(l => /total=\d+ dedup=/.test(l)).length, 0, '早退不得写运行摘要行')
    assert.deepStrictEqual(alerts.map(a => a.reason), ['cache-read'],
      `必须按 cache-read 类别告警（且只告警一次）：${JSON.stringify(alerts)}`)
  })
})

checkAsync('P1-4 阶段管线顺序：六个阶段按序调用且共用同一个 runCtx', async () => {
  await withPipelineFixture('pipeline-order-', {}, async (h) => {
    h.setItems([makeRunItem('p1-e', '正常戊')])
    const { calls, ctxs } = spyPipelineStages(h.App)
    const round = await runWithWarnings(h.App)
    assert.deepStrictEqual(calls, PIPELINE_STAGES, `阶段顺序必须固定：${JSON.stringify(calls)}`)
    assert.ok(ctxs.every(c => c === ctxs[0]), '六个阶段必须共享同一个上下文对象')
    const ctx = ctxs[0]
    // runCtx 显式携带状态：配置/规则引用、抓取结果、候选集、推送结果、错误收集、摘要
    assert.strictEqual(ctx.config, h.Config, '配置引用必须显式挂在 ctx 上')
    assert.strictEqual(ctx.rules.active.source, 'default', '本轮生效规则引用挂在 ctx.rules')
    assert.strictEqual(ctx.fetched.length, 1, '抓取结果必须显式挂在 ctx 上')
    assert.strictEqual(ctx.candidates.length, 1, '候选集必须显式挂在 ctx 上')
    assert.strictEqual(ctx.push.results.length, 1, '推送结果必须显式挂在 ctx 上')
    assert.ok(Array.isArray(ctx.errors), '错误收集必须是数组')
    assert.strictEqual(ctx.summary, round.summary, '摘要由 finalize 写入 ctx 并由 _runLocked 返回')
  })
})

checkAsync('P1-5 阶段管线推送部分失败：摘要 failed/failures 与 run.log ERROR 行语义不变，失败条目不写缓存', async () => {
  const sent = []
  // 单条失败按**调用序号**制造（第 2 条 = p1-g），不按标题子串匹配：失败的是哪一条由下面的缓存断言
  // 钉死（只剩 p1-f），顺序一旦漂移会立刻红，不会静默变成「第二条恰好成功」。
  // 顺序模式让序号与 items 顺序一一对应（并行模式下两个 worker 的 send 时序不保证）。
  let sendCount = 0
  const Pusher = {
    send: async (text) => {
      sent.push(text)
      sendCount += 1
      if (sendCount === 2) throw new Error('push boom')
      return { successfulChannels: ['stub'], failures: [] }
    }
  }
  await withPipelineFixture('pipeline-pushfail-', { Pusher }, async (h, cacheDir, realFs) => {
    h.Config.push.mode = 'sequential'
    h.setItems([makeRunItem('p1-f', '正常甲'), makeRunItem('p1-g', '失败乙')])
    const alerts = spyAlerts(h.App)
    const round = await runWithWarnings(h.App)
    assert.strictEqual(sent.length, 2, '失败不中断：两条都要尝试推送')
    assert.deepStrictEqual(
      { pushed: round.summary.pushed, failed: round.summary.failed },
      { pushed: 1, failed: 1 },
      `部分失败摘要必须如实计数：${JSON.stringify(round.summary)}`)
    assert.strictEqual(round.summary.failures.length, 1, `失败明细必须进摘要：${JSON.stringify(round.summary.failures)}`)
    assert.ok(String(round.summary.failures[0].message).includes('push boom'),
      `摘要失败明细必须带根因：${JSON.stringify(round.summary.failures[0])}`)
    const lines = readRunLogLines(realFs, cacheDir)
    assert.ok(lines.some(l => /ERROR 推送部分失败 1\/2 条（未送达消息下轮重试）/.test(l)),
      `run.log 必须留部分失败 ERROR 行：${JSON.stringify(lines)}`)
    assert.deepStrictEqual(
      alerts.filter(a => a.reason === 'push-fail').map(a => a.text),
      ['推送部分失败（成功 1 条 / 失败 1 条）：未送达的消息下轮重试，通道可能部分失效'],
      `push-fail 告警文案必须不变：${JSON.stringify(alerts)}`)
    assert.deepStrictEqual(h.cacheMessages().map(m => m.id), ['p1-f'],
      '只有推送成功的条目写缓存；失败条目下轮重试（不得当已处理）')
  })
})

// ===== O1：规则签名短路（真实 FilterStore + 真实 RuleEngine 驱动 _runPrepare）=====
// 为什么必须用真实存储层/规则引擎：短路命中时要复用的是「上一轮的 active + 编译产物 + 哈希」，
// 桩件无法证明「真的没读文件」与「真的没重编译」，只能证明我们自己写的调用形态。
// 这里的断言口径与 specs/O1.md 一致：规则没变 ⇒ 下一轮复用同一批对象；控制台保存（原子替换）⇒
// 下一轮必须重读并重编译（「保存后下一轮生效」的语义一字不改）。
function makeRulesHarness (tag, dirOverride, extra = {}) {
  const realFs = require('fs')
  const { createUtils, FILTER_FIELDS } = require('./xbk_utils')
  const { createRuleEngine } = require('./xbk_rules')
  const FilterStore = require('./xbk_filter_store')
  const storage = require('./xbk_storage')
  const Utils = createUtils({ fs: realFs, safeRe: (src, flags) => new RegExp(src, flags) })
  const compileUserRegex = (source, flags) => {
    try { return new RegExp(source, flags) } catch (e) { return null }
  }
  // isRe2Available 恒 true + compileUserRegex 走 V8：本仓既有单测的同一手法（断言非法正则/编译结果
  // 的形态，不依赖本机是否装了 re2）。
  const RuleEngine = createRuleEngine({ Utils, FILTER_FIELDS, compileUserRegex, isRe2Available: () => true })
  const dir = dirOverride || mkTmpFixture(tag) // dirOverride：让第二个实例读同一个缓存目录（独立读取方）
  const rulesFile = FilterStore.filterRulesPaths(dir).file
  const filter = {}
  for (const field of FILTER_FIELDS) filter[field] = ''
  filter.pingbibiaoti = '屏蔽标题甲'
  filter.pingbineirong = '屏蔽内容乙'
  filter.pingbitime = '30'
  realFs.writeFileSync(rulesFile, JSON.stringify({ schema: 1, revision: 1, filter }))
  const Config = {
    filter,
    keyword: { zkt_gjc: '' },
    cache: { dir, maxSize: 10000 },
    domain: 'https://example.com',
    template: { title: '{标题}', content: '{内容}' },
    api: { timeout: 10000, retry: 1 },
    timing: { pushInterval: 500, finalWait: 0 },
    push: { parallelLimit: 5, maxPerRun: 100 },
    alert: {},
    storage: {}
  }
  const App = createApp({
    Config,
    Utils,
    Formatter: {},
    RuleEngine,
    FilterEngine: {},
    MessageStore: {
      cacheDir: dir,
      init: () => {},
      readMessages: () => [],
      saveMessages: () => true,
      getFilePath: (name) => path.join(dir, name),
      _readFailed: {},
      _getTombstoneProcessStart: () => 0
    },
    FilterStore,
    Network: {},
    Pusher: {},
    fs: realFs,
    path,
    crypto,
    readSafeTextResult: storage.readSafeTextResult,
    writeAtomic: storage.writeAtomic,
    isRegularOrMissing: storage.isRegularOrMissing,
    STATE_TEXT_MAX_BYTES: 262144,
    DEFAULT_MAX_SIZE: 1048576,
    RE2C: {},
    RE2_WARN_STATE_FILE: 're2warn.state',
    RE2_MISSING_WARNING: 're2 missing',
    summarizeError: () => ({ message: '' }),
    PROFILE3: false,
    PROFILE3_BOOT_MARKS: [],
    prewarmDns: () => {},
    prewarmTls: () => {},
    getNotify: () => Promise.resolve(null),
    PKG_VERSION: '0.0.0',
    trimTrailingSlashes: (s) => s,
    compileUserRegex,
    // v3.531（O4-5）：规则 revision 变化时 App 调这个清空用户正则编译缓存——用例注入 spy 计数。
    clearUserRegexCache: extra.clearUserRegexCache || (() => {})
  })
  const ctxOf = () => ({
    dryRun: true,
    checkpoint: () => {},
    config: Config,
    safeConfigText: (v) => String(v),
    rules: { active: null, compiled: null, hash: '' },
    timings: { fetchMs: null, preprocessMs: null, cacheMs: null },
    warmup: { dns: null, tls: null, dnsSettled: false, tlsSettled: false, controller: null, cancelled: false }
  })
  return { dir, rulesFile, filter, App, ctxOf, realFs, RuleEngine }
}

// _runPrepare 会 console.debug 一行 + 可能的配置告警；用例只看 ctx，不看 stdout。
async function runPrepareQuiet (app, ctx) {
  const origDebug = console.debug
  const origWarn = console.warn
  console.debug = () => {}
  console.warn = () => {}
  try { await app._runPrepare(ctx) } finally {
    console.debug = origDebug
    console.warn = origWarn
  }
  return ctx
}

checkAsync('O1 规则签名：规则没变 ⇒ 第二轮跳过读盘/校验/编译，复用同一批对象（并发计数进 ctx.timings）', async () => {
  const h = makeRulesHarness('o1-reuse-')
  const first = await runPrepareQuiet(h.App, h.ctxOf())
  assert.strictEqual(first.rules.active.revision, 1, `首轮必须读到覆盖文件：${JSON.stringify(first.rules.active.source)}`)
  assert.strictEqual(first.timings.rulesReloaded, 1, '首轮必须重载一次')
  assert.strictEqual(first.timings.rulesReused, 0)
  const second = await runPrepareQuiet(h.App, h.ctxOf())
  assert.strictEqual(second.timings.rulesReused, 1, '第二轮必须命中签名短路（ctx.timings.rulesReused）')
  assert.strictEqual(second.timings.rulesReloaded, 1, '整个进程只应重载一次')
  assert.strictEqual(second.rules.active, first.rules.active, '命中时必须复用同一个 active 对象')
  assert.strictEqual(second.rules.compiled, first.rules.compiled, '命中时不得重新编译（同一对象）')
  assert.strictEqual(second.rules.hash, first.rules.hash, '命中时 filterHash 必须复用')
  const third = await runPrepareQuiet(h.App, h.ctxOf())
  assert.strictEqual(third.timings.rulesReused, 2, '之后每轮都命中（累计计数）')
})

checkAsync('O1 规则签名：控制台保存（原子替换）⇒ 下一轮必重读并重编译，新规则立即生效', async () => {
  const h = makeRulesHarness('o1-save-')
  const first = await runPrepareQuiet(h.App, h.ctxOf())
  // 与 scripts/console.js 保存同一形态：写临时文件 + rename 覆盖（ino 必变）
  const nextFilter = { ...h.filter, pingbibiaoti: '屏蔽标题甲-改' }
  const tmpFile = h.rulesFile + '.tmp'
  h.realFs.writeFileSync(tmpFile, JSON.stringify({ schema: 1, revision: 2, filter: nextFilter }))
  h.realFs.renameSync(tmpFile, h.rulesFile)
  const second = await runPrepareQuiet(h.App, h.ctxOf())
  assert.strictEqual(second.timings.rulesReloaded, 2, '保存后必须发生第二次重载')
  assert.strictEqual(second.rules.active.revision, 2, '下一轮必须读到新的 revision')
  assert.strictEqual(second.rules.active.filter.pingbibiaoti, '屏蔽标题甲-改', '新规则必须下一轮立即生效')
  assert.notStrictEqual(second.rules.compiled, first.rules.compiled, '规则变了必须重新编译')
  assert.notStrictEqual(second.rules.hash, first.rules.hash, '规则变了 filterHash 必须变（否则 _f 不会失效、改宽后漏推）')
})

check('O1 filter.hash：内容没变不写盘（inode 与 mtime 都不变）；内容变了必写', () => {
  const h = makeRulesHarness('o1-hash-')
  const hashPath = path.join(h.dir, 'filter.hash')
  const active = { degraded: false }
  const cacheName = 'push.json'
  // 期望内容由变量拼出（不是字面量断言）：本仓 CI 禁止「读文件文本再比字面量」，这里只用
  // ①字节数（量纲）②另一个 App 实例（独立读取方）的判定 来钉住「磁盘上就是这两行」。
  const expectedBytesOf = (hash) => Buffer.byteLength([cacheName, hash].join('\n'))
  h.App._invalidateFilteredCache({ active, cacheName, filterHash: 'hash-1', dryRun: false })
  const first = h.realFs.statSync(hashPath)
  assert.strictEqual(first.size, expectedBytesOf('hash-1'), '首次必须写出「缓存名 + hash」两行（且无多余字节）')
  h.App._invalidateFilteredCache({ active, cacheName, filterHash: 'hash-1', dryRun: false })
  const second = h.realFs.statSync(hashPath)
  assert.strictEqual(second.ino, first.ino, '内容没变 ⇒ 不得原子重写（inode 必须不变）')
  assert.strictEqual(second.mtimeMs, first.mtimeMs, '内容没变 ⇒ mtime 必须不变（每轮 7.4 ms 的 fsync 要省掉）')
  assert.strictEqual(second.size, first.size, '跳过写盘不得改动内容（字节数不变）')
  // 独立读取方：同目录另起一个 App 实例（等价于「下一轮换了个进程」）用同一 hash 也必须判定
  // 「已是最新」⇒ 磁盘上确实是本轮写的那两行；不是的话它会重写（inode 变）。
  const peer = makeRulesHarness('o1-hash-peer-', h.dir)
  peer.App._invalidateFilteredCache({ active, cacheName, filterHash: 'hash-1', dryRun: false })
  assert.strictEqual(peer.realFs.statSync(hashPath).ino, first.ino,
    '另一个实例用同一 hash 必须也跳过写盘（磁盘内容确实是那两行）')
  // 规则变了（hash 变）⇒ 必须写。
  // 不得断言「两次 stat 的 mtimeMs 严格不等」：两次写入可能落在同一个时间戳刻度里
  // （粗粒度 fs / 虚拟化时钟），内容确实变了却假红。改为先把 mtime 钉到 60 秒前再触发重写：
  // 只要真的走原子替换，新文件 mtime 必是当前时刻、严格晚于钉住的旧值（与 F2-1 同手法）。
  const pinnedMtime = new Date(Date.now() - 60 * 1000)
  h.realFs.utimesSync(hashPath, pinnedMtime, pinnedMtime)
  const pinned = h.realFs.statSync(hashPath)
  assert.strictEqual(pinned.ino, first.ino, '前置：钉 mtime 不得替换 inode')
  h.App._invalidateFilteredCache({ active, cacheName, filterHash: 'hash-2', dryRun: false })
  const third = h.realFs.statSync(hashPath)
  assert.strictEqual(third.size, expectedBytesOf('hash-2'), '内容变了必须写出新的两行')
  assert.notStrictEqual(third.ino, first.ino, '内容变了必须走原子重写（inode 变）')
  assert.ok(third.mtimeMs > pinned.mtimeMs,
    `内容变了必须重写并让 mtime 前进（实测 ${third.mtimeMs} vs 钉住的 ${pinned.mtimeMs}）`)
  peer.App._invalidateFilteredCache({ active, cacheName, filterHash: 'hash-2', dryRun: false })
  assert.strictEqual(peer.realFs.statSync(hashPath).ino, third.ino, '独立读取方确认新内容已落盘（同样跳过）')
})

// v3.531（O4-5）：_userReCache 按规则 revision 失效——首轮基线清一次（缓存本为空），同一
// revision 的后续轮次不再清（保证「同一份规则重复编译仍命中缓存」），revision 变化必清。
// 回退即红：删掉 _runPrepare 里的 clearUserRegexCache() 调用 ⇒ 第三轮仍是 1 次。
checkAsync('O4-5 规则 revision 变化才清用户正则缓存：首轮 1 次、同 revision 仍 1 次、revision 2 ⇒ 2 次', async () => {
  let clears = 0
  const h = makeRulesHarness('o4-clear-', null, { clearUserRegexCache: () => { clears += 1 } })
  const first = await runPrepareQuiet(h.App, h.ctxOf())
  assert.strictEqual(first.rules.active.revision, 1, '前置：首轮读到覆盖文件 revision 1')
  assert.strictEqual(clears, 1, `首轮基线必须清一次（实测 ${clears} 次）`)
  // 本用例驱动的只是常驻 worker 每轮复位链中的 **app 一步**（App._resetRunState，复位限频/告警态；
  // 一次性 spawn 天然是新进程）。这一步**不得**顺手清掉 rulesReuse.revisionKey：清了这里第二轮就会
  // 再清一次缓存 ⇒ 等于每轮关缓存，SYSTEM_CONTRACT 31(e)「用户正则编译缓存按规则 revision 失效」明禁。
  // ⚠️ 范围：worker 全量五步复位面（re2/app/filter/formatter/message-store，含「不得每轮清用户正则
  // 缓存」）由 test_worker_protocol 的 resetRunStateForWorker 用例守——本用例只覆盖 app 这一步，
  // 不能当作整条契约的证明。
  assert.strictEqual(h.App._resetRunState(), true, '前置：每轮复位入口必须返回 true')
  const second = await runPrepareQuiet(h.App, h.ctxOf())
  assert.strictEqual(second.timings.rulesReused, 1, '前置：同 revision 第二轮命中 O1 签名短路')
  assert.strictEqual(clears, 1, `同一 revision 经 _resetRunState 复位后仍不得再清（否则每次都丢缓存）：实测 ${clears} 次`)
  // 只咬 revisionKey 一个字段不够：把 rulesReuse.compiled 置空（revisionKey 保留）照样会重新编译、
  // clears 计数也不变，故按 O1 用例同形钉住复用产物本身——app 一步复位后仍必须是同一对象。
  assert.strictEqual(second.rules.compiled, first.rules.compiled,
    'app 一步复位后同 revision 必须复用同一 compiled 对象（置空 rulesReuse.compiled 即重新编译、缓存白留）')
  assert.strictEqual(second.rules.hash, first.rules.hash,
    'app 一步复位后同 revision 必须复用 filterHash（变了会让 _f 失效）')
  // 控制台保存形态：写临时文件 + rename 覆盖（ino 必变、revision 变 2）
  const tmpFile = h.rulesFile + '.tmp'
  h.realFs.writeFileSync(tmpFile, JSON.stringify({ schema: 1, revision: 2, filter: { ...h.filter, pingbibiaoti: '屏蔽标题丙' } }))
  h.realFs.renameSync(tmpFile, h.rulesFile)
  // 第三轮同样先复位（模拟常驻 worker 每轮都调），revision 变了仍必须清一次 ⇒ 2 次。
  assert.strictEqual(h.App._resetRunState(), true, '前置：第三轮前同样复位')
  const third = await runPrepareQuiet(h.App, h.ctxOf())
  assert.strictEqual(third.rules.active.revision, 2, '第三轮必须读到 revision 2')
  assert.strictEqual(clears, 2, `revision 变化必须清一次（实测 ${clears} 次）`)
  // revision 变了必须换新产物（复用即 = 改完规则仍按旧规则过滤、改宽后漏推）；先断言非空，
  // 避免「compiled 为 null 时 notStrictEqual 恒真」的假覆盖。
  assert.ok(third.rules.compiled, '第三轮必须产出编译结果（rules.compiled 非空）')
  assert.notStrictEqual(third.rules.compiled, first.rules.compiled,
    'revision 变化后 compiled 必须是新对象（复用旧对象 = 仍按 revision 1 的规则过滤）')
  assert.notStrictEqual(third.rules.hash, first.rules.hash,
    'revision 变化后 filterHash 必须变（否则 _f 不失效、改宽后漏推）')
})

// ===== g1：条件请求（ETag / If-Modified-Since）——304 早退与护栏 =====
// 这些用例直接驱动 App._runFetch/_runReused，注入假的 Network.fetchData：抓取阶段是 304 语义的
// 唯一落点，用集成套件（test_app.js）造「上一轮 200、这一轮 304」要跨轮维护 mock 头，代价更高。
const { parseRunSummaryLine: parseSummaryLine } = require('./xbk_state_schema')
const G1_PUSH_URL = 'https://t.local/plus/json/push.json'

function makeConditionalApp (fetchImpl, pushUrl = G1_PUSH_URL) {
  const calls = []
  const app = makeApp({
    Config: { api: { pushUrl } },
    Network: {
      fetchData: async (opts) => {
        calls.push(opts)
        return fetchImpl(opts, calls.length)
      }
    }
  })
  return { app, calls }
}

function g1Ctx () {
  return { runStart: Date.now() - 5, timings: {}, checkpoint: () => {}, warmup: {}, reused: false, fetched: null, dryRun: false, summary: null }
}

checkAsync('g1 无副本：首轮只要求验证码（不带条件头），200 后记住 ETag 与内容副本', async () => {
  const { app, calls } = makeConditionalApp(() => ({ notModified: false, data: [{ id: 1 }], etag: '"e1"', lastModified: 'LM' }))
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  assert.deepStrictEqual(calls[0], { meta: true }, '无本地副本时不得带 conditional（只要求回报验证码）')
  assert.deepStrictEqual(ctx.fetched, [{ id: 1 }], '200 的数据必须进 ctx.fetched')
  assert.strictEqual(ctx.reused, false, '200 轮不得被判成跳过')
  assert.deepStrictEqual(app._conditionalFetch, { url: G1_PUSH_URL, etag: '"e1"', lastModified: 'LM', body: [{ id: 1 }] },
    '200 后应记住验证码 + 内容副本（只存内存）')
  await app._runFetch(g1Ctx())
  assert.deepStrictEqual(calls[1], { conditional: { etag: '"e1"' } }, '有 ETag 时下一轮必须带 If-None-Match（ETag 优先于 Last-Modified）')
})

checkAsync('g1 只有 Last-Modified 时退回 If-Modified-Since，ETag 到位后优先用 ETag', async () => {
  const { app, calls } = makeConditionalApp(() => ({ notModified: false, data: [], etag: null, lastModified: 'Tue, 02 Dec 2025 00:00:00 GMT' }))
  await app._runFetch(g1Ctx())
  await app._runFetch(g1Ctx())
  assert.deepStrictEqual(calls[1], { conditional: { lastModified: 'Tue, 02 Dec 2025 00:00:00 GMT' } },
    '没有 ETag 时必须退回 If-Modified-Since（只带一个验证码）')
})

checkAsync('g1 304：本轮跳过（ctx.reused）、不解析、不改内容副本', async () => {
  const { app, calls } = makeConditionalApp(() => ({ notModified: true }))
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: [{ id: 1 }] }
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  assert.strictEqual(ctx.reused, true, '304 必须置 ctx.reused（_runLocked 据此早退）')
  assert.strictEqual(ctx.fetched, null, '304 轮不得产生抓取结果（下游不去重、不写缓存）')
  assert.strictEqual(calls.length, 1, '304 是成功结果，不得重拉')
  assert.deepStrictEqual(app._conditionalFetch.body, [{ id: 1 }], '304 不得清掉内容副本（下一轮还要用同一验证码）')
})

checkAsync('g1 护栏：304 但本地无副本 ⇒ 立刻无条件重拉一次并当成本轮数据', async () => {
  const { app, calls } = makeConditionalApp((_o, n) => n === 1
    ? { notModified: true }
    : { notModified: false, data: [{ id: 9 }], etag: '"e2"', lastModified: null })
  // 状态里只剩验证码、没有内容副本（正常写路径不可达；这里显式造出来打护栏）
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: null }
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  assert.strictEqual(calls.length, 2, '304 + 无副本必须无条件重拉一次')
  assert.strictEqual(calls[0].conditional.etag, '"e1"', '第一次必须是条件请求（正是它换来了 304）')
  assert.deepStrictEqual(calls[1], { meta: true }, '重拉不得再带条件头')
  assert.deepStrictEqual(ctx.fetched, [{ id: 9 }], '重拉到的内容必须当成本轮数据')
  assert.strictEqual(ctx.reused, false, '重拉成功后本轮不得被判成跳过')
  assert.strictEqual(app._conditionalFetch.etag, '"e2"', '重拉后应更新验证码')
})

checkAsync('A5 护栏兜底：重拉仍是 304 ⇒ 不当作「未修改」（置待办 + 强制全量 + 抛 protocol 错误）', async () => {
  const { app, calls } = makeConditionalApp(() => ({ notModified: true }))
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: 'LM', body: null }
  const lines = []
  app._writeRunLog = (line) => { lines.push(line) }
  const ctx = g1Ctx()
  // 旧实现：清空验证码后继续 reused=true（4 轮实测 0 告警、退出码 0、run.log 与正常 304 无法区分）
  await assert.rejects(app._runFetch(ctx), (e) => {
    assert.strictEqual(e.code, 'CONDITIONAL_FETCH_304_UNEXPECTED', '必须按协议异常抛出（退出码/告警由既有错误路径负责）')
    assert.strictEqual(e.failureKind, 'retryable', '这是一次可重试的上游异常，不是永久配置错误')
    return true
  })
  assert.strictEqual(calls.length, 2, '仍应尝试一次无条件重拉（同一轮最多一次，不循环）')
  assert.strictEqual(ctx.reused, false, '重拉还是 304 时绝不能标成「本轮跳过」')
  assert.strictEqual(app._forceFullFetch, true, '必须置「下一轮强制全量」，让下一轮无条件重拉')
  assert.deepStrictEqual(app._pendingWork, ['conditional-304'], `必须留下待办原因：${JSON.stringify(app._pendingWork)}`)
  assert.strictEqual(lines.filter(l => /条件请求护栏/.test(l)).length, 1, `run.log 必须留一行护栏 WARN：${JSON.stringify(lines)}`)
  // 下一轮：仍是强制全量（不带条件头），且不会因为「验证码还在」而重新发条件头
  const ctx2 = g1Ctx()
  await assert.rejects(app._runFetch(ctx2))
  assert.deepStrictEqual(calls.slice(2), [{ meta: true }, { meta: true }], '下一轮必须继续无条件全量拉（不可退回带条件头）')
  assert.deepStrictEqual(app._pendingWork, ['conditional-304'], '待办清单不得因反复撞上 304 而无限增长')
})

checkAsync('A5 首轮没带条件头却收到 304：同样不认（validators===null 不是「内容未修改」的证据）', async () => {
  const { app, calls } = makeConditionalApp(() => ({ notModified: true }))
  // 首轮：本地没有任何副本 ⇒ 请求不带条件头；上游（或代理）照样回 304
  const ctx = g1Ctx()
  await assert.rejects(app._runFetch(ctx), (e) => {
    assert.strictEqual(e.code, 'CONDITIONAL_FETCH_304_UNEXPECTED')
    assert.match(e.message, /没有携带条件头/, `错误文案必须点明「本轮没带条件头」：${e.message}`)
    return true
  })
  assert.strictEqual(calls[0] && calls[0].conditional, undefined, '首轮不得带条件头（没有本地副本）')
  assert.strictEqual(ctx.reused, false, '首轮 304 不得被当成「内容未修改」')
  assert.strictEqual(app._forceFullFetch, true, '必须置强制全量')
})

checkAsync('A3 待办清单：failed/truncated/缓存未落盘 都触发下一轮强制全量；dry-run 不新增也不清空', async () => {
  const app = makeApp()
  assert.deepStrictEqual(app._recordPendingWork({}), [], '没有待办时清单为空')
  assert.strictEqual(app._forceFullFetch, false, '没有待办时不得强制全量')
  assert.deepStrictEqual(app._recordPendingWork({ failed: 2 }), ['failed:2'], '推送失败必须记待办')
  assert.strictEqual(app._forceFullFetch, true, '有失败 ⇒ 下一轮强制全量')
  assert.deepStrictEqual(app._recordPendingWork({ truncated: 1 }), ['truncated:1'], '被截断同样记待办')
  assert.deepStrictEqual(app._recordPendingWork({ cacheSaved: false }), ['cache-save-failed'],
    '判重缓存没落盘 ⇒ 这批成功记录下一轮仍待重推')
  // dry-run：本轮结果为空，但**不得覆盖**既有待办——上一轮真实没做完的活要靠它强制下一轮全量拉
  assert.deepStrictEqual(app._recordPendingWork({ failed: 3, dryRun: true }), ['cache-save-failed'],
    `dry-run 不得用本轮（空）结果清掉既有待办：${JSON.stringify(app._pendingWork)}`)
  assert.strictEqual(app._forceFullFetch, true, 'dry-run 轮不得解除上一轮留下的强制全量')
  // 没有既有待办时单跑 dry-run：不新增待办、也不置强制全量
  app._setPendingWork([])
  assert.deepStrictEqual(app._recordPendingWork({ failed: 3, truncated: 2, cacheSaved: false, dryRun: true }), [],
    'dry-run 按设计不推送、不写缓存，它的「没推」不是待办')
  assert.strictEqual(app._forceFullFetch, false, '没有既有待办时 dry-run 不得置强制全量')
})

checkAsync('A3 跨轮：真轮待办 → dry-run 轮 → 真轮仍强制全量（dry-run 清空待办/消耗强制标记都会变红）', async () => {
  // 正常上游：带条件头才回 304
  const { app, calls } = makeConditionalApp((opts) => (opts && opts.conditional
    ? { notModified: true }
    : { notModified: false, data: [{ id: 3 }], etag: '"p3"', lastModified: null }))
  const ctx1 = g1Ctx()
  await app._runFetch(ctx1) // 真轮：全量拉，拿回验证码
  app._recordPendingWork({ failed: 2 }) // 真轮留下的待办
  assert.deepStrictEqual(app._pendingWork, ['failed:2'], `前置：真轮应留下待办：${JSON.stringify(app._pendingWork)}`)
  // dry-run 轮：**真的**走一次 _runFetch（dryRun:true）——它照样会全量拉一次，但不推送、不写缓存，
  // 一条待办也没做掉 ⇒ 不得消耗「下一轮强制全量」（旧实现正是在这里调 _markFullFetchDone 清掉标记）。
  const lines = []
  app._writeRunLog = (line) => { lines.push(line) }
  await app._runFetch({ ...g1Ctx(), dryRun: true })
  assert.deepStrictEqual(calls[1], { meta: true }, `dry-run 轮有待办 ⇒ 首跳就不得带条件头：${JSON.stringify(calls[1])}`)
  assert.deepStrictEqual(app._pendingWork, ['failed:2'],
    `dry-run 不得清掉上一轮的真实待办：${JSON.stringify(app._pendingWork)}`)
  assert.strictEqual(app._forceFullFetch, true, 'dry-run 轮不得消耗「下一轮强制全量」')
  assert.strictEqual(lines.filter(l => /WARN 上一轮留下待办/.test(l)).length, 1,
    `dry-run 轮同样要写「上一轮留下待办」WARN：${JSON.stringify(lines)}`)
  // 下一轮（真跑）：仍不得带条件头（否则这一跳就是 304，待办被静默跳过）
  const ctx2 = g1Ctx()
  await app._runFetch(ctx2)
  assert.deepStrictEqual(calls[2], { meta: true },
    `dry-run 保留了待办 ⇒ 真轮第一跳不得带条件头（不得靠护栏重拉兜底）：${JSON.stringify(calls)}`)
  assert.strictEqual(calls.length, 3, `下一真轮只许一次请求（护栏重拉会变成 4 次）：${JSON.stringify(calls)}`)
  assert.strictEqual(ctx2.reused, false, '真轮不得走 304 早退')
  assert.deepStrictEqual(ctx2.fetched, [{ id: 3 }], '真轮必须真的全量拉到数据')
  assert.strictEqual(lines.filter(l => /WARN 上一轮留下待办/.test(l)).length, 2,
    '真轮同样有待办 ⇒ 两轮各写一行同口径 WARN')
})

checkAsync('A3 双保险：强制标记被别处清掉但待办仍在 ⇒ 仍然不带条件头（判据不只依赖 _forceFullFetch）', async () => {
  // 正常上游：带条件头才回 304。若判据只看 _forceFullFetch，这里第一跳就会带 If-None-Match ⇒ 304
  // ⇒ 护栏重拉（calls 变 2），正是 dry-run 消耗标记后那一真轮的实测症状。
  const { app, calls } = makeConditionalApp((opts) => (opts && opts.conditional
    ? { notModified: true }
    : { notModified: false, data: [{ id: 7 }], etag: '"p7"', lastModified: null }))
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: [{ id: 1 }] }
  app._setPendingWork(['failed:1']) // 待办在
  app._forceFullFetch = false // 派生标志被别处清掉（本例只改这个标志，清单本身不动）
  assert.strictEqual(app._conditionalValidators(), null,
    '待办非空就必须返回 null，不能只看可能被清掉的 _forceFullFetch')
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  assert.deepStrictEqual(calls, [{ meta: true }],
    `有待办时第一跳必须无条件、且不得靠护栏重拉兜底：${JSON.stringify(calls)}`)
  assert.strictEqual(ctx.reused, false, '有待办时不得走 304 早退')
  assert.deepStrictEqual(ctx.fetched, [{ id: 7 }], '必须真的全量拉到数据')
})

checkAsync('A3 有待办 ⇒ 不带条件头（哪怕验证码与内容副本都还在）', async () => {
  const { app, calls } = makeConditionalApp(() => ({ notModified: false, data: [{ id: 5 }], etag: '"e5"', lastModified: null }))
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: [{ id: 1 }] }
  assert.deepStrictEqual(app._conditionalValidators(), { etag: '"e1"' }, '前置：无待办时应带 ETag')
  app._setPendingWork(['failed:1'])
  assert.strictEqual(app._conditionalValidators(), null, '有待办时不得再带条件头')
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  assert.deepStrictEqual(calls[0], { meta: true }, '向 Network 请求时也必须不带 conditional')
  assert.strictEqual(ctx.reused, false, '强制全量轮不得走 304 早退')
  assert.deepStrictEqual(ctx.fetched, [{ id: 5 }], '全量拉的数据必须进 ctx.fetched（后续才会重推待办条目）')
  assert.strictEqual(app._forceFullFetch, false, '全量拉成功后必须清掉强制标记（下一轮恢复条件请求）')
  assert.deepStrictEqual(app._conditionalFetch.etag, '"e5"', '全量拉成功后刷新验证码')
})

checkAsync('A5 周期兜底：连续 N 轮条件请求后无条件全量拉一次（N 可配，默认 360 轮 / 30 分钟）', async () => {
  const origRounds = process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS
  process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS = '1'
  try {
    // 正常上游：带条件头 ⇒ 304；不带 ⇒ 200 全量
    const { app, calls } = makeConditionalApp((opts) => (opts && opts.conditional
      ? { notModified: true }
      : { notModified: false, data: [{ id: 77 }], etag: '"e7"', lastModified: null }))
    const lines = []
    app._writeRunLog = (line) => { lines.push(line) }
    const ctx1 = g1Ctx()
    await app._runFetch(ctx1) // 第 1 轮：无副本 ⇒ 全量，拿回验证码
    assert.deepStrictEqual(calls[0], { meta: true }, '第 1 轮没有副本 ⇒ 全量拉')
    assert.strictEqual(app._conditionalGuard.rounds, 0, '全量拉后兜底轮次归零')
    const ctx2 = g1Ctx()
    await app._runFetch(ctx2) // 第 2 轮：带条件头 ⇒ 304（rounds=1）
    assert.deepStrictEqual(calls[1], { conditional: { etag: '"e7"' } }, '第 2 轮应带条件头')
    assert.strictEqual(ctx2.reused, true, '第 2 轮是可信 304 ⇒ 跳过')
    const ctx3 = g1Ctx()
    await app._runFetch(ctx3) // 第 3 轮：兜底到期（rounds>=1）⇒ 强制全量
    assert.deepStrictEqual(calls[2], { meta: true }, '兜底到期时本轮不得带条件头')
    assert.strictEqual(ctx3.reused, false, '兜底轮必须真的全量拉，不许再跳过')
    assert.deepStrictEqual(ctx3.fetched, [{ id: 77 }], '兜底轮必须拿到数据')
    assert.strictEqual(app._conditionalGuard.rounds, 0, '全量拉后兜底窗口重新计时')
    assert.strictEqual(lines.filter(l => /周期兜底到期/.test(l)).length, 1, `run.log 必须留一行兜底 WARN：${JSON.stringify(lines)}`)
  } finally {
    if (origRounds === undefined) delete process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS
    else process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS = origRounds
  }
})

checkAsync('S3x 预演 + 周期兜底到期：本轮不带条件头，但不得置「下一轮强制全量」', async () => {
  const origRounds = process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS
  process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS = '1'
  try {
    // 正常上游：带条件头 ⇒ 304；不带 ⇒ 200 全量
    const { app, calls } = makeConditionalApp((opts) => (opts && opts.conditional
      ? { notModified: true }
      : { notModified: false, data: [{ id: 88 }], etag: '"e8"', lastModified: null }))
    app._writeRunLog = () => {}
    await app._runFetch(g1Ctx()) // 真轮：无副本 ⇒ 全量拉，拿回验证码
    await app._runFetch(g1Ctx()) // 条件轮：304 ⇒ 兜底轮次 +1
    assert.strictEqual(app._conditionalGuard.rounds, 1, '前置：条件轮必须累计兜底轮次')
    assert.strictEqual(app._conditionalGuardDue(), true, '前置：轮数阈值 1 已到 ⇒ 兜底到期')
    const ctx = { ...g1Ctx(), dryRun: true }
    await app._runFetch(ctx)
    assert.deepStrictEqual(calls[2], { meta: true }, `兜底到期的预演轮首跳不得带条件头：${JSON.stringify(calls)}`)
    assert.strictEqual(ctx.reused, false, '兜底轮必须真的全量拉，不许再跳过')
    assert.deepStrictEqual(ctx.fetched, [{ id: 88 }], '预演轮也要看到本轮全量拉到的数据')
    assert.strictEqual(app._forceFullFetch, false, '预演轮的兜底到期不得置「下一轮强制全量」（它不推送、不写缓存）')
    assert.strictEqual(app._conditionalGuard.rounds, 1, '预演轮不得重置兜底窗口（下一真轮仍要真的全量拉一次）')
  } finally {
    if (origRounds === undefined) delete process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS
    else process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS = origRounds
  }
})

checkAsync('S3y 预演 + 过滤规则指纹变化：本轮不带条件头，但不得置「下一轮强制全量」/不得更新指纹', async () => {
  // 正常上游：带条件头 ⇒ 304；不带 ⇒ 200 全量
  const { app, calls } = makeConditionalApp((opts) => (opts && opts.conditional
    ? { notModified: true }
    : { notModified: false, data: [{ id: 89 }], etag: '"e9"', lastModified: null }))
  app._writeRunLog = () => {}
  await app._runFetch({ ...g1Ctx(), rules: { hash: 'h1' } })
  assert.strictEqual(app._conditionalFilterHash, 'h1', '前置：真轮应记下本轮的过滤指纹')
  assert.deepStrictEqual(app._conditionalValidators(), { etag: '"e9"' }, '前置：下一轮应能带上验证码')
  const ctx = { ...g1Ctx(), dryRun: true, rules: { hash: 'h2' } }
  await app._runFetch(ctx)
  assert.deepStrictEqual(calls[1], { meta: true }, `规则指纹变化的预演轮首跳不得带条件头：${JSON.stringify(calls)}`)
  assert.strictEqual(ctx.reused, false, '规则指纹变化轮不得走 304 早退')
  assert.deepStrictEqual(ctx.fetched, [{ id: 89 }], '预演轮必须看到全量拉到的数据')
  assert.strictEqual(app._forceFullFetch, false, '预演轮的规则指纹变化不得置「下一轮强制全量」（变化要留给下一真轮消费）')
  assert.strictEqual(app._conditionalFilterHash, 'h1', '预演轮不得把新指纹写进验证码状态（下一真轮仍须因指纹变化全量拉）')
})

checkAsync('A5 周期兜底的非法配置回落默认并告警（0/负数/小数/文本都不是「立刻全量」）', async () => {
  const name = 'XBK_CONDITIONAL_FULL_FETCH_MS'
  const orig = process.env[name]
  try {
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      process.env[name] = bad
      const { app } = makeConditionalApp(() => ({ notModified: false, data: [], etag: null, lastModified: null }), G1_PUSH_URL)
      assert.strictEqual(app._conditionalGuardDue(), false, `非法值 ${bad} 不得让兜底立即触发`)
    }
  } finally {
    if (orig === undefined) delete process.env[name]
    else process.env[name] = orig
  }
})

checkAsync('S7 readPositiveIntEnv 走 Utils.num：空白/非法/0/负数回落默认，且告警只发一次', async () => {
  const name = 'XBK_CONDITIONAL_FULL_FETCH_ROUNDS'
  const orig = process.env[name]
  const origWarn = console.warn
  const warns = []
  console.warn = (line) => { warns.push(String(line)) }
  try {
    for (const bad of ['', '   ', 'abc', '-1', '0']) {
      process.env[name] = bad
      const { app } = makeConditionalApp(() => ({ notModified: false, data: [], etag: null, lastModified: null }))
      // 回退默认 360：rounds=0 时必须「未到期」。若空白/非法值被当成 0（Number('') 的老路），
      // 判据 rounds >= 0 立刻成立 ⇒ 每轮都白做一次全量拉。
      assert.strictEqual(app._conditionalGuardDue(), false,
        `非法值 ${JSON.stringify(bad)} 必须回落默认（不得当成 0 ⇒ 每轮都判「兜底到期」）`)
    }
    const hits = warns.filter(line => line.includes(name) && line.includes('已回落到默认'))
    assert.strictEqual(hits.length, 1, `非法/空白值必须告警且只告警一次：${JSON.stringify(warns)}`)
    assert.match(hits[0], /应为正整数/, `告警必须说明应为正整数：${hits[0]}`)
    // 空白必须是**第一条**告警：旧实现 `if (text === '') return fallback` 静默回落、一声不响，
    // 运维把环境变量写成空串时只会看到「兜底定期触发」，永远不知道配置被忽略了。
    assert.match(hits[0], /空白/, `空白值必须自己触发告警（不得静默回落）：${hits[0]}`)
    // 合法正整数照常生效（证明判据不是「永远回落默认」）
    process.env[name] = '2'
    const { app } = makeConditionalApp(() => ({ notModified: false, data: [], etag: null, lastModified: null }))
    app._conditionalGuard.rounds = 2
    assert.strictEqual(app._conditionalGuardDue(), true, '合法正整数必须生效（rounds=2 >= 2）')
  } finally {
    console.warn = origWarn
    if (orig === undefined) delete process.env[name]
    else process.env[name] = orig
  }
})

checkAsync('S4 护栏重拉 200 后重置兜底窗口：rounds 归零、下一轮照常带条件头（不被兜底逼成全量）', async () => {
  const origRounds = process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS
  process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS = '1' // 让「有没有重置」一眼可判：rounds>=1 必到期
  try {
    // 第 1 跳：带条件头 ⇒ 304；护栏重拉（无条件）⇒ 200 带新验证码
    const { app, calls } = makeConditionalApp((opts, n) => n === 1
      ? { notModified: true }
      : { notModified: false, data: [{ id: 9 }], etag: '"e2"', lastModified: null })
    // 状态里只剩验证码、没有内容副本（正是「护栏重拉」分支：正常写路径两者同时保存）
    app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: null }
    const ctx = g1Ctx()
    await app._runFetch(ctx)
    assert.strictEqual(calls.length, 2, '304 + 无副本必须无条件重拉一次')
    assert.deepStrictEqual(calls[1], { meta: true }, '重拉不得再带条件头')
    assert.deepStrictEqual(ctx.fetched, [{ id: 9 }], '重拉到的内容必须当成本轮数据')
    assert.strictEqual(app._conditionalGuard.rounds, 0,
      `护栏重拉成功 = 一次无条件全量拉成功 ⇒ 兜底窗口必须归零（实测 ${app._conditionalGuard.rounds}）`)
    // 下一轮：窗口已重置 ⇒ 照常带条件头。若没重置，rounds=1 >= 1 立刻被判「兜底到期」⇒ {meta:true}
    const ctx2 = g1Ctx()
    await app._runFetch(ctx2)
    assert.deepStrictEqual(calls[2], { conditional: { etag: '"e2"' } },
      `下一轮必须恢复条件请求（不得被兜底判据逼成一次不必要的全量拉）：${JSON.stringify(calls[2])}`)
  } finally {
    if (origRounds === undefined) delete process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS
    else process.env.XBK_CONDITIONAL_FULL_FETCH_ROUNDS = origRounds
  }
})

checkAsync('B9 空串/非字符串验证码（app 层）：不发 conditional、退回全量拉', async () => {
  for (const dirty of [{ etag: '' }, { etag: 123 }, { lastModified: '' }, { etag: null, lastModified: 123 }, { etag: {}, lastModified: [] }]) {
    const { app, calls } = makeConditionalApp(() => ({ notModified: false, data: [], etag: null, lastModified: null }))
    app._conditionalFetch = { url: G1_PUSH_URL, etag: null, lastModified: null, body: [{ id: 1 }], ...dirty }
    assert.strictEqual(app._conditionalValidators(), null, `脏验证码不得被当成验证码：${JSON.stringify(dirty)}`)
    await app._runFetch(g1Ctx())
    assert.deepStrictEqual(calls[0], { meta: true }, `脏验证码（${JSON.stringify(dirty)}）时不得发出 conditional（空 If-None-Match 会被当通配符判 304）`)
  }
})

checkAsync('B10 开关只认字符串 0：false/off/空串/1 都算开启，只有 0 关闭', async () => {
  const orig = process.env.XBK_CONDITIONAL_FETCH
  const app = makeApp()
  try {
    for (const [value, enabled] of [['0', false], ['false', true], ['off', true], ['', true], ['1', true]]) {
      process.env.XBK_CONDITIONAL_FETCH = value
      assert.strictEqual(app._conditionalEnabled(), enabled,
        `XBK_CONDITIONAL_FETCH=${JSON.stringify(value)} 时必须 ${enabled ? '开启' : '关闭'}（文档承诺：只认字符串 0）`)
    }
  } finally {
    if (orig === undefined) delete process.env.XBK_CONDITIONAL_FETCH
    else process.env.XBK_CONDITIONAL_FETCH = orig
  }
})

checkAsync('B11 304 轮关键副作用一律不写，摘要经生产分类器判「无失败」', async () => {
  const { classifySummary } = require('./xbk_failure_policy')
  const { app } = makeConditionalApp(() => ({ notModified: true }))
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: [{ id: 1 }] }
  const touched = []
  app._updateReport = async () => { touched.push('report') }
  app._writeSimilarWindow = () => { touched.push('similar'); return true }
  app._writeTextAtomic = (p) => { touched.push(`write:${p}`); return true }
  app._invalidateFilteredCache = () => { touched.push('filter-hash') }
  app._updateChannelHealth = async () => { touched.push('channel-health') }
  const lines = []
  app._writeRunLog = (line) => { lines.push(line) }
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  const summary = app._runReused(ctx)
  assert.deepStrictEqual(touched, [],
    `304 轮不得写日报累计/近似去重窗口/过滤 hash（这些是「内容变了」才该动的副作用）：${JSON.stringify(touched)}`)
  assert.strictEqual(lines.length, 1, '304 轮只写一行摘要（连带 WARN 都不该有）')
  // ④ 真实调用生产分类器：可信 304（无待办）必须判「无失败」，退出码 0
  assert.strictEqual(classifySummary(summary), null,
    `304 摘要必须经 classifySummary 判为无失败（不得用 cachesaved 近似代理）：${JSON.stringify(summary)}`)
  assert.strictEqual(app._pendingWork.length, 0, '304 轮不得凭空产生待办')
})

checkAsync('g1 注入的旧 Network 返回裸数组（旧返回值）：按全量数据处理、不误判 304', async () => {
  const { app } = makeConditionalApp(() => [{ id: 3 }])
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: [{ id: 1 }] }
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  assert.deepStrictEqual(ctx.fetched, [{ id: 3 }], '裸数组必须当成本轮数据（不是 undefined）')
  assert.strictEqual(ctx.reused, false, '不得把旧返回值误判成「未修改」')
  assert.strictEqual(app._conditionalFetch.etag, null, '旧形状没有验证码可记 ⇒ 清空，下一轮继续全量拉')
})

checkAsync('g1 304 摘要行：reused=1、计数全 0、cachesaved=1（可被生产解析器读回）', async () => {
  const { app } = makeConditionalApp(() => ({ notModified: true }))
  app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: [{ id: 1 }] }
  const lines = []
  app._writeRunLog = (line) => { lines.push(line) }
  const ctx = g1Ctx()
  await app._runFetch(ctx)
  const summary = app._runReused(ctx)
  assert.strictEqual(lines.length, 1, '304 轮到 run.log 只写一行摘要')
  const parsed = parseSummaryLine(lines[0].trim())
  assert.ok(parsed, `摘要行必须能被生产解析器解析：${JSON.stringify(lines[0])}`)
  assert.strictEqual(parsed.extras.reused, 1, 'run.log 必须有 reused=1 这个可核对标记')
  assert.deepStrictEqual(parsed.counters, { total: 0, dedup: 0, filtered: 0, truncated: 0, pushed: 0, failed: 0 },
    '304 轮摘要计数必须全 0（控制台统计与推送口径不被污染）')
  assert.strictEqual(parsed.extras.cachesaved, 1, '304 轮不是落盘失败（cachesaved=0 会被控制台标「未落盘」）')
  assert.strictEqual(summary.reused, true)
  assert.strictEqual(summary.cacheSaved, true, 'cacheSaved=false 会被 classifySummary 判成可重试失败 ⇒ 非零退出码')
})

checkAsync('g1 开关关闭（XBK_CONDITIONAL_FETCH=0）：按旧口径无参调用、不带条件头、不认 304', async () => {
  const origFlag = process.env.XBK_CONDITIONAL_FETCH
  process.env.XBK_CONDITIONAL_FETCH = '0'
  try {
    // 开关关闭时 Network 只能走旧路径：返回值就是数组本身（不是 meta 形状）
    const { app, calls } = makeConditionalApp(() => [{ id: 7 }])
    app._conditionalFetch = { url: G1_PUSH_URL, etag: '"e1"', lastModified: null, body: [{ id: 1 }] }
    const ctx = g1Ctx()
    await app._runFetch(ctx)
    assert.strictEqual(calls[0], undefined, '开关关闭时必须无参调用 fetchData()（与改动前逐字一致）')
    assert.deepStrictEqual(ctx.fetched, [{ id: 7 }], '开关关闭时数据照常进 ctx.fetched')
    assert.strictEqual(ctx.reused, false, '开关关闭时不得有「跳过本轮」这条路径')
  } finally {
    if (origFlag === undefined) delete process.env.XBK_CONDITIONAL_FETCH
    else process.env.XBK_CONDITIONAL_FETCH = origFlag
  }
})

checkAsync('g1 换源（pushUrl 变了）不得复用旧验证码；服务端不给验证码时自动降级为全量拉', async () => {
  const { app, calls } = makeConditionalApp(() => ({ notModified: false, data: [], etag: null, lastModified: null }))
  app._conditionalFetch = { url: 'https://old.local/plus/json/push.json', etag: '"old"', lastModified: null, body: [{ id: 1 }] }
  await app._runFetch(g1Ctx())
  assert.deepStrictEqual(calls[0], { meta: true }, '换源后旧验证码作废：第一轮不得带条件头')
  assert.strictEqual(app._conditionalFetch.etag, null, '服务端没给 ETag 时必须清空验证码')
  assert.strictEqual(app._conditionalFetch.url, G1_PUSH_URL, '状态应记到当前 pushUrl 上')
  const ctx2 = g1Ctx()
  await app._runFetch(ctx2)
  assert.deepStrictEqual(calls[1], { meta: true }, '没有验证码时下一轮继续全量拉（绝不发空条件头）')
})

// ===== 分类屏蔽（pingbifenlei）行级限定词：全角冒号 U+FF1A 兼容（v3.543）=====
// 中文输入法默认全角冒号：「大类：食品饮料」若不被识别为前缀行，整行会被当简单正则编译
// （含「大类：」字面串 ⇒ 永不命中），分类屏蔽静默失效且保存成功。这组用例锁定引擎侧的唯一
// 识别点：行首前缀的半角/全角冒号等价，其余文本（空行/无前缀行/只写前缀不给值的行）逐字保持
// 原语义；store 侧（test_filter_store.js）另有一组对同一配置的保存闸门断言。
check('pingbifenlei 前缀行：全角冒号与半角同义（splitCategoryScopedLines + compileRules 命中）', () => {
  const { createRuleEngine } = require('./xbk_rules')
  const { createUtils, FILTER_FIELDS } = require('./xbk_utils')
  const realFs = require('fs')
  const Utils = createUtils({ fs: realFs, safeRe: (src, flags) => new RegExp(src, flags) })
  const compileUserRegex = (source, flags) => {
    try { return new RegExp(source, flags) } catch (e) { return null }
  }
  // 与生产同口径的简单引擎（isRe2Available 恒 true + V8 编译即可覆盖判定语义）。
  const engine = createRuleEngine({ Utils, FILTER_FIELDS, compileUserRegex, isRe2Available: () => true })

  assert.deepStrictEqual(engine.splitCategoryScopedLines('大类：食品饮料\n细类：乳品乳饮'),
    [{ line: '食品饮料', scope: 'cate' }, { line: '乳品乳饮', scope: 'subcate' }],
    '全角冒号前缀必须与半角一样被剥掉（且细类/大类 scope 各自正确）')
  // 半角输入行为不变（回归护栏：归一化不得改动本来就能识别的行）
  assert.deepStrictEqual(engine.splitCategoryScopedLines('大类:食品饮料\n细类:乳品乳饮'),
    [{ line: '食品饮料', scope: 'cate' }, { line: '乳品乳饮', scope: 'subcate' }],
    '半角冒号输入的行为必须逐字不变')
  // 行首空白先 trim，再归一（用户从别处粘贴常带缩进）
  assert.deepStrictEqual(engine.splitCategoryScopedLines('  大类：食品饮料  '),
    [{ line: '食品饮料', scope: 'cate' }], 'trim 后的行首前缀同样必须识别')
  // 无前缀 ⇒ null（走原简单/切块路径）；行内全角冒号不得被当成前缀
  assert.strictEqual(engine.splitCategoryScopedLines('饮料\n咖啡'), null, '无前缀行仍必须返回 null（简单路径不变）')
  assert.strictEqual(engine.splitCategoryScopedLines('饮料：可乐'), null, '行内全角冒号不是前缀，不得触发 multi')
  // v3.543 修补：只写前缀不给值不算限定词行 ⇒ 无前缀行 ⇒ 整字段走简单模式（行为同 v3.542）
  assert.strictEqual(engine.splitCategoryScopedLines('大类：\n细类：'), null,
    '只写前缀不算限定词行 ⇒ 返回 null（走简单模式，而不是空数组）')
  const barePrefix = engine.compileRules({ pingbifenlei: '细类：' })
  assert.strictEqual(barePrefix.pingbifenlei._type, 're',
    '只写前缀的行必须按普通行编译成简单正则（不得是 null/multi——否则计数与编译面不一致）')
  assert.ok(barePrefix.pingbifenlei.source.includes('细类：'),
    '普通行必须逐字保留原全角前缀（不得归一成半角，也不得剥掉）')

  // 行为面：编译出的 multi 规则必须真的命中各自的大类/细类文本
  const compiled = engine.compileRules({ pingbifenlei: '细类：乳品乳饮' })
  assert.strictEqual(compiled.pingbifenlei._type, 'multi', '全角前缀行必须编译成 multi（否则整行是永不命中的字面正则）')
  assert.strictEqual(engine.matchesCompiled(compiled.pingbifenlei, '任意分类', '', { subcate: '乳品乳饮' }), true,
    '全角细类行必须命中 subcate 文本')
  assert.strictEqual(engine.matchesCompiled(compiled.pingbifenlei, '任意分类', '', { subcate: '其他' }), false,
    'subcate 不匹配时不得命中')
  assert.strictEqual(engine.matchesCompiled(compiled.pingbifenlei, '乳品乳饮', ''), false,
    '不传 altTexts 时 scope 行一律不命中（默认判定面不变）')
})

// ===== 异步用例执行（必须留在文件末尾）=====
// F3 自检探针：恒返回 'skip' 的 async 用例。drain 的 skip 分支（`if (await fn() === 'skip') continue`）
// 必须被断言锁住——探针被计成 passed 时下面的自检与声明数对账同时变红。
const ASYNC_SKIP_PROBE = '自检探针（async drain 恒 skip）'
checkAsync(ASYNC_SKIP_PROBE, async () => skip(ASYNC_SKIP_PROBE, '自检探针：本条按设计恒跳过'))
// C5-004：drain 原先夹在文件中间，靠「for…of 读活数组 + 循环体 await 让出」才顺带跑到后面注册的
// 用例——drain 一旦前移、或注册前出现真正的异步等待，那些用例会静默不跑且没有计数对账。
// 现在：① 移到文件末尾；② 先快照 asyncChecks 再跑；③ 对账「声明数 === 结算数」。
;(async () => {
  const pending = asyncChecks.slice()
  // 逐条记录 (passed/skipped/failed) 增量：F3 的自检要据此证明「跳过既没进 passed、也没漏进 skipped」。
  const deltas = new Map()
  for (const [name, fn] of pending) {
    const before = { passed, skipped, failed }
    let outcome = 'pass'
    let timer = null
    try {
      const work = Promise.resolve().then(fn)
      work.catch(() => {}) // 超时后 work 仍可能迟到 reject，避免 unhandledRejection 带崩套件
      const result = await Promise.race([
        work,
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`用例超时 ${CASE_TIMEOUT_MS}ms（内部 await 未返回）`)), CASE_TIMEOUT_MS)
        })
      ])
      if (result === 'skip') outcome = 'skip'
      else passed++
    } catch (e) {
      outcome = 'fail'
      failed++
      failures.push(`${name} :: ${e.message}`)
    } finally {
      if (timer) clearTimeout(timer)
    }
    deltas.set(name, {
      outcome,
      passed: passed - before.passed,
      skipped: skipped - before.skipped,
      failed: failed - before.failed
    })
  }
  // 自检（评审二轮 F3）：async 跳过必须「passed 不增 / skipped+1 / 原文留档」。
  // 回退 drain 的 `continue` ⇒ 探针 passed+1（skip() 又已让 skipped+1）⇒ 本条立刻红。
  try {
    const probe = deltas.get(ASYNC_SKIP_PROBE)
    assert.ok(probe, `前置：async 探针必须真的被执行（${ASYNC_SKIP_PROBE}）`)
    assert.strictEqual(probe.outcome, 'skip', `async 探针必须走 skip 分支（实测 ${probe.outcome}）`)
    assert.strictEqual(probe.passed, 0, `async 跳过不得让 passed +1（实测 +${probe.passed}）`)
    assert.strictEqual(probe.skipped, 1, `async 跳过必须让 skipped 恰好 +1（实测 +${probe.skipped}）`)
    assert.strictEqual(probe.failed, 0, 'async 跳过不得计入 failed')
  } catch (e) {
    failed++
    failures.push(`自检：async drain 的 skip 记账 :: ${e.message}`)
  }
  console.log(`通过 ${passed} / 失败 ${failed}${skipped ? ` / 跳过 ${skipped}` : ''}（声明 ${declared} 例）`)
  if (skipped) {
    for (const t of skips) console.log(`  ⏭️  ${t}`)
  }
  if (failed > 0) {
    for (const f of failures) console.log(`  ❌ ${f}`)
  }
  if (passed + failed + skipped !== declared) {
    console.log(`  ❌ 用例计数对账失败：声明 ${declared} 例，实际结算 ${passed + failed + skipped} 例（${declared - passed - failed - skipped} 例永远不会被执行）`)
    process.exit(1)
  }
  process.exit(failed > 0 ? 1 : 0)
})().catch(e => { console.error(e); process.exitCode = 1 })
