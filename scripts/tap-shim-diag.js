'use strict'

// tap-shim 的诊断落盘（2026-11-15）：把被测测试文件自己的 stdout/stderr 另存一份，
// 供 CI 的 dry run 失败时定位是哪条断言。
//
// 为什么单独成文件：本模块的两处 fs 调用都是「运行期拼路径」（目录来自 XBK_TAP_LOG_DIR、
// 文件名来自被 spawn 的测试文件名）⇒ Codacy/Opengrep 的 pathtraversal-non-literal-fs-filename
// 必然命中。把它与 scripts/tap-shim.js 分开，是为了只登记这一层诊断代码、不牺牲 tap-shim
// 本体（TAP 投点/跳过判定/退出码）的 Codacy 覆盖——同 scripts/status-utils.js 的拆模块口径。
//
// 边界：只在该环境变量注入时启用；未注入（本地直跑、普通 CI 测试）不落任何文件。

const fs = require('fs')
const path = require('path')

// 文件名按白名单字符归一，避免把 argv 里的任意字符带进路径。
const safeName = (name) => String(name || 'unknown').replace(/[^\w.-]/g, '_')

function installTee (dir, fileName) {
  const target = path.join(dir, safeName(fileName) + '.log')
  fs.mkdirSync(dir, { recursive: true })
  const origErrWrite = process.stderr.write.bind(process.stderr)
  const origWriteSync = fs.writeSync
  const tee = (data) => {
    try {
      fs.appendFileSync(target, typeof data === 'string' ? data : Buffer.from(data))
    } catch { /* 写诊断失败不影响转发：诊断缺失不等于测试失败 */ }
  }
  process.stderr.write = function (chunk, encoding, callback) {
    tee(chunk)
    return origErrWrite(chunk, encoding, callback)
  }
  // 本仓 harness 大量用 fs.writeSync(1|2, …) 直写 fd（不经 process.stdout.write），
  // 只包 stream 会漏掉这些行——2026-11-15 实测：日志文件建出来了但一条 ❌ 都没有。
  fs.writeSync = function (fd, data, ...rest) {
    if (fd === 1 || fd === 2) tee(data)
    return origWriteSync.call(fs, fd, data, ...rest)
  }
  return target
}

// 进程级诊断（仅在 XBK_TAP_DIAG_LOG 注入时启用）：START/周期 RSS/EXIT 写入同一文件。
// fs 调用全部留在本模块（Codacy 已登记路径构造误报），tap-shim 本体不直接碰动态路径。
function startExitDiag (logPath, fileName) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  const fd = fs.openSync(logPath, 'a')
  const write = (line) => {
    try {
      const m = process.memoryUsage()
      fs.writeSync(fd, `${new Date().toISOString()} pid=${process.pid} file=${fileName} ${line} rss=${Math.round(m.rss / 1048576)}MB heapUsed=${Math.round(m.heapUsed / 1048576)}MB\n`)
    } catch {}
  }
  write(`START heapLimit=${Math.round(require('node:v8').getHeapStatistics().heap_size_limit / 1048576)}MB`)
  const iv = setInterval(() => write('RSS'), 500)
  if (iv.unref) iv.unref()
  process.on('exit', (code) => write(`EXIT code=${code}`))
  return fd
}

// 追加一条通用的进程追踪行（tap-proc-trace.js 用）；路径来自 XBK_TAP_DIAG_LOG。
function appendTrace (line) {
  const logPath = process.env.XBK_TAP_DIAG_LOG
  if (!logPath) return
  try {
    fs.appendFileSync(logPath, `${new Date().toISOString()} TRACE pid=${process.pid} ppid=${process.ppid} ${line}\n`)
  } catch { /* 诊断失败不影响被测流程 */ }
}

module.exports = { installTee, safeName, startExitDiag, appendTrace }
