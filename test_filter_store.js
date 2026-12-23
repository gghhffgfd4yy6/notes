'use strict'

// F3：过滤预算在**模块加载**时探测一次并钉住。测试钉 softCap，保证 CI 与本机同预算；没有它，
// 共享 runner 的 MemAvailable/磁盘余量差异会让「整份字节预算」类断言随机器漂移。
// 必须在 require xbk_filter_store 之前设置（加载期读 process.env）。
// F4：生产默认已抬到 1 MiB，这里仍钉 512 KiB——它是「覆盖档」的代表值，且一大批 F3 夹具的字节数
// 是按 512 KiB 造的；1 MiB 默认档由下面的 F4 用例显式断言。
const TEST_SOFT_CAP_BYTES = 524288
process.env.XBK_FILTER_SOFT_CAP_BYTES = String(TEST_SOFT_CAP_BYTES)

// xbk_filter_store.js 单元测试（S1-store）
// 覆盖：字段白名单/schema/revision/长度/控制字符、### 行语法、嵌套量词、RE2 不可用、
//       编译结果对账、合并优先级、覆盖文件缺失/损坏/last-known-good、生效快照往返、
//       路径 helper（含备份名防路径穿越）、resetStoreStateForTests。
//
// 隔离口径：全部通过临时 cacheDir 驱动，**不 require xbk_function_v3**、不触碰 Config.filter；
// 文件末尾与 exit 钩子双重清理临时目录（断言失败提前 exit 也不留残骸）。
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const nodeCrypto = require('node:crypto')
const sha256Text = (s) => nodeCrypto.createHash('sha256').update(s).digest('hex')
const sha256File = (p) => nodeCrypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
// S2：结构断言走 S0 工具层（AST 视图），不再把「源码文本里有没有这个片段」当断言。
const { loadModel } = require('./test_support/source_model')

// 本文件按 AST 定位的两个小工具（找「这个对象字段的值是什么」「这次调用传了哪些实参」）：
// 原先那两条用例在 scripts/console.js 里 find 一行再比片段，格式化/lint 重排就假红。
function walkAst (node, visit) {
  if (!node || typeof node.type !== 'string') return
  visit(node)
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue
    const value = node[key]
    if (Array.isArray(value)) value.forEach((child) => walkAst(child, visit))
    else if (value && typeof value.type === 'string') walkAst(value, visit)
  }
}

function keyName (node) {
  if (!node) return null
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal') return String(node.value)
  return null
}

// `paths.file` / `FilterStore.appliedLastGoodUsed` 这类静态成员路径（裸标识符原样返回）；
// 计算成员与其它形态返回 null。
function memberPathOf (node) {
  if (!node) return null
  if (node.type === 'Identifier') return node.name
  if (node.type !== 'MemberExpression' || node.computed) return null
  const base = node.object.type === 'Identifier' ? node.object.name : memberPathOf(node.object)
  return base ? base + '.' + keyName(node.property) : null
}

const { createRuleEngine } = require('./xbk_rules')
const { FILTER_FIELDS } = require('./xbk_utils')
const {
  FILTER_RULE_FIELDS,
  FILTER_RULES_SCHEMA,
  FILTER_LIMITS,
  LASTGOOD_MAX_BYTES,
  APPLIED_MAX_BYTES,
  filterRulesPaths,
  validateFilterRules,
  mergeActiveFilter,
  // TTL（临时屏蔽词）
  FILTER_TTL_SCHEMA,
  FILTER_TTL_MAX_ENTRIES,
  FILTER_TTL_LINE_MAX_LEN,
  FILTER_TTL_MIN_MS,
  FILTER_TTL_MAX_MS,
  emptyTtl,
  validateTtl,
  addTtlEntry,
  applyTtl,
  reconcileTtl,
  mergeActiveFilterWithTtl,
  loadFilterRules,
  // O1：签名短路入口与它的进程内状态工厂（签名为 (dev,ino,size,mtimeNs,ctimeNs)）
  loadFilterRulesCached,
  createRulesReuseCache,
  writeLastGoodFile,
  readLastGood,
  writeAppliedSnapshot,
  appliedLastGoodUsed,
  readAppliedSnapshot,
  scanPreviewRecords,
  countUnescapedAlternations,
  FILTER_MAX_ALTERNATIONS_PER_MAIN_FIELD,
  FILTER_MAX_ALTERNATIONS_PER_FIELD,
  maxAlternationsOfField,
  filterLimitsReport,
  // F4：GET 读面的响应体组装（lastGoodUsed 口径 / merged 视图 / 保存响应的去重字段摘要）
  buildFilterGetPayload,
  dedupedFieldsOf,
  resetStoreStateForTests,
  // F3：预算纯函数 / 加载期解析 / fail-closed 校验 / 派生读上限（都要直测，不靠「读代码」当门禁）
  computeFilterCapacity,
  resolveFilterLimits,
  normalizeFilterLimits,
  computeDerivedReadLimits,
  readCapacityFile,
  readFieldMaxLen,
  fieldMaxLenOf,
  FILTER_CAPACITY_FILE,
  FILTER_CAPACITY_SCHEMA,
  FILTER_SOFT_CAP_ENV,
  FILTER_CACHE_DIR_ENV,
  FILTER_MAIN_FIELDS,
  FILTER_MIN_TOTAL_BYTES,
  FILTER_FIELD_MAX_LEN,
  FILTER_MAX_TOTAL_BYTES,
  FILTER_DEFAULT_SOFT_CAP_BYTES,
  FILTER_RESERVE_BYTES,
  // F4：主字段硬顶 + 每字符字节数（1 MiB 默认档的公式断言要用）
  FILTER_MAIN_CHARS_MAX,
  FILTER_BYTES_PER_CHAR
} = require('./xbk_filter_store')
// C10-019：直调收紧入口的用例需要拿到函数本身（走 loadFilterRules 的集成路径看不到收紧分支）。
const { enforceOwnerOnlyMode, isOwnerOnlyFile } = require('./scripts/owner-only-mode')

// 循环依赖防线：本模块不得在加载链上 require 主入口（xbk_function_v3 → xbk_app → FilterStore）。
assert.strictEqual(
  Object.keys(require.cache).some(file => /xbk_function_v3\.js$/.test(file)),
  false,
  'xbk_filter_store.js 的加载链不得 require xbk_function_v3（会形成循环依赖）'
)

const compileUserRegex = (source, flags) => {
  try { return new RegExp(source, flags) } catch (e) { return null }
}
const RuleEngine = createRuleEngine({
  Utils: {
    safeGet: (obj, key) => (obj === null || obj === undefined ? undefined : obj[key]),
    safeErrorText: (error, fallback = '') => (error && error.message ? String(error.message) : fallback),
    parseTime: () => null,
    daysFrom: () => 0
  },
  FILTER_FIELDS: FILTER_RULE_FIELDS,
  compileUserRegex,
  isRe2Available: () => true
})
const deps = { RuleEngine, compileUserRegex, re2Available: true }
// 缺 re2 的真实形态：compileUserRegex 恒返回 null——xbk_function_v3 在无 re2 时**不回退 V8**
// （见其 :52 注释），用户过滤正则一律编译失败。旧夹具用的是真 `new RegExp`，于是「无 re2」路径
// 其实从来没被走到：任何 compileOk 都成功，C9-010 那类「唯一可用规则被误拒」的缺陷在测试里不可见。
const noRe2Deps = { ...deps, re2Available: false, compileUserRegex: () => null }

// 覆盖文件**读端**上限（F3：动态预算的 readMaxBytes，启动钉住）。LKG（F4-1 R3）与生效快照
// （P2 返工）两组用例都要拿它当「包装前的基线」——包装后的文件若仍按这个上限读就会静默判 tooLarge，
// 故常量提到前面，避免用例受声明顺序影响（TDZ）。夹具按派生值构造，不再写死 256 KiB。
const RULES_READ_MAX_BYTES = FILTER_LIMITS.readMaxBytes
// 保存闸门 5 的**接受阈值**（整份预算 − revision 余量）：写侧比读侧更严，两者不得混用。
const SAVE_ACCEPT_MAX_BYTES = FILTER_LIMITS.rulesFileMaxBytes - FILTER_LIMITS.saveHeadroomBytes
// 每字段的写预算（perField[field].chars）与读上限（readFieldMaxLen，≥ 今日的 16,000）。
const writeCharsOf = (field) => FILTER_LIMITS.perField[field].chars
const readCharsOf = (field) => readFieldMaxLen(field)

// 代码默认层夹具：含非字符串值（pingbilouzhu: 123）与额外非白名单键，用于验证「只取 11 字段 + String 安全化」。
const DEFAULTS = {
  pingbifenlei: '默认分类',
  pingbibiaoti: '默认标题',
  zhanxianbiaoti: '',
  pingbibiaotiplus: '',
  pingbineirong: '默认内容',
  zhanxianneirong: '',
  pingbineirongplus: '',
  pingbilouzhu: 123,
  zhanxianlouzhu: '',
  pingbilouzhuplus: '',
  pingbitime: '5',
  bogus: '不是白名单字段'
}

// ── Stryker 插桩沙箱的源码形状断言闸（T1）─────────────────────────────────
// 变异运行时 Stryker 把被变异的源文件插桩：表达式包成 stryMutAct_*/stryCov_*，且由它自己的
// printer 重排版（实测 `readSafeTextResult(paths.file, X, {` → `... , stryMutAct_9fa48("3014")
// ? {} : (stryCov_9fa48("3014"), {`）。于是「读源文件 + 按源码文本断言」的用例在沙箱里必假红，
// 与功能无关。命中插桩时**只跳过那几条源码形状断言**并单独计数（不冒充通过），同一用例里的
// 行为断言照跑；正常运行时守卫恒不命中，原断言照常执行。
// 判据用 AST：插桩后的表达式就是 `stryMutAct_<hash>(…)` 这族**调用**，看调用名即可——比比对源码
// 文本更准（注释/字符串里出现同样字面量不会误判成已插桩）。
const INSTRUMENTED_SOURCES = (() => {
  const hit = new Set()
  for (const rel of ['scripts/console.js']) {
    let calls = []
    try {
      calls = Array.from(loadModel(rel).calls)
    } catch (e) {
      // 读不到/解析不了按「未插桩」处理：守卫不命中，原断言照常执行并响亮失败（不吞异常）
      calls = []
    }
    if (calls.some((name) => name.startsWith('stryMutAct_'))) hit.add(rel)
  }
  return hit
})()
let sourceShapeSkipped = 0
// 容量探测环境受限时跳过 F3 用例的计数：跳过必须可见，否则「CI 绿」分不清「跑过且过」与「根本没跑」。
let capacityCaseSkipped = 0
function skipIfInstrumented (label, rel = 'scripts/console.js') {
  if (!INSTRUMENTED_SOURCES.has(rel)) return false
  sourceShapeSkipped++
  console.log(`  ⏭️ ${label}：Stryker 沙箱内 ${rel} 已插桩，源码形状断言不适用`)
  return true
}

let pass = 0
let fail = 0
function test (name, fn) {
  let result
  try {
    result = fn()
  } catch (e) {
    fail++
    process.exitCode = 1
    console.error(`  ❌ ${name}: ${e.message}`)
    return
  }
  // C5-023：本 harness 是同步的。返回 Promise 的用例此前会被直接记成通过——pass++ 与 ✅ 先执行，
  // 断言失败/异常在微任务里才抛（可能发生在「结果：N 通过 / 0 失败」打印之后），于是出现「先记绿、
  // 随后在微任务里炸」的假绿。异步用例的结果本 harness 无法判定，故当场判红而不是乐观记过。
  if (result && typeof result.then === 'function') {
    fail++
    process.exitCode = 1
    if (typeof result.catch === 'function') result.catch(() => {}) // 挂个 handler，避免 unhandledRejection 打崩进程掩盖这条结论
    console.error(`  ❌ ${name}: 用例返回 Promise——同步 harness 无法判定异步结果（请改成同步用例）`)
    return
  }
  pass++
  console.log(`  ✅ ${name}`)
}
function expectError (result, field, code, label) {
  assert.strictEqual(result.ok, false, `${label}：应校验失败`)
  assert.ok(
    result.errors.some(item => item.field === field && item.code === code),
    `${label}：期望 ${field}/${code}，实际 ${JSON.stringify(result.errors)}`
  )
}
function readJson (file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
// 读文本 + 取 stat 必须走同一个 fd：先 statSync(path) 再 readFileSync(path) 是 TOCTOU 形状
// （CodeQL js/file-system-race），而且两次按路径取值可能落到两个不同的 inode 上——本文件正是用
// inode 证明「到底有没有写盘」，路径级两次取值会把这条判据本身做成竞态。open → fstat → read 全程
// 钉在同一份 inode 上，返回值可以直接用于「内容一字不动 / inode 未变」的断言。
function readTextAndStat (file) {
  const fd = fs.openSync(file, 'r')
  try {
    const text = fs.readFileSync(fd, 'utf8')
    const stat = fs.fstatSync(fd)
    return { text, stat }
  } finally {
    fs.closeSync(fd)
  }
}
function writeJson (file, value) {
  fs.writeFileSync(file, JSON.stringify(value))
}
function writeRaw (file, text) {
  fs.writeFileSync(file, text)
}
// 排序比较器一律走显式 code-unit（与 run_mutation.js:247 / test_mutation_ranges.js 的 byCodeUnit 同口径）：
// 不依赖 locale，也不触发 Array#sort 默认的「字符串化后比较」。
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-filter-store-'))
process.once('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (e) { /* 忽略 */ } })
let dirSeq = 0
const makeDir = () => {
  const dir = path.join(tmp, `case-${++dirSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

console.log('=== xbk_filter_store.js 单元测试 ===')

// ===== 常量与字段契约 =====
test('FILTER_RULE_FIELDS 与 xbk_utils.FILTER_FIELDS 同源（10 字段 + pingbitime）', () => {
  assert.deepStrictEqual(FILTER_RULE_FIELDS.slice(0, 10), FILTER_FIELDS)
  assert.strictEqual(FILTER_RULE_FIELDS[10], 'pingbitime')
  assert.strictEqual(FILTER_RULE_FIELDS.length, 11)
  assert.ok(Object.isFrozen(FILTER_RULE_FIELDS), '字段清单必须冻结，防止调用方就地改写')
  assert.strictEqual(FILTER_RULES_SCHEMA, 1)
})

// ===== 闸门 1：schema / revision / 白名单 / 类型 / 长度 / 控制字符 =====
test('v3.391 保存时按行自动去重（大小写/首尾空格差异算同一条，保留首次原样）', () => {
  const filter = {
    pingbibiaoti: '牙膏\n车厘子\n牙膏\n\n 牙膏 \nZDM\nzdm',
    pingbineirong: 'a###分类A\na###分类A\nb###分类B'
  }
  const result = validateFilterRules({ schema: 1, revision: 0, filter }, deps)
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
  assert.strictEqual(result.value.pingbibiaoti, '牙膏\n车厘子\nZDM', '重复行只留首次出现的原样文本，空行丢弃')
  assert.strictEqual(result.value.pingbineirong, 'a###分类A\nb###分类B', '### 多行规则同样按行去重')
  assert.deepStrictEqual(result.deduped, { pingbibiaoti: 3, pingbineirong: 1 }, '按字段回报去掉的条数')
})

test('v3.391 无重复时 deduped 为空对象，value 与入参逐字一致', () => {
  const filter = { pingbibiaoti: '牙膏\n牙刷', pingbitime: '8' }
  const result = validateFilterRules({ schema: 1, revision: 0, filter }, deps)
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
  assert.deepStrictEqual(result.deduped, {})
  assert.strictEqual(result.value.pingbibiaoti, '牙膏\n牙刷')
  assert.strictEqual(result.value.pingbitime, '8')
})

test('合法规则通过校验并原样返回已提交字段（不做 trim 改写）', () => {
  const filter = {
    pingbibiaoti: ' 屏蔽词 ',
    pingbineirong: 'a###分类A\nb###分类B',
    pingbitime: '5'
  }
  const result = validateFilterRules({ schema: 1, revision: 0, filter }, deps)
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
  assert.deepStrictEqual(result.value, filter)
  assert.deepStrictEqual(result.wideMatch, [])
  assert.deepStrictEqual(filter, {
    pingbibiaoti: ' 屏蔽词 ',
    pingbineirong: 'a###分类A\nb###分类B',
    pingbitime: '5'
  }, '校验不得就地改写入参')
})

test('C9-012 整份规则文件的字节预算：全字段按写预算填满必须通过、超预算拒绝（错误体带 limit/actual）', () => {
  // 写预算的形状由 reserve 公式保证：11 个字段按 perField 填满（UTF-8 3 字节/字）必须落在
  // 「整份预算 − revision 余量」之内。这是「单字段闸门挡不住多字段累积」的另一半——单字段闸门
  // 放行的组合也不得把文件写到读端读不回的大小。
  const full = {}
  for (const field of FILTER_RULE_FIELDS) {
    // pingbitime 是数字型字段：'0' × n 的 Number 是 0（合法天数）。它比中文少 2 B/字符，
    // 全份字节数因此少算约 4 KB —— 贴边断言的 16 KiB 容差已覆盖。
    full[field] = field === 'pingbitime' ? '0'.repeat(writeCharsOf(field)) : '中'.repeat(writeCharsOf(field))
  }
  const fullBytes = Buffer.byteLength(JSON.stringify({ schema: 1, revision: 0, filter: full }), 'utf8')
  const okFull = validateFilterRules({ schema: 1, revision: 0, filter: full }, deps)
  assert.strictEqual(okFull.ok, true, `全字段写满必须仍能保存：${JSON.stringify(okFull.errors)}`)
  assert.ok(fullBytes <= SAVE_ACCEPT_MAX_BYTES,
    `全字段写满（${fullBytes} 字节）必须落在写入接受阈值 ${SAVE_ACCEPT_MAX_BYTES} 之内`)
  assert.ok(fullBytes >= SAVE_ACCEPT_MAX_BYTES - 16 * 1024,
    `贴边：全字段写满必须落在预算近端（${fullBytes} vs ${SAVE_ACCEPT_MAX_BYTES}，差 >16 KiB 说明 reserve 公式已失效）`)
  // 闸门 5 守的是**字符口径之外**的真实膨胀：孤立代理项会被 JSON.stringify 写成 \udXXX（6 字节/码元），
  // 两个主字段各 80,000 码元就是 ≈ 937 KB > 写入接受阈值 ⇒ 必须 400——否则保存 200、下一轮读端判
  // tooLarge、整份规则被静默丢弃（用户看到「保存成功但不生效」）。
  const filter = {
    pingbibiaoti: '\ud800'.repeat(writeCharsOf('pingbibiaoti')),
    pingbineirong: '\ud800'.repeat(writeCharsOf('pingbineirong'))
  }
  const result = validateFilterRules({ schema: 1, revision: 0, filter }, deps)
  assert.strictEqual(result.ok, false, '整份超过写入接受阈值必须拒绝保存')
  const err = result.errors.find(e => e.code === 'too_large')
  assert.ok(err, `应给出 too_large 错误码：${JSON.stringify(result.errors).slice(0, 400)}`)
  assert.strictEqual(err.field, 'filter', '字段归属必须是 filter（整份而非某一字段超限）')
  assert.strictEqual(err.limit, SAVE_ACCEPT_MAX_BYTES,
    '错误体必须给出真正的判定阈值（整份预算 − revision 余量），不是读硬顶 readMaxBytes')
  const actualBytes = Buffer.byteLength(JSON.stringify({ schema: 1, revision: 0, filter }), 'utf8')
  assert.strictEqual(err.actual, actualBytes, '错误体必须给出实际字节数')
  assert.ok(err.actual > err.limit, 'actual 必须真的超过 limit（否则这条用例什么都没测）')
  // 文案形态「<数字> 字节」用逐字符扫描判定：Sonar javascript:S8786 把 `\d+ 字节` 判成可回溯
  // （量词 + 字面量），而这条判据需要的只是「' 字节' 前面紧邻一位数字」；扫描与 /\d+ 字节/ 等价
  // （多个 ' 字节' 出现处逐个看），无回溯面，代价 O(文案长度)。
  // 循环条件是纯终止条件（`at >= 0`）：offset 0 是**有效命中位置**，兼作终止条件会让
  // ' 字节 70000 字节' 这种「首个命中在开头」的文案直接退出、漏掉后面的数字。
  const hasByteCount = (text) => {
    const unit = ' 字节'
    for (let at = text.indexOf(unit); at >= 0; at = text.indexOf(unit, at + unit.length)) {
      const prev = text[at - 1]
      if (prev >= '0' && prev <= '9') return true
    }
    return false
  }
  assert.ok(hasByteCount(err.message) && err.message.includes(String(SAVE_ACCEPT_MAX_BYTES)),
    `错误文案必须给出实际字节数与真正的判定阈值：${err.message}`)
  // 文案不得再把读硬顶当成拒绝阈值（F3 两旋钮已分道：accept = 整份预算 − 32 ≤ readMaxBytes）。
  assert.ok(!err.message.includes('超过读端上限'),
    `文案不得再引用读硬顶当判定阈值（用户按它删到提示值仍可能保存失败）：${err.message}`)
  // 与 /\d+ 字节/ 的对拍：两条正向（含 offset 0 的边界）+ 一条反向控制，逐面与正则对齐。
  // ① offset 0：旧实现 `at > 0` 把 0 当「没找到」退出，' 字节 70000 字节' 被判 false。
  assert.strictEqual(hasByteCount(' 字节 70000 字节'), true,
    '首个「 字节」在 offset 0 时必须继续看后面的命中（at > 0 会漏成 false，而 /\\d+ 字节/ 为 true）')
  assert.strictEqual(hasByteCount('整份 70000 字节，上限 65536 字节'), true,
    '普通文案（数字紧邻「 字节」）必须命中')
  assert.strictEqual(hasByteCount('没有数字的 字节 文案'), false,
    '「 字节」前面没有数字时不得误判（防「一律 true」让上面两条失去鉴别力）')
  // 对照：把规则砍到预算内就必须通过（防「一律拒绝」让上面失去鉴别力）
  const small = { pingbibiaoti: '中'.repeat(writeCharsOf('pingbibiaoti')) }
  const okSmall = validateFilterRules({ schema: 1, revision: 0, filter: small }, deps)
  assert.strictEqual(okSmall.ok, true, JSON.stringify(okSmall.errors))
})

test('C9-012 读路径不得把「已可读」的合法覆盖文件按闸门 5 判 corrupt（(接受阈值, readMaxBytes] 区间）', () => {
  // 落盘形状只比请求体多约 13 字节包装 ⇒ (写入接受阈值, readMaxBytes] 这段覆盖文件是真实存量
  // （手改、旧版本写出、或另一个进程用更大的预算写的）。读路径必须照常加载；保存路径仍按自己的
  // 阈值拒绝。闸门 5 落在 validateFilterRules 里，读路径的 deepValidationError 复用同一函数，
  // 若忘了 fromDisk 跳过，这些「读得到、结构也合法」的文件会被重新序列化量字节 ⇒ too_large ⇒ corrupt，
  // 生产每轮降级、规则静默不生效。
  resetStoreStateForTests()
  const buildAtBytes = (target) => {
    const filter = {}
    const fields = FILTER_RULE_FIELDS.filter(field => field !== 'pingbitime')
    for (const field of FILTER_RULE_FIELDS) filter[field] = ''
    filter.pingbitime = '5'
    const size = () => Buffer.byteLength(JSON.stringify({ schema: 1, revision: 0, filter }), 'utf8')
    let remaining = target - size()
    for (const field of fields) {
      // 逐字段不得超过**读**上限（parseOverrideFields 会按 readFieldMaxLen 判超长）。
      const maxChars = readCharsOf(field)
      const cn = Math.max(0, Math.min(maxChars, Math.floor(remaining / 3)))
      filter[field] = '线'.repeat(cn)
      remaining -= cn * 3
      const ascii = Math.max(0, Math.min(maxChars - cn, remaining))
      filter[field] += 'a'.repeat(ascii)
      remaining -= ascii
      if (remaining <= 0) break
    }
    assert.strictEqual(size(), target, `夹具必须恰为 ${target} 字节`)
    return filter
  }
  // 三个点：写入接受阈值 +1（保存必拒、读取必须照常）、整份预算、读硬顶（读端上限本身）。
  for (const target of [SAVE_ACCEPT_MAX_BYTES + 1, FILTER_LIMITS.rulesFileMaxBytes, RULES_READ_MAX_BYTES]) {
    const dir = makeDir()
    const file = filterRulesPaths(dir).file
    const filter = buildAtBytes(target)
    writeJson(file, { schema: 1, revision: 3, filter })
    assert.strictEqual(fs.statSync(file).size, target, `夹具文件字节数必须恰为 ${target}`)
    const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps })
    assert.strictEqual(loaded.source, 'override',
      `${target} 字节的可读合法覆盖文件必须照常生效：${JSON.stringify(loaded.error || {})}`)
    assert.strictEqual(loaded.degraded, false)
    assert.strictEqual(loaded.revision, 3)
  }
  // 对照 1：同一份内容走**保存**路径仍必须被拒绝（不得借读路径放行「保存后下轮必被丢弃」的内容）。
  // 它同时会撞单字段闸（小字段 16,000 > 写预算 1,000）——这正说明该体积只能手改产生；整份字节闸
  // 本身另由上面 C9-012 的孤立代理项用例钉住（那条是**只**撞字节闸的形状）。
  const tooBig = validateFilterRules({ schema: 1, revision: 3, filter: buildAtBytes(SAVE_ACCEPT_MAX_BYTES + 1) }, deps)
  assert.strictEqual(tooBig.ok, false, '超过写入接受阈值的内容不得借读路径放行')
  assert.ok(tooBig.errors.length > 0, '保存路径必须给出拒绝原因')
  // 对照 2：真正超过读硬顶的覆盖文件仍按 tooLarge 判 corrupt（读路径不放松读端上限）
  const overDir = makeDir()
  writeRaw(filterRulesPaths(overDir).file, JSON.stringify({ schema: 1, revision: 4, filter: buildAtBytes(RULES_READ_MAX_BYTES + 1) }))
  const over = loadFilterRules({ cacheDir: overDir, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(over.source, 'corrupt', '超过读硬顶的覆盖文件必须仍判损坏（读端上限不变）')
  assert.match(over.error.message, /不可读（tooLarge）/)
})

test('revision 缺省按 0 通过（/validate 可只带 filter）', () => {
  const result = validateFilterRules({ filter: { pingbibiaoti: 'x' } }, deps)
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
})

test('未知字段被拒绝', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'x', evil: 'y' } }, deps), 'evil', 'unknown_field', '未知字段')
})

test('非字符串值被拒绝', () => {
  for (const bad of [123, true, {}, ['x'], null]) {
    expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: bad } }, deps), 'pingbibiaoti', 'not_string', `非字符串 ${String(bad)}`)
  }
})

test('超长字段被拒绝（逐字段等于写上限通过 / +1 拒绝；错误体带 limit/actual）', () => {
  for (const field of FILTER_RULE_FIELDS) {
    const limit = writeCharsOf(field)
    // pingbitime 是数字型字段：'0' × n 的 Number 是 0（合法天数）；其余字段用 'a'。
    const unit = field === 'pingbitime' ? '0' : 'a'
    const okBoundary = validateFilterRules({ revision: 0, filter: { [field]: unit.repeat(limit) } }, deps)
    assert.strictEqual(okBoundary.ok, true,
      `${field} 恰好等于写上限 ${limit} 必须通过：${JSON.stringify(okBoundary.errors)}`)
    const over = validateFilterRules({ revision: 0, filter: { [field]: unit.repeat(limit + 1) } }, deps)
    const err = over.errors.find(item => item.code === 'too_long' && item.field === field)
    assert.ok(err, `${field} 超过上限 ${limit} 必须给 too_long：${JSON.stringify(over.errors).slice(0, 300)}`)
    assert.strictEqual(err.limit, limit, `${field} 的 too_long 必须带 limit=${limit}`)
    assert.strictEqual(err.actual, limit + 1, `${field} 的 too_long 必须带 actual=${limit + 1}`)
    assert.ok(err.message.includes(String(limit)), `${field} 文案必须给出上限：${err.message}`)
  }
  // 未知字段：写侧返回 0（一律拒绝），读侧回落到今日常量 16,000——两边都不许是「无限」。
  assert.strictEqual(fieldMaxLenOf('evil'), 0, '未知字段的写上限必须是 0（一律拒绝），不得回落成无限')
  assert.strictEqual(readFieldMaxLen('evil'), 16000, '未知字段的读上限回落到今日常量，不是无限')
  // 读路径（fromDisk）按读上限判：存量 16,000 字符的小字段不得被判 too_long（写上限只有 1000）。
  const legacy = { pingbifenlei: 'a'.repeat(16000) }
  const written = validateFilterRules({ schema: 1, revision: 0, filter: legacy }, deps)
  assert.ok(written.errors.some(item => item.code === 'too_long'), '写路径必须按 1000 拒绝 16,000 字符的小字段')
  const fromDisk = validateFilterRules({ schema: 1, revision: 0, filter: legacy }, deps, { fromDisk: true })
  assert.strictEqual(fromDisk.ok, true, `读路径必须仍能读回存量 16,000 字符的小字段：${JSON.stringify(fromDisk.errors)}`)
})

test('控制字符被拒绝，\\n \\r \\t 允许', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a\u0000b' } }, deps), 'pingbibiaoti', 'control_char', 'NUL')
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a\u001Fb' } }, deps), 'pingbibiaoti', 'control_char', 'US')
  const allowed = validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a\tb\r\nc' } }, deps)
  assert.strictEqual(allowed.ok, true, JSON.stringify(allowed.errors))
})

test('schema 错误被拒绝（数字/字符串都严格比对）', () => {
  expectError(validateFilterRules({ schema: 2, revision: 0, filter: {} }, deps), 'schema', 'schema_mismatch', 'schema=2')
  expectError(validateFilterRules({ schema: '1', revision: 0, filter: {} }, deps), 'schema', 'schema_mismatch', "schema='1'")
})

test('空/非法 revision 被拒绝（null/空串/负数/小数/数字字符串）', () => {
  for (const bad of [null, '', -1, 1.5, '3', Number.NaN]) {
    expectError(validateFilterRules({ revision: bad, filter: {} }, deps), 'revision', 'invalid_revision', `revision=${String(bad)}`)
  }
})

test('输入形状非法时返回结构化错误而不是抛错', () => {
  expectError(validateFilterRules(null, deps), 'filter', 'invalid_input', 'null 输入')
  expectError(validateFilterRules({ revision: 0, filter: null }, deps), 'filter', 'invalid_filter', 'filter=null')
  expectError(validateFilterRules({ revision: 0, filter: [] }, deps), 'filter', 'invalid_filter', 'filter=数组')
  expectError(validateFilterRules({ revision: 0, filter: {} }, null), 'filter', 'deps_invalid', '缺 deps')
})

// ===== 闸门 2：### 行语法 =====
test('### 超过两段被拒绝', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a###b###c' } }, deps), 'pingbibiaoti', 'too_many_segments', '三###')
})

test('多行中缺少 ### 分隔符的行被拒绝', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a###b\n只是文本' } }, deps), 'pingbibiaoti', 'missing_separator', '缺分隔符')
})

test('### 行值为空被拒绝', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a###   ' } }, deps), 'pingbibiaoti', 'empty_value', '空值')
})

test('纯空白简单规则等同空值', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: '   ' } }, deps), 'pingbibiaoti', 'empty_value', '空白')
})

test('pingbifenlei 不允许 ### 多行语法', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbifenlei: 'a###b' } }, deps), 'pingbifenlei', 'multiline_not_supported', 'pingbifenlei ###')
})

test('pingbifenlei 的 大类:/细类: 前缀行按 multi 编译并通过闸门 4（v3.540）', () => {
  const value = '饮料\n细类:乳品乳饮\n大类:食品饮料'
  const result = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, deps)
  assert.strictEqual(result.ok, true, `前缀行配置应通过校验，实际 ${JSON.stringify(result.errors)}`)
  const compiled = deps.RuleEngine.compileRules({ pingbifenlei: value })
  assert.strictEqual(compiled.pingbifenlei._type, 'multi', '前缀行应编译为 multi')
  assert.deepStrictEqual(compiled.pingbifenlei.rules.map(rule => rule.scope), ['category', 'subcate', 'cate'], '规则 scope 应与行顺序对应')
})

test('pingbifenlei 全角冒号前缀（大类：/细类：）与半角同义：保存通过且按 multi 编译（v3.543）', () => {
  // 中文输入法默认全角冒号：此前整行被当简单正则（含「大类：」字面串，永不命中），
  // 保存也「成功」——分类屏蔽静默失效。这里锁定保存闸门 4 与编译形态都按前缀行处理。
  const value = '饮料\n细类：乳品乳饮\n大类：食品饮料'
  const result = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, deps)
  assert.strictEqual(result.ok, true, `全角前缀行配置应通过校验，实际 ${JSON.stringify(result.errors)}`)
  assert.strictEqual((result.errors || []).some(e => e.code === 'compile_mismatch'), false, '不得出现 compile_mismatch')
  const compiled = deps.RuleEngine.compileRules({ pingbifenlei: value })
  assert.strictEqual(compiled.pingbifenlei._type, 'multi', '全角前缀行应编译为 multi')
  assert.deepStrictEqual(compiled.pingbifenlei.rules.map(rule => rule.scope), ['category', 'subcate', 'cate'], '全角前缀行的 scope 应与行顺序对应')
  assert.deepStrictEqual(compiled.pingbifenlei.rules.map(rule => rule.val.source), ['饮料', '乳品乳饮', '食品饮料'],
    '剥前缀后的规则值必须只剩分类名（不得把「细类：」等字面串编进正则）')
})

test('pingbifenlei 半角+全角前缀混用：逐行识别且命中各自 scope（v3.543）', () => {
  const value = '大类:食品饮料\n细类：乳品乳饮'
  const result = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, deps)
  assert.strictEqual(result.ok, true, `混用前缀行配置应通过校验，实际 ${JSON.stringify(result.errors)}`)
  const compiled = deps.RuleEngine.compileRules({ pingbifenlei: value })
  assert.deepStrictEqual(compiled.pingbifenlei.rules.map(rule => rule.scope), ['cate', 'subcate'], '混用时各行 scope 必须各自正确')
  const rule = compiled.pingbifenlei
  assert.strictEqual(deps.RuleEngine.matchesCompiled(rule, '任意分类', '', { cate: '食品饮料', subcate: '其他' }), true,
    '半角大类行应命中 cate 文本')
  assert.strictEqual(deps.RuleEngine.matchesCompiled(rule, '任意分类', '', { cate: '其他', subcate: '乳品乳饮' }), true,
    '全角细类行应命中 subcate 文本')
  assert.strictEqual(deps.RuleEngine.matchesCompiled(rule, '任意分类', '', { cate: '其他', subcate: '其他' }), false,
    '两类文本都不匹配时不得命中')
})

test('pingbifenlei 行内全角冒号不算前缀：无前缀行仍是简单正则、文本逐字保留（v3.543）', () => {
  // 归一化只作用于**行首**的「大类/细类 + 冒号」；「饮料：可乐」这类行必须维持原简单正则路径。
  const value = '饮料：可乐'
  const result = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, deps)
  assert.strictEqual(result.ok, true, `含全角冒号的普通行应通过校验，实际 ${JSON.stringify(result.errors)}`)
  const compiled = deps.RuleEngine.compileRules({ pingbifenlei: value })
  assert.strictEqual(compiled.pingbifenlei._type, 're', '无前缀行不得被误判成前缀行/multi')
  assert.strictEqual(compiled.pingbifenlei.source, value, '无前缀行的正则文本必须逐字保留（不得归一化行内冒号）')
  assert.strictEqual(deps.RuleEngine.matchesCompiled(compiled.pingbifenlei, '饮料：可乐', ''), true, '原文本仍应命中')
})

test('pingbifenlei 全角前缀行在 console 同形 deps（引擎无 splitCategoryScopedLines）下同样放行（v3.543）', () => {
  // 生产控制台/qinglong 只按名注入 4 个成员 ⇒ `splitCategoryScopedLines` 走 store 的本地回落实现。
  // 两份实现必须同义：本地实现不认全角冒号时，闸门 2 会按简单正则计数、闸门 4 的 compileRules 却产出
  // multi ⇒ 合法配置被判 compile_mismatch（保存 400）。
  const localDeps = {
    ...deps,
    RuleEngine: {
      hasNestedQuantifier: deps.RuleEngine.hasNestedQuantifier.bind(deps.RuleEngine),
      compileRules: deps.RuleEngine.compileRules.bind(deps.RuleEngine),
      _normalizeReInput: deps.RuleEngine._normalizeReInput.bind(deps.RuleEngine),
      simpleSourceCompiles: deps.RuleEngine.simpleSourceCompiles.bind(deps.RuleEngine)
    }
  }
  assert.strictEqual(typeof localDeps.RuleEngine.splitCategoryScopedLines, 'undefined',
    '前置：本用例必须走 store 的本地回落实现')
  const value = '饮料\n细类：乳品乳饮\n大类：食品饮料'
  const result = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, localDeps)
  assert.strictEqual(result.ok, true, `回落实现下全角前缀行必须通过校验，实际 ${JSON.stringify(result.errors)}`)
  const plain = validateFilterRules({ revision: 0, filter: { pingbifenlei: '饮料|咖啡' } }, localDeps)
  assert.strictEqual(plain.ok, true, '回落实现不得把无前缀行误判成 multi')
  // 行内全角冒号在回落实现里同样不得触发 multi（与引擎侧同一判定面）
  const inline = validateFilterRules({ revision: 0, filter: { pingbifenlei: '饮料：可乐' } }, localDeps)
  assert.strictEqual(inline.ok, true, `无前缀的全角冒号行仍按简单正则放行，实际 ${JSON.stringify(inline.errors)}`)
  // 编译形态：本用例声称锁的是「store 计数按简单正则、compileRules 产出 multi ⇒ compile_mismatch」，
  // 但只断言保存 ok 时，引擎与 store 一起退回不认全角（= v3.542 的真实状态）仍然恒绿。这里钉住真
  // 引擎的产出：3 行 ⇒ multi 的 3 条子规则，与闸门 2 的计数同形。
  const c = deps.RuleEngine.compileRules({ pingbifenlei: value }).pingbifenlei
  assert.strictEqual(c._type, 'multi', '全角前缀行必须真的编成 multi（否则保存闸门恒真）')
  assert.strictEqual(c.rules.length, 3, '三行输入（含两条全角前缀行）必须编成 3 条子规则')
})

test('pingbifenlei 只写前缀不给值不算限定词行：保存/读回均通过且按简单正则编译（v3.543 修补）', () => {
  // 旧语义把单独一行「细类：」当限定词行、剥完为空丢弃 ⇒ 引擎返回空数组、compileRules 出 null，
  // 而闸门 2 仍记 multi ⇒ 保存 400 compile_mismatch、fromDisk 判 corrupt（升级静默回落默认）。
  // 新语义：冒号后无内容 ⇒ 不是限定词行，整行按普通行逐字保留。半角形态在 v3.542 走的正是
  // 400/corrupt 路径（全角形态当时只是永不命中的简单正则），故四种写法都要各跑一遍。
  for (const value of ['细类：', '细类:', '大类:', '大类：']) {
    const result = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, deps)
    assert.strictEqual(result.ok, true, `只写前缀的行「${value}」必须通过保存校验，实际 ${JSON.stringify(result.errors)}`)
    const compiled = deps.RuleEngine.compileRules({ pingbifenlei: value })
    assert.strictEqual(compiled.pingbifenlei._type, 're', `只写前缀的行「${value}」必须按简单正则编译（不得是 null/multi）`)
    assert.strictEqual(compiled.pingbifenlei.source, value, `只写前缀的行「${value}」必须逐字保留原文（冒号写法不得被改写）`)
    const fromDisk = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, deps, { fromDisk: true })
    assert.strictEqual(fromDisk.ok, true, `读路径同样不得判 corrupt「${value}」：${JSON.stringify(fromDisk.errors)}`)
  }
  // 生产 console/qinglong 同形 deps（引擎无 splitCategoryScopedLines ⇒ 走 store 的本地回落实现）同结论。
  const localDeps = {
    ...deps,
    RuleEngine: {
      hasNestedQuantifier: deps.RuleEngine.hasNestedQuantifier.bind(deps.RuleEngine),
      compileRules: deps.RuleEngine.compileRules.bind(deps.RuleEngine),
      _normalizeReInput: deps.RuleEngine._normalizeReInput.bind(deps.RuleEngine),
      simpleSourceCompiles: deps.RuleEngine.simpleSourceCompiles.bind(deps.RuleEngine)
    }
  }
  assert.strictEqual(typeof localDeps.RuleEngine.splitCategoryScopedLines, 'undefined',
    '前置：本用例必须走 store 的本地回落实现')
  for (const value of ['细类：', '细类:', '大类:', '大类：']) {
    const localSave = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, localDeps)
    assert.strictEqual(localSave.ok, true, `回落实现下只写前缀的行「${value}」也必须通过保存校验，实际 ${JSON.stringify(localSave.errors)}`)
    const localDisk = validateFilterRules({ revision: 0, filter: { pingbifenlei: value } }, localDeps, { fromDisk: true })
    assert.strictEqual(localDisk.ok, true, `回落实现下读路径同样不得判 corrupt「${value}」：${JSON.stringify(localDisk.errors)}`)
  }
})

test('pingbitime 天数必须是合法有限数', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbitime: 'abc' } }, deps), 'pingbitime', 'invalid_number', 'abc')
  expectError(validateFilterRules({ revision: 0, filter: { pingbitime: '-1' } }, deps), 'pingbitime', 'invalid_number', '负数')
  expectError(validateFilterRules({ revision: 0, filter: { pingbitime: '3650001' } }, deps), 'pingbitime', 'invalid_number', '超上限')
})

test('pingbitime 天数必须是整数（A5：小数会被运行期 floor，不得静默接受）', () => {
  for (const bad of ['1.9', '0.5', '1e-1', '分类A###1.9']) {
    expectError(validateFilterRules({ revision: 0, filter: { pingbitime: bad } }, deps), 'pingbitime', 'invalid_number', `小数 ${bad}`)
  }
  for (const okValue of ['5', '0', '3650000', '分类A###5']) {
    const result = validateFilterRules({ revision: 0, filter: { pingbitime: okValue } }, deps)
    assert.strictEqual(result.ok, true, `整数 ${okValue} 应通过：${JSON.stringify(result.errors)}`)
  }
})

// ===== 闸门 3：嵌套量词 / RE2 不可用 / 正则语法 =====
test('嵌套量词被拒绝（值与分类两条路径）', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: '(a+)+' } }, deps), 'pingbibiaoti', 'nested_quantifier', '值嵌套量词')
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: '(a+)+###x' } }, deps), 'pingbibiaoti', 'nested_quantifier', '分类嵌套量词')
})

test('RE2 不可用时返回 engine_unavailable，且不因无规则而误报', () => {
  expectError(
    validateFilterRules({ revision: 0, filter: { pingbibiaoti: '屏蔽' } }, noRe2Deps),
    'filter', 'engine_unavailable', 're2Available=false'
  )
  expectError(
    validateFilterRules({ revision: 0, filter: { pingbibiaoti: '屏蔽' } }, { ...deps, re2Available: undefined, isRe2Available: () => false }),
    'filter', 'engine_unavailable', 'isRe2Available=false'
  )
  const empty = validateFilterRules({ revision: 0, filter: { pingbibiaoti: '', pingbitime: '5' } }, noRe2Deps)
  assert.strictEqual(empty.ok, true, `无正则规则时不应要求 RE2：${JSON.stringify(empty.errors)}`)
})

test('缺 re2：仅 pingbitime 规则必须放行（闸门 3 的豁免不得被 simpleRules 编译循环推翻）', () => {
  // 运行期 pingbitime 用 Number 解析天数、不需要正则引擎，是缺 re2 环境里唯一还能用的规则。
  // 闸门 3 的 hasRegexTarget 已为「仅时间规则」放行，但紧随其后的 simpleRules 编译循环漏了同一
  // 守卫（ruleLines 的循环有 `rule.field !== 'pingbitime'`）⇒ 恒 null 的 compileOk 把它误判成
  // invalid_value_regex，用户唯一能用的规则被拒。
  const result = validateFilterRules({ revision: 0, filter: { pingbitime: '5' } }, noRe2Deps)
  assert.strictEqual(result.ok, true, `仅时间规则在缺 re2 环境必须放行，实际 ${JSON.stringify(result.errors)}`)
  // 其它字段留空时同属「仅时间规则」（旧断言在真 null 编译器下变红的那条形态）
  assert.strictEqual(validateFilterRules({ revision: 0, filter: { pingbibiaoti: '', pingbitime: '5' } }, noRe2Deps).ok, true,
    '空字段不参与编译，仅时间规则仍必须放行')
  // 反向断言：一旦带上任何真正要编译的字段，缺 re2 仍必须 engine_unavailable（豁免不得外溢）
  expectError(validateFilterRules({ revision: 0, filter: { pingbitime: '5', pingbibiaoti: '屏蔽' } }, noRe2Deps),
    'filter', 'engine_unavailable', '含正则字段时仍要求 RE2')
  // 分类###天数 形态里的「分类」本身就是正则，缺 re2 时仍必须要求引擎（豁免只覆盖纯天数规则）
  expectError(validateFilterRules({ revision: 0, filter: { pingbitime: '5###7' } }, noRe2Deps),
    'filter', 'engine_unavailable', 'pingbitime 带分类正则时仍要求 RE2')
})

test('非法正则被拒绝', () => {
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: '(' } }, deps), 'pingbibiaoti', 'invalid_value_regex', '非法值')
})

test('W4：>600 分支简单字段保存校验通过，且校验/编译全程不编整段（只编块）', () => {
  // 计数型 compileUserRegex 替身：记录每一次编译的源码，并真正编译（闸门 3/4 都要能过）
  const seen = []
  const countingCompile = (source, flags) => {
    seen.push(String(source))
    try { return new RegExp(source, flags) } catch (e) { return null }
  }
  const countedEngine = createRuleEngine({
    Utils: {
      safeGet: (obj, key) => (obj === null || obj === undefined ? undefined : obj[key]),
      safeErrorText: (error, fallback = '') => (error && error.message ? String(error.message) : fallback),
      parseTime: () => null,
      daysFrom: () => 0
    },
    FILTER_FIELDS: FILTER_RULE_FIELDS,
    compileUserRegex: countingCompile,
    isRe2Available: () => true
  })
  const countedDeps = { RuleEngine: countedEngine, compileUserRegex: countingCompile, re2Available: true }
  const lines = []
  for (let i = 0; i < 350; i++) lines.push('城市' + i + '|品牌' + i) // 700 分支 ⇒ 2 块
  const bigSource = lines.join('|') // 整段源码（只按行 join，不含换行）
  // 先取一次 compileRules 产物（同时拿到块源码集合），再单独量**校验路径**的编译记录
  const compiled = countedEngine.compileRules({ pingbibiaoti: lines.join('\n') })
  assert.strictEqual(compiled.pingbibiaoti._type, 're', '简单字段编译产物 _type 必须是 re（compileStateOf 口径不变）')
  assert.strictEqual(compiled.pingbibiaoti.re, null, '切成多块后 re 必须是 null')
  assert.strictEqual(compiled.pingbibiaoti.blocks.length, 2, '700 分支必须切 2 块，实际 ' + compiled.pingbibiaoti.blocks.length)
  const blockSources = new Set(compiled.pingbibiaoti.blocks.map((b) => b.source))
  const maxBlockLen = Math.max(...[...blockSources].map((s) => s.length))
  seen.length = 0
  const result = validateFilterRules({ revision: 0, filter: { pingbibiaoti: lines.join('\n') } }, countedDeps)
  assert.strictEqual(result.ok, true, `>600 分支简单字段必须通过校验：${JSON.stringify(result.errors)}`)
  assert.ok(seen.length > 0, '校验路径必须真的编译（计数替身没被调用说明这条用例没验到东西）')
  assert.strictEqual(seen.includes(bigSource), false, '校验路径不得编译整段源码（否则整条 RE2 会常驻 _userReCache，抵消 W4 收益）')
  assert.strictEqual(seen.some((s) => s.length > maxBlockLen), false, '校验路径不得编译比块更长的源码（整段/带换行原文都算整段）')
  // 只允许编译块源码：每一条被编译的源码都必须与某个块源码逐字相等（不是整段、也不是带换行的原值）
  for (const src of seen) {
    assert.ok(blockSources.has(src), '被编译的源码必须恰好是某个块源码（不是整段）：len=' + src.length + ' head=' + src.slice(0, 30))
  }
  // 非法简单正则仍报 invalid_value_regex（错误码不变），且走的是整段编译（替身记录里能看到它）
  seen.length = 0
  expectError(validateFilterRules({ revision: 0, filter: { pingbibiaoti: '(' } }, countedDeps), 'pingbibiaoti', 'invalid_value_regex', '非法值仍拒绝')
  // 注入方没有 simpleSourceCompiles（旧替身/别的模块）时回落 compileOk：行为与旧版一致
  const legacyEngine = Object.assign({}, countedEngine)
  delete legacyEngine.simpleSourceCompiles
  const legacyDeps = { RuleEngine: legacyEngine, compileUserRegex: countingCompile, re2Available: true }
  assert.strictEqual(validateFilterRules({ revision: 0, filter: { pingbibiaoti: '苏州|杭州' } }, legacyDeps).ok, true, '缺 simpleSourceCompiles 时必须回落 compileOk 且照常通过')
})

// ===== 闸门 4：编译结果对账 =====
test('简单字段编译结果必须是 re（对账失败即拒绝）', () => {
  const fakeEngine = {
    hasNestedQuantifier: () => false,
    compileRules: () => ({ pingbibiaoti: { _type: 'multi', rules: [{}, {}] } })
  }
  expectError(
    validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'x' } }, { ...deps, RuleEngine: fakeEngine }),
    'pingbibiaoti', 'compile_mismatch', '简单字段编成 multi'
  )
})

test('多行规则编译条数必须等于有效行数', () => {
  const fakeEngine = {
    hasNestedQuantifier: () => false,
    compileRules: () => ({ pingbibiaoti: { _type: 'multi', rules: [{}] } })
  }
  expectError(
    validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a###x\nb###y' } }, { ...deps, RuleEngine: fakeEngine }),
    'pingbibiaoti', 'compile_mismatch', '多行条数不符'
  )
})

test('多行规则与真实 compileRules 对账通过（2 行 → rules=2）', () => {
  const result = validateFilterRules({ revision: 0, filter: { pingbibiaoti: 'a###x\nb###y' } }, deps)
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
})

test('宽匹配 .* / ^.*$（trim 后）记入 wideMatch', () => {
  const result = validateFilterRules({ revision: 0, filter: { pingbibiaoti: ' .* ', pingbineirong: '^.*$', zhanxianbiaoti: 'a###.*' } }, deps)
  assert.strictEqual(result.ok, true, JSON.stringify(result.errors))
  // C5-072：比较必须用副本 + 显式 code-unit 比较器。原实现 `result.wideMatch.sort()` 有两个问题：
  // ① 就地排序改写 SUT 返回的数组（下次有人在这条用例后面断言真实顺序就会看到被排过的值）；
  // ② Array#sort 默认把元素字符串化比较，对非字符串元素是隐式的 toString 契约。
  // 顺序断言仍按真实值做：wideMatch 的插入序（[biaoti, zhanxianbiaoti, neirong]）不得被测试改写。
  assert.deepStrictEqual([...result.wideMatch].sort(byCodeUnit), ['pingbibiaoti', 'pingbineirong', 'zhanxianbiaoti'])
  assert.deepStrictEqual(result.wideMatch, ['pingbibiaoti', 'zhanxianbiaoti', 'pingbineirong'],
    'SUT 返回的 wideMatch 不得被测试就地排序改写')
})

// ===== mergeActiveFilter：合并优先级 =====
test('覆盖字段优先，缺字段回代码默认（非字符串默认安全化）', () => {
  const merged = mergeActiveFilter({ defaults: DEFAULTS, keyword: { zkt_gjc: 'kw' }, override: { pingbibiaoti: '覆盖' } })
  assert.deepStrictEqual(Object.keys(merged.filter), [...FILTER_RULE_FIELDS])
  assert.strictEqual(merged.filter.pingbibiaoti, '覆盖')
  assert.strictEqual(merged.filter.pingbineirong, '默认内容')
  assert.strictEqual(merged.filter.pingbitime, '5')
  assert.strictEqual(merged.filter.pingbilouzhu, '123', '非字符串默认必须 String 安全化')
  assert.strictEqual('bogus' in merged.filter, false, '只保留 11 个白名单字段')
  assert.deepStrictEqual(merged.keyword, { zkt_gjc: 'kw' })
})

test('显式空串表示用户清空该规则（不回默认）', () => {
  const merged = mergeActiveFilter({ defaults: DEFAULTS, keyword: {}, override: { pingbineirong: '' } })
  assert.strictEqual(merged.filter.pingbineirong, '')
})

test('非字符串覆盖值被忽略（回默认），keyword 缺省为空串', () => {
  const merged = mergeActiveFilter({ defaults: DEFAULTS, keyword: null, override: { pingbibiaoti: 123 } })
  assert.strictEqual(merged.filter.pingbibiaoti, '默认标题')
  assert.deepStrictEqual(merged.keyword, { zkt_gjc: '' })
})

test('mergeActiveFilter 每次返回新对象，不共享引用', () => {
  const first = mergeActiveFilter({ defaults: DEFAULTS, keyword: { zkt_gjc: 'a' } })
  first.filter.pingbibiaoti = '被改写'
  first.keyword.zkt_gjc = '被改写'
  const second = mergeActiveFilter({ defaults: DEFAULTS, keyword: { zkt_gjc: 'a' } })
  assert.strictEqual(second.filter.pingbibiaoti, '默认标题')
  assert.strictEqual(second.keyword.zkt_gjc, 'a')
  assert.strictEqual(DEFAULTS.pingbibiaoti, '默认标题')
})

// ===== loadFilterRules：缺失 / 合法 / 损坏 / last-known-good =====
test('覆盖文件不存在：source=default、revision=0、filter 为默认深拷贝', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: { zkt_gjc: 'k' } })
  assert.strictEqual(loaded.source, 'default')
  assert.strictEqual(loaded.revision, 0)
  assert.strictEqual(loaded.degraded, false)
  assert.strictEqual(loaded.lastGoodUsed, false)
  assert.deepStrictEqual(Object.keys(loaded.filter), [...FILTER_RULE_FIELDS])
  assert.strictEqual(loaded.filter.pingbifenlei, '默认分类')
  assert.strictEqual(loaded.filter.pingbitime, '5')
  assert.strictEqual('bogus' in loaded.filter, false)
  assert.deepStrictEqual(loaded.keyword, { zkt_gjc: 'k' })
  loaded.filter.pingbibiaoti = '就地改写'
  assert.strictEqual(DEFAULTS.pingbibiaoti, '默认标题', '返回值不得与代码默认共享引用')
})

test('合法覆盖文件：source=override 且缺字段回默认', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeJson(filterRulesPaths(dir).file, { schema: 1, revision: 7, filter: { pingbibiaoti: '覆盖标题' } })
  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: { zkt_gjc: '' } })
  assert.strictEqual(loaded.source, 'override')
  assert.strictEqual(loaded.revision, 7)
  assert.strictEqual(loaded.degraded, false)
  assert.strictEqual(loaded.lastGoodUsed, false)
  assert.strictEqual(loaded.filter.pingbibiaoti, '覆盖标题')
  assert.strictEqual(loaded.filter.pingbineirong, '默认内容')
})

test('覆盖文件 revision=0 合法：不得判成损坏（revision 0 是写侧默认值）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeJson(filterRulesPaths(dir).file, { schema: 1, revision: 0, filter: { pingbibiaoti: '零号覆盖' } })
  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loaded.source, 'override', `revision=0 的覆盖文件必须生效，实际 source=${loaded.source}`)
  assert.strictEqual(loaded.revision, 0)
  assert.strictEqual(loaded.degraded, false)
  assert.strictEqual(loaded.filter.pingbibiaoti, '零号覆盖')
})

test('每次 load 重新读盘（不缓存 activeFilter，只缓存 last-known-good）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 1, filter: { pingbibiaoti: '第一版' } })
  assert.strictEqual(loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).filter.pingbibiaoti, '第一版')
  writeJson(file, { schema: 1, revision: 2, filter: { pingbibiaoti: '第二版' } })
  const second = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(second.source, 'override')
  assert.strictEqual(second.revision, 2)
  assert.strictEqual(second.filter.pingbibiaoti, '第二版', '第二轮必须读到新文件内容（不得复用上一轮对象）')
})

// ===== O1：签名短路（loadFilterRulesCached）=====
// 守三条硬约束：① 签名没变 ⇒ 规则文件读取次数为 0（用注入的 readRulesFile 计数，与生产同一调用点）；
// ② 文件一变（mtime / ino / size 任一）立刻重载；③ 签名被「人为保留」时第 61 轮仍按内容复核兜底。
// 计数器同时覆盖「重载轮的那次内容哈希读」——命中短路必须一次都不读。
const countingReader = (counter) => (file) => {
  counter.reads += 1
  try {
    return { status: 'ok', text: fs.readFileSync(file, 'utf8'), error: null }
  } catch (e) {
    return { status: e && e.code === 'ENOENT' ? 'missing' : 'ioError', text: null, error: e }
  }
}
const reuseDeps = (counter, extra) => ({ ...deps, readRulesFile: countingReader(counter), ...(extra || {}) })
const reuseOptions = (dir, counter, cache, extraDeps) => ({
  cacheDir: dir,
  defaults: DEFAULTS,
  keyword: {},
  deps: reuseDeps(counter, extraDeps),
  cache
})
const writeRules = (dir, revision, title) => {
  writeJson(filterRulesPaths(dir).file, { schema: 1, revision, filter: { pingbibiaoti: title } })
}

test('O1 签名短路：签名不变 ⇒ 规则文件读取 0 次、复用同一个 active（不重读/不重校验/不写 LKG）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeRules(dir, 3, '第一版')
  const counter = { reads: 0 }
  const cache = createRulesReuseCache()
  const opts = reuseOptions(dir, counter, cache)
  const first = loadFilterRulesCached(opts)
  assert.strictEqual(first.reused, false, '首轮没有「上一轮」，必须真读')
  assert.strictEqual(first.active.source, 'override')
  assert.ok(counter.reads >= 1, `首轮必须真的读过覆盖文件（实测 ${counter.reads} 次）`)
  const readsAfterFirst = counter.reads
  const second = loadFilterRulesCached(opts)
  assert.strictEqual(second.reused, true, '签名没变必须命中短路')
  assert.strictEqual(counter.reads, readsAfterFirst,
    `命中短路时规则文件读取次数必须为 0（实测新增 ${counter.reads - readsAfterFirst} 次）`)
  assert.strictEqual(second.active, first.active,
    '命中时必须原样复用上一轮的 active 对象（不是重新解析出内容相同的新对象）')
  assert.strictEqual(second.counters.reloaded, 1, '只有首轮发生过重载')
  assert.strictEqual(second.counters.reused, 1, '第二轮必须记一次 reused')
  // 对照：同一份文件走普通 loadFilterRules 仍每轮读盘（签名短路只在新入口里，不改变旧契约）
  const plainBefore = counter.reads
  loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps: reuseDeps(counter) })
  assert.ok(counter.reads > plainBefore, '普通 loadFilterRules 必须照旧每轮读盘（本次不改变它的语义）')
})

test('O1 签名短路：mtime 变（内容一字不改）⇒ 必重读，不得继续用旧 active', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeRules(dir, 4, '第一版')
  const counter = { reads: 0 }
  const cache = createRulesReuseCache()
  const opts = reuseOptions(dir, counter, cache)
  const first = loadFilterRulesCached(opts)
  assert.strictEqual(first.reused, false)
  const readsAfterFirst = counter.reads
  // 只动时间戳（mtime 推到 5 秒后）：ino/size 不变，签名里只有时间维度变化 ⇒ 仍必须重读
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(file, future, future)
  const second = loadFilterRulesCached(opts)
  assert.strictEqual(second.reused, false, 'mtime 变了就必须重读（不能只看 ino/size）')
  assert.ok(counter.reads > readsAfterFirst, '重载轮必须真的读了覆盖文件')
  assert.notStrictEqual(second.active, first.active, '重载不得返回上一轮那个对象')
  assert.strictEqual(second.active.revision, 4, '重读的仍是同一份合法规则')
})

test('O1 签名短路：原子替换（inode 变、size 不变）⇒ 必重读并读到新内容', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeRules(dir, 5, '第一版')
  const beforeStat = fs.statSync(file)
  const counter = { reads: 0 }
  const cache = createRulesReuseCache()
  const opts = reuseOptions(dir, counter, cache)
  const first = loadFilterRulesCached(opts)
  assert.strictEqual(first.reused, false)
  const readsAfterFirst = counter.reads
  // 控制台保存的真实形态：写临时文件再 rename 覆盖。内容长度刻意保持一致（revision 5→6、等长标题），
  // 这样这条用例只会被「inode 变」抓住——size 相同，盯的就是签名里的 ino。
  const tmpFile = path.join(dir, 'filter-rules.json.tmp')
  writeJson(tmpFile, { schema: 1, revision: 6, filter: { pingbibiaoti: '第二版' } })
  fs.renameSync(tmpFile, file)
  const afterStat = fs.statSync(file)
  assert.strictEqual(afterStat.size, beforeStat.size, '前置：只让 inode 变（size 必须相同，否则测的是 size 不是 ino）')
  assert.notStrictEqual(afterStat.ino, beforeStat.ino, '前置：原子替换必须换掉 inode')
  const second = loadFilterRulesCached(opts)
  assert.strictEqual(second.reused, false, 'ino 变了必须重读')
  assert.ok(counter.reads > readsAfterFirst, '重载轮必须真的读了覆盖文件')
  assert.strictEqual(second.active.revision, 6)
  assert.strictEqual(second.active.filter.pingbibiaoti, '第二版', '必须读到替换后的新规则')
})

test('O1 签名短路：原地追加（ino 不变、size 变）⇒ 必重读', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeRules(dir, 7, '第一版')
  // 同一 fd 上 fstat/write，避免 CodeQL js/file-system-race 的 check-then-use：
  // 路径级 statSync + appendFileSync 是两次独立解析，检查的文件与写入的文件可能不是同一个。
  const fd = fs.openSync(file, 'a')
  try {
    const beforeStat = fs.fstatSync(fd)
    const counter = { reads: 0 }
    const cache = createRulesReuseCache()
    const opts = reuseOptions(dir, counter, cache)
    const first = loadFilterRulesCached(opts)
    assert.strictEqual(first.reused, false)
    const readsAfterFirst = counter.reads
    fs.writeSync(fd, ' ') // JSON 根值之后的空白仍是合法 JSON（parseStoredRules 照常解析）
    const afterStat = fs.fstatSync(fd)
    assert.strictEqual(afterStat.ino, beforeStat.ino, '前置：原地追加不得换 inode（否则测的是 ino 不是 size）')
    assert.ok(afterStat.size > beforeStat.size, '前置：size 必须变大')
    const second = loadFilterRulesCached(opts)
    assert.strictEqual(second.reused, false, 'size 变了必须重读')
    assert.ok(counter.reads > readsAfterFirst, '重载轮必须真的读了覆盖文件')
    assert.strictEqual(second.active.revision, 7)
  } finally {
    fs.closeSync(fd)
  }
})

test('O1 兜底复核：签名被冻结（mtime/ino 未变）但字节被改 ⇒ 第 61 轮强制复核并重载生效', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeRules(dir, 9, 'AAAA')
  const counter = { reads: 0 }
  // 签名桩恒返回同一个签名：模拟「mtime/ino 被人为保留、字节却变了」（保留时间戳的保存、备份回填）。
  // contentSignature 照真实探测给值（别让实现的判据退化成 undefined === undefined）；但本用例测的是
  // 第 61 轮强制复核，不测「读窗口内被替换」——那条判据由下方「O1 签名基线」用例覆盖。
  const frozenSignature = { status: 'ok', signature: 'frozen', contentSignature: 'frozen-c1' }
  const cache = createRulesReuseCache()
  const opts = reuseOptions(dir, counter, cache, { statRulesFile: () => frozenSignature })
  const first = loadFilterRulesCached(opts)
  assert.strictEqual(first.reused, false, '首轮必须真读')
  assert.strictEqual(first.counters.forcedRecheck, 0)
  // 就地改字节（签名桩不变 ⇒ 只看签名的实现会一直复用旧规则）
  writeRules(dir, 10, 'BBBB')
  let last = null
  for (let round = 2; round <= 60; round += 1) {
    last = loadFilterRulesCached(opts)
    assert.strictEqual(last.reused, true, `第 ${round} 轮必须命中短路（签名没变）`)
    assert.strictEqual(last.active.revision, 9, `第 ${round} 轮不得提前看到未复核的内容`)
  }
  assert.strictEqual(last.counters.forcedRecheck, 0, '第 2..60 轮不得触发强制复核')
  const readsBefore61 = counter.reads
  const round61 = loadFilterRulesCached(opts)
  assert.strictEqual(round61.counters.forcedRecheck, 1, '第 61 轮必须做一次强制内容复核')
  assert.ok(counter.reads > readsBefore61, '强制复核必须真的读了内容（不是只看签名）')
  assert.strictEqual(round61.reused, false, '复核发现字节变了 ⇒ 必须重载，不得继续复用')
  assert.strictEqual(round61.active.revision, 10, '重载必须生效被篡改后的内容（复核不是白读）')
  assert.strictEqual(round61.active.filter.pingbibiaoti, 'BBBB')
})

test('O1 兜底复核：签名不变且内容一致 ⇒ 第 61 轮复核后仍复用（不误判成变更）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeRules(dir, 11, '不变的内容')
  const counter = { reads: 0 }
  const frozenSignature = { status: 'ok', signature: 'frozen-2', contentSignature: 'frozen-c2' }
  const cache = createRulesReuseCache()
  const opts = reuseOptions(dir, counter, cache, { statRulesFile: () => frozenSignature })
  const first = loadFilterRulesCached(opts)
  for (let round = 2; round <= 60; round += 1) loadFilterRulesCached(opts)
  const readsBefore61 = counter.reads
  const round61 = loadFilterRulesCached(opts)
  assert.strictEqual(round61.counters.forcedRecheck, 1, '第 61 轮必须复核')
  assert.ok(counter.reads > readsBefore61, '复核必须读一次内容')
  assert.strictEqual(round61.reused, true, '内容与基线一致 ⇒ 复核后仍复用上一轮对象')
  assert.strictEqual(round61.active, first.active, '复用必须是同一个对象')
  assert.strictEqual(round61.counters.reloaded, 1, '复核通过不得触发重载')
})

test('O1 签名基线：读前读后 contentSignature 不一致（或 after ioError）⇒ 不建基线，下一轮必重载', () => {
  // 触发 b5-41 的实际缺口：两条 60 轮用例的桩原先只给 signature、不给 contentSignature，
  // 实现的 before.contentSignature === after.contentSignature 就变成 undefined === undefined，
  // 「读窗口内文件被替换」这条判据从未被走到。这里用可观测结果（读取次数 / 是否复用 / 基线字段）证明基线确实没建立。
  resetStoreStateForTests()
  const dirA = makeDir()
  writeRules(dirA, 21, '第一版')
  const counterA = { reads: 0 }
  const cacheA = createRulesReuseCache()

  // 先建立一份真实基线：健康读入后 cache 必须留下签名与内容哈希。
  // 这是下面「不一致 ⇒ 清空」断言的对照——否则 contentHash 从创建起就是空串，清不清都相等，断言就是空转。
  const stableStatA = () => ({ status: 'ok', signature: 'stable-sig', contentSignature: 'c-stable' })
  const warmA = loadFilterRulesCached(reuseOptions(dirA, counterA, cacheA, { statRulesFile: stableStatA }))
  assert.strictEqual(warmA.reused, false)
  assert.strictEqual(warmA.active.degraded, false, '前置：加载必须健康（degraded 轮本来就不建基线，测不到这条判据）')
  assert.strictEqual(cacheA.signature, 'stable-sig', '前置：健康读必须留下可复用签名')
  assert.match(cacheA.contentHash, /^[0-9a-f]{64}$/, '前置：健康读必须留下内容哈希基线（否则下面的清空断言空转）')
  assert.notStrictEqual(cacheA.active, null, '前置：健康读必须留下可复用的 active')
  const reloadedAfterWarmA = cacheA.counters.reloaded

  // 再让签名恒定、contentSignature 每次调用都不同 ⇒ 任意两次 stat 都不相等，读前读后必然不一致。
  // 不依赖调用序的奇偶：不管实现多调或少调一次 stat，before/after 都拿不到相同值。
  const statCallsA = []
  const alternatingStat = (filePath) => {
    statCallsA.push(String(filePath))
    return { status: 'ok', signature: 'frozen-sig', contentSignature: `c-${statCallsA.length}` }
  }
  const readsBeforeA = counterA.reads
  const firstA = loadFilterRulesCached(reuseOptions(dirA, counterA, cacheA, { statRulesFile: alternatingStat }))
  assert.strictEqual(firstA.reused, false, '读窗口内容不稳定 ⇒ 本轮不得复用旧基线')
  assert.strictEqual(firstA.active.degraded, false, '前置：该轮必须健康加载（degraded 轮本来就不建基线，测不到这条判据）')
  assert.ok(statCallsA.length >= 2, `一次完整重载至少要在读前读后各探一次签名，实得 ${statCallsA.length}`)
  assert.ok(counterA.reads >= readsBeforeA + 1, `首轮必须真读规则文件（实得 ${counterA.reads - readsBeforeA} 次）`)
  assert.strictEqual(cacheA.signature, '', '读前读后内容签名不一致 ⇒ 不得留下可复用签名')
  assert.strictEqual(cacheA.contentHash, '', '内容不稳定时也不得留内容哈希基线（前置已证明它有非空值）')
  assert.strictEqual(cacheA.active, null, '不得把读窗口内被替换的 active 当成下一轮基线')
  assert.strictEqual(cacheA.counters.reloaded, reloadedAfterWarmA + 1, '不稳定读必须计入重载')
  const reloadedAfterFirstA = cacheA.counters.reloaded
  // 下一轮：签名仍恒定、加载健康，若基线被错误建立就会直接复用——必须真的重载并重读
  const statCallsBeforeSecond = statCallsA.length
  const readsBeforeSecond = counterA.reads
  const secondA = loadFilterRulesCached(reuseOptions(dirA, counterA, cacheA, { statRulesFile: alternatingStat }))
  assert.strictEqual(secondA.reused, false, '基线未建立 ⇒ 下一轮必须重载（签名没变也不得复用）')
  assert.ok(counterA.reads > readsBeforeSecond, '下一轮必须真的重读规则文件')
  assert.ok(statCallsA.length > statCallsBeforeSecond, '下一轮必须重新探签名（不得只靠上一轮的结论）')
  assert.strictEqual(cacheA.counters.reloaded, reloadedAfterFirstA + 1, '两次不稳定读都必须计入重载（不得复用缓存计数）')

  // 另一半：after 是 ioError（读后 stat 失败）同样不得建基线——缓存不能拿「探测不到」当作「没变」
  const dirB = makeDir()
  writeRules(dirB, 22, 'IO 版')
  const counterB = { reads: 0 }
  const cacheB = createRulesReuseCache()
  const stableStatB = () => ({ status: 'ok', signature: 'stable-io', contentSignature: 'c-io-stable' })
  const warmB = loadFilterRulesCached(reuseOptions(dirB, counterB, cacheB, { statRulesFile: stableStatB }))
  assert.strictEqual(warmB.active.degraded, false, '前置：加载必须健康')
  assert.match(cacheB.contentHash, /^[0-9a-f]{64}$/, '前置：健康读必须留下内容哈希基线（否则下面的清空断言空转）')
  const reloadedAfterWarmB = cacheB.counters.reloaded
  const readsBaselineB = counterB.reads
  // 「读后」才失败：规则文件读入前（usable 检查 / before 探测）照常返回 ok，读入后的那次 stat 返回 ioError。
  // 用读取计数判定，而不是写死「第几次调用」——实现调整 stat 次数也不会让这条用例失真。
  const afterIoErrorStat = () => (counterB.reads > readsBaselineB
    ? { status: 'ioError', signature: null, contentSignature: null }
    : { status: 'ok', signature: 'frozen-io', contentSignature: 'c-io' })
  const firstB = loadFilterRulesCached(reuseOptions(dirB, counterB, cacheB, { statRulesFile: afterIoErrorStat }))
  assert.strictEqual(firstB.reused, false, '读后探测失败 ⇒ 本轮不得复用旧基线')
  assert.strictEqual(firstB.active.degraded, false, '前置：加载必须健康（after 失败只影响基线，不影响本轮规则）')
  assert.ok(counterB.reads >= readsBaselineB + 1, `首轮必须真读规则文件（实得 ${counterB.reads - readsBaselineB} 次）`)
  assert.strictEqual(cacheB.signature, '', 'after = ioError ⇒ 不得留下签名基线')
  assert.strictEqual(cacheB.contentHash, '', 'after = ioError ⇒ 不得留内容哈希基线（前置已证明它有非空值）')
  assert.strictEqual(cacheB.active, null, 'after = ioError ⇒ 不得把 active 当作下一轮基线')
  assert.strictEqual(cacheB.counters.reloaded, reloadedAfterWarmB + 1, '读后探测失败必须计入重载')
  const reloadedAfterFirstB = cacheB.counters.reloaded
  const readsAfterFirstB = counterB.reads
  const secondB = loadFilterRulesCached(reuseOptions(dirB, counterB, cacheB, { statRulesFile: afterIoErrorStat }))
  assert.strictEqual(secondB.reused, false, 'after 失败的那一轮不得让下一轮直接复用')
  assert.ok(counterB.reads > readsAfterFirstB, '下一轮必须真的重读规则文件')
  assert.strictEqual(cacheB.counters.reloaded, reloadedAfterFirstB + 1, '两次 ioError 读都必须计入重载（不得复用缓存计数）')
})

test('O1 签名短路：降级（损坏）轮不建基线，下一轮必须重试（不得把 corrupt 结果缓存住）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeRaw(filterRulesPaths(dir).file, '{ 坏掉的 JSON')
  const counter = { reads: 0 }
  const cache = createRulesReuseCache()
  const opts = reuseOptions(dir, counter, cache)
  const first = loadFilterRulesCached(opts)
  assert.strictEqual(first.active.degraded, true, '前置：这份文件必须是降级读')
  assert.strictEqual(cache.signature, '', '降级结果不得成为复用基线')
  const readsAfterFirst = counter.reads
  const second = loadFilterRulesCached(opts)
  assert.strictEqual(second.reused, false, '损坏轮必须每轮重试（用户可能正在修文件）')
  assert.ok(counter.reads > readsAfterFirst, '重试必须真的重读文件')
  assert.strictEqual(second.active.degraded, true)
})

test('O1 hasNestedQuantifier memo：缓存不改变判定（逐条等于无缓存实现），非字符串入参仍走原兜底', () => {
  const samples = [
    '(a+)+', '(a|aa)+', '(a?)+', '(a|aa){30}', '(a)+', '普通关键词',
    '[^(a+)+]x', '^(?:a+)+$', 'a'.repeat(2000) + '(b+)+', '\\\\(a+\\\\)'
  ]
  for (const sample of samples) {
    const cached = RuleEngine.hasNestedQuantifier(sample)
    assert.strictEqual(cached, RuleEngine._scanNestedQuantifier(sample),
      `「${sample.slice(0, 30)}」的 memo 结果必须与无缓存实现一致`)
    assert.strictEqual(RuleEngine.hasNestedQuantifier(sample), cached, '同一输入的重复调用必须稳定')
  }
  // 非字符串入参不进 memo，必须保留 v3.108 fuzz 的兜底语义
  assert.strictEqual(RuleEngine.hasNestedQuantifier(undefined), false)
  assert.strictEqual(RuleEngine.hasNestedQuantifier(null), false)
  assert.strictEqual(RuleEngine.hasNestedQuantifier(Symbol('x')), false)
  assert.strictEqual(RuleEngine.hasNestedQuantifier(['(a+)+']), true, '数组经 String() 后仍按正则判据处理')
})

test('损坏 → 优先 last-known-good（revision 沿用，degraded/lastGoodUsed 标记）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 7, filter: { pingbibiaoti: '好规则' } })
  const good = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(good.source, 'override')
  writeRaw(file, '{ 这不是 JSON')
  const bad = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(bad.source, 'corrupt')
  assert.strictEqual(bad.degraded, true)
  assert.strictEqual(bad.lastGoodUsed, true)
  assert.strictEqual(bad.revision, 7)
  assert.strictEqual(bad.filter.pingbibiaoti, '好规则')
  assert.strictEqual(bad.error.code, 'store_corrupt')
})

test('首次加载即损坏 → 代码默认 + degraded（lastGoodUsed=false）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeRaw(filterRulesPaths(dir).file, '{"schema":2,"revision":1,"filter":{}}')
  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loaded.source, 'corrupt')
  assert.strictEqual(loaded.degraded, true)
  assert.strictEqual(loaded.lastGoodUsed, false)
  assert.strictEqual(loaded.revision, 0)
  assert.strictEqual(loaded.filter.pingbibiaoti, '默认标题')
  assert.strictEqual(loaded.error.code, 'store_corrupt')
})

test('损坏形态覆盖：坏 JSON / 数组根 / 未知字段 / 非字符串字段 / 控制字符', () => {
  const cases = [
    ['不是 JSON', 'not-json'],
    [JSON.stringify([1, 2]), 'array'],
    [JSON.stringify({ schema: 1, revision: 0, filter: { evil: 'x' } }), 'unknown'],
    [JSON.stringify({ schema: 1, revision: 0, filter: { pingbibiaoti: 5 } }), 'not-string'],
    [JSON.stringify({ schema: 1, revision: 0, filter: { pingbibiaoti: 'a\u0000b' } }), 'control']
  ]
  for (const [text, label] of cases) {
    resetStoreStateForTests()
    const dir = makeDir()
    writeRaw(filterRulesPaths(dir).file, text)
    const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
    assert.strictEqual(loaded.source, 'corrupt', `${label} 应判损坏`)
    assert.strictEqual(loaded.lastGoodUsed, false, `${label} 不应有 lastGood`)
  }
})

test('resetStoreStateForTests 清空 last-known-good', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 3, filter: { pingbibiaoti: '好规则' } })
  assert.strictEqual(loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).source, 'override')
  resetStoreStateForTests()
  writeRaw(file, 'broken')
  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loaded.lastGoodUsed, false)
  assert.strictEqual(loaded.revision, 0)
  assert.strictEqual(loaded.filter.pingbibiaoti, '默认标题')
})

test('非普通文件（目录）不抛穿，按损坏降级', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  fs.mkdirSync(filterRulesPaths(dir).file)
  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loaded.source, 'corrupt')
  assert.strictEqual(loaded.degraded, true)
})

// ===== Sourcery #256 评审修复：A1 读路径深度校验 / A2 lastGood 分目录 / A3 权限收紧 / A4 删除即作废 =====
test('A1 手工编辑的非法正则 → 深度校验判损坏，且不污染 last-known-good', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 11, filter: { pingbibiaoti: '好规则' } })
  const good = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(good.source, 'override')
  assert.strictEqual(good.revision, 11)

  // 结构完全合法、正则非法——手工编辑覆盖文件最容易产生的形态
  writeJson(file, { schema: 1, revision: 12, filter: { pingbibiaoti: '(' } })
  const bad = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(bad.source, 'corrupt', '非法正则必须判损坏，不能当 override 生效')
  assert.strictEqual(bad.degraded, true)
  assert.strictEqual(bad.lastGoodUsed, true)
  assert.strictEqual(bad.revision, 11, '损坏轮沿用上一次合法 revision')
  assert.strictEqual(bad.filter.pingbibiaoti, '好规则', '损坏轮必须沿用上一次合法规则')
  assert.match(bad.error.message, /pingbibiaoti/, `message 必须带首条错误的 field：${bad.error.message}`)
  assert.match(bad.error.message, /正则无法编译|深度校验/)

  // 嵌套量词同样拦下，且证明 lastGood 仍是 revision 11（坏文件没有覆盖它）
  writeJson(file, { schema: 1, revision: 13, filter: { pingbibiaoti: '(a+)+' } })
  const bad2 = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(bad2.source, 'corrupt')
  assert.strictEqual(bad2.revision, 11, '坏文件不得成为新的 last-known-good')
  assert.strictEqual(bad2.filter.pingbibiaoti, '好规则')

  // 修好文件后恢复正常（lastGood 不被污染，也不会卡在降级态）
  writeJson(file, { schema: 1, revision: 14, filter: { pingbibiaoti: '修好了' } })
  const fixed = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(fixed.source, 'override')
  assert.strictEqual(fixed.revision, 14)
})

test('A1 深度校验只在 deps 完整且引擎可用时执行（缺依赖仍能读合法文件）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 1, filter: { pingbibiaoti: '(' } })

  // 不传 deps（console/qinglong 现状）：保持只做结构校验的既有契约
  assert.strictEqual(
    loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).source,
    'override',
    '未注入 deps 时不得新增深度校验（否则老调用方全量降级）'
  )
  // 传了 deps 但 RE2 不可用：compileUserRegex 恒 null，深校验会把合法文件全判坏 ⇒ 必须跳过
  assert.strictEqual(
    loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps: noRe2Deps }).source,
    'override',
    '无 RE2 时必须跳过深度校验'
  )
  assert.strictEqual(
    loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, deps: { ...deps, re2Available: undefined, isRe2Available: () => false } }).source,
    'override',
    'isRe2Available()=false 时同样跳过'
  )

  // 首次加载即含非法正则（无 lastGood）→ 回代码默认，不得把坏规则当唯一规则
  resetStoreStateForTests()
  const fresh = makeDir()
  writeJson(filterRulesPaths(fresh).file, { schema: 1, revision: 2, filter: { pingbibiaoti: '(' } })
  const loaded = loadFilterRules({ cacheDir: fresh, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(loaded.source, 'corrupt')
  assert.strictEqual(loaded.lastGoodUsed, false)
  assert.strictEqual(loaded.revision, 0)
  assert.strictEqual(loaded.filter.pingbibiaoti, '默认标题')
})

test('A2 last-known-good 按 cacheDir 分槽：dirB 损坏不得套用 dirA 的规则', () => {
  resetStoreStateForTests()
  const dirA = makeDir()
  const dirB = makeDir()
  writeJson(filterRulesPaths(dirA).file, { schema: 1, revision: 4, filter: { pingbibiaoti: 'A目录规则' } })
  const loadedA = loadFilterRules({ cacheDir: dirA, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loadedA.source, 'override')
  assert.strictEqual(loadedA.filter.pingbibiaoti, 'A目录规则')

  writeRaw(filterRulesPaths(dirB).file, '{ 坏 JSON')
  const loadedB = loadFilterRules({ cacheDir: dirB, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loadedB.source, 'corrupt')
  assert.strictEqual(loadedB.lastGoodUsed, false, 'dirB 从未读过合法文件，不得借用 dirA 的 lastGood')
  assert.strictEqual(loadedB.revision, 0, 'revision 也不得借用 dirA 的 4')
  assert.strictEqual(loadedB.filter.pingbibiaoti, '默认标题', 'dirB 必须回代码默认，不能出现 dirA 的过滤面')

  // 分槽不等于取消 lastGood：dirA 自己的降级仍然生效
  writeRaw(filterRulesPaths(dirA).file, 'broken')
  const degradedA = loadFilterRules({ cacheDir: dirA, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(degradedA.source, 'corrupt')
  assert.strictEqual(degradedA.lastGoodUsed, true)
  assert.strictEqual(degradedA.filter.pingbibiaoti, 'A目录规则')
})

test('A3 覆盖文件权限过宽（0644）→ 读后收紧为 0600 并正常生效', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 2, filter: { pingbibiaoti: '宽权限规则' } })
  // 由 0600 叠加组/其他读位构造「历史遗留的过宽权限」：不写字面量 0644（Sonar S2612）。
  const widened = (fs.statSync(file).mode & 0o777) | 0o044
  fs.chmodSync(file, widened)
  assert.notStrictEqual(widened & 0o077, 0, '前置：文件当前确实带 group/other 位')

  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loaded.source, 'override')
  assert.strictEqual(loaded.filter.pingbibiaoti, '宽权限规则')
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, 'group/other 位必须在读取后收紧掉')
})

test('A3 权限过宽且无法收紧 → 按损坏处理并说明原因（不改用权限不可控的规则）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 5, filter: { pingbibiaoti: '权限坏' } })
  const widened = (fs.statSync(file).mode & 0o777) | 0o044
  fs.chmodSync(file, widened)
  // 模块持有的是同一个 fs 模块对象，方法查找发生在调用时 ⇒ 临时替换即可覆盖收紧失败分支。
  // 注入点必须是 fchmodSync：C10-019 返工后收紧按已校验的 fd 走 fchmod，按路径的 chmodSync
  // 已经不再被调用——继续拦 chmodSync 会让这条用例变成「什么都没拦到也照绿」。
  const realFchmod = fs.fchmodSync
  fs.fchmodSync = () => {
    const err = new Error('EPERM: operation not permitted')
    err.code = 'EPERM'
    throw err
  }
  let loaded
  try {
    loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  } finally {
    fs.fchmodSync = realFchmod
  }
  assert.strictEqual(loaded.source, 'corrupt')
  assert.strictEqual(loaded.lastGoodUsed, false)
  assert.match(loaded.error.message, /权限过宽/, `message 必须说明权限过宽：${loaded.error.message}`)
  assert.match(loaded.error.message, /EPERM|无法收紧/, `message 必须说明收紧失败：${loaded.error.message}`)
  assert.strictEqual(fs.statSync(file).mode & 0o777, widened, '收紧失败时文件权限保持原样（本模块不假装成功）')
})

test('A3/C10-019 覆盖文件是符号链接 → 拒绝收紧，绝不改链接目标（旧实现按路径 chmod 会落到 victim 上）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const victim = path.join(dir, 'victim.json')
  writeJson(victim, { schema: 1, revision: 3, filter: { pingbibiaoti: '链接目标规则' } })
  // 构造「victim 权限过宽」：收紧若跟随链接，就会把 victim 改到 0600（= 改了别人的文件）。
  const widened = (fs.statSync(victim).mode & 0o777) | 0o044
  fs.chmodSync(victim, widened)
  const file = filterRulesPaths(dir).file
  fs.symlinkSync(victim, file)

  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loaded.source, 'corrupt', '符号链接不是可用的覆盖文件（读路径 O_NOFOLLOW 判 unsafe）')
  assert.strictEqual(loaded.lastGoodUsed, false)
  assert.match(String(loaded.error && loaded.error.message), /不可读|符号链接|非普通文件/,
    `必须说明覆盖文件不可用：${loaded.error && loaded.error.message}`)
  assert.strictEqual(fs.statSync(victim).mode & 0o777, widened,
    '链接目标的权限必须原样保留——旧实现 stat/chmod 都跟随链接，会把 victim 收紧成 0600')
})

// 上面那条走的是 loadFilterRules：静态链接在 readSafeTextResult 就判 unsafe 并直接 corrupt，
// enforceOwnerOnlyMode 从未被调用 —— 它守的是「读」这一侧，把收紧改回 chmodSync(file) 也照样全绿。
// 下面两条直调收紧入口，才真正钉住「改的是链接目标还是已校验的 inode」。
test('C10-019 直调 enforceOwnerOnlyMode：路径本身是符号链接 → ok:false，链接目标权限不变', () => {
  const dir = makeDir()
  const victim = path.join(dir, 'victim.json')
  writeJson(victim, { schema: 1, revision: 3, filter: { pingbibiaoti: '链接目标规则' } })
  const widened = (fs.statSync(victim).mode & 0o777) | 0o044
  fs.chmodSync(victim, widened)
  const link = path.join(dir, 'link.json')
  fs.symlinkSync(victim, link)

  const result = enforceOwnerOnlyMode(link)
  assert.strictEqual(result.ok, false, '末级是符号链接：不是可收紧的对象，必须拒绝')
  assert.match(result.message, /符号链接|非普通文件/, `必须说明拒绝原因：${result.message}`)
  assert.strictEqual(fs.statSync(victim).mode & 0o777, widened,
    '链接目标的权限必须原样保留——按路径 chmod 在这一路上会把 victim 改成 0600')
})

test('C10-019 直调 enforceOwnerOnlyMode：校验通过后路径被换成符号链接 → 收紧只落在已校验的 inode 上，链接目标不动', () => {
  const dir = makeDir()
  const file = path.join(dir, 'filter-rules.json')
  const victim = path.join(dir, 'victim.json')
  const parked = path.join(dir, 'parked.json')
  writeJson(file, { schema: 1, revision: 1, filter: { pingbibiaoti: '待收紧' } })
  writeJson(victim, { schema: 1, revision: 2, filter: { pingbibiaoti: '别人的文件' } })
  const fileMode = (fs.statSync(file).mode & 0o777) | 0o044
  fs.chmodSync(file, fileMode)
  const victimMode = (fs.statSync(victim).mode & 0o777) | 0o044
  fs.chmodSync(victim, victimMode)

  // 精确复现「校验通过之后、写入之前」这个窗口：真实的 lstat 结果照原样交回（校验看到的仍是
  // 刚打开的那个普通文件，dev/ino 都对得上），交回之前把路径换成指向 victim 的链接。
  const realLstat = fs.lstatSync
  let swapped = false
  fs.lstatSync = function (target, options) {
    if (swapped || target !== file) return realLstat.call(fs, target, options)
    swapped = true
    const stat = realLstat.call(fs, target, options)
    fs.renameSync(file, parked)
    fs.symlinkSync(victim, file)
    return stat
  }
  let result
  try {
    result = enforceOwnerOnlyMode(file)
  } finally {
    fs.lstatSync = realLstat
  }
  assert.strictEqual(swapped, true, '前置：替换窗口必须真的被执行到（否则这条用例什么都没测）')
  assert.strictEqual(fs.statSync(victim).mode & 0o777, victimMode,
    '链接目标（victim）权限必须原样保留——按路径 chmod 会跟随链接把 victim 改成 0600，还只报「复检仍为 0664」')
  assert.strictEqual(fs.statSync(parked).mode & 0o777, 0o600,
    '收紧必须落在已经校验过的那份 inode 上（路径被搬走后它仍在同一 inode）')
  assert.deepStrictEqual(result, { ok: true, tightened: true },
    '收紧对象是已校验的 fd，写入必然作用在它上面 ⇒ 成功；按路径改的实现会返回「复检仍为 0664」')
})

test('A4 文件删除即作废本目录 lastGood：后续畸形文件不得复活旧规则', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 9, filter: { pingbibiaoti: '旧规则' } })
  assert.strictEqual(loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).source, 'override')

  fs.rmSync(file)
  const defaulted = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(defaulted.source, 'default', '删文件 = 用户恢复代码默认')
  assert.strictEqual(defaulted.filter.pingbibiaoti, '默认标题')

  // 之后又出现畸形文件：必须回代码默认，不得把删除前那份规则复活
  writeRaw(file, '不是 JSON')
  const bad = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(bad.source, 'corrupt')
  assert.strictEqual(bad.lastGoodUsed, false, '删除已作废 lastGood，畸形文件不得把它复活')
  assert.strictEqual(bad.revision, 0)
  assert.strictEqual(bad.filter.pingbibiaoti, '默认标题')
})

// ===== 生效快照写读往返 =====
test('writeAppliedSnapshot 写入 0600 快照，readAppliedSnapshot 可读回', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const wrote = writeAppliedSnapshot({
    cacheDir: dir,
    filter: { pingbibiaoti: 'x', pingbineirong: 'y', bogus: 'no' },
    keyword: { zkt_gjc: 'k' },
    revision: 3,
    source: 'override',
    hash: 'abc123'
  })
  assert.strictEqual(wrote, true)
  assert.strictEqual(fs.statSync(paths.applied).mode & 0o777, 0o600, '生效快照必须是 0600')
  const read = readAppliedSnapshot(dir)
  assert.strictEqual(read.status, 'ok')
  assert.strictEqual(read.snapshot.schema, FILTER_RULES_SCHEMA)
  assert.strictEqual(read.snapshot.revision, 3)
  assert.strictEqual(read.snapshot.source, 'override')
  assert.strictEqual(read.snapshot.hash, 'abc123')
  assert.match(read.snapshot.appliedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.deepStrictEqual(Object.keys(read.snapshot.filter), [...FILTER_RULE_FIELDS])
  assert.strictEqual(read.snapshot.filter.pingbibiaoti, 'x')
  assert.strictEqual('bogus' in read.snapshot.filter, false)
  assert.deepStrictEqual(read.snapshot.keyword, { zkt_gjc: 'k' })
  // 落盘内容与返回值一致（避免「读回的是缓存」假通过）
  assert.deepStrictEqual(readJson(paths.applied), read.snapshot)
})

// ===== v3.411：规则内容不变时不重写 applied.json（省掉每轮约 1 GB 的纯浪费写入）=====
// 「到底有没有写盘」用 inode 判：writeAtomic 是「唯一临时文件 + rename」，真写一次 ⇒ applied 换成新 inode；
// 而写盘时旧文件仍被占用，临时文件不可能拿到同一个 inode ⇒ 跳过写盘必然表现为 inode 不变。
// 只比 mtime 不够硬：同一毫秒内重写会让 mtime 看起来没变（这正是旧实现的采样现象之一）。
const sleepMs = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

test('v3.411 生效快照内容不变不写盘：同一份规则连写两次，第二次返回 true 且文件一字不动（appliedAt 不刷新）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const args = {
    cacheDir: dir,
    filter: { pingbibiaoti: 'x', pingbineirong: 'y', pingbitime: '7' },
    keyword: { zkt_gjc: 'k' },
    revision: 3,
    source: 'override',
    hash: 'h1'
  }
  assert.strictEqual(writeAppliedSnapshot(args), true, '第一次（文件还不存在）必须真写')
  const firstState = readTextAndStat(paths.applied)
  sleepMs(5) // 让「若重写」的 appliedAt 必然不同，避免同毫秒造成的假通过
  assert.strictEqual(writeAppliedSnapshot(args), true, '内容一致时也必须返回 true（调用方不得以为写入失败）')
  const secondState = readTextAndStat(paths.applied)
  assert.strictEqual(secondState.stat.ino, firstState.stat.ino, '内容一致不得写盘（inode 变了就说明重写过）')
  assert.strictEqual(secondState.text, firstState.text, '文件内容必须一字不动（含 appliedAt）')

  // 快照是手改/旧版本写的：filter 键序、keyword 键序不同但内容相同 → 仍必须判「内容一致」而不写盘。
  // 「纯函数式比较」在这里是硬要求：按 JSON 文本或键序比会把这份快照误判成「变了」而白写一轮。
  writeRaw(paths.applied, JSON.stringify({
    keyword: { zkt_gjc: 'k' },
    filter: Object.fromEntries([...FILTER_RULE_FIELDS].reverse().map((field) => [field, args.filter[field] || ''])),
    lastGoodUsed: false,
    appliedAt: '2020-01-01T00:00:00.000Z',
    hash: 'h1',
    source: 'override',
    revision: 3,
    schema: 1
  }))
  const reorderedBefore = readTextAndStat(paths.applied)
  assert.strictEqual(writeAppliedSnapshot(args), true, '键序不同的等价快照也必须跳过写盘')
  const reorderedAfter = readTextAndStat(paths.applied)
  assert.strictEqual(reorderedAfter.stat.ino, reorderedBefore.stat.ino, '键序不同不是内容变化：不得重写')
  assert.strictEqual(JSON.parse(reorderedAfter.text).appliedAt, '2020-01-01T00:00:00.000Z', '跳过写盘必须保留磁盘上的旧 appliedAt')
})

test('v3.411 生效快照内容变化必写盘：revision / filter 字段 / keyword / 恢复默认任一变化都重写且 appliedAt 变新', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const base = {
    cacheDir: dir,
    filter: { pingbibiaoti: 'a', pingbineirong: 'b' },
    keyword: { zkt_gjc: 'k' },
    revision: 3,
    source: 'override',
    hash: 'h1'
  }
  assert.strictEqual(writeAppliedSnapshot(base), true)
  let prev = readJson(paths.applied)
  // ① revision bump（控制台保存规则 = 覆盖文件 revision +1）
  sleepMs(5)
  assert.strictEqual(writeAppliedSnapshot({ ...base, revision: 4 }), true)
  let now = readJson(paths.applied)
  assert.strictEqual(now.revision, 4, 'revision 变化必须落盘')
  assert.ok(Date.parse(now.appliedAt) > Date.parse(prev.appliedAt),
    `revision 变化必须刷新 appliedAt（旧 ${prev.appliedAt} / 新 ${now.appliedAt}）`)
  // ② 单个 filter 字段变化（revision/hash 故意不动：判据不能只看 revision）
  sleepMs(5)
  prev = now
  assert.strictEqual(writeAppliedSnapshot({ ...base, revision: 4, filter: { pingbibiaoti: 'a', pingbineirong: 'b2' } }), true)
  now = readJson(paths.applied)
  assert.strictEqual(now.filter.pingbineirong, 'b2', '任一 filter 字段变化必须落盘')
  assert.ok(Date.parse(now.appliedAt) > Date.parse(prev.appliedAt), 'filter 字段变化必须刷新 appliedAt')
  // ③ keyword.zkt_gjc 变化
  sleepMs(5)
  prev = now
  assert.strictEqual(writeAppliedSnapshot({
    ...base, revision: 4, filter: { pingbibiaoti: 'a', pingbineirong: 'b2' }, keyword: { zkt_gjc: 'k2' }
  }), true)
  now = readJson(paths.applied)
  assert.strictEqual(now.keyword.zkt_gjc, 'k2', 'keyword 变化必须落盘')
  assert.ok(Date.parse(now.appliedAt) > Date.parse(prev.appliedAt), 'keyword 变化必须刷新 appliedAt')
  // ④ 恢复代码默认（source/hash/filter/keyword 一起变）
  sleepMs(5)
  prev = now
  assert.strictEqual(writeAppliedSnapshot({
    ...base, revision: 0, source: 'default', hash: 'h0', filter: {}, keyword: {}
  }), true)
  now = readJson(paths.applied)
  assert.strictEqual(now.source, 'default', '恢复默认必须落盘')
  assert.deepStrictEqual(now.filter, Object.fromEntries(FILTER_RULE_FIELDS.map((field) => [field, ''])),
    '恢复默认必须把 11 个字段都清成空串（不能留下上一轮的规则）')
  assert.ok(Date.parse(now.appliedAt) > Date.parse(prev.appliedAt), 'source/hash 变化必须刷新 appliedAt')
})

// ===== P2 第 2 轮 must_fix：source / hash / lastGoodUsed 三条判据必须各自被单独钉住 =====
// 为什么单列：降级轮沿用 LKG 时，revision/hash/filter/keyword 都可能与上一个正常轮**逐字相同**，
// 只有 source（override→corrupt）与 lastGoodUsed（false→true）会变；控制台红条完全靠这两个字段
// （scripts/console-assets/pages.js 要求 source==='corrupt' && lastGoodUsed===true）。
// 若把这三条比较当成「非内容字段」删掉，写盘会被误跳过、快照继续宣称「正常」，控制台在真降级时
// 仍显示「下一次加载起降级」。故这里每条比较各做一步**只改一个字段**的写入：任何一条被删都会
// 表现为「没写盘」（inode 不变）而当场变红。
test('v3.411 生效快照 source / hash / lastGoodUsed 各自单独变化都必须写盘（降级轮其余四字段可与上轮逐字相同）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  let args = {
    cacheDir: dir,
    filter: { pingbibiaoti: 'a', pingbineirong: 'b' },
    keyword: { zkt_gjc: 'k' },
    revision: 3,
    source: 'override',
    hash: 'h1',
    lastGoodUsed: false
  }
  assert.strictEqual(writeAppliedSnapshot(args), true, '前置：先落一份「正常轮」快照')
  // 每一小步只改 changes 里的字段，其余沿用上一步入参——「一次调用只动一个判据」是这条用例的全部意义。
  const step = (label, changes, verify) => {
    const prevState = readTextAndStat(paths.applied)
    const prevAt = JSON.parse(prevState.text).appliedAt
    sleepMs(5)
    args = { ...args, ...changes }
    assert.strictEqual(writeAppliedSnapshot(args), true, `${label}：必须返回 true（调用方不得以为写入失败）`)
    const nowState = readTextAndStat(paths.applied)
    const now = JSON.parse(nowState.text)
    assert.notStrictEqual(nowState.stat.ino, prevState.stat.ino,
      `${label}：必须真写盘——inode 没变说明被判成「内容一致」跳过了（对应比较被删/失效）`)
    assert.ok(Date.parse(now.appliedAt) > Date.parse(prevAt),
      `${label}：appliedAt 必须变新（旧 ${prevAt} / 新 ${now.appliedAt}）`)
    verify(now)
  }
  // ① hash 单独变化：revision/filter/keyword/source/lastGoodUsed 全不动（hash 最容易被当成「只是个指纹」删掉）
  step('hash 变化', { hash: 'h2' }, (now) => {
    assert.strictEqual(now.hash, 'h2', 'hash 变化必须落盘')
  })
  // ② source 单独变化：正常轮 override → 降级轮 corrupt
  step('source 变化', { source: 'corrupt' }, (now) => {
    assert.strictEqual(now.source, 'corrupt', 'source 变化必须落盘（控制台据此判断本轮降级）')
  })
  // ③ lastGoodUsed 单独变化：false → true，其余字段一个字都没动（降级轮沿用 LKG 的真实形态）
  step('lastGoodUsed 变化', { lastGoodUsed: true }, (now) => {
    assert.strictEqual(now.lastGoodUsed, true, 'lastGoodUsed 变化必须落盘（控制台红条依据之一）')
    assert.strictEqual(now.revision, 3, '降级轮的 revision 可与上一个正常轮逐字相同')
    assert.strictEqual(now.hash, 'h2', '降级轮的 hash 可与上一个正常轮逐字相同')
    assert.strictEqual(now.filter.pingbibiaoti, 'a', '降级轮的 filter 可与上一个正常轮逐字相同')
    assert.strictEqual(now.filter.pingbineirong, 'b', '降级轮的 filter 可与上一个正常轮逐字相同')
    assert.strictEqual(now.keyword.zkt_gjc, 'k', '降级轮的 keyword 可与上一个正常轮逐字相同')
  })
  // 控制台只认 applied 快照：仅翻转 source/lastGoodUsed 的一次调用后，读回必须得出「沿用了上次合法规则」
  const read = readAppliedSnapshot(dir)
  assert.strictEqual(read.status, 'ok')
  assert.strictEqual(read.snapshot.source, 'corrupt')
  assert.strictEqual(appliedLastGoodUsed(read.snapshot), true,
    '仅翻转 source/lastGoodUsed 的降级轮必须被控制台读成「沿用上次合法规则」')
})

test('v3.411 旧快照损坏（半截 JSON / schema 不对）→ 仍然重写成功并自愈', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const args = { cacheDir: dir, filter: { pingbibiaoti: 'x' }, keyword: {}, revision: 2, source: 'override', hash: 'h' }
  // 情形 A：写到一半的 JSON（读回 invalid）——不能因为「比不出内容」就跳过写盘
  writeRaw(paths.applied, '{"schema":1,"revision":2,"appliedAt":"2026-11-09T00:00:00.000Z","filter":{"pingbibiaoti":"x"')
  assert.strictEqual(readAppliedSnapshot(dir).status, 'invalid', '前置：旧快照必须是 invalid')
  assert.strictEqual(writeAppliedSnapshot(args), true, '旧快照损坏时必须重写成功')
  let read = readAppliedSnapshot(dir)
  assert.strictEqual(read.status, 'ok', '重写后必须是可读回的合法快照（自愈）')
  assert.strictEqual(read.snapshot.revision, 2)
  // 情形 B：合法 JSON 但 schema 不对（读回 invalid）→ 同样重写
  writeRaw(paths.applied, JSON.stringify({ schema: 99, revision: 2, appliedAt: 'x', filter: {}, keyword: {} }))
  assert.strictEqual(readAppliedSnapshot(dir).status, 'invalid')
  assert.strictEqual(writeAppliedSnapshot(args), true)
  read = readAppliedSnapshot(dir)
  assert.strictEqual(read.status, 'ok', 'schema 不对的旧快照也必须被重写覆盖')
  assert.strictEqual(read.snapshot.schema, FILTER_RULES_SCHEMA)
  // 情形 C：写完一次后再写同样入参 → 这次内容一致，跳过写盘（证明自愈后比较口径仍成立）
  const afterHeal = fs.statSync(paths.applied)
  assert.strictEqual(writeAppliedSnapshot(args), true)
  assert.strictEqual(fs.statSync(paths.applied).ino, afterHeal.ino, '自愈后的等价快照不得再次重写')
})

// ===== P2 返工 must_fix 1：跳过写盘前必须确认目标仍是 0600 =====
// 为什么：旧实现每轮 writeAtomic（0600 临时文件 + rename），等于每轮把权限修回 0600；改成「内容一致
// 就跳过」后，一份 0640 的 applied.json（缓存目录被整体拷贝/解包、备份恢复、用户手工 chmod）会在规则
// 不变期间永久保留，而快照里有用户全部过滤规则正文。SYSTEM_CONTRACT 把 applied/LKG 一律 0600 当硬口径。
test('P2 must_fix 1 内容一致但权限不是 0600：必须落到写盘分支自愈（mode 回 0600、inode 变化、appliedAt 刷新）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const args = {
    cacheDir: dir,
    filter: { pingbibiaoti: 'x', pingbineirong: 'y' },
    keyword: { zkt_gjc: 'k' },
    revision: 3,
    source: 'override',
    hash: 'h1'
  }
  assert.strictEqual(writeAppliedSnapshot(args), true, '前置：先写出一份合法快照')
  const clean = readTextAndStat(paths.applied)
  assert.strictEqual(clean.stat.mode & 0o777, 0o600, '前置：writeAtomic 写出的必须是 0600')
  // 模拟「缓存目录被整体拷贝/解包、备份恢复、手工 chmod」后的宽权限快照。目标模式用「0600 +
  // group 只读位」位组合表达（= 0640）：不写字面量宽松权限（Sonar S2612 把 chmod 的宽松字面量判成
  // 漏洞），也不在 chmod 前再取一次 stat（那是 CodeQL js/file-system-race 的 check→use 形状）。
  // 语义要钉住的仍是「非 0600 就必须自愈」——group 位哪怕只是只读也算过宽。
  const looseMode = 0o600 | 0o040
  assert.notStrictEqual(looseMode, 0o600, '前置：构造出的模式必须真的不是 0600（否则这条用例什么都没测）')
  fs.chmodSync(paths.applied, looseMode)
  const loose = readTextAndStat(paths.applied)
  assert.strictEqual(loose.stat.mode & 0o777, looseMode, `前置：权限必须已被改成 0${looseMode.toString(8)}`)
  const looseAppliedAt = JSON.parse(loose.text).appliedAt
  sleepMs(5)
  assert.strictEqual(writeAppliedSnapshot(args), true,
    '内容一致但权限过宽不得被当成「可跳过」：必须重写并返回 true（调用方不得以为写入失败）')
  const healed = readTextAndStat(paths.applied)
  assert.strictEqual(healed.stat.mode & 0o777, 0o600, '重写后必须自愈回 0600（快照含全部过滤规则正文）')
  assert.notStrictEqual(healed.stat.ino, loose.stat.ino,
    '必须是 writeAtomic 重写（inode 变化），不得只就地 chmod —— 后者会留着可能被改写的内容')
  assert.ok(Date.parse(JSON.parse(healed.text).appliedAt) > Date.parse(looseAppliedAt),
    `权限自愈的这次重写必须刷新 appliedAt（旧 ${looseAppliedAt} / 新 ${JSON.parse(healed.text).appliedAt}）`)
  assert.strictEqual(readAppliedSnapshot(dir).status, 'ok', '自愈后必须仍是可读回的合法快照')
  // 权限已正常 → 恢复「内容一致跳过写盘」语义（自愈不是每轮都写）
  const settled = readTextAndStat(paths.applied)
  assert.strictEqual(writeAppliedSnapshot(args), true)
  assert.strictEqual(readTextAndStat(paths.applied).stat.ino, settled.stat.ino,
    '权限正常且内容一致时必须恢复跳过写盘（inode 不变）')
})

test('P2 must_fix 1 isOwnerOnlyFile：只有 0600 普通文件才允许跳过；缺失/0700/0400/符号链接/目录一律 false', () => {
  const dir = makeDir()
  const file = path.join(dir, 'state.json')
  assert.strictEqual(isOwnerOnlyFile(file), false, '文件不存在（stat 失败）必须返回 false ⇒ 调用方落到写盘分支')
  writeRaw(file, '{}')
  fs.chmodSync(file, 0o600)
  assert.strictEqual(isOwnerOnlyFile(file), true, '0600 普通文件才是可跳过形态')
  fs.chmodSync(file, 0o640)
  assert.strictEqual(isOwnerOnlyFile(file), false, '0600 之外（哪怕 group 只读）都不算达标：不得跳过')
  // 判据是「恰好 0600」，不是「不许 others 读」：owner 位偏离 0600 同样不算达标。这里用两种
  // **只含 owner 位**的形态各钉一次（0700 = 多出执行位、0400 = 收到只读），既不写任何宽松权限
  // 字面量（Sonar S2612 只看 group/other 位），也不会被常量折叠成 world-accessible 的值。
  fs.chmodSync(file, 0o700)
  assert.strictEqual(fs.lstatSync(file).mode & 0o777, 0o700, '前置：权限必须已被改成 0700')
  assert.strictEqual(isOwnerOnlyFile(file), false, '0700（owner 多出执行位）必须返回 false')
  fs.chmodSync(file, 0o400)
  assert.strictEqual(isOwnerOnlyFile(file), false, '0400（owner 只读）必须返回 false')
  // 符号链接这一维要先让**目标**回到 0600 才不是恒真：否则目标仍是非 0600，即使实现把
  // lstat 换成 stat（跟随链接）也会读到非 0600 而返回 false，链接判据等于没测。
  fs.chmodSync(file, 0o600)
  assert.strictEqual(isOwnerOnlyFile(file), true, '前置：链接目标必须已回到 0600（否则下面的链接断言恒真）')
  const link = path.join(dir, 'link.json')
  fs.symlinkSync(file, link)
  assert.strictEqual(fs.lstatSync(link).isSymbolicLink(), true, '前置：夹具必须是符号链接')
  assert.strictEqual(isOwnerOnlyFile(link), false, '末级是符号链接一律 false：目标即使恰好 0600 也只认链接自身（换成 stat 跟随链接即变红）')
  const subdir = path.join(dir, 'sub')
  fs.mkdirSync(subdir)
  fs.chmodSync(subdir, 0o600)
  assert.strictEqual(isOwnerOnlyFile(subdir), false, '非普通文件（目录即使命中 0600）也不得当成可跳过')
})

// ===== P2 返工 must_fix 2：applied 是覆盖文件的超集，读上限必须加包装预算 =====
// 构造「覆盖文件贴 256 KiB 上限」的合并结果：11 个字段里前几个填满，末个按字节回削，使 applied
// 序列化后落在 (覆盖文件上限, applied 读上限]。旧实现拿 FILTER_MIN_TOTAL_BYTES 读 ⇒ 恒 ioError。
function nearLimitAppliedFilter (targetAppliedBytes) {
  const filter = {}
  for (const field of FILTER_RULE_FIELDS) filter[field] = ''
  const probe = () => Buffer.byteLength(JSON.stringify({
    schema: FILTER_RULES_SCHEMA,
    revision: 7,
    source: 'override',
    hash: 'h'.repeat(64),
    appliedAt: '2026-11-11T00:00:00.000Z',
    lastGoodUsed: false,
    filter,
    keyword: { zkt_gjc: 'k' }
  }), 'utf8')
  for (const field of FILTER_RULE_FIELDS) {
    if (field === 'pingbitime') continue
    // 按**读**上限填（快照只走读路径；写侧预算更小，这里不必可保存）。
    filter[field] = '中'.repeat(readCharsOf(field))
    if (probe() >= targetAppliedBytes) {
      // 回削这个字段，让整份快照落在目标附近（中文 3 字节/字）
      let chars = filter[field].length
      while (chars > 0 && probe() > targetAppliedBytes) {
        chars -= Math.max(1, Math.ceil((probe() - targetAppliedBytes) / 3))
        filter[field] = '中'.repeat(Math.max(0, chars))
      }
      break
    }
  }
  return filter
}

test('P2 must_fix 2 贴 256 KiB 的覆盖文件写出的 applied >256 KiB 仍必须读回 ok，且第二次相同内容跳过写盘', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const filter = nearLimitAppliedFilter(RULES_READ_MAX_BYTES + 512)
  const args = {
    cacheDir: dir,
    filter,
    keyword: { zkt_gjc: 'k' },
    revision: 7,
    source: 'override',
    hash: 'h'.repeat(64)
  }
  assert.strictEqual(writeAppliedSnapshot(args), true, '前置：贴上限的快照必须写得进去')
  const firstState = readTextAndStat(paths.applied)
  const size = firstState.stat.size
  assert.ok(size > RULES_READ_MAX_BYTES,
    `前置：夹具必须让 applied 越过覆盖文件读上限（实得 ${size}，上限 ${RULES_READ_MAX_BYTES}）`)
  assert.ok(size <= APPLIED_MAX_BYTES,
    `写出的 applied 必须落在自己的读上限内（${size} > ${APPLIED_MAX_BYTES}）`)
  const read = readAppliedSnapshot(dir)
  assert.strictEqual(read.status, 'ok',
    `applied 只是多了包装（约 +179 字节）就必须读得回；旧实现按覆盖文件上限读 ⇒ 恒 ioError：${JSON.stringify(read.error || {})}`)
  assert.strictEqual(read.snapshot.filter.pingbineirong, filter.pingbineirong, '读回的字段必须逐字相等')
  // 第二次相同内容 → 必须跳过（旧实现第一轮就读不回 ⇒ prev 恒 ioError ⇒ 每轮重写、控制台一直「尚未生效」）
  sleepMs(5)
  assert.strictEqual(writeAppliedSnapshot(args), true, '内容一致必须返回 true')
  const afterState = readTextAndStat(paths.applied)
  assert.strictEqual(afterState.stat.ino, firstState.stat.ino, '内容一致必须跳过写盘（inode 不应变化）')
  assert.strictEqual(afterState.text, firstState.text, '跳过写盘时文件必须一字不动（含 appliedAt）')
})

test('P2 must_fix 2 写侧同口径：序列化后超过 applied 读上限 ⇒ 不落盘 + 告警（绝不产出「写成功但读不回」）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const huge = {}
  for (const field of FILTER_RULE_FIELDS) huge[field] = field === 'pingbitime' ? '7' : '中'.repeat(readCharsOf(field))
  // 先落一份合法快照：预检拒绝不得破坏已有快照（写侧「不落盘」不等于「清空」）
  const base = { cacheDir: dir, filter: { pingbibiaoti: 'x' }, keyword: {}, revision: 1, source: 'override', hash: 'h' }
  assert.strictEqual(writeAppliedSnapshot(base), true)
  const before = readTextAndStat(paths.applied)
  const warned = []
  const origWarn = console.warn
  console.warn = (...parts) => { warned.push(parts.join(' ')) }
  let ok
  try {
    ok = writeAppliedSnapshot({ cacheDir: dir, filter: huge, keyword: {}, revision: 1, source: 'override', hash: 'h' })
  } finally {
    console.warn = origWarn
  }
  assert.strictEqual(ok, false, '超过读上限必须返回 false（否则调用方以为快照已落盘）')
  assert.match(warned.join('\n'), /超过生效快照读上限/,
    `写侧必须留一条告警（本路径每路径只告警一次）：${JSON.stringify(warned)}`)
  const afterReject = readTextAndStat(paths.applied)
  assert.strictEqual(afterReject.stat.ino, before.stat.ino, '预检拒绝不得动已有快照')
  assert.strictEqual(afterReject.text, before.text, '预检拒绝不得改写已有快照')
  assert.strictEqual(readAppliedSnapshot(dir).status, 'ok', '磁盘上原有的快照必须仍读得回')

  // 全新目录：超限直接不建文件 ⇒ 不会出现「文件存在但读不回」
  const freshDir = makeDir()
  const freshPaths = filterRulesPaths(freshDir)
  const freshWarned = []
  console.warn = (...parts) => { freshWarned.push(parts.join(' ')) }
  let freshOk
  try {
    freshOk = writeAppliedSnapshot({
      cacheDir: freshDir, filter: huge, keyword: {}, revision: 1, source: 'override', hash: 'h'
    })
  } finally {
    console.warn = origWarn
  }
  assert.strictEqual(freshOk, false)
  assert.match(freshWarned.join('\n'), /超过生效快照读上限/,
    '告警按路径去重：换一个目录仍必须留痕（不得因别的路径已告警就静默）')
  assert.strictEqual(fs.existsSync(freshPaths.applied), false, '超限时不得留下任何文件')
  assert.strictEqual(readAppliedSnapshot(freshDir).status, 'missing', '没写出去就必须是 missing，而不是一份读不回的残骸')
})

// C5-047：writeAppliedSnapshot 的返回值是「快照到底有没有写成」的唯一信号（xbk_app 用它打 warn + run log），
// 但此前全文件只有一条 `strictEqual(wrote, true)` 正向断言 —— 把实现改成恒 true，整套仍然全绿
// （本条已用变异探针实测）。下面两条把失败分支钉死：返回 false、不抛、不留半成品。
test('writeAppliedSnapshot 失败分支：applied 路径被目录占位 → 返回 false、不抛、不改占位', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  fs.mkdirSync(paths.applied) // 目标路径是目录：writeAtomic 的 isRegularOrMissing 拒绝写入
  let wrote
  assert.doesNotThrow(() => {
    wrote = writeAppliedSnapshot({ cacheDir: dir, filter: { pingbibiaoti: 'x' }, keyword: {}, revision: 1, source: 'override', hash: 'h' })
  }, '写不进去属于可预期失败，必须返回 false 而不是抛错（调用方按布尔处理）')
  assert.strictEqual(wrote, false, '快照没写成必须返回 false（恒 true 的实现会让调用方以为已落盘）')
  assert.strictEqual(fs.statSync(paths.applied).isDirectory(), true, '失败时不得删除/替换占位目录')
  assert.strictEqual(readAppliedSnapshot(dir).status, 'ioError', '读回必须如实报告 ioError，不得假装有一份快照')
})

test('writeAppliedSnapshot 失败分支：建临时文件报 EACCES → 返回 false 且不留半成品快照', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  // 用注入的 EACCES 而不是 chmod 0500：以 root 跑门禁时目录权限拦不住写入，夹具会假绿（甚至断言失败）。
  // writeAtomic 的临时文件名形如 `<applied>.<pid>.<ts>.<rand>.tmp`，只拦这一条路径，其余 fs 调用照旧。
  const realOpen = fs.openSync
  fs.openSync = function (target, ...args) {
    const name = String(target)
    if (name.startsWith(paths.applied + '.') && name.endsWith('.tmp')) {
      const err = new Error('EACCES: permission denied, open ' + name)
      err.code = 'EACCES'
      throw err
    }
    return realOpen.call(this, target, ...args)
  }
  let wrote
  try {
    wrote = writeAppliedSnapshot({ cacheDir: dir, filter: { pingbibiaoti: 'x' }, keyword: {}, revision: 2, source: 'override', hash: 'h' })
  } finally {
    fs.openSync = realOpen
  }
  assert.strictEqual(wrote, false, 'EACCES 下必须返回 false（不得把失败报成成功）')
  assert.deepStrictEqual(fs.readdirSync(dir), [], '写入失败不得留下快照或临时文件')
  assert.strictEqual(readAppliedSnapshot(dir).status, 'missing', '失败后状态仍应是 missing，而不是一份可疑的快照')
})

test('readAppliedSnapshot：missing / invalid / ioError 三态', () => {
  const dir = makeDir()
  assert.strictEqual(readAppliedSnapshot(dir).status, 'missing')
  const paths = filterRulesPaths(dir)
  writeRaw(paths.applied, 'not-json')
  assert.strictEqual(readAppliedSnapshot(dir).status, 'invalid')
  writeRaw(paths.applied, JSON.stringify({ schema: 2, revision: 0, appliedAt: 'x', filter: {}, keyword: {} }))
  assert.strictEqual(readAppliedSnapshot(dir).status, 'invalid')
  fs.rmSync(paths.applied)
  fs.mkdirSync(paths.applied)
  assert.strictEqual(readAppliedSnapshot(dir).status, 'ioError')
})

test('C9-019 生效快照 filter/keyword 字段按覆盖文件同口径收紧（非字符串/未知字段即 invalid）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const base = { schema: 1, revision: 1, source: 'override', hash: 'h', appliedAt: '2026-10-18T00:00:00.000Z' }
  const cases = [
    { filter: { pingbibiaoti: 123 }, keyword: {}, why: 'filter 字段是数字' },
    { filter: { pingbibiaoti: { a: 1 } }, keyword: {}, why: 'filter 字段是对象' },
    { filter: { evil: 'x' }, keyword: {}, why: 'filter 含白名单外字段' },
    { filter: { pingbibiaoti: 'x' }, keyword: { zkt_gjc: 42 }, why: 'keyword.zkt_gjc 是数字' },
    { filter: { pingbibiaoti: 'x' }, keyword: { zkt_gjc: ['a'] }, why: 'keyword.zkt_gjc 是数组' }
  ]
  for (const c of cases) {
    writeRaw(paths.applied, JSON.stringify({ ...base, filter: c.filter, keyword: c.keyword }))
    const read = readAppliedSnapshot(dir)
    assert.strictEqual(read.status, 'invalid', `${c.why} 必须判 invalid（不能当合法快照读回）`)
    assert.strictEqual(read.error.code, 'invalid_schema', `${c.why} 的错误码应为 invalid_schema`)
  }
  // 对照：未提供的字段视同空（与 parseStoredRules 一致，不强制补齐 11 个），合法快照照旧 ok
  writeRaw(paths.applied, JSON.stringify({ ...base, filter: { pingbibiaoti: 'x' }, keyword: {} }))
  assert.strictEqual(readAppliedSnapshot(dir).status, 'ok', '缺省字段不得被误判为损坏')
})

// ===== FIFO 探针夹具（F4-2 与 F4-1 的 LKG 读取共用）=====
// 为什么必须借子进程 + timeout：同步 open 阻塞的是整个事件循环，同进程内没有任何超时能打断它；
// 只有外部 `timeout 15` 能证明「进程自己及时结束了」——exit=124 就是挂死的证据。
// 3 秒硬杀对高负载 CI 太紧（node 启动 + HTTP 往返本身就可能吃掉 3 秒，挂死与慢运行分不开）：
// 硬杀放宽到 15 秒、内部「及时返回」判据放宽到 10 秒，只给余量，不丢「挂死必 exit=124」的语义。
const FIFO_TIMEOUT_SEC = 15
const FIFO_RETURN_MAX_MS = 10000
const MKFIFO_CANDIDATES = ['/usr/bin/mkfifo', '/bin/mkfifo', '/usr/local/bin/mkfifo']
const findOnDisk = (candidates) => {
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate } catch (e) { /* 探测失败按不存在 */ }
  }
  return ''
}
const MKFIFO = findOnDisk(MKFIFO_CANDIDATES)
const TIMEOUT_BIN = findOnDisk(['/usr/bin/timeout', '/bin/timeout'])
const FIFO_SKIP = MKFIFO && TIMEOUT_BIN
  ? null
  : `缺少 ${MKFIFO ? '' : 'mkfifo'}${MKFIFO && !TIMEOUT_BIN ? 'timeout' : ''}（Linux 宿主必须真跑，不得静默当作已验证）`

// 探针统一约定：stdout 一行 JSON；父进程断言 exit≠124 且耗时 < 10s（硬杀线 timeout 15s）。
function runProbeUnderTimeout (script, dir) {
  const probe = spawnSync(TIMEOUT_BIN, [String(FIFO_TIMEOUT_SEC), process.execPath, '-e', script], {
    encoding: 'utf8',
    cwd: __dirname,
    env: { ...process.env, XBK_FIFO_DIR: dir }
  })
  const out = `${probe.stdout || ''}${probe.stderr || ''}`
  assert.notStrictEqual(probe.status, 124,
    `读取在 FIFO 上挂死（timeout ${FIFO_TIMEOUT_SEC} 强杀、exit=124）：裸 O_RDONLY / readFileSync 阻塞等写者——${out.slice(-600)}`)
  assert.strictEqual(probe.status, 0, `探针必须以 0 正常结束：status=${probe.status} signal=${probe.signal} ${out.slice(-600)}`)
  return JSON.parse(String(probe.stdout).trim().split('\n').pop())
}

function makeFifoDir (name) {
  const dir = makeDir()
  const file = path.join(dir, name)
  require('node:child_process').execFileSync(MKFIFO, [file])
  return { dir, file }
}

// ===== 控制台口径对齐：lastGoodUsed 只认运行侧 applied.json =====
test('applied 快照 lastGoodUsed：写入布尔化、读回保持（旧快照缺省按 false 兼容）', () => {
  const dir = makeDir()
  assert.strictEqual(writeAppliedSnapshot({
    cacheDir: dir, filter: { pingbibiaoti: 'x' }, keyword: {}, revision: 2, source: 'corrupt', hash: 'h', lastGoodUsed: true
  }), true)
  const read = readAppliedSnapshot(dir)
  assert.strictEqual(read.status, 'ok')
  assert.strictEqual(read.snapshot.lastGoodUsed, true, '降级轮必须把 lastGoodUsed=true 落进快照')
  assert.strictEqual(appliedLastGoodUsed(read.snapshot), true)

  // 不传 lastGoodUsed 的调用方（旧代码/其他入口）落盘为 false，不得写成 undefined
  assert.strictEqual(writeAppliedSnapshot({ cacheDir: dir, filter: {}, keyword: {}, revision: 1, source: 'override', hash: 'h' }), true)
  const second = readAppliedSnapshot(dir)
  assert.strictEqual(second.snapshot.lastGoodUsed, false)
  assert.deepStrictEqual(readJson(filterRulesPaths(dir).applied), second.snapshot, '落盘内容与读回一致')

  // 旧快照（v3.405 及以前没有该字段）必须照旧 ok、按 false 处理
  const paths = filterRulesPaths(dir)
  writeRaw(paths.applied, JSON.stringify({
    schema: 1, revision: 3, source: 'corrupt', hash: 'h', appliedAt: '2026-11-09T00:00:00.000Z', filter: {}, keyword: {}
  }))
  const legacy = readAppliedSnapshot(dir)
  assert.strictEqual(legacy.status, 'ok', '缺少 lastGoodUsed 的旧快照不得被判损坏')
  assert.strictEqual(appliedLastGoodUsed(legacy.snapshot), false, '旧快照无该字段 ⇒ 不得声称沿用了 LKG')
})

test('appliedLastGoodUsed 口径：只有 source=corrupt 且 lastGoodUsed=true 才算沿用 LKG', () => {
  assert.strictEqual(appliedLastGoodUsed({ source: 'corrupt', lastGoodUsed: true }), true)
  assert.strictEqual(appliedLastGoodUsed({ source: 'corrupt', lastGoodUsed: false }), false)
  assert.strictEqual(appliedLastGoodUsed({ source: 'override', lastGoodUsed: true }), false,
    'override 轮的 lastGoodUsed 无意义（规则已正常加载），不得据此显示「沿用上次」')
  assert.strictEqual(appliedLastGoodUsed({ source: 'default', lastGoodUsed: true }), false)
  assert.strictEqual(appliedLastGoodUsed({ source: 'corrupt' }), false, '缺字段按 false')
  assert.strictEqual(appliedLastGoodUsed(null), false, '没有快照（missing/不可读）按 false')
  assert.strictEqual(appliedLastGoodUsed([1]), false, '数组不是快照')
})

test('控制台口径：GET /api/config/filter 的 lastGoodUsed 取自 applied，不用控制台进程自己的 LKG', () => {
  // F4：响应体组装从 console.js 搬进 store（buildFilterGetPayload），契约随之落在这里：
  // ① 结构：`lastGoodUsed:` 的值必须是 appliedLastGoodUsed(applied)（不是 loaded.lastGoodUsed，
  //    也不是常量），且 console.js 里**不再**出现该字段（单一来源，改回旧写法即红）；
  // ② 行为：loaded 上带一个诱饵 lastGoodUsed，载荷必须仍用 applied 快照的——这才是「运行侧口径」。
  const model = loadModel('xbk_filter_store.js')
  // 只扫 buildFilterGetPayload 的函数体：store 里其他 `lastGoodUsed:`（写 applied 快照、写 LKG）
  // 是**生产方**，不是 GET 读面的推导，不该被这条口径约束。
  let builder = null
  walkAst(model.ast, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name === 'buildFilterGetPayload') builder = node
  })
  assert.ok(builder, 'GET 读面必须由 buildFilterGetPayload 组装（F4：响应形状单一来源）')
  const fields = []
  walkAst(builder, (node) => {
    if (node.type === 'Property' && !node.computed && keyName(node.key) === 'lastGoodUsed') fields.push(node.value)
  })
  assert.ok(fields.length > 0,
    'GET /api/config/filter 的 payload 必须带 lastGoodUsed 字段（控制台要能展示运行侧降级状态）')
  const derived = fields.filter((value) => value.type === 'CallExpression' &&
    memberPathOf(value.callee) === 'appliedLastGoodUsed' &&
    value.arguments.length === 1 && value.arguments[0].type === 'Identifier' &&
    value.arguments[0].name === 'applied')
  assert.strictEqual(derived.length, fields.length,
    `lastGoodUsed 必须由 applied 快照推导（运行侧口径）：实得 ${fields.map((v) => memberPathOf(v.callee) || v.type).join(', ')}`)
  const usesLocalLkg = fields.some((value) => memberPathOf(value) === 'loaded.lastGoodUsed')
  assert.ok(!usesLocalLkg, '不得用控制台进程自己读文件的 lastGoodUsed 冒充运行侧')
  const consoleModel = loadModel('scripts/console.js')
  let consoleOwns = 0
  walkAst(consoleModel.ast, (node) => {
    if (node.type === 'Property' && !node.computed && keyName(node.key) === 'lastGoodUsed') consoleOwns += 1
  })
  assert.strictEqual(consoleOwns, 0,
    'F4：lastGoodUsed 只能在 buildFilterGetPayload 里组装（console.js 里再写一份 = 两处口径）')
  // 行为：诱饵 loaded.lastGoodUsed 不得顶替 applied 快照里的运行侧记录
  const payload = buildFilterGetPayload({
    loaded: { source: 'override', revision: 7, filter: { pingbibiaoti: 'a' }, override: {}, keyword: {}, lastGoodUsed: true },
    appliedRead: { status: 'ok', snapshot: { revision: 7, source: 'corrupt', hash: 'h', appliedAt: 1700000000000, lastGoodUsed: true } },
    wideMatch: [],
    limits: {}
  })
  assert.strictEqual(payload.lastGoodUsed, true, 'applied 快照记录了运行时降级 ⇒ payload.lastGoodUsed 必须是 true')
  // 同一份诱饵、但 applied 是正常快照 ⇒ 必须 false（跑的是 applied，不是 loaded）
  const healthy = buildFilterGetPayload({
    loaded: { source: 'override', revision: 7, filter: {}, override: {}, lastGoodUsed: true },
    appliedRead: { status: 'ok', snapshot: { revision: 7, source: 'override', hash: 'h', appliedAt: 1700000000000 } },
    wideMatch: [],
    limits: {}
  })
  assert.strictEqual(healthy.lastGoodUsed, false,
    'applied 正常时 lastGoodUsed 必须 false——拿 loaded.lastGoodUsed 会给出假绿')
  const noApplied = buildFilterGetPayload({ loaded: { source: 'override', revision: 7, filter: {}, override: {} }, appliedRead: { status: 'missing' }, wideMatch: [], limits: {} })
  assert.strictEqual(noApplied.lastGoodUsed, false, '没有 applied 快照时 lastGoodUsed 必须是 false（不是 undefined/true）')
})

// ===== F4-3：瞬时读失败（replaced/ioError）重读一次，不折叠成永久降级 =====
// 用替换 storage.readSafeTextResult 的方式注入——真实竞态（另一进程在 fstat 后 rename）不可
// 确定复现；每次注入都记录调用次数，用来区分「重读一次」与「直接降级 / 无脑重试多次」。
function withInjectedReads (statuses, fn) {
  const storageMod = require('./xbk_storage')
  const realRead = storageMod.readSafeTextResult
  const calls = []
  try {
    storageMod.readSafeTextResult = (p, maxBytes, options) => {
      const index = calls.length
      calls.push({ p: String(p), options })
      if (index < statuses.length) {
        const status = statuses[index]
        return status === 'OK_DELEGATE'
          ? realRead(p, maxBytes, options)
          : { status, text: null, error: new Error(`注入 ${status}`) }
      }
      return realRead(p, maxBytes, options)
    }
    const result = fn()
    return { result, calls }
  } finally {
    storageMod.readSafeTextResult = realRead
  }
}

test('F4-3 验收 3：注入 status=replaced → 重读一次成功，degraded=false（50ms 退避）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeJson(filterRulesPaths(dir).file, { schema: 1, revision: 3, filter: { pingbibiaoti: '瞬时替换' } })
  const t0 = Date.now()
  const { result, calls } = withInjectedReads(['replaced', 'OK_DELEGATE'], () =>
    loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }))
  const elapsed = Date.now() - t0
  const ruleReads = calls.filter(c => c.p === filterRulesPaths(dir).file)
  assert.strictEqual(ruleReads.length, 2, `replaced 必须恰好重读一次（实际 ${ruleReads.length} 次）`)
  assert.strictEqual(result.source, 'override', '重读成功后必须正常生效（不得把瞬时失败折叠成降级）')
  assert.strictEqual(result.degraded, false, '重读成功必须 degraded=false（旧实现这里恒为 true）')
  assert.strictEqual(result.lastGoodUsed, false, '本轮是正常加载，不得标记 lastGoodUsed')
  assert.strictEqual(result.filter.pingbibiaoti, '瞬时替换')
  assert.ok(elapsed >= 45, `重读前必须有 50ms 退避（实测 ${elapsed}ms；无退避会让瞬时写者来不及完成）`)
  assert.strictEqual(ruleReads[0].options && ruleReads[0].options.openNonBlocking, true, '重读也必须带 openNonBlocking')
})

test('F4-3 ioError 同口径：重读一次成功即正常生效', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeJson(filterRulesPaths(dir).file, { schema: 1, revision: 4, filter: { pingbibiaoti: '瞬时 EIO' } })
  const { result, calls } = withInjectedReads(['ioError', 'OK_DELEGATE'], () =>
    loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }))
  const ruleReads = calls.filter(c => c.p === filterRulesPaths(dir).file)
  assert.strictEqual(ruleReads.length, 2, `ioError 必须恰好重读一次（实际 ${ruleReads.length} 次）`)
  assert.strictEqual(result.source, 'override')
  assert.strictEqual(result.degraded, false, 'ioError 恢复后不得判降级')
})

test('F4-3 重读仍失败 → 降级且只重试一次（不无限重读、不隔离文件）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeJson(filterRulesPaths(dir).file, { schema: 1, revision: 5, filter: { pingbibiaoti: '永远换不到' } })
  const before = fs.readdirSync(dir).sort(byCodeUnit)
  const { result, calls } = withInjectedReads(['replaced', 'replaced'], () =>
    loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }))
  const ruleReads = calls.filter(c => c.p === filterRulesPaths(dir).file)
  assert.strictEqual(ruleReads.length, 2, `只允许重读一次（实际 ${ruleReads.length} 次）：重试风暴会让挂死的文件系统把整轮拖长`)
  assert.strictEqual(result.source, 'corrupt')
  assert.strictEqual(result.degraded, true)
  assert.strictEqual(result.lastGoodUsed, false, '没有 LKG 时回代码默认')
  assert.match(String(result.error.message), /replaced/, '降级原因必须保留读状态（排障要看得到 replaced/ioError）')
  assert.deepStrictEqual(fs.readdirSync(dir).sort(byCodeUnit), before, '降级不得隔离/改名/新建任何文件（本模块从不移动用户文件）')
})

test('F4-3 unsafe / tooLarge 是确定性判据：直接降级、不做重读', () => {
  for (const status of ['unsafe', 'tooLarge']) {
    resetStoreStateForTests()
    const dir = makeDir()
    writeJson(filterRulesPaths(dir).file, { schema: 1, revision: 6, filter: { pingbibiaoti: 'x' } })
    const { result, calls } = withInjectedReads([status], () =>
      loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }))
    const ruleReads = calls.filter(c => c.p === filterRulesPaths(dir).file)
    assert.strictEqual(ruleReads.length, 1, `${status} 不得重读（确定性判据，重读只会白等 50ms）：实际 ${ruleReads.length} 次`)
    assert.strictEqual(result.source, 'corrupt', `${status} 必须降级`)
    assert.strictEqual(result.lastGoodUsed, false, `${status} 无 LKG 时回代码默认`)
  }
})

// ===== F4-1：持久 LKG（新进程降级时沿用上次合法 override）=====
// 为什么必须开子进程：本套件的 loadFilterRules 调用都在同一进程里，进程内 lastGood 会掩盖
// 「新进程拿到的是代码默认」这个缺陷本体——控制台 auto-run 每 5 秒 spawn 的正是新进程。
const LKG_PROBE = `
const { loadFilterRules, writeAppliedSnapshot, readAppliedSnapshot } = require('./xbk_filter_store')
const dir = process.env.XBK_LKG_DIR
const defaults = JSON.parse(process.env.XBK_LKG_DEFAULTS)
const r = loadFilterRules({ cacheDir: dir, defaults, keyword: {} })
writeAppliedSnapshot({ cacheDir: dir, filter: r.filter, keyword: r.keyword, revision: r.revision, source: r.source, hash: 'probe-hash', lastGoodUsed: r.lastGoodUsed })
const applied = readAppliedSnapshot(dir)
process.stdout.write(JSON.stringify({
  source: r.source,
  degraded: r.degraded,
  lastGoodUsed: r.lastGoodUsed,
  revision: r.revision,
  filter: r.filter,
  applied: applied.status === 'ok' ? { status: 'ok', source: applied.snapshot.source, lastGoodUsed: applied.snapshot.lastGoodUsed, filter: applied.snapshot.filter } : { status: applied.status }
}))
`
function runLkgProbe (dir) {
  const probe = spawnSync(process.execPath, ['-e', LKG_PROBE], {
    encoding: 'utf8',
    // 夹具可到 readMaxBytes（512 KiB 预算 + 余量 ≈ 525 KB），而探针把 filter 回传两次（加载结果 +
    // 生效快照）≈ 1.1 MB：默认 1 MB 的 maxBuffer 会 ENOBUFS，status=null 被误报成「探针崩溃」。
    maxBuffer: 16 * 1024 * 1024,
    cwd: __dirname,
    env: { ...process.env, XBK_LKG_DIR: dir, XBK_LKG_DEFAULTS: JSON.stringify(DEFAULTS) }
  })
  const out = `${probe.stdout || ''}${probe.stderr || ''}`
  assert.strictEqual(probe.status, 0, `LKG 探针必须正常结束：${out.slice(-600)}`)
  return JSON.parse(String(probe.stdout).trim().split('\n').pop())
}

test('F4-1 成功加载 override 后落盘持久 LKG（0600、{schema,revision,hash,override}）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  writeJson(paths.file, { schema: 1, revision: 7, filter: { pingbibiaoti: '覆盖标题', pingbineirong: '覆盖内容' } })
  const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(loaded.source, 'override', '前置：覆盖文件必须被正常加载')
  assert.strictEqual(fs.existsSync(paths.lastgood), true, '成功加载 override 必须写 filter-rules.lastgood.json（否则新进程没有降级兜底）')
  assert.strictEqual(fs.statSync(paths.lastgood).mode & 0o777, 0o600, 'LKG 必须是 0600（含用户规则正文）')
  const lkg = readJson(paths.lastgood)
  assert.deepStrictEqual(Object.keys(lkg).sort(byCodeUnit), ['hash', 'override', 'revision', 'schema'], `LKG 形状必须恰为 {schema,revision,hash,override}：${JSON.stringify(Object.keys(lkg))}`)
  assert.strictEqual(lkg.schema, 1)
  assert.strictEqual(lkg.revision, 7)
  assert.match(lkg.hash, /^[0-9a-f]{64}$/, 'hash 必须是内容摘要（sha256 十六进制）')
  assert.deepStrictEqual(lkg.override, { pingbibiaoti: '覆盖标题', pingbineirong: '覆盖内容' },
    'override 只含覆盖文件里实际存在的字段原文（不得是「默认 + 覆盖」的合并结果，否则缺字段会被钉死成旧默认）')
})

test('F4-1 验收 1：写坏覆盖文件后**新进程**沿用上次合法 override（applied.lastGoodUsed=true，逐字段等于上次合并结果）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const file = filterRulesPaths(dir).file
  writeJson(file, { schema: 1, revision: 7, filter: { pingbibiaoti: '覆盖标题', pingbineirong: '覆盖内容' } })
  const good = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(good.source, 'override')
  const expected = mergeActiveFilter({ defaults: DEFAULTS, keyword: {}, override: { pingbibiaoti: '覆盖标题', pingbineirong: '覆盖内容' } })
  writeRaw(file, '{ 坏掉的 JSON')

  const fresh = runLkgProbe(dir)
  assert.strictEqual(fresh.source, 'corrupt', '坏文件必须判 corrupt/degraded（不是静默 override）')
  assert.strictEqual(fresh.degraded, true)
  assert.strictEqual(fresh.lastGoodUsed, true, '新进程必须用持久 LKG（旧实现这里恒为 false：进程内 Map 对新进程不存在）')
  assert.strictEqual(fresh.revision, 7, 'revision 必须沿用上次合法值')
  for (const field of FILTER_RULE_FIELDS) {
    assert.strictEqual(fresh.filter[field], expected.filter[field], `字段 ${field} 必须等于「上次合法 override + 代码默认」的合并结果`)
  }
  assert.notStrictEqual(fresh.filter.pingbibiaoti, DEFAULTS.pingbibiaoti, '绝不能回代码默认（那会悄悄放宽/改变规则）')
  assert.strictEqual(fresh.applied.status, 'ok', '探针必须写进 applied 快照')
  assert.strictEqual(fresh.applied.source, 'corrupt', 'applied 快照必须如实记录本轮来源是降级')
  assert.strictEqual(fresh.applied.lastGoodUsed, true, 'applied.json 必须带 lastGoodUsed=true（控制台口径据此展示）')
  assert.strictEqual(fresh.applied.filter.pingbibiaoti, expected.filter.pingbibiaoti, 'applied 快照的 filter 必须是本轮真实生效的合并结果')
})

test('F4-1 验收 2：删除覆盖文件 → LKG 一并失效，畸形文件不得复活旧规则（新进程同样回默认）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  writeJson(paths.file, { schema: 1, revision: 9, filter: { pingbibiaoti: '旧规则' } })
  assert.strictEqual(loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).source, 'override')
  assert.strictEqual(fs.existsSync(paths.lastgood), true, '前置：LKG 已写')

  fs.rmSync(paths.file)
  const defaulted = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(defaulted.source, 'default', '删文件 = 恢复代码默认')
  assert.strictEqual(fs.existsSync(paths.lastgood), false, '删正式覆盖文件必须同步删除 LKG（否则「删文件=恢复默认」不成立）')

  writeRaw(paths.file, '不是 JSON')
  const fresh = runLkgProbe(dir)
  assert.strictEqual(fresh.source, 'corrupt')
  assert.strictEqual(fresh.lastGoodUsed, false, 'LKG 已随删除作废，畸形文件不得把旧规则复活')
  assert.strictEqual(fresh.filter.pingbibiaoti, DEFAULTS.pingbibiaoti)
  assert.strictEqual(fresh.applied.lastGoodUsed, false, 'applied 快照必须如实记录 lastGoodUsed=false')
})

test('F4-1 applied.json 不能当 LKG：只有 applied 没有 lastgood 时必须回代码默认', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  // applied 每轮无条件覆盖（连降级轮都写），这里模拟「上一次是 override 轮」留下的快照。
  writeJson(paths.applied, {
    schema: 1,
    revision: 5,
    source: 'override',
    hash: 'h',
    appliedAt: '2026-11-09T00:00:00.000Z',
    filter: { pingbibiaoti: '从 applied 误用', pingbineirong: '从 applied 误用' },
    keyword: { zkt_gjc: '' }
  })
  writeRaw(paths.file, '{ 坏掉的 JSON')
  const fresh = runLkgProbe(dir)
  assert.strictEqual(fresh.source, 'corrupt')
  assert.strictEqual(fresh.lastGoodUsed, false, '没有 lastgood.json 时不得把 applied.json 当 LKG')
  assert.strictEqual(fresh.filter.pingbibiaoti, DEFAULTS.pingbibiaoti, 'applied 里的规则不得被代入降级轮')
  assert.strictEqual(fresh.revision, 0, '没有 LKG 时 revision 必须是 0')
})

test('F4-1 LKG 被改写/损坏（hash 不符、未知字段、非普通文件）一律当没有 LKG', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  writeJson(paths.file, { schema: 1, revision: 4, filter: { pingbibiaoti: '好规则' } })
  assert.strictEqual(loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).source, 'override')
  const original = readJson(paths.lastgood)
  writeRaw(paths.file, '{ 坏掉的 JSON')

  const cases = [
    ['hash 不符（内容被改过）', { ...original, hash: 'deadbeef' }],
    ['override 含未知字段', { ...original, override: { ...original.override, evil: 'x' } }],
    ['override 值非字符串', { ...original, override: { pingbibiaoti: 42 } }],
    ['schema 不符', { ...original, schema: 2 }],
    ['revision 非法', { ...original, revision: -1 }],
    ['不是对象', [1, 2]]
  ]
  for (const [label, payload] of cases) {
    writeJson(paths.lastgood, payload)
    const fresh = runLkgProbe(dir)
    assert.strictEqual(fresh.lastGoodUsed, false, `${label}：不合格的 LKG 必须被拒绝（不得部分采用）`)
    assert.strictEqual(fresh.filter.pingbibiaoti, DEFAULTS.pingbibiaoti, `${label}：必须回代码默认`)
  }
})

test('F4-1 LKG 是 FIFO 时降级轮不得挂死（读取同样 O_NONBLOCK）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO LKG 探针：${FIFO_SKIP}`)
    return
  }
  resetStoreStateForTests()
  const dir = makeDir()
  writeRaw(filterRulesPaths(dir).file, '{ 坏掉的 JSON')
  require('node:child_process').execFileSync(MKFIFO, [filterRulesPaths(dir).lastgood])
  const r = runProbeUnderTimeout(`
const { loadFilterRules } = require('./xbk_filter_store')
const t0 = Date.now()
const r = loadFilterRules({ cacheDir: process.env.XBK_FIFO_DIR, defaults: {}, keyword: {} })
process.stdout.write(JSON.stringify({ source: r.source, lastGoodUsed: r.lastGoodUsed, ms: Date.now() - t0 }))
`, dir)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `FIFO LKG 读取必须 10 秒内返回（实耗 ${r.ms}ms）`)
  assert.strictEqual(r.source, 'corrupt')
  assert.strictEqual(r.lastGoodUsed, false, 'FIFO 不是普通文件，必须当「没有 LKG」')
})

test('F4-1 resetStoreStateForTests 同步清掉持久 LKG（测试隔离前提）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  writeJson(paths.file, { schema: 1, revision: 1, filter: { pingbibiaoti: 'x' } })
  assert.strictEqual(loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).source, 'override')
  assert.strictEqual(fs.existsSync(paths.lastgood), true)
  resetStoreStateForTests()
  assert.strictEqual(fs.existsSync(paths.lastgood), false, '清空 LKG 必须同时删除落盘文件，否则「全新进程」用例会互相污染')
})

// ===== F4-1 返工 R3：LKG 包装层的读写口径必须一致（写成功 ≠ 读得回）=====
// LKG 是覆盖文件的**再包装**：比覆盖文件多出 `"hash":"<64 位十六进制>",`（74 字节）与
// `"override"`/`"filter"` 的键名差（+2），实测 +76 字节。旧实现读写共用 256 KiB ⇒ 覆盖文件落在
// (256 KiB-76, 256 KiB] 这段（保存闸门允许 ≤ MAX-32，手改可到 MAX）时，写出的 LKG 必然 > 读上限，
// readLastGood 判 tooLarge 返回 null，新进程照样回代码默认，而 writeLastGoodFile 还返回 true。
// 把 11 个字段堆到接近上限（每字段按**读**上限填：主字段 mainChars、其余 max(16,000, 写预算)，
// 中文 3 字节/字；pingbitime 是数字型字段）。这些体积只能手改产生——写侧单字段预算更小。
function nearLimitFilter (targetBytes) {
  const filter = {}
  for (const field of FILTER_RULE_FIELDS) filter[field] = field === 'pingbitime' ? '7' : '中'.repeat(readCharsOf(field))
  const sizeOf = () => Buffer.byteLength(JSON.stringify({ schema: FILTER_RULES_SCHEMA, revision: 1, filter }), 'utf8')
  let size = sizeOf()
  for (let i = FILTER_RULE_FIELDS.length - 2; i >= 0 && size > targetBytes; i--) {
    const field = FILTER_RULE_FIELDS[i]
    const chars = filter[field].length
    const cut = Math.min(chars - 1, Math.ceil((size - targetBytes) / 3))
    filter[field] = '中'.repeat(chars - cut)
    size = sizeOf()
  }
  return { filter, size }
}

test('F4-1 R3 覆盖文件贴读上限时持久 LKG 仍必须被**新进程**读回（包装 +76 不得越过读上限）', () => {
  resetStoreStateForTests()
  // 两档：①控制台保存闸门允许的最大形状（≤ MAX-32）②手改能到的 MAX。旧实现在两档都写不出可读的 LKG。
  for (const target of [RULES_READ_MAX_BYTES - 44, RULES_READ_MAX_BYTES]) {
    const { filter, size } = nearLimitFilter(target)
    assert.ok(size > RULES_READ_MAX_BYTES - 76 && size <= RULES_READ_MAX_BYTES,
      `夹具必须落在缺陷窗口 (${RULES_READ_MAX_BYTES - 76}, ${RULES_READ_MAX_BYTES}]：实得 ${size}`)
    // 该体积只能手改/旧版本产生：写侧单字段预算更小（小字段 1000 / plus 2048，主字段 mainChars），
    // 故这里**不**断言「能过保存闸门」；保存侧贴边形状由上面 C9-012 的「全字段按写预算写满」用例钉住。
    assert.ok(size > SAVE_ACCEPT_MAX_BYTES,
      `夹具必须落在写入接受阈值之上（只能手改产生）：${size} vs ${SAVE_ACCEPT_MAX_BYTES}`)
    const dir = makeDir()
    const paths = filterRulesPaths(dir)
    writeJson(paths.file, { schema: 1, revision: 1, filter })
    const loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
    assert.strictEqual(loaded.source, 'override', `${size} 字节的覆盖文件必须被正常加载`)
    const lkgBytes = fs.statSync(paths.lastgood).size
    assert.ok(lkgBytes > RULES_READ_MAX_BYTES,
      `夹具必须让 LKG 越过覆盖文件读上限（LKG ${lkgBytes} 字节，包装 +${lkgBytes - size}）`)

    writeRaw(paths.file, '{ 坏掉的 JSON')
    const fresh = runLkgProbe(dir)
    assert.strictEqual(fresh.source, 'corrupt')
    assert.strictEqual(fresh.lastGoodUsed, true,
      `${size} 字节覆盖文件的 LKG（${lkgBytes} 字节）必须能被新进程读回——旧实现按 ${RULES_READ_MAX_BYTES} 读判 tooLarge，静默回代码默认`)
    assert.ok(lkgBytes <= LASTGOOD_MAX_BYTES, `写出的 LKG 必须落在自己的读上限内：${lkgBytes} > ${LASTGOOD_MAX_BYTES}`)
    assert.strictEqual(fresh.revision, 1, 'revision 必须沿用上次合法值')
    for (const field of FILTER_RULE_FIELDS) {
      assert.strictEqual(fresh.filter[field], filter[field], `LKG 恢复的字段 ${field} 必须与上次合法 override 逐字相等`)
    }
  }
})

test('F4-1 R3 写侧同口径：序列化后超过 LKG 读上限 ⇒ 不落盘 + 告警（不得返回 true 骗调用方）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const huge = {}
  for (const field of FILTER_RULE_FIELDS) huge[field] = field === 'pingbitime' ? '7' : '中'.repeat(readCharsOf(field))
  const bytes = Buffer.byteLength(JSON.stringify({ schema: FILTER_RULES_SCHEMA, revision: 0, filter: huge }), 'utf8')
  assert.ok(bytes > LASTGOOD_MAX_BYTES, `前置：夹具必须超过 LKG 读上限（${bytes} vs ${LASTGOOD_MAX_BYTES}）`)
  const warned = []
  const origWarn = console.warn
  console.warn = (...args) => { warned.push(args.join(' ')) }
  let ok
  try {
    ok = writeLastGoodFile(paths.lastgood, huge, 3)
  } finally {
    console.warn = origWarn
  }
  assert.strictEqual(ok, false, '写不进去必须返回 false（否则调用方以为降级兜底已就位）')
  assert.strictEqual(fs.existsSync(paths.lastgood), false, '超过读上限的 LKG 不得落盘（落盘即「写成功但读不回」）')
  assert.match(warned.join('\n'), /超过 LKG 读上限/, `写侧必须留一条告警，实际：${JSON.stringify(warned)}`)
})

test('F4-1 R3 读侧仍是有界读：LKG 超过 LASTGOOD_MAX_BYTES ⇒ 当「没有 LKG」（不部分采用）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  // 合法 JSON、形状也合法，只是体积超过 LKG 读上限（模拟包装膨胀或被外部塞了大文件）
  const override = {}
  for (const field of FILTER_RULE_FIELDS) override[field] = field === 'pingbitime' ? '7' : '中'.repeat(readCharsOf(field))
  writeRaw(paths.lastgood, JSON.stringify({ schema: FILTER_RULES_SCHEMA, revision: 1, hash: 'x', override }))
  assert.ok(fs.statSync(paths.lastgood).size > LASTGOOD_MAX_BYTES)
  assert.strictEqual(readLastGood(paths.lastgood), null, '超过上限的 LKG 必须当没有（有界读，不得无界整读）')
})

// ===== F4-2：FIFO/非普通文件不得挂死（读取必须 O_NONBLOCK + 普通文件校验）=====
test('F4-2 参数层：覆盖文件与生效快照的读取必须传 openNonBlocking（裸 O_RDONLY 会挂死）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const storageMod = require('./xbk_storage')
  const realRead = storageMod.readSafeTextResult
  const calls = []
  try {
    storageMod.readSafeTextResult = (p, maxBytes, options) => {
      calls.push({ p: String(p), options })
      return { status: 'missing', text: null, error: null }
    }
    loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
    readAppliedSnapshot(dir)
  } finally {
    storageMod.readSafeTextResult = realRead
  }
  const rulesRead = calls.filter(c => c.p === filterRulesPaths(dir).file)
  const appliedRead = calls.filter(c => c.p === filterRulesPaths(dir).applied)
  assert.strictEqual(rulesRead.length, 1, `覆盖文件读入口必须被走到 1 次：${JSON.stringify(calls.map(c => c.p))}`)
  assert.strictEqual(appliedRead.length, 1, `生效快照读入口必须被走到 1 次：${JSON.stringify(calls.map(c => c.p))}`)
  for (const c of [rulesRead[0], appliedRead[0]]) {
    assert.strictEqual(c.options && c.options.openNonBlocking, true,
      `readSafeTextResult 必须传 openNonBlocking:true（FIFO 上裸 O_RDONLY 永久阻塞）${c.p}: ${JSON.stringify(c.options)}`)
  }
})

test('F4-2 FIFO 覆盖文件：新进程 10 秒内降级为 corrupt（timeout 15 实测 exit≠124）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO 覆盖文件探针：${FIFO_SKIP}`)
    return
  }
  resetStoreStateForTests()
  const { dir } = makeFifoDir('filter-rules.json')
  const r = runProbeUnderTimeout(`
const { loadFilterRules } = require('./xbk_filter_store')
const t0 = Date.now()
const r = loadFilterRules({ cacheDir: process.env.XBK_FIFO_DIR, defaults: {}, keyword: {} })
process.stdout.write(JSON.stringify({ source: r.source, degraded: r.degraded, lastGoodUsed: r.lastGoodUsed, message: r.error && r.error.message, ms: Date.now() - t0 }))
`, dir)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `FIFO 覆盖文件读取必须 10 秒内返回（实耗 ${r.ms}ms）`)
  assert.strictEqual(r.source, 'corrupt', `FIFO 必须按不可用降级（实际 source=${r.source}）：GIF/管道不得当规则文件读`)
  assert.strictEqual(r.degraded, true, '降级必须置 degraded=true（运行侧据此不清 _f、不推进 hash）')
  assert.strictEqual(r.lastGoodUsed, false, '新进程没有 LKG 时必须回代码默认（本案无历史合法文件）')
  assert.match(String(r.message), /unsafe/, `降级原因必须点名 unsafe（普通文件校验），实际：${r.message}`)
})

test('F4-2 FIFO 生效快照：readAppliedSnapshot 10 秒内返回 ioError（不挂死控制台读面）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO 生效快照探针：${FIFO_SKIP}`)
    return
  }
  const { dir } = makeFifoDir('filter-rules.applied.json')
  const r = runProbeUnderTimeout(`
const { readAppliedSnapshot } = require('./xbk_filter_store')
const t0 = Date.now()
const read = readAppliedSnapshot(process.env.XBK_FIFO_DIR)
process.stdout.write(JSON.stringify({ status: read.status, code: read.error && read.error.code, ms: Date.now() - t0 }))
`, dir)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `FIFO 生效快照读取必须 10 秒内返回（实耗 ${r.ms}ms）`)
  assert.strictEqual(r.status, 'ioError', `FIFO 生效快照必须如实判不可读（实际 ${r.status}）`)
  assert.strictEqual(r.code, 'unsafe', `错误码必须点名 unsafe，实际 ${r.code}`)
})

test('F4-2 FIFO 周标记 <log>.week：readMarker 10 秒内返回空串（run.log 写入路径不得挂死）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO 周标记探针：${FIFO_SKIP}`)
    return
  }
  const { dir } = makeFifoDir('run.log.week')
  const r = runProbeUnderTimeout(`
const path = require('node:path')
const { readMarker } = require('./scripts/log-archive')
const t0 = Date.now()
const marker = readMarker(path.join(process.env.XBK_FIFO_DIR, 'run.log'))
process.stdout.write(JSON.stringify({ marker, ms: Date.now() - t0 }))
`, dir)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `FIFO 周标记读取必须 10 秒内返回（实耗 ${r.ms}ms）`)
  assert.strictEqual(r.marker, '', 'FIFO 周标记必须按「无标记」处理（不得把它当周键）')
})

// R1-1：读侧改 O_NONBLOCK 只覆盖了 readMarker；同一分支紧接着的**写**标记才是真正的挂死点
// （裸 fs.writeFileSync 在无写者 FIFO 上同步 open(O_WRONLY) 永久阻塞）。旧用例只调 readMarker，
// 完全没走到写分支，所以这条缺陷没有任何覆盖。
test('F4-2 FIFO 周标记写入：run.log.week 注入 FIFO 后 _writeRunLog 不挂死（写侧，R1-1）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO 周标记写入探针：${FIFO_SKIP}`)
    return
  }
  const { dir } = makeFifoDir('run.log.week')
  const r = runProbeUnderTimeout(`
const fs = require('node:fs')
const path = require('node:path')
const { App } = require('./xbk_function_v3')
const dir = process.env.XBK_FIFO_DIR
App._cacheDir = () => dir
let warned = ''
const origWarn = console.warn
console.warn = (...args) => { warned += args.join(' ') + '\\n' }
const t0 = Date.now()
App._writeRunLog('2026-11-10 12:00:00 probe line\\n')
const ms = Date.now() - t0
console.warn = origWarn
const markerPath = path.join(dir, 'run.log.week')
let markerType = 'missing'
try { const st = fs.lstatSync(markerPath); markerType = st.isFIFO() ? 'fifo' : (st.isFile() ? 'file' : 'other') } catch (e) {}
const logPath = path.join(dir, 'run.log')
// 把 run.log 解析成「逐行记录」再报出去：父进程断言整行内容，而不是在整段文本里找一个子串。
const logLines = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\\n').filter(Boolean) : []
process.stdout.write(JSON.stringify({ ms, markerType, logLines, warnedHasMarker: /日志周标记/.test(warned) }))
`, dir)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `FIFO 周标记写入必须 10 秒内返回（实耗 ${r.ms}ms）：裸 writeFileSync 会永久阻塞整轮`)
  assert.strictEqual(r.markerType, 'fifo', `周标记必须仍是那个 FIFO（不得被写穿/改名/替换），实际 ${r.markerType}`)
  assert.deepStrictEqual(r.logLines, ['2026-11-10 12:00:00 probe line'],
    'run.log 本体必须照常写入（标记写不了不影响留痕）：探针写的那一行必须逐字落进日志')
  assert.strictEqual(r.warnedHasMarker, true, '拒绝写非普通文件周标记必须留一条 console.warn（故障可见，不静默）')
})

test('F4-2 普通周标记仍照常写入：无标记时第一轮写当前周键（R1-1 回归，不得为修 FIFO 拒写正常文件）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过普通周标记探针：${FIFO_SKIP}`)
    return
  }
  const dir = makeDir()
  const r = runProbeUnderTimeout(`
const fs = require('node:fs')
const path = require('node:path')
const { App } = require('./xbk_function_v3')
const { readMarker } = require('./scripts/log-archive')
const dir = process.env.XBK_FIFO_DIR
App._cacheDir = () => dir
App._writeRunLog('2026-11-10 12:00:00 probe line\\n')
const markerPath = path.join(dir, 'run.log.week')
const mode = fs.existsSync(markerPath) ? (fs.statSync(markerPath).mode & 0o777) : -1
process.stdout.write(JSON.stringify({ marker: readMarker(path.join(dir, 'run.log')), mode }))
`, dir)
  const { weekRange } = require('./scripts/log-archive')
  assert.strictEqual(r.marker, weekRange(Date.now()).key, `无标记的首次写入必须落当前周键（实际 ${r.marker}）`)
  assert.strictEqual(r.mode, 0o600, `周标记必须是 0600（与其它状态文件同口径），实际 ${r.mode.toString(8)}`)
})

// R1-2：readStatus 里的 report.state / channel-health.state 此前调 readText 时没传 options，
// 走的是裸 O_RDONLY——FIFO 上没有写者就永久阻塞。控制台 GET /、GET /api/status 与青龙 --status
// 全走这条路径，一处漏传就是「整个单线程 http server 被钉死」。
test('F4-2 FIFO 状态文件：report.state / channel-health.state 注入 FIFO 后 readStatus 10 秒内返回 unsafe（R1-2）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO 状态文件探针：${FIFO_SKIP}`)
    return
  }
  for (const [name, key] of [['report.state', 'report'], ['channel-health.state', 'channels']]) {
    const { dir } = makeFifoDir(name)
    const r = runProbeUnderTimeout(`
const { readStatus } = require('./scripts/status')
const t0 = Date.now()
const out = readStatus(process.env.XBK_FIFO_DIR)
process.stdout.write(JSON.stringify({ report: out.report.status, channels: out.channels.status, run: out.run.status, ms: Date.now() - t0 }))
`, dir)
    assert.ok(r.ms < FIFO_RETURN_MAX_MS, `${name} 的 readStatus 必须 10 秒内返回（实耗 ${r.ms}ms）：裸 O_RDONLY 会阻塞等写者`)
    assert.strictEqual(r[key], 'unsafe', `${name} 必须按非普通文件判 unsafe（实际 ${r[key]}）——不得挂死也不得当空文件读`)
    assert.strictEqual(r.run, 'missing', '其余部件不受影响（同一目录下没有 run.log）')
  }
})

test('F4-2 FIFO 状态文件 + 控制台读面：GET /api/status 与 GET / 都不得挂死（R1-2）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO 控制台读面探针：${FIFO_SKIP}`)
    return
  }
  const { dir } = makeFifoDir('report.state')
  const r = runProbeUnderTimeout(`
const http = require('node:http')
const { createConsole } = require('./scripts/console')
const token = 'probe-token-0123456789'
const { server } = createConsole({ token, stateDir: process.env.XBK_FIFO_DIR, log: () => {} })
const get = (port, p) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, headers: { Authorization: 'Bearer ' + token } }, (res) => {
    let body = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { body += chunk })
    res.on('end', () => resolve({ status: res.statusCode, bytes: body.length }))
  })
  req.on('error', reject)
})
server.listen(0, '127.0.0.1', async () => {
  try {
    const port = server.address().port
    const t0 = Date.now()
    const api = await get(port, '/api/status')
    const page = await get(port, '/')
    process.stdout.write(JSON.stringify({ api, page, ms: Date.now() - t0 }))
  } finally {
    server.close(() => process.exit(0))
  }
})
`, dir)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `控制台读面必须 10 秒内响应（实耗 ${r.ms}ms）：单线程 server 一挂就是整只控制台不可用`)
  assert.strictEqual(r.api.status, 200, `GET /api/status 必须正常返回（实际 ${r.api.status}）：读不到不等于挂死`)
  assert.strictEqual(r.page.status, 200, `GET / 必须正常返回（实际 ${r.page.status}）`)
})

test('F4-2 FIFO 状态文件 + --status：青龙 --status 10 秒内正常退出并如实报 unsafe（R1-2）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO --status 探针：${FIFO_SKIP}`)
    return
  }
  const { dir } = makeFifoDir('channel-health.state')
  const r = runProbeUnderTimeout(`
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const t0 = Date.now()
const probe = spawnSync(process.execPath, [path.resolve('qinglong/xbk_push.js'), '--status'], {
  encoding: 'utf8', env: { ...process.env, XBK_CACHE_DIR: process.env.XBK_FIFO_DIR }, timeout: ${FIFO_RETURN_MAX_MS}
})
process.stdout.write(JSON.stringify({ code: probe.status, signal: probe.signal, ms: Date.now() - t0, out: String(probe.stdout || '') + String(probe.stderr || '') }))
`, dir)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `--status 必须 10 秒内结束（实耗 ${r.ms}ms）`)
  assert.strictEqual(r.signal, null, `--status 不得被超时强杀（signal=${r.signal}）`)
  assert.strictEqual(r.code, 0, `--status 必须正常退出（实际 code=${r.code}）：状态不可读是展示内容，不是命令失败`)
  assert.match(r.out, /通道健康：不可读（unsafe）/, `--status 必须如实点名 unsafe，实际输出：${String(r.out).slice(-300)}`)
})

// R1-3：commitFilterOverride 备份「当前一代」时读的正是 filter-rules.json（spec 点名必须非阻塞的文件）。
// 进入条件是 loaded.source==='override'|'corrupt'，而 FIFO 恰好被判 corrupt ⇒ 保存/回滚/导入三条
// 写入口会一起在裸 O_RDONLY 上永久阻塞，单线程 http server 整只挂死且没有任何日志。
test('F4-2 FIFO 覆盖文件 + 写入口：保存 / 回滚 / 备份导入三条入口都不得挂死（R1-3）', () => {
  if (FIFO_SKIP) {
    console.log(`  ⏭️ 跳过 FIFO 写入口探针：${FIFO_SKIP}`)
    return
  }
  const { dir } = makeFifoDir('filter-rules.json')
  const r = runProbeUnderTimeout(`
const http = require('node:http')
const { createConsole } = require('./scripts/console')
const token = 'probe-token-0123456789'
const { server } = createConsole({ token, stateDir: process.env.XBK_FIFO_DIR, log: () => {} })
const request = (port, method, p, body) => new Promise((resolve, reject) => {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload)
  } }, (res) => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => resolve({ status: res.statusCode, error: JSON.parse(text).error }))
  })
  req.on('error', reject)
  req.end(payload)
})
server.listen(0, '127.0.0.1', async () => {
  try {
    const port = server.address().port
    const started = Date.now()
    const save = await request(port, 'POST', '/api/config/filter', { filter: {}, baseRevision: 0, confirmReplaceCorrupt: true })
    const saveMs = Date.now() - started
    const restore = await request(port, 'POST', '/api/config/filter/restore', { confirm: true, to: 'default', baseRevision: 0 })
    const imported = await request(port, 'POST', '/api/backup/import', { kind: 'xbk-console-backup', schema: 1, data: { filter: { text: JSON.stringify({ schema: 1, revision: 1, filter: { pingbibiaoti: 'x' } }) } } })
    process.stdout.write(JSON.stringify({ save, saveMs, restore, imported, ms: Date.now() - started }))
  } finally {
    server.close(() => process.exit(0))
  }
})
`, dir)
  assert.ok(r.saveMs < FIFO_RETURN_MAX_MS, `POST 保存必须 10 秒内响应（实耗 ${r.saveMs}ms）：FIFO 上裸 O_RDONLY 会永久阻塞整只控制台`)
  assert.strictEqual(r.save.status, 500, `FIFO 覆盖文件写入必须如实失败（实际 ${r.save.status}）`)
  assert.strictEqual(r.save.error, 'write_failed', `保存失败码必须是 write_failed（实际 ${r.save.error}）`)
  assert.strictEqual(r.restore.status, 500, `回滚同样不得挂死，且必须如实失败（实际 ${r.restore.status}）`)
  assert.strictEqual(r.restore.error, 'write_failed', `回滚失败码必须是 write_failed（实际 ${r.restore.error}）`)
  assert.ok(r.imported.status >= 400, `备份导入不得报成功（实际 ${r.imported.status}）：filter-rules.json 写不进去`)
  assert.ok(r.ms < FIFO_RETURN_MAX_MS, `三条入口合计必须 10 秒内结束（实耗 ${r.ms}ms）`)
})

test('R1-3 静态接线：备份当前一代的读必须显式 openNonBlocking（回退成裸读即红）', () => {
  if (skipIfInstrumented('R1-3 备份当前一代 openNonBlocking（源码结构断言）')) return
  // 结构断言：定位「读当前覆盖文件原文」的那次调用（readSafeTextResult(paths.file, FilterStore.FILTER_LIMITS.readMaxBytes, …)），
  // 再断言它的第三实参里 openNonBlocking === true——比在源码行上正则更准（换行/缩进/其它 readSafeTextResult 都不影响）。
  // F3：读面必须用**读硬顶** readMaxBytes，不得再用请求体预算 FILTER_BODY_MAX_BYTES（两旋钮分道后
  // 那会让控制台读得到的文件、运行侧读不回）。
  const model = loadModel('scripts/console.js')
  const reads = []
  const readCaps = []
  walkAst(model.ast, (node) => {
    if (node.type !== 'CallExpression' || node.arguments.length < 3) return
    if (memberPathOf(node.callee) !== 'readSafeTextResult') return
    if (memberPathOf(node.arguments[0]) !== 'paths.file') return
    readCaps.push(memberPathOf(node.arguments[1]))
    if (memberPathOf(node.arguments[1]) !== 'FilterStore.FILTER_LIMITS.readMaxBytes') return
    reads.push(node)
  })
  assert.ok(reads.length > 0, 'console.js 必须仍有一处读取当前覆盖文件原文（审计失败回滚用）且按 readMaxBytes 读')
  assert.ok(readCaps.every(cap => cap !== 'FILTER_BODY_MAX_BYTES'),
    `控制台读覆盖文件不得再用请求体预算（F3 两旋钮分道）：${JSON.stringify(readCaps)}`)
  for (const read of reads) {
    const options = read.arguments[2]
    const flag = options && options.type === 'ObjectExpression'
      ? options.properties.find((prop) => prop.type === 'Property' && keyName(prop.key) === 'openNonBlocking')
      : null
    assert.ok(flag && flag.value.type === 'Literal' && flag.value.value === true,
      '备份当前一代的读必须带 openNonBlocking:true（FIFO 会永久阻塞）')
  }
})

// R1-5：持久 LKG 写入挂在 loadFilterRules 的成功路径上，而控制台 GET /api/config/filter（4830）与
// GET /api/config/filter/draft（4221）都调它 ⇒ 纯读请求会新建/重写 filter-rules.lastgood.json，
// 违反 SYSTEM_CONTRACT:56「控制台读取面零写盘」（:27 明确该 GET 属读面）。inode 变化是最硬的证据：
// writeAtomic 走 tmp+rename，每写一次 inode 必换（同一 mtime 毫秒内也能区分）。
test('I2/R1-5 控制台读面零写盘：persistLastGood:false 的纯读不新建/不改写 LKG（运行侧仍写）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  writeJson(paths.file, { schema: 1, revision: 3, filter: { pingbibiaoti: '读面规则' } })
  const listing = () => fs.readdirSync(dir).sort(byCodeUnit)

  const first = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, persistLastGood: false })
  assert.strictEqual(first.source, 'override', '前置：覆盖文件必须被正常加载')
  assert.deepStrictEqual(listing(), ['filter-rules.json'],
    `纯读不得新建 filter-rules.lastgood.json（实际目录：${JSON.stringify(listing())}）`)
  const rulesBefore = fs.statSync(paths.file)
  const second = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, persistLastGood: false })
  assert.strictEqual(second.source, 'override')
  assert.strictEqual(fs.statSync(paths.file).ino, rulesBefore.ino, '纯读不得重写覆盖文件本身')
  assert.deepStrictEqual(listing(), ['filter-rules.json'], '第二次纯读同样不得落盘')

  // 运行侧（缺省 persistLastGood=true）必须照旧写：否则新进程降级时没有 LKG 可用（F4-1 回归）
  const runSide = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(runSide.source, 'override')
  assert.strictEqual(fs.existsSync(paths.lastgood), true, '运行侧成功加载 override 必须落盘持久 LKG')
  const lkgBefore = fs.statSync(paths.lastgood)
  const readOnlyAgain = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, persistLastGood: false })
  assert.strictEqual(readOnlyAgain.source, 'override')
  const lkgAfter = fs.statSync(paths.lastgood)
  assert.strictEqual(lkgAfter.ino, lkgBefore.ino, '纯读不得改写已有 LKG（inode 换了就说明又写了一次）')
  assert.strictEqual(lkgAfter.mtimeMs, lkgBefore.mtimeMs, '纯读不得改写已有 LKG（mtime 必须原样）')
})

test('I2/R1-5 读面不代删 LKG：覆盖文件缺失时纯读不删 LKG，运行侧默认口径仍删（删文件=恢复默认）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  writeJson(paths.file, { schema: 1, revision: 5, filter: { pingbibiaoti: '旧规则' } })
  assert.strictEqual(loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} }).source, 'override')
  assert.strictEqual(fs.existsSync(paths.lastgood), true, '前置：运行侧已写 LKG')

  fs.rmSync(paths.file)
  const readOnly = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {}, persistLastGood: false })
  assert.strictEqual(readOnly.source, 'default', '覆盖文件缺失 = 代码默认')
  assert.strictEqual(fs.existsSync(paths.lastgood), true,
    '控制台读面不得代为删除 LKG（删除也是写盘；「删文件=恢复默认」由运行侧负责）')

  const runSide = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  assert.strictEqual(runSide.source, 'default')
  assert.strictEqual(fs.existsSync(paths.lastgood), false, '运行侧加载到 missing 必须同步删除 LKG')
})

test('I2/R1-5 真实控制台 GET /api/config/filter：两次纯读后目录 inode/mtime 全不变、无 lastgood（读面零写盘）', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  writeJson(filterRulesPaths(dir).file, { schema: 1, revision: 3, filter: { pingbibiaoti: '读面规则' } })
  const r = runProbeUnderTimeout(`
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { createConsole } = require('./scripts/console')
const dir = process.env.XBK_FIFO_DIR
const token = 'probe-token-0123456789'
const snap = () => fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((name) => {
  const st = fs.lstatSync(path.join(dir, name))
  return name + ':' + st.ino + ':' + st.mtimeMs
})
const { server } = createConsole({ token, stateDir: dir, log: () => {} })
const get = (port, p) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, headers: { Authorization: 'Bearer ' + token } }, (res) => {
    let body = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { body += chunk })
    res.on('end', () => resolve({ status: res.statusCode, body }))
  })
  req.on('error', reject)
})
server.listen(0, '127.0.0.1', async () => {
  try {
    const port = server.address().port
    const before = snap()
    const first = await get(port, '/api/config/filter')
    const mid = snap()
    const second = await get(port, '/api/config/filter?nonce=2')
    const after = snap()
    process.stdout.write(JSON.stringify({
      statuses: [first.status, second.status],
      lastGoodUsed: [JSON.parse(first.body).lastGoodUsed, JSON.parse(second.body).lastGoodUsed],
      before, mid, after
    }))
  } finally {
    server.close(() => process.exit(0))
  }
})
`, dir)
  assert.deepStrictEqual(r.statuses, [200, 200], `两次 GET 都必须成功（实际 ${JSON.stringify(r.statuses)}）`)
  assert.deepStrictEqual(r.lastGoodUsed, [false, false], '正常加载轮 lastGoodUsed 必须为 false（运行侧快照缺省）')
  assert.deepStrictEqual(r.mid, r.before, `第一次纯读不得写盘（前：${JSON.stringify(r.before)} 后：${JSON.stringify(r.mid)}）`)
  assert.deepStrictEqual(r.after, r.mid, `第二次纯读不得写盘（前：${JSON.stringify(r.mid)} 后：${JSON.stringify(r.after)}）`)
  assert.ok(!r.after.some(entry => entry.startsWith('filter-rules.lastgood.json:')),
    `控制台读面不得生成 filter-rules.lastgood.json（实际目录：${JSON.stringify(r.after)}）`)
})

// R1-4：README 是**唯一**面向部署者的降级口径说明，没有内容门禁（check-doc-lines 只管行长），
// 漂移只能靠评审。本题材料里 README 仍写「优先沿用进程内上一次合法规则」——新进程里根本不存在，
// 正是 F4-1 修掉的缺陷本体。这里把口径钉住：回退成旧措辞即红。
// 两层断言各自守一件事：
//   ① 旧措辞的否定判定是**全文**口径——整份 README 的每一条非空行（标题 / 条目 / 普通段落）都不得再出现，
//      写进 applied 快照条目或别的小节同样变红（r1 曾把它收窄成只查 LKG 那一条 bullet，属放宽，已回退）；
//   ② 字段契约按「小节 → 条目」两级结构定位到具体条目（LKG 条目、applied 条目），重排/折行不影响。
const readmeBullets = (text) => {
  const items = []
  let section = ''
  let current = null
  for (const raw of text.split(/\r?\n/)) {
    const heading = /^(#{2,4})\s+(.*)$/.exec(raw)
    if (heading) {
      section = heading[2].trim()
      current = null
      continue
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(raw)
    if (bullet) {
      current = { section, text: bullet[1].trim() }
      items.push(current)
      continue
    }
    if (!raw.trim()) {
      current = null
      continue
    }
    // 条目会折行：续行并回同一条，避免「一句话被换行切开」影响判定
    if (current) current.text += ' ' + raw.trim()
  }
  return items
}
// 全文口径的「非空行清单」：标题 / 条目 / 普通段落都在内，空行丢弃（空行不可能包含要查的短语）。
// 否定判定要覆盖整份文档而不是某一条 bullet；按行解析后逐行判定，覆盖范围与 `!readme.includes(…)`
// 相同（短语被折行切断时两者同样失效，这是该负向契约的既有边界）。
const readmeLines = (text) => {
  const lines = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line) lines.push(line)
  }
  return lines
}
test('R1-4 文档同步：README 必须写持久 LKG（不得再写「进程内上一次合法规则」）', () => {
  const readme = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8')
  const lines = readmeLines(readme)
  const offending = lines.filter((line) => line.includes('优先沿用进程内上一次合法规则'))
  assert.deepStrictEqual(offending, [],
    `README 全文（${lines.length} 个非空行）不得再写「进程内 LKG」：控制台 auto-run 每轮都是新进程，进程内 Map 等于不存在（F4-1）`)
  const items = readmeBullets(readme)
  const lkg = items.find(item => item.text.includes('filter-rules.lastgood.json'))
  assert.ok(lkg, 'README 必须点名持久 LKG 文件 <缓存目录>/filter-rules.lastgood.json')
  assert.match(lkg.text, /删掉正式覆盖文件时 LKG 一并删除|删除正式覆盖文件时同步删除 LKG/,
    'README 必须写清「删覆盖文件 ⇒ LKG 作废」（否则「删文件=恢复默认」会被降级轮复活旧规则破坏）')
  const applied = items.find(item => item.text.includes('filter-rules.applied.json') && item.text.includes('快照'))
  assert.ok(applied, 'README 必须仍描述 filter-rules.applied.json 生效快照')
  assert.ok(applied.text.includes('lastGoodUsed'),
    `applied 快照的字段清单必须含 lastGoodUsed（控制台「沿用上次合法规则」唯一口径）：${applied.text.slice(0, 200)}`)
})

// ===== F2：抬上限之前的五件前置条件（本文件覆盖 store 侧的四件：LKG 跳过写盘 / preview 预算 /
// ### 条目闸 / limits 报告；回滚路径在 test_console.js）=====

// F2-1：连续两轮同一份规则，第二轮不得重写 LKG。
// 判据用 inode + mtime（不是「文件还在」）：writeAtomic 是「临时文件 + rename」，一次真实的写盘
// 必然换 inode 并把 mtime 推到当前时刻。为了让「没写」可判，先把 mtime 钉到 60 秒前——旧实现每轮
// 无条件重写（81 KB × 17,280 轮/天 ≈ 1.4 GB/天），第二轮会把 mtime 推回「现在」。
test('F2-1 LKG 内容未变不重写（两轮 mtime/inode 不动）；改一行后必写；缺失/损坏/权限不符必写', () => {
  resetStoreStateForTests()
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const load = () => loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  writeJson(paths.file, { schema: 1, revision: 3, filter: { pingbibiaoti: '牙膏', pingbineirong: 'a|b' } })
  assert.strictEqual(load().source, 'override', '前置：覆盖文件必须正常加载')
  const past = new Date(Date.now() - 60 * 1000)
  fs.utimesSync(paths.lastgood, past, past)
  const before = readTextAndStat(paths.lastgood)

  assert.strictEqual(load().source, 'override', '第二轮必须是同一个合法覆盖文件')
  const after = readTextAndStat(paths.lastgood)
  assert.strictEqual(after.text, before.text, 'LKG 内容必须逐字不变')
  assert.strictEqual(after.stat.ino, before.stat.ino, '内容未变不得重写 LKG（原子写会换 inode）')
  assert.strictEqual(after.stat.mtimeMs, before.stat.mtimeMs,
    '内容未变时第二轮 mtime 必须不动（旧实现每轮重写 ⇒ mtime 会被推到现在）')
  assert.ok(after.stat.mtimeMs <= past.getTime() + 1000,
    `mtime 必须仍是钉住的旧值（实测 ${after.stat.mtimeMs} vs ${past.getTime()}）`)

  // 改一行规则（revision 不变、内容变了）⇒ hash 变化 ⇒ 必须重写。
  writeJson(paths.file, { schema: 1, revision: 3, filter: { pingbibiaoti: '牙膏\n车厘子', pingbineirong: 'a|b' } })
  assert.strictEqual(load().source, 'override')
  const changed = readTextAndStat(paths.lastgood)
  assert.notStrictEqual(changed.stat.ino, before.stat.ino, '规则内容变化必须重写 LKG')
  assert.ok(changed.stat.mtimeMs > before.stat.mtimeMs,
    `改一行后 mtime 必须前进（实测 ${changed.stat.mtimeMs} vs ${before.stat.mtimeMs}）`)
  assert.notStrictEqual(changed.text, after.text, '重写后的 LKG 必须反映新规则')

  // 文件不存在：必须写（新进程降级时唯一的兜底来源）。
  fs.rmSync(paths.lastgood)
  assert.strictEqual(load().source, 'override')
  assert.strictEqual(fs.existsSync(paths.lastgood), true, 'LKG 缺失时必须重建')

  // 文件损坏：必须写（自愈；不得把坏文件当成「已是最新」而跳过）。
  writeRaw(paths.lastgood, '{ 不是合法 LKG')
  assert.strictEqual(load().source, 'override')
  assert.match(readJson(paths.lastgood).hash, /^[0-9a-f]{64}$/, '损坏的 LKG 必须被重写成合法内容')

  // 权限不符：必须写（跳过写盘不得放弃「每轮修回 0600」——LKG 里有用户全部规则正文）。
  // 构造「不是 0600」的形态用只含 owner 位的字面量 0o700（属主 rwx、group/other 位全清）：
  // 既不对 group/other 开放任何位（Sonar S2612 对 chmod 的宽松模式报漏洞），也不在 chmod 前
  // 再取一次 stat（那是 CodeQL js/file-system-race 的 check→use 形状）。不能用「0600 + group/other
  // 只读」的位组合代替：常量折叠后就是 0644，S2612 照样判不安全。
  // 为什么不是 0600：isOwnerOnlyFile() 精确比较 (mode & 0o777) === 0o600，写成 0600 就进不了
  // 「权限不符」分支，这条用例什么都没测。被钉住的语义不变：非 0600 必须自愈。
  const looseMode = 0o700
  assert.notStrictEqual(looseMode, 0o600, '前置：构造出的模式必须真的不是 0600（否则这条用例什么都没测）')
  fs.chmodSync(paths.lastgood, looseMode)
  assert.strictEqual(fs.statSync(paths.lastgood).mode & 0o777, looseMode,
    `前置：权限必须已被改成 0${looseMode.toString(8)}（否则下面的「自愈」断言恒真）`)
  assert.strictEqual(load().source, 'override')
  assert.strictEqual(fs.statSync(paths.lastgood).mode & 0o777, 0o600, 'LKG 权限不是 0600 时必须重写自愈')
})

// F2-3：### 每行编译成 2 个 RE2 对象（约 3.9 KB/个），4 MiB 全多行 ≈ 33 万对象 ≈ 1.29 GB 内存。
// 行夹具必须短：单字段字符上限**先于**行数闸生效，故 2000 行拆两个字段（各 1000，两个主字段的
// 写预算是 80,000 字符，放得下）——
// 这同时证明「全份 2000」与「单字段 1000」两道闸各管各的。
function multilineFixture (count, prefix) {
  const lines = []
  for (let i = 1; i <= count; i++) lines.push(`${prefix}###v${i}`)
  return lines.join('\n')
}

test('F2-3 ### 行数闸：全份 2000 行通过、2001 行拒绝（文案给实际行数与上限）；单字段 1001 行拒绝', () => {
  const twoFields = validateFilterRules({
    filter: { pingbibiaoti: multilineFixture(1000, 'a'), pingbineirong: multilineFixture(1000, 'b') }
  }, deps)
  assert.strictEqual(twoFields.ok, true, `2000 行必须通过：${JSON.stringify(twoFields.errors)}`)

  const over = validateFilterRules({
    filter: {
      pingbibiaoti: multilineFixture(1000, 'a'),
      pingbineirong: multilineFixture(1000, 'b'),
      pingbilouzhu: multilineFixture(1, 'c')
    }
  }, deps)
  assert.strictEqual(over.ok, false, '2001 行必须拒绝')
  const totalErr = over.errors.find((item) => item.code === 'too_many_lines')
  assert.ok(totalErr, `必须给出 too_many_lines：${JSON.stringify(over.errors)}`)
  assert.strictEqual(totalErr.field, 'filter', '全份超限挂在 filter 上')
  assert.match(totalErr.message, /2001/, `文案必须给出实际行数：${totalErr.message}`)
  assert.match(totalErr.message, /2000/, `文案必须给出上限：${totalErr.message}`)

  const oneField = validateFilterRules({ filter: { pingbibiaoti: multilineFixture(1001, 'a') } }, deps)
  assert.strictEqual(oneField.ok, false, '单字段 1001 行必须拒绝（全份只有 1001 行，撞的是单字段闸）')
  const fieldErr = oneField.errors.find((item) => item.code === 'too_many_lines')
  assert.ok(fieldErr, `必须给出 too_many_lines：${JSON.stringify(oneField.errors)}`)
  assert.strictEqual(fieldErr.field, 'pingbibiaoti')
  assert.match(fieldErr.message, /1001/)
  assert.match(fieldErr.message, /1000/)
})

test('F2-3 行数闸只管 ###：普通字段 2001 行仍按字符上限通过', () => {
  const plain = []
  for (let i = 1; i <= 2001; i++) plain.push(`k${i}`)
  const value = plain.join('\n')
  assert.ok(value.length < FILTER_LIMITS.fieldMaxLen.pingbineirong,
    `夹具必须在单字段字符上限内（${value.length}）`)
  const result = validateFilterRules({ filter: { pingbineirong: value } }, deps)
  assert.strictEqual(result.ok, true, `非 ### 字段不受行数闸影响：${JSON.stringify(result.errors)}`)
})

test('F2-3 未转义 | 闸：主字段 5000 个通过、5001 个拒绝；非主字段仍 1000 档；转义 \\| 不计入（含 \\\\| 的奇偶口径）', () => {
  // alts(n) 生成**恰好 n 个**未转义 | （n+1 个分支）
  const alts = (n) => Array.from({ length: n + 1 }, (_, i) => `x${i}`).join('|')
  const CAP = FILTER_MAX_ALTERNATIONS_PER_MAIN_FIELD
  assert.strictEqual(CAP, 5000, '主字段交替闸上限是 5,000（线上银行城市规则用掉 1,057 个）')
  assert.strictEqual(maxAlternationsOfField('pingbineirong'), CAP, '两个主字段同档')
  assert.strictEqual(maxAlternationsOfField('pingbitime'), FILTER_MAX_ALTERNATIONS_PER_FIELD, '非主字段维持 1,000 档')
  const ok = validateFilterRules({ filter: { pingbibiaoti: alts(CAP) } }, deps)
  assert.strictEqual(ok.ok, true, `${CAP} 个交替必须通过：${JSON.stringify(ok.errors)}`)
  const over = validateFilterRules({ filter: { pingbibiaoti: alts(CAP + 1) } }, deps)
  assert.strictEqual(over.ok, false, `${CAP + 1} 个交替必须拒绝`)
  const err = over.errors.find((item) => item.code === 'too_many_lines')
  assert.ok(err, `交替超限必须给 too_many_lines：${JSON.stringify(over.errors)}`)
  assert.strictEqual(err.field, 'pingbibiaoti')
  assert.match(err.message, new RegExp(String(CAP + 1)))
  assert.match(err.message, new RegExp(String(CAP)))
  // 线上真实形状：3,010 行 + 银行城市规则那行的 713 个 |（字段合计 1,057 个）必须存得进去。
  // 这是 1,000 档锁死控制台保存的回归用例——分母是「字段合计」，不是「单行」。
  const liveShape = `${alts(1057)}\n${Array.from({ length: 3009 }, (_, i) => `w${i}`).join('\n')}`
  const live = validateFilterRules({ filter: { pingbibiaoti: liveShape } }, deps)
  assert.strictEqual(live.ok, true, `线上形状（1,057 个交替 + 3,010 行）必须通过：${JSON.stringify(live.errors)}`)
  // 非主字段仍走 1,000 档（pingbitime 的单字段限额 2,048 字符，1,001 个 | 至少 2,005 字符，闸门可达）
  const smallField = validateFilterRules({ filter: { pingbitime: `${Array.from({ length: 1002 }, () => '7').join('|')}###7` } }, deps)
  assert.strictEqual(smallField.ok, false, '非主字段 1,001 个交替必须仍被拒绝')
  // 计数口径：`\|` 是字面竖线（0 个交替），`\\|` 是「转义反斜杠 + 交替」（1 个）。
  // 用 String.fromCharCode(92) 拼反斜杠，避免本文件自身再被转义层数搞混。
  const BS = String.fromCharCode(92)
  assert.strictEqual(countUnescapedAlternations('a|b'), 1)
  assert.strictEqual(countUnescapedAlternations(`a${BS}|b`), 0)
  assert.strictEqual(countUnescapedAlternations(`a${BS}${BS}|b`), 1)
  assert.strictEqual(countUnescapedAlternations(`${BS}|`.repeat(1000) + '|'), 1)
  assert.strictEqual(countUnescapedAlternations(`${BS}|`.repeat(1000)), 0)
})

test('F2-3 pingbitime 的 `分类###天数` 只把分类段的交替数纳入闸（纯天数仍全字段豁免）', () => {
  // `分类###天数` 的分类段会被 RuleEngine.compileRules 编译成分类正则、天数段只做 Number 解析，
  // 所以整字段豁免会让 `1001 个 |###7` 从闸门侧面绕过（与「单字段未转义 | >1000 返回 400」相反）。
  // 标签必须短：pingbitime 的单字段限额只有 2,048 字符，1001 个交替至少 2,005 字符（'7|7|…'）
  // ——`c0|c1|…` 这种多字符标签会让夹具先撞长度闸，交替闸永远测不到。
  const altsOf = (n, label = '7') => Array.from({ length: n + 1 }, () => label).join('|')
  const cap = writeCharsOf('pingbitime')
  const overValue = `${altsOf(1001)}###7`
  assert.ok(overValue.length < cap, `夹具必须在单字段字符上限内（${overValue.length} < ${cap}）`)
  const over = validateFilterRules({ filter: { pingbitime: overValue } }, deps)
  assert.strictEqual(over.ok, false, '分类段 1001 个未转义 | 必须拒绝')
  const err = over.errors.find((item) => item.code === 'too_many_lines')
  assert.ok(err, `交替超限必须给 too_many_lines：${JSON.stringify(over.errors)}`)
  assert.strictEqual(err.field, 'pingbitime')
  assert.match(err.message, /1001/)
  assert.match(err.message, /1000/)

  const exactValue = `${altsOf(1000)}###7`
  assert.ok(exactValue.length < cap, `夹具必须在单字段字符上限内（${exactValue.length} < ${cap}）`)
  const exact = validateFilterRules({ filter: { pingbitime: exactValue } }, deps)
  assert.strictEqual(exact.ok, true, `分类段恰好 1000 个交替必须通过：${JSON.stringify(exact.errors)}`)

  // 纯天数（无 ###）不是正则：继续整字段豁免
  assert.strictEqual(validateFilterRules({ filter: { pingbitime: '7' } }, deps).ok, true, '纯天数仍必须通过')
  // 合法 `分类###天数`（分类段无交替）不受影响
  assert.strictEqual(validateFilterRules({ filter: { pingbitime: '牙膏###7' } }, deps).ok, true, '合法分类规则仍必须通过')
  // 分类段里的 `\|` 是字面竖线，不计入（与其它字段的转义奇偶口径同源）
  const BS = String.fromCharCode(92)
  const escaped = `${`${BS}|`.repeat(1001)}###7`
  assert.ok(escaped.length < cap, `夹具必须在单字段字符上限内（${escaped.length} < ${cap}）`)
  assert.strictEqual(validateFilterRules({ filter: { pingbitime: escaped } }, deps).ok, true,
    '分类段 1001 个转义 \\| 是字面竖线，不得计入交替')

  // 按字段累加：两行 `分类###天数` 各 501 个（单行未超限）合计 1002 → 拒绝
  const multiValue = `${altsOf(501, '7')}###7\n${altsOf(501, '8')}###7`
  assert.ok(multiValue.length < cap, `夹具必须在单字段字符上限内（${multiValue.length} < ${cap}）`)
  const multi = validateFilterRules({ filter: { pingbitime: multiValue } }, deps)
  assert.strictEqual(multi.ok, false, '跨行累加 1002 个交替必须拒绝')
  const multiErr = multi.errors.find((item) => item.code === 'too_many_lines')
  assert.ok(multiErr, `跨行累加超限必须给 too_many_lines：${JSON.stringify(multi.errors)}`)
  assert.strictEqual(multiErr.field, 'pingbitime')
  assert.match(multiErr.message, /1002/)
})

test('F2-2 preview 预算：条数 200 先到、小样本完整、时间预算先到者停（纯函数）', () => {
  const records = Array.from({ length: 500 }, (_, i) => ({ id: String(i), title: `t${i}` }))
  const pass = () => ({ passed: true, reason: 'ok' })
  const many = scanPreviewRecords({ records, limit: 5, evaluate: pass })
  assert.strictEqual(many.scanned, 200, '默认条数预算 200')
  assert.strictEqual(many.capped, true)
  assert.strictEqual(many.cappedBy, 'records')
  assert.strictEqual(many.budgetMs, 200)
  assert.strictEqual(many.reEvalCount, 200)
  assert.strictEqual(many.samples.length, 5, '样例仍按 limit 截断')
  assert.deepStrictEqual(Object.keys(many.samples[0]).sort(byCodeUnit), ['id', 'reason', 'title'])

  const small = scanPreviewRecords({ records: records.slice(0, 3), limit: 5, evaluate: pass })
  assert.deepStrictEqual([small.scanned, small.capped, small.cappedBy, small.reEvalCount], [3, false, null, 3],
    '小样本必须完整返回（不得因为「有预算」就提前截断）')

  // 时间预算：now 每次 +60ms ⇒ 第 4 次进入循环时已过 200ms，只能扫 3 条。
  let ticks = 0
  const now = () => { const value = ticks * 60; ticks += 1; return value }
  const timed = scanPreviewRecords({ records, limit: 5, evaluate: pass, now })
  assert.strictEqual(timed.capped, true)
  assert.strictEqual(timed.cappedBy, 'time')
  assert.strictEqual(timed.scanned, 3, `时间预算必须在 200ms 处停（实测扫了 ${timed.scanned} 条）`)

  // 硬上限：预算都放宽时仍停在 maxScan——旧「最多扫 5000 条」的兜底语义一个字没丢（只多了一层更早的预算）。
  const manyRecords = Array.from({ length: 6000 }, (_, i) => ({ id: String(i), title: `t${i}` }))
  const hard = scanPreviewRecords({ records: manyRecords, limit: 5, evaluate: pass, maxRecords: 10000, budgetMs: Infinity, maxScan: 5000 })
  assert.deepStrictEqual([hard.scanned, hard.cappedBy], [5000, 'max'], '旧 5000 条硬上限仍在（cappedBy=max）')

  // 判定抛错按「未通过」处理、白名单拦截不计入补推数，但两者都算「扫过」。
  let calls = 0
  const mixed = scanPreviewRecords({
    records: records.slice(0, 4),
    limit: 5,
    evaluate: (entry) => { calls += 1; if (entry.id === '1') throw new Error('boom'); return { passed: true } },
    whitelistKeeps: (entry) => entry.id !== '2'
  })
  assert.strictEqual(mixed.scanned, 4)
  assert.strictEqual(calls, 4)
  assert.strictEqual(mixed.reEvalCount, 2, '抛错(1) 与白名单拦截(2) 不计入补推数')
})

test('F2-2b scanPreviewRecords 无正文计数：缺 content/content_html 逐条累计，content:"" 算有正文', () => {
  const pass = () => ({ passed: true, reason: 'ok' })
  const withBody = scanPreviewRecords({
    records: [
      { id: '1', title: 'a', content: '' },
      { id: '2', title: 'b', content_html: '<p>x</p>' },
      { id: '3', title: 'c', content: '正文' }
    ],
    limit: 5,
    evaluate: pass
  })
  assert.strictEqual(withBody.noBody, 0,
    'content:"" 算有正文：既有夹具都是空串正文，把他们算成瘦身会让预览无条件变成不可用')
  assert.strictEqual(withBody.scanned, 3)

  // 写盘投影后的 `_f`：只剩身份（无 content / content_html），逐条计入 noBody。
  const projected = scanPreviewRecords({
    records: [
      { id: '1', title: 'a', url: 'https://e/1', _f: true },
      { id: '2', title: 'b', url: 'https://e/2', _f: true, content_html: '' },
      { id: '3', title: 'c', url: 'https://e/3', _f: true }
    ],
    limit: 5,
    evaluate: pass
  })
  assert.strictEqual(projected.noBody, 2, '缺两键的逐条累计；带 content_html 键（哪怕是空串）的算有正文')
  assert.strictEqual(projected.scanned, 3, 'noBody 不影响「扫过」的计数')

  // 扫描窗口：预算先到时只统计窗口内的条目（窗口外的条目不计入 noBody）。
  const many = Array.from({ length: 10 }, (_, i) => ({ id: String(i), title: `t${i}` }))
  const capped = scanPreviewRecords({ records: many, limit: 5, evaluate: pass, maxRecords: 4 })
  assert.deepStrictEqual([capped.scanned, capped.noBody, capped.cappedBy], [4, 4, 'records'],
    'noBody 只统计扫描窗口内实际扫到的条目')

  // 显式 null/undefined 的正文值按无正文（脏数据不得冒充「有正文」）。
  const nullish = scanPreviewRecords({ records: [{ id: '1', title: 'a', content: null }], limit: 5, evaluate: pass })
  assert.strictEqual(nullish.noBody, 1, 'content:null 没有可判定的正文')

  // 有正文时 noBody 恒为 0（既有预算用例的语义不受影响）。
  const empty = scanPreviewRecords({ records: [], limit: 5, evaluate: pass })
  assert.deepStrictEqual([empty.scanned, empty.noBody], [0, 0])
})

test('F2-5 limits/usage 报告：上限与 FILTER_LIMITS 同源 + 规则文件字节数/各字段字符数', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const missing = filterLimitsReport(dir, { pingbibiaoti: 'abc' })
  assert.strictEqual(missing.usage.rulesFileBytes, 0, '文件缺失按 0 字节')
  assert.strictEqual(missing.usage.fieldChars.pingbibiaoti, 3)
  assert.strictEqual(missing.usage.fieldChars.pingbineirong, 0)
  assert.deepStrictEqual(Object.keys(missing.usage.fieldChars).sort(byCodeUnit), [...FILTER_RULE_FIELDS].sort(byCodeUnit),
    '11 个字段必须全在（前端按字段取用量）')

  const text = JSON.stringify({ schema: 1, revision: 2, filter: { pingbibiaoti: 'abc' } })
  writeRaw(paths.file, text)
  const report = filterLimitsReport(dir, { pingbibiaoti: 'abc', pingbitime: '5' })
  assert.strictEqual(report.usage.rulesFileBytes, Buffer.byteLength(text))
  assert.strictEqual(report.usage.fieldChars.pingbibiaoti, 3)
  assert.strictEqual(report.usage.fieldChars.pingbitime, 1)
  assert.strictEqual(report.limits.rulesFileMaxBytes, FILTER_LIMITS.rulesFileMaxBytes)
  assert.strictEqual(report.limits.requestBodyMaxBytes, FILTER_LIMITS.requestBodyMaxBytes)
  assert.strictEqual(report.limits.readMaxBytes, FILTER_LIMITS.readMaxBytes)
  assert.strictEqual(report.limits.totalBytes, FILTER_LIMITS.totalBytes, 'F3：整份预算随 limits 下发')
  assert.strictEqual(report.limits.saveHeadroomBytes, FILTER_LIMITS.saveHeadroomBytes)
  assert.strictEqual(report.limits.source, FILTER_LIMITS.source, '预算来源（probe/fallback）必须如实下发')
  assert.strictEqual(report.limits.degraded, FILTER_LIMITS.degraded)
  assert.deepStrictEqual(report.limits.perField.pingbibiaoti, { chars: FILTER_LIMITS.perField.pingbibiaoti.chars },
    'perField 是 spec 口径：{chars}，不得直接下发进程内的冻结引用')
  assert.strictEqual(report.limits.maxRuleLines, FILTER_LIMITS.maxRuleLines)
  assert.strictEqual(report.limits.maxAlternationsPerField, FILTER_LIMITS.maxAlternationsPerField)
  assert.deepStrictEqual(report.limits.fieldMaxLen, { ...FILTER_LIMITS.fieldMaxLen })
  assert.strictEqual(report.limits.fieldMaxLen.pingbibiaoti, FILTER_LIMITS.perField.pingbibiaoti.chars,
    'fieldMaxLen 是 perField 的扁平视图（同一份数据，不是第二个旋钮）')
  assert.strictEqual(Object.prototype.hasOwnProperty.call(report.limits, 'draftFieldMaxLen'), false,
    'draftFieldMaxLen 是死旋钮（草稿闸读 fieldMaxLenOf），F3 已从表里删除')
  // 非字符串值不得被算成字符数（否则前端拿到的用量是假的）
  assert.strictEqual(filterLimitsReport(dir, { pingbibiaoti: 42 }).usage.fieldChars.pingbibiaoti, 0)

  // 末级符号链接：元数据走 storage.statSafeMeta（O_NOFOLLOW）⇒ unsafe ⇒ 如实报 null，
  // 且**不得**泄露链接目标的大小。旧实现 fs.statSync 会跟随链接，把目标文件字节数当成
  // 规则文件的——这条用例就是那条路径的反向验证（把实现改回 statSync 即变红）。
  const outside = path.join(tmp, 'limits-outside.json')
  writeRaw(outside, 'x'.repeat(4096))
  fs.rmSync(paths.file)
  fs.symlinkSync(outside, paths.file)
  assert.strictEqual(fs.lstatSync(paths.file).isSymbolicLink(), true, '前置：夹具必须是符号链接')
  assert.strictEqual(fs.statSync(paths.file).size, 4096, '前置：链接目标确实有 4096 字节（否则测不出泄露）')
  assert.strictEqual(filterLimitsReport(dir, { pingbibiaoti: 'abc' }).usage.rulesFileBytes, null,
    '符号链接不得被跟随取大小（unsafe ⇒ null，不得把链接目标的 4096 字节报成规则文件大小）')
})

// ===== F3：动态预算（纯函数 / 探测回落 / 覆盖夹取 / 容量文件跨进程共读 / fail-closed）=====
// 目标不是「读代码」：computeFilterCapacity 是纯函数，全部用注入的资源值直测；加载期探测的四类失败
// 与容量文件的「以文件为准」也用注入的 readFileSync/statfsSync 直测，不依赖本机真实资源。

const capacityInput = () => ({
  memAvailableBytes: 450 * 1024 * 1024,
  cgroupHeadroomBytes: Infinity,
  diskAvailBytes: 20 * 1024 * 1024 * 1024,
  fileBytes: 81435,
  softCapBytes: TEST_SOFT_CAP_BYTES
})

test('F3 computeFilterCapacity：纯函数（同入参两次 JSON 逐字节相等）+ 预算公式（512 KiB 覆盖档）', () => {
  const first = computeFilterCapacity(capacityInput())
  const second = computeFilterCapacity(capacityInput())
  assert.strictEqual(JSON.stringify(first), JSON.stringify(second),
    '同一入参连调两次必须逐字节相等（容量文件跨进程共读的前提：不得含时钟/随机）')
  assert.strictEqual(Object.isFrozen(first.perField), true, 'perField 必须冻结（闸门读的就是它）')
  // 512 KiB 覆盖档 ⇒ totalBytes 512 KiB、两主字段 80,000、reserve 42,432（= 8×1000 + 3×2048 字符）
  assert.strictEqual(first.totalBytes, 512 * 1024)
  assert.strictEqual(first.reserveBytes, FILTER_RESERVE_BYTES, 'reserve 必须是 42,432 B（8×1000 + 3×2048 字符 × 3）')
  assert.strictEqual(first.reserveBytes, 42432, 'spec 钉死的 reserve 数值（改公式必须同步文档）')
  assert.strictEqual(first.mainChars, 80000)
  assert.strictEqual(first.source, 'probe')
  assert.strictEqual(first.degraded, false)
  assert.strictEqual(FILTER_MAIN_FIELDS.length, 2, '主字段必须恰好两个（mainChars 公式按 2 摊）')
  for (const field of FILTER_MAIN_FIELDS) {
    assert.strictEqual(first.perField[field].chars, 80000, `主字段 ${field} 必须拿到 mainChars`)
  }
  assert.strictEqual(first.perField.pingbibiaotiplus.chars, 2048, 'plus 字段档位 2048')
  assert.strictEqual(first.perField.pingbineirongplus.chars, 2048)
  assert.strictEqual(first.perField.pingbilouzhuplus.chars, 2048)
  assert.strictEqual(first.perField.pingbifenlei.chars, 1000, '小字段档位 1000')
  assert.strictEqual(first.perField.pingbitime.chars, 2048,
    'pingbitime 取 plus 档 2048：交替闸要在长度闸之前可达（分类段 1001 个 | 至少 2,005 字符）')
  // 读写两旋钮：请求体 = 整份 + 8192；读硬顶 = max(整份, 当前文件字节数) + 1024
  assert.strictEqual(first.rulesFileMaxBytes, first.totalBytes)
  assert.strictEqual(first.requestBodyMaxBytes, first.totalBytes + 8192)
  assert.strictEqual(first.readMaxBytes, Math.max(first.totalBytes, 81435) + 1024)
  assert.strictEqual(first.saveHeadroomBytes, 32)
  // 资源不足时**真的**按资源收紧（不是永远返回 softCap）：12 MiB 可用内存 ⇒ memBudget 384 KiB
  const tiny = computeFilterCapacity({ ...capacityInput(), memAvailableBytes: 12 * 1024 * 1024 })
  assert.strictEqual(tiny.totalBytes, 384 * 1024, 'memBudget = 0.25 × 12 MiB / 8 = 384 KiB（64 KiB 对齐）')
  assert.ok(tiny.mainChars < 80000 && tiny.mainChars > 0, `主字段预算必须随 totalBytes 收缩：${tiny.mainChars}`)
  // 磁盘预算同样生效：64 MiB 可用 × 0.01 / 6 ≈ 106 KiB < 256 KiB ⇒ 被下界夹到 256 KiB
  const tinyDisk = computeFilterCapacity({ ...capacityInput(), diskAvailBytes: 64 * 1024 * 1024 })
  assert.strictEqual(tinyDisk.totalBytes, FILTER_MIN_TOTAL_BYTES)
  // cgroup 有界时取 min(MemAvailable, headroom)：headroom 12 MiB 优先
  const cgroupBound = computeFilterCapacity({ ...capacityInput(), cgroupHeadroomBytes: 12 * 1024 * 1024 })
  assert.strictEqual(cgroupBound.totalBytes, 384 * 1024, 'cgroup headroom 更小时必须取它（进程会被 OOM 杀死）')
  // 恰好等于 softCap 的输入不得被 4096 对齐改小（512 KiB 本身已对齐）
  assert.strictEqual(computeFilterCapacity({ ...capacityInput(), softCapBytes: 512 * 1024 }).totalBytes, 512 * 1024)
})

// F4：默认预算抬到 1 MiB / 主字段 160,000。这条是「文档 / 前端文案 / GET limits / 容量文件」共同的
// 数字来源，任何一处漂移都要在这里红。
test('F4 默认 1 MiB：主字段 160,000（硬顶不随 softCap 上浮）、11 字段全填满仍落在整份预算内', () => {
  assert.strictEqual(FILTER_DEFAULT_SOFT_CAP_BYTES, 1024 * 1024,
    'XBK_FILTER_SOFT_CAP_BYTES 的默认值必须是 1 MiB（F4 的目标档）')
  assert.strictEqual(FILTER_MAIN_CHARS_MAX, 160000,
    '主字段硬顶必须是 160,000（spec / SYSTEM_CONTRACT / README / 前端提示共用的那个数）')
  const big = computeFilterCapacity({ ...capacityInput(), softCapBytes: FILTER_DEFAULT_SOFT_CAP_BYTES })
  assert.strictEqual(big.totalBytes, 1024 * 1024, '默认档整份预算 = 1 MiB')
  assert.strictEqual(big.mainChars, 160000)
  for (const field of FILTER_MAIN_FIELDS) {
    assert.strictEqual(big.perField[field].chars, FILTER_MAIN_CHARS_MAX, `主字段 ${field} 必须拿到 160,000`)
  }
  // 小字段/plus 档位不随预算漂移（它们本来就小于「按比例摊」的结果）
  assert.strictEqual(big.perField.pingbifenlei.chars, 1000)
  for (const field of ['pingbibiaotiplus', 'pingbineirongplus', 'pingbilouzhuplus', 'pingbitime']) {
    assert.strictEqual(big.perField[field].chars, 2048, `${field} 必须留在 plus 档 2048`)
  }
  // 11 个字段全按上限填满：2×160,000 + 5×1,000 + 4×2,048 = 333,192 字符 ⇒ 999,576 B
  const fullFill = FILTER_RULE_FIELDS.reduce((n, field) => n + big.perField[field].chars * FILTER_BYTES_PER_CHAR, 0)
  assert.strictEqual(fullFill, 999576, '全填满字节数必须按 perField 算得 999,576 B')
  assert.ok(fullFill <= big.rulesFileMaxBytes - big.saveHeadroomBytes,
    `全填满必须落在整份预算 − 保存余量之内（${fullFill} vs ${big.rulesFileMaxBytes - big.saveHeadroomBytes}）`)
  // 抬到 8 MiB：整份预算涨，但主字段停在硬顶（对外数字只有一个）
  const huge = computeFilterCapacity({ ...capacityInput(), softCapBytes: FILTER_MAX_TOTAL_BYTES })
  assert.strictEqual(huge.totalBytes, FILTER_MAX_TOTAL_BYTES)
  assert.strictEqual(huge.mainChars, FILTER_MAIN_CHARS_MAX, '超过硬顶时 mainChars 必须停在 160,000（不得摊到 167,000）')
  // 资源不足时仍按公式收缩（硬顶只封顶、不垫底）
  const tiny = computeFilterCapacity({ ...capacityInput(), memAvailableBytes: 12 * 1024 * 1024 })
  assert.ok(tiny.mainChars < 80000 && tiny.mainChars > 0, `小资源必须收缩到 80,000 以下：${tiny.mainChars}`)
  // 三个读写旋钮跟着整份预算走：请求体 = 整份 + 8192、整份文件 = totalBytes、读硬顶 = totalBytes + 1024
  assert.strictEqual(big.rulesFileMaxBytes, 1024 * 1024)
  assert.strictEqual(big.requestBodyMaxBytes, 1024 * 1024 + 8192)
  assert.strictEqual(big.readMaxBytes, Math.max(big.totalBytes, 81435) + 1024)
  // 派生读上限（LKG / applied 的包装）也必须容得下「读硬顶 + 76 字节包装」
  const derived = computeDerivedReadLimits({ readMaxBytes: big.readMaxBytes, lastgoodWrapperBytes: 1024, appliedWrapperBytes: 1024 })
  assert.strictEqual(derived.fallback, false)
  assert.strictEqual(derived.lastgoodMaxBytes, big.readMaxBytes + 1024)
  assert.strictEqual(derived.appliedMaxBytes, big.readMaxBytes + 1024)
  // 本进程钉的是 512 KiB（TEST_SOFT_CAP_BYTES）：FILTER_LIMITS 必须与覆盖值一致——两个进程读不同的
  // 数字就会「控制台允许 160,000、worker 按 80,000 拒绝」。
  assert.strictEqual(FILTER_LIMITS.totalBytes, TEST_SOFT_CAP_BYTES)
  assert.strictEqual(FILTER_LIMITS.perField.pingbibiaoti.chars, 80000)
})

test('F4 GET merged 视图与保存响应的去重摘要：同一份规则只下发一次、没去重就不回正文', () => {
  const bigText = '线'.repeat(4000)
  const filter = { pingbifenlei: 'x', pingbibiaoti: bigText, pingbineirong: bigText }
  const override = { pingbibiaoti: bigText, pingbineirong: bigText }
  const snapshot = { revision: 3, source: 'override', hash: 'h', appliedAt: 1700000000000, filter: { ...filter }, keyword: { zkt_gjc: 'kw' } }
  const input = {
    loaded: { source: 'override', revision: 3, filter, override, keyword: { zkt_gjc: 'kw' } },
    appliedRead: { status: 'ok', snapshot },
    wideMatch: ['pingbibiaoti'],
    limits: { limits: { totalBytes: 1048576 }, usage: { rulesFileBytes: 24000, fieldChars: { pingbibiaoti: 4000 } } }
  }
  // 缺省（老形状）：override 原文 + applied 整份快照都要在（外部脚本/老页面兼容）
  const full = buildFilterGetPayload({ ...input })
  assert.deepStrictEqual(full.override, override)
  assert.deepStrictEqual(full.applied.filter, filter, '缺省视图必须原样带 applied 快照的 filter')
  assert.strictEqual(full.view, undefined)
  assert.strictEqual(full.limits.totalBytes, 1048576, 'limits 必须原样展开（前端计数器读它）')
  assert.strictEqual(full.usage.rulesFileBytes, 24000)
  // merged：只留一份正文，override 退化成字段名清单，applied 只留元信息
  const merged = buildFilterGetPayload({ ...input, view: 'merged' })
  assert.strictEqual(merged.view, 'merged')
  assert.strictEqual(Object.prototype.hasOwnProperty.call(merged, 'override'), false, 'merged 视图不得再下发 override 原文')
  assert.deepStrictEqual(merged.overrideFields, ['pingbibiaoti', 'pingbineirong'], 'overrideFields 按白名单顺序给出显式写过的字段')
  assert.deepStrictEqual(Object.keys(merged.applied).sort((a, b) => a.localeCompare(b)), ['appliedAt', 'hash', 'revision', 'source'],
    'merged 视图的 applied 只留元信息（整份 filter/keyword 不重复下发）')
  assert.deepStrictEqual(merged.filter, filter, 'merged 视图仍必须给合并后的生效值（编辑器唯一数据源）')
  const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8')
  const mergedBytes = Buffer.byteLength(JSON.stringify(merged), 'utf8')
  assert.ok(mergedBytes < fullBytes * 0.6,
    `merged 视图必须显著更小（${mergedBytes} vs ${fullBytes} B）：规则正文只出现一次`)
  // 损坏的覆盖文件：revision 强制 0 + error，读面不得把内部栈/路径漏给前端
  const corrupt = buildFilterGetPayload({
    loaded: { source: 'corrupt', revision: 9, filter: {}, override: {}, error: { message: '覆盖文件损坏' } },
    appliedRead: { status: 'missing' },
    wideMatch: [],
    limits: {}
  })
  assert.strictEqual(corrupt.revision, 0)
  assert.strictEqual(corrupt.error.code, 'store_corrupt')
  assert.strictEqual(corrupt.error.message, '覆盖文件损坏')
  assert.strictEqual(corrupt.applied, null)
  // 保存响应的去重摘要：只回去重命中的字段，没去重时一个字节的规则正文都不回
  assert.deepStrictEqual(dedupedFieldsOf({ pingbibiaoti: 'a', pingbineirong: 'b' }, {}), {},
    '没有去重必须回空对象（响应里不得出现整份正文）')
  assert.deepStrictEqual(dedupedFieldsOf({ pingbibiaoti: 'a', pingbineirong: 'b' }, null), {})
  assert.deepStrictEqual(dedupedFieldsOf({ pingbibiaoti: 'a', pingbineirong: 'b' }, { pingbibiaoti: 2 }),
    { pingbibiaoti: 'a' }, '只回去重命中的字段')
  assert.deepStrictEqual(dedupedFieldsOf({ pingbibiaoti: 'a' }, { pingbibiaoti: 0 }), {}, '0 条不算去重')
  assert.deepStrictEqual(dedupedFieldsOf({ pingbibiaoti: 'a' }, { zhanxianbiaoti: 5 }), {},
    '去重表里有、但正文里没有的字段不得凭空出现')
})

test('F3 softCap 覆盖：夹 [256 KiB, 8 MiB]、向下 4096 对齐、非法值回落默认（不静默当 auto）', () => {
  const at = (softCapBytes) => computeFilterCapacity({ ...capacityInput(), softCapBytes }).totalBytes
  assert.strictEqual(at(400000), 397312, '400,000 必须向下对齐到 397,312（4096 × 97）')
  assert.strictEqual(at(FILTER_MIN_TOTAL_BYTES - 1), FILTER_MIN_TOTAL_BYTES, '低于下界必须夹到 256 KiB')
  assert.strictEqual(at(FILTER_MAX_TOTAL_BYTES + 4096), FILTER_MAX_TOTAL_BYTES, '高于上界必须夹到 8 MiB')
  assert.strictEqual(at(undefined), FILTER_DEFAULT_SOFT_CAP_BYTES, '不设覆盖时用默认 1 MiB（F4）')
  assert.strictEqual(at(Number.NaN), FILTER_DEFAULT_SOFT_CAP_BYTES, '非数字覆盖回落默认 1 MiB')
  // 加载期：非法覆盖（'abc'）必须回落默认并 console.warn（不静默当 auto）
  const dir = makeDir()
  const warned = []
  const origWarn = console.warn
  let resolved
  try {
    console.warn = (...parts) => { warned.push(parts.join(' ')) }
    resolved = resolveFilterLimits({
      cacheDir: dir,
      env: { [FILTER_SOFT_CAP_ENV]: 'abc' },
      readFileSync: (filePath) => {
        if (String(filePath) === '/proc/meminfo') return 'MemTotal: 1 kB\nMemAvailable: 460800 kB\n'
        throw new Error('ENOENT ' + String(filePath))
      },
      statfsSync: () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
      now: () => 1700000000000
    })
  } finally { console.warn = origWarn }
  assert.strictEqual(resolved.totalBytes, FILTER_DEFAULT_SOFT_CAP_BYTES, '非法覆盖必须回落默认 1 MiB（不静默当 auto）')
  assert.ok(warned.some(line => line.includes(FILTER_SOFT_CAP_ENV) && line.includes('abc')),
    `非法覆盖必须留一条点名环境变量与实际值的告警：${JSON.stringify(warned)}`)
})

test('F3 探测失败四类一律回落 256 KiB / 16,000 + degraded（绝不回落成「无限」）', () => {
  const base = capacityInput()
  const cases = [
    ['meminfo 读不到', { memAvailableBytes: null }],
    ['MemAvailable ≤ 0', { memAvailableBytes: 0 }],
    ['cgroup headroom ≤ 0', { cgroupHeadroomBytes: 0 }],
    ['statfs 抛错', { diskAvailBytes: null }]
  ]
  for (const [label, patch] of cases) {
    const capacity = computeFilterCapacity({ ...base, ...patch })
    assert.strictEqual(capacity.totalBytes, FILTER_MIN_TOTAL_BYTES, `${label} ⇒ 整份预算回落 256 KiB`)
    assert.strictEqual(capacity.source, 'fallback')
    assert.strictEqual(capacity.degraded, true, `${label} ⇒ degraded:true`)
    assert.ok(capacity.degradedReasons.length >= 1, `${label} ⇒ 必须给出回落原因`)
    assert.strictEqual(capacity.mainChars, FILTER_FIELD_MAX_LEN, `${label} ⇒ 主字段回落 16,000`)
    for (const field of FILTER_RULE_FIELDS) {
      assert.strictEqual(capacity.perField[field].chars, FILTER_FIELD_MAX_LEN, `${label} ⇒ ${field} 回落 16,000`)
    }
    assert.ok(Number.isSafeInteger(capacity.readMaxBytes) && capacity.readMaxBytes > 0,
      `${label} ⇒ readMaxBytes 必须仍是正安全整数（NaN/0 = 无界读）`)
    assert.ok(Number.isSafeInteger(capacity.requestBodyMaxBytes) && capacity.requestBodyMaxBytes > 0)
  }
  // 真实探测链：readFileSync 全抛错 ⇒ 四类里至少 meminfo/statfs 两条同时命中，仍必须是 256 KiB（不是 Infinity）
  const warned = []
  const origWarn = console.warn
  let resolved
  try {
    console.warn = (...parts) => { warned.push(parts.join(' ')) }
    resolved = resolveFilterLimits({
      cacheDir: makeDir(),
      env: {},
      readFileSync: () => { throw new Error('EACCES') },
      statfsSync: () => { throw new Error('EPERM') },
      now: () => 1700000000000
    })
  } finally { console.warn = origWarn }
  assert.strictEqual(resolved.totalBytes, FILTER_MIN_TOTAL_BYTES)
  assert.strictEqual(resolved.degraded, true)
  assert.ok(Number.isFinite(resolved.readMaxBytes) && resolved.readMaxBytes > 0)
  // cgroup 'max' 必须特判：Number('max') = NaN，漏了它预算是 NaN 或被夹成 0
  const unlimitedCgroup = resolveFilterLimits({
    cacheDir: makeDir(),
    env: {},
    readFileSync: (filePath) => {
      const p = String(filePath)
      if (p === '/proc/meminfo') return 'MemAvailable: 460800 kB\n'
      if (p === '/proc/self/cgroup') return '0::/\n'
      if (p.endsWith('/memory.max')) return 'max\n'
      if (p.endsWith('/memory.current')) return '12345\n'
      throw new Error('ENOENT ' + p)
    },
    statfsSync: () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
    now: () => 1700000000000
  })
  assert.strictEqual(unlimitedCgroup.degraded, false, "cgroup 'max' = 无上限，不是探测失败")
  assert.strictEqual(unlimitedCgroup.totalBytes, FILTER_DEFAULT_SOFT_CAP_BYTES)
  // headroom ≤ 0（max ≤ current）必须算失败：进程已经贴着 cgroup 上限，不能再按「有 12 MiB」用
  const zeroHeadroom = resolveFilterLimits({
    cacheDir: makeDir(),
    env: {},
    readFileSync: (filePath) => {
      const p = String(filePath)
      if (p === '/proc/meminfo') return 'MemAvailable: 460800 kB\n'
      if (p === '/proc/self/cgroup') return '0::/\n'
      if (p.endsWith('/memory.max')) return '1024\n'
      if (p.endsWith('/memory.current')) return '1024\n'
      throw new Error('ENOENT ' + p)
    },
    statfsSync: () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
    now: () => 1700000000000
  })
  assert.strictEqual(zeroHeadroom.totalBytes, FILTER_MIN_TOTAL_BYTES, 'headroom = 0 ⇒ 回落 256 KiB')
  assert.strictEqual(zeroHeadroom.degraded, true)
})

test('F3 读硬顶边界：恰好 readMaxBytes 可读、+1 判 corrupt；写入接受阈值 ≤ readMaxBytes', () => {
  // 不变式（加载期）：保存接受阈值不得大于读硬顶——否则「保存成功但下一轮读端判超限」。
  assert.ok(SAVE_ACCEPT_MAX_BYTES <= FILTER_LIMITS.readMaxBytes,
    `写入接受阈值 ${SAVE_ACCEPT_MAX_BYTES} 必须 ≤ 读硬顶 ${FILTER_LIMITS.readMaxBytes}`)
  assert.ok(FILTER_LIMITS.readMaxBytes >= FILTER_LIMITS.rulesFileMaxBytes,
    '读硬顶必须 ≥ 整份预算（否则保存到预算上限的文件自己读不回）')
  resetStoreStateForTests()
  const buildAt = (target) => {
    const filter = {}
    for (const field of FILTER_RULE_FIELDS) filter[field] = ''
    filter.pingbitime = '5'
    const fields = FILTER_RULE_FIELDS.filter(field => field !== 'pingbitime')
    const size = () => Buffer.byteLength(JSON.stringify({ schema: 1, revision: 0, filter }), 'utf8')
    let remaining = target - size()
    for (const field of fields) {
      const maxChars = readCharsOf(field)
      const cn = Math.max(0, Math.min(maxChars, Math.floor(remaining / 3)))
      filter[field] = '线'.repeat(cn)
      remaining -= cn * 3
      const ascii = Math.max(0, Math.min(maxChars - cn, remaining))
      filter[field] += 'a'.repeat(ascii)
      remaining -= ascii
      if (remaining <= 0) break
    }
    assert.strictEqual(size(), target)
    return filter
  }
  const exactDir = makeDir()
  writeJson(filterRulesPaths(exactDir).file, { schema: 1, revision: 9, filter: buildAt(FILTER_LIMITS.readMaxBytes) })
  const exact = loadFilterRules({ cacheDir: exactDir, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(exact.source, 'override', `恰好 readMaxBytes 的文件必须能读回：${JSON.stringify(exact.error || {})}`)
  assert.strictEqual(exact.revision, 9)
  const overDir = makeDir()
  writeJson(filterRulesPaths(overDir).file, { schema: 1, revision: 9, filter: buildAt(FILTER_LIMITS.readMaxBytes + 1) })
  const over = loadFilterRules({ cacheDir: overDir, defaults: DEFAULTS, keyword: {}, deps })
  assert.strictEqual(over.source, 'corrupt', 'readMaxBytes + 1 必须判 corrupt（读硬顶不得放松）')
  assert.match(over.error.message, /tooLarge/)
})

// ===== F3 readMaxBytes 的「≥ 当前覆盖文件字节数」分支（数据丢失防线）=====
// 为什么必须开子进程：FILTER_LIMITS 在 require 时按当时的 cacheDir／环境钉住，进程内注入不进去；
// 子进程用 XBK_CACHE_DIR 指到临时目录、XBK_FILTER_SOFT_CAP_BYTES 钉 512 KiB，才能复现「软上限
// 512 KiB，但盘上已有一份更大的合法覆盖文件」这个真实场景（softCap 调低／手改大文件／跨版本降级）。
// 夹具必须 > totalBytes + 1024（= 525,312 字节），否则「只用 totalBytes」算出的读硬顶也够读，
// 对 Math.max 分支没有鉴别力——回退后必须见到这条用例红。
const CAPACITY_READ_PROBE = `
const Store = require('./xbk_filter_store')
const dir = process.env.XBK_CAPACITY_PROBE_DIR
const loaded = Store.loadFilterRules({ cacheDir: dir, defaults: {}, keyword: {}, persistLastGood: false })
process.stdout.write(JSON.stringify({
  totalBytes: Store.FILTER_LIMITS.totalBytes,
  readMaxBytes: Store.FILTER_LIMITS.readMaxBytes,
  source: loaded.source,
  degraded: Store.FILTER_LIMITS.degraded,
  revision: loaded.revision,
  error: loaded.error ? loaded.error.message : null
}))
`

// 合法覆盖文件：2 个主字段各填满（80,000 字符 × 3 B ≈ 480 KB），再补两个小字段各 16,000 字符
// （读上限 16,000，不得超）⇒ 整份 ≈ 576 KB，稳稳越过 512 KiB + 1024。字段都是合法规则正文
// （无控制字符、无 ###），读路径只做结构校验，不编译正则。
function bigLegitOverrideFilter () {
  return {
    pingbibiaoti: '线'.repeat(readCharsOf('pingbibiaoti')),
    pingbineirong: '线'.repeat(readCharsOf('pingbineirong')),
    pingbifenlei: '线'.repeat(FILTER_FIELD_MAX_LEN),
    pingbibiaotiplus: '线'.repeat(FILTER_FIELD_MAX_LEN)
  }
}

test('F3 readMaxBytes 必须 ≥ 当前覆盖文件字节数：软上限之下已有大文件仍能读回（子进程实跑，区分 Math.max 分支）', () => {
  resetStoreStateForTests()
  // 环境前提（不是被测分支）：探测失败（受限 CI runner/容器读不到 /proc 或 statfs 抛错）时
  // computeFilterCapacity 走 degraded 分支，perField 一律回落 16,000 字符，本进程夹具最多
  // ~192 KB，越不过「本档 totalBytes + 1024」的前置——那时红是环境，报错却会指向「实现回归」。
  // 故只在探测成功（source='probe' 且非 degraded）时跑本用例，否则打印原因后跳过。
  if (FILTER_LIMITS.degraded) {
    const fixtureMax = (FILTER_MAIN_FIELDS.length + 2) * FILTER_FIELD_MAX_LEN * FILTER_BYTES_PER_CHAR
    console.log(`  ⏭️ 跳过 F3 readMaxBytes 大文件用例：本进程预算 degraded=true（探测失败，perField 全回落 ${FILTER_FIELD_MAX_LEN} 字符），` +
      `夹具最多 ${fixtureMax} B，无法越过前置 ${FILTER_LIMITS.totalBytes + 1024} B（本档 totalBytes=${FILTER_LIMITS.totalBytes}）；这是探测环境受限，不是实现回归`)
    capacityCaseSkipped++
    return
  }
  assert.strictEqual(FILTER_LIMITS.source, 'probe',
    `前置：非 degraded 时 FILTER_LIMITS 必须来自本次探测（source=${FILTER_LIMITS.source}）`)
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const text = JSON.stringify({ schema: 1, revision: 12, filter: bigLegitOverrideFilter() })
  const fileBytes = Buffer.byteLength(text, 'utf8')
  // 前置按**本进程实际探测档**判（不是写死 512 KiB）：探测成功但被资源夹到更小 totalBytes 时，
  // 夹具的 per-field 预算同步缩小，判据仍成立，不会让受限 runner 误红。
  assert.ok(fileBytes > FILTER_LIMITS.totalBytes + 1024,
    `前置：夹具必须 > 本档 totalBytes + 1024（${FILTER_LIMITS.totalBytes + 1024}），否则测不出 Math.max 分支：实得 ${fileBytes}`)
  // 下面的 adoptSharedCapacity 子用例只用父进程夹具 + 自带容量文件，不读子进程探针结果——
  // 因此必须放在「子进程预算档不一致 ⇒ 跳过」的护栏之前，否则该分支在子进程 degraded 时零覆盖。
  // 同形状的第二处接线：容量文件（另一进程钉住的更小预算）胜出时，adoptSharedCapacity 也必须把
  // 「当前文件字节数」重新喂给 layoutFilterCapacity。删掉那个 fileBytes 传参同样会退化成 256 KiB + 1024，
  // 盘上的大文件下一轮整份判 corrupt——故这里用同一份夹具直测以文件为准的分支。
  const adoptDir = makeDir()
  writeRaw(filterRulesPaths(adoptDir).file, text)
  const shared = {
    schema: FILTER_CAPACITY_SCHEMA,
    totalBytes: FILTER_MIN_TOTAL_BYTES,
    perField: Object.fromEntries(FILTER_RULE_FIELDS.map(field => [field, { chars: FILTER_FIELD_MAX_LEN }])),
    mainChars: FILTER_FIELD_MAX_LEN,
    source: 'fallback',
    degraded: true,
    softCapBytes: TEST_SOFT_CAP_BYTES,
    at: 1700000000000
  }
  fs.writeFileSync(path.join(adoptDir, FILTER_CAPACITY_FILE), JSON.stringify(shared))
  const origWarn = console.warn
  let adopted
  try {
    console.warn = () => {}
    adopted = resolveFilterLimits({
      cacheDir: adoptDir,
      env: {},
      readFileSync: (filePath) => {
        const p = String(filePath)
        if (p === '/proc/meminfo') return 'MemAvailable: 460800 kB\n'
        throw new Error('ENOENT ' + p)
      },
      statfsSync: () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
      now: () => 1800000000000
    })
  } finally { console.warn = origWarn }
  assert.strictEqual(adopted.totalBytes, FILTER_MIN_TOTAL_BYTES, '前置：容量文件胜出（以文件为准）')
  assert.strictEqual(adopted.readMaxBytes, fileBytes + 1024,
    `容量文件胜出时 readMaxBytes 仍必须按当前文件字节数抬高（实得 ${adopted.readMaxBytes}，期望 ${fileBytes + 1024}）`)
  writeRaw(paths.file, text)
  const probe = spawnSync(process.execPath, ['-e', CAPACITY_READ_PROBE], {
    encoding: 'utf8',
    cwd: __dirname,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      // 生产口径：容量文件与覆盖文件在同一个缓存目录（systemd/控制台就是这么注入的）。
      XBK_CACHE_DIR: dir,
      XBK_FILTER_SOFT_CAP_BYTES: String(TEST_SOFT_CAP_BYTES),
      XBK_CAPACITY_PROBE_DIR: dir
    }
  })
  const out = `${probe.stdout || ''}${probe.stderr || ''}`
  assert.strictEqual(probe.status, 0, `预算探针必须正常结束：${out.slice(-600)}`)
  const result = JSON.parse(String(probe.stdout).trim().split('\n').pop())
  assert.ok(result.totalBytes <= TEST_SOFT_CAP_BYTES,
    `前置：XBK_FILTER_SOFT_CAP_BYTES 必须把整份预算夹在 512 KiB 内（实得 ${result.totalBytes}）`)
  // 下面两条只看「当前 fileBytes 与子进程实得的 totalBytes」这对数值，不看父子是否同档：
  // degraded 档 totalBytes 只会更小（256 KiB），夹具照样越过，Math.max 分支照样可判。
  // 故必须排在「子进程预算档不一致 ⇒ 跳过」之前——否则受限 runner 上这两条核心断言被整段跳过，
  // 实现里删掉 fileBytes 传参（readMaxBytes 退化成 totalBytes + 1024）也永远不红。
  assert.ok(fileBytes > result.totalBytes + 1024,
    `前置：夹具必须越过「只用 totalBytes」的读硬顶（${fileBytes} vs ${result.totalBytes + 1024}）`)
  assert.strictEqual(result.readMaxBytes, fileBytes + 1024,
    `readMaxBytes 必须按当前文件字节数抬高（= ${fileBytes} + 1024）；只按 totalBytes 算得 ${result.totalBytes + 1024}，文件下一轮就被整份判 corrupt（实得 ${result.readMaxBytes}）`)
  // 余下断言依赖父子同档：父进程夹具按自己探测到的 perField 造，子进程若 degraded
  // （256 KiB / 16,000）或预算更小，per-field 读上限装不下这份夹具（判 corrupt），红的是环境
  // 而不是被测分支。故这些只在同档时执行，打印原因后跳过，不放宽任何被测断言。
  if (result.degraded || result.totalBytes !== TEST_SOFT_CAP_BYTES) {
    console.log(`  ⏭️ 跳过 F3 readMaxBytes 大文件用例的 source/revision 断言：探针子进程预算 ${result.totalBytes} B（degraded=${result.degraded}），` +
      `低于父进程夹具所依据的 ${TEST_SOFT_CAP_BYTES} B 档；子进程 per-field 读上限装不下该夹具，属探测环境受限，不是实现回归`)
    capacityCaseSkipped++
    return
  }
  assert.strictEqual(result.source, 'override',
    `大文件必须仍被读回、规则不得静默失效（source=${result.source}${result.error ? '：' + result.error : ''}）`)
  assert.strictEqual(result.revision, 12)
})

test('F3 normalizeFilterLimits fail-closed：0/负数/NaN/缺字段/缺 totalBytes 逐项回落，读硬顶不得小于接受阈值', () => {
  const good = computeFilterCapacity(capacityInput())
  const clone = () => JSON.parse(JSON.stringify({ ...good, perField: good.perField }))
  const warned = []
  const origWarn = console.warn
  const normalizeQuiet = (limits) => {
    warned.length = 0
    console.warn = (...parts) => { warned.push(parts.join(' ')) }
    try { return normalizeFilterLimits(limits) } finally { console.warn = origWarn }
  }
  const bad = clone()
  bad.perField.pingbibiaoti = { chars: 0 }
  bad.perField.pingbineirong = { chars: -1 }
  bad.perField.pingbifenlei = { chars: Number.NaN }
  delete bad.perField.pingbitime
  bad.readMaxBytes = 0
  bad.requestBodyMaxBytes = -5
  bad.maxRuleLines = '2000'
  const normalized = normalizeQuiet(bad)
  assert.strictEqual(normalized.perField.pingbibiaoti.chars, FILTER_FIELD_MAX_LEN, 'chars=0 必须回落 16,000')
  assert.strictEqual(normalized.perField.pingbineirong.chars, FILTER_FIELD_MAX_LEN, 'chars=-1 必须回落 16,000')
  assert.strictEqual(normalized.perField.pingbifenlei.chars, FILTER_FIELD_MAX_LEN, 'chars=NaN 必须回落 16,000')
  assert.strictEqual(normalized.perField.pingbitime.chars, FILTER_FIELD_MAX_LEN, '缺字段必须补齐（fieldMaxLenOf 的 0 只留给未知字段）')
  // readMaxBytes=0 / requestBody=-5 先回落今日常量，再被结构不变式抬到自洽值（0 传给
  // readSafeTextResult 就是无界读，这是本表存在的唯一理由）。
  assert.ok(normalized.readMaxBytes >= SAVE_ACCEPT_MAX_BYTES,
    `readMaxBytes=0 必须被抬到 ≥ 写入接受阈值 ${SAVE_ACCEPT_MAX_BYTES}（实得 ${normalized.readMaxBytes}）`)
  assert.ok(normalized.requestBodyMaxBytes >= normalized.totalBytes + 8192,
    `requestBodyMaxBytes=-5 必须被抬到 ≥ totalBytes+8192（实得 ${normalized.requestBodyMaxBytes}）`)
  assert.ok(warned[0].includes('readMaxBytes=0'), '告警必须点名原始非法值')
  assert.strictEqual(normalized.maxRuleLines, FILTER_LIMITS.maxRuleLines, '数字字符串不算合格值（必须回落）')
  assert.ok(warned.length === 1, `一次加载只打一条汇总告警：${JSON.stringify(warned)}`)
  assert.match(warned[0], /fail-closed/, warned[0])
  // 全部字段都在告警里点名（可定位）
  for (const token of ['perField.pingbibiaoti.chars=0', 'perField.pingbineirong.chars=-1', 'readMaxBytes=0']) {
    assert.ok(warned[0].includes(token), `告警必须点名 ${token}：${warned[0]}`)
  }
  // totalBytes 缺失/越界 ⇒ 回落 256 KiB
  const noTotal = normalizeQuiet({ ...clone(), totalBytes: 8 * 1024 * 1024 + 1 })
  assert.strictEqual(noTotal.totalBytes, FILTER_MIN_TOTAL_BYTES)
  // 不变式：readMaxBytes 小于写入接受阈值时加载期必须把它抬到整份预算（否则就是「保存成功但读不回」）
  const broken = normalizeQuiet({ ...clone(), readMaxBytes: 1024 })
  const accept = broken.rulesFileMaxBytes - broken.saveHeadroomBytes
  assert.ok(broken.readMaxBytes >= accept,
    `readMaxBytes 必须被抬到 ≥ 写入接受阈值 ${accept}（实得 ${broken.readMaxBytes}）`)
  // 合格表不得产生任何告警
  const clean = normalizeQuiet(clone())
  assert.strictEqual(warned.length, 0, '合格表不得告警')
  assert.deepStrictEqual(clean.fieldMaxLen, { ...good.perField && Object.fromEntries(FILTER_RULE_FIELDS.map(f => [f, good.perField[f].chars])) })
})

test('F3 派生读上限（LKG / applied）：非法组合不得变 NaN，且封顶在 8 MiB + 包装', () => {
  const ok = computeDerivedReadLimits({ readMaxBytes: 525312, lastgoodWrapperBytes: 1024, appliedWrapperBytes: 1024 })
  assert.strictEqual(ok.lastgoodMaxBytes, 526336)
  assert.strictEqual(ok.appliedMaxBytes, 526336)
  assert.strictEqual(ok.fallback, false)
  const hardCap = FILTER_MAX_TOTAL_BYTES + 1024
  for (const bad of [Number.NaN, 0, -1, '1024', Infinity, undefined, 8 * 1024 * 1024 * 4]) {
    const warned = []
    const origWarn = console.warn
    let derived
    try {
      console.warn = (...parts) => { warned.push(parts.join(' ')) }
      derived = computeDerivedReadLimits({ readMaxBytes: bad, lastgoodWrapperBytes: 1024, appliedWrapperBytes: 1024 })
    } finally { console.warn = origWarn }
    assert.strictEqual(derived.lastgoodMaxBytes, hardCap, `readMaxBytes=${String(bad)} ⇒ 回落硬顶 ${hardCap}`)
    assert.strictEqual(derived.appliedMaxBytes, hardCap)
    assert.strictEqual(derived.fallback, true)
    assert.ok(warned.length === 2, `两项派生各留一条告警：${JSON.stringify(warned)}`)
  }
  // 真实导出的派生值必须是正安全整数（NaN 传给 readSafeTextResult = 无界读）
  for (const value of [LASTGOOD_MAX_BYTES, APPLIED_MAX_BYTES]) {
    assert.ok(Number.isSafeInteger(value) && value > 0, `派生读上限必须是正安全整数：${value}`)
  }
  assert.ok(LASTGOOD_MAX_BYTES >= FILTER_LIMITS.readMaxBytes + 76,
    'LKG 读上限必须容得下「读硬顶的覆盖文件 + 76 字节包装」')
})

test('F3 容量文件：0600、含 totalBytes/perField/source/degraded/at；跨进程以文件为准；显式覆盖优先并重写', () => {
  const dir = makeDir()
  const capacityPath = path.join(dir, FILTER_CAPACITY_FILE)
  const fakeProc = (filePath) => {
    const target = String(filePath)
    if (target === '/proc/meminfo') return 'MemAvailable: 460800 kB\n'
    throw new Error('ENOENT ' + target)
  }
  const fakeStatfs = () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 })
  const warned = []
  const origWarn = console.warn
  let first
  try {
    console.warn = (...parts) => { warned.push(parts.join(' ')) }
    first = resolveFilterLimits({ cacheDir: dir, env: {}, readFileSync: fakeProc, statfsSync: fakeStatfs, now: () => 1700000000000 })
  } finally { console.warn = origWarn }
  assert.strictEqual(first.totalBytes, FILTER_DEFAULT_SOFT_CAP_BYTES)
  const firstSnap = readTextAndStat(capacityPath)
  assert.strictEqual(firstSnap.stat.mode & 0o777, 0o600, '容量文件必须是 0600（writeAtomic）')
  const text = firstSnap.text
  const payload = JSON.parse(text)
  for (const key of ['totalBytes', 'perField', 'source', 'degraded', 'at']) {
    assert.ok(Object.prototype.hasOwnProperty.call(payload, key), `容量文件必须含 ${key}：${text}`)
  }
  assert.strictEqual(payload.at, 1700000000000, 'at 取注入的时钟（写文件时才取，纯函数内不带时钟）')
  assert.strictEqual(payload.totalBytes, first.totalBytes)
  assert.deepStrictEqual(Object.keys(payload.perField).sort(byCodeUnit), [...FILTER_RULE_FIELDS].sort(byCodeUnit),
    '11 个字段必须全在（半份文件等于两边各用一套预算）')
  const onDisk = readCapacityFile(capacityPath)
  assert.ok(onDisk, '写出的容量文件必须能被 readCapacityFile 读回')
  assert.deepStrictEqual(onDisk.perField, first.perField, '文件里的 perField 必须与本进程钉住的一致')

  // ① 预算没变 ⇒ 不重写（保留原 at / inode）：worker 每 5 秒 spawn 一次，不能每轮都写盘
  const before = readTextAndStat(capacityPath)
  const second = resolveFilterLimits({ cacheDir: dir, env: {}, readFileSync: fakeProc, statfsSync: fakeStatfs, now: () => 1800000000000 })
  const after = readTextAndStat(capacityPath)
  assert.strictEqual(second.totalBytes, first.totalBytes)
  assert.strictEqual(after.stat.ino, before.stat.ino, '预算没变不得重写容量文件')
  assert.strictEqual(JSON.parse(after.text).at, 1700000000000, '预算没变必须保留原 at（启动钉住的时间点）')

  // ② 另一个进程算出不同预算（探测差异）⇒ 以**文件**为准并告警（console 与 worker 必须同一份）
  const otherDir = makeDir()
  const otherPath = path.join(otherDir, FILTER_CAPACITY_FILE)
  const sharedPayload = JSON.parse(readTextAndStat(capacityPath).text)
  sharedPayload.totalBytes = FILTER_MIN_TOTAL_BYTES
  sharedPayload.perField = Object.fromEntries(FILTER_RULE_FIELDS.map(field => [field, { chars: 20000 }]))
  sharedPayload.mainChars = 20000
  fs.writeFileSync(otherPath, JSON.stringify(sharedPayload))
  const adoptWarned = []
  let adopted
  try {
    console.warn = (...parts) => { adoptWarned.push(parts.join(' ')) }
    adopted = resolveFilterLimits({ cacheDir: otherDir, env: {}, readFileSync: fakeProc, statfsSync: fakeStatfs, now: () => 1900000000000 })
  } finally { console.warn = origWarn }
  assert.strictEqual(adopted.totalBytes, FILTER_MIN_TOTAL_BYTES, '不一致时必须以容量文件为准（启动钉住）')
  assert.strictEqual(adopted.perField.pingbibiaoti.chars, 20000, 'perField 也以文件为准（否则两进程闸门不同）')
  assert.strictEqual(adopted.requestBodyMaxBytes, FILTER_MIN_TOTAL_BYTES + 8192, '派生旋钮按文件的 totalBytes 重算')
  assert.ok(adoptWarned.some(line => line.includes('以文件为准')), `必须留一条「以文件为准」的告警：${JSON.stringify(adoptWarned)}`)

  // ③ 显式 XBK_FILTER_SOFT_CAP_BYTES 优先（否则「可覆盖」在第二个进程上失效），并重写容量文件
  const overrideWarned = []
  let overridden
  try {
    console.warn = (...parts) => { overrideWarned.push(parts.join(' ')) }
    overridden = resolveFilterLimits({
      cacheDir: otherDir, env: { [FILTER_SOFT_CAP_ENV]: '1048576' }, readFileSync: fakeProc, statfsSync: fakeStatfs, now: () => 2000000000000
    })
  } finally { console.warn = origWarn }
  assert.strictEqual(overridden.totalBytes, 1048576, '显式覆盖必须压过容量文件里钉住的值')
  assert.strictEqual(JSON.parse(fs.readFileSync(otherPath, 'utf8')).totalBytes, 1048576, '覆盖后必须重写容量文件（下一个进程跟着改）')
  assert.ok(overrideWarned.some(line => line.includes('以显式覆盖为准')), `必须说明为何忽略文件里的值：${JSON.stringify(overrideWarned)}`)

  // ④ 缓存目录也可以只从环境变量来（生产走的就是这条：systemd 注入 XBK_CACHE_DIR）——
  // 容量文件必须落在同一个目录，console 与 worker 才可能读到同一份。
  const envDir = makeDir()
  const savedWarn = console.warn
  try {
    console.warn = () => {}
    resolveFilterLimits({ env: { [FILTER_CACHE_DIR_ENV]: envDir }, readFileSync: fakeProc, statfsSync: fakeStatfs, now: () => 2100000000000 })
  } finally { console.warn = savedWarn }
  const envCap = readTextAndStat(path.join(envDir, FILTER_CAPACITY_FILE))
  assert.ok(envCap.stat.isFile() && envCap.text.length > 0,
    'XBK_CACHE_DIR 必须决定容量文件位置（否则两边各写一份、预算悄悄分叉）')
})

test('F4 容量文件换代：F3 的 schema 1 文件必须判非法并重写成当前默认（否则升级后仍钉着 512 KiB）', () => {
  const dir = makeDir()
  const capacityPath = path.join(dir, FILTER_CAPACITY_FILE)
  // F3 形态：schema 1 + 512 KiB + softCapBytes 524288（升级前本机盘上就是这一份）
  const legacy = {
    schema: 1,
    totalBytes: TEST_SOFT_CAP_BYTES,
    perField: Object.fromEntries(FILTER_RULE_FIELDS.map(field => [field, { chars: 80000 }])),
    mainChars: 80000,
    source: 'probe',
    degraded: false,
    softCapBytes: TEST_SOFT_CAP_BYTES,
    at: 1700000000000
  }
  fs.writeFileSync(capacityPath, JSON.stringify(legacy), { mode: 0o600 })
  assert.strictEqual(readCapacityFile(capacityPath), null, '旧 schema 必须不再被接受（换代标记）')
  const fakeProc = (filePath) => {
    const target = String(filePath)
    if (target === '/proc/meminfo') return 'MemAvailable: 460800 kB\n'
    throw new Error('ENOENT ' + target)
  }
  const origWarn = console.warn
  let resolved
  try {
    console.warn = () => {}
    resolved = resolveFilterLimits({
      cacheDir: dir, env: {}, readFileSync: fakeProc, statfsSync: () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }), now: () => 1950000000000
    })
  } finally { console.warn = origWarn }
  assert.strictEqual(resolved.totalBytes, FILTER_DEFAULT_SOFT_CAP_BYTES,
    '旧文件必须被忽略、按新默认（1 MiB）重算 —— 沿用 512 KiB 等于 F4 在这台机器上没生效')
  assert.strictEqual(resolved.perField.pingbibiaoti.chars, FILTER_MAIN_CHARS_MAX)
  const rewritten = JSON.parse(fs.readFileSync(capacityPath, 'utf8'))
  assert.strictEqual(rewritten.schema, FILTER_CAPACITY_SCHEMA, '必须重写成当前 schema')
  assert.strictEqual(rewritten.totalBytes, FILTER_DEFAULT_SOFT_CAP_BYTES)
  assert.strictEqual(rewritten.at, 1950000000000, '重写后 at 前进到本次钉住的时间点')
  assert.strictEqual(readCapacityFile(capacityPath).totalBytes, FILTER_DEFAULT_SOFT_CAP_BYTES)
  // 显式覆盖仍然优先：旧 schema + XBK_FILTER_SOFT_CAP_BYTES=524288 时用户的选择不被 F4 抬走
  const pinnedDir = makeDir()
  fs.writeFileSync(path.join(pinnedDir, FILTER_CAPACITY_FILE), JSON.stringify(legacy), { mode: 0o600 })
  const pinned = resolveFilterLimits({
    cacheDir: pinnedDir,
    env: { [FILTER_SOFT_CAP_ENV]: String(TEST_SOFT_CAP_BYTES) },
    readFileSync: fakeProc,
    statfsSync: () => ({ bavail: 4 * 1024 * 1024, bsize: 4096 }),
    now: () => 1960000000000
  })
  assert.strictEqual(pinned.totalBytes, TEST_SOFT_CAP_BYTES, '显式覆盖的机器仍停在 512 KiB（默认值不等于强制）')
  assert.strictEqual(pinned.perField.pingbibiaoti.chars, 80000)
})

test('F3 加载期产出的 FILTER_LIMITS 自洽：两主字段、全字段写满 ≤ totalBytes−32、读写两旋钮分道', () => {
  const writeTotal = FILTER_RULE_FIELDS.reduce((sum, field) => sum + FILTER_LIMITS.perField[field].chars, 0)
  assert.ok(writeTotal > 0)
  // 主字段必须是两个、且严格大于其它字段（不是「所有字段同值 16000」的旧形状）
  for (const field of FILTER_MAIN_FIELDS) {
    assert.ok(FILTER_LIMITS.perField[field].chars > FILTER_LIMITS.perField.pingbifenlei.chars,
      `主字段 ${field} 的写预算必须大于小字段`)
  }
  // 读端下限：存量小字段（16,000）不得被判 corrupt
  for (const field of FILTER_RULE_FIELDS) {
    assert.ok(readFieldMaxLen(field) >= FILTER_FIELD_MAX_LEN, `${field} 的读上限不得低于今日常量`)
    assert.ok(readFieldMaxLen(field) >= FILTER_LIMITS.perField[field].chars, `${field} 的读上限不得低于写预算`)
  }
  assert.strictEqual(FILTER_LIMITS.requestBodyMaxBytes, FILTER_LIMITS.totalBytes + 8192, '请求体 = 整份 + 8192')
  assert.ok(FILTER_LIMITS.source === 'probe' || FILTER_LIMITS.source === 'fallback', `source 只能是 probe/fallback：${FILTER_LIMITS.source}`)
  assert.strictEqual(typeof FILTER_LIMITS.degraded, 'boolean')
  // FILTER_LIMITS 是冻结的：任何闸门若就地改表都会在这里炸
  assert.strictEqual(Object.isFrozen(FILTER_LIMITS), true)
  assert.strictEqual(Object.isFrozen(FILTER_LIMITS.perField), true)
  assert.strictEqual(Object.isFrozen(FILTER_LIMITS.fieldMaxLen), true)
})

test('F3 加载期只探测一次并钉住：保存路径 0 次 /proc 重探测、fieldMaxLenOf 恒为冻结快照', () => {
  // 判据：预算在 require 时探测一次后钉住（FILTER_LIMITS）。之后的保存校验与读盘都**不得**
  // 重新探 /proc —— 实测 MemAvailable 4 分钟内摆动 18%，保存路径若重算，同一份规则会在两次
  // 请求间被换一套上限。
  // 桩必须打在真实入口上：xbk_filter_store.js 的探测默认参数是 fs.readFileSync / fs.statfsSync
  // 的**调用时**属性查找，故替换 fs 上的同名函数即可覆盖真实代码路径（下面用正向对照证明）。
  const realReadFileSync = fs.readFileSync
  const realStatfsSync = typeof fs.statfsSync === 'function' ? fs.statfsSync : null
  const procReads = []
  let statfsCalls = 0
  const snapshotBefore = Object.fromEntries(FILTER_RULE_FIELDS.map(field => [field, FILTER_LIMITS.fieldMaxLen[field]]))
  const limitsBefore = { totalBytes: FILTER_LIMITS.totalBytes, readMaxBytes: FILTER_LIMITS.readMaxBytes }
  const wanted = { schema: 1, revision: 3, filter: { pingbibiaoti: '保存路径', pingbitime: '5' } }
  let saveResult
  let loaded
  try {
    fs.readFileSync = function (target, ...rest) {
      const name = String(target)
      if (name.startsWith('/proc/') || name.startsWith('/sys/fs/cgroup')) procReads.push(name)
      return realReadFileSync.call(this, target, ...rest)
    }
    fs.statfsSync = function (...args) {
      statfsCalls += 1
      return realStatfsSync ? realStatfsSync.apply(this, args) : { bavail: 1, bsize: 4096 }
    }
    saveResult = validateFilterRules(wanted, deps)
    const dir = makeDir()
    loaded = loadFilterRules({ cacheDir: dir, defaults: DEFAULTS, keyword: {} })
  } finally {
    fs.readFileSync = realReadFileSync
    if (realStatfsSync) fs.statfsSync = realStatfsSync
    else delete fs.statfsSync
  }
  assert.strictEqual(saveResult.ok, true, `前置：保存入参必须合法：${JSON.stringify(saveResult.errors)}`)
  assert.strictEqual(loaded.source, 'default', '前置：空缓存目录按默认值加载')
  assert.deepStrictEqual(procReads, [], `保存校验与读盘期间不得再探 /proc|/sys/fs/cgroup，实得 ${JSON.stringify(procReads)}`)
  assert.strictEqual(statfsCalls, 0, `保存路径不得重探磁盘余量（statfsSync 调用 ${statfsCalls} 次）`)

  // 单字段上限恒等于加载期冻结快照（不是「每次按当前资源重算」）：值不得漂移
  for (const field of FILTER_RULE_FIELDS) {
    // fieldMaxLenOf 的实现就是读 FILTER_LIMITS.fieldMaxLen，所以「fieldMaxLenOf === FILTER_LIMITS」
    // 与「FILTER_LIMITS === snapshot」都是同源恒真（前者恒真、后者与上一行重复），已删除；
    // 剩下的 fieldMaxLenOf(field) === snapshotBefore[field] 才是「保存/读盘后不受影响」的有效检测。
    assert.strictEqual(fieldMaxLenOf(field), snapshotBefore[field], `${field} 的单字段上限必须等于加载期快照`)
    assert.strictEqual(readFieldMaxLen(field), Math.max(FILTER_FIELD_MAX_LEN, snapshotBefore[field]))
  }
  // 未知字段返回 0（拒绝），绝不回落成「无限」；读端按今日常量兜底
  assert.strictEqual(fieldMaxLenOf('__not_a_field__'), 0, '未知字段上限必须是 0（拒绝写入）')
  assert.strictEqual(readFieldMaxLen('__not_a_field__'), FILTER_FIELD_MAX_LEN)
  assert.deepStrictEqual(
    { totalBytes: FILTER_LIMITS.totalBytes, readMaxBytes: FILTER_LIMITS.readMaxBytes },
    limitsBefore,
    '整份预算也必须是加载期钉住的值（保存路径不重算）'
  )

  // 正向对照：同一个桩在真实探测链上必须计数 > 0——否则上面的 0 只是「桩没接上真实入口」。
  // resolveFilterLimits 只在模块加载跑一次，这里显式再调一次（cacheDir/env 都为空 ⇒ 不写容量文件）。
  const realWarn = console.warn
  let procReadsSeenByControl = 0
  try {
    fs.readFileSync = function (target, ...rest) {
      const name = String(target)
      if (name.startsWith('/proc/') || name.startsWith('/sys/fs/cgroup')) procReadsSeenByControl += 1
      return realReadFileSync.call(this, target, ...rest)
    }
    console.warn = () => {}
    resolveFilterLimits({ cacheDir: '', env: {} })
  } finally {
    fs.readFileSync = realReadFileSync
    console.warn = realWarn
  }
  assert.ok(procReadsSeenByControl > 0,
    '正向对照：桩必须能截到真实探测链的 /proc 读取（0 次说明桩没覆盖真实入口，上面的 0 次不算数）')
})

// ===== 路径 helper =====

test('filterRulesPaths 固定文件名与备份名，备份 revision 防路径穿越', () => {
  const base = path.join(tmp, 'paths-base')
  const paths = filterRulesPaths(base)
  assert.strictEqual(paths.file, path.join(base, 'filter-rules.json'))
  assert.strictEqual(paths.applied, path.join(base, 'filter-rules.applied.json'))
  assert.strictEqual(paths.audit, path.join(base, 'filter-rules.audit.ndjson'))
  assert.strictEqual(paths.draft, path.join(base, 'filter-rules.draft.json'))
  assert.strictEqual(paths.lock, path.join(base, 'filter-rules.lock'))
  assert.strictEqual(paths.backupFor(7), path.join(base, 'filter-rules.bak.7.json'))
  assert.strictEqual(paths.backupFor(0), path.join(base, 'filter-rules.bak.0.json'))
  for (const bad of ['../../evil', -3, 1.5, null, '7']) {
    const backup = paths.backupFor(bad)
    assert.strictEqual(backup, path.join(base, 'filter-rules.bak.0.json'), `非法 revision ${String(bad)} 必须归 0`)
    assert.strictEqual(path.dirname(backup), base, '备份路径不得逃出 cacheDir')
  }
})

// ── 临时屏蔽词（TTL）：形状/写校验、过期剔除、缓存到期重载、LKG/applied 包装 ──
const TTL_T0 = 1_800_000_000_000
const ttlEntry = (line, expiresAt, field = 'pingbibiaoti', createdAt = TTL_T0 - 1000) => ({ field, line, createdAt, expiresAt })

test('TTL：validateTtl 拒绝非法形状/字段/行/时间/重复/数量上限，且对写窗口/永久行冲突把关', () => {
  const now = TTL_T0
  const good = ttlEntry('临时词', now + 24 * 3600 * 1000)
  assert.strictEqual(validateTtl({ schema: 1, entries: [good] }, { forWrite: false, now }).ok, true)
  const badCodes = (raw, opts = {}) => {
    const r = validateTtl(raw, { ...opts, now })
    assert.strictEqual(r.ok, false, `应拒绝：${JSON.stringify(raw)}`)
    return r.errors.map((e) => e.code)
  }
  assert.ok(badCodes(null).includes('invalid_ttl'))
  assert.ok(badCodes([]).includes('invalid_ttl'))
  assert.ok(badCodes({ schema: 2, entries: [] }).includes('invalid_ttl_schema'))
  assert.ok(badCodes({ schema: 1, entries: [], extra: 1 }).includes('unknown_ttl_key'))
  assert.ok(badCodes({ schema: 1, entries: 'x' }).includes('invalid_ttl_entries'))
  assert.ok(badCodes({ schema: 1, entries: [good, { ...good, extra: 1 }] }).includes('unknown_ttl_entry_key'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, field: 'nope' }] }).includes('invalid_ttl_field'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, line: 123 }] }).includes('invalid_ttl_line'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, line: '   ' }] }).includes('ttl_line_empty'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, line: 'a\nb' }] }).includes('ttl_line_multiline'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, line: 'a<br>b' }] }).includes('ttl_line_multiline'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, line: 'a\u0001b' }] }).includes('ttl_line_control_char'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, line: 'x'.repeat(FILTER_TTL_LINE_MAX_LEN + 1) }] }).includes('ttl_line_too_long'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, createdAt: 'x' }] }).includes('invalid_ttl_created_at'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, expiresAt: 0 }] }).includes('invalid_ttl_expires_at'))
  assert.ok(badCodes({ schema: 1, entries: [{ ...good, expiresAt: good.createdAt }] }).includes('ttl_invalid_window'))
  assert.ok(badCodes({ schema: 1, entries: [good, { ...good, line: ' 临时词 ' }] }).includes('duplicate_ttl_entry'))
  // 条数上限（每条唯一行）
  const many = Array.from({ length: FILTER_TTL_MAX_ENTRIES + 1 }, (_, i) => ttlEntry(`词${i}`, now + 2 * 3600 * 1000))
  assert.ok(badCodes({ schema: 1, entries: many }).includes('too_many_ttl_entries'))
  // 写窗口：新条目必须 1h..365d；读路径（forWrite:false）不查
  const soon = ttlEntry('太短', now + FILTER_TTL_MIN_MS - 1)
  const far = ttlEntry('太长', now + FILTER_TTL_MAX_MS + 1)
  assert.ok(badCodes({ schema: 1, entries: [soon] }, { forWrite: true }).includes('ttl_expires_too_soon'))
  assert.ok(badCodes({ schema: 1, entries: [far] }, { forWrite: true }).includes('ttl_expires_too_far'))
  assert.strictEqual(validateTtl({ schema: 1, entries: [{ ...soon, expiresAt: now - 1 }] }, { forWrite: false, now }).ok, true,
    '读路径允许已过期条目（由 applyTtl/reconcile 清理）')
  // 与旧记录完全一致 ⇒ 豁免写窗口（原样回传快过期/已过期条目）
  const prevTtl = { schema: 1, entries: [{ ...soon, expiresAt: now + 1000 }] }
  assert.strictEqual(validateTtl({ schema: 1, entries: [{ ...soon, expiresAt: now + 1000 }] }, {
    forWrite: true, now, previousTtl: prevTtl, previousFilter: { pingbibiaoti: '太短' }
  }).ok, true, '完全一致的旧条目豁免窗口/永久冲突（否则编辑其他字段回传就保存不了）')
  // 同词已是永久行（previousFilter 有、previousTtl 无）⇒ 拒绝加为临时
  const permErr = badCodes({ schema: 1, entries: [good] }, {
    forWrite: true, previousFilter: { pingbibiaoti: '临时词' }, previousTtl: emptyTtl()
  })
  assert.ok(permErr.includes('ttl_line_already_permanent'))
  assert.strictEqual(FILTER_TTL_SCHEMA, 1)
})

test('TTL：addTtlEntry 只延长 expiresAt（max），不重复加记录，非法输入返回错误不抛', () => {
  const now = TTL_T0
  const exp1 = now + 2 * 3600 * 1000
  const exp2 = now + 5 * 3600 * 1000
  const first = addTtlEntry(emptyTtl(), ttlEntry('  延长词 ', exp1), { now })
  assert.strictEqual(first.ok, true)
  assert.strictEqual(first.added, true)
  assert.strictEqual(first.extended, false)
  assert.strictEqual(first.ttl.entries.length, 1)
  assert.strictEqual(first.ttl.entries[0].line, '延长词', '行文本按 trim 规范化存储')
  const unchanged = addTtlEntry(first.ttl, ttlEntry('延长词', exp1 - 1000), { now })
  assert.strictEqual(unchanged.ok, true)
  assert.strictEqual(unchanged.extended, false)
  assert.strictEqual(unchanged.ttl.entries.length, 1)
  assert.strictEqual(unchanged.ttl.entries[0].expiresAt, exp1, '更短/相等不缩短现有到期时间')
  const extended = addTtlEntry(first.ttl, { ...ttlEntry('延长词', exp2), createdAt: now }, { now })
  assert.strictEqual(extended.ok, true)
  assert.strictEqual(extended.extended, true)
  assert.strictEqual(extended.ttl.entries[0].expiresAt, exp2)
  assert.strictEqual(extended.ttl.entries[0].createdAt, TTL_T0 - 1000, '续期保留原 createdAt')
  const rejected = addTtlEntry(emptyTtl(), ttlEntry('太短', now + 10), { now })
  assert.strictEqual(rejected.ok, false)
  assert.ok(rejected.errors.some((e) => e.code === 'ttl_expires_too_soon'))
  assert.strictEqual(addTtlEntry(emptyTtl(), null, { now }).ok, false)
})

test('TTL：validateFilterRules 在编译前剔除过期行；显式/省略 ttl、reconcile、永久冲突与旧行为不变', () => {
  const now = TTL_T0
  const futureA = now + 2 * 3600 * 1000
  const futureB = now + 5 * 3600 * 1000
  // 1) 旧文件无 ttl：逐字不变，返回空 ttl
  const plain = validateFilterRules({ schema: 1, revision: 0, filter: { pingbibiaoti: '普通词' } }, deps, { now })
  assert.strictEqual(plain.ok, true)
  assert.strictEqual(plain.value.pingbibiaoti, '普通词')
  assert.deepStrictEqual(plain.ttl, emptyTtl())
  // 2) 过期行即使正则非法也必须在 compile 之前被剔除（否则会被判 invalid_value_regex/corrupt）
  const expiryInput = {
    schema: 1,
    filter: { pingbibiaoti: '过期(\n保留词', pingbineirong: 'x' },
    ttl: { schema: 1, entries: [ttlEntry('过期(', now - 1), ttlEntry('保留词', futureA)] }
  }
  const expiredResult = validateFilterRules(expiryInput, deps, { now, trustedTtl: true })
  assert.strictEqual(expiredResult.ok, true, JSON.stringify(expiredResult.errors))
  assert.strictEqual(expiredResult.value.pingbibiaoti, '保留词', '过期行已在 validate/compile 前剔除')
  assert.deepStrictEqual(expiredResult.ttl.entries.map((e) => e.line), ['保留词'], '过期记录被 reconcile 丢弃')
  // 同一输入在过期前必须走编译并因非法正则被拒绝（证明剔除确实发生在编译前，而不是根本没校验）
  const activeBad = validateFilterRules({
    schema: 1,
    filter: { pingbibiaoti: '未过期(' },
    ttl: { schema: 1, entries: [ttlEntry('未过期(', futureA)] }
  }, deps, { now })
  assert.strictEqual(activeBad.ok, false)
  assert.ok(activeBad.errors.some((e) => e.code === 'invalid_value_regex'))
  // 3) 写路径：新条目窗口/永久冲突
  const input = {
    schema: 1,
    filter: { pingbibiaoti: '永久K\n临时A\n临时B' },
    ttl: { schema: 1, entries: [ttlEntry('临时A', futureA), ttlEntry('临时B', futureB)] }
  }
  const saved = validateFilterRules(input, deps, { now })
  assert.strictEqual(saved.ok, true, JSON.stringify(saved.errors))
  assert.deepStrictEqual(saved.ttl.entries.map((e) => e.line), ['临时A', '临时B'])
  assert.strictEqual(saved.value.pingbibiaoti, '永久K\n临时A\n临时B')
  const conflict = validateFilterRules({
    schema: 1,
    filter: { pingbibiaoti: '永久K' },
    ttl: { schema: 1, entries: [ttlEntry('永久K', futureA)] }
  }, deps, { now, previousFilter: { pingbibiaoti: '永久K' }, previousTtl: emptyTtl() })
  assert.strictEqual(conflict.ok, false)
  assert.ok(conflict.errors.some((e) => e.code === 'ttl_line_already_permanent'))
  // 3b) 显式 ttl 的新条目必须同时写进提交的 filter 对应字段；历史同 key 条目缺行仍按 reconcile 静默丢弃
  const missingLine = validateFilterRules({
    schema: 1,
    filter: { pingbibiaoti: '永久K' },
    ttl: { schema: 1, entries: [ttlEntry('新临时', futureA)] }
  }, deps, { now, previousFilter: { pingbibiaoti: '永久K' }, previousTtl: emptyTtl() })
  assert.strictEqual(missingLine.ok, false, '新 ttl 条目缺行不得静默 200')
  const missingErr = missingLine.errors.find((e) => e.code === 'ttl_line_missing')
  assert.ok(missingErr, JSON.stringify(missingLine.errors))
  assert.strictEqual(missingErr.field, 'ttl')
  const historicalMissing = validateFilterRules({
    schema: 1,
    filter: { pingbibiaoti: '永久K' },
    ttl: { schema: 1, entries: [ttlEntry('旧临时', futureA)] }
  }, deps, {
    now,
    previousTtl: { schema: 1, entries: [ttlEntry('旧临时', futureA)] },
    previousFilter: { pingbibiaoti: '永久K\n旧临时' }
  })
  assert.strictEqual(historicalMissing.ok, true, JSON.stringify(historicalMissing.errors))
  assert.strictEqual(historicalMissing.value.pingbibiaoti, '永久K')
  assert.deepStrictEqual(historicalMissing.ttl.entries, [], '历史条目缺行按 reconcile 静默丢弃')
  // 3c) 显式 ttl 省略上一代已过期记录、但 filter 仍带旧行 ⇒ 强制剔除，不得复活成永久
  const resurrect = validateFilterRules({
    schema: 1,
    filter: { pingbibiaoti: '永久K\n临时A' },
    ttl: { schema: 1, entries: [] }
  }, deps, {
    now: futureA + 1,
    previousTtl: { schema: 1, entries: [ttlEntry('临时A', futureA)] },
    previousFilter: { pingbibiaoti: '永久K\n临时A' }
  })
  assert.strictEqual(resurrect.ok, true, JSON.stringify(resurrect.errors))
  assert.strictEqual(resurrect.value.pingbibiaoti, '永久K', '已过期未清理的行不得被显式 ttl 保存复活成永久')
  assert.deepStrictEqual(resurrect.ttl.entries, [])
  // 同一上一代过期记录若本次以未来 expiresAt 续期，则保留该行
  const renewedExpired = validateFilterRules({
    schema: 1,
    filter: { pingbibiaoti: '永久K\n临时A' },
    ttl: { schema: 1, entries: [{ ...ttlEntry('临时A', futureB), createdAt: futureA + 1 }] }
  }, deps, {
    now: futureA + 1,
    previousTtl: { schema: 1, entries: [ttlEntry('临时A', futureA)] },
    previousFilter: { pingbibiaoti: '永久K\n临时A' }
  })
  assert.strictEqual(renewedExpired.ok, true, JSON.stringify(renewedExpired.errors))
  assert.strictEqual(renewedExpired.value.pingbibiaoti, '永久K\n临时A', '未来 expiresAt 续期必须保留行')
  assert.deepStrictEqual(renewedExpired.ttl.entries.map((e) => e.line), ['临时A'])
  // 4) 省略 ttl：继承旧记录并在当前时间 reconcile（A 到期被剔除，孤儿记录丢弃）
  const inherited = validateFilterRules({ schema: 1, filter: { pingbibiaoti: '永久K\n临时A\n临时B' } }, deps, {
    now: futureA + 1,
    inheritedTtl: { schema: 1, entries: [ttlEntry('临时A', futureA), ttlEntry('临时B', futureB), ttlEntry('幽灵词', futureB)] }
  })
  assert.strictEqual(inherited.ok, true, JSON.stringify(inherited.errors))
  assert.strictEqual(inherited.value.pingbibiaoti, '永久K\n临时B', '到期行剔除')
  assert.deepStrictEqual(inherited.ttl.entries.map((e) => e.line), ['临时B'], '孤儿记录丢弃')
  // 5) 显式 ttl 原子替换：没列进新 ttl 的旧临时行成为永久行（不再受旧记录管理）
  const replaced = validateFilterRules(input, deps, {
    now,
    previousTtl: { schema: 1, entries: [ttlEntry('临时A', futureA), ttlEntry('临时B', futureB)] },
    previousFilter: { pingbibiaoti: '永久K\n临时A\n临时B' }
  })
  assert.strictEqual(replaced.ok, true, JSON.stringify(replaced.errors))
  assert.deepStrictEqual(replaced.ttl.entries.map((e) => e.line), ['临时A', '临时B'])
  const replacedNoA = validateFilterRules({
    schema: 1,
    filter: input.filter,
    ttl: { schema: 1, entries: [ttlEntry('临时B', futureB)] }
  }, deps, { now, previousTtl: { schema: 1, entries: [ttlEntry('临时A', futureA), ttlEntry('临时B', futureB)] } })
  assert.strictEqual(replacedNoA.ok, true, JSON.stringify(replacedNoA.errors))
  assert.strictEqual(replacedNoA.value.pingbibiaoti, '永久K\n临时A\n临时B')
  assert.deepStrictEqual(replacedNoA.ttl.entries.map((e) => e.line), ['临时B'])
  // 省略/显式 ttl 的冲突判定：上一代 filter 里是临时行的，才能继续做临时行
  const inheritedTtlFromPrev = validateFilterRules({ schema: 1, filter: { pingbibiaoti: '临时B' } }, deps, {
    now,
    inheritedTtl: { schema: 1, entries: [ttlEntry('临时B', futureB)] },
    previousFilter: { pingbibiaoti: '临时B' },
    previousTtl: { schema: 1, entries: [ttlEntry('临时B', futureB)] }
  })
  assert.strictEqual(inheritedTtlFromPrev.ok, true, JSON.stringify(inheritedTtlFromPrev.errors))
  // 6) 纯 TTL 合并口径：effective 剔除过期行、hash 口径剔除全部 TTL 管理行
  const merged = mergeActiveFilterWithTtl({
    defaults: {},
    keyword: {},
    override: { pingbibiaoti: '永久K\n临时A\n临时B' },
    ttl: { schema: 1, entries: [ttlEntry('临时A', now - 1), ttlEntry('临时B', futureA)] },
    now
  })
  assert.strictEqual(merged.filter.pingbibiaoti, '永久K\n临时B')
  assert.strictEqual(merged.filterForHash.pingbibiaoti, '永久K')
  assert.strictEqual(merged.nextExpiryMs, futureA)
  assert.deepStrictEqual(merged.ttlStats, { entries: 2, active: 1, expired: 1 })
  assert.strictEqual(merged.ttl.entries.length, 2, 'active.ttl 保留文件里的全部记录（含过期）供读面/sweep')
  const rec = reconcileTtl({ schema: 1, entries: [ttlEntry('在', futureA), ttlEntry('不在', futureA)] }, { pingbibiaoti: '在' })
  assert.deepStrictEqual(rec.entries.map((e) => e.line), ['在'])
  const applied = applyTtl({ pingbibiaoti: '在\n去' }, { schema: 1, entries: [ttlEntry('去', now - 1)] }, now)
  assert.strictEqual(applied.filter.pingbibiaoti, '在')
  assert.strictEqual(applied.filterForHash.pingbibiaoti, '在')
})

test('TTL 纳入整份字节预算：filter 未超但加 ttl 后超 acceptMaxBytes ⇒ too_large', () => {
  const now = TTL_T0
  const lineLen = FILTER_TTL_LINE_MAX_LEN - 6
  const lines = Array.from({ length: 40 }, (_, i) => '\ud800'.repeat(lineLen) + String(i).padStart(4, '0'))
  const filter = { pingbibiaoti: lines.join('\n') }
  assert.ok(filter.pingbibiaoti.length <= writeCharsOf('pingbibiaoti'), `夹具字段长度 ${filter.pingbibiaoti.length} 必须在写预算内`)
  const ttl = { schema: 1, entries: lines.map((line) => ttlEntry(line, now + 24 * 3600 * 1000, 'pingbibiaoti', now)) }
  const filterOnly = validateFilterRules({ schema: 1, filter }, deps, { now })
  assert.strictEqual(filterOnly.ok, true, `不带 ttl 时同一 filter 必须仍能保存：${JSON.stringify(filterOnly.errors)}`)
  const withTtl = validateFilterRules({ schema: 1, filter, ttl }, deps, { now })
  assert.strictEqual(withTtl.ok, false, 'ttl 条目必须计入 gate5 整份字节预算')
  const err = withTtl.errors.find((e) => e.code === 'too_large')
  assert.ok(err, JSON.stringify(withTtl.errors))
  assert.strictEqual(err.limit, SAVE_ACCEPT_MAX_BYTES)
  assert.ok(err.actual > err.limit)
})

test('TTL：删行保留 <br>/CRLF 分隔符；新增 TTL 行不改变 filterForHash 文本', () => {
  const now = TTL_T0
  const future = now + 2 * 3600 * 1000
  const expired = now - 1
  const br = applyTtl({ pingbibiaoti: '永久1<br>临时A<br>永久2' }, { schema: 1, entries: [ttlEntry('临时A', expired)] }, now)
  assert.strictEqual(br.filter.pingbibiaoti, '永久1<br>永久2', '<br> 分隔符不得被归一成 \\n')
  assert.strictEqual(br.filterForHash.pingbibiaoti, '永久1<br>永久2')
  const crlf = applyTtl({ pingbibiaoti: '永久1\r\n临时A\r\n永久2' }, { schema: 1, entries: [ttlEntry('临时A', expired)] }, now)
  assert.strictEqual(crlf.filter.pingbibiaoti, '永久1\r\n永久2', 'CRLF 分隔符不得被归一成 \\n')
  assert.strictEqual(crlf.filterForHash.pingbibiaoti, '永久1\r\n永久2')
  const brBefore = applyTtl({ pingbibiaoti: '永久1<br>永久2' }, emptyTtl(), now)
  const brAfter = applyTtl({ pingbibiaoti: '永久1<br>永久2<br>临时B' }, { schema: 1, entries: [ttlEntry('临时B', future)] }, now)
  assert.strictEqual(brAfter.filterForHash.pingbibiaoti, brBefore.filterForHash.pingbibiaoti, '新增 TTL 行不得改变 hash 口径文本（<br>）')
  const crlfBefore = applyTtl({ pingbibiaoti: '永久1\r\n永久2' }, emptyTtl(), now)
  const crlfAfter = applyTtl({ pingbibiaoti: '永久1\r\n永久2\r\n临时B' }, { schema: 1, entries: [ttlEntry('临时B', future)] }, now)
  assert.strictEqual(crlfAfter.filterForHash.pingbibiaoti, crlfBefore.filterForHash.pingbibiaoti, '新增 TTL 行不得改变 hash 口径文本（CRLF）')
})

test('TTL：loadFilterRules 产出 effective/nextExpiryMs；过期行不参与深校验；LKG/applied 包装与 GET 形状', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const t0 = TTL_T0
  const filter = { pingbibiaoti: '过期(\n永久词' }
  const ttl = { schema: 1, entries: [ttlEntry('过期(', t0), ttlEntry('永久词', t0 + 10 * 86400000)] }
  const rawOnDisk = JSON.stringify({ schema: 1, revision: 3, filter, ttl })
  fs.writeFileSync(paths.file, rawOnDisk, { mode: 0o600 })
  // 预置旧备份/审计哨兵：纯读路径不得改写它们（物理清理只允许 console 写）
  const bakSentinel = JSON.stringify({ schema: 1, revision: 2, filter: { pingbibiaoti: '旧备份' } }) + '\n'
  fs.writeFileSync(paths.backupFor(2), bakSentinel, { mode: 0o600 })
  const auditSentinel = JSON.stringify({ action: 'save', revision: 2 }) + '\n'
  fs.writeFileSync(paths.audit, auditSentinel, { mode: 0o600 })
  const dirBefore = fs.readdirSync(dir).sort()
  const loaded = loadFilterRules({ cacheDir: dir, defaults: {}, keyword: {}, deps, now: t0, persistLastGood: false })
  // 读路径不得写盘：覆盖文件字节/revision/ttl 键、既有备份/审计内容、目录（备份/审计/LKG）均不变
  assert.strictEqual(sha256File(paths.file), sha256Text(rawOnDisk), 'loadFilterRules 读路径不得改写 filter-rules.json')
  assert.strictEqual(sha256File(paths.backupFor(2)), sha256Text(bakSentinel), 'loadFilterRules 读路径不得改写既有备份')
  assert.strictEqual(sha256File(paths.audit), sha256Text(auditSentinel), 'loadFilterRules 读路径不得改写既有审计')
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), dirBefore, '读路径不得新增备份/审计/LKG 文件')
  const mergedOnly = mergeActiveFilterWithTtl({ defaults: {}, keyword: {}, override: filter, ttl, now: t0 })
  assert.strictEqual(mergedOnly.filter.pingbibiaoti, '永久词')
  assert.strictEqual(sha256File(paths.file), sha256Text(rawOnDisk), 'mergeActiveFilterWithTtl 不得写盘')
  assert.strictEqual(sha256File(paths.backupFor(2)), sha256Text(bakSentinel), 'mergeActiveFilterWithTtl 不得改写既有备份')
  assert.strictEqual(sha256File(paths.audit), sha256Text(auditSentinel), 'mergeActiveFilterWithTtl 不得改写既有审计')
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), dirBefore)
  assert.strictEqual(loaded.source, 'override')
  assert.strictEqual(loaded.degraded, false, '过期行必须在深校验/编译前剔除（否则非法正则会让整份判 corrupt）')
  assert.strictEqual(loaded.filter.pingbibiaoti, '永久词', 'effective 供匹配：过期行已剔除')
  assert.strictEqual(loaded.filterForHash.pingbibiaoti, '', 'hash 口径剔除全部 TTL 管理行')
  assert.strictEqual(loaded.nextExpiryMs, t0 + 10 * 86400000)
  assert.deepStrictEqual(loaded.ttlStats, { entries: 2, active: 1, expired: 1 })
  assert.strictEqual(loaded.ttl.entries.length, 2, 'active.ttl 保留全部记录（sweep 需要看到过期记录）')
  const payload = buildFilterGetPayload({
    loaded,
    appliedRead: { status: 'missing' },
    auditChain: { ok: true, entries: 0, brokenAt: null },
    serverNow: t0 + 123
  })
  assert.strictEqual(payload.ttl.serverNow, t0 + 123)
  assert.strictEqual(payload.ttl.entries.length, 2)
  assert.deepStrictEqual(payload.ttl.entries[0], ttlEntry('过期(', t0), 'GET 暴露原始条目字段')
  // LKG：带 ttl 的 hash 校验 + 到期后从 LKG 恢复时立即失效
  const lkg = filterRulesPaths(makeDir()).lastgood
  assert.strictEqual(writeLastGoodFile(lkg, filter, 3, ttl), true)
  const readBack = readLastGood(lkg)
  assert.ok(readBack)
  assert.deepStrictEqual(readBack.ttl.entries.map((e) => e.line), ['过期(', '永久词'])
  // LKG 篡改 ttl 但保留原 hash ⇒ 必须判损坏并走降级（不得把被改的 ttl 当合法 LKG）
  const tamperDir = makeDir()
  const tamperPaths = filterRulesPaths(tamperDir)
  assert.strictEqual(writeLastGoodFile(tamperPaths.lastgood, filter, 3, ttl), true)
  const tampered = JSON.parse(fs.readFileSync(tamperPaths.lastgood, 'utf8'))
  tampered.ttl.entries[0].expiresAt += 1000
  fs.writeFileSync(tamperPaths.lastgood, JSON.stringify(tampered), { mode: 0o600 })
  assert.strictEqual(readLastGood(tamperPaths.lastgood), null, '篡改 LKG ttl 但保留 hash 必须判损坏')
  fs.writeFileSync(tamperPaths.file, '{broken-json', { mode: 0o600 })
  const tamperRecovered = loadFilterRules({ cacheDir: tamperDir, defaults: {}, keyword: {}, deps, now: t0, persistLastGood: false })
  assert.strictEqual(tamperRecovered.source, 'corrupt')
  assert.strictEqual(tamperRecovered.lastGoodUsed, false, '被篡改 ttl 的 LKG 不得作为降级兜底')
  assert.strictEqual(tamperRecovered.filter.pingbibiaoti, '', '被篡改 ttl 的 LKG 不得生效')
  const corruptDir = makeDir()
  const corruptPaths = filterRulesPaths(corruptDir)
  assert.strictEqual(writeLastGoodFile(corruptPaths.lastgood, filter, 3, ttl), true)
  fs.writeFileSync(corruptPaths.file, '{broken-json', { mode: 0o600 })
  const recovered = loadFilterRules({ cacheDir: corruptDir, defaults: {}, keyword: {}, deps, now: t0 + 86400000, persistLastGood: false })
  assert.strictEqual(recovered.source, 'corrupt')
  assert.strictEqual(recovered.lastGoodUsed, true, '持久 LKG 带 ttl 必须能读回')
  assert.strictEqual(recovered.filter.pingbibiaoti, '永久词', 'LKG 里的过期行按当前时间失效（过期词不能被保存/恢复复活成永久）')
  // applied 包装：ttlStats/nextExpiryAt 读写 + 内容一致跳过重写
  const appliedDir = makeDir()
  const appliedPaths = filterRulesPaths(appliedDir)
  const snapFilter = {}
  for (const f of FILTER_RULE_FIELDS) snapFilter[f] = f === 'pingbibiaoti' ? '永久词' : ''
  assert.strictEqual(writeAppliedSnapshot({
    cacheDir: appliedDir,
    filter: snapFilter,
    keyword: { zkt_gjc: '' },
    revision: 4,
    source: 'override',
    hash: 'h1',
    lastGoodUsed: false,
    ttlStats: { entries: 2, active: 1, expired: 1 },
    nextExpiryAt: t0 + 60 * 1000
  }), true)
  const snap = readAppliedSnapshot(appliedDir)
  assert.strictEqual(snap.status, 'ok', JSON.stringify(snap))
  assert.deepStrictEqual(snap.snapshot.ttlStats, { entries: 2, active: 1, expired: 1 })
  assert.strictEqual(snap.snapshot.nextExpiryAt, t0 + 60 * 1000)
  const beforeText = fs.readFileSync(appliedPaths.applied, 'utf8')
  assert.strictEqual(writeAppliedSnapshot({
    cacheDir: appliedDir,
    filter: snapFilter,
    keyword: { zkt_gjc: '' },
    revision: 4,
    source: 'override',
    hash: 'h1',
    lastGoodUsed: false,
    ttlStats: { entries: 2, active: 1, expired: 1 },
    nextExpiryAt: t0 + 60 * 1000
  }), true)
  assert.strictEqual(fs.readFileSync(appliedPaths.applied, 'utf8'), beforeText, '内容一致必须跳过重写（appliedAt 不变）')
  assert.strictEqual(writeAppliedSnapshot({
    cacheDir: appliedDir,
    filter: snapFilter,
    keyword: { zkt_gjc: '' },
    revision: 4,
    source: 'override',
    hash: 'h1',
    lastGoodUsed: false,
    ttlStats: { entries: 2, active: 0, expired: 2 },
    nextExpiryAt: 0
  }), true)
  const snap2 = readAppliedSnapshot(appliedDir)
  assert.strictEqual(snap2.status, 'ok')
  assert.deepStrictEqual(snap2.snapshot.ttlStats, { entries: 2, active: 0, expired: 2 }, '统计变化必须触发重写')
  assert.strictEqual(snap2.snapshot.nextExpiryAt, undefined)
})

test('TTL：loadFilterRulesCached 到 nextExpiryMs 时即使文件签名不变也强制重载（到期即失效）', () => {
  const dir = makeDir()
  const paths = filterRulesPaths(dir)
  const t0 = TTL_T0
  const expiresAt = t0 + 1000
  fs.writeFileSync(paths.file, JSON.stringify({
    schema: 1,
    revision: 1,
    filter: { pingbibiaoti: '临时C\n永久C' },
    ttl: { schema: 1, entries: [ttlEntry('临时C', expiresAt)] }
  }), { mode: 0o600 })
  const cache = createRulesReuseCache()
  const optBase = { cacheDir: dir, defaults: {}, keyword: {}, deps, persistLastGood: false, cache }
  const opt = (now) => ({ ...optBase, now })
  const first = loadFilterRulesCached(opt(t0))
  assert.strictEqual(first.reused, false)
  assert.strictEqual(first.active.filter.pingbibiaoti, '临时C\n永久C')
  assert.strictEqual(first.active.nextExpiryMs, expiresAt)
  const before = loadFilterRulesCached(opt(expiresAt - 1))
  assert.strictEqual(before.reused, true, '未到期必须复用缓存')
  assert.strictEqual(before.active, first.active)
  const after = loadFilterRulesCached(opt(expiresAt))
  assert.strictEqual(after.reused, false, 'now >= nextExpiryMs 必须强制重载')
  assert.strictEqual(after.active.filter.pingbibiaoti, '永久C', '到期行在重载时剔除')
  assert.strictEqual(after.active.filterForHash.pingbibiaoti, '永久C', 'hash 口径不因到期改变')
  assert.strictEqual(cache.counters.expiredReloads, 1)
  assert.strictEqual(cache.counters.reloaded, 2)
  assert.strictEqual(after.active.ttlStats.expired, 1)
  const again = loadFilterRulesCached(opt(expiresAt + 500))
  assert.strictEqual(again.reused, true, '到期处理后 nextExpiryMs=0，恢复签名复用')
  assert.strictEqual(again.active, after.active)
})

test('TTL：磁盘覆盖文件 ttl 结构非法（field/缺键/entries 非数组）判 corrupt；LKG ttl 形状非法 readLastGood 返回 null', () => {
  const t0 = TTL_T0
  const badTtls = [
    { label: 'field 不在 11 字段内', ttl: { schema: 1, entries: [{ field: 'nope', line: 'x', createdAt: t0, expiresAt: t0 + 3600000 }] } },
    { label: '条目缺 expiresAt', ttl: { schema: 1, entries: [{ field: 'pingbibiaoti', line: 'x', createdAt: t0 }] } },
    { label: 'entries 非数组', ttl: { schema: 1, entries: 'x' } }
  ]
  for (const item of badTtls) {
    const dir = makeDir()
    const paths = filterRulesPaths(dir)
    fs.writeFileSync(paths.file, JSON.stringify({
      schema: 1,
      revision: 2,
      filter: { pingbibiaoti: '覆盖词' },
      ttl: item.ttl
    }), { mode: 0o600 })
    const loaded = loadFilterRules({
      cacheDir: dir, defaults: { pingbibiaoti: '默认词' }, keyword: {}, deps, now: t0, persistLastGood: false
    })
    assert.strictEqual(loaded.source, 'corrupt', `${item.label}：必须判 corrupt`)
    assert.strictEqual(loaded.degraded, true, `${item.label}：必须 degraded`)
    assert.strictEqual(loaded.lastGoodUsed, false, `${item.label}：无 LKG 时不得冒充沿用`)
    assert.strictEqual(loaded.filter.pingbibiaoti, '默认词', `${item.label}：损坏必须回落代码默认`)
    assert.ok(loaded.error && /ttl/.test(loaded.error.message), `${item.label}：错误必须点明 ttl：${JSON.stringify(loaded.error)}`)
  }
  // LKG 里的 ttl 形状非法 ⇒ readLastGood 必须返回 null（不得把坏 ttl 当合法兜底）
  const lkgDir = makeDir()
  const lkgPaths = filterRulesPaths(lkgDir)
  const goodTtl = { schema: 1, entries: [ttlEntry('临时L', t0 + 3600000)] }
  assert.strictEqual(writeLastGoodFile(lkgPaths.lastgood, { pingbibiaoti: '临时L' }, 3, goodTtl), true)
  const baseLkg = JSON.parse(fs.readFileSync(lkgPaths.lastgood, 'utf8'))
  const badLkgTtls = [
    { schema: 1, entries: 'x' },
    { schema: 1, entries: [{ field: 'nope', line: 'x', createdAt: t0, expiresAt: t0 + 1000 }] },
    { schema: 1, entries: [{ field: 'pingbibiaoti', line: 'x' }] }
  ]
  for (const badTtl of badLkgTtls) {
    fs.writeFileSync(lkgPaths.lastgood, JSON.stringify({ ...baseLkg, ttl: badTtl }), { mode: 0o600 })
    assert.strictEqual(readLastGood(lkgPaths.lastgood), null, `LKG ttl 形状非法必须判损坏：${JSON.stringify(badTtl)}`)
  }
  fs.writeFileSync(lkgPaths.lastgood, JSON.stringify(baseLkg), { mode: 0o600 })
  assert.ok(readLastGood(lkgPaths.lastgood), '对照：原样合法的 LKG 必须仍可读')
})

test('TTL：readAppliedSnapshot 拒绝非法 ttlStats/nextExpiryAt；trustedTtl 接受未来超 365d 条目（窗口只在写路径生效）', () => {
  const t0 = TTL_T0
  const dir = makeDir()
  const appliedFile = filterRulesPaths(dir).applied
  const snapFilter = {}
  for (const f of FILTER_RULE_FIELDS) snapFilter[f] = ''
  const baseSnap = {
    schema: 1,
    revision: 1,
    source: 'override',
    hash: 'h1',
    appliedAt: '2026-12-23T00:00:00.000Z',
    lastGoodUsed: false,
    filter: snapFilter,
    keyword: { zkt_gjc: '' }
  }
  const writeSnap = (extra) => fs.writeFileSync(appliedFile, JSON.stringify({ ...baseSnap, ...extra }), { mode: 0o600 })
  const invalidCases = [
    ['entries≠active+expired', { ttlStats: { entries: 3, active: 1, expired: 1 } }],
    ['active 为负', { ttlStats: { entries: 2, active: -1, expired: 3 } }],
    ['expired 为负', { ttlStats: { entries: 1, active: 2, expired: -1 } }],
    ['entries 为 0', { ttlStats: { entries: 0, active: 0, expired: 0 } }],
    ['ttlStats 非对象', { ttlStats: 'x' }],
    ['nextExpiryAt 为 0', { nextExpiryAt: 0 }],
    ['nextExpiryAt 为负', { nextExpiryAt: -5 }],
    ['nextExpiryAt 非整数', { nextExpiryAt: 1.5 }],
    ['nextExpiryAt 为字符串', { nextExpiryAt: '100' }]
  ]
  for (const [label, extra] of invalidCases) {
    writeSnap(extra)
    const got = readAppliedSnapshot(dir)
    assert.strictEqual(got.status, 'invalid', `${label}：必须判 invalid，实际 ${JSON.stringify(got)}`)
    assert.strictEqual(got.error.code, 'invalid_schema')
  }
  writeSnap({ ttlStats: { entries: 2, active: 1, expired: 1 }, nextExpiryAt: t0 })
  const okSnap = readAppliedSnapshot(dir)
  assert.strictEqual(okSnap.status, 'ok', JSON.stringify(okSnap))
  assert.deepStrictEqual(okSnap.snapshot.ttlStats, { entries: 2, active: 1, expired: 1 })
  assert.strictEqual(okSnap.snapshot.nextExpiryAt, t0)

  // trustedTtl（备份/导入/恢复路径）：未来但超过 365d 写窗口的条目必须被接受
  const farExpires = t0 + 400 * 86400000
  const farInput = {
    schema: 1,
    filter: { pingbibiaoti: '临时远' },
    ttl: { schema: 1, entries: [ttlEntry('临时远', farExpires, 'pingbibiaoti', t0)] }
  }
  const trusted = validateFilterRules(farInput, deps, { now: t0, trustedTtl: true })
  assert.strictEqual(trusted.ok, true, `trustedTtl 必须跳过 365d 写窗口：${JSON.stringify(trusted.errors)}`)
  assert.deepStrictEqual(trusted.ttl.entries.map((e) => e.expiresAt), [farExpires])
  // 对照：同一份输入走普通写路径必须被窗口拒绝（证明窗口确实只在写路径生效）
  const writePath = validateFilterRules(farInput, deps, { now: t0 })
  assert.strictEqual(writePath.ok, false)
  assert.ok(writePath.errors.some((e) => e.code === 'ttl_expires_too_far' && e.field === 'ttl'), JSON.stringify(writePath.errors))
})

// C5-023 自测接缝：harness 的「异步用例必须判红」只能在子进程里证明（本进程里注入一条失败用例会
// 直接把整套变红）。探针子进程用 XBK_FILTER_STORE_ASYNC_PROBE=1 注入两条用例，见下方注入块。
if (process.env.XBK_FILTER_STORE_ASYNC_PROBE !== '1') {
  test('harness：返回 Promise 的用例必须当场判红，不得先记通过再在微任务里抛（C5-023，子进程实跑）', () => {
    const probe = spawnSync(process.execPath, [__filename], {
      encoding: 'utf8',
      cwd: __dirname,
      env: { ...process.env, XBK_FILTER_STORE_ASYNC_PROBE: '1' }
    })
    const both = (probe.stdout || '') + (probe.stderr || '')
    assert.strictEqual(probe.status, 1,
      `异步用例必须让探针以 1 退出（实际 ${probe.status}）：` + both.slice(-600))
    assert.match(both, /❌ 💥 探针：异步用例（返回 rejected Promise）/,
      '异步用例必须被 harness 当场记失败并打印 ❌：' + both.slice(-600))
    assert.ok(!both.includes('✅ 💥 探针：异步用例'),
      '异步用例不得被记成通过（旧 harness 先 pass++ 再让 Promise 在微任务里抛）：' + both.slice(-600))
    assert.ok(probe.stdout.includes('PROBE-AFTER-RAN'),
      '异步用例之后的同步用例必须照跑（判红不得靠把进程打崩来吞掉后续用例）：' + both.slice(-600))
    assert.ok(!/ERR_UNHANDLED_REJECTION|UnhandledPromiseRejection/.test(both),
      'harness 必须自己接管这个 Promise（否则 unhandledRejection 会先打崩进程、掩盖真实结论）：' + both.slice(-600))
    // 汇总行形如 `=== 结果：50 通过 / 1 失败 ===`。数字收敛成 1..9 位并锚在「数字串起点」
    // （`(?:^|\D)`）：无界 `\d+` 的回退步数随数字串长度增长（S5852），有界后每个起点最多 9 次；
    // 加了起点锚，十位计数不会从第 2 位起被切出 9 位（那会静默读成小数字），而是整条不命中 ⇒
    // 下一行 assert.ok(summary) 当场判红。两条口径断言（失败≥1 / 通过≥49）一字未动。
    const summary = probe.stdout.match(/(?:^|\D)(\d{1,9}) 通过 \/ (\d{1,9}) 失败/)
    assert.ok(summary, '探针必须有汇总行：' + both.slice(-600))
    const [, passed, failed] = summary.map(Number)
    assert.ok(failed >= 1, `汇总必须记下这条失败（实得 ${failed}）`)
    assert.ok(passed >= 49, `其余同步用例必须照常通过（实得 ${passed}）`)
  })
}
if (process.env.XBK_FILTER_STORE_ASYNC_PROBE === '1') {
  test('💥 探针：异步用例（返回 rejected Promise）', () => Promise.reject(new Error('probe-async')))
  test('探针：异步用例之后的同步用例', () => { console.log('PROBE-AFTER-RAN') })
}

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`)
console.log(`源码形状断言跳过 ${sourceShapeSkipped} 条（Stryker 插桩沙箱）`)
console.log(`容量用例因探测环境跳过 ${capacityCaseSkipped} 条（degraded / 子进程预算档不一致）`)
if (fail === 0) fs.rmSync(tmp, { recursive: true, force: true })
