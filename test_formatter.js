'use strict'

// xbk_formatter.js 补测：HTML→Markdown 转换 + 模板替换
// 目标：提升变异测试分数，重点覆盖边界条件和反向断言
const assert = require('node:assert')
const { createFormatter } = require('./xbk_formatter')

// C5-024：夹具直接使用**生产** Utils（xbk_utils.createUtils），不再手写一份「更弱」的替身。
// 旧替身把 truncateUtf16 换成 slice（会切断代理对）、decodeHtmlEntities 只认 5 个命名实体、
// safeUrl 不看控制字符、sanitizeDecodedHtml 恒等——十余条断言验的其实是桩而不是产品；换回削弱版
// 替身时文件末的四条「产品语义」断言全红。
const { createUtils } = require('./xbk_utils')
const safeRe = (src, flags) => new RegExp(src, flags)
const Utils = createUtils({ fs: require('node:fs'), safeRe })
const formatter = createFormatter({ Utils, safeRe })

let pass = 0
let fail = 0
function check (name, fn) {
  try { fn(); pass++; console.log(`  ✅ ${name}`) } catch (e) { fail++; console.error(`  ❌ ${name}: ${e.message}`); process.exitCode = 1 }
}

console.log('=== xbk_formatter.js 测试 ===')

// ===== 1. 基础：空输入和非字符串输入 =====
check('空对象 → 空字符串', () => {
  assert.strictEqual(formatter.htmlToMarkdown({}), '')
})

check('content_html 为空串 → 空字符串', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '' }), '')
})

check('content_html 非字符串 → 空字符串（不返回 [object Object]）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 123 }), '')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: null }), '')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: undefined }), '')
})

check('shuju 为 null → 空字符串（不抛错）', () => {
  assert.strictEqual(formatter.htmlToMarkdown(null), '')
})

check('shuju 为 undefined → 空字符串（不抛错）', () => {
  assert.strictEqual(formatter.htmlToMarkdown(undefined), '')
})

// ===== 2. 纯文本（无 HTML 标签）=====
check('纯文本 → 原样返回（解码实体）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'Hello World' }), 'Hello World')
})

check('纯文本含 HTML 实体 → 解码', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'A &amp; B' }), 'A & B')
})

check('纯文本含 &lt; &gt; → 解码为 < >', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a &lt; b &gt; c' }), 'a < b > c')
})

// ===== 3. 标题 <h1>-<h6> =====
check('<h1> → # 标题', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<h1>标题</h1>' }), '# 标题')
})

check('<h2> → ## 标题', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<h2>副标题</h2>' }), '## 副标题')
})

check('<h6> → ###### 标题', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<h6>最小标题</h6>' }), '###### 最小标题')
})

check('<h7> 不识别 → 剥离标签保留文本', () => {
  const r = formatter.htmlToMarkdown({ content_html: '<h7>文本</h7>' })
  assert.ok(r.includes('文本'), '应保留文本')
})

// ===== 4. 链接 <a href> =====
check('<a href="url">text</a> → [text](url)', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://example.com">链接</a>' }),
    '[链接](https://example.com)'
  )
})

check('<a> 无 href → 只保留文本', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a>纯文本</a>' }), '纯文本')
})

check('<a href="javascript:alert(1)">x</a> → 危险协议剥离，只保留文本', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="javascript:alert(1)">危险</a>' }),
    '危险'
  )
})

check('<a href="data:text/html,...">x</a> → data 协议剥离', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="data:text/html,abc">数据</a>' }),
    '数据'
  )
})

// 审查 2026-09-14 F-04：闭合标签名后允许空白（HTML5 合法），此前 </a > 不被识别导致链接静默丢失
check('<a> 闭合标签带空格（</a >）→ 仍转换为链接', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://ok.com/1">t</a > tail' }),
    '[t](https://ok.com/1) tail'
  )
})

check('<a> 闭合标签含换行（</a\\n>）→ 仍转换为链接', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://ok.com/1">t</a\n> tail' }),
    '[t](https://ok.com/1) tail'
  )
})

check('<h1>x</h1 > → # 标题（标题闭合标签带空白）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<h1>x</h1 >tail' }), '# x\n\ntail')
})

// 审查 2026-09-14 F-05：锚点 href 与同函数 mdUrl 统一口径——含空白/括号用 <> 包裹
check('<a> href 含空格 → 目标用 <> 包裹（与原文链接口径一致）', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://ok.com/x y">t</a>' }),
    '[t](<https://ok.com/x y>)'
  )
})

check('<a> href 含左括号 → 目标用 <> 包裹', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://ok.com/a(b">t</a>' }),
    '[t](<https://ok.com/a(b>)'
  )
})

check('<a> href 无特殊字符 → 不加 <>（对照）', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://ok.com/e">t</a>' }),
    '[t](https://ok.com/e)'
  )
})

// PR 评审 #143-1：safeUrl 放行角括号，而角括号形式的 Markdown 目标内不允许未转义的 < / >——
// 不编码时 `https://x/a(b)>c` 会产出 `[t](<https://x/a(b)>c>)`，内嵌 > 提前终止目标、链接失效。
check('<a> href 含括号且含 > → 角括号编码，目标不被提前截断（#143）', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://x/a(b)>c">t</a>' }),
    '[t](<https://x/a(b)%3Ec>)'
  )
})

check('<a> href 含空格且含 < → 角括号编码（#143）', () => {
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: '<a href="https://x/a<b c">t</a>' }),
    '[t](<https://x/a%3Cb c>)'
  )
})

check('{链接} 占位符同口径：含角括号也编码（#143）', () => {
  assert.strictEqual(
    formatter.tuisong_replace('{链接}', { url: 'https://x/a(b)>c' }),
    '<https://x/a(b)%3Ec>'
  )
})

// ===== 5. 粗体 <b>/<strong> =====
check('<b>text</b> → **text**', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<b>粗体</b>' }), '**粗体**')
})

check('<strong>text</strong> → **text**', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<strong>粗体</strong>' }), '**粗体**')
})

// ===== 6. 换行 <br> =====
check('<br> → 换行', () => {
  const r = formatter.htmlToMarkdown({ content_html: 'a<br>b' })
  assert.ok(r.includes('a') && r.includes('b'), '应保留两行文本')
})

// ===== 7. 段落 <p> =====
check('<p>text</p> → 文本（标签剥离）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<p>段落</p>' }), '段落')
})

// ===== 8. script/style 移除 =====
check('<script>code</script> → 移除脚本', () => {
  const r = formatter.htmlToMarkdown({ content_html: 'before<script>alert(1)</script>after' })
  assert.ok(!r.includes('alert(1)'), '脚本内容应被移除')
  assert.ok(r.includes('before') && r.includes('after'), '前后文本应保留')
})

check('<style>css</style> → 移除样式', () => {
  const r = formatter.htmlToMarkdown({ content_html: 'before<style>body{}</style>after' })
  assert.ok(!r.includes('body{}'), '样式内容应被移除')
})

// ===== 9. 带 url 的原文链接 =====
check('带 url → 追加原文链接', () => {
  const r = formatter.htmlToMarkdown({ content_html: '内容', url: 'https://example.com/article' })
  assert.strictEqual(r, '内容\n\n原文链接：[https://example.com/article](https://example.com/article)')
})

check('带 url 且 url 含空格 → 原文链接用 <> 包裹', () => {
  const r = formatter.htmlToMarkdown({ content_html: '内容', url: 'https://example.com/a b' })
  assert.ok(r.includes('<https://example.com/a b>'), 'url 含空格应用 <> 包裹')
})

check('url 为 javascript: → 不追加原文链接', () => {
  const r = formatter.htmlToMarkdown({ content_html: '内容', url: 'javascript:alert(1)' })
  assert.ok(!r.includes('原文链接'), '危险 url 不应追加原文链接')
})

check('url 为空串 → 不追加原文链接', () => {
  const r = formatter.htmlToMarkdown({ content_html: '内容', url: '' })
  assert.ok(!r.includes('原文链接'), '空 url 不应追加原文链接')
})

// ===== 9b. {Html内容} 原文链接分支（审查 2026-09-14 F-07）=====
// 回归：safeUrl 过滤掉 url 后，原实现仍无条件拼接尾部「原文链接：」——
// 无 url 时输出悬空的提示，与 Markdown 路径（mdUrl 为假则整段不追加）口径不一致。
// 判定必须区分「本来就没有 url」（整段不追加）与「有 url 但被安全过滤」（保留纯文本提示、不生成 href）。
check('{Html内容} 无 url 字段 → 整段不追加原文链接（不再悬空）', () => {
  const r = formatter.tuisong_replace('{Html内容}', { content_html: '<p>正文</p>' })
  assert.strictEqual(r, '<p>正文</p>')
  assert.ok(!r.includes('原文链接'), `无 url 不应出现原文链接提示，实际: ${JSON.stringify(r)}`)
})

check('{Html内容} url 为空串 → 整段不追加原文链接', () => {
  assert.strictEqual(formatter.tuisong_replace('{Html内容}', { content_html: '正文', url: '' }), '正文')
})

check('{Html内容} url 为非字符串（数字/null/对象）→ 整段不追加原文链接', () => {
  assert.strictEqual(formatter.tuisong_replace('{Html内容}', { content_html: '正文', url: 123 }), '正文')
  assert.strictEqual(formatter.tuisong_replace('{Html内容}', { content_html: '正文', url: null }), '正文')
  assert.strictEqual(formatter.tuisong_replace('{Html内容}', { content_html: '正文', url: { href: 'https://x' } }), '正文')
})

check('{Html内容} 危险协议 url → 保留纯文本提示但不生成 href（对照无 url 分支）', () => {
  const r = formatter.tuisong_replace('{Html内容}', { content_html: '<p>x</p>', url: 'javascript:alert(1)' })
  assert.ok(r.includes('原文链接：'), `危险 url（原始值非空）仍应保留纯文本提示，实际: ${JSON.stringify(r)}`)
  assert.ok(!/href\s*=/.test(r), '危险 url 不应生成 href')
  assert.ok(!r.includes('javascript:'), '危险协议原文不应出现在输出里')
})

check('{Html内容} 合法 url → 仍生成可点击原文链接（对照，首分支不变）', () => {
  const r = formatter.tuisong_replace('{Html内容}', { content_html: '正文', url: 'https://example.com/a' })
  assert.strictEqual(r,
    '正文<br><br>原文链接：<a href="https://example.com/a" target="_blank">https://example.com/a</a>')
})

// ===== 10. 复杂混合 HTML =====
check('混合 HTML：标题 + 链接 + 粗体', () => {
  const html = '<h1>标题</h1><p>这是<b>粗体</b>和<a href="https://x.com">链接</a></p>'
  const r = formatter.htmlToMarkdown({ content_html: html })
  assert.ok(r.includes('# 标题'), '应包含标题')
  assert.ok(r.includes('**粗体**'), '应包含粗体')
  assert.ok(r.includes('[链接](https://x.com)'), '应包含链接')
})

// ===== 10b. 未知标签闭合探测：二次方防护与语义保持（审查 2026-09-14 F-02）=====
check('未知标签堆叠：10 万个 <x> 的耗时上界（原实现单串全扫实测 ~9.9s）', () => {
  const t0 = Date.now()
  formatter.htmlToMarkdown({ content_html: '<x>'.repeat(100000) })
  const dt = Date.now() - t0
  // 入口 100k 截断后仍有 33333 个未知开标签：建表 + 二分查询应远快于旧的逐标签全串 indexOf
  assert.ok(dt < 2000, `耗时 ${dt}ms 应在 2000ms 内`)
})

check('未知标签配对：同名闭合整体剥离，错配/未闭合仍原样保留', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</x>' }), 'a')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</y>b</x>' }), 'a</y>b')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a </world> b' }), 'a </world> b')
})

check('未知标签闭合：属性值内的 </font 不算配对闭合', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<font title="</font>">a</font>' }), 'a')
})

// ===== 10b. 审查 2026-09-14 F-03：属性值引号语义 =====
check('F-03：未加引号的属性值里的撇号不再吞掉后续 <a>/<h1>', () => {
  // 未加引号的属性值（class=don't）里的撇号曾被当引号起点，把其后到串内下一个引号
  // 之间的所有开标签都标成「属性值内」→ 链接/标题被跳过（对照 <div data-x=1> 同形态）。
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: "<div class=don't><a href=https://ok.com/1>t</a>" }),
    '[t](https://ok.com/1)')
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: "<div class=don't><h1>H</h1>" }),
    '# H')
  assert.strictEqual(
    formatter.htmlToMarkdown({ content_html: "it's <a href=https://ok.com/2>t</a>" }),
    "it's [t](https://ok.com/2)")
})

check('F-03：= 之后的引号仍是属性值区间（对照：不回归 v3.263 属性值保护）', () => {
  const spans = formatter._quotedAttrSpans('<div a="b">')
  assert.ok(spans.has(8) && spans.size === 1, `= 后的引号应标记属性值区间，实际 ${JSON.stringify([...spans])}`)
  assert.strictEqual(formatter._quotedAttrSpans("<div class=don't>").size, 0, '未加引号的属性值不产生区间')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<font title="</font>">a</font>' }), 'a')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<div data-x="<a href="https://x">text</a>' }), 'text')
})

// ===== 11. formatTemplate 模板替换 =====
check('formatTemplate: {标题} 替换', () => {
  const r = formatter.tuisong_replace('标题：{标题}', { title: '测试标题' })
  assert.strictEqual(r, '标题：测试标题')
})

check('formatTemplate: {内容} 替换', () => {
  const r = formatter.tuisong_replace('内容：{内容}', { content: '测试内容' })
  assert.strictEqual(r, '内容：测试内容')
})

check('formatTemplate: {链接} 替换', () => {
  const r = formatter.tuisong_replace('链接：{链接}', { url: 'https://example.com' })
  assert.strictEqual(r, '链接：https://example.com')
})

check('formatTemplate: {链接} url 含空格 → <> 包裹', () => {
  const r = formatter.tuisong_replace('{链接}', { url: 'https://example.com/a b' })
  assert.strictEqual(r, '<https://example.com/a b>')
})

check('formatTemplate: {链接} 危险 url → 空', () => {
  const r = formatter.tuisong_replace('{链接}', { url: 'javascript:alert(1)' })
  assert.strictEqual(r, '')
})

// ===== 11b. {链接原文}（CB1）：给 HTML 属性用的原样绝对 URL =====
// 为什么单独一个占位符：{链接} 走 _mdDestination 的 Markdown 安全化（含空格/括号时用 <> 包裹），
// 值放进 HTML 属性会把角括号带进 data-clipboard-text、复制到剪贴板的就不是纯 URL。
check('{链接原文} 在 <copy data-clipboard-text> 里输出完整绝对 URL，且形态与 {链接} 不同（无 <> 包裹）', () => {
  const url = 'https://example.com/a(b)?q=1'
  const tpl = '<copy data-clipboard-text="{链接原文}">复制链接</copy>'
  assert.strictEqual(formatter.tuisong_replace(tpl, { url }), `<copy data-clipboard-text="${url}">复制链接</copy>`)
  // 同一 URL 下 {链接} 带 <> 包裹（对照：若 {链接原文} 复用了 {链接} 的实现，这条会变红）
  const md = formatter.tuisong_replace('{链接}', { url })
  assert.strictEqual(md, `<${url}>`)
  const raw = formatter.tuisong_replace('{链接原文}', { url })
  assert.notStrictEqual(raw, md)
  assert.ok(!raw.includes('<') && !raw.includes('>'), `{链接原文} 不得带 Markdown 角括号包裹: ${raw}`)
})

check('{链接原文} URL 含 " & < 时属性值被转义，HTML 属性不被裸引号截断（可解析回原 URL）', () => {
  const url = 'https://example.com/a"b&c<d>e'
  const html = formatter.tuisong_replace('<copy data-clipboard-text="{链接原文}">复制链接</copy>', { url })
  // 「属性值内不含裸引号」的解析器必须能整段切出来——裸 " 会让属性提前闭合、按钮被拆成两段
  const m = html.match(/^<copy data-clipboard-text="([^"]*)">复制链接<\/copy>$/)
  assert.ok(m, `属性必须闭合且值内无裸引号: ${html}`)
  assert.ok(!m[1].includes('"'), '属性值内不得残留裸双引号')
  // 实体解码后必须逐字还原成原始绝对 URL（不丢字符、不改写）
  assert.strictEqual(Utils.decodeHtmlEntities(m[1]), url)
})

check('正文含 <copy data-clipboard-text> 时清洗不剥离（按钮能活到推送正文的前提）', () => {
  const body = '<p>正文</p><copy data-clipboard-text="https://example.com/x?y=1" style="color:#fff">复制链接</copy>'
  const out = Utils.sanitizeDecodedHtml(body)
  assert.ok(out.includes('<copy'), 'copy 开标签必须保留')
  assert.ok(out.includes('</copy>'), 'copy 闭标签必须保留')
  assert.ok(out.includes('data-clipboard-text="https://example.com/x?y=1"'), 'data-clipboard-text 属性与值必须原样保留')
  assert.ok(out.includes('>复制链接</copy>'), '按钮文案必须保留')
  // 端到端：{Html内容} 通道产出同样保留按钮（默认模板走的就是这条路径）
  const rendered = formatter.tuisong_replace('{Html内容}', { content_html: body })
  assert.ok(rendered.includes('<copy data-clipboard-text="https://example.com/x?y=1"'), `{Html内容} 渲染后按钮必须还在: ${rendered}`)
  // 同一次清洗里主动标签仍必须被清掉（证明不是「整段 HTML 放行」）
  const dirty = Utils.sanitizeDecodedHtml('<script>x</script><copy data-clipboard-text="u">t</copy>')
  assert.ok(!dirty.includes('<script'), `主动标签仍须剥离: ${dirty}`)
  assert.ok(dirty.includes('<copy'), '主动标签剥离不得连带删掉 copy')
})

check('{链接原文} 危险协议/空值 → 输出空，按钮属性为空而不是可执行串', () => {
  const tpl = '<copy data-clipboard-text="{链接原文}">复制链接</copy>'
  // 正控：同一模板在合法 URL 下必须填满属性（否则下面的「空」可能只是占位符没被替换）
  assert.strictEqual(formatter.tuisong_replace(tpl, { url: 'https://example.com/ok' }), '<copy data-clipboard-text="https://example.com/ok">复制链接</copy>')
  for (const url of ['javascript:alert(1)', ' java\nscript:alert(1)', 'data:text/html,<script>x</script>', '', undefined, null, 123, { href: 'https://x' }]) {
    const html = formatter.tuisong_replace(tpl, { url })
    assert.strictEqual(html, '<copy data-clipboard-text="">复制链接</copy>', `危险/空 URL 必须渲染成空属性: ${JSON.stringify(url)} → ${html}`)
    assert.ok(!/javascript:|data:text/i.test(html), `不得残留可执行串: ${html}`)
  }
})

// ===== 11c. {纯文本内容}（CB2）：正文纯文本，供 <copy data-clipboard-text> 用 =====
// 语义：content_html（缺失/空串回退 content）→ htmlToMarkdown → 去图片/降级链接/去 Markdown 标记
// → ASCII 双引号规范成 ' + 属性转义（& < >）+ 换行 &#10;。默认模板的「复制正文」按钮就吃这个值。
// 引号必须规范成 ' 而不能转 &quot;：出口 decodeHtmlEntities 递归解码到不动点，实体一定被还原成裸引号。
const PLAIN_BODY = '<h2>标题</h2><p>正文 <b>加粗</b> 与 <a href="https://example.com/buy?a=1">购买入口</a></p><p><img src="https://img.example/i.jpg" alt="图"></p>'

check('{纯文本内容} 输出正文与 URL，且不留 原文链接/图片/Markdown 语法/HTML 标签', () => {
  const out = formatter.tuisong_replace('<copy data-clipboard-text="{纯文本内容}">复制正文</copy>', {
    content_html: PLAIN_BODY,
    url: 'https://example.com/post'
  })
  assert.ok(out.includes('标题'), `应含正文标题: ${out}`)
  assert.ok(out.includes('正文 加粗 与 购买入口'), `应含正文文本（粗体标记已去掉）: ${out}`)
  assert.ok(out.includes('https://example.com/buy?a=1'), `应含正文里的 URL: ${out}`)
  // 推送出口追加的尾巴不属于正文；图片与 Markdown/HTML 语法也不该进剪贴板
  assert.ok(!out.includes('原文链接'), `不得含推送出口追加的原文链接段: ${out}`)
  assert.ok(!out.includes('<img'), `不得含 img 标签: ${out}`)
  assert.ok(!out.includes('!['), `不得含 Markdown 图片语法: ${out}`)
  assert.ok(!out.includes('**'), `不得含粗体标记: ${out}`)
  assert.ok(!out.includes('<a '), `不得含锚点标签: ${out}`)
  assert.ok(!out.includes('img.example'), `图片 URL 不得进纯文本: ${out}`)
  // content 回退：纯文本帖只有 content 字段时也要能复制正文
  assert.strictEqual(formatter.tuisong_replace('{纯文本内容}', { content: '纯文本正文' }), '纯文本正文')
})

// 默认模板取生产配置（同一对象，test_utils_pure/test_filter 另有两处逐字契约断言）。
// 端到端用例必须走真实默认模板，否则「属性被出口解码截断」这条线上故障复现不出来。
const DEFAULT_CONTENT_TPL = require('./xbk_function_v3').Config.template.content

check('{纯文本内容} 正文含 " < & 时属性可整段捕获，引号规范成 \' 而不输出 &quot;（A8）', () => {
  const out = formatter.tuisong_replace('<copy data-clipboard-text="{纯文本内容}">复制正文</copy>', {
    content_html: '<p>价格 <100 元 & "特价"</p>',
    url: 'https://example.com/p'
  })
  // 核心断言：属性从 data-clipboard-text=" 到闭合 "> 必须能被 [^"]* 整段切出（值内无裸引号）
  const m = /data-clipboard-text="([^"]*)"\s*>/.exec(out)
  assert.ok(m, `属性必须可被 data-clipboard-text="([^"]*)" 整段捕获: ${out}`)
  assert.ok(m[1] !== '', `属性值不得为空: ${out}`)
  assert.ok(!m[1].includes('"'), '属性值内不得残留裸双引号')
  // 出口 decodeHtmlEntities 递归解码：任何引号实体都会变回裸引号，故不得再输出 &quot;（也不得用 &#34;/&#x22;）
  assert.ok(!m[1].includes('&quot;') && !m[1].includes('&#34;') && !m[1].includes('&#x22;'), `属性值内不得出现任何引号实体: ${m[1]}`)
  assert.ok(m[1].includes('&lt;') && m[1].includes('&amp;'), `" < & 中 < 与 & 仍须转实体: ${m[1]}`)
  // 解码后逐字等于期望正文：ASCII 双引号已规范成单引号，< 与 & 原样还原
  assert.strictEqual(Utils.decodeHtmlEntities(m[1]), "价格 <100 元 & '特价'")
})

check('A8 端到端：含 " 的正文渲染默认模板后，走真实出口解码链仍能整段捕获属性值', () => {
  const body = '<p>点击右上角"•••"-点"在浏览器打开"</p>'
  const desp = formatter.tuisong_replace(DEFAULT_CONTENT_TPL, { content_html: body, url: 'https://example.com/p' })
  // 推送出口 xbk_pusher 的实际形态：先递归解码实体，再清洗解码产物（不加这一步测不出线上截断）
  const exported = Utils.sanitizeDecodedHtml(Utils.decodeHtmlEntities(desp))
  const m = /data-clipboard-text="([^"]*)"/.exec(exported)
  assert.ok(m, `出口链之后属性仍必须可整段捕获（不得在第一个引号处截断）: ${exported}`)
  assert.ok(!m[1].includes('"'), `出口解码后属性值内不得出现裸双引号: ${m[1]}`)
  // 值内 &#10;/实体被出口解码成原字符，期望正文逐字还原（引号已变单引号）
  assert.strictEqual(m[1], "点击右上角'•••'-点'在浏览器打开'")
  // 按钮结构与样式属性必须完整（截断会连带吃掉 </copy> 与 style）
  assert.ok(exported.includes('<copy data-clipboard-text='), `按钮开标签必须还在: ${exported}`)
  assert.ok(exported.includes('</copy>'), `按钮闭合必须还在: ${exported}`)
  assert.ok(exported.includes('border-radius:999px'), `style 属性必须完整: ${exported}`)
  assert.ok(exported.includes('>复制正文</copy>'), `按钮文案必须还在: ${exported}`)
})

check('{纯文本内容} 换行编码成 &#10;（裸换行进属性会让复制结果多出空行）', () => {
  const out = formatter.tuisong_replace('<copy data-clipboard-text="{纯文本内容}">复制正文</copy>', {
    content_html: '<p>第一行</p><p>第二行</p>',
    url: 'https://example.com/p'
  })
  const m = out.match(/^<copy data-clipboard-text="([^"]*)">复制正文<\/copy>$/)
  assert.ok(m, `属性必须闭合: ${out}`)
  assert.ok(m[1].includes('&#10;'), `换行必须编码成 &#10;: ${m[1]}`)
  assert.ok(!m[1].includes('\n') && !m[1].includes('\r'), `属性值内不得有裸换行: ${JSON.stringify(m[1])}`)
  assert.ok(m[1].includes('第一行') && m[1].includes('第二行'), `两行正文都要在: ${m[1]}`)
})

check('{纯文本内容} 正文里的图片整段去掉（图片 URL 不进剪贴板）', () => {
  const out = formatter.tuisong_replace('{纯文本内容}', {
    content_html: '<p>前</p><p><img src="https://img.example/secret.png" alt="海报"></p><p>后</p>'
  })
  assert.ok(out.includes('前') && out.includes('后'), `正文文本必须保留: ${out}`)
  assert.ok(!out.includes('secret.png') && !out.includes('img.example'), `图片 URL 不得出现: ${out}`)
  assert.ok(!out.includes('![') && !out.includes('海报'), `图片语法与 alt 都不该复制出去: ${out}`)
})

check('{Html内容} 间距收紧：不含 &nbsp;，且「原文链接」前恰为两个 <br>（防回退成大间距）', () => {
  const r = formatter.tuisong_replace('{Html内容}', { content_html: '正文', url: 'https://example.com/a' })
  assert.strictEqual(r, '正文<br><br>原文链接：<a href="https://example.com/a" target="_blank">https://example.com/a</a>')
  assert.ok(!r.includes('&nbsp;'), `不得再输出 &nbsp;: ${r}`)
  const idx = r.indexOf('原文链接：')
  assert.ok(idx > 0, '必须仍输出原文链接段')
  assert.strictEqual(r.slice(0, idx), '正文<br><br>', `原文链接前恰为两个 <br>: ${JSON.stringify(r.slice(0, idx))}`)
  assert.ok(!/<\/a><br/.test(r), `链接后不得再补 <br>（按钮紧跟其后）: ${r}`)
  // 无可用 URL 但原始值非空的提示分支同口径（不再有尾部空行）
  assert.strictEqual(formatter.tuisong_replace('{Html内容}', { content_html: '正文', url: 'javascript:alert(1)' }), '正文<br><br>原文链接：')
})

check('{纯文本内容} 正文自带方括号时不误吞后续正文（`[已结束]` 不得跨段匹配到后面的链接）', () => {
  const out = formatter.tuisong_replace('{纯文本内容}', {
    content_html: '<p>【作业】[已结束] 活动</p><p><a href="https://example.com/x">查看</a></p>'
  })
  assert.strictEqual(Utils.decodeHtmlEntities(out), '【作业】[已结束] 活动\n\n查看 https://example.com/x')
})

check('{纯文本内容} 含括号/空格的 URL（_mdDestination 的 <> 包裹形态）降级后仍是完整 URL', () => {
  const out = formatter.tuisong_replace('{纯文本内容}', {
    content_html: '<p><a href="https://example.com/a(b)c">点我</a></p>'
  })
  assert.strictEqual(Utils.decodeHtmlEntities(out), '点我 https://example.com/a(b)c')
})

check('TPL_PLACEHOLDER_RE 覆盖 {纯文本内容}（漏加会原样输出占位符字面量）', () => {
  // 空数据：占位符若未进正则，输出会是字面量 '{纯文本内容}' 而不是空串
  assert.strictEqual(formatter.tuisong_replace('{纯文本内容}', {}), '')
  const out = formatter.tuisong_replace('前{纯文本内容}后', { content_html: '<p>中间</p>' })
  assert.ok(!out.includes('{纯文本内容}'), `占位符必须被替换: ${out}`)
  assert.strictEqual(out, '前中间后')
})

// ===== 11d. 截断后的 copy 按钮完整性（v3.539 / FIX-1）=====
// 背景：默认模板把正文同时放进 {Html内容} 与 data-clipboard-text="{纯文本内容}"，desp 约翻倍；
// pushOne 按 contentMax=3000 截断时切点会落进 <copy> 属性内部 ⇒ 按钮与 </copy> 消失、属性未闭合。
// 这里用**生产默认模板**（DEFAULT_CONTENT_TPL，见 11c 顶部）+ 生产 Utils.truncateUtf16 复现 pushOne 的两步。
function renderDefault (body) {
  const item = { title: '标题', content_html: body, url: 'https://example.com/p' }
  const full = Utils.sanitizeSurrogates(formatter.tuisong_replace(DEFAULT_CONTENT_TPL, item))
  return { full, desp: Utils.truncateUtf16(full, 3000) }
}

check('默认模板 + 2000 字正文：contentMax 截断后 copy 标签完整、属性可完整捕获且值为正文前缀', () => {
  const body = 'A'.repeat(2000)
  const { full, desp } = renderDefault(body)
  assert.ok(!desp.includes('</copy>'), `前置：2000 字正文在 3000 截断下必须切进 copy 标签（否则本用例验不到修复）: ${desp.slice(-60)}`)
  const fixed = formatter.fitTrailingCopyTag(full, desp, 3000)
  assert.ok(fixed.length <= 3000, `修复后长度必须 ≤ 3000，实际 ${fixed.length}`)
  assert.ok(fixed.includes('</copy>'), `按钮必须完整保留: ${fixed.slice(-60)}`)
  assert.ok(!/data-clipboard-text="[^"]*$/.test(fixed), '不得留下未闭合的 data-clipboard-text="')
  const m = fixed.match(/data-clipboard-text="([^"]*)"/)
  assert.ok(m, `属性必须可被 data-clipboard-text="([^"]*)" 完整捕获: ${fixed.slice(-80)}`)
  assert.ok(fixed.endsWith('复制正文</copy>'), `按钮必须完整且闭合在尾部: ${fixed.slice(-60)}`)
  const value = Utils.decodeHtmlEntities(m[1])
  assert.ok(value.length > 0 && body.startsWith(value), `属性值必须是正文前缀（实际 ${value.length} 字符）`)
})

check('默认模板 + 2800 字正文：按钮要么完整要么整段省略，绝不出现半截 data-clipboard-text="', () => {
  const { full, desp } = renderDefault('B'.repeat(2800))
  assert.ok(!desp.includes('</copy>'), '前置：2800 字正文在 3000 截断下必须切进 copy 标签')
  const fixed = formatter.fitTrailingCopyTag(full, desp, 3000)
  assert.ok(fixed.length <= 3000, `修复后长度必须 ≤ 3000，实际 ${fixed.length}`)
  assert.ok(!/data-clipboard-text="[^"]*$/.test(fixed), `不得留下未闭合属性: ${fixed.slice(-80)}`)
  if (fixed.includes('<copy')) {
    // 保留按钮的唯一合法形态：完整开闭标签，属性值可被解析器整段切出
    assert.ok(fixed.includes('</copy>'), '出现 <copy 就必须有 </copy>')
    const m = fixed.match(/data-clipboard-text="([^"]*)"/)
    assert.ok(m, `属性必须可被 data-clipboard-text="([^"]*)" 完整捕获: ${fixed.slice(-80)}`)
    assert.ok(fixed.endsWith('复制正文</copy>'), `按钮必须完整且闭合在尾部: ${fixed.slice(-60)}`)
    assert.ok('B'.repeat(2800).startsWith(Utils.decodeHtmlEntities(m[1])), '属性值必须是正文前缀')
  } else {
    assert.ok(!fixed.includes('data-clipboard-text'), '省略按钮时不得残留属性碎片')
  }
})

check('默认模板 + 短正文（≤contentMax）：fitTrailingCopyTag 逐字原样返回（短正文零变化）', () => {
  const { full, desp } = renderDefault('短正文'.repeat(10))
  assert.ok(full.length <= 3000, `前置：短正文不应触发截断，实际 ${full.length}`)
  assert.strictEqual(desp, full)
  assert.ok(full.includes('</copy>'), '短正文的按钮本来就完整')
  assert.strictEqual(formatter.fitTrailingCopyTag(full, desp, 3000), desp, '短正文输出必须逐字不变')
  // 已含 </copy> 的任意输入直接原样返回（幂等）
  assert.strictEqual(formatter.fitTrailingCopyTag(full, 'x</copy>y', 3000), 'x</copy>y')
})

check('截断切在实体中间：重建的属性值去掉尾部残缺实体，标签仍闭合且长度 ≤ max', () => {
  const head = '<p>正文</p>'
  const filler = 'x'.repeat(200)
  const value = filler + '&amp;def'
  const tag = '<copy data-clipboard-text="' + value + '">复制正文</copy>'
  const full = head + tag
  // 模拟 truncateUtf16 把 `x…x&amp;` 切成 `x…x&a`（切点落在实体内部）；预算 202 仍 ≥120
  const cutAt = filler.length + 2
  const desp = head + tag.slice(0, tag.indexOf(value) + cutAt)
  const max = head.length + (tag.length - value.length) + cutAt
  const fixed = formatter.fitTrailingCopyTag(full, desp, max)
  const m = fixed.match(/data-clipboard-text="([^"]*)"/)
  assert.ok(m, `属性必须可完整捕获: ${fixed}`)
  assert.strictEqual(m[1], filler, `残缺实体必须整体去掉（不得留下 &、&a、&amp 半截）: ${m[1].slice(-10)}`)
  assert.ok(fixed.endsWith('复制正文</copy>'), '按钮必须完整闭合')
  assert.ok(fixed.length <= max, `长度必须 ≤ max，实际 ${fixed.length}`)
})

// ===== 11e. 空剪贴板按钮的剥离（v3.539 / C2）=====
// 纯图片帖：content_html 只有 <img>、content 为空 ⇒ {纯文本内容} 为空串，默认模板渲染出
// data-clipboard-text="" 的死按钮。xbk_app.pushOne 在 desp 定稿后调 Formatter.stripEmptyCopyTag 收口。
check('stripEmptyCopyTag：空值 copy 标签整段删除（双/单引号空值、大小写不敏感、连同前导 <br>）', () => {
  const tpl = '正文<br><copy data-clipboard-text="" style="color:#fff">复制正文</copy>'
  assert.strictEqual(formatter.stripEmptyCopyTag(tpl), '正文')
  assert.strictEqual(formatter.stripEmptyCopyTag("正文<br><copy data-clipboard-text=''>复制正文</copy>"), '正文')
  // 大小写不敏感
  assert.strictEqual(formatter.stripEmptyCopyTag('正文<br><COPY DATA-CLIPBOARD-TEXT="" STYLE="x">复制正文</COPY>'), '正文')
  // 前导 <br> 只删一个：正文自己的换行保留
  assert.strictEqual(formatter.stripEmptyCopyTag('A<br><br><copy data-clipboard-text="">b</copy>'), 'A<br>')
  // 没有前导 <br> 时只删标签本身，标签后的文本逐字保留
  assert.strictEqual(formatter.stripEmptyCopyTag('A<copy data-clipboard-text="">b</copy>C'), 'AC')
  // 空串输入
  assert.strictEqual(formatter.stripEmptyCopyTag(''), '')
})

check('stripEmptyCopyTag：有值的 copy 标签逐字不动（不得误删可用的复制按钮）', () => {
  const keep = '正文<br><copy data-clipboard-text="原文" style="color:#fff">复制正文</copy>'
  assert.strictEqual(formatter.stripEmptyCopyTag(keep), keep)
  // 值只有空白也不算空值（生产语义：空串才无内容可复制）
  const blank = '<copy data-clipboard-text=" ">复制正文</copy>'
  assert.strictEqual(formatter.stripEmptyCopyTag(blank), blank)
})

check('stripEmptyCopyTag：无 copy / 畸形标签的文本逐字不变（绝不产出半截标签）', () => {
  const plain = '正文<br>原文链接：<a href="https://example.com/p">https://example.com/p</a>'
  assert.strictEqual(formatter.stripEmptyCopyTag(plain), plain)
  // 无闭合：整段保留（删开标签会留下孤立的 </copy> 文案）
  const noClose = 'A<br><copy data-clipboard-text="">复制正文'
  assert.strictEqual(formatter.stripEmptyCopyTag(noClose), noClose)
  // 开标签没有 `>`：不构成完整标签
  const noGt = 'A<br><copy data-clipboard-text=""'
  assert.strictEqual(formatter.stripEmptyCopyTag(noGt), noGt)
  // 非字符串输入按空串处理（与同文件其余纯函数同口径）
  assert.strictEqual(formatter.stripEmptyCopyTag(undefined), '')
})

check('stripEmptyCopyTag：U+0130（İ）不得让大小写折叠错位（折叠必须保长，绝不剪出半截标签）', () => {
  // İ 小写化成 2 个码元（i + 组合点），旧实现拿 s.toLowerCase() 的下标回原串切片 ⇒ 位置右移 1，
  // 只删掉 `copy data-…` 而留下裸 `<`。折叠只折 ASCII A-Z，长度不变，位置两串同口径。
  const s = 'İ<br><copy data-clipboard-text="">复制正文</copy>'
  const out = formatter.stripEmptyCopyTag(s)
  assert.strictEqual(out, 'İ', `空值标签必须整段删掉（含前导 <br>），İ 原样保留: ${JSON.stringify(out)}`)
  assert.ok(out.includes('İ'), 'İ 必须原样保留')
  assert.ok(!out.includes('<'), `不得留下半截 <copy: ${JSON.stringify(out)}`)
  // 标签前有正文（无 <br>）：同样整段删除，不得留半截
  assert.strictEqual(formatter.stripEmptyCopyTag('İ 正文<copy data-clipboard-text="">复制正文</copy>'), 'İ 正文')
})

check('formatTemplate: 多个占位符同时替换', () => {
  const text = '{标题} - {日期} - {楼主}'
  const r = formatter.tuisong_replace(text, { title: '标题', datetime: '2026-09-08', louzhu: '楼主' })
  assert.strictEqual(r, '标题 - 2026-09-08 - 楼主')
})

check('formatTemplate: 占位符值为 undefined → 空串', () => {
  const r = formatter.tuisong_replace('{价格}', {})
  assert.strictEqual(r, '')
})

check('formatTemplate: 无占位符 → 原样返回', () => {
  const r = formatter.tuisong_replace('纯文本无占位符', { title: 'x' })
  assert.strictEqual(r, '纯文本无占位符')
})

// 审查 2026-09-14 F-01：单趟替换——插入的数据值不再被后续占位符二次扫描
check('formatTemplate: 数据值里的字面占位符 → 原样保留（不静默删字）', () => {
  assert.strictEqual(formatter.tuisong_replace('[{内容}]', { content: 'a{Html内容}b' }), '[a{Html内容}b]')
})

check('formatTemplate: 正文含后续占位符 → 不被其它字段值替换', () => {
  const r = formatter.tuisong_replace('[{内容}]|{链接}', { content: 'a{链接}b', url: 'https://ok.com/1' })
  assert.strictEqual(r, '[a{链接}b]|https://ok.com/1')
})

check('formatTemplate: {标题} 值含 {内容} → 不平铺进正文', () => {
  const r = formatter.tuisong_replace('[{标题}]|[{内容}]', { title: 'T{内容}', content: 'C' })
  assert.strictEqual(r, '[T{内容}]|[C]')
})

check('formatTemplate: 正文占位符序列不被清空（模板未用 {Html内容} 时原样保留）', () => {
  const content = '{Html内容}'.repeat(2000)
  const r = formatter.tuisong_replace('{内容}', { content, content_html: 'H'.repeat(100000) })
  assert.strictEqual(r, content)
})

check('formatTemplate: {内容}+{Html内容} 同时使用 → 输出长度受控不放大', () => {
  const content = '{Html内容}'.repeat(2000)
  const r = formatter.tuisong_replace('{内容}|{Html内容}', { content, content_html: 'H'.repeat(100000) })
  // 旧实现先插入 content、再让 2000 处字面 {Html内容} 各展开 10 万字符 → 2 亿字符并可能抛 RangeError
  assert.ok(r.length < 150000, `输出长度应受控，实际 ${r.length}`)
})

// ===== 12. 内部方法边界测试（提升变异分数）=====
check('_finalizeMd: undefined → 空串', () => {
  assert.strictEqual(formatter._finalizeMd(undefined), '')
})

check('_finalizeMd: null → 空串', () => {
  assert.strictEqual(formatter._finalizeMd(null), '')
})

check('_finalizeMd: 空串 → 空串', () => {
  assert.strictEqual(formatter._finalizeMd(''), '')
})

check('_finalizeMd: 合并3个以上连续换行为2个', () => {
  assert.strictEqual(formatter._finalizeMd('a\n\n\n\nb'), 'a\n\nb')
})

check('_finalizeMd: 去首尾空白', () => {
  assert.strictEqual(formatter._finalizeMd('  text  '), 'text')
})

check('_findTagEnd: 找到 > 返回下标', () => {
  assert.strictEqual(formatter._findTagEnd('abc>def', 0), 3)
})

check('_findTagEnd: 未找到 > 返回 -1', () => {
  assert.strictEqual(formatter._findTagEnd('abcdef', 0), -1)
})

check('_findTagEnd: 引号内 > 不算结束', () => {
  assert.strictEqual(formatter._findTagEnd('a="x>y">b', 0), 7)
})

check('_findTagEnd: 未闭合引号退化为首个 >', () => {
  assert.strictEqual(formatter._findTagEnd('a="x>y', 0), 4)
})

// ===== 13. createFormatter 参数校验 =====
check('createFormatter: 缺 Utils → 抛 TypeError', () => {
  assert.throws(() => createFormatter({ safeRe }), TypeError)
})

check('createFormatter: 缺 safeRe → 抛 TypeError', () => {
  assert.throws(() => createFormatter({ Utils }), TypeError)
})

check('createFormatter: safeRe 非函数 → 抛 TypeError', () => {
  assert.throws(() => createFormatter({ Utils, safeRe: 'notafunction' }), TypeError)
})

// 生产 Utils.parseTime 契约（C5-024 后夹具即生产实现，不再只是桩的自我一致性）。
// 这条非法日期分支此前没有被任何断言覆盖——注毒实验（把 return 改成 d.getTime()）后套件仍绿，故补上。
check('Utils.parseTime：非法日期返回 null', () => {
  assert.strictEqual(Utils.parseTime('不是日期'), null)
})

check('Utils.parseTime：合法日期返回毫秒时间戳', () => {
  assert.strictEqual(Utils.parseTime('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'))
})

// ===== anchorText：锚点文本（标签段原样保留、其余段解码并转义、嵌套 <a...>/</a> 整段剥除）=====
// 该函数只能经 <a> 转换路径间接覆盖；用例按「注释即契约」构造，覆盖 name/wordAfter/pos/切片/转义各分支。

// 杀 ConditionalExpression（isA 恒 false）与 StringLiteral（'a'→""）：嵌套 <a> 必须整段剥除
check('anchorText：嵌套 <a> 整段剥除，其内容并入链接文本', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">x<a href="v">y</a>z</a>' }), '[xy](u)z')
})

// 杀 ConditionalExpression（isA 恒 true）与 MethodExpression（txt.slice(lt, gt+1)→txt）：非 a 标签原样保留
check('anchorText：锚点文本内非 a 标签原样保留（交由后续标签转换）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">a<b>c</b>d</a>' }), '[a**c**d](u)')
})

// 杀 BooleanLiteral（!wordAfter 恒真）：<a1> 词后有数字，不属于嵌套 <a>，按普通文本保留
check('anchorText：标签名后接数字（<a1>）不算嵌套 <a>，按普通文本保留', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">x<a1>y</a>' }), '[x<a1>y](u)')
})

// 杀 StringLiteral（'a'→""）：name 为空串（< 后非字母）时不得把该段当嵌套 <a> 剥除
check('anchorText：< 后非字母且后随真实标签时不得剥除该段', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">x< <b>y</a>' }), '[x< **y](u)')
})

// 杀 StringLiteral（'<'→""，indexOf 起点退化为 pos）：< 后非字母时前方方括号仍须转义
check('anchorText：< 后非字母时方括号仍须转义（indexOf 起点不得退化）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">a[1]<b>x</b></a>' }), '[a\\[1\\]**x**](u)')
})

// 杀 AssignmentOperator（out -=）与 MethodExpression（txt.slice(pos)→txt）：未闭合 < 只转义余下片段
check('anchorText：未闭合 < 后剩余文本按文本转义（不吞并、不丢字符）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">pq<r</a>' }), '[pq<r](u)')
})

// 杀 ArithmeticOperator（lt+1→lt-1）/BlockStatement：已处理标签后再遇未闭合 <，pos 必须前移
check('anchorText：已处理标签后再遇未闭合 < 时只转义余下片段', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u"><b>x<y</a>' }), '[**x<y](u)')
})

// 杀 Regex/StringLiteral（转义字符集）：] 与 \ 加反斜杠，圆括号不转义
check('anchorText：] 与 \\ 转义、圆括号不转义（文本侧转义口径）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">a]b(c\\d</a>' }), '[a\\]b(c\\\\d](u)')
})

// 杀 CallExpression/MethodExpression：实体解码与文本侧同口径（&lt; 解码为 <）
check('anchorText：实体解码后再转义（&lt;/&gt; 解码为 </>）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">a&lt;b&gt;c</a>' }), '[a<b>c](u)')
})

// 杀 ConditionalExpression（gt === lt+1 恒 false）：<> 按字面文本保留，不当标签剥除
check('anchorText：<> 空尖括号按字面文本保留', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">x<>y</a>' }), '[x<>y](u)')
})

// 杀 ConditionalExpression（wordAfter 恒 false）：无 href 的 <a> 仍须剥除嵌套标签
check('anchorText：无 href 的 <a> 只保留锚点文本（嵌套剥除仍生效）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a>a<b>c</b></a>' }), 'a**c**')
})

// ===== 阶段一已知标签转换（tagOps）=====
// 各标签的替换文本在源码注释中即为契约；断言整体 Markdown 输出（含前后换行折叠）而非内部返回值。

// 杀 StringLiteral（br/p/div 的 '\n\n'→""）：块级标签之间必须产生空行
check('tagOps：<br>/<p>/<div> 夹在文本中间均产生空行', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a<br>b' }), 'a\n\nb')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a<p>b' }), 'a\n\nb')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a<div>b' }), 'a\n\nb')
})

// 杀 StringLiteral（li 开/闭分支的 '\n- ' 与 '\n'）与 ul/ol 的 '\n'
check('tagOps：<ul><li> 开闭标签 → 列表项与项间空行', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<ul><li>a</li><li>b</li></ul>' }), '- a\n\n- b')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<ol><li>a</li></ol>' }), '- a')
})

// 杀 ArrowFunction（() => undefined）与 StringLiteral：b/strong → **，i/em → *
check('tagOps：<b>/<strong> → ** 包裹、<i>/<em> → * 包裹', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<b>x</b>' }), '**x**')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<strong>x</strong>' }), '**x**')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<i>x</i>' }), '*x*')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<em>x</em>' }), '*x*')
})

// 杀 td/th/tr/table 各替换文本变异：表格只转换开标签，闭合由通用剥离移除
check('tagOps：<table><tr><td>/<th> → 单元格分隔符', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<table><tr><td>a</td><th>b</th></tr></table>' }), '| a | b')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a</td>b' }), 'ab')
})

// 杀 ConditionalExpression（if (!srcValue) 恒 true）与 img 无 src 的丢弃分支
check('tagOps：<img src> → 图片语法，无 src → 整段剥除', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<img src="u" alt="a">' }), '![a](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<img alt="a">x' }), 'x')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<img src="javascript:alert(1)" alt="a">x' }), 'x')
})

// ===== 阶段一 script/style 区域移除 =====
// 杀 ObjectLiteral（{out,stop}→{} 会产出 undefined）、MethodExpression（slice(pos,lt)→str）、
// ConditionalExpression（321 条件恒 true 会把所有标签当 script/style 处理）
check('script/style：区域整体移除；无闭合则丢弃至末尾', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'x<script>a</script>y' }), 'xy')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'x<style>a</style>y' }), 'xy')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'x<script>abc' }), 'x')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'x<div>abc' }), 'x\n\nabc')
})

// 杀 StringLiteral（safeRe 的 'gi' 标志→""）：闭合标签须大小写不敏感
check('script/style：闭合标签大小写不敏感', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<SCRIPT>a</SCRIPT>b' }), 'b')
})

// ===== 阶段二通用剥离（scanStrip）=====
// 杀 ConditionalExpression/EqualityOperator/CallExpression：未知标签配对索引必须建立，
// 否则 `<x>a</x>` 会被当成普通文本保留
check('scanStrip：前后空白闭合标签 </x > 仍算配对，未知标签整对剥除', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</x>' }), 'a')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</x >' }), 'a')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x></x>' }), '')
})

// 杀 Regex（/^[a-z][a-z0-9-]*/i 的 i 标志与字符类）：大写名、数字名须识别
check('scanStrip：标签名识别大小写不敏感且允许数字与连字符', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<X>a</X>' }), 'a')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x1>a</x1>' }), 'a')
})

// 杀 ConditionalExpression（looksLikeClosedUnknown 恒 true）：无配对的未知标签按普通文本保留
check('scanStrip：无配对的未知标签保留为正文（不当标签剥除）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<world>x' }), '<world>x')
})

// 杀 ConditionalExpression（isTrackedUnknownClose 恒 true）：无开标签的孤立闭合标签保留
check('scanStrip：孤立闭合标签 </x> 保留为正文', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '</x>a' }), '</x>a')
})

// 杀 ConditionalExpression false / CallExpression（pop→;）：错配闭合保留、配对闭合要出栈
check('scanStrip：错配闭合保留为正文，配对闭合出栈（不重复消费）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</y>b</x>' }), 'a</y>b')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</x></x>' }), 'a</x>')
})

// 杀 ArithmeticOperator（<< 分支 str[lt+1]→str[lt-1]）：首个尖括号按历史语义丢弃
check('scanStrip：<<>> 按历史语义丢弃首个尖括号', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'x<<>>y' }), 'x<>>y')
})

// 杀 knownTags 全部 StringLiteral 变异（div/ol/strong/em/h1-h5/script/style/link/blockquote）：
// 已知标签即使出现在未知标签的引号属性值内，也必须被通用剥离移除（外层未知标签按正文保留）。
check('scanStrip：knownTags 名单内的标签一律剥离（属性值内亦然）', () => {
  const inner = ['div', 'ol', 'strong', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'script', 'style', 'link', 'blockquote']
    .map((n) => `<${n}>`).join('')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: `<x a="${inner}">y` }), '<x a="">y')
})

// ===== 补充：替换文本必须出现在文本「中间」才可观测（首尾换行会被折叠）=====
// 杀 ul/ol/tr/table 的 StringLiteral（'\n' / '\n\n' → ""）——末尾无文字的用例会被 trim 掩盖
check('tagOps：列表/表格闭合后的换行不得丢失（末尾无文字时被 trim 掩盖）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<ul><li>a</li><li>b</li></ul>x' }), '- a\n\n- b\n\nx')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<ol><li>a</li></ol>x' }), '- a\n\nx')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a<tr>b' }), 'a\nb')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a<table>b' }), 'a\n\nb')
})

// ===== 补充：script/style 定位细节 =====
// 杀 ConditionalExpression（!wordAfter 恒 true）：<script1> 词后有数字，不是 script 标签，按正文保留
check('script/style：<script1> 不是 script 标签（词边界），按正文保留', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<script1>xyz' }), '<script1>xyz')
})

// 杀 StringLiteral（闭合正则里的 '>' 被抹成 ""）：</scriptx> 不是合法闭合，仍按「无闭合丢弃至末尾」
check('script/style：</scriptx> 不算闭合标签（闭合须精确匹配）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<script>x</scriptx>y' }), '')
})

// ===== 补充：scanStrip 的配对/剥离细节 =====
// 杀 ObjectLiteral（{out,stop}→{} 产出 undefined）与 MethodExpression（str.slice(pos)→str）：
// 无 '>' 的未闭合前缀必须原样保留，且不得把已扫描过的前缀重复拼进输出
check('scanStrip：无 > 的未闭合标签前缀原样保留（不得产出 undefined/重复前缀）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</x' }), '<x>a</x')
})

// 杀 CallExpression（positions.push(at)→;）：同一未知标签名出现两次时必须逐个建索引
check('scanStrip：同名未知标签出现两次时两次都能配对剥除', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>a</x><x>b</x>' }), 'ab')
})

// 杀 EqualityOperator（二分查找 lo < hi → lo >= hi）：早于当前开标签的闭合不得被当成配对
check('scanStrip：位于开标签之前的同名闭合不算配对（保留为正文）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '</x><x>a' }), '</x><x>a')
})

// 杀 Regex（/^[a-z][a-z0-9-]*/i 去掉 ^ 锚点）：`< x>` 这类尖括号后带空白的片段不是标签
check('scanStrip：< 后带空白（< x>）不构成标签，且其后的 </x> 也不配对', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a< x>b</x>c' }), 'a< x>b</x>c')
})

// 杀 ArithmeticOperator（str[lt + 1]→str[lt - 1]）：`<<` 按历史语义只丢弃首个尖括号
check('scanStrip：<< 只丢弃首个尖括号（< 后非字母的畸形输入）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<<r>' }), '<r>')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'x<<>>y' }), 'x<>>y')
})

// ===== C10-002（audit38）：scanStrip 对「`<` 后接非字母 + 远端 `>`」的二次方扫描 =====
// 反例形态：`a<100 ` 重复 N 次 + 末尾一个 `>`。旧实现对每个 `<` 调一次 _findTagEnd 扫到远端 `>`，
// 却只前进 1 个字符 ⇒ 扫描量 = N×len/2（96k 字符实测 2.81s、累计扫描 768M 字符）。
// 断言口径**与机器速度无关**：_findTagEnd 的累计扫描字符数必须随输入长度线性（修复后为 0）。
const withFindTagEndCounter = (fn) => {
  const orig = formatter._findTagEnd
  const stat = { calls: 0, scanned: 0 }
  formatter._findTagEnd = function (str, from) {
    stat.calls++
    const r = orig.call(this, str, from)
    stat.scanned += (r === -1 ? str.length : r) - from
    return r
  }
  try { return fn(stat) } finally { formatter._findTagEnd = orig }
}

check('scanStrip：`<` 后接非字母 + 远端 `>` 的扫描量随输入线性（C10-002）', () => {
  for (const n of [500, 2000]) {
    const input = 'a<100 '.repeat(n) + '>'
    const out = withFindTagEndCounter((stat) => {
      const r = formatter.htmlToMarkdown({ content_html: input })
      assert.ok(stat.scanned <= 4 * input.length,
        `扫描量 ${stat.scanned} 必须与输入长度 ${input.length} 线性（旧实现 N×len/2 = ${Math.round(n * input.length / 2)}）`)
      return r
    })
    // 语义不得变：`价格<100 元` 这类正文里的 `<` 全部原样保留，输出与输入等长
    assert.strictEqual(out, input, '正文中的 `<` 必须原样保留（不得因提速改变输出）')
  }
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '价格<100 元' }), '价格<100 元')
})

// 同类形态（未知标签名 + 远端 `>`）：不得按每个 `<` 全量回扫
check('scanStrip：`<x ` 重复 + 远端 `>` 的扫描量同样随输入线性（C10-002 同类）', () => {
  const input = '<x '.repeat(2000) + '>'
  const out = withFindTagEndCounter((stat) => {
    const r = formatter.htmlToMarkdown({ content_html: input })
    assert.ok(stat.scanned <= 4 * input.length,
      `扫描量 ${stat.scanned} 必须与输入长度 ${input.length} 线性`)
    return r
  })
  assert.strictEqual(out, input, '无配对的未知标签片段仍按正文原样保留')
})

// 查表必须与 _findTagEnd 的「引号感知」口径逐位一致：引号内的 `>` 不结束标签
// （回归：曾用「后方是否还有 >」的近似判据，`<<'>'` 会误丢首个尖括号）
check('scanStrip：引号内的 `>` 不当作标签结束（C10-002 查表口径）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "<<'>'" }), "<<'>'")
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<<">>"' }), '<<">>"')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x a=">">b</x>' }), 'b')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "<x a='>'>b</x>" }), 'b')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x>"a>b"</x>' }), '"a>b"')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a<1"2>3"4>5' }), 'a<1"2>3"4>5')
})

// ===== 补充：img 的「空/危险 src 不生成图片」分支（引号与无引号两形态）=====
// 杀 ConditionalExpression（if (!srcValue) 恒 false）/ EqualityOperator（op !== tagOps.img）/
// Regex（src 属性剥离正则）与 StringLiteral（替换串）：危险 src 必须整段不产出图片语法，
// 且剥离后不得把 img 标签片段漏回正文（含 `<<` 前缀既要丢首个 <、又不得留下标签残片）。
check('img：空/危险 src 不生成图片，剥离后不得漏回标签残片', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<<img>' }), '<')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<<img src=javascript:>' }), '')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<<img src=javascript:x>' }), '')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<img src="javascript:>">' }), '')
})

// ===== 时间占位符（{日期}/{时间}）：秒/毫秒/日期串统一解析，显示口径固定 UTC =====
// 契约（SYSTEM_CONTRACT「时间」+ v3.115 注释）：无时区日期按 UTC 解析，getUTC* 显示保证跨时区一致。
const T_UTC = Date.UTC(2026, 0, 2, 3, 4) // 2026-01-02T03:04:00Z

// 杀 StringLiteral（posttime/shijianchuo 的 '' 哨兵被抹成其它串）：优先级与哨兵判定
check('时间：posttime 优先于 shijianchuo；空串/undefined/null 视为无值而回退', () => {
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: T_UTC }), '日期=2026-01-02 时间=03:04')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { shijianchuo: T_UTC }), '日期=2026-01-02 时间=03:04')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: '', shijianchuo: T_UTC }), '日期=2026-01-02 时间=03:04')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: null, shijianchuo: T_UTC }), '日期=2026-01-02 时间=03:04')
})

// 杀 LogicalOperator（&& → ||）：null/'' 不得被当成有效时间源（否则 null → 1970-01-01）
check('时间：shijianchuo 为 null/空串时不得生成日期（避免 1970 误导）', () => {
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { shijianchuo: null }), '日期= 时间=')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { shijianchuo: '' }), '日期= 时间=')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', {}), '日期= 时间=')
})

// 杀 ConditionalExpression（t === null || t < 0 → false）：非法/负时间戳一律留空，不得回退当前时间或 1969
check('时间：非法与负时间戳留空，0 按 epoch 处理（不生成 1969/当前时间）', () => {
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: '不是日期' }), '日期= 时间=')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: -1000 }), '日期= 时间=')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: 0 }), '日期=1970-01-01 时间=00:00')
})

// 杀 ConditionalExpression（449 行 timeSource !== undefined && !data.datetime → true）：显式 datetime 优先
check('时间：数据自带 datetime 时不得被 posttime 覆盖', () => {
  assert.strictEqual(formatter.tuisong_replace('日期={日期}', { datetime: '2026-09-08', posttime: T_UTC }), '日期=2026-09-08')
})

// 杀 StringLiteral（add0 相关）与 UTC 口径：日期串按 UTC 解析；个位小时/分钟补 0，>=10 不补
check('时间：无时区日期串按 UTC 解析；时分补 0 边界（03:04 / 10:05）', () => {
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: '2026-01-02' }), '日期=2026-01-02 时间=00:00')
  assert.strictEqual(formatter.tuisong_replace('日期={日期} 时间={时间}', { posttime: Date.UTC(2026, 11, 31, 10, 5) }), '日期=2026-12-31 时间=10:05')
})

// ===== {Html内容}：URL HTML 转义 + 非字符串 content_html 视为空 =====
// 杀 476 行四个 StringLiteral（&/"/</> 的实体替换串）：原样输出会破坏 <a href="..."> 结构
check('{Html内容}：URL 的 & " < > 必须实体转义（href 与链接文本两处）', () => {
  const esc = 'https://e.com/?a=1&amp;b=&quot;x&quot;&lt;y&gt;'
  assert.strictEqual(
    formatter.tuisong_replace('{Html内容}', { content_html: 'z', url: 'https://e.com/?a=1&b="x"<y>' }),
    `z<br><br>原文链接：<a href="${esc}" target="_blank">${esc}</a>`
  )
})

// 杀 StringLiteral（typeof raw !== 'string' 时的空串兜底被抹成其它串）：非字符串 content_html 视为空
check('{Html内容}：非字符串 content_html 视为空（不得泄漏 [object Object] 或哨兵串）', () => {
  assert.strictEqual(formatter.tuisong_replace('{Html内容}', { content_html: 123 }), '')
  assert.strictEqual(
    formatter.tuisong_replace('{Html内容}', { content_html: 123, url: 'u' }),
    '<br><br>原文链接：<a href="u" target="_blank">u</a>'
  )
})

// ===== 标签属性读取（_readTagAttrValue / _getTagAttr / _quotedAttrSpans）=====
// 三者都只能经 <a href>/<img src|alt> 与「引号属性值内的标签不转换」间接观测。

// 杀 _readTagAttrValue 的边界/循环变异（index < end、index >= end、index + 1 等）：
// 双引号/单引号/无引号三种取值形态都必须能取到值；引号未闭合时取不到值（不得取到半截）
check('属性值：双引号/单引号/无引号/空白包裹四种形态取值一致，未闭合引号取不到值', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u">t</a>' }), '[t](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "<a href='u'>t</a>" }), '[t](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href=u>t</a>' }), '[t](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href = "u">t</a>' }), '[t](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u>t</a>' }), 't')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "<img src='u' alt='a'>" }), '![a](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<img src=u alt=a>' }), '![a](u)')
})

// 杀 _getTagAttr 的属性名/扫描起点变异：属性顺序无关；引号值内的 href= 文本不得被当成真实属性；
// data-href 不是 href；无 = 的属性名要跳过而不能吃掉落后的属性
check('_getTagAttr：按属性名精确取值（顺序无关、跳过引号值、data-href 不算 href）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a class="c" href="u">t</a>' }), '[t](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a title="href=v" href="u">t</a>' }), '[t](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="u" title="t">x</a>' }), '[x](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a data-href="v">t</a>' }), 't')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<img alt="a" disabled src="u">' }), '![a](u)')
})

// 杀 _getTagAttr 的 alt 取值与转义：alt 实体解码后转义 ] （C008 口径）
check('_getTagAttr：img 的 alt 取值正确并转义方括号', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<img alt="a]b" src="u">' }), '![a\\]b](u)')
})

// 杀 _getTagAttr 的 `<ahref` 特例变异（正则 ^ 锚点 / \s* 标志）：<ahref="u">、<ahref ="u"> 均须转换
check('_getTagAttr：<ahref= 无空格形态仍按锚点取值（含 = 前空白）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<ahref="u">t</a>' }), '[t](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<ahref ="u">t</a>' }), '[t](u)')
})

// 杀 _quotedAttrSpans 的「引号只在 = 之后定界」逻辑（F-03）：引号属性值内的 <a>/<h1> 不得转换，
// 未加引号的属性值里的撇号（class=don't）不得被当成引号起点吞掉后面的锚点，未闭合引号延伸到串尾
check('_quotedAttrSpans：引号只在 = 之后定界（属性值内标签不转换、未加引号属性值里的撇号不吞锚点、未闭合延伸到串尾）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x title="<a href=\'u\'>">t</x>' }), 't')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "<x title='<h1>q</h1>'>t</x>" }), 't')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "<p class=don't>x<a href=\"u\">y</a>" }), 'x[y](u)')
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<x title="a<a href="u">y</a>' }), '<x title="ay')
})

// 杀 _quotedAttrSpans 的标签态/引号态判定变异：引号必须是「标签内、紧跟在 = 之后」才算属性值起点——
// 标签外的 `='` 不得开启跨度（否则其后的标签对不再配对剥除、标签内的 <h1> 也不再转换）；
// `>` 必须退出标签态（否则标签后的引号会被误判成属性值起点、吞掉其后的闭合标签）
check('_quotedAttrSpans：标签外/标签后的 = 与引号不得开启属性值跨度', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "='<x></x>" }), "='")
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "<x>='</x>" }), "='")
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: "='<h1></h1>" }), "='#")
})

// ===== C10-055：引号属性值区间改「区间数组 + 二分判定」+ 单槽缓存 =====
// 缺陷形状（改动前）：_quotedAttrSpans 用 Set<index> 逐字符 add。未闭合引号要一路加到串尾 ⇒ 一个
// 100k 串就是 10 万个键；且 htmlToMarkdown 一轮里 h/a/script/style 三次 _replaceTagged 各扫一遍
// 同一份 html ⇒ 同一份 10 万键的 Set 建 3 遍。现在登记是 O(1) 一个 [from,to) 区间、判定走二分，
// 三次调用共享同一份区间表（单槽缓存）。
check('C10-055：未闭合引号只登记 1 个区间（不得逐字符建键）', () => {
  const big = '<a title="' + 'x'.repeat(200000)
  const view = formatter._quotedAttrSpans(big)
  assert.strictEqual(Array.isArray(view.spans), true, '必须暴露区间表（区间数组），否则退回了逐字符登记')
  assert.strictEqual(view.spans.length, 1, `未闭合引号只应登记 1 个区间，实际 ${view.spans.length} 个`)
  assert.strictEqual(view.size, big.length - 10, 'size 口径不变：仍是被标记的字符数')
  assert.strictEqual(view.has(big.length - 1), true, '区间延伸到串尾：末位必须在区间内')
})

check('C10-055：二分判定端点口径（from 含、to 不含、区间外为假）', () => {
  // '<div a="bc" a='de'>'：引号在 7 与 14 ⇒ 属性值区间 [8,10) 与 [15,17)
  const html = '<div a="bc" a=\'de\'>'
  assert.strictEqual(html[7], '"')
  assert.strictEqual(html[8] + html[9], 'bc')
  const view = formatter._quotedAttrSpans(html)
  assert.strictEqual(view.spans.length, 2, '两个引号属性值应登记 2 个区间')
  assert.deepStrictEqual(view.spans, [[8, 10], [15, 17]], '区间端点必须是 [引号后一位, 闭合引号位)')
  assert.strictEqual(view.has(7), false, '开引号本身不在区间内')
  assert.strictEqual(view.has(8), true, '区间起点算命中')
  assert.strictEqual(view.has(9), true, '区间内算命中')
  assert.strictEqual(view.has(10), false, '闭合引号位不算命中（[from,to) 口径）')
  assert.strictEqual(view.has(13), false, '两区间之间的属性名/等号不算命中')
  assert.strictEqual(view.has(15), true, '第二个区间起点算命中')
  assert.strictEqual(view.has(17), false, '第二个区间终点不算命中')
  assert.strictEqual(view.size, 4, 'size 应等于两个区间长度之和（2+2）')
  assert.deepStrictEqual([...view], [8, 9, 15, 16], '可展开（既有调用面 [...spans] 不变）')
})

check('C10-055：同一份 html 的三次调用必须复用同一份区间表', () => {
  const html = '<div a="b"><a href="https://x">t</a><h1 c="d">h</h1>'
  const first = formatter._quotedAttrSpans(html)
  const second = formatter._quotedAttrSpans(html)
  assert.strictEqual(second, first, '同串再次调用必须直接复用（旧实现每次都重建一遍全量键）')
  // 反例：不同的串不得命中缓存（否则会把上一份区间套到新串上）
  const other = formatter._quotedAttrSpans('<div a="zz">')
  assert.notStrictEqual(other, first, '不同 html 不得命中同一份缓存')
  assert.deepStrictEqual(other.spans, [[8, 10]], '不同 html 必须重新计算')
})

// ===== 追加：击杀 xbk_formatter.js planB 未覆盖簇的 Survived 变异体 =====

// ---- _tagOpFor：p/div 前缀匹配（无 \b）与闭合标签白名单 ----
check('_tagOpFor：p 前缀（<pre>）仍映射 tagOps.p（无词边界）', () => {
  assert.strictEqual(formatter._tagOpFor('pre', false, false, { p: 'P' }), 'P')
})
check('_tagOpFor：非 p 前缀名不得被 p 前缀规则吞并', () => {
  assert.strictEqual(formatter._tagOpFor('map', false, false, { p: 'P' }), null)
})
check('_tagOpFor：div 前缀（<divx>）映射 tagOps.div', () => {
  assert.strictEqual(formatter._tagOpFor('divx', false, false, { div: 'D' }), 'D')
})
check('_tagOpFor：非 div 前缀名不得被 div 前缀规则吞并', () => {
  assert.strictEqual(formatter._tagOpFor('xdiv', false, false, { div: 'D' }), null)
})
check('_tagOpFor：未登记标签名返回 null 而非 undefined', () => {
  assert.strictEqual(formatter._tagOpFor('x', false, false, { x: undefined }), null)
})
check('_tagOpFor：img/tr/table 仅开标签可转换，闭合标签一律 null', () => {
  assert.strictEqual(formatter._tagOpFor('img', true, false, { img: 'I' }), null)
  assert.strictEqual(formatter._tagOpFor('tr', true, false, { tr: 'T' }), null)
  assert.strictEqual(formatter._tagOpFor('table', true, false, { table: 'B' }), null)
  assert.strictEqual(formatter._tagOpFor('img', false, false, { img: 'I' }), 'I')
})

// ---- _replaceTagged：无 > / 无闭合时剩余原样保留，开标签段完整 ----
check('_replaceTagged：无 > 的开标签起剩余原样保留', () => {
  assert.strictEqual(formatter._replaceTagged('<b xx', /<b/gi, (m, c) => `[${c}]`, () => 'b'), '<b xx')
})
check('_replaceTagged：无闭合标签时剩余原样保留（不丢字/不重复整串）', () => {
  assert.strictEqual(formatter._replaceTagged('<b>hi</b>zz<b>lo', /<b/gi, (m, c) => `[${c}]`, () => String.raw`</b\s*>`), '[hi]zz<b>lo')
})
check('_replaceTagged：buildReplacement 收到完整开标签段', () => {
  assert.strictEqual(formatter._replaceTagged('<b>hi</b>', /<b/gi, (m, c, openTag) => openTag, () => String.raw`</b\s*>`), '<b>')
})

// ---- _finalizeMd：String() 兜底与空串短路 ----
check('_finalizeMd：非字符串输入 String() 兜底（不抛 TypeError）', () => {
  assert.strictEqual(formatter._finalizeMd(123), '123')
  assert.strictEqual(formatter._finalizeMd(true), 'true')
})
check('_finalizeMd：字面量 Stryker was here! 不得被当空串短路', () => {
  assert.strictEqual(formatter._finalizeMd('Stryker was here!'), 'Stryker was here!')
  assert.strictEqual(formatter._finalizeMd(''), '')
})

// ---- _markQuotedSpan：区间端点与返回值 ----
check('_markQuotedSpan：未闭合引号标记 from 之后全部字符（含末位）', () => {
  const inside = new Set()
  assert.strictEqual(formatter._markQuotedSpan('a="b', '"', 2, inside), 4)
  assert.deepStrictEqual([...inside], [3])
})
check('_markQuotedSpan：闭合引号标记区间并返回闭合符后一位', () => {
  const inside = new Set()
  assert.strictEqual(formatter._markQuotedSpan('a="b"c', '"', 2, inside), 5)
  assert.deepStrictEqual([...inside], [3])
})

// ---- readTagName（经 htmlToMarkdown）：wordAfter 语义 ----
check('readTagName：名字后紧跟数字视为 wordAfter，<b1> 不按已知标签转换', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<b1>x</b1>' }), 'x')
})
check('readTagName：标签名延伸到串尾 wordAfter 为假，<script 无闭合整段丢弃', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<script' }), '')
})

// ---- tuisong_replace：模板字符串化兜底与 {分类ID} ----
check('tuisong_replace：模板 String() 抛错时按空模板处理', () => {
  const bad = { toString () { throw new Error('boom') } }
  assert.strictEqual(formatter.tuisong_replace(bad, {}), '')
})
check('tuisong_replace：category_id → {分类ID}（修复恒空）', () => {
  assert.strictEqual(formatter.tuisong_replace('{分类ID}', { category_id: '99' }), '99')
})

// ---- _mdDestination：假值原样返回 + 真值包裹口径 ----
check('_mdDestination：假值原样返回，不调用 .replace', () => {
  assert.strictEqual(formatter._mdDestination(''), '')
  assert.strictEqual(formatter._mdDestination(undefined), undefined)
  assert.strictEqual(formatter._mdDestination(null), null)
})
check('_mdDestination：含空白用 <> 包裹，角括号编码', () => {
  assert.strictEqual(formatter._mdDestination('https://x/a b'), '<https://x/a b>')
  assert.strictEqual(formatter._mdDestination('https://x/a>b'), 'https://x/a%3Eb')
})

// ===== C5-024：断言必须验生产 Utils 的真实语义，不得靠削弱版替身 =====
// 旧夹具（手写 mockUtils）把 truncateUtf16 换成 slice（会切断代理对）、decodeHtmlEntities 只认 5 个
// 命名实体、safeUrl 不看控制字符、sanitizeDecodedHtml 恒等——十余条断言验的其实是桩而不是产品。
// 下面四条直接锚定生产语义，夹具换回削弱版替身时四条全红。
check('产品语义：十六进制/十进制数字实体必须解码（削弱版替身只认 5 个命名实体）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a&#x27;b' }), "a'b")
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'x&#128512;y' }), 'x😀y')
})

check('产品语义：&nbsp; 按生产 ENTITY_MAP 解码（削弱版替身原样保留）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: 'a&nbsp;b' }), 'a b')
})

check('产品语义：href 含控制字符时 safeUrl 必须拒绝出链（削弱版替身仍生成链接）', () => {
  assert.strictEqual(formatter.htmlToMarkdown({ content_html: '<a href="https://x/a\u0000b">t</a>' }), 't')
})

check('产品语义：10 万上限截断不得切断代理对（削弱版替身用 slice 切出孤立高代理）', () => {
  const out = formatter.htmlToMarkdown({ content_html: '<p>' + 'a'.repeat(99996) + '😀' + '</p>' })
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), '截断后不得残留孤立高代理')
  assert.ok(!out.includes('\uFFFD'), '不得出现替换字符')
})

console.log(`\n${fail === 0 ? '🎉' : '⚠️'} test_formatter.js 通过 ${pass}/${pass + fail} 项${fail > 0 ? `，失败 ${fail} 项` : '，全部通过'}`)
