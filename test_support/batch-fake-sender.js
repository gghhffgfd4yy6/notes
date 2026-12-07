'use strict'
// 攒批套件专用的推送模块替身（绝不是真实通道）：
//   XBK_BATCH_FAKE_OUT   每成功发送一条消息就追加一行 JSON（title/html）
//   XBK_BATCH_FAKE_FAIL=1 每次发送都抛错，用来验证「失败不丢」
// 生产代码只通过 sendNotify(title, html) 与它交互，与 xbk_sendNotify_slim 的契约一致。
const fs = require('node:fs')

function sendNotify (title, html) {
  if (process.env.XBK_BATCH_FAKE_FAIL === '1') {
    const err = new Error('fake sender: 模拟推送失败')
    err.code = 'FAKE_SEND_FAILED'
    throw err
  }
  const out = process.env.XBK_BATCH_FAKE_OUT
  if (out) {
    fs.appendFileSync(out, JSON.stringify({ title: String(title), html: String(html) }) + '\n')
  }
  return Promise.resolve({ successfulChannels: ['fake'], failures: [] })
}

module.exports = { sendNotify }
