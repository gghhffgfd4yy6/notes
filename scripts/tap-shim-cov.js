'use strict'
// TAP 档 dry run 的子进程覆盖合并辅助层（从 tap-shim.js 拆出）：
// 只做「读 mkdtemp 私有目录里的 <pid>.json 并累加进父进程 coverage」这一件事；
// 路径来源 = tap-shim 建的临时目录 + 该目录 readdir 枚举，无外部输入。
// Codacy 的 non-literal fs / object-injection 静态告警在该形态上是误报，按
// scripts/tap-shim-diag.js 的拆模块口径单独登记排除（见 .codacy.yml）。
const fs = require('node:fs')
const path = require('node:path')

function mergeCoverageCounts (dst, src) {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return
  for (const [mutantId, count] of Object.entries(src)) {
    const n = Number(count)
    if (!Number.isFinite(n) || n <= 0) continue
    dst[mutantId] = (dst[mutantId] || 0) + n // nosemgrep（mutantId 来自 Stryker 插桩生成的当前 coverage 对象，不是外部键）
  }
}

// 把子进程写出的覆盖文件合并进父进程 coverage 对象：
//   - static 按 mutation id 累加（同一 mutant 在父子两处各命中若干次 ⇒ 总共命中次数）；
//   - perTest 按当前测试 id 分桶（dry run 里 tap-runner 不设 currentTestId，实际通常为空；
//     但若插桩代码或将来设置了，也要按 testId 各自合并，不能混进 static）。
// 每个子进程只写它自己的覆盖（不写它孙进程的），所以目录里每个文件只合并一次，不重复计数。
function mergeChildCoverage (parsed, childCovDir) {
  if (!childCovDir) return
  try {
    const names = fs.readdirSync(childCovDir) // nosemgrep（childCovDir = mkdtemp 私有目录，无外部输入）
    let cov = parsed.mutantCoverage
    for (const name of names) {
      // 以点开头的是桥的临时文件；只读完成的 .json（<pid>.json 形态）
      if (!name.endsWith('.json') || name.startsWith('.')) continue
      let child
      try {
        child = JSON.parse(fs.readFileSync(path.join(childCovDir, name), 'utf8')) // nosemgrep（childCovDir = mkdtemp 私有目录，name 来自其 readdir 枚举）
      } catch {
        // 单个坏文件（写了一半被读、或子进程是旧版本写的）跳过，不影响其它文件与最终 JSON。
        continue
      }
      if (!child || typeof child !== 'object') continue
      if (!cov || typeof cov !== 'object' || Array.isArray(cov)) {
        cov = { static: {}, perTest: {} }
        parsed.mutantCoverage = cov
      }
      if (!cov.static || typeof cov.static !== 'object' || Array.isArray(cov.static)) cov.static = {}
      if (!cov.perTest || typeof cov.perTest !== 'object' || Array.isArray(cov.perTest)) cov.perTest = {}
      mergeCoverageCounts(cov.static, child.static)
      if (child.perTest && typeof child.perTest === 'object' && !Array.isArray(child.perTest)) {
        for (const [testId, perTestCoverage] of Object.entries(child.perTest)) {
          if (!cov.perTest[testId] || typeof cov.perTest[testId] !== 'object') cov.perTest[testId] = {} // nosemgrep（testId 来自 Stryker 当前 coverage 对象，不是外部键）
          mergeCoverageCounts(cov.perTest[testId], perTestCoverage) // nosemgrep（同上：testId 来自 Stryker 当前 coverage 对象）
        }
      }
    }
  } catch {
    // 桥是纯增益路径：读目录/合并任何异常都只损失「子进程那份覆盖」，绝不拖垮本进程的
    // tapPoints/退出码/已有 coverage 输出（仍写回 hook 落的原 JSON，行为退回无桥）。
  }
}

module.exports = { mergeCoverageCounts, mergeChildCoverage }
