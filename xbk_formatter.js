'use strict'

/* eslint indent: off */
// Formatter extracted verbatim; integration remains the main entrypoint's responsibility.

// C10-055：引号属性值区间的容器。旧实现是 Set<index> 逐字符 add——未闭合引号要一直加到串尾，
// 一个 100k 串就是 10 万个键；更糟的是 htmlToMarkdown 每轮要建 3 遍（h/a/script/style 三次
// _replaceTagged 各扫一遍同一份 html）。改为 [from, to) 区间数组 + 二分判定：
// 登记是 O(1)、判定是 O(log k)，并配一份「上一次结果」缓存让三次调用共享同一份区间表。
// 对外保持既有调用面（.has(index) / .size / 可展开），测试与 _replaceTagged 都不必改。
class QuotedSpanView {
  constructor (spans) {
    this.spans = spans
    let total = 0
    for (const [from, to] of spans) total += to - from
    this.size = total
  }

  has (index) {
    const spans = this.spans
    let lo = 0
    let hi = spans.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const span = spans[mid]
      if (index < span[0]) hi = mid - 1
      else if (index >= span[1]) lo = mid + 1
      else return true
    }
    return false
  }

  // 仅测试/调试用（展开成具体索引）：正常路径只用 has()，不物化任何下标
  * [Symbol.iterator] () {
    for (const [from, to] of this.spans) {
      for (let k = from; k < to; k++) yield k
    }
  }
}

function createFormatter ({ Utils, safeRe }) {
  if (!Utils || typeof safeRe !== 'function') throw new TypeError('createFormatter requires Utils and safeRe')
  // 模板占位符全集（与 xbk_app.js SUPPORTED_TPL_KEYS 及 tuisong_replace 的 map 键一致）：单趟
  // 替换用固定字面量正则，无回溯风险（同 _finalizeMd 的固定正则，无需 safeRe）。
  // v3.539：新增 {纯文本内容}（正文纯文本，供 HTML 属性/复制按钮使用）——漏加本正则会让该占位符
  // 原样输出（线上临时版踩过这个坑），故新增 map 键时必须同步这里。
  const TPL_PLACEHOLDER_RE = /\{标题\}|\{内容\}|\{Html内容\}|\{Markdown内容\}|\{纯文本内容\}|\{分类名\}|\{分类ID\}|\{链接原文\}|\{链接\}|\{日期\}|\{时间\}|\{楼主\}|\{类目\}|\{价格\}|\{商城\}|\{品牌\}|\{图片\}/g
  // 推送正文 / HTML 内容的 100k 硬上限（SYSTEM_CONTRACT.md:31：超出必须按 UTF-16 安全截断，
  // 不得按码元切断代理对）。htmlToMarkdown 入口与 tuisong_replace 的 {Html内容} 共用本常量，
  // 避免两处各写一个字面量后漂移（C10-070：后者曾用 raw.slice，10 万边界切出半个 emoji）。
  // 注：xbk_pusher.js 的 HTML_LIKE_MAX_LEN 同值但独立持有——那里 Utils 是注入依赖、缺
  // truncateUtf16 时要退回本地代理对退位实现，跨文件合并常量得同时改注入契约，不在本次范围。
  const HTML_TEXT_MAX_LEN = 100000
  // v3.539：截断后重建尾部复制按钮时，data-clipboard-text 至少要装下的字符数。少于这个预算就不放
  // 按钮——否则「复制正文」只能复制半句话，比没有按钮更糟（宁缺毋滥，也不留半截标签）。
  const MIN_TRAILING_COPY_VALUE_CHARS = 120
  // C10-055：最近一次 _quotedAttrSpans 的结果（同一次转换里 h/a/script/style 三次调用共用；只留一份）
  let attrSpanCache = null
  const Formatter = {
  /** P3（常驻 worker）：丢弃最近一次 _quotedAttrSpans 的单槽缓存（键是整份 HTML，
   *  同值可复用；清空只是为了不把上一轮的 100KB 级字符串长期挂在常驻进程里）。 */
  _resetRunCaches () {
    attrSpanCache = null
    return true
  },
  /** Markdown 收尾：合并连续换行 + 去首尾空白（短路与正常路径共用） */
  _finalizeMd (s) {
    // v3.245 P1：非 string 输入（undefined/null/对象/Symbol）String() 兜底，此前直接
    // s.replace 抛 TypeError 无防护。
    // v3.249：undefined/null/空串直接返回空——String(undefined)→'undefined' 会泄漏成字面文本
    if (s === undefined || s === null || s === '') return ''
    try { s = String(s) } catch (e) { return '' }
    return s.replace(/\n{3,}/g, '\n\n').trim()
  },

  /** Markdown 链接目标包裹：含空白/括号/] 时用 <> 包裹（mdUrl 与锚点 href 统一口径，
   *  审查 2026-09-14 F-05——此前锚点 href 未包裹，含空格/未配平括号时链接目标失效）。
   *  PR 评审 #143-1：角括号目标内不允许未转义的 < / >（safeUrl 只挡控制字符与危险协议，
   *  放行角括号），URL 自带 > 会提前终止目标——`https://x/a(b)>c` 曾产出
   *  `[t](<https://x/a(b)>c>)`，收件人拿不到链接。故包裹前先按 URL 编码转义角括号。 */
  _mdDestination (url) {
    if (!url) return url
    const escaped = url.replace(/[<>]/g, (c) => (c === '<' ? '%3C' : '%3E'))
    return /[\s()[\]]/.test(escaped) ? `<${escaped}>` : escaped
  },

  /** 从 from 起引号感知扫描定位标签结束 >：引号值内 > 不算结束（与原属性扫描正则口径一致），
   *  引号未闭合退化为首个 > 结束（Round2 C045 口径）。返回 > 下标，未找到返回 -1。
   *  线性扫描，供 _replaceTagged/anchorText/scanConvert/scanStrip 共用（消除重复代码）。 */
  _findTagEnd (str, from) {
    let j = from
    while (j < str.length) {
      const c = str[j]
      if (c === '>') return j
      if (c === '"' || c === "'") {
        const closeQ = str.indexOf(c, j + 1)
        j = closeQ === -1 ? j + 1 : closeQ + 1
      } else j++
    }
    return -1
  },

  _readTagAttrValue (tag, index, end) {
    while (index < end && /\s/.test(tag[index])) index++
    if (index >= end) return ['', end]
    if (tag[index] === '"' || tag[index] === "'") {
      const quote = tag[index++]
      const start = index
      while (index < end && tag[index] !== quote) index++
      return index >= end ? ['', end] : [tag.slice(start, index), index + 1]
    }
    const start = index
    while (index < end && !/[\s>]/.test(tag[index])) index++
    return [tag.slice(start, index), index]
  },

  /** 读取单个标签的真实属性值，跳过其他属性的引号内容，避免把 title/data-* 中的 href/src 文本误当属性。 */
  _getTagAttr (tag, wantedName) {
    if (typeof tag !== 'string') return ''
    const wanted = wantedName.toLowerCase()
    const end = tag.endsWith('>') ? tag.length - 1 : tag.length
    let i = 1
    while (i < end && /[A-Za-z0-9]/.test(tag[i])) i++
    if (wanted === 'href' && /^<ahref\s*=/i.test(tag)) i = 2
    while (i < end) {
      while (i < end && /[\s/]/.test(tag[i])) i++
      const nameStart = i
      while (i < end && !/[\s"'/>=]/.test(tag[i])) i++
      if (nameStart === i) { i++; continue }
      const name = tag.slice(nameStart, i).toLowerCase()
      while (i < end && /\s/.test(tag[i])) i++
      if (tag[i] !== '=') continue
      const [value, next] = this._readTagAttrValue(tag, i + 1, end)
      i = next
      if (name === wanted) return value
    }
    return ''
  },

  /** 已知标签转换操作查找（v3.262 扫描器用）：语义与原 if 链逐条一致——p/div 前缀匹配
   *  （原 <\/?p 无 \b），img/td/th/tr/table 仅开标签（</td> 由通用剥离移除），li 开闭均可，其余词边界内。 */
  _tagOpFor (name, closing, wordAfter, tagOps) {
    if (name.startsWith('p')) return tagOps.p
    if (name.startsWith('div')) return tagOps.div
    if (wordAfter) return null
    const op = Object.hasOwn(tagOps, name) ? tagOps[name] : null
    if (op == null) return null
    if (closing && (name === 'img' || name === 'td' || name === 'th' || name === 'tr' || name === 'table')) return null
    return op
  },

  /**
   * 线性化「开标签 + 首个闭合标签」转换：替代 ([\\s\\S]*?)<\\/x> 无界惰性正则——大量未闭合
   * 开标签时每处起始位置都回扫到串尾呈 O(n²)，v3.254 的 100k 截断不能根治（100k 最坏形态
   * 仍 12-16s 卡死主线程）。改为单标签打开正则 + indexOf 定位首个闭合：开标签互不重叠、
   * 每处只向前扫一次 → 全程 O(n)。
   * @param {string} html 待处理串
   * @param {RegExp} openRe 全局开标签正则（仅匹配标签名前缀，不含属性扫描；首捕获组 [1] 供
   *   closeOf/buildReplacement 使用；标签结束 > 由函数内引号感知扫描定位，杜绝属性扫描回溯）
   * @param {(m: RegExpExecArray, content: string, openTag: string) => string} buildReplacement 构建替换文本
   * @param {(m: RegExpExecArray) => string} closeOf 计算闭合标签正则源码（小写；标签名后可跟 \s*，
   *   审查 2026-09-14 F-04：</a >/</a\n> 等合法 HTML 结束标签须仍能识别）
   */
  _replaceTagged (html, openRe, buildReplacement, closeOf) {
    // v3.263（CodeAnt）：先标记引号属性值区间——<a>/<h> 若位于另一标签的引号属性值内则不转换
    // （未闭合标签按「剩余原样保留」兜底时，属性里的字面标签不得被伪造成 Markdown 链接/标题）
    const attrSpans = this._quotedAttrSpans(html)
    openRe.lastIndex = 0
    let out = ''
    let pos = 0
    let m
    while ((m = openRe.exec(html)) !== null) {
      if (attrSpans.has(m.index)) continue // 命中属性值区间：原样保留，交由后续标签剥离处理
      // 开标签结束 >：引号值内 > 不算结束；无 > 视为无法转换（本处及之后无完整配对，剩余原样保留）
      const openEndRel = this._findTagEnd(html, m.index + m[0].length)
      if (openEndRel === -1) {
        out += html.slice(pos)
        pos = html.length
        break
      }
      const openEnd = openEndRel + 1
      const closeTag = closeOf(m)
      // v3.263：闭合搜索改用原串上的 i 标志正则——toLowerCase 在 İ(U+0130) 等字符上会展开为
      // 2 个码元，导致 lower 的索引相对原串错位（锚点/标题内容尾部多出 <、script 后内容丢首字符）。
      // lastIndex 线性推进，全程 O(n)，索引与 html 严格对齐。
      // 审查 2026-09-14 F-04：closeTag 为正则源码（允许标签名后空白），闭合长度取实际匹配值。
      const closeRe = safeRe(closeTag, 'gi')
      closeRe.lastIndex = openEnd
      const closeM = closeRe.exec(html)
      if (closeM === null) {
        // 无闭合标签：本处及之后不再有可完整转换的配对，剩余原样保留（与原正则不产生匹配一致）
        out += html.slice(pos)
        pos = html.length
        break
      }
      const closeRel = closeM.index
      const closeEnd = closeRel + closeM[0].length
      const content = html.slice(openEnd, closeRel)
      const openTag = html.slice(m.index, openEnd)
      out += html.slice(pos, m.index) + buildReplacement(m, content, openTag)
      pos = closeEnd
      openRe.lastIndex = closeEnd // 跳过已消费的开标签与闭合，避免重复扫描
    }
    if (pos < html.length) out += html.slice(pos)
    return out
  },

  /** 引号属性值区间标记：返回 Set<index>，命中表示该位置位于某标签的引号属性值内。
   *  引号只有在「属性值起点」才算定界符——即紧跟在 = 之后（中间允许空白），与
   *  _readTagAttrValue 的取值口径一致；未加引号的属性值里的撇号（`class=don't`）不再被
   *  当成引号起点，否则会把其后同串里最近的一个引号当作配对引号，吞掉两者之间的所有
   *  <a>/<h1>（审查 2026-09-14 F-03）。定界符引号未闭合时仍按 HTML 语义延伸到串尾
   *  （引号状态中的 > 不结束标签），与 _findTagEnd 的退化口径一致。 */
  _quotedAttrSpans (html) {
    // 三次 _replaceTagged 传的是同一份 html ⇒ 单槽缓存让区间表只建一次（C10-055）。
    // 缓存键用字符串本身（不可变，同值即可复用），只留最近一份，不累积内存。
    if (attrSpanCache !== null && attrSpanCache.html === html) return attrSpanCache.view
    const spans = []
    let inTag = false
    let lastNonWs = ''
    let i = 0
    while (i < html.length) {
      const c = html[i]
      if (!inTag) {
        const n = html[i + 1]
        if (c === '<' && n && (n === '/' || /[a-zA-Z]/.test(n))) {
          inTag = true
          lastNonWs = ''
        }
        i++
        continue
      }
      if (c === '>') {
        inTag = false
        i++
        continue
      }
      if ((c === '"' || c === "'") && lastNonWs === '=') {
        i = this._markQuotedSpan(html, c, i, spans)
        lastNonWs = '' // 属性值消费完：闭合引号之后的字符重新起算，避免沿用旧的 =
        continue
      }
      if (!/\s/.test(c)) lastNonWs = c
      i++
    }
    const view = new QuotedSpanView(spans)
    attrSpanCache = { html, view }
    return view
  },

  /** 标记单个引号属性值跨度（供 _quotedAttrSpans 使用）：返回扫描结束位置；未闭合引号视为延伸到串尾。
   *  C10-055：生产路径传区间数组（O(1) 登记一个 [from, to)）；仍接受 Set 以便既有调用面（测试/调试）不变。 */
  _markQuotedSpan (html, quote, from, inside) {
    const closeQ = html.indexOf(quote, from + 1)
    const to = closeQ === -1 ? html.length : closeQ
    if (Array.isArray(inside)) inside.push([from + 1, to])
    else for (let k = from + 1; k < to; k++) inside.add(k)
    return closeQ === -1 ? html.length : closeQ + 1
  },

  htmlToMarkdown (shuju) {
    shuju = Utils.safeObjectCopy(shuju || {})
    let html = (typeof shuju.content_html === 'string')
      ? shuju.content_html
      : '' // 非字符串内容视为空（避免 [object Object]）
    // v3.254 P1(ReDoS)：`<a>`/`<h1-6>` 正则曾用无界惰性 [\s\S]*? 接固定闭合标签且带 g，
    // 多个未闭合标签时每次起始位置回扫到串尾呈 O(n²)——content_html 来自外部接口可被
    // 构造为 10 万+ 字符卡死主线程。v3.254 的 100k 截断只能把最坏输入压到 ~100k（实测
    // 仍 12-16s）。v3.261：h/a/script/style 全部改为 _replaceTagged 线性定位（开标签互不
    // 重叠、indexOf 找首个闭合，全程 O(n)），入口截断保留作为下游（解码/清洗）的防护。
    if (html.length > HTML_TEXT_MAX_LEN) html = Utils.truncateUtf16(html, HTML_TEXT_MAX_LEN)
    // URL 文本/目标统一使用 urlText（唯一来源是 Utils.safeUrl）：非字符串、空值、伪 URL、危险协议和换行都不生成 Markdown 链接。
    const urlText = Utils.safeUrl(shuju && shuju.url)
    // url 含 Markdown 特殊字符(空格/括号/])时用 <> 包裹（短路与正常路径共用）；锚点 href 同口径
    const mdUrl = this._mdDestination(urlText)
    // 显示文本转义：urlText 原样插入 [] 会被 Markdown 特殊字符(] [ \\)破坏，转义后与 mdUrl 口径一致
    const mdLinkText = urlText ? urlText.replace(/[[\]\\]/g, '\\$&') : urlText
    // 无标签内容短路：跳过整个替换链（性能优化）
    if (!html.includes('<')) {
      html = Utils.sanitizeDecodedHtml(Utils.decodeHtmlEntities(html))
      return this._finalizeMd(mdUrl ? html + `\n\n原文链接：[${mdLinkText}](${mdUrl})` : html)
    }
    // P10/C008：锚点文本处理逻辑与原实现逐字一致（嵌套 <a> 剥离、实体解码、] ( 转义）
    // 解析 < 后的标签名：返回 {i: 属性起点, closing, name(小写), wordAfter}；< 后非字母时 name 为空串
    const readTagName = (txt, lt) => {
      let i = lt + 1
      const closing = txt[i] === '/'
      if (closing) i++
      const nameStart = i
      while (i < txt.length && /[a-zA-Z]/.test(txt[i])) i++
      return {
        i,
        closing,
        name: txt.slice(nameStart, i).toLowerCase(),
        wordAfter: i < txt.length && /[a-zA-Z0-9]/.test(txt[i])
      }
    }
    const anchorText = (txt) => {
      // v3.262 线性化：原 replace+split 正则链在「大量 <a 前缀且无闭合 >」的长文本上逐位重扫 O(n²)
      // （单条 <a href=x> + <a 重复 + </a> 即可卡主线程）；改为单趟扫描：标签段原样保留、其余段
      // 解码并转义，<a...>/</a> 整段剥除，全程线性，语义与原实现逐字一致。
      const esc = (s2) => Utils.decodeHtmlEntities(s2).replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[[\]\\]/g, String.raw`\$&`)
      let out = ''
      let pos = 0
      while (pos < txt.length) {
        const lt = txt.indexOf('<', pos)
        if (lt === -1) { out += esc(txt.slice(pos)); break }
        const { i, name, wordAfter } = readTagName(txt, lt)
        const gt = this._findTagEnd(txt, i)
        if (gt === -1) { out += esc(txt.slice(pos)); break }
        if (gt === lt + 1) { out += esc(txt.slice(pos, lt + 1)); pos = lt + 1; continue } // <> 不算标签，按文本转义（原 + 需至少 1 字符）
        const isA = name === 'a' && !wordAfter // 嵌套 <a...>/</a> 整段剥除（原 <a\b...>/<\/a\b\s*>）
        out += esc(txt.slice(pos, lt)) + (isA ? '' : txt.slice(lt, gt + 1))
        pos = gt + 1
      }
      return out
    }
    html = this._replaceTagged(html, /<h([1-6])/gi,
      (m, c) => '#'.repeat(Number(m[1])) + ' ' + c + '\n\n',
      (m) => String.raw`</h${m[1]}\s*>`)
    // P1（审查 2026-08-15）：href 引号/无引号两形态合并——开标签正则仅匹配 <a 前缀（无属性扫描
    // 无回溯），href 值从开标签段内引号感知提取；原两正则语义一致（<ahref 无空格形态除外，
    // 非合法 HTML 不再转换，由下方扫描器按普通标签剥离）。v3.263：<a 后仅接受空白/紧接 >/href=
    // （<area/<abbr/<article 等更长标签名不再误当锚点；<ahref 无空格形态保持转换，审查4-5 锁定），
    // href 前不允许 -/_ 属性名续接（data-href/data_href 不再误取链接目标）。
    html = this._replaceTagged(html, /<a(?=[\s>]|href\s*=)/gi,
      (m, txt, openTag) => {
        const cleanHref = Utils.safeUrl(this._getTagAttr(openTag, 'href'))
        return cleanHref ? `[${anchorText(txt)}](${this._mdDestination(cleanHref)})` : anchorText(txt)
      },
      () => String.raw`</a\s*>`)
    // 线性标签转换/剥离（v3.262）：两阶段单趟扫描替代原 11 个 replace 链 + 通用剥离 + script/style 区域移除。
    // 原正则链在「大量同前缀标签且无闭合 >」的输入上逐位重扫呈 O(n²)——<p 重复 28600 次实测 ~6s、
    // <h1 重复 ~9s、<td 重复 ~10s，单条外部消息即可触发 DoS（入口 100k 截断只能压到有界常数）。
    // 阶段一：只转换已知标签（img/br/p/div/li/ul/ol/b/strong/i/em/td/th/tr/table）与 script/style 区域移除，
    // 未知标签原样保留——'<<100</p>' 中的 << 先按字面文本处理（< 后非字母），不吞并后续已知标签，
    // 与原链「先逐标签替换、最后统一剥离」的顺序语义一致；阶段二：通用剥离剩余 <...>（含 <<a> 整体）。
    // 引号值内 > 不算标签结束；引号未闭合时退化按首个 > 结束（Round2 C045 口径，与原 [^>] 行为一致）。
    // p/div 无词边界按前缀匹配（原 <\/?p 无 \b，<pre> 同样转 \n\n）；其余标签名后须非词字符（\b 语义）；
    // td/th/tr/table 只转换开标签（原正则无 \/?，</td> 由通用剥离移除）。
    // script/style 按 HTML 语义整体移除（内容直至 </script>；无闭合则丢弃至末尾），且只识别真实
    // 标签位置——`data-x="<script>"` 这类属性值内的 <script 不再误触发整段丢弃。
    html = (() => {
      const tagOps = {
        img: (tag) => {
          const srcValue = this._getTagAttr(tag, 'src')
          if (!srcValue) return tag // 无 src 不转换（原链由通用剥离兜底剥空）
          const src = Utils.safeUrl(srcValue)
          if (!src) return tag.replace(/\bsrc\s*=\s*(?:(["'])[^"']*\1|[^\s"'<>`]+)/i, '') // 空/危险 src 不生成可执行图片链接
          // alt 截断（真实接口 alt 可长达 250+字符拖累推送）——代理对安全
          const alt = Utils.truncateUtf16(this._getTagAttr(tag, 'alt'), 50)
          // C008 二次修复：alt 实体解码后直接转义（&#93; → \] 等），与 anchor 文本同口径
          const altText = alt ? Utils.decodeHtmlEntities(alt).replace(/[[\]\\]/g, '\\$&') : ''
          return `\n\n![${altText}](${src})\n\n`
        },
        br: () => '\n\n',
        p: () => '\n\n',
        div: () => '\n\n',
        li: (tag, closing) => closing ? '\n' : '\n- ',
        ul: () => '\n',
        ol: () => '\n',
        b: () => '**',
        strong: () => '**',
        i: () => '*',
        em: () => '*',
        td: () => ' | ',
        th: () => ' | ',
        tr: () => '\n',
        table: () => '\n\n'
      }
      // 阶段一：转换已知标签 + script/style 区域移除；未知标签原样保留
      // 单个 < 标签处理一步：返回 {out, next}；stop=true 表示本处起剩余原样保留（无闭合结构）
      const convertStep = (str, lt, pos, tagOps) => {
        const { i, closing, name, wordAfter } = readTagName(str, lt)
        if (name === '') {
          // < 后非字母：按字面文本处理（'<<100</p>' 的 << 不吞并后续已知标签）
          return { out: str.slice(pos, lt + 1), next: lt + 1 }
        }
        if (!wordAfter && !closing && (name === 'script' || name === 'style')) {
          // script/style：内容直至 </x> 整体移除；无闭合则丢弃至末尾（HTML 语义：内容到 EOF）
          // v3.263：同 _replaceTagged——原串 i 标志正则定位闭合（toLowerCase 长度展开会让索引错位）
          const closeRe = safeRe('</' + name + '>', 'gi')
          closeRe.lastIndex = lt + 1
          const closeM = closeRe.exec(str)
          if (closeM === null) return { out: str.slice(pos, lt), stop: true }
          return { out: str.slice(pos, lt), next: closeM.index + name.length + 3 }
        }
        const gt = this._findTagEnd(str, i)
        if (gt === -1) return { out: str.slice(pos), stop: true }
        const tag = str.slice(lt, gt + 1)
        const op = this._tagOpFor(name, closing, wordAfter, tagOps)
        if (op == null) return { out: str.slice(pos, gt + 1), next: gt + 1 } // 未知标签原样保留
        const replaced = op(tag, closing)
        // img 无 src 返回原标签——由通用剥离兜底剥空（其余 op 替换文本均非原标签）
        return {
          out: str.slice(pos, lt) + (op === tagOps.img && replaced === tag ? '' : replaced),
          next: gt + 1
        }
      }
      const scanConvert = (str) => {
        let out = ''
        let pos = 0
        while (pos < str.length) {
          const lt = str.indexOf('<', pos)
          if (lt === -1) { out += str.slice(pos); break }
          const step = convertStep(str, lt, pos, tagOps)
          out += step.out
          if (step.stop) break
          pos = step.next
        }
        return out
      }
      // 阶段二：通用剥离剩余 <...>（原 <(?:...)+> 兜底；<> 保留）
      const scanStrip = (str) => {
        let out = ''
        let pos = 0
        const knownTags = new Set(['a', 'br', 'p', 'div', 'li', 'ul', 'ol', 'b', 'strong', 'i', 'em', 'img', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'tr', 'table', 'script', 'style', 'input', 'link', 'blockquote'])
        const unknownPairs = []
        const quotedAttrSpans = this._quotedAttrSpans(str)
        // 审查 2026-09-14 F-02：预扫描一次建立「未知标签名 → 合法闭合位置（升序）」索引。
        // 原实现对每个未知开标签各做一次全串 indexOf 探测（k 个开标签 × O(n) ⇒ 二次方；
        // 单条 10 万字符的 <x> 堆叠实测阻塞主线程 9.9s）。改为建表 + 二分查询，语义不变：
        // 仍要求闭合标签名后仅空白再 >，属性值区间内的 </name 仍被跳过（错配/未闭合仍原样保留）。
        const closeIndex = new Map()
        const closeScanRe = /<\/[a-zA-Z][a-zA-Z0-9-]*/g
        let closeScanM
        while ((closeScanM = closeScanRe.exec(str)) !== null) {
          const at = closeScanM.index
          if (quotedAttrSpans.has(at)) continue
          let j = at + closeScanM[0].length
          while (j < str.length && /\s/.test(str[j])) j++
          if (str[j] !== '>') continue
          const closeName = closeScanM[0].slice(2).toLowerCase()
          const positions = closeIndex.get(closeName)
          if (positions === undefined) closeIndex.set(closeName, [at])
          else positions.push(at)
        }
        const findUnknownClose = (name, from) => {
          const positions = closeIndex.get(name)
          if (positions === undefined) return -1
          let lo = 0
          let hi = positions.length
          while (lo < hi) {
            const mid = (lo + hi) >> 1
            if (positions[mid] < from) lo = mid + 1
            else hi = mid
          }
          return lo < positions.length ? positions[lo] : -1
        }
        // C10-002：`_findTagEnd(str, i)` 的结果只取决于 i，且可一次线性填表（引号感知语义逐位等价）：
        //   tagEnd[i] = i                                  （str[i] 是 `>`）
        //             = tagEnd[配对引号的下一位]            （str[i] 是引号且存在同种闭合引号）
        //             = tagEnd[i + 1]                       （其余，含未闭合引号）
        // 旧实现对每个「按正文保留」的 `<`（`价格<100 元`、`a<100 ` 这类合法正文）都扫到远端 `>`，
        // 却只前进 1 个字符 ⇒ 二次方（96k 字符实测 2.81s，同长度不带远端 `>` 仅 32ms）。
        // 换成 O(1) 查表后语义不变，扫描量与输入长度线性相关。
        const n = str.length
        const tagEnd = new Int32Array(n + 1).fill(-1)
        const quoteClose = new Int32Array(n + 1).fill(-1)
        let lastDq = -1
        let lastSq = -1
        for (let i = n - 1; i >= 0; i--) {
          const c = str.charCodeAt(i)
          if (c === 0x22) { quoteClose[i] = lastDq; lastDq = i } else if (c === 0x27) { quoteClose[i] = lastSq; lastSq = i }
          if (c === 0x3e) tagEnd[i] = i
          else if (c === 0x22 || c === 0x27) tagEnd[i] = tagEnd[quoteClose[i] === -1 ? i + 1 : quoteClose[i] + 1]
          else tagEnd[i] = tagEnd[i + 1]
        }
        while (pos < str.length) {
          const lt = str.indexOf('<', pos)
          if (lt === -1) { out += str.slice(pos); break }
          const gt = tagEnd[lt + 1]
          if (gt === -1) { out += str.slice(pos); break }
          // 只有看起来像 HTML 标签的片段才剥离；`2 < 3 > 1`、`<world>` 等普通文本保留。
          const tagStart = str[lt + 1] === '/' ? lt + 2 : lt + 1
          const nameM = /^[a-z][a-z0-9-]*/i.exec(str.slice(tagStart, gt))
          const name = nameM ? nameM[0].toLowerCase() : ''
          const isClosing = str[lt + 1] === '/'
          const looksLikeClosedUnknown = name && !knownTags.has(name) &&
            !isClosing && findUnknownClose(name, gt + 1) !== -1
          const isTrackedUnknownClose = isClosing && unknownPairs.length > 0 && unknownPairs[unknownPairs.length - 1] === name
          if (gt === lt + 1 || !name || (!knownTags.has(name) && !looksLikeClosedUnknown && !isTrackedUnknownClose)) {
            // 未闭合的未知片段更可能是普通文本（如 `<world>`）；保留当前字符继续扫描。
            // 审查 2026-09-14 F-06（明确保留现状，未收紧）：错配闭合（`<x>a</y>b</x>` 的 `</y>`）与
            // 无 `>` 的未闭合前缀（`前 <a href="https://a`）同走此分支，按「更像普通文本」原样保留——
            // 收紧会吞掉 `价格<100 元` 这类合法正文，且该语义已被 test_formatter.js:267-268 断言锁定。
            // `<<>>` 仍按历史语义丢弃首个尖括号，避免旧的畸形输入断言回归。
            if (!name && str[lt + 1] === '<') {
              out += str.slice(pos, lt)
              pos = lt + 1
            } else {
              out += str.slice(pos, lt + 1)
              pos = lt + 1
            }
            continue
          }
          if (looksLikeClosedUnknown) unknownPairs.push(name)
          if (isTrackedUnknownClose) unknownPairs.pop()
          out += str.slice(pos, lt)
          pos = gt + 1
        }
        return out
      }
      return scanStrip(scanConvert(html))
    })()
      .replace(/\n{3,}/g, '\n\n')
    // 先移除真实 HTML 标签，再解码实体；实体解码可能重新形成标签，需再次清理主动内容/危险属性。
    html = Utils.sanitizeDecodedHtml(Utils.decodeHtmlEntities(html))
    const result = html + (mdUrl ? `\n\n原文链接：[${mdLinkText}](${mdUrl})` : '')
    // 模板拼接后再次合并连续换行（内容尾部 \n\n + 模板 \n\n 会拼出 3+ 连换行）
    return this._finalizeMd(result)
  },

  /** `{纯文本内容}` 的落地形态（v3.539）：把 htmlToMarkdown 的结果压成「可放进 HTML 属性」的正文纯文本。
   *  输入可达 10 万字符且来自外部接口，故全程单趟扫描（无惰性量词、无嵌套回溯）：
   *  ① 裁掉末尾「原文链接：…」段——htmlToMarkdown 追加的尾巴不属于正文，正文自带同名尾行一并裁掉；
   *  ② 图片 `![alt](src)` 整段去掉（alt/src 都不该进剪贴板）；③ Markdown 链接降级为 `t u`
   *  （`t === u` 时只留 `u`，避免正文里重复一遍裸 URL）；④ 去 `**` 与行首 `#`；
   *  ⑤ ASCII 双引号规范成 `'`、`& < >` 转实体、换行转 `&#10;`——裸换行会让复制结果多出空行；
   *  引号不能靠实体逃逸，见下方实现处的根因说明。 */
  _plainTextAttr (md) {
    let s = typeof md === 'string' ? md : ''
    if (s === '') return ''
    // 行尾归一：CRLF 的 `\r` 留在属性值里虽然合法，但复制到剪贴板会带出不可见字符
    s = s.replace(/\r\n?/g, '\n')
    // ① 末尾「原文链接：…」段整行裁掉（htmlToMarkdown 的追加段与正文自带的同名尾行同一形态）
    const lines = s.split('\n')
    let tail = lines.length - 1
    while (tail >= 0 && lines[tail].trim() === '') tail--
    if (tail >= 0 && lines[tail].trim().startsWith('原文链接：')) s = lines.slice(0, tail).join('\n')
    // ②③ 图片丢弃 + 链接降级：先反向填三张「下一个未转义 `]` / `[` / `)`」的位置表，再单趟拼接。
    //    判据全部 O(1) 查表 ⇒ 10 万字符输入也是线性；不用 `\[([^\]]*)\]\(([^)]*)\)` 这类正则——
    //    它在「大量 `[` 且无闭合」的构造输入上会逐位回扫（O(n²)，本仓历史事故同型）。
    const n = s.length
    const nextClose = new Int32Array(n + 1).fill(-1)
    const nextOpen = new Int32Array(n + 1).fill(-1)
    const nextParen = new Int32Array(n + 1).fill(-1)
    const nextGt = new Int32Array(n + 1).fill(-1)
    for (let i = n - 1; i >= 0; i--) {
      const c = s[i]
      nextClose[i] = c === ']' && s[i - 1] !== '\\' ? i : nextClose[i + 1]
      nextOpen[i] = c === '[' && s[i - 1] !== '\\' ? i : nextOpen[i + 1]
      nextParen[i] = c === ')' ? i : nextParen[i + 1]
      nextGt[i] = c === '>' ? i : nextGt[i + 1]
    }
    let out = ''
    let pos = 0
    while (pos < n) {
      const lb = nextOpen[pos]
      if (lb === -1) { out += s.slice(pos); break }
      const rb = nextClose[lb + 1]
      // 目标串有两种形态：裸 URL `(u)`；含空格/括号/`]` 时 _mdDestination 用 `(<u>)` 包裹
      // （内部 `<`/`>` 已被转成 %3C/%3E，故首个 `>` 就是包裹结束）。按形态取目标区间。
      let destStart = rb + 2
      let destEnd = -1
      let close = -1
      if (rb !== -1 && s[rb + 1] === '(') {
        if (s[destStart] === '<') {
          const gt = nextGt[destStart + 1]
          if (gt !== -1 && s[gt + 1] === ')') { destStart += 1; destEnd = gt; close = gt + 1 }
        } else {
          destEnd = nextParen[destStart]
          close = destEnd
        }
      }
      // 只认本函数生成的那种 `[t](u)` / `![alt](src)`：正文自带方括号（`[已结束]`）时若照收，
      // label 会跨段落一路吞到后面真正的链接（把中间正文重复/打乱）——此时按字面保留、继续往后找。
      const nested = rb !== -1 && nextOpen[lb + 1] !== -1 && nextOpen[lb + 1] < rb
      if (close === -1 || nested) { out += s.slice(pos, lb + 1); pos = lb + 1; continue }
      const label = s.slice(lb + 1, rb)
      const dest = s.slice(destStart, destEnd)
      if (lb > pos && s[lb - 1] === '!') {
        out += s.slice(pos, lb - 1) // 图片：连 `!` 一起丢掉（保留 pos 之前的文本，不留下孤立 `!`）
      } else {
        // anchorText 为 Markdown 语法转义的 `\[` `\]` `\\` 在纯文本里还原成原字符
        const text = label.replace(/\\([\\[\]])/g, '$1')
        out += s.slice(pos, lb) + (text === dest ? dest : (text ? `${text} ${dest}` : dest))
      }
      pos = close + 1
    }
    s = out
    // ④ 去粗体标记与行首井号（htmlToMarkdown 产出 `**x**` / `## x`）
    s = s.replace(/\*\*/g, '').replace(/^#+[ \t]*/gm, '')
    // 图片/空段落留下的连空行收一收（复制到剪贴板的多余空行没有意义）
    s = s.replace(/\n{3,}/g, '\n\n').trim()
    // ⑤ 属性转义。ASCII 双引号在这里**不能**转成 `&quot;`：推送出口 xbk_pusher 对 desp 走的是
    //    `sanitizeDecodedHtml(decodeHtmlEntities(desp))`，而 decodeHtmlEntities 会递归解码到不动点
    //    （最多 8 轮）——`&quot;` / `&#34;` / `&#x22;` 任何写法都会被还原成裸 `"`，属性在第一个引号处
    //    被截断（生产缓存 10k 条中 46 条正文含 `"`，端到端全部截断，复制值只剩前半句）。故正文里的
    //    ASCII `"` 直接规范成 `'`（语义等价、可读性不受影响），载荷里不再出现任何会产生裸引号的字符。
    //    转义顺序：`&` 必须最先替换（否则会把后面生成的实体再转一次）；换行最后编码成 `&#10;`。
    s = s.replace(/"/g, "'")
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '&#10;')
  },

  /** v3.539：截断后保持尾部 `<copy>` 复制按钮完整（任何情况下不得产出半截 copy 标签）。
   *
   *  背景：v3.539 默认模板把正文同时放进 `{Html内容}` 与 `data-clipboard-text="{纯文本内容}"`，
   *  desp 长度约翻倍；pushOne 在 tuisong_replace 之后按 contentMax 截断，切点很容易落进
   *  `<copy data-clipboard-text="…">` 属性内部——`</copy>` 连同按钮一起消失，输出还留着未闭合的
   *  `data-clipboard-text="`（生产缓存抽样已见半截标签）。
   *
   *  纯函数（不读外部状态，截断能力来自注入的 Utils.truncateUtf16）：
   *  ① `truncatedText` 已含 `</copy>`（标签完整）→ 原样返回，短正文逐字不变；
   *  ② `fullText` 含完整 copy 标签而 `truncatedText` 没有 `</copy>`（切点进了标签）→ 裁到 `<copy`
   *  之前，用 `fullText` 的完整标签重建，属性值按剩余预算 `Utils.truncateUtf16` 截短并去掉尾部
   *  残缺实体（`&quot;`/`&#10;` 被切一半会让属性不可解析），结果总长 ≤ max 且属性闭合；
   *  ③ 剩余预算装不下 MIN_TRAILING_COPY_VALUE_CHARS 个字符 → 整段省略按钮（宁无按钮，不留残标签，
   *  也不让复制结果只剩半句话）；
   *  ④ 未切到标签（正文长度 ≤ max）或 `fullText` 没有完整标签 → 原样返回。
   *  `truncatedText` 必须是 `fullText` 的前缀（truncateUtf16 的返回性质）；不是前缀时不做重建。 */
  fitTrailingCopyTag (fullText, truncatedText, max) {
    const full = typeof fullText === 'string' ? fullText : ''
    const out = typeof truncatedText === 'string' ? truncatedText : ''
    if (full === '' || out === '') return out
    if (!Number.isFinite(max) || max <= 0) return out
    // ① 标签已经完整（短正文或切点恰在标签之后）：逐字返回
    if (out.includes('</copy>')) return out
    // 只认最后一个完整 copy 标签：模板按钮在尾部；正文自带的 copy 标签更早
    const copyStart = full.lastIndexOf('<copy')
    if (copyStart === -1) return out
    const closeTag = '</copy>'
    const copyEnd = full.indexOf(closeTag, copyStart)
    if (copyEnd === -1) return out
    // ④ 截断是 full 的前缀：长度没越过 '<copy' ⇒ 标签没被切到
    if (!full.startsWith(out) || out.length <= copyStart) return out
    const kept = out.slice(0, copyStart)
    const tagFull = full.slice(copyStart, copyEnd + closeTag.length)
    // 属性值区间 data-clipboard-text="…"：值内无裸引号（_plainTextAttr 已把正文的 `"` 规范成 `'`），
    // [^"]* 可整段切出
    const valueMatch = /data-clipboard-text="([^"]*)"/.exec(tagFull)
    if (!valueMatch) {
      // 无属性值的 copy 标签：整段放得下才留，放不下就省略（不留半截）
      return kept.length + tagFull.length <= max ? kept + tagFull : kept
    }
    const valueStart = valueMatch.index + valueMatch[0].indexOf('"') + 1
    const valueEnd = valueStart + valueMatch[1].length
    const prefix = tagFull.slice(0, valueStart)
    const suffix = tagFull.slice(valueEnd)
    const budget = max - kept.length - prefix.length - suffix.length
    // ③ 预算连 120 字符都装不下：整段省略按钮
    if (budget < MIN_TRAILING_COPY_VALUE_CHARS) return kept
    // ② 属性值按剩余预算截短；truncateUtf16 可能切在实体中间 ⇒ 去掉尾部残缺实体
    const value = Utils.truncateUtf16(valueMatch[1], budget).replace(/&[a-zA-Z#0-9]*$/, '')
    return kept + prefix + value + suffix
  },

  /** v3.539：删掉「空剪贴板」的 `<copy …>…</copy>` 按钮（纯图片帖的死按钮）。
   *
   *  背景：`{纯文本内容}` 是正文纯文本（图片整段丢掉），纯图片帖的 content_html 只有 `<img>`、
   *  content 也是空串 ⇒ 属性值空串，默认模板照样渲染出
   *  `<copy data-clipboard-text="" …>复制正文</copy>`——点一下复制不到任何东西（生产缓存 10k 条中
   *  1143 条、11.4% 是这种纯图片帖，且全部带 url，旧模板的按钮复制该 URL 是可用的）。
   *
   *  纯函数（不读外部状态）：只删 `data-clipboard-text` 为空值（`""` 或 `''`）的整段 copy 标签，
   *  连同其前**紧邻**的一个 `<br>`（否则正文尾部会留下一根孤立的换行）；大小写不敏感；开标签
   *  必须有 `>`、闭合必须有 `</copy>`，否则原样保留（绝不留半截标签）；无匹配时逐字返回原串。
   *  单趟扫描 + 少量 `indexOf`：10 万字符输入也是线性，不用跨标签的惰性量词正则。 */
  stripEmptyCopyTag (text) {
    const s = typeof text === 'string' ? text : ''
    if (s === '') return s
    // 大小写折叠必须**保长**：`s.toLowerCase()` 会把 U+0130（İ）拆成 i + 组合点（2 个码元），
    // lower 的下标整体右移 1 ⇒ 用 lower 求到的位置回原串切片会剪掉 `<` 留下半截 `<copy`。
    // 只折 ASCII A-Z（长度不变），因此扫描位置在两个串上同口径。
    const lower = s.replace(/[A-Z]/g, c => c.toLowerCase())
    const ranges = []
    let scan = 0
    while (scan < lower.length) {
      const openAt = lower.indexOf('<copy', scan)
      if (openAt === -1) break
      const gt = s.indexOf('>', openAt + 5)
      if (gt === -1) break // 没有 `>` 的开标签：不构成完整标签，原样保留
      // 只看开标签本身（到第一个 `>` 为止），空值属性必须出现在这里
      const isEmpty = /data-clipboard-text\s*=\s*(?:""|'')/.test(lower.slice(openAt, gt + 1))
      if (!isEmpty) { scan = gt + 1; continue }
      const closeAt = lower.indexOf('</copy>', gt + 1)
      if (closeAt === -1) { scan = gt + 1; continue } // 无闭合：整段保留，不切半截
      // 前导 `<br>`：只认紧邻（中间允许空白）的那一个，键值前面没有就不删
      let start = openAt
      const before = /<br\s*\/?>\s*$/i.exec(s.slice(Math.max(0, openAt - 16), openAt))
      if (before) start = openAt - before[0].length
      ranges.push([start, closeAt + '</copy>'.length])
      scan = closeAt + '</copy>'.length
    }
    if (ranges.length === 0) return s
    let out = ''
    let pos = 0
    for (const [from, to] of ranges) {
      out += s.slice(pos, from)
      pos = to
    }
    return out + s.slice(pos)
  },

  tuisong_replace (text, shuju) {
    // 防御：模板缺失/非字符串时转空串或字符串化，避免 text.includes 崩溃
    // v3.108 fuzz：String(嵌套 Symbol 数组) 崩 → 视为空模板
    try { text = text === undefined || text === null ? '' : String(text) } catch (e) { text = '' }
    const data = Utils.safeObjectCopy(shuju)

    if (data.category_name) data.catename = data.category_name
    if (data.category_id) data.cateid = data.category_id // 与 category_name→catename 对称（修复 {分类ID} 恒空）

    const timeSource = (data.posttime !== undefined && data.posttime !== null && data.posttime !== '')
      ? data.posttime
      : (data.shijianchuo !== undefined && data.shijianchuo !== null && data.shijianchuo !== '' ? data.shijianchuo : undefined)
    if (timeSource !== undefined && !data.datetime) {
      // 统一解析（v3.62 与 daysComputed 共用 parseTime，消除重复逻辑）：
      // 秒/毫秒时间戳、8 位日期、YYYY-MM-DD、ISO 全部同一口径
      const t = Utils.parseTime(timeSource)
      if (t === null || t < 0) {
        // 非法/负时间戳：不生成日期（留空），避免回退当前时间或 1969 误导
        data.datetime = undefined
        data.shorttime = undefined
      } else {
        const dt = new Date(t)
        // v3.115 时区统一：与 parseTime 的 UTC 解析口径一致——getUTC* 保证跨时区部署
        // 日期时间显示一致；顺带修复 getHours 无 add0（+8 时区输出 '1:30' 而非 '01:30'）
        data.datetime = `${dt.getUTCFullYear()}-${Utils.add0(dt.getUTCMonth() + 1)}-${Utils.add0(dt.getUTCDate())}`
        data.shorttime = `${Utils.add0(dt.getUTCHours())}:${Utils.add0(dt.getUTCMinutes())}`
      }
    }

    // 惰性计算：只有模板里真正用到 {Html内容} / {Markdown内容} / {纯文本内容} 时才跑一遍替换/正则，
    // 避免像 App.run 里那样对同一条数据分别调用 tuisong_replace 生成 text/desp 时，
    // 没用到 Markdown 的那次也白白算一遍 htmlToMarkdown
    // url 做 HTML 转义，避免特殊字符破坏 <a href="..."> 结构；换行先剥离（v3.85，与 linkText 口径一致）；非字符串视为无链接（R6-1）
    // 审查 2026-09-14 F-07 预备：保留 safeUrl 之前的原始值，用于区分「本来就没有 url」与
    // 「有 url 但被安全过滤掉（危险协议/非字符串）」——前者不该输出悬空「原文链接：」。
    const rawUrlInput = Utils.safeGet(data, 'url')
    const rawUrl = Utils.safeUrl(rawUrlInput)
    const safeHtmlUrl = rawUrl
    // escUrl 是 HTML 属性转义后的原样 URL：{Html内容} 的 href 与 CB1 的 {链接原文}（供 HTML 属性使用）共用
    const escUrl = safeHtmlUrl
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    // 与 htmlToMarkdown 口径一致：非字符串 content_html 视为空（避免 [object Object] 泄漏）
    // {Html内容} 会在 wxpusher 等通道以 HTML 类型渲染；实体解码后再次清理主动标签、事件属性和危险 URL，
    // 防止接口 content_html 中的 <script>/onerror 或 &lt;script&gt; 进入客户端渲染。
    const hasHtmlPlaceholder = text.includes('{Html内容}')
    const hasMarkdownPlaceholder = text.includes('{Markdown内容}')
    let rawHtml = ''
    if (hasHtmlPlaceholder || hasMarkdownPlaceholder) {
      // 惰性计算：仅在模板确实用到 {Html内容}/{Markdown内容} 时才做实体解码+清洗；
      // 模板只含 {标题} 时跳过，避免超长 content_html 全量清洗拖慢推送。
      let raw = data.content_html
      if (typeof raw !== 'string') raw = ''
      // 与 htmlToMarkdown 对齐：超长截断到 10 万字符，防未闭合主动标签堆叠导致回溯式 ReDoS。
      // C10-070：截断必须走 Utils.truncateUtf16——原先 raw.slice(0, 100000) 会在 10 万边界
      // 切断代理对，输出末字符退化成 U+FFFD（SYSTEM_CONTRACT.md:31 明确禁止按码元切断代理对）。
      if (raw.length > HTML_TEXT_MAX_LEN) raw = Utils.truncateUtf16(raw, HTML_TEXT_MAX_LEN)
      rawHtml = Utils.sanitizeDecodedHtml(Utils.decodeHtmlEntities(raw))
    }
    // {链接} 占位符 Markdown 安全化（v3.74）：与 htmlToMarkdown 的 mdUrl 同口径——
    // 含空格/括号/] 用 <> 包裹、剥离换行（原样输出会在 Markdown 链接场景破坏）。
    // PR 评审 #143-1：改为直接调用 _mdDestination，不再自留第二份包裹实现——那份漏了角括号编码，
    // 与锚点路径行为分叉（`https://x/a(b)>c` 会产出 `<https://x/a(b)>c>` 被提前截断）。
    const linkText = () => this._mdDestination(Utils.safeUrl(Utils.safeGet(data, 'url')))
    // {链接原文}（CB1）：给 HTML 属性（如 WxPusher 模板里的 <copy data-clipboard-text="…">）用的
    // 绝对 URL——_mdDestination 那层 Markdown 安全化（含空格/括号时用 <> 包裹）会污染属性值，故这里
    // 直接复用 escUrl（同一份 Utils.safeUrl 结果 + HTML 属性转义）：空 URL / 危险协议（javascript: 等）
    // 时 escUrl 为空串，占位符整体输出空，绝不会在属性里留下裸引号或可执行串。
    const linkRawText = () => escUrl
    // 审查 2026-09-14 F-07：无 url 时不再输出悬空的「原文链接：」，与 Markdown 路径（:419
    // mdUrl 为假则整段不追加）同口径。危险协议/非字符串 url 被 safeUrl 过滤后 rawUrlInput 仍非空，
    // 保留纯文本提示且不生成 href（test_filter「危险 URL 仍保留原文链接文本提示」）。
    const hasRawUrl = typeof rawUrlInput === 'string' && rawUrlInput.length > 0
    // v3.539：三段（正文 → 原文链接 → 复制按钮）紧凑排布。旧实现用 `<br>&nbsp;<br>&nbsp;<br>`
    // 在每段之间撑出大间距（用户线上反馈「间距过大」），改为段间只留两个 `<br>`，且不再输出 `&nbsp;`。
    const getContentHtml = () => safeHtmlUrl
      ? `${rawHtml}<br><br>原文链接：<a href="${escUrl}" target="_blank">${escUrl}</a>`
      : hasRawUrl
        ? `${rawHtml}<br><br>原文链接：`
        : rawHtml
    // {纯文本内容}（v3.539）：正文纯文本，供 `<copy data-clipboard-text="…">` 等 HTML 属性使用。
    // 与 {Html内容}/{Markdown内容} 同口径懒计算（模板没用到就完全不跑 htmlToMarkdown）；
    // 正文来源 content_html 优先，缺失/空串回退 content——纯文本帖常常只有 content 字段。
    const plainText = () => {
      let source = data.content_html
      if (typeof source !== 'string' || source === '') source = typeof data.content === 'string' ? data.content : ''
      if (source === '') return ''
      return this._plainTextAttr(this.htmlToMarkdown({ content_html: source, url: data.url }))
    }

    const map = {
      '{标题}': data.title,
      '{内容}': data.content,
      '{Html内容}': text.includes('{Html内容}') ? getContentHtml() : undefined,
      '{Markdown内容}': text.includes('{Markdown内容}') ? this.htmlToMarkdown(data) : undefined,
      // v3.539：正文纯文本（属性安全），与 {Markdown内容} 同源文本但去图片/链接语法、去 Markdown 标记
      '{纯文本内容}': text.includes('{纯文本内容}') ? plainText() : undefined,
      '{分类名}': data.catename,
      '{分类ID}': data.cateid,
      '{链接}': text.includes('{链接}') ? linkText() : undefined,
      // CB1：与 {链接} 同口径「模板用到才计算」；值不含 Markdown 的 <> 包裹，可直接放进 HTML 属性
      '{链接原文}': text.includes('{链接原文}') ? linkRawText() : undefined,
      '{日期}': data.datetime,
      '{时间}': data.shorttime,
      '{楼主}': data.louzhu,
      '{类目}': data.catename, // 与 {分类名} 统一来源（归一化后 catename 恒有值）
      '{价格}': data.price,
      '{商城}': data.mall_name,
      '{品牌}': data.brand,
      // v3.262：与 {链接}/{Html内容} 同口径走统一安全 URL 入口，防接口 pic 被污染为
      // javascript:/data: 等危险协议后原样进入模板（Markdown 图片/HTML 渲染通道）
      '{图片}': Utils.safeUrl(Utils.safeGet(data, 'pic'))
    }

    // 审查 2026-09-14 F-01：单趟替换——一次正则匹配模板里的所有占位符，回调查表取值拼接。
    // 原按 map 顺序逐条 split/join 时，前一条的替换结果会留在 text 里参与后续所有替换：数据值
    // 中的字面占位符会被再次替换（静默删字），甚至把 {Html内容} 序列放大到 GB 级并抛
    // RangeError 中断整轮推送。map 在替换前构建，故「模板用到某占位符才计算/启用」的语义不变。
    text = text.replace(TPL_PLACEHOLDER_RE, (key) => Utils.safeText(map[key]))
    // v3.110：输出统一清洗孤立代理（encodeURIComponent 会崩；所有模板路径受益）
    return Utils.sanitizeSurrogates(text)
  }
  }

  return Formatter
}

module.exports = { createFormatter }
