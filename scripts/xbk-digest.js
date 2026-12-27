#!/usr/bin/env node
'use strict'
/* eslint no-control-regex: off */ // 清洗标题/正文里的控制字符（\u0000-\u001f、\u007f）是有意为之
// ============================================================
// 线报时段汇总推送（xbk-digest）
// ============================================================
// 用途：把「今天 / 昨天 / 最近 N 条 / 任意起止日期」已经推送过的线报整理成手机可读的汇总消息
// （整批塞得进 1 条就 1 条；超过 WxPusher 的 65,535 字节或 40,000 字符上限按整条切分多条）发给 WxPusher。
// 数据只来自控制台消息列表接口（`GET /api/messages`，已剔除被过滤条目），不抓源站、不绕过过滤器。
//
// 设计口径（与需求文档一一对应，2026-12-07 改）：
//   1. 一条优先：整批完整渲染能塞进 1 条就发 1 条；超过任一上限（字节 65,535 / 字符 40,000）
//      按「整条」切分多条，标题与页尾写「第 k/n 条消息」，不压缩正文、不隐藏原文入口、
//      不省略分类、不丢条目。
//   2. 每条完整：HH:MM 时间、可点击标题、价格（有则显示）、分类、正文、可见原文链接。
//   3. 唯一截断：只有「单个条目 + 它所在消息的页头/页尾」自身就超限时，才截断这一条的正文
//      并注明「正文过长已截断」；没有降级档（正文压缩档 / 紧凑档 / 省略分类档都不存在）。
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
// v3.562：每斤价解析器（纯函数，无 IO）。只在 computed 时显示在标题下一行。
const PerJin = require('./xbk-per-jin')

// WxPusher 单条 content 的硬上限（UTF-8 字节）。分条时主动留 512B 余量：
// 上限是硬拒绝线，贴线构造一旦上游清洗/追加字符就会整条被拒（审查 N7）。
const MAX_CONTENT_BYTES = 65535
const PACK_MARGIN_BYTES = 512
const PACK_LIMIT = MAX_CONTENT_BYTES - PACK_MARGIN_BYTES
// WxPusher 还限制 content **原文字符数** ≤ 40,000（业务码 1001，不创建任务）：
// 官方文档 https://wxpusher.zjiecode.com/docs/api-reference.html 与 GitHub 官方仓库都写明
// 「content 内容，最大长度 40000」。字符数按 UTF-16 码元计（与 Java String.length() 同口径，
// emoji 以代理对算 2），实测字符/字节比约 0.85（今天 83 条 39,914 字符 / 47,031 字节）——
// 即 40,000 字符 ≈ 47.2KB，远低于 65,535 字节，只按字节分条会贴线甚至超限被拒。
// 因此分条同时受两个预算约束，取先到者为界；字符预算留 1,500 字符余量给服务端可能的
// 实体/换行转换变长（贴 40,000 构造同样会被拒）：
const MAX_CONTENT_CHARS = 40000
const PACK_MARGIN_CHARS = 1500
const CHAR_LIMIT = MAX_CONTENT_CHARS - PACK_MARGIN_CHARS
const MAX_PAGES = 500 // 控制台列表接口自身的上限（每页 20 条 ⇒ 10,000 条）
const PAGE_SIZE = 20
const FETCH_CONCURRENCY = 4
const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_CONSOLE = 'http://127.0.0.1:7777'
const TZ_OFFSET_MS = 8 * 3600 * 1000

// 多条发送之间的间隔：WxPusher 同一 appToken 短时间内连发会被限流，默认 5 秒一条
// （3 条消息约 10 秒发完）。可用 --send-interval 或 XBK_DIGEST_SEND_INTERVAL_MS 调整。
const DEFAULT_SEND_INTERVAL_MS = 5000
// DR1：发送成功后清理攒批队列遇到 batch.lock 被占用时的唯一一次重试间隔（拿不到就如实提示，不失败）。
const BATCH_REMOVE_RETRY_MS = 200

function byteLength (s) {
  return Buffer.byteLength(String(s), 'utf8')
}

// 「字符数」按 UTF-16 码元（String.length）计：WxPusher 服务端是 Java，String.length() 同为
// UTF-16 码元；emoji 两边都算 2。不要用 Array.from().length（码点数）——那会少算代理对，
// 贴着 40,000 构造时仍可能被拒。
function charLength (s) {
  return String(s).length
}

// 手机微信里的层级（全部走内联样式：推送出口实测原样保留 style 属性；<style> 会被
// sanitizeDecodedHtml 的主动标签清洗整段移除，所以不能用媒体查询）。
// 灰阶一律 color:inherit + opacity：黑字/白字由客户端主题决定，opacity 只是把层级压低，
// 白底（#fff 上的黑字）与深底（#191919 上的白字）实测复合对比度都 ≥6.1:1（审查 B5）：
//   meta .62 → 深底 7.39:1 / 白底 6.19:1；body .74 → 深底 9.98:1 / 白底 10.05:1；
//   link .68（v3.557 动作入口，压到正文 .74 之下）→ 深底 8.6:1 / 白底 7.7:1。
// 分隔线用固定 #949494：白底 3.0:1（旧 #e5e7eb 只有 1.24:1，等于看不见），
// 深底 5.8:1（旧 #e5e7eb 是 14.2:1 的刺眼白线）；单一内联色无法同时满足两套主题，
// 这是取「白底可见、深底不刺眼」的折中。
// 价格不再用固定橙 #d9480f：白底 4.30:1、深底 4.09:1，都低于 4.5:1（审查 B1 复审 3c）。
// 改为 color:inherit + 600 字重：两套底色都等于正文级对比度（白底黑字 21:1 / 深底白字 17:1），
// 靠字重和保留的「¥」符号区分层级；white-space:nowrap 只保证价格自身不拆行。
const STYLE = {
  meta: 'color:inherit;opacity:.62;font-size:12px',
  // v3.557：标题字号写死，不再继承客户端正文基准（16px/24px = iOS/微信常用正文口径）。
  // 不写时标题跟客户端 `line-height:1.5` 走，同一份 HTML 在不同客户端会差 2–4px。
  title: 'color:inherit;text-decoration:none;font-size:16px;line-height:24px',
  price: 'color:inherit;font-weight:600;font-size:12px;white-space:nowrap',
  body: 'color:inherit;opacity:.74;font-size:14px',
  // v3.557：「打开原文」是每条唯一的动作入口。v3.556 只改了字号，复核实测可点区域仍只有
  // 64×16px——微信里 `<a>` 的 line-height/padding 只有显式 inline-block 才吃得到，且上下
  // 各 10px 的 padding 会把整行撑到 40px、在条目与分隔线之间留出一段空行。
  // 现方案：line-height 21 + 上下 padding 11 ⇒ 触控高度 43px（≥40px），左侧 16px 把手指
  // 往正文方向引；再用 margin:-11px 0 抵掉 padding 的排版高度 ⇒ 视觉行高仍是 21px，
  // 不撑高条目、也不在链接下方留空。opacity .68 略低于正文 .74：动作入口不该比正文更重。
  link: 'color:inherit;opacity:.68;font-size:14px;font-weight:600;display:inline-block;padding:11px 0 11px 16px;margin:-11px 0;line-height:21px;white-space:nowrap;text-decoration:none',
  // v3.563：每斤价独立一行（标题下、正文前）。固定色不可能同时满足白底与 #191919 深底
  // ≥4.5:1（白底要求相对亮度 ≤0.183，深底要求 ≥0.215，数学上无交集），因此用 CSS
  // light-dark() 给两套主题各一个红：白底 #b31414（6.94:1），深底 #ff8a80（7.70:1）。
  // 不支持的客户端会丢弃整条 color 声明、回退为继承色（仍是高对比），不会被读成低对比红。
  perJin: 'color-scheme:light dark;color:light-dark(#b31414,#ff8a80);font-size:14px;font-weight:600',
  notice: 'color:inherit;font-weight:600;font-size:12px',
  rule: 'border:none;border-top:1px solid #949494;margin:12px 0'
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

// 毫秒时刻 → 上海时区的「点」{ date: YYYY-MM-DD, hm: HH:MM }。
// 与 shanghaiDate 同口径（固定 UTC+8 偏移，不看宿主 TZ）：攒批页头要按**入库时间**排版，
// 入库时间是毫秒，而 spanOfRange 拿到的是条目里已算好的 date/hm，两者必须归成同一种点。
// 「有限但超出 Date 范围」的时间戳（如 2^53）new Date 仍是 Invalid，UTC getter 全返回 NaN，
// 硬排版会写出 `NaN-NaN-NaN NaN:NaN`。这类时刻一律返回 null，由 spanText / 调用方回退到占位符。
function pointOfMs (ms) {
  const t = new Date(ms + TZ_OFFSET_MS)
  if (!Number.isFinite(t.getTime())) return null
  return {
    date: `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`,
    hm: `${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}`
  }
}

// 跨度排版只此一份：同日 `HH:MM – HH:MM`，跨天两侧都带 `YYYY-MM-DD`。
// 任一「点」不可解析（缺时刻/超范围）时写 `—`：宁可少信息，不能把 NaN 端上手机。
function spanText (from, to) {
  if (!from || !to) return '—'
  return from.date !== to.date
    ? `${from.date} ${from.hm} – ${to.date} ${to.hm}`
    : `${from.hm} – ${to.hm}`
}

// 纯函数：按两个毫秒时刻出跨度文案（攒批页头用入库时间，不会再被源站回填的旧发布时间拉成几天前）。
// 天数/时区全部由 UTC+8 偏移推导，测试可在 TZ=UTC 下直接断言。
function spanOfMs (fromMs, toMs) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return '—'
  return spanText(pointOfMs(fromMs), pointOfMs(toMs))
}

// 解析 YYYY-MM-DD：格式错与「日历上不存在」分开报（审查 N6：2026-02-30 曾报成格式非法）。
function parseYmd (ymd) {
  const s = String(ymd === null || ymd === undefined ? '' : ymd)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) throw new DigestError(`日期格式非法：${s}（应为 YYYY-MM-DD）`, 2)
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const dt = new Date(Date.UTC(year, month - 1, day))
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new DigestError(`日期不存在：${s}（该日期不在日历上）`, 2)
  }
  return { year, month, day }
}

// 在 YYYY-MM-DD 上加减天数（纯日历运算，跨月/跨年安全）。
function addDays (ymd, delta) {
  const { year, month, day } = parseYmd(ymd)
  const next = new Date(Date.UTC(year, month - 1, day) + delta * 86400000)
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

function isYmd (s) {
  try {
    parseYmd(s)
    return true
  } catch (e) {
    return false
  }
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
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

// 只解一轮 HTML 实体：真实正文里出现过「＆gt;」（先全角化再解码就晚了，审查 N1）。
// 刻意不递归：`&amp;lt;` 解成 `&lt;` 文本，而不是继续变成 `<`。
function decodeEntitiesOnce (value) {
  return String(value === null || value === undefined ? '' : value).replace(
    /&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (m, code) => {
      if (code[0] === '#') {
        const hex = code[1] === 'x' || code[1] === 'X'
        const num = Number.parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10)
        return Number.isFinite(num) && num > 0 && num <= 0x10ffff ? String.fromCodePoint(num) : m
      }
      const hit = NAMED_ENTITIES[code.toLowerCase()]
      return hit === undefined ? m : hit
    }
  )
}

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

// 比较用的归一：去掉空白与 Unicode 标点，统一小写。**不剥符号**：emoji 属于 \p{S}，
// 剥掉会让「🐟上可以…」这类标题在逐码点比较时错位（审查 N3：去重失效/误隐藏）。
function normCompare (s) {
  return String(s === null || s === undefined ? '' : s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, '')
}

// 正文开头若是标题的重复，剥掉重复前缀；剥完为空则整段正文不再显示。
// 按 Unicode 码点前进（代理对算一个字符），逐码点累积到归一值等于标题为止。
// 只在标题归一后 ≥6 字时启用：太短的标题（如「好价」）会把正文里正常的开头误当重复。
function stripDuplicateTitle (title, body) {
  const nt = normCompare(title)
  const text = String(body === null || body === undefined ? '' : body)
  if (!nt || !text) return text
  // 完全相等：无论标题多短都整段省略（短标题的正文重复同样刺眼）。
  if (normCompare(text) === nt) return ''
  if (countChars(nt) < 6) return text
  if (!normCompare(text).startsWith(nt)) return text
  let consumed = ''
  for (const ch of Array.from(text)) {
    consumed += ch
    const norm = normCompare(consumed)
    if (norm === nt) {
      return text.slice(consumed.length).replace(/^[\s，,。.：:；;、!！?？~～…—–-]+/, '').trim()
    }
    if (norm.length > nt.length || !nt.startsWith(norm)) return text
  }
  return text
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

// 行尾空白（空格/制表）按字符剥：不用 `/[ \t]+$/`，SonarCloud S8786 把「量词紧跟终止符」
// 的形态判成超线性回溯，逐字符扫描代价确定 O(n) 且行为一致。
function trimLineEnd (line) {
  let end = line.length
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1
  return line.slice(0, end)
}

// 去掉尾部斜杠（同 S8786 口径：不用 `/\/+$/`）。
function trimTrailingSlashes (value) {
  const s = String(value === null || value === undefined ? '' : value)
  let end = s.length
  while (end > 0 && s[end - 1] === '/') end -= 1
  return s.slice(0, end)
}

// 正文归一：先解一轮实体（否则 `&gt;` 会被全角化成 `＆gt;`），再折叠多余空行、去首尾空白。
function normalizeBody (value) {
  const src = decodeEntitiesOnce(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const kept = []
  let blankRun = 0
  for (const line of src.split('\n')) {
    const trimmed = trimLineEnd(line)
    if (trimmed === '') {
      blankRun += 1
      if (blankRun > 1) continue // 连续空行只留一行（等价旧 /\n{3,}/g → '\n\n'）
    } else {
      blankRun = 0
    }
    kept.push(trimmed)
  }
  return kept.join('\n').trim()
}

// CJK（含中文标点/假名/谚文范围里的汉字区）：参数墙判据里算「人读字符」占比用。
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g

// 「不是给人读的正文」：纯 URL、小程序路径、query 参数墙、无空格长串（审查 B4）。
// 这些内容在 390px 下会折 12 行、把消息撑成参数墙，替换成一句提示 + 保留「打开原文」入口。
// 参数墙按**参数密度**判，不能只看「有没有中文」：真实样本 id 7681364 是 388 字的
// `appid=…&kid=…&share_key=… 爱消除新人3`，尾部只有 5 个中文字（1.3%）、23 个 `=&?`、
// 2 个空格分词——旧实现「含任意中文即散文」把它原样当正文（390px 下 11 行）。
// 判据：参数密度高 + CJK 占比 <10% + 几乎没有自然分词（≤4 个词）。
// 反例都被这条挡住：400+ 字中文长文 CJK 占比 >90%；英文技术说明词数远大于 4。
function isNonProseBody (value) {
  const s = String(value === null || value === undefined ? '' : value).trim()
  if (!s) return false
  if (/^(?:#?小程序:\/\/|https?:\/\/)\S+$/i.test(s)) return true
  const cjk = (s.match(CJK_RE) || []).length
  const hasCjk = cjk > 0
  const params = (s.match(/[=&?]/g) || []).length
  const words = s.split(/\s+/).filter(Boolean).length
  // 参数墙：参数密度高 + 基本没有自然分词（真实 388 字样本 2 个词；夹空格的参数墙 5 个词）。
  // 英文技术说明即使带少量 `=&?` 也有十几个词，不会被这条误判。
  if (s.length >= 120 && params >= 6 && cjk / s.length < 0.1 && words <= 8) return true
  // 无中文分支：只拦真正的参数串——词数 ≤4，或参数型 token 占多数，或元字符密度高。
  // 自然语言英文（7~8 个词里只有 1 个带 `=&?` 的 URL token、元字符占比 <8%）不拦；
  // 反例：`The endpoint /api/... returns the newest items.` 旧判 true（75 字/7 词/6 个 =&?）。
  if (!hasCjk) {
    const metaTokens = s.split(/\s+/).filter(Boolean).filter((t) => /[=&?]/.test(t)).length
    const metaHeavy = metaTokens >= 3 && metaTokens / words >= 0.5
    if (s.length >= 60 && params >= 3 &&
      (words <= 4 || metaHeavy || (words <= 8 && params / s.length >= 0.12))) return true
  }
  if (!hasCjk && !/\s/.test(s) && s.length >= 60) {
    // 单行无空格长串：query/参数、路径、base64 风格 token
    if (/[=&?%]/.test(s) || (s.match(/\//g) || []).length >= 2 || /^[A-Za-z0-9+/=_-]{60,}$/.test(s)) return true
  }
  if (s.includes('\n')) {
    const lines = s.split('\n').map((line) => line.trim()).filter(Boolean)
    if (lines.length >= 2 && lines.every((line) => line.length >= 8 && !/[\u3400-\u9fff]/.test(line) && /[=&/?]/.test(line))) {
      return true
    }
  }
  return false
}

// URL 只接受 http(s)；相对路径拼 baseUrl。属性值里的引号/尖括号/反引号一律百分号编码，
// 并且**任何 HTML 实体形态的片段都整条拒绝**：推送出口会 `decodeHtmlEntities` 再
// `sanitizeDecodedHtml`，`&quot;` 解码成裸引号会截断 href、注入 style/伪造标签（审查 C1）。
// 只把 `&amp;` 还原成参数分隔符 `&`，其余 `&...;` 一律视为不可信。
function absoluteUrl (raw, baseUrl) {
  let s = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!s) return ''
  s = s.replace(/[\u0000-\u0020\u007f]/g, '').replace(/&amp;/gi, '&')
  if (/&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/.test(s)) return ''
  if (s.startsWith('//')) return '' // 协议相对 URL 会换域，直接丢弃
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    if (!/^https?:\/\//i.test(s)) return '' // javascript: / data: 等一律丢弃
  } else {
    const base = trimTrailingSlashes(baseUrl)
    s = base + (s.startsWith('/') ? '' : '/') + s
  }
  // 拼完再验一次协议：baseUrl 被改成 `javascript:`/`data:` 时拼出的相对链接也必须整条丢弃
  // （预览 HTML 与真发走同一条渲染路径，审查 4b）。
  if (!/^https?:\/\//i.test(s)) return ''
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
  const rawContent = normalizeBody(raw.content !== undefined && raw.content !== null ? raw.content : raw.content_html) // nosemgrep（normalizeBody 只做纯文本归一，不拼 HTML）
  const body = stripDuplicateTitle(title, rawContent)
  const rawCat = String(raw.catename === undefined || raw.catename === null ? '' : raw.catename)
  return {
    id,
    key: id || `${url}|${date}|${String(raw.shorttime || '')}|${title}`,
    title,
    body,
    nonProse: isNonProseBody(body),
    price: priceText(raw.price),
    cat: shortCat(raw.catename),
    // v3.562：原始来源分类（如“好单线报-食品饮料-京东”）。每斤价只对食品饮料来源展示，
    // 渲染侧按此前缀做门槛；normalizeItem 的既有字段（cat）与用法不变。
    catename: rawCat,
    // v3.563：用去标题前缀前的原始正文算每斤价，避免解析器依赖的“标题前缀里的件数/单件价”
    // 被 stripDuplicateTitle 吃掉；结果随归一化条目保存，截断/分条只展示不重算。
    perJinText: computePerJinText(title, rawContent, rawCat),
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
// 内容完整优先：整批能塞进 1 条就 1 条；超过 65,535 字节就按整条切分（第 k/n 条消息）。
// 不压缩正文、不隐藏「打开原文 ›」、不省略分类、不丢条目。唯一例外是「单个条目 +
// 它实际所在消息的页头/页尾」就放不下——此时只截断这一条的正文并注明，其他条目一律完整。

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
  // v3.557：有无链接都走同一份 STYLE.title——字号是排版契约，不能「有 href 才 16px」。
  if (!item.url) return `<b style="${STYLE.title}">${display}</b>`
  return `<a href="${item.url}" style="${STYLE.title}"><b>${display}</b></a>`
}

// 标题里的数字只有落在「价格上下文」里才算同一个金额（审查 B1 复审 3b）：
// 数字前后紧邻 ¥/元/块/圆/亓/円，或紧跟在价格标签（到手价/券后/包邮价/折后…）之后。
// 「2件起」「500+ 件」「满 99 减 20」里的数字是数量/门槛，不是价格——不能据此把真价格吞掉；
// 判断口径取「宁可多显一次价格，也不漏价」。
// 写成字面量而不是 `new RegExp([…].join('|'))`：后者被 Codacy 的
// dos-non-literal-regexp 判「非字面量构造函数」（纯语法判定，看不到片段全是常量）。
// 三条分支顺序保持不变、各带一个捕获组（m[1]/m[2]/m[3]）；分支三的「空白 + 可选冒号 +
// 空白」写成 `(?:\s*[:：])?\s*` 而不是 `\s*[:：]?\s*`，避免相邻可空量词被 S8786 判超线性。
const PRICE_CONTEXT_RE = /(?:[¥￥]\s*(\d+(?:\.\d+)?))|(?:(\d+(?:\.\d+)?)\s*(?:元|块钱|块|圆|亓|円))|(?:(?:到手价|券后价?|包邮价|折后价?|秒杀价|活动价|售价|价格|价)(?:\s*[:：])?\s*(\d+(?:\.\d+)?))/g

function titlePriceAmounts (title) {
  const text = String(title === null || title === undefined ? '' : title)
  const out = []
  PRICE_CONTEXT_RE.lastIndex = 0
  let m
  while ((m = PRICE_CONTEXT_RE.exec(text)) !== null) {
    const raw = m[1] || m[2] || m[3]
    if (raw) out.push(Number(raw))
  }
  return out
}

function titleHasPrice (title, price) {
  if (!price) return false
  const want = Number(price)
  if (!Number.isFinite(want)) return false
  return titlePriceAmounts(title).some((n) => n === want)
}

// 价格并入元信息行（`08:03 · 分类 · ¥9.9`），不再无条件 `<br>` 独占一行（审查 B1 复审 3a）：
// 旧实现把价格顶到标题下方单独成行，3 行长标题下只剩一个「¥9.9」孤行。
// 价格自身 nowrap（不拆成「¥」+「9.9」），与元信息同一行随自然换行；整条最多出现一次。
function priceHtml (item) {
  if (!item.price || titleHasPrice(item.title, item.price)) return ''
  return `<span style="${STYLE.price}"> · ¥${safeText(item.price)}</span>`
}

function metaHtml (item) {
  const bits = [item.hm]
  if (item.cat) bits.push(safeText(item.cat))
  // v3.556：源站回填的旧帖（发布时间比入库早 2 小时以上）在这里补一句「源站标 MM-DD HH:MM」。
  // 标注由攒批入口按 entry.addedAt 与 digest.ts 算好（sourceStaleAt），日汇总条目没有该字段。
  if (Number.isFinite(item.sourceStaleAt) && item.sourceStaleAt > 0) {
    bits.push(`源站标 ${sourceStaleLabel(item.sourceStaleAt)}`)
  }
  return `<span style="${STYLE.meta}">${bits.join(' · ')}</span>${priceHtml(item)}`
}

function noteBlock (note) {
  return note ? `<br><span style="${STYLE.notice}">（${safeText(note)}）</span>` : ''
}

// v3.562：每斤价（元/500g）。解析器只在有把握（computed）时返回数值，其余（skip / 异常）
// 一律返回空串——拿不准宁可不显示，绝不能推一个算错的价格。只输出数字，不参与 HTML 拼接。
// 范围门槛（v3.568）：按 catename 顶层大类判定——catename 形如「频道-大类(|大类)-平台」，
// 少于 3 段视为无效（保持「好单线报-食品饮料」这类两段串不显示）；取第 2 段按「|」拆成顶层大类
// 集合：含「食品饮料」即放行（不限频道：好单线报/微博线报等）；否则含「更多」仍须标题/正文命中
// 食品词才放行；其余（生活服务/家居日用/电脑数码/酷安/超话等）一律拒绝。只做 split 与精确比较。
// 2026-12-24：源站把部分食品归到“更多”（如 7862715 牛胸肋条，解析成功 35.955 元/斤），
// 允许“更多”来源显示；非食品标题仍由解析器 skip。
// 缓存只在同一对象且 title/body/catename 未变时命中；ensureSingleFits 的截断副本是每次新建的
// 对象，不走缓存，而是通过 perJinText 显式携带原条目的每斤价（截断只影响展示，不重算价格）。
const perJinCache = new WeakMap()
// “更多”是混合来源：只有标题/正文出现明确食品词才放行，避免洗衣液等非食品因标题带重量而误显示。
const PER_JIN_MORE_FOOD_RE = /(?:食|吃|牛|羊|猪|鸡|鸭|鹅|鱼|虾|蟹|肉|蛋|奶|乳|米|面|油|茶|咖啡|果|蔬|菜|豆|坚果|零食|饼|糕|糖|酱|醋|盐|酒|饮料|蜂蜜|麦片|速食|火锅|螺蛳|肠|丸|粽|月饼|奶酪|黄油|酸奶|罐头|海苔|紫菜|菌|菇|枣|粮|调味|矿泉水|饮用水|苏打水|可乐|雪碧|方便面|自热|卤|烤|炸|冻|饺|馒|粉)/

function perJinEligible (item) {
  if (typeof item.catename !== 'string') return false
  const segs = item.catename.split('-')
  if (segs.length < 3) return false
  const cats = segs[1].split('|')
  if (cats.includes('食品饮料')) return true
  if (!cats.includes('更多')) return false
  return PER_JIN_MORE_FOOD_RE.test(`${item.title || ''} ${item.body || item.content || ''}`)
}

function computePerJinText (title, content, catename) {
  if (!perJinEligible({ catename, title, body: content })) return ''
  try {
    const res = PerJin.evaluate({ title, content })
    const amount = res && res.status === 'computed' ? Number(res.yuan_per_jin) : Number.NaN
    if (!Number.isFinite(amount) || amount <= 0) return ''
    const value = amount.toFixed(2)
    return value === '0.00' ? '' : value
  } catch (e) {
    return ''
  }
}

function perJinValue (item) {
  try {
    if (!item || typeof item !== 'object') return ''
    // 截断副本：原条目的计算结果已算好并携带过来，绝不用截断后的 title/body 重算。
    // 只接受严格的两位小数（本地状态被写坏/注入 HTML 时直接丢弃，不拼进 HTML）。
    // v3.565：旧队列条目可能存的是 perJinText:''（升级前未纳入“更多”），空值不能当终值，
    // 继续走下面的计算；非空值仍是终值（含截断副本与 skip）。
    if (typeof item.perJinText === 'string' && item.perJinText) {
      return /^\d+\.\d{2}$/.test(item.perJinText) ? item.perJinText : ''
    }
    if (!perJinEligible(item)) return ''
    const title = item.title
    const body = item.body
    const catename = item.catename
    const cached = perJinCache.get(item)
    if (cached && cached.title === title && cached.body === body && cached.catename === catename) return cached.value
    const value = computePerJinText(title, body, catename)
    perJinCache.set(item, { title, body, catename, value })
    return value
  } catch (e) {
    return ''
  }
}

function perJinHtml (item) {
  const value = perJinValue(item)
  return value ? `<br><span style="${STYLE.perJin}">≈${value}元/斤</span>` : ''
}

// 完整卡片：时间/分类/价格一行 → 加粗可点标题 → 正文 → 原文入口。
// 任何条数都不降级；正文是参数墙/链接时只换成一句提示，原文入口照旧（审查 B4）。
// v3.557：原文入口右对齐、热区 43px（样式在 STYLE.link，负 margin 抵掉 padding 的排版高度）。
// 这里是块级 div，自己换行，所以条目内部不加 <br>；条目后也不加——分隔线的空行在 buildChunkHtml 统一处理。
function renderItem (item) {
  const bodyHtml = item.nonProse
    ? `<br><span style="${STYLE.notice}">（正文为链接参数，点「打开原文」查看）</span>`
    : (item.body ? `<br><span style="${STYLE.body}">${safeText(item.body).replace(/\n/g, '<br>')}</span>` : '')
  const linkRow = item.url ? `<div style="text-align:right"><a href="${item.url}" style="${STYLE.link}">打开原文 ›</a></div>` : ''
  return `${metaHtml(item)}<br>${titleHtml(item)}${perJinHtml(item)}${bodyHtml}${linkRow}${noteBlock(item.note)}` // nosemgrep（各段由 safeText/受控模板转义，跨函数污点误报）
}

// 页头：本条条数 + 本条时间范围，再给「第 k/n 条消息」与总量/总范围（审查 B2）。
// 单条消息不带 k/n（避免把「1/1 条消息」写得像只有 1 条线报）。
function chunkHeader (meta) {
  const multi = meta.count > 1
  // v3.553：窗口聚合（snapshot）用「本段 N 条 · 起止」，不再拿条目自己的发布时间拼成一个
  // 看起来像「共 1 条 · 09:03 – 09:03」的假范围（审查可见面 #1）。日汇总/整点保持原样。
  // v3.558（评审）：起止必须是**实际**跨度（`chunkSpan`/`span`，按入库时间算），不能写
  // `snapshot.label`——那是计划窗口（如「09:57–09:59」），快照延迟/补发时和内容对不上。
  // 计划窗口仍留在标题里（「线报快照 · 09:57–09:59 · N 条」），页头只负责「这一段实际是哪几分钟」。
  let local
  if (meta.snapshot) {
    local = multi
      ? `本条 ${meta.chunkTotal} 条 · 本段共 ${meta.total} 条 · ${safeText(meta.chunkSpan || meta.span)}`
      : `本段 ${meta.total} 条 · ${safeText(meta.span)}`
  } else {
    local = multi
      ? `本条 ${meta.chunkTotal} 条 · ${safeText(meta.chunkSpan)}`
      : `共 ${meta.total} 条 · ${safeText(meta.span)}`
  }
  // 390px 下把「第 k/n 条消息 + 总量」另起一行：一行塞不下会把时间范围从连字符处劈开。
  const tail = multi
    ? `<br>（第 ${meta.index}/${meta.count} 条消息，共 ${meta.total} 条线报 · ${safeText(meta.span)}）`
    : '（北京时间）'
  return `<b>${safeText(meta.title)}</b><br>` +
    `<span style="${STYLE.meta}">${local}${tail}</span>`
}

// 页脚：明确「条消息」与「条线报」是两个量，并写清后面还有几条（审查 B3）。
function chunkFooter (meta) {
  if (meta.count <= 1) return ''
  const tail = meta.index === meta.count ? ' · 完' : `；后面还有 ${meta.count - meta.index} 条`
  return `<span style="${STYLE.meta}">（第 ${meta.index}/${meta.count} 条消息 · 本条 ${meta.chunkTotal} 条，共 ${meta.total} 条线报${tail}）</span>`
}

const CHUNK_RULE = `<hr style="${STYLE.rule}">`
const CHUNK_RULE_BYTES = Buffer.byteLength(CHUNK_RULE, 'utf8')
const CHUNK_RULE_CHARS = charLength(CHUNK_RULE)
const JOIN_BYTES = 4 // '<br>'
const JOIN_CHARS = 4 // '<br>'

function buildChunkHtml (items, meta) {
  // v3.557：条目与分隔线之间不再塞 `<br>`——`<hr>` 是块级元素，自己就换行。旧拼接是
  // `…</div><br><hr><br>…`：条目底部先空一整行（手机上约 40px 空洞），分隔线上下还不对称
  // （上面 2px、下面 42px）。现在只靠 hr 自身的 margin:12px 分段，上下各约 12px。
  // 页头/正文/页脚之间的 `<br>` 是行内换行，必须保留。
  let html = chunkHeader(meta)
  items.forEach((item, i) => {
    // 首条之前是行内换行（页头和元信息在同一段流里）；其余条目之前是块级分隔线，不带 <br>。
    html += (i === 0 ? '<br>' : CHUNK_RULE) + renderItem(item)
  })
  const footer = chunkFooter(meta)
  if (footer) html += '<br>' + footer
  return html
}

// 页头+页脚占用的字节/字符（含页头与首条、末条与页脚之间的 <br>）：
// 分条预算必须按「该条实际所在消息」的页头/页脚算，不能按 1/1 页头算（审查 A1）。
function chunkOverheadPair (meta, index, count, chunkTotal, chunkSpan) {
  const m = { ...meta, index, count, chunkTotal, chunkSpan }
  const header = chunkHeader(m)
  const footer = chunkFooter(m)
  return {
    bytes: byteLength(header) + (footer ? 2 * JOIN_BYTES + byteLength(footer) : JOIN_BYTES),
    chars: charLength(header) + (footer ? 2 * JOIN_CHARS + charLength(footer) : JOIN_CHARS)
  }
}

function chunkOverhead (meta, index, count, chunkTotal, chunkSpan) {
  return chunkOverheadPair(meta, index, count, chunkTotal, chunkSpan).bytes
}

function chunkOverheadChars (meta, index, count, chunkTotal, chunkSpan) {
  return chunkOverheadPair(meta, index, count, chunkTotal, chunkSpan).chars
}

// 单个条目在**任何**消息里都放得下所需的页头/页脚占用（审查 A 复审必修 1）。
// 旧实现用 999/999 估最坏页头，恰好把 `index === count` 算成末条，页脚是短的「 · 完」；
// 而真实非末条页脚是「；后面还有 j 条」，长 11B ⇒ 每条按 999/999 截到 65,027（超预算 4B）。
// 现在按「本批条目总数」这一真实上界算，并显式取「非末条页脚」与「末条页脚 + 更长序号」的较大者。
// 字节与字符各自取最宽形态：两者可能不来自同一个页脚（中文页脚字符少但字节多），
// 各取最大值对双预算都是保守上界。
function worstChunkOverheadPair (meta, maxCount) {
  const n = Math.max(1, Math.min(Number(maxCount) || 1, 999999))
  const first = { ...meta, index: 1, count: n, chunkTotal: n, chunkSpan: meta.span }
  const last = { ...first, index: n }
  const a = chunkOverheadPair(first, first.index, first.count, first.chunkTotal, first.chunkSpan)
  const b = chunkOverheadPair(last, last.index, last.count, last.chunkTotal, last.chunkSpan)
  return { bytes: Math.max(a.bytes, b.bytes), chars: Math.max(a.chars, b.chars) }
}

function worstChunkOverhead (meta, maxCount) {
  return worstChunkOverheadPair(meta, maxCount).bytes
}

function worstChunkOverheadChars (meta, maxCount) {
  return worstChunkOverheadPair(meta, maxCount).chars
}

// 双预算：字节（UTF-8）+ 字符（UTF-16 码元）。第三个参数兼容旧调用（只给一个数字 = 字节上限），
// 也接受 { bytes, chars }。
function normalizeLimits (limits) {
  if (limits && typeof limits === 'object') {
    return {
      bytes: Number.isFinite(limits.bytes) ? limits.bytes : PACK_LIMIT,
      chars: Number.isFinite(limits.chars) ? limits.chars : CHAR_LIMIT
    }
  }
  return { bytes: Number.isFinite(limits) ? limits : PACK_LIMIT, chars: CHAR_LIMIT }
}

// 「单个条目自身 + 所在消息页头/页脚」就超限时才走的极端分支：先压正文，正文压到 0
// 仍不行再压标题，两者都注明原因；除此之外任何情况都不截断。
// pos 是该条实际会落在的消息位置（index/count/chunkSpan）；不传时按 1/1 估算。
// overhead 显式给出时直接用它做预算（传「任何消息里都够用」的上界＝最保守的截断口径）。
// 双预算下「放得下」= 字节 ≤ 剩余字节预算 **且** 字符 ≤ 剩余字符预算；两个判据都随正文
// 长度单调，二分仍然成立。
function ensureSingleFits (item, meta, limits, pos, overhead) {
  const lim = normalizeLimits(limits)
  const m = {
    ...meta,
    index: pos && pos.index ? pos.index : 1,
    count: pos && pos.count ? pos.count : 1,
    chunkTotal: pos && pos.chunkTotal !== undefined ? pos.chunkTotal : 1,
    chunkSpan: pos && pos.chunkSpan !== undefined ? pos.chunkSpan : (meta.span || '—')
  }
  const pair = overhead && typeof overhead === 'object'
    ? overhead
    : {
        bytes: overhead !== undefined ? overhead : chunkOverhead(m, m.index, m.count, m.chunkTotal, m.chunkSpan),
        chars: chunkOverheadChars(m, m.index, m.count, m.chunkTotal, m.chunkSpan)
      }
  const budget = { bytes: lim.bytes - pair.bytes, chars: lim.chars - pair.chars }
  // v3.562：截断只影响展示——先用原条目的 title/body 算出每斤价并随副本携带，
  // 否则标题/正文截断后重算可能变成另一个价格（30000 字标题丢掉“买一送一”即 18.92→37.84）。
  const pjText = perJinValue(item)
  const tag = (candidate) => (candidate.perJinText === pjText ? candidate : { ...candidate, perJinText: pjText })
  const fits = (candidate) => {
    const html = renderItem(tag(candidate)) // nosemgrep（tag 只复制条目对象，不引入原始 HTML）
    return byteLength(html) <= budget.bytes && charLength(html) <= budget.chars
  }
  if (fits(item)) return item
  const body = String(item.body || '')
  const bodyFits = (n) => fits(tag({ ...item, body: truncateChars(body, n), note: '正文过长已截断' }))
  if (bodyFits(0)) {
    let lo = 0
    let hi = countChars(body)
    let best = 0
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (bodyFits(mid)) { best = mid; lo = mid + 1 } else hi = mid - 1
    }
    return tag({ ...item, body: truncateChars(body, best), note: '正文过长已截断' })
  }
  const title = String(item.title || '')
  const titleFits = (n) => fits(tag({ ...item, title: truncateChars(title, n), body: '', note: '标题过长已截断' }))
  if (!titleFits(1)) {
    throw new DigestError(`单条内容即使截断标题仍超过上限（${lim.bytes} 字节 / ${lim.chars} 字符），无法构造消息`, 4)
  }
  let lo = 1
  let hi = countChars(title)
  let best = 1
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (titleFits(mid)) { best = mid; lo = mid + 1 } else hi = mid - 1
  }
  return tag({ ...item, title: truncateChars(title, best), body: '', note: '标题过长已截断' })
}

// 区间内的首末时间（items 已按时间升序）。只看首尾：多天 ⇔ 首尾日期不同。
// 条目的「时刻」优先取 addedAtMs（入库时间，攒批入口注入），否则用 date/hm（源站发布时间，日汇总）。
// 两种点走同一段 spanText 排版，所以「日汇总」与「攒批」的页头长得一模一样。
function spanPointOf (item) {
  const at = item && Number.isFinite(item.addedAtMs) ? item.addedAtMs : 0
  if (at > 0) return pointOfMs(at)
  return { date: String(item.date === null || item.date === undefined ? '' : item.date), hm: String(item.hm === null || item.hm === undefined ? '' : item.hm) }
}

// 端点比较键：两种「点」都归成 `YYYY-MM-DD HH:MM`（页头本来只排到分钟），字典序即时间序。
function spanKeyOf (item) {
  const p = spanPointOf(item)
  return p ? `${p.date} ${p.hm}` : ''
}

function spanOfRange (first, last) {
  if (!first || !last) return '—'
  return spanText(spanPointOf(first), spanPointOf(last))
}

// 「源站标 MM-DD HH:MM」：源站会把旧内容重贴并保留原发布时间，入库时间比它晚 2 小时以上时，
// 元信息行补这一句，让用户看懂这行时间是源站给的旧时间、不是刚入库的新线报。
// 不带年份（省字节；跨年旧帖靠正文/标题已能看出），非法时刻写 — 而不是 NaN。
function sourceStaleLabel (ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const p = pointOfMs(ms)
  if (!p) return '—'
  return `${p.date.slice(5)} ${p.hm}`
}

// 贪心装箱：按顺序把整条塞进当前消息，塞不下就收口开下一条（不重排、不拆条）。
// 每条字节/字符按「当前组真实的条数/时间范围」重算页头页脚，不用固定估计值。
// 双预算：字节先超或字符先超都算「塞不下」，取先到者为界。
function packLayout (rendered, meta, limits, countGuess) {
  const lim = normalizeLimits(limits)
  const layouts = []
  let cur = []
  let sumBytes = 0
  let sumChars = 0
  for (const entry of rendered) {
    if (cur.length === 0) {
      cur = [entry]
      sumBytes = entry.bytes
      sumChars = entry.chars
      continue
    }
    const index = layouts.length + 1
    const total = cur.length + 1
    const span = spanOfRange(cur[0].item, entry.item)
    const pair = chunkOverheadPair(meta, index, countGuess, total, span)
    // v3.557：条目与分隔线之间已无 `<br>`（hr 自己分段），每个追加条目只多一条分隔线；
    // 估计值必须同步，否则贪心装箱会提前收口（装不满）。
    const bytes = pair.bytes + sumBytes + entry.bytes +
      cur.length * CHUNK_RULE_BYTES
    const chars = pair.chars + sumChars + entry.chars +
      cur.length * CHUNK_RULE_CHARS
    if (bytes > lim.bytes || chars > lim.chars) {
      layouts.push(cur)
      cur = [entry]
      sumBytes = entry.bytes
      sumChars = entry.chars
    } else {
      cur.push(entry)
      sumBytes += entry.bytes
      sumChars += entry.chars
    }
  }
  if (cur.length) layouts.push(cur)
  return layouts
}

function packChunks (items, meta, limits) {
  const lim = normalizeLimits(limits)
  if (items.length === 0) {
    const m = { ...meta, index: 1, count: 1, chunkTotal: 0, chunkSpan: '—' }
    const html = buildChunkHtml([], m)
    return {
      count: 1,
      chunks: [{ index: 1, count: 1, items: [], html, bytes: byteLength(html), chars: charLength(html) }]
    }
  }
  // 先用「任何消息里都够用」的页头页脚上界截断超大条目：任何一条落到哪条消息里都不会超限。
  const worst = worstChunkOverheadPair(meta, items.length)
  const prepared = items.map((item) => ensureSingleFits(item, meta, lim, null, worst))
  const rendered = prepared.map((item) => {
    const html = renderItem(item)
    return { item, bytes: byteLength(html), chars: charLength(html) }
  })
  const buildChunks = (groups, total) => groups.map((group, i) => {
    const chunkItems = group.map((entry) => entry.item)
    const m = { ...meta, index: i + 1, count: total, chunkTotal: chunkItems.length, chunkSpan: spanOf(chunkItems) }
    const html = buildChunkHtml(chunkItems, m)
    return {
      index: i + 1,
      count: total,
      items: chunkItems,
      html,
      bytes: byteLength(html),
      chars: charLength(html)
    }
  })
  const solve = () => {
    let guess = 1
    let layout = []
    for (let round = 0; round < 8; round++) {
      layout = packLayout(rendered, meta, lim, guess)
      if (layout.length === guess) return layout
      guess = layout.length
    }
    throw new DigestError(`分条未收敛（估计 ${guess} 条，实际 ${layout.length} 条），拒绝构造不确定的消息`, 4)
  }
  let layout = solve()
  let count = layout.length
  let chunks = buildChunks(layout, count)
  // 安全网：**一轮修完所有超限条**，再重排、再复核，直到没有超限（审查 A 复审必修 1）。
  // 旧实现每轮只修 find() 找到的第一个超限条、且硬上限 4 轮：10 条同时贴线时永远修不完，
  // 整批 exit 4、0 条发出。现在每轮遍历全部超限条，轮数上限＝条目数（每条最多修一次即可收敛，
  // 给 2 倍余量），同一输入不会因为「谁排第一」而失败。双预算下字节或字符任一超限都算 bad。
  const maxRounds = Math.max(8, Math.min(2 * items.length + 4, 128))
  for (let round = 0; round < maxRounds; round++) {
    const bad = chunks.filter((chunk) => chunk.bytes > lim.bytes || chunk.chars > lim.chars)
    if (bad.length === 0) break
    for (const badChunk of bad) {
      if (badChunk.items.length !== 1) {
        throw new DigestError(`第 ${badChunk.index}/${badChunk.count} 条为 ${badChunk.bytes} 字节 / ${badChunk.chars} 字符且含 ${badChunk.items.length} 条，` +
          '无法在不拆条的前提下修复', 4)
      }
      const over = badChunk.items[0]
      // 用最保守的口径（任何消息的页头页脚都放得下）截断，重排后落到哪条都不会再超。
      const fixed = ensureSingleFits(over, meta, lim, null, worst)
      if (fixed === over) {
        throw new DigestError(`第 ${badChunk.index}/${badChunk.count} 条（条目 ${over.id || over.key || '?'}）为 ${badChunk.bytes} 字节 / ${badChunk.chars} 字符，` +
          `按最宽页头页脚截断后仍超限（${lim.bytes} 字节 / ${lim.chars} 字符）`, 4)
      }
      const at = rendered.findIndex((entry) => entry.item === over)
      if (at < 0) throw new DigestError('分条修复时找不到原始条目（内部状态不一致）', 4)
      const html = renderItem(fixed)
      rendered[at] = { item: fixed, bytes: byteLength(html), chars: charLength(html) }
    }
    layout = solve()
    count = layout.length
    chunks = buildChunks(layout, count)
  }
  verifyPack(chunks, items, lim)
  return { count, chunks }
}

// 不变量（任何输入都必须成立，违反即 exit 4 而不是静默少发/超发）：
//   ① 每条消息 ≤ limit：字节 ≤ 65,023（硬上限 65,535 留 512B 余量）**且**
//      字符 ≤ 38,500（WxPusher 硬上限 40,000 留 1,500 字符余量）；
//   ② Σ 各条条目数 == 选中总数（不丢条目、不重复发）；
//   ③ 同一条目只出现一次；
//   ④ 截断只落在「单条自身放不下」的那一条上：被截断的条目必须仍然在消息里且注明原因。
function verifyPack (chunks, items, limits) {
  const lim = normalizeLimits(limits)
  const total = chunks.reduce((sum, chunk) => sum + chunk.items.length, 0)
  if (total !== items.length) {
    throw new DigestError(`分条守恒校验失败：${total} 条 != 选中 ${items.length} 条`, 4)
  }
  const seen = new Set()
  for (const chunk of chunks) {
    const chunkChars = Number.isFinite(chunk.chars) ? chunk.chars : charLength(chunk.html)
    if (chunk.bytes > lim.bytes) {
      throw new DigestError(`分条后第 ${chunk.index}/${chunk.count} 条为 ${chunk.bytes} 字节，超过上限 ${lim.bytes}`, 4)
    }
    if (chunkChars > lim.chars) {
      throw new DigestError(`分条后第 ${chunk.index}/${chunk.count} 条为 ${chunkChars} 字符，超过上限 ${lim.chars}`, 4)
    }
    for (const item of chunk.items) {
      const key = item.id || item.key || `${item.title}|${item.ts}`
      if (seen.has(key)) throw new DigestError(`条目 ${key} 在分条结果里重复出现`, 4)
      seen.add(key)
    }
  }
  if (seen.size !== items.length) {
    throw new DigestError(`分条去重校验失败：${seen.size} 个唯一条目 != 选中 ${items.length} 条`, 4)
  }
  const truncated = chunks.reduce((sum, chunk) => sum + chunk.items.filter((item) => item.note).length, 0)
  if (truncated > items.length) {
    throw new DigestError(`截断条目数 ${truncated} 超过总条目数 ${items.length}`, 4)
  }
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

分条：内容完整优先。整批能塞进 1 条就发 1 条；超过 WxPusher 的 65,535 字节或 40,000 字符
      上限时按整条切分，页头与页尾标注「第 k/n 条消息」与本条条数，不压缩正文、不隐藏原文入口、
      不省略分类、不丢条目（需求 3.1/3.4）。分条预算：字节 ≤65,023（留 512B）、字符 ≤38,500
      （留 1,500 字符），先到者为界；唯一截断是单条自身+所在消息页头页尾超限并注明。

退出码：0 成功/预览 · 2 用法/令牌/日期不存在 · 3 控制台或抓取不完整 · 4 单条自身超限无法构造 · 5 推送失败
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
      parseYmd(raw) // 格式错=「格式非法」，日历上不存在=「日期不存在」（审查 N6）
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
    text = fs.readFileSync(file, 'utf8') // nosemgrep（CLI 工具：路径=XBK_CONSOLE_ENV 覆盖或本仓根固定 `.console.env`，只读）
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

// 控制台地址只接受 http/https（审查 4b）：`XBK_CONSOLE_URL=javascript:…` 既不该发请求，
// 也不该被拼进 href——预览 HTML 与真发是同一条渲染路径，被篡改成 javascript: 就是可点的注入。
function assertHttpUrl (value, origin, exitCode = 2) {
  const s = String(value === null || value === undefined ? '' : value).trim()
  if (!/^https?:\/\/[^\s]+$/i.test(s)) {
    throw new DigestError(`${origin} 必须是 http:// 或 https:// 地址（实际：${s || '(空)'}）`, exitCode)
  }
  return s
}

function makeGetJson (opts, env = process.env) {
  const baseUrl = trimTrailingSlashes(assertHttpUrl(env.XBK_CONSOLE_URL || DEFAULT_CONSOLE, '环境变量 XBK_CONSOLE_URL'))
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
      // worker 只收条目本身：index 仅用于回填有序结果，不传给回调（CodeQL js/superfluous-trailing-arguments
      // 指出唯一调用点的箭头函数只声明 1 个形参，多传一个实参是无效参数）。
      results[index] = await worker(list[index])
    }
  }
  const runners = []
  for (let i = 0; i < Math.min(limit, list.length); i++) runners.push(run())
  await Promise.all(runners)
  return results
}

// 原始条目去重键（与 fetchLast 同一口径）。
function rawKey (item, fallback) {
  const id = item && (item.id !== undefined && item.id !== null ? item.id : item.rowKey)
  return id === undefined || id === null || id === '' ? fallback : `id:${id}`
}

function uniqueRawCount (items) {
  const seen = new Set()
  items.forEach((item, i) => seen.add(rawKey(item, `#${i}`)))
  return seen.size
}

// 按日期区间取全部页。第一页决定页数；其余页并发抓取后按页序拼接。
async function fetchRangeOnce (get, from, to) {
  const first = await get(`from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&page=1`)
  if (!first || !Array.isArray(first.items)) throw new DigestError('控制台响应缺少 items 字段', 3)
  const pages = Number(first.pages) > 0 ? Number(first.pages) : 1
  const total = Number(first.total) > 0 ? Number(first.total) : 0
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
  return { items: raw, baseUrl: first.baseUrl || '', pages, total }
}

// 抓取完整性（审查 A2）：翻页期间有新推送插入会让页面整体后移，最旧几条会静默消失。
// 抓完用第 1 页 total 与去重后条数核对；不足就整段重抓一次，仍不足则非零退出。
// 绝不「exit 0 但少了几条」——静默丢条目比失败更糟。
async function fetchRange (get, from, to) {
  let res = await fetchRangeOnce(get, from, to)
  let warning = ''
  let unique = uniqueRawCount(res.items)
  if (res.total > 0 && unique < res.total) {
    const firstUnique = unique
    const firstTotal = res.total
    res = await fetchRangeOnce(get, from, to)
    unique = uniqueRawCount(res.items)
    warning = `抓取期间可能有新推送插入（首次去重 ${firstUnique}/${firstTotal} 条），已重抓一次`
    if (res.total > 0 && unique < res.total) {
      throw new DigestError(
        `抓取不完整：去重后 ${unique} 条 < 接口 total ${res.total} 条（翻页期间可能有新推送插入）；请重试或缩小时间范围`, 3)
    }
  }
  // 10,000 条硬窗口：命中窗口且请求起点早于抓到的最旧一天 ⇒ 更早的条目已被挤出缓存。
  if (unique >= MAX_PAGES * PAGE_SIZE) {
    const oldest = res.items
      .map((item) => String((item && item.datetime) || ''))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()[0]
    if (oldest && from < oldest) {
      throw new DigestError(
        `区间 ${from}~${to} 命中了控制台 ${MAX_PAGES * PAGE_SIZE} 条缓存窗口（抓到的最早一天是 ${oldest}），更早的条目可能已被挤出；请缩小时间范围`, 3)
    }
  }
  return { items: res.items, baseUrl: res.baseUrl, pages: res.pages, fetchedPages: res.pages, total: res.total, warning }
}

// 最近 N 条：从第 1 页（最新）向后翻，**按去重后的条数**够了就停（跨页重复时不会提前收工）。
// 中间页为空但接口说还有后续页 ⇒ 重试一次，仍空就非零退出（审查 N9：旧实现直接 break 少抓）。
async function fetchLast (get, n) {
  const raw = []
  const seen = new Set()
  let unique = 0
  let baseUrl = ''
  let pages = 1
  let total = 0
  let fetchedPages = 0
  let warning = ''
  for (let page = 1; page <= MAX_PAGES; page++) {
    fetchedPages = page
    let res = await get(`page=${page}`)
    if (!res || !Array.isArray(res.items)) throw new DigestError('控制台响应缺少 items 字段', 3)
    if (page === 1) {
      baseUrl = res.baseUrl || ''
      pages = Number(res.pages) > 0 ? Number(res.pages) : 1
      total = Number(res.total) > 0 ? Number(res.total) : 0
    }
    if (res.items.length === 0 && page < pages) {
      res = await get(`page=${page}`)
      if (!res || !Array.isArray(res.items)) throw new DigestError('控制台响应缺少 items 字段', 3)
      if (res.items.length === 0) {
        throw new DigestError(`第 ${page} 页为空但接口称共 ${pages} 页，抓取不完整（拒绝静默少抓）`, 3)
      }
      warning = `第 ${page} 页首次返回为空，已重试一次`
    }
    for (const item of res.items) {
      const key = rawKey(item, `#${raw.length + 1}`)
      if (seen.has(key)) continue
      seen.add(key)
      unique += 1
    }
    raw.push(...res.items)
    if (unique >= n || page >= pages) break
  }
  return { items: raw, baseUrl, pages, fetchedPages, total, unique, warning }
}

// ---------------- 预览/发送 ----------------
// 预览行：标题/分类/价格都走 safeText（剥 0x00-0x1f/0x7f），换行压成空格；
// 标题单行截到 48 字（与下面 oneLine(item.title, 48) 一致，审查 4b：注释曾写 40）。
// 审查 C2/N8：旧实现把第三方标题原样写 stdout，ESC 可清屏、换行可伪造日志行，长标题刷屏。
function oneLine (value, max) {
  const s = safeText(value).replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  return countChars(s) > max ? `${truncateChars(s, max)}…` : s
}

function previewLines (items, limit = 3) {
  return items.slice(0, limit).map((item, i) => {
    const bits = [`${i + 1}. ${item.hm}`, oneLine(item.title, 48) || '（无标题）']
    if (item.price) bits.push(`¥${oneLine(item.price, 12)}`)
    if (item.cat) bits.push(`[${oneLine(item.cat, 16)}]`)
    return bits.join(' ')
  })
}

// ---------------- 主流程 ----------------
// DR1：汇总发送成功后，把这次确实发出去的条目从攒批队列里释放掉——否则攒批稍后会把同一批
// 再聚合推一遍（实测 18:29 发过「最近 20 条」，18:30 整点释放又推 11 条，至少 8 条重复）。
// 只走 xbk-batch 自己的运行时（createRuntime().removeKeys：同一把 batch.lock + 同一份
// readState/writeState 规范化口径），绝不直接读写 batch.state.json。队列目录与攒批同口径
// （XBK_BATCH_DIR > XBK_CACHE_DIR 绝对路径 > 仓库默认）；没有队列文件时直接跳过（不建目录/锁）。
// 清理失败（损坏/过大/锁被占用/任何异常）不影响汇总发送结果：只告警，退出码仍 0。
async function releaseBatchQueue (env, keys, { sleep, human, warn }, sentDigests) {
  const wanted = (Array.isArray(keys) ? keys : [])
    .filter((key) => key !== undefined && key !== null && String(key) !== '')
    .map((key) => String(key))
  if (wanted.length === 0) return { removed: 0, pending: null }
  let runtime
  try {
    // 延迟加载：xbk-batch 在模块顶部 require 了本文件，顶层互相 require 会形成加载环。
    const Batch = require('./xbk-batch')
    runtime = Batch.createRuntime({ env, log: (line) => human(line) })
  } catch (err) {
    warn(`攒批队列未清理（无法加载 xbk-batch）：${(err && err.message) || err}`)
    return { removed: 0, pending: null }
  }
  if (!runtime.hasStateFile()) return { removed: 0, pending: null } // 没有队列文件直接跳过（解析目录/文件名归 xbk-batch，不建目录/锁）
  let res
  try {
    res = runtime.removeKeys(wanted, sentDigests)
    if (res && res.busy) {
      await sleep(BATCH_REMOVE_RETRY_MS)
      res = runtime.removeKeys(wanted, sentDigests)
    }
  } catch (err) {
    warn(`攒批队列未清理（${(err && err.message) || err}）：已发出的条目可能稍后随攒批再推一次`)
    return { removed: 0, pending: null }
  }
  if (res && res.ok === false) {
    if (res.busy) {
      warn('攒批队列正被另一处占用（batch.lock）：本次未清理队列，已发出的条目可能稍后随攒批再推一次')
    } else if (res.fatal) {
      warn('攒批状态文件过大/无法安全读取：本次未清理队列，已发出的条目可能稍后随攒批再推一次')
    } else {
      warn(`攒批队列未清理（${(res.lock && res.lock.reason) || '状态文件不可写'}）：已发出的条目可能稍后随攒批再推一次`)
    }
    return { removed: 0, pending: null }
  }
  return { removed: Number(res && res.removed) || 0, pending: res && res.pending }
}

function resolveSendInterval (parsed, env, deps) {
  if (deps.sendIntervalMs !== undefined && deps.sendIntervalMs !== null) {
    return Math.max(0, Number(deps.sendIntervalMs) || 0)
  }
  if (parsed.sendInterval !== null && parsed.sendInterval !== undefined) return parsed.sendInterval
  const raw = String(env.XBK_DIGEST_SEND_INTERVAL_MS || '').trim()
  return /^\d+$/.test(raw) ? Number(raw) : DEFAULT_SEND_INTERVAL_MS
}

// 整段跨度：取**全部条目**的最小/最大时刻，不能只看首尾两条。
// sortItems 按源站发布时间排序，页头要的却是入库时间；两种顺序不一致时（旧帖回填、同秒再入队），
// 首尾两条可能漏掉真正的极值，甚至写出「09:10 – 09:00」这种反向跨度。
function spanOf (items) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return '—'
  let lo = null
  let loKey = ''
  let hi = null
  let hiKey = ''
  for (const item of list) {
    const key = spanKeyOf(item)
    if (key === '') continue // 超范围时间戳没有可比时刻，不参与端点（spanText 另行兜 —）
    if (lo === null || key < loKey) { lo = item; loKey = key }
    if (hi === null || key > hiKey) { hi = item; hiKey = key }
  }
  if (lo === null) return '—'
  return spanText(spanPointOf(lo), spanPointOf(hi))
}

function wantsJson (opts) {
  if (opts && opts.json) return true
  return Array.isArray(opts && opts.argv) && opts.argv.includes('--json')
}

// 推送模块（xbk_sendNotify_slim.js）会往 stdout 打「WxPusher发送通知消息成功🎉。」。
// --json 时 stdout 必须只有一行 JSON：发送期间把 stdout.write 临时接到 stderr（审查 N2）。
async function withStdoutOnStderr (fn) {
  const hadOwn = Object.prototype.hasOwnProperty.call(process.stdout, 'write')
  const original = process.stdout.write
  process.stdout.write = process.stderr.write.bind(process.stderr)
  try {
    return await fn()
  } finally {
    if (hadOwn) process.stdout.write = original
    else delete process.stdout.write
  }
}

async function run (opts, deps = {}) {
  const env = deps.env || process.env
  const now = deps.now instanceof Date ? deps.now : new Date()
  const log = deps.log || ((line) => process.stdout.write(line + '\n'))
  // --json 时 stdout 只留一行 JSON：人读日志改走 stderr（审查 N2）。
  const human = wantsJson(opts) ? (deps.errLog || ((line) => process.stderr.write(line + '\n'))) : log
  const warn = deps.warn || ((line) => process.stderr.write(`警告：${line}\n`))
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
  } else {
    fetched = await fetchRange(get, parsed.from, parsed.to)
    label = parsed.from === parsed.to ? parsed.from : `${parsed.from}~${parsed.to}`
  }
  const baseUrl = fetched.baseUrl ? assertHttpUrl(fetched.baseUrl, '控制台返回的 baseUrl', 3) : ''
  let items = sortItems(dedupeItems(fetched.items.map((raw) => normalizeItem(raw, baseUrl))))
  // 最近 N 条：接口按时间倒序返回，抓到的窗口可能比 N 多（按页取整）——降序取最新 N 条，
  // 再回到升序展示。去重发生在这之前，所以「取到的条数」不会因分页边界而漂移。
  if (parsed.mode === 'last') items = items.slice(Math.max(0, items.length - parsed.n))
  const warnings = fetched.warning ? [fetched.warning] : []
  if (parsed.mode === 'last') {
    // 标题按实际条数写：请求 20 条但只有 3 条时不能谎称「最近 20 条」（审查 N5）。
    if (items.length < parsed.n) warnings.push(`请求最近 ${parsed.n} 条，实际只有 ${items.length} 条`)
    label = `最近 ${items.length} 条`
  }
  for (const line of warnings) warn(line)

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
      chars: chunk.chars,
      title: titleOf(chunk.index)
    })),
    bytesMax: Math.max(...packed.chunks.map((chunk) => chunk.bytes)),
    bytesTotal: packed.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0),
    charsMax: Math.max(...packed.chunks.map((chunk) => chunk.chars)),
    charsTotal: packed.chunks.reduce((sum, chunk) => sum + chunk.chars, 0),
    limit: MAX_CONTENT_BYTES,
    packLimit: PACK_LIMIT,
    maxContentChars: MAX_CONTENT_CHARS,
    charLimit: CHAR_LIMIT,
    total: fetched.total || 0,
    requested: parsed.mode === 'last' ? parsed.n : null,
    warnings,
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
        fs.writeFileSync(target, chunk.html) // nosemgrep（预览落盘路径=CLI `--preview-out` 指定，本机调试用，不出仓）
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
      human(meta.title)
      human(`条数：${items.length}`)
      if (items.length === 0) {
        human('该时段没有已推送的线报；未发送。')
      } else {
        human(`分条：${packed.count} 条（${packed.chunks.map((chunk) => `${chunk.bytes} B / ${chunk.chars} 字 / ${chunk.items.length} 条`).join('；')}）`)
        human(`单条上限：字节最大 ${report.bytesMax} / ${MAX_CONTENT_BYTES}（分条预算 ${PACK_LIMIT}，余量 ${PACK_MARGIN_BYTES}B）；` +
          `字符最大 ${report.charsMax} / ${MAX_CONTENT_CHARS}（分条预算 ${CHAR_LIMIT}，余量 ${PACK_MARGIN_CHARS}）`)
        if (report.truncated) human(`异常截断：${report.truncated} 条（单条自身超限，已在该条注明）`)
        human(`耗时：${(elapsedMs / 1000).toFixed(2)}s`)
        human('预览（第 1 条前 3 项）：')
        for (const line of previewLines(packed.chunks[0].items)) human('  ' + line)
        if (packed.chunks[0].items.length > 3) human(`  …（第 1 条其余 ${packed.chunks[0].items.length - 3} 项见完整消息）`)
        human(parsed.send ? '' : '未发送：加 --send 才会推送（--preview-out PATH 可导出完整 HTML）。')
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
      result = parsed.json
        ? await withStdoutOnStderr(() => sender(title, chunk.html))
        : await sender(title, chunk.html)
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
      chars: chunk.chars,
      channels: ok,
      failures: failures.map((f) => (f && f.message) || String(f))
    })
  }
  report.sent = true
  if (parsed.json) log(JSON.stringify(report))
  // --json 时人读摘要走 stderr（stdout 只留 JSON）；非 json 时两者同一路。
  if (!parsed.json || parsed.send) {
    human(`已发送：${packed.count} 条消息，共 ${items.length} 条线报（间隔 ${interval}ms）`)
    for (const sent of report.sentChunks) {
      human(` 第 ${sent.index}/${packed.count} 条：${sent.count} 条 ${sent.bytes} B / ${sent.chars} 字 → ${sent.channels.join(', ')}`)
      if (sent.failures.length) human(`   部分通道失败：${sent.failures.join('; ').slice(0, 200)}`)
    }
  }
  // 只移除「确实渲染进已成功发出的分条」的条目：按规范化条目的 id（缺 id 回退 key）精确匹配
  // 攒批条目 key（xbk-batch 的 toEntry 用 String(digest.key || digest.id)）。
  const sentIndexes = new Set(report.sentChunks.map((sent) => sent.index))
  const sentKeys = []
  for (const chunk of packed.chunks) {
    if (!sentIndexes.has(chunk.index)) continue
    for (const item of chunk.items) {
      const key = item && item.id !== undefined && item.id !== null && item.id !== '' ? item.id : (item && item.key)
      if (key !== undefined && key !== null && String(key) !== '') sentKeys.push(String(key))
    }
  }
  // 版本快照取打包前的规范化条目（分条时超限条会被截断成新对象，不能用 chunk.items 比内容）：
  // removeKeys 只在队列条目仍是这一版时才删除，期间被修订重入的条目保留。
  const sentKeySet = new Set(sentKeys)
  const sentDigests = []
  for (const item of items) {
    const key = item && item.id !== undefined && item.id !== null && item.id !== '' ? item.id : (item && item.key)
    const text = key === undefined || key === null ? '' : String(key)
    if (text && sentKeySet.has(text)) sentDigests.push({ key: text, digest: JSON.stringify(item) })
  }
  await releaseBatchQueue(env, sentKeys, { sleep, human, warn }, sentDigests)
  return { exitCode: 0, report }
}

function loadSender (env = process.env) {
  const target = String(env.XBK_DIGEST_SEND_MODULE || '').trim() ||
    path.join(__dirname, '..', 'xbk_sendNotify_slim.js')
  let mod
  try {
    mod = require(target) // nosemgrep（推送模块注入点：默认本仓根 xbk_sendNotify_slim.js，测试/自检才用 XBK_DIGEST_SEND_MODULE 换实现）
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
  main().then((code) => { process.exitCode = code }).catch((err) => {
    // main 内部已把可预期错误转成退出码；这里只兜底「连错误处理本身都失败」的形态，
    // 不让拒绝悬空（S9383），并按失败退出。
    process.stderr.write(`xbk-digest 未捕获失败：${(err && err.stack) || err}\n`)
    process.exitCode = 1
  })
}

module.exports = {
  MAX_CONTENT_BYTES,
  MAX_CONTENT_CHARS,
  PACK_LIMIT,
  PACK_MARGIN_BYTES,
  CHAR_LIMIT,
  PACK_MARGIN_CHARS,
  STYLE,
  DigestError,
  shanghaiDate,
  parseYmd,
  addDays,
  isYmd,
  hmOf,
  safeText,
  decodeEntitiesOnce,
  truncateChars,
  countChars,
  charLength,
  normCompare,
  stripDuplicateTitle,
  shortCat,
  prettyTitle,
  normalizeBody,
  isNonProseBody,
  absoluteUrl,
  normalizeItem,
  dedupeItems,
  sortItems,
  renderItem,
  titleHasPrice,
  titlePriceAmounts,
  chunkHeader,
  chunkFooter,
  buildChunkHtml,
  chunkOverhead,
  chunkOverheadChars,
  worstChunkOverhead,
  worstChunkOverheadChars,
  ensureSingleFits,
  packLayout,
  packChunks,
  verifyPack,
  spanOf,
  spanOfRange,
  spanOfMs,
  sourceStaleLabel,
  previewLines,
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
