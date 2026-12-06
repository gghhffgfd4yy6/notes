#!/usr/bin/env node
'use strict'
/* eslint no-control-regex: off */ // 清洗标题/正文里的控制字符（\u0000-\u001f、\u007f）是有意为之
// ============================================================
// 线报时段汇总推送（xbk-digest）
// ============================================================
// 用途：把「今天 / 昨天 / 最近 N 条 / 任意起止日期」已经推送过的线报合并成**一条** WxPusher 消息。
// 数据只来自控制台消息列表接口（`GET /api/messages`，已剔除被过滤条目），不抓源站、不绕过过滤器。
//
// 设计口径（与需求文档一一对应）：
//   1. 一条消息：不论多少条目都只调用一次 sendNotify。
//   2. 每条完整：HH:MM 时间、可点击标题、价格（有则显示）、分类、正文、可见原文链接。
//   3. 字节上限内的固定降级阶梯：正文压缩 → 隐藏可见原文链接 → 省略分类 → 截断条目；
//      每一档都在消息里写明当前级别，不静默丢内容。
//   4. 时区：日期与 HH:MM 一律按 UTC+8（上海）计算，与宿主 TZ 无关。
//   5. 失败显式：配置/令牌错=2，控制台错=3，构造超限=4，推送拒收=5；绝不打印令牌。
//   6. 默认预览、`--send` 才真发。
//
// 安全注意（实测，非推测）：推送出口 `xbk_sendNotify_slim` 会对 HTML 形态的正文执行
// `sanitizeDecodedHtml(decodeHtmlEntities(desp))`，即实体**先解码再当标签解析**。因此对本文件
// 里的文本字段（标题/正文/分类）不能靠 `&lt;` 转义——解码后会变回真标签、甚至被整段剥掉。
// 这里的做法是把 `< > & "` 换成全角同形字（＜ ＞ ＆ ＂），文本逐字保留、对解析器无歧义。
//
// 退出码：0 成功/预览；1 未预期异常；2 用法或配置错误（含令牌缺失）；3 控制台不可达/响应异常；
//         4 消息构造失败（单条也超过字节上限）；5 推送被拒收/所有通道失败。
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')

// WxPusher 单条 content 的硬上限（UTF-8 字节）。不减余量：上限本身已是硬拒绝线，
// 留白会让本来能放下的内容被无谓降级；构造完成后仍按同一常量复核。
const MAX_CONTENT_BYTES = 65535
const MAX_PAGES = 500 // 控制台列表接口自身的上限（每页 20 条 ⇒ 10,000 条）
const PAGE_SIZE = 20
const FETCH_CONCURRENCY = 4
const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_CONSOLE = 'http://127.0.0.1:7777'
const TZ_OFFSET_MS = 8 * 3600 * 1000

// 多条发送之间的间隔：WxPusher 同一 appToken 短时间内连发会被限流，默认 5 秒一条
// （3 条消息约 10 秒发完）。可用 --send-interval 或 XBK_DIGEST_SEND_INTERVAL_MS 调整。
const DEFAULT_SEND_INTERVAL_MS = 5000

function byteLength (s) {
  return Buffer.byteLength(String(s), 'utf8')
}

// 手机微信里的层级（全部走内联样式：推送出口实测原样保留 style 属性）。
// 刻意不用任何背景色/白色卡片：深色模式下不做死白底块，标题用 color:inherit 跟随主题。
// 灰阶选 #767f8a：白底对比 ~4.0、深底（#191919）~4.4，两种主题都不会「灰到看不清」。
const STYLE = {
  meta: 'color:#767f8a;font-size:12px',
  title: 'color:inherit;text-decoration:none',
  price: 'color:#d9480f;font-weight:600',
  body: 'color:#6b7280;font-size:14px',
  link: 'color:#767f8a;font-size:12px;text-decoration:none',
  notice: 'color:#b35c00',
  rule: 'border:none;border-top:1px solid #e5e7eb;margin:12px 0'
}

class DigestError extends Error {
  constructor (message, exitCode) {
    super(message)
    this.name = 'DigestError'
    this.exitCode = exitCode
  }
}

// ---------------- 时间（UTC+8，与宿主 TZ 无关） ----------------
const pad2 = n => String(n).padStart(2, '0')

// 把任意时刻格式化成上海时区的 YYYY-MM-DD。
function shanghaiDate (date = new Date()) {
  const t = new Date(date.getTime() + TZ_OFFSET_MS)
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`
}

// 在 YYYY-MM-DD 上加减天数（纯日历运算，跨月/跨年安全）。
function addDays (ymd, delta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''))
  if (!m) throw new DigestError(`日期格式非法：${ymd}（应为 YYYY-MM-DD）`, 2)
  const base = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const next = new Date(base + delta * 86400000)
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

function isYmd (s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false
  return addDays(s, 0) === s
}

// 时间戳（秒）→ 上海时区的 HH:MM；非法回退到接口给的 shorttime，再回退 --:--。
function hmOf (ts, fallback) {
  const n = Number(ts)
  if (Number.isFinite(n) && n > 0) {
    const t = new Date(n * 1000 + TZ_OFFSET_MS)
    return `${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}`
  }
  const s = String(fallback || '')
  return /^\d{1,2}:\d{2}$/.test(s) ? s.padStart(5, '0') : '--:--'
}

// ---------------- 文本/链接安全化 ----------------
const FULLWIDTH = new Map([['&', '＆'], ['<', '＜'], ['>', '＞'], ['"', '＂']])

// 文本字段：去掉控制字符、全角化 HTML 元字符（见文件头「安全注意」）。
function safeText (value, maxLen) {
  let s = value === null || value === undefined ? '' : String(value)
  s = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  if (maxLen !== undefined && maxLen !== null) s = truncateChars(s, maxLen)
  return s.replace(/[&<>"]/g, ch => FULLWIDTH.get(ch))
}

// 按 Unicode 码点截断（不切断代理对，emoji 不会被劈成乱码）。
function truncateChars (s, maxLen) {
  const chars = Array.from(String(s === null || s === undefined ? '' : s))
  if (chars.length <= maxLen) return chars.join('')
  return chars.slice(0, maxLen).join('')
}

function countChars (s) {
  return Array.from(String(s === null || s === undefined ? '' : s)).length
}

// 比较用的归一：去掉空白与 Unicode 标点/符号，统一小写。标题与正文重复判定用这一份口径，
// 因此「标点/空格不同但文字相同」也算重复（需求 4.2）。
function normCompare (s) {
  return String(s === null || s === undefined ? '' : s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

// 正文开头若是标题的重复，剥掉重复前缀；剥完为空则整段正文不再显示。
// 只在标题归一后 ≥6 字时启用：太短的标题（如「好价」）会把正文里正常的开头误当重复。
function stripDuplicateTitle (title, body) {
  const nt = normCompare(title)
  const text = String(body === null || body === undefined ? '' : body)
  if (!nt || !text) return text
  // 完全相等：无论标题多短都整段省略（短标题的正文重复同样刺眼）。
  if (normCompare(text) === nt) return ''
  if (nt.length < 6) return text
  if (!normCompare(text).startsWith(nt)) return text
  let acc = ''
  let i = 0
  while (i < text.length && acc.length < nt.length) {
    const ch = text[i]
    acc += normCompare(ch)
    i++
  }
  if (acc !== nt) return text
  return text.slice(i).replace(/^[\s，,。.：:；;、!！?？~～…—–-]+/, '').trim()
}

// 分类只留末一到两级（「微博线报-线报活动-淘宝」→「线报活动·淘宝」），过长再截到 12 字。
function shortCat (value) {
  const raw = normalizeBody(value)
  if (!raw) return ''
  const parts = raw.split(/[-—–/|｜>›·・]+/).map((s) => s.trim()).filter(Boolean)
  if (!parts.length) return ''
  let out = parts.length > 2 ? parts.slice(-2).join('·') : parts.join('·')
  if (countChars(out) > 12) out = truncateChars(parts[parts.length - 1] || out, 12)
  return out
}

// 正文归一：折叠多余空行、去首尾空白（保留段落内的单换行）。
function normalizeBody (value) {
  let s = value === null || value === undefined ? '' : String(value)
  s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return s
}

// URL 只接受 http(s)；相对路径拼 baseUrl。属性值里的引号/尖括号/空白一律百分号编码
// （推送出口会把实体解码回裸字符，`&quot;` 挡不住属性截断）。
function absoluteUrl (raw, baseUrl) {
  let s = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!s) return ''
  s = s.replace(/[\u0000-\u0020\u007f]/g, '')
  if (s.startsWith('//')) return '' // 协议相对 URL 会换域，直接丢弃
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    if (!/^https?:\/\//i.test(s)) return '' // javascript: / data: 等一律丢弃
  } else {
    const base = String(baseUrl || '').replace(/\/+$/, '')
    s = base + (s.startsWith('/') ? '' : '/') + s
  }
  return s.replace(/[<>"'`]/g, ch => encodeURIComponent(ch))
}

// ---------------- 条目归一/去重/排序 ----------------
function priceText (value) {
  if (value === null || value === undefined || value === '') return ''
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return ''
  return String(value).trim()
}

function itemTimestamp (raw) {
  const direct = Number(raw && raw.shijianchuo)
  if (Number.isFinite(direct) && direct > 0) return direct
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String((raw && raw.datetime) || ''))
  const hm = /^(\d{1,2}):(\d{2})/.exec(String((raw && raw.shorttime) || ''))
  if (!date || !hm) return 0
  return Math.floor(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]),
    Number(hm[1]), Number(hm[2])) / 1000) - 8 * 3600
}

function normalizeItem (raw, baseUrl) {
  if (!raw || typeof raw !== 'object') return null
  const ts = itemTimestamp(raw)
  const idRaw = raw.id !== undefined && raw.id !== null && raw.id !== '' ? raw.id : raw.rowKey
  const id = idRaw === undefined || idRaw === null ? '' : String(idRaw)
  const url = absoluteUrl(raw.url, baseUrl)
  const title = normalizeBody(raw.title)
  if (!id && !url && !title) return null
  const dateRaw = String(raw.datetime || '')
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw)
    ? dateRaw
    : (ts > 0 ? shanghaiDate(new Date(ts * 1000)) : '')
  return {
    id,
    key: id || `${url}|${date}|${String(raw.shorttime || '')}|${title}`,
    title,
    body: stripDuplicateTitle(title, normalizeBody(raw.content !== undefined && raw.content !== null ? raw.content : raw.content_html)),
    price: priceText(raw.price),
    cat: shortCat(raw.catename),
    url,
    ts,
    date,
    hm: hmOf(ts, raw.shorttime)
  }
}

// 同一条消息内不重复：按 id（缺 id 时按内容指纹）首次出现为准。
function dedupeItems (items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    if (!item) continue
    if (seen.has(item.key)) continue
    seen.add(item.key)
    out.push(item)
  }
  return out
}

// 按时间升序（稳定：同秒按 id 数值/字符串兜底），保证同一份数据每次结果一致。
function sortItems (items) {
  return items.slice().sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts
    const an = Number(a.id)
    const bn = Number(b.id)
    if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn
    return String(a.id).localeCompare(String(b.id))
  })
}

// ---------------- 消息渲染与按字节分条 ----------------
// 内容完整优先：整批能塞进 1 条就 1 条；超过 65,535 字节就按整条切分（第 k/n 条）。
// 不压缩正文、不隐藏「打开原文 ›」、不省略分类、不丢条目。唯一例外是「单个条目 + 页头」
// 自身就超限——此时只截断这一条的正文并注明，其他条目一律完整。

// 标题本身是链接/小程序路径时改写成可读短名（需求 4.1：任何位置都不出现裸 URL）。
function prettyTitle (raw) {
  const text = String(raw === null || raw === undefined ? '' : raw).trim()
  const mini = /^#?小程序:\/\/([^/?#\s]+)/.exec(text)
  if (mini) return `小程序：${mini[1]}`
  if (/^https?:\/\//i.test(text)) {
    try {
      const host = new URL(text).hostname.replace(/^www\./i, '')
      return host ? `${host}（原文链接）` : '原文链接'
    } catch (e) {
      return '原文链接'
    }
  }
  return text
}

function titleHtml (item) {
  const display = safeText(prettyTitle(item.title)) || '（无标题）'
  if (!item.url) return `<b>${display}</b>`
  return `<a href="${item.url}" style="${STYLE.title}"><b>${display}</b></a>`
}

function priceHtml (item) {
  return item.price ? ` <span style="${STYLE.price}">¥${safeText(item.price)}</span>` : ''
}

function metaHtml (item) {
  const bits = [item.hm]
  if (item.cat) bits.push(safeText(item.cat))
  return `<span style="${STYLE.meta}">${bits.join(' · ')}</span>`
}

function noteBlock (note) {
  return note ? `<br><span style="${STYLE.notice}">（${safeText(note)}）</span>` : ''
}

// 完整卡片：时间/分类 → 加粗可点标题 → 价格 → 正文 → 原文入口。任何条数都不降级。
function renderItem (item) {
  const bodyText = item.body ? safeText(item.body).replace(/\n/g, '<br>') : ''
  const bodyHtml = bodyText ? `<br><span style="${STYLE.body}">${bodyText}</span>` : ''
  const linkRow = item.url ? `<br><a href="${item.url}" style="${STYLE.link}">打开原文 ›</a>` : ''
  return `${metaHtml(item)}<br>${titleHtml(item)}${priceHtml(item)}${bodyHtml}${linkRow}${noteBlock(item.note)}`
}

function chunkHeader (meta) {
  const idx = meta.count > 1 ? ` · 第 ${meta.index}/${meta.count} 条` : ''
  return `<b>${safeText(meta.title)}</b><br>` +
    `<span style="${STYLE.meta}">共 ${meta.total} 条 · ${safeText(meta.span)}（北京时间）${idx}</span>`
}

function chunkFooter (meta) {
  if (meta.count <= 1) return ''
  const tail = meta.index === meta.count ? ' · 完' : ''
  return `<span style="${STYLE.meta}">（第 ${meta.index}/${meta.count} 条，共 ${meta.total} 条${tail}）</span>`
}

const CHUNK_RULE = `<hr style="${STYLE.rule}">`
const CHUNK_RULE_BYTES = Buffer.byteLength(CHUNK_RULE, 'utf8')
const JOIN_BYTES = 4 // '<br>'

function buildChunkHtml (items, meta) {
  const parts = [chunkHeader(meta)]
  items.forEach((item, i) => {
    if (i > 0) parts.push(CHUNK_RULE)
    parts.push(renderItem(item))
  })
  const footer = chunkFooter(meta)
  if (footer) parts.push(footer)
  return parts.join('<br>')
}

// 「单个条目自身 + 页头」就超限时才走的极端分支：先压正文，正文压到 0 仍不行再压标题，
// 两者都注明原因；除此之外任何情况都不截断。
function ensureSingleFits (item, meta, limit) {
  const base = { ...meta, index: 1, count: 1 }
  const budget = limit - Buffer.byteLength(chunkHeader(base), 'utf8') - JOIN_BYTES
  if (Buffer.byteLength(renderItem(item), 'utf8') <= budget) return item
  const body = String(item.body || '')
  const bodyFits = (n) => Buffer.byteLength(
    renderItem({ ...item, body: truncateChars(body, n), note: '正文过长已截断' }), 'utf8') <= budget
  if (bodyFits(0)) {
    let lo = 0
    let hi = countChars(body)
    let best = 0
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (bodyFits(mid)) { best = mid; lo = mid + 1 } else hi = mid - 1
    }
    return { ...item, body: truncateChars(body, best), note: '正文过长已截断' }
  }
  const title = String(item.title || '')
  const titleFits = (n) => Buffer.byteLength(
    renderItem({ ...item, title: truncateChars(title, n), body: '', note: '标题过长已截断' }), 'utf8') <= budget
  if (!titleFits(1)) {
    throw new DigestError(`单条内容即使截断标题仍超过上限 ${limit} 字节，无法构造消息`, 4)
  }
  let lo = 1
  let hi = countChars(title)
  let best = 1
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (titleFits(mid)) { best = mid; lo = mid + 1 } else hi = mid - 1
  }
  return { ...item, title: truncateChars(title, best), body: '', note: '标题过长已截断' }
}

// 贪心装箱：按顺序把整条塞进当前消息，塞不下就收口开下一条（不重排、不拆条）。
// countGuess 只影响页头「第 k/n 条」的字符宽度，先用小值试，稳定后按真实条数重排。
function packLayout (rendered, meta, limit, countGuess) {
  const layouts = []
  let cur = []
  let bytes = 0
  let index = 1
  const startBytes = (i) => {
    const m = { ...meta, index: i, count: countGuess }
    const footer = chunkFooter(m)
    return Buffer.byteLength(chunkHeader(m), 'utf8') + JOIN_BYTES +
      (footer ? JOIN_BYTES + Buffer.byteLength(footer, 'utf8') : 0)
  }
  for (const entry of rendered) {
    if (cur.length === 0) {
      cur = [entry]
      bytes = startBytes(index) + entry.bytes
      continue
    }
    const add = 2 * JOIN_BYTES + CHUNK_RULE_BYTES + entry.bytes
    if (bytes + add > limit) {
      layouts.push(cur)
      index += 1
      cur = [entry]
      bytes = startBytes(index) + entry.bytes
    } else {
      cur.push(entry)
      bytes += add
    }
  }
  if (cur.length) layouts.push(cur)
  return layouts
}

function packChunks (items, meta, limit = MAX_CONTENT_BYTES) {
  if (items.length === 0) {
    const m = { ...meta, index: 1, count: 1 }
    const html = buildChunkHtml([], m)
    return { count: 1, chunks: [{ index: 1, count: 1, items: [], html, bytes: byteLength(html) }] }
  }
  const prepared = items.map((item) => ensureSingleFits(item, meta, limit))
  const rendered = prepared.map((item) => ({ item, bytes: Buffer.byteLength(renderItem(item), 'utf8') }))
  let count = 1
  let layout = []
  for (let round = 0; round < 8; round++) {
    layout = packLayout(rendered, meta, limit, count)
    if (layout.length === count) break
    count = layout.length
  }
  if (layout.length !== count) {
    throw new DigestError(`分条未收敛（估计 ${count} 条，实际 ${layout.length} 条），拒绝构造不确定的消息`, 4)
  }
  const chunks = layout.map((group, i) => {
    const m = { ...meta, index: i + 1, count }
    const html = buildChunkHtml(group.map((entry) => entry.item), m)
    return {
      index: i + 1,
      count,
      items: group.map((entry) => entry.item),
      html,
      bytes: byteLength(html)
    }
  })
  // 守恒 + 不超限：任何一条不满足都直接失败，绝不静默丢条目或发出超限消息。
  const total = chunks.reduce((sum, chunk) => sum + chunk.items.length, 0)
  if (total !== items.length) {
    throw new DigestError(`分条守恒校验失败：${total} 条 != 选中 ${items.length} 条`, 4)
  }
  for (const chunk of chunks) {
    if (chunk.bytes > limit) {
      throw new DigestError(`分条后第 ${chunk.index}/${chunk.count} 条为 ${chunk.bytes} 字节，超过上限 ${limit}`, 4)
    }
  }
  return { count, chunks }
}

// ---------------- 参数解析 ----------------
const USAGE = `线报时段汇总推送（xbk-digest）

用法：
  node scripts/xbk-digest.js --today [--send]
  node scripts/xbk-digest.js --yesterday [--send]
  node scripts/xbk-digest.js --last 20 [--send]
  node scripts/xbk-digest.js --from 2026-12-01 --to 2026-12-03 [--send]

选项：
  --today | --yesterday    上海时区的今天 / 昨天
  --last N                 最近 N 条已推送线报（1~1000）
  --from / --to YYYY-MM-DD 任意起止日期（含端点；只给 --from 视为单日）
  --send                   真正推送（不带时只输出统计与预览）
  --send-interval MS       多条之间的间隔（默认 5000ms，0 = 不等；防风控限流）
  --preview-out PATH       导出完整 HTML（分多条时写 PATH.1.html、PATH.2.html…）
  --json                   只输出一行 JSON 统计（便于脚本消费）
  -h, --help               显示本帮助

环境变量：
  XBK_CONSOLE_URL          控制台地址（默认 ${DEFAULT_CONSOLE}）
  XBK_CONSOLE_TOKEN        控制台令牌（优先于文件）
  XBK_CONSOLE_ENV          含 XBK_CONSOLE_TOKEN=... 的文件（默认 <仓库根>/.console.env）
  XBK_DIGEST_SEND_MODULE   推送模块路径（默认 <仓库根>/xbk_sendNotify_slim.js）
  XBK_DIGEST_TIMEOUT_MS    控制台请求超时（默认 ${DEFAULT_TIMEOUT_MS}）

分条：内容完整优先。整批能塞进 1 条就发 1 条；超过 65,535 字节按整条切分，标题与页尾
      标注「第 k/n 条」，不压缩正文、不隐藏原文入口、不省略分类、不丢条目（需求 3.1/3.4）。

退出码：0 成功/预览 · 2 用法或令牌缺失 · 3 控制台不可达 · 4 单条自身超限无法构造 · 5 推送失败
`

function parseArgs (argv, now = new Date()) {
  const opts = {
    mode: null,
    from: '',
    to: '',
    n: 0,
    send: false,
    sendInterval: null,
    previewOut: '',
    json: false,
    help: false
  }
  const need = (i, flag) => {
    if (i >= argv.length || String(argv[i]).startsWith('--')) {
      throw new DigestError(`参数 ${flag} 缺少取值`, 2)
    }
    return argv[i]
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--today' || arg === '--yesterday') {
      if (opts.mode) throw new DigestError('--today / --yesterday / --last / --from 只能选一个', 2)
      opts.mode = arg.slice(2)
    } else if (arg === '--last') {
      if (opts.mode) throw new DigestError('--today / --yesterday / --last / --from 只能选一个', 2)
      opts.mode = 'last'
      const raw = need(++i, arg)
      if (!/^\d+$/.test(String(raw))) throw new DigestError(`--last 需要 1~1000 的整数，实际：${raw}`, 2)
      opts.n = Number(raw)
      if (opts.n < 1 || opts.n > 1000) throw new DigestError(`--last 超出范围（1~1000）：${raw}`, 2)
    } else if (arg === '--from' || arg === '--to') {
      const raw = need(++i, arg)
      if (!isYmd(raw)) throw new DigestError(`日期格式非法：${raw}（应为 YYYY-MM-DD）`, 2)
      if (arg === '--from') {
        if (opts.mode && opts.mode !== 'range') throw new DigestError('--from 不能与 --today/--yesterday/--last 同用', 2)
        opts.mode = 'range'
        opts.from = raw
      } else {
        if (opts.mode && opts.mode !== 'range') throw new DigestError('--to 不能与 --today/--yesterday/--last 同用', 2)
        opts.mode = 'range'
        opts.to = raw
      }
    } else if (arg === '--send') {
      opts.send = true
    } else if (arg === '--send-interval') {
      const raw = need(++i, arg)
      if (!/^\d+$/.test(String(raw))) throw new DigestError(`--send-interval 需要非负整数（毫秒），实际：${raw}`, 2)
      opts.sendInterval = Number(raw)
      if (opts.sendInterval > 60000) throw new DigestError(`--send-interval 过大（≤60000ms）：${raw}`, 2)
    } else if (arg === '--preview-out') {
      opts.previewOut = need(++i, arg)
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else {
      throw new DigestError(`未知参数：${arg}（--help 查看用法）`, 2)
    }
  }
  if (opts.help) return opts
  if (!opts.mode) throw new DigestError('必须指定 --today / --yesterday / --last N / --from ... --to ...（--help 查看用法）', 2)
  if (opts.mode === 'today') {
    opts.from = shanghaiDate(now)
    opts.to = opts.from
  } else if (opts.mode === 'yesterday') {
    const y = addDays(shanghaiDate(now), -1)
    opts.from = y
    opts.to = y
  } else if (opts.mode === 'range') {
    if (!opts.from && !opts.to) throw new DigestError('--from / --to 至少要给一个', 2)
    if (!opts.from) opts.from = opts.to
    if (!opts.to) opts.to = opts.from
    if (opts.from > opts.to) throw new DigestError(`起止日期颠倒：${opts.from} > ${opts.to}`, 2)
  } else if (opts.mode === 'last') {
    if (!opts.n) throw new DigestError('--last 缺少条数', 2)
  }
  return opts
}

// ---------------- 控制台客户端 ----------------
function resolveToken (env = process.env) {
  const direct = String(env.XBK_CONSOLE_TOKEN || '').trim()
  const pick = (token, origin) => {
    // 只允许可见 ASCII：换行会破坏请求头，非 ASCII 会让 http.get 同步抛 ERR_INVALID_CHAR。
    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw new DigestError(`控制台令牌非法（含空白/换行/非 ASCII 字符）：${origin}`, 2)
    }
    return token
  }
  if (direct) return pick(direct, '环境变量 XBK_CONSOLE_TOKEN')
  const file = String(env.XBK_CONSOLE_ENV || '').trim() || path.join(__dirname, '..', '.console.env')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    throw new DigestError(`未找到控制台令牌：环境变量 XBK_CONSOLE_TOKEN 未设置，且 ${file} 不可读（${err.code || 'ERROR'}）`, 2)
  }
  const m = /^XBK_CONSOLE_TOKEN=(.+)$/m.exec(text)
  const token = m ? m[1].trim() : ''
  if (!token) throw new DigestError(`控制台令牌缺失：${file} 中没有 XBK_CONSOLE_TOKEN`, 2)
  return pick(token, file)
}

function httpGetJson ({ url, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch (err) {
      reject(new DigestError(`控制台地址非法：${url}`, 2))
      return
    }
    const mod = parsed.protocol === 'https:' ? https : http
    const req = mod.get(parsed, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      timeout: timeoutMs
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) {
          reject(new DigestError('控制台鉴权失败（HTTP ' + res.statusCode + '）：令牌无效或缺失', 3))
          return
        }
        if (res.statusCode !== 200) {
          reject(new DigestError(`控制台返回 HTTP ${res.statusCode}`, 3))
          return
        }
        try {
          resolve(JSON.parse(body))
        } catch (err) {
          reject(new DigestError('控制台响应不是合法 JSON', 3))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('ETIMEDOUT')))
    req.on('error', (err) => {
      const code = err && err.code ? err.code : (err && err.message) || 'ERROR'
      reject(new DigestError(`控制台不可达（${code}）：${parsed.protocol}//${parsed.host}`, 3))
    })
  })
}

function makeGetJson (opts, env = process.env) {
  const baseUrl = String(env.XBK_CONSOLE_URL || DEFAULT_CONSOLE).replace(/\/+$/, '')
  const token = resolveToken(env)
  const timeoutMs = Number(env.XBK_DIGEST_TIMEOUT_MS) > 0 ? Number(env.XBK_DIGEST_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
  return {
    baseUrl,
    get: (query) => httpGetJson({ url: `${baseUrl}/api/messages?${query}`, token, timeoutMs })
  }
}

async function mapPool (list, limit, worker) {
  const results = new Array(list.length)
  let next = 0
  const run = async () => {
    while (next < list.length) {
      const index = next++
      results[index] = await worker(list[index], index)
    }
  }
  const runners = []
  for (let i = 0; i < Math.min(limit, list.length); i++) runners.push(run())
  await Promise.all(runners)
  return results
}

// 按日期区间取全部页。第一页决定页数；其余页并发抓取后按页序拼接，
// 再统一去重/排序（期间新增的重复项由 id 去重吸收）。
async function fetchRange (get, from, to) {
  const first = await get(`from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&page=1`)
  if (!first || !Array.isArray(first.items)) throw new DigestError('控制台响应缺少 items 字段', 3)
  const pages = Number(first.pages) > 0 ? Number(first.pages) : 1
  if (pages > MAX_PAGES) {
    throw new DigestError(`区间 ${from}~${to} 需要 ${pages} 页，超过接口上限 ${MAX_PAGES} 页（最多 ${MAX_PAGES * PAGE_SIZE} 条）`, 3)
  }
  const rest = []
  for (let p = 2; p <= pages; p++) rest.push(p)
  const others = await mapPool(rest, FETCH_CONCURRENCY,
    (p) => get(`from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&page=${p}`))
  const raw = first.items.slice()
  for (const page of others) {
    if (!page || !Array.isArray(page.items)) throw new DigestError('控制台分页响应缺少 items 字段', 3)
    raw.push(...page.items)
  }
  return { items: raw, baseUrl: first.baseUrl || '', pages, fetchedPages: pages }
}

// 最近 N 条：从第 1 页（最新）向后翻，**按去重后的条数**够了就停（跨页重复时不会提前收工）。
async function fetchLast (get, n) {
  const raw = []
  const seen = new Set()
  let unique = 0
  let baseUrl = ''
  let pages = 1
  let fetchedPages = 0
  for (let page = 1; page <= MAX_PAGES; page++) {
    fetchedPages = page
    const res = await get(`page=${page}`)
    if (!res || !Array.isArray(res.items)) throw new DigestError('控制台响应缺少 items 字段', 3)
    if (page === 1) {
      baseUrl = res.baseUrl || ''
      pages = Number(res.pages) > 0 ? Number(res.pages) : 1
    }
    for (const item of res.items) {
      const id = item && (item.id !== undefined && item.id !== null ? item.id : item.rowKey)
      const key = id === undefined || id === null || id === '' ? `#${raw.length + 1}` : `id:${id}`
      if (seen.has(key)) continue
      seen.add(key)
      unique += 1
    }
    raw.push(...res.items)
    if (unique >= n || page >= pages || res.items.length === 0) break
  }
  return { items: raw, baseUrl, pages, fetchedPages }
}

// ---------------- 预览/发送 ----------------
function previewLines (items, limit = 3) {
  return items.slice(0, limit).map((item, i) => {
    const bits = [`${i + 1}. ${item.hm}`, item.title || '（无标题）']
    if (item.price) bits.push(`¥${item.price}`)
    if (item.cat) bits.push(`[${item.cat}]`)
    return bits.join(' ')
  })
}

// ---------------- 主流程 ----------------
function resolveSendInterval (parsed, env, deps) {
  if (deps.sendIntervalMs !== undefined && deps.sendIntervalMs !== null) {
    return Math.max(0, Number(deps.sendIntervalMs) || 0)
  }
  if (parsed.sendInterval !== null && parsed.sendInterval !== undefined) return parsed.sendInterval
  const raw = String(env.XBK_DIGEST_SEND_INTERVAL_MS || '').trim()
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_SEND_INTERVAL_MS
}

function spanOf (items) {
  if (items.length === 0) return '—'
  const first = items[0]
  const last = items[items.length - 1]
  const multiDay = new Set(items.map((item) => item.date)).size > 1
  return multiDay
    ? `${first.date} ${first.hm} – ${last.date} ${last.hm}`
    : `${first.hm} – ${last.hm}`
}

async function run (opts, deps = {}) {
  const env = deps.env || process.env
  const now = deps.now instanceof Date ? deps.now : new Date()
  const log = deps.log || ((line) => process.stdout.write(line + '\n'))
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const started = Date.now()
  const parsed = opts.mode ? opts : parseArgs(opts.argv || [], now)
  if (parsed.help) {
    log(USAGE)
    return { exitCode: 0, report: null }
  }

  const client = deps.client || makeGetJson(parsed, env)
  const get = client.get
  let fetched
  let label
  if (parsed.mode === 'last') {
    fetched = await fetchLast(get, parsed.n)
    label = `最近 ${parsed.n} 条`
  } else {
    fetched = await fetchRange(get, parsed.from, parsed.to)
    label = parsed.from === parsed.to ? parsed.from : `${parsed.from}~${parsed.to}`
  }
  const baseUrl = fetched.baseUrl
  let items = sortItems(dedupeItems(fetched.items.map((raw) => normalizeItem(raw, baseUrl))))
  // 最近 N 条：接口按时间倒序返回，抓到的窗口可能比 N 多（按页取整）——降序取最新 N 条，
  // 再回到升序展示。去重发生在这之前，所以「取到的条数」不会因分页边界而漂移。
  if (parsed.mode === 'last') items = items.slice(Math.max(0, items.length - parsed.n))

  const meta = {
    title: `线报汇总 · ${label}`,
    label,
    total: items.length,
    span: spanOf(items)
  }
  const packed = packChunks(items, meta)
  const titleOf = (index) => packed.count > 1 ? `${meta.title}（${index}/${packed.count}）` : meta.title
  const elapsedMs = Date.now() - started

  const report = {
    mode: parsed.mode,
    label,
    from: parsed.from || null,
    to: parsed.to || null,
    count: items.length,
    messages: packed.count,
    chunks: packed.chunks.map((chunk) => ({
      index: chunk.index,
      count: chunk.items.length,
      bytes: chunk.bytes,
      title: titleOf(chunk.index)
    })),
    bytesMax: Math.max(...packed.chunks.map((chunk) => chunk.bytes)),
    bytesTotal: packed.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
    limit: MAX_CONTENT_BYTES,
    truncated: packed.chunks.reduce((sum, chunk) => sum + chunk.items.filter((item) => item.note).length, 0),
    pages: fetched.pages,
    fetchedPages: fetched.fetchedPages || fetched.pages,
    elapsedMs,
    sent: false,
    sentChunks: []
  }

  if (parsed.previewOut) {
    const files = []
    for (const chunk of packed.chunks) {
      const target = packed.count === 1 ? parsed.previewOut : `${parsed.previewOut}.${chunk.index}.html`
      try {
        fs.writeFileSync(target, chunk.html)
      } catch (err) {
        throw new DigestError(`预览文件写入失败（${target}）：${(err && err.code) || (err && err.message) || 'ERROR'}`, 2)
      }
      files.push(target)
    }
    report.previewOut = files
  }

  if (!parsed.send || items.length === 0) {
    if (parsed.json) {
      log(JSON.stringify(report))
    } else {
      log(meta.title)
      log(`条数：${items.length}`)
      if (items.length === 0) {
        log('该时段没有已推送的线报；未发送。')
      } else {
        log(`分条：${packed.count} 条（${packed.chunks.map((chunk) => `${chunk.bytes} B / ${chunk.items.length} 条`).join('；')}）`)
        log(`单条上限：最大 ${report.bytesMax} / ${MAX_CONTENT_BYTES}（${(report.bytesMax / MAX_CONTENT_BYTES * 100).toFixed(1)}%）`)
        if (report.truncated) log(`异常截断：${report.truncated} 条（单条自身超限，已在该条注明）`)
        log(`耗时：${(elapsedMs / 1000).toFixed(2)}s`)
        log('预览（第 1 条前 3 项）：')
        for (const line of previewLines(packed.chunks[0].items)) log('  ' + line)
        if (packed.chunks[0].items.length > 3) log(`  …（第 1 条其余 ${packed.chunks[0].items.length - 3} 项见完整消息）`)
        log(parsed.send ? '' : '未发送：加 --send 才会推送（--preview-out PATH 可导出完整 HTML）。')
      }
    }
    return { exitCode: 0, report }
  }

  const sender = deps.send || loadSender(env)
  const interval = resolveSendInterval(parsed, env, deps)
  for (let i = 0; i < packed.chunks.length; i++) {
    if (i > 0 && interval > 0) await sleep(interval)
    const chunk = packed.chunks[i]
    const title = titleOf(chunk.index)
    let result
    try {
      result = await sender(title, chunk.html)
    } catch (err) {
      const message = err && err.message ? err.message : String(err)
      throw new DigestError(`第 ${chunk.index}/${packed.count} 条推送失败（已成功 ${i} 条）：${message}`, 5)
    }
    const ok = Array.isArray(result && result.successfulChannels) ? result.successfulChannels : []
    const failures = Array.isArray(result && result.failures) ? result.failures : []
    if (ok.length === 0) {
      const reason = failures.map((f) => (f && f.message) || String(f)).join('; ').slice(0, 300)
      throw new DigestError(`第 ${chunk.index}/${packed.count} 条被拒收${reason ? '（' + reason + '）' : ''}（已成功 ${i} 条）`, 5)
    }
    report.sentChunks.push({
      index: chunk.index,
      title,
      count: chunk.items.length,
      bytes: chunk.bytes,
      channels: ok,
      failures: failures.map((f) => (f && f.message) || String(f))
    })
  }
  report.sent = true
  if (parsed.json) {
    log(JSON.stringify(report))
  } else {
    log(`已发送：${packed.count} 条消息，共 ${items.length} 条线报（间隔 ${interval}ms）`)
    for (const sent of report.sentChunks) {
      log(` 第 ${sent.index}/${packed.count} 条：${sent.count} 条 ${sent.bytes} B → ${sent.channels.join(', ')}`)
      if (sent.failures.length) log(`   部分通道失败：${sent.failures.join('; ').slice(0, 200)}`)
    }
  }
  return { exitCode: 0, report }
}

function loadSender (env = process.env) {
  const target = String(env.XBK_DIGEST_SEND_MODULE || '').trim() ||
    path.join(__dirname, '..', 'xbk_sendNotify_slim.js')
  let mod
  try {
    mod = require(target)
  } catch (err) {
    throw new DigestError(`推送模块加载失败（${target}）：${(err && err.message) || err}`, 5)
  }
  if (!mod || typeof mod.sendNotify !== 'function') {
    throw new DigestError(`推送模块没有导出 sendNotify：${target}`, 5)
  }
  return (title, html) => mod.sendNotify(title, html)
}

async function main (argv = process.argv.slice(2), env = process.env) {
  try {
    const result = await run({ argv }, { env })
    return result.exitCode
  } catch (err) {
    const code = err instanceof DigestError ? err.exitCode : 1
    const message = err && err.message ? err.message : String(err)
    process.stderr.write(`xbk-digest 失败（退出码 ${code}）：${message}\n`)
    return code
  }
}

if (require.main === module) {
  // 管道被提前关闭（例如 `| head`）不是失败：忽略 stdout 的 EPIPE，
  // 否则 node 会以未捕获 'error' 事件退出并打印堆栈。
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(0)
    throw err
  })
  main().then((code) => { process.exitCode = code })
}

module.exports = {
  MAX_CONTENT_BYTES,
  DigestError,
  shanghaiDate,
  addDays,
  isYmd,
  hmOf,
  safeText,
  truncateChars,
  countChars,
  normCompare,
  stripDuplicateTitle,
  shortCat,
  prettyTitle,
  normalizeBody,
  absoluteUrl,
  normalizeItem,
  dedupeItems,
  sortItems,
  renderItem,
  chunkHeader,
  chunkFooter,
  buildChunkHtml,
  ensureSingleFits,
  packLayout,
  packChunks,
  spanOf,
  resolveSendInterval,
  parseArgs,
  resolveToken,
  fetchRange,
  fetchLast,
  run,
  loadSender,
  main,
  USAGE
}
