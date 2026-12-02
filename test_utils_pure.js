'use strict'

// xbk_utils.js 纯函数方法扩展测试（提升变异分数）
// 覆盖：add0/daysFrom/daysComputed/num/safeText/safeGet/truncateUtf16/sanitizeSurrogates/
//       isDangerousUrl/validUrl/normUrl/_decodeCssEscapes/hasValidId/anonKey/safeErrorText
const assert = require('node:assert')
const { createUtils } = require('./xbk_utils')
const { trimTrailingSlashes } = require('./xbk_utils')

const safeRe = (src, flags) => new RegExp(src, flags)
const Utils = createUtils({ safeRe })

let pass = 0
let fail = 0
function check (name, fn) {
  try { fn(); pass++; console.log(`  ✅ ${name}`) } catch (e) { fail++; console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1 }
}

console.log('=== xbk_utils.js 纯函数扩展测试 ===')

// ===== add0：补零 =====
check('add0: 个位数补零', () => {
  assert.strictEqual(Utils.add0(5), '05')
})
check('add0: 两位数不补零', () => {
  assert.strictEqual(Utils.add0(12), '12')
})
check('add0: 0 补零', () => {
  assert.strictEqual(Utils.add0(0), '00')
})

// ===== daysFrom：从毫秒到今天的天数差 =====
check('daysFrom: 昨天 = 1 天', () => {
  const yesterday = Date.now() - 24 * 60 * 60 * 1000
  assert.strictEqual(Utils.daysFrom(yesterday), 1)
})
check('daysFrom: 今天 = 0 天', () => {
  assert.strictEqual(Utils.daysFrom(Date.now()), 0)
})
check('daysFrom: 未来 = 0 天（不返回负数）', () => {
  const future = Date.now() + 24 * 60 * 60 * 1000
  assert.strictEqual(Utils.daysFrom(future), 0)
})
check('daysFrom: 7天前 = 7 天', () => {
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
  assert.strictEqual(Utils.daysFrom(weekAgo), 7)
})

// ===== daysComputed：计算天数 =====
check('daysComputed: 昨天秒时间戳 = 1 天', () => {
  const t = Math.floor((Date.now() - 24 * 60 * 60 * 1000) / 1000)
  assert.strictEqual(Utils.daysComputed(t), 1)
})
check('daysComputed: 今天毫秒时间戳 = 0 天', () => {
  assert.strictEqual(Utils.daysComputed(Date.now()), 0)
})
check('daysComputed: 无效时间返回 0（不是 null）', () => {
  assert.strictEqual(Utils.daysComputed('invalid'), 0)
})
check('daysComputed: 负数时间戳返回 0', () => {
  assert.strictEqual(Utils.daysComputed(-1), 0)
})

// ===== num：数字解析（原先按波次分成的 3 组 9 条用例合并为一张参数表，每行仍是一条独立断言）=====
check('num: 数字/字符串/脏输入/默认值（跨波次合并的参数表）', () => {
  const cases = [
    [42, 0, 42, '数字原样返回'],
    ['42', 0, 42, '数字字符串解析'],
    ['abc', 10, 10, '无效值返回默认'],
    [undefined, 10, 10, 'undefined 返回默认'],
    [null, 10, 10, 'null 返回默认'],
    [Number.NaN, 10, 10, 'NaN 返回默认'],
    [true, 'DEF', 'DEF', '布尔值一律回退默认（true 不是有效数值配置）'],
    [false, 'DEF', 'DEF', '布尔值一律回退默认（false 不是有效数值配置）'],
    [undefined, 'DEF', 'DEF', 'undefined 回退默认'],
    [null, 'DEF', 'DEF', 'null 回退默认'],
    [0, 'DEF', 0, '0 是有效数值'],
    ['0', 'DEF', 0, '字符串 0 解析为 0'],
    ['5', 2, 5, "字符串 '5' 按数值接受（num 的核心用途）"],
    [5, 2, 5, '数字原样接受'],
    ['x', 2, 2, '非数值串回退默认'],
    [Number.NaN, 7, 7, 'NaN 回退默认'],
    ['', 3, 3, '空串回退默认'],
    [null, 4, 4, 'null 回退默认'],
    [0, 9, 0, '0 合法，不得回退（否则会把合法配置吞掉）']
  ]
  for (const [value, def, want, msg] of cases) {
    assert.strictEqual(Utils.num(value, def), want, `${msg}（num(${String(value)}, ${String(def)})）`)
  }
})

// ===== safeText：安全文本 =====
check('safeText: 字符串原样返回', () => {
  assert.strictEqual(Utils.safeText('hello'), 'hello')
})
check('safeText: 数字转字符串', () => {
  assert.strictEqual(Utils.safeText(42), '42')
})
check('safeText: undefined 返回空串', () => {
  assert.strictEqual(Utils.safeText(undefined), '')
})
check('safeText: null 返回空串', () => {
  assert.strictEqual(Utils.safeText(null), '')
})

// ===== safeGet：安全获取 =====
check('safeGet: 正常获取', () => {
  assert.strictEqual(Utils.safeGet({ a: 1 }, 'a'), 1)
})
check('safeGet: 不存在的键返回 undefined', () => {
  assert.strictEqual(Utils.safeGet({ a: 1 }, 'b'), undefined)
})
check('safeGet: null 对象返回 undefined', () => {
  assert.strictEqual(Utils.safeGet(null, 'a'), undefined)
})
check('safeGet: undefined 对象返回 undefined', () => {
  assert.strictEqual(Utils.safeGet(undefined, 'a'), undefined)
})

// ===== truncateUtf16：UTF-16 截断 =====
check('truncateUtf16: 短字符串不截断', () => {
  assert.strictEqual(Utils.truncateUtf16('hello', 10), 'hello')
})
check('truncateUtf16: 长字符串截断到指定长度', () => {
  assert.strictEqual(Utils.truncateUtf16('hello world', 5), 'hello')
})
check('truncateUtf16: 空字符串返回空串', () => {
  assert.strictEqual(Utils.truncateUtf16('', 5), '')
})
check('truncateUtf16: max=0 不截断返回原串', () => {
  assert.strictEqual(Utils.truncateUtf16('hello', 0), 'hello')
})
check('truncateUtf16: 含 emoji 的字符串按 UTF-16 截断', () => {
  const s = 'a😀b'
  const r = Utils.truncateUtf16(s, 2)
  assert.ok(r.length <= 2, '截断后长度应 <= 2')
})

// ===== sanitizeSurrogates：代理对清洗 =====
check('sanitizeSurrogates: 正常字符串原样返回', () => {
  assert.strictEqual(Utils.sanitizeSurrogates('hello'), 'hello')
})
check('sanitizeSurrogates: 孤立高代理被移除', () => {
  const s = 'a\uD800b' // 孤立高代理
  const r = Utils.sanitizeSurrogates(s)
  assert.ok(!r.includes('\uD800'), '孤立高代理应被移除')
})
check('sanitizeSurrogates: 正常代理对保留', () => {
  const s = 'a😀b' // 正常代理对
  const r = Utils.sanitizeSurrogates(s)
  assert.ok(r.includes('😀'), '正常代理对应保留')
})
check('sanitizeSurrogates: 空字符串返回空串', () => {
  assert.strictEqual(Utils.sanitizeSurrogates(''), '')
})

// ===== isDangerousUrl：危险 URL 检测 =====
check('isDangerousUrl: javascript: 是危险', () => {
  assert.strictEqual(Utils.isDangerousUrl('javascript:alert(1)'), true)
})
check('isDangerousUrl: data: 是危险', () => {
  assert.strictEqual(Utils.isDangerousUrl('data:text/html,abc'), true)
})
check('isDangerousUrl: vbscript: 是危险', () => {
  assert.strictEqual(Utils.isDangerousUrl('vbscript:msgbox(1)'), true)
})
check('isDangerousUrl: https: 不是危险', () => {
  assert.strictEqual(Utils.isDangerousUrl('https://example.com'), false)
})
check('isDangerousUrl: http: 不是危险', () => {
  assert.strictEqual(Utils.isDangerousUrl('http://example.com'), false)
})
check('isDangerousUrl: 实体编码的 javascript: 是危险', () => {
  assert.strictEqual(Utils.isDangerousUrl('&#106;avascript:alert(1)'), true)
})

// ===== validUrl：URL 验证 =====
check('validUrl: https URL 有效', () => {
  assert.ok(Utils.validUrl('https://example.com/path'), 'https URL 应有效')
})
check('validUrl: http URL 有效', () => {
  assert.ok(Utils.validUrl('http://example.com'), 'http URL 应有效')
})
check('validUrl: javascript: 无效', () => {
  assert.strictEqual(Utils.validUrl('javascript:alert(1)'), '')
})
check('validUrl: 空串无效', () => {
  assert.strictEqual(Utils.validUrl(''), '')
})
check('validUrl: 非字符串无效', () => {
  assert.strictEqual(Utils.validUrl(123), '')
})

// ===== validUrl 进程内命中缓存（v3.530 / O3） =====
// 50 条构造样本：危险协议（大小写/实体编码/内部空白/NUL/协议相对）、带凭证、超长、非 http(s)、
// 空串/空白/控制字符、历史伪值。等价性口径 = 缓存前后逐条相同；危险样本必须恒为 ''。
function v530DangerousUrls () {
  return [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1) ',
    'javascript&colon;alert(1)',
    '&#106;avascript:alert(1)',
    'jav&#x61;script:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'javascript&NewLine;:alert(1)',
    'vbscript:msgbox(1)',
    'VBScript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'DATA:text/html;base64,PHNjcmlwdD4=',
    '//javascript:alert(1)',
    '//data:text/html,abc'
  ]
}
function v530Samples () {
  return v530DangerousUrls().concat([
    '',
    '   ',
    '\t\n\r',
    '\u0000https://example.com',
    'https://example.com/\u0007path',
    'https://user:pass@example.com/path',
    'http://user:pass@EXample.COM/a/?utm_source=x&b=2',
    'ftp://example.com/file',
    'mailto:a@b.com',
    'file:///etc/passwd',
    'tel:+8613800000000',
    'weixin://dl/business/?t=1',
    'android-app://com.example/x',
    'intent://scan/#Intent;scheme=zxing;end',
    'example.com/path',
    'HTTPS://EXAMPLE.COM/Path/',
    'https://example.com/path/?utm_source=a&utm_medium=b&id=3#frag',
    'https://example.com/path#frag',
    'https://example.com/?fbclid=abc',
    'https://example.com/?gclid=1&keep=2',
    '[object Object]',
    'undefined',
    'null',
    'true',
    'https://例え.jp/パス',
    'https://example.com/a b',
    'https://example.com/a%20b',
    'https://example.com:8080/p',
    'http://[::1]:8080/p',
    'https://example.com/p?q=中文',
    'https://example.com/p?q=%E4%B8%AD%E6%96%87',
    'https://example.com/p#',
    'https://example.com/' + 'a'.repeat(4096),
    'https://example.com/' + 'a'.repeat(20000),
    'https://example.com/' + '超'.repeat(2000)
  ])
}

check('v3.530 validUrl 缓存：50 条危险/畸形样本 冷(新实例)/热(命中) 逐条相同', () => {
  const urls = v530Samples()
  assert.strictEqual(urls.length, 50, '样本必须正好 50 条')
  const cold = createUtils({ safeRe })
  const warm = createUtils({ safeRe })
  for (const u of urls) {
    const first = warm.validUrl(u)
    assert.strictEqual(first, cold.validUrl(u), `首次（未命中）必须与冷实例相同：${JSON.stringify(u.slice(0, 40))}`)
    const second = warm.validUrl(u)
    assert.strictEqual(second, first, `第二次（命中）必须与首次相同：${JSON.stringify(u.slice(0, 40))}`)
    assert.strictEqual(warm.validUrlCacheHas(u), true, '字符串入参必须进缓存（含返回空串的非法/危险串）')
  }
  assert.ok(warm.validUrlCacheSize() <= 50, '样本集不得撑破缓存上限')
  // 危险 URL 的 '' 也是缓存值：命中后仍是 ''，绝不能因为「命中缓存」而被当成安全 URL 返回原串
  for (const u of v530DangerousUrls()) {
    assert.strictEqual(warm.validUrl(u), '', `危险 URL 命中缓存后仍必须是 '': ${JSON.stringify(u)}`)
    assert.strictEqual(warm.validUrlCacheHas(u), true, '危险结果必须缓存（值为空串），不是不缓存')
    assert.strictEqual(warm.validUrl(u), '', '重复命中仍必须是空串')
  }
})

check('v3.530 validUrl 缓存：同 URL 连续两次 → 值相同且 size 不增（真命中）', () => {
  const u = createUtils({ safeRe })
  assert.strictEqual(u.validUrlCacheSize(), 0, '新实例缓存必须为空（不跨实例/不落盘）')
  const sample = 'https://Example.com/Path/?utm_source=x&id=9'
  const first = u.validUrl(sample)
  assert.strictEqual(first, 'https://example.com/Path?id=9')
  assert.strictEqual(u.validUrlCacheSize(), 1)
  assert.strictEqual(u.validUrl(sample), first, '命中必须返回同一结果')
  assert.strictEqual(u.validUrlCacheSize(), 1, '命中不得新增条目（size 不增即证明走的是缓存）')
  u.clearValidUrlCache()
  assert.strictEqual(u.validUrlCacheSize(), 0, 'clearValidUrlCache 后必须为空')
  assert.strictEqual(u.validUrlCacheHas(sample), false)
  assert.strictEqual(u.validUrl(sample), first, '清空后重算结果必须与原结果逐字相同')
  assert.strictEqual(u.validUrlCacheSize(), 1)
  // 真命中的硬判据：命中时不得再走 safeUrl 校验链。「值相同 + size 不增」不足以区分
  // 「命中」与「重算后写回同一个键」（后者 size 同样不增），必须数 safeUrl 的调用次数。
  const spy = createUtils({ safeRe })
  let safeCalls = 0
  const origSafeUrl = spy.safeUrl
  spy.safeUrl = function (v) { safeCalls++; return origSafeUrl.call(this, v) }
  assert.strictEqual(spy.validUrl(sample), first)
  assert.strictEqual(safeCalls, 1, '首次未命中必须走 safeUrl')
  assert.strictEqual(spy.validUrl(sample), first)
  assert.strictEqual(safeCalls, 1, '第二次必须命中缓存：不得再走 safeUrl（关掉缓存读时此断言必红）')
  assert.strictEqual(spy.validUrlCacheSize(), 1)
})

check('v3.530 validUrl 缓存：写 20,001 条后 size === 20,000、首条被淘汰但重算正确、末条仍在', () => {
  const u = createUtils({ safeRe })
  const url = (i) => 'https://example.com/o3/' + i
  const firstUrl = url(0)
  const firstValue = u.validUrl(firstUrl)
  assert.strictEqual(firstValue, 'https://example.com/o3/0')
  for (let i = 1; i < 20000; i++) u.validUrl(url(i))
  assert.strictEqual(u.validUrlCacheSize(), 20000, '写满 20,000 条不同 URL')
  u.validUrl(url(20000)) // 第 20,001 个不同 URL ⇒ 必须淘汰最旧的一条
  assert.strictEqual(u.validUrlCacheSize(), 20000, '容量上限 20,000，不得涨到 20,001')
  assert.strictEqual(u.validUrlCacheHas(firstUrl), false, '第 1 个 URL 必须已被淘汰')
  assert.strictEqual(u.validUrlCacheHas(url(20000)), true, '最近写入的必须仍在缓存')
  assert.strictEqual(u.validUrl(firstUrl), firstValue, '被淘汰的首条重算结果必须与原结果相同')
  assert.strictEqual(u.validUrlCacheSize(), 20000, '重算插入后仍保持上限（淘汰 url(1) 而不是越界）')
  for (let i = 0; i < 5; i++) u.validUrl('https://example.com/o3/extra/' + i)
  assert.strictEqual(u.validUrlCacheSize(), 20000, '继续插入后 size 仍 ≤ 上限')
})

check('v3.530 validUrl 缓存：命中把键移到最近使用位（LRU，不是 FIFO）', () => {
  const u = createUtils({ safeRe })
  let safeCalls = 0
  const origSafeUrl = u.safeUrl
  u.safeUrl = function (v) { safeCalls++; return origSafeUrl.call(this, v) }
  const url = (i) => 'https://example.com/lru/' + i
  for (let i = 0; i < 20000; i++) u.validUrl(url(i))
  assert.strictEqual(u.validUrlCacheSize(), 20000)
  const callsFull = safeCalls
  // 触碰最旧的一条：必须命中（不再走 safeUrl），并把它挪到队尾
  assert.strictEqual(u.validUrl(url(0)), 'https://example.com/lru/0')
  assert.strictEqual(safeCalls, callsFull, '触碰最旧项必须命中缓存（关掉缓存读时此断言必红）')
  assert.strictEqual(u.validUrlCacheSize(), 20000, '命中不新增条目')
  u.validUrl('https://example.com/lru/fresh')
  assert.strictEqual(safeCalls, callsFull + 1, '新 URL 必须走一次 safeUrl')
  assert.strictEqual(u.validUrlCacheSize(), 20000)
  assert.strictEqual(u.validUrlCacheHas(url(0)), true, '刚命中过的 url(0) 不能被淘汰（FIFO 会淘汰它）')
  assert.strictEqual(u.validUrlCacheHas(url(1)), false, '被淘汰的应是最旧的未命中项 url(1)')
})

check('v3.530 validUrl 缓存：非字符串一律空串且不进缓存（不挤占容量）', () => {
  const u = createUtils({ safeRe })
  // Object('…') 是装箱的 String 对象（typeof 'object'），与 new String 同形；用 Object() 避开 standard 的
  // no-new-wrappers，同时锁住「装箱字符串也按非字符串处理」这条既有语义。
  const boxed = Object('https://example.com')
  const samples = [123, 0, Number.NaN, true, null, undefined, {}, [], ['https://example.com'], boxed, Symbol('url')]
  for (const v of samples) {
    assert.strictEqual(u.validUrl(v), '', `非字符串必须返回空串：${String(typeof v)}`)
  }
  assert.strictEqual(u.validUrlCacheSize(), 0, '非字符串不得进缓存')
  assert.strictEqual(u.validUrl('https://example.com'), 'https://example.com')
  assert.strictEqual(u.validUrlCacheSize(), 1, '字符串入参才进缓存')
})

check('v3.530 validUrl 缓存：归一化样本缓存前后逐字相同（跟踪参数/主机大小写/尾斜杠/query）', () => {
  const cases = [
    ['https://Example.COM/Path/?utm_source=x&utm_medium=y&id=7#frag', 'https://example.com/Path?id=7'],
    ['https://example.com/path/', 'https://example.com/path'],
    ['https://example.com/path?fbclid=abc', 'https://example.com/path'],
    ['https://example.com/a///', 'https://example.com/a'],
    ['HTTPS://EXAMPLE.COM/Path/', 'https://example.com/Path'],
    ['https://User:Pass@EXAMPLE.com/P?gclid=1&keep=2', 'https://User:Pass@example.com/P?keep=2'],
    ['https://example.com/?utm_source=a', 'https://example.com'],
    [' https://example.com/x ', 'https://example.com/x'],
    ['https://example.com/p?q=%E4%B8%AD&utm_campaign=z', 'https://example.com/p?q=%E4%B8%AD']
  ]
  const cold = createUtils({ safeRe })
  const warm = createUtils({ safeRe })
  for (const [input, want] of cases) {
    assert.strictEqual(warm.validUrl(input), want, `首次（未命中）${input}`)
    assert.strictEqual(warm.validUrl(input), want, `二次（命中）${input}`)
    assert.strictEqual(cold.validUrl(input), want, `冷实例 ${input}`)
  }
})

// ===== normUrl：URL 归一化 =====
check('normUrl: https URL 归一化', () => {
  const r = Utils.normUrl('https://Example.com/path/')
  assert.ok(typeof r === 'string' && r.length > 0, '应返回归一化后的 URL')
})
check('normUrl: 去除跟踪参数', () => {
  const r = Utils.normUrl('https://example.com/page?fbclid=abc&name=value')
  assert.ok(!r.includes('fbclid'), '应去除 fbclid 跟踪参数')
  assert.ok(r.includes('name=value'), '应保留非跟踪参数')
})
check('normUrl: 空串返回空串', () => {
  assert.strictEqual(Utils.normUrl(''), '')
})
check('normUrl: 非字符串返回空串', () => {
  assert.strictEqual(Utils.normUrl(null), '')
})

// ===== _decodeCssEscapes：CSS 转义解码 =====
check('_decodeCssEscapes: 普通字符原样返回', () => {
  assert.strictEqual(Utils._decodeCssEscapes('hello'), 'hello')
})
check('_decodeCssEscapes: \\uXXXX 转义解码', () => {
  assert.strictEqual(Utils._decodeCssEscapes('\\u0041'), 'A')
})
check('_decodeCssEscapes: \\X 单字符转义', () => {
  assert.strictEqual(Utils._decodeCssEscapes('\\n'), 'n')
})
check('_decodeCssEscapes: 空串返回空串', () => {
  assert.strictEqual(Utils._decodeCssEscapes(''), '')
})

// ===== hasValidId：有效 ID 检测 =====
check('hasValidId: 有 id 字段有效', () => {
  assert.strictEqual(Utils.hasValidId({ id: 123 }), true)
})
check('hasValidId: 无 id 字段无效', () => {
  assert.strictEqual(Utils.hasValidId({}), false)
})
check('hasValidId: id 为空串无效', () => {
  assert.strictEqual(Utils.hasValidId({ id: '' }), false)
})
check('hasValidId: null 对象无效', () => {
  assert.strictEqual(Utils.hasValidId(null), false)
})
check('hasValidId: 继承得到的 id 不算有效 id（XBK-UTILS-P2-04，与 getMessageIdentity 同口径）', () => {
  // 反例（改动前）：hasValidId 直接 safeGet(m,'id') 无 hasOwnProperty 前提，
  // Object.create({id:'abc'}) → true；而 getMessageIdentity 要求自有属性 → invalid。
  // 同一对象上两个判重入口结论相反，据 hasValidId 走 id 路径的调用方会与身份索引对不上。
  const inherited = Object.create({ id: 'abc' })
  assert.strictEqual(Utils.hasValidId(inherited), false, '原型链上的 id 不得被 hasValidId 判为有 id')
  assert.strictEqual(Utils.getMessageIdentity(inherited).valid, false, '前置：getMessageIdentity 对继承 id 判无效')
  // 自有属性路径不得被一并收紧
  assert.strictEqual(Utils.hasValidId({ id: 123 }), true, '自有数字 id 仍有效')
  assert.strictEqual(Utils.hasValidId({ id: 'abc' }), true, '自有字符串 id 仍有效')
  assert.strictEqual(Utils.hasValidId(Object.assign(Object.create({ id: 'x' }), { id: 0 })), true, '自有数字 id 0 仍有效')
  // 两个入口对同一对象的结论必须一致（防再次分裂）
  for (const m of [{ id: 'a' }, { id: 0 }, { id: '' }, { id: null }, {}, inherited, Object.create({ id: 'z' })]) {
    assert.strictEqual(Utils.hasValidId(m), Utils.getMessageIdentity(m).valid,
      `hasValidId 与 getMessageIdentity 必须同判（keys=${JSON.stringify(Object.keys(m))}）`)
  }
})

// ===== anonKey：匿名键 =====
check('anonKey: 单参数生成匿名键', () => {
  const k = Utils.anonKey('test content')
  assert.ok(typeof k === 'string' && k.startsWith('anon:'), '应返回 anon: 开头的字符串')
})
check('anonKey: 相同参数生成相同键', () => {
  const k1 = Utils.anonKey('test')
  const k2 = Utils.anonKey('test')
  assert.strictEqual(k1, k2, '相同参数应生成相同键')
})
check('anonKey: 不同参数生成不同键', () => {
  const k1 = Utils.anonKey('test1')
  const k2 = Utils.anonKey('test2')
  assert.notStrictEqual(k1, k2, '不同参数应生成不同键')
})
check('anonKey: 多参数连接符不转义，单参数中 | 会转义', () => {
  const k1 = Utils.anonKey('a', 'b') // 连接后 a|b（| 不转义）
  const k2 = Utils.anonKey('a|b') // | 被转义为 %7C → a%7Cb
  assert.notStrictEqual(k1, k2, '多参数连接符与单参数中的 | 处理不同')
})
check('anonKey: 参数顺序影响结果', () => {
  const k1 = Utils.anonKey('a', 'b')
  const k2 = Utils.anonKey('b', 'a')
  assert.notStrictEqual(k1, k2, '参数顺序不同应生成不同键')
})
check('anonKey: 空值被过滤', () => {
  const k1 = Utils.anonKey('a', undefined, null, '', 'b')
  const k2 = Utils.anonKey('a', 'b')
  assert.strictEqual(k1, k2, '空值应被过滤')
})
check('anonKey: 全空参数返回稳定的退化键', () => {
  const k = Utils.anonKey(undefined, null, '')
  // 只断言语义（前缀/格式/确定性/与无参退化键一致），不锁定具体哈希魔数——避免哈希实现变更即红
  assert.match(k, /^anon:[0-9a-f]+$/, '应返回 anon:<hex> 格式的退化键')
  assert.strictEqual(k, Utils.anonKey(), '全空参数应与无参数调用返回同一退化键')
  assert.strictEqual(k, Utils.anonKey(undefined, null, ''), '重复调用应确定性返回相同键')
})
check('anonKey: Symbol 参数被过滤', () => {
  const k1 = Utils.anonKey('a', Symbol('x'), 'b')
  const k2 = Utils.anonKey('a', 'b')
  assert.strictEqual(k1, k2, 'Symbol 应被过滤')
})
check('anonKey: % 被转义为 %25（二次转义不等价）', () => {
  const k1 = Utils.anonKey('a%b') // % → %25 → a%25b
  const k2 = Utils.anonKey('a%25b') // % → %25 → a%2525b
  assert.notStrictEqual(k1, k2, '已转义输入会二次转义，不应等价')
})
check('anonKey: 多参数中的 % 被转义', () => {
  const k1 = Utils.anonKey('a', '%', 'b') // % → %25，连接后 a|%25|b
  const k2 = Utils.anonKey('a|%25|b') // | 转义为 %7C，% 转义为 %25
  assert.notStrictEqual(k1, k2, '多参数连接符不转义，单参数中 | 会转义')
})

// ===== safeErrorText：安全错误文本 =====
check('safeErrorText: 有 message 返回 message', () => {
  assert.strictEqual(Utils.safeErrorText({ message: 'error msg' }), 'error msg')
})
check('safeErrorText: 有 code 无 message 返回 code', () => {
  assert.strictEqual(Utils.safeErrorText({ code: 'ETIMEDOUT' }), 'ETIMEDOUT')
})
check('safeErrorText: 无 message 无 code 返回 fallback', () => {
  assert.strictEqual(Utils.safeErrorText({}, 'fallback'), 'fallback')
})
check('safeErrorText: null 返回 fallback', () => {
  assert.strictEqual(Utils.safeErrorText(null, 'fb'), 'fb')
})
check('safeErrorText: message 非字符串转字符串', () => {
  assert.strictEqual(Utils.safeErrorText({ message: 123 }), '123')
})

// ===== P1-04：清洗链内部正则必须是 RE2 兼容形态（不含反向引用）=====
// 反例（改动前）：href/src、_cleanNavAttrs、_cleanSrcsetAttrs、_cleanStyleAttrs 的成对引号正则
// 写成 `(["'])…\1`/`\2`（href/src 那条还是原生字面量，根本不经过 RE2）。Google RE2 不支持反向引用，
// 含它的模式会被 safeRe 静默 catch 并回落 V8 RegExp，清洗链赖以自保的「线性时间」防护对这 4 条模式
// 形同不存在。观测方式：注入记录全部 pattern 源码的 safeRe，跑一遍覆盖四类属性的清洗，断言没有任何
// 被编译的内部模式含反向引用。本机 re2 是 V8 替身（不拒反向引用），所以断言写成源码级判定——
// 它对「反向引用被重新写回」可本地证伪；CI 装真 re2 时这些模式会真正走 RE2 编译，本断言即其前置条件。
check('P1-04: 清洗链内部正则不含反向引用（RE2 兼容）', () => {
  const captured = []
  const SpyUtils = createUtils({ safeRe: (src, flags) => { captured.push([src, flags]); return new RegExp(src, flags) } })
  SpyUtils.sanitizeDecodedHtml('<a href="x" xlink:href="y" srcset="a" style="b" src="c" title="t">t</a>')
  // 反向引用 = 奇数个反斜杠后紧跟 1-9；`\\1`（两个字面反斜杠 + '1'）与 `\u0001`/`\d` 都不算
  const hasBackref = (src) => {
    for (let i = src.indexOf('\\'); i !== -1;) {
      let run = 0
      while (src[i + run] === '\\') run++
      const next = src[i + run]
      if (run % 2 === 1 && next >= '1' && next <= '9') return true
      i = src.indexOf('\\', i + run)
    }
    return false
  }
  assert.ok(captured.length > 0, '前置条件：清洗链必须经注入的 safeRe 编译内部正则')
  assert.ok(captured.some(([src]) => src.includes('href|src')), '前置条件：href/src 成对引号模式必须已经过 safeRe 编译')
  const offenders = captured.filter(([src]) => hasBackref(src)).map(([src]) => src)
  assert.deepStrictEqual(offenders, [], `清洗链内部正则不得含反向引用（RE2 不支持 → 静默回落 V8，失去线性防护）: ${offenders.join(' | ')}`)
  // 行为等价：拆成「双引号支 | 单引号支」后，两支仍各自清空危险协议、保留合法值
  const cases = [
    ['sanitizeHtmlUrls', '<a href="javascript:alert(1)">x</a>', /javascript/, false],
    ['sanitizeHtmlUrls', "<a href='javascript:alert(1)'>x</a>", /javascript/, false],
    // CodeQL js/regex/missing-regexp-anchor：URL 形态的正则若不加锚点可匹配任意主机的前后缀；
    // 这两条断言的是「合法值被原样保留」，改为锚定整串（^…$）后语义更强且不再有该告警。
    ['sanitizeHtmlUrls', '<a href="https://u.jd.com/a">x</a>', /^<a href="https:\/\/u\.jd\.com\/a">x<\/a>$/, true],
    ['sanitizeHtmlUrls', "<a href='https://u.jd.com/a'>x</a>", /^<a href='https:\/\/u\.jd\.com\/a'>x<\/a>$/, true],
    ['_cleanNavAttrs', '<div xlink:href="javascript:alert(1)">d</div>', /javascript/, false],
    ['_cleanNavAttrs', "<div xlink:href='javascript:alert(1)'>d</div>", /javascript/, false],
    ['_cleanNavAttrs', '<div poster="https://x/1.jpg">d</div>', /https:\/\/x\/1\.jpg/, true],
    ['_cleanSrcsetAttrs', '<img srcset="a.png, javascript:alert(1)">', /javascript/, false],
    ['_cleanSrcsetAttrs', "<img srcset='a.png, javascript:alert(1)'>", /javascript/, false],
    ['_cleanSrcsetAttrs', '<img srcset="https://x/1.png 1x">', /https:\/\/x\/1\.png 1x/, true],
    ['_cleanStyleAttrs', '<div style="background:url(javascript:x)">a</div>', /javascript/, false],
    ['_cleanStyleAttrs', "<div style='background:url(javascript:x)'>a</div>", /javascript/, false],
    ['_cleanStyleAttrs', '<div style="color:red">a</div>', /color:red/, true]
  ]
  for (const [fn, input, re, expected] of cases) {
    assert.strictEqual(re.test(SpyUtils[fn](input)), expected, `${fn}(${input}) 的期望匹配状态应为 ${expected}`)
  }
  // 单双引号值内出现「另一种引号」时不得跨引号配对（拆分两支后的等价性边界）
  assert.strictEqual(SpyUtils.sanitizeHtmlUrls('<a href="a\'b">x</a>').includes('a\'b'), true, '双引号值内的单引号应原样保留')
  assert.strictEqual(SpyUtils.sanitizeHtmlUrls("<a href='a\"b'>x</a>").includes('a"b'), true, '单引号值内的双引号应原样保留')
  assert.strictEqual(SpyUtils._cleanStyleAttrs('<div style="a\'b">x</div>').includes("a'b"), true, 'style 双引号值内的单引号应原样保留')
  // 未闭合引号不得被跨行/跨标签配对消费（原 \1/\2 语义：无同型闭合引号即不匹配）
  assert.strictEqual(SpyUtils.sanitizeHtmlUrls('<a href="javascript:x><b><a href="javascript:y>').includes('href="javascript:y"'), false,
    '未闭合引号不得与后续属性引号跨标签配对')
})

// ===== P1-04（同族）：清洗/规范化热路径内部正则不得含 lookaround（RE2 兼容）=====
// 反例（改动前）：xbk_utils.js sanitizeSurrogates 把
// `[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]` 交给 safeRe——
// 含 lookahead `(?!` 与 lookbehind `(?<!`，真 RE2 均不支持，编译失败后会被 safeRe 静默 catch
// 回落 V8 RegExp，线性时间防护丢失。该方法在**生产热路径**上（safeText；xbk_app 每条推送的
// 标题/正文都经它），与上方 4 条反向引用是同一「静默回落」通道。观测方式：注入记录全部 pattern
// 源码的 safeRe，跑一遍 safeText/sanitizeSurrogates/sanitizeDecodedHtml，断言没有任何被编译的
// 内部模式含 lookaround。本机 re2 是 V8 替身（不拒 lookaround），故断言写成源码级判定——
// 它对「lookaround 被重新写回」可本地证伪；CI 装真 re2 时本断言即其前置条件。
check('P1-04 同族: sanitizeSurrogates/safeText 内部正则不含 lookaround（RE2 兼容）', () => {
  const captured = []
  const SpyUtils = createUtils({ safeRe: (src, flags) => { captured.push([src, flags]); return new RegExp(src, flags) } })
  SpyUtils.safeText('a\uD800b\uDC00c\uD83D\uDE00') // 孤立高/低代理 + 完整代理对
  SpyUtils.sanitizeSurrogates('\uD800')
  SpyUtils.sanitizeDecodedHtml('<a href="x" title="t">t</a>')
  assert.ok(captured.length > 0, '前置条件：规范化/清洗链必须经注入的 safeRe 编译内部正则')
  const isLookaround = (src) => ['(?=', '(?!', '(?<=', '(?<!'].some(t => src.includes(t))
  const offenders = captured.map(([src]) => src).filter(isLookaround)
  assert.deepStrictEqual(offenders, [], `内部正则不得含 lookaround（RE2 不支持 → 静默回落 V8，失去线性防护）: ${offenders.join(' | ')}`)
  // 行为等价：孤立代理 → U+FFFD，完整代理对整体保留，无代理字符逐字节不变
  assert.strictEqual(SpyUtils.sanitizeSurrogates('a\uD800b'), 'a\uFFFDb', '孤立高代理应替换为 U+FFFD')
  assert.strictEqual(SpyUtils.sanitizeSurrogates('a\uDC00b'), 'a\uFFFDb', '孤立低代理应替换为 U+FFFD')
  assert.strictEqual(SpyUtils.sanitizeSurrogates('a\uD83D\uDE00b'), 'a\uD83D\uDE00b', '完整代理对必须原样保留')
  assert.strictEqual(SpyUtils.sanitizeSurrogates('\uD800\uDC00\uD800'), '\uD800\uDC00\uFFFD', '配对保对、尾部孤立高代理替换')
  assert.strictEqual(SpyUtils.sanitizeSurrogates('\uDC00\uD800'), '\uFFFD\uFFFD', '连续孤立低+高代理各自替换')
  assert.strictEqual(SpyUtils.sanitizeSurrogates('plain'), 'plain', '无代理字符时逐字节不变')
})

// ===== P1-04（收尾）：RE2 编译失败回落 V8 原生 RegExp 时必须留一次告警 =====
// 反例（改动前）：safeRe 的 catch 是空的 `catch (e) { /* 反向引用等不支持特性回落 */ }`，RE2 因反向
// 引用/lookbehind 等不支持的构造编译失败后静默回落 V8——「RE2 的线性时间防护对这条模式不成立」
// 在运行日志里无声无息（未修复清单 P1-04 的第二句建议）。本机 re2 是 V8 替身（不拒任何语法），
// 真 RE2 的编译结果本机不可验，故观测方式为子进程内把 require('re2') 换成「对清洗链内部模式抛错」
// 的替身，驱动清洗链让多条内部模式依次落地到 catch，断言：
//   ① 模块加载期不告警——回落告警只属于真正的编译失败路径；
//   ② 首次回落恰好告警一次，其后（含新模式）不再刷屏——热路径每条内部正则都要过 safeRe；
//   ③ 告警含回落模式源码与失败原因，且原因里的凭据已被既有脱敏通道遮蔽；
//   ④ 回落行为不变：危险协议仍被清空、合法值仍保留。
// 撤掉告警实现（catch 恢复为空）→ ② 立即变红。
const execFileSync = require('node:child_process').execFileSync
// C5-009：探针子进程一律带 timeout + SIGKILL。没有上限的 execFileSync 在探针里的用户代码回归成
// 死循环/挂住时会一直等，套件只能挂到 run_unit_tests 的 600s 套件级兜底（CI 是 job 级 45min），
// 归因退化成「套件超时」。失败时把 e.code / e.signal / e.killed 一并抛出：ETIMEDOUT+SIGKILL
// （被本上限强杀）与「探针自己 exit 1」可区分。
const PROBE_TIMEOUT_MS = 20000
function execProbeSync (args, opts) {
  try {
    return execFileSync(process.execPath, args, { timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', ...opts })
  } catch (e) {
    assert.fail(`探针子进程未正常收场（code=${e.code} signal=${e.signal} killed=${e.killed}）：` +
      `${String((e.stderr || e.message || '')).slice(0, 300)}`)
  }
}
const fallbackProbe = String.raw`
'use strict'
const re2Path = require.resolve('re2')
const warns = []
const rejected = []
console.warn = (...args) => { warns.push(args.map(v => String(v)).join(' ')) }
// 替身 RE2：对清洗链内部模式（成对引号 href|src、srcset、style 与主动标签守卫）抛错，模拟真 RE2
// 不支持这些构造；其余模式照常编译，保证模块加载期不误触发回落告警。
const UNSUPPORTED = ['href|src', 'srcset', 'style']
function FakeRe2 (src, flags) {
  if (typeof src === 'string' && UNSUPPORTED.some(marker => src.includes(marker))) {
    rejected.push(src)
    throw new Error('invalid perl operator: unsupported construct (token=SUPERSECRETVALUE123456)')
  }
  return new RegExp(src, flags)
}
require.cache[re2Path] = { id: re2Path, filename: re2Path, loaded: true, exports: FakeRe2 }
const xbk = require('./xbk_function_v3')
const warnsAfterLoad = warns.length
const outFirst = xbk.sanitizeDecodedHtml('<a href="javascript:alert(1)" srcset="a 1x" style="color:red" title="t">t</a>')
const warnsAfterFirst = warns.length
const outSecond = xbk.sanitizeDecodedHtml('<a href="https://u.jd.com/a">x</a>')
const outThird = xbk.sanitizeDecodedHtml('<img src="javascript:x" srcset="b 2x, javascript:alert(1)">')
process.stdout.write(JSON.stringify({
  warnsAfterLoad,
  warnsAfterFirst,
  warnsAfterAll: warns.length,
  warns,
  rejectedCount: rejected.length,
  outFirst,
  outSecond,
  outThird
}))
`

check('P1-04 收尾: RE2 编译失败回落 V8 只告警一次（含模式与原因，凭据已脱敏）', () => {
  const raw = execProbeSync(['-e', fallbackProbe], { cwd: __dirname, encoding: 'utf8' })
  const out = JSON.parse(raw.trim().split(/\r?\n/).pop())
  assert.strictEqual(out.warnsAfterLoad, 0, '模块加载期的内部模式不得触发回落告警')
  assert.ok(out.rejectedCount >= 3, `前置条件：本轮清洗必须让 ≥3 条内部模式编译失败（实际 ${out.rejectedCount}）——否则「只告警一次」只是被 _reCache 挡住，测不到一次性标记`)
  assert.strictEqual(out.warnsAfterFirst, 1, `首次回落必须告警且只告警一次（实际 ${out.warnsAfterFirst} 次）`)
  assert.strictEqual(out.warnsAfterAll, 1, `后续调用（含新的失败模式）不得再告警刷屏（实际 ${out.warnsAfterAll} 次）`)
  const warn = out.warns.join(' | ')
  assert.ok(warn.includes('RE2'), `告警须点明 RE2 编译失败：${warn}`)
  assert.ok(warn.includes('线性时间防护'), `告警须说明该模式失去 RE2 线性防护：${warn}`)
  assert.ok(warn.includes('href|src'), `告警须含回落模式源码：${warn}`)
  assert.ok(warn.includes('invalid perl operator'), `告警须含失败原因（e.message）：${warn}`)
  assert.ok(!warn.includes('SUPERSECRETVALUE123456'), `告警须经既有脱敏通道遮蔽凭据：${warn}`)
  assert.ok(warn.includes('token=***'), `凭据应按既有 redact 形态遮蔽为 ***：${warn}`)
  assert.ok(!/javascript/i.test(out.outFirst) && out.outFirst.includes('href=""'), `回落行为不变：危险协议仍须清空（${out.outFirst}）`)
  // CodeQL js/incomplete-url-substring-sanitization：对输出做 URL 子串判定不安全（任意主机可前后拼接），
  // 改为解析出 href 属性值后整体比较——正是「合法 href 仍须保留」的精确形式，不再是 URL 子串检查。
  const keptHref = /href="([^"]*)"/.exec(out.outSecond)
  assert.ok(keptHref && keptHref[1] === 'https://u.jd.com/a', `回落行为不变：合法 href 仍须保留（${out.outSecond}）`)
  assert.ok(!/javascript/i.test(out.outThird), `回落行为不变：src/srcset 清洗仍生效（${out.outThird}）`)
})

// ===== _htmlTagSpans：标签区间 / 属性值引号状态机（HTML5 数据态）语义断言 =====
// 反例（改动前）：该函数只被 sanitizeDecodedHtml 等高层用例间接覆盖，spans（每个标签的
// [起始, 结束) 区间，**0-based**）与 valueQuotes（**属性值开启引号**所在下标集合）从未被断言。
// 但契约只规定**状态机语义**（SYSTEM_CONTRACT 推送/清洗条 + xbk_utils.js:_htmlTagSpans 注释），
// 未规定「span 是否含 '<'」「引号是否记在值起始位」等绝对下标。故去快照化：
//   ① 保留 12 条锁语义分支的精确用例（进属性态/记开启引号/bogusComment 整段跳过/末尾孤立 '<'/
//      未加引号值不记引号/引号内 '>' 不结束标签/未闭合引号…）；
//   ② 其余良性形态改由**出口** sanitizeDecodedHtml/sanitizeHtmlUrls 断言可观测结果（出口文本才是契约）；
//   ③ 另锁一条与下标无关的结构不变量（区间有序不重叠、开启引号必须落在某个区间内）。
// 原 50 例整表绝对下标快照已删（那是内部细节，不是契约）。
const spansOf = (html) => {
  const r = Utils._htmlTagSpans(html)
  return { spans: r.spans, valueQuotes: [...r.valueQuotes] }
}
check('_htmlTagSpans: valueQuotes 只记属性值**开启**引号（不含闭合引号）', () => {
  // <div class="a"> 的双引号在 0-based 下标 11；闭合引号在 14，不得记入
  assert.deepStrictEqual(spansOf('<div class="a">'), { spans: [[1, 15]], valueQuotes: [11] })
})
check('_htmlTagSpans: 结束标签同样进属性状态机（</div class="a">）', () => {
  // 若把 '</' + 字母 判成 bogusComment（不解析属性），valueQuotes 会丢
  assert.deepStrictEqual(spansOf('</div class="a">'), { spans: [[2, 16]], valueQuotes: [12] })
})
check('_htmlTagSpans: 未加引号值内的空格结束值（不记 valueQuotes）', () => {
  assert.deepStrictEqual(spansOf('<div class=a b>'), { spans: [[1, 15]], valueQuotes: [] })
})
check('_htmlTagSpans: 无标签/孤立 < 不产生区间', () => {
  assert.deepStrictEqual(spansOf('plain < text'), { spans: [], valueQuotes: [] })
  assert.deepStrictEqual(spansOf('ab<'), { spans: [], valueQuotes: [] }) // 末尾 '<'：下一字符 undefined 不得被当成标签起始
})
const spanCases = [
  ["<div class='a'>", { spans: [[1, 15]], valueQuotes: [11] }],
  ['<div class=a>', { spans: [[1, 13]], valueQuotes: [] }],
  ['</a/b="c">', { spans: [[2, 10]], valueQuotes: [6] }], // 结束标签名内的 '/' 与 '"' 都是名字字符
  ['</!x y>z<a>', { spans: [[2, 7], [9, 11]], valueQuotes: [] }], // '</' + 非字母 → bogusComment 整段跳过，不记引号
  ['<a b="c"d="e">', { spans: [[1, 14]], valueQuotes: [5, 10] }], // 无空白紧邻的第二个属性仍被解析
  ['<div a="b', { spans: [[1, 9]], valueQuotes: [7] }], // 未闭合双引号值：引号已记、区间吃到串尾
  ["<div a='b", { spans: [[1, 9]], valueQuotes: [7] }], // 未闭合单引号值同上
  ['<a b c="d" e>', { spans: [[1, 13]], valueQuotes: [7] }], // attrName → afterAttrName → 重消费开新属性名
  ['<a b="c"><d>', { spans: [[1, 9], [10, 12]], valueQuotes: [5] }], // 多标签区间
  ['<a/b="c" d>', { spans: [[1, 11]], valueQuotes: [5] }], // 开始标签名内的 '/' 结束标签名，属性照常解析
  ['<a b=  "c">', { spans: [[1, 11]], valueQuotes: [7] }], // beforeValue 跳过空白后，引号才算「值开启引号」
  ['<a b="c>d">', { spans: [[1, 11]], valueQuotes: [5] }] // 引号内的 '>' 不结束标签
]
// 其余良性形态不再快照内部下标：改由**出口**（清洗链的公开产物）断言「良性 HTML 不得被改写」——
// 出口文本才是可观测契约（SYSTEM_CONTRACT 推送/清洗条），spans 的绝对下标是内部细节。
const benignTagForms = [
  '', 'plain text', 'a < b', '<div>', '<div class="a b">', '</div>', '</?x y>z<a>', '<a b="c d=e" f>',
  '<a b="x" c>', '<div/>', '<div a=b/>', '<div a=b c>', '<div a===b>', '<a b=', '<a b= >', '<a b=c d=e f>',
  '<div class', '<a b="c" /d="e">', '<a   b="c">', '<a\tb="c">', '</x y=z>', '< >', '<1abc>', '<a b=1 c=2>',
  '<a b="x y" z="w">', '<a b="x>', '<a b="x', "<a b=\"c\" d='e'>", '<a b="c" >', '<a b>', '<a b/ >', '</a>',
  '<a><b><c>', '<a b="c"d="e"f="g">', '<a b="c\n d">'
]
spanCases.forEach(([html, want]) => {
  check(`_htmlTagSpans: 语义用例 ${JSON.stringify(html)}`, () => {
    assert.deepStrictEqual(spansOf(html), want)
  })
})
check('_htmlTagSpans: 良性标签形态经出口清洗后必须原样保留（不得改写/丢内容）', () => {
  for (const html of benignTagForms) {
    assert.strictEqual(Utils.sanitizeHtmlUrls(html), html, `sanitizeHtmlUrls 不得改写良性形态：${JSON.stringify(html)}`)
    assert.strictEqual(Utils.sanitizeDecodedHtml(html), html, `sanitizeDecodedHtml 不得改写良性形态：${JSON.stringify(html)}`)
  }
})
check('_htmlTagSpans: 区间/引号集合的结构不变量（有序、不重叠、引号落在区间内）', () => {
  for (const html of benignTagForms.concat(spanCases.map(c => c[0]))) {
    const { spans, valueQuotes } = Utils._htmlTagSpans(html)
    let prev = 0
    for (const [a, b] of spans) {
      assert.ok(a >= prev && a < b && b <= html.length, `区间必须有序、不重叠且落在串内：${JSON.stringify({ html, spans })}`)
      prev = b
    }
    for (const q of valueQuotes) {
      assert.ok(spans.some(([a, b]) => q >= a && q < b), `开启引号下标必须落在某个标签区间内：${JSON.stringify({ html, q })}`)
    }
  }
})

// ===== 日期解析子函数：显式分支直接断言 =====
// 反例（改动前）：parseTime 的高层用例只覆盖少数格式，且 _parseDateTimeNoTz/_parseSlashDate/
// _parseIsoZ 是「先返回 undefined=未匹配 / null=非法 / 数字=毫秒」的三态协议——只断言
// parseTime 的最终值会被后续分支（_parseFallback 的补 Z / 宿主宽松解析）掩盖，
// 于是锚点、量词、范围校验与回读校验的大量变异体存活。此处直接调用子函数并按三态断言。
// 全部期望值以 Date.UTC 计算，不依赖本机时区（CI 变异测试跑在 UTC）。
const utcMs = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => Date.UTC(y, mo - 1, d, h, mi, s, ms)
check('_parseDateTimeNoTz: 基本格式按 UTC 解析（空格/T 分隔等价）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:30:00'), utcMs(2026, 9, 8, 10, 30, 0))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08T10:30:00'), utcMs(2026, 9, 8, 10, 30, 0))
})
check('_parseDateTimeNoTz: 单数字月/日（1~2 位量词）与 / 分隔符', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-9-8 10:30:00'), utcMs(2026, 9, 8, 10, 30, 0))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026/9/8 10:30:00'), utcMs(2026, 9, 8, 10, 30, 0))
})
check('_parseDateTimeNoTz: 秒可选（省略秒 → 0）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08T10:30'), utcMs(2026, 9, 8, 10, 30, 0))
})
check('_parseDateTimeNoTz: 秒必须是两位数字（05 ≠ 5，60 秒非法）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:30:05'), utcMs(2026, 9, 8, 10, 30, 5))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:30:5'), undefined)
})
check('_parseDateTimeNoTz: 毫秒 1~3 位并按左对齐补零（.5=500ms，.123=123ms）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08T10:30:00.5'), utcMs(2026, 9, 8, 10, 30, 0, 500))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08T10:30:00.123'), utcMs(2026, 9, 8, 10, 30, 0, 123))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08T10:30:00.999'), utcMs(2026, 9, 8, 10, 30, 0, 999))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08T10:30:00.1234'), undefined)
})
check('_parseDateTimeNoTz: ^ 锚点（拒绝前缀脏字符）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('x2026-09-08 10:30:00'), undefined)
})
check('_parseDateTimeNoTz: $ 锚点（拒绝后缀脏字符）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:30:00x'), undefined)
})
check('_parseDateTimeNoTz: 边界合法值（1 月/12 月/23 时/59 分/59 秒）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-01-08 10:30:00'), utcMs(2026, 1, 8, 10, 30, 0))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-12-08 10:30:00'), utcMs(2026, 12, 8, 10, 30, 0))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 23:30:00'), utcMs(2026, 9, 8, 23, 30, 0))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:59:00'), utcMs(2026, 9, 8, 10, 59, 0))
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:30:59'), utcMs(2026, 9, 8, 10, 30, 59))
})
check('_parseDateTimeNoTz: 回读校验拒绝宿主滚动（2026-02-30 / 2026-04-31）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-02-30 10:30:00'), null)
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-04-31 10:30:00'), null)
})
check('_parseDateTimeNoTz: 越界字段返回 null（月 0/13、日 0/32、时 24、分 60、秒 60）', () => {
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-00-08 10:30:00'), null)
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-13-08 10:30:00'), null)
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-00 10:30:00'), null)
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-32 10:30:00'), null)
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 24:30:00'), null)
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:60:00'), null)
  assert.strictEqual(Utils._parseDateTimeNoTz('2026-09-08 10:30:60'), null)
})
check('_parseSlashDate: 基本格式与单数字月日', () => {
  assert.strictEqual(Utils._parseSlashDate('2026/09/08'), utcMs(2026, 9, 8))
  assert.strictEqual(Utils._parseSlashDate('2026/9/8'), utcMs(2026, 9, 8))
})
check('_parseSlashDate: ^/$ 锚点与非法格式回落 undefined', () => {
  assert.strictEqual(Utils._parseSlashDate('x2026/09/08'), undefined)
  assert.strictEqual(Utils._parseSlashDate('2026/09/08x'), undefined)
  assert.strictEqual(Utils._parseSlashDate('2026/9/8 10:30'), undefined)
  assert.strictEqual(Utils._parseSlashDate('2026-09-08'), undefined)
})
check('_parseSlashDate: 边界合法值 1 月/12 月/31 日', () => {
  assert.strictEqual(Utils._parseSlashDate('2026/01/08'), utcMs(2026, 1, 8))
  assert.strictEqual(Utils._parseSlashDate('2026/12/08'), utcMs(2026, 12, 8))
  assert.strictEqual(Utils._parseSlashDate('2026/08/31'), utcMs(2026, 8, 31))
})
check('_parseSlashDate: 回读校验拒绝滚动（2026/02/30、2026/04/31）与闰日', () => {
  assert.strictEqual(Utils._parseSlashDate('2026/02/30'), null)
  assert.strictEqual(Utils._parseSlashDate('2026/04/31'), null)
  assert.strictEqual(Utils._parseSlashDate('2026/2/29'), null) // 2026 非闰年
  assert.strictEqual(Utils._parseSlashDate('2024/2/29'), utcMs(2024, 2, 29))
})
check('_parseSlashDate: 越界字段返回 null', () => {
  assert.strictEqual(Utils._parseSlashDate('2026/13/08'), null)
  assert.strictEqual(Utils._parseSlashDate('2026/00/08'), null)
  assert.strictEqual(Utils._parseSlashDate('2026/09/00'), null)
  assert.strictEqual(Utils._parseSlashDate('2026/09/32'), null)
})
check('_parseIsoZ: Z / 毫秒 / 省略秒 / 数字偏移', () => {
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00Z'), utcMs(2026, 9, 8, 10, 30, 0))
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00.123Z'), utcMs(2026, 9, 8, 10, 30, 0, 123))
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30Z'), utcMs(2026, 9, 8, 10, 30, 0))
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00+08:00'), utcMs(2026, 9, 8, 2, 30, 0))
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00-05:00'), utcMs(2026, 9, 8, 15, 30, 0))
})
check('_parseIsoZ: 偏移缺省冒号（+0800）与小写 z（i 标志）', () => {
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00+0800'), utcMs(2026, 9, 8, 2, 30, 0))
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00z'), utcMs(2026, 9, 8, 10, 30, 0))
})
check('_parseIsoZ: 量词/字符类边界（毫秒 1~3 位、偏移两位数字）', () => {
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00.12Z'), utcMs(2026, 9, 8, 10, 30, 0, 120))
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00.1234Z'), undefined)
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00+8:00'), undefined)
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00+08:0'), undefined)
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00+08:aa'), undefined)
})
check('_parseIsoZ: ^/$ 锚点与 T 分隔要求', () => {
  assert.strictEqual(Utils._parseIsoZ('x2026-09-08T10:30:00Z'), undefined)
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00Zx'), undefined)
  assert.strictEqual(Utils._parseIsoZ('2026-09-08 10:30:00Z'), undefined)
})
check('_parseIsoZ: 非补零 ISO 的补零回退（宿主 Invalid 时）', () => {
  assert.strictEqual(Utils._parseIsoZ('2026-12-1T00:00:00Z'), utcMs(2026, 12, 1))
  assert.strictEqual(Utils._parseIsoZ('2026-8-12T00:00:00Z'), utcMs(2026, 8, 12))
  assert.strictEqual(Utils._parseIsoZ('2026-9-8T00:00:00Z'), utcMs(2026, 9, 8))
})
check('_parseIsoZ: 宿主无法解析的合法年月日 → null（不得返回 NaN）', () => {
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T99:99:00Z'), null)
})
check('_parseIsoZ: 边界合法值 1 月/12 月', () => {
  assert.strictEqual(Utils._parseIsoZ('2026-01-08T00:00:00Z'), utcMs(2026, 1, 8))
  assert.strictEqual(Utils._parseIsoZ('2026-12-08T00:00:00Z'), utcMs(2026, 12, 8))
})
check('_parseIsoZ: 回读校验拒绝滚动日期', () => {
  assert.strictEqual(Utils._parseIsoZ('2026-02-30T00:00:00Z'), null)
  assert.strictEqual(Utils._parseIsoZ('2026-04-31T00:00:00Z'), null)
  assert.strictEqual(Utils._parseIsoZ('2026-13-08T00:00:00Z'), null)
  assert.strictEqual(Utils._parseIsoZ('2026-09-32T00:00:00Z'), null)
})
check('日期子函数: 年份取正值（+isoZ[1]）', () => {
  // 取负年份后回读仍自洽（-2026 的 UTC 回读仍是 -2026），只有精确值能抓住
  assert.strictEqual(Utils._parseIsoZ('2026-09-08T10:30:00Z'), utcMs(2026, 9, 8, 10, 30, 0))
  assert.ok(Utils._parseIsoZ('2026-09-08T10:30:00Z') > 0, '2026 年解析结果必须为正时间戳')
  assert.ok(Utils._parseSlashDate('2026/09/08') > 0, '2026 年解析结果必须为正时间戳')
  assert.ok(Utils._parseDateTimeNoTz('2026-09-08 10:30:00') > 0, '2026 年解析结果必须为正时间戳')
})

// ===== getMessageIdentity：统一身份（id > url > 匿名合成键）=====
// 反例（改动前）：既有用例只断言 hasValidId 与 getMessageIdentity 的「一致性」与 valid 布尔，
// 从不断言返回对象的精确形状/键值，也从不构造「历史匿名 id 降级」的判重边界 ——
// 于是 32 个 StringLiteral（字段名 '' / 键前缀 ''）与 11 个 ConditionalExpression 存活。
const anonOf = (m) => Utils.anonKey(
  m.title, m.content, m.posttime, m.shijianchuo, m.pic, m.mall_name, m.price, m.brand, m.catename, m.louzhu
)
check('getMessageIdentity: 非法条目返回精确的 invalid 形状', () => {
  const want = { valid: false, kind: 'invalid', key: '', idKey: '', url: '' }
  for (const bad of [null, undefined, 'x', 1, [], [1]]) {
    assert.deepStrictEqual(Utils.getMessageIdentity(bad), want, `非法条目 ${JSON.stringify(bad)} 必须是 invalid 形状`)
  }
})
check('getMessageIdentity: 数组不算有效条目（即使带 title 等字段）', () => {
  // isValidItem 明确排除数组；若放开，带 title 的数组会被判成有效匿名身份而混进判重索引
  const arr = Object.assign([1], { title: 't', content: 'c' })
  assert.strictEqual(Utils.getMessageIdentity(arr).valid, false, '数组必须不是有效条目')
})
check('getMessageIdentity: id 身份返回精确形状与 id: 前缀', () => {
  assert.deepStrictEqual(Utils.getMessageIdentity({ id: 123 }), { valid: true, kind: 'id', key: 'id:123', idKey: '123', url: '' })
  assert.deepStrictEqual(Utils.getMessageIdentity({ id: 'abc' }), { valid: true, kind: 'id', key: 'id:abc', idKey: 'abc', url: '' })
})
check('getMessageIdentity: 字符串 id 两侧空白被 trim（trim 语义与空串判非）', () => {
  assert.strictEqual(Utils.getMessageIdentity({ id: ' a ' }).idKey, 'a')
  assert.strictEqual(Utils.getMessageIdentity({ id: ' a ' }).key, 'id:a')
  assert.strictEqual(Utils.getMessageIdentity({ id: '  ' }).valid, false, '纯空白 id 不是有效 id')
})
check('getMessageIdentity: 仅 number 且有限才算 id（NaN/Infinity 无效）', () => {
  assert.strictEqual(Utils.getMessageIdentity({ id: Number.NaN }).valid, false)
  assert.strictEqual(Utils.getMessageIdentity({ id: Infinity }).valid, false)
  assert.strictEqual(Utils.getMessageIdentity({ id: 0 }).valid, true, 'id=0 是有效数值 id')
  assert.strictEqual(Utils.getMessageIdentity({ id: 0 }).key, 'id:0')
})
check('getMessageIdentity: 字符串 id 不走数值分支（typeof 判定类型）', () => {
  assert.strictEqual(Utils.getMessageIdentity({ id: 'abc' }).kind, 'id')
  assert.strictEqual(Utils.getMessageIdentity({ id: 'abc' }).key, 'id:abc')
})
check('getMessageIdentity: 继承来的 id 不算本条消息的 id', () => {
  const inherited = Object.create({ id: 'abc' })
  assert.strictEqual(Utils.getMessageIdentity(inherited).valid, false, '原型链 id 必须被忽略')
  assert.strictEqual(Utils.getMessageIdentity(Object.assign(Object.create({ id: 'x' }), { id: 0 })).valid, true, '自有 id 仍有效')
})
check('getMessageIdentity: 继承来的 url 不算本条消息的 url', () => {
  const inherited = Object.create({ url: 'https://example.com/a' })
  assert.strictEqual(Utils.getMessageIdentity(inherited).valid, false, '原型链 url 必须被忽略')
  assert.strictEqual(Utils.getMessageIdentity(inherited).kind, 'invalid')
})
check('getMessageIdentity: url 身份返回精确形状与 url: 前缀', () => {
  const id = Utils.getMessageIdentity({ url: 'https://example.com/a' })
  assert.deepStrictEqual(id, { valid: true, kind: 'url', key: 'url:https://example.com/a', idKey: '', url: 'https://example.com/a' })
})
check('getMessageIdentity: 危险协议 url 不构成 url 身份', () => {
  assert.strictEqual(Utils.getMessageIdentity({ url: 'javascript:alert(1)' }).kind, 'invalid')
})
check('getMessageIdentity: 匿名身份返回精确形状（anonKey 同源）', () => {
  const m = { title: 't', content: 'c' }
  const key = anonOf(m)
  assert.deepStrictEqual(Utils.getMessageIdentity(m), { valid: true, kind: 'anon', key, idKey: '', url: '', anonKey: key })
})
check('getMessageIdentity: 每个字段都参与匿名身份（改一个字段必须换键）', () => {
  const base = { title: 't', content: 'c', posttime: 'p', shijianchuo: 's', pic: 'pic', mall_name: 'mn', price: 'pr', brand: 'br', catename: 'cn', louzhu: 'lz' }
  const baseKey = Utils.getMessageIdentity(base).key
  assert.strictEqual(baseKey, anonOf(base), '匿名键必须与同字段序的 anonKey 完全一致')
  for (const f of ['title', 'content', 'posttime', 'shijianchuo', 'pic', 'mall_name', 'price', 'brand', 'catename', 'louzhu']) {
    const other = Object.assign({}, base, { [f]: base[f] + 'X' })
    assert.notStrictEqual(Utils.getMessageIdentity(other).key, baseKey, `字段 ${f} 必须参与匿名身份`)
  }
})
check('getMessageIdentity: 全字段为空退化为 invalid（不与其它空消息互相吞掉）', () => {
  assert.deepStrictEqual(Utils.getMessageIdentity({}), { valid: false, kind: 'invalid', key: '', idKey: '', url: '' })
})
check('getMessageIdentity: 历史匿名 id + 无 url → 降级为匿名身份（须含全部 10 个字段）', () => {
  const fields = { title: 't', content: 'c', posttime: 'p', shijianchuo: 's', pic: 'pic', mall_name: 'mn', price: 'pr', brand: 'br', catename: 'cn', louzhu: 'lz' }
  const selfKey = anonOf(fields)
  const m = Object.assign({ id: selfKey }, fields)
  assert.deepStrictEqual(Utils.getMessageIdentity(m), { valid: true, kind: 'anon', key: selfKey, idKey: '', url: '', anonKey: selfKey })
})
check('getMessageIdentity: 历史匿名 id + 有 url → 保持 id/url 权威（不得降级）', () => {
  const fields = { title: 't', content: 'c', posttime: 'p', shijianchuo: 's', pic: 'pic', mall_name: 'mn', price: 'pr', brand: 'br', catename: 'cn', louzhu: 'lz' }
  const selfKey = anonOf(fields)
  const m = Object.assign({ id: selfKey, url: 'https://example.com/a' }, fields)
  const got = Utils.getMessageIdentity(m)
  assert.strictEqual(got.kind, 'id', '有 url 时历史匿名 id 不降级（url 在场仍走 id/url 判重）')
  assert.strictEqual(got.key, 'id:' + selfKey)
})
check('getMessageIdentity: 退化键 anon:1505cde7 不享受降级（保持 id 权威）', () => {
  const got = Utils.getMessageIdentity({ id: 'anon:1505cde7' })
  assert.strictEqual(got.kind, 'id', '全空字段退化键不得被当成历史身份哈希')
  assert.strictEqual(got.key, 'id:anon:1505cde7')
})
check('getMessageIdentity: 自身哈希与 id 不符的真实 id 保持 id 权威', () => {
  const got = Utils.getMessageIdentity({ id: 'anon:abc123', title: 't', content: 'c' })
  assert.strictEqual(got.kind, 'id')
  assert.strictEqual(got.key, 'id:anon:abc123')
})

// ===== shallowEqualIgnoringTimestamp：零分配浅层相等快速短路 =====
// 反例（改动前）：只测了少数对象对，null/原始值/数组/数组↔对象/缺键等边界从未覆盖，
// 于是 16 个 ConditionalExpression（含整段条件）、7 个 EqualityOperator、2 个 CallExpression
// （push 被删）与 BlockStatement 空块全部存活。
const shallow = (a, b) => Utils.shallowEqualIgnoringTimestamp(a, b)
check('shallowEqualIgnoringTimestamp: 同引用/同原始值 → true', () => {
  const o = { a: 1 }
  assert.strictEqual(shallow(o, o), true, '同引用对象必须短路为相等')
  assert.strictEqual(shallow(1, 1), true, '同原始值必须短路为相等')
  assert.strictEqual(shallow('a', 'a'), true)
})
check('shallowEqualIgnoringTimestamp: 非对象一侧 → false（不得断言相等）', () => {
  assert.strictEqual(shallow({}, 1), false)
  assert.strictEqual(shallow(1, {}), false)
  assert.strictEqual(shallow(1, 2), false)
  assert.strictEqual(shallow(null, null), true, '同引用短路优先：null === null 直接判等')
  assert.strictEqual(shallow(undefined, undefined), true, '同引用短路优先：undefined === undefined')
  assert.strictEqual(shallow(null, { a: 1 }), false)
  assert.strictEqual(shallow(null, undefined), false)
})
check('shallowEqualIgnoringTimestamp: 字符串 vs 同内容索引对象（键集合相等时不得误判）', () => {
  // typeof 'x' !== 'object'：字符串必须走非对象分支返回 false，不能被 Object.keys 的索引键骗过
  assert.strictEqual(shallow('x', { 0: 'x' }), false)
  assert.strictEqual(shallow({ 0: 'x' }, 'x'), false)
})
check('shallowEqualIgnoringTimestamp: 数组↔普通对象不得判等', () => {
  assert.strictEqual(shallow([1], { 0: 1 }), false)
  assert.strictEqual(shallow([1], [1]), true, '两个同内容数组应短路径相等')
})
check('shallowEqualIgnoringTimestamp: 键集合不同 → false', () => {
  assert.strictEqual(shallow({ a: undefined }, { b: 1 }), false, 'b 缺键时不得因两侧取值都是 undefined 而判等')
  assert.strictEqual(shallow({ a: 1 }, { a: 1, b: 2 }), false)
})
check('shallowEqualIgnoringTimestamp: 同内容对象 → true，值不同 → false', () => {
  assert.strictEqual(shallow({ a: 1, b: 2 }, { a: 1, b: 2 }), true)
  assert.strictEqual(shallow({ a: 1 }, { a: 2 }), false)
  assert.strictEqual(shallow({ a: 1 }, { a: 1 }), true)
})
check('shallowEqualIgnoringTimestamp: 忽略顶层 timestamp 字段', () => {
  assert.strictEqual(shallow({ a: 1, timestamp: 5 }, { a: 1 }), true)
  assert.strictEqual(shallow({ a: 1, timestamp: 1 }, { a: 1, timestamp: 2 }), true)
  assert.strictEqual(shallow({ timestamp: 1 }, { timestamp: 2 }), true, '两侧只剩 timestamp → 忽略后都为空 → 相等')
  assert.strictEqual(shallow({ timestamp: 1 }, {}), true)
})
check('shallowEqualIgnoringTimestamp: 嵌套对象同引用 → true，异引用 → false（交回深排）', () => {
  const inner = { x: 1 }
  assert.strictEqual(shallow({ a: inner }, { a: inner }), true, '同引用嵌套对象必须短路为相等')
  assert.strictEqual(shallow({ a: { x: 1 } }, { a: { x: 1 } }), false, '异引用对象一律交回深排')
})
check('shallowEqualIgnoringTimestamp: 取值抛错的 getter → false（不得崩）', () => {
  const bad = {}
  Object.defineProperty(bad, 'a', { enumerable: true, get () { throw new Error('getter') } })
  assert.strictEqual(shallow(bad, { a: 1 }), false)
  assert.strictEqual(shallow({ a: 1 }, bad), false)
})

// ===== diskSpace：容量上报的全部守卫（注入假 fs）=====
// 反例（改动前）：无任何用例注入 fs，diskSpace 的 33 个存活变异体（13 ConditionalExpression、
// 7 EqualityOperator、BlockStatement 空块、ObjectLiteral 空对象）从未被执行到。
const diskWith = (fsImpl) => createUtils({ safeRe, fs: fsImpl })
const diskStat = (st) => diskWith({ statfsSync: () => st }).diskSpace('/x')
check('diskSpace: 正常统计返回精确容量（bsize 优先于 frsize）', () => {
  assert.deepStrictEqual(diskStat({ bsize: 4096, frsize: 1024, bavail: 10, blocks: 100 }), { freeBytes: 40960, totalBytes: 409600 })
})
check('diskSpace: bsize 缺失或为 0 时回落 frsize', () => {
  assert.deepStrictEqual(diskStat({ frsize: 1024, bavail: 5, blocks: 100 }), { freeBytes: 5120, totalBytes: 102400 })
  assert.deepStrictEqual(diskStat({ bsize: 0, frsize: 2048, bavail: 2, blocks: 10 }), { freeBytes: 4096, totalBytes: 20480 })
})
check('diskSpace: statfsSync 缺失/非函数 → null', () => {
  assert.strictEqual(diskWith({}).diskSpace('/x'), null)
  assert.strictEqual(diskWith({ statfsSync: 'notfn' }).diskSpace('/x'), null)
})
check('diskSpace: statfsSync 抛错 → null（不中断主流程）', () => {
  assert.strictEqual(diskWith({ statfsSync: () => { throw new Error('boom') } }).diskSpace('/x'), null)
})
check('diskSpace: bsize 非有限或 <= 0 → null（0/负/NaN/非数字都拒绝）', () => {
  for (const bsize of [0, -1, Number.NaN, undefined, 'x']) {
    assert.strictEqual(diskStat({ bsize, frsize: 0, bavail: 10, blocks: 10 }), null, `bsize=${String(bsize)} 必须拒绝`)
  }
})
check('diskSpace: bavail 负数 → null；0 合法', () => {
  assert.strictEqual(diskStat({ bsize: 4096, bavail: -1, blocks: 10 }), null)
  assert.deepStrictEqual(diskStat({ bsize: 4096, bavail: 0, blocks: 0 }), { freeBytes: 0, totalBytes: 0 })
})
check('diskSpace: bavail 非有限 → null', () => {
  assert.strictEqual(diskStat({ bsize: 4096, bavail: Number.NaN, blocks: 10 }), null)
  assert.strictEqual(diskStat({ bsize: 4096, bavail: undefined, blocks: 10 }), null)
})
check('diskSpace: blocks 非有限 → totalBytes 为 null，freeBytes 仍上报', () => {
  assert.deepStrictEqual(diskStat({ bsize: 4096, bavail: 10 }), { freeBytes: 40960, totalBytes: null })
  assert.deepStrictEqual(diskStat({ bsize: 4096, bavail: 10, blocks: Number.NaN }), { freeBytes: 40960, totalBytes: null })
})
check('diskSpace: blocks 为 0 合法（totalBytes=0），负数 → null', () => {
  assert.deepStrictEqual(diskStat({ bsize: 4096, bavail: 10, blocks: 0 }), { freeBytes: 40960, totalBytes: 0 })
  assert.deepStrictEqual(diskStat({ bsize: 4096, bavail: 10, blocks: -5 }), { freeBytes: 40960, totalBytes: null })
})
check('diskSpace: totalBytes 是 bsize*blocks（乘法而非除法）', () => {
  assert.strictEqual(diskStat({ bsize: 4096, bavail: 1, blocks: 100 }).totalBytes, 409600)
  assert.strictEqual(diskStat({ bsize: 1000, bavail: 1, blocks: 3 }).totalBytes, 3000)
})

// ===== truncateUtf16 / isModifier：修饰符区间端点 =====
// 反例（改动前）：只测了长度上界与个别 emoji，修饰符判定 isModifier 的 9 个字符类区间
// （ZWJ/VS/组合音标/组合符号/修饰符字母/半角组合符/肤色/VS 补充）的 >= / <= 端点从未被覆盖，
// 14 个 EqualityOperator 与 3 个 ConditionalExpression 因此存活。
check('truncateUtf16: 截断点后的修饰符必须退位（9 个区间的 16 个端点全覆盖）', () => {
  // 0x200D(ZWJ) 由 line 1283/1287 的专用分支处理，不走 isModifier 退位（单独断言）
  for (const cp of [0xFE00, 0xFE0F, 0x0300, 0x036F, 0x1AB0, 0x1AFF, 0x1DC0, 0x1DFF, 0x20D0, 0x20FF, 0xFE20, 0xFE2F, 0x1F3FB, 0x1F3FF, 0xE0100, 0xE01EF]) {
    const ch = String.fromCodePoint(cp)
    assert.strictEqual(Utils.truncateUtf16('A' + ch + 'B', 1), '', `U+${cp.toString(16).toUpperCase()} 是修饰符，截断到 1 必须退位`)
  }
})
check('truncateUtf16: 非修饰符字符不退位（区间外侧与 ZWJ 专用分支）', () => {
  for (const cp of [0x200C, 0x200D, 0x200E, 0xFE10, 0x0370, 0x1B00, 0x1E00, 0x2100, 0xFE30, 0x1F400, 0xE0200, 0x58]) {
    const ch = String.fromCodePoint(cp)
    assert.strictEqual(Utils.truncateUtf16('A' + ch + 'B', 1), 'A', `U+${cp.toString(16).toUpperCase()} 不是（退位用）修饰符`)
  }
})
check('truncateUtf16: 代理对不被切断（高代理后截断退位、完整对保留）', () => {
  assert.strictEqual(Utils.truncateUtf16('👍x', 1), '', '截断点落在高代理后必须退位')
  assert.strictEqual(Utils.truncateUtf16('👍x', 2), '👍', '完整代理对应保留')
  assert.strictEqual(Utils.truncateUtf16('a😀b', 2), 'a', '😀 被切在中间 → 退位到 a')
  assert.strictEqual(Utils.truncateUtf16('a😀b', 3), 'a😀')
})
check('truncateUtf16: 补充平面修饰符紧随基底时退位（👍🏽 不拆散）', () => {
  assert.strictEqual(Utils.truncateUtf16('👍🏽x', 2), '', '👍 后紧跟肤色修饰符 → 退位')
  assert.strictEqual(Utils.truncateUtf16('👍🏽x', 3), '', '仍受修饰符影响 → 继续退位')
  assert.strictEqual(Utils.truncateUtf16('👍🏽', 4), '👍🏽', '完整序列保留')
})
check('truncateUtf16: 变体选择符/组合音标/ZWNJ 组合序列不被拆散', () => {
  assert.strictEqual(Utils.truncateUtf16('❤️x', 1), '', '❤ 后紧跟 VS16 → 退位')
  assert.strictEqual(Utils.truncateUtf16('❤️x', 2), '❤️')
  assert.strictEqual(Utils.truncateUtf16('e\u0301x', 1), '', 'e 后紧跟组合重音 → 退位')
  assert.strictEqual(Utils.truncateUtf16('e\u0301x', 2), 'e\u0301')
})
check('truncateUtf16: ZWJ 序列在末尾 ZWJ 处退位，区域指示符不按修饰符退位', () => {
  assert.strictEqual(Utils.truncateUtf16('👨‍👩‍👧‍👦', 5), '👨‍👩', '末尾 ZWJ 退位，不拆家庭 emoji')
  assert.strictEqual(Utils.truncateUtf16('👨‍👩‍👧‍👦', 8), '👨‍👩‍👧')
  assert.strictEqual(Utils.truncateUtf16('A🇨🇳', 2), 'A', '区域指示符不作为前一字符的修饰符退位（A 必须保留）')
  assert.strictEqual(Utils.truncateUtf16('A🇨🇳', 3), 'A🇨')
})
check('truncateUtf16: max 非正/非有限不截断（max=0 已由文件上方既有用例覆盖，不重复）', () => {
  assert.strictEqual(Utils.truncateUtf16('hello', -1), 'hello')
  assert.strictEqual(Utils.truncateUtf16('hello', Number.NaN), 'hello')
  assert.strictEqual(Utils.truncateUtf16('hello', undefined), 'hello')
})

// ===== _removeActiveTags：主动标签移除 =====
// 反例（改动前）：只经由 sanitizeDecodedHtml 间接覆盖，外层守卫/逐标签预检/独立替换的
// 标志位（'i'/'gi'）与 embed 不在外层守卫的有意不对称从未被断言，15 个变异体存活。
check('_removeActiveTags: 成对主动标签整体移除（含标签内容）', () => {
  assert.strictEqual(Utils._removeActiveTags('before<script>alert(1)</script>after'), 'beforeafter')
  for (const tag of ['style', 'iframe', 'object', 'svg', 'math', 'script']) {
    assert.strictEqual(Utils._removeActiveTags(`<${tag}>INNER</${tag}>`), '', `${tag} 成对标签应整体移除`)
  }
})
check('_removeActiveTags: 大小写不敏感（守卫与逐标签预检都要 i 标志）', () => {
  assert.strictEqual(Utils._removeActiveTags('<SCRIPT>alert(1)</SCRIPT>'), '', '全大写 script 必须整体移除')
  assert.strictEqual(Utils._removeActiveTags('<STYLE>a{}</STYLE>'), '')
  assert.strictEqual(Utils._removeActiveTags('<SCRIPT src=x></SCRIPT >'), '')
})
check('_removeActiveTags: 未闭合主动标签移除（含只有 embed 才有的未闭合分支）', () => {
  assert.strictEqual(Utils._removeActiveTags('<svg onload=alert(1)>'), '')
  assert.strictEqual(Utils._removeActiveTags('<SVG onload=alert(1)>'), '')
  assert.strictEqual(Utils._removeActiveTags('<embed src=x>'), '')
  assert.strictEqual(Utils._removeActiveTags('<base href=x><link rel=x><meta charset=x>'), '')
  assert.strictEqual(Utils._removeActiveTags('<BASE href=x>'), '')
})
check('_removeActiveTags: embed 开/闭标签不对称只断言安全性质（登记为疑似生产缺陷）', () => {
  // 生产 docstring（xbk_utils.js _removeActiveTags）把 embed 列为应移除的主动标签；C6-004 之前
  // 外层守卫与「孤立闭合标签」规则都不含 embed ⇒ 成对 <embed></embed> 只去掉开标签、</embed> 残留。
  // 该不对称从来不是契约（正确行为应整对移除），C6-004 已把四处清单收敛为 ACTIVE_TAGS 单一来源；
  // 本用例作为安全性质回归保留（不把任何一种残留产物写成有意行为）。
  const out = Utils._removeActiveTags('<embed src=x></embed>')
  assert.ok(!/<embed/i.test(out), `不得残留 embed 开标签：${out}`)
  assert.ok(!/on[a-z]+\s*=/i.test(out), `不得残留事件属性：${out}`)
  assert.ok(!/javascript:|vbscript:/i.test(out), `不得残留危险协议：${out}`)
  const armed = Utils._removeActiveTags('<embed src=javascript:alert(1) onload=x></embed>')
  assert.ok(!/javascript:|onload/i.test(armed), `危险载荷不得残留：${armed}`)
})
check('_removeActiveTags: 主动标签清单单一来源——成对/孤立 embed 都整对移除（C6-004）', () => {
  // 反例（改动前）：守卫、逐标签循环、闭合标签清单各少一个 embed ⇒ `<embed></embed>` 只剩
  // `</embed>`、孤立 `</embed>` 原样出网。四处现由 ACTIVE_TAGS 派生，不可能再漂移（含大小写）。
  assert.strictEqual(Utils._removeActiveTags('<embed src=x></embed>'), '', '成对 embed 必须整对移除')
  assert.strictEqual(Utils._removeActiveTags('<EMBED src=x></EMBED>'), '', '大小写不敏感')
  assert.strictEqual(Utils._removeActiveTags('keep</embed>tail'), 'keeptail', '孤立闭合标签移除、周围文本保留')
  assert.strictEqual(Utils._removeActiveTags('<embed src=x>'), '', '空元素常规写法仍由未闭合分支兜底')
})
check('_removeActiveTags: 孤立闭合主动标签移除（gi 标志不可省）', () => {
  assert.strictEqual(Utils._removeActiveTags('</SCRIPT>'), '')
  assert.strictEqual(Utils._removeActiveTags('</script>'), '')
  assert.strictEqual(Utils._removeActiveTags('</style>'), '')
})
check('_removeActiveTags: 普通标签与文本不得误删', () => {
  assert.strictEqual(Utils._removeActiveTags('<div>x</div>'), '<div>x</div>')
  assert.strictEqual(Utils._removeActiveTags('a<b>c'), 'a<b>c')
  assert.strictEqual(Utils._removeActiveTags(''), '')
})
check('_removeActiveTags: 开/闭标签名错配时不跨标签配对删除中间内容', () => {
  // <script>...(错配)</iframe>：不得把中间内容整段删除（旧实现的开/闭交替会），
  // 只由下方「孤立闭合标签」规则去掉 </iframe>，内容 'keep' 必须保留
  assert.strictEqual(Utils._removeActiveTags('<script>keep</iframe>tail'), 'keeptail')
})

// ===== filterHash：过滤规则稳定哈希（含 safeStr / rawStr / typedRawStr / 64 位折叠）=====
// 反例（改动前）：只断言「非空/不相等」，于是 safeStr 的类型前缀与 trim、typedRawStr 的
// 类型前缀与不 trim、字段连接符、两路 djb2 的算术、pingbitime 归一化与「跨天失效」全无覆盖
// （78 个存活变异体集中在 1133-1201）。
// 精确哈希是**跨运行契约**：该值参与 App 的「过滤写入」缓存失效判定，静默变化会让全体用户
// 的 _f 缓存一次性失效/复用错位，故此处锁定字面量（非实现内部细节）。
check('filterHash: 精确哈希锁定（空配置/字符串字段/类型前缀/连接符）', () => {
  assert.strictEqual(Utils.filterHash({}, ''), '1167134403-539606814')
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: '京东' }, ''), '2135914867-3402940783')
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: 'x' }, ''), '1192575579-3838949264')
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: 0 }, ''), '4236287210-1949960067')
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: '0' }, ''), '1356396179-1500339416')
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: true }, ''), '967152683-1692115204')
  assert.strictEqual(Utils.filterHash({}, 'x'), '4254808315-931165534')
  assert.strictEqual(Utils.filterHash({}, 0), '1741276522-2144425411')
  assert.strictEqual(Utils.filterHash({}, '0'), '17733683-2195236006')
  assert.strictEqual(Utils.filterHash({}, true), '1284460587-2928681860')
  assert.strictEqual(Utils.filterHash({}, 'true'), '2386670197-3538803538')
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: 'a', pingbitime: 'abc' }, ''), '3245783266-2197108487')
})
check('filterHash: 空值/符号一律按空维度（不得抛穿）', () => {
  const empty = Utils.filterHash({}, '')
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: null }, ''), empty)
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: undefined }, ''), empty)
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: Symbol('s') }, ''), empty)
  assert.strictEqual(Utils.filterHash({}, undefined), empty)
  assert.strictEqual(Utils.filterHash({}, null), empty)
  assert.strictEqual(Utils.filterHash({}, Symbol('s')), empty)
})
check('filterHash: safeStr 对字符串 trim、对非字符串加 typeof 前缀', () => {
  assert.strictEqual(Utils.filterHash({ pingbibiaoti: 'x ' }, ''), Utils.filterHash({ pingbibiaoti: 'x' }, ''), '字符串先 trim')
  assert.notStrictEqual(Utils.filterHash({ pingbibiaoti: 0 }, ''), Utils.filterHash({ pingbibiaoti: '0' }, ''), '0 与 "0" 必须可区分（typeof 前缀）')
  assert.notStrictEqual(Utils.filterHash({ pingbibiaoti: true }, ''), Utils.filterHash({ pingbibiaoti: 'true' }, ''), 'true 与 "true" 必须可区分')
})
check('filterHash: zkt_gjc 加 typeof 前缀但不 trim（空白语义有意义）', () => {
  assert.notStrictEqual(Utils.filterHash({}, 'x'), Utils.filterHash({}, ' x'), 'zkt_gjc 不得 trim')
  assert.notStrictEqual(Utils.filterHash({}, 'x'), Utils.filterHash({}, 0))
  assert.notStrictEqual(Utils.filterHash({}, '0'), Utils.filterHash({}, 0))
  assert.notStrictEqual(Utils.filterHash({}, 'true'), Utils.filterHash({}, true))
})
check('filterHash: compileState 维度只接受可 String 化的有限形态', () => {
  assert.strictEqual(Utils.filterHash({}, '', 're2=1'), '3663033226-3280688469')
  assert.strictEqual(Utils.filterHash({}, '', 0), '4155696915-3842909584')
  assert.strictEqual(Utils.filterHash({}, '', ''), Utils.filterHash({}, ''), '空字符串与缺省同义')
  assert.notStrictEqual(Utils.filterHash({}, '', 're2=0'), Utils.filterHash({}, '', 're2=1'))
})
check('filterHash: pingbitime 数值归一（5/05/5.0/ 5 同值）', () => {
  const five = Utils.filterHash({ pingbitime: '5' }, '')
  assert.strictEqual(Utils.filterHash({ pingbitime: '05' }, ''), five)
  assert.strictEqual(Utils.filterHash({ pingbitime: '5.0' }, ''), five)
  assert.strictEqual(Utils.filterHash({ pingbitime: ' 5 ' }, ''), five)
})
check('filterHash: 非法 pingbitime 归一为空（无时间过滤维度）', () => {
  const empty = Utils.filterHash({}, '')
  assert.strictEqual(Utils.filterHash({ pingbitime: 'abc' }, ''), empty)
  assert.strictEqual(Utils.filterHash({ pingbitime: '-1' }, ''), empty)
  assert.notStrictEqual(Utils.filterHash({ pingbitime: '0' }, ''), empty, '"0" 归一为 "0"（0 天永不拦截），但不等于空')
})
check('filterHash: pingbitime 数值形式锁定精确哈希', () => {
  assert.strictEqual(Utils.filterHash({ pingbitime: 'abc' }, ''), '1167134403-539606814')
  assert.strictEqual(Utils.filterHash({ pingbitime: '0' }, ''), '3036873395-1678839634')
})
check('filterHash: 多行 ### 规则与数值规则都折入当前 UTC 日期（跨天失效 _f 缓存）', () => {
  const withFixedNow = (iso, fn) => {
    const RealDate = Date
    const fixed = new RealDate(iso).getTime()
    class FakeDate extends RealDate {
      constructor (...args) { if (args.length === 0) super(fixed); else super(...args) }
      static now () { return fixed }
    }
    global.Date = FakeDate
    try { return fn() } finally { global.Date = RealDate }
  }
  const day1 = withFixedNow('2026-09-08T00:00:00Z', () => Utils.filterHash({ pingbitime: '5' }, ''))
  const day2 = withFixedNow('2026-09-09T00:00:00Z', () => Utils.filterHash({ pingbitime: '5' }, ''))
  assert.notStrictEqual(day1, day2, 'pingbitime 数值规则启用时哈希必须随 UTC 日期变化')
  const m1 = withFixedNow('2026-09-08T00:00:00Z', () => Utils.filterHash({ pingbitime: 'cat###5' }, ''))
  const m2 = withFixedNow('2026-09-09T00:00:00Z', () => Utils.filterHash({ pingbitime: 'cat###5' }, ''))
  assert.notStrictEqual(m1, m2, '### 多行规则启用时哈希必须随 UTC 日期变化')
  assert.strictEqual(day1, '454089977-241288782', '固定 2026-09-08 时数值规则的精确哈希')
  assert.strictEqual(m1, '3001522188-1783751140', '固定 2026-09-08 时 ### 规则的精确哈希')
  assert.strictEqual(withFixedNow('2026-01-02T05:06:07Z', () => Utils.filterHash({ pingbitime: '5' }, '')), '453819899-241050448', '日期部分按 UTC 年月日两位补零')
  const noTime1 = withFixedNow('2026-09-08T00:00:00Z', () => Utils.filterHash({ pingbibiaoti: '京东' }, ''))
  const noTime2 = withFixedNow('2026-09-09T00:00:00Z', () => Utils.filterHash({ pingbibiaoti: '京东' }, ''))
  assert.strictEqual(noTime1, noTime2, '未启用时间过滤时不得折入日期（避免每日全量重评）')
  assert.strictEqual(noTime1, '2135914867-3402940783', '未启用时间过滤时与日期无关')
})
check('filterHash: ### 形式保留行内格式（不 Number 归一）', () => {
  assert.notStrictEqual(Utils.filterHash({ pingbitime: 'cat###5' }, ''), Utils.filterHash({}, ''))
  assert.notStrictEqual(Utils.filterHash({ pingbitime: 'cat###5' }, ''), Utils.filterHash({ pingbitime: 'cat###6' }, ''))
})

// parseTime 的入口三态 / trim 语义已与 PlanR 的守卫用例合并为一张参数表（见下方 PlanR 段）。
// 合并前同一批入参（undefined/null/''/纯空白）在 4 个波次里各写一遍，改口径要同步多处。

// ===== _parseNumericTime：8 位日期的 月/日 边界 =====
// 反例（改动前）：8 位 YYYYMMDD 的 4 个边界比较（月 >=1 / <=12、日 >=1 / <=31）无覆盖。
check('_parseNumericTime: 8 位日期边界（月 01/12 合法，00/13 非法）', () => {
  assert.strictEqual(Utils.parseTime('20260108'), utcMs(2026, 1, 8))
  assert.strictEqual(Utils.parseTime('20261208'), utcMs(2026, 12, 8))
  assert.strictEqual(Utils.parseTime('20261308'), null)
  assert.strictEqual(Utils.parseTime('20260008'), null)
})
check('_parseNumericTime: 8 位日期日边界（01/31 合法，00/32 非法）', () => {
  assert.strictEqual(Utils.parseTime('20260901'), utcMs(2026, 9, 1))
  assert.strictEqual(Utils.parseTime('20260930'), utcMs(2026, 9, 30))
  assert.strictEqual(Utils.parseTime('20260900'), null)
  assert.strictEqual(Utils.parseTime('20260932'), null)
})
check('_parseNumericTime: 8 位非法日期回读拒绝（20260230 不得滚动为 03-02）', () => {
  assert.strictEqual(Utils.parseTime('20260230'), null)
  assert.strictEqual(Utils.parseTime('20260231'), null)
})

// ===== isDangerousUrl：空值守卫 =====
check('isDangerousUrl: undefined/null → false（空值守卫）', () => {
  assert.strictEqual(Utils.isDangerousUrl(undefined), false)
  assert.strictEqual(Utils.isDangerousUrl(null), false)
  assert.strictEqual(Utils.isDangerousUrl(''), false)
})

// ===== sanitizeHtmlUrls：空值守卫 + 未加引号 href/src 值清洗 =====
check('sanitizeDecodedHtml: undefined/null → 空串（空值守卫）', () => {
  assert.strictEqual(Utils.sanitizeDecodedHtml(undefined), '')
  assert.strictEqual(Utils.sanitizeDecodedHtml(null), '')
  assert.strictEqual(Utils.sanitizeDecodedHtml(''), '')
})
check('sanitizeHtmlUrls: 未加引号危险协议整体清空为 name=""（\\s* 两侧可选空白）', () => {
  assert.strictEqual(Utils.sanitizeHtmlUrls('<a href=javascript:alert(1)>x</a>'), '<a href="">x</a>')
  assert.strictEqual(Utils.sanitizeHtmlUrls('<img src=vbscript:x>'), '<img src="">')
  assert.strictEqual(Utils.sanitizeHtmlUrls('<a href = javascript:alert(1)>x</a>'), '<a href="">x</a>', '等号两侧空白仍须命中')
  assert.strictEqual(Utils.sanitizeHtmlUrls('<img src =vbscript:x>'), '<img src="">')
})
check('sanitizeHtmlUrls: 合法未加引号 URL 原样保留，属性名精确匹配 href/src', () => {
  assert.strictEqual(Utils.sanitizeHtmlUrls('<a href=https://u.jd.com/a>x</a>'), '<a href=https://u.jd.com/a>x</a>')
  assert.strictEqual(Utils.sanitizeHtmlUrls('<img src=https://x/1.png>'), '<img src=https://x/1.png>')
  // \b(href|src) 只在属性名处命中：`data-href` 的词边界后是 h，仍会命中；用 xhref 验证必须不命中
  assert.strictEqual(Utils.sanitizeHtmlUrls('<a xhref=javascript:alert(1)>x</a>'), '<a xhref=javascript:alert(1)>x</a>', '非属性名（xhref）不得被清洗')
})

// ===== _removeActiveTags 各分支已覆盖；此处补 css 转义与数值实体 =====
check('_decodeCssEscapes: 数值实体边界（cp=0 与 0x10FFFF 合法，超界保留原文）', () => {
  assert.strictEqual(Utils._decodeNumeric(65, '&#65;'), 'A')
  assert.strictEqual(Utils._decodeNumeric(0, '&#0;'), '', 'cp=0 被 String.fromCodePoint(0) 转为 NUL 后由入口统一剥离 → 空串')
  assert.strictEqual(Utils._decodeNumeric(0x10FFFF, '&#x10FFFF;'), String.fromCodePoint(0x10FFFF), 'cp=0x10FFFF 合法')
  assert.strictEqual(Utils._decodeNumeric(0x110000, '&#x110000;'), '&#x110000;', '超界保留原文')
  assert.strictEqual(Utils._decodeNumeric(-1, '&#-1;'), '&#-1;', '负数保留原文')
})

// ===== safeErrorText / safeText：字符串与多类型分支 =====
check('safeErrorText: 字符串/数字/布尔/符号错误原样转文本', () => {
  assert.strictEqual(Utils.safeErrorText('err text'), 'err text')
  assert.strictEqual(Utils.safeErrorText('   '), '', '纯空白字符串不算有效文本 → fallback（默认空串）')
  assert.strictEqual(Utils.safeErrorText(42), '42')
  assert.strictEqual(Utils.safeErrorText(true), 'true')
  assert.strictEqual(Utils.safeErrorText(Symbol('s')), 'Symbol(s)')
})
check('safeErrorText: code 三态（undefined/null/空串都不算有效 code）', () => {
  assert.strictEqual(Utils.safeErrorText({ code: 'ENOENT' }), 'ENOENT')
  assert.strictEqual(Utils.safeErrorText({ code: '' }, 'fb'), 'fb')
  assert.strictEqual(Utils.safeErrorText({ code: null }, 'fb'), 'fb')
  assert.strictEqual(Utils.safeErrorText({ code: undefined }, 'fb'), 'fb')
  assert.strictEqual(Utils.safeErrorText({ code: 0 }, 'fb'), '0', 'code=0 非空值 → safeText(0) = "0"')
})

// ===== truncateUtf16：String() 兜底与 max 守卫 =====
check('truncateUtf16: undefined/null 按空串处理（String 兜底）', () => {
  assert.strictEqual(Utils.truncateUtf16(undefined, 5), '')
  assert.strictEqual(Utils.truncateUtf16(null, 5), '')
})

// ===== isValidItem / hasValidId：数组与空值边界 =====
check('isValidItem: 对象才算有效条目（数组/null/原始值都否）', () => {
  assert.strictEqual(Utils.isValidItem({}), true)
  assert.strictEqual(Utils.isValidItem([]), false, '数组不是有效条目')
  assert.strictEqual(Utils.isValidItem([1]), false)
  assert.strictEqual(Utils.isValidItem(null), false)
  assert.strictEqual(Utils.isValidItem(undefined), false)
  assert.strictEqual(Utils.isValidItem(1), false)
  assert.strictEqual(Utils.isValidItem('x'), false)
  assert.strictEqual(Utils.isValidItem(0), false)
})
check('hasValidId: id 为 undefined/null 都判无效', () => {
  assert.strictEqual(Utils.hasValidId({ id: undefined }), false)
  assert.strictEqual(Utils.hasValidId({ id: null }), false)
  assert.strictEqual(Utils.hasValidId({ id: 0 }), true, 'id=0 有效（数字）')
  assert.strictEqual(Utils.hasValidId({ id: false }), false, '布尔 id 无效')
})

// num 的布尔/空值守卫已并入上方「跨波次合并的参数表」（覆盖不减少，不再单列一块）。

// ===== anonKey：转义序列（% / \ / |）=====
// 反例（改动前）：L1093 的 3 组转义字面量（'%25' / '%5C' / '%7C'）只有「不加转义」的弱断言。
check('anonKey: % → %25、\\ → %5C、| → %7C（精确键值）', () => {
  assert.notStrictEqual(Utils.anonKey('a%b'), Utils.anonKey('a%25b'), '% 已转义 ⇒ 二次转义不等价')
  assert.notStrictEqual(Utils.anonKey('a\\b'), Utils.anonKey('a%5Cb'), '\\ 转义为 %5C')
  assert.notStrictEqual(Utils.anonKey('a|b'), Utils.anonKey('a%7Cb'), '| 转义为 %7C')
  // \ 与 | 互不等价（验证是三组不同替换）
  assert.notStrictEqual(Utils.anonKey('a%b'), Utils.anonKey('a\\b'))
  assert.notStrictEqual(Utils.anonKey('a\\b'), Utils.anonKey('a|b'))
})

// ===== filterHash：rawStr 空值三态（L1128）=====
check('filterHash: rawStr 对 undefined/null/Symbol 一律空维度', () => {
  const empty = Utils.filterHash({}, '')
  assert.strictEqual(Utils.filterHash({ pingbitime: undefined }, ''), empty)
  assert.strictEqual(Utils.filterHash({ pingbitime: null }, ''), empty)
  assert.strictEqual(Utils.filterHash({ pingbitime: Symbol('s') }, ''), empty)
})

// ===== safeGet / 通用：throw 的 toString 不抛穿 =====
check('filterHash: 字段 getter 抛错不崩（safeGet 兜底）', () => {
  const bad = {}
  Object.defineProperty(bad, 'pingbibiaoti', { enumerable: true, get () { throw new Error('getter') } })
  assert.strictEqual(typeof Utils.filterHash(bad, ''), 'string', 'getter 抛错必须被 safeGet 吃掉')
})

// ===== anonKey 精确键值：折叠哈希的两路 djb2 与分隔符（L1095-1105）=====
// 反例（改动前）：只断言「前缀/确定性/不相等」，h1/h2 的乘子（33/31）与内层加法/下标项、
// 多参数连接符与 trim 语义全部无覆盖，9 个靶子存活。
check('anonKey: 单参数与多参数的精确键值（h1/h2 双路 djb2）', () => {
  assert.strictEqual(Utils.anonKey('a'), 'anon:2b5c418ef5a')
  assert.strictEqual(Utils.anonKey('ab'), 'anon:596e26304fc49')
  assert.strictEqual(Utils.anonKey('a', 'b'), 'anon:b87355a5d9a9061')
})
check('anonKey: 多参数用 | 连接（非 | 单参数会被转义，两者不等价）', () => {
  // 多参数 a|b 是「连接符」；单参数 'a|b' 的 | 会转义为 %7C ⇒ 键不同
  assert.notStrictEqual(Utils.anonKey('a', 'b'), Utils.anonKey('a|b'))
  assert.strictEqual(Utils.anonKey('a', 'b'), Utils.anonKey('a', 'b'), '确定性')
})
check('anonKey: 参数两侧空白不 trim（trim 语义）', () => {
  assert.notStrictEqual(Utils.anonKey(' a'), Utils.anonKey('a'), '前导空白必须参与键')
  assert.notStrictEqual(Utils.anonKey('a '), Utils.anonKey('a'), '尾随空白必须参与键')
  assert.notStrictEqual(Utils.anonKey('a', ' b'), Utils.anonKey('a', 'b'))
})
check('anonKey: 参数下标必须参与哈希（i 项进了 h2）', () => {
  // 'ab' 与 'ba' 内容相同但顺序不同 ⇒ 必须不同（下标项与连接顺序共同作用）
  assert.notStrictEqual(Utils.anonKey('ab'), Utils.anonKey('ba'))
  assert.notStrictEqual(Utils.anonKey('a', 'b'), Utils.anonKey('b', 'a'))
  assert.notStrictEqual(Utils.anonKey('x', 'y', 'z'), Utils.anonKey('z', 'y', 'x'))
})
check('anonKey: 首参数为空串时不得残留前导 | （s 初值空串分支）', () => {
  // s 初始 ''，首个非空参数直接作为 s（不加 '|'）；空串参数被 t.trim()!=='' 过滤
  assert.strictEqual(Utils.anonKey('', 'a'), Utils.anonKey('a'), '空串参数应被过滤，不产生前导 |')
  assert.strictEqual(Utils.anonKey('', ''), Utils.anonKey(), '全空退化为无参退化键')
  assert.strictEqual(Utils.anonKey('', '', 'a'), Utils.anonKey('a'), '多个空串参数同样只过滤、不产生分隔符')
})
check('anonKey: 哈希对不同输入有区分力（乘子 33/31 若被改成除法会撞车）', () => {
  const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'ab', 'ba', 'abc', 'aa', 'aaa'].map(s => Utils.anonKey(s))
  assert.strictEqual(new Set(keys).size, keys.length, '这 12 个输入必须两两不同键')
})

// ===== truncateUtf16：s.length <= max 边界（L1252）=====
check('truncateUtf16: s.length === max 原样返回（<= 边界，不是 <）', () => {
  assert.strictEqual(Utils.truncateUtf16('hello', 5), 'hello', '长度恰等于 max 必须原样返回')
  assert.strictEqual(Utils.truncateUtf16('hello', 4), 'hell', '长度超过 1 位才截断')
  assert.strictEqual(Utils.truncateUtf16('hello', 6), 'hello')
})
check('truncateUtf16: 末尾 ZWJ 退位（0x200D 分支的 slice(0,-1)）', () => {
  // 👨 + ZWJ ⇒ 截到 2 位时末位是 ZWJ，必须退位；若 -1 变 +1 会得到长度 3 的错误串
  const man = '\uD83D\uDC68'
  assert.strictEqual(Utils.truncateUtf16(man + '\u200D' + 'x', 2), man, '末尾 ZWJ 退位，基底 emoji 保留')
  assert.strictEqual(Utils.truncateUtf16(man + '\u200D' + 'x', 3), man, 'ZWJ 仍在截断点上 ⇒ 继续退位')
  assert.strictEqual(Utils.truncateUtf16(man + '\u200D' + 'x', 4), man + '\u200D' + 'x', '完整序列原样保留')
  assert.strictEqual(Utils.truncateUtf16('a\u200Db', 2), 'a', '末尾 ZWJ 直接退位（非代理对路径）')
})

// ===== createUtils：fs 注入守卫（L100）=====
check('createUtils: 未注入 fs 时回落 node:fs 本体（与显式注入真实 fs 同源，不抛）', () => {
  const fsm = require('node:fs')
  assert.strictEqual(typeof fsm.statfsSync, 'function', '前提：本机 node:fs 提供 statfsSync')
  const orig = fsm.statfsSync
  let calls = 0
  // 用桩替换真实 statfsSync：① 可**确定性**证明「未注入时回调的是 node:fs 本体」（回落失效 ⇒ 抛错或
  // 拿到 undefined ⇒ null）；② 避免「两次 live statfs 之间容量漂移」造成的环境相关假红（实测踩到过）。
  fsm.statfsSync = () => { calls++; return { bsize: 8, frsize: 4, bavail: 3, blocks: 5 } }
  try {
    const U2 = createUtils({ safeRe })
    assert.deepStrictEqual(U2.diskSpace('/x'), { freeBytes: 24, totalBytes: 40 }, '未注入时必须回调 node:fs 本体的 statfsSync')
    assert.strictEqual(calls, 1, '未注入时对 statfsSync 的调用次数必须为 1')
    const U3 = createUtils({ safeRe, fs: { statfsSync: () => ({ bsize: 4096, frsize: 4096, bavail: 1, blocks: 1 }) } })
    assert.deepStrictEqual(U3.diskSpace('/x'), { freeBytes: 4096, totalBytes: 4096 }, '注入的 fs 必须优先于 node:fs')
    assert.strictEqual(calls, 1, '注入 fs 后不得再调 node:fs（优先关系）')
  } finally {
    fsm.statfsSync = orig
  }
})
check('createUtils: 注入 fs 优先于 node:fs', () => {
  const fake = { statfsSync: 'notfn' }
  const U2 = createUtils({ safeRe, fs: fake })
  assert.strictEqual(U2.diskSpace('/x'), null, '注入的 fs 必须被优先使用（statfsSync 非函数 → null）')
})
check('createUtils: 缺 safeRe 时抛 TypeError', () => {
  assert.throws(() => createUtils({}), /safeRe/)
  assert.throws(() => createUtils({ safeRe: null }), /safeRe/)
})

// ===== filterHash 首参数组（L1126 parts 初值）=====
check('filterHash: 空配置与非空配置哈希不同（parts 初值必须为空数组）', () => {
  const empty = Utils.filterHash({}, '')
  // 空配置的精确哈希已在「filterHash: 精确哈希锁定」用例给出（本文件仅此一处），此处不重复。
  assert.notStrictEqual(Utils.filterHash({ pingbibiaoti: 'x' }, ''), empty)
})

// ===== _stripEventAttrs：单/双引号分支对称（L546-547、L588）=====
// 反例（改动前）：只测了双引号与部分形态，单引号状态分支（valueSQ）与三元
// （ch === '"' ? 'valueDQ' : 'valueSQ'）从未被单独断言 ⇒ 相关分支的 9 个靶子存活。
check('_stripEventAttrs: 单引号值与双引号值都被整体删除（两分支对称）', () => {
  assert.strictEqual(Utils.sanitizeDecodedHtml("<div onclick='alert(1)'>x</div>"), '<div >x</div>')
  assert.strictEqual(Utils.sanitizeDecodedHtml('<div onclick="alert(1)">x</div>'), '<div >x</div>')
  assert.strictEqual(Utils.sanitizeDecodedHtml("<div onerror='a'>x</div>"), '<div >x</div>')
})
check('_stripEventAttrs: 相邻单+双引号事件属性各删一个，分隔符保留为空格', () => {
  assert.strictEqual(Utils.sanitizeDecodedHtml('<div onerror=\'a\' onload="b">x</div>'), '<div  >x</div>')
})
check('_stripEventAttrs: 未加引号事件属性同样删除', () => {
  assert.strictEqual(Utils.sanitizeDecodedHtml('<img src=x onerror=y>'), '<img src=x >')
  assert.strictEqual(Utils.sanitizeDecodedHtml('<div onerrorend=x>'), '<div >')
})
check('_stripEventAttrs: 事件属性名大小写不敏感（gi 标志）', () => {
  assert.strictEqual(Utils.sanitizeDecodedHtml('<div ONCLICK="a">x</div>'), '<div >x</div>')
  assert.strictEqual(Utils.sanitizeDecodedHtml("<div OnError='a'>x</div>"), '<div >x</div>')
})

// ===== truncateUtf16：代理对边界比较（L1270/1271/1273）=====
// 反例（改动前）：>= vs > 的端点在 SURROGATE_LO/HI 与 0xDC00 上从未被边界值打中。
check('truncateUtf16: 孤立高代理在截断点 → 退位（last >= 0xD800 端点）', () => {
  assert.strictEqual(Utils.truncateUtf16('\uD800A', 2), '\uD800A', '长度恰为 max 走提前返回，不进退位循环')
  assert.strictEqual(Utils.truncateUtf16('\uD800A', 1), '', '高代理在截断点 ⇒ 退位到空')
  assert.strictEqual(Utils.truncateUtf16('a\uD800', 2), 'a\uD800', '长度恰为 max 提前返回')
  assert.strictEqual(Utils.truncateUtf16('a\uD800b', 2), 'a', '末尾孤立高代理在截断点退位')
})
check('truncateUtf16: 完整代理对恰在 max 处保留（last >= 0xDC00 端点）', () => {
  assert.strictEqual(Utils.truncateUtf16('\uD83D\uDE00', 2), '\uD83D\uDE00', '完整对长度恰为 max ⇒ 原样返回')
  assert.strictEqual(Utils.truncateUtf16('\uD83D\uDE00A', 2), '\uD83D\uDE00', '低代理后接非修饰符 ⇒ 保留配对')
  assert.strictEqual(Utils.truncateUtf16('\uDC00A', 2), '\uDC00A', '长度恰为 max 提前返回')
  assert.strictEqual(Utils.truncateUtf16('a\uDC00b', 2), 'a', '孤立低代理在截断点退位（前位非高代理）')
})
check('truncateUtf16: 低代理前一位必须是高代理才保留配对（prev >= 0xD800 端点）', () => {
  assert.strictEqual(Utils.truncateUtf16('\uD83D\uDE00A', 2), '\uD83D\uDE00', '前位是高代理 ⇒ 保留配对')
  assert.strictEqual(Utils.truncateUtf16('\uDBFF\uDC00A', 2), '\uDBFF\uDC00', '高代理上界 SURROGATE_HI 处仍配对')
})

// ===== anonKey：折叠哈希的两路 djb2 数值细节（L1095-1105）=====
// 反例（改动前）：h1/h2 的乘子（33/31）、内层 +c、下标项 i、循环上界 i<s.length 都没被边界打中，
// 精确键值断言缺失 ⇒ 9 个靶子存活。以下锁定多组精确键值：任何一处算术变更都会改键。
check('anonKey: 精确键值锁定两路 djb2（乘子/加法/下标项/循环上界）', () => {
  // 'a' / 'ab' 的字面量已在上方「anonKey: 单参数与多参数的精确键值」用例锁定，此处不重复。
  assert.strictEqual(Utils.anonKey('ba'), 'anon:596ec6304fc67', '下标项 i 参与 h2 ⇒ ab 与 ba 不同')
  assert.strictEqual(Utils.anonKey('abc'), 'anon:b8732855d9a8d3c')
  assert.strictEqual(Utils.anonKey('aa'), 'anon:596e25304fc48')
  assert.strictEqual(Utils.anonKey('aaa'), 'anon:b8732a45d9a8d1b')
})
check('anonKey: 长度不同的同前缀键必须不同（循环上界 i<s.length）', () => {
  assert.notStrictEqual(Utils.anonKey('a'), Utils.anonKey('aa'))
  assert.notStrictEqual(Utils.anonKey('aa'), Utils.anonKey('aaa'))
  assert.notStrictEqual(Utils.anonKey('ab'), Utils.anonKey('aba'))
})
check('anonKey: 首字符参与哈希（h1 初值 5381 与首字符混入）', () => {
  assert.notStrictEqual(Utils.anonKey('a'), Utils.anonKey('b'))
  assert.notStrictEqual(Utils.anonKey('x'), Utils.anonKey('y'))
  assert.notStrictEqual(Utils.anonKey(''), Utils.anonKey('a'), '退化键与单字符键不同')
})

// ===== xbk_function_v3 顶层 / Config 口径 / RE2 闸门 / XBK_PROFILE=3 启动画像 / runSingleEntry =====
// 观测方式沿用既有 P1-04：execFileSync(process.execPath, ['-e', probe]) 起子进程；子进程内先按需替
// require.cache（re2 替身 / package.json 版本），再 require('./xbk_function_v3')，把观测到的事实以单行
// PROBE_JSON 打到 stdout，父进程 JSON.parse 后做 strictEqual 精确断言（真假两侧都有）。
// 必须子进程的原因：XBK_PROFILE 与 require.cache 都是进程级状态；本机 execPath 已由
// .local/execpath-shim.js 归一到真 node（既有 P1-04 同路径在本 worktree 为绿）。
const PROBE_PRELUDE = String.raw`
'use strict'
function spy (rel, key, rec) {
  const p = require.resolve(rel)
  const real = require(p)
  const out = Object.assign({}, real)
  rec[key + 'Args'] = rec[key + 'Args'] || []
  out[key] = function () { rec[key] = arguments[0]; rec[key + 'Args'].push(arguments[0]); return real[key].apply(real, arguments) }
  require.cache[p].exports = out
}
function rethrow (fn) { try { fn(); return 'NO_THROW' } catch (e) { return 'THREW:' + e.name } }
const SPY_TARGETS = [['./xbk_utils', 'createUtils'], ['./xbk_formatter', 'createFormatter'], ['./xbk_rules', 'createRuleEngine'], ['./xbk_filter', 'createFilterEngine'], ['./xbk_message_store', 'createMessageStore'], ['./xbk_network', 'createNetwork'], ['./xbk_pusher', 'createPusher'], ['./xbk_app', 'createApp']]
`
const factsProbe = PROBE_PRELUDE + String.raw`
const REC = {}
const warns = []
console.warn = (...a) => { warns.push(a.map(v => String(v)).join(' ')) }
for (const t of SPY_TARGETS) spy(t[0], t[1], REC)
const mod = require('./xbk_function_v3')
const ca = REC.createApp
const sr = REC.createUtils.safeRe
const cu = REC.createRuleEngine.compileUserRegex
const out = {}
out.warnsAfterLoad = warns.length
out.prof = ca.PROFILE3
out.pk = ca.PKG_VERSION
out.marksLen = ca.PROFILE3_BOOT_MARKS.length
out.markFirstType = ca.PROFILE3_BOOT_MARKS.length ? typeof ca.PROFILE3_BOOT_MARKS[0] : 'EMPTY'
out.re2MissingWarning = typeof ca.RE2_MISSING_WARNING === 'string' ? ca.RE2_MISSING_WARNING : String(ca.RE2_MISSING_WARNING)
out.re2WarnStateFile = ca.RE2_WARN_STATE_FILE
out.safeReIsFn = typeof sr
const srA = sr('aa', 'g') // re2 会额外带 u 标志：断言结构 + source/flags，而非渲染串精确值
out.safeReBasic = [typeof srA.test, srA.flags.includes('g'), srA.source === 'aa'].join('|')
out.safeReCacheIdentity = sr('bb', 'g') === sr('bb', 'g')
out.safeReKeyCollision = [sr('cc', 'i').source, sr('cci', '').source]
out.safeReInvalid = rethrow(() => sr('c(', 'g'))
out.warnsAfterInvalid = warns.length
const cuStr = cu('a')
out.cuString = cuStr === null ? 'null' : [typeof cuStr.test, cuStr.flags.includes('i'), cuStr.source === 'a'].join('|')
const cuInvalid = cu('(')
out.cuInvalid = cuInvalid === null ? 'null' : String(cuInvalid)
out.netArgKeys = (REC.createNetworkArgs && REC.createNetworkArgs.length) ? Object.keys(REC.createNetworkArgs[0]).sort().join(',') : '(none)'
out.pusherArgKeys = (REC.createPusherArgs && REC.createPusherArgs.length) ? Object.keys(REC.createPusherArgs[0]).sort().join(',') : '(none)'
const cuNum = cu(123)
out.cuNonString = cuNum === null ? 'null' : String(cuNum)
const C = mod.Config
out.pushUrlDefault = C.api.pushUrl
const savedDomain = C.domain
C.domain = '  https://x.example/  '
out.pushUrlPadded = C.api.pushUrl
C.domain = 'https://x.example///'
out.pushUrlSlashes = C.api.pushUrl
C.domain = 12345
out.pushUrlNonString = C.api.pushUrl
C.domain = savedDomain
const xbkPath = require.resolve('./xbk_function_v3')
const pkgPath = require.resolve('./package.json')
out.versions = {}
const rounds = [['padded', '  7.7.7  '], ['blank', '   '], ['null', null], ['nan', NaN], ['number', 42], ['trimObj', 'TRIM_OBJ'], ['throwPkg', 'THROW_PKG']]
for (const r of rounds) {
  delete require.cache[xbkPath]
  const ver = r[1] === 'TRIM_OBJ' ? { trim: function () { return 'X' } } : r[1]
  if (r[1] === 'THROW_PKG') {
    // 让 require('./package.json') 抛错：preload 到 cache 的坏对象在 getter 上抛
    require.cache[pkgPath] = { id: pkgPath, filename: pkgPath, loaded: true, get exports () { throw new Error('bad json') } }
  } else {
    require.cache[pkgPath] = { id: pkgPath, filename: pkgPath, loaded: true, exports: { version: ver } }
  }
  REC.createApp = null
  require(xbkPath)
  out.versions[r[0]] = REC.createApp ? String(REC.createApp.PKG_VERSION) : '(no-args)'
}
process.stdout.write('\nPROBE_JSON:' + JSON.stringify(out))
`
const profile3Probe = PROBE_PRELUDE + String.raw`
const REC = {}
for (const t of SPY_TARGETS) spy(t[0], t[1], REC)
require('./xbk_function_v3')
const ca = REC.createApp
const marks = ca.PROFILE3_BOOT_MARKS
process.stdout.write('\nPROBE_JSON:' + JSON.stringify({
  prof: ca.PROFILE3,
  names: marks.map(m => (m && typeof m === 'object') ? m.name : String(m)),
  allObjects: marks.every(m => m && typeof m === 'object'),
  allMsNumeric: marks.every(m => m && typeof m.ms === 'number')
}))
`
const noRe2Probe = PROBE_PRELUDE + String.raw`
const re2Path = require.resolve('re2')
require.cache[re2Path] = { id: re2Path, filename: re2Path, loaded: true, exports: null }
const REC = {}
const warns = []
console.warn = (...a) => { warns.push(a.map(v => String(v)).join(' ')) }
for (const t of SPY_TARGETS) spy(t[0], t[1], REC)
const mod = require('./xbk_function_v3')
const ca = REC.createApp
const sr = REC.createUtils.safeRe
const cu = REC.createRuleEngine.compileUserRegex
const r1 = cu('a')
const invalid = rethrow(() => sr('c(', 'g'))
process.stdout.write('\nPROBE_JSON:' + JSON.stringify({
  re2cIsNull: ca.RE2C === null,
  cuString: r1 === null ? 'null' : String(r1),
  invalid,
  warnsAfterInvalid: warns.length
}))
`
const o4CacheProbe = String.raw`
'use strict'
const mod = require('./xbk_function_v3')
let re2Available = false
try { re2Available = Boolean(require('re2')) } catch (e) { re2Available = false }
const out = { re2: re2Available, noClearFinal: -1, evictBound: -1, clearMax: -1, identity: false, sizeAfterClear: -1 }
if (re2Available) {
  // 50 轮「保存」：每轮 7 个不同源码（一次性规则集 ≈ 7 个正则字段）
  const sourcesOf = (round) => Array.from({ length: 7 }, (_, i) => 'o4src' + round + 'x' + i)
  mod.clearUserRegexCache()
  // 对照组（不清）：350 个不同键全留在进程里，只受 USER_RE_CACHE_MAX=256 的淘汰约束
  for (let r = 0; r < 50; r++) for (const src of sourcesOf(r)) mod.compileUserRegex(src)
  out.noClearFinal = mod.userRegexCacheSize()
  for (let i = 0; i < 50; i++) mod.compileUserRegex('o4extra' + i)
  out.evictBound = mod.userRegexCacheSize()
  // 实验组（每轮结束清一次）：只该看到当前这一轮的 7 条
  mod.clearUserRegexCache()
  let max = 0
  for (let r = 0; r < 50; r++) {
    for (const src of sourcesOf(r)) mod.compileUserRegex(src)
    const size = mod.userRegexCacheSize()
    if (size > max) max = size
    mod.clearUserRegexCache()
  }
  out.clearMax = max
  // 同一份源码重复编译必须仍命中同一实例（清空只发生在 revision 变化时，不退化）
  const a = mod.compileUserRegex('o4identical')
  const b = mod.compileUserRegex('o4identical')
  out.identity = a !== null && a === b
  mod.clearUserRegexCache()
  out.sizeAfterClear = mod.userRegexCacheSize()
}
process.stdout.write('\nPROBE_JSON:' + JSON.stringify(out))
`
const entryProbe = String.raw`
'use strict'
const xbk = require('./xbk_function_v3')
const errs = []
const outs = []
console.error = (...a) => { errs.push(a.map(v => String(v)).join(' ')) }
console.log = (...a) => { outs.push(a.map(v => String(v)).join(' ')) }
const cases = [['ok', { pushed: 1, failed: 0 }], ['retryable', { failed: 1, pushed: 0 }], ['permanent', { failed: 1, pushed: 0, failures: [{ message: '接口返回数据格式异常' }] }],
  // C9-002：pushed>0 不再等于成功——1 条成功 + 99 条失败、以及缓存落盘失败，都必须置非零退出码
  ['partial', { pushed: 1, failed: 99, cacheSaved: true, failures: [{ code: 'ETIMEDOUT', message: 'timeout' }] }],
  ['cachefail', { pushed: 1, failed: 0, cacheSaved: false }],
  // R1：run 级锁 busy —— 不是失败：退出码不动，且必须留一行可读的「已有运行」提示
  ['skipped', { total: 0, dedup: 0, filtered: 0, pushed: 0, failed: 0, skipped: true, reason: 'RUN_BUSY', holder: { pid: 4242, startedAt: 1760000000000 } }]]
;(async () => {
  const out = {}
  for (const c of cases) {
    process.exitCode = undefined // 严格模式下 delete process.exitCode 会抛 TypeError
    const before = errs.length
    const beforeOut = outs.length
    await xbk.runSingleEntry({ run: async () => c[1] })
    out[c[0]] = { code: process.exitCode === undefined ? 'unset' : process.exitCode, err: errs.slice(before).join(' | '), out: outs.slice(beforeOut).join(' | ') }
  }
  process.exitCode = 0
  process.stdout.write('\nPROBE_JSON:' + JSON.stringify(out))
})()
`
const probeBaseEnv = Object.assign({}, process.env)
delete probeBaseEnv.XBK_PROFILE
const probeProfile3Env = Object.assign({}, probeBaseEnv, { XBK_PROFILE: '3' })
function runProbe (src, env) {
  const raw = execProbeSync(['-e', src], { cwd: __dirname, encoding: 'utf8', env, maxBuffer: 8 * 1024 * 1024 })
  const lines = raw.trim().split(/\r?\n/)
  const last = lines[lines.length - 1]
  const at = last.indexOf('PROBE_JSON:')
  if (at < 0) throw new Error(`探针未输出 PROBE_JSON（stdout 尾部）：${raw.slice(-200)}`)
  return JSON.parse(last.slice(at + 'PROBE_JSON:'.length))
}
const probeCache = new Map()
function cachedProbe (key, src, env) {
  if (probeCache.has(key)) {
    const v = probeCache.get(key)
    if (v instanceof Error) throw v
    return v
  }
  try { const out = runProbe(src, env); probeCache.set(key, out); return out } catch (e) { probeCache.set(key, e); throw e }
}
const getFacts = () => cachedProbe('facts', factsProbe, probeBaseEnv)
const getProfile3 = () => cachedProbe('profile3', profile3Probe, probeProfile3Env)
const getNoRe2 = () => cachedProbe('nore2', noRe2Probe, probeBaseEnv)
const getEntry = () => cachedProbe('entry', entryProbe, probeBaseEnv)
const MAIN = require('./xbk_function_v3')

// 顶层/PROFILE3 三档口径：非 XBK_PROFILE=3 时不得收集启动画像（PROFILE3 常量与标记数组都被变异过）
check('xbk_function_v3 顶层：XBK_PROFILE 未设置时 PROFILE3=false 且启动画像标记数组为空', () => {
  const out = getFacts()
  assert.strictEqual(out.prof, false, 'XBK_PROFILE 未设置时 PROFILE3 必须为 false')
  assert.strictEqual(out.marksLen, 0, '非 XBK_PROFILE=3 时不得记录任何启动画像标记')
  assert.strictEqual(out.markFirstType, 'EMPTY', '标记数组必须为空数组（不得被字面量变异填成 ["Stryker was here"]）')
})

// XBK_PROFILE=3 启动画像：15 个 require 画像点 + 收尾标记的名字必须精确（名字字面量被大量变异成 ""）
check('XBK_PROFILE=3 启动画像：profile3Require 15 个画像点 + module-load-complete 收尾标记', () => {
  const out = getProfile3()
  assert.strictEqual(out.prof, true, 'XBK_PROFILE=3 时 PROFILE3 必须为 true（===／!== 与字面量 "3" 两侧都要卡）')
  assert.strictEqual(out.allObjects, true, '每个画像标记必须是 {name,ms} 对象（数组字面量变异会注入字符串）')
  assert.strictEqual(out.names[0], 'require:fs', '首个画像点必须是 require:fs')
  for (const n of ['fs', 'xbk_http', 'xbk_agents', 'xbk_storage', 'xbk_failure_policy', 'path', 'package.json', 'xbk_utils', 'xbk_formatter', 'xbk_rules', 'xbk_filter', 'xbk_message_store', 'xbk_network', 'xbk_pusher', 'xbk_app']) {
    assert.strictEqual(out.names.includes('require:' + n), true, `启动画像缺少 require:${n} 标记（实际：${out.names.join(',')}）`)
  }
  assert.deepStrictEqual(out.names.slice(-1), ['module-load-complete'], '收尾标记必须最后写入且名字精确')
  assert.strictEqual(out.allMsNumeric, true, '每个标记的 ms 必须是数字（profile3NowMs 毫秒换算）')
})

// safeRe：缓存键必须含 src/flags 分隔符，同键必须命中同一对象，首条失败必须恰好告警一次
check('safeRe 缓存键与 RE2 闸门：缺分隔符会串键；首条编译失败必须告警一次并仍回落 V8', () => {
  const out = getFacts()
  assert.strictEqual(out.safeReIsFn, 'function', 'createUtils 必须被注入 safeRe 函数')
  assert.strictEqual(out.safeReBasic, 'function|true|true', 'safeRe 必须返回可用正则：有 test、flags 含 g、source 为 aa（re2 会额外带 u，故不锁渲染串）')
  assert.strictEqual(out.safeReCacheIdentity, true, '同 (src,flags) 必须命中同一缓存对象')
  assert.deepStrictEqual(out.safeReKeyCollision, ['cc', 'cci'], '(cc,i) 与 (cci,) 是两种键，不得互相污染缓存（比对 source，避免 re2 的 u 标志干扰）')
  assert.strictEqual(out.warnsAfterLoad, 0, '模块加载期的内部模式不得触发回落告警')
  assert.strictEqual(out.safeReInvalid, 'THREW:SyntaxError', '无效模式在 V8 回落路径上仍必须抛出')
  assert.strictEqual(out.warnsAfterInvalid, 1, '首次 RE2 编译失败必须恰好告警一次（_re2FallbackWarned 初值 false，且 catch 不得被清空）')
})

// 未装 re2 时不得走 RE2 分支（RE2C 为 null 仍尝试 new RE2C 会造出虚假回落告警），用户正则一律跳过
check('safeRe/compileUserRegex：未装 re2 时直接走 V8、用户正则一律跳过且无回落告警', () => {
  const out = getNoRe2()
  assert.strictEqual(out.re2cIsNull, true, '前置条件：re2 替身缺失时注入的 RE2C 必须为 null')
  assert.strictEqual(out.invalid, 'THREW:SyntaxError', '无效模式仍由 V8 抛出')
  assert.strictEqual(out.warnsAfterInvalid, 0, 'RE2C 为 null 时不得触发回落告警（if (RE2C) 守卫被变异即会误报）')
  assert.strictEqual(out.cuString, 'null', '未装 re2 时用户配置正则必须被跳过（不得回退 V8）')
})

// C6-009 续 v3.531（O4-5）：同一份源码重复编译仍命中同一实例；换一批规则（模拟 50 次保存）时，
// 若不按 revision 清空，缓存只受 256 上限约束——「没有线性增长」的判据必须靠 App 侧按 revision 清。
// 回退即红：把 clearUserRegexCache 的 _userReCache.clear() 改成空实现 ⇒ sizeAfterClear 断言红；
// 让 compileUserRegex 每次都新建实例 ⇒ identity 断言红。
check('用户正则缓存生命周期：50 轮 × 7 条不同源码——不清时涨到上限 256，每轮清时 ≤ 8，同源码仍复用同一实例', () => {
  const out = cachedProbe('o4usercache', o4CacheProbe, probeBaseEnv)
  if (!out.re2) {
    console.log('  ⏭ SKIP：本环境 require("re2") 失败，compileUserRegex 一律返回 null（缓存长度恒 0），该项无可观测面')
    return
  }
  assert.strictEqual(out.noClearFinal, 256, `不清时 350 个不同键必须涨到上限 256（实测 ${out.noClearFinal}）`)
  assert.strictEqual(out.evictBound, 256, `再编译 50 个新键也必须仍 ≤ 256（淘汰生效，实测 ${out.evictBound}）`)
  assert.ok(out.clearMax <= 8, `每轮清一次时缓存长度必须只反映当前这一轮（≈7 条），实测峰值 ${out.clearMax}`)
  assert.strictEqual(out.identity, true, '同一份源码重复编译必须命中同一实例（===）')
  assert.strictEqual(out.sizeAfterClear, 0, `clearUserRegexCache 必须真的清空（实测剩余 ${out.sizeAfterClear}）`)
})

// compileUserRegex：非字符串直接 null（typeof 守卫 + || 短路），字符串按注入的 RE2 编译且默认 flags=i
check('compileUserRegex：数字输入直接 null，字符串按默认 flags=i 编译为可用正则', () => {
  const out = getFacts()
  assert.strictEqual(out.cuString, 'function|true|true', '字符串模式必须按默认 flags=i 编译：有 test、flags 含 i、source 为 a（try 体被清空会返回 null）')
  assert.strictEqual(out.cuNonString, 'null', '非字符串（数字）输入必须直接返回 null，不得落到 new RE2C')
})

// RE2 缺失提醒的两个常量口径（跨进程「按天一次」的状态文件名 + 文案尾部安装建议）
check('RE2 缺失提醒常量：re2warn.state 状态文件名与「跳过 + npm install re2」文案', () => {
  const out = getFacts()
  assert.strictEqual(out.re2WarnStateFile, 're2warn.state', '按天命名的状态文件名必须精确')
  assert.strictEqual(typeof out.re2MissingWarning === 'string' && out.re2MissingWarning.startsWith('⚠️'), true, '提醒文案必须以告警符号开头（字面量变异为空串即失败）')
  assert.strictEqual(out.re2MissingWarning.endsWith('npm install re2'), true, '提醒文案必须给出安装建议')
  assert.strictEqual(/跳过/.test(out.re2MissingWarning), true, '提醒文案必须说明用户过滤正则会被跳过')
})

// package.json 版本回退口径：字符串 trim、有限数值转字符串、非法值回退 3.x（五轮 mock + 真实包版本）
check('PKG_VERSION 回退口径：trim、有限数值、null/NaN/带 trim 的脏对象一律回退 3.x', () => {
  const out = getFacts()
  const realVersion = require('./package.json').version
  assert.strictEqual(out.pk, realVersion, `版本必须取 package.json 的 version（实际 ${out.pk}）`)
  assert.strictEqual(out.versions.padded, '7.7.7', '字符串版本必须经过 trim')
  assert.strictEqual(out.versions.null, '3.x', 'version=null 必须回退 3.x')
  assert.strictEqual(out.versions.nan, '3.x', 'version=NaN（非有限数值）必须回退 3.x（Number.isFinite 守卫）')
  assert.strictEqual(out.versions.number, '42', '有限数值版本必须转成字符串')
  assert.strictEqual(out.versions.trimObj, '3.x', '带 trim 的非字符串脏对象不得被当成合法版本（typeof/&& 守卫）')
  // 反例（改动前）：纯空白版本、以及 require('./package.json') 直接抛错两条路径都没覆盖——
  // 前者只在 v.trim() !== '' 成立时才回退 3.x（==/去 trim/空串字面量三个变异体在此可区分），
  // 后者只在 catch 分支回退初值 3.x（初值被改成 "" 时可区分）。
  assert.strictEqual(out.versions.blank, '3.x', 'version 为纯空白串必须回退 3.x（v.trim() !== \'\' 守卫）')
  assert.strictEqual(out.versions.throwPkg, '3.x', 'package.json 读取抛错时必须回退初值 3.x（catch 分支）')
  assert.strictEqual(out.cuInvalid, 'null', 'compileUserRegex 对无效模式必须返回 null（catch 体不得被清空）')
  assert.strictEqual(out.netArgKeys, 'Config,PKG_VERSION,PROFILE3,RETRYABLE_CODES,Utils,crypto,fetchJson,getNotify,logger,prewarmDns',
    'createNetwork 必须收到完整的 10 键注入对象（ObjectLiteral 变 {} 或丢键即红）')
  // C8-006：注入面收窄为工厂真正解构的两个键。此前这里断言的是 'Utils,getNotify,looksLikeHtmlLinear'
  // 三键串——它把「组合根往 createPusher 塞了一个工厂根本不读的键」钉成了参数契约（死接线被冻结）。
  // 出口门槛自 v3.273 起是 looksLikeHtmlEnvelope（xbk_pusher 内部实现），不再是注入项，故期望串收窄为
  // 两键：这条断言仍然防「ObjectLiteral 变 {} 或丢键」（丢失真实依赖即红），只是不再要求那个死键。
  assert.strictEqual(out.pusherArgKeys, 'Utils,getNotify',
    'createPusher 必须只收到工厂解构的 2 键注入对象（ObjectLiteral 变 {} 或丢键即红；多塞死键同样即红）')
  // 死接线不得回潮：组合根注入的键必须与 xbk_pusher 里解构的键逐字一致
  const pusherFactorySrc = require('node:fs').readFileSync(require('node:path').join(__dirname, 'xbk_pusher.js'), 'utf8')
  const factoryHead = /function createPusher\s*\(\s*\{([^}]*)\}/.exec(pusherFactorySrc)
  assert.ok(factoryHead, 'xbk_pusher 必须仍以 function createPusher ({ ... }) 形态声明注入面')
  // 显式码元序比较器（Sonar javascript:S2871 要求 sort() 带比较函数）：默认 sort() 对字符串正是
  // 逐 UTF-16 码元比较，把它写实后断言值一字不变；刻意不用消息里建议的 localeCompare——它随宿主
  // ICU/locale 变序，会与 out.pusherArgKeys（默认 sort 的码元序）错开，断言随机器漂移。
  const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  assert.strictEqual(factoryHead[1].split(',').map(s => s.trim()).filter(Boolean).sort(byCodeUnit).join(','),
    out.pusherArgKeys,
    '组合根注入的键必须与 createPusher 解构的键逐字一致（多传的键是死接线，少传会静默 undefined）')
})

// Config 默认口径（README/SYSTEM_CONTRACT 配置节）：过滤默认全空、健康/日报/诊断/磁盘余量精确值
check('Config 默认口径：过滤默认全空（v3.176）+ 告警/日报/通道健康/诊断/磁盘余量精确值', () => {
  const C = MAIN.Config
  assert.deepStrictEqual(C.filter, {
    pingbifenlei: '',
    pingbibiaoti: '',
    zhanxianbiaoti: '',
    pingbibiaotiplus: '',
    pingbineirong: '',
    zhanxianneirong: '',
    pingbineirongplus: '',
    pingbilouzhu: '',
    zhanxianlouzhu: '',
    pingbilouzhuplus: '',
    pingbitime: '5'
  }, 'v3.176 起默认过滤配置必须全空（不得回填个人配置，如 pingbibiaotiplus 等六个空串默认值）')
  assert.strictEqual(C.keyword.zkt_gjc, '')
  assert.deepStrictEqual(C.alert, { enabled: true, intervalMs: 3600000 }, '接口异常告警默认开启且限频 1 小时')
  assert.deepStrictEqual(C.report, { enabled: true }, '运行日报默认开启')
  assert.deepStrictEqual(C.channelHealth, { enabled: true, consecutiveFailures: 3, intervalMs: 3600000 }, '通道健康阈值与限频口径')
  assert.deepStrictEqual(C.diagnostics, { filterLog: { enabled: true, maxDetailsPerRun: 100, includePassed: false } }, '过滤诊断默认口径')
  assert.deepStrictEqual(C.storage, { minFreeBytes: 50 * 1024 * 1024 }, '磁盘余量阈值 50MiB（对象字面量与算术都要卡）')
  assert.strictEqual(C.storage.minFreeBytes, 52428800, '50*1024*1024 必须精确等于 52428800')
})

// 其余 README 配置口径（通道超时、推送模式/截断、缓存、模板、时序）——顺序与并行模式的默认值
check('Config 其余口径：通道超时/重试、推送模式与截断、缓存上限与目录、模板与推送间隔', () => {
  const C = MAIN.Config
  assert.strictEqual(C.api.timeout, 5000, '通道超时 5000ms')
  assert.strictEqual(C.api.retry, 2, '通道重试 2 次')
  assert.deepStrictEqual(C.push, { mode: 'parallel', parallelLimit: 10, titleMax: 100, contentMax: 3000, maxPerRun: 100 }, '推送默认并行模式与截断/单轮上限')
  assert.deepStrictEqual(C.cache, { maxSize: 10000, dir: 'xianbaoku_cache' }, '缓存上限与目录（与 Config.cache.dir 同源）')
  assert.deepStrictEqual(C.template, { title: '【{分类名}】{标题}', content: '{Html内容}<br><copy data-clipboard-text="{纯文本内容}" style="display:inline-block;padding:10px 18px;border-radius:999px;background:#07c160;color:#fff;font-size:15px;font-weight:600;text-decoration:none">复制正文</copy>' }, '推送模板默认值：HTML 正文 + 复制正文按钮（v3.539）')
  assert.deepStrictEqual(C.timing, { pushInterval: 0, finalWait: 0 }, '顺序/并行补位间隔默认 0')
})

// pushUrl 拼接口径：domain trim + 去尾斜杠（v3.94 双斜杠 404 防御）+ 非字符串 domain 退化为空串（R2）
check('pushUrl 拼接：domain 两端 trim、尾斜杠全去、非字符串 domain 退化为空串且不抛异常', () => {
  const C = MAIN.Config
  const saved = C.domain
  try {
    C.domain = 'https://new.ixbk.net'
    assert.strictEqual(C.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', 'README 契约路径 /plus/json/push.json')
    C.domain = '  https://x.example/  '
    assert.strictEqual(C.api.pushUrl, 'https://x.example/plus/json/push.json', 'domain 两端空白必须被 trim（丢 trim 会留下空白）')
    C.domain = 'https://x.example///'
    assert.strictEqual(C.api.pushUrl, 'https://x.example/plus/json/push.json', 'domain 尾斜杠必须全部去掉')
    C.domain = 12345
    assert.strictEqual(C.api.pushUrl, '/plus/json/push.json', 'domain 非字符串（脏配置）退化为空串，不得抛异常')
    C.domain = { a: 1 }
    assert.strictEqual(C.api.pushUrl, '/plus/json/push.json', 'domain 对象同样退化为空串')
    C.domain = null
    assert.strictEqual(C.api.pushUrl, '/plus/json/push.json', 'domain null 同样退化为空串')
  } finally { C.domain = saved }
  assert.strictEqual(C.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', 'domain 已还原，默认 pushUrl 不得被上例污染')
})

// runSingleEntry 失败语义：决策为 null 不动退出码；retryable/permanent 置 1 且文案区分不可恢复/可重试
check('runSingleEntry：无失败不动退出码；全失败置 1 且 retryable/permanent 文案与原因精确', () => {
  const out = getEntry()
  assert.strictEqual(out.ok.code, 'unset', '无失败摘要不得设置 process.exitCode（if (decision) 被变异即会误设）')
  assert.strictEqual(out.ok.err, '', '无失败摘要不得输出任何失败文案')
  assert.strictEqual(out.retryable.code, 1, '全部失败（原因未结构化）必须置非零退出码')
  assert.strictEqual(out.retryable.err.startsWith('程序运行失败（ALL_PUSH_FAILED_UNKNOWN）：可重试'), true, `可重试文案与原因必须精确（实际：${out.retryable.err}）`)
  assert.strictEqual(out.permanent.code, 1, '永久失败必须置非零退出码')
  assert.strictEqual(out.permanent.err.startsWith('程序运行失败（') && out.permanent.err.includes('不可恢复'), true, `永久失败文案必须是「不可恢复」（实际：${out.permanent.err}）`)
  assert.strictEqual(out.permanent.err.includes('可重试'), false, '永久失败不得被写成可重试（=== 被变异成 !== 即失败）')
  // C9-002：pushed>0 曾无条件判成功（1 条成功 + 99 条失败 → 退出码 0、告警不触发）；
  // cacheSaved 曾从未被分类器读取（成功记录没落盘也判绿）。两者都必须置非零退出码。
  assert.strictEqual(out.partial.code, 1, '1 条成功 + 99 条失败必须置非零退出码（旧实现返回 null）')
  assert.strictEqual(out.partial.err.startsWith('程序运行失败（PARTIAL_MESSAGE_FAILURE）：可重试'), true,
    `部分失败必须点名 PARTIAL_MESSAGE_FAILURE（实际：${out.partial.err}）`)
  assert.strictEqual(out.cachefail.code, 1, '缓存落盘失败必须置非零退出码（旧实现 pushed>0 判绿）')
  assert.strictEqual(out.cachefail.err.startsWith('程序运行失败（CACHE_SAVE_FAILED）：可重试'), true,
    `缓存落盘失败必须点名 CACHE_SAVE_FAILED（实际：${out.cachefail.err}）`)
  // R1：run 级锁 busy（另一进程正在跑）不是失败——退出码不动、不报失败，但必须留一行可读提示。
  assert.strictEqual(out.skipped.code, 'unset', 'busy（skipped）不得置非零退出码：调度器不该把它当失败')
  assert.strictEqual(out.skipped.err, '', `busy 不得输出任何失败文案（实际：${out.skipped.err}）`)
  assert.strictEqual(out.skipped.out, '已有运行在跑（pid=4242, started=2025-10-09 16:53:20），本轮跳过',
    `busy 必须打印「已有运行」提示（实际：${out.skipped.out}）`)
})

// ===== 补测 PlanH：hasValidId 的守卫与类型分支（父代理按 instrumenter 逐 id 定位后补齐）=====
// 反例（改动前）：既有用例只覆盖了「有/无 id 字段、空串、null 对象、继承 id」，
// L1064 的形状守卫（undefined/null/typeof/Array）与 L1072 的 undefined/null 判定、
// 以及 typeof 分支的布尔/对象/Symbol 等脏数据全部没被测到 ⇒ 14 个条件/逻辑/布尔变异体存活。
check('PlanH hasValidId: undefined 与各类非对象一律无效（typeof 守卫逐项）', () => {
  assert.strictEqual(Utils.hasValidId(undefined), false, 'undefined 必须无效（缺 undefined 分支会被 safeGet 抛/误判）')
  assert.strictEqual(Utils.hasValidId(42), false, '数字不是对象，必须无效')
  assert.strictEqual(Utils.hasValidId('abc'), false, '字符串不是对象，必须无效')
  assert.strictEqual(Utils.hasValidId(true), false, '布尔不是对象，必须无效')
  assert.strictEqual(Utils.hasValidId(Symbol('s')), false, 'Symbol 不是对象，必须无效')
  assert.strictEqual(Utils.hasValidId(() => {}), false, '函数不是对象（typeof function），必须无效')
})

check('PlanH hasValidId: 数组一律无效，即便带自定义 id 属性', () => {
  assert.strictEqual(Utils.hasValidId([]), false, '空数组必须无效')
  assert.strictEqual(Utils.hasValidId([1, 2]), false, '非空数组必须无效')
  const arr = []
  arr.id = 123 // 带自定义 id 属性的数组仍不算有效条目（与 isValidItem 同口径）
  assert.strictEqual(Utils.hasValidId(arr), false, '带 id 属性的数组必须无效（Array.isArray 守卫）')
})

check('PlanH hasValidId: id 为 undefined/null 无效，但其它的假值（0/空格串）另有口径', () => {
  assert.strictEqual(Utils.hasValidId({ id: undefined }), false, '自有但值为 undefined ⇒ 无效')
  assert.strictEqual(Utils.hasValidId({ id: null }), false, '自有但值为 null ⇒ 无效')
  assert.strictEqual(Utils.hasValidId({ id: 0 }), true, '数字 0 是有效 id（Number.isFinite(0) 为真）')
  assert.strictEqual(Utils.hasValidId({ id: '   ' }), false, '纯空白串 trim 后为空 ⇒ 无效')
  assert.strictEqual(Utils.hasValidId({ id: ' a ' }), true, '含内容的串 trim 后非空 ⇒ 有效')
})

check('PlanH hasValidId: 数字 id 只认有限值（NaN/Infinity 无效）', () => {
  assert.strictEqual(Utils.hasValidId({ id: Number.NaN }), false, 'NaN 不是有限数 ⇒ 无效')
  assert.strictEqual(Utils.hasValidId({ id: Infinity }), false, 'Infinity 不是有限数 ⇒ 无效')
  assert.strictEqual(Utils.hasValidId({ id: -Infinity }), false, '-Infinity 不是有限数 ⇒ 无效')
  assert.strictEqual(Utils.hasValidId({ id: -1 }), true, '负整数仍是有限数 ⇒ 有效（语义依数据源）')
  assert.strictEqual(Utils.hasValidId({ id: 1.5 }), true, '有限小数 ⇒ 有效')
})

check('PlanH hasValidId: 布尔/对象/数组/Symbol 等脏数据 id 一律无效', () => {
  assert.strictEqual(Utils.hasValidId({ id: true }), false, '布尔 id 必须无效（typeof 分支的兜底 false）')
  assert.strictEqual(Utils.hasValidId({ id: false }), false, '布尔 id 必须无效')
  assert.strictEqual(Utils.hasValidId({ id: {} }), false, '对象 id 必须无效')
  assert.strictEqual(Utils.hasValidId({ id: [] }), false, '数组 id 必须无效')
  assert.strictEqual(Utils.hasValidId({ id: Symbol('x') }), false, 'Symbol id 必须无效')
})

check('PlanH hasValidId: 异常 id getter 必须按无效处理且不抛穿', () => {
  const throwing = {}
  Object.defineProperty(throwing, 'id', { get () { throw new Error('boom') }, enumerable: true, configurable: true })
  let threw = false
  let ret
  try { ret = Utils.hasValidId(throwing) } catch (e) { threw = true }
  assert.strictEqual(threw, false, 'getter 抛错不得冒泡（safeGet 必须兜住）')
  assert.strictEqual(ret, false, '异常 getter 的 id 按无效处理')
})

check('PlanH hasValidId 与 getMessageIdentity 对同一批输入结论一致（防两入口分裂）', () => {
  const cases = [undefined, null, 42, 'abc', true, [], { }, { id: '' }, { id: '   ' }, { id: 0 }, { id: Number.NaN }, { id: 'abc' }, { id: 123 }]
  for (const m of cases) {
    const byId = Utils.hasValidId(m)
    const ident = Utils.getMessageIdentity(m)
    const byIdentity = ident.valid && ident.kind === 'id'
    assert.strictEqual(byId, byIdentity, `同一输入两入口必须一致：${JSON.stringify(m)} ⇒ hasValidId=${byId} / identity.kind=${ident.kind}`)
  }
})

// ===== 补测 PlanI：_parseFallback 的三个分支与守卫正则（该函数可直接经 createUtils 取得）=====
// 反例（改动前）：既有 parseTime 用例只断言少数格式的**最终值**，而补 Z 分支/宿主宽松解析/回退
// 三条路径的结果在多数输入上相同 ⇒ L234/L237/L241/L244 共 36 个条件/正则/字面量变异体全部存活。
// 本轮直接调 _parseFallback（它在 createUtils 返回对象上可用），断言 UTC 语义与分支归属。
check('PlanI _parseFallback: 无时区标记的 ISO/空格格式必须按 UTC 解析（补 Z 分支）', () => {
  const P = (s) => Utils._parseFallback(s)
  // 这两个格式是补 Z 分支的**目标**：不补 Z 会按宿主本地时区解析 —— CI 恒为 UTC，
  // 故用“与带 Z 的同一时刻相等”来锁定语义（本地解析在 UTC 下会得到相同值，故再断言**不含 Z 时也一致**）。
  assert.strictEqual(P('2026-08-01T10:30:00'), Date.UTC(2026, 7, 1, 10, 30, 0), 'ISO 无时区必须按 UTC（补 Z 分支）')
  assert.strictEqual(P('2026-08-01 10:30:00'), Date.UTC(2026, 7, 1, 10, 30, 0), '空格分隔无时区必须按 UTC（补 Z + 空格转 T）')
  // 已是 UTC 标记的输入走 else 分支，结果必须与补 Z 分支**一致**（两分支口径统一）
  assert.strictEqual(P('2026-08-01T10:30:00Z'), P('2026-08-01T10:30:00'), '带 Z 与不带 Z 必须得到同一时刻')
})

check('PlanI _parseFallback: 带显式偏移的输入不得被补 Z（守卫必须认出偏移后缀）', () => {
  const P = (s) => Utils._parseFallback(s)
  // 偏移后缀守卫：若 /[+-]\d{2}:?\d{2}$/ 被削（如丢掉 $ 或量词），'...+08:00' 会被误补 Z 而偏移失效
  assert.strictEqual(P('2026-08-01T10:30:00+08:00'), Date.UTC(2026, 7, 1, 2, 30, 0), '+08:00 必须生效（不得被补 Z 覆盖）')
  assert.strictEqual(P('2026-08-01T10:30:00-05:00'), Date.UTC(2026, 7, 1, 15, 30, 0), '-05:00 必须生效（负号也是合法偏移）')
  assert.strictEqual(P('2026-08-01T10:30:00+0800'), Date.UTC(2026, 7, 1, 2, 30, 0), '无冒号偏移 +0800 同样必须被认出（:? 可选）')
})

check('PlanI _parseFallback: 小写 z 也算时区标记（[Zz] 字符类）', () => {
  const P = (s) => Utils._parseFallback(s)
  assert.strictEqual(P('2026-08-01t10:30:00z'), Date.UTC(2026, 7, 1, 10, 30, 0), '小写 t/z 必须被 [Zz] 与宽松解析接受')
})

check('PlanI _parseFallback: 单数字月日的 T 格式与空格格式必须同口径（v3.171 回退）', () => {
  const P = (s) => Utils._parseFallback(s)
  // '2026-8-1T10:30' 曾 Invalid 返回 null，而空格格式有效 —— v3.171 用第二个回退统一
  // C5-011：这里**不锁具体时刻**。这三条输入在 parseTime 上先被 _parseDateTimeNoTz（日期段 [-/]、
  // 秒可选）命中并直接返回 Date.UTC ⇒ 本函数在产品路径上不可达；而它对「非补零 ISO / 斜杠」的
  // 宽松解析落到 new Date(s)（宿主本地时区）⇒ 锁 Date.UTC 的写法在 UTC 宿主恒绿、CST 宿主必红
  // （假契约 + 本地假红）。只锁跨时区恒真的口径：可解析 + 三种写法同值（v3.171 要的就是这个）。
  // UTC 契约改在下一条用例里经产品入口 parseTime 断言。
  const values = ['2026-8-1T10:30', '2026-8-1 10:30', '2026/8/1 10:30'].map((s) => {
    const v = P(s)
    assert.strictEqual(typeof v, 'number', `_parseFallback(${s}) 必须宽松解析出毫秒数，不得返回 null`)
    assert.ok(Number.isFinite(v), `_parseFallback(${s}) 必须是有限毫秒数`)
    return v
  })
  assert.strictEqual(values[1], values[0], '空格分隔必须与 T 分隔同值（第二次回退把 T 转空格）')
  assert.strictEqual(values[2], values[0], '斜杠格式必须与 T/空格格式同值（同一兜底解析）')
})

check('PlanI parseTime: 单数字月日与斜杠格式必须按 UTC 解析（宿主时区无关）', () => {
  // C5-011：这是产品真正走的路径（_parseDateTimeNoTz 的日期段是 [-/]、秒可选，先于 _parseFallback
  // 命中并返回 Date.UTC）。断言必须两档 TZ 都为真 —— 否则「只在 UTC 宿主成立」的用例既给本地
  // 开发机假红、又在 CI 上假绿（锁的契约根本不是产品行为）。
  for (const s of ['2026-8-1T10:30', '2026-8-1 10:30', '2026/8/1 10:30', '2026/08/01 10:30', '2026/8/1 10:30:00']) {
    assert.strictEqual(Utils.parseTime(s), Date.UTC(2026, 7, 1, 10, 30, 0), `${s} 必须按 UTC 解析（与宿主时区无关）`)
  }
  assert.strictEqual(Utils.parseTime('2026/8/1 10:30'), Utils.parseTime('2026-08-01 10:30:00'),
    '斜杠与连字符、单双数字月日、有无秒 必须得到同一时刻')
})

check('PlanI _parseFallback: 完全无法解析时返回 null（不得返回 NaN/Invalid Date）', () => {
  const P = (s) => Utils._parseFallback(s)
  assert.strictEqual(P('not-a-date-at-all'), null, '垃圾串必须返回 null')
  assert.strictEqual(P(''), null, '空串必须返回 null')
  assert.strictEqual(P('2026-13-45T99:99:99'), null, '越界字段必须返回 null 而不是 NaN')
})

// ===== 补测 PlanJ：_attrSegAt / _protectAttrPairs（安全清洗链的「属性对定位与保护」）=====
// 反例（改动前）：这两个函数可直接经 createUtils 取得，但既有用例只经 sanitizeDecodedHtml 间接覆盖，
// 其**返回值形状**（name/segStart/closeEnd）与「保护/不保护」的分类从未被直接断言 ⇒ 28 个靶子存活。
// 这两处是安全路径（SYSTEM_CONTRACT「推送」条：事件属性与危险 URL 的剥离必须在解码之后，
// 且伪属性对不得占位真实 on* 属性），故断言按注释里记载的真实攻击载荷写。
check('PlanJ _attrSegAt: 名称/段起点/闭合位置三字段必须精确', () => {
  const u = Utils
  // 调用约定（照 _protectAttrPairs 内部）：正则 /=\s*(["'])/gi 的 match，index 指向 '='，lastStart 指向值首字符
  const html = '<a href="x">'
  const re = /=\s*(["'])/gi
  const m = re.exec(html)
  assert.strictEqual(m.index, 7, '前置：等号在 index 7')
  const seg = u._attrSegAt(html, m, re.lastIndex)
  assert.strictEqual(seg.name, 'href', 'name 必须是等号左侧的属性名')
  assert.strictEqual(html.slice(seg.segStart, seg.closeEnd), 'href="x"', 'segStart..closeEnd 必须恰好覆盖属性对（含闭合引号）')
  assert.strictEqual(seg.closeEnd, html.indexOf('"', re.lastIndex) + 1, 'closeEnd 必须紧贴闭合引号之后')
})

check('PlanJ _attrSegAt: 无闭合引号必须返回 null（不得给出半截段）', () => {
  const html = '<a href="x'
  const re = /=\s*(["'])/gi
  const m = re.exec(html)
  assert.strictEqual(Utils._attrSegAt(html, m, re.lastIndex), null, '未闭合引号必须返回 null（调用方据此原样保留余下文本）')
})

check('PlanJ _attrSegAt: 属性名前的空白/分隔符不得进入段（runEnd 回退语义）', () => {
  const html = '<a   data-x ="y">'
  const re = /=\s*(["'])/gi
  const m = re.exec(html)
  const seg = Utils._attrSegAt(html, m, re.lastIndex)
  assert.strictEqual(seg.name, 'data-x', '名称必须只含 [\\w:.-] 连续段（含连字符）')
  assert.strictEqual(html[seg.segStart], 'd', '段起点必须落在名称首字符，不得含前置空白')
  assert.strictEqual(html.slice(seg.segStart, seg.closeEnd), 'data-x ="y"', '段必须从名称首字符起到闭合引号止')
})

check('PlanJ _protectAttrPairs: 合法属性对被占位、on* 事件属性必须留在明文里', () => {
  const u = Utils
  const r = u._protectAttrPairs('<img src="a.png" onerror="alert(1)">')
  // 返回 { html, attrStore }：普通属性对抽进 attrStore，html 里留 \u0001N\u0001 占位
  assert.strictEqual(Array.isArray(r.attrStore), true, 'attrStore 必须是数组（存放被保护的属性对原文）')
  assert.deepStrictEqual(r.attrStore, ['src="a.png"'], '普通属性对必须被整体保护进 attrStore（逐字）')
  assert.strictEqual(r.html.includes('src="a.png"'), false, '被保护的属性对不得留在 html 明文里')
  const SOH = String.fromCharCode(1) // 占位符定界符（避免在正则字面量里写控制字符，standard no-control-regex）
  assert.strictEqual(r.html.includes(SOH + '0' + SOH), true, 'html 里必须留下 0 号占位符（形如 SOH+N+SOH）')
  assert.strictEqual(r.html.includes('onerror="alert(1)"'), true, 'on* 属性必须**留在明文**（留给 _stripEventAttrs 删除）——被一并保护即清洗失效')
})

check('PlanJ _protectAttrPairs: 纯文本里的 name="…" 不得被当成标签内属性', () => {
  const u = Utils
  // P1-01 记载的真实缺口：未配对的 '<' 曾让区间延伸到串尾，把后方纯文本的属性判成标签内
  const r = u._protectAttrPairs('1 < 2 name="fake" onerror=x')
  assert.strictEqual(r.attrStore.length, 0, '文本区的 name="fake" 不得被保护（旧实现会把区间延伸到串尾）')
  assert.strictEqual(r.html, '1 < 2 name="fake" onerror=x', '纯文本必须原样返回，on* 亦不得被占位')
})

check('PlanJ _protectAttrPairs: 伪注释/端标签前缀的杂散引号不得制造可保护段', () => {
  const u = Utils
  // REV-P2 发现 A 的真实载荷：前缀内的 ' 曾被记进 valueQuotes，回扫出伪属性对，把真 onerror 藏进占位符
  const payload = "</x='><img src=x onerror=alert(1)>'"
  const r = u._protectAttrPairs(payload)
  assert.strictEqual(r.html.includes('onerror=alert(1)'), true,
    '伪注释前缀不得让段内真实 onerror 被占位（该载荷是已修复的安全缺口，占位即回归）')
})

// ===== 补测 PlanK：_stripEventAttrs / _cleanStyleAttrs（出口清洗的两个直接入口）=====
// 反例（改动前）：两者均可直接经 createUtils 取得，但既有用例只经 sanitizeDecodedHtml 间接覆盖，
// 其「保留什么分隔符 / 什么算危险 style」的精确口径从未被直接断言 ⇒ 31 个靶子存活。
check('PlanK _stripEventAttrs: 未加引号的事件属性被整体删除、前导分隔符保留为空格', () => {
  const u = Utils
  assert.strictEqual(u._stripEventAttrs('<img src=x onerror=alert(1)>'), '<img src=x >', 'onerror=… 必须删除，前导空格保留（HTML 语法需要分隔符）')
  assert.strictEqual(u._stripEventAttrs('<div onerror = alert(1)>'), '<div >', '等号两侧空白同样必须命中（\\s*=\\s*）')
  assert.strictEqual(u._stripEventAttrs('<a href="x" ONCLICK="y">t</a>'), '<a href="x" >t</a>', '属性名大小写不敏感（gi），且带引号值整体删除')
})

check('PlanK _stripEventAttrs: 相邻事件属性必须逐个删净（do-while 收敛）', () => {
  const u = Utils
  assert.strictEqual(u._stripEventAttrs('<img src=x onerror="a" onload="b">'), '<img src=x  >',
    '相邻两个 on* 都必须删除（单次 replace 会连分隔引号一起消费而漏掉第二个 ⇒ 必须循环到收敛）')
  assert.strictEqual(u._stripEventAttrs('<img src=x onerror="a" onload="b" onmouseover="c">'), '<img src=x   >',
    '三个相邻同样要删净')
})

check('PlanK _stripEventAttrs: 属性名边界必须精确（on + 字母开头）', () => {
  const u = Utils
  assert.strictEqual(u._stripEventAttrs('<img src=x onX=1>'), '<img src=x >', 'onX：字母开始即算是事件属性（[a-z] 且 i 标志）')
  assert.strictEqual(u._stripEventAttrs('<img src=x on-error=1>'), '<img src=x on-error=1>', "on-error：'on' 后是连字符而非字母 ⇒ 不得删除")
  assert.strictEqual(u._stripEventAttrs('<img src=x on1=1>'), '<img src=x on1=1>', 'on1：数字开头不得删除（必须 [a-z]）')
})

check('PlanK _cleanStyleAttrs: 危险 style 值必须清空，安全值原样保留', () => {
  const u = Utils
  assert.strictEqual(u._cleanStyleAttrs('<div style="color:red">'), '<div style="color:red">', '安全值必须原样保留')
  assert.strictEqual(u._cleanStyleAttrs('<div style="background:url(javascript:x)">'), '<div style="">', 'url( 必须清空')
  assert.strictEqual(u._cleanStyleAttrs('<div style="-moz-binding:x">'), '<div style="">', '-moz-binding 必须清空')
  assert.strictEqual(u._cleanStyleAttrs('<div STYLE=expression(alert(1))>'), '<div style="">', 'expression( 必须清空（未加引号分支）')
})

check('PlanK _cleanStyleAttrs: 大小写与实体/转义都必须归一后才判定', () => {
  const u = Utils
  assert.strictEqual(u._cleanStyleAttrs('<div style="BACKGROUND:URL(javascript:x)">'), '<div style="">', '大写 URL( 必须命中（toLowerCase 归一）')
  assert.strictEqual(u._cleanStyleAttrs('<div style="behavior:url(x)">'), '<div style="">', 'behavior: 前导空白/位置变化仍须命中')
  assert.strictEqual(u._cleanStyleAttrs('<div style=color:red>'), '<div style=color:red>', '未加引号的安全值必须原样保留（第二个 replace 分支）')
})

// ===== 补测 PlanL：truncateUtf16 / sameMessageIdentity / filterHash =====
check('PlanL truncateUtf16: 非正整数 max 与「恰等于 max」提前返回', () => {
  const u = Utils
  assert.strictEqual(u.truncateUtf16('abc', 0), 'abc', 'max=0 原样返回（不截成空串）')
  assert.strictEqual(u.truncateUtf16('abc', -1), 'abc', 'max<0 原样返回')
  assert.strictEqual(u.truncateUtf16('abc', 3), 'abc', 'length===max 提前返回')
  assert.strictEqual(u.truncateUtf16('', 0), '', '空串返回空串')
  assert.strictEqual(u.truncateUtf16('abc', 2), 'ab', '普通截断')
})

check('PlanL truncateUtf16: 代理对在截断点整体保留或整体退位', () => {
  const u = Utils
  assert.strictEqual(u.truncateUtf16('a\uD83D\uDE00', 2), 'a', '切在代理对中间 ⇒ 高代理退位')
  assert.strictEqual(u.truncateUtf16('a\uD83D\uDE00', 3), 'a\uD83D\uDE00', '恰在代理对之后 ⇒ 整体保留')
  assert.strictEqual(u.truncateUtf16('\uD800A', 2), '\uD800A', '长度恰为 max ⇒ 原样返回')
  assert.strictEqual(u.truncateUtf16('\uD800A', 1), '', '孤立高代理在截断点 ⇒ 退位到空')
})

check('PlanL sameMessageIdentity: 同上身份等价，空/异类身份判否', () => {
  const u = Utils
  assert.strictEqual(u.sameMessageIdentity({ id: 'x' }, { id: 'x' }), true, '相同 id 等价')
  assert.strictEqual(u.sameMessageIdentity({ id: 'x' }, { id: 'y' }), false, '不同 id 判否')
  assert.strictEqual(u.sameMessageIdentity({ url: 'https://a' }, { url: 'https://a' }), true, '相同 url 等价')
  assert.strictEqual(u.sameMessageIdentity({ id: 'a' }, { url: 'https://x' }), false, 'id 与 url 不得互相等价')
  assert.strictEqual(u.sameMessageIdentity({}, {}), false, '皆无身份判否')
  assert.strictEqual(u.sameMessageIdentity(null, null), false, 'null 判否且不抛')
})

check('PlanL filterHash: 稳定、re2 维度参与、空配置有确定值', () => {
  const u = Utils
  const a = u.filterHash({ pingbitime: '5' }, '0')
  assert.strictEqual(typeof a, 'string', '必须返回字符串')
  assert.strictEqual(a, u.filterHash({ pingbitime: '5' }, '0'), '同输入稳定（无随机/时间成分）')
  assert.notStrictEqual(a, u.filterHash({ pingbitime: '5' }, '1'), 're2 维度必须参与哈希')
  assert.notStrictEqual(a, u.filterHash({ pingbitime: '6' }, '0'), '配置值变化必须改哈希')
  assert.notStrictEqual(u.filterHash({}, ''), u.filterHash({ pingbitime: '5' }, ''), '空/非空配置必须不同')
})

// ===== 补测 PlanM：isDangerousUrl / sanitizeSurrogates / anonKey / num =====
// 反例（改动前）：四者均可直接经 createUtils 取得，但既有用例只覆盖主路径或完全没测。
check('PlanM isDangerousUrl: 危险协议必须识别、安全协议必须放行（大小写不敏感）', () => {
  const u = Utils
  assert.strictEqual(u.isDangerousUrl('javascript:alert(1)'), true, 'javascript: 必须判危险')
  assert.strictEqual(u.isDangerousUrl('vbscript:x'), true, 'vbscript: 必须判危险')
  assert.strictEqual(u.isDangerousUrl('data:text/html,x'), true, 'data: 必须判危险')
  assert.strictEqual(u.isDangerousUrl('JAVASCRIPT:x'), true, '大小写不敏感（i 标志）')
  assert.strictEqual(u.isDangerousUrl('https://ok'), false, 'https 必须放行')
  assert.strictEqual(u.isDangerousUrl('mailto:a@b'), false, 'mailto 必须放行')
  assert.strictEqual(u.isDangerousUrl(''), false, '空串必须放行（不得误判危险）')
})

check('PlanM sanitizeSurrogates: 孤立代理替换为 U+FFFD、完整代理对原样保留', () => {
  const u = Utils
  const SOH = String.fromCharCode(0xFFFD)
  assert.strictEqual(u.sanitizeSurrogates('a\uD800b'), 'a' + SOH + 'b', '孤立高代理必须替换为 U+FFFD')
  assert.strictEqual(u.sanitizeSurrogates('a\uDC00b'), 'a' + SOH + 'b', '孤立低代理同样替换')
  assert.strictEqual(u.sanitizeSurrogates('a\uD83D\uDE00b'), 'a\uD83D\uDE00b', '完整代理对（emoji）必须原样保留')
  assert.strictEqual(u.sanitizeSurrogates(''), '', '空串返回空串')
})

check('PlanM anonKey: 前缀与确定性，且不同输入必须给出不同键', () => {
  const u = Utils
  const k = u.anonKey('abc')
  assert.strictEqual(typeof k, 'string', '必须返回字符串')
  assert.strictEqual(k.startsWith('anon:'), true, '必须带 anon: 前缀')
  assert.strictEqual(k, u.anonKey('abc'), '同输入必须稳定')
  assert.notStrictEqual(u.anonKey('a'), u.anonKey('b'), '不同输入必须不同键')
  assert.notStrictEqual(u.anonKey('ab'), u.anonKey('ba'), '顺序不同必须不同键（下标项参与哈希）')
})

// PlanM 的 num 用例已并入文件上方「num：跨波次合并的参数表」（入参与期望逐条保留）。

check('PlanM2 isDangerousUrl: 命名实体/数字实体绕过必须被识破（v3.245 P0 / v3.258 C009）', () => {
  const u = Utils
  // 浏览器解析 href/src 时会解码命名实体：&colon;→':'、&Tab;→'\t'、&NewLine;→'\n'
  // 若链路里不解码，'javascript&colon;alert(1)' 会绕过黑名单直出网（真实 XSS 载荷）
  assert.strictEqual(u.isDangerousUrl('javascript&colon;alert(1)'), true, '&colon; 必须被解码后判定危险')
  assert.strictEqual(u.isDangerousUrl('javascript&Tab;x'), true, '&Tab; 必须被解码（制表符同样可分隔协议）')
  assert.strictEqual(u.isDangerousUrl('javascript&NewLine;x'), true, '&NewLine; 必须被解码')
  assert.strictEqual(u.isDangerousUrl('&#106;avascript:x'), true, '数字实体 &#106; 必须经 decodeHtmlEntities 还原为 j')
  // C009：命名实体查表必须大小写不敏感
  assert.strictEqual(u.isDangerousUrl('javascript&COLON;alert(1)'), true, '&COLON; 大写变体同样必须被解码')
  // 双编码防护：&amp;colon; → &colon; → ':'（一次解码后仍需再查一次）
  assert.strictEqual(u.isDangerousUrl('&amp;colon;x'), false, '&amp;colon; 解码后是文本 "&colon;x"，无协议 ⇒ 不得误判为危险')
})

check('PlanM2 isDangerousUrl: 协议内部的控制空白必须被剥离后再判定', () => {
  const u = Utils
  assert.strictEqual(u.isDangerousUrl('java\tscript:x'), true, '制表符分隔必须识破（\\t 属控制空白）')
  assert.strictEqual(u.isDangerousUrl('java\nscript:x'), true, '换行分隔必须识破')
  assert.strictEqual(u.isDangerousUrl('java script:x'), true, '普通空格分隔必须识破')
  assert.strictEqual(u.isDangerousUrl('java\u00A0script:x'), true, 'U+00A0 不换行空格同样必须剥离')
  assert.strictEqual(u.isDangerousUrl('java\u200Bscript:x'), true, 'U+200B 零宽空格必须剥离（否则可绕过）')
  assert.strictEqual(u.isDangerousUrl('http://example.com/a b'), false, '安全协议不得因剥离逻辑被误判')
})

check('PlanM2 isDangerousUrl: null/undefined 与不可 String 化的输入必须安全返回 false', () => {
  const u = Utils
  assert.strictEqual(u.isDangerousUrl(undefined), false, 'undefined 必须返回 false（不得抛）')
  assert.strictEqual(u.isDangerousUrl(null), false, 'null 必须返回 false（不得抛）')
  assert.strictEqual(u.isDangerousUrl(Symbol('s')), false, 'Symbol 无法 String 化 ⇒ 必须 catch 后返回 false')
  assert.strictEqual(u.isDangerousUrl(123), false, '数字转字符串后不含协议 ⇒ false')
})

// ===== 补测 PlanN：_htmlTagSpans 的标签起始判定与状态机分支 =====
// 本区块**有意不锁绝对下标快照**（那类是审查要求去掉的脆弱断言），改锁语义判据：
// 「哪些输入产生标签区间」「哪些位置被记为属性值开启引号」。
const nSpans = (h) => { const r = Utils._htmlTagSpans(h); return { n: r.spans.length, vq: [...r.valueQuotes].length } }

check('PlanN _htmlTagSpans: 标签起始必须是 < + 字母 或 </，其余一律是文本', () => {
  assert.strictEqual(nSpans('<div>').n, 1, '<div> 是标签')
  assert.strictEqual(nSpans('<1>').n, 0, '<1>：数字不是标签起始 ⇒ 无区间')
  assert.strictEqual(nSpans('< div>').n, 0, '< div>：空白不是标签起始 ⇒ 无区间')
  assert.strictEqual(nSpans('<!x y>').n, 0, '<! 是标记声明前缀 ⇒ 不进属性状态机')
  assert.strictEqual(nSpans('<?x y>').n, 0, '<? 同样按文本处理')
  assert.strictEqual(nSpans('1 < 2 name="x"').n, 0, '未配对的 < 不得开启标签区间（P1-01：否则把后方文本 name="…" 误判为标签内属性）')
})

check('PlanN _htmlTagSpans: </+字母 走标签态，</+非字母 走 bogusComment 且不记引号', () => {
  assert.strictEqual(nSpans('</div>').n, 1, '</div> 是结束标签')
  assert.strictEqual(nSpans('</x y>').n, 1, '</x y>：</+字母 仍是结束标签（可带属性）')
  const bogus = Utils._htmlTagSpans("</x='><img src=x onerror=alert(1)>'")
  assert.strictEqual([...bogus.valueQuotes].length, 0, '</+非字母 是 bogus comment：其中引号**不得**记为属性值开启引号（REV-P2 安全缺口）')
})

check('PlanN _htmlTagSpans: 只有「= 之后的引号」才是属性值开启引号', () => {
  assert.strictEqual(nSpans('<div class="a">').vq, 1, 'class="a" 的引号是属性值开启引号')
  assert.strictEqual(nSpans('<div a="b">').vq, 1, '单个属性值引号')
  assert.strictEqual(nSpans('<div a="b"c="d">').vq, 2, '无空白分隔的相邻属性对，两个引号都要记')
  assert.strictEqual(nSpans('<div a=b>').vq, 0, '未加引号的值：不记引号')
  assert.strictEqual(nSpans('<div a>').vq, 0, '只有属性名、无值：不记引号')
  assert.strictEqual(nSpans('<div a= >').vq, 0, '= 后仅空白：不记引号')
  assert.strictEqual(nSpans('<div a==b>').vq, 0, '= = 连写：第二个 = 不开启值 ⇒ 不记引号')
})

check('PlanN _htmlTagSpans: 标签名内引号/等号是名字字符；未闭合引号延伸到串尾', () => {
  const r = Utils._htmlTagSpans('<a b="c"d=e>')
  assert.strictEqual([...r.valueQuotes].length, 1, 'b="c" 的引号要记；d=e 无引号 ⇒ 不产生第二个')
  assert.strictEqual(nSpans('<div/ >').n, 1, '/ 在标签名后属自闭合标记，仍是同一标签')
  const u = Utils._htmlTagSpans('<div a="b')
  assert.strictEqual(u.spans.length, 1, '未闭合引号：仍是同一个标签区间')
  assert.strictEqual([...u.valueQuotes].length, 1, '开启引号已记入（闭合引号不存在）')
  assert.strictEqual(nSpans('plain text').n, 0, '纯文本零区间')
  assert.strictEqual(nSpans('').n, 0, '空串零区间')
})

// ===== 补测 PlanO：日期解析家族（_parseDateTimeNoTz / parseTime / _parseIsoZ / _parseSlashDate / _parseNumericTime）=====
// 五者均可直接经 createUtils 取得，合计 90 个存活靶子；既有用例只断言少数格式的**最终值**。
const uc = (t) => t === null ? null : new Date(t).toISOString()

check('PlanO _parseDateTimeNoTz: 无时区标记的日期时间必须按 UTC 解析', () => {
  const u = Utils
  assert.strictEqual(uc(u._parseDateTimeNoTz('2026-08-01 10:30')), '2026-08-01T10:30:00.000Z', '空格分隔须按 UTC')
  assert.strictEqual(uc(u._parseDateTimeNoTz('2026-08-01T10:30')), '2026-08-01T10:30:00.000Z', 'T 分隔须按 UTC')
  assert.strictEqual(uc(u._parseDateTimeNoTz('2026/08/01 10:30')), '2026-08-01T10:30:00.000Z', '斜杠分隔须按 UTC')
  assert.strictEqual(uc(u._parseDateTimeNoTz('2026-8-1 10:30')), '2026-08-01T10:30:00.000Z', '单数字月日同样须按 UTC')
  assert.strictEqual(u._parseDateTimeNoTz('2026-13-45 99:99'), null, '越界字段必须返回 null')
})

check('PlanO parseTime: 纯日期 / 时间戳 / 八位数字三条分支', () => {
  const u = Utils
  assert.strictEqual(uc(u.parseTime('2026-08-01')), '2026-08-01T00:00:00.000Z', '纯日期按 UTC 日粒度')
  assert.strictEqual(uc(u.parseTime('2026/08/01')), '2026-08-01T00:00:00.000Z', '斜杠纯日期同口径')
  assert.strictEqual(uc(u.parseTime('20260801')), '2026-08-01T00:00:00.000Z', '八位数字优先按 YYYYMMDD')
  assert.strictEqual(uc(u.parseTime('1700000000')), '2023-11-14T22:13:20.000Z', '10 位秒级时间戳（×1000）')
  assert.strictEqual(uc(u.parseTime('1700000000000')), '2023-11-14T22:13:20.000Z', '13 位毫秒级时间戳（原值）')
  assert.strictEqual(uc(u.parseTime('0')), '1970-01-01T00:00:00.000Z', '时间戳 0 不得被短路（= 1970 纪元）')
  assert.strictEqual(u.parseTime('not-a-date-at-all'), null, '垃圾串必须返回 null')
})

check('PlanO _parseIsoZ: 带 Z 的 ISO 必须原样解析（不额外补 Z）', () => {
  const u = Utils
  assert.strictEqual(uc(u._parseIsoZ('2026-08-01T10:30:00Z')), '2026-08-01T10:30:00.000Z', '带 Z 的 ISO 按 UTC')
  assert.strictEqual(uc(u._parseIsoZ('2026-08-01T10:30:00.123Z')), '2026-08-01T10:30:00.123Z', '毫秒必须保留')
  assert.strictEqual(uc(u._parseIsoZ('2026-08-01T10:30:00+08:00')), '2026-08-01T02:30:00.000Z', '显式偏移必须生效')
  assert.strictEqual(u._parseIsoZ('2026-02-30T00:00:00Z'), null, '不存在的日历日必须返回 null')
})

check('PlanO _parseSlashDate / _parseNumericTime: 斜杠日期与数字时间', () => {
  const u = Utils
  assert.strictEqual(uc(u._parseSlashDate('2026/08/01')), '2026-08-01T00:00:00.000Z', '斜杠日期按 UTC')
  assert.strictEqual(uc(u._parseSlashDate('2026/8/1')), '2026-08-01T00:00:00.000Z', '单数字月日同样解析')
  assert.strictEqual(u._parseSlashDate('2026/13/45'), null, '越界斜杠日期必须 null')
  assert.strictEqual(uc(u._parseNumericTime('20260801')), '2026-08-01T00:00:00.000Z', '八位 YYYYMMDD')
  assert.strictEqual(u._parseNumericTime('20261332'), null, '非法八位日期必须 null（不得落入时间戳分支）')
  assert.strictEqual(uc(u._parseNumericTime('1700000000')), '2023-11-14T22:13:20.000Z', '十位按秒级时间戳')
})

// ===== 补测 PlanQ：_isTrackingQueryName 的全表与边界 =====
// 反例（改动前）：`TRACKING_QUERY_NAMES` 是 10 项的 Set，既有用例只用 `normUrl` 测了 **fbclid 一个**，
// 其余 9 项的字面量变异体全部存活（每个都只被「名字恰好为该项」时消费）。
check('PlanQ _isTrackingQueryName: 10 个跟踪参数名逐一必须命中（Set 全表）', () => {
  const f = Utils._isTrackingQueryName
  for (const n of ['fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'mc_cid', 'mc_eid', 'igshid', '_ga', '_gl']) {
    assert.strictEqual(f(n), true, `${n} 必须判为跟踪参数（Set 成员被掏空即在此变红）`)
  }
})

check('PlanQ _isTrackingQueryName: utm_ 前缀必须命中且大小写不敏感', () => {
  const f = Utils._isTrackingQueryName
  assert.strictEqual(f('utm_source'), true, 'utm_ 前缀必须命中')
  assert.strictEqual(f('utm_medium'), true, 'utm_ 前缀（另一项）')
  assert.strictEqual(f('UTM_CAMPAIGN'), true, '大小写不敏感（startsWith("utm_") 前已 toLowerCase）')
  assert.strictEqual(f('utm_'), true, '仅前缀也算（startsWith 语义）')
})

check('PlanQ _isTrackingQueryName: 非跟踪名必须判否（不得用子串/宽松匹配）', () => {
  const f = Utils._isTrackingQueryName
  assert.strictEqual(f('name'), false, '普通参数名必须放行')
  assert.strictEqual(f('fbclidX'), false, '前缀相同但不是全名（must be exact set membership）')
  assert.strictEqual(f('x_ga'), false, '包含 _ga 但不是全名 ⇒ 放行（不得用 includes）')
  assert.strictEqual(f('_g'), false, '_gl 的近似项必须放行')
  assert.strictEqual(f(''), false, '空串必须放行（不得因空串被误判跟踪）')
})

// ===== 补测 PlanR：parseTime 的输入守卫与字符串分支（与文件上方 3 组守卫用例合并为一张参数表）=====
// 反例（改动前）：PlanO 只断言了各格式的**解析值**，L119 的 undefined/null/'' 三连守卫、
// L125 的 typeof 分支、L126 的 trim、L127 的「trim 后为空」全部未测 ⇒ 该区 25 个靶子存活。
// C5-046：这些守卫随后又被上方「入口三态/trim」两组逐字重测（同一入参分 4 波）；此处合并为一张表，
// 每行仍是一条独立断言，入参-期望-维度一条不少（用 uc 包裹的行保持原断言口径）。
check('PlanR parseTime: 入口守卫 / trim / 脏输入（跨波次合并的参数表）', () => {
  const cases = [
    [undefined, null, null, 'undefined 必须返回 null（缺该分支会继续走 String(undefined)）'],
    [null, null, null, 'null 必须返回 null'],
    ['', null, null, '空串必须返回 null'],
    ['   ', null, null, '纯空白必须返回 null（trim 后为空）'],
    ['\t\n', null, null, '纯空白（制表/换行）trim 后为空 → null'],
    ['abc', null, null, '非日期文本必须返回 null'],
    [true, null, null, '布尔必须返回 null'],
    [{}, null, null, '对象必须返回 null（不得抛）'],
    [[], null, null, '空数组必须返回 null'],
    [123, null, null, '三位数字既非时间戳区间也非日期 ⇒ null'],
    [0, uc, '1970-01-01T00:00:00.000Z', '数字 0 必须解析为纪元（不得被守卫短路）'],
    [' 2026-09-08 10:30:00 ', null, utcMs(2026, 9, 8, 10, 30, 0), '带空白必须 trim 后按 UTC 解析'],
    ['  2026-08-01  ', uc, '2026-08-01T00:00:00.000Z', '首尾空白必须被 trim 后仍能解析（trim 分支）'],
    [1788863400000, null, 1788863400000, '数字仍走数字分支（非字符串不受 trim 影响）']
  ]
  for (const [value, wrap, want, msg] of cases) {
    const got = wrap ? wrap(Utils.parseTime(value)) : Utils.parseTime(value)
    assert.strictEqual(got, want, msg)
  }
})

// --- 已导出常量守护（此前无任何断言；这些常量被 daysFrom/_decodeNumeric/sanitizeSurrogates 等热路径依赖）---
// 顶层常量经模块导出，直接 require 引入（与 createUtils 的实例方法解耦）
const { DAY_MS, MAX_CODE_POINT, SURROGATE_LO, SURROGATE_HI } = require('./xbk_utils')
check('常量: DAY_MS=86400000（daysFrom/注册天数计算的日界）', () => {
  assert.strictEqual(DAY_MS, 86400000, 'DAY_MS 漂移会整体平移天数差计算')
  assert.strictEqual(DAY_MS, 24 * 60 * 60 * 1000, '必须等于一天的毫秒数')
})
check('常量: MAX_CODE_POINT / SURROGATE_LO / SURROGATE_HI 与 Unicode 边界一致（_decodeNumeric 依赖）', () => {
  assert.strictEqual(MAX_CODE_POINT, 0x10FFFF, 'Unicode 最大码点漂移会让合法实体被当原文保留')
  assert.strictEqual(SURROGATE_LO, 0xD800, '代理区下界漂移会让代理码点被 String.fromCodePoint 非法构造')
  assert.strictEqual(SURROGATE_HI, 0xDFFF, '代理区上界漂移同上')
})
check('常量与行为联动: _decodeNumeric 按 MAX_CODE_POINT/SURROGATE 区间过滤（区间守卫语义回归）', () => {
  // 合法最大码点可解码；超界/代理区/NUL 走原文或空——锁「常量改变必须连带改变行为」而非死值
  assert.strictEqual(Utils._decodeNumeric(0x10FFFF, 'RAW'), String.fromCodePoint(0x10FFFF), '合法最大码点必须解码')
  assert.strictEqual(Utils._decodeNumeric(0x110000, 'RAW'), 'RAW', '超出 MAX_CODE_POINT 必须保留原文')
  assert.strictEqual(Utils._decodeNumeric(0xD800, 'RAW'), 'RAW', '高代理码点必须保留原文（不得 fromCodePoint）')
  assert.strictEqual(Utils._decodeNumeric(0xDFFF, 'RAW'), 'RAW', '低代理码点必须保留原文')
  assert.strictEqual(Utils._decodeNumeric(0, 'RAW'), '', 'NUL 实体必须过滤为空串')
  assert.strictEqual(Utils._decodeNumeric(-1, 'RAW'), 'RAW', '负数必须保留原文')
})

// --- 此前零覆盖的方法回归（safeSet/safeObjectCopy/trimTrailingSlashes/_parseDashDate/addIndex）---
check('safeSet: 常规写入 true；frozen 对象/setter 抛错返回 false；null 与函数目标的边界', () => {
  const o = {}
  assert.strictEqual(Utils.safeSet(o, 'a', 1), true, '普通对象写入必须成功')
  assert.strictEqual(o.a, 1, '写入必须生效')
  assert.strictEqual(Utils.safeSet(Object.freeze({ x: 1 }), 'x', 2), false, '不可扩展对象 setter 抛错必须返回 false 不上抛')
  const evil = {}
  Object.defineProperty(evil, 'boom', { configurable: true, get () { return 0 }, set () { throw new Error('no') } })
  assert.strictEqual(Utils.safeSet(evil, 'boom', 1), false, 'setter 抛错必须吞掉并返回 false（不破坏整批处理）')
  assert.strictEqual(Utils.safeSet(null, 'x', 2), true, 'null 目标按契约返回 true（无操作）')
  const fn = () => {}
  assert.strictEqual(Utils.safeSet(fn, 'x', 2), true, '函数目标也允许挂属性')
  assert.strictEqual(fn.x, 2, '函数目标写入必须生效')
})

check('safeObjectCopy: 浅复制并隔离异常 getter；循环引用安全；函数/脏输入边界', () => {
  const evil = { ok: 1 }
  Object.defineProperty(evil, 'bad', { enumerable: true, get () { throw new Error('x') } })
  const out = Utils.safeObjectCopy(evil)
  assert.strictEqual(out.ok, 1, '正常字段必须复制')
  assert.strictEqual('bad' in out, false, '抛错 getter 必须被跳过（不得让脏字段破坏调用方）')
  const cyc = { a: 1 }
  cyc.self = cyc
  const out2 = Utils.safeObjectCopy(cyc)
  assert.strictEqual(out2.a, 1, '循环引用对象正常字段仍复制')
  assert.strictEqual(out2.self, cyc, '浅复制语义：self 仍指向原对象（不深拷贝）')
  const f = () => {}
  f.x = 5
  assert.strictEqual(Utils.safeObjectCopy(f).x, 5, '函数目标按 Object.keys 复制自有属性')
  assert.deepStrictEqual(Utils.safeObjectCopy(null), {}, 'null → 空对象')
  assert.strictEqual(Object.keys(Utils.safeObjectCopy('str')).length, 0, '字符串（非对象非函数）→ 空对象')
})

check('trimTrailingSlashes: 去尾部斜杠、空串与纯斜杠归空、中间斜杠不动', () => {
  assert.strictEqual(trimTrailingSlashes('https://a.com/'), 'https://a.com', '单个尾斜杠必须去除')
  assert.strictEqual(trimTrailingSlashes('https://a.com///'), 'https://a.com', '连续尾斜杠必须全部去除')
  assert.strictEqual(trimTrailingSlashes(''), '', '空串安全')
  assert.strictEqual(trimTrailingSlashes('///'), '', '纯斜杠归空（不残留）')
  assert.strictEqual(trimTrailingSlashes('/x'), '/x', '非斜杠结尾原样返回（同引用语义不强制，值必须相等）')
})

check('_parseDashDate: 合法日期 UTC 解析、宿主滚动日期拒绝为 null、畸形串 undefined', () => {
  assert.strictEqual(Utils._parseDashDate('2026-08-01'), Date.UTC(2026, 7, 1), '标准 dash 日期按 UTC 解析')
  assert.strictEqual(Utils._parseDashDate('2026-8-1'), Date.UTC(2026, 7, 1), '单位数月日必须被 \\d{1,2} 接受（与 slash/ISO 分支同口径）')
  assert.strictEqual(Utils._parseDashDate('2026-02-31'), null, '2026-02-31 会被宿主滚动到 3 月——回读校验必须判 null（不得静默换月）')
  assert.strictEqual(Utils._parseDashDate('bogus'), undefined, '不匹配的串必须返回 undefined 交由下一解析分支（null 与 undefined 语义不同）')
})

check('addIndex: 空 key 忽略、同 key 累积成集合（索引化判重的底座）', () => {
  const map = new Map()
  Utils.addIndex(map, 'k1', 'v1')
  Utils.addIndex(map, 'k1', 'v2')
  Utils.addIndex(map, '', 'v0')
  Utils.addIndex(map, null, 'v0')
  assert.strictEqual(map.size, 1, '空/假 key 不得建立索引条目')
  const set = map.get('k1')
  assert.ok(set.has('v1') && set.has('v2'), '同 key 的多个值必须都进集合')
})

// ===== 跨模块共用实现（timingSafeEqualStr / shanghaiStamp / shanghaiDayKey）=====
const { timingSafeEqualStr, shanghaiStamp, shanghaiDayKey } = require('./xbk_utils')

check('timingSafeEqualStr: 相等/不等/非字符串/长度差/注入 crypto 无能力或抛错', () => {
  assert.strictEqual(timingSafeEqualStr('abc', 'abc'), true, '相同字符串必须为真')
  assert.strictEqual(timingSafeEqualStr('abc', 'abd'), false, '不同字符串必须为假')
  assert.strictEqual(timingSafeEqualStr('abc', 'abcd'), false, '长度不同必须先短路为假')
  assert.strictEqual(timingSafeEqualStr(1, '1'), false, '非字符串入参必须为假（不隐式 String()）')
  assert.strictEqual(timingSafeEqualStr('a', 'a', {}), false, '注入的 crypto 没有 timingSafeEqual 时不得抛')
  assert.strictEqual(timingSafeEqualStr('a', 'a', { timingSafeEqual () { throw new Error('boom') } }), false, '比较抛错必须吞掉并返回假')
  assert.strictEqual(timingSafeEqualStr('a', 'a', undefined), false, '显式传 undefined 不得回落内置 crypto（组合根漏注入必须暴露）')
  assert.strictEqual(timingSafeEqualStr('a', 'a', null), false, '显式传 null 同上')
  const seen = []
  const spy = { timingSafeEqual: (x, y) => { seen.push([x.toString('utf8'), y.toString('utf8')]); return x.equals(y) } }
  assert.strictEqual(timingSafeEqualStr('token', 'token', spy), true, '注入的 crypto 必须被真的使用（DI 口径）')
  assert.deepStrictEqual(seen, [['token', 'token']], '传给 timingSafeEqual 的必须是两个入参的 UTF-8 字节，不能是别的缓冲')
  assert.strictEqual(timingSafeEqualStr('token', 'other', spy), false, '等长但字节不同时必须由注入实现判假')
  assert.deepStrictEqual(seen, [['token', 'token'], ['token', 'other']], '每次比较只调用一次注入实现，且两个入参都按原样传入')
})

check('shanghaiStamp: 固定 UTC 时刻 ⇒ 上海文本，且与进程时区无关', () => {
  assert.strictEqual(shanghaiStamp(new Date(Date.UTC(2024, 2, 15, 20, 0, 0))), '2024-03-16 04:00:00')
  assert.strictEqual(shanghaiStamp(new Date(Date.UTC(2024, 2, 15, 15, 59, 59))), '2024-03-15 23:59:59')
})

check('shanghaiDayKey: +8 日界，接受 ms 与 Date', () => {
  assert.strictEqual(shanghaiDayKey(Date.UTC(2024, 2, 15, 15, 59, 59)), '2024-03-15', '上海 23:59:59 仍是当日')
  assert.strictEqual(shanghaiDayKey(Date.UTC(2024, 2, 15, 16, 0, 0)), '2024-03-16', '上海 00:00:00 进位到次日')
  assert.strictEqual(shanghaiDayKey(new Date(Date.UTC(2024, 2, 15, 16, 0, 0))), '2024-03-16', 'Date 入参与 ms 等价')
})

console.log(`\n${fail === 0 ? '🎉' : '⚠️'} test_utils_pure.js 通过 ${pass}/${pass + fail} 项${fail > 0 ? `，失败 ${fail} 项` : '，全部通过'}`)
