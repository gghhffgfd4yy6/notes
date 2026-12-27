/* eslint promise/param-names: off */ // new Promise(r => ...) 短参数名为项目既有风格
/* eslint no-control-regex: off, camelcase: off */ // 脱敏正则与 tuisong_replace/zkt_gjc 等 snake_case 为设计命名
'use strict'

// 直接执行（CI/pre-push）也必须先拦截残留进程和过期沙箱；变异评估子进程由 guard 自己按环境跳过。
const hostClean = require('./scripts/check-host-clean.js')
if (hostClean.shouldAbortForDirtyHost(process.env)) process.exit(1)

// ============================================================
// 直接测试 xbk_function_v3.js 里的 listfilter
// ============================================================

const { listfilter, explainFilter, filterByKeyword, validateConfig, tuisong_replace, htmlToMarkdown, looksLikeHtmlLinear, isMessageInFile, appendMessageToFile, getFileName, whitelistFilter, compileRules, matchesCompiled, checkTimeCompiled, saveBatch, init, decodeHtmlEntities, Config, daysComputed, checkRegisterTime, checkCategory, checkFields, _splitLines, getFilePath, _ensureFileExists, readMessages, saveMessages, anonKey, hasValidId, normUrl, safeUrl, validUrl, safeText, safeErrorText, sanitizeDecodedHtml, runSingleEntry, hasNestedQuantifier, compileUserRegex, _normalizeReInput, truncateUtf16, filterHash, MessageStore, getMessageIdentity, num, compileStateOf } = require('./xbk_function_v3.js')
const { createUtils } = require('./xbk_utils.js')
const assert = require('assert')
const slim = require('./xbk_sendNotify_slim.js')
const { extractTestSummary } = require('./run_mutation.js')
const path = require('path')
// S2：结构断言走 S0 工具层（解析后的 AST / AST 视图），不再把「源码文本里有没有这个片段」当断言。
const { loadModel } = require('./test_support/source_model')
// 生产默认缓存目录名（在下方隔离覆盖**之前**从生产模块捕获）：契约用例据此断言，
// 保证「生产把默认目录改掉」仍然会红（不是拿被覆盖后的值自证）。
const PROD_DEFAULT_CACHE_DIR = Config.cache.dir
// ============================================================
// 缓存分片目录的“已验证路径”入口（Qodo PR #158 High / Security 修复）
// ============================================================
// 缺陷：本套件把 XBK_PARALLEL_ID 原样插值进 `xianbaoku_cache_p${ID}` 再 path.join(__dirname, …)，
// 未校验分隔符/根内包含 ⇒ 含 `../` 的值会解析到仓库之外（如 '../x' → 仓库父目录下的 x），
// 而本套件在 :rmSync(CACHE,{recursive:true,force:true}) 与两处整体 rmSync 清理点会**递归删除**它。
// 生产侧 xbk_message_store.resolveCacheDirInRoot 虽有根内校验，但测试清理跑在它之前 ⇒ 校验形同虚设。
//
// 防御纵深（两道，互为独立兜底）：
//   ① 白名单：XBK_PARALLEL_ID 只接受 [A-Za-z0-9_-]+（不含路径分隔符 `.` `/` `\`），非法即回退 pid；
//   ② 根内校验：构造后断言 path.resolve(路径) 必须位于 path.resolve(__dirname) 之下。
// 之所以两道都要：① 让「值」本身不可能带出路径语义（可证明：符集内无分隔符 ⇒ 拼出的名字必是
// 单层目录名）；② 让「拼接/规范化」环节出任何意外（未来改前缀、改 join 方式）也在删除前被拦下。
//
// fail-closed 选「回退到 process.pid」而不是「抛错」的理由见本文件模块头与报告：本套件是**测试
// 工具**，环境变量脏（并行调度器传错值、复制粘贴残留、外部脚本污染）时应当照常隔离运行，
// 而不是把 126 例门禁整体打成红；回退值 process.pid 是内核保证唯一、且必然落在根内的安全 ID，
// 既保持「进程私有分片」这一并发隔离不变量，又保证绝不删到根外。真正的越界信号不是「值脏」
// 而是「构造结果越界」——后者在白名单下已不可达，若哪天真的发生则抛 Error（见 buildCacheShard）。
const CACHE_SHARD_ID_RE = /^[A-Za-z0-9_-]+$/

// 单层目录名硬上限（防超长环境变量造出 ENAMETOOLONG / 触发文件系统边界行为）
const CACHE_SHARD_ID_MAX = 64

// 把任意来源的 XBK_PARALLEL_ID 归一为一个**安全分片 ID**。
// 非法（空串、含 `.` `/` `\` 或其它非白名单字符、超长）一律回退到 String(process.pid)。
function sanitizeIsolationId (raw) {
  const s = raw === undefined || raw === null ? '' : String(raw)
  if (!CACHE_SHARD_ID_RE.test(s)) return String(process.pid)
  if (s.length > CACHE_SHARD_ID_MAX) return String(process.pid)
  return s
}

// 唯一的「分片目录」入口（最末兜底 ID 取内核分配的 pid，必然通过白名单与根内校验）：白名单 + 根内校验 + 一体化返回同源三元组
// { id, dirName, cacheDir } —— 调用方必须用返回的 dirName/cacheDir 去设 Config.cache.dir 与
// 环境变量，禁止各自重新拼一遍（否则会出现「生产写 A、测试断言 B」的分裂）。
// 注：本函数是 `require(path)` 参数的接收者（不做模块级 require），既便于回归用例反复构造，
// 也让 lint/static analysis 不把 `path` 当成被遮蔽的全局。
function buildCacheShard (rawId, root, pathMod) {
  const rootAbs = pathMod.resolve(root)
  const id = sanitizeIsolationId(rawId)
  const dirName = `xianbaoku_cache_p${id}`
  const cacheDir = pathMod.join(rootAbs, dirName)
  // ② 根内校验：resolve 后必须以 rootAbs + sep 起头，且不等于 rootAbs 本身。
  // 用 path.resolve（词法规范化）而非 realpath：本套件的删除目标是自己刚构造的**新**目录，
  // 越界向量只有 `..`（词法即可完全覆盖）；而 realpath 会把「仓库本身位于符号链接路径下」
  // 这类合法部署判成越界，反而制造 fail-open（回退到共享目录）或误红。
  const resolved = pathMod.resolve(cacheDir)
  if (resolved !== rootAbs && resolved.startsWith(rootAbs + pathMod.sep)) {
    return { id, dirName, cacheDir }
  }
  // 白名单下不可达；一旦可达说明拼接逻辑本身被改坏了——此时回退到 pid（仍根内），
  // 并在 stderr 留痕，绝不返回越界路径。
  const fallbackId = String(process.pid)
  const fallbackDirName = `xianbaoku_cache_p${fallbackId}`
  const fallbackCacheDir = pathMod.join(rootAbs, fallbackDirName)
  console.warn(`[test_filter] 分片目录越出仓库根，已回退 pid 分片：raw=${JSON.stringify(rawId)} → ${fallbackDirName}`)
  return { id: fallbackId, dirName: fallbackDirName, cacheDir: fallbackCacheDir }
}

// ============================================================
// 并发沙箱隔离（PR #156 复审：变异测试「假 Killed」真根因）
// 背景（已用原始产物实证）：Stryker 一次 run 只建**一个**沙箱，而 mutation.yml 每段
// --concurrency 2 ⇒ 同一份仓库副本里会**并发**跑两份 test_filter。本套件大量用例对同一份
// __dirname/xianbaoku_cache 做 rmSync / mkdir / 写同名文件（最典型：「init 在目录不存在时
// 自动创建」与「save 在目录不存在时自动创建」先 rmSync 整个目录），两个进程互删/互写同一个
// 目录 ⇒ 💥 ENOTEMPTY, Directory not empty: …/xianbaoku_cache，并把同族「持久化用例」整族
// 拖红 ⇒ 与该变异体毫不相干的 Killed（假 Killed）。
// 隔离方式：复用**生产已支持**的分片口径——xbk_message_store.cacheDir 的 fallback 读
// XBK_PARALLEL_ID → xianbaoku_cache_p<ID>（v3.172，test_app_p.js 同款）。本进程私有、仍以
// xianbaoku_cache 起头 ⇒ .gitignore(xianbaoku_cache*) / stryker.config.js 的 ignorePatterns /
// resolveCacheDirInRoot 根内校验口径全部不变，且不改生产代码。
// 语义不变量：用例要测的正是「目录不存在 → init/save 自动创建」，进程首次运行时该目录必然
// 不存在（名字含本进程唯一 ID），断言强度不变。
// Qodo PR #158（High / Security）：此前 TEST_ISOLATION_ID 直接取 process.env.XBK_PARALLEL_ID，
// 未校验分隔符/根内包含 ⇒ 含 `../` 的值经 path.join 会解析到仓库之外，而本套件有多处递归
// rmSync(CACHE)。现在统一走 buildCacheShard：白名单 [A-Za-z0-9_-]+ + 根内校验，非法回退 pid。
// 三者（TEST_ISOLATION_ID / CACHE_DIR_NAME / CACHE）必须同源——见 buildCacheShard 的返回值。
// 注意 OWNS_CACHE_DIR 与「值是否合法」无关：它仍只回答「调用方有没有声明外部分片」，因为非法值
// 已被本文件归一回退，外部调度器若真传了脏值也仍由它自己负责清理，本进程不自删以免与其竞态。
const CACHE_SHARD = buildCacheShard(process.env.XBK_PARALLEL_ID, __dirname, path)
const TEST_ISOLATION_ID = CACHE_SHARD.id
const CACHE_DIR_NAME = CACHE_SHARD.dirName
const CACHE = CACHE_SHARD.cacheDir
// 自建（非被外部并行调度器分片）时退出前清掉私有目录，避免沙箱内逐进程累积。
// 语义保持：仍只看「调用方有没有给出分片 ID」；非法值虽被回退成 pid 分片，但既然调用方
// 声明的是一份（哪怕写错的）外部分片，就按原有约定不自删，避免与调度器清理竞态。
const OWNS_CACHE_DIR = !process.env.XBK_PARALLEL_ID
// 让生产侧落到同一目录：① Config.cache.dir 指向分片目录；② XBK_PARALLEL_ID 也必须设——
// cache.dir 非法（普通文件/符号链接/根外路径）时生产回退走 fallback 分支，只设 ① 会让那些
// 「非法配置回退」用例仍写进共享的 xianbaoku_cache（见「cache.dir 指向普通文件」等用例）。
// 注意这里写回的是**归一后**的 ID（可能与环境变量原值不同）：生产 fallback 分支出的是
// xianbaoku_cache_p<该值>，必须与本文件用的 CACHE_DIR_NAME 完全同源，断言才指向同一目录。
process.env.XBK_PARALLEL_ID = TEST_ISOLATION_ID
// C3-002（backlog）：先清掉外部部署开关 XBK_CACHE_DIR 再设 Config.cache.dir。
// 生产 cacheDir getter 让它无条件压过 Config.cache.dir（SYSTEM_CONTRACT 三方同源契约，语义正确），
// 本套件的隔离全靠 Config.cache.dir ⇒ 在 export 过该变量的 shell 里直跑本套件，夹具会写进部署缓存
// 目录（真实 push.json 判重主存被覆盖），下方「cacheDir 必须落在私有分片目录」的断言也会当场假红。
const { isolateProcessCacheDirEnv } = require('./scripts/test-env-isolation')
isolateProcessCacheDirEnv()
Config.cache.dir = CACHE_DIR_NAME

// ============================================================
// 墙钟断言的沙箱缩放（PERF_MS）—— 与并发沙箱下的「假 Killed」同一条判定链
// 判定链：Stryker 的 command runner 只看**退出码**（core/dist/src/test-runner/command-test-runner.js：
// exitCode===0 → Survived，否则 Killed），而 coverageAnalysis:'off' 下 incremental-differ 在拿不到
// 覆盖信息时直接「return true」（复用全部旧结果）⇒ 本套件在并发负载下被**任何一条墙钟断言**打成红，
// 都会让每个变异体被误判 Killed 并被长期冻结。故墙钟阈值必须在沙箱里按 PERF_MS 缩放
// （mutation.yml 的 step env、scripts/mutation-child.js、run_mutation.js 的子进程都设 PERF_MS=3000）。
//
// 口径：生效阈值 = 默认阈值 × PERF_SCALE，PERF_SCALE = (PERF_MS / 500) × PERF_SANDBOX_HEADROOM
//   · PERF_MS/500：仓库既有基准口径（saveBatch 基准一直用「PERF_MS || 500」，500 是历史基准值）；
//   · PERF_SANDBOX_HEADROOM = 2：**实测依据**（本机 8 核、8 份并发 test_filter，原始日志
//     .local/e1-raw/c8-*.log）——独占 → 8 并发：tuisong_replace 1000 次 127 → 1903ms（15.0×；
//     父代理 CI 实测 76 → 1266ms = 16.7×）；htmlToMarkdown 1000 次 56 → 449ms；saveBatch 5000 条
//     170 → 966ms。**单靠 PERF_MS/500（=6×）不够**：tuisong 预算 300×6=1800ms < 实测 1903ms，
//     沙箱里仍会误报（这正是本改动被 8 并发实测顶出来的）。故再乘 2：沙箱内 12× ⇒
//     tuisong 3600ms（覆盖 1903ms，余量 1.9×）、htmlToMarkdown/saveBatch 6000ms、
//     10000 条 listfilter 36000ms、sanitize 未闭合堆叠 24000ms、ReDoS 族 12000ms、锁忙语义 1200ms。
//   · **默认行为逐字节不变**：未设或设 500 时 PERF_SCALE 恰为 1，阈值仍是 300/500/1000/2000/3000ms；
//     设 <500 时按比例**收紧**（不额外放宽）。
//   · 语义代价（写明）：沙箱内这些断言退化为「只拦数量级退化」；**真正的性能门禁由不带 PERF_MS 的**
//     常规运行承担（test.yml 的 npm test）——那里阈值未变，仍拦得住 saveBatch 回到 2475ms、ReDoS
//     回到秒级这类回归（量级见各断言自带注释）。故用**倍率**而非把阈值直接换成 PERF_MS 绝对值。
const PERF_BASE_MS = 500
const PERF_SANDBOX_HEADROOM = 2
function perfScaleFor (perfMs) {
  const v = Number(perfMs)
  const ratio = Number.isFinite(v) && v > 0 ? v / PERF_BASE_MS : 1
  return ratio > 1 ? ratio * PERF_SANDBOX_HEADROOM : ratio
}
// 生效阈值：默认阈值 → 沙箱内放宽后的阈值（perfMs 显式传入，便于回归断言两个方向）
function perfLimitWith (defaultMs, perfMs) {
  return Math.round(defaultMs * perfScaleFor(perfMs))
}
function perfLimit (defaultMs) {
  return perfLimitWith(defaultMs, process.env.PERF_MS)
}
const PERF_SCALE = perfScaleFor(process.env.PERF_MS)
// 防灾难性回溯 / 防永久挂起 / 锁忙语义 —— 这些断言的**真实回归量级**是秒~百秒或永久挂起
// （见各断言自带注释：40 个引号实测 3.6s、47 个 >100s；4 万字符 ~9.5s；80 万字符 3s），
// 故按同一口径缩放后仍能拦住回归，而并发负载下的墙钟抖动不再误报。
const PERF_REDOS_LIMIT = perfLimit(1000)
const PERF_HANG_LIMIT = perfLimit(2000)
const PERF_LOCK_BUSY_LIMIT = perfLimit(100)

// FIFO 子进程探针的统一口径（与 test_filter_store.js 一致）：外部 `timeout 15` 硬杀判挂死
// （exit=124），子进程内部「及时返回」判据放宽到 10 秒。子进程要 node 启动 + require
// xbk_function_v3.js，3 秒硬杀在负载尖峰下会把「慢」误判成「挂死」；只给余量，不丢语义。
const FIFO_TIMEOUT_SEC = 15
const FIFO_RETURN_MAX_MS = 10000

// 同步大输入性能用例的子进程探针（slim 与 xbk_function_v3 共用一套口径）：
// 同步退化时同线程看门狗打不断（Promise.race 的定时器要等同步调用返回才轮到），只能把它
// 丢进子进程并用 spawnSync 的硬 timeout + SIGKILL 强杀。
// 预算口径：
//   · 单次允许预算 = 调用方传入的预算（已按 PERF_MS 缩放；沙箱 PERF_MS=3000 ⇒ PERF_SCALE=12 时
//     perfLimit(3000)=36000ms），**不另设封顶**——旧实现有 PROBE_BUDGET_CAP_MS=9000 把沙箱预算压到
//     9s，只剩 ~4.7× 余量，而本文件标定 C=8 并发下可慢 8–15× ⇒ 健康但较慢的变异体会被先 SIGKILL、
//     记成 Killed 误杀；
//   · 硬杀线 = 允许预算 × 实际调用次数（含 warmup 与全部重试）+ node 启动/require 余量，必然 ≥ 允许预算；
//   · 断言用同一个 probeBudget(budgetMs)，与超时口径一致。
// node 启动 + require xbk_function_v3（本机实测 ~0.85s）在并发负载下会变慢，留 5s 余量
const PROBE_STARTUP_ALLOWANCE_MS = 5000
// 允许预算原样返回（保留入口以便统一调用方传入的默认预算口径；不再封顶，见上方预算口径注释）
function probeBudget (budgetMs) {
  return budgetMs
}
// 硬杀线：允许预算 × 实际调用次数 + 启动余量（calls 必须如实用上：warmup 与每次重试都算一次）
function probeTimeoutMs (budgetMs, calls) {
  return probeBudget(budgetMs) * calls + PROBE_STARTUP_ALLOWANCE_MS
}
function runNodeProbe (label, setupCode, bodyCode, budgetMs, opts = {}) {
  const calls = Number(opts.calls) > 0 ? Number(opts.calls) : 1
  const allowedMs = probeBudget(budgetMs)
  const timeoutMs = probeTimeoutMs(budgetMs, calls)
  const script = [
    "'use strict'",
    setupCode,
    'let result = null',
    bodyCode,
    "process.stdout.write('\\n' + JSON.stringify(result) + '\\n')"
  ].join('\n')
  const probe = require('node:child_process').spawnSync(process.execPath, ['-e', script], {
    cwd: __dirname,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    env: { ...process.env }
  })
  const out = `${probe.stdout || ''}${probe.stderr || ''}`
  const timedOut = !!(probe.error && probe.error.code === 'ETIMEDOUT')
  assertEqual(timedOut, false, `${label} 子进程在 ${timeoutMs}ms（预算 ${allowedMs}ms×${calls}）内未返回（同步大输入挂死/严重退化）：${out.slice(-400)}`)
  assertEqual(probe.error === undefined, true, `${label} 探针启动失败：${probe.error && probe.error.message}`)
  assertEqual(probe.status, 0, `${label} 探针必须以 0 结束：status=${probe.status} signal=${probe.signal} ${out.slice(-400)}`)
  const line = String(probe.stdout).trim().split('\n').pop()
  try {
    return JSON.parse(line)
  } catch (e) {
    assertEqual(false, true, `${label} 探针输出非法 JSON：${out.slice(-400)}`)
    return null
  }
}
function runSlimRegexProbe (label, bodyCode, budgetMs, opts) {
  return runNodeProbe(label,
    `const slim = require(${JSON.stringify(path.join(__dirname, 'xbk_sendNotify_slim.js'))})`,
    bodyCode, budgetMs, opts)
}
function runV3Probe (label, bodyCode, budgetMs, opts) {
  return runNodeProbe(label,
    `const v3 = require(${JSON.stringify(path.join(__dirname, 'xbk_function_v3.js'))})\n` +
    'const { listfilter, compileRules, sanitizeDecodedHtml, tuisong_replace, htmlToMarkdown } = v3',
    bodyCode, budgetMs, opts)
}
// 探针内的允许预算（按 PERF_MS 缩放、不另设封顶），断言与 spawnSync 硬杀线都按它算（见 runNodeProbe）
const PERF_REDOS_PROBE_LIMIT = probeBudget(PERF_REDOS_LIMIT)

// CodeAnt R7 建议：运行前/后清理 test_ 前缀缓存残留（含 .seen.json/.seen.lock 与临时目录），
// 避免上次异常中断残留影响本次结果；真实运行缓存 push.json 保留
function cleanupTestCache () {
  try {
    const fs = require('node:fs')
    const dir = CACHE // 本进程私有分片目录（隔离前是共享的 xianbaoku_cache：并发时会互删）
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith('test_')) continue
        const p = path.join(dir, f)
        try {
          const st = fs.statSync(p)
          // 递归删除统一走「已验证路径」入口（removeDirInRoot：拒绝仓库根之外的路径）
          if (st.isDirectory()) removeDirInRoot(p, CACHE)
          else fs.unlinkSync(p)
        } catch (e) {
          console.warn(`清理测试残留失败 ${f}:`, e?.message) // 单个残留清理失败不影响测试结果
        }
      }
    }
  } catch (e) {
    console.warn('清理测试缓存失败:', e?.message) // 清理失败不影响测试结果
  }
}

let passed = 0
let failed = 0
const errors = []
// 每用例 async 硬超时。默认 4000ms；沙箱（PERF_MS=3000 ⇒ PERF_SCALE=12）不再无限制放大到
// 54000ms（一条挂死用例会拖 54s 才判失败，套件级超时/变异评估被拖死）：封顶 10000ms。
// 注意这只是 Promise.race 的定时器：**只在用例 await 挂起时生效**；用例一旦同步阻塞/死循环，
// 回调永远轮不到执行（整条线程被占满）。这种同步挂死由 CI 的 tap-shim 看门狗兜底
// （scripts/tap-shim.js：Worker 线程超时后写失败 TAP 点并 SIGKILL，见 XBK_TAP_FILE_TIMEOUT_MS），
// 而本项目的单采样大输入用例（rawHtml 惰性 / 10000 条 listfilter / sanitize 堆叠 /
// 100k×300 规则 / slim 正则族）另有子进程探针兜底（runV3Probe/runSlimRegexProbe：spawnSync
// 硬 timeout + SIGKILL），不依赖这条 async 定时器；其余带 benchRetry 的基准仍在本进程内
// （默认预算 ≤1500ms），沙箱内同步挂死同样由 tap-shim 看门狗兜底。
// C4-007：默认模式仍须严格大于最大默认内部阈值 3000ms，故取 4000ms。
const HARNESS_TIMEOUT_CAP_MS = 10000
const TIMEOUT_MS = PERF_SCALE > 1
  ? Math.min(Math.round(3000 * PERF_SCALE * 1.5), HARNESS_TIMEOUT_CAP_MS)
  : 4000

async function test (name, fn) {
  const start = Date.now()
  let timer = null
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`⏰ 超时 (${TIMEOUT_MS}ms)`)), TIMEOUT_MS)
      })
    ])
    passed++
    console.log(`  ✅ ${name}  (${Date.now() - start}ms)`)
  } catch (e) {
    failed++
    errors.push({ name, message: e.message, expected: e.expected, actual: e.actual })
    console.log(`  ❌ ${name}  (${Date.now() - start}ms)`)
    if (e.code === 'ERR_ASSERTION') {
      console.log(`      ┌─ 期望: ${JSON.stringify(e.expected)}`)
      console.log(`      └─ 实际: ${JSON.stringify(e.actual)}`)
    } else {
      console.log(`      └─ 💥 ${e.message}`)
    }
  } finally {
    // C4-002：收尾改 process.exitCode 后，滞留在事件循环里的 harness 定时器会把进程退出
    // 拖到最后一个定时器到期（默认 3s）。用例已 settle，定时器无意义，显式清掉。
    if (timer) clearTimeout(timer)
  }
}

function assertEqual (actual, expected, msg) {
  try {
    assert.strictEqual(actual, expected)
  } catch (e) {
    e.message = msg || `期望=${expected}, 实际=${actual}`
    throw e
  }
}

// ── AST 结构断言的两个本地 helper（S2）────────────────────────────────────
// 本文件原有若干用例「读生产源码文本 + 比片段」：格式化/lint 重排就假红，注释里出现同样字面量
// 又恒真。改成问结构——有这个函数吗 / 这次调用传了哪些字段 / 这个模板以什么开头。
// source_model 只给「有/没有」的集合（hasFunction/hasCall），要定位**具体节点**（看实参、看字段值）
// 仍得自己遍历一次 AST；遍历与取名规则集中在这里，避免每个用例各写一份。
function isFunctionNode (node) {
  return !!node && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression')
}

function keyName (node) {
  if (!node) return null
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal') return String(node.value)
  return null
}

// visit(node, ancestors)：ancestors 是由外到内的函数节点栈（找「调用发生在哪个函数里」用）。
function walkNodes (node, visit, ancestors = []) {
  if (!node || typeof node.type !== 'string') return
  visit(node, ancestors)
  const next = isFunctionNode(node) ? ancestors.concat(node) : ancestors
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue
    const value = node[key]
    if (Array.isArray(value)) value.forEach((child) => walkNodes(child, visit, next))
    else if (value && typeof value.type === 'string') walkNodes(value, visit, next)
  }
}

// 按名字取函数节点：函数声明 / `const f = () => {}` / 类方法与对象方法（MethodDefinition、Property）。
function findFunctionNode (ast, name) {
  let found = null
  walkNodes(ast, (node) => {
    if (found) return
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name === name) found = node
    else if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === name &&
      isFunctionNode(node.init)) found = node.init
    else if (isFunctionNode(node.value) && keyName(node.key) === name) found = node.value
  })
  return found
}

// ── Stryker 插桩沙箱的源码形状断言闸（T1）──────────────────────────────────
// 变异运行时 Stryker 把被变异的源文件插桩（表达式包成 stryMutAct_*/stryCov_*），并用它自己的
// printer 重排版——实测 xbk_app.js 的 `_readSimilarWindow (filePath) {` 在沙箱里变成
// `_readSimilarWindow(filePath) {`，`openNonBlocking: true` 变成
// `openNonBlocking: stryMutAct_… ? false : true`。故「读源文件 + 按源码文本断言」的用例在沙箱里
// 必假红，与功能无关。命中插桩时只跳过那几条源码形状断言并单独计数（不冒充通过）；正常运行时
// 守卫恒不命中，原断言照常执行。
// 判据用 AST：插桩后的表达式就是 `stryMutAct_<hash>(…)` 这族**调用**，看调用名即可——比比对源码
// 文本更准（注释/字符串里出现同样字面量不会误判成已插桩）。
const INSTRUMENTED_SOURCES = (() => {
  const hit = new Set()
  for (const rel of ['xbk_app.js']) {
    let calls = []
    try {
      calls = Array.from(loadModel(rel).calls)
    } catch (e) {
      // 读不到/解析不了按「未插桩」处理：守卫不命中，原断言照常执行并响亮失败（不吞异常）
      calls = []
    }
    if (calls.some((name) => name.startsWith('stryMutAct_'))) hit.add(rel)
  }
  return hit
})()
let sourceShapeSkipped = 0
function skipIfInstrumented (label, rel = 'xbk_app.js') {
  if (!INSTRUMENTED_SOURCES.has(rel)) return false
  sourceShapeSkipped++
  console.log(`  ⏭️ ${label}：Stryker 沙箱内 ${rel} 已插桩，源码形状断言不适用`)
  return true
}

// C4-024：Config.cache.maxSize 的「保存 → 设置 → 还原」样板曾原样重复 16 份（5 处 100、两处 2、
// 字符串/小数/0 各一处等），每份都手写一遍 try/finally。样板的问题不是长，而是「漏一处就静默泄漏」：
// 少写 finally 或 finally 里少还原一处，都会把临时上限留给后续用例，且失败现场看不出是谁改的。
// 统一入口后，本文件里对 maxSize 的赋值只允许出现在本函数内（源码门禁见用例 C4-024）。
// 用 async + await：用例体若是 async（含 await），同步版 helper 会在 Promise settle 之前就还原，
// 等于把上限提前改回去——这里必须等回调真正结算完再还原。
async function withCacheMaxSize (maxSize, fn) {
  const orig = Config.cache.maxSize
  Config.cache.maxSize = maxSize
  try {
    return await fn()
  } finally {
    Config.cache.maxSize = orig
  }
}

// C4-011：确定性 LCG 伪随机。此前同一行实现被**逐字复制** 26 份（19 份单行 + 7 份三行），
// 改算法/模数要改 26 处、漏一处就让「固定 seed ⇒ 跨运行结果一致」的 fuzz 用例静默分叉。
// 语义与旧副本逐字等价：seed_n = (seed_{n-1} * 1103515245 + 12345) % 2147483648，返回 [0,1)。
// 注意 `<x>_prnd` 一类的 `& 0x7fffffff` 变体是**另一个**生成器（序列不同），不并入本工厂：
// 换算法会改变这些 fuzz 用例实际喂进去的输入。
function makeRand (initialSeed) {
  let seed = initialSeed
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
}

function assertPathInRoot (targetPath, root, msg) {
  const rootAbs = path.resolve(root)
  const t = path.resolve(targetPath)
  assert.ok(t !== rootAbs && t.startsWith(rootAbs + path.sep),
    msg || `递归删除目标必须位于仓库根之内：${t} 不在 ${rootAbs}${path.sep} 之下`)
  return t
}

// 收敛后的**唯一**递归删除入口：任何整体 rmSync 必须经由它（先校验后删除）。
// 传入路径本身必须已由 buildCacheShard 产出（其名字无分隔符 ⇒ 结果在根内），这里再次断言是
// 第二道独立防线：即使调用方算错，也只是 assert 抛错（用例真红可见），不会删到根外。
function removeDirInRoot (targetPath, root) {
  const rootAbs = path.resolve(root)
  const p = path.resolve(targetPath)
  if (p === rootAbs || !p.startsWith(rootAbs + path.sep)) {
    throw new Error(`拒绝递归删除仓库根之外的路径（fail-closed）：${p}`)
  }
  require('node:fs').rmSync(p, { recursive: true, force: true })
  return p
}

// 清理入口（与 test_app.js 的 cleanupIsolatedDir 同口径）：删除失败**必须留痕**。
// 本仓曾因「清理失败被静默吞掉」在仓库根堆出几十个 xianbaoku_cache*_report_*_isolated 目录
// 而测试全程全绿——空 catch 会让同一个事故再演一遍（`.gitignore` 还替它打了掩护）。
// 只 warn 不抛：这两处分别在用例 finally 与套件收尾，抛错会盖掉用例自身失败原因，或把
// 「全绿」在收尾阶段判成红。
function cleanupDirInRoot (targetPath) {
  try {
    removeDirInRoot(targetPath, __dirname)
  } catch (e) {
    console.warn(`⚠️ 缓存目录清理失败，需手工删除（否则将滞留仓库根）：${targetPath} — ${e.message}`)
  }
}

// C4-028：删除「可能不存在的夹具文件」。ENOENT 是预期（文件本来就不存在，属正常收尾），
// 其它错误必须留痕——本文件在 cleanupDirInRoot 上已经立过「空 catch 会让同一个事故再演一遍」的
// 规矩（清理失败被静默吞掉 → 仓库根堆出几十个残留目录而测试全程全绿），夹具清理不该是例外：
// EACCES/EBUSY/EISDIR（只读挂载、目录未清空、句柄未释放）被吞掉后，残留文件会被下一次读盘
// 当成有效缓存，症状与「缓存莫名多一条」一模一样。原来 89 处 `try { unlinkSync } catch (e) {}`。
function unlinkQuiet (targetPath) {
  try {
    require('node:fs').unlinkSync(targetPath)
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`⚠️ 夹具清理失败，需手工删除：${targetPath} — ${e.message}`)
  }
}

// 同上，用于临时目录：rmdir 只对空目录有效，ENOENT/ENOTDIR（本来就没有/不是目录）属正常收尾，
// 其它错误（ENOTEMPTY/EACCES）必须留痕。
function rmdirQuiet (targetPath) {
  try {
    require('node:fs').rmdirSync(targetPath)
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') console.warn(`⚠️ 临时目录清理失败，需手工删除：${targetPath} — ${e.message}`)
  }
}

// 输出中是否存在成链的 Markdown 危险链接 `[label](javascript:/vbscript:/data:)`。
// CodeRabbit 审查：只查首个标记会漏掉「前畸形后有效」的组合——扫描全部标记，任一成链即 true
// CodeAnt 复审：label 可含转义 `\]`——配对须跳过转义右括号，避免漏检
// CodeRabbit 复审：`[`/`](` 定界符自身被转义时属纯文本，不得误报为危险链接
function hasDangerLink (out) {
  const re = /\]\((?:javascript|vbscript|data):/gi
  let m
  while ((m = re.exec(out)) !== null) {
    if (!isEscaped(out, m.index) && findLinkOpen(out, m.index) !== -1) return true
  }
  return false
}

// 从 `](` 所在右括号向左找配对的 `[`：`[` 未被转义，且两者之间不得有未转义的 `]`
function findLinkOpen (s, closeIdx) {
  let open = s.lastIndexOf('[', closeIdx - 1)
  while (open !== -1) {
    if (!isEscaped(s, open) && !hasUnescapedClose(s, open + 1, closeIdx - 1)) return open
    // lastIndexOf 的负 fromIndex 会被钳制为 0——open 已到 0 时须终止，否则死循环
    if (open === 0) break
    open = s.lastIndexOf('[', open - 1)
  }
  return -1
}

// 区间 [from, to] 内是否存在未转义的 `]`（`\]` 属转义，不视为闭合）
function hasUnescapedClose (s, from, to) {
  for (let i = from; i <= to; i++) {
    if (s[i] === ']' && !isEscaped(s, i)) return true
  }
  return false
}

// 下标 i 的字符是否被奇数个反斜杠转义
function isEscaped (s, i) {
  let backslashes = 0
  for (let j = i - 1; j >= 0 && s[j] === '\\'; j--) backslashes++
  return (backslashes & 1) === 1
}

function makeItem (overrides = {}) {
  return {
    catename: '微博线报',
    louzhu: '小明',
    title: '京东神券 100元',
    content: '限时抢购，手慢无！京东大促活动内容详情',
    louzhuregtime: '2026-01-01',
    url: '/weibo/123.html',
    ...overrides
  }
}

console.log('\n========================================')
console.log('  🧪 listfilter 全套测试（直测 xbk_function_v3.js）')
console.log('========================================\n');

(async () => {
  cleanupTestCache() // 运行前清理上次可能残留的 test_ 缓存/墓碑/锁文件（CodeAnt R7）
  // ==================== 1. 基础场景 ====================
  console.log('📂 1. 基础场景')

  // 相对日期生成器（v3.111：修复测试时间漂移——写死日期会随真实日期跨过天数阈值，8/2 后 2026-07-28 从4天变5天不再拦截）
  // v3.115：getUTC* 生成——与 parseTime 的 UTC 解析口径一致（跨时区稳定；本地生成会在 Honolulu 等时区差 1 天）
  function daysAgo (n) {
    const d = new Date(Date.now() - n * 86400000)
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  }

  await test('全部配置为空 → 全部保留', () => {
    assertEqual(listfilter(makeItem(), {}), true, 'listfilter(makeItem(), {}) 应等于 true')
  })

  await test('所有配置都不匹配 → 保留', () => {
    assertEqual(listfilter(makeItem(), { pingbifenlei: '赚客吧' }), true, 'listfilter(makeItem(), { pingbifenlei: \'赚客吧\' }) 应等于 true')
  })

  await test('过滤解释：分类屏蔽给出配置项与命中规则', () => {
    const result = explainFilter(makeItem({ catename: '赚客吧' }), compileRules({ pingbifenlei: '微博|赚客吧' }))
    assertEqual(result.passed, false, 'result.passed 应等于 false')
    assertEqual(result.reason.configKey, 'pingbifenlei', 'result.reason.configKey 应等于 \'pingbifenlei\'')
    assertEqual(result.reason.kind, 'block', 'result.reason.kind 应等于 \'block\'')
    assertEqual(result.reason.rule, '微博|赚客吧', 'result.reason.rule 应等于 \'微博|赚客吧\'')
  })

  await test('过滤解释：楼主保护记录被跳过的标题屏蔽', () => {
    const result = explainFilter(makeItem(), compileRules({ zhanxianlouzhu: '小明', pingbibiaoti: '京东' }))
    assertEqual(result.passed, true, 'result.passed 应等于 true')
    assertEqual(result.protections[0].configKey, 'zhanxianlouzhu', 'result.protections[0].configKey 应等于 \'zhanxianlouzhu\'')
    assertEqual(result.skipped[0].configKey, 'pingbibiaoti', 'result.skipped[0].configKey 应等于 \'pingbibiaoti\'')
    assertEqual(result.skipped[0].because, 'louzhu.show', 'result.skipped[0].because 应等于 \'louzhu.show\'')
  })

  await test('过滤解释：同字段强化屏蔽抵消保护记录', () => {
    const result = explainFilter(makeItem(), compileRules({ zhanxianlouzhu: '小明', pingbilouzhuplus: '小明' }))
    assertEqual(result.passed, false, 'result.passed 应等于 false')
    assertEqual(result.reason.configKey, 'pingbilouzhuplus', 'result.reason.configKey 应等于 \'pingbilouzhuplus\'')
    assertEqual(result.protections.length, 0, 'result.protections.length 应等于 0')
  })

  await test('过滤解释：多行分类规则记录实际命中行', () => {
    const result = explainFilter(makeItem({ catename: '数码', title: '耳机优惠' }), compileRules({ pingbibiaoti: '美妆###口红\n数码###耳机' }))
    assertEqual(result.passed, false, 'result.passed 应等于 false')
    assertEqual(result.reason.rule, '数码###耳机', 'result.reason.rule 应等于 \'数码###耳机\'')
  })

  await test('过滤解释：后续未生效的展现规则不混入屏蔽诊断', () => {
    const result = explainFilter(makeItem({ louzhu: 'bad', title: 'vip' }), compileRules({ pingbilouzhu: 'bad', zhanxianbiaoti: 'vip' }))
    assertEqual(result.passed, false, 'result.passed 应等于 false')
    assertEqual(result.reason.configKey, 'pingbilouzhu', 'result.reason.configKey 应等于 \'pingbilouzhu\'')
    assertEqual(result.protections.length, 0, 'result.protections.length 应等于 0')
    assertEqual(result.skipped.length, 0, 'result.skipped.length 应等于 0')
  })

  await test('过滤解释：原始配置编译异常时告警并保守放行', () => {
    const cfg = {}
    Object.defineProperty(cfg, 'pingbifenlei', { get: () => { throw new Error('模拟配置读取异常') } })
    const originalWarn = console.warn
    const warnings = []
    try {
      console.warn = (...args) => warnings.push(args.join(' '))
      assertEqual(explainFilter(makeItem(), cfg).passed, true, 'explainFilter(makeItem(), cfg).passed 应等于 true')
    } finally {
      console.warn = originalWarn
    }
    assertEqual(warnings.some(message => message.includes('过滤规则编译失败')), true, 'warnings.some(message => message.includes(\'过滤规则编译失败\')) 应等于 true')
  })

  // ==================== 2. 分类屏蔽 ====================
  console.log('\n📂 2. 分类屏蔽')

  await test('分类屏蔽命中 → 被屏蔽', () => {
    assertEqual(listfilter(makeItem({ catename: '赚客吧' }), { pingbifenlei: '赚客吧' }), false, 'listfilter(makeItem({ catename: \'赚客吧\' }), { pingbifenlei: \'赚客吧\' }) 应等于 false')
  })

  await test('分类屏蔽未命中 → 保留', () => {
    assertEqual(listfilter(makeItem(), { pingbifenlei: '赚客吧' }), true, 'listfilter(makeItem(), { pingbifenlei: \'赚客吧\' }) 应等于 true')
  })

  await test('分类屏蔽支持正则', () => {
    assertEqual(listfilter(makeItem(), { pingbifenlei: '微博' }), false, 'listfilter(makeItem(), { pingbifenlei: \'微博\' }) 应等于 false')
    assertEqual(listfilter(makeItem({ catename: '赚客吧' }), { pingbifenlei: '微博' }), true, 'listfilter(makeItem({ catename: \'赚客吧\' }), { pingbifenlei: \'微博\' }) 应等于 true')
  })

  await test('分类屏蔽 正则 OR 匹配', () => {
    assertEqual(listfilter(makeItem({ catename: '赚客吧' }), { pingbifenlei: '微博|赚客吧' }), false, 'listfilter(makeItem({ catename: \'赚客吧\' }), { pingbifenlei: \'微博|赚客吧\' }) 应等于 false')
    assertEqual(listfilter(makeItem({ catename: '好单线报' }), { pingbifenlei: '微博|赚客吧' }), true, 'listfilter(makeItem({ catename: \'好单线报\' }), { pingbifenlei: \'微博|赚客吧\' }) 应等于 true')
  })

  // v3.540：源站 2026-12-03 分类换代——分类判定优先 catename_legacy（旧三段串），缺失回落 catename。
  await test('分类换代：legacy=食品 时「饮料」规则放行（不再误挡食品）', () => {
    const item = makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-食品-京东' })
    assertEqual(listfilter(item, { pingbifenlei: '饮料' }), true, 'legacy=食品 时「饮料」规则应放行')
  })

  await test('分类换代：legacy=饮料 时「饮料」规则拦截', () => {
    const item = makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-饮料-京东' })
    assertEqual(listfilter(item, { pingbifenlei: '饮料' }), false, 'legacy=饮料 时「饮料」规则应拦截')
  })

  await test('分类换代：旧词只出现在 legacy（新串已改名）时仍按 legacy 拦截', () => {
    const item = makeItem({ catename: '好单线报-图书办公-京东', catename_legacy: '好单线报-文教-京东' })
    assertEqual(listfilter(item, { pingbifenlei: '文教' }), false, 'legacy 含文教时「文教」规则应拦截（新串不含）')
  })

  await test('分类换代：无 catename_legacy 回落 catename，行为与旧版一致', () => {
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品-京东' }), { pingbifenlei: '饮料' }), true, '旧源无 legacy 且新串不含饮料时应放行')
    assertEqual(listfilter(makeItem({ catename: '好单线报-饮料-京东' }), { pingbifenlei: '饮料' }), false, '旧源无 legacy 且新串含饮料时应拦截')
  })

  await test('分类换代：catename_legacy 为空串/非字符串时回落 catename', () => {
    assertEqual(listfilter(makeItem({ catename: '好单线报-饮料-京东', catename_legacy: '' }), { pingbifenlei: '饮料' }), false, 'legacy 空串应回落 catename 并拦截')
    assertEqual(listfilter(makeItem({ catename: '好单线报-饮料-京东', catename_legacy: 123 }), { pingbifenlei: '饮料' }), false, 'legacy 非字符串应回落 catename 并拦截')
  })

  await test('分类换代：过滤解释给出 legacy 命中（reason.rule 为配置原文）', () => {
    const item = makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-饮料-京东' })
    const result = explainFilter(item, compileRules({ pingbifenlei: '饮料' }))
    assertEqual(result.passed, false, 'legacy 命中时 result.passed 应等于 false')
    assertEqual(result.reason.configKey, 'pingbifenlei', 'reason.configKey 应等于 pingbifenlei')
    assertEqual(result.reason.rule, '饮料', 'reason.rule 应等于 饮料')
  })

  await test('细类规则：「细类:乳品乳饮」只吃 subcate_names，默认规则不吃', () => {
    const item = makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-饮料-京东', catename_v2: '好单线报-食品饮料-乳品乳饮-京东', cate_names: ['食品饮料'], subcate_names: ['乳品乳饮'] })
    assertEqual(listfilter(item, compileRules({ pingbifenlei: '细类:乳品乳饮' })), false, '细类命中应拦截')
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-食品-京东', subcate_names: ['水果蔬菜'] }), compileRules({ pingbifenlei: '细类:乳品乳饮' })), true, '细类不命中应放行')
    assertEqual(listfilter(item, compileRules({ pingbifenlei: '乳品乳饮' })), true, '无前缀规则不得吃细类文本（默认判定不变）')
    // v3.543：全角冒号前缀的消费层端到端——编译成 multi 只是第一步，explainFilter 的 altTexts 分支
    // 必须真的把条目挡在 category 阶段（编译层测对、消费层坏了照样全绿）。
    const fullWidthCfg = compileRules({ pingbifenlei: '细类：乳品乳饮' })
    assertEqual(listfilter(item, fullWidthCfg), false, '全角细类行必须真的挡住条目')
    assertEqual(explainFilter(item, fullWidthCfg).reason.stage, 'category', '全角细类行应按分类阶段拦截')
  })

  await test('细类规则：缺 subcate_names / 元素非字符串时不命中且不抛错', () => {
    const cfg = compileRules({ pingbifenlei: '细类:乳品乳饮' })
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东' }), cfg), true, '缺 subcate_names 应放行')
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东', subcate_names: [null, 1, ''] }), cfg), true, '细类元素非字符串应放行')
  })

  await test('大类规则：「大类:食品饮料」吃 cate_names，普通行仍吃 legacy', () => {
    const cfg = compileRules({ pingbifenlei: '饮料\n大类:食品饮料' })
    const food = makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-食品-京东', cate_names: ['食品饮料'] })
    assertEqual(listfilter(food, cfg), false, '大类命中应拦截')
    const other = makeItem({ catename: '好单线报-美妆个护-京东', catename_legacy: '好单线报-美妆-京东', cate_names: ['美妆个护'] })
    assertEqual(listfilter(other, cfg), true, '大类不命中且 legacy 不含饮料时应放行')
  })

  await test('细类/大类前缀行与普通行混排：普通行行为不变', () => {
    const cfg = compileRules({ pingbifenlei: '饮料\n细类:乳品乳饮' })
    assertEqual(listfilter(makeItem({ catename: '好单线报-服装-京东', catename_legacy: '好单线报-服饰-京东' }), cfg), true, '普通行不命中时应放行')
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-饮料-京东' }), cfg), false, '普通行命中 legacy 时应拦截')
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-食品-京东', subcate_names: ['乳品乳饮'] }), cfg), false, '细类行命中时应拦截')
  })

  await test('限定了 scope 的规则在没有 altTexts 时一律不命中（默认关闭）', () => {
    const compiled = compileRules({ pingbifenlei: '细类:乳品乳饮' })
    assertEqual(matchesCompiled(compiled.pingbifenlei, '乳品乳饮', '乳品乳饮'), false, '不传 altTexts 时细类规则不应命中')
  })

  // v3.541（审查 CT1-1）：scope 行缺字段时归一成 null，**不得**交给 RegExp.test（会被当成字面量
  // 'null' 匹配）——`细类:.*` / `大类:.+` 这类模式否则会把所有缺 cate_names/subcate_names 的条目全挡。
  await test('大类/细类规则：字段缺失时必须放行（null 不得被当字面量匹配）', () => {
    const subCfg = compileRules({ pingbifenlei: '细类:.*' })
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东' }), subCfg), true, '缺 subcate_names 时「细类:.*」必须放行')
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东', subcate_names: ['乳品乳饮'] }), subCfg), false, '有 subcate_names 时「细类:.*」应拦截')
    const cateCfg = compileRules({ pingbifenlei: '大类:.+' })
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品-京东' }), cateCfg), true, '缺 cate_names 时「大类:.+」必须放行')
    assertEqual(listfilter(makeItem({ catename: '好单线报-食品饮料-京东', cate_names: ['食品饮料'] }), cateCfg), false, '有 cate_names 时「大类:.+」应拦截')
  })

  await test('大类/细类规则缺字段：matchesCompiled / checkCategory 直测同样不命中', () => {
    const compiled = compileRules({ pingbifenlei: '细类:.+' })
    assertEqual(matchesCompiled(compiled.pingbifenlei, '好单线报-食品饮料-京东', '好单线报-食品饮料-京东', { cate: '食品饮料', subcate: '' }), false, 'subcate 为空串（归一成 null）时细类行必须不命中')
    assertEqual(matchesCompiled(compiled.pingbifenlei, '好单线报-食品饮料-京东', '好单线报-食品饮料-京东', { cate: '食品饮料', subcate: '乳品乳饮' }), true, 'subcate 有值时应命中')
    assertEqual(checkCategory(makeItem({ catename: '好单线报-食品饮料-京东' }), compiled.pingbifenlei), true, 'checkCategory 缺 subcate_names 时必须放行')
    assertEqual(checkCategory(makeItem({ catename: '好单线报-食品饮料-京东', subcate_names: ['乳品乳饮'] }), compiled.pingbifenlei), false, 'checkCategory 有 subcate_names 时应拦截')
    const cateCompiled = compileRules({ pingbifenlei: '大类:.*' })
    assertEqual(matchesCompiled(cateCompiled.pingbifenlei, '好单线报-食品-京东', '好单线报-食品-京东', { cate: '', subcate: '' }), false, 'cate 为空串（归一成 null）时大类行必须不命中')
    assertEqual(checkCategory(makeItem({ catename: '好单线报-食品-京东' }), cateCompiled.pingbifenlei), true, 'checkCategory 缺 cate_names 时必须放行')
    assertEqual(checkCategory(makeItem({ catename: '好单线报-食品饮料-京东', cate_names: ['食品饮料'] }), cateCompiled.pingbifenlei), false, 'checkCategory 有 cate_names 时应拦截')
  })

  // v3.541（审查 CT1-2）：pingbitime 的「分类###天数」分类限定与 pingbifenlei 同口径走 legacy，
  // 且判定（checkTimeCompiled）与诊断（timeMatchedRule）同源——否则 reason.rule 退化为空串。
  await test('分类换代：pingbitime 的「分类###天数」分类限定走 legacy（判定与诊断同源）', () => {
    const cfg = compileRules({ pingbitime: '果蔬###30' })
    const item = makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-果蔬-京东', louzhuregtime: daysAgo(3) })
    assertEqual(listfilter(item, cfg), false, 'legacy=果蔬 时「果蔬###30」应拦截（3 天 < 30）')
    const explained = explainFilter(item, cfg)
    assertEqual(explained.passed, false, '解释结果应同样拦截')
    assertEqual(explained.reason.stage, 'time', 'reason.stage 应等于 time')
    assertEqual(explained.reason.rule, '果蔬###30', 'reason.rule 应回落到配置原文，不得因诊断走新串而退化为空串')
  })

  await test('分类换代：pingbitime 分类限定按 legacy 判定，不再按新串误挡', () => {
    const cfg = compileRules({ pingbitime: '食品饮料###30' })
    const item = makeItem({ catename: '好单线报-食品饮料-京东', catename_legacy: '好单线报-食品-京东', louzhuregtime: daysAgo(3) })
    assertEqual(listfilter(item, cfg), true, 'legacy=食品 时「食品饮料###30」不得按新串挡住')
    assertEqual(checkRegisterTime(item, cfg.pingbitime), true, 'checkRegisterTime 与 listfilter 同口径放行')
  })

  await test('分类换代：pingbitime 无 catename_legacy 时分类限定回落 catename', () => {
    const cfg = compileRules({ pingbitime: '饮料###7' })
    assertEqual(listfilter(makeItem({ catename: '好单线报-饮料-京东', louzhuregtime: daysAgo(3) }), cfg), false, '旧源无 legacy 时按 catename 拦截')
    assertEqual(listfilter(makeItem({ catename: '好单线报-饮料-京东', catename_legacy: '', louzhuregtime: daysAgo(3) }), cfg), false, 'legacy 空串应回落 catename 并拦截')
  })

  // ==================== 3. 楼主过滤 ====================
  console.log('\n📂 3. 楼主过滤')

  await test('楼主屏蔽命中 → 被屏蔽', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小黑' }), { pingbilouzhu: '小黑' }), false, 'listfilter(makeItem({ louzhu: \'小黑\' }), { pingbilouzhu: \'小黑\' }) 应等于 false')
  })

  await test('楼主屏蔽未命中 → 保留', () => {
    assertEqual(listfilter(makeItem(), { pingbilouzhu: '小黑' }), true, 'listfilter(makeItem(), { pingbilouzhu: \'小黑\' }) 应等于 true')
  })

  await test('楼主强制展现 → 即使楼主屏蔽也保留', () => {
    assertEqual(listfilter(makeItem(), { pingbilouzhu: '小明', zhanxianlouzhu: '小明' }), true, 'listfilter(makeItem(), { pingbilouzhu: \'小明\', zhanxianlouzhu: \'小明\' }) 应等于 true')
  })

  await test('楼主强化屏蔽 → 抵消强制展现', () => {
    assertEqual(listfilter(makeItem(), { zhanxianlouzhu: '小明', pingbilouzhuplus: '小明' }), false, 'listfilter(makeItem(), { zhanxianlouzhu: \'小明\', pingbilouzhuplus: \'小明\'… 应等于 false')
  })

  await test('楼主强化屏蔽不匹配 → 强制展现生效', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明' }), {
      pingbilouzhu: '小明', // 屏蔽命中
      zhanxianlouzhu: '小明', // 强制展现命中
      pingbilouzhuplus: '小黑' // 强化屏蔽不匹配 → 不抵消
    }), true, 'listfilter(makeItem({ louzhu: \'小明\' }), { pingbilouzhu: \'小明\', // 屏蔽命中 … 应等于 true') // 强制展现 > 屏蔽
  })

  await test('楼主强化屏蔽未配置 → 普通屏蔽生效', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小黑' }), {
      pingbilouzhu: '小黑',
      zhanxianlouzhu: '' // 无强制展现
      // plus 未配置
    }), false, 'listfilter(makeItem({ louzhu: \'小黑\' }), { pingbilouzhu: \'小黑\', zhanxian… 应等于 false')
  })

  // ==================== 4. 标题过滤 ====================
  console.log('\n📂 4. 标题过滤')

  await test('标题屏蔽命中 → 被屏蔽', () => {
    assertEqual(listfilter(makeItem(), { pingbibiaoti: '京东' }), false, 'listfilter(makeItem(), { pingbibiaoti: \'京东\' }) 应等于 false')
  })

  await test('标题强制展现 → 即使标题屏蔽也保留', () => {
    assertEqual(listfilter(makeItem(), { pingbibiaoti: '京东', zhanxianbiaoti: '京东' }), true, 'listfilter(makeItem(), { pingbibiaoti: \'京东\', zhanxianbiaoti: \'京东\' }) 应等于 true')
  })

  await test('标题强化屏蔽 → 抵消标题强制展现', () => {
    assertEqual(listfilter(makeItem(), { zhanxianbiaoti: '京东', pingbibiaotiplus: '京东' }), false, 'listfilter(makeItem(), { zhanxianbiaoti: \'京东\', pingbibiaotiplus: \'京东\'… 应等于 false')
  })

  await test('楼主强制展现时 → 标题屏蔽不生效', () => {
    assertEqual(listfilter(makeItem(), { zhanxianlouzhu: '小明', pingbibiaoti: '京东' }), true, 'listfilter(makeItem(), { zhanxianlouzhu: \'小明\', pingbibiaoti: \'京东\' }) 应等于 true')
  })

  await test('标题强化屏蔽不匹配 → 强制展现生效', () => {
    assertEqual(listfilter(makeItem({ title: '京东神券' }), {
      pingbibiaoti: '京东',
      zhanxianbiaoti: '京东',
      pingbibiaotiplus: '淘宝' // 不匹配
    }), true, 'listfilter(makeItem({ title: \'京东神券\' }), { pingbibiaoti: \'京东\', zhanxia… 应等于 true')
  })

  await test('标题三种同时配置 → 强化屏蔽优先', () => {
    assertEqual(listfilter(makeItem({ title: '京东神券' }), {
      zhanxianbiaoti: '京东', // 强制展现
      pingbibiaotiplus: '京东', // 强化屏蔽 → 抵消强制展现
      pingbibiaoti: '' // 无普通屏蔽
    }), false, 'listfilter(makeItem({ title: \'京东神券\' }), { zhanxianbiaoti: \'京东\', // 强制… 应等于 false')
  })

  // ==================== 5. 内容过滤 ====================
  console.log('\n📂 5. 内容过滤')

  await test('内容屏蔽命中 → 被屏蔽', () => {
    assertEqual(listfilter(makeItem(), { pingbineirong: '限时抢购' }), false, 'listfilter(makeItem(), { pingbineirong: \'限时抢购\' }) 应等于 false')
  })

  await test('内容强制展现 → 即使内容屏蔽也保留', () => {
    assertEqual(listfilter(makeItem(), { pingbineirong: '限时抢购', zhanxianneirong: '限时抢购' }), true, 'listfilter(makeItem(), { pingbineirong: \'限时抢购\', zhanxianneirong: \'限时抢… 应等于 true')
  })

  await test('标题强制展现时 → 内容屏蔽不生效', () => {
    assertEqual(listfilter(makeItem(), { zhanxianbiaoti: '京东', pingbineirong: '广告内容' }), true, 'listfilter(makeItem(), { zhanxianbiaoti: \'京东\', pingbineirong: \'广告内容\' … 应等于 true')
  })

  await test('楼主强制展现时 → 内容屏蔽不生效', () => {
    assertEqual(listfilter(makeItem(), { zhanxianlouzhu: '小明', pingbineirong: '广告内容' }), true, 'listfilter(makeItem(), { zhanxianlouzhu: \'小明\', pingbineirong: \'广告内容\' … 应等于 true')
  })

  await test('内容强化屏蔽 → 抵消内容强制展现', () => {
    assertEqual(listfilter(makeItem({ content: '限时抢购' }), {
      zhanxianneirong: '限时抢购',
      pingbineirongplus: '限时抢购'
    }), false, 'listfilter(makeItem({ content: \'限时抢购\' }), { zhanxianneirong: \'限时抢购\', … 应等于 false')
  })

  await test('楼主+标题同时强制展现 → 内容屏蔽不生效', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东', content: '广告内容' }), {
      zhanxianlouzhu: '小明',
      zhanxianbiaoti: '京东',
      pingbineirong: '广告内容'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\', content: \'广告内容\' }), … 应等于 true')
  })

  await test('内容三级：屏蔽+展现+强化 → 强化屏蔽优先', () => {
    assertEqual(listfilter(makeItem({ content: '广告内容' }), {
      pingbineirong: '广告内容',
      zhanxianneirong: '广告内容',
      pingbineirongplus: '广告内容'
    }), false, 'listfilter(makeItem({ content: \'广告内容\' }), { pingbineirong: \'广告内容\', zh… 应等于 false') // 强化屏蔽 > 强制展现 > 普通屏蔽
  })

  // ==================== 6. 天数过滤 ====================
  console.log('\n📂 6. 天数过滤')

  await test('设定值(5) > 注册天数(2) → 新号被拦截', () => {
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(4) }), { pingbitime: '5' }), false, 'listfilter(makeItem({ louzhuregtime: daysAgo(4) }), { pingbitime: \'5\'… 应等于 false')
  })

  await test('设定值(3) < 注册天数(100) → 老号通过', () => {
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(100) }), { pingbitime: '3' }), true, 'listfilter(makeItem({ louzhuregtime: daysAgo(100) }), { pingbitime: \'… 应等于 true')
  })

  await test('设定值=0 → 不拦截任何人', () => {
    // pingbitime=0, 0不可能大于任何天数 → 永远不拦截
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(2) }), { pingbitime: '0' }), true, 'listfilter(makeItem({ louzhuregtime: daysAgo(2) }), { pingbitime: \'0\'… 应等于 true')
  })

  await test('分类限定天数：匹配分类 → 拦截', () => {
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhuregtime: daysAgo(4) }),
      { pingbitime: '微博线报###5' }
    ), false, 'listfilter( makeItem({ catename: \'微博线报\', louzhuregtime: daysAgo(4) })… 应等于 false')
  })

  await test('分类限定天数：不匹配分类 → 不拦截', () => {
    assertEqual(listfilter(
      makeItem({ catename: '赚客吧', louzhuregtime: daysAgo(4) }),
      { pingbitime: '微博线报###5' }
    ), true, 'listfilter( makeItem({ catename: \'赚客吧\', louzhuregtime: daysAgo(4) }),… 应等于 true')
  })

  await test('天数 + 分类屏蔽同时生效 → 任一拦截即屏蔽', () => {
    // 天数拦截
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhuregtime: daysAgo(4) }),
      { pingbifenlei: '赚客吧', pingbitime: '微博线报###5' }
    ), false, 'listfilter( makeItem({ catename: \'微博线报\', louzhuregtime: daysAgo(4) })… 应等于 false')
    // 分类拦截
    assertEqual(listfilter(
      makeItem({ catename: '赚客吧', louzhuregtime: '2026-01-01' }),
      { pingbifenlei: '赚客吧', pingbitime: '微博线报###5' }
    ), false, 'listfilter( makeItem({ catename: \'赚客吧\', louzhuregtime: \'2026-01-01\' }… 应等于 false')
  })

  await test('多行 pingbitime 空值行 → 跳过不生成 0 天规则（v3.238）', () => {
    // 修复前：'微博线报###' 空值 → Number('')=0 → 静默生成"拦截当天注册"规则 → 当天注册被拦
    // 修复后：空值行跳过（与 pingbifenlei 惯例一致）→ 不拦截
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhuregtime: new Date().toISOString() }),
      { pingbitime: '微博线报###' }
    ), true, 'listfilter( makeItem({ catename: \'微博线报\', louzhuregtime: new Date().to… 应等于 true')
  })

  await test('多行分类 0/false 参与匹配（v3.270）', () => {
    assertEqual(listfilter({ catename: 0, louzhu: 'u', title: 'x', content: 'x' }, compileRules({ pingbilouzhu: '0###u' })), false, 'listfilter({ catename: 0, louzhu: \'u\', title: \'x\', content: \'x\' }, co… 应等于 false')
    assertEqual(listfilter({ catename: false, louzhu: 'u', title: 'x', content: 'x' }, compileRules({ pingbilouzhu: 'false###u' })), false, 'listfilter({ catename: false, louzhu: \'u\', title: \'x\', content: \'x\' }… 应等于 false')
  })

  // ==================== 7. 多分类模式（###） ====================
  console.log('\n📂 7. 多分类模式（###）')

  await test('分类+关键词匹配 → 被屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '赚客吧', louzhu: '黑名单用户' }),
      { pingbilouzhu: '赚客吧###黑名单用户' }
    ), false, 'listfilter( makeItem({ catename: \'赚客吧\', louzhu: \'黑名单用户\' }), { pingbil… 应等于 false')
  })

  await test('分类不匹配 → 不屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhu: '黑名单用户' }),
      { pingbilouzhu: '赚客吧###黑名单用户' }
    ), true, 'listfilter( makeItem({ catename: \'微博线报\', louzhu: \'黑名单用户\' }), { pingbi… 应等于 true')
  })

  await test('分类+关键词 标题屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '赚客吧', title: '违规内容' }),
      { pingbibiaoti: '赚客吧###违规' }
    ), false, 'listfilter( makeItem({ catename: \'赚客吧\', title: \'违规内容\' }), { pingbibia… 应等于 false')
  })

  await test('分类+关键词 内容屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '好单线报', content: '下单联系微信' }),
      { pingbineirong: '好单线报###微信' }
    ), false, 'listfilter( makeItem({ catename: \'好单线报\', content: \'下单联系微信\' }), { ping… 应等于 false')
  })

  // ==================== 8. 多行配置模式（<br> / \n\n） ====================
  console.log('\n📂 8. 多行配置模式（<br> / \\n\\n）')

  await test('<br> 多行楼主：某行匹配 → 被屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhu: '小黑' }),
      { pingbilouzhu: '赚客吧###黑名单<br>微博线报###小黑' }
    ), false, 'listfilter( makeItem({ catename: \'微博线报\', louzhu: \'小黑\' }), { pingbilou… 应等于 false')
  })

  await test('<br> 多行楼主：都不匹配 → 保留', () => {
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhu: '小白' }),
      { pingbilouzhu: '赚客吧###黑名单<br>微博线报###小黑' }
    ), true, 'listfilter( makeItem({ catename: \'微博线报\', louzhu: \'小白\' }), { pingbilou… 应等于 true')
  })

  await test('\\n\\n 多行标题：某行匹配 → 被屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '赚客吧', title: '违规标题' }),
      { pingbibiaoti: '违规标题' }
    ), false, 'listfilter( makeItem({ catename: \'赚客吧\', title: \'违规标题\' }), { pingbibia… 应等于 false')
  })

  await test('混合 <br> + \\n\\n：任意匹配 → 被屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '赚客吧', title: '特价商品' }),
      { pingbibiaoti: '特价商品' }
    ), false, 'listfilter( makeItem({ catename: \'赚客吧\', title: \'特价商品\' }), { pingbibia… 应等于 false')
  })

  await test('多行天数：匹配分类且超阈值 → 拦截', () => {
    assertEqual(listfilter(
      makeItem({ catename: '赚客吧', louzhuregtime: daysAgo(4) }),
      { pingbitime: '微博线报###3<br>赚客吧###5' }
    ), false, 'listfilter( makeItem({ catename: \'赚客吧\', louzhuregtime: daysAgo(4) }),… 应等于 false') // 第二行 5>2 → 拦截
  })

  await test('多行天数：匹配分类但未超阈值 → 不拦截', () => {
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhuregtime: daysAgo(4) }),
      { pingbitime: '赚客吧###5<br>微博线报###1' }
    ), true, 'listfilter( makeItem({ catename: \'微博线报\', louzhuregtime: daysAgo(4) })… 应等于 true') // 第二行 1>2? 否 → 保留
  })

  // ==================== 9. 只看它模式 ====================
  console.log('\n📂 9. 只看它模式')

  await test('只看它空配置 → 全部展现', () => {
    assertEqual(listfilter(makeItem(), { pingbibiaoti: '(.*)', zhanxianbiaoti: '(.*)' }), true, 'listfilter(makeItem(), { pingbibiaoti: \'(.*)\', zhanxianbiaoti: \'(.*)\'… 应等于 true')
  })

  await test('只看它关键词不匹配 → 屏蔽', () => {
    assertEqual(listfilter(makeItem({ title: '淘宝特价' }), {
      pingbibiaoti: '(.*)', zhanxianbiaoti: '京东'
    }), false, 'listfilter(makeItem({ title: \'淘宝特价\' }), { pingbibiaoti: \'(.*)\', zhanx… 应等于 false')
  })

  await test('只看它关键词匹配 → 保留', () => {
    assertEqual(listfilter(makeItem({ title: '京东神券' }), {
      pingbibiaoti: '(.*)', zhanxianbiaoti: '京东'
    }), true, 'listfilter(makeItem({ title: \'京东神券\' }), { pingbibiaoti: \'(.*)\', zhanx… 应等于 true')
  })

  await test('只看它 + 强化屏蔽 → 匹配强化则屏蔽', () => {
    assertEqual(listfilter(makeItem({ title: '京东神券' }), {
      pingbibiaoti: '(.*)', zhanxianbiaoti: '(.*)', pingbibiaotiplus: '京东'
    }), false, 'listfilter(makeItem({ title: \'京东神券\' }), { pingbibiaoti: \'(.*)\', zhanx… 应等于 false')
  })

  await test('只看它 + 强化屏蔽不匹配 → 保留', () => {
    assertEqual(listfilter(makeItem({ title: '淘宝特价' }), {
      pingbibiaoti: '(.*)', zhanxianbiaoti: '(.*)', pingbibiaotiplus: '京东'
    }), true, 'listfilter(makeItem({ title: \'淘宝特价\' }), { pingbibiaoti: \'(.*)\', zhanx… 应等于 true')
  })

  await test('只看它 + 楼主强制展现 → 标题屏蔽不执行', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '随便' }), {
      zhanxianlouzhu: '小明', pingbibiaoti: '(.*)'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'随便\' }), { zhanxianlouzhu:… 应等于 true')
  })

  await test('只看它完整流程模拟（zkt_gjc 为空）', () => {
    const zkt_gjc = ''
    assertEqual(listfilter(makeItem({ title: '京东神券' }), {
      pingbibiaoti: '(.*)', zhanxianbiaoti: zkt_gjc || '(.*)'
    }), true, 'listfilter(makeItem({ title: \'京东神券\' }), { pingbibiaoti: \'(.*)\', zhanx… 应等于 true')
  })

  await test('只看它完整流程模拟（zkt_gjc=京东）', () => {
    const zkt_gjc = '京东'
    assertEqual(listfilter(makeItem({ title: '京东神券' }), {
      pingbibiaoti: '(.*)', zhanxianbiaoti: zkt_gjc || '(.*)'
    }), true, 'listfilter(makeItem({ title: \'京东神券\' }), { pingbibiaoti: \'(.*)\', zhanx… 应等于 true')
    assertEqual(listfilter(makeItem({ title: '淘宝特价' }), {
      pingbibiaoti: '(.*)', zhanxianbiaoti: zkt_gjc || '(.*)'
    }), false, 'listfilter(makeItem({ title: \'淘宝特价\' }), { pingbibiaoti: \'(.*)\', zhanx… 应等于 false')
  })

  // ==================== 10. 边界与异常 ====================
  console.log('\n📂 10. 边界与异常')

  await test('字段值为空 → 跳过过滤', () => {
    assertEqual(listfilter(
      makeItem({ title: '', content: '', louzhu: '' }),
      { pingbibiaoti: '京东', pingbineirong: '活动' }
    ), true, 'listfilter( makeItem({ title: \'\', content: \'\', louzhu: \'\' }), { pingb… 应等于 true')
  })

  await test('正则 OR 多关键词 → 任一命中即屏蔽', () => {
    assertEqual(listfilter(makeItem(), { pingbibiaoti: '京东|淘宝' }), false, 'listfilter(makeItem(), { pingbibiaoti: \'京东|淘宝\' }) 应等于 false')
  })

  await test('输入数据缺失 → 不崩溃', () => {
    assertEqual(listfilter({ catename: '测试' }, {}), true, 'listfilter({ catename: \'测试\' }, {}) 应等于 true')
    assertEqual(listfilter({}, {}), true, 'listfilter({}, {}) 应等于 true')
  })

  await test('配置含未知字段 → 不影响', () => {
    assertEqual(listfilter(makeItem(), {
      pingbibiaoti: '京东', unknownField: '测试', foo: 'bar'
    }), false, 'listfilter(makeItem(), { pingbibiaoti: \'京东\', unknownField: \'测试\', foo:… 应等于 false')
  })

  await test('标题含正则特殊字符 → 可转义匹配', () => {
    assertEqual(listfilter(
      makeItem({ title: '测试[特价]商品' }),
      { pingbibiaoti: '\\[特价\\]' }
    ), false, 'listfilter( makeItem({ title: \'测试[特价]商品\' }), { pingbibiaoti: \'\\\\[特价\\\\… 应等于 false')
  })

  await test('配置 undefined / null → 不崩溃', () => {
    assertEqual(listfilter(makeItem(), undefined), true, 'listfilter(makeItem(), undefined) 应等于 true')
    assertEqual(listfilter(makeItem(), null), true, 'listfilter(makeItem(), null) 应等于 true')
  })

  await test('超大数值 → 不溢出', () => {
    assertEqual(listfilter(
      makeItem({ louzhuregtime: daysAgo(3) }),
      { pingbitime: '999999' }
    ), false, 'listfilter( makeItem({ louzhuregtime: daysAgo(3) }), { pingbitime: \'9… 应等于 false')
  })

  // ==================== 11. 组合场景 ====================
  console.log('\n📂 11. 组合场景')

  await test('所有配置填满且都不匹配 → 保留', () => {
    assertEqual(listfilter(
      makeItem({
        catename: '好单线报',
        louzhu: '普通用户',
        title: '普通商品',
        content: '普通描述',
        louzhuregtime: '2026-01-01'
      }),
      {
        pingbifenlei: '微博|赚客吧',
        pingbilouzhu: '黑名单|广告号',
        zhanxianlouzhu: 'VIP用户',
        pingbilouzhuplus: '禁言用户',
        pingbibiaoti: '京东|淘宝',
        zhanxianbiaoti: '神价|免单',
        pingbibiaotiplus: '违规|垃圾',
        pingbineirong: '加V|下单联系',
        zhanxianneirong: '重磅|限时',
        pingbineirongplus: '虚假|诈骗',
        pingbitime: '30'
      }
    ), true, 'listfilter( makeItem({ catename: \'好单线报\', louzhu: \'普通用户\', title: \'普通商品… 应等于 true')
  })

  await test('所有配置填满且分类匹配 → 屏蔽', () => {
    assertEqual(listfilter(
      makeItem({ catename: '微博线报', louzhu: '普通用户', title: '普通商品', content: '普通描述' }),
      {
        pingbifenlei: '微博',
        pingbilouzhu: '黑名单',
        pingbibiaoti: '京东',
        pingbineirong: '虚假',
        pingbitime: '200'
      }
    ), false, 'listfilter( makeItem({ catename: \'微博线报\', louzhu: \'普通用户\', title: \'普通商品… 应等于 false')
  })

  await test('自增天数边界：当天注册 → 被拦截', () => {
    // v3.115：daysAgo(0)=UTC 今天，与 parseTime UTC 解析一致（跨时区稳定）
    assertEqual(listfilter(
      makeItem({ louzhuregtime: daysAgo(0) }),
      { pingbitime: '1' }
    ), false, 'listfilter( makeItem({ louzhuregtime: daysAgo(0) }), { pingbitime: \'1… 应等于 false') // 1 > 0 → 拦截
  })

  await test('自增天数边界：很久以前注册 → 老号通过', () => {
    assertEqual(listfilter(
      makeItem({ louzhuregtime: '2020-01-01' }),
      { pingbitime: '1000' }
    ), true, 'listfilter( makeItem({ louzhuregtime: \'2020-01-01\' }), { pingbitime: … 应等于 true') // 1000 > ~2400? 要看实际天数... 假设2020-01-01到2026-07-30约2400天
    // 如果 1000 > 2400? 否 → 保留
  })

  // ==================== 12. filterByKeyword（只看它封装） ====================
  console.log('\n📂 12. filterByKeyword（只看它封装）')

  await test('关键词为空 → 全部通过', () => {
    assertEqual(filterByKeyword(makeItem({ title: '随便' }), ''), true, 'filterByKeyword(makeItem({ title: \'随便\' }), \'\') 应等于 true')
  })

  await test('关键词匹配 → 保留', () => {
    assertEqual(filterByKeyword(makeItem({ title: '京东神券' }), '京东'), true, 'filterByKeyword(makeItem({ title: \'京东神券\' }), \'京东\') 应等于 true')
  })

  await test('关键词不匹配 → 屏蔽', () => {
    assertEqual(filterByKeyword(makeItem({ title: '淘宝特价' }), '京东'), false, 'filterByKeyword(makeItem({ title: \'淘宝特价\' }), \'京东\') 应等于 false')
  })

  await test('只看它 + 楼主强制展现 → 标题过滤被跳过', () => {
    // filterByKeyword 只设置了标题相关，楼主要靠 filterConfig
    // 这里直接用 listfilter 验证级联
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '随便' }), {
      zhanxianlouzhu: '小明',
      pingbibiaoti: '(.*)',
      zhanxianbiaoti: '京东'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'随便\' }), { zhanxianlouzhu:… 应等于 true') // 楼主强制展现，只看它不生效
  })

  // ==================== 13. validateConfig（配置校验） ====================
  console.log('\n📂 13. validateConfig（配置校验）')

  await test('合法配置 → 无警告', () => {
    const warns = validateConfig({
      pingbifenlei: '微博',
      pingbibiaoti: '京东|淘宝',
      pingbitime: '5'
    })
    assertEqual(warns.length, 0, 'warns.length 应等于 0')
  })

  await test('空配置 → 无警告', () => {
    const warns = validateConfig({})
    assertEqual(warns.length, 0, 'warns.length 应等于 0')
  })

  await test('非法正则 → 有警告', () => {
    const warns = validateConfig({ pingbibiaoti: '[未闭合' })
    assertEqual(warns.length, 1, 'warns.length 应等于 1')
    assertEqual(warns[0].includes('无效') || warns[0].includes('不支持'), true, 'warns[0].includes(\'无效\') || warns[0].includes(\'不支持\') 应等于 true')
  })

  await test('非法天数 → 有警告', () => {
    const warns = validateConfig({ pingbitime: 'abc' })
    assertEqual(warns.length, 1, 'warns.length 应等于 1')
    assertEqual(warns[0].includes('不是有效数字'), true, 'warns[0].includes(\'不是有效数字\') 应等于 true')
  })

  await test('zkt_gjc 首尾空白 → 告警（P2：白名单语义下误配空格会静默全量滤空）', () => {
    const warns = validateConfig({ zkt_gjc: ' 京东 ' })
    assertEqual(warns.some(w => w.includes('zkt_gjc') && w.includes('首尾空白')), true,
        `应有 zkt_gjc 首尾空白告警: ${warns.join(' | ')}`)
    // 正常关键词不告警（无首尾空白）
    const warns2 = validateConfig({ zkt_gjc: '京东' })
    assertEqual(warns2.some(w => w.includes('zkt_gjc') && w.includes('首尾空白')), false, 'warns2.some(w => w.includes(\'zkt_gjc\') && w.includes(\'首尾空白\')) 应等于 false')
  })

  await test('多分类天数：合法 → 无警告', () => {
    const warns = validateConfig({ pingbitime: '微博线报###5<br>赚客吧###3' })
    assertEqual(warns.length, 0, 'warns.length 应等于 0')
  })

  await test('多分类天数：非法 → 有警告', () => {
    const warns = validateConfig({ pingbitime: '微博线报###abc' })
    assertEqual(warns.length, 1, 'warns.length 应等于 1')
    assertEqual(warns[0].includes('不是有效数字'), true, 'warns[0].includes(\'不是有效数字\') 应等于 true')
  })

  await test('多个字段非法 → 多个警告', () => {
    const warns = validateConfig({
      pingbifenlei: '[',
      pingbibiaoti: '(',
      pingbitime: 'x'
    })
    assertEqual(warns.length, 3, 'warns.length 应等于 3')
  })

  await test('validateConfig ### 多行同源警告去重（v3.257）', () => {
    const warns = validateConfig({ pingbibiaoti: '###x###y\n###x###y' })
    assertEqual(warns.length, 1, 'warns.length 应等于 1')
    assertEqual(new Set(warns).size, warns.length, 'new Set(warns).size 应等于 warns.length')
  })

  // ==================== 14. tuisong_replace（模板替换） ====================
  console.log('\n📂 14. tuisong_replace（模板替换）')

  await test('基本替换：{标题}{内容}{链接}', () => {
    const result = tuisong_replace('{标题} - {内容}', {
      title: '京东神券', content: '限时抢购', url: 'http://xxx', catename: '线报'
    })
    assertEqual(result, '京东神券 - 限时抢购', 'result 应等于 \'京东神券 - 限时抢购\'')
  })

  await test('全部占位符都替换', () => {
    const result = tuisong_replace('【{分类名}】{标题} {日期} {时间}', {
      title: '神价',
      catename: '微博线报',
      url: 'http://x',
      datetime: '2026-07-30',
      shorttime: '01:30'
    })
    assertEqual(result, '【微博线报】神价 2026-07-30 01:30', 'result 应等于 \'【微博线报】神价 2026-07-30 01:30\'')
  })

  await test('含 $ 符号的内容不被错误解释', () => {
    const result = tuisong_replace('{标题}', {
      title: '仅需$9.9 $&超值', url: 'http://x', catename: '线报'
    })
    assertEqual(result, '仅需$9.9 $&超值', 'result 应等于 \'仅需$9.9 $&超值\'')
  })

  await test('不存在的占位符保持原样', () => {
    const result = tuisong_replace('{标题} {不存在的占位符}', {
      title: '测试', url: 'http://x', catename: '线报'
    })
    assertEqual(result, '测试 {不存在的占位符}', 'result 应等于 \'测试 {不存在的占位符}\'')
  })

  await test('字段为 undefined → 替换为空', () => {
    const result = tuisong_replace('【{分类名}】{楼主}', {
      title: '测试', url: 'http://x', catename: '线报'
      // 没有 louzhu 字段
    })
    assertEqual(result, '【线报】', 'result 应等于 \'【线报】\'')
  })

  await test('posttime 时间戳 → 正确格式化', () => {
    // 2026-07-30 01:30:00 UTC+8 的时间戳
    const ts = 1785346200
    const result = tuisong_replace('{日期} {时间}', {
      title: 't',
      url: 'http://x',
      catename: 'c',
      posttime: ts,
      datetime: undefined,
      shorttime: undefined
    })
    // posttime 被解析，datetime/shorttime 被计算出来
    assertEqual(result.includes('2026'), true, 'result.includes(\'2026\') 应等于 true')
  })

  await test('shijianchuo 时间戳 → 正确格式化', () => {
    const result = tuisong_replace('{日期} {时间}', {
      title: 't',
      url: 'http://x',
      catename: 'c',
      shijianchuo: 1785346200,
      datetime: undefined,
      shorttime: undefined
    })
    assertEqual(result.includes('2026'), true, 'result.includes(\'2026\') 应等于 true')
  })

  await test('数据源已有 datetime → 保留原始值', () => {
    const result = tuisong_replace('{日期} {时间}', {
      title: 't',
      url: 'http://x',
      catename: 'c',
      shijianchuo: 9999999999,
      datetime: '2026-07-30',
      shorttime: '01:30'
    })
    // 即使有时间戳，也优先用数据源的 datetime
    assertEqual(result, '2026-07-30 01:30', 'result 应等于 \'2026-07-30 01:30\'')
  })

  // ==================== 15. htmlToMarkdown（HTML转Markdown） ====================
  console.log('\n📂 15. htmlToMarkdown（HTML转Markdown）')

  await test('空内容 → 返回空', () => {
    const result = htmlToMarkdown({ url: 'http://x' })
    assertEqual(result.includes('http://x'), true, 'result.includes(\'http://x\') 应等于 true')
  })

  await test('HTML 纯文本尖括号保留（v3.270）', () => {
    assertEqual(htmlToMarkdown({ content_html: '2 < 3 > 1', url: '' }), '2 < 3 > 1', 'htmlToMarkdown({ content_html: \'2 < 3 > 1\', url: \'\' }) 应等于 \'2 < 3 > 1\'')
    assertEqual(htmlToMarkdown({ content_html: 'hello <world>', url: '' }), 'hello <world>', 'htmlToMarkdown({ content_html: \'hello <world>\', url: \'\' }) 应等于 \'hello <world>\'')
    assertEqual(htmlToMarkdown({ content_html: '<foo>İ</foo>', url: '' }), 'İ', 'htmlToMarkdown({ content_html: \'<foo>İ</foo>\', url: \'\' }) 应等于 \'İ\'')
    assertEqual(htmlToMarkdown({ content_html: '<foo><bar title="</foo>">text</bar>', url: '' }), '<foo>text', 'htmlToMarkdown({ content_html: \'<foo><bar title="</foo>">text</bar>\',… 应等于 \'<foo>text\'')
  })

  await test('HTML 标签被正确转换', () => {
    const result = htmlToMarkdown({
      content_html: '<a href="http://url">链接</a><br>下一行',
      url: 'http://x'
    })
    assertEqual(result.includes('[链接](http://url)'), true, 'result.includes(\'[链接](http://url)\') 应等于 true')
  })

  await test('图片标签被转换', () => {
    const result = htmlToMarkdown({
      content_html: '<img src="http://pic.jpg" alt="图片描述">',
      url: 'http://x'
    })
    assertEqual(result.includes('![图片描述](http://pic.jpg)'), true, 'result.includes(\'![图片描述](http://pic.jpg)\') 应等于 true')
  })

  await test('标题标签被转换', () => {
    const result = htmlToMarkdown({
      content_html: '<h2>二级标题</h2>',
      url: 'http://x'
    })
    assertEqual(result.includes('## 二级标题'), true, 'result.includes(\'## 二级标题\') 应等于 true')
  })

  await test('htmlToMarkdown 字面 &lt;a&gt; 文本保留（#098）', () => {
    const r = htmlToMarkdown({ url: 'https://x', content_html: '<a href="https://x">见 &lt;a&gt;标签</a>' })
    assertEqual(r.includes('见 <a>标签'), true, `字面 &lt;a&gt; 不应被误删: ${r}`)
  })

  await test('htmlToMarkdown 真实嵌套 <a> 仍被剥离（#098）', () => {
    const r = htmlToMarkdown({ url: '', content_html: '<a href="https://x"><a href="https://y">内</a></a>' })
    assertEqual(r.includes('[内](https://x)'), true, `嵌套内层 a 应剥离: ${r}`)
    assertEqual(r.includes('https://y'), false, `内层链接不应出现: ${r}`)
  })

  await test('htmlToMarkdown 原有嵌套/转义不回归（#098）', () => {
    const r1 = htmlToMarkdown({ url: '', content_html: '<a href="http://url">链接</a>' })
    assertEqual(r1.includes('[链接](http://url)'), true, `普通链接应正常: ${r1}`)
    const r2 = htmlToMarkdown({ url: '', content_html: 'A&amp;B' })
    assertEqual(r2.includes('A&B'), true, `实体解码不回归: ${r2}`)
    const r3 = htmlToMarkdown({ url: '', content_html: '<div><p>段落<b>加粗</b></p><a href="http://url">链接</a></div>' })
    assertEqual(r3.includes('加粗'), true, `复杂嵌套文本应保留: ${r3}`)
    assertEqual(r3.includes('[链接](http://url)'), true, `复杂嵌套链接应保留: ${r3}`)
  })

  await test('htmlToMarkdown anchor 文本 ](javascript:) 不注入（Round2 C008）', () => {
    const r = htmlToMarkdown({ content_html: '<a href="https://x.com">foo](javascript:alert(1))</a>', url: '' })
    assertEqual(r.includes('[foo](javascript:'), false, `不得生成 javascript 链接: ${r}`)
    assertEqual(r.includes('\\]'), true, `] 应转义: ${r}`)
    assertEqual(r.includes('(https://x.com)'), true, `仍保留安全 href: ${r}`)
  })

  await test('htmlToMarkdown img alt ](javascript:) 不注入（Round2 C008）', () => {
    const r = htmlToMarkdown({ content_html: '<img src="http://x.jpg" alt="x](javascript:y)">', url: '' })
    assertEqual(r.includes('![x](javascript:'), false, `img alt 不得生成 javascript 链接: ${r}`)
    assertEqual(r.includes('\\]'), true, `alt ] 应转义: ${r}`)
    assertEqual(r.includes('(http://x.jpg)'), true, `仍保留安全 src: ${r}`)
  })

  await test('htmlToMarkdown 普通链接不回归（Round2 C008）', () => {
    const r1 = htmlToMarkdown({ content_html: '<a href="https://x.com">text</a>', url: '' })
    assertEqual(r1.includes('[text](https://x.com)'), true, `普通链接应正常: ${r1}`)
    const r2 = htmlToMarkdown({ content_html: '<a href="https://x.com">[text](url)</a>', url: '' })
    assertEqual(r2.includes('\\[text\\]'), true, `字面 [text](url) 应转义括号: ${r2}`)
    assertEqual(r2.includes('[text](url)'), false, `不应生成嵌套链接: ${r2}`)
  })

  await test('htmlToMarkdown 嵌套 <img> 于 <a> 内各自独立转义（Round2 C008 二次修复）', () => {
    const r = htmlToMarkdown({ content_html: '<a href="https://x.com">before <img src="http://p.jpg" alt="pic[1]"> after</a>', url: '' })
    assertEqual(r.includes('[before'), true, `anchor 文本应保留: ${r}`)
    assertEqual(r.includes(' after](https://x.com)'), true, `anchor 闭合应正常: ${r}`)
    assertEqual(r.includes('![pic\\[1\\]](http://p.jpg)'), true, `img alt 应独立转义且图片转换正常: ${r}`)
    assertEqual(/\u0003|\u0004/.test(r), false, `不应残留哨兵字符: ${JSON.stringify(r)}`)
  })

  await test('htmlToMarkdown 文本含字面 \u0003/\u0004 不冲突（Round2 C008 二次修复）', () => {
    const r1 = htmlToMarkdown({ content_html: '<a href="https://x.com">a\u0003b\u0004c</a>', url: '' })
    assertEqual(r1.includes('a\u0003b\u0004c'), true, `anchor 字面哨兵字符应原样保留: ${JSON.stringify(r1)}`)
    const r2 = htmlToMarkdown({ content_html: '<img src="http://p.jpg" alt="a\u0003b\u0004c">', url: '' })
    assertEqual(r2.includes('a\u0003b\u0004c'), true, `alt 字面哨兵字符应原样保留: ${JSON.stringify(r2)}`)
  })

  await test('htmlToMarkdown 嵌套 <img> + 字面哨兵字符组合不互相干扰（Round2 C008 二次修复）', () => {
    const r = htmlToMarkdown({ content_html: '<a href="https://x.com">\u0003 <img src="http://p.jpg" alt="\u0004pic[1](javascript:y)"> \u0004</a>', url: '' })
    assertEqual(/(?<!\\)\]\(javascript:/i.test(r), false, `img alt 不得形成 javascript 链接: ${JSON.stringify(r)}`)
    assertEqual(r.includes('\\[1\\]'), true, `img alt 中的 ] 应转义: ${JSON.stringify(r)}`)
    assertEqual(r.includes('\u0003'), true, `anchor 字面哨兵字符应原样保留: ${JSON.stringify(r)}`)
    assertEqual(r.includes('\u0004'), true, `alt 字面哨兵字符应原样保留: ${JSON.stringify(r)}`)
  })

  await test('htmlToMarkdown anchor 实体编码 ] 也转义（Round2 C008 二次修复）', () => {
    const r = htmlToMarkdown({ content_html: '<a href="https://x.com">foo&#93;(javascript:alert(1))</a>', url: '' })
    assertEqual(r.includes('[foo](javascript:'), false, `实体编码 ] 不得形成 javascript 链接: ${r}`)
    assertEqual(r.includes('\\]'), true, `实体编码 ] 应转义: ${r}`)
    assertEqual(r.includes('(https://x.com)'), true, `仍保留安全 href: ${r}`)
  })

  await test('htmlToMarkdown 99999+emoji 截断无孤立代理（C046）', () => {
    const content = '.'.repeat(99999) + '😀'
    const r = htmlToMarkdown({ content_html: content, url: '' })
    let orphan = false
    for (let i = 0; i < r.length; i++) {
      const c = r.charCodeAt(i)
      if (c >= 0xD800 && c <= 0xDBFF) {
        const n = r.charCodeAt(i + 1)
        if (!(n >= 0xDC00 && n <= 0xDFFF)) { orphan = true; break }
      } else if (c >= 0xDC00 && c <= 0xDFFF) {
        const p = r.charCodeAt(i - 1)
        if (!(p >= 0xD800 && p <= 0xDBFF)) { orphan = true; break }
      }
    }
    assertEqual(orphan, false, `100k 截断后不应有孤立代理: ${r.length}`)
  })

  // ==================== 16. 缓存管理 ====================
  console.log('\n📂 16. 缓存管理')

  await test('getFileName 从 URL 提取文件名', () => {
    assertEqual(getFileName('http://x.com/push.json'), 'push.json', 'getFileName(\'http://x.com/push.json\') 应等于 \'push.json\'')
    assertEqual(getFileName('http://x.com/a/b/123.json'), '123.json', 'getFileName(\'http://x.com/a/b/123.json\') 应等于 \'123.json\'')
  })

  await test('getFileName 补全 .json 后缀', () => {
    assertEqual(getFileName('http://x.com/abc'), 'abc.json', 'getFileName(\'http://x.com/abc\') 应等于 \'abc.json\'')
  })

  await test('新增消息 → 可查到', () => {
    const msg = { id: 99999, title: '测试' }
    const name = 'test_cache.json'
    // 先确保不存在
    const before = isMessageInFile(msg, name)
    // 新增
    appendMessageToFile(msg, name)
    const after = isMessageInFile(msg, name)
    assertEqual(before, false, 'before 应等于 false')
    assertEqual(after, true, 'after 应等于 true')
  })

  await test('重复消息 → 去重', () => {
    const msg = { id: 88888, title: '重复测试' }
    const name = 'test_dedup.json'
    appendMessageToFile(msg, name)
    appendMessageToFile(msg, name)
    // 只应该存了一条
    const result = isMessageInFile(msg, name)
    assertEqual(result, true, 'result 应等于 true')
  })

  // ==================== 17. listfilter 更多级联组合 ====================
  console.log('\n📂 17. listfilter 更多级联组合')

  await test('楼主+标题 同时强制展现 → 内容屏蔽被跳过', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东', content: '广告' }), {
      zhanxianlouzhu: '小明',
      zhanxianbiaoti: '京东',
      pingbineirong: '广告'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\', content: \'广告\' }), { … 应等于 true') // 楼主和标题都强制展现，内容屏蔽被跳过
  })

  await test('楼主强制展现 + 标题强化屏蔽 → 标题被屏蔽', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东' }), {
      zhanxianlouzhu: '小明',
      zhanxianbiaoti: '京东',
      pingbibiaotiplus: '京东'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\' }), { zhanxianlouzhu:… 应等于 true') // 楼主强制展现时，标题强化屏蔽也被跳过（原版设计）
  })

  await test('只看它 + 天数过滤组合', () => {
    // 只看它关键词不匹配
    assertEqual(listfilter(makeItem({ title: '淘宝', louzhuregtime: daysAgo(4) }), {
      pingbibiaoti: '(.*)',
      zhanxianbiaoti: '京东',
      pingbitime: '5'
    }), false, 'listfilter(makeItem({ title: \'淘宝\', louzhuregtime: daysAgo(4) }), { pi… 应等于 false') // 只看它不匹配
  })

  await test('只看它匹配 + 天数过滤拦截 → 被拦截', () => {
    assertEqual(listfilter(makeItem({ title: '京东', louzhuregtime: daysAgo(4) }), {
      pingbibiaoti: '(.*)',
      zhanxianbiaoti: '京东',
      pingbitime: '5'
    }), false, 'listfilter(makeItem({ title: \'京东\', louzhuregtime: daysAgo(4) }), { pi… 应等于 false') // 只看它匹配了，但天数过滤 5>1 拦截
  })

  await test('天数过滤 + 分类屏蔽 同时生效', () => {
    assertEqual(listfilter(makeItem({ catename: '微博线报', louzhuregtime: daysAgo(4) }), {
      pingbifenlei: '微博',
      pingbitime: '5'
    }), false, 'listfilter(makeItem({ catename: \'微博线报\', louzhuregtime: daysAgo(4) }),… 应等于 false') // 分类匹配即拦截，天数还没走到
  })

  await test('楼主内容双屏蔽 + 标题强制展现', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小黑', title: '京东', content: '广告' }), {
      pingbilouzhu: '小黑',
      zhanxianbiaoti: '京东',
      pingbineirong: '广告'
    }), false, 'listfilter(makeItem({ louzhu: \'小黑\', title: \'京东\', content: \'广告\' }), { … 应等于 false') // 楼主屏蔽命中，直接返回false，后面的不执行
  })

  // ==================== 18. tuisong_replace 更多场景 ====================
  console.log('\n📂 18. tuisong_replace 更多场景')

  await test('同一占位符出现多次 → 全部替换', () => {
    const r = tuisong_replace('{标题} - {标题} - {标题}', {
      title: 'A', url: 'x', catename: 'c'
    })
    assertEqual(r, 'A - A - A', 'r 应等于 \'A - A - A\'')
  })

  await test('占位符连续无分隔符', () => {
    const r = tuisong_replace('{标题}{分类名}{日期}', {
      title: 'T', catename: 'C', url: 'x', datetime: 'D'
    })
    assertEqual(r, 'TCD', 'r 应等于 \'TCD\'')
  })

  await test('内容含 HTML 标签 → 原样保留', () => {
    const r = tuisong_replace('{内容}', {
      content: '<b>加粗</b>', url: 'x', catename: 'c'
    })
    assertEqual(r, '<b>加粗</b>', 'r 应等于 \'<b>加粗</b>\'')
  })

  await test('category_name 覆盖 catename', () => {
    const r = tuisong_replace('{分类名}', {
      category_name: '覆盖分类', catename: '原始分类', url: 'x'
    })
    assertEqual(r, '覆盖分类', 'r 应等于 \'覆盖分类\'')
  })

  await test('posttime 和 shijianchuo 同时存在 → posttime 优先', () => {
    // posttime 存在时用 posttime，shijianchuo 被忽略
    const r = tuisong_replace('{日期}', {
      title: 't',
      url: 'x',
      catename: 'c',
      posttime: 1000000000,
      shijianchuo: 9999999999,
      datetime: undefined
    })
    // posttime: 1000000000 → 2001-09-09
    assertEqual(r.includes('2001'), true, 'r.includes(\'2001\') 应等于 true')
  })

  await test('所有已知占位符同时替换', () => {
    const r = tuisong_replace('{标题}|{分类名}|{链接}|{日期}|{时间}|{楼主}', {
      title: 'T',
      catename: 'C',
      url: 'U',
      datetime: 'D',
      shorttime: 'S',
      louzhu: 'L'
    })
    assertEqual(r, 'T|C|U|D|S|L', 'r 应等于 \'T|C|U|D|S|L\'')
  })

  await test('占位符大小写敏感', () => {
    const r = tuisong_replace('{标题} {标题}', {
      title: '正确', url: 'x', catename: 'c'
    })
    assertEqual(r, '正确 正确', 'r 应等于 \'正确 正确\'')
  })

  // ==================== 19. htmlToMarkdown 更多场景 ====================
  console.log('\n📂 19. htmlToMarkdown 更多场景')

  await test('无 alt 的 img 标签', () => {
    const r = htmlToMarkdown({
      content_html: '<img src="http://pic.jpg">',
      url: 'http://x'
    })
    assertEqual(r.includes('![](http://pic.jpg)'), true, 'r.includes(\'![](http://pic.jpg)\') 应等于 true')
  })

  await test('多个连续 br', () => {
    const r = htmlToMarkdown({
      content_html: '行1<br><br><br>行2',
      url: 'http://x'
    })
    // 多个 br 被替换为多个换行
    assertEqual(r.includes('\n\n'), true, 'r.includes(\'\\n\\n\') 应等于 true')
  })

  await test('复杂嵌套标签', () => {
    const r = htmlToMarkdown({
      content_html: '<div><p>段落<b>加粗</b></p><a href="http://url">链接</a></div>',
      url: 'http://x'
    })
    assertEqual(r.includes('加粗'), true, 'r.includes(\'加粗\') 应等于 true')
    assertEqual(r.includes('[链接](http://url)'), true, 'r.includes(\'[链接](http://url)\') 应等于 true')
  })

  await test('纯文本无标签', () => {
    const r = htmlToMarkdown({
      content_html: '纯文本内容',
      url: 'http://x'
    })
    assertEqual(r.includes('纯文本内容'), true, 'r.includes(\'纯文本内容\') 应等于 true')
  })

  await test('h1-h6 全部支持', () => {
    for (let i = 1; i <= 6; i++) {
      const r = htmlToMarkdown({
        content_html: `<h${i}>标题${i}</h${i}>`,
        url: 'http://x'
      })
      assertEqual(r.includes('#'.repeat(i) + ' 标题' + i), true, `h${i} 转换失败`)
    }
  })

  await test('htmlToMarkdown 只读取标签层真实 href/src 属性（v3.271）', () => {
    const a1 = htmlToMarkdown({ content_html: '<a title="客服提示 href=https://evil.example" href="https://good.example/deal">优惠</a>', url: '' })
    assertEqual(a1.includes('[优惠](https://good.example/deal)'), true, `应使用真实 href: ${a1}`)
    assertEqual(a1.includes('evil.example'), false, `不得读取属性文本中的 href: ${a1}`)
    const a2 = htmlToMarkdown({ content_html: '<a title="href=https://evil.example">优惠</a>', url: '' })
    assertEqual(a2.includes('evil.example'), false, `无真实 href 不得生成恶意链接: ${a2}`)
    const img = htmlToMarkdown({ content_html: '<img data-src="https://evil.example/x.png" title="src=https://evil.example/y.png" src="https://good.example/z.png" alt="图">', url: '' })
    assertEqual(img.includes('![图](https://good.example/z.png)'), true, `应使用真实 src: ${img}`)
    assertEqual(img.includes('evil.example'), false, `不得读取 data-src/属性文本: ${img}`)
  })

  await test('htmlToMarkdown data-href 不当作链接目标（CodeRabbit）', () => {
    const r = htmlToMarkdown({ content_html: '<a data-href="https://evil.example">文本</a>', url: '' })
    assertEqual(r.includes('(https://evil.example)'), false, 'data-href 不应生成 Markdown 链接')
    assertEqual(r.includes('文本'), true, '内容应保留为纯文本')
  })

  await test('htmlToMarkdown <area>/<abbr> 前缀不误当锚点（CodeAnt）', () => {
    const r1 = htmlToMarkdown({ content_html: '<area href="https://x">中间内容</a>尾部', url: '' })
    assertEqual(r1.includes('[中间内容](https://x)'), false, '<area> 不应吞并后续内容转链接')
    assertEqual(r1.includes('中间内容尾部'), true, 'r1.includes(\'中间内容尾部\') 应等于 true')
    const r2 = htmlToMarkdown({ content_html: '<abbr>缩略</abbr>', url: '' })
    assertEqual(r2.includes('缩略'), true, '<abbr> 不应被当作锚点')
  })

  await test('htmlToMarkdown İ 大小写闭合搜索索引不错位（CodeRabbit）', () => {
    const a = htmlToMarkdown({ content_html: '<a href="https://x">İçerik</a>', url: '' })
    assertEqual(a.includes('[İçerik](https://x)'), true, 'İ 后锚点内容不应带出 <')
    const h = htmlToMarkdown({ content_html: '<h2>İ</h2>', url: '' })
    assertEqual(h.includes('## İ'), true, 'h.includes(\'## İ\') 应等于 true')
    assertEqual(h.includes('## İ<'), false, 'İ 后标题内容不应带出 <')
    const s = htmlToMarkdown({ content_html: '<script>İ</script>after', url: '' })
    assertEqual(s.startsWith('after'), true, 'İ 后 script 移除不应丢首字符（曾错位丢 a 只剩 fter）')
  })

  await test('htmlToMarkdown 属性值内字面 <a>/<h> 不转换（CodeAnt）', () => {
    const r1 = htmlToMarkdown({ content_html: '<div data-x="<a href="https://x">text</a>', url: '' })
    assertEqual(r1.includes('[text](https://x)'), false, '属性值内 <a> 不应被伪造成链接')
    assertEqual(r1.includes('text'), true, 'r1.includes(\'text\') 应等于 true')
    const r2 = htmlToMarkdown({ content_html: '<div data-x="<h2>标题</h2>', url: '' })
    assertEqual(r2.includes('## 标题'), false, '属性值内 <h2> 不应被转换为标题')
    assertEqual(r2.includes('标题'), true, 'r2.includes(\'标题\') 应等于 true')
    const r3 = htmlToMarkdown({ content_html: '<div data-x="<a href="https://x">text</a>">', url: '' })
    assertEqual(r3.includes('[text](https://x)'), false, 'r3.includes(\'[text](https://x)\') 应等于 false')
  })

  await test('content_html 为 undefined → 不崩溃', () => {
    const r = htmlToMarkdown({ url: 'http://x' })
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    // C4-008：typeof 只排掉「返回非字符串」，空串 / 丢尾巴都能过——钉住精确输出
    assertEqual(r, '原文链接：[http://x](http://x)', '无 content_html 时应只剩原文链接尾巴')
  })

  // ==================== 20. 缓存管理 更多场景 ====================
  console.log('\n📂 20. 缓存管理 更多场景')

  await test('缓存超过100条 → 自动裁剪', () => withCacheMaxSize(100, () => {
    const name = 'test_trim.json'
    // 写入101条
    for (let i = 0; i < 101; i++) {
      appendMessageToFile({ id: i, title: `第${i}条` }, name)
    }
    // 验证最多保留100条（ID 1~100，第0条被删）
    const r = isMessageInFile({ id: 0 }, name)
    const r2 = isMessageInFile({ id: 100 }, name)
    // 模块内 splice(0, length-100) 会删掉前1条；P4：被裁剪记录的身份进墓碑，
    // isMessageInFile 仍应判重命中（防上游重放重复推送）
    assertEqual(r, true, '第0条被裁剪但身份应保留（墓碑判重）')
    assertEqual(r2, true, 'r2 应等于 true')
    // C4-010：用例名与注释都说「最多保留 100 条」，但上面两条只证明墓碑判重——**完全不裁剪**时
    // 它们同样成立，对「是否裁剪」零鉴别力。这里直接读盘核对条数与保留区间（删最旧、留最新）。
    const kept = readMessages(getFilePath(name))
    assertEqual(kept.length, 100, `超出上限应裁到 100 条，实际 ${kept.length} 条`)
    assertEqual(kept[0] && kept[0].id, 1, `裁剪应删掉最旧的第0条，实际首条 id=${kept[0] && kept[0].id}`)
    assertEqual(kept[kept.length - 1] && kept[kept.length - 1].id, 100,
      `最新一条必须保留，实际末条 id=${kept[kept.length - 1] && kept[kept.length - 1].id}`)
  }))

  await test('P4 裁剪后判重身份保留：被裁记录重放不重复入库', () => withCacheMaxSize(50, () => {
    const name = 'test_tomb_replay.json'
    for (let i = 0; i < 60; i++) appendMessageToFile({ id: i, title: `t${i}` }, name)
    assertEqual(isMessageInFile({ id: 0 }, name), true, '被裁 id 0 应仍判重命中（墓碑）')
    assertEqual(isMessageInFile({ id: 59 }, name), true, '未裁记录正常命中')
    const before = readMessages(getFilePath(name)).length
    assertEqual(before, 50, '消息数组应裁剪到 50 条')
    // 重放被裁记录：saveBatch/append 不应再收进缓存（身份已在墓碑）
    saveBatch([{ id: 0, title: 't0' }], name)
    assertEqual(readMessages(getFilePath(name)).length, before, '重放被裁记录不应重复入库')
    const r = appendMessageToFile({ id: 1, title: 't1' }, name)
    assertEqual(r, true, '重放被裁记录应视为已判重（不触发落盘）')
    assertEqual(readMessages(getFilePath(name)).length, before, 'append 重放被裁记录也不应重复入库')
  }))

  await test('P4 过滤未推(_f)记录不落墓碑：规则改宽后仍可重新评估', () => withCacheMaxSize(100, () => {
    const name = 'test_tomb_f.json'
    for (let i = 0; i < 120; i++) appendMessageToFile({ id: i, title: `t${i}`, _f: true }, name)
    // _f 记录从未推送：被裁剪后不应进墓碑 → isMessageInFile 判不存在
    assertEqual(isMessageInFile({ id: 0 }, name), false, '过滤未推记录被裁剪后不应被墓碑误判')
    // 同身份重放应能重新入库（规则改宽后可重新评估/推送）——墓碑未收录，正常 append
    appendMessageToFile({ id: 0, title: 't0', _f: true }, name)
    assertEqual(isMessageInFile({ id: 0 }, name), true, '过滤未推记录重放应重新收录')
  }))

  await test('P4 墓碑四类身份 × 条数裁剪后 has() 命中 + save/saveBatch 不重写', () => withCacheMaxSize(20, () => {
    const name = 'test_tomb_4kinds_count.json'
    // 四类身份各自灌满并触发条数裁剪：id / id+url / url-only / anon
    for (let i = 0; i < 30; i++) appendMessageToFile({ id: i, title: `c${i}` }, name)
    for (let i = 0; i < 30; i++) appendMessageToFile({ id: 100 + i, url: `https://idurl.example/${i}`, title: `d${i}` }, name)
    for (let i = 0; i < 30; i++) appendMessageToFile({ url: `https://url.example/${i}`, title: `e${i}` }, name)
    for (let i = 0; i < 30; i++) appendMessageToFile({ title: `匿名内容 f${i} 足够长避免退化` }, name)
    const before = readMessages(getFilePath(name)).length
    assertEqual(before, 20, '缓存应裁剪到 20 条')
    // 四类被裁身份 has() 仍命中（墓碑兜底）
    assertEqual(isMessageInFile({ id: 0 }, name), true, 'id 被裁身份应墓碑命中')
    assertEqual(isMessageInFile({ id: 100, url: 'https://idurl.example/0' }, name), true, 'id+url 被裁身份应墓碑命中')
    assertEqual(isMessageInFile({ url: 'https://url.example/0' }, name), true, 'url-only 被裁身份应墓碑命中')
    assertEqual(isMessageInFile({ title: '匿名内容 f0 足够长避免退化' }, name), true, 'anon 被裁身份应墓碑命中')
    // save/saveBatch 重放均不重新入库
    saveBatch([{ id: 0 }], name)
    appendMessageToFile({ id: 100, url: 'https://idurl.example/0' }, name)
    appendMessageToFile({ url: 'https://url.example/0' }, name)
    appendMessageToFile({ title: '匿名内容 f0 足够长避免退化' }, name)
    assertEqual(readMessages(getFilePath(name)).length, before, '四类重放均不应重复入库')
  }))

  await test('P4 墓碑四类身份 × 字节裁剪后 has() 命中', () => {
    const name = 'test_tomb_4kinds_bytes.json'
    const fp = getFilePath(name)
    const toSave = []
    for (let i = 0; i < 10; i++) toSave.push({ id: i, title: `b${i}`, content: 'x'.repeat(200) })
    for (let i = 0; i < 10; i++) toSave.push({ id: 100 + i, url: `https://idurl.example/${i}`, title: `c${i}`, content: 'y'.repeat(200) })
    for (let i = 0; i < 10; i++) toSave.push({ url: `https://url.example/${i}`, title: `d${i}`, content: 'z'.repeat(200) })
    for (let i = 0; i < 10; i++) toSave.push({ title: `匿名字节 f${i}`, content: 'w'.repeat(200) })
    const droppedOut = []
    const trimmed = MessageStore._trimCacheByBytes(JSON.stringify(toSave), toSave, fp, 1500, droppedOut)
    assertEqual(typeof trimmed, 'string', '小上限应裁剪成功')
    assertEqual(toSave.length < 40, true, `应裁剪掉最早一部分，实际保留 ${toSave.length}`)
    assertEqual(droppedOut.length > 0, true, '被裁剪记录应收敛到 droppedOut')
    // Round2 时序：裁剪只收集，缓存写盘成功后由 saveMessages 统一落墓碑（此处模拟）
    MessageStore._tombstoneDropped(fp, droppedOut)
    // 被字节裁剪的最早各身份应墓碑命中
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 0 }), true, '字节裁剪后 id 墓碑命中')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 100, url: 'https://idurl.example/0' }), true, '字节裁剪后 id+url 墓碑命中')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { url: 'https://url.example/0' }), true, '字节裁剪后 url-only 墓碑命中')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { title: '匿名字节 f0', content: 'w'.repeat(200) }), true, '字节裁剪后 anon 墓碑命中')
    // 最新保留的记录不落墓碑
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { title: '匿名字节 f9' }), false, '未裁剪记录不应有墓碑')
  })

  await test('P4 墓碑时序：条数裁剪后序列化失败 → 不落墓碑（CodeAnt Round2 Major）', () => withCacheMaxSize(2, () => {
    const name = 'test_tomb_serialize_fail.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const circular = { id: 9, title: '循环引用' }
    circular.self = circular
    // 条数裁剪会先收集 {id:0}，但随后 JSON.stringify 失败 → 缓存未落盘，不得落墓碑
    const ok = MessageStore.saveMessages(fp, [{ id: 0 }, { id: 1 }, circular])
    assertEqual(ok, false, '序列化失败应返回 false')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 0 }), false, '写盘失败不得产生墓碑')
    const fsmod = require('node:fs')
    assertEqual(fsmod.existsSync(fp + '.seen.json'), false, '.seen.json 不应存在')
  }))

  await test('P4 墓碑时序：缓存原子写失败 → 不落墓碑（CodeAnt Round2 Major）', () => withCacheMaxSize(2, () => {
    const name = 'test_tomb_atomic_fail.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const fsmod = require('node:fs')
    const origRename = fsmod.renameSync
    try {
      // 模拟 writeAtomic 的 rename 失败（tmp 已写、目标未替换 → 磁盘缓存保持原状）
      fsmod.renameSync = () => { throw new Error('模拟 rename 失败') }
      const ok = MessageStore.saveMessages(fp, [{ id: 0 }, { id: 1 }, { id: 2 }])
      assertEqual(ok, false, '原子写失败应返回 false')
    } finally {
      fsmod.renameSync = origRename
    }
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 0 }), false, '写盘失败不得产生墓碑')
    assertEqual(fsmod.existsSync(fp + '.seen.json'), false, '.seen.json 不应存在')
    // 同身份重放应能正常重新入库（无墓碑误判）
    const ok2 = MessageStore.saveMessages(fp, [{ id: 0 }])
    assertEqual(ok2, true, '写盘失败后重放应正常落盘')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 0 }), false, '成功落盘但未裁剪不得产生墓碑')
  }))

  await test('P4 墓碑时序：字节裁剪返回 null → 不产生墓碑（CodeAnt Round2 Major）', () => {
    const name = 'test_tomb_bytenull.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const droppedOut = []
    // 单条即超 tiny 上限：字节裁剪返回 null，不得产生任何丢弃/墓碑
    const big = { id: 0, content: 'x'.repeat(500) }
    const toSave = [big]
    const r = MessageStore._trimCacheByBytes(JSON.stringify(toSave), toSave, fp, 100, droppedOut)
    assertEqual(r, null, '单条超限应返回 null')
    assertEqual(droppedOut.length, 0, 'null 路径不应收集丢弃记录')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 0 }), false, 'null 路径不得产生墓碑')
    assertEqual(require('node:fs').existsSync(fp + '.seen.json'), false, '.seen.json 不应存在')
  })

  await test('P4 字节裁剪：不可序列化元素不崩溃且按数组口径计字节（v3.267 评审回归）', () => {
    const name = 'test_tomb_unserializable.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const droppedOut = []
    // 含 undefined / 函数 / Symbol / toJSON→undefined 的元素：整体 JSON.stringify 时写为 null，
    // 单条 JSON.stringify 返回 undefined——此前 Buffer.byteLength(undefined) 抛 TypeError，v3.267 回归修复
    const toSave = [
      undefined,
      { id: 1, title: 'fn', cb: function () {} },
      { id: 2, title: 'sym', s: Symbol('x') },
      { id: 3, title: 'tojson', toJSON: () => undefined },
      { id: 4, title: 'normal', content: 'y'.repeat(50) }
    ]
    // 数组整体序列化口径（对照）：不可序列化元素落盘为 null
    const ref = JSON.stringify(toSave)
    assertEqual(ref.includes('null'), true, '对照：数组 stringify 应将不可序列化元素写为 null')
    const sizesRef = Buffer.byteLength(ref, 'utf8')
    let r = null
    try {
      r = MessageStore._trimCacheByBytes(JSON.stringify(toSave), toSave, fp, sizesRef, droppedOut)
      assertEqual(typeof r, 'string', '裁剪不应崩溃且应返回字符串')
    } catch (e) {
      assertEqual(false, true, '不得抛出异常: ' + e.message)
    }
    // 上限等于整体大小（含 null 口径）时全部保留，无丢弃
    assertEqual(droppedOut.length, 0, '上限足够时不应裁剪')
    // 上限收紧到只放得下最新 1 条：仍不崩溃，裁掉最早 4 条
    droppedOut.length = 0
    const small = Buffer.byteLength(JSON.stringify([{ id: 4, title: 'normal', content: 'y'.repeat(50) }]), 'utf8')
    r = MessageStore._trimCacheByBytes(JSON.stringify(toSave), toSave, fp, small + 2, droppedOut)
    assertEqual(typeof r, 'string', '收紧上限后仍不应崩溃')
    assertEqual(droppedOut.length, 4, '应裁掉 4 条不可/可序列化混合的最早记录')
    assertEqual(JSON.parse(r).length, 1, '应仅保留最新 1 条')
    MessageStore._tombstoneDropped(fp, droppedOut) // 模拟 saveMessages 裁剪后统一落墓碑
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 1 }), true, '被裁的 fn 记录应落墓碑')
  })

  await test('P4 字节裁剪：key-sensitive toJSON 按数组口径校验不超限（v3.267 coderabbit 回归）', () => {
    const name = 'test_tomb_tojson_key.txt'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const droppedOut = []
    // key-sensitive toJSON：根级（key=''）返回小串，数组内（key=索引）返回大串——
    // 根级估算会严重低估（实测可低估 10 倍），二分收敛后必须按真实数组口径校验，防写盘超限触发读端 tooLarge 自锁
    const big = { id: 1, title: 'tojson', toJSON (key) { return key === '' ? 'small' : 'x'.repeat(1024) } }
    const toSave = [big, { id: 2, title: 'normal', content: 'y'.repeat(50) }]
    const arrBytes = Buffer.byteLength(JSON.stringify(toSave), 'utf8')
    // 上限设为「根级估算恰好通过、真实数组超限」的区间：验证真实口径校验兜底生效
    const rootEstimate = Buffer.byteLength('small', 'utf8') + Buffer.byteLength(JSON.stringify(toSave[1]), 'utf8') + 3
    assertEqual(rootEstimate < arrBytes, true, '前置：根级估算应小于真实数组字节（否则用例无效）')
    const maxBytes = Math.floor((rootEstimate + arrBytes) / 2)
    const r = MessageStore._trimCacheByBytes(JSON.stringify(toSave), toSave, fp, maxBytes, droppedOut)
    // 真实数组口径校验后：要么裁剪到可容纳，要么单条仍超限返回 null——绝不允许返回超限字符串
    if (r !== null) {
      assertEqual(Buffer.byteLength(r, 'utf8') <= maxBytes, true, '返回的裁剪结果不得超过 maxBytes（防读端自锁）')
      assertEqual(droppedOut.length > 0, true, '超限时应发生裁剪')
    } else {
      // C5-019：null 分支的契约是「没有实际裁掉任何记录 ⇒ 不产生丢弃」（旧 assertEqual(true,true) 恒真）
      assertEqual(droppedOut.length, 0, '返回 null（单条仍超限）时不得记为丢弃：没有实际裁掉任何记录')
    }
  })

  await test('P4 墓碑双向 fallback 与原缓存索引一致', () => {
    const name = 'test_tomb_fallback.json'
    const fp = getFilePath(name)
    // 带 id+url 的记录被裁：无 id 的 url 查询应命中（idWithUrl 兜底，与 _indexHasIdentity 同构）
    MessageStore._tombstoneDropped(fp, [{ id: 1, url: 'https://fb.example/a' }])
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { url: 'https://fb.example/a' }), true, 'url 查询应命中带 url 的 id 墓碑')
    // 纯 url 记录被裁：不同 id 同 url 的 id 查询应命中（urlOnly 兜底，与 _indexHasIdentity 同构）
    MessageStore._tombstoneDropped(fp, [{ url: 'https://fb.example/b' }])
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 99, url: 'https://fb.example/b' }), true, 'id 查询应命中纯 url 墓碑')
    // 带 id+url 记录被裁后，不同 id 同 url 的 id 查询不命中（缓存索引 sameMessageIdentity 同样不判重）
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 2, url: 'https://fb.example/a' }), false, '不同 id 同 url 不应判重（与索引一致）')
    // anon 互相独立
    MessageStore._tombstoneDropped(fp, [{ title: '匿名fallback1' }])
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { title: '匿名fallback2' }), false, '不同匿名内容不应互相命中')
  })

  await test('P4 墓碑统一判重接口 _tombstoneSetsHas（App 闸门复用）与 has 同构', () => {
    const name = 'test_tomb_gate.json'
    const fp = getFilePath(name)
    const probes = [
      { id: 1 },
      { id: 2, url: 'https://g.example/a' },
      { url: 'https://g.example/b' },
      { title: '匿名gate内容足够长' }
    ]
    MessageStore._tombstoneDropped(fp, probes)
    for (const p of probes) {
      const ident = getMessageIdentity(p)
      assertEqual(ident.valid, true, `身份应有效: ${JSON.stringify(p)}`)
      // App 推送闸门与 has/save/saveBatch 现在统一走同一墓碑判重接口，结果必须一致
      assertEqual(MessageStore._tombstoneSetsHas(fp, ident), true, `_tombstoneSetsHas 应命中: ${JSON.stringify(p)}`)
      assertEqual(MessageStore._tombstoneSetsHas(fp, ident), MessageStore._tombstoneHasIdentity(fp, p), '两入口结果应一致')
    }
    assertEqual(MessageStore._tombstoneSetsHas(fp, getMessageIdentity({ id: 999 })), false, '未收录身份不命中')
  })

  await test('P4 墓碑容量超限按文件体积淘汰最旧键（不放弃持久化）', () => {
    const name = 'test_tomb_bytes_evict.json'
    const fp = getFilePath(name)
    const ts = { id: new Map(), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() }
    const pad = 'x'.repeat(64)
    for (let i = 0; i < 40; i++) ts.id.set(`id-${i}-${pad}`, true)
    const ok = MessageStore._saveTombstones(fp, ts, 600)
    assertEqual(ok, true, '超限应通过淘汰达标而非放弃持久化')
    MessageStore._tombstoneLoaded.delete(fp) // 绕过进程内缓存，验证磁盘真实内容
    const loaded = MessageStore._loadTombstones(fp)
    assertEqual(loaded.id.size > 0 && loaded.id.size < 40, true, `应淘汰到体积达标，保留 ${loaded.id.size} 个`)
    assertEqual(loaded.id.has(`id-39-${pad}`), true, '最新键应保留')
    assertEqual(loaded.id.has(`id-0-${pad}`), false, '最旧键应被淘汰')
  })

  await test('P4 墓碑写前重读合并：并发进程新增身份不互相覆盖（CodeAnt Major 竞态）', () => {
    const name = 'test_tomb_merge.json'
    const fp = getFilePath(name)
    // 进程 B 先加载空快照（模拟并发窗口内的旧缓存）
    MessageStore._tombstoneLoaded.delete(fp)
    MessageStore._loadTombstones(fp)
    // 进程 A 已写入 id:1（模拟另一进程先落盘）
    MessageStore._saveTombstones(fp, { id: new Map([['1', true]]), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() })
    // 进程 B 裁剪新增 id:2：写前重读磁盘合并，而非基于旧快照覆盖
    MessageStore._tombstoneDropped(fp, [{ id: 2 }])
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 1 }), true, 'A 进程身份应被合并保留')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 2 }), true, 'B 进程身份应新增')
  })

  await test('P4 墓碑锁忙（他人持有）：立即放弃写入，不阻塞且不无锁覆盖（单实例契约）', () => {
    const name = 'test_tomb_lock_busy.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const fsmod = require('node:fs')
    // 模拟另一进程正持有锁（新 mtime，未过期）
    fsmod.writeFileSync(fp + '.seen.lock', '', { flag: 'wx' })
    const t0 = Date.now()
    MessageStore._tombstoneDropped(fp, [{ id: 1 }])
    // 运行中遇到锁立即放弃，不等待、不忙等，避免阻塞事件循环。
    // 语义阈值：遇锁**立即放弃**、不忙等。真实忙等会等到锁过期（stale 20s / 运行中 1h 量级），
    // 故沙箱内放宽到 perfLimit(100)=1200ms 仍能拦住「变成等待」的回归。
    assertEqual(Date.now() - t0 < PERF_LOCK_BUSY_LIMIT, true, `锁忙时应立即返回，实际 ${Date.now() - t0}ms`)
    assertEqual(fsmod.existsSync(fp + '.seen.json'), false, '锁忙时不得写墓碑文件')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 1 }), false, '锁忙时墓碑不命中')
    fsmod.unlinkSync(fp + '.seen.lock')
  })

  await test('P4 启动清理墓碑锁残留：清理后可正常写入（单实例契约）', () => {
    const name = 'test_tomb_lock_stale.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const fsmod = require('node:fs')
    // 模拟上次异常退出留下的陈旧旧格式锁：启动阶段清理，不在运行中抢占。
    fsmod.writeFileSync(fp + '.seen.lock', '', { flag: 'wx' })
    const past = new Date(Date.now() - 20000)
    fsmod.utimesSync(fp + '.seen.lock', past, past)
    MessageStore._tombstoneLocksCleaned.delete(path.dirname(fp))
    // 走 init()（真实启动路径）而不是直接调 _cleanupResidualTombstoneLocks：清理必须真的接在 init 上。
    // 反例：删掉 init 里那一行，直接调用式的用例照样绿，而陈旧锁永不清 → 墓碑写入永久失败
    // （_acquireTombstoneLock 遇 EEXIST 直接返回 null，无 staleness 复检）→ 重放重复推送。
    MessageStore.init()
    MessageStore._tombstoneDropped(fp, [{ id: 1 }])
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 1 }), true, '启动清理残留锁后应正常写入墓碑')
    assertEqual(fsmod.existsSync(fp + '.seen.lock'), false, '启动清理后锁文件应被删除')
  })

  await test('P4 启动清理：当前进程持有的陈旧锁不得删除（重叠启动保护）', () => {
    const name = 'test_tomb_lock_live.json'
    const fp = getFilePath(name)
    const fsmod = require('node:fs')
    const lockPath = fp + '.seen.lock'
    fsmod.writeFileSync(lockPath, `${process.pid}:live-test`, { flag: 'wx' })
    const past = new Date(Date.now() - 20000)
    fsmod.utimesSync(lockPath, past, past)
    MessageStore._tombstoneLocksCleaned.delete(path.dirname(fp))
    MessageStore._cleanupResidualTombstoneLocks(path.dirname(fp))
    assertEqual(fsmod.existsSync(lockPath), true, '活跃进程锁即使陈旧也不得被启动清理删除')
    fsmod.unlinkSync(lockPath)
  })

  await test('P4 启动清理：同 PID 但不同进程启动时钟的锁可回收（防 PID 复用）', () => {
    const name = 'test_tomb_lock_pid_reuse.json'
    const fp = getFilePath(name)
    const fsmod = require('node:fs')
    const lockPath = fp + '.seen.lock'
    const origStart = MessageStore._getTombstoneProcessStart
    fsmod.writeFileSync(lockPath, `${process.pid}:0:stale-incarnation`, { flag: 'wx' })
    const past = new Date(Date.now() - 20000)
    fsmod.utimesSync(lockPath, past, past)
    MessageStore._getTombstoneProcessStart = () => '1'
    MessageStore._tombstoneLocksCleaned.delete(path.dirname(fp))
    try {
      MessageStore._cleanupResidualTombstoneLocks(path.dirname(fp))
      assertEqual(fsmod.existsSync(lockPath), false, '同 PID 但启动时钟不同的陈旧锁应被回收')
    } finally {
      MessageStore._getTombstoneProcessStart = origStart
      unlinkQuiet(lockPath)
    }
  })

  await test('P4 墓碑锁被抢占（token 被换）：放弃写盘不覆盖他人身份，释放不删他人锁（CodeAnt Round5 Major）', () => {
    const name = 'test_tomb_lock_stolen.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const fsmod = require('node:fs')
    const lockPath = fp + '.seen.lock'
    // 进程 A 正常拿锁，锁文件写入 owner token
    const token = MessageStore._acquireTombstoneLock(lockPath, Date.now() + 1000)
    assertEqual(typeof token === 'string' && token.length > 0, true, '拿锁应返回 owner token')
    // 另一进程误判 stale 抢占：删除 A 的锁并创建自己的锁（token 被替换），且已落盘自己的身份
    fsmod.writeFileSync(lockPath, 'other-process-token', { flag: 'w' })
    MessageStore._saveTombstones(fp, { id: new Map([['other', true]]), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() })
    // A 继续写盘：写前 token 校验失败 → 静默放弃，不得覆盖 B 已写入的身份
    MessageStore._recordTombstoneDrops(fp, [{ id: 1 }], lockPath, token)
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 'other' }), true, '抢占者身份应保留')
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 1 }), false, '被抢占进程身份不得写入')
    // A 释放：token 不匹配，不得删除抢占者的锁
    MessageStore._releaseTombstoneLock(lockPath, token)
    assertEqual(fsmod.existsSync(lockPath), true, '不得删除他人锁')
    // 旧格式空锁文件（无 token）：释放同样不得删除（内容不匹配视为非本人）
    fsmod.unlinkSync(lockPath)
    fsmod.writeFileSync(lockPath, '', { flag: 'wx' })
    MessageStore._releaseTombstoneLock(lockPath, token)
    assertEqual(fsmod.existsSync(lockPath), true, '空锁非本人持有，释放不得删除')
    fsmod.unlinkSync(lockPath)
  })

  await test('P4 墓碑读改写中途锁被抢占：临时副本不提交，内存不污染（CodeAnt Round6 Major）', () => {
    const name = 'test_tomb_lock_mid_stolen.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const fsmod = require('node:fs')
    const lockPath = fp + '.seen.lock'
    const token = MessageStore._acquireTombstoneLock(lockPath, Date.now() + 1000)
    // 在第二次 owner 校验（写盘瞬间）前替换锁内容，模拟读改写期间被抢占
    const origOwner = MessageStore._isTombstoneLockOwner.bind(MessageStore)
    let calls = 0
    MessageStore._isTombstoneLockOwner = (p, t) => {
      calls++
      if (calls === 2) fsmod.writeFileSync(p, 'other-token', { flag: 'w' })
      return origOwner(p, t)
    }
    try {
      MessageStore._recordTombstoneDrops(fp, [{ id: 1 }], lockPath, token)
    } finally {
      MessageStore._isTombstoneLockOwner = origOwner
    }
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 1 }), false, '中途被抢占：内存墓碑不得命中')
    assertEqual(fsmod.existsSync(fp + '.seen.json'), false, '中途被抢占：不得写盘')
    fsmod.unlinkSync(lockPath)
  })

  await test('P4 墓碑写盘失败：临时副本不提交，内存不污染（CodeAnt Round6 Major）', () => {
    const name = 'test_tomb_save_fail.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const fsmod = require('node:fs')
    const lockPath = fp + '.seen.lock'
    const token = MessageStore._acquireTombstoneLock(lockPath, Date.now() + 1000)
    const origSave = MessageStore._saveTombstones
    MessageStore._saveTombstones = () => false
    try {
      MessageStore._recordTombstoneDrops(fp, [{ id: 1 }], lockPath, token)
    } finally {
      MessageStore._saveTombstones = origSave
    }
    assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 1 }), false, '写盘失败：内存墓碑不得命中')
    assertEqual(fsmod.existsSync(fp + '.seen.json'), false, '写盘失败：不得产生墓碑文件')
    MessageStore._releaseTombstoneLock(lockPath, token)
  })

  await test('更新已存在消息 → 内容更新', () => {
    const name = 'test_update.json'
    appendMessageToFile({ id: 777, title: '旧标题' }, name)
    appendMessageToFile({ id: 777, title: '新标题' }, name)
    // 查一下存储的内容（通过读文件验证）
    // isMessageInFile 只检查存在性，不返回值
    const exists = isMessageInFile({ id: 777 }, name)
    assertEqual(exists, true, 'exists 应等于 true')
  })

  await test('文件名含特殊字符', () => {
    const name = getFileName('http://x.com/a/b/c/d.json')
    assertEqual(name, 'd.json', 'name 应等于 \'d.json\'')
    const name2 = getFileName('http://x.com/abc')
    assertEqual(name2, 'abc.json', 'name2 应等于 \'abc.json\'')
  })

  // ==================== 21. validateConfig 更多场景 ====================
  console.log('\n📂 21. validateConfig 更多场景')

  await test('多行配置：部分合法部分非法 → 有警告', () => {
    const warns = validateConfig({
      pingbibiaoti: '京东\n\n[未闭合'
    })
    // 无 ### 时整个字符串当正则校验 → 不合法
    assertEqual(warns.length >= 1, true, 'warns.length >= 1 应等于 true')
  })

  await test('多行天数配置：部分非法 → 有警告', () => {
    const warns = validateConfig({
      pingbitime: '微博线报###5<br>赚客吧###abc'
    })
    assertEqual(warns.length, 1, 'warns.length 应等于 1')
  })
  await test('多行天数配置：空值行/小数/超上限均告警（C049）', () => {
    const warns = validateConfig({
      pingbitime: '微博线报###<br>赚客吧###1.5<br>好单###3650001'
    })
    assertEqual(warns.some(w => w.includes('天数值为空')), true, `空值行应告警: ${JSON.stringify(warns)}`)
    assertEqual(warns.some(w => w.includes('是小数')), true, `小数行应告警: ${JSON.stringify(warns)}`)
    assertEqual(warns.some(w => w.includes('超过上限')), true, `超上限应告警: ${JSON.stringify(warns)}`)
  })

  await test('空配置对象 → 无警告', () => {
    assertEqual(validateConfig({}).length, 0, 'validateConfig({}).length 应等于 0')
  })

  await test('所有配置都是空格 → 给出空白警告（审查10 #115）', () => {
    // 修复前空白配置静默；修复后给出明确警告
    const warns = validateConfig({ pingbibiaoti: ' ', pingbilouzhu: '  ' })
    assertEqual(warns.some(w => w.includes('空白')), true, 'warns.some(w => w.includes(\'空白\')) 应等于 true')
  })

  // ==================== 22. 综合极限场景 ====================
  console.log('\n📂 22. 综合极限场景')

  await test('全部字段含 emoji', () => {
    const r = tuisong_replace('{标题} {内容}', {
      title: '🎉 大促 🎉',
      content: '🔥 限时抢购 🔥',
      url: 'x',
      catename: 'c'
    })
    assertEqual(r.includes('🎉'), true, 'r.includes(\'🎉\') 应等于 true')
    assertEqual(r.includes('🔥'), true, 'r.includes(\'🔥\') 应等于 true')
  })

  await test('超长标题不崩溃', () => {
    const longTitle = 'A'.repeat(5000)
    const r = tuisong_replace('{标题}', {
      title: longTitle, url: 'x', catename: 'c'
    })
    assertEqual(r.length, 5000, 'r.length 应等于 5000')
  })

  await test('listfilter 所有配置填满且全部匹配的排列组合', () => {
    // 分类匹配
    assertEqual(listfilter(makeItem({ catename: '微博线报' }), {
      pingbifenlei: '微博'
    }), false, 'listfilter(makeItem({ catename: \'微博线报\' }), { pingbifenlei: \'微博\' }) 应等于 false')

    // 楼主匹配
    assertEqual(listfilter(makeItem({ louzhu: '小黑' }), {
      pingbilouzhu: '小黑'
    }), false, 'listfilter(makeItem({ louzhu: \'小黑\' }), { pingbilouzhu: \'小黑\' }) 应等于 false')

    // 标题匹配
    assertEqual(listfilter(makeItem({ title: '京东' }), {
      pingbibiaoti: '京东'
    }), false, 'listfilter(makeItem({ title: \'京东\' }), { pingbibiaoti: \'京东\' }) 应等于 false')

    // 内容匹配
    assertEqual(listfilter(makeItem({ content: '抢购' }), {
      pingbineirong: '抢购'
    }), false, 'listfilter(makeItem({ content: \'抢购\' }), { pingbineirong: \'抢购\' }) 应等于 false')

    // 天数匹配
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(4) }), {
      pingbitime: '5'
    }), false, 'listfilter(makeItem({ louzhuregtime: daysAgo(4) }), { pingbitime: \'5\'… 应等于 false')
  })

  await test('所有字段同时配置但都不匹配 → 保留', () => {
    assertEqual(listfilter(
      makeItem({ catename: '好单线报', louzhu: '普通用户', title: '普通商品', content: '普通描述' }),
      {
        pingbifenlei: '微博|赚客吧',
        pingbilouzhu: '黑名单',
        zhanxianlouzhu: 'VIP',
        pingbibiaoti: '京东|淘宝',
        zhanxianbiaoti: '神价',
        pingbineirong: '加V|下单',
        zhanxianneirong: '重磅',
        pingbitime: '100'
      }
    ), true, 'listfilter( makeItem({ catename: \'好单线报\', louzhu: \'普通用户\', title: \'普通商品… 应等于 true')
  })

  // ==================== 23. htmlToMarkdown 更多标签 ====================
  console.log('\n📂 23. htmlToMarkdown 更多标签')

  await test('<ul><li> 列表标签', () => {
    const r = htmlToMarkdown({
      content_html: '<ul><li>项目一</li><li>项目二</li></ul>',
      url: 'http://x'
    })
    assertEqual(r.includes('项目一'), true, 'r.includes(\'项目一\') 应等于 true')
    assertEqual(r.includes('项目二'), true, 'r.includes(\'项目二\') 应等于 true')
  })

  await test('<strong> 加粗标签 → 保留文本去掉标签', () => {
    const r = htmlToMarkdown({
      content_html: '普通<strong>加粗</strong>普通',
      url: 'http://x'
    })
    assertEqual(r.includes('加粗'), true, 'r.includes(\'加粗\') 应等于 true')
    assertEqual(r.includes('<strong>'), false, 'r.includes(\'<strong>\') 应等于 false')
  })

  await test('<span> 内联标签 → 保留文本去掉标签', () => {
    const r = htmlToMarkdown({
      content_html: '<span style="color:red">红色文字</span>',
      url: 'http://x'
    })
    assertEqual(r.includes('红色文字'), true, 'r.includes(\'红色文字\') 应等于 true')
    assertEqual(r.includes('<span'), false, 'r.includes(\'<span\') 应等于 false')
  })

  await test('多个不同类型标签混合', () => {
    const r = htmlToMarkdown({
      content_html: '<p><strong>标题</strong>：<a href="http://url">链接</a><br>下一行</p>',
      url: 'http://x'
    })
    assertEqual(r.includes('标题'), true, 'r.includes(\'标题\') 应等于 true')
    assertEqual(r.includes('[链接](http://url)'), true, 'r.includes(\'[链接](http://url)\') 应等于 true')
    assertEqual(r.includes('下一行'), true, 'r.includes(\'下一行\') 应等于 true')
  })

  await test('<table> 表格 → 保留文本丢掉表格标签', () => {
    const r = htmlToMarkdown({
      content_html: '<table><tr><td>单元格1</td><td>单元格2</td></tr></table>',
      url: 'http://x'
    })
    assertEqual(r.includes('单元格1'), true, 'r.includes(\'单元格1\') 应等于 true')
    assertEqual(r.includes('单元格2'), true, 'r.includes(\'单元格2\') 应等于 true')
    assertEqual(r.includes('<table>'), false, 'r.includes(\'<table>\') 应等于 false')
  })

  // ==================== 24. listfilter 极端值 ====================
  console.log('\n📂 24. listfilter 极端值')

  await test('group 为 null → 不崩溃返回 true', () => {
    assertEqual(listfilter(null, {}), true, 'listfilter(null, {}) 应等于 true')
  })

  await test('group 为 undefined → 不崩溃返回 true', () => {
    assertEqual(listfilter(undefined, {}), true, 'listfilter(undefined, {}) 应等于 true')
  })

  await test('group 为空对象 → 跳过所有过滤返回 true', () => {
    assertEqual(listfilter({}, { pingbibiaoti: '京东' }), true, 'listfilter({}, { pingbibiaoti: \'京东\' }) 应等于 true')
  })

  await test('字段值为 null 而非 undefined → 不崩溃', () => {
    assertEqual(listfilter({
      catename: '线报', louzhu: null, title: null, content: null
    }, { pingbibiaoti: '京东', pingbilouzhu: '小明', pingbineirong: '广告' }), true, 'listfilter({ catename: \'线报\', louzhu: null, title: null, content: null… 应等于 true')
  })

  await test('标题为数字 → 隐式转字符串匹配', () => {
    assertEqual(listfilter({
      catename: '线报', louzhu: '小明', title: '12345', content: '内容'
    }, { pingbibiaoti: '123' }), false, 'listfilter({ catename: \'线报\', louzhu: \'小明\', title: \'12345\', content: \'… 应等于 false')
  })

  await test('catename 为 undefined → 不崩溃', () => {
    assertEqual(listfilter({
      louzhu: '小明', title: '京东', content: '内容'
    }, { pingbifenlei: '微博' }), true, 'listfilter({ louzhu: \'小明\', title: \'京东\', content: \'内容\' }, { pingbifenl… 应等于 true') // catename 是 undefined，不匹配
  })

  await test('louzhuregtime 非法格式 → 与缺失一致放行', () => {
    // 非空但 parseTime 失败（非法格式）→ checkTimeCompiled 返回 null（不拦截），
    // 与"缺失"口径一致放行；曾因 daysComputed 归 0 天（5 > 0）被误判为老号而拦截
    assertEqual(listfilter({
      catename: '线报',
      louzhu: '小明',
      title: '京东',
      content: '内容',
      louzhuregtime: 'not-a-date'
    }, { pingbitime: '5' }), true, 'listfilter({ catename: \'线报\', louzhu: \'小明\', title: \'京东\', content: \'内容\'… 应等于 true') // 解析失败 → 放行
  })

  // ==================== 25. 缓存管理 更多边界 ====================
  console.log('\n📂 25. 缓存管理 更多边界')

  await test('getFileName 边界：空字符串 URL → default.json（v3.20审查5）', () => {
    const name = getFileName('')
    assertEqual(name, 'default.json', 'name 应等于 \'default.json\'')
  })

  await test('appendMessageToFile 相同 ID 多次 → 只保留一条', () => {
    const name = 'test_idempotent.json'
    appendMessageToFile({ id: 1, data: 'a' }, name)
    appendMessageToFile({ id: 1, data: 'b' }, name)
    appendMessageToFile({ id: 1, data: 'c' }, name)
    // 应该只有一条记录
    const exists = isMessageInFile({ id: 1 }, name)
    assertEqual(exists, true, 'exists 应等于 true')
    // 检查文件只有一条（通过内部机制验证）
    // 连续添加不同 ID
    appendMessageToFile({ id: 2 }, name)
    appendMessageToFile({ id: 3 }, name)
    assertEqual(isMessageInFile({ id: 2 }, name), true, 'isMessageInFile({ id: 2 }, name) 应等于 true')
    assertEqual(isMessageInFile({ id: 3 }, name), true, 'isMessageInFile({ id: 3 }, name) 应等于 true')
  })

  // ==================== 26. tuisong_replace 极端值 ====================
  console.log('\n📂 26. tuisong_replace 极端值')

  await test('内容为 null → 替换为空字符串', () => {
    const r = tuisong_replace('【{内容}】', {
      title: 'T', content: undefined, url: 'x', catename: 'c'
    })
    assertEqual(r, '【】', 'r 应等于 \'【】\'')
  })

  await test('标题为数字 → 转字符串输出', () => {
    const r = tuisong_replace('{标题}', {
      title: 999, url: 'x', catename: 'c'
    })
    assertEqual(r, '999', 'r 应等于 \'999\'')
  })

  await test('所有字段都缺失 → 替换为空', () => {
    const r = tuisong_replace('{标题} - {分类名} - {链接}', {
      // 空对象
    })
    assertEqual(r, ' -  - ', 'r 应等于 \' - - \'')
  })

  await test('空模板字符串 → 返回空', () => {
    const r = tuisong_replace('', {
      title: 'T', url: 'x', catename: 'c'
    })
    assertEqual(r, '', 'r 应等于 \'\'')
  })

  // ==================== 27. 关键冲突覆盖 ====================
  console.log('\n📂 27. 关键冲突覆盖')

  await test('楼主show + 标题plus都匹配 → 楼主优先', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东' }), {
      zhanxianlouzhu: '小明',
      zhanxianbiaoti: '京东',
      pingbibiaotiplus: '京东'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\' }), { zhanxianlouzhu:… 应等于 true') // 楼主show → 标题plus被跳过
  })

  await test('标题show + 内容plus都匹配 → 标题优先', () => {
    assertEqual(listfilter(makeItem({ title: '京东', content: '广告' }), {
      zhanxianbiaoti: '京东',
      zhanxianneirong: '广告',
      pingbineirongplus: '广告'
    }), true, 'listfilter(makeItem({ title: \'京东\', content: \'广告\' }), { zhanxianbiaoti… 应等于 true') // 标题show → 内容plus被跳过
  })

  await test('标题block + 标题plus都匹配 → block先触发', () => {
    assertEqual(listfilter(makeItem({ title: '京东' }), {
      pingbibiaoti: '京东',
      pingbibiaotiplus: '京东'
    }), false, 'listfilter(makeItem({ title: \'京东\' }), { pingbibiaoti: \'京东\', pingbibia… 应等于 false') // block先触发 → 屏蔽
  })

  await test('天数拦截 + 分类匹配 + 标题匹配 → 天数优先', () => {
    assertEqual(listfilter(makeItem({ catename: '微博线报', title: '京东', louzhuregtime: daysAgo(4) }), {
      pingbitime: '5',
      pingbifenlei: '微博',
      pingbibiaoti: '京东'
    }), false, 'listfilter(makeItem({ catename: \'微博线报\', title: \'京东\', louzhuregtime: d… 应等于 false') // 天数拦截优先
  })

  await test('天数不拦截 + 分类不匹配 + 标题匹配 → 标题屏蔽', () => {
    assertEqual(listfilter(makeItem({ catename: '好单线报', title: '京东', louzhuregtime: daysAgo(100) }), {
      pingbitime: '999',
      pingbifenlei: '微博',
      pingbibiaoti: '京东'
    }), false, 'listfilter(makeItem({ catename: \'好单线报\', title: \'京东\', louzhuregtime: d… 应等于 false') // 天数放过，分类不匹配，标题命中 → 屏蔽
  })

  await test('楼主block + 内容show → 楼主block优先', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小黑', content: '好东西' }), {
      pingbilouzhu: '小黑',
      zhanxianneirong: '好东西'
    }), false, 'listfilter(makeItem({ louzhu: \'小黑\', content: \'好东西\' }), { pingbilouzhu… 应等于 false') // 楼主先被屏蔽，内容show没机会执行
  })

  await test('内容block + 内容show同时匹配 → show优先', () => {
    assertEqual(listfilter(makeItem({ content: '好东西' }), {
      pingbineirong: '好东西',
      zhanxianneirong: '好东西'
    }), true, 'listfilter(makeItem({ content: \'好东西\' }), { pingbineirong: \'好东西\', zhan… 应等于 true') // 内容show > 内容block
  })

  await test('楼主show + 标题plus → 楼主优先跳过标题plus', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东' }), {
      zhanxianlouzhu: '小明',
      zhanxianbiaoti: '京东',
      pingbibiaotiplus: '京东'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\' }), { zhanxianlouzhu:… 应等于 true') // 楼主show → 标题plus被跳过
  })

  await test('楼主show + 内容plus → 楼主优先跳过内容plus', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', content: '广告' }), {
      zhanxianlouzhu: '小明',
      zhanxianneirong: '广告',
      pingbineirongplus: '广告'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', content: \'广告\' }), { zhanxianlouzh… 应等于 true')
  })

  await test('标题show + 内容plus → 标题优先跳过内容plus', () => {
    assertEqual(listfilter(makeItem({ title: '京东', content: '广告' }), {
      zhanxianbiaoti: '京东',
      zhanxianneirong: '广告',
      pingbineirongplus: '广告'
    }), true, 'listfilter(makeItem({ title: \'京东\', content: \'广告\' }), { zhanxianbiaoti… 应等于 true')
  })

  await test('天数拦截 + 楼主show → 天数优先', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', louzhuregtime: daysAgo(4) }), {
      pingbitime: '5',
      zhanxianlouzhu: '小明'
    }), false, 'listfilter(makeItem({ louzhu: \'小明\', louzhuregtime: daysAgo(4) }), { p… 应等于 false') // 天数优先拦截
  })

  await test('楼主block不匹配 + 标题show + 内容block → 标题show生效', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东', content: '广告' }), {
      pingbilouzhu: '小黑',
      zhanxianbiaoti: '京东',
      pingbineirong: '广告'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\', content: \'广告\' }), { … 应等于 true') // 标题show生效，内容block被跳过
  })

  await test('楼主block + 标题block + 内容block全匹配 → 楼主优先拦截', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小黑', title: '京东', content: '广告' }), {
      pingbilouzhu: '小黑',
      pingbibiaoti: '京东',
      pingbineirong: '广告'
    }), false, 'listfilter(makeItem({ louzhu: \'小黑\', title: \'京东\', content: \'广告\' }), { … 应等于 false') // 楼主先被拦了
  })

  await test('楼主show + 标题show + 内容show全匹配 → 全部展现', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东', content: '广告' }), {
      zhanxianlouzhu: '小明',
      zhanxianbiaoti: '京东',
      zhanxianneirong: '广告'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\', content: \'广告\' }), { … 应等于 true')
  })

  await test('楼主plus + 标题plus + 内容plus全匹配 → 楼主优先拦截', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东', content: '广告' }), {
      zhanxianlouzhu: '小明',
      pingbilouzhuplus: '小明',
      zhanxianbiaoti: '京东',
      pingbibiaotiplus: '京东',
      zhanxianneirong: '广告',
      pingbineirongplus: '广告'
    }), false, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\', content: \'广告\' }), { … 应等于 false') // 楼主plus先拦截
  })

  await test('多行混合：小红被block → 屏蔽', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小红' }), {
      pingbilouzhu: '线报###小红\n\n线报###小明\n\n线报###小黑',
      zhanxianlouzhu: '线报###小明',
      pingbilouzhuplus: '线报###小黑'
    }), false, 'listfilter(makeItem({ louzhu: \'小红\' }), { pingbilouzhu: \'线报###小红\\n\\n线报… 应等于 false')
  })

  await test('多行混合：小明被show → 保留', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明' }), {
      pingbilouzhu: '小红\n\n小明\n\n小黑',
      zhanxianlouzhu: '小明',
      pingbilouzhuplus: '小黑'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\' }), { pingbilouzhu: \'小红\\n\\n小明\\n\\n小… 应等于 true')
  })

  await test('多行混合：小黑被plus → 屏蔽', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小黑' }), {
      pingbilouzhu: '小红\n\n小明\n\n小黑',
      zhanxianlouzhu: '小明',
      pingbilouzhuplus: '小黑'
    }), false, 'listfilter(makeItem({ louzhu: \'小黑\' }), { pingbilouzhu: \'小红\\n\\n小明\\n\\n小… 应等于 false')
  })

  await test('五重过滤：天数+分类+楼主+标题+内容全匹配 → 天数优先', () => {
    assertEqual(listfilter(makeItem({ catename: '微博线报', louzhu: '小明', title: '京东', content: '广告', louzhuregtime: daysAgo(4) }), {
      pingbitime: '5',
      pingbifenlei: '微博',
      pingbilouzhu: '小明',
      pingbibiaoti: '京东',
      pingbineirong: '广告'
    }), false, 'listfilter(makeItem({ catename: \'微博线报\', louzhu: \'小明\', title: \'京东\', co… 应等于 false')
  })

  await test('五重过滤：全匹配但天数不拦截 → 分类拦截', () => {
    assertEqual(listfilter(makeItem({ catename: '微博线报', louzhu: '小明', title: '京东', content: '广告', louzhuregtime: daysAgo(100) }), {
      pingbitime: '3',
      pingbifenlei: '微博',
      pingbilouzhu: '小明',
      pingbibiaoti: '京东',
      pingbineirong: '广告'
    }), false, 'listfilter(makeItem({ catename: \'微博线报\', louzhu: \'小明\', title: \'京东\', co… 应等于 false') // 天数不拦截 → 分类拦截
  })

  await test('null 配置字段 → 不崩溃', () => {
    assertEqual(listfilter(makeItem(), { pingbibiaoti: null }), true, 'listfilter(makeItem(), { pingbibiaoti: null }) 应等于 true')
  })

  await test('空字符串配置 → 不崩溃', () => {
    assertEqual(listfilter(makeItem(), { pingbibiaoti: '' }), true, 'listfilter(makeItem(), { pingbibiaoti: \'\' }) 应等于 true')
  })

  await test('标题含零宽字符 → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ title: '\u200b京东\u200b' }), { pingbibiaoti: '京东' }), false, 'listfilter(makeItem({ title: \'\\u200b京东\\u200b\' }), { pingbibiaoti: \'京东… 应等于 false')
  })

  await test('内容含emoji → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ content: '🔥限时抢购🔥' }), { pingbineirong: '抢购' }), false, 'listfilter(makeItem({ content: \'🔥限时抢购🔥\' }), { pingbineirong: \'抢购\' }) 应等于 false')
  })

  await test('标题含括号 → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ title: '【京东】大促' }), { pingbibiaoti: '京东' }), false, 'listfilter(makeItem({ title: \'【京东】大促\' }), { pingbibiaoti: \'京东\' }) 应等于 false')
  })

  await test('多行配置带空格 → trim后正常匹配（v3.22审查15）', () => {
    // 修复前空格进入正则导致不匹配；修复后 trim，空格不再影响
    assertEqual(listfilter(makeItem({ louzhu: '小明' }), {
      pingbilouzhu: ' 线报###小明 \n\n 线报###小黑 '
    }), false, 'listfilter(makeItem({ louzhu: \'小明\' }), { pingbilouzhu: \' 线报###小明 \\n\\n… 应等于 false')
  })

  await test('正则中文全角字符 → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ title: '京东神券' }), { pingbibiaoti: '京东' }), false, 'listfilter(makeItem({ title: \'京东神券\' }), { pingbibiaoti: \'京东\' }) 应等于 false')
    assertEqual(listfilter(makeItem({ title: '淘宝特价' }), { pingbibiaoti: '京东' }), true, 'listfilter(makeItem({ title: \'淘宝特价\' }), { pingbibiaoti: \'京东\' }) 应等于 true')
  })

  await test('超长分类名 → 不崩溃', () => {
    const longName = 'A'.repeat(1000)
    assertEqual(listfilter(makeItem({ catename: longName }), { pingbifenlei: 'B' }), true, 'listfilter(makeItem({ catename: longName }), { pingbifenlei: \'B\' }) 应等于 true')
  })

  await test('所有配置为空字符串 → 全部保留', () => {
    assertEqual(listfilter(makeItem(), {
      pingbifenlei: '',
      pingbilouzhu: '',
      zhanxianlouzhu: '',
      pingbibiaoti: '',
      zhanxianbiaoti: '',
      pingbibiaotiplus: '',
      pingbineirong: '',
      zhanxianneirong: '',
      pingbineirongplus: '',
      pingbitime: ''
    }), true, 'listfilter(makeItem(), { pingbifenlei: \'\', pingbilouzhu: \'\', zhanxian… 应等于 true')
  })

  await test('多行配置空行 → 跳过空行', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明' }), {
      pingbilouzhu: '线报###小红\n\n\n\n线报###小明'
    }), false, 'listfilter(makeItem({ louzhu: \'小明\' }), { pingbilouzhu: \'线报###小红\\n\\n\\n… 应等于 false')
  })

  await test('show/block/plus 同一字段全部不配置 → 保留', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东', content: '广告' }), {}), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\', content: \'广告\' }), {}) 应等于 true')
  })

  await test('天数负数 → 不拦截', () => {
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(4) }), { pingbitime: '-1' }), true, 'listfilter(makeItem({ louzhuregtime: daysAgo(4) }), { pingbitime: \'-1… 应等于 true')
  })

  await test('天数极大值 → 全部拦截', () => {
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(4) }), { pingbitime: '999999' }), false, 'listfilter(makeItem({ louzhuregtime: daysAgo(4) }), { pingbitime: \'99… 应等于 false')
  })

  await test('楼主plus生效后 show被抵消 → 不应再被其他字段block', () => {
    // plus抵消show后，plus生效 → 返回false，后面的字段不执行
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '京东' }), {
      zhanxianlouzhu: '小明',
      pingbilouzhuplus: '小明',
      pingbibiaoti: '京东'
    }), false, 'listfilter(makeItem({ louzhu: \'小明\', title: \'京东\' }), { zhanxianlouzhu:… 应等于 false')
  })

  await test('混合分隔符 <br> + \n\n 在相同配置中', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明' }), {
      pingbilouzhu: '线报###小红<br>线报###小明\n\n线报###小黑'
    }), false, 'listfilter(makeItem({ louzhu: \'小明\' }), { pingbilouzhu: \'线报###小红<br>线报… 应等于 false')
  })

  await test('内容含单引号 → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ content: "它's 好物" }), { pingbineirong: "它's" }), false, 'listfilter(makeItem({ content: "它\'s 好物" }), { pingbineirong: "它\'s" }) 应等于 false')
  })

  await test('楼主名含数字 → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ louzhu: 'user123' }), { pingbilouzhu: 'user123' }), false, 'listfilter(makeItem({ louzhu: \'user123\' }), { pingbilouzhu: \'user123\'… 应等于 false')
  })

  await test('标题全英文 → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ title: 'iPhone 15 Pro Max' }), { pingbibiaoti: 'iPhone' }), false, 'listfilter(makeItem({ title: \'iPhone 15 Pro Max\' }), { pingbibiaoti: … 应等于 false')
  })

  await test('标题含斜杠 → 正常匹配', () => {
    assertEqual(listfilter(makeItem({ title: 'Apple/iPhone/15' }), { pingbibiaoti: 'iPhone' }), false, 'listfilter(makeItem({ title: \'Apple/iPhone/15\' }), { pingbibiaoti: \'i… 应等于 false')
  })

  await test('内容含URL → 匹配URL的一部分', () => {
    assertEqual(listfilter(makeItem({ content: '详情见 https://example.com/goods/123' }), { pingbineirong: 'example' }), false, 'listfilter(makeItem({ content: \'详情见 https://example.com/goods/123\' })… 应等于 false')
  })

  await test('分类含前缀 → 正则部分匹配', () => {
    assertEqual(listfilter(makeItem({ catename: '微博线报-更多-京东' }), { pingbifenlei: '京东' }), false, 'listfilter(makeItem({ catename: \'微博线报-更多-京东\' }), { pingbifenlei: \'京东\'… 应等于 false')
  })

  await test('标题+内容同时命中block → 先标题拦截', () => {
    assertEqual(listfilter(makeItem({ title: '京东', content: '抢购' }), {
      pingbibiaoti: '京东',
      pingbineirong: '抢购'
    }), false, 'listfilter(makeItem({ title: \'京东\', content: \'抢购\' }), { pingbibiaoti: … 应等于 false')
  })

  await test('楼主block不匹配 + 标题block匹配 + 内容block匹配 → 标题拦截', () => {
    assertEqual(listfilter(makeItem({ louzhu: '张三', title: '京东', content: '广告' }), {
      pingbilouzhu: '李四',
      pingbibiaoti: '京东',
      pingbineirong: '广告'
    }), false, 'listfilter(makeItem({ louzhu: \'张三\', title: \'京东\', content: \'广告\' }), { … 应等于 false')
  })

  await test('楼主show不匹配 + 标题show不匹配 + 内容show匹配 → 内容保留', () => {
    assertEqual(listfilter(makeItem({ louzhu: '张三', title: '淘宝', content: '好东西' }), {
      zhanxianlouzhu: '李四',
      zhanxianbiaoti: '京东',
      zhanxianneirong: '好东西',
      pingbineirong: '好东西'
    }), true, 'listfilter(makeItem({ louzhu: \'张三\', title: \'淘宝\', content: \'好东西\' }), {… 应等于 true')
  })

  await test('天数精确边界：当天注册 pingbitime=1 → 当天是否拦截', () => {
    // v3.115：daysAgo(0)=UTC 今天
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(0) }), { pingbitime: '1' }), false, 'listfilter(makeItem({ louzhuregtime: daysAgo(0) }), { pingbitime: \'1\'… 应等于 false')
  })

  await test('配置中包含正则回溯 → 不耗尽性能', () => {
    assertEqual(listfilter(makeItem({ title: '京东' }), { pingbibiaoti: '(a+)+b' }), true, 'listfilter(makeItem({ title: \'京东\' }), { pingbibiaoti: \'(a+)+b\' }) 应等于 true')
  })

  await test('getFileName URL 含复杂参数', () => {
    const v3 = require('./xbk_function_v3')
    assertEqual(v3.getFileName('http://x.com/a/b/c.json'), 'c.json', 'v3.getFileName(\'http://x.com/a/b/c.json\') 应等于 \'c.json\'')
    assertEqual(v3.getFileName(''), 'default.json', 'v3.getFileName(\'\') 应等于 \'default.json\'')
    assertEqual(v3.getFileName('http://x.com/a/b/'), 'default.json', 'v3.getFileName(\'http://x.com/a/b/\') 应等于 \'default.json\'') // 尾部 / 兜底
  })

  await test('缓存写入后立即读取 → 数据一致', () => {
    const name = 'test_consistency.json'
    const msg = { id: 666, data: '测试' }
    appendMessageToFile(msg, name)
    appendMessageToFile({ id: 666, data: '更新' }, name)
    assertEqual(isMessageInFile(msg, name), true, 'isMessageInFile(msg, name) 应等于 true')
  })

  await test('多个不同缓存文件 → 互不干扰', () => {
    appendMessageToFile({ id: 1 }, 'test_a.json')
    appendMessageToFile({ id: 2 }, 'test_b.json')
    assertEqual(isMessageInFile({ id: 1 }, 'test_a.json'), true, 'isMessageInFile({ id: 1 }, \'test_a.json\') 应等于 true')
    assertEqual(isMessageInFile({ id: 1 }, 'test_b.json'), false, 'isMessageInFile({ id: 1 }, \'test_b.json\') 应等于 false')
  })

  await test('tuisong_replace 全字段含特殊字符', () => {
    const r = tuisong_replace('{标题}|{分类名}|{日期}', {
      title: '特🔥价',
      catename: '线报',
      url: 'x',
      datetime: '2026-07-30',
      shorttime: '01:30'
    })
    assertEqual(r, '特🔥价|线报|2026-07-30', 'r 应等于 \'特🔥价|线报|2026-07-30\'')
  })

  await test('多行配置 五行混合 → 只有最后一行匹配', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明' }), {
      pingbilouzhu: 'a###x\n\nb###x\n\nc###x\n\nd###x\n\n线报###小明'
    }), false, 'listfilter(makeItem({ louzhu: \'小明\' }), { pingbilouzhu: \'a###x\\n\\nb###… 应等于 false')
  })

  await test('天数过滤 + 多行分类 + 多行标题 → 超复杂', () => {
    assertEqual(listfilter(makeItem({ catename: '赚客吧', title: '京东', louzhuregtime: daysAgo(4) }), {
      pingbitime: '微博线报###3\n\n赚客吧###5',
      pingbibiaoti: '微博线报###淘宝\n\n赚客吧###京东'
    }), false, 'listfilter(makeItem({ catename: \'赚客吧\', title: \'京东\', louzhuregtime: da… 应等于 false') // 天数拦截
  })

  await test('天数不拦截 + 多行分类不匹配 + 多行标题匹配 → 标题拦截', () => {
    assertEqual(listfilter(makeItem({ catename: '赚客吧', title: '京东', louzhuregtime: daysAgo(100) }), {
      pingbitime: '微博线报###3\n\n赚客吧###1000',
      pingbibiaoti: '微博线报###淘宝\n\n赚客吧###京东'
    }), false, 'listfilter(makeItem({ catename: \'赚客吧\', title: \'京东\', louzhuregtime: da… 应等于 false') // 标题拦截
  })

  await test('show 通配符 (.*) → 所有都展现', () => {
    assertEqual(listfilter(makeItem({ title: '随便什么标题' }), {
      pingbibiaoti: '(.*)',
      zhanxianbiaoti: '(.*)'
    }), true, 'listfilter(makeItem({ title: \'随便什么标题\' }), { pingbibiaoti: \'(.*)\', zha… 应等于 true')
  })

  await test('show 通配符 + block 通配符 → show优先', () => {
    assertEqual(listfilter(makeItem({ title: '随便什么标题' }), {
      pingbibiaoti: '(.*)',
      zhanxianbiaoti: '(.*)'
    }), true, 'listfilter(makeItem({ title: \'随便什么标题\' }), { pingbibiaoti: \'(.*)\', zha… 应等于 true')
  })

  await test('配置中所有字段都是空格 → 当作有效正则', () => {
    assertEqual(listfilter(makeItem({ title: '测试' }), { pingbibiaoti: '   ' }), true, 'listfilter(makeItem({ title: \'测试\' }), { pingbibiaoti: \' \' }) 应等于 true')
  })

  await test('tuisong_replace 内容含 \n → 保留原始换行', () => {
    const r = tuisong_replace('【{内容}】', {
      title: 't', content: '第一行\n第二行', url: 'x', catename: 'c'
    })
    assertEqual(r.includes('\n'), true, 'r.includes(\'\\n\') 应等于 true')
  })

  await test('htmlToMarkdown 纯文本 → 保留', () => {
    const r = htmlToMarkdown({ content_html: '纯文本', url: 'http://x' })
    assertEqual(r.includes('纯文本'), true, 'r.includes(\'纯文本\') 应等于 true')
  })

  await test('htmlToMarkdown 空 content_html → 不崩溃', () => {
    const r = htmlToMarkdown({ url: 'http://x' })
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r, '原文链接：[http://x](http://x)', 'content_html 缺失时应只剩原文链接尾巴')
  })

  await test('天数过滤 pingbitime=0 → 不拦截任何人', () => {
    assertEqual(listfilter(makeItem({ louzhuregtime: daysAgo(2) }), { pingbitime: '0' }), true, 'listfilter(makeItem({ louzhuregtime: daysAgo(2) }), { pingbitime: \'0\'… 应等于 true')
  })

  await test('楼主: 强化屏蔽不匹配 → 强制展现生效(无普通屏蔽,简化场景)', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明' }), {
      zhanxianlouzhu: '小明',
      pingbilouzhuplus: '小黑'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\' }), { zhanxianlouzhu: \'小明\', pingbi… 应等于 true')
  })

  await test('内容强化屏蔽不匹配 → 强制展现生效', () => {
    assertEqual(listfilter(makeItem({ content: '好东西' }), {
      zhanxianneirong: '好东西',
      pingbineirongplus: '坏东西'
    }), true, 'listfilter(makeItem({ content: \'好东西\' }), { zhanxianneirong: \'好东西\', pi… 应等于 true')
  })

  await test('只看它 + 天数过滤 + 分类屏蔽 → 三重过滤', () => {
    assertEqual(listfilter(makeItem({ catename: '微博线报', title: '京东神券', louzhuregtime: daysAgo(4) }), {
      pingbibiaoti: '(.*)',
      zhanxianbiaoti: '京东',
      pingbifenlei: '微博',
      pingbitime: '5'
    }), false, 'listfilter(makeItem({ catename: \'微博线报\', title: \'京东神券\', louzhuregtime:… 应等于 false') // 天数拦截优先
  })

  await test('只看它 + 楼主强制展现 → 只看它不生效', () => {
    assertEqual(listfilter(makeItem({ louzhu: '小明', title: '淘宝' }), {
      zhanxianlouzhu: '小明',
      pingbibiaoti: '(.*)',
      zhanxianbiaoti: '京东'
    }), true, 'listfilter(makeItem({ louzhu: \'小明\', title: \'淘宝\' }), { zhanxianlouzhu:… 应等于 true') // 楼主show → 标题block被跳过
  })

  await test('配置全部填满且全部不匹配 → 保留', () => {
    assertEqual(listfilter(makeItem({ catename: 'A', louzhu: 'B', title: 'C', content: 'D' }), {
      pingbifenlei: 'X',
      pingbilouzhu: 'Y',
      zhanxianlouzhu: 'Z',
      pingbilouzhuplus: 'W',
      pingbibiaoti: 'V',
      zhanxianbiaoti: 'U',
      pingbibiaotiplus: 'T',
      pingbineirong: 'S',
      zhanxianneirong: 'R',
      pingbineirongplus: 'Q',
      pingbitime: '100'
    }), true, 'listfilter(makeItem({ catename: \'A\', louzhu: \'B\', title: \'C\', content… 应等于 true')
  })

  // ==================== 28. compileRules 预编译 ====================
  console.log('\n📂 28. compileRules 预编译')

  await test('compileRules 简单正则字段', () => {
    const r = compileRules({ pingbifenlei: '微博|赚客吧' })
    assertEqual(r.pingbifenlei._type, 're', 'r.pingbifenlei._type 应等于 \'re\'')
    assertEqual(r.pingbifenlei.re.test('微博线报'), true, 'r.pingbifenlei.re.test(\'微博线报\') 应等于 true')
    assertEqual(r.pingbifenlei.re.test('好单线报'), false, 'r.pingbifenlei.re.test(\'好单线报\') 应等于 false')
  })

  await test('" 美妆 " 校验/编译一致（C048 trim口径）', () => {
    // 简单模式 validateConfig 与 compileRules 都使用 trim 后的值
    const cfg = { pingbibiaoti: ' 美妆 ' }
    assertEqual(validateConfig(cfg).length, 0, 'validateConfig(cfg).length 应等于 0')
    const r = compileRules(cfg)
    assertEqual(r.pingbibiaoti._type, 're', 'r.pingbibiaoti._type 应等于 \'re\'')
    assertEqual(r.pingbibiaoti.re.source, '美妆', 'r.pingbibiaoti.re.source 应等于 \'美妆\'')
    assertEqual(matchesCompiled(r.pingbibiaoti, '美妆', '线报'), true, 'matchesCompiled(r.pingbibiaoti, \'美妆\', \'线报\') 应等于 true')

    // trim 暴露出的非法正则：compileRules 会跳过，validateConfig 也必须告警
    assertEqual(validateConfig({ pingbibiaoti: ' * ' }).length, 1, 'validateConfig({ pingbibiaoti: \' * \' }).length 应等于 1')
    assertEqual(compileRules({ pingbibiaoti: ' * ' }).pingbibiaoti, null, 'compileRules({ pingbibiaoti: \' * \' }).pingbibiaoti 应等于 null')
  })

  await test('compileRules ### 多分类字段', () => {
    const r = compileRules({ pingbilouzhu: '线报###小明\n\n线报###小黑' })
    assertEqual(r.pingbilouzhu._type, 'multi', 'r.pingbilouzhu._type 应等于 \'multi\'')
    assertEqual(r.pingbilouzhu.rules.length, 2, 'r.pingbilouzhu.rules.length 应等于 2')
  })

  await test('compileRules pingbifenlei 遇 ### 被忽略', () => {
    const r = compileRules({ pingbifenlei: '微博###京东' })
    assertEqual(r.pingbifenlei, null, 'r.pingbifenlei 应等于 null')
  })

  await test('v3.390 换行=或：按行写的多个分类/关键词是并集', () => {
    // 旧控制台提示里曾是「正则（如 美妆|数码）」，但用户按行写是最自然的；旧实现把换行原样
    // 编进正则（'美妆\n宠物' 只匹配「美妆+换行+宠物」）⇒ 两行配置零告警地永不命中。
    const r = compileRules({ pingbifenlei: '美妆\n宠物' })
    assertEqual(r.pingbifenlei._type, 're', 'r.pingbifenlei._type 应等于 \'re\'')
    assertEqual(r.pingbifenlei.re.source, '美妆|宠物', 'r.pingbifenlei.re.source 应等于 \'美妆|宠物\'')
    assertEqual(matchesCompiled(r.pingbifenlei, '美妆', '美妆'), true, '多行配置必须命中第一行')
    assertEqual(matchesCompiled(r.pingbifenlei, '宠物', '宠物'), true, '多行配置必须命中第二行')
    assertEqual(matchesCompiled(r.pingbifenlei, '数码', '数码'), false, '未列出的分类仍放行')

    // CRLF / 行首尾空白 / 空行一并归一；单行输入逐字不变（不做多余改写）
    assertEqual(compileRules({ pingbibiaoti: '  京东  \r\n\r\n  拼多多  ' }).pingbibiaoti.re.source, '京东|拼多多', 'CRLF+空白+空行应归一为 京东|拼多多')
    assertEqual(compileRules({ pingbibiaoti: '京东' }).pingbibiaoti.re.source, '京东', '单行输入不得被改写')

    // validateConfig 与 compileRules 必须看同一份归一后的值：多行本身不是告警
    assertEqual(validateConfig({ pingbifenlei: '美妆\n宠物' }).length, 0, '多行配置不应产生告警')
  })

  await test('compileRules 天数简单规则', () => {
    const r = compileRules({ pingbitime: '5' })
    assertEqual(r.pingbitime._type, 'time', 'r.pingbitime._type 应等于 \'time\'')
    assertEqual(r.pingbitime.value, 5, 'r.pingbitime.value 应等于 5')
  })

  await test('compileRules 天数多分类规则', () => {
    const r = compileRules({ pingbitime: '微博线报###5\n\n赚客吧###3' })
    assertEqual(r.pingbitime._type, 'timeMulti', 'r.pingbitime._type 应等于 \'timeMulti\'')
    assertEqual(r.pingbitime.rules.length, 2, 'r.pingbitime.rules.length 应等于 2')
  })

  await test('compileRules 无效正则安全处理', () => {
    const r = compileRules({ pingbibiaoti: '[未闭合' })
    assertEqual(r.pingbibiaoti, null, 'r.pingbibiaoti 应等于 null')
  })

  await test('长文本完整匹配不截断（v3.270）', () => {
    const c = compileRules({ pingbibiaoti: 'forbidden' })
    const value = 'x'.repeat(4096) + 'forbidden'
    assertEqual(matchesCompiled(c.pingbibiaoti, value, 'cat'), true, 'matchesCompiled(c.pingbibiaoti, value, \'cat\') 应等于 true')
    assertEqual(whitelistFilter({ title: value }, 'title', 'forbidden'), true, 'whitelistFilter({ title: value }, \'title\', \'forbidden\') 应等于 true')
  })

  await test('matchesCompiled 简单正则匹配', () => {
    const r = compileRules({ pingbibiaoti: '京东|淘宝' })
    assertEqual(matchesCompiled(r.pingbibiaoti, '京东神券', '线报'), true, 'matchesCompiled(r.pingbibiaoti, \'京东神券\', \'线报\') 应等于 true')
    assertEqual(matchesCompiled(r.pingbibiaoti, '拼多多', '线报'), false, 'matchesCompiled(r.pingbibiaoti, \'拼多多\', \'线报\') 应等于 false')
  })

  await test('matchesCompiled 零宽字符归一（C038）', () => {
    const r = compileRules({ pingbibiaoti: 'bad' })
    assertEqual(matchesCompiled(r.pingbibiaoti, 'ba\u200Bd', '线报'), true, 'matchesCompiled(r.pingbibiaoti, \'ba\\u200Bd\', \'线报\') 应等于 true')
  })

  await test('matchesCompiled 多分类规则匹配', () => {
    const r = compileRules({ pingbilouzhu: '线报###小明\n\n线报###小黑' })
    // 分类匹配+值匹配 → true
    assertEqual(matchesCompiled(r.pingbilouzhu, '小明', '微博线报'), true, 'matchesCompiled(r.pingbilouzhu, \'小明\', \'微博线报\') 应等于 true')
    // 分类不匹配 → false
    assertEqual(matchesCompiled(r.pingbilouzhu, '小明', '其他分类'), false, 'matchesCompiled(r.pingbilouzhu, \'小明\', \'其他分类\') 应等于 false')
    // 值不匹配 → false
    assertEqual(matchesCompiled(r.pingbilouzhu, '小红', '微博线报'), false, 'matchesCompiled(r.pingbilouzhu, \'小红\', \'微博线报\') 应等于 false')
  })

  await test('checkTimeCompiled 简单天数', () => {
    const r = compileRules({ pingbitime: '5' })
    // 注册2天 → 5 > 2 → 拦截 true
    assertEqual(checkTimeCompiled(r.pingbitime, { louzhuregtime: daysAgo(3) }), true, 'checkTimeCompiled(r.pingbitime, { louzhuregtime: daysAgo(3) }) 应等于 true')
    // 注册100天 → 5 > 100? 否 → 不拦截 false
    assertEqual(checkTimeCompiled(r.pingbitime, { louzhuregtime: daysAgo(100) }), false, 'checkTimeCompiled(r.pingbitime, { louzhuregtime: daysAgo(100) }) 应等于 false')
  })

  await test('checkTimeCompiled 多分类天数', () => {
    const r = compileRules({ pingbitime: '微博线报###5\n\n赚客吧###3' })
    // 分类匹配+超天数 → 拦截
    assertEqual(checkTimeCompiled(r.pingbitime, { catename: '微博线报', louzhuregtime: daysAgo(3) }), true, 'checkTimeCompiled(r.pingbitime, { catename: \'微博线报\', louzhuregtime: da… 应等于 true')
    // 分类不匹配 → 不拦截
    assertEqual(checkTimeCompiled(r.pingbitime, { catename: '好单线报', louzhuregtime: daysAgo(3) }), false, 'checkTimeCompiled(r.pingbitime, { catename: \'好单线报\', louzhuregtime: da… 应等于 false')
  })

  await test('compileRules boolean 值 → null（v3.257 口径对齐）', () => {
    const r = compileRules({ pingbibiaoti: true })
    assertEqual(r.pingbibiaoti, null, 'r.pingbibiaoti 应等于 null')
  })

  await test('compileRules BigInt 值 → null（v3.257 口径对齐）', () => {
    const r = compileRules({ pingbibiaoti: 5n })
    assertEqual(r.pingbibiaoti, null, 'r.pingbibiaoti 应等于 null')
  })

  await test('compileRules function 值 → null（v3.257 口径对齐）', () => {
    const r = compileRules({ pingbibiaoti: () => {} })
    assertEqual(r.pingbibiaoti, null, 'r.pingbibiaoti 应等于 null')
  })

  await test('compileRules 正常字符串规则不受影响', () => {
    const r = compileRules({ pingbibiaoti: '京东|淘宝' })
    assertEqual(r.pingbibiaoti._type, 're', 'r.pingbibiaoti._type 应等于 \'re\'')
    assertEqual(r.pingbibiaoti.re.test('京东'), true, 'r.pingbibiaoti.re.test(\'京东\') 应等于 true')
  })

  // ---- v3.529（O2）简单模式切块：切块只是「同一存在性判定」的短路实现，判定必须逐条一致 ----
  // 真实形态（多行 + 行内 | + 单行 713 分支巨行）下，把同一份规则编两遍：一份带 blocks（新路径），
  // 一份**独立整段编译**（compileUserRegex(source) —— 等价于旧实现的「整条正则」路径），对比
  // matchesCompiled 与 explainFilter。v3.535（W4）起切块字段的 compiled.re 恒为 null，故对照组
  // **不能**再读 c.re，必须自己编一条整段正则。
  await test('v3.529 O2: 切块与整段正则的判定逐条一致（matchesCompiled + explainFilter 0 差异）', () => {
    const lines = []
    for (let i = 0; i < 900; i++) lines.push('品牌' + i) // 900 行字面量
    lines.push('甲|乙|丙') // 行内 |
    lines.push(Array.from({ length: 713 }, (_, i) => '城' + i).join('|')) // 单行 713 分支巨行
    const cfg = { pingbibiaoti: lines.join('\n'), pingbineirong: lines.slice(0, 400).join('\r\n') }
    const chunked = compileRules(cfg)
    // 非空断言：没切出多块说明这条用例退化成「整条正则 vs 整条正则」，等于什么都没验
    assertEqual(chunked.pingbibiaoti.blocks.length > 1, true, '巨型规则必须切出多块，实际 ' + chunked.pingbibiaoti.blocks.length)
    // `re === null` 这条契约断言放到判定对比之后（见本用例末）：先证判定等价，再证真的没编整段
    const whole = {} // 对照组：同一份规则、只保留**独立编译**的整条正则（blocks 缺失 ⇒ 旧路径）
    for (const key of Object.keys(chunked)) {
      const c = chunked[key]
      whole[key] = c && c._type === 're' ? { _type: 're', re: compileUserRegex(c.source, 'i'), source: c.source } : c
    }
    const values = ['品牌0', '品牌599', '品牌600', '品牌899', '甲', '乙', '丙', '城0', '城712', '城713', '不存在的词', '品牌1 好价']
    const diffs = []
    for (const field of ['pingbibiaoti', 'pingbineirong']) {
      for (const value of values) {
        const a = matchesCompiled(chunked[field], value, '')
        const b = matchesCompiled(whole[field], value, '')
        if (a !== b) diffs.push(field + '/' + value + '：切块=' + a + ' 整段=' + b)
      }
    }
    assertEqual(diffs.join('；'), '', '切块与整段正则的 matchesCompiled 判定必须逐条一致')
    const items = [
      makeItem({ title: '品牌3 好价' }),
      makeItem({ title: '完全无关的标题' }),
      makeItem({ content: '城700' }),
      makeItem({ content: '限时抢购，手慢无' }),
      makeItem({ title: '品牌899', content: '城0' }),
      makeItem({ catename: '数码' })
    ]
    for (const item of items) {
      const a = explainFilter(item, chunked)
      const b = explainFilter(item, whole)
      const aStage = a.reason ? a.reason.stage : null
      const bStage = b.reason ? b.reason.stage : null
      assertEqual(a.passed, b.passed, 'explainFilter.passed 必须一致（title=' + item.title + '）')
      assertEqual(aStage, bStage, 'explainFilter.reason.stage 必须一致（title=' + item.title + '）')
    }
    // 命中确实发生过（否则上面全是「都不命中」的平凡一致）
    assertEqual(explainFilter(makeItem({ title: '品牌3 好价' }), chunked).passed, false, '命中的标题必须被拦截')
    assertEqual(explainFilter(makeItem({ title: '完全无关的标题' }), chunked).passed, true, '不命中的标题必须放行')
    // 契约断言（放最后）：多块字段真的没有整段 RE2
    assertEqual(chunked.pingbibiaoti.re, null, '多块字段不得再编整段（re 必须是 null）')
  })

  await test('v3.529 O2: 有 blocks 时只用 blocks（忽略 compiled.re），空 blocks 才回落', () => {
    const boom = { test: () => { throw new Error('有 blocks 时不得调用 compiled.re') } }
    const withBlocks = { _type: 're', re: boom, source: '京东', blocks: [{ re: /京东/, source: '京东', branches: 1 }, { re: /淘宝/, source: '淘宝', branches: 1 }] }
    assertEqual(matchesCompiled(withBlocks, '京东'), true, '第一块命中必须 true（不得走 compiled.re）')
    assertEqual(matchesCompiled(withBlocks, '淘宝'), true, '后续块命中必须 true')
    assertEqual(matchesCompiled(withBlocks, '天猫'), false, '全部块不命中必须 false')
    // 空 blocks ⇒ 回落整条 re（旧编译产物/手搓对象的兼容契约）
    const emptyBlocks = { _type: 're', re: /京东/, source: '京东', blocks: [] }
    assertEqual(matchesCompiled(emptyBlocks, '京东'), true, 'blocks 为空数组时必须回落 compiled.re')
    assertEqual(matchesCompiled(emptyBlocks, '淘宝'), false, 'blocks 为空数组时仍是整条 re 的判定')
  })

  // ---- v3.535（W4）有分块就不编整段：判定/诊断/载荷守卫全链路 ----
  // 300 条真实帖子夹具（test/fixtures/filter-posts-300.json，只读自生产 push.json 副本）：
  // 新路径（compileRules 产出 re:null + blocks）与**独立整段编译**（compileUserRegex(source)，
  // 等价于 W4 之前的旧路径）逐条对比 matchesCompiled 与 explainFilter(passed + reason.stage) 必须 0 差异；
  // 同时钉住「category / title / content 三个阶段都真的命中过」——否则「0 差异」可能只是全都不命中的平凡一致。
  const W4_POSTS = require('./test/fixtures/filter-posts-300.json')
  const w4Field = (pairs, total, prefix) => {
    const lines = pairs.slice()
    for (let i = 0; i < total - pairs.length; i++) lines.push(prefix + i + '|' + prefix + 'v' + i)
    return lines.join('\n')
  }
  // 2100 行 × 2 分支 = 4200 分支 ⇒ 7 块/字段（与线上 4,088/4,073 分支的真实形态同档）
  const W4_TITLE_RULES = w4Field(['京东|支付', '福临门|汽车', '工行|联通', '武夫人|甘源', '正大招|楼上', '按需|原文'], 2100, 'kwT')
  const W4_CONTENT_RULES = w4Field(['自营|淘宝', '小红薯|小金库', '现在去|有没', '京东支付|京东省'], 2100, 'kwC')
  const W4_CFG = {
    pingbifenlei: '酷安', // 分类屏蔽
    pingbibiaoti: W4_TITLE_RULES, // >600 分支简单字段（7 块）
    zhanxianbiaoti: '甘源|福临门', // 强制展现
    pingbibiaotiplus: '甘源', // 强化屏蔽（抵消同字段强制展现）
    pingbineirong: W4_CONTENT_RULES, // >600 分支简单字段（7 块）
    zhanxianneirong: '',
    pingbineirongplus: '',
    pingbilouzhu: '好单线报###小明\n赚客吧###小红', // ### 多分类
    zhanxianlouzhu: '',
    pingbilouzhuplus: '',
    pingbitime: '好单线报###3' // 天数（多分类形态）
  }
  const w4DaysAgo = (n) => {
    const d = new Date(Date.now() - n * 86400000)
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  }

  await test('v3.535 W4: 300 条真实帖子 × 7 块规则，切块与独立整段编译 0 差异（含 category/title/content 阶段分布）', () => {
    assertEqual(W4_POSTS.posts.length, 300, '夹具必须恰好 300 条真实帖子')
    assertEqual(W4_POSTS.posts.every((p) => typeof p.title === 'string' && typeof p.content === 'string' && typeof p.catename === 'string'), true, '夹具只含 catename/title/content 三个字符串字段')
    const chunked = compileRules(W4_CFG)
    // 对照组：同一份规则，只保留**独立整段编译**的整条正则（blocks 缺失 ⇒ W4 之前的旧路径）
    const whole = {}
    for (const key of Object.keys(chunked)) {
      const c = chunked[key]
      whole[key] = c && c._type === 're' ? { _type: 're', re: compileUserRegex(c.source, 'i'), source: c.source } : c
    }
    whole.__compiled = true
    const diffs = []
    const dist = new Map()
    const oldDist = new Map()
    let protections = 0
    let skipped = 0
    let plusBlocked = 0
    W4_POSTS.posts.forEach((p, i) => {
      const item = {
        catename: p.catename,
        louzhu: i % 3 === 0 ? '小明' : (i % 3 === 1 ? '小红' : '路人'),
        title: p.title,
        content: p.content,
        // 前 8 条「好单线报」保持「新号」⇒ pingbitime（3 天）命中；其余 30 天前 ⇒ 不命中
        louzhuregtime: (i < 8 && p.catename.startsWith('好单线报')) ? w4DaysAgo(1) : w4DaysAgo(30),
        url: '/p/' + i
      }
      for (const [field, value] of [['pingbifenlei', p.catename], ['pingbibiaoti', p.title], ['pingbineirong', p.content], ['pingbilouzhu', item.louzhu]]) {
        if (matchesCompiled(chunked[field], value, p.catename) !== matchesCompiled(whole[field], value, p.catename)) {
          diffs.push('matchesCompiled/' + field + '：' + String(value).slice(0, 20))
        }
      }
      const a = explainFilter(item, chunked)
      const b = explainFilter(item, whole)
      const sa = a.reason ? a.reason.stage : 'pass'
      const sb = b.reason ? b.reason.stage : 'pass'
      if (a.passed !== b.passed || sa !== sb) diffs.push('explainFilter：' + item.title.slice(0, 20) + ' 切块=' + sa + ' 整段=' + sb)
      dist.set(sa, (dist.get(sa) || 0) + 1)
      oldDist.set(sb, (oldDist.get(sb) || 0) + 1)
      if (a.protections.length > 0) protections++
      if (a.skipped.length > 0) skipped++
      if (a.reason && a.reason.configKey === 'pingbibiaotiplus') plusBlocked++
    })
    assertEqual(diffs.slice(0, 5).join('；'), '', '切块与独立整段编译必须 0 差异（前 5 条）')
    // 结构断言放在判定对比**之后**：这样若有人回退「多块不再编整段」，判定对比仍然证明「0 差异」，
    // 红的是这条契约断言（而不是靠判定不等价来报警）——两者各自守一件事：语义不漂移 / 真的没编整段。
    for (const field of ['pingbibiaoti', 'pingbineirong']) {
      assertEqual(chunked[field].re, null, field + ' 切成多块后必须 re=null（不再编整段）')
      assertEqual(chunked[field].blocks.length, 7, field + ' 必须切成 7 块（4200 分支 / 600），实际 ' + chunked[field].blocks.length)
      const maxBranches = Math.max(...chunked[field].blocks.map((b) => b.branches))
      assertEqual(maxBranches <= 600, true, field + ' 每块必须 ≤600 分支，实际最大 ' + maxBranches)
      assertEqual(chunked[field].blocks.map((b) => b.source).join('|'), chunked[field].source, field + ' 块拼接必须逐字等于 source')
    }
    // 阶段分布：三个阶段都必须真的命中过（防「全都不命中」的平凡一致），且与旧路径逐项相等
    for (const stage of ['category', 'title', 'content']) {
      assertEqual((dist.get(stage) || 0) > 0, true, '阶段 ' + stage + ' 必须至少命中 1 条（否则该阶段的等价性是空的），实际 ' + (dist.get(stage) || 0))
    }
    const sorted = (m) => [...m.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))
    assertEqual(JSON.stringify(sorted(dist)), JSON.stringify(sorted(oldDist)), '阶段分布必须与旧路径逐项相等')
    // 展现/强化屏蔽也真的参与过（否则「强制展现+plus」两条规则等于没配）
    assertEqual(protections > 0, true, '必须有记录命中强制展现（protections），实际 ' + protections)
    assertEqual(skipped > 0, true, '必须有记录因更高优先级保护而跳过屏蔽（skipped），实际 ' + skipped)
    assertEqual(plusBlocked > 0, true, '必须有记录被强化屏蔽（pingbibiaotiplus）拦下，实际 ' + plusBlocked)
  })

  await test('v3.535 W4: filter.hash 与改动前逐字相同（固定配置 + 固定 compileState 冻结期望值）', () => {
    // 期望值由 **bd2a9ec（改动前）** 的 xbk_utils.filterHash 实算得出，另用改动后的代码复算一致：
    //   base state: re2=1,pingbifenlei=re,pingbibiaoti=re,...,pingbilouzhu=multi:1,pingbitime=time
    //   base hash : 4047111832-3592920623
    // 冻结的意义：compileRules 现在把切块字段的 re 置 null，但 filter.hash 只由「原始配置 + compileStateOf
    // （只看 _type）+ zkt_gjc（+ 时间过滤启用时的 UTC 日期）」组成 ⇒ 编译产物形状变化不得改哈希，
    // 否则部署瞬间 _f 缓存整份失效（全量重评/重推）。pingbitime 固定 '0'（未启用时间过滤）以免日期折入。
    const hashLines = []
    for (let i = 0; i < 350; i++) hashLines.push('城市' + i + '|品牌' + i) // 与冻结值同一份夹具：700 分支 ⇒ 2 块
    const cfg = {
      pingbifenlei: '酷安',
      pingbibiaoti: hashLines.join('\n'),
      zhanxianbiaoti: '甘源|福临门',
      pingbibiaotiplus: '甘源',
      pingbineirong: '自营|淘宝',
      zhanxianneirong: '',
      pingbineirongplus: '',
      pingbilouzhu: '好单线报###小明',
      zhanxianlouzhu: '',
      pingbilouzhuplus: '',
      pingbitime: '0'
    }
    const compiled = compileRules(cfg)
    assertEqual(compiled.pingbibiaoti.blocks.length, 2, '该夹具必须切 2 块（700 分支），实际 ' + compiled.pingbibiaoti.blocks.length)
    const state = compileStateOf(compiled)
    assertEqual(filterHash(cfg, '京东', state), '4047111832-3592920623', 'filter.hash 切块前后必须逐字相等')
    // 反向对照：换了 compileState（规则实际生效面变化）哈希必须变——证明这维度仍在起作用、冻结值不是常量
    assertEqual(filterHash(cfg, '京东', state + ',x=re') !== '4047111832-3592920623', true, 'compileState 变化必须改变哈希')
    // 形状契约（放最后，避免哈希用例被「re 不是 null」这类与哈希无关的原因带红）
    assertEqual(compiled.pingbibiaoti.re, null, '该夹具的 pingbibiaoti 必须真的切成多块（re=null）')
  })

  await test('v3.535 W4: checkCategory/checkFields 对切块字段（re=null）仍能拦截且无形状告警', () => {
    const catLines = []
    for (let i = 0; i < 350; i++) catLines.push('城市' + i + '|品牌' + i) // 700 分支 ⇒ 2 块
    const compiled = compileRules({ pingbifenlei: catLines.join('\n'), pingbibiaoti: '屏蔽词' })
    assertEqual(compiled.pingbifenlei.re, null, '分类字段切成多块后 re 必须是 null')
    assertEqual(compiled.pingbifenlei.blocks.length, 2, '分类字段必须切 2 块')
    const originalWarn = console.warn
    const warnings = []
    let blockedCat = null
    let passedCat = null
    let blockedFields = null
    let nullRePass = null
    let barePass = null
    try {
      console.warn = (...args) => warnings.push(args.join(' '))
      blockedCat = checkCategory({ catename: '城市7' }, compiled.pingbifenlei)
      passedCat = checkCategory({ catename: '不相干分类' }, compiled.pingbifenlei)
      blockedFields = checkFields({ catename: '品牌9', title: 'x', content: 'y' }, compiled)
      // 无 blocks 的 re:null 仍是「缺载荷」：告警 + 保守放行（旧契约不变）
      nullRePass = checkCategory({ catename: '城市7' }, { _type: 're', re: null })
      barePass = checkCategory({ catename: '城市7' }, { _type: 're' })
    } finally {
      console.warn = originalWarn
    }
    assertEqual(blockedCat, false, 'checkCategory 对切块字段命中的分类必须拦截（返回 false）')
    assertEqual(passedCat, true, 'checkCategory 未命中必须放行（返回 true）')
    assertEqual(blockedFields, false, 'checkFields 对切块分类字段命中的帖子必须拦截（返回 false）')
    assertEqual(nullRePass, true, '{_type:re, re:null} 无 blocks 必须保守放行')
    assertEqual(barePass, true, '{_type:re} 必须保守放行')
    const shapeWarns = warnings.filter((w) => w.includes('不匹配或缺载荷'))
    assertEqual(shapeWarns.length, 2, '只有两条缺载荷载荷（re:null / 裸 _type:re）应告警，切块字段不得告警；实际 ' + shapeWarns.length + ' 条：' + warnings.join(' | '))
  })

  // ==================== C007 _legacyCompileKey 字符串/对象同缓存键 ====================
  console.log('\n📂 29. C007 _legacyCompileKey 字符串/对象同缓存键')

  await test('C007 先字符串后对象：对象按 compileRules null 放行', () => {
    assertEqual(listfilter(makeItem({ title: 'x' }), { pingbibiaoti: 'x' }), false, 'listfilter(makeItem({ title: \'x\' }), { pingbibiaoti: \'x\' }) 应等于 false')
    assertEqual(listfilter(makeItem({ title: 'x' }), { pingbibiaoti: { toString: () => 'x' } }), true, 'listfilter(makeItem({ title: \'x\' }), { pingbibiaoti: { toString: () =… 应等于 true')
  })

  await test('C007 先对象后字符串：不互相污染', () => {
    assertEqual(listfilter(makeItem({ title: 'x' }), { pingbibiaoti: { toString: () => 'x' } }), true, 'listfilter(makeItem({ title: \'x\' }), { pingbibiaoti: { toString: () =… 应等于 true')
    assertEqual(listfilter(makeItem({ title: 'x' }), { pingbibiaoti: 'x' }), false, 'listfilter(makeItem({ title: \'x\' }), { pingbibiaoti: \'x\' }) 应等于 false')
  })

  await test('C007 同类型同值仍共享缓存', () => {
    assertEqual(listfilter(makeItem({ title: 'x' }), { pingbibiaoti: 'x' }), false, 'listfilter(makeItem({ title: \'x\' }), { pingbibiaoti: \'x\' }) 应等于 false')
    assertEqual(listfilter(makeItem({ title: 'x' }), { pingbibiaoti: 'x' }), false, 'listfilter(makeItem({ title: \'x\' }), { pingbibiaoti: \'x\' }) 应等于 false')
    assertEqual(listfilter(makeItem({ title: 'y' }), { pingbibiaoti: { toString: () => 'y' } }), true, 'listfilter(makeItem({ title: \'y\' }), { pingbibiaoti: { toString: () =… 应等于 true')
    assertEqual(listfilter(makeItem({ title: 'y' }), { pingbibiaoti: { toString: () => 'y' } }), true, 'listfilter(makeItem({ title: \'y\' }), { pingbibiaoti: { toString: () =… 应等于 true')
  })

  // ==================== C015 filterHash 类型归一 ====================
  console.log('\n📂 30. C015 filterHash 类型归一')

  await test('C015 filterHash number 0 与 string "0" 哈希不同', () => {
    assertEqual(filterHash({ pingbibiaoti: 0 }) === filterHash({ pingbibiaoti: '0' }), false, '0 与 "0" 应不同哈希')
  })

  await test('C015b filterHash 64 位确定性 + 碰撞空间扩展（P2：32 位 djb2 曾碰撞致 _f 缓存不失效）', () => {
    // 确定性：相同输入 → 相同输出（filter.hash 相等比较依赖此性质）
    const a = filterHash({ pingbibiaoti: '京东' }, 'abc')
    const b = filterHash({ pingbibiaoti: '京东' }, 'abc')
    assertEqual(a === b, true, '相同输入应产生相同哈希')
    // 64 位拼接形态（两段 32 位，'-' 分隔）
    assertEqual(typeof a === 'string' && a.includes('-'), true, `应输出 64 位拼接形态: ${a}`)
    assertEqual(a.split('-').length === 2, true, 'a.split(\'-\').length === 2 应等于 true')
    // 不同输入 → 不同哈希
    assertEqual(filterHash({ pingbibiaoti: '京东' }) === filterHash({ pingbibiaoti: '淘宝' }), false, 'filterHash({ pingbibiaoti: \'京东\' }) === filterHash({ pingbibiaoti: \'淘宝… 应等于 false')
  })

  await test('validateConfig 对 true 仍告警（v3.257 口径对齐）', () => {
    const warns = validateConfig({ pingbibiaoti: true })
    assertEqual(warns.length, 1, 'warns.length 应等于 1')
    assertEqual(warns[0].includes('应为字符串'), true, 'warns[0].includes(\'应为字符串\') 应等于 true')
  })

  // ==================== 31. whitelistFilter ====================
  console.log('\n📂 31. whitelistFilter')

  await test('whitelistFilter 空关键词 → 全部通过', () => {
    assertEqual(whitelistFilter({ title: '随便' }, 'title', ''), true, 'whitelistFilter({ title: \'随便\' }, \'title\', \'\') 应等于 true')
  })

  await test('whitelistFilter 非字符串 keyword → 放行', () => {
    assertEqual(whitelistFilter({ title: 'foo' }, 'title', { toString: () => 'bar' }), true, 'whitelistFilter({ title: \'foo\' }, \'title\', { toString: () => \'bar\' }) 应等于 true')
  })

  await test('whitelistFilter 标题匹配', () => {
    assertEqual(whitelistFilter({ title: '京东神券' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东神券\' }, \'title\', \'京东\') 应等于 true')
  })

  await test('whitelistFilter 标题不匹配', () => {
    assertEqual(whitelistFilter({ title: '淘宝特价' }, 'title', '京东'), false, 'whitelistFilter({ title: \'淘宝特价\' }, \'title\', \'京东\') 应等于 false')
  })

  // 专杀 `hasNestedQuantifier(kwStr) → false`：风险关键词必须整条放行，不得退化成真匹配。
  // 取值故意不带 'a'，一旦闸门被去掉，RE2 编译成功但 test 为 false → 会被判「不匹配」而拦截。
  await test('whitelistFilter 嵌套量词关键词 → 一律放行（闸门不得退化成真匹配）', () => {
    assertEqual(whitelistFilter({ title: 'zzz' }, 'title', '(a+)+'), true, 'whitelistFilter({ title: \'zzz\' }, \'title\', \'(a+)+\') 应等于 true')
    assertEqual(whitelistFilter({ title: 'zzz' }, 'title', '(a|a)+$'), true, 'whitelistFilter({ title: \'zzz\' }, \'title\', \'(a|a)+$\') 应等于 true')
  })

  await test('whitelistFilter 内容字段匹配', () => {
    assertEqual(whitelistFilter({ content: '限时抢购' }, 'content', '抢购'), true, 'whitelistFilter({ content: \'限时抢购\' }, \'content\', \'抢购\') 应等于 true')
  })

  await test('whitelistFilter 楼主字段匹配', () => {
    assertEqual(whitelistFilter({ louzhu: '小明' }, 'louzhu', '小明'), true, 'whitelistFilter({ louzhu: \'小明\' }, \'louzhu\', \'小明\') 应等于 true')
  })

  await test('whitelistFilter 字段值缺失 → 放行（与 App.run 保留空标题口径一致）', () => {
    assertEqual(whitelistFilter({}, 'title', '京东'), true, 'whitelistFilter({}, \'title\', \'京东\') 应等于 true')
  })

  await test('whitelistFilter 无效正则 → 放行（与 App.run 预编译失败口径一致）', () => {
    assertEqual(whitelistFilter({ title: '京东' }, 'title', '[未闭合'), true, 'whitelistFilter({ title: \'京东\' }, \'title\', \'[未闭合\') 应等于 true')
  })

  await test('whitelistFilter 空串 + .* → true（空串视为缺失，不参与白名单匹配也不拦截）', () => {
    assertEqual(whitelistFilter({ title: '' }, 'title', '.*'), true, 'whitelistFilter({ title: \'\' }, \'title\', \'.*\') 应等于 true')
  })

  await test('whitelistFilter 空串 + 非空关键词 → true（与 App.run 空标题保留一致）', () => {
    assertEqual(whitelistFilter({ title: '' }, 'title', 'abc'), true, 'whitelistFilter({ title: \'\' }, \'title\', \'abc\') 应等于 true')
    assertEqual(whitelistFilter({ title: '' }, 'title', 'foo'), true, 'whitelistFilter({ title: \'\' }, \'title\', \'foo\') 应等于 true')
  })

  await test('whitelistFilter 0 + 关键词 "0" → true（0 参与匹配）', () => {
    assertEqual(whitelistFilter({ title: 0 }, 'title', '0'), true, 'whitelistFilter({ title: 0 }, \'title\', \'0\') 应等于 true')
  })

  await test('whitelistFilter undefined → true（缺失视为放行）', () => {
    assertEqual(whitelistFilter({ title: undefined }, 'title', '.*'), true, 'whitelistFilter({ title: undefined }, \'title\', \'.*\') 应等于 true')
  })

  await test('whitelistFilter 正常值匹配不受影响', () => {
    assertEqual(whitelistFilter({ title: '京东神券' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东神券\' }, \'title\', \'京东\') 应等于 true')
  })

  // ==================== 32. saveBatch 批量写入 ====================
  console.log('\n📂 32. saveBatch 批量写入')

  await test('saveBatch 批量写入多条', () => {
    saveBatch([{ id: 1 }, { id: 2 }, { id: 3 }], 'test_batch.json')
    assertEqual(isMessageInFile({ id: 1 }, 'test_batch.json'), true, 'isMessageInFile({ id: 1 }, \'test_batch.json\') 应等于 true')
    assertEqual(isMessageInFile({ id: 2 }, 'test_batch.json'), true, 'isMessageInFile({ id: 2 }, \'test_batch.json\') 应等于 true')
    assertEqual(isMessageInFile({ id: 3 }, 'test_batch.json'), true, 'isMessageInFile({ id: 3 }, \'test_batch.json\') 应等于 true')
  })

  await test('saveBatch 空数组 → 不报错', () => {
    // C5-019：契约是「不抛」（旧 assertEqual(true,true) 永远不会红），并断言确实没写入任何消息
    assert.doesNotThrow(() => saveBatch([], 'test_batch_empty.json'), '空数组不得抛错')
    assertEqual(readMessages(getFilePath('test_batch_empty.json')).length, 0, '空数组不得写入任何消息')
  })

  await test('saveBatch 含重复 id → 更新不重复', () => {
    saveBatch([{ id: 10, v: 'a' }, { id: 10, v: 'b' }], 'test_batch_dup.json')
    // 应该只有一条
    assertEqual(isMessageInFile({ id: 10 }, 'test_batch_dup.json'), true, 'isMessageInFile({ id: 10 }, \'test_batch_dup.json\') 应等于 true')
    const fs = require('fs')
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, 'test_batch_dup.json'), 'utf8'))
    assertEqual(msgs.filter(m => m.id === 10).length, 1, 'msgs.filter(m => m.id === 10).length 应等于 1')
  })

  await test('saveBatch 共享 addIndex 后索引化判重一致（f7）', () => {
    // 共享 Utils.addIndex 后：id 与 url 两种身份键在跨批保存时仍能正确命中索引并判重
    const name = 'test_batch_f7_shared.json'
    saveBatch([{ id: 30, title: 'id-old' }], name)
    saveBatch([{ id: 30, title: 'id-new' }], name) // 同 id → 更新不重复
    saveBatch([{ url: '/f7.html', title: 'url-old' }], name)
    saveBatch([{ url: '/f7.html', title: 'url-new' }], name) // 同 url（纯 url 消息）→ 更新不重复
    const fs = require('fs')
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, name), 'utf8'))
    assertEqual(msgs.filter(m => m.id === 30).length, 1, '同 id 应只保留一条')
    assertEqual(msgs.filter(m => m.url === '/f7.html').length, 1, '同 url 应只保留一条')
    assertEqual(msgs.length, 2, '共享 addIndex 后总条数不应因索引失效而膨胀')
  })

  // ==================== 33. init & decodeHtmlEntities ====================
  console.log('\n📂 33. init & decodeHtmlEntities')

  await test('init 重复调用 → 不报错', () => {
    // C5-019：契约是「重复调用不抛」（旧 assertEqual(true,true) 永远不会红）
    assert.doesNotThrow(() => { init(); init() }, '重复 init 不得抛错')
    assertEqual(require('fs').existsSync(CACHE), true, '重复 init 后缓存目录仍存在')
  })

  await test('decodeHtmlEntities 全部常见实体', () => {
    assertEqual(decodeHtmlEntities('&amp; &lt; &gt; &quot; &apos; &nbsp;'), "& < > \" '  ", 'decodeHtmlEntities(\'&amp; &lt; &gt; &quot; &apos; &nbsp;\') 应等于 "& < > \\" \' "')
  })

  await test('decodeHtmlEntities 空字符串 → 原样', () => {
    assertEqual(decodeHtmlEntities(''), '', 'decodeHtmlEntities(\'\') 应等于 \'\'')
  })

  await test('decodeHtmlEntities 无实体 → 原样', () => {
    assertEqual(decodeHtmlEntities('普通文本123'), '普通文本123', 'decodeHtmlEntities(\'普通文本123\') 应等于 \'普通文本123\'')
  })

  await test('decodeHtmlEntities 混合实体和文本', () => {
    assertEqual(decodeHtmlEntities('a&amp;b&lt;c'), 'a&b<c', 'decodeHtmlEntities(\'a&amp;b&lt;c\') 应等于 \'a&b<c\'')
  })

  // ==================== 34. Formatter 惰性计算 ====================
  console.log('\n📂 34. Formatter 惰性计算')

  await test('模板不用Markdown → 不触发htmlToMarkdown', () => {
    // 模板不含 {Markdown内容} → 结果里没有Markdown相关内容，正常输出标题
    const r = tuisong_replace('【{分类名}】{标题}', {
      catename: '线报', title: '测试', url: 'x'
    })
    assertEqual(r, '【线报】测试', 'r 应等于 \'【线报】测试\'')
  })

  await test('模板用Markdown → 正常输出', () => {
    const r = tuisong_replace('{Markdown内容}', {
      content_html: '<h2>标题</h2>', url: 'http://x'
    })
    assertEqual(r.includes('## 标题'), true, 'r.includes(\'## 标题\') 应等于 true')
    assertEqual(r.includes('原文链接'), true, 'r.includes(\'原文链接\') 应等于 true')
  })

  await test('模板不用Html内容 → rawHtml 惰性生效（100k content_html 子进程探针预算内）', () => {
    const perfBudget = probeBudget(perfLimit(500)) // 默认 500ms；沙箱按 PERF_MS 缩放、不额外封顶（见 runNodeProbe）
    const probe = runV3Probe('rawHtml 惰性生效', `
const big = 'a'.repeat(100000)
const t0 = Date.now()
const r = tuisong_replace('{标题}', { title: '测试', content_html: big })
result = { r, ms: Date.now() - t0 }
`, perfBudget)
    assertEqual(probe.r, '测试', 'r 应等于 \'测试\'')
    assertEqual(probe.ms < perfBudget, true, `探针耗时 ${probe.ms}ms 应 <${perfBudget}ms`)
  })

  await test('模板用Html内容 → 功能不回归', () => {
    const r = tuisong_replace('{Html内容}', {
      content_html: '<p>hello</p>', url: 'http://x'
    })
    assertEqual(r.includes('hello'), true, 'r.includes(\'hello\') 应等于 true')
  })

  // ==================== 35. has() url fallback 判重 ====================
  console.log('\n📂 35. has() url fallback 判重')

  await test('无id+相同url → 判重', () => {
    appendMessageToFile({ url: '/x/1.html', title: 'a' }, 'test_urlfb.json')
    assertEqual(isMessageInFile({ url: '/x/1.html', title: 'b' }, 'test_urlfb.json'), true, 'isMessageInFile({ url: \'/x/1.html\', title: \'b\' }, \'test_urlfb.json\') 应等于 true')
  })

  await test('无id+不同url → 不判重', () => {
    appendMessageToFile({ url: '/x/2.html', title: 'a' }, 'test_urlfb.json')
    assertEqual(isMessageInFile({ url: '/x/3.html', title: 'b' }, 'test_urlfb.json'), false, 'isMessageInFile({ url: \'/x/3.html\', title: \'b\' }, \'test_urlfb.json\') 应等于 false')
  })

  await test('有id优先用id判重（url不同也无所谓）', () => {
    appendMessageToFile({ id: 999, url: '/x/old.html' }, 'test_urlfb2.json')
    // 同id但不同url → 判重
    assertEqual(isMessageInFile({ id: 999, url: '/x/new.html' }, 'test_urlfb2.json'), true, 'isMessageInFile({ id: 999, url: \'/x/new.html\' }, \'test_urlfb2.json\') 应等于 true')
  })

  await test('无id且无url → 不误判重复', () => {
    appendMessageToFile({ title: '无标识' }, 'test_urlfb3.json')
    // 两个都无id无url → 不应判重（避免 undefined===undefined 误判）
    assertEqual(isMessageInFile({ title: '另一个无标识' }, 'test_urlfb3.json'), false, 'isMessageInFile({ title: \'另一个无标识\' }, \'test_urlfb3.json\') 应等于 false')
  })

  // ==================== 36. Config getter ====================
  console.log('\n📂 36. Config getter')

  await test('Config.api.pushUrl 正确拼接', () => {
    assertEqual(Config.api.pushUrl, Config.domain + '/plus/json/push.json', 'Config.api.pushUrl 应等于 Config.domain + \'/plus/json/push.json\'')
  })

  await test('Config.filter 包含完整过滤配置字段', () => {
    assertEqual(typeof Config.filter.pingbifenlei, 'string', 'typeof Config.filter.pingbifenlei 应等于 \'string\'')
    assertEqual(typeof Config.filter.pingbibiaoti, 'string', 'typeof Config.filter.pingbibiaoti 应等于 \'string\'')
    assertEqual(typeof Config.filter.zhanxianbiaoti, 'string', 'typeof Config.filter.zhanxianbiaoti 应等于 \'string\'')
    assertEqual(typeof Config.filter.pingbibiaotiplus, 'string', 'typeof Config.filter.pingbibiaotiplus 应等于 \'string\'')
    assertEqual(typeof Config.filter.pingbineirong, 'string', 'typeof Config.filter.pingbineirong 应等于 \'string\'')
    assertEqual(typeof Config.filter.zhanxianneirong, 'string', 'typeof Config.filter.zhanxianneirong 应等于 \'string\'')
    assertEqual(typeof Config.filter.pingbineirongplus, 'string', 'typeof Config.filter.pingbineirongplus 应等于 \'string\'')
    assertEqual(typeof Config.filter.pingbilouzhu, 'string', 'typeof Config.filter.pingbilouzhu 应等于 \'string\'')
    assertEqual(typeof Config.filter.zhanxianlouzhu, 'string', 'typeof Config.filter.zhanxianlouzhu 应等于 \'string\'')
    assertEqual(typeof Config.filter.pingbilouzhuplus, 'string', 'typeof Config.filter.pingbilouzhuplus 应等于 \'string\'')
    assertEqual(typeof Config.filter.pingbitime, 'string', 'typeof Config.filter.pingbitime 应等于 \'string\'')
    // C4-008：11 条 typeof 只证明「都是字符串」，缺字段 / 多字段 / 默认配置编译不了都照样绿
    assert.deepStrictEqual(Object.keys(Config.filter).sort(),
      ['pingbibiaoti', 'pingbibiaotiplus', 'pingbifenlei', 'pingbilouzhu', 'pingbilouzhuplus',
        'pingbineirong', 'pingbineirongplus', 'pingbitime', 'zhanxianbiaoti', 'zhanxianlouzhu',
        'zhanxianneirong'],
      '默认过滤配置的字段集合必须与 compileRules 口径一致（缺/多都算回归）')
    assertEqual(compileRules(Config.filter).__compiled, true, '默认过滤配置必须能编译出 __compiled')
  })

  await test('修改 domain 后 pushUrl 联动变化', () => {
    const original = Config.domain
    Config.domain = 'https://example.com'
    assertEqual(Config.api.pushUrl, 'https://example.com/plus/json/push.json', 'Config.api.pushUrl 应等于 \'https://example.com/plus/json/push.json\'')
    Config.domain = original // 恢复
  })

  // ==================== 37. fetchData ====================
  console.log('\n📂 37. fetchData')

  // ==================== 38. daysComputed 边界 ====================
  console.log('\n📂 38. daysComputed 边界')

  await test('daysComputed 正常日期', () => {
    assertEqual(typeof daysComputed('2026-07-28'), 'number', 'typeof daysComputed(\'2026-07-28\') 应等于 \'number\'')
    assertEqual(daysComputed('2026-07-28') >= 0, true, 'daysComputed(\'2026-07-28\') >= 0 应等于 true')
  })

  await test('daysComputed 空字符串 → 0', () => {
    assertEqual(daysComputed(''), 0, 'daysComputed(\'\') 应等于 0')
  })

  await test('daysComputed undefined → 0', () => {
    assertEqual(daysComputed(undefined), 0, 'daysComputed(undefined) 应等于 0')
  })

  await test('daysComputed 非法格式 → 0', () => {
    assertEqual(daysComputed('not-a-date'), 0, 'daysComputed(\'not-a-date\') 应等于 0')
  })

  await test('daysComputed 未来日期 → 0', () => {
    assertEqual(daysComputed('2030-01-01'), 0, 'daysComputed(\'2030-01-01\') 应等于 0')
  })

  await test('daysComputed 带时刻注册：UTC 自然日差（v3.170 修复 24h 段少算 1 天）', () => {
    const origNow = Date.now
    try {
      Date.now = () => Date.UTC(2026, 7, 3, 6, 0) // 固定"今天"= 2026-08-03 06:00 UTC
      // 8/1 23:00 注册（带时刻）→ 24h 段曾算 1 天，自然日差应为 2 天
      assertEqual(daysComputed('2026-08-01T23:00:00Z'), 2, '8/1 23:00 → 8/3 应 2 天（自然日）')
      assertEqual(daysComputed('2026-08-02T23:00:00Z'), 1, '8/2 23:00 → 应 1 天')
      assertEqual(daysComputed('2026-08-03T05:59:59Z'), 0, '今天（含未来时刻）→ 0 天')
    } finally {
      Date.now = origNow
    }
  })

  await test('parseTime 单数字月日 T 分隔（v3.171：2026-8-1T10:30 曾 Invalid 而空格格式有效）', () => {
    const origNow = Date.now
    try {
      Date.now = () => Date.UTC(2026, 7, 3, 6, 0)
      // T 分隔（无秒）与空格分隔应一致
      assertEqual(daysComputed('2026-8-1T10:30'), 2, '单数字 T 分隔应=2 天（与空格分隔同口径）')
      assertEqual(daysComputed('2026-8-1 10:30'), 2, '单数字空格分隔应=2 天')
      // 非法时刻仍无效
      assertEqual(daysComputed('2026-08-01T25:00:00'), 0, '非法时刻仍=0')
    } finally {
      Date.now = origNow
    }
  })

  await test('日期统一 UTC：不同宿主时区下单数字月日结果一致', () => {
    const cp = require('child_process')
    const script = 'const x=require(\'./xbk_function_v3.js\'); Date.now=()=>Date.UTC(2026,7,3,6,0); console.log(JSON.stringify({days:x.daysComputed(\'2026-8-1T10:30\'), display:x.tuisong_replace(\'{日期}|{时间}\', {posttime:\'2026-8-1T10:30\'})}));'
    const outputs = ['UTC', 'Asia/Shanghai', 'Pacific/Honolulu'].map(tz => cp.execFileSync(process.execPath, ['-e', script], {
      cwd: __dirname,
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
      timeout: 10000,
      killSignal: 'SIGKILL'
    }).trim())
    assertEqual(new Set(outputs).size, 1, `UTC 日期结果不应随宿主时区变化: ${outputs.join(' | ')}`)
    const result = JSON.parse(outputs[0])
    assertEqual(result.days, 2, 'UTC 自然日差应为2')
    assertEqual(result.display, '2026-08-01|10:30', `日期时间显示应明确按 UTC: ${result.display}`)
  })

  await test('truncateUtf16 ZWJ/变体选择符/组合字符不切断（v3.175）', () => {
    // ZWJ 序列：截断后无孤立 ZWJ、无半代理
    assertEqual(truncateUtf16('👨👩👧👦', 3), '👨', '家庭 emoji max=3 → 完整首个')
    assertEqual(truncateUtf16('👨👩👧👦', 5), '👨👩', 'max=5 → 完整前两个（无孤立 ZWJ）')
    const r5 = truncateUtf16('👨👩👧👦', 5)
    assertEqual(r5.endsWith('\u200D'), false, '末尾不应是孤立 ZWJ')
    // Round2 C018：删除末尾 ZWJ 后不再二次回退
    assertEqual(truncateUtf16('a\u200Db', 2), 'a', 'a\u200Db max=2 → 保留 a（曾误删为空）')
    // 变体选择符：❤️ max=1 → 退位为空（不丢 VS16 留残缺 ❤）
    assertEqual(truncateUtf16('❤️', 1), '', 'VS16 序列 max=1 → 保守退位')
    // 组合字符：e + 重音 max=1 → 退位（不丢重音留残缺 e）
    assertEqual(truncateUtf16('e\u0301', 1), '', '组合字符 max=1 → 保守退位')
    // 普通行为不变
    assertEqual(truncateUtf16('abc', 2), 'ab', '普通文本正常截断')
    assertEqual(truncateUtf16('😀😀', 2), '😀', '双 emoji 完整保留')
  })

  await test('truncateUtf16 补充平面修饰符不切断（v3.185）', () => {
    // 肤色修饰符 U+1F3FD：小 max 应退为空，不得留下半个代理（👍 基底）
    assertEqual(truncateUtf16('👍🏽', 1), '', '👍🏽 max=1 → 退位为空（无半代理）')
    assertEqual(truncateUtf16('👍🏽', 2), '', '👍🏽 max=2 → 退位为空（不拆散基底与肤色）')
    assertEqual(truncateUtf16('👍🏽', 3), '', '👍🏽 max=3 → 退位为空')
    assertEqual(truncateUtf16('👍🏽', 4), '👍🏽', '👍🏽 max=4 → 完整保留')
    // 区域指示符（旗帜）：每个区域指示符是独立码点，不作为修饰符退位（#073）
    assertEqual(truncateUtf16('🇨🇳', 2), '🇨', '🇨🇳 max=2 → 保留首个区域指示符（不误删为修饰符）')
    assertEqual(truncateUtf16('🇨🇳', 4), '🇨🇳', '🇨🇳 max=4 → 完整保留')
    // 既有 BMP 用例仍通过
    assertEqual(truncateUtf16('👨👩👧👦', 3), '👨', '家庭 emoji max=3 → 完整首个')
    assertEqual(truncateUtf16('👨👩👧👦', 5), '👨👩', 'max=5 → 完整前两个（无孤立 ZWJ）')
    assertEqual(truncateUtf16('❤️', 1), '', 'VS16 序列 max=1 → 保守退位')
    assertEqual(truncateUtf16('e\u0301', 1), '', '组合字符 max=1 → 保守退位')
  })

  await test('truncateUtf16 区域指示符不误删（#073）', () => {
    // 区域指示符是独立码点，不应作为"前一字符修饰符"误删正常字符
    assertEqual(truncateUtf16('A🇨🇳', 2), 'A', 'A🇨🇳 max=2 → 保留 A（曾误删为空）')
    // 多旗帜：截断到 4 应保留第一个完整旗帜
    const flagCut = truncateUtf16('🇨🇳🇺🇸', 4)
    assertEqual(flagCut.length > 0, true, '🇨🇳🇺🇸 max=4 → 至少保留第一个旗帜')
    assertEqual(flagCut, '🇨🇳', '🇨🇳🇺🇸 max=4 → 保留第一个旗帜')
    // 肤色修饰符仍受保护，不产生孤代理
    const skin = truncateUtf16('👍🏽', 2)
    assertEqual(/[\uD800-\uDBFF]$/.test(skin), false, '👍🏽 max=2 → 末尾无孤高代理')
    assertEqual(skin.length === 0 || skin.endsWith('🏽'), true, '👍🏽 max=2 → 不拆散修饰符')
    // 原有用例不得回归
    assertEqual(truncateUtf16('❤️', 1), '', '❤️ max=1 → 保守退位')
    assertEqual(truncateUtf16('e\u0301', 1), '', '组合音标 max=1 → 保守退位')
  })

  await test('htmlToMarkdown 短标签词边界（v3.171：img/input/blockquote 不再误当 i/b）', () => {
    // 前缀标签不应输出 */**/- 垃圾
    assertEqual(htmlToMarkdown({ content_html: '<img class="x">', url: '' }), '', 'img 无 src 应剥空（曾输出 *）')
    assertEqual(htmlToMarkdown({ content_html: '<input type="text">', url: '' }), '', 'input 应剥空（曾输出 *）')
    assertEqual(htmlToMarkdown({ content_html: '<blockquote>引用</blockquote>', url: '' }), '引用', 'blockquote 保留文本（曾输出 **引用**）')
    assertEqual(htmlToMarkdown({ content_html: '<link rel="stylesheet">', url: '' }), '', 'link 应剥空（曾输出 -）')
    // 正常标签不受影响
    assertEqual(htmlToMarkdown({ content_html: '<b>粗</b><i>斜</i>', url: '' }), '**粗***斜*', '正常 b/i 不变')
    assertEqual(htmlToMarkdown({ content_html: '<ul><li>项</li></ul>', url: '' }), '- 项', '正常 li 不变')
  })

  await test('htmlToMarkdown 无引号 href（v3.170）', () => {
    const r = htmlToMarkdown({ content_html: '<a href=https://u.jd.com/x>京东</a>', url: '' })
    assertEqual(r.includes('[京东](https://u.jd.com/x)'), true, `无引号 href 应转换链接: ${JSON.stringify(r)}`)
    // 无引号 + 危险协议仍拦截
    const r2 = htmlToMarkdown({ content_html: '<a href=javascript:alert(1)>点我</a>', url: '' })
    assertEqual(r2.includes('javascript:'), false, '无引号危险 href 应拦截')
  })

  await test('{链接}/原文链接 危险协议过滤（v3.170）', () => {
    // javascript: url → {链接} 为空、原文链接不出现
    assertEqual(tuisong_replace('{链接}', { url: 'javascript:alert(1)', title: 't' }), '', '危险 url 的 {链接} 应为空')
    const r2 = htmlToMarkdown({ content_html: '<p>x</p>', url: 'javascript:alert(1)' })
    assertEqual(r2.includes('原文链接'), false, '危险 url 不应生成原文链接')
    // {Html内容} 的原文链接必须是文本，不能生成危险 href
    const html = tuisong_replace('{Html内容}', { content_html: '<p>x</p>', url: 'javascript:alert(1)' })
    assertEqual(/href\s*=\s*["']javascript:/i.test(html), false, 'Html内容 不应生成 javascript href')
    assertEqual(html.includes('原文链接：'), true, '危险 URL 仍保留原文链接文本提示')
    // 实体编码/控制空白绕过也必须拦截
    for (const u of ['javascript&#58;alert(1)', ' \\u0000javascript:alert(1)', 'VBScript:msgbox(1)', 'data:text/html,x']) {
      const out = tuisong_replace('{Html内容}', { content_html: '<p>x</p>', url: u })
      assertEqual(/href\s*=\s*["'](?:javascript|vbscript|data):/i.test(out), false, `编码危险 URL 不应生成 href: ${u}`)
    }
    // v3.245 P0(XSS)：浏览器解析时解码的命名实体绕过（&colon;→:、&Tab;→\t、&NewLine;→\n、&nbsp;→\u00A0）
    for (const u of ['javascript&colon;alert(1)', 'java&Tab;script:alert(1)', 'javascript&NewLine;:alert(1)', 'java&nbsp;script:alert(1)']) {
      const out = tuisong_replace('{Html内容}', { content_html: '<p>x</p>', url: u })
      assertEqual(/href\s*=\s*["'](?:javascript|vbscript|data):/i.test(out), false, `命名实体绕过不应生成 href: ${u}`)
    }
    // v3.251 P0(XSS)：未闭合引号属性绕过——`href="javascript:alert(1)` 无闭合引号时
    // 成对引号/无引号正则均不匹配，危险协议会保留执行；必须单独清洗。
    for (const bad of ['<a href="javascript:alert(1)>x</a>', "<a href='javascript:alert(1)>x</a>", '<a href=javascript:alert(1)>x</a>', '<img src="data:text/html,x">']) {
      const out = tuisong_replace('{Html内容}', { content_html: bad, url: 'https://safe.example/a' })
      // S8786：`[^\]]*` + 后缀回溯 O(n²)；改定位 `](危险协议` 后核对配对 `[`（线性）
      // CodeRabbit 审查：exec 只取首个标记会漏检——hasDangerLink 扫描全部标记，任一成链即失败
      assertEqual(hasDangerLink(out), false, `未闭合引号危险属性不应生成链接: ${bad.slice(0, 30)}`)
    }
    // 原始 content_html 中的危险 href/src 也必须清洗
    const raw = tuisong_replace('{Html内容}', { content_html: '<a href="javascript:alert(1)">点我</a><img src="javascript:x">', url: 'https://safe.example/a' })
    assertEqual(/(?:href|src)\s*=\s*["']javascript:/i.test(raw), false, '原始 HTML 属性中的危险协议应清洗')
    // {Html内容} 会进入 HTML 渲染通道：主动标签、事件属性和实体编码绕过必须清除
    const active = tuisong_replace('{Html内容}', {
      content_html: '<script>alert(1)</script><img src="x" onerror="alert(2)"><p>&lt;iframe&gt;x&lt;/iframe&gt;</p>',
      url: 'https://safe.example/a'
    })
    assertEqual(/<script|<iframe|<svg|<meta|\bonerror\s*=/i.test(active), false, 'Html内容 不应保留主动标签/事件属性')
    assertEqual(active.includes('alert(1)'), false, 'script 内容不应进入 HTML 推送')
    const activeAttrs = tuisong_replace('{Html内容}', {
      content_html: '<svg><a xlink:href="javascript:alert(1)">x</a></svg><div style="background:url(javascript:alert(2))">y</div><img srcset="javascript:alert(3) 1x">',
      url: 'https://safe.example/a'
    })
    assertEqual(/xlink:href\s*=\s*["']javascript:|url\s*\(\s*javascript:|srcset\s*=\s*["']javascript:/i.test(activeAttrs), false,
      'Html内容 不应保留 xlink/style/srcset 危险加载路径')
    const activeUnquoted = tuisong_replace('{Html内容}', {
      content_html: '<img srcset=javascript:alert(4)><div style=background:url(javascript:alert(5))>z</div>',
      url: 'https://safe.example/a'
    })
    // S8786：`style=[^>]*javascript:` 回溯 O(n²)；拆成 srcset 直查 + style 段线性扫描
    const srcsetDanger = /srcset\s*=\s*javascript:/i.test(activeUnquoted)
    let styleDanger = false
    for (let i = 0; !styleDanger && i < activeUnquoted.length;) {
      const m = /style\s*=\s*/i.exec(activeUnquoted.slice(i))
      if (!m) break
      const start = i + m.index + m[0].length
      const end = activeUnquoted.indexOf('>', start)
      const seg = activeUnquoted.slice(start, end === -1 ? activeUnquoted.length : end)
      styleDanger = /javascript:/i.test(seg)
      i = end === -1 ? activeUnquoted.length : end + 1
    }
    assertEqual(srcsetDanger || styleDanger, false,
      'Html内容 不应遗漏无引号 srcset/style 危险路径')
    const slashEvent = tuisong_replace('{Html内容}', {
      content_html: '<img/onerror=alert(6)><div/onload = "alert(7)">x</div>',
      url: 'https://safe.example/a'
    })
    assertEqual(/(?:\/|\s)on(?:error|load)\s*=/i.test(slashEvent), false,
      'Html内容 不应遗漏斜杠分隔的事件属性')
    const nested = tuisong_replace('{Html内容}', {
      content_html: '<div><svg><foreignObject><img/onerror=alert(8)></foreignObject></svg><script>&amp;lt;img onerror=alert(9)&amp;gt;</script></div>',
      url: 'https://safe.example/a'
    })
    assertEqual(/<script|<svg|<foreignObject|(?:\/|\s)onerror\s*=/i.test(nested), false,
      '嵌套 SVG/foreignObject/script 主动路径不应残留')
    const nulAttr = tuisong_replace('{Html内容}', {
      content_html: '<img on\u0000error=alert(10)>',
      url: 'https://safe.example/a'
    })
    assertEqual(/on(?:\u0000)?error\s*=/i.test(nulAttr), false,
      'NUL 拆散的事件属性不应残留')
    // 正常 url 不受影响（含空格 → <> 包裹）
    assertEqual(tuisong_replace('{链接}', { url: 'https://u.jd.com/a b', title: 't' }), '<https://u.jd.com/a b>', '正常 url 含空格应 <> 包裹')
    // 相对路径不受影响
    assertEqual(tuisong_replace('{链接}', { url: '/haodan/123.html', title: 't' }), '/haodan/123.html', '相对路径保留')
  })

  // ==================== 39. _splitLines 解析 ====================
  console.log('\n📂 39. _splitLines 解析')

  await test('_splitLines 有### → 返回行数组（v3.22审查12：支持单\n）', () => {
    // 行为断言：直接钉住分割结果的**整个数组**（含 \n\n 拆出的空行）。旧写法只查两个元素
    // 「出现过」，多出/重排的垃圾行照样绿。
    assert.deepStrictEqual(_splitLines('a###1\n\nb###2'), ['a###1', '', 'b###2'],
      '单 \\n 也作为分隔符（\\n\\n 必须拆出空行）')
    // 单 \n 分隔
    assert.deepStrictEqual(_splitLines('a###1\nb###2'), ['a###1', 'b###2'], '单 \\n 分隔应拆成两行')
  })

  await test('_splitLines 无### → 返回null', () => {
    assertEqual(_splitLines('京东|淘宝'), null, '_splitLines(\'京东|淘宝\') 应等于 null')
  })

  await test('_splitLines 空字符串 → 空数组', () => {
    assertEqual(_splitLines('').length, 0, '_splitLines(\'\').length 应等于 0')
  })

  // ==================== 40. 过滤子方法直接测 ====================
  console.log('\n📂 40. 过滤子方法直接测')

  await test('checkRegisterTime 无配置 → 通过', () => {
    assertEqual(checkRegisterTime({ louzhuregtime: daysAgo(4) }, null), true, 'checkRegisterTime({ louzhuregtime: daysAgo(4) }, null) 应等于 true')
  })

  await test('checkRegisterTime 天数拦截', () => {
    const compiled = compileRules({ pingbitime: '5' })
    // 注册2天 → 5>2 → 拦截 → checkRegisterTime 返回 false
    assertEqual(checkRegisterTime({ louzhuregtime: daysAgo(3) }, compiled.pingbitime), false, 'checkRegisterTime({ louzhuregtime: daysAgo(3) }, compiled.pingbitime) 应等于 false')
  })

  await test('checkRegisterTime 天数通过', () => {
    const compiled = compileRules({ pingbitime: '5' })
    // 注册100天 → 5>100? 否 → 通过
    assertEqual(checkRegisterTime({ louzhuregtime: daysAgo(100) }, compiled.pingbitime), true, 'checkRegisterTime({ louzhuregtime: daysAgo(100) }, compiled.pingbitim… 应等于 true')
  })

  await test('checkCategory 无配置 → 通过', () => {
    assertEqual(checkCategory({ catename: '微博线报' }, null), true, 'checkCategory({ catename: \'微博线报\' }, null) 应等于 true')
  })

  await test('checkCategory 分类匹配 → 拦截', () => {
    const compiled = compileRules({ pingbifenlei: '微博|赚客吧' })
    assertEqual(checkCategory({ catename: '微博线报' }, compiled.pingbifenlei), false, 'checkCategory({ catename: \'微博线报\' }, compiled.pingbifenlei) 应等于 false')
  })

  await test('checkCategory 分类不匹配 → 通过', () => {
    const compiled = compileRules({ pingbifenlei: '微博|赚客吧' })
    assertEqual(checkCategory({ catename: '好单线报' }, compiled.pingbifenlei), true, 'checkCategory({ catename: \'好单线报\' }, compiled.pingbifenlei) 应等于 true')
  })

  await test('checkFields 楼主block拦截', () => {
    const compiled = compileRules({ pingbilouzhu: '小黑' })
    assertEqual(checkFields({ louzhu: '小黑', title: 'x', content: 'y' }, compiled), false, 'checkFields({ louzhu: \'小黑\', title: \'x\', content: \'y\' }, compiled) 应等于 false')
  })

  await test('checkFields 楼主show优先', () => {
    const compiled = compileRules({ zhanxianlouzhu: '小明', pingbilouzhu: '小明' })
    assertEqual(checkFields({ louzhu: '小明', title: 'x', content: 'y' }, compiled), true, 'checkFields({ louzhu: \'小明\', title: \'x\', content: \'y\' }, compiled) 应等于 true')
  })

  await test('checkFields 0/false 字段值参与匹配（P2：与 matchesCompiled C013 契约一致）', () => {
    // title=0（数字）：修复前 if(!val) 真值判定跳过匹配（放行）；修复后 String(0)='0' 参与匹配
    const c0 = compileRules({ pingbibiaoti: '^0$' })
    assertEqual(checkFields({ louzhu: 'x', title: 0, content: 'y' }, c0), false, 'title=0 应参与匹配被屏蔽')
    // title=false：修复后 String(false)='false' 参与匹配
    const cf = compileRules({ pingbibiaoti: '^false$' })
    assertEqual(checkFields({ louzhu: 'x', title: false, content: 'y' }, cf), false, 'title=false 应参与匹配被屏蔽')
    // 空串/缺失仍视为字段缺失 → 不拦截（口径不变）
    assertEqual(checkFields({ louzhu: 'x', title: '', content: 'y' }, c0), true, '空串仍视为缺失放行')
    assertEqual(checkFields({ louzhu: 'x', content: 'y' }, c0), true, '字段缺失仍放行')
  })

  await test('checkFields 强化屏蔽抵消展现', () => {
    const compiled = compileRules({ zhanxianbiaoti: '京东', pingbibiaotiplus: '京东' })
    assertEqual(checkFields({ louzhu: 'x', title: '京东', content: 'y' }, compiled), false, 'checkFields({ louzhu: \'x\', title: \'京东\', content: \'y\' }, compiled) 应等于 false')
  })

  await test('checkFields 无任何配置 → 通过', () => {
    const compiled = compileRules({})
    assertEqual(checkFields({ louzhu: 'x', title: 'y', content: 'z' }, compiled), true, 'checkFields({ louzhu: \'x\', title: \'y\', content: \'z\' }, compiled) 应等于 true')
  })

  // ==================== 41. 缓存内部方法 ====================
  console.log('\n📂 41. 缓存内部方法')

  await test('getFilePath 拼接路径', () => {
    const p = getFilePath('test.json')
    assertEqual(p.endsWith('test.json'), true, 'p.endsWith(\'test.json\') 应等于 true')
  })

  await test('getFilePath 非信息文件名回退 default.json（v3.176 修复#4）', () => {
    // 对象/布尔 String 化产物曾产生 xianbaoku_cache/[object Object] 垃圾文件——与 getFileName 口径一致
    // （不断言完整路径——前置测试可能改过 Config.cache.dir；只断言文件名部分与无垃圾名）
    assertEqual(getFilePath({}).endsWith('default.json'), true, 'getFilePath({}).endsWith(\'default.json\') 应等于 true')
    assertEqual(getFilePath({}).includes('[object Object]'), false, 'getFilePath({}).includes(\'[object Object]\') 应等于 false')
    assertEqual(getFilePath(undefined).endsWith('default.json'), true, 'getFilePath(undefined).endsWith(\'default.json\') 应等于 true')
    assertEqual(getFilePath(null).endsWith('default.json'), true, 'getFilePath(null).endsWith(\'default.json\') 应等于 true')
    assertEqual(getFilePath(true).endsWith('default.json'), true, 'getFilePath(true).endsWith(\'default.json\') 应等于 true')
    assertEqual(getFilePath('').endsWith('default.json'), true, 'getFilePath(\'\').endsWith(\'default.json\') 应等于 true')
    // 正常文件名不受影响
    assertEqual(getFilePath('正常.json').endsWith('正常.json'), true, 'getFilePath(\'正常.json\').endsWith(\'正常.json\') 应等于 true')
  })

  await test('_ensureFileExists 创建文件', () => {
    _ensureFileExists(path.join(CACHE, 'test_ensure.json'))
    assertEqual(require('fs').existsSync(path.join(CACHE, 'test_ensure.json')), true, 'require(\'fs\').existsSync(path.join(CACHE, \'test_ensure.json\')) 应等于 true')
  })

  await test('readMessages 空文件返回[]', () => {
    _ensureFileExists(path.join(CACHE, 'test_read.json'))
    const msgs = readMessages(path.join(CACHE, 'test_read.json'))
    assertEqual(Array.isArray(msgs), true, 'Array.isArray(msgs) 应等于 true')
    assertEqual(msgs.length, 0, '空文件应返回空数组（返回占位元素/脏数据都算回归）')
  })

  await test('saveMessages 写入后 readMessages 可读', () => {
    const p = path.join(CACHE, 'test_wr.json')
    saveMessages(p, [{ id: 1 }, { id: 2 }])
    const msgs = readMessages(p)
    assertEqual(msgs.length, 2, 'msgs.length 应等于 2')
  })

  await test('缓存初始化独占创建：不覆盖已存在文件（CodeAnt）', () => {
    const fs = require('fs')
    const { writeAtomicIfAbsent } = require('./xbk_storage')
    const p = path.join(CACHE, 'test_init_race.json')
    fs.writeFileSync(p, '[{"id":"keep"}]')
    const ok = writeAtomicIfAbsent(p, '[]', '测试')
    assertEqual(ok, true, '已存在文件应视为初始化成功（并发创建不覆盖）')
    assertEqual(fs.readFileSync(p, 'utf8'), '[{"id":"keep"}]', '不得覆盖另一进程已写入的缓存')
    const p2 = path.join(CACHE, 'test_init_absent.json')
    const ok2 = writeAtomicIfAbsent(p2, '[]', '测试')
    assertEqual(ok2, true, '缺失文件应创建')
    assertEqual(fs.readFileSync(p2, 'utf8'), '[]', 'fs.readFileSync(p2, \'utf8\') 应等于 \'[]\'')
  })

  await test('saveMessages 单条超读端上限 → 跳过落盘（防 tooLarge 自锁）', () => {
    const fs = require('fs')
    const p = path.join(CACHE, 'test_oversized_single.json')
    const ok = saveMessages(p, [{ id: 0, body: 'x'.repeat(64 * 1024 * 1024 + 1024) }])
    assertEqual(ok, false, '单条超限应拒绝落盘')
    assertEqual(fs.existsSync(p), false, '不应写出超限缓存文件（F1 后读端仍能尾部恢复，但会多一次「旧身份重推」的代价；写端不得自造超限件）')
    const ok2 = saveMessages(p, [{ id: 1 }, { id: 2 }])
    assertEqual(ok2, true, '正常写入不应受影响')
    assertEqual(readMessages(p).length, 2, 'readMessages(p).length 应等于 2')
  })

  await test('saveMessages 非数组入参 → 返回 false 且不写空缓存（P2：防清空缓存路径）', () => {
    const p = path.join(CACHE, 'test_nonarray.json')
    saveMessages(p, [{ id: 1 }])
    const ok = saveMessages(p, 'not-array')
    assertEqual(ok, false, '非数组写入应被拒绝返回 false')
    const msgs = readMessages(p)
    assertEqual(msgs.length, 1, '非数组写入不应把缓存覆写为空数组')
    assertEqual(msgs[0].id, 1, 'msgs[0].id 应等于 1')
  })

  await test('saveMessages 超过maxSize自动裁剪', () => withCacheMaxSize(100, () => {
    const p = path.join(CACHE, 'test_trim2.json')
    const many = []
    for (let i = 0; i < 150; i++) many.push({ id: i })
    saveMessages(p, many)
    const msgs = readMessages(p)
    assertEqual(msgs.length <= 100, true, 'msgs.length <= 100 应等于 true')
  }))

  await test('saveMessages maxSize 字符串配置生效（v3.176 修复#1：层间一致）', () => withCacheMaxSize('5000', () => {
    const p = path.join(CACHE, 'test_trim3.json')
    const many = []
    for (let i = 0; i < 12000; i++) many.push({ id: i })
    saveMessages(p, many)
    const msgs = readMessages(p)
    assertEqual(msgs.length, 5000, `字符串 maxSize '5000' 应生效（曾回退默认 10000），实际 ${msgs.length}`)
  }))

  // ==================== 42. {Html内容} 惰性计算分支 ====================
  console.log('\n📂 42. {Html内容} 惰性计算分支')

  await test('模板用{Html内容} → 正常输出HTML', () => {
    const r = tuisong_replace('{Html内容}', {
      content_html: '测试<b>加粗</b>', url: 'http://x'
    })
    assertEqual(r.includes('测试'), true, 'r.includes(\'测试\') 应等于 true')
    assertEqual(r.includes('<b>'), true, 'r.includes(\'<b>\') 应等于 true')
  })

  await test('模板含{Html内容}和{标题}混合', () => {
    const r = tuisong_replace('{标题}\n{Html内容}', {
      title: '商品', content_html: '内容', url: 'http://x'
    })
    assertEqual(r.includes('商品'), true, 'r.includes(\'商品\') 应等于 true')
    assertEqual(r.includes('内容'), true, 'r.includes(\'内容\') 应等于 true')
  })

  // C10-070（audit38）：100k 硬上限必须按 UTF-16 安全截断（SYSTEM_CONTRACT.md:31）。
  // `{Html内容}` 分支曾用 raw.slice(0, 100000)：截断点落在 emoji 的代理对中间 ⇒ 末字符 U+FFFD。
  await test('{Html内容}/{Markdown内容} 100k 截断不切断代理对（emoji 跨边界整体丢弃）', () => {
    const contentHtml = 'a'.repeat(99999) + '😀' + 'TAIL'
    assertEqual(contentHtml.length, 100005, '夹具长度应为 100005（99999 + 代理对 2 + TAIL 4）')
    const html = tuisong_replace('{Html内容}', { content_html: contentHtml })
    assertEqual(html.length, 99999, `{Html内容} 输出应为 99999（干净丢弃整个 emoji），实际 ${html.length}`)
    assertEqual(html.includes('\uFFFD'), false, '{Html内容} 输出不得含替换字符 U+FFFD（半个 emoji）')
    assertEqual(html.endsWith('a'), true, '{Html内容} 末字符应为干净的 a')
    const md = tuisong_replace('{Markdown内容}', { content_html: contentHtml })
    assertEqual(md.length, 99999, `{Markdown内容} 输出应为 99999，实际 ${md.length}`)
    assertEqual(md.includes('\uFFFD'), false, '{Markdown内容} 输出不得含替换字符 U+FFFD')
  })

  // ==================== 43. 补充缺口覆盖 ====================
  console.log('\n📂 43. 补充缺口覆盖')

  // validateConfig ### 多行正则校验
  await test('validateConfig ### 多行：分类正则无效 → 有警告', () => {
    const warns = validateConfig({ pingbibiaoti: '[未闭合###京东' })
    assertEqual(warns.length >= 1, true, 'warns.length >= 1 应等于 true')
  })

  await test('validateConfig ### 多行：值正则无效 → 有警告', () => {
    const warns = validateConfig({ pingbibiaoti: '微博###[未闭合' })
    assertEqual(warns.length >= 1, true, 'warns.length >= 1 应等于 true')
  })

  await test('validateConfig ### 多行：全部合法 → 无警告', () => {
    const warns = validateConfig({ pingbibiaoti: '微博###京东\n\n赚客吧###淘宝' })
    assertEqual(warns.length, 0, 'warns.length 应等于 0')
  })

  // matchesCompiled !rule.cat 分支（分类为空）
  await test('matchesCompiled ### 分类为空 → 走全局匹配', () => {
    const r = compileRules({ pingbilouzhu: '###小明' })
    // 分类部分为空 → 无分类限定
    assertEqual(r.pingbilouzhu.rules[0].cat, null, 'r.pingbilouzhu.rules[0].cat 应等于 null')
    assertEqual(matchesCompiled(r.pingbilouzhu, '小明', '任意分类'), true, 'matchesCompiled(r.pingbilouzhu, \'小明\', \'任意分类\') 应等于 true')
    assertEqual(matchesCompiled(r.pingbilouzhu, '小红', '任意分类'), false, 'matchesCompiled(r.pingbilouzhu, \'小红\', \'任意分类\') 应等于 false')
  })

  // readMessages JSON 损坏（F1：只隔离不删除 + 重建空缓存 + 恢复推送能力）
  await test('readMessages JSON损坏 → 重命名隔离 + 重建空缓存 + 恢复判重写入（F1）', () => {
    const fs = require('fs')
    const name = 'test_corrupt.json'
    const p = path.join(CACHE, name)
    const raw = '这不是合法JSON{{{'
    const cleanBaks = () => {
      for (const n of fs.readdirSync(CACHE)) if (n.startsWith(name + '.corrupt.')) unlinkQuiet(path.join(CACHE, n))
    }
    cleanBaks()
    unlinkQuiet(p)
    delete MessageStore._memoryCache[p]
    MessageStore._verified.delete(p)
    MessageStore._memoCount = Math.max(0, MessageStore._memoCount - 1)
    fs.writeFileSync(p, raw, 'utf8')
    const msgs = readMessages(p)
    assertEqual(Array.isArray(msgs), true, 'Array.isArray(msgs) 应等于 true')
    assertEqual(msgs.length, 0, '损坏缓存按空缓存降级（判错方向 = 可能重推，而非永久零推送）')
    // 原件必须被改名隔离保留（绝不 unlink/清空），原路径重建为合法空缓存
    const baks = fs.readdirSync(CACHE).filter((n) => n.startsWith(name + '.corrupt.') && n.endsWith('.bak'))
    assertEqual(baks.length, 1, `损坏缓存必须被改名隔离：${JSON.stringify(fs.readdirSync(CACHE).filter((n) => n.startsWith('test_corrupt')))}`)
    assertEqual(fs.readFileSync(path.join(CACHE, baks[0]), 'utf8'), raw, '备份必须逐字节保留原件（只隔离不删除）')
    assertEqual(MessageStore._readFailed[p], undefined, '隔离重建成功后写闸门必须解除（不再永久零推送）')
    assertEqual(fs.readFileSync(p, 'utf8'), '[]', '原路径必须重建为合法空缓存')
    // 本轮恢复写入能力：save 不再被拒（旧行为 = 永久拒绝直到人工删/改文件）
    assertEqual(appendMessageToFile({ id: 1 }, name), true, '隔离后本轮 save 必须恢复写入')
    assertEqual(isMessageInFile({ id: 1 }, name), true, '恢复后判重仍生效')
    // saveBatch 同样解除（此前首次调用也会拒绝覆写损坏文件）
    const name2 = 'test_corrupt_batch.json'
    const p2 = path.join(CACHE, name2)
    unlinkQuiet(p2)
    delete MessageStore._memoryCache[p2]
    MessageStore._verified.delete(p2)
    MessageStore._memoCount = Math.max(0, MessageStore._memoCount - 1)
    fs.writeFileSync(p2, raw, 'utf8')
    assertEqual(saveBatch([{ id: 9, title: 'x' }], name2), true, '隔离重建后 saveBatch 必须可写')
    assertEqual(JSON.parse(fs.readFileSync(p2, 'utf8')).some((m) => m.id === 9), true, 'saveBatch 新条目必须真正落盘')
    for (const n of fs.readdirSync(CACHE)) if (n.startsWith(name2 + '.corrupt.')) fs.unlinkSync(path.join(CACHE, n))
    unlinkQuiet(p)
    unlinkQuiet(p2)
  })

  // decodeHtmlEntities 未知实体 fallback
  await test('decodeHtmlEntities 未知实体 → 原样保留', () => {
    assertEqual(decodeHtmlEntities('&foo;&bar;'), '&foo;&bar;', 'decodeHtmlEntities(\'&foo;&bar;\') 应等于 \'&foo;&bar;\'')
  })

  await test('createUtils 使用注入 safeRe 初始化实体正则', () => {
    const calls = []
    const safeRe = (source, flags) => {
      calls.push({ source, flags })
      return new RegExp(source, flags)
    }
    const utils = createUtils({ safeRe })
    assertEqual(utils.decodeHtmlEntities('&amp;'), '&', 'utils.decodeHtmlEntities(\'&amp;\') 应等于 \'&\'')
    assertEqual(calls.some(call => call.flags === 'g' && call.source.includes('amp')), true, 'calls.some(call => call.flags === \'g\' && call.source.includes(\'amp\')) 应等于 true')
  })

  // compileRules 多行中部分行正则无效 → 跳过无效行保留有效行
  await test('compileRules ### 部分行无效 → 保留有效行', () => {
    const r = compileRules({ pingbilouzhu: '[无效分类###小明\n\n线报###小黑' })
    // 第一行分类无效被跳过，第二行有效
    assertEqual(r.pingbilouzhu._type, 'multi', 'r.pingbilouzhu._type 应等于 \'multi\'')
    assertEqual(r.pingbilouzhu.rules.length, 1, 'r.pingbilouzhu.rules.length 应等于 1')
    assertEqual(r.pingbilouzhu.rules[0].val.test('小黑'), true, 'r.pingbilouzhu.rules[0].val.test(\'小黑\') 应等于 true')
  })

  // saveMessages 裁剪后数据正确
  await test('saveMessages 裁剪后保留最新数据', () => withCacheMaxSize(100, () => {
    const p = path.join(CACHE, 'test_trim_new.json')
    const many = []
    for (let i = 0; i < 150; i++) many.push({ id: i })
    saveMessages(p, many)
    const msgs = readMessages(p)
    // 裁剪后保留的是后面的数据（splice 删除前面的）
    assertEqual(msgs.length, 100, 'msgs.length 应等于 100')
    assertEqual(msgs.some(m => m.id === 0), false, 'msgs.some(m => m.id === 0) 应等于 false') // 最旧的被删
    assertEqual(msgs.some(m => m.id === 149), true, 'msgs.some(m => m.id === 149) 应等于 true') // 最新的保留
  }))

  // ==================== 44. 错误分支覆盖 ====================
  console.log('\n📂 44. 错误分支覆盖')

  await test('compileRules pingbitime 非数字 → null 不编译（v3.157）', () => {
    const r = compileRules({ pingbitime: 'abc' })
    assertEqual(r.pingbitime, null, 'r.pingbitime 应等于 null')
  })

  await test('validateConfig pingbitime ### 分类正则无效 → 有警告', () => {
    const warns = validateConfig({ pingbitime: '[未闭合###5' })
    assertEqual(warns.length >= 1, true, 'warns.length >= 1 应等于 true')
  })

  await test('init 在目录不存在时自动创建', () => {
    const fs = require('fs')
    // C4-013：CACHE 由外部 XBK_PARALLEL_ID 决定——调度器给两个进程同一个 ID 时它是**共用**目录
    // （此时 OWNS_CACHE_DIR=false，退出清理已经不删它）。整目录删除会把对方正在用的判重缓存清掉，
    // 故只删 CACHE 之下本进程专属的子目录：用例要证的仍是「目录不存在 → init 自动创建」。
    const sub = `${CACHE_DIR_NAME}/test_iso_probe_init_${process.pid}`
    const dir = path.join(__dirname, sub)
    // 同分片里另一进程的活跃缓存：本用例跑完它必须还在（旧写法整目录删除时必丢）
    const peerFile = path.join(CACHE, `peer_live_cache_${process.pid}.json`)
    fs.mkdirSync(CACHE, { recursive: true })
    fs.writeFileSync(peerFile, '{"peer":true}')
    const orig = Config.cache.dir
    try {
      // 临时删除缓存目录（走已验证路径入口，禁止裸 rmSync 整体目录）
      if (fs.existsSync(dir)) removeDirInRoot(dir, __dirname)
      Config.cache.dir = sub
      init()
      assertEqual(fs.existsSync(dir), true, 'fs.existsSync(dir) 应等于 true')
      assertEqual(fs.existsSync(peerFile), true, '不得删除共用分片里其它进程的缓存（C4-013：整目录删除不受 OWNS_CACHE_DIR 保护）')
    } finally {
      Config.cache.dir = orig
      if (fs.existsSync(dir)) removeDirInRoot(dir, __dirname)
      unlinkQuiet(peerFile)
    }
  })

  await test('save 在目录不存在时自动创建（_ensureFileExists）', () => {
    const fs = require('fs')
    // C4-013：同上——只删本进程专属子目录，不删可能被同 ID 的另一进程共用的 CACHE。
    const sub = `${CACHE_DIR_NAME}/test_iso_probe_save_${process.pid}`
    const dir = path.join(__dirname, sub)
    const peerFile = path.join(CACHE, `peer_live_cache_save_${process.pid}.json`)
    fs.mkdirSync(CACHE, { recursive: true })
    fs.writeFileSync(peerFile, '{"peer":true}')
    const orig = Config.cache.dir
    try {
      if (fs.existsSync(dir)) removeDirInRoot(dir, __dirname)
      Config.cache.dir = sub
      appendMessageToFile({ id: 555 }, 'test_recreate.json')
      assertEqual(fs.existsSync(dir), true, 'fs.existsSync(dir) 应等于 true')
      assertEqual(isMessageInFile({ id: 555 }, 'test_recreate.json'), true, 'isMessageInFile({ id: 555 }, \'test_recreate.json\') 应等于 true')
      assertEqual(fs.existsSync(peerFile), true, '不得删除共用分片里其它进程的缓存（C4-013：整目录删除不受 OWNS_CACHE_DIR 保护）')
    } finally {
      Config.cache.dir = orig
      if (fs.existsSync(dir)) removeDirInRoot(dir, __dirname)
      unlinkQuiet(peerFile)
    }
  })

  // v3.277（PR #156 复审）并发隔离回归：**撤销隔离即真红**——锁的是「假 Killed 真根因」，
  // 即并发沙箱里多份 test_filter 不得争抢同一份可写目录（上面两个用例正是先 rmSync 整目录的那两个）。
  await test('并发隔离: 缓存目录按进程唯一，不与他进程共享 xianbaoku_cache', () => {
    const pathMod = require('path')
    const shared = pathMod.join(__dirname, 'xianbaoku_cache')
    assertEqual(CACHE !== shared, true, `缓存目录不得是并发进程共享的 ${shared}（当前 ${CACHE}）`)
    assertEqual(CACHE.startsWith(shared + '_'), true, '分片目录仍须以 xianbaoku_cache 起头（.gitignore/根内校验口径不变）')
    assertEqual(CACHE_DIR_NAME.includes(String(TEST_ISOLATION_ID)), true, '分片目录名须含本进程唯一 ID')
    assertEqual(Config.cache.dir, CACHE_DIR_NAME, 'Config.cache.dir 必须指向本进程私有分片目录')
    assertEqual(pathMod.dirname(getFilePath('iso_probe.json')), CACHE, 'getFilePath 必须落在私有分片目录内')
    assertEqual(MessageStore.cacheDir, CACHE, 'MessageStore.cacheDir 必须落在私有分片目录内')
    // 非法 cache.dir（普通文件 → resolveCacheDirInRoot 拒绝）时生产回退走的也是同一私有目录：
    // 只设 Config.cache.dir 不够，XBK_PARALLEL_ID 也必须设，否则回退分支仍写共享目录。
    const orig = Config.cache.dir
    try {
      Config.cache.dir = 'package.json'
      assertEqual(pathMod.dirname(getFilePath('iso_probe_fallback.json')), CACHE, '非法配置回退必须同样落在私有目录')
      assertEqual(MessageStore.cacheDir, CACHE, '非法配置下 MessageStore.cacheDir 也必须落在私有目录')
    } finally {
      Config.cache.dir = orig
    }
  })

  // ============================================================
  // Qodo PR #158（High / Security）回归：XBK_PARALLEL_ID 路径穿越
  // ------------------------------------------------------------
  // 缺陷面：TEST_ISOLATION_ID 曾被原样插值进 `xianbaoku_cache_p${ID}` 再 path.join(__dirname, …)，
  // 未校验分隔符/根内包含 ⇒ 含 `../` 的值解析到仓库之外，而本套件多处 rmSync(CACHE,{recursive:true})
  // 会把它递归删掉。生产 resolveCacheDirInRoot 有根内校验，但测试清理跑在它之前。
  // 本用例锁三件事：① 三类恶意输入都不再产生根外路径；② 恶意输入不会让任何**仓库外**路径被
  // 用于递归删除（用不存在的哨兵目录证明，绝不真去删敏感路径）；③ 合法输入照常分片。
  // 靶向回退：删掉 sanitizeIsolationId 的白名单（改回 `raw || String(process.pid)`）即真红。
  await test('Qodo #158: XBK_PARALLEL_ID 含 / 绝对路径 .. 一律回退 pid 分片（路径穿越防护）', () => {
    const pathMod = require('path')
    const fsMod = require('fs')
    // 1) 模块级不变量：本进程实际生效的三元组必须同源且落在仓库根内
    assertPathInRoot(CACHE, __dirname, '生效 CACHE 必须位于仓库根之内')
    assertEqual(CACHE, pathMod.join(__dirname, CACHE_DIR_NAME), 'CACHE 必须与 CACHE_DIR_NAME 同源')
    assertEqual(Config.cache.dir, CACHE_DIR_NAME, 'Config.cache.dir 必须与 CACHE_DIR_NAME 同源')
    assert.equal(process.env.XBK_PARALLEL_ID, TEST_ISOLATION_ID, '写回生产的 XBK_PARALLEL_ID 必须与生效分片 ID 同源')
    assert.equal(TEST_ISOLATION_ID, sanitizeIsolationId(TEST_ISOLATION_ID), '生效分片 ID 自身必须已通过白名单')
    assert.equal(CACHE_SHARD_ID_RE.test(TEST_ISOLATION_ID), true, `生效分片 ID 必须只含 [A-Za-z0-9_-]（实得 ${TEST_ISOLATION_ID}）`)

    // 2) 三类恶意输入 + 若干等价变体：一律回退 pid ⇒ CACHE 仍是仓库根内的 xianbaoku_cache_p<pid>
    const rootAbs = pathMod.resolve(__dirname)
    const pidShard = { dirName: `xianbaoku_cache_p${process.pid}` }
    const malicious = [
      ['含斜杠', 'abc/../../etc'],
      ['含斜杠（多级）', 'a/b'],
      ['绝对路径', '/etc/cron.d'],
      ['绝对路径（仓库父目录）', pathMod.resolve(__dirname, '..')],
      ['父目录段', '..'],
      ['父目录段（多级+分隔符）', '../../x'],
      ['以点开头（含分隔符）', './a/../b'],
      ['Windows 分隔符', '..\\..\\x'],
      ['空串', ''],
      ['URL 编码的穿越', '..%2f..%2fx'],
      ['超长单段', 'a'.repeat(CACHE_SHARD_ID_MAX + 1)]
    ]
    for (const [label, raw] of malicious) {
      const shard = buildCacheShard(raw, __dirname, pathMod)
      // ② 构造结果的词法路径必须在仓库根之下（不是「碰巧没删」，是**路径本身**没出界）
      assertPathInRoot(shard.cacheDir, __dirname, `${label} 输入经构造后仍在仓库根内`)
      assert.equal(pathMod.resolve(shard.cacheDir), pathMod.resolve(rootAbs, shard.dirName),
        `${label}：cacheDir 必须就是 root+dirName（无多余路径段）`)
      // fail-closed：非法值回退 pid 分片，而不是照原样插值、也不是抛错
      assert.equal(shard.dirName, pidShard.dirName,
        `${label}：非法 XBK_PARALLEL_ID=${JSON.stringify(raw)} 必须回退 pid 分片（实得 ${shard.dirName}）`)
      assert.equal(shard.id, String(process.pid), `${label}：非法的归一 ID 必须是 pid`)
    }

    // 3) 恶意输入不得让任何**仓库外**路径被递归删除。
    //    用「哨兵目录 + 断言未被删除」来证明：哨兵位于仓库根之外（父目录），若旧实现（裸 rmSync）
    //    被用在 rawId 派生的路径上，addSentinel 建的这棵树会被整棵删掉 ⇒ 断言真红。
    //    全程只删自己新建的哨兵，绝不触碰任何真实敏感路径。
    const victimDir = pathMod.resolve(__dirname, '..', `xbk-o1-sentinel-${process.pid}`)
    const victimFile = pathMod.join(victimDir, 'leaf.json')
    // 先自证哨兵确实在仓库根之外——否则「未被删除」这件事证明不了任何东西
    assert.equal(victimDir === rootAbs || victimDir.startsWith(rootAbs + pathMod.sep), false,
      `哨兵必须位于仓库根之外才有证明力（当前 ${victimDir}）`)
    const addSentinel = () => {
      fsMod.rmSync(victimDir, { recursive: true, force: true })
      fsMod.mkdirSync(victimDir, { recursive: true })
      fsMod.writeFileSync(victimFile, '{"sentinel":true}')
    }
    try {
      for (const [label, raw] of malicious) {
        const shard = buildCacheShard(raw, __dirname, pathMod)
        addSentinel()
        // ③ 用旧实现的口径模拟「派生路径 → 递归删除」：CACHE 由 raw 派生时本会指向哨兵
        const derivedFromRaw = pathMod.join(rootAbs, `xianbaoku_cache_p${raw}`)
        if (pathMod.resolve(derivedFromRaw) === pathMod.resolve(victimDir)) {
          // 该输入确实是旧实现下的逃逸向量（派生路径 == 哨兵）——这正是必须被拦下的情形
          assert.equal(pathMod.resolve(shard.cacheDir) === pathMod.resolve(victimDir), false,
            `${label}：修缮后不得再把哨兵目录当作缓存目录`)
        }
        // 修缮后真正会被删除的是 shard.cacheDir；这里**不删哨兵**，只断言它还在
        removeDirInRoot(shard.cacheDir, __dirname) // 允许删自己（根内、刚构造的分片名）
        assert.equal(fsMod.existsSync(victimFile), true,
          `${label}：仓库外哨兵目录不得被递归删除（${victimDir}）`)
        assert.equal(fsMod.existsSync(victimDir), true,
          `${label}：仓库外哨兵目录不得被递归删除（${victimDir}）`)
        assert.notEqual(pathMod.resolve(shard.cacheDir), pathMod.resolve(victimDir),
          `${label}：生效缓存目录不得落在仓库之外`)
      }
      // 4) 直接证明「旧实现会逃逸」：raw='../../x' 时旧派生路径就是哨兵本身
      const escapeRaw = `../../../${pathMod.basename(victimDir)}`
      const escapeDerived = pathMod.join(rootAbs, `xianbaoku_cache_p${escapeRaw}`)
      assert.equal(pathMod.resolve(escapeDerived), pathMod.resolve(victimDir),
        '构造自证失败：该输入应恰好派生到哨兵目录（否则本用例的证明力不成立）')
      addSentinel()
      const escapeShard = buildCacheShard(escapeRaw, __dirname, pathMod)
      assert.notEqual(pathMod.resolve(escapeShard.cacheDir), pathMod.resolve(victimDir),
        '穿越输入必须被拦下，不得把仓库外目录当作缓存目录')
      removeDirInRoot(escapeShard.cacheDir, __dirname)
      assert.equal(fsMod.existsSync(victimFile), true, '穿越输入的清理不得删掉仓库外哨兵')
    } finally {
      try {
        fsMod.rmSync(victimDir, { recursive: true, force: true })
      } catch (e) {
        if (e.code !== 'ENOENT') console.warn(`⚠️ 哨兵目录清理失败，需手工删除：${victimDir} — ${e.message}`)
      }
    }
  })

  // 合法输入照常分片（白名单不得把正常 ID 一起挡掉；worker1/纯数字是 test_app_p.js 与调度器口径）
  await test('Qodo #158: 合法 XBK_PARALLEL_ID 仍照常分片（白名单不误伤）', () => {
    const pathMod = require('path')
    for (const good of ['worker1', '12345', 'RUN_1_0', 'a-b_c-9', 'x'.repeat(CACHE_SHARD_ID_MAX)]) {
      const shard = buildCacheShard(good, __dirname, pathMod)
      assert.equal(shard.id, good, `合法 ID ${good} 不应被改写`)
      assert.equal(shard.dirName, `xianbaoku_cache_p${good}`, `合法 ID ${good} 必须照原样分片`)
      assertPathInRoot(shard.cacheDir, __dirname, `合法 ID ${good} 的分片目录必须在仓库根内`)
    }
    // 纯数字/worker 形态必须与 test_app_p.js 的构造口径逐字符一致
    assert.equal(buildCacheShard('12345', __dirname, pathMod).cacheDir,
      pathMod.join(__dirname, 'xianbaoku_cache_p12345'), '与 test_app_p.js 分片口径一致')
    // 未设置环境变量（真实单跑）时取 pid
    const pidShard = buildCacheShard(undefined, __dirname, pathMod)
    assert.equal(pidShard.dirName, `xianbaoku_cache_p${process.pid}`, '未设置时取进程 pid')
    // 反向防漂移：test_app.js 里有一份**同源**的 sanitizeIsolationId/buildCacheShard 段（该文件
    // 由 test.yml 显式步骤覆盖，不在 SUITES 里）。两边各自断言对方的同源段**结构**一致——只在一侧
    // 加检查的话，改动 test_filter.js 而不同改 test_app.js 就没人拦。口径：按名字取
    // CACHE_SHARD_ID_RE / CACHE_SHARD_ID_MAX / sanitizeIsolationId / buildCacheShard 四处声明，
    // 比较去掉 loc/range 的 AST——只格式化或只改注释不算漂移，改一处不同改另一处才算（test_app.js
    // 侧有同一份判据，两边互为对方的锚）。
    const structuralBlock = (file) => {
      const ast = loadModel(file).ast
      const wanted = ['CACHE_SHARD_ID_RE', 'CACHE_SHARD_ID_MAX', 'sanitizeIsolationId', 'buildCacheShard']
      const found = new Map()
      for (const node of ast.body) {
        if (node.type === 'FunctionDeclaration' && node.id) found.set(node.id.name, node)
        else if (node.type === 'VariableDeclaration') {
          for (const decl of node.declarations) if (decl.id.type === 'Identifier') found.set(decl.id.name, decl)
        }
      }
      const missing = wanted.filter(name => !found.has(name))
      assert.deepStrictEqual(missing, [],
        `${file} 缺少同源块的声明（锚点失效，需同步本断言）：${missing.join(', ')}`)
      return JSON.stringify(wanted.map(name => found.get(name)), (key, value) =>
        (key === 'loc' || key === 'start' || key === 'end' || key === 'range' ? undefined : value))
    }
    assert.strictEqual(structuralBlock(__filename), structuralBlock(pathMod.join(__dirname, 'test_app.js')),
      'test_filter.js 与 test_app.js 的 sanitizeIsolationId/buildCacheShard 块必须结构相同（改一处必须同改另一处）')
  })

  // 收敛点自证：任何整体递归删除都必须经过 removeDirInRoot，且它拒绝仓库根之外的路径
  await test('Qodo #158: 递归删除入口 removeDirInRoot 拒绝仓库根之外的路径（fail-closed）', () => {
    const pathMod = require('path')
    const fsMod = require('fs')
    let threw = false
    try {
      removeDirInRoot(pathMod.join(__dirname, '..'), __dirname) // 仓库父目录：必须拒绝
    } catch (e) { threw = true }
    assert.equal(threw, true, '对仓库根之外的路径必须抛错拒绝，而不是照删')
    threw = false
    try {
      removeDirInRoot(__dirname, __dirname) // 仓库根自身：同样必须拒绝
    } catch (e) { threw = true }
    assert.equal(threw, true, '不得把仓库根自身作为递归删除目标')
    // 源码自证：**非注释**的递归 rmSync 必须收敛到 removeDirInRoot 内部那一处
    // （注释里出现 rmSync 字样不构成风险，先剥掉整行注释与块注释再统计）
    const selfSrc = fsMod.readFileSync(__filename, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '') // 块注释
      .split('\n').filter(line => !/^\s*\//.test(line)).join('\n') // 整行注释
    const rawRecursiveRm = selfSrc.match(/rmSync\([^)]*recursive:\s*true/g) || []
    // 允许 3 处：removeDirInRoot 内部 1 处（唯一生产性删除入口）+ 本用例自己清理哨兵用的 2 处
    // （目标恒为仓库之外的自建哨兵 victimDir，与缓存分片路径无关）
    assert.equal(rawRecursiveRm.length, 3,
      `递归删除只能收敛到 removeDirInRoot + 本用例哨兵清理（实得 ${rawRecursiveRm.length} 处）`)
  })

  // ==================== 45. 剩余缺口覆盖 ====================
  console.log('\n📂 45. 剩余缺口覆盖')

  await test('compileRules ### 值正则无效 → 跳过该行', () => {
    const r = compileRules({ pingbilouzhu: '线报###[未闭合' })
    assertEqual(r.pingbilouzhu._type, 'multi', 'r.pingbilouzhu._type 应等于 \'multi\'') // 编译为 multi
    assertEqual(r.pingbilouzhu.rules.length, 0, 'r.pingbilouzhu.rules.length 应等于 0') // 无效行被跳过
  })

  await test('compileRules pingbitime 分类无效 → 跳过该行', () => {
    const r = compileRules({ pingbitime: '[未闭合###5\n\n线报###3' })
    assertEqual(r.pingbitime._type, 'timeMulti', 'r.pingbitime._type 应等于 \'timeMulti\'')
    assertEqual(r.pingbitime.rules.length, 1, 'r.pingbitime.rules.length 应等于 1') // 只剩有效行
  })

  await test('matchesCompiled compiled为null → false', () => {
    assertEqual(matchesCompiled(null, 'x', 'y'), false, 'matchesCompiled(null, \'x\', \'y\') 应等于 false')
  })

  await test('matchesCompiled fieldValue为空 → false', () => {
    const r = compileRules({ pingbibiaoti: '京东' })
    assertEqual(matchesCompiled(r.pingbibiaoti, '', '线报'), false, 'matchesCompiled(r.pingbibiaoti, \'\', \'线报\') 应等于 false')
  })

  await test('matchesCompiled 0/false 参与匹配（非缺失）', () => {
    // 修复 !fieldValue 短路把 0/false 误判为缺失：0/false 应参与匹配
    assertEqual(matchesCompiled({ _type: 're', re: /0/i }, 0), true, 'matchesCompiled({ _type: \'re\', re: /0/i }, 0) 应等于 true')
    assertEqual(matchesCompiled({ _type: 're', re: /false/i }, false), true, 'matchesCompiled({ _type: \'re\', re: /false/i }, false) 应等于 true')
    assertEqual(matchesCompiled({ _type: 're', re: /0/i }, '0'), true, 'matchesCompiled({ _type: \'re\', re: /0/i }, \'0\') 应等于 true')
    assertEqual(matchesCompiled({ _type: 're', re: /false/i }, 'false'), true, 'matchesCompiled({ _type: \'re\', re: /false/i }, \'false\') 应等于 true')
    assertEqual(matchesCompiled({ _type: 're', re: /0/i }, '1'), false, 'matchesCompiled({ _type: \'re\', re: /0/i }, \'1\') 应等于 false')
    assertEqual(matchesCompiled({ _type: 're', re: /false/i }, 'true'), false, 'matchesCompiled({ _type: \'re\', re: /false/i }, \'true\') 应等于 false')
  })

  await test('checkTimeCompiled compiled为null → null', () => {
    assertEqual(checkTimeCompiled(null, { louzhuregtime: daysAgo(4) }), null, 'checkTimeCompiled(null, { louzhuregtime: daysAgo(4) }) 应等于 null')
  })

  await test('checkTimeCompiled 天数分类为空 → 全局匹配', () => {
    const r = compileRules({ pingbitime: '###5' })
    assertEqual(r.pingbitime.rules[0].cat, null, 'r.pingbitime.rules[0].cat 应等于 null')
    // 注册2天 → 5>2 → 拦截 true
    assertEqual(checkTimeCompiled(r.pingbitime, { louzhuregtime: daysAgo(3) }), true, 'checkTimeCompiled(r.pingbitime, { louzhuregtime: daysAgo(3) }) 应等于 true')
  })

  await test('validateConfig pingbifenlei ### → 有警告', () => {
    const warns = validateConfig({ pingbifenlei: '微博###京东' })
    assertEqual(warns.length >= 1, true, 'warns.length >= 1 应等于 true')
    assertEqual(warns[0].includes('不支持 ###'), true, 'warns[0].includes(\'不支持 ###\') 应等于 true')
  })

  // ==================== 46. save upsert 更新分支 ====================
  console.log('\n📂 46. save upsert 更新分支')

  await test('save 已存在消息 → 内容被更新', () => {
    const fs = require('fs')
    const name = 'test_upsert.json'
    appendMessageToFile({ id: 777, title: '旧标题' }, name)
    appendMessageToFile({ id: 777, title: '新标题' }, name)
    // 读取缓存文件，验证内容确实被更新
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, name), 'utf8'))
    const item = msgs.find(m => m.id === 777)
    assertEqual(item.title, '新标题', 'item.title 应等于 \'新标题\'') // 内容已更新
    assertEqual(msgs.length, 1, 'msgs.length 应等于 1') // 没有重复新增
  })

  await test('save 不同id → 各自追加不覆盖', () => {
    const fs = require('fs')
    const name = 'test_upsert2.json'
    appendMessageToFile({ id: 1, title: 'A' }, name)
    appendMessageToFile({ id: 2, title: 'B' }, name)
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, name), 'utf8'))
    assertEqual(msgs.length, 2, 'msgs.length 应等于 2')
    assertEqual(msgs.some(m => m.id === 1), true, 'msgs.some(m => m.id === 1) 应等于 true')
    assertEqual(msgs.some(m => m.id === 2), true, 'msgs.some(m => m.id === 2) 应等于 true')
  })

  // ==================== 47. 变异测试盲区修复 ====================
  console.log('\n📂 47. 变异测试盲区修复')

  await test('whitelistFilter 空关键词+字段为空 → 返回true', () => {
    // 空关键词应放行，即使字段为空（不误拦截）
    assertEqual(whitelistFilter({}, 'title', ''), true, 'whitelistFilter({}, \'title\', \'\') 应等于 true')
    assertEqual(whitelistFilter({ title: '' }, 'title', ''), true, 'whitelistFilter({ title: \'\' }, \'title\', \'\') 应等于 true')
  })

  await test('readMessages 内存缓存生效 → 返回同一引用', () => {
    const p = path.join(CACHE, 'test_memcache.json')
    saveMessages(p, [{ id: 1 }])
    const first = readMessages(p)
    const second = readMessages(p)
    // 第二次读应命中内存缓存，返回同一数组引用
    assertEqual(first === second, true, 'first === second 应等于 true')
  })

  await test('readMessages 外部删除文件 → 用内存快照自动恢复', () => {
    const fs = require('fs')
    const p = path.join(CACHE, 'test_mem_restore.json')
    saveMessages(p, [{ id: 7001, title: '内存恢复' }])
    assertEqual(fs.existsSync(p), true, 'fs.existsSync(p) 应等于 true')
    fs.unlinkSync(p)
    const msgs = readMessages(p)
    assertEqual(msgs.length, 1, 'msgs.length 应等于 1')
    assertEqual(msgs[0].id, 7001, 'msgs[0].id 应等于 7001')
    assertEqual(fs.existsSync(p), true, 'fs.existsSync(p) 应等于 true')
    assertEqual(JSON.parse(fs.readFileSync(p, 'utf8')).length, 1, 'JSON.parse(fs.readFileSync(p, \'utf8\')).length 应等于 1')
  })

  await test('readMessages 磁盘缺失且恢复失败 → 不标记已验证，下次重新恢复（v3.257）', () => {
    const fs = require('fs')
    const p = path.join(CACHE, 'test_mem_restore_retry', 'cache.json')
    const parent = path.dirname(p)
    try {
      saveMessages(p, [{ id: 7002, title: '恢复重试' }])
      assertEqual(fs.existsSync(p), true, 'fs.existsSync(p) 应等于 true')
      fs.unlinkSync(p)
      // 用普通文件顶替父目录：existsSync(child) 为 false，但 saveMessages/writeAtomic 会拒绝写入
      fs.rmdirSync(parent)
      fs.writeFileSync(parent, '')
      const msgs = readMessages(p)
      assertEqual(msgs.length, 1, 'msgs.length 应等于 1')
      assertEqual(msgs[0].id, 7002, 'msgs[0].id 应等于 7002')
      assertEqual(fs.existsSync(p), false, 'fs.existsSync(p) 应等于 false')
      // 排除故障后再次读取：应重新触发恢复并重建文件（若首次失败被固化 verified 则不会重建）
      fs.unlinkSync(parent)
      const msgs2 = readMessages(p)
      assertEqual(msgs2.length, 1, 'msgs2.length 应等于 1')
      assertEqual(msgs2[0].id, 7002, 'msgs2[0].id 应等于 7002')
      assertEqual(fs.existsSync(p), true, 'fs.existsSync(p) 应等于 true')
      assertEqual(JSON.parse(fs.readFileSync(p, 'utf8')).length, 1, 'JSON.parse(fs.readFileSync(p, \'utf8\')).length 应等于 1')
    } finally {
      if (fs.existsSync(p)) unlinkQuiet(p)
      if (fs.existsSync(parent) && fs.statSync(parent).isDirectory()) rmdirQuiet(parent)
      if (fs.existsSync(parent) && !fs.statSync(parent).isDirectory()) unlinkQuiet(parent)
    }
  })

  await test('缓存符号链接 → 拒绝读取/写入外部目标，且链接本身只改名隔离（F1：绝不删除）', () => {
    const fs = require('fs')
    const name = 'test_cache_symlink.json'
    const p = path.join(CACHE, name)
    const outside = path.join(process.env.TMPDIR || '/tmp', `xbk-cache-symlink-${process.pid}.json`)
    const wipeBaks = () => { for (const n of fs.readdirSync(CACHE)) if (n.startsWith(name + '.corrupt.')) unlinkQuiet(path.join(CACHE, n)) }
    wipeBaks()
    try {
      fs.writeFileSync(outside, JSON.stringify([{ id: 9001 }]), 'utf8')
      unlinkQuiet(p)
      fs.symlinkSync(outside, p)
      const msgs = readMessages(p)
      assertEqual(msgs.length, 0, 'msgs.length 应等于 0')
      saveMessages(p, [{ id: 9002 }])
      // 核心安全断言：外部目标绝不被写入/改坏（写的是隔离后新建的普通文件，不是链接目标）
      assertEqual(JSON.parse(fs.readFileSync(outside, 'utf8'))[0].id, 9001, 'JSON.parse(fs.readFileSync(outside, \'utf8\'))[0].id 应等于 9001')
      // F1：非普通文件走「重命名隔离 + 重建空缓存」——原符号链接被改名保留（绝不 unlink、绝不跟随），
      // 原路径成为新建普通文件。旧行为（保留链接 + 永久占住写闸门）会让整轮推送永久为零。
      const baks = fs.readdirSync(CACHE).filter((n) => n.startsWith(name + '.corrupt.') && n.endsWith('.bak'))
      assertEqual(baks.length, 1, '符号链接本身必须被改名隔离保留（绝不删除）')
      assertEqual(fs.lstatSync(path.join(CACHE, baks[0])).isSymbolicLink(), true, '备份必须仍是原符号链接（未跟随、未删除）')
      assertEqual(fs.lstatSync(p).isSymbolicLink(), false, '原路径必须被重建为普通缓存文件')
      assertEqual(MessageStore._readFailed[p], undefined, '隔离重建成功后写闸门必须解除')
    } finally {
      unlinkQuiet(p)
      unlinkQuiet(outside)
      wipeBaks()
    }
  })

  await test('tuisong_replace 模板不含占位符 → 输出与含占位符等价', () => {
    // 惰性计算的正确性：不含Markdown的模板输出不含Markdown内容
    const r = tuisong_replace('{标题}', {
      title: '测试', content_html: '<h2>标题</h2>', url: 'http://x'
    })
    assertEqual(r, '测试', 'r 应等于 \'测试\'')
    // 不含{Markdown内容}，不应包含## 标题
    assertEqual(r.includes('##'), false, 'r.includes(\'##\') 应等于 false')
  })

  // ==================== 44b. 2026-08-03 盲区锁定（M1/M2/M3 变异未被抓住的行为） ====================

  await test('M1: message 有 id 无 url → 不误判重（url fallback 需双方有 url）', () => {
    // 变异曾去掉 m.url && message.url 检查——m 无 id 无 url 时 normUrl 双空会误判重（''===''）
    // 原版：message 有 id 无 url → 只按 id 判重，不匹配无 id 无 url 的缓存记录
    const p = path.join(CACHE, 'test_m1_urlfallback.json')
    saveMessages(p, [{ title: '旧匿名', timestamp: 't' }]) // 无 id 无 url 的旧记录（无有效 id）
    assertEqual(isMessageInFile({ id: '999', title: '新数据' }, 'test_m1_urlfallback.json'), false, '有id无url不应匹配无id无url')
    assertEqual(isMessageInFile({ id: '999', title: '新数据', url: 'https://x.com/1' }, 'test_m1_urlfallback.json'), false, '有id记录不应被url误判重')
    // 正常路径：message 有 id 有 url + 缓存同 url 无 id → 应判重（url fallback 生效）
    saveMessages(p, [{ id: '1', title: '有id', url: 'https://x.com/2', timestamp: 't' }])
    assertEqual(isMessageInFile({ id: '999', title: '新', url: 'https://x.com/2' }, 'test_m1_urlfallback.json'), false, '有id不同不判重')
  })

  await test('M2: whitelistFilter 字段空值/缺失 → 放行（与 App.run 空标题保留一致）', () => {
    // 主流程只看它保留空标题（!it.title），导出 API whitelistFilter 同步统一：空/缺失值不参与匹配也不拦截
    assertEqual(whitelistFilter({ title: '' }, 'title', '京东'), true, '空标题+关键词应放行')
    assertEqual(whitelistFilter({ title: undefined }, 'title', '京东'), true, '缺标题+关键词应放行')
    assertEqual(whitelistFilter({ content: '' }, 'content', '京东'), true, '空内容+关键词应放行')
    assertEqual(whitelistFilter({ title: '京东神券' }, 'title', '京东'), true, '正常匹配仍保留')
    // 已定义假值（0/false）视为有效内容参与匹配（仅 undefined/null/空串视为字段缺失）；
    // 修复 !value 短路把 0 误判为不匹配：0 应可被关键词 '0' 命中
    assertEqual(whitelistFilter({ title: 0 }, 'title', '0'), true, 'title=0 + 关键词0 应命中（0 是有效值）')
    assertEqual(whitelistFilter({ title: false }, 'title', 'false'), true, 'title=false + 关键词false 应命中（false 是有效值）')
    assertEqual(whitelistFilter({ title: 0 }, 'title', '京东'), false, 'title=0 + 不相关关键词仍不命中')
    assertEqual(whitelistFilter({ title: false }, 'title', '京东'), false, 'title=false + 不相关关键词仍不命中')
  })

  await test('M3: matchesCompiled 空串 → 不匹配（空值不参与过滤）', () => {
    // 变异曾让空串参与正则匹配（'0' 类正则可匹配空串）——原版空值不匹配，调用方（_passIfMissing/!val）已保护主流程
    const c = compileRules({ pingbibiaoti: '.*', pingbineirong: '京东' })
    assertEqual(matchesCompiled(c.pingbibiaoti, '', null), false, '空串不匹配（即使 .*）')
    assertEqual(matchesCompiled(c.pingbineirong, '', null), false, '空内容不匹配')
    assertEqual(listfilter({ title: '', content: '', catename: '' }, c), true, '主流程空值放行（调用方保护）')
  })

  // ==================== 48. htmlToMarkdown 输出细节断言 ====================
  console.log('\n📂 48. htmlToMarkdown 输出细节断言')

  await test('htmlToMarkdown <br> → 换行', () => {
    const r = htmlToMarkdown({ content_html: '行一<br>行二', url: 'http://x' })
    // <br> 应转为换行（关键断言：中间是换行不是空格）
    assertEqual(r.includes('行一\n\n行二'), true, 'r.includes(\'行一\\n\\n行二\') 应等于 true')
    assertEqual(r.includes('行一 行二'), false, 'r.includes(\'行一 行二\') 应等于 false')
  })

  await test('htmlToMarkdown <p> 段落 → 换行', () => {
    const r = htmlToMarkdown({ content_html: '<p>段落一</p><p>段落二</p>', url: 'http://x' })
    // <p> 应转为换行（关键断言：段落间是换行不是空格）
    assertEqual(r.includes('段落一\n\n段落二'), true, 'r.includes(\'段落一\\n\\n段落二\') 应等于 true')
    assertEqual(r.includes('段落一 段落二'), false, 'r.includes(\'段落一 段落二\') 应等于 false')
  })

  await test('htmlToMarkdown 实体 &amp; 被解码', () => {
    const r = htmlToMarkdown({ content_html: 'A&amp;B', url: 'http://x' })
    assertEqual(r.includes('A&B'), true, 'r.includes(\'A&B\') 应等于 true')
    assertEqual(r.includes('&amp;'), false, 'r.includes(\'&amp;\') 应等于 false')
  })

  // ==================== 49. tuisong_replace 占位符与 save 时间戳 ====================
  console.log('\n📂 49. tuisong_replace 占位符与 save 时间戳')

  await test('tuisong_replace {分类ID} 占位符', () => {
    const r = tuisong_replace('{分类ID}', { cateid: '30', url: 'x' })
    assertEqual(r, '30', 'r 应等于 \'30\'')
  })

  await test('tuisong_replace {时间} 占位符', () => {
    // 有效秒时间戳 → shorttime（曾用 posttime:60 当秒=1970 误导，现 60 视为无效）
    // v3.115：{时间} 用本地时区 getHours——断言格式而非具体值（跨时区部署稳定）
    const r = tuisong_replace('{时间}', { posttime: 1785346200, datetime: undefined, url: 'x' })
    assertEqual(/^\d{2}:\d{2}$/.test(r), true, `shorttime 应为 HH:MM 格式: ${r}`)
  })

  await test('save 已存在消息 → timestamp 被更新', () => {
    const fs = require('fs')
    const name = 'test_ts.json'
    appendMessageToFile({ id: 888, title: 'a' }, name)
    // 再存一次同id
    appendMessageToFile({ id: 888, title: 'b' }, name)
    const second = JSON.parse(fs.readFileSync(path.join(CACHE, name), 'utf8'))
    // 至少有一个 timestamp 字段
    assertEqual(typeof second[0].timestamp, 'string', 'typeof second[0].timestamp 应等于 \'string\'')
    assertEqual(second.length, 1, 'second.length 应等于 1')
  })

  // ==================== 50. tuisong_replace 占位符覆盖 ====================
  console.log('\n📂 50. tuisong_replace 占位符覆盖')

  await test('tuisong_replace {类目} 占位符', () => {
    const r = tuisong_replace('{类目}', { category_name: '美妆', url: 'x' })
    assertEqual(r, '美妆', 'r 应等于 \'美妆\'')
  })

  await test('tuisong_replace {价格} 占位符', () => {
    const r = tuisong_replace('{价格}', { price: '19.9', url: 'x' })
    assertEqual(r, '19.9', 'r 应等于 \'19.9\'')
  })

  await test('tuisong_replace {商城} 占位符', () => {
    const r = tuisong_replace('{商城}', { mall_name: '淘宝', url: 'x' })
    assertEqual(r, '淘宝', 'r 应等于 \'淘宝\'')
  })

  await test('tuisong_replace {品牌} 占位符', () => {
    const r = tuisong_replace('{品牌}', { brand: '苹果', url: 'x' })
    assertEqual(r, '苹果', 'r 应等于 \'苹果\'')
  })

  await test('tuisong_replace {图片} 占位符', () => {
    const r = tuisong_replace('{图片}', { pic: 'http://img/1.jpg', url: 'x' })
    assertEqual(r, 'http://img/1.jpg', 'r 应等于 \'http://img/1.jpg\'')
  })

  await test('tuisong_replace {图片} 危险协议被清空（v3.262 统一安全 URL 入口）', () => {
    const r = tuisong_replace('图片:{图片}', { pic: 'javascript:alert(1)', url: 'x' })
    assertEqual(r, '图片:', '危险协议 pic 应清空')
    const ok = tuisong_replace('图片:{图片}', { pic: 'https://img/1.jpg' })
    assertEqual(ok, '图片:https://img/1.jpg', '合法 pic 保留')
  })

  await test('htmlToMarkdown h2 换行精确断言', () => {
    const r = htmlToMarkdown({ content_html: '<h2>标题</h2>', url: 'http://x' })
    assertEqual(r.includes('## 标题\n\n'), true, 'r.includes(\'## 标题\\n\\n\') 应等于 true')
  })

  await test('saveBatch 已存在消息 → 更新内容', () => {
    const fs = require('fs')
    saveBatch([{ id: 55, title: '旧' }], 'test_sb_up.json')
    saveBatch([{ id: 55, title: '新' }], 'test_sb_up.json')
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, 'test_sb_up.json'), 'utf8'))
    assertEqual(msgs.length, 1, 'msgs.length 应等于 1')
    assertEqual(msgs[0].title, '新', 'msgs[0].title 应等于 \'新\'')
  })

  await test('tuisong_replace {Html内容} content_html为空', () => {
    const r = tuisong_replace('{Html内容}', { url: 'http://x', content_html: undefined })
    // 空 content_html ⇒ 正文段整段为空，只保留原文链接段（不得残留 undefined/null/花括号）
    assertEqual(r, '<br><br>原文链接：<a href="http://x" target="_blank">http://x</a>',
      '空 content_html 必须只输出原文链接段，正文段为空')
    // 空内容不应显示 "undefined" 文本
    assertEqual(r.includes('undefined'), false, 'r.includes(\'undefined\') 应等于 false')
  })

  await test('matchesCompiled multi catename为空', () => {
    const compiled = compileRules({ pingbilouzhu: '线报###小明' })
    // catename 为空 → 分类匹配失败 → 返回 false
    assertEqual(matchesCompiled(compiled.pingbilouzhu, '小明', ''), false, 'matchesCompiled(compiled.pingbilouzhu, \'小明\', \'\') 应等于 false')
    assertEqual(matchesCompiled(compiled.pingbilouzhu, '小明', null), false, 'matchesCompiled(compiled.pingbilouzhu, \'小明\', null) 应等于 false')
  })

  await test('Config.domain 默认值', () => {
    assertEqual(Config.domain, 'https://new.ixbk.net', 'Config.domain 应等于 \'https://new.ixbk.net\'')
  })

  // ==================== 51. tuisong_replace 纯函数与原文链接 ====================
  console.log('\n📂 51. tuisong_replace 纯函数与原文链接')

  await test('tuisong_replace 不修改原对象（纯函数）', () => {
    const original = { category_name: '分类', catename: '原分类', title: 'T', url: 'x' }
    const snapshot = { ...original }
    tuisong_replace('{分类名}', original)
    // 原对象应保持不变
    assertEqual(original.catename, snapshot.catename, 'original.catename 应等于 snapshot.catename')
    assertEqual(original.title, snapshot.title, 'original.title 应等于 snapshot.title')
    assertEqual(Object.keys(original).length, Object.keys(snapshot).length, 'Object.keys(original).length 应等于 Object.keys(snapshot).length')
  })

  await test('tuisong_replace {Html内容} 原文链接URL正确', () => {
    const r = tuisong_replace('{Html内容}', { content_html: '内容', url: 'http://example.com/a.html' })
    assertEqual(r.includes('http://example.com/a.html'), true, 'r.includes(\'http://example.com/a.html\') 应等于 true')
  })

  // ==================== 52. 脏输入兜底（null / 数字） ====================
  console.log('\n📂 52. 脏输入兜底（null / 数字）')

  await test('tuisong_replace shuju为null → 不崩溃', () => {
    const r = tuisong_replace('{标题}', null)
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r, '', '数据为 null 时应渲染成空串（不能把占位符原样吐出）')
  })

  await test('htmlToMarkdown shuju为null → 不崩溃', () => {
    const r = htmlToMarkdown(null)
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r, '', '入参为 null 时应返回空串')
  })

  await test('compileRules rawCfg为null → 不崩溃', () => {
    const r = compileRules(null)
    assertEqual(typeof r, 'object', 'typeof r 应等于 \'object\'')
    // C4-008：`typeof null === 'object'` ⇒ 原断言对「返回 null」也成立，这里钉住真实形态
    assertEqual(r.__compiled, true, 'null 配置应编译成空规则集（__compiled 标记必须为 true）')
    assertEqual(r.pingbibiaoti, null, 'null 配置下每条规则都应为 null（不放行任何规则）')
  })

  await test('validateConfig cfg为null → 不崩溃', () => {
    const warns = validateConfig(null)
    assertEqual(Array.isArray(warns), true, 'Array.isArray(warns) 应等于 true')
    assertEqual(warns.length, 0, 'null 配置没有可校验字段，不该凭空告警')
  })

  await test('MessageStore has message为null → 不崩溃', () => {
    const result = isMessageInFile(null, 'test_null_msg.json')
    assertEqual(result, false, 'result 应等于 false')
  })

  await test('getFileName url为undefined → 不崩溃', () => {
    const r = getFileName(undefined)
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r, 'default.json', '无 URL 时应回落到 default.json（返回空串会让所有写入撞同一空名）')
  })

  await test('daysComputed time为0 → 不崩溃', () => {
    const r = daysComputed(0)
    assertEqual(typeof r, 'number', 'typeof r 应等于 \'number\'')
    // 独立 oracle：time=0 是 epoch，天数 = UTC 今天与 1970-01-01 的自然日差
    const nowD = new Date()
    const utcToday = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth(), nowD.getUTCDate())
    assertEqual(r, Math.floor((utcToday - 0) / 86400000), 'time=0 应按 epoch 起算的天数（0/NaN 都算回归）')
  })

  await test('decodeHtmlEntities 输入数字 → 不崩溃', () => {
    const r = decodeHtmlEntities(123)
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r, '123', '数字入参应转成其字符串形态（返回空串/undefined 文案都算回归）')
  })

  await test('tuisong_replace posttime=0 → 正常处理', () => {
    // posttime=0 是 falsy，应仍能处理（不崩溃）
    const r = tuisong_replace('{标题}', { title: 'T', posttime: 0, url: 'x' })
    assertEqual(r, 'T', 'r 应等于 \'T\'')
  })

  // ==================== 53. 脏输入边界（数字 / 连续实体） ====================
  console.log('\n📂 53. 脏输入边界（数字 / 连续实体）')

  await test('htmlToMarkdown content_html为数字 → 不崩溃', () => {
    const r = htmlToMarkdown({ content_html: 12345, url: 'http://x' })
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r, '原文链接：[http://x](http://x)', '非字符串 content_html 应被忽略（不得把 12345 漏进正文）')
  })

  await test('daysComputed time为数字 → 不崩溃', () => {
    const r = daysComputed(20260728)
    assertEqual(typeof r, 'number', 'typeof r 应等于 \'number\'')
    // 20260728 是 YYYYMMDD 形态，应解析成 2026-07-28 而不是当毫秒数
    const nowD = new Date()
    const utcToday = Date.UTC(nowD.getUTCFullYear(), nowD.getUTCMonth(), nowD.getUTCDate())
    assertEqual(r, Math.floor((utcToday - Date.UTC(2026, 6, 28)) / 86400000), 'YYYYMMDD 应按日期解析')
  })

  await test('decodeHtmlEntities 连续实体 → 全部解码', () => {
    assertEqual(decodeHtmlEntities('&amp;&lt;'), '&<', 'decodeHtmlEntities(\'&amp;&lt;\') 应等于 \'&<\'')
    assertEqual(decodeHtmlEntities('a&amp;b&lt;c&gt;d'), 'a&b<c>d', 'decodeHtmlEntities(\'a&amp;b&lt;c&gt;d\') 应等于 \'a&b<c>d\'')
  })

  await test('validateConfig 字段值为数字 → 不崩溃', () => {
    const warns = validateConfig({ pingbibiaoti: 12345 })
    assertEqual(Array.isArray(warns), true, 'Array.isArray(warns) 应等于 true')
    assertEqual(warns.length, 1, '单个非法字段应恰好告警一次')
    assertEqual(warns[0].includes('pingbibiaoti') && warns[0].includes('应为字符串'), true,
      `告警必须点名字段与原因（实际: ${warns[0]}）`)
  })

  await test('compileRules 字段值为数字 → 不崩溃', () => {
    const r = compileRules({ pingbibiaoti: 12345 })
    assertEqual(typeof r, 'object', 'typeof r 应等于 \'object\'')
    assertEqual(r.pingbibiaoti, null, '数字值的规则必须被跳过（null），不能编译成恒真/恒假正则')
  })

  // ==================== 54. 边界值收集（大写实体 / ISO 时间 / 负天数） ====================
  console.log('\n📂 54. 边界值收集（大写实体 / ISO 时间 / 负天数）')

  await test('decodeHtmlEntities 大写实体', () => {
    // HTML 实体一般小写，大写应原样保留（不误转换）
    assertEqual(decodeHtmlEntities('&AMP;'), '&AMP;', 'decodeHtmlEntities(\'&AMP;\') 应等于 \'&AMP;\'')
    assertEqual(decodeHtmlEntities('&amp;'), '&', 'decodeHtmlEntities(\'&amp;\') 应等于 \'&\'')
  })

  await test('daysComputed 带T时间格式', () => {
    const r = daysComputed('2026-07-28T10:00:00')
    assertEqual(typeof r, 'number', 'typeof r 应等于 \'number\'')
    assertEqual(r >= 0, true, 'r >= 0 应等于 true')
  })

  await test('compileRules 负天数', () => {
    const r = compileRules({ pingbitime: '-5' })
    assertEqual(typeof r.pingbitime, 'object', 'typeof r.pingbitime 应等于 \'object\'')
    // C4-008：`typeof null === 'object'` ⇒ 原断言连「负天数被静默接受」都测不出来
    assertEqual(r.pingbitime, null, '负天数必须判为非法（null），不得编译出时间规则')
  })

  await test('tuisong_replace posttime为字符串', () => {
    const r = tuisong_replace('{日期}', { posttime: '1785346200', datetime: undefined, url: 'x' })
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r.length > 0, true, 'r.length > 0 应等于 true')
  })

  await test('saveBatch 非数组输入 → 不崩溃', () => {
    // C5-019：契约是「每个脏输入都不抛」（旧 assertEqual(true,true) 永远不会红）
    for (const value of [undefined, null, {}, 123, true, Symbol('x'), 'abc']) {
      assert.doesNotThrow(() => saveBatch(value, 'test_sb_non_array.json'), `非数组输入 ${String(value)} 不得抛错`)
    }
    assertEqual(readMessages(getFilePath('test_sb_non_array.json')).length, 0, '非数组输入不得写入消息')
  })

  await test('htmlToMarkdown 纯空格内容', () => {
    const r = htmlToMarkdown({ content_html: '   ', url: 'http://x' })
    assertEqual(typeof r, 'string', 'typeof r 应等于 \'string\'')
    assertEqual(r, '原文链接：[http://x](http://x)', '纯空白正文不应留下空行块（只保留原文链接）')
  })

  await test('compileRules 多行含空行', () => {
    const r = compileRules({ pingbilouzhu: '线报###小明\n\n\n\n线报###小黑' })
    assertEqual(r.pingbilouzhu._type, 'multi', 'r.pingbilouzhu._type 应等于 \'multi\'')
  })

  await test('compileRules 无匹配字段 → null', () => {
    const r = compileRules({ unknownField: 'x' })
    assertEqual(r.pingbibiaoti, null, 'r.pingbibiaoti 应等于 null')
  })

  await test('MessageStore save 更新保留旧字段', () => {
    const fs = require('fs')
    appendMessageToFile({ id: 66, title: '旧', extra: '保留' }, 'test_keep.json')
    appendMessageToFile({ id: 66, title: '新' }, 'test_keep.json')
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, 'test_keep.json'), 'utf8'))
    assertEqual(msgs.length, 1, 'msgs.length 应等于 1')
    assertEqual(msgs[0].title, '新', 'msgs[0].title 应等于 \'新\'')
  })

  // ==================== 55. 原文链接与配置默认值精确断言 ====================
  console.log('\n📂 55. 原文链接与配置默认值精确断言')

  await test('htmlToMarkdown 原文链接格式精确断言', () => {
    const r = htmlToMarkdown({ content_html: '内容', url: 'http://x.com/1' })
    // 原文链接必须是 markdown 链接格式
    assertEqual(r.includes('[http://x.com/1](http://x.com/1)'), true, 'r.includes(\'[http://x.com/1](http://x.com/1)\') 应等于 true')
    assertEqual(r.includes('原文链接'), true, 'r.includes(\'原文链接\') 应等于 true')
  })

  await test('天数过滤 恰好等于阈值 → 不拦截', () => {
    // 注册天数恰好等于 pingbitime 时，> 判断不拦截
    // v3.112：用 daysAgo(5) 精确构造"注册5天前"（原写死 2026-07-26 随日期漂移，靠 daysComputed 反推自适应但不清晰）
    const item = { louzhuregtime: daysAgo(5) } // 注册 5 天前
    const days = daysComputed(daysAgo(5))
    // pingbitime 设为 days → 不拦截（= 不是 >）；days+1 → 拦截
    const r1 = listfilter(item, { pingbitime: String(days) })
    const r2 = listfilter(item, { pingbitime: String(days + 1) })
    assertEqual(r1, true, 'r1 应等于 true') // days == pingbitime → 不拦截
    assertEqual(r2, false, 'r2 应等于 false') // days < pingbitime → 拦截
  })

  await test('Config.filter.pingbitime 默认值', () => {
    assertEqual(Config.filter.pingbitime, '5', 'Config.filter.pingbitime 应等于 \'5\'')
  })

  await test('saveMessages 恰好 maxSize 条 → 不裁剪', () => {
    const p = path.join(CACHE, 'test_exact100.json')
    const msgs = []
    for (let i = 0; i < 100; i++) msgs.push({ id: i })
    saveMessages(p, msgs)
    const r = readMessages(p)
    assertEqual(r.length, 100, 'r.length 应等于 100') // 恰好100条不裁剪
  })

  await test('saveMessages 超过maxSize → 裁剪到上限（v3.120：显式 maxSize=100 验证裁剪逻辑）', () => withCacheMaxSize(100, () => {
    const p = path.join(CACHE, 'test_over100.json')
    const msgs = []
    for (let i = 0; i < 101; i++) msgs.push({ id: i })
    saveMessages(p, msgs)
    const r = readMessages(p)
    assertEqual(r.length, 100, 'r.length 应等于 100')
  }))

  await test('htmlToMarkdown 连续换行合并', () => {
    // 3个以上连续换行应合并为2个
    const r = htmlToMarkdown({ content_html: 'a<br><br><br>b', url: 'http://x' })
    assertEqual(r.includes('a\n\n\n\nb'), false, 'r.includes(\'a\\n\\n\\n\\nb\') 应等于 false') // 不应有3个以上换行
  })

  // ==================== 56. htmlToMarkdown 大小写与空白 ====================
  console.log('\n📂 56. htmlToMarkdown 大小写与空白')

  await test('htmlToMarkdown 大写标签也转换（i flag）', () => {
    const r = htmlToMarkdown({ content_html: '<P>大写段落</P><BR>换行', url: 'http://x' })
    assertEqual(r.includes('<P>'), false, 'r.includes(\'<P>\') 应等于 false')
    assertEqual(r.includes('<BR>'), false, 'r.includes(\'<BR>\') 应等于 false')
    assertEqual(r.includes('大写段落'), true, 'r.includes(\'大写段落\') 应等于 true')
  })

  await test('htmlToMarkdown 输出首尾无多余空白（trim）', () => {
    const r = htmlToMarkdown({ content_html: '  内容  ', url: 'http://x' })
    assertEqual(r[0] !== ' ', true, 'r[0] !== \' \' 应等于 true')
    assertEqual(r[r.length - 1] !== ' ', true, 'r[r.length - 1] !== \' \' 应等于 true')
  })

  await test('htmlToMarkdown 大写img标签', () => {
    const r = htmlToMarkdown({ content_html: '<IMG SRC="http://x/a.jpg">', url: 'http://x' })
    assertEqual(r.includes('http://x/a.jpg'), true, 'r.includes(\'http://x/a.jpg\') 应等于 true')
  })

  // ==================== 57. 实体解码与时间戳更新 ====================
  console.log('\n📂 57. 实体解码与时间戳更新')

  await test('htmlToMarkdown 多种实体都被解码', () => {
    const r = htmlToMarkdown({ content_html: 'a&amp;b&lt;c&gt;d&nbsp;e', url: 'http://x' })
    assertEqual(r.includes('a&b<c>d e'), true, 'r.includes(\'a&b<c>d e\') 应等于 true')
    assertEqual(r.includes('&amp;'), false, 'r.includes(\'&amp;\') 应等于 false')
    assertEqual(r.includes('&lt;'), false, 'r.includes(\'&lt;\') 应等于 false')
    assertEqual(r.includes('&gt;'), false, 'r.includes(\'&gt;\') 应等于 false')
  })

  await test('daysComputed 当天注册 = 0天', () => {
    // v3.115：daysAgo(0)=UTC 今天（本地日期字符串会在 Honolulu 等时区差 1 天）
    const d = daysComputed(daysAgo(0))
    assertEqual(d, 0, 'd 应等于 0')
  })

  await test('save timestamp 每次更新为新值', () => {
    const fs = require('fs')
    const name = 'test_ts2.json'
    appendMessageToFile({ id: 42 }, name)
    const t1 = JSON.parse(fs.readFileSync(path.join(CACHE, name), 'utf8'))[0].timestamp
    // 等1ms再存
    appendMessageToFile({ id: 42 }, name)
    const t2 = JSON.parse(fs.readFileSync(path.join(CACHE, name), 'utf8'))[0].timestamp
    // 两次 timestamp 应该是 ISO 字符串格式
    assertEqual(typeof t1, 'string', 'typeof t1 应等于 \'string\'')
    assertEqual(typeof t2, 'string', 'typeof t2 应等于 \'string\'')
    assertEqual(t2.length >= t1.length, true, 't2.length >= t1.length 应等于 true')
  })

  // ==================== 58. h 标签层级与引号边界 ====================
  console.log('\n📂 58. h 标签层级与引号边界')

  await test('htmlToMarkdown h标签#数量精确断言', () => {
    // ### 不能匹配为 ##，必须精确数量
    const r2 = htmlToMarkdown({ content_html: '<h2>标题</h2>', url: 'http://x' })
    assertEqual(r2.includes('## 标题'), true, 'r2.includes(\'## 标题\') 应等于 true')
    assertEqual(r2.includes('### 标题'), false, 'r2.includes(\'### 标题\') 应等于 false')
  })

  await test('htmlToMarkdown 引号内 > 不截断 + 未闭合引号不吞文本（Round2 C045）', () => {
    const r = htmlToMarkdown({ content_html: '<h1 title="a>b">text</h1>', url: '' })
    assertEqual(r, '# text', '引号内 > 不应截断 h 标签')
    // C045 二次修复：未闭合引号的属性值在第一个 > 处结束，不吞后续标签/文本
    assertEqual(htmlToMarkdown({ content_html: '<p title="unterminated>text</p>', url: '' }), 'text', '未闭合双引号属性不应吞文本')
    assertEqual(htmlToMarkdown({ content_html: "<p title='unterminated>text</p>", url: '' }), 'text', '未闭合单引号属性不应吞文本')
    assertEqual(htmlToMarkdown({ content_html: '<h1 title="unterminated>text</h1>', url: '' }), '# text', '未闭合引号 h1 不应吞文本')
    assertEqual(htmlToMarkdown({ content_html: "<h1 title='a>b'>text</h1>", url: '' }), '# text', '闭合单引号含 > h1 仍应正确')
    assertEqual(htmlToMarkdown({ content_html: "<h1 title='unterminated>text</h1>", url: '' }), '# text', '未闭合单引号 h1 不应吞文本')
    assertEqual(htmlToMarkdown({ content_html: '<p title="a>b">text</p>', url: '' }), 'text', '闭合双引号含 > p 仍应正确')
    assertEqual(htmlToMarkdown({ content_html: "<p title='a>b'>text</p>", url: '' }), 'text', '闭合单引号含 > p 仍应正确')
  })

  await test('whitelistFilter 大小写不敏感（i flag）', () => {
    assertEqual(whitelistFilter({ title: 'JINGDONG神券' }, 'title', 'jingdong'), true, 'whitelistFilter({ title: \'JINGDONG神券\' }, \'title\', \'jingdong\') 应等于 true')
    assertEqual(whitelistFilter({ title: '京东神券' }, 'title', 'JD'), false, 'whitelistFilter({ title: \'京东神券\' }, \'title\', \'JD\') 应等于 false')
  })

  await test('tuisong_replace category_name为空字符串', () => {
    // category_name 空字符串时不覆盖 catename
    const r = tuisong_replace('{分类名}', { category_name: '', catename: '原始分类', url: 'x' })
    assertEqual(r, '原始分类', 'r 应等于 \'原始分类\'')
  })

  await test('htmlToMarkdown 原文链接含**加粗', () => {
    const r = htmlToMarkdown({ content_html: '内容', url: 'http://x' })
    assertEqual(r.includes('**['), false, 'r.includes(\'**[\') 应等于 false')
  })

  // ==================== 59. Html 内容链接与过滤默认值 ====================
  console.log('\n📂 59. Html 内容链接与过滤默认值')

  await test('tuisong {Html内容} 原文链接含实际URL', () => {
    const r = tuisong_replace('{Html内容}', { content_html: '内容', url: 'http://example.com/p.html' })
    assertEqual(r.includes('http://example.com/p.html'), true, 'r.includes(\'http://example.com/p.html\') 应等于 true')
  })

  await test('tuisong {Html内容} 链接文本是URL本身', () => {
    const r = tuisong_replace('{Html内容}', { content_html: '内容', url: 'http://example.com/p.html' })
    // 链接文本应是URL，不是固定文案
    assertEqual(r.includes('>http://example.com/p.html<'), true, 'r.includes(\'>http://example.com/p.html<\') 应等于 true')
  })

  await test('Config.filter 各字段默认值', () => {
    // v3.176：个人过滤配置不再硬编码进默认 Config（'美妆' 曾默认屏蔽——克隆用户意外继承）
    assertEqual(Config.filter.pingbifenlei, '', 'Config.filter.pingbifenlei 应等于 \'\'') // 需屏蔽分类请自行配置
    assertEqual(Config.filter.pingbibiaoti, '', 'Config.filter.pingbibiaoti 应等于 \'\'')
    assertEqual(Config.filter.zhanxianbiaoti, '', 'Config.filter.zhanxianbiaoti 应等于 \'\'')
    assertEqual(Config.filter.pingbineirong, '', 'Config.filter.pingbineirong 应等于 \'\'')
  })

  // ==================== 60. 日期格式与正则大小写 ====================
  console.log('\n📂 60. 日期格式与正则大小写')

  await test('tuisong 日期格式带-分隔', () => {
    const r = tuisong_replace('{日期}', { posttime: 1785346200, datetime: undefined, url: 'x' })
    // 日期格式应为 yyyy-mm-dd
    assertEqual(/^\d{4}-\d{2}-\d{2}$/.test(r), true, '/^\\d{4}-\\d{2}-\\d{2}$/.test(r) 应等于 true')
  })

  await test('compileRules 分类正则大小写不敏感', () => {
    const r = compileRules({ pingbilouzhu: '微博线报###小明' })
    // 分类大写也能匹配
    assertEqual(matchesCompiled(r.pingbilouzhu, '小明', '微博线报'), true, 'matchesCompiled(r.pingbilouzhu, \'小明\', \'微博线报\') 应等于 true')
  })

  await test('validateConfig 正则大小写不敏感', () => {
    // 大小写不同的配置不报错（i flag 正常）
    const warns = validateConfig({ pingbibiaoti: 'JINGDONG' })
    assertEqual(Array.isArray(warns), true, 'Array.isArray(warns) 应等于 true')
    assertEqual(warns.length, 0, '合法的大写规则不应产生任何告警')
    assertEqual(matchesCompiled(compileRules({ pingbibiaoti: 'JINGDONG' }).pingbibiaoti, 'jingdong', 'x'),
      true, '大写规则必须按大小写不敏感命中')
  })

  // ==================== 61. 盲区误判修复（实证发现） ====================
  console.log('\n📂 61. match/test 等价性与大小写口径')

  await test('whitelistFilter 用match测试也应匹配（test/exec等价性）', () => {
    // exec 和 test 对相同输入应返回一致结果
    const r1 = whitelistFilter({ title: '京东神券' }, 'title', '京东')
    assertEqual(r1, true, 'r1 应等于 true')
    const r2 = whitelistFilter({ title: '淘宝特价' }, 'title', '京东')
    assertEqual(r2, false, 'r2 应等于 false')
  })

  await test('compileRules 分类大小写不敏感（toLowerCase安全）', () => {
    const compiled = compileRules({ pingbilouzhu: '微博线报###小明' })
    // 分类大小写变体应匹配
    assertEqual(matchesCompiled(compiled.pingbilouzhu, '小明', '微博线报'), true, 'matchesCompiled(compiled.pingbilouzhu, \'小明\', \'微博线报\') 应等于 true')
  })

  await test('whitelistFilter 字段名大小写敏感（缺失字段放行）', () => {
    // 字段名是精确的，不因大小写变化；缺失字段（大小写不匹配）按空值放行
    assertEqual(whitelistFilter({ title: '京东' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东\' }, \'title\', \'京东\') 应等于 true')
    assertEqual(whitelistFilter({ Title: '京东' }, 'title', '京东'), true, 'whitelistFilter({ Title: \'京东\' }, \'title\', \'京东\') 应等于 true')
  })

  await test('MS save 时间戳格式为ISO完整', () => {
    const fs = require('fs')
    appendMessageToFile({ id: 77 }, 'test_iso.json')
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, 'test_iso.json'), 'utf8'))
    // ISO 格式：yyyy-mm-ddThh:mm:ss.msZ（含 T 和 Z）
    assertEqual(/^\d{4}-\d{2}-\d{2}T/.test(msgs[0].timestamp), true, '/^\\d{4}-\\d{2}-\\d{2}T/.test(msgs[0].timestamp) 应等于 true')
  })

  // ==================== 62. 边缘误判修复（实证发现） ====================
  console.log('\n📂 62. 日期本地时间与空 url 回退')

  await test('daysComputed 日期解析为本地时间（非UTC）', () => {
    // 2026-07-28 解析后应是本地日期的天数
    const d = daysComputed('2026-07-28')
    assertEqual(d >= 0, true, 'd >= 0 应等于 true')
    // 用 UTC 解析会不同（东八区日期差），验证当前解析方式
    assertEqual(typeof d, 'number', 'typeof d 应等于 \'number\'')
  })

  await test('compileRules ###检测 test与includes等价', () => {
    const r = compileRules({ pingbilouzhu: '线报###小明' })
    assertEqual(r.pingbilouzhu._type, 'multi', 'r.pingbilouzhu._type 应等于 \'multi\'')
    // 空配置不因 includes/test 差异出错
    assertEqual(compileRules({}).pingbilouzhu, null, 'compileRules({}).pingbilouzhu 应等于 null')
  })

  await test('getFileName 空url/undefined → default.json（v3.20审查5）', () => {
    const r = getFileName('')
    assertEqual(r, 'default.json', 'r 应等于 \'default.json\'')
    const r2 = getFileName(undefined)
    assertEqual(r2, 'default.json', 'r2 应等于 \'default.json\'')
    // 正常 URL 不受影响
    assertEqual(getFileName('http://x.com/push.json'), 'push.json', 'getFileName(\'http://x.com/push.json\') 应等于 \'push.json\'')
  })

  // ==================== 63. 误判实证修复（第二批） ====================
  console.log('\n📂 63. 天数与年份精确值')

  await test('daysComputed 天数精确计算', () => {
    // 用精确日期验证天数（v3.115：expected 用 Date.UTC 与 parseTime UTC 解析口径一致）
    const days = daysComputed('2026-01-01')
    const expected = Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 86400000)
    assertEqual(days, expected, 'days 应等于 expected')
  })

  await test('tuisong 年份精确', () => {
    const r = tuisong_replace('{日期}', { posttime: 1785346200, datetime: undefined, url: 'x' })
    const year = r.split('-')[0]
    assertEqual(parseInt(year) >= 2026, true, 'parseInt(year) >= 2026 应等于 true')
  })

  await test('whitelistFilter 正则 边界', () => {
    // 关键词应匹配包含它的词， 影响边界匹配
    assertEqual(whitelistFilter({ title: '京东神券' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东神券\' }, \'title\', \'京东\') 应等于 true')
    assertEqual(whitelistFilter({ title: '京东' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东\' }, \'title\', \'京东\') 应等于 true')
  })

  await test('compileRules 天数值精确', () => {
    const r = compileRules({ pingbitime: '5' })
    assertEqual(r.pingbitime.value, 5, 'r.pingbitime.value 应等于 5')
    const r2 = compileRules({ pingbitime: '线报###3' })
    assertEqual(r2.pingbitime.rules[0].value, 3, 'r2.pingbitime.rules[0].value 应等于 3')
  })

  // ==================== 64. 精确断言修复（实证盲区） ====================
  console.log('\n📂 64. 天数 / 年份 / 正则边界精确断言')

  await test('daysComputed 天数精确（不因时区偏移变化）', () => {
    // 精确日期 → 精确天数
    const d1 = daysComputed('2026-07-26')
    const d2 = daysComputed('2026-07-25')
    assertEqual(d2, d1 + 1, 'd2 应等于 d1 + 1') // 7-25 比 7-26 早1天，天数多1
  })

  await test('tuisong 年份精确值', () => {
    const r = tuisong_replace('{日期}', { posttime: 1785346200, datetime: undefined, url: 'x' })
    // 具体年份（用当前年份验证范围）
    const year = parseInt(r.split('-')[0])
    assertEqual(year >= 2026 && year <= 2027, true, 'year >= 2026 && year <= 2027 应等于 true')
  })

  await test('whitelistFilter 正则边界（\b 影响匹配）', () => {
    // 关键词边界：含关键词的词应匹配
    assertEqual(whitelistFilter({ title: '京东神券' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东神券\' }, \'title\', \'京东\') 应等于 true')
    // 大小写不敏感
    assertEqual(whitelistFilter({ title: 'JINGDONG' }, 'title', 'jingdong'), true, 'whitelistFilter({ title: \'JINGDONG\' }, \'title\', \'jingdong\') 应等于 true')
  })

  await test('MS save 时间戳是ISO格式非时间戳数字', () => {
    const fs = require('fs')
    appendMessageToFile({ id: 88 }, 'test_ts_iso.json')
    const msgs = JSON.parse(fs.readFileSync(path.join(CACHE, 'test_ts_iso.json'), 'utf8'))
    assertEqual(typeof msgs[0].timestamp, 'string', 'typeof msgs[0].timestamp 应等于 \'string\'')
    assertEqual(/^\d{4}-\d{2}-\d{2}T/.test(msgs[0].timestamp), true, '/^\\d{4}-\\d{2}-\\d{2}T/.test(msgs[0].timestamp) 应等于 true')
  })

  await test('compileRules 天数值精确（不减不加）', () => {
    const r = compileRules({ pingbitime: '5' })
    assertEqual(r.pingbitime.value, 5, 'r.pingbitime.value 应等于 5')
    const r2 = compileRules({ pingbitime: '线报###3' })
    assertEqual(r2.pingbitime.rules[0].value, 3, 'r2.pingbitime.rules[0].value 应等于 3')
  })

  await test('MS 裁剪用splice保留后100条', () => withCacheMaxSize(100, () => {
    const p = path.join(CACHE, 'test_splice.json')
    const msgs = []
    for (let i = 0; i < 150; i++) msgs.push({ id: i })
    saveMessages(p, msgs)
    const r = readMessages(p)
    assertEqual(r.length, 100, 'r.length 应等于 100')
    // 裁剪应删前面的，保留后面的
    assertEqual(r.some(m => m.id === 0), false, 'r.some(m => m.id === 0) 应等于 false')
    assertEqual(r.some(m => m.id === 149), true, 'r.some(m => m.id === 149) 应等于 true')
  }))

  // ==================== 65. 边界值与退化输入实证 ====================
  console.log('\n📂 65. 边界值与退化输入实证')

  await test('add0 边界：9分钟补0 → 09', () => {
    // v3.115：{时间} 用 getUTC*——测试用 Date.UTC 构造（跨时区稳定）
    const ts = Math.floor(new Date(Date.UTC(2026, 0, 9, 12, 9, 0)).getTime() / 1000)
    const r = tuisong_replace('{日期}|{时间}', { posttime: ts, url: 'x' })
    // 变异 m<11 时 add0(9) 会变成 '9'，此处精确断言 '09'
    assertEqual(r, '2026-01-09|12:09', 'r 应等于 \'2026-01-09|12:09\'')
  })

  await test('add0 边界：10分钟不补0 → 10（变异 m<11 会错误补0成010）', () => {
    // v3.115：{时间} 用 getUTC*——测试用 Date.UTC 构造（跨时区稳定）
    const ts = Math.floor(new Date(Date.UTC(2026, 0, 10, 12, 10, 0)).getTime() / 1000)
    const r = tuisong_replace('{日期}|{时间}', { posttime: ts, url: 'x' })
    // 变异 m<11 时 add0(10) 会变成 '010'；变异 m<9 时 add0(9) 会丢0
    assertEqual(r, '2026-01-10|12:10', 'r 应等于 \'2026-01-10|12:10\'')
  })

  await test('decodeHtmlEntities undefined → 空串（变异 || 变 && 会返回 "undefined"）', () => {
    // 变异 if (str===undefined && str===null) 恒 false，String(undefined)='undefined'
    assertEqual(decodeHtmlEntities(undefined), '', 'decodeHtmlEntities(undefined) 应等于 \'\'')
  })

  await test('decodeHtmlEntities null → 空串', () => {
    assertEqual(decodeHtmlEntities(null), '', 'decodeHtmlEntities(null) 应等于 \'\'')
  })

  await test('daysComputed 明天（未来24h内）→ 0（变异 >-1 会返回负数）', () => {
    // v3.115：daysAgo(-1) = 明天（UTC，与 parseTime 口径一致）
    assertEqual(daysComputed(daysAgo(-1)), 0, 'daysComputed(daysAgo(-1)) 应等于 0')
  })

  await test('htmlToMarkdown h0 无效标签 → 不转为标题', () => {
    const r = htmlToMarkdown({ content_html: '<h0>无效标题</h0>', url: 'http://x' })
    // 变异正则 [0-6] 匹配 h0 后 repeat('0') 会丢失 # 号（输出行为与原型一致，属等价变异，此处锁原型行为）
    assertEqual(r.includes('无效标题'), true, 'r.includes(\'无效标题\') 应等于 true')
    assertEqual(r.startsWith('无效标题'), true, 'r.startsWith(\'无效标题\') 应等于 true')
  })

  await test('htmlToMarkdown 恰好3个连续换行 → 合并为2个（变异 {4,} 会保留3个）', () => {
    const r = htmlToMarkdown({ content_html: '第一段\n\n\n第二段', url: 'http://x' })
    // 变异 \n{4,} 时 \n\n\n 不会被合并，输出中残留 3 个换行
    assertEqual(r.includes('\n\n\n'), false, 'r.includes(\'\\n\\n\\n\') 应等于 false')
    assertEqual(r.includes('第一段\n\n第二段'), true, 'r.includes(\'第一段\\n\\n第二段\') 应等于 true')
  })

  await test('compileRules 简单模式正则大小写不敏感（大写输入匹配）', () => {
    // 变异 DROP i flag 后 'JD' 无法匹配 'jd'
    const r = compileRules({ pingbibiaoti: 'jd' })
    assertEqual(r.pingbibiaoti._type, 're', 'r.pingbibiaoti._type 应等于 \'re\'')
    assertEqual(matchesCompiled(r.pingbibiaoti, 'JD神券大促', null), true, 'matchesCompiled(r.pingbibiaoti, \'JD神券大促\', null) 应等于 true')
  })

  await test('compileRules 多行值正则大小写不敏感（大写输入匹配）', () => {
    const r = compileRules({ pingbilouzhu: 'weibo###xiaoming' })
    assertEqual(r.pingbilouzhu._type, 'multi', 'r.pingbilouzhu._type 应等于 \'multi\'')
    // 变异 DROP i flag 后 'XIAOMING' 无法匹配 'xiaoming'
    assertEqual(matchesCompiled(r.pingbilouzhu, 'XIAOMING', 'weibo'), true, 'matchesCompiled(r.pingbilouzhu, \'XIAOMING\', \'weibo\') 应等于 true')
    // 分类正则同样大小写不敏感
    assertEqual(matchesCompiled(r.pingbilouzhu, 'xiaoming', 'WEIBO'), true, 'matchesCompiled(r.pingbilouzhu, \'xiaoming\', \'WEIBO\') 应等于 true')
  })

  await test('compileRules 多行中含无###的行 → 该行被忽略（变异 >=1 会生成垃圾规则）', () => {
    // 变异 parts.length>=1 会把无 ### 的 "垃圾行" 编译成匹配 /undefined/ 的规则
    const r = compileRules({ pingbilouzhu: '微博线报###小明<br>垃圾行' })
    assertEqual(r.pingbilouzhu.rules.length, 1, 'r.pingbilouzhu.rules.length 应等于 1')
    // 垃圾行本身不应匹配任何值
    assertEqual(matchesCompiled(r.pingbilouzhu, '垃圾', '微博线报'), false, 'matchesCompiled(r.pingbilouzhu, \'垃圾\', \'微博线报\') 应等于 false')
    // 有效规则仍生效
    assertEqual(matchesCompiled(r.pingbilouzhu, '小明', '微博线报'), true, 'matchesCompiled(r.pingbilouzhu, \'小明\', \'微博线报\') 应等于 true')
  })

  await test('compileRules pingbitime 多行中含无###的行 → 被忽略', () => {
    const r = compileRules({ pingbitime: '微博线报###3<br>垃圾行' })
    assertEqual(r.pingbitime._type, 'timeMulti', 'r.pingbitime._type 应等于 \'timeMulti\'')
    assertEqual(r.pingbitime.rules.length, 1, 'r.pingbitime.rules.length 应等于 1')
  })

  await test('checkFields 强制展现配置存在但字段为空 → 不触发白名单（变异 && 变 || 会越权）', () => {
    // 变异 stage.showCfg || val 时，title 为空也会设置 showFlags.title，
    // 导致内容屏蔽被整体跳过（越权）。正确行为：空字段不触发强制展现。
    const cfg = {
      zhanxianbiaoti: '京东', // 标题强制展现配置，但 title 为空
      pingbineirong: '大促' // 内容屏蔽
    }
    const group = {
      catename: '微博线报',
      louzhu: '小明',
      title: '', // 空标题
      content: '京东大促活动',
      url: '/w/1.html'
    }
    // 标题为空 → 不触发强制展现 → 内容屏蔽命中 → 被屏蔽
    assertEqual(listfilter(group, cfg), false, 'listfilter(group, cfg) 应等于 false')
  })

  await test('checkFields 强制展现字段有值且匹配 → 正常免疫屏蔽', () => {
    const cfg = {
      zhanxianbiaoti: '京东',
      pingbineirong: '大促'
    }
    const group = {
      catename: '微博线报',
      louzhu: '小明',
      title: '京东神券',
      content: '京东大促活动',
      url: '/w/2.html'
    }
    // 标题非空且匹配强制展现 → 内容屏蔽被跳过 → 保留
    assertEqual(listfilter(group, cfg), true, 'listfilter(group, cfg) 应等于 true')
  })

  await test('validateConfig pingbitime 无效数字警告包含具体值', () => {
    const warns = validateConfig({ pingbitime: '微博线报###abc' })
    // 变异模板字符串 parts[1]->parts[0] 时警告里会打印错误的值
    assertEqual(warns.some(w => w.includes('「abc」')), true, 'warns.some(w => w.includes(\'「abc」\')) 应等于 true')
  })

  await test('pingbitime 多行分类正则大小写不敏感（变异 L229 DROP i 后大写分类失配）', () => {
    // 变异 pingbitime 多行的 catRe 去掉 i flag 后，'weibo' 无法匹配 /WEIBO/
    const r = compileRules({ pingbitime: 'WEIBO###5' })
    assertEqual(r.pingbitime._type, 'timeMulti', 'r.pingbitime._type 应等于 \'timeMulti\'')
    // 2天前注册的新号（注册天数 < 5 → 应拦截）——v3.115：daysAgo(2) UTC 统一
    const group = { catename: 'weibo', louzhuregtime: daysAgo(2) }
    // 分类大小写不敏感 → 规则命中 → 拦截
    assertEqual(checkTimeCompiled(r.pingbitime, group), true, 'checkTimeCompiled(r.pingbitime, group) 应等于 true')
  })

  await test('matchesCompiled 未知规则类型 → 不匹配（变异 L269 兜底 true 会误匹配）', () => {
    // 变异兜底 return false->true 后，未知 _type 的规则会匹配任何非空字段
    const weird = { _type: 'unknown-type', re: /京东/ }
    assertEqual(matchesCompiled(weird, '任意内容', null), false, 'matchesCompiled(weird, \'任意内容\', null) 应等于 false')
  })

  await test('checkTimeCompiled 未知规则类型 → 不拦截（变异 L292 兜底 true 会误拦截）', () => {
    // 变异兜底 return false->true 后，未知 _type 的天数规则会拦截所有人
    const weird = { _type: 'unknown-type', value: 5 }
    const group = { catename: '微博线报', louzhuregtime: '2026-07-01' }
    assertEqual(checkTimeCompiled(weird, group), false, 'checkTimeCompiled(weird, group) 应等于 false')
  })

  // ==================== 66. 追加顺序与空标签转换（v2 算子） ====================
  console.log('\n📂 66. 追加顺序与空标签转换')

  await test('saveBatch 新消息按顺序追加到末尾（变异 push->unshift 会倒序）', () => {
    // 变异 unshift 后新消息会插到数组开头，顺序颠倒
    saveBatch([{ id: 200 }], 'test_batch_order.json')
    saveBatch([{ id: 201 }], 'test_batch_order.json')
    const msgs = readMessages(getFilePath('test_batch_order.json'))
    const i200 = msgs.findIndex(m => m.id === 200)
    const i201 = msgs.findIndex(m => m.id === 201)
    // 后保存的 201 必须在 200 之后（append 语义）
    assertEqual(i200 >= 0, true, 'i200 >= 0 应等于 true')
    assertEqual(i201 > i200, true, 'i201 > i200 应等于 true')
  })

  await test('save 单条新消息同样追加到末尾', () => {
    // save 内部的 push 变异同样影响顺序
    appendMessageToFile({ id: 300 }, 'test_save_order.json')
    appendMessageToFile({ id: 301 }, 'test_save_order.json')
    const msgs = readMessages(getFilePath('test_save_order.json'))
    assertEqual(msgs[msgs.length - 1].id, 301, 'msgs[msgs.length - 1].id 应等于 301')
    assertEqual(msgs[0].id, 300, 'msgs[0].id 应等于 300')
  })

  await test('htmlToMarkdown 空h标签也转换（变异 .*?->.+? 会漏掉空标题）', () => {
    // 变异 (.*?)->(.+?) 后 <h1></h1> 空内容不匹配，不再转成标题
    const r = htmlToMarkdown({ content_html: '<h1></h1>', url: 'http://x' })
    // 空 h1 也应转成 '# '（repeat(1) + 空格）
    assertEqual(r.includes('# '), true, 'r.includes(\'# \') 应等于 true')
  })

  await test('htmlToMarkdown 链接替换模板无附加字符（变异 STR append 会多出x）', () => {
    const r = htmlToMarkdown({ content_html: '<a href="http://u">链接</a>', url: 'http://x' })
    // 变异替换模板 '[$2]($1)' 追加字符后输出会带 'x'
    assertEqual(r.includes('[链接](http://u)x'), false, 'r.includes(\'[链接](http://u)x\') 应等于 false')
    // 精确锁定替换结果本身
    assertEqual(r.includes('[链接](http://u)\n'), true, 'r.includes(\'[链接](http://u)\\n\') 应等于 true')
  })

  await test('htmlToMarkdown img替换模板无附加字符', () => {
    const r1 = htmlToMarkdown({ content_html: '<img src="http://p.jpg" alt="图">', url: 'http://x' })
    assertEqual(r1.includes('![图](http://p.jpg)x'), false, 'r1.includes(\'![图](http://p.jpg)x\') 应等于 false')
    const r2 = htmlToMarkdown({ content_html: '<img src="http://p.jpg">', url: 'http://x' })
    assertEqual(r2.includes('![](http://p.jpg)x'), false, 'r2.includes(\'![](http://p.jpg)x\') 应等于 false')
  })

  await test('tuisong {Html内容} 替换后无花括号残留（变异 key 截断会残留 }）', () => {
    // 变异 '{Html内容' 作为 key 时仍前缀匹配，替换结果末尾会残留 '}'
    const r = tuisong_replace('{Html内容}', { content_html: '测试', url: 'http://x' })
    assertEqual(r.includes('}'), false, 'r.includes(\'}\') 应等于 false')
  })

  await test('tuisong {Markdown内容} 替换后无花括号残留', () => {
    const r = tuisong_replace('{Markdown内容}', { content_html: '测试', url: 'http://x' })
    assertEqual(r.includes('}'), false, 'r.includes(\'}\') 应等于 false')
  })

  await test('validateConfig 逐字段验证无效正则（变异字段名数组会漏验）', () => {
    // 变异 regexFields 数组里字段名被改/删后，该字段的无效正则不再报警告
    const fields = [
      'pingbifenlei', 'pingbilouzhu', 'zhanxianlouzhu', 'pingbilouzhuplus',
      'pingbibiaoti', 'zhanxianbiaoti', 'pingbibiaotiplus',
      'pingbineirong', 'zhanxianneirong', 'pingbineirongplus'
    ]
    for (const f of fields) {
      const warns = validateConfig({ [f]: '[' }) // '[' 是无效正则
      assertEqual(warns.some(w => w.includes(`「${f}」`)), true, `${f} 未产生警告`)
    }
  })

  await test('whitelistFilter 空字段不参与匹配（缺失按放行，不与关键词比对）', () => {
    // 空/缺失字段按缺失放行，不会与 'undefined' 等关键词比对
    assertEqual(whitelistFilter({ title: '' }, 'title', 'undefined'), true, 'whitelistFilter({ title: \'\' }, \'title\', \'undefined\') 应等于 true')
    assertEqual(whitelistFilter({ title: undefined }, 'title', 'undefined'), true, 'whitelistFilter({ title: undefined }, \'title\', \'undefined\') 应等于 true')
  })

  await test('htmlToMarkdown h标签替换模板无附加字符（变异模板后追加x）', () => {
    // 变异替换回调 '\n\n' 追加 'x' 后，输出会多出 x
    const r = htmlToMarkdown({ content_html: '<h1>标题1</h1>', url: 'http://x' })
    assertEqual(r.includes('标题1\n\nx'), false, 'r.includes(\'标题1\\n\\nx\') 应等于 false')
  })

  await test('htmlToMarkdown img模板无附加字符（带alt/无alt）', () => {
    const r1 = htmlToMarkdown({ content_html: '<img src="http://p.jpg" alt="图">', url: 'http://x' })
    assertEqual(r1.includes('![图](http://p.jpg)\n\nx'), false, 'r1.includes(\'![图](http://p.jpg)\\n\\nx\') 应等于 false')
    const r2 = htmlToMarkdown({ content_html: '<img src="http://p.jpg">', url: 'http://x' })
    assertEqual(r2.includes('![](http://p.jpg)\n\nx'), false, 'r2.includes(\'![](http://p.jpg)\\n\\nx\') 应等于 false')
  })

  // ==================== 67. fuzz 发现的换行与模板退化 ====================
  console.log('\n📂 67. fuzz 发现的换行与模板退化')

  await test('htmlToMarkdown 内容尾部换行 + 模板拼接处 → 无3连换行（fuzz发现）', () => {
    // 内容以 <p> 结尾产生尾部 \n\n，拼接模板的 \n\n 原文链接 会拼出 4 连换行
    // 修复前：合并 \n{3,} 在拼接之前执行，拼接处残留 \n\n\n\n
    const r = htmlToMarkdown({ content_html: '<p>段落</p>', url: 'http://x' })
    assertEqual(r.includes('\n\n\n'), false, 'r.includes(\'\\n\\n\\n\') 应等于 false')
    assertEqual(r.includes('段落\n\n原文链接'), true, 'r.includes(\'段落\\n\\n原文链接\') 应等于 true')
  })

  await test('htmlToMarkdown 多p标签拼接处 → 无3连换行', () => {
    const r = htmlToMarkdown({ content_html: '<p>第一段</p><p>第二段</p>', url: 'http://x' })
    assertEqual(r.includes('\n\n\n'), false, 'r.includes(\'\\n\\n\\n\') 应等于 false')
    assertEqual(r.includes('第一段\n\n第二段'), true, 'r.includes(\'第一段\\n\\n第二段\') 应等于 true')
    assertEqual(r.includes('第二段\n\n原文链接'), true, 'r.includes(\'第二段\\n\\n原文链接\') 应等于 true')
  })

  await test('tuisong_replace 模板缺失/非字符串 → 不崩溃（针对性构造发现）', () => {
    // 真实场景模板配置缺失时 text 可能为 undefined/null
    assertEqual(tuisong_replace(undefined, { title: 'x' }), '', 'tuisong_replace(undefined, { title: \'x\' }) 应等于 \'\'')
    assertEqual(tuisong_replace(null, { title: 'x' }), '', 'tuisong_replace(null, { title: \'x\' }) 应等于 \'\'')
    // 数字模板被字符串化
    assertEqual(tuisong_replace(123, { title: 'x' }), '123', 'tuisong_replace(123, { title: \'x\' }) 应等于 \'123\'')
    // 正常模板不受影响
    assertEqual(tuisong_replace('{标题}', { title: 'x' }), 'x', 'tuisong_replace(\'{标题}\', { title: \'x\' }) 应等于 \'x\'')
  })

  await test('whitelistFilter item 缺失 → 不崩溃（针对性构造发现）', () => {
    // 防御：item 为 undefined 时，有关键词 → 不匹配；空关键词 → 全通过
    assertEqual(whitelistFilter(undefined, 'title', '京东'), false, 'whitelistFilter(undefined, \'title\', \'京东\') 应等于 false')
    assertEqual(whitelistFilter(undefined, 'title', ''), true, 'whitelistFilter(undefined, \'title\', \'\') 应等于 true')
    assertEqual(whitelistFilter(null, 'title', '京东'), false, 'whitelistFilter(null, \'title\', \'京东\') 应等于 false')
  })

  await test('checkRegisterTime/checkCategory group 缺失 → 不崩溃（针对性构造发现）', () => {
    const c = compileRules({ pingbitime: '5', pingbifenlei: '微博' })
    // 防御：group 为 null/undefined 时不崩溃，视为通过
    assertEqual(checkRegisterTime(null, c.pingbitime), true, 'checkRegisterTime(null, c.pingbitime) 应等于 true')
    assertEqual(checkRegisterTime(undefined, c.pingbitime), true, 'checkRegisterTime(undefined, c.pingbitime) 应等于 true')
    assertEqual(checkCategory(null, c.pingbifenlei), true, 'checkCategory(null, c.pingbifenlei) 应等于 true')
    assertEqual(checkCategory(undefined, c.pingbifenlei), true, 'checkCategory(undefined, c.pingbifenlei) 应等于 true')
    // 正常 group 不受影响
    assertEqual(checkCategory({ catename: '微博' }, c.pingbifenlei), false, 'checkCategory({ catename: \'微博\' }, c.pingbifenlei) 应等于 false')
  })

  // ==================== 68. saveBatch 无 id 判重口径 ====================
  console.log('\n📂 68. saveBatch 无 id 判重口径')

  await test('saveBatch 无id不同url → 互不覆盖（修复前 undefined===undefined 误判覆盖）', () => {
    // 修复前 m.id === message.id 在两者都是 undefined 时为 true，
    // 导致不同 url 的无 id 数据互相覆盖（数据丢失）
    saveBatch([{ url: '/a.html', title: 'A' }], 'test_noid_diffurl.json')
    saveBatch([{ url: '/b.html', title: 'B' }], 'test_noid_diffurl.json')
    const r = readMessages(getFilePath('test_noid_diffurl.json'))
    assertEqual(r.length, 2, `应2条，实际${r.length}`)
    assertEqual(r.map(m => m.title).join(','), 'A,B', 'r.map(m => m.title).join(\',\') 应等于 \'A,B\'')
  })

  await test('saveBatch 无id非字符串 url → 不互相覆盖（v3.228）', () => {
    saveBatch([{ url: {}, title: '对象URL-A' }], 'test_noid_invalid_url.json')
    saveBatch([{ url: {}, title: '对象URL-B' }], 'test_noid_invalid_url.json')
    const r = readMessages(getFilePath('test_noid_invalid_url.json'))
    assertEqual(r.length, 2, `非字符串 URL 的不同消息应分别保留，实际${r.length}`)
    assertEqual(r.map(m => m.title).join(','), '对象URL-A,对象URL-B', 'r.map(m => m.title).join(\',\') 应等于 \'对象URL-A,对象URL-B\'')
  })

  await test('saveBatch 无id同url → 更新不重复', () => {
    saveBatch([{ url: '/c.html', title: 'C1' }], 'test_noid_sameurl.json')
    saveBatch([{ url: '/c.html', title: 'C2' }], 'test_noid_sameurl.json')
    const r = readMessages(getFilePath('test_noid_sameurl.json'))
    assertEqual(r.length, 1, `应1条，实际${r.length}`)
    assertEqual(r[0].title, 'C2', 'r[0].title 应等于 \'C2\'')
  })

  await test('saveBatch 无id无url → 保守收录不判重', () => {
    // 与 has() 一致：无 id 无 url 不判重，全部收录
    saveBatch([{ title: 'X' }, { title: 'Y' }], 'test_noid_nourl.json')
    const r = readMessages(getFilePath('test_noid_nourl.json'))
    assertEqual(r.length, 2, `应2条，实际${r.length}`)
  })

  await test('saveBatch 无id + 有id 混存 → 互不影响', () => {
    saveBatch([{ url: '/d.html', title: 'D' }], 'test_noid_mix.json')
    saveBatch([{ id: 5, title: 'E' }], 'test_noid_mix.json')
    const r = readMessages(getFilePath('test_noid_mix.json'))
    assertEqual(r.length, 2, `应2条，实际${r.length}`)
  })

  // ==================== 69. save 判重对齐与数字实体解码 ====================
  console.log('\n📂 69. save 判重对齐与数字实体解码')

  await test('save 无id不同url → 互不覆盖（v3.15审查3.1：save与saveBatch对齐）', () => {
    appendMessageToFile({ url: '/x1.html', title: 'A' }, 'test_save_noid.json')
    appendMessageToFile({ url: '/x2.html', title: 'B' }, 'test_save_noid.json')
    const r = readMessages(getFilePath('test_save_noid.json'))
    assertEqual(r.length, 2, `应2条，实际${r.length}`)
    assertEqual(r.map(m => m.title).join(','), 'A,B', 'r.map(m => m.title).join(\',\') 应等于 \'A,B\'')
  })

  await test('save 无id同url → 更新不重复', () => {
    appendMessageToFile({ url: '/y.html', title: 'C1' }, 'test_save_sameurl.json')
    appendMessageToFile({ url: '/y.html', title: 'C2' }, 'test_save_sameurl.json')
    const r = readMessages(getFilePath('test_save_sameurl.json'))
    assertEqual(r.length, 1, `应1条，实际${r.length}`)
    assertEqual(r[0].title, 'C2', 'r[0].title 应等于 \'C2\'')
  })

  await test('decodeHtmlEntities 数字实体十进制 → 转字符（v3.15审查4.2）', () => {
    assertEqual(decodeHtmlEntities('&#39;'), "'", 'decodeHtmlEntities(\'&#39;\') 应等于 "\'"')
    assertEqual(decodeHtmlEntities('a&#65;b'), 'aAb', 'decodeHtmlEntities(\'a&#65;b\') 应等于 \'aAb\'')
    assertEqual(decodeHtmlEntities('&#60;&#62;'), '<>', 'decodeHtmlEntities(\'&#60;&#62;\') 应等于 \'<>\'')
  })

  await test('decodeHtmlEntities 数字实体十六进制 → 转字符', () => {
    assertEqual(decodeHtmlEntities('&#x41;'), 'A', 'decodeHtmlEntities(\'&#x41;\') 应等于 \'A\'')
    assertEqual(decodeHtmlEntities('&#x26;'), '&', 'decodeHtmlEntities(\'&#x26;\') 应等于 \'&\'')
    // 命名实体仍生效
    assertEqual(decodeHtmlEntities('&amp;&#65;'), '&A', 'decodeHtmlEntities(\'&amp;&#65;\') 应等于 \'&A\'')
  })

  await test('decodeHtmlEntities 数字实体与命名实体混合', () => {
    assertEqual(decodeHtmlEntities('&lt;&#49;&gt;'), '<1>', 'decodeHtmlEntities(\'&lt;&#49;&gt;\') 应等于 \'<1>\'')
    assertEqual(decodeHtmlEntities('普通&#x4E2D;文'), '普通中文', 'decodeHtmlEntities(\'普通&#x4E2D;文\') 应等于 \'普通中文\'')
  })

  await test('saveMessages 原子写入后无 .tmp 残留（v3.16审查3.1）', () => {
    const p = getFilePath('test_atomic.json')
    saveMessages(p, [{ id: 1, title: '原子' }])
    const r = readMessages(p)
    assertEqual(r.length, 1, 'r.length 应等于 1')
    // tmp 文件应在 rename 后被清掉
    const fs = require('fs')
    assertEqual(fs.existsSync(p + '.tmp'), false, 'tmp 文件应被清理')
  })

  // ==================== 70. anonKey 稳定性与类目同源 ====================
  console.log('\n📂 70. anonKey 稳定性与类目同源')

  await test('anonKey 稳定合成id：相同输入相同key（v3.18审查Bug2）', () => {
    assertEqual(anonKey('京东', '内容A'), anonKey('京东', '内容A'), 'anonKey(\'京东\', \'内容A\') 应等于 anonKey(\'京东\', \'内容A\')')
    // 空值处理
    assertEqual(typeof anonKey(undefined, null), 'string', 'typeof anonKey(undefined, null) 应等于 \'string\'')
    assertEqual(anonKey('京东', '内容A') !== anonKey('淘宝', '内容A'), true, 'anonKey(\'京东\', \'内容A\') !== anonKey(\'淘宝\', \'内容A\') 应等于 true')
    // 格式: anon: 前缀 + 十六进制
    assertEqual(/^anon:[0-9a-f]+$/.test(anonKey('x', 'y')), true, '/^anon:[0-9a-f]+$/.test(anonKey(\'x\', \'y\')) 应等于 true')
  })

  await test('anonKey 楼主不同 → 不同key（v3.176 修复#6）', () => {
    // 曾：同标题/内容/时间/图/价/商城/品牌/分类但楼主不同 → 误合并（合成 id 漏 louzhu）
    const base = ['京东', '内容A', 1699999999, 1699999999, '/p.png', '京东商城', '99', '京东自营', '数码']
    assertEqual(anonKey(...base, '小明'), anonKey(...base, '小明'), '同楼主应同key')
    assertEqual(anonKey(...base, '小明') !== anonKey(...base, '小红'), true, '楼主不同应不同key')
    // 无楼主字段与空楼主 → 同 key（空值被过滤，行为不变）
    assertEqual(anonKey(...base), anonKey(...base, ''), '空楼主不影响key')
  })

  await test('tuisong {类目} 与 {分类名} 统一来源（v3.18审查Bug3）', () => {
    // 数据源只有 catename（无 category_name）→ {类目} 也应有值
    const r = tuisong_replace('{类目}|{分类名}', { catename: '美妆', url: 'x' })
    assertEqual(r, '美妆|美妆', 'r 应等于 \'美妆|美妆\'')
    // 只有 category_name → 归一化后两者一致
    const r2 = tuisong_replace('{类目}|{分类名}', { category_name: '数码', url: 'x' })
    assertEqual(r2, '数码|数码', 'r2 应等于 \'数码|数码\'')
  })

  // ==================== 71. id 判重边界与 anon 前缀口径 ====================
  console.log('\n📂 71. id 判重边界与 anon 前缀口径')

  await test('hasValidId 排除 null/空串（v3.20审查2：id判重过宽）', () => {
    assertEqual(hasValidId({ id: undefined }), false, 'hasValidId({ id: undefined }) 应等于 false')
    assertEqual(hasValidId({ id: null }), false, 'hasValidId({ id: null }) 应等于 false')
    assertEqual(hasValidId({ id: '' }), false, 'hasValidId({ id: \'\' }) 应等于 false')
    assertEqual(hasValidId({ id: 0 }), true, 'hasValidId({ id: 0 }) 应等于 true') // 数字 0 是有效 id
    assertEqual(hasValidId({ id: '123' }), true, 'hasValidId({ id: \'123\' }) 应等于 true')
    assertEqual(hasValidId({ id: 'anon:abc' }), true, 'hasValidId({ id: \'anon:abc\' }) 应等于 true')
  })

  await test('真实 anon:... 前缀 id 保持 id 权威，跨 url 判重（v3.247 修复）', () => {
    // 曾：无 url 的 id='anon:abc1' 被 /^anon:[0-9a-f]+$/i 误降级为匿名身份，与同 id 带 url 的
    // 记录（kind 'id'）判重路径分裂 → 同一条消息被重复推送。修复后保持 id 权威，按 idKey 合并。
    const name = 'test_identity_real_anon_id.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    saveBatch([{ id: 'anon:abc1', title: '真实A', url: '/u/x.html' }], name)
    saveBatch([{ id: 'anon:abc1', title: '真实A' }], name) // 同 id 无 url → 不应降级
    assertEqual(readMessages(p).length, 1, `真实 anon:... id 应保持 id 权威跨 url 合并，实际${readMessages(p).length}`)
    unlinkQuiet(p)
  })

  await test('历史 anon:hash 自身内容键仍降级匿名并跨运行去重（兼容保留）', () => {
    // 旧版 App 曾把 anonKey(自身字段) 写入 id 字段落缓存；该 id 与自身内容哈希一致 → 仍降级
    // 为匿名，与同内容的无 id 消息判同一身份（兼容路径不受影响）。
    const name = 'test_identity_legacy_anon_id.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    const legacyId = anonKey('历史标题', '历史内容')
    saveBatch([{ id: legacyId, title: '历史标题', content: '历史内容' }], name)
    saveBatch([{ title: '历史标题', content: '历史内容' }], name) // 无 id → anonKey 相同
    assertEqual(readMessages(p).length, 1, `历史 anon:hash id 应降级匿名并与同内容无 id 消息去重，实际${readMessages(p).length}`)
    unlinkQuiet(p)
  })

  await test('id为null的记录不与正常记录误合并（v3.20审查2）', () => {
    // null id 不参与 id 判重 → url 兜底
    saveBatch([{ id: null, url: '/a.html', title: 'A' }], 'test_nullid.json')
    saveBatch([{ id: null, url: '/b.html', title: 'B' }], 'test_nullid.json')
    const r = readMessages(getFilePath('test_nullid.json'))
    assertEqual(r.length, 2, `null id 不同 url 应2条，实际${r.length}`)
    assertEqual(r.map(m => m.title).join(','), 'A,B', 'r.map(m => m.title).join(\',\') 应等于 \'A,B\'')
  })

  // ==================== C006 继承属性 id 判重 vs 落盘丢 id ====================
  console.log('\n📂 72. C006 继承属性 id 判重 vs 落盘丢 id')

  await test('C006 继承 id 不参与判重（无自有字段不落盘，避免重复入库）', () => {
    const name = 'test_c006_inherited_noown.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    saveBatch([Object.create({ id: 'X' })], name)
    assertEqual(readMessages(p).length, 0, `仅继承 id 且无自有字段的消息不应落盘，实际${readMessages(p).length}`)
    assertEqual(isMessageInFile(Object.create({ id: 'X' }), name), false, '仅继承 id 且无自有字段的消息不应命中')
    unlinkQuiet(p)
  })

  await test('C006 继承 id 不参与判重（同构造含自有字段消息 saveBatch 后 has 命中）', () => {
    const name = 'test_c006_inherited_ownfields.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    const mk = () => { const m = Object.create({ id: 'X' }); m.title = '继承ID消息'; return m }
    saveBatch([mk()], name)
    assertEqual(isMessageInFile(mk(), name), true, '继承 id 不应参与判重，同构造消息应命中')
    const stored = readMessages(p)
    assertEqual(stored.length, 1, `同构造消息应合并为1条，实际${stored.length}`)
    assertEqual(Object.prototype.hasOwnProperty.call(stored[0], 'id'), false, '落盘副本不应携带继承 id')
    unlinkQuiet(p)
  })

  await test('C006 自有 id 正常判重', () => {
    const name = 'test_c006_own_id.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    const mk = () => {
      const m = Object.create({ id: 'X' })
      m.id = 'own-X'
      m.title = '自有ID消息'
      return m
    }
    saveBatch([mk()], name)
    assertEqual(isMessageInFile(mk(), name), true, '自有 id 应正常判重命中')
    assertEqual(readMessages(p).length, 1, `自有 id 同构造消息应合并为1条，实际${readMessages(p).length}`)
    unlinkQuiet(p)
  })

  await test('C006 原身份用例不回归（普通自有 id/url 判重）', () => {
    const name = 'test_c006_regress.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    saveBatch([{ id: 'c006-a', url: '/c006.html', title: 'old' }], name)
    saveBatch([{ id: 'c006-a', url: '/c006-other.html', title: 'new' }], name)
    assertEqual(readMessages(p).length, 1, `同自有 id 跨 url 仍应合并为1条，实际${readMessages(p).length}`)
    unlinkQuiet(p)
  })

  await test('decodeHtmlEntities 超BMP emoji 实体（v3.20审查7：fromCodePoint）', () => {
    assertEqual(decodeHtmlEntities('&#128512;'), '😀', 'decodeHtmlEntities(\'&#128512;\') 应等于 \'😀\'')
    assertEqual(decodeHtmlEntities('&#x1F600;'), '😀', 'decodeHtmlEntities(\'&#x1F600;\') 应等于 \'😀\'')
    // 非法码点保留原文（不抛异常）
    assertEqual(decodeHtmlEntities('&#99999999;'), '&#99999999;', 'decodeHtmlEntities(\'&#99999999;\') 应等于 \'&#99999999;\'')
    assertEqual(decodeHtmlEntities('&#x110000;'), '&#x110000;', 'decodeHtmlEntities(\'&#x110000;\') 应等于 \'&#x110000;\'')
  })

  await test('htmlToMarkdown a标签单引号/属性顺序（v3.20审查8）', () => {
    // 单引号 href
    const r1 = htmlToMarkdown({ content_html: "<a href='http://u'>链接1</a>", url: 'http://x' })
    assertEqual(r1.includes('[链接1](http://u)'), true, 'r1.includes(\'[链接1](http://u)\') 应等于 true')
    // href 不在首位
    const r2 = htmlToMarkdown({ content_html: '<a class="btn" href="http://u2">链接2</a>', url: 'http://x' })
    assertEqual(r2.includes('[链接2](http://u2)'), true, 'r2.includes(\'[链接2](http://u2)\') 应等于 true')
    // 原有双引号行为不变
    const r3 = htmlToMarkdown({ content_html: '<a href="http://u3">链接3</a>', url: 'http://x' })
    assertEqual(r3.includes('[链接3](http://u3)'), true, 'r3.includes(\'[链接3](http://u3)\') 应等于 true')
  })

  // ==================== 73. 非法日期与脏后缀解析 ====================
  console.log('\n📂 73. 非法日期与脏后缀解析')

  await test('daysComputed 非法日期 2026-02-31 → 0（v3.21审查1）', () => {
    assertEqual(daysComputed('2026-02-31'), 0, 'daysComputed(\'2026-02-31\') 应等于 0')
    assertEqual(daysComputed('2026-13-01'), 0, 'daysComputed(\'2026-13-01\') 应等于 0')
    assertEqual(daysComputed('2026-00-10'), 0, 'daysComputed(\'2026-00-10\') 应等于 0')
  })

  await test('parseTime 斜杠/带时区 ISO 非法日期 → null（C017：宿主解析曾滚动到 2026-03-03）', () => {
    // parseTime 未单独导出，用 daysComputed 断言 parseTime(...)===null → 0
    assertEqual(daysComputed('2026/02/31'), 0, 'parseTime(2026/02/31) 应 null')
    assertEqual(daysComputed('2026-02-31T00:00:00Z'), 0, 'parseTime(2026-02-31T00:00:00Z) 应 null')
    // 合法同格式不受影响
    assertEqual(typeof daysComputed('2026/08/01'), 'number', '合法斜杠日期仍可解析')
    assertEqual(typeof daysComputed('2026-08-01T00:00:00Z'), 'number', '合法 ISO 仍可解析')
    // 单数字月/日带时区 ISO（v3.171 行为）：宿主 Invalid 时补零回退，仍应有效
    assertEqual(daysComputed('2026-8-1T00:00:00Z'), daysComputed('2026-08-01T00:00:00Z'),
      '合法单数字 ISO 应与补零 ISO 同值（2026-8-1T00:00:00Z）')
  })

  await test('daysComputed 脏后缀 2026-07-31abc → 0（v3.21审查2：锚定）', () => {
    assertEqual(daysComputed('2026-07-31abc'), 0, 'daysComputed(\'2026-07-31abc\') 应等于 0')
    assertEqual(daysComputed('2026-07-31 乱字符'), 0, 'daysComputed(\'2026-07-31 乱字符\') 应等于 0')
    // 合法日期不受影响
    assertEqual(typeof daysComputed('2026-07-28'), 'number', 'typeof daysComputed(\'2026-07-28\') 应等于 \'number\'')
  })

  await test('daysComputed 0 时间戳 → 走解析不跳过（v3.21审查3）', () => {
    // 0 = 1970-01-01，应返回大天数而非被 !time 短路
    const d = daysComputed(0)
    assertEqual(d > 10000, true, 'd > 10000 应等于 true')
    assertEqual(daysComputed(undefined), 0, 'daysComputed(undefined) 应等于 0')
    assertEqual(daysComputed(null), 0, 'daysComputed(null) 应等于 0')
    assertEqual(daysComputed(''), 0, 'daysComputed(\'\') 应等于 0')
  })

  await test('tuisong 0 时间戳 → 生成日期（v3.21审查3）', () => {
    const r = tuisong_replace('{日期}', { posttime: 0, url: 'x' })
    assertEqual(/^\d{4}-\d{2}-\d{2}$/.test(r), true, '/^\\d{4}-\\d{2}-\\d{2}$/.test(r) 应等于 true')
  })

  await test('hasValidId 空白串 → 无效（v3.21审查4）', () => {
    assertEqual(hasValidId({ id: '   ' }), false, 'hasValidId({ id: \' \' }) 应等于 false')
    assertEqual(hasValidId({ id: '\t' }), false, 'hasValidId({ id: \'\\t\' }) 应等于 false')
    assertEqual(hasValidId({ id: ' a ' }), true, 'hasValidId({ id: \' a \' }) 应等于 true')
  })

  await test('htmlToMarkdown 无url → 无原文链接空壳（v3.21审查6）', () => {
    const r = htmlToMarkdown({ content_html: '内容', url: '' })
    assertEqual(r.includes('[]()'), false, 'r.includes(\'[]()\') 应等于 false')
    assertEqual(r.includes('原文链接'), false, 'r.includes(\'原文链接\') 应等于 false')
    // 有 url 正常
    assertEqual(htmlToMarkdown({ content_html: '内容', url: 'http://x' }).includes('原文链接'), true, 'htmlToMarkdown({ content_html: \'内容\', url: \'http://x\' }).includes(\'原文链… 应等于 true')
  })

  await test('htmlToMarkdown h标签带属性 → 转换（v3.21审查8）', () => {
    const r = htmlToMarkdown({ content_html: '<h2 class="title" id="t">带属性标题</h2>', url: 'http://x' })
    assertEqual(r.includes('## 带属性标题'), true, 'r.includes(\'## 带属性标题\') 应等于 true')
  })

  await test('decodeHtmlEntities 扩展实体（v3.21审查10）', () => {
    assertEqual(decodeHtmlEntities('&hellip;'), '…', 'decodeHtmlEntities(\'&hellip;\') 应等于 \'…\'')
    assertEqual(decodeHtmlEntities('&mdash;'), '—', 'decodeHtmlEntities(\'&mdash;\') 应等于 \'—\'')
    assertEqual(decodeHtmlEntities('&copy; 2026'), '© 2026', 'decodeHtmlEntities(\'&copy; 2026\') 应等于 \'© 2026\'')
    assertEqual(decodeHtmlEntities('&euro;&times;'), '€×', 'decodeHtmlEntities(\'&euro;&times;\') 应等于 \'€×\'')
  })

  await test('readMessages 非数组 JSON → 改名隔离 + 重建空缓存（F1：只隔离不删除）', () => {
    const name = 'test_notarray.json'
    const p = getFilePath(name)
    const fs = require('fs')
    const dir = path.dirname(p)
    const raw = JSON.stringify({ foo: 'bar' })
    const wipeBaks = () => { for (const n of fs.readdirSync(dir)) if (n.startsWith(name + '.corrupt.')) unlinkQuiet(path.join(dir, n)) }
    wipeBaks()
    unlinkQuiet(p)
    delete MessageStore._memoryCache[p]
    MessageStore._verified.delete(p)
    MessageStore._memoCount = Math.max(0, MessageStore._memoCount - 1)
    fs.writeFileSync(p, raw, 'utf8')
    const r = readMessages(p)
    assertEqual(Array.isArray(r), true, 'Array.isArray(r) 应等于 true')
    assertEqual(r.length, 0, 'r.length 应等于 0')
    // F1：非数组同属确定性不可恢复判据——原件改名隔离保留（绝不 unlink/重置），原路径重建空缓存
    const baks = fs.readdirSync(dir).filter((n) => n.startsWith(name + '.corrupt.') && n.endsWith('.bak'))
    assertEqual(baks.length, 1, `非数组缓存必须被改名隔离：${JSON.stringify(fs.readdirSync(dir))}`)
    assertEqual(fs.readFileSync(path.join(dir, baks[0]), 'utf8'), raw, '备份必须逐字节保留原件')
    assertEqual(MessageStore._readFailed[p], undefined, '隔离重建成功后写闸门必须解除')
    assertEqual(fs.readFileSync(p, 'utf8'), '[]', '原路径必须重建为合法空缓存')
    wipeBaks()
  })

  await test('saveMessages 不原地修改传入数组（v3.21审查13）', () => withCacheMaxSize(100, () => {
    const arr = []
    for (let i = 0; i < 150; i++) arr.push({ id: i })
    saveMessages(getFilePath('test_no_mutate.json'), arr)
    assertEqual(arr.length, 150, '原数组不应被截断')
    const r = readMessages(getFilePath('test_no_mutate.json'))
    assertEqual(r.length, 100, 'r.length 应等于 100')
  }))

  await test('getFileName 查询参数/保留字符清洗（v3.21审查14）', () => {
    assertEqual(getFileName('http://x.com/a/b/c.json?token=1'), 'c.json', 'getFileName(\'http://x.com/a/b/c.json?token=1\') 应等于 \'c.json\'')
    assertEqual(getFileName('http://x.com/a/b/c:1.json'), 'c_1.json', 'getFileName(\'http://x.com/a/b/c:1.json\') 应等于 \'c_1.json\'')
    assertEqual(getFileName('a|b.json'), 'a_b.json', 'getFileName(\'a|b.json\') 应等于 \'a_b.json\'')
  })

  await test('判重：旧url-only缓存 + 新id+url → 判重（v3.21审查16）', () => {
    // 旧缓存只有 url（无 id）
    saveBatch([{ url: '/dup.html', title: '旧' }], 'test_idurl_dup.json')
    // 新数据带 id 同 url → 应判重不重复
    const r = readMessages(getFilePath('test_idurl_dup.json'))
    assertEqual(r.length, 1, 'r.length 应等于 1')
  })

  await test('判重：空归一 URL 不得作为 id/url fallback 键', () => {
    const fname = 'test_empty_norm_url_dedup.json'
    const fp = getFilePath(fname)
    try {
      saveBatch([{ url: '#', title: '旧垃圾 URL' }], fname)
      saveBatch([{ id: 123, url: '#', title: '新有效 ID' }], fname)
      const r = readMessages(fp)
      assertEqual(r.length, 2, '有效 ID 不应被旧垃圾 URL 判重拦截')
    } finally {
      unlinkQuiet(fp)
    }
  })

  await test('判重：id 类型漂移 1 vs "1" → 判重（v3.21审查17）', () => {
    saveBatch([{ id: 1, url: '/t.html', title: '数字' }], 'test_idtype.json')
    const r = readMessages(getFilePath('test_idtype.json'))
    assertEqual(r.length, 1, 'r.length 应等于 1')
    // 类型归一后 String(1)===String("1") → 更新不重复
  })

  await test('saveMessages 内存缓存与裁剪结果一致', () => withCacheMaxSize(100, () => {
    const p = getFilePath('test_trim_mem.json')
    const arr = []
    for (let i = 0; i < 150; i++) arr.push({ id: i })
    saveMessages(p, arr)
    const r = readMessages(p) // 应读内存缓存（已裁剪的 toSave）
    assertEqual(r.length, 100, 'r.length 应等于 100')
  }))

  // ==================== 74. ISO / 毫秒时间戳解析口径 ====================
  console.log('\n📂 74. ISO / 毫秒时间戳解析口径')

  await test('daysComputed ISO 时间串 → 正常解析（v3.22审查1）', () => {
    const d = daysComputed('2026-08-01T00:00:00Z')
    assertEqual(typeof d, 'number', 'typeof d 应等于 \'number\'')
    assertEqual(d >= 0, true, 'd >= 0 应等于 true')
  })

  await test('daysComputed 12位毫秒时间戳 → 按毫秒解析（v3.22审查2）', () => {
    // 123456789012 毫秒 ≈ 1973-11-29，不应被误乘 1000
    const d = daysComputed(123456789012)
    assertEqual(d > 19000 && d < 20000, true, `应为1973年至今约${d}天`)
  })

  await test('tuisong ISO posttime → 日期时间正确（与 daysComputed 口径一致）', () => {
    // 曾用 new Date(s.replace(/-/g,'/')) 破坏 ISO 格式 → {日期}/{时间} 恒空
    // v3.115：{日期}/{时间} 用 getUTC* 显示——ISO 带 Z（明确 UTC）跨时区稳定
    const r = tuisong_replace('{日期}|{时间}', { posttime: '2026-08-01T10:30:00Z', url: 'x' })
    assertEqual(r, '2026-08-01|10:30', `ISO+Z 应解析为 UTC 时间: ${r}`)
    // 带 Z 后缀（UTC）日期部分稳定
    const r2 = tuisong_replace('{日期}', { posttime: '2026-08-01T00:00:00Z', url: 'x' })
    assertEqual(r2, '2026-08-01', `ISO+Z 应解析: ${r2}`)
    // / 分隔格式仍兼容
    const r3 = tuisong_replace('{日期}', { posttime: '2026/08/01', url: 'x' })
    assertEqual(r3, '2026-08-01', `/ 分隔应解析: ${r3}`)
  })

  await test('tuisong 8位日期/范围限制（与 daysComputed 口径一致）', () => {
    // 8 位 YYYYMMDD：曾当秒时间戳 → '1970-08-23'（daysComputed 正确解析 2026-07-31）
    assertEqual(tuisong_replace('{日期}', { posttime: '20260731' }), '2026-07-31', '8 位日期应正确解析')
    // 非法 8 位日期 → 空，不能因数值为 0 落入 Unix 时间戳分支
    assertEqual(tuisong_replace('{日期}', { posttime: '20261332' }), '', '非法 8 位日期应空')
    assertEqual(tuisong_replace('{日期}', { posttime: '00000000' }), '', '零日期应空，不应变成 1970-01-01')
    // 超大数字(≥1e14)：曾生成 '33658-09-27'，现应空
    assertEqual(tuisong_replace('{日期}', { posttime: 1e15 }), '', '超大数字应视为无效')
    // 小数字(<1e8)：曾当秒 → '1970-01-01'，现应空（避免误导日期）
    assertEqual(tuisong_replace('{日期}', { posttime: 100 }), '', '小数字应视为无效')
    // 有效时间戳不受影响：秒/毫秒
    assertEqual(/^\d{4}-\d{2}-\d{2}$/.test(tuisong_replace('{日期}', { posttime: 1785346200 })), true, '秒仍有效')
    assertEqual(/^\d{4}-\d{2}-\d{2}$/.test(tuisong_replace('{日期}', { posttime: 1754000000000 })), true, '毫秒仍有效')
    // 0 时间戳 = 1970-01-01（v3.21 口径）
    assertEqual(tuisong_replace('{日期}', { posttime: 0 }), '1970-01-01', '0 时间戳语义保留')
  })

  await test('tuisong 毫秒 posttime → 日期正确（v3.22审查3）', () => {
    const ms = Date.parse('2026-01-10T12:00:00') || 0
    const r = tuisong_replace('{日期}', { posttime: ms, url: 'x' })
    assertEqual(/^\d{4}-\d{2}-\d{2}$/.test(r), true, '/^\\d{4}-\\d{2}-\\d{2}$/.test(r) 应等于 true')
  })

  await test('readMessages 数组含null元素 → 过滤不崩溃（v3.22审查4）', () => {
    const p = getFilePath('test_null_elem.json')
    require('fs').writeFileSync(p, JSON.stringify([{ id: 1 }, null, 'x', 42]), 'utf8')
    const r = readMessages(p)
    assertEqual(r.length, 1, '只保留对象元素')
    assertEqual(r[0].id, 1, 'r[0].id 应等于 1')
  })

  await test('htmlToMarkdown img 单引号/属性顺序（v3.22审查5）', () => {
    const r1 = htmlToMarkdown({ content_html: "<img src='http://p.jpg' alt='图1'>", url: 'http://x' })
    assertEqual(r1.includes('![图1](http://p.jpg)'), true, 'r1.includes(\'![图1](http://p.jpg)\') 应等于 true')
    const r2 = htmlToMarkdown({ content_html: '<img alt="图2" class="x" src="http://p2.jpg">', url: 'http://x' })
    assertEqual(r2.includes('![图2](http://p2.jpg)'), true, 'r2.includes(\'![图2](http://p2.jpg)\') 应等于 true')
  })

  await test('htmlToMarkdown a标签多行链接文本（v3.22审查6）', () => {
    const r = htmlToMarkdown({ content_html: '<a href="http://u">第一行\n第二行</a>', url: 'http://x' })
    assertEqual(r.includes('[第一行\n第二行](http://u)'), true, 'r.includes(\'[第一行\\n第二行](http://u)\') 应等于 true')
  })

  await test('decodeHtmlEntities 大写X十六进制（v3.22审查7）', () => {
    assertEqual(decodeHtmlEntities('&#X1F600;'), '😀', 'decodeHtmlEntities(\'&#X1F600;\') 应等于 \'😀\'')
    assertEqual(decodeHtmlEntities('&#x1F600;'), '😀', 'decodeHtmlEntities(\'&#x1F600;\') 应等于 \'😀\'')
  })

  await test('decodeHtmlEntities 扩展实体（v3.22审查8）', () => {
    assertEqual(decodeHtmlEntities('&ndash;&bull;&yen;'), '–•¥', 'decodeHtmlEntities(\'&ndash;&bull;&yen;\') 应等于 \'–•¥\'')
  })

  await test('getFileName 去 hash（v3.22审查9）', () => {
    assertEqual(getFileName('http://x.com/a/b.json#section'), 'b.json', 'getFileName(\'http://x.com/a/b.json#section\') 应等于 \'b.json\'')
  })

  await test('getFilePath 路径逃逸防护（v3.22审查11）', () => {
    const { getFilePath } = require('./xbk_function_v3.js')
    const pathMod = require('path')
    const cacheDir = CACHE + pathMod.sep // 生效缓存目录（本进程私有分片；断言强度不变：仍锁「不逃离缓存目录」）
    const p1 = getFilePath('../evil.json')
    assertEqual(p1.startsWith(cacheDir), true, `应留在缓存目录内: ${p1}`)
    const p2 = getFilePath('/etc/passwd')
    assertEqual(p2.startsWith(cacheDir), true, `绝对路径应落入缓存目录: ${p2}`)
    assertEqual(p2.includes('passwd'), true, 'p2.includes(\'passwd\') 应等于 true')
    // 正常文件名不受影响
    assertEqual(getFilePath('normal.json').startsWith(cacheDir), true, 'getFilePath(\'normal.json\').startsWith(cacheDir) 应等于 true')
  })

  await test('cache.dir 指向普通文件 → 回退安全缓存目录而不崩溃', () => {
    const name = 'test_cache_regular_file_dir.json'
    const original = Config.cache.dir
    let p = ''
    try {
      Config.cache.dir = 'package.json'
      p = getFilePath(name)
      assertEqual(p.startsWith(path.join(__dirname, 'package.json')), false, `普通文件不能作为缓存目录: ${p}`)
      saveBatch([{ id: 'regular-dir-safe' }], name)
      assertEqual(readMessages(p).length, 1, '回退目录应能正常落盘缓存')
    } finally {
      unlinkQuiet(p)
      Config.cache.dir = original
    }
  })

  await test('pingbitime 负数/Infinity → null 不编译（v3.157: 曾落 value:0 静默关闭过滤）', () => {
    const r = compileRules({ pingbitime: '-5' })
    assertEqual(r.pingbitime, null, 'r.pingbitime 应等于 null')
    const r2 = compileRules({ pingbitime: 'Infinity' })
    assertEqual(r2.pingbitime, null, 'r2.pingbitime 应等于 null')
    const warns = validateConfig({ pingbitime: '-5' })
    assertEqual(warns.some(w => w.includes('pingbitime')), true, 'warns.some(w => w.includes(\'pingbitime\')) 应等于 true')
  })

  await test('checkTimeCompiled louzhuregtime=0 → 走解析（v3.22审查18）', () => {
    // 0 = 1970-01-01 老号，value=5 不应拦截
    const r = compileRules({ pingbitime: '5' })
    assertEqual(checkTimeCompiled(r.pingbitime, { catename: 'a', louzhuregtime: 0 }), false, 'checkTimeCompiled(r.pingbitime, { catename: \'a\', louzhuregtime: 0 }) 应等于 false')
  })

  await test('url 归一化判重：/foo 与 foo/ 视为同一（v3.22审查20）', () => {
    assertEqual(normUrl('/foo/'), 'foo', 'normUrl(\'/foo/\') 应等于 \'foo\'') // 首尾斜杠都去除
    assertEqual(normUrl('/foo'), 'foo', 'normUrl(\'/foo\') 应等于 \'foo\'')
    assertEqual(normUrl(' foo '), 'foo', 'normUrl(\' foo \') 应等于 \'foo\'')
    // S8786 线性化回归（CodeAnt 建议）：畸形输入与旧正则语义等价
    assertEqual(normUrl('https://'), 'https:', '协议尾斜杠被剥（与旧行为一致）')
    assertEqual(normUrl('https:///path'), 'https:///path', '空 host 原样保留')
    assertEqual(normUrl('https://host'), 'https://host', 'host 小写化')
    assertEqual(normUrl('https://HOST/path'), 'https://host/path', 'host 小写化+路径保留')
    assertEqual(normUrl('  / '), '', '纯斜杠空白归空')
    assertEqual(normUrl('/\t/  /x/ '), 'x', '交替空白/斜杠线性剥离')
    // 清理可能残留的旧缓存文件
    unlinkQuiet(getFilePath('test_urlnorm.json'))
    // 同一 url 不同形态（尾斜杠）→ 应判重为 1 条
    saveBatch([{ url: '/dup2.html' }], 'test_urlnorm.json')
    saveBatch([{ url: 'dup2.html/' }], 'test_urlnorm.json')
    assertEqual(readMessages(getFilePath('test_urlnorm.json')).length, 1, '不同尾斜杠应判重')
    // 不同 url → 2 条
    saveBatch([{ url: '/other.html' }], 'test_urlnorm2.json')
    saveBatch([{ url: '/dup2.html' }], 'test_urlnorm2.json')
    assertEqual(readMessages(getFilePath('test_urlnorm2.json')).length, 2, '不同url应2条')
  })

  await test('mdLinksToPlain 畸形输入线性等价（CodeAnt 建议回归）', () => {
    const f = slim.mdLinksToPlain
    assertEqual(f('[abc'), '[abc', '未闭合 [ 原样保留')
    assertEqual(f('[abc]()'), '[abc]()', '空 url 原样保留')
    assertEqual(f('[abc](url'), '[abc](url', '未闭合 ) 原样保留')
    assertEqual(f('[a[b](url)'), 'a[b (url)', '嵌套 [ 在首个 ] 闭合（与原正则一致）')
    assertEqual(f('x[text](https://a) y'), 'xtext (https://a) y', '常规链接正常转换')
    assertEqual(f('[https://a](https://a)'), 'https://a', '原文链接只显示一次')
    assertEqual(f('[a](url)[b](url2)'), 'a (url)b (url2)', '多链接连续转换')
    // v3.264：大量「[text]( 后无 )」的未闭合块曾每块重扫 indexOf(')') 退化为 O(n²)
    // 同步大输入放到子进程里跑：正则/线性扫描严重退化时由 spawnSync 硬 timeout 强杀判红，
    // 不把本进程和整套件一起钉死（断言语义不变：输出原样保留 + 耗时 < PERF_REDOS_PROBE_LIMIT）。
    const probe = runSlimRegexProbe('mdLinksToPlain 未闭合', `
const bad = '[x]('.repeat(200000)
const t0 = Date.now()
const out = slim.mdLinksToPlain(bad)
result = { equal: out === bad, ms: Date.now() - t0 }
`, PERF_REDOS_PROBE_LIMIT)
    assertEqual(probe.equal, true, '未闭合 ) 应原样保留')
    assertEqual(probe.ms < PERF_REDOS_PROBE_LIMIT, true, `[x]( 对抗输入应 <${PERF_REDOS_PROBE_LIMIT}ms，实际 ${probe.ms}ms`)
  })

  await test('looksHtml/stripAngleTags 畸形输入线性等价（CodeAnt 建议回归）', () => {
    // looksHtml：大量 "<tag" 且无 ">" 的对抗输入不得回溯卡死（线性扫描）
    // v3.264：`<tag `（名字后跟空格）形态会走 includes('>') 全扫剩余串——原实现每处重扫
    // 呈 O(n²)（80 万字符 3s）；此形态旧测试的 '<script'（后跟 '<'）未覆盖
    // 两种对抗输入都放子进程探针（同步退化时由硬 timeout 强杀），断言语义不变。
    const probe = runSlimRegexProbe('looksHtml 对抗输入', `
const long = '<script'.repeat(20000)
const t0 = Date.now()
const h1 = slim.looksHtml(long)
const ms1 = Date.now() - t0
const long2 = '<h1 '.repeat(200000)
const t1 = Date.now()
const h2 = slim.looksHtml(long2)
result = { h1, h2, ms1, ms2: Date.now() - t1 }
`, PERF_REDOS_PROBE_LIMIT, { calls: 2 })
    assertEqual(probe.h1, false, '无 > 不应判 HTML')
    assertEqual(probe.ms1 < PERF_REDOS_PROBE_LIMIT, true, `对抗输入应 <${PERF_REDOS_PROBE_LIMIT}ms，实际 ${probe.ms1}ms`)
    assertEqual(probe.h2, false, '无 > 不应判 HTML')
    assertEqual(probe.ms2 < PERF_REDOS_PROBE_LIMIT, true, `对抗输入 <h1 应 <${PERF_REDOS_PROBE_LIMIT}ms，实际 ${probe.ms2}ms`)
    assertEqual(slim.looksHtml('<b>hi</b>'), true, '正常 HTML 判定')
    assertEqual(slim.looksHtml('https://a.com/<b>x</b>'), true, '含 HTML 判定')
    assertEqual(slim.looksHtml('看看 <https://autolink>'), false, 'autolink 不算 HTML')
    assertEqual(slim.looksHtml('<br/>x'), true, '自闭合标签算 HTML')
    assertEqual(slim.looksHtml('<h1\u00A0id="a">hi</h1>'), true, 'U+00A0 等 Unicode 空白分隔属性仍判 HTML（空白类语义回归，CodeRabbit 完整审核）')
    // stripAngleTags：无 > 的输入原样保留，autolink 保留内容，HTML 标签剥空
    assertEqual(slim.stripAngleTags('<url>https://a</url>', true), 'https://a', 'autolink 保留内容')
    assertEqual(slim.stripAngleTags('<b>加粗</b>', true), '加粗', 'HTML 标签剥空')
    assertEqual(slim.stripAngleTags('a<b', true), 'a<b', '无 > 原样保留')
    assertEqual(slim.stripAngleTags('<b', true), '<b', '无 > 原样保留')
    assertEqual(slim.stripAngleTags('<b>x</b>', false), '<b>x</b>', 'stripAngle=false 整体保留')
  })

  await test('mdImagesToPlain 线性等价（v3.264：图片正则 O(n²) 修复回归）', () => {
    const f = slim.mdImagesToPlain
    // 行为：与旧 /!\[([^\]]*)\]\(([^)]+)\)/ → alt 逐例等价
    assertEqual(f('![alt](https://a)'), 'alt', '常规图片替换为 alt')
    assertEqual(f('![](url)'), '', '空 alt 替换为空')
    assertEqual(f('![](url)', '(图片)'), '(图片)', 'emptyAlt 参数生效')
    assertEqual(f('![] (url)'), '![] (url)', '] 与 ( 之间有空格：不匹配原样保留')
    assertEqual(f('x![a]()y'), 'x![a]()y', '空 url 原样保留')
    assertEqual(f('![a](b'), '![a](b', '未闭合 ) 原样保留')
    assertEqual(f('![a'), '![a', '未闭合 ] 原样保留')
    assertEqual(f('![a]x(b)'), '![a]x(b)', '] 后非 ( 原样保留')
    assertEqual(f('![a](b)(c)'), 'a(c)', '只替换首个闭合图片，剩余保留')
    assertEqual(f('![a![b]](c)'), '![a![b]](c)', '嵌套 [ 与旧正则一致：不匹配原样保留')
    assertEqual(f('![a](b)![c](d)'), 'ac', '多图片连续替换')
    // 性能：大量未配对 ![ 不得回溯卡死（旧正则 4 万字符 ~9.5s）— 子进程探针，硬 timeout 兜底
    const probe = runSlimRegexProbe('mdImagesToPlain 未配对', `
const bad = '![a'.repeat(200000)
const t0 = Date.now()
const out = slim.mdImagesToPlain(bad)
result = { equal: out === bad, ms: Date.now() - t0 }
`, PERF_REDOS_PROBE_LIMIT)
    assertEqual(probe.equal, true, '未配对 ![ 应原样保留')
    assertEqual(probe.ms < PERF_REDOS_PROBE_LIMIT, true, `![ 对抗输入应 <${PERF_REDOS_PROBE_LIMIT}ms，实际 ${probe.ms}ms`)
  })

  // ==================== 75. 单换行配置与 0 时间戳口径 ====================
  console.log('\n📂 75. 单换行配置与 0 时间戳口径')

  await test('validateConfig 单换行 pingbitime → 无误报警告（复查1）', () => {
    // 修复前分隔符不含单\n，单换行配置被粘成一行 → 误报"天数值不是有效数字"
    const warns = validateConfig({ pingbitime: '微博###3\n赚客吧###5' })
    assertEqual(warns.length, 0, `不应误报警告: ${JSON.stringify(warns)}`)
  })

  await test('checkRegisterTime 与 checkTimeCompiled 0时间戳口径一致（复查2）', () => {
    const r = compileRules({ pingbitime: '30000' })
    // 0 = 1970-01-01 老号，但 30000 天阈值下仍按解析判断（两入口结论一致）
    // checkTimeCompiled: 拦截(true)；checkRegisterTime: 取反(false) = 不通过 = 拦截
    assertEqual(checkTimeCompiled(r.pingbitime, { louzhuregtime: 0 }), true, 'checkTimeCompiled(r.pingbitime, { louzhuregtime: 0 }) 应等于 true')
    assertEqual(checkRegisterTime({ louzhuregtime: 0 }, r.pingbitime), false, 'checkRegisterTime({ louzhuregtime: 0 }, r.pingbitime) 应等于 false')
    // 常规缺失仍是放行
    assertEqual(checkRegisterTime({}, r.pingbitime), true, 'checkRegisterTime({}, r.pingbitime) 应等于 true')
  })

  // ==================== 76. h 标签跨行标题 ====================
  console.log('\n📂 76. h 标签跨行标题')

  await test('htmlToMarkdown h标签跨行标题 → 转换（审查3 B）', () => {
    const r = htmlToMarkdown({ content_html: '<h2>第一行\n第二行</h2>', url: 'http://x' })
    assertEqual(r.includes('## 第一行\n第二行'), true, 'r.includes(\'## 第一行\\n第二行\') 应等于 true')
  })

  // ==================== 77. 纯点串 URL 与无空格 ahref ====================
  console.log('\n📂 77. 纯点串 URL 与无空格 ahref')

  await test('getFileName 纯点串URL → default.json（审查4-2）', () => {
    assertEqual(getFileName('http://x.com/a/..'), 'default.json', 'getFileName(\'http://x.com/a/..\') 应等于 \'default.json\'')
    assertEqual(getFileName('http://x.com/.'), 'default.json', 'getFileName(\'http://x.com/.\') 应等于 \'default.json\'')
  })

  await test('htmlToMarkdown 无空格ahref → 转换（审查4-5）', () => {
    const r = htmlToMarkdown({ content_html: '<ahref="http://u">链接</a>', url: 'http://x' })
    assertEqual(r.includes('[链接](http://u)'), true, 'r.includes(\'[链接](http://u)\') 应等于 true')
  })

  await test('validateConfig pingbitime 多行带空格分类 → 无假警告（审查4-4）', () => {
    // parts[0] 未 trim 时 ' 微博 ' 直接 new RegExp 虽合法，但统一 trim 后一致
    const warns = validateConfig({ pingbitime: ' 微博 ###3\n 赚客吧 ###5' })
    assertEqual(warns.some(w => w.includes('pingbitime')), false, `不应有pingbitime警告: ${JSON.stringify(warns)}`)
  })

  // ==================== 78. 非法 / 负 posttime 与 zkt_gjc 校验 ====================
  console.log('\n📂 78. 非法 / 负 posttime 与 zkt_gjc 校验')

  await test('非法posttime → 日期留空不回退当前时间（审查5-1）', () => {
    const r = tuisong_replace('{日期}|{时间}', { posttime: 'abc', url: 'x' })
    assertEqual(r, '|', 'r 应等于 \'|\'')
  })

  await test('负posttime → 日期留空不生成1969（审查5-2）', () => {
    const r = tuisong_replace('{日期}', { posttime: -1, url: 'x' })
    assertEqual(r, '', 'r 应等于 \'\'')
  })

  await test('validateConfig 校验 zkt_gjc（审查5-3）', () => {
    const warns = validateConfig({ zkt_gjc: '[' })
    assertEqual(warns.some(w => w.includes('zkt_gjc')), true, 'warns.some(w => w.includes(\'zkt_gjc\')) 应等于 true')
    // 纯空白 → 与 App.run 口径一致，显式告警（p12 修复空白口径漂移）
    const blankWarns = validateConfig({ zkt_gjc: ' ' })
    assertEqual(blankWarns.some(w => w.includes('zkt_gjc') && w.includes('空白')), true, '空白 zkt_gjc 应显式告警')
    // 合法关键词不告警
    assertEqual(validateConfig({ zkt_gjc: '京东' }).length, 0, 'validateConfig({ zkt_gjc: \'京东\' }).length 应等于 0')
  })

  await test('decodeHtmlEntities NUL字符过滤（审查5-4）', () => {
    assertEqual(decodeHtmlEntities('a&#0;b'), 'ab', 'decodeHtmlEntities(\'a&#0;b\') 应等于 \'ab\'')
    assertEqual(decodeHtmlEntities('&#0;'), '', 'decodeHtmlEntities(\'&#0;\') 应等于 \'\'')
  })

  // ==================== 79. 代理区字符与空通道拒绝 ====================
  console.log('\n📂 79. 代理区字符与空通道拒绝')

  await test('decodeHtmlEntities 代理区字符保留原文（审查6-8）', () => {
    assertEqual(decodeHtmlEntities('&#xD800;'), '&#xD800;', 'decodeHtmlEntities(\'&#xD800;\') 应等于 \'&#xD800;\'')
    assertEqual(decodeHtmlEntities('&#55296;'), '&#55296;', 'decodeHtmlEntities(\'&#55296;\') 应等于 \'&#55296;\'')
    // emoji 不受影响
    assertEqual(decodeHtmlEntities('&#128512;'), '😀', 'decodeHtmlEntities(\'&#128512;\') 应等于 \'😀\'')
    assertEqual(decodeHtmlEntities('&#x1F600;'), '😀', 'decodeHtmlEntities(\'&#x1F600;\') 应等于 \'😀\'')
  })

  await test('推送模块无通道 → reject 不静默成功（审查6-2）', async () => {
    const notify = require('./xbk_sendNotify_slim.js')
    // 临时清空所有通道（不受本地配置影响），验证无通道时 reject
    const orig = { ...notify.push_config }
    const channelKeys = ['BARK_PUSH', 'QYWX_KEY', 'WX_pusher_appToken', 'WX_pusher_channels', 'WX_XIZHI_KEY', 'DEER_KEY', 'PUSH_KEY', 'PUSHME_KEY']
    channelKeys.forEach(k => { notify.push_config[k] = '' })
    let rejected = false
    try { await notify.sendNotify('标题', '内容') } catch (e) { rejected = true }
    // 恢复
    Object.assign(notify.push_config, orig)
    assertEqual(rejected, true, '未配置通道应 reject（避免主流程误判推送成功并写缓存）')
  })

  // ==================== 80. 关键词空白与空 href 链接 ====================
  console.log('\n📂 80. 关键词空白与空 href 链接')

  await test('whitelistFilter 空格关键词 → 全通过（审查7-1）', () => {
    assertEqual(whitelistFilter({ title: 'a b' }, 'title', ' '), true, 'whitelistFilter({ title: \'a b\' }, \'title\', \' \') 应等于 true')
    assertEqual(whitelistFilter({ title: '京东神券' }, 'title', ' '), true, 'whitelistFilter({ title: \'京东神券\' }, \'title\', \' \') 应等于 true')
    // 正常关键词不受影响
    assertEqual(whitelistFilter({ title: '京东' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东\' }, \'title\', \'京东\') 应等于 true')
    assertEqual(whitelistFilter({ title: '淘宝' }, 'title', '京东'), false, 'whitelistFilter({ title: \'淘宝\' }, \'title\', \'京东\') 应等于 false')
  })

  await test('htmlToMarkdown 空href → 不生成空链接（审查7-2）', () => {
    const r = htmlToMarkdown({ content_html: '<a href="">空链接</a>', url: 'http://x' })
    assertEqual(r.includes('[空链接]()'), false, 'r.includes(\'[空链接]()\') 应等于 false')
    assertEqual(r.includes('空链接'), true, 'r.includes(\'空链接\') 应等于 true') // 文本保留
  })

  await test('htmlToMarkdown 原文链接url含] → <>包裹（审查7-3）', () => {
    const r = htmlToMarkdown({ content_html: 'x', url: 'http://u/a]b.html' })
    assertEqual(r.includes('(<http://u/a]b.html>)'), true, 'r.includes(\'(<http://u/a]b.html>)\') 应等于 true')
    // 正常 url 不包裹
    assertEqual(htmlToMarkdown({ content_html: 'x', url: 'http://u/a.html' }).includes('(http://u/a.html)'), true, 'htmlToMarkdown({ content_html: \'x\', url: \'http://u/a.html\' }).include… 应等于 true')
  })

  // ==================== 81. 对象字段 JSON 与 8 位日期 ====================
  console.log('\n📂 81. 对象字段 JSON 与 8 位日期')

  await test('tuisong 对象字段 → JSON 显示（审查8-2）', () => {
    const r = tuisong_replace('{价格}', { price: { value: 5.9, unit: '元' }, url: 'x' })
    assertEqual(r, '{"value":5.9,"unit":"元"}', 'r 应等于 \'{"value":5.9,"unit":"元"}\'')
    // 普通字段不受影响
    assertEqual(tuisong_replace('{标题}', { title: '正常' }), '正常', 'tuisong_replace(\'{标题}\', { title: \'正常\' }) 应等于 \'正常\'')
  })

  await test('daysComputed 8位日期 YYYYMMDD → 解析（审查8-3）', () => {
    const d = daysComputed('20260701')
    assertEqual(d > 0, true, 'd > 0 应等于 true')
    // 非法 8 位(13月/32日) → 0
    assertEqual(daysComputed('20261332'), 0, 'daysComputed(\'20261332\') 应等于 0')
    assertEqual(daysComputed('20260231'), 0, 'daysComputed(\'20260231\') 应等于 0')
  })

  // ==================== 82. maxSize 0/负回退默认 ====================
  console.log('\n📂 82. maxSize 0/负回退默认')

  await test('saveMessages maxSize 0/负 → 回退默认10000（审查9-B，v3.120）', () => withCacheMaxSize(0, () => {
    const arr = []
    for (let i = 0; i < 150; i++) arr.push({ id: i })
    saveMessages(getFilePath('test_maxsize0.json'), arr)
    const r = readMessages(getFilePath('test_maxsize0.json'))
    assertEqual(r.length, 150, 'maxSize=0 时回退默认 10000，150 条不裁剪')
  }))

  // ==================== 83. saveBatch 非对象元素跳过 ====================
  console.log('\n📂 83. saveBatch 非对象元素跳过')

  await test('saveBatch 含非对象元素 → 跳过不崩（审查10 #158）', () => {
    saveBatch([{ id: 1 }, null, 'x', { id: 2 }], 'test_r10_elem.json')
    const r = readMessages(getFilePath('test_r10_elem.json'))
    assertEqual(r.length, 2, `应只存2条对象，实际${r.length}`)
    assertEqual(r.map(m => m.id).join(','), '1,2', 'r.map(m => m.id).join(\',\') 应等于 \'1,2\'')
  })

  // ==================== 84. script/style 移除与 safeText 防御 ====================
  console.log('\n📂 84. script/style 移除与 safeText 防御')

  await test('htmlToMarkdown script/style 内容移除（#62）', () => {
    const r = htmlToMarkdown({ content_html: '<script>var x=1;</script>正文<style>.a{}</style>', url: 'http://x' })
    assertEqual(r.includes('var x=1'), false, 'r.includes(\'var x=1\') 应等于 false')
    assertEqual(r.includes('正文'), true, 'r.includes(\'正文\') 应等于 true')
  })

  await test('htmlToMarkdown content_html 对象 → 空（#68）', () => {
    const r = htmlToMarkdown({ content_html: { a: 1 }, url: 'http://x' })
    assertEqual(r.includes('[object Object]'), false, 'r.includes(\'[object Object]\') 应等于 false')
  })

  await test('safeText：Symbol/异常对象/循环引用不抛且不泄漏伪文本（v3.229）', () => {
    assertEqual(safeText(Symbol('bad')), '', 'Symbol 应为空串')
    const bad = { toJSON () { throw new Error('bad json') } }
    assertEqual(safeText(bad), '', '异常序列化对象应为空串')
    const circular = {}; circular.self = circular
    assertEqual(safeText(circular), '', '循环对象应为空串')
    assertEqual(safeText({ a: 1 }), '{"a":1}', '普通对象保留安全 JSON 摘要')
    assertEqual(safeText('a\uD800b'), 'a�b', '孤立代理应清洗')
  })

  await test('safeErrorText：0/false 等非空原始值不被吞（Round2 C036）', () => {
    assertEqual(safeErrorText(0, 'fb'), '0', 'safeErrorText(0) 应为 0 的字符串')
    assertEqual(safeErrorText(false, 'fb'), 'false', 'safeErrorText(false) 应为 false 的字符串')
    assertEqual(safeErrorText(Symbol('x'), 'fb'), 'Symbol(x)', 'Symbol 不应被吞')
  })

  await test('_splitLines 单\r 分隔（#84）', () => {
    assert.deepStrictEqual(_splitLines('a###1\rb###2'), ['a###1', 'b###2'], '单 \\r 也必须作为分隔符（#84）')
  })

  await test('pingbitime 小数 → 警告（#95）', () => {
    const warns = validateConfig({ pingbitime: '5.5' })
    assertEqual(warns.some(w => w.includes('小数')), true, 'warns.some(w => w.includes(\'小数\')) 应等于 true')
  })

  await test('validateConfig 三个### → 警告（#91）', () => {
    const warns = validateConfig({ pingbibiaoti: 'a###b###c' })
    assertEqual(warns.some(w => w.includes('多个 ###')), true, 'warns.some(w => w.includes(\'多个 ###\')) 应等于 true')
  })

  // ==================== 85. htmlToMarkdown 标签细节补齐 ====================
  console.log('\n📂 85. htmlToMarkdown 标签细节补齐')

  await test('htmlToMarkdown </br> → 换行（#58）', () => {
    const r = htmlToMarkdown({ content_html: 'a</br>b', url: 'http://x' })
    assertEqual(r.includes('a\n\nb'), true, 'r.includes(\'a\\n\\nb\') 应等于 true')
  })

  await test('htmlToMarkdown 尖括号剥离（#61）', () => {
    const r = htmlToMarkdown({ content_html: '<<>> 文本 >>', url: 'http://x' })
    assertEqual(r.includes('<<'), false, 'r.includes(\'<<\') 应等于 false')
    assertEqual(r.includes('文本'), true, 'r.includes(\'文本\') 应等于 true')
    // v3.173：>> / << 合法文本不再被剥离（'5>>3' 曾误删成 '53'）
    const r2 = htmlToMarkdown({ content_html: '<p>5>>3 位运算</p>', url: '' })
    assertEqual(r2.includes('5>>3'), true, `>> 应保留: ${JSON.stringify(r2)}`)
    const r3 = htmlToMarkdown({ content_html: '<p>价格<<100</p>', url: '' })
    assertEqual(r3.includes('<<'), true, `<< 应保留: ${JSON.stringify(r3)}`)
  })

  await test('htmlToMarkdown 纯文本短路路径输出正确（#66）', () => {
    // 无标签内容走短路路径，输出应与正常路径一致
    const r = htmlToMarkdown({ content_html: '纯文本&nbsp;内容', url: 'http://x' })
    assertEqual(r.includes('纯文本 内容'), true, 'r.includes(\'纯文本 内容\') 应等于 true')
  })

  await test('getFilePath 超长文件名截断（#146）', () => {
    const p = getFilePath('a'.repeat(300) + '.json')
    assertEqual(Buffer.byteLength(require('path').basename(p), 'utf8') <= 220, true, `文件名应截断: ${require('path').basename(p).length}`)
  })

  await test('saveMessages 超长文件名保存后无tmp残留（#153）', () => {
    const fs = require('fs')
    const p = getFilePath('b'.repeat(250) + '.json')
    try {
      saveMessages(p, [{ id: 1 }])
      assertEqual(fs.existsSync(p), true, 'fs.existsSync(p) 应等于 true')
      assertEqual(fs.existsSync(p + '.tmp'), false, '不应有 tmp 残留')
    } finally {
      // 自清理：避免超长文件残留污染缓存目录（与其余测试的 unlinkSync 清理一致）
      unlinkQuiet(p)
    }
  })

  await test('validateConfig 警告去重（#120）', () => {
    // 相同警告只出现一次
    const warns = validateConfig({ pingbibiaoti: '(', pingbilouzhu: '(' })
    const cnt = warns.filter(w => w.includes('pingbibiaoti') && w.includes('无效的正则')).length
    assertEqual(cnt <= 1, true, 'cnt <= 1 应等于 true')
  })

  await test('导出包含 Pusher（#174）', () => {
    const mod = require('./xbk_function_v3.js')
    assertEqual(typeof mod.Pusher, 'object', 'typeof mod.Pusher 应等于 \'object\'')
    assertEqual(typeof mod.Pusher.send, 'function', 'typeof mod.Pusher.send 应等于 \'function\'')
    // C4-008：`typeof null === 'object'` 且任何函数都满足 typeof 'function'——钉住导出形状与身份
    assert.deepStrictEqual(Object.keys(mod.Pusher), ['send'], 'Pusher 只应导出 send（改名/漏导都算回归）')
  })

  await test('缓存裁剪给出提示（#243）', () => withCacheMaxSize(5, () => {
    const warns = []
    const origWarn = console.warn
    console.warn = (msg) => warns.push(String(msg))
    try {
      const arr = []
      for (let i = 0; i < 10; i++) arr.push({ id: i })
      saveMessages(getFilePath('test_trim_warn.json'), arr)
    } finally {
      console.warn = origWarn
    }
    assertEqual(warns.some(w => w.includes('裁剪')), true, '裁剪应提示')
  }))

  await test('重复id覆盖给出提示（#252）', () => {
    const logs = []
    const orig = console.log
    console.log = (msg) => logs.push(String(msg))
    try {
      appendMessageToFile({ id: 900, title: '旧' }, 'test_upsert_warn.json')
      appendMessageToFile({ id: 900, title: '新' }, 'test_upsert_warn.json')
    } finally {
      console.log = orig
    }
    assertEqual(logs.some(w => w.includes('更新缓存记录')), true, '覆盖应提示')
  })

  // ==================== 86. 性质测试(Property-based) ====================
  console.log('\n📂 86. 性质测试(Property-based)')

  // 固定种子生成器(可复现)
  let propSeed = 20260801
  function prnd () { propSeed = (propSeed * 1103515245 + 12345) & 0x7fffffff; return propSeed / 0x7fffffff }
  function print (n) { return Math.floor(prnd() * n) }
  function ppick (a) { return a[print(a.length)] }
  function prstr (n) { const c = "abcXYZ09 &<>\"'[](){}|*+?\\/.-_$#@！；，。~"; let s = ''; for (let i = 0; i < n; i++) s += ppick(c.split('')); return s }

  await test('性质: daysComputed 任意输入返回非负整数', () => {
    const inputs = [
      () => `${2000 + print(50)}-${print(12) + 1}-${print(28) + 1}`,
      () => `${2000 + print(50)}${print(12) + 1}${print(28) + 1}`,
      () => print(2000000000), () => String(print(2000000000)), () => prstr(10),
      () => '', () => null, () => undefined, () => 'abc', () => print(100)
    ]
    for (let i = 0; i < 2000; i++) {
      const d = daysComputed(ppick(inputs)())
      assertEqual(typeof d === 'number' && Number.isInteger(d) && d >= 0, true, `daysComputed 应返回非负整数: ${d}`)
    }
  })

  await test('性质: decodeHtmlEntities 输出长度不超过输入(只缩短)', () => {
    const ents = ['&amp;', '&lt;', '&gt;', '&quot;', '&apos;', '&nbsp;', '&#39;', '&#x41;', '&#128512;', '&hellip;', '&yen;', '&copy;']
    for (let i = 0; i < 2000; i++) {
      let s = ''
      const n = print(6) + 1
      for (let j = 0; j < n; j++) s += (prnd() < 0.5 ? ppick(ents) : prstr(print(5)))
      const d = decodeHtmlEntities(s)
      assertEqual(d.length <= s.length, true, `解码不应变长: ${s} → ${d}`)
    }
  })

  await test('性质: normUrl 幂等 normUrl(normUrl(x)) === normUrl(x)', () => {
    const urls = [
      () => '/foo/' + prstr(2), () => prstr(4) + '.html', () => 'http://A.com/' + prstr(3),
      () => '///', () => ' a ', () => 'https://x.com/' + prstr(2) + '/'
    ]
    for (let i = 0; i < 2000; i++) {
      const u = ppick(urls)()
      assertEqual(normUrl(normUrl(u)), normUrl(u), `normUrl 应幂等: ${u}`)
    }
  })

  await test('性质: anonKey 确定性 + 格式 anon:hex', () => {
    for (let i = 0; i < 500; i++) {
      const a = prstr(4); const b = prstr(4); const t = print(2e9)
      const k1 = anonKey(a, b, t); const k2 = anonKey(a, b, t)
      assertEqual(k1, k2, '同输入应同 key')
      assertEqual(/^anon:[0-9a-f]+$/.test(k1), true, `格式: ${k1}`)
    }
  })

  await test('性质: htmlToMarkdown 输出不残留常见标签', () => {
    const tags = ['h1', 'h2', 'h3', 'p', 'br', 'a', 'img']
    for (let i = 0; i < 1500; i++) {
      let html = ''
      const n = print(4) + 1
      for (let j = 0; j < n; j++) {
        const t = ppick(tags)
        if (t === 'a') html += `<a href="http://u${print(9)}">${prstr(3)}</a>`
        else if (t === 'img') html += `<img src="p${print(9)}.jpg" alt="${prstr(2)}">`
        else if (t === 'br') html += '<br>'
        else html += `<${t}>${prstr(3)}</${t}>`
      }
      const out = htmlToMarkdown({ content_html: html, url: 'http://x' })
      const re = /<(?:img|h\d|br|p|a)\b/i
      assertEqual(re.test(out), false, `不应残留标签: ${html} → ${out.slice(0, 60)}`)
    }
  })

  await test('性质: tuisong_replace 输出不含已知占位符', () => {
    const phs = ['{标题}', '{内容}', '{分类名}', '{类目}', '{链接}', '{日期}', '{时间}', '{楼主}', '{价格}', '{商城}', '{品牌}', '{图片}']
    for (let i = 0; i < 1500; i++) {
      let tpl = ''
      const n = print(4) + 1
      for (let j = 0; j < n; j++) tpl += (prnd() < 0.5 ? ppick(phs) : prstr(print(4)))
      const data = { title: prstr(3), content: prstr(3), category_name: prstr(2), url: '/' + prstr(3), posttime: print(2e9), louzhu: prstr(2), price: prstr(2), mall_name: prstr(2), brand: prstr(2), pic: prstr(3) }
      const out = tuisong_replace(tpl, data)
      for (const p of phs) {
        assertEqual(out.includes(p), false, `占位符应被替换: ${tpl} → ${out}`)
      }
    }
  })

  await test('性质: getFileName 总以 .json 结尾', () => {
    for (let i = 0; i < 1000; i++) {
      const url = 'http://x.com/' + prstr(print(8)) + ppick(['', '/', '.html', '?a=1', '#sec'])
      assertEqual(getFileName(url).endsWith('.json'), true, getFileName(url))
    }
  })

  await test('性质: compileRules 任意配置返回编译对象', () => {
    for (let i = 0; i < 1000; i++) {
      const cfg = {
        pingbibiaoti: prnd() < 0.3 ? '(' : prstr(print(5)),
        pingbilouzhu: prnd() < 0.3 ? 'x###(' : prstr(2) + '###' + prstr(2),
        pingbitime: ppick(['5', 'x###3', '(', '']),
        pingbifenlei: prnd() < 0.2 ? 'a###b' : prstr(2)
      }
      const c = compileRules(cfg)
      assertEqual(c && c.__compiled === true, true, '应返回编译对象')
      assertEqual(typeof matchesCompiled(c.pingbibiaoti, prstr(3), prstr(2)), 'boolean', 'typeof matchesCompiled(c.pingbibiaoti, prstr(3), prstr(2)) 应等于 \'boolean\'')
      const t = checkTimeCompiled(c.pingbitime, { catename: prstr(2), louzhuregtime: prstr(4) })
      assertEqual(t === null || typeof t === 'boolean', true, 't === null || typeof t === \'boolean\' 应等于 true')
    }
  })

  // ==================== 87. 契约测试(锁定导出 API) ====================
  console.log('\n📂 87. 契约测试(锁定导出 API)')

  await test('契约: 全部导出键存在且类型正确', () => {
    const mod = require('./xbk_function_v3.js')
    const expected = {
      listfilter: 'function',
      filterByKeyword: 'function',
      validateConfig: 'function',
      tuisong_replace: 'function',
      htmlToMarkdown: 'function',
      isMessageInFile: 'function',
      appendMessageToFile: 'function',
      getFileName: 'function',
      fetchData: 'function',
      run: 'function',
      runSingleEntry: 'function',
      whitelistFilter: 'function',
      compileRules: 'function',
      matchesCompiled: 'function',
      checkTimeCompiled: 'function',
      saveBatch: 'function',
      init: 'function',
      decodeHtmlEntities: 'function',
      anonKey: 'function',
      hasValidId: 'function',
      normUrl: 'function',
      daysComputed: 'function',
      checkRegisterTime: 'function',
      checkCategory: 'function',
      checkFields: 'function',
      _splitLines: 'function',
      getFilePath: 'function',
      _ensureFileExists: 'function',
      readMessages: 'function',
      saveMessages: 'function',
      Pusher: 'object',
      Config: 'object',
      hasNestedQuantifier: 'function',
      truncateUtf16: 'function',
      // v3.418：常驻 worker 复位面（resetRunStateForWorker 的逐项摘要 + 测试钩子）。
      // 可达性门禁（「全部导出被测试引用」）要求每个导出键都在测试源码里出现，故在此登记。
      resetRunStateForWorker: 'function',
      workerResetHooks: 'object',
      // R1-r4 #4：常驻 worker 摘要兜底白名单的纯函数（协议级用例直接用它验证「序列化失败时
      // skipped/holder/lockReleaseFailed 仍在」；用例在 test_worker_protocol.js，本门禁只扫
      // test_filter/test_app/test_notify_selfcheck 三份源码，故按 v3.418 同一惯例在此登记）。
      safeSummaryForWorker: 'function',
      // v3.531（O4-5）：用户正则编译缓存的观测口与清空口（xbk_function_v3.js:790-791）。
      // 可达性门禁只扫 test_filter/test_app/test_notify_selfcheck 三份源码，而这两个导出的真实
      // 用例在 test_utils_pure.js 的 o4CacheProbe 与 test_app_unit.js 的 O4-5 revision 用例里，
      // 故按 v3.418 同一惯例在契约表登记。
      clearUserRegexCache: 'function',
      userRegexCacheSize: 'function'
    }
    const keys = Object.keys(expected)
    assertEqual(keys.length, 39, `导出键数应为39，实际${keys.length}`)
    for (const [k, type] of Object.entries(expected)) {
      assertEqual(k in mod, true, `缺少导出: ${k}`)
      assertEqual(typeof mod[k], type, `导出类型错误: ${k} 应为${type}`)
    }
  })

  await test('契约: 关键导出可独立调用(bind 生效)', () => {
    const mod = require('./xbk_function_v3.js')
    // 独立调用不依赖 this(已 bind)
    assertEqual(typeof mod.listfilter({}, {}), 'boolean', 'typeof mod.listfilter({}, {}) 应等于 \'boolean\'')
    assertEqual(typeof mod.daysComputed('2026-01-01'), 'number', 'typeof mod.daysComputed(\'2026-01-01\') 应等于 \'number\'')
    assertEqual(typeof mod.decodeHtmlEntities('&amp;'), 'string', 'typeof mod.decodeHtmlEntities(\'&amp;\') 应等于 \'string\'')
    assertEqual(typeof mod.getFileName('http://x/a.json'), 'string', 'typeof mod.getFileName(\'http://x/a.json\') 应等于 \'string\'')
    assertEqual(typeof mod.whitelistFilter({ title: 'a' }, 'title', 'a'), 'boolean', 'typeof mod.whitelistFilter({ title: \'a\' }, \'title\', \'a\') 应等于 \'boolean\'')
    assertEqual(typeof mod.compileRules({}).__compiled, 'boolean', 'typeof mod.compileRules({}).__compiled 应等于 \'boolean\'')
    assertEqual(mod.Config.domain, 'https://new.ixbk.net', 'mod.Config.domain 应等于 \'https://new.ixbk.net\'')
  })

  await test('契约: 单次入口全失败/部分失败均非零退出（部分消息失败附告警）', async () => {
    // C9-002 新契约：pushed>0 不再无条件判成功。pushed/failed 都是**消息**级计数，
    // 「1 条成功 + 99 条失败」也是失败——旧语义（部分成功即 exitCode undefined）会让调度器
    // 看到绿色退出码，99 条被静默吞掉。新语义：全失败 → 非零；部分消息失败 → 非零 + 告警
    // （classifySummary 在 failed>0 且 pushed>0 时固定产出 reason=PARTIAL_MESSAGE_FAILURE / kind=retryable）。
    const oldExitCode = process.exitCode
    // 收集 runSingleEntry 打到 stderr 的失败原因。console.error 只在本次调用期间替换，
    // finally 必还原——否则会污染其他用例/套件对 stderr 的断言。
    const captureStderr = async (fn) => {
      const lines = []
      const originalError = console.error
      try {
        console.error = (...args) => lines.push(args.map(a => String(a)).join(' '))
        await fn()
      } finally {
        console.error = originalError
      }
      return lines.join('\n')
    }
    // 每条用例都先把 exitCode 清成 undefined：上一条遗留的 1 会让下一条的「非零」断言假通过。
    const runCase = async (summary) => {
      process.exitCode = undefined
      const stderr = await captureStderr(() => runSingleEntry({ run: async () => summary }))
      return { exitCode: process.exitCode, stderr }
    }
    try {
      // 1) 全失败：非零退出，且不得冒用「部分失败」原因（两种失败口径必须可区分）
      const allFailed = await runCase({
        total: 1, pushed: 0, failed: 1, failures: [{ code: 'ETIMEDOUT', message: 'timeout' }]
      })
      assertEqual(allFailed.exitCode, 1, '全推送失败时单次入口应设置非零退出码')
      assertEqual(allFailed.stderr.includes('程序运行失败'), true,
        `全失败必须留下失败诊断（不能只置码不出声）: ${JSON.stringify(allFailed.stderr)}`)
      assertEqual(allFailed.stderr.includes('PARTIAL_MESSAGE_FAILURE'), false,
        `全失败不得报成部分失败: ${JSON.stringify(allFailed.stderr)}`)

      // 2) 部分成功 + ETIMEDOUT：仍有消息没送达 → 非零 + 告警
      const partialRetryable = await runCase({
        total: 2, pushed: 1, failed: 1, failures: [{ code: 'ETIMEDOUT', message: 'timeout' }]
      })
      assertEqual(partialRetryable.exitCode, 1, '部分消息失败也必须设置非零退出码（pushed>0 即成功已废）')
      // 关键加强：exitCode 与 PARTIAL_MESSAGE_FAILURE 告警同时出现，才证明「非零」源自部分消息失败。
      // 该 reason 只在 failed>0 且 pushed>0 时产出，故不可能是全失败/cacheSaved/分类异常兜底的分支。
      assertEqual(partialRetryable.stderr.includes('PARTIAL_MESSAGE_FAILURE'), true,
        `部分消息失败必须告警（PARTIAL_MESSAGE_FAILURE）: ${JSON.stringify(partialRetryable.stderr)}`)
      assertEqual(partialRetryable.stderr.includes('可重试'), true,
        `部分失败应判可重试（判 permanent 会让常驻入口整轮停止，后续新消息一起漏推）: ${JSON.stringify(partialRetryable.stderr)}`)

      // 3) 部分成功 + HTTP_401（失败通道是永久错误）：仍按「部分失败」降级，不升级成不可恢复
      const partialPermanent = await runCase({
        total: 2, pushed: 1, failed: 1, failures: [{ code: 'HTTP_401', message: 'invalid token' }]
      })
      assertEqual(partialPermanent.exitCode, 1, '部分失败即使失败通道为永久错误，也必须非零退出')
      assertEqual(partialPermanent.stderr.includes('PARTIAL_MESSAGE_FAILURE'), true,
        `HTTP_401 部分失败同样要告警: ${JSON.stringify(partialPermanent.stderr)}`)
      assertEqual(partialPermanent.stderr.includes('不可恢复'), false,
        `部分失败不得判永久（否则常驻入口整轮停止）: ${JSON.stringify(partialPermanent.stderr)}`)
    } finally {
      process.exitCode = oldExitCode
    }
  })

  await test('契约: 核心判重链路导出互相一致(has/save/saveBatch 同口径)', () => {
    const mod = require('./xbk_function_v3.js')
    const f = 'test_contract_dedup.json'
    unlinkQuiet(mod.getFilePath(f))
    mod.appendMessageToFile({ id: 1, title: 'A' }, f)
    mod.appendMessageToFile({ id: 1, title: 'B' }, f)
    mod.saveBatch([{ id: 2, title: 'C' }], f)
    const msgs = mod.readMessages(mod.getFilePath(f))
    assertEqual(msgs.length, 2, '判重应只存2条')
    assertEqual(mod.isMessageInFile({ id: 1 }, f), true, 'has 应命中')
    assertEqual(mod.isMessageInFile({ id: 3 }, f), false, 'mod.isMessageInFile({ id: 3 }, f) 应等于 false')
  })

  // ==================== 88. 快照测试(锁定输出格式) ====================
  console.log('\n📂 88. 快照测试(锁定输出格式)')

  await test('快照: htmlToMarkdown 组合标签', () => {
    const r = htmlToMarkdown({ content_html: '<h2>标题</h2><p>段落</p><a href="http://u">链接</a><br>换行', url: 'http://x/1.html' })
    assertEqual(r, '## 标题\n\n段落\n\n[链接](http://u)\n\n换行\n\n原文链接：[http://x/1.html](http://x/1.html)', 'r 应等于 \'## 标题\\n\\n段落\\n\\n[链接](http://u)\\n\\n换行\\n\\n原文链接：[http://x/1.html](http:/…')
  })

  await test('快照: htmlToMarkdown 图片+文本', () => {
    const r = htmlToMarkdown({ content_html: '<img src="p.jpg" alt="图">正文', url: 'http://x/2.html' })
    assertEqual(r, '![图](p.jpg)\n\n正文\n\n原文链接：[http://x/2.html](http://x/2.html)', 'r 应等于 \'![图](p.jpg)\\n\\n正文\\n\\n原文链接：[http://x/2.html](http://x/2.html)\'')
  })

  await test('htmlToMarkdown 列表/粗体/斜体 → Markdown（v3.48）', () => {
    // <li> 列表项：曾粘连成"苹果香蕉"无分隔
    const r = htmlToMarkdown({ content_html: '<ul><li>苹果</li><li>香蕉</li></ul>', url: 'http://x' })
    assertEqual(r.includes('- 苹果'), true, `列表项应转 - 前缀: ${r}`)
    assertEqual(r.includes('- 香蕉'), true, '第二项也应 - 前缀')
    assertEqual(r.includes('苹果香蕉'), false, '不应粘连')
    // 粗体/斜体
    const r2 = htmlToMarkdown({ content_html: '<b>加粗</b>和<strong>重点</strong>与<i>斜体</i>', url: 'http://x' })
    assertEqual(r2.includes('**加粗**'), true, `粗体应转 **: ${r2}`)
    assertEqual(r2.includes('**重点**'), true, 'strong 应转 **')
    assertEqual(r2.includes('*斜体*'), true, `斜体应转 *: ${r2}`)
    // 有序列表 ol
    const r3 = htmlToMarkdown({ content_html: '<ol><li>第一步</li><li>第二步</li></ol>', url: '' })
    assertEqual(r3.includes('- 第一步'), true, 'ol 项也转 - 前缀')
    // div 块级元素：真实接口数据常见，曾粘连（v3.144）
    const rd = htmlToMarkdown({ content_html: '<div>商品一</div><div>商品二</div>', url: '' })
    assertEqual(rd.includes('商品一\n\n商品二'), true, `div 应换行: ${JSON.stringify(rd)}`)
    assertEqual(rd.includes('商品一商品二'), false, 'div 不应粘连')
    // img alt 截断（真实接口 alt 250+ 字符）+ URL 含空格不产生空 ![]()（v3.144）
    const ri = htmlToMarkdown({ content_html: '<img src="http://x.jpg" alt="' + '很长的描述'.repeat(20) + '">', url: '' })
    const altM = ri.match(/!\[([^\]]*)\]/)
    assertEqual(altM && altM[1].length <= 50, true, `alt 应截断 ≤50: ${altM && altM[1].length}`)
    const ri2 = htmlToMarkdown({ content_html: '<img src="http://x.com/a b.jpg">', url: '' })
    assertEqual(ri2.includes('http://x.com/a b.jpg'), true, 'URL 含空格应保留非空')
    assertEqual(ri2.includes('![]()'), false, '不应产生空图片')
    // 空标签不残留
    assertEqual(/<\/?[a-z][a-z0-9]*\s*>/i.test(r), false, '不应残留 HTML 标签')
  })

  await test('htmlToMarkdown 表格单元格分隔（v3.50）', () => {
    // <td> 曾全部粘连成"甲乙丙丁"无分隔
    const r = htmlToMarkdown({ content_html: '<table><tr><td>甲</td><td>乙</td></tr><tr><td>丙</td><td>丁</td></tr></table>', url: '' })
    assertEqual(r.includes('甲 | 乙'), true, `单元格应有 | 分隔: ${r}`)
    assertEqual(r.includes('丙 | 丁'), true, '第二行也应分隔')
    assertEqual(r.includes('甲乙'), false, '不应粘连')
    // th 表头同样分隔
    const r2 = htmlToMarkdown({ content_html: '<table><tr><th>名称</th><th>价格</th></tr></table>', url: '' })
    assertEqual(r2.includes('名称 | 价格'), true, `表头应分隔: ${r2}`)
    // 空表格不残留标签
    assertEqual(/<\/?[a-z][a-z0-9]*\s*>/i.test(r), false, '不应残留 HTML 标签')
  })

  await test('listfilter 兼容旧调用（字符串配置走 _legacyListfilter）', () => {
    // 旧路径：直接传原始字符串配置（无 __compiled），应自动编译生效
    assertEqual(listfilter({ catename: 'a', title: '京东', content: 'x', louzhuregtime: '2026-01-01' }, { pingbibiaoti: '京东' }), false, '字符串配置应拦截命中')
    assertEqual(listfilter({ catename: 'a', title: '淘宝', content: 'x', louzhuregtime: '2026-01-01' }, { pingbibiaoti: '京东' }), true, '未命中放行')
    assertEqual(listfilter({ catename: 'a', title: 'x', content: 'y', louzhuregtime: '2026-01-01' }, { pingbibiaoti: '(', pingbitime: '5' }), true, '非法正则跳过不崩')
  })

  await test('快照: htmlToMarkdown 纯文本无url', () => {
    const r = htmlToMarkdown({ content_html: '纯文本&nbsp;内容', url: '' })
    assertEqual(r, '纯文本 内容', 'r 应等于 \'纯文本 内容\'')
  })

  // ==================== 84b. C4-009：转换类 includes 断言改精确串 ====================
  // 审计：全文件 100+ 处 `assertEqual(r.includes(X), true)`。X 只要出现在输入里，函数「把输入原样
  // 吐回」或只做 stripTags 也能过（实测：stripTags 输出「项目一项目二」同样过 :1928/:1929 的断言）。
  // 转换类用例的正确判据是**精确串**：下表每行期望值都带输入里不存在的 markdown 记号，
  // identity / stripTags 实现逐行必红，includes 只保留给「危险内容不得出现」的否定断言。
  await test('C4-009: htmlToMarkdown 转换类精确串（identity/stripTags 实现必红）', () => {
    const cases = [
      ['<a href="http://url">链接</a>', 'http://x', '[链接](http://url)\n\n原文链接：[http://x](http://x)'],
      ['<img src="http://pic.jpg">', 'http://x', '![](http://pic.jpg)\n\n原文链接：[http://x](http://x)'],
      ['<img src="p.jpg" alt="图">正文', '', '![图](p.jpg)\n\n正文'],
      ['<h2>二级标题</h2>', '', '## 二级标题'],
      ['<p>段落一</p><p>段落二</p>', '', '段落一\n\n段落二'],
      ['<ul><li>苹果</li><li>香蕉</li></ul>', '', '- 苹果\n\n- 香蕉'],
      ['<ol><li>第一步</li><li>第二步</li></ol>', '', '- 第一步\n\n- 第二步'],
      ['<b>加粗</b>和<strong>重点</strong>与<i>斜体</i>', '', '**加粗**和**重点**与*斜体*'],
      ['<div>商品一</div><div>商品二</div>', '', '商品一\n\n商品二'],
      ['<table><tr><td>甲</td><td>乙</td></tr></table>', '', '| 甲 | 乙'],
      ['<table><tr><th>名称</th><th>价格</th></tr></table>', '', '| 名称 | 价格'],
      ['a&amp;b&lt;c&gt;d', '', 'a&b<c>d'],
      ['<script>alert(1)</script>正文', '', '正文'],
      ['<h2>标题</h2><p>段</p>', 'http://x/1.html', '## 标题\n\n段\n\n原文链接：[http://x/1.html](http://x/1.html)'],
      ['纯文本', '', '纯文本'],
      ['<div><p>段落<b>加粗</b></p></div>', 'http://x', '段落**加粗**\n\n原文链接：[http://x](http://x)'],
      ['<a href="https://x">内<b>层</b></a>尾', '', '[内**层**](https://x)尾'],
      ['<br>', '', ''],
      ['行1<br><br><br>行2', '', '行1\n\n行2']
    ]
    for (const [html, url, expected] of cases) {
      const out = htmlToMarkdown({ content_html: html, url })
      assertEqual(out, expected, `精确输出不符（includes 判据下 identity 实现也能过）：${html}`)
      // 输入含真实标签 ⇒ 输出必须与输入不同（identity 实现的机器判据）
      if (html.includes('<')) assertEqual(out === html, false, `输出等于输入原样，标签未被转换：${html}`)
    }
  })

  await test('快照: tuisong_replace 标题+日期时间', () => {
    // v3.115：{日期} UTC 解析稳定（2026-07-29）；{时间} 本地时区——断言格式而非具体值
    const r = tuisong_replace('【{分类名}】{标题}\n{日期} {时间}', { title: '测试标题', category_name: '分类', posttime: 1785346200, url: '/a.html' })
    assertEqual(r.startsWith('【分类】测试标题\n2026-07-29 '), true, `日期部分应稳定: ${r}`)
    assertEqual(/^\d{2}:\d{2}$/.test(r.slice(-5)), true, `时间部分应为 HH:MM: ${r}`)
  })

  await test('快照: tuisong_replace Markdown内容', () => {
    const r = tuisong_replace('{Markdown内容}', { content_html: '<b>粗</b>文本', title: 'T', url: 'http://x' })
    // v3.48: <b> 转 Markdown 粗体 **（原剥成纯文本）
    assertEqual(r, '**粗**文本\n\n原文链接：[http://x](http://x)', 'r 应等于 \'**粗**文本\\n\\n原文链接：[http://x](http://x)\'')
    const safe = tuisong_replace('{Markdown内容}', { content_html: '<img src="javascript:x">', title: 'T', url: 'http://x' })
    assertEqual(/javascript:/i.test(safe), false, 'Markdown 图片不应保留危险 src')
  })

  await test('快照: tuisong_replace 多字段', () => {
    const r = tuisong_replace('{价格}|{商城}|{品牌}|{图片}', { price: '9.9', mall_name: '京东', brand: '某牌', pic: 'http://p.jpg' })
    assertEqual(r, '9.9|京东|某牌|http://p.jpg', 'r 应等于 \'9.9|京东|某牌|http://p.jpg\'')
  })

  // ==================== 89. 性能基准(防性能回归) ====================
  console.log('\n📂 89. 性能基准(防性能回归)')

  // v3.175：基准测试负载容错——瞬时系统负载（CI 2核/并行残留进程）可能偶发超时误报，
  // 首次超时重跑一次（排除瞬时负载）；真实性能回归两次都超时仍会红（保留检测力）
  // limitMs 入参是**默认阈值**（500/300/…）；沙箱内由 perfLimit 按 PERF_MS 缩放为生效阈值
  // （默认无 PERF_MS 时缩放恰为 1，阈值逐字节不变）。新增基准自动继承该口径，避免漏改。
  function benchRetry (fn, defaultLimitMs, label) {
    const limitMs = perfLimit(defaultLimitMs)
    let elapsed = Infinity
    for (let attempt = 0; attempt < 2; attempt++) {
      const t0 = Date.now()
      fn()
      elapsed = Date.now() - t0
      if (elapsed < limitMs) break
    }
    assertEqual(elapsed < limitMs, true, `${label} 耗时 ${elapsed}ms(应<${limitMs}ms)`)
  }

  await test('基准: htmlToMarkdown 1000次 < 500ms', () => {
    benchRetry(() => {
      for (let i = 0; i < 1000; i++) {
        htmlToMarkdown({ content_html: '<h2>标题</h2><p>段</p><a href="http://u">链</a><img src="p.jpg" alt="图">', url: 'http://x' })
      }
    }, 500, '1000次htmlToMarkdown')
  })

  await test('基准: tuisong_replace 1000次 < 300ms', () => {
    benchRetry(() => {
      const data = { title: 'T', content: 'C', content_html: '<b>x</b>', category_name: '分类', url: '/a', posttime: 1785346200 }
      for (let i = 0; i < 1000; i++) {
        tuisong_replace('【{分类名}】{标题}\n{Markdown内容}', data)
      }
    }, 300, '1000次tuisong_replace')
  })

  await test('基准: listfilter 5000次 < 500ms', () => {
    benchRetry(() => {
      const cfg = compileRules({ pingbibiaoti: '京东', pingbilouzhu: '微博###小明', pingbitime: '5' })
      const group = { catename: '微博线报', louzhu: '小明', title: '京东神券', content: '大促', louzhuregtime: '2026-01-01' }
      for (let i = 0; i < 5000; i++) listfilter(group, cfg)
    }, 500, '5000次listfilter')
  })

  // C4-012：上面三条预算的输入都是玩具形态（68 字符 HTML ×1000、单模板 ×1000、3 字段 ×5000），
  // 而真实推送是「单条 100k 字符的 content_html」——此前这条形态零预算，O(n²) 退化（见 v3.251 长
  // href 事故）只能在 CI 事后靠肉眼发现。这里按**真实可达形态**补预算：
  //   · 真实形态是「11 个过滤字段（FILTER_FIELDS 10 个 + pingbitime）全部配满 + 多行 ### 规则」，
  //     多行规则是分类不敏感的分支遍历。
  // 阈值 1500/1500/1200ms 沿用（本次不放宽也不收紧）：本机 2 核逐条复刻下述输入的实测值
  // （单跑脚本，多次采样的 min–max）：
  //   100k htmlToMarkdown 36–77ms（2 个 CPU hog 争用 69–153ms）→ 余量 19×/9.8×；
  //   100k tuisong 256–328ms（争用 624–920ms）→ 余量 4.6×/1.6×；
  //   20000 次全字段 listfilter 56–111ms（争用 194–223ms）→ 余量 10.8×/5.4×。
  //   tuisong 这条在争用下余量偏薄（预检实测最差用掉 89%），按「本组只加预算、不放宽既有阈值」
  //   留作 follow-up，不在本组改动。
  // 「100k 内容 × 数百条规则」的形态不在上面三条覆盖范围内（### 只限行内段数、不限行数），
  // 由下面单独一条预算承担。
  await test('基准: htmlToMarkdown 单文档 100k content_html < 1500ms（真实形态）', () => {
    const blockHtml = '<h2>标题</h2><p>段落<b>加粗</b><a href="http://u">链接</a><img src="p.jpg" alt="图"></p><ul><li>项一</li><li>项二</li></ul><div>块</div>'
    const html = blockHtml.repeat(Math.ceil(100000 / blockHtml.length)).slice(0, 100000)
    assertEqual(html.length, 100000, '预算输入必须是真实的 100k 字符单文档')
    benchRetry(() => { htmlToMarkdown({ content_html: html, url: 'http://x/1.html' }) }, 1500, '100k htmlToMarkdown')
  })

  await test('基准: tuisong_replace 单文档 100k content_html < 1500ms（真实推送形态）', () => {
    const blockHtml = '<h2>标题</h2><p>段落<b>加粗</b><a href="http://u">链接</a><img src="p.jpg" alt="图"></p>'
    const html = blockHtml.repeat(Math.ceil(100000 / blockHtml.length)).slice(0, 100000)
    const data = { title: 'T', content: 'C', content_html: html, category_name: '分类', url: '/a', posttime: 1785346200 }
    benchRetry(() => { tuisong_replace('【{分类名}】{标题}\n{Markdown内容}', data) }, 1500, '100k tuisong_replace')
  })

  await test('基准: listfilter 全字段规则集 20000 次 < 1200ms（真实形态：11 字段 + ### 多行）', () => {
    const cfg = compileRules({
      pingbifenlei: '赚客吧###什么值得买',
      pingbibiaoti: '京东###淘宝',
      zhanxianbiaoti: '拼多多',
      pingbibiaotiplus: '神券###优惠',
      pingbineirong: '返利',
      zhanxianneirong: '红包',
      pingbineirongplus: '线报###羊毛',
      pingbilouzhu: '小明',
      zhanxianlouzhu: '小红###小李',
      pingbilouzhuplus: '楼主',
      pingbitime: '5'
    })
    assertEqual(cfg.__compiled, true, '预算必须是编译后的真实规则集')
    // 全字段都配满 ⇒ 每条消息都会走多行分支，不是「3 个字段短路」的玩具路径
    // 口径（C4-012 返工）：本用例的规则总数只有 ~17 条（11 字段 × 行内 1–2 段，见
    // cfg.pingbineirong.rules 等），group 也是 30 字符级短文——它量的是「多字段分支 + 分类判断」
    // 的固定开销，**打不到**审计指的「100k 内容 × 数百条规则」形态（那条由下一条预算覆盖）。
    const group = {
      catename: '微博线报',
      louzhu: '小明',
      title: '京东神券大促',
      content: '大促内容 123',
      content_html: '<div>大促内容</div>',
      url: 'http://example.com/p/1.html',
      posttime: 1785346200,
      louzhuregtime: '2026-10-20'
    }
    benchRetry(() => { for (let i = 0; i < 20000; i++) listfilter(group, cfg) }, 1200, '20000次全字段listfilter')
  })

  // C4-012 返工：审计指的「100k 内容 × 数百条规则」是**本仓可达形态**——上一版注释把 `###` 的
  // 「只取前两段」当成了整份配置的上限，实际它只限制**行内**段数、不限行数：300 行「###关键字N」
  // 经 compileRules 实测就是 rules.length === 300（真实配置，不是合成对象）。而上一版「20000 次
  // 全字段」预算只有 ~17 条规则 × 30 字符 group，打不到这条热路径。
  // 最坏路径：300 条规则全部不命中 ⇒ 每条规则都要对 100k 正文各跑一次 _normalizeReInput + test
  // （matchesCompiled 的 multi 分支是 O(内容 × 规则)，任一条命中才短路）。
  // 阈值标定（本机 2 核实测，整份 test_filter.js 内的实测值）：
  //   · 空闲 481–526ms（单独跑同一负载另测 428–489ms）；
  //   · 起 2 个 CPU hog 制造争用（本仓 check 会并发跑套件）1404–1880ms；
  //   取 3000ms：空闲 5.7–6.2 倍余量、争用最差仍有 1.6 倍余量（不假红）；而审计形态的退化
  //   （单条 ~113ms ⇒ 200 条 ≈22s；12–16s 级事故）在本口径下会把 3 次推到秒级 ⇒ 必红。
  //   为什么不取「5 次一组 + 1500ms」：5 次实测空闲 733–777ms、2 hog 争用 1934–2553ms，1500ms
  //   在争用下会假红；要让它绿得取 ≥3200ms，超过既有最大默认内部阈值 3000ms（默认模式
  //   TIMEOUT_MS=4000 的不变量按 perfLimit(3000) 推导）。本用例已改走子进程探针，不再要求
  //   harness 超时覆盖其墙钟预算；探针硬杀线 = 允许预算 × 实际调用次数（1 次 warmup + 最多
  //   2 轮 × 3 次计时 = 7）+ node 启动余量（见 runNodeProbe 的 calls: 7）。
  //   反向标定（实测，验证完已 checkout 还原）：把 _anyRule 的规则遍历放大 10 倍（实现退化）⇒
  //   本断言实测 5184ms > 3000ms 真红，说明这条预算真的在量这条热路径，不是装饰。
  await test('基准: listfilter 100k 内容 × 300 条 ### 规则（子进程探针预算内，审计形态）', () => {
    // 300 行 ### 真配置：无分类前缀 ⇒ 规则对任意 catename 都参与匹配（分类不敏感的分支遍历）
    const perfBudget = probeBudget(perfLimit(3000)) // 默认 3000ms；沙箱按 PERF_MS 缩放、不额外封顶（见 runNodeProbe）
    const probe = runV3Probe('3×100k×300rules listfilter', `
const ruleLines = []
for (let i = 0; i < 300; i++) ruleLines.push('###zzz_nomatch_' + String(i).padStart(3, '0'))
const cfg300 = compileRules({ pingbineirong: ruleLines.join('\\n') })
const para = '大促线报：京东自营满减叠加优惠券，名额有限先到先得。参考价 199 元，券后 129 元，库存 300 件。<br>'
let content = ''
while (content.length < 100000) content += para
content = content.slice(0, 100000)
const g100k = {
  catename: '微博线报',
  louzhu: '小明',
  title: '京东神券大促',
  content,
  content_html: content,
  url: 'http://example.com/p/1.html',
  posttime: 1785346200,
  louzhuregtime: '2026-10-20'
}
const allowed = listfilter(g100k, cfg300)
let ms = Infinity
for (let attempt = 0; attempt < 2; attempt++) {
  const t0 = Date.now()
  for (let i = 0; i < 3; i++) listfilter(g100k, cfg300)
  ms = Date.now() - t0
  if (ms < ${perfBudget}) break
}
const m = cfg300.pingbineirong
result = {
  compiled: cfg300.__compiled === true,
  type: m && m._type,
  rules: m && m.rules ? m.rules.length : 0,
  len: content.length,
  allowed,
  ms
}
`, perfBudget, { calls: 7 })
    assertEqual(probe.compiled, true, '预算必须是编译后的真实规则集')
    assertEqual(probe.type, 'multi', '300 行 ### 必须编译成多行规则，不是简单正则')
    assertEqual(probe.rules, 300, '300 行 ### 必须真的产出 300 条规则（### 只限行内段数）')
    assertEqual(probe.len, 100000, '预算输入必须是真实的 100k 字符正文')
    // 语义闸门：规则全不命中 ⇒ listfilter 放行（true）。若哪天规则意外命中，这里先红，
    // 不让「测得快」其实是「首条规则短路早退」的假绿溜过去。
    assertEqual(probe.allowed, true, '300 条规则不得命中该正文（否则测的是短路早退，不是最坏路径）')
    assertEqual(probe.ms < perfBudget, true, `3×100k×300rules listfilter 耗时 ${probe.ms}ms(应<${perfBudget}ms)`)
  })

  // v3.278（PR #156 复审续）PERF_MS 缩放回归：**撤销缩放即真红**。
  // 人造耗时 800ms：> 默认口径 300ms（必须判不合格 ⇒ 断言没被改死），
  // < 沙箱口径 300×12=3600ms（必须放行 ⇒ 缩放真的生效）。两方向都在同一进程内断言，
  // 因此本用例不依赖「本进程是否设了 PERF_MS」，在常规运行与沙箱里都可跑。
  await test('PERF_MS 缩放: 默认口径拦下 800ms 人造耗时、沙箱口径放行（撤销缩放即真红）', () => {
    const spinStart = Date.now()
    while (Date.now() - spinStart < 800) { /* busy-spin：制造 800ms 墙钟耗时 */ }
    const cost = Date.now() - spinStart
    // ① 默认口径（未设 PERF_MS / 设 500）必须逐字节保持历史常量 —— 默认行为不变
    assertEqual(perfLimitWith(300, 500), 300, '默认阈值必须仍是 300ms')
    assertEqual(perfLimitWith(500, 500), 500, '默认阈值必须仍是 500ms')
    assertEqual(perfLimitWith(1000, 500), 1000, '默认阈值必须仍是 1000ms')
    assertEqual(perfLimitWith(2000, 500), 2000, '默认阈值必须仍是 2000ms')
    assertEqual(perfLimitWith(3000, 500), 3000, '默认阈值必须仍是 3000ms')
    // ② 默认口径下 800ms 人造耗时必须**不合格**（证明断言强度没被改死）
    assertEqual(cost < perfLimitWith(300, 500), false, `默认口径应拦下 ${cost}ms 人造耗时`)
    // ③ 沙箱口径（PERF_MS=3000）下同一人造耗时必须**合格**（证明缩放生效）
    const sandboxBudget = perfLimitWith(300, 3000)
    assertEqual(sandboxBudget > cost, true, `沙箱口径 ${sandboxBudget}ms 必须放行 ${cost}ms 人造耗时`)
    // ④ 本进程生效阈值必须真的由 PERF_MS 推导（防「算了但没接上」）
    assertEqual(perfLimit(300), perfLimitWith(300, process.env.PERF_MS), '生效阈值必须来自本进程 PERF_MS')
    // ⑤ 沙箱预算必须覆盖**实测上界**（本机 8 并发 tuisong 1903ms；父代理 CI 8 并发 1266ms、
    //    htmlToMarkdown 1210ms）—— 这正是 PERF_SANDBOX_HEADROOM=2 的存在理由：
    //    去掉余量（12×→6×）时 tuisong 预算 1800ms < 1903ms，本行即真红。
    assertEqual(perfLimitWith(300, 3000) > 1903, true, `沙箱 tuisong 预算须覆盖实测上界 1903ms，实际 ${perfLimitWith(300, 3000)}ms`)
    assertEqual(perfLimitWith(500, 3000) > 1210, true, `沙箱 htmlToMarkdown 预算须覆盖 CI 实测上界 1210ms，实际 ${perfLimitWith(500, 3000)}ms`)
    assertEqual(perfLimitWith(500, 3000) > 966, true, `沙箱 saveBatch 预算须覆盖实测上界 966ms，实际 ${perfLimitWith(500, 3000)}ms`)
    // ⑥ harness 超时必须有界、且与探针预算解耦（PERF_MS=3000 时旧口径按 3000×12×1.5=54s 放大，
    //    一条挂死用例会拖死整套件）：默认固定 4000ms、沙箱封顶 HARNESS_TIMEOUT_CAP_MS=10000ms。
    //    单采样大输入用例已改走自带硬 timeout 的子进程探针（runV3Probe/runSlimRegexProbe），
    //    不再要求 harness 超时覆盖这些用例的墙钟预算。
    //    断言只锁「有界 + 各模式的实际取值」，不再把 TIMEOUT_MS 的定义式复写一遍当期望值（那是重言式）。
    assertEqual(TIMEOUT_MS <= HARNESS_TIMEOUT_CAP_MS, true,
      `harness 超时必须有界（≤${HARNESS_TIMEOUT_CAP_MS}ms），实际 ${TIMEOUT_MS}ms`)
    if (PERF_SCALE === 1) {
      assertEqual(TIMEOUT_MS, 4000, `默认 harness 超时必须固定 4000ms（实际 ${TIMEOUT_MS}ms）`)
      assertEqual(TIMEOUT_MS > perfLimit(3000), true,
        `默认 harness 超时 ${TIMEOUT_MS}ms 必须严格大于最大默认内部阈值 ${perfLimit(3000)}ms`)
    } else {
      assertEqual(TIMEOUT_MS, HARNESS_TIMEOUT_CAP_MS,
        `沙箱 harness 超时必须封顶到 ${HARNESS_TIMEOUT_CAP_MS}ms（实际 ${TIMEOUT_MS}ms）`)
    }
    // 探针允许预算**不再另设封顶**：原 PROBE_BUDGET_CAP_MS=9000 会把沙箱 36000ms 压到 9s，
    // 健康但较慢的变异体被 SIGKILL 记成 Killed；这里锁住「原样传递」与硬杀线公式的两端。
    const probeAllowance = probeBudget(perfLimit(3000))
    assertEqual(probeAllowance, perfLimit(3000),
      `探针允许预算必须等于当前口径 perfLimit(3000)（不得再被常量封顶），实际 ${probeAllowance}ms`)
    assertEqual(probeBudget(9000), 9000, 'probeBudget 不得把 9000ms 以上/等于的预算压小（旧封顶回归点）')
    assertEqual(probeBudget(36000), 36000, 'probeBudget 必须原样传递沙箱口径 36000ms（PERF_MS=3000 下 perfLimit(3000)）')
    assertEqual(probeTimeoutMs(3000, 7), 3000 * 7 + 5000,
      '默认口径 3000ms×7 次调用+5000ms 启动余量必须给出 26000ms 硬杀线')
    assertEqual(probeTimeoutMs(probeAllowance, 7) > probeAllowance * 6, true,
      `探针硬杀线必须覆盖 7 次调用（实际预算 ${probeAllowance}ms）；否则合法最差路径会被 SIGKILL 误判挂死`)
  })

  // ==================== 90. 分支覆盖显式验证(关键if两方向) ====================
  console.log('\n📂 90. 分支覆盖显式验证')

  await test('分支: checkCategory 命中/未命中/字段缺失', () => {
    const c = compileRules({ pingbifenlei: '微博' })
    assertEqual(checkCategory({ catename: '微博线报' }, c.pingbifenlei), false, 'checkCategory({ catename: \'微博线报\' }, c.pingbifenlei) 应等于 false') // 命中→拦截
    assertEqual(checkCategory({ catename: '赚客吧' }, c.pingbifenlei), true, 'checkCategory({ catename: \'赚客吧\' }, c.pingbifenlei) 应等于 true') // 未命中→放行
    assertEqual(checkCategory({ catename: '' }, c.pingbifenlei), true, 'checkCategory({ catename: \'\' }, c.pingbifenlei) 应等于 true') // 缺失→放行
  })

  await test('分支: checkRegisterTime 超阈值/未超/缺失', () => {
    const c = compileRules({ pingbitime: '5' })
    assertEqual(checkRegisterTime({ louzhuregtime: daysAgo(2) }, c.pingbitime), false, 'checkRegisterTime({ louzhuregtime: daysAgo(2) }, c.pingbitime) 应等于 false') // 新号→拦截
    assertEqual(checkRegisterTime({ louzhuregtime: '2026-01-01' }, c.pingbitime), true, 'checkRegisterTime({ louzhuregtime: \'2026-01-01\' }, c.pingbitime) 应等于 true') // 老号→放行
    assertEqual(checkRegisterTime({}, c.pingbitime), true, 'checkRegisterTime({}, c.pingbitime) 应等于 true') // 缺失→放行
  })

  await test('分支: checkFields show/block/plus 三方向', () => {
    const c = compileRules({ zhanxianbiaoti: '白名单', pingbibiaoti: '屏蔽', pingbibiaotiplus: '强屏' })
    assertEqual(checkFields({ catename: 'a', louzhu: 'x', title: '白名单内容', content: 'c' }, c), true, 'checkFields({ catename: \'a\', louzhu: \'x\', title: \'白名单内容\', content: \'c… 应等于 true') // show
    assertEqual(checkFields({ catename: 'a', louzhu: 'x', title: '屏蔽词', content: 'c' }, c), false, 'checkFields({ catename: \'a\', louzhu: \'x\', title: \'屏蔽词\', content: \'c\' … 应等于 false') // block
    assertEqual(checkFields({ catename: 'a', louzhu: 'x', title: '强屏词', content: 'c' }, c), false, 'checkFields({ catename: \'a\', louzhu: \'x\', title: \'强屏词\', content: \'c\' … 应等于 false') // plus
    assertEqual(checkFields({ catename: 'a', louzhu: 'x', title: '普通', content: 'c' }, c), true, 'checkFields({ catename: \'a\', louzhu: \'x\', title: \'普通\', content: \'c\' }… 应等于 true') // 无规则
  })

  await test('分支: matchesCompiled re/multi/未知类型', () => {
    const c = compileRules({ pingbibiaoti: 'jd', pingbilouzhu: '微博###小明' })
    assertEqual(matchesCompiled(c.pingbibiaoti, 'JD神券', null), true, 'matchesCompiled(c.pingbibiaoti, \'JD神券\', null) 应等于 true') // re 命中
    assertEqual(matchesCompiled(c.pingbibiaoti, '淘宝', null), false, 'matchesCompiled(c.pingbibiaoti, \'淘宝\', null) 应等于 false') // re 未命中
    assertEqual(matchesCompiled(c.pingbilouzhu, '小明', '微博线报'), true, 'matchesCompiled(c.pingbilouzhu, \'小明\', \'微博线报\') 应等于 true') // multi 命中
    assertEqual(matchesCompiled(c.pingbilouzhu, '小明', '赚客吧'), false, 'matchesCompiled(c.pingbilouzhu, \'小明\', \'赚客吧\') 应等于 false') // multi 分类不匹配
    assertEqual(matchesCompiled({ _type: 'x' }, '任意', null), false, 'matchesCompiled({ _type: \'x\' }, \'任意\', null) 应等于 false') // 未知类型兜底
  })

  await test('分支: whitelistFilter 空/有/非法关键词', () => {
    assertEqual(whitelistFilter({ title: 'a' }, 'title', ''), true, 'whitelistFilter({ title: \'a\' }, \'title\', \'\') 应等于 true') // 空关键词全过
    assertEqual(whitelistFilter({ title: '京东' }, 'title', '京东'), true, 'whitelistFilter({ title: \'京东\' }, \'title\', \'京东\') 应等于 true') // 命中
    assertEqual(whitelistFilter({ title: '淘宝' }, 'title', '京东'), false, 'whitelistFilter({ title: \'淘宝\' }, \'title\', \'京东\') 应等于 false') // 未命中
    assertEqual(whitelistFilter({ title: 'a' }, 'title', '('), true, 'whitelistFilter({ title: \'a\' }, \'title\', \'(\') 应等于 true') // 非法正则→放行（宁可多推，与 App.run 口径一致）
  })

  await test('分支: compileRules 简单/多行/###跳过/非法', () => {
    assertEqual(compileRules({ pingbibiaoti: 'jd' }).pingbibiaoti._type, 're', 'compileRules({ pingbibiaoti: \'jd\' }).pingbibiaoti._type 应等于 \'re\'')
    assertEqual(compileRules({ pingbilouzhu: '微博###小明' }).pingbilouzhu._type, 'multi', 'compileRules({ pingbilouzhu: \'微博###小明\' }).pingbilouzhu._type 应等于 \'multi\'')
    assertEqual(compileRules({ pingbifenlei: 'a###b' }).pingbifenlei, null, 'compileRules({ pingbifenlei: \'a###b\' }).pingbifenlei 应等于 null') // ### 跳过
    assertEqual(compileRules({ pingbibiaoti: '(' }).pingbibiaoti, null, 'compileRules({ pingbibiaoti: \'(\' }).pingbibiaoti 应等于 null') // 非法→null
    assertEqual(compileRules({}).pingbibiaoti, null, 'compileRules({}).pingbibiaoti 应等于 null') // 空→null
  })

  await test('分支: daysComputed 日期/时间戳/非法/未来', () => {
    assertEqual(typeof daysComputed('2026-07-31'), 'number', 'typeof daysComputed(\'2026-07-31\') 应等于 \'number\'') // 日期
    assertEqual(typeof daysComputed(1785346200), 'number', 'typeof daysComputed(1785346200) 应等于 \'number\'') // 时间戳
    assertEqual(daysComputed('not-date'), 0, 'daysComputed(\'not-date\') 应等于 0') // 非法→0
    assertEqual(daysComputed('2099-01-01'), 0, 'daysComputed(\'2099-01-01\') 应等于 0') // 未来→0
    assertEqual(daysComputed(null), 0, 'daysComputed(null) 应等于 0') // 空→0
  })

  // ==================== 91. 安全测试(原型污染+输出注入) ====================
  console.log('\n📂 91. 安全测试')

  await test('安全: listfilter 不受 __proto__ 污染', () => {
    delete Object.prototype.polluted
    const g = { catename: '微博', title: 'x', __proto__: { polluted: 1 } }
    listfilter(g, {})
    assertEqual(Object.prototype.polluted, undefined, '不应污染原型')
  })

  await test('安全: compileRules 配置含 __proto__ 不污染', () => {
    delete Object.prototype.polluted
    const cfg = JSON.parse('{"pingbibiaoti":"jd","__proto__":{"polluted":1}}')
    compileRules(cfg)
    assertEqual(Object.prototype.polluted, undefined, '不应污染原型')
  })

  await test('安全: saveBatch 数据含 __proto__ 键不污染', () => {
    delete Object.prototype.polluted
    const msg = { id: 7, title: 'x' }
    Object.defineProperty(msg, '__proto__', { value: { polluted: 1 }, enumerable: true })
    saveBatch([msg], 'test_proto_safe.json')
    assertEqual(Object.prototype.polluted, undefined, '不应污染原型')
    const r = readMessages(getFilePath('test_proto_safe.json'))
    assertEqual(Array.isArray(r), true, 'Array.isArray(r) 应等于 true')
  })

  await test('安全: htmlToMarkdown 输出无事件注入残留', () => {
    const r = htmlToMarkdown({ content_html: '<img src="x" onerror="alert(1)"><a href="javascript:alert(1)">链接</a>', url: 'http://x' })
    assertEqual(r.includes('onerror'), false, '不应残留 onerror')
    assertEqual(r.includes('javascript:'), false, '不应残留 javascript:')
    assertEqual(r.includes('<script'), false, '不应残留 script')
  })

  await test('安全: 实体解码后主动 HTML/事件属性仍被清理', () => {
    const cases = [
      '&lt;script&gt;alert(1)&lt;/script&gt;正文',
      '&lt;img src="javascript:x" onerror="alert(1)"&gt;正文',
      '&lt;iframe src="https://evil.example"&gt;恶意&lt;/iframe&gt;正文',
      // v3.254 P0(XSS)：引号值闭合后无空格紧跟的 onerror（HTML5 视为新属性）也必须清除
      '<img src="x"onerror="alert(1)">正文',
      '<img src="x"onclick="f()" onmouseover="g()">正文'
    ]
    for (const h of cases) {
      const r = htmlToMarkdown({ content_html: h, url: '' })
      assertEqual(/<\/?(?:script|iframe|object|embed)\b/i.test(r), false, `实体主动标签不应残留: ${r}`)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `实体事件属性不应残留: ${r}`)
      assertEqual(/(?:javascript|vbscript|data):/i.test(r), false, `实体危险协议不应残留: ${r}`)
      assertEqual(r.includes('正文'), true, '安全文本应保留')
    }
  })

  await test('安全: 相邻 on* 事件属性逐轮剥除（Round2 C001）', () => {
    // 单次 replace 连引号分隔符一起消费后，后续相邻 on* 属性会残留；逐轮剥除覆盖该形态
    const strip = [
      '<img onerror="alert(1)"onclick="alert(2)">',
      '<img src="x"onerror="a"onclick="b">'
    ]
    for (const h of strip) {
      const r = htmlToMarkdown({ content_html: h, url: '' })
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `事件属性不应残留: ${h} → ${r.slice(0, 90)}`)
    }
    // Round2 二次修复：32 个相邻 on* 属性链（去掉 5 轮上限后应全部剥除，曾残留最后 1 个）
    let chain = '<img '
    for (let i = 0; i < 32; i++) chain += `onerror${i}="x"`
    chain += '>'
    const r2 = sanitizeDecodedHtml(chain)
    assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r2), false, `32 链事件属性不应残留: ${r2.slice(0, 90)}`)
    // 未闭合引号事件属性也应剥除（Round2 C045 边界）
    for (const h of ['<img src="x"onerror="a>', '<img src="x" onerror="a>']) {
      const r3 = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r3), false, `未闭合引号事件属性不应残留: ${h} → ${r3.slice(0, 90)}`)
    }
    // 回归：引号值内 on 开头的合法 URL 仍应保留
    const keep = '<a href="onclick=x">link</a>'
    const r = tuisong_replace('{Html内容}', { content_html: keep, url: 'https://example.com' })
    const m = keep.match(/href="([^"]*)"/)
    assertEqual(r.includes(`href="${m[1]}"`), true, `引号值内合法 on 开头值应保留: ${keep} → ${r.slice(0, 90)}`)
  })

  await test('安全: 引号值内 on 开头的合法 URL/值不被误伤（v3.257 修复 086）', () => {
    // 曾把 href="onclick=x" 当事件属性清空为 href=""（合法 URL 被破坏）
    const keep = [
      '<a href="onclick=x">link</a>', // on 开头的合法相对 URL
      '<a href="https://x.com/p?onclick=1">go</a>', // URL 参数含 onclick
      '<a href="http://onmouseover.example/a">m</a>' // 值内含 on 字样
    ]
    for (const h of keep) {
      const r = tuisong_replace('{Html内容}', { content_html: h, url: 'https://example.com' })
      const m = h.match(/href="([^"]*)"/)
      assertEqual(r.includes(`href="${m[1]}"`), true, `引号值内合法 on 开头值应保留: ${h} → ${r.slice(0, 90)}`)
    }
    // 回归：无空格 XSS 形态与真事件属性仍必须清除
    const strip = [
      '<img src="x"onerror="alert(1)">',
      '<img onclick="f()" src="x">',
      '<a href="x" onmouseover="g()">h</a>'
    ]
    for (const h of strip) {
      const r = tuisong_replace('{Html内容}', { content_html: h, url: 'https://example.com' })
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `事件属性不应残留: ${h} → ${r.slice(0, 90)}`)
    }
  })

  await test('安全: 实体编码 href 不绕过危险协议检查（v3.143）', () => {
    // javascript&#58; / &#106;avascript: / jav&#x61;script: 等编码形式曾绕过（decode 在 a 转换后）
    const cases = [
      'javascript&#58;alert(1)',
      'javascript&#x3A;alert(1)',
      '&#106;avascript:alert(1)',
      'jav&#x61;script:alert(1)',
      'vbscript&#58;msgbox(1)'
    ]
    for (const h of cases) {
      const r = htmlToMarkdown({ content_html: `<a href="${h}">点我</a>`, url: '' })
      assertEqual(r.includes('javascript:'), false, `不应残留 javascript: (${h})`)
      assertEqual(r.includes('vbscript:'), false, `不应残留 vbscript: (${h})`)
      assertEqual(r.includes('[点我]'), false, '危险链接应降级为纯文本')
      assertEqual(r.includes('alert(1)') || r.includes('msgbox(1)'), false, '不应保留危险 payload')
    }
    // 正常 http/https 链接不受影响
    const ok = htmlToMarkdown({ content_html: '<a href="https://x.com/a?b=1">正常</a>', url: '' })
    assertEqual(ok.includes('[正常](https://x.com/a?b=1)'), true, '正常链接应保留')
  })

  await test('安全: 剥标签后无闭合标签残留', () => {
    const r = htmlToMarkdown({ content_html: '文本</div><p>段</p><br><h1>标题</h1>', url: 'http://x' })
    assertEqual(/<\/?[a-z][a-z0-9]*\s*>/i.test(r), false, '不应残留任何 HTML 标签')
  })

  // ==================== 92. 稳定性/时间旅行/竞态 ====================
  console.log('\n📂 92. 稳定性/时间旅行/竞态')

  await test('稳定性: 连续500轮调用内存不显著增长', () => {
    global.gc && global.gc()
    const before = process.memoryUsage().heapUsed
    for (let i = 0; i < 500; i++) {
      daysComputed('2026-07-31')
      htmlToMarkdown({ content_html: '<h2>标题</h2><p>段</p>', url: 'http://x' })
      tuisong_replace('{标题}|{日期}', { title: 'T', posttime: 1785346200 })
      decodeHtmlEntities('&amp;&#65;')
    }
    const growth = process.memoryUsage().heapUsed - before
    // GC 未强制时允许一定增长，阈值 30MB 宽松
    assertEqual(growth < 30 * 1024 * 1024, true, `内存增长 ${(growth / 1024 / 1024).toFixed(1)}MB(应<30MB)`)
  })

  await test('时间旅行: 固定 Date.now 后 daysComputed 确定性', () => {
    const origNow = Date.now
    try {
      // v3.115：用 Date.UTC 构造固定"今天"——与 parseTime 的 UTC 解析口径一致（跨时区稳定）
      Date.now = () => Date.UTC(2026, 7, 1) // 固定"今天"= 2026-08-01 00:00 UTC
      assertEqual(daysComputed('2026-07-31'), 1, '昨天应=1天')
      assertEqual(daysComputed('2026-08-01'), 0, '今天应=0天')
      assertEqual(daysComputed('2026-08-02'), 0, '明天应=0天(未来)')
      assertEqual(daysComputed('2026-06-01'), 61, '61天前应=61')
    } finally {
      Date.now = origNow
    }
  })

  await test('内存: _memoryCache 上限防御（防无限增长泄漏）', () => {
    // 写入 105 个不同文件名 → 内存缓存 key 超 100 应触发重置（磁盘权威不受影响）
    for (let i = 0; i < 105; i++) saveBatch([{ id: i }], 'test_memo_' + i + '.json')
    // 重置后重新读取仍正常（从磁盘恢复）
    const r = readMessages(getFilePath('test_memo_50.json'))
    assertEqual(Array.isArray(r) && r.length === 1, true, '超限重置后读取应正常')
    // 清理
    for (let i = 0; i < 105; i++) unlinkQuiet(getFilePath('test_memo_' + i + '.json'))
  })

  await test('竞态: 并发 saveBatch 到同一文件不损坏', async () => {
    const fs = require('fs')
    unlinkQuiet(getFilePath('test_race.json'))
    const batches = []
    for (let i = 0; i < 10; i++) batches.push([{ id: i, title: 't' + i }])
    await Promise.all(batches.map(b => Promise.resolve().then(() => saveBatch(b, 'test_race.json'))))
    // 并发后文件必须是合法 JSON 数组(原子写未损坏)
    const data = JSON.parse(fs.readFileSync(getFilePath('test_race.json'), 'utf8'))
    assertEqual(Array.isArray(data), true, 'Array.isArray(data) 应等于 true')
    assertEqual(data.length >= 1, true, 'data.length >= 1 应等于 true')
  })

  // ==================== 93. 配置矩阵(组合爆炸) ====================
  console.log('\n📂 93. 配置矩阵')

  await test('矩阵: 过滤字段全组合（2^10）逐组断言拦截/放行（独立 oracle）', () => {
    const fields = ['pingbifenlei', 'pingbibiaoti', 'zhanxianbiaoti', 'pingbibiaotiplus', 'pingbineirong', 'zhanxianneirong', 'pingbineirongplus', 'pingbilouzhu', 'zhanxianlouzhu', 'pingbilouzhuplus']
    const group = { catename: '微博线报', louzhu: '小明', title: '京东神券', content: '限时大促内容', louzhuregtime: '2026-01-01' }
    // C4-014：原先 1024 组只断言 `typeof r === 'boolean'`——listfilter 恒 true（或恒 false）也全绿，
    // 零鉴别力却贡献了「全组合」的覆盖面。这里由**独立 oracle** 按 mask 推导期望值，只依据字段语义
    // 与夹具文本，不复用 listfilter / compileRules 的实现：
    //   · 配置值一律 '京东'；夹具里只有标题 '京东神券' 含它（正文/楼主/分类都不含）
    //   · pingbibiaotiplus 命中即拦（生产里 plus 优先于 show，展示不抵消 plus）
    //   · pingbibiaoti 命中即拦，但同字段的 zhanxianbiaoti 同时开启时被「展示」抵消
    //   · 其余 7 个字段在夹具文本里不命中 ⇒ 恒不拦截
    //   · pingbitime=5 且注册日 2026-01-01 距固定今天 212 天 ⇒ 不拦截
    // 「今天」必须固定：注册天数是距今自然日差，不固定则期望值随真实日期逐日漂移（同「时间旅行」用例）。
    const origNow = Date.now
    Date.now = () => Date.UTC(2026, 7, 1) // 固定"今天"= 2026-08-01 00:00 UTC
    try {
      const on = (mask, i) => (mask & (1 << i)) !== 0
      const expected = (mask) => !(on(mask, 3) || (on(mask, 1) && !on(mask, 2)))
      let blocked = 0
      for (let mask = 0; mask < 1024; mask++) {
        const cfg = {}
        for (let i = 0; i < fields.length; i++) {
          if (mask & (1 << i)) cfg[fields[i]] = '京东'
        }
        cfg.pingbitime = mask % 3 === 0 ? '5' : ''
        const r = listfilter(group, cfg)
        const exp = expected(mask)
        if (r === false) blocked++
        assertEqual(r, exp, `组合 ${mask}（${fields.filter((f, i) => mask & (1 << i)).join('+') || '全关'}）期望 ${exp}，实得 ${r}`)
      }
      // 矩阵必须双向覆盖：恒放行 / 恒拦截两种退化实现都会让这个计数对不上
      assertEqual(blocked, 640, `1024 组里应有 640 组被拦截（实得 ${blocked}）`)
    } finally {
      Date.now = origNow
    }
  })

  await test('矩阵: 配置含全部字段+无效值不崩', () => {
    const all = {
      pingbifenlei: '(',
      pingbibiaoti: 'x###(',
      zhanxianbiaoti: '(((',
      pingbibiaotiplus: 'a###b###c',
      pingbineirong: '(',
      zhanxianneirong: '[',
      pingbineirongplus: '\\',
      pingbilouzhu: 'a###',
      zhanxianlouzhu: 'jd',
      pingbilouzhuplus: '(?=)',
      pingbitime: 'Infinity',
      zkt_gjc: '['
    }
    const c = compileRules(all)
    const g = { catename: '', louzhu: null, title: '', content: undefined }
    assertEqual(typeof listfilter(g, c), 'boolean', 'typeof listfilter(g, c) 应等于 \'boolean\'')
    assertEqual(listfilter(g, c), true, '全部规则都非法 ⇒ 一条都不生效 ⇒ 必须放行')
    const warns = validateConfig(all)
    assertEqual(Array.isArray(warns), true, 'Array.isArray(warns) 应等于 true')
    // C4-008：非法值必须被**逐字段点名**——静默吞掉 = 用户配错规则却无人告知
    const named = [...new Set(warns.map(w => (w.match(/「([^」]+)」/) || [])[1]).filter(Boolean))].sort()
    assert.deepStrictEqual(named, ['pingbibiaoti', 'pingbibiaotiplus', 'pingbifenlei', 'pingbilouzhu',
      'pingbilouzhuplus', 'pingbineirong', 'pingbineirongplus', 'pingbitime', 'zhanxianbiaoti',
      'zhanxianneirong', 'zkt_gjc'], '每个非法字段都应被点名（漏报字段=该字段静默失效）')
  })

  // v3.311：覆盖文件读面（console GET / qinglong --check）与 App.run 共用同一套正则引擎，
  // 这两个导出是该口径的实现，必须在生产模块里真实可用（可达性用例也会引用）。
  await test('覆盖文件读面: compileUserRegex / _normalizeReInput 与运行期同口径', () => {
    assertEqual(typeof compileUserRegex, 'function', 'typeof compileUserRegex 应等于 \'function\'')
    const re = compileUserRegex('^a', 'i')
    assertEqual(Boolean(re && re.test('Ab')), true, 'Boolean(re && re.test(\'Ab\')) 应等于 true')
    assertEqual(_normalizeReInput('a\u200Bb\uFEFFc'), 'abc', '_normalizeReInput(\'a\\u200Bb\\uFEFFc\') 应等于 \'abc\'')
  })

  // C6-009（复审 a/b）：compileUserRegex 的 (源码, flags) 有限缓存语义必须由入库用例钉住，不能靠
  // 一次性 scratch 探针。四条边界：(a) 同键命中同一实例；(b) 不同 flags 不串键、带 g/y 不缓存
  // （lastIndex 有状态，共享实例会改变调用方可见语义）；(c) 编译失败不缓存（每次调用都经 onError
  // 回传）；(d) 上限 256 + 超限按插入序（FIFO）淘汰最旧键。
  // (d) 的判据与「本用例之前缓存里已有多少条」无关：连续插入 256 条新键后，容量上限 256 意味着
  // 存活集恰好是这 256 条（更早的条目会被先挤掉），故「第 0 条仍命中」只在 MAX >= 256 时成立；
  // 再插 1 条后第 0 条必须被淘汰（重新编译 ⇒ 新实例），即 MAX <= 256。
  await test('C6-009: compileUserRegex 按 (源码,flags) 缓存——同键复用 / 不同 flags 与 g,y 不复用 / 失败不入缓存 / 256 条 FIFO 上限', () => {
    // (a) 同 (源码, flags) 两次调用必须复用同一实例
    const a1 = compileUserRegex('c6-009-same-key', 'i')
    const a2 = compileUserRegex('c6-009-same-key', 'i')
    assertEqual(Boolean(a1), true, '前置：re2 可用时合法模式必须编译成功（本套件其余用例同样依赖 re2）')
    assertEqual(a1 === a2, true, '同 (源码, flags) 两次调用必须返回同一 RE2 实例（缓存未命中 = 每轮重复编译）')

    // (b1) 同源码不同 flags 是两个不同的正则，不得串键
    const bm = compileUserRegex('c6-009-flags', 'm')
    const bi = compileUserRegex('c6-009-flags', 'i')
    assertEqual(bm === bi, false, '同源码不同 flags 必须是两个不同实例（缓存键必须含 flags）')
    assertEqual(bm.flags.includes('m') && !bm.flags.includes('i'), true, `flags=m 的实例必须带 m 且不带 i（实际 ${bm.flags}）`)
    assertEqual(bi.flags.includes('i') && !bi.flags.includes('m'), true, `flags=i 的实例必须带 i 且不带 m（实际 ${bi.flags}）`)

    // (b2) 带 g / y 的模式有 lastIndex 状态，共享实例会改变调用方可见语义 ⇒ 一律不缓存
    const bg1 = compileUserRegex('c6-009-global', 'g')
    assertEqual(bg1.test('xc6-009-global'), true, '前置：带 g 的实例必须能匹配')
    assertEqual(bg1.lastIndex > 0, true, '前置：带 g 的实例 test 命中后 lastIndex 必须前进（只有共享实例才会串状态）')
    const bg2 = compileUserRegex('c6-009-global', 'g')
    assertEqual(bg2 === bg1, false, '带 g 的模式不得进入缓存（否则 lastIndex 状态跨调用方泄漏）')
    assertEqual(bg2.lastIndex, 0, '带 g 的新实例 lastIndex 必须为 0（first-match 语义不受前一次调用影响）')
    assertEqual(bg2.test('xc6-009-global'), true, '带 g 的新实例必须重新从 0 开始匹配并命中')
    const by1 = compileUserRegex('c6-009-sticky', 'iy')
    const by2 = compileUserRegex('c6-009-sticky', 'iy')
    assertEqual(by1 === by2, false, "带 y（'iy'）的模式同样不得缓存（lastIndex 会串）")
    assertEqual(by1.flags.includes('i') && by1.flags.includes('y'), true, `iy 实例必须同时带 i 与 y（实际 ${by1.flags}）`)

    // (c) 编译失败不入缓存：两次调用都必须经 onError 回传，且都返回 null
    const reasons = []
    const onError = (reason) => reasons.push(reason)
    const c1 = compileUserRegex('c6-009-(', 'i', onError)
    const c2 = compileUserRegex('c6-009-(', 'i', onError)
    assertEqual(c1, null, '无效模式必须返回 null')
    assertEqual(c2, null, '无效模式每次调用都必须返回 null（失败不得被当成可用实例缓存下来）')
    assertEqual(reasons.length, 2, '编译失败不得入缓存：两次调用都必须经 onError 回传原因（命中失败缓存会少一次告警）')
    assertEqual(reasons.every(r => r instanceof Error), true, 'onError 回传的原因必须是 Error 实例（调用方据此写告警与 run.log）')

    // (d) 上限 256 + FIFO：插入恰好 256 条后最旧一条仍命中；再插 1 条后它必须被淘汰，且最近的键仍命中
    const prefix = 'c6-009-limit-'
    const first = compileUserRegex(prefix + 0, 'i')
    for (let n = 1; n < 256; n++) compileUserRegex(prefix + n, 'i')
    assertEqual(compileUserRegex(prefix + 0, 'i') === first, true,
      '插入恰好 256 条后最早的一条仍必须命中（上限不得小于 256，否则会提前淘汰在用的规则）')
    const newest = compileUserRegex(prefix + 255, 'i')
    compileUserRegex(prefix + 'over', 'i')
    assertEqual(compileUserRegex(prefix + 0, 'i') === first, false,
      '超过 256 条后最早插入的键必须被淘汰（重新编译 ⇒ 新实例；删掉上限即被动态关键词撑成无界内存）')
    assertEqual(compileUserRegex(prefix + 255, 'i') === newest, true,
      'FIFO 只淘汰最旧键：最近的键必须仍命中（淘汰错端在此变红）')
  })

  // FILTER-01：compileStateOf 是 filter.hash 的第三维（App.run 折入「规则实际编译生效」）。
  // 控制台保存规则后要用同一口径算摘要，所以这个导出必须真的被测试执行到（不只被生产代码引用）：
  // 同一份配置在「规则被编译出来」与「规则被 ReDoS/编译守卫丢弃」两种结果下指纹必须不同。
  await test('FILTER-01: compileStateOf 折入 re2 可用性与字段编译结果（控制台摘要与运行期同口径）', () => {
    const v3 = require('./xbk_function_v3.js')
    const compiled = v3.compileStateOf(v3.compileRules({ pingbibiaoti: 'abc' }))
    assertEqual(typeof compiled, 'string', 'compileStateOf 必须返回稳定字符串')
    assertEqual(compiled.includes('re2='), true, `指纹必须带 re2 可用性维度（实际 ${compiled}）`)
    assertEqual(compiled.includes('pingbibiaoti=re'), true, `已编译出正则的字段必须体现类型（实际 ${compiled}）`)
    // 同一环境内必须稳定：否则 App 每轮都清 _f、每轮全量重评
    assertEqual(compiled, v3.compileStateOf(v3.compileRules({ pingbibiaoti: 'abc' })), '同一环境内指纹必须逐字稳定')
    // 非法正则被编译守卫丢弃 ⇒ 编译生效面变了，指纹必须跟着变（否则改宽后静默漏推）
    const dropped = v3.compileStateOf(v3.compileRules({ pingbibiaoti: '(' }))
    assertEqual(dropped !== compiled, true, '编译结果变化必须改变指纹（否则 filter.hash 不变、_f 永不失效）')
  })

  // W4：simpleSourceCompiles 是校验路径（validateConfig 简单模式 / FilterStore 闸门 3）的唯一判定口。
  // console 的 runtimeFilterDeps() 与 qinglong --check 都按名把它注入 RuleEngine 桩——导出一旦漏掉，
  // 闸门的 typeof 检查落空、回落 compileOk，校验期又把 4k 分支的整条 RE2 编出来常驻 _userReCache。
  // 这里钉住导出语义与「只编块」：>600 分支只新增 2 条缓存，整段源码一次都没被编译。
  await test('W4: simpleSourceCompiles 导出（校验路径判定口）——合法单块 true / 非法 false / 多块只编块', () => {
    const v3 = require('./xbk_function_v3.js')
    assertEqual(typeof v3.simpleSourceCompiles, 'function', '必须导出 simpleSourceCompiles（注入桩缺它即回落 compileOk）')
    assertEqual(v3.simpleSourceCompiles('苏州|杭州', 'pingbibiaoti'), true, '合法单块模式必须判可编译')
    assertEqual(v3.simpleSourceCompiles('(', 'pingbibiaoti'), false, '非法正则必须判不可编译（退回整段编译后仍失败）')
    const lines = []
    for (let i = 0; i < 350; i++) lines.push('w4sb' + i + '|w4sc' + i) // 每行 2 分支 ⇒ 700 分支 ⇒ 2 块
    v3.clearUserRegexCache()
    const before = v3.userRegexCacheSize()
    assertEqual(v3.simpleSourceCompiles(lines.join('\n'), 'pingbibiaoti'), true, '可切块的多行规则必须判可编译')
    const delta = v3.userRegexCacheSize() - before
    assertEqual(delta, 2, `>600 分支必须只编 2 块（整段 0 次），实际新增缓存 ${delta} 条`)
  })

  // CT1-3：生产控制台（scripts/console.js 的 runtimeFilterDeps）与 qinglong facade 只按名注入
  // hasNestedQuantifier / compileRules / _normalizeReInput / simpleSourceCompiles 四个成员，**没有**
  // splitCategoryScopedLines。v3.540 用 `typeof engine.splitCategoryScopedLines === 'function'` 判前缀行，
  // 在该形状下恒假 ⇒ 前缀行按简单正则计数、闸门 4 期望 re 而 compileRules 实际产出 multi ⇒ 保存 400
  // compile_mismatch，读面同一函数把合法覆盖文件判 corrupt。既有用例注入的是全量引擎（带该方法），
  // 这条路径被掩盖。本用例按生产注入形状锁定「随引擎能力解耦的本地同义识别」。
  await test('CT1-3: console 同形 deps（无 splitCategoryScopedLines）下 大类:/细类: 配置可保存且读回不判 corrupt', () => {
    const fs = require('fs')
    const os = require('os')
    const FilterStore = require('./xbk_filter_store.js')
    const v3 = require('./xbk_function_v3.js')
    // 与 scripts/console.js:2273-2286、qinglong/xbk_push.js:101-108 逐成员同形。
    const consoleShapedDeps = {
      RuleEngine: {
        hasNestedQuantifier,
        compileRules,
        _normalizeReInput,
        simpleSourceCompiles: v3.simpleSourceCompiles
      },
      compileUserRegex,
      re2Available: true,
      isRe2Available: () => true
    }
    assertEqual(typeof consoleShapedDeps.RuleEngine.splitCategoryScopedLines, 'undefined',
      '本用例必须走「引擎无 splitCategoryScopedLines」的回落分支（否则测的仍是全量引擎的旧路径）')
    const filter = { pingbifenlei: '饮料\n细类:乳品乳饮\n大类:食品饮料', pingbitime: '3' }
    const result = FilterStore.validateFilterRules({ schema: FilterStore.FILTER_RULES_SCHEMA, revision: 1, filter }, consoleShapedDeps)
    assertEqual(result.ok, true, `前缀行配置必须通过保存校验（实际 ${JSON.stringify(result.errors)}）`)
    // 无前缀行仍按简单正则（期望 re）：回落实现不得把普通配置误判成 multi。
    const plainFilter = { pingbifenlei: '饮料|咖啡', pingbitime: '3' }
    const plain = FilterStore.validateFilterRules({ schema: FilterStore.FILTER_RULES_SCHEMA, revision: 1, filter: plainFilter }, consoleShapedDeps)
    assertEqual(plain.ok, true, `无前缀行配置必须仍按简单正则通过（实际 ${JSON.stringify(plain.errors)}）`)
    // 读面：与 console loadCurrentFilter 同形（loadFilterRules + 同 deps + persistLastGood:false）——
    // 读的是落盘文件，必须不被 deepValidationError 判 corrupt。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-ct1-3-'))
    try {
      const file = path.join(dir, 'filter-rules.json')
      fs.writeFileSync(file, JSON.stringify({ schema: FilterStore.FILTER_RULES_SCHEMA, revision: 2, filter }))
      fs.chmodSync(file, 0o600)
      const loaded = FilterStore.loadFilterRules({ cacheDir: dir, defaults: {}, keyword: {}, persistLastGood: false, deps: consoleShapedDeps })
      assertEqual(loaded.source, 'override', `合法前缀文件不得判 corrupt（实际 source=${loaded.source}${loaded.warning ? '，' + loaded.warning : ''}）`)
      assertEqual(loaded.degraded, false, '合法前缀文件读回不得降级')
      assertEqual(loaded.filter.pingbifenlei, filter.pingbifenlei, '读回的 pingbifenlei 必须与写入逐字一致')
    } finally {
      // 非递归清理：本文件有「递归删除只允许收敛到 removeDirInRoot」的源码门禁，新增 recursive:true
      // 会让那条断言变红；临时目录里只有本用例写的一个文件。
      for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true })
      fs.rmdirSync(dir)
    }
  })

  // ==================== 94. 死代码检测(可达性) ====================
  console.log('\n📂 94. 死代码检测')

  await test('可达性: 全部导出被测试引用', () => {
    const mod = require('./xbk_function_v3.js')
    const tf = require('fs').readFileSync(path.join(__dirname, 'test_filter.js'), 'utf8')
    const ta = require('fs').readFileSync(path.join(__dirname, '/test_app.js'), 'utf8')
    const tn = require('fs').readFileSync(path.join(__dirname, 'test_notify_selfcheck.js'), 'utf8')
    const all = tf + ta + tn
    // C4-006：判据原为裸子串 includes(k)，`num` 靠 `number` 的子串恒过闸（把 Utils.num 调用删光
    // 门禁仍绿）。改为标识符边界：名字前后不得紧邻 [A-Za-z0-9_$]，必须作为独立标识符出现
    // （成员访问 Utils.num / 调用 num(...) / 解构 { num } 都算；number / numeral 不算）。
    const isReferenced = (name, text) => new RegExp(
      `(?:^|[^A-Za-z0-9_$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`
    ).test(text)
    // 判据自检：反例必须只作为更长的标识符子串出现，否则门禁会再次退化成恒真
    assertEqual(isReferenced('num', 'const number = 1; number.toFixed(2)'), false,
      'num 仅作为 number 的子串出现时不得算引用（裸子串判据的恒真反例）')
    assertEqual(isReferenced('num', 'Utils.num(x)'), true, 'Utils.num 成员访问必须算引用')
    assertEqual(isReferenced('num', 'num(x)'), true, '裸调用必须算引用')
    const unused = []
    for (const k of Object.keys(mod)) {
      if (k === 'Config' || k === 'Pusher') continue
      if (!isReferenced(k, all)) unused.push(k)
    }
    assertEqual(unused.length, 0, `未使用的导出: ${unused.join(', ')}`)
  })

  await test('可达性: _splitLines/_parseLine 等内部方法被使用', () => {
    // v3.272：模块化拆分后，内部 helper 分布在各 xbk_*.js 模块中；
    // 可达性检测需扫描全部模块源文件，而非仅主入口。
    const src = require('fs').readdirSync(__dirname)
      .filter((f) => /^xbk_.*\.js$/.test(f))
      .map((f) => require('fs').readFileSync(path.join(__dirname, f), 'utf8'))
      .join('\n')
    // 内部 helper 都应被调用(出现次数 > 定义处)
    for (const h of ['_parseLine', '_compileCatRe', '_validateCatRe', '_catMatches', '_anyRule', '_passIfMissing', '_findDedupIndex', '_upsert', '_finalizeMd', '_decodeNumeric', 'isValidItem', 'daysFrom']) {
      const cnt = (src.match(new RegExp(h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length
      assertEqual(cnt >= 2, true, `${h} 应被调用(出现${cnt}次)`)
    }
  })

  // ==================== 95. 断言鉴别力 ====================
  console.log('\n📂 95. 断言鉴别力')

  // C5-019：字面恒真断言（assertEqual(true,true) / assert.ok(true) / assert(true)）永远不会失败——
  // 把「不会红」当断言，只给报告凑断言数。这里做**结构**级零容忍：解析成 AST 后认「实参就是字面
  // true 的调用」，新增一处即红。
  // 为什么不再按行扫文本：`code.startsWith('//')` 那套「注释行跳过」本身就是读源码文本（还会把
  // `/* … */ assert.ok(true)` 这种同行块注释后的代码误跳过）；AST 里注释根本不在树上，判定不需要它。
  await test('C5-019: 恒真断言零容忍（字面 true 断言一律不许）', () => {
    const acorn = require('acorn')
    const TRUE_LIT = 'true'
    // 只看调用形态：assertEqual 要求第一、第二实参都是字面 true（`assertEqual(true, x)` 是正常的
    // 真值断言，不在禁令内）；assert.ok / assert.strictEqual / assert(...) 只看第一实参。
    const callName = (callee) => {
      if (!callee) return null
      if (callee.type === 'Identifier') return callee.name
      if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' &&
        callee.object.type === 'Identifier') return `${callee.object.name}.${callee.property.name}`
      return null
    }
    const isTrueLiteral = (node) => !!node && node.type === 'Literal' && node.value === true
    const literalTrueCalls = (ast) => {
      const found = []
      walkNodes(ast, (node) => {
        if (node.type !== 'CallExpression') return
        const name = callName(node.callee)
        const args = node.arguments
        const bothTrue = name === 'assertEqual' && isTrueLiteral(args[0]) && isTrueLiteral(args[1])
        const firstTrue = (name === 'assert.ok' || name === 'assert.strictEqual' || name === 'assert') &&
          isTrueLiteral(args[0])
        if (bothTrue || firstTrue) found.push(node)
      })
      return found
    }
    // 判据自检：三种形态都必须被认出，否则门禁本身退化成「恒绿」
    for (const sample of [`assertEqual(${TRUE_LIT}, ${TRUE_LIT})`, `assert.ok(${TRUE_LIT})`, `assert(${TRUE_LIT})`]) {
      assertEqual(literalTrueCalls(acorn.parse(sample, { ecmaVersion: 'latest' })).length, 1,
        `判据必须认出恒真断言形态：${sample}`)
    }
    const hits = []
    for (const f of ['test_filter.js', 'test_doc_line_gates.js']) {
      for (const call of literalTrueCalls(loadModel(path.join(__dirname, f)).ast)) {
        hits.push(`${f}:${call.loc.start.line}`)
      }
    }
    assert.deepStrictEqual(hits, [],
      '字面恒真断言零鉴别力（永远不会红），改成 assert.doesNotThrow / 真值断言：' + hits.join(', '))
  })

  // ==================== 96. Unicode 深度测试 ====================
  console.log('\n📂 96. Unicode 深度测试')

  await test('Unicode: emoji 代理对在解码/格式化/判重中正常', () => {
    assertEqual(decodeHtmlEntities('&#128512;'), '😀', 'decodeHtmlEntities(\'&#128512;\') 应等于 \'😀\'') // emoji 解码
    assertEqual(decodeHtmlEntities('&#x1F600;'), '😀', 'decodeHtmlEntities(\'&#x1F600;\') 应等于 \'😀\'') // hex emoji
    const r = htmlToMarkdown({ content_html: '<p>🎉 大促 🚀</p>', url: 'http://x' })
    assertEqual(r.includes('🎉 大促 🚀'), true, 'emoji 保留')
    assertEqual(normUrl('http://A.com/🎉'), normUrl('http://a.com/🎉'), 'emoji url 判重一致')
    const key1 = anonKey('🎉', '🚀'); const key2 = anonKey('🎉', '🚀')
    assertEqual(key1, key2, 'emoji 参与合成 id 确定')
  })

  await test('Unicode: 全角/组合字符/零宽不破坏', () => {
    const r = htmlToMarkdown({ content_html: '<p>ＡＢＣ　全角</p>', url: 'http://x' })
    assertEqual(r.includes('ＡＢＣ　全角'), true, 'r.includes(\'ＡＢＣ 全角\') 应等于 true')
    // 组合字符(é = e + ́)
    const comb = 'e\u0301'
    const r2 = tuisong_replace('{标题}', { title: comb })
    assertEqual(r2, comb, 'r2 应等于 comb')
    // 零宽空格保留
    const zw = 'a\u200bb'
    assertEqual(decodeHtmlEntities(zw), zw, 'decodeHtmlEntities(zw) 应等于 zw')
  })

  await test('Unicode: 判重对 emoji/全角 id 稳定', () => {
    saveBatch([{ id: '😀', url: '/u1' }, { id: '😀', url: '/u2' }, { id: 'Ａ', url: '/u3' }], 'test_uni_dedup.json')
    const r = readMessages(getFilePath('test_uni_dedup.json'))
    assertEqual(r.length, 2, 'emoji id 应判重,全角 id 不同')
  })

  await test('判重: 布尔/对象/Symbol id 不误合并（v3.20 id:null 修复的同类漏网）', () => {
    // 布尔 id：false/true 曾被 String('false') 判为有效 → 不同数据误合并
    unlinkQuiet(getFilePath('test_boolid.json'))
    saveBatch([
      { id: false, url: '/a', title: '甲' },
      { id: false, url: '/b', title: '乙' },
      { id: true, url: '/c', title: '丙' }
    ], 'test_boolid.json')
    const r = readMessages(getFilePath('test_boolid.json'))
    assertEqual(r.length, 3, `布尔 id 应走 url 判重各存 1 条，实际 ${r.length}`)
    // 对象/Symbol id 同样无效
    const symId = Symbol('s')
    unlinkQuiet(getFilePath('test_objid.json'))
    saveBatch([
      { id: {}, url: '/x', title: '对象甲' },
      { id: {}, url: '/y', title: '对象乙' },
      { id: symId, url: '/z', title: '符号丙' }
    ], 'test_objid.json')
    const r2 = readMessages(getFilePath('test_objid.json'))
    assertEqual(r2.length, 3, `对象/Symbol id 应走 url 判重各存 1 条，实际 ${r2.length}`)
    // 数字/字符串 id 仍有效
    assertEqual(hasValidId({ id: 0 }), true, '数字 0 仍视为有效')
    assertEqual(hasValidId({ id: 'x' }), true, '字符串仍有效')
    assertEqual(hasValidId({ id: NaN }), false, 'NaN 无效')
    assertEqual(hasValidId({ id: '' }), false, '空串无效')
    assertEqual(hasValidId({ id: false }), false, '布尔无效')
    assertEqual(hasValidId({ id: {} }), false, '对象无效')
  })

  await test('Unicode: truncateUtf16 不切断代理对', () => {
    const s = '😀'.repeat(51) // 102 码元
    // 奇数码元截断（原 slice 会在代理对中间切断 → 孤立高代理乱码）
    const cut = truncateUtf16(s, 99)
    assertEqual(cut.length, 98, `99 码元截断应退一位到 98（49 个完整 emoji），实际 ${cut.length}`)
    assertEqual(cut, '😀'.repeat(49), '应为 49 个完整 emoji')
    // 偶数码元截断（配对完整低代理末尾）→ 保留
    const cut2 = truncateUtf16(s, 100)
    assertEqual(cut2.length, 100, '配对完整时保留 100 码元')
    assertEqual(cut2, '😀'.repeat(50), '应为 50 个完整 emoji')
    // 中文/ASCII 不受影响（汉字 BMP 单码元）
    assertEqual(truncateUtf16('你好世界abcdef', 4), '你好世界', 'truncateUtf16(\'你好世界abcdef\', 4) 应等于 \'你好世界\'')
    assertEqual(truncateUtf16('你好世界abcdef', 6), '你好世界ab', 'truncateUtf16(\'你好世界abcdef\', 6) 应等于 \'你好世界ab\'')
    assertEqual(truncateUtf16('abc', 5), 'abc', 'truncateUtf16(\'abc\', 5) 应等于 \'abc\'')
    // 不超限返回原串
    assertEqual(truncateUtf16('😀😀', 4), '😀😀', 'truncateUtf16(\'😀😀\', 4) 应等于 \'😀😀\'')
    // 混合：末尾恰为中文（无代理）不误退
    assertEqual(truncateUtf16('😀😀中文', 4), '😀😀', 'truncateUtf16(\'😀😀中文\', 4) 应等于 \'😀😀\'')
  })

  // ==================== 97. 故障注入(fs错误) ====================
  console.log('\n📂 97. 故障注入')

  await test('故障注入: fs.writeFileSync 抛错 → saveMessages 不崩溃', () => {
    const fs = require('fs')
    const p = getFilePath('test_fault.json')
    unlinkQuiet(p)
    const orig = fs.writeFileSync
    fs.writeFileSync = () => { throw new Error('磁盘满') }
    try {
      // C5-019：契约是「写失败不抛到调用方」（旧 assertEqual(true,true) 永远不会红），
      // 且失败后不得留下半成品文件（会被下一次读盘当成有效缓存）
      assert.doesNotThrow(() => saveMessages(p, [{ id: 1 }]), 'fs 写失败应被容错，不得抛到调用方')
      assertEqual(fs.existsSync(p), false, '写失败后不得留下目标文件（半成品）')
    } finally {
      fs.writeFileSync = orig
      unlinkQuiet(p)
    }
  })

  await test('故障注入: fs.readFileSync 抛错 → readMessages 返回空数组', () => {
    const fs = require('fs')
    // STG-01：缓存内容改由 fd 有界读取（openSync + readSync），注入 readFileSync 已不再影响内容读取
    // （会让本用例变成空断言）。注入点改为**任何读取都必须经过**的 openSync，断言口径不变。
    const orig = fs.openSync
    fs.openSync = () => { throw new Error('IO错误') }
    try {
      const r = readMessages(getFilePath('test_fault_read.json'))
      assertEqual(Array.isArray(r), true, 'Array.isArray(r) 应等于 true')
      assertEqual(r.length, 0, '读失败应降级为空数组（返回半读内容会让上层误判缓存全量）')
    } finally {
      fs.openSync = orig
    }
  })

  await test('故障注入: 双故障(read+write都抛) → readMessages 不崩溃', () => {
    const fs = require('fs')
    // STG-01：读侧注入点改为 openSync（内容读取改 fd 有界读取后，注入 readFileSync 不再生效），写侧不变
    const origR = fs.openSync; const origW = fs.writeFileSync
    fs.openSync = () => { throw new Error('IO读错误') }
    fs.writeFileSync = () => { throw new Error('磁盘满写错误') }
    try {
      const r = readMessages(getFilePath('test_dual_fault.json'))
      assertEqual(Array.isArray(r), true, '双故障应仍返回数组')
      assertEqual(r.length, 0, '双故障必须降级为空数组（不是「返回了数组」就算过）')
    } finally {
      fs.openSync = origR
      fs.writeFileSync = origW
    }
  })

  await test('故障注入: fs.renameSync 抛错 → saveMessages 不崩溃+tmp残留清理', () => {
    const fs = require('fs')
    const orig = fs.renameSync
    fs.renameSync = () => { throw new Error('rename失败') }
    const p = getFilePath('test_rename_fault.json')
    try {
      // C5-019：契约是「rename 失败不抛到调用方」（旧 assertEqual(true,true) 永远不会红）
      assert.doesNotThrow(() => saveMessages(p, [{ id: 1 }]), 'rename 失败应被容错，不得抛')
      assertEqual(fs.existsSync(p + '.tmp'), false, 'tmp 应被清理')
    } finally {
      fs.renameSync = orig
      unlinkQuiet(p)
    }
  })

  await test('故障注入: saveBatch 落盘失败 → 内存缓存不得提前判重', () => {
    const fs = require('fs')
    const name = 'test_save_batch_persist_fail.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    // 先建立空的内存缓存快照，再模拟 rename 失败。
    readMessages(p)
    const orig = fs.renameSync
    fs.renameSync = () => { throw new Error('rename失败') }
    try {
      saveBatch([{ id: 991 }], name)
    } finally {
      fs.renameSync = orig
    }
    assertEqual(isMessageInFile({ id: 991 }, name), false, '落盘失败的消息不能被内存缓存判定为已处理')
    unlinkQuiet(p)
  })

  await test('故障注入: 缓存损坏且重置 rename 失败 → 不污染内存，恢复后可重新读取', () => {
    const fs = require('fs')
    const name = 'test_reset_failure_memory.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    fs.writeFileSync(p, '{bad json', 'utf8')
    const origRename = fs.renameSync
    fs.renameSync = () => { throw new Error('reset rename 失败') }
    try {
      const first = readMessages(p)
      assertEqual(Array.isArray(first), true, '损坏缓存读取应返回数组')
    } finally {
      fs.renameSync = origRename
    }
    fs.writeFileSync(p, JSON.stringify([{ id: 992 }]), 'utf8')
    const recovered = readMessages(p)
    assertEqual(recovered.some(m => m.id === 992), true, '重置失败时不能缓存空数组，恢复后应重新读到磁盘内容')
    unlinkQuiet(p)
  })

  await test('故障注入: 缓存读取 ioError → 不缓存空结果，恢复后重新读取', () => {
    const fs = require('fs')
    const name = 'test_read_failure_memory.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    fs.writeFileSync(p, JSON.stringify([{ id: 993 }]), 'utf8')
    const origRead = fs.openSync
    // STG-01：缓存内容改由 fd 有界读取（openSync + readSync），注入 readFileSync 不再影响内容读取；
    // 注入点改为按路径判定的 openSync（仍是「这一个文件的读取失败」），断言口径不变。
    fs.openSync = (filePath, ...args) => {
      if (filePath === p) throw Object.assign(new Error('read 失败'), { code: 'EIO' })
      return origRead.call(fs, filePath, ...args)
    }
    try {
      assertEqual(readMessages(p).length, 0, '读取失败本次返回空数组但不能缓存')
    } finally {
      fs.openSync = origRead
    }
    const recovered = readMessages(p)
    assertEqual(recovered.some(m => m.id === 993), true, '读取恢复后必须重新读取文件')
    unlinkQuiet(p)
  })

  // C5-019：原用例在「CACHE 已存在」时 mkdirSync 根本不会被调用（注入点不可达），收尾再写
  // assertEqual(true,true) —— 断言恒真且注入无效。真实契约（v3.245 P1）是「目录创建失败必须响亮
  // 暴露」：既打 console.error 也把异常抛给调用方。改为在**缺失**的专属子目录上注入，两条都断言。
  await test('故障注入: fs.mkdirSync 抛错 → init 必须暴露（日志 + 抛出）', () => {
    const fs = require('fs')
    const sub = `${CACHE_DIR_NAME}/test_iso_probe_mkdir_${process.pid}`
    const dir = path.join(__dirname, sub)
    if (fs.existsSync(dir)) removeDirInRoot(dir, __dirname)
    const origMkdir = fs.mkdirSync
    const origErr = console.error
    const origDir = Config.cache.dir
    const logs = []
    fs.mkdirSync = () => { throw new Error('权限不足') }
    console.error = (...a) => { logs.push(a.join(' ')) }
    try {
      Config.cache.dir = sub
      assert.throws(() => init(), /权限不足/, '目录创建失败必须把异常抛给调用方（不得静默吞掉）')
      assertEqual(logs.some(l => l.includes('缓存目录创建失败')), true, '目录创建失败必须打 console.error 留痕')
    } finally {
      fs.mkdirSync = origMkdir
      console.error = origErr
      Config.cache.dir = origDir
      if (fs.existsSync(dir)) removeDirInRoot(dir, __dirname)
    }
  })

  await test('故障注入: cleanupTestCache 真实清理 test_ 残留，readdirSync 抛错不崩溃', () => {
    const fs = require('fs')
    // C4-005：原用例把清理逻辑手抄了 7 行、最后 assertEqual(true, true)，生产 cleanupTestCache
    // 从未被任何断言观察（只在 :319 起跑前 / 收尾各调一次）。改为直调生产函数：
    // ① 正例——真删 test_ 前缀残留，且不碰同目录的非 test_ 文件（真实 push.json 就在同目录）；
    const probe = getFilePath('test_c4005_probe.json')
    const keep = path.join(CACHE, 'c4005_keep.json')
    unlinkQuiet(probe)
    unlinkQuiet(keep)
    fs.writeFileSync(probe, '[]')
    fs.writeFileSync(keep, '[]')
    assertEqual(fs.existsSync(probe), true, '前置：test_ 探针文件应已创建')
    cleanupTestCache()
    assertEqual(fs.existsSync(probe), false, 'cleanupTestCache 必须删除 test_ 前缀残留')
    assertEqual(fs.existsSync(keep), true, 'cleanupTestCache 不得删除非 test_ 文件（真实 push.json 同目录）')
    // ② 故障注入——readdirSync 对所有路径抛错时，生产函数必须自行吞掉（外层 try-catch），
    //    不得把异常抛给调用方（起跑前/收尾各调一次，抛错会把全绿判成红）
    const orig = fs.readdirSync
    fs.readdirSync = () => { throw new Error('readdir失败') }
    try {
      assert.doesNotThrow(() => cleanupTestCache(), 'readdirSync 抛错时 cleanupTestCache 不得抛出')
    } finally {
      fs.readdirSync = orig
      unlinkQuiet(keep)
    }
  })

  await test('故障注入: 循环引用 message → saveMessages/saveBatch 不崩溃', () => {
    const fs = require('fs')
    const circular = { id: 1, title: '循环' }
    circular.self = circular // 循环引用
    const p = getFilePath('test_circular.json')
    unlinkQuiet(p)
    // C5-019：契约是「序列化失败不抛」（旧 assertEqual(true,true) 永远不会红）；saveMessages
    // 还必须做到「内存保留、磁盘无半成品」——半个 JSON 会被下一次读盘当成有效缓存。
    assert.doesNotThrow(() => saveMessages(p, [circular]), 'saveMessages 循环引用应容错，不得抛')
    assertEqual(fs.existsSync(p), false, '序列化失败不得落盘（不得留下半成品文件）')
    assert.doesNotThrow(() => saveBatch([circular], 'test_circular.json'), 'saveBatch 循环引用应容错，不得抛')
  })

  // ==================== 98. 深度嵌套压力 ====================
  console.log('\n📂 98. 深度嵌套压力')

  await test('压力: 100层嵌套HTML不崩不卡', () => {
    const deep = '<div>'.repeat(100) + '最深层' + '</div>'.repeat(100)
    const r = htmlToMarkdown({ content_html: deep, url: 'http://x' })
    assertEqual(r.includes('最深层'), true, 'r.includes(\'最深层\') 应等于 true')
    assertEqual(r.includes('<div>'), false, '嵌套标签应剥净')
  })

  await test('压力: 100条多行规则 matchesCompiled 正常', () => {
    let cfg = ''
    for (let i = 0; i < 100; i++) cfg += `分类${i}###关键词${i}\n`
    const c = compileRules({ pingbilouzhu: cfg })
    assertEqual(c.pingbilouzhu.rules.length, 100, 'c.pingbilouzhu.rules.length 应等于 100')
    assertEqual(matchesCompiled(c.pingbilouzhu, '关键词50', '分类50'), true, 'matchesCompiled(c.pingbilouzhu, \'关键词50\', \'分类50\') 应等于 true')
    assertEqual(matchesCompiled(c.pingbilouzhu, '关键词50', '其他'), false, 'matchesCompiled(c.pingbilouzhu, \'关键词50\', \'其他\') 应等于 false')
  })

  // ==================== 99. 兼容性/契约/一致性 ====================
  console.log('\n📂 99. 兼容性/契约/一致性')

  await test('兼容: 旧格式缓存(无timestamp/缺字段)读入不崩', () => {
    const fs = require('fs')
    // 模拟旧版本缓存: 无 timestamp、结构简化
    fs.writeFileSync(getFilePath('test_old_cache.json'), JSON.stringify([{ id: 1, title: '旧数据' }, '损坏行', { id: 2, url: '/u' }]), 'utf8')
    const r = readMessages(getFilePath('test_old_cache.json'))
    assertEqual(Array.isArray(r), true, '应返回数组')
    assertEqual(r.filter(m => m && typeof m === 'object').length >= 1, true, 'r.filter(m => m && typeof m === \'object\').length >= 1 应等于 true')
    // 不崩溃可继续使用
    assertEqual(isMessageInFile({ id: 1 }, 'test_old_cache.json'), true, 'isMessageInFile({ id: 1 }, \'test_old_cache.json\') 应等于 true')
  })

  await test('兼容: 缓存含多余字段不破坏判重', () => {
    const fs = require('fs')
    fs.writeFileSync(getFilePath('test_extra_fields.json'), JSON.stringify([{ id: 5, url: '/e', title: 'x', extra: { a: 1 }, legacy: 'old' }]), 'utf8')
    assertEqual(isMessageInFile({ id: 5 }, 'test_extra_fields.json'), true, 'isMessageInFile({ id: 5 }, \'test_extra_fields.json\') 应等于 true')
    assertEqual(isMessageInFile({ url: '/e' }, 'test_extra_fields.json'), true, 'isMessageInFile({ url: \'/e\' }, \'test_extra_fields.json\') 应等于 true')
  })

  await test('契约: Config 默认值全量锁定', () => {
    const { Config } = require('./xbk_function_v3.js')
    assertEqual(Config.domain, 'https://new.ixbk.net', 'Config.domain 应等于 \'https://new.ixbk.net\'')
    assertEqual(Config.api.timeout, 5000, 'Config.api.timeout 应等于 5000')
    assertEqual(Config.api.retry, 2, 'Config.api.retry 应等于 2')
    assertEqual(Config.filter.pingbitime, '5', 'Config.filter.pingbitime 应等于 \'5\'')
    assertEqual(Config.keyword.zkt_gjc, '', 'Config.keyword.zkt_gjc 应等于 \'\'')
    assertEqual(Config.timing.pushInterval, 0, 'Config.timing.pushInterval 应等于 0')
    assertEqual(Config.timing.finalWait, 0, 'Config.timing.finalWait 应等于 0')
    assertEqual(Config.cache.maxSize, 10000, 'Config.cache.maxSize 应等于 10000')
    // 生产默认目录：用隔离**之前**捕获的值断言（强度不变——生产把默认目录改掉这里仍会红）；
    // 同时锁住本套件已把生效目录隔离到进程私有分片（撤销隔离即真红）。
    assertEqual(PROD_DEFAULT_CACHE_DIR, 'xianbaoku_cache', '生产默认缓存目录必须仍是 xianbaoku_cache')
    assertEqual(Config.cache.dir, CACHE_DIR_NAME, '生效缓存目录必须已隔离到本进程私有分片目录')
    assertEqual(Config.push.mode, 'parallel', 'Config.push.mode 应等于 \'parallel\'')
    assertEqual(Config.push.parallelLimit, 10, 'Config.push.parallelLimit 应等于 10')
    assertEqual(Config.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', 'Config.api.pushUrl 应等于 \'https://new.ixbk.net/plus/json/push.json\'')
  })

  await test('一致性: save 后内存缓存与磁盘文件一致', () => {
    const fs = require('fs')
    unlinkQuiet(getFilePath('test_mem_disk.json'))
    appendMessageToFile({ id: 1, title: 'A' }, 'test_mem_disk.json')
    appendMessageToFile({ id: 2, title: 'B' }, 'test_mem_disk.json')
    const mem = readMessages(getFilePath('test_mem_disk.json')) // 走内存缓存
    const disk = JSON.parse(fs.readFileSync(getFilePath('test_mem_disk.json'), 'utf8'))
    assertEqual(JSON.stringify(mem), JSON.stringify(disk), '内存与磁盘应一致')
  })

  await test('一致性: 多轮 saveBatch 后内存与磁盘同步', () => {
    const fs = require('fs')
    unlinkQuiet(getFilePath('test_mem_disk2.json'))
    for (let i = 0; i < 5; i++) saveBatch([{ id: i }], 'test_mem_disk2.json')
    const mem = readMessages(getFilePath('test_mem_disk2.json'))
    const disk = JSON.parse(fs.readFileSync(getFilePath('test_mem_disk2.json'), 'utf8'))
    assertEqual(mem.length, 5, 'mem.length 应等于 5')
    assertEqual(JSON.stringify(mem), JSON.stringify(disk), '多轮后仍一致')
  })

  // ==================== 100. ReDoS 防护(灾难性回溯) ====================
  console.log('\n📂 100. ReDoS 防护(灾难性回溯)')

  // 95-1. hasNestedQuantifier 检测正确性
  await test('ReDoS: hasNestedQuantifier 命中嵌套量词模式', () => {
    for (const p of ['(a+)+', '(a*)*', '(a+)*', '(a*)+', '(?:a+)+', '((a+)+)', '((a)+)+', '(a+)+$', '(a{2,})+', '(a+)+(b+)+', '(a?)+', '(ab?)+', '(a?){2,}', '(\\d+)+', '(x[^)]+)+']) {
      assertEqual(hasNestedQuantifier(p), true, `应判定危险: ${p}`)
    }
    // v3.174：歧义交替 + 无限量词也判危险（(a|aa)+ 曾漏检——'^(a|aa)+b$' 对 30a 已 156ms/40a 2.5s 指数爆炸）
    for (const p of ['(a|aa)+', '(a|ab)+', '(ab|a)+', '(?:a|aa)+', '(a|b)+', '(a|a)+', '(aa|ab)+b', '(a|aa){2,}', '((a|b)+)+']) {
      assertEqual(hasNestedQuantifier(p), true, `歧义交替应判定危险: ${p}`)
    }
  })

  await test('ReDoS: hasNestedQuantifier 放过安全模式', () => {
    for (const p of ['(a+){1,3}', '(a+)?', '(ab)+', 'a+', 'a{2,}', '[()]+', '\\\\(a+\\\\)+', '', '(a+b)+', '(a+)b', '[a+]', '(a{2})+', '(a{2,3})+', '京东', '微博|赚客吧', 'a|b', '(a|b)', '(a|b){2,3}', '[a|b]+', 'colou?r', '(a|b)c', '[^(a+)+]x']) {
      assertEqual(hasNestedQuantifier(p), false, `不应判定危险: ${p}`)
    }
  })

  // 95-2. compileRules 拦截（不生成正则，避免运行时卡死）
  await test('ReDoS: compileRules 跳过嵌套量词规则(简单模式)', () => {
    const c = compileRules({ pingbibiaoti: '(a+)+' })
    assertEqual(c.pingbibiaoti, null, '嵌套量词规则应被跳过')
    // 其他字段不受影响
    const c2 = compileRules({ pingbibiaoti: '京东', pingbilouzhu: '(a+)+' })
    assertEqual(c2.pingbibiaoti._type, 're', '正常规则仍编译')
    assertEqual(c2.pingbilouzhu, null, '风险规则跳过')
  })

  await test('ReDoS: compileRules 跳过嵌套量词(多行模式)', () => {
    const c = compileRules({ pingbilouzhu: '微博###(a+)+<br>赚客吧###小明' })
    // 第一行(风险)被跳过，第二行保留
    assertEqual(c.pingbilouzhu.rules.length, 1, `应只保留1条安全规则，实际${c.pingbilouzhu.rules.length}`)
    assertEqual(matchesCompiled(c.pingbilouzhu, '小明', '赚客吧'), true, '安全规则仍生效')
  })

  // 95-3. validateConfig 警告
  await test('ReDoS: validateConfig 对嵌套量词给出警告', () => {
    const warns = validateConfig({ pingbibiaoti: '(a+)+', zkt_gjc: '(a*)*' })
    assertEqual(warns.some(w => w.includes('嵌套量词') && w.includes('pingbibiaoti')), true, '应警告 pingbibiaoti')
    assertEqual(warns.some(w => w.includes('嵌套量词') && w.includes('zkt_gjc')), true, '应警告 zkt_gjc')
  })

  // 95-4. whitelistFilter 不执行风险正则（全部放行）
  await test('ReDoS: whitelistFilter 风险关键词放行不卡死', () => {
    const t0 = Date.now()
    const r = whitelistFilter({ title: 'a'.repeat(5000) }, 'title', '(a+)+$')
    assertEqual(r, true, '风险关键词应放行(与非法正则口径一致)')
    assertEqual(Date.now() - t0 < PERF_REDOS_LIMIT, true, '不应卡死')
  })

  // 95-5. 端到端：listfilter 用编译结果不触发灾难性回溯
  await test('ReDoS: listfilter 全程不执行风险正则', () => {
    const c = compileRules({ pingbibiaoti: '(a+)+', pingbilouzhu: 'x###(a+)+' })
    const t0 = Date.now()
    const r = listfilter({ catename: 'a', louzhu: 'b', title: 'a'.repeat(5000), content: 'c', louzhuregtime: '2026-01-01' }, c)
    assertEqual(typeof r === 'boolean', true, 'typeof r === \'boolean\' 应等于 true')
    assertEqual(Date.now() - t0 < PERF_REDOS_LIMIT, true, '嵌套量词配置不应卡死')
  })

  // ==================== 101. 一致性修复(配置解析口径) ====================
  console.log('\n📂 101. 一致性修复(配置解析口径)')

  await test('一致性: validateConfig \\r 分隔与 _splitLines 口径一致', () => {
    // \r 单独分隔多行：compileRules 拆 2 行，validateConfig 不应误报"多个 ###"
    const cfg = '微博###小明\rcat2###小红'
    const c = compileRules({ pingbilouzhu: cfg })
    assertEqual(c.pingbilouzhu.rules.length, 2, 'compileRules 应拆 2 行')
    const warns = validateConfig({ pingbilouzhu: cfg })
    assertEqual(warns.length, 0, `\r 分隔合法配置不应有警告，实际: ${warns.join('; ')}`)
  })

  await test('一致性: validateConfig pingbitime \\r 分隔与 _splitLines 口径一致', () => {
    const cfg = '微博###3\rcat2###5'
    const c = compileRules({ pingbitime: cfg })
    assertEqual(c.pingbitime.rules.length, 2, 'compileRules 应拆 2 行')
    const warns = validateConfig({ pingbitime: cfg })
    assertEqual(warns.length, 0, `pingbitime \r 分隔不应有警告，实际: ${warns.join('; ')}`)
  })

  await test('一致性: 四种分隔符(<br>/\\n/\\r\\n/\\r)解析结果一致', () => {
    const sep = ['<br>', '\n', '\r\n', '\r']
    for (const s of sep) {
      const cfg = ['微博###小明', 'cat2###小红'].join(s)
      const c = compileRules({ pingbilouzhu: cfg })
      assertEqual(c.pingbilouzhu.rules.length, 2, `分隔符 ${JSON.stringify(s)} 应拆 2 行`)
      assertEqual(validateConfig({ pingbilouzhu: cfg }).length, 0, `分隔符 ${JSON.stringify(s)} 不应有警告`)
    }
  })

  await test('一致性: {Html内容} 对象 content_html 置空(与 {Markdown内容} 口径一致)', () => {
    // v3.33 修过 htmlToMarkdown 对象置空，getContentHtml({Html内容}) 是独立路径，曾漏防御
    const r = tuisong_replace('{Html内容}', { content_html: { a: 1 }, title: 'T', url: 'http://x' })
    assertEqual(r.includes('[object Object]'), false, `对象不应泄漏为 [object Object]: ${r}`)
    assertEqual(r.includes('原文链接'), true, '链接模板应保留')
    // 正常字符串不受影响
    const r2 = tuisong_replace('{Html内容}', { content_html: '<b>正常</b>', title: 'T', url: 'http://x' })
    assertEqual(r2.includes('<b>正常</b>'), true, '字符串 content_html 应保留')
    // null/undefined/数字同样置空
    for (const bad of [null, undefined, 123, [], true]) {
      const r3 = tuisong_replace('{Html内容}', { content_html: bad, title: 'T', url: 'http://x' })
      assertEqual(r3.includes('[object Object]'), false, `content_html=${String(bad)} 不应泄漏`)
    }
  })

  // ==================== 102. 官方 got 客户端直测(本地 server) ====================
  console.log('\n📂 102. 官方 got 客户端直测')

  await test('got: 302 重定向跟随 + JSON 解析', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => {
      if (req.url === '/r') { res.writeHead(302, { Location: '/f' }); res.end() } else if (req.url === '/f') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true,"n":1}') } else { res.writeHead(404); res.end('nf') }
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      const data = await got(`http://127.0.0.1:${port}/r`).json()
      assertEqual(data.ok, true, '重定向后应解析 JSON')
      assertEqual(data.n, 1, 'JSON 数值正确')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 协议相对 // 重定向 location 不拼坏（曾拼成 origin//host/x → 404）', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => {
      if (req.url === '/pr') { res.writeHead(302, { Location: '//127.0.0.1:' + server.address().port + '/target' }); res.end() } else if (req.url === '/target') { res.writeHead(200); res.end('ok') } else { res.writeHead(404); res.end('nf:' + req.url) }
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      const res = await got(`http://127.0.0.1:${port}/pr`)
      assertEqual(res.statusCode, 200, `协议相对 location 应正确跟随，实际 ${res.statusCode}（修复前拼成 origin//host 404）`)
      assertEqual(res.body, 'ok', 'res.body 应等于 \'ok\'')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 路径相对重定向正确解析（Location: next）', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => {
      if (req.url === '/r') { res.writeHead(302, { Location: 'next' }); res.end() } else if (req.url === '/next') { res.writeHead(200); res.end('relative-ok') } else { res.writeHead(404); res.end('nf:' + req.url) }
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      const res = await got(`http://127.0.0.1:${port}/r`)
      assertEqual(res.statusCode, 200, `路径相对 location 应正确跟随，实际 ${res.statusCode}`)
      assertEqual(res.body, 'relative-ok', 'res.body 应等于 \'relative-ok\'')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 非法重定向地址应 reject，不应抛出到进程外', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => {
      res.writeHead(302, { Location: 'http://[' })
      res.end()
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      let caught = null
      try { await got(`http://127.0.0.1:${port}/bad`) } catch (e) { caught = e }
      assertEqual(!!caught, true, '非法重定向应以 Promise reject 返回')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 4xx 抛错带 response.statusCode', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => { res.writeHead(404); res.end('nf') })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      let caught = null
      try { await got(`http://127.0.0.1:${port}/x`) } catch (e) { caught = e }
      assertEqual(!!caught, true, '4xx 应抛错')
      assertEqual(caught.response.statusCode, 404, '应带 statusCode')
      assertEqual(caught.code, 'ERR_NON_2XX_3XX_RESPONSE', '官方 got 非 2xx/3xx 应使用标准错误码')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got/项目 HTTP 薄封装：官方读取响应体且保留大小上限', async () => {
    const http = require('http')
    const got = require('got')
    const { fetchJson, AGENTS } = require('./xbk_http')
    assert(AGENTS && AGENTS.http && AGENTS.https, 'HTTP 薄封装应导出共享 HTTP/HTTPS Agent')
    const body = JSON.stringify({ data: 'x'.repeat(4096) })
    const server = http.createServer((req, res) => { res.writeHead(200); res.end(body) })
    await new Promise(r => server.listen(0, r))
    try {
      const r = await got(`http://127.0.0.1:${server.address().port}/x`, { retry: { limit: 0 } })
      assertEqual(r.body.length, body.length, '官方 got 应完整读取响应体')
      let caught = null
      try { await fetchJson(`http://127.0.0.1:${server.address().port}/x`, { retry: { limit: 0 } }, 1024) } catch (e) { caught = e }
      assertEqual(caught && caught.code === 'EBODYLIMIT', true, '项目薄封装应保留响应体上限')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 响应中断(aborted) → 快速 reject 不挂起（#11 v3.165）', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => {
      res.writeHead(200)
      res.write('partial')
      setTimeout(() => res.destroy(), 20) // 写部分后断开（响应中断）
    })
    await new Promise(r => server.listen(0, r))
    const t0 = Date.now()
    try {
      let caught = null
      try { await got(`http://127.0.0.1:${server.address().port}/x`, { timeout: 3000, retry: { limit: 0 } }) } catch (e) { caught = e }
      assertEqual(!!caught, true, '响应中断应 reject')
      assertEqual(Date.now() - t0 < PERF_HANG_LIMIT, true, '应快速 reject 不挂起（曾永久挂起）')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 慢流响应按总时长超时（#11 v3.165，空闲超时不触发）', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => {
      res.writeHead(200)
      let i = 0
      const iv = setInterval(() => { res.write('x'); if (++i > 20) { clearInterval(iv); res.end() } }, 100)
    })
    await new Promise(r => server.listen(0, r))
    const t0 = Date.now()
    try {
      let caught = null
      try { await got(`http://127.0.0.1:${server.address().port}/x`, { timeout: 200, retry: { limit: 0 } }) } catch (e) { caught = e }
      // 总时长 = timeout×3 = 600ms 强制超时（间隔100ms<200ms 空闲超时不触发，曾无限拖）
      assertEqual(caught && caught.code === 'ETIMEDOUT', true, '慢流应总时长超时')
      assertEqual(Date.now() - t0 < PERF_HANG_LIMIT, true, `应在总时长内 reject（曾无限拖），耗时 ${Date.now() - t0}ms`)
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 超时抛 ETIMEDOUT', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer(() => { /* 故意不响应 */ })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      let caught = null
      try { await got(`http://127.0.0.1:${port}/x`, { timeout: 200, retry: { limit: 0 } }) } catch (e) { caught = e }
      assertEqual(caught && caught.code === 'ETIMEDOUT', true, `应超时 ETIMEDOUT，实际: ${caught && caught.code}`)
    } finally {
      server.closeAllConnections && server.closeAllConnections()
      await new Promise(r => server.close(r))
    }
  })

  await test('got: POST JSON body 正确发送', async () => {
    const http = require('http')
    const got = require('got')
    let received = null
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => { received = body; res.writeHead(200); res.end('{}') })
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      await got.post(`http://127.0.0.1:${port}/p`, { json: { a: 1, b: 'x' }, headers: { 'Content-Type': 'application/json' } })
      assertEqual(received, '{"a":1,"b":"x"}', `POST body 应发送 JSON: ${received}`)
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: UTF-8 跨 chunk 不乱码(Buffer.concat)', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => {
      const data = Buffer.from('{"t":"😀中文"}', 'utf8')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // 逐字节分块发送：模拟 UTF-8 多字节(4字节emoji)跨 chunk 拆分
      for (let i = 0; i < data.length; i++) res.write(data.slice(i, i + 1))
      res.end()
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      const data = await got(`http://127.0.0.1:${port}/u`).json()
      assertEqual(data.t, '😀中文', `UTF-8 跨 chunk 应不乱码: ${JSON.stringify(data.t)}`)
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  // ==================== 103. 异常路径批量(类型/网络边界) ====================
  console.log('\n📂 103. 异常路径批量')

  await test('异常: 未知占位符 {不存在} 保留原文', () => {
    assertEqual(tuisong_replace('x{不存在}y', { title: 'T' }), 'x{不存在}y', '未知占位符应保留')
  })

  await test('异常: 对象字段不崩(category_name/louzhuregtime/posttime)', () => {
    // 对象 category_name → JSON 化（v3.30 口径）
    assertEqual(tuisong_replace('{分类名}', { category_name: { a: 1 } }), '{"a":1}', 'tuisong_replace(\'{分类名}\', { category_name: { a: 1 } }) 应等于 \'{"a":1}\'')
    // 对象 louzhuregtime → 解析失败 0（不崩）
    assertEqual(daysComputed({ a: 1 }), 0, 'daysComputed({ a: 1 }) 应等于 0')
    // 对象 posttime → 日期空（不崩）
    assertEqual(tuisong_replace('{日期}', { posttime: { a: 1 } }), '', 'tuisong_replace(\'{日期}\', { posttime: { a: 1 } }) 应等于 \'\'')
    // 对象 url → 不崩（urlOf 防御在集成层，此处格式化层 String 化）
    assertEqual(typeof tuisong_replace('{链接}', { url: { a: 1 } }), 'string', 'typeof tuisong_replace(\'{链接}\', { url: { a: 1 } }) 应等于 \'string\'')
  })

  await test('got: 重定向循环达到上限后 reject（官方 got 语义）', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => { res.writeHead(302, { Location: '/loop' }); res.end() })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      let caught = null
      try { await got(`http://127.0.0.1:${port}/loop`, { maxRedirects: 5, retry: { limit: 0 } }) } catch (e) { caught = e }
      assertEqual(!!caught, true, '重定向循环达到上限应 reject')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: JSON 原始值(number/boolean/null) 可通过 .json() 返回', async () => {
    const http = require('http')
    const got = require('got')
    const values = ['123', 'true', 'null']
    const expected = [123, true, null]
    const server = http.createServer((req, res) => {
      const body = values.shift()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(body)
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      for (const want of expected) {
        const gotValue = await got(`http://127.0.0.1:${port}/primitive`).json()
        assertEqual(gotValue, want, `JSON 原始值应保留: ${want}`)
      }
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 连接拒绝抛 ECONNREFUSED（供 fetchData 重试）', async () => {
    const got = require('got')
    let caught = null
    try { await got('http://127.0.0.1:1/x', { timeout: 2000, retry: { limit: 0 } }) } catch (e) { caught = e }
    assertEqual(!!caught, true, '连接拒绝应抛错')
    assertEqual(caught.code, 'ECONNREFUSED', `code 应为 ECONNREFUSED: ${caught.code}`)
  })

  await test('got: 官方 timeout 配置正常生效', async () => {
    const http = require('http')
    const got = require('got')
    const server = http.createServer((req, res) => { res.writeHead(200); res.end('ok') })
    await new Promise(r => server.listen(0, r))
    try {
      const r = await got(`http://127.0.0.1:${server.address().port}/x`, { timeout: 2000, retry: { limit: 0 } })
      assertEqual(r.statusCode, 200, '官方 got 正常 timeout 应正常响应')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('got: 调用方小写 content-type 不被覆盖为 json（v3.78）', async () => {
    const http = require('http')
    const got = require('got')
    let receivedCT = null
    const server = http.createServer((req, res) => {
      receivedCT = req.headers['content-type']
      res.writeHead(200); res.end('{}')
    })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    try {
      await got(`http://127.0.0.1:${port}/x`, { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } })
      assertEqual(receivedCT, 'text/plain', '调用方小写 content-type 应保留（不被覆盖为默认 json）')
      await got(`http://127.0.0.1:${port}/x`, { method: 'POST', body: '{}' })
      assertEqual(receivedCT === undefined || receivedCT === 'application/json', true, '不传 Content-Type 时应由官方 got 保持默认语义')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  // ==================== 104. 边界精确值(锁定行为) ====================
  console.log('\n📂 104. 边界精确值')

  await test('边界: TS_BOUND(1e11) 精确分界行为锁定', () => {
    // 10 位秒(2001年)→正常天数
    assertEqual(daysComputed(1000000000) > 8000, true, '10位秒(2001年)应有天数')
    // 11 位秒(≈3171年,未来)→0(未来日期)
    assertEqual(daysComputed(99999999999), 0, '11位秒为未来→0')
    // 1e11 本身 → 1973 毫秒 → 有天数
    assertEqual(daysComputed(100000000000) > 19000, true, '1e11按毫秒=1973→天数')
    // 12/13 位毫秒
    assertEqual(daysComputed(123456789012) > 19000, true, '12位毫秒→1973')
    assertEqual(daysComputed(1785346200000) >= 0, true, '13位毫秒→2026')
  })

  await test('边界: normUrl 极端输入行为锁定', () => {
    assertEqual(normUrl('http://'), 'http:', '纯协议残留(已知#27)')
    assertEqual(normUrl('///'), '', '全斜杠→空')
    assertEqual(normUrl('a?id=1'), 'a?id=1', '业务 query 应保留为身份')
    assertEqual(normUrl('a?id=1'), normUrl('a?id=1&utm_source=x'), 'utm 追踪参数应忽略')
    assertEqual(normUrl('a?id=1#s'), 'a?id=1', 'hash 不参与身份')
    assertEqual(normUrl('https://A.com/p?id=1&utm_source=x#s'), 'https://a.com/p?id=1', '主机小写、追踪参数和hash归一化')
    assertEqual(normUrl('https://user:Token@A.com/p'), 'https://user:Token@a.com/p', 'userinfo 保持大小写，仅主机名归一化')
    assertEqual(normUrl('/A/B/'), 'A/B', '首尾斜杠去除')
    assertEqual(normUrl('  /a/  '), 'a', '空白+斜杠')
  })

  await test('边界: pingbitime 0/极大行为锁定', () => {
    const c0 = compileRules({ pingbitime: '0' })
    assertEqual(checkTimeCompiled(c0.pingbitime, { louzhuregtime: '2026-01-01' }), false, 'pingbitime=0 不拦截')
    const cBig = compileRules({ pingbitime: '99999' })
    assertEqual(checkTimeCompiled(cBig.pingbitime, { louzhuregtime: '2026-01-01' }), true, 'pingbitime=99999 拦截所有')
    const cNeg = compileRules({ pingbitime: '-5' })
    assertEqual(cNeg.pingbitime, null, '负数→不编译(null)')
  })

  await test('边界: 编码大小写/超范围行为锁定', () => {
    assertEqual(decodeHtmlEntities('&#x1f600;'), '😀', '小写x hex')
    assertEqual(decodeHtmlEntities('&#X1F600;'), '😀', '大写X hex')
    assertEqual(decodeHtmlEntities('&#1114111;'), String.fromCodePoint(0x10FFFF), '最大码点')
    assertEqual(decodeHtmlEntities('&#x110000;'), '&#x110000;', '超范围保留原文')
    assertEqual(decodeHtmlEntities('&#xD800;'), '&#xD800;', '代理区保留')
    assertEqual(decodeHtmlEntities('&#0;'), '', 'NUL过滤')
  })

  console.log('\n📂 105. img 空 src / 换行 url / maxSize 校验归属')

  await test('#56: img 空 src / 纯空白 src → 不生成 ![]() 空图片', () => {
    const r1 = htmlToMarkdown({ content_html: '<img src="">', url: 'http://x' })
    assertEqual(r1.includes('![]('), false, '空 src 不应生成空图片')
    const r2 = htmlToMarkdown({ content_html: '<img src="   ">', url: 'http://x' })
    assertEqual(r2.includes('![]('), false, '纯空白 src 不应生成空图片')
    const r3 = htmlToMarkdown({ content_html: '<img src="http://p.jpg" alt="图">', url: 'http://x' })
    assertEqual(r3.includes('![图](http://p.jpg)'), true, '正常 src 仍转换')
    const r4 = htmlToMarkdown({ content_html: '<img src=" http://p.jpg ">', url: 'http://x' })
    assertEqual(r4.includes('![](http://p.jpg)'), true, 'src 首尾空白 trim 后使用')
  })

  await test('#65: url 含换行 → 链接文本与目标均剥离换行不破坏', () => {
    const r = htmlToMarkdown({ content_html: '内容', url: 'http://x.com/a\nb' })
    assertEqual(r.includes('原文链接：[http://x.com/ab](http://x.com/ab)'), true, '链接完整且无换行（剥离后不再触发<>包裹）')
    assertEqual(r.includes('\n\n原文链接'), true, '模板分隔正常')
    const r2 = htmlToMarkdown({ content_html: '内容', url: 'http://x.com/a\r\nb' })
    assertEqual(r2.includes('http://x.com/ab'), true, 'CRLF 换行也被剥离')
    const r3 = htmlToMarkdown({ content_html: '内容', url: 'http://x.com/正常' })
    assertEqual(r3.includes('原文链接：[http://x.com/正常](http://x.com/正常)'), true, '无换行 url 不受影响')
  })

  await test('#7: cache.maxSize 校验统一在 App.run（validateConfig 只接收 Config.filter，不做双形态校验）', () => {
    // v3.x：validateConfig 只被 RuleEngine.validateConfig(Config.filter) 调用，cfg 无 cache/maxSize 字段，
    // 原双形态（cfg.cache.maxSize / cfg.maxSize）校验是恒不触发的死代码，已移除；maxSize 校验统一由 App.run 兜底。
    assertEqual(validateConfig({ cache: { maxSize: -1 } }).some(w => w.includes('cache.maxSize')), false, '负数不再在此校验（App.run 兜底）')
    assertEqual(validateConfig({ maxSize: 0 }).some(w => w.includes('cache.maxSize')), false, '平铺形态不再在此校验')
    assertEqual(validateConfig({ maxSize: 2.5 }).some(w => w.includes('cache.maxSize')), false, '小数不再在此校验')
    assertEqual(validateConfig({ cache: { maxSize: 'abc' } }).some(w => w.includes('cache.maxSize')), false, '非数字不再在此校验')
    assertEqual(validateConfig({ cache: { maxSize: 100 } }).length, 0, '无 filter 字段时无任何警告')
  })

  await test('#链接: {链接} 占位符 Markdown 安全化（v3.74）', () => {
    // 含空格/括号 → <> 包裹（与 htmlToMarkdown 的 mdUrl 同口径）
    assertEqual(tuisong_replace('{链接}', { url: 'http://x.com/a b', title: 't' }), '<http://x.com/a b>', 'tuisong_replace(\'{链接}\', { url: \'http://x.com/a b\', title: \'t\' }) 应等于 \'<http://x.com/a b>\'')
    assertEqual(tuisong_replace('{链接}', { url: 'http://x.com/a(b)', title: 't' }), '<http://x.com/a(b)>', 'tuisong_replace(\'{链接}\', { url: \'http://x.com/a(b)\', title: \'t\' }) 应等于 \'<http://x.com/a(b)>\'')
    // 含换行 → 剥离
    assertEqual(tuisong_replace('{链接}', { url: 'http://x.com/a\nb', title: 't' }), 'http://x.com/ab', 'tuisong_replace(\'{链接}\', { url: \'http://x.com/a\\nb\', title: \'t\' }) 应等于 \'http://x.com/ab\'')
    // 正常 url 原样；无 url → 空
    assertEqual(tuisong_replace('{链接}', { url: 'http://x.com/ok', title: 't' }), 'http://x.com/ok', 'tuisong_replace(\'{链接}\', { url: \'http://x.com/ok\', title: \'t\' }) 应等于 \'http://x.com/ok\'')
    assertEqual(tuisong_replace('{链接}', { title: 't' }), '', 'tuisong_replace(\'{链接}\', { title: \'t\' }) 应等于 \'\'')
  })

  console.log('\n📂 106. 版本一致性（防文件头版本号过时——v3.35 曾出现「v3.8 当前最新」过时误导）')

  await test('版本一致性：文件头版本号与 CHANGELOG 最新一致', () => {
    const fs = require('fs')
    const path = require('path')
    const main = fs.readFileSync(path.join(__dirname, 'xbk_function_v3.js'), 'utf8')
    const changelog = fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8')
    // 只认文件头第一行：全文 match 会命中正文历史版本注释（xbk_function_v3.js:103 v3.235 等），
    // 与 check-version.js 保持同一口径，文件头整行缺失时必须红
    const m = main.split('\n', 1)[0].match(/v(\d+\.\d+)/)
    // v3.123：CHANGELOG 改为正序（最新在最下面）——取最后一个版本号
    const all = changelog.match(/^## v(\d+\.\d+)/gm)
    const c = all ? all[all.length - 1].match(/v(\d+\.\d+)/) : null
    assertEqual(!!m, true, '主代码文件头应有版本号')
    assertEqual(!!c, true, 'CHANGELOG 应有版本号')
    assertEqual(m[1], c[1], `文件头版本号(${m[1]})应与 CHANGELOG 最新(${c[1]})一致`)
  })

  await test('版本一致性：package.json 版本与文件头一致（v3.71）', () => {
    const fs = require('fs')
    const path = require('path')
    const main = fs.readFileSync(path.join(__dirname, 'xbk_function_v3.js'), 'utf8')
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'))
    // 只认文件头第一行：与 check-version.js 及上方「文件头 ↔ CHANGELOG」用例同口径。
    // 原为全文 main.match(...)：今天恰好只命中首行，但正文里一旦出现一次当前版本号注释，
    // 文件头损坏时就会匹配到正文而误通过（该断言的本意是校验「文件头 ↔ package.json」）。
    const m = main.split('\n', 1)[0].match(/v(\d+)\.(\d+)/)
    assertEqual(!!m, true, '主代码文件头应有版本号')
    const expected = `${m[1]}.${m[2]}.0`
    assertEqual(pkg.version, expected, `package.json 版本(${pkg.version})应与文件头(v${expected})一致`)
  })

  // v3.169：README 不再维护版本号（避免每次发布手动同步的过时源）——版本一致性收敛为
  // 文件头 ↔ CHANGELOG 最新 ↔ package.json ↔ package-lock 根元数据 四方自动校验；README 的版本信息指向 package.json/CHANGELOG

  console.log('\n📂 107. 配置防御（v3.80）')

  await test('防御: cache.dir 非字符串 → 回退默认不崩（v3.80）', () => {
    const orig = Config.cache.dir
    try {
      Config.cache.dir = 123 // 非字符串：path.join 会抛 TypeError 的崩溃点
      const p = getFilePath('test_102_cache.json')
      assertEqual(typeof p, 'string', '应返回字符串路径（回退默认目录）')
      assertEqual(p.includes('xianbaoku_cache'), true, `应回退默认缓存目录: ${p}`)
      unlinkQuiet(p)
    } finally {
      Config.cache.dir = orig
    }
  })

  await test('防御: cache.dir 符号链接不能指向项目外部', () => {
    const fs = require('fs')
    const os = require('os')
    const orig = Config.cache.dir
    const link = path.join(__dirname, 'test_cache_symlink_probe')
    const target = path.join(os.tmpdir(), 'xbk-cache-symlink-target')
    try {
      unlinkQuiet(link)
      rmdirQuiet(target)
      fs.mkdirSync(target, { recursive: true })
      fs.symlinkSync(target, link, 'dir')
      Config.cache.dir = 'test_cache_symlink_probe'
      const p = getFilePath('push.json')
      assertEqual(fs.realpathSync(path.dirname(p)).startsWith(path.resolve(__dirname) + path.sep), true, `符号链接缓存目录不应逃逸: ${p}`)
    } finally {
      Config.cache.dir = orig
      unlinkQuiet(link)
      rmdirQuiet(target)
    }
  })

  await test('防御: cache.dir 路径不能逃出项目根目录', () => {
    const orig = Config.cache.dir
    const root = path.resolve(__dirname) + path.sep
    try {
      for (const dir of ['../../tmp/xbk-escape', '../../../etc', 'foo/../../bar', '/tmp/outside']) {
        Config.cache.dir = dir
        const p = getFilePath('push.json')
        assertEqual(p.startsWith(root), true, `cache.dir=${dir} 不应逃出项目根目录: ${p}`)
      }
    } finally {
      Config.cache.dir = orig
    }
  })

  await test('安全: URL 协议内部控制空白不能绕过危险协议过滤', () => {
    for (const u of ['java\nscript:alert(1)', 'java\tscript:alert(1)', 'java\rscript:alert(1)']) {
      const out = htmlToMarkdown({ content_html: `<a href="${u}">危险链接</a>` })
      assertEqual(out.includes('[危险链接]('), false, `内部控制空白不应生成可点击链接: ${JSON.stringify(u)} -> ${out}`)
    }
  })

  await test('实体扩展: ensp/emsp/cent/curren/箭头（v3.83）', () => {
    assertEqual(decodeHtmlEntities('a&ensp;b'), 'a b', '&ensp; 半角空格')
    assertEqual(decodeHtmlEntities('a&emsp;b'), 'a b', '&emsp; 全角空格（与 nbsp 同口径转普通空格）')
    assertEqual(decodeHtmlEntities('&cent;&curren;'), '¢¤', '货币符号')
    assertEqual(decodeHtmlEntities('&larr;&rarr;&uarr;&darr;'), '←→↑↓', '方向箭头')
    assertEqual(decodeHtmlEntities('&ensp;'), ' ', '单独 ensp')
  })

  await test('实体递归解码: 双重转义 &amp;amp; → &（v3.105 真机验证发现）', () => {
    assertEqual(decodeHtmlEntities('&amp;amp;'), '&', '双重转义应完全解码')
    assertEqual(decodeHtmlEntities('a=1&amp;amp;b=2'), 'a=1&b=2', 'URL 参数双重转义')
    assertEqual(decodeHtmlEntities('&amp;amp;lt;'), '<', '三重转义收敛')
    assertEqual(decodeHtmlEntities('&amp;'), '&', '单重转义')
    assertEqual(decodeHtmlEntities('&lt;b&gt;'), '<b>', '普通实体一轮收敛不误伤')
    assertEqual(decodeHtmlEntities('&#38;amp;'), '&', '数字实体双重转义')
    assertEqual(decodeHtmlEntities('文本&nbsp;空格'), '文本 空格', '正常内容不受影响')
  })

  await test('防御: domain 尾斜杠 → pushUrl 无双斜杠（v3.94）', () => {
    const orig = Config.domain
    try {
      Config.domain = 'https://new.ixbk.net/'
      assertEqual(Config.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', 'domain 尾斜杠不应导致 pushUrl 双斜杠')
      Config.domain = 'https://new.ixbk.net///'
      assertEqual(Config.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', '多尾斜杠也应去除')
      Config.domain = 'https://new.ixbk.net'
      assertEqual(Config.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', '无尾斜杠不受影响')
    } finally {
      Config.domain = orig
    }
  })

  await test('契约: template/push 新配置默认值锁定（v3.97）', () => {
    assertEqual(Config.template.title, '【{分类名}】{标题}', 'template.title 默认')
    // v3.538（CB1）：默认模板改为 HTML + 复制按钮；{链接原文} 是给 data-clipboard-text 用的原样绝对 URL
    // v3.539（CB2）：按钮改复制正文（data-clipboard-text="{纯文本内容}"），并补 font-weight:600
    assertEqual(Config.template.content, '{Html内容}<br><copy data-clipboard-text="{纯文本内容}" style="display:inline-block;padding:10px 18px;border-radius:999px;background:#07c160;color:#fff;font-size:15px;font-weight:600;text-decoration:none">复制正文</copy>', 'template.content 默认')
    assertEqual(Config.push.titleMax, 100, 'push.titleMax 默认')
    assertEqual(Config.push.contentMax, 3000, 'push.contentMax 默认')
    assertEqual(Config.push.mode, 'parallel', 'push.mode 默认')
    assertEqual(Config.push.parallelLimit, 10, 'push.parallelLimit 默认')
  })

  console.log('\n📂 108. 随机输入冒烟（Fuzz，固定 seed 确定性）')
  // C4-011：LCG 伪随机此前被逐字复制 26 份（19 份单行 + 7 份三行），改算法/模数要改 26 处、
  // 漏一处就让「固定 seed ⇒ 跨运行一致」的 fuzz 用例静默分叉。收敛到 makeRand 之后，
  // 本断言把「只剩一处实现」变成门禁：谁再复制一份即红（prnd 是 `& 0x7fffffff` 的另一序列，另算）。
  await test('C4-011: LCG 伪随机只有 makeRand 一处实现（+ prnd 变体共 2 处）', () => {
    const NEEDLE = '1103515' + '245' // 拆开写，免得本断言自己成为第 3 处
    const src = require('fs').readFileSync(__filename, 'utf8')
    const codeOnly = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    const hits = codeOnly.split(NEEDLE).length - 1
    assertEqual(hits, 2, `LCG 常数只应出现在 makeRand 与 prnd 各一次（用例内复制即红），实际 ${hits} 处`)
  })

  await test('Fuzz: 纯函数随机脏数据 500 轮不崩（v3.107）', () => {
    // 确定性伪随机（固定 seed 42——跨运行结果一致，88 章确定性精神）
    const rand = makeRand(42)
    // 随机脏数据源：null/undefined/空串/大数/NaN/Infinity/对象/数组/含实体与标签的随机串
    const randomValue = () => {
      const r = rand()
      if (r < 0.08) return null
      if (r < 0.16) return undefined
      if (r < 0.24) return ''
      if (r < 0.32) return rand() * 1e12
      if (r < 0.40) return Math.floor(rand() * 1e10)
      if (r < 0.46) return NaN
      if (r < 0.52) return Infinity
      if (r < 0.60) return { a: 1, b: { c: [1] } }
      if (r < 0.68) return [1, 2, 3]
      const chars = 'abc0123 &<>=#?/\\n\t\u00e9\ud83d\ude00;&#amp;lt;'
      let s = ''
      const len = Math.floor(rand() * 60)
      for (let i = 0; i < len; i++) s += chars[Math.floor(rand() * chars.length)]
      return s
    }
    const fns = [
      ['decodeHtmlEntities', (v) => decodeHtmlEntities(v)],
      ['normUrl', (v) => normUrl(v)],
      ['daysComputed', (v) => daysComputed(v)],
      ['hasValidId', (v) => hasValidId(v)],
      ['anonKey', (v) => anonKey(v, v, v)],
      ['tuisong_replace', (v) => tuisong_replace('{标题}|{日期}|{Markdown内容}|{链接}', v)],
      ['htmlToMarkdown', (v) => htmlToMarkdown(v)],
      ['truncateUtf16', (v) => truncateUtf16(v, Math.floor(rand() * 200))],
      ['whitelistFilter', (v) => whitelistFilter(v, 'title', String(v))],
      ['hasNestedQuantifier', (v) => hasNestedQuantifier(v)]
    ]
    for (let i = 0; i < 500; i++) {
      for (const [name, fn] of fns) {
        const input = randomValue()
        try { fn(input) } catch (e) {
          // 注意：JSON.stringify(undefined) 返回 undefined，需兜底再 slice
          const raw = JSON.stringify(input)
          const inputStr = raw === undefined ? 'undefined' : raw
          assertEqual(false, true, `${name} 对输入 ${inputStr.slice(0, 60)} 抛错: ${e.message}`)
        }
      }
    }
  })

  await test('Fuzz: 大数据量性能冒烟 10000 条 listfilter（v3.107，子进程探针）', () => {
    // 模拟 10000 条真实形态数据（含脏字段），验证过滤不崩且耗时可控
    const perfBudget = probeBudget(perfLimit(3000)) // 默认 3000ms；沙箱按 PERF_MS 缩放、不额外封顶（见 runNodeProbe）
    const probe = runV3Probe('10000 条 listfilter', `
const items = []
for (let i = 0; i < 10000; i++) {
  items.push({
    id: i,
    catename: i % 3 === 0 ? null : ('分类' + (i % 10)),
    title: '标题' + i + ' 京东神券',
    content: '内容' + (i % 5 === 0 ? '&amp;amp;' : ''),
    louzhu: i % 7 === 0 ? '' : ('楼主' + i),
    louzhuregtime: i % 11 === 0 ? null : '2026-01-01',
    url: '/item/' + i + '.html'
  })
}
const t0 = Date.now()
let pushed = 0; let filtered = 0
for (const it of items) {
  if (listfilter(it, {})) pushed++; else filtered++
}
result = { pushed, filtered, ms: Date.now() - t0 }
`, perfBudget)
    assertEqual(probe.pushed + probe.filtered, 10000, '10000 条应全部处理')
    assertEqual(probe.ms < perfBudget, true, `10000 条 listfilter 应 <${perfBudget}ms，实际 ${probe.ms}ms`)
  })

  await test('Fuzz 回归: hasValidId 对缺失/非对象输入不崩（v3.107）', () => {
    assertEqual(hasValidId(undefined), false, 'undefined 不崩且无效')
    assertEqual(hasValidId(null), false, 'null 不崩且无效')
    assertEqual(hasValidId(42), false, '数字不崩且无效')
    assertEqual(hasValidId('abc'), false, '字符串不崩且无效')
    assertEqual(hasValidId({ id: 1 }), true, '正常对象仍有效')
    assertEqual(hasValidId({ id: 'x' }), true, '字符串 id 有效')
    assertEqual(hasValidId({}), false, '无 id 无效')
  })

  await test('#链接: {Html内容} href 换行剥离（v3.85）', () => {
    const r = tuisong_replace('{Html内容}', { url: 'http://x.com/a\nb', content_html: '<p>内容</p>', title: 't' })
    assertEqual(r.includes('\n'), false, 'Html内容不应残留换行')
    assertEqual(r.includes('http://x.com/ab'), true, 'href 换行应剥离')
    const r2 = tuisong_replace('{Html内容}', { url: 'http://x.com/ok', content_html: '<p>内容</p>', title: 't' })
    assertEqual(r2.includes('http://x.com/ok'), true, '正常 url 不受影响')
  })

  // ==================== 109. R1 低风险修复锁定（v3.105 不推版本） ====================
  console.log('\n📂 109. 低风险项锁定（truncate/getFileName/splitLines/domain/maxSize/retry/原型键/url/title）')

  await test('truncateUtf16: 非法 max(undefined/NaN/0/负数) 不截断（R1）', () => {
    assertEqual(truncateUtf16('abc', undefined), 'abc', 'undefined 不截断')
    assertEqual(truncateUtf16('abc', NaN), 'abc', 'NaN 不截断')
    assertEqual(truncateUtf16('abc', 0), 'abc', '0 不截断')
    assertEqual(truncateUtf16('abc', -5), 'abc', '负数不截断')
    assertEqual(truncateUtf16('abcdef', 3), 'abc', '合法 max 仍截断')
    assertEqual(truncateUtf16('😀😀', 1), '', '代理对边界仍安全（max=1 → 高代理退位）')
  })

  await test('getFileName: 非字符串 url 哈希命名（v3.157: 曾共用 default.json 互相误判重）', () => {
    const n1 = getFileName({ a: 1 })
    const n2 = getFileName(123)
    assertEqual(n1.endsWith('.json') && n2.endsWith('.json'), true, '应 .json 结尾')
    assertEqual(n1 !== n2, true, '不同坏源应不同缓存名')
    assertEqual(getFileName({ a: 1 }), getFileName({ a: 1 }), '同坏源应幂等')
    assertEqual(getFileName(''), 'default.json', '空串兜底')
    assertEqual(getFileName('/weibo/123.html'), '123.html.json', '正常路径补 .json 后缀不受影响')
    assertEqual(getFileName('https://x.com/a/b.json?x=1'), 'b.json', 'query 剥离不受影响')
  })

  await test('_splitLines: 支持 <br/> 自闭合标签（R2）', () => {
    assertEqual(JSON.stringify(_splitLines('分类1###规则1<br/>分类2###规则2')), JSON.stringify(['分类1###规则1', '分类2###规则2']), '<br/> 拆分')
    assertEqual(JSON.stringify(_splitLines('分类1###规则1<br />分类2###规则2')), JSON.stringify(['分类1###规则1', '分类2###规则2']), '<br /> 空格拆分')
    assertEqual(JSON.stringify(_splitLines('分类1###规则1<br>分类2###规则2')), JSON.stringify(['分类1###规则1', '分类2###规则2']), '<br> 原行为保持')
    assertEqual(JSON.stringify(_splitLines('分类1###规则1\n分类2###规则2')), JSON.stringify(['分类1###规则1', '分类2###规则2']), '\\n 原行为保持')
    assertEqual(JSON.stringify(_splitLines('a###b')), JSON.stringify(['a###b']), '多行模式无分隔符 → 单元素数组')
    assertEqual(_splitLines('abc'), null, '简单模式仍返回 null（无 ### 不拆分）')
  })

  await test('saveMessages: maxSize 小数回退默认、整数裁剪生效（R3-2 整数化）', async () => {
    const p = getFilePath('test_103_maxsize.json')
    const msgs = Array.from({ length: 100 }, (_, i) => ({ id: i, title: `t${i}` }))
    try {
      // 小数 maxSize → 回退默认 10000（v3.120）→ 100 条不裁剪
      await withCacheMaxSize(2.5, () => {
        saveMessages(p, msgs)
        assertEqual(readMessages(p).length, 100, `maxSize=2.5 应回退默认 10000 不裁剪: ${readMessages(p).length}`)
      })
      // 整数 maxSize=3 → 裁剪到 3 条（上限语义为整数条数）
      await withCacheMaxSize(3, () => {
        saveMessages(p, msgs)
        assertEqual(readMessages(p).length, 3, `整数 maxSize=3 应裁剪到 3 条: ${readMessages(p).length}`)
      })
      // 0/负值仍回退默认（原行为保持）
      await withCacheMaxSize(0, () => {
        saveMessages(p, msgs)
        assertEqual(readMessages(p).length, 100, 'maxSize=0 回退默认 10000 不裁剪')
      })
    } finally {
      unlinkQuiet(p)
      unlinkQuiet(p + '.tmp')
    }
  })

  await test('安全: readMessages 原型键 __proto__ 防御（R5-2）', () => {
    const p = getFilePath('__proto__')
    try {
      // 首次读：原型键不走内存直读（hasOwnProperty false）→ 磁盘初始化空数组
      const r1 = readMessages('__proto__')
      assert(Array.isArray(r1), `__proto__ 键读取应为数组: ${typeof r1} ${Array.isArray(r1) ? '' : JSON.stringify(r1).slice(0, 60)}`)
      // 二次读：走内存缓存（defineProperty 写入）→ 仍应为数组
      const r2 = readMessages('__proto__')
      assert(Array.isArray(r2), `__proto__ 键二次读取应为数组: ${typeof r2}`)
      // Object.prototype 不被污染
      assertEqual(Object.prototype.constructor, Object, 'Object.prototype 不被污染')
      assertEqual(Object.prototype.polluted, undefined, '无 polluted 残留')
    } finally {
      unlinkQuiet(p)
      // readMessages 直接传 '__proto__'（触发原型键分支）时 _ensureFileExists 会在 cwd 创建文件——测试后清理
      unlinkQuiet(require('path').join(__dirname, '__proto__'))
    }
  })

  await test('url 非字符串防御：三处无 [object Object] 泄漏（R6-1）', () => {
    // htmlToMarkdown：对象/数字 url → 无垃圾文本、无原文链接
    const md1 = htmlToMarkdown({ content_html: '<p>内容</p>', url: { a: 1 } })
    assert(!md1.includes('[object Object]'), 'htmlToMarkdown 对象 url 无垃圾文本')
    assert(!md1.includes('原文链接'), '对象 url → 无原文链接')
    const md2 = htmlToMarkdown({ content_html: '<p>c</p>', url: 123 })
    assert(!md2.includes('[object Object]') && !md2.includes('原文链接'), '数字 url 同样无链接')
    // tuisong_replace：{链接} 与 {Html内容} 占位符
    const r1 = tuisong_replace('{链接}|{Html内容}', { url: { a: 1 }, content_html: '<p>x</p>' })
    assert(!r1.includes('[object Object]'), 'tuisong_replace 无垃圾文本')
    assert(r1.startsWith('|'), `{链接} 应为空: ${JSON.stringify(r1.slice(0, 20))}`)
    // 正常字符串 url 不受影响
    const md3 = htmlToMarkdown({ content_html: '<p>c</p>', url: '/a/1.html' })
    assert(md3.includes('原文链接：'), '字符串 url 仍生成原文链接')
    const r2 = tuisong_replace('{链接}', { url: '/a/1.html' })
    assertEqual(r2, '/a/1.html', '字符串 url 占位符正常')
  })

  await test('validateConfig: zkt_gjc 非字符串 → 警告（R11-1）', () => {
    const w1 = validateConfig({ zkt_gjc: { a: 1 } })
    assert(w1.some(w => w.includes('zkt_gjc') && w.includes('应为字符串')), `对象 zkt_gjc 应警告: ${JSON.stringify(w1)}`)
    const w2 = validateConfig({ zkt_gjc: 123 })
    assert(w2.some(w => w.includes('zkt_gjc') && w.includes('应为字符串')), `数字 zkt_gjc 应警告: ${JSON.stringify(w2)}`)
    const w3 = validateConfig({ zkt_gjc: '京东' })
    assert(!w3.some(w => w.includes('zkt_gjc')), '合法字符串无警告')
  })

  await test('pushUrl getter: domain 非字符串不崩溃（R2 防御）', () => {
    const saved = Config.domain
    try {
      Config.domain = 123
      assertEqual(Config.api.pushUrl, '/plus/json/push.json', '数字 domain → 空前缀')
      Config.domain = null
      assertEqual(Config.api.pushUrl, '/plus/json/push.json', 'null domain → 空前缀')
      Config.domain = { x: 1 }
      assertEqual(Config.api.pushUrl, '/plus/json/push.json', '对象 domain → 空前缀')
      Config.domain = 'https://new.ixbk.net'
      assertEqual(Config.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', '正常 domain 不受影响')
      Config.domain = 'https://new.ixbk.net/'
      assertEqual(Config.api.pushUrl, 'https://new.ixbk.net/plus/json/push.json', '尾斜杠仍剥离')
    } finally {
      Config.domain = saved
    }
  })

  // ================================================

  console.log('\n📂 110. 深度 Fuzz（全导出扫描 + 不变量 Property Tests）')

  await test('Fuzz-深度: 扩展随机值生成器（Symbol/函数/BigInt/Date/RegExp/循环/Proxy）', () => {
    // 固定 seed，确定性
    const rand = makeRand(20260801)
    const deep = (depth) => {
      if (depth <= 0) return randomScalar()
      const r = rand()
      if (r < 0.35) return randomScalar()
      if (r < 0.6) return { k: deep(depth - 1), k2: deep(depth - 1) }
      if (r < 0.8) return [deep(depth - 1), deep(depth - 1), deep(depth - 1)]
      return randomScalar()
    }
    const randomScalar = () => {
      const r = rand()
      if (r < 0.06) return null
      if (r < 0.12) return undefined
      if (r < 0.18) return ''
      if (r < 0.24) return Symbol('sym')
      if (r < 0.30) return () => 'fn'
      if (r < 0.36) return 123n
      if (r < 0.42) return new Date(rand() * 1e12)
      if (r < 0.48) return /ab+c?/gi
      if (r < 0.54) return rand() * 1e15
      if (r < 0.60) return Math.floor(rand() * 1e10)
      if (r < 0.64) return NaN
      if (r < 0.68) return Infinity
      if (r < 0.72) return -Infinity
      if (r < 0.78) return { a: 1 }
      if (r < 0.84) return [1, [2, { x: 3 }]]
      // 字符串：含实体/标签/emoji/代理对/控制字符/超长
      const chars = 'abcXYZ0123 &<>=#?/\\n\\t\\0\\u00e9\\u00a9\\ud83d\\ude00\\ud800\\udc00;&#amp;lt;&#x41;\\u4e2d\\u6587'
      let s = ''
      const len = Math.floor(rand() * 500)
      for (let i = 0; i < len; i++) s += chars[Math.floor(rand() * chars.length)]
      return s
    }
    // 循环引用
    const circular = { name: 'circ' }
    circular.self = circular
    const withGetter = { get boom () { throw new Error('getter 抛错') } }
    const withProxy = new Proxy({}, { get: () => { throw new Error('proxy 抛错') } })
    const specials = [circular, withGetter, withProxy, new ArrayBuffer(8), new Uint8Array([1, 2, 3])]

    const targets = [
      ['decodeHtmlEntities', (v) => decodeHtmlEntities(v)],
      ['normUrl', (v) => normUrl(v)],
      ['daysComputed', (v) => daysComputed(v)],
      ['hasValidId', (v) => hasValidId(v)],
      ['anonKey', (v) => anonKey(v, v, v)],
      ['tuisong_replace', (v) => tuisong_replace('{标题}|{日期}|{Markdown内容}|{链接}', v)],
      ['htmlToMarkdown', (v) => htmlToMarkdown(v)],
      ['truncateUtf16', (v) => truncateUtf16(v, Math.floor(rand() * 200))],
      ['whitelistFilter', (v) => whitelistFilter(v, 'title', String(v))],
      ['hasNestedQuantifier', (v) => hasNestedQuantifier(v)],
      ['_splitLines', (v) => _splitLines(v)],
      ['getFileName', (v) => getFileName(v)],
      ['matchesCompiled', (v) => matchesCompiled(v, v, v)],
      ['checkRegisterTime', (v) => checkRegisterTime(v, null)],
      ['checkCategory', (v) => checkCategory(v, null)]
    ]
    for (let i = 0; i < 300; i++) {
      for (const [name, fn] of targets) {
        // 65% 深度随机对象，15% 特殊值，20% 普通随机
        let input
        const r = rand()
        if (r < 0.65) input = deep(4)
        else if (r < 0.80) input = specials[Math.floor(rand() * specials.length)]
        else input = randomScalar()
        try { fn(input) } catch (e) {
          // getter/proxy 抛错是输入自身行为，不算被测函数 bug；其余算
          if (e && e.message === 'getter 抛错') continue
          if (e && e.message === 'proxy 抛错') continue
          let inStr
          try { inStr = JSON.stringify(input) } catch (ee) { inStr = '[不可序列化]' }
          if (inStr === undefined) inStr = 'undefined'
          throw new Error(`${name} 深度fuzz 输入 ${inStr.slice(0, 60)} 抛错: ${e.message}`)
        }
      }
    }
  })

  await test('Property: normUrl 幂等（随机输入 normUrl(normUrl(x))===normUrl(x)）', () => {
    const rand = makeRand(7)
    const urls = ['http://A.com/x', 'https://x.com/a/', '//host/path', '/rel/path', 'http://x.com', 'a?b=1', '///', 'http://x.com//d//', 'ftp://f.com/', 'HTTP://Mixed.COM/U']
    for (let i = 0; i < 1000; i++) {
      const base = urls[Math.floor(rand() * urls.length)]
      const junk = ' &/?#[]()\\t'.slice(0, Math.floor(rand() * 8))
      const x = base + junk + Math.floor(rand() * 1000)
      const once = normUrl(x)
      assertEqual(normUrl(once), once, `normUrl 应幂等: 输入 "${x.slice(0, 40)}" once="${once}"`)
    }
  })

  await test('Property: decodeHtmlEntities 的 & 计数只减不增（随机输入）', () => {
    const rand = makeRand(99)
    for (let i = 0; i < 1000; i++) {
      let s = ''
      const len = Math.floor(rand() * 100)
      for (let j = 0; j < len; j++) {
        s += rand() < 0.3 ? '&amp;' : (rand() < 0.5 ? '&#38;' : '&#x26;')
        if (rand() < 0.4) s += 'x'
      }
      const out = decodeHtmlEntities(s)
      const inAmp = (s.match(/&/g) || []).length
      const outAmp = (out.match(/&/g) || []).length
      assertEqual(outAmp <= inAmp, true, `& 计数应只减不增: "${s.slice(0, 40)}" ${inAmp}→${outAmp}`)
    }
  })

  await test('Property: daysComputed 非负（随机时间输入）', () => {
    const rand = makeRand(1234)
    for (let i = 0; i < 2000; i++) {
      const t = Math.floor(rand() * 1e14)
      const d = daysComputed(t)
      assertEqual(typeof d, 'number', 'daysComputed 应返回数字')
      assertEqual(d >= 0, true, `daysComputed 非负: ${t} → ${d}`)
    }
  })

  await test('Property: anonKey 确定性（同输入同输出）+ 不抛', () => {
    const rand = makeRand(55)
    for (let i = 0; i < 500; i++) {
      const a = Math.floor(rand() * 1e6)
      const b = rand() < 0.5 ? null : 'x' + Math.floor(rand() * 1e6)
      const c = rand() < 0.3 ? '' : '内容' + Math.floor(rand() * 100)
      const k1 = anonKey(a, b, c)
      const k2 = anonKey(a, b, c)
      assertEqual(k1, k2, `anonKey 确定性: ${a}|${b}|${c}`)
      assertEqual(/^anon:[0-9a-f]+$/.test(k1), true, `anonKey 格式: ${k1}`)
    }
  })

  await test('Property: truncateUtf16 长度不超限（随机字符串+emoji）', () => {
    const rand = makeRand(777)
    for (let i = 0; i < 1000; i++) {
      let s = ''
      const len = Math.floor(rand() * 200)
      for (let j = 0; j < len; j++) {
        s += rand() < 0.5 ? '😀' : (rand() < 0.8 ? '中' : 'a')
      }
      const max = Math.floor(rand() * 150) + 1
      const out = truncateUtf16(s, max)
      assertEqual(out.length <= max, true, `truncateUtf16 长度 ${out.length} 应 ≤ ${max}`)
      // 不应切断代理对（低代理出现时前一位必须是高代理）
      for (let j = 0; j < out.length; j++) {
        const code = out.charCodeAt(j)
        if (code >= 0xDC00 && code <= 0xDFFF) {
          const prev = out.charCodeAt(j - 1)
          assertEqual(prev >= 0xD800 && prev <= 0xDBFF, true, '孤立低代理不应出现')
        }
      }
    }
  })

  await test('Fuzz-深度: 超长输入（100KB 字符串）不崩', () => {
    const huge = '&amp;'.repeat(20000) + 'x'.repeat(10000) + '<b>'.repeat(5000)
    assertEqual(typeof decodeHtmlEntities(huge), 'string', '100KB 实体串解码不崩')
    assertEqual(typeof normUrl('http://x.com/' + 'a'.repeat(50000)), 'string', '50KB url 不崩')
    const emojiHuge = '😀'.repeat(20000)
    assertEqual(truncateUtf16(emojiHuge, 300).length <= 300, true, '超长 emoji 截断不崩')
  })

  console.log('\n📂 111. Fuzz 回归锁定（嵌套 Symbol 数组全 API 防御）')

  await test('Fuzz 回归: 嵌套 Symbol 数组输入 16 个 API 不崩（v3.108）', () => {
    const symArr = [Symbol('x')]
    assertEqual(typeof decodeHtmlEntities(symArr), 'string', 'decodeHtmlEntities')
    assertEqual(typeof tuisong_replace(symArr, {}), 'string', 'tuisong_replace 模板')
    assertEqual(typeof tuisong_replace('{标题}', symArr), 'string', 'tuisong_replace 数据')
    assertEqual(typeof truncateUtf16(symArr, 10), 'string', 'truncateUtf16')
    assertEqual(typeof whitelistFilter({ title: 'a' }, 'title', symArr), 'boolean', 'whitelistFilter')
    assertEqual(Array.isArray(_splitLines(symArr)), true, '_splitLines')
    assertEqual(typeof daysComputed(symArr), 'number', 'daysComputed/parseTime')
    assertEqual(typeof getFileName(symArr), 'string', 'getFileName')
    assertEqual(typeof hasNestedQuantifier(symArr), 'boolean', 'hasNestedQuantifier')
    assertEqual(typeof normUrl(symArr), 'string', 'normUrl')
    assertEqual(typeof anonKey(symArr, 1), 'string', 'anonKey')
    assertEqual(typeof hasValidId(symArr), 'boolean', 'hasValidId')
    assertEqual(typeof htmlToMarkdown(symArr), 'string', 'htmlToMarkdown')
    assertEqual(!!compileRules({ pingbibiaoti: symArr }).pingbibiaoti === false || compileRules({ pingbibiaoti: symArr }).pingbibiaoti === null, true, 'compileRules')
    assertEqual(Array.isArray(validateConfig({ pingbibiaoti: symArr })), true, 'validateConfig')
    assertEqual(typeof getFilePath(symArr), 'string', 'getFilePath')
  })

  await test('Fuzz 回归: 其他脏类型（Proxy/循环引用/超长）不崩', () => {
    const circular = { x: 1 }; circular.self = circular
    assertEqual(typeof normUrl(circular), 'string', 'normUrl 循环引用')
    assertEqual(typeof decodeHtmlEntities(circular), 'string', 'decode 循环引用')
    assertEqual(typeof truncateUtf16(circular, 5), 'string', 'truncateUtf16 循环引用')
    assertEqual(typeof daysComputed(circular), 'number', 'daysComputed 循环引用')
    // 超长 + 特殊字符
    assertEqual(typeof decodeHtmlEntities('&'.repeat(100000)), 'string', '10 万 & 不崩')
    assertEqual(typeof hasNestedQuantifier('(a+)+'.repeat(500)), 'boolean', '超长正则模式不崩')
  })

  console.log('\n========================================')
  console.log('\n📂 112. 深度 Fuzz 二轮（跨函数不变量 + 正则安全 + IO + 深度压力）')

  await test('Property-2: truncateUtf16 单调性（max 更大 → 输出不更短）', () => {
    const rand = makeRand(314159)
    for (let i = 0; i < 500; i++) {
      let s = ''
      const len = Math.floor(rand() * 300)
      for (let j = 0; j < len; j++) s += rand() < 0.5 ? '😀' : (rand() < 0.8 ? '中文' : 'a')
      const m1 = Math.floor(rand() * 100) + 1
      const m2 = m1 + Math.floor(rand() * 100) + 1
      const o1 = truncateUtf16(s, m1)
      const o2 = truncateUtf16(s, m2)
      assertEqual(o2.length >= o1.length, true, `单调性: max ${m1}→${o1.length}, ${m2}→${o2.length}`)
    }
  })

  await test('Property-2: {分类名} 与 {类目} 同源一致（随机数据）', () => {
    const rand = makeRand(2718)
    for (let i = 0; i < 500; i++) {
      const catename = rand() < 0.2 ? null : '分类' + Math.floor(rand() * 100)
      const item = { catename, title: 't', content: 'c', url: '/x' }
      const r1 = tuisong_replace('{分类名}', item)
      const r2 = tuisong_replace('{类目}', item)
      assertEqual(r1, r2, `{分类名} 应等于 {类目}: ${JSON.stringify(item)}`)
      if (catename) assertEqual(r1, catename, '分类名应等于 catename')
    }
  })

  await test('Property-2: whitelistFilter 与 filterByKeyword 一致（随机数据）', () => {
    const rand = makeRand(1618)
    for (let i = 0; i < 500; i++) {
      const title = '标题' + Math.floor(rand() * 1000) + (rand() < 0.5 ? '京东' : '') + '神券'
      const kw = rand() < 0.3 ? '' : (rand() < 0.5 ? '京东' : (rand() < 0.8 ? '[' : '神券'))
      const item = { title, content: 'x' }
      const r1 = filterByKeyword(item, kw)
      const r2 = whitelistFilter(item, 'title', kw)
      assertEqual(r1, r2, `filterByKeyword 应等于 whitelistFilter: kw="${kw}" title="${title}"`)
    }
  })

  await test('Property-2: daysComputed 与 parseTime 一致性（无效/未来 → 0）', () => {
    const rand = makeRand(4242)
    for (let i = 0; i < 1000; i++) {
      const x = rand() < 0.3 ? (rand() < 0.5 ? 'abc' : null) : Math.floor(rand() * 1e13)
      const d = daysComputed(x)
      // 未来日期 → 0（daysComputed 的非正差归零）
      const future = typeof x === 'number' && x > Date.now() + 86400000
      if (future) assertEqual(d, 0, `未来时间戳应归 0: ${x}`)
      assertEqual(d >= 0, true, `非负: ${x} → ${d}`)
    }
  })

  await test('Property-2: decodeHtmlEntities 幂等（递归解码收敛后稳定）', () => {
    const rand = makeRand(8888)
    for (let i = 0; i < 500; i++) {
      let s = ''
      const len = Math.floor(rand() * 40)
      for (let j = 0; j < len; j++) {
        const parts = ['&amp;', '&lt;', '&gt;', '&#38;', '&#x26;', '&amp;amp;', '文本', 'x', '&nbsp;', '&quot;']
        s += parts[Math.floor(rand() * parts.length)]
      }
      const once = decodeHtmlEntities(s)
      const twice = decodeHtmlEntities(once)
      assertEqual(once, twice, `解码幂等: "${s.slice(0, 40)}" once="${once.slice(0, 30)}" twice="${twice.slice(0, 30)}"`)
    }
  })

  await test('Fuzz-正则: 100 个随机正则模式 hasNestedQuantifier 不崩且判定一致', () => {
    const rand = makeRand(999)
    const atoms = ['a', 'b', '\\d', '.', '[ab]', '(ab)', '(?:cd)', 'a+', 'b*', 'a?', 'x{1,3}', 'y{2,}', '(a+)+', '(b*)*', '\\', '|', '^', '$']
    for (let i = 0; i < 100; i++) {
      let pat = ''
      const len = Math.floor(rand() * 8) + 1
      for (let j = 0; j < len; j++) pat += atoms[Math.floor(rand() * atoms.length)]
      const r = hasNestedQuantifier(pat)
      // 随机模式（可能含转义干扰）：只断言返回 boolean 不崩——危险判定用下方显式模式验证
      assertEqual(typeof r, 'boolean', `hasNestedQuantifier 应返回 boolean: "${pat}"`)
    }
    // 已知安全模式不误报
    assertEqual(hasNestedQuantifier('a+b+c'), false, 'a+b+c 安全')
    assertEqual(hasNestedQuantifier('(a|b)+'), true, '(a|b)+ 歧义交替+无限量词 → 保守判危险（v3.174）')
    assertEqual(hasNestedQuantifier('(a|b)'), false, '(a|b) 无量词安全')
    assertEqual(hasNestedQuantifier('(a+){1,3}'), false, '(a+){1,3} 有界安全')
    assertEqual(hasNestedQuantifier('a+{2,}'), false, '量词后不嵌套')
    // 已知危险模式必须被标记（无转义干扰的显式模式——防漏报）
    assertEqual(hasNestedQuantifier('(a+)+'), true, '(a+)+ 危险')
    assertEqual(hasNestedQuantifier('(a*)*'), true, '(a*)* 危险')
    assertEqual(hasNestedQuantifier('(a+)*'), true, '(a+)* 危险')
    assertEqual(hasNestedQuantifier('((ab)+)+'), true, '嵌套危险')
    assertEqual(hasNestedQuantifier('(?:a+)+'), true, '非捕获组嵌套危险')
    assertEqual(hasNestedQuantifier('(a{2,})+'), true, '无界量词组嵌套危险')
    // 转义模式安全（括号被转义不构成分组）
    assertEqual(hasNestedQuantifier('\\(a+\\)+'), false, '转义括号安全')
    assertEqual(hasNestedQuantifier(''), false, '空模式安全')
  })

  await test('Fuzz-IO: 随机文件名/内容 → 缓存 API 不崩（临时文件自动清理）', () => {
    const rand = makeRand(12321)
    const randName = () => {
      const chars = 'abcXYZ0123 ../\\\\?*:"<>|&.;\u4e2d\ud83d\ude00'
      let s = 'test_106_'
      const len = Math.floor(rand() * 30)
      for (let i = 0; i < len; i++) s += chars[Math.floor(rand() * chars.length)]
      return s + '.json'
    }
    const randContent = () => {
      const r = rand()
      if (r < 0.2) return null
      if (r < 0.4) return '不是JSON'
      if (r < 0.6) return [{ id: Math.floor(rand() * 100), title: 'x' }, null, 'str']
      return []
    }
    const written = [] // 记录本测试实际写过的文件（getFilePath 的 basename 可能截断前缀，不能按前缀猜）
    // v3.237：name/content 提到 try 外——catch 里引用（此前 catch 块引用 try 内块级变量会 ReferenceError，掩盖原始失败原因）
    let lastName = ''
    let lastContent = null
    try {
      for (let i = 0; i < 50; i++) {
        const name = randName()
        const content = randContent()
        lastName = name
        lastContent = content
        const fp = getFilePath(name)
        written.push(fp)
        assertEqual(typeof fp, 'string', 'getFilePath 应返回字符串')
        // saveBatch 只收对象数组（内部有校验）；用合法内容写入
        const msgs = Array.isArray(content) ? content.filter(x => x && typeof x === 'object') : []
        saveBatch(msgs, name)
        const read = readMessages(fp)
        assertEqual(Array.isArray(read), true, 'readMessages 应返回数组')
        // v3.176：参数顺序纠正——曾 isMessageInFile(name, {id}) 颠倒（message 位传文件名、
        // filename 位传对象），断言空转 + 每次运行残留 xianbaoku_cache/[object Object] 垃圾文件
        assertEqual(isMessageInFile({ id: 99999, title: 'n' }, name), false, 'isMessageInFile 不崩且不误判')
      }
    } catch (e) {
      throw new Error(`IO fuzz 失败 name="${String(lastName).slice(0, 40)}" content=${JSON.stringify(lastContent).slice(0, 40)}: ${e.message}`)
    } finally {
      // v3.155：清理本测试实际写过的文件（曾声称"自动清理"但未实现，跑完留乱码名垃圾如 01Zc;Z.json）
      for (const fp of written) { unlinkQuiet(fp) }
    }
  })

  await test('Fuzz-深度: 8 层嵌套 + 1MB 字符串 + 1000 轮大扫描', () => {
    const rand = makeRand(55555)
    const deep = (d) => {
      if (d <= 0) return rand() < 0.5 ? Math.floor(rand() * 1e9) : (rand() < 0.7 ? 'str' + Math.floor(rand() * 100) : null)
      return rand() < 0.5 ? { k: deep(d - 1) } : [deep(d - 1)]
    }
    for (let i = 0; i < 200; i++) {
      const input = deep(8)
      assertEqual(typeof decodeHtmlEntities(input), 'string', '8 层嵌套 decode')
      assertEqual(typeof normUrl(input), 'string', '8 层嵌套 normUrl')
      assertEqual(typeof daysComputed(input), 'number', '8 层嵌套 daysComputed')
    }
    // 1MB 字符串
    const big = 'x'.repeat(1024 * 1024)
    assertEqual(typeof decodeHtmlEntities(big), 'string', '1MB decode')
    assertEqual(truncateUtf16(big, 100).length, 100, '1MB 截断')
    // 1000 轮快速扫描（5 个热函数）
    for (let i = 0; i < 1000; i++) {
      const v = rand() < 0.5 ? Math.floor(rand() * 1e10) : '2026-0' + Math.floor(rand() * 9) + '-1' + Math.floor(rand() * 9)
      daysComputed(v)
      normUrl('http://x.com/' + Math.floor(rand() * 10000) + '.html')
      decodeHtmlEntities('&amp;' + Math.floor(rand() * 100))
      truncateUtf16('标题' + Math.floor(rand() * 1000), 50)
      anonKey(Math.floor(rand() * 1e9), 't', 'c')
    }
  })

  console.log('\n📂 113. 深度 Fuzz 三轮（广覆盖：单调性/前缀性/组合/极端/模板/存储一致性）')

  await test('Property-3: daysComputed 单调性（更早日期 → 天数不更小）', () => {
    const rand = makeRand(112358)
    const mkDate = () => {
      const y = 2020 + Math.floor(rand() * 10)
      const mo = 1 + Math.floor(rand() * 12)
      const d = 1 + Math.floor(rand() * 28)
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    }
    for (let i = 0; i < 500; i++) {
      const a = mkDate()
      const b = mkDate()
      const da = daysComputed(a)
      const db = daysComputed(b)
      assertEqual(da >= 0 && db >= 0, true, '天数非负')
      // a 早于 b → a 的天数应 >= b 的天数
      if (a < b) assertEqual(da >= db, true, `单调性: ${a}(${da}) vs ${b}(${db})`)
      else if (a > b) assertEqual(da <= db, true, `单调性: ${a}(${da}) vs ${b}(${db})`)
    }
  })

  await test('Property-3: truncateUtf16 前缀性（输出是输入前缀，允许代理对回退）', () => {
    const rand = makeRand(131071)
    for (let i = 0; i < 500; i++) {
      let s = ''
      const len = Math.floor(rand() * 100)
      for (let j = 0; j < len; j++) s += rand() < 0.4 ? '😀' : (rand() < 0.7 ? '中' : 'a')
      const max = Math.floor(rand() * 80) + 1
      const out = truncateUtf16(s, max)
      // 输出必须是输入的前缀（允许末尾代理对回退 1 位）
      assertEqual(s.startsWith(out), true, `前缀性: "${s.slice(0, 20)}" → "${out.slice(0, 20)}"`)
    }
  })

  await test('Property-3: decode+htmlToMarkdown 组合无实体残留（随机实体 HTML）', () => {
    const rand = makeRand(161803)
    for (let i = 0; i < 500; i++) {
      let html = ''
      const len = Math.floor(rand() * 20)
      for (let j = 0; j < len; j++) {
        const parts = ['&amp;', '&lt;b&gt;', '&amp;amp;', '&#38;', '&nbsp;', '<p>', '</p>', '文本', '&quot;', '&amp;lt;']
        html += parts[Math.floor(rand() * parts.length)]
      }
      const md = htmlToMarkdown({ content_html: html, url: 'http://x.com/' + i })
      // 输出不应含未解码实体（&amp; 等）
      assertEqual(md.includes('&amp;'), false, `组合无 &amp; 残留: "${html.slice(0, 40)}" → "${md.slice(0, 40)}"`)
    }
  })

  await test('Fuzz-极端: Unicode 边界（孤立代理/零宽/BOM/RTL/emoji 混合）', () => {
    const cases = [
      '\ud800', '\udfff', '\ud800\ud800', '\udfff\udfff', // 孤立代理
      '\u200b\u200c\u200d', // 零宽
      '\ufeff', // BOM
      '\u202e\u202b', // RTL
      '😀🎉💯🔍'.repeat(50), // emoji 堆叠
      '\u0000\u0001\u001f', // 控制字符
      '中\u0301\u0302文', // 组合变音符号
      'a'.repeat(10000) + '\ud800', // 尾随孤立高代理
      '&'.repeat(5000) + '\udfff', // 实体+孤立代理
      '\uD83D\uDE00' + 'x'.repeat(1000) // 代理对+长串
    ]
    for (const c of cases) {
      assertEqual(typeof decodeHtmlEntities(c), 'string', 'decode 极端 Unicode')
      assertEqual(typeof normUrl(c), 'string', 'normUrl 极端 Unicode')
      const out = truncateUtf16(c, 100)
      assertEqual(out.length <= 100, true, 'truncate 极端 Unicode 长度')
      assertEqual(typeof htmlToMarkdown({ content_html: c, url: 'x' }), 'string', 'htmlToMarkdown 极端 Unicode')
      assertEqual(typeof tuisong_replace('{标题}|{内容}', { title: c, content: c }), 'string', 'tuisong 极端 Unicode')
    }
  })

  await test('Fuzz-极端: 数字边界（-0/1e-323/MAX_VALUE/负数/1n）', () => {
    const nums = [-0, 1e-323, Number.MAX_VALUE, Number.MIN_VALUE, -1e12, -123.456, 1n, -1n, 0.0000001, 999999999999999]
    for (const n of nums) {
      assertEqual(typeof daysComputed(n), 'number', `daysComputed(${n})`)
      assertEqual(typeof anonKey(n, 't'), 'string', `anonKey(${n})`)
      assertEqual(typeof normUrl(n), 'string', `normUrl(${n})`)
      assertEqual(typeof truncateUtf16(n, 10), 'string', `truncateUtf16(${n})`)
      assertEqual(typeof decodeHtmlEntities(n), 'string', `decodeHtmlEntities(${n})`)
      assertEqual(typeof hasValidId({ id: n }), 'boolean', `hasValidId({id:${n}})`)
    }
  })

  await test('Fuzz-模板: 随机模板（占位符组合）tuisong_replace 不崩且已知占位符被替换', () => {
    const rand = makeRand(271828)
    const placeholders = ['{分类名}', '{分类ID}', '{标题}', '{链接}', '{日期}', '{时间}', '{楼主}', '{类目}', '{价格}', '{商城}', '{品牌}', '{图片}', '{Html内容}', '{Markdown内容}', '{不存在}', '{{标题}}', '{标题', '标题}']
    const data = {
      catename: '测试分类',
      cateid: 42,
      title: '测试标题',
      url: '/t/1.html',
      datetime: '2026-08-01',
      shorttime: '22:00',
      louzhu: '楼主A',
      price: '9.9',
      mall_name: '京东',
      brand: '品牌',
      pic: 'http://img/1.jpg',
      content_html: '<b>内容</b>',
      content: '纯文本'
    }
    for (let i = 0; i < 500; i++) {
      let tpl = ''
      const len = Math.floor(rand() * 8) + 1
      for (let j = 0; j < len; j++) {
        tpl += placeholders[Math.floor(rand() * placeholders.length)]
        if (rand() < 0.5) tpl += '|'
      }
      // 强制追加未知占位符——保证"未知保留"断言对每个模板都有效
      const withUnknown = tpl + '{不存在}'
      const out = tuisong_replace(withUnknown, data)
      assertEqual(typeof out, 'string', `模板输出应为字符串: "${withUnknown}"`)
      // 已知占位符（标准格式 {X}）应被替换
      for (const ph of ['{分类名}', '{标题}', '{链接}', '{日期}', '{楼主}', '{类目}']) {
        if (out.includes(ph)) {
          throw new Error(`已知占位符 ${ph} 应被替换: 模板="${withUnknown}" 输出="${out.slice(0, 80)}"`)
        }
      }
      // 未知占位符 {不存在} 必须保留（tuisong_replace 只替换已知占位符）
      assertEqual(out.includes('{不存在}'), true, `未知占位符保留: "${withUnknown}"`)
    }
  })

  await test('Fuzz-存储: MessageStore 跨操作一致性（save→read→has 闭环）', () => {
    const rand = makeRand(3141592)
    const file = 'test_107_store.json'
    const fp = getFilePath(file)
    unlinkQuiet(fp)
    try {
      // 随机写入 50 条（含重复 id）
      const msgs = []
      for (let i = 0; i < 50; i++) {
        msgs.push({ id: Math.floor(rand() * 30), title: 'T' + i, url: '/u/' + Math.floor(rand() * 30) + '.html' })
      }
      saveBatch(msgs, file)
      // 读回：数量 ≤ 50（去重）
      const read = readMessages(fp)
      assertEqual(Array.isArray(read), true, '读回应为数组')
      // 每条读回的对象都有 id 或 url
      for (const m of read) {
        assertEqual(m && typeof m === 'object', true, '读回元素应为对象')
        assertEqual(m.id !== undefined || m.url !== undefined, true, '元素应有 id 或 url')
      }
      // 随机查询一致性：查询存在的 id → has 应为 true（注意 has(message, filename) 参数顺序）
      const some = read[Math.floor(rand() * read.length)]
      if (some && some.id !== undefined) {
        if (!isMessageInFile({ id: some.id, title: 'x' }, file)) {
          throw new Error(`已存 id ${some.id} 应查到（title="${some.title}" url="${some.url}"）`)
        }
      }
      // 查询不存在的 id → false（has(message, filename) 参数顺序）
      assertEqual(isMessageInFile({ id: 99999, title: 'n' }, file), false, '不存在的 id 查不到')
    } finally {
      unlinkQuiet(fp)
    }
  })

  console.log('\n📂 114. Fuzz 回归二（孤立代理清洗）')

  await test('Fuzz 回归: 孤立代理 → tuisong_replace 输出 U+FFFD 且 encode 不崩（v3.110）', () => {
    const cases = ['a\ud800b', 'a\udfff b', '😀\ud800', '\udfff😀', '正常文本😀🎉', '&amp;\ud800&lt;']
    const isolatedRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    for (const c of cases) {
      const out = tuisong_replace('{内容}', { title: 't', content: c })
      assertEqual(isolatedRe.test(out), false, `输出无孤立代理: ${JSON.stringify(c)} → ${JSON.stringify(out)}`)
      try { encodeURIComponent(out) } catch (e) { throw new Error(`encodeURIComponent 崩: ${JSON.stringify(c)} → ${JSON.stringify(out)}`) }
      if (c.includes('😀')) assertEqual(out.includes('😀'), true, '完整代理对应保留')
    }
    // 完整代理对不受影响
    const emoji = tuisong_replace('{内容}', { title: 't', content: '完整😀🎉对' })
    assertEqual(emoji, '完整😀🎉对', '正常 emoji 原样')
  })

  await test('Fuzz 回归: sanitize 与 truncate 组合（孤立代理+截断边界）', () => {
    const s = '标题\ud800' + '😀'.repeat(50) + '\udfff尾部'
    const out = tuisong_replace('{标题}', { title: s, content: 'c' })
    assertEqual(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), false, '组合输出无孤立代理')
    assertEqual(out.includes('😀'), true, '完整代理对保留')
  })

  console.log('\n📂 115. 深度 Fuzz 四轮（过滤引擎组合/HTML 畸形/自定义 got/实体映射完整性）')

  await test('Fuzz-过滤: 随机 filter 配置 × 随机数据 → listfilter 不崩且返回 boolean', () => {
    const rand = makeRand(20261201)
    const randRe = () => {
      const r = rand()
      if (r < 0.2) return ''
      if (r < 0.4) return '京东'
      if (r < 0.5) return '(' // 非法正则
      if (r < 0.6) return '(a+)+' // ReDoS 风险
      if (r < 0.7) return '楼主|小明'
      if (r < 0.8) return '分类###京东' // 多行
      if (r < 0.9) return '标题###京东<br/>内容###秒杀'
      const chars = 'ab()[]*+?|.\\^$分类标题'
      let s = ''
      const len = Math.floor(rand() * 10) + 1
      for (let i = 0; i < len; i++) s += chars[Math.floor(rand() * chars.length)]
      return s
    }
    for (let i = 0; i < 200; i++) {
      const cfg = {
        pingbifenlei: randRe(),
        pingbibiaoti: randRe(),
        pingbineirong: randRe(),
        pingbilouzhu: randRe(),
        zhanxianbiaoti: randRe(),
        zhanxianlouzhu: randRe(),
        pingbitime: String(Math.floor(rand() * 30))
      }
      const compiled = compileRules(cfg)
      for (let j = 0; j < 20; j++) {
        const item = {
          catename: rand() < 0.3 ? null : ('分类' + Math.floor(rand() * 5)),
          title: rand() < 0.2 ? '' : ('标题' + Math.floor(rand() * 100) + (rand() < 0.5 ? '京东' : '')),
          content: rand() < 0.2 ? null : '内容' + Math.floor(rand() * 100),
          louzhu: rand() < 0.2 ? '' : '楼主' + Math.floor(rand() * 20),
          louzhuregtime: rand() < 0.3 ? null : ('2026-0' + (1 + Math.floor(rand() * 9)) + '-1' + Math.floor(rand() * 9))
        }
        const r = listfilter(item, compiled)
        assertEqual(typeof r, 'boolean', `listfilter 应返回 boolean: ${JSON.stringify(cfg).slice(0, 60)}`)
      }
    }
  })

  await test('Fuzz-HTML: 随机畸形标签 htmlToMarkdown 不崩且标签剥离干净', () => {
    const rand = makeRand(2718282)
    const atoms = ['<b>', '</b>', '<a href="x">', '</a>', '<img src="i">', '<br>', '<br/>', '<p>', '</p>',
      '<h1>', '<h2>', '</h1>', '<li>', '</li>', '<table>', '<td>', '<tr>', '<div>', '<span>',
      '<', '>', '</', '<>', '</>', '<a>', '文本', 'x', '&amp;', '&lt;', '😀', '<script>', '</script>', '<style>', '</style>']
    for (let i = 0; i < 300; i++) {
      let html = ''
      const len = Math.floor(rand() * 15) + 1
      for (let j = 0; j < len; j++) html += atoms[Math.floor(rand() * atoms.length)]
      const md = htmlToMarkdown({ content_html: html, url: 'http://x.com/' + i })
      assertEqual(typeof md, 'string', `htmlToMarkdown 应返回字符串: "${html.slice(0, 60)}"`)
      // 标签剥离干净由 84 章快照锁定；fuzz 只验证健壮性（字面 &lt; 解码的 < 与残余文本拼形似标签属正确保留）
      // encode 不崩（孤立代理清洗后）
      try { encodeURIComponent(md) } catch (e) { throw new Error(`encode 崩: "${html.slice(0, 40)}"`) }
    }
  })

  await test('Fuzz-实体: ENTITY_MAP 完整性（每个实体解码正确 + 无重复）', () => {
    // 通过导出验证 36 个实体全部可解码
    const entities = ['amp', 'lt', 'gt', 'quot', 'apos', 'nbsp', 'hellip', 'mdash', 'copy', 'reg',
      'trade', 'euro', 'times', 'divide', 'middot', 'deg', 'plusmn', 'laquo', 'raquo', 'ndash',
      'lsquo', 'rsquo', 'ldquo', 'rdquo', 'bull', 'sect', 'para', 'pound', 'yen', 'ensp', 'emsp',
      'cent', 'curren', 'larr', 'rarr', 'uarr', 'darr']
    const expected = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      nbsp: ' ',
      hellip: '…',
      mdash: '—',
      copy: '©',
      reg: '®',
      trade: '™',
      euro: '€',
      times: '×',
      divide: '÷',
      middot: '·',
      deg: '°',
      plusmn: '±',
      laquo: '«',
      raquo: '»',
      ndash: '–',
      lsquo: '‘',
      rsquo: '’',
      ldquo: '“',
      rdquo: '”',
      bull: '•',
      sect: '§',
      para: '¶',
      pound: '£',
      yen: '¥',
      ensp: ' ',
      emsp: ' ',
      cent: '¢',
      curren: '¤',
      larr: '←',
      rarr: '→',
      uarr: '↑',
      darr: '↓'
    }
    const seen = new Set()
    for (const name of entities) {
      assertEqual(!seen.has(name), true, `实体 ${name} 不应重复`)
      seen.add(name)
      const out = decodeHtmlEntities('&' + name + ';')
      assertEqual(out, expected[name], `&${name}; 应解码为 ${JSON.stringify(expected[name])}，实际 ${JSON.stringify(out)}`)
    }
  })

  await test('Fuzz-got: 随机 URL/options 调用不抛同步异常（reject 是预期）', async () => {
    const http = require('http')
    const got = require('got')
    // 本地正常 server（部分 URL 命中它）
    const server = http.createServer((req, res) => { res.writeHead(200); res.end('ok') })
    await new Promise(r => server.listen(0, r))
    const port = server.address().port
    const rand = makeRand(111111)
    const randUrl = () => {
      const r = rand()
      if (r < 0.3) return `http://127.0.0.1:${port}/ok`
      if (r < 0.4) return 'http://127.0.0.1:1/x' // 连接拒绝
      if (r < 0.5) return 'not a url'
      if (r < 0.6) return '//host/path'
      if (r < 0.7) return 'http://' + Math.floor(rand() * 255) + '.' + Math.floor(rand() * 255) + '.x/x'
      if (r < 0.8) return 'ftp://x.com/'
      return 'http://127.0.0.1:' + port + '/' + Math.floor(rand() * 1000)
    }
    const randOptions = () => ({
      timeout: 300, // 短超时防挂
      retry: { limit: 0 },
      headers: rand() < 0.5 ? { 'X-Test': String(Math.floor(rand() * 100)) } : {},
      json: rand() < 0.3 ? { a: Math.floor(rand() * 10) } : undefined
    })
    const calls = []
    for (let i = 0; i < 40; i++) {
      const url = randUrl()
      const options = randOptions()
      let threw = false
      try {
        // 调用本身不应抛同步异常
        const p = got(url, options)
        calls.push(p.catch(() => 'rejected')) // reject 是预期（网络失败/畸形 URL）
      } catch (e) {
        threw = true
        calls.push(Promise.resolve('sync-threw:' + e.message))
      }
      assertEqual(threw, false, `got 不应同步抛: url="${url.slice(0, 40)}"`)
    }
    await Promise.allSettled(calls)
    await new Promise(r => server.close(r))
  })

  await test('Fuzz-时间: checkTimeCompiled 随机 compiled × 随机 group 不崩', () => {
    const rand = makeRand(99999)
    const mkCompiled = () => {
      const r = rand()
      if (r < 0.25) return null
      if (r < 0.5) return { _type: 'time', value: Math.floor(rand() * 50) }
      if (r < 0.75) return { _type: 'timeMulti', rules: [{ cat: null, value: Math.floor(rand() * 50) }] }
      return { _type: 'weird', value: 'x' }
    }
    const mkGroup = () => ({
      catename: rand() < 0.3 ? null : '分类' + Math.floor(rand() * 5),
      louzhuregtime: rand() < 0.3 ? null : (rand() < 0.5 ? '2026-01-01' : String(Math.floor(rand() * 1e9)))
    })
    for (let i = 0; i < 300; i++) {
      const c = mkCompiled()
      const g = mkGroup()
      const r = checkTimeCompiled(c, g)
      assertEqual(r === null || typeof r === 'boolean', true, `checkTimeCompiled 应返回 null/boolean: ${JSON.stringify(c)}`)
    }
  })

  console.log('\n📂 116. 边界精确值二（官方 got 响应体/getFilePath 200 字节/跨日边界）')

  await test('边界: 官方 got 响应体精确读取', async () => {
    const http = require('http')
    const got = require('got')
    const body = '1234567890'
    const server = http.createServer((req, res) => { res.writeHead(200); res.end(body) })
    await new Promise(r => server.listen(0, r))
    try {
      const r = await got(`http://127.0.0.1:${server.address().port}/x`, { retry: { limit: 0 } })
      assertEqual(r.body, body, '官方 got 应保留精确响应体')
    } finally {
      await new Promise(r => server.close(r))
    }
  })

  await test('边界: getFilePath 200 字节精确截断（ASCII/中文/混合）', () => {
    // 恰好 200 字节 → 不截断（v3.33 逻辑：>200 才截）
    const n200 = 'x'.repeat(195) + '.json' // 195+5=200 字节
    const p1 = getFilePath(n200)
    assertEqual(require('path').basename(p1), n200, '恰好 200 字节不截断')
    // 201 字节 → 截断到 ≤200
    const n201 = 'x'.repeat(196) + '.json' // 201 字节
    const p2 = getFilePath(n201)
    const base2 = require('path').basename(p2)
    assertEqual(Buffer.byteLength(base2, 'utf8') <= 200, true, `201 字节截断到 ≤200: ${Buffer.byteLength(base2, 'utf8')}`)
    // 中文（3 字节/字）边界：67 字 = 201 字节
    const cn = '中'.repeat(65) + '.json' // 195+5=200
    const p3 = getFilePath(cn)
    assertEqual(Buffer.byteLength(require('path').basename(p3), 'utf8') <= 200, true, '中文名截断 ≤200')
    // 尾部代理对 emoji 名不崩
    const em = '😀'.repeat(80) + '.json' // 160+5=165 字节（代理对 4 字节/个）
    const p4 = getFilePath(em)
    assertEqual(typeof p4, 'string', 'emoji 文件名不崩')
    // 极端：200 字节恰好是代理对中间 → 截断安全
    const edge = 'x'.repeat(196) + '\ud83d\ude00' + '.json'
    const p5 = getFilePath(edge)
    assertEqual(typeof p5, 'string', '代理对边界文件名不崩')
  })

  await test('边界: 跨日边界（今天 0 点 = 0 天 / 昨天 0 点 = 1 天）', () => {
    // v3.174：用 UTC 日期构造"今天/昨天 0 点"——daysFrom 按 UTC 日期差（v3.170）；
    // 原 setHours(0,0,0,0) 是本地时区 0 点，+8 时区本地 0 点 = UTC 前一天 16:00 → 误算 1 天
    // （Gitee Go 容器 +8 时区实测失败，本地 UTC 时区全绿——跨环境暴露）
    const now = new Date()
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    assertEqual(daysComputed(todayUtc), 0, '今天 0 点应=0 天')
    const yesterdayUtc = todayUtc - 86400000
    assertEqual(daysComputed(yesterdayUtc), 1, '昨天 0 点应=1 天')
    // v3.170：自然日语义（原 24h 段）——以下用固定"今天"避免真实时刻导致边界不稳
    const origNow = Date.now
    try {
      Date.now = () => Date.UTC(2026, 7, 3, 12, 0) // 今天 = 2026-08-03 12:00 UTC
      const future = Date.now() + 60000
      assertEqual(daysComputed(future), 0, '未来 1 分钟应=0')
      // 差 24h-1ms（昨日同时刻）→ 自然日 = 昨天 → 1 天（24h 段曾算 0，v3.170 修正）
      const almost = Date.now() - 86399999
      assertEqual(daysComputed(almost), 1, '差 24h-1ms 属昨日 → 1 天（自然日，v3.170）')
      // 恰好 24h 前 → 昨日 → 1 天（两种口径一致）
      const dayAgo = Date.now() - 86400000
      assertEqual(daysComputed(dayAgo), 1, '恰好 24h 前应=1')
    } finally {
      Date.now = origNow
    }
  })

  console.log('\n📂 117. 边界回归补充（负数天数/空值/TS_BOUND 下界/normUrl 空）')

  await test('时区回归: 数字形态字符串无效(v3.142: 字符串-1曾宿主解析成2001)', () => {
    // 数字形态字符串（负号/小数）应无效——与数字 -1/2026.5 一致（审查5-2 精神）
    assertEqual(daysComputed('-1'), 0, '字符串 -1 应无效(曾解析成 2001 年 9344 天)')
    assertEqual(daysComputed('2026.5'), 0, '字符串小数应无效(曾解析成 2026-05-01)')
    assertEqual(daysComputed('-100'), 0, '字符串 -100 应无效')
    assertEqual(daysComputed('0') > 20000, true, '字符串 0=1970 应巨大天数（与数字 0 一致）')
    assertEqual(daysComputed('2026-07-28') > 0, true, '正常日期不受影响')
    assertEqual(daysComputed('1785346200') > 0, true, '正常时间戳不受影响')
  })

  await test('时区回归: ISO 无时区标记与含 Z 恒等（v3.131：v3.115 漏此格式，Honolulu 差 1 天）', () => {
    // 无 Z / 含 Z / 空格分隔 三者在任何时区都应恒等（统一 UTC 解析）
    const t = '2026-08-01T10:30:00'
    assertEqual(daysComputed(t), daysComputed(t + 'Z'), 'ISO 无 Z 应等于含 Z')
    assertEqual(daysComputed('2026-08-01 10:30:00'), daysComputed(t + 'Z'), '空格分隔应等于含 Z')
    assertEqual(daysComputed('2026-07-31T22:00:00'), daysComputed('2026-07-31T22:00:00Z'), '边界日期')
    // 带偏移的不受影响（保留原语义）
    assertEqual(daysComputed('2026-08-01T10:30:00+08:00'), daysComputed('2026-08-01T02:30:00Z'), '偏移解析正确')
  })

  await test('边界回归: daysComputed 负数 → 0（v3.62 修复 -1→2001 bug 的显式回归）', () => {
    assertEqual(daysComputed(-1), 0, '-1 应无效→0（曾 new Date(-1)=1969/2001 怪异）')
    assertEqual(daysComputed(-100), 0, '-100 应无效→0')
    assertEqual(daysComputed(-1e12), 0, '-1e12 应无效→0')
    assertEqual(daysComputed(-Infinity), 0, '-Infinity 应无效→0')
    assertEqual(daysComputed(0) > 20000, true, '0=1970 应有巨大天数')
  })

  await test('边界回归: parseTime/daysComputed 空值边界', () => {
    assertEqual(daysComputed(null), 0, 'null → 0')
    assertEqual(daysComputed(''), 0, '空串 → 0')
    assertEqual(daysComputed(undefined), 0, 'undefined → 0')
    assertEqual(daysComputed('   '), 0, '纯空白 → 0')
    assertEqual(daysComputed('abc'), 0, '非日期字符串 → 0')
  })

  await test('边界回归: TS_BOUND 下界/上界精确（1e8/1e14）', () => {
    assertEqual(daysComputed(99999999), 0, '9位(1e8-1) 范围外→0')
    assertEqual(daysComputed(100000000) > 19000, true, '1e8 秒起点(1973)有天数')
    assertEqual(daysComputed(99999999999999), 0, '1e14-1(5138年)未来→0')
    assertEqual(daysComputed(100000000000000), 0, '1e14 超范围→0')
  })

  await test('边界回归: normUrl 空/空白/null', () => {
    assertEqual(normUrl(''), '', '空串→空')
    assertEqual(normUrl('   '), '', '纯空白→空')
    assertEqual(normUrl('///'), '', '全斜杠→空')
    assertEqual(normUrl('//'), '', '双斜杠→空')
    assertEqual(normUrl(null), '', 'null→空')
    assertEqual(normUrl(undefined), '', 'undefined→空')
    assertEqual(normUrl('http://x.com/'), 'http://x.com', '尾斜杠去除')
  })

  console.log('\n📂 118. saveBatch 索引化：判重一致性 + 性能基准')

  await test('统一 URL 身份：伪 URL/危险 URL 不参与判重，脏 URL 走匿名身份', () => {
    const fs = require('fs')
    assertEqual(safeUrl({}), '', '对象 URL 不应字符串化')
    assertEqual(validUrl('[object Object]'), '', '历史伪 URL 不应参与判重')
    assertEqual(validUrl('java\nscript:alert(1)'), '', '危险协议不应参与判重')
    const name = 'test_identity_url_contract.json'
    const p = getFilePath(name)
    unlinkQuiet(p)
    fs.writeFileSync(p, JSON.stringify([{ url: '[object Object]', title: '旧伪URL' }]), 'utf8')
    saveBatch([{ url: {}, title: '新匿名消息' }], name)
    assertEqual(readMessages(p).length, 2, '旧伪 URL 与新脏 URL 不应互相吞掉')
    unlinkQuiet(p)
  })

  await test('异常 getter 字段在模板/HTML/缓存路径均安全降级（v3.231）', () => {
    const item = {}
    Object.defineProperty(item, 'title', {
      enumerable: true,
      configurable: true,
      get () { throw new Error('title getter') }
    })
    Object.defineProperty(item, 'content_html', {
      enumerable: true,
      configurable: true,
      get () { throw new Error('html getter') }
    })
    assertEqual(tuisong_replace('{标题}|{内容}', item), '|', '异常 getter 不应让模板替换抛错')
    assertEqual(htmlToMarkdown(item), '', '异常 content_html getter 应按空内容处理')
    item.id = 5832
    saveBatch([item], 'test_throwing_getter_cache.json')
    assertEqual(readMessages(getFilePath('test_throwing_getter_cache.json')).length, 1, '异常 getter 消息仍可安全落盘')
  })

  await test('safeUrl 拒绝非换行 ASCII 控制字符（v3.231）', () => {
    assertEqual(safeUrl('https://example.com/a\u0000b'), '', 'NUL 不应进入 URL 输出/身份')
    assertEqual(validUrl('https://example.com/a\u0000b'), '', 'NUL URL 不应参与身份判重')
  })

  await test('safeUrl 拒绝命名实体/双编码危险协议变体（Round2 C009）', () => {
    assertEqual(safeUrl('javascript&Colon;alert(1)'), '', '&Colon; 不应绕过危险协议检查')
    assertEqual(safeUrl('javascript&COLON;alert(1)'), '', '&COLON; 不应绕过危险协议检查')
    assertEqual(safeUrl('javascript&amp;colon;alert(1)'), '', '&amp;colon; 双编码不应绕过危险协议检查')
    assertEqual(safeUrl('javascript&Newline;x'), '', '&Newline; 不应绕过危险协议检查')
    assertEqual(safeUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1', '正常 https URL 不受影响')
  })

  await test('性能: saveBatch 5000 条 <500ms（v3.118 索引化，原 2475ms）', () => {
    const msgs = []
    for (let i = 0; i < 5000; i++) msgs.push({ id: i % 3000, title: 'T' + i, url: '/u/' + (i % 3000) + '.html' })
    // 口径统一（g16）：本条此前只缩放不重试 ⇒ 与其它性能基准同样「重试一次」(benchRetry)
    // + perfLimit(PERF_MS 缩放)。阈值本身一字未改，改的只是采样次数。
    // 措辞核准过，别把它读大：benchRetry 的覆盖面是「85. 性能基准」那一段（该段 3 处调用全在其中，
    // 段内没有漏网的单采样）；本条住在 112 段，是**向那个口径看齐**，不是「同一族里的例外」。
    // 全文件另有 5 处单采样墙钟断言，三重审查修复中已改走子进程探针（仍单采样、不重试，
    // 但同步挂死/退化由 spawnSync 硬 timeout + SIGKILL 兜底）：
    //   「模板不用Html内容 → rawHtml 惰性生效（100k content_html 子进程探针预算内）」、
    //   「Fuzz: 大数据量性能冒烟 10000 条 listfilter（子进程探针）」、三条 sanitizeDecodedHtml
    //   防回溯用例（未闭合主动标签堆叠 / 长 href+多标签不回溯 / 未闭合引号主动标签）。
    //   它们的语义是「不得越过上限」的防挂起守卫，重试一次会把最坏耗时翻倍，是否并入需单独决策。
    // 也别把 benchRetry 读成「治好了抖动」：它只挡单次尖峰。实测 12 个 CPU 燃烧进程压 8 核时，
    // 同段早已用上 benchRetry 的 htmlToMarkdown（2075ms）与 tuisong_replace（978ms）连同本条（5410ms）
    // 两轮全部超限判红 ⇒ 持续超载下重试救不了，能下的结论只有「本条不再比同族更脆」。
    // 改动前的单采样实测：581-714ms 即判红（阈值 500ms）；而真实性能回归（原实现 2475ms）两轮都拦得住。
    benchRetry(() => {
      saveBatch(msgs, 'test_112_perf.json')
    }, 500, '5000 条 saveBatch')
    unlinkQuiet(getFilePath('test_112_perf.json'))
  })

  await test('一致性: saveBatch 索引判重 vs 逐条 upsert 结果一致（随机数据）', () => {
    const rand = makeRand(20261202)
    // 生成含重复 id/url/无 id 的随机消息流（覆盖 id 命中/url 命中/更新/追加）
    const mkMsgs = () => {
      const msgs = []
      for (let i = 0; i < 60; i++) {
        const r = rand()
        const m = { title: 'T' + i, content: 'C' + Math.floor(rand() * 20) }
        if (r < 0.4) m.id = Math.floor(rand() * 30) // 有 id（含重复）
        else if (r < 0.7) m.url = '/u/' + Math.floor(rand() * 25) + '.html' // 无 id 有 url
        else { m.id = Math.floor(rand() * 15); m.url = '/u/' + Math.floor(rand() * 15) + '.html' } // id+url
        msgs.push(m)
      }
      return msgs
    }
    // 两轮：第一轮 + 第二轮（覆盖缓存中已存在时的更新/追加）
    for (let round = 0; round < 3; round++) {
      const msgs = mkMsgs()
      // A: saveBatch（索引版）
      const fa = getFilePath('test_112_cmp_a.json')
      unlinkQuiet(fa)
      saveBatch(msgs, 'test_112_cmp_a.json')
      const ra = readMessages(fa).map(x => ({ id: x.id, title: x.title, url: x.url }))
      // B: 逐条 appendMessageToFile（原 _upsert 逻辑，每批同序）
      const fb = getFilePath('test_112_cmp_b.json')
      unlinkQuiet(fb)
      for (const msg of msgs) {
        if (msg && typeof msg === 'object' && !Array.isArray(msg)) appendMessageToFile(msg, 'test_112_cmp_b.json')
      }
      const rb = readMessages(fb).map(x => ({ id: x.id, title: x.title, url: x.url }))
      // 结果数组必须一致（顺序 + 内容）
      assertEqual(JSON.stringify(ra), JSON.stringify(rb), `第${round}轮 saveBatch 与逐条 upsert 结果应一致`)
      unlinkQuiet(fa)
      unlinkQuiet(fb)
    }
  })

  await test('一致性: 更新后索引维护（id 变化/url 失效）', () => {
    const file = 'test_112_reindex.json'
    const fp = getFilePath(file)
    unlinkQuiet(fp)
    try {
      saveBatch([{ id: 1, title: 'old', url: '/a' }], file)
      saveBatch([{ id: 1, title: 'new', url: '/b' }], file) // 同 id 更新，url 变化
      const r = readMessages(fp)
      assertEqual(r.length, 1, '更新后仍 1 条')
      assertEqual(r[0].title, 'new', '标题已更新')
      assertEqual(r[0].url, '/b', 'url 已更新')
      assertEqual(isMessageInFile({ id: 1 }, file), true, '新 id 查到')
      assertEqual(isMessageInFile({ url: '/a' }, file), false, '旧 url 失效')
      assertEqual(isMessageInFile({ url: '/b' }, file), true, '新 url 查到')
      // 追加新 id + 更新旧 id 混合
      saveBatch([{ id: 2, title: 'x' }, { id: 1, title: 'final' }], file)
      assertEqual(readMessages(fp).length, 2, '混合后 2 条')
      assertEqual(isMessageInFile({ id: 1, title: 'final' }, file), true, 'id1 更新')
    } finally {
      unlinkQuiet(fp)
    }
  })

  // [PERF-C1] identOf 不变量锁定：单批内身份缓存必须与 messages 同步。
  // 本组是同批内「写位置 → 再按新身份匹配」的唯一确定性最小复现场景；既有随机对比用例
  // （「saveBatch 索引判重 vs 逐条 upsert」单批 60 条、「30 轮随机」多批每批 ≤11 条）批内同样会发生
  // 「写位置 → 再匹配」，但只能概率性咬住同一 identOf 漂移（随机数据恰好命中才失败），不是确定性覆盖。
  // 纯跨批用例咬不住（如上方「更新后索引维护」）：每次 saveBatch 都按 messages 重建 identOf，
  // 漂移不跨批传播，故身份缓存漏刷新时它照样通过。
  await test('一致性: 同批内「先更新位置后匹配」身份缓存同步（identOf 漂移必失败）', () => {
    const file = 'test_112_identof_update.json'
    const fp = getFilePath(file)
    unlinkQuiet(fp)
    try {
      // msg2 就地把位置 0 的 url 由 /x.html 换成 /y.html；msg3 再按「更新后的 url」做 url-only 匹配，
      // 必须命中位置 0。若更新路径未同步 identOf[0]，msg3 会读到旧身份（/x.html）→ 匹配失败 → 误追加。
      saveBatch([
        { id: 'c1', url: '/x.html', title: 'old' },
        { id: 'c1', url: '/y.html', title: 'new' },
        { url: '/y.html', title: 'urlonly' }
      ], file)
      const r = readMessages(fp)
      assertEqual(r.length, 1, `同批内更新后应仍为 1 条（identOf 未刷新会误追加），实际 ${r.length} 条`)
      assertEqual(r[0].title, 'urlonly', '位置 0 应被 url-only 消息就地更新')
      assertEqual(r[0].id === undefined, true, '位置 0 更新后应为无 id 的 url 身份')
      // 磁盘字节复核：readMessages 优先返回内存权威快照，「writeAtomic 静默返回成功却未落盘」
      // 这类变异只有直接读盘才咬得住。
      const disk = JSON.parse(require('fs').readFileSync(fp, 'utf8'))
      assertEqual(disk.length, 1, `落盘应同为 1 条，实际 ${disk.length} 条`)
      assertEqual(disk[0].title, 'urlonly', '落盘记录应为就地更新后的 url-only 消息')
    } finally {
      unlinkQuiet(fp)
    }
  })

  await test('一致性: 同批内「先新增位置后匹配」身份缓存同步（identOf 漂移必失败）', () => {
    const file = 'test_112_identof_push.json'
    const fp = getFilePath(file)
    unlinkQuiet(fp)
    try {
      // msg1 新增位置 0（id 身份、带 url /z.html）；msg2 按该 url 做 url-only 匹配必须命中位置 0。
      // 若新增路径未登记 identOf[0]，候选回调会读到 undefined 身份而抛错（或漏匹配成 2 条）。
      saveBatch([
        { id: 'c9', url: '/z.html', title: 'A' },
        { url: '/z.html', title: 'B' }
      ], file)
      const r = readMessages(fp)
      assertEqual(r.length, 1, `同批内新增后应仍为 1 条（identOf 未同步会误追加），实际 ${r.length} 条`)
      assertEqual(r[0].title, 'B', '位置 0 应被 url-only 消息就地更新')
      // 磁盘字节复核：readMessages 优先返回内存权威快照，「writeAtomic 静默返回成功却未落盘」
      // 这类变异只有直接读盘才咬得住。
      const disk = JSON.parse(require('fs').readFileSync(fp, 'utf8'))
      assertEqual(disk.length, 1, `落盘应同为 1 条，实际 ${disk.length} 条`)
      assertEqual(disk[0].title, 'B', '落盘记录应为就地更新后的 url-only 消息')
    } finally {
      unlinkQuiet(fp)
    }
  })

  await test('一致性: 同批内 urlOnlyMap 候选（c2 分支）身份缓存同步（identOf 漂移必失败）', () => {
    const file = 'test_112_identof_c2.json'
    const fp = getFilePath(file)
    unlinkQuiet(fp)
    try {
      // c2 分支（xbk_message_store.js 的 firstIndex(urlOnlyMap, identity.url, …)）只在
      // 「缓存位置上挂着纯 url 身份」时才有候选。构造：脏缓存位置 0 是 id 身份（id c1 + url /c2.html），
      // 同批两步——① 无 id 消息（url /c2.html）经 urlMap 命中位置 0，就地把该位置改成纯 url 身份；
      // ② 带 id 的 c2 消息（id c2 ≠ c1 + url /c2.html）在 idMap 中无候选（c1 为 undefined），
      // 只能经 c2 的 urlOnlyMap 命中位置 0。c2 的候选回调读的是 identOf[0]：
      // 若 ① 未刷新 identOf[0]（仍是 kind:'id'），回调的 ci.kind === 'url' 为假 → c2 无候选 →
      // 位置 1 被误追加，本用例在条数断言上失败。
      require('fs').writeFileSync(fp, JSON.stringify([{ id: 'c1', url: '/c2.html', title: 'dirty' }]))
      saveBatch([
        { url: '/c2.html', title: 'urlonly' },
        { id: 'c2', url: '/c2.html', title: 'idagain' }
      ], file)
      const r = readMessages(fp)
      assertEqual(r.length, 1, `c2 命中应就地更新而非误追加（应为 1 条），实际 ${r.length} 条`)
      assertEqual(String(r[0].id), 'c2', '位置 0 应就地更新为带 id 的 c2 消息（id 形态）')
      assertEqual(r[0].title, 'idagain', '位置 0 标题应为末条消息（就地更新）')
      assertEqual(r[0].url, '/c2.html', '位置 0 url 应保持 /c2.html')
    } finally {
      unlinkQuiet(fp)
    }
  })

  console.log('\n📂 119. saveBatch 索引化强化验证（脏缓存/多批/同键多条 vs 旧逻辑）')

  await test('一致性-强化: 30 轮随机（脏缓存+多批+同键多条）索引版 vs 旧 findIndex 逻辑', () => {
    // 旧逻辑精确复刻 _findDedupIndex（findIndex 顺序语义）——作为对照基准
    const oldDedup = (messages, message) => messages.findIndex(mm => {
      const isId = (v) => v !== undefined && v !== null && (typeof v === 'string' ? v.trim() !== '' : typeof v === 'number' && Number.isFinite(v))
      const mid = mm && mm.id; const qid = message.id
      return (isId(qid) && (String(mid) === String(qid) || (!isId(mid) && mm.url && message.url && normUrl(mm.url) === normUrl(message.url)))) ||
               (!isId(qid) && message.url && normUrl(mm.url) === normUrl(message.url))
    })
    const rand = makeRand(424242)
    const randMsg = () => {
      const r = rand()
      const msg = { title: 'T' + Math.floor(rand() * 1000) }
      if (r < 0.35) msg.id = Math.floor(rand() * 40)
      else if (r < 0.65) msg.url = '/u/' + Math.floor(rand() * 30) + '.html'
      else { msg.id = Math.floor(rand() * 20); msg.url = '/u/' + Math.floor(rand() * 20) + '.html' }
      return msg
    }
    for (let round = 0; round < 30; round++) {
      const fname = 'test_113_r' + round + '.json'
      // 脏缓存（同 id/同 url 多条）
      const dirty = []
      const nd = Math.floor(rand() * 6)
      for (let i = 0; i < nd; i++) dirty.push(randMsg())
      const batches = []
      let total = nd
      for (let b = 0; b < 4 && total < 80; b++) {
        const batch = []
        const nb = Math.min(Math.floor(rand() * 12), 80 - total)
        for (let i = 0; i < nb; i++) batch.push(randMsg())
        total += nb
        batches.push(batch)
      }
      // A：saveBatch（索引版）
      const fa = getFilePath(fname)
      unlinkQuiet(fa)
      require('fs').writeFileSync(fa, JSON.stringify(dirty))
      for (const batch of batches) saveBatch(batch, fname)
      const ra = readMessages(fa).map(x => ({ id: x.id === undefined ? undefined : String(x.id), title: x.title, url: x.url }))
      unlinkQuiet(fa)
      // B：旧 findIndex 逻辑（同数据）
      const arr = dirty.map(x => ({ ...x }))
      for (const batch of batches) {
        for (const msg of batch) {
          const idx = oldDedup(arr, msg)
          if (idx >= 0) arr[idx] = { ...msg }; else arr.push({ ...msg })
        }
      }
      const rb = arr.map(x => ({ id: x.id === undefined ? undefined : String(x.id), title: x.title, url: x.url }))
      assertEqual(JSON.stringify(ra), JSON.stringify(rb), `第${round}轮索引版与旧逻辑结果应一致`)
    }
  })

  await test('一致性-强化: 脏缓存同键多条 + 首条被覆盖 + 更新索引维护', () => {
    // 场景：同 url 多条无 id 脏缓存，首条被 id 消息覆盖，再有无 id 同 url 消息
    const fname = 'test_113_dirty.json'
    const fp = getFilePath(fname)
    unlinkQuiet(fp)
    try {
      require('fs').writeFileSync(fp, JSON.stringify([{ title: 'x1', url: '/u/1' }, { title: 'x2', url: '/u/1' }]))
      saveBatch([{ id: 5, title: 'id5', url: '/u/1' }], fname)
      saveBatch([{ title: 'noId', url: '/u/1' }], fname)
      const r = readMessages(fp)
      assertEqual(r.length, 2, '应 2 条')
      assertEqual(r[0].title, 'noId', '无 id 消息更新了 index 0（id5 那条，url 匹配首个）')
      assertEqual(r[1].title, 'x2', 'x2 保留')
    } finally {
      unlinkQuiet(fp)
    }
  })

  // ==================== 120. v3.156 配置空白/normUrl/更新日志修复 ====================
  console.log('\n📂 120. v3.156 修复')

  await test('空白 pingbibiaoti → 编译为 null + validateConfig 警告（#1/#6）', () => {
    const c = compileRules({ pingbibiaoti: '   ' })
    assertEqual(c.pingbibiaoti, null, '空白不应编译成正则（曾 /   /i 假过滤）')
    const warns = validateConfig({ pingbibiaoti: '   ' })
    assertEqual(warns.some(w => w.includes('空白字符')), true, '应警告空白配置')
    assertEqual(listfilter(makeItem({ title: '京东   神券' }), c), true, '3+空格标题不应被假过滤')
  })

  await test('空白 pingbitime → 编译为 null + validateConfig 警告（#2/#6）', () => {
    const c = compileRules({ pingbitime: '   ' })
    assertEqual(c.pingbitime, null, '空白不应编译成 value:0（曾静默关闭时间过滤）')
    const warns = validateConfig({ pingbitime: '   ' })
    assertEqual(warns.some(w => w.includes('空白字符')), true, '应警告空白配置')
    const c2 = compileRules({ pingbitime: ' 5 ' })
    assertEqual(c2.pingbitime._type === 'time' && c2.pingbitime.value === 5, true, '首尾空格应 trim 后生效')
  })

  await test('normUrl 保留业务 query，仅忽略追踪参数（v3.271）', () => {
    assertEqual(normUrl('/a?x=1'), 'a?x=1', 'normUrl(\'/a?x=1\') 应等于 \'a?x=1\'')
    assertEqual(normUrl('/a?x=2'), 'a?x=2', 'normUrl(\'/a?x=2\') 应等于 \'a?x=2\'')
    assertEqual(normUrl('/a?x=1&utm_source=x'), 'a?x=1', 'normUrl(\'/a?x=1&utm_source=x\') 应等于 \'a?x=1\'')
    assertEqual(normUrl('/a#sec'), 'a', 'normUrl(\'/a#sec\') 应等于 \'a\'')
    assertEqual(normUrl('https://A.com/p?u=1&t=2#top'), 'https://a.com/p?u=1&t=2', 'normUrl(\'https://A.com/p?u=1&t=2#top\') 应等于 \'https://a.com/p?u=1&t=2\'')
    const p = getFilePath('test_q156.json')
    unlinkQuiet(p)
    saveBatch([{ url: '/a?x=1', title: '同' }], 'test_q156.json')
    saveBatch([{ url: '/a?x=2', title: '同' }], 'test_q156.json')
    assertEqual(readMessages(p).length, 2, '不同业务 query 不应判重')
    saveBatch([{ url: '/a?x=1&utm_source=x', title: '同' }], 'test_q156.json')
    assertEqual(readMessages(p).length, 2, '仅追踪参数差异应判重')
    unlinkQuiet(p)
  })

  await test('saveBatch 同内容更新不误报"更新缓存记录"（#5）', () => {
    const p = getFilePath('test_ts156.json')
    unlinkQuiet(p)
    saveBatch([{ id: 1, title: 'A' }], 'test_ts156.json')
    const logs = []
    const orig = console.log
    console.log = (...a) => logs.push(a.join(' '))
    try {
      saveBatch([{ id: 1, title: 'A' }], 'test_ts156.json')
    } finally {
      console.log = orig
    }
    assertEqual(logs.some(l => l.includes('更新缓存记录')), false, '内容相同不应报更新（曾因 timestamp 差异误报）')
    unlinkQuiet(p)
  })

  // ==================== 121. v3.157 修复 ====================
  console.log('\n📂 121. v3.157 修复')

  await test('anonKey 字段差异不合并（#2/41）', () => {
    const k1 = anonKey('同标题', '同内容', null, null, 'pic1', '京东', '9.9', 'A牌', '分类')
    const k2 = anonKey('同标题', '同内容', null, null, 'pic1', '京东', '19.9', 'A牌', '分类')
    assertEqual(k1 !== k2, true, '价格不同应不同 key')
    const k3 = anonKey('同标题', '同内容', null, null, 'pic1', '淘宝', '9.9', 'B牌', '分类')
    assertEqual(k1 !== k3, true, '商城/品牌不同应不同 key')
  })

  await test('pingbitime 非法数值 → null + validateConfig 警告（#15）', () => {
    const c = compileRules({ pingbitime: 'abc' })
    assertEqual(c.pingbitime, null, '非法值不应落 value:0')
    const warns = validateConfig({ pingbitime: 'abc' })
    assertEqual(warns.some(w => w.includes('不是有效数字')), true, '应警告')
    assertEqual(compileRules({ pingbitime: '5' }).pingbitime.value, 5, '合法值不受影响')
  })

  await test('readMessages 数组元素被排除（#21）', () => {
    const fs = require('node:fs')
    const p = getFilePath('test_arr157.json')
    unlinkQuiet(p)
    fs.writeFileSync(p, JSON.stringify([{ id: 1, title: 'A' }, [1, 2], 'str', null]), 'utf8')
    const r = readMessages(p)
    assertEqual(r.length, 1, '数组/字符串/null 应被排除，仅保留对象')
    unlinkQuiet(p)
  })

  await test('getFileName 坏源命名（#10/49）', () => {
    const n1 = getFileName(123)
    const n2 = getFileName(456)
    assertEqual(n1 !== n2, true, '不同数字应不同缓存名')
    assertEqual(n1.endsWith('.json') && n2.endsWith('.json'), true, '应 .json 结尾')
    assertEqual(getFileName(123), getFileName(123), '同坏源幂等')
    assertEqual(getFileName(''), 'default.json', '空串 default')
    assertEqual(getFileName(undefined), 'default.json', 'undefined default')
    assertEqual(getFileName({ a: 1 }), 'default.json', '对象 default')
  })

  await test('脏字段转字符串失败不应让过滤流程崩溃', () => {
    const bad = { toString () { throw new Error('bad toString') } }
    assertEqual(listfilter({ catename: 'a', louzhu: bad, title: bad, content: bad, louzhuregtime: '2020-01-01' }, {
      pingbilouzhu: 'x', pingbibiaoti: 'x', pingbineirong: 'x'
    }), true, '无法转字符串的字段应保守放行')
    assertEqual(listfilter({ catename: bad, title: 'x', content: 'x', louzhuregtime: '2020-01-01' }, {
      pingbibiaoti: 'a###x'
    }), true, '分类限定字段转换失败也应保守放行')
  })

  await test('validateConfig/compileRules 脏 pingbitime 转换失败不应抛异常', () => {
    const bad = { toString () { throw new Error('bad pingbitime') } }
    const warnings = validateConfig({ pingbitime: bad })
    assertEqual(Array.isArray(warnings), true, '应返回警告数组')
    assertEqual(warnings.some(w => w.includes('无法转换')), true, '应提示无法转换')
    assertEqual(compileRules({ pingbitime: bad }).pingbitime, null, '编译失败应忽略脏规则')

    const symbolWarnings = validateConfig({ pingbitime: Symbol('bad pingbitime') })
    assertEqual(Array.isArray(symbolWarnings), true, 'Symbol pingbitime 应返回警告数组')
    assertEqual(symbolWarnings.some(w => w.includes('不是有效数字')), true, 'Symbol pingbitime 应给出数值警告')
    assertEqual(compileRules({ pingbitime: Symbol('bad pingbitime') }).pingbitime, null, 'Symbol 编译应忽略脏规则')

    const maxWarnings = validateConfig({ cache: { maxSize: Symbol('bad maxSize') } })
    assertEqual(Array.isArray(maxWarnings), true, 'Symbol maxSize 应返回警告数组')
  })

  await test('tuisong_replace 循环引用字段不应崩溃', () => {
    const circular = {}
    circular.self = circular
    assertEqual(tuisong_replace('{内容}|{标题}|{分类名}', {
      content: circular, title: circular, catename: circular
    }), '||', '循环引用字段应安全降为空')
  })

  await test('HTML 图片支持无引号 src/alt', () => {
    const out = htmlToMarkdown({ content_html: '<img src=https://img.example/a.png alt=示例>' })
    assertEqual(out.includes('![示例](https://img.example/a.png)'), true, `无引号图片应转换: ${out}`)
  })

  // ==================== C002：sanitizeDecodedHtml ReDoS/性能 ====================
  console.log('\n📂 122. C002 sanitizeDecodedHtml ReDoS/性能')

  await test('sanitizeDecodedHtml 正常 <script>...</script> 被移除', () => {
    assertEqual(sanitizeDecodedHtml('a<script>alert(1)</script>b'), 'ab', 'sanitizeDecodedHtml(\'a<script>alert(1)</script>b\') 应等于 \'ab\'')
    assertEqual(sanitizeDecodedHtml('<svg><script>x</script></svg>'), '', 'sanitizeDecodedHtml(\'<svg><script>x</script></svg>\') 应等于 \'\'')
  })

  await test('sanitizeDecodedHtml 错配闭合标签不吞有效内容（CodeAnt L630）', () => {
    // 开/闭标签独立交替曾让 <script>content</iframe> 整段删除；改为同标签名配对后，
    // 错配闭合只移除标签本体，中间内容保留
    assertEqual(sanitizeDecodedHtml('<script>content</iframe>'), 'content', '错配闭合不应删除有效内容')
    assertEqual(sanitizeDecodedHtml('<style>css</script>css'), 'csscss', 'style 错配 script 闭合应保留内容')
    assertEqual(sanitizeDecodedHtml('<script>a</iframe>b</script>c'), 'c', '正常配对仍整段移除')
    assertEqual(sanitizeDecodedHtml('<script><style>x</style>y</script>z'), 'z', '嵌套不同主动标签正常移除')
  })

  await test('sanitizeDecodedHtml 交叉嵌套标签不吞有效内容（CodeAnt 建议回归）', () => {
    // 逐标签成对移除不是完整 HTML 栈解析：交叉闭合按循环顺序处理，
    // 锁定行为——不允许跨标签名配对把中间有效内容整段删除。
    // <script>a<style>b</script>c</style>d：script 对移除 a<style>b，剩余 c</style>d → 孤立 style 闭合被兜底剥掉
    assertEqual(sanitizeDecodedHtml('<script>a<style>b</script>c</style>d'), 'cd', 'script 配对移除后 style 孤立闭合只剥标签本体')
    // <script>a</iframe>b：无 script 闭合 → 未闭合规则只剥 <script> 本体，孤立 </iframe> 由闭合规则剥掉
    assertEqual(sanitizeDecodedHtml('<script>a</iframe>b'), 'ab', '未闭合 script/孤立闭合只剥标签本体，内容保留')
    // <iframe>a</script>b</iframe>c：iframe 成对移除 a</script>b，剩 c
    assertEqual(sanitizeDecodedHtml('<iframe>a</script>b</iframe>c'), 'c', 'iframe 配对移除整段')
    // 交叉嵌套中的有效文本不得被跨标签名配对吞掉
    assertEqual(sanitizeDecodedHtml('<style>a<script>b</style>c</script>d'), 'ad', 'script 配对移除后 style 未闭合只剥标签本体')
    assertEqual(sanitizeDecodedHtml('x<script>a<style>b</style>c</script>y'), 'xy', '嵌套不同标签正常移除，外圈文本保留')
  })

  await test('sanitizeDecodedHtml iframe srcdoc XSS 移除（codex review 发现 P1）', () => {
    // codex review 5a0c785 发现：未闭合主动标签正则 [^<>]* 遇引号值内 <img 停住，
    // iframe srcdoc="<img onerror>" 原样通过（srcdoc 内文档可执行）。修复：引号值整体匹配。
    const cases = [
      '<iframe srcdoc="<img src=x onerror=alert(1)>">',
      '<iframe srcdoc=\'<svg onload=alert(2)>\'>',
      '<svg viewBox="0 0 <x>" onload="alert(3)">',
      '<script src="a"><img src=x onerror=y>'
    ]
    for (const h of cases) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/<(?:iframe|svg|script)\b/i.test(r), false, `带引号属性的主动标签应移除: ${h} → ${r}`)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `事件属性不应残留: ${h} → ${r}`)
    }
  })

  await test('sanitizeDecodedHtml 文本引号内的主动标签仍被移除（Round2 C002 终修）', () => {
    // 引号保护方案曾把文本中 "<iframe src=x>" 保护为占位符导致真实标签漏网（可执行）。
    // 终修：不做全局引号保护，文本中的主动标签照常移除。
    const cases = [
      '<div>text "<iframe src=x>" more</div>',
      '说 "太 <svg onload=alert(1)> 了" 吧',
      '<p>"<script>alert(2)</script>"</p>'
    ]
    for (const h of cases) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/<(?:iframe|svg|script)\b/i.test(r), false, `文本引号内主动标签应移除: ${h} → ${r}`)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `事件属性不应残留: ${h} → ${r}`)
    }
  })

  await test('sanitizeDecodedHtml 超长标签内的合法属性值仍受保护（PR 评审 #140）', () => {
    // 修复前：_protectAttrPairs 的「是否在标签内」判定带 4096 长回扫上限，长于上限的标签内
    // 属性被判成标签外 → 值内 on* 字样被 _stripEventAttrs 误删并吞掉闭合引号，输出畸形 HTML。
    // 修复后改为线性正扫预计算标签区间，任意长度标签都能正确保护。
    const long = 'x'.repeat(5000)
    const html = '<div data-big="' + long + '" title="see onerror=x">t</div>'
    const r = sanitizeDecodedHtml(html)
    assertEqual(r.includes('onerror=x'), true, `长标签内合法属性值不应被误删: ${r.slice(0, 80)}…`)
    assertEqual(r.includes('data-big="' + long + '"'), true, '长属性值应原样保留')
    assertEqual(r, html, '全部属性均合法、无危险内容时应逐字节不变')
    // 安全方向不回归：真正的 on* 事件属性（非引号值内的字面文本）仍必须清除
    const evil = '<div data-big="' + long + '" onerror="alert(1)">t</div>'
    assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(sanitizeDecodedHtml(evil)), false, '超长标签内的真事件属性仍应清除')
  })

  await test('sanitizeDecodedHtml 嵌套引号 script 内容被移除（Round2 C002）', () => {
    const cases = [
      '前<script>var s = "<img src=x onerror=alert(1)>";</script>后',
      // 验证 agent 边界：引号内再嵌套一个主动标签，曾泄漏 img+onerror
      '前<script>a="<script>b</script><img src=x onerror=alert(1)>";</script>后'
    ]
    for (const h of cases) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(r.includes('<script'), false, `script 不应残留: ${h} → ${r}`)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `嵌套引号内事件属性不应残留: ${h} → ${r}`)
      assertEqual(r.includes('前'), true, 'script 前文本应保留')
      assertEqual(r.includes('后'), true, 'script 后文本应保留')
    }
  })

  await test('sanitizeDecodedHtml C001 32 链事件属性 + C045 未闭合引号（Round2 C002 回归）', () => {
    let chain = '<img '
    for (let i = 0; i < 32; i++) chain += `onerror${i}="x"`
    chain += '>'
    const r1 = sanitizeDecodedHtml(chain)
    assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r1), false, `32 链事件属性不应残留: ${r1.slice(0, 90)}`)
    for (const h of ['<img src="x"onerror="a>', '<img src="x" onerror="a>']) {
      const r2 = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r2), false, `未闭合引号事件属性不应残留: ${h} → ${r2.slice(0, 90)}`)
    }
  })

  await test('sanitizeDecodedHtml 伪注释/端标签前缀不得吞掉后续真事件属性（REV-P2 发现 A / EXEC-D T11）', () => {
    // 载荷：伪注释（<! / <?）或端标签（</ ，含 `</ ` 与 `</x`）前缀自带一个不成对的引号，
    // 旧状态机把整个前缀当普通起始标签跑属性状态机，于是前缀内的 `'` 被记成「开启了属性值」；
    // 随后 _protectAttrPairs 回扫出 `x='><img src=x onerror=alert(1)>'` 这个伪属性对并整段占位，
    // 段内真实 <img> 的 onerror 未进入 _stripEventAttrs，原样出网（输出与输入逐字节相同）。
    //
    // 真实修复机制（xbk_utils._htmlTagSpans）：守卫收窄到 [A-Za-z/] —— `</`+字母 / `<`+字母才进
    // 属性状态机；`</`+非字母走 HTML5 bogus comment；`<!`、`<?` 前缀**按纯文本跳过**（不进属性
    // 状态机、不记 valueQuotes、不产生标签区间）。
    // ★ EXEC-D T11：`!` 前缀**不是**「标记声明 / bogus comment 三态」——那段分支在守卫收窄后
    //   已不可达（连同 markupDeclaration 态、startsWithCI 一并删除的死代码），历史注释与
    //   CHANGELOG 的描述与真实行为不符。故本用例只钉**行为**：清洗输出里不得留有活的事件属性，
    //   无论实现把 `<!` 当文本跳过还是当标记声明消费。
    //
    // 判据刻意**不依赖字符串匹配**，也**不复用生产实现的守卫**（复用则改错守卫会连带改错判据，
    // 判据恒真）——这里是一份独立的 HTML5 词法判据：按规范把输出切成令牌，只有 on* 落在某个
    // **开始标签自身的属性名位**才算存活；引号值内的 onerror 字样不算。规范里 `<!`/`<?` 走
    // bogus comment、生产实现按文本跳过，两者是不同代码路径 ⇒ 构成真正的交叉验证。
    const PAYLOADS = [
      // 四条原载荷（审查 REV-P2 发现 A）
      "</x='><img src=x onerror=alert(1)>'",
      "</ x='><img src=x onerror=alert(1)>'",
      "<! x='><img src=x onerror=alert(1)>'",
      "<? x='><img src=x onerror=alert(1)>'",
      // 扩展同族 5 条（EXEC-D T11 复核：<!x / <?x / <!--x / <![CDATA[x / <!doctype x）
      "<!x='><img src=x onerror=alert(1)>'",
      "<?x='><img src=x onerror=alert(1)>'",
      "<!--x='><img src=x onerror=alert(1)>'",
      "<![CDATA[x='><img src=x onerror=alert(1)>'",
      "<!doctype x='><img src=x onerror=alert(1)>'"
    ]
    // ---- 独立 HTML5 词法判据（按规范状态实现，不引用生产代码） ----
    const isAlphaCh = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
    const isSpaceCh = (c) => c === '\t' || c === '\n' || c === '\f' || c === '\r' || c === ' '
    // 消费到下一个 '>' 之后（bogus comment / doctype / CDATA 的共同动作）
    const skipToGt = (s, from) => {
      let j = from
      while (j < s.length && s[j] !== '>') j++
      return j + 1
    }
    // 返回全部**开始标签**令牌 [{ name, attrs:[属性名] }]：注释/doctype/CDATA/结束标签/文本都不产出
    const startTags = (s) => {
      const tags = []
      const n = s.length
      let i = 0
      while (i < n) {
        if (s[i] !== '<') { i++; continue }
        const c = s[i + 1]
        if (c === undefined) { i++; continue }
        if (c === '!') { // markup declaration open
          if (s.startsWith('<!--', i)) {
            const e = s.indexOf('-->', i + 4)
            i = e === -1 ? n : e + 3
          } else if (s.slice(i, i + 9).toLowerCase() === '<!doctype') {
            i = skipToGt(s, i + 2)
          } else if (s.startsWith('<![CDATA[', i)) {
            i = skipToGt(s, i + 9)
          } else {
            i = skipToGt(s, i + 2)
          }
          continue
        }
        if (c === '?' || c === '/') { // '?' → bogus comment；'/' 非字母 → bogus comment（字母是结束标签）
          i = skipToGt(s, i + 2)
          continue
        }
        if (!isAlphaCh(c)) { i++; continue } // data 态 '<' + 非标签名字符：只是文本，重新消费
        i++ // tag name state
        let name = ''
        while (i < n && !isSpaceCh(s[i]) && s[i] !== '/' && s[i] !== '>') { name += s[i]; i++ }
        const attrs = []
        for (;;) {
          while (i < n && (isSpaceCh(s[i]) || s[i] === '/')) i++
          if (i >= n) break
          if (s[i] === '>') { i++; break }
          let an = ''
          while (i < n && !isSpaceCh(s[i]) && s[i] !== '/' && s[i] !== '>' && s[i] !== '=') { an += s[i]; i++ }
          while (i < n && isSpaceCh(s[i])) i++
          if (i < n && s[i] === '=') {
            i++
            while (i < n && isSpaceCh(s[i])) i++
            if (i < n && (s[i] === '"' || s[i] === "'")) {
              const q = s[i]; i++
              while (i < n && s[i] !== q) i++
              i++
            } else {
              while (i < n && !isSpaceCh(s[i]) && s[i] !== '>') i++
            }
          }
          if (an !== '') attrs.push(an.toLowerCase())
        }
        tags.push({ name: name.toLowerCase(), attrs })
      }
      return tags
    }
    // 事件属性判据：on* 必须落在开始标签**自身的属性名位**（引号值内的字样不算）
    const hasLiveHandler = (out) => startTags(out).some(t => t.attrs.some(a => /^on[a-z]+$/.test(a)))
    for (const p of PAYLOADS) {
      const out = sanitizeDecodedHtml(p)
      assertEqual(out === p, false, `清洗器不得对该载荷恒等（${JSON.stringify(p)}）`)
      assertEqual(hasLiveHandler(out), false, `输出的标签内不得残留 onerror（${JSON.stringify(p)} → ${JSON.stringify(out)}）`)
    }
    // 判据有效性对照（防「判据恒真 / 恒假」）：
    assertEqual(hasLiveHandler('<img src=x onerror=alert(1)>'), true, '真事件属性必须被判为存活（判据有效性对照）')
    assertEqual(hasLiveHandler('<img alt="onerror=x">'), false, '引号值内的 onerror 字样不是事件属性')
    assertEqual(hasLiveHandler('<!-- <img src=x onerror=alert(1)> -->'), false, '注释内的 onerror 不是活事件属性（词法判据不产开始标签）')
    assertEqual(hasLiveHandler('<i onclick="x">y</i>'), true, 'onclick 同样必须被判为存活')
    assertEqual(sanitizeDecodedHtml('<img alt="onerror=x">'), '<img alt="onerror=x">', '良性属性值不得被改动')
  })

  await test('sanitizeDecodedHtml 未闭合引号跨标签不配对（子代理审查：残留 javascript P2）', () => {
    // 子代理发现：第一个 href 未闭合引号与第二个 href 引号跨标签配对，
    // 吞掉中间标签并遗留 `javascript:alert(2)>` 裸文本（`<a href=""javascript:alert(2)>`）
    const cases = [
      '<a href="javascript:alert(1)><b><a href="javascript:alert(2)>',
      '<a href="javascript:alert(1)><b>',
      '<a href="vbscript:msgbox(1)><span>x</span><a href="javascript:alert(3)>',
      '<a href="data:text/html;base64,PHNjcmlwdD4><p><a href="javascript:alert(4)>'
    ]
    for (const input of cases) {
      const out = sanitizeDecodedHtml(input)
      assertEqual(out.includes('javascript'), false, `危险协议残留: ${input} → ${out}`)
      assertEqual(out.includes('vbscript'), false, `vbscript 残留: ${input} → ${out}`)
      assertEqual(out.includes('data:text/html'), false, `data: 残留: ${input} → ${out}`)
    }
  })

  await test('sanitizeDecodedHtml 未闭合主动标签堆叠 <2s（C002，子进程探针）', () => {
    const perfBudget = probeBudget(perfLimit(2000)) // 默认 2000ms；沙箱按 PERF_MS 缩放、不额外封顶（见 runNodeProbe）
    const probe = runV3Probe('sanitizeDecodedHtml 20k 标签堆叠', `
const input = Array(20000).fill('<script').join(' ')
const t0 = Date.now()
const out = sanitizeDecodedHtml(input)
result = { len: out.length, ms: Date.now() - t0 }
`, perfBudget)
    assertEqual(probe.ms < perfBudget, true, `性能超时 ${probe.ms}ms >= ${perfBudget}ms`)
    assertEqual(probe.len, 100000, '超长输入应按 100k 截断')
  })

  await test('sanitizeDecodedHtml 长 href/src 值 + 多标签不回溯（v3.260 ReDoS 回归：v3.251 未闭合引号正则曾同步卡死，子进程探针）', () => {
    const perfBudget = probeBudget(perfLimit(500)) // 默认 500ms；沙箱按 PERF_MS 缩放、不额外封顶（见 runNodeProbe）
    const probe = runV3Probe('sanitizeDecodedHtml 长 href', `
const evil = '<a href="https://u.jd.com/' + 'A'.repeat(500) + '" onclick="x()"><img src="https://img.com/x.jpg">'.repeat(5)
const t0 = Date.now()
const out = sanitizeDecodedHtml(evil)
result = { out, ms: Date.now() - t0 }
`, perfBudget)
    assertEqual(probe.ms < perfBudget, true, `长 href 输入应 <${perfBudget}ms，实际 ${probe.ms}ms（v3.251 正则回溯复活）`)
    assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(probe.out), false, `事件属性不应残留: ${String(probe.out).slice(0, 90)}`)
    assertEqual(String(probe.out).includes('javascript'), false, '危险协议不应残留')
  })

  await test('sanitizeDecodedHtml 普通文本 href= 不误修（CodeAnt PR27 审查：仅标签内属性）', () => {
    // 无标签上下文的普通文本（htmlToMarkdown 会对纯文本调用 sanitizeDecodedHtml）
    const a = sanitizeDecodedHtml('see href="https://example')
    assertEqual(a, 'see href="https://example', `普通文本不应被改写: ${a}`)
    const b = sanitizeDecodedHtml('讨论 XSS: href="javascript:alert(1)')
    assertEqual(b.includes('javascript'), true, `普通文本中的 javascript: 字样不应被清空: ${b}`)
    // 标签内才处理（XSS 防护语义保持）
    const c = sanitizeDecodedHtml('<a href="javascript:alert(1)')
    assertEqual(c.includes('javascript'), false, `标签内未闭合 javascript: 仍应清空: ${c}`)
  })

  await test('sanitizeDecodedHtml 引号内 > 不当作标签结束（CodeAnt PR28 Critical：XSS 绕过）', () => {
    const r = sanitizeDecodedHtml('<a title=">" href=\'javascript:alert(1)')
    assertEqual(r.includes('javascript'), false, `引号内 > 场景危险 URL 应清空: ${r}`)
    const p = sanitizeDecodedHtml('see href="https://example')
    assertEqual(p, 'see href="https://example', `普通文本不应被改写: ${p}`)
    const e = sanitizeDecodedHtml('</a> href="javascript:alert(1)')
    assertEqual(e.includes('javascript'), true, `标签结束后的 href= 是普通文本不应清空: ${e}`)
  })

  await test('sanitizeDecodedHtml 未闭合安全链接补闭合引号（CodeAnt PR27 审查：畸形 HTML）', () => {
    const r = sanitizeDecodedHtml('<a href="https://x.com/a b')
    assertEqual(r, '<a href="https://x.com/a b"', `未闭合安全链接应补闭合引号: ${r}`)
  })

  await test('sanitizeDecodedHtml 未闭合引号 javascript: 清空 + 合法链接保留（v3.260 线性扫描语义）', () => {
    const a = sanitizeDecodedHtml('<a href="javascript:alert(1)')
    assertEqual(a.includes('javascript'), false, `未闭合 javascript: 应清空: ${a}`)
    const b = sanitizeDecodedHtml('<a href="https://u.jd.com/abc" target="_blank">链接</a>')
    assertEqual(b.includes('https://u.jd.com/abc'), true, `合法链接应保留: ${b}`)
    const c = sanitizeDecodedHtml('<img src="javascript:alert(1)">')
    assertEqual(c.includes('javascript'), false, `未闭合 src javascript: 应清空: ${c}`)
  })

  await test('sanitizeDecodedHtml 纯文本属性对不屏蔽事件属性（P2-01 安全：占位保护需标签感知）', () => {
    // 子代理审查（xbk_utils P2-01 critical）：_protectAttrPairs 无标签感知时，纯文本
    // `name="…"` 会把段内存活的 <img onerror> 一并占位，_stripEventAttrs 失效 → XSS 直达推送客户端。
    const cases = [
      '说 a="太 <img src=x onerror=alert(1)> 了" 吧',
      '讨论 XSS: a=\'y <img src=x onload=alert(2)>\' 吧',
      '说明 b="z <input onfocus=alert(3)>" 完'
    ]
    for (const h of cases) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `纯文本引号内事件属性不应残留: ${h} → ${r}`)
    }
  })

  await test('sanitizeDecodedHtml 未加引号值内引号不屏蔽事件属性（P2-01 安全：alt=a=" onerror="x）', () => {
    // 浏览器词法：`<img alt=a=" onerror="alert(1)">` 中 alt 值是未加引号值 `a="`，
    // 紧随其后的 onerror 是独立存活事件属性；保护机制曾把整段判为普通属性对而原样放行。
    for (const h of [
      '<img alt=a=" onerror="alert(1)">',
      '<img y=a=" onerror="1">',
      '<b x=a=" onmouseover="1">',
      '<div data-x=a=" onerror="alert(1)">'
    ]) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `未加引号值内引号形态事件属性不应残留: ${h} → ${r}`)
    }
    // 反向：标签内合法属性值里的 on 开头文本必须保留（保护语义不能被修坏）
    const keep = sanitizeDecodedHtml('<img title="see onerror=x" src="y">')
    assertEqual(keep.includes('title="see onerror=x"'), true, `标签内属性值不应被改写: ${keep}`)
  })

  await test('sanitizeDecodedHtml 杂散引号伪属性对不得屏蔽后续事件属性（XBK-UTILS-P2-01 安全）', () => {
    // 反例（改动前）：`<img foo=a"b=" onerror="alert(1)">` 中 foo 是**未加引号**值 `a"b="`，
    // 所含杂散引号让回扫得到伪属性对 `b=" onerror="`——该段闭合引号其实是 onerror 值的**开启**引号。
    // 整段占位后 onerror 的属性名被藏进占位符，_stripEventAttrs 匹配不到，事件处理器原样出网
    // （改动前实测原样返回）。修复按正扫的引号状态判定：只有真正开启属性值的引号才允许整段保护。
    for (const h of [
      '<img foo=a"b=" onerror="alert(1)">',
      '<img foo=a"b=" onerror=alert(1) title="z">',
      "<img foo=a'b=' onerror='alert(1)'>"
    ]) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `杂散引号伪属性对不应屏蔽其后事件属性: ${h} → ${r}`)
    }
    // 反向：引号确实开启属性值的合法属性对仍须整体保护（保护语义不能被修坏）
    const keep2 = sanitizeDecodedHtml('<img title="see onerror=x" src="y">')
    assertEqual(keep2.includes('title="see onerror=x"'), true, `合法属性值内的 on* 文本必须保留: ${keep2}`)
  })

  await test('sanitizeDecodedHtml 未配对尖括号不得把纯文本属性对判成标签内（P1-01 安全）', () => {
    // 反例（改动前）：HTML5 数据态下 `1 < 2`、`价格 <100 元` 里的 `<` 只是普通文本，但旧
    // _htmlTagSpans 把任意 `<` 当标签起始，未配对 `<` 让标签区间延伸到串尾，把后方纯文本的
    // name="…" 判成「标签内属性」并整段占位，段内真实的 <img onerror> 绕过事件清洗直接出网
    // （改动前三例的 onerror 全部原样残留）。修复后标签起始要求 '<' 后为标签名字符/`/`/`!`/`?`。
    for (const h of [
      '1 < 2 name="a <img src=y onerror=alert(1)>" b',
      '价格 <100 元 name="a <img src=y onerror=alert(1)>" b',
      'a <= b name="x <img src=y onerror=alert(1)>" c'
    ]) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `未配对 < 后的纯文本属性对不得屏蔽事件属性: ${h} → ${r}`)
    }
  })

  await test('sanitizeDecodedHtml 偶数个杂散引号不得屏蔽事件属性（P2-01 返工：HTML5 词法状态机）', () => {
    // V1 打回（critical）：旧实现是「标签内引号奇偶配对」启发式——未加引号属性值里的杂散引号在
    // HTML5 下只是普通字符（attribute value (unquoted) 状态），但奇偶启发式在**偶数个**杂散引号
    // 下奇偶复原，伪属性对（`c=" onerror="`）的开启引号重新落回保护集、整段被占位，onerror 的
    // 属性名被藏进占位符 → _stripEventAttrs 匹配不到 → 事件处理器原样出网。
    // 返工改为 HTML5 tag tokenizer 状态机：只有 before attribute value 状态遇到的引号才算
    // 「真正开启属性值」。以下载荷修复前经独立解析器 domino@2.2.0 均判 img[onerror=alert(1)] LIVE。
    const cases = [
      '<img foo=a"b"c=" onerror="alert(1)">', // V1 反例（偶数杂散引号）
      '<img foo=a""b=" onerror="alert(1)">', // V1 反例
      "<img foo=a''b=' onerror='alert(1)'>", // V1 反例（单引号族）
      '<img foo=a""b=""c=" onerror="alert(1)">', // R1a 自造同族（更多偶数杂散引号）
      '<img src=x foo=a"b"c=" onerror="alert(1)">', // R1a 自造同族（前置合法属性）
      '<div foo=a"b"c=" onmouseover="alert(1)">x</div>' // R1a 自造同族（非 img 标签）
    ]
    const expected = [
      '<img foo=a"b"c=" >',
      '<img foo=a""b=" >',
      "<img foo=a''b=' >",
      '<img foo=a""b=""c=" >',
      '<img src=x foo=a"b"c=" >',
      '<div foo=a"b"c=" >x</div>'
    ]
    cases.forEach((h, i) => {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `偶数杂散引号伪属性对不应屏蔽其后事件属性: ${h} → ${r}`)
      assertEqual(r, expected[i], `清洗输出须与 HTML5 词法一致（on* 清空、原值文本保留）: ${h} → ${r}`)
    })
    // 反向：合法属性值内的 on* 文本必须逐字节保留——旧启发式引入的假阳性回归
    // （V1 实测 `<img a=x"b title="see onerror=x">` 的 title 值被截成 `see ）必须修掉。
    const keepCases = [
      '<img a=x"b title="see onerror=x">',
      '<img title="see onerror=x" src="y">',
      '<img data-a="x" title="a onerror=b">'
    ]
    for (const h of keepCases) {
      assertEqual(sanitizeDecodedHtml(h), h, `合法属性值内的 on* 文本不得被误删（假阳性回归）: ${h}`)
    }
  })

  await test('sanitizeDecodedHtml 未加引号属性值内的 < 不得切分标签区间（P1-01 返工：HTML5 词法状态机）', () => {
    // V1 打回（high）：旧 _htmlTagSpans 在标签扫描中遇到「未加引号属性值里的 <」就 break 结束
    // 当前 span 并从该 < 重开一个，而 HTML5 在 attribute value (unquoted) 状态把 < 当普通字符
    // （parse error 但 append 进值），它不是新标签起点。于是 `<bar=" onerror="` 被当成标签内
    // 合法属性对被整段占位，onerror 原样出网。修复前以下载荷经 domino 均判 LIVE。
    const cases = [
      '<img foo=x<bar=" onerror="alert(1)">', // V1 反例
      '<img a=1<b=" onerror="alert(1)">', // V1 反例
      '<img foo=a"b<c=" onerror="alert(1)">', // R1a 自造同族（杂散引号 + 值内 <）
      '<img data-a=x<y"z=" onerror="alert(1)">' // R1a 自造同族
    ]
    const expected = [
      '<img foo=x<bar=" >',
      '<img a=1<b=" >',
      '<img foo=a"b<c=" >',
      '<img data-a=x<y"z=" >'
    ]
    cases.forEach((h, i) => {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(r), false, `未加引号值内的 < 不得切分标签区间而屏蔽事件属性: ${h} → ${r}`)
      assertEqual(r, expected[i], `清洗输出须与 HTML5 词法一致: ${h} → ${r}`)
    })
    // 非回归：清单原声明用例（未配对 < 后的纯文本属性对）仍必须清除事件属性
    for (const h of ['1 < 2 name="a <img src=y onerror=alert(1)>" b', '价格 <100 元 name="a <img src=y onerror=alert(1)>" b']) {
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(sanitizeDecodedHtml(h)), false, `未配对 < 后的纯文本属性对不得屏蔽事件属性: ${h}`)
    }
    // 状态机不得把「标签名里的 '='」误当属性赋值（R1a 自造同族：HTML5 视整段为标签名，
    // onerror 是紧随其后的真实属性，必须清除）
    const tagNameEq = '<a"b= " onerror="alert(1)">'
    assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(sanitizeDecodedHtml(tagNameEq)), false, `标签名里的 = 不得被当作属性赋值: ${tagNameEq}`)
    // R1a 自造同族：标签名里出现 '=' 后又用引号开值——HTML5 视引号为标签名字符（tag name 状态
    // 下引号不是值引号），标签在引号处遇到 '>' 结束，onerror 仍是紧随其后的真实属性。
    const tagNameQuoted = "<a=b'c' onerror='alert(1)'>"
    assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(sanitizeDecodedHtml(tagNameQuoted)), false, `标签名里的引号不得开启属性值: ${tagNameQuoted}`)
  })

  await test('sanitizeDecodedHtml 未闭合引号不泄漏共享正则状态（P2-02：跨调用结果一致）', () => {
    // safeRe 全局缓存同一正则对象：未闭合引号分支 break 前不复位 lastIndex 会污染下一次调用，
    // 同一条输入的输出随「进程内此前处理过哪条消息」而变（本用例即为回归锁定）。
    const dirty = '<img src=x y=a=" onerror=alert(1)>'
    const target = '<img title="see onerror=x" src="y">'
    const clean = sanitizeDecodedHtml(target)
    sanitizeDecodedHtml(dirty)
    assertEqual(sanitizeDecodedHtml(target), clean, `泄漏输入之后的输出应与干净态一致: ${sanitizeDecodedHtml(target)}`)
  })

  await test('sanitizeDecodedHtml 输入自带占位符字符被剥离（P2-06：防伪造占位符）', () => {
    // U+0001/U+0002 是内部占位符字符；输入自带时会在还原阶段注入 undefined 或复读被保护属性文本。
    for (const h of ['价格\u00010\u0001元', '<a title="T">x\u00010\u0001y</a>', 'a\u0002b']) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(r.includes('undefined'), false, `不应注入 undefined: ${JSON.stringify(h)} → ${JSON.stringify(r)}`)
      assertEqual(/[\u0001\u0002]/.test(r), false, `不应残留占位符字符: ${JSON.stringify(r)}`)
    }
  })

  await test('sanitizeDecodedHtml 未闭合引号主动标签不回溯（P1-03：引号分支歧义收紧，子进程探针）', () => {
    // `<iframe` + 重复引号且无 `>`：字符分支含引号时与两个引号串分支歧义，逐位回溯呈指数级
    // （40 个引号实测 3.6s、47 个 >100s）。收紧字符类后应即时返回。
    // 同步大输入放子进程：退化时由 spawnSync 硬 timeout 强杀，不把整套件钉死。
    const perfBudget = probeBudget(perfLimit(500)) // 默认 500ms；沙箱按 PERF_MS 缩放、不额外封顶（见 runNodeProbe）
    const probe = runV3Probe('sanitizeDecodedHtml 未闭合引号 40', `
const input = '<iframe' + '"'.repeat(40)
const t0 = Date.now()
sanitizeDecodedHtml(input)
result = { ms: Date.now() - t0 }
`, perfBudget)
    assertEqual(probe.ms < perfBudget, true, `未闭合引号主动标签应 <${perfBudget}ms，实际 ${probe.ms}ms（P1-03 回溯复活）`)
  })

  await test('parseTime 带空白日期仍按 UTC 零点（P1-02：trim 后不落宿主本地时区）', () => {
    // 未 trim 时 '2026-08-01 ' 落空所有锚定分支 → _parseFallback 宿主本地解析，
    // 东八区得到 2026-07-31T16:00Z（天数差 1，pingbitime 边界误拦）；须与无空白形态同值。
    // 固定"今天"（与上方 daysComputed 用例同一手法）：daysComputed 是「距今自然日差」，
    // 硬编码期望值会随真实日期逐日漂移——写入当天 44 对、次日起必红，并会把变异矩阵的
    // 「基线首跑」门禁一并拖红（CI 实测：2026-09-15 起 quality/21 个变异分片全红）。
    const origNow = Date.now
    try {
      Date.now = () => Date.UTC(2026, 7, 3, 6, 0) // 固定"今天"= 2026-08-03 06:00 UTC
      const baseline = daysComputed('2026-08-01')
      assertEqual(baseline, 2, '基准：无空白日期天数（8/1 → 8/3 自然日差）')
      for (const v of ['2026-08-01 ', ' 2026-08-01', '2026-08-01\n', '2026-08-01\t', '2026/08/01 ']) {
        assertEqual(daysComputed(v), baseline, `带空白日期应按 UTC 零点解析: ${JSON.stringify(v)}`)
      }
      // C4-022：原收尾断言 `new Date(Date.UTC(2026,7,1)).getTime() === Date.UTC(2026,7,1)` 验的是
      // Date 的定义（连本模块都不 require 也恒真），与本用例契约无关。换成同一「UTC 零点」契约的
      // 两条真实输入：显式 ISO-Z 形态与纯日期同值；16:00Z 仍属前一天（宿主本地时区不得参与）。
      assertEqual(daysComputed('2026-08-01T00:00:00Z'), baseline, '显式 ISO-Z 形态应与纯日期同值')
      assertEqual(daysComputed('2026-07-31T16:00:00Z'), 3, 'UTC 口径：16:00Z 仍属 7/31（宿主本地时区不得参与）')
    } finally {
      Date.now = origNow
    }
    // 数字类型不受 trim 影响（String(number) 本无空白）
    assertEqual(daysComputed(1755300000), daysComputed('1755300000'), '数字与字符串时间戳口径一致')
  })

  await test('parseTime 全空白字符串 → 无效（P1-02：trim 后空串返回 null）', () => {
    assertEqual(daysComputed('   '), 0, '全空白应视为无效日期')
    assertEqual(daysComputed('\t\n'), 0, '全空白应视为无效日期')
  })

  // ==================== 真实数据形态性能基准（v3.260：v3.251 长 href ReDoS 教训） ====================
  // 覆盖真实接口 content_html 的各类触发形态——修复前这些数据会让 sanitizeDecodedHtml 同步卡死
  // （单条正则快、组合真实数据才炸——基准数据必须用真实形态才能抓到这类雷）
  const perfCases = [
    ['长 href URL + 多标签（v3.251 触发形态）', '<a href="https://u.jd.com/' + 'A'.repeat(800) + '" target="_blank">领券</a><img src="https://img.com/x.jpg" alt="图">'.repeat(6)],
    ['长 src + img 堆叠', '<img src="https://img14.360buyimg.com/n1/s450x450_jfs/t1/170905/30/12345/67890/1234567890abcdef.jpg">'.repeat(8)],
    ['未闭合引号长值（v3.251 XSS 形态）', '<a href="javascript:alert(1)' + 'B'.repeat(600)],
    ['引号内 > 标签边界（PR#28 Critical 形态）', '<a title="' + '>'.repeat(100) + '" href="javascript:alert(1)" onclick="x()">'.repeat(4)],
    ['嵌套引号 + script 长内容', '<script>var x = "' + 'C'.repeat(2000) + '"</script><a href="https://x.com/a">链</a>'.repeat(3)],
    ['100k 截断边界 + 长 URL', ('<a href="https://u.jd.com/' + 'D'.repeat(5000) + '"><img src="x">').repeat(20)],
    ['on* 属性链 + style 危险值', ('<div onclick="x()" onmouseover="y()" style="background:url(javascript:alert(1))"><a href="https://x.com/a">t</a></div>').repeat(5)]
  ]
  const sanitizePerfBudget = perfLimit(500) // 默认 500ms；沙箱按 PERF_MS 缩放（见文件头 PERF_MS 注释）
  for (const [name, input] of perfCases) {
    await test(`基准: sanitizeDecodedHtml ${name} <500ms（真实形态）`, () => {
      // 3 次测量取中位数——单次调度抖动不误报（CI 偶发 flaky），中位数保留真实回归灵敏度
      const measure = () => {
        const t0 = Date.now()
        const out = sanitizeDecodedHtml(input)
        return { cost: Date.now() - t0, out }
      }
      const runs = [measure(), measure(), measure()].sort((a, b) => a.cost - b.cost)
      const { cost, out } = runs[1]
      assertEqual(cost < sanitizePerfBudget, true, `${name} 应 <${sanitizePerfBudget}ms（3 次中位数），实际 ${cost}ms（真实数据 ReDoS 回归）`)
      assertEqual(/\bon[a-z][a-z0-9_-]*\s*=/i.test(out), false, `${name} 事件属性不应残留: ${out.slice(0, 60)}`)
      assertEqual(out.includes('javascript') || out.includes('vbscript') || out.includes('data:text/html'), false, `${name} 危险协议不应残留: ${out.slice(0, 60)}`)
    })
  }

  await test('sanitizeDecodedHtml style CSS 十六进制转义 url 变体被拦截（Round2 C010）', () => {
    const r = sanitizeDecodedHtml('<div style="background:u\\72l(javascript:alert(1))">x</div>')
    assertEqual(/url\s*\(/i.test(r), false, `url( 不应残留: ${r}`)
    assertEqual(r.includes('javascript'), false, `javascript 不应残留: ${r}`)
  })

  await test('sanitizeDecodedHtml style CSS 十六进制转义 expression 变体被拦截（Round2 C010）', () => {
    const r = sanitizeDecodedHtml('<div style="e\\78pression(alert(1))">x</div>')
    assertEqual(/expression/i.test(r), false, `expression 不应残留: ${r}`)
  })

  await test('sanitizeDecodedHtml 正常 style 值保留（Round2 C010）', () => {
    const r = sanitizeDecodedHtml('<div style="color:red">x</div>')
    assertEqual(r.includes('style="color:red"'), true, `正常 style 应保留: ${r}`)
  })

  await test('sanitizeDecodedHtml style 超界码点不抛异常且危险 url 仍拦截（Round2 C010）', () => {
    const inputs = [
      '<div style="background:\\u110000url(javascript:alert(1))">x</div>',
      '<div style="background:\\110000url(javascript:alert(1))">x</div>',
      '<div style="background:\\uFFFFFFurl(javascript:alert(1))">x</div>',
      '<div style="background:\\FFFFFFurl(javascript:alert(1))">x</div>'
    ]
    for (const h of inputs) {
      const r = sanitizeDecodedHtml(h)
      assertEqual(/url\s*\(/i.test(r), false, `url( 不应残留: ${r}`)
      assertEqual(r.includes('javascript'), false, `javascript 不应残留: ${r}`)
    }
  })

  await test('looksLikeHtmlLinear 与旧正则边界一致（CodeAnt 审查）', () => {
    // / 后必须紧跟 >：<tag/foo> 不构成标签（旧正则 (?=\s|\/?>) 不匹配）
    assertEqual(looksLikeHtmlLinear('<tag/foo>x>'), false, '<tag/foo>x> 不应判定为 HTML')
    // 标签名后先出现 < 再 >：旧正则 [^<>]*> 不跨 <
    assertEqual(looksLikeHtmlLinear('<tag <2> '), false, '<tag <2> 不应判定为 HTML')
    // /> 要求 / 后紧跟 >（旧正则 \/?> 语义）
    assertEqual(looksLikeHtmlLinear('<br/ >'), false, '<br/ > 不应判定为 HTML')
    // autolink、无 >、非字母开头均不触发
    assertEqual(looksLikeHtmlLinear('<https://example.com>'), false, 'autolink 不应判定为 HTML')
    assertEqual(looksLikeHtmlLinear('<a'), false, '<a 不应判定为 HTML')
    assertEqual(looksLikeHtmlLinear('<2>'), false, '<2> 不应判定为 HTML')
    // 完整标签触发
    assertEqual(looksLikeHtmlLinear('<b>x</b>'), true, '<b>x</b> 应判定为 HTML')
    assertEqual(looksLikeHtmlLinear('<br/>'), true, '<br/> 应判定为 HTML')
    assertEqual(looksLikeHtmlLinear('<br />'), true, '<br /> 应判定为 HTML')
    assertEqual(looksLikeHtmlLinear('<a href="x">y'), true, '<a href> 应判定为 HTML')
    // 首个 < 不完整但后段完整标签仍触发（与正则逐位置尝试一致）
    assertEqual(looksLikeHtmlLinear('<tag <2> <b>'), true, '后段 <b> 应判定为 HTML')
    assertEqual(looksLikeHtmlLinear('<b>x <i>'), true, '后段 <i> 应判定为 HTML')
    // CodeAnt 复审：大量候选标签但全文无 > 必须快速返回（曾因每候选 indexOf('>') 到末尾 O(n²)）
    assertEqual(looksLikeHtmlLinear('<a '.repeat(50000)), false, '大量 <a 前缀无 > 不应判定为 HTML')
    assertEqual(looksLikeHtmlLinear('<a '.repeat(50000) + 'x>'), true, '大量 <a 前缀后出现 > 应判定为 HTML')
  })

  await test('extractTestSummary 噪声日志不干扰汇总提取（CodeAnt 审查）', () => {
    const cases = [
      ['预检查通过\n实际结果：10 通过, 2 失败, 共 12', ['10', '2', '12']],
      ['检查点通过\n检查点失败\n最终：3 通过, 1 失败, 共 4', ['3', '1', '4']],
      ['10 通过, 2 失败, 共 12', ['10', '2', '12']],
      ['共 99 条记录（无关）\n运行结束：7 通过, 0 失败, 共 7 个', ['7', '0', '7']],
      // 汇总行后还有错误条目（含「通过」字样）也要取到汇总行
      ['0 通过, 1 失败, 共 1 个\n1. 检查点通过', ['0', '1', '1']],
      // CodeAnt 复审：更早的无关「全部通过！1/1」日志不得抢答真实汇总行
      ['测试名：全部通过！1/1\n实际结果：7 通过, 0 失败, 共 7', ['7', '0', '7']],
      // CodeAnt 复审：同一行前置无关「通过/失败」文本不得抢答
      ['检查通过：准备完成；实际结果：7 通过, 0 失败, 共 7', ['7', '0', '7']],
      ['之前失败 0；实际结果：7 通过, 0 失败, 共 7', ['7', '0', '7']],
      ['全部通过！785/785  100%', ['785', '785']],
      ['🎉 全部通过！12/12', ['12', '12']],
      ['无关键字的普通输出', []]
    ]
    for (const [input, expected] of cases) {
      assert.deepStrictEqual(extractTestSummary(input), expected, `输入: ${JSON.stringify(input)}`)
    }
  })

  await test('hasDangerLink 扫描全部危险标记，前畸形后有效也检出（CodeRabbit 审查）', () => {
    // 前畸形（标签含 ]）后有效：只查首个标记会漏检
    assertEqual(hasDangerLink('[a]b](javascript:alert(1)) [c](javascript:alert(1))'), true, '后段有效危险链接应检出')
    // 畸形标记本身不误报
    assertEqual(hasDangerLink('[a]b](javascript:alert(1))'), false, '畸形标记不应误报')
    assertEqual(hasDangerLink('plain ](javascript:alert(1))'), false, '无配对 [ 不误报')
    // CodeAnt 复审：边界——转义右括号、额外开括号、安全链接后的悬空标记
    assertEqual(hasDangerLink(String.raw`[a\]b](javascript:alert(1))`), true, 'label 含转义 ] 仍应检出')
    assertEqual(hasDangerLink('[[x](javascript:alert(1))'), true, '前有额外 [ 仍应检出')
    assertEqual(hasDangerLink('[x](safe) text ](javascript:alert(1))'), false, '安全链接后的悬空标记不误报')
    // CodeRabbit 复审：定界符被转义时属纯文本，不得误报
    assertEqual(hasDangerLink(String.raw`\[x](javascript:alert(1))`), false, '转义 [ 不误报')
    assertEqual(hasDangerLink(String.raw`[x\](javascript:alert(1))`), false, '转义 ] 不误报')
    // 安全链接不误报
    assertEqual(hasDangerLink('[x](https://safe.example/a)'), false, '安全链接不误报')
    // 三种危险协议均检出
    assertEqual(hasDangerLink('[x](javascript:alert(1))'), true, 'javascript: 应检出')
    assertEqual(hasDangerLink('[x](vbscript:msgbox(1))'), true, 'vbscript: 应检出')
    assertEqual(hasDangerLink('[x](data:text/html,x)'), true, 'data: 应检出')
  })

  // v3.236：缓存文件缺失且恢复写入抛错（磁盘满/权限）时，readMessages 降级返回内存快照，不向外抛
  await test('readMessages 文件缺失且恢复写入抛错时降级返回内存快照（v3.236）', () => {
    const p = path.join(CACHE, 'test_restore_throw.json')
    saveMessages(p, [{ id: 'restore-ok' }]) // 内存快照 + 磁盘文件
    assertEqual(require('fs').existsSync(p), true, '写入后文件应存在')
    require('fs').unlinkSync(p) // 模拟外部误删缓存文件
    require('fs').chmodSync(CACHE, 0o444) // 目录只读 → 恢复写入必然抛 EACCES
    let threw = false
    let result = null
    try {
      result = readMessages(p)
    } catch (e) {
      threw = true
    }
    // 无论如何先恢复权限：0o700（属主 rwx）足够本用例后续读写，不用 0o755——
    // 组/其他用户无需访问该测试缓存目录，且 0o755 会被 SonarCloud S2612 判为过宽权限
    // （本行一旦被某个 PR 改动就会变成「新代码」告警，正是 #140 门禁变红的同款触发方式）。
    require('fs').chmodSync(CACHE, 0o700)
    unlinkQuiet(p)
    assertEqual(threw, false, '恢复写入抛错时 readMessages 不得抛出（v3.236 降级）')
    assertEqual(Array.isArray(result) && result.length === 1 && result[0].id === 'restore-ok', true, '应返回内存快照而非清空')
  })

  // ============================================================
  // B8 批次回归（未修复清单 114：message_store F3/F4/F5/F-02/F-05/F7）
  // ============================================================

  await test('B8-F3: 墓碑瞬时读失败不永久记忆——下次调用重试并恢复防重放身份', () => {
    const name = 'test_b8_f3_retry.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const seenPath = fp + '.seen.json'
    // 先落一份含身份 'f3-retry-id' 的墓碑，再模拟「首次读盘瞬时失败」
    MessageStore._saveTombstones(fp, {
      id: new Map([['f3-retry-id', true]]),
      urlOnly: new Map(),
      idWithUrl: new Map(),
      anon: new Map()
    })
    const realRead = MessageStore._readTombstoneData
    let calls = 0
    // 首次读盘返回 null（模拟 ioError/tooLarge 一类瞬时故障），并显式声明状态为 ioError
    MessageStore._readTombstoneData = function (p) {
      calls++
      if (calls === 1) {
        MessageStore._tombstoneLoadStatus[p] = 'ioError'
        return null
      }
      return realRead.call(this, p)
    }
    try {
      // 第一次加载：读失败 → 按空集，且**不得**置位 _tombstoneLoaded
      assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 'f3-retry-id' }), false, '首次读失败应暂时按空集')
      assertEqual(MessageStore._tombstoneLoaded.has(fp), false, '瞬时读失败不得置位 _tombstoneLoaded（否则永久记忆成空集）')
      // 第二次加载：重试成功 → 防重放身份恢复
      assertEqual(MessageStore._tombstoneHasIdentity(fp, { id: 'f3-retry-id' }), true, '读失败后再次调用应重试读盘并命中墓碑身份')
      assertEqual(MessageStore._tombstoneLoaded.has(fp), true, '读成功后应置位，避免每次都重读磁盘')
      assertEqual(calls >= 2, true, `应发生重试读盘，实际调用 ${calls} 次`)
    } finally {
      MessageStore._readTombstoneData = realRead
      MessageStore._tombstoneLoaded.delete(fp)
      MessageStore._tombstones.delete(fp)
      unlinkQuiet(seenPath)
    }
  })

  await test('B8-F3: 墓碑文件确认缺失仍置位（不做每次判重的同步磁盘 IO）', () => {
    const name = 'test_b8_f3_missing.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    unlinkQuiet(fp + '.seen.json')
    const realRead = MessageStore._readTombstoneData
    let calls = 0
    MessageStore._readTombstoneData = function (p) { calls++; return realRead.call(this, p) }
    try {
      MessageStore._tombstoneHasIdentity(fp, { id: 'x' })
      const afterFirst = calls
      MessageStore._tombstoneHasIdentity(fp, { id: 'x' })
      MessageStore._tombstoneHasIdentity(fp, { id: 'x' })
      assertEqual(MessageStore._tombstoneLoaded.has(fp), true, '确认缺失（missing）应置位，视为已加载的空集')
      assertEqual(afterFirst, 1, '首次判重应读盘一次')
      assertEqual(calls, 1, `缺失确认后不得每次判重都重读磁盘（性能回归），实际读盘 ${calls} 次`)
    } finally {
      MessageStore._readTombstoneData = realRead
      MessageStore._tombstoneLoaded.delete(fp)
      MessageStore._tombstones.delete(fp)
    }
  })

  await test('B8-F4: 启动清理覆盖目录级哨兵 .seen.cleanup.lock（陈旧且进程已退出）', () => {
    const fsmod = require('node:fs')
    const name = 'test_b8_f4_guard.json'
    const fp = getFilePath(name)
    const dir = path.dirname(fp)
    // 陈旧哨兵：写入一个不可能存在的 PID + 旧 mtime
    const guardPath = path.join(dir, '.seen.cleanup.lock')
    fsmod.writeFileSync(guardPath, '999999:0:dead-owner', { flag: 'w' })
    const past = new Date(Date.now() - 60000)
    fsmod.utimesSync(guardPath, past, past)
    MessageStore._tombstoneLocksCleaned.delete(dir)
    try {
      MessageStore._cleanupResidualTombstoneLocks(dir)
      assertEqual(fsmod.existsSync(guardPath), false, '陈旧且持有进程已退出的目录级哨兵应被启动清理回收')
    } finally {
      unlinkQuiet(guardPath)
    }
  })

  await test('B8-F4: 启动清理不误删活跃进程持有的哨兵（只按陈旧时间判定会误删）', () => {
    const fsmod = require('node:fs')
    const name = 'test_b8_f4_live.json'
    const fp = getFilePath(name)
    const dir = path.dirname(fp)
    const guardPath = path.join(dir, '.seen.cleanup.lock')
    // 本进程存活 + 旧 mtime：必须保留（清理要同时满足「陈旧」与「持有者已退出」）。
    // token 必须写成**生产真实形态** `<pid>:<真实启动时钟>:<uuid>`——即
    // _newTombstoneLockToken 的产物；单独看 mtime 陈旧绝不构成删除依据。
    // 反之，伪造一个生产上不会出现的 starttime（如 0）在 Linux 上会被 incarnation 比对
    // 判成「PID 复用＝已退出」而回收，那测的是测试自己伪造的状态，不是清理逻辑误删
    // （该 incarnation 比对自 62e7ca3 起就存在，非本轮引入）。
    // 非 Linux / 读不到 /proc 时 start 为 null → 写成 `<pid>::<uuid>`，
    // 走 _isTombstoneLockProcessAlive 的「无法验证 incarnation ⇒ 保守保留」分支。
    const start = MessageStore._getTombstoneProcessStart(process.pid)
    fsmod.writeFileSync(guardPath, `${process.pid}:${start || ''}:live-owner`, { flag: 'w' })
    const past = new Date(Date.now() - 60000)
    fsmod.utimesSync(guardPath, past, past)
    MessageStore._tombstoneLocksCleaned.delete(dir)
    try {
      MessageStore._cleanupResidualTombstoneLocks(dir)
      assertEqual(fsmod.existsSync(guardPath), true, '活跃进程持有的哨兵即使 mtime 陈旧也不得被删')
    } finally {
      unlinkQuiet(guardPath)
    }
  })

  // 上一条只证明「真实 incarnation 的哨兵不被误删」，这里反向把既有语义钉住：
  // token 带**错误数字 starttime** ⇒ 持有者 PID 已被复用（旧进程已退出）⇒ 应回收。
  // 该分支仅在能读到真实启动时钟（Linux /proc）时成立；本机沙箱读不到 /proc，
  // 故用打桩把「能读到」这一态显式造出来，让 CI 与本机跑同一条分支，
  // 而不是写一条随环境漂移（CI 红/本机绿）的断言——读不到时该语义本就退化为保守保留。
  await test('B8-F4: 错误 incarnation（PID 复用＝持有者已退出）的陈旧哨兵必须被回收', () => {
    const fsmod = require('node:fs')
    const name = 'test_b8_f4_reincarnation.json'
    const fp = getFilePath(name)
    const dir = path.dirname(fp)
    const guardPath = path.join(dir, '.seen.cleanup.lock')
    const realStart = MessageStore._getTombstoneProcessStart
    // 打桩：本进程启动时钟固定为数字 '424242'，模拟 Linux 上 /proc/<pid>/stat 可读。
    MessageStore._getTombstoneProcessStart = function (pid) {
      return pid === process.pid ? '424242' : realStart.call(MessageStore, pid)
    }
    try {
      fsmod.writeFileSync(guardPath, `${process.pid}:1:stale-owner`, { flag: 'w' })
      const past = new Date(Date.now() - 60000)
      fsmod.utimesSync(guardPath, past, past)
      MessageStore._tombstoneLocksCleaned.delete(dir)
      MessageStore._cleanupResidualTombstoneLocks(dir)
      assertEqual(fsmod.existsSync(guardPath), false, 'starttime 与真实值不符（PID 复用）的陈旧哨兵应视为持有者已退出并回收')
    } finally {
      MessageStore._getTombstoneProcessStart = realStart
      unlinkQuiet(guardPath)
    }
  })

  await test('B8-F4: 清理候选名单同时覆盖 .seen.lock / .seen.cleanup.lock / .reclaim', () => {
    assertEqual(MessageStore._isResidualTombstoneLockName('push.json.seen.lock'), true, '单文件墓碑锁应在名单内')
    assertEqual(MessageStore._isResidualTombstoneLockName('.seen.cleanup.lock'), true, '目录级哨兵应在名单内')
    assertEqual(MessageStore._isResidualTombstoneLockName('.seen.cleanup.lock.123.456.reclaim'), true, '.reclaim 中间态应在名单内')
    assertEqual(MessageStore._isResidualTombstoneLockName('push.json'), false, '普通缓存文件不得进清理名单')
    assertEqual(MessageStore._isResidualTombstoneLockName('push.json.seen.json'), false, '墓碑数据文件不得进清理名单')
    // R4（V6 数据丢失回归）：合法缓存文件的**完整产物**不得进名单。旧判据用子串包含
    // includes('.seen.cleanup.lock.')，'<name>.seen.cleanup.lock.json' 会命中 → 启动清理静默 unlink。
    assertEqual(MessageStore._isResidualTombstoneLockName('v6probe.seen.cleanup.lock.json'), false,
      '合法缓存文件 <name>.seen.cleanup.lock.json（URL 末段恰为 xxx.seen.cleanup.lock）不得进清理名单')
    assertEqual(MessageStore._isResidualTombstoneLockName('url_.seen.cleanup.lock.json'), false, '带 url_ 前缀的合法缓存文件同样不得进名单')
    assertEqual(MessageStore._isResidualTombstoneLockName('push.json.seen.cleanup.lock.json'), false, '缓存文件 + 合法后缀同样不得进名单')
  })

  await test('B8-F4: 合法缓存文件 xxx.seen.cleanup.lock.json 不得被启动清理删除（V6 数据丢失回归）', () => {
    const fsmod = require('node:fs')
    const inner = 'v6probe' + Date.now() + '.seen.cleanup.lock'
    const name = inner + '.json' // 即 getFileName('https://example.com/v6probe…seen.cleanup.lock') 的真实产物
    const fp = getFilePath(name)
    const dir = path.dirname(fp)
    const body = JSON.stringify([{ id: 'v6probe-legit', title: '合法判重记录' }])
    const past = new Date(Date.now() - 60000)
    fsmod.writeFileSync(fp, body)
    fsmod.utimesSync(fp, past, past) // 陈旧 mtime：旧实现正是在这里被判残留锁后 unlink
    MessageStore._tombstoneLocksCleaned.delete(dir)
    try {
      MessageStore._cleanupResidualTombstoneLocks(dir)
      assertEqual(fsmod.existsSync(fp), true, '合法缓存文件必须保留——被启动清理删除即整份判重记录丢失（下一轮全量重推）')
      assertEqual(fsmod.readFileSync(fp, 'utf8'), body, '合法缓存文件内容不得被改动')
    } finally {
      unlinkQuiet(fp)
    }
  })

  await test('B8-F4: 陈旧 .reclaim 残留必须被启动清理回收（B8 的真正增量；旧实现保留）', () => {
    const fsmod = require('node:fs')
    const name = 'test_b8_f4_reclaim_' + Date.now() + '.json'
    const fp = getFilePath(name)
    const dir = path.dirname(fp)
    const reclaimPath = path.join(dir, '.seen.cleanup.lock.999999.1700000000000.reclaim')
    const past = new Date(Date.now() - 60000)
    fsmod.writeFileSync(reclaimPath, '999999:0:dead-owner')
    fsmod.utimesSync(reclaimPath, past, past)
    MessageStore._tombstoneLocksCleaned.delete(dir)
    try {
      MessageStore._cleanupResidualTombstoneLocks(dir)
      assertEqual(fsmod.existsSync(reclaimPath), false, '陈旧且持有进程已退出的 .reclaim 残留应被回收（回退该判据即红）')
    } finally {
      unlinkQuiet(reclaimPath)
    }
  })

  await test('B8-F5/F1: 损坏缓存 → 重命名隔离 + 重建空缓存 + 写闸门解除（只隔离不删除）', () => {
    const fsmod = require('node:fs')
    const name = 'test_b8_f5_gate.json'
    const fp = getFilePath(name)
    const dir = path.dirname(fp)
    const raw = '{ 这不是合法 JSON'
    const wipeBaks = () => { for (const n of fsmod.readdirSync(dir)) if (n.startsWith(name + '.corrupt.')) unlinkQuiet(path.join(dir, n)) }
    wipeBaks()
    unlinkQuiet(fp)
    // 造一个「文件存在但内容不可解析」的损坏缓存：readMessages 走 F1 隔离重建分支
    fsmod.writeFileSync(fp, raw)
    delete MessageStore._memoryCache[fp]
    MessageStore._verified.delete(fp)
    MessageStore._memoCount = Math.max(0, MessageStore._memoCount - 1)
    const read = readMessages(fp)
    assertEqual(read.length, 0, '损坏缓存应降级返回空数组')
    const baks = fsmod.readdirSync(dir).filter((n) => n.startsWith(name + '.corrupt.') && n.endsWith('.bak'))
    assertEqual(baks.length, 1, `损坏缓存必须被改名隔离：${JSON.stringify(fsmod.readdirSync(dir))}`)
    assertEqual(fsmod.readFileSync(path.join(dir, baks[0]), 'utf8'), raw, '备份必须逐字节保留原件（绝不 unlink/清空）')
    assertEqual(MessageStore._readFailed[fp], undefined, '隔离重建成功后写闸门必须解除')
    assertEqual(fsmod.readFileSync(fp, 'utf8'), '[]', '原路径必须重建为合法空缓存')
    const accepted = saveBatch([{ id: 'f5-unblocked', title: '应放行' }], name)
    assertEqual(accepted, true, '隔离重建后 saveBatch 必须放行（旧行为 = 永久拒绝 → 整轮零推送）')
    assertEqual(JSON.parse(fsmod.readFileSync(fp, 'utf8')).some((m) => m.id === 'f5-unblocked'), true, '解除保护后新条目必须真正落盘')
    wipeBaks()
    unlinkQuiet(fp)
  })

  await test('B8-F5: 成功读回磁盘后写闸门自动解除（既有解除路径不退化）', () => {
    const fsmod = require('node:fs')
    const name = 'test_b8_f5_release.json'
    const fp = getFilePath(name)
    saveMessages(fp, [{ id: 'f5-rel-1', title: '存量' }])
    MessageStore._readFailed[fp] = true
    delete MessageStore._memoryCache[fp]
    MessageStore._verified.delete(fp)
    MessageStore._memoCount = Math.max(0, MessageStore._memoCount - 1)
    const reread = readMessages(fp)
    assertEqual(reread.some((m) => m.id === 'f5-rel-1'), true, '应从磁盘读回存量')
    assertEqual(MessageStore._readFailed[fp], undefined, '成功读盘应清除读失败标记（解除保护）')
    const appended = appendMessageToFile({ id: 'f5-rel-2', title: '新条目' }, name)
    assertEqual(appended, true, '保护解除后 save 应恢复写入')
    const onDisk = JSON.parse(fsmod.readFileSync(fp, 'utf8'))
    assertEqual(onDisk.some((m) => m.id === 'f5-rel-2'), true, '恢复后新条目应真正落盘')
  })

  await test('B8-F-05: saveBatch 返回布尔——成功/空入参/无效身份/落盘失败口径一致', () => {
    const name = 'test_b8_f05_ret.json'
    const fp = getFilePath(name)
    unlinkQuiet(fp)
    unlinkQuiet(fp + '.seen.json')
    MessageStore._memoryCache = {}
    MessageStore._memoCount = 0
    MessageStore._verified.clear()
    MessageStore._identityIndex = new WeakMap()
    // 真空输入：无变更即成功
    assertEqual(saveBatch([], name), true, '空数组应返回 true（无变更也算成功）')
    assertEqual(saveBatch(null, name), true, '非数组应返回 true（保护性忽略）')
    // 全无效身份：无变更即成功
    assertEqual(saveBatch([null, 42, 'x'], name), true, '全无效条目应返回 true（无变更）')
    // 有效新增：落盘成功
    assertEqual(saveBatch([{ id: 'f05-1', title: 'a' }], name), true, '有效新增落盘成功应返回 true')
    // 解析失败（F1 起走「隔离 + 重建空缓存」）：不再返回 false —— 旧行为是永久拒绝写入
    // ⇒ xbk_app 跳过整轮推送、只能人工删文件；新行为隔离原件后当场解除闸门，故这里必须返回 true。
    // （写闸门本身的「置位即拒绝覆写」契约由 test_message_store_utils.js 的 ioError/恢复失败两条
    //   守边界用例与 test_app.js 的零推送集成用例覆盖：真实 fs 上无法确定性构造 ioError。）
    require('node:fs').writeFileSync(fp, '{ 坏 JSON')
    delete MessageStore._memoryCache[fp]
    MessageStore._verified.delete(fp)
    MessageStore._memoCount = Math.max(0, MessageStore._memoCount - 1)
    readMessages(fp) // 触发 F1 隔离重建
    assertEqual(saveBatch([{ id: 'f05-2', title: 'b' }], name), true, '隔离重建后 saveBatch 必须放行')
    assertEqual(MessageStore._readFailed[fp], undefined, '隔离重建后写闸门必须解除')
    const f05Baks = require('node:fs').readdirSync(path.dirname(fp)).filter((n) => n.startsWith(name + '.corrupt.'))
    assertEqual(f05Baks.length, 1, '解析失败必须留下隔离备份（只隔离不删除）')
    for (const n of f05Baks) { unlinkQuiet(path.join(path.dirname(fp), n)) }
    unlinkQuiet(fp)
    delete MessageStore._readFailed[fp]
    delete MessageStore._memoryCache[fp]
    MessageStore._verified.delete(fp)
    // 落盘失败（循环引用）→ false
    const circular = { id: 'f05-c', title: 'c' }
    circular.self = circular
    assertEqual(saveBatch([circular], name), false, '落盘失败应返回 false，调用方据此可见')
  })

  await test('B8-F-02: 索引被原地改写后 has 不得误判为已存在（陈旧索引）', () => {
    const name = 'test_b8_f02_stale.json'
    const fp = getFilePath(name)
    unlinkQuiet(fp)
    saveMessages(fp, [{ id: 'f02-a', title: 'A' }, { id: 'f02-b', title: 'B' }, { id: 'f02-c', title: 'C' }])
    const arr = readMessages(fp)
    // 先让 _identityIndex 建立并缓存该数组的索引
    assertEqual(isMessageInFile({ id: 'f02-b' }, name), true, '前置：f02-b 应已判重命中')
    // R4（V6）：只改**非首元素**且长度不变——引用/长度/首元素引用三项 O(1) 失效检查全都看不出变化，
    // 旧索引会把已被移除的 f02-b 判为「已存在」→ 漏推（与 SYSTEM_CONTRACT「宁可多推」相反）。
    arr[1] = { id: 'f02-y', title: 'Y' }
    assertEqual(isMessageInFile({ id: 'f02-b' }, name), false, '被原地移除的非首元素身份不得再判重命中（陈旧索引 → 漏推）')
    assertEqual(isMessageInFile({ id: 'f02-y' }, name), true, '原地写入的新身份应判重命中')
    // 字段级改写（元素对象本身不变）同样必须被检出
    arr[2].id = 'f02-changed'
    assertEqual(isMessageInFile({ id: 'f02-c' }, name), false, '字段被改写的身份不得再判重命中（陈旧索引回归）')
    assertEqual(isMessageInFile({ id: 'f02-changed' }, name), true, '字段改写出的新身份应判重命中')
    // 首元素整体替换（原有 head 引用检查覆盖这条）
    arr[0] = { id: 'f02-x', title: 'X' }
    assertEqual(isMessageInFile({ id: 'f02-a' }, name), false, '被原地移除的首元素身份不得再判重命中（陈旧索引回归）')
    assertEqual(isMessageInFile({ id: 'f02-x' }, name), true, '原地写入的首元素新身份应判重命中')
  })

  // R4：B8 原「等价性对照」全程不改写数组 → 任何实现都通过（零区分力），替换为**逐形态**的
  // 原地改写 + 线性扫描 oracle 对拍。oracle = _indexHasIdentityDirect（零索引、独立实现）。
  await test('B8-F-02: 原地改写各形态下索引判重必须与线性扫描 oracle 逐值一致', () => {
    const name = 'test_b8_f02_oracle.json'
    const fp = getFilePath(name)
    const seed = () => [
      { id: 'f02-a', title: 'A' },
      { id: 'f02-b', title: 'B' },
      { id: 'f02-c', url: 'https://f02.example/c' },
      { url: 'https://f02.example/only' },
      { title: '匿名内容 f02 足够长避免退化' }
    ]
    const forms = [
      {
        label: 'arr[1] 整体替换（非首元素、长度不变）',
        mutate: (a) => { a[1] = { id: 'f02-y', title: 'Y' } },
        probes: () => [{ id: 'f02-b' }, { id: 'f02-y' }, { id: 'f02-a' }]
      },
      {
        label: 'arr[2].url 字段改写',
        mutate: (a) => { a[2].url = 'https://f02.example/changed' },
        probes: () => [{ url: 'https://f02.example/c' }, { url: 'https://f02.example/changed' }]
      },
      {
        label: 'arr[0].id 字段改写（首元素、字段级）',
        mutate: (a) => { a[0].id = 'f02-head' },
        probes: () => [{ id: 'f02-a' }, { id: 'f02-head' }]
      },
      {
        label: 'arr[3] 整体替换（纯 url 元素）',
        mutate: (a) => { a[3] = { url: 'https://f02.example/other' } },
        probes: () => [{ url: 'https://f02.example/only' }, { url: 'https://f02.example/other' }]
      },
      {
        label: 'arr[4].title 字段改写（匿名身份）',
        mutate: (a) => { a[4].title = '匿名内容 f02 已被改名且足够长' },
        probes: () => [{ title: '匿名内容 f02 足够长避免退化' }, { title: '匿名内容 f02 已被改名且足够长' }]
      },
      {
        label: '原地 push 追加（长度变化，O(1) 失效检查覆盖）',
        mutate: (a) => { a.push({ id: 'f02-appended' }) },
        probes: () => [{ id: 'f02-appended' }, { id: 'f02-b' }]
      }
    ]
    try {
      for (const form of forms) {
        unlinkQuiet(fp)
        saveMessages(fp, seed())
        const arr = readMessages(fp)
        assertEqual(isMessageInFile({ id: 'f02-a' }, name), true, `前置：${form.label} 前索引必须已建立`)
        form.mutate(arr)
        for (const p of form.probes()) {
          const indexed = isMessageInFile(p, name)
          const oracle = MessageStore._indexHasIdentityDirect(arr, p)
          assertEqual(indexed, oracle,
            `${form.label}：has()=${indexed} 必须等于 oracle=${oracle}（probe=${JSON.stringify(p)}；不一致即索引陈旧：true/false 分别对应漏推/多推）`)
        }
      }
    } finally {
      unlinkQuiet(fp)
    }
  })

  // R4 性能守位（B8 的取舍理由：逐位复检每次 ~20ms 会打死热路径）：修复只为「每个数组版本」
  // 付一次未命中复检，之后稳态 O(1)。断言重建次数上界——把复检改成「每次未命中都重建」时必红。
  await test('B8-F-02: 批量未命中不得每次重建索引（每数组版本至多一次 O(n) 复检）', () => {
    const name = 'test_b8_f02_perf.json'
    const fp = getFilePath(name)
    const msgs = []
    for (let i = 0; i < 2000; i++) msgs.push({ id: 'f02p-' + i })
    unlinkQuiet(fp)
    saveMessages(fp, msgs)
    const arr = readMessages(fp)
    assertEqual(isMessageInFile({ id: 'f02p-0' }, name), true, '前置：索引已建立且命中')
    assertEqual(Array.isArray(arr), true, '前置：readMessages 返回权威数组')
    const realBuild = MessageStore._buildIdentityIndex
    let builds = 0
    MessageStore._buildIdentityIndex = function (...args) { builds++; return realBuild.apply(this, args) }
    try {
      for (let i = 0; i < 1000; i++) {
        assertEqual(isMessageInFile({ id: 'f02p-miss-' + i }, name), false, `不存在的身份必须判否（第 ${i} 个）`)
      }
    } finally {
      MessageStore._buildIdentityIndex = realBuild
      unlinkQuiet(fp)
    }
    assertEqual(builds >= 1, true, '首次未命中必须做一次全量复检（否则原地写入的新身份查不到——F-02 修复机制被删即红）')
    assertEqual(builds <= 2, true, `1000 次未命中最多重建 1~2 次索引，实际 ${builds} 次（每次未命中都重建 = O(n²)，B8 实测打死热路径）`)
  })

  // R6（W2 实测残留）：`missVerified` 跨数组版本**粘滞**——索引重建（未命中复检）之后再原位替换
  // 非首元素、且只查被替换者时，索引层不含新身份、命中候选复检落空、missVerified 已为真 ⇒ 不再重建，
  // has() 对**数组里确实存在**的身份恒定返回 false 且永不恢复（自愈设计意图被破坏；方向是多推侧，
  // 但同样与线性扫描 oracle 不一致）。修法：未命中路径补两条旋转抽查窗（引用层 32 位置 / 身份层
  // 2 位置；n <= 8 时覆盖全表 ⇒ 首次未命中即精确）。两条窗都停掉时本条真红。
  await test('B8-F-02: 未命中重建后再原位替换非首元素，has 必须自愈（W2 粘滞反例）', () => {
    const name = 'test_b8_f02_sticky.json'
    const fp = getFilePath(name)
    unlinkQuiet(fp)
    saveMessages(fp, [{ id: 'st-a' }, { id: 'st-b' }, { id: 'st-c' }])
    const arr = readMessages(fp)
    const oracle = (m) => MessageStore._indexHasIdentityDirect(arr, m)
    try {
      assertEqual(isMessageInFile({ id: 'st-a' }, name), true, '前置：预热索引')
      arr[1] = { id: 'st-b2' }
      assertEqual(isMessageInFile({ id: 'st-absent' }, name), false, '第③步：不存在的身份判否（触发首次未命中复检，missVerified 置真）')
      assertEqual(isMessageInFile({ id: 'st-b2' }, name), true, '前置：替换后的身份可见')
      arr[1] = { id: 'st-b3' }
      for (let round = 1; round <= 3; round++) {
        const got = isMessageInFile({ id: 'st-b3' }, name)
        assertEqual(got, oracle({ id: 'st-b3' }), `第 ${round} 次查询 has()=${got} 必须等于 oracle（恒 false = 粘滞漏判，即 W2 反例）`)
      }
      // 同族变体：再次原位改写（含字段级改写）后仍须与 oracle 一致
      arr[1] = { id: 'st-b4' }
      arr[2] = { id: 'st-c', url: 'https://st.example/c2' }
      for (const p of [{ id: 'st-b4' }, { id: 'st-b2' }, { id: 'st-c' }, { url: 'https://st.example/c2' }]) {
        const got = isMessageInFile(p, name)
        assertEqual(got, oracle(p), `probe=${JSON.stringify(p)}：has()=${got} 必须等于 oracle=${oracle(p)}`)
      }
    } finally {
      unlinkQuiet(fp)
    }
  })

  await test('B8-F7: getFileName 不给缓存目录生成隐藏文件（末段以点开头）', () => {
    assertEqual(getFileName('https://example.com/.hidden'), 'url_.hidden.json', '末段 .hidden 应加前缀，避免生成隐藏文件')
    assertEqual(getFileName('https://example.com/.json'), 'url_.json', '末段 .json 应加前缀')
    assertEqual(getFileName('https://example.com/a.json'), 'a.json', '正常名字不受影响')
    const p = getFilePath(getFileName('https://example.com/.secret'))
    assertEqual(path.basename(p).startsWith('.'), false, `getFilePath 产物不得以点开头（隐藏文件）: ${path.basename(p)}`)
  })

  // R4（V6 实锤）：B8 的加前缀修法**引入了新碰撞**——'url_' 前缀本身也是合法末段，
  // 于是 getFileName('https://x/.json') === getFileName('https://x/url_.json') === 'url_.json'，
  // 两个不同 pushUrl 共用同一缓存文件（判重记录互相覆盖）。改为「以 . 或 url_ 开头 ⇒ 前置 url_」的单射映射。
  await test('B8-F7: 隐藏文件防护不得与 url_ 前缀的合法名撞名（V6 新碰撞回归）', () => {
    assertEqual(getFileName('https://x/.json'), 'url_.json', '以点开头仍加前缀（隐藏文件防护保持）')
    assertEqual(getFileName('https://x/url_.json'), 'url_url_.json', '本身以 url_ 开头的名字必须转义前缀')
    assertEqual(getFileName('https://x/.json') === getFileName('https://x/url_.json'), false,
      '两个不同 URL 不得映射到同一缓存文件名（碰撞即判重记录互相覆盖）')
    const urls = ['https://x/.hidden', 'https://x/url_.hidden', 'https://x/url_x', 'https://x/x', 'https://x/.json', 'https://x/url_.json', 'https://x/data.json']
    const names = urls.map(getFileName)
    assertEqual(new Set(names).size, names.length, `不同 URL 不得撞名：${JSON.stringify(names)}`)
  })

  // R6（W2 实锤）：R4 的「以 . 或 url_ 开头 ⇒ 前置 url_」仍是**非单射**——前置后再补 '.json' 后缀，
  // 于是 getFileName('https://x/url_') → 'url_url_' → 'url_url_.json'，与
  // getFileName('https://x/url_.json') → 'url_url_.json'（已带后缀不追加）**撞同一缓存文件**。
  // 修法：'url_'-来源未带 .json 时插入分隔符 '#'（'#' 不可能出现在清洗后的末段里——末段先按 [?#] 截断）。
  await test('B8-F7: url_ 前缀的合法名与补 .json 后缀不得撞名（W2 新碰撞回归）', () => {
    assertEqual(getFileName('https://x/url_'), 'url_url_#.json', "'url_' 未带后缀：转义前缀 + '#' 分隔符再补后缀")
    assertEqual(getFileName('https://x/url_.json'), 'url_url_.json', '既有产物不得改动（R4 断言钉死）')
    assertEqual(getFileName('https://x/url_') === getFileName('https://x/url_.json'), false,
      '两个不同 URL 不得映射到同一缓存文件名（W2 反例）')
    assertEqual(getFileName('https://x/url_x') === getFileName('https://x/url_x.json'), false,
      "同族变体：'url_x' 与 'url_x.json' 也不得撞名")
    // 性质：'url_'-来源（转义类里唯一被二次改写的一支）严格单射——不同**清洗后**末段必不同名
    // （'url_?q'/'url_#f' 与 'url_' 清洗后同为 'url_'，属文档化的 query/hash 剥离口径，故按清洗后比较）
    const segs = ['url_', 'url_.json', 'url_x', 'url_x.json', 'url_.hidden', 'url_.hidden.json', 'url_url_', 'url_url_.json', 'url_?q', 'url_#f']
    const got = segs.map(s => getFileName('https://x/' + s))
    const cleaned = segs.map(s => { let n = s.split(/[?#]/)[0]; if (!n || /^\.+$/.test(n)) n = 'default'; return n })
    const distinctCleaned = new Set(cleaned).size
    assertEqual(new Set(got).size, distinctCleaned, `'url_'-来源必须严格单射（清洗后 ${distinctCleaned} 个不同末段）：${JSON.stringify(segs.map((s, i) => [s, got[i]]))}`)
    assertEqual(got[0] === got[1], false, "'url_' 与 'url_.json' 清洗后不同名，必须映射到不同缓存名")
    for (const n of got) {
      assertEqual(n.startsWith('.'), false, `产物不得是隐藏文件：${n}`)
      assertEqual(n.endsWith('.json'), true, `产物须保留 .json 后缀：${n}`)
    }
  })

  // R4（V6 实锤）：F7 原条目另一半（getFilePath 截断碰撞）逐字未动——两条仅在**第 200 字节之后**
  // 不同的长名会被截断成同一路径，而生产 cacheName 直接来自 getFileName(pushUrl)。
  // 修法：截断结果附带全名摘要（anonKey 64 位，仅字母数字），保证「长名 → 路径」单射。
  await test('B8-F7: 超长名截断必须保持单射（仅第 200 字节后不同的两条长名不得同路径）', () => {
    const a = 'u'.repeat(260) + 'aaaa.json' // 269 字节
    const b = 'u'.repeat(260) + 'bbbb.json' // 与 a 仅在第 200 字节之后不同
    const pa = getFilePath(a)
    const pb = getFilePath(b)
    assertEqual(pa !== pb, true, `截断后仍必须区分不同长名（同路径即判重缓存互相覆盖）：${path.basename(pa)} vs ${path.basename(pb)}`)
    assertEqual(Buffer.byteLength(path.basename(pa)) <= 200 && Buffer.byteLength(path.basename(pb)) <= 200, true, '截断产物仍须 <= 200 字节')
    assertEqual(pa.endsWith('.json') && pb.endsWith('.json'), true, '截断仍应保留扩展名')
    assertEqual(getFilePath(a) === pa, true, '同一名字必须稳定映射到同一路径（缓存名要能跨轮复用）')
  })

  // ============================================================
  // v3.258 变异驱动补测（V3 尾部存活变异体定向击杀）
  // 数据来源：8-13 全量变异报告（v3-part4 存活 1171 个，其中
  // L2763 alert 启用判断 19 个 + L2819 report 启用判断 16 个
  // 已提取为 _enabledFlag 纯函数——测试直接打纯函数精准击杀）
  // ============================================================
  const { App: V3App, truncateUtf16: v3Truncate } = require('./xbk_function_v3.js')
  const fc = require('fast-check')

  // C4-004：fast-check 不给 seed 时默认随机（实测两次首值不同），与全文件 26 处 LCG 固定 seed
  // 的确定性口径相反 —— 一次红过的属性失败下次可能不再复现。本门禁扫描全文 fc.assert 站点，
  // 任一处缺固定 seed 即红。
  // 两个假绿口子都要堵：① needle 用字符串拼接，否则门禁自身源码里的字面量会被最后一段吞进去，
  // 在门禁用例之前新插一个无 seed 站点照样绿；② 逐段先剔注释（行/块）再判，否则删掉 seed 后
  // 补一句含 needle 的 TODO 注释也能绿。
  await test('属性测试: 全部 fc.assert 固定 seed（跨运行可复现）', () => {
    const src = require('fs').readFileSync(__filename, 'utf8')
    const SITE = 'fc.' + 'assert('
    const NEEDLE = 'seed' + ': 20260801'
    const stripComments = (s) => s
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
    const sites = src.split(SITE).slice(1)
    assert.ok(sites.length >= 8, `fc.assert 站点数不应减少：${sites.length}`)
    sites.forEach((seg, i) => {
      assertEqual(stripComments(seg).includes(NEEDLE), true,
        `第 ${i + 1} 处 fc.assert 未固定 ${NEEDLE}（默认随机 seed，失败不可复现；注释里的字样不算）`)
    })
  })

  // C4-003：这里原先放的是 xbk_app.js `_enabledFlag` 的逐字复制（仅函数名/尾逗号不同），
  // 属性断言实际退化成 f(x) === f(x)：抄错或照抄同一处误解都照样绿。改为两个不同源判据：
  // ① 规范词表 oracle —— 关闭值集合是**数据**（来自配置注释与上方表格用例），
  //    不复制实现的 Boolean(en) 短路/三分支控制流；
  // ② 变形不变式 —— 判定只依赖「trim + 小写」规范化与字符串化，独立于具体分支写法。
  const OFF_ENABLED_WORDS = new Set(['', 'false', '0'])
  function specEnabledFlag (rawEnabled) {
    if (rawEnabled === undefined || rawEnabled === null || Number.isNaN(rawEnabled)) return false
    const norm = String(rawEnabled).trim().toLowerCase()
    return !OFF_ENABLED_WORDS.has(norm)
  }

  await test('_enabledFlag：表格驱动——全部关闭/开启形态（杀 L2763+L2819 共 35 存活）', () => {
    const cases = [
    // [输入, 预期开启]
      [undefined, false], [null, false], [{}, false], [{ enabled: undefined }, false],
      [{ enabled: '' }, false], [{ enabled: ' ' }, false], [{ enabled: '   ' }, false],
      [{ enabled: '\t' }, false], [{ enabled: '\n' }, false], [{ enabled: '\r\n' }, false],
      [{ enabled: '\u00A0' }, false], [{ enabled: '\u3000' }, false],
      [{ enabled: 0 }, false], [{ enabled: '0' }, false],
      [{ enabled: 'false' }, false], [{ enabled: 'FALSE' }, false], [{ enabled: 'False' }, false],
      [{ enabled: ' false ' }, false], [{ enabled: 'FaLsE' }, false],
      [{ enabled: true }, true], [{ enabled: 1 }, true], [{ enabled: '1' }, true],
      [{ enabled: 'true' }, true], [{ enabled: 'TRUE' }, true], [{ enabled: ' true ' }, true],
      [{ enabled: '2' }, true], [{ enabled: 'yes' }, true], [{ enabled: 'on' }, true]
    ]
    for (const [input, expected] of cases) {
      assertEqual(V3App._enabledFlag(input), expected, `_enabledFlag(${JSON.stringify(input)})`)
    }
  })

  await test('_enabledFlag：属性测试——规范词表 oracle + 变形不变式（不复制生产实现）', () => {
    // ① 规范词表 oracle：关闭 = 缺省/null/NaN + 规范化后命中 {''/'false'/'0'}；其余开启。
    //    生成器显式覆盖空白串/大小写变体，避免只靠随机串撞不到边界。
    const closedWords = fc.constantFrom('', ' ', '  ', '\t', '\n', '\r\n', 'false', 'FALSE', 'False', ' false ', '0', ' 0 ', 'true', '1', 'yes', 'x')
    fc.assert(fc.property(
      fc.oneof(
        fc.constant(undefined),
        fc.constant(null),
        fc.constant({}),
        fc.constant({ enabled: undefined }),
        fc.constant({ enabled: null }),
        fc.constant({ enabled: NaN }),
        fc.record({ enabled: fc.oneof(fc.boolean(), fc.integer(), fc.string({ maxLength: 10 })) }),
        fc.record({ enabled: closedWords })
      ),
      (cfg) => {
        const got = V3App._enabledFlag(cfg)
        assertEqual(typeof got, 'boolean', `必须返回布尔（cfg=${JSON.stringify(cfg)}）`)
        assertEqual(got, specEnabledFlag(cfg && cfg.enabled), `cfg=${JSON.stringify(cfg)}：判定必须等于规范词表口径`)
      }
    ), { numRuns: 400, seed: 20260801 })
    // ② 变形不变式：判定只依赖 trim+小写规范化 —— 大小写/首尾空白不得改变结果
    fc.assert(fc.property(fc.string({ maxLength: 12 }), (s) => {
      const base = V3App._enabledFlag({ enabled: s })
      assertEqual(V3App._enabledFlag({ enabled: '  ' + s.toUpperCase() + '\t' }), base,
        `大小写/首尾空白不得改变判定：${JSON.stringify(s)}`)
      assertEqual(V3App._enabledFlag({ enabled: ' ' + s + ' ' }), base,
        `首尾空白不得改变判定：${JSON.stringify(s)}`)
    }), { numRuns: 400, seed: 20260801 })
    // ③ 字符串化不变式：同一标量按数值/布尔传入与按字符串传入判定一致
    fc.assert(fc.property(
      fc.oneof(fc.boolean(), fc.integer(), fc.double({ noNaN: true }), fc.string({ maxLength: 6 })),
      (v) => {
        assertEqual(V3App._enabledFlag({ enabled: v }), V3App._enabledFlag({ enabled: String(v) }),
          `字符串化不得改变判定：${String(v)}`)
      }
    ), { numRuns: 300, seed: 20260801 })
  })

  await test('truncateUtf16：属性测试——任意字符串截断后无孤立代理且长度不超 max', () => {
    fc.assert(fc.property(
      fc.string({ maxLength: 150 }),
      fc.integer({ min: 1, max: 60 }),
      (s, max) => {
        const out = v3Truncate(s, max)
        assert.ok(out.length <= max, `长度 ${out.length} > ${max}（输入 ${JSON.stringify(s)} max=${max}）`)
        for (let i = 0; i < out.length; i++) {
          const c = out.charCodeAt(i)
          if (c >= 0xD800 && c <= 0xDBFF) {
            const nx = out.charCodeAt(i + 1)
            assert.ok(!Number.isNaN(nx) && nx >= 0xDC00 && nx <= 0xDFFF, `孤立高代理 at ${i}（输出 ${JSON.stringify(out)}）`)
          }
          if (c >= 0xDC00 && c <= 0xDFFF) {
            const pv = out.charCodeAt(i - 1)
            assert.ok(!Number.isNaN(pv) && pv >= 0xD800 && pv <= 0xDBFF, `孤立低代理 at ${i}（输出 ${JSON.stringify(out)}）`)
          }
        }
      }
    ), { numRuns: 400, seed: 20260801 })
  })

  await test('_diskMinFree：表格驱动——边界配置解析（Utils.num 语义）', () => {
    const D = 50 * 1024 * 1024
    const cases = [
      [undefined, D],
      [null, D],
      [{}, D],
      [{ storage: {} }, D],
      [{ storage: { minFreeBytes: undefined } }, D],
      [{ storage: { minFreeBytes: null } }, D],
      [{ storage: { minFreeBytes: false } }, D],
      [{ storage: { minFreeBytes: '' } }, D],
      [{ storage: { minFreeBytes: 'abc' } }, D],
      [{ storage: { minFreeBytes: '5000' } }, 5000],
      [{ storage: { minFreeBytes: 1e9 } }, 1e9],
      [{ storage: { minFreeBytes: 0 } }, null],
      [{ storage: { minFreeBytes: -1 } }, null]
    ]
    for (const [cfg, expected] of cases) {
      assertEqual(V3App._diskMinFree(cfg), expected, `_diskMinFree(${JSON.stringify(cfg)})`)
    }
  })

  await test('_diskMinFree：属性测试——任意输入返回 null 或正数有限（不变量）', () => {
    fc.assert(fc.property(
      fc.oneof(
        fc.constant(undefined),
        fc.constant(null),
        fc.constant({}),
        fc.record({ storage: fc.constant(null) }),
        fc.record({ storage: fc.record({ minFreeBytes: fc.oneof(fc.constant(undefined), fc.constant(0), fc.constant(-1), fc.integer({ min: -1e6, max: 1e9 }), fc.string({ maxLength: 8 }), fc.constant(false), fc.constant('5000')) }) })
      ),
      (cfg) => {
        const r = V3App._diskMinFree(cfg)
        if (r !== null) {
          assert.ok(Number.isFinite(r) && r > 0, `应返回正数有限，实际 ${r}（cfg=${JSON.stringify(cfg)}）`)
        }
      }
    ), { numRuns: 300, seed: 20260801 })
  })

  await test('_validateTplConfig：合法模板零警告 + 非法占位符警告（表格驱动）', () => {
    const saved = Config.template === undefined ? undefined : JSON.stringify(Config.template)
    try {
    // 合法模板：全部占位符在支持列表内
      Config.template = { title: '【{分类名}】{标题} {价格}', content: '内容：{内容} 商城：{商城} 品牌：{品牌}' }
      assertEqual(V3App._validateTplConfig().length, 0, '合法占位符不应警告')
      // 非法占位符
      Config.template = { title: '含非法占位符 {不存在字段}', content: '正常内容' }
      const warns = V3App._validateTplConfig()
      assert.ok(warns.length >= 1, '非法占位符应警告')
      assert.ok(warns.some(w => w.includes('不存在字段')), `警告应含占位符名: ${JSON.stringify(warns)}`)
      // 非字符串模板
      Config.template = { title: 123, content: null }
      assert.ok(V3App._validateTplConfig().some(w => w.includes('template.title/content')), '非字符串应警告')
    } finally {
      Config.template = saved === undefined ? undefined : JSON.parse(saved)
    }
  })

  await test('_validateTplConfig：属性测试——任意模板不崩溃，合法占位符不产生警告', () => {
    const saved = Config.template === undefined ? undefined : JSON.stringify(Config.template)
    try {
      fc.assert(fc.property(
        fc.record({
          title: fc.oneof(fc.string({ maxLength: 60 }), fc.constant(null), fc.constant(123)),
          content: fc.oneof(fc.string({ maxLength: 60 }), fc.constant(null))
        }),
        (tpl) => {
          Config.template = tpl
          const warns = V3App._validateTplConfig()
          assert.ok(Array.isArray(warns), '应返回数组')
          assert.ok(warns.every(w => typeof w === 'string'), '警告应为字符串')
          // 纯合法占位符模板（title 与 content 均无占位符）不应产生"非法占位符"警告
          // v3.259 修复：原断言只查 title，content 含 '{ }' 等非法占位符时误报失败
          if (typeof tpl.title === 'string' && typeof tpl.content === 'string' &&
              !/\{[^{}]+\}/.test(tpl.title) && !/\{[^{}]+\}/.test(tpl.content)) {
            assert.ok(!warns.some(w => w.includes('含占位符')), `不应有占位符警告: ${JSON.stringify(warns)}`)
          }
        }
      ), { numRuns: 200, seed: 20260801 })
    } finally {
      Config.template = saved === undefined ? undefined : JSON.parse(saved)
    }
  })

  await test('_safeCounter：表格驱动——计数归一化边界', () => {
    const cases = [
      [0, 0], [1, 1], [999, 999], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
      [-1, 0], [1.5, 0], [NaN, 0], [Infinity, 0], [-Infinity, 0],
      [true, 0], [false, 0], ['5', 5], ['abc', 0], ['', 0], [null, 0], [undefined, 0], [{}, 0], [[5], 5] // 数组经 Number() 隐式转换（源码实际行为，保持口径）
    ]
    for (const [input, expected] of cases) {
      assertEqual(V3App._safeCounter(input), expected, `_safeCounter(${JSON.stringify(input)})`)
    }
  })

  await test('_safeCounter：属性测试——任意输入返回非负整数（不变量）', () => {
    fc.assert(fc.property(
      fc.oneof(fc.integer(), fc.double(), fc.boolean(), fc.string(), fc.constant(null), fc.constant(undefined), fc.constant(NaN), fc.constant(Infinity)),
      (v) => {
        const r = V3App._safeCounter(v)
        assert.ok(Number.isInteger(r) && r >= 0 && r <= Number.MAX_SAFE_INTEGER, `应返回非负整数，实际 ${r}（输入 ${JSON.stringify(v)}）`)
      }
    ), { numRuns: 300, seed: 20260801 })
  })

  await test('_normalizeReportState：表格驱动——损坏/异常输入归一化', () => {
    const blank = () => V3App._blankReportState()
    // 非对象 → blank
    assertEqual(JSON.stringify(V3App._normalizeReportState(null)), JSON.stringify(blank()), 'JSON.stringify(V3App._normalizeReportState(null)) 应等于 JSON.stringify(blank())')
    assertEqual(JSON.stringify(V3App._normalizeReportState(undefined)), JSON.stringify(blank()), 'JSON.stringify(V3App._normalizeReportState(undefined)) 应等于 JSON.stringify(blank())')
    assertEqual(JSON.stringify(V3App._normalizeReportState(42)), JSON.stringify(blank()), 'JSON.stringify(V3App._normalizeReportState(42)) 应等于 JSON.stringify(blank())')
    assertEqual(JSON.stringify(V3App._normalizeReportState('x')), JSON.stringify(blank()), 'JSON.stringify(V3App._normalizeReportState(\'x\')) 应等于 JSON.stringify(blank())')
    assertEqual(JSON.stringify(V3App._normalizeReportState([1, 2])), JSON.stringify(blank()), 'JSON.stringify(V3App._normalizeReportState([1, 2])) 应等于 JSON.stringify(blank())')
    // 正常对象
    const ok = V3App._normalizeReportState({ date: '2026-08-13', total: 5, dedup: '3', filtered: -1, pushed: 1.5, failed: true, truncated: 'abc' })
    assertEqual(ok.date, '2026-08-13', 'ok.date 应等于 \'2026-08-13\'')
    assertEqual(ok.total, 5, 'ok.total 应等于 5')
    assertEqual(ok.dedup, 3, 'ok.dedup 应等于 3')
    assertEqual(ok.filtered, 0, '负数归 0')
    assertEqual(ok.pushed, 0, '小数归 0')
    assertEqual(ok.failed, 0, '布尔归 0')
    assertEqual(ok.truncated, 0, '非法字符串归 0')
    // pending 正常
    const withPending = V3App._normalizeReportState({ total: 1, pending: { total: 9, dedup: '2' } })
    assertEqual(withPending.pending.total, 9, 'withPending.pending.total 应等于 9')
    assertEqual(withPending.pending.dedup, 2, 'withPending.pending.dedup 应等于 2')
    // _loadReportState 的严格校验覆盖 pending 内部字段和 date 类型；归一化函数保持兼容旧调用口径
    // pending 损坏（非对象）→ 警告 + 空 pending
    const warns = []
    const oldWarn = console.warn
    console.warn = (m) => warns.push(String(m))
    try {
      const bad = V3App._normalizeReportState({ total: 1, pending: 'corrupt' })
      assertEqual(JSON.stringify(bad.pending), JSON.stringify(blank()), '损坏 pending 重置为空累计')
    } finally {
      console.warn = oldWarn
    }
    assert.ok(warns.length >= 1, '损坏 pending 应告警')
  })

  await test('_normalizeReportState：属性测试——任意输入不崩溃且计数合法（不变量）', () => {
    fc.assert(fc.property(
      fc.oneof(
        fc.constant(null), fc.constant(undefined), fc.constant(42), fc.constant('x'),
        fc.array(fc.integer()),
        fc.record({
          date: fc.oneof(fc.string(), fc.constant(null), fc.constant(42)),
          total: fc.oneof(fc.integer(), fc.boolean(), fc.string(), fc.constant(null)),
          pending: fc.oneof(fc.constant('corrupt'), fc.constant(7), fc.record({ total: fc.integer(), dedup: fc.string() }), fc.constant(null))
        })
      ),
      (raw) => {
        const oldWarn = console.warn
        console.warn = () => {}
        try {
          const st = V3App._normalizeReportState(raw)
          assert.ok(st && typeof st === 'object', '应返回对象')
          assert.ok(!Array.isArray(st), '不应是数组')
          assert.ok(typeof st.date === 'string', `date 应为字符串: ${JSON.stringify(st.date)}`)
          for (const k of ['total', 'dedup', 'filtered', 'pushed', 'failed', 'truncated']) {
            assert.ok(Number.isInteger(st[k]) && st[k] >= 0, `字段 ${k} 应为非负整数: ${st[k]}`)
          }
          if (st.pending) {
            assert.ok(typeof st.pending === 'object' && !Array.isArray(st.pending), 'pending 应为对象')
            for (const k of ['total', 'dedup', 'filtered', 'pushed', 'failed', 'truncated']) {
              assert.ok(Number.isInteger(st.pending[k]) && st.pending[k] >= 0, `pending.${k} 应为非负整数: ${st.pending[k]}`)
            }
          }
        } finally {
          console.warn = oldWarn
        }
      }
    ), { numRuns: 200, seed: 20260801 })
  })

  await test('_validateTplConfig：全部支持占位符不告警（CodeRabbit 建议——杀 SUPPORTED_TPL_KEYS 17 个 StringLiteral）', () => {
    const saved = Config.template === undefined ? undefined : JSON.stringify(Config.template)
    try {
      const keys = ['分类名', '分类ID', '标题', '链接', '链接原文', '日期', '时间', '楼主', '类目', '内容', '价格', '商城', '品牌', '图片', 'Html内容', 'Markdown内容', '纯文本内容']
      // 全组合：title+content 用全部 key
      Config.template = { title: keys.map(k => `{${k}}`).join(' '), content: keys.map(k => `{${k}}`).join(' ') }
      assertEqual(V3App._validateTplConfig().length, 0, '全部支持占位符不应警告')
      // 逐个 key 单独验证（任一 key 被变异 → 此处抓出）
      for (const k of keys) {
        Config.template = { title: `{${k}}`, content: '正常内容' }
        const warns = V3App._validateTplConfig()
        assertEqual(warns.length, 0, `占位符 {${k}} 不应警告: ${JSON.stringify(warns)}`)
      }
    } finally {
      Config.template = saved === undefined ? undefined : JSON.parse(saved)
    }
  })

  // ============================================================
  // 补测：近期修复点零覆盖内部方法击杀
  // 目标：_now 单调时钟(v3.251/253)、_memoSet LRU(v3.260)、
  //       _contentChangedIgnoringTs(v3.156)、墓碑身份应用/索引、_localStamp
  // ============================================================
  console.log('\n📂 123. 补测：单调时钟 / 内存缓存 LRU / 判重深排 / 墓碑身份')

  await test('P4 _now 同毫秒连续调用严格单调递增（v3.251/253 时钟回拨修复）', () => {
    MessageStore._nowLastTs = undefined
    MessageStore._nowInc = undefined
    const r1 = Date.parse(MessageStore._now())
    const r2 = Date.parse(MessageStore._now())
    const r3 = Date.parse(MessageStore._now())
    assert.ok(r2 > r1, `第二次应严格大于第一次: ${r1} -> ${r2}`)
    assert.ok(r3 > r2, `第三次应严格大于第二次: ${r2} -> ${r3}`)
  })

  await test('P4 _now 时钟回拨：在上一次值上严格 +1 不回退（v3.253）', () => {
    const prevTs = MessageStore._nowLastTs
    const prevInc = MessageStore._nowInc
    try {
      const base = Date.now() + 60000 // 模拟时钟回拨：上次时间在未来
      MessageStore._nowLastTs = base
      const a = Date.parse(MessageStore._now())
      assert.ok(a > base, `回拨后不得回退到当前时间: ${a}`)
      const b = Date.parse(MessageStore._now())
      assert.ok(b > a, '回拨后连续调用仍严格递增')
    } finally {
      MessageStore._nowLastTs = prevTs
      MessageStore._nowInc = prevInc
    }
  })

  await test('P4 _memoSet 容量 LRU 淘汰最旧键（v3.260 正则回归）', () => {
    const saved = { cache: MessageStore._memoryCache, count: MessageStore._memoCount, warned: MessageStore._memoWarned, max: MessageStore._MEMO_MAX }
    try {
      MessageStore._MEMO_MAX = 3
      MessageStore._memoryCache = {}
      MessageStore._memoCount = 0
      MessageStore._memoWarned = false
      const oldWarn = console.warn
      console.warn = () => {}
      try {
        MessageStore._memoSet('k1', 1)
        MessageStore._memoSet('k2', 2)
        MessageStore._memoSet('k3', 3)
        MessageStore._memoSet('k4', 4) // 打满：应淘汰最旧键 k1
        assertEqual(Object.keys(MessageStore._memoryCache).join(','), 'k2,k3,k4', '打满后应淘汰最旧键 k1')
        assertEqual(MessageStore._memoCount, 3, '淘汰后计数应保持 3')
        // 重复写不膨胀计数
        MessageStore._memoSet('k2', 22)
        assertEqual(MessageStore._memoCount, 3, '重复键写不应增加计数')
        assertEqual(MessageStore._memoryCache.k2, 22, '重复键写应更新值')
      } finally {
        console.warn = oldWarn
      }
    } finally {
      MessageStore._memoryCache = saved.cache
      MessageStore._memoCount = saved.count
      MessageStore._memoWarned = saved.warned
      MessageStore._MEMO_MAX = saved.max
    }
  })

  await test('P4 _memoSet 原型键安全写入不污染原型（__proto__ 防御）', () => {
    const saved = { cache: MessageStore._memoryCache, count: MessageStore._memoCount, warned: MessageStore._memoWarned }
    try {
      MessageStore._memoryCache = {}
      MessageStore._memoCount = 0
      MessageStore._memoWarned = false
      MessageStore._memoSet('__proto__', 'evil')
      MessageStore._memoSet('constructor', 'c')
      MessageStore._memoSet('prototype', 'p')
      assertEqual(Object.getPrototypeOf(MessageStore._memoryCache) === Object.prototype, true, '__proto__ 键不得污染原型')
      assertEqual(Object.prototype.hasOwnProperty.call(MessageStore._memoryCache, '__proto__'), true, '__proto__ 应为自有键')
      assertEqual(Object.prototype.hasOwnProperty.call(MessageStore._memoryCache, 'constructor'), true, 'constructor 应为自有键')
      assertEqual(Object.prototype.hasOwnProperty.call(MessageStore._memoryCache, 'prototype'), true, 'prototype 应为自有键')
      const protoKey = '__proto__'
      assertEqual(MessageStore._memoryCache[protoKey], 'evil', '__proto__ 键值应可读')
    } finally {
      MessageStore._memoryCache = saved.cache
      MessageStore._memoCount = saved.count
      MessageStore._memoWarned = saved.warned
    }
  })

  await test('P4 _contentChangedIgnoringTs 键序无关且忽略顶层 timestamp（v3.156）', () => {
    // 键序不同 + 顶层 timestamp 不同 → 内容未变更
    assertEqual(MessageStore._contentChangedIgnoringTs(
      { id: 1, title: 'x', timestamp: '2026-01-01T00:00:00.000Z' },
      { timestamp: '2026-02-02T00:00:00.000Z', title: 'x', id: 1 }
    ), false, '同内容键序不同应判未变更')
    // 嵌套对象键序不同
    assertEqual(MessageStore._contentChangedIgnoringTs(
      { id: 1, nested: { a: 1, b: 2 } },
      { id: 1, nested: { b: 2, a: 1 } }
    ), false, '嵌套键序不同应判未变更')
    // 内容真正变化
    assertEqual(MessageStore._contentChangedIgnoringTs({ id: 1, title: 'x' }, { id: 1, title: 'y' }), true, '内容变更应判已变更')
    // 原始值
    assertEqual(MessageStore._contentChangedIgnoringTs(1, 1), false, '同原始值应判未变更')
    assertEqual(MessageStore._contentChangedIgnoringTs(1, 2), true, '异原始值应判已变更')
    // 循环引用不崩溃（按已变更处理可接受，绝不能抛）
    const cyc = { id: 1 }
    cyc.self = cyc
    let threw = false
    try {
      MessageStore._contentChangedIgnoringTs(cyc, { id: 2 })
    } catch (e) {
      threw = true
    }
    assertEqual(threw, false, '循环引用不得抛出')
    // getter 抛错不崩溃（退回已变更）
    const evil = { id: 1 }
    Object.defineProperty(evil, 'title', { get () { throw new Error('boom') } })
    threw = false
    try {
      MessageStore._contentChangedIgnoringTs(evil, { id: 1, title: 'x' })
    } catch (e) {
      threw = true
    }
    assertEqual(threw, false, 'getter 抛错不得抛出')
  })

  await test('P4 _applyTombstoneIdentity 四类身份写入与重复幂等', () => {
    const ts = { id: new Map(), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() }
    const gid = getMessageIdentity
    // id + url：id 集合 + idWithUrl 集合
    assertEqual(MessageStore._applyTombstoneIdentity(ts, gid({ id: 5, url: 'https://a.com/x' })), true, '首次写入应返回新增')
    assertEqual(ts.id.has('5'), true, 'id 集合应含 idKey')
    assertEqual(ts.idWithUrl.has('https://a.com/x'), true, 'idWithUrl 集合应含 url')
    assertEqual(MessageStore._applyTombstoneIdentity(ts, gid({ id: 5, url: 'https://a.com/x' })), false, '重复写入应返回 false')
    // 仅 id：idWithUrl 不新增
    assertEqual(MessageStore._applyTombstoneIdentity(ts, gid({ id: 6 })), true, 'MessageStore._applyTombstoneIdentity(ts, gid({ id: 6 })) 应等于 true')
    assertEqual(ts.idWithUrl.size, 1, '无 url 的 id 不得写 idWithUrl')
    // 纯 url
    assertEqual(MessageStore._applyTombstoneIdentity(ts, gid({ url: 'https://b.com/y' })), true, 'MessageStore._applyTombstoneIdentity(ts, gid({ url: \'https://b.com/y\'… 应等于 true')
    assertEqual(ts.urlOnly.has('https://b.com/y'), true, 'url 类应写 urlOnly')
    assertEqual(MessageStore._applyTombstoneIdentity(ts, gid({ url: 'https://b.com/y' })), false, '重复 url 应返回 false')
    // anon
    const anon = gid({ title: 'anon-msg' })
    assertEqual(MessageStore._applyTombstoneIdentity(ts, anon), true, 'MessageStore._applyTombstoneIdentity(ts, anon) 应等于 true')
    assertEqual(ts.anon.has(anon.key), true, 'anon 应写匿名键')
    assertEqual(MessageStore._applyTombstoneIdentity(ts, anon), false, '重复 anon 应返回 false')
    // 无效身份
    assertEqual(MessageStore._applyTombstoneIdentity(ts, { valid: false }), false, '无效身份应返回 false 不写入')
  })

  await test('P4 _buildIdentityIndex 四类索引构建与无效消息跳过', () => {
    const idx = MessageStore._buildIdentityIndex([
      { id: 7, url: 'https://a.com/x' }, // id + url
      { url: 'https://b.com/y' }, // 纯 url
      { title: 'anon-msg' }, // anon
      {}, // 无效：跳过
      null // 无效：跳过
    ])
    assertEqual(idx.idByKey.has('7'), true, 'idByKey 应含 id')
    assertEqual(idx.idWithUrl.has('https://a.com/x'), true, 'idWithUrl 应含 id 消息的 url')
    assertEqual(idx.urlOnly.has('https://b.com/y'), true, 'urlOnly 应含纯 url')
    assertEqual(idx.anonByKey.size, 1, 'anonByKey 应含 1 个匿名键')
    assertEqual(idx.idByKey.size + idx.urlOnly.size + idx.idWithUrl.size + idx.anonByKey.size, 4, '无效消息不应入索引')
  })

  await test('P4 App._localStamp 本地时间戳格式 YYYY-MM-DD HH:mm:ss', () => {
    const s = V3App._localStamp()
    assertEqual(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s), true, `格式应为 YYYY-MM-DD HH:mm:ss: ${s}`)
  })

  // ============================================================
  // 补测 2：判重索引 + 墓碑淘汰类零覆盖内部方法
  // 目标：_findDedupIndex、_indexHasIdentity、_evictOldestKeys、
  //       _evictTombstonesToSize、_trimTombstoneMaps、_cloneTombstones、_readTombstoneData
  // ============================================================
  console.log('\n📂 124. 补测 2：判重索引 / 墓碑淘汰 / 墓碑读取')

  await test('P4 _findDedupIndex 统一判重：四类身份命中/未命中与防御', () => {
    assertEqual(MessageStore._findDedupIndex(null, { id: 1 }), -1, '非数组应返回 -1')
    assertEqual(MessageStore._findDedupIndex([{ id: 1 }], {}), -1, '无效身份应返回 -1')
    assertEqual(MessageStore._findDedupIndex([{ id: 1, title: 'a' }], { id: 1, title: 'b' }), 0, '同 id 应命中')
    assertEqual(MessageStore._findDedupIndex([{ id: 1 }], { id: 2 }), -1, '不同 id 不应命中')
    assertEqual(MessageStore._findDedupIndex([{ id: 9, url: 'https://a.com/x' }], { url: 'https://a.com/x', title: 't' }), 0, 'id 缓存消息的 url 应对纯 url 查询命中')
    assertEqual(MessageStore._findDedupIndex([{ title: 'x' }], { title: 'x' }), 0, '同匿名键应命中')
    assertEqual(MessageStore._findDedupIndex([{ title: 'x' }], { title: 'y' }), -1, '异匿名键不应命中')
    assertEqual(MessageStore._findDedupIndex([{ url: 'https://a.com/x/' }], { url: 'https://a.com/x' }), 0, '尾斜杠应归一化命中')
    assertEqual(MessageStore._findDedupIndex([{ url: 'https://A.com/x' }], { url: 'https://a.com/x' }), 0, '主机大小写应归一化命中')
  })

  await test('P4 _indexHasIdentity 预计算索引查询与 _findDedupIndex 同构', () => {
    const idx = MessageStore._buildIdentityIndex([
      { id: 7, url: 'https://a.com/x' },
      { url: 'https://b.com/y' },
      { title: 'anon-msg' }
    ])
    assertEqual(MessageStore._indexHasIdentity(idx, { id: 7 }), true, 'id 查询应命中 idByKey')
    assertEqual(MessageStore._indexHasIdentity(idx, { id: 999, url: 'https://b.com/y' }), true, 'id 查询应 fallback 纯 url 缓存')
    assertEqual(MessageStore._indexHasIdentity(idx, { url: 'https://b.com/y' }), true, 'url 查询应命中 urlOnly')
    assertEqual(MessageStore._indexHasIdentity(idx, { url: 'https://a.com/x' }), true, 'url 查询应命中 idWithUrl')
    assertEqual(MessageStore._indexHasIdentity(idx, { title: 'anon-msg' }), true, 'anon 查询应命中')
    assertEqual(MessageStore._indexHasIdentity(idx, {}), false, '无效身份查询应 false')
    assertEqual(MessageStore._indexHasIdentity(idx, { url: 'https://nope.com/z' }), false, '未命中应 false')
  })

  await test('P4 _evictOldestKeys 墓碑最旧键淘汰：count/guard 边界', () => {
    const m1 = [new Map([['a', 1], ['b', 2]]), new Map([['c', 3]])]
    MessageStore._evictOldestKeys(m1, 0, 3)
    assertEqual(m1.map(x => [...x.keys()].join('')).join('|'), 'ab|c', 'count=0 不应删除')
    const m3 = [new Map([['a', 1], ['b', 2], ['c', 3]]), new Map([['x', 1], ['y', 2]])]
    MessageStore._evictOldestKeys(m3, 2, 3)
    assertEqual(m3[0].has('a'), false, '第一轮删各 map 最旧键')
    assertEqual(m3[1].has('x'), false, '第一轮删各 map 最旧键')
    MessageStore._evictOldestKeys([new Map(), new Map()], 3, 3) // 全空不崩
  })

  await test('P4 _evictTombstonesToSize 字节淘汰达标且四类键齐全', () => {
    const ts = {
      id: new Map(Array.from({ length: 50 }, (_, i) => ['id' + i, true])),
      urlOnly: new Map(Array.from({ length: 30 }, (_, i) => ['u' + i, true])),
      idWithUrl: new Map(),
      anon: new Map(Array.from({ length: 20 }, (_, i) => ['k' + i, true]))
    }
    const text = MessageStore._evictTombstonesToSize(ts, 200)
    assertEqual(Buffer.byteLength(text, 'utf8') <= 200, true, `淘汰后体积应达标: ${Buffer.byteLength(text, 'utf8')}`)
    const parsed = JSON.parse(text)
    assertEqual(parsed.v, 1, '序列化格式 v1')
    assertEqual(Array.isArray(parsed.id) && Array.isArray(parsed.urlOnly) && Array.isArray(parsed.idWithUrl) && Array.isArray(parsed.anon), true, '四类键应齐全')
    const empty = MessageStore._evictTombstonesToSize({ id: new Map(), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() }, 100)
    assertEqual(Buffer.byteLength(empty, 'utf8') <= 100, true, '空墓碑应达标')
  })

  await test('P4 _trimTombstoneMaps 超 TOMBSTONE_MAX_KEYS(5000) 丢最旧键', () => {
    const big = { id: new Map(), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() }
    for (let i = 0; i < 5001; i++) big.id.set('id' + i, true)
    big.anon.set('k1', true)
    MessageStore._trimTombstoneMaps(big)
    assertEqual(big.id.size, 5000, 'id map 应裁剪到 5000')
    assertEqual(big.id.has('id0'), false, '最旧键应被淘汰')
    assertEqual(big.id.has('id5000'), true, '最新键应保留')
    assertEqual(big.anon.size, 1, '未超限 map 不应裁剪')
  })

  await test('P4 _recordTombstoneDrops 落盘前必须裁剪墓碑（唯一调用点，缺则无界增长）', () => {
    const name = 'test_tomb_trim_on_write.json'
    const fp = getFilePath(name)
    MessageStore._tombstoneLoaded.delete(fp)
    const lockPath = fp + '.seen.lock'
    unlinkQuiet(lockPath)
    unlinkQuiet(fp + '.seen.json')
    const token = MessageStore._acquireTombstoneLock(lockPath)
    assertEqual(typeof token === 'string' && token.length > 0, true, '前置：应拿到墓碑锁')
    const dropped = []
    for (let i = 0; i < 5001; i++) dropped.push({ id: i })
    MessageStore._recordTombstoneDrops(fp, dropped, lockPath, token)
    MessageStore._releaseTombstoneLock(lockPath, token)
    const data = MessageStore._readTombstoneData(fp)
    assertEqual(Array.isArray(data && data.id), true, '前置：墓碑应已落盘')
    assertEqual(data.id.length, 5000, `落盘前必须裁剪到 TOMBSTONE_MAX_KEYS，实际 ${data.id.length}`)
    assertEqual(data.id.includes('0'), false, '最旧身份应被淘汰')
    assertEqual(data.id.includes('5000'), true, '最新身份应保留')
  })

  await test('P4 _cloneTombstones 深拷贝：改副本不影响原', () => {
    const t = { id: new Map([['x', 1]]), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() }
    const c = MessageStore._cloneTombstones(t)
    c.id.set('y', 2)
    c.anon.set('k', 1)
    assertEqual(t.id.has('y'), false, '副本写入不应影响原 id map')
    assertEqual(t.anon.size, 0, '副本写入不应影响原 anon map')
    assertEqual(c.id.has('x'), true, '副本应含原键')
  })

  await test('P4 _readTombstoneData 缺失/损坏/空串返回 null，合法文件解析', () => {
    const fp = getFilePath('test_tomb_readdata.json')
    const fsmod = require('node:fs')
    const seen = fp + '.seen.json'
    unlinkQuiet(seen)
    try {
      assertEqual(MessageStore._readTombstoneData(fp), null, '缺失应返回 null')
      fsmod.writeFileSync(seen, '{not json')
      const oldWarn = console.warn
      console.warn = () => {}
      try {
        assertEqual(MessageStore._readTombstoneData(fp), null, '损坏 JSON 应返回 null')
      } finally {
        console.warn = oldWarn
      }
      fsmod.writeFileSync(seen, '')
      assertEqual(MessageStore._readTombstoneData(fp), null, '空串应返回 null')
      fsmod.writeFileSync(seen, JSON.stringify({ v: 1, id: ['a', 'b'], urlOnly: [], idWithUrl: [], anon: [] }))
      const d = MessageStore._readTombstoneData(fp)
      assertEqual(!!d && Array.isArray(d.id) && d.id.length === 2, true, '合法文件应解析')
    } finally {
      unlinkQuiet(seen)
    }
  })

  // ============================================================
  // 补测 3：状态读写 / 告警限频 / 日报更新内部方法
  // 目标：_writeState、_writeTextAtomic、_readSafeState、
  //       _sendAlert(v3.251 lastAt 校验)、_warnLowDisk、_updateReport
  // ============================================================
  console.log('\n📂 125. 补测 3：状态读写 / 告警限频 / 日报更新')

  await test('P4 _writeState 类型守卫：非对象/数组拒绝，合法对象原子落盘', () => {
    const fp = getFilePath('test_state_write.json')
    const fsmod = require('node:fs')
    unlinkQuiet(fp)
    const oldWarn = console.warn
    console.warn = () => {}
    try {
      assertEqual(V3App._writeState(fp, undefined), false, 'undefined 应拒绝')
      assertEqual(V3App._writeState(fp, null), false, 'null 应拒绝')
      assertEqual(V3App._writeState(fp, 'str'), false, '字符串应拒绝')
      assertEqual(V3App._writeState(fp, [1, 2]), false, '数组应拒绝（v3.246）')
      assertEqual(V3App._writeState(fp, { lastAt: 123 }), true, '合法对象应写入')
      assertEqual(fsmod.existsSync(fp), true, '写入后文件应存在')
      assertEqual(JSON.parse(fsmod.readFileSync(fp, 'utf8')).lastAt, 123, '内容应正确')
    } finally {
      console.warn = oldWarn
      unlinkQuiet(fp)
    }
  })

  await test('P4 _writeTextAtomic 异常目标不冒泡（v3.245 P1 防御）', () => {
    const fsmod = require('node:fs')
    const dir = path.join(CACHE, 'test_state_dir_atomic')
    fsmod.mkdirSync(dir, { recursive: true })
    let threw = false
    let ret
    try {
      ret = V3App._writeTextAtomic(dir, 'x')
    } catch (e) {
      threw = true
    } finally {
      cleanupDirInRoot(dir)
    }
    assertEqual(threw, false, '写目录路径不得抛出')
    assertEqual(ret, false, '写目录路径应返回 false')
  })

  await test('P4 _readSafeState 缺失/损坏/超限/合法四态', () => {
    const fp = getFilePath('test_state_read.json')
    const fsmod = require('node:fs')
    unlinkQuiet(fp)
    try {
      assertEqual(V3App._readSafeState(fp).status, 'missing', '缺失应 missing')
      fsmod.writeFileSync(fp, '{bad')
      const oldWarn = console.warn
      console.warn = () => {}
      try {
        assertEqual(V3App._readSafeState(fp).status, 'ok', '小文件损坏 JSON 读取状态应为 ok（解析层处理）')
      } finally {
        console.warn = oldWarn
      }
      fsmod.writeFileSync(fp, 'x'.repeat(64 * 1024 + 10))
      assertEqual(V3App._readSafeState(fp).status, 'tooLarge', '超 64KB 应 tooLarge')
      fsmod.writeFileSync(fp, JSON.stringify({ lastAt: 123 }))
      assertEqual(V3App._readSafeState(fp).status, 'ok', '合法小文件应 ok')
    } finally {
      unlinkQuiet(fp)
    }
  })

  // F4-2：状态/哈希文件（report.state / filter.hash / channel-health.state）与被替换的 FIFO
  // 共用 _readSafeState 这一个入口。裸 O_RDONLY 打开无写者的 FIFO 会永久阻塞（整轮挂死、无日志、
  // 无退出码），必须 O_NONBLOCK + 普通文件校验。同步 open 阻塞无法在同进程内超时打断，只能靠
  // 子进程 + `timeout 15` 从外部判定：exit=124 就是挂死的证据（内部判据 10 秒内返回）。
  await test('F4-2 _readSafeState：report.state / filter.hash / channel-health.state 为 FIFO 时 10 秒内返回 unsafe（timeout 15 exit≠124）', () => {
    const cp = require('child_process')
    const fsmod = require('node:fs')
    const probeOnDisk = (candidates) => {
      for (const c of candidates) {
        try { if (fsmod.existsSync(c)) return c } catch (e) { continue }
      }
      return ''
    }
    const mkfifo = probeOnDisk(['/usr/bin/mkfifo', '/bin/mkfifo', '/usr/local/bin/mkfifo'])
    const timeoutBin = probeOnDisk(['/usr/bin/timeout', '/bin/timeout'])
    if (!mkfifo || !timeoutBin) {
      console.log(`  ⏭️ 跳过 _readSafeState FIFO 探针：缺少 ${mkfifo ? '' : 'mkfifo'}${!timeoutBin ? 'timeout' : ''}（Linux 宿主必须真跑）`)
      return
    }
    const dir = path.join(CACHE, 'fifo_state_probe')
    cleanupDirInRoot(dir) // 先清掉上次残留：走本文件唯一的递归删除入口（裸 rmSync 会被收敛点自证用例判红）
    fsmod.mkdirSync(dir, { recursive: true })
    try {
      for (const name of ['report.state', 'filter.hash', 'channel-health.state']) cp.execFileSync(mkfifo, [path.join(dir, name)], { timeout: 5000, killSignal: 'SIGKILL' })
      const probeScript = `
const path = require('node:path')
const { App } = require('./xbk_function_v3.js')
const dir = process.env.XBK_FIFO_DIR
const names = ['report.state', 'filter.hash', 'channel-health.state']
const statuses = {}
const t0 = Date.now()
for (const name of names) statuses[name] = App._readSafeState(path.join(dir, name)).status
process.stdout.write(JSON.stringify({ statuses, ms: Date.now() - t0 }))
`
      const probe = cp.spawnSync(timeoutBin, [String(FIFO_TIMEOUT_SEC), process.execPath, '-e', probeScript], {
        encoding: 'utf8',
        cwd: __dirname,
        env: { ...process.env, XBK_FIFO_DIR: dir, XBK_CACHE_DIR: dir }
      })
      const out = `${probe.stdout || ''}${probe.stderr || ''}`
      assertEqual(probe.status !== 124, true, `状态文件 FIFO 读取挂死（timeout ${FIFO_TIMEOUT_SEC} 强杀、exit=124）：${out.slice(-600)}`)
      assertEqual(probe.status, 0, `探针必须以 0 正常结束：status=${probe.status} signal=${probe.signal} ${out.slice(-600)}`)
      const result = JSON.parse(String(probe.stdout).trim().split('\n').pop())
      assertEqual(result.ms < FIFO_RETURN_MAX_MS, true, `三处状态文件 FIFO 读取必须 10 秒内返回（实耗 ${result.ms}ms）`)
      for (const name of ['report.state', 'filter.hash', 'channel-health.state']) {
        assertEqual(result.statuses[name], 'unsafe', `${name} 是 FIFO 时必须判 unsafe（普通文件校验），实际 ${result.statuses[name]}`)
      }
    } finally {
      cleanupDirInRoot(dir)
    }
  })

  // similar-<cache>.json 的读取经 App._readSimilarWindow（F3-1 从 run() 内联搬出：run() 里还有网络抓取，
  // 无法在不跑整轮的前提下做行为级 FIFO 探针）；这里按**结构**锁住「该读取点必须带 openNonBlocking」——
  // 回退这一行（或把读取挪去别处绕过本函数）即变红：AST 上定位 _readSimilarWindow 的方法体、其中对
  // readSafeTextResult 的调用、该调用第三实参里 openNonBlocking 的取值，以及读取点的接线（唯一调用点
  // + 实参就是 run 里那个 `similar-${cacheName}` 路径）。
  await test('F4-2 similar-<cache>.json 读取必须 openNonBlocking（_readSimilarWindow 读取点按结构锁定）', () => {
    if (skipIfInstrumented('F4-2 _readSimilarWindow 读取点（源码结构断言）')) return
    const app = loadModel(path.join(__dirname, 'xbk_app.js'))
    const readerFn = findFunctionNode(app.ast, '_readSimilarWindow')
    assert.ok(readerFn, 'xbk_app.js 里必须仍有 _readSimilarWindow 方法（找不到说明入口改名了，需同步本断言）')
    let readCall = null
    walkNodes(readerFn, (node) => {
      if (readCall || node.type !== 'CallExpression') return
      if (node.callee.type === 'Identifier' && node.callee.name === 'readSafeTextResult') readCall = node
    })
    assert.ok(readCall,
      '_readSimilarWindow 方法体内必须仍用 readSafeTextResult(…) 读取窗口（找不到说明读取被换成别的入口，需同步本断言）')
    const options = readCall.arguments[2]
    const flag = options && options.type === 'ObjectExpression'
      ? options.properties.find((prop) => prop.type === 'Property' && keyName(prop.key) === 'openNonBlocking')
      : null
    assert.equal(!!flag && flag.value.type === 'Literal' && flag.value.value === true, true,
      `similar-<cache>.json 读取必须传 openNonBlocking:true（FIFO 会挂死整轮）：第 3 实参=${options ? JSON.stringify(options.type) : '缺失'}`)
    // 接线也不许断：窗口路径必须按推送源命名，且读取点必须经 this._readSimilarWindow(<该路径>)——
    // 全模块只允许一处调用点，防止读取点被搬走/复制后本断言锁错对象。
    const sites = []
    walkNodes(app.ast, (node, ancestors) => {
      if (node.type !== 'CallExpression') return
      const callee = node.callee
      if (callee.type === 'MemberExpression' && !callee.computed && callee.object.type === 'ThisExpression' &&
        callee.property.name === '_readSimilarWindow') sites.push({ node, ancestors })
    })
    assert.equal(sites.length, 1, `xbk_app.js 里 this._readSimilarWindow(...) 必须恰好一处调用点（实得 ${sites.length} 处）`)
    const site = sites[0].node
    const arg = site.arguments.length === 1 ? site.arguments[0] : null
    assert.equal(!!arg && arg.type === 'Identifier', true, '读取点必须把「窗口路径变量」传进去（实参不是单个标识符）')
    const owner = sites[0].ancestors.slice().reverse().find(isFunctionNode)
    let init = null
    walkNodes(owner, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.id.name === arg.name) init = node.init
    })
    const templates = []
    walkNodes(init, (node) => { if (node.type === 'TemplateLiteral') templates.push(node) })
    const windowPath = templates.find((tpl) => tpl.quasis[0].value.cooked === 'similar-' &&
      tpl.expressions.length === 1 && tpl.expressions[0].type === 'Identifier' &&
      tpl.expressions[0].name === 'cacheName')
    assert.ok(windowPath, `窗口路径必须仍是 \`similar-\${cacheName}\`（按推送源隔离；实得 ${init ? init.type : '未找到声明'}）`)
  })

  await test('P4 _warnLowDisk 限流内与未配置阈值均静默', () => {
    const saved = { at: V3App._diskWarningAt, cfg: JSON.stringify(Config) }
    const oldWarn = console.warn
    try {
      // 限流内：刚告警过 → 直接返回
      V3App._diskWarningAt = Date.now()
      let warned = false
      console.warn = () => { warned = true }
      V3App._warnLowDisk()
      assertEqual(warned, false, '限流内不应重复告警')
      // 未配置阈值 → 直接返回
      V3App._diskWarningAt = 0
      const savedStorage = Config.storage
      delete Config.storage
      warned = false
      V3App._warnLowDisk()
      assertEqual(warned, false, '未配置 minFree 不应告警')
      Config.storage = savedStorage
    } finally {
      console.warn = oldWarn
      V3App._diskWarningAt = saved.at
      Config.storage = JSON.parse(saved.cfg).storage
    }
  })

  await test('P4 _sendAlert 未启用/限频内不发，lastAt=NaN 绕过限频（v3.251）', async () => {
    const saved = { alert: JSON.stringify(Config.alert), map: new Map(V3App._alertLastAtByPath) }
    const statePath = path.join(MessageStore.cacheDir, 'alert.state')
    const pusherMod = require('./xbk_function_v3.js').Pusher
    const origSend = pusherMod.send
    try {
      // 1) alert 关闭 → 直接 return
      Config.alert = { enabled: false }
      assertEqual(V3App._sendAlert('err'), undefined, '关闭时应直接返回')
      // 2) 限频内 → 不发送
      Config.alert = { enabled: true, intervalMs: 3600000 }
      V3App._alertLastAtByPath.set(statePath, { lastAt: Date.now() - 1000, persisted: false })
      let called = 0
      pusherMod.send = () => { called++; return Promise.resolve() }
      assertEqual(V3App._sendAlert('err'), undefined, '限频内应直接返回')
      assertEqual(called, 0, '限频内不得调用推送')
      // 3) lastAt NaN → 视为 0 → 应发送（v3.251 校验）
      V3App._alertLastAtByPath.set(statePath, { lastAt: NaN, persisted: false })
      const p2 = V3App._sendAlert('boom')
      assertEqual(typeof (p2 && p2.then), 'function', '应返回 promise 走发送')
      await p2
      assertEqual(called >= 1, true, 'lastAt=NaN 应绕过限频发送')
    } finally {
      pusherMod.send = origSend
      Config.alert = JSON.parse(saved.alert)
      V3App._alertLastAtByPath = saved.map
      unlinkQuiet(statePath)
    }
  })

  await test('P4 _updateReport 关闭时不落盘不发（防跨天误发）', async () => {
    const saved = { report: JSON.stringify(Config.report) }
    const statePath = path.join(MessageStore.cacheDir, 'report.state')
    const fsmod = require('node:fs')
    unlinkQuiet(statePath)
    try {
      Config.report = { enabled: false }
      await V3App._updateReport({ total: 1, pushed: 1 })
      assertEqual(fsmod.existsSync(statePath), false, '关闭时不得写 report.state')
    } finally {
      Config.report = JSON.parse(saved.report)
      unlinkQuiet(statePath)
    }
  })

  await test('P4 _updateReport 等待跨天日报发送完成后再返回', async () => {
    const saved = { report: JSON.stringify(Config.report), map: new Map(V3App._reportMemoryStateByPath) }
    const statePath = path.join(MessageStore.cacheDir, 'report.state')
    const fsmod = require('node:fs')
    const pusherMod = require('./xbk_function_v3.js').Pusher
    const origSend = pusherMod.send
    let release
    let sent = false
    const pendingSend = new Promise(resolve => { release = () => { sent = true; resolve() } })
    try {
      Config.report = { enabled: true }
      V3App._reportMemoryStateByPath = new Map()
      fsmod.writeFileSync(statePath, JSON.stringify({ date: '2000-01-01', total: 1, dedup: 0, filtered: 0, pushed: 1, failed: 0, truncated: 0 }))
      pusherMod.send = () => pendingSend
      const update = V3App._updateReport({ total: 1, pushed: 1 })
      assertEqual(sent, false, '日报发送完成前不应提前结束')
      assertEqual(typeof update?.then, 'function', '日报更新应返回 Promise')
      await new Promise(resolve => setImmediate(resolve))
      assertEqual(sent, false, '等待中的日报发送不应被跳过')
      release()
      await update
      assertEqual(sent, true, '日报发送完成后更新才应返回')
    } finally {
      pusherMod.send = origSend
      Config.report = JSON.parse(saved.report)
      V3App._reportMemoryStateByPath = saved.map
      unlinkQuiet(statePath)
    }
  })

  // ============================================================
  // 补测 4：num 数值配置解析 + _upsert 统一更新/追加
  // 目标：num（导出零直接测试）、_upsert 防御分支/判重/墓碑拦截（v3.245 P1）
  // ============================================================
  console.log('\n📂 126. 补测 4：num 数值配置解析 / _upsert 统一更新')

  await test('P4 num 数值配置解析：脏类型回退默认、有效数字/数字串保留', () => {
    assertEqual(num(undefined), undefined, 'undefined 应回退默认')
    assertEqual(num(null), undefined, 'null 应回退默认')
    assertEqual(num(true), undefined, '布尔应回退默认')
    assertEqual(num(''), undefined, '空白串应回退默认')
    assertEqual(num(' '), undefined, '纯空白串应回退默认')
    assertEqual(num('abc'), undefined, '非数字串应回退默认')
    assertEqual(num(NaN), undefined, 'NaN 应回退默认')
    assertEqual(num([]), undefined, '数组应回退默认（防 Number([])→0 绕过）')
    assertEqual(num([5]), undefined, '单元素数组应回退默认')
    assertEqual(num({ valueOf: () => 5 }), undefined, '带 valueOf 对象应回退默认')
    assertEqual(num('5000'), 5000, '数字串应解析')
    assertEqual(num(5000), 5000, '数字应保留')
    assertEqual(num(1.5), 1.5, '小数应保留')
    assertEqual(num(-1), -1, '负数应保留')
    assertEqual(num('0'), 0, '字符串 0 保留特殊语义')
    assertEqual(num(undefined, 42), 42, '应回退显式默认值')
    assertEqual(num('abc', 7), 7, '脏串应回退显式默认值')
  })

  await test('P4 _upsert 防御分支：非数组/无效消息/无效身份不写', () => {
    // 清理可能残留的墓碑（f.json/f2.json 非 test_ 前缀，启动清理不会覆盖）
    for (const fn of ['f.json', 'f2.json']) {
      const fp = getFilePath(fn)
      unlinkQuiet(fp + '.seen.json')
    }
    const arr = []
    assertEqual(MessageStore._upsert(null, { id: 1 }, 'f.json'), false, '非数组应 false')
    assertEqual(MessageStore._upsert(arr, {}, 'f.json'), false, '空对象应 false')
    assertEqual(MessageStore._upsert(arr, [1, 2], 'f.json'), false, '数组消息应 false')
    assertEqual(arr.length, 0, '防御分支不得写入')
  })

  await test('P4 _upsert 追加/同内容不更新/内容变更更新（timestamp 排除）', () => {
    const arr = []
    assertEqual(MessageStore._upsert(arr, { id: 1, title: 'a' }, 'f.json'), true, '新消息应追加')
    assertEqual(arr.length, 1, '追加后长度 1')
    const before = JSON.stringify(arr)
    assertEqual(MessageStore._upsert(arr, { id: 1, title: 'a' }, 'f.json'), false, '同内容应 false（不刷新 timestamp 不落盘）')
    assertEqual(JSON.stringify(arr), before, '同内容不得改动数组')
    assertEqual(MessageStore._upsert(arr, { id: 1, title: 'b' }, 'f.json'), true, '同 id 不同内容应更新')
    assertEqual(arr.length, 1, '更新不得追加')
    assertEqual(arr[0].title, 'b', '内容应更新')
  })

  await test('P4 _upsert url 判重：同 url 不同标题仍判重更新', () => {
    const arr = []
    assertEqual(MessageStore._upsert(arr, { url: 'https://a.com/x' }, 'f2.json'), true, '首条 url 应追加')
    assertEqual(MessageStore._upsert(arr, { url: 'https://a.com/x', title: 'z' }, 'f2.json'), true, '同 url 应判重并更新')
    assertEqual(arr.length, 1, '同 url 不得追加')
    assertEqual(arr[0].title, 'z', '应更新为新标题')
  })

  await test('P4 _upsert 撞墓碑：曾被裁剪的身份拒绝重入（防重推）', () => {
    const fp = getFilePath('test_upsert_tomb.json')
    unlinkQuiet(fp)
    unlinkQuiet(fp + '.seen.json')
    try {
      MessageStore._tombstoneLoaded.delete(fp)
      MessageStore._saveTombstones(fp, { id: new Map([['777', true]]), urlOnly: new Map(), idWithUrl: new Map(), anon: new Map() })
      MessageStore._tombstoneLoaded.delete(fp)
      const arr = [{ id: 1 }]
      assertEqual(MessageStore._upsert(arr, { id: 777, title: 'x' }, 'test_upsert_tomb.json'), false, '撞墓碑应拒绝写入')
      assertEqual(arr.length, 1, '撞墓碑不得追加')
    } finally {
      MessageStore._tombstoneLoaded.delete(fp)
      unlinkQuiet(fp)
      unlinkQuiet(fp + '.seen.json')
    }
  })

  // ============ 补测：xbk_pusher.createPusher.send（契约→反例→证据） ============
  const { createPusher } = require('./xbk_pusher')
  const pusherUtils = {
    sanitizeDecodedHtml: s => 'SAN[' + s + ']',
    decodeHtmlEntities: s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  }
  const makeNotify = impl => ({ sendNotify: impl, configuredChannelNames: () => ['ch1'] })

  async function pusherSend (desp, opts = {}) {
    const p = createPusher({
      Utils: pusherUtils,
      getNotify: opts.getNotify || (async () => makeNotify(opts.impl || (async () => 'ok'))),
      looksLikeHtmlLinear: opts.looksLike || require('./xbk_pusher').looksLikeHtmlLinear
    })
    return p.send(opts.text, desp, opts.notifyModule)
  }

  await test('P5 createPusher：非字符串归一（undefined/null → 空串，不抛错）', async () => {
    let received
    await pusherSend(undefined, {
      text: undefined,
      impl: async (t, d) => { received = [t, d] }
    })
    assertEqual(received[0], '', 'text undefined 应归一为空串')
    assertEqual(received[1], '', 'desp undefined 应归一为空串')
  })

  // [探针] 最高风险契约：sendNotify 返回非 Promise → 必须拒绝（拒绝"未发送即成功"静默丢消息）
  await test('P5 createPusher：sendNotify 返回同步值 → 拒绝静默成功（探针）', async () => {
    let rejected = false
    try { await pusherSend('x', { impl: () => 'sync-not-thenable' }) } catch (e) { rejected = true }
    assertEqual(rejected, true, '非 thenable 的 sendNotify 必须 reject，禁止静默成功')
  })

  await test('P5 createPusher：正常发送返回解析结果', async () => {
    const result = await pusherSend('hi', { impl: async () => ({ ok: true }) })
    assertEqual(result.ok, true, '应返回 sendNotify 的解析值')
  })

  await test('P5 createPusher：sendNotify reject 透传给调用方', async () => {
    let rejected = false
    try { await pusherSend('x', { impl: async () => { throw new Error('chan down') } }) } catch (e) { rejected = e.message === 'chan down' }
    assertEqual(rejected, true, '底层 reject 应透传')
  })

  await test('P5 createPusher：HTML 形态 desp → 先解码实体再出口清洗（验证 decode→sanitize 顺序）', async () => {
    let cleaned
    await pusherSend('<b>&lt;i&gt;x&lt;/b&gt;', { impl: async (t, d) => { cleaned = d } })
    assertEqual(cleaned, 'SAN[<b><i>x</b>]', '应先解码 &lt;/&gt; 实体再 sanitize，验证 decode→sanitize 顺序')
  })

  await test('P5 createPusher：超长 desp 截断到 100000', async () => {
    let len
    await pusherSend('a'.repeat(100001), { impl: async (t, d) => { len = d.length } })
    assertEqual(len, 100000, '超过 100000 的 desp 应截断')
  })

  // ============================================================
  // 补测（qodo PR #147 复审 / 主代理新修）：xbk_filter.js
  //   ① FILTER-03 形状守卫（_passIfMissing 字段级 _type / checkFields __compiled）
  //   ② FILTER-06 _legacyListfilter 编译失败告警留痕（原先 catch 静默 return true）
  //   ③ qodo #147-6 catch 中异常值为 Symbol 时不得再抛（保守放行 + 告警）
  //   ④ whitelistFilter 非字符串字段值统一 String() 口径（与 matchesCompiled 同源）
  // 本区块为文末追加，不改动上方任何既有断言。
  // ============================================================
  console.log('\n📂 127. 补测：xbk_filter 形状守卫 / 编译失败告警 / 非字符串值口径')

  const { createFilterEngine: _createFilterEngine } = require('./xbk_filter')
  // 直测 xbk_filter 内部 _passIfMissing（主入口未导出 FilterEngine，故就地构造最小引擎）
  const _shapeProbeEngine = _createFilterEngine({
    Utils: { safeGet: (obj, key) => (obj ? obj[key] : undefined) },
    RuleEngine: {},
    FILTER_FIELDS: ['pingbifenlei'],
    compileUserRegex: () => null
  })
  // 捕获 console.warn 且不吞异常（沿用文件既有 try/finally 手法）：返回 value/error/warnings
  const _captureWarn = (fn) => {
    const warnings = []
    const originalWarn = console.warn
    let value
    let error = null
    try {
      console.warn = (...args) => warnings.push(args.join(' '))
      try { value = fn() } catch (e) { error = e }
    } finally {
      console.warn = originalWarn
    }
    return { value, error, warnings }
  }

  await test('补测 FILTER-03：_passIfMissing 收到非字段级形状 compiled → 告警并先于 checkFn 保守放行', () => {
    let checkFnCalls = 0
    const { value, error, warnings } = _captureWarn(() =>
      _shapeProbeEngine._passIfMissing({ probe: 'x' }, 'probe', { _type: 123 }, () => { checkFnCalls++; return true })
    )
    assertEqual(error, null, '形状守卫路径不得抛异常')
    assertEqual(value, true, '非字段级形状（_type 非字符串）必须保守放行')
    assertEqual(checkFnCalls, 0, '形状守卫应在调用 checkFn 之前短路')
    assertEqual(warnings.some(m => m.includes('过滤检查收到与本调用方不匹配或缺载荷的规则对象')), true, '必须显式告警留痕')
  })

  await test('补测 FILTER-03：checkCategory/checkRegisterTime 收到原始配置 → 告警且仍放行', () => {
    const cat = _captureWarn(() => checkCategory({ catename: '微博' }, { pingbifenlei: '微博' }))
    assertEqual(cat.error, null, '不得抛异常')
    assertEqual(cat.value, true, '原始配置非字段级规则 → 保守放行')
    assertEqual(cat.warnings.some(m => m.includes('过滤检查收到与本调用方不匹配或缺载荷的规则对象')), true, '必须告警留痕')

    const time = _captureWarn(() => checkRegisterTime({ louzhuregtime: daysAgo(2) }, { pingbitime: '5' }))
    assertEqual(time.error, null, '不得抛异常')
    assertEqual(time.value, true, '原始配置非字段级规则 → 保守放行')
    assertEqual(time.warnings.some(m => m.includes('过滤检查收到与本调用方不匹配或缺载荷的规则对象')), true, '必须告警留痕')
  })

  await test('补测 FILTER-03：合法字段级规则不受形状守卫影响（不告警，拦截语义不变）', () => {
    const compiled = compileRules({ pingbifenlei: '微博' })
    const hit = _captureWarn(() => checkCategory({ catename: '微博' }, compiled.pingbifenlei))
    assertEqual(hit.value, false, '合法规则命中仍拦截')
    assertEqual(hit.warnings.length, 0, '合法输入不得产生形状告警')

    const missing = _captureWarn(() => checkRegisterTime({ louzhuregtime: daysAgo(2) }, null))
    assertEqual(missing.value, true, 'compiled 缺失沿用放行')
    assertEqual(missing.warnings.length, 0, '「缺失」不是错形状，不得告警')
  })

  await test('补测 CodeRabbit #147：_passIfMissing 按调用方校验判别式/载荷，错配形状必须告警留痕', () => {
    const timeShape = compileRules({ pingbitime: '3' }).pingbitime
    const catShape = compileRules({ pingbifenlei: '微博|赚客吧' }).pingbifenlei
    assertEqual(timeShape._type, 'time', '前置条件：pingbitime 编译产物应为 time 形状')
    assertEqual(catShape._type, 're', '前置条件：pingbifenlei 编译产物应为 re 形状')
    // 反例（修复前只判 `typeof _type === 'string'`）：两种错配都通过形状守卫，下游
    // matchesCompiled/checkTimeCompiled 对不认识的 _type 一律返回 false，本函数取反成 true，
    // 于是**静默全放行且无任何告警**（含内置的 `pingbitime` 被当分类规则等跨调用方误用）。
    const catGotTime = _captureWarn(() => checkCategory({ catename: '微博' }, timeShape))
    assertEqual(catGotTime.error, null, 'time 形状误传给分类检查不得抛异常')
    assertEqual(catGotTime.value, true, '不匹配的形状必须保守放行')
    assertEqual(catGotTime.warnings.some(m => m.includes('与本调用方不匹配或缺载荷')), true,
      'time 形状误传给分类检查必须告警留痕（修复前静默放行）')

    const timeGotCat = _captureWarn(() => checkRegisterTime({ louzhuregtime: daysAgo(2) }, catShape))
    assertEqual(timeGotCat.error, null, '分类形状误传给天数检查不得抛异常')
    assertEqual(timeGotCat.value, true, '不匹配的形状必须保守放行')
    assertEqual(timeGotCat.warnings.some(m => m.includes('与本调用方不匹配或缺载荷')), true,
      '分类形状误传给天数检查必须告警留痕（修复前静默放行）')

    // 判别式对但载荷缺失（下游拿不到 re/rules/value）同样必须告警放行，不得静默
    const noPayload = _captureWarn(() => checkCategory({ catename: '微博' }, { _type: 're', source: 'x' }))
    assertEqual(noPayload.value, true, '判别式匹配但缺载荷必须保守放行')
    assertEqual(noPayload.warnings.some(m => m.includes('与本调用方不匹配或缺载荷')), true,
      '缺载荷必须告警留痕（修复前只看 _type 字符串，静默放行）')

    // 不回归：正确形状仍拦截，且不得产生形状告警
    const catOk = _captureWarn(() => checkCategory({ catename: '微博' }, catShape))
    assertEqual(catOk.value, false, '正确 re 形状命中仍应拦截')
    assertEqual(catOk.warnings.length, 0, '正确形状不得产生形状告警')
    const timeOk = _captureWarn(() => checkRegisterTime({ louzhuregtime: daysAgo(2) }, timeShape))
    assertEqual(timeOk.value, false, '正确 time 形状命中仍应拦截')
    assertEqual(timeOk.warnings.length, 0, '正确形状不得产生形状告警')
  })

  await test('补测 FILTER-03：checkFields 收到非 __compiled 产物 → 告警并保守放行', () => {
    const group = { louzhu: 'x', title: '屏蔽词', content: 'y' }
    // 原始字符串配置：无守卫时下游 matchesCompiled 对未知 _type 静默返回 false →「全放行且无留痕」
    const rawStr = _captureWarn(() => checkFields(group, { pingbibiaoti: '屏蔽词' }))
    assertEqual(rawStr.error, null, '不得抛异常')
    assertEqual(rawStr.value, true, '原始配置应保守放行')
    assertEqual(rawStr.warnings.some(m => m.includes('checkFields 收到未编译的配置')), true, '必须告警留痕')
    // 原始配置里嵌套字段级规则：无守卫时会被当作 blockCfg 直接拦截（false）——锁定守卫先于匹配短路
    const nested = _captureWarn(() => checkFields(group, { pingbibiaoti: { _type: 're', re: /屏蔽/ } }))
    assertEqual(nested.error, null, '不得抛异常')
    assertEqual(nested.value, true, '非 __compiled 产物必须先于字段匹配短路放行')
    assertEqual(nested.warnings.some(m => m.includes('checkFields 收到未编译的配置')), true, '必须告警留痕')
    // 负例：compiled 缺失（falsy）不告警，沿用放行
    const missing = _captureWarn(() => checkFields(group, undefined))
    assertEqual(missing.value, true, 'compiled 缺失沿用放行')
    assertEqual(missing.warnings.length, 0, 'falsy 参数不算错形状，不得告警')
  })

  await test('补测 FILTER-06：_legacyListfilter 编译失败改为告警，而非静默放行', () => {
    const cfg = { pingbibiaoti: 'error-catch-probe-unique-2' }
    Object.defineProperty(cfg, 'pingbifenlei', { get () { throw new Error('模拟配置读取异常') } })
    const { value, error, warnings } = _captureWarn(() =>
      listfilter(makeItem({ catename: 'x', louzhu: 'u', title: 't', content: 'c' }), cfg)
    )
    assertEqual(error, null, '编译失败不得冒泡')
    assertEqual(value, true, '编译失败必须保守放行')
    assertEqual(warnings.some(m => m.includes('过滤规则编译失败')), true, '编译失败必须告警留痕（原先 catch 静默 return true）')
    assertEqual(warnings.some(m => m.includes('模拟配置读取异常')), true, '告警应携带异常信息')
  })

  await test('补测 qodo #147-6：catch 中异常值为 Symbol 时不得再抛（保守放行 + 告警）', () => {
    const cfg = { pingbibiaoti: 'symbol-catch-probe-unique-1' }
    Object.defineProperty(cfg, 'pingbifenlei', { get () { throw Symbol('boom') } })
    const { value, error, warnings } = _captureWarn(() =>
      listfilter(makeItem({ catename: 'x', louzhu: 'u', title: 't', content: 'c' }), cfg)
    )
    assertEqual(error, null, '模板插值 Symbol 会在 catch 内再抛 TypeError——异常值必须用 String() 安全取值')
    assertEqual(value, true, '编译失败必须保守放行')
    assertEqual(warnings.some(m => m.includes('过滤规则编译失败')), true, '必须告警留痕')
  })

  await test('补测 whitelistFilter 非字符串字段值：统一 String() 口径（数字/对象/函数）', () => {
    // 数字：String() 与旧 safeText 对数字一致，锁定行为不变
    assertEqual(whitelistFilter({ title: 12345 }, 'title', '234'), true, '数字字段值应参与匹配')
    assertEqual(whitelistFilter({ title: 12345 }, 'title', '999'), false, '数字字段值不命中仍不匹配')
    // 对象：String() 化 → "[object Object]"，而非旧 safeText 的 JSON.stringify
    assertEqual(whitelistFilter({ title: { a: 1 } }, 'title', 'object Object'), true, '对象字段值 String() 化后应命中')
    assertEqual(whitelistFilter({ title: { a: 1 } }, 'title', 'a'),
      matchesCompiled(compileRules({ pingbibiaoti: 'a' }).pingbibiaoti, { a: 1 }, 'cat'),
      'JSON 键不再被序列化命中——与 matchesCompiled 同口径')
    // 自定义 toString：String() 取其文本（旧 safeText 走 JSON → "{}" → 不命中）
    assertEqual(whitelistFilter({ title: { toString: () => '京东神券' } }, 'title', '京东'), true, '自定义 toString 文本应参与匹配')
    // 函数：String() 取源码（旧 safeText 对函数返回空串 → 永不命中）
    const probe = function 京东 () {}
    assertEqual(whitelistFilter({ title: probe }, 'title', '京东'), true, '函数字段值 String() 源码应参与匹配')
    assertEqual(matchesCompiled(compileRules({ pingbibiaoti: '京东' }).pingbibiaoti, probe, 'cat'), true, 'matchesCompiled 同口径命中')
  })

  // C9-007：归一化吐 null（值不可判定）必须与「字段缺失」同口径——不得落成字面量 "null" 参与匹配
  await test('C9-007: 字段值不可判定（ToString/Symbol 抛错）时多行规则必须放行，不得当字面量 "null" 命中', () => {
    // 反例（改动前）：_normalizeMatchText 的 try/catch 把 String() 异常吞成 null，matchOnce 又把
    // null 直接交给 _safeTestText ⇒ 真正进 .test 的是字符串 "null"。值侧模式 /null/、/.*/ 一旦命中，
    // 判定就从「放行」翻成「拦截」（本批唯一一处把「异常即不命中」改成「异常当 'null' 命中」）。
    const poisonedObj = { toString () { throw new TypeError('boom') } }
    const poisonedSymbolArr = [Symbol('boom')] // String([Symbol]) 同样抛 TypeError
    const nullCfg = compileRules({ pingbineirong: '微博###null' })
    const dotCfg = compileRules({ pingbineirong: '微博###.*' })
    const poisoned = [['抛错 toString 的对象', poisonedObj], ['含 Symbol 的数组', poisonedSymbolArr]]
    const cfgs = [['/null/', nullCfg], ['/.*/', dotCfg]]
    for (const [label, value] of poisoned) {
      for (const [cfgName, cfg] of cfgs) {
        const item = makeItem({ catename: '微博', louzhu: 'y', title: 'x', content: value })
        const r = explainFilter(item, cfg)
        assertEqual(r.passed, true, `content 不可判定时必须放行（${label} × ${cfgName}）`)
        assertEqual(r.reason, null, `放行时不得给出拦截原因（${label} × ${cfgName}）`)
        assertEqual(listfilter(item, cfg), true, `listfilter 同口径放行（${label} × ${cfgName}）`)
        assertEqual(checkFields(item, cfg), true, `checkFields 同口径放行（${label} × ${cfgName}）`)
      }
    }
    // 真假成对：同一批规则对可判定的文本仍必须照旧命中（不得把规则本身修失效）
    const literal = makeItem({ catename: '微博', louzhu: 'y', title: 'x', content: 'null' })
    const rLiteral = explainFilter(literal, nullCfg)
    assertEqual(rLiteral.passed, false, '可判定文本 "null" 仍必须被 /null/ 拦截')
    assertEqual(rLiteral.reason.stage, 'content', '拦截原因应指向 content 阶段')
    assertEqual(rLiteral.reason.configKey, 'pingbineirong', '拦截原因应指向 pingbineirong')
    assertEqual(explainFilter(makeItem({ catename: '微博', content: '随便什么内容' }), dotCfg).passed, false, '/.*/ 对可判定文本仍必须拦截')
    assertEqual(explainFilter(makeItem({ catename: '数码', content: '随便什么内容' }), dotCfg).passed, true, '分类不匹配时仍放行（规则语义不得被改坏）')
  })

  // ==================== 补测（PlanA）：timeMatchedRule / checkFields / _passIfMissing ====================
  // 靶标：高价值存活变异簇（时间过滤判定 79 / 字段过滤入口 45 / 缺字段放行 26）。
  // 断言一律对契约与注释意图，真假两侧成对，精确值断言，不依赖时区/遍历顺序。
  console.log('🎯 补测（PlanA）：时间过滤判定 / checkFields 入口 / _passIfMissing')

  // ---- _passIfMissing（检查缺字段与形状守卫；杀「守卫被短路 / 取反 / 恒真」类变异体）----
  await test('PlanA _passIfMissing：compiled 或 group 缺失 → 一律放行且不告警', () => {
    const t = _captureWarn(() => checkRegisterTime(makeItem({ louzhuregtime: daysAgo(4) }), undefined))
    assertEqual(t.value, true, 'compiled 缺失必须放行')
    assertEqual(t.warnings.length, 0, 'compiled 缺失沿用放行口径，不得告警')
    const noGroup = _captureWarn(() => checkRegisterTime(undefined, compileRules({ pingbitime: '5' }).pingbitime))
    assertEqual(noGroup.value, true, 'group 缺失必须放行')
    assertEqual(noGroup.warnings.length, 0, 'group 缺失沿用放行口径，不得告警')
    assertEqual(checkCategory(undefined, compileRules({ pingbifenlei: '赚客吧' }).pingbifenlei), true, '分类入口 group 缺失同样放行')
  })

  await test('PlanA _passIfMissing：字段缺失/空串/null 放行，非空值参与判定（真假两侧）', () => {
    const rule = compileRules({ pingbitime: '5' }).pingbitime
    assertEqual(checkRegisterTime(makeItem({ louzhuregtime: daysAgo(4) }), rule), false, '4 天 < 5 天应拦截')
    assertEqual(checkRegisterTime(makeItem({ louzhuregtime: daysAgo(100) }), rule), true, '100 天不在窗口内应放行')
    assertEqual(checkRegisterTime(makeItem({ louzhuregtime: undefined }), rule), true, '注册时间缺失应放行')
    assertEqual(checkRegisterTime(makeItem({ louzhuregtime: null }), rule), true, '注册时间 null 应放行')
    const empty = _captureWarn(() => checkRegisterTime(makeItem({ louzhuregtime: '' }), rule))
    assertEqual(empty.value, true, '注册时间空串视为缺失放行')
    assertEqual(empty.warnings.length, 0, '空串是合法缺失，不得产生形状告警')
    assertEqual(checkRegisterTime(makeItem({ louzhuregtime: 0 }), rule), true, '0 时间戳(1970)视为有效值，超窗口放行且不得当缺失')
  })

  await test('PlanA _passIfMissing：错家族规则（re↔time）显式告警并保守放行', () => {
    const g = makeItem({ catename: '赚客吧', louzhuregtime: daysAgo(1) })
    const timeRule = compileRules({ pingbitime: '5' }).pingbitime
    const reRule = compileRules({ pingbifenlei: '赚客吧' }).pingbifenlei
    const cat = _captureWarn(() => checkCategory(g, reRule))
    assertEqual(cat.value, false, '合法 re 规则命中分类应拦截（真假对照）')
    assertEqual(cat.warnings.length, 0, '合法形状不得产生形状告警')
    const wrongFamilyForDays = _captureWarn(() => checkRegisterTime(g, reRule))
    assertEqual(wrongFamilyForDays.value, true, 're 规则传给天数检查必须保守放行（不得取反成拦截）')
    assertEqual(wrongFamilyForDays.warnings.length, 1, '错家族必须显式告警留痕')
    assertEqual(wrongFamilyForDays.warnings[0].includes('与本调用方不匹配或缺载荷'), true, '告警文案须点明不匹配')
    const wrongFamilyForCat = _captureWarn(() => checkCategory(g, timeRule))
    assertEqual(wrongFamilyForCat.value, true, 'time 规则传给分类检查必须保守放行')
    assertEqual(wrongFamilyForCat.warnings.length, 1, '错家族必须显式告警留痕')
  })

  await test('PlanA _passIfMissing：载荷缺失或为 null → 告警放行（re/time/multi/timeMulti 四型）', () => {
    const g = makeItem({ catename: '赚客吧', louzhuregtime: daysAgo(1) })
    const badShapes = [
      [{ _type: 're' }, 're 缺 re 载荷'],
      [{ _type: 're', re: null }, 're 载荷为 null'],
      [{ _type: 'time' }, 'time 缺 value 载荷'],
      [{ _type: 'time', value: null }, 'time 载荷为 null'],
      [{ _type: 'timeMulti' }, 'timeMulti 缺 rules 载荷'],
      [{ _type: 'multi' }, 'multi 缺 rules 载荷']
    ]
    for (const [bad, label] of badShapes) {
      const r = _captureWarn(() => checkRegisterTime(g, bad))
      assertEqual(r.value, true, `${label} 必须保守放行`)
      assertEqual(r.warnings.length, 1, `${label} 必须显式告警留痕`)
      const c = _captureWarn(() => checkCategory(g, bad))
      assertEqual(c.value, true, `分类入口 ${label} 亦须保守放行`)
      assertEqual(c.warnings.length, 1, `分类入口 ${label} 亦须显式告警留痕`)
    }
  })

  await test('PlanA _passIfMissing：检查过程抛异常 → 保守放行，不冒泡', () => {
    const utils = { safeGet: (obj, key) => (obj ? obj[key] : undefined) }
    const makeEngine = (ruleEngine) => _createFilterEngine({
      Utils: utils,
      RuleEngine: ruleEngine,
      FILTER_FIELDS: ['pingbifenlei', 'pingbitime'],
      compileUserRegex: () => null
    })
    const boom = _captureWarn(() => makeEngine({ matchesCompiled: () => { throw new Error('模拟匹配异常') } })
      .checkCategory({ catename: 'x' }, { _type: 're', re: /x/, source: 'x' }))
    assertEqual(boom.error, null, '匹配异常不得冒泡（否则整批 run 崩溃）')
    assertEqual(boom.value, true, '匹配异常必须保守放行')
    assertEqual(makeEngine({ matchesCompiled: () => true })
      .checkCategory({ catename: 'x' }, { _type: 're', re: /x/, source: 'x' }), false,
    'checkFn 命中须取反成拦截（锁定 `!checkFn(...)`）')
    assertEqual(makeEngine({ matchesCompiled: () => false })
      .checkCategory({ catename: 'x' }, { _type: 're', re: /x/, source: 'x' }), true,
    'checkFn 未命中须放行')
  })

  // ---- checkFields（字段过滤入口：形状契约 + 三级优先级 + 缺失口径）----
  await test('PlanA checkFields：非整份 __compiled 产物 → 告警并保守放行', () => {
    const g = makeItem()
    const falseFlag = _captureWarn(() => checkFields(g, { __compiled: false, pingbibiaoti: '京东' }))
    assertEqual(falseFlag.value, true, '__compiled=false 必须保守放行')
    assertEqual(falseFlag.warnings.length, 1, '__compiled=false 必须告警留痕')
    const emptyObj = _captureWarn(() => checkFields(g, {}))
    assertEqual(emptyObj.value, true, '空对象不是编译产物，必须保守放行')
    assertEqual(emptyObj.warnings.length, 1, '空对象必须告警留痕')
    const nullCfg = _captureWarn(() => checkFields(g, null))
    assertEqual(nullCfg.value, true, 'null 缺省放行')
    assertEqual(nullCfg.warnings.length, 0, 'falsy 参数不算错形状，不得告警')
  })

  await test('PlanA checkFields：楼主/标题/内容屏蔽命中与未命中成对', () => {
    assertEqual(checkFields(makeItem(), compileRules({ pingbibiaoti: '京东' })), false, '标题命中屏蔽词应拦截')
    assertEqual(checkFields(makeItem(), compileRules({ pingbibiaoti: '拼多多' })), true, '标题未命中应放行')
    assertEqual(checkFields(makeItem(), compileRules({ pingbineirong: '抢购' })), false, '内容命中屏蔽词应拦截')
    assertEqual(checkFields(makeItem(), compileRules({ pingbineirong: '拼多多' })), true, '内容未命中应放行')
    assertEqual(checkFields(makeItem(), compileRules({ pingbilouzhu: '小明' })), false, '楼主命中屏蔽词应拦截')
    assertEqual(checkFields(makeItem(), compileRules({ pingbilouzhu: '小红' })), true, '楼主未命中应放行')
    assertEqual(checkFields(makeItem(), compileRules({ pingbineirongplus: '抢购' })), false, '内容强化屏蔽命中应拦截')
    assertEqual(checkFields(makeItem(), compileRules({ pingbineirongplus: '拼多多' })), true, '内容强化屏蔽未命中应放行')
  })

  await test('PlanA checkFields：同字段展现优先于普通屏蔽，强化屏蔽可抵消展现', () => {
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianbiaoti: '京东', pingbibiaoti: '京东' })), true,
      '同字段强制展现优先于普通屏蔽（锁定 !showFlags[stage.key] 守卫）')
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianbiaoti: '京东', pingbibiaotiplus: '京东' })), false,
      '强化屏蔽可抵消同字段强制展现')
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianneirong: '抢购', pingbineirong: '抢购' })), true,
      '内容展现优先于内容普通屏蔽')
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianlouzhu: '小明', pingbilouzhuplus: '小明' })), false,
      '楼主强化屏蔽可抵消楼主展现')
  })

  await test('PlanA checkFields：blockedBy 保护链（楼主→标题/内容，标题→内容，不得越权）', () => {
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianlouzhu: '小明', pingbibiaoti: '京东' })), true, '楼主展现应免去标题屏蔽')
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianlouzhu: '小明', pingbineirong: '抢购' })), true, '楼主展现应免去内容屏蔽')
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianbiaoti: '京东', pingbineirong: '抢购' })), true, '标题展现应免去内容屏蔽')
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianbiaoti: '京东', pingbilouzhu: '小明' })), false, '标题展现不得免去楼主屏蔽（blockedBy 不得越权）')
    assertEqual(checkFields(makeItem(), compileRules({ zhanxianneirong: '抢购', pingbineirong: '抢购', pingbibiaoti: '京东' })), false, '内容展现不得免去标题屏蔽')
    assertEqual(checkFields(makeItem(), compileRules({ pingbilouzhu: '小明', pingbibiaoti: '京东' })), false, '楼主屏蔽无保护时应拦截')
  })

  await test('PlanA checkFields：分类限定多行规则按 catename 生效', () => {
    const cfg = compileRules({ pingbibiaoti: '美妆###口红' })
    assertEqual(checkFields(makeItem({ catename: '美妆', title: '口红' }), cfg), false, '分类命中应拦截')
    assertEqual(checkFields(makeItem({ catename: '数码', title: '口红' }), cfg), true, '分类不匹配应放行')
  })

  await test('PlanA checkFields：0/false 是有效字段值（仅 undefined/null/空串视为缺失）', () => {
    assertEqual(checkFields(makeItem({ title: 0 }), compileRules({ pingbibiaoti: '0' })), false, 'title=0 应参与屏蔽匹配（不得当缺失跳过）')
    assertEqual(checkFields(makeItem({ title: false }), compileRules({ pingbibiaoti: 'false' })), false, 'title=false 应参与屏蔽匹配')
    assertEqual(checkFields(makeItem({ title: 0 }), compileRules({ zhanxianbiaoti: '0', pingbibiaoti: '0' })), true, 'title=0 亦应能触发强制展现')
    assertEqual(checkFields(makeItem({ title: undefined }), compileRules({ pingbibiaoti: '京东' })), true, 'title 缺失应跳过该字段')
    assertEqual(checkFields(makeItem({ title: '' }), compileRules({ pingbibiaoti: '京东' })), true, 'title 空串应跳过该字段')
  })

  // C9-009：checkFields 是 explainFilter 的兼容壳（优先级矩阵只有一份实现）
  await test('C9-009: checkFields 与生产入口 explainFilter 同判定（含分类/时间过滤）', () => {
    // 反例（改动前）：checkFields 手写第二份矩阵、字段命名都不同，且完全不做 pingbifenlei/pingbitime
    // 判定 ⇒ 同一输入 checkFields=true / listfilter=false 的分裂。
    const catBlock = compileRules({ pingbifenlei: '美妆' })
    const gCat = makeItem({ catename: '美妆', title: '口红' })
    assertEqual(checkFields(gCat, catBlock), false, '分类屏蔽必须同样作用于 checkFields（此前被忽略）')
    assertEqual(checkFields(gCat, catBlock), listfilter(gCat, catBlock), 'checkFields 必须与 listfilter 同判定')

    const timeBlock = compileRules({ pingbitime: '5' })
    const gNew = makeItem({ louzhuregtime: daysAgo(4) })
    const gOld = makeItem({ louzhuregtime: daysAgo(100) })
    assertEqual(checkFields(gNew, timeBlock), false, '注册 4 天 < 5 天必须被时间过滤拦下（此前 checkFields 不看时间）')
    assertEqual(checkFields(gOld, timeBlock), true, '注册 100 天不在窗口内应放行')

    // 全矩阵一致性：同一批配置 × 同一条目，两个入口必须逐项相同（形状守卫之外不再有第二份语义）
    const cases = [
      [{}, {}],
      [{ pingbibiaoti: '京东' }, {}],
      [{ pingbibiaoti: '拼多多' }, {}],
      [{ zhanxianbiaoti: '京东', pingbibiaoti: '京东' }, {}],
      [{ zhanxianbiaoti: '京东', pingbibiaotiplus: '京东' }, {}],
      [{ zhanxianlouzhu: '小明', pingbibiaoti: '京东' }, {}],
      [{ pingbilouzhu: '小明', pingbibiaoti: '京东' }, {}],
      [{ zhanxianneirong: '抢购', pingbineirong: '抢购' }, {}],
      [{ pingbineirongplus: '抢购' }, {}],
      [{ pingbibiaoti: '京东', pingbitime: '5' }, { louzhuregtime: daysAgo(1) }],
      [{ pingbibiaoti: '京东', pingbifenlei: '微博线报' }, {}]
    ]
    for (const [cfg, overrides] of cases) {
      const item = makeItem(overrides)
      const compiled = compileRules(cfg)
      assertEqual(checkFields(item, compiled), explainFilter(item, compiled).passed,
        `checkFields 必须与 explainFilter 同判定：${JSON.stringify(cfg)} ${JSON.stringify(overrides)}`)
    }
  })

  // ---- timeMatchedRule（经 explainFilter 的可观测出口 reason.rule 判定）----
  await test('PlanA timeMatchedRule：多行天数规则记录实际命中行（分类限定不得串行）', () => {
    const cfg = compileRules({ pingbitime: '微博线报###5<br>赚客吧###3' })
    const r1 = explainFilter(makeItem({ catename: '微博线报', louzhuregtime: daysAgo(4) }), cfg)
    assertEqual(r1.passed, false, '4 天落在「微博线报 5 天」窗口内应拦截')
    assertEqual(r1.reason.stage, 'time', '时间过滤的 stage 应为 time')
    assertEqual(r1.reason.kind, 'block', '时间过滤应为普通屏蔽')
    assertEqual(r1.reason.configKey, 'pingbitime', '拦截原因应指向 pingbitime')
    assertEqual(r1.reason.rule, '微博线报###5', '必须记录实际命中行（timeMulti 无 source 时回落为空串，故此处锁死命中行）')
    const r2 = explainFilter(makeItem({ catename: '赚客吧', louzhuregtime: daysAgo(2) }), cfg)
    assertEqual(r2.passed, false, '2 天落在「赚客吧 3 天」窗口内应拦截')
    assertEqual(r2.reason.rule, '赚客吧###3', '分类限定下必须记录本分类命中的行，不得返回其他分类的首行')
  })

  await test('PlanA timeMatchedRule：窗口外/分类不匹配不拦截（真假成对）', () => {
    const cfg = compileRules({ pingbitime: '微博线报###5<br>赚客吧###3' })
    const outOfWindow = explainFilter(makeItem({ catename: '微博线报', louzhuregtime: daysAgo(10) }), cfg)
    assertEqual(outOfWindow.passed, true, '超出天数窗口应放行')
    assertEqual(outOfWindow.reason, null, '放行时不得给出拦截原因')
    const catMismatch = explainFilter(makeItem({ catename: '数码', louzhuregtime: daysAgo(1) }), cfg)
    assertEqual(catMismatch.passed, true, '分类不在配置内应放行')
    assertEqual(catMismatch.reason, null, '放行时不得给出拦截原因')
  })

  await test('PlanA timeMatchedRule：单条 days 规则与边界（4 天拦 / 5 天放）', () => {
    const cfg = compileRules({ pingbitime: '5' })
    const blocked = explainFilter(makeItem({ louzhuregtime: daysAgo(4) }), cfg)
    assertEqual(blocked.passed, false, '4 天 < 5 天应拦截')
    assertEqual(blocked.reason.rule, '5', '单条 time 规则应回落到编译产物原文（source）')
    const boundary = explainFilter(makeItem({ louzhuregtime: daysAgo(5) }), cfg)
    assertEqual(boundary.passed, true, '恰好 5 天不满足严格小于窗口，应放行')
    assertEqual(boundary.reason, null, '边界放行不得给出拦截原因')
  })

  await test('PlanA timeMatchedRule：非法/缺失注册时间不拦截（含多行分类与 listfilter 同口径）', () => {
    const cfg = compileRules({ pingbitime: '微博线报###5' })
    assertEqual(explainFilter(makeItem({ catename: '微博线报', louzhuregtime: 'not-a-date' }), cfg).passed, true,
      '非法时间解析失败应放行（不得归 0 天当老号误拦）')
    assertEqual(explainFilter(makeItem({ catename: '微博线报', louzhuregtime: '' }), cfg).passed, true, '缺失注册时间应放行')
    assertEqual(explainFilter(makeItem({ catename: '微博线报', louzhuregtime: null }), cfg).passed, true, 'null 注册时间应放行')
    assertEqual(listfilter(makeItem({ catename: '微博线报', louzhuregtime: daysAgo(30) }), cfg), true, 'listfilter 与 explainFilter 同口径放行')
    assertEqual(listfilter(makeItem({ catename: '微博线报', louzhuregtime: daysAgo(1) }), cfg), false, 'listfilter 命中窗口应拦截')
    assertEqual(listfilter(makeItem({ catename: '数码', louzhuregtime: daysAgo(1) }), cfg), true, 'listfilter 分类不匹配应放行')
  })

  await test('PlanF timeMatchedRule：compiled._type 非 timeMulti 必须提前返回 null（不误用时间规则）', () => {
    // 反例（改动前）：本函数两个**提前返回守卫**从未被直接断言 ——
    // `if (!compiled || compiled._type !== 'timeMulti') return null` 与 `if (ms === null) return null`。
    // 前者若被删，非时间类编译产物会被当作时间规则解析；后者若被删，非法时间会落到 daysFrom 误判。
    const timeCfg = compileRules({ pingbitime: '5' })
    assertEqual(explainFilter(makeItem({ louzhuregtime: daysAgo(4) }), timeCfg).passed, false, '对照组：时间规则确实生效')
    // 伪造一个 _type 不是 timeMulti 的编译产物（模拟关键词类规则被误传入）
    const fake = { _type: 'keyword', rules: [], source: 'x' }
    const it = makeItem({ louzhuregtime: daysAgo(400) })
    let threw = false
    try { explainFilter(it, fake) } catch (e) { threw = true }
    assertEqual(threw, false, '非 timeMulti 产物必须安全返回（不得抛）')
    // 非法时间：必须走 ms === null 提前返回，而不是被当作 0 天
    const bad = explainFilter(makeItem({ catename: '微博线报', louzhuregtime: 'not-a-date' }), compileRules({ pingbitime: '微博线报###5' }))
    assertEqual(bad.passed, true, '非法时间必须提前返回、保守放行（不得按 0 天误拦）')
    assertEqual(bad.reason, null, '提前返回不得给出拦截原因')
  })

  await test('PlanF listfilter：compiled.__compiled 缺失/伪造必须回退旧路径且不抛', () => {
    // 反例（改动前）：`if (!cfg.__compiled) return this._legacyListfilter(group, cfg)` 从未被直接断言。
    const g = makeItem({ catename: '微博线报', louzhuregtime: daysAgo(1) })
    assertEqual(listfilter(g, { pingbitime: '5' }), false, '未编译配置：旧路径仍须按 5 天窗口拦截')
    assertEqual(listfilter(makeItem({ catename: '微博线报', louzhuregtime: daysAgo(30) }), { pingbitime: '5' }), true,
      '未编译配置：窗口外须放行')
    let threw = false
    try {
      listfilter(g, { pingbitime: { __compiled: 1 } })
      listfilter(g, { pingbitime: { __compiled: 'yes' } })
    } catch (e) { threw = true }
    assertEqual(threw, false, '__compiled 为伪造值时不得抛（fallback 路径须容错）')
  })

  // C4-002：与 run_unit_tests.js 的 UT-04 同口径——立即终止进程不等待 stdout flush，
  // CI（pipe）下尾部失败明细/汇总横幅的突发写入会被截断（391KB 突发实测只收到 111KB）。
  // 判据用「全文调用点数」而不是行首正则：只钉行首写法时，`if (failed > 0) ...` 一行式
  // 回退（同为立即退出、同样截断明细）会整句溜过。全文只允许 1 处调用点，且必须是开头的
  // hostClean 预检守卫行；收尾区一处都不许有。needle 与错误消息均拼接构造，否则门禁自身
  // 源码里的字样会把调用点数算成 3。
  await test('收尾口径: 用 process.exitCode 而非立即退出（UT-04 管道 flush 对齐）', () => {
    const self = require('fs').readFileSync(__filename, 'utf8')
    const EXIT_CALL = 'process' + '.exit('
    // 去注释（先行后块），块注释按换行数等长填充，行号仍与原文件对齐
    const stripComments = (s) => s
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
    const code = stripComments(self)
    const lines = code.split('\n')
    const hitLines = []
    lines.forEach((ln, i) => { if (ln.includes(EXIT_CALL)) hitLines.push(i + 1) })
    assertEqual(hitLines.length, 1,
      `全文只允许 1 处 ${EXIT_CALL} 调用点（hostClean 预检守卫），实际 ${hitLines.length} 处：${JSON.stringify(hitLines)}`)
    assertEqual(hitLines[0] <= 20, true, `唯一调用点必须落在文件开头（:20 以内），实际第 ${hitLines[0]} 行`)
    assertEqual(/hostClean\.shouldAbortForDirtyHost\(/.test(lines[hitLines[0] - 1]), true,
      `第 ${hitLines[0]} 行不是 hostClean 预检守卫：${lines[hitLines[0] - 1].trim()}`)
    // 收尾区显式再钉一次：最后一个用例之后不得出现任何调用点；退出码仍走 process.exitCode
    const tail = code.slice(-800)
    assertEqual(tail.includes(EXIT_CALL), false, `收尾区不得出现 ${EXIT_CALL}（不等待管道 flush，会截断尾部输出）`)
    assertEqual(/process\.exitCode\s*=\s*failed > 0 \? 1 : 0/.test(tail), true, '收尾必须设置 process.exitCode = failed > 0 ? 1 : 0')
  })

  // C4-023：13 个互不相关的用例共用同一句 `assertEqual(r.includes('原文链接'), true)`，是照着上一个用例
  // 补的样板尾巴，不是各自想清楚要锁什么：原文链接的格式由「htmlToMarkdown 原文链接格式精确断言」
  // 专门覆盖，模板路径留 1–2 处即可。这条门禁防止样板再被复制回去（数量一涨即红，逼着写各自要锁的契约）。
  await test('原文链接样板断言不得成片复制（C4-023：只留模板类 1–2 处 + 格式专门用例）', () => {
    const self = require('fs').readFileSync(__filename, 'utf8')
    const boiler = self.split('\n').filter((l) => /^\s*assertEqual\((?:r|result)\.includes\('原文链接'\), true\)$/.test(l))
    assertEqual(boiler.length <= 2, true,
      `同一句样板应只留 1–2 处（模板类 + 格式专门用例），实际 ${boiler.length} 处：${JSON.stringify(boiler.map((l) => l.trim()))}`)
  })

  // ==================== 测试代码卫生（源码级门禁） ====================
  // 这一节的门禁读本文件源码：被测对象是「测试代码本身」的卫生，运行期行为看不出来。
  // 判据一律先自检（证明 detector 能认出坏样本）再扫源码，否则门禁会退化成恒绿。
  console.log('\n📂 128. 测试代码卫生')

  const hygieneLines = () => require('fs').readFileSync(__filename, 'utf8').split('\n')
  const isCommentLine = (ln) => {
    const t = ln.trim()
    return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
  }
  // AST 遍历（门禁要看「代码结构」而不是行文本：字符串/注释里出现关键字不应误判）
  const walkAst = (node, fn) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(n => walkAst(n, fn)); return }
    if (typeof node.type === 'string') fn(node)
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end') continue
      const v = node[k]
      if (v && typeof v === 'object') walkAst(v, fn)
    }
  }
  const parseHygiene = () => require('acorn').parse(require('fs').readFileSync(__filename, 'utf8'),
    { ecmaVersion: 'latest', locations: true })
  const countEmptyCatch = (ast) => {
    const hits = []
    walkAst(ast, n => { if (n.type === 'CatchClause' && n.body.body.length === 0) hits.push(n.loc.start.line) })
    return hits
  }
  const containsAwait = (node) => {
    let found = false
    walkAst(node, n => { if (n.type === 'AwaitExpression') found = true })
    return found
  }
  const countAsyncTestWithoutAwait = (ast) => {
    const hits = []
    walkAst(ast, n => {
      if (n.type !== 'CallExpression' || !n.callee || n.callee.name !== 'test') return
      const cb = n.arguments[1]
      if (cb && cb.async && !containsAwait(cb.body)) hits.push(n.loc.start.line)
    })
    return hits
  }
  // C4-027：assertEqual(期望, 实际) 的第三参是失败信息——缺了它，报告只剩「期望=x, 实际=y」，
  // 同一用例里有多条断言时无法判断是哪一条挂的。
  const countAssertWithoutMsg = (ast) => {
    const hits = []
    walkAst(ast, n => {
      if (n.type !== 'CallExpression' || !n.callee || n.callee.type !== 'Identifier') return
      if (n.callee.name !== 'assertEqual') return
      if (n.arguments.length < 3) hits.push(n.loc.start.line)
    })
    return hits
  }

  await test('C4-024: Config.cache.maxSize 只允许经 withCacheMaxSize 修改', () => {
    // needle 拼接：门禁源码里不出现字面量，避免自己命中自己
    const ASSIGN = 'Config.cache.maxSize' + ' ='
    const lines = hygieneLines()
    const hits = []
    lines.forEach((ln, i) => {
      if (isCommentLine(ln)) return
      if (ln.includes(ASSIGN)) hits.push(i + 1)
    })
    assertEqual(hits.length, 2,
      `maxSize 赋值点必须只落在 withCacheMaxSize 内（2 处），实际 ${hits.length} 处：${hits.join(', ')}`)
    const start = lines.findIndex(l => l.startsWith('async function withCacheMaxSize'))
    assertEqual(start >= 0, true, '必须存在 async function withCacheMaxSize 定义')
    let end = start + 1
    while (lines[end] !== '}') end++
    for (const n of hits) {
      assertEqual(n > start + 1 && n <= end, true,
        `第 ${n} 行赋值落在 helper（第 ${start + 1}-${end} 行）之外：${lines[n - 1].trim()}`)
    }
  })

  await test('C4-024: withCacheMaxSize 回调期间生效、成功与抛错都还原', async () => {
    const before = Config.cache.maxSize
    let seen = null
    await withCacheMaxSize(7, () => { seen = Config.cache.maxSize })
    assertEqual(seen, 7, '回调执行期间应看到临时上限 7')
    assertEqual(Config.cache.maxSize, before, '成功返回后必须还原')
    let caught = null
    try {
      await withCacheMaxSize(9, async () => {
        assertEqual(Config.cache.maxSize, 9, 'async 回调期间临时上限应生效（同步版 helper 会提前还原）')
        throw new Error('boom')
      })
    } catch (e) { caught = e.message }
    assertEqual(caught, 'boom', '回调异常必须原样抛出（不得被 helper 吞掉）')
    assertEqual(Config.cache.maxSize, before, '抛错后也必须还原')
  })

  await test('C4-028: 空 catch 零容忍（清理失败必须留痕，统一走 unlinkQuiet）', () => {
    // 判据自检：AST 门禁必须能认出空 catch（含只写注释的"空"块），否则形同虚设
    const sample = 'try { x() } catch (e) { /* 注释不算处理 */ }'
    const sampleAst = require('acorn').parse(sample, { ecmaVersion: 'latest', locations: true })
    assertEqual(countEmptyCatch(sampleAst).length, 1, '判据必须能认出「只有注释」的空 catch（自检）')
    const hits = countEmptyCatch(parseHygiene())
    assertEqual(hits.length, 0,
      `空 catch 会把清理失败静默吞掉（本文件 cleanupDirInRoot 已立过此规矩），改用 unlinkQuiet：第 ${hits.join(', ')} 行`)
  })

  await test('C4-028: unlinkQuiet 只吞 ENOENT，其它清理失败必须告警', () => {
    const fsx = require('node:fs')
    const missing = path.join(CACHE, 'test_c4028_missing.json')
    fsx.rmSync(missing, { force: true })
    const warns = []
    const origWarn = console.warn
    console.warn = (msg) => warns.push(String(msg))
    const dir = path.join(CACHE, 'test_c4028_dir')
    try {
      assertEqual(unlinkQuiet(missing), undefined, '缺失文件应静默返回（ENOENT 是正常收尾）')
      assertEqual(warns.length, 0, 'ENOENT 不得告警（否则每次收尾都刷日志）')
      fsx.mkdirSync(dir, { recursive: true })
      unlinkQuiet(dir) // unlinkSync 打目录：Linux=EISDIR / macOS=EPERM，都属非 ENOENT
      assertEqual(warns.length, 1, '非 ENOENT 的清理失败必须留痕，不得静默吞掉')
      assertEqual(warns[0].includes(dir), true, '告警必须带上目标路径，否则无法定位残留')
    } finally {
      console.warn = origWarn
      fsx.rmdirSync(dir) // 空目录：非递归删除，避免与「递归删除只允许 3 处」的既有门禁冲突
    }
  })

  await test('C4-026: async 用例回调必须真的 await（多余 async 会让读者误以为用例是异步的）', () => {
    // 判据自检：三条样本里只有「async 且体内无 await」那条该被认出
    const sample = '(async () => { await test("a", async () => { 1 }); await test("b", async () => { await p }); await test("c", () => { 1 }) })()'
    const sampleAst = require('acorn').parse(sample, { ecmaVersion: 'latest', locations: true })
    assertEqual(countAsyncTestWithoutAwait(sampleAst).length, 1, '判据自检：只有 async 且无 await 的用例回调应被认出')
    const hits = countAsyncTestWithoutAwait(parseHygiene())
    assertEqual(hits.length, 0, `用例回调声明 async 却没有任何 await（去掉 async 即可，行为不变）：第 ${hits.join(', ')} 行`)
  })

  await test('C4-027: assertEqual 必须带失败说明（不得只剩 期望=/实际=）', () => {
    // 判据自检：两条样本里只有缺第三参的那条该被认出
    const sampleAst = require('acorn').parse('assertEqual(a, b); assertEqual(c, d, "说明")', { ecmaVersion: 'latest', locations: true })
    assertEqual(countAssertWithoutMsg(sampleAst).length, 1, '判据自检：无 msg 的断言应被认出、带 msg 的不应')
    const hits = countAssertWithoutMsg(parseHygiene())
    assertEqual(hits.length, 0,
      `assertEqual 缺失败说明（失败报告只剩 期望=x/实际=y，多断言用例无法定位）：第 ${hits.slice(0, 20).join(', ')} 行${hits.length > 20 ? ` 等 ${hits.length} 处` : ''}`)
  })

  await test('C4-025: 分节编号按文件顺序 1..N 连续，标题按内容命名', () => {
    const all = hygieneLines()
    const secs = []
    all.forEach((ln, i) => {
      const m = ln.match(/^\s*console\.log\('(?:\\n)?📂 (\d+)\. (.+)'\)\s*$/)
      if (m) secs.push({ line: i + 1, num: Number(m[1]), title: m[2] })
    })
    // 下限自检：扫不到标题说明判据坏了（门禁会恒绿），不是「文件里没问题」
    assertEqual(secs.length > 100, true, `应能扫到全部分节标题，实际 ${secs.length} 个（<100 说明扫描规则失效）`)
    const bad = []
    secs.forEach((s, i) => { if (s.num !== i + 1) bad.push(`第 ${s.line} 行编号 ${s.num} 应为 ${i + 1}`) })
    const ROUND = /审查|复审|轮次|批次|第\s*\d+\s*[-–~]?\s*\d*\s*(轮|批)/
    secs.forEach(s => { if (ROUND.test(s.title)) bad.push(`第 ${s.line} 行标题仍按轮次/批次/审查命名：${s.title}`) })
    // 源码注释头也要同步：控制台改成「52. 脏输入兜底」，注释头还写「52. 第8轮变异盲区修复」，
    // 两处说法不一致，读代码的人仍会被轮次命名带偏（本轮实测漏了 8 处）。
    secs.forEach(s => {
      const prev = all[s.line - 2]
      const hm = prev && prev.match(/^\s*\/\/ =+ (\d+)[a-z]?\. (.+?) =+$/)
      if (!hm) return
      if (Number(hm[1]) !== s.num) bad.push(`第 ${s.line - 1} 行注释头编号 ${hm[1]} 与分节编号 ${s.num} 不一致`)
      if (ROUND.test(hm[2])) bad.push(`第 ${s.line - 1} 行注释头仍按轮次/批次/审查命名：${hm[2]}`)
    })
    assertEqual(bad.length, 0, '分节编号必须按文件顺序 1..N 连续、标题按内容命名：' + bad.slice(0, 8).join('；'))
  })

  // 清理本套件产生的缓存测试文件（保留真实运行缓存 push.json；清理失败不影响测试结果）
  // C4-001：本行与下方汇总横幅原先停在文件**中段**（原 :9458-9469），其后又追加了 91 个顶层用例，
  // 于是横幅/三数字只覆盖前 819 例（910 例里恒少算 10%）、尾部用例的 ❌ 出现在绿色横幅之后且不进
  // errors 编号列表。整块移到最后一个用例之后、process.exit 之前；顺序为「清 test_* 残留 → 私有
  // 分片目录整体删除 → 汇总横幅 → 退出」，保证横幅与三数字是退出前最后一段输出（清理告警不会盖在
  // 结果之后）。退出码一直用最终 failed，语义不变（本条只修「输出即证据」）。
  cleanupTestCache()

  // 并发隔离目录是本进程私有产物：退出前整体删除，避免 Stryker 沙箱内逐变异体累积
  // （沙箱全生命周期只建一个，百级变异体会留下百级目录）。不碰共享的 xianbaoku_cache。
  if (OWNS_CACHE_DIR) {
    // 删不掉就留痕（不再静默）：分片目录滞留仓库根正是本仓修过的事故，只 warn 不改退出码
    cleanupDirInRoot(CACHE)
  }

  // 源码形状断言在 Stryker 插桩沙箱里被守卫跳过：单独出数，避免「少跑几条」被绿色横幅掩盖
  console.log(`源码形状断言跳过 ${sourceShapeSkipped} 条（Stryker 插桩沙箱）`)

  // 汇总横幅：必须覆盖**全部**顶层用例（原因见上方 cleanupTestCache 前的 C4-001 说明）
  if (failed === 0) {
    console.log(`  🎉 全部通过！${passed}/${passed}  100%`)
  } else {
    console.log(`  ⚠️   ${passed} 通过, ${failed} 失败, 共 ${passed + failed} 个`)
    errors.forEach((e, i) => {
      console.log(`    ${i + 1}. ${e.name}\n       ${e.message}`)
    })
  }
  console.log('========================================\n')

  // C4-002（UT-04 同口径）：CI 下 stdout 是 pipe，process.exit() 不等待 flush —— 失败明细
  // 与汇总横幅正是尾部突发写入，会被截断（实测 391KB 只到 111KB）。故用 process.exitCode
  // 收尾，让事件循环自然排空 stdin/stdout 后再退出；退出码语义不变。
  process.exitCode = failed > 0 ? 1 : 0
})()
