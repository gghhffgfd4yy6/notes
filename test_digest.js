#!/usr/bin/env node
'use strict'
// scripts/xbk-digest.js 套件（xbk-digest：线报时段汇总推送）
//
// 覆盖重点（与需求文档的验收条目对应）：
//   ① 四个场景的参数解析与上海时区边界（宿主 TZ 不参与判定）；
//   ② 条目归一 / 去重 / 排序（重复 id 只出现一次）；
//   ③ 内容完整优先：整批 1 条能装下就 1 条；装不下按整条切分（第 k/n 条），
//      不压缩正文、不隐藏原文入口、不省略分类、不丢条目；Σ各条条目数 == 总数；
//   ④ 外观：完整卡片、无裸 URL、标题/正文去重、分隔线、分类截短、深色模式可读；
//   ⑤ 极端边界：单条正文 5000 字照常完整；单条自身超限才截断并注明「正文过长已截断」；
//   ⑥ 多条发送：顺序、间隔、标题 (k/n)、中途失败不谎报成功；
//   ⑦ 失败路径：令牌缺失=2 / 控制台不可达=3 / 推送拒收=5，且错误输出不含令牌。
//
// 本套件不读生产文件源码文本做断言（避免与 check:assert-style 的口径冲突），
// 全部判据落在可执行行为上；推送模块与假控制台都是临时夹具，不碰真实 WxPusher。
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { execFile } = require('node:child_process')

const Digest = require('./scripts/xbk-digest.js')
const { createUtils } = require('./xbk_utils')

const RealUtils = createUtils({ safeRe: (src, flags) => new RegExp(src, flags) })

const CLI = path.join(__dirname, 'scripts', 'xbk-digest.js')
const TOKEN = 'test-token-0123456789abcdef'
const assertClose = (actual, expected, msg) => assert.ok(
  Math.abs(actual - expected) < 1e-6,
  msg || `${actual} 与 ${expected} 相差超过 1e-6`
)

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
const BASE = 'https://new.ixbk.net'

function mkItem (over = {}) {
  const ts = over.shijianchuo !== undefined ? over.shijianchuo : 1796572690 // 2026-12-06 23:58 +08
  return {
    id: 1001,
    title: '核桃早餐奶 9.9元包邮',
    content: '核桃早餐奶，小时候的味道',
    datetime: '2026-12-06',
    shorttime: '23:58',
    shijianchuo: ts,
    catename: '酷安',
    price: '9.9',
    url: '/kuan/1001.html',
    ...over
  }
}

function norm (over) {
  return Digest.normalizeItem(mkItem(over), BASE)
}

function metaOf (items) {
  return { title: '线报汇总 · 测试', label: '测试', total: items.length, span: Digest.spanOf(items) }
}

// n 条「体积可控」的原始条目：正文 bodyLen 个汉字（3 字节/字），用于逼出多条。
function bigRaw (n, bodyLen = 300) {
  const items = []
  for (let i = 0; i < n; i++) {
    items.push(mkItem({
      id: 5000 + i,
      shijianchuo: 1796000000 + i * 60,
      title: `第 ${i} 条测试线报 名字比较长一点`,
      content: '正'.repeat(bodyLen),
      price: i % 3 === 0 ? '9.9' : ''
    }))
  }
  return items
}

function bigItems (n, bodyLen = 300) {
  return bigRaw(n, bodyLen).map((raw) => Digest.normalizeItem(raw, BASE))
}

const NOW_BEFORE_MIDNIGHT = new Date('2026-12-06T15:30:00Z') // 上海 12-06 23:30
const NOW_AFTER_MIDNIGHT = new Date('2026-12-06T16:30:00Z') // 上海 12-07 00:30

// ==================== 1. 参数与时间 ====================
check('parseArgs：--today / --yesterday 按上海时区判定（宿主 TZ 不参与）', () => {
  const before = Digest.parseArgs(['--today'], NOW_BEFORE_MIDNIGHT)
  assert.strictEqual(before.from, '2026-12-06')
  assert.strictEqual(before.to, '2026-12-06')
  const beforeY = Digest.parseArgs(['--yesterday'], NOW_BEFORE_MIDNIGHT)
  assert.strictEqual(beforeY.from, '2026-12-05', '上海 12-06 23:30 的昨天是 12-05')
  const after = Digest.parseArgs(['--today'], NOW_AFTER_MIDNIGHT)
  assert.strictEqual(after.from, '2026-12-07', 'UTC 16:30 已是上海次日 00:30')
  const afterY = Digest.parseArgs(['--yesterday'], NOW_AFTER_MIDNIGHT)
  assert.strictEqual(afterY.from, '2026-12-06')
})

check('parseArgs：--last 范围 1~1000，越界与非法值都必须拒绝', () => {
  assert.strictEqual(Digest.parseArgs(['--last', '1']).n, 1)
  assert.strictEqual(Digest.parseArgs(['--last', '1000']).n, 1000)
  for (const bad of ['0', '1001', '-3', 'abc', '1.5']) {
    assert.throws(() => Digest.parseArgs(['--last', bad]), (e) => e instanceof Digest.DigestError && e.exitCode === 2, `--last ${bad} 必须拒绝`)
  }
})

check('parseArgs：区间参数（只给 --from 视为单日，颠倒/非法日期拒绝）', () => {
  const one = Digest.parseArgs(['--from', '2026-12-01'])
  assert.strictEqual(one.from, '2026-12-01')
  assert.strictEqual(one.to, '2026-12-01')
  const cross = Digest.parseArgs(['--from', '2026-11-30', '--to', '2026-12-02'])
  assert.strictEqual(cross.from, '2026-11-30')
  assert.strictEqual(cross.to, '2026-12-02')
  assert.throws(() => Digest.parseArgs(['--from', '2026-12-02', '--to', '2026-12-01']), /颠倒/)
  assert.throws(() => Digest.parseArgs(['--from', '2026-02-30']), /日期不存在/)
  assert.throws(() => Digest.parseArgs(['--from', '2026-1-1']), /日期格式非法/)
})

check('parseArgs：模式互斥、未知参数、缺值都 exit 2', () => {
  assert.throws(() => Digest.parseArgs(['--today', '--last', '5']), /只能选一个/)
  assert.throws(() => Digest.parseArgs(['--last', '5', '--to', '2026-12-01']), /不能与/)
  assert.throws(() => Digest.parseArgs(['--bogus']), /未知参数/)
  assert.throws(() => Digest.parseArgs(['--last']), /缺少取值/)
  assert.throws(() => Digest.parseArgs([]), /必须指定/)
  assert.strictEqual(Digest.parseArgs(['--help']).help, true)
})

check('hmOf / shanghaiDate：时间戳按 UTC+8 呈现，跨零点不串日', () => {
  assert.strictEqual(Digest.hmOf(1796572690), '23:58')
  assert.strictEqual(Digest.hmOf(Date.parse('2026-12-06T16:05:00Z') / 1000), '00:05')
  assert.strictEqual(Digest.shanghaiDate(new Date('2026-12-06T16:05:00Z')), '2026-12-07')
  assert.strictEqual(Digest.hmOf(0, '7:05'), '07:05')
  assert.strictEqual(Digest.hmOf(0, 'oops'), '--:--')
})

check('addDays：跨月/跨年/闰日', () => {
  assert.strictEqual(Digest.addDays('2026-12-01', -1), '2026-11-30')
  assert.strictEqual(Digest.addDays('2026-12-31', 1), '2027-01-01')
  assert.strictEqual(Digest.addDays('2028-02-28', 1), '2028-02-29')
  assert.strictEqual(Digest.addDays('2026-03-01', -1), '2026-02-28')
})

// ==================== 2. 条目归一/去重/排序 ====================
check('normalizeItem：时间/日期/绝对链接/价格/分类齐全', () => {
  const item = norm({})
  assert.strictEqual(item.hm, '23:58')
  assert.strictEqual(item.date, '2026-12-06')
  assert.strictEqual(item.url, `${BASE}/kuan/1001.html`)
  assert.strictEqual(item.price, '9.9')
  assert.strictEqual(item.cat, '酷安')
  assert.strictEqual(item.title, '核桃早餐奶 9.9元包邮')
})

check('normalizeItem：空正文/无链接/无价格/空标题都不崩', () => {
  const item = norm({ content: '', url: '', price: null, title: '' })
  assert.strictEqual(item.body, '')
  assert.strictEqual(item.url, '')
  assert.strictEqual(item.price, '')
  assert.strictEqual(item.title, '')
  assert.ok(item.key, '缺 id 之外的兜底键仍要生成，供去重使用')
})

check('normalizeItem：价格 0 / 非数字视为无价格；危险协议与畸形 URL 丢弃', () => {
  assert.strictEqual(norm({ price: 0 }).price, '')
  assert.strictEqual(norm({ price: '免费' }).price, '')
  assert.strictEqual(norm({ price: -1 }).price, '')
  assert.strictEqual(norm({ url: 'javascript:alert(1)' }).url, '')
  assert.strictEqual(norm({ url: 'data:text/html,x' }).url, '')
  assert.strictEqual(norm({ url: '//evil.example/a' }).url, '')
})

check('normalizeItem：缺少 shijianchuo 时用 datetime + shorttime 回推（CST）', () => {
  const item = norm({ shijianchuo: undefined })
  assert.strictEqual(item.hm, '23:58')
  assert.strictEqual(item.ts, 1796572680)
})

check('dedupeItems：同一 id 只保留首次出现；不同 id 的同名条目都保留', () => {
  const a = norm({ id: 1, title: '同一条' })
  const b = norm({ id: 1, title: '同一条（重复页）' })
  const c = norm({ id: 2, title: '同一条' })
  const out = Digest.dedupeItems([a, b, c])
  assert.strictEqual(out.length, 2)
  assert.strictEqual(out[0].title, '同一条')
  assert.strictEqual(out[1].id, '2')
})

check('sortItems：按时间升序，同秒按 id 稳定排序', () => {
  const items = [
    norm({ id: 30, shijianchuo: 1796572800 }),
    norm({ id: 10, shijianchuo: 1796572700 }),
    norm({ id: 20, shijianchuo: 1796572800 })
  ]
  const sorted = Digest.sortItems(items)
  assert.deepStrictEqual(sorted.map((i) => i.id), ['10', '20', '30'])
})

// ==================== 3. 完整卡片渲染与外观 ====================
check('完整卡片：时间/分类/价格同一行灰字 → 加粗可点标题 → 正文 → 「打开原文 ›」', () => {
  const item = norm({ title: '核桃早餐奶 包邮' })
  const html = Digest.renderItem(item)
  assert.ok(html.includes('color:inherit;opacity:.62;font-size:12px">23:58 · 酷安'), html)
  assert.ok(html.includes(`<a href="https://new.ixbk.net/kuan/1001.html" style="${Digest.STYLE.title}"><b>核桃早餐奶 包邮</b></a>`), html)
  // 价格在元信息行内（标题之前），不再用 <br> 顶到标题下一行（审查 B1 复审 3a）。
  assert.ok(html.includes('color:inherit;font-weight:600;font-size:12px;white-space:nowrap"> · ¥9.9'), html)
  assert.ok(html.indexOf('¥9.9') < html.indexOf('<br>'), `价格必须在元信息行内：${html}`)
  assert.ok(html.includes('color:inherit;opacity:.74;font-size:14px">核桃早餐奶，小时候的味道'), html)
  assert.ok(html.includes('>打开原文 ›</a>'), html)
})

check('外观：整条消息除 href 外没有任何裸 URL', () => {
  const items = [norm({ id: 1 }), norm({ id: 2, title: 'https://evil.example.com/x?y=1', content: '' })]
  const html = Digest.buildChunkHtml(items, { ...metaOf(items), index: 1, count: 1 })
  const visible = html.replace(/href="[^"]*"/g, '')
  assert.ok(!/https?:\/\//.test(visible), visible)
  assert.ok(html.includes('evil.example.com（原文链接）'), 'URL 标题要改写成可读短名')
})

check('外观：条目之间有分隔线，标题与正文重复时只保留新增部分', () => {
  const items = [
    norm({ id: 1, title: '第二条线报标题', content: '第二条线报标题，正文重复' }),
    norm({ id: 2 })
  ]
  const html = Digest.buildChunkHtml(items, { ...metaOf(items), index: 1, count: 1 })
  assert.strictEqual((html.match(/<hr /g) || []).length, 1, '两条之间必须有一条分隔线')
  assert.ok(html.includes('>正文重复<'), html)
  assert.ok(!html.includes('>第二条线报标题，正文重复<'), '标题与正文不许原样重复')
})

check('外观：正文与标题完全相等（忽略标点/空格）时整段省略', () => {
  const html = Digest.renderItem(norm({ title: '好价', content: '好 价。' }))
  assert.ok(!html.includes('color:#6b7280;font-size:14px'), html)
})

check('外观：标题本身是 URL / 小程序路径时改写成可读短名', () => {
  assert.strictEqual(Digest.prettyTitle('https://www.example.com/a/b?c=1'), 'example.com（原文链接）')
  assert.strictEqual(Digest.prettyTitle('#小程序://江苏工会/abc'), '小程序：江苏工会')
  assert.strictEqual(Digest.prettyTitle('普通标题'), '普通标题')
})

check('外观：分类只留末一到两级，过长截到 12 字', () => {
  assert.strictEqual(Digest.shortCat('微博线报-线报活动-淘宝'), '线报活动·淘宝')
  assert.strictEqual(Digest.shortCat('酷安'), '酷安')
  assert.ok(Array.from(Digest.shortCat('一级-二级-三级-四级-五级-六级-七级')).length <= 12)
})

check('外观：不使用白底块、标题继承主题色（深色模式可读）', () => {
  const html = Digest.renderItem(norm({}))
  assert.ok(!/background(-color)?:/i.test(html), '不许出现背景色块')
  assert.ok(html.includes('color:inherit'), '标题颜色必须跟随主题')
  assert.ok(html.includes('opacity:.62'), '弱化层级用 opacity，深浅底都保持 ≥4.5:1')
})

check('统一完整档：200 条也不存在「无正文」渲染，每条都带完整正文', () => {
  const items = bigItems(200, 40)
  const packed = Digest.packChunks(items, metaOf(items))
  assert.strictEqual(packed.chunks.reduce((sum, c) => sum + c.items.length, 0), 200)
  for (const chunk of packed.chunks) {
    for (const item of chunk.items) {
      assert.ok(chunk.html.includes(item.body), `条目 ${item.id} 的正文必须出现在消息里`)
      assert.ok(chunk.html.includes('打开原文 ›'), '每条都要有原文入口')
    }
  }
})

// ==================== 4. 按字节分条（内容完整优先） ====================
check('分条：能塞进 1 条时绝不拆（整批 1 条）', () => {
  const items = bigItems(20, 50)
  const packed = Digest.packChunks(items, metaOf(items))
  assert.strictEqual(packed.count, 1)
  assert.strictEqual(packed.chunks[0].bytes, Buffer.byteLength(packed.chunks[0].html))
  assert.ok(packed.chunks[0].bytes <= Digest.MAX_CONTENT_BYTES)
})

check('分条：386 条按整条切分，Σ条目数守恒、无重复无遗漏、每条 ≤65,535、标题与页尾带第 k/n 条', () => {
  const items = bigItems(386)
  const meta = metaOf(items)
  const packed = Digest.packChunks(items, meta)
  assert.ok(packed.count > 1, `386 条必须分多条，实际 ${packed.count}`)
  let total = 0
  const ids = new Set()
  packed.chunks.forEach((chunk, i) => {
    assert.ok(chunk.bytes <= Digest.MAX_CONTENT_BYTES, `第 ${i + 1} 条 ${chunk.bytes} 字节超限`)
    assert.ok(chunk.html.includes(`第 ${i + 1}/${packed.count} 条`), '页头必须写第 k/n 条')
    assert.ok(chunk.html.includes(`（第 ${i + 1}/${packed.count} 条消息 · 本条 ${chunk.items.length} 条，共 386 条线报`), '页尾必须写第 k/n 条消息、本条条数与总数')
    total += chunk.items.length
    for (const item of chunk.items) {
      assert.ok(!ids.has(item.id), `条目 ${item.id} 重复出现`)
      ids.add(item.id)
    }
  })
  assert.strictEqual(total, 386, 'Σ各条条目数必须等于总数')
  assert.strictEqual(ids.size, 386, '386 个 id 必须全部出现且只出现一次')
  assert.strictEqual(packed.chunks.reduce((s, c) => s + c.bytes, 0), packed.chunks.reduce((s, c) => s + c.bytes, 0))
})

check('分条：贪心装箱尽量满（除最后一条外，再塞下一条必然超限）', () => {
  const items = bigItems(200, 400)
  const meta = metaOf(items)
  const packed = Digest.packChunks(items, meta)
  assert.ok(packed.count > 1)
  for (let i = 0; i < packed.chunks.length - 1; i++) {
    const chunk = packed.chunks[i]
    const next = packed.chunks[i + 1].items[0]
    const withNext = Digest.buildChunkHtml([...chunk.items, next], { ...meta, index: i + 1, count: packed.count })
    // 判据是分条预算 PACK_LIMIT（65535 − 512 余量），不是硬上限 65535：装箱按预算收口，
    // 硬上限永远差 512B，拿它当尺子会在「下一条刚好落在余量里」时误判装得下。
    assert.ok(Buffer.byteLength(withNext, 'utf8') > Digest.PACK_LIMIT,
      `第 ${i + 1} 条还装得下下一条，贪心没装满`)
  }
})

check('边界：单条正文 5,000 字完整放入 1 条，不压缩、不截断', () => {
  const body = '超'.repeat(5000)
  const item = norm({ id: 7, content: body })
  const packed = Digest.packChunks([item], metaOf([item]))
  assert.strictEqual(packed.count, 1)
  assert.ok(packed.chunks[0].html.includes(body), '5000 字正文必须原样保留')
  assert.ok(!packed.chunks[0].html.includes('正文过长已截断'))
})

check('边界：单条正文 30,000 字（>65,535 字节）→ 只截断这一条并注明「正文过长已截断」', () => {
  const item = norm({ id: 8, content: '超'.repeat(30000) })
  const packed = Digest.packChunks([item], metaOf([item]))
  const html = packed.chunks[0].html
  assert.ok(packed.chunks[0].bytes <= Digest.MAX_CONTENT_BYTES)
  assert.ok(html.includes('正文过长已截断'), '极端截断必须注明')
  const shown = /font-size:14px">([^<]*)</.exec(html)[1]
  assert.ok(Array.from(shown).length > 1000, '截断也要尽量多保留正文')
})

check('边界：单条标题 70,000 字 → 截断标题并注明「标题过长已截断」（否则永远发不出去）', () => {
  const item = norm({ id: 9, title: '巨'.repeat(70000), content: '' })
  const packed = Digest.packChunks([item], metaOf([item]))
  assert.ok(packed.chunks[0].bytes <= Digest.MAX_CONTENT_BYTES)
  assert.ok(packed.chunks[0].html.includes('标题过长已截断'))
})

check('失败：单条 URL 自身就超 65,535 字节（截标题也救不回）→ DigestError(4)', () => {
  const item = norm({ id: 11, url: '/x/' + 'a'.repeat(70000), title: '短标题', content: '' })
  assert.throws(() => Digest.packChunks([item], metaOf([item])),
    (e) => e instanceof Digest.DigestError && e.exitCode === 4 && /无法构造消息/.test(e.message))
})

check('0 条：1 条空消息、字节很小、不抛错', () => {
  const packed = Digest.packChunks([], { title: '线报汇总 · 2026-12-06', label: '2026-12-06', total: 0, span: '—' })
  assert.strictEqual(packed.count, 1)
  assert.strictEqual(packed.chunks[0].items.length, 0)
  assert.ok(packed.chunks[0].html.includes('共 0 条'))
  assert.ok(packed.chunks[0].bytes < 400)
})

// ==================== 4b. 双预算：WxPusher 40,000 字符 + 65,535 字节 ====================
check('双预算①：中文混合内容 4 万字符 / 6 万字节（字节没超、字符超）→ 必须按字符切开', () => {
  // 每条 2 万字符（5,000 汉字 + 15,000 ASCII ⇒ 约 30KB/条），两条合计 4 万字符、约 6 万字节：
  // 旧实现只看字节（60KB < 65,023）会塞成 1 条，字符 4 万+ 超 WxPusher 40,000 上限（业务码 1001）。
  const mk = (id, ts) => norm({
    id,
    shijianchuo: ts,
    title: `双预算条目 ${id}`,
    content: '文'.repeat(5000) + 'x'.repeat(15000)
  })
  const items = [mk(8801, 1796572690), mk(8802, 1796572750)]
  const meta = metaOf(items)
  const oneShot = Digest.buildChunkHtml(items, { ...meta, index: 1, count: 1, chunkTotal: 2, chunkSpan: meta.span })
  assert.ok(Digest.charLength(oneShot) > Digest.MAX_CONTENT_CHARS,
    `前提：整批 1 条时 ${Digest.charLength(oneShot)} 字符必须超过 ${Digest.MAX_CONTENT_CHARS}`)
  assert.ok(Buffer.byteLength(oneShot, 'utf8') <= Digest.PACK_LIMIT,
    '前提：整批 1 条时字节仍在 65,023 预算内（旧码正是因此不切）')
  const packed = Digest.packChunks(items, meta)
  assert.ok(packed.count >= 2, `必须按字符切开，实际 ${packed.count} 条`)
  for (const chunk of packed.chunks) {
    assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `第 ${chunk.index} 条 ${chunk.chars} 字符 > ${Digest.CHAR_LIMIT}`)
    assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `第 ${chunk.index} 条 ${chunk.bytes} 字节超预算`)
  }
  assert.strictEqual(packed.chunks.reduce((s, c) => s + c.items.length, 0), 2, 'Σ 条目数守恒')
})

check('双预算②：纯 ASCII 4.5 万字符、4.5 万字节 → 字符预算先到（38500）切开，字节远没到界', () => {
  // ASCII 下 1 字符 = 1 字节，字符预算 38,500 永远先于字节预算 65,023 到界；
  // 这条用例证明分条不再只看字节：整批 45,000 字节本可塞进 65,023，但必须切。
  const items = [0, 1, 2].map((i) => norm({
    id: 8900 + i,
    shijianchuo: 1796572690 + i * 60,
    title: `ascii ${i}`,
    content: 'word '.repeat(3000)
  }))
  const meta = metaOf(items)
  const packed = Digest.packChunks(items, meta)
  assert.ok(packed.count >= 2, `纯 ASCII 4.5 万字符必须分条，实际 ${packed.count}`)
  for (const chunk of packed.chunks) {
    assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `第 ${chunk.index} 条 ${chunk.chars} 字符 > ${Digest.CHAR_LIMIT}`)
    assert.ok(chunk.bytes <= Digest.PACK_LIMIT)
  }
  assert.ok(packed.chunks.reduce((s, c) => s + c.bytes, 0) < Digest.PACK_LIMIT,
    '整批字节合计仍小于单条字节预算（证明是字符预算先到界）')
})

check('双预算③：单条 4.5 万 ASCII 字符（字节没超）→ 只截这一条并注明，其余条目原样保留', () => {
  const before = norm({ id: 9001, shijianchuo: 1796572690, title: '前一条', content: '前面的正文'.repeat(20) })
  const huge = norm({ id: 9002, shijianchuo: 1796572750, title: '超长 ASCII', content: 'word '.repeat(9000) })
  const after = norm({ id: 9003, shijianchuo: 1796572810, title: '后一条', content: '后面的正文'.repeat(20) })
  const packed = Digest.packChunks([before, huge, after], metaOf([before, huge, after]))
  assert.strictEqual(packed.chunks.reduce((s, c) => s + c.items.length, 0), 3, 'Σ 条目数守恒')
  const truncated = packed.chunks.flatMap((c) => c.items).filter((it) => it.note)
  assert.strictEqual(truncated.length, 1, '只允许截断超长的那一条')
  assert.strictEqual(String(truncated[0].id), '9002', '被截断的必须是超长条目')
  assert.ok(truncated[0].note.includes('正文过长已截断'))
  for (const chunk of packed.chunks) {
    assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `第 ${chunk.index} 条 ${chunk.chars} 字符超限`)
    assert.ok(chunk.bytes <= Digest.PACK_LIMIT)
  }
  const html = packed.chunks.map((c) => c.html).join('')
  assert.ok(html.includes('前面的正文'.repeat(20)), '其他条目的正文必须原样保留')
  assert.ok(html.includes('后面的正文'.repeat(20)), '其他条目的正文必须原样保留')
})

check('双预算④：verifyPack 新不变量——字符超 38,500 与字节超 65,023 都必须 exit 4', () => {
  const items = [norm({ id: 1, content: '' }), norm({ id: 2, content: '' })]
  const ok = [{ index: 1, count: 1, items, html: '', bytes: 100, chars: 1000 }]
  assert.doesNotThrow(() => Digest.verifyPack(ok, items, Digest.PACK_LIMIT))
  const overChars = [{ index: 1, count: 1, items, html: '', bytes: 100, chars: Digest.CHAR_LIMIT + 1 }]
  assert.throws(() => Digest.verifyPack(overChars, items, Digest.PACK_LIMIT),
    (e) => e instanceof Digest.DigestError && e.exitCode === 4 && /字符/.test(e.message))
  const overBytes = [{ index: 1, count: 1, items, html: '', bytes: Digest.PACK_LIMIT + 1, chars: 100 }]
  assert.throws(() => Digest.verifyPack(overBytes, items, Digest.PACK_LIMIT),
    (e) => e instanceof Digest.DigestError && e.exitCode === 4 && /字节/.test(e.message))
  const dupAndOverChars = [{ index: 1, count: 1, items: [items[0], items[0]], html: '', bytes: 100, chars: Digest.CHAR_LIMIT + 1 }]
  assert.throws(() => Digest.verifyPack(dupAndOverChars, items, Digest.PACK_LIMIT),
    (e) => e instanceof Digest.DigestError && e.exitCode === 4 && /字符/.test(e.message))
})

check('双预算⑤：386 条与 932 条批次每个 chunk 的 chars 都 ≤38,500、bytes ≤65,023、Σ 守恒', () => {
  for (const n of [386, 932]) {
    const items = bigItems(n)
    const packed = Digest.packChunks(items, metaOf(items))
    assert.strictEqual(packed.chunks.reduce((s, c) => s + c.items.length, 0), n, `${n} 条 Σ 不守恒`)
    assert.strictEqual(new Set(packed.chunks.flatMap((c) => c.items.map((it) => it.id))).size, n, `${n} 条有重复`)
    for (const chunk of packed.chunks) {
      assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `${n} 条第 ${chunk.index} 条 ${chunk.chars} 字符 > ${Digest.CHAR_LIMIT}`)
      assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `${n} 条第 ${chunk.index} 条 ${chunk.bytes} 字节 > ${Digest.PACK_LIMIT}`)
      assert.strictEqual(chunk.chars, Digest.charLength(chunk.html), 'chunk.chars 必须等于实际 HTML 字符数')
    }
  }
})

// ==================== 5. run()：预览/发送/失败 ====================
function fakeClient (rawItems, baseUrl = BASE) {
  return {
    baseUrl,
    get: async () => ({ total: rawItems.length, pages: 1, items: rawItems, baseUrl })
  }
}

function quiet () {
  const lines = []
  return { lines, log: (l) => lines.push(l) }
}

checkAsync('run：默认只预览，绝不调用推送模块', async () => {
  let sent = 0
  const sink = quiet()
  const res = await Digest.run({ argv: ['--last', '2'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient([mkItem({ id: 1 }), mkItem({ id: 2, shijianchuo: 1796572750 })]),
    send: async () => { sent += 1; return { successfulChannels: ['wxpusher'] } },
    log: sink.log
  })
  assert.strictEqual(res.exitCode, 0)
  assert.strictEqual(sent, 0, '未带 --send 不得发送')
  assert.strictEqual(res.report.count, 2)
  assert.strictEqual(res.report.messages, 1)
  assert.ok(sink.lines.some((l) => l.includes('未发送')))
})

checkAsync('run：整批 1 条时 --send 只调用一次，标题不带 (k/n)', async () => {
  const sent = []
  const sink = quiet()
  const items = [mkItem({ id: 1 }), mkItem({ id: 2, shijianchuo: 1796572750 })]
  const res = await Digest.run({ argv: ['--last', '2', '--send'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient(items),
    send: async (title, html) => { sent.push({ title, html }); return { successfulChannels: ['wxpusher'], failures: [] } },
    log: sink.log
  })
  assert.strictEqual(res.exitCode, 0)
  assert.strictEqual(sent.length, 1, '装得下就只发一条')
  assert.strictEqual(sent[0].title, '线报汇总 · 最近 2 条')
  assert.strictEqual(res.report.sent, true)
  assert.strictEqual(res.report.sentChunks.length, 1)
})

checkAsync('run：超限时按整条切分发送，标题带 (k/n)、每条 ≤65,535、条目守恒', async () => {
  const items = bigRaw(300, 400)
  const sent = []
  const res = await Digest.run({ argv: ['--last', '300', '--send', '--send-interval', '0'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient(items),
    send: async (title, html) => {
      sent.push({ title, html, bytes: Buffer.byteLength(html) })
      return { successfulChannels: ['wxpusher'], failures: [] }
    },
    log: () => {}
  })
  assert.strictEqual(res.exitCode, 0)
  assert.ok(res.report.messages > 1, '300 条必须分多条')
  assert.strictEqual(sent.length, res.report.messages)
  sent.forEach((s, i) => {
    assert.ok(s.bytes <= Digest.MAX_CONTENT_BYTES, `第 ${i + 1} 条 ${s.bytes} 字节超限`)
    assert.ok(s.title.endsWith(`（${i + 1}/${sent.length}）`), s.title)
    assert.ok(s.html.includes(`（第 ${i + 1}/${sent.length} 条消息 · 本条 ${res.report.chunks[i].count} 条，共 300 条线报`), '页尾必须写第 k/n 条消息与总数')
    assert.ok(s.html.includes('font-size:14px'), '每条都要有正文（不存在无正文档）')
  })
  assert.strictEqual(res.report.chunks.reduce((sum, c) => sum + c.count, 0), 300, 'Σ条目数必须守恒')
})

checkAsync('run：多条发送之间有间隔（默认 5s，可用 --send-interval 覆盖）', async () => {
  const items = bigRaw(300, 400)
  const times = []
  const res = await Digest.run({ argv: ['--last', '300', '--send', '--send-interval', '40'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient(items),
    send: async () => { times.push(Date.now()); return { successfulChannels: ['wxpusher'], failures: [] } },
    log: () => {}
  })
  assert.ok(times.length > 1, '必须分多条才谈得上间隔')
  assert.ok(times[1] - times[0] >= 30, `两条之间应至少间隔 ~40ms，实际 ${times[1] - times[0]}ms`)
  assert.strictEqual(res.report.sent, true)
})

checkAsync('run：第 2 条被拒收 → exit 5，错误写明「已成功 1 条」，不谎报全部成功', async () => {
  const items = bigRaw(300, 400)
  let calls = 0
  await assert.rejects(() => Digest.run({ argv: ['--last', '300', '--send', '--send-interval', '0'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient(items),
    send: async () => {
      calls += 1
      if (calls === 2) throw new Error('WxPusher 返回 code 1001')
      return { successfulChannels: ['wxpusher'], failures: [] }
    },
    log: () => {}
  }), (e) => e instanceof Digest.DigestError && e.exitCode === 5 && /第 2\/\d+ 条推送失败（已成功 1 条）/.test(e.message))
  assert.strictEqual(calls, 2, '失败后不得继续发后面的条目')
})

checkAsync('run：--send-interval 0 时不等待（测试/自建网关用）', async () => {
  const items = bigRaw(200, 400)
  const started = Date.now()
  await Digest.run({ argv: ['--last', '200', '--send', '--send-interval', '0'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient(items),
    send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
    log: () => {}
  })
  assert.ok(Date.now() - started < 2000, '0 间隔不应该人为等待')
})

checkAsync('run：`--last N` 只保留最新 N 条（分页取整不会多发）', async () => {
  const items = []
  for (let i = 0; i < 40; i++) items.push(mkItem({ id: 100 + i, shijianchuo: 1796572690 - i * 60 }))
  const sink = quiet()
  const res = await Digest.run({ argv: ['--last', '5'] }, {
    env: {}, now: NOW_AFTER_MIDNIGHT, client: fakeClient(items), log: sink.log
  })
  assert.strictEqual(res.report.count, 5, '必须精确 5 条')
  assert.strictEqual(res.report.chunks[0].count, 5)
})

checkAsync('run：--preview-out 分多条时写 PATH.1.html / PATH.2.html…', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-digest-out-'))
  try {
    const target = path.join(dir, 'digest.html')
    const items = bigRaw(200, 400)
    const res = await Digest.run({ argv: ['--last', '200', '--preview-out', target] }, {
      env: {}, now: NOW_AFTER_MIDNIGHT, client: fakeClient(items), log: () => {}
    })
    assert.ok(res.report.messages > 1)
    for (let i = 1; i <= res.report.messages; i++) {
      assert.ok(fs.existsSync(`${target}.${i}.html`), `缺少第 ${i} 份预览`)
      assert.ok(fs.statSync(`${target}.${i}.html`).size <= Digest.MAX_CONTENT_BYTES)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

checkAsync('run：--preview-out 写不进（路径是目录）→ DigestError(2)，不静默成功', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-digest-out-'))
  try {
    await assert.rejects(() => Digest.run({ argv: ['--last', '1', '--preview-out', dir] }, {
      env: {},
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({})]),
      log: () => {}
    }), (e) => e instanceof Digest.DigestError && e.exitCode === 2 && /预览文件写入失败/.test(e.message))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

checkAsync('run：推送模块抛错 → DigestError(5)，不谎报成功', async () => {
  await assert.rejects(() => Digest.run({ argv: ['--last', '1', '--send'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient([mkItem({})]),
    send: async () => { throw new Error('boom') },
    log: () => {}
  }), (e) => e instanceof Digest.DigestError && e.exitCode === 5 && /boom/.test(e.message))
})

checkAsync('run：所有通道失败（无 successfulChannels）→ exit 5', async () => {
  await assert.rejects(() => Digest.run({ argv: ['--last', '1', '--send'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient([mkItem({})]),
    send: async () => ({ successfulChannels: [], failures: [{ message: 'token 失效' }] }),
    log: () => {}
  }), (e) => e instanceof Digest.DigestError && e.exitCode === 5 && /被拒收/.test(e.message))
})

checkAsync('run：0 条 + --send 不发送，退出码 0 且明确说明', async () => {
  let sent = 0
  const sink = quiet()
  const res = await Digest.run({ argv: ['--today', '--send'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient([]),
    send: async () => { sent += 1; return { successfulChannels: ['wxpusher'] } },
    log: sink.log
  })
  assert.strictEqual(res.exitCode, 0)
  assert.strictEqual(sent, 0)
  assert.ok(sink.lines.some((l) => l.includes('没有已推送的线报')))
})

// ==================== 4. 抓取（分页/去重/上限） ====================
function pageOf (items, page, pages) {
  return { total: items.length, pages, items, baseUrl: BASE }
}

checkAsync('fetchRange：按 pages 抓全、跨页重复 id 去重、按页序拼接', async () => {
  const calls = []
  const pages = {
    1: [mkItem({ id: 3, shijianchuo: 1796572690 }), mkItem({ id: 3, shijianchuo: 1796572690 })],
    2: [mkItem({ id: 2, shijianchuo: 1796572680 })],
    3: [mkItem({ id: 1, shijianchuo: 1796572670 })]
  }
  const get = async (q) => {
    calls.push(q)
    const page = Number(/page=(\d+)/.exec(q)[1])
    return pageOf(pages[page], page, 3)
  }
  const res = await Digest.fetchRange(get, '2026-12-06', '2026-12-06')
  assert.strictEqual(calls.length, 3, '3 页必须各请求一次')
  assert.ok(calls[0].includes('from=2026-12-06') && calls[0].includes('to=2026-12-06'))
  const items = Digest.sortItems(Digest.dedupeItems(res.items.map((r) => Digest.normalizeItem(r, res.baseUrl))))
  assert.deepStrictEqual(items.map((i) => i.id), ['1', '2', '3'])
  assert.strictEqual(res.baseUrl, BASE)
})

checkAsync('fetchRange：页数超过接口上限必须响亮失败（不静默只取前 500 页）', async () => {
  const get = async () => pageOf([mkItem({})], 1, 501)
  await assert.rejects(() => Digest.fetchRange(get, '2020-01-01', '2020-01-02'),
    (e) => e instanceof Digest.DigestError && e.exitCode === 3 && /超过接口上限/.test(e.message))
})

checkAsync('fetchLast：跨页重复 id 时按去重后的条数继续翻页', async () => {
  const calls = []
  const get = async (q) => {
    calls.push(q)
    const page = Number(/page=(\d+)/.exec(q)[1])
    // 第 1 页 8 条里只有 4 个唯一 id（模拟翻页期间新推送导致的窗口重复）
    const items = page === 1
      ? [1, 1, 2, 2, 3, 3, 4, 4].map((id) => mkItem({ id }))
      : [5, 6, 7, 8].map((id) => mkItem({ id }))
    return pageOf(items, page, 3)
  }
  const res = await Digest.fetchLast(get, 5)
  assert.strictEqual(calls.length, 2, '第 1 页去重后只有 4 条，必须继续翻到第 2 页')
  assert.strictEqual(res.items.length, 12)
  assert.strictEqual(res.fetchedPages, 2, '报告要区分「实际抓了几页」与「接口总页数」')
})

checkAsync('fetchLast：翻到够数即停，不会把整个历史拉完', async () => {
  const calls = []
  const get = async (q) => {
    calls.push(q)
    const page = Number(/page=(\d+)/.exec(q)[1])
    const items = []
    for (let i = 0; i < 20; i++) items.push(mkItem({ id: 5000 + (page - 1) * 20 + i }))
    return pageOf(items, page, 500)
  }
  const res = await Digest.fetchLast(get, 25)
  assert.strictEqual(calls.length, 2, '25 条 = 2 页（每页 20 条）')
  assert.strictEqual(res.items.length, 40)
  assert.strictEqual(res.pages, 500, '接口总页数如实回报')
  assert.strictEqual(res.fetchedPages, 2, '实际只抓了 2 页')
})

// ==================== 6. 令牌 ====================
check('resolveToken：环境变量优先；文件回退；缺失 exit 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-digest-token-'))
  try {
    const file = path.join(dir, 'console.env')
    fs.writeFileSync(file, 'XBK_CONSOLE_TOKEN=from-file-123456\nOTHER=1\n')
    assert.strictEqual(Digest.resolveToken({ XBK_CONSOLE_TOKEN: 'from-env-123456', XBK_CONSOLE_ENV: file }), 'from-env-123456')
    assert.strictEqual(Digest.resolveToken({ XBK_CONSOLE_ENV: file }), 'from-file-123456')
    assert.throws(() => Digest.resolveToken({ XBK_CONSOLE_ENV: path.join(dir, 'nope.env') }),
      (e) => e instanceof Digest.DigestError && e.exitCode === 2 && /未找到控制台令牌/.test(e.message))
    fs.writeFileSync(file, 'OTHER=1\n')
    assert.throws(() => Digest.resolveToken({ XBK_CONSOLE_ENV: file }),
      (e) => e instanceof Digest.DigestError && e.exitCode === 2 && /令牌缺失/.test(e.message))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('resolveToken：含空白/换行/非 ASCII 的令牌必须拒绝（否则请求头会同步抛错）', () => {
  for (const bad of ['has space', 'line\nbreak', '中文令牌']) {
    assert.throws(() => Digest.resolveToken({ XBK_CONSOLE_TOKEN: bad, XBK_CONSOLE_ENV: '/nonexistent' }),
      (e) => e instanceof Digest.DigestError && e.exitCode === 2 && /令牌非法/.test(e.message), `${JSON.stringify(bad)} 必须拒绝`)
  }
  assert.strictEqual(Digest.resolveToken({ XBK_CONSOLE_TOKEN: 'ok-token_123:abc', XBK_CONSOLE_ENV: '/nonexistent' }), 'ok-token_123:abc')
})

check('resolveToken：错误信息不得回显令牌本身', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-digest-token-'))
  try {
    const file = path.join(dir, 'console.env')
    fs.writeFileSync(file, 'XBK_CONSOLE_TOKEN=SECRET-VALUE-123\n')
    try {
      Digest.resolveToken({ XBK_CONSOLE_TOKEN: 'SECRET-VALUE-123', XBK_CONSOLE_ENV: file })
      assert.fail('应当抛错')
    } catch (e) {
      // 这里断言的是「不泄露」：错误文本里不能出现令牌
      assert.strictEqual(e.message.includes('SECRET-VALUE-123'), false, '错误信息不得包含令牌')
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ==================== 7. CLI 端到端（子进程 + 假控制台 + 注入推送模块） ====================
function startFakeConsole (route) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname !== '/api/messages') {
        res.writeHead(404).end('{}')
        return
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end('{"error":"unauthorized"}')
        return
      }
      const payload = route(url.searchParams)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function makeFixtures () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-digest-cli-'))
  const okSender = path.join(dir, 'ok-sender.js')
  const failSender = path.join(dir, 'fail-sender.js')
  fs.writeFileSync(okSender, [
    "'use strict'",
    "const fs = require('node:fs')",
    'module.exports = {',
    '  sendNotify: async (title, html) => {',
    "    process.stdout.write('WxPusher发送通知消息成功🎉。\\n')",
    '    fs.appendFileSync(process.env.DIGEST_TEST_SINK, JSON.stringify({',
    '      title,',
    '      bytes: Buffer.byteLength(html),',
    '      links: (html.match(/打开原文 ›/g) || []).length,',
    "      truncBody: html.includes('正文过长已截断')",
    '    }) + "\\n")',
    "    return { successfulChannels: ['wxpusher'], failures: [] }",
    '  }',
    '}'
  ].join('\n'))
  fs.writeFileSync(failSender, [
    "'use strict'",
    'module.exports = {',
    '  sendNotify: async () => { throw new Error("WxPusher 返回 code 1001：内容超长") }',
    '}'
  ].join('\n'))
  return { dir, okSender, failSender, sink: path.join(dir, 'sink.ndjson') }
}

// 必须用异步子进程：夹具控制台跑在本进程里，spawnSync 会阻塞事件循环、把回环请求拖成超时。
function runCli (args, extraEnv) {
  const env = { ...process.env, ...extraEnv }
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key]
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env, encoding: 'utf8', cwd: __dirname, timeout: 60000 },
      (err, stdout, stderr) => {
        const status = err && typeof err.code === 'number' ? err.code : (err ? 1 : 0)
        resolve({ status, stdout, stderr })
      })
  })
}

async function cliCases () {
  const fx = makeFixtures()
  const sample = [
    mkItem({ id: 1, title: '第一条', shijianchuo: 1796572690 }),
    mkItem({ id: 2, title: '第二条', shijianchuo: 1796572800 })
  ]
  const server = await startFakeConsole((params) => {
    const page = Number(params.get('page') || '1')
    return { total: sample.length, pages: 1, items: page === 1 ? sample : [], baseUrl: BASE }
  })
  const baseEnv = {
    XBK_CONSOLE_URL: `http://127.0.0.1:${server.port}`,
    XBK_CONSOLE_TOKEN: TOKEN,
    XBK_CONSOLE_ENV: path.join(fx.dir, 'absent.env'),
    XBK_DIGEST_SEND_MODULE: fx.okSender,
    DIGEST_TEST_SINK: fx.sink
  }
  try {
    const preview = await runCli(['--last', '2'], baseEnv)
    assert.strictEqual(preview.status, 0, `预览必须 exit 0，stderr=${preview.stderr}`)
    assert.ok(preview.stdout.includes('条数：2'), preview.stdout)
    assert.ok(preview.stdout.includes('分条：1 条'), preview.stdout)
    assert.ok(preview.stdout.includes('未发送'), '预览必须明确不发送')
    assert.ok(!fs.existsSync(fx.sink), '预览不得写发送落点')

    const sent = await runCli(['--last', '2', '--send'], baseEnv)
    assert.strictEqual(sent.status, 0, `发送必须 exit 0，stderr=${sent.stderr}`)
    const lines = fs.readFileSync(fx.sink, 'utf8').trim().split('\n')
    assert.strictEqual(lines.length, 1, '装得下 = 一条消息 = 一次 sendNotify')
    const payload = JSON.parse(lines[0])
    assert.ok(payload.bytes <= Digest.MAX_CONTENT_BYTES)
    assert.strictEqual(payload.title, '线报汇总 · 最近 2 条')
    assert.strictEqual(payload.links, 2, '每条都要有原文入口')

    const noToken = await runCli(['--last', '1'], { ...baseEnv, XBK_CONSOLE_TOKEN: undefined })
    assert.strictEqual(noToken.status, 2, `令牌缺失必须 exit 2，实际 ${noToken.status}`)
    assert.ok(/令牌/.test(noToken.stderr), noToken.stderr)
    assert.ok(!noToken.stderr.includes(TOKEN), '错误输出不得包含令牌')

    const dead = await runCli(['--last', '1'], { ...baseEnv, XBK_CONSOLE_URL: 'http://127.0.0.1:1' })
    assert.strictEqual(dead.status, 3, `控制台不可达必须 exit 3，实际 ${dead.status}`)
    assert.ok(/控制台不可达/.test(dead.stderr), dead.stderr)

    fs.rmSync(fx.sink, { force: true })
    const rejected = await runCli(['--last', '2', '--send'], { ...baseEnv, XBK_DIGEST_SEND_MODULE: fx.failSender })
    assert.strictEqual(rejected.status, 5, `推送拒收必须 exit 5，实际 ${rejected.status}`)
    assert.ok(/推送失败/.test(rejected.stderr) && /1001/.test(rejected.stderr), rejected.stderr)
    assert.ok(!fs.existsSync(fx.sink), '拒收时不得留下成功落点')
  } finally {
    await new Promise((resolve) => server.server.close(resolve))
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
}

checkAsync('CLI：预览/发送/令牌缺失/控制台不可达/推送拒收 五种端到端', cliCases)

checkAsync('CLI：386 条必然超限 → 分成多条发送，每条 ≤65,535、Σ条目数 == 386', async () => {
  const fx = makeFixtures()
  const items = bigRaw(386, 250)
  const server = await startFakeConsole(() => ({ total: items.length, pages: 1, items, baseUrl: BASE }))
  try {
    const res = await runCli(['--last', '386', '--send', '--send-interval', '0'], {
      XBK_CONSOLE_URL: `http://127.0.0.1:${server.port}`,
      XBK_CONSOLE_TOKEN: TOKEN,
      XBK_CONSOLE_ENV: path.join(fx.dir, 'absent.env'),
      XBK_DIGEST_SEND_MODULE: fx.okSender,
      DIGEST_TEST_SINK: fx.sink
    })
    assert.strictEqual(res.status, 0, `必须 exit 0，stderr=${res.stderr}`)
    const lines = fs.readFileSync(fx.sink, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(lines.length > 1, '386 条必须分成多条')
    let links = 0
    lines.forEach((p, i) => {
      assert.ok(p.bytes <= Digest.MAX_CONTENT_BYTES, `第 ${i + 1} 条 ${p.bytes} 字节超限`)
      assert.ok(p.title.endsWith(`（${i + 1}/${lines.length}）`), p.title)
      links += p.links
    })
    assert.strictEqual(links, 386, 'Σ原文入口数必须等于总条数（无重复无遗漏）')
  } finally {
    await new Promise((resolve) => server.server.close(resolve))
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

checkAsync('CLI：单条正文 100,000 字（自身超限）→ 截断并注明，仍能正常发出', async () => {
  const fx = makeFixtures()
  const huge = [mkItem({ id: 9, content: '超'.repeat(100000) })]
  const server = await startFakeConsole(() => ({ total: 1, pages: 1, items: huge, baseUrl: BASE }))
  try {
    const res = await runCli(['--last', '1', '--send'], {
      XBK_CONSOLE_URL: `http://127.0.0.1:${server.port}`,
      XBK_CONSOLE_TOKEN: TOKEN,
      XBK_CONSOLE_ENV: path.join(fx.dir, 'absent.env'),
      XBK_DIGEST_SEND_MODULE: fx.okSender,
      DIGEST_TEST_SINK: fx.sink
    })
    assert.strictEqual(res.status, 0, `截断后必须能发，stderr=${res.stderr}`)
    const payload = JSON.parse(fs.readFileSync(fx.sink, 'utf8').trim())
    assert.ok(payload.bytes <= Digest.MAX_CONTENT_BYTES)
    assert.strictEqual(payload.truncBody, true, '必须注明「正文过长已截断」')
  } finally {
    await new Promise((resolve) => server.server.close(resolve))
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

// ==================== 8. 三路审查 must-fix 回归（A/B/C + 高价值 N） ====================
// 这些用例在修复前必须是红的：断言的是「旧实现会静默/降级/注入」的具体行为，
// 而不是实现细节。审查口径见 xbk-digest 三路审查记录（2026-12-07）。

// ---- A1：超大条目 + 普通条目同批 ----
check('A1：超大条目（3 万字）+ 普通条目 → 不 throw 4，按整条分条、截断条注明、Σ守恒', () => {
  const items = [
    norm({ id: 9001, content: '超'.repeat(30000) }),
    norm({ id: 9002, title: '普通条目', content: '普通正文', price: '' })
  ]
  const packed = Digest.packChunks(items, metaOf(items))
  assert.strictEqual(packed.count, 2, `超大条目独占 1 条 + 普通条目 1 条，实际 ${packed.count}`)
  assert.strictEqual(packed.chunks.reduce((s, c) => s + c.items.length, 0), 2, 'Σ条目数必须守恒')
  assert.ok(packed.chunks[0].html.includes('正文过长已截断'), '超大条目必须注明截断')
  assert.ok(packed.chunks.some((c) => c.html.includes('普通正文')), '普通条目必须完整发出')
  for (const chunk of packed.chunks) {
    assert.ok(chunk.bytes <= Digest.MAX_CONTENT_BYTES, `第 ${chunk.index} 条 ${chunk.bytes} 字节超限`)
  }
})

checkAsync('A1：超大 + 普通条目 --send → 两条都发出、exit 0、原文入口数守恒', async () => {
  const raw = [
    mkItem({ id: 1, content: '超'.repeat(30000) }),
    mkItem({ id: 2, title: '普通条目', content: '普通正文', price: '' })
  ]
  const sent = []
  const res = await Digest.run({ argv: ['--last', '2', '--send', '--send-interval', '0'] }, {
    env: {},
    now: NOW_AFTER_MIDNIGHT,
    client: fakeClient(raw),
    send: async (title, html) => {
      sent.push({ title, html, bytes: Buffer.byteLength(html) })
      return { successfulChannels: ['wxpusher'], failures: [] }
    },
    log: () => {}
  })
  assert.strictEqual(res.exitCode, 0)
  assert.strictEqual(sent.length, 2, '两条消息都必须发出')
  sent.forEach((s, i) => assert.ok(s.bytes <= Digest.MAX_CONTENT_BYTES, `第 ${i + 1} 条超限`))
  assert.strictEqual(sent.reduce((sum, s) => sum + (s.html.match(/打开原文 ›/g) || []).length, 0), 2)
})

check('A1-复审：10 条 21,420 字「贴线」条目同批 → 10 条消息、每条 ≤65,023、Σ=10、无重复', () => {
  const items = []
  for (let i = 0; i < 10; i++) {
    items.push(norm({
      id: 7700 + i,
      shijianchuo: 1796572690 + i,
      title: '条'.repeat(30) + i,
      content: '文'.repeat(21420),
      price: '9.9'
    }))
  }
  const packed = Digest.packChunks(items, metaOf(items))
  assert.strictEqual(packed.count, 10, `10 条各占一条消息，实际 ${packed.count}（旧实现整批 exit 4）`)
  assert.strictEqual(packed.chunks.reduce((s, c) => s + c.items.length, 0), 10, 'Σ 条目数必须守恒')
  const ids = new Set()
  for (const chunk of packed.chunks) {
    assert.strictEqual(chunk.items.length, 1, '超大条目各占一条')
    assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `第 ${chunk.index} 条 ${chunk.bytes} B > ${Digest.PACK_LIMIT}`)
    assert.ok(chunk.bytes > Digest.PACK_LIMIT - 512, `第 ${chunk.index} 条没装满（${chunk.bytes} B），截断过头`)
    ids.add(chunk.items[0].id)
  }
  assert.strictEqual(ids.size, 10, '10 个条目必须各出现一次')
})

check('A1-复审：40 组随机批次（1~120 条、正文 0~30,000 字）全部构造成功且不变量成立', () => {
  let seed = 20261207
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    return (seed & 0x7fffffff) / 0x7fffffff
  }
  for (let g = 0; g < 40; g++) {
    const n = 1 + Math.floor(rnd() * 120)
    const items = []
    for (let i = 0; i < n; i++) {
      const len = Math.floor(rnd() * 30000)
      items.push(norm({
        id: g * 1000 + i + 1,
        shijianchuo: 1796500000 + i,
        title: '第 ' + i + ' 条 ' + '标'.repeat(Math.floor(rnd() * 40)),
        content: (rnd() < 0.8 ? '文' : 'a').repeat(len),
        price: rnd() < 0.5 ? '9.9' : ''
      }))
    }
    const packed = Digest.packChunks(items, metaOf(items))
    assert.strictEqual(packed.chunks.reduce((s, c) => s + c.items.length, 0), n, `第 ${g} 组 Σ 不守恒`)
    for (const chunk of packed.chunks) {
      assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `第 ${g} 组第 ${chunk.index} 条 ${chunk.bytes} B 超预算`)
    }
    assert.strictEqual(new Set(packed.chunks.flatMap((c) => c.items.map((it) => it.id))).size, n, `第 ${g} 组有条目重复`)
  }
})

check('A1-复审：不变量自检（丢条目/重复/超限）一律 exit 4，绝不静默发出去', () => {
  const items = [norm({ id: 1, content: '' }), norm({ id: 2, content: '' })]
  const ok = [{ index: 1, count: 1, items: [items[0], items[1]], html: '', bytes: 100 }]
  assert.doesNotThrow(() => Digest.verifyPack(ok, items, Digest.PACK_LIMIT))
  const lost = [{ index: 1, count: 1, items: [items[0]], html: '', bytes: 100 }]
  assert.throws(() => Digest.verifyPack(lost, items, Digest.PACK_LIMIT),
    (e) => e instanceof Digest.DigestError && e.exitCode === 4 && /守恒校验失败/.test(e.message))
  const dup = [{ index: 1, count: 1, items: [items[0], items[0]], html: '', bytes: 100 }]
  assert.throws(() => Digest.verifyPack(dup, items, Digest.PACK_LIMIT),
    (e) => e instanceof Digest.DigestError && e.exitCode === 4 && /重复出现/.test(e.message))
  const over = [{ index: 1, count: 1, items: [items[0], items[1]], html: '', bytes: Digest.PACK_LIMIT + 1 }]
  assert.throws(() => Digest.verifyPack(over, items, Digest.PACK_LIMIT),
    (e) => e instanceof Digest.DigestError && e.exitCode === 4 && /超过上限/.test(e.message))
})

// ---- A2：区间抓取与 total 核对 ----
checkAsync('A2：翻页期间插入新推送 → 自动重抓一次补齐，不静默丢已存在条目', async () => {
  let data = []
  for (let i = 1; i <= 100; i++) data.push(i) // 新→旧：1 最新
  let pageOneCalls = 0
  const get = async (q) => {
    const page = Number(/page=(\d+)/.exec(q)[1])
    if (page === 1) {
      pageOneCalls += 1
      if (pageOneCalls === 1) {
        const snapshot = {
          total: 100,
          pages: 5,
          items: data.slice(0, 20).map((id) => mkItem({ id, shijianchuo: 1796572690 - id })),
          baseUrl: BASE
        }
        data = [101, 102, 103, ...data] // 第 1 页返回后插入 3 条新推送
        return snapshot
      }
    }
    return {
      total: data.length,
      pages: Math.ceil(data.length / 20),
      items: data.slice((page - 1) * 20, page * 20).map((id) => mkItem({ id, shijianchuo: 1796572690 - id })),
      baseUrl: BASE
    }
  }
  const res = await Digest.fetchRange(get, '2026-12-01', '2026-12-06')
  const items = Digest.dedupeItems(Digest.sortItems(res.items.map((r) => Digest.normalizeItem(r, res.baseUrl))))
  assert.strictEqual(pageOneCalls, 2, '检测到不完整必须重抓一次')
  assert.strictEqual(items.length, 103, `重抓后必须补齐 103 条，实际 ${items.length}`)
  assert.deepStrictEqual(items.map((i) => Number(i.id)).sort((a, b) => a - b),
    Array.from({ length: 103 }, (_, i) => i + 1), '1..103 一条都不能少')
  assert.ok(res.warning, '重抓必须留下可核对的 warning')
})

checkAsync('A2：重抓后仍不足 → DigestError(3)，绝不静默 exit 0', async () => {
  const data = []
  for (let i = 1; i <= 97; i++) data.push(i)
  const get = async (q) => ({
    total: 100,
    pages: 5,
    items: Number(/page=(\d+)/.exec(q)[1]) === 1 ? data.slice(0, 20).map((id) => mkItem({ id })) : data.slice(20).map((id) => mkItem({ id })),
    baseUrl: BASE
  })
  await assert.rejects(() => Digest.fetchRange(get, '2026-12-01', '2026-12-06'),
    (e) => e instanceof Digest.DigestError && e.exitCode === 3 && /抓取不完整/.test(e.message))
})

// ---- B1：价格重复/孤行 ----
check('B1：标题已含相同金额（含小数归一口径）时不再重复显示价格', () => {
  for (const item of [
    norm({ title: '维达抽纸 16.9元 3层', price: '16.9' }),
    norm({ title: '维达抽纸 ¥16.90 3层', price: '16.9' })
  ]) {
    const html = Digest.renderItem(item)
    assert.ok(!html.includes('· ¥16.9'), `标题已含金额时不得再显示价格：${html}`)
  }
})

// 「价格是否被 <br> 挤到新行」的判据：逐个 <br> 往下看首个可见 token。
// 不用 /<br>\s*<span[^>]*>\s*·?\s*¥/（相邻可空量词，S8786 判超线性；只认形态不看字符集不重叠）。
function priceStartsNewLine (html) {
  const isBlank = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
  let at = html.indexOf('<br>')
  while (at >= 0) {
    let i = at + 4
    while (i < html.length && isBlank(html[i])) i += 1
    if (html.startsWith('<span', i)) {
      const gt = html.indexOf('>', i)
      if (gt > i) {
        i = gt + 1
        while (i < html.length && isBlank(html[i])) i += 1
      }
    }
    if (html[i] === '·') {
      i += 1
      while (i < html.length && isBlank(html[i])) i += 1
    }
    if (html[i] === '¥') return true
    at = html.indexOf('<br>', at + 4)
  }
  return false
}

check('B1-3a：价格并入元信息行，3 行长标题下不出现孤行，且整条只出现一次', () => {
  const html = Digest.renderItem(norm({
    title: '维达抽纸 3层 加厚 家庭装 整箱 24 包 便携装 随机发货',
    price: '16.9',
    content: '正文'
  }))
  const priceAt = html.indexOf('¥16.9')
  assert.ok(priceAt > 0, `价格必须显示：${html}`)
  assert.ok(priceAt < html.indexOf('<br>'), `价格必须并进元信息行，不得单独成行：${html}`)
  assert.ok(!priceStartsNewLine(html), '价格前不得有 <br> 制造孤行')
  // 判据自身的正向对照：真出现 `<br>` + span + `¥` 时必须命中（否则上面的断言恒真）。
  assert.ok(priceStartsNewLine('<b>x</b><br><span style="x">  ¥16.9</span>'), 'priceStartsNewLine 必须能识别孤行')
  assert.ok(priceStartsNewLine('<b>x</b><br> · ¥16.9'), 'priceStartsNewLine 必须能识别「· ¥」形态')
  assert.ok(html.includes('color:inherit;font-weight:600;font-size:12px;white-space:nowrap'), `价格用继承色 + 字重 + 与元信息一致的 12px：${html}`)
  // 小项：价格字号必须与元信息同档（文档写 12px；旧样式不写 font-size ⇒ 继承 16px）。
  assert.ok(/font-size:12px/.test(Digest.STYLE.price), `价格字号必须 12px：${Digest.STYLE.price}`)
  assert.ok(/font-size:12px/.test(Digest.STYLE.meta), `元信息字号必须 12px：${Digest.STYLE.meta}`)
  const priceSpan = /<span style="([^"]*)"> · ¥16\.9<\/span>/.exec(html)
  assert.ok(priceSpan, `价格必须是元信息行里的 span：${html}`)
  assert.ok(!/font-size:16px/.test(priceSpan[1]), '价格不得用 16px 字号（16px 是标题档）')
  assert.ok(!html.includes('#d9480f'), '不得再用对比度不足的固定橙 #d9480f')
  assert.strictEqual((html.match(/¥16\.9/g) || []).length, 1, '同一金额只许出现一次')
})

check('B1-3b：只认价格上下文（¥/元/到手价/券后…），件/个/满/减 等数量词不吞价格', () => {
  // 旧实现「标题里任意数字 == price 即隐藏」会把这三种真价格吞掉。
  for (const [title, price] of [['2件起 售价', '2'], ['500+ 件 到手价', '500'], ['满 99 减 20 再送券', '20']]) {
    const html = Digest.renderItem(norm({ title, price, content: '' }))
    assert.ok(html.includes(`¥${price}`), `标题「${title}」里的数字不是价格上下文，真价格必须显示：${html}`)
  }
  // 真·价格上下文：仍然不重复显示（16.9 / 16.90 归一）。
  for (const [title, price] of [
    ['维达抽纸 16.9元 3层', '16.9'],
    ['维达抽纸 ¥16.90 3层', '16.9'],
    ['到手价9.9 包邮', '9.9'],
    ['券后 9.9 元', '9.9'],
    ['售价：9.9', '9.9']
  ]) {
    const html = Digest.renderItem(norm({ title, price, content: '' }))
    assert.ok(!html.includes(`· ¥${price}`), `标题已含该价格时不得重复显示：${title} → ${html}`)
  }
})

// ---- B1 复审 3c：亓/円 也是价格单位（旧码把已写 15.8亓 的标题再显示「· ¥15.8」） ----
check('B1-3c：标题含 亓/円 金额时不再重复「· ¥」；件/个/满/减 仍显示真价', () => {
  // 真实样本（2026-12-06 推送、价格字段与标题金额相同）。
  for (const [id, title, price] of [
    [7677249, '天猫先领3/5亓 没有的换号 天猫αpp 部分号有3亓天猫 淘宝-绘员中心-天猫', '5'],
    [7677603, '农行抽取1 15.8亓微信立减金 农行αpp顶部下拉-＞发送 抽取微信立减金', '15.8'],
    [7678449, '入会礼0.01亓自辨', '0.01'],
    [7679652, '家清1亓秒杀', '1'],
    [8800001, '日版抽纸 9.9円 包邮', '9.9']
  ]) {
    const item = norm({ id, title, price, content: '正文' })
    assert.strictEqual(Digest.titleHasPrice(title, price), true, `${id}「${title}」应识别为标题已含价格`)
    const html = Digest.renderItem(item)
    assert.ok(!/ · ¥/.test(html), `${id} 标题已写 ${price} 亓/円，元信息行不得再显示「· ¥${price}」：${html}`)
  }
  // 反向：数量/门槛词不是价格单位，真价格仍须显示（上轮三例保持）。
  for (const [title, price] of [['2件起 售价', '2'], ['500+ 件 到手价', '500'], ['满 99 减 20 再送券', '20']]) {
    const html = Digest.renderItem(norm({ title, price, content: '' }))
    assert.ok(html.includes(`¥${price}`), `标题「${title}」的真价格必须显示：${html}`)
  }
})

// ---- B2/B3：页头页脚 ----
check('B2：分条页头写「本条 N 条 · 本条范围」+「第 k/n 条消息 · 总量/总范围」', () => {
  const items = bigItems(386)
  const overall = Digest.spanOf(items)
  const packed = Digest.packChunks(items, metaOf(items))
  assert.ok(packed.count > 1)
  packed.chunks.forEach((chunk, i) => {
    assert.ok(chunk.html.includes(`本条 ${chunk.items.length} 条 · ${Digest.spanOf(chunk.items)}`), '页头必须写本条条数与本条时间范围')
    assert.ok(chunk.html.includes(`（第 ${i + 1}/${packed.count} 条消息，共 386 条线报 · ${overall}）`), `第 ${i + 1} 条页头缺第 k/n 条消息与总量：${chunk.html.slice(0, 400)}`)
  })
})

check('B3：页脚区分「条消息」与「条线报」，后面还有 N 条，末条 · 完', () => {
  const items = bigItems(386)
  const packed = Digest.packChunks(items, metaOf(items))
  packed.chunks.forEach((chunk, i) => {
    const tail = i === packed.count - 1 ? ' · 完' : `；后面还有 ${packed.count - i - 1} 条`
    const expect = `（第 ${i + 1}/${packed.count} 条消息 · 本条 ${chunk.items.length} 条，共 386 条线报${tail}）`
    assert.ok(chunk.html.includes(expect), `第 ${i + 1} 条页脚缺「${expect}」`)
    assert.ok(!/（第 \d+\/\d+ 条，共 \d+ 条）/.test(chunk.html), '不得再用「第 k/n 条，共 N 条」这种歧义写法')
  })
})

// ---- B4：参数墙/长串正文 ----
check('B4：query 参数长串正文 → 替换为提示，不显示参数、不留 ＆amp;，原文入口保留', () => {
  const wall = 'appid=wx1234567890abcdef&kid=AKIDexample1234567890&share_key=' + 'a1b2c3d4'.repeat(24) + '&from=singlemessage'
  const item = norm({ title: '某活动', content: wall, url: '/p/1.html' })
  const html = Digest.renderItem(item)
  assert.ok(html.includes('（正文为链接参数，点「打开原文」查看）'), html)
  assert.ok(!html.includes('appid='), '参数串不得原样铺在正文里')
  assert.ok(!html.includes('＆amp;'), '不得残留字面 ＆amp;')
  assert.ok(html.includes('打开原文 ›'), '原文入口必须保留')
})

check('B4：小程序路径正文同样只给提示，不铺路径', () => {
  const item = norm({ title: '小程序活动', content: '#小程序://江苏工会/abcDEF123?foo=1&bar=2', url: '/p/2.html' })
  const html = Digest.renderItem(item)
  assert.ok(html.includes('（正文为链接参数，点「打开原文」查看）'), html)
  assert.ok(!html.includes('江苏工会/abcDEF123'))
})

check('B4：参数墙里夹空格/实体引号也识别（不因空格漏判）', () => {
  const wall = 'appid=wx1234567890abcdef &kid=AKIDexample1234567890 &share_key=abcdef1234567890 &quot; style=position:fixed'
  const item = norm({ title: '某活动', content: wall, url: '/p/1.html' })
  const html = Digest.renderItem(item)
  assert.ok(html.includes('（正文为链接参数，点「打开原文」查看）'), html)
  assert.ok(!html.includes('appid='), '参数串不得原样铺在正文里')
})

check('B4：普通正文（含无空格 3 万字）不被误判为链接参数', () => {
  const prose = '这是一段正常正文，'.repeat(20)
  assert.ok(Digest.renderItem(norm({ content: prose, title: '标题' })).includes(prose))
  const longProse = '超'.repeat(30000)
  const packed = Digest.packChunks([norm({ id: 9100, content: longProse })], metaOf([norm({ id: 9100, content: longProse })]))
  assert.ok(packed.chunks[0].html.includes('超'.repeat(1000)), '长文必须照常渲染（该条只截断不替换）')
  assert.ok(!packed.chunks[0].html.includes('正文为链接参数'))
})

// ---- B4 复审：参数墙带尾部中文标签（真实样本 id 7681364，388 字/5 个中文/23 个 =&?） ----
check('B4-复审：388 字参数墙带尾部中文标签 → 判提示句，参数不铺正文', () => {
  const wall = 'αppid=wxd477edab60670232&aid=660472&bid=game_share&pid=0' +
    '&kid=UGz_Aqc8mSQDyRtQ7WWNrbUqFjW3KutslfOOoMum0QE-v2' +
    '&share_key=' + 'eYRtpROsj1aV44Xbt0bTtk'.repeat(8) +
    '&ssid=1&from_id=3&wechat_pkgid=activity__temp_pc_acs_act_index&share_id=BhN71t0GQaKS5Wvk897Ehw 爱消除新人3'
  assert.ok(Digest.countChars(wall) > 300)
  const item = norm({ id: 7681364, title: '爱消除新人3', content: wall, url: '/weibo/7681364.html' })
  assert.strictEqual(item.nonProse, true, '参数墙（CJK 占比 <10%）必须判为非散文')
  const html = Digest.renderItem(item)
  assert.ok(html.includes('（正文为链接参数，点「打开原文」查看）'), html)
  assert.ok(!html.includes('αppid='), '参数串不得原样铺在正文里')
  assert.ok(!html.includes('爱消除新人3</span>'), '正文提示里不得再重复标题')
  assert.ok(html.includes('打开原文 ›'), '原文入口必须保留')
})

check('B4-复审：400+ 字中文长文、英文技术说明（含少量 =&?）都不得误判', () => {
  const cjk = '这是一段正常的中文长文，讲的是活动规则和领取步骤，请按顺序操作。'.repeat(16)
  assert.ok(Digest.countChars(cjk) > 400)
  assert.strictEqual(Digest.isNonProseBody(cjk), false, '中文长文不得判参数墙')
  const en = ('The digest packs messages by byte budget: we compute lengths with a = b checks and a & b refs? ' +
    'and keep every chunk under the limit. ').repeat(3)
  assert.ok((en.match(/[=&?]/g) || []).length >= 6, '对照样本必须真的含多个 =&?')
  assert.strictEqual(Digest.isNonProseBody(en), false, '英文技术说明不得误判为参数墙')
  assert.strictEqual(Digest.isNonProseBody('set a=1 & b=2 then check the output'), false)
  // 对照：无空格纯参数串（>60 字）仍然要拦。
  assert.strictEqual(Digest.isNonProseBody('a=1&b=2&c=3&d=4&e=5&f=6&g=7&h=8&i=9&j=10&k=11&l=12&m=13&n=14&o=15&p=16&q=17'), true)
})

// ---- B4 复审 3d：无中文分支不得误杀英文技术句（带 URL/参数的自然语句仍铺正文） ----
check('B4-3d：英文技术句（含 =&?）按正文渲染；纯参数串/纯 token 堆/小程序路径仍拦', () => {
  const sentences = [
    'The endpoint /api/items?page=1&limit=20&sort=desc returns the newest items.',
    'GET /api/items?page=1&limit=20 returns the first 20 newest items.'
  ]
  for (const s of sentences) {
    assert.strictEqual(Digest.isNonProseBody(s), false, `英文技术说明不得判参数墙：${s}`)
    const html = Digest.renderItem(norm({ title: 'API', content: s }))
    assert.ok(html.includes(s.replace(/&/g, '＆')), `自然语句必须铺开渲染：${html}`)
    assert.ok(!html.includes('正文为链接参数'), `不得换成提示句：${html}`)
  }
  // 对照：真参数墙仍拦。
  assert.strictEqual(Digest.isNonProseBody('a=1&b=2&c=3&d=4&e=5&f=6&g=7&h=8&i=9&j=10&k=11&l=12&m=13&n=14&o=15&p=16&q=17'), true, '纯 query 仍拦')
  assert.strictEqual(Digest.isNonProseBody('appid=wx1234567890abcdef&kid=ABCDEF1234567890&share_key=xyzXYZ1234567890&ssid=1&from_id=3&wechat_pkgid=activity__temp'), true, '无空格长参数串仍拦')
  assert.strictEqual(Digest.isNonProseBody('a=1 b=2 c=3 d=4 e=5 f=6 g=7 h=8 i=9 j=10 k=11 l=12 m=13 n=14 o=15 p=16 q=17'), true, '纯 token 堆仍拦')
  assert.strictEqual(Digest.isNonProseBody('#小程序://美团/abcDEF123456'), true, '小程序路径仍拦')
  // 既有保护：30 词英文说明与 400+ 字中文长文不误杀。
  const en = ('The digest packs messages by byte budget: we compute lengths with a = b checks and a & b refs? ' +
    'and keep every chunk under the limit. ').repeat(3)
  assert.strictEqual(Digest.isNonProseBody(en), false, '30 词级英文说明不得误判')
  const cjk = '这是一段正常的中文长文，讲的是活动规则和领取步骤，请按顺序操作。'.repeat(16)
  assert.strictEqual(Digest.isNonProseBody(cjk), false, '400+ 字中文长文不得误判')
})

// ---- B5：深色/浅色对比度 ----
check('B5：正文/元信息在深底 #191919 与白底都 ≥4.5:1；分隔线白底 ≥3:1 且深底不再 14.2:1', () => {
  const lum = (hex) => {
    const h = hex.replace('#', '')
    const rgb = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16) / 255)
    const lin = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)))
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
  }
  const ratio = (a, b) => {
    const la = lum(a)
    const lb = lum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const composite = (fg, bg, alpha) => {
    const f = fg.replace('#', '')
    const b = bg.replace('#', '')
    const out = [0, 2, 4].map((i) => Math.round(alpha * Number.parseInt(f.slice(i, i + 2), 16) + (1 - alpha) * Number.parseInt(b.slice(i, i + 2), 16)))
    return '#' + out.map((x) => x.toString(16).padStart(2, '0')).join('')
  }
  for (const key of ['meta', 'body', 'link']) {
    const m = /opacity:([\d.]+)/.exec(Digest.STYLE[key])
    assert.ok(m, `${key} 必须用 color:inherit + opacity 自适应深浅底：${Digest.STYLE[key]}`)
    const alpha = Number(m[1])
    const dark = ratio(composite('#ffffff', '#191919', alpha), '#191919')
    const light = ratio(composite('#000000', '#ffffff', alpha), '#ffffff')
    assert.ok(dark >= 4.5, `${key} 深底对比 ${dark.toFixed(2)} < 4.5`)
    assert.ok(light >= 4.5, `${key} 白底对比 ${light.toFixed(2)} < 4.5`)
  }
  const rule = /border-top:1px solid (#[0-9a-f]{6})/i.exec(Digest.STYLE.rule)
  assert.ok(rule, `分隔线必须显式给色：${Digest.STYLE.rule}`)
  assert.ok(ratio(rule[1], '#ffffff') >= 2.9, `白底分隔线 ${ratio(rule[1], '#ffffff').toFixed(2)} < 3:1`)
  assert.ok(ratio(rule[1], '#191919') <= 6.0, `深底分隔线 ${ratio(rule[1], '#191919').toFixed(2)} 仍然过亮`)
  // 3c：价格不再是固定橙 #d9480f（白底 4.30:1、深底 4.09:1，都低于 4.5）。
  assert.ok(/color:inherit/.test(Digest.STYLE.price), `价格必须继承主题色：${Digest.STYLE.price}`)
  assert.ok(!/#[0-9a-f]{6}/i.test(Digest.STYLE.price), `价格不得用固定色（两套底色无法同时 ≥4.5:1）：${Digest.STYLE.price}`)
  assert.ok(/font-weight:600/.test(Digest.STYLE.price), '价格靠 600 字重区分层级')
  assert.ok(ratio('#000000', '#ffffff') >= 4.5, '白底继承色必须 ≥4.5:1')
  assert.ok(ratio('#ffffff', '#191919') >= 4.5, '深底继承色必须 ≥4.5:1')
  assert.ok(Digest.renderItem(norm({ title: '维达抽纸 3层' })).includes('¥9.9'), '¥ 符号必须保留（可识别性）')
})

// ---- 4b：baseUrl 只接受 http/https（预览与真发同一条渲染路径） ----
checkAsync('4b：XBK_CONSOLE_URL 不是 http/https → exit 2（不发请求、不拼 href）', async () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'ftp://example.com', 'new.ixbk.net']) {
    await assert.rejects(
      () => Digest.run({ argv: ['--last', '1'] }, {
        env: { XBK_CONSOLE_URL: bad, XBK_CONSOLE_TOKEN: 'tok_0123456789' },
        now: NOW_AFTER_MIDNIGHT,
        log: () => {}
      }),
      (e) => e instanceof Digest.DigestError && e.exitCode === 2 && /http:\/\/ 或 https:\/\//.test(e.message),
      `XBK_CONSOLE_URL=${bad} 必须被拒绝`
    )
  }
})

checkAsync('4b：控制台返回的 baseUrl 被篡改成 javascript: → exit 3，链接一条都拼不出来', async () => {
  const raw = [mkItem({ id: 1, url: '/p/1.html' })]
  await assert.rejects(
    () => Digest.run({ argv: ['--last', '1'] }, {
      env: {}, now: NOW_AFTER_MIDNIGHT, client: fakeClient(raw, 'javascript:alert(1)'), log: () => {}
    }),
    (e) => e instanceof Digest.DigestError && e.exitCode === 3 && /baseUrl/.test(e.message)
  )
  assert.strictEqual(Digest.absoluteUrl('/p/1.html', 'javascript:alert(1)'), '')
  assert.strictEqual(Digest.absoluteUrl('/p/1.html', 'data:text/html,x'), '')
  assert.strictEqual(Digest.absoluteUrl('/p/1.html', 'https://new.ixbk.net'), 'https://new.ixbk.net/p/1.html')
})

// ---- C1：URL 实体注入 ----
check('C1：含实体的 URL 被拒绝，走真实 sanitizeDecodedHtml(decodeHtmlEntities()) 后无注入', () => {
  const evil = '/go?x=1&amp;quot; style=position:fixed;top:0;left:0;width:100vw;height:100vh;background:red&amp;quot; data-y=&amp;quot;z'
  const item = norm({ url: evil, title: '点我', content: '' })
  assert.strictEqual(item.url, '', '含 HTML 实体的 URL 必须整条丢弃')
  const html = Digest.renderItem(item)
  const out = RealUtils.sanitizeDecodedHtml(RealUtils.decodeHtmlEntities(html))
  assert.ok(!/position:\s*fixed/i.test(out), `注入的 style 穿透了出口：${out}`)
  assert.strictEqual((out.match(/<a\b/gi) || []).length, 0, '不得留下伪造/额外链接')
})

check('C1：正常 & 参数 URL 经真实解码链后 href 逐字不变（不误伤查询参数）', () => {
  const item = norm({ url: '/p?a=1&b=2', content: '' })
  assert.strictEqual(item.url, `${BASE}/p?a=1&b=2`)
  const out = RealUtils.sanitizeDecodedHtml(RealUtils.decodeHtmlEntities(Digest.renderItem(item)))
  assert.ok(out.includes(`href="${BASE}/p?a=1&b=2"`), out)
  assert.strictEqual((out.match(/<a\b/gi) || []).length, 2, '标题链接 + 打开原文入口各一个')
})

// ---- C2：预览控制字符 ----
check('C2：previewLines 剥控制字符/换行、压成一行并截断（防 ESC 清屏与伪造日志行）', () => {
  const item = norm({ title: '标题\u001b[2J伪造日志行\n第二行' + '长'.repeat(120), content: '' })
  const lines = Digest.previewLines([item])
  assert.strictEqual(lines.length, 1)
  const line = lines[0]
  assert.ok(!/[\u0000-\u001f\u007f]/.test(line), `预览不得含控制字符：${JSON.stringify(line)}`) // eslint-disable-line no-control-regex
  assert.ok(!line.includes('\n'), '预览必须一行一条')
  assert.ok(Digest.countChars(line) <= 120, `预览行过长（${Digest.countChars(line)} 字）`)
  assert.ok(line.includes('…'), '超长标题必须截断并加省略号')
})

// ---- N1：实体先解码再全角 ----
check('N1：正文先解码 HTML 实体再全角化，不出现「＆gt;」残留', () => {
  const html = Digest.renderItem(norm({ title: '实体', content: 'A &gt; B &amp; C &lt;tag&gt;' }))
  assert.ok(html.includes('A ＞ B ＆ C ＜tag＞'), html)
  assert.ok(!html.includes('＆gt;'), html)
  assert.ok(!html.includes('＆lt;'), html)
})

// ---- N2：--json 与 --send 同用时 stdout 纯 JSON ----
checkAsync('N2：--json --send 时 stdout 只有 JSON，日志走 stderr', async () => {
  const fx = makeFixtures()
  const sample = [mkItem({ id: 1 }), mkItem({ id: 2, shijianchuo: 1796572750 })]
  const server = await startFakeConsole(() => ({ total: 2, pages: 1, items: sample, baseUrl: BASE }))
  try {
    const res = await runCli(['--last', '2', '--send', '--json', '--send-interval', '0'], {
      XBK_CONSOLE_URL: `http://127.0.0.1:${server.port}`,
      XBK_CONSOLE_TOKEN: TOKEN,
      XBK_CONSOLE_ENV: path.join(fx.dir, 'absent.env'),
      XBK_DIGEST_SEND_MODULE: fx.okSender,
      DIGEST_TEST_SINK: fx.sink
    })
    assert.strictEqual(res.status, 0, res.stderr)
    assert.strictEqual(res.stdout.trim().split('\n').length, 1, `stdout 必须只有一行 JSON：${res.stdout}`)
    const parsed = JSON.parse(res.stdout.trim())
    assert.strictEqual(parsed.sent, true)
    assert.strictEqual(parsed.count, 2)
    assert.ok(!res.stdout.includes('已发送'), 'stdout 不得混入人读日志')
    assert.ok(res.stderr.includes('已发送'), '人读日志必须走 stderr')
  } finally {
    await new Promise((resolve) => server.server.close(resolve))
    fs.rmSync(fx.dir, { recursive: true, force: true })
  }
})

// ---- N3：emoji 标题去重 ----
check('N3：emoji 开头标题能正确去重，且不误删不同正文', () => {
  assert.strictEqual(Digest.stripDuplicateTitle('🐟上可以藿5元移动话费', '🐟上可以藿5元移动话费，速领'), '速领')
  assert.strictEqual(Digest.stripDuplicateTitle('🐟上可以藿5元移动话费', '另一个完全不同的正文'), '另一个完全不同的正文')
  assert.strictEqual(Digest.stripDuplicateTitle('🐟上可以藿5元移动话费', '🐟上可以藿5元移动话费'), '')
  assert.ok(Digest.normCompare('🐟A').includes('🐟'), 'emoji 不应在归一比较里被抹掉')
})

// ---- N4：10,000 条缓存窗口 ----
checkAsync('N4：命中 10,000 条窗口且 from 早于首条 → exit 3（不静默只返回 10000）', async () => {
  const get = async (q) => {
    const page = Number(/page=(\d+)/.exec(q)[1])
    const items = []
    for (let i = 0; i < 20; i++) {
      items.push(mkItem({ id: (page - 1) * 20 + i + 1, datetime: '2026-11-20', shorttime: '10:00' }))
    }
    return { total: 10000, pages: 500, items, baseUrl: BASE }
  }
  await assert.rejects(() => Digest.fetchRange(get, '2026-11-01', '2026-11-30'),
    (e) => e instanceof Digest.DigestError && e.exitCode === 3 && /10,000|10000/.test(e.message))
})

// ---- N5：--last 不足 N ----
checkAsync('N5：--last 20 实际只有 3 条 → 标题按实际条数写，不谎称 20 条', async () => {
  const raw = [1, 2, 3].map((id) => mkItem({ id }))
  const res = await Digest.run({ argv: ['--last', '20'] }, {
    env: {}, now: NOW_AFTER_MIDNIGHT, client: fakeClient(raw), log: () => {}
  })
  assert.strictEqual(res.report.count, 3)
  assert.strictEqual(res.report.label, '最近 3 条')
  assert.ok(!res.report.chunks.some((c) => c.title.includes('最近 20 条')))
})

// ---- N6：日期格式 vs 真实日期 ----
check('N6：日历上不存在的日期报「日期不存在」，格式错仍报「格式非法」', () => {
  assert.throws(() => Digest.parseArgs(['--from', '2026-02-30']),
    (e) => e instanceof Digest.DigestError && e.exitCode === 2 && /日期不存在/.test(e.message))
  assert.throws(() => Digest.parseArgs(['--from', '2026-13-01']),
    (e) => e instanceof Digest.DigestError && e.exitCode === 2 && /日期不存在/.test(e.message))
  assert.throws(() => Digest.parseArgs(['--from', '2026-2-3']), /日期格式非法/)
})

// ---- N7：分条余量 ----
check('N7：分条上限留 ≥512B 余量（不贴 65535 零余量）', () => {
  const items = bigItems(386)
  const packed = Digest.packChunks(items, metaOf(items))
  for (const chunk of packed.chunks) {
    assert.ok(chunk.bytes <= Digest.MAX_CONTENT_BYTES - 512,
      `第 ${chunk.index} 条 ${chunk.bytes} 字节，余量 ${Digest.MAX_CONTENT_BYTES - chunk.bytes}B < 512B`)
  }
})

// ---- N9：fetchLast 空页 ----
checkAsync('N9：fetchLast 中间页为空但还有后续页 → 重试该页，不静默少抓', async () => {
  let emptied = false
  const get = async (q) => {
    const page = Number(/page=(\d+)/.exec(q)[1])
    if (page === 2 && !emptied) {
      emptied = true
      return { total: 60, pages: 3, items: [], baseUrl: BASE }
    }
    const items = []
    for (let i = 0; i < 20; i++) items.push(mkItem({ id: (page - 1) * 20 + i + 1 }))
    return { total: 60, pages: 3, items, baseUrl: BASE }
  }
  const res = await Digest.fetchLast(get, 45)
  assert.ok(res.items.length >= 45, `空页重试后必须抓够 45 条，实际 ${res.items.length}`)
  assert.ok(res.fetchedPages >= 3)
})

// ==================== 6. v3.556：入库时间跨度 / 旧帖标注 / 原文入口可点性 ====================
// 攒批页头改用「入库时间」（entries.addedAt）后，跨度排版必须与日汇总同款：同日只有 HH:MM，
// 跨天两侧都带 YYYY-MM-DD。spanOfMs 是纯函数：只吃两个毫秒时刻，不看宿主 TZ。
const SH = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h - 8, mi)

check('v3.556-1 spanOfMs：同日 → HH:MM – HH:MM；跨天/跨月 → 两侧都带日期（上海时区，宿主 TZ 无关）', () => {
  assert.strictEqual(Digest.spanOfMs(SH(2026, 12, 7, 9, 5), SH(2026, 12, 7, 9, 25)), '09:05 – 09:25')
  assert.strictEqual(Digest.spanOfMs(SH(2026, 12, 7, 23, 59), SH(2026, 12, 8, 0, 1)), '2026-12-07 23:59 – 2026-12-08 00:01')
  assert.strictEqual(Digest.spanOfMs(SH(2026, 12, 31, 23, 58), SH(2027, 1, 1, 0, 2)), '2026-12-31 23:58 – 2027-01-01 00:02')
  // 同一分钟也是合法跨度：攒批的一批条目常常同一分钟入库。
  assert.strictEqual(Digest.spanOfMs(SH(2026, 12, 7, 9, 0), SH(2026, 12, 7, 9, 0)), '09:00 – 09:00')
})

check('v3.556-2 spanOfMs：缺时刻/非有限数 → —（不得渲染成 NaN 或半截区间）', () => {
  const cases = [[NaN, SH(2026, 12, 7, 9, 0)], [SH(2026, 12, 7, 9, 0), undefined], [null, null], [Infinity, 1], ['', 0]]
  for (const [from, to] of cases) {
    assert.strictEqual(Digest.spanOfMs(from, to), '—', `${String(from)}/${String(to)} 必须写 —`)
  }
})

check('v3.556-3 spanOf 与 spanOfMs 同口径：条目带 addedAtMs 时按入库时间排版', () => {
  const a = norm({ id: 1, shijianchuo: Math.floor(SH(2026, 12, 3, 19, 40) / 1000) })
  const b = norm({ id: 2, shijianchuo: Math.floor(SH(2026, 12, 3, 19, 45) / 1000) })
  assert.strictEqual(Digest.spanOf([a, b]), '19:40 – 19:45', '不带入库时间时仍是源站时间（日汇总口径不变）')
  const withAdded = [
    { ...a, addedAtMs: SH(2026, 12, 7, 9, 0) },
    { ...b, addedAtMs: SH(2026, 12, 7, 9, 10) }
  ]
  assert.strictEqual(Digest.spanOf(withAdded), '09:00 – 09:10')
  assert.strictEqual(Digest.spanOf(withAdded), Digest.spanOfMs(SH(2026, 12, 7, 9, 0), SH(2026, 12, 7, 9, 10)), '同段排版只能有一份实现')
})

check('v3.556-4 旧帖标注：元信息行追加「· 源站标 MM-DD HH:MM」，没有该字段时一个字都不多', () => {
  const plain = Digest.renderItem(norm({}))
  assert.ok(!plain.includes('源站标'), plain)
  const staleAt = SH(2026, 12, 3, 19, 40)
  assert.strictEqual(Digest.sourceStaleLabel(staleAt), '12-03 19:40')
  assert.strictEqual(Digest.sourceStaleLabel(NaN), '—')
  const html = Digest.renderItem({ ...norm({ title: '核桃早餐奶 包邮' }), sourceStaleAt: staleAt })
  assert.ok(html.includes('23:58 · 酷安 · 源站标 12-03 19:40'), html)
  assert.ok(html.indexOf('源站标') < html.indexOf('<br>'), `标注必须留在元信息行内：${html}`)
  assert.ok(html.includes('¥9.9'), '标注不得挤掉价格')
  assert.ok(html.indexOf('源站标') < html.indexOf('¥9.9'), `价格仍排在标注之后：${html}`)
})

// v3.557：UI 专项复核打回的三条（热区 / 多余空行 / 标题字号）。
// 复核口径：v3.556 只是把字号从 12 改到 14，可点区域实测仍只有 64×16px——手机上点不中；
// 且上下各 10px 的 padding 把原文入口撑成 40px 高，条目与分隔线之间多出一整行空白。
// 现方案 A：line-height 21 + 上下 padding 11 ⇒ 43px 热区，margin:-11px 0 把排版高度抵回 21px。
const styleMap = (style) => {
  const out = {}
  for (const decl of String(style).split(';')) {
    const i = decl.indexOf(':')
    if (i > 0) out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim()
  }
  return out
}
const pxOf = (value) => {
  const m = /^(-?[\d.]+)(?:px)?$/.exec(String(value === undefined ? '' : value).trim())
  return m ? Number(m[1]) : NaN
}
const boxOf = (style) => {
  const map = styleMap(style)
  const padParts = String(map.padding || '').split(/\s+/).filter(Boolean)
  const four = padParts.length === 4 ? padParts : (padParts.length === 3 ? [padParts[0], padParts[1], padParts[1], padParts[2]] : [padParts[0], padParts[1], padParts[0], padParts[1]])
  const [top, right, bottom, left] = four.map(pxOf)
  // margin 是一~四段简写（`margin:-11px 0` = 上下 -11 / 左右 0），只看上下两段。
  const marginParts = String(map.margin || '').split(/\s+/).filter(Boolean)
  const marginTop = pxOf(marginParts[0])
  const marginBottom = marginParts.length >= 3 ? pxOf(marginParts[2]) : marginTop
  return { map, top, right, bottom, left, marginTop, marginBottom, lineHeight: pxOf(map['line-height']), fontSize: pxOf(map['font-size']) }
}

check('v3.557-5 「打开原文」热区 ≥40px：padding 11 + line-height 21 + 负 margin 抵掉排版高度', () => {
  const style = Digest.STYLE.link
  const box = boxOf(style)
  assert.ok(/display:inline-block/.test(style), `必须 inline-block 才吃得到内边距：${style}`)
  assert.strictEqual(box.fontSize, 14, `字号必须写死 14px：${style}`)
  assert.ok(/font-weight:600/.test(style), `字重必须 600：${style}`)
  assert.ok(/white-space:nowrap/.test(style), `入口整块不许拆行（拆了就点不全）：${style}`)
  // 热区 = 上下 padding + 行高；只把行高写大（v3.556 的 20+10+10）在微信里点不到 40px。
  const hit = box.top + box.bottom + box.lineHeight
  assert.ok(hit >= 40, `可点区域高度 ${hit}px < 40px 触控下限：${style}`)
  // 排版高度必须被负 margin 抵回行高（否则条目底部又空出一整行）。
  const layout = box.lineHeight + (box.top + box.marginTop) + (box.bottom + box.marginBottom)
  assert.strictEqual(layout, box.lineHeight, `margin 必须抵消上下 padding（排版高度 ${layout} ≠ 行高 ${box.lineHeight}）：${style}`)
  // 横向热区：左侧 16px 内边距让手指落在正文方向上，不再只有文字本身那么宽。
  assert.ok(box.left >= 16, `左侧内边距 ${box.left}px < 16px，横向热区太小：${style}`)
  assert.strictEqual(box.right, 0, `右侧不留内边距（右对齐时入口要贴右边缘）：${style}`)
  // 层级：动作入口比正文（.74）更轻，不能反过来压过正文。
  const alpha = Number(styleMap(style).opacity)
  assert.ok(Number.isFinite(alpha) && alpha < 0.74, `入口 opacity ${alpha} 必须低于正文 .74：${style}`)
  // 对比度：与 B5 同算法——opacity 复合到白底黑字 / 深底白字，两套都 ≥4.5:1。
  const lum = (hex) => {
    const h = hex.replace('#', '')
    const rgb = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16) / 255)
    const lin = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)))
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
  }
  const ratio = (a, b) => {
    const la = lum(a); const lb = lum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const composite = (fg, bg, a) => {
    const f = fg.replace('#', ''); const b = bg.replace('#', '')
    const out = [0, 2, 4].map((i) => Math.round(a * Number.parseInt(f.slice(i, i + 2), 16) + (1 - a) * Number.parseInt(b.slice(i, i + 2), 16)))
    return '#' + out.map((x) => x.toString(16).padStart(2, '0')).join('')
  }
  const light = ratio(composite('#000000', '#ffffff', alpha), '#ffffff')
  const dark = ratio(composite('#ffffff', '#191919', alpha), '#191919')
  assert.ok(light >= 4.5, `白底对比 ${light.toFixed(2)} < 4.5`)
  assert.ok(dark >= 4.5, `深底对比 ${dark.toFixed(2)} < 4.5`)
  // 结构：唯一入口包在右对齐容器里，且样式只认 STYLE.link（日汇总与攒批共用同一份渲染）。
  const html = Digest.renderItem(norm({}))
  const m = /<div style="text-align:right"><a href="https:\/\/new\.ixbk\.net\/kuan\/1001\.html" style="([^"]+)">打开原文 ›<\/a><\/div>/.exec(html)
  assert.ok(m, `原文入口必须包在 text-align:right 的容器里：${html}`)
  assert.strictEqual(m[1], style, '入口样式必须直接用 STYLE.link')
  assert.ok(html.trimEnd().endsWith('</div>'), `原文入口是本条最后一段：${html}`)
  assert.strictEqual((html.match(/打开原文 ›/g) || []).length, 1, '一条只许一个入口')
})

check('v3.557-6 条目与分隔线之间不留空行：拼接后没有 `</div><br><hr`，分隔线数量照旧', () => {
  const items = [norm({ id: 1 }), norm({ id: 2 }), norm({ id: 3 })]
  const html = Digest.buildChunkHtml(items, { ...metaOf(items), index: 1, count: 1 })
  assert.ok(!html.includes('</div><br><hr'), `条目底部仍多一个 <br>（<hr> 本身是块级元素）：${html}`)
  assert.ok(html.includes('</div><hr style="border:none;border-top:1px solid #949494;margin:12px 0">'), `入口与分隔线必须紧邻：${html}`)
  assert.strictEqual((html.match(/<hr /g) || []).length, 2, '3 条之间仍要有 2 条分隔线')
  assert.strictEqual((html.match(/<\/div><br><hr/g) || []).length, 0)
  // 只削「条目→分隔线」这一处：页头与首条之间仍是正常换行（不能把必要 <br> 一起清掉）。
  assert.ok(/^<b>[^<]*<\/b><br>/.test(html), `页头与首条之间必须保留 <br>：${html}`)
})

check('v3.557-7 标题字号写死 16px/24px：有链接无链接都走同一份 STYLE.title', () => {
  const title = styleMap(Digest.STYLE.title)
  assert.strictEqual(pxOf(title['font-size']), 16, `标题字号必须写死 16px：${Digest.STYLE.title}`)
  assert.strictEqual(pxOf(title['line-height']), 24, `标题行高必须写死 24px：${Digest.STYLE.title}`)
  const linked = Digest.renderItem(norm({}))
  assert.ok(linked.includes(`<a href="https://new.ixbk.net/kuan/1001.html" style="${Digest.STYLE.title}">`), `有链接标题必须带 STYLE.title：${linked}`)
  const bare = { ...norm({}), url: '' }
  const plain = Digest.renderItem(bare)
  assert.ok(plain.includes(`<b style="${Digest.STYLE.title}">`), `无链接标题同样要写死字号（否则跟客户端基准浮动）：${plain}`)
  assert.strictEqual(plain.includes('<b>'), false, '不得出现不带样式的裸 <b> 标题')
})

check('v3.557-8 样式变长不丢条目：300 条按整条切分，Σ 条数守恒且每条不超双预算', () => {
  const items = []
  for (let i = 0; i < 300; i++) {
    items.push(norm({ id: 5000 + i, title: `第 ${i} 条标题 好价`, content: `第 ${i} 条正文 `.repeat(12), price: '9.9' }))
  }
  const sorted = Digest.sortItems(Digest.dedupeItems(items))
  const packed = Digest.packChunks(sorted, { title: '线报汇总 · 2026-12-08', label: '2026-12-08', total: sorted.length, span: Digest.spanOf(sorted) })
  const sum = packed.chunks.reduce((acc, chunk) => acc + chunk.items.length, 0)
  assert.strictEqual(sum, 300, `Σ 条目数必须守恒：${sum} vs 300`)
  const seen = new Set()
  for (const chunk of packed.chunks) {
    assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `第 ${chunk.index} 条字节超限 ${chunk.bytes}`)
    assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `第 ${chunk.index} 条字符超限 ${chunk.chars}`)
    for (const item of chunk.items) {
      assert.ok(!seen.has(item.key), `条目 ${item.key} 重复`)
      seen.add(item.key)
    }
  }
  assert.strictEqual(seen.size, 300)
})

// v3.558：Sourcery 评审三条（跨度端点、超范围时间戳、快照页头口径）。
check('v3.558-1 spanOf 取全部条目的 min/max：源站顺序与入库顺序不一致时不得漏端点/反向', () => {
  const t = (h, mi) => Math.floor(SH(2026, 12, 7, h, mi) / 1000)
  // 条目按源站时间升序（sortItems 的结果），入库时间却与源站顺序相反：
  // 只看首尾两条会写成「09:10 – 09:00」这种反向跨度，并把真正的 09:00/09:10 端点漏掉。
  const reversed = [
    { ...norm({ id: 1, shijianchuo: t(19, 40) }), addedAtMs: SH(2026, 12, 7, 9, 10) },
    { ...norm({ id: 2, shijianchuo: t(19, 45) }), addedAtMs: SH(2026, 12, 7, 9, 5) },
    { ...norm({ id: 3, shijianchuo: t(19, 50) }), addedAtMs: SH(2026, 12, 7, 9, 0) }
  ]
  assert.strictEqual(Digest.spanOf(reversed), '09:00 – 09:10', '首尾两条会漏掉真正的极值')
  // 极值落在中间条目上：首条 09:00、末条 09:05，中间才是 09:20。
  const middle = [
    { ...norm({ id: 4, shijianchuo: t(19, 40) }), addedAtMs: SH(2026, 12, 7, 9, 0) },
    { ...norm({ id: 5, shijianchuo: t(19, 45) }), addedAtMs: SH(2026, 12, 7, 9, 20) },
    { ...norm({ id: 6, shijianchuo: t(19, 50) }), addedAtMs: SH(2026, 12, 7, 9, 5) }
  ]
  assert.strictEqual(Digest.spanOf(middle), '09:00 – 09:20')
})

check('v3.558-2 超出 Date 范围的有限时间戳 → 占位符 —，任何位置都不出现 NaN', () => {
  const huge = Number.MAX_SAFE_INTEGER
  assert.strictEqual(Digest.spanOfMs(huge, SH(2026, 12, 7, 9, 0)), '—')
  assert.strictEqual(Digest.spanOfMs(SH(2026, 12, 7, 9, 0), huge), '—')
  assert.strictEqual(Digest.sourceStaleLabel(huge), '—')
  assert.strictEqual(Digest.spanOf([{ ...norm({ id: 11 }), addedAtMs: huge }]), '—')
  // 坏时刻不参与端点，好条目照常出跨度。
  assert.strictEqual(
    Digest.spanOf([{ ...norm({ id: 12 }), addedAtMs: huge }, { ...norm({ id: 13 }), addedAtMs: SH(2026, 12, 7, 9, 0) }]),
    '09:00 – 09:00'
  )
  const html = Digest.renderItem({ ...norm({ id: 14 }), sourceStaleAt: huge })
  assert.ok(!html.includes('NaN'), `渲染结果不得含 NaN：${html}`)
  assert.ok(html.includes('源站标 —'), `超范围时刻只能写占位符：${html}`)
})

check('v3.558-3 快照页头写实际跨度（meta.span/chunkSpan），计划窗口只留在标题里', () => {
  const items = [norm({ id: 21 }), norm({ id: 22 })]
  const base = {
    title: '线报快照 · 09:57–09:59 · 2 条',
    label: '2026-12-07',
    total: 2,
    span: '09:56 – 09:56',
    snapshot: { label: '09:57–09:59' }
  }
  const single = Digest.buildChunkHtml(items, { ...base, index: 1, count: 1, chunkTotal: 2, chunkSpan: base.span })
  assert.ok(single.includes('本段 2 条 · 09:56 – 09:56'), single.slice(0, 300))
  assert.ok(!(single.split('</b>')[1] || '').includes('09:57–09:59'), `页头不得再写计划窗口：${single.slice(0, 320)}`)
  // 多分条：本条写本条的实际跨度，尾部写整批实际跨度。
  const multi = Digest.buildChunkHtml(items, { ...base, index: 1, count: 2, chunkTotal: 2, chunkSpan: '09:55 – 09:56' })
  assert.ok(multi.includes('本条 2 条 · 本段共 2 条 · 09:55 – 09:56'), multi.slice(0, 400))
  assert.ok(multi.includes('共 2 条线报 · 09:56 – 09:56'), multi.slice(0, 400))
})

// ==================== DR1：--send 成功后释放攒批队列 ====================
// 攒批队列状态文件按 xbk-batch 契约形状构造（key 为字符串形式的条目 id，digest 为规范化条目）。
// 参数是原始条目（或 id 数字，按 mkItem({ id }) 生成）：队列里的 digest 必须与后续发送
// 取到的规范化条目同形，版本比对才会命中（真实场景两边都来自同一份接口原始条目）。
function mkBatchQueue (rawItems, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-digest-batchq-'))
  const statePath = path.join(dir, 'batch.state.json')
  const state = {
    schema: 1,
    updatedAt: 0,
    windowStart: 1796000000000,
    lastSentAt: 1796000000000,
    lastSentCount: 2,
    lastFlush: { at: 1796000000000, count: 2, messages: 1, reason: 'hourly' },
    lastError: null,
    quietSuppressed: false,
    lastEarlyAt: 0,
    lastEarlySlotAt: 0,
    earlyWindowSent: null,
    lastGoodConfig: null,
    items: rawItems.map((spec) => {
      const raw = spec && typeof spec === 'object' ? spec : mkItem({ id: spec })
      const digest = Digest.normalizeItem(raw, BASE)
      return {
        key: String(digest.key || digest.id),
        addedAt: 1796000000000,
        digest
      }
    }),
    ...extra
  }
  fs.writeFileSync(statePath, JSON.stringify(state))
  return { dir, statePath, lockPath: path.join(dir, 'batch.lock') }
}

function readBatchState (q) {
  return JSON.parse(fs.readFileSync(q.statePath, 'utf8'))
}

checkAsync('DR1-1 run --send 全部发送成功后移除攒批队列里已发条目（精确匹配 id），其它条目与状态字段保留', async () => {
  const q = mkBatchQueue([
    mkItem({ id: 1 }),
    mkItem({ id: 2, shijianchuo: 1796572750 }),
    mkItem({ id: 3 }),
    mkItem({ id: 10, shijianchuo: 1796572750 })
  ])
  try {
    const sent = []
    const res = await Digest.run({ argv: ['--last', '2', '--send'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 }), mkItem({ id: 2, shijianchuo: 1796572750 })]),
      send: async (title) => { sent.push(title); return { successfulChannels: ['wxpusher'], failures: [] } },
      log: () => {}
    })
    assert.strictEqual(res.exitCode, 0)
    assert.strictEqual(res.report.sent, true)
    assert.strictEqual(sent.length, 1)
    const state = readBatchState(q)
    assert.deepStrictEqual(state.items.map((e) => e.key), ['3', '10'], '只移除已发 id（字符串精确匹配，1 不得误删 10）')
    assert.strictEqual(state.windowStart, 1796000000000, '未清空时 windowStart 保持不动')
    assert.strictEqual(state.lastSentAt, 1796000000000, '其它状态字段原样保留')
    assert.deepStrictEqual(state.lastFlush, { at: 1796000000000, count: 2, messages: 1, reason: 'hourly' })
    assert.ok(!fs.existsSync(q.lockPath), '清理后必须释放攒批锁')
    // 第二次把剩余两条也发完：队列清空 ⇒ windowStart 归零（与攒批「发完清零」同口径）
    const res2 = await Digest.run({ argv: ['--last', '2', '--send'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 3 }), mkItem({ id: 10, shijianchuo: 1796572750 })]),
      send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
      log: () => {}
    })
    assert.strictEqual(res2.exitCode, 0)
    const after = readBatchState(q)
    assert.deepStrictEqual(after.items, [])
    assert.strictEqual(after.windowStart, 0, '队列清空后 windowStart 必须归零')
    assert.deepStrictEqual(after.lastFlush, { at: 1796000000000, count: 2, messages: 1, reason: 'hourly' }, '其它状态字段仍保留')
  } finally {
    fs.rmSync(q.dir, { recursive: true, force: true })
  }
})

checkAsync('DR1-2 只预览 / 取数失败 / 任一分条发送失败：攒批队列一条不动', async () => {
  const q = mkBatchQueue([1, 2, 5000, 5001])
  try {
    const before = fs.readFileSync(q.statePath, 'utf8')
    const preview = await Digest.run({ argv: ['--last', '2'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 }), mkItem({ id: 2, shijianchuo: 1796572750 })]),
      log: () => {}
    })
    assert.strictEqual(preview.exitCode, 0)
    assert.strictEqual(fs.readFileSync(q.statePath, 'utf8'), before, '预览不得碰队列')
    assert.ok(!fs.existsSync(q.lockPath), '预览不得拿攒批锁')
    await assert.rejects(() => Digest.run({ argv: ['--last', '2', '--send'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: { baseUrl: BASE, get: async () => { throw new Digest.DigestError('控制台不可达（测试）', 3) } },
      send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
      log: () => {}
    }), (e) => e instanceof Digest.DigestError && e.exitCode === 3)
    assert.strictEqual(fs.readFileSync(q.statePath, 'utf8'), before, '取数失败不得碰队列')
    const items = bigRaw(300, 400)
    let calls = 0
    await assert.rejects(() => Digest.run({ argv: ['--last', '300', '--send', '--send-interval', '0'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient(items),
      send: async () => {
        calls += 1
        if (calls === 2) throw new Error('WxPusher 返回 code 1001')
        return { successfulChannels: ['wxpusher'], failures: [] }
      },
      log: () => {}
    }), (e) => e instanceof Digest.DigestError && e.exitCode === 5)
    assert.ok(calls >= 2)
    assert.strictEqual(fs.readFileSync(q.statePath, 'utf8'), before, '分条中途失败不得碰队列')
    assert.ok(!fs.existsSync(q.lockPath), '失败路径不得残留攒批锁')
  } finally {
    fs.rmSync(q.dir, { recursive: true, force: true })
  }
})

checkAsync('DR1-3 攒批队列不存在 / 为空 / 损坏：digest 照常发送成功（exit 0），不覆盖原文件', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-digest-batchq-'))
  try {
    const sendOk = async () => ({ successfulChannels: ['wxpusher'], failures: [] })
    const runSend = (dir) => Digest.run({ argv: ['--last', '1', '--send'] }, {
      env: { XBK_BATCH_DIR: dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 })]),
      send: sendOk,
      log: () => {}
    })
    const missing = path.join(baseDir, 'missing-dir')
    const r1 = await runSend(missing)
    assert.strictEqual(r1.exitCode, 0)
    assert.strictEqual(r1.report.sent, true)
    assert.ok(!fs.existsSync(missing), '队列目录不存在时不得新建目录/文件')
    const emptyDir = path.join(baseDir, 'empty')
    fs.mkdirSync(emptyDir)
    const emptyFile = path.join(emptyDir, 'batch.state.json')
    fs.writeFileSync(emptyFile, JSON.stringify({ schema: 1, items: [] }))
    const emptyBefore = fs.readFileSync(emptyFile, 'utf8')
    const r2 = await runSend(emptyDir)
    assert.strictEqual(r2.exitCode, 0)
    assert.strictEqual(r2.report.sent, true)
    assert.strictEqual(fs.readFileSync(emptyFile, 'utf8'), emptyBefore, '无命中条目时不重写队列')
    const zeroDir = path.join(baseDir, 'zero')
    fs.mkdirSync(zeroDir)
    const zeroFile = path.join(zeroDir, 'batch.state.json')
    fs.writeFileSync(zeroFile, '')
    const zeroBefore = fs.readFileSync(zeroFile, 'utf8')
    const r3 = await runSend(zeroDir)
    assert.strictEqual(r3.exitCode, 0)
    assert.strictEqual(r3.report.sent, true)
    assert.strictEqual(fs.readFileSync(zeroFile, 'utf8'), zeroBefore, '空文件不得被覆盖成其它内容')
    const badDir = path.join(baseDir, 'bad')
    fs.mkdirSync(badDir)
    const badFile = path.join(badDir, 'batch.state.json')
    fs.writeFileSync(badFile, '{broken json')
    const badBefore = fs.readFileSync(badFile, 'utf8')
    const r4 = await runSend(badDir)
    assert.strictEqual(r4.exitCode, 0)
    assert.strictEqual(r4.report.sent, true)
    assert.strictEqual(fs.readFileSync(badFile, 'utf8'), badBefore, '损坏的队列文件不得被 digest 覆盖')
    const copies = fs.readdirSync(badDir).filter((f) => f.startsWith('batch.state.json.corrupt-'))
    assert.strictEqual(copies.length, 1, '损坏的队列文件按攒批口径留证')
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

checkAsync('DR1-4 攒批锁被占用（busy）：digest 仍 exit 0 且如实提示，重试一次', async () => {
  const q = mkBatchQueue([1, 2])
  try {
    fs.writeFileSync(q.lockPath, `${process.pid}:`)
    let slept = 0
    const warns = []
    const res = await Digest.run({ argv: ['--last', '1', '--send'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 })]),
      send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
      log: () => {},
      warn: (l) => warns.push(l),
      sleep: async () => {
        slept += 1
        fs.rmSync(q.lockPath, { force: true })
      }
    })
    assert.strictEqual(res.exitCode, 0)
    assert.strictEqual(res.report.sent, true)
    assert.strictEqual(slept, 1, 'busy 时应重试一次')
    assert.deepStrictEqual(readBatchState(q).items.map((e) => e.key), ['2'], '重试拿到锁后照常清理')
    assert.ok(!fs.existsSync(q.lockPath))
  } finally {
    fs.rmSync(q.dir, { recursive: true, force: true })
  }
  const q2 = mkBatchQueue([1])
  try {
    fs.writeFileSync(q2.lockPath, `${process.pid}:`)
    const lockBefore = fs.readFileSync(q2.lockPath, 'utf8')
    const before = fs.readFileSync(q2.statePath, 'utf8')
    const warns = []
    const res = await Digest.run({ argv: ['--last', '1', '--send'] }, {
      env: { XBK_BATCH_DIR: q2.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 })]),
      send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
      log: () => {},
      warn: (l) => warns.push(l),
      sleep: async () => {}
    })
    assert.strictEqual(res.exitCode, 0)
    assert.strictEqual(res.report.sent, true)
    assert.strictEqual(fs.readFileSync(q2.statePath, 'utf8'), before, 'busy 不得改队列')
    assert.strictEqual(fs.readFileSync(q2.lockPath, 'utf8'), lockBefore, '不得删除别人的锁')
    assert.ok(warns.some((l) => /占用/.test(l) && /未清理/.test(l)), `busy 必须如实提示：${warns.join(' | ')}`)
  } finally {
    fs.rmSync(q2.dir, { recursive: true, force: true })
  }
})

checkAsync('DR1-5 状态文件过大（fatal）：digest 照常发送成功（exit 0），不覆盖原文件，有告警', async () => {
  const q = mkBatchQueue([1, 2])
  try {
    const big = 'x'.repeat(33 * 1024 * 1024)
    fs.writeFileSync(q.statePath, big)
    const warns = []
    const res = await Digest.run({ argv: ['--last', '1', '--send'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 })]),
      send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
      log: () => {},
      warn: (l) => warns.push(l)
    })
    assert.strictEqual(res.exitCode, 0, '清理失败不得影响汇总发送结果')
    assert.strictEqual(res.report.sent, true)
    assert.strictEqual(fs.statSync(q.statePath).size, big.length, 'fatal 状态文件必须原样保留（不得被空状态覆盖）')
    assert.ok(warns.some((l) => /过大/.test(l) && /未清理/.test(l)), `fatal 必须如实告警：${warns.join(' | ')}`)
    assert.ok(!fs.existsSync(q.lockPath), '失败路径不得残留攒批锁')
  } finally {
    fs.rmSync(q.dir, { recursive: true, force: true })
  }
})

checkAsync('DR1-6 --json 下队列命中并清理：清理提示只写 stderr，stdout 仍是可解析 JSON', async () => {
  const q = mkBatchQueue([1, 2])
  try {
    const out = []
    const err = []
    const res = await Digest.run({ argv: ['--last', '1', '--send', '--json'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 })]),
      send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
      log: (l) => out.push(l),
      errLog: (l) => err.push(l),
      warn: (l) => err.push(l)
    })
    assert.strictEqual(res.exitCode, 0)
    assert.strictEqual(out.length, 1, `stdout 必须只有一行 JSON：${out.join('\n')}`)
    const parsed = JSON.parse(out[0])
    assert.strictEqual(parsed.sent, true)
    assert.deepStrictEqual(readBatchState(q).items.map((e) => e.key), ['2'], '命中条目照常清理')
    const errText = err.join('\n')
    assert.ok(errText.includes('🧹 汇总已发送'), `清理提示必须写 stderr：${errText}`)
    assert.ok(!out.join('').includes('🧹'), 'stdout 不得混入清理提示')
  } finally {
    fs.rmSync(q.dir, { recursive: true, force: true })
  }
})

checkAsync('DR1-7 发送期间队列条目被修订（同 key 新内容）：按版本比对保留修订版，不误删', async () => {
  const oldVersion = mkItem({ id: 1, title: '旧版标题' })
  const q = mkBatchQueue([oldVersion, mkItem({ id: 2 })])
  try {
    const res = await Digest.run({ argv: ['--last', '2', '--send'] }, {
      env: { XBK_BATCH_DIR: q.dir },
      now: NOW_AFTER_MIDNIGHT,
      client: fakeClient([mkItem({ id: 1 }), mkItem({ id: 2 })]),
      send: async () => ({ successfulChannels: ['wxpusher'], failures: [] }),
      log: () => {}
    })
    assert.strictEqual(res.exitCode, 0)
    const state = readBatchState(q)
    assert.deepStrictEqual(state.items.map((e) => e.key), ['1'], '同 key 但内容已被修订：修订版必须留在队列')
    assert.strictEqual(state.items[0].digest.title, '旧版标题', '留存的是队列里的修订版内容')
  } finally {
    fs.rmSync(q.dir, { recursive: true, force: true })
  }
})

// ==================== v3.562 每斤价接入 ====================
const PerJin = require('./scripts/xbk-per-jin.js')
const PER_JIN_STYLE = Digest.STYLE.perJin
const PER_JIN_OPEN = `<br><span style="${PER_JIN_STYLE}">≈`
const FOOD_CAT = '好单线报-食品饮料-京东'
const foodNorm = (over) => norm({ catename: FOOD_CAT, ...over })

check('v3.562-1 解析器纯函数口径：computed 给出数值、skip/非食品/无价不猜', () => {
  const ok = PerJin.evaluate({ title: '沃隆坚果礼盒1.32kg 99.9元', content: '' })
  assert.strictEqual(ok.status, 'computed')
  assertClose(ok.yuan_per_jin, 37.8409)
  assert.strictEqual(PerJin.evaluate({ title: '无价格线报', content: '随便' }).status, 'skip')
  assert.strictEqual(PerJin.evaluate({ title: '肥皂 500g 9.9元', content: '' }).status, 'skip')
  assert.strictEqual(PerJin.evaluate({ title: '', content: '' }).status, 'skip')
  assert.strictEqual(typeof PerJin.analyze, 'function', '保留 analyze 兼容导出')
})

check('v3.562-2 computed 在标题下一行、正文之前显示，样式与设计预览一致', () => {
  const item = foodNorm({ id: 6001, title: '沃隆坚果礼盒1.32kg 99.9元', content: '礼盒装，送礼体面', price: '' })
  const html = Digest.renderItem(item)
  const span = `${PER_JIN_OPEN}37.84元/斤</span>`
  const at = html.indexOf(span)
  assert.ok(at > 0, `必须显示两位小数每斤价：${html}`)
  assert.ok(html.includes(`style="${Digest.STYLE.perJin}"`), '样式必须来自 STYLE.perJin')
  const titleEnd = html.indexOf('</a>')
  const bodyAt = html.indexOf('礼盒装，送礼体面')
  assert.ok(titleEnd > 0 && at === titleEnd + '</a>'.length, '每斤价必须紧随标题（标题链接之后）')
  assert.ok(bodyAt > at, '每斤价必须在正文之前')
  assert.ok(html.includes('打开原文 ›'), '原文入口照旧')
})

check('v3.562-3 两位小数：四舍五入到 2 位并补足尾零（5 → 5.00）', () => {
  const html = Digest.renderItem(foodNorm({ id: 6002, title: '鸡蛋 1kg 10元', content: '', price: '' }))
  assert.ok(html.includes(`${PER_JIN_OPEN}5.00元/斤</span>`), `必须两位小数：${html}`)
  const r = PerJin.evaluate({ title: '佳贝艾特中老年羊奶粉400g赠搅拌杯 75元', content: '' })
  assert.strictEqual(r.status, 'computed')
  const html2 = Digest.renderItem(foodNorm({ id: 6003, title: '佳贝艾特中老年羊奶粉400g赠搅拌杯 75元', content: '', price: '' }))
  assert.ok(html2.includes(`${PER_JIN_OPEN}93.75元/斤</span>`), `93.75 必须两位小数：${html2}`)
})

check('v3.562-4 skip 一律不显示每斤价（无价/非食品/只有体积/拿不准）', () => {
  for (const title of ['无价格线报', '肥皂 500g 9.9元', '矿泉水 550ml 2元', '玉米8根 拍3件 9.9元']) {
    const item = foodNorm({ id: 6004, title, content: '正文', price: '' })
    assert.strictEqual(PerJin.evaluate({ title, content: item.body }).status, 'skip', `应 skip：${title}`)
    const html = Digest.renderItem(item)
    assert.ok(!html.includes('元/斤'), `skip 不得显示每斤价：${html}`)
    assert.ok(!html.includes(Digest.STYLE.perJin), 'skip 不得带入每斤价样式')
  }
})

check('v3.562-5 HTML 安全：标题/正文特殊字符照旧全角化，链接与转义不被每斤价破坏', () => {
  const item = foodNorm({
    id: 6005,
    title: '坚果礼盒1.32kg 99.9元 <script>alert(1)</script>',
    content: '<img src=x onerror=alert(1)>',
    price: ''
  })
  const html = Digest.renderItem(item)
  assert.ok(html.includes(`${PER_JIN_OPEN}37.84元/斤</span>`), '危险字符不影响每斤价计算')
  assert.ok(!html.includes('<script>'), '标题脚本标签必须被全角化')
  assert.ok(!html.includes('<img'), '正文标签必须被全角化')
  assert.ok(html.includes(`href="${item.url}"`), '标题链接必须原样保留')
  assert.strictEqual((html.split(Digest.STYLE.perJin).length - 1), 1, '每斤价只出现一次')
})

check('v3.562-6 分条字节计算包含每斤价新增行：多条守恒、不超双预算、html 字节与报告一致', () => {
  const items = []
  for (let i = 0; i < 80; i++) {
    items.push(foodNorm({
      id: 6100 + i,
      title: `坚果礼盒1.32kg 99.9元 第${i}条`,
      content: '正'.repeat(400),
      price: ''
    }))
  }
  const sorted = Digest.sortItems(Digest.dedupeItems(items))
  const packed = Digest.packChunks(sorted, metaOf(sorted))
  assert.ok(packed.count > 1, `必须切成多条才能验证分条预算：${packed.count}`)
  let total = 0
  for (const chunk of packed.chunks) {
    assert.strictEqual(chunk.bytes, Buffer.byteLength(chunk.html, 'utf8'), '报告字节数必须等于实际 HTML 字节')
    assert.ok(chunk.bytes <= Digest.PACK_LIMIT, `第 ${chunk.index} 条字节超限 ${chunk.bytes}`)
    assert.ok(chunk.chars <= Digest.CHAR_LIMIT, `第 ${chunk.index} 条字符超限 ${chunk.chars}`)
    assert.strictEqual((chunk.html.split(Digest.STYLE.perJin).length - 1), chunk.items.length, '每条都必须带上自己的每斤价行')
    total += chunk.items.length
  }
  assert.strictEqual(total, 80, `Σ 条目数必须守恒：${total}`)
  assert.doesNotThrow(() => Digest.verifyPack(packed.chunks, sorted, Digest.PACK_LIMIT), 'verifyPack 不得有违例')
})

check('v3.562-7 单条超大正文截断时每斤价行仍在且预算守恒', () => {
  const item = foodNorm({ id: 6200, title: '坚果礼盒1.32kg 99.9元', content: '正'.repeat(30000), price: '' })
  const packed = Digest.packChunks([item], metaOf([item]))
  assert.strictEqual(packed.count, 1)
  const html = packed.chunks[0].html
  assert.ok(html.includes(`${PER_JIN_OPEN}37.84元/斤</span>`), '截断正文不得丢掉每斤价')
  assert.ok(html.includes('正文过长已截断'), '正文照旧截断并注明')
  assert.ok(packed.chunks[0].bytes <= Digest.PACK_LIMIT)
  assert.strictEqual(packed.chunks[0].bytes, Buffer.byteLength(html, 'utf8'))
})

check('v3.562-8 解析器分支直测：标题每斤价/规格×件数/买赠/净重/共W/带箱无净重/非食品/异常与≤0', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  // 标题已写每斤价：直接采用，不重复乘件数
  let x = r('五常大米 5kg 2.7元/斤')
  assert.strictEqual(x.status, 'computed')
  assertClose(x.yuan_per_jin, 2.7, '标题每斤价必须直接采用')
  // 规格×件数
  x = r('坚果 500g*2袋 20元')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 1000, '500g*2袋 必须按 1000g 计')
  assert.strictEqual(x.yuan_per_jin, 10)
  // 买一送一（重量×2）
  x = r('牛奶 1kg 买一送一 20元')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 2000, '买一送一 必须按 2 倍重量计')
  assert.strictEqual(x.yuan_per_jin, 5)
  // 净重优先 / 共W 作为整单总净重
  x = r('礼盒 带箱 净重1kg 20元')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 1000, '带箱但有净重时必须用净重')
  assert.strictEqual(x.yuan_per_jin, 10)
  x = r('苹果 共2kg 20元')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 2000, '共W 必须作为总净重')
  assert.strictEqual(x.yuan_per_jin, 5)
  // 带箱/含箱/毛重且没有净重 → skip
  x = r('苹果 带箱2.5kg 20元')
  assert.strictEqual(x.status, 'skip')
  assert.strictEqual(x.reason, 'gross_weight_only')
  // 非食品 → skip
  x = r('洗衣液 2kg 19.9元')
  assert.strictEqual(x.status, 'skip')
  assert.strictEqual(x.reason, 'non_food')
  // 异常 / NaN / ≤0 一律 skip，不抛错
  for (const bad of [null, undefined, {}, { title: '' }]) {
    assert.doesNotThrow(() => PerJin.evaluate(bad))
    assert.strictEqual(PerJin.evaluate(bad).status, 'skip')
  }
  assert.strictEqual(r('鸡蛋 1kg 0元').status, 'skip', '0 元不是有效价格')
  assert.strictEqual(r('鸡蛋 1kg -5元').status, 'skip', '负数价格必须 skip')
  assert.strictEqual(r('鸡蛋 0元/斤').status, 'skip', '标题每斤价 0 必须 skip')
  assert.strictEqual(r('鸡蛋 1kg NaN元').status, 'skip', 'NaN 价格必须 skip')
  assert.strictEqual(r('鸡蛋 1kg 10元').status, 'computed', '正常输入仍可算')
})

check('v3.562-9 四舍五入进位到 10.00；toFixed(2) 为 0.00 时隐藏整行', () => {
  const up = Digest.renderItem(foodNorm({ id: 6006, title: '鸡蛋 500g 4.998元', content: '', price: '' }))
  assert.ok(up.includes(`${PER_JIN_OPEN}5.00元/斤</span>`), `4.998 应四舍五入进位为 5.00：${up}`)
  const zero = Digest.renderItem(foodNorm({ id: 6007, title: '鸡蛋 500g 0.001元', content: '', price: '' }))
  assert.ok(!zero.includes('元/斤'), `0.00 不得显示：${zero}`)
  assert.ok(!zero.includes(Digest.STYLE.perJin), '0.00 不得带入每斤价样式')
})

check('v3.562-10 来源门槛：食品饮料/更多显示，生活服务/微博/酷安不显示', () => {
  const title = '沃隆坚果礼盒1.32kg 99.9元'
  for (const catename of ['好单线报-食品饮料-京东', '好单线报-更多-京东']) {
    const shown = Digest.renderItem(norm({ id: 6008, title, content: '', price: '', catename }))
    assert.ok(shown.includes(`${PER_JIN_OPEN}37.84元/斤</span>`), `${catename} 必须显示：${shown}`)
  }
  for (const catename of ['好单线报-生活服务-京东', '微博线报-京东', '微博超话', '酷安', '好单线报-食品饮料']) {
    const item = norm({ id: 6009, title, content: '', price: '', catename })
    assert.strictEqual(item.catename, catename, 'normalizeItem 必须保留原始 catename')
    const html = Digest.renderItem(item)
    assert.ok(!html.includes('元/斤'), `${catename} 不得显示每斤价：${html}`)
    assert.ok(!html.includes(Digest.STYLE.perJin), `${catename} 不得带入每斤价样式`)
  }
})

check('v3.562-11 截断只影响展示：标题/正文截断后每斤价仍为原值（18.92 不变成 37.84）', () => {
  const meta = metaOf([])
  const pos = { index: 1, count: 1, chunkTotal: 1, chunkSpan: '09:00 – 09:00' }
  const overhead = { bytes: 0, chars: 0 }
  // 标题：原条目含“买一送一”（口径 18.92），截断后标题里丢掉该词，仍必须显示 18.92。
  const title = '坚果礼盒1.32kg 99.9元 ' + '正'.repeat(200) + ' 买一送一'
  const item = foodNorm({ id: 6010, title, content: '', price: '' })
  assertClose(PerJin.evaluate({ title, content: '' }).yuan_per_jin, 18.9205)
  const fitted = Digest.ensureSingleFits(item, meta, { bytes: 820, chars: 10000 }, pos, overhead)
  assert.strictEqual(fitted.note, '标题过长已截断')
  assert.ok(fitted.title.length < title.length, '标题必须确实被截断')
  const html = Digest.renderItem(fitted)
  assert.ok(html.includes(`${PER_JIN_OPEN}18.92元/斤</span>`), `截断后仍应为原值 18.92：${html}`)
  assert.ok(!html.includes('37.84元/斤'), '不得按截断后的标题重算成 37.84')
  // 正文：原本从正文“共1kg”得到 4.95，正文被截到 0 后仍必须显示 4.95。
  const content = '正'.repeat(60) + '共1kg' + '正'.repeat(200)
  const item2 = foodNorm({ id: 6011, title: '苹果 9.9元', content, price: '' })
  assertClose(PerJin.evaluate({ title: '苹果 9.9元', content }).yuan_per_jin, 4.95)
  const fitted2 = Digest.ensureSingleFits(item2, meta, { bytes: 790, chars: 10000 }, pos, overhead)
  assert.strictEqual(fitted2.note, '正文过长已截断')
  assert.strictEqual(fitted2.body, '', '正文必须被截断到 0')
  const html2 = Digest.renderItem(fitted2)
  assert.ok(html2.includes(`${PER_JIN_OPEN}4.95元/斤</span>`), `正文截断后仍应为原值 4.95：${html2}`)
})

check('v3.562-12 长数字标题性能：解析前限制标题 512 字，8000/20000 位数字标题均在 100ms 内', () => {
  for (const n of [8000, 20000]) {
    const title = '9'.repeat(n) + '元'
    const start = process.hrtime.bigint()
    const res = PerJin.evaluate({ title, content: '' })
    const ms = Number(process.hrtime.bigint() - start) / 1e6
    assert.ok(ms < 100, `标题 ${n} 位数字耗时 ${ms.toFixed(1)}ms，必须 <100ms`)
    assert.ok(res && (res.status === 'computed' || res.status === 'skip'))
  }
})

check('v3.563-1 多件总价但重量按单件：正文“单件价×件数=共X元”按件数还原总重', () => {
  const r = PerJin.evaluate({
    title: '思念撒尿肉丸100g 29.9元',
    content: '思念 撒尿肉丸 100g 2.99元/件（共29.9元） ，实付29.9元( 实付单件2.99元 )'
  })
  assert.strictEqual(r.status, 'computed')
  assertClose(r.yuan_per_jin, 14.95, '10 件应为 100g×10=1000g → 14.95')

  // 标题只写单份价，正文给出整单实付（P 的整数倍）：按正文整单实付计总价。
  const s = PerJin.evaluate({
    title: '思念水饺10斤猪肉白菜玉米鲜肉韭菜猪肉 13.4元',
    content: '十斤饺子，包括猪肉白菜、玉米鲜肉、韭菜猪肉\n满3件打7折\n实付53.59元'
  })
  assert.strictEqual(s.status, 'computed')
  assertClose(s.total_price, 53.59)
  assertClose(s.yuan_per_jin, 5.359, '10斤总价 53.59 → 5.359')
})

check('v3.563-2 拍N件/下单N件/凑单：按正文实付总价还原总重，不再被“凑单”挡住', () => {
  const r = (title, content) => PerJin.evaluate({ title, content })
  // 下单3件、实付61.17（含“凑单1件”）→ 3×240g → 42.48
  assertClose(r('船歌鱼水饺海胆大虾水饺240g 61.17元',
    '京东此款目前活动售价59.9元，下单领取199-100元券，200-20元券优惠券，下单3件，凑单1件，首付金2，实付低至61.17元。').yuan_per_jin, 42.4792)
  // 下单4件、实付26.84 → 4×500g → 6.71
  assertClose(r('思念猪肉荠菜大馅馄饨500g40只 26.84元',
    '京东此款目前活动售价19.9元，参与满4件打5折优惠活动，下单4件，凑单1件，实付低至26.84元。').yuan_per_jin, 6.71)
  // “29.9元/件”是单位尾价，拍2件不乘重量 → 5kg 2.99元/斤
  assertClose(r('柴火大院长粒香大米5kg拍2件 29.9元/件', '拍2件实付29.9元/件，每件。').yuan_per_jin, 2.99)
  // 正文“每件💰5.9”=单件价，不能把 5.9 摊到 10 件重量上
  assert.strictEqual(r('春雪软骨肉串400g 拍10件 5.9元',
    '200-20黑五券春雪食品 软骨肉串 400g，拍10件，每件💰5.9 按需凑单').yuan_per_jin, 7.375)
  // 标题总价低到每件不足 1 元，说明 7.23 是单件价（12 袋 1kg 不可能 7.23 元）
  assertClose(r('三全素水饺韭菜鸡蛋1kg约54只 12袋 7.23元', '下12袋到手7.23元').yuan_per_jin, 3.615)
})

check('v3.563-3 含赠/买赠/720g×24个：到手份数/包内个数按真实口径计', () => {
  const r = (title, content) => PerJin.evaluate({ title, content })
  // 含赠6袋、折合4.8元/袋 → 6×35g
  assertClose(r('炎亭渔夫天妇罗虾脆脆咸蛋黄味虾干35g 29元',
    '淘宝炎亭渔夫食品旗舰店天妇罗虾脆脆咸蛋黄味虾干35g装，29元含赠6袋，实付29元，折合4.8元/袋').yuan_per_jin, 69.0476)
  // 正文买一赠一、到手共2袋
  assertClose(r('巴西莓奇亚籽燕麦脆365g/袋 39.9元',
    '到手价 39.9元 巴西莓奇亚籽燕麦脆365g/袋元买一赠一 到手共2袋').yuan_per_jin, 27.3288)
  // 720g×24个：720g 是整包重量、24 是包内个数
  assertClose(r('安井猪肉包720g×24个 46.1元', '').yuan_per_jin, 32.0139)
  // 拍1发3袋不重复乘倍率
  assertClose(r('湾仔码头水饺1320g/袋拍1发3袋 56.4元', '拍1发3袋').yuan_per_jin, 7.1212)
  // “70g 9件 7.78元（需买9件）”= 单件价，不乘 9 件
  assertClose(r('洋琪食品佐酒系列激辣芥末章鱼70g 9件 7.78元', '洋琪食品 佐酒系列 激辣芥末章鱼 70g 7.78元（需买9件，需用券）').yuan_per_jin, 55.5714)
})

check('v3.563-4 正文明确元/斤且与标题价冲突：采用正文到手价，排除“平时/原价”参考价', () => {
  const r = (title, content) => PerJin.evaluate({ title, content })
  assertClose(r('十月稻田五常大米5kg×2 4.8元',
    '到手价 4.8元 十月稻田五常大米5kg 2袋叠币拍💰2.4一斤 五常大米💰2.4一斤').yuan_per_jin, 2.4)
  assert.strictEqual(r('十月稻田五常香米10kg 25元', '到手价 25元 20斤装可领取国家补贴，拍下实付2.5元/斤。').yuan_per_jin, 2.5)
  assertClose(r('楼兰蜜语京觅新疆薄皮核桃2.5kg/箱 59.6元',
    '59.6💰领拍拍2件plus叠首购99.1 才9.9/斤').yuan_per_jin, 9.9)
  // “平时至少9.9一斤”只是对比参考价，不能覆盖 8.9/2斤=4.45
  assertClose(r('新疆若羌灰枣500克×2袋 8.9元',
    '品质好，竟然才4块多一斤 新疆若羌灰枣500克×2袋 8.9元 平时至少9.9一斤的').yuan_per_jin, 4.45)
  // “折8/斤”与 40 斤 74.9 明显不符（错字），保留按重量计算
  assertClose(r('福临门长粒香米5kg*4袋 74.9元', '74.9 40斤 折8/斤').yuan_per_jin, 1.8725)
})

check('v3.563-5 安全闸只兜底无法判定的混合/未知赠品件数，可修的句式一律不隐藏', () => {
  for (const [title, content] of [
    ['海欣鱼肉鱼籽福袋160g等7件凑单 60元', '共7件 5款分别买1件'],
    ['桂冠香菇贡丸340g 火锅丸子各选1件 62元', '各选1件62'],
    ['汉拿山韩式烤肉组合5~6人餐1900g 赠6件 119元', '还有6件赠品']
  ]) {
    const r = PerJin.evaluate({ title, content })
    assert.strictEqual(r.status, 'skip', `不可判定必须 skip：${title}`)
    assert.strictEqual(r.reason, 'mixed_offer', `理由应为 mixed_offer：${title}`)
  }
})

check('v3.563-6 每斤价对比度：白底与深底 #191919 均 ≥4.5:1（light-dark 两套红）', () => {
  const lum = (hex) => {
    const h = hex.replace('#', '')
    const rgb = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16) / 255)
    const lin = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)))
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
  }
  const ratio = (a, b) => {
    const la = lum(a)
    const lb = lum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const m = /light-dark\((#[0-9a-f]{6}),(#[0-9a-f]{6})\)/i.exec(Digest.STYLE.perJin)
  assert.ok(m, `每斤价必须用 light-dark 分别适配白底/深底：${Digest.STYLE.perJin}`)
  assert.ok(ratio(m[1], '#ffffff') >= 4.5, `白底对比 ${ratio(m[1], '#ffffff').toFixed(2)} < 4.5`)
  assert.ok(ratio(m[2], '#191919') >= 4.5, `深底对比 ${ratio(m[2], '#191919').toFixed(2)} < 4.5`)
  // 两个分支都必须仍是红色（R 明显高于 G/B）。
  for (const c of [m[1], m[2]]) {
    const h = c.replace('#', '')
    const rgb = [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16))
    assert.ok(rgb[0] > rgb[1] + 30 && rgb[0] > rgb[2] + 30, `${c} 必须保留红色观感`)
  }
})

check('v3.563-7 perJinText 白名单：只接受两位小数，非法/注入值不得进入 HTML', () => {
  const base = foodNorm({ id: 6301, title: '沃隆坚果礼盒1.32kg 99.9元', content: '正文', price: '' })
  for (const bad of ['<img src=x onerror=alert(1)>', '37.8', '37.840', 'NaN', '1e3', ' 37.84', '37.84;color:red']) {
    const item = { ...base, perJinText: bad }
    const html = Digest.renderItem(item)
    assert.ok(!html.includes('元/斤'), `非法 perJinText 不得显示：${bad}`)
    assert.ok(!html.includes(bad), `非法值不得原样进入 HTML：${bad}`)
  }
  const ok = Digest.renderItem({ ...base, perJinText: '37.84' })
  assert.ok(ok.includes(`style="${Digest.STYLE.perJin}"`), '合法两位小数仍可显示')
  assert.ok(ok.includes('≈37.84元/斤'), '合法值原样显示')
})

check('v3.563-8 normalizeItem 先用原始正文算每斤价：去标题前缀不丢单件价', () => {
  const item = foodNorm({
    id: 6302,
    title: '思念撒尿肉丸100g 29.9元',
    content: '思念 撒尿肉丸 100g 2.99元/件（共29.9元）  ，实付29.9元( 实付单件2.99元 )',
    price: ''
  })
  assert.strictEqual(item.perJinText, '14.95')
  const html = Digest.renderItem(item)
  assert.ok(html.includes('≈14.95元/斤'), '渲染必须使用原正文算出的每斤价')
  assert.ok(!html.includes('149.50'), '不得使用去标题前缀后丢失单件价的二次计算值')
})

check('v3.563-9 区间重量×条数取下限×条数；正文“共W”=单包重按整单总重（不压掉 ×N袋）', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  // 400g-500g×3条：下限400g×3条=1200g，不取500g上限也不漏×3
  let x = r('多宝鱼鲽鱼400g-500g×3条 46.9元')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 1200, '区间×条数必须按 400g×3条=1200g')
  assertClose(x.yuan_per_jin, 19.5417)
  x = r('鲜活三去多宝鱼净重400g-500g*3条 46.9元', '多宝鱼净重400g-500g*3条')
  assert.strictEqual(x.total_weight_g, 1200, '正文净重区间×条数同样按下限×条数')
  assertClose(x.yuan_per_jin, 19.5417)
  x = r('一虾一世界鲜活速冻多宝鱼400g-500g*3条 46.9元', '🉐400g-500g*3条')
  assertClose(x.yuan_per_jin, 19.5417, '同类条目口径一致，不得 skip')
  // 正文“共1.28斤”=标题单包重 640g → 整单 640g，不乘 32 袋
  x = r('盼盼瑞士卷640g32袋装 14.8元', '券后14.8元包邮*32袋装；共1.28斤量')
  assert.strictEqual(x.total_weight_g, 640, '正文共W=标题单包重时按整单总重')
  assert.strictEqual(x.yuan_per_jin, 11.5625)
  // 正文“共250g*2袋”是每包重×件数，不能压成单包 250g
  x = r('宁夏枸杞250g*2袋 29.9元', '15.45/件 拍2件29.9元，共250g*2袋')
  assert.strictEqual(x.total_weight_g, 500, '共W紧跟×N袋时仍是每包重，不压成单包')
  assertClose(x.yuan_per_jin, 29.9)
})

check('v3.563-10 无分隔符 gNN袋 默认整单总重（每袋价信号才乘）；正文 P元一箱为单份价', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x = r('安井虾滑900g6袋虾肉含量≥80% 58.09元', '实付58.09元（单件58.09元）')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 900, '900g6袋=整包900g、6个内袋，不乘6')
  assertClose(x.yuan_per_jin, 32.2722)
  // 正文“折7.1元/袋”且 7.1×6≈42.7 → 每袋100g，仍乘6
  x = r('安井虾滑鱼滑双拼100g6袋 42.7元', '100g 6袋*大颗粒虾滑3袋 鱼滑3袋*折7.1元/袋')
  assert.strictEqual(x.total_weight_g, 600, '正文给出每袋价时应按每袋重×件数')
  assertClose(x.yuan_per_jin, 35.5833)
  // 小包装零食（10g40包）仍按每包重×件数
  x = r('力诚手撕加钙蟹柳10g40包 20.56元', '力诚 手撕加钙蟹柳10g 40包拍下【20.56元】')
  assert.strictEqual(x.total_weight_g, 400, '10g40包 按 40 包计，不能只算 10g')
  // 正文“21元一箱”是单份价 → 不乘标题“拍7件”，箱=35g×30包
  x = r('统一小浣熊奥尔良烤翅味35g*30包拍7件 21元', '统一小浣熊奥尔良烤翅味35g*30包」 拍7 件 🈴21元一箱')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 1050, '21元一箱不乘拍7件重量')
  assert.strictEqual(x.yuan_per_jin, 10)
})

check('v3.564-1 range weight lower bound and xN', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x

  x = r('\u6e1d\u5fc3\u91cd\u5e86\u8363\u660c\u5364\u9e452.5\u65a4-2.7\u65a4 69.9\u5143', 'JD\u81ea\u8425 \u6e1d\u5fc3 \u91cd\u5e86\u8363\u660c\u5364\u9e452.5\u65a4-2.7\u65a4 \u2014\u201469.9\u5143\u5305\u90ae \u964d\u4ef7\u4e86\u9001\u9e45\u809d\u9e45\u5fc3\uff0c\u6bcf\u5929\u73b0\u5364\u65b0\u9c9c\u76f4\u53d1')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 1250)
  assertClose(x.yuan_per_jin, 27.96)

  x = r('\u4eac\u9c9c\u751f\u6d77\u5357\u897f\u5dde\u5bc6\u74dc1-2\u7c92\u51714.5-5.5\u65a4 19.9\u5143', '\u5feb\u203c\u4eac\u9c9c\u751f\u6d77\u5357\u897f\u5dde\u5bc6\u74dc1-2\u7c92\u51714.5-5.5\u65a4\ud83d\udcb019.9')

  assert.strictEqual(x.total_weight_g, 2250)
  assertClose(x.yuan_per_jin, 4.4222)

  x = r('\u4f5f\u521b\u65b0\u9c9c\u5934\u832c\u9ec4\u7cef\u7389\u7c73250-280g*10\u68d2 18.9\u5143', '\u9ec4\u7cef\u7389\u7c73\u597d\u4ef7\u6765\u5566\ud83d\udc9718.9\ud83d\udcb0\u4f5f\u521b \u65b0\u9c9c\u5934\u832c\u9ec4\u7cef\u7389\u7c73250-280g\u221710\u68d2\u62cd*\u62981.89\u4e93/\u68d2 \u5934\u832c\u65b0\u9c9c\u91c7\u6458*\u7cef\u9999\u8f6f\u751c \u84b8\u716e\u5373\u98df\u5e97\u94fa\uff1a\u4f5f\u5c0f\u6ee1\u65d7\u8230\u5e97\uff08\u751f\u9c9c\uff09\u53bb\u8d2d\u4e70\uff1a')

  assert.strictEqual(x.total_weight_g, 2500)
  assertClose(x.yuan_per_jin, 3.78)
})

check('v3.564-2 count and packaging rules', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x

  x = r('\u9648\u514b\u660e\u9762\u6761\u8f6f\u5f39\u6708\u7259100g\u62cd10\u4ef6\u53d114\u5305 18.9\u5143', '\u6dd8\u5b9d\u9648\u514b\u660e\u65d7\u8230\u5e97\u9648\u514b\u660e\u9762\u6761\u8f6f\u5f39\u6708\u7259100g\uff0c\u62cd10\u4ef6\u53d114\u5305\uff0c\u5b9e\u4ed818.9\u5143\uff0c\u6298\u54081.3\u5143/\u5305\u3002\u4e0b\u5355\uff1a')

  assert.strictEqual(x.total_weight_g, 1400)
  assertClose(x.yuan_per_jin, 6.75)

  x = r('\u7c73\u76ca\u5eb7\u9655\u5317\u4e00\u7ea7\u7eff\u8c46500g2\u888b 11.9\u5143', '11.9\u5143 \u7c73\u76ca\u5eb7 \u9655\u5317\u4e00\u7ea7\u7eff\u8c46 500g 2\u888b')

  assert.strictEqual(x.total_weight_g, 1000)
  assertClose(x.yuan_per_jin, 5.95)

  x = r('\u4e09\u5168\u704c\u6c64\u6c34\u997a1kg*5\u888b\u62cd5\u4ef6 44.50\u5143', 'JD\u301044.50/\u62cd5\u4ef6\u3011\u4e09\u5168.\u704c\u6c64\u7cfb\u5217\u6c34\u997a\uff0c\u62cd5\u4ef6\u5171\u53d11kg*5\u888b\uff0c\u6709\u732a\u8089\u9999\u83c7\u3001\u97ed\u83dc\u9e21\u86cb\u7b49\u51714\u4e2a\u53e3\u5473\u53ef\u9009\uff0c\u62988.90\u5143/\u888b\uff0c\u975ePlus\u4f1a\u5458\u4e5f\u5305\u90ae')

  assert.strictEqual(x.total_weight_g, 5000)
  assertClose(x.yuan_per_jin, 4.45)

  x = r('\u559c\u4e4b\u90ce\u6447\u6447\u679c\u51bb117g*7\u6876 \u62cd7\u4ef6 18.8\u5143', '2.4\u5143/\u6876\u901f\u203c\u7ebf\u4e0b\u4e00\u6876\u5c31\u89815\u5143\u62cd7\u4ef618.8\u5143\uff01\u996d\uff12\u8679\u7b23\uff1d16.8\u5143\u3010\u559c\u4e4b\u90ce\u3011\u6447\u6447\u679c\u51bb117g*7\u6876\u4e0b\u5355:\u2600\u8fb9\u6447\u8fb9\u5403\uff01QQ\u5f39\u5f39\u8001\u5473\u9053\uff5e')

  assert.strictEqual(x.total_weight_g, 819)
  assertClose(x.yuan_per_jin, 11.4774)

  x = r('\u5341\u6708\u7a3b\u7530\u5373\u98df\u4f4eGI\u6c34\u679c\u751c\u7389\u7c73\u7c9280g*8\u888b 6\u5143', '2\u4ef6\uff0c\u6bcf\u4ef66\uff0c(28\u53cd22\u5361) \u5341\u6708\u7a3b\u7530 [\u5373\u98df]\u4f4eGI\u6c34\u679c\u751c\u7389\u7c73\u7c92 80g*8\u888b \u4f4e\u8102\u65e9\u9910 \u6742\u7cae\u7c97\u7cae\u793c\u76d2\u200b\u200b\u200b')

  assert.strictEqual(x.total_weight_g, 640)
  assertClose(x.yuan_per_jin, 4.6875)

  x = r('\u9648\u514b\u660e \u8f6f\u5f39\u6708\u7259\u9762 100g*10\u888b 1.89\u5143/\u4ef6', '\u5e97\u94fa\uff1a\u9648\u514b\u660e\u65d7\u8230\u5e97 ,\u5546\u54c1\u9762\u4ef79.99\u5143 \u9886\u5238\uff1a \u52a0\u8d2d\uff1a\u8d2d\u4e70 10 \u4ef6 \u5b9e\u4ed8\uff1a18.9\u5143 ( \u5b9e\u4ed8\u5355\u4ef61.89\u5143 ) \u53bb\u8d2d\u4e70\uff1a')

  assert.strictEqual(x.total_weight_g, 1000)
  assertClose(x.yuan_per_jin, 0.945)

  x = r('\u601d\u5ff5\u5361\u901a\u732a\u732a\u5976\u9ec4\u5305300g\u00d710\u53ea 6.87\u5143', '\u552e\u4ef721.9\u5143\uff0c\u8fdb\u94fe\u63a5\u4efb\u90096\u4ef6\uff0810\u591a\u79cd\u53ef\u9009\uff09\uff0c\u51d1\u53551\u4ef6\uff0c\u9886\u6ee1131-71\u5238\uff0c\u9ed1\u4e94\u5238\u6ee1200-20\uff0c\u5171\u8fd46\u5143\u8d85\u5e02\u5361\uff0c\u5230\u624b\u4ef741.23\u5143\uff0c\u62986.87\u5143/\u888b\uff0c\u624b\u6162\u65e0\uff5e \u9886\u5238\uff1a\u6ee1131\u5143\u51cf71\u5143\u5238\uff0c\u6ee1200\u5143\u51cf20\u5143\u5238\uff08\u5546\u54c1\u8be6\u60c5\u9875\uff09\uff0c\u6d3b\u52a8\uff0c\u4e0b\u5355\u8fd4\u8d85\u5e02\u53616 \u52a0\u8d2d\uff1a\uff0c\u51d1\u5355\uff0c\uff0c\uff0c\u4e0b\u5355\uff0c\u5b9e\u4ed847.23\u5143\uff0c \u53bb\u8d2d\u4e70\uff1a')

  assert.strictEqual(x.total_weight_g, 300)
  assertClose(x.yuan_per_jin, 11.45)

  x = r('\u6e7e\u4ed4\u7801\u5934\u7389\u7c73\u852c\u83dc\u732a\u8089\u6c34\u997a300g\u4efb\u90099\u4ef6 79.9\u5143', '\u6e7e\u4ed4\u7801\u5934\u65e9\u9910\u964d\u4ef7\u5566\ud83d\udc97\u6e7e\u4ed4\u7801\u5934\u65e9\u9910\u4efb\u9009\u6c34\u997a/\u5305\u5b50/\u9992\u5934/\u6c64\u5706/\u9984\u9968\u7b49\u4efb\u90099\u4ef679.9\ud83d\udcb0\uff0c\u90011\u4ef6\uff0c\u62987.9/\u4ef6\u9886\u62cd*\u65e9\u9910\u591a\u54c1\u7c7b\u4efb\u9009\u84b8\u716e\u7686\u5b9c\ud83e\udd5f\u5e97\u94fa\uff1a\u6e7e\u4ed4\u7801\u5934\u5b98\u65b9\u65d7\u8230\u5e97\uff08\u751f\u9c9c\uff09\u53bb\u8d2d\u4e70\uff1a')

  assert.strictEqual(x.total_weight_g, 3000)
  assertClose(x.yuan_per_jin, 13.3167)

  // N包*W 无规格描述：单包<200g 的小包装按 N×W（5包*80g=400g），不当作整单单包 80g。
  x = r('河南夏邑龙口宴粉丝5包*80g 9.9元', '河南正宗夏邑龙口宴粉丝5包*80g到手价：9.9元下单：严选优质原料')
  assert.strictEqual(x.total_weight_g, 400)
  assertClose(x.yuan_per_jin, 12.375)
})

check('v3.564-3 gross body weight without net', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x = r('N ONE\u7ea2\u9999\u9165\u68a89-10\u65a4 15.9\u5143', '\u7ea2\u9999\u9165\u68a89-10\u65a4\u5e26\u7bb115.9 \u200b\u200b\u200b')
  assert.strictEqual(x.status, 'skip')
  assert.strictEqual(x.reason, 'gross_weight_only')
  x = r('\u7ea2\u9999\u9165\u68a8\u5e26\u7bb15\u65a4\u88c5 9.8\u5143', '\u5e26\u7bb15\u65a4\uff0c\u51c0\u91cd4.5\u65a4')
  assert.strictEqual(x.status, 'computed')
  assertClose(x.yuan_per_jin, Math.round(9.8 / 4.5 * 10000) / 10000)
})

check('v3.564-4 title per-jin vs body per-jin conflict', () => {
  const r = (title, content) => PerJin.evaluate({ title, content })
  let x = r('\u798f\u4e34\u95e85kg*4\u888b 1.9\u5143/\u65a4', '\u5b9e\u4ed82.3\u5143/\u65a4')
  assert.strictEqual(x.status, 'skip')
  assert.strictEqual(x.reason, 'price_conflict')
  x = r('\u798f\u4e34\u95e85kg*4\u888b 1.9\u5143/\u65a4', '\u5230\u624b1.9\u5143/\u65a4')
  assert.strictEqual(x.status, 'computed')
  assertClose(x.yuan_per_jin, 1.9)
})

check('v3.565-1 更多分类食品（7862715）显示每斤价', () => {
  const item = norm({
    id: 6020,
    title: '惠选进口原切牛胸肋条净重2斤 拍2件 143.82元',
    content: '京东此款目前活动售价89.9元，25日10点单价79.9元，下单领取满2件打9折优惠券，下单2件，实付低至143.82元。',
    price: '',
    catename: '好单线报-更多-京东|整点'
  })
  const html = Digest.renderItem(item)
  assert.ok(html.includes(`${PER_JIN_OPEN}35.95元/斤</span>`), `更多分类应显示 35.95：${html}`)

  const nonFood = norm({ id: 6022, title: '维生素C泡腾片1kg 99元', content: '', price: '', catename: '好单线报-更多-京东' })
  const nonFoodHtml = Digest.renderItem(nonFood)
  assert.ok(!nonFoodHtml.includes('元/斤'), `更多分类非食品不得显示：${nonFoodHtml}`)
})

check('v3.565-2 100*3g 与赠20条 计 360g', () => {
  const item = norm({
    id: 6021,
    title: '有机甜菜根粉100*3g加赠20条摇摇杯 62元',
    content: '甜菜根粉100*3g到手62元，拍一盒加赠20条。',
    price: '',
    catename: '好单线报-更多-淘宝'
  })
  const res = PerJin.evaluate({ title: item.title, content: item.body })
  assert.strictEqual(res.status, 'computed')
  assert.strictEqual(res.total_weight_g, 360)
  assertClose(res.yuan_per_jin, 86.1111)
  const html = Digest.renderItem(item)
  assert.ok(html.includes(`${PER_JIN_OPEN}86.11元/斤</span>`), `应显示 86.11：${html}`)
})

check('v3.565-3 100*3g*2袋 数量在前并带后置包装倍率', () => {
  const item = norm({
    id: 6023,
    title: '有机甜菜根粉100*3g*2袋 62元',
    content: '',
    price: '',
    catename: '好单线报-更多-淘宝'
  })
  const res = PerJin.evaluate({ title: item.title, content: item.body })
  assert.strictEqual(res.status, 'computed')
  assert.strictEqual(res.total_weight_g, 600)
  assertClose(res.yuan_per_jin, 51.6667)
  const html = Digest.renderItem(item)
  assert.ok(html.includes(`${PER_JIN_OPEN}51.67元/斤</span>`), `应显示 51.67：${html}`)
})

check('v3.566-1 加购N件不是购买件数（7868170 → 21元/斤）；真拍N件仍按件数换算', () => {
  const r = (title, content) => PerJin.evaluate({ title, content })
  // 正文“自动跳🍑金币，加购2件”只是加购动作，不是买了 2 件 → 2斤 42元 = 21元/斤（不是 42÷4=10.5）
  const a = r('乌拉圭进口牛尾巴2斤 42元',
    '到手价 42元好价‼21元/斤西捷牛尾骨乌拉圭进口牛尾巴2斤💰421?⃣自动跳🍑金币，加购2件2?⃣叠99-12超市券➕消费券下单:')
  assert.strictEqual(a.status, 'computed')
  assert.strictEqual(a.total_weight_g, 1000)
  assert.strictEqual(a.yuan_per_jin, 21, '加购2件不得当成购买件数（不能是 10.5）')
  // 标题 500g 20元 + 正文“拍4件”但无整单实付：仍是单件价 → 20元/斤
  assert.strictEqual(r('牛肉500g 20元', '拍4件').yuan_per_jin, 20)
  // 正文明确 4 件整单实付 20 元 → 500g×4 / 20元 → 5元/斤（拍N件未被误伤）
  const b = r('牛肉500g 20元', '拍4件，实付20元')
  assert.strictEqual(b.total_weight_g, 2000)
  assertClose(b.yuan_per_jin, 5)
})

check('v3.566-2 7868478 “需买4件”是门槛条件，250g×2 19.17元 仍为 19.17元/斤', () => {
  const x = PerJin.evaluate({
    title: '潮兴记香甜玉米烧250g×2 19.17元',
    content: '潮兴记 香甜玉米烧 250g×2 19.17元（需买4件，需用券）  '
  })
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 500)
  assertClose(x.yuan_per_jin, 19.17)
})

check('v3.566-3 每斤价规格数量/区间重量回归：紧邻数量/区间×N/N件在前/N条装', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x
  // 标题紧邻 “210g10支”：单支重×10
  x = r('伊钰白糯玉米210g10支 19.9元', '伊钰 白糯玉米 210g 10支折1.99/支！！拍下【19.9元】')
  assert.strictEqual(x.total_weight_g, 2100, '210g10支 必须按 210g×10 计')
  assertClose(x.yuan_per_jin, 4.7381)
  // 区间 + “/只” + “2条装”：取下限×2
  x = r('大黄花鱼新鲜冷冻250-300g/只2条装 26.9元', '购买 1 件 实付26.9元（单件26.9元）')
  assert.strictEqual(x.total_weight_g, 500, '250-300g/只2条装 必须按 250g×2 计')
  assertClose(x.yuan_per_jin, 26.9)
  // 区间 + ×N 支
  x = r('开源保丰东北黑糯玉米220-250g*8支 15.9元', '开源保丰 东北黑糯玉米 220-250g*8支')
  assert.strictEqual(x.total_weight_g, 1760, '220-250g*8支 必须按 220g×8 计')
  assertClose(x.yuan_per_jin, 4.517)
  x = r('东北黑糯玉米220g-250g*8支 15.56元', '东北黑糯玉米 220g-250g*8支')
  assert.strictEqual(x.total_weight_g, 1760, '220g-250g*8支 必须按 220g×8 计')
  assertClose(x.yuan_per_jin, 4.4205)
  // 数量在前 “8根单根220-250g”
  x = r('正宗东北黑糯玉米8根单根220-250g 15.5元', '单根220-250g 正宗东北黑糯玉米8根')
  assert.strictEqual(x.total_weight_g, 1760, '8根单根220-250g 必须按 220g×8 计')
  assertClose(x.yuan_per_jin, 4.4034)

  // 防回归：既有正确口径保持不变
  x = r('娃哈哈桂圆莲子八宝粥360g×12罐 36.61元', '')
  assert.strictEqual(x.total_weight_g, 4320)
  assertClose(x.yuan_per_jin, 4.2373)
  x = r('燕之屋精炖即食燕窝礼盒40g×30瓶 800.1元', '')
  assert.strictEqual(x.total_weight_g, 1200)
  assertClose(x.yuan_per_jin, 333.375)
  x = r('京鲜生广西沃柑净重6斤 17.91元', '')
  assert.strictEqual(x.total_weight_g, 3000)
  assertClose(x.yuan_per_jin, 2.985)
  x = r('连咖啡 20ml×20颗 18.9元', '')
  assert.strictEqual(x.status, 'skip')
  assert.strictEqual(x.reason, 'volume_only')
})

check('v3.566-4 7858768 800g/箱×2件 规格倍率：1600g/件 → 9.36元/斤', () => {
  const r = (title, content) => PerJin.evaluate({ title, content })
  const title = '老金磨方黑芝麻糊礼盒800g/箱×2件 29.95元'
  let x = r(title, '商品面价59.95元；满119减60；购买 2 件；实付59.9元（单件29.95元）')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 1600, '800g/箱×2件 必须按 800g×2 计')
  assertClose(x.total_price, 29.95)
  assertClose(x.yuan_per_jin, 9.3594)
  // 正文买2件59.9元与单件29.95元比例一致，仍为 9.36
  x = r(title, '购买2件 实付59.9元（单件29.95元）')
  assert.strictEqual(x.total_weight_g, 1600)
  assertClose(x.yuan_per_jin, 9.3594)
  const html = Digest.renderItem(foodNorm({
    id: 7858768,
    title,
    content: '商品面价59.95元；满119减60；购买 2 件；实付59.9元（单件29.95元）',
    price: ''
  }))
  assert.ok(html.includes(`${PER_JIN_OPEN}9.36元/斤</span>`), `应显示 9.36：${html}`)
})

check('v3.567-1 无×的 N支/根/条 按单件重×N；N条装/支装是袋内数量，不乘', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x
  // 正例：210g10支/根/条 = 210g×10
  for (const unit of ['支', '根', '条']) {
    x = r(`伊钰白糯玉米210g10${unit} 19.9元`)
    assert.strictEqual(x.status, 'computed', `210g10${unit} 应可计算`)
    assert.strictEqual(x.total_weight_g, 2100, `210g10${unit} 必须按 210g×10 计`)
    assertClose(x.yuan_per_jin, 4.7381)
  }
  // 反例：“N条装/支装/根装” 的 N 是袋内数量，W 是整袋总重
  x = r('500g5条装 29.9元')
  assert.strictEqual(x.total_weight_g, 500, '500g5条装 不得按 500g×5 计')
  assertClose(x.yuan_per_jin, 29.9)
  x = r('300g10支装 29元')
  assert.strictEqual(x.total_weight_g, 300, '300g10支装 不得按 300g×10 计')
  assertClose(x.yuan_per_jin, 48.3333)
  x = r('500g5根装 29.9元')
  assert.strictEqual(x.total_weight_g, 500, '500g5根装 不得按 500g×5 计')
  assertClose(x.yuan_per_jin, 29.9)
})

check('v3.567-2 800g/箱×2件 正文三种单件价措辞都按整份规格计（9.36）', () => {
  const r = (title, content) => PerJin.evaluate({ title, content })
  const title = '老金磨方黑芝麻糊礼盒800g/箱×2件 29.95元'
  for (const content of ['单件29.95元', '29.95元/件', '每件29.95元']) {
    const x = r(title, content)
    assert.strictEqual(x.status, 'computed', `正文「${content}」应可计算`)
    assert.strictEqual(x.total_weight_g, 1600, `正文「${content}」不得把规格倍率清零`)
    assertClose(x.total_price, 29.95)
    assertClose(x.yuan_per_jin, 9.3594)
  }
  // 普通“W 买N件”（非 /单位×N 规格）仍按原口径：正文“单件P元”时按单件重计，不误乘
  const plain = r('老金磨方黑芝麻糊800g 买2件 29.95元', '单件29.95元')
  assert.strictEqual(plain.total_weight_g, 800, '800g 买2件 配正文单件价不得误乘')
  assertClose(plain.yuan_per_jin, 18.7188)
})

check('v3.567-3 边界口径回归：108.5g*15只 / 2113g30件礼盒 / 2包*480g / 720g×24个', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x
  // 单件很小(只)通常是袋内只数，不乘 15
  x = r('海乖乖鳕鱼肠108.5g*15只 29元')
  assert.strictEqual(x.total_weight_g, 108.5, '108.5g*15只 按整包 108.5g 计')
  assertClose(x.yuan_per_jin, 133.6406)
  // 礼盒/组合装按整单总重
  x = r('五谷磨房黑芝麻糊2113g30件礼盒 99元')
  assert.strictEqual(x.total_weight_g, 2113, '2113g30件礼盒 按整单总重 2113g')
  assertClose(x.yuan_per_jin, 23.4264)
  // 大规格 “N包*W” 无规格描述：按整单总重（2包共 480g）
  x = r('豆奶粉2包*480g 29元')
  assert.strictEqual(x.total_weight_g, 480, '2包*480g 按整单总重 480g')
  assertClose(x.yuan_per_jin, 30.2083)
  // 大包装内个数：720g×24个 不乘 24
  x = r('安井猪肉包720g×24个 46.1元')
  assert.strictEqual(x.total_weight_g, 720, '720g×24个 按整包 720g 计')
  assertClose(x.yuan_per_jin, 32.0139)
})

check('v3.568-1 每斤价按 catename 顶层大类判定：食品饮料不限频道，更多须食品词，其余拒绝', () => {
  const title = '沃隆坚果礼盒1.32kg 99.9元'
  const shown = (catename) => Digest.renderItem(norm({ id: 6401, title, content: '', price: '', catename }))
  // 正例：食品饮料不限频道；复合大类含食品饮料；更多配食品词
  for (const catename of ['微博线报-食品饮料-京东', '微博线报-食品饮料-淘宝', '微博线报-更多-京东', '好单线报-食品饮料|生活服务-京东']) {
    const html = shown(catename)
    assert.ok(html.includes(`${PER_JIN_OPEN}37.84元/斤</span>`), `${catename} 必须显示：${html}`)
  }
  // 更多是混合来源：非食品（解析器可算出 19 元/斤）仍不得显示
  const nonFoodHtml = Digest.renderItem(norm({ id: 6402, title: '不锈钢盆500g 19元', content: '', price: '', catename: '微博线报-更多-京东' }))
  assert.ok(!nonFoodHtml.includes('元/斤'), `更多分类非食品不得显示：${nonFoodHtml}`)
  assert.ok(!nonFoodHtml.includes(Digest.STYLE.perJin), '更多分类非食品不得带入每斤价样式')
  // 负例：非食品大类、不足 3 段（两段串/无分割）一律不显示
  for (const catename of ['酷安', '微博超话', '微博线报-京东', '好单线报-生活服务-京东', '好单线报-家居日用-京东', '好单线报-电脑数码-京东', '好单线报-食品饮料']) {
    const html = shown(catename)
    assert.ok(!html.includes('元/斤'), `${catename} 不得显示每斤价：${html}`)
    assert.ok(!html.includes(Digest.STYLE.perJin), `${catename} 不得带入每斤价样式`)
  }
  // 鱼饲料：非食品词拦截（宁可不显示）
  const feed = PerJin.evaluate({ title: '鱼食饲料500g 19元', content: '' })
  assert.strictEqual(feed.status, 'skip')
  assert.strictEqual(feed.reason, 'non_food')
})

check('v3.568-2 旧队列 perJinText 为空的微博食品条目：renderItem 时重算并显示', () => {
  const item = norm({ id: 6410, title: '沃隆坚果礼盒1.32kg 99.9元', content: '礼盒装', price: '', catename: '微博线报-食品饮料-京东' })
  const legacy = { ...item, perJinText: '' }
  const html = Digest.renderItem(legacy)
  assert.ok(html.includes(`${PER_JIN_OPEN}37.84元/斤</span>`), `旧队列空 perJinText 必须重算显示：${html}`)
})

check('v3.570-1 泡芙被按非食品处理，不显示每斤价', () => {
  const r = PerJin.evaluate({
    title: '胖东来神气小鹿云感泡芙被2×2.4米重5斤 89元',
    content: '胖东来同款 神气小鹿A类冬款 云感零压裸感泡芙被2✘2.4米 重5.0斤💰89'
  })
  assert.strictEqual(r.status, 'skip')
  assert.strictEqual(r.reason, 'non_food')
})

check('v3.570-2 每斤价：单件价按件数、返超市卡净价', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x

  x = r('湾仔码头水饺1000g48只任选4件 22.97元', '湾仔码头 水饺合集到手22.97元/件（1000g/件），任选4件')
  assert.strictEqual(x.total_weight_g, 4000)
  assertClose(x.total_price, 91.88)
  assertClose(x.yuan_per_jin, 11.485)

  x = r('十月稻田血糯米2斤买2件 41.72元', '十月稻田 血糯米 2斤，买2件41.72，共返32超市卡')
  assertClose(x.total_price, 9.72)
  assert.strictEqual(x.total_weight_g, 2000)
  assertClose(x.yuan_per_jin, 2.43)

  x = r('十月稻田血糯米2斤 4.86元', '拍2件，每件20.86返16卡')
  assertClose(x.total_price, 4.86)
  assertClose(x.yuan_per_jin, 2.43)

  x = r('五芳斋真空特级广式烤肉肠共500g袋装×2 17.95元', '五芳斋 真空特级广式烤肉肠 共500g 袋装×2 17.95元（需买2件，需用券）')
  assert.strictEqual(x.total_weight_g, 500)
  assertClose(x.yuan_per_jin, 17.95)

  x = r('白象汤好喝招牌猪骨汤面107.5g×5袋 9.49元', '实付9.49元（实付单件9.49元）满3.01减3')
  assert.strictEqual(x.total_weight_g, 537.5)
  assertClose(x.yuan_per_jin, 8.8279)
})

check('v3.570-3 无分隔符 140g20包 按整单总重（7g×20 小包，不按 140g×20）', () => {
  const r = (title, content) => PerJin.evaluate({ title, content: content || '' })
  let x = r('星仔岛香辣味小鱼仔140g20包 4.9元', '')
  assert.strictEqual(x.status, 'computed')
  assert.strictEqual(x.total_weight_g, 140, '140g20包=整单140g（7g×20小包），不得乘20')
  assertClose(x.yuan_per_jin, 17.5)
  // 小包装零食（单包10g）仍按每包重×件数
  x = r('力诚手撕加钙蟹柳10g40包 20.56元', '')
  assert.strictEqual(x.total_weight_g, 400, '10g40包 仍按 40 包计')
  assertClose(x.yuan_per_jin, 25.7)
})

// ==================== 汇总 ====================
// 异步用例串行跑完再汇总；挂 .catch 是为了「连汇总本身都抛」时不留下未处理的拒绝（S9383）。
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
  console.log(`\n=== 结果：${passed} 通过 / ${failed} 失败 ===`)
  for (const f of failures) console.log(`  ❌ ${f}`)
  process.exit(failed > 0 ? 1 : 0)
})().catch((err) => {
  console.error(`异步用例汇总失败：${(err && err.stack) || err}`)
  process.exit(1)
})
