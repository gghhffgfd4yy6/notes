/* eslint indent: off */

// ============================================================
// 📐 RuleEngine — 规则引擎层
// ============================================================
function createRuleEngine ({ Utils, FILTER_FIELDS, compileUserRegex, isRe2Available }) {
  // C9-008：正则 .test 异常只在进程内首次告警一次——热路径（每条消息 × 每个字段 × 每条规则）
  // 重复告警会淹没 run.log，静默又会让「规则全废」不可见。
  // C9-011：规则行分隔形态的**唯一实现**（此前 xbk_rules 里有 3 处、xbk_filter_store 与
  // scripts/console 各 1 处，靠「与 _splitLines 口径一致」的注释当同步机制）。加一种分隔形态
  // （如 <BR>）漏改一处，症状只能是 filter_store 闸门 4 的「编译出 N 条、有效行数 M」这种事后错误。
  // 跨模块那两处（filter_store 的 LINE_SPLIT_RE、console 的 split）属别的模块，本批不动；
  // 它们改为调用 RuleEngine.splitRuleLines 即可与这里同源。
  const RULE_LINE_SPLIT_RE = /<br\s*\/?>|\r\n|\r|\n/

  // v3.540：分类屏蔽（pingbifenlei）的行级限定词——源站 2026-12-03 分类换代后，catename 变成
  // 「频道-顶层-商城」的新串（顶层是「食品饮料」「美妆个护」这类合并大类），旧三段串挪到
  // catename_legacy，另有 cate_names（大类）与 subcate_names（细类）。默认判定只吃旧串（见
  // xbk_filter._categoryMatchText），这两个前缀是**显式**让某一行改吃大类/细类的唯一入口：
  //   「大类:食品饮料」→ 命中 cate_names；「细类:乳品乳饮」→ 命中 subcate_names。
  // 不带前缀的行行为逐字不变（仍匹配旧串）；只有出现前缀行时该字段才编译成 multi 规则，
  // 因此已有配置（含把「细类:」当字面正则用的极端写法）之外的判定面零变化。
  const CATE_LINE_PREFIX = '大类:'
  const SUBCATE_LINE_PREFIX = '细类:'
  // 中文输入法默认打全角冒号（U+FF1A）：「大类：食品饮料」在半角前缀比较里永不命中，整行会被当
  // 简单正则编译（含「大类：」字面串 ⇒ 永不命中），分类屏蔽静默失效。行首前缀的半角/全角冒号等价。
  // v3.543 修补：前缀行必须**冒号后有值**才算限定词行——只写「细类：」「细类:」的行按普通行逐字保留。
  // 按冒号形态看 v3.542 的旧行为并不一致：全角「细类：」当时只是永不命中的简单正则，半角「细类:」
  // 会被当限定词行剥空丢弃 ⇒ 这里返回空数组、compileRules 出 null，而 store 侧计数仍记 multi ⇒
  // 保存 400 compile_mismatch、读回判 corrupt；本次两种形态统一按普通行保留（判定面仍是永不命中）。
  const CATEGORY_SCOPE_FULLWIDTH_CATE = '大类：'
  const CATEGORY_SCOPE_FULLWIDTH_SUBCATE = '细类：'
  // 行首前缀识别（variants 顺序：细类两式在大类两式之前）；冒号后 slice+trim 为空 ⇒ 返回 null，
  // 整行按普通行保留，**不改写**其中的冒号写法。
  const scopePrefixOf = (text) => {
    const variants = [
      [CATEGORY_SCOPE_FULLWIDTH_SUBCATE, 'subcate'],
      [SUBCATE_LINE_PREFIX, 'subcate'],
      [CATEGORY_SCOPE_FULLWIDTH_CATE, 'cate'],
      [CATE_LINE_PREFIX, 'cate']
    ]
    for (const [prefix, scope] of variants) {
      if (text.indexOf(prefix) !== 0) continue
      const line = text.slice(prefix.length).trim()
      if (line) return { line, scope }
    }
    return null
  }

  // v3.390：**简单模式（整串一条正则、不含 ###）下换行等价于「或」**。
  // 控制台里「一行一条」是这批字段最自然的写法（分类名/标题/正文/楼主都是单行文本，换行在里面
  // 没有任何正则语义），而旧实现把换行原样编进正则：「美妆\n宠物」只能匹配「美妆+换行+宠物」，
  // 于是两行配置零告警地永不命中（用户看到的就是「规则填了但不生效」）。这里按行拆分、去空白行、
  // 用 | 连接；单行输入原样返回（不做任何改写）。
  // 只作用于简单模式：含 ### 的配置走多行规则（每行「分类###值」），分隔口径见 RULE_LINE_SPLIT_RE。
  const SIMPLE_LINE_SPLIT_RE = /\r\n|\r|\n/
  // O2：行拆分只留一份实现——join 与「切块边界」必须逐行对齐，否则块会把一行切成两半。
  const simpleLinesOf = (val) => {
    const s = String(val)
    if (!SIMPLE_LINE_SPLIT_RE.test(s)) return [s]
    return s.split(SIMPLE_LINE_SPLIT_RE).map((line) => line.trim()).filter((line) => line !== '')
  }
  const joinSimpleRegexLines = (val) => {
    const s = String(val)
    if (!SIMPLE_LINE_SPLIT_RE.test(s)) return s
    return simpleLinesOf(s).join('|')
  }

  // v3.529（O2）：简单模式**切块**。整字段一条 `a|b|c…` 的 alternation 一旦超过约 1,300 个顶层分支，
  // RE2 就建不出 DFA、整条回退 NFA（成本 ∝ 分支数 × 文本长度）：线上 4,073 个分支实测 1,292 µs/次，
  // 而按 ≤600 分支切开、命中即短路只要 8~12 µs（110~160×），判定结果与整段正则**完全等价**
  // （存在性语义：任一行命中 ⇔ 整段命中）。块边界只按行切，绝不拆单行。
  // 取舍：RE2.Set 更快（~500×），但要显式 maxMem 且是另一个注入面，留到常驻进程能摊薄编译溢价后再评估。
  const SIMPLE_BLOCK_MAX_BRANCHES = 600
  const SIMPLE_BLOCK_CAP = 512
  const SIMPLE_BLOCK_DEGRADED_BRANCHES = 1000

  /** 一行的顶层分支数 = 1 + 未转义 `|` 个数（`\|` 是字面量竖线，不算分支；
   *  `\\|` 是「转义反斜杠 + 分支」，故看前面反斜杠个数的奇偶）。 */
  const countLineBranches = (line) => {
    let pipes = 0
    let backslashes = 0
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '\\') { backslashes++; continue }
      if (ch === '|' && backslashes % 2 === 0) pipes++
      backslashes = 0
    }
    return pipes + 1
  }

  /** 单行是否自包含：圆/方/花括号各自配平、无行尾悬挂反斜杠。
   *  不配平（`(?:a`、`a{`、行尾 `\`）意味着该行与相邻行在整段编译时会跨行拼接
   *  （`a{` + `b` 整段是字面量 `a{|b`，单独编译却各自成义）——此时逐块与整段不等价，不切块。
   *  误判方向恒为「保守不切块」（只影响速度，不改判定）。 */
  const lineSelfContained = (line) => {
    let paren = 0
    let bracket = 0
    let brace = 0
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '\\') {
        // 行尾悬挂反斜杠：与下一行拼接时会转义掉中间的 `|`（`a\` + `b` ⇒ `a\|b`），逐块不等价
        if (i + 1 >= line.length) return false
        i++
        continue
      }
      if (ch === '(') {
        paren++
      } else if (ch === ')') {
        if (--paren < 0) return false
      } else if (ch === '[') {
        bracket++
      } else if (ch === ']') {
        if (--bracket < 0) return false
      } else if (ch === '{') {
        brace++
      } else if (ch === '}') {
        if (--brace < 0) return false
      }
    }
    return paren === 0 && bracket === 0 && brace === 0
  }

  /** 按「累计分支数 ≤ maxBranches」把行切块；单行自身 > maxBranches ⇒ 独占一块（不拆单行）。
   *  source 是该块的行用 `|` 连接（与 joinSimpleRegexLines 同一口径），branches 是块内分支数。 */
  const chunkLinesByBranches = (lines, maxBranches) => {
    const blocks = []
    let pending = []
    let pendingBranches = 0
    const flush = () => {
      if (pending.length === 0) return
      blocks.push({ source: pending.join('|'), branches: pendingBranches })
      pending = []
      pendingBranches = 0
    }
    for (const line of lines) {
      const branches = countLineBranches(line)
      // 巨行（单行 > 上限）独占一块：混进别的行会让整块退回 NFA（实测该块 163~196 µs vs 2.1 µs）
      if (branches > maxBranches) { flush(); blocks.push({ source: line, branches }); continue }
      if (pendingBranches + branches > maxBranches) flush()
      pending.push(line)
      pendingBranches += branches
    }
    flush()
    return blocks
  }

  /** 行内**无作用域**的内联标志组 `(?i)` / `(?-i)` / `(?s)`：RE2 里它把**其后整段模式**的标志都改掉，
   *  于是「整段」与「切块后」不等价（后续块不再继承该标志）。带这类行的一律不切块。
   *  带冒号的作用域形式 `(?i:…)` 只作用于本组、天然自包含，不受此限（正则只认无冒号形态）。 */
  const INLINE_FLAG_RE = /\(\?[a-zA-Z-]+\)/

  /** `\Q…\E` 引用块在整段里可以跨行：`\Qabc` + `def` 的整段是字面量「abc|def」，而两块各自编译
   *  都成功、语义却不同（块 1 命中 abc、块 2 命中 def）——这是**编译成功但不等价**的唯一形态，
   *  括号配平查不出来，故出现 `\Q`/`\E` 的行一律不切块（保守方向：只影响速度）。 */
  const QUOTE_ESCAPE_RE = /\\[QE]/

  /** 命名捕获组 `(?P<x>…)` / `(?<x>…)`：RE2 把「整段里重名」判成非法，而**逐块各自编译却都能成功**
   *  ——实测 `new RE2('(?P<x>a)|(?P<x>b)','i')` 抛 `duplicate capture group name`，
   *  `new RE2('(?P<x>a)','i')` 正常编译。切块会把「整段编译失败 ⇒ 该规则被跳过、判定面窄」变成
   *  「逐块成功 ⇒ 规则生效、判定面变宽」，方向正是本项目最忌的少推。
   *  故带命名组的行一律不切块：走整段编译一次，成功/失败与 W4 之前逐字一致。 */
  const NAMED_GROUP_RE = /\(\?P<|\(\?</

  /** 简单模式切块：返回 [{ re, source, branches }]，或 null（= 不切块，用整段正则）。
   *  null 的五种来源：① 某行跨行拼接（lineSelfContained 为假）；② 某行带无作用域内联标志；
   *  ③ 某行出现 `\Q`/`\E`（跨行引用块）；④ 某行含命名捕获组（RE2 遇跨块重名会判整段非法，
   *  逐块却能编，见 NAMED_GROUP_RE）；⑤ 某块编译不出来而整段能编出来（病态规则）
   *  ——都退回「现状的整条正则」，编译结果不变。 */
  const buildSimpleBlocks = (lines, field) => {
    if (!lines.every((line) => lineSelfContained(line) && !INLINE_FLAG_RE.test(line) && !QUOTE_ESCAPE_RE.test(line) && !NAMED_GROUP_RE.test(line))) return null
    let blocks = chunkLinesByBranches(lines, SIMPLE_BLOCK_MAX_BRANCHES)
    if (blocks.length > SIMPLE_BLOCK_CAP) {
      // 块太多 ⇒ 每块的固定调用开销会盖过收益，退化为大块（仍远低于 NFA 悬崖）
      console.warn(`⚠️ 规则「${String(field)}」简单模式切块数 ${blocks.length} 超过上限 ${SIMPLE_BLOCK_CAP}，已退化为每 ${SIMPLE_BLOCK_DEGRADED_BRANCHES} 分支一块`)
      blocks = chunkLinesByBranches(lines, SIMPLE_BLOCK_DEGRADED_BRANCHES)
    }
    const out = []
    for (const block of blocks) {
      const re = compileUserRegex(block.source, 'i')
      if (!re) return null
      out.push({ re, source: block.source, branches: block.branches })
    }
    return out.length > 0 ? out : null
  }

  // C9-018：pingbitime 天数上限的**唯一字面量**（3650000 天 ≈ 10000 年）。此前 compileRules 与
  // validateConfig 各写一份、xbk_filter_store 再写一份，靠「与…同值」的注释同步；调上限时漏一处：
  // store 严于运行期 ⇒ 保存被 invalid_number 拒；运行期严于 store ⇒ 运行期静默丢弃规则，
  // 表现为 filter_store 闸门 4 的对账失败（「编译结果应为 time，实际 null」）。
  // 暴露在 RuleEngine 上，注入方（deps.RuleEngine）可直接取；xbk_filter_store 那份属别的模块，本批未动。
  const PINGBITIME_MAX_DAYS = 3650000

  // O1：hasNestedQuantifier 的进程内 memo（详见该方法）。上限 4096 项 **且** 总字符 4 MiB——
  // 后者是内存护栏：单个主字段可达 160,000 字符，4096 条这种键本身就 ≈650 MB。
  const NESTED_QUANTIFIER_MEMO_MAX = 4096
  const NESTED_QUANTIFIER_MEMO_MAX_CHARS = 4 * 1024 * 1024
  const nestedQuantifierMemo = new Map()
  let nestedQuantifierMemoChars = 0

  let testFailWarned = false
  const RuleEngine = {
    // RULES-06：此处原有 _compileUserRegex 包装方法，全仓库（含测试）无任何调用者，
    // 实际编译统一走依赖注入的 compileUserRegex 与 _compileCatRe，已删除（死方法清理）。
  /** 解析单行规则：split('###') + trim，返回 { cat, val, parts } */
    _parseLine (line) {
    // v3.245 P1：String(line) 对嵌套 Symbol 数组抛 TypeError——catch 兜底返回空规则。
      let parts
      try { parts = String(line).split('###') } catch (e) { parts = [] }
      return {
        cat: (parts[0] || '').trim(),
        val: (parts[1] || '').trim(),
        parts
      }
    },

    /** 编译分类正则，失败返回 null（调用方决定跳过） */
    _compileCatRe (cat) {
    // v3.245 P1：null/undefined 显式返回 null——此前 new RegExp(undefined) 隐式编译
    // /undefined/i 字面量正则，会静默匹配含 "undefined" 文本的字段，行为与预期不符。
    // RULES-06：内部调用点（compileRules 编译分类处）均以 `if (cat)` 前置，且 _parseLine
    // 恒返回 trim 后的字符串，故本分支在内网调用链上当前不可达；按「防御性守卫」保留——
    // 它挡住的是直接调用方传入 null/undefined 时的字面量正则地雷（非死代码，勿删）。
      if (cat === null || cat === undefined) return null
      if (this.hasNestedQuantifier(cat)) return null // ReDoS 防护：灾难性回溯结构直接跳过
      return compileUserRegex(String(cat), 'i')
    },

    /**
     * 检测正则模式是否含灾难性回溯结构（ReDoS 高风险，判据不止「嵌套量词」）
     * 以下任一命中即 true（每条都有实测卡死样本）：
     *   ① 组以无限量词(+ * {n,})结尾，且该组紧跟量词 → (a+)+、(a*)*、(?:a+)+（三例均实测 true；对照 (a)+ 因组内无无限量词收尾 → false）
     *   ② 组内含交替 |，且该组紧跟量词 → (a|aa)+（歧义交替，30a 已 156ms/40a 2.5s/50a+ 卡死）
     *   ③ 组内含交替或无限量词，且该组后跟 ≥10 的有界重复 → (a|aa){30}、(a+){20}
     *      （V8 只对小重复优化，20-99 区间实测指数爆炸；{1,3}/{2,3} 这类小次数不误伤）
     *   ④ 组以 `?` 结尾（可匹配空串，如 (a?)+）——与 ① 同理，组内可空 + 组后重复仍灾难性
     * 中间组不带量词时信息向上传播（((a+))+、((a|aa))+ 都命中）；字符类 [...] 与转义 \x 整体跳过。
     * 返回 true = 高风险（编译方应跳过/警告，避免卡死主线程）
     */
    hasNestedQuantifier (pattern) {
      // O1：纯函数 + 同一份规则每轮被 compileRules 与 validateConfig 各扫一遍（单次 7.1 ms @160k）
      // ⇒ 按源码字符串做进程内 memo。超上限整表清空（规则变更时整批换键，FIFO 淘汰旧键并不比
      // 清空省事，还会让旧规则的键长期占内存）。非字符串入参不走 memo，直接交给原实现——
      // 那里的兜底语义（v3.108 fuzz：Symbol / 抛错 toString 返回 false）必须逐字保留。
      if (typeof pattern !== 'string') return this._scanNestedQuantifier(pattern)
      const hit = nestedQuantifierMemo.get(pattern)
      if (hit !== undefined) return hit
      const result = this._scanNestedQuantifier(pattern)
      if (nestedQuantifierMemo.size >= NESTED_QUANTIFIER_MEMO_MAX || nestedQuantifierMemoChars >= NESTED_QUANTIFIER_MEMO_MAX_CHARS) {
        nestedQuantifierMemo.clear()
        nestedQuantifierMemoChars = 0
      }
      nestedQuantifierMemo.set(pattern, result)
      nestedQuantifierMemoChars += pattern.length
      return result
    },

    /** 嵌套量词判据的原实现（无缓存；memo 只包一层，判据与注释逐字保留）。 */
    _scanNestedQuantifier (pattern) {
    // v3.108 fuzz：String(Symbol) 抛 TypeError；嵌套 Symbol 的数组 String() 也崩——统一兜底
      if (pattern === undefined || pattern === null || typeof pattern === 'symbol') return false
      let s
      try { s = String(pattern) } catch (e) { return false }
      // 位置 i 起是否为无限量词（+ * {n,}），返回其长度（0=不是）
      const infQuantLen = (i) => {
        const ch = s[i]
        if (ch === '+' || ch === '*') return 1
        if (ch === '{') {
          const mre = /\{(\d+)(?:,(\d*))?\}/y
          mre.lastIndex = i
          const m = mre.exec(s)
          if (m && m[2] === '') return m[0].length // {n,} 无上限=无限；{n}/{n,m} 有界
        }
        return 0
      }
      const stack = [{ inf: false, alt: false }] // 栈顶=当前分组：inf=组内最后 token 是否以无限量词结尾；alt=组内是否含 |（交替）
      let skipUntil = -1
      for (let i = 0; i < s.length; i++) {
        if (i < skipUntil) continue
        const ch = s[i]
        const cur = stack[stack.length - 1]
        if (ch === '\\') { i++; cur.inf = false; continue } // 转义（含 \\( \\) \\d 等）视为普通 token
        if (ch === '[') {
          let j = i + 1
          // v3.254 P1：`[^]` 是「非空字符类」——^ 后的 ] 是类成员而非结束符（JS 中 [^] 匹配任意
          // 字符）。此前把 [^] 的 ] 当结束符跳过，会把后续 (a+)+ 整体吞进字符类而漏检 ReDoS。
          if (s[j] === '^') {
            j++
            if (s[j] === ']') {
              j++; if (s[j] === ']') j++ // [^]]：[^] 已结束于第二个 ]；否则类结束于此处
            } else {
            // RULES-01：取反类 [^...] 的类体同样要扫描到未转义的类结束符。此前只判 ^ 后的第一个
            // 字符，类体被当作普通模式解析，同一根因造成双向错判：
            //   误拦：'[^(a+)+]x' 的 (a+)+ 被当分组 → 判为嵌套量词（该类其实整体是字符类）；
            //   漏检：'(x[^)]+)+' 的 ) 被吞进类体 → 分组永不闭合 → 真正的嵌套量词漏判。
            // `[^]`（^ 后紧跟 ]）是特例，已在上面的分支按「非空字符类」处理，不走本扫描。
              while (j < s.length && s[j] !== ']') { if (s[j] === '\\') j++; j++ }
            }
          } else if (s[j] === ']') {
            j++ // 空类 ] 开头（[]] 场景），但 []] 中第一个 ] 是成员——严格说需再判断，保守按字符类整体跳过
            while (j < s.length && s[j] !== ']') { if (s[j] === '\\') j++; j++ }
          } else {
            while (j < s.length && s[j] !== ']') { if (s[j] === '\\') j++; j++ }
          }
          if (j < s.length && s[j] === ']') j++ // 正常类结束（[^] 后无多余 ] 时 j 已指向结束后的字符）
          skipUntil = j; cur.inf = false; continue // 字符类整体视为普通 token
        }
        if (ch === '(') { stack.push({ inf: false, alt: false }); continue }
        if (ch === '|') { cur.alt = true; cur.inf = false; continue } // v3.174：交替标记（歧义回溯候选）
        if (ch === ')') {
          if (stack.length === 1) { cur.inf = false; continue } // 多余右括号
          const closed = stack.pop()
          const parent = stack[stack.length - 1]
          const ql = infQuantLen(i + 1)
          if (closed.inf && ql > 0) return true // 组以无限量词结尾 + 组后无限量词 → 灾难性
          // v3.174：组内含交替 + 组后无限量词 → 歧义交替灾难性回溯（(a|aa)+ 曾漏检，
          // '^(a|aa)+b$' 对 30a 已 156ms/40a 2.5s/50a+ 指数爆炸卡死）；保守拦截（宁可误拦多推）
          if (closed.alt && ql > 0) return true
          // v3.254 P1：`((a+))+` 嵌套分组漏检——中间组 `(a+)` 闭合时其后是 `)` 非量词，
          // 旧代码 parent.inf=false 把「组内含无限量词」信息丢失，外层 `)` 闭合时无法识别。
          // 改为：组内含无限量词（closed.inf 或 parent 已有）就传播给外层，不因中间无量化丢失。
          // 同时 alt（交替歧义）同样向上传播：`((a|aa))+` 嵌套交替也是灾难性回溯。
          if (closed.inf || parent.inf) parent.inf = true
          if (closed.alt || parent.alt) parent.alt = true
          // (a|aa){n} 有界重复+组内交替/无限量词：组内歧义 × 重复仍可指数回溯（(a|aa){30} 对
          // ~60 字符输入实测 8-12s 卡死），有界量词本身不危险，但组内含交替/无限量词时重复
          // 放大回溯——保守拦截。
          // P1（审查 2026-08-15）：阈值曾为 ≥100（如 {500}）——实测 V8 对小重复的优化仅对
          // ≤~10 成立，{20}-{99} 区间（(a+){20}/(\d+){1,20}/(a|aa){30}）对 40-200 字符输入
          // 即指数级卡死主线程，全部漏检。下调到 ≥10：覆盖 20-99 爆炸区间，且不误伤已测试
          // 锁定安全的 {1,3}/{2,3} 等小次数配置。
          if (closed.alt || closed.inf) {
            const bqmr = /\{\d+(?:,\d*)?\}/y
            bqmr.lastIndex = i + 1
            const bqm = bqmr.exec(s)
            if (bqm) {
              const [lo, hi] = bqm[0].slice(1, -1).split(',').map(x => x === '' ? Infinity : Number(x))
              if (lo >= 10 || (hi !== undefined && hi >= 10)) return true
            }
          }
          if (ql > 0) { parent.inf = true; i += ql }
          continue
        }
        const ql = infQuantLen(i)
        if (ql > 0) { cur.inf = true; i += ql - 1 } else if (ch === '?') { cur.inf = true } else { cur.inf = false } // 普通字符 / {n} / {n,m} 视为有界；? 可变量词：组内以 ? 结尾组可匹配空串，配合组后无限量词同样灾难性（如 (a?)+）
      }
      return false
    },

    /** 验证分类正则合法性，无效则追加警告 */
    _validateCatRe (cat, field, warnings) {
    // v3.246：null/undefined 显式警告并跳过——此前 new RegExp(null) 隐式编译 /null/i
    // 字面量正则，会静默匹配含 "null"/"undefined" 文本的字段且无警告，行为与预期不符。
    // RULES-06：调用点均以 `if (cat)` 前置（同 _compileCatRe），本分支在内网调用链上
    // 当前不可达；按「防御性守卫」保留，勿删（挡住直接调用方传 null/undefined 的静默地雷）。
      if (cat === null || cat === undefined) {
        warnings.push(`⚠️ 配置「${field}」分类正则为空，该行将被忽略`)
        return
      }
      if (this.hasNestedQuantifier(cat)) {
        warnings.push(`⚠️ 配置「${field}」分类正则含灾难性回溯结构（嵌套量词，或组内交替/无限量词 + 组后重复，如 (a+)+、(a|aa)+），该行将被忽略：「${cat}」`)
        return
      }
      if (isRe2Available() && !compileUserRegex(String(cat), 'i')) {
        warnings.push(`⚠️ 配置「${field}」分类正则无效：「${cat}」`)
      }
    },

    /** 规则行分割的唯一实现（C9-011）：<br> / <br/> / <br /> / \r\n / \r / \n。
     *  恒返回数组，不做「有没有 ###」的判断——那是 _splitLines 的历史兼容契约（C9-017 登记）。
     *  xbk_filter_store 的 LINE_SPLIT_RE 与 scripts/console 的 split 属别的模块，本批未动；
     *  它们引用本方法即可与运行期同源（新增分隔形态只改上面那一个正则）。 */
    splitRuleLines (configStr) {
      if (configStr === undefined || configStr === null) return []
      let s
      try { s = typeof configStr === 'string' ? configStr : String(configStr) } catch (e) { return [] }
      if (!s) return []
      return s.split(RULE_LINE_SPLIT_RE)
    },

    /** 分类屏蔽的行级限定词拆分（v3.540）：返回 [{ line, scope }] 或 null（无前缀行 ⇒ 走原简单模式）。
     *  scope: 'category'（默认，匹配旧三次串）| 'cate'（大类:）| 'subcate'（细类:）。
     *  v3.543 修补：只写前缀不给值（如单独一行「细类：」）**不算**限定词行，按普通行逐字保留——
     *  否则计数（store 记 multi）与编译面（这里返回 null/空数组）不一致，保存 400、读回判 corrupt。
     *  只被 compileRules 的 pingbifenlei 分支调用；其它字段一律不认这两个前缀。 */
    splitCategoryScopedLines (configStr) {
      const lines = this.splitRuleLines(configStr)
      const out = []
      let scoped = false
      for (const raw of lines) {
        const text = String(raw).trim()
        if (!text) continue
        // 命中且冒号后有值才算限定词行；否则 scope/line 保持普通行（原文逐字，冒号写法不改）。
        const hit = scopePrefixOf(text)
        const scope = hit ? hit.scope : 'category'
        const line = hit ? hit.line : text
        if (hit) scoped = true
        if (line) out.push({ line, scope })
      }
      return scoped ? out : null
    },

    /** 解析多行配置（<br> / \n\n 分割），返回行数组 */
    _splitLines (configStr) {
    // v3.108 fuzz：/###/.test(Symbol) 隐式 String() 抛 TypeError——Symbol 视为无配置
      if (configStr === undefined || configStr === null || typeof configStr === 'symbol') return []
      let s
      try { s = String(configStr) } catch (e) { return [] } // 嵌套 Symbol 数组 String() 崩 → 无配置
      if (!s) return []
      if (!/###/.test(s)) return null // 简单模式（测试锁定契约；调用方均有 /###/ 守卫才调用）
      return this.splitRuleLines(s) // C9-011：分隔形态只有一份实现
    },

    /**
     * 编译过滤规则 —— 启动时执行一次
     * 将 Config.filter 中的字符串预编译为 RegExp / 结构化规则
     * 后续过滤直接使用编译后的规则，不再 new RegExp()
     */
    compileRules (rawCfg) {
      rawCfg = rawCfg || {}
      const compiled = {}

      // 编译简单的正则字段（不含 ### 时）
      for (const field of FILTER_FIELDS) {
      // v3.108 fuzz：String(嵌套 Symbol 数组) 崩 → 该字段置 null（跳过）
      // RULES-04（defer）：此处仍为裸读 rawCfg[field]——抛错 getter 会抛穿 compileRules，但
      // xbk_filter.js 的 explainFilter/_legacyListfilter 会捕获该异常并「告警 + 保守放行」
      // （test_filter.js 的「原始配置编译异常时告警并保守放行」锁定此契约）。在此吞掉异常会让
      // 那条告警消失、该测试转红，故不修；要修需同步改 xbk_filter.js 与 test_filter.js 断言。
        let val = rawCfg[field]
        if (val === undefined || val === null || typeof val === 'symbol') {
          compiled[field] = null
          continue
        }
        if (typeof val === 'number' || typeof val === 'object' || typeof val === 'boolean' || typeof val === 'bigint' || typeof val === 'function') {
        // v3.257：与 validateConfig 的字符串守卫口径对齐（非字符串一律拒绝），
        // 数字/对象/布尔/BigInt 等非字符串值 String 化后会变成误导性字面量正则（如 0 → /0/i、true → /true/i），直接跳过
          console.warn(`⚠️ 规则「${String(field)}」的值必须为字符串（当前为 ${typeof val}），已跳过`)
          compiled[field] = null
          continue
        }
        try { val = String(val) } catch (e) { compiled[field] = null; continue }
        if (!val) {
          compiled[field] = null
          continue
        }

        if (field === 'pingbifenlei' && /###/.test(val)) {
        // pingbifenlei 不支持 ### 多行，跳过
          compiled[field] = null
          continue
        }
        // v3.540：分类屏蔽的「大类:」「细类:」前缀行——出现即整字段按行编译成 multi，
        // scope 决定该行匹配哪份文本（大类/细类由 xbk_filter 从 cate_names/subcate_names 取）。
        // 无前缀行 ⇒ splitCategoryScopedLines 返回 null，走下面的原路径（简单模式/切块逐字不变）。
        if (field === 'pingbifenlei') {
          const scoped = this.splitCategoryScopedLines(val)
          if (scoped) {
            const rules = []
            for (const { line, scope } of scoped) {
              if (this.hasNestedQuantifier(line)) continue // ReDoS 防护，与简单模式同口径
              const valRe = compileUserRegex(line, 'i')
              if (!valRe) {
                if (isRe2Available()) console.warn(`⚠️ 配置「pingbifenlei」包含非法正则「${String(line)}」，已跳过`)
                continue
              }
              const prefix = scope === 'cate' ? CATE_LINE_PREFIX : scope === 'subcate' ? SUBCATE_LINE_PREFIX : ''
              rules.push({ cat: null, val: valRe, source: prefix + line, scope })
            }
            compiled[field] = rules.length > 0 ? { _type: 'multi', rules } : null
            continue
          }
        }
        if (/###/.test(val)) {
        // 多行多分类模式：预分割并编译每行
          const lines = this._splitLines(val)
          const rules = []
          for (const line of lines) {
            const { cat, val, parts } = this._parseLine(line)
            if (parts.length > 2) {
            // v3.239 口径统一：与 validateConfig 一致，行内多余 ### 仅前两段生效时告警
              console.warn(`⚠️ 配置「${String(field)}」行包含多个 ###，仅前两段生效：「${String(line)}」`)
            }
            if (parts.length >= 2) {
              if (!val) continue // 值正则为空 → 跳过（避免永真规则）
              let catRe = null
              if (cat) {
                catRe = this._compileCatRe(cat)
                if (!catRe) continue
              }
              let valRe = null
              if (this.hasNestedQuantifier(val)) continue // ReDoS 防护：灾难性回溯结构跳过
              valRe = compileUserRegex(val, 'i')
              if (!valRe && isRe2Available()) {
                console.warn(`⚠️ 规则「${String(field)}」包含非法正则「${String(val)}」，已跳过（v3.239 口径统一：validateConfig 与 compileRules 均告警）`)
                continue
              }
              if (!valRe) continue
              rules.push({ cat: catRe, val: valRe, source: line.trim() }) // valRe 恒真（失败已 continue）
            }
          }
          compiled[field] = { _type: 'multi', rules }
        } else {
        // 简单模式：直接编译为 RegExp
        // v3.156：先 trim——空白配置('   ')曾编译成 /   /i 假过滤（validateConfig 说忽略但实际生效）
          val = val.trim()
          if (!val) { compiled[field] = null; continue }
          // v3.390：按行写的多个值等价于 a|b（见 joinSimpleRegexLines）
          const simpleLines = simpleLinesOf(val) // v3.529：切块边界必须先取（join 之后行边界就没了）
          val = joinSimpleRegexLines(val)
          if (!val) { compiled[field] = null; continue }
          if (this.hasNestedQuantifier(val)) { compiled[field] = null; continue } // ReDoS 防护
          const blocks = buildSimpleBlocks(simpleLines, field)
          // v3.535（W4）：切成多块时**不再构造整段 RE2**——matchesCompiled 只要 blocks 非空就只走块
          // （整条正则在热路径 0 调用），编出来只白占 RE2 原生内存（线上两条 4k 分支主字段 ≈2.6 MiB）与启动时间。
          // `re: null` 是编译产物的**契约**（不是「缺失/编译失败」）：判定（matchesCompiled）、诊断
          // （explainFilter 经 matchesCompiled 走块，不懒编译）、载荷守卫（xbk_filter._passIfMissing 接受
          // 「re 非 null **或** blocks 非空」）都必须按此处理。`source` 逐字保留整段原文（filter.hash /
          // 诊断 ruleHash / ### 分支都依赖它）；`_type` 仍是 're'（compileStateOf 输出不变）。
          // 只切成 1 块时照旧编译整段并保留 re：块源码 === 整段源码（compileUserRegex 按源码缓存命中同一实例），
          // 砍它零收益零风险，留着让单块形态下任何读 re 的旧路径逐字不变。
          if (blocks && blocks.length > 1) {
            compiled[field] = { _type: 're', re: null, source: val, blocks }
          } else {
            // 单块：块源码逐字等于整段源码（chunkLinesByBranches 只按行 join），直接复用块实例
            // ——不依赖 compileUserRegex 的按源码缓存，`entry.re === blocks[0].re` 恒成立。
            const re = blocks && blocks.length === 1 ? blocks[0].re : compileUserRegex(val, 'i')
            if (re) {
              const entry = { _type: 're', re, source: val }
              // v3.529（O2）：blocks 是逐块短路用的等价副本；单块时 blocks[0].re === re（同一缓存实例）。
              // 任何一块编不出来/行不自包含/含命名组 ⇒ blocks 缺席，matchesCompiled 退回整条 re。
              if (blocks) entry.blocks = blocks
              compiled[field] = entry
            } else {
              if (!isRe2Available()) {
                compiled[field] = null
                continue
              }
              // 本分支只可能是「正则非法」：re2 不可用时上面 :240-243 已提前 return，走不到这里。
              // 旧文案说「无法使用安全正则引擎」，把原因指向引擎缺失，与事实相反（引擎可用，是正则编译失败）。
              console.warn(`⚠️ 规则「${String(field)}」包含非法正则「${val}」，已跳过（RE2 可用但编译失败；validateConfig 已告警）`)
              compiled[field] = null // 非法正则置 null 跳过（validateConfig 已警告）
            }
          }
        }
      }

      // 编译 pingbitime（特殊处理）
      // v3.156：先 trim——空白('   ')曾 Number→0 静默关闭时间过滤
      // v3.x：pingbitime 天数加上限 PINGBITIME_MAX_DAYS（3650000 天≈10000 年），
      // 超过视为无效（置 null 不编译）——巨大值(如 1e20)会让注册年龄永远达不到上限，等效永久拦截新账号。
      // C9-018：上限值取自引擎级唯一常量（不再就地写字面量），与 validateConfig 同源。
      let pbRaw = ''
      try { pbRaw = rawCfg.pingbitime === undefined || rawCfg.pingbitime === null ? '' : String(rawCfg.pingbitime).trim() } catch (e) { pbRaw = '' } // 脏配置无法转字符串时忽略规则，不让启动崩溃
      if (pbRaw) {
        if (/###/.test(pbRaw)) {
          const lines = this._splitLines(pbRaw)
          const rules = []
          for (const line of lines) {
            const { cat, val, parts } = this._parseLine(line)
            if (!val) continue // 空值跳过（与 pingbifenlei 惯例一致；否则 Number('')=0 静默生成 0 天规则，v3.238）
            if (parts.length >= 2) {
              let catRe = null
              if (cat) {
                catRe = this._compileCatRe(cat)
                if (!catRe) continue
              }
              const value = Math.floor(Number(val))
              if (Number.isFinite(value) && value >= 0 && value <= PINGBITIME_MAX_DAYS) {
                rules.push({ cat: catRe, value, source: line.trim() })
              } else if (Number.isFinite(value) && value >= 0 && value > PINGBITIME_MAX_DAYS) {
                console.warn(`⚠️ 配置「pingbitime」的天数值「${(parts[1] || '').trim()}」超过上限 ${PINGBITIME_MAX_DAYS} 天，已忽略`)
              }
            }
          }
          compiled.pingbitime = { _type: 'timeMulti', rules }
        } else {
          const value = Math.floor(Number(pbRaw))
          // v3.157：非法数值(如 'abc')→ null 不编译（曾落 value:0 静默关闭时间过滤；空白已 v3.156 处理）
          // v3.x：数值超过 PINGBITIME_MAX_DAYS 上限同样置 null 不编译（同下界处理）
          if (Number.isFinite(value) && value >= 0 && value <= PINGBITIME_MAX_DAYS) {
            compiled.pingbitime = { _type: 'time', value, source: pbRaw }
          } else {
            if (Number.isFinite(value) && value >= 0 && value > PINGBITIME_MAX_DAYS) {
              console.warn(`⚠️ 配置「pingbitime」的值「${pbRaw}」超过上限 ${PINGBITIME_MAX_DAYS} 天，已忽略`)
            }
            compiled.pingbitime = null
          }
        }
      } else {
        compiled.pingbitime = null
      }

      compiled.__compiled = true
      return compiled
    },

    /** pingbitime 天数上限（C9-018）：单一字面量，compileRules 与 validateConfig 共用；
     *  注入方（deps.RuleEngine）可直接取，用来替掉自己的同值副本（xbk_filter_store 的副本属别的模块）。 */
    PINGBITIME_MAX_DAYS,

    /** FILTER-01 / RULES-05：规则「实际编译生效」指纹。
     *  filterHash 此前只由配置**字节**（FILTER_FIELDS + pingbitime + zkt_gjc + 可选 UTC 日期）驱动，
     *  因此「同一份配置、不同环境/不同编译结果」时哈希不变：re2 缺失（compileUserRegex 恒返回 null，
     *  xbk_rules.js 的简单模式置 null 分支）或规则被 ReDoS 守卫（hasNestedQuantifier）丢弃时过滤面
     *  变宽，但缓存里已打 _f 的条目不会被失效、在缓存窗口内永不重评（改宽后静默漏推——与 C015 /
     *  v3.161 pingbitime 同类疏漏）。
     *  本方法把「re2 可用性 + 每个字段是否真的编译出规则（类型/条数）」折成一个稳定串，由 App 折进
     *  filterHash：只要编译生效面变化，filter.hash 随之变化 → 清 _f → 重新评估。
     *  刻意不含正则源码：源码已在 filterHash 的配置字段里，重复折入只会扩大哈希碰撞面、无新信息。
     *  同一环境内必须稳定（否则每轮都清 _f、每轮全量重评）。 */
    compileStateOf (compiled) {
      const describe = (c) => {
        if (!c || typeof c !== 'object') return 'null'
        const t = Utils.safeGet(c, '_type')
        if (t === 'multi' || t === 'timeMulti') {
          const rules = Utils.safeGet(c, 'rules')
          return t + ':' + (Array.isArray(rules) ? rules.length : 0)
        }
        if (t === 're' || t === 'time') return t
        return 'null'
      }
      const parts = ['re2=' + (isRe2Available() ? '1' : '0')]
      for (const f of FILTER_FIELDS) parts.push(f + '=' + describe(Utils.safeGet(compiled, f)))
      parts.push('pingbitime=' + describe(Utils.safeGet(compiled, 'pingbitime')))
      return parts.join(',')
    },

    // RE2 本身保证线性时间；完整匹配归一化后的输入，避免关键词位于长文本后半段时漏匹配。
    _normalizeReInput (s) {
    // 过滤链路与 URL 安全链路口径一致，匹配前剥离零宽字符。
      return s.replace(/[\u200B-\u200D\uFEFF]+/g, '')
    },

    /** 匹配入口的文本归一化（C9-007）：undefined/null/空串 → null（该字段不参与匹配，
     *  与 matchesCompiled/_catMatches 的缺失守卫同口径），其余经 String() 兜底后剥零宽。
     *  归一化是纯函数、同一输入结果恒定 ⇒ 调用方必须在**整次匹配**里只做一次。
     *  此前它藏在 _safeTest 里，multi 规则的逐条谓词把同一段正文归一化了「规则数」遍，
     *  成本 = O(规则数 × 文本长度) 的白扫（数百条规则 × 100k 正文可达数百 MB 级替换）。 */
    _normalizeMatchText (input) {
      if (input === undefined || input === null || input === '') return null
      try { return this._normalizeReInput(typeof input === 'string' ? input : String(input)) } catch (e) { return null }
    },

    /** 执行异常的一次性告警（本进程只发一次，热路径逐次告警会淹没 run.log） */
    _warnTestFail () {
      if (testFailWarned) return
      testFailWarned = true
      console.warn('⚠️ 过滤规则正则执行异常，已按「不命中/不拦截」处理（本进程不再重复告警）')
    },

    /** 规则正则 .test 的唯一出口（C9-008）
     *  .test 会在**运行时**抛（new RegExp 不抛）：V8 对超长正则延迟到首次 test 才编译并抛
     *  "Regular expression too large"；re2 包装对象、被污染/伪造的规则对象同理。
     *  此前三个调用面各自处理、口径不一：whitelistFilter 有 try/catch（异常→放行）、
     *  _catMatches 有 try/catch（异常→不命中），而 matchesCompiled 与 explainFilter 的
     *  首个规则查找**没有** try/catch——一条坏规则就抛穿整轮 run（该轮一条都不推）。
     *  统一契约：**异常永不冒泡，一律按 onFail 处理**（默认 false = 不命中）——
     *  拦截规则（matchesCompiled / checkTimeCompiled / _catMatches）不命中 ⇒ 放行；
     *  白名单（whitelistFilter）传 onFail=true ⇒ 保留（宁可多推不可少推）。re 形状不对
     *  （null/没有 test）与异常同处理：都无法判定是否命中，口径必须一致。
     *  告警每进程只发一次：这里是每条消息 × 每个字段 × 每条规则的热路径，逐次告警会淹没 run.log。
     *  本方法自行归一化输入（单次调用口径）；批量扫描请用归一化后的 _safeTestText（C9-007）。 */
    _safeTest (re, input, onFail = false) {
      let text
      try {
        // 形状守卫必须留在 try 内：伪造/被污染的规则对象可以是带抛错 test getter 的对象或 Proxy，
        // 「读一次 re.test」本身就会抛——放在 try 外等于给「异常永不冒泡」开一个后门。
        if (!re || typeof re.test !== 'function') return onFail
        text = this._normalizeReInput(typeof input === 'string' ? input : String(input))
      } catch (e) {
        this._warnTestFail()
        return onFail
      }
      return this._safeTestText(re, text, onFail)
    },

    /** 已归一化文本的 .test 出口（C9-007）：异常口径与 _safeTest 完全相同，只省掉归一化。
     *  text 必须来自 _normalizeMatchText/_normalizeReInput（调用方负责只做一次）。 */
    _safeTestText (re, text, onFail = false) {
      try {
        if (!re || typeof re.test !== 'function') return onFail
        return !!re.test(text)
      } catch (e) {
        this._warnTestFail()
        return onFail
      }
    },

    /** 多行规则分类匹配：无 cat 限制(匹配所有)或有 cat 且 catename 匹配 */
    _catMatches (rule, catename) {
      if (!rule.cat) return true
      if (catename === undefined || catename === null || catename === '') return false
      return this._safeTest(rule.cat, catename)
    },

    /** 已归一化分类名的匹配（C9-007）：catText 由 _normalizeMatchText 得到，
     *  null = 分类名缺失/不可用 ⇒ 不命中（与 _catMatches 的前置守卫同口径）。 */
    _catMatchesText (rule, catText) {
      if (!rule.cat) return true
      if (catText === null) return false
      return this._safeTestText(rule.cat, catText)
    },

    /** 多行规则任意匹配：分类匹配 + 断言成立即短路（与 _firstMatchingRule 共用同一遍扫描） */
    _anyRule (rules, catename, predicate) {
      // C9-016：与 _firstMatchingRule 是同一段「按序遍历、首个命中即返回」的循环，
      // 只有返回值不同（true/false vs rule/null）——统一由 _firstMatchingRule 实现，
      // 本方法只做布尔化，返回契约（严格 true/false）不变。
      return this._firstMatchingRule(rules, catename, predicate) !== null
    },

    /** 返回首个命中的多行规则（供可解释过滤复用；无命中返回 null） */
    _firstMatchingRule (rules, catename, predicate) {
      if (!Array.isArray(rules)) return null
      // C9-007：分类名在整次扫描里只归一化一次（此前 _catMatches → _safeTest 对每条规则
      // 都重跑一遍零宽替换，成本 = 规则数 × 分类名长度）；谓词侧的正文同样由调用方预归一化。
      const catText = this._normalizeMatchText(catename)
      for (const rule of rules) {
        if (this._catMatchesText(rule, catText) && predicate(rule)) return rule
      }
      return null
    },

    /** 使用编译后的规则进行匹配（单条）
     *  altTexts（v3.540，可选）：{ cate, subcate }，仅 pingbifenlei 的「大类:」「细类:」行消费；
     *  不传时这些行一律不命中（默认判定面不变）。 */
    matchesCompiled (compiled, fieldValue, catename, altTexts) {
      if (!compiled || fieldValue === undefined || fieldValue === null || fieldValue === '') return false
      let value
      try { value = typeof fieldValue === 'string' ? fieldValue : String(fieldValue) } catch (e) { return false } // 脏字段 toString/Symbol 失败时保守放行，不让整批 run 崩溃
      // C9-007：正文整次匹配只归一化一次——multi 分支的逐条谓词此前对同一段文本重跑归一化
      // （规则数 × 文本长度的纯浪费；归一化是纯函数，重复做结果不变）。
      const text = this._normalizeReInput(value)

      if (compiled._type === 're') {
      // 简单正则（形状守卫与 .test 异常处理都在 _safeTestText 内：不命中即放行）
      // v3.529（O2）：优先逐块匹配、命中即短路（各块与整段等价，见 buildSimpleBlocks）。
      // v3.535（W4）：多块编译产物的 re 恒为 null（不再编整段），**块非空即唯一判据**；blocks 缺失/非数组/
      // 空数组（单块形态、旧编译产物、手搓 { _type:'re', re } 夹具）⇒ 退回整条 re，行为逐字不变。
        const blocks = Array.isArray(compiled.blocks) ? compiled.blocks : null
        if (blocks && blocks.length > 0) {
          for (const block of blocks) {
            if (this._safeTestText(block && block.re, text)) return true
          }
          return false
        }
        return this._safeTestText(compiled.re, text)
      }

      if (compiled._type === 'multi') {
      // 多行多分类：任意一行匹配即匹配（分类名与正文都已在本次匹配里归一化过一次）
        if (!Array.isArray(compiled.rules) || compiled.rules.length === 0) return false
        // v3.540：限定了 scope 的行改吃大类/细类文本；未限定行仍吃本次匹配的正文/旧串。
        // 两个 alt 文本只归一化一次（与 C9-007 同一理由：逐条谓词里重跑是规则数 × 文本长度白扫）。
        const cateText = altTexts && typeof altTexts === 'object' ? this._normalizeMatchText(altTexts.cate) : null
        const subText = altTexts && typeof altTexts === 'object' ? this._normalizeMatchText(altTexts.subcate) : null
        // v3.541：缺字段归一成 null ⇒ 该行不命中（与 _catMatchesText 同口径）。null 直接交给
        // RegExp.test 会被 String 化成字面量 'null'，`大类:.*` / `细类:.+` 这类模式就会把所有
        // 缺 cate_names / subcate_names 的条目全挡（多挡 = 少推，本项目最忌的方向）。
        return this._anyRule(compiled.rules, catename, r => {
          if (r && r.scope === 'cate') return cateText !== null && this._safeTestText(r.val, cateText)
          if (r && r.scope === 'subcate') return subText !== null && this._safeTestText(r.val, subText)
          return this._safeTestText(r.val, text)
        })
      }

      return false
    },

    /** 编译后的天数规则检查
     *  categoryText（v3.541，可选）：`分类###天数` 行的分类限定文本。不传 ⇒ 旧口径取 `catename`；
     *  生产两条调用路径（`checkRegisterTime` 与 `explainFilter` 的判定）都显式传
     *  `FilterEngine._categoryMatchText(group)`（catename_legacy 优先），保证**判定与诊断同源**
     *  ——diagnose 侧 `timeMatchedRule` 用的正是同一个方法。 */
    checkTimeCompiled (compiled, group, categoryText) {
      const regTime = Utils.safeGet(group, 'louzhuregtime')
      if (!compiled || !group || regTime === undefined || regTime === null || regTime === '') return null // null = 不拦截；0 时间戳视为有效
      // 脏/无效注册时间（非空但 parseTime 失败，如非法格式）与"缺失"口径一致放行（return null）——
      // 曾因 daysComputed 归 0 天被误判为老号而拦截（parseTime 失败 → days=0 → value>0 拦截）
      const ms = Utils.parseTime(regTime)
      if (ms === null) return null
      const days = Utils.daysFrom(ms)

      if (compiled._type === 'time') {
        return compiled.value > days // true = 拦截
      }

      if (compiled._type === 'timeMulti') {
        // v3.541：分类限定与 pingbifenlei 同口径（调用方传 legacy 优先文本）；未传时维持旧口径。
        const catText = categoryText === undefined ? Utils.safeGet(group, 'catename') : categoryText
        return this._anyRule(compiled.rules, catText, r => r.value > days)
      }

      return false
    },

    /** 简单模式源码「能否编译生效」的唯一判定（v3.535 / W4；校验路径专用）
     *  与 compileRules 同一口径：先按行归一（v3.390 换行=或），能切成多块 ⇒ 视同「整段有效」
     *  （运行期本来就只走块，见 buildSimpleBlocks / matchesCompiled）；否则退回整段编译。
     *  **校验路径不得直接 compileUserRegex(整段)**：线上 4k 分支主字段的整条 RE2 编出来会按源码
     *  常驻 `_userReCache`（256 条缓存），把 W4「有分块就不编整段」的收益从 worker 与 console 两侧
     *  抵消掉。ReDoS（hasNestedQuantifier）仍由调用方各自把关，本方法只回答「能不能编」。
     *  @param {*} source 原始配置值（含换行；**不要**传已 join 的整段，否则行边界丢失、退回整段编译）
     *  @param {string} [fieldLabel] 仅用于退化告警里点名是哪个字段
     */
    simpleSourceCompiles (source, fieldLabel) {
      let text = ''
      try { text = String(source).trim() } catch (e) { return false } // 脏配置（抛错 toString）视为不可编译
      if (!text) return true // 空模式：compileRules 会置 null（无规则），不属于「非法」
      const lines = simpleLinesOf(text)
      const blocks = buildSimpleBlocks(lines, fieldLabel)
      if (blocks && blocks.length > 1) return true
      // 单块/不切块：与运行期同一条整段源码（单块时 blocks[0].source === 整段，缓存命中同一实例）
      return Boolean(compileUserRegex(joinSimpleRegexLines(text), 'i'))
    },

    /** 验证配置合法性（与 compileRules 共享解析逻辑） */
    validateConfig (cfg) {
      cfg = cfg || {}
      const warnings = []

      // v3.108 fuzz：配置值 String(嵌套 Symbol 数组) 崩 → 跳过该字段
      const safeStr = (v) => {
        if (v === undefined || v === null || typeof v === 'symbol') return ''
        try { return String(v) } catch (e) { return '' }
      }
      // RULES-04：配置对象可能是抛错 getter 的 Proxy（脏配置/被污染对象），裸读会把异常抛穿
      // 整轮 run。统一经 readField 读取：失败记一条告警并按「无该字段」处理，不再中断校验。
      const readField = (field) => {
        try { return { ok: true, value: cfg[field] } } catch (e) {
          // CodeRabbit PR #147：不要直接读 e.message——它可能是会抛的 getter，那会在 catch 里再抛、
          // 让「读字段失败只告警并跳过」的恢复路径失效。统一走 Utils.safeErrorText（内部经 safeGet）。
          warnings.push(`⚠️ 配置「${field}」读取失败（${Utils.safeErrorText(e, '未知错误')}），已忽略该字段过滤`)
          return { ok: false, value: undefined }
        }
      }

      // pingbifenlei 不支持 ### 多行分类语法，给明确警告
      const pbfl = readField('pingbifenlei')
      if (pbfl.ok && safeStr(pbfl.value) && /###/.test(safeStr(pbfl.value))) {
        warnings.push('⚠️ 配置「pingbifenlei」不支持 ### 多行分类语法，该规则将被忽略\n   如需按分类屏蔽，请直接写分类名正则，例如：微博|赚客吧')
      }

      for (const field of FILTER_FIELDS) {
      // 非字符串（对象/数组/数字等脏配置）→ 显式警告（String 化会把 '[object Object]' 当合法正则，静默怪行为），与 zkt_gjc 口径一致
        const raw = readField(field)
        if (!raw.ok) continue
        if (raw.value !== undefined && raw.value !== null && typeof raw.value !== 'string') {
          warnings.push(`⚠️ 配置「${field}」应为字符串，当前为 ${typeof raw.value}，已忽略该字段过滤`)
          continue
        }
        const val = safeStr(raw.value)
        if (!val) continue
        // RULES-02：模式侧零宽字符与输入侧不对称——匹配前待匹配文本已剥离零宽（_normalizeReInput），
        // 而模式里的零宽（复制粘贴常见）原样编译，会让该规则极难命中，此前还零告警。
        // 这里只补告警（零行为风险）：直接剥离模式中零宽会改变可选量词/字符类等结构语义，需产品决策。
        if (/[\u200B-\u200D\uFEFF]/.test(val)) {
          warnings.push(`⚠️ 配置「${field}」含零宽字符（U+200B-200D/U+FEFF）：匹配前文本会剥离零宽字符，该正则可能永不命中，建议删除模式中的零宽字符`)
        }
        // pingbifenlei 不支持 ### 多行语法，已在上面给出明确警告，跳过以避免逐行告警（与 compileRules 口径一致）
        if (field === 'pingbifenlei' && /###/.test(val)) continue
        // 多行模式：逐行验证
        if (/###/.test(val)) {
          const lines = this._splitLines(val) // C9-011：与 compileRules 同一份实现（此前就地重写正则）
          for (const line of lines) {
            const t = line.trim()
            if (!t) continue
            const { cat, val, parts } = this._parseLine(line)
            if (parts.length < 2) {
              warnings.push(`⚠️ 配置「${field}」行缺少 ### 分隔符，该行将被忽略：「${t}」`)
              continue
            }
            if (parts.length > 2) {
              warnings.push(`⚠️ 配置「${field}」行包含多个 ###，仅前两段生效：「${t}」`)
            }
            if (!val) {
              warnings.push(`⚠️ 配置「${field}」值正则为空，该行将被忽略（避免永真规则）：「${t}」`)
              continue
            }
            if (cat) this._validateCatRe(cat, field, warnings)
            if (this.hasNestedQuantifier(val)) {
              warnings.push(`⚠️ 配置「${field}」值正则含灾难性回溯结构（嵌套量词，或组内交替/无限量词 + 组后重复，如 (a+)+、(a|aa)+），该行将被忽略：「${val}」`)
              continue
            }
            if (isRe2Available() && !compileUserRegex(val, 'i')) {
              warnings.push(`⚠️ 配置「${field}」值正则无效或当前环境不支持：「${val}」`)
            }
          }
        } else {
          if (String(val).trim() === '') {
            warnings.push(`⚠️ 配置「${field}」为空白字符，将被忽略`)
            continue
          }
          // C048：简单模式与 compileRules 一致，用 trim 后值校验；v3.390 换行=或（此处只用于告警文案）
          const trimmedVal = joinSimpleRegexLines(val.trim())
          if (this.hasNestedQuantifier(trimmedVal)) {
            warnings.push(`⚠️ 配置「${field}」的正则含灾难性回溯结构（嵌套量词，或组内交替/无限量词 + 组后重复，如 (a+)+、(a|aa)+），该规则将被忽略：「${trimmedVal}」`)
            continue
          }
          // 与 compileRules 的 'i' 保持一致
          // v3.535（W4）：走 simpleSourceCompiles 且传**原始值**（保留行边界）——有分块形态时它只编块、
          // 不编整段，否则校验路径会把 4k 分支的整条 RE2 编出来常驻 _userReCache，抵消 W4 收益。
          if (isRe2Available() && !this.simpleSourceCompiles(val.trim(), field)) {
            warnings.push(`⚠️ 配置「${field}」包含无效或当前环境不支持的正则表达式：「${trimmedVal}」`)
          }
        }
      }

      // 验证 zkt_gjc（只看它关键词，与 App.run 预编译口径一致）
      // R11-1：非字符串（对象/数字等脏配置）→ 显式警告（String 化会把 '[object Object]' 当合法正则，静默怪行为）
      // RULES-04：同 readField——抛错 getter 时告警并跳过，不让异常抛穿整轮校验。
      const zkt = readField('zkt_gjc')
      const zktRaw = zkt.ok ? zkt.value : undefined
      if (zktRaw !== undefined && zktRaw !== null && typeof zktRaw !== 'string') {
        warnings.push(`⚠️ 配置「zkt_gjc」应为字符串，当前为 ${typeof zktRaw}，已忽略只看它过滤`)
      } else if (zktRaw && String(zktRaw).trim() === '') {
      // 与 App.run 口径一致：纯空白关键词为误配置，显式告警并忽略只看它过滤
        warnings.push('⚠️ 配置「zkt_gjc」为空白字符，已忽略只看它过滤')
      } else if (zktRaw && String(zktRaw).trim() !== '') {
      // P2（审查 2026-08-15）：zkt_gjc 首尾空白地雷——hash 与 App.run 均按字面正则匹配（不能 trim，
      // 空白在正则语义中有意义），' abc' 与 'abc' 行为完全不同；「只看它」是白名单语义，误配空格会
      // 静默全量滤空且无告警（pingbitime 已有同款告警，此处补齐低成本保险）。
        if (String(zktRaw) !== String(zktRaw).trim()) {
          warnings.push('⚠️ 配置「zkt_gjc」含首尾空白，将按字面正则匹配（不会被 trim）；若非有意配置请去除首尾空格')
        }
        if (this.hasNestedQuantifier(zktRaw)) {
          warnings.push('⚠️ 配置「zkt_gjc」的正则含灾难性回溯结构（嵌套量词，或组内交替/无限量词 + 组后重复，如 (a+)+、(a|aa)+），已忽略只看它过滤')
        } else {
          if (isRe2Available() && !compileUserRegex(zktRaw, 'i')) {
            warnings.push(`⚠️ 配置「zkt_gjc」包含无效或当前环境不支持的正则表达式：「${zktRaw}」`)
          }
        }
      }

      // 验证 pingbitime
      // v3.156：空白配置('   ')警告（曾静默当 0 关闭时间过滤，复制粘贴带空格常见）
      let pbStr = ''
      try { pbStr = cfg.pingbitime === undefined || cfg.pingbitime === null ? '' : String(cfg.pingbitime) } catch (e) { pbStr = ''; warnings.push('⚠️ 配置「pingbitime」无法转换为字符串，已忽略') }
      // v3.156：空白/首尾空格警告（多行 ### 不警告——行内分类已 trim，整串首尾空格是格式不是错误）
      if (pbStr.trim() === '' && pbStr !== '') {
        warnings.push('⚠️ 配置「pingbitime」为空白字符，将被忽略')
      } else if (!/###/.test(pbStr) && pbStr.trim() !== '' && pbStr !== pbStr.trim()) {
        warnings.push('⚠️ 配置「pingbitime」含首尾空白，已按去空格后的值处理')
      }
      if (pbStr.trim()) {
        // RULES-03：上限常量提为两形态共用——简单形态此前缺上限告警（compileRules 已置 null 并告警，
        // 校验侧却静默通过，两端口径不一致）。C9-018：值同样取自引擎级唯一常量。
        if (/###/.test(pbStr)) {
          const lines = this._splitLines(pbStr) // C9-011：与 compileRules 同一份实现（此前就地重写正则）
          for (const line of lines) {
            const { cat, val, parts } = this._parseLine(line)
            if (parts.length >= 2) {
              if (cat) this._validateCatRe(cat, 'pingbitime', warnings)
              if (val === '') {
                warnings.push(`⚠️ 配置「pingbitime」的行「${String(line).trim()}」天数值为空，已忽略该行`)
                continue
              }
              const tNum = Number(val)
              if (!Number.isFinite(tNum) || tNum < 0) {
                warnings.push(`⚠️ 配置「pingbitime」的天数值「${(parts[1] || '').trim()}」不是有效数字（需 ≥0 的有限数）`)
              } else if (!Number.isInteger(tNum)) {
                warnings.push(`⚠️ 配置「pingbitime」的天数值「${(parts[1] || '').trim()}」是小数，已按整数处理（建议使用整数天数）`)
              } else if (tNum > PINGBITIME_MAX_DAYS) {
                warnings.push(`⚠️ 配置「pingbitime」的天数值「${(parts[1] || '').trim()}」超过上限 ${PINGBITIME_MAX_DAYS} 天，已忽略`)
              }
            } else if (String(line).trim() !== '') {
              warnings.push(`⚠️ 配置「pingbitime」的行「${String(line).trim()}」缺少「###」分类/数值分隔符，已忽略该行`)
            }
          }
        } else {
        // 使用已经安全转换的 pbStr，避免 Symbol/valueOf 异常值再次进入 Number() 或模板插值。
          const tv = Number(pbStr)
          if (!Number.isFinite(tv) || tv < 0) {
            warnings.push(`⚠️ 配置「pingbitime」的值「${pbStr}」不是有效数字（需 ≥0 的有限数）`)
          } else if (!Number.isInteger(tv)) {
            warnings.push(`⚠️ 配置「pingbitime」的值「${pbStr}」是小数，已按整数处理（建议使用整数天数）`)
          } else if (tv > PINGBITIME_MAX_DAYS) {
            // RULES-03：与 compileRules 简单形态（置 null + console.warn）对齐，此前此处静默通过。
            warnings.push(`⚠️ 配置「pingbitime」的值「${pbStr}」超过上限 ${PINGBITIME_MAX_DAYS} 天，已忽略`)
          }
        }
      }
      // cache.maxSize 校验统一由 App.run（Config.cache.maxSize）负责；validateConfig 只接收 Config.filter，无此字段，
      // 此处不做双形态（cfg.cache.maxSize / cfg.maxSize）校验，避免死代码与口径矛盾。
      // v3.257：恢复去重，与清单声称的 "dedup keep" 一致；同一配置缺陷只警告一次。
      return [...new Set(warnings)]
    }
  }
  return RuleEngine
}

module.exports = { createRuleEngine }
