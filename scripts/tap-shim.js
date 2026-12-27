'use strict'
// ============================================================
// TAP 适配层（**CI 生产档**：mutation.yml 的 TAP 段由 stryker.tap.config.js 的 tap.nodeArgs 预加载）
//
// 目的：让本仓**零改动**的自定义 harness（run_unit_tests.js 那一族套件）在
// @stryker-mutator/tap-runner 下产出合法 TAP，从而拿到 perTest 的「只跑覆盖被变异文件的测试文件」。
//
// 由 tap-runner 的 nodeArgs 通过 `-r <绝对路径>/scripts/tap-shim.js` 预加载到每个被测文件之前：
//   node -r <stryker 自己的 coverage hook> -r <绝对路径>/scripts/tap-shim.js <testFile>
// 注意顺序：stryker 的 hook.cjs 先注册 process.on('exit', finalCleanup)，本文件后注册，退出时
// finalCleanup 先写 coverage JSON，随后本文件再打 TAP，两者互不干扰。
// （该顺序与「shim 路径必须是绝对路径」均在 exp/pr156-tap-spike 实测通过后原样移植，
//   见 .local/g1-smoke/REPORT.md 坑 2 与 §7 本地 smoke 记录。）
//
// 三项职责：
//   1) stdout 全部让给 TAP：被测正文的 console.log/process.stdout.write 一律改走 stderr。
//      必要性：TAP 解析器把正文里出现的 ok / not ok / 1..N 当成额外测试点，plan 不匹配，
//      dry-run 假失败（tap-runner 的 captureTapResult 会把它当 exit code 异常）。
//   2) 按 run_unit_tests.js 同口径判定本文件是否该在本入口运行：
//      integration / mutationSkip / SKIP_SUITES / 未注册进 test_suites.js 的一律 # SKIP 后 exit 0。
//      必要性：perTest 只按覆盖取子集，但 dry run 会遍历 tapRunner.testFiles 的全部清单文件；
//      且「跳过集合」必须与 command 档严格一致，否则两档分数不可比（例如 test_app.js 不在 SUITES 里，
//      command 档不跑它，tap 档也必须不跑）。正常情况下 stryker.tap.config.js 在加载时已断言
//      「显式清单 = 注册表推导清单」，这里是运行期兜底（纵深防御）。
//   3) 退出时打一个与退出码一致的 TAP 点。tap-runner 有一条硬规则（tap-helper.ts）：
//      进程退出码非 0 且没有解析到任何失败测试，会抛错并记 RuntimeError。
//      所以「非 0 退出」必须伴随 not ok，否则 tap 档会凭空多出 runtimeErrors（假红）。
//   4) 把「本进程**成功投递**的 TAP 点数」留成可核对的证据（C10-008），两条通道：
//      a. 写进 stryker coverage hook 已落盘的 coverage JSON（stryker-output-<pid>.json，多一个
//         `tapPoints` 键；tap-runner 只读 hitCount/mutantCoverage，未知键被忽略）；
//      b. 追加一行到 `XBK_TAP_POINTS_LOG`（mutation.yml 的摘要步按 `tapPoints===0` 判空流）。
//      为什么必须另有 (b)：tap-runner 的 runFile() 读完 coverage JSON **立刻 fs.rm 掉**
//      （dist/src/tap-test-runner.js 的 `await fs.rm(fileName)`），而 mutation.json 的
//      testFiles[].tests[] 只有 {id,name}（无覆盖、无 TAP 点）⇒ 报告侧拿不到任何「投递了几个点」
//      的信息，(b) 是唯一能活到 job 末尾的通道。
// ============================================================
const fs = require('node:fs')
const { mergeChildCoverage } = require('./tap-shim-cov.js')
const os = require('node:os')
const path = require('node:path')

// TAP 写出口：历史上**想**要一个 fd 1 之外的私有出口——动机（实测，非推测）：xbk_storage.js 里有
// let fd = -1 这类哨兵，UnaryOperator 变异体把它改成 +1 后，finally 里的 closeSync(fd) 就变成
// closeSync(1) —— 直接关掉 stdout。此时 shim 若只会写 fd 1 会抛 EBADF: bad file descriptor, write
// （在 process 'exit' 钩子里抛出，进程异常终止，TAP 点全丢），于是 tap-runner 按 tap-helper.ts 的规则
// 判「退出码非 0 且无失败测试」，记 RuntimeError。
//
// ⚠️ 但**复制私有 fd 的实现是 no-op，从未生效**（C10-040 已按实测删掉这段死代码，见
//   .local/storage-tap-RE-findings.md §3.4 与 §2.3）：
//   * tap-runner 用 **socketpair** spawn 被测进程（`readlink /proc/self/fd/1` = `socket:[…]`），
//     `fs.openSync('/proc/self/fd/1', 'a')` 直接 **ENXIO**（不是「本机终端才 ENXIO」——CI 下同样如此）
//     ⇒ catch 分支恒定命中，TAP_FD **恒为 1**，即这段 try/catch 是死代码；
//   * 独立旁证（CI 侧）：#134 的 TAP 点出现在 statusReason 的 `Stderr output:` 段里——若 dup 真生效，
//     TAP 点必然出现在 stdout；两条证据一致。
//   * 旧注释「dup 修复把 4 个降到 2 个」**不是** dup 生效的证据，该归因**未被证实**：canary 是 47 个
//     测试文件、baseline 是 32 个，L124 在两者之间由 RE 变 Survived，差异至少有一部分来自测试集收窄
//     + tap-parser 空流语义（见下）。
//   * 因此 `say()` 的兜底通道**实际只有 fd 1**（TAP_FD 恒为 1）：fd 1 被 closeSync(1) 关掉后写它会抛 EBADF。
//     修复前「任一 fd 写成功即算成功」会把 TAP 点**静默改投 stderr**：被测文件退出码为 0 时 stdout 为空，
//     tap-parser 对空流判 {ok:true, skipReason:'no tests found'} ⇒ 该变异体静默 Survived（假绿）。
//     现已改为「**只有 fd 1 投递成功才算成功**，否则 stderr 留证 + 退出码非零」（C10-007）：tap-runner
//     的硬规则会把「非零退出且解析不到失败测试」记成 RuntimeError ⇒ 响亮，不再是空流假绿。
//     （这也是 storage 段在 TAP 档记 RuntimeError、在 command 档记 Killed 的机制之一；见 AGENTS.md
//     的「TAP 档已知限制」与 .local/storage-tap-RE-findings.md §3.2/§3.5。）
//
// 真正的修法是 shim 侧「中继子进程」（加载期 spawn 一个持有同一 stdout 管道的中继，退出时同步写其
// stdin），**本轮不实现**（超出 PR-1 范围，且中继必须在 stdin EOF 后立即退出并带超时，否则 parseTap
// 会挂死——比现在的 RE 更糟）。已登记为 PR-2 候选。
// 因此实现里不再尝试 dup：**TAP_FD 就是 fd 1**（C10-040）。保留名字是为了让「哪条通道算 TAP」
// 这件事只有一个出处，也方便将来换中继方案时只改这一处。
const TAP_FD = 1

let deliveryFailureReported = false
function say (line) {
  const text = line + '\n'
  // 投递契约（C10-007）：**只有 fd 1 写成功才算投递**。
  // TAP_FD 就是 fd 1（C10-040：dup 尝试在 tap-runner 的 socketpair 下恒 ENXIO，已删），
  // 故 [TAP_FD, 1] 是**同一个** stdout 通道。
  // **stderr 不是投递通道**——tap-parser 只解析 stdout。
  // 修复前这里是「任一 fd 写成功即算成功」：fd 1 被 closeSync(1) 关掉后 TAP 点静默改投 fd 2，于是
  // stdout 为空、退出码仍是 0，tap-parser 对空流判 {ok:true, skipReason:'no tests found'} ⇒ 变异体
  // 静默 Survived（假绿）。现在投递失败就**响亮**：stderr 留证（仅为可诊断，不算投递）+ 退出码非零
  // —— tap-runner 的硬规则是「非零退出且解析不到失败测试 ⇒ RuntimeError」，比空流假绿诚实。
  // 三个 fd 全失败（stderr 也写不进去）同样保持非零退出码：这条契约不依赖任何一次写成功。
  let lastError = null
  for (const fd of [TAP_FD, 1]) {
    try {
      fs.writeSync(fd, text)
      return true
    } catch (err) {
      lastError = err
    }
  }
  process.exitCode = 1
  // 一个点三行都写不进去，证据只留一条（三行重复只会把 stderr 刷成噪音）
  if (!deliveryFailureReported) {
    deliveryFailureReported = true
    try {
      fs.writeSync(2, `tap-shim: TAP 点无法投递到 stdout（fd 1 不可写：${lastError && lastError.code ? lastError.code : 'unknown'}）` +
        '——空 stdout 会被 tap-parser 判 ok:true，故按投递失败置非零退出码\n')
    } catch { /* stderr 也不可写：退出码已非零，不需要再留证 */ }
  }
  return false
}

const testFileArg = process.argv[1] || ''
const testFileName = path.basename(testFileArg)

// 诊断（仅 XBK_TAP_DIAG_LOG 注入时）：记录进程 START / 周期 RSS / EXIT；被外部信号杀掉时
// 不会留下 EXIT 行（SIGKILL 无法捕获），可直接与看门狗击杀（WATCHDOG）区分。
let diagFd = null
let diagMod = null
if (process.env.XBK_TAP_DIAG_LOG) {
  try { diagMod = require('./tap-shim-diag') } catch { diagMod = null }
}
const diagLog = (line) => { try { if (diagMod) diagMod.appendTrace(line) } catch { /* 诊断失败不影响测试判定 */ } }
if (diagMod) {
  try {
    diagFd = diagMod.startExitDiag(process.env.XBK_TAP_DIAG_LOG, testFileName)
  } catch { /* 诊断失败不影响测试判定 */ }
}
diagLog(`TAP_INIT argv=${JSON.stringify(process.argv.slice(1))} cwd=${process.cwd()} pid=${process.pid} ppid=${process.ppid} heapLimitMB=${Math.round(require('node:v8').getHeapStatistics().heap_size_limit / 1048576)}`)

// 只统计、不改行为：正文里如果真出现 TAP 形状的行，退出时在 stderr 上留证据（供 canary 报告核对）。
let foreignTapLines = 0

// 1) stdout 让给 TAP
const TAP_SHAPED = /^(?:not ok|ok)\b|^1\.\.\d+\s*$|^Bail out!/m
process.stdout.write = function (chunk, encoding, callback) {
  try {
    const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    if (TAP_SHAPED.test(text)) foreignTapLines++
  } catch { /* 统计失败不影响转发 */ }
  return process.stderr.write(chunk, encoding, callback)
}

// 3) 诊断（仅 CI dry run）：把每个测试文件自己的输出另存一份（实现见 scripts/tap-shim-diag.js）。
//    动机（2026-11-15 实测）：tap-runner 只吐「test_app_unit.js # exit code 1」，不转发子进程输出
//    ⇒ 19 个 TAP 段在 dry run 阶段批量红，日志里看不到是哪条断言。注入 XBK_TAP_LOG_DIR 时启用；
//    未注入（本地直跑）不落任何文件、不改变任何判定口径。
if (process.env.XBK_TAP_LOG_DIR && testFileName) {
  try {
    require('./tap-shim-diag').installTee(process.env.XBK_TAP_LOG_DIR, testFileName)
  } catch { /* 诊断装不上不影响测试判定 */ }
}

// 2) 跳过判定：与 run_unit_tests.js 的 UNIT_SUITES 过滤严格同源。
//    返回 { skip, fatal } 两个**互斥**结果，语义不能混用：
//      skip  = 「本文件不该在本入口运行」（与 command 档同源的正常语义）⇒ ok # SKIP + exit 0
//      fatal = 适配层自身失效（读不到注册表）⇒ not ok + exit 1
//    C10-038：旧实现把 fatal 也当 skip 返回，于是「读不到注册表」变成 `ok # SKIP` + exit 0，
//    与这里的注释（fail-closed）正相反——tap-parser 会把那条记成**通过**，适配层失效在 TAP 档里
//    与全绿无法区分。
function resolveSkip (file) {
  const SKIP = (reason) => ({ skip: reason, fatal: null })
  const FATAL = (reason) => ({ skip: null, fatal: reason })
  if (!file) return { skip: null, fatal: null }
  let suites
  try {
    // C10-039：CI 生产档里 tap-runner 的 nodeArgs 是**真实仓库**的绝对路径（stryker.tap.config.js），
    // 所以这里解析到的也是真实仓库的 test_suites.js——不是「沙箱那份」。只有本套件的探针/夹具把
    // shim 复制进 <sandbox>/scripts/ 时，相对路径才会落到 <sandbox>/test_suites.js（夹具注册表）；
    // 沙箱副本与真实仓库同 commit、同内容，两条路径在 CI 下不改行为。
    // 用**字面量相对路径**（相对本模块文件解析 ⇒ <shim 所在根>/test_suites.js）：既避免 './test_suites'
    // 误解析到 scripts/ 下（不存在）而静默失败，也避免 `require(<变量>)` 触发静态分析告警
    // （Codacy「dynamically import a module by calling require using a non-literal string」）。
    suites = require('../test_suites.js').SUITES
  } catch (err) {
    // 读不到注册表就无法保证「跳过集合与 command 档一致」——fail-closed：判红（not ok + 非 0 退出），
    // 绝不静默放行成「跳过」。
    return FATAL(`无法读取 test_suites.js（${err.message}）；跳过集合无法与 command 档对齐`)
  }
  if (!Array.isArray(suites)) return FATAL('test_suites.js 未导出 SUITES 数组（跳过集合无法与 command 档对齐）')
  const suite = suites.find(s => s.file === file)
  if (!suite) return SKIP('未注册进 test_suites.js（run_unit_tests.js 同口径：不在 SUITES 即不运行）')
  // C10-010：SKIP_SUITES 的强制清空发生在**进入 TAP 档**那一刻——stryker.tap.config.js 在配置加载期写死
  //   `process.env.SKIP_SUITES = ''`（tap-runner 逐文件 spawn 时按 {...process.env} 继承），与 command 档
  //   scripts/mutation-child.js 同源。所以本文件**不再**需要「CI 的 step env 没设它」这条假设：档内
  //   process.env.SKIP_SUITES 恒为空串，下面这条判据只有在「不经 stryker.tap.config.js、直接调用本 shim」
  //   时才可能命中（test_suite_registry.js 把它作为「与 command 档同源的跳过语义」锁定，故保留）。
  const skipSuites = new Set((process.env.SKIP_SUITES || '').split(',').map(s => s.trim()).filter(Boolean))
  if (skipSuites.has(file)) return SKIP(`SKIP_SUITES 显式跳过（SKIP_SUITES=${process.env.SKIP_SUITES}）`)
  if (suite.integration) return SKIP('integration（run_unit_tests.js 同口径排除）')
  if (suite.mutationSkip) return SKIP('mutationSkip（Stryker 沙箱内不可运行：行数元校验误报）')
  return { skip: null, fatal: null }
}

// 三个 TAP 行必须**全部**投递成功才算这一个测试点被投递（部分投递 = 残缺 TAP 流，同样不可信）。
let deliveredPoints = 0
let pointEmitted = false
function emitPoint (ok, note) {
  // note 必须压成**单行**：它可能来自 err.message（带 "Require stack:" 与多行栈），直接拼进 TAP 点
  // 会把一个测试点撕成多行、plan(1..1) 与 extra 行错位（C10-038 实测：旧实现在该沙箱里正是如此）。
  const suffix = note === undefined || note === null ? '' : ` # ${String(note).replace(/\s+/g, ' ').trim()}`
  const delivered = [
    say('TAP version 13'),
    say(`${ok ? 'ok' : 'not ok'} 1 - ${testFileName || 'unknown'}${suffix}`),
    say('1..1')
  ]
  pointEmitted = true
  const allDelivered = delivered.every(Boolean)
  // C10-008：空 TAP 流的真实判据就是这个计数——tap-runner 对每个测试文件**无条件**合成 1 条
  // TestResult（tapResultToTestResult，id/name 都是文件名），所以报告里的 tests 条数 = 文件数，
  // 空流时照样是 66。「投递了几个点」只有 shim 知道。
  if (allDelivered) deliveredPoints++
  return allDelivered
}

// dry run 判定（C10-008）：tap-runner 的 runFile() 用 `STRYKER_DRY_RUN` 区分 dry run 与变异体跑
// （dist/src/setup/env.cjs: strykerDryRun = 'STRYKER_DRY_RUN'，hook.cjs 按它决定是否删 mutantCoverage）。
// 只有 dry run 写逐文件记录：变异体跑是「文件 × 变异体」重复 spawn 同一批文件，记进去只会淹没证据、
// 也会让「点数」失去「这段测试集产出了几个点」的含义。
// fail-closed：该标志一旦改名 ⇒ 一条记录都不写 ⇒ 摘要按 tapPoints=0 判红并点名「无记录」，
// 宁可响亮误红，也不要静默放行成「测试跑过」（这正是 C10-008 要堵的假绿通道）。
const isDryRun = process.env.STRYKER_DRY_RUN === 'true'

// stryker coverage hook 的产出文件名：与 dist/src/setup/env.cjs 的 tempTapOutputFileName(pid) 同口径
// （`stryker-output-${pid}.json`，写在 spawn 出来的被测进程 cwd）。
const coverageJsonName = `stryker-output-${process.pid}.json`

// 子进程覆盖桥（dry run）：tap-runner 只把覆盖率 hook 预加载到本测试文件进程；本测试文件
//   spawn 的 node 子进程（如 `execFileSync(node, ['-e', probe])`）里 require 的插桩模块把覆盖
//   写在自己的 `global.__stryker__.mutantCoverage`，父进程看不到 ⇒ perTest 归因缺失 ⇒ TAP 档判
//   NoCoverage 且不跑任何测试。这里给子进程挂 `--require <bridge>`（`NODE_OPTIONS` 被 spawn 继承，
//   孙进程同样挂上），子进程退出时把覆盖写到私有目录的 `<pid>-<tid>.json`；父进程退出时按 mutation id 累加合并进
//   自己那份 stryker-output-<pid>.json 的 `mutantCoverage`（由 annotateCoverageJson 在 hook 落盘后做）。
// 只对 dry run 生效：变异体跑不需要覆盖（hook 在非 dry run 会删掉 mutantCoverage），且避免给
//   每个变异体 × 测试文件 × 子进程加 --require 开销。任何失败都只降级（不改变退出码/输出），
//   没有桥时行为与旧实现逐字相同。
let childCovDir = null
let childCovInstalled = false

function installChildCoverageBridge () {
  if (!isDryRun || childCovInstalled) return childCovDir
  childCovInstalled = true
  try {
    const bridgeFile = path.resolve(__dirname, 'tap-child-coverage-bridge.js')
    // 桥文件不在（例如只复制了 shim 的旧夹具沙箱）⇒ 不注入 NODE_OPTIONS：否则之后任何 node 子进程
    // （包括看门狗 Worker）启动都会因找不到 --require 模块直接失败 ⇒ 退化为旧行为（fail-soft），
    // 不放一个必然炸的预加载选项出去。
    if (!fs.existsSync(bridgeFile)) return null // nosemgrep（bridgeFile = path.resolve(__dirname, 固定文件名)，无外部输入）
    // **嵌套 shim**（测试文件自己又 spawn 一个 `-r tap-shim.js` 的 node 子进程，如
    // test_ci_skip_suites 的 shim 探针）：该子进程已继承外层 XBK_TAP_CHILD_COV_DIR 与
    // NODE_OPTIONS 里的 bridge ⇒ 它自己（及其孙进程）直接写外层目录即可。若在这里再建一个
    // 新目录并覆盖 env，孙进程的覆盖会落进新目录，而嵌套 shim 没有 stryker-output-<pid>.json
    // （没预加载 hook）可合并 ⇒ 那份覆盖既进不了它的输出、又随新目录被清掉（外层永远看不到）；
    // 且看门狗若超时 rmSync 新目录/或误删外层目录都会破坏属主。故：直接复用外层目录，但
    // **不接管**合并与清理（childCovDir 保持 null ⇒ annotate/cleanup/watchdog.cleanupDir 都不碰它）。
    // 现有 tap-runner 不会在同一进程重复 require shim：tap.nodeArgs 只给每个测试子进程一次
    // `-r`，看门狗 Worker 显式 execArgv: [] 且清掉 NODE_OPTIONS（见 startFileWatchdog）。
    const inheritedCovDir = process.env.XBK_TAP_CHILD_COV_DIR
    const inheritedOptions = process.env.NODE_OPTIONS || ''
    if (inheritedCovDir && inheritedOptions.includes(bridgeFile)) {
      return inheritedCovDir
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-tap-cov-'))
    // NODE_OPTIONS 是空格分词：路径含空白时加双引号（Node 的 NODE_OPTIONS 解析支持引号，实测）。
    const requireOpt = `--require=${/\s/.test(bridgeFile) ? `"${bridgeFile}"` : bridgeFile}`
    const inherited = (process.env.NODE_OPTIONS || '').trim()
    if (!inherited.includes(bridgeFile)) {
      process.env.NODE_OPTIONS = inherited ? `${inherited} ${requireOpt}` : requireOpt
    }
    process.env.XBK_TAP_CHILD_COV_DIR = dir
    childCovDir = dir
    return dir
  } catch (err) {
    // 建不了目录/改了 env 失败 ⇒ 退化为没有桥（与旧实现一致），只留 stderr 证据不动退出码。
    try {
      fs.writeSync(2, `tap-shim: 子进程覆盖桥未能启用（${err && err.code ? err.code : 'unknown'}）——本 dry run 的 perTest 归因可能退化\n`)
    } catch { /* stderr 也不可写：桥本来就是纯增益路径 */ }
    return null
  }
}

function cleanupChildCovDir () {
  if (!childCovDir) return
  const dir = childCovDir
  childCovDir = null
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch { /* 清理失败不得改变退出码；临时目录在 os.tmpdir 下，由系统兜底回收 */ }
}

// (a) 把 tapPoints 写进**已产出**的 coverage JSON。hook.cjs 的 process.on('exit', finalCleanup) 比本
//    文件先注册 ⇒ 退出时它先写、这里后读，读到的就是它刚落的文件（文件头 10-13 行记了这个顺序）。
//    任何失败都只留 stderr 证据、**不动退出码**：tap-runner 拿这个文件当唯一输入（JSON.parse），
//    注解只是附加键，注解本身出问题不该把整段判成 RuntimeError。
function annotateCoverageJson (points) {
  try {
    // 存在性由**这一次读**自己判定，不再先 `existsSync` 探一次：那是 check-then-use——检查与使用之间
    // 路径可被替换（换 inode / 换类型），于是「检查看到的」与「实际读写的」可以不是同一个对象
    // （CodeQL js/file-system-race；本仓同一条规则的先例：scripts/console.js 读锁帧、
    // scripts/mutation-json.js 的 readGuardedBytes）。
    // 语义不变：ENOENT = hook 没产出这个文件（非 tap-runner 环境、或 hook 未被预加载）本是正常路径之一，
    // 旧实现由 `existsSync` 静默返回；现在只看这次读自己的 errno。其它错误照旧交给外层 catch：
    // stderr 留证、**不动退出码**。
    let raw
    try {
      raw = fs.readFileSync(coverageJsonName, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return
      throw err
    }
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    // 子进程覆盖先并入（父进程自己的 static/perTest 在 hook 落盘的 raw 里；合并只会增加命中数）。
    mergeChildCoverage(parsed, childCovDir)
    parsed.tapPoints = points
    fs.writeFileSync(coverageJsonName, JSON.stringify(parsed))
  } catch (err) {
    try {
      fs.writeSync(2, `tap-shim: tapPoints 未能写进 coverage JSON（${err && err.code ? err.code : 'unknown'}）——摘要将只依赖 TAP 点记录\n`)
    } catch { /* stderr 也不可写：注解不是判据，不升级为退出码 */ }
  }
}

// (b) 逐文件追加一行记录，供 mutation.yml 的「记录 statusReason 摘要与 TAP 空流表征」步聚合。
//     路径由工作流注入（runner.temp：逐 job 独立、不进缓存也不进 artifact）；未注入时不写——
//     本地直接跑 shim 不落任何文件，也不会在仓库里留下脏文件。
function appendTapPointRecord (points, exitCode) {
  const target = process.env.XBK_TAP_POINTS_LOG
  if (!target || !isDryRun) return
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    // 单行小 JSON（< PIPE_BUF）：并发 append 不会互相截断
    fs.appendFileSync(target, JSON.stringify({ file: testFileName || '', points, exit: exitCode }) + '\n')
  } catch (err) {
    try {
      fs.writeSync(2, `tap-shim: TAP 点记录未能写入 ${target}（${err && err.code ? err.code : 'unknown'}）——摘要将看到 0 条记录\n`)
    } catch { /* stderr 也不可写：摘要侧会因「0 条记录」判红，仍然响亮 */ }
  }
}

// 单一出口（C10-008）：投点与落记录必须在**同一处**，且 handler 在模块加载期就注册——
// skip/fatal/无参三个分支会 process.exit 硬退出（阻止被测文件继续执行），分支里注册的 handler
// 根本不会存在；而每条路径都必须留记录，散着注册必然漏一两个分支。
process.on('exit', (code) => {
  if (!pointEmitted) {
    // 正常路径：被测文件已跑完（main module），按退出码投唯一那个 TAP 点。
    emitPoint(code === 0, code === 0 ? undefined : `exit code ${code}`)
    if (foreignTapLines > 0) {
      // 已经转发到 stderr，TAP 流里看不到；这里只是如实留证，供 canary 判断风险面。
      try {
        fs.writeSync(2, `tap-shim: 正文里出现过 ${foreignTapLines} 行 TAP 形状输出（已转发到 stderr，未污染 TAP 流）\n`)
      } catch { /* stderr 不可写：留证降级，不影响退出码 */ }
    }
  }
  annotateCoverageJson(deliveredPoints)
  // 退出码用 process.exitCode 优先：投点失败时 say() 会在本 handler 里把它置 1，而 'exit' 事件带的
  // code 是 process.exit() 的入参（硬退出那条路径上仍是 0）——记录里必须写**真实**退出码，
  // 否则「投递失败」在记录里会伪装成「正常退出、只是 0 个点」。
  appendTapPointRecord(deliveredPoints, process.exitCode == null ? code : process.exitCode)
  // 合并/注解都做完后清理私有目录（子进程已退出并写完文件；清理失败不影响退出码）。
  cleanupChildCovDir()
})

// 4) 每个 TAP 测试文件子进程的看门狗（XBK_TAP_FILE_TIMEOUT_MS，未设/≤0 关闭 ⇒ 本地默认行为不变）。
//    为什么不能用主线程的 setTimeout：变异体可以把被测文件变成同步死循环（如 `i++` → `i--`），
//    主线程事件循环永远回不来，回调没有机会执行。Worker 线程有自己的事件循环，仍能按时触发；
//    它直接往继承到的 fd 1 写合法的失败 TAP 点、补写 hook 本应落盘的 stryker-output-<pid>.json，
//    再 SIGKILL 整个进程：
//      - tap-runner 解析到 `not ok` ⇒ 该文件记为测试失败（变异体被 Killed），而不是干等 timeoutMS；
//      - 先写 TAP 再杀，避免「非零退出且无失败测试 ⇒ RuntimeError」的语义损失；
//      - worker.unref()：正常退出不被看门狗拖住；进程退出时 worker 一并消失。
//    ⚠️ 为什么必须补写 stryker-output-<pid>.json（C11-001，实测坐实）：tap-runner 的 runFile() 在
//    `captureTapResult` **之后无条件** `await fs.readFile(tempTapOutputFileName(pid))`
//    （tap-test-runner.js:113-116，随后 fs.rm）。这份文件只由 hook.cjs 的 `process.on('exit')` 写，
//    而 SIGKILL **不触发 exit 钩子** ⇒ 文件不存在 ⇒ ENOENT 抛进 run() 的 catch ⇒ DryRunStatus.Error
//    ⇒ 整段记 RuntimeError（不是「该变异体被测失败」）。所以 worker 在杀进程前按 hook 的真实 schema
//    （cwd 下写 `{}`；dry run 带 `mutantCoverage:{}`；设了 hitLimit 时带 `hitCount:0`）落一份最小等价文件
//    ——空 mutantCoverage 是诚实的（超时的文件确实没报出覆盖率），而 `hitCount:0` 不会触发
//    determineHitLimitReached（要求 hitCount > hitLimit），该变异体按「测试失败」结算。
//    ⚠️ 只杀直接 pid，**不杀后代**：tap-runner 用默认 spawn 选项（无 detached），子进程与 runner 同进程组，
//    不能 kill(-pgid)（会连 runner 一起杀）；后代进程若存在会活到各自的收尾/超时。已登记为残余风险。
//    ⚠️ **退出边界 race（must_fix）**：看门狗到点是「主线程已跑完/正在退出」时，强杀或覆盖 coverage JSON
//    会把一次正常退出变成空 mutantCoverage（dry run 静默 NoCoverage）或 SIGKILL 假 RuntimeError。两道闸：
//      ① 主线程 'exit' 事件一开始（prependListener，先于 hook 的 finalCleanup 注册）就把共享
//         SharedArrayBuffer 标志置 1；worker 到点先 Atomics.load，已置位即 return（不写、不强杀）；
//      ② worker 写前先读 stryker-output-<pid>.json，能 JSON.parse 成对象（hook 已落盘）也直接 return。
//    两层合起来覆盖「已写完 coverage JSON 正在退出」与「exit 事件已开始、hook 还没写完」两个窗口。
//    ⚠️ **dry run 也走这条路径**（tap-runner.run() 逐文件串行 spawn 全部 testFiles，没有并发）：阈值因此
//    必须覆盖「正常套件在插桩后的耗时」。CI dry run 日志实测「Ran 48 tests … net 218.7s」是**串行 48 个
//    文件的总耗时**（单文件必然 <218.7s，但 218.7s 不是单文件上界）。单文件本机实测 84–86s（test_console.js
//    422 用例）；240s 只比串行总耗时高 1.1×、比单文件实测高 ~2.8×，C=8 变异跑下多个文件并发争抢时
//    余量偏薄 ⇒ 本版按段取 300s（console 段）/ 600s（其余 TAP 段），数值由 mutation.yml 的
//    `XBK_TAP_FILE_TIMEOUT_MS` 表达式按段注入（见 mutation.yml 的看门狗注释）。
//    ⚠️ **不声称** 300/600 大于 Stryker 的有效超时：TAP perTest 下 netTimeMs 是覆盖集各测试文件耗时之和
//    （有效上限 ≈ netTimeMs×1.5+timeoutMS；console ≈254s，utils ≈672s）⇒ 多文件聚合时看门狗可能先于
//    Stryker 有效超时触发，此时该变异体记 Killed、守卫按 `TAP file timeout after` 归入「真挂死」。
//    ⚠️ 残余风险：若该文件在 600s 后才完成且本可通过，会被记成 Killed 而非 Timeout（更不是 Survived）⇒ 分数虚高；
//    不得宣称「口径不变」。阈值按**单文件耗时**（84–86s）设，保留 300/600 是为及时截住内存炸弹。
//    ⚠️ **看门狗还必须盯内存（C11-006，实测坐实）**：死循环变异体若不是空转而是边循环边分配（如
//    xbk_formatter.js 的 `_plainTextAttr` 在 `nextOpen/nextParen` 表变异后 while 不前进、`out += slice` 无限拼接；
//    xbk_failure_policy.js 的 `SECRET_KV_PREFIX_RE` 丢 `g` 标志后 exec 不前进；xbk_sendNotify_slim.js 的
//    `mdImagesToPlain` 在 `bang === -1` 判断被变异后无限追加），V8 堆先撞上限（CI `--max-old-space-size=768`
//    下约 180–270s、堆 2045MB）由 V8 直接 `FATAL ERROR: ... JavaScript heap out of memory` 终止（SIGABRT，
//    不跑 exit 钩子）——比 600s 的时间线早得多 ⇒ 没有任何 TAP 点、也没有 stryker-output-<pid>.json，
//    tap-runner 记成「Tap process exited with code null」⇒ 该段多出 RuntimeError、fail-closed 守卫判红
//    （run 51752097772 的 formatter 4 个 / failure-policy 1 个 / sendnotify-part2 2 个即此，非 600s 看门狗触发）。
//    故 worker 每 50ms 用 `process.memoryUsage.rss()` 看进程 RSS：越过 `heap_size_limit − max(128MiB, 30%)`
//    就按同一条「看门狗击杀」路径（写 not ok + 补写 coverage JSON + SIGKILL）结算，TAP 点写
//    `# TAP file memory limit reached (rss NMB > MMB)`（守卫的 watchdog 正则同时认这条），变异体记为
//    Killed 而不是让 V8 崩成 RuntimeError。阈值依据（本机实测，heap_size_limit=624MB）：最重的测试文件
//    test_filter.js 峰值 RSS 308MB、test_console.js 279MB，均远低于阈值 499MB；CI 768MB 上限下阈值
//    ≈605MB，正常套件 RSS 约 300–500MB。残余风险：RSS 含非堆内存（外部 Buffer 等），若某正常套件合法
//    占用超过该阈值会被误记成 watchdog Killed（按「该文件失败」结算）；阈值留 20% 余量且实测最重文件
//    仅约一半，若将来有重内存新套件必须重测此余量。
function watchdogMemoryThreshold () {
  try {
    const v8 = require('node:v8')
    const heapLimit = v8.getHeapStatistics().heap_size_limit
    if (!Number.isFinite(heapLimit) || heapLimit <= 0) return null
    const margin = Math.max(128 * 1024 * 1024, Math.floor(heapLimit * 0.3))
    const threshold = heapLimit - margin
    return threshold > 0 ? threshold : null
  } catch {
    return null
  }
}

function watchdogCoveragePayload () {
  // 仅在被 tap-runner spawn 时才补写（这两个 env 由 tap-test-runner.runFile 注入）：
  // 本地直接 `node -r tap-shim.js x.js` 超时不该在 cwd 留下 stryker-output-<pid>.json 脏文件。
  const dryRun = process.env.STRYKER_DRY_RUN
  const activeMutant = process.env.__STRYKER_ACTIVE_MUTANT__
  if (dryRun === undefined && activeMutant === undefined) return null
  const payload = {}
  const hitLimit = process.env.STRYKER_HIT_LIMIT
  if (hitLimit) {
    payload.hitLimit = Number(hitLimit)
    payload.hitCount = 0
  }
  if (dryRun === 'true') payload.mutantCoverage = {}
  return JSON.stringify(payload)
}

function startFileWatchdog (ms) {
  if (!Number.isFinite(ms) || ms <= 0) return null
  let Worker
  try {
    ({ Worker } = require('node:worker_threads'))
  } catch {
    return null // 无 worker_threads（极旧 Node）⇒ 保持无看门狗行为，不阻塞测试
  }
  const lines = [
    'TAP version 13',
    `not ok 1 - ${testFileName || 'unknown'} # TAP file timeout after ${ms}ms`,
    '1..1'
  ].join('\n') + '\n'
  // 退出边界闸①：exit 事件一开始就置位（prependListener 抢在 hook 的 finalCleanup 之前）；
  // worker 到点时若已置位 = 主线程已在退出流程中，直接 return（不覆盖 coverage JSON、不强杀）。
  const exitFlag = new SharedArrayBuffer(4)
  const exitView = new Int32Array(exitFlag)
  process.prependListener('exit', () => { Atomics.store(exitView, 0, 1) })
  // V8 堆上限在**主线程**读（worker 自己的 isolate 有独立堆，读不到主线程已用堆）；RSS 是进程级的，
  // worker 里 `process.memoryUsage.rss()`（实测 Node 22）能看到主线程分配导致的 RSS 增长。
  const memoryThreshold = watchdogMemoryThreshold()
  // 看门狗的两条击杀路径共用同一份 TAP 落盘/退出时序（fatal）：时间线到点，或者 RSS 先逼近堆上限。
  const workerSource = [
    "'use strict'",
    "const { workerData } = require('node:worker_threads')",
    "const fs = require('node:fs')",
    'let killed = false',
    'function dlog (msg) {',
    '  if (workerData.diagFd === null) return',
    "  try { fs.writeSync(workerData.diagFd, new Date().toISOString() + ' pid=' + workerData.pid + ' WATCHDOG ' + msg + '\\n') } catch {}",
    '}',
    'function fatal (lines, why) {',
    "  if (killed) { dlog('skip already-killed why=' + why); return }",
    '  killed = true',
    "  dlog('TRIGGER why=' + why)",
    // 闸①：主线程已在 exit 流程（见 startFileWatchdog 的 prependListener）
    "  if (workerData.exitFlag && Atomics.load(new Int32Array(workerData.exitFlag), 0) !== 0) { dlog('skip exit-in-progress'); return }",
    // 闸②：hook 已落盘（能 parse 成对象）⇒ 不写、不强杀；否则可能覆盖成空（dry run 静默 NoCoverage）
    '  if (workerData.output) {',
    '    try {',
    "      const parsed = JSON.parse(fs.readFileSync(workerData.output.file, 'utf8'))",
    "      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { dlog('skip output-already-written'); return }",
    '    } catch {}',
    '  }',
    // 先把 hook 本应落盘的 coverage JSON 写出来（SIGKILL 不触发 exit 钩子 ⇒ 否则 runFile 读它时 ENOENT）
    '  if (workerData.output) {',
    "    try { fs.writeFileSync(workerData.output.file, workerData.output.payload); const st = fs.statSync(workerData.output.file); dlog('coverage_write ok size=' + st.size + ' mtimeMs=' + Math.round(st.mtimeMs)) } catch (e) { dlog('coverage_write err=' + ((e && e.code) || (e && e.message))) }",
    '  }',
    '  // stdout 是管道且可能非阻塞：写满时 writeSync 会抛 EAGAIN；直接吞掉会让 tap-runner 收不到 TAP 失败行，\n' +
    '  // 把看门狗击杀误记成 RuntimeError。这里对 EAGAIN/EINTR 短暂重试，最多 ~500ms。\n' +
    '  let tapWritten = 0; let tapTries = 0; let tapErr = ""\n' +
    '  try {\n' +
    '    const buf = Buffer.from(lines)\n' +
    '    let off = 0\n' +
    '    const sleeper = new Int32Array(new SharedArrayBuffer(4))\n' +
    '    while (off < buf.length && tapTries < 1000) {\n' +
    '      try {\n' +
    '        const n = fs.writeSync(1, buf, off, buf.length - off)\n' +
    '        if (n > 0) { off += n; tapWritten = off; tapTries = 0 } else break\n' +
    '      } catch (e) {\n' +
    '        tapErr = String((e && e.code) || (e && e.message) || e)\n' +
    '        if (e && (e.code === \'EAGAIN\' || e.code === \'EINTR\')) { Atomics.wait(sleeper, 0, 0, 1); tapTries++ } else break\n' +
    '      }\n' +
    '    }\n' +
    '  } catch (e) { tapErr = String((e && e.code) || (e && e.message) || e) }',

    // 看门狗路径不经 exit handler（SIGKILL 前先清掉子进程覆盖私有目录，避免 /tmp 残留）
    "  dlog('tap_write bytes=' + tapWritten + '/' + Buffer.byteLength(lines) + ' tries=' + tapTries + ' err=' + tapErr + ' cleanupDir=' + (workerData.cleanupDir ? 1 : 0))",
    '  if (workerData.cleanupDir) { try { fs.rmSync(workerData.cleanupDir, { recursive: true, force: true }) } catch {} }',
    "  dlog('KILL target=' + workerData.pid + ' signal=SIGKILL')",
    "  try { process.kill(workerData.pid, 'SIGKILL') } catch {}",
    '}',
    'setTimeout(() => fatal(workerData.lines, "file-timeout " + workerData.ms + "ms"), workerData.ms)',
    'if (workerData.memory && workerData.memory.threshold > 0) {',
    "  const rssOf = typeof process.memoryUsage.rss === 'function' ? process.memoryUsage.rss : () => process.memoryUsage().rss",
    '  setInterval(() => {',
    '    let rss = 0',
    '    try { rss = rssOf() } catch { return }',
    '    if (!rss || rss <= workerData.memory.threshold) return',
    '    const rssMB = Math.round(rss / 1048576)',
    '    const thresholdMB = Math.round(workerData.memory.threshold / 1048576)',
    '    fatal("TAP version 13\\nnot ok 1 - " + workerData.fileName + " # TAP file memory limit reached (rss " + rssMB + "MB > " + thresholdMB + "MB)\\n1..1\\n", "memory-limit rss " + rssMB + "MB > " + thresholdMB + "MB")',
    '  }, workerData.memory.pollMs)',
    '}'
  ].join('\n')
  let worker
  try {
    worker = new Worker(
      workerSource,
      // execArgv: [] 必须显式清空：Worker 默认继承 process.execArgv（含 `-r tap-shim.js`），
      // 否则 shim 会在 worker 里被再次预加载（argv[1] 为空）并抢先产出一个错误的 TAP 点。
      {
        eval: true,
        execArgv: [],
        // Worker 会按继承的 process.env.NODE_OPTIONS 再预加载一次（实测：缺文件即 worker 启动失败，
        // 看门狗静默失效 → 同步死循环永远挂住）。看门狗不需要任何预加载，显式清掉 NODE_OPTIONS。
        env: (() => {
          const workerEnv = { ...process.env }
          delete workerEnv.NODE_OPTIONS
          return workerEnv
        })(),
        workerData: {
          ms,
          pid: process.pid,
          lines,
          fileName: testFileName || 'unknown',
          diagFd,
          exitFlag,
          cleanupDir: childCovDir,
          memory: memoryThreshold === null ? null : { threshold: memoryThreshold, pollMs: 50 },
          output: (() => {
            const payload = watchdogCoveragePayload()
            return payload === null ? null : { file: coverageJsonName, payload }
          })()
        }
      }
    )
    worker.unref()
    worker.on('error', (err) => { diagLog(`WATCHDOG_ERROR ${err && (err.stack || err.message || err)}`) })
    diagLog(`WATCHDOG_ARMED timeoutMs=${ms} memoryThresholdMB=${memoryThreshold === null ? 'off' : Math.round(memoryThreshold / 1048576)} pollMs=50`)
  } catch {
    return null
  }
  return worker
}

const decision = resolveSkip(testFileName)

if (!testFileName) {
  diagLog('DECISION missing-test-file')
  // argv[1] 缺失，适配层没被 tap-runner 正确调用，必须响亮失败（否则静默变成「全绿」）。
  emitPoint(false, 'tap-shim 无法从 argv[1] 取到被测文件')
  process.exitCode = 1
} else if (decision.fatal) {
  diagLog(`DECISION fatal reason=${decision.fatal}`)
  // 适配层失效：not ok + 非 0 退出（tap-runner 记 RuntimeError ⇒ 响亮），且**不执行**被测文件——
  // 跳过集合无法与 command 档对齐时照跑，等于让 TAP 档的测试集与 command 档悄悄分叉。
  emitPoint(false, decision.fatal)
  process.exit(1)
} else if (decision.skip) {
  diagLog(`DECISION skip reason=${decision.skip}`)
  // 跳过点也必须真的投递出去：投递失败时不能用 process.exit(0) 把 say() 置的非零退出码盖掉
  // （C10-007：空 stdout + exit 0 会被 tap-parser 判 ok:true）。
  const delivered = emitPoint(true, `SKIP ${decision.skip}`)
  process.exit(delivered ? 0 : 1)
} else {
  diagLog(`DECISION run timeoutMs=${process.env.XBK_TAP_FILE_TIMEOUT_MS || 'off'}`)
  // 看门狗只在真正要执行被测文件时启用；skip/fatal 分支已同步退出，不需要它。
  const fileTimeoutMs = Number(process.env.XBK_TAP_FILE_TIMEOUT_MS || 0)
  // 子进程覆盖桥必须在被测文件开始执行前装好（NODE_OPTIONS 传给之后 spawn 的 node 子进程）。
  installChildCoverageBridge()
  startFileWatchdog(fileTimeoutMs)
}
// 正常路径无需注册任何东西：上方模块加载期注册的单一 exit handler 会在被测文件跑完后投点 + 落记录。
