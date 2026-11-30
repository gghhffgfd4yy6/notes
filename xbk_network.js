'use strict'

// 🌐 Network — 网络请求层（由 xbk_function_v3.js 的组合根 createNetwork 注入，生产每轮都经它发请求）
// 依赖全部由组合根注入，避免反向 require 主入口及重复单例。
//
// net-1：PERMANENT_CODES 目前组合根尚未接线（xbk_function_v3.js 只注入 RETRYABLE_CODES），缺省回落到
// xbk_failure_policy 的同名导出——该模块是无状态常量/纯函数模块，直接 require 不产生反向依赖或重复
// 单例；若日后组合根改为显式注入，注入值优先，语义不变。
const { setTimeout: delay } = require('node:timers/promises')
const {
  RETRYABLE_CODES: POLICY_RETRYABLE_CODES,
  PERMANENT_CODES: POLICY_PERMANENT_CODES
} = require('./xbk_failure_policy')

// C8-016：两张表都回落策略默认值。旧实现只给 PERMANENT_CODES 默认值，RETRYABLE_CODES 漏注入时是
// `undefined`——4xx 分支的 `RETRYABLE_CODES.has(...)` 在 catch 里抛 TypeError，把正在处理的原始错误
// 换成「Cannot read properties of undefined」，真正原因（状态码/错误码）整条丢失。
// 同理，注入值不是 Set（数组、误传字符串）时 `.has` 也不存在；判定恒在 catch 里执行，任何抛错都会顶掉
// 原始错误，故统一归一化：能判断成员就用调用方注入的，否则回落策略表。
function membershipSet (injected, fallback) {
  return injected && typeof injected.has === 'function' ? injected : fallback
}

// net-1：请求层本地「确定性失败」码——重试同一个请求不会改变结果（响应体超过 maxBody 是确定性的）。
// C8-004 起该码已同时列进 xbk_failure_policy.PERMANENT_CODES（常驻层不再每轮重下同一个超限响应体）；
// 本地集合保留：调用方注入自定义 PERMANENT_CODES 会**整体替换**默认表，那一路径下该码仍需在请求层
// 立即抛出而不重试。
const DETERMINISTIC_LOCAL_CODES = new Set(['EBODYLIMIT'])

// net-3：请求超时的合法性口径——只有「≥100ms 的整数」才采用，其余一律回落默认 5000ms 并告警：
//   * got 把数值 timeout 直接交给定时器，小数与超 2^31-1 的值会被 Node 归一到约 1ms（每次请求瞬间超时）；
//   * 亚 100ms 的值几乎只可能来自「想写秒却按毫秒填」的单位误填（timeout:5 想表达 5 秒）——采用它等于
//     每次请求必然超时，且现象是「请求超时」而非「配置有问题」，比回落默认值更糟；
//   * 非整数不猜用户意图（不四舍五入/不向上取整），一律按非法配置处理；
//   * 整数但越上界（1e12、2147483648…）钳到 2^31-1 并**告警留痕**（不静默）——钳制值语义不变。
// 上界写成表达式而非裸字面量：2147483647 会被 Codacy 的 PMD InnaccurateNumericLiteral 判为
// 「数值字面量在运行时会有不同取值」（同 xbk_loop.js MAX_TIMER_MS / scripts/mutation-json.js
// MAX_STRING_LENGTH 的既有写法）。2 ** 31 - 1 的运行时值精确等于 2147483647（test_network.js 已钉）。
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = 2 ** 31 - 1
const DEFAULT_TIMEOUT_MS = 5000

// net-7：重试退避上限（指数退避与 Retry-After 两条路径共用）。上游给出天文数字的等待时不得把单轮
// fetchData 挂死；30s 也足以覆盖限流窗口内的常规 Retry-After。
const RETRY_BACKOFF_CAP_MS = 30000

// net-7：Retry-After 只认 RFC 9110 §10.2.1 明列的三种 HTTP-date 形态（诚实实现 MUST 接受全部三种）：
//   IMF-fixdate   Sun, 06 Nov 1994 08:49:37 GMT
//   rfc850-date   Sunday, 06-Nov-94 08:49:37 GMT        （obs-date）
//   asctime-date  Sun Nov  6 08:49:37 1994              （obs-date）
// 先把形态卡死再用 Date.parse 取值：Date.parse 的接受面太大（'5 Oct'、ISO-8601 '2026-09-17T00:00:00Z'
// 都能解析），它们被当成「已过期」钳成 0 后，日志会输出「0s 后重试（按 Retry-After）」——谎报来源，
// 而修前这些输入走指数退避 1s。故非上述形态一律 null，回落指数退避，不做宽松猜测。
const IMF_FIXDATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/
const RFC850_DATE_RE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/
// ⚠️ 已知遗留（工单 T2，本 PR 只标注、不改行为，勿误读为「已校验真实日历日」）：RFC850_DATE_RE 只卡
// 形态，**不校验真实日历日**——'Sunday, 31-Feb-94 08:49:37 GMT'、'31-Apr-94'、'30-Feb-00'（2000 年
// 2 月 30 日）这类不存在的日期由 Date.parse 按溢出滚动接受（实测分别落到 3 月 3 日 / 5 月 1 日 /
// 3 月 1 日），又因早于 now 一律钳成 0ms，日志照旧上报「0s 后重试（按 Retry-After）」；rfc850 的
// 星期与日期同样不做交叉校验（见下方分支注释），'Monday, 06-Nov-94 …'（真实为周日）也命中 0ms。
// 实测三例（node 探针）：均为 0；修前这些输入本应回落指数退避。彻底修复需引入真实日历日校验
// （含 2 位年 50 年切点口径），属既定遗留工单 T2，单独立单处理。
const ASCTIME_DATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/
// delta-seconds（RFC 9110 的 1*DIGIT）上界：超过 2^31-1 秒（≈68 年）不可能是真实回访时刻，
// 按非法形态处理（Number 为 Infinity 的数字串同理），不把垃圾头当有效来源。
// 同上：裸 2147483647 触发 PMD InnaccurateNumericLiteral，改写为等值表达式。
const MAX_DELTA_SECONDS = 2 ** 31 - 1

// net-7：解析 Retry-After（RFC 9110：delta-seconds 非负整数，或上述三种 HTTP-date）→ 毫秒。
// 只认这两种合法形态，其余（空串、'1.5'、'-5'、非日期文本、ISO-8601）返回 null 交由指数退避兜底——
// 不做宽松猜测，避免把笔误当成等待时长。HTTP-date 已过期 → 0（立即重试，语义同 RFC）。
function parseRetryAfterMs (value, now = Date.now()) {
  if (value === undefined || value === null) return null
  const raw = String(value).trim()
  if (raw === '') return null
  if (/^[0-9]+$/.test(raw)) {
    const seconds = Number(raw)
    if (!Number.isFinite(seconds) || seconds > MAX_DELTA_SECONDS) return null
    return seconds * 1000
  }
  if (!IMF_FIXDATE_RE.test(raw) && !RFC850_DATE_RE.test(raw) && !ASCTIME_DATE_RE.test(raw)) return null
  // asctime-date 无时区标记，Date.parse 会按**本地时区**解释（实测 UTC+8 下同一串差 8 小时）；
  // RFC 9110 规定 HTTP-date 一律 GMT，故显式补 GMT 再解析，避免把服务端给出的回访时刻按本地时区算错。
  const asctime = ASCTIME_DATE_RE.test(raw)
  const at = Date.parse(asctime ? raw + ' GMT' : raw)
  if (!Number.isFinite(at)) return null
  // 星期与日期必须一致（RFC 9110 的 HTTP-date 里 day-name 由日期导出）：
  // IMF-fixdate / asctime 都是 4 位年、无歧义，交叉校验；rfc850 的 2 位年由引擎按 ECMAScript 的
  // 50 年切点解释（yy=50..76 与 RFC 9110 的「不超 50 年未来」规则不同），不做交叉校验以免误拒。
  // ⚠️ 已知遗留（工单 T2）：本分支因此**也不拦** rfc850 的「星期与日期不符」（如 'Monday,
  // 06-Nov-94 …'，真实为周日），与上面的「非法日历日」同属既定遗留——只标注、不改行为。
  if (!RFC850_DATE_RE.test(raw)) {
    const actualName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(at).getUTCDay()]
    if (raw.slice(0, 3) !== actualName) return null
  }
  return Math.max(0, at - now)
}

// net-7：从错误对象上取 Retry-After。真实链路（xbk_http/got）给的是小写键的普通对象，兼容 WHATWG Headers。
function readRetryAfterMs (e, now = Date.now()) {
  const headers = e && e.response && e.response.headers
  if (!headers) return null
  const value = typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after']
  return parseRetryAfterMs(value, now)
}

function createNetwork ({
  Config,
  Utils,
  fetchJson,
  prewarmDns,
  getNotify,
  crypto,
  // C8-016：缺省回落到策略表（与 PERMANENT_CODES 对称），且注入值若不是可用集合也走回落——
  // 见文件顶 membershipSet 的说明。
  RETRYABLE_CODES = POLICY_RETRYABLE_CODES,
  PERMANENT_CODES = POLICY_PERMANENT_CODES,
  PKG_VERSION = '3.x',
  PROFILE3 = false,
  logger = console,
  // 退避等待可注入：默认走 timers/promises（不经过 global.setTimeout）；测试要跳过 30s 钳制
  // 用例时注入替身，而不是替换 global.setTimeout（后者对 timers/promises 无效）。
  sleep = delay
}) {
  const retryableCodes = membershipSet(RETRYABLE_CODES, POLICY_RETRYABLE_CODES)
  const permanentCodes = membershipSet(PERMANENT_CODES, POLICY_PERMANENT_CODES)
  // net-3：解析 api.timeout（口径见文件头 MIN_TIMEOUT_MS 说明）。被判非法的值不静默——告警留痕，便于把
  // 「请求超时」定位回「配置有问题」（非数值输入经 Utils.num 已回落到默认，与合法填写的默认值不可区分，
  // 保持原语义不告警）；注入的 logger 未提供 warn 时退化为不告警（不得因此抛错）。
  const resolveTimeoutMs = () => {
    const n = Utils.num(Config.api.timeout, DEFAULT_TIMEOUT_MS)
    if (Number.isInteger(n) && n >= MIN_TIMEOUT_MS) {
      // net-3 残留（V4 提示）：越上界的整数（1e12、2147483648…）此前是**静默钳制**——值与日志都看不出
      // 「配置写了不可能生效的值」。这里只补告警留痕，钳制语义零变更（仍钳到 MAX_TIMEOUT_MS）。
      // 文案与「已回落默认」区分：调用方与测试可据文案判断是钳制还是回落。
      if (n > MAX_TIMEOUT_MS && typeof logger.warn === 'function') {
        logger.warn(`[xbk_network] api.timeout=${String(Config.api.timeout)} 超过上界 ${MAX_TIMEOUT_MS}ms，已钳制到 ${MAX_TIMEOUT_MS}ms`)
      }
      return Math.min(n, MAX_TIMEOUT_MS)
    }
    if (typeof logger.warn === 'function') {
      logger.warn(`[xbk_network] api.timeout=${String(Config.api.timeout)} 非法（须为 ≥${MIN_TIMEOUT_MS}ms 的整数），已回落默认 ${DEFAULT_TIMEOUT_MS}ms`)
    }
    return DEFAULT_TIMEOUT_MS
  }
  return {
    /**
       * 拉取数据，失败自动重试
       * 官方 got 自带 retry；这里显式关闭内置重试，由主流程统一实现重试、退避和 4xx 例外语义
       *
       * g1（条件请求）：`options.conditional = { etag, lastModified }` 时本条请求带
       * If-None-Match（有 ETag）/ If-Modified-Since（只有 Last-Modified）；`options.meta === true`
       * 时只要求额外回报验证码。两者任一成立 ⇒ 返回 `{ notModified, data, etag, lastModified }`，
       * 304 作为**成功**结果直接返回（不重试、不进失败归类）；都不传 ⇒ 返回值与旧实现一字不差
       * （数组），既有调用方零改动。
     */
    async fetchData (options = {}) {
      const opts = options && typeof options === 'object' ? options : {}
      // 空串/非字符串一律当「没有验证码」——绝不发出空的 If-None-Match（会被服务端当通配、判成 304）
      const conditional = opts.conditional && typeof opts.conditional === 'object' ? opts.conditional : null
      const etag = conditional && typeof conditional.etag === 'string' ? conditional.etag : ''
      const lastModified = conditional && typeof conditional.lastModified === 'string' ? conditional.lastModified : ''
      const wantMeta = opts.meta === true || conditional !== null
      let lastErr
      // v3.223：延迟加载推送模块（含 got）——与接口请求并行，主流程不必先等模块加载完成
      getNotify().catch(() => { /* 加载失败由推送阶段真实报错，这里不阻塞接口 */ })
      // 线报接口 DNS 预热：与真实请求共用 xbk_agents.dnsLookup 缓存，提前启动解析、不阻塞请求启动。
      // 注意（net-2，AGENTS-11 后订正）：cache/pending key 现在包含**影响结果选择的选项**
      // （hostname|family|hints|order，见 xbk_agents.js:dnsCacheKey）——曾一度收敛到只有 hostname|family，
      // 会让选项不同的调用方互相复用地址（拿到按别人选项筛选/排序过的结果，AGENTS-11 / qodo #154-3）。
      // prewarmDns 经 productionLookupOptions() 与真实请求**同源取值**（family 未指定时 hints=dns.ADDRCONFIG、
      // 指定时 hints=0），因此三种模式下预热与真实请求仍同 key、预热条目可被命中；all 只决定回调形状
      // （由 dispatchLookupResult 适配）、不进 key。
      // net-6：本预热未接 AbortSignal（prewarmDns 的 signal 参数走不到），因此无法被取消。
      try {
        const apiHost = new URL(Config.api.pushUrl).hostname
        if (apiHost) {
          Promise.resolve(prewarmDns(apiHost))
            .then((result) => {
              if (PROFILE3) logger.log(`[profile api dns-prewarm] host=${apiHost} ok=${result.ok} elapsedMs=${result.elapsedMs} family=${result.family || 'auto'}`)
              return result
            })
            .catch((error) => {
              if (PROFILE3) logger.log(`[profile api dns-prewarm] host=${apiHost} ok=false error=${Utils.safeErrorText(error, 'unknown')}`)
              return null
            })
        }
      } catch (e) {
        if (PROFILE3) logger.log(`[profile api dns-prewarm] skipped reason=${Utils.safeErrorText(e, 'unknown')}`)
      }
      // R4-1：retry 非法值有界兜底——Infinity 会让 `attempt <= retry` 死循环重试（validateConfig 只警告不阻止）；

      // NaN → 意外只跑 1 次；小数 → 次数模糊。合法整数（默认 2）行为零变更
      // v3.158：Utils.num 转换——'5'(环境变量字符串) → 5（曾 Number.isFinite('5')=false 回退 2）
      // net-4：上界 9999 配合 30s 退避封顶 → 单次 fetchData 最长约 3.5 天且无整体时限（是否收紧上界待产品决策）
      const maxRetry = (() => { const r = Utils.num(Config.api.retry, 2); return Number.isInteger(r) && r >= 0 ? Math.min(r, 9999) : 2 })()
      for (let attempt = 0; attempt <= maxRetry; attempt++) {
        if (PROFILE3) logger.log(`[profile api attempt] start=${attempt + 1}/${maxRetry + 1}`)
        try {
          // retry: { limit: 0 } 关闭 got 内置重试（连带 got 自带 Retry-After 处理一并失效），交给外层手写逻辑
          // net-7（返工订正）：外层退避**已**遵守 Retry-After——下方 catch 经 parseRetryAfterMs 取合法形态，
          // 命中即按服务端指示等待、缺失/非法才回落指数退避，两条路径同受 RETRY_BACKOFF_CAP_MS 上限保护。
          const result = await fetchJson(Config.api.pushUrl, {
            timeout: resolveTimeoutMs(), // net-3：非法 timeout 告警 + 回落默认，不得原样传入 HTTP 层
            retry: { limit: 0 },
            // g1：wantMeta 走 fetchJson 的自有开关（它会被摘下，不会进 got 的请求选项）
            ...(wantMeta ? { withMeta: true } : {}),
            headers: {
              'User-Agent': `xbk-push-script/${PKG_VERSION}`,
              Accept: 'application/json',
              // g1：ETag 优先（强/弱校验都支持），没有 ETag 才退回 Last-Modified；两者都没有就不带条件头
              ...(etag ? { 'If-None-Match': etag } : (lastModified ? { 'If-Modified-Since': lastModified } : {}))
            }
          })
          if (PROFILE3) logger.log(`[profile api attempt] success=${attempt + 1}/${maxRetry + 1}`)
          if (!wantMeta) return result
          // g1：304（未修改）与 200 都是本轮的成功结果——304 直接返回、不重试也不再走下面的失败归类。
          if (result && result.notModified === true) {
            if (PROFILE3) logger.log('[profile api conditional] notModified=true')
            return { notModified: true, data: null, etag: null, lastModified: null }
          }
          const headers = result && result.headers && typeof result.headers === 'object' ? result.headers : {}
          return {
            notModified: false,
            data: result ? result.body : null,
            etag: typeof headers.etag === 'string' ? headers.etag : null,
            lastModified: typeof headers.lastModified === 'string' ? headers.lastModified : null
          }
        } catch (e) {
          lastErr = e
          // net-1：不可重试判定不能只看 HTTP 状态码——无 response 的错误（JSON 契约错误 ERR_BODY_NOT_JSON、
          // 证书类 CERT_HAS_EXPIRED、URL/参数类 ERR_INVALID_URL 等）在 PERMANENT_CODES 里是明确的永久性
          // 错误，旧实现会退避重试满 maxRetry 次（白白空转 1s+2s+4s…）；EBODYLIMIT 同理（确定性失败）。
          // 未知错误码一律保持旧口径（继续重试），不因本改动扩大「不重试」的范围。
          if (e.code && (permanentCodes.has(e.code) || DETERMINISTIC_LOCAL_CODES.has(e.code))) throw e
          // 4xx 客户端错误：重试也没用，直接抛出（限流/临时性状态码除外——408/409/425/429 可能瞬时，值得重试）
          // P2（审查 2026-08-15）：可重试状态码收敛到 xbk_failure_policy.RETRYABLE_CODES 单一来源，
          // 曾内联硬编码 429/408/409 漏掉 425（failure_policy 判 retryable 而 fetchData 立即抛，两份清单漂移）。
          if (e.response) {
            const sc = e.response.statusCode
            if (sc !== undefined && sc < 500 && !retryableCodes.has('HTTP_' + sc)) throw e
          }
          if (attempt < maxRetry) { // v3.157：用兜底后的 maxRetry（曾用原始 Config.api.retry，非法类型时与实际重试不一致）
            // net-7：服务端显式给了 Retry-After（429/408/425/503 常见）就按它等——外层手写退避曾完全不读它，
            // 结果是在限流窗口内按固定指数退避反复撞墙；缺失/非法时回落指数退避（1s、2s、4s…）。
            // 两条路径都受 RETRY_BACKOFF_CAP_MS 上限保护；Retry-After 是服务端给的回访时刻，不叠加抖动，
            // 指数退避保留 +0-500ms 抖动避免多实例同时重试（注：README 未声明本函数退避口径，
            // README:68 的「指数退避」指常驻轮询入口）。
            const retryAfterMs = readRetryAfterMs(e)
            const byServer = retryAfterMs !== null
            const wait = byServer
              ? Math.min(retryAfterMs, RETRY_BACKOFF_CAP_MS)
              : Math.min(1000 * 2 ** attempt, RETRY_BACKOFF_CAP_MS) + crypto.randomInt(500)
            logger.log(`请求失败（${Utils.safeErrorText(e, 'unknown')}），${wait / 1000}s 后重试（第 ${attempt + 1}/${maxRetry} 次）${byServer ? '（按 Retry-After）' : ''}...`)
            // 走注入的 sleep（默认 timers/promises）：测试注入替身即可跳过 30s 钳制用例的真等待。
            await sleep(wait)
          }
        }
      }
      // 重试耗尽后抛出：maxRetry 已兜底为 [0,9999] 整数 → 循环至少执行一次且首轮失败即赋 lastErr，
      // 故 `|| new Error(...)` 为不可达的防御性兜底（保留不删，避免日后改动失去保护）
      throw lastErr || new Error('请求失败（未知错误）')
    }
  }
}

module.exports = { createNetwork, parseRetryAfterMs }
