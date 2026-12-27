'use strict'
// ============================================================
// TAP 档 dry run 的子进程覆盖桥（**只在子进程里**由 NODE_OPTIONS 预加载）
//
// 背景：`stryker.tap.config.js` 的 tap-runner 只给「被测文件进程」预加载覆盖率 hook；
//   测试文件自己 spawn 的 node 子进程（`test_utils_pure.js` 的 `execFileSync(node, ['-e', probe])`
//   在子进程里 `require('./xbk_function_v3')` 就是典型）不带 hook ⇒ 子进程里执行到的变异体
//   覆盖写不回父进程 ⇒ perTest 归因不到 ⇒ TAP 档把这些变异体判成 NoCoverage、不跑任何测试。
//
// 机制（纯附加，不改被测代码语义/可观察行为）：
//   1) `scripts/tap-shim.js` 在 dry run 里为**当前测试进程**建一个私有临时目录
//      `XBK_TAP_CHILD_COV_DIR`，并把本文件以 `--require=<绝对路径>` 追加进 `NODE_OPTIONS`
//      （NODE_OPTIONS 被 spawn 的子进程继承 ⇒ 孙进程也会被预加载，逐层递归）。
//   2) 本文件只在进程 `exit` 时读 `global[STRYKER_NAMESPACE].mutantCoverage`（instrumenter 写入的
//      `{ static, perTest }`），非空就原子落到 `$XBK_TAP_CHILD_COV_DIR/<pid>-<tid>.json`
//      （threadId 主线程 0）：worker_threads 与主线程**同 pid**，只用 pid 会互相覆盖丢一份覆盖。
//      没有覆盖（没 require 被插桩文件）⇒ 不写文件；任何异常都被吞掉，**绝不改退出码/输出**。
//   3) 父测试进程 `exit` 时（tap-shim 的 exit handler，晚于 hook.cjs 的 finalCleanup）把目录里
//      所有子进程覆盖**按 mutation id 累加**合并进自己那份 `stryker-output-<pid>.json` 的
//      `mutantCoverage`（static→static、perTest→perTest），再由 tap-runner 读到。
//      每个子进程只写自己的覆盖（不合并它的孙进程）⇒ 每个文件只被父进程合并一次，不会重复计数。
// ============================================================
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { threadId } = require('node:worker_threads')

const covDir = process.env.XBK_TAP_CHILD_COV_DIR
const isDryRun = process.env.STRYKER_DRY_RUN === 'true'

function isNonEmptyObject (value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
}

if (covDir && isDryRun) {
  process.on('exit', () => {
    try {
      const namespace = process.env.STRYKER_NAMESPACE || '__stryker__'
      const stryker = Reflect.get(globalThis, namespace)
      const cov = stryker && stryker.mutantCoverage
      if (!cov || typeof cov !== 'object') return
      const staticCov = isNonEmptyObject(cov.static) ? cov.static : null
      const perTestCov = isNonEmptyObject(cov.perTest) ? cov.perTest : null
      if (!staticCov && !perTestCov) return
      const payload = JSON.stringify({
        pid: process.pid,
        threadId,
        static: staticCov || {},
        perTest: perTestCov || {}
      })
      // 唯一文件名 + 先写临时文件再 rename：同目录并发写不会看到半个 JSON；
      // 临时名前点开头，父进程只读 *.json，不会把临时文件算进去。
      // 文件名带 threadId：worker_threads 与主线程同 pid，仅用 pid 会互覆盖（丢一份覆盖）。
      const suffix = `${process.pid}-${threadId}`
      const target = path.join(covDir, `${suffix}.json`)
      const tmp = path.join(covDir, `.${suffix}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`)
      // 本文件按 .codacy.yml 整文件排除（non-literal fs / object-injection 属误报；行内 nosemgrep
      // 对这两类无效，勿再加——见 .codacy.yml 的 P1/S2 段实测口径）。
      fs.writeFileSync(tmp, payload)
      fs.renameSync(tmp, target)
    } catch {
      // 桥是纯附加通道：目录被清理/磁盘满/权限问题都不得影响子进程的退出码与输出。
    }
  })
}
