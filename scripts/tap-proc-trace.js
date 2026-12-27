'use strict'

// 进程级追踪（仅 XBK_TAP_DIAG_LOG 注入时启用）：把 Stryker / tap-runner / 测试子进程的
// spawn、kill、exit（含 signal）全部追加到同一份 tap-diag.log，用来回答“谁杀了谁”。
// 不改变任何进程控制语义：只在外层记录，然后原样调用原函数。
const cp = require('child_process')

function install (role) {
  if (globalThis.__xbkTapProcTrace || !process.env.XBK_TAP_DIAG_LOG) return
  globalThis.__xbkTapProcTrace = { role, at: Date.now() }
  const append = require('./tap-shim-diag').appendTrace

  const stack = () => {
    const lines = String((new Error().stack) || '').split('\n')
    return lines.slice(2, 7).map((s) => s.trim()).join(' <- ').slice(0, 600)
  }
  const redact = (v) => String(v).replace(/((?:token|secret|password|passwd|authorization|bearer|api[_-]?key)[^\s"'=:]*\s*[:=]?\s*)[^\s"'&]+/gi, '$1[REDACTED]')
  const fmt = (v) => {
    try { return redact(String(v)).slice(0, 800) } catch { return '?' }
  }

  append(`BOOT role=${role || ''} ppid=${process.ppid} cwd=${process.cwd()} argv=${fmt(JSON.stringify(process.argv))} heapLimitMB=${Math.round(require('node:v8').getHeapStatistics().heap_size_limit / 1048576)}`)

  const origProcessKill = process.kill
  process.kill = function (pid, signal) {
    append(`PROCESS_KILL target=${fmt(pid)} signal=${fmt(signal || 'SIGTERM')} stack=${stack()}`)
    return origProcessKill.apply(this, arguments)
  }

  const origExit = process.exit
  process.exit = function (code) {
    append(`EXIT_CALL code=${fmt(code)} stack=${stack()}`)
    return origExit.apply(this, arguments)
  }

  const origChildKill = cp.ChildProcess.prototype.kill
  cp.ChildProcess.prototype.kill = function (signal) {
    append(`CHILD_KILL target=${fmt(this.pid)} signal=${fmt(signal || 'SIGTERM')} stack=${stack()}`)
    return origChildKill.apply(this, arguments)
  }

  const describe = (name, args) => {
    if (name === 'fork') return `fork ${fmt(args[0])} argv=${fmt(JSON.stringify(args[1] || []))}`
    if (name === 'exec' || name === 'execSync') return `${name} ${fmt(args[0])}`
    return `${name} cmd=${fmt(args[0])} argv=${fmt(JSON.stringify(args[1] || []))}`
  }

  const wrap = (name, orig) => function () {
    const args = Array.prototype.slice.call(arguments)
    try {
      append(`SPAWN_CALL ${describe(name, args)}`)
    } catch { /* 记录失败不影响原调用 */ }
    const result = orig.apply(this, args)
    const child = result && typeof result.on === 'function' ? result : null
    if (child) {
      try {
        append(`SPAWN pid=${fmt(child.pid)} ${describe(name, args)}`)
        child.on('exit', (code, signal) => {
          append(`CHILD_EXIT target=${fmt(child.pid)} code=${fmt(code)} signal=${fmt(signal || 'none')}`)
        })
        child.on('error', (err) => {
          append(`CHILD_ERROR target=${fmt(child.pid)} error=${fmt(err && (err.code || err.message))}`)
        })
      } catch { /* 诊断失败不影响原调用 */ }
    }
    return result
  }

  if (typeof cp.spawn === 'function') cp.spawn = wrap('spawn', cp.spawn)
  if (typeof cp.spawnSync === 'function') cp.spawnSync = wrap('spawnSync', cp.spawnSync)
  if (typeof cp.execFile === 'function') cp.execFile = wrap('execFile', cp.execFile)
  if (typeof cp.execFileSync === 'function') cp.execFileSync = wrap('execFileSync', cp.execFileSync)
  if (typeof cp.exec === 'function') cp.exec = wrap('exec', cp.exec)
  if (typeof cp.execSync === 'function') cp.execSync = wrap('execSync', cp.execSync)
  if (typeof cp.fork === 'function') cp.fork = wrap('fork', cp.fork)

  process.on('warning', (w) => append(`WARNING name=${fmt(w && w.name)} message=${fmt(w && w.message)}`))
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    append(`UNCAUGHT origin=${fmt(origin)} name=${fmt(err && err.name)} message=${fmt(err && err.message)} stack=${fmt(err && err.stack)}`)
  })
  process.on('exit', (code) => append(`PROC_EXIT code=${fmt(code)}`))
}

module.exports = { install }

// 通过 NODE_OPTIONS=--require 预加载时自动安装；stryker.tap.config.js 显式 require 时由它设标记避免重复。
if (process.env.XBK_PROC_TRACE_BY_CONFIG !== '1') {
  try {
    install('preload')
  } catch (e) {
    try { require('./tap-shim-diag').appendTrace(`INSTALL_ERROR ${e && (e.stack || e.message)}`) } catch {}
  }
}
