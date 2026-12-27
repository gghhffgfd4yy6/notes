'use strict'

// CI 跳过清单一致性 + run_unit_tests.js 的 SKIP_SUITES / GITHUB_STEP_SUMMARY 行为回归。
// 背景：test.yml 的 SKIP_SUITES 与「显式步骤」是两份必须手工同步的清单——
//   漏写 = 重复跑（浪费），多写 = 漏跑（门禁盲区），拼错 = 静默失效（等于没跳过）。
//   本套件把「清单 ↔ 显式步骤」的双向对账与入口行为固定在门禁里，防止再次回归。
// 另含测试入口参数契约（EXEC-D T10）：test_app.js 的 `--only=<子串>` 必须真的过滤——
//   过滤静默失效时，用户照并行调度器（test_app_p.js）的定位提示串行重跑，反而触发全量用例。
const assert = require('node:assert')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { SUITES } = require('./test_suites')
const { resolveTool } = require('./scripts/check-ci-static')
// S2：workflow 断言改成「解析 YAML 后比字段」——不再把 `\npermissions:\n  contents: read\n` 这类
// 排版片段当判据。loadYaml 走 js-yaml（devDeps；本套件在 quality job 的 npm ci 之后运行）。
const { loadYaml } = require('./test_support/source_model')

// 仓库根固定路径：本套件以仓库根为 cwd 运行（CI 的 npm run test:unit、copyProject 沙箱、stryker 沙箱
// 都在仓库/沙箱根启动），故统一用字面量相对路径——不动态拼路径，静态分析也就没有误报空间。
assert.ok(fs.existsSync('package.json'), '请在仓库根目录运行本套件（CI 与沙箱均由仓库根启动）')
const testYml = fs.readFileSync('.github/workflows/test.yml', 'utf8')
const mutationYml = fs.readFileSync('.github/workflows/mutation.yml', 'utf8')
const pkg = require('./package.json')

// ── 缓存身份门禁：定义与正向调用**前移**到本文件顶部（审查 finding R3-F1 的修法）────────────
// 为什么必须前移：下方 `try {` … `} finally {`（只有 finally、**没有 catch**）块里的失败是**致命**的——
//   本机（Android/Termux）的 process.execPath 指向 linker64，凡 execFileSync(process.execPath, …) 形式的
//   子进程调用必失败 ⇒ 该块的第一条断言（「SKIP_SUITES 含未知套件须点名」）在本机必然先炸、进程当场退出，
//   其后的断言在本机**零覆盖**。而下面这两条门禁是**纯字符串**断言：只读已读入内存的 mutationYml，
//   既不 spawn 子进程、也不依赖任何本机环境 ⇒ 前移到那条环境失败之前，缓存身份一旦被改坏，红的是
//   **它自己**的断言文案，而不会被一个本机环境失败顶掉、无声无息地滑过去。
// CI 行为不变：这两条断言原本就在同一条同步执行流上**无条件执行**，只是提前了几百行。
// 边界（不得误读）：本机仍会在那条环境失败处退出，其后的断言（含下方 7 个靶向反例）在本机依旧零覆盖——
//   本前移**没有**、也**不声称**扩大任何断言的覆盖范围。
const indentOf = line => line.length - line.trimStart().length
const yamlOnly = text => text.split('\n').filter(l => !l.trim().startsWith('#'))

// (1)「恢复增量缓存」：key 与 restore-keys 必须是**回退后 + 带档位 + 带依赖**的形态——不含测试指纹段，
//     而是 `stryker-<段>-cfg-<matrix.config 档位>-<配置指纹>-deps-<依赖指纹>-rng-<mutate 范围>`，matrix.src 源指纹只进主 key。
//     抽成函数是为了让紧随其后的反例在**同一套提取 + 断言代码**上跑真实 workflow 的变异副本：把 key
//     改回含测试指纹的形态 ⇒ 必须立刻红。
const assertCacheStep = (ymlText) => {
  const cacheAt = ymlText.indexOf('- name: 恢复增量缓存')
  assert.ok(cacheAt >= 0, 'mutation.yml 必须存在「恢复增量缓存」步骤（缓存策略无从核对即视为回归）')
  const cacheEnd = ymlText.indexOf('- name: 清理缓存回填的旧报告', cacheAt)
  assert.ok(cacheEnd > cacheAt, '「恢复增量缓存」之后应紧跟「清理缓存回填的旧报告」步骤')
  const cacheLines = yamlOnly(ymlText.slice(cacheAt, cacheEnd))
  const keyLine = cacheLines.find(l => /^\s*key:\s/.test(l))
  assert.ok(keyLine, '「恢复增量缓存」必须声明 key')
  // key 必须逐字等于**档位名 + 配置指纹 + 依赖指纹 + 源指纹**形态：
  //   stryker-<段>-cfg-<matrix.config 档位>-<两份 stryker 配置 + 覆盖归因三模块指纹>-deps-<package-lock.json 指纹>-rng-<mutate 范围>-src-<hashFiles(matrix.src)>。
  // 范围段（rng）是 v3.350 加的：拆段只改范围不改源码时，旧范围的 inc 不能被新范围复用（否则报告总数虚高）。
  // matrix.src 是实际源文件路径；mutate 的范围字面量如 "xbk_function_v3.js:1-442" 不能作 hashFiles 参数，
  // 会得到空指纹、使 range 段缓存永不过期。run_mutation.js 仅为本地运行器，不属于 CI 执行链。
  // 配置指纹（stryker.config.js + stryker.tap.config.js + scripts/tap-shim.js + scripts/tap-shim-cov.js + scripts/tap-child-coverage-bridge.js）与**档位名 `matrix.config`** 都必须同时出现在
  // key 与兜底前缀里：主 key 未命中时 core 会对恢复进来的 inc **零校验**，兜底前缀若不含配置指纹就会把
  // 另一档 runner 的旧 inc 当本轮结果复用（qodo High / sourcery 评审发现，实测 http 段 6/133 复用、
  // NC 13→7）；而**两份配置的 hashFiles 对 19 段是同一个常量**（档位只体现在各段的 `config:` 字段上），
  // 故只放配置指纹还不够——某段只改 `config:` 而不动配置文件时 key 与兜底前缀会逐字节不变、跨档继承
  // 从主 key 与兜底两条路径一起复活（审查 A1·D2）。档位名进 key/兜底后，`config:` 一变即换缓存身份。
  // **依赖指纹（package-lock.json）必须同时进主 key 与兜底前缀**（本轮新不变式：兜底前缀 = 缓存身份里
  // 除源指纹以外的全部段 ⇒ 兜底只允许跨**源文件**变化）：缺陷实测（run 35775812104 / issue #167）——
  // dependabot 把 fast-check 4.10.0→4.10.1 后 package-lock.json 变了、主 key 因含依赖指纹而未命中，但
  // 旧形态把依赖只放在主 key 里、兜底前缀不含 deps ⇒ 兜底把旧 inc 原样复原，而 stryker 的
  // incremental-differ 只按**文件内容** diff、不认识依赖版本 ⇒ 19/19 段 100% 复用，依赖升级从未重算。
  // GitHub 表达式开头 `${` 的常量写法：拼字面量时用不到模板字面量，也不会被 standard 的
  // no-template-curly-in-string 判红。名字取 EXPR_OPEN——它是一段语法，不是开关/句柄（C4-031）。
  const EXPR_OPEN = '${'
  assert.strictEqual(keyLine.trim(),
    'key: stryker-' + EXPR_OPEN + '{ matrix.name }}-cfg-' + EXPR_OPEN + '{ matrix.config }}-' + EXPR_OPEN + "{ hashFiles('stryker.config.js', 'stryker.tap.config.js', 'scripts/tap-shim.js', 'scripts/tap-shim-cov.js', 'scripts/tap-child-coverage-bridge.js') }}-deps-" + EXPR_OPEN + '{ steps.deps-fingerprint.outputs.hash }}-rng-' + EXPR_OPEN + '{ matrix.mutate }}-src-' + EXPR_OPEN + '{ hashFiles(matrix.src) }}',
    '缓存 key 必须逐字等于 stryker-<段>-cfg-<档位 matrix.config>-<配置指纹 = 两份 stryker 配置 + 覆盖归因三模块 tap-shim.js/tap-shim-cov.js/tap-child-coverage-bridge.js>' +
    '-deps-<依赖指纹 = package-lock.json>-src-<源指纹 = matrix.src>（不含 -tests- 或本地 run_mutation.js 指纹）' +
    '：PR #156 的「测试指纹强制全量」已回退——它拦不住真根因（假 Killed 来自共享缓存的并发' +
    '串扰，基线全程是绿的）、跑不完（app/utils/message-store 真全量在 --concurrency 8 下仍需 ~7h/~6.5h/' +
    '~4.5h，必撞 step 330min，而失败段不保存缓存进度 ⇒ 永久红），且当前**无分数门禁** ⇒ 复用不构成门禁' +
    '风险（有意接受的取舍）。依赖指纹必须进 key：dependabot 升 fast-check 4.10.0→4.10.1 时' +
    'package-lock.json 变化必须换掉缓存身份，否则 19/19 段 100% 复用（实测 run 35775812104 / issue #167）')
  assert.ok(!keyLine.includes('-tests-') && !keyLine.includes('test_*.js'),
    '缓存 key 不得再含测试指纹（`-tests-` / `test_*.js`）：一旦改回含指纹形态，本条断言立即红')
  const restoreIdx = cacheLines.findIndex(l => /^\s*restore-keys:/.test(l))
  assert.ok(restoreIdx >= 0, '「恢复增量缓存」必须声明 restore-keys')
  const restoreIndent = indentOf(cacheLines[restoreIdx])
  const restoreKeys = []
  for (let i = restoreIdx + 1; i < cacheLines.length; i++) {
    if (cacheLines[i].trim() === '' || indentOf(cacheLines[i]) <= restoreIndent) break
    restoreKeys.push(cacheLines[i].trim().replace(/^-\s*/, ''))
  }
  assert.deepStrictEqual(restoreKeys, ['stryker-' + '${' + '{ matrix.name }}-cfg-' + '${' + '{ matrix.config }}-' + '${' + "{ hashFiles('stryker.config.js', 'stryker.tap.config.js', 'scripts/tap-shim.js', 'scripts/tap-shim-cov.js', 'scripts/tap-child-coverage-bridge.js') }}-deps-" + '${' + '{ steps.deps-fingerprint.outputs.hash }}' + '-rng-' + '${' + '{ matrix.mutate }}-'],
    'restore-keys 必须是**带档位名 + 配置指纹 + 依赖指纹**（含 scripts/tap-shim.js / scripts/tap-shim-cov.js / scripts/tap-child-coverage-bridge.js 与 package-lock.json）的兜底前缀 `stryker-' + '${' + '{ matrix.name }}-cfg-<matrix.config 档位>-<配置指纹>-deps-<package-lock.json 指纹>-`：' +
    '同档配置内可跨 src 变更兜底复用；跨档（runner / tap.testFiles / coverageAnalysis 变化，或只改某段的 ' +
    'config:）不再互相继承——档位名与配置指纹都在前缀里，任一变化前缀即变；不含测试指纹（PR #156 那版已回退）。' +
    '**依赖指纹必须在兜底前缀里**（本轮新不变式：兜底前缀 = 缓存身份里除源指纹以外的**全部**段 ⇒ 兜底只允许' +
    '跨源文件变化）：旧形态把 package-lock.json 只放在主 key 里，dependabot 升 fast-check 4.10.0→4.10.1 后' +
    '主 key 未命中、兜底却把旧 inc 原样复原，而 incremental-differ 只按文件内容 diff、**不认识依赖版本** ⇒ ' +
    '19/19 段 100% 复用、依赖升级从未重算（实测 run 35775812104 / issue #167）')
}
assertCacheStep(mutationYml)

// (1b) **档位名 + 依赖指纹必须参与缓存身份**（档位审查 A1·D2；依赖 issue #167）：key 与兜底前缀里都要有
//      `${{ matrix.config }}` 与 `-deps-${{ hashFiles('package-lock.json') }}-`，且兜底前缀不得含 `-src-`。
//      为什么单靠「配置指纹」不够：两份配置文件的 hashFiles 对 19 段是**同一个常量**（实测 19 条 key 里
//      cfg 取值只有 1 个），档位只由各段自己的 `config:` 字段体现。于是「某段只改 `config:`、不动任何配置
//      文件」时 key 与兜底前缀**逐字节不变** ⇒ 该段仍会命中/恢复**旧档**的 inc（core 对 inc 零校验），
//      「跨档不再互相继承」被绕过。把档位名放进 key 与兜底后，`config:` 一变即换缓存身份。
//      为什么依赖必须同时在兜底里（本轮新不变式：兜底前缀 = 缓存身份里除源指纹以外的全部段 ⇒ 兜底**只**
//      允许跨源文件变化）：dependabot 升 fast-check 4.10.0→4.10.1 后 package-lock.json 变化、主 key miss，
//      但旧形态兜底前缀不含 deps ⇒ 旧 inc 被原样复原，而 incremental-differ 只按文件内容 diff、不认识依赖
//      版本 ⇒ 19/19 段 100% 复用（实测 run 35775812104 / issue #167）。兜底前缀带 `-src-` 则另一极端：
//      永不兜底或跨源继承。
//      抽成独立函数（而不是塞进 assertCacheStep）：assertCacheStep 的首条断言是 key 的逐字 strictEqual，
//      任何 key 变异都会先在那里红，这里的几个方向就永远走不到；独立后各条反例各由本函数自己拦截。
const assertCacheConfigIdentity = (ymlText) => {
  const cacheAt = ymlText.indexOf('- name: 恢复增量缓存')
  assert.ok(cacheAt >= 0, 'mutation.yml 必须存在「恢复增量缓存」步骤（档位缓存身份无从核对即视为回归）')
  const cacheEnd = ymlText.indexOf('- name: 清理缓存回填的旧报告', cacheAt)
  assert.ok(cacheEnd > cacheAt, '「恢复增量缓存」之后应紧跟「清理缓存回填的旧报告」步骤')
  const cacheLines = yamlOnly(ymlText.slice(cacheAt, cacheEnd))
  const keyLine = cacheLines.find(l => /^\s*key:\s/.test(l))
  const restoreIdx = cacheLines.findIndex(l => /^\s*restore-keys:/.test(l))
  assert.ok(keyLine && restoreIdx >= 0, '「恢复增量缓存」必须同时声明 key 与 restore-keys')
  assert.match(keyLine, /-cfg-\$\{\{\s*matrix\.config\s*\}\}-\$\{\{\s*hashFiles\(/,
    '缓存 key 的档位段必须是 `-cfg-$' + '{' + '{ matrix.config }}-$' + '{' + '{ hashFiles(…`：配置指纹对 19 段' +
    '是同一个常量，档位只由 matrix.config 体现；缺了它，只改某段的 config: 而**不动任何配置文件**时 key ' +
    '逐字节不变 ⇒ 该段仍命中旧档 inc，跨档继承从主 key 路径复活（A1·D2）')
  assert.match(keyLine, /hashFiles\('stryker\.config\.js', 'stryker\.tap\.config\.js', 'scripts\/tap-shim\.js', 'scripts\/tap-shim-cov\.js', 'scripts\/tap-child-coverage-bridge\.js'\)/,
    '缓存 key 的配置指纹必须含覆盖归因的全部模块（scripts/tap-shim.js + scripts/tap-shim-cov.js + ' +
    'scripts/tap-child-coverage-bridge.js，且顺序逐字固定）：TAP 档的**覆盖归因结果**由这三者共同决定' +
    '（stryker.tap.config.js 的 `tap.nodeArgs` 预加载 shim；shim 拆出的 tap-shim-cov.js 负责读子进程覆盖并累加；' +
    'tap-child-coverage-bridge.js 负责子进程退出写覆盖），只改其中任一文件而不动配置文件时旧 inc（按旧归因' +
    '算出的 killed/survived）会被当成新结果复用 ⇒ 三者必须与两份 stryker 配置在同一段 hashFiles 里')
  assert.match(keyLine, /-deps-\$\{\{\s*steps\.deps-fingerprint\.outputs\.hash\s*\}\}-/,
    '缓存 key 必须含 `-deps-$' + '{' + '{ steps.deps-fingerprint.outputs.hash }}-` 依赖指纹段：dependabot 升 ' +
    'fast-check 4.10.0→4.10.1 后依 package-lock.json 变化必须换掉缓存身份，否则主 key 未命中也会被兜底复原' +
    '（实测 run 35775812104 / issue #167：19/19 段 100% 复用、依赖升级从未重算）')
  const restoreIndent = indentOf(cacheLines[restoreIdx])
  const restoreKeys = []
  for (let i = restoreIdx + 1; i < cacheLines.length; i++) {
    if (cacheLines[i].trim() === '' || indentOf(cacheLines[i]) <= restoreIndent) break
    restoreKeys.push(cacheLines[i].trim().replace(/^-\s*/, ''))
  }
  assert.strictEqual(restoreKeys.length, 1,
    '「恢复增量缓存」的 restore-keys 应恰有一条兜底前缀（多/少都视为缓存策略漂移）')
  assert.match(restoreKeys[0], /-cfg-\$\{\{\s*matrix\.config\s*\}\}-\$\{\{\s*hashFiles\(/,
    '兜底前缀的档位段必须是 `-cfg-$' + '{' + '{ matrix.config }}-$' + '{' + '{ hashFiles(…`：主 key 未命中时' +
    '由兜底恢复 inc，只把档位名加进 key 不够——缺了它，只改 config: 时兜底前缀也逐字节不变 ⇒ 跨档继承从' +
    '兜底路径复活（A1·D2）')
  assert.match(restoreKeys[0], /hashFiles\('stryker\.config\.js', 'stryker\.tap\.config\.js', 'scripts\/tap-shim\.js', 'scripts\/tap-shim-cov\.js', 'scripts\/tap-child-coverage-bridge\.js'\)/,
    '兜底前缀的配置指纹必须含覆盖归因的全部模块（scripts/tap-shim.js + scripts/tap-shim-cov.js + ' +
    'scripts/tap-child-coverage-bridge.js，且顺序逐字固定）：主 key 未命中时由兜底恢复 inc，只把 shim 加进 key' +
    '不够——缺任一模块，覆盖归因变更后兜底仍会把按旧归因算出的 inc 恢复进来复用')
  assert.match(restoreKeys[0], /-deps-\$\{\{\s*steps\.deps-fingerprint\.outputs\.hash\s*\}\}-/,
    '兜底前缀必须含与 key **同一个** `-deps-$' + '{' + '{ steps.deps-fingerprint.outputs.hash }}-` 依赖指纹段' +
    '（本轮新不变式：兜底前缀 = 缓存身份里除源指纹以外的全部段 ⇒ 兜底只允许跨源文件变化）：旧形态只把 ' +
    'package-lock.json 放进主 key，dependabot 升 fast-check 4.10.0→4.10.1 后主 key miss、兜底把旧 inc 复原，' +
    '而 incremental-differ 只按文件内容 diff、不认识依赖版本 ⇒ 19/19 段 100% 复用（实测 run 35775812104 / issue #167）')
  assert.ok(!restoreKeys[0].includes('-src-'),
    '兜底前缀不得含 `-src-` 源指纹段：兜底存在的意义是**只**跨源文件变化复用（incremental-differ 按文件内容 diff），' +
    '带上 src 段就等于永不兜底（主 key miss 时无可恢复）或按旧形态跨源继承；配置（matrix.config 档位 / ' +
    'stryker.config.js / stryker.tap.config.js / scripts/tap-shim.js / scripts/tap-shim-cov.js / ' +
    'scripts/tap-child-coverage-bridge.js）与依赖（package-lock.json）的任何变化 ' +
    '都必须同时换掉主 key 与兜底身份，即缓存身份里**除源指纹以外的全部段**都必须出现在兜底前缀里。' +
    '`run_mutation.js` 是**本地**运行器：CI 的变异任务走 stryker（`scripts/mutation-child.js` → ' +
    '`run_unit_tests.js`），**不经 run_mutation.js**（见 run_unit_tests.js 顶部说明），故它不进入 CI 缓存身份；' +
    'matrix.src 是唯一源指纹、只进主 key 不进兜底；测试侧文件（test_suites.js / run_unit_tests.js / scripts/mutation-child.js / ' +
    'test_*.js）则**有意不入任何身份段**（PR #158 的取舍）⇒ 只改它们时缓存身份逐字节不变、command 档 9 段' +
    '仍会复用旧结果（当前为 `thresholds.break = null`，无分数门禁；复用状态另有日报可视化兜住）')
}
assertCacheConfigIdentity(mutationYml)

// 依赖指纹（缓存身份 deps 段）：根版本号不参与身份、依赖变化必须换指纹、坏 lockfile 必须失败。
{
  const { fingerprint } = require('./scripts/dependency-fingerprint.js')
  const lockText = fs.readFileSync('package-lock.json', 'utf8')
  const base = fingerprint(lockText)
  // 键序无关性（行为测试）：递归反转每一层对象的键顺序后，指纹必须逐字不变 —— 锁 canonicalize 的
  // 排序是确定性的（UTF-16 码元序），且不依赖 JSON 文本里的键序/排版。少一次规范化就会随机漂移
  // ⇒ 每次 lockfile 重排都换缓存身份、全段全量重算。
  const reverseKeysDeep = (value) => {
    if (Array.isArray(value)) return value.map(reverseKeysDeep)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).reverse().map(k => [k, reverseKeysDeep(value[k])]))
    }
    return value
  }
  {
    const original = JSON.parse(lockText)
    const shuffled = reverseKeysDeep(original)
    assert.notDeepStrictEqual(Object.keys(shuffled), Object.keys(original),
      '夹具必须真的把顶层键序反转（否则这条键序测试形同虚设）')
    const someTopKey = Object.keys(original).find(k => original[k] && typeof original[k] === 'object' && !Array.isArray(original[k]))
    assert.ok(someTopKey, 'package-lock.json 必须含嵌套对象（夹具前提）')
    assert.notDeepStrictEqual(Object.keys(shuffled[someTopKey]), Object.keys(original[someTopKey]),
      '夹具必须递归打乱嵌套对象键序（只反转顶层不能证明 canonicalize 递归排序）')
    assert.strictEqual(fingerprint(JSON.stringify(shuffled)), base,
      '递归打乱 lockfile 键序后依赖指纹必须不变（canonicalize 必须是确定性、递归、与键序无关的）')
  }
  const bumped = JSON.parse(lockText)
  bumped.version = '9.9.9'
  if (bumped.packages && bumped.packages['']) bumped.packages[''].version = '9.9.9'
  assert.strictEqual(fingerprint(JSON.stringify(bumped)), base,
    '只改根版本号（顶层 version / packages[""].version）不得换依赖指纹：否则每次发版都会让全部段全量重算')
  const depChanged = JSON.parse(lockText)
  const somePkg = Object.keys(depChanged.packages || {}).find(k => k && k !== '')
  assert.ok(somePkg, 'package-lock.json 必须含依赖条目（夹具前提）')
  depChanged.packages[somePkg].version = '0.0.1-fixture'
  assert.notStrictEqual(fingerprint(JSON.stringify(depChanged)), base,
    '依赖版本变化必须换掉依赖指纹（依赖升级必须让缓存身份失效）')
  assert.throws(() => fingerprint('{not json'), /JSON|Unexpected/,
    '非法 lockfile 必须抛错（fail-closed，不得回落空指纹）')
  // 结构退化（C11-006）：`{}` / 缺 lockfileVersion / 缺 packages / 空 packages 都必须抛错，
  // 否则这些形态会得到一个稳定但无意义的身份（把依赖变化折叠进同一个缓存 key）。
  for (const [label, body] of [
    ['空对象', '{}'],
    ['缺 lockfileVersion', JSON.stringify({ packages: { '': { name: 'x' } } })],
    ['v3 缺 packages', JSON.stringify({ lockfileVersion: 3 })],
    ['v3 空 packages', JSON.stringify({ lockfileVersion: 3, packages: {} })],
    ['v3 packages 是数组', JSON.stringify({ lockfileVersion: 3, packages: [] })],
    ['lockfileVersion 非整数', JSON.stringify({ lockfileVersion: '3', packages: { '': {} } })],
    ['v1 缺 dependencies', JSON.stringify({ lockfileVersion: 1 })]
  ]) {
    assert.throws(() => fingerprint(body), /package-lock\.json|lockfileVersion/,
      `${label} 必须被判为非法 lockfile（fail-closed）`)
  }
  assert.doesNotThrow(() => fingerprint(JSON.stringify({ lockfileVersion: 1, dependencies: {} })),
    'v1 lockfile（含 dependencies 对象）仍是合法输入')
  // 工作流接线（解析 YAML 后比字段，不读源码文本）：指纹步骤在缓存恢复之前、key 与兜底用同一输出
  const doc = loadYaml('.github/workflows/mutation.yml')
  const job = Object.values(doc.jobs).find(j => j && Array.isArray(j.steps) &&
    j.steps.some(s => typeof s.run === 'string' && s.run.includes('npx stryker run')))
  assert.ok(job, 'mutation.yml 必须能找到含 stryker run 的 job')
  const fpIdx = job.steps.findIndex(s => s && s.id === 'deps-fingerprint')
  const cacheIdx = job.steps.findIndex(s => s && s.name === '恢复增量缓存')
  assert.ok(fpIdx >= 0 && cacheIdx > fpIdx,
    '必须有 id: deps-fingerprint 的步骤且排在「恢复增量缓存」之前（否则 steps 输出为空）')
  const fpStep = job.steps[fpIdx]
  assert.ok(typeof fpStep.run === 'string' && fpStep.run.includes('scripts/dependency-fingerprint.js'),
    '依赖指纹步骤必须调用 scripts/dependency-fingerprint.js')
  const depsExpr = '-deps-$' + '{{ steps.deps-fingerprint.outputs.hash }}-'
  const cacheWith = job.steps[cacheIdx].with || {}
  assert.ok(typeof cacheWith.key === 'string' && cacheWith.key.includes(depsExpr),
    '主 key 的 deps 段必须用 steps.deps-fingerprint.outputs.hash（且不得直接 hash package-lock.json）')
  assert.ok(cacheWith.key && !cacheWith.key.includes('package-lock.json'),
    '主 key 不得再直接 hash package-lock.json（根版本号一改就失效）')
  const restore = String(cacheWith['restore-keys'] || '')
  assert.ok(restore.includes(depsExpr), '兜底前缀的 deps 段必须与主 key 同源（steps.deps-fingerprint.outputs.hash）')
  assert.ok(!restore.includes('package-lock.json'), '兜底前缀不得再直接 hash package-lock.json')
  // 行为测试（C11-002）：用真 bash 重放 mutation.yml 里该 step 的 `run` 片段（不是读源码比字符串）——
  // 旧写法 `echo "hash=$(node …)" >> $GITHUB_OUTPUT` 会吞掉脚本失败（echo 仍 0）⇒ 空 hash 写进 output。
  // 这里在临时目录放真脚本 + 夹具 lockfile，断言「成功时才写一条合法 hash / 任何失败都必须非零退出」。
  {
    const replayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-deps-fp-'))
    try {
      fs.mkdirSync(path.join(replayDir, 'scripts'))
      fs.copyFileSync(path.join(__dirname, 'scripts', 'dependency-fingerprint.js'),
        path.join(replayDir, 'scripts', 'dependency-fingerprint.js'))
      const outFile = path.join(replayDir, 'github-output.txt')
      const realScript = fs.readFileSync(path.join(replayDir, 'scripts', 'dependency-fingerprint.js'), 'utf8')
      const replay = (lockBody, scriptBody) => {
        fs.rmSync(path.join(replayDir, 'package-lock.json'), { force: true })
        fs.rmSync(outFile, { force: true })
        fs.writeFileSync(path.join(replayDir, 'scripts', 'dependency-fingerprint.js'),
          scriptBody === undefined ? realScript : scriptBody)
        if (lockBody) fs.writeFileSync(path.join(replayDir, 'package-lock.json'), lockBody)
        const r = spawnSync('/bin/bash', ['-c', fpStep.run], {
          cwd: replayDir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: outFile }
        })
        return { code: r.status, outFile, stderr: r.stderr }
      }
      // 只用 bash 校验 output 文件（不把文件内容读进 JS 当源码文本比字面量：那会被
      // check-source-text-asserts 记成新增源码文本断言）。行数也必须恰为 1——只看 grep 单行命中
      // 抓不住多行注入（这正是原 grep 校验被绕过的原因）。
      const exactOneHashLine = () => spawnSync('/bin/bash', ['-c',
        '[ "$(wc -l < "$GITHUB_OUTPUT")" -eq 1 ] && grep -Eq \'^hash=[0-9a-f]{64}$\' "$GITHUB_OUTPUT"'], {
        cwd: replayDir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: outFile }
      }).status
      const emptyOut = () => spawnSync('/bin/bash', ['-c', '[ ! -s "$GITHUB_OUTPUT" ]'], {
        cwd: replayDir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: outFile }
      }).status
      const good = replay(lockText)
      assert.strictEqual(good.code, 0, `合法 lockfile 的重放必须以 0 退出：${good.stderr}`)
      assert.strictEqual(exactOneHashLine(), 0, '成功时 GITHUB_OUTPUT 必须恰有一行 64 位 hash（多行/空白都不得通过）')
      for (const [label, body] of [['缺 lockfile', null], ['坏 JSON', '{not json'], ['退化结构 {}', '{}']]) {
        const bad = replay(body)
        assert.notStrictEqual(bad.code, 0, `${label}：重放必须以非 0 退出（否则空 hash 流进缓存身份）`)
        assert.strictEqual(emptyOut(), 0, `${label}：失败时不得往 GITHUB_OUTPUT 写任何 hash`)
      }
      // 回归（must_fix）：脚本输出被污染时，旧 `printf | grep -Eq` 逐行匹配会放行——
      // `\n<hex>`、`warning\n<hex>`、前后空格、两行注入都能让某一行命中 `^[0-9a-f]{64}$`。
      // 现在必须整串恰好 64 位十六进制：所有这些形态一律非零退出、不写 GITHUB_OUTPUT，且错误行不回显原值。
      const hex = 'a'.repeat(64)
      const polluted = [
        ['前导换行', '\n' + hex],
        ['前置警告行', 'warning\n' + hex],
        ['前后空格', ' ' + hex + ' '],
        ['多行两个输出', hex + '\nhash=' + hex],
        ['尾随文本', hex + ' trailing']
      ]
      for (const [label, emitted] of polluted) {
        const script = `process.stdout.write(${JSON.stringify(emitted)})\n`
        const bad = replay(lockText, script)
        assert.notStrictEqual(bad.code, 0,
          `${label}：污染输出必须被整串校验拒绝（旧 grep 逐行匹配会放行）`)
        assert.strictEqual(emptyOut(), 0, `${label}：失败时不得往 GITHUB_OUTPUT 写任何 hash`)
        assert.ok(!bad.stderr.includes(hex), `${label}：错误行不得回显原始 hash（脏输出原样回显会放大日志注入）`)
      }
    } finally {
      fs.rmSync(replayDir, { recursive: true, force: true })
    }
  }
  console.log('✅ 依赖指纹：根版本号不换身份、依赖变化换身份、坏/退化 lockfile fail-closed；工作流主 key 与兜底前缀同源；run 片段失败非零退出')
}

console.log('✅ 缓存身份门禁（assertCacheStep / assertCacheConfigIdentity）正向通过：纯字符串断言、不 spawn 子进程')

// ── 1. 清单自身必须干净 ─────────────────────────────────────
// 清单解析走字符串切片而非正则：`\S.*$` 这类重叠量词会被静态分析判为可回溯超线性（Sonar S8786）
const skipLine = testYml.split('\n').map(line => line.trim()).find(line => line.startsWith('SKIP_SUITES:'))
assert.ok(skipLine, 'test.yml 应声明 SKIP_SUITES')
const skips = skipLine.slice('SKIP_SUITES:'.length).split(',').map(s => s.trim()).filter(Boolean)
assert.ok(skips.length > 0, 'SKIP_SUITES 不应为空')

const byFile = new Map(SUITES.map(s => [s.file, s]))
for (const file of skips) {
  // 拼错的条目在 run_unit_tests.js 里已改为直接失败，这里再固化一次（错误更早暴露）
  assert.ok(byFile.has(file), `SKIP_SUITES 含不存在的套件 ${file}（拼错即静默失效）`)
  const suite = byFile.get(file)
  assert.ok(!suite.integration && !suite.mutationSkip,
    `SKIP_SUITES 的 ${file} 本就不进单元入口（integration/mutationSkip），该条无效`)
}

// ── 2. 与显式步骤双向对账 ───────────────────────────────────
const unitFiles = SUITES.filter(s => !s.integration && !s.mutationSkip).map(s => s.file)
// 显式步骤按「step 块」解析：带 if: 的步骤可能在本次运行中根本不执行（如「集成测试（串行完整版）」
// 仅在并行失败时跑），不能算作门禁覆盖——否则把某个套件的步骤挂上 `if: false` 也能骗过对账。
// 解析器对 YAML 排版变化保持稳健（本文件是门禁意图：红=提醒人工同步，常规排版变化不应误红）：
//   ① 步骤起点：`- name:` / `- uses:` / `- run:` / `- if:`（YAML 允许省略 name）均视为新 step 块；
//      `-` 后允许 1 个及以上空格（YAML 合法排版 `-  name:` / `-   run:`）；若只认恰好一个空格，
//      这类新 step 会被并进上一步，其后更深缩进的 `if:` 还会把「上一步」误标成 conditional → 对账误红；
//   ② run: 支持多行形式（块指示符 `|` / `>` 及其 chomp/显式缩进变体 `|-` `>-` `|+` `>-2` `|2` `|2-` `>1+` 等，
//      或 run: 后跟缩进更深的续行），命令文本合并后只提取
//      `npm run <script>` 命令名——解析不出命令名仍会红（那才是真正的门禁缺口），排版变化不再误红；
//   ③ 步骤内其它字段（uses/with/env/id 等）不参与命令提取，也不破坏步骤归属；`continue-on-error`
//      额外记进 step.continueOnError（供「阻断性」对账用，见 2 补），不影响命令提取本身；
//   ④ if: 仅在缩进比当前 step 起点更深时视为步骤级条件——job 级 if:（缩进更浅）不属任何 step，
//      避免把已覆盖的步骤误标为条件步骤而被对账忽略。
// 从命令文本中提取 `npm run <script>` 命令名（脚本名取首个 token，排除 shell 元字符，避免跨行吞并）；
// 提取不出任何命令名时该步骤对 explicitFiles 无贡献——缺失的覆盖最终仍会被下面对账断言拦下（保持红），
// 这里只负责「正常排版变化不误红」。
// 从命令文本中剔除引号段与行内注释，返回线性扫描后的命令串：
// 引号内的文本（echo "参考: npm run x" 这类诊断输出）不是命令；`#` 后的行内注释也不是。
// 用逐字符扫描而非 `"[^"]*"|'[^']*'` 交替正则——后者对含大量引号的输入存在超线性回溯面（Sonar S8786）。
function stripQuotesAndComment (line) {
  let out = ''
  let quote = ''
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      break
    } else {
      out += ch
    }
  }
  return out
}
// step 级 `continue-on-error:` 的三种合法键写法（裸键 / 单引号 / 双引号）都要认：值只在**显式 false**
// 时才算「阻断」；空值、表达式（`${{ matrix.experimental }}`）、`true` 一律按「可能不阻断」处理（宁红勿绿）。
const CONTINUE_ON_ERROR_KEY_RE = /^(?:continue-on-error|'continue-on-error'|"continue-on-error")\s*:(.*)$/
const isBlockingContinueOnError = (rawValue) => {
  const value = stripQuotesAndComment(rawValue).trim().toLowerCase()
  return value === 'false'
}
// shell 兜底把失败吞掉：`npm run x || true` / `|| :` / `|| exit 0`（前两者永远成功，后者把退出码改成 0）。
// 这类命令的退出码取决于兜底命令，不能作为「该步骤会阻断 CI」的证据（C4-016）。
// 用线性扫描的字面量集合而不是宽泛的 `||.*`：`|| exit 1` 这类兜底仍是阻断的，不该误判（宁红勿绿有边界）。
const SWALLOWED_FALLBACK_RE = /\|\|\s*(?:true|:)(?=[\s;)&|]|$)|\|\|\s*exit\s+0(?=[\s;)&|]|$)|\|\|\s*(?:\/usr)?\/bin\/true\b/
function collectNpmScripts (step, commandText) {
  // 只认真实命令：注释行（`# npm run x`）与行内注释（`npm run foo # 说明` 的 # 后部分）不是命令，
  // 引号内的文本（echo "参考: npm run x" 这类诊断输出）也不是命令——提取前剔除，避免对账被虚假满足。
  for (const raw of commandText.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const cmd = stripQuotesAndComment(line)
    const swallowed = SWALLOWED_FALLBACK_RE.test(cmd) // 该行的失败是否被兜底吞掉（见 C4-016）
    for (const m of cmd.matchAll(/\bnpm run ([A-Za-z0-9_.:@/-]+)/g)) {
      step.scripts.push(m[1])
      if (swallowed) step.swallowed.push(m[1])
    }
  }
}

// 把 test.yml 的「步骤 → npm run 脚本名」解析抽成可复用函数：主流程对账与下面 dummy 文本的
// 回归断言共用同一解析器，避免两份口径漂移。#131 qodo #2 要求对 runLines 多行块 / EOF 补结算 /
// 注释剔除补齐回归覆盖。
function parseWorkflowSteps (text) {
  const steps = []
  let curStep = null
  let runLines = null // 正在累积的 run: 多行块内容（null = 不在块内）
  let runIndent = -1 // 进入块模式时 run: 键的缩进；续行缩进必须更深，回退到 <= runIndent 即块结束
  // YAML 块标量指示符 = [|>] + 可选显式缩进数字(1-9) + 可选 chomp [-+]，两种顺序都合法：
  //   chomp 在前 `|` `>` `|-` `>-` `|+` `>-2` …；数字在前 `|2` `|2-` `>1+` …。
  //   #132 review Q1：旧正则 /^[|>][-+]?\d*$/ 只认 chomp 在前，`|2-` `>1+` 这类数字在前的
  //   变体被当普通行 → 后续命令行丢失（对账误报）。显式缩进指示符按 YAML 规范仅单数字（1-9）：
  //   两个分支都收窄到 [1-9]（chomp 可选、数字可选，但顺序只有 <chomp><数字> 与 <数字><chomp>），
  //   多位数与 `0` 一律不进块模式——旧码 `[-+]?\d*` 会 MATCH `|-12` `|+20` `|0`，与上述口径矛盾。
  // 识别不进块模式的形态一律按单行命令文本处理——单行文本提取不出命令名时该步骤不贡献 scripts，
  // 对账保持红（宁红勿绿）：任何未识别变体只会加重门禁，不会静默放行。
  const blockIndicatorRe = /^[|>](?:[-+]?[1-9]?|[1-9][-+]?)$/
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const indent = line.length - line.trimStart().length
    if (runLines !== null) {
      if (indent > runIndent) { // run: 多行块的续行
        runLines.push(trimmed)
        continue
      }
      collectNpmScripts(curStep, runLines.join('\n')) // 缩进回退：块结束，结算已收集的命令
      runLines = null
    }
    if (/^- +(?:name|uses|run|if):/.test(trimmed)) {
      curStep = { indent, conditional: /^- +if:/.test(trimmed), continueOnError: false, scripts: [], swallowed: [] }
      steps.push(curStep)
      const inlineRun = trimmed.match(/^- +run: ?(.+)$/)
      if (inlineRun) {
        // 捕获组先 trim 并剔除行内注释：`- run:   |`（run: 后多个空格）旧码不 trim，前导空格使块指示符
        // 判定失败 → 后续命令行丢失（对账误报）；`- run: | # 注释`（指示符 + 行内注释）同一路径。
        const inlineRest = stripQuotesAndComment(inlineRun[1]).trim()
        if (blockIndicatorRe.test(inlineRest)) {
          // 紧凑块写法 `- run: |` / `- run: >` 及其 chomp/显式缩进变体（`|-` `>-` `|+` `>-2` 等）：
          // 块模式此前只认 '|' / '>' 两个字面值，`- run: |-` 之类会把后续命令行当普通行忽略 →
          // 命令丢失（对账误报）。统一用块指示符正则判定；不匹配的 rest 走单行命令文本（宁红勿绿）。
          runLines = []
          runIndent = indent
        } else {
          collectNpmScripts(curStep, inlineRest) // `- run: npm run X` 单行简写也识别
        }
      }
      continue
    }
    if (!curStep) continue
    if (trimmed.startsWith('if:') && indent > curStep.indent) curStep.conditional = true
    // step 级 continue-on-error（缩进深于当前 step 起点；job 级的缩进更浅，不属任何 step）：
    // 显式 false 之外一律记为「可能不阻断」——对账据此判断该步骤能否作为豁免套件的门禁（C4-016）。
    const coeMatch = trimmed.match(CONTINUE_ON_ERROR_KEY_RE)
    if (coeMatch && indent > curStep.indent && !isBlockingContinueOnError(coeMatch[1])) curStep.continueOnError = true
    if (trimmed.startsWith('run:')) {
      // rest 先剔除行内注释再 trim：`run: | # 注释` 旧码拿到 `| # 注释` → 判定不是块指示符 →
      // 后续命令行丢失（对账误报）。空值判定仍用剔除前的 rawRest：`run: # 注释`（无指示符、仅注释）
      // 不因此从「按单行处理」变成块模式——不扩大放行面（宁红勿绿）。
      const rawRest = trimmed.slice('run:'.length).trim()
      const rest = stripQuotesAndComment(rawRest).trim()
      if (!rawRest || blockIndicatorRe.test(rest)) {
        // 键形式 `run:`：rest 为空（纯块）或为块指示符（含 `|-` `>-` 等变体，而非仅 '|' / '>'）→ 块模式；
        // rest 为具体命令（如 `npm run X`）仍按单行处理；未识别的 rest 形态按单行 → 提取不出命令即保持红
        runLines = [] // 块模式：后续缩进更深的行均为命令文本
        runIndent = indent
      } else {
        collectNpmScripts(curStep, rest)
      }
    }
  }
  // 文件末尾的 run: 多行块：循环内只在缩进回退时结算，最后一步是块时必须在此补一次结算
  if (runLines !== null) collectNpmScripts(curStep, runLines.join('\n'))
  return steps
}

// `npm run <script>` → 它实际执行到的 test_*.js 文件名（不是套件命令则 null）。
// 主对账与「阻断性」对账共用这一份映射口径，避免两处各写一遍 pkg.scripts 解析。
function suiteFileOfScript (script) {
  const cmd = pkg.scripts[script]
  const file = cmd && cmd.match(/node (\S+\.js)/)
  const basename = file && path.basename(file[1])
  return basename && /^test_.*\.js$/.test(basename) ? basename : null
}
function collectExplicitFiles (workflowText) {
  const files = new Set()
  for (const step of parseWorkflowSteps(workflowText)) {
    if (step.conditional) continue
    for (const script of step.scripts) {
      const basename = suiteFileOfScript(script)
      if (basename) files.add(basename)
    }
  }
  return files
}
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0) // 显式确定性比较函数（UTF-16 码元序，不吃 ICU 版本；默认 sort 的字符串序不可预期，Sonar S2871）
function assertSkipSuitesMatchExplicitSteps (workflowText) {
  const explicitFiles = collectExplicitFiles(workflowText)
  assert.ok(explicitFiles.size > 0, '应从 test.yml 解析出显式测试步骤')
  assert.deepStrictEqual(skips.slice().sort(byName), unitFiles.filter(f => explicitFiles.has(f)).sort(byName),
    'SKIP_SUITES 必须等于「显式步骤已覆盖的单元套件」：漏写会重复跑，多写会漏跑（门禁盲区）')
  return explicitFiles
}
const explicitFiles = assertSkipSuitesMatchExplicitSteps(testYml)

// 2a 反例·靶向（C4-017）：主对账是本套件里唯一管全局的那条门禁，此前却没有一条反例证明它会红。
// 手法：从**真实 test.yml** 整块删掉一个「被 SKIP_SUITES 豁免、且由该步骤唯一覆盖」的显式步骤 ⇒
// 等式左（SKIP_SUITES）比右（显式步骤覆盖的单元套件）多一项 ⇒ 必须抛。反例挂在主对账自己的正则上，
// 证明的正是「SKIP_SUITES 多写（= 该套件漏跑）会被抓到」这半条语义。
{
  const targetSuite = 'test_filter.js'
  const targetStepName = '单元测试（test_filter.js，含 101 章版本校验）'
  assert.ok(skips.includes(targetSuite),
    `反例前提：${targetSuite} 必须在 SKIP_SUITES 里（否则删掉它的步骤不会改变等式任何一端）`)
  const targetBlock = stepBlockForName(testYml, targetStepName)
  const fixture = testYml.replace(targetBlock, '')
  assert.notStrictEqual(fixture, testYml, '主对账反例夹具必须真的删掉了目标 step 块（没删成本回归形同虚设）')
  assert.ok(!fixture.includes('      - name: ' + targetStepName), '夹具中不得残留目标步骤的 name 行')
  assert.ok(!collectExplicitFiles(fixture).has(targetSuite),
    `夹具中被删掉的步骤不得再贡献 ${targetSuite}（否则反例证明的不是「等式被破坏」）`)
  assert.throws(() => assertSkipSuitesMatchExplicitSteps(fixture), /SKIP_SUITES 必须等于/,
    '删掉被豁免套件的唯一显式步骤后主对账必须红：否则「SKIP_SUITES 多写一项」= 该套件永久漏跑，' +
    '而整套门禁全绿（门禁盲区）')
  console.log('✅ 主对账（SKIP_SUITES ↔ 显式步骤）靶向反例：删掉被豁免套件的唯一显式步骤后等式判红')
}

// ── 2 补. SKIP_SUITES 的「阻断性」对账（C4-016）────────────────────────────────
// 上面的主对账只回答「显式步骤里出现过 npm run <script>」，不回答「这一步会不会阻断 CI」：
//   · `npm run test:x || true` / `|| :` / `|| exit 0` —— 命令失败时退出码取自兜底命令（0），step 永远成功；
//   · step 级 `continue-on-error: true`（含表达式值）—— step 失败被吞，job 继续跑绿。
// 而 SKIP_SUITES 恰恰把这批套件从 run_unit_tests.js 的全量兜底里摘掉（见 test.yml 该步 env 注释），
// 于是那个唯一覆盖它们的显式步骤一旦不阻断，该套件就彻底没有门禁：漏跑不会红，只是「看起来跑过了」。
// 主解析器已把两种形态记进 step（continueOnError / swallowed），这里据此要求：
// **SKIP_SUITES 的每个套件都必须至少有一个阻断性显式步骤覆盖**。
function assertSkipSuitesBlocking (workflowText) {
  const blocking = new Set()
  const nonBlocking = new Map() // file → 首次观察到的「不阻断」原因（只为报错可读，不参与判定）
  for (const step of parseWorkflowSteps(workflowText)) {
    for (const script of step.scripts) {
      const file = suiteFileOfScript(script)
      if (!file) continue
      const reason = step.conditional
        ? 'step-level if 条件'
        : step.continueOnError
          ? 'step 级 continue-on-error'
          : step.swallowed.includes(script)
            ? '`|| true` / `|| :` / `|| exit 0` 兜底吞掉退出码'
            : ''
      if (reason) {
        if (!nonBlocking.has(file)) nonBlocking.set(file, reason)
        continue
      }
      blocking.add(file)
    }
  }
  const exposed = skips.filter(f => !blocking.has(f))
  assert.deepStrictEqual(exposed, [],
    'SKIP_SUITES 的每个套件都必须由**阻断性**显式步骤覆盖（它们已被 run_unit_tests.js 跳过，显式步骤是' +
    '唯一的门禁）：' + exposed.map(f => `${f} ← ${nonBlocking.get(f) || '没有可解析的显式步骤'}`).join(' | ') +
    '。`npm run test:x || true` / `|| :` / `|| exit 0` 与 step 级 continue-on-error（含表达式值）都会让' +
    '该步骤永不阻断 ⇒ 等于没跑：要么去掉兜底/continue-on-error，要么把套件从 SKIP_SUITES 移除')
  return blocking
}
assertSkipSuitesBlocking(testYml)

// 2 补 反例·靶向（C4-016）：证明上面这条门禁真的会红 —— 每种「不阻断」形态单点注入到**真实 test.yml 的
// 一个被豁免套件步骤**上。同时保留 `assertSkipSuitesMatchExplicitSteps(v.text)` 这一行：主对账对四种坏
// 形态**一律放行**（它只看命令是否出现），这正是条目描述的缺口本身，也是本门禁存在的理由。
{
  const targetSuite = 'test_filter.js'
  const targetStepName = '单元测试（test_filter.js，含 101 章版本校验）'
  const targetStepLine = '      - name: ' + targetStepName
  const targetRunLine = '        run: npm run test:filter'
  assert.ok(skips.includes(targetSuite),
    `反例前提：${targetSuite} 必须在 SKIP_SUITES 里（否则它不受「豁免套件必须阻断」这条约束）`)
  const variants = [
    { name: 'step 级 continue-on-error: true', text: testYml.replace(targetStepLine, targetStepLine + '\n        continue-on-error: true') },
    { name: 'step 级 continue-on-error: 表达式值', text: testYml.replace(targetStepLine, targetStepLine + '\n        continue-on-error: $' + '{{ matrix.experimental }}') },
    { name: 'run 行末尾 || true', text: testYml.replace(targetStepLine + '\n' + targetRunLine, targetStepLine + '\n' + targetRunLine + ' || true') },
    { name: 'run 行末尾 || :', text: testYml.replace(targetStepLine + '\n' + targetRunLine, targetStepLine + '\n' + targetRunLine + ' || :') }
  ]
  for (const v of variants) {
    assert.notStrictEqual(v.text, testYml, `反例夹具（${v.name}）必须真的改到了目标步骤（没改成本回归形同虚设）`)
    // 前置：坏形态确实被记进目标 step —— 否则反例证明的不是「不阻断被拒」，而是别的东西
    const parsed = parseWorkflowSteps(v.text).find(step => step.scripts.includes('test:filter'))
    assert.ok(parsed && (parsed.continueOnError || parsed.swallowed.includes('test:filter')),
      `反例夹具（${v.name}）必须让目标步骤被记为不阻断（否则本反例没有验证对象）`)
    assertSkipSuitesMatchExplicitSteps(v.text) // 主对账放行 = 缺口本身（C4-016）
    assert.throws(() => assertSkipSuitesBlocking(v.text), /阻断性/,
      `${v.name} 后必须红：否则被豁免套件的唯一门禁可以被改成永不阻断，而整套门禁全绿（C4-016）`)
  }
  // 正向对照：`continue-on-error: false` 仍是阻断的，不得误伤（否则「宁红勿绿」变成「一律红」）
  const withFalse = testYml.replace(targetStepLine, targetStepLine + '\n        continue-on-error: false')
  assert.notStrictEqual(withFalse, testYml, '正向对照夹具必须真的注入 continue-on-error: false')
  assertSkipSuitesBlocking(withFalse)
  console.log(`✅ SKIP_SUITES 阻断性对账：${skips.length} 个被豁免套件均由阻断性显式步骤覆盖；` +
    '`|| true` / `|| :` / step 级 continue-on-error（true 与表达式值）4 条靶向反例各自被拦，continue-on-error: false 不误伤')
}

// ── 2a. 静态/文档策略门禁只跑一次，稳定 Required Check 汇总两类结果 ──
function jobBlock (workflowText, name) {
  const lines = workflowText.split(/\r?\n/)
  const jobsAt = lines.findIndex(line => line === 'jobs:')
  assert.ok(jobsAt >= 0, 'test.yml 必须声明 jobs')
  const start = lines.findIndex((line, i) => i > jobsAt && line === '  ' + name + ':')
  assert.ok(start >= 0, `test.yml 必须声明 ${name} job`)
  let end = lines.findIndex((line, i) => i > start && /^\s{2}[A-Za-z0-9_-]+:\s*$/.test(line))
  if (end < 0) end = lines.length
  return lines.slice(start, end).join('\n')
}
const qualityBlock = jobBlock(testYml, 'quality')
const policyBlock = jobBlock(testYml, 'policy')
const qualityGateBlock = jobBlock(testYml, 'quality-gate')
const coverageBlock = jobBlock(testYml, 'coverage')
const policyChecks = ['check:ci-static', 'check:doc-lines', 'test:doc-line-gates']
// v3.447：`test:ci-static-gates` 从上面这份名单里移除了——它不再是 policy 步骤，而是 quality 步骤
// （见本函数末尾的两条正向锁）。policyChecks 的语义是「零依赖 job 里必须单次执行的策略闸」，而该接线
// 套件自 S0 r4 起 import test_support/source_model.js（顶层 require('acorn') + loadYaml 需 js-yaml），
// 留在名单里就逼着 workflow 在零依赖的 policy 挂一个必 MODULE_NOT_FOUND 的步骤（v3.446 CI 实测）。
function assertPolicyStepsUnconditional (policyJobText, qualityJobText) {
  const policySteps = parseWorkflowSteps(policyJobText)
  const policyScripts = policySteps.flatMap(step => step.scripts)
  const qualityScripts = parseWorkflowSteps(qualityJobText).flatMap(step => step.scripts)
  for (const script of policyChecks) {
    assert.strictEqual(policyScripts.filter(s => s === script).length, 1,
      `${script} 必须且只能在非矩阵 policy job 执行一次`)
    assert.ok(!qualityScripts.includes(script), `${script} 不得随 Node matrix 在 quality job 重复执行`)
    const matchingSteps = policySteps.filter(step => step.scripts.includes(script))
    assert.strictEqual(matchingSteps.length, 1, `${script} 必须由唯一 policy step 执行`)
    assert.strictEqual(matchingSteps[0].conditional, false,
      `${script} 对应的 policy step 禁止 step-level if 条件`)
  }
  // 正向锁（v3.447）：接线套件必须挂在 quality，且 policy 里恰好 0 次。
  // 只把它从 policyChecks 删掉是不够的——那样「两边都没挂」也会全绿，等于把这条 CI 覆盖对账静默丢了；
  // 反过来「挪回 policy」则会让零依赖 job 里 require(acorn) 直接 MODULE_NOT_FOUND（v3.446 的 CI 失败原样）。
  assert.strictEqual(qualityScripts.filter(s => s === 'test:ci-static-gates').length, 1,
    'test:ci-static-gates 必须在 quality job 恰好执行一次：该套件 require test_support/source_model.js' +
    '（顶层 acorn）与 js-yaml（只在 devDeps 树里），policy 是刻意零依赖 job（从不 npm ci）' +
    '⇒ 放到 policy 必 MODULE_NOT_FOUND')
  assert.strictEqual(policyScripts.filter(s => s === 'test:ci-static-gates').length, 0,
    'test:ci-static-gates 不得出现在 policy job：该套件需要 devDeps（acorn + js-yaml），' +
    'policy 零依赖必 MODULE_NOT_FOUND')
}
assertPolicyStepsUnconditional(policyBlock, qualityBlock)
// 反例（v3.447）：上面两条锁必须各自可被单点破坏驱动为红，否则它们只是「写了个数字」。
//   ① 从 quality 摘掉该步骤 ⇒ 覆盖率对账静默消失（这条是删掉 policyChecks 条目后唯一还盯着它的门）；
//   ② 把它挪回 policy（两边都有）⇒ 零依赖 job 里的 MODULE_NOT_FOUND 回潮。
{
  const staticGatesStepBlock = '      - name: 静态扫描接线断言（test_ci_static_gates.js）\n' +
    '        run: npm run test:ci-static-gates\n'
  const qualityWithoutStaticGates = qualityBlock.replace(staticGatesStepBlock, '')
  assert.notStrictEqual(qualityWithoutStaticGates, qualityBlock,
    '反例夹具必须真的从 quality 摘掉该步骤（没命中则本反例形同虚设）')
  assert.throws(() => assertPolicyStepsUnconditional(policyBlock, qualityWithoutStaticGates),
    /test:ci-static-gates 必须在 quality job 恰好执行一次/,
    '从 quality 摘掉 test:ci-static-gates 必须让正向锁判红（否则 CI 覆盖可以静默消失）')
  const policyWithStaticGates = policyBlock.replace(
    '      - name: 文档行长闸门（1200 字符/行）',
    '      - name: 静态扫描接线断言（test_ci_static_gates.js）\n' +
    '        run: npm run test:ci-static-gates\n\n' +
    '      - name: 文档行长闸门（1200 字符/行）')
  assert.notStrictEqual(policyWithStaticGates, policyBlock, '反例夹具必须真的把该步骤注入 policy')
  assert.throws(() => assertPolicyStepsUnconditional(policyWithStaticGates, qualityBlock),
    /不得出现在 policy job/,
    '把 test:ci-static-gates 挪回 policy 必须判红（零依赖 job 里 require(acorn) 会 MODULE_NOT_FOUND）')
}
assert.ok(!yamlOnly(policyBlock).some(line => /^[ \t]*(?:strategy|matrix):/.test(line)),
  'policy job 不得声明 strategy/matrix，策略门禁只执行一次')
assert.match(qualityBlock, /^\s{4}strategy:\s*$/m, 'quality 的 Node 测试矩阵必须保留')
assert.match(qualityBlock, /^\s{6}matrix:\s*$/m, 'quality 的 matrix 配置必须保留')
assert.ok(!/^\s{4}permissions:/m.test(qualityBlock), 'quality 测试 job 权限不得改变')
// 工作流级 permissions 走 YAML 解析后比字段：原来的 `testYml.includes('\npermissions:\n  contents: read\n')`
// 只认这一种排版（键序/缩进/引号一变就假红），且注释里写一遍也能满足。
assert.deepStrictEqual(loadYaml('.github/workflows/test.yml').permissions, { contents: 'read' },
  '工作流级 permissions 必须保持 contents: read')
assert.match(qualityGateBlock, /^\s{4}permissions:\s+\{\}$/m, 'quality-gate 必须声明 job 级 permissions: {}')
assert.match(qualityGateBlock, /^\s{4}needs:\s+\[quality, policy\]$/m,
  '稳定 quality-gate 必须同时依赖 quality 与 policy')
assert.match(qualityGateBlock, /^\s{4}if:\s+always\(\)/m, '上游失败时 quality-gate 仍须运行并产出结果')
assert.match(qualityGateBlock, /QUALITY_RESULT: \$\{\{\s*needs\.quality\.result\s*\}\}/,
  'quality-gate 必须读取 quality matrix 结果')
assert.match(qualityGateBlock, /POLICY_RESULT: \$\{\{\s*needs\.policy\.result\s*\}\}/,
  'quality-gate 必须读取 policy 结果')
assert.ok(qualityGateBlock.includes('[ "$QUALITY_RESULT" != "success" ]') && qualityGateBlock.includes('[ "$POLICY_RESULT" != "success" ]'),
  'quality-gate 必须分别拒绝非 success 的 quality 与 policy 结果')
function assertCoverageDependsOnQualityGate (coverageJobText) {
  const lines = yamlOnly(coverageJobText).map(line => line.trim())
  const needsAt = lines.findIndex(line => /^needs\s*:/.test(line))
  assert.ok(needsAt >= 0, 'coverage job 必须声明 needs: quality-gate')
  const needsLine = lines[needsAt].slice('needs:'.length).trim()
  const dependencies = needsLine
    ? needsLine.replace(/^\[|\]$/g, '').split(',').map(value => value.trim().replace(/^['"]|['"]$/g, ''))
    : lines.slice(needsAt + 1).filter(line => /^-\s+/.test(line)).map(line => line.slice(2).trim())
  assert.ok(dependencies.includes('quality-gate'),
    'coverage job 的 needs 必须包含 quality-gate，避免绕过成功门禁')
  const conditions = yamlOnly(coverageJobText).filter(line =>
    indentOf(line) === 4 && /^(?:if|'if'|"if")\s*:/.test(line.trim()))
  assert.strictEqual(conditions.length, 1, 'coverage job 必须恰有一个 job-level if 条件')
  assert.ok(!/always\s*\(/i.test(conditions[0]),
    'coverage job 的 if 禁止 always()，以保留 needs 默认成功依赖语义')
  return conditions[0]
}
const coverageCondition = assertCoverageDependsOnQualityGate(coverageBlock)
assert.match(coverageCondition, /github\.ref\s*==\s*['"]refs\/heads\/main['"]/,
  'coverage job 应保留仅在 main 分支运行的正常条件')

const coverageWithoutNeeds = coverageBlock.replace(/^ {4}needs:.*(?:\r?\n|$)/m, '')
assert.notStrictEqual(coverageWithoutNeeds, coverageBlock, 'coverage needs 负例必须移除真实 needs 声明')
assert.throws(() => assertCoverageDependsOnQualityGate(coverageWithoutNeeds), /needs.*quality-gate/,
  '删除 coverage 的 needs 后必须由依赖合同判红')

const coverageWithAlways = coverageBlock.replace(
  /^ {4}if:([^\r\n]*)$/m,
  (_, condition) => '    if: always() &&' + condition)
assert.notStrictEqual(coverageWithAlways, coverageBlock, 'coverage always() 负例必须改写真实 job 条件')
assert.throws(() => assertCoverageDependsOnQualityGate(coverageWithAlways), /禁止 always\(\)/,
  'coverage job 条件加入 always() 后必须由状态依赖合同判红')
console.log('✅ coverage job 依赖 quality-gate、拒绝 always()，且保留 main 分支条件')
if (process.argv.includes('--coverage-gate-contract-only')) {
  console.log('✅ --coverage-gate-contract-only：在 coverage gate 合同后早退')
  process.exit(0)
}
function stepBlockForName (jobText, stepName) {
  const lines = jobText.split(/\r?\n/)
  const stepAt = lines.findIndex(line => line.trim() === '- name: ' + stepName)
  assert.ok(stepAt >= 0, `job 必须包含步骤 ${stepName}`)
  const stepIndent = indentOf(lines[stepAt])
  let end = lines.findIndex((line, i) => i > stepAt && line.trim() && indentOf(line) <= stepIndent)
  if (end < 0) end = lines.length
  return lines.slice(stepAt, end).join('\n')
}
function assertNoContinueOnError (yamlText, label) {
  const fields = yamlOnly(yamlText).filter(line =>
    /^\s*(?:continue-on-error|'continue-on-error'|"continue-on-error")\s*:/.test(line))
  assert.strictEqual(fields.length, 0,
    `${label} 禁止声明 continue-on-error 字段（包括表达式值）：${fields.join(' | ')}`)
}
const summaryStepName = '汇总 quality matrix 与 policy 结果'
const summaryStepLine = '      - name: ' + summaryStepName
const summaryStepBlock = stepBlockForName(qualityGateBlock, summaryStepName)
assertNoContinueOnError(qualityGateBlock, 'quality-gate job')
assertNoContinueOnError(summaryStepBlock, 'quality-gate 汇总 step')
assertNoContinueOnError(policyBlock, 'policy job 与其门禁 steps')
function assertNoStepIf (stepBlock, label) {
  const fields = yamlOnly(stepBlock).filter(line => /^\s*(?:if|'if'|"if")\s*:/.test(line))
  assert.strictEqual(fields.length, 0, `${label} 禁止声明 step-level if 条件：${fields.join(' | ')}`)
}
const unitRunnerMatch = pkg.scripts['test:unit'].match(/^node (\S+\.js)$/)
assert.ok(unitRunnerMatch, 'test:unit 必须映射到单个 JavaScript runner')
const unitRunnerFile = path.basename(unitRunnerMatch[1])
assert.strictEqual(unitRunnerFile, 'run_unit_tests.js', '全量单测兜底必须使用 run_unit_tests.js runner')
assert.ok(!unitFiles.includes(unitRunnerFile) && !explicitFiles.has(unitRunnerFile),
  'run_unit_tests.js 不是 SUITES 登记的 test_*.js 显式套件，不能由 SKIP_SUITES 对账代替兜底检查')
function assertUnitFallbackUnconditional (qualityJobText) {
  const fallbackSteps = parseWorkflowSteps(qualityJobText).filter(step => step.scripts.includes('test:unit'))
  assert.strictEqual(fallbackSteps.length, 1, 'quality job 必须恰好执行一次 npm run test:unit 全量兜底')
  assert.strictEqual(fallbackSteps[0].conditional, false,
    'quality job 的 npm run test:unit 全量兜底 step 禁止 step-level if 条件')
}
assertUnitFallbackUnconditional(qualityBlock)
const unitFallbackStepName = '全量单元测试（run_unit_tests.js）'
const unitFallbackStepLine = '      - name: ' + unitFallbackStepName
const unitFallbackStepBlock = stepBlockForName(qualityBlock, unitFallbackStepName)
const unitFallbackRemovedFixture = qualityBlock.replace(unitFallbackStepBlock, '')
assert.notStrictEqual(unitFallbackRemovedFixture, qualityBlock, '移除兜底 step fixture 必须命中目标 step')
assert.ok(!unitFallbackRemovedFixture.includes(unitFallbackStepLine), '移除兜底 step fixture 不得残留目标步骤')
assert.ok(!parseWorkflowSteps(unitFallbackRemovedFixture).some(step => step.scripts.includes('test:unit')),
  '移除兜底 step fixture 不得残留 npm run test:unit 命令')
assert.throws(() => assertUnitFallbackUnconditional(unitFallbackRemovedFixture), /恰好执行一次/,
  '移除 test:unit 全量兜底 step 必须让数量合同失败')
const unitFallbackIfFalseFixture = qualityBlock.replace(
  unitFallbackStepLine, unitFallbackStepLine + '\n        if: false')
assert.notStrictEqual(unitFallbackIfFalseFixture, qualityBlock, 'test:unit if:false fixture 必须命中兜底 step')
const unitFallbackWorkflowFixture = testYml.replace(qualityBlock, unitFallbackIfFalseFixture)
assert.notStrictEqual(unitFallbackWorkflowFixture, testYml, '合成 workflow 必须包含条件化兜底 step')
assertSkipSuitesMatchExplicitSteps(unitFallbackWorkflowFixture)
assert.throws(() => assertUnitFallbackUnconditional(unitFallbackIfFalseFixture), /step-level if/,
  '给 test:unit 兜底 step 注入 if: false 必须让独立合同失败')
function assertQualityJobNoContinueOnError (qualityJobText) {
  const fields = yamlOnly(qualityJobText).filter(line =>
    indentOf(line) === 4 && /^(?:continue-on-error|'continue-on-error'|"continue-on-error")\s*:/.test(line.trim()))
  assert.strictEqual(fields.length, 0,
    `quality job 级禁止声明 continue-on-error：${fields.join(' | ')}`)
}
function assertUnitFallbackNoContinueOnError (qualityJobText) {
  assertUnitFallbackUnconditional(qualityJobText)
  const step = stepBlockForName(qualityJobText, unitFallbackStepName)
  assert.ok(parseWorkflowSteps(step).some(parsed => parsed.scripts.includes('test:unit')),
    '全量单测 step 必须实际执行 npm run test:unit')
  assertNoContinueOnError(step, 'npm run test:unit 全量单测 step')
}
const integrationParallelStepName = '集成测试（并行调度）'
function assertIntegrationParallelContinueOnErrorAllowed (qualityJobText) {
  const step = stepBlockForName(qualityJobText, integrationParallelStepName)
  assert.match(step, /^\s{8}id:\s*integration-parallel\s*$/m,
    '正向控制必须仍定位到 integration-parallel step')
  assert.match(step, /^\s{8}continue-on-error:\s*true\s*$/m,
    'integration-parallel 的有意 continue-on-error 必须保留并允许')
}

assertQualityJobNoContinueOnError(qualityBlock)
assertUnitFallbackNoContinueOnError(qualityBlock)
assertIntegrationParallelContinueOnErrorAllowed(qualityBlock)

const qualityJobContinueFixture = qualityBlock.replace(
  '  quality:', '  quality:\n    continue-on-error: true')
assert.notStrictEqual(qualityJobContinueFixture, qualityBlock,
  'quality job fixture 必须只注入 job-level continue-on-error')
assert.throws(() => assertQualityJobNoContinueOnError(qualityJobContinueFixture), /quality job 级.*continue-on-error/,
  'quality job 级 continue-on-error 必须单独让 job 合同失败')
assertUnitFallbackNoContinueOnError(qualityJobContinueFixture)
assertIntegrationParallelContinueOnErrorAllowed(qualityJobContinueFixture)

const unitFallbackContinueFixture = qualityBlock.replace(
  unitFallbackStepLine, unitFallbackStepLine + '\n        continue-on-error: true')
assert.notStrictEqual(unitFallbackContinueFixture, qualityBlock,
  'test:unit fixture 必须只注入目标 step-level continue-on-error')
assertQualityJobNoContinueOnError(unitFallbackContinueFixture)
assert.throws(() => assertUnitFallbackNoContinueOnError(unitFallbackContinueFixture), /continue-on-error/,
  'npm run test:unit step 级 continue-on-error 必须单独让 step 合同失败')
assertIntegrationParallelContinueOnErrorAllowed(unitFallbackContinueFixture)
console.log('✅ quality 全量单测的 job/step continue-on-error 分层合同与正交反例通过')
if (process.argv.includes('--quality-coe-contract-only')) {
  console.log('✅ --quality-coe-contract-only：在 COE 合同后早退')
  process.exit(0)
}

const policyStepNames = [
  ['check:ci-static', '静态扫描闸门（shellcheck + zizmor）'],
  // v3.447：`test:ci-static-gates` 不在本名单——它已移到 quality job（见 assertPolicyStepsUnconditional
  // 末尾的正向锁与两条反例）。留在名单里会让这条 if:false 反例夹具找不到目标步骤而假红。
  ['check:doc-lines', '文档行长闸门（1200 字符/行）'],
  ['test:doc-line-gates', '文档行长接线断言（test_doc_line_gates.js）']
]
for (const [script, stepName] of policyStepNames) {
  const stepLine = '      - name: ' + stepName
  const ifFalseFixture = policyBlock.replace(stepLine, stepLine + '\n        if: false')
  assert.notStrictEqual(ifFalseFixture, policyBlock, `${script} if:false fixture 必须命中目标 step`)
  assert.throws(() => assertPolicyStepsUnconditional(ifFalseFixture, qualityBlock), /step-level if/,
    `${script} 对应 step 注入 if: false 必须让 policy 合同失败`)
}
assertNoStepIf(summaryStepBlock, 'quality-gate 汇总 step')
const pullRequestLiteral = "'pull_request'"
const simpleIfFixture = summaryStepBlock.replace(
  summaryStepLine, summaryStepLine + '\n        if: github.event_name != ' + pullRequestLiteral)
assert.notStrictEqual(simpleIfFixture, summaryStepBlock, 'simple if fixture 必须命中汇总 step')
assert.throws(() => assertNoStepIf(simpleIfFixture, 'quality-gate 汇总 step'), /step-level if/,
  '注入 PR 条件 if 必须让 summary step 契约测试变红')
const expressionIfValue = '$' + '{{ github.event_name != ' + pullRequestLiteral + ' }}'
const expressionIfFixture = summaryStepBlock.replace(
  summaryStepLine, summaryStepLine + '\n        if: ' + expressionIfValue)
assert.notStrictEqual(expressionIfFixture, summaryStepBlock, 'expression if fixture 必须命中汇总 step')
assert.throws(() => assertNoStepIf(expressionIfFixture, 'quality-gate 汇总 step'), /step-level if/,
  '注入表达式 PR 条件 if 必须让 summary step 契约测试变红')

const summaryContinueFixture = summaryStepBlock.replace(
  '      - name: ' + summaryStepName,
  '      - name: ' + summaryStepName + '\n        continue-on-error: true')
assert.notStrictEqual(summaryContinueFixture, summaryStepBlock, 'step fixture 必须注入 continue-on-error: true')
assert.throws(() => assertNoContinueOnError(summaryContinueFixture, 'quality-gate 汇总 step'), /continue-on-error/,
  '在汇总 step 注入 continue-on-error: true 必须让契约测试变红')
const expressionContinueValue = '$' + '{{ always() }}'
const jobContinueFixture = qualityGateBlock.replace(
  '  quality-gate:', '  quality-gate:\n    continue-on-error: ' + expressionContinueValue)
assert.notStrictEqual(jobContinueFixture, qualityGateBlock, 'job fixture 必须注入表达式 continue-on-error')
assert.throws(() => assertNoContinueOnError(jobContinueFixture, 'quality-gate job'), /continue-on-error/,
  '在 quality-gate job 注入表达式 continue-on-error 必须让契约测试变红')
const policyContinueFixture = policyBlock.replace(
  '      - name: 静态扫描闸门（shellcheck + zizmor）',
  '      - name: 静态扫描闸门（shellcheck + zizmor）\n        continue-on-error: ' + expressionContinueValue)
assert.notStrictEqual(policyContinueFixture, policyBlock, 'policy fixture 必须注入表达式 continue-on-error')
assert.throws(() => assertNoContinueOnError(policyContinueFixture, 'policy job'), /continue-on-error/,
  'policy gate 注入表达式 continue-on-error 必须让契约测试变红')

function runBlockForStep (jobText, stepName) {
  const lines = stepBlockForName(jobText, stepName).split('\n')
  const runAt = lines.findIndex((line, i) => i > 0 && line.trimStart().startsWith('run:'))
  assert.ok(runAt >= 0, `${stepName} 必须有 run 命令`)
  assert.strictEqual(lines[runAt].trim(), 'run: |', `${stepName} 必须保留可验证的多行 shell 命令`)
  const bodyIndent = indentOf(lines[runAt]) + 2
  const body = []
  for (let i = runAt + 1; i < lines.length; i++) {
    if (!lines[i].trim()) {
      body.push('')
      continue
    }
    if (indentOf(lines[i]) < bodyIndent) break
    body.push(lines[i].slice(bodyIndent))
  }
  return body.join('\n')
}
const gateRun = runBlockForStep(qualityGateBlock, '汇总 quality matrix 与 policy 结果')
const gateCases = [
  ['success', 'success', 0, 'all success'],
  ['failure', 'success', 1, 'quality-only failure'],
  ['success', 'failure', 1, 'policy-only failure'],
  ['skipped', 'success', 1, 'quality skipped'],
  ['cancelled', 'success', 1, 'quality cancelled'],
  ['success', 'skipped', 1, 'policy skipped'],
  ['success', 'cancelled', 1, 'policy cancelled']
]
for (const [qualityResult, policyResult, expectedExit, label] of gateCases) {
  // CI uses Ubuntu; execute the system Bash directly instead of resolving it through PATH.
  const result = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', gateRun], {
    encoding: 'utf8',
    env: { QUALITY_RESULT: qualityResult, POLICY_RESULT: policyResult }
  })
  assert.ok(!result.error, `${label}: 无法执行 quality-gate shell 判定：${result.error && result.error.message}`)
  assert.strictEqual(result.status, expectedExit,
    `${label}: quality-gate 应退出 ${expectedExit}，实际 ${result.status}；输出=${result.stdout}${result.stderr}`)
}
console.log('✅ policy 单次门禁、失败传播与 quality-gate 运行级结果契约通过（7 组合）')

// #131 qodo #2：runLines 多行块 / EOF 补结算 / 注释剔除的回归断言。
// 用 dummy workflow 文本驱动同一解析器 parseWorkflowSteps，验证 scripts 收集正确——不依赖真实
// test.yml（那是主对账的输入，这里专测解析边界）：
//   1. `run: |` 块内两行各提取一个 npm run（多行块内逐行提取）
//   2. 注释行（`# npm run ghost`）与行内注释（`npm run ... # 说明`）不进 scripts
//   3. 引号内的文本（echo "npm run notcmd"）不进 scripts
//   4. `run: |` 块放在文本真正末尾、且无尾随换行（EOF 补结算路径）仍能收集齐其命令
//      ——必须保持「末尾块」地位：#132 review Q3 把该用例移回 dummy 真正末尾（此前 SA-B 把
//      新步骤追加在它后面，最后一步成了不进块模式的 `|+bad`——EOF 补结算分支根本没被走到，
//      该分支被删/破坏时测试照样绿，回归失去意义）
//   5. `run: >` 折叠块、`if:` 条件步骤标记正确（conditional）以备对账忽略
// #131 审查遗留（问题4）：块指示符变体的回归用例——
//   6. `- run: |-` 行内 chomp 块：块内注释/引号剔除，只收真实命令
//   7. `run: >-` 键形式折叠 chomp 块：命令仍被提取
//   8. `- run: >+2` 显式缩进指示符变体：命令仍被提取
// #132 review Q1：数字在前、chomp 在后的指示符变体（YAML 规范允许两种顺序，旧正则漏识别）——
//   9. `- run: |2-`（行内数字+chomp）与 `run: >1+`（键形式数字+chomp 折叠块）各一个：
//      命令仍被提取，块内注释/引号剔除仍生效
//   10. 失败方向安全：无法识别的指示符（`- run: |+bad`）按单行命令文本处理、不进入块模式，
//       提取不出命令名即该步骤 scripts 为空（宁红勿绿——缺失的覆盖仍会被主对账断言拦下）
{
  const dummy = [
    'name: dummy',
    'on: push',
    'jobs:',
    '  test:',
    '    steps:',
    '      - name: 多行块',
    '        run: |',
    '          npm run test:unit',
    '          # npm run ghost',
    '          npm run test:notify # 行内说明',
    '          echo "npm run quoted-not-cmd"',
    '      - name: 折叠块',
    '        run: >',
    '          npm run test:app',
    '      - if: false',
    '        run: npm run test:loop',
    '      - run: |-',
    '          npm run test:rules',
    '          # npm run ghost2',
    '          echo "npm run quoted-not-cmd2"',
    '      - name: 键折叠chomp块',
    '        run: >-',
    '          npm run test:app_p',
    '      - run: >+2',
    '          npm run test:status',
    '      - run: |2-',
    '          npm run test:digitchomp',
    '          # npm run ghost-digitchomp',
    '          echo "npm run quoted-digitchomp"',
    '      - name: 数字前chomp折叠块',
    '        run: >1+',
    '          npm run test:folddigitchomp',
    '          # npm run ghost-folddigitchomp',
    '      - run: |+bad',
    '          npm run test:ghost3',
    '      - name: 末尾块无尾随换行',
    '        run: |',
    '          npm run test:filter'
  ].join('\n') // 故意不补末尾 \n：验证 EOF 补结算（本用例必须是真正最后一个步骤）
  const dummySteps = parseWorkflowSteps(dummy)
  // 步骤数：name多行块 / 折叠块 / if条件 / 行内chomp块 / 键折叠chomp块 / 显式缩进指示符块 /
  // 数字在前chomp变体(|2- >1+)x2 / 未识别指示符(宁红勿绿) / 末尾块(EOF补结算) = 10
  assert.strictEqual(dummySteps.length, 10, 'dummy 应解析出 10 个步骤')
  assert.deepStrictEqual(dummySteps[0].scripts, ['test:unit', 'test:notify'],
    'run:| 块应逐行提取脚本，注释行(# npm run ghost)与行内注释(npm run test:notify #…)与引号文本均剔除')
  assert.deepStrictEqual(dummySteps[1].scripts, ['test:app'], 'run:> 折叠块应提取 test:app')
  assert.strictEqual(dummySteps[2].conditional, true, 'if: 步骤应标记 conditional（对账时忽略）')
  assert.deepStrictEqual(dummySteps[2].scripts, ['test:loop'], '条件步骤仍应解析出其脚本')
  assert.deepStrictEqual(dummySteps[3].scripts, ['test:rules'],
    '- run: |- 行内 chomp 块应提取真实命令，块内注释(# npm run ghost2)与引号文本(echo "npm run quoted-not-cmd2")剔除')
  assert.deepStrictEqual(dummySteps[4].scripts, ['test:app_p'], 'run: >- 键形式折叠 chomp 块应提取 test:app_p')
  assert.deepStrictEqual(dummySteps[5].scripts, ['test:status'], '- run: >+2 显式缩进指示符变体应提取 test:status')
  assert.deepStrictEqual(dummySteps[6].scripts, ['test:digitchomp'],
    '- run: |2- 数字在前 chomp 在后变体应进入块模式并提取命令，块内注释/引号剔除仍生效')
  assert.deepStrictEqual(dummySteps[7].scripts, ['test:folddigitchomp'],
    'run: >1+ 键形式数字在前 chomp 在后变体应进入块模式并提取命令，块内注释剔除仍生效')
  assert.deepStrictEqual(dummySteps[8].scripts, [],
    '未识别的块指示符(- run: |+bad)不得进入块模式，其后行不收集 → scripts 为空（宁红勿绿）')
  assert.deepStrictEqual(dummySteps[9].scripts, ['test:filter'],
    '真正位于文本末尾的 run:| 块（无尾随换行）应经 EOF 补结算提取 test:filter')
  // 注释/引号不应污染任何步骤的 scripts
  const allScripts = dummySteps.flatMap(s => s.scripts)
  assert.ok(!allScripts.includes('ghost'), '注释中的命令名不应进入 scripts')
  assert.ok(!allScripts.includes('ghost2'), 'chomp 块内注释中的命令名不应进入 scripts')
  assert.ok(!allScripts.includes('ghost-digitchomp'), '|2- 块内注释中的命令名不应进入 scripts')
  assert.ok(!allScripts.includes('ghost-folddigitchomp'), '>1+ 块内注释中的命令名不应进入 scripts')
  assert.ok(!allScripts.includes('quoted-not-cmd'), '引号内的文本不应进入 scripts')
  assert.ok(!allScripts.includes('quoted-not-cmd2'), 'chomp 块内引号中的文本不应进入 scripts')
  assert.ok(!allScripts.includes('quoted-digitchomp'), '|2- 块内引号中的文本不应进入 scripts')
  assert.ok(!allScripts.includes('ghost3'), '未识别指示符的后继行不得进入 scripts（宁红勿绿）')
  console.log('✅ dummy workflow 解析断言通过（多行块/EOF补结算/注释剔除/if条件/chomp与显式缩进指示符/数字在前变体）')
}

// S4 追加块：B5/D4 两处修复的定点回归。
// 上方 dummy 的 10 个 step 在「修复前 / 修复后」判定完全一致（全是 `- ` 单空格、rest 无 `#`、指示符全是
// chomp 在前的合法单数字形态），因此锁不住本次改动——把 `- +` 改回 `- `、把 `[1-9]` 改回 `\d*`，上面所有
// 断言依旧全绿。本块另起一份独立 mini 文本（不改动上方 dummy 的文本、步骤数、索引与末尾块 EOF 地位）专锁：
//   ① D4：`-` 后 2/3 空格的步骤起点必须被识别（旧码只认恰好一个空格 → 前 10 个 step 全无归属，
//      整段只解析出 5 个 step，且这 10 个块里的命令行全部丢失）；
//   ② B5：`- run:   |`（run: 后 3 空格，内联捕获组需 trim）与 `run: | # 注释`（键形式 + 行内注释）必须进块模式；
//   ③ B5：`|-12` `|+20` `|0` 必须不进块模式（旧码 MATCH → 会把其后的命令行收进来 = 静默放行方向）；
//   ④ 正向锁定 10 种仍须 MATCH 的指示符：| > |- >- |+ >+2 >-2 |2 |2- >1+；
//   ⑤ `run: # 注释`（无指示符、仅注释）必须保持「按单行处理」——锁的是「未来把空值判定从 rawRest 放宽回
//      rest」这类放宽型回归（放宽后该 step 会进块模式并收走下方命令）。
{
  const mini = [
    'jobs:',
    '  t:',
    '    steps:',
    '      -  run:   |',
    '          npm run mini:block-pipe',
    '      -   run: >',
    '          npm run mini:block-fold',
    '      -  run: |-',
    '          npm run mini:block-pipe-strip',
    '      -   run: >-',
    '          npm run mini:block-fold-strip',
    '      -  run: |+',
    '          npm run mini:block-pipe-keep',
    '      -   run: >+2',
    '          npm run mini:block-fold-keep2',
    '      -  run: >-2',
    '          npm run mini:block-fold-strip2',
    '      -   run: |2',
    '          npm run mini:block-pipe2',
    '      -  run: |2-',
    '          npm run mini:block-pipe2-strip',
    '      -   run: >1+',
    '          npm run mini:block-fold1-keep',
    '      - name: 键形式指示符带行内注释',
    '        run: | # 指示符后的行内注释',
    '          npm run mini:block-key-comment',
    '      - name: 仅注释无指示符（不得进块模式）',
    '        run: # 行内注释',
    '          npm run mini:must-not-collect',
    '      - run: |-12',
    '          npm run mini:ghost-12',
    '      - run: |+20',
    '          npm run mini:ghost-20',
    '      - run: |0',
    '          npm run mini:ghost-0'
  ].join('\n')
  const miniSteps = parseWorkflowSteps(mini)
  // 逐 step 期望值：前 10 个是 10 种指示符变体（各自进块并收集 1 条命令），第 11 个是键形式 + 行内注释
  // （进块），第 12 个「仅注释」与第 13-15 个多位数/0 都不进块 → scripts 为空，其后命令行不得被收集。
  const miniCases = [
    { form: '-  run:   |', scripts: ['mini:block-pipe'] },
    { form: '-   run: >', scripts: ['mini:block-fold'] },
    { form: '-  run: |-', scripts: ['mini:block-pipe-strip'] },
    { form: '-   run: >-', scripts: ['mini:block-fold-strip'] },
    { form: '-  run: |+', scripts: ['mini:block-pipe-keep'] },
    { form: '-   run: >+2', scripts: ['mini:block-fold-keep2'] },
    { form: '-  run: >-2', scripts: ['mini:block-fold-strip2'] },
    { form: '-   run: |2', scripts: ['mini:block-pipe2'] },
    { form: '-  run: |2-', scripts: ['mini:block-pipe2-strip'] },
    { form: '-   run: >1+', scripts: ['mini:block-fold1-keep'] },
    { form: 'run: | # 行内注释（键形式）', scripts: ['mini:block-key-comment'] },
    { form: 'run: # 行内注释（无指示符）', scripts: [] },
    { form: '- run: |-12', scripts: [] },
    { form: '- run: |+20', scripts: [] },
    { form: '- run: |0', scripts: [] }
  ]
  assert.strictEqual(miniSteps.length, 15,
    'mini dummy 应解析出 15 个步骤（10 种指示符变体 + 键形式带注释 + 仅注释 + 3 个应拒绝的非法指示符）')
  miniCases.forEach((c, i) => {
    assert.deepStrictEqual(miniSteps[i].scripts, c.scripts,
      `mini step ${i}（${c.form}）的 scripts 应为 ${JSON.stringify(c.scripts)}；不进块模式时其后命令行不得被收集（宁红勿绿）`)
  })
  const miniAll = miniSteps.flatMap(s => s.scripts)
  assert.ok(!miniAll.includes('mini:must-not-collect'),
    '`run: # 注释`（无指示符、仅注释）必须按单行处理，不得进块模式收走后续命令')
  assert.ok(!miniAll.includes('mini:ghost-12'), '多位数指示符 |-12 不得进块模式（旧码会误收其后命令 → 已收紧）')
  assert.ok(!miniAll.includes('mini:ghost-20'), '多位数指示符 |+20 不得进块模式（旧码会误收其后命令 → 已收紧）')
  assert.ok(!miniAll.includes('mini:ghost-0'), '缩进指示符 |0 非法（仅 1-9），不得进块模式（旧码会误收其后命令 → 已收紧）')
  console.log('✅ mini 定点回归通过（D4 多空格起点 / B5 指示符 rest trim+剔注释 / 多位数与 0 拒绝 / 10 种指示符正向锁定）')
}

// 2b. integration/mutationSkip 套件被 run_unit_tests.js 排除，只能靠显式步骤进门禁 ——
//     漏一个就是门禁盲区（test_suites.js 注释写明「历史上多次发生」）
const excluded = SUITES.filter(s => s.integration || s.mutationSkip).map(s => s.file)
const uncovered = excluded.filter(f => !explicitFiles.has(f))
assert.deepStrictEqual(uncovered, [],
  `以下 integration/mutationSkip 套件没有 CI 显式步骤，脱离门禁：${uncovered.join(', ')}`)

// ── 2c. test.yml 的 push `paths-ignore` 不得收缩门禁（EXEC-D T3）──────
// 动机：docs-only push 此前也会跑满整条链（~6.5min × 2 runner）。放宽 push 触发范围可以让纯文档
// 提交不再触发，但**硬约束**是：paths-ignore 只能放行「改了它也绝不可能影响测试结果」的路径。
// 本仓库最容易被一刀切忽略掉的门禁输入是 CHANGELOG.md——`**/*.md` 会连它一起忽略，而它是
// check-version.js 的版本一致性闸门、test_filter.js 第 101 章、test_tag_validator.js 的输入。
// 故本段把口径固定为断言：任何门禁输入被 paths-ignore 覆盖即红（防后人顺手写回 `**/*.md`）。
{
  // 解析 `on.push.paths-ignore`（行式解析 + 响亮失败：排版一变就红，不会静默放行）
  const lines = testYml.split('\n')
  const pushIdx = lines.findIndex(l => l === '  push:')
  assert.ok(pushIdx >= 0, 'test.yml 应声明 push 触发（缩进 2 空格的 `  push:`）')
  let piIdx = -1
  const pathsIgnore = []
  for (let i = pushIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (indent <= 2) break // 离开 push 块
    if (piIdx < 0) {
      if (!line.trim().startsWith('paths-ignore:')) continue
      piIdx = i
      continue
    }
    const item = line.trim()
    if (!item.startsWith('- ')) break // paths-ignore 列表结束
    let val = item.slice(2).trim()
    // 去行内注释与引号（路径里不会出现 '#' 或引号）
    const hash = val.indexOf(' #')
    if (hash > 0) val = val.slice(0, hash).trim()
    val = val.replace(/^(['"])(.*)\1$/, '$2')
    assert.ok(val !== '', `paths-ignore 条目不应为空: ${JSON.stringify(line)}`)
    pathsIgnore.push(val)
  }
  assert.ok(pathsIgnore.length > 0, 'push 触发应有非空 paths-ignore（否则本断言失去守护对象）')

  // 匹配器：Node 内置 path.matchesGlob（minimatch 口径，与本仓 engines>=22.22.2 已满足 22.5 的要求）。
  // 这里曾有一份手写的 glob→RegExp 转换（只支持字面路径 / `**/*.ext` / `dir/**` 子集），与
  // path.matchesGlob 实测在「`.` 开头的路径段」上分歧（手写版把 `.local/x.md` 判给 `**/*.md`，
  // 而 Node 与 GitHub 的 path filter 都判否）⇒ 判据必须与真实闸门同源，故收敛到同一个实现（C4-021）。
  const matchers = pathsIgnore.map(p => ({ p }))
  const matchedBy = (rel) => matchers.filter(m => path.matchesGlob(rel, m.p)).map(m => m.p)

  // 匹配器自身的正向对照（防恒假：判据必须能认出 `**/*.md` 会命中 CHANGELOG.md）
  assert.deepStrictEqual(matchedBy('CHANGELOG.md'), [],
    'paths-ignore 不得命中 CHANGELOG.md：它是 check-version.js 版本闸门与 test_filter.js 第 101 章的输入')
  assert.ok(path.matchesGlob('CHANGELOG.md', '**/*.md') && path.matchesGlob('docs/a.md', '**/*.md'),
    '匹配器对照：`**/*.md` 必须能命中 CHANGELOG.md（否则本断言恒真、形同虚设）')
  assert.ok(!path.matchesGlob('dir', 'dir/**') && path.matchesGlob('dir/a/b.js', 'dir/**'),
    '匹配器对照：`dir/**` 应命中目录内部文件')

  // 显式「允许被忽略」清单：纯文档（无任何脚本/测试读取）+ 未入库的本机目录 + 议题模板
  const PROSE_DOCS = new Set([
    'README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md', 'SYSTEM_CONTRACT.md',
    '.github/pull_request_template.md'
  ])
  const ALLOWED_PREFIXES = ['.local/', '.github/ISSUE_TEMPLATE/']
  // 允许出现的 paths-ignore 条目白名单：新增条目必须同时改这里（有意为之的 fail-loud）——
  // 否则一个手滑的 `**/*.js` 会静默把整条门禁关掉。
  const ALLOWED_PATTERNS = new Set([...PROSE_DOCS, '.github/ISSUE_TEMPLATE/**', '.local/**'])
  for (const p of pathsIgnore) {
    assert.ok(ALLOWED_PATTERNS.has(p),
      `paths-ignore 出现未登记的条目 ${JSON.stringify(p)}：请先确认改了该路径不可能影响测试结果，` +
      '并同步本套件的 ALLOWED_PATTERNS（源码/测试/工作流/门禁输入一律不得放行）')
  }

  // 遍历仓库文件（跳过依赖与运行产物），要求：**除允许清单外，没有任何文件被 paths-ignore 命中**
  const SKIP_DIRS = new Set(['node_modules', '.git', 'reports', 'coverage', '.stryker-tmp', '.tools', '.ai'])
  const walk = (dir, rel, out) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('xianbaoku_cache') || e.name.startsWith('.xbk_cache_safe')) continue
        walk(path.join(dir, e.name), rel + e.name + '/', out)
      } else if (e.isFile()) out.push(rel + e.name)
    }
    return out
  }
  const files = walk(__dirname, '', [])
  assert.ok(files.includes('test_ci_skip_suites.js') && files.includes('CHANGELOG.md'),
    '仓库遍历应包含已知门禁输入（遍历失败会让本断言恒真）')
  const allowed = (f) => PROSE_DOCS.has(f) || ALLOWED_PREFIXES.some(pre => f.startsWith(pre))
  const violators = files.filter(f => !allowed(f) && matchedBy(f).length > 0)
  assert.deepStrictEqual(violators, [],
    `paths-ignore 命中了非文档路径（门禁盲区）：${violators.slice(0, 10).map(f => `${f} ← ${matchedBy(f).join(',')}`).join(' | ')}`)
  console.log(`✅ push paths-ignore（${pathsIgnore.length} 项）只覆盖纯文档/议题模板/本机目录，未命中任何门禁输入（${files.length} 个文件已核对）`)
}

// ── 3. 入口行为（子进程 + 跳过全部套件，秒级） ───────────────
const baseEnv = { ...process.env }
delete baseEnv.SKIP_SUITES
delete baseEnv.XBK_MUTATION_CHILD
function runEntry (env) {
  return spawnSync(process.execPath, [path.join(__dirname, 'run_unit_tests.js')],
    { encoding: 'utf8', cwd: __dirname, env: { ...baseEnv, ...env } })
}
const skipAll = unitFiles.join(',') // 跳过全部单元套件 → 零套件守卫直接非 0（见 3f），不执行任何套件
// 只留一个免依赖的快套件（test_check_deps.js）：需要「真的跑一个套件」的用例（summary 写入、输出超限）
// 用它秒级收尾——过滤后为零套件已被 3f 固定为非 0，不能再拿它当「快速跑完」的挡箭牌。
const skipAllButOne = unitFiles.filter(f => f !== 'test_check_deps.js').join(',')

// ── 墙钟/轮次常量的单点定义（C4-030）────────────────────────────────────────────────
// 这些数字原先内联在各用例里（每套件上限、子进程兜底、收敛预算、心跳观测窗、并发回归的
// 轮次/抖动），而它们与「每套件上限 / 子进程兜底 / 心跳一拍」的耦合只写在散文注释里 ⇒ 改动时
// 分不清哪个数是**判据**、哪个是**余量**。集中具名后倍数关系直接落在表达式上：
//   · ENTRY_CONVERGE_BUDGET_MS = 66 × HANG_SUITE_TIMEOUT_MS（余量，不是判据）；
//   · SPAWN_BAILOUT_MS        = 100 × HANG_SUITE_TIMEOUT_MS（兜底：撞它就是入口没收敛）；
//   · HEARTBEAT_OBSERVE_MS    = 14 × HEARTBEAT_INTERVAL_MS（14 拍，足以区分「停了」与「还在写」）。
// 值一律不改（语义与断言强度不变），只把数字搬到有名字的地方。
const HANG_SUITE_TIMEOUT_MS = 300 // 3g3：喂给入口的每套件上限（判据本体）
const SPAWN_BAILOUT_MS = 30000 // 测试侧 spawnSync 兜底：撞到它说明入口永久阻塞
const ENTRY_CONVERGE_BUDGET_MS = 20000 // 3g3：入口收敛预算 = 66 × 每套件上限（余量）
const TREE_SUITE_TIMEOUT_MS = 1500 // 3g4：带孙进程的每套件上限，必须长过心跳观测窗
const HEARTBEAT_INTERVAL_MS = 50 // 夹具孙进程的心跳写盘间隔
const HEARTBEAT_OBSERVE_MS = 14 * HEARTBEAT_INTERVAL_MS // 700ms = 14 拍观测窗
const SUMMARY_RACE_ROUNDS = 10 // 3b-并发回归：每个 hammer 进程的「写→读回→删」轮次
const SUMMARY_RACE_JITTER_MS = 2 // 3b-并发回归：轮次内抖动上限（相位按 pid 错开）

// ── 并发假杀隔离：summary 落点必须按进程唯一（PR #158）──────────────────────────
// Stryker 一次 run 只建**一个**沙箱目录：`--concurrency 8` 时 8 个测试 worker 共用同一份 cwd，于是任何
// **仓库相对**的共享可写路径都会被并发 worker 写→读→删互相踩。本段原先用固定的「reports/ + 固定名」做
// summary 落点（子进程写入 → 本进程立即读回 → finally 删除），CI 实测（C=8）出现过：
//   Error: ENOENT: no such file or directory, open '<那个固定落点>'（读回处）
// 逐字成因：同族 worker 的 finally 删除落在本 worker 的「写完 → 读回」之间。套件因此崩、命令 runner 按
// 退出码判 Killed，把与该变异体**无关**的结果打成假 Killed。
// 修法与 test_filter.js / test_app.js 的 `xianbaoku_cache_p<XBK_PARALLEL_ID|pid>` 同源：落点按进程唯一。
// **断言语义一字不改**——断的是「写入 → 读回 → 删除」的行为与内容（前缀 `## 单元测试结果`、`共 1 套件`），
// 不是文件名；下面没有任何断言依赖固定文件名。「唯一后缀必须还在」这件事由本段末尾的并发回归 + 断言锁定。
// 唯一化规则的**单点定义**：真实落点与下方并发回归夹具都从这一个模板派生——把 `.p<pid>` 去掉会让两边
// 同时退回共享路径，回归因此真红。占位符用 `<stem>`/`<pid>` 而不是 `${…}`：后者写在字符串里会被 standard 的
// no-template-curly-in-string 判红（不是靠 eslint-disable 压规则）。
const CI_SUMMARY_PATH_TEMPLATE = 'reports/<stem>.p<pid>.md'
const ciSummaryPath = (pid, stem) => CI_SUMMARY_PATH_TEMPLATE.replace('<stem>', stem).replace('<pid>', String(pid))
const ciSummaryCheckPath = ciSummaryPath(process.pid, '.ci-summary-check') // reports/.ci-summary-check.p<pid>.md
const ciSummaryOverflowPath = ciSummaryPath(process.pid, '.ci-summary-overflow') // reports/.ci-summary-overflow.p<pid>.md
// 3c+ 的「可写可观测」落点（C4-018）：同一份按 pid 唯一的模板，保证并发 worker 互不可见。
const ciSummaryChild = ciSummaryPath(process.pid, '.ci-summary-child')
// 3c 的反面夹具要指到一个**不存在**的目录（真去写就 ENOENT）：同样带 pid 后缀——否则并发 worker 遗留的
// 同名目录会让「没写」这条断言静默失去意义（夹具自身失效 ⇒ 断言恒真）。
const ciMissingFile = `reports/.ci-missing-dir.p${process.pid}/.ci-summary-child.md`

fs.mkdirSync('reports', { recursive: true }) // reports/ 已被 .gitignore 忽略，用作 summary 落点
try {
  // 3a 拼错的条目必须炸（修复前是静默照跑全量）
  const unknown = runEntry({ SKIP_SUITES: 'test_not_exist.js' })
  assert.notStrictEqual(unknown.status, 0, 'SKIP_SUITES 含未知套件必须非 0 退出')
  assert.match(unknown.stderr, /test_not_exist\.js/, '错误应点名未知套件')

  // 3b CI 下写 summary（验证过滤生效：跳过其余套件 → 只剩 test_check_deps.js 一个）
  const filtered = runEntry({ SKIP_SUITES: skipAllButOne, GITHUB_STEP_SUMMARY: ciSummaryCheckPath })
  assert.strictEqual(filtered.status, 0, filtered.stderr || filtered.stdout)
  assert.match(filtered.stdout, /共 1 个套件/, '只剩一个套件时应报告 1 个')
  const summary = fs.readFileSync(ciSummaryCheckPath, 'utf8')
  assert.match(summary, /^## 单元测试结果/m, 'CI 下应写入 job summary')
  assert.match(summary, /共 1 套件/, 'summary 套件数应与实际执行数一致')

  // 3c 变异子进程必须不写 summary：把落点指到不存在的目录，真去写就会 ENOENT 崩掉 ——
  //    因此「exit 0 且 stderr 无 ENOENT」即证明没有发生写入
  assert.ok(!fs.existsSync(path.dirname(ciMissingFile)),
    `夹具前提：${path.dirname(ciMissingFile)} 不应存在（它存在就让「没写 summary」这条断言恒真）`)
  const child = runEntry({
    SKIP_SUITES: skipAllButOne,
    GITHUB_STEP_SUMMARY: ciMissingFile,
    XBK_MUTATION_CHILD: '1'
  })
  assert.strictEqual(child.status, 0, child.stderr || child.stdout)
  assert.ok(!/ENOENT/.test(child.stderr || ''), 'XBK_MUTATION_CHILD=1 时不得尝试写 job summary')

  // 3c+ 直接证「没有发生写入」（C4-018）：上面的 ENOENT 旁证只说明「没有异常痕迹」，不说明「没有写」——
  //   生产代码一旦把 appendFileSync 包进 try/catch（或改写到另一个可写落点），ENOENT 不再出现，
  //   而 summary 其实已经被追加，那句断言照样绿。这里把落点换成**可写且可观测**的路径（同一条按 pid
  //   唯一的模板）：跑完文件不存在 = 确实没写；被创建 = 写了（此时 1MiB 摘要上限迟早被撞穿）。
  assert.ok(!fs.existsSync(ciSummaryChild),
    `夹具前提：${ciSummaryChild} 不应预先存在（它存在就让「没有写入」这条断言恒真）`)
  const childNoSummary = runEntry({
    SKIP_SUITES: skipAllButOne,
    GITHUB_STEP_SUMMARY: ciSummaryChild,
    XBK_MUTATION_CHILD: '1'
  })
  assert.strictEqual(childNoSummary.status, 0, childNoSummary.stderr || childNoSummary.stdout)
  assert.ok(!fs.existsSync(ciSummaryChild),
    `XBK_MUTATION_CHILD=1 时必须**没有发生写入**（不是「没报错」而是「文件不存在」）：${ciSummaryChild} 被创建 ⇒ ` +
    '变异评估的每个子进程都会重复 append 整张表，几百次即撞 1MiB 的 job summary 上限')

  // 3e 输出超限（ENOBUFS）必须标注为「输出超限」而不是普通测试失败：
  //    XBK_UNIT_MAX_BUFFER 仅测试注入；留一个必输出内容的套件、把上限压到 1 字节
  const overflow = runEntry({
    SKIP_SUITES: skipAllButOne,
    GITHUB_STEP_SUMMARY: ciSummaryOverflowPath,
    XBK_UNIT_MAX_BUFFER: '1'
  })
  assert.notStrictEqual(overflow.status, 0, '输出超过 maxBuffer 的套件应判定失败')
  assert.match(overflow.stdout, /::error title=输出超限/, '失败原因必须标注为输出超限（非测试失败）')

  // 3f 零套件必须非 0（UT-01 守卫回归）：SKIP_SUITES 覆盖全部单元套件时，修复前入口报
  //    「共 0 个套件 / 全部通过 🎉」并 exit 0，连本套件（唯一的 SKIP_SUITES 对账守护）都会被同一变量
  //    一起跳过而无人告警——这正是门禁整步假绿的形态，必须固定为失败。
  const zero = runEntry({ SKIP_SUITES: skipAll })
  assert.notStrictEqual(zero.status, 0, 'SKIP_SUITES 过滤后为空必须非 0 退出（零套件不等于通过）')
  assert.match(zero.stderr, /没有可执行的单元套件/, '错误应点名「过滤后没有可执行的单元套件」')
  assert.ok(!/全部通过/.test(zero.stdout), '零套件时不得输出「全部通过」')
} finally {
  // 只删**本进程自己的**落点（并发 worker 的落点文件名不同，互不可见）——清理不漏、也不误删别人
  fs.rmSync(ciSummaryCheckPath, { force: true })
  fs.rmSync(ciSummaryOverflowPath, { force: true })
  fs.rmSync(ciSummaryChild, { force: true }) // 回归时（写入发生）也不留残渣
}

// ── 3b-并发回归：共享落点的并发争抢必须被结构性排除（PR #158 的靶向锁）──────────────
// 真并发：1 个编排进程同时拉起 4 个 hammer 进程，各自用**上面同一份唯一化模板** + 自己的 pid 展开落点，
// 循环做「写 → 立即读回 → 删」（与本段 3b/finally 同构，只是轮次更多、窗口被抖动放大）：
//   · 唯一化在位 ⇒ 每条路径只属于一个进程，读回必然拿到自己写的内容（确定性绿，与调度无关）；
//   · 唯一化被去掉（模板退回共享路径）⇒ 4 个进程写/删同一条路径，读回撞上兄弟进程的删除 ⇒
//     ENOENT / 内容被覆盖（靶向回退实测真红；与 CI 在 C=8 下的残余假杀同一成因）。
// 不能用「同一进程内两份并发实例」：本套件是同步脚本、Node 单线程，同进程内做不出真并发；故用真实子进程。
{
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-ci-summary-probe-'))
  try {
    const hammer = [
      "'use strict'",
      "const fs = require('node:fs')",
      'const spec = JSON.parse(process.env.XBK_CI_SUMMARY_PROBE)',
      "const file = spec.template.replace('<stem>', spec.stem).replace('<pid>', String(process.pid))",
      'let failures = 0',
      'for (let i = 0; i < spec.rounds; i++) {',
      '  fs.writeFileSync(file, "pid=" + process.pid + " round=" + i + "\\n") // ← 3b：写 summary',
      '  // 抖动（相位按 pid 错开）：把「写完→读回」的窗口撑开，好让兄弟进程的删除/覆盖落进来',
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (i * 7 + (process.pid % 5)) % spec.jitterMs)',
      '  try {',
      "    const back = fs.readFileSync(file, 'utf8') // ← 3b：立即读回（共享路径下这里就是 ENOENT 现场）",
      '    if (!back.startsWith("pid=" + process.pid + " ")) throw new Error("summary 被兄弟进程覆盖: " + back.trim())',
      '  } catch (e) {',
      '    failures++',
      '    if (failures === 1) console.error("[probe pid=" + process.pid + " round=" + i + "] " + (e.code || "ERR") + " " + e.message)',
      '  }',
      '  fs.rmSync(file, { force: true }) // ← finally：删自己的落点',
      '}',
      'process.exit(failures === 0 ? 0 : 1)',
      ''
    ].join('\n')
    fs.writeFileSync(path.join(probeDir, 'hammer.js'), hammer)
    // 编排进程：同时拉起 4 个 hammer 并聚合退出码（本套件是同步脚本、无 top-level await，故由被 spawn 的
    // 编排进程聚合）。hammer 走 process.execPath + 继承 env，与本文件其它 spawn 同口径。
    const runner = [
      "'use strict'",
      "const { spawn } = require('node:child_process')",
      'const procs = Number(process.env.XBK_CI_SUMMARY_PROCS) || 4',
      "let left = procs, failed = 0, firstErr = ''",
      'for (let k = 0; k < procs; k++) {',
      "  const p = spawn(process.execPath, [process.argv[1]], { stdio: ['ignore', 'ignore', 'pipe'] })",
      "  let err = ''",
      "  p.stderr.on('data', d => { err += d })",
      '  p.on("exit", (code, signal) => {',
      '    if (code !== 0) { failed++; if (!firstErr) firstErr = err.trim() || ("exit=" + code + " signal=" + signal) }',
      '    if (--left === 0) { if (firstErr) console.error(firstErr); process.exit(failed === 0 ? 0 : 1) }',
      '  })',
      '  p.on("error", e => { failed++; if (!firstErr) firstErr = e.message; if (--left === 0) process.exit(1) })',
      '}',
      ''
    ].join('\n')
    // rounds/jitter 取「回退必红、在位必绿」的最小成本档：本机实测共享路径下 5/5 真红（内容被覆盖或 ENOENT），
    // 唯一路径下恒绿；成本主要是 4 个子进程的 node 启动，与轮次基本无关，故不放大轮次（stryker 逐变异体都跑本套件）。
    const spec = JSON.stringify({ template: CI_SUMMARY_PATH_TEMPLATE, stem: '.ci-summary-check', rounds: SUMMARY_RACE_ROUNDS, jitterMs: SUMMARY_RACE_JITTER_MS })
    const probeRun = spawnSync(process.execPath, ['-e', runner, path.join(probeDir, 'hammer.js')], {
      encoding: 'utf8',
      cwd: __dirname,
      env: { ...baseEnv, XBK_CI_SUMMARY_PROBE: spec, XBK_CI_SUMMARY_PROCS: '4' }
    })
    assert.ok(!probeRun.error, `并发探针未能启动: ${probeRun.error && probeRun.error.message}`)
    assert.strictEqual(probeRun.status, 0,
      '多个并发进程在 summary 落点上发生争抢：落点必须按进程唯一。共享路径下的三种现场都算红——' +
      '① 读回 ENOENT（兄弟进程删了它，CI 的原始假杀形态）；② 内容被兄弟进程覆盖；③ 读回时撞上并发 unlink ' +
      '而崩（Node/libuv 在 ReadFileUtf8 上 abort，退出码非 0）\n' +
      `${probeRun.stderr || probeRun.stdout}`)
    assert.ok(!/ENOENT/.test(probeRun.stderr || ''), '并发争抢的现场证据里不得出现 ENOENT')
    console.log('✅ 并发隔离：4 进程 × 10 轮「写→读回→删」，0 争抢（落点模板 ' + CI_SUMMARY_PATH_TEMPLATE + '）')
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true })
  }
  // 唯一性 + 静态双保险：真实落点必须带本进程 pid；固定共享字面量不得再出现（回退即红）。
  assert.ok(ciSummaryCheckPath.includes(`.p${process.pid}.md`) && ciSummaryOverflowPath.includes(`.p${process.pid}.md`),
    'summary 落点必须带 `.p<pid>.md` 唯一后缀（不带 = 退回共享路径 = 并发 worker 互相删读 ⇒ ENOENT 假 Killed）')
  assert.notStrictEqual(ciSummaryCheckPath, ciSummaryOverflowPath, '同进程内两个落点也必须互不相同')
  assert.ok(ciSummaryCheckPath !== ciSummaryPath(process.pid + 1, '.ci-summary-check'),
    '落点必须随 pid 变化（把 pid 从模板里去掉会让这条断言与并发探针同时红）')
  {
    const selfSrc = fs.readFileSync(__filename, 'utf8')
    // 拼出来而不是写字面量：否则「禁止的固定路径」会把自己所在的这一行判成违规（假红）
    const fixedPaths = ['reports/.ci-summary-check', 'reports/.ci-summary-overflow'].map(p => p + '.md')
    fixedPaths.push('reports/.ci-missing-dir' + '/')
    for (const fixed of fixedPaths) {
      assert.ok(!selfSrc.includes(fixed),
        `summary 落点不得退回固定共享路径 \`${fixed}\`：Stryker 一个 run 只建一个沙箱、--concurrency 8 时 ` +
        '8 个 worker 共用同一份 cwd，固定路径会被并发删读 ⇒ ENOENT 假 Killed')
    }
  }
}

// 3g run_tests.js 的零套件守卫（RT-01）、失败原因诊断（RT-02）与每套件超时（RT-03）回归：该入口全量跑
//    41 个套件（含网络/常驻），不能直接驱动；故在临时目录里搭一个最小沙箱（桩 test_suites.js + 桩
//    scripts/check-deps.js + 桩套件），只复制入口自身——与 test_run_mutation_internal.js 的
//    copyProject 手法同源。
function makeRunTestsSandbox (suites, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-run-tests-'))
  fs.copyFileSync(path.join(__dirname, 'run_tests.js'), path.join(dir, 'run_tests.js'))
  fs.mkdirSync(path.join(dir, 'scripts'))
  fs.writeFileSync(path.join(dir, 'scripts', 'check-deps.js'), 'module.exports = { checkDependencies: () => true }\n')
  // v3.435：入口的公共层（显示宽度 / 套件 env / 正整数 env / 进程组杀伤 / 主机干净度 guard 加载）
  // 收敛到 scripts/test-harness.js —— 夹具复制了入口就必须同时复制它的依赖（与 check-deps.js 同理）。
  // 不复制 scripts/check-host-clean.js 与 scripts/test-env-isolation.js：那两条「响亮跳过 / 内联回退」
  // 分支正是本夹具要覆盖的最小工作树形态。
  fs.copyFileSync(path.join(__dirname, 'scripts', 'test-harness.js'), path.join(dir, 'scripts', 'test-harness.js'))
  fs.writeFileSync(path.join(dir, 'test_suites.js'), `module.exports = { SUITES: ${JSON.stringify(suites)} }\n`)
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body)
  return dir
}
function runRunTestsIn (dir, env = {}, extra = {}) {
  return spawnSync(process.execPath, [path.join(dir, 'run_tests.js')], {
    encoding: 'utf8',
    cwd: dir,
    env: { ...process.env, ...env },
    ...extra
  })
}
// 汇总行 ↔ run_mutation.js 解析口径的跨文件契约（UT-07），3g2 与 3h 共用同一解析实现
// （不另写一份正则，避免测试与生产口径漂移）。
const { extractTestSummary } = require('./run_mutation')

// 3g1 空注册表（SUITES=[]）必须非 0：修复前 allOk 初值 true → 「全部通过 🎉」并 exit 0（门禁假绿）
const emptyDir = makeRunTestsSandbox([])
try {
  const empty = runRunTestsIn(emptyDir)
  assert.notStrictEqual(empty.status, 0, 'SUITES 为空必须非 0 退出（零套件不等于通过）')
  assert.match(empty.stderr, /SUITES 为空/, '错误应点名 SUITES 为空')
  assert.ok(!/全部通过/.test(empty.stdout), 'SUITES 为空时不得输出「全部通过 🎉」')
} finally {
  fs.rmSync(emptyDir, { recursive: true, force: true })
}

// 3g2 失败原因必须落到输出（RT-02）：静默非零（exit 7）与被信号杀死（SIGKILL）在修复前都只有一行
//     「❌ … 失败」，两者无法区分；现要求 status / signal 进输出。
const diagDir = makeRunTestsSandbox(
  [
    { name: '静默非零', file: 'test_stub_exit7.js', desc: '不输出即 exit 7' },
    { name: '信号击杀', file: 'test_stub_sigkill.js', desc: '被 SIGKILL 杀死' }
  ],
  {
    'test_stub_exit7.js': 'process.exit(7)\n',
    'test_stub_sigkill.js': "process.kill(process.pid, 'SIGKILL')\n"
  }
)
try {
  const diag = runRunTestsIn(diagDir)
  assert.notStrictEqual(diag.status, 0, '失败套件必须非 0 退出')
  assert.match(diag.stdout, /status=7/, '静默非零退出（exit 7）必须把退出码打进输出')
  assert.match(diag.stdout, /signal=SIGKILL/, '被信号杀死的套件必须把 signal 打进输出')
  // RT-02/UT-07 同源锁定：run_tests.js 的汇总行也必须带「K 通过, M 失败, 共 N」三数字，
  // 否则 extractTestSummary 会命中更早的内层行（此沙箱里没有诱饵，修复前返回空数组）。
  assert.deepStrictEqual(extractTestSummary(diag.stdout), ['0', '2', '2'],
    'run_tests.js 汇总行必须被 extractTestSummary 识别（0 通过, 2 失败, 共 2）')
} finally {
  fs.rmSync(diagDir, { recursive: true, force: true })
}

// 3g3 每套件硬超时（RT-03）：套件挂死（死循环/等待不会到来的输入）时 execFileSync 永不返回，
//     入口既不汇总也不退出——CI 只能等作业级超时且没有红测定位。现要求入口按 XBK_TEST_TIMEOUT
//     强杀（killSignal=SIGKILL）并以失败收尾，且失败输出点名「超过每套件上限」（与断言红区分）。
//     测试侧仍加 30s spawnSync 兜底：修复被回退（无超时）时子进程会永久挂住，必须让本断言失败
//     而不是把整套件挂到作业级超时。
const hangDir = makeRunTestsSandbox(
  [{ name: '挂死套件', file: 'test_stub_hang.js', desc: '死循环永不退出' }],
  { 'test_stub_hang.js': 'while (true) {}\n' }
)
try {
  const t0 = Date.now()
  const hang = runRunTestsIn(hangDir, { XBK_TEST_TIMEOUT: String(HANG_SUITE_TIMEOUT_MS) }, { timeout: SPAWN_BAILOUT_MS })
  const elapsed = Date.now() - t0
  assert.strictEqual(hang.signal, null,
    '入口必须自行结束：被测试侧 30s 兜底杀掉（signal 非 null）说明每套件超时失效，入口仍在永久阻塞')
  assert.notStrictEqual(hang.status, 0, '挂死套件必须让入口以非 0 退出（零假绿）')
  assert.match(hang.stdout, /超过每套件上限 300ms 已强杀/, '失败输出必须点名每套件超时（与断言红区分）')
  assert.ok(elapsed < ENTRY_CONVERGE_BUDGET_MS, `入口应在每套件上限后很快结束（实测 ${elapsed}ms）`)
} finally {
  fs.rmSync(hangDir, { recursive: true, force: true })
}

// 3g4 每套件超时后的「整组杀伤」（F6）：3g3 只保证入口自身收敛，不保证套件派生的后代也停下。
//     桩套件 fork 一个继承 fd1 的孙进程（与 test_app_p.js 的并行调度同形：非 detached、stdio 继承 fd1），
//     自身挂死触发每套件超时。修复前只 kill 直接子进程 → 孙进程存活并继续持有继承的 stdout/stderr：
//     入口虽已退出，孤儿仍在跑（占 CPU / 端口 / 临时目录，污染后续套件），且**以管道捕获本入口**的调用方
//     （CI runner 收输出、spawnSync('pipe')、其它入口以 stdio:'pipe' 拉起）要等这个孤儿退出才拿到 close
//     ——实测父进程被拖到 30s 兜底才返回。故断言：入口退出后心跳文件不再增长（后代已被整组 SIGKILL 清掉）。
//     本用例把入口的 stdout/stderr 接到**真实文件**而不是管道，原因有二：① 管道会被孤儿持有，本用例在
//     修复前会挂到测试侧兜底超时（那是同一 bug 的另一个症状，但断言会退化成「超时」而非可读的失败）；
//     ② 文件 fd 仍如实复现「孙进程持有继承的 fd1」这一前提。
const treeDir = makeRunTestsSandbox(
  [{ name: '挂死套件（带孙进程）', file: 'test_stub_tree.js', desc: 'fork 继承 fd1 的孙进程后自身挂死' }],
  {
    'test_stub_tree.js': [
      "const { fork } = require('child_process')",
      "const path = require('path')",
      "fork(path.join(__dirname, 'stub_heartbeat.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })",
      'setInterval(() => {}, 1000)',
      // 有界自杀（v3.283 纵深防御）：正常路径由 run_unit_tests 的整组 SIGKILL 收口（F6）；但若有人从
      // 外面 kill -9 掉入口进程（本机 job_kill/timeout 就是这么把桩留成孤儿的），孙进程会被 reparent
      // 到 1 并**永久**每 50ms 写盘，实测能把 test_filter 的 300ms 墙钟基准拖到 878ms。90s 上限远大于
      // 本用例的观察窗（入口退出后只看数秒），不会掩盖「心跳未停」的真失败。
      'setTimeout(() => process.exit(0), 90000).unref()',
      ''
    ].join('\n'),
    'stub_heartbeat.js': [
      "const fs = require('fs')",
      "const path = require('path')",
      "const out = path.join(__dirname, 'heartbeat.txt')",
      "fs.writeFileSync(out, String(process.pid) + '\\n')",
      // 每拍带时间戳（C4-019）：心跳文件因此成为「退出前是否在增长」的**正向对照**证据来源——
      // 只比较退出前后的大小，区分不出「被整组杀掉」与「这个孙进程从头到尾没写过一拍」。
      `setInterval(() => fs.appendFileSync(out, 'X' + Date.now() + '\\n'), ${HEARTBEAT_INTERVAL_MS})`,
      // 同上：孙进程自己也得有上限，否则父进程被外部杀掉后它无人可杀（ppid===1 后 killTree 到不了它）
      'setTimeout(() => process.exit(0), 90000).unref()',
      ''
    ].join('\n')
  }
)
const treeOutPath = path.join(treeDir, 'entry.stdout.txt')
// CodeQL js/file-system-race（本仓库的**必需检查**）：同一条路径上「先 open（check）… 再按路径操作（use）」
// 是 check-then-use —— 检查与使用之间该路径可被换成另一个对象。该查询的 use 集合显式含 open/openSync 本身
// （见 codeql 查询 FileSystemRace.ql 的 FileUse：readFile(Sync)/writeFile(Sync)/appendFile(Sync)/open(Sync)），
// 所以「关掉写端后再 openSync(path,'r') 按路径二次打开、然后按新 fd 读」仍构成同一对（只是告警位置前移），
// 唯一清得掉判据的形态是：**全流程对这条路径只有一次按路径的访问**。故一次 open 用 'w+'（读写的同一个 fd）：
// 子进程继承的 fd1 仍是**真实文件**（3g4 的「孙进程持有继承 fd1」前提不变），之后只对 fd 做 fstatSync/readSync
// ——与 scripts/mutation-json.js 的「一次 open + 只对 fd 判定与读取」同口径。
const treeOutFd = fs.openSync(treeOutPath, 'w+')
const treeErrFd = fs.openSync(path.join(treeDir, 'entry.stderr.txt'), 'w')
let treePid = 0
try {
  let tree
  let treeOut
  const t0 = Date.now()
  try {
    tree = runRunTestsIn(treeDir, { XBK_TEST_TIMEOUT: String(TREE_SUITE_TIMEOUT_MS) }, { timeout: SPAWN_BAILOUT_MS, stdio: ['ignore', treeOutFd, treeErrFd] })
  } finally {
    // 子进程已退出且不再写：先按 fd 取真实大小，再从**位置 0** 显式读回。位置必须显式给 0——子进程继承的是
    // 同一个打开文件描述（dup），写完共享偏移停在 EOF，readFileSync(fd) 会从当前位置读回空串（本机实测）。
    // 分配量由 fstat 观测值决定、按 fd 有界读取，与 xbk_storage.js 的 readFdRange / scripts/mutation-json.js
    // 同口径；写入方已全部退出，读到的就是完整输出（断言语义不变）。
    try {
      const treeOutSize = fs.fstatSync(treeOutFd).size
      const treeOutBuf = Buffer.allocUnsafe(treeOutSize)
      let treeOutRead = 0
      while (treeOutRead < treeOutSize) {
        const n = fs.readSync(treeOutFd, treeOutBuf, treeOutRead, treeOutSize - treeOutRead, treeOutRead)
        if (n <= 0) break
        treeOutRead += n
      }
      treeOut = treeOutBuf.subarray(0, treeOutRead).toString('utf8')
    } finally {
      fs.closeSync(treeOutFd)
      fs.closeSync(treeErrFd)
    }
  }
  const elapsed = Date.now() - t0
  assert.strictEqual(tree.signal, null,
    `入口必须自行结束（被测试侧 30s 兜底杀掉说明入口未收敛，实测 ${elapsed}ms）`)
  assert.notStrictEqual(tree.status, 0, '超时的套件必须让入口以非 0 退出（fail-closed 语义不变）')
  assert.deepStrictEqual(extractTestSummary(treeOut), ['0', '1', '1'],
    '超时仍按失败结算：汇总三数字应与修复前一致（0 通过, 1 失败, 共 1）')
  assert.match(treeOut, /超过每套件上限 1500ms 已强杀/, '失败输出必须仍点名每套件超时（RT-03 口径不变）')
  const hb = path.join(treeDir, 'heartbeat.txt')
  const hbLines = fs.readFileSync(hb, 'utf8').split('\n')
  treePid = Number(hbLines[0])
  assert.ok(Number.isInteger(treePid) && treePid > 0, '孙进程应已写出自己的 pid（夹具自身生效的前提）')
  // 正向对照（C4-019）：先证明孙进程在入口退出**前**确实在持续写盘（首拍 → 末拍跨 ≥300ms），再断言退出后停住。
  // 只有后半句时，「孙进程 fork 后立刻死」或「setInterval 从未生效」同样会绿——那不是「整组杀伤生效」的证据。
  const hbTicks = hbLines.slice(1).filter(line => /^X\d+$/.test(line)).map(line => Number(line.slice(1)))
  assert.ok(hbTicks.length >= 2, `夹具前提：孙进程必须真的在写心跳（实得 ${hbTicks.length} 拍时间戳）`)
  assert.ok(hbTicks[hbTicks.length - 1] - hbTicks[0] >= 300,
    `孙进程心跳必须在入口退出前持续增长（首拍 ${hbTicks[0]} → 末拍 ${hbTicks[hbTicks.length - 1]}，跨 ` +
    `${hbTicks[hbTicks.length - 1] - hbTicks[0]}ms < 300ms）：否则「退出后不涨」可能只是它从未写过`)
  const sizeAfterExit = fs.statSync(hb).size
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HEARTBEAT_OBSERVE_MS)
  const sizeLater = fs.statSync(hb).size
  assert.strictEqual(sizeLater, sizeAfterExit,
    `入口退出后孙进程仍在写心跳（${sizeAfterExit} → ${sizeLater} 字节）：每套件超时只杀了直接子进程，孤儿后代存活（F6）`)
  console.log(`✅ 每套件超时的整组杀伤：入口 ${elapsed}ms 收敛，退出后孙进程（pid ${treePid}）心跳停在 ${sizeAfterExit} 字节`)
} finally {
  // 孙进程若仍存活（修复被回退时）必须由本用例清掉，否则会污染后续套件与整轮测试
  if (treePid > 0) {
    try { process.kill(treePid, 'SIGKILL') } catch (e) { /* 已随进程组退出（ESRCH）：正常路径 */ }
  }
  fs.rmSync(treeDir, { recursive: true, force: true })
}

// 3g5 TAP 适配层的投递契约（C10-007）：`say()` 曾以「任一 fd 写成功」为投递成功——被测文件
//     closeSync(1) 后 TAP 点静默改投 stderr，于是 **stdout 为空、退出码仍为 0**，tap-parser 对空流判
//     {ok:true, skipReason:'no tests found'} ⇒ 变异体静默 Survived（假绿，正是 AGENTS.md「TAP 档已知限制」
//     ② 那条通道）。现在只有 fd 1 投递成功才算成功，失败则 stderr 留证 + 非零退出（tap-runner 会记
//     RuntimeError ⇒ 响亮）。探针必须用 stdio:'pipe' 拉起子进程：Unix 下那是 socketpair（与 tap-runner
//     同形），`/proc/self/fd/1` 打不开 ⇒ TAP_FD 恒为 1；若改用 shell 重定向到普通文件，dup 会真的成功、
//     关掉 fd 1 后仍能写，探针就失效了（实测：普通文件下旧 shim 也 exit 0 且 stdout 有 TAP 点）。
const shimProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-tap-shim-'))
try {
  fs.mkdirSync(path.join(shimProbeDir, 'scripts'))
  fs.copyFileSync(path.join(__dirname, 'scripts', 'tap-shim.js'), path.join(shimProbeDir, 'scripts', 'tap-shim.js'))
  fs.copyFileSync(path.join(__dirname, 'scripts', 'tap-shim-cov.js'), path.join(shimProbeDir, 'scripts', 'tap-shim-cov.js'))
  fs.writeFileSync(path.join(shimProbeDir, 'test_suites.js'),
    "module.exports = { SUITES: [{ name: 'TAP 探针', file: 'test_stub_tap_probe.js', desc: '只用于 shim 契约' }] }\n")
  const shimProbeFile = path.join(shimProbeDir, 'test_stub_tap_probe.js')
  // C10-008：TAP 点记录通道的探针路径（工作流里由 XBK_TAP_POINTS_LOG 注入；探针按同一口径注入）
  const shimPointsLog = path.join(shimProbeDir, 'tap-points.jsonl')
  const readShimRecords = () => (fs.existsSync(shimPointsLog)
    ? fs.readFileSync(shimPointsLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [])
  const runShimProbe = (body, extraEnv) => {
    fs.writeFileSync(shimProbeFile, body)
    const env = { ...baseEnv }
    delete env.SKIP_SUITES // 跳过集合会改写 TAP 点（# SKIP），本探针要的是正常路径
    // dry run 标志 + 记录路径都按 tap-runner / mutation.yml 的真实注入方式给（STRYKER_DRY_RUN 见
    // tap-runner 的 dist/src/setup/env.cjs：hook.cjs 就是按它区分 dry run 与变异体跑的）
    env.STRYKER_DRY_RUN = 'true'
    env.XBK_TAP_POINTS_LOG = shimPointsLog
    delete env.XBK_TAP_FILE_TIMEOUT_MS // 默认关闭看门狗（本地）；用例自己按需注入
    Object.assign(env, extraEnv || {})
    fs.rmSync(shimPointsLog, { force: true })
    return spawnSync(process.execPath, ['-r', path.join(shimProbeDir, 'scripts', 'tap-shim.js'), shimProbeFile],
      { cwd: shimProbeDir, encoding: 'utf8', env, killSignal: 'SIGKILL', timeout: 30000 })
  }
  // 对照 1：被测文件正常退出 ⇒ TAP 点必须落在 stdout、退出码 0（证明探针夹具本身是有效的）
  const shimOk = runShimProbe('process.exit(0)\n')
  assert.strictEqual(shimOk.status, 0, `对照：正常退出应 exit 0：${shimOk.stderr}`)
  assert.match(shimOk.stdout, /^ok 1 - test_stub_tap_probe\.js$/m, '对照：TAP 点必须投递到 stdout')
  assert.match(shimOk.stdout, /^1\.\.1$/m, '对照：plan 行必须投递到 stdout')
  // C2 回归：这一跑**没有** stryker coverage JSON（hook 未预加载）⇒ 注解必须静默跳过。
  //   去掉 existsSync 之后，存在性只能由**这次读自己的 ENOENT** 判定；漏掉那条分支就会落进外层
  //   catch，在 stderr 打出「tapPoints 未能写进 coverage JSON」——把「hook 没产出」误报成注解失败
  //   （C2 修复前的形态不是误报，而是 check-then-use；这条回归锁的是修完之后的语义不变）。
  //   两条断言各守一半：a) 不得有那条误报；b) 不得凭空创建 stryker-output-*.json（注解只改**已产出**的文件）。
  assert.doesNotMatch(shimOk.stderr, /tapPoints 未能写进 coverage JSON/,
    `无 coverage JSON 时必须静默跳过注解（ENOENT 是正常路径），实际 stderr：${JSON.stringify(shimOk.stderr)}`)
  assert.deepStrictEqual(fs.readdirSync(shimProbeDir).filter(f => f.startsWith('stryker-output-')), [],
    '无 coverage JSON 时不得凭空创建 stryker-output-*.json（注解只改 hook 已产出的那份）')
  // C10-008：成功投递的点数必须落成记录（mutation.yml 的空流判据只有这一条数据来源）
  {
    const recs = readShimRecords()
    assert.deepStrictEqual(recs, [{ file: 'test_stub_tap_probe.js', points: 1, exit: 0 }],
      `成功投递 1 个 TAP 点时必须记 1 条 points=1 的记录（实得 ${JSON.stringify(recs)}）：没有记录 ⇒ 摘要按 0 点判、整段假红`)
  }
  // 对照 2：被测文件非 0 退出 ⇒ not ok 点（README 契约：非 0 退出必须伴随失败测试点）
  const shimFail = runShimProbe('process.exit(3)\n')
  assert.strictEqual(shimFail.status, 3, '对照：被测文件退出码应被原样带出')
  assert.match(shimFail.stdout, /^not ok 1 - test_stub_tap_probe\.js # exit code 3$/m, '对照：非 0 退出必须投 not ok')
  {
    const recs = readShimRecords()
    assert.deepStrictEqual(recs, [{ file: 'test_stub_tap_probe.js', points: 1, exit: 3 }],
      `not ok 也是**已投递**的点（不能算空流），且记录必须带真实退出码：${JSON.stringify(recs)}`)
  }
  // 对照 3（C10-008 的落盘通道）：coverage JSON 已由 stryker 的 hook 产出时，shim 必须把 tapPoints
  //     写进去，且**不得动** tap-runner 真正读取的 hitCount/mutantCoverage（只加一个键）。
  {
    const shimAnnotate = runShimProbe(
      "const fs = require('node:fs')\n" +
      "fs.writeFileSync('child.pid', String(process.pid))\n" +
      "fs.writeFileSync('stryker-output-' + process.pid + '.json', JSON.stringify({ hitCount: 7, mutantCoverage: { static: { 'xbk_utils.js': { 0: 1 } } } }))\n")
    assert.strictEqual(shimAnnotate.status, 0, `对照：注解路径不得影响退出码：${shimAnnotate.stderr}`)
    const pid = fs.readFileSync(path.join(shimProbeDir, 'child.pid'), 'utf8').trim()
    const coveragePath = path.join(shimProbeDir, 'stryker-output-' + pid + '.json')
    const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'))
    assert.strictEqual(coverage.tapPoints, 1, 'coverage JSON 必须带上本进程成功投递的 TAP 点数（tapPoints=1）')
    assert.strictEqual(coverage.hitCount, 7, '注解不得改动 hitCount（tap-runner 的判据字段之一）')
    assert.deepStrictEqual(coverage.mutantCoverage, { static: { 'xbk_utils.js': { 0: 1 } } },
      '注解不得改动 mutantCoverage（tap-runner 的另一个判据字段）')
    fs.rmSync(coveragePath, { force: true })
    fs.rmSync(path.join(shimProbeDir, 'child.pid'), { force: true })
  }
  // 靶向反例：fd 1 被关掉（＝storage 段 closeSync(1) 变异体的形态）⇒ 投递必然失败
  const shimClosed = runShimProbe("require('node:fs').closeSync(1)\nprocess.exit(0)\n")
  assert.strictEqual(shimClosed.stdout, '',
    '前提：fd 1 关掉后 stdout 一个字节都写不出去（本用例的靶向落差就建立在这上面）')
  assert.notStrictEqual(shimClosed.status, 0,
    'TAP 点投递失败时必须以非 0 退出：退出码 0 + 空 stdout 会被 tap-parser 判 ok:true ⇒ 变异体静默 Survived（C10-007）')
  assert.match(shimClosed.stderr, /tap-shim: TAP 点无法投递到 stdout/,
    `投递失败必须在 stderr 留证（可诊断），实际 stderr：${JSON.stringify(shimClosed.stderr)}`)
  // C10-008 的落盘侧反例：投递失败时记录必须是 points=0（真实退出码非 0），
  // 这样「本段有几个 TAP 点」这件事在 shim 侧就不会自欺——旧判据（报告 tests 条数）在这里完全看不见。
  {
    const recs = readShimRecords()
    assert.strictEqual(recs.length, 1, `投递失败也必须留 1 条记录（否则摘要无法区分「没跑」与「跑空」）：${JSON.stringify(recs)}`)
    assert.strictEqual(recs[0].points, 0, `fd 1 关掉 ⇒ 成功投递 0 个点，记录必须是 0：${JSON.stringify(recs)}`)
    assert.notStrictEqual(recs[0].exit, 0, `记录必须带真实非 0 退出码（不是 process.exit(0) 的入参 0）：${JSON.stringify(recs)}`)
    // coverage JSON 注解也必须写 0（同一进程里两处口径一致）
    const shimClosedCoverage = runShimProbe(
      "const fs = require('node:fs')\n" +
      "fs.writeFileSync('child.pid', String(process.pid))\n" +
      "fs.writeFileSync('stryker-output-' + process.pid + '.json', JSON.stringify({ mutantCoverage: {} }))\n" +
      'fs.closeSync(1)\nprocess.exit(0)\n')
    assert.notStrictEqual(shimClosedCoverage.status, 0, '前提：fd 1 关掉后 shim 必须以非 0 退出')
    const closedPid = fs.readFileSync(path.join(shimProbeDir, 'child.pid'), 'utf8').trim()
    const closedCoveragePath = path.join(shimProbeDir, 'stryker-output-' + closedPid + '.json')
    assert.strictEqual(JSON.parse(fs.readFileSync(closedCoveragePath, 'utf8')).tapPoints, 0,
      '投递失败时 coverage JSON 的 tapPoints 必须是 0（摘要据此判红）')
    fs.rmSync(closedCoveragePath, { force: true })
    fs.rmSync(path.join(shimProbeDir, 'child.pid'), { force: true })
  }
  // 看门狗（XBK_TAP_FILE_TIMEOUT_MS）：同步死循环（比如 `i++` → `i--` 的变异体）主线程 setTimeout 永远
  // 不触发 ⇒ 必须由 Worker 线程写 `not ok` 再 SIGKILL。判据：进程被信号杀死、stdout 有可解析的失败
  // TAP 点与 plan（tap-runner 记该文件失败/Killed，而不是空等到 timeoutMS 后 RuntimeError）。
  {
    const timedOutBody = "const fs = require('node:fs')\n" +
      "fs.writeFileSync('child.pid', String(process.pid))\n" +
      'while (true) {}\n'
    const shimTimedOut = runShimProbe(timedOutBody, { XBK_TAP_FILE_TIMEOUT_MS: '400' })
    assert.strictEqual(shimTimedOut.signal, 'SIGKILL',
      `看门狗必须在超时后 SIGKILL 整个进程（signal=${shimTimedOut.signal}，status=${shimTimedOut.status}，` +
      `stderr=${JSON.stringify(shimTimedOut.stderr)}）：否则同步死循环会挂满 timeoutMS`)
    assert.match(shimTimedOut.stdout, /^TAP version 13$/m, '超时也必须产出合法 TAP 流')
    assert.match(shimTimedOut.stdout, /^not ok 1 - test_stub_tap_probe\.js # TAP file timeout after 400ms$/m,
      '超时必须投递 not ok 点（tap-runner 才会把该文件记成失败/Killed，而非空流假绿或 RuntimeError）')
    assert.match(shimTimedOut.stdout, /^1\.\.1$/m, '超时 TAP 流必须带 plan(1..1)')
    // dry run payload 必须与 hook 的真实 schema 耦合：`mutantCoverage: {}`（否则 tap-runner 读到空/错形
    // 会判 DryRunStatus.Error ⇒ 整段 RuntimeError）；dry run 不写 hitCount。
    {
      const timedPid = fs.readFileSync(path.join(shimProbeDir, 'child.pid'), 'utf8').trim()
      const coverage = JSON.parse(fs.readFileSync(path.join(shimProbeDir, 'stryker-output-' + timedPid + '.json'), 'utf8'))
      assert.deepStrictEqual(coverage.mutantCoverage, {},
        '看门狗补写的 dry run coverage JSON 必须带 `mutantCoverage: {}`（hook schema；空 mutantCoverage 是诚实的）')
      assert.strictEqual('hitCount' in coverage, false, 'dry run 且未设 STRIKER_HIT_LIMIT 时不得凭空写 hitCount')
      fs.rmSync(path.join(shimProbeDir, 'stryker-output-' + timedPid + '.json'), { force: true })
    }
    // hitLimit 形态：设了 STRYKER_HIT_LIMIT 时必须写 `hitCount: 0`（不触发 determineHitLimitReached，
    // 该变异体按「测试失败」结算）且 hitLimit 数值与 env 一致。
    {
      const hitLimitProbe = runShimProbe(timedOutBody, { XBK_TAP_FILE_TIMEOUT_MS: '400', STRYKER_HIT_LIMIT: '3' })
      assert.strictEqual(hitLimitProbe.signal, 'SIGKILL', 'hitLimit 探针同样必须被看门狗杀死')
      const pid = fs.readFileSync(path.join(shimProbeDir, 'child.pid'), 'utf8').trim()
      const coverage = JSON.parse(fs.readFileSync(path.join(shimProbeDir, 'stryker-output-' + pid + '.json'), 'utf8'))
      assert.strictEqual(coverage.hitLimit, 3, '看门狗补写必须带 hitLimit（数值来自 STRYKER_HIT_LIMIT）')
      assert.strictEqual(coverage.hitCount, 0, '看门狗补写必须带 hitCount:0（0 ≤ hitLimit，不得误判为命中上限）')
      assert.deepStrictEqual(coverage.mutantCoverage, {}, 'hitLimit + dry run 时仍带 mutantCoverage 对象')
      fs.rmSync(path.join(shimProbeDir, 'stryker-output-' + pid + '.json'), { force: true })
    }
    // 看门狗开启 + 正常快文件：worker.unref() 必须不拖住事件循环（不能等满看门狗 ms 才退出）。
    {
      const t0 = Date.now()
      const shimFast = runShimProbe('setTimeout(() => process.exit(0), 50)\n', { XBK_TAP_FILE_TIMEOUT_MS: '60000' })
      const elapsed = Date.now() - t0
      assert.strictEqual(shimFast.status, 0, `看门狗开启时正常快文件仍必须 exit 0：${shimFast.stderr}`)
      assert.ok(elapsed < 10000, `worker.unref() 必须生效：正常文件不得被 60s 看门狗拖住（实测 ${elapsed}ms）`)
    }
    // 退出边界 race（must_fix）：hook 已写完 coverage JSON、主线程正在退出时看门狗到点——worker 必须
    // 看到可解析的 coverage JSON 后直接 return（不覆盖成空 mutantCoverage、不 SIGKILL）。
    {
      const raceBody = "const fs = require('node:fs')\n" +
        "fs.writeFileSync('child.pid', String(process.pid))\n" +
        "fs.writeFileSync('stryker-output-' + process.pid + '.json', JSON.stringify({ mutantCoverage: { keep: { 'a.js': { '1': 1 } } }, marker: 'hook' }))\n" +
        'setTimeout(() => process.exit(0), 1200)\n'
      const race = runShimProbe(raceBody, { XBK_TAP_FILE_TIMEOUT_MS: '400' })
      assert.strictEqual(race.signal, null,
        `看门狗到点时已有可解析 coverage JSON ⇒ 不得强杀（signal=${race.signal}）：否则正常退出变成假 RuntimeError`)
      assert.strictEqual(race.status, 0, `退出边界不得改写退出码：${race.stderr}`)
      const pid = fs.readFileSync(path.join(shimProbeDir, 'child.pid'), 'utf8').trim()
      const coverage = JSON.parse(fs.readFileSync(path.join(shimProbeDir, 'stryker-output-' + pid + '.json'), 'utf8'))
      assert.strictEqual(coverage.marker, 'hook', 'hook 已写的 coverage JSON 不得被看门狗覆盖')
      assert.deepStrictEqual(coverage.mutantCoverage, { keep: { 'a.js': { 1: 1 } } },
        '看门狗不得把已有 mutantCoverage 覆盖成 {}（否则 dry run 静默 NoCoverage）')
      fs.rmSync(path.join(shimProbeDir, 'stryker-output-' + pid + '.json'), { force: true })
    }
    // 默认关闭：不设 env 时正常退出（对照 1 已证明正常路径；这里再确认 env=0 不会误杀）
    const shimDisabled = runShimProbe('setTimeout(() => process.exit(0), 80)\n', { XBK_TAP_FILE_TIMEOUT_MS: '0' })
    assert.strictEqual(shimDisabled.status, 0, 'XBK_TAP_FILE_TIMEOUT_MS=0 必须关闭看门狗（本地默认）')
    // 内存线看门狗（C11-006）：死循环变异体若边循环边分配，V8 会在 600s 时间线之前先撞堆上限并
    // FATAL ERROR/SIGABRT（exit code null、不跑 exit 钩子、无 TAP 点 ⇒ tap-runner 记 RuntimeError；
    // run 51752097772 的 formatter 4 / failure-policy 1 / sendnotify-part2 2 即此形态，非时间线触发）。
    // Worker 每 50ms 看进程 RSS，越过 heap_size_limit − max(128MiB, 30%) 就按同一路径写 not ok + SIGKILL。
    {
      // 对照：小堆下正常快文件不得被内存线误杀（阈值在 heap_limit 之下而非固定绝对数）
      const smallHeapFast = runShimProbe('setTimeout(() => process.exit(0), 50)\n',
        { XBK_TAP_FILE_TIMEOUT_MS: '60000', NODE_OPTIONS: '--max-old-space-size=256' })
      assert.strictEqual(smallHeapFast.status, 0,
        `小堆（--max-old-space-size=256）下正常快文件不得被内存线误杀：signal=${smallHeapFast.signal}，stderr=${JSON.stringify(smallHeapFast.stderr)}`)
      const bombBody = "const fs = require('node:fs')\n" +
        "fs.writeFileSync('child.pid', String(process.pid))\n" +
        'const a = []\n' +
        'setInterval(() => { a.push(new Array(512 * 1024).fill(1)) }, 100)\n'
      // 时间线设 60s（> spawnSync 的 30s 上限）：内存线不生效时只会是 V8 OOM（code null）或超时失败
      const t0 = Date.now()
      const shimBomb = runShimProbe(bombBody, { XBK_TAP_FILE_TIMEOUT_MS: '60000', NODE_OPTIONS: '--max-old-space-size=256' })
      const elapsed = Date.now() - t0
      assert.strictEqual(shimBomb.signal, 'SIGKILL',
        `内存炸弹必须被内存线看门狗 SIGKILL（signal=${shimBomb.signal}，status=${shimBomb.status}，elapsed=${elapsed}ms）：` +
        'V8 自行撞堆上限是 SIGABRT（code null）⇒ tap-runner 记 RuntimeError')
      assert.match(shimBomb.stdout, /^TAP version 13$/m, '内存线也必须产出合法 TAP 流')
      assert.match(shimBomb.stdout,
        /^not ok 1 - test_stub_tap_probe\.js # TAP file memory limit reached \(rss \d+MB > \d+MB\)$/m,
        `内存线必须投递带标记的 not ok 点（守卫据它计入 watchdog）：stdout=${JSON.stringify(shimBomb.stdout)}`)
      assert.doesNotMatch(shimBomb.stdout, /TAP file timeout after/,
        '内存线不得冒充时间线超时（两条标记可区分）')
      assert.match(shimBomb.stdout, /^1\.\.1$/m, '内存线 TAP 流必须带 plan(1..1)')
      assert.ok(elapsed < 25000, `内存线必须在 60s 时间线之前触发（实测 ${elapsed}ms）`)
      {
        const bombPid = fs.readFileSync(path.join(shimProbeDir, 'child.pid'), 'utf8').trim()
        const coveragePath = path.join(shimProbeDir, 'stryker-output-' + bombPid + '.json')
        assert.ok(fs.existsSync(coveragePath),
          '内存线强杀同样不触发 hook exit ⇒ 必须补写 stryker-output-<pid>.json（否则 runFile 读它 ENOENT ⇒ RuntimeError）')
        const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'))
        assert.deepStrictEqual(coverage, { mutantCoverage: {} },
          '内存线补写的 dry run coverage JSON 必须与时间线同 schema（空 mutantCoverage 是诚实的）')
        fs.rmSync(coveragePath, { force: true })
      }
    }
  }
  // 看门狗 × 真 tap-runner 的端到端契约（C11-001）：runFile() 在子进程退出后**无条件**
  //   fs.readFile('stryker-output-<pid>.json')（tap-test-runner.js:113-116，随后 fs.rm）；该文件只由
  //   hook.cjs 的 exit 钩子写，SIGKILL 不触发 exit ⇒ 旧实现在超时后 ENOENT ⇒ run() 记 DryRunStatus.Error
  //   ⇒ 整段 RuntimeError，而不是「该测试文件失败 ⇒ 该变异体 Killed」。故断言：真 TapTestRunner.runFile()
  //   在 400ms 看门狗下必须**正常返回**（不抛错）且 testResult.status === TestStatus.Failed。
  {
    const tapRunnerUrl = require('node:url').pathToFileURL(
      path.join(__dirname, 'node_modules', '@stryker-mutator', 'tap-runner', 'dist', 'src', 'tap-test-runner.js')).href
    const e2eProbe = path.join(shimProbeDir, 'tap-e2e-probe.mjs')
    fs.writeFileSync(e2eProbe, [
      `import { TapTestRunner } from '${tapRunnerUrl}'`,
      "import path from 'node:path'",
      'const dir = process.argv[2]',
      'const shim = process.argv[3]',
      'process.chdir(dir)',
      'const log = { debug () {}, info () {}, warn () {}, error () {}, isDebugEnabled () { return false } }',
      "const options = { tap: { testFiles: ['test_stub_tap_probe.js'], nodeArgs: ['-r', shim], forceBail: false } }",
      'const runner = new TapTestRunner(options, log, \'__stryker__\')',
      "runner.testFiles = ['test_stub_tap_probe.js']",
      'try {',
      "  const out = await runner.runFile('test_stub_tap_probe.js', { dryRun: false })",
      '  process.stdout.write(JSON.stringify({ ok: true, status: out.testResult.status, failureMessage: out.testResult.failureMessage }))',
      '} catch (err) {',
      '  process.stdout.write(JSON.stringify({ ok: false, message: err.message }))',
      '}',
      ''
    ].join('\n'))
    const runRealRunner = (shimPath, body, extraEnv) => {
      fs.writeFileSync(shimProbeFile, body === undefined ? 'while (true) {}\n' : body)
      const r = spawnSync(process.execPath, [e2eProbe, shimProbeDir, shimPath], {
        cwd: shimProbeDir, encoding: 'utf8', env: { ...baseEnv, XBK_TAP_FILE_TIMEOUT_MS: '400', ...(extraEnv || {}) }, timeout: 60000
      })
      assert.strictEqual(r.status, 0,
        `真 tap-runner 探针自身必须以 0 退出（signal=${r.signal}，stderr=${String(r.stderr).slice(-500)}）`)
      let parsed
      assert.doesNotThrow(() => { parsed = JSON.parse(r.stdout) }, `探针必须输出单行 JSON：${r.stdout}`)
      return parsed == null ? { ok: false, message: 'no result' } : parsed
    }
    const real = runRealRunner(path.join(shimProbeDir, 'scripts', 'tap-shim.js'))
    assert.strictEqual(real.ok, true,
      `看门狗超时后真 tap-runner 的 runFile() 不得抛错（ENOENT=stryker-output 缺失 ⇒ 整段 RuntimeError）：${real.message}`)
    assert.strictEqual(real.status, 1,
      `超时必须结算为「测试文件失败」（TestStatus.Failed=1），实际 ${real.status}（0=Success ⇒ 假绿）`)
    assert.match(real.failureMessage || '', /TAP file timeout after 400ms/,
      `失败原因必须可归因到看门狗超时，实际 ${JSON.stringify(real.failureMessage)}`)
    // 反例（证明断言不是恒真）：把 shim 里「补写 stryker-output」的 payload 关掉 ⇒ runFile 必须 ENOENT。
    // 只改这一处（输出 payload），TAP 点与 SIGKILL 都保留 ⇒ 抛错只能来自缺文件，而不是别的退化。
    const brokenDir = path.join(shimProbeDir, 'scripts-broken')
    fs.mkdirSync(brokenDir, { recursive: true })
    const shimSrc = fs.readFileSync(path.join(shimProbeDir, 'scripts', 'tap-shim.js'), 'utf8')
    let fixtureApplied = false
    const brokenSrc = shimSrc.replace('const payload = watchdogCoveragePayload()', () => {
      fixtureApplied = true
      return 'const payload = null'
    })
    assert.ok(fixtureApplied, '反例夹具必须真的改掉了补写 payload 的那一处')
    fs.writeFileSync(path.join(brokenDir, 'tap-shim.js'), brokenSrc)
    fs.copyFileSync(path.join(shimProbeDir, 'scripts', 'tap-shim-cov.js'), path.join(brokenDir, 'tap-shim-cov.js'))
    const broken = runRealRunner(path.join(brokenDir, 'tap-shim.js'))
    assert.strictEqual(broken.ok, false,
      '反例：不补写 stryker-output-<pid>.json 时 runFile() 必须抛错（证明上面的正向断言由补写文件决定）')
    assert.match(broken.message || '', /ENOENT|stryker-output/,
      `反例的失败必须是缺 coverage JSON（ENOENT），实际 ${JSON.stringify(broken.message)}`)
    // 内存线 × 真 tap-runner（C11-006）：这是 run 51752097772 那 7 个 RuntimeError 的完整复现形态——
    // 边循环边分配 ⇒ V8 堆先于时间线撞上限、SIGABRT 退出 code null、无 TAP 点 ⇒ runFile() 抛
    // `Tap process exited with code null`（Stryker 记 RuntimeError、守卫判红）。内存线必须把它结算成
    // 带 `TAP file memory limit reached` 的 Failed(1)，且 runFile() 不抛错。
    {
      const bombBody = 'const a = []\n' +
        'setInterval(() => { a.push(new Array(512 * 1024).fill(1)) }, 100)\n'
      const realBomb = runRealRunner(path.join(shimProbeDir, 'scripts', 'tap-shim.js'), bombBody,
        { XBK_TAP_FILE_TIMEOUT_MS: '60000', NODE_OPTIONS: '--max-old-space-size=256' })
      assert.strictEqual(realBomb.ok, true,
        `内存炸弹被内存线结算后 runFile() 不得抛错（修复前 V8 OOM ⇒ code null ⇒ RuntimeError）：${realBomb.message}`)
      assert.strictEqual(realBomb.status, 1,
        `内存线必须结算为「测试文件失败」（TestStatus.Failed=1），实际 ${realBomb.status}（0=Success ⇒ 假绿）`)
      assert.match(realBomb.failureMessage || '', /TAP file memory limit reached/,
        `失败原因必须可归因到内存线看门狗，实际 ${JSON.stringify(realBomb.failureMessage)}`)
    }
    console.log('✅ 看门狗 × 真 tap-runner：超时/内存线都结算为 Failed(1) 不抛错；反例（不补写 coverage JSON）必 ENOENT')
  }
} finally {
  fs.rmSync(shimProbeDir, { recursive: true, force: true })
}

// 3g5 信号收尾（C10-044）：入口自己没有任何 SIGINT/SIGTERM handler，而套件以 detached 新进程组运行
//     ⇒ Ctrl-C / CI 取消只杀入口，孤儿套件继续跑（占 CPU / 端口 / 临时目录，还继续持有继承的 fd）。
//     判据：收到信号后入口必须**整组杀伤**当前套件并以非零退出码收场（不是被信号默认语义杀死）。
//     心跳等式的不变式是「**入口退出之后**套件不得再写盘」（孤儿是否继续写），故取样点是
//     「退出后」vs「退出后 + 700ms 观察窗」（与 3g4 同口径，见下方 sizeAfterExit / sizeLater）；
//     入口运行期间的快照只作诊断打印，不参与断言——它与退出后快照之间隔着一次信号投递，
//     套件每 50ms 追加一次心跳，多写一次就红（旧实现正是这个取样点竞态，属间歇性假红）。
//     手法：桩套件写自己的 pid + 每 50ms 追加心跳后挂死；probe 拉起真入口、等套件起跑、给入口发信号、
//     等它自己 exit，再比对心跳是否停住 + 套件是否已死（probe 用 async main，外层仍是 spawnSync，
//     与 3g4 同款「有界、不挂死」口径；套件自带 90s 自杀兜底）。
const SIGNAL_PROBE = [
  "const { spawn } = require('child_process')",
  "const fs = require('fs')",
  "const path = require('path')",
  'const dir = __dirname',
  "const signal = process.argv[2] || 'SIGINT'",
  "const pidFile = path.join(dir, 'suite.pid')",
  "const hbFile = path.join(dir, 'suite.alive')",
  // 僵尸（Z）算已死：入口被信号打断时不会 wait 子进程，被 SIGKILL 的套件在 /proc 里会短暂停在 Z 状态
  // ——那不是「套件还在跑」。与 run_unit_tests 的探针（unitSignalProbe 的 isAlive）同口径：
  // PID 非正整数 → 死；kill(pid,0) 失败 → 死；/proc/<pid>/stat 的 State 为 Z → 死；stat 读不到 → 退回 kill 的结论。
  // 否则 PID 1 不回收孤儿（或不及时回收的容器）里，kill(pid,0) 成功会让 suiteAlive 假阳。
  'const isAlive = (pid) => {',
  '  if (!Number.isInteger(pid) || pid <= 0) return false',
  '  try { process.kill(pid, 0) } catch (e) { return false }',
  '  try {',
  "    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')",
  "    const close = stat.lastIndexOf(')')",
  "    return stat.slice(close + 2, close + 3) !== 'Z'",
  '  } catch (e) { return true }',
  '}',
  'const waitFor = (fn, ms) => new Promise(resolve => {',
  '  const t0 = Date.now()',
  '  const tick = () => {',
  '    let ok = false',
  '    try { ok = fn() } catch (e) { ok = false }',
  '    if (ok) return resolve(true)',
  '    if (Date.now() - t0 > ms) return resolve(false)',
  '    setTimeout(tick, 50)',
  '  }',
  '  tick()',
  '})',
  ';(async () => {',
  "  const entry = spawn(process.execPath, [path.join(dir, 'run_tests.js')], { cwd: dir, stdio: 'ignore' })",
  '  let exitInfo = null',
  '  const exitP = new Promise(resolve => {',
  '    const t = setTimeout(() => resolve({ timeout: true }), 20000)',
  "    entry.on('exit', (code, sig) => { clearTimeout(t); exitInfo = { code, signal: sig }; resolve(exitInfo) })",
  '  })',
  '  const started = await waitFor(() => fs.existsSync(pidFile) && fs.existsSync(hbFile), 20000)',
  "  const suitePid = started ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : 0",
  '  await new Promise(r => setTimeout(r, 400))',
  // sizeBefore 只进 JSON 诊断（证明套件在入口运行期间确实在写盘），**不参与断言**：它与退出后的快照之间
  // 隔着一次信号投递（kill 是异步投递，套件还能再写一拍），拿它做等式就是取样点竞态。
  '  const sizeBefore = started ? fs.statSync(hbFile).size : 0',
  '  const killed = entry.kill(signal)',
  '  const exit = killed ? await exitP : (exitInfo || { neverStarted: true })',
  // 取样点改成「退出后」：exit 事件在入口 handler 整组 SIGKILL 并 process.exit(130/143) 之后才到，
  // 此刻套件已死；sizeLater 是同一状态再等一个 700ms 观察窗（照 3g4）后的采样——两者相等才说明
  // 「退出后不再写盘」这一不变式成立（孤儿若存活，50ms 一拍必在此期间长出若干字节）。
  '  const sizeAfterExit = fs.existsSync(hbFile) ? fs.statSync(hbFile).size : 0',
  '  await new Promise(r => setTimeout(r, 700))',
  '  const sizeLater = fs.existsSync(hbFile) ? fs.statSync(hbFile).size : 0',
  '  const suiteAlive = suitePid > 0 && isAlive(suitePid)',
  "  if (suiteAlive) { try { process.kill(suitePid, 'SIGKILL') } catch (e) {} }",
  '  console.log(JSON.stringify({ started, suitePid, sizeBefore, sizeAfterExit, sizeLater, suiteAlive, exit }))',
  '  process.exit(0)',
  '})()',
  ''
].join('\n')
for (const signal of ['SIGINT', 'SIGTERM']) {
  const sigDir = makeRunTestsSandbox(
    [{ name: '信号收尾套件', file: 'test_stub_signal.js', desc: '写 pid/心跳后挂死' }],
    {
      'test_stub_signal.js': [
        "const fs = require('fs')",
        "const path = require('path')",
        "fs.writeFileSync(path.join(__dirname, 'suite.pid'), String(process.pid) + '\\n')",
        "fs.writeFileSync(path.join(__dirname, 'suite.alive'), 'X')",
        "setInterval(() => fs.appendFileSync(path.join(__dirname, 'suite.alive'), 'X'), 50)",
        // 有界自杀：正常路径由入口的整组杀伤收口；被外部 kill -9 掉入口时本桩也不会永久留下。
        // 刻意不与 3g4 的 90s 常量同形——test_host_clean_gates.js 按字面量计数「父桩 + 孙进程各一处」，
        // 换个数值既保住那条断言，也不 weaken 本夹具的自杀兜底。
        'setTimeout(() => process.exit(0), 120000).unref()',
        ''
      ].join('\n'),
      'signal_probe.js': SIGNAL_PROBE
    }
  )
  try {
    const probe = spawnSync(process.execPath, [path.join(sigDir, 'signal_probe.js'), signal], {
      encoding: 'utf8', cwd: sigDir, env: { ...process.env }, timeout: 60000
    })
    assert.strictEqual(probe.status, 0, `${signal} probe 自身应正常结束：${probe.stdout}${probe.stderr}`)
    const out = JSON.parse(probe.stdout.trim().split('\n').pop())
    assert.strictEqual(out.started, true, `${signal}：夹具套件必须真的起跑（否则本用例没有验证对象）`)
    assert.ok(!out.exit.timeout, `${signal}：入口必须自行收敛（20s 内未退出）`)
    assert.strictEqual(out.exit.signal, null,
      `${signal}：入口被信号默认语义杀死（signal=${out.exit.signal}）⇒ 没有任何信号 handler`)
    assert.notStrictEqual(out.exit.code, 0, `${signal}：收尾退出码必须非 0（被打断不等于通过）`)
    // 不变式 = 入口退出后套件不得再写盘（孤儿是否继续写）。取样点必须是「退出后」对「退出后 + 观察窗」：
    // 拿信号前的快照做等式会把「投递期间多写的一拍心跳」也算成失败（旧的取样点竞态，间歇性假红），
    // 那既不是孤儿判据、也拦不住任何真 bug —— 强度不降：700ms 内套件若存活会写 ≥14 拍，必红。
    assert.strictEqual(out.sizeLater, out.sizeAfterExit,
      `${signal}：入口退出后孤儿套件仍在写心跳（退出时 ${out.sizeAfterExit} → 观察窗 700ms 后 ${out.sizeLater} 字节）——` +
      '信号没有转发成整组杀伤，detached 套件继续跑')
    assert.strictEqual(out.suiteAlive, false, `${signal}：套件进程（pid ${out.suitePid}）必须已死亡`)
    console.log(`✅ ${signal} 收尾：入口以 ${out.exit.code} 退出，套件（pid ${out.suitePid}）随进程组一起被清掉；` +
      `心跳在退出后 700ms 内冻结于 ${out.sizeAfterExit} 字节（信号前 ${out.sizeBefore}）`)
  } finally {
    fs.rmSync(sigDir, { recursive: true, force: true })
  }
}

// 3g5b SIGNAL_PROBE 的 isAlive 必须把僵尸（Z）判成死（RUNBOOK §3-g3 的回归）：上面 3g5 只跑真入口的收口
//     路径，套件被整组 SIGKILL 后停在 Z 的那一瞬在正常 PID 1 上短到抓不住 ⇒ Z 分支一旦被回退，没有任何
//     断言会红（本组上一轮只用临时脚本证明了红/绿，缺口就在这里）。
//     为什么要判死：僵尸仍占着进程表项，kill(pid,0) 对它照样成功；入口被信号打断时不会 wait 子进程，
//     宿主 PID 1 不及时回收的容器里更会长时间停在 Z ⇒ 旧实现的 suiteAlive 假阳，把「已收口」误判成
//     「孤儿还在跑」，3g5 的整套断言随之失真。
//     手法：helper 进程 spawn 孙进程后**立刻 SIGSTOP 自己**（停住的进程不可能 wait）⇒ 孙进程退出即成 Z；
//     先轮询 /proc/<孙 pid>/stat 到 State=Z（5s 上限，超时把实测 State 打出来并红），再**用从生产
//     SIGNAL_PROBE 字符串里原样取出的 isAlive** 拼临时探针脚本、以子进程真跑一遍。手抄一份 isAlive 等于
//     把回归钉在副本上——生产实现回退时它不跟随，那就是假回归。
//     对照：同一次探针运行里，被 SIGSTOP 停住的 helper（State=T，非 Z）必须仍判活——否则「僵尸判死」可以
//     靠 `return false` 通过，回归退化成恒假。
//     旧实现（kill(pid,0) 即判活）在同一夹具上返回 true，故本用例可证伪。
const zombieIsAliveSrc = (() => {
  const at = SIGNAL_PROBE.indexOf('const isAlive = (pid) => {')
  assert.ok(at >= 0, 'SIGNAL_PROBE 里应有 isAlive 定义（提取不到则本回归没有验证对象，也不能退化成手抄副本）')
  let depth = 0
  for (let i = SIGNAL_PROBE.indexOf('{', at); i < SIGNAL_PROBE.length; i++) {
    if (SIGNAL_PROBE[i] === '{') depth++
    else if (SIGNAL_PROBE[i] === '}' && --depth === 0) return SIGNAL_PROBE.slice(at, i + 1)
  }
  throw new Error('SIGNAL_PROBE 的 isAlive 花括号不平衡——提取失败')
})()
// 只校验「取到的是一个完整的、会 kill(pid,0) 的函数体」，不校验 Z 分支本身：那条判据属于被测代码，
// 由下面的探针断言负责（否则把实现改回基线时本行先红，就看不出真正的落差在哪）。
assert.match(zombieIsAliveSrc, /process\.kill\(pid, 0\)/,
  `从 SIGNAL_PROBE 取出的 isAlive 必须包含 kill(pid,0)（提取结果：${JSON.stringify(zombieIsAliveSrc.slice(0, 120))}）`)

// 夹具与探针都是落盘脚本（真子进程、真信号），故用真函数再 toString 落盘，而不是拼一长串字符串：
// 探针逻辑同样过 lint / 语法检查（与 3g7 的 unitSignalProbe 同口径）。isAlive 由上面注入，不在此复制。
function signalZombieHarness () {
  const { spawn, spawnSync } = require('node:child_process')
  const fs = require('node:fs')
  const path = require('node:path')
  const dir = __dirname
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  // 只读 State 字符，不判活：判活必须由**生产代码**（注入的 isAlive）来做，本夹具只负责证明「确实是 Z」。
  const stateOf = (pid) => {
    try {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
      const close = stat.lastIndexOf(')')
      return stat.slice(close + 2, close + 3)
    } catch (e) { return null }
  }
  ;(async () => {
    const helper = spawn(process.execPath, [path.join(dir, 'zombie_helper.js')], { cwd: dir, stdio: 'ignore' })
    // exit 监听必须在 kill 之前挂好：SIGKILL 之后再注册会漏掉已经发生的 exit，那样「已 waitpid 回收」无从证明。
    const helperExit = new Promise(resolve => {
      const t = setTimeout(() => resolve({ timeout: true }), 8000)
      helper.on('exit', (code, signal) => { clearTimeout(t); resolve({ code, signal }) })
    })
    const out = {
      helperPid: helper.pid,
      helperState: null,
      zombiePid: 0,
      zombieState: null,
      kill0: null,
      probe: null,
      helperExit: null,
      zombieStateAfter: 'not-checked'
    }
    try {
      const pidFile = path.join(dir, 'zombie.pid')
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (!out.zombiePid && fs.existsSync(pidFile)) out.zombiePid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0
        if (out.zombiePid > 0) {
          out.zombieState = stateOf(out.zombiePid)
          if (out.zombieState === 'Z') break
        }
        await sleep(50)
      }
      if (out.zombieState === 'Z') {
        out.helperState = stateOf(helper.pid)
        // 僵尸对 kill(pid,0) 仍然成功 ⇒ 探针若判死，只可能来自 Z 分支，而不是「进程已不存在」（ESRCH）。
        try { process.kill(out.zombiePid, 0); out.kill0 = true } catch (e) { out.kill0 = false }
        // 一次运行给两个 pid：僵尸 + 停住的 helper（对照，见外层断言），走的是同一份生产 isAlive。
        const probe = spawnSync(process.execPath,
          [path.join(dir, 'zombie_probe.js'), String(out.zombiePid), String(helper.pid)],
          { encoding: 'utf8', cwd: dir, timeout: 20000 })
        out.probe = { status: probe.status, stdout: probe.stdout, stderr: probe.stderr }
      }
    } finally {
      // 无条件清理：helper 停在 SIGSTOP 里，SIGKILL 对已停止进程同样生效；
      // 但**不 wait 就会把 helper 自己留成僵尸**，故必须等 exit 事件（＝ waitpid 完成）才能宣称已回收。
      // 先 SIGKILL 再 SIGCONT：SIGKILL 对已停止进程同样生效；若先 CONT，被恢复的 helper 可能在
      // SIGKILL 送达前走完 libuv 事件循环并正常 exit(0)，让 exit 断言偶发失败（本机 64/64 实测踩到）。
      try { process.kill(helper.pid, 'SIGKILL') } catch (e) { /* 已退出 */ }
      try { process.kill(helper.pid, 'SIGCONT') } catch (e) { /* 已退出 */ }
      out.helperExit = await helperExit
      // helper 被回收后孙进程由 init 收养并 wait ⇒ /proc 条目必须消失。仍停在 Z 说明这台机器的 PID 1
      // 不回收孤儿（真问题，不是本用例的噪声），必须暴露出来。
      if (out.zombiePid > 0) {
        const deadline = Date.now() + 5000
        let st = stateOf(out.zombiePid)
        while (st !== null && Date.now() < deadline) { await sleep(50); st = stateOf(out.zombiePid) }
        out.zombieStateAfter = st
      }
    }
    console.log(JSON.stringify(out))
    process.exit(0)
  })().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err))
    process.exit(1)
  })
}

// 平台判据（纯函数，便于直接断言）：3g5b 的唯一平台依赖是 Linux 的 /proc/<pid>/stat——造僵尸要读它的
//     State 字符（证明孙进程确实停在 Z），收尾要读它的消失（证明已被 init 回收）。判据必须落在
//     /proc/self/stat 本身：不能用「/proc 目录存在」代替（非 Linux 上可能有同名/别名目录，容器里也可能
//     挂载了 /proc 却缺 stat），也不能只按 process.platform 判（Linux 上也有没挂 procfs 的极简 rootfs）。
//     三组入参在下面逐条断言：写死 true 会让 macOS 的 CI 必红，写死 false 会让这组回归在 Linux 上静默消失。
function zombieFixtureSupported (platform = process.platform, hasProcStat = fs.existsSync('/proc/self/stat')) {
  return platform === 'linux' && hasProcStat
}

assert.strictEqual(zombieFixtureSupported('linux', true), true,
  '平台判据：linux + /proc/self/stat 可用 ⇒ 必须判支持（否则 Linux 上这组回归永远不会真跑）')
assert.strictEqual(zombieFixtureSupported('darwin', true), false,
  '平台判据：darwin 即使 /proc 目录存在（同名/别名目录）也必须判不支持——非 Linux 上僵尸语义不成立')
assert.strictEqual(zombieFixtureSupported('linux', false), false,
  '平台判据：linux 但 /proc/self/stat 不可用 ⇒ 必须判不支持——不能只按 process.platform 判')

// 守卫状态：支持平台上「不得走跳过分支、必须真跑」由 if/else 之后的断言钉住——守卫写宽会把 Linux 一起
//     跳过，整组回归静默退化成零覆盖而套件仍全绿；写窄（非 Linux 也真跑）则 macOS 的 CI 必红。
//     状态校验必须留在分支外：ran/skipped 各自只在一个分支里被写，断言放进同一分支就恒真（形同注释），
//     守则被改成「Linux 也跳过」时套件照样全绿——这正是本组回归要防的失效。
const zombieFixtureState = { skipped: false, ran: false }
if (!zombieFixtureSupported()) {
  zombieFixtureState.skipped = true
  console.log('⏭️ 3g5b 跳过（需要 Linux /proc/<pid>/stat）')
} else {
  console.log('▶ 3g5b 执行：Linux /proc 可用，真跑僵尸夹具')
  const zombieDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-signal-zombie-'))
  try {
    fs.writeFileSync(path.join(zombieDir, 'zombie_helper.js'), [
      "const { spawn } = require('node:child_process')",
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      // 自报 pid：harness 被兜底杀掉时由外层 finally 据此补刀（见下方清理注释）
      "fs.writeFileSync(path.join(__dirname, 'helper.pid'), String(process.pid) + '\\n')",
      // 孙进程先活 100ms 再退出：helper 的 SIGSTOP 在同一 tick 内就该落地，这个延迟把「孙进程先退出、
      // libuv 的 SIGCHLD 回收抢在 SIGSTOP 之前」的竞态窗口彻底关掉（停住的父进程不可能 wait）。
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 100)'], { stdio: 'ignore' })",
      "fs.writeFileSync(path.join(__dirname, 'zombie.pid'), String(child.pid) + '\\n')",
      // 不 wait、也不挂 exit 监听：SIGSTOP 之后本进程不再执行任何 JS，孙进程退出后就停在 Z 直到被回收。
      "process.kill(process.pid, 'SIGSTOP')",
      ''
    ].join('\n'))
    fs.writeFileSync(path.join(zombieDir, 'zombie_probe.js'),
      "const fs = require('fs')\n" +
      zombieIsAliveSrc + '\n' + // ← 生产实现，原样注入（不复制、不改写）
      'const pids = process.argv.slice(2).map(Number)\n' +
      'console.log(JSON.stringify({ pids, alive: pids.map(pid => isAlive(pid)) }))\n')
    fs.writeFileSync(path.join(zombieDir, 'zombie_harness.js'), '(' + signalZombieHarness.toString() + ')()\n')
    const zombie = spawnSync(process.execPath, [path.join(zombieDir, 'zombie_harness.js')],
      { encoding: 'utf8', cwd: zombieDir, timeout: 60000 })
    assert.strictEqual(zombie.status, 0,
      `僵尸夹具自身应正常结束（status=${zombie.status}, signal=${zombie.signal}）：${zombie.stdout}${zombie.stderr}`)
    const zout = JSON.parse(zombie.stdout.trim().split('\n').pop())
    assert.ok(zout.zombiePid > 0 && zout.zombieState === 'Z',
      `夹具必须造出真僵尸：孙进程 pid=${zout.zombiePid} 的 State 在 5s 内实测为 ` +
      `${JSON.stringify(zout.zombieState)}（应为 'Z'）——没有僵尸，本用例就没有验证对象，不能算通过`)
    assert.strictEqual(zout.helperState, 'T',
      `前提：helper（pid ${zout.helperPid}）必须真的停在 SIGSTOP 里（实测 State=${JSON.stringify(zout.helperState)}）` +
      '——它是孙进程的父进程，只有停住（不 wait）孙进程才会留在 Z')
    assert.strictEqual(zout.kill0, true,
      '前提：僵尸在 kill(pid,0) 口径下必须仍「存在」（成功），否则探针返回 false 可能只是 ESRCH，' +
      '根本没走到 Z 分支，本回归就没有靶向性')
    assert.strictEqual(zout.probe && zout.probe.status, 0,
      `探针脚本必须正常结束：${zout.probe && zout.probe.stderr}`)
    const probed = JSON.parse(zout.probe.stdout.trim())
    assert.deepStrictEqual(probed.pids, [zout.zombiePid, zout.helperPid],
      '探针必须按顺序收到「僵尸 pid + 停住的 helper pid」两个参数')
    assert.strictEqual(probed.alive[1], true,
      `对照：被 SIGSTOP 停住的 helper（pid ${zout.helperPid}，State=T）必须仍判活（实测 ` +
      `alive=${JSON.stringify(probed.alive[1])}）——否则「僵尸判死」可以靠 return false 通过，回归退化成恒假`)
    assert.strictEqual(probed.alive[0], false,
      `SIGNAL_PROBE 的 isAlive 必须把僵尸（pid ${zout.zombiePid}，State=Z）判死：僵尸仍占进程表项、` +
      'kill(pid,0) 对它成功，旧实现据此返回 true ⇒ suiteAlive 假阳，入口被信号打断后「已收口」会被误判成' +
      `孤儿还在跑（RUNBOOK §3-g3）；实测 alive=${JSON.stringify(probed.alive)}`)
    assert.deepStrictEqual(zout.helperExit, { code: null, signal: 'SIGKILL' },
      '清理：helper 必须被本用例 SIGKILL 并 wait 掉（exit 事件已到达 ⇒ 没留下僵尸 helper）')
    assert.strictEqual(zout.zombieStateAfter, null,
      `清理：helper 被回收后孙进程的 /proc 条目必须消失（实测 State=${JSON.stringify(zout.zombieStateAfter)}）` +
      '——留在 Z 说明这台机器无进程回收僵尸，会污染后续套件')
    console.log(`✅ SIGNAL_PROBE 判活口径：真僵尸（pid ${zout.zombiePid}, State=Z）判死、停住的 helper` +
      `（pid ${zout.helperPid}, State=T）仍判活；helper 已 SIGKILL+wait，僵尸已回收`)
  } finally {
    // 兜底：harness 若被 60s 兜底杀掉，SIGSTOP 的 helper 就成了孤儿 ⇒ 按它自报的 pid 补一刀。
    // 只杀 cmdline 确实是本夹具 helper 的进程，防 pid 复用误杀。
    try {
      const hp = Number(fs.readFileSync(path.join(zombieDir, 'helper.pid'), 'utf8').trim())
      // /proc/<pid>/cmdline 是 NUL 分隔的 argv：解析成参数数组后按 basename 精确比对脚本名，
      // 不在整段文本里找子串——否则 `node -e "...zombie_helper.js..."` 这类别的进程也可能被误杀。
      const argv = hp > 0 ? fs.readFileSync('/proc/' + hp + '/cmdline', 'utf8').split('\u0000').filter(Boolean) : []
      if (argv.some(arg => path.basename(arg) === 'zombie_helper.js')) {
        try { process.kill(hp, 'SIGCONT') } catch (e) { /* 已退出 */ }
        try { process.kill(hp, 'SIGKILL') } catch (e) { /* 已退出 */ }
      }
    } catch (e) { /* 无 pid 文件（helper 未起跑）或已被回收 */ }
    fs.rmSync(zombieDir, { recursive: true, force: true })
  }
  // 全部真实断言与通过日志都过了才置位：任何一条先红都会在分支内抛出，ran 保持 false，下面的
  //     分支外校验据此变红——把 ran 提到分支开头就等于把它变成常量，校验再也证伪不了守卫。
  zombieFixtureState.ran = true
}

assert.strictEqual(zombieFixtureState.ran, zombieFixtureSupported(),
  '在支持的平台（Linux + /proc/self/stat）上 3g5b 必须真跑过；不支持时不得真跑——守卫不得把 Linux 一起跳过')
assert.strictEqual(zombieFixtureState.skipped, !zombieFixtureSupported(),
  'skipped 必须与平台判据互补：支持平台上不得置位（置位说明守卫把 Linux 一起跳过了），' +
  '不支持时必须在跳过分支置位（否则守卫写窄、非 Linux 上会硬跑僵尸夹具）')

// 3h run_unit_tests.js 的汇总行必须能被 run_mutation.js 的 extractTestSummary 识别（UT-07）：
//    变异评估下内层套件 stdout 与本入口共用同一捕获管道，若本入口汇总行不含「K 通过, M 失败, 共 N」
//    三数字，extractTestSummary 会继续向上扫描并命中内层套件的同名行（如 test_filter.js:8746 的
//    「🎉 全部通过！785/785」）→ 逐变异体 summary 误归属内层套件。此处用诱饵行复现：内层桩套件打印
//    「全部通过！7/7」，外层只跑 1 个套件，断言取到外层的 1/0/1 而不是诱饵的 7/7。
function makeUnitTestsSandbox (suites, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-unit-tests-'))
  fs.copyFileSync(path.join(__dirname, 'run_unit_tests.js'), path.join(dir, 'run_unit_tests.js'))
  // v3.435：入口的公共层收敛到 scripts/test-harness.js，夹具复制入口时必须一并复制它（同 check-deps）。
  // 刻意不复制 scripts/check-host-clean.js / scripts/test-env-isolation.js：入口在这两处的
  // 「响亮跳过 / 内联回退」分支正是沙箱形态要覆盖的路径。
  fs.mkdirSync(path.join(dir, 'scripts'))
  fs.copyFileSync(path.join(__dirname, 'scripts', 'test-harness.js'), path.join(dir, 'scripts', 'test-harness.js'))
  fs.writeFileSync(path.join(dir, 'test_suites.js'), `module.exports = { SUITES: ${JSON.stringify(suites)} }\n`)
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body)
  return dir
}
const summaryDir = makeUnitTestsSandbox(
  [{ name: '内层诱饵', file: 'test_stub_decoy.js', desc: '打印可被 extractTestSummary 命中的诱饵行' }],
  { 'test_stub_decoy.js': "console.log('🎉 全部通过！7/7  100%')\nprocess.exit(0)\n" }
)
try {
  const unitEnv = { ...baseEnv }
  delete unitEnv.GITHUB_STEP_SUMMARY
  const unitRun = spawnSync(process.execPath, [path.join(summaryDir, 'run_unit_tests.js')],
    { encoding: 'utf8', cwd: summaryDir, env: unitEnv })
  assert.strictEqual(unitRun.status, 0, unitRun.stderr || unitRun.stdout)
  assert.match(unitRun.stdout, /全部通过！7\/7/, '夹具自身应先出现内层诱饵行（否则本回归形同虚设）')
  assert.deepStrictEqual(extractTestSummary(unitRun.stdout), ['1', '0', '1'],
    '本入口汇总行必须被 extractTestSummary 识别为本入口的数字（1 套件全通过），不得被内层套件的「全部通过！7/7」抢答')
} finally {
  fs.rmSync(summaryDir, { recursive: true, force: true })
}

// 3g6 run_unit_tests.js 每套件超时的「整组杀伤」（C10-003）：姊妹入口 run_tests.js 已有同款回归（3g4），
//     CI 门禁/变异 runner 用的 run_unit_tests.js 此前只 child.kill('SIGKILL') 直接子进程、无 detached。
//     桩套件 fork 一个继承 fd1 的孙进程（与 test_app_p.js 的并行调度、test_console.js spawn console.js
//     同形）后自身挂死，触发每套件超时。修复前只杀直接子进程 ⇒ 孙进程继续持有继承的 stdout 管道：
//     ① CI 形态（GITHUB_STEP_SUMMARY 存在 ⇒ collect=true，stdout 是管道）下入口的 close 被拖到孙进程
//        退出才来——实测 1500ms 上限下入口 12125ms 才返回（CI 只能等作业级超时，无红测定位）；
//     ② 本地形态下入口虽已退出，孤儿仍在跑（占 CPU/端口/临时目录，污染后续套件）。
//     故本用例强制 CI 形态，断言：入口在超时上限附近收敛（远早于孙进程的 8s 自退）、汇总三数字与
//     修复前一致（0/1/1，fail-closed 不变）、入口退出后孙进程心跳不再增长。
const unitTreeDir = makeUnitTestsSandbox(
  [{ name: '挂死套件（带孙进程）', file: 'test_stub_tree.js', desc: 'fork 继承 fd1 的孙进程后自身挂死' }],
  {
    'test_stub_tree.js': [
      "const { fork } = require('child_process')",
      "const path = require('path')",
      "fork(path.join(__dirname, 'stub_heartbeat.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })",
      'setInterval(() => {}, 1000)',
      // 有界自杀（8s）：修复前入口的 close 要等这个孙进程退出才来 ⇒ 入口耗时约 8s（断言 <5s 即红）；
      // 修复后整组 SIGKILL 立即收口，这个上限只用于「修复被回退时不把整个套件拖死」。
      'setTimeout(() => process.exit(0), 8000)',
      ''
    ].join('\n'),
    'stub_heartbeat.js': [
      "const fs = require('fs')",
      "const path = require('path')",
      "const out = path.join(__dirname, 'heartbeat.txt')",
      "fs.writeFileSync(out, String(process.pid) + '\\n')",
      // 每拍带时间戳（C4-019）：心跳文件因此成为「退出前是否在增长」的**正向对照**证据来源——
      // 只比较退出前后的大小，区分不出「被整组杀掉」与「这个孙进程从头到尾没写过一拍」。
      `setInterval(() => fs.appendFileSync(out, 'X' + Date.now() + '\\n'), ${HEARTBEAT_INTERVAL_MS})`,
      'setTimeout(() => process.exit(0), 8000)',
      ''
    ].join('\n')
  }
)
let unitTreePid = 0
try {
  const unitTreeEnv = { ...baseEnv }
  // collect=true 是**生产形态**（GitHub Actions 必设 GITHUB_STEP_SUMMARY ⇒ 每套件 stdout 走管道），
  // 也正是修复前被孙进程拖住 close 的那条路径。
  unitTreeEnv.GITHUB_STEP_SUMMARY = path.join(unitTreeDir, 'summary.md')
  unitTreeEnv.XBK_UNIT_TIMEOUT = '1500'
  const t0 = Date.now()
  const unitTree = spawnSync(process.execPath, [path.join(unitTreeDir, 'run_unit_tests.js')],
    { encoding: 'utf8', cwd: unitTreeDir, env: unitTreeEnv, timeout: 60000 })
  const elapsed = Date.now() - t0
  assert.strictEqual(unitTree.signal, null,
    `入口必须自行结束（被测试侧 60s 兜底杀掉说明入口未收敛，实测 ${elapsed}ms）`)
  assert.notStrictEqual(unitTree.status, 0, '超时的套件必须让入口以非 0 退出（fail-closed 语义不变）')
  assert.deepStrictEqual(extractTestSummary(unitTree.stdout), ['0', '1', '1'],
    '超时仍按失败结算：汇总三数字应与修复前一致（0 通过, 1 失败, 共 1）')
  assert.match(unitTree.stdout, /超过每套件上限 1500ms 已强杀/, '失败输出必须仍点名每套件超时（UT-03 口径不变）')
  assert.ok(elapsed < 5000,
    `入口应在每套件上限附近收敛，而不是等孙进程退出：实测 ${elapsed}ms（旧实现要等孙进程 8s 自退 ⇒ 约 8000ms）`)
  const unitHb = path.join(unitTreeDir, 'heartbeat.txt')
  const unitHbLines = fs.readFileSync(unitHb, 'utf8').split('\n')
  unitTreePid = Number(unitHbLines[0])
  assert.ok(Number.isInteger(unitTreePid) && unitTreePid > 0, '孙进程应已写出自己的 pid（夹具自身生效的前提）')
  // 正向对照（C4-019，与 3g4 同口径）：先证明退出**前**确实在持续写盘，再断言退出后停住。
  const unitTicks = unitHbLines.slice(1).filter(line => /^X\d+$/.test(line)).map(line => Number(line.slice(1)))
  assert.ok(unitTicks.length >= 2, `夹具前提：孙进程必须真的在写心跳（实得 ${unitTicks.length} 拍时间戳）`)
  assert.ok(unitTicks[unitTicks.length - 1] - unitTicks[0] >= 300,
    `孙进程心跳必须在入口退出前持续增长（首拍 ${unitTicks[0]} → 末拍 ${unitTicks[unitTicks.length - 1]}，跨 ` +
    `${unitTicks[unitTicks.length - 1] - unitTicks[0]}ms < 300ms）：否则「退出后不涨」可能只是它从未写过`)
  const unitSizeAfterExit = fs.statSync(unitHb).size
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HEARTBEAT_OBSERVE_MS)
  const unitSizeLater = fs.statSync(unitHb).size
  assert.strictEqual(unitSizeLater, unitSizeAfterExit,
    `入口退出后孙进程仍在写心跳（${unitSizeAfterExit} → ${unitSizeLater} 字节）：每套件超时只杀了直接子进程，孤儿后代存活（C10-003）`)
  console.log(`✅ 每套件超时的整组杀伤（run_unit_tests）：入口 ${elapsed}ms 收敛，退出后孙进程（pid ${unitTreePid}）心跳停在 ${unitSizeAfterExit} 字节`)
} finally {
  // 孙进程若仍存活（修复被回退时）必须由本用例清掉，否则会污染后续套件与整轮测试
  if (unitTreePid > 0) {
    try { process.kill(unitTreePid, 'SIGKILL') } catch (e) { /* 已随进程组退出（ESRCH）：正常路径 */ }
  }
  fs.rmSync(unitTreeDir, { recursive: true, force: true })
}

// 3g7 入口信号收尾（C10-003 跨组交互）：detached 让套件自成进程组，但入口自身没有任何 SIGINT/SIGTERM
//     handler 时，Ctrl-C / CI 取消 / run_mutation.js 超时强杀只打到入口 ⇒ 套件与其后代被 reparent 成孤儿
//     继续跑（占 CPU / 端口 / 临时目录，还继续写盘），run_mutation.js「killTree 能连后代一起清」的前提
//     也因此被破坏。姊妹入口 run_tests.js 已由 C10-044 补齐同一口径（3g5），本用例把它固定在本入口上。
//     手法与 3g4/3g6 同源：桩套件 fork 一个继承 fd1 的孙进程、两者都写盘后挂死；probe 拉起**真入口**、
//     等套件起跑、给入口发 SIGINT/SIGTERM，断言 ① 入口自行收敛（不是被信号默认语义杀死）② 退出码 130/143
//     ③ 套件与孙进程均已死亡 ④ 入口退出后心跳不再增长。
//     取样点与 3g4/3g6 同口径：退出后取 sizeAfterExit，再等一个 700ms 观察窗取 sizeLater —— 比较
//     「退出后 vs 退出后+窗口」才是「孤儿是否继续写」的不变式；拿信号**前**的采样去比，套件正常写盘的
//     那一次心跳就会把绿判成红（间歇性假红）。
// probe 用真函数再落盘，而不是拼一长串字符串：探针逻辑同样过 lint / 语法检查，且与断言共用同一份代码。
function unitSignalProbe () {
  const { spawn } = require('node:child_process')
  const fs = require('node:fs')
  const path = require('node:path')
  const dir = __dirname
  const signal = process.argv[2] || 'SIGINT'
  const pidFile = path.join(dir, 'suite.pid')
  const grandPidFile = path.join(dir, 'grand.pid')
  const hbFile = path.join(dir, 'heartbeat.txt')
  // 僵尸（Z）算已死：入口被信号打断时不会 wait 子进程，被 SIGKILL 的套件在 /proc 里会短暂停在 Z 状态
  // ——那不是「套件还在跑」。/proc 不可读（非 Linux）时退回 kill(pid,0) 的结论。
  const isAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0) } catch (e) { return false }
    try {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
      const close = stat.lastIndexOf(')')
      return stat.slice(close + 2, close + 3) !== 'Z'
    } catch (e) { return true }
  }
  const waitFor = (fn, ms) => new Promise(resolve => {
    const t0 = Date.now()
    const tick = () => {
      let ok = false
      try { ok = fn() } catch (e) { ok = false }
      if (ok) return resolve(true)
      if (Date.now() - t0 > ms) return resolve(false)
      setTimeout(tick, 50)
    }
    tick()
  })
  ;(async () => {
    const entry = spawn(process.execPath, [path.join(dir, 'run_unit_tests.js')], { cwd: dir, stdio: 'ignore' })
    let exitInfo = null
    const exitP = new Promise(resolve => {
      const t = setTimeout(() => resolve({ timeout: true }), 20000)
      entry.on('exit', (code, sig) => { clearTimeout(t); exitInfo = { code, signal: sig }; resolve(exitInfo) })
    })
    const started = await waitFor(() => fs.existsSync(pidFile) && fs.existsSync(grandPidFile) && fs.existsSync(hbFile), 20000)
    const suitePid = started ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : 0
    const grandPid = started ? Number(fs.readFileSync(grandPidFile, 'utf8').trim()) : 0
    await new Promise(resolve => setTimeout(resolve, 400))
    const sent = entry.kill(signal)
    const exit = sent ? await exitP : (exitInfo || { neverSent: true })
    const sizeAfterExit = fs.existsSync(hbFile) ? fs.statSync(hbFile).size : 0
    await new Promise(resolve => setTimeout(resolve, 700))
    const sizeLater = fs.existsSync(hbFile) ? fs.statSync(hbFile).size : 0
    const suiteAlive = isAlive(suitePid)
    const grandAlive = isAlive(grandPid)
    // 清理（红态下必须彻底）：套件是进程组组长 ⇒ 先整组 SIGKILL，再对两个 pid 各补一刀。
    // pid 为 0 时不得调 kill(-pid)：那等于 kill(0) = 打自己的进程组。
    if (suitePid > 0) { try { process.kill(-suitePid, 'SIGKILL') } catch (e) { /* ESRCH：已死 */ } }
    for (const pid of [grandPid, suitePid]) {
      if (pid > 0) { try { process.kill(pid, 'SIGKILL') } catch (e) { /* ESRCH：已死 */ } }
    }
    console.log(JSON.stringify({ started, suitePid, grandPid, sizeAfterExit, sizeLater, suiteAlive, grandAlive, exit }))
    process.exit(0)
  })().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err))
    process.exit(1)
  })
}
for (const [signal, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  const sigDir = makeUnitTestsSandbox(
    [{ name: '信号收尾套件', file: 'test_stub_signal.js', desc: 'fork 孙进程、写心跳后挂死' }],
    {
      'test_stub_signal.js': [
        "const fs = require('fs')",
        "const path = require('path')",
        "const { fork } = require('child_process')",
        "fs.writeFileSync(path.join(__dirname, 'suite.pid'), String(process.pid) + '\\n')",
        "fork(path.join(__dirname, 'stub_heartbeat.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })",
        'setInterval(() => {}, 1000)',
        // 有界自杀（120s）：正常路径由入口的信号 handler 整组收口；被外部 kill -9 掉入口时本桩也不会
        // 永久留下。刻意不用 3g4 那两处 90s 常量——test_host_clean_gates.js 按该字面量计数。
        'setTimeout(() => process.exit(0), 120000).unref()',
        ''
      ].join('\n'),
      'stub_heartbeat.js': [
        "const fs = require('fs')",
        "const path = require('path')",
        "const out = path.join(__dirname, 'heartbeat.txt')",
        "fs.writeFileSync(path.join(__dirname, 'grand.pid'), String(process.pid) + '\\n')",
        "fs.writeFileSync(out, 'X')",
        "setInterval(() => fs.appendFileSync(out, 'X'), 50)",
        'setTimeout(() => process.exit(0), 130000).unref()',
        ''
      ].join('\n'),
      'unit_signal_probe.js': '(' + unitSignalProbe.toString() + ')()\n'
    }
  )
  try {
    const sigEnv = { ...baseEnv }
    // 本用例只锁信号收尾；CI(pipe) 形态的整组杀伤由 3g6 覆盖 ⇒ 固定成本地形态，跨环境行为一致。
    delete sigEnv.GITHUB_STEP_SUMMARY
    const probe = spawnSync(process.execPath, [path.join(sigDir, 'unit_signal_probe.js'), signal],
      { encoding: 'utf8', cwd: sigDir, env: sigEnv, timeout: 60000 })
    assert.strictEqual(probe.status, 0, `${signal} probe 自身应正常结束：${probe.stdout}${probe.stderr}`)
    const out = JSON.parse(probe.stdout.trim().split('\n').pop())
    assert.strictEqual(out.started, true, `${signal}：夹具套件必须真的起跑（否则本用例没有验证对象）`)
    assert.ok(!out.exit.timeout, `${signal}：入口必须自行收敛（20s 内未退出）`)
    assert.strictEqual(out.exit.signal, null,
      `${signal}：入口被信号默认语义杀死（signal=${out.exit.signal}）⇒ 没有任何信号 handler，detached 套件成孤儿`)
    assert.strictEqual(out.exit.code, expectedCode,
      `${signal}：收尾退出码必须是 ${expectedCode}（被打断不等于通过；实测 ${out.exit.code}）`)
    assert.strictEqual(out.suiteAlive, false,
      `${signal}：套件进程（pid ${out.suitePid}）必须已死亡——detached 套件在自己进程组里，信号不转发就成孤儿`)
    assert.strictEqual(out.grandAlive, false,
      `${signal}：套件派生的孙进程（pid ${out.grandPid}）也必须已死亡——整组 SIGKILL 才能连后代一起收口`)
    assert.strictEqual(out.sizeLater, out.sizeAfterExit,
      `${signal}：入口退出后心跳仍在增长（${out.sizeAfterExit} → ${out.sizeLater} 字节）——` +
      '孤儿套件还在跑、还在写盘（C10-003 跨组交互）')
    console.log(`✅ ${signal} 收尾（run_unit_tests）：入口以 ${out.exit.code} 退出，套件（pid ${out.suitePid}）与孙进程（pid ${out.grandPid}）随进程组一起被清掉`)
  } finally {
    fs.rmSync(sigDir, { recursive: true, force: true })
  }
}

// 3d CI 变异任务走 stryker（不经 run_mutation.js 的 spawn），必须由 step env 抑制 summary 追加。
// 判据落在解析后的 YAML 字段上：找出「run 以 `npx stryker run` 开头」的每个 step，断言它的 env 里
// XBK_MUTATION_CHILD === '1'——不再按文本 indexOf 切 1500 字符再正则匹配（排版/注释都会影响那种判据）。
const mutationDoc = loadYaml('.github/workflows/mutation.yml')
const isStrykerStep = (step) => !!step && typeof step.run === 'string' && step.run.trim().startsWith('npx stryker run')
const mutationJob = Object.values(mutationDoc.jobs)
  .find(job => job && Array.isArray(job.steps) && job.steps.some(isStrykerStep))
assert.ok(mutationJob, 'mutation.yml 应包含 stryker 运行步骤（run: npx stryker run …）')
const strykerSteps = mutationJob.steps.filter(isStrykerStep)
for (const step of strykerSteps) {
  assert.strictEqual(step.env && step.env.XBK_MUTATION_CHILD, '1',
    `mutation.yml 的每个 stryker step 都必须设 XBK_MUTATION_CHILD=1（否则重复整表 append，几百次即撞 1MiB 上限）：${step.name}`)
}
// 步骤顺序（(4) 用）：同一条解析后的 step 清单里判序，不再拿文本偏移比大小。
const mutationStepAt = (pred) => mutationJob.steps.findIndex(pred)

// 3e 变异 job 的三条 CI 硬约束：① 缓存 key/restore-keys 必须是**回退后**的形态（PR #156 的「测试指纹
//    强制全量」改动已于 2026-09-19 回退，用户拍板）；② 剥离步不得再碰 reports/inc-*.json；
//    ③ artifact 收窄到 reports/mutation/ 并 fail-loud。
// 三处都是评审判定为真问题的位置，靠注释兜不住——每条都做成「改回旧形态立刻红」的靶向断言。
// ① 的方向已反转，理由（为什么回退；旧说法「测试一变就必须全量重跑」已不保留）：
//    该改动 ⓐ **拦不住真根因**——假 Killed 来自**共享缓存的并发串扰**，发生在**变异体运行期**、基线全程是绿的；
//    测试没变时测试指纹不变、主 key 依旧命中，故它对真根因完全无效。
//    ⓑ **跑不完**——真正全量下 app(2651) / utils(2402) / message-store(1692) 在 --concurrency 8 下仍需
//    ~7h / ~6.5h / ~4.5h，必然撞「变异测试」step 的 330min 被 杀；而 actions/cache 的保存是 post-if: success()
//    ⇒ **失败段不保存进度** ⇒ 那几段每轮从零开始、永久红。
//    ⓒ **前提已消失**——stryker.config.js 的 thresholds.break 已改 null（当前**无分数门禁**）⇒ 陈旧增量复用
//    不再能误导任何门禁，「为保护分数门禁而强制全量」这个理由本身就不成立。这是**有意接受的取舍**，不是遗漏。
// 断言只读**真实 YAML 行**（剔除注释行）：否则把证据写进注释、代码改回去也能骗过门禁，等于没修。
{
  // 注：indentOf / yamlOnly 与 assertCacheStep / assertCacheConfigIdentity 的**定义与正向调用**已前移到本文件
  //     顶部（见 `const mutationYml` 之后的「缓存身份门禁」段）——原因见那段注释：本机那条环境失败是致命的，
  //     纯字符串门禁留在本块内永远跑不到。下方靶向反例仍调用外层作用域里的同一个函数（断言语义一字未改）。
  // 从一个 step 的文本里取出 `run: |` 之后的 shell 正文（缩进深于 run: 的行），注释一律不算证据。
  // 注释行必须在这里剔除：只按缩进截断的话，把活动命令整行改成 `# node scripts/…` 后正文里仍带着
  // 命令原文，`includes('node scripts/mutation-report.js --strip')` 会被注释满足——CI 实际不再剥离、
  // 套件却全绿（本段旧实现正是如此，反例见下方 (2) 的端到端回归）。
  const shellBodyOf = (stepText) => {
    const lines = stepText.split('\n')
    const runAt = lines.findIndex(l => l.trim() === 'run: |')
    if (runAt < 0) return null
    const runIndent = indentOf(lines[runAt])
    const body = []
    for (let i = runAt + 1; i < lines.length; i++) {
      if (lines[i].trim() === '' || indentOf(lines[i]) <= runIndent) break
      if (lines[i].trim().startsWith('#')) continue // shell 注释不是证据
      body.push(lines[i])
    }
    return body.join('\n')
  }
  const stepEndIn = (text, at, nameLen) => {
    const next = text.indexOf('\n      - name: ', at + nameLen)
    return next > 0 ? next : text.length
  }
  const stepEndAfter = (at, nameLen) => stepEndIn(mutationYml, at, nameLen)
  // 新增反例夹具用的布尔断言助手：只返回「是否按预期文案抛错」，避免新增「源码文本 vs 字面量」断言
  // （check:assert-style 基线只减不增）。
  const ymlRejectedWith = (ymlText, re) => {
    try {
      assertCacheConfigIdentity(ymlText)
      return false
    } catch (err) {
      return re.test(err.message)
    }
  }

  // (1b 反例·正交多变体) 分别把 key / 兜底里的档位段、deps 段去掉，或把 src 段塞回兜底
  //     ⇒ assertCacheConfigIdentity 必须红。每个变体各自只动一行，且带「夹具真的改到了目标行」的前置断言；
  //     每条 assert.throws 都锚在该变体真正触发的那条断言的正则上。
  {
    const cfgSeg = '${' + '{ matrix.config }}-'
    const depsSeg = '-deps-${' + '{ steps.deps-fingerprint.outputs.hash }}' + '-'
    // 变体 C：只去掉 key 里的档位段 ⇒ 「缓存 key 的档位段必须…」必须红
    {
      const keyOnly = mutationYml.replace(/^([ \t]*)key: (stryker-\$\{\{ matrix\.name \}\}-cfg-)\$\{\{ matrix\.config \}\}-/m, '$1key: $2')
      assert.notStrictEqual(keyOnly, mutationYml,
        '变体 C 夹具必须真的从 key 行去掉了档位段（没改成本回归形同虚设）')
      const keyLineC = keyOnly.split('\n').find(l => /^[ \t]*key:\s/.test(l))
      assert.ok(keyLineC && !keyLineC.includes(cfgSeg) && keyLineC.includes('-cfg-$' + '{' + '{ hashFiles('),
        '变体 C 夹具中 key 行应已无档位段、但仍保留 -cfg- 与配置指纹（否则反例证明的不是「档位名被锁」）')
      const restoreLineC = keyOnly.split('\n').find(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
      assert.ok(restoreLineC && restoreLineC.includes(cfgSeg),
        '变体 C 夹具不得改动兜底前缀（否则它就不是「只动 key」的正交变体）')
      assert.throws(() => assertCacheConfigIdentity(keyOnly), /缓存 key 的档位段必须是/,
        '只从缓存 key 里去掉 matrix.config 档位段后必须红：否则只改 config: 时 key 逐字节不变、跨档继承复活')
    }
    // 变体 D：只去掉兜底前缀里的档位段 ⇒ 「兜底前缀的档位段必须…」必须红
    {
      const restoreOnly = mutationYml.replace(/^([ \t]*)(stryker-\$\{\{ matrix\.name \}\}-cfg-)\$\{\{ matrix\.config \}\}-/m, '$1$2')
      assert.notStrictEqual(restoreOnly, mutationYml,
        '变体 D 夹具必须真的从兜底前缀去掉了档位段（没改成本回归形同虚设）')
      const restoreLineD = restoreOnly.split('\n').find(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
      assert.ok(restoreLineD && !restoreLineD.includes(cfgSeg) && restoreLineD.includes('-cfg-$' + '{' + '{ hashFiles('),
        '变体 D 夹具中兜底前缀应已无档位段、但仍保留 -cfg- 与配置指纹')
      const keyLineD = restoreOnly.split('\n').find(l => /^[ \t]*key:\s/.test(l))
      assert.ok(keyLineD && keyLineD.includes(cfgSeg),
        '变体 D 夹具不得改动 key 行（否则它就不是「只动兜底」的正交变体）')
      assert.throws(() => assertCacheConfigIdentity(restoreOnly), /兜底前缀的档位段必须是/,
        '只从兜底前缀里去掉 matrix.config 档位段后必须红：兜底路径同样会恢复另一档的 inc，只锁 key 不够')
    }
    // 变体 E：只去掉 key 指纹里的 `scripts/tap-shim.js` ⇒ 「缓存 key 的配置指纹必须含…」必须红
    {
      const SHIM = ", 'scripts/tap-shim.js'"
      const lines = mutationYml.split('\n')
      const ki = lines.findIndex(l => /^[ \t]*key: stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
      assert.ok(ki >= 0, '变体 E 必须能在真实 mutation.yml 里定位到 key 行')
      const keyNoShim = lines[ki].replace(SHIM, '')
      assert.notStrictEqual(keyNoShim, lines[ki], '变体 E 夹具必须真的从 key 指纹里删掉了 scripts/tap-shim.js')
      const linesE = lines.slice()
      linesE[ki] = keyNoShim
      const ymlE = linesE.join('\n')
      assert.ok(ymlE.includes('scripts/tap-shim.js'), '变体 E 只动 key 行，兜底指纹仍应保留 shim（保证正交）')
      assert.throws(() => assertCacheConfigIdentity(ymlE), /缓存 key 的配置指纹必须含/,
        '只把 scripts/tap-shim.js 从 key 指纹里删掉后必须红：否则 shim 变更不会让缓存失效、旧覆盖归因被复用')
    }
    // 变体 F：只去掉兜底指纹里的 `scripts/tap-shim.js` ⇒ 「兜底前缀的配置指纹必须含…」必须红
    {
      const SHIM = ", 'scripts/tap-shim.js'"
      const lines = mutationYml.split('\n')
      const ri = lines.findIndex(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-.*hashFiles\(/.test(l))
      assert.ok(ri >= 0, '变体 F 必须能在真实 mutation.yml 里定位到兜底前缀行')
      const restoreNoShim = lines[ri].replace(SHIM, '')
      assert.notStrictEqual(restoreNoShim, lines[ri], '变体 F 夹具必须真的从兜底指纹里删掉了 scripts/tap-shim.js')
      const linesF = lines.slice()
      linesF[ri] = restoreNoShim
      const ymlF = linesF.join('\n')
      assert.ok(ymlF.includes('scripts/tap-shim.js'), '变体 F 只动兜底行，key 指纹仍应保留 shim（保证正交）')
      assert.throws(() => assertCacheConfigIdentity(ymlF), /兜底前缀的配置指纹必须含/,
        '只把 scripts/tap-shim.js 从兜底指纹里删掉后必须红：主 key 未命中时兜底仍会恢复按旧归因算出的 inc')
    }
    // 变体 J：只去掉 key 指纹里的 `scripts/tap-shim-cov.js` ⇒ 「缓存 key 的配置指纹必须含…」必须红
    {
      const ymlJ = mutationYml.replace(/^([ \t]*key: .*?), 'scripts\/tap-shim-cov\.js'/m, '$1')
      assert.ok(ymlRejectedWith(ymlJ, /缓存 key 的配置指纹必须含/),
        '只把 scripts/tap-shim-cov.js 从 key 指纹里删掉后必须红（删不掉则同样判红）：' +
        '覆盖合并逻辑变更却复用按旧归并算出的 inc 是静默错误')
    }
    // 变体 K：只去掉兜底指纹里的 `scripts/tap-child-coverage-bridge.js` ⇒ 「兜底前缀的配置指纹必须含…」必须红
    {
      const ymlK = mutationYml.replace(/^([ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-.*?), 'scripts\/tap-child-coverage-bridge\.js'/m, '$1')
      assert.ok(ymlRejectedWith(ymlK, /兜底前缀的配置指纹必须含/),
        '只把 scripts/tap-child-coverage-bridge.js 从兜底指纹里删掉后必须红（删不掉则同样判红）：' +
        'bridge 变更后兜底仍会恢复按旧归因算出的 inc')
    }
    // 变体 L：只去掉 key 指纹里的 `scripts/tap-child-coverage-bridge.js` ⇒ 「缓存 key 的配置指纹必须含…」必须红
    {
      const ymlL = mutationYml.replace(/^([ \t]*key: .*?), 'scripts\/tap-child-coverage-bridge\.js'/m, '$1')
      assert.ok(ymlRejectedWith(ymlL, /缓存 key 的配置指纹必须含/),
        '只把 scripts/tap-child-coverage-bridge.js 从 key 指纹里删掉后必须红（删不掉则同样判红）：' +
        'bridge 变更不会让缓存失效、旧覆盖归因被复用')
    }
    // 变体 M：只调换 key 指纹里两个覆盖模块的先后顺序 ⇒ 「缓存 key 的配置指纹必须含…」必须红（顺序是逐字身份的一部分）
    {
      const ymlM = mutationYml.replace(
        /^([ \t]*key: .*?)'scripts\/tap-shim-cov\.js', 'scripts\/tap-child-coverage-bridge\.js'/m,
        "$1'scripts/tap-child-coverage-bridge.js', 'scripts/tap-shim-cov.js'"
      )
      assert.ok(ymlRejectedWith(ymlM, /缓存 key 的配置指纹必须含/),
        '只调换两个覆盖模块在 key 指纹里的先后顺序后必须红（未调换则同样判红）：' +
        '顺序不稳定会让同一内容算出不同缓存身份')
    }
    // 变体 G：只从 key 去掉 deps 段 ⇒ 「缓存 key 必须含 -deps-…」必须红（兜底保持原样，保证正交）
    {
      const lines = mutationYml.split('\n')
      const ki = lines.findIndex(l => /^[ \t]*key: stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
      assert.ok(ki >= 0, '变体 G 必须能在真实 mutation.yml 里定位到 key 行')
      const keyNoDeps = lines[ki].replace(depsSeg, '')
      assert.notStrictEqual(keyNoDeps, lines[ki],
        '变体 G 夹具必须真的从 key 行删掉了 deps 段（没改成本回归形同虚设）')
      const linesG = lines.slice()
      linesG[ki] = keyNoDeps
      const ymlG = linesG.join('\n')
      const keyLineG = ymlG.split('\n').find(l => /^[ \t]*key:\s/.test(l))
      assert.ok(keyLineG && !keyLineG.includes('-deps-') && keyLineG.includes(cfgSeg) && keyLineG.includes('scripts/tap-shim.js'),
        '变体 G 夹具中 key 行应已无 deps 段、但仍保留 -cfg- 档位段与配置指纹')
      const restoreLineG = ymlG.split('\n').find(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
      assert.ok(restoreLineG && restoreLineG.includes(depsSeg),
        '变体 G 夹具不得改动兜底前缀（否则它就不是「只动 key」的正交变体）')
      assert.throws(() => assertCacheConfigIdentity(ymlG), /缓存 key 必须含/,
        '只从缓存 key 里去掉 deps 段后必须红：否则 package-lock.json 变化（依赖升级）不会换掉缓存身份')
    }
    // 变体 H：只从兜底前缀去掉 deps 段 ⇒ 「兜底前缀必须含与 key…」必须红（key 行保持不动，保证正交）
    {
      const lines = mutationYml.split('\n')
      const ri = lines.findIndex(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-.*hashFiles\(/.test(l))
      assert.ok(ri >= 0, '变体 H 必须能在真实 mutation.yml 里定位到兜底前缀行')
      const restoreNoDeps = lines[ri].replace(depsSeg, '')
      assert.notStrictEqual(restoreNoDeps, lines[ri],
        '变体 H 夹具必须真的从兜底前缀删掉了 deps 段（没改成本回归形同虚设）')
      const linesH = lines.slice()
      linesH[ri] = restoreNoDeps
      const ymlH = linesH.join('\n')
      const restoreLineH = ymlH.split('\n').find(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
      assert.ok(restoreLineH && !restoreLineH.includes('-deps-') && restoreLineH.includes(cfgSeg) && restoreLineH.includes('scripts/tap-shim.js'),
        '变体 H 夹具中兜底前缀应已无 deps 段、但仍保留 -cfg- 档位段与配置指纹')
      const keyLineH = ymlH.split('\n').find(l => /^[ \t]*key:\s/.test(l))
      assert.ok(keyLineH && keyLineH.includes(depsSeg),
        '变体 H 夹具不得改动 key 行（否则 assert.throws 可能命中 key 半边的文案，反例就不再证明兜底被锁）')
      assert.throws(() => assertCacheConfigIdentity(ymlH), /兜底前缀必须含与 key/,
        '只从兜底前缀里去掉 deps 段后必须红：主 key miss 时兜底仍把旧 inc 复原，而 differ 不认识依赖版本 ⇒ ' +
        '依赖升级被静默 100% 复用（实测 run 35775812104 / issue #167）')
    }
    // 变体 I：把 src 段塞回兜底前缀（旧形态的反向退化）⇒ 「兜底前缀不得含 -src-」必须红
    {
      const srcSeg = '-src-${' + '{ hashFiles(matrix.src) }}-'
      const lines = mutationYml.split('\n')
      const ri = lines.findIndex(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-.*hashFiles\(/.test(l))
      assert.ok(ri >= 0, '变体 I 必须能在真实 mutation.yml 里定位到兜底前缀行')
      const srcBack = lines[ri].replace(/-[ \t]*$/, '') + srcSeg
      assert.notStrictEqual(srcBack, lines[ri], '变体 I 夹具必须真的把 src 段塞回了兜底前缀')
      const linesI = lines.slice()
      linesI[ri] = srcBack
      const ymlI = linesI.join('\n')
      const restoreLineI = ymlI.split('\n').find(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
      assert.ok(restoreLineI && restoreLineI.includes('-src-') && restoreLineI.includes(depsSeg),
        '变体 I 夹具中兜底前缀应含 -src- 且仍保留 deps 段（否则它触发的就不是「不得含 -src-」那条）')
      const keyLineI = ymlI.split('\n').find(l => /^[ \t]*key:\s/.test(l))
      assert.ok(keyLineI && keyLineI.includes(depsSeg),
        '变体 I 夹具不得改动 key 行（否则 assert.throws 可能命中 key 半边的文案，反例就不再证明兜底不得带 src）')
      assert.throws(() => assertCacheConfigIdentity(ymlI), /兜底前缀不得含/,
        '把源指纹段塞回兜底前缀后必须红：兜底带 src 就等于永不兜底（主 key miss 时无可恢复）或跨源继承')
    }
  }

  // (1 反例·靶向) 拆成**两个正交变体**，各自只动一个目标行。为什么必须拆：旧夹具用一条
  //     `/^([ \t]*)key: stryker-${{ matrix.name }}-.*$/m` 把 key 整行改写成 `-tests-` 形态（`-cfg-`
  //     连同配置指纹一起被删掉），于是紧随其后那条 `^[ \t]*stryker-${{ matrix.name }}-cfg-.*$` 的兜底替换
  //     **匹配不到**、夹具里兜底仍是原样；而 `assert.throws(…, /不含 -tests-/)` 靠 key 半边照样通过
  //     ⇒ 那条反例只证明了 key 被锁、**没有**证明兜底被锁（兜底实际由正向 deepStrictEqual 兜住，
  //     但「反例覆盖两个方向」这件事此前是假的）。拆开后每个变体都带「夹具真的改到了目标行」的前置断言。
  {
    const EXPR_OPEN = '${'
    // 变体 A：**只**把 key 改回 PR #156 的含测试指纹形态 ⇒ key 断言必须红（兜底保持原样，保证正交）
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-cache-key-'))
      try {
        const fixture = path.join(dir, 'mutation.yml')
        const fingerprintKey = 'key: stryker-' + EXPR_OPEN + '{ matrix.name }}-tests-' + EXPR_OPEN + "{ hashFiles('test_*.js') }}-src-" + EXPR_OPEN + "{ hashFiles('package-lock.json', 'stryker.config.js', 'run_mutation.js', matrix.src) }}"
        const keyRegressed = mutationYml.replace(/^([ \t]*)key: stryker-\$\{\{ matrix\.name \}\}-.*$/m, (m, ind) => ind + fingerprintKey)
        assert.notStrictEqual(keyRegressed, mutationYml,
          '变体 A 夹具必须真的把 key 改成了含测试指纹的形态（没改成本回归形同虚设）')
        const keyLineA = keyRegressed.split('\n').find(l => /^[ \t]*key:\s/.test(l))
        assert.ok(keyLineA && keyLineA.includes('-tests-'),
          '变体 A 夹具中 key 行必须带 -tests- 段（否则反例证明的不是「改回指纹形态会红」）')
        const restoreLineA = keyRegressed.split('\n').find(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-cfg-/.test(l))
        assert.ok(restoreLineA,
          '变体 A 夹具不得改动兜底前缀（否则它就不是「只动 key」的正交变体，也就证明不了 key 半边被锁）')
        fs.writeFileSync(fixture, keyRegressed)
        assert.throws(() => assertCacheStep(fs.readFileSync(fixture, 'utf8')),
          /不含 -tests-/,
          '只把缓存 key 改回含测试指纹的形态后必须红：断言锁定的就是「key 不含测试指纹」这一形态')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
    // 变体 B：**只**把兜底前缀退回裸 `stryker-<段>-` ⇒ 兜底 deepStrictEqual 必须红。
    //           key 行保持不动 ⇒ 不可能再靠 key 半边的 `-tests-` 文案蒙混过关，这条反例只可能由兜底断言来红。
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-cache-restore-'))
      try {
        const fixture = path.join(dir, 'mutation.yml')
        const bareRestore = 'stryker-' + EXPR_OPEN + '{ matrix.name }}-'
        const restoreRegressed = mutationYml.replace(/^([ \t]*)stryker-\$\{\{ matrix\.name \}\}-cfg-.*$/m, (m, ind) => ind + bareRestore)
        assert.notStrictEqual(restoreRegressed, mutationYml,
          '变体 B 夹具必须真的把兜底前缀退回了裸前缀形态（没改成本回归形同虚设）')
        const restoreLineB = restoreRegressed.split('\n').find(l => /^[ \t]*stryker-\$\{\{ matrix\.name \}\}-$/.test(l))
        assert.ok(restoreLineB,
          '变体 B 夹具中兜底前缀应是裸的 `stryker-$' + '{' + '{ matrix.name }}-`（否则反例证明的不是「兜底被锁」）')
        const keyLineB = restoreRegressed.split('\n').find(l => /^[ \t]*key:\s/.test(l))
        assert.ok(keyLineB && !keyLineB.includes('-tests-'),
          '变体 B 夹具不得改动 key 行（否则 assert.throws 可能命中 key 的 `不含 -tests-` 文案，反例就不再证明兜底被锁）')
        fs.writeFileSync(fixture, restoreRegressed)
        assert.throws(() => assertCacheStep(fs.readFileSync(fixture, 'utf8')),
          /restore-keys 必须是/,
          '只把兜底前缀退回裸 `stryker-<段>-` 后必须红：裸前缀会让 TAP 段恢复 command 档遗留 inc（core 对 inc ' +
          '零校验），而旧反例完全看不见这一方向——它把 key 一起改掉后，兜底替换根本匹配不到')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }

  // (2) 剥离步不得再把 reports/inc-*.json 塞回去：inc 是**下一次运行** incremental-differ 的复用输入，
  //     statusReason 会被原样透传进新产出的 JSON/HTML；在这里置空串，等于让「被复用的变异体为什么
  //     存活/报错」永久丢失（与既有「不动 mutation.html」完全同一条理由）。只允许剥机器报告 mutation.json。
  //     抽成按文本取用的函数，是为了让紧随其后的反例在**同一套提取+断言代码**上跑真实 workflow 的变异副本。
  const assertStripStep = (ymlText) => {
    const stripName = '- name: 剥离报告中的 statusReason（artifact/缓存瘦身）'
    const stripAt = ymlText.indexOf(stripName)
    assert.ok(stripAt >= 0, 'mutation.yml 必须存在「剥离报告中的 statusReason」步骤')
    const stripStep = ymlText.slice(stripAt, stepEndIn(ymlText, stripAt, stripName.length))
    const stripScript = shellBodyOf(stripStep)
    assert.ok(stripScript !== null, '剥离步骤必须以 `run: |` 执行 shell（否则无从核对剥离目标）')
    assert.ok(stripScript.includes('reports/mutation/mutation.json'),
      '剥离 shell 必须仍覆盖 `reports/mutation/mutation.json`（该字段的机器报告冗余照旧剥离，消费方语义零变化）')
    assert.ok(!stripScript.includes('reports/inc-'),
      '剥离 shell 不得再出现 `reports/inc-*.json`（重新塞回去即红）：inc 是下一次运行的增量复用输入，' +
      '把 statusReason 置空会让被复用变异体的存活/报错原因永久丢失（Qodo Medium / Observability）')
    assert.ok(stripScript.includes('node scripts/mutation-report.js --strip'),
      '剥离必须经生产 CLI（node scripts/mutation-report.js --strip）执行，不得内联脚本')
  }
  assertStripStep(mutationYml)

  // (2 反例·端到端) 注释不能当证据：把真实 mutation.yml 里**活动**的剥离命令整行改成 shell 注释
  //     （注释文本原样保留命令），落成临时文件再读回，仍走上面同一套提取+断言 ⇒ 必须抛
  //     「剥离必须经生产 CLI」。过滤注释的那一步若被去掉，本反例会变红（断言骗得过门禁）。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-strip-comment-'))
    try {
      const fixture = path.join(dir, 'mutation.yml')
      const commented = mutationYml.replace(/(^[ \t]*)node scripts\/mutation-report\.js --strip/m,
        '$1# node scripts/mutation-report.js --strip')
      assert.notStrictEqual(commented, mutationYml,
        '反例夹具必须真的把活动命令行改成了注释（没改成本回归形同虚设）')
      assert.ok(/^[ \t]*# node scripts\/mutation-report\.js --strip/m.test(commented) &&
        !/^[ \t]*node scripts\/mutation-report\.js --strip/m.test(commented),
      '夹具中该命令应只剩注释形态（否则反例证明的不是「注释骗不过去」）')
      fs.writeFileSync(fixture, commented)
      assert.throws(() => assertStripStep(fs.readFileSync(fixture, 'utf8')),
        /剥离必须经生产 CLI/,
        '活动命令被改成注释后必须红：注释行不得再满足正向断言（旧实现只按缩进截断，注释里的命令原文照样入选）')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // (3) 「上传变异报告」的 path 必须收窄为 reports/mutation/ 并 fail-loud：reports/ 会把**未剥离**的
  //     inc-*.json 一起打包（artifact 侧无消费方，纯白带体积），而 stryker 没产出报告时还会静默上传一个
  //     只含 inc 的 artifact，把「缺段」拖到汇总 job 才暴露。
  const uploadName = '- name: 上传变异报告'
  const uploadAt = mutationYml.indexOf(uploadName)
  assert.ok(uploadAt >= 0, 'mutation.yml 必须存在「上传变异报告」步骤')
  const uploadLines = yamlOnly(mutationYml.slice(uploadAt, stepEndAfter(uploadAt, uploadName.length)))
  const uploadPath = uploadLines.find(l => /^\s*path:/.test(l))
  assert.ok(uploadPath, '「上传变异报告」必须声明 path')
  assert.strictEqual(uploadPath.trim(), 'path: reports/mutation/',
    '「上传变异报告」的 path 必须是 `reports/mutation/`：改回 `reports/` 会把未剥离的 inc-*.json 一起打包' +
    '（artifact 侧无消费方），同时失去「stryker 没产出报告 ⇒ 上传响亮变红」的 fail-loud 语义')
  const noFiles = uploadLines.find(l => /^\s*if-no-files-found:/.test(l))
  assert.ok(noFiles && noFiles.trim() === 'if-no-files-found: error',
    '「上传变异报告」必须带 `if-no-files-found: error`：stryker 崩溃/未产出报告时不得静默上传一个只含 inc 的 artifact')

  // (4) fail-closed 守卫 step 必须存在、带 if: always()、经生产 CLI 调用，且位于 stryker 之后、上传之前。
  //     撤回分数门禁（thresholds.break = null）后，守卫是唯一的恒常判据：把它删掉/挪到上传之后/改成内联脚本，
  //     都会让「全 RuntimeError / 空报告 / 报告缺失」重新变成静默假绿——而门禁自身没有门禁，所以在这里锁死。
  {
    const guardName = '- name: 变异报告 fail-closed 守卫（' + '${' + '{ matrix.name }}）'
    const guardAt = mutationYml.indexOf(guardName)
    assert.ok(guardAt >= 0,
      'mutation.yml 必须存在「变异报告 fail-closed 守卫」step：它是撤回分数门禁后唯一的恒常判据，被删掉即静默假绿')
    const guardText = mutationYml.slice(guardAt, stepEndAfter(guardAt, guardName.length))
    const guardLines = yamlOnly(guardText)
    assert.ok(guardLines.some(l => /^\s*if:\s*always\(\)/.test(l)),
      '守卫 step 必须带 `if: always()`：stryker 失败/超时时同样要判一遍（否则最该判的场合反而不判）')
    assert.ok(guardLines.some(l => l.includes('node scripts/mutation-guard.js')),
      '守卫必须经生产 CLI `node scripts/mutation-guard.js` 调用，不得内联脚本（内联逻辑会与用例/文档漂移）')
    assert.ok(/--segment\s+"?\$\{\{\s*matrix\.name\s*\}\}"?/.test(guardText),
      '守卫必须带 --segment "$' + '{' + '{ matrix.name }}"：失败输出要能直接指出是哪一段')
    // 顺序按解析后的 step 清单判（同一条 mutationJob.steps），不再拿三处文本偏移比大小。
    const strykerAt = mutationStepAt(isStrykerStep)
    const guardStepAt = mutationStepAt(step => typeof step.name === 'string' && step.name.startsWith('变异报告 fail-closed 守卫'))
    const uploadStepAt = mutationStepAt(step => typeof step.name === 'string' && step.name.startsWith('上传变异报告'))
    assert.ok(strykerAt >= 0 && guardStepAt > strykerAt && uploadStepAt > guardStepAt,
      '守卫必须位于 stryker step 之后、上传 artifact 之前（stryker 之前无报告可判；上传之后失败已无意义）')
  }
  // (5) statusReason 在上传前被剥离 ⇒ artifact 里的机器报告再也解释不了「这个变异体为什么存活/报错」；
  //     而 tap-runner 对空 TAP 流只返回 ok（tap-parser 对空 stdout 判 ok:true / skipReason:"no tests found"）
  //     ⇒ 该段测试一个都没跑、全部变异体记 Survived/NoCoverage，报告与「测试跑过但没杀掉」完全同形。
  //     C10-008 要求上传前落一份**未剥离**的摘要（随 artifact 到汇总 job），并把「TAP 档 + 零测试 + 有变异体」
  //     单独判红。抽成函数以便对真实 workflow 的变异副本跑反例。
  //     C10-008 **返工**：判据必须是「shim 成功投递的 TAP 点数 = 0」，不是报告里的 tests 条数——
  //     tap-runner 对每个测试文件无条件合成 1 条 TestResult（id/name 都是文件名）⇒ 真·空流时 tests
  //     = 文件数（本仓 66），旧判据只在「一个文件都没跑」时才成立（等于没判）。tapPoints 由 tap-shim
  //     逐文件写进 XBK_TAP_POINTS_LOG（dry run），本步聚合。
  //     返回 shell 正文，供紧随其后的**可执行**用例（喂真实形态夹具跑这一步）复用同一份提取结果。
  const assertStatusReasonEvidence = (ymlText) => {
    const srName = '- name: 记录 statusReason 摘要与 TAP 空流表征（' + '${' + '{ matrix.name }}）'
    const srAt = ymlText.indexOf(srName)
    assert.ok(srAt >= 0,
      'mutation.yml 必须存在「记录 statusReason 摘要与 TAP 空流表征」step：剥离后 artifact 里无法回溯原因、也无空流表征')
    const srText = ymlText.slice(srAt, stepEndIn(ymlText, srAt, srName.length))
    const srLines = yamlOnly(srText)
    assert.ok(srLines.some(l => /^\s*if:\s*always\(\)/.test(l)),
      '摘要 step 必须带 if: always()：stryker 失败/超时时同样要落证据（那时最需要它）')
    const srScript = shellBodyOf(srText)
    assert.ok(srScript !== null, '摘要 step 必须以 `run: |` 执行 shell')
    assert.ok(srScript.includes('reports/mutation/status-reason-summary.json'),
      '摘要必须落 reports/mutation/status-reason-summary.json（只有落在上传目录里才能随 artifact 留档）')
    assert.ok(/statusReason/.test(srScript),
      '摘要必须真的读取 statusReason：剥离步之后该字段全是空串，事后再算就是自欺')
    assert.match(srScript, /if \[ ! -f reports\/mutation\/mutation\.json \]/,
      '无报告时必须显式跳过且不新建文件：多出一个文件会让上传步的 if-no-files-found: error 失效')
    assert.ok(/emptyTapStream/.test(srScript), '摘要必须计算 emptyTapStream（TAP 档 TAP 点数为 0）')
    // 判据必须是 tapPoints（shim 成功投递的点数），不得退回报告里的 tests 条数
    assert.ok(/\$tap\.points == 0/.test(srScript),
      'emptyTapStream 必须按 $tap.points == 0 判（C10-008：报告里的 tests 条数在真·空流时等于文件数，判不出来）')
    assert.ok(!/tests\[\]\?\] \| length\) == 0/.test(srScript),
      '空流判据不得退回 `[.testFiles[]?.tests[]?] | length == 0`：tap-runner 每文件无条件合成 1 条 TestResult，真·空流时该值 = 66')
    assert.match(srScript, /--argjson tap "\$TAP_AGG"/,
      '摘要必须把 TAP 点聚合结果以 --argjson tap 传进 jq（否则 tapPoints 无从取值）')
    // 记录通道：两处必须指向同一条 runner.temp 路径（stryker step 注入给 shim，本步读回来）
    const tapLogLine = 'XBK_TAP_POINTS_LOG: $' + '{{ runner.temp }}/tap-points.jsonl'
    assert.ok(srLines.some(l => l.trim() === tapLogLine),
      '摘要 step 必须声明 ' + tapLogLine + '（与 shim 写的同一条路径，否则永远读到 0 条记录）')
    const strykerAt = ymlText.indexOf('- name: 变异测试（')
    assert.ok(strykerAt >= 0, '找不到「变异测试」step')
    const strykerText = ymlText.slice(strykerAt, stepEndIn(ymlText, strykerAt, '- name: 变异测试（'.length))
    assert.ok(yamlOnly(strykerText).some(l => l.trim() === tapLogLine),
      '「变异测试」step 必须把同一条 XBK_TAP_POINTS_LOG 注入给 shim（被 spawn 的测试进程继承 step env）——' +
      '缺了它 ⇒ 一条记录都不写 ⇒ 每个 TAP 段按 fail-closed 判红')
    assert.ok(!/XBK_TAP_POINTS_LOG:\s*reports\//.test(ymlText),
      'TAP 点记录不得落在 reports/ 下：path: reports 会把它缓存跨运行，reports/mutation/ 则会让崩溃段多出一个文件、' +
      '把上传步的 if-no-files-found: error 降级')
    assert.match(srScript, /if \[ "\$EMPTY_TAP" = "true" \][\s\S]*?exit 1/,
      '空 TAP 流必须响亮判红（exit 1）：否则整段「零测试」会被当成「测试跑过、没杀掉」的假绿')
    // 顺序：复用状态 → 摘要（剥离前取 reason）→ 剥离 → 上传
    const reuseAt = ymlText.indexOf('- name: 记录本段增量复用状态')
    const stripAt2 = ymlText.indexOf('- name: 剥离报告中的 statusReason')
    const uploadAt2 = ymlText.indexOf('- name: 上传变异报告')
    assert.ok(reuseAt >= 0 && stripAt2 >= 0 && uploadAt2 >= 0, '找不到复用/剥离/上传 step，顺序无从核对')
    assert.ok(srAt > reuseAt && srAt < stripAt2,
      '摘要必须在剥离 step 之前（剥离会重写 mutation.json 的 statusReason）：先剥离再取 reason 等于拿到一片空串')
    assert.ok(stripAt2 < uploadAt2, '剥离必须在上传之前：artifact 取的是上传时刻的磁盘状态')
    return srScript
  }
  const statusReasonScript = assertStatusReasonEvidence(mutationYml)

  // (5 反例·靶向) 把「无报告不新建」的守卫改成 if false（等价于去掉守卫）⇒ 必须红：崩溃段会因多出
  //     摘要文件而让上传步的 fail-loud 失效（stryker 没产出报告不再由上传自身响亮变红）。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-sr-guard-'))
    try {
      const fixture = path.join(dir, 'mutation.yml')
      const unguarded = mutationYml.replace('if [ ! -f reports/mutation/mutation.json ]; then', 'if false; then')
      assert.notStrictEqual(unguarded, mutationYml, '反例夹具必须真的改掉了「无报告即跳过」的守卫')
      fs.writeFileSync(fixture, unguarded)
      assert.throws(() => assertStatusReasonEvidence(fs.readFileSync(fixture, 'utf8')),
        /无报告时必须显式跳过/, '去掉「无报告不新建」守卫后必须红（否则崩溃段的 fail-loud 被降级）')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // (5·可执行判据) C10-008：直接执行 mutation.yml 里这一步的 shell 正文（不是复述它的正则），喂
  //     **tap-runner 真实形态**的夹具。真·空流长什么样（tap-runner@10.0.0 tap-test-runner.js 已核对）：
  //     tapResultToTestResult 对每个测试文件**无条件**合成 1 条 TestResult（id/name 都是文件名），
  //     空 stdout 被 tap-parser 判 {ok:true, skipReason:"no tests found"} ⇒ 报告里 tests=66、全绿、
  //     变异体全 Survived。旧判据（tests == 0）在这份输入上**放行**——下面第一条断言先把这一点钉死，
  //     否则这份夹具证明不了任何东西（夹具又退回自造 tests:0 时它会立刻红）。
  {
    // S08（闸门 B 返工）：同一条 Sonar S4036 在本仓的既定口径是「纯 JS 扫 PATH → 绝对路径 spawn、
    // 不挂 NOSONAR 压制」——见 scripts/check-ci-static.js 头注（PR #207）与 test_install_hooks.js
    // 对 git 的同款解析。此处复用 resolveTool：既不按名 spawn（命令解析依赖 PATH），也不写死某个
    // 宿主的固定路径（Linux /usr/bin、macOS /opt/homebrew/bin、Termux $PREFIX/bin 各不相同）。
    const jq = resolveTool('jq')
    assert.ok(jq, '未能在 PATH 中找到 jq（CI 的 ubuntu-latest 预装 jq）；jq 不可用时无从核对 workflow 判据，按失败计')
    const jqProbe = spawnSync(jq, ['--version'], { encoding: 'utf8' })
    assert.strictEqual(jqProbe.status, 0,
      '本用例用 jq 执行 workflow 的真实判据（CI 的 ubuntu-latest 预装 jq）；jq 不可用时无从核对，按失败计')
    // 夹具构造：只允许「每文件 1 条 TestResult」这一种真实形态（刻意不提供 tests:0 的入口）
    const tapRunnerReport = (fileCount, runner) => {
      const testFiles = {}
      for (let i = 0; i < fileCount; i++) {
        testFiles['test_case_' + i + '.js'] = { tests: [{ id: String(i), name: 'test_case_' + i + '.js' }] }
      }
      return {
        schemaVersion: '1.0',
        config: { testRunner: runner },
        files: {
          'xbk_utils.js': {
            mutants: [
              { id: '0', status: 'Survived', statusReason: '' },
              { id: '1', status: 'Survived', statusReason: '' },
              { id: '2', status: 'NoCoverage', statusReason: '' }
            ]
          }
        },
        testFiles
      }
    }
    // 跑真实 step 正文：cwd 里造 reports/mutation/mutation.json（报告已产出），记录文件按参数造
    const runStatusReasonStep = (report, records) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-sr-step-'))
      try {
        fs.mkdirSync(path.join(dir, 'reports', 'mutation'), { recursive: true })
        fs.writeFileSync(path.join(dir, 'reports', 'mutation', 'mutation.json'), JSON.stringify(report))
        const logPath = path.join(dir, 'tap-points.jsonl')
        if (records) fs.writeFileSync(logPath, records.map(r => JSON.stringify(r) + '\n').join(''))
        const r = spawnSync('/bin/bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', statusReasonScript],
          { cwd: dir, encoding: 'utf8', env: { ...baseEnv, SEGMENT: 'probe', GITHUB_SHA: 'deadbeef', XBK_TAP_POINTS_LOG: logPath } })
        const summaryPath = path.join(dir, 'reports', 'mutation', 'status-reason-summary.json')
        const summary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, 'utf8')) : null
        return { status: r.status, stderr: r.stderr || '', stdout: r.stdout || '', summary }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
    const recordsFor = (n, points) => Array.from({ length: n }, (_, i) => ({ file: 'test_case_' + i + '.js', points, exit: 0 }))

    const emptyReport = tapRunnerReport(66, 'tap')
    const testsInReport = Object.values(emptyReport.testFiles).reduce((n, f) => n + f.tests.length, 0)
    assert.strictEqual(testsInReport, 66, '夹具必须按 tap-runner 语义给出 66 条 TestResult（每文件一条）')
    assert.ok(!/"tests":0/.test(JSON.stringify(emptyReport)), '夹具不得自造 tests:0 形态（真实报告不出现该形态）')
    const legacyFlags = emptyReport.config.testRunner === 'tap' && testsInReport === 0 &&
      emptyReport.files['xbk_utils.js'].mutants.length > 0
    assert.strictEqual(legacyFlags, false,
      '前提：旧判据（tests==0）在这份真·空流夹具上必须**放行**——放行正是 C10-008 的缺陷；若这里为 true，' +
      '说明夹具又退回「自造 tests:0」的形态，下面的用例就变成了同义反复')

    // ① 真·空流（66 条 TestResult、零记录）⇒ 必须红
    const empty = runStatusReasonStep(emptyReport, null)
    assert.notStrictEqual(empty.status, 0,
      '真·空流必须判红（旧判据在这里放行）：' + empty.stdout + empty.stderr)
    assert.strictEqual(empty.summary.emptyTapStream, true, '摘要必须把真·空流标成 emptyTapStream=true')
    assert.strictEqual(empty.summary.tests, 66,
      '同一份摘要里 tests 必须仍是 66——判红的原因只能是 tapPoints，不可能是「零文件」')
    assert.strictEqual(empty.summary.tapPoints, 0, '无记录时 tapPoints 必须是 0（fail-closed）')
    assert.match(empty.stderr, /成功投递的 TAP 点数为 0/, '判红输出必须点名是 TAP 点数，不是别的口径：' + empty.stderr)

    // ② 有记录但每个文件都 0 点（shim 投递失败）⇒ 仍必须红：判据是点数，不是记录条数
    const allZero = runStatusReasonStep(emptyReport, recordsFor(66, 0))
    assert.notStrictEqual(allZero.status, 0, '66 条记录、全部 0 点必须判红：' + allZero.stdout + allZero.stderr)
    assert.strictEqual(allZero.summary.tapPointZeroFiles, 66, '零点点数必须被点名（tapPointZeroFiles=66）')

    // ③ 正常跑（66 个文件各投递 1 个点）⇒ 必须绿，且 tapPoints 就是 66
    const healthy = runStatusReasonStep(tapRunnerReport(66, 'tap'), recordsFor(66, 1))
    assert.strictEqual(healthy.status, 0, '健康段必须绿：' + healthy.stdout + healthy.stderr)
    assert.strictEqual(healthy.summary.emptyTapStream, false, '健康段不得被判成空流')
    assert.strictEqual(healthy.summary.tapPoints, 66, 'tapPoints 必须等于成功投递的点数（66 个文件各 1 点）')

    // ④ command 档（无 TAP 记录是常态）⇒ 语义不变：不得判红
    const command = runStatusReasonStep(tapRunnerReport(66, 'command'), null)
    assert.strictEqual(command.status, 0, 'command 档不适用空流判据，必须保持绿：' + command.stdout + command.stderr)
    assert.strictEqual(command.summary.emptyTapStream, false, 'command 档的 emptyTapStream 必须为 false')
  }
}

console.log('✅ mutation.yml：缓存 key/兜底前缀为**回退后**形态（不含测试指纹；靶向反例已锁），剥离不含 inc，artifact 收窄为 reports/mutation/ 且 fail-loud；statusReason 摘要 + TAP 空流表征在剥离前落盘并判红（靶向反例已锁）')

// ── 矩阵 include 的行式解析：**单点实现**（C4-020）────────────────────────────
// 3i 的「逐段 runner 档位」与 3j 的「逐段 timeout_ms」原先各有一份 34/35 行、逐行同构的拷贝
// （归一化后 34 行里 24–28 行只差标识符/注释）。两份并存的实际风险：矩阵新增字段时要同时改两处，
// 漏一处就出现「一段有一段的判据」——而这种半绿没有任何门禁能发现。现在两个调用者只提供字段映射
// （YAML 键 → 条目字段名），解析口径只剩一份。语义与两份拷贝的并集保持一致（原口径，未放宽）：
//   · 只认活动行：`#` 注释行不是证据，缩进不深于 include: 的同级键即视为 include 块结束；
//   · `- ` 起新条目，其余条目字段逐行累积；fieldMap 之外的键一律忽略（各调用者只取自己那几个字段）；
//   · 值剥成对引号、剥裸标量的行内 `#` 注释；
//   · 未出现的字段保持 null（调用方据此区分「没声明」与「声明了空值」）。
// 边界：这是**测试侧**独立实现，不得改调生产 readMatrixRunnerConfigs（那会让断言退化成同义反复）。
const MATRIX_FIELDS_RUNNER = { name: 'name', config: 'config' }
const MATRIX_FIELDS_TIMEOUT = { name: 'name', timeout_ms: 'timeoutMs' }
function parseMatrixInclude (ymlText, fieldMap, label) {
  const lines = ymlText.split('\n')
  const includeAt = lines.findIndex(l => /^\s*include:\s*$/.test(l))
  assert.ok(includeAt >= 0, `mutation.yml 的 matrix 必须有 include 块（${label}无从核对即视为回归）`)
  const includeIndent = lines[includeAt].match(/^\s*/)[0].length
  const entries = []
  let cur = null
  for (let i = includeAt + 1; i < lines.length; i++) {
    const raw = lines[i]
    if (raw.trim() === '') continue
    const indent = raw.match(/^\s*/)[0].length
    // include 块结束：回到 steps: 等同级键（缩进不深于 include:）
    if (/^\s*[A-Za-z_][\w-]*:/.test(raw) && indent <= includeIndent) break
    if (raw.trim().startsWith('#')) continue // 注释不是证据
    let body = raw.trim()
    if (body.startsWith('-')) {
      const rest = body.slice(1).trim()
      if (rest === '' || rest.startsWith('#')) continue
      cur = {}
      for (const field of Object.values(fieldMap)) cur[field] = null
      entries.push(cur)
      body = rest
    }
    if (!cur) continue
    const colon = body.indexOf(':')
    if (colon <= 0) continue
    const key = body.slice(0, colon).trim()
    const field = fieldMap[key]
    if (!field) continue
    let value = body.slice(colon + 1).trim()
    if (value.startsWith('"') || value.startsWith("'")) value = value.slice(1, -1)
    const hash = value.indexOf('#') // 裸标量：行内注释从 # 开始
    if (hash !== -1) value = value.slice(0, hash).trim()
    cur[field] = value
  }
  return entries
}
const parseMatrixConfigs = (ymlText) => parseMatrixInclude(ymlText, MATRIX_FIELDS_RUNNER, '逐段 runner 档位')
const parseMatrixTimeouts = (ymlText) => parseMatrixInclude(ymlText, MATRIX_FIELDS_TIMEOUT, '逐段 timeout ')
// 单一实现的靶向锁：① 两个解析器都必须**委托**给同一实现（复制一份独立实现回来即红）；
// ② 同一份夹具（双键同条 + 引号 + 行内注释 + 块末回到同级键）必须被两条路径按同一口径归一，
//    且各自只取自己的字段——任一实现漂移（漏剥引号/漏剥注释/漏判块结束）都会被这里抓住。
{
  for (const [name, fn] of [['parseMatrixConfigs', parseMatrixConfigs], ['parseMatrixTimeouts', parseMatrixTimeouts]]) {
    assert.ok(fn.toString().includes('parseMatrixInclude'),
      `${name} 必须委托给单一实现 parseMatrixInclude：两份逐行同构的拷贝并存时，矩阵新增字段漏改一处就会出现` +
      '「一段有一段的判据」，而这种半绿没有任何门禁能发现（C4-020）')
  }
  const fixture = [
    'strategy:',
    '  matrix:',
    '    include:',
    '      - name: a  # 行内注释',
    '        config: "stryker.tap.config.js"',
    '        timeout_ms: 60000',
    '      - name: b',
    "        config: 'stryker.config.js'",
    '      - name: c',
    '        timeout_ms: 300000 # 行内注释',
    'steps:',
    '      - name: 块结束后的同名键不得被收进来'
  ].join('\n')
  assert.deepStrictEqual(parseMatrixConfigs(fixture), [
    { name: 'a', config: 'stryker.tap.config.js' },
    { name: 'b', config: 'stryker.config.js' },
    { name: 'c', config: null }
  ], '档位解析：剥引号/剥行内注释/缺字段留 null/include 块结束即停 的口径漂移（与 timeout 解析共用同一实现）')
  assert.deepStrictEqual(parseMatrixTimeouts(fixture), [
    { name: 'a', timeoutMs: '60000' },
    { name: 'b', timeoutMs: null },
    { name: 'c', timeoutMs: '300000' }
  ], 'timeout 解析：同一份夹具必须按同一口径归一（只取 name + timeout_ms，其余键忽略）')
  console.log('✅ 矩阵解析单点实现 parseMatrixInclude：档位/超时两条路径同一口径（委托 + 夹具对照），无第二份拷贝')
}

// 3i PR-1（CI 切 TAP 档）接线契约：报告路径 + 矩阵逐段 runner 档位。
// 为什么必须锁死（不是形式主义）：tap 配置把报告路径**显式**写成 stryker 默认值（stryker.tap.config.js 的
// jsonReporter/htmlReporter），而「报告 = reports/mutation/mutation.json|.html」是**五处**的共同前提——
// mutation.yml 的 fail-closed 守卫、紧随缓存恢复的 `rm -rf reports/mutation`、「记录本段增量复用状态」的
// reuse.json 落盘闸门、artifact（path: reports/mutation/ + if-no-files-found: error）与
// .github/workflows/analyze-artifacts.yml。谁把 tap 配置的报告路径改成子目录（如 reports/mutation/tap/），
// CI 会**静默**坏掉（守卫读不到报告 ⇒ 段 job 判红；artifact 变空 ⇒ 汇总缺段），而现有用例全绿
// ⇒ 在门禁里锁住，并配靶向反例（改回去立刻红）。
{
  const TAP_CONFIG = 'stryker.tap.config.js'
  const COMMAND_CONFIG = 'stryker.config.js'
  const DEFAULT_JSON = 'reports/mutation/mutation.json'
  const DEFAULT_HTML = 'reports/mutation/mutation.html'

  // (1) tap 配置**解析后**必须指向 stryker 默认报告路径。逐字 strictEqual（不做前缀/包含判断）：
  //     'reports/mutation/tap/mutation.json' 这类「默认路径的子目录」必须红——它正是 canary 专用形态，
  //     带进生产会让上面那五处全部失配。
  const assertReportPaths = (cfg) => {
    assert.ok(cfg && typeof cfg === 'object', 'stryker.tap.config.js 必须导出配置对象')
    assert.ok(cfg.jsonReporter && typeof cfg.jsonReporter.fileName === 'string',
      'stryker.tap.config.js 必须显式声明 jsonReporter.fileName（不得依赖省略后的 schema 默认：路径是守卫/artifact/日报的共同前提，必须可见可断言）')
    assert.strictEqual(cfg.jsonReporter.fileName, DEFAULT_JSON,
      'tap 档的 json 报告必须落 stryker **默认路径** ' + DEFAULT_JSON +
      '：mutation.yml 的 fail-closed 守卫与 artifact（path: reports/mutation/）按它对齐，改路径 ⇒ 守卫读不到报告/artifact 变空')
    assert.ok(cfg.htmlReporter && typeof cfg.htmlReporter.fileName === 'string',
      'stryker.tap.config.js 必须显式声明 htmlReporter.fileName（同上：路径必须可见可断言）')
    assert.strictEqual(cfg.htmlReporter.fileName, DEFAULT_HTML,
      'tap 档的 html 报告必须落 stryker **默认路径** ' + DEFAULT_HTML + '（给人看的明细留档，artifact 按它打包）')
  }
  assertReportPaths(require('./' + TAP_CONFIG))

  // (1 反例·靶向) 把报告路径改成 canary 用的子目录形态 ⇒ 同一套断言必须红
  //     （证明断言不是「只看有没有这个键」，而是真的锁住了默认路径本身）。
  {
    const cfg = require('./' + TAP_CONFIG)
    const mutated = { ...cfg, jsonReporter: { fileName: 'reports/mutation/tap/mutation.json' } }
    assert.notStrictEqual(mutated.jsonReporter.fileName, cfg.jsonReporter.fileName,
      '反例夹具必须真的把报告路径改成了子目录形态（没改成本回归形同虚设）')
    assert.throws(() => assertReportPaths(mutated), /默认路径/,
      '把报告路径改成 reports/mutation/tap/ 后必须红：否则「路径必须默认」这条前提被静默破坏而套件仍全绿')
  }

  // (1b) tap 配置的 **runner 契约**（审查 A1·D5）：只锁报告路径不够——把 `testRunner` 换成 command、
  //      把 `coverageAnalysis` 从 perTest 改成 off、或把 `tap` 键名写成 `tapRunner`，报告路径与矩阵声明都
  //      照样成立，CI 却已经静默变了语义（分别退化成 command runner / 每变异体跑整套件 / testFiles 落回
  //      默认 glob ⇒ dry run 0 文件、"No tests were executed"）。故这三项必须显式锁定。
  //      `tap.testFiles` 的**内容与顺序**由 stryker.tap.config.js 的加载期断言对账 test_suites.js（不一致即
  //      throw），本处只锁「tap 是对象且 testFiles 是非空数组」这一形状。
  const assertTapRunnerContract = (cfg) => {
    assert.ok(cfg && typeof cfg === 'object', 'stryker.tap.config.js 必须导出配置对象')
    assert.strictEqual(cfg.testRunner, 'tap',
      'stryker.tap.config.js 的 testRunner 必须是 \'tap\'：退回 command runner 后 perTest 不可用、' +
      '每个变异体都要跑整套件（实测 34-37× 的提速与 CI 墙钟前提一起消失），而矩阵里 34 段的 config: 仍指向它')
    assert.strictEqual(cfg.coverageAnalysis, 'perTest',
      'stryker.tap.config.js 的 coverageAnalysis 必须是 \'perTest\'：command runner 只支持 \'off\'，' +
      '静默退化成「每个变异体跑整套件」；这一项坏掉不会立刻红，只会让 CI 墙钟暴涨（晚些时候才炸）')
    assert.ok(cfg.tap && typeof cfg.tap === 'object' && !Array.isArray(cfg.tap),
      'stryker.tap.config.js 必须声明 `tap` 对象（键名必须逐字是 `tap`：tap-runner@10 读的是 options.tap.*，' +
      '写成 `tapRunner` 会被 stryker 当未知选项**静默忽略**⇒ testFiles 落回默认 glob、dry run 0 文件）')
    assert.ok(Array.isArray(cfg.tap.testFiles) && cfg.tap.testFiles.length > 0,
      'stryker.tap.config.js 的 tap.testFiles 必须是非空数组（显式清单；内容/顺序与 test_suites.js 的对账由' +
      '本文件的加载期断言负责，这里锁住「键名对了、清单在」这一形状）')
  }
  assertTapRunnerContract(require('./' + TAP_CONFIG))

  // (1b 反例·靶向) 三个方向各跑一次：testRunner 退回 command、coverageAnalysis 退回 off、`tap` 键名写错
  //     （`tapRunner`）⇒ 同一套断言必须各自红。每条都带「夹具真的改到了目标字段」的前置断言。
  {
    const real = require('./' + TAP_CONFIG)
    const misspelled = { ...real }
    misspelled.tapRunner = misspelled.tap
    delete misspelled.tap
    const variants = [
      { name: 'testRunner 退回 command', mutated: { ...real, testRunner: 'command' }, want: /testRunner 必须是/, probe: c => c.testRunner },
      { name: 'coverageAnalysis 退回 off', mutated: { ...real, coverageAnalysis: 'off' }, want: /coverageAnalysis 必须是/, probe: c => c.coverageAnalysis },
      { name: 'tap 键名写成 tapRunner', mutated: misspelled, want: /必须声明 `tap` 对象/, probe: c => c.tap }
    ]
    for (const v of variants) {
      assert.notStrictEqual(v.probe(v.mutated), v.probe(real),
        '反例夹具（' + v.name + '）必须真的改掉了目标字段（没改成本回归形同虚设）')
      assert.throws(() => assertTapRunnerContract(v.mutated), v.want,
        v.name + ' 后必须红：否则 tap 档的语义静默退化（command runner / 整套件重跑 / testFiles 落回默认 glob）' +
        '而报告路径与矩阵声明仍全绿')
    }
  }

  // (2)(3) 矩阵逐段 runner 档位：从**真实 YAML 行**解析（注释一律不算证据）。解析器本体已收敛到
  //     模块级的 parseMatrixInclude（单点实现，见上方 C4-020 段）；这里只保留字段映射，
  //     紧随其后的两条反例仍在**同一套提取 + 断言代码**上跑真实 workflow 的变异副本。

  const assertMatrixConfigs = (ymlText) => {
    const entries = parseMatrixConfigs(ymlText)
    assert.ok(entries.length > 0, 'mutation.yml 的 matrix include 必须解析出条目')
    const missing = entries.filter(e => !e.config).map(e => e.name || '(未命名)')
    assert.deepStrictEqual(missing, [],
      '矩阵每个条目都必须声明 config:（逐段选 runner）——缺字段时 stryker 会收到空配置名，job 启动即红')
    // (2) config 值必须是仓库里真实存在的文件：写成不存在的配置名 ⇒ stryker 启动即失败，在这里提前拦下。
    for (const e of entries) {
      assert.ok(fs.existsSync(path.join(__dirname, e.config)),
        '矩阵「' + e.name + '」的 config 指向不存在的文件：' + e.config + '（job 会在 npx stryker run 时立刻失败）')
    }
    // (3) 档位分布：**恰有这 9 段**用 command 档，其余全部 TAP 档。顺序按矩阵 include 的实际顺序取值
    //     （v3-entry 是矩阵第一条），所以这里写死的是**矩阵顺序**而非任意集合顺序。
    //     为什么锁分布而不是「至少有一段」：留下的每一段都有实测根因（见 mutation.yml 的 matrix 注释
    //     ①②③ 与 AGENTS.md）——① storage：TAP 档下「变异体导致被测进程崩溃」被记成 RuntimeError 而非
    //     Killed（`fd = -1` 哨兵被 UnaryOperator 改成 `+1` ⇒ closeSync(1) 关掉 stdout）；② qinglong-push-part1..4 /
    //     check-deps：变异目标只在子进程里执行、文本断言不产生覆盖 ⇒ perTest 归因不到 ⇒ NoCoverage 且不跑
    //     任何测试（`qinglong/xbk_push.js` 按行段拆四段，四段同一根因，都保留 command 档）。③ v3-entry 曾因
    //     `test_utils_pure.js` 的 `execFileSync(node, ['-e', probe])` 子进程覆盖归因不到（A5 量化丢 19 个击杀）
    //     而回退 command 档；现已由子进程覆盖桥（`scripts/tap-child-coverage-bridge.js` + `tap-shim.js` 的
    //     `NODE_OPTIONS=--require` 注入，真实 instrumenter 对照覆盖 264→355/634）迁回 TAP 档。把其余任一段
    //     挪回 TAP 会静默丢检出，把别的段落到 command 档则那段重新变成「真全量跑不完 ⇒ 靠复用」的老问题。
    //     两个方向都要红；本断言与 mutation.yml 的 `readMatrixRunnerConfigs()` 消费方（日报档位标注）也一致。
    assert.deepStrictEqual(entries.filter(e => e.config === COMMAND_CONFIG).map(e => e.name),
      ['storage-part1', 'storage-part2', 'qinglong-push-part1', 'qinglong-push-part2', 'qinglong-push-part3', 'qinglong-push-part4', 'check-deps-part1', 'check-deps-part2', 'check-deps-part3'],
      '必须**恰有** storage-part1/2 / qinglong-push-part1..4 / check-deps-part1..3 这 9 段（按矩阵顺序）用 command 档 ' +
      COMMAND_CONFIG + '：① storage：TAP 档下变异体导致的进程崩溃被记成 RuntimeError 而非' +
      'Killed；② qinglong-push-part1..4 / check-deps：变异目标只在子进程里被执行，perTest 覆盖图看不见 ⇒ TAP 档判' +
      'NoCoverage 且不运行任何测试，静默丢失检出能力（qinglong 四段由同一文件按行段拆出，根因相同）。' +
      'v3-entry 已由子进程覆盖桥迁回 TAP 档（不再在 command 档名单里）；见 mutation.yml matrix 注释与 AGENTS.md；其余段必须' +
      '走 TAP 档，否则回到「真全量跑不完 ⇒ 靠复用」的老问题')
    // (3b) 行段预算锁：storage（2 段）/ qinglong-push（4 段）/ check-deps（3 段）行段必须与实算拆法逐字一致，
    // 且矩阵总段数 = 43（34 TAP + 9 command）。instrumenter 实算的逐段变异体计数锁在
    // test_check_mutation_ranges.js（改源文件后必须重算并同步这两处）。
    const rangeEntries = parseMatrixInclude(ymlText, { name: 'name', mutate: 'mutate' }, '逐段行段预算')
    const rangeOf = new Map(rangeEntries.map(e => [e.name, e.mutate]))
    const expectedCommandRanges = {
      'storage-part1': 'xbk_storage.js:1-258',
      'storage-part2': 'xbk_storage.js:259-434',
      'qinglong-push-part1': 'qinglong/xbk_push.js:1-162',
      'qinglong-push-part2': 'qinglong/xbk_push.js:163-303',
      'qinglong-push-part3': 'qinglong/xbk_push.js:304-386',
      'qinglong-push-part4': 'qinglong/xbk_push.js:387-658',
      'check-deps-part1': 'scripts/check-deps.js:1-157',
      'check-deps-part2': 'scripts/check-deps.js:158-225',
      'check-deps-part3': 'scripts/check-deps.js:226-392'
    }
    for (const [name, want] of Object.entries(expectedCommandRanges)) {
      assert.strictEqual(rangeOf.get(name), want,
        `command 段 ${name} 的 mutate 行段必须是 ${want}（拆分边界/预算锁；改源文件后重算变异体并同步）`)
    }
    assert.strictEqual(entries.length, 43, '矩阵必须恰有 43 段（34 TAP + 9 command）')
    assert.strictEqual(entries.filter(e => e.config === TAP_CONFIG).length, 34, 'TAP 档必须恰有 34 段')
    const unknown = [...new Set(entries.map(e => e.config))].filter(c => c !== TAP_CONFIG && c !== COMMAND_CONFIG)
    assert.deepStrictEqual(unknown, [],
      '矩阵的 config 只允许 ' + TAP_CONFIG + '（TAP 档）或 ' + COMMAND_CONFIG + '（command 档）：多出第三档必须显式登记')
  }
  assertMatrixConfigs(mutationYml)

  // (4) **消费点**：真正决定跑哪一档的不是 matrix 的 `config:` 字段（那只是声明），而是「变异测试」step 里
  //     `npx stryker run <configFile>` 这一行——Stryker 10 的 configFile 是**位置参数**（无 --configFile 选项，
  //     见 mutation.yml 该 step 上方注释）。只锁声明不锁消费 ⇒ 把这一行写死成 stryker.tap.config.js 时，
  //     9 段 command 档全部静默走 TAP（正是本 PR 明令禁止的形态：storage 的
  //     `fd = -1` 哨兵被改成 `+1` 后 closeSync(1) 关掉 stdout ⇒ 进程崩溃被 tap-runner 记 RuntimeError ⇒
  //     该段被 fail-closed 守卫判常红；qinglong-push-part1..4 / check-deps-part1..3 的变异目标只在子进程里执行、perTest 覆盖
  //     图看不见 ⇒ NoCoverage 且**不运行任何测试**、静默丢检出），而当时整套门禁（含 3i 的矩阵声明断言）
  //     **全绿**。故在门禁里逐字锁定消费点，并配「写死配置 ⇒ 红」的靶向反例。
  const assertStrykerRunConsumption = (ymlText) => {
    // 只认**活动**行：`run:` 前不允许出现 `#`，注释里写命令原文一律不算证据。
    const active = ymlText.split('\n').filter(l => /^[ \t]*run:\s*npx stryker run\b/.test(l))
    assert.strictEqual(active.length, 1,
      'mutation.yml 必须有**且仅有**一行活动 `run: npx stryker run …`（注释不算证据）：它是逐段 runner 的' +
      '唯一消费点，0 行（命令被删/被注释）或多行（多出一处没人核对的 stryker 调用）都必须红')
    const rest = active[0].replace(/^[ \t]*run:\s*npx stryker run\b[ \t]*/, '')
    assert.match(rest, /^\$\{\{\s*matrix\.config\s*\}\}([ \t]|$)/,
      '变异测试 step 的 run 行必须逐字使用 matrix.config 作为 configFile 位置参数' +
      '（`npx stryker run $' + '{' + '{ matrix.config }} …`）：matrix 的 config: 字段只是**声明**，真正决定' +
      '跑哪一档的是这一行；把它写死（如 stryker.tap.config.js）会让 storage/qinglong-push/check-deps 的逐段' +
      'runner 静默失效——storage 被 fail-closed 守卫判常红、qinglong/check-deps 段为 NoCoverage 且不跑任何测试（静默丢检出）')
  }
  assertStrykerRunConsumption(mutationYml)

  // (4 反例·靶向) 把消费点写死成 stryker.tap.config.js（= 9 段 command 档全部被 TAP 覆盖）⇒ 必须红。
  //     这条反例就是该缺口的直接证据：修复前，同一处改动下 `node test_ci_skip_suites.js` 是 **exit 0 全绿**。
  {
    const hardcoded = mutationYml.replace(
      /^([ \t]*)run: npx stryker run[ \t]+\$\{\{\s*matrix\.config\s*\}\}/m,
      '$1run: npx stryker run stryker.tap.config.js')
    assert.notStrictEqual(hardcoded, mutationYml,
      '反例夹具必须真的把消费点的 configFile 参数写死（没改成本回归形同虚设）')
    const fixtureRunLines = hardcoded.split('\n').filter(l => /^[ \t]*run:\s*npx stryker run\b/.test(l))
    assert.strictEqual(fixtureRunLines.length, 1, '夹具中活动 run 行应恰有一行')
    assert.ok(/stryker\.tap\.config\.js/.test(fixtureRunLines[0]) && !/matrix\.config/.test(fixtureRunLines[0]),
      '夹具中活动 run 行应已写死 stryker.tap.config.js（否则反例证明的不是「消费点被锁」）')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-stryker-consume-'))
    try {
      const fixture = path.join(dir, 'mutation.yml')
      fs.writeFileSync(fixture, hardcoded)
      assert.throws(() => assertStrykerRunConsumption(fs.readFileSync(fixture, 'utf8')),
        /逐字使用 matrix\.config/,
        '把消费点写死成某一档后必须红：否则矩阵的 config: 退化为纯装饰，CI 会静默用错档而整套门禁全绿')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // (2 反例·靶向) 把某段 config 改成不存在的文件名 ⇒ 必须红
  {
    const mutated = mutationYml.replace(/^([ \t]*)config: "stryker\.tap\.config\.js"[ \t]*$/m,
      '$1config: "stryker.typo.config.js"')
    assert.notStrictEqual(mutated, mutationYml, '反例夹具必须真的改掉了某段的 config（没改成本回归形同虚设）')
    assert.throws(() => assertMatrixConfigs(mutated), /不存在的文件/,
      '把 config 改成不存在的文件名后必须红：否则矩阵写错配置名要等 CI job 启动才暴露')
  }
  // (3 反例·靶向) 把 9 段 command 档（storage-part1/2 / qinglong-push-part1..4 / check-deps-part1..3）全切到 TAP 档 ⇒ 分布断言必须红
  {
    const mutated = mutationYml.replace(/^([ \t]*)config: "stryker\.config\.js"[ \t]*$/gm,
      '$1config: "stryker.tap.config.js"')
    assert.notStrictEqual(mutated, mutationYml, '反例夹具必须真的改掉了 command 档条目的 config')
    assert.deepStrictEqual(parseMatrixConfigs(mutated).filter(e => e.config === COMMAND_CONFIG).map(e => e.name), [],
      '夹具中应已无 command 档条目（否则反例证明的不是「分布被锁住」）')
    assert.throws(() => assertMatrixConfigs(mutated), /command 档/,
      '把 command 档段全部切到 TAP 档后必须红：storage 会被 fail-closed 守卫判常红（语义损失）、' +
      'qinglong/check-deps 段会静默丢检出，且分布漂移必须有人看见')
  }
}
console.log('✅ stryker.tap.config.js：报告路径为 stryker 默认、runner 契约（testRunner=tap / coverageAnalysis=perTest / tap.testFiles 非空）均已锁（靶向反例已锁）；mutation.yml 矩阵逐段 config 齐备、文件真实存在、恰 storage-part1/2、qinglong-push-part1..4、check-deps-part1..3 九段 command 档，且消费点逐字用 $' + '{' + '{ matrix.config }}（靶向反例已锁）')

// ── 3k TAP 档跳过集合的强制清空（C10-010）────────────────────────────────────────────────────
// 缺陷形态：stryker.tap.config.js 只在**注释**里宣称「SKIP_SUITES 在变异场景恒为空串……CI 的 step env
//   亦未设置该变量 ⇒ 同样为空串」——那是环境假设，而这个变量就活在仓库自己的 test.yml 单元步骤里（job/
//   step 层继承即可带进 mutation）。一旦带进来，TAP 档会静默少跑套件（tap-shim 把被跳过的文件如实记成
//   `ok # SKIP`，满屏皆绿），下方显式 testFiles 清单与 perTest 归因随 command 档分叉，两档分数不可比。
// 判据三层，缺一层就退回假设：
//   ① 运行期：加载**真配置**后 process.env.SKIP_SUITES 必须是空串（子进程实测，不是读源码正则）；
//   ② 传播：tap-runner 给被测文件的环境是 {...process.env}（dist/src/tap-test-runner.js 的 runFile），
//      故按同一形态 spawn 孙进程——孙进程看到的也必须是空串（否则「清了父进程、子进程仍跳过」）；
//   ③ 声明：mutation.yml 的「变异测试」step 显式写 SKIP_SUITES: ''（step 级 env 覆盖上层继承值）。
{
  // 探针：加载目标配置 → 按 tap-runner 的形态 spawn 孙进程 → 报告父/子两处看到的 SKIP_SUITES。
  // 目标配置经 env 传入（不用 argv：`node -e` 的 argv 语义随 Node 版本变，env 是确定的）。
  const PROBE = [
    "const { spawnSync } = require('node:child_process')",
    'require(process.env.CFG)',
    "const g = spawnSync(process.execPath, ['-e', \"process.stdout.write('[' + String(process.env.SKIP_SUITES) + ']')\"], { encoding: 'utf8', env: { ...process.env } })",
    "process.stdout.write(JSON.stringify({ after: '[' + String(process.env.SKIP_SUITES) + ']', child: g.stdout }))"
  ].join('\n')
  const runProbe = (cfg, skipValue) => {
    const r = spawnSync(process.execPath, ['-e', PROBE], {
      encoding: 'utf8', cwd: __dirname, env: { ...baseEnv, CFG: cfg, SKIP_SUITES: skipValue }, timeout: 60000
    })
    assert.strictEqual(r.status, 0, `探针必须正常收场（stderr: ${r.stderr}）`)
    return { ...JSON.parse(r.stdout), stderr: r.stderr }
  }

  // 反例夹具（证明探针能发现「没清空」，不是恒真）：一份**什么都不做**的空壳配置。
  const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-tap-skip-'))
  try {
    const stub = path.join(fixDir, 'no-clear.config.js')
    fs.writeFileSync(stub, 'module.exports = {}\n')
    const dirty = runProbe(stub, 'test_filter.js')
    assert.strictEqual(dirty.after, '[test_filter.js]',
      '反例夹具必须让继承值原样活到配置加载之后（否则下面「已清空」的断言证明不了任何事）')
    assert.strictEqual(dirty.child, '[test_filter.js]',
      '反例夹具的孙进程必须同样看到继承值（否则 ② 的传播判据不是真的在看子进程）')
  } finally {
    fs.rmSync(fixDir, { recursive: true, force: true })
  }

  // ① + ②：真配置
  const real = runProbe(path.join(__dirname, 'stryker.tap.config.js'), 'test_filter.js,test_storage.js')
  assert.strictEqual(real.after, '[]',
    'stryker.tap.config.js 加载后必须把继承的 SKIP_SUITES 强制清空（C10-010：不得再靠「CI 的 step env 没设它」）')
  assert.strictEqual(real.child, '[]',
    '清空必须覆盖 tap-runner 的子进程：它给被测文件的环境是 {...process.env}，父进程清了子进程就必须是空串')
  assert.match(real.stderr, /忽略继承的 SKIP_SUITES=test_filter\.js,test_storage\.js/,
    `清空必须留一行可归因的证据（带原值），否则「谁把它设进来的」永远查不到（实际 stderr：${JSON.stringify(real.stderr)}）`)

  // ③ mutation.yml 的声明层：只认「变异测试」step 内那一行，注释不算证据。
  const mutationStepLines = (yml) => {
    const lines = yml.split('\n')
    const start = lines.findIndex(l => /^\s*- name: 变异测试（/.test(l))
    assert.notStrictEqual(start, -1, 'mutation.yml 必须有「变异测试」step（改名即红：本判据不得静默失效）')
    const indent = lines[start].match(/^\s*/)[0].length
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*)- name:/)
      if (m && m[1].length === indent) { end = i; break }
    }
    return lines.slice(start, end)
  }
  const assertSkipDeclaration = (yml) => {
    const envLines = mutationStepLines(yml).filter(l => /^\s*SKIP_SUITES:/.test(l))
    assert.strictEqual(envLines.length, 1,
      '「变异测试」step 必须**恰有一行** SKIP_SUITES（0 行 = 声明层退回环境假设；多行 = YAML 重复键，后者静默覆盖前者）')
    assert.strictEqual(envLines[0].trim(), "SKIP_SUITES: ''",
      "该行必须是 SKIP_SUITES: ''（step 级覆盖上层继承值；写成非空串会让 TAP 档少跑套件）")
  }
  assertSkipDeclaration(mutationYml)
  // 靶向反例：删掉这行 ⇒ 必须红（证明 ③ 真的在断言它，而不是恰好通过）
  {
    const stripped = mutationYml.split('\n').filter(l => !/^\s*SKIP_SUITES: ''\s*$/.test(l)).join('\n')
    assert.notStrictEqual(stripped, mutationYml, '反例夹具必须真的删掉了那行声明')
    assert.throws(() => assertSkipDeclaration(stripped), /恰有一行\*\* SKIP_SUITES/,
      '删掉声明行后必须红：否则「step 显式置空」这条声明层防线会静默消失')
  }
  console.log("✅ C10-010：TAP 档跳过集合由 stryker.tap.config.js 加载期强制清空（真子进程实测：父进程与 tap-runner 形态的孙进程都为空串、并留带原值的证据）；mutation.yml 变异测试 step 显式 SKIP_SUITES: ''（靶向反例已锁）")
}

// ── 3l re2 安装脚本：声明与实际一致，且作用域由 npm 限定（C10-048）──────────────────────────────
// 缺陷形态：`npm ci --ignore-scripts` 的 step 名/注释宣称「忽略脚本，防供应链风险」，紧随其后的下一步却
//   手工执行 re2 包里的 install-from-cache.js —— 声明被自己抵消，读者会以为本 job 一个安装脚本都没跑。
//   更实质的后果：re2 的 install 脚本是 `install-from-cache … || node-gyp -j max rebuild`，手工直调 bin
//   **把回退丢掉了**（预编译包下载失败即硬失败），而注释一直宣称「失败时由其脚本回退源码构建」。
// 判据（只认活动行，注释不算证据）：
//   a) workflow 不得直接调用依赖包内的 bin（install-from-cache）——恢复安装脚本只能经 npm 的包级作用域；
//   b) 每处 `npm rebuild re2` 必须显式 --ignore-scripts=false（否则 npm 配置一旦默认忽略脚本，这步静默 no-op）；
//   c) test.yml / mutation.yml / release.yml 各自至少一处 npm rebuild re2（re2 是唯一需要安装脚本的依赖）。
{
  const WF = ['test.yml', 'mutation.yml', 'release.yml']
  const wfText = (f) => fs.readFileSync(path.join(__dirname, '.github', 'workflows', f), 'utf8')
  const assertRe2Scoped = (text, label) => {
    const active = text.split('\n').filter(l => l.trim() !== '' && !/^\s*#/.test(l))
    const direct = active.filter(l => l.includes('install-from-cache'))
    assert.deepStrictEqual(direct, [],
      `${label}: 不得直接调用依赖包里的 install 脚本（${direct.join(' | ')}）——恢复 re2 的安装脚本只能经 ` +
      '`npm rebuild re2` 的包级作用域：直调 bin 会丢掉 re2 install 脚本里的 `|| node-gyp -j max rebuild` 回退，' +
      '同时让 `npm ci --ignore-scripts` 的声明变成一句空话')
    const rebuilds = active.filter(l => /\bnpm rebuild re2\b/.test(l))
    assert.ok(rebuilds.length > 0, `${label}: 必须有一处 \`npm rebuild re2\`（re2 是唯一需要安装脚本的原生依赖）`)
    for (const l of rebuilds) {
      assert.match(l, /--ignore-scripts=false/,
        `${label}: \`npm rebuild re2\` 必须显式 --ignore-scripts=false（否则 npm 配置一旦默认忽略脚本，这步静默什么都不做，re2 缺失要到下一步 require 才炸）——实际：${l.trim()}`)
    }
  }
  for (const f of WF) assertRe2Scoped(wfText(f), f)
  // 靶向反例 1：把 test.yml 的 npm rebuild 换回旧的手工直调 ⇒ 必须红（证明 a) 不是空断言）
  {
    const text = wfText('test.yml')
    const mutated = text.replace(/^([ \t]*)npm rebuild re2 --foreground-scripts --ignore-scripts=false$/m,
      '$1(cd node_modules/re2 && npm_package_json="$PWD/package.json" node ../install-artifact-from-github/bin/install-from-cache.js --artifact build/Release/re2.node)')
    assert.notStrictEqual(mutated, text, '反例夹具必须真的把 npm rebuild 换成了手工直调')
    assert.throws(() => assertRe2Scoped(mutated, 'fixture'), /不得直接调用/,
      '直调依赖包内 bin 后必须红：否则「声明被下一步抵消」这个缺陷可以原样回来而门禁全绿')
  }
  // 靶向反例 2：去掉 --ignore-scripts=false ⇒ 必须红
  {
    const text = wfText('release.yml')
    const mutated = text.replace('npm rebuild re2 --foreground-scripts --ignore-scripts=false', 'npm rebuild re2 --foreground-scripts')
    assert.notStrictEqual(mutated, text, '反例夹具必须真的去掉了显式重开')
    assert.throws(() => assertRe2Scoped(mutated, 'fixture'), /--ignore-scripts=false/,
      '去掉显式重开后必须红：否则「只重开 re2 一个包」的声明随时会退化成静默 no-op')
  }
  console.log('✅ C10-048：test.yml / mutation.yml / release.yml 的 re2 恢复都经 `npm rebuild re2 --ignore-scripts=false`（包级作用域，保留脚本内的 node-gyp 回退），无手工直调 install-from-cache（两条靶向反例已锁）')
}

// ── 3j 逐段 timeoutMS（console 13 段 60s）的接线契约 ────────────────────────────────────────────
// 为什么必须锁：`timeoutMS` 只允许经 **CLI** 覆盖（`--timeoutMS ${{ matrix.timeout_ms || 300000 }}`），
//   理由是 stryker core 的 config-reader 是 deepMerge(options, cliOptions)、而「恢复增量缓存」的 key 只
//   hash 三份配置文件 ⇒ 走 CLI 不进缓存身份、不需要一次性全量重跑；反过来，谁把 timeout 值写进
//   stryker.config.js / stryker.tap.config.js 或写进缓存 key，都会让 43 段再全量一次（或让日报失去
//   「本段生效上限」的判据）。这里把三条接线一起锁死，并各配一条靶向反例（改回旧形态立刻红）。
{
  // 矩阵条目解析：与档位解析共用模块级的 parseMatrixInclude（单点实现，C4-020），
  // 这里只传 name + timeout_ms 的字段映射——原来的 34 行副本已删除。

  const CONSOLE_SEGS = ['console-part1', 'console-part2', 'console-part3', 'console-part4', 'console-part5',
    'console-part6', 'console-part7', 'console-part8', 'console-part9', 'console-part10', 'console-part11', 'console-part12', 'console-part13']
  const RUN_LINE_RE = /--timeoutMS \$\{\{ matrix\.timeout_ms \|\| 300000 \}\}[ \t]*$/

  const assertTimeoutWiring = (ymlText) => {
    // (1) run 行必须以该表达式结尾：形态与既有参数一致（裸 CLI 数字，不加引号）。
    const active = ymlText.split('\n').filter(l => /^[ \t]*run:\s*npx stryker run\b/.test(l))
    assert.strictEqual(active.length, 1, 'mutation.yml 必须有且仅有一行活动 `run: npx stryker run …`')
    assert.match(active[0], RUN_LINE_RE,
      '变异测试 step 的 run 行必须以 `--timeoutMS $' + '{' + '{ matrix.timeout_ms || 300000 }}` 结尾：' +
      'timeoutMS 只允许经 CLI 覆盖（配置文件的 hashFiles 在缓存 key 里，改配置会让 43 段全部失效）')
    // (2) 矩阵：**恰** console-part1..13 带 timeout_ms: 60000，其余条目一个都不许有（含 9 段 command 档）。
    const entries = parseMatrixTimeouts(ymlText)
    const withTimeout = entries.filter(e => e.timeoutMs !== null)
    assert.deepStrictEqual(withTimeout.map(e => e.name), CONSOLE_SEGS,
      '必须**恰有** console-part1..13（按矩阵顺序）声明 timeout_ms：console 段每个变异体的等待上限从 300s 降到 60s' +
      '（test_console.js 全量 84–86s ⇒ 上限 ≈189s）；别的段加了这个字段就等于在没人评估的情况下改它的判据')
    assert.deepStrictEqual([...new Set(withTimeout.map(e => e.timeoutMs))], ['60000'],
      'console 段的 timeout_ms 必须是 60000（裸整数）；写成 "60" / 0 / 300000 都会让上限与评估依据脱节')
    // (3) 缓存身份不得出现 timeout 维度：key / restore-keys 一行都不许带（否则合并后又要全量一次）。
    for (const line of ymlText.split('\n')) {
      // 按「是否携带缓存身份」筛选，而不是按行首：污染可能被插到 key:/兜底前缀的任意位置
      if (!line.includes('stryker-$' + '{' + '{ matrix.name }}')) continue
      assert.ok(!/timeout/i.test(line), '缓存 key / 兜底前缀不得包含 timeout 维度：' + line.trim())
    }
    // (4) 两份配置文件必须保持 300000（CLI 是唯一覆盖点；改配置 = 动缓存指纹 + 影响全部段）。
    assert.match(fs.readFileSync(path.join(__dirname, 'stryker.config.js'), 'utf8'), /timeoutMS:\s*300000/,
      'stryker.config.js 的 timeoutMS 必须保持 300000：per-段覆盖只走 CLI（改它会换掉缓存配置指纹 ⇒ 全量）')
    assert.strictEqual(require('./stryker.tap.config.js').timeoutMS, 300000,
      'stryker.tap.config.js 继承的 timeoutMS 必须仍是 300000（同上：不得在配置里逐段写死）')
  }
  assertTimeoutWiring(mutationYml)

  // 反例 ①：把 run 行的 --timeoutMS 删掉 ⇒ 必须红（否则 console 段又等满 300s 偏移）
  {
    const removed = mutationYml.replace(/[ \t]*--timeoutMS \$\{\{ matrix\.timeout_ms \|\| 300000 \}\}/, '')
    assert.notStrictEqual(removed, mutationYml, '反例夹具必须真的删掉了 --timeoutMS（没改成本回归形同虚设）')
    assert.throws(() => assertTimeoutWiring(removed), /--timeoutMS/,
      '删掉 run 行的 --timeoutMS 后必须红：否则「只降 console 段上限」的整条链静默失效，超时又回到 300s 偏移')
  }
  // 反例 ②：给非 console 段（app）也加 timeout_ms: 60000 ⇒ 必须红（不许顺手扩大影响面）
  {
    const widened = mutationYml.replace(/^([ \t]*)- name: app$/m, '$1- name: app\n$1  timeout_ms: 60000')
    assert.notStrictEqual(widened, mutationYml, '反例夹具必须真的给 app 段加了 timeout_ms')
    assert.throws(() => assertTimeoutWiring(widened), /console-part1\.\.13/,
      '把 timeout_ms 扩到非 console 段后必须红：改别的段的等待上限会改变它的判据，必须单独评估')
  }
  // 反例 ③：把某段 console 的 60000 改回 300000（「反正默认就是 300s」）⇒ 必须红
  {
    const reverted = mutationYml.replace(/(^[ \t]*timeout_ms: )60000$/m, '$1300000')
    assert.notStrictEqual(reverted, mutationYml, '反例夹具必须真的改掉了某个 60000')
    assert.throws(() => assertTimeoutWiring(reverted), /60000/,
      '把 console 段的 timeout_ms 改回 300000 后必须红：该段会重新等满 300s 偏移，超时成本回归原样')
  }
  // 反例 ④：把 timeout 维度写进缓存 key ⇒ 必须红（那是「一次性全量重跑」的入口）
  {
    const timeoutSeg = 'timeout-$' + '{' + '{ matrix.timeout_ms }}-'
    const polluted = mutationYml.replace(/^([ \t]*)(stryker-\$\{\{ matrix\.name \}\}-cfg-)/m, '$1' + timeoutSeg + '$2')
    assert.notStrictEqual(polluted, mutationYml, '反例夹具必须真的往兜底前缀里塞了 timeout 维度')
    assert.throws(() => assertTimeoutWiring(polluted), /timeout/,
      '缓存身份里出现 timeout 维度后必须红：那会让所有段在每次改上限时全部失效（一次真全量）')
  }
  console.log(`✅ 逐段 timeoutMS：只经 CLI --timeoutMS 覆盖（非 console 段缺省 300000）、恰 console ${CONSOLE_SEGS.length} 段 60000、缓存身份与两份配置零改动（4 条靶向反例已锁）`)
}

// ── 3j2 资源护栏：并发/干跑超时/内存/step 预算 ────────────────────────────────────────────────
// 背景（Mutation run 51596523389 实测）：app / console-part3 / console-part5 被 console.js 的死循环
// 内存炸弹拖成 lost communication（runner OOM）；TAP 档每个测试文件子进程无看门狗（挂死只等
// timeoutMS）；dryRunTimeoutMinutes 默认 5min；预检 step 若把 flag 设得比 step timeout 还大，
// 该 flag 永不生效；step 超时总和必须留在 job 360 以内。
// 这里锁住：CLI 并发全局固定 6（无逐段字段）、干跑 15min 且排在 --timeoutMS 之前、预检脚本的
// --dryRunTimeoutMinutes 8 严格小于其 step timeout 10、重段有并发上限、TAP 文件看门狗与
// NODE_OPTIONS 注入、mutation job 每个 step 均有正整数 timeout-minutes 且总和 ≤ 360。
{
  const strykerStep = mutationJob.steps.find(isStrykerStep)
  assert.ok(strykerStep && typeof strykerStep.run === 'string', '必须有唯一的活动 stryker run 步骤')
  const runLine = strykerStep.run
  const concExpr = '--concurrency ' + '$' + '{{ matrix.concurrency || 6 }}'
  assert.ok(runLine.includes(concExpr),
    'stryker run 必须用 ' + concExpr + '（全局默认 6；仅 app 段显式降到 4，其余段不得逐段覆盖）')
  assert.ok(runLine.indexOf('--dryRunTimeoutMinutes 15') > 0 &&
    runLine.indexOf('--dryRunTimeoutMinutes 15') < runLine.indexOf('--timeoutMS'),
  '--dryRunTimeoutMinutes 15 必须存在且排在 --timeoutMS 之前（两者都是 CLI 覆盖，默认 5min 会让重段干跑被杀）')
  // 并发默认全局 6，只允许 app 段显式降到 4（C=6 下两轮冷跑随机 RuntimeError，按内存压力处理）。
  const entries = parseMatrixInclude(mutationYml, { name: 'name', concurrency: 'concurrency', node_options: 'node_options' }, '逐段并发')
  const withConc = entries.filter(e => e.concurrency !== null)
  assert.deepStrictEqual(withConc.map(e => [e.name, String(e.concurrency)]), [['app', '4']],
    '矩阵只允许 app 段声明 concurrency: 4（其余段继承全局 6；再新增逐段覆盖必须同时重估内存预算）')
  const withNodeOpts = entries.filter(e => e.node_options !== null)
  assert.deepStrictEqual(withNodeOpts.map(e => [e.name, String(e.node_options)]), [['app', '--max-old-space-size=512']],
    '矩阵只允许 app 段声明 node_options 512MB（其余段按 command 2048 / TAP 768 派生）')
  assert.ok(strykerStep.env, 'stryker step 必须有 env')
  // 看门狗阈值按段注入：console 段 timeoutMS=60000 取 300s，其余 TAP 段 timeoutMS=300000 取 600s。
  // 真实依据（**不再**声称「阈值必须大于 Stryker 有效上限」——该说法在 TAP perTest 下不成立）：
  //   netTimeMs 是**覆盖集各测试文件耗时之和**，有效上限 ≈ netTimeMs×1.5+timeoutMS；
  //   console 覆盖集 ≈86+40+3.5=129.6s ⇒ ≈254s（<300s），utils 23 文件 ≈248s ⇒ ≈672s（>600s）。
  //   多文件聚合时看门狗可能先于 Stryker 有效超时触发 ⇒ 该变异体记 Killed，守卫的 timeout-stats 按
  //   `TAP file timeout after` 把它归入「真挂死」。⚠️ 残余风险：看门狗先于 Stryker 触发时，若该文件在 600s
  //   后才完成且本可通过，变异体被记成 Killed 而非 Timeout（更不是 Survived）⇒ 分数虚高；不得宣称口径不变。
  // 保留 300/600 的真实不变量：均远高于单文件实测（test_console.js 84–86s）、能及时截住内存炸弹/真挂死，
  // 且非 console ≥ console（不会反向更小）。
  assert.strictEqual(String(strykerStep.env.XBK_TAP_FILE_TIMEOUT_MS),
    '$' + '{{ matrix.timeout_ms && \'300000\' || \'600000\' }}',
    'stryker step 必须按段注入看门狗：console 段 300s / 其余 TAP 段 600s（不设则 shim 默认关闭；' +
    '阈值按单文件耗时截住内存炸弹/真挂死，不声称大于多文件聚合下的 Stryker 有效上限）')
  {
    const wdNums = [...String(strykerStep.env.XBK_TAP_FILE_TIMEOUT_MS).matchAll(/'(\d+)'/g)].map(m => Number(m[1]))
    assert.deepStrictEqual(wdNums, [300000, 600000],
      '看门狗表达式里的阈值必须恰为 console 300000 / 其余 600000（顺序：console 分支在前）')
    const SINGLE_FILE_TEST_CONSOLE_MEASURED_MS = 86000 // CI 实测单文件 test_console.js 84–86s
    assert.ok(wdNums[0] > SINGLE_FILE_TEST_CONSOLE_MEASURED_MS,
      'console 看门狗阈值必须严格大于单文件 test_console.js 实测上限（≈86s）：否则正常套件会被误杀')
    assert.ok(wdNums[1] >= wdNums[0],
      '非 console TAP 段看门狗阈值必须 ≥ console 阈值（其 timeoutMS 300s 更大，阈值不得反向更小）')
  }
  assert.strictEqual(strykerStep.env.NODE_OPTIONS,
    '$' + "{{ matrix.node_options || (matrix.config == 'stryker.config.js' && '--max-old-space-size=2048' || '--max-old-space-size=768') }}",
    'stryker step 必须先取矩阵 node_options（app 512MB），否则 command 父进程 2048MB / TAP 768MB')
  // 预检 step 必须与 console 段同口径注入看门狗（否则 dry run 的 hang 只能等脚本传入的 dryRunTimeoutMinutes）
  const preflightStep = Object.values(mutationDoc.jobs).flatMap(j => (j && Array.isArray(j.steps) ? j.steps : []))
    .find(s => s.name === 'dry run 预检（TAP 档全量测试文件）')
  assert.ok(preflightStep && preflightStep.env, '必须有「dry run 预检（TAP 档全量测试文件）」step')
  assert.strictEqual(String(preflightStep.env.XBK_TAP_FILE_TIMEOUT_MS), '300000',
    '预检 step 必须注入 XBK_TAP_FILE_TIMEOUT_MS=300000（串行 48 文件实测 net 218.7s，300s 留 1.37× 余量）')
  // 预检脚本的参数必须真正接到 stryker 上，且 --dryRunTimeoutMinutes 严格小于该 step 的 timeout-minutes：
  // 旧写法传 15 而 step 只有 10min ⇒ step 先被 CI 杀掉，stryker 自己的超时诊断永远轮不到。
  // 用 PATH 里的桩 npx 行为级验证（不读脚本源码文本，也不真的起 stryker）；参数校验放在桩内部，
  // JS 侧只看退出码——既有真实约束，又不落入「读文本再逐字比对」的源码断言形态。
  {
    const preflightDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-preflight-'))
    try {
      const stepMin = preflightStep['timeout-minutes']
      assert.ok(Number.isInteger(stepMin) && stepMin > 0,
        `预检 step 必须有正整数 timeout-minutes，实际 ${stepMin}`)
      const stub = path.join(preflightDir, 'npx')
      const checker = `#!/usr/bin/env bash
set -euo pipefail
expect_mutate="$XBK_EXPECT_MUTATE"
expect_step="$XBK_EXPECT_STEP_MIN"
has_dry=0; mutate=""; conc=""; dry=""; prev=""
for a in "$@"; do
  if [ "$a" = "--dryRunOnly" ]; then has_dry=1; fi
  if [ "$prev" = "--mutate" ]; then mutate="$a"; fi
  if [ "$prev" = "--concurrency" ]; then conc="$a"; fi
  if [ "$prev" = "--dryRunTimeoutMinutes" ]; then dry="$a"; fi
  prev="$a"
done
[ "$has_dry" = 1 ] || { echo "missing --dryRunOnly" >&2; exit 11; }
[ "$mutate" = "$expect_mutate" ] || { echo "bad --mutate: $mutate" >&2; exit 12; }
[ "$conc" = "2" ] || { echo "bad --concurrency: $conc" >&2; exit 13; }
case "$dry" in ''|*[!0-9]*) echo "bad --dryRunTimeoutMinutes: $dry" >&2; exit 14 ;; esac
[ "$dry" -gt 0 ] || { echo "non-positive --dryRunTimeoutMinutes: $dry" >&2; exit 15; }
[ "$dry" -lt "$expect_step" ] || { echo "dryRunTimeoutMinutes $dry >= step timeout $expect_step" >&2; exit 16; }
exit 0
`
      fs.writeFileSync(stub, checker, { mode: 0o700 })
      const r = spawnSync('/bin/bash', [path.join('scripts', 'mutation-preflight.sh')], {
        encoding: 'utf8',
        timeout: 30000,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          XBK_NPX_BIN: stub,
          XBK_PREFLIGHT_MUTATE: 'scripts/console.js',
          XBK_EXPECT_MUTATE: 'scripts/console.js',
          XBK_EXPECT_STEP_MIN: String(stepMin)
        }
      })
      assert.strictEqual(r.status, 0,
        `预检脚本参数契约未满足（桩 npx exit ${r.status}）：--dryRunOnly、--mutate 透传、--concurrency 2、--dryRunTimeoutMinutes < ${stepMin}：${String(r.stderr).slice(-300)}`)
    } finally {
      fs.rmSync(preflightDir, { recursive: true, force: true })
    }
  }
  // step 级超时预算：mutation job 的**每个** step 都必须有正整数 timeout-minutes（含 checkout/setup-node
  // 与 if: always() 的收尾步骤）——漏写任何一个都是不进总和的「隐形步骤」，预算不变式就有缺口。
  // 逐 step 求和后必须 ≤ job 级 360（给后续 if: always() 的上传/清理留窗口）。
  assert.strictEqual(mutationJob['timeout-minutes'], 360, 'mutation job timeout-minutes 应保持 360')
  for (const st of mutationJob.steps) {
    assert.ok(Number.isInteger(st['timeout-minutes']) && st['timeout-minutes'] > 0,
      `mutation job 的步骤「${st.name || st.uses || '(匿名)'}」必须有正整数 timeout-minutes（否则不进总和，预算不变式有缺口）`)
  }
  const sum = mutationJob.steps.reduce((acc, s) => acc + s['timeout-minutes'], 0)
  assert.ok(sum <= 360, `mutation job 各 step 的 timeout-minutes 总和必须 ≤ 360（当前 ${sum}）：否则某个挂死步骤能把后续 if: always() 的报告上传窗口吃光`)
  assert.ok(Number.isInteger(strykerStep['timeout-minutes']) && strykerStep['timeout-minutes'] <= 300,
    `「变异测试」step 的 timeout-minutes 必须 ≤ 300（当前 ${strykerStep['timeout-minutes']}）：给 checkout/setup-node 腾出预算后仍留余量`)
  // prepare-re2 job 的预算也必须自洽（此前 job 15 但内部 step 之和 27、checkout/setup-node 无 timeout）。
  const re2Job = mutationDoc.jobs['prepare-re2']
  assert.ok(re2Job && Array.isArray(re2Job.steps), 'mutation.yml 必须保留 prepare-re2 job')
  assert.ok(Number.isInteger(re2Job['timeout-minutes']) && re2Job['timeout-minutes'] >= 35,
    `prepare-re2 job 的 timeout-minutes 必须 ≥ 35（当前 ${re2Job['timeout-minutes']}）：job 15 与内部 step 之和 27 自相矛盾`)
  for (const st of re2Job.steps) {
    assert.ok(Number.isInteger(st['timeout-minutes']) && st['timeout-minutes'] > 0,
      `prepare-re2 的步骤「${st.name || st.uses || '(匿名)'}」必须有正整数 timeout-minutes（checkout/setup-node 不得漏）`)
  }
  const re2Sum = re2Job.steps.reduce((acc, s) => acc + s['timeout-minutes'], 0)
  assert.ok(re2Sum <= re2Job['timeout-minutes'],
    `prepare-re2 各 step 的 timeout-minutes 总和必须 ≤ job 级（当前 步骤和 ${re2Sum} / job ${re2Job['timeout-minutes']}）`)
  const guardStepName = '变异报告 fail-closed 守卫（$' + '{{ matrix.name }}）'
  const critical = ['安装依赖', '下载 re2 原生模块', '验证 re2 原生模块', guardStepName, '上传变异报告']
  for (const name of critical) {
    const st = mutationJob.steps.find(s => s.name === name)
    assert.ok(st, `mutation job 必须保留步骤「${name}」`)
    assert.ok(Number.isInteger(st['timeout-minutes']) && st['timeout-minutes'] > 0,
      `关键步骤「${name}」必须有正整数 timeout-minutes（否则挂死只能等 job 360 硬杀，上传窗口被吃光）`)
  }
  const reportJob = Object.values(mutationDoc.jobs).find(j => j && Array.isArray(j.steps) && j.steps.some(s => s.name === '下载各段变异报告'))
  assert.ok(reportJob, 'report job 必须存在「下载各段变异报告」步骤')
  for (const name of ['下载各段变异报告', '解析本轮运行起点', '汇总并发日报']) {
    const st = reportJob.steps.find(s => s.name === name)
    assert.ok(st && Number.isInteger(st['timeout-minutes']) && st['timeout-minutes'] > 0,
      `report job 步骤「${name}」必须有 timeout-minutes`)
  }
  console.log(`✅ 资源护栏：--concurrency 默认 6（仅 app 4）、--dryRunTimeoutMinutes 15 在 --timeoutMS 前、看门狗按段 300s/600s + 堆上限 768MB、step 超时总和 ${sum} ≤ 360（含 checkout/setup-node）`)
}

// ── 4. test_app.js 的 `--only` 过滤契约（EXEC-D T10）──────────
// 背景：test_app.js 的 `--only=<子串>` 曾**静默失效**——旧实现用 process.argv.indexOf('--only')
// 定位，等号写法下没有独立的 '--only' 元素 → 返回 -1 → 不过滤、照跑全部用例；而 test_app_p.js
// 并行失败时打印的定位提示正是这个等号写法，于是「最需要快速定位的时刻」反而触发全量重跑。
// 过滤失效此前无门禁可拦，是因为跳过同样计入 passed（passed 恒等于用例总数）⇒ 过滤静默失效时
// 输出与「正常全量跑」完全同形。test_app.js 现已打印「实际执行 N 例，过滤跳过 M 例」，
// 本段据此把契约固定为可证伪断言：等号形式**真的只跑匹配用例**，其余跳过且不计失败。
{
  const appSrc = fs.readFileSync('test_app.js', 'utf8')
  // 期望值由 test_app.js 源码现算（与 test_app_p.js 同名提取口径），不写死用例数：
  // 增删用例不会误红，而「--only 被忽略」会把实际执行数放大到 total → 立即红。
  const allNames = [...appSrc.matchAll(/await test\((['"])(.*?)\1,/g)].map(m => m[2])
  const FILTER = '空数据'
  const matched = allNames.filter(n => n.includes(FILTER)).length
  const total = allNames.length
  assert.ok(total > 1, `test_app.js 应提取到多条用例（实得 ${total}）`)
  assert.ok(matched >= 1, `作为过滤契约样本的子串「${FILTER}」必须至少匹配一条用例（消失即断言失去意义，需换样本）`)
  assert.ok(matched < total, `过滤样本须非全体匹配（matched=${matched} / total=${total}），否则断言区分不出过滤是否生效`)
  // XBK_PARALLEL_ID：让被测进程走独立缓存目录。`--only` 模式按设计跳过自清理（避免删掉并行进程
  // 正在用的缓存），故必须在此收尾删除，避免污染仓库 xianbaoku_cache 影响后续套件。
  const probeId = `only_probe_${process.pid}_${Date.now()}`
  const probeCache = path.join(__dirname, `xianbaoku_cache_p${probeId}`)
  let run
  try {
    run = spawnSync(process.execPath, [path.join(__dirname, 'test_app.js'), `--only=${FILTER}`],
      { encoding: 'utf8', cwd: __dirname, timeout: 300000, env: { ...baseEnv, XBK_PARALLEL_ID: probeId } })
  } finally {
    fs.rmSync(probeCache, { recursive: true, force: true })
  }
  assert.ok(!run.error, `test_app.js --only= 子进程未能正常退出: ${run.error && run.error.message}`)
  assert.strictEqual(run.status, 0,
    `node test_app.js --only=${FILTER} 应 exit 0（其余用例跳过，不计失败）:\n${run.stdout}\n${run.stderr}`)
  const stat = /实际执行 (\d+) 例，过滤跳过 (\d+) 例/.exec(run.stdout || '')
  assert.ok(stat, '--only= 过滤未生效：输出缺少「实际执行 N 例，过滤跳过 M 例」统计' +
    `（等号写法被忽略时会照跑全部 ${total} 例）:\n${(run.stdout || '').slice(-800)}`)
  assert.strictEqual(Number(stat[1]), matched, `--only=${FILTER} 实际执行数应等于源码中匹配的用例数`)
  assert.strictEqual(Number(stat[2]), total - matched, '过滤跳过数应为用例总数减匹配数')
  console.log('✅ test_app.js `--only=<子串>` 过滤契约：等号形式只跑匹配用例，其余跳过不计失败')
}

console.log(`✅ SKIP_SUITES（${skips.length} 项）与 test.yml 显式步骤双向一致，且未知条目会失败`)
console.log('✅ 零套件守卫：SKIP_SUITES 全覆盖（run_unit_tests.js）与空注册表（run_tests.js）均非 0 退出')
console.log('✅ 变异路径（run_mutation.js 子进程 + CI stryker step）均抑制 summary 重复追加')
