#!/usr/bin/env node
// 变异测试行段覆盖校验（v3.270 新增）：
// mutation.yml 的 mutate 行段是硬编码的，曾因文件增长静默漏测尾部 430 行
// （v3-part4 只到 4494，实际文件 4924 行）。本脚本校验：
//   1. mutation.yml 中每个长文件的行段必须覆盖到当前实际行数（无静默漏测）
//   2. 行段之间连续无缝隙、不重叠
// 用法：node scripts/check-mutation-ranges.js
// 退出码：0 = 通过；1 = 存在漏测或行段错误。CI/提交前均可运行。
'use strict'
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
// 环境注入用「!== undefined」判空而非 ||（#136 review F7）：夹具显式传空串时，|| 会静默回退去读真实
// mutation.yml，把「空输入」变成假绿（实测旧实现 MUTATION_WORKFLOW_TEXT="" 时 exit 0，且校验的是真实
// 文件）。故只要 TEXT 出现过（含空串）就以它为准，空串随后因零条目 fail-loud。
const workflowTextEnv = process.env.MUTATION_WORKFLOW_TEXT
const workflowPathEnv = process.env.MUTATION_WORKFLOW_PATH
// 空/仅空白的路径只在「没有 TEXT 注入、真的要读文件」时拦下（F-04）：path.resolve('') = cwd，
// readFileSync(目录) 抛裸 EISDIR 堆栈（不可读）。TEXT 已给出时该路径根本不参与读取，此时仍按空路径
// 退出，等于让一个被忽略的输入否掉有效注入（实测 PATH="" + 合法 TEXT 直接 exit 1，yml 压根没校验）。
// 失败收场照旧收敛到 exitIfDirectRun（直跑 exit 1、被 require 则 throw），与本文件其他提前退出一致。
if (workflowTextEnv === undefined && workflowPathEnv !== undefined && workflowPathEnv.trim() === '') {
  console.error('❌ MUTATION_WORKFLOW_PATH 不能为空（应指向 mutation.yml；不设置才会读仓库默认路径）')
  exitIfDirectRun(1)
}
const workflowPath = path.resolve(workflowPathEnv ?? path.join(root, '.github/workflows/mutation.yml'))
// 注入文本与真实读取必须在输出里可区分（F-04）：此前 TEXT 会无提示地整体替换掉真实 mutation.yml，
// 一次「看起来全绿」的校验实际校验的是注入文本。此告警只改可观测性，不改任何判定。
let yml
if (workflowTextEnv !== undefined) {
  console.warn('⚠️ 使用 MUTATION_WORKFLOW_TEXT 注入文本校验（未读取真实 mutation.yml）')
  yml = workflowTextEnv
} else {
  // 读不到 mutation.yml（路径写错/文件缺失/权限）必须转成可读的失败，而不是裸 ENOENT 堆栈——
  // 与下方正文文件的读取失败处理（fileRanges 循环里的 try/catch）同口径。
  try {
    yml = fs.readFileSync(workflowPath, 'utf8') // nosemgrep（仓库内固定路径，非用户输入）
  } catch (err) {
    console.error(`❌ 无法读取 mutation.yml（${workflowPath}）：${err.message}`)
    exitIfDirectRun(1)
  }
}

// matrix include 的唯一解析器：`- name:` / `- src:` / `- mutate:` 任一开头都算新条目，
// 引号（单/双）与缩进放宽，字段值停在空白或 #。
// 行段与 mutate 目标都从这里派生——避免「两个解析器口径不一致」（曾出现：条目校验接受单引号
// mutate，而旧的 range/target 正则只认双引号 → 合法 yml 被误报漏测）。
const ymlLines = yml.split(/\r?\n/)
const includeIdx = ymlLines.findIndex(line => /^\s*include:\s*$/.test(line))
const includeIndent = includeIdx === -1 ? -1 : ymlLines[includeIdx].match(/^\s*/)[0].length
const matrixEntries = []
let currentEntry = null
if (includeIdx !== -1) {
  for (const line of ymlLines.slice(includeIdx + 1)) {
    const indent = line.match(/^\s*/)[0].length
    if (/^\s*[A-Za-z_][\w-]*:/.test(line) && indent <= includeIndent) break // include 块结束（回到 steps: 等同级键）
    const trimmed = line.trim()
    let body = trimmed
    if (trimmed.startsWith('-')) {
      // 条目起始放宽：`- name:`、`-name:`、`-\tname:` 均视为新条目（曾漏掉无空格/制表符前缀的
      // 写法，导致条目字段缺失被误报成「缺 name」）；但去掉 `-` 前缀后为空或以 `#` 开头
      // （如 `- # 纯注释`、`-#注释`）的不算新条目，避免生成全空条目触发「缺 name 字段」误报。
      const rest = trimmed.slice(1).trim()
      if (rest === '' || rest.startsWith('#')) continue
      currentEntry = { name: null, src: null, mutate: null, config: null, timeout_ms: null }
      matrixEntries.push(currentEntry)
      body = rest
    }
    if (!currentEntry) continue
    // 字段解析走字符串切片而非正则：`\s*-?\s*` 这类相邻量词会被静态分析判为可回溯超线性（Sonar S8786）
    const colon = body.indexOf(':')
    if (colon <= 0) continue
    const key = body.slice(0, colon)
    // config / timeout_ms 不参与行段校验，只用于与 mutation-report 的两份解析器对账（C10-025）：
    // 本文件的解析器因此**同时看得到**另两份解析器关心的字段，分叉门禁才有同一份输入可比。
    if (key !== 'name' && key !== 'src' && key !== 'mutate' && key !== 'config' && key !== 'timeout_ms') continue
    let value = body.slice(colon + 1).trim()
    const quote = value[0]
    if (quote === '"' || quote === "'") {
      // 引号标量：内部的 # 属于值而非注释；`''`/`""` 是转义后的引号本身——连续两个相同
      // 引号折叠为一个并继续扫描，到真正的闭合引号为止；未闭合时回退为去掉开引号取全部
      // （防御性处理——仓库 yml 统一双引号，但解析器不应在首个相遇处误截断）。
      let raw = ''
      for (let i = 1; i < value.length; i++) {
        const ch = value[i]
        if (ch !== quote) { raw += ch; continue }
        if (value[i + 1] === quote) { raw += quote; i++ } else break // 闭合引号
      }
      value = raw
    } else {
      const hash = value.indexOf('#') // 裸标量：行内注释从 # 开始
      if (hash !== -1) value = value.slice(0, hash)
    }
    value = value.trim()
    if (value) currentEntry[key] = value
  }
}

const fileRanges = new Map()
const mutateTargets = new Set()
// 全文件变异条目（mutate 不带 `:`）是合法写法，但它不参与下面的行段校验：必须显式提示，
// 否则「矩阵里有这一条」会被读成「它的行段也被校验过了」（真实 mutation.yml 18 条里 15 条如此）。
const fullFileTargets = new Set()
// 格式非法的行段必须响亮失败（#136 review F1）：此前只无条件登记 mutateTargets、行段仅在
// /^\d+-\d+$/ 命中时才登记，于是把「xbk_function_v3.js:1-426」写成「:1-42x」既不报错、也不进入
// 逐文件校验循环 —— 该文件的行数/连续性/尾部检查被整段跳过，门禁照旧 exit 0（实测复现）。
const malformedRanges = []
for (const entry of matrixEntries) {
  if (!entry.mutate) continue
  const segments = entry.mutate.split(':')
  const file = segments[0]
  mutateTargets.add(file)
  // 冒号超过两段必须拦下（#136 CodeRabbit）：旧实现用解构只取前两段，于是「file.js:1-10:extra」
  // 会被当成合法的 1-10 放行、尾段被静默丢弃（实测旧实现对该夹具 exit 0 并报「1 段全覆盖」）。
  if (segments.length > 2) {
    malformedRanges.push({ name: entry.name || file, mutate: entry.mutate })
    continue
  }
  const range = segments[1]
  if (range === undefined) { // 完全不带行段 = 合法（按全文件变异处理）
    fullFileTargets.add(file)
    continue
  }
  if (!/^\d+-\d+$/.test(range)) {
    malformedRanges.push({ name: entry.name || file, mutate: entry.mutate })
    continue
  }
  const [start, end] = range.split('-').map(Number)
  if (!fileRanges.has(file)) fileRanges.set(file, [])
  fileRanges.get(file).push({ start, end })
}

// 「生产文件」的判定口径：运行时加载链上的模块，必须全部是 mutate 目标（缺一即漏测，审查 F-01）。
// 根目录 xbk_*.js 与 qinglong/xbk_push.js 是运行时模块/入口；scripts/status.js 被
// qinglong/xbk_push.js 顶层无条件 require（--status 诊断与常驻入口都会加载），此前漏列使本门禁与
// stryker.config.js 对同一份缺口双向对账假绿（实测 exit 0）；scripts/check-deps.js 仅是测试入口
// run_tests.js 的预检，按历史口径一并保留在此清单中。
const productionFiles = [
  ...fs.readdirSync(root).filter(file => /^xbk_.*\.js$/.test(file)),
  'qinglong/xbk_push.js',
  'scripts/check-deps.js',
  'scripts/status.js',
  'scripts/console.js'
]

// ── 运行链候选集（C10-009）──────────────────────────────────────────────────────────────
// 为什么需要它：productionFiles 是**手写清单**，与 mutate 清单只做单向比对（「清单里的都列了吗」）。
// 运行链上被顶层无条件 require 的模块只要没被写进清单，就既不在比对范围内、也不在 mutate 目标里
// ⇒ 门禁永久绿灯 + 零变异覆盖，而「清单漏了一行」这件事本身无法自证（实测：过滤器规则路径 /
// 文件权限收紧 / 判重缓存签名三个模块就是这样躺了很久）。故这里从**运行入口**出发派生候选集，
// 再与 mutate 清单**双向**核对；两张显式表（豁免 / 非运行时）都必须带理由，且做过期校验——
// 改名或删除后不清表，门禁自己变红。
const RUNTIME_ENTRIES = ['qinglong/xbk_push.js']
const JS_MODULE_RE = /\.(?:js|cjs|mjs)$/
// require(...) 的参数可能含嵌套括号（`require(path.join(ROOT, 'x'))`），故只取到第一个右括号为止：
// 参数里的引号字符串仍能被完整捕获，足够解析仓库内模块；拿不到引号时按「非字面量 require」记录。
const REQUIRE_CALL_RE = /require\s*\(([^)]*)\)/g
const QUOTED_LITERAL_RE = /(['"])((?:[^'"\\]|\\.)*)\1/g

// 把 require 的字符串实参解析成仓库内文件的相对路径（'/' 分隔）；解析不到返回 null。
// 口径：相对路径按**所在文件目录**解析；其它（裸名 / scripts/ 前缀 / path.join(ROOT, 'x') 里的
// 目录名）一律按**仓库根**解析——本仓的动态 require 只有这两种形态，实测逐个核对过。
function resolveRuntimeSpec (fromRel, spec, baseRoot = root) {
  if (!spec || spec.startsWith('/')) return null
  const base = spec.startsWith('.')
    ? path.resolve(path.dirname(path.join(baseRoot, fromRel)), spec)
    : path.join(baseRoot, spec)
  // 候选必须是**完整路径**：目录形式 `require('./dir')` 要拼成 `<base>/index.js`。此前用
  // `base + path.join('index.js')`（等价于 `base + 'index.js'`）得到的是 `<base>index.js`，
  // 目录 require 永远解析不到 ⇒ 该分支是死代码、运行链会漏掉 `dir/index.js`（门禁假绿）。
  for (const candidate of [base, base + '.js', base + '.cjs', base + '.mjs', path.join(base, 'index.js')]) {
    if (!candidate.startsWith(baseRoot + path.sep)) continue
    try {
      if (fs.statSync(candidate).isFile() && JS_MODULE_RE.test(candidate)) {
        return path.relative(baseRoot, candidate).split(path.sep).join('/')
      }
    } catch (e) { /* 不存在：试下一个候选 */ }
  }
  return null
}

// 从运行入口派生 require 闭包。只读源码文本、不执行任何运行时代码（入口有副作用，绝不能 require 它）。
// 注释行（`//` / `*` / `/*` 开头）跳过：注释掉的 require 不该把模块拖进候选集（也不该让门禁假红）。
// 非字面量 require（`require(localPath)`）无法静态解析 ⇒ 收进 unresolved 如实列出，由人工复核。
function deriveRuntimeChain (entries = RUNTIME_ENTRIES, chainRoot = root) {
  const chain = new Set()
  const unresolved = []
  const queue = entries.slice()
  while (queue.length) {
    const rel = queue.shift()
    if (chain.has(rel)) continue
    let source
    try {
      source = fs.readFileSync(path.join(chainRoot, rel), 'utf8') // nosemgrep（仓库内相对路径，非用户输入）
    } catch (err) {
      unresolved.push(`${rel}: 读取失败 —— ${err.message}`)
      continue
    }
    chain.add(rel)
    for (const line of source.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
      REQUIRE_CALL_RE.lastIndex = 0
      let call
      while ((call = REQUIRE_CALL_RE.exec(line)) !== null) {
        const specs = [...call[1].matchAll(QUOTED_LITERAL_RE)].map(m => m[2])
        if (!specs.length) {
          unresolved.push(`${rel}: require(${call[1].trim().slice(0, 60)})（非字面量实参，静态闭包看不到）`)
          continue
        }
        for (const spec of specs) {
          const resolved = resolveRuntimeSpec(rel, spec, chainRoot)
          if (resolved) queue.push(resolved)
        }
      }
    }
  }
  return { chain: [...chain].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), unresolved }
}

// 显式豁免：运行链上但**有意不列 mutate 目标**的模块，理由必须写清楚（空理由判红）。
// ⚠️ 这是「已登记的零变异覆盖缺口」，不是「没问题」：豁免表要逐条评审，新增条目必须说明为什么
// 不该变异、以及它的行为由哪些套件经调用方覆盖。
const MUTATION_EXEMPT = new Map([
  ['scripts/filter-rules-paths.js',
    '为消除 Codacy/Semgrep 的路径注入误报，从 xbk_filter_store 抽出的**纯路径构造**助手（51 行、无 fs 调用、不读内容）；行为由 filter-store 套件经 FilterStore 调用方覆盖。矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'],
  ['scripts/owner-only-mode.js',
    '同源抽出的**仅 stat+chmod** 权限收紧助手（52 行，入参只来自 FilterStore 的字面量文件名路径）；行为由 filter-store 套件的 0600 收紧用例经调用方覆盖，矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'],
  ['scripts/message-signature.js',
    '只做一次 statSync + mtime 签名的只读助手（21 行，给默认 push.json 判重缓存用），返回 null 的每条降级分支由 status 套件经 readStatus 覆盖；矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'],
  ['scripts/status-utils.js',
    '为消除 Codacy 的「非字面量 new RegExp」误报，从 scripts/status.js 抽出的 6 行 Utils 实例（createUtils + safeRe 形态），无 fs 调用、不拼路径；它算出的身份结论由 status 套件直测（readMessages 的 journal 回放用例逐条对比运行侧 MessageStore.readMessages）覆盖，矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'],
  ['scripts/log-archive.js',
    '日志周档的 IO 编排（周界计算/封档/多成员 gzip 分页/保留清理），与 fs 强耦合、变异体多为「读不到就崩」的等价体；行为由 test_storage.js 的周档用例直测（自然周边界/封档行数与清空/第 13 页按行号定位/明文档末页/保留 0 周连 idx 删除）+ 控制台 e2e 手测（list/页码/压缩档第 3 页）覆盖。矩阵暂未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'],
  ['scripts/similar-dedupe.js',
    '近似去重的纯函数助手（归一化/相似度/时间窗裁剪/追加，无 IO、无定时器），第三方 fuzzball 负责打分；矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口。行为由 test_similar_dedupe.js 直测（findSimilarTitle 命中/未命中/价格与券档护栏 + isSimilarTitle 结论一致的随机对账）+ test_app_unit.js 的 6 例直测（重复/不相关/过期窗口/空标题/短标题/上限裁剪）+ test_app.js 的 2 例经 run() 端到端覆盖（10 分钟内只推一条、过期恢复推送）'],
  ['scripts/xbk-batch.js',
    '攒批推送的 **IO 编排**（配置/状态读写、原子写与 O_EXCL 锁、入队幂等、分条发送与失败保留、CLI），' +
    '与 fs 和系统时钟强耦合，变异体大量是「读不到就崩/时钟偏移」的等价体。' +
    'v3.550（三路复审第 12 条）已把纯判定（配置校验/静默/整点与提前释放窗口/触发判定/下次预计/人话状态）' +
    '拆到 scripts/xbk-batch-pure.js，作为 batch-pure 段进矩阵（TAP 档 perTest）——本文件只剩 IO 编排，' +
    '这部分无法脱离真实文件系统与进程时钟做有意义的变异。' +
    '行为由 test_batch.js 直测（100 例：数字边界与范围文案、整点定点的分/秒边界与只开定点主用法、提前释放窗口（A/B 边界、到点只 1 条也发、56–10 每分钟一条聚合、同分钟不双发、空分钟跳过、窗口内压制三条规则、过 B 重新计时、A=B 关闭、跨午夜/跨月、Σ 守恒）、组合语义、01:59/02:00/06:59/07:00 静默补发、空批、发完清零、' +
    '合集与 xbk-digest 同 HTML、200 条分条守恒、关闭开关、整批失败重试与多分条中途失败不重发不遗漏、失败后计数/窗口/整点均不推进且下一次检查立刻重试、重启不丢、坏状态留证、' +
    '入队幂等、状态四项、xbk_app 集成缝、CLI 端到端；另含 v3.550 复审 16 例：跨重启 07:00 补发、落盘失败 fail-closed、' +
    'busy 不假报成功、锁 token 归属与陈旧回收、缺配置=关闭、显式关闭优先、03:00 CST 确定性时钟、状态人话、文档命令每小时一次、' +
    '批次层脱敏、CLI/运行入口同目录、状态过大 fail-closed、FIFO 不阻塞）+ test_app 的既有管线用例经 run() 覆盖关闭路径。' +
    'v3.566 新增发送前重匹配直测 26 例（test_batch.js 138→164：新增词拦掉剩余照发、全拦不发且落盘、规则损坏 fail-open、告警只打一次、' +
    '非法正则按 App 口径判损坏、无覆盖文件不告警、TTL 过期放行/未过期照拦、全拦清 quietSuppressed、部分拦 windowStart/quietSuppressed 重算、' +
    '楼主/大类规则与白名单、正文按原文判定、登记时间规则、content_html 不误删、旧条目无快照不判、快照上限、status blocked、preview 只读重判、00:10 静默前不打补发标记、夜里被拦后 status 不报 quiet-end、zkt_gjc 白名单收紧、规则按 XBK_CACHE_DIR 读、落盘失败停发回滚、--tick 全拦清队列、preview recheckSkipped）；' +
    '矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'],
  ['scripts/xbk-digest.js',
    '线报汇总的渲染/分条/抓取编排（HTML 卡片、双预算贪心分条、verifyPack 不变量、控制台区间抓取与 total 对账），' +
    '与 fs/http/控制台接口强耦合、大量分支是「抓不到就退出码 3/4」的 IO 故障体；v3.545–v3.548 三轮独立复审已把它' +
    '的判定口径逐条钉进 test_digest.js（89 例：分条守恒/字节字符双预算/单条截断/实体注入/参数墙/价格上下文/CLI 端到端），' +
    'v3.549 起又被 test_batch.js 经 renderBatch 直测（同一批条目必须产出与 packChunks 逐字相同的 HTML）。' +
    'v3.568 起每斤价来源门槛（perJinEligible）按 catename 顶层大类判定，正负例由 test_digest.js v3.568-1…2 直测（微博食品饮料/复合大类/更多食品词放行，更多非食品/生活服务/家居日用/电脑数码/两段串拒绝，旧队列空 perJinText 重算）。' +
    '矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'],
  ['scripts/xbk-per-jin.js',
    '食品每斤价纯函数解析器（正则/单位换算/件数与赠品重量消歧，无 IO、无依赖、不按 id/标题特判）。' +
    'v3.562 接入 xbk-digest renderItem；test_digest.js 直测了 computed/skip、两位小数与四舍五入进位、0.00 隐藏、' +
    '来源门槛、标题已写每斤价、规格×件数、买赠、净重/共W、带箱无净重、非食品、异常/NaN/≤0、标题与正文截断保留原值、' +
    '长数字标题性能；v3.563 新增多件总价/件数/含赠/正文元斤冲突/安全闸/区间重量×条数/无分隔符gNN袋整单总重/正文共W/元一箱单位尾价的行为直测（test_digest.js v3.563-1…10，含归一化前原始正文算价）；' +
    'v3.564 补区间重量取下限（普通区间/共享单位）/正文带箱无净重/拍N发M计重/N包*W小包装计重(5包*80g)/无分隔符2袋/容器单价与包装倍率/300g×10只包内个数/送1件并计/标题元斤冲突 skip 的直测（v3.564-1…4）；' +
    'v3.565 补来源门槛扩展到“更多”分类（含非食品负例）与 `100*3g` 数量在前/赠20条/后置包装倍率的直测（v3.565-1…3，7862715 显示 35.95、7796181 显示 86.11、100*3g*2袋 600g）；' +
    'v3.566 补“加购N件”不算购买件数/“需买4件”门槛条件与规格数量/区间重量/`800g/箱×2件` 的直测（v3.566-1…4）；' +
    'v3.567 补 N支/根 与 N条装/支装 的“装”保护（不误乘）、`800g/箱×2件` 正文三种单件价措辞（1600g/9.36）及 108.5g*15只/2113g30件礼盒/2包*480g/720g×24个 边界回归的直测（v3.567-1…3）；' +
    'v3.568 补顶层大类门槛正负例（微博/复合大类、更多非食品、两段串与家居日用/电脑数码拒绝）与 `饲料` 非食品拦截的直测（v3.568-1…2）；' +
    '正文消歧其余细分支（contentSaysPerUnit / contentTotals / contentCounts 的组合路径）与多规格歧义未逐条覆盖 ⇒ 已知缺口。' +
    '矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口']
])

// 反向标注：是 mutate 目标、但**不在**运行入口的 require 闭包里的模块，必须写明原因。
// 否则「mutate 了一个早已不上运行链的死文件」也会被当成覆盖（是另一种假绿）。
const NON_RUNTIME_MUTATE_TARGETS = new Map([
  ['scripts/check-deps.js',
    '只被测试入口 run_tests.js 顶层 require（依赖预检），运行时不加载；按历史口径仍列为 mutate 目标（测试入口的预检逻辑也要有覆盖）'],
  ['scripts/console.js',
    '独立 CLI（网页控制台）：由用户/调度器以 `node scripts/console.js` 启动，不经运行入口 require 或 spawn，静态闭包看不到；它仍是生产模块，故保留 mutate 目标']
])

// 零变异覆盖登记（B4 / D-001 · D-005）：控制台拆分出来的路由表 + 6 个 handler 都**不在**
// mutation.yml 矩阵里，也**不在**运行链上——`scripts/console.js` 本身是 NON_RUNTIME_MUTATE_TARGETS
// （独立 CLI，不进运行入口的 require 闭包），所以这些拆分文件连「被 console.js require」都看不出来。
// 因此它们既不能塞进 MUTATION_EXEMPT（那张表的第 ③ 条校验只认「在运行链上」的模块，塞进去会被判
// 「豁免已过期」），也不该假装有覆盖。做法＝显式登记 + 两条硬校验：
//   ① `scripts/console-handlers/` 下每个 `.js` 与 `scripts/console-routes.js` 必须
//      「在 mutate 目标里」或「在本表里」——**新增文件不得静默零覆盖**；
//   ② 本表里的路径必须真实存在——文件删了/改名了，登记必须跟着删（否则名单本身变成新盲区）。
const CONSOLE_SPLIT_REASON = '控制台是独立 CLI（`node scripts/console.js` 启动）、不进运行链的 require 闭包；行为由 test_console_routes.js（路由表 + handler 直测）与 test_console.js（e2e / 结构红线 / 只读纯函数）直测；mutation.yml 矩阵未拆该段 ⇒ 显式登记为零变异覆盖的已知缺口'
const NON_RUNTIME_ZERO_COVERAGE = new Map([
  ['scripts/console-routes.js', `控制台路由表（140 行，把 /api/* 映射到 handlers）：${CONSOLE_SPLIT_REASON}`],
  ['scripts/console-handlers/config.js', `控制台 /api/config 处理器：${CONSOLE_SPLIT_REASON}`],
  ['scripts/console-handlers/logs.js', `控制台 /api/logs 处理器：${CONSOLE_SPLIT_REASON}`],
  ['scripts/console-handlers/messages.js', `控制台 /api/messages 处理器：${CONSOLE_SPLIT_REASON}`],
  ['scripts/console-handlers/runs.js', `控制台 /api/runs 处理器：${CONSOLE_SPLIT_REASON}`],
  ['scripts/console-handlers/security.js', `控制台鉴权/安全处理器：${CONSOLE_SPLIT_REASON}`],
  ['scripts/console-handlers/system.js', `控制台 /api/system 处理器：${CONSOLE_SPLIT_REASON}`]
])

// 必须「在 mutate 目标里或已登记」的候选集：整个 handlers 目录 + 路由表文件。
// 新加 handler 时无需改这里（目录扫描），但必须在 NON_RUNTIME_ZERO_COVERAGE 补登记，否则判红。
const ZERO_COVERAGE_DIRS = ['scripts/console-handlers']
const ZERO_COVERAGE_FILES = ['scripts/console-routes.js']
function listZeroCoverageCandidates () {
  const out = []
  for (const dir of ZERO_COVERAGE_DIRS) {
    let entries = []
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }) // nosemgrep（仓库内固定目录，非用户输入）
    } catch (err) {
      // 目录消失不是「没有候选」，而是判据本身失效：交给调用方按不可判定处理。
      throw new Error(`零变异覆盖候选目录不可读：${dir}（${err.code || err.message}）`)
    }
    for (const ent of entries) {
      if (!ent.isFile() || !/\.js$/.test(ent.name)) continue
      out.push(`${dir}/${ent.name}`)
    }
  }
  for (const file of ZERO_COVERAGE_FILES) out.push(file)
  // 显式比较器（Sonar S2871）：无参 sort 按 UTF-16 码元排序，且 Sonar 判为 CRITICAL BUG。
  // 候选全是小写 ASCII 路径，localeCompare 在任意 locale 下顺序一致（测试钉住了期望顺序）。
  return out.sort((a, b) => a.localeCompare(b))
}

// 纯判定函数（导出给 test_check_mutation_ranges.js 直接驱动正反例）：文件集 × 登记表 × 存在性。
function auditZeroCoverage ({ files, mutateTargets, registry, exists }) {
  const errors = []
  const targetSet = mutateTargets instanceof Set ? mutateTargets : new Set(mutateTargets || [])
  const reg = registry instanceof Map ? registry : new Map(Object.entries(registry || {}))
  const existsFn = typeof exists === 'function' ? exists : () => true
  const list = Array.isArray(files) ? files : []
  // ① 候选文件必须二选一（mutate 目标 / 登记），登记必须有理由
  for (const file of list) {
    if (targetSet.has(file)) continue
    if (reg.has(file)) {
      if (!String(reg.get(file) || '').trim()) {
        errors.push(`零变异覆盖登记 ${file} 的理由为空：必须写明「为什么矩阵没拆这一段、行为由哪些套件直测」，空理由等于静默豁免`)
      }
      continue
    }
    errors.push(`控制台拆分文件 ${file} 既不是 mutation.yml 的 mutate 目标、也不在 NON_RUNTIME_ZERO_COVERAGE 里：` +
      '新增文件不得静默零覆盖（列入 mutate 目标，或在表里写明「为何零覆盖 + 由哪些套件直测」）')
  }
  // ② 登记不得过期：路径必须真实存在，且不能同时又变成 mutate 目标（两种口径互斥）
  for (const file of reg.keys()) {
    if (targetSet.has(file)) {
      errors.push(`NON_RUNTIME_ZERO_COVERAGE 的 ${file} 已是 mutate 目标：登记已过期（该文件已被矩阵覆盖），请删除该条`)
    }
    if (!existsFn(file)) {
      errors.push(`NON_RUNTIME_ZERO_COVERAGE 的 ${file} 不存在：登记已过期（文件已删除/改名），请删除该条`)
    }
  }
  return { errors, stats: { candidates: list.length, registered: reg.size } }
}

// 纯判定函数（导出给 test_check_mutation_ranges.js 直接驱动靶向反例）：两个方向 + 过期条目 + 空理由。
function auditRuntimeChain ({ chain, mutateTargets, exempt, nonRuntime }) {
  const errors = []
  const chainSet = new Set(chain)
  const targetSet = mutateTargets instanceof Set ? mutateTargets : new Set(mutateTargets)
  const exemptMap = exempt instanceof Map ? exempt : new Map(Object.entries(exempt || {}))
  const nonRuntimeMap = nonRuntime instanceof Map ? nonRuntime : new Map(Object.entries(nonRuntime || {}))
  // ① 正向：运行链上的每个模块必须「是 mutate 目标」或「显式豁免（且有理由）」
  for (const file of chainSet) {
    if (targetSet.has(file)) continue
    if (exemptMap.has(file)) {
      if (!String(exemptMap.get(file) || '').trim()) {
        errors.push(`运行链模块 ${file} 的豁免理由为空：豁免必须写明「为什么不该变异」，空理由等于静默豁免`)
      }
      continue
    }
    errors.push(`运行链模块 ${file} 既不是 mutation.yml 的 mutate 目标、也没有显式豁免（新增/改名运行链模块时必须二选一：列入 mutate 目标，或在 MUTATION_EXEMPT 里写明豁免理由与调用方覆盖）`)
  }
  // ② 反向：mutate 目标必须在运行链上，或显式标注「非运行时（且有理由）」
  for (const file of targetSet) {
    if (chainSet.has(file)) continue
    if (nonRuntimeMap.has(file)) {
      if (!String(nonRuntimeMap.get(file) || '').trim()) {
        errors.push(`mutate 目标 ${file} 的「非运行时」标注理由为空：必须写明它为何不在运行链上`)
      }
      continue
    }
    errors.push(`mutate 目标 ${file} 既不在运行链上、也没有显式标注为非运行时模块（NON_RUNTIME_MUTATE_TARGETS）：变异一个不上运行链的文件等于零收益覆盖`)
  }
  // ③ 过期条目：两张表都必须随代码演进自动失效，否则清单本身会成为新的盲区
  for (const file of exemptMap.keys()) {
    if (!chainSet.has(file)) errors.push(`MUTATION_EXEMPT 的 ${file} 不在运行链上：豁免已过期（模块已删除/改名或不再被运行入口加载），请删除该条`)
    if (nonRuntimeMap.has(file)) errors.push(`${file} 同时出现在 MUTATION_EXEMPT 与 NON_RUNTIME_MUTATE_TARGETS：两个口径互斥`)
  }
  for (const file of nonRuntimeMap.keys()) {
    if (!targetSet.has(file)) errors.push(`NON_RUNTIME_MUTATE_TARGETS 的 ${file} 不是任何 mutate 目标：标注已过期（该文件已不在矩阵里），请删除该条`)
  }
  return { errors }
}

// ── matrix include 解析器一致性（C10-025）───────────────────────────────────────────────────
// 同一份 mutation.yml 的 include 块有**三份独立**解析器：
//   ① 本文件（name/src/mutate）—— 行段与 mutate 目标的权威来源；
//   ② scripts/mutation-report.js 的 parseMatrixRunnerConfigs（name/config）—— 日报标注 command 档；
//   ③ scripts/mutation-report.js 的 parseMatrixTimeouts（name/timeout_ms）—— 日报的「超时上限」列。
// 三份键集合各不相同、实现各自演进（近似解析器）。当前对真实 yml 输出一致，但此前**没有任何门禁**
// 在它们分叉时报警，真实事故形态就是「某条目少了 config 字段」：本文件的 name/src/mutate 校验全绿，
// 而 ② 会静默丢掉该段 ⇒ 日报不再标注它的 runner 档位（读者会把 command 档的分数与 TAP 档混比）。
// 这里把**同一份 yml 文本**分别喂三份解析器，段名集合不一致即响亮失败（判据只增不减：行段/连续性/
// 尾部/config 对账/运行链核对一条没动）。
function auditMatrixParsers (ymlText, entries, reporters = {}) {
  const parseConfigs = reporters.parseMatrixRunnerConfigs
  const parseTimeouts = reporters.parseMatrixTimeouts
  if (typeof parseConfigs !== 'function' || typeof parseTimeouts !== 'function') {
    return {
      errors: ['matrix 解析器一致性校验缺少注入的 parseMatrixRunnerConfigs / parseMatrixTimeouts（fail-closed：没有对照就没有判据）'],
      stats: { entries: 0, configs: 0, timeouts: 0 }
    }
  }
  const list = (entries || []).filter(e => e && e.name)
  const names = [...new Set(list.map(e => e.name))]
  const configs = parseConfigs(ymlText)
  const timeouts = parseTimeouts(ymlText)
  const errors = []
  // ① name-only 解析器（timeout）：对缺字段不敏感，看不见某个段就是解析器本身分叉 —— 无条件对账。
  for (const name of names) {
    if (!timeouts.has(name)) {
      errors.push(`matrix 解析器分叉：本文件看到段「${name}」，而 mutation-report.parseMatrixTimeouts 没看到` +
        '⇒ 日报的「超时上限」列会静默回落缺省 300s')
    }
  }
  for (const name of timeouts.keys()) {
    if (!names.includes(name)) {
      errors.push(`matrix 解析器分叉：mutation-report.parseMatrixTimeouts 多出段「${name}」，本文件的 include 解析器没看到`)
    }
  }
  // ② config 解析器：**仅当这份 yml 声明了 config 字段**时对账。
  //    理由：本脚本的夹具/补丁片段按契约只需 name/src/mutate（test_check_mutation_ranges.js 的
  //    合成矩阵就是这样写的），而真实矩阵每段都有 config（由 test_ci_skip_suites 的 assertMatrixConfigs
  //    另行锁死）。只要 yml 里出现 config，就必须每段都被 ② 看见 —— 半套 config 才是真分叉（某条目
  //    被 ② 静默丢掉 ⇒ 日报不标注它的 runner 档位）。
  if (list.some(e => e.config)) {
    for (const entry of list) {
      if (!configs.has(entry.name)) {
        errors.push(`matrix 解析器分叉：本文件看到段「${entry.name}」，而 mutation-report.parseMatrixRunnerConfigs 没看到` +
          '（该条目缺 config 字段，或写法它不认）⇒ 日报会静默不标注该段的 runner 档位')
      } else if (entry.config && configs.get(entry.name) !== entry.config) {
        errors.push(`matrix 解析器取值分叉：段「${entry.name}」的 config，本文件读到 ${JSON.stringify(entry.config)}，` +
          `parseMatrixRunnerConfigs 读到 ${JSON.stringify(configs.get(entry.name))}`)
      }
    }
    for (const name of configs.keys()) {
      if (!names.includes(name)) {
        errors.push(`matrix 解析器分叉：mutation-report.parseMatrixRunnerConfigs 多出段「${name}」，本文件的 include 解析器没看到`)
      }
    }
  }
  // ③ timeout_ms 取值对账：只有 yml 明确写了 timeout_ms 的段才比（缺省 300000 由 ③ 侧自行回落）
  for (const entry of list) {
    if (!entry.timeout_ms) continue
    const parsed = timeouts.get(entry.name)
    const expected = Number(entry.timeout_ms)
    if (parsed !== undefined && parsed !== expected) {
      errors.push(`matrix 解析器取值分叉：段「${entry.name}」的 timeout_ms，本文件读到 ${JSON.stringify(entry.timeout_ms)}，` +
        `parseMatrixTimeouts 读到 ${JSON.stringify(parsed)}（非正整数会被它静默回落 300000）`)
    }
  }
  return { errors, stats: { entries: names.length, configs: configs.size, timeouts: timeouts.size } }
}

// 失败收敛点：直接运行（node scripts/check-mutation-ranges.js）时按 code process.exit，保证 CI /
// `npm run check` 照旧 fail-loud（非零退出）；被 require 时（test_check_mutation_ranges.js 复用
// globMatcher / listRepoJsFiles）改为 throw —— require 者同样必须拿到失败信号。此前 require 路径
// 只置失败标记并降级返回，使「依赖模块加载失败 / mutation.yml 无任何行段」退化成 stderr 噪音，
// require 者拿到「校验通过」的假象（R2 审查发现；虽被同文件的 spawn 夹具兜住，但属脆弱点）。
function exitIfDirectRun (code) {
  if (require.main === module) process.exit(code)
  throw new Error('check-mutation-ranges 校验失败：详见上方 stderr 输出（被 require 时以 throw 传递失败）')
}

let failed = false

// 非法行段在此结算（#136 review F1）：置于 fileRanges 空值早退之前，故即使整份 yml 都是非法行段，
// 也会同时打出「格式非法」与「未解析到任何行段」两条信息，两条路径都非零/抛错。
for (const bad of malformedRanges) {
  console.error(`❌ matrix「${bad.name}」的 mutate 行段格式非法：${bad.mutate}（应为 "file.js:start-end"；旧实现会静默忽略该条，使该文件整段跳过行段校验）`)
  failed = true
}

// 全文件变异条目的提示（⚠️ 级，不改退出码）：它本身不是失败，只是把「哪些条目不参与行段校验」
// 明说出来——否则下面的 ✅ 行段清单会被误读成「矩阵每一条都校验过行段」。
if (fullFileTargets.size) {
  console.warn(`⚠️ ${fullFileTargets.size} 个 mutate 目标未带行段（按全文件变异处理，不参与行段连续性/尾部校验）：${[...fullFileTargets].join(', ')}`)
}

// 全文件条目与带行段条目走同一套「引用目标必须真实存在于仓库内且可读」的校验（F-02）：此前
// 存在性/可读性检查只写在下方 fileRanges 循环里，全文件目标只登记进 fullFileTargets、仅被上一行
// 打成一条 ⚠️，于是把矩阵里的真实目标换成不存在的幽灵（如 scripts/ghost-nonexistent.js）既不报错
// 也不影响退出码——「矩阵里有这一条」被读成「它被校验过了」。这里补齐同一口径（只做存在性/可读性，
// 全文件条目不参与行数/行段校验）。
for (const file of fullFileTargets) {
  const filePath = path.resolve(root, file)
  if (!filePath.startsWith(root + path.sep)) {
    console.error(`❌ ${file}: 路径越出仓库根目录，拒绝处理`)
    failed = true
    continue
  }
  if (!fs.existsSync(filePath)) { // nosemgrep（filePath 已做 resolve + 仓库根前缀校验，运行时防护到位）
    console.error(`❌ ${file}: mutation.yml 引用的文件不存在`)
    failed = true
    continue
  }
  try {
    fs.readFileSync(filePath, 'utf8') // nosemgrep（filePath 已做 resolve + 仓库根前缀校验；此处仅验证可读性）
  } catch (err) {
    console.error(`❌ ${file}: 读取失败 —— ${err.message}`)
    failed = true
  }
}

// 早退守卫的真实意图：拦「解析压根没产出任何 mutate 目标」——矩阵为空、每条 mutate 都缺失、
// 或 include 块解析失败，这些一律 fail-loud。判空条件因此必须与 fullFileTargets 联动，不能只看
// fileRanges（#138 review）：「mutate 不带行段 = 全文件变异」已被本文件确立为合法写法（见上方
// fullFileTargets），若这里仍写 `fileRanges.size === 0`，则「整份矩阵都是全文件条目」这种完全合法
// 的形态必然 fileRanges 为空 → 被误报成「未解析到任何 mutate 行段」并 exit 1，与上方那条 ⚠️
// 提示自相矛盾（真实矩阵 18 条里已有 15 条是全文件条目，一旦行段条目被删/改就会整轮误失败）。
// 反向仍然成立、没有削弱：矩阵为空或所有条目 mutate 缺失/非法时 fullFileTargets 同样为空 →
// 条件成立 → 照旧 exit 1 / throw；而 malformedRanges 的结算在其之前，非法行段路径不受影响。
// 关键：早退之后的校验一条都没少（只拦「零目标」，其余照旧）——逐文件的行数/连续性/尾部校验
// （fileRanges 循环）、productionFiles 是否都被列为 mutate 目标、条目 name/src/mutate 字段与
// src-mutate 一致性、EXPECTED_SEGMENTS 段名（缺失/多余/重复）、stryker.config.js 与矩阵双向比对。
if (fileRanges.size === 0 && fullFileTargets.size === 0) {
  console.error('❌ 未在 mutation.yml 中解析到任何 mutate 行段（格式应为 "file.js:start-end"，或合法的全文件写法 "file.js"）')
  failed = true // 两条路径都记录失败；如何收场交给 exitIfDirectRun 决定
  exitIfDirectRun(1) // 两条路径都不返回：直接运行立即退出非零，require 路径抛错（fail-loud）
}

for (const file of productionFiles) {
  if (!mutateTargets.has(file)) {
    console.error(`❌ ${file}: 未列入 mutation.yml 的 mutate 目标`)
    failed = true
  }
}

// 校验 0.7：运行链候选集 ↔ mutate 清单**双向**核对（C10-009）。
// 上面那道 productionFiles 校验是单向的（「手写清单里的都列了吗」）：运行链上被顶层 require 的模块
// 只要没被写进清单就完全在判据之外 ⇒ 永久绿灯、零变异覆盖。这里补上派生集：运行链模块必须二选一
// （mutate 目标 / 带理由的显式豁免），mutate 目标必须二选一（在运行链上 / 带理由的非运行时标注），
// 两张表都做过期校验。判据只增不减——上面的 productionFiles、行段、config 对账一条没动。
const runtimeChainInfo = deriveRuntimeChain()
const chainAudit = auditRuntimeChain({
  chain: runtimeChainInfo.chain,
  mutateTargets,
  exempt: MUTATION_EXEMPT,
  nonRuntime: NON_RUNTIME_MUTATE_TARGETS
})
for (const message of chainAudit.errors) {
  console.error(`❌ ${message}`)
  failed = true
}
if (runtimeChainInfo.unresolved.length) {
  console.log(`ℹ️ 运行链派生：${runtimeChainInfo.chain.length} 个仓库内模块；${runtimeChainInfo.unresolved.length} 处非字面量 require（静态闭包看不到，逐条列出以便复核）：`)
  for (const site of runtimeChainInfo.unresolved) console.log(`   · ${site}`)
}
if (MUTATION_EXEMPT.size) {
  console.log(`ℹ️ 运行链显式豁免（零变异覆盖、需逐条评审）：${[...MUTATION_EXEMPT.keys()].join(', ')}`)
}

// 校验 0.65（B4 / D-001·D-005）：控制台拆分代码的零变异覆盖登记。
// 这一条与上面的运行链核对**互补**：上面管「运行链上的模块有没有覆盖/豁免」，这里管
// 「不进运行链、也不在矩阵里的控制台拆分文件有没有被显式登记」——两处都不管就是静默零覆盖。
// 候选集不可读时 fail-closed（抛错即判红）：扫不到 ≠ 全绿。
let zeroCoverageAudit = null
try {
  zeroCoverageAudit = auditZeroCoverage({
    files: listZeroCoverageCandidates(),
    mutateTargets,
    registry: NON_RUNTIME_ZERO_COVERAGE,
    exists: (file) => fs.existsSync(path.resolve(root, file)) // nosemgrep（仓库内相对路径，来自本文件登记表）
  })
} catch (err) {
  console.error(`❌ 控制台拆分代码的零变异覆盖登记无法校验：${err.message}`)
  failed = true
}
if (zeroCoverageAudit) {
  for (const message of zeroCoverageAudit.errors) {
    console.error(`❌ ${message}`)
    failed = true
  }
  if (!zeroCoverageAudit.errors.length) {
    console.log(`ℹ️ 控制台拆分代码零变异覆盖登记：候选 ${zeroCoverageAudit.stats.candidates} 个文件，登记 ${zeroCoverageAudit.stats.registered} 条（新增 handlers 必须补登记）`)
  }
}

// 校验 0：matrix include 每项必须有 name、src 与其 mutate 目标同文件（解析见文件顶部）。
// 背景：src 只被 actions/cache 的 hashFiles 指纹使用（mutation.yml），写错或整行删掉都不会让 CI 报错，
// 只会让该段的缓存指纹失真（缓存串段 / 永不过期）；缺 name 的条目则会让缓存 key 变成 stryker-undefined-*。
if (matrixEntries.length === 0) {
  console.error('❌ 未在 mutation.yml 的 matrix include 中解析到任何条目')
  failed = true
}
for (const entry of matrixEntries) {
  const label = entry.name || '(无 name)'
  if (!entry.name) {
    console.error('❌ matrix 条目缺 name 字段（缓存 key 会退化为 stryker-undefined-*）')
    failed = true
  }
  if (!entry.mutate) {
    console.error(`❌ matrix「${label}」缺 mutate 字段`)
    failed = true
  } else if (!entry.src) {
    console.error(`❌ matrix「${label}」缺 src 字段（缓存指纹会退化为空 → 缓存串段）`)
    failed = true
  } else if (entry.src !== entry.mutate.split(':')[0]) {
    console.error(`❌ matrix「${label}」src(${entry.src}) 与 mutate 目标(${entry.mutate}) 不一致`)
    failed = true
  }
}

// 依赖模块加载的友好报错：mutation-report.js / stryker.config.js 未来若在顶层抛错或引入副作用，
// checker 不应裸栈崩溃，而要指明是哪个模块加载失败，再以失败收场（直接运行 exit 1 / 被 require
// throw，两者都不返回）。因此这里不再有 null 降级：模块加载失败必须响亮，不能被翻译成「期望集合为空」。
function requireOrDie (modulePath, displayName) {
  try {
    return require(modulePath)
  } catch (err) {
    console.error(`❌ 无法加载 ${displayName}（${modulePath}）：${err.message}`)
    exitIfDirectRun(1)
  }
}

// 校验 0.5：矩阵 name 必须与 mutation-report 的 EXPECTED_SEGMENTS 一致（含重复检测）。
// 背景：name 写错/漏改要等 report 阶段 validateSegments() 才 throw —— 那时整轮矩阵（小时级）已经白跑。
const mutationReport = requireOrDie('../scripts/mutation-report.js', 'mutation-report.js')
const expectedSegments = mutationReport.EXPECTED_SEGMENTS || []
const matrixNames = matrixEntries.map(entry => entry.name).filter(Boolean)
const dupNames = [...new Set(matrixNames.filter((name, i) => matrixNames.indexOf(name) !== i))]
const nameMissing = expectedSegments.filter(name => !matrixNames.includes(name))
const nameExtra = matrixNames.filter(name => !expectedSegments.includes(name))
if (dupNames.length) {
  console.error(`❌ matrix name 重复：${dupNames.join(', ')}（缓存 key 会互相覆盖）`)
  failed = true
}
if (nameMissing.length) {
  console.error(`❌ mutation-report 期望的分段未出现在矩阵：${nameMissing.join(', ')}`)
  failed = true
}
if (nameExtra.length) {
  console.error(`❌ 矩阵含 mutation-report 不认识的段名：${nameExtra.join(', ')}`)
  failed = true
}

// 校验 0.55：三份 matrix include 解析器对**同一份 yml** 必须得出相同的段名集合（C10-025）。
// 与上面 0/0.5 的区别：0 只校验本文件自己的解析结果，0.5 只比 name 与 EXPECTED_SEGMENTS；
// 这里把 mutation-report 的两份解析器也拉进来对账，专治「同一条目被某个解析器静默丢掉」。
const parserAudit = auditMatrixParsers(yml, matrixEntries, {
  parseMatrixRunnerConfigs: mutationReport.parseMatrixRunnerConfigs,
  parseMatrixTimeouts: mutationReport.parseMatrixTimeouts
})
for (const message of parserAudit.errors) {
  console.error(`❌ ${message}`)
  failed = true
}
if (parserAudit.errors.length === 0) {
  console.log(`ℹ️ matrix 解析器一致性：段名 ${parserAudit.stats.entries}，config ${parserAudit.stats.configs}，` +
    `timeout ${parserAudit.stats.timeouts}（本文件 / parseMatrixRunnerConfigs / parseMatrixTimeouts 一致）`)
}

// 校验 0.6：stryker.config.js 的 mutate 必须与矩阵文件集完全一致。
// 背景：本地 `npm run test:mutation` 走 config 的清单，与 CI 矩阵漂移会「本地少跑/多跑」而无人知
// （实际漏过 scripts/check-deps.js）。
// stryker 的 mutate 原生支持 glob 写法（如 'xbk_*.js'）：含通配符的条目无法字符串精确比对，
// 硬比会把「被 glob 覆盖的矩阵目标」误报成「缺矩阵目标」。处理：glob 条目输出提示并跳过精确
// 比对，改用 glob 谓词判定矩阵目标是否可能被覆盖；非 glob 条目仍严格比对，通过/失败
// 语义与历史一致（当前 config 无 glob 时行为完全不变）。
const configMutateRaw = requireOrDie('../stryker.config.js', 'stryker.config.js').mutate || []
const globChars = /[*?[\]{}]/
const configGlob = configMutateRaw.filter(item => globChars.test(item))
const configMutate = new Set(configMutateRaw.filter(item => !globChars.test(item)))

// glob → 谓词（仅为「矩阵目标是否可能被 glob 覆盖」的判定服务）：匹配语义交给 Node 内置
// `path.matchesGlob`（minimatch 口径，Node 22.5+；本仓 engines >=22.22.2），不再手写 62 行状态机。
// 返回 `{ test }` 只为保持调用点与测试的 `.test(path)` 形状。
// 旧状态机在**实际调用面**上逐条等价：`*`/`?` 不跨 `/`、`{a,b}` 交替、`[...]` 字符类与 `[!...]`
// 取反、`**/` 与末尾 `**` 的递归、6 个 malformed 模式（`[[`/`[z-a]`/`[a-`/`{a,`/`a**b`/`*.`）不抛
// ——均由 test_check_mutation_ranges.js 锁定。实测差异仅 3 类，见下（都不可达或更贴近 stryker 口径）：
//   1. 点开头的路径段：内置 glob 默认不匹配隐藏文件 ⇒ `**/*.js` 不再命中 `.github/analyze-artifacts.js`
//      （旧实现命中）。这是**收紧且与 stryker 一致**：stryker 解析 mutate glob 时同样传 dot:false
//      （core 的 project-reader.resolveFileDescriptions → FileMatcher(…, allowHiddenFiles=false)），
//      故 `**/*.js` 本来就不会改到它；旧行为反而会把「实际没跑」判成「已覆盖」。当前
//      stryker.config.js 无 glob 条目，暂不可达。
//   2. 歧义字符类（`[a--b]`）：旧实现整体降级为字面文本，内置按 minimatch 解析该类的语义。
//      本仓 config 无此类 pattern；测试只锁「不抛异常」，不锁 upstream 的解析细节。
//   3. `*` 对以 `/` 结尾的**输入**：旧实现判 false、内置判 true；`listRepoJsFiles` 只产出文件路径
//      （绝无尾随 `/`），故该差异在本调用面不可达。
function globMatcher (pattern) {
  return { test: (file) => path.matchesGlob(file, pattern) }
}

// 递归列举仓库根下的 .js/.mjs/.cjs 生产文件（供 glob 展开匹配），忽略 test_*.js、node_modules、.git。
// 返回相对仓库根的路径（'/' 分隔）。用于缺陷B：把 stryker 的 glob 条目展开成「实际会跑的仓库文件」，
// 再与矩阵 mutateTargets 双向比对，检出「矩阵没覆盖但本地会跑」的多余文件。
function listRepoJsFiles () {
  const out = []
  const stack = ['']
  while (stack.length) {
    const rel = stack.pop()
    const full = rel === '' ? root : path.join(root, rel)
    let entries
    try { entries = fs.readdirSync(full, { withFileTypes: true }) } catch (e) { continue }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue
      const child = rel === '' ? ent.name : rel + '/' + ent.name
      if (ent.isDirectory()) stack.push(child)
      else if (/(?:\.js|\.mjs|\.cjs)$/.test(ent.name) && !/^test_.*\.js$/.test(ent.name)) out.push(child)
    }
  }
  return out
}

// 暴露给测试：glob 谓词与目录文件枚举（test_check_mutation_ranges.js 直接驱动断言），
// 以及运行链派生 / 双向核对（C10-009 的靶向反例依赖它们：直接喂合成输入，不需要改仓库文件）。
// 注：本文件被 require 时不会用 process.exit 结束测试进程——全部失败收场（两处提前退出：未解析到
// 任何行段、依赖模块加载失败；以及文件末尾的最终判定）都收敛到 exitIfDirectRun / require.main：
// 直接运行 process.exit(code)，被 require 则 throw。故健康仓库下 require 不抛，可安全复用
// globMatcher / listRepoJsFiles；仓库真有问题时抛错让测试失败，正是期望行为。
module.exports = {
  globMatcher,
  matrixEntries,
  listRepoJsFiles,
  deriveRuntimeChain,
  auditRuntimeChain,
  auditMatrixParsers,
  listZeroCoverageCandidates,
  auditZeroCoverage,
  MUTATION_EXEMPT,
  NON_RUNTIME_MUTATE_TARGETS,
  NON_RUNTIME_ZERO_COVERAGE,
  ZERO_COVERAGE_DIRS,
  ZERO_COVERAGE_FILES
}

if (configGlob.length) {
  console.log(`ℹ️ stryker.config.js 的 mutate 含 glob 写法（${configGlob.join(', ')}），相对仓库根展开匹配实际文件后再与矩阵双向比对`)
}
// 缺陷B修复：每个 glob 相对仓库根展开成「实际存在的仓库匹配文件」，与字面条目合并成
// 本地 mutate 全集，再与矩阵 mutateTargets 双向比对——既报 configMissing（矩阵有、glob/字面
// 都没覆盖），也报 configExtra（本地会跑但矩阵没覆盖）。修复前只看字面条目，glob 覆盖到的
// 「额外存在文件」检测不到（#131 缺陷B）。config 无 glob 时 allConfiguredMutate 恒等于
// configMutate，行为与历史完全一致。
const repoJsFiles = listRepoJsFiles()
const allConfiguredMutate = new Set([
  ...configMutate,
  ...configGlob.flatMap(pattern => {
    const matcher = globMatcher(pattern)
    return repoJsFiles.filter(file => matcher.test(file))
  })
])
const configMissing = [...mutateTargets].filter(file => !allConfiguredMutate.has(file))
const configExtra = [...allConfiguredMutate].filter(file => !mutateTargets.has(file))
if (configMissing.length) {
  console.error(`❌ stryker.config.js 的 mutate 缺矩阵目标：${configMissing.join(', ')}（本地跑不全）`)
  failed = true
}
if (configExtra.length) {
  console.error(`❌ stryker.config.js 的 mutate 含矩阵未覆盖的文件：${configExtra.join(', ')}（本地比 CI 多跑）`)
  failed = true
}

for (const [file, ranges] of fileRanges) {
  let fileFailed = false
  // 路径加固：解析后必须仍在仓库根目录内，拒绝 yml 里的越界路径
  const filePath = path.resolve(root, file)
  if (!filePath.startsWith(root + path.sep)) {
    console.error(`❌ ${file}: 路径越出仓库根目录，拒绝处理`)
    failed = true
    continue
  }
  if (!fs.existsSync(filePath)) { // nosemgrep（filePath 已做 resolve + 仓库根前缀校验，运行时防护到位）
    console.error(`❌ ${file}: mutation.yml 引用的文件不存在`)
    failed = true
    continue
  }
  // 读取失败（如 yml 指向目录、权限问题）必须转为校验失败，不能让脚本崩溃
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8') // nosemgrep（filePath 已做 resolve + 仓库根前缀校验，运行时防护到位）
  } catch (err) {
    console.error(`❌ ${file}: 读取失败 —— ${err.message}`)
    failed = true
    continue
  }
  const actualLines = raw.endsWith('\n') ? raw.split('\n').length - 1 : raw.split('\n').length
  const sorted = ranges.slice().sort((a, b) => a.start - b.start)

  // 校验 0：行段自身必须有序（start <= end）。此前只校验首段起点、相邻连续与末段终点，于是
  // 「1-2000, 2001-1470」（文件实际 1470 行）能被拼成「连续」（2001 === 2000+1）、且末段终点恰好
  // 等于实际行数，门禁打印「✅ ... 2 段全覆盖 [1-2000, 2001-1470]」并 exit 0（F-03 实测）。
  for (const range of sorted) {
    if (range.start > range.end) {
      console.error(`❌ ${file}: 行段 ${range.start}-${range.end} 起止颠倒（start > end），不是合法行段`)
      fileFailed = true
    }
  }

  // 校验 3 的前置：非末段同样不得越过 EOF。只查末段终点时，「1-150, 151-200」（文件 100 行）里
  // 越界的非末段只会被末段那条模糊带过（F-03）；按行段显式兜一层，报错点名越界的到底是哪一段。
  for (const range of sorted.slice(0, -1)) {
    if (range.end > actualLines) {
      console.error(`❌ ${file}: 非末段行段止于 ${range.end}，超过文件实际行数 ${actualLines}`)
      fileFailed = true
    }
  }

  // 校验 1：首段必须从第 1 行开始（防头部静默漏测）
  if (sorted[0].start !== 1) {
    console.error(`❌ ${file}: 首段从第 ${sorted[0].start} 行开始 —— 第 1-${sorted[0].start - 1} 行未被变异测试覆盖`)
    fileFailed = true
  }

  // 校验 2：连续无缝隙、不重叠
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start !== sorted[i - 1].end + 1) {
      console.error(`❌ ${file}: 行段不连续 —— ${sorted[i - 1].start}-${sorted[i - 1].end} 与 ${sorted[i].start}-${sorted[i].end} 之间有缝隙或重叠`)
      fileFailed = true
    }
  }

  // 校验 3：最后一段必须覆盖到实际行数（文件增长检测）
  const coveredEnd = sorted[sorted.length - 1].end
  if (coveredEnd < actualLines) {
    console.error(`❌ ${file}: 行段止于 ${coveredEnd}，但文件实际 ${actualLines} 行 —— 尾部 ${actualLines - coveredEnd} 行未被变异测试覆盖（v3.270 教训）`)
    fileFailed = true
  } else if (coveredEnd > actualLines) {
    console.error(`❌ ${file}: 行段止于 ${coveredEnd}，超过文件实际行数 ${actualLines}`)
    fileFailed = true
  }

  if (fileFailed) failed = true
  if (!fileFailed) {
    const segs = sorted.map(r => `${r.start}-${r.end}`).join(', ')
    console.log(`✅ ${file}: ${actualLines} 行，${sorted.length} 段全覆盖 [${segs}]`)
  }
}

// 主入口执行：作为脚本直接运行（node scripts/check-mutation-ranges.js）时按结果 process.exit；
// 被 require（test_check_mutation_ranges.js 复用 globMatcher / listRepoJsFiles）时改为 throw，
// 让 require 者也拿到失败（不再静默返回「无结论」）。
if (require.main === module) process.exit(failed ? 1 : 0)
if (failed) exitIfDirectRun(1) // 直接运行：上一行已 exit，此处不可达；被 require：throw
