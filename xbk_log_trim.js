'use strict'

// 日志截尾定位与截尾计划（纯实现，从 xbk_app.js 的 `_logTrimCut` / `appendLog` 截尾判定抽出）。
// 本模块不持有 app 实例状态：fs 由调用方注入（与 createApp 同口径的 fs 能力子集），
// 定位与计划都是同步纯计算。抽成独立文件后可作为独立变异段（log-trim），
// 让原本落在 app 段里的截尾循环/分配相关变异体单独归段。

// 定位截尾后的保留段起点：从「size - keep」起**向后**找第一个换行，返回该换行之后的位置
// （保留最新 keep 字节、从行首对齐）。KEEP 窗口里一条换行都没有（单条超长行横跨整个窗口）时
// 回退到窗口之前最后一个换行之后——保留段会超过 keep，由调用方流式重写；整份文件连一个换行
// 都没有才返回 -1（任何位置写回都会得到半行，只能保留原文件并退避）。
// 「从 EOF 向前找最后一个换行」是 8b3bd07 的数据丢失回归：run.log 几乎总以 '\n' 结尾，
// 那样 cut == size、保留 0 字节，等于每次超限就把整份日志清空（Sourcery PRRT_kwDOT8kkjs61Mcxl
// 修的是「超长行不该让日志停在限额之上」，不该反过来丢掉整个文件）。
function logTrimCut (fs, fd, size, keep = 10 * 1024 * 1024) {
  const CHUNK = 4 * 1024 * 1024
  const readChunk = (from, len) => {
    const buf = Buffer.alloc(len)
    let got = 0
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, from + got)
      if (n <= 0) break
      got += n
    }
    return got === len ? buf : null
  }
  const start = Math.max(0, size - keep)
  // 1) 向后：KEEP 窗口里的第一个换行。换行正好是文件最后一个字节时不算——它之后没有内容，
  //    保留段会是 0 字节；此时必须回退到前一个换行，绝不能把整份日志清空。
  for (let pos = start; pos < size;) {
    const len = Math.min(CHUNK, size - pos)
    const buf = readChunk(pos, len)
    if (!buf) return -1
    const i = buf.indexOf(0x0a)
    if (i >= 0) {
      if (pos + i + 1 < size) return pos + i + 1
      break
    }
    pos += len
  }
  // 2) 向前：窗口之前最后一个换行（超长行只能整行保留，保留段可能 > keep）。
  for (let end = start; end > 0;) {
    const from = Math.max(0, end - CHUNK)
    const buf = readChunk(from, end - from)
    if (!buf) return -1
    const i = buf.lastIndexOf(0x0a)
    if (i >= 0) return from + i + 1
    end = from
  }
  return -1
}

// 截尾计划：把 cut / trimmedLen / 落盘路径的判定放进同一个纯函数（原 appendLog 内联）。
// action 取值：
//   'abort'  —— 整份文件无换行（cut < 0）：保留原文件、调用方设 60s 退避并告警；
//   'stream' —— 保留段超过 KEEP：调用方用 _rewriteLogFrom 流式重写（避免整段读入内存）；
//   'atomic' —— 保留段 ≤ KEEP：调用方读回后原子写。
// 语义与抽取前的内联分支逐字一致（含 cut < 0 时 trimmedLen 仍为 -1）。
function planLogTrim (cut, size, keep) {
  const trimmedLen = cut >= 0 ? size - cut : -1
  if (cut < 0) return { cut, trimmedLen, action: 'abort' }
  if (trimmedLen > keep) return { cut, trimmedLen, action: 'stream' }
  return { cut, trimmedLen, action: 'atomic' }
}

module.exports = { logTrimCut, planLogTrim }
