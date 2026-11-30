'use strict'

// 官方 got 的薄封装：got 负责 HTTP/TLS/重定向/超时，本文只补项目需要的响应体大小与 JSON 解析。
const got = require('got')
const { AGENTS, baseRequestOptions, invalidateDnsForError, profileMs } = require('./xbk_agents')

const DEFAULT_MAX_BODY = 20 * 1024 * 1024
// XHTTP-01：got@11 的默认 timeout 是 {}——即「不超时」，而 baseRequestOptions() 的共享 Agent 也不带
// 超时。调用方不显式传 timeout 时，服务端半开（连上但不返回）会让请求永久挂起，常驻循环整轮卡死。
// 这里兜底注入有限默认值；调用方显式给了 timeout（数字或 {request,socket,…} 对象）时原样透传。
const DEFAULT_TIMEOUT_MS = 30000

// 日志脱敏（XBK_PROFILE=3 专用）：URL 只保留 origin（协议+主机+端口），路径/查询/凭据整段遮蔽。
// 旧实现 `String(url).replace(/\/[^/]+$/, '/***')` 只遮蔽最后一个路径段——非末段密钥（如 /SECRET/v1）
// 会原样进日志，且 URL 以 / 结尾（或解析不出路径段）时正则不匹配、整条 URL 原样输出。
function redactUrlForLog (url) {
  try {
    return new URL(String(url)).origin + '/***'
  } catch {
    return '<invalid-url>/***'
  }
}

// g1（条件请求）：把响应头里的 ETag / Last-Modified 取成可回传的验证码。
// 只在 withMeta 路径上使用——两种拼写（小写普通对象 / WHATWG Headers）都要认，
// 取不到就是 null（调用方据此退回无条件请求，绝不把空串当验证码发出去）。
function readValidators (headers) {
  const bag = headers && typeof headers === 'object' ? headers : {}
  const read = (name) => {
    const raw = typeof bag.get === 'function' ? bag.get(name) : bag[name]
    return typeof raw === 'string' && raw.length > 0 ? raw : null
  }
  return { etag: read('etag'), lastModified: read('last-modified') }
}

function parseJsonBody (text) {
  // 上游可能返回带 UTF-8 BOM（U+FEFF）的合法 JSON：JSON.parse 对它直接抛错，
  // 旧实现会归成 ERR_BODY_NOT_JSON（xbk_failure_policy 的 PERMANENT 集合）→ 常驻循环永久停推。
  // 这里先剥离 BOM 再解析；不带 BOM 的输入行为不变。
  const normalized = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
  // XHTTP-05：空体（含剥离 BOM 后的空体、纯空白体）单列 ERR_EMPTY_BODY，并已显式列入
  // xbk_failure_policy.RETRYABLE_CODES——上游「连上后未写体即结束」是典型瞬时故障，重试一次通常即可恢复；
  // 旧实现把空体与「返回了内容但不是 JSON」共用一个码，而该码在 PERMANENT 集合里 → 一次瞬时空体即永久停推。
  // 非空但非 JSON 仍是合约性错误（ERR_BODY_NOT_JSON，永久），两者语义分开、互不放松。
  if (normalized.trim().length === 0) {
    const err = new Error('Response is not JSON: empty body')
    err.code = 'ERR_EMPTY_BODY'
    throw err
  }
  try { return JSON.parse(normalized) } catch {
    // 不回显上游响应体内容（可能含密钥/业务数据），只报长度——避免经日志与告警外泄。
    const err = new Error(`Response is not JSON: body ${normalized.length} chars`)
    err.code = 'ERR_BODY_NOT_JSON'
    throw err
  }
}

// g1：`options.withMeta === true` 时返回值从「解析后的 body」变成
// `{ notModified, statusCode, headers: { etag, lastModified }, body }`，供条件请求调用方取验证码，
// 并把 304 当「未修改」这个正常结果拿到（而不是抛 HTTP_304）。默认 false ⇒ 返回值与旧实现逐字一致。
async function fetchJson (url, options = {}, maxBody = DEFAULT_MAX_BODY) {
  // g1：withMeta 是本函数自己的开关（条件请求调用方要验证码 / 要把 304 当结果），
  // 必须从 options 里摘掉再交给 got——got 只对自己认识的选项负责，多传未知键没有保证。
  const { withMeta = false, ...givenOptions } = options && typeof options === 'object' ? options : {}
  const requestOptions = { ...baseRequestOptions(), ...givenOptions }
  // XHTTP-01：未显式给 timeout 时注入默认值（显式值优先，含 got 接受的对象形态）。
  if (requestOptions.timeout === undefined) requestOptions.timeout = DEFAULT_TIMEOUT_MS
  const detailedProfile = process.env.XBK_PROFILE === '3'
  const started = Date.now()
  if (detailedProfile) console.log(`[profile api] start url=${redactUrlForLog(url)}`)
  // 集成测试的 got mock 只提供 promise API；生产官方 got 提供 stream API，走可限流的真实路径。
  if (!got.stream) {
    const response = await got(url, requestOptions)
    const statusCode = response && response.statusCode
    // g1：withMeta 下的 304 是「未修改」这个正常结果——此时没有响应体，不能去 .json()。
    if (withMeta && statusCode === 304) {
      if (detailedProfile) console.log(`[profile api] notModified totalMs=${Date.now() - started} transport=mock`)
      return { notModified: true, statusCode: 304, headers: readValidators(response.headers), body: null }
    }
    const body = await response.json()
    if (detailedProfile) console.log(`[profile api] complete totalMs=${Date.now() - started} transport=mock`)
    // 不传 withMeta 时返回值与旧实现逐字一致（解析后的 body 本身）
    return withMeta
      ? { notModified: false, statusCode: statusCode || 200, headers: readValidators(response && response.headers), body }
      : body
  }

  const limit = Number.isFinite(maxBody) && maxBody > 0 ? maxBody : DEFAULT_MAX_BODY
  // 非法 maxBody（非数字/NaN/Infinity/负数/0，如环境变量传来的字符串 '10'）静默替换成 20MB 会隐藏调用方笔误：
  // 显式告警，但钳制语义不变（合法数字的行为零变更）。
  // CodeRabbit PR #147：告警里的 String(maxBody) 本身可能抛（Object.create(null)、带抛错 toString 的对象），
  // 那会让 fetchJson 直接失败、破坏「非法输入一律钳制」的契约；故先做安全转换再插值。
  if (limit !== maxBody) {
    let shown = '(无法转换为文本)'
    try { shown = String(maxBody) } catch (e) { /* 保持兜底文案 */ }
    console.warn(`[xbk_http] maxBody 非法(${shown})，已钳制到 ${DEFAULT_MAX_BODY} 字节`)
  }
  return new Promise((resolve, reject) => {
    let response
    let responseAtMs = 0
    let firstDataAt = 0
    let total = 0
    const chunks = []
    let settled = false
    const finishReject = (err) => {
      if (settled) return
      settled = true
      invalidateDnsForError(err, url)
      if (detailedProfile) console.log(`[profile api] error totalMs=${Date.now() - started} code=${err && err.code ? err.code : 'unknown'}`)
      reject(err)
    }
    const stream = got.stream(url, { ...requestOptions, throwHttpErrors: false })
    stream.once('response', (res) => {
      response = res
      // 真实响应到达时刻只在这里可取：end 回调里再取 Date.now() 会恒等于 downloadEnd，不是响应到达时间。
      responseAtMs = Date.now() - started
      if (detailedProfile) console.log(`[profile api] responseAtMs=${responseAtMs} status=${res.statusCode}`)
    })
    stream.on('data', (chunk) => {
      if (!firstDataAt) firstDataAt = Date.now()
      total += chunk.length
      if (total > limit) {
        const err = new Error(`响应体过大(超过 ${limit} 字节)`)
        err.code = 'EBODYLIMIT'
        stream.destroy(err)
        finishReject(err)
        return
      }
      chunks.push(chunk)
    })
    stream.once('error', finishReject)
    stream.once('end', () => {
      if (settled) return
      const endedAt = Date.now()
      const text = Buffer.concat(chunks).toString('utf8')
      // XHTTP-06：终态 3xx/304（followRedirect:false、响应无 Location、或 304 Not Modified 时可达）与
      // 4xx/5xx 一样是 HTTP 层错误，必须带真实状态码抛出——旧实现只看 >= 400，3xx 落进 JSON 解析分支报
      // ERR_BODY_NOT_JSON：错误码既误导，又让同一条 3xx 因响应体不同而落到两个码（空体走空体码、HTML 体
      // 走非 JSON 码）。3xx 的失败归类已在 xbk_failure_policy.classifyOne 显式归为 permanent（确定性重定向，
      // 重试同一 URL 结果不变），不再借 ERR_BODY_NOT_JSON 的永久语义，也不会落 UNKNOWN=可重试。
      if (response && response.statusCode >= 300) {
        // g1：withMeta（条件请求调用方）下 304 是「未修改」这个**正常结果**，不是 HTTP 层错误：
        // 响应体按协议必然为空，走下面的解析分支只会报 ERR_EMPTY_BODY。未声明 withMeta 的调用方
        // 语义一字不变——304 仍按 XHTTP-06 抛 HTTP_304（不得因为本功能把别人的错误路径改掉）。
        if (withMeta && response.statusCode === 304) {
          settled = true
          if (detailedProfile) console.log(`[profile api] notModified totalMs=${Date.now() - started} bytes=${total}`)
          resolve({ notModified: true, statusCode: 304, headers: readValidators(response.headers), body: null })
          return
        }
        const err = new Error(`HTTP ${response.statusCode}`)
        err.code = `HTTP_${response.statusCode}`
        err.response = { statusCode: response.statusCode, body: text, headers: response.headers }
        finishReject(err)
        return
      }
      try {
        const body = parseJsonBody(text)
        settled = true
        if (detailedProfile) {
          const timings = stream.timings && stream.timings.phases ? stream.timings.phases : {}
          console.log(`[profile api timing] wait=${profileMs(timings.wait)} dns=${profileMs(timings.dns)} tcp=${profileMs(timings.tcp)} tls=${profileMs(timings.tls)} request=${profileMs(timings.request)} firstByte=${profileMs(timings.firstByte)} download=${profileMs(timings.download)} responseAt=${response ? responseAtMs : 'n/a'} firstDataAt=${firstDataAt ? firstDataAt - started : 'n/a'} downloadEnd=${endedAt - started} parse=${Date.now() - endedAt} total=${Date.now() - started} bytes=${total}`)
        }
        resolve(withMeta
          ? {
              notModified: false,
              statusCode: (response && response.statusCode) || 200,
              headers: readValidators(response && response.headers),
              body
            }
          : body)
      } catch (e) { finishReject(e) }
    })
  })
}

module.exports = { fetchJson, DEFAULT_MAX_BODY, DEFAULT_TIMEOUT_MS, AGENTS }
