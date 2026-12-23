'use strict'
// xbk-push 网页控制台（v3.298）：只读看板 + 手动触发。
//
// 设计约束（与仓库契约对齐，勿破坏）：
//   · 只依赖 node 内置模块 + scripts/status.js + 零传递依赖的 qrcode-generator 与 etag（青龙 --omit=dev 环境可用）；
//   · 状态展示与 --status 完全同源（readStatus/formatStatus），不另造解析口径；
//   · 手动触发用 spawnSync 拉起 qinglong/xbk_push.js 子进程（--dry-run / 单轮 / --check），
//     与命令行入口共享同一套门禁（ensureDependencies / nodeVersionWarning），不内嵌业务逻辑；
//   · 单飞锁：同一时刻只允许一个触发任务（跨触发模式互斥），用 run.lock（O_EXCL）实现，
//     锁文件含 pid 与启动时间，持有进程死亡后由 age 判定可安全接管；
//   · 鉴权：XBK_CONSOLE_TOKEN 必须设置且 ≥16 字符，否则服务拒启（fail-closed）；
//     token 比对用 timingSafeEqual（与 xbk_app 的先例同源）。
//
// 读取类端点只读缓存目录下的状态文件；触发类端点只 spawn 子进程并轮询其产物（stdout 捕获 + 退出码），
// 不写入任何缓存/状态文件——业务写入仍由被拉起的入口自己完成。

const http = require('node:http')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { spawn } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { StringDecoder } = require('node:string_decoder')
const { createRunWorker } = require('./console-worker')
const qrcode = require('qrcode-generator')
// v3.363：只读快照端点的条件请求（ETag/304）。零传递依赖（etag 自身无依赖），
// 与「青龙 --omit=dev 只装 dependencies」的部署约束兼容。
const etag = require('etag')
const { readStatus, formatStatus, readTrends, readMessages, readMergedRawMessages, readMessageCount, readRunHistory, isRealDayKey, messagesFileName } = require('./status')
// P1：判重缓存的增量日志（journal）。控制台自己写 push.json 的路径（导入恢复）必须同步清空它，
// 否则旧日志回放会把导入前的条目重新掺进来（甚至覆盖导入内容）。
const { journalPathFor, JOURNAL_SUFFIX } = require('../xbk_message_store')
// v3.298 只读扩展的上限真源：xbk_utils 顶层零 require（纯常量+纯函数），控制台可安全引用；
// 墓碑计数走 readSafeTextResult 本尊（status.js 已有同款顶层依赖，无新增副作用面）。
const { MESSAGE_CACHE_MAX_BYTES, DEFAULT_MAX_SIZE, TOMBSTONE_MAX_BYTES, timingSafeEqualStr: sharedTimingSafeEqualStr, shanghaiStamp, isRunBusyLine } = require('../xbk_utils')
const { readSafeTextResult, writeAtomic, statSafeMeta } = require('../xbk_storage')
const { removeStaleTombstoneFile, tombstoneKeyCap, projectMessagesText } = require('../xbk_message_store') // C3-013：清残留墓碑 / CR-01：墓碑上限同一规则 / W5：恢复走写盘投影
// 过滤规则覆盖文件存储层（纯同步、零新依赖、不 require xbk_function_v3）：
// 路径/合并/校验/生效快照复用 store 的单一实现，控制台只做 HTTP 装配与写流程。
const FilterStore = require('../xbk_filter_store')
const { statusCacheDir } = require('../qinglong/xbk_push')

// D1：控制台 HTTP 路由表。require 链只有 node 内置模块 + 各域 handler（都不反向 require 本文件）
// ⇒ 无循环依赖；建表在 createConsole 内完成（见 buildRouteContext）。
const { createConsoleRoutes, matchRoute } = require('./console-routes')

// 控制台版本（package.json 是唯一真源）：/api/sys 与页面 boot JSON 共用一份，别两处各 require——
// 前端靠「boot 里的版本 ≠ /api/sys 的版本」判断部署后旧标签页需要刷新（v3.332）。
const APP_VERSION = (() => {
  try { return String(require('../package.json').version || '') } catch (e) { return '' }
})()

// 推送缓存文件名：与生产 MessageStore.getFileName(Config.api.pushUrl) 同源——不再自己拆 pushUrl
// 末段（M1：那份派生算法只允许在 xbk_message_store.fileNameForUrl 一处存在）。此前控制台自己清洗
// 末段，边界（空串/undefined/数字/前导点/控制字符/纯点串/尾部斜杠…）与生产侧不一致 ⇒ 自定义
// pushUrl 的部署控制台读 A 文件、运行侧写 B 文件，推送记录永远读空（Sourcery PR#227 同一症状的
// 真因）。
// 站内基准域名：生产侧相对 url 用 Config.domain resolve（xbk_app urlOf 同口径）。默认
// https://new.ixbk.net（xbk_function_v3 Config 默认值）；读取失败回退默认值，前端不再硬编码错 host
// （Sourcery PR#227「Relative links use wrong host」）。
function sourceDomain () {
  try {
    const app = require('../xbk_function_v3')
    const d = app && app.Config && app.Config.domain
    return typeof d === 'string' && d.startsWith('http') ? d.trim().replace(/\/+$/, '') : 'https://new.ixbk.net'
  } catch (e) {
    return 'https://new.ixbk.net'
  }
}

// 运行侧缓存目录（Config.cache.dir 经 resolveCacheDirInRoot 的结果）：能取到则用于与控制台 stateDir
// 比对；取不到（加载失败/未配置）返回 null。仅告警用，不改变读取目录（状态文件体系仍以 stateDir 为准）。
function runtimeCacheDir () {
  try {
    const app = require('../xbk_function_v3')
    const resolved = app && app.MessageStore && app.MessageStore.cacheDir
    return typeof resolved === 'string' && resolved.length > 0 ? resolved : null
  } catch (e) {
    return null
  }
}

// 控制台 stateDir（审查 #241 M1）：以运行侧 MessageStore.cacheDir（runtimeCacheDir）为
// 唯一来源——面板读的目录必须就是运行侧真实写入的目录（run.log / report.state / push.json）。
// 否则设根外绝对 XBK_CACHE_DIR 时控制台读 A、运行写 B，运行历史与推送记录永远读空。
// 取不到运行侧解析结果（应用配置加载失败）才退回 XBK_CACHE_DIR / 默认目录。
function consoleStateDir () {
  return runtimeCacheDir() || statusCacheDir()
}

// 判重缓存文件名（控制台读的就是运行侧写的那份）。
// 不传参 = 生产路径：从运行配置惰性取 Config.api.pushUrl 再交给同一实现（status.messagesFileName →
// xbk_message_store.fileNameForUrl）；配置加载失败时回退 'push.json'（默认部署 pushUrl 末段就是它），
// 与运行侧 getFileName 的任何产物都不冲突。
// 显式传参（含 undefined/数字等边界）只用于对拍测试与诊断——用 arguments.length 判「传没传」，
// 不能用默认参数：那样 undefined 会被当成「没传」，边界用例就没法钉住「按生产口径该是 default.json」。
function messagesCacheName (pushUrl) {
  if (arguments.length > 0) return messagesFileName(pushUrl)
  try {
    const app = require('../xbk_function_v3')
    const api = app && app.Config && app.Config.api
    if (!api) return 'push.json'
    return messagesFileName(api.pushUrl)
  } catch (e) {
    return 'push.json'
  }
}

const ROOT = path.resolve(__dirname, '..')
const RUN_LOG_MAX_BYTES = 512 * 1024
const PROC_TIMEOUT_MS = 10 * 60 * 1000
const TOKEN_MIN_LEN = 16
// 消息列表（GET /api/messages）读取上限：push.json 是判重缓存主存（生产写入上限
// MESSAGE_CACHE_MAX_BYTES = 64MiB）。旧口径按 32MiB 封顶（D2-N11）：介于两者之间的**合法**
// 缓存会被永久判 tooLarge——缓存健康页报「不可读」，但生产侧一切正常。现与写端对齐到 64MiB；
// 单次解析成本由 status.readMessages 的 (ino,size,mtime) 缓存摊薄（D2-S18），不再每请求整读。
const MESSAGES_MAX_BYTES = 64 * 1024 * 1024
// 数据备份：一个 JSON 文件包含用户勾选的类别；导入只恢复文件里实际存在的类别。
// 自动运行只备份 interval，不备份 on/off——导入永远不会把自动运行打开。
const BACKUP_KIND = 'xbk-console-backup'
const BACKUP_SCHEMA = 1
// 导出上限必须与导入上限一致：源文件各有上限，但 JSON 字符串转义会膨胀（换行/引号至少 2×），
// 128MiB 时「能导出却导不回来」。256MiB 覆盖 64MiB 推送记录 + 8MiB 墓碑 + 16MiB 日志的正常转义。
const BACKUP_MAX_BYTES = 256 * 1024 * 1024
// v3.396：run.log 截尾阈值已放大到 20 MiB，备份导出上限必须 ≥ 它，否则 16~20 MiB 区间
// 会被判 tooLarge 并把 runLog 类别静默跳过（下载到的备份缺运行历史）。
const BACKUP_RUN_LOG_MAX_BYTES = 24 * 1024 * 1024
const BACKUP_CATEGORIES = ['messages', 'filter', 'settings', 'auto', 'runLog']
// cache-health 的条数统计阈值（D2-S12）：这个端点在 HTTP 事件循环上同步整读 + parse，
// 20MB/29704 条实测 232ms 阻塞。超过阈值就不整读——条数如实报 null + tooLarge（前端显示
// 「当前条数不可得」），需要精确条数时去推送记录页看 grandTotal。阈值内的文件走
// readMessages 的 (ino,size,mtime) 缓存，重复请求不再 parse。
const CACHE_HEALTH_COUNT_MAX_BYTES = 8 * 1024 * 1024
// 运行记录保留条数（C2-028）：runs 是进程内存表，只留最近 N 轮给 /api/runs 与取消端点。
const RUNS_KEEP_MAX = 20
// 请求体上限（C2-028）：按端点语义集中命名，不再在各处散落行内字面量。
// 默认 4096 = JSON 写端点（关注词 / 2FA / 自动运行 / 控制台设置 / 通知自检）的公共上限；
// 登录表单 2048 = token + 6 位验证码，更大的 body 一定不是本表单；
// 备份导出 16KiB = 只带一个 categories 数组。
const BODY_DEFAULT_MAX_BYTES = 4096
const BODY_LOGIN_FORM_MAX_BYTES = 2048
const BODY_BACKUP_EXPORT_MAX_BYTES = 16 * 1024
// 世界时 → 上海时间的固定偏移（C2-021）：中国无夏令时，UTC+8 即 Asia/Shanghai。需要按
// 「北京日历日/时分」做**算术**的地方一律走这个常量，不要再手写「+8 小时」的毫秒数——多写一处
// 就多一个漏改点（导出文件名、run.log 时间戳解析、趋势日窗三处曾各写一份，还混着 8*60*60 变体）。
// 展示字符串仍走 xbk_utils.shanghaiStamp（Intl + ICU 兜底），两者语义同一时区。
const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000
// 日志查看（GET /api/logs）取尾部：日志消费方只关心最近的记录，与 scripts/status.js 的
// LOG_READ_OPTIONS.tail 同一口径（超限读尾 1MiB，不全拒）。
const LOG_VIEW_MAX_BYTES = 1024 * 1024
// 消息列表分页参数上限：单页条数 1–100，页码 1–10000（防御性钳制，URL 参数是未验证输入）。
const MESSAGES_PAGE_SIZE_MAX = 100
const MESSAGES_PAGE_MAX = 10000
// 搜索词长度上限（字节）：UTF-8 下 240 字节足够容纳 80 个汉字，防止超长 query 白耗 CPU。
const MESSAGES_QUERY_MAX_BYTES = 240
// 推送记录时间窗（v3.307）：0=全部；1=今天；3/7/30=近 N 个上海日历日（含今天）。
// 与 run.log 同口径用 Asia/Shanghai 日历日，避免宿主 UTC 时 00:00–08:00 归错天。
const MESSAGE_DAYS_ALLOWED = Object.freeze([0, 1, 3, 7, 30])

// ── v3.370 线报全站搜索（只读代理线报酷 /search.php）───────────────────────
// 上游单页固定 100 条、最多约 5 页；页码与查询词都钳制后再拼 URL（上游是外部输入）。
const LINE_SEARCH_QUERY_MAX_BYTES = 120
// 详情页正文（关注词推送用）：搜索列表的 data-content 是纯文本——上游已经把 <a> 剥掉，
// 只剩「领 拍」这种空壳；真实领券/下单链接与海报图只在详情页的 article-content 里。
// 抓它复用与搜索页同一套硬约束（固定 host、不跟 3xx、8s、4 MiB），只多一条「每条推送一次」。
const LINE_DETAIL_PATH_RE = /^\/[A-Za-z0-9_-]{1,32}\/\d{1,12}\.html$/
const LINE_DETAIL_MAX_BYTES = 4 * 1024 * 1024
const LINE_DETAIL_TIMEOUT_MS = 8000
// 搜索页按「每页 N 条」切片，N 与监控共用（v3.371）。
const LINE_SEARCH_PAGE_SIZE = 100
const LINE_SEARCH_UPSTREAM_PAGE_MAX = 5
const LINE_SEARCH_UI_PAGE_MAX = 1000
const LINE_SEARCH_MAX_BYTES = 4 * 1024 * 1024
const LINE_SEARCH_TIMEOUT_MS = 8000
// 上游是第三方站点：同一个词 60s 内复用结果，避免反复点刷新打爆对方。
const LINE_SEARCH_CACHE_TTL_MS = 60 * 1000
const LINE_SEARCH_CACHE_MAX = 24
// 关注词落盘文件（与推送缓存同目录，0600）：跨设备/刷新后仍在。
const LINE_WATCH_FILE = 'console-watch.json'
const LINE_WATCH_MAX_WORDS = 12
const LINE_WATCH_WORD_MAX_BYTES = 120
// 每次检查取最新 N 条（搜索页与监控共用），默认 20；间隔默认 10 分钟。
const LINE_WATCH_DEFAULT_LIMIT = 20
const LINE_WATCH_LIMIT_MAX = 100
const LINE_WATCH_DEFAULT_INTERVAL_MIN = 10
const LINE_WATCH_INTERVAL_MAX_MIN = 1440
// 已推条目 id 的滚动窗口：条目只会从「最新 N 条」里消失，留 200 个足够防重。
const LINE_WATCH_SENT_MAX = 200
// 调度器每 30s 看一次是否到点；实际间隔由配置决定（默认 10 分钟）。
const LINE_WATCH_TICK_MS = 30 * 1000

// 上游响应体读取（C2-011）：搜索页与详情页此前各写一份「流式边读边计字节 + 非流回退」。
// 两处字节口径现已一致（流式都按 Buffer 长度、非流都按 Buffer.byteLength），但副本仍在——
// 上限、取消读流、超限文案各写一遍，改一处必漏一处。收成一份：
// 返回 { ok:true, text } 或 { ok:false, code:'too_large'|'read_failed' }，具体文案由调用方给。
async function readUpstreamTextCapped (upstream, maxBytes) {
  try {
    const stream = upstream.body
    if (stream && typeof stream.getReader === 'function') {
      const reader = stream.getReader()
      const chunks = []
      let total = 0
      for (;;) {
        const step = await reader.read()
        if (step.done) break
        const chunk = Buffer.from(step.value)
        total += chunk.length
        if (total > maxBytes) {
          try { await reader.cancel() } catch (e) { /* 已断开 */ }
          return { ok: false, code: 'too_large' }
        }
        chunks.push(chunk)
      }
      return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
    }
    const text = await upstream.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, code: 'too_large' }
    return { ok: true, text }
  } catch (e) {
    return { ok: false, code: 'read_failed' }
  }
}

// ── v3.300 批次③ 3.2 消息导出常量 ───────────────────────────────────────────
// 单次导出行数上限：超出即截断 + 响应头 X-Export-Truncated: true 如实披露。
const EXPORT_MAX_ROWS = 5000
// 内容摘要截断宽度（JS 码元）：与 xbk_app.js:293 告警原因 .slice(0, 200) 同口径。
const EXPORT_EXCERPT_MAX = 200
// format 白名单：String 等值 includes，不进正则（用户输入不进正则红线）。
const EXPORT_FORMATS = Object.freeze(['csv', 'json'])
// CSV 表头（固定字面量；查询词绝不进文件名/表头）。
const EXPORT_CSV_HEADER = Object.freeze(['id', '时间', '分类', '标题', '内容摘要'])

// ── v3.298 只读扩展常量 ─────────────────────────────────────────────────────
// 取消宽限期：SIGTERM 后等子进程退出的时长，超时 SIGKILL 兜底（v3.299 批次②）。
// 单轮入口子进程未装 SIGTERM handler，实际近即时退出；宽限只为兼容未来 handler。
const CANCEL_GRACE_MS = 3000
// 运行历史单次下发上限（v3.299 批次②）：/api/run-history 的 limit 钳制区间。
const RUN_HISTORY_LIMIT_MAX = 200
const RUN_HISTORY_LIMIT_DEFAULT = 50

// ── v3.300 批次③ 3.1 SSE 常量 ───────────────────────────────────────────────
// run id 白名单（服务端常量正则，允许——与 detail/cancel body 解析、runMatch、lastAccept
// 落盘校验的同形内联正则同族；「用户输入不进正则」红线指的是用户输入参与构造/拼接的
// 正则，这里是服务端固定形态闸）。
const RUN_ID_RE = /^\d{13,}\.\d{1,10}$/
// 每连接增量 tick：轮查 runs.get(id) 存在性 / 增量 / 完结（500ms，实时感与 CPU 成本平衡）。
const SSE_TICK_MS = 500
// 心跳注释帧间隔：防代理/防火墙 idle 断连（蓝图口径 15s）。
const SSE_HEARTBEAT_MS = 15000
// 单连接「应用层待发积压」上限（UTF-8 字节）：超出直接断开该连接（慢客户端不拖垮内存）。
const SSE_MAX_PENDING = 1024 * 1024
// 每进程并发 SSE 连接上限：第 9 个 503（防 token 泄露后被刷连接拖垮控制台）。
const SSE_MAX_CONNECTIONS = 8

// ── v3.374 全站 SSE 通知（/api/stream）──────────────────────────────────────
// 列表页不再靠 15s 轮询发现变化：服务端每 2s 采一次「轻量指纹」，变了就广播 tick，
// 前端收到 tick 走既有条件请求（ETag/304 命中，不重传正文）。断线时前端自动退回 15s
// 轮询——两条通道互不依赖，谁断了都不影响数据新鲜度。
// 采样是**单实例**的（闭包内一个定时器）：所有连接共享同一份结果，不为每个连接各读一次盘。
const SSE_STREAM_TICK_MS = 2000
// 心跳注释帧：防代理/防火墙按 idle 断链。这里平时可能长时间没有 tick（数据没变），
// 全靠心跳证明连接活着；20s 比 /api/runs/stream 的 15s 更宽，因为它只承载「变了」信号。
const SSE_STREAM_HEARTBEAT_MS = 20000
// 每进程并发上限：第 21 个立刻 503。与 /api/runs/stream 的 8 分开计：那条是逐帧增量流
// （一个人只看一个运行的日志），这条是每个打开的标签页一条，上限要按「标签页数」留余量。
const SSE_STREAM_MAX_CONNECTIONS = 20

// /api/trends 的 days 白名单：URL 是未验证输入，只放行这三个值（非法/越界一律回默认 14，
// 向后兼容）。用固定数组 includes 而非正则（用户输入不进正则是本仓红线）。
const TREND_DAYS_ALLOWED = Object.freeze([14, 30, 60])
const TREND_DAYS_DEFAULT = 14
// /api/files 清单条目上限：正常状态目录 ≈10 个文件；截断防异常堆积（.corrupt 残留/误写）
// 拖垮响应。truncated:true 如实下发，不静默吞。
const FILES_LIST_MAX = 1000
// /api/cache-health 的「临近裁剪」判定比例：字节占用达到写入上限的 80% 即预警
// （下轮 saveBatch 将按字节裁最旧条目并落墓碑——运维该知道缓存快满了）。
const CACHE_HEALTH_NEAR_RATIO = 0.8

// ── 批次④ 4.1：通知自检的独立重放窗 ─────────────────────────────────────────
// 自检是高频调试动作，不能连点刷通知 → 60s。通用动作窗 D2-S16 后同为 60s，但常量保持
// 独立：语义不同（自检每次都真实推送），将来若要再区分，不必重拆通用窗。
// lastAccept 本就按 action 键控（per-action Map + 持久化 JSON 的 key），无需改持久化结构。
const REPLAY_WINDOW_NOTIFY_TEST_MS = 60 * 1000

// ── v3.340：通知自检的重复提交拦截窗可在线改（配置页 → 保存即生效）────────────
// REPLAY_WINDOW_NOTIFY_TEST_MS 仍是「默认值」锚点（沿用既有常量，语义不变）；运行期生效值
// 存在 runtimeSettings 里，由 <stateDir>/console-settings.json 恢复、由配置页写回。
// 0 = 关闭拦截：判定式 `now - prev.at < 0` 天然为假，不需要特殊分支（连点会重复真实发送）。
const NOTIFY_REPLAY_MIN_S = 0
const NOTIFY_REPLAY_MAX_S = 3600
const CONSOLE_SETTINGS_FILE = 'console-settings.json'
const CONSOLE_SETTINGS_DEFAULT_S = 60
// 设置文件读取上限：正常只有几十字节；超限按损坏处理（防误放的巨文件把控制台读卡死）。
const CONSOLE_SETTINGS_MAX_BYTES = 64 * 1024

// 自动正式运行：HTTP 不接受该动作，只由服务器调度器内部触发。
// 服务器端自动正式运行：调度在控制台进程内，不依赖浏览器页面。
const AUTO_MIN_S = 3
const AUTO_MAX_S = 20
const AUTO_DEFAULT_S = 10
const AUTO_MAX_FAILS = 12
// v3.408：连续失败达到上限后不再永久停机（源站抖动 20 分钟会让推送一直停到人工点开）。
// 转入降级重试：固定 10 秒一轮，成功一轮即恢复原间隔。达到 12 次的时间取决于当前间隔
// （默认 10 秒时约 2 分钟，5 秒时约 1 分钟），不是固定 1 分钟。
const AUTO_RETRY_MS = 10 * 1000
// 子进程启动失败（ENOENT/EMFILE）每 10 秒重试也起不来，3 次即永久停机。
const AUTO_MAX_SPAWN_FAILS = 3
const AUTO_STATE_FILE = 'console-auto.json'
// 分时段间隔：最多 8 条窗口，窗口内的间隔允许放宽到 600 秒（主间隔仍是 3–20 秒）。
const AUTO_SCHEDULE_MAX = 8
const AUTO_SCHEDULE_MAX_S = 600
// 分时段按北京时间判定（服务器时区不保证是 CST，测试环境跑 UTC —— 不能直接用 getHours）。
const AUTO_TZ_OFFSET_MS = 8 * 60 * 60 * 1000
const AUTO_DAY_MS = 24 * 60 * 60 * 1000
function clampAutoSeconds (v) {
  const n = Math.round(Number(v))
  if (!Number.isFinite(n)) return AUTO_DEFAULT_S
  return Math.min(AUTO_MAX_S, Math.max(AUTO_MIN_S, n))
}
// "HH:MM" → 当天分钟数；非法返回 null。
function parseAutoHHMM (s) {
  if (typeof s !== 'string') return null
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s.trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}
// 校验并归一化分时段列表：返回 { ok, value, error }。
// value 里保留 start/end/interval，另带 startMin/endMin 供调度用（落盘时剥离）。
function normalizeAutoSchedule (list) {
  if (list === undefined) return { ok: true, value: [] }
  if (!Array.isArray(list)) return { ok: false, error: 'schedule 必须是数组' }
  if (list.length > AUTO_SCHEDULE_MAX) return { ok: false, error: `最多 ${AUTO_SCHEDULE_MAX} 条分时段` }
  const out = []
  for (let i = 0; i < list.length; i++) {
    const r = list[i]
    if (!r || typeof r !== 'object') return { ok: false, error: `第 ${i + 1} 条分时段格式不对` }
    const startMin = parseAutoHHMM(r.start)
    const endMin = parseAutoHHMM(r.end)
    if (startMin === null) return { ok: false, error: `第 ${i + 1} 条开始时间必须是 HH:MM` }
    if (endMin === null) return { ok: false, error: `第 ${i + 1} 条结束时间必须是 HH:MM` }
    if (startMin === endMin) return { ok: false, error: `第 ${i + 1} 条起止时间不能相同` }
    if (typeof r.interval !== 'number' || !Number.isInteger(r.interval)) {
      return { ok: false, error: `第 ${i + 1} 条间隔必须是 ${AUTO_MIN_S}–${AUTO_SCHEDULE_MAX_S} 的整数` }
    }
    const interval = r.interval
    if (interval < AUTO_MIN_S || interval > AUTO_SCHEDULE_MAX_S) {
      return { ok: false, error: `第 ${i + 1} 条间隔必须是 ${AUTO_MIN_S}–${AUTO_SCHEDULE_MAX_S} 的整数` }
    }
    out.push({ start: r.start.trim(), end: r.end.trim(), interval, startMin, endMin })
  }
  return { ok: true, value: out }
}
// 某一分钟（0–1439）的生效间隔：窗口按顺序覆盖，后一条优先（重叠时便于临时改一档）。
function autoIntervalForMinute (list, baseInterval, minute) {
  let interval = baseInterval
  for (const r of list) {
    const inWin = r.startMin < r.endMin
      ? (minute >= r.startMin && minute < r.endMin)
      : (minute >= r.startMin || minute < r.endMin)
    if (inWin) interval = r.interval
  }
  return interval
}
// 当前生效间隔 + 距下一个「真正改变间隔」的窗口边界的毫秒数（跨午夜窗口按 start > end 处理）。
// 只把改变生效间隔的边界算进来：被后一条窗口遮住的边界不唤醒，否则会白跑一轮扫描
// （Sourcery Medium：masked boundary 不得触发额外扫描）。
function autoIntervalAt (schedule, baseInterval, ms) {
  const list = Array.isArray(schedule) ? schedule : []
  if (list.length === 0) return { interval: baseInterval, untilChangeMs: 0 }
  const local = ((ms + AUTO_TZ_OFFSET_MS) % AUTO_DAY_MS + AUTO_DAY_MS) % AUTO_DAY_MS
  const minute = Math.floor(local / 60000)
  const interval = autoIntervalForMinute(list, baseInterval, minute)
  let best = Infinity
  for (const r of list) {
    for (const b of [r.startMin, r.endMin]) {
      let delta = b - minute
      if (delta <= 0) delta += 1440
      // 边界处（b 分钟）与边界前一分钟（b-1，跨午夜取模）若生效间隔相同，这条边界不改变行为
      const beforeMin = (b + 1439) % 1440
      if (autoIntervalForMinute(list, baseInterval, beforeMin) === autoIntervalForMinute(list, baseInterval, b)) continue
      if (delta < best) best = delta
    }
  }
  const untilChangeMs = Number.isFinite(best) ? Math.max(1000, best * 60000 - (local % 60000)) : 0
  return { interval, untilChangeMs }
}

// ── v3.300 访问日志常量 ─────────────────────────────────────────────────────
// 纯内存环形上限：重启即空、不写盘（README 披露）——避免日志自身成为磁盘面，
// 已有时序上更全的 run.log 留痕体系（蓝图 §3.3）。
const ACCESS_LOG_MAX = 200
// 访问日志的敏感参数键（D2-N1）：旧实现只认 `token=`，`access_token=`/`key=`/`secret=`
// 原样入日志并展示。这里用「键名包含」判定（键名先解码到不动点再小写），覆盖
// access_token / refresh_token / appkey / api_key / secret / password 等派生形态；
// 判定对象是键名而不是整条 URL——值里恰好出现 "token" 字样不得导致整段删除（D2-N2）。
// 键名列表是服务端常量，用户输入只作为 String 被 includes，不进正则构造。
const SECRET_PARAM_HINTS = Object.freeze(['token', 'secret', 'password', 'passwd', 'key', 'credential'])
// 详情轮询路径形态：与 /api/runs/:id 的 runMatch 同形的服务端常量正则
// （D4 定夺的降噪对象：GET /api/runs/<epoch.seq> 2xx 不记）。
const RUN_DETAIL_PATH_RE = /^\/api\/runs\/\d{13,}\.\d{1,10}$/

// 健康检查默认上限：entryMax 不取 DEFAULT_MAX_SIZE 常量而是运行侧 Config.cache.maxSize
// （MessageStore._resolveMaxSize 实际执行的口径）——常量在用户自定义 maxSize 时会展示
// 一个生产根本不执行的上限。Config 加载失败回退常量。
function defaultHealthLimits () {
  // entryMax 与 MessageStore._resolveMaxSize 同口径（Sourcery Medium：报出的 cap 必须等于
  // 实际强制值）。_resolveMaxSize 用 Utils.num(Config.cache.maxSize, -1) 后
  // Number.isInteger(v) && v > 0——Utils.num 接受数字字符串（env 覆盖 '5000' 场景），
  // 并拒绝空串/布尔/对象；这里逐条复刻该语义（不 require Utils：createUtils 依赖注入
  // safeRe，顶层引用会把那个耦合拖进控制台进程）。
  let entryMax = DEFAULT_MAX_SIZE
  try {
    const app = require('../xbk_function_v3')
    const ms = app && app.Config && app.Config.cache ? app.Config.cache.maxSize : null
    let n = null
    if (typeof ms === 'number' || typeof ms === 'string') {
      if (typeof ms !== 'string' || ms.trim() !== '') {
        try { n = Number(ms) } catch (e) { n = null } // Symbol/valueOf 抛错等脏配置回退默认
        if (typeof n === 'number' && !Number.isFinite(n)) n = null // NaN/Infinity 非法
      }
    }
    if (Number.isInteger(n) && n > 0) entryMax = n
  } catch (e) { /* 加载失败回退常量 */ }
  return {
    writeMaxBytes: MESSAGE_CACHE_MAX_BYTES,
    consoleReadMaxBytes: MESSAGES_MAX_BYTES,
    entryMax,
    // 墓碑键数上限不再写死 TOMBSTONE_MAX_KEYS（评审 CR-01）：生产真正的上限是
    // max(TOMBSTONE_MAX_KEYS, maxSize)，由 xbk_message_store 的 tombstoneKeyCap 唯一推导——
    // 上报值必须与运行侧强制的是同一条规则，否则接口报的 5000 生产根本不执行。
    tombstoneKeyMax: tombstoneKeyCap(entryMax),
    tombstoneMaxBytes: TOMBSTONE_MAX_BYTES
  }
}

// 三种触发模式 → 子进程参数。均跑一轮即退出（--dry-run 与单轮天然退出；--check 只做环境检查），
// 绝不启动常驻循环（网页服务自己就是长驻进程，嵌套常驻只会制造孤儿）。
// ⚠️ `run` 必须指向 xbk_function_v3.js（其 require.main 分支是 runSingleEntry：单轮 + 真实推送）；
// qinglong/xbk_push.js 无参数时是常驻模式——曾据此误配，Sourcery 评审指出后修正。
const ACTIONS = Object.freeze({
  'dry-run': { entry: 'qinglong', args: ['--dry-run'], label: '试运行（抓取但不推送）' },
  run: { entry: 'single', args: [], label: '正式运行一轮（真实推送）' },
  // 自动模式与手动 run 跑同一个入口/参数，只是独立的幂等重放键（3s 窗），
  // 否则 60s 窗会把自动循环挡掉；运行中仍由同一把单飞锁互斥。
  'run-auto': { entry: 'single', args: [], label: '自动正式运行（真实推送）' },
  check: { entry: 'qinglong', args: ['--check'], label: '环境检查（不抓取不推送）' },
  // 批次④ 4.1：通知自检——真实推送一条固定测试消息。entry 必须是 'single'：startAction
  // 的映射是 `action.entry === 'single' ? ENTRY_SINGLE : ENTRY_QINGLONG`，任何其他值
  // 都落到 qinglong 入口（该入口不识别 --notify-test，会告警后落进常驻真实抓取）。
  'notify-test': { entry: 'single', args: ['--notify-test'], label: '通知自检（真实推送一条测试消息）' }
})
const ENTRY_QINGLONG = path.join(ROOT, 'qinglong', 'xbk_push.js')
const ENTRY_SINGLE = path.join(ROOT, 'xbk_function_v3.js')

// 单一实现已收敛到 xbk_utils 顶层（控制台/编排器/消息存储共用）；此处保留同名包装供既有测试与导出引用。
function timingSafeEqualStr (a, b) {
  return sharedTimingSafeEqualStr(a, b, crypto)
}

// token 可用性口径（Sourcery Medium G_ot）：isValidToken 此前只看长度，但 token 要同时
// 走三条通道——Authorization 头（fetch 只接受 ByteString：非 Latin-1 直接抛错）、
// Set-Cookie（cookie-octet 禁 `;` `,` `"` `\` 与空白）、URL 查询参数。含这些字符的
// token 能启动服务却让浏览器端全部请求失败——校验前移到启动闸，fail-closed。
// 允许集：可见 ASCII（0x21–0x7e）再排除 `;` `,` `"` `\`。
// Sourcery M3Zv/Mline/Long-tokens：JS 正则的 $ 会在尾随换行（\n、\r、\u2028、\u2029）前
// 匹配成功，导致「合法 token + 尾部换行」被放行、随后污染 Cookie/URL 三通道。改用 \u0000-
// \uffff 闭区间显式断言「到串尾为止无任何字符」（[^] 不匹配空串但配合 + 语义即「至少 1 个
// 可见 ASCII 且到此为止」）。长度上限 TOKEN_MAX_LEN=200：浏览器单 Cookie 约 4KB 上限，
// 超长 token 会被静默丢弃导致资产/API 全 401，启动闸直接拒绝（fail-closed）。
const TOKEN_MAX_LEN = 200
const TOKEN_VISIBLE_ASCII_RE = /^[\x21-\x7e]+$/
// `&` `#` `+` 额外禁止（Sourcery Raw-token-URLs）：A1 起 raw ?token= 打开已不再是合法
// 登录路径，但这几条限制**有意保留**——收紧 token 字符集会改变已部署 token 的合法性，
// 属于运行期配置变更（不在本次安全收紧范围内）。历史理由：raw ?token= 打开时浏览器把 &
// 当参数分隔、# 当锚点、+ 在 URLSearchParams 里解码成空格。
// `%` 额外禁止（Sourcery Percent-tokens）：同上，历史理由是 URLSearchParams 会对 %XX
// 做 decodeURIComponent，含合法 percent escape 的 token 会被改写后与配置值失配。
const TOKEN_UNSAFE_CHARS_RE = /[;,"\\&#+%]/
const TOKEN_TRAILING_JUNK_RE = /[\n\r\u2028\u2029]$/
function isValidToken (token) {
  return typeof token === 'string' && token.length >= TOKEN_MIN_LEN &&
    token.length <= TOKEN_MAX_LEN &&
    TOKEN_VISIBLE_ASCII_RE.test(token) && !TOKEN_UNSAFE_CHARS_RE.test(token) &&
    !TOKEN_TRAILING_JUNK_RE.test(token)
}

// ── 单飞锁 ─────────────────────────────────────────────────────────────────
// 锁文件写 {pid, startedAt}。接管判据：锁 age 超过 PROC_TIMEOUT_MS（与子进程超时一致）
// ⇒ 持有方已死或卡死，安全覆盖。活跃持有期内的重复触发返回 409。
function lockPath (stateDir) { return path.join(stateDir, 'console-trigger.lock') }

function writeLockAtomic (p, now, token) {
  // 独占创建 = 「临时文件写全 + link 占名」：内容先完整落盘，再用 linkSync 原子占名
  // （link 目标已存在即 EEXIST，不会覆盖——独占语义与 open(p,'wx') 等价，但不会暴露
  // 「文件名已占、内容还没写」的窗口）。旧实现 open(p,'wx') 后写内容：进程在这两步之间
  // 崩溃就留下 0 字节锁，读取侧无法解析 ⇒ fail-closed 永久拒绝触发（D2-S1）。
  // ⚠️ 不能走 rename 覆盖路径——POSIX rename 会静默替换已存在目标，独占性名存实亡
  // （回归教训见 test「并发获取拒绝」用例）。
  // token：进程级随机归属标识，释放/判定所有权须 pid+token 双匹配（评审 Medium：
  // 单看 pid 会被 OS 复用 pid 的后来进程误认；接管换主后也可能误删新主锁）。
  const frame = JSON.stringify({ pid: process.pid, startedAt: now, token })
  const tmp = `${p}.${process.pid}.${now}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, frame, { flag: 'wx' })
  try {
    fs.linkSync(tmp, p)
  } catch (e) {
    // 不支持硬链接的文件系统（少数网络卷/容器层）回退到旧的独占创建 + 写内容；
    // EEXIST 原样上抛给 acquireLock 的「锁已存在」分支。
    if (!e || e.code === 'EEXIST') throw e
    if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EACCES'].includes(e.code)) {
      const fd = fs.openSync(p, 'wx')
      try { fs.writeFileSync(fd, frame); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      return
    }
    throw e
  } finally {
    try { fs.unlinkSync(tmp) } catch (e) { /* 已被 link 消费或并发清理 */ }
  }
}

// 锁获取结论（C2-006）：只有「锁已存在且未陈旧」才是 busy（调用方回 409 / 自动运行下一轮再试）。
// 其余写失败（EACCES/ENOSPC/EROFS/ENOTDIR…）是真实文件系统错误——旧实现一律 return false，
// 手动触发被误报成 409「已有任务在运行」、自动运行静默重排且不计 fails，故障完全不可见。
// busy 用共享常量：调用方只读，不需要每次分配。
const LOCK_BUSY = Object.freeze({ ok: false, busy: true })
function lockFailure (e) {
  return { ok: false, busy: false, error: e || new Error('锁写入失败') }
}

function acquireLockResult (stateDir, now, token) {
  const p = lockPath(stateDir)
  try {
    // 第一层：直接独占创建（无锁时最常见路径）。
    writeLockAtomic(p, now, token)
    return { ok: true }
  } catch (e) {
    if (!e || e.code !== 'EEXIST') return lockFailure(e)
  }
  // 第二层：锁已存在——读内容判定死活。陈旧接管仍以「独占 rename 覆盖」收口：
  // rename 覆盖是原子替换，两个并发接管进程各自 prepared tmp 后同时 rename，
  // 只有一个会成功成为最终内容——但两者都已判定 takeover 并 spawn。故接管前用
  // 独占哨兵：先以 wx 创建 `<name>.takeover` 抢接管权，抢到的才允许覆盖锁。
  try {
    const raw = fs.readFileSync(p, 'utf8')
    let startedAt = 0
    let corrupted = false
    let released = false
    try {
      const parsed = JSON.parse(raw)
      startedAt = Number(parsed.startedAt)
      // released 锁（releaseLockFor 覆写作废）：语义等价无锁，立即接管，不判 age。
      released = parsed.released === true
      if (!Number.isSafeInteger(startedAt) || startedAt <= 0) corrupted = true
    } catch (err) { corrupted = true }
    // 锁内容损坏/startedAt 无效（Sourcery Medium #11）：无法判定持有方死活。旧实现一律
    // fail-closed ⇒ 0 字节锁（旧写入路径在 open 与 write 之间崩溃的产物）让触发永久 409，
    // 只能人工删文件（D2-S1）。现在给一条自救路径：锁文件 mtime 已陈旧（超过单轮超时，
    // 说明没有任何进程在维护它）时允许接管；新鲜损坏锁仍 fail-closed（可能正被写入）。
    let corruptedStale = false
    if (corrupted && !released) {
      let mtimeAge = null
      try { mtimeAge = now - fs.statSync(p).mtimeMs } catch (e) { mtimeAge = null }
      if (!(typeof mtimeAge === 'number' && mtimeAge > PROC_TIMEOUT_MS)) return LOCK_BUSY
      corruptedStale = true
    }
    const stale = released || (corrupted ? corruptedStale : (now - startedAt > PROC_TIMEOUT_MS))
    if (!stale) return LOCK_BUSY
    // 陈旧/损坏锁接管：哨兵独占，防并发接管双跑（Sourcery High）。
    const sentinel = p + '.takeover'
    let claimed = false
    // 哨兵建不起来且不是「已存在」= 真实写失败（EACCES/EROFS/ENOSPC…），必须如实上报而不是
    // 伪装成「有人正在接管」（C2-006 同一类折叠）。
    let sentinelError = null
    for (let attempt = 0; attempt < 2 && !claimed; attempt++) {
      try {
        const fd = fs.openSync(sentinel, 'wx')
        fs.closeSync(fd)
        claimed = true
      } catch (err) {
        if (!err || err.code !== 'EEXIST') { sentinelError = err; break }
        // 哨兵已存在：可能是上一次接管者崩溃后留下的残留（它会让后续触发连续 10 分钟 409，
        // D2-S5）。陈旧 ⇒ 先 unlink 再重抢；重抢必须走 open(wx) —— 旧实现的
        // stat→writeFileSync 是 check-then-write，两个实例可同时 claimed。
        let sentinelStale = false
        try {
          const st = fs.statSync(sentinel)
          sentinelStale = now - st.mtimeMs > PROC_TIMEOUT_MS
        } catch (e2) { sentinelStale = true /* 哨兵刚消失：重抢 */ }
        if (!sentinelStale) break
        try { fs.unlinkSync(sentinel) } catch (e2) { /* 已被并发接管者清掉 */ }
      }
    }
    if (!claimed) return sentinelError ? lockFailure(sentinelError) : LOCK_BUSY
    // takeover 路径不能再用 open(wx) 写锁（目标存在必 EEXIST）：走「临时文件 + rename
    // 原子换代」。rename 原子替换且**换 inode**——仍握着旧 inode fd 的旧持有者，其
    // releaseLockFor 的原地覆写只会落进孤儿 inode，绝不可能盖掉新持有者的锁帧
    // （Sourcery #225 High：直写同 inode 时「旧主已 read、takeover 已覆写、旧主再 write」
    // 的窗口会让 released 帧覆盖新主锁帧，第三进程可再接管造成动作重叠）。带本进程 token。
    const tmp = `${p}.${process.pid}.${now}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: now, token }))
      fs.renameSync(tmp, p)
    } catch (err) {
      try { fs.unlinkSync(tmp) } catch (e2) { /* tmp 未建成 */ }
      try { fs.unlinkSync(sentinel) } catch (e2) { /* 并发接管者会各自清自己的 */ }
      return lockFailure(err)
    }
    try { fs.unlinkSync(sentinel) } catch (err) { /* 并发接管者会各自清自己的 */ }
    return { ok: true }
  } catch (err) {
    // 走到这里的是「读不到锁内容」（EACCES/EISDIR/ioError 等）：无法判定持有方死活，
    // 按既有的 fail-closed 语义算 busy（409），不冒充文件系统错误——获取侧的写失败才是
    // 上面已经分类上报的那几处。
    return LOCK_BUSY
  }
}

// 布尔包装：只回答「拿到了没有」。需要区分 busy / 真实错误时用 acquireLockResult（C2-006）。
function acquireLock (stateDir, now, token) {
  return acquireLockResult(stateDir, now, token).ok === true
}

// releaseLock（按路径 unlinkSync 删锁）已删除（v3.296）：本仓 CodeQL 铁律——锁类代码
// 禁止 unlinkSync 按路径删（check-then-act），释放一律走 releaseLockFor 的原地覆写作废。
// 它此前已无生产调用方，继续留在导出面就是未来的回归入口。

// ── 触发执行 ───────────────────────────────────────────────────────────────
// 子进程输出进内存缓冲（环形上限 RUN_LOG_MAX_BYTES，按 UTF-8 字节计），供看板轮询；
// 运行中即可读（增量写 record.output）。state 存进程内 Map（重启即空——锁文件在，
// 重启后第一次触发会因陈旧锁接管或等待，不会双跑）。
const runs = new Map()
// 常驻 worker 按「实例的 activeChildren 集合」登记：startAction 只拿得到这个集合
// （既有签名不动），WeakMap 让 worker 随 createConsole 实例一起被回收。
const workerByChildren = new WeakMap()
function workerForChildren (children) {
  if (!children || typeof children !== 'object') return null
  return workerByChildren.get(children) || null
}
// run ID = 「进程 epoch.单调序列」（Sourcery #229-1：runSeq 重启归零会让重启前的旧
// cancel/详情请求在序列复用后命中**新**任务——结构性误杀）。epoch 取控制台进程启动
// 毫秒（同进程内恒定，跨进程几乎必异），Map 键用完整 id 字符串，旧进程的 id 重启后
// 必然查无 → 404，不可能命中新记录。
const runEpoch = String(Date.now())
function makeRunId (seq) { return `${runEpoch}.${seq}` }

let runSeq = 0
// 子进程收尾（审查 #229 S6）：exit 与 close 都调用，幂等。旧实现只挂 close——孙进程继承
// stdout/stderr 时 close 要等所有持有者关闭管道（实测父进程 211ms 退出、close 4032ms 才到），
// 期间看板长时间显示「停止中」，触发锁也不释放。exit 一到就落 finishedAt + 释放锁；
// close 只做剩余清理（exitCode 兜底、activeChildren 摘除、取消定时器）。
function finishRun (record, code, { release = releaseLockFor, now = Date.now } = {}) {
  if (!record || record.finishedAt) return false
  if (Number.isInteger(code)) record.exitCode = code
  record.finishedAt = now()
  if (record._cancelTimer) { clearTimeout(record._cancelTimer); record._cancelTimer = null }
  if (record._timer) { clearTimeout(record._timer); record._timer = null }
  // 只有真正持有过锁的运行才释放（spawn 前就失败的记录没有 _stateDir/_lockToken）
  if (record._stateDir && record._lockToken && !release(record)) {
    console.error(`⚠️ 任务 #${record.id} 的触发锁释放失败（文件系统异常或锁已换主）：锁将保留到陈旧接管（约 10 分钟），期间触发 409 属预期；持续出现请按 README「故障排查」处理。`)
  }
  return true
}

// 子进程环境（一次性 spawn 与常驻 worker 共用同一份口径）：
// 剥离 XBK_DRY_RUN（Sourcery High：控制台自身带 XBK_DRY_RUN=1 时，「正式运行」会被子进程
// 静默降级为 dry-run，承诺的推送不会发生）；剥离 XBK_CONSOLE_TOKEN（子进程及其再拉起的工具、
// 崩溃时的 env dump 都不该带控制台凭证）。
function buildChildEnv (cacheDir) {
  const childEnv = { ...process.env }
  delete childEnv.XBK_DRY_RUN
  delete childEnv.XBK_CONSOLE_TOKEN
  // 子进程缓存/日志目录钉死到 historyDir()（Sourcery：测试实例的临时目录若不下传，子进程
  // 会回落到仓库生产缓存 → 测试触发的轮次/停止留痕混进生产 run.log；生产侧它与运行侧
  // MessageStore.cacheDir 同源，读写一致）。
  if (cacheDir) childEnv.XBK_CACHE_DIR = cacheDir
  return childEnv
}

// R1 返工 #2：自动运行的收尾判定——'ok' / 'failed' / 'busy'（本轮因另一运行持锁跳过）。
// 为什么必须单列 busy：run 级锁的 busy 轮按设计退出码 0（不是失败），只看 exitCode 的旧实现会把
// 「另一个入口正在跑」当成完整成功 ⇒ 清 auto.fails、清 degraded、打印「✅ 自动运行已恢复」。
// 连续 busy（例如青龙长跑占着锁）于是能把真实的源站故障状态整个抹掉，看板报的却是「已恢复」。
// 判据来源两路：常驻 worker 直接回报 summary.skipped（机器信号）；一次性 spawn 只能从输出里认
// 那一行 busy 文案（唯一真源在 xbk_app.formatRunBusyLine，判定在 xbk_utils.isRunBusyLine）。
function autoRunOutcome (record) {
  if (!record) return 'failed'
  if (record.timedOut || record.cancelled || record.spawnError) return 'failed'
  const summary = record.summary
  const skipped = Boolean(summary && summary.skipped === true) || isRunBusyLine(record.output)
  // 只有「退出码 0 + 跳过证据」才是 busy：非零退出必须照旧记失败，不能被一句 busy 行盖掉。
  if (record.exitCode === 0 && skipped) return 'busy'
  // 只有「退出码恰好是 0」才算跑完一轮；null（worker 未回报/被外部收尾）按失败处理——
  // 失败方向是重试，比把未知结果记成「恢复」安全。
  return record.exitCode === 0 ? 'ok' : 'failed'
}

// 子进程输出进 record.output（环形上限 RUN_LOG_MAX_BYTES，按 UTF-8 字节计）。
// produced 必须是**已解码**的文本（StringDecoder 处理跨 chunk 多字节，Sourcery Medium）。
function appendProduced (record, produced) {
  if (!produced) return
  let buf = record.output + produced
  if (Buffer.byteLength(buf, 'utf8') > RUN_LOG_MAX_BYTES) {
    let drop = Buffer.byteLength(buf, 'utf8') - RUN_LOG_MAX_BYTES
    while (drop > 0 && buf.length > 0) {
      drop -= Buffer.byteLength(buf[0], 'utf8')
      buf = buf.slice(1)
    }
  }
  record.output = buf
  // 单调总偏移计数器（v3.300 3.1）：统计「生产总量」而非现存长度——环形淘汰（上方头部
  // 丢码元）只减 output.length 不减计数器，SSE 的 reset 判据 cursor < total − 缓冲长依赖它。
  record.outputTotalLength += produced.length
}

// 一次性 spawn 路径（原 startAction 的主体）：拉起一个跑完即退的子进程。
// 保留为独立函数，是为了让「常驻 worker 连续启动失败 → 退回一次性 spawn」能复用**同一个**
// record / 同一把锁（推送不中断，看板上也是同一轮）。
function spawnActionChild (record, action, cacheDir, activeChildren, spawnImpl = spawn) {
  const entryFile = action.entry === 'single' ? ENTRY_SINGLE : ENTRY_QINGLONG
  const childEnv = buildChildEnv(cacheDir)
  const child = (() => {
    try {
      return spawnImpl(process.execPath, [entryFile, ...action.args], {
        cwd: ROOT,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (e) {
      // spawn 同步抛（EMFILE 等资源极端）：runs 里已登记死记录，必须摘除后再抛，
      // 让调用侧 acceptAction 回滚重放帧与锁（Sourcery Medium：Failed spawn leaves trigger locked）。
      runs.delete(record.id)
      throw e
    }
  })()
  if (activeChildren) activeChildren.add(child)
  const decoder = new StringDecoder('utf8')
  const append = (chunk) => appendProduced(record, decoder.write(chunk))
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  // 取消句柄：cancel 端点只经这个对象引用发信号（内核按 spawn 时句柄定位，天然免疫
  // pid 复用）。绝不按锁帧 pid kill——那是控制台进程自己的 pid（v3.299 评审预审要点）。
  record._child = child
  child.on('error', (err) => {
    // spawn 失败（ENOENT 等）：不能让 uncaught 崩掉控制台（Sourcery Medium），
    // 也不能把 run 永久留在「运行中」。close 事件在 spawn error 后仍会触发，
    // 这里只登记原因，收尾交给 close。
    // 绕过 append 直改 output：计数器必须同步加（漏加会让 reset 判据失真，§1.3 理由）。
    record.spawnError = true
    const note = `\n[console] 子进程启动失败：${err && err.message ? err.message : String(err)}\n`
    record.output += note
    record.outputTotalLength += note.length
  })
  const timer = setTimeout(() => {
    record.timedOut = true
    try { child.kill('SIGKILL') } catch (e) { /* 已退出 */ }
  }, PROC_TIMEOUT_MS)
  record._timer = timer
  child.on('exit', (code) => {
    // Sourcery #229-10：exit 先于 close（输出流 drain 中）。取消判据用 exitedAt，
    // 避免「进程已退出但 close 未到」窗口里 cancel 误杀已自然完成的任务。
    record.exitedAt = Date.now()
    // 审查 #229 S6：exit 即收尾（finishedAt + 释放锁）。close 可能因孙进程持有 stdio
    // 迟到数秒，不能把「任务已结束」和「锁已释放」押在 close 上。
    finishRun(record, code)
  })
  child.on('close', (code) => {
    // 剩余清理：exit 未触发的极端路径（spawn error 后仅 close）在这里补收尾；幂等。
    // closedAt 必须先于 finishRun：SSE 的 done 以「stdio 已 drain」为准，exit 时提前
    // 发 done 会丢掉 exit 后、close 前到达的尾段输出（Sourcery SSE 丢最后一段日志）。
    record.closedAt = Date.now()
    finishRun(record, code)
    if (record.exitCode === null && Number.isInteger(code)) record.exitCode = code
    if (activeChildren) activeChildren.delete(child)
  })
  return record
}

// 常驻 worker 一轮：每轮一个伪 child（EventEmitter），让既有的 cancel / activeChildren /
// 关停等待逻辑一行不改地复用到常驻路径上。
//   · 伪 child.kill() → 给整个 worker 进程组发信号（cancel 语义：这一轮确实被杀了）；
//   · 伪 child 的 'exit'/'close' 在本轮有结果时按一次性 spawn 的相同顺序发出；
//   · worker 返回 fallback（连续启动失败/已降级）→ 摘掉伪 child，改走 spawnActionChild，
//     record / 锁都不换。
function startWorkerAction (record, action, worker, activeChildren, spawnImpl) {
  const pseudo = new EventEmitter()
  pseudo.pid = worker.pid
  pseudo.__runWorker = true
  pseudo.kill = (signal) => {
    try { worker.cancelRound(signal || 'SIGTERM') } catch (e) { /* worker 已退出 */ }
  }
  if (activeChildren) activeChildren.add(pseudo)
  record._child = pseudo
  record.runner = 'worker'
  // 收尾但不 spawn：只在「已收到停止请求」的 fallback 防御分支用。
  const finishWithoutSpawn = (reason) => {
    appendProduced(record, `\n[console] ${reason}\n`)
    record.exitCode = null
    record.exitedAt = Date.now()
    record.closedAt = Date.now()
    finishRun(record, null)
    pseudo.emit('exit', record.exitCode, null)
    pseudo.emit('close', record.exitCode, null)
    if (activeChildren) activeChildren.delete(pseudo)
  }
  const settle = (result) => {
    if (result && result.fallback) {
      // 防御（P3 must_fix）：这一轮已经收到过停止请求时，绝不能再起一整轮一次性 spawn。
      // worker 恰在用户点「停止」前一瞬自行退出（或关停竞态里被判死）时仍会返回 fallback，
      // 此时 spawn 等于把「停止」变成「立刻重跑一轮完整抓取+推送」。这里只落一条说明并收尾；
      // 锁/计时器照常由 finishRun 释放，record 留在同一轮里（不再有子进程可等）。
      if (record.cancelRequestedAt) {
        if (activeChildren) activeChildren.delete(pseudo)
        record._child = null
        finishWithoutSpawn('已收到停止请求，常驻 worker 启动失败不再重跑，本轮按已停止收尾')
        return
      }
      if (activeChildren) activeChildren.delete(pseudo)
      record._child = null
      record.runner = 'spawn'
      spawnActionChild(record, action, record._cacheDir, activeChildren, spawnImpl)
      return
    }
    if (result && result.timedOut) record.timedOut = true
    if (result && result.error) appendProduced(record, `\n[console] 常驻 worker：${result.error}\n`)
    // R1 返工 #2：worker 回报的 summary 是 busy（RUN_BUSY）唯一可靠的机器信号——spawn 路径只能靠
    // 输出文案认。必须留在 record 上给自动调度判定，不能只让 SSE/看板读一次就丢。
    if (result && result.summary && typeof result.summary === 'object') record.summary = result.summary
    record.exitCode = Number.isInteger(result && result.exitCode) ? result.exitCode : null
    record.exitedAt = Date.now()
    record.closedAt = Date.now()
    finishRun(record, record.exitCode)
    pseudo.emit('exit', record.exitCode, null)
    pseudo.emit('close', record.exitCode, null)
    if (activeChildren) activeChildren.delete(pseudo)
  }
  worker.run(action.args, { onOutput: (text) => appendProduced(record, text) }).then(settle).catch((e) => {
    appendProduced(record, `\n[console] 常驻 worker 调用失败：${e && e.message ? e.message : String(e)}\n`)
    settle({ ok: false, exitCode: 1 })
  })
  return record
}

// 只有「无参数的单轮正式运行」能走常驻 worker：dry-run / --check 走 qinglong 入口，
// --notify-test 是早退的自检分支，语义都不是「复用同一个进程跑 App.run()」。
function canUseRunWorker (action) {
  if (!action || action.entry !== 'single') return false
  if (!Array.isArray(action.args) || action.args.length > 0) return false
  // XBK_RUN_WORKER=0：显式降级开关（排障/对照用），默认开启。
  return process.env.XBK_RUN_WORKER !== '0'
}

function startAction (actionKey, now, activeChildren, cacheDir, lockToken, lockDir, deps = {}) {
  const action = ACTIONS[actionKey]
  const id = makeRunId(++runSeq)
  const record = {
    id,
    action: actionKey,
    label: action.label,
    startedAt: now,
    finishedAt: 0,
    exitedAt: 0, // exit 事件时刻（先于 close：stdout/stderr drain 中已不可取消）
    closedAt: 0, // close 事件时刻（stdio 全部 drain 完；SSE 只在此后发 done）
    exitCode: null,
    timedOut: false,
    output: '',
    outputTotalLength: 0,
    cancelled: false,
    spawnError: false, // v3.408：spawn 异步失败标记（ENOENT/EMFILE），自动调度据此不再无限重试
    runner: 'spawn', // 'worker' = 常驻进程内跑；'spawn' = 一次性子进程
    // 锁归属（startAction 内登记，exit 可能早于调用方后续赋值：收尾必须能直接释放锁）。
    // lockDir = 锁文件所在目录（控制台 stateDir）；cacheDir = 子进程 run.log 写入目录。
    _stateDir: lockDir || cacheDir,
    _lockToken: lockToken,
    _cacheDir: cacheDir
  }
  runs.set(id, record)
  if (runs.size > RUNS_KEEP_MAX) {
    // 只保留最近 RUNS_KEEP_MAX 条：按 seq 最小的清理（id=epoch.seq，同进程 epoch 恒定，seq 单调递增）。
    const oldest = [...runs.keys()].sort((a, b) => runs.get(a).startedAt - runs.get(b).startedAt).slice(0, runs.size - RUNS_KEEP_MAX)
    for (const k of oldest) runs.delete(k)
  }
  const worker = deps.worker !== undefined ? deps.worker : workerForChildren(activeChildren)
  if (worker && canUseRunWorker(action)) return startWorkerAction(record, action, worker, activeChildren, deps.spawnImpl || spawn)
  return spawnActionChild(record, action, cacheDir, activeChildren, deps.spawnImpl || spawn)
}

function releaseLockFor (record) {
  // 只有仍持有锁的本次运行才释放：锁被陈旧接管后 pid 换人，此时不误删。
  // 归属判定 pid + token 双匹配（单看 pid 会被 OS pid 复用/接管换主绕过，评审 Medium）。
  // 竞态收口（Sourcery #225 High）：takeover 已走 tmp+rename 原子换代，这里再加一道
  // **inode 一致性闸**（fstat(fd) vs stat(path)）——不一致即锁已被接管换名，直接放弃
  // 覆写；旧 fd 的任何写入都只落在孤儿 inode 上，碰不到新持有者的锁帧。
  // TOCTOU 收口（评审 Medium G5K + CodeQL js/file-system-race）：全程不 unlink 锁路径，
  // 释放动作本身保持原地覆写（rename 释放是无条件替换，反而会重新打开覆写新主的窗口）。
  // 返回值（Sourcery #225 M3）：true = 锁已释放（released 帧已写 / 已是 released / 不存在）；
  // false = 锁仍处于持有态（写失败 / 已归他人且未释放）——调用方必须对 false 响亮处理，
  // 不许静默当作已释放。
  const p = lockPath(record._stateDir)
  let fd = null
  try {
    fd = fs.openSync(p, 'r+')
  } catch (e) {
    // 只有 ENOENT 才是「锁已不在，无事可释放」；EACCES/EMFILE/EIO 等是「读不到/打不开」——
    // 旧实现一律 return true 会让调用方以为锁已释放，实际锁仍挂在盘上（D2-S3）。
    // 返回 false 让调用方响亮告警（finishRun / 受理失败分支都已有告警文案）。
    return !!e && e.code === 'ENOENT'
  }
  try {
    const raw = fs.readFileSync(fd, 'utf8')
    const data = JSON.parse(raw)
    if (data.pid === process.pid && data.token === record._lockToken) {
      // inode 一致性闸：两代不一致 = 已被 tmp+rename 接管换名，本 fd 只指向孤儿
      // inode——不覆写，锁归接管方负责（返回 false 如实上报）。
      let pathIno = 0
      try { pathIno = fs.statSync(p).ino } catch (e) { return !!e && e.code === 'ENOENT' /* 锁路径已消失 */ }
      if (fs.fstatSync(fd).ino !== pathIno) return false
      // 归属成立：原地单次 writeSync 覆写为 released 短帧（同 inode，无 unlink）。
      // released 帧必须**不大于**原帧（ASCII 锁帧下恒成立）：writeSync 定长覆写不会
      // 追长文件，短出的字节以空格补到原长（JSON 尾部空白合法）——任意时刻读到的
      // 要么是完整旧锁、要么是完整 released 帧，跨扇区半旧半新窗消失（v3.296 前
      // released 帧含 pid/startedAt/token，恒比原帧长，「补空格」分支是死代码，
      // 半旧半新承诺未兑现——三轮审查修正）。归属判定已完成，pid/startedAt/token
      // 无保留价值，短帧正是补空格分支生效的前提。
      const releasedFrame = Buffer.from('{"released":true}', 'utf8')
      const origLen = Buffer.byteLength(raw, 'utf8')
      let payload = releasedFrame
      if (origLen > releasedFrame.length) {
        payload = Buffer.concat([releasedFrame, Buffer.alloc(origLen - releasedFrame.length, 0x20)])
      }
      // 短写收口（Sourcery #225 M1）：writeSync 可能少写（信号中断/磁盘紧张），残尾
      // 旧字节会让 JSON.parse 失败 → fail-closed 10 分钟。按返回字节数循环补写到位。
      let off = 0
      while (off < payload.length) {
        off += fs.writeSync(fd, payload, off, payload.length - off, off)
      }
      fs.fsyncSync(fd)
      return true
    }
    // 不是我们的锁：已是 released 帧视为已释放；仍是活的他人锁则如实返回 false
    // （由持有方负责释放，我们不碰）。
    return data.released === true
  } catch (e) {
    return false
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch (e) { /* 已关 */ } }
  }
}

// ── 静态资产（前端现代化 v3.285）────────────────────────────────────────────
// 前端是 preact+htm standalone（scripts/console-assets/，无构建、无 CDN）；
// 动效库以 vendored 单文件随白名单一起伺服（同样无 CDN）。
// 仅伺服白名单内的静态文件：路径映射写死，不存在用户输入拼接（无路径穿越面）。
const ASSETS_DIR = path.join(__dirname, 'console-assets')
const STATIC_ASSETS = Object.freeze({
  '/assets/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/assets/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  // v3.365：拆出去的前端模块——顺序与 app.js 的 import 无关，但必须全部登记（缺一个 = 白屏）。
  '/assets/constants.js': { file: 'constants.js', type: 'text/javascript; charset=utf-8' },
  '/assets/format.js': { file: 'format.js', type: 'text/javascript; charset=utf-8' },
  // v3.366：API 层（端点函数 + 凭证）独立成模块，与 constants/format 同一条加载链。
  '/assets/api.js': { file: 'api.js', type: 'text/javascript; charset=utf-8' },
  // v3.367：视图层（组件 + 页面 + 主题/快照）拆出，app.js 只剩挂载与 BFCache。
  '/assets/ui.js': { file: 'ui.js', type: 'text/javascript; charset=utf-8' },
  // v3.368：再拆一刀——公用零件独立成 components.js（页面面板后来进 pages.js，外壳留 ui.js）。
  '/assets/components.js': { file: 'components.js', type: 'text/javascript; charset=utf-8' },
  // v3.369：页面面板独立成 pages.js（ui.js = 外壳：App + 主题/快照/回顶）。
  '/assets/pages.js': { file: 'pages.js', type: 'text/javascript; charset=utf-8' },
  '/assets/pure.mjs': { file: 'pure.mjs', type: 'text/javascript; charset=utf-8' },
  '/assets/htm-preact.module.js': { file: 'htm-preact.module.js', type: 'text/javascript; charset=utf-8' },
  // v3.326 日期区间：flatpickr 4.6.13 的 ESM 单文件 bundle（esbuild 打包，含 zh 语言包）
  // 与官方 CSS。两者都随白名单伺服，CSP script-src 'self' 覆盖，无 CDN。
  '/assets/flatpickr.js': { file: 'flatpickr.module.js', type: 'text/javascript; charset=utf-8' },
  '/assets/flatpickr.css': { file: 'flatpickr.css', type: 'text/css; charset=utf-8' },
  // v3.360 动效层：motion.js 是自家适配层，另一个是 esbuild 打成单文件的
  // motion/mini 14.6.0（MIT，无 CDN 依赖）。列表 FLIP 自己实现，不引第二个库。
  '/assets/motion.js': { file: 'motion.js', type: 'text/javascript; charset=utf-8' },
  '/assets/motion-lib.module.js': { file: 'motion-lib.module.js', type: 'text/javascript; charset=utf-8' },
  // 定位引擎：@floating-ui/dom 1.8.0（MIT）单文件 bundle，只含 computePosition/offset/flip/shift/size。
  '/assets/floating-ui.module.js': { file: 'floating-ui.module.js', type: 'text/javascript; charset=utf-8' },
  // 虚拟滚动：@tanstack/virtual-core 3.13.12（MIT）单文件 bundle，只含 Virtualizer。
  // 日志页用它算「只挂可视窗口的行」的窗口与总高度（1 MiB 尾部可达数千行）。
  '/assets/virtual-core.module.js': { file: 'virtual-core.module.js', type: 'text/javascript; charset=utf-8' }
})

// ── 资产去注释（v3.532）────────────────────────────────────────────────────
// 前端源码里注释占 30–48%（pages.js 尤甚），而 br 对中文注释只有 2–2.5:1：注释既占压缩前
// 字节、又几乎压不动，先抹成空白再压缩，16 份资产的 br 总量少 41.9%（见 CHANGELOG v3.532）。
// **等长空白而不是删除**：注释区间逐字符替换成空格，换行（\n / \r）原样保留 ⇒ 行号与列号
// 完全不变，堆栈里的行号仍对得上源码，也不改变 ASI 语义（换行一个都没少）。
const acorn = require('acorn')

function blankOut (chars, start, end) {
  for (let i = start; i < end; i++) {
    const ch = chars[i]
    if (ch !== '\n' && ch !== '\r') chars[i] = ' '
  }
}

// JS/MJS：用 acorn 的 onComment 拿**语法树认定的**注释区间——正则字面量里的 `/*`、字符串里的
// `//` 都不会被误判（手写扫描器在这两处必然出错）。解析失败一律抛错（fail-closed）：资产语法
// 错误说明发布内容本身是坏的，宁可让启动/部署当场红，也不能「跳过这份、继续伺服」。
function stripJsComments (src, label = 'JS 资产') {
  const comments = []
  try {
    acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', onComment: comments })
  } catch (e) {
    throw new Error(`${label} 解析失败，拒绝在语法树不完整时去注释：${e.message}`)
  }
  const chars = src.split('')
  for (const comment of comments) blankOut(chars, comment.start, comment.end)
  return chars.join('')
}

// CSS：剥 /* … */。必须跳过字符串字面量（`content: "/*"` 里的不是注释）并尊重 `\` 转义
// （`"a\"/*b"` 的引号不算结束）；未闭合注释抛错（fail-closed，与 JS 侧同口径）。
function stripCssComments (src, label = 'CSS 资产') {
  const chars = src.split('')
  let i = 0
  while (i < chars.length) {
    const ch = chars[i]
    if (ch === '"' || ch === "'") {
      i++
      while (i < chars.length) {
        if (chars[i] === '\\') { i += 2; continue }
        if (chars[i] === ch) { i++; break }
        i++
      }
      continue
    }
    if (ch === '/' && chars[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2)
      if (close < 0) throw new Error(`${label} 有未闭合的 /* 注释，拒绝猜测它的边界`)
      blankOut(chars, i, close + 2)
      i = close + 2
      continue
    }
    i++
  }
  return chars.join('')
}

// 按白名单登记的扩展名选剥离器：只有 .js/.mjs/.css 是文本源码；其它（将来若有图片/字体）
// 原样保留——二进制按 UTF-8 拆字符会损坏字节。
function stripAssetComments (spec, raw) {
  if (/\.m?js$/.test(spec.file)) return Buffer.from(stripJsComments(raw.toString('utf8'), spec.file), 'utf8')
  if (/\.css$/.test(spec.file)) return Buffer.from(stripCssComments(raw.toString('utf8'), spec.file), 'utf8')
  return raw
}

// 资产存储（v3.302）：启动时一次性读盘成快照（raw/br/gzip/ETag 常驻内存，各文件 < 100KB）。
// 版本号 = 各文件内容哈希拼接后的 sha16，renderPage 以 ?v=<sha16> 引用；带当前版本的 URL 可长缓存
// （public + immutable），裸 URL 仍 no-cache（测试与旧页面兼容）。部署 = systemd restart。
// 注：app.js 内部 `import './pure.mjs'` 不带版本号，走裸 URL 的 no-cache + ETag 协商（内容哈希仍参与
// 全站版本号，因此任一资产变更都会让页面引用的 app.js?v= 一起失效）。
//
// 一致性（评审 #236 · Sourcery Medium）：读盘前后各取一次 (mtime,size) 快照，不一致说明
// 部署正在替换资产 ⇒ 重试一次，仍不一致则 fail-closed，绝不把两个版本的资产拼在同一快照里。
let assetStore = null

function assetStatSignature () {
  return Object.entries(STATIC_ASSETS)
    .map(([, spec]) => {
      const st = fs.statSync(path.join(ASSETS_DIR, spec.file))
      return `${spec.file}:${st.size}:${st.mtimeMs}`
    })
    .join('|')
}

function buildAssetStore () {
  const table = new Map()
  const hashes = []
  for (const [route, spec] of Object.entries(STATIC_ASSETS)) {
    // v3.532：raw 是**去注释后**的字节——版本哈希、br/gzip 预压、响应体全部以它为准。
    // 所以注释一改版本号就变，旧页面的长缓存 URL 不会被新字节污染。
    const raw = stripAssetComments(spec, fs.readFileSync(path.join(ASSETS_DIR, spec.file)))
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16)
    table.set(route, {
      spec,
      raw,
      // v3.532：Node 侧预压两个表示（br q11 / gzip 9），按 Accept-Encoding 协商直发；
      // 现网该路由的 header_up -Accept-Encoding 只摘客户端头、Caddy 的 Go transport 会补回 gzip，线上实为
      // gzip → 边缘解压 → br6 重压；去掉该头才省掉这步（opt-web 取证：每请求 encode ≈19 ms，identity 7 ms；本机未复测）。
      br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }),
      gzip: zlib.gzipSync(raw, { level: 9 }),
      etag: `"${hash}"`,
      gzipEtag: `"${hash}-gz"`,
      brEtag: `"${hash}-br"`
    })
    hashes.push(hash)
  }
  return {
    table,
    version: crypto.createHash('sha256').update(hashes.join('|')).digest('hex').slice(0, 16)
  }
}

function loadAssets () {
  if (assetStore) return assetStore
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = assetStatSignature()
    const built = buildAssetStore()
    if (before === assetStatSignature()) {
      assetStore = built
      return assetStore
    }
  }
  throw new Error('控制台前端资产在读取期间被替换（部署进行中？），拒绝以混合版本继续')
}

// 资产基址（v3.375）：版本号放进**路径**而不是查询串。
// 原因：模块内部的 `import './pages.js'` 会按相对路径解析，查询串不会跟着走——只有把版本
// 放进目录，整张 ESM 图才共享同一个版本前缀，所有文件都能 immutable 长缓存；页面每次打开
// 也就不再对 11 个模块发条件请求（304 也要一来一回）。
function assetBase () {
  try {
    return `/assets/${loadAssets().version}`
  } catch (e) {
    // createConsole 的启动闸已保证资产可读；这里兜底成裸 URL，页面仍可用（只是没有长缓存）。
    return '/assets'
  }
}

// Accept-Encoding 里某个 token 的 q 值：显式项优先，缺失时才落 `*` 通配；两者都没有返回 null。
// 非法 q 值按 0（拒绝）——与 RFC 9110「不可解析即不可接受」同向。两个协商入口
// （acceptsGzip 与静态资产的编码选择）共用这一份解析，避免多处同构循环各自漂移。
function acceptQuality (header, token) {
  let explicit = null
  let wildcard = null
  for (const part of String(header || '').split(',')) {
    const segs = part.trim().toLowerCase().split(';')
    const name = segs[0].trim()
    if (name !== token && name !== '*') continue
    const qseg = segs.slice(1).map((x) => x.trim()).find((x) => x.startsWith('q='))
    let q = 1
    if (qseg) {
      const val = Number(qseg.slice(2))
      q = Number.isFinite(val) ? val : 0
    }
    if (name === token) explicit = q
    else wildcard = q
  }
  return explicit !== null ? explicit : wildcard
}

// 静态资产编码协商（v3.532）：br 优先，gzip 次之，identity 兜底。
// 判据与 acceptsGzip 同一份 acceptQuality（不另写一套循环）：br 显式 q>0 且不低于 gzip 的 q
// 时选 br（同 q 选压缩率更高的那个）；否则 gzip q>0 选 gzip；都不接受就发原文。
function pickAssetEncoding (header) {
  const brQ = acceptQuality(header, 'br')
  const gzipQ = acceptQuality(header, 'gzip')
  if (brQ !== null && brQ > 0 && (gzipQ === null || brQ >= gzipQ)) return 'br'
  if (gzipQ !== null && gzipQ > 0) return 'gzip'
  return 'identity'
}

// Accept-Encoding：按 RFC 9110 只认「显式接受且 q>0」的 gzip（含 * 通配）。
// 优先级（D1-N2）：显式 gzip 的 q 永远压过 * —— `gzip;q=0, *` 是「明确拒绝 gzip，其余随你」，
// 旧实现按出现顺序先命中 `*`（无 q ⇒ 视为接受）就返回 true，仍回压缩体。
function acceptsGzip (header) {
  const q = acceptQuality(header, 'gzip')
  return q !== null && q > 0
}

// Accept-Encoding 里的 identity：**默认接受**，只有显式 `identity;q=0`（或 `*;q=0` 且
// 没有 identity 例外）才算拒绝。压缩与 identity 都不可接受时不能再硬塞 identity——
// 那是一个客户端明确拒绝的表示（Sourcery Medium）；JSON 出口改回 406。
// If-None-Match：支持 *、逗号列表与弱比较（GET 语义）。
function etagMatches (header, etag) {
  const raw = String(header || '').trim()
  if (!raw) return false
  if (raw === '*') return true
  const strip = (v) => v.trim().replace(/^W\//, '')
  const mine = strip(etag)
  return raw.split(',').some(candidate => strip(candidate) === mine)
}

// 资产路由解析（v3.375）：裸路径照旧，另外接受 /assets/<16 位内容版本>/<文件>。
// 版本段只做格式校验、不比对当前值——部署前打开的旧页面仍能取到文件，不会白屏。
const VERSIONED_ASSET_RE = /^\/assets\/([0-9a-f]{16})\/([A-Za-z0-9._-]+)$/
function resolveAssetRoute (pathname) {
  if (Object.prototype.hasOwnProperty.call(STATIC_ASSETS, pathname)) {
    return { route: pathname, spec: STATIC_ASSETS[pathname], version: null }
  }
  const m = VERSIONED_ASSET_RE.exec(pathname)
  if (m === null) return null
  const route = `/assets/${m[2]}`
  if (!Object.prototype.hasOwnProperty.call(STATIC_ASSETS, route)) return null
  return { route, spec: STATIC_ASSETS[route], version: m[1] }
}

function serveStatic (req, res, route, spec, assetVersion = null) {
  let store
  try {
    store = loadAssets()
  } catch (e) {
    sendJson(res, 500, { error: '控制台前端资产缺失（仓库不完整？）' })
    return
  }
  const entry = store.table.get(route)
  // v3.532：一个 URL 三个表示（br / gzip / identity），ETag 按编码分后缀、Vary 已声明，
  // 缓存与 304 都按**实际发送的那个表示**对账——否则 br 体的 304 会让缓存拿 gzip 体。
  const encoding = pickAssetEncoding(req.headers['accept-encoding'])
  const assetEtag = encoding === 'br' ? entry.brEtag : encoding === 'gzip' ? entry.gzipEtag : entry.etag
  const variant = encoding === 'br' ? entry.br : encoding === 'gzip' ? entry.gzip : entry.raw
  // 内容寻址有两种写法：旧页面的 ?v=<version>，和新页面把版本写进路径（/assets/<version>/file）。
  // 路径写法只在**版本等于当前资产哈希**时发 immutable；部署前打开的旧页面仍能取到文件
  // （宁可给它当前字节，也不要 404 白屏），但只能 no-store——否则会把新字节写进旧版本的
  // 缓存键里，同一页面上「旧模块 + 新模块」混跑，而浏览器还以为拿到的是那个版本。
  let versioned = false
  let cacheControl
  if (assetVersion !== null) {
    versioned = assetVersion === store.version
    cacheControl = versioned ? 'public, max-age=31536000, immutable' : 'no-store'
  } else {
    try {
      versioned = new URL(req.url, 'http://localhost').searchParams.get('v') === store.version
    } catch (e) { /* 畸形 URL 交给上层校验；这里按裸 URL 处理 */ }
    cacheControl = versioned ? 'public, max-age=31536000, immutable' : 'no-cache'
  }
  const headers = {
    'Content-Type': spec.type,
    // 内容寻址：?v=<全站版本号> 或 /assets/<版本>/file 命中即同一份字节，可 immutable 长缓存一年。
    // public 而非 private：资产是前端代码/样式，与调用方身份无关（任何人拿到的都是同一份，
    // 不含凭证与推送数据），允许 CDN/共享缓存存一份供未鉴权请求复用，省掉回源的 401 往返；
    // 数据面不在此列——HTML 由 applyPageHeaders 明确 no-store，API 出口按各分支自设 Cache-Control。
    // 裸 URL（app.js 内部 `import './pure.mjs'`）不走内容寻址，仍 no-cache + ETag 协商。
    'Cache-Control': cacheControl,
    ETag: assetEtag,
    Vary: 'Accept-Encoding'
  }
  if (etagMatches(req.headers['if-none-match'], assetEtag)) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  // Content-Length 显式写：writeHead 之后 Node 不再补，缺它就只能走 chunked。它与
  // Content-Encoding 必须是**同一个表示**的（br 体的长度不能报成 gzip 的）。
  if (encoding !== 'identity') headers['Content-Encoding'] = encoding
  headers['Content-Length'] = String(variant.length)
  res.writeHead(200, headers)
  res.end(variant)
}

// ── HTML 看板 ──────────────────────────────────────────────────────────────
function escapeHtml (s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// ── 访问日志（v3.300）──────────────────────────────────────────────────────
// 时间戳口径与 run.log 留痕戳同源（xbk_utils.shanghaiStamp：sv-SE + Asia/Shanghai，惰性 Intl +
// ICU 异常兜底）；at 是展示字段（数组下标即权威时序），格式 YYYY-MM-DD HH:mm:ss。
const accessStamp = (now = new Date()) => shanghaiStamp(now)

// 导出文件名的时间戳：YYYYMMDD-HHmmss（Asia/Shanghai，与 run.log 同口径，用户看到的就是北京时间）。
// 纯 ASCII：Content-Disposition 的 filename= 放非 ASCII 时各浏览器落盘名不一致，
// 中文兼容靠「文件名只用 ASCII」，不是靠 RFC 5987 的 filename*。
function exportStamp (now = new Date()) {
  // 不再切 accessStamp 的字符串：它 ICU 异常时兜底 ISO（UTC），照切会把 UTC 时分标成北京时间
  // （Sourcery #315-8）。中国无夏令时，直接 +8 与 Asia/Shanghai 等价。
  // 精确到秒：同一分钟内连导两次不会撞名、后一次不会覆盖前一次（Sourcery #315-7）。
  const t = (now instanceof Date ? now.getTime() : Date.now()) + SHANGHAI_OFFSET_MS
  const d = new Date(t)
  const p2 = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}-${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`
}

// 敏感键名判定：把键名里的 %XX 逐层解到不动点再小写（堵 %74oken= / %2574oken= 等
// 编码键名；16 轮上限防病态深嵌套）。
function isSecretParamKey (key) {
  let s = String(key == null ? '' : key)
  for (let round = 0; round < 16; round++) {
    let d
    try { d = decodeURIComponent(s) } catch (e) { d = bestEffortDecode(s) }
    if (d === s) break
    s = d
  }
  const lower = s.toLowerCase()
  return SECRET_PARAM_HINTS.some((hint) => lower.includes(hint))
}

// 原串里的裸控制字符转成 %XX：请求行本不该含它们，但 sanitize 的输出会进 JSON/页面，
// 不能把 C0/C1 原样留在日志里（D2-N2）。
function escapeControlChars (s) {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const cp = s.charCodeAt(i)
    out += (cp < 0x20 || cp === 0x7f) ? `%${cp.toString(16).toUpperCase().padStart(2, '0')}` : s[i]
  }
  return out
}

// 尽力解码（评审 231-555）：decodeURIComponent 全串版对任何畸形 % 序列整体抛错，
// 导致「编码 token 键 + 无关畸形转义」同串时 token 洗不掉。逐段解码：可解的 %xx
// 解开，非法序列原样保留——不抛错、不丢段。
function bestEffortDecode (s) {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c !== '%') { out += c; continue }
    const hex = s.slice(i + 1, i + 3)
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      out += String.fromCharCode(Number.parseInt(hex, 16))
      i += 2
    } else {
      out += c
    }
  }
  return out
}

function sanitizeAccessPath (raw) {
  // 脱敏硬闸（蓝图防线 1 / D2-N1 / D2-N2）：
  // ① 判定用「解码到不动点」的键名（堵 %74oken= / %2574oken= 与 access_token= 等派生键）；
  // ② 落盘用**原串**逐段改写——旧实现返回解码后的整条 URL，既可能含 %0A 解出的控制字符，
  //    也与真实请求行不再一一对应（排障时按日志无法定位请求）；
  // ③ 只替换命中键的**值**：非敏感参数的值原样保留（值里出现 "token" 字样不等于它就是
  //    凭证，不得整段删除）；
  // ④ 畸形 % 序列不抛错（bestEffortDecode 逐段解），先例口径同 sessionCookieValue。
  const src = typeof raw === 'string' ? raw : String(raw == null ? '' : raw)
  const parts = src.split(/([?&;#])/)
  let out = ''
  for (const part of parts) {
    if (part === '?' || part === '&' || part === ';' || part === '#') { out += part; continue }
    const eq = part.indexOf('=')
    if (eq < 0) { out += part; continue }
    const key = part.slice(0, eq)
    out += isSecretParamKey(key) ? `${key}=***` : part
  }
  return escapeControlChars(out)
}

function shouldLogAccess (method, pathname, statusCode) {
  // 降噪白名单（蓝图「记什么」）：2xx/304 且命中白名单才免记；其余（含 401/404/5xx）全记。
  // 304（D2-S10）是浏览器缓存的正常命中——静态资产每次协商都 304，旧实现把它们全塞进
  // 200 条环形，把真正的可疑请求挤掉。304 只对白名单路径免记（非白名单 304 仍记）。
  // 白名单 = GET / 页面、GET /api/status、GET /api/runs 列表、GET /api/runs/:id 详情、
  // POST /api/runs/detail（D4：前端实际形态，响应体与 GET /:id 等价）、静态三资产、
  // GET /api/runs/stream（v3.300 3.1：SSE 连接分钟级，finish 时 ms=整段连接时长，
  // 照记会污染「慢请求」读数；非 2xx 照记）。
  // /api/access-log 自身 200 不在名单 → 入日志（自举，蓝图防线 3）。
  const okStatus = (statusCode >= 200 && statusCode <= 299) || statusCode === 304
  if (!okStatus) return true
  const m = method === 'GET'
  const p = String(pathname || '')
  if (m && (p === '/' || p === '/api/status' || p === '/api/runs' || p === '/api/runs/stream' ||
    p === '/api/stream' ||
    resolveAssetRoute(p) !== null)) return false
  if (m && RUN_DETAIL_PATH_RE.test(p)) return false // D4：GET 详情轮询
  if (method === 'POST' && p === '/api/runs/detail') return false // D4：POST 详情轮询（前端实际形态）
  return true
}

function renderPage (state, sessionToken, theme, instanceId = '') {
  // C2-016：旧签名的第二个参数 runsList 从未被使用（`/` 的 HTML 壳不含 run 列表，列表走
  // /api/runs），调用方却每次打开页面都对全部 runs 排一次序。参数已删，排序一并去掉。
  const statusText = formatStatus(state)
  const statusLines = statusText.split('\n').map(escapeHtml)
  // 浏览器流（Sourcery High）：fetch/ESM 也带不了页内凭证之外的上下文，token 由本函数
  // 注入 JSON 岛交给前端 fetch。仅在本请求本身通过鉴权后才回显（token 已验证合法，原样
  // 传递；不新增任何存储）。
  // 兼容语义：<noscript> 环境保留纯 HTML 降级（状态文本 + 提示），核心信息不丢。
  // Sourcery G_4Kk：资产 URL 不再拼 tokenSuffix——资产鉴权已由会话 Cookie 覆盖
  // （页面响应下发 xbk_session，同源请求自动携带），URL 里重复凭证只会多日志暴露面。
  // A1：boot 凭证只认调用方传入的「本次请求实际通过验证的 token」。页面已不能靠
  // `?token=` 打开（authorize 不读查询参数），因此这里**没有** query 回退分支——
  // 未验证的查询串永远不会被写进 JSON 岛。
  const bootToken = typeof sessionToken === 'string' ? sessionToken : ''
  // JSON 岛（<script type="application/json"> 的文本内容）：script 文本不做 HTML 实体解码，
  // escapeHtml 的 &quot; 会原样留在 JSON 里被前端 parse 成错误 token（Sourcery vwK）。
  // 只需防 </script> 逃逸与注释/CDATA 攻击：把 < 和控制字符转成 \uXXXX JSON 转义
  // （JSON.parse 会还原成原字符；/ 也转义防 </script> 序列被拼出）。
  // instance：本实例（按 stateDir 派生）的稳定短 id，随 boot 下发。前端用它给「首屏快照」
  // 做命名空间——同一浏览器 origin 先后服务过不同实例时，旧快照不会串到新实例页面上。
  // 只是 stateDir 的截断哈希（8 hex），不含 token，也不可反推路径。
  const assetBaseUrl = assetBase()
  const bootJson = JSON.stringify({ token: bootToken, version: APP_VERSION, instance: instanceId })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
  // 首屏模块预加载（v3.373）：app.js 是唯一入口，浏览器必须先拿到并解析它才知道有 12 个
  // 依赖模块——「取 app.js → 解析 → 再并发取模块」是一段可见的瀑布。这里按体积从大到小
  // 预声明整张静态 import 闭包（test_console.js 用 acorn 算闭包逐字对账，漏一个/多一个都红）。
  // 预加载与入口共用同一个**版本路径**（v3.375）：模块说明符是 './xxx.js'，从
  // /assets/<version>/app.js 解析出来就是 /assets/<version>/xxx.js，和预加载逐字相同；
  // 带查询串会换缓存键（同一文件下两次），带 crossorigin 也会换——两者都让预加载白做。
  // flatpickr 写路由名 /assets/flatpickr.js（真实文件名 flatpickr.module.js，写后者 404）。
  // app.js 自己不加 preload：<script type="module" src> 就是它的取用点。
  return `<!doctype html>
<html lang="zh-CN" data-theme="${THEMES.includes(theme) ? theme : THEMES[0]}"><head><meta charset="utf-8"><title>xbk-push 控制台</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="${THEME_BG[theme] || THEME_BG.deep}">
<meta http-equiv="Content-Security-Policy" content="${CSP_HEADER}">
<link rel="stylesheet" href="${assetBaseUrl}/flatpickr.css">
<link rel="stylesheet" href="${assetBaseUrl}/app.css">
<link rel="modulepreload" href="${assetBaseUrl}/pages.js">
<link rel="modulepreload" href="${assetBaseUrl}/flatpickr.js">
<link rel="modulepreload" href="${assetBaseUrl}/components.js">
<link rel="modulepreload" href="${assetBaseUrl}/ui.js">
<link rel="modulepreload" href="${assetBaseUrl}/htm-preact.module.js">
<link rel="modulepreload" href="${assetBaseUrl}/pure.mjs">
<link rel="modulepreload" href="${assetBaseUrl}/motion.js">
<link rel="modulepreload" href="${assetBaseUrl}/motion-lib.module.js">
<link rel="modulepreload" href="${assetBaseUrl}/floating-ui.module.js">
<link rel="modulepreload" href="${assetBaseUrl}/virtual-core.module.js">
<link rel="modulepreload" href="${assetBaseUrl}/api.js">
<link rel="modulepreload" href="${assetBaseUrl}/constants.js">
<link rel="modulepreload" href="${assetBaseUrl}/format.js">
</head><body>
<div id="app"><div class="boot-fallback" role="alert">
<p class="boot-fail-title">页面没加载出来</p>
<p class="boot-fail-hint">多半是网络断了一下，或者刚更新过页面。刷新一下（下拉刷新，或重新点开链接）通常就好。</p>
</div><noscript>
<section style="max-width:60rem;margin:2rem auto;font-family:system-ui,sans-serif">
<h1>xbk-push 控制台（无脚本降级）</h1>
<pre>${statusLines.join('\n')}</pre>
<p>前端需要启用 JavaScript 才能使用触发与实时刷新。可用动作：试运行（抓取但不推送）、正式运行一轮（真实推送）、环境检查（不抓取不推送）、通知自检（真实推送一条测试消息）。</p>
</section>
</noscript></div>
<script type="application/json" id="xbk-boot">${bootJson}</script>
<script type="module" src="${assetBaseUrl}/app.js"></script>
</body></html>`
}

// ── HTTP 服务 ──────────────────────────────────────────────────────────────
// 鉴权（A1 收紧）：只认 `Authorization: Bearer <token>`（命令行/API/前端 fetch）与
// `POST /login` 成功后下发的 HttpOnly 会话 Cookie（浏览器页面/读面）。
// `?token=` 查询参数**不再是凭证**——它会进访问日志、浏览器历史与 Referer，旧书签
// 一律落到登录页，由用户重新输入 token（有意的安全收紧，见 README）。
// 单用户自用工具，恒定 token 已足够；timingSafeEqual 防时序侧信道。
// 解析不用正则（CodeQL js/polynomial-redos：`Bearer ` + 大量空白会让 `\s+(.+)$` 回溯）：
// 手写前缀匹配 + 切片，线性且语义等价（`Bearer ` 后取剩余全部，trim 一次容忍尾随空白）。
const BEARER_PREFIX = 'Bearer '
// RFC 9110：auth-scheme 大小写不敏感——`bearer <token>` 同样合法，客户端按规范
// 发小写 scheme 不得被 401（v3.296 修正）。仍走手写前缀匹配 + 切片（不引入正则）。
const BEARER_PREFIX_LOWER = 'bearer '
// CSP 完整指令（v3.296：frame-ancestors 只能经 HTTP 响应头下发——<meta http-equiv>
// 形态被浏览器按规范忽略，此前仅 meta 承载的 frame-ancestors 'none' 是 no-op）。
// GET / 以响应头下发完整 CSP；HTML 内 meta 保留同串兜底（中间层剥头时仍有约束）。
const CSP_HEADER = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"

// 未授权首屏（审查 #224）：从聊天点开链接时 SameSite=Lax 的 Cookie 仍可能不到，
// 旧实现只回裸 JSON {"error":"unauthorized"}，用户看不出该怎么恢复。
// v3.357：同一个页面承担第二因子（谷歌验证器）输入；requireCode=true 时先校验访问令牌，
// 再输入 6 位码/恢复码。token 只经 POST 表单回填（hidden），不写日志、不预填到可见输入框。
function renderUnauthorizedPage (options = {}) {
  const requireCode = options.requireCode === true
  const token = typeof options.token === 'string' ? options.token : ''
  const error = typeof options.error === 'string' ? options.error : ''
  const title = requireCode ? '需要两步验证' : '需要访问令牌'
  const intro = requireCode
    ? '继续输入 Google Authenticator 里的 6 位数字；手机丢了可输入保存的恢复码。'
    : '会话未携带有效凭证（链接可能来自聊天/书签，或 Cookie 已过期）。输入部署时设置的 <code>XBK_CONSOLE_TOKEN</code> 继续。'
  const tokenField = requireCode && token
    ? `<input type="hidden" name="token" value="${escapeHtml(token)}">`
    : `<label for="token">访问令牌（至少 16 字符）</label>
    <input id="token" name="token" type="password" autocomplete="current-password" minlength="16" required${requireCode ? '' : ' autofocus'}>`
  const codeField = requireCode
    ? `<label for="code">验证器验证码 / 恢复码</label>
    <input id="code" name="code" type="text" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="24" inputmode="text" required${token ? ' autofocus' : ''}>
    <p class="hint">验证码 30 秒变一次；恢复码在开启两步验证时只显示一次。</p>`
    : ''
  // 「记住这台设备」（v3.374）：默认勾选——自用工具 + 纯 IP 部署用不了 Passkey，
  // 90 天免验证码是这套方案唯一的使用体验来源；不勾就还是每次都要输码。
  const rememberField = requireCode
    ? '<label class="remember"><input type="checkbox" name="remember" value="1" checked> 记住这台设备（90 天内在这台浏览器上不用再输验证码）</label>'
    : ''
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · xbk-push 控制台</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1420; color: #e6edf7; font: 15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { width: min(420px, calc(100vw - 32px)); background: #171e2e; border: 1px solid #2a3550; border-radius: 12px; padding: 24px; }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { color: #9aa8c0; margin: 0 0 16px; }
  label { display: block; font-size: 13px; color: #9aa8c0; margin-bottom: 6px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #33405f; background: #0f1420; color: #e6edf7; font: inherit; }
  button { margin-top: 12px; width: 100%; padding: 10px 12px; border: 0; border-radius: 8px; background: #356fd6; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  .remember { display: flex; align-items: center; gap: 8px; margin: 12px 0 0; font-size: 13px; color: #9aa8c0; }
  .remember input { width: auto; margin: 0; }
  .hint { font-size: 12px; margin: 14px 0 0; }
  .error { font-size: 13px; color: #ffb4b4; margin: 0 0 12px; }
</style></head>
<body><main>
  <h1>${title}</h1>
  <p>${intro}</p>
  ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
  <form method="post" action="/login">
    ${tokenField}
    ${codeField}
    ${rememberField}
    <button type="submit">${requireCode ? '验证并打开' : '打开控制台'}</button>
  </form>
  <p class="hint">${requireCode
    ? '两步验证只保护浏览器打开控制台；接口仍使用访问令牌。'
    : '令牌只用于本次登录；成功后写入 HttpOnly 会话 Cookie，地址栏不会保留令牌。请勿把登录链接或令牌转发给他人。'}</p>
</main></body></html>`
}
// 会话 Cookie 名（Sourcery G_oJ：ESM import/静态资产请求无法带 Authorization 头，
// 页面鉴权后下发 HttpOnly Cookie，浏览器同源请求自动携带）。
const SESSION_COOKIE = 'xbk_session'
// 从 Cookie 头取会话值：手写解析（分号分段 + 首个 = 切分），不用正则
// （CodeQL js/polynomial-redos：cookie 值虽是自产 token，解析仍保持线性）。
// Sourcery Critical G_4Ki：decodeURIComponent 对畸形序列（如 %）会抛 URIError——
// 任何畸形 Cookie 都不能炸请求处理器：解析异常一律按「无有效 Cookie」处理。
function sessionCookieValue (cookieHeader) {
  return cookieValue(cookieHeader, SESSION_COOKIE)
}
// 主题记忆（v3.323）：只影响配色。CSP 是 script-src 'self'（禁内联脚本），前端无法在
// 首帧前读 localStorage，所以选择放 Cookie，由服务端写进 <html data-theme>；前端切换时
// 只改属性 + 写 cookie，下次打开首帧就是对的（浅色不会先闪一帧深色）。
const THEME_COOKIE = 'xbk_theme'
const THEMES = ['deep', 'material', 'nord', 'light']
// 主题底色（与 app.css 里各 data-theme 的 --bg 一一对应）：写进 <meta name="theme-color">，
// 让 Android Chrome 的地址栏/状态栏跟着页面底色走。缺了它，系统栏是浅色的，切页或重绘时
// 顶部会先闪一下白——和根快照透明是同一类「漏白」，只是漏在浏览器 UI 上。
const THEME_BG = Object.freeze({ deep: '#0b0f17', material: '#100e14', nord: '#1a1f27', light: '#f3f5f9' })
function themeCookieValue (cookieHeader) {
  const value = rawCookieValue(cookieHeader, THEME_COOKIE)
  return THEMES.includes(value) ? value : THEMES[0]
}
// ── 两步验证（Google Authenticator / TOTP）──────────────────────────────────
// 设计边界（v3.357）：只保护「浏览器打开控制台」这一步，接口仍沿用访问令牌。
// 这样不会悄悄破坏现有 curl/脚本；用户以后要收紧接口时再单独加闸。
// 2FA 配置落盘 <stateDir>/console-2fa.json（writeAtomic → 0600），文件损坏时拒启
// （fail-closed），不把「配置坏了」静默降级成「没有 2FA」。
const TWO_FACTOR_FILE = 'console-2fa.json'
const TWO_FACTOR_SCHEMA = 1
const TWO_FACTOR_COOKIE = 'xbk_2fa'
const TWO_FACTOR_COOKIE_MAX_AGE_S = 12 * 60 * 60
const TWO_FACTOR_PENDING_TTL_MS = 10 * 60 * 1000
const TWO_FACTOR_PENDING_MAX = 10
const TWO_FACTOR_ENABLE_RESULT_TTL_MS = 2 * 60 * 1000
const TWO_FACTOR_FILE_MAX_BYTES = 32 * 1024
const TWO_FACTOR_RECOVERY_COUNT = 10
const TWO_FACTOR_LOGIN_MAX_FAILS = 10
const TWO_FACTOR_LOGIN_WINDOW_MS = 5 * 60 * 1000
const LOGIN_FAILURE_MAX_KEYS = 1024
const TWO_FACTOR_SECRET_RE = /^[A-Z2-7]{16,128}$/
const TOTP_PERIOD_S = 30
const TOTP_DIGITS = 6
const TOTP_WINDOW = 1
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32Encode (buf) {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return out
}

function base32Decode (text) {
  const raw = String(text || '').toUpperCase()
  let end = raw.length
  while (end > 0 && raw.charCodeAt(end - 1) === 61) end--
  const clean = raw.slice(0, end)
  if (clean.length === 0) return null
  let bits = 0
  let value = 0
  const out = []
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx === -1) return null
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

function generateTotpSecret () {
  return base32Encode(crypto.randomBytes(20))
}

// 二维码只是「少敲一串密钥」的便利；生成失败时返回空串，页面仍可手输密钥。
// 用 qrcode-generator（MIT、零传递依赖）产出 SVG data URI，不引 CDN，也不需要前端构建。
function totpQrDataUrl (otpauth) {
  if (typeof otpauth !== 'string' || otpauth === '') return ''
  try {
    const qr = qrcode(0, 'M')
    qr.addData(otpauth)
    qr.make()
    const svg = qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true })
    return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
  } catch {
    return ''
  }
}

function totpCodeAt (secret, atMs = Date.now()) {
  const key = base32Decode(secret)
  if (!key || key.length === 0) return null
  const ms = Number.isFinite(atMs) ? atMs : Date.now()
  const counter = Math.floor(ms / 1000 / TOTP_PERIOD_S)
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 0x100000000) & 0xffffffff, 0)
  buf.writeUInt32BE(counter >>> 0, 4)
  const digest = crypto.createHmac('sha1', key).update(buf).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const value = ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3]
  return String(value % 1000000).padStart(TOTP_DIGITS, '0')
}

function totpStepAt (secret, code, atMs = Date.now(), window = TOTP_WINDOW) {
  const normalized = String(code || '').trim()
  if (!/^[0-9]{6}$/.test(normalized)) return null
  const base = Number.isFinite(atMs) ? atMs : Date.now()
  for (let offset = -window; offset <= window; offset++) {
    const at = base + offset * TOTP_PERIOD_S * 1000
    const candidate = totpCodeAt(secret, at)
    if (candidate !== null && timingSafeEqualStr(candidate, normalized)) {
      return Math.floor(at / 1000 / TOTP_PERIOD_S)
    }
  }
  return null
}

function verifyTotpCode (secret, code, atMs = Date.now(), window = TOTP_WINDOW) {
  return totpStepAt(secret, code, atMs, window) !== null
}

function normalizeRecoveryCode (code) {
  return String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '')
}

function recoveryHash (code, salt) {
  return crypto.createHash('sha256').update(salt + ':' + normalizeRecoveryCode(code)).digest('hex')
}

function generateRecoveryCodes (count = TWO_FACTOR_RECOVERY_COUNT) {
  const out = []
  const seen = new Set()
  while (out.length < count) {
    const raw = base32Encode(crypto.randomBytes(5)).slice(0, 8)
    if (seen.has(raw)) continue
    seen.add(raw)
    out.push(raw.slice(0, 4) + '-' + raw.slice(4))
  }
  return out
}

function recoveryRecordOf (codes) {
  const salt = crypto.randomBytes(16).toString('hex')
  return { salt, hashes: codes.map((code) => recoveryHash(code, salt)) }
}

function consumeRecoveryCode (record, code) {
  if (!record || typeof record.salt !== 'string' || !Array.isArray(record.hashes)) return null
  const candidate = recoveryHash(code, record.salt)
  const candidateBuf = Buffer.from(candidate, 'hex')
  for (let i = 0; i < record.hashes.length; i++) {
    const h = record.hashes[i]
    if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)) continue
    const saved = Buffer.from(h, 'hex')
    if (saved.length === candidateBuf.length && crypto.timingSafeEqual(saved, candidateBuf)) {
      const hashes = record.hashes.slice()
      hashes.splice(i, 1)
      return { ...record, hashes }
    }
  }
  return null
}

// Cookie 头解析的单一实现：rawCookieValue 只做分段/trim（主题这类自产 ASCII 值直接用，不 decode），
// cookieValue 在其上叠加 decodeURIComponent + 畸形序列兜底。线性扫描，不用正则（CodeQL ReDoS 口径）。
function rawCookieValue (cookieHeader, name) {
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) return null
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() !== name) continue
    const value = part.slice(eq + 1).trim()
    return value.length === 0 ? null : value
  }
  return null
}

function cookieValue (cookieHeader, name) {
  const raw = rawCookieValue(cookieHeader, name)
  if (raw === null) return null
  try { return decodeURIComponent(raw) } catch (e) { return null }
}

function twoFactorCookieValue (cookieHeader) {
  return cookieValue(cookieHeader, TWO_FACTOR_COOKIE)
}

function twoFactorCookieSignature (secret, ts) {
  return crypto.createHmac('sha256', secret).update('xbk-2fa:' + ts).digest('base64url')
}

function makeTwoFactorCookie (secret, now = Date.now()) {
  const ts = String(Math.floor(now))
  return ts + '.' + twoFactorCookieSignature(secret, ts)
}

function verifyTwoFactorCookie (value, secret, now = Date.now()) {
  if (typeof value !== 'string' || typeof secret !== 'string' || secret.length === 0) return false
  const dot = value.indexOf('.')
  if (dot <= 0 || dot === value.length - 1) return false
  const tsText = value.slice(0, dot)
  const sig = value.slice(dot + 1)
  if (!/^\d{10,16}$/.test(tsText)) return false
  const ts = Number(tsText)
  const age = now - ts
  // 允许 5 分钟时钟回拨；超过 12 小时（或未来太远）一律重验。
  if (!Number.isFinite(age) || age > TWO_FACTOR_COOKIE_MAX_AGE_S * 1000 || age < -5 * 60 * 1000) return false
  return timingSafeEqualStr(sig, twoFactorCookieSignature(secret, tsText))
}

function isSecureRequest (req) {
  if (req && req.socket && req.socket.encrypted === true) return true
  const proto = req && req.headers && req.headers['x-forwarded-proto']
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https'
}

function secureCookieSuffix (req) {
  return isSecureRequest(req) ? '; Secure' : ''
}

// 反向代理后的客户端地址：控制台生产部署只绑回环（Caddy 在本机转发），
// 只有同机连接（localAddress === remoteAddress）的 X-Forwarded-For 才可信；
// 直连来源一律用 socket 地址，避免伪造头把失败计数甩到别人头上（Sourcery：一个用户锁死所有代理后用户）。
function clientAddress (req) {
  const socket = req && req.socket
  const socketAddr = String((socket && socket.remoteAddress) || '')
  const sameHost = Boolean(socket && socket.localAddress && socket.remoteAddress && socket.localAddress === socket.remoteAddress)
  if (!sameHost) return socketAddr
  const raw = req && req.headers && req.headers['x-forwarded-for']
  const first = Array.isArray(raw) ? raw[0] : raw
  if (typeof first !== 'string') return socketAddr
  const ip = first.split(',')[0].trim()
  return ip.length > 0 && ip.length <= 64 ? ip : socketAddr
}

function sessionCookieHeaderFor (req, token, maxAge = 86400) {
  return `xbk_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureCookieSuffix(req)}`
}

function twoFactorCookieHeader (req, secret, maxAge = TWO_FACTOR_COOKIE_MAX_AGE_S) {
  return `xbk_2fa=${encodeURIComponent(makeTwoFactorCookie(secret))}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureCookieSuffix(req)}`
}

function clearTwoFactorCookieHeader (req) {
  return `xbk_2fa=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookieSuffix(req)}`
}

function loadTwoFactorState (stateDir) {
  const file = path.join(stateDir, TWO_FACTOR_FILE)
  const read = readSafeTextResult(file, TWO_FACTOR_FILE_MAX_BYTES, { openNonBlocking: true })
  if (read.status === 'missing') return { file, enabled: false, secret: '', recovery: null, createdAt: 0 }
  if (read.status !== 'ok') {
    throw new Error(`两步验证配置不可读（${read.status}）：${file}；拒绝启动（fail-closed）`)
  }
  // 密钥文件必须是 0600；直接收紧（不先 stat 再 chmod，避免检查/使用之间的路径替换窗口），
  // 收紧失败就拒启（不能默默让同机用户读走 TOTP 密钥）。
  try {
    fs.chmodSync(file, 0o600)
  } catch (e) {
    throw new Error(`两步验证配置权限无法收紧：${file}；拒绝启动（fail-closed）`)
  }
  let raw
  try { raw = JSON.parse(read.text) } catch (e) {
    throw new Error(`两步验证配置不是合法 JSON：${file}；拒绝启动（fail-closed）`)
  }
  const recoveryOk = raw && raw.recovery && typeof raw.recovery.salt === 'string' &&
    /^[0-9a-f]{16,64}$/.test(raw.recovery.salt) && Array.isArray(raw.recovery.hashes) &&
    raw.recovery.hashes.length <= TWO_FACTOR_RECOVERY_COUNT &&
    raw.recovery.hashes.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) &&
    new Set(raw.recovery.hashes).size === raw.recovery.hashes.length
  if (!raw || raw.schema !== TWO_FACTOR_SCHEMA || raw.enabled !== true ||
      typeof raw.secret !== 'string' || !TWO_FACTOR_SECRET_RE.test(raw.secret) || !recoveryOk) {
    throw new Error(`两步验证配置字段非法：${file}；拒绝启动（fail-closed）`)
  }
  return {
    file,
    enabled: true,
    secret: raw.secret,
    recovery: { salt: raw.recovery.salt, hashes: raw.recovery.hashes.slice() },
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0
  }
}

function persistTwoFactorState (file, secret, recovery) {
  return writeAtomic(file, JSON.stringify({
    schema: TWO_FACTOR_SCHEMA,
    enabled: true,
    secret,
    recovery,
    createdAt: Date.now()
  }), '控制台两步验证')
}

// ── 信任设备（「记住这台设备」，v3.374）─────────────────────────────────────
// 为什么不直接上 Passkey：WebAuthn 的 RP ID 不允许是 IP 地址，而控制台当前部署在
// https://43.143.246.62（纯 IP、无域名）⇒ 在这个部署上 Passkey 根本注册不了。等价目标是
// 「同一台已经验过 token + 6 位码的浏览器，90 天内不用再输验证码」，用设备 Cookie 达成：
//   · cookie 值 = <id>.<32 字节随机 hex>，HttpOnly + Secure + SameSite=Lax + Path=/；
//   · 服务端只存 secret 的 sha256 —— console-devices.json 被读走也换不出可用 cookie；
//   · 比较走 timingSafeEqual（定长 hex 转 Buffer，长度不等直接判不匹配）；
//   · 文件损坏/字段非法一律按空列表处理（fail-safe：退回 2FA），覆盖前先留一份 .bak，
//     不静默把损坏证据冲掉；
//   · 关闭或重配 2FA 时清空列表：旧信任不得绕过新密钥。
const DEVICE_FILE = 'console-devices.json'
const DEVICE_SCHEMA = 1
const DEVICE_COOKIE = 'xbk_device'
// 90 天：cookie Max-Age 与记录 TTL 用同一个数，避免「cookie 还在、服务端已判过期」的错位。
const DEVICE_COOKIE_MAX_AGE_S = 90 * 24 * 60 * 60 // 7776000 秒
const DEVICE_TTL_MS = DEVICE_COOKIE_MAX_AGE_S * 1000
const DEVICE_MAX = 20
const DEVICE_UA_MAX = 120
const DEVICE_FILE_MAX_BYTES = 64 * 1024
// 同一台设备每分钟最多写一次 lastUsedAt：GET / 是高频动作，逐次落盘只会白磨磁盘。
const DEVICE_TOUCH_MIN_MS = 60 * 1000
const DEVICE_ID_HEX = 24 // 12 字节随机
const DEVICE_HASH_HEX = 64 // sha256
const DEVICE_SECRET_HEX = 64 // 32 字节随机

// 定长小写 hex 判定（字符串比较，不构建正则——用户可控输入不进正则）。
function isLowerHex (text, length) {
  if (typeof text !== 'string' || text.length !== length) return false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 48 && code <= 57) continue // 0-9
    if (code >= 97 && code <= 102) continue // a-f
    return false
  }
  return true
}

function hashDeviceSecret (secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex')
}

// UA 只作「哪台设备」的辨识线索，不参与安全判定；截 120 字并抹掉控制字符，
// 避免把换行/终端转义序列塞进状态文件后被别的读取方当成多行内容。
function trimDeviceUa (ua) {
  if (typeof ua !== 'string' || ua.length === 0) return ''
  let out = ''
  for (const ch of ua) {
    const code = ch.charCodeAt(0)
    out += (code < 32 || code === 127) ? ' ' : ch
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, DEVICE_UA_MAX)
}

function parseDeviceCookie (value) {
  if (typeof value !== 'string') return null
  const dot = value.indexOf('.')
  if (dot <= 0 || dot === value.length - 1) return null
  const id = value.slice(0, dot)
  const secret = value.slice(dot + 1)
  if (!isLowerHex(id, DEVICE_ID_HEX) || !isLowerHex(secret, DEVICE_SECRET_HEX)) return null
  return { id, secret }
}

// 签发：返回 { record, secret }。secret 只在本次响应的 Set-Cookie 里出现一次，
// 服务端只留 hash——与恢复码同一口径（明文不落盘、不进日志）。
function makeDeviceRecord (ua, now = Date.now()) {
  const secret = crypto.randomBytes(32).toString('hex')
  const record = {
    id: crypto.randomBytes(12).toString('hex'),
    hash: hashDeviceSecret(secret),
    createdAt: now,
    lastUsedAt: now,
    ua: trimDeviceUa(ua)
  }
  return { record, secret }
}

function isValidDeviceRecord (record) {
  return !!record && typeof record === 'object' && !Array.isArray(record) &&
    isLowerHex(record.id, DEVICE_ID_HEX) &&
    isLowerHex(record.hash, DEVICE_HASH_HEX) &&
    Number.isFinite(record.createdAt) && record.createdAt > 0 &&
    Number.isFinite(record.lastUsedAt) && record.lastUsedAt > 0 &&
    typeof record.ua === 'string' && record.ua.length <= DEVICE_UA_MAX
}

// 过期清理 + 同 id 去重（留 lastUsedAt 更新的那条）。只放行字段完整的记录：
// 手改出来的 {id} 这种残记录不能因为「id 对上了」就免除第二因子。
function pruneDeviceRecords (records, now = Date.now()) {
  const byId = new Map()
  const at = Number.isFinite(now) ? now : Date.now()
  for (const record of Array.isArray(records) ? records : []) {
    if (!isValidDeviceRecord(record)) continue
    if (at - record.createdAt >= DEVICE_TTL_MS) continue
    const prev = byId.get(record.id)
    if (!prev || record.lastUsedAt > prev.lastUsedAt) {
      byId.set(record.id, { ...record, ua: trimDeviceUa(record.ua) })
    }
  }
  return [...byId.values()]
}

// 追加一台设备：最多 20 台，超限淘汰「最久未用」（lastUsedAt 最小）的那台——
// 用户换手机/换浏览器时不需要先去旧设备上「退出」，列表自己会滚。
function appendDeviceRecord (records, record, now = Date.now()) {
  const kept = pruneDeviceRecords(records, now).filter((item) => item.id !== record.id)
  kept.push(record)
  if (kept.length <= DEVICE_MAX) return kept
  kept.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  return kept.slice(kept.length - DEVICE_MAX)
}

// 设备 cookie → 命中的记录。2FA 未开启时一律不认：否则「关掉 2FA 再开」或
// 「重配密钥」之后，旧设备 cookie 就成了绕过新密钥的后门。
function trustedDeviceOf (records, cookieValue, now = Date.now(), enabled = true) {
  if (enabled !== true) return null
  const parsed = parseDeviceCookie(cookieValue)
  if (!parsed) return null
  const candidate = Buffer.from(hashDeviceSecret(parsed.secret), 'hex')
  for (const record of pruneDeviceRecords(records, now)) {
    if (record.id !== parsed.id) continue
    const saved = Buffer.from(record.hash, 'hex')
    if (saved.length === candidate.length && crypto.timingSafeEqual(saved, candidate)) return record
  }
  return null
}

function deviceCookieValue (cookieHeader) {
  return cookieValue(cookieHeader, DEVICE_COOKIE)
}

function deviceCookieHeader (id, secret, maxAge = DEVICE_COOKIE_MAX_AGE_S) {
  // Secure 无条件加：本功能只在 HTTPS 部署（纯 IP + TLS 终结）上有意义，
  // 明文 HTTP 上浏览器会直接拒存——那正是我们想要的降级（退回 2FA，而不是悄悄削弱）。
  return `${DEVICE_COOKIE}=${id}.${secret}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}; Secure`
}

function clearDeviceCookieHeader () {
  return `${DEVICE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`
}

function deviceStorePath (stateDir) {
  return path.join(stateDir, DEVICE_FILE)
}

// 读设备列表。文件缺失 = 空列表（正常）；JSON 坏了/字段非法 = 空列表 + 原始文本
// （corruptText 交给写路径先备份 .bak，不在这里写盘：GET / 只读，不该产生副作用）。
function readDeviceStore (stateDir, now = Date.now()) {
  const file = deviceStorePath(stateDir)
  const read = readSafeTextResult(file, DEVICE_FILE_MAX_BYTES, { openNonBlocking: true })
  if (read.status === 'missing') return { file, devices: [], corruptText: null, readFailed: false }
  const text = typeof read.text === 'string' ? read.text : ''
  // 读失败（ioError / tooLarge / unsafe / replaced）与「文件不存在」必须分开：前者说明
  // 盘上还有一份读不懂的列表，此时按空列表写回等于把已登记的设备全删了（Sourcery High）。
  if (read.status !== 'ok') return { file, devices: [], corruptText: null, readFailed: true }
  if (text.trim() === '') return { file, devices: [], corruptText: null, readFailed: false }
  let raw
  try { raw = JSON.parse(text) } catch (e) { return { file, devices: [], corruptText: text, readFailed: false } }
  if (!raw || raw.version !== DEVICE_SCHEMA || !Array.isArray(raw.devices)) {
    return { file, devices: [], corruptText: text, readFailed: false }
  }
  return { file, devices: pruneDeviceRecords(raw.devices, now), corruptText: null, readFailed: false }
}

// 只留一份 .bak：反复损坏时保留最早那份原始证据，不被后续覆盖。
function backupDeviceStore (file, text) {
  const backup = file + '.bak'
  if (readSafeTextResult(backup, 1, { openNonBlocking: true }).status !== 'missing') return true
  return writeAtomic(backup, String(text), '控制台信任设备备份') === true
}

function writeDeviceStore (stateDir, devices, { corruptText = null, readFailed = false } = {}) {
  const file = deviceStorePath(stateDir)
  // 盘上那份读不出来时不覆盖：宁可这次记不住/撤不掉，也不能把已有登记抹成空列表。
  if (readFailed) return false
  if (typeof corruptText === 'string' && !backupDeviceStore(file, corruptText)) return false
  return writeAtomic(file, JSON.stringify({ version: DEVICE_SCHEMA, devices }), '控制台信任设备') === true
}

function authorize (req, token) {
  const header = req.headers.authorization || ''
  if (typeof header === 'string' && header.slice(0, BEARER_PREFIX.length).toLowerCase() === BEARER_PREFIX_LOWER) {
    const value = header.slice(BEARER_PREFIX.length)
    if (value.length > 0 && timingSafeEqualStr(value.trim(), token)) return true
  }
  // `?token=` 查询参数**不是**凭证（A1 安全收紧）：它会留在 Caddy/浏览器/Referer 日志里，
  // 所以只保留两条正路——上面的 Bearer 头，与下面这条 HttpOnly 会话 Cookie。旧书签
  // （`/?token=...`）一律按未登录处理，落到登录页由用户重新输入 token。
  // 会话 Cookie 路径（Sourcery G_oJ）：仅用于「读取面」——GET 页面与静态资产。
  // 写动作（POST /trigger）不接受 Cookie：SameSite=Strict 挡不住同站子域/同源注入页
  // 的表单伪造（Sourcery High G_4Kb Forged push actions），POST 保持显式凭证
  // （只认 Bearer 头，要求请求方真实持有 token）。
  if (req.method !== 'POST') {
    const cookie = sessionCookieValue(req.headers && req.headers.cookie)
    if (cookie !== null && timingSafeEqualStr(cookie, token)) return true
  }
  return false
}

// 条件 tag 的变体因子：请求路径 + 查询串（去掉 token=，其余按字典序）。
// 为什么必须进 tag：/api/run-history?limit=10 与 ?limit=200 在数据不足时 body 可能逐字相同，
// 共用 tag 会让「10 条的 304」冒充「200 条的响应」。token 不进哈希——同一份内容按不同
// 凭证访问不该拿到不同 tag（否则条件缓存全失效）。
// A1：`?token=` 已不是凭证（authorize 不读查询参数），这里仍继续剥离它，纯粹是缓存键
// 兼容——旧书签/旧客户端带着同一串 token 重放请求时，变体形态与剥离前一致；剥离只影响
// tag 计算，**不会**让旧链接通过鉴权（鉴权在 ETag 之前已经 401）。
// 参数名的解码口径与 Utils._isTrackingQueryName 一致（`+` 还原成空格、decodeURIComponent、
// 解码失败保留原串，且不做大小写折叠）。旧实现认的是 **URLSearchParams 解码后**的键，
// 所以 `?%74oken=abc` 也必须一起剔掉——否则同一份内容会按 token 的编码写法算出两个 tag，
// 条件缓存被凭空的变体打散。
function decodedQueryName (part) {
  const eq = part.indexOf('=')
  const rawName = eq < 0 ? part : part.slice(0, eq)
  try {
    return decodeURIComponent(rawName.replace(/\+/g, '%20'))
  } catch (e) {
    return rawName // 畸形 % 序列：保留原形，交给上层 URL 校验
  }
}

function conditionalVariant (req) {
  const raw = String((req && req.url) || '')
  const qAt = raw.indexOf('?')
  if (qAt < 0) return raw
  const params = raw.slice(qAt + 1).split('&')
    .filter((part) => part !== '' && decodedQueryName(part) !== 'token')
  // 显式按码点比较：默认 sort() 会先转字符串再按 UTF-16 码元排，语义虽相同，但 Sonar
  // S2871 要求给出比较函数；同时避免依赖实现默认行为。
  params.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  // 参数全被滤掉（只有 ?token=）时必须回落到「无查询串」形态，否则 '/api/config?token=x'
  // 会算出 '/api/config?'，与裸 URL 的 tag 分裂成两份。
  return raw.slice(0, qAt) + (params.length > 0 ? '?' + params.join('&') : '')
}

// 异常兜底的最小可诊断日志（C2-004）：`.catch(() => …)` 会把未预期异常（TypeError 等）压成一个
// 500，既无栈也无线索。这里只记「站点标签 + e.message」——不打印整个 e（展开可能带请求上下文），
// 也不含请求体/查询串/凭证，所以可以安全落到 journald。label 由各调用点写死，便于 grep 定位。
function logCaught (label, e) {
  const message = e && typeof e.message === 'string' ? e.message : String(e)
  console.error(`⚠️ 控制台端点异常（${label}）：${message.slice(0, 300)}`)
}

function sendJson (res, code, obj) {
  // 压缩统一在边缘（Caddy 的 encode 片段）完成：本进程只发 identity，不再自带协商/压缩。
  // 反代虽会向上游补回 gzip（header_up -Accept-Encoding 只摘客户端头），但本端点不发压缩表示：JSON 仍 identity 交边缘压缩，别误以为线上跑的是 Node 压缩。
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

// 只读快照端点的条件 GET（v3.363，v3.373 扩到 /api/trends、/api/run-history、
// /api/cache-health、/api/config 的**成功**分支）：同一份 body 发 ETag，客户端带
// If-None-Match 命中时回 304 空体。**Cache-Control 用 no-store**：即便客户端自己发条件请求，
// 也不允许浏览器/中间代理把带鉴权的响应体留在任何 HTTP 缓存里（no-cache 只是「每次复用前先问」，
// 仍然允许存储——Sourcery PR #321）。条件缓存由前端自己的内存 Map 承担。
// 与静态资产的强缓存（`immutable`）是两套语义，别合并。
// **不用于 /api/status**：它的 generatedAt / lock.ageMs / stats 每次请求都在变，
// 给它发 ETag 只会永远不命中（且 304 会把「现在几点」冻住）——按语义就不该缓存。
// **也不用于 /api/sys（含 ?probe=version）**：uptimeS/rssBytes 每拍都变，命中率是 0。
// 降级/错误分支（trends 读不到、config 保险丝降级等）保持 sendJson：那不是「内容未变」，
// 而是「这次读不到」，给它们发稳定 tag 会让客户端把降级态缓存成正常态。
// 条件端点用 `sendJsonConditional`（只有内容稳定的端点，见下）。
function sendJsonConditional (req, res, obj, tagObj) {
  const body = JSON.stringify(obj)
  // tagObj：ETag/304 比较用的「稳定视图」。过滤规则 GET 的 ttl.serverNow 每拍必变，
  // 不能进 ETag（否则 304 永远失效）；响应体仍带真实 serverNow，只有摘要按 tagObj 算。
  const tagBody = tagObj === undefined ? body : JSON.stringify(tagObj)
  // tag 仍由未压缩 body + 请求变体算（见 conditionalVariant）。压缩由边缘完成，
  // Node 不再产出 -gz/-br 变体，也就不存在「304 把另一种表示判为有效」的问题。
  const tag = etag(conditionalVariant(req) + '\n' + tagBody)
  const headers = { ETag: tag, 'Cache-Control': 'no-store' }
  if (etagMatches(req.headers['if-none-match'], tag)) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
  res.end(body)
}

// 页面类响应（登录/挑战页与 SPA 壳）的统一安全头：Referrer-Policy 只在这里写一次。
// 同一条头被两处 setHeader 各写一遍时，响应里会出现两个同名字段（浏览器 devtools 显示两行）；
// 浏览器语义上取最后一条、功能不变，但重复头属协议噪音，也让「这条头由谁设的」不可判定。
// 反代侧若也设同名字段需自己收敛（Caddy 的 header 默认是「追加」不是覆盖，要用 ? / > 前缀），
// 本函数只保证 app 侧恰好一条。
function applyPageHeaders (res) {
  res.setHeader('Content-Security-Policy', CSP_HEADER)
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
}

// 登录/挑战页统一响应头：no-referrer 不让页面地址（可能含旧书签的查询串）进代理日志，也禁止缓存。
function sendHtml (res, code, body) {
  applyPageHeaders(res)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(body)
}

// SSE 增量规划（纯函数，模块级——非 HTTP 单测 + 变异可达，照导出先例）。
// cursor = 已发游标，**绝对偏移**，单位 = JS 字符串偏移（UTF-16 code units）——量取、切片、
// 下发三处同单位（蓝图红线：不用「字节」描述，杜绝多字节文本偏移错位）。
// output = 环形缓冲现存串；outputTotalLength = 生产总量单调计数器（只增）；
// lost = outputTotalLength − output.length = 已被环形淘汰的头部码元数。
// 分支：cursor < lost ⇒ 游标落后淘汰点（数据已不完整）→ reset + 整段重发；
//       lost ≤ cursor < total ⇒ 正常增量 output.slice(cursor − lost)；
//       cursor ≥ total ⇒ 无新数据（含 cursor > total 的超前/伪造游标，静默对齐为等新数据）。
// 多字节正确性论证：cursor 恒落在「某次 append 边界」= StringDecoder.write() 整段解码边界，
// 4 字节 UTF-8（代理对）整对解码追加、不会被 cursor 切半；环形淘汰的头部丢码元（append 的
// buf.slice(1)）可把代理对劈成孤立代理——只影响 reset 分支的整段 text，JSON.stringify
// （ES2019 well-formed，Node 22）会把孤立代理转义为 \uD8XX，JSON.parse 原样还原，传输无损。
function ssePlanChunk (cursor, output, outputTotalLength) {
  const lost = outputTotalLength - output.length
  if (cursor < lost) return { reset: true, text: output, cursor: outputTotalLength }
  if (cursor < outputTotalLength) return { reset: false, text: output.slice(cursor - lost), cursor: outputTotalLength }
  return null
}

// SSE 游标解析（v3.363）：只认十进制数字串。`Number('1e3')`=1000、`Number('0x10')`=16
// 会被静默当成合法偏移（Sourcery PR #321），先按形态挡掉，再判安全整数。
const SSE_CURSOR_RE = /^\d{1,16}$/
function parseSseCursor (raw) {
  if (typeof raw !== 'string' || !SSE_CURSOR_RE.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

// 超限后的排空上限（D2-S2）：客户端若只发一半就挂住，不能让连接无限期占着事件循环。
const BODY_DRAIN_TIMEOUT_MS = 10 * 1000
// C2-012：五个 JSON 写端点（关注词、2FA enable/disable、自动运行、控制台设置）此前各抄一份
// 「readBody → aborted/over → JSON.parse(body||'{}') → 必须是对象」前言。除了重复，2FA 那两处
// 还**漏了对象校验**（`[]`/`"x"`/`null` 会被当成空 payload 继续往下走，错误形态变成
// 「验证码不对」而不是「body 必须是对象」）。收成一份：返回 { ok:true, payload } 或
// { ok:false, status, body }，调用方只负责发包。
function readJsonObjectBody (req, maxBytes = BODY_DEFAULT_MAX_BYTES) {
  return readBody(req, maxBytes).then(({ body, aborted, over }) => {
    if (aborted) return { ok: false, status: 400, body: { error: '请求中断，动作未执行' } }
    if (over) return { ok: false, status: 413, body: { error: '请求体超限' } }
    let payload
    try {
      payload = JSON.parse(body || '{}')
    } catch (e) {
      return { ok: false, status: 400, body: { error: 'invalid_json' } }
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, status: 400, body: { error: 'body 必须是对象' } }
    }
    return { ok: true, payload }
  })
}
function readBody (req, maxBytes = BODY_DEFAULT_MAX_BYTES) {
  return new Promise((resolve) => {
    const decoder = new StringDecoder('utf8')
    let buf = ''
    let bytes = 0
    let over = false
    let aborted = false
    let settled = false
    let drainTimer = null
    const finish = () => {
      if (settled) return
      settled = true
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null }
      resolve({ body: over ? '' : buf, over, aborted })
    }
    req.on('data', (c) => {
      if (over) return // 已超限：只排空，不再累积
      // 上限按收到字节数算，不能按 String.length 算：中文/emoji 每个字符占 3–4 字节，
      // 按字符数会让「看起来没超」的多字节备份真正占用的内存/磁盘超限（Sourcery）。
      bytes += c.length
      if (bytes > maxBytes) {
        // 超限后**不能**先 destroy：多 chunk 客户端只会看到 ECONNRESET，413 分支永远
        // 到不了（D2-S2）。改为停止累积 + resume() 排空剩余字节，等 'end' 再回 413。
        over = true
        buf = ''
        req.resume()
        drainTimer = setTimeout(() => {
          try { req.destroy() } catch (e) { /* 已断开 */ }
          finish()
        }, BODY_DRAIN_TIMEOUT_MS)
        if (drainTimer.unref) drainTimer.unref()
        return
      }
      buf += decoder.write(c)
    })
    req.on('end', () => { if (!over) buf += decoder.end(); finish() })
    // Sourcery Medium：error 时标记 aborted——残缺 body 不允许触发动作。
    req.on('error', () => { aborted = true; finish() })
    req.on('aborted', () => { aborted = true; finish() })
  })
}

// ── 过滤规则覆盖文件控制面（规格 §3/§4；计划 §3.3）─────────────────────────
// 固定路径端点：GET 读规则 / GET 读草稿 / POST 保存 / POST 预检 / POST 预览 /
// POST 回滚 / POST 写草稿 / DELETE 删草稿。写端点在全局 authorize 之前分流，且
// **只认 Authorization 头**（草稿 DELETE 同）：
//   · 全局闸对 POST 只认 Bearer、对「仅 Cookie」统一回 unauthorized——直接复用会让
//     「URL 带 token」与「仅 Cookie」都落到同一条 401，无法给出规格要求的专属 code。
// 规则正文绝不进访问日志/审计：审计只记 action/revision/changedFields 与 prevHash 链。
// v3.394：与 xbk_filter_store 同步 64 KiB → 256 KiB（单字段上限同步抬升）；F1 起读 FILTER_LIMITS 单一来源。F3：请求体 = 整份预算 + 8192（动态、启动钉住），**读**覆盖文件/备份改用 readMaxBytes（两旋钮分道）。
const FILTER_BODY_MAX_BYTES = FilterStore.FILTER_LIMITS.requestBodyMaxBytes
const FILTER_AUDIT_MAX_BYTES = 4 * 1024 * 1024
const FILTER_LOCK_STALE_MS = 10 * 1000
const FILTER_BACKUP_KEEP = 3
const FILTER_PREVIEW_SCAN_MAX = 5000
const FILTER_PREVIEW_SAMPLE_DEFAULT = 5
const FILTER_PREVIEW_SAMPLE_MAX = 20
const FILTER_PREVIEW_MAX_BYTES = 64 * 1024 * 1024
const FILTER_AUDIT_GENESIS = '0'.repeat(64)
// 草稿是「没点保存的整页规则」，与正式覆盖文件分开存；不参与备份/审计/锁。
const FILTER_DRAFT_SCHEMA = 1
const FILTER_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const FILTER_DRAFT_FIELD_SET = new Set(FilterStore.FILTER_RULE_FIELDS)
// 控制字符：允许 \t(09) \n(0A) \r(0D)，其余 C0 与 DEL 一律拒绝。
function hasFilterDraftControlChar (value) {
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (code === 9 || code === 10 || code === 13) continue
    if (code < 32 || code === 127) return true
  }
  return false
}
// 全命中字面量（trim 后等值）：与 xbk_filter_store 的 WIDE_MATCH_VALUES 同口径。
const FILTER_WIDE_MATCH = new Set(['.*', '^.*$'])
// 写端点固定路径白名单（无动态后缀；非白名单路径继续走全局 404/鉴权）。
const FILTER_WRITE_PATHS = new Set([
  '/api/config/filter',
  '/api/config/filter/validate',
  '/api/config/filter/preview',
  '/api/config/filter/restore',
  '/api/config/filter/draft'
])
// 改状态端点（C2-002）：这些请求会落盘或起子进程，鉴权必须与过滤写端点同口径（Bearer-only）。
// 全局 authorize() 的读面口径（Bearer / 会话 Cookie）对写端点还不够严——写端点必须显式复判，
// 这样「仅 Cookie」才拿得到具体的 cookie_not_allowed、URL 里的 token 才拿得到
// query_token_not_allowed（A1 起查询串 token 已彻底不是凭证，保留这个专属 400 是给旧客户端
// 一条明确的重试指引，而不是含糊的 401）。
const STATE_CHANGING_PATHS = new Set([
  '/api/backup/import',
  '/trigger',
  '/api/notify-test',
  '/api/runs/cancel'
])

function sha256Hex (text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex')
}

// 惰性依赖：xbk_function_v3 顶层会 require got/re2，不能在 console 顶层加载。
// 首次过滤 API 调用时才取 RuleEngine（v3 导出的已绑定 compileRules/hasNestedQuantifier）、
// explainFilter/filterHash 与 Config；re2 可用性按「能否 require('re2')」判定，
// compileUserRegex 与 v3 内部同实现（new RE2 + 'i'，失败返回 null）。
let filterDepsOverride = null
let filterDepsCache = null
function runtimeFilterDeps () {
  if (filterDepsOverride) return filterDepsOverride
  if (filterDepsCache) return filterDepsCache
  let v3 = null
  try { v3 = require('../xbk_function_v3') } catch (e) { v3 = null }
  let RE2 = null
  try { RE2 = require('re2') } catch (e) { RE2 = null }
  const compileUserRegex = (source, flags = 'i') => {
    if (typeof source !== 'string' || !RE2) return null
    try { return new RE2(source, flags) } catch (e) { return null }
  }
  const ruleEngine = v3 && typeof v3.compileRules === 'function' && typeof v3.hasNestedQuantifier === 'function'
    ? {
        hasNestedQuantifier: v3.hasNestedQuantifier,
        compileRules: v3.compileRules,
        // 预览白名单与运行期同口径：先剥零宽字符再 test（缺导出时退化为原串）。
        _normalizeReInput: typeof v3._normalizeReInput === 'function' ? v3._normalizeReInput : undefined,
        // W4：校验路径同口径的「有分块不编整段」（缺导出时 undefined ⇒ FilterStore 回落 compileOk）。
        simpleSourceCompiles: typeof v3.simpleSourceCompiles === 'function' ? v3.simpleSourceCompiles : undefined
      }
    : null
  filterDepsCache = {
    v3,
    config: v3 && v3.Config ? v3.Config : null,
    RuleEngine: ruleEngine,
    compileUserRegex,
    re2Available: Boolean(RE2),
    isRe2Available: () => Boolean(RE2),
    explainFilter: v3 && typeof v3.explainFilter === 'function' ? v3.explainFilter : null,
    filterHash: v3 && typeof v3.filterHash === 'function' ? v3.filterHash : null,
    // FILTER-01：与 App.run 同口径的「编译生效」维度（缺导出时 filterHashOf 退回纯配置摘要）。
    compileStateOf: v3 && typeof v3.compileStateOf === 'function' ? v3.compileStateOf : null
  }
  return filterDepsCache
}

// 仅测试：注入确定性 deps（如 re2Available:false 验 503）；传 null 恢复真实惰性依赖。
function setFilterDepsForTests (deps) {
  filterDepsOverride = deps && typeof deps === 'object' ? deps : null
}

function filterValidationDeps (deps) {
  return {
    RuleEngine: deps && deps.RuleEngine,
    compileUserRegex: deps && deps.compileUserRegex,
    re2Available: deps && deps.re2Available === true,
    isRe2Available: deps && typeof deps.isRe2Available === 'function' ? deps.isRe2Available : undefined
  }
}

function filterEngineUnavailable (errors) {
  return Array.isArray(errors) && errors.some((e) => e && (e.code === 'engine_unavailable' || e.code === 'deps_invalid'))
}

// 写端点鉴权顺序（规格 §4.2）：
// ① URL 带 token → 400（A1：查询串 token 已不是凭证；保留专属错误码，旧客户端能明确知道
//    该改用 Bearer，且凭证一律不许进 URL——即使同时带合法 Bearer 也拒）；
// ② Authorization: Bearer <token> 合法 → 放行；
// ③ 仅会话 Cookie → 401 cookie_not_allowed（Cookie 不能用于写，CSRF 面）；
// ④ 其余 → 401 unauthorized。
function writeAuthVerdict (req, urlQuery, token) {
  if (urlQuery instanceof URLSearchParams && urlQuery.has('token')) {
    return { ok: false, status: 400, body: { error: 'query_token_not_allowed', code: 'query_token_not_allowed' } }
  }
  const header = req.headers && req.headers.authorization
  if (typeof header === 'string' && header.slice(0, BEARER_PREFIX.length).toLowerCase() === BEARER_PREFIX_LOWER) {
    const value = header.slice(BEARER_PREFIX.length)
    if (value.length > 0 && timingSafeEqualStr(value.trim(), token)) return { ok: true, actorToken: token }
  }
  const cookie = sessionCookieValue(req.headers && req.headers.cookie)
  if (cookie !== null && timingSafeEqualStr(cookie, token)) {
    return { ok: false, status: 401, body: { error: 'cookie_not_allowed', code: 'cookie_not_allowed' } }
  }
  return { ok: false, status: 401, body: { error: 'unauthorized', code: 'unauthorized' } }
}

// 媒体类型闸：只收 application/json（允许 ;charset=...），Content-Encoding 只允许 identity/缺省。
// 字符串前缀判定（用户输入不进正则）。
function filterMediaAllowed (req) {
  const rawType = req.headers && req.headers['content-type']
  const type = typeof rawType === 'string' ? rawType.trim().toLowerCase() : ''
  const jsonType = type === 'application/json' || type.startsWith('application/json;')
  if (!jsonType) return false
  const rawEncoding = req.headers && req.headers['content-encoding']
  const encoding = typeof rawEncoding === 'string' ? rawEncoding.trim().toLowerCase() : ''
  return encoding === '' || encoding === 'identity'
}

function filterAuditCanonical (entry) {
  // 固定键序 + 只含白名单字段：审计行可复算、且不可能夹带规则正文/路径/token。
  return JSON.stringify({
    ts: entry.ts,
    actor: entry.actor,
    action: entry.action,
    revision: entry.revision,
    changedFields: entry.changedFields
  })
}

function filterAuditEntryHash (prevHash, entry) {
  return sha256Hex(`${prevHash}\n${filterAuditCanonical(entry)}`)
}

// 逐行重算审计链。brokenAt 为 1 基行号；坏 JSON / prevHash 断裂 / entryHash 不匹配
// 都算断链（可检测静默删除与篡改，但不声称能防 root）。
function readFilterAuditChain (auditPath) {
  // openNonBlocking：审计路径被替换成 FIFO 时立即判 unsafe，不阻塞 GET/save。
  const read = readSafeTextResult(auditPath, FILTER_AUDIT_MAX_BYTES, { openNonBlocking: true })
  if (read.status === 'missing') return { ok: true, entries: 0, brokenAt: null, lastHash: FILTER_AUDIT_GENESIS }
  if (read.status !== 'ok') return { ok: false, entries: 0, brokenAt: 0, lastHash: FILTER_AUDIT_GENESIS }
  const lines = read.text.split('\n')
  let lastHash = FILTER_AUDIT_GENESIS
  let entries = 0
  let brokenAt = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    entries++
    let entry
    try { entry = JSON.parse(line) } catch (e) { brokenAt = i + 1; break }
    const shapeOk = entry && typeof entry === 'object' && !Array.isArray(entry) &&
      typeof entry.ts === 'string' && typeof entry.actor === 'string' &&
      typeof entry.action === 'string' && Number.isSafeInteger(entry.revision) &&
      Array.isArray(entry.changedFields)
    if (!shapeOk || entry.prevHash !== lastHash || entry.entryHash !== filterAuditEntryHash(lastHash, entry)) {
      brokenAt = i + 1
      break
    }
    lastHash = entry.entryHash
  }
  // 末行必须以 \n 收尾（C2-001 残留）：旧版 1 字节短写会留下「末行 JSON 完整、只缺换行」的
  // 审计文件——逐行重算查不出问题（末行合法、链也接得上），但下一次 append 会直接粘在这一行尾部，
  // 整行 JSON 当场报废、brokenAt=1，链一次性不可读，而那次保存仍返回 200（读链说 ok）。非空文件
  // 缺收尾换行即判「末行不完整」（brokenAt = 末行行号），由 append 的断链闸拒绝续写；人工补一个
  // 换行即可恢复，不必归档整份审计。
  if (brokenAt === null && read.text.length > 0 && !read.text.endsWith('\n')) brokenAt = lines.length
  return { ok: brokenAt === null, entries, brokenAt, lastHash }
}

// 审计文件达到上限（>4 MiB）后无法再安全续写：readFilterAuditChain 会把超限文件读成「不可读 ⇒
// genesis」，在其后按 genesis 续写会让整条链被判成断链。写入方必须先 stat 大小，超限即拒绝保存（507），
// 规则文件一个字节都不动，等人工归档后再继续。
function filterAuditAtLimit (auditPath) {
  try {
    const st = fs.lstatSync(auditPath)
    // symlink 不在这里判 507：统一交给 append 的 O_NOFOLLOW 失败路径（500 audit_failed），
    // 避免同一个链接因目标大小不同而报 507/500 两种结果。
    if (st.isSymbolicLink()) return false
    // 预留一行审计的宽度（entryHash 64 hex + 时间戳 + 字段名，实测 < 512B）：
    // 只判 size > MAX 会让「最后一次 append 恰好越界」，随后读取按 tooLarge 判假断链。
    return st.size + 1024 > FILTER_AUDIT_MAX_BYTES
  } catch (e) {
    return false // 不存在/不可 stat：交给 append 的真实失败路径（保存侧按审计失败回滚）
  }
}

// append-only + 0600：每次从头复算链尾（文件上限 4MiB，控制台写频率极低）。
// 打开时带 O_NOFOLLOW 且 fstat 必须是普通文件：预置的 symlink/FIFO/目录一律拒绝，否则
// 「fchmod + append」会顺着链接改写别的可写文件。失败返回 `{ ok:false, code }`，由调用方
// 回滚规则文件并报错——审计不落地就不能让调用方看到成功。
// 返回值（C2-001）：ok:true = 整行落盘且 fsync 完成；ok:false + code:
//   · audit_broken：既有审计链已断（brokenAt ≥ 1）。链尾不可信，接着写只会把新行接在坏行
//     之后、链永远不可复算（旧实现在这里拿断点前的 lastHash 硬接，还返回 true）——拒绝续写，
//     等人工归档/修复。
//   · audit_failed：其它写入失败（不可读/非普通文件/短写/fsync 失败）。
function appendFilterAudit ({ auditPath, actor, action, revision, changedFields }) {
  try {
    if (filterAuditAtLimit(auditPath)) {
      console.error('⚠️ 过滤规则审计已到 4 MiB 上限，拒绝续写（需人工归档后重试）')
      return { ok: false, code: 'audit_failed' }
    }
    const chain = readFilterAuditChain(auditPath)
    // brokenAt ≥ 1 = 真的读到了坏行（JSON 损坏 / prevHash 断裂 / entryHash 不符）。
    // brokenAt === 0 是「读不出来」（symlink/FIFO/超限/ioError），交给下面的 open+write
    // 如实失败（保持既有 audit_failed 语义，不把不可读误报成断链）。
    if (chain.ok !== true && chain.brokenAt >= 1) {
      console.error(`⚠️ 过滤规则审计链已断裂（brokenAt=${chain.brokenAt}），拒绝续写：请人工归档/修复后重试`)
      return { ok: false, code: 'audit_broken' }
    }
    const prevHash = chain.lastHash || FILTER_AUDIT_GENESIS
    const entry = {
      ts: new Date().toISOString(),
      actor,
      action,
      revision,
      changedFields: Array.isArray(changedFields) ? changedFields.slice() : []
    }
    entry.prevHash = prevHash
    entry.entryHash = filterAuditEntryHash(prevHash, entry)
    const line = `${JSON.stringify(entry)}\n`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    // O_NOFOLLOW 在非 POSIX 平台可能缺省（undefined），按位或会把它当 0 从而丢掉整组 flag。
    // O_NONBLOCK：审计路径被预置成 FIFO 时 open 立即返回（ENXIO），而不是阻塞整个事件循环。
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
    const fd = fs.openSync(auditPath, flags, 0o600)
    try {
      const st = fs.fstatSync(fd)
      if (!st.isFile()) throw new Error('审计路径不是普通文件')
      fs.fchmodSync(fd, 0o600)
      try {
        // 短写收口（C2-001，同 :647-653 锁帧写路径的先例）：writeSync 可能少写（磁盘紧张/
        // 信号中断）且**不抛**——只返回实际写入字节数。丢弃返回值 = 半行被当成成功，链永久
        // 停在坏行，后续 append 仍旧返回成功、保存照 200。
        const written = fs.writeSync(fd, line)
        if (written !== lineBytes) throw new Error(`审计写入不完整（${written}/${lineBytes} 字节）`)
        // 审计是保存的提交点：fsync 之后才允许回 200，掉电也不许「规则生效但审计丢失」。
        fs.fsyncSync(fd)
      } catch (e) {
        // 半行必须当场清掉（截回写前长度）：否则链停在坏行，之后每次保存都会被判 audit_broken。
        // 尽力而为——截不掉时下一轮的断链闸仍会拒绝续写，不会“悄悄接上去”。
        try { fs.ftruncateSync(fd, st.size) } catch (e2) { /* 尽力清理，靠断链闸兜底 */ }
        throw e
      }
    } finally {
      fs.closeSync(fd)
    }
    return { ok: true }
  } catch (e) {
    console.error(`⚠️ 过滤规则审计写入失败：${e && e.message ? e.message : e}`)
    return { ok: false, code: 'audit_failed' }
  }
}

// 审计失败时把覆盖文件回滚为保存前内容：原本有文件（含损坏文件）就原子写回原文，
// 原本没有就删掉本次新建的文件——绝不留下「规则已生效但审计缺失」的状态。
// createdNew 必填真值才允许删（F2-4）：previousText=null 也可能是「文件读不回来」（>body 上限、
// 非普通文件、瞬时 IO 错），把那种情况当成「原本没有文件」删掉，就是把用户整份规则从磁盘上抹去。
function rollbackFilterOverride (paths, previousText, createdNew = false) {
  // 有保存前原文：只尝试写回，失败就如实报 rolledBack:false，绝不删文件（删除会把
  // 「保存前规则」变成「代码默认」，是比留下旧规则更大的语义跳变）。
  if (typeof previousText === 'string') {
    try {
      if (writeAtomic(paths.file, previousText, '过滤规则覆盖文件（审计失败回滚）')) return { ok: true, mode: 'restored' }
    } catch (e) { /* 落到下面如实上报 */ }
    return { ok: false, mode: 'restore_failed' }
  }
  if (!createdNew) return { ok: false, mode: 'read_failed' }
  // 原本没有覆盖文件（本次新建）：删掉才回到保存前状态。
  try {
    fs.unlinkSync(paths.file)
    return { ok: true, mode: 'removed' }
  } catch (e) {
    return { ok: false, mode: 'remove_failed' }
  }
}

// C2-010：保存（POST /api/config/filter）、回滚（/restore）、导入（/api/backup/import）三处
// 各写了一遍「备份当前覆盖文件 → 原子写新一代 → 合并生效 → 追加审计 → 审计失败回滚」。
// 三份只差 action / 写入 label / 失败后由谁收尾，改一处必漏两处。收成一份（F4-2/R1-3：其中「备份当前覆盖文件」的读必须 O_NONBLOCK——FIFO 正好被判 corrupt，裸 O_RDONLY 会让保存/回滚/导入三条入口一起永久阻塞）：
//   返回 { ok:true, revision, changedFields, hash } 或 { ok:false, status, body }（body 可直接下发）。
//   rollbackOnAuditFailure=false 给导入用：它有自己的多文件回滚（restoreImportBackup 会把
//   过滤规则文件一起还原），这里再回滚一次会让「rolledBack」分裂成两层语义。
//   computeHash=false 给导入用：它不返回 hash，也就不必为拿摘要去懒加载规则引擎。
//   tooLarge 早退（读不回保存前原文）**只对保存生效**：覆盖文件超过读硬顶（= 当前动态预算的 readMaxBytes）
//   时 loadCurrentFilter 判 corrupt、上一代原文读不回来，保存必须中止（宁可拒写，不覆盖看不见的内容）。
//   但 /restore（回滚备份 / 恢复默认）与 /api/backup/import 恰恰是这个状态下**唯一**的自助修复路径：
//   把它们也 500 掉，用户只能上机器手改文件。故这三个 action 继续提交，previousText 保持 null、
//   previousFileMissing 保持 false（rollbackFilterOverride 因此绝不 unlink），直接原子写新一代。
function commitFilterOverride ({
  paths, deps, defaults, loaded, filterValue, ttlValue, action, actorToken, actor,
  writeLabel = '过滤规则覆盖文件', computeHash = true, rollbackOnAuditFailure = true
}) {
  const curRevision = loaded.source === 'corrupt' ? 0 : loaded.revision
  // 改文件前先备份当前这一代：合法覆盖文件既写备份（回滚用），也留原文给审计失败回滚；
  // 损坏文件不备份（不是可回滚的代），但仍留原文，审计失败时原样写回。
  let previousText = null
  // 保存前是否**确实**没有覆盖文件（F2-4：只有这种情况回滚才允许 unlink）
  let previousFileMissing = loaded.source === 'default'
  // 保存前原文是否因超上限读不回（>body 上限）：备份需要原文，读不到就没法备份（也不该拿
  // 看不见的旧内容当回滚点）。只有这一种「读不回」允许继续提交，见下面 tooLarge 分支。
  let previousReadTooLarge = false
  if (loaded.source === 'override' || loaded.source === 'corrupt') {
    const raw = readSafeTextResult(paths.file, FilterStore.FILTER_LIMITS.readMaxBytes, { openNonBlocking: true })
    if (raw.status === 'ok') previousText = raw.text
    else if (raw.status === 'missing') previousFileMissing = true
    // F2-4：**保存**时读不回保存前原文就绝不写盘。旧实现把 previousText=null 一律当成「原本没有覆盖文件」，
    // 审计失败回滚时直接 unlink，把用户整份规则文件删掉。真正会丢数据的是 tooLarge：文件比读硬顶
    // （= 当前动态预算的 readMaxBytes，F4 默认 1 MiB + 1024）大 ⇒ 加载判 corrupt、这里读不回来，
    // 而下一行 writeAtomic 仍会把它覆盖掉。
    // 此时**保存**中止本次提交、原文件一个字节不动（这是唯一「看不见就别写」的调用方）。
    // 恢复 / 恢复默认 / 导入不中止：它们正是这个状态下的自助修复路径，旧代码在这三条路径上就是
    // 200 并重写文件，中止只会把用户锁死在损坏状态里。它们继续往下走，previousText 保持 null 且
    // previousFileMissing 保持 false ⇒ 审计失败时 rollbackFilterOverride 走 read_failed、绝不 unlink。
    // 其余状态保持原语义：missing = 保存前没有文件（回滚 unlink 才是正确的）；unsafe（目标是目录/FIFO）
    // 继续落到 writeAtomic 如实报 write_failed。
    else if (raw.status === 'tooLarge') {
      if (action === 'save') return { ok: false, status: 500, body: { error: 'rollback_read_failed', code: 'rollback_read_failed' } }
      previousReadTooLarge = true
    }
    // 合法 override 必须能备份：备份失败就不能替换（否则这一代永久失去回滚点）。
    // tooLarge 例外：原文读不回来 ⇒ backupFilterFile 必然返回 false，此时报 backup_failed 是假错误码
    // （真正的失败是读不回，而上面已按调用方分别处理）。unsafe 仍按原语义报 backup_failed。
    if (loaded.source === 'override' && !previousReadTooLarge && !backupFilterFile(paths, curRevision, previousText)) {
      return { ok: false, status: 500, body: { error: 'backup_failed', code: 'backup_failed' } }
    }
  }
  const nextRevision = curRevision + 1
  const ttlEntries = ttlValue ? FilterStore.ttlEntriesOf(ttlValue) : []
  const storedTtl = ttlEntries.length > 0
    ? { schema: FilterStore.FILTER_TTL_SCHEMA, entries: ttlEntries.map(e => ({ ...e })) }
    : null
  const nextFile = {
    schema: FilterStore.FILTER_RULES_SCHEMA,
    revision: nextRevision,
    filter: filterValue
  }
  if (storedTtl) nextFile.ttl = storedTtl
  if (!writeAtomic(paths.file, JSON.stringify(nextFile), writeLabel)) {
    return { ok: false, status: 500, body: { error: 'write_failed', code: 'write_failed' } }
  }
  const nextActive = FilterStore.mergeActiveFilterWithTtl({
    defaults: defaults.filter,
    keyword: defaults.keyword,
    override: filterValue,
    ttl: storedTtl || FilterStore.emptyTtl(),
    now: Date.now()
  })
  const changedFields = diffFilterFields(loaded.filter, nextActive.filter)
  // hash 口径与运行期一致：filterForHash（剔除全部 TTL 管理行）+ 同一份编译维度。
  const hash = computeHash ? filterHashOf(deps, nextActive.filterForHash, nextActive.keyword) : null
  const audit = appendFilterAudit({
    auditPath: paths.audit,
    actor: typeof actor === 'string' && actor !== '' ? actor : actorOf(actorToken),
    action,
    revision: nextRevision,
    changedFields
  })
  if (!audit.ok) {
    // 审计不落地 ⇒ 本次写入整体作废，绝不报成功。
    if (!rollbackOnAuditFailure) {
      return { ok: false, status: 500, body: { error: audit.code, code: audit.code } }
    }
    const rolled = rollbackFilterOverride(paths, previousText, previousFileMissing)
    return {
      ok: false,
      status: 500,
      body: { error: audit.code, code: audit.code, rolledBack: rolled.ok, rollbackMode: rolled.mode }
    }
  }
  // 剪枝只在整个提交（含审计）成功后才执行：任何失败路径都不得剪掉最老备份。
  pruneFilterBackups(paths)
  return { ok: true, revision: nextRevision, changedFields, hash }
}

// 字段级 diff：只报字段名（顺序与 FILTER_RULE_FIELDS 一致），值绝不入响应/日志。
function diffFilterFields (before, after) {
  const out = []
  const prev = before && typeof before === 'object' ? before : {}
  const next = after && typeof after === 'object' ? after : {}
  for (const field of FilterStore.FILTER_RULE_FIELDS) {
    const a = typeof prev[field] === 'string' ? prev[field] : ''
    const b = typeof next[field] === 'string' ? next[field] : ''
    if (a !== b) out.push(field)
  }
  return out
}

// GET 的 wideMatch 提示：与 store 的确认口径一致（单行 = 整值 trim；多行 = 任一行 trim）。
function wideMatchFields (filter) {
  const out = []
  const src = filter && typeof filter === 'object' ? filter : {}
  for (const field of FilterStore.FILTER_RULE_FIELDS) {
    if (field === 'pingbitime') continue
    const value = src[field]
    if (typeof value !== 'string' || value === '') continue
    if (!value.includes('###')) {
      if (FILTER_WIDE_MATCH.has(value.trim())) out.push(field)
      continue
    }
    const lines = value.split(/<br\s*\/?>|\r\n|\r|\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      // 多行规则的判定值在 ### 之后（与 RuleEngine._parseLine 的 val 同口径）。
      const val = trimmed.includes('###') ? trimmed.split('###')[1].trim() : trimmed
      if (FILTER_WIDE_MATCH.has(val)) { out.push(field); break }
    }
  }
  return out
}

// 过滤规则摘要：必须与运行期 App.run 的 filter.hash **同口径**——它算的是
// Utils.filterHash(active.filter, zkt_gjc, RuleEngine.compileStateOf(compiledRules))，
// 第三参是「规则实际编译生效」维度（re2 可用性 + 各字段是否编译出规则）。这里此前只传前两参，
// 于是控制台返回的 hash 与运行期写进生效快照的 filter.hash 永远不相等（同一份规则两个值，
// 「已生效」对账只能退回比 revision）。编译失败/依赖缺失时退化为纯配置摘要，不让摘要变成 null。
function filterHashOf (deps, filter, keyword) {
  const zkt = keyword && typeof keyword.zkt_gjc === 'string' ? keyword.zkt_gjc : ''
  try {
    if (deps && typeof deps.filterHash === 'function') {
      let compileState
      if (typeof deps.compileStateOf === 'function' && deps.RuleEngine && typeof deps.RuleEngine.compileRules === 'function') {
        try { compileState = deps.compileStateOf(deps.RuleEngine.compileRules(filter)) } catch (e) { compileState = undefined }
      }
      const hash = deps.filterHash(filter, zkt, compileState)
      if (typeof hash === 'string' && hash.length > 0) return hash
    }
  } catch (e) { /* 回退 sha256（deps 注入/Config 异常时仍给出稳定摘要） */ }
  return sha256Hex(JSON.stringify(filter))
}

function actorOf (token) {
  return sha256Hex(typeof token === 'string' ? token : '').slice(0, 8)
}

// 预览用的 zkt_gjc 白名单编译：与运行期 App.run 同口径——非字符串/空串/纯空白/嵌套量词/非法
// 正则一律「不启用白名单」（宁可多算补推，也不虚报少推）。返回 null 表示本次未应用（zktApplied:false）。
function previewWhitelistRegex (deps, keyword) {
  const kw = keyword && typeof keyword.zkt_gjc === 'string' ? keyword.zkt_gjc : null
  if (kw === null || kw === '' || kw.trim() === '') return null
  if (!deps || typeof deps.compileUserRegex !== 'function') return null
  if (deps.RuleEngine && typeof deps.RuleEngine.hasNestedQuantifier === 'function' && deps.RuleEngine.hasNestedQuantifier(kw)) return null
  try {
    return deps.compileUserRegex(kw, 'i')
  } catch (e) {
    return null
  }
}

// 白名单放行判定（对齐 FilterEngine.whitelistFilter 的 title 口径）：标题 undefined/null/空串
// 视为放行（运行期同款「字段缺失不拦截」），其余按正则匹配；任何异常按放行处理（宁可多算）。
function previewWhitelistKeeps (entry, regex, normalize) {
  if (!regex) return true
  const raw = entry && entry.title !== undefined ? entry.title : undefined
  if (raw === undefined || raw === null || raw === '') return true
  let subject = typeof raw === 'string' ? raw : String(raw)
  // 与运行期 FilterEngine.whitelistFilter 同口径：test 前先剥零宽字符（\u200B-\u200D\uFEFF）。
  if (typeof normalize === 'function') {
    try { subject = normalize(subject) } catch (e) { /* 归一失败按原串（宁可多算补推） */ }
  }
  try {
    return regex.test(subject)
  } catch (e) {
    return true
  }
}

// 锁文件身份快照：陈旧判定用 mtimeMs，接管后的归属核验用 dev+ino（bigint，避免大 inode 丢精度）。
// lstat 不跟随链接：锁文件本身必须是它自己，不是指向别处的链接。
function filterLockIdentity (lockPath) {
  const st = fs.lstatSync(lockPath, { bigint: true })
  return { dev: st.dev, ino: st.ino, mtimeMs: Number(st.mtimeMs) }
}

// 读锁文件里的持有者 pid（写失败/不可解析 ⇒ null，按孤儿锁处理）。
function filterLockHolderPid (lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8')
    const data = JSON.parse(raw)
    return Number.isSafeInteger(data && data.pid) && data.pid > 0 ? data.pid : null
  } catch (e) {
    return null
  }
}

// pid 是否活着：EPERM 说明进程存在但无权限探测 ⇒ 视为活。
function isProcessAlive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return Boolean(e && e.code === 'EPERM')
  }
}

// 接管一把「已判定过期」的锁。互斥不靠 rename（把活锁搬走会让原持有者失去互斥），
// 而是用一个 O_EXCL 的 takeover 标记把接管串行化：只有建标记成功的人能进临界区，
// 进区后重新 stat 锁文件，dev/ino/mtime 与判定时一致才 unlink（期间被别人释放/重建就放弃）。
// 标记本身带 mtime 兜底：持有标记的进程崩溃后，STALE 之后可被下一个接管者清掉。
function claimStaleFilterLock (lockPath, judged) {
  const marker = `${lockPath}.takeover`
  let fd
  try {
    fd = fs.openSync(marker, 'wx', 0o600)
  } catch (e) {
    // 标记被占：可能是并发接管（放弃本轮，回 409）或上次崩溃的残留（过期即清）。
    try {
      if (Date.now() - fs.lstatSync(marker).mtimeMs > FILTER_LOCK_STALE_MS) fs.unlinkSync(marker)
    } catch (e2) { /* 已消失/无法判定：保持 fail-closed */ }
    return false
  }
  try {
    let now
    try { now = filterLockIdentity(lockPath) } catch (e) { return false } // 已被释放
    if (now.dev !== judged.dev || now.ino !== judged.ino || now.mtimeMs !== judged.mtimeMs) return false
    try { fs.unlinkSync(lockPath) } catch (e) { return false }
    return true
  } finally {
    try { fs.closeSync(fd) } catch (e) { /* 已关闭 */ }
    try { fs.unlinkSync(marker) } catch (e) { /* 已被清理 */ }
  }
}

// 锁：O_EXCL + 0600；EEXIST 时按 mtime 判陈旧（>10s 才尝试接管），否则让调用方回 409。
// 锁内容带随机 token，释放时校验，避免陈旧接管后误删别人的锁。
function acquireFilterLock (cacheDir) {
  const lockPath = FilterStore.filterRulesPaths(cacheDir).lock
  const token = crypto.randomBytes(12).toString('hex')
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return null
      let judged
      try {
        judged = filterLockIdentity(lockPath)
      } catch (e2) {
        if (e2 && e2.code === 'ENOENT') continue // 刚被释放：重试一次
        return null
      }
      if (!(Date.now() - judged.mtimeMs > FILTER_LOCK_STALE_MS)) return null
      // 持有者还活着就绝不接管（mtime 过期只说明写得久，不代表进程死了）：
      // 搬走活锁会让原持有者失去互斥，两人同时进写段。孤儿锁（pid 不可解析/进程已死）才允许接管。
      const holderPid = filterLockHolderPid(lockPath)
      if (holderPid !== null && isProcessAlive(holderPid)) return null
      // 无论接管成败都进入下一轮重判：成功 ⇒ open 自己的锁；失败（别人先抢到/锁已释放）⇒
      // 看到别人的新锁后放弃、或直接 open 成功。
      claimStaleFilterLock(lockPath, judged)
      continue
    }
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }))
      fs.fchmodSync(fd, 0o600)
      fs.closeSync(fd)
    } catch (e) {
      // 写入/授权/关闭失败：自己刚创建的锁文件必须清掉，否则后续 10s 内全是假 write_busy。
      // closeSync 之后抛错时 fd 可能已关闭——重复 close 的 EBADF 直接吞掉，不影响清理。
      try { fs.closeSync(fd) } catch (e2) { /* 已关闭 */ }
      try { fs.unlinkSync(lockPath) } catch (e3) { /* 已被清理 */ }
      return null
    }
    return { path: lockPath, token }
  }
  return null
}

function releaseFilterLock (lock) {
  if (!lock || typeof lock.path !== 'string') return
  try {
    const text = fs.readFileSync(lock.path, 'utf8')
    if (!text.includes(lock.token)) return // 已被陈旧接管：绝不删别人的锁
    fs.unlinkSync(lock.path)
  } catch (e) { /* 锁已释放/被接管：幂等 */ }
}

// 备份只保留最近 FILTER_BACKUP_KEEP 个写入点（回滚点）。
// 注意调用时机：必须在新的覆盖文件提交成功**之后**才剪枝——失败的保存不该剪掉最老备份。
// 判据是「备份文件的 mtime（= 写入顺序）」，绝不比较 revision 数值（C2-005 返工）：覆盖文件
// 损坏后用户确认覆盖，revision 从 1 重新开始，旧代残留的 bak.4 数值大于新代 bak.1——按数值
// 「保留最大的 3 个」会把刚写入的新代 bak.1 当成最老删掉，恢复页随即 404 backup_not_found。
// 为什么不会误删（单写者证据）：save / restore / import 三条写入路径都在 acquireFilterLock 的
// 同一临界区内先 backupFilterFile 再写覆盖文件、**成功后才** pruneFilterBackups，备份文件只会
// 被「本次写入」创建或覆盖 ⇒ mtime 越新 ≡ 回滚点越新，与代际编号无关。同一 revision 跨代重写
// 会刷新 mtime（内容本来就是更新的一代），旧代残留文件不再被写、mtime 保持更老，先被剪。
// 平局兜底：同一文件系统时间粒度内落盘的多个备份按 revision 升序取——换代时 revision 从 1 重来，
// 升序把票投给新代（正是本条要保的方向）；平局只可能出现在「同一时刻写入」的相邻回滚点之间。
function pruneFilterBackups (paths) {
  let names
  try { names = fs.readdirSync(path.dirname(paths.file)) } catch (e) { return }
  const backups = []
  for (const name of names) {
    const prefix = 'filter-rules.bak.'
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue
    const raw = name.slice(prefix.length, -'.json'.length)
    if (!/^\d+$/.test(raw)) continue
    const rev = Number(raw)
    if (!Number.isSafeInteger(rev) || rev < 0) continue
    // lstat 不跟随符号链接：备份名被预置成链接时按链接自身的 mtime 排序，删的也是链接本身。
    let mtimeNs
    try { mtimeNs = fs.lstatSync(paths.backupFor(rev), { bigint: true }).mtimeNs } catch (e) { continue }
    backups.push({ rev, mtimeNs })
  }
  if (backups.length <= FILTER_BACKUP_KEEP) return
  backups.sort((a, b) => {
    if (a.mtimeNs !== b.mtimeNs) return a.mtimeNs > b.mtimeNs ? -1 : 1
    return a.rev - b.rev
  })
  const kept = new Set(backups.slice(0, FILTER_BACKUP_KEEP).map((b) => b.rev))
  for (const b of backups) {
    if (kept.has(b.rev)) continue
    try { fs.unlinkSync(paths.backupFor(b.rev)) } catch (e) { /* 已被清理 */ }
  }
}

// 只写备份、返回是否成功（不剪枝：剪枝由调用方在提交后执行）。
// 返回 false 时调用方必须放弃本次保存——备份是回滚的唯一来源，不能「备份失败也照写」。
function backupFilterFile (paths, revision, text) {
  if (typeof text !== 'string' || text === '') return false
  try {
    return writeAtomic(paths.backupFor(revision), text, '过滤规则备份') === true
  } catch (e) {
    return false
  }
}

// 备份文件的结构读取（字段白名单/正则合法性仍交给 validateFilterRules）。
function parseFilterFile (text) {
  let data
  try { data = JSON.parse(text) } catch (e) { return { ok: false, message: '不是合法 JSON' } }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, message: '根节点必须是对象' }
  if (data.schema !== FilterStore.FILTER_RULES_SCHEMA) return { ok: false, message: 'schema 不匹配' }
  if (!Number.isSafeInteger(data.revision) || data.revision < 0) return { ok: false, message: 'revision 必须是非负整数' }
  if (!data.filter || typeof data.filter !== 'object' || Array.isArray(data.filter)) return { ok: false, message: 'filter 必须是对象' }
  const parsedBackup = { ok: true, revision: data.revision, filter: data.filter }
  if (Object.prototype.hasOwnProperty.call(data, 'ttl') && data.ttl !== undefined) parsedBackup.ttl = data.ttl
  return parsedBackup
}

// 超长 query 按 UTF-8 字节从尾截断（中文按字符截到字节边界）——/api/messages 与
// /api/messages/export 共用同一钳制口径，防两端「截断后搜的词不一样」。
// 必须按码点边界退让（C2-017）：`query.slice(0, -1)` 只退一个 UTF-16 码元——240 字节边界
// 落在代理对中间时会留下孤立高代理项，下游 encodeURIComponent(query) 直接抛 URIError，
// 整条导出变成 500。sliceUtf8Bytes 逐码点累加字节，超限就整对丢弃。
function clampQueryBytes (query) {
  return sliceUtf8Bytes(query, MESSAGES_QUERY_MAX_BYTES)
}

// ── v3.370 线报全站搜索：上游 HTML 解析与关注词归一（纯函数，非 HTTP 单测可达）──
// 只解码一次实体：先处理具名/数字实体，最后 &amp; ——否则 &amp;lt; 会被解成 <（双重解码）。
// 剥标签不用单次正则 /<[^>]*>/（嵌套/畸形标签会漏，CodeQL js/incomplete-multi-character-sanitization）：
// 先解实体，再线性扫描丢弃标签；最后把残留尖括号换成全角，返回值保证不含 < >。
function decodeLineHtml (raw) {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  const decoded = raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d{1,7});/g, (m, n) => {
      const code = Number(n)
      return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : m
    })
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (m, n) => {
      const code = parseInt(n, 16)
      return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : m
    })
    .replace(/&amp;/g, '&')
  let out = ''
  let i = 0
  while (i < decoded.length) {
    const lt = decoded.indexOf('<', i)
    if (lt === -1) { out += decoded.slice(i); break }
    // 「<」后面不像标签开头（如价格 <10）就当普通字符保留。
    if (!/[a-zA-Z!/?]/.test(decoded[lt + 1] || '')) { out += decoded.slice(i, lt + 1); i = lt + 1; continue }
    const gt = decoded.indexOf('>', lt + 1)
    if (gt === -1) { out += decoded.slice(i); break }
    out += decoded.slice(i, lt)
    i = gt + 1
  }
  return out.replace(/[<>]/g, (ch) => (ch === '<' ? '‹' : '›')).trim()
}

// 线报酷的时间是北京时间（无时区后缀）：按 +08:00 转 epoch，宿主是 UTC 也不会错。
function parseLineStamp (stamp) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(typeof stamp === 'string' ? stamp : '')
  if (!m) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) - SHANGHAI_OFFSET_MS
  return Number.isFinite(ms) ? ms : null
}

// 按 UTF-8 字节截断，但只切完整码点——slice(0,-1) 可能留下孤立代理项，
// 后续 encodeURIComponent 会直接抛错。上限 120 字节，逐字节循环成本可忽略。
function sliceUtf8Bytes (input, maxBytes) {
  let out = ''
  let used = 0
  for (const ch of input) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (used + n > maxBytes) break
    out += ch
    used += n
  }
  return out
}

function clampLineQuery (raw) {
  const q = typeof raw === 'string' ? raw.trim() : ''
  return sliceUtf8Bytes(q, LINE_SEARCH_QUERY_MAX_BYTES)
}

function normalizeWatchWord (raw) {
  const q = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : ''
  return sliceUtf8Bytes(q, LINE_WATCH_WORD_MAX_BYTES)
}

// 解析线报酷 /search.php 的结果列表。选择器只认服务端真实结构：
// <ul class="new-post"> 下每个 <li class="article-list">，标题/正文/时间/分类都在属性里。
// matched=false 表示结构对不上（上层报「无法解析」，不伪装成 0 条）。
function parseLineSearchHtml (html, baseUrl) {
  const out = { items: [], pages: 1, matched: false }
  if (typeof html !== 'string' || html.length === 0) return out
  const listStart = html.indexOf('<ul class="new-post">')
  const listEnd = listStart >= 0 ? html.indexOf('</ul>', listStart) : -1
  if (listStart < 0 || listEnd <= listStart) return out
  out.matched = true
  const base = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : ''
  const blocks = html.slice(listStart, listEnd).split('<li class="article-list')
  for (let i = 1; i < blocks.length && out.items.length < 200; i++) {
    const block = blocks[i]
    const link = /<a href="([^"]+)" title="([^"]*)"/.exec(block)
    if (!link) continue
    const href = link[1]
    const title = decodeLineHtml(link[2])
    if (title === '') continue
    const time = /<time[^>]*datetime="([^"]*)"[^>]*title="([^"]*)"[^>]*>([^<]*)<\/time>/.exec(block)
    const stamp = time ? time[2] : ''
    const datetime = stamp !== '' ? stamp : (time ? `${time[1]} 00:00` : '')
    const cate = /data-catename="([^"]*)"/.exec(block)
    const badgeCate = /<span class="badge-cat">([^<]*)<\/span>/.exec(block)
    const cateName = cate ? decodeLineHtml(cate[1]) : (badgeCate ? decodeLineHtml(badgeCate[1]) : '')
    const content = /data-content="([^"]*)"/.exec(block)
    const priceRaw = /data-price="([^"]*)"/.exec(block)
    const author = /data-louzhu="([^"]*)"/.exec(block)
    const price = priceRaw && priceRaw[1].trim() !== '' && Number.isFinite(Number(priceRaw[1])) ? Number(priceRaw[1]) : null
    const idMatch = /\/haodan\/(\d+)\.html/.exec(href)
    out.items.push({
      id: idMatch ? `haodan-${idMatch[1]}` : href,
      url: href.startsWith('http') ? href : `${base}${href.startsWith('/') ? href : `/${href}`}`,
      title,
      content: content ? decodeLineHtml(content[1]) : '',
      catename: cateName,
      price,
      author: author ? decodeLineHtml(author[1]) : '',
      datetime,
      ts: parseLineStamp(stamp)
    })
  }
  // 页码只从列表之后的 pagebar 里取；上游把查询分隔符写成 &amp;，这里两种形态都认。
  const tail = html.slice(listEnd)
  const pageRe = /(?:&amp;|[?&])page=(\d+)/g
  let m
  while ((m = pageRe.exec(tail)) !== null) {
    const n = Number(m[1])
    if (Number.isSafeInteger(n) && n > out.pages && n <= 100) out.pages = n
  }
  return out
}

// 关注词状态读盘：文件缺失=空 + 默认配置；损坏/非法=invalid（UI 明说，不静默吞掉）。
// schema 1 兼容旧文件（只有 words），新字段缺失时按默认值补。
function clampWatchInt (v, min, max, fallback) {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback
}

function readWatchState (stateDir) {
  const defaults = {
    limit: LINE_WATCH_DEFAULT_LIMIT,
    intervalMin: LINE_WATCH_DEFAULT_INTERVAL_MIN,
    enabled: false,
    lastCheckAt: 0
  }
  const p = path.join(stateDir, LINE_WATCH_FILE)
  const read = readSafeTextResult(p, 256 * 1024, { openNonBlocking: true })
  if (read.status === 'missing') return { status: 'ok', words: [], ...defaults }
  if (read.status !== 'ok') return { status: read.status, words: [], ...defaults }
  let raw
  try { raw = JSON.parse(read.text) } catch (e) { return { status: 'invalid', words: [], ...defaults } }
  if (!raw || raw.schema !== 1 || !Array.isArray(raw.words)) return { status: 'invalid', words: [], ...defaults }
  const words = []
  for (const item of raw.words) {
    const q = normalizeWatchWord(item && item.q)
    if (q === '' || words.some((w) => w.q === q)) continue
    const lastReadAt = item && Number.isSafeInteger(item.lastReadAt) && item.lastReadAt > 0 ? item.lastReadAt : 0
    const lastReadId = item && typeof item.lastReadId === 'string' && /^[A-Za-z0-9._:/-]{1,80}$/.test(item.lastReadId) ? item.lastReadId : ''
    const sentIds = []
    if (item && Array.isArray(item.sentIds)) {
      for (const id of item.sentIds) {
        if (typeof id === 'string' && /^[A-Za-z0-9._:/-]{1,80}$/.test(id) && !sentIds.includes(id)) sentIds.push(id)
      }
    }
    words.push({ q, lastReadAt, lastReadId, sentIds: sentIds.slice(-LINE_WATCH_SENT_MAX) })
    if (words.length >= LINE_WATCH_MAX_WORDS) break
  }
  return {
    status: 'ok',
    words,
    limit: clampWatchInt(raw.limit, 1, LINE_WATCH_LIMIT_MAX, LINE_WATCH_DEFAULT_LIMIT),
    intervalMin: clampWatchInt(raw.intervalMin, 1, LINE_WATCH_INTERVAL_MAX_MIN, LINE_WATCH_DEFAULT_INTERVAL_MIN),
    enabled: raw.enabled === true,
    lastCheckAt: Number.isSafeInteger(raw.lastCheckAt) && raw.lastCheckAt > 0 ? raw.lastCheckAt : 0
  }
}

// 兼容投影：关注词字段的**唯一真源**是 readWatchState（解析/归一/上限都在那里），
// 这里只把结果裁成 { status, words } 给「只关心关注词」的调用方。生产代码零调用点
// （本仓 grep 只剩本定义与导出表），实际消费者是 test_console.js 对坏文件 status
// 的口径断言——删除会连带改该断言，故保留；不要在这里加解析逻辑，否则两处语义会漂。
function readLineWatchWords (stateDir) {
  const s = readWatchState(stateDir)
  return { status: s.status, words: s.words }
}

// 关注词状态写盘：配置 + 每个词的已读锚点 + 已推 id，全部落盘（重启不丢）。
function saveWatchState (stateDir, state) {
  const file = path.join(stateDir, LINE_WATCH_FILE)
  const payload = {
    schema: 1,
    limit: clampWatchInt(state.limit, 1, LINE_WATCH_LIMIT_MAX, LINE_WATCH_DEFAULT_LIMIT),
    intervalMin: clampWatchInt(state.intervalMin, 1, LINE_WATCH_INTERVAL_MAX_MIN, LINE_WATCH_DEFAULT_INTERVAL_MIN),
    enabled: state.enabled === true,
    lastCheckAt: Number.isSafeInteger(state.lastCheckAt) && state.lastCheckAt > 0 ? state.lastCheckAt : 0,
    words: (Array.isArray(state.words) ? state.words : []).slice(0, LINE_WATCH_MAX_WORDS).map((w) => ({
      q: w.q,
      lastReadAt: Number.isSafeInteger(w.lastReadAt) && w.lastReadAt > 0 ? w.lastReadAt : 0,
      lastReadId: typeof w.lastReadId === 'string' ? w.lastReadId : '',
      sentIds: Array.isArray(w.sentIds) ? w.sentIds.slice(-LINE_WATCH_SENT_MAX) : []
    }))
  }
  if (!writeAtomic(file, JSON.stringify(payload), '关注词')) return false
  try { fs.chmodSync(file, 0o600) } catch (e) {}
  return true
}

// 逐条推送的正文：标题、价格、时间、摘要、原文链接。不汇总，一条线报一条消息。
function formatWatchPush (item) {
  const lines = []
  const title = item && typeof item.title === 'string' && item.title.trim() !== '' ? item.title.trim() : '(无标题线报)'
  lines.push(title)
  if (item && item.price !== null && item.price !== undefined && String(item.price).trim() !== '') {
    lines.push(`价格：¥${String(item.price).trim()}`)
  }
  if (item && typeof item.datetime === 'string' && item.datetime !== '') lines.push(item.datetime)
  if (item && typeof item.content === 'string' && item.content.trim() !== '') lines.push(item.content.trim().slice(0, 200))
  // 兜底正文也必须带「原文链接：」标记：WxPusher 默认 detail 模式只在该段内取链接
  // （Markdown 链接与裸 URL 都认，见 xbk_sendNotify_slim 的 firstBareClickUrl）。
  if (item && typeof item.url === 'string' && item.url !== '') lines.push(`原文链接：${item.url}`)
  return lines.join('\n')
}

// 详情页正文抽取：从 `<div class="article-content ...">` 起，按 <div> 配对取内层 HTML。
// 线性扫一遍（不用正则配嵌套）：正文里的 <br>/<a>/<img> 都是要交给 htmlToMarkdown 的素材。
function extractArticleHtml (html) {
  if (typeof html !== 'string' || html === '') return ''
  const marker = 'class="article-content'
  const at = html.indexOf(marker)
  if (at < 0) return ''
  const open = html.lastIndexOf('<div', at)
  const bodyStart = html.indexOf('>', at)
  if (open < 0 || bodyStart < 0) return ''
  let depth = 1
  let i = bodyStart + 1
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) return ''
    if (html.startsWith('</div>', lt)) {
      depth -= 1
      if (depth === 0) return html.slice(bodyStart + 1, lt).trim()
      i = lt + 6
      continue
    }
    if (html.startsWith('<div', lt)) {
      const next = html[lt + 4]
      if (next === ' ' || next === '>' || next === '\n' || next === '\t') depth += 1
      i = lt + 4
      continue
    }
    i = lt + 1
  }
  return ''
}

// 正文渲染**不另写一套**：直接复用生产出口的 htmlToMarkdown（与主推送同源——<a> 转 Markdown
// 链接、<img> 转 ![]()、末尾补「原文链接」）。于是 clickUrl=deal（显式选择时）取到的第一条外链
// 就是正文里的领券链接，而不是原文链接；默认 detail 仍落在末尾「原文链接」段（v3.400）。
let watchMarkdownFn = null
function watchMarkdown (contentHtml, url) {
  if (watchMarkdownFn === null) {
    try {
      const app = require('../xbk_function_v3')
      watchMarkdownFn = typeof app.htmlToMarkdown === 'function' ? app.htmlToMarkdown : false
    } catch (e) {
      watchMarkdownFn = false
    }
  }
  if (watchMarkdownFn === false) return ''
  try {
    const md = watchMarkdownFn({ content_html: String(contentHtml || ''), url: String(url || '') })
    return typeof md === 'string' ? md.trim() : ''
  } catch (e) {
    return ''
  }
}

// 富文本正文：标题 + 时间 + 生产同源 Markdown。渲染不出东西时返回 ''，调用方退回 formatWatchPush。
// 注意 content_html 为空时必须直接返回 ''——htmlToMarkdown 对空正文仍会产出「原文链接：…」一行，
// 那不是正文，不能拿它顶替纯文本兜底。
function formatWatchPushRich (item, contentHtml) {
  if (typeof contentHtml !== 'string' || contentHtml.trim() === '') return ''
  const md = watchMarkdown(contentHtml, item && item.url)
  if (md === '') return ''
  const head = []
  const title = item && typeof item.title === 'string' ? item.title.trim() : ''
  if (title !== '') head.push(title)
  if (item && typeof item.datetime === 'string' && item.datetime !== '') head.push(item.datetime)
  return head.length > 0 ? `${head.join('\n')}\n\n${md}` : md
}

// 消息过滤谓词（v3.300 3.2 从 /api/messages 抽出，两处复用——变异测试只打一处）。
// cate 精确等值（'(未分类)' 归一，与列表端点两处口径一致）；needle 为已 trim+toLowerCase 的
// 子串（title/content 双字段）。q/cate 全程不进正则（ReDoS 红线）：只用 includes 与 String 等值。
function filterMessageItems (items, cate, needle) {
  let out = items
  if (cate.length > 0) {
    out = out.filter((m) => (typeof m.catename === 'string' && m.catename.length > 0 ? m.catename : '(未分类)') === cate)
  }
  if (needle.length > 0) {
    out = out.filter((m) =>
      (typeof m.title === 'string' && m.title.toLowerCase().includes(needle)) ||
      (typeof m.content === 'string' && m.content.toLowerCase().includes(needle)))
  }
  return out
}

// 推送记录时间窗过滤（v3.307）：按条目的 datetime（生产写入的上海本地时间）前缀比较，
// 不解析时分秒——页面只提供「今天/近 N 天」粗粒度，日期边界由字符串前缀天然满足。
// datetime 缺失/非法的条目在时间窗模式下不展示（无法证明它属于窗口，不猜）。
function filterMessagesByDays (items, days, now = Date.now()) {
  if (!(Number.isSafeInteger(days) && days > 0)) return items
  const offsetMs = SHANGHAI_OFFSET_MS
  const todayKey = new Date(now + offsetMs).toISOString().slice(0, 10)
  const startKey = new Date(now - (days - 1) * 86400000 + offsetMs).toISOString().slice(0, 10)
  return items.filter((m) => {
    if (typeof m.datetime !== 'string' || m.datetime.length < 10) return false
    const day = m.datetime.slice(0, 10)
    return day >= startKey && day <= todayKey
  })
}

// 自定义日期区间（v3.326）：from/to 为上海日历日 YYYY-MM-DD，闭区间，前缀比较与 days 同口径。
// 非法格式/不存在的日期/颠倒区间一律忽略（宽松输入，与 days 越界回「全部」同一哲学，不 400）。
// 正则无嵌套量词、定长锚定，无 ReDoS 面（本仓正则红线）。
// C10-053：校验口径以 status.js 的 isRealDayKey 为唯一真源（原先这里是一份独立实现，
// 回环校验的边界语义随两份代码各自演化——2026-02-30 会被 Date 归一化成 03-02，只测正则必漏）。
function parseDayKey (v) {
  return isRealDayKey(v) ? v : ''
}

function filterMessagesByRange (items, from, to) {
  if (from === '' || to === '' || from > to) return items
  return items.filter((m) => {
    if (typeof m.datetime !== 'string' || m.datetime.length < 10) return false
    const day = m.datetime.slice(0, 10)
    // 存储里的畸形前缀（如 2026-02-30）在字典序上会落进区间，必须先回环校验是真日期
    // 再比较（与 parseDayKey 同口径，Sourcery #288 M4）。
    if (day < from || day > to) return false
    return parseDayKey(day) === day
  })
}

// 时间窗统一入口：区间优先于「近 N 天」（两者同时出现时以区间为准，days 视作 0）。
// 返回 { items, days, from, to } —— days/from/to 三个回显字段由调用方原样下发。
function windowMessages (items, { days, fromKey, toKey }) {
  // 显式区间：合法就按闭区间；非法/颠倒一律按「无窗口」返回全量，不回落到 days——
  // 否则调用方以为在看区间，实际拿到的是「最近 N 天」子集（Sourcery #288 M3）。
  if (fromKey !== '' || toKey !== '') {
    if (fromKey !== '' && toKey !== '' && fromKey <= toKey) {
      return { items: filterMessagesByRange(items, fromKey, toKey), days: 0, from: fromKey, to: toKey }
    }
    return { items, days: 0, from: '', to: '' }
  }
  return { items: days > 0 ? filterMessagesByDays(items, days) : items, days, from: '', to: '' }
}

// 分类计数（v3.307）：时间窗筛选后分类下拉的计数必须跟随窗口，否则「今天」里会显示
// 全量分类的条数，看起来像筛选没生效。无窗口时仍用 readMessages 的预聚合结果。
function messageCategoriesOf (items) {
  const counts = new Map()
  for (const m of items) {
    const name = typeof m.catename === 'string' && m.catename.length > 0 ? m.catename : '(未分类)'
    counts.set(name, (counts.get(name) || 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }))
}

// CSV 单元格转义（CWE-1236 防公式注入）。顺序定夺：①中性化（内容层）在前、②引号包裹（传输层）在后。
// 理由：RFC 4180 的引号包裹是解析器会撤销的传输编码，电子表格求值发生在解析之后——中性化必须
// 作用于「解析后的内容」，故先对原始值做，再包裹；若先包裹，被包裹单元格首字符恒为 "，首字符
// 判定失真。Excel/Sheets 惯例：前置 '（text prefix）使其后内容按文本求值。
// ① 公式中性化：跳过 spreadsheet 求值忽略的前导字符（空格/\t/\r/\n/'）找到首个有效字符，
//    命中 = + - @ \t 即整体前置 '（前缀字符本身保留，不删数据）。
// ② RFC 4180 引号包裹：含 " , \r \n 任一即整体用 " 包裹、内部 " 翻倍；CR/LF 留在引号内
//    （RFC 4180 §2.6 标准转义，Excel/Sheets 正确解析；这是「CRLF 转义」的落实形态）。
function csvCell (value) {
  let s = value === undefined || value === null ? '' : String(value)
  let i = 0
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n' || s[i] === "'")) i++
  if (i < s.length) {
    const c = s[i]
    if (c === '=' || c === '+' || c === '-' || c === '@' || c === '\t') s = "'" + s
  }
  if (s.includes('"') || s.includes(',') || s.includes('\r') || s.includes('\n')) {
    return '"' + s.replace(/"/g, '""') + '"'
  }
  return s
}

// 截断到 max 码元且不在代理对中间落刀（评审 231-M6）：slice 后若末码元是孤立高代理
// （D800-DBFF 且后无低代理），回退一码元。纯函数。
function excerptTruncated (text, max) {
  if (text.length <= max) return text
  let cut = text.slice(0, max)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xD800 && last <= 0xDBFF) cut = cut.slice(0, -1)
  return cut
}

// 导出行白名单映射（v3.300 3.2）：id/time/cate/title/excerpt 五字段，绝不透传原始条目对象
// （readMessages 返回的 items 是未裁剪条目，url/price/cateid/content_html/判重身份一律不带走）。
function exportRowOf (m) {
  return {
    // id：number|string → String；缺失回 ''（与 /api/messages 下发裁剪口径一致）
    id: typeof m.id === 'number' || typeof m.id === 'string' ? String(m.id) : '',
    // time：datetime + shorttime 拼接（页面展示口径）；两端 trim，双缺省得 ''
    time: `${typeof m.datetime === 'string' ? m.datetime : ''} ${typeof m.shorttime === 'string' ? m.shorttime : ''}`.trim(),
    // cate：'(未分类)' 归一（与列表端点一致）
    cate: typeof m.catename === 'string' && m.catename.length > 0 ? m.catename : '(未分类)',
    title: typeof m.title === 'string' ? m.title : '',
    // 内容摘要：200 码元截断（xbk_app.js:293 先例口径；蓝图未要求字节级更严）。
    // 截断点落在代理对中间（末码元是孤立高代理）时回退一码元——劈开的 emoji 经
    // JSON.stringify 转义为孤立代理（ES2019 well-formed），CSV UTF-8 编码则变 U+FFFD，
    // 消费方拿到的是半个字符（评审 231-M6）。
    excerpt: typeof m.content === 'string' ? excerptTruncated(m.content, EXPORT_EXCERPT_MAX) : ''
  }
}

// CSV 装配：表头 + 数据行，行分隔 \r\n（RFC 4180），尾行也带 \r\n（确定性输出便于测试全串比对）。
function buildMessagesCsv (rows) {
  const lines = [EXPORT_CSV_HEADER.map(csvCell).join(',')]
  for (const r of rows) {
    lines.push([r.id, r.time, r.cate, r.title, r.excerpt].map(csvCell).join(','))
  }
  return lines.join('\r\n') + '\r\n'
}

function parseAction (body) {
  // application/x-www-form-urlencoded 或裸 action=xxx
  const m = /(?:^|&)action=([^&]*)/.exec(body)
  if (!m) return null
  let v = m[1]
  try { v = decodeURIComponent(v.replace(/\+/g, ' ')) } catch (e) { return null }
  // run-auto 只给服务器调度器内部用：HTTP 侧没有稳定幂等键，窗外的重试会重复真实推送。
  if (v === 'run-auto') return null
  return Object.prototype.hasOwnProperty.call(ACTIONS, v) ? v : null
}

// ── v3.298 只读扩展：配置视图 / 缓存健康 / 文件清单 ──────────────────────────
// 三者均无用户输入（无 query 参数或白名单参数），零写盘、零 spawn，纯元数据展示。
// 暴露面论证：所有信息都在同一 token 鉴权之后；文件清单只给名字/大小/mtime（不含内容、
// 不含路径前缀），敏感度严格低于既有 /api/logs（整份 run.log 正文）。

// 元数据安全探针：实现收在 xbk_storage.statSafeMeta（S1：只读打开 / 元数据探测 / 普通文件判定
// 统一成一份原语，与 readSafeTextResult 共用同一 opener 与同一组 flags）。这里只是**重导出**——
// 仓库内该实现只能有一份；测试按既有习惯从本模块取它（module.exports 仍带 statSafeMeta）。
// 语义不变：符号链接 ELOOP 判 unsafe、非普通文件（目录/FIFO/设备）判 unsafe，绝不跟随；
// O_NONBLOCK 保证 FIFO 立即返回（裸 O_RDONLY 会阻塞等写者，一条恶意替换的命名管道即可挂死
// 读取端点）；只 stat 不读内容。

// 墓碑键计数：形状 {v:1, id:[...], urlOnly:[...], idWithUrl:[...], anon:[...]}（MessageStore
// 四类身份键）。只回计数、绝不回显键内容（键是 id/url，敏感度低于已下发的 /api/messages 全文）。
// 与 MessageStore._loadTombstones 同口径：只计非空字符串键、按 Set 去重（原始数组长度会把
// 重复键/非法条目一起计入，虚报活跃墓碑数）。
// 安全序：先用 statSafeMeta（O_NONBLOCK，FIFO 立即返回）做闸——unsafe 一律不读。readSafeTextResult
// 的裸 O_RDONLY 打开 FIFO 会阻塞等写者（同步挂死 HTTP 事件循环），绝不能对未过闸的路径调用。
// 元数据（bytes）取自读到的内容本身（Buffer.byteLength），不做「stat 一次 + 读一次」的两段式
// ——原子替换发生在两段之间时会把旧文件的大小配新文件的计数（跨代拼接的假快照）。
// 残余边界（登记）：meta 过闸后、read 开打前纳米级窗口内被换成 FIFO 仍会阻塞——该原语
// （readSafeTextResult）被全部读取端点共用，在其内部加 O_NONBLOCK 属跨切面改动（影响 F1
// 恢复链与既有变异基线），不在本 PR 范围；观测面已被 meta 闸收窄到「替换竞态」。
// 墓碑计数缓存（C2-019）：/api/cache-health 每拍都会算一次墓碑计数，而墓碑文件上限 8MiB、
// 整读 + JSON.parse 全压在 HTTP 事件循环上。墓碑只在裁剪/淘汰时整份原子替换，
// (ino,size,mtimeMs) 三元组足以识别「同一份文件」；叠 60s TTL 兜底（同 status.readMessages 的
// D2-S18 口径）。mtime 太新（<100ms）的文件不进缓存——写后立刻读必须看到新内容。
// 只缓存 status==='ok'：unsafe/invalid/missing 是「此刻的状态」，缓存它们会把一次原子替换/
// 人工修复挡在 TTL 之外。缓存值是不可变结果对象，调用方只读。
const TOMBSTONE_CACHE_TTL_MS = 60 * 1000
const TOMBSTONE_CACHE_MIN_AGE_MS = 100
const TOMBSTONE_CACHE_MAX = 4
const tombstoneCache = new Map()

function tombstoneSignature (meta) {
  if (!meta || meta.status !== 'ok') return null
  if (Date.now() - meta.mtimeMs < TOMBSTONE_CACHE_MIN_AGE_MS) return null
  return `${meta.ino}:${meta.size}:${meta.mtimeMs}`
}

function tombstoneCounts (stateDir, messagesFile) {
  const p = path.join(stateDir, `${messagesFile}.seen.json`)
  const counts = { id: 0, urlOnly: 0, idWithUrl: 0, anon: 0, total: 0 }
  const meta = statSafeMeta(p)
  if (meta.status === 'unsafe' || meta.status === 'ioError') {
    return { status: meta.status, bytes: null, counts }
  }
  const sig = tombstoneSignature(meta)
  if (sig) {
    const hit = tombstoneCache.get(p)
    if (hit && hit.sig === sig && Date.now() - hit.at < TOMBSTONE_CACHE_TTL_MS) return hit.value
  }
  // FIFO TOCTOU（Sourcery High）：meta 闸与读之间路径可被换成 FIFO——readSafeTextResult
  // 开 openNonBlocking，open 立即返回（普通文件不变，FIFO→unsafe），绝不阻塞等写者。
  const read = readSafeTextResult(p, TOMBSTONE_MAX_BYTES, { openNonBlocking: true })
  if (read.status !== 'ok') return { status: read.status, bytes: null, counts }
  const bytes = Buffer.byteLength(String(read.text || ''), 'utf8')
  try {
    const parsed = JSON.parse(read.text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const k of ['id', 'urlOnly', 'idWithUrl', 'anon']) {
        const arr = parsed[k]
        if (Array.isArray(arr)) {
          const uniq = new Set()
          for (const key of arr) if (typeof key === 'string' && key !== '') uniq.add(key)
          counts[k] = uniq.size
          counts.total += uniq.size
        }
      }
    } else {
      return { status: 'invalid', bytes, counts }
    }
  } catch (e) {
    return { status: 'invalid', bytes, counts }
  }
  const value = { status: 'ok', bytes, counts }
  if (sig) {
    tombstoneCache.delete(p)
    tombstoneCache.set(p, { sig, at: Date.now(), value })
    while (tombstoneCache.size > TOMBSTONE_CACHE_MAX) tombstoneCache.delete(tombstoneCache.keys().next().value)
  }
  return value
}

// 缓存健康快照（GET /api/cache-health）：push.json 字节占用对照两级上限（生产写端 64MiB /
// 控制台读端 64MiB，D2-N11：两者同值，介于 32–64MiB 的合法缓存不再被误报「过大不可读」），
// nearTrim/overLimit/consoleReadable 三位预警 + 墓碑计数。
// 条数在 cacheHealthEntryCount 里读，但先过 CACHE_HEALTH_COUNT_MAX_BYTES 闸（超闸报
// tooLarge，不整读）——整读大文件会与轮询抢盘。
function cacheHealthSnapshot (stateDir, messagesFile, limits) {
  const lim = limits || defaultHealthLimits()
  const meta = statSafeMeta(path.join(stateDir, messagesFile))
  const tomb = tombstoneCounts(stateDir, messagesFile)
  // P1：判重缓存的真实占用 = push.json + 未合并的 journal。只看 push.json 会把「快照 5MB +
  // 日志 8MB（尚未合并）」报成健康；字节/预警口径统一按两者之和。
  const jMeta = statSafeMeta(journalPathFor(path.join(stateDir, messagesFile)))
  const journalBytes = jMeta.status === 'ok' ? jMeta.size : 0
  const bytes = meta.status === 'ok' ? meta.size : null
  const bytesTotal = bytes === null ? null : bytes + journalBytes
  const writeRatio = bytesTotal !== null && lim.writeMaxBytes > 0
    ? Math.round((bytesTotal / lim.writeMaxBytes) * 10000) / 10000
    : null
  return {
    status: meta.status,
    file: messagesFile,
    bytes,
    journalBytes,
    bytesTotal,
    mtimeMs: meta.status === 'ok' ? meta.mtimeMs : null,
    limits: lim,
    writeRatio,
    nearTrim: writeRatio !== null && writeRatio >= CACHE_HEALTH_NEAR_RATIO && writeRatio <= 1,
    overLimit: bytesTotal !== null && bytesTotal > lim.writeMaxBytes,
    consoleReadable: bytesTotal !== null && bytesTotal <= lim.consoleReadMaxBytes,
    tombstone: { status: tomb.status, bytes: tomb.bytes, counts: tomb.counts }
  }
}

// 缓存健康页的条目数（D2-S11/D2-S12）：先 stat，超阈值不整读；否则复用 readMessages 缓存。
function cacheHealthEntryCount (stateDir, messagesFile) {
  const meta = statSafeMeta(path.join(stateDir, messagesFile))
  if (meta.status !== 'ok') return { status: meta.status, count: null, filteredCount: null }
  if (meta.size > CACHE_HEALTH_COUNT_MAX_BYTES) return { status: 'tooLarge', count: null, filteredCount: null }
  return readMessageCount(stateDir, { filename: messagesFile, maxBytes: MESSAGES_MAX_BYTES })
}

// 状态目录文件清单（GET /api/files）：readdir + lstat（Dirent 天然不跟随末级符号链接——
// O_NOFOLLOW 的元数据等价物）。普通文件的元数据同样用 lstat（statSync 会跟随「readdir 与
// stat 之间被替换成符号链接」的竞态，泄露目标元数据；lstat + isFile() 双重判定把该窗口
// 收窄为「条目按 symlink 展示」）。lstat 竞态消失（ENOENT/EACCES）→ 跳过该条：best-effort
// 快照。
function listStateFiles (stateDir, messagesFile) {
  let dirents
  try {
    dirents = fs.readdirSync(stateDir, { withFileTypes: true })
  } catch (e) {
    if (e && e.code === 'ENOENT') return { status: 'missing', total: 0, truncated: false, files: [] }
    return { status: 'ioError', total: 0, truncated: false, files: [] }
  }
  // 提前截断（Sourcery Medium：异常堆积目录逐条 lstat+存储+排序无界）：readdir 是单次
  // 系统调用本身有界，O(n) 同步工作量在逐条 lstat——只对前 FILES_LIST_MAX 个条目做
  // lstat/建对象/排序，其余仅计数。total 仍报目录真实条目数；保留哪一千个按 readdir 序，
  // 纯展示面不承诺「保留哪个」——truncated:true 已如实标注。
  const truncated = dirents.length > FILES_LIST_MAX
  const keptDirents = truncated ? dirents.slice(0, FILES_LIST_MAX) : dirents
  const all = []
  for (const d of keptDirents) {
    if (!d.isFile()) {
      // symlink/dir/other：只报类型不给大小（不跟随、不泄露目标元数据）
      all.push({ name: d.name, kind: d.isSymbolicLink() ? 'symlink' : d.isDirectory() ? 'dir' : 'other', bytes: null, mtimeMs: null, type: 'other' })
      continue
    }
    try {
      // lstat 不跟随：条目在 readdir 与 lstat 之间被换成符号链接时，isFile() 为 false
      // → 按 symlink 异常条目展示，绝不返回目标的 size/mtime。
      const st = fs.lstatSync(path.join(stateDir, d.name), { throwIfNoEntry: false })
      if (!st) continue
      if (!st.isFile()) {
        all.push({ name: d.name, kind: st.isSymbolicLink() ? 'symlink' : 'other', bytes: null, mtimeMs: null, type: 'other' })
        continue
      }
      all.push({ name: d.name, kind: 'file', bytes: st.size, mtimeMs: Math.round(st.mtimeMs), type: classifyStateFile(d.name, messagesFile) })
    } catch (e) { /* 竞态消失：跳过 */ }
  }
  // （提前截断见循环前注释；此处 truncated 已在上方按 dirents.length 判定）。
  const kept = all
  kept.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  // total = readdir 所见条目数（含未 lstat 的被截断条目与竞态消失条目）；files 才是明细。
  return { status: 'ok', total: dirents.length, truncated, files: kept }
}

// 文件用途分类（按序精确匹配/前后缀，无正则）。遵循 F4 教训：精确形状，不用子串包含——
// `xxx.seen.cleanup.lock.json` 是合法缓存文件，`endsWith('.lock')` 不会误吞它（含 .json 后缀）。
function classifyStateFile (name, messagesFile) {
  if (name === messagesFile) return 'cache'
  // P1：判重缓存的增量日志属于「缓存」本体（不是未知文件）
  if (name === messagesFile + JOURNAL_SUFFIX) return 'cache'
  if (name === `${messagesFile}.seen.json`) return 'tombstone'
  // F4 教训：上游 pushUrl 末段恰为 `xxx.seen.cleanup.lock` 时，缓存名 = `xxx.seen.cleanup.lock.json`
  // ——这是**合法缓存文件**，绝不能因为名字含 .lock 被归进 lock（暗示异常）。
  if (name.endsWith('.seen.cleanup.lock.json')) return 'cache'
  if (name === 'console-lastaccept.json') return 'console'
  if (name === CONSOLE_SETTINGS_FILE || name === TWO_FACTOR_FILE) return 'console'
  if (name === 'console-trigger.lock' || name === '.seen.cleanup.lock' ||
    name.endsWith('.lock') || name.endsWith('.takeover') || name.endsWith('.reclaim')) return 'lock'
  if (name.endsWith('.bak')) return 'backup'
  if (name.endsWith('.tmp')) return 'temp'
  if (name === 'report.state' || name === 'channel-health.state' || name === 'alert.state' ||
    name === 'filter.hash' || name.startsWith('re2warn.state.')) return 'state'
  if (name === 'run.log' || name === 'filter-diagnostics.ndjson') return 'log'
  return 'other'
}

// 「已配置」布尔判定（配置视图专用）：值绝不进入响应对象，只允许布尔判定经过这里。
// boolean 原样返回（false 就是未启用）；字符串 trim 后非空才算（空白串=未配置）；
// 其余类型只否定 null/undefined（数字 0 视为「已设置」）。
function configuredFlag (v) {
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') return v.trim().length > 0
  return v != null
}

// 运行配置脱敏视图（GET /api/config）：**显式逐字段白名单**——禁止泛型拷贝
// （Object.keys/JSON.stringify(Config) 会让未来新增的密钥字段自动泄漏，白名单必须逐字段手写，
// 加字段时人工过一遍敏感面）。推送密钥值永不进响应：只经 sendNotify 已导出的
// configuredChannelCount/configuredChannelNames/hasWxPusherConfigured 做布尔/计数判定，
// 值不落任何中间对象。两个 require 都 try/catch 懒加载：加载失败 → loaded:false，
// 端点仍 200（与 sourceDomain 同款，缺 got 的残部署不 500）。
function buildConfigView () {
  let cfg = null
  let configLoaded = false
  try {
    const app = require('../xbk_function_v3')
    if (app && app.Config && typeof app.Config === 'object') { cfg = app.Config; configLoaded = true }
  } catch (e) { /* 残部署降级 */ }
  const pushUrl = configLoaded && cfg.api ? String(cfg.api.pushUrl) : ''
  const dirEffective = runtimeCacheDir()
  // 缓存目录生效值：优先运行侧解析结果，取不到回退原始配置值
  const dirConfigured = configLoaded && cfg.cache ? String(cfg.cache.dir) : ''
  const effDir = dirEffective || dirConfigured
  const view = {
    configLoaded,
    runtime: configLoaded
      ? {
          domain: String(cfg.domain),
          api: { pushUrl, timeout: cfg.api.timeout, retry: cfg.api.retry },
          push: { mode: String(cfg.push.mode), parallelLimit: cfg.push.parallelLimit, titleMax: cfg.push.titleMax, contentMax: cfg.push.contentMax, maxPerRun: cfg.push.maxPerRun },
          timing: { pushInterval: cfg.timing.pushInterval, finalWait: cfg.timing.finalWait },
          cache: { maxSize: cfg.cache.maxSize, dirConfigured, dirEffective: effDir },
          alert: { enabled: configuredFlag(cfg.alert.enabled), intervalMs: cfg.alert.intervalMs },
          report: { enabled: configuredFlag(cfg.report.enabled) },
          channelHealth: { enabled: configuredFlag(cfg.channelHealth.enabled), consecutiveFailures: cfg.channelHealth.consecutiveFailures, intervalMs: cfg.channelHealth.intervalMs },
          diagnostics: { filterLog: { enabled: configuredFlag(cfg.diagnostics.filterLog.enabled), maxDetailsPerRun: cfg.diagnostics.filterLog.maxDetailsPerRun, includePassed: configuredFlag(cfg.diagnostics.filterLog.includePassed) } },
          storage: { minFreeBytes: cfg.storage.minFreeBytes },
          template: { title: String(cfg.template.title), content: String(cfg.template.content) },
          // 过滤规则与关键词也是**显式字段清单**（不用 spread）——与顶层同一白名单纪律：
          // 未来有人往 Config.filter 加敏感字段时，spread 会把它自动带进响应。
          filter: {
            pingbifenlei: String(cfg.filter.pingbifenlei),
            pingbibiaoti: String(cfg.filter.pingbibiaoti),
            zhanxianbiaoti: String(cfg.filter.zhanxianbiaoti),
            pingbibiaotiplus: String(cfg.filter.pingbibiaotiplus),
            pingbineirong: String(cfg.filter.pingbineirong),
            zhanxianneirong: String(cfg.filter.zhanxianneirong),
            pingbineirongplus: String(cfg.filter.pingbineirongplus),
            pingbilouzhu: String(cfg.filter.pingbilouzhu),
            zhanxianlouzhu: String(cfg.filter.zhanxianlouzhu),
            pingbilouzhuplus: String(cfg.filter.pingbilouzhuplus),
            pingbitime: String(cfg.filter.pingbitime)
          },
          keyword: { zkt_gjc: String(cfg.keyword.zkt_gjc) }
        }
      : null,
    pushChannels: buildPushChannelsView(),
    console: {
      env: {
        // 只报「是否设置了」，值绝不入响应（XBK_INTERVAL_MS 等非密钥，但口径从严统一）
        intervalMs: configuredFlag(process.env.XBK_INTERVAL_MS),
        cacheDir: configuredFlag(process.env.XBK_CACHE_DIR),
        dryRun: configuredFlag(process.env.XBK_DRY_RUN)
      }
    }
  }
  return view
}

// 最终保险丝（D2-S13）：递归扫描响应里的键名，任一键名含 token/key/secret/password 且值
// 是非空字符串即视为泄漏形态（白名单结构最深 4 层，深度上限 6 足够且防环）。返回命中的键名，
// 空串表示干净。纯函数（导出给单测：这段防线必须可被执行到，而不是不可达的死代码）。
const SECRET_KEY_RE = /token|key|secret|password|passwd/i
function findSecretLikeField (value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return ''
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k) && typeof v === 'string' && v.length > 0) return k
    if (v && typeof v === 'object') {
      const hit = findSecretLikeField(v, depth + 1)
      if (hit) return hit
    }
  }
  return ''
}

// 推送渠道配置状态：只经 sendNotify 已导出的布尔/计数接口（configuredChannelNames 的
// canonical 名与 perChannel 键一一对应），密钥值全程不离开 sendNotify 模块作用域。
function buildPushChannelsView () {
  const view = { moduleLoaded: false, count: 0, names: [], perChannel: {}, localFilePresent: false }
  try {
    const notify = require('../xbk_sendNotify_slim')
    view.moduleLoaded = true
    const names = notify.configuredChannelNames()
    view.count = typeof notify.configuredChannelCount() === 'number' ? notify.configuredChannelCount() : 0
    view.names = names
    view.perChannel = {
      pushplus: names.includes('pushplus'),
      serverchan: names.includes('server酱'),
      bark: names.includes('bark'),
      wecom: names.includes('企业微信'),
      wxpusher: names.includes('wxpusher'),
      xizhi: names.includes('息知'),
      pushdeer: names.includes('pushdeer'),
      pushme: names.includes('pushme'),
      telegram: names.includes('telegram')
    }
    // wxpusher 只报「已配置」布尔（应用条数内部接口未导出，不伸手进内部结构拿值）
    view.wxpusher = { configured: notify.hasWxPusherConfigured() === true }
  } catch (e) { /* 模块加载失败（如缺 got）：如实 moduleLoaded:false */ }
  // 只报「本地配置文件存在」（existsSync 语义）——sendNotify 对「文件存在但导出格式异常」
  // 会拒绝应用并告警，控制台无法从外部区分，绝不谎报「已加载」（值本身也绝不读取）。
  try {
    view.localFilePresent = fs.existsSync(path.join(__dirname, '..', 'push_config.local.js'))
  } catch (e) { /* existsSync 异常按不存在 */ }
  return view
}

function createConsole ({ token, stateDir, port = 0, host = '127.0.0.1', log = console.log, lockToken, messagesFile = 'push.json', runHistoryDir, sseMaxPending, sseStreamTickMs, lineSearchFetch, lineDetailFetch, watchNotifier, createWorker = createRunWorker } = {}) {
  // Sourcery Missing-assets：资产文件缺失时服务照常启动 → 用户拿到可打开但永远白屏的
  // 控制台（JS 引入失败）。启动闸逐个校验白名单资产可读，缺任何一个 fail-closed 拒启。
  // 启动即做一次一致快照：既校验资产可读（缺失即拒启），也把版本号钉死在进程生命周期内
  // ——避免「首个请求时才读盘、恰好撞上部署替换」的混合版本窗口。
  try {
    loadAssets()
  } catch (e) {
    throw new Error(`控制台前端资产缺失或不可读（仓库不完整？）：${e.message}，拒绝启动（fail-closed）`)
  }
  if (!isValidToken(token)) {
    throw new Error(`XBK_CONSOLE_TOKEN 未设置、短于 ${TOKEN_MIN_LEN} 字符，或含浏览器无法传输的字符（仅允许可见 ASCII，禁 ; , " \\ 与空白），控制台拒绝启动（fail-closed）`)
  }
  // 实例短 id（stateDir 派生）：只用于前端「首屏快照」的 localStorage 命名空间。
  // 不含 token、不可反推路径；同一目录换 token 仍沿用同一命名空间（数据本就同源）。
  const instanceId = crypto.createHash('sha256').update(String(stateDir)).digest('hex').slice(0, 8)
  fs.mkdirSync(stateDir, { recursive: true })
  // 两步验证状态：文件缺失 = 未开启；文件损坏/非法 → 构造时抛错，服务拒启（fail-closed）。
  const twoFactor = loadTwoFactorState(stateDir)
  // 每台浏览器/每个设置流程一个 pending secret；多个标签页各自扫码不会互相顶掉。
  // 只放内存，10 分钟过期；上限 10 个，防止反复点「开启」把进程内存撑大。
  let pendingTwoFactors = new Map()
  // enable 成功后的短时回执：响应丢包时，同一 setupId + 当前验证码可重取一次恢复码。
  let lastEnableResult = null
  // 已被接受的 TOTP 时间步（防同一 6 位码在 ±1 窗口内重复换登录 Cookie）。
  const usedTotpSteps = new Map()
  const prunePendingTwoFactors = (now = Date.now()) => {
    for (const [id, pending] of pendingTwoFactors) {
      if (now - pending.createdAt >= TWO_FACTOR_PENDING_TTL_MS) pendingTwoFactors.delete(id)
    }
    if (lastEnableResult && now - lastEnableResult.createdAt >= TWO_FACTOR_ENABLE_RESULT_TTL_MS) {
      lastEnableResult = null
    }
  }
  const hasPendingTwoFactor = () => {
    prunePendingTwoFactors()
    return pendingTwoFactors.size > 0
  }
  const rememberPendingTwoFactor = (secret, now = Date.now()) => {
    prunePendingTwoFactors(now)
    while (pendingTwoFactors.size >= TWO_FACTOR_PENDING_MAX) {
      const oldest = pendingTwoFactors.keys().next().value
      pendingTwoFactors.delete(oldest)
    }
    const id = crypto.randomBytes(12).toString('hex')
    pendingTwoFactors.set(id, { id, secret, createdAt: now })
    return pendingTwoFactors.get(id)
  }
  const findPendingTwoFactor = (setupId, code) => {
    prunePendingTwoFactors()
    if (setupId) return pendingTwoFactors.get(setupId) || null
    // 兼容旧前端：没有 setupId 时按验证码匹配现有 pending（不覆盖其它标签页的密钥）。
    for (const pending of pendingTwoFactors.values()) {
      if (verifyTotpCode(pending.secret, code)) return pending
    }
    return null
  }
  // 登录失败窗（内存、按来源 IP；进程重启清空）。只用于 2FA 验证码，避免 6 位码被在线穷举。
  const loginFailures = new Map()
  const loginAttemptKey = (req) => clientAddress(req)
  const pruneLoginFailures = (now) => {
    for (const [key, arr] of loginFailures) {
      const kept = arr.filter((t) => now - t < TWO_FACTOR_LOGIN_WINDOW_MS)
      if (kept.length === 0) loginFailures.delete(key)
      else loginFailures.set(key, kept)
    }
    // 大量不同来源 IP 的失败也不能无限积累：Map 插入序即最旧，先丢最旧键。
    while (loginFailures.size > LOGIN_FAILURE_MAX_KEYS) {
      const oldest = loginFailures.keys().next().value
      loginFailures.delete(oldest)
    }
  }
  const loginFailureTimes = (req) => {
    const now = Date.now()
    pruneLoginFailures(now)
    const key = loginAttemptKey(req)
    return loginFailures.get(key) || []
  }
  const loginThrottled = (req) => loginFailureTimes(req).length >= TWO_FACTOR_LOGIN_MAX_FAILS
  const noteLoginFailure = (req) => {
    const key = loginAttemptKey(req)
    const arr = loginFailureTimes(req)
    arr.push(Date.now())
    loginFailures.set(key, arr)
  }
  const clearLoginFailures = (req) => loginFailures.delete(loginAttemptKey(req))
  const consumeTotpStep = (code, now = Date.now()) => {
    for (const [step, expiresAt] of usedTotpSteps) {
      if (expiresAt <= now) usedTotpSteps.delete(step)
    }
    const step = totpStepAt(twoFactor.secret, code, now)
    if (step === null) return null
    if (usedTotpSteps.has(step)) return { replay: true }
    usedTotpSteps.set(step, (step + 2) * TOTP_PERIOD_S * 1000)
    return { step }
  }
  const twoFactorVerified = (req) => {
    if (!twoFactor.enabled) return true
    // Cookie 是否有效由 HMAC 签名判定；不要用「值是否为空」做安全分支
    // （CodeQL js/user-controlled-bypass：用户可控的值不能直接决定放行）。
    return verifyTwoFactorCookie(twoFactorCookieValue(req.headers && req.headers.cookie), twoFactor.secret)
  }
  // 信任设备（v3.374）：判定直接读盘——文件只有几百字节，换来「手改/换进程后立刻生效」；
  // lastUsedAt 的写盘按设备 60s 节流，节流基准就是盘上的 lastUsedAt（进程重启后照样有效，
  // 不需要额外的内存表）。
  const trustedDeviceForRequest = (req, now = Date.now()) => {
    const cookie = deviceCookieValue(req.headers && req.headers.cookie)
    if (cookie === null) return null
    const store = readDeviceStore(stateDir, now)
    const record = trustedDeviceOf(store.devices, cookie, now, twoFactor.enabled)
    if (!record) return null
    if (now - record.lastUsedAt >= DEVICE_TOUCH_MIN_MS) {
      const devices = store.devices.map((item) => (item.id === record.id ? { ...item, lastUsedAt: now } : item))
      writeDeviceStore(stateDir, devices, { corruptText: store.corruptText })
    }
    return record
  }
  const rememberDevice = (req, now = Date.now()) => {
    const store = readDeviceStore(stateDir, now)
    const issued = makeDeviceRecord(req.headers && req.headers['user-agent'], now)
    const devices = appendDeviceRecord(store.devices, issued.record, now)
    if (!writeDeviceStore(stateDir, devices, { corruptText: store.corruptText, readFailed: store.readFailed })) return null
    return issued
  }
  const revokeTrustedDevices = () => {
    const store = readDeviceStore(stateDir)
    return writeDeviceStore(stateDir, [], { corruptText: store.corruptText, readFailed: store.readFailed })
  }
  const trustedDeviceCount = () => readDeviceStore(stateDir).devices.length
  const verifySecondFactor = (code, { persistRecovery = true } = {}) => {
    const totp = consumeTotpStep(code)
    if (totp && totp.replay) return { ok: false, recovery: false, error: 'replay' }
    if (totp) return { ok: true, recovery: false }
    const next = consumeRecoveryCode(twoFactor.recovery, code)
    if (!next) return { ok: false, recovery: false }
    // 关闭 2FA 时先核验、后删文件：这里不能先把恢复码写掉，否则删文件失败会让用户白丢一个码。
    if (persistRecovery) {
      if (!persistTwoFactorState(twoFactor.file, twoFactor.secret, next)) {
        return { ok: false, recovery: true, error: 'write_failed' }
      }
      twoFactor.recovery = next
    }
    return { ok: true, recovery: true, next }
  }
  // 活跃子进程登记（Sourcery High：控制台关闭时子进程要一并终止，否则触发任务
  // 会在控制服务消失后继续抓取/推送）。close 回调里自行从集合摘除。
  const activeChildren = new Set()
  // 运行历史目录（审查 #241 S1）：run.log 的写入方是运行侧 MessageStore.cacheDir，而控制台
  // stateDir 可能因配置/注入与之不同。读取历史、spawn 子进程（决定它把 run.log 写哪）、
  // 停止留痕三处必须同源，否则 Config.cache.dir 漂移时 cron 轮次从历史里消失（无提示）。
  // 运行产物目录：显式 runHistoryDir（测试/嵌入）> 调用方注入的 stateDir。
  // 生产 main 传入的 stateDir 就是 consoleStateDir()（与运行侧 MessageStore.cacheDir 同源），
  // 因此这里不能再优先全局 runtimeCacheDir——嵌入式实例传了隔离 stateDir 时会被绕过，
  // 读状态用 A、跑子进程写 B（Sourcery 注入目录被忽略）。
  const historyDir = () => {
    return runHistoryDir || stateDir
  }
  // ── 常驻运行进程（P3）────────────────────────────────────────────────────
  // 首次要跑一轮时才真正起进程（lazy），控制台空转不占一个 node；每个实例一个 worker。
  // 启动即清理上一代控制台遗留的孤儿：控制台被 SIGKILL 时 worker 收不到 exit，只能靠
  // 下一代按 pid 文件 + /proc cmdline 指纹（防 pid 复用误杀）整组收掉。
  const runWorker = createWorker({ // 测试可注入 spawn 替身（生产恒为 createRunWorker）
    entryFile: ENTRY_SINGLE,
    root: ROOT,
    stateDir,
    env: buildChildEnv(historyDir()),
    log: (message) => log(message)
  })
  runWorker.cleanupOrphans()
  workerByChildren.set(activeChildren, runWorker)
  // 锁归属 token：调用方传入（main 生成，SIGTERM 释放时须双匹配）；未传则随机。
  // 测试可直接传固定值断言锁内容。
  const ownerToken = typeof lockToken === 'string' && lockToken.length > 0 ? lockToken : crypto.randomBytes(12).toString('hex')
  // 关停闸（评审 High：SIGTERM 后 readBody 回调仍可能 acquireLock/startAction）：
  // 置位后 /trigger 一律 503，不认动作。由 main 的 shutdown 回调置位。
  let shuttingDown = false
  const setShuttingDown = () => { shuttingDown = true }
  // 幂等重放窗（Sourcery G_nm + G_4Kf）：受理时按 action 记录首轮
  // lastAccept[action] = { at, runId }。per-action 存储：换动作不会覆盖前一个动作的
  // 重放记录（「先 run 后重试 check 再重试 run」仍被拦）；进程内存语义 = 重启清空，
  // 重启后窗口失效是已知边界（锁与 runs 历史同样在内存，重启后本就没有「上一轮」）。
  // 窗口长度（D2-S16）：旧口径 PROC_TIMEOUT_MS + 2min ≈ 12min —— 首轮早已结束、锁也
  // 释放了，人工重跑仍被当成「重复提交」拦 12 分钟，文案还说「已有任务在运行」（假话）。
  // 防的是「202 响应丢失后的自动重试」，60s 足够覆盖；超窗即视为新的手动触发。
  const REPLAY_WINDOW_MS = 60 * 1000
  const lastAccept = new Map()
  // ── v3.340 通知自检拦截窗：运行期设置（配置页在线改，保存后下一次判定就生效）──────
  // 落盘 <stateDir>/console-settings.json（writeAtomic，0600 原子写）。读盘语义：
  //   缺文件 = 默认 60；损坏 / 字段非法 = 默认 60 + console.error 告警（不阻断启动）。
  // settingsSource 只进读面，让前端如实区分「值来自文件」与「还在用默认值」。
  const settingsPath = path.join(stateDir, CONSOLE_SETTINGS_FILE)
  const runtimeSettings = {
    revision: 0,
    updatedAt: 0,
    notifyTestReplayWindowS: CONSOLE_SETTINGS_DEFAULT_S,
    // v3.342：顶栏「数据截至」是否带年月日（只影响显示，不影响任何判定）。
    syncShowDate: true
  }
  let settingsSource = 'default'
  const loadStoredSettings = () => {
    // openNonBlocking：设置文件被换成 FIFO 时裸 O_RDONLY 会永久阻塞（createConsole 卡在 listen
    // 之前，整个控制台起不来）。与 audit/tombstone 两条读面同口径：非普通文件按 unsafe 回默认。
    const read = readSafeTextResult(settingsPath, CONSOLE_SETTINGS_MAX_BYTES, { openNonBlocking: true })
    if (read.status === 'missing') return
    if (read.status !== 'ok') {
      console.error(`⚠️ 控制台设置读取失败（${read.status}），按默认值运行：notifyTestReplayWindowS=${CONSOLE_SETTINGS_DEFAULT_S}`)
      return
    }
    let raw
    try {
      raw = JSON.parse(read.text)
    } catch (e) {
      console.error(`⚠️ 控制台设置不是合法 JSON，按默认值运行：${e && e.message ? e.message : e}`)
      return
    }
    const valid = raw && typeof raw === 'object' && !Array.isArray(raw) &&
      Number.isInteger(raw.notifyTestReplayWindowS) &&
      raw.notifyTestReplayWindowS >= NOTIFY_REPLAY_MIN_S && raw.notifyTestReplayWindowS <= NOTIFY_REPLAY_MAX_S &&
      // v3.340 的旧文件没有这个字段：允许缺省（按默认 true），但写了就必须是布尔。
      (raw.syncShowDate === undefined || typeof raw.syncShowDate === 'boolean') &&
      // 必须是「安全整数」且留出 +1 余量：超过 MAX_SAFE_INTEGER 时 +1 不再改变数值，
      // 乐观锁会永远放行同一份 revision（Sourcery #303 M2）。
      Number.isSafeInteger(raw.revision) && raw.revision >= 0 && raw.revision < Number.MAX_SAFE_INTEGER &&
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
    if (!valid) {
      console.error(`⚠️ 控制台设置字段非法，按默认值运行：notifyTestReplayWindowS=${CONSOLE_SETTINGS_DEFAULT_S}、syncShowDate=true（${CONSOLE_SETTINGS_FILE}）`)
      return
    }
    runtimeSettings.revision = raw.revision
    runtimeSettings.updatedAt = raw.updatedAt
    runtimeSettings.notifyTestReplayWindowS = raw.notifyTestReplayWindowS
    if (typeof raw.syncShowDate === 'boolean') runtimeSettings.syncShowDate = raw.syncShowDate
    settingsSource = 'file'
  }
  loadStoredSettings()
  // 生效窗（毫秒）：每次判定现取 —— 保存后无需重启，下一次触发就用新值。
  const notifyReplayWindowMs = () => runtimeSettings.notifyTestReplayWindowS * 1000
  // 进程启动时刻（/api/sys 展示「已运行」用）：createConsole 被调用的瞬间。
  const startedAtMs = Date.now()

  // ── 服务器端自动正式运行 ──────────────────────────────────────────────────
  // 调度器常驻控制台进程：不依赖浏览器页面，关页/切后台/锁屏都不影响。
  // 持久化只存 {on, interval}：进程重启后若 on=true 会继续；点「停止」才落盘关闭。
  const autoPath = path.join(stateDir, AUTO_STATE_FILE)
  const auto = {
    on: false,
    interval: AUTO_DEFAULT_S,
    schedule: [],
    updatedAt: 0,
    startedAt: 0,
    nextAt: 0,
    runs: 0,
    fails: 0,
    degraded: false,
    spawnFails: 0,
    busyRuns: 0, // R1：本轮因另一运行持锁跳过的次数（不算成功也不算失败，仅观测）
    lastBusyAt: 0,
    lastError: '',
    lastRunId: null
  }
  try {
    const raw = JSON.parse(fs.readFileSync(autoPath, 'utf8'))
    if (raw && typeof raw === 'object') {
      if (raw.on === true) auto.on = true
      if (raw.interval !== undefined) auto.interval = clampAutoSeconds(raw.interval)
      // 分时段读盘同样校验：坏条目整份丢弃（不让半截规则参与调度），但保留主间隔。
      const loadedSchedule = normalizeAutoSchedule(raw.schedule)
      if (loadedSchedule.ok) auto.schedule = loadedSchedule.value
      else console.error(`⚠️ 自动运行分时段配置无效，已忽略：${loadedSchedule.error}`)
      if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) auto.updatedAt = raw.updatedAt
      // v3.408：降级态与连续失败数一并恢复；只认布尔/非负整数，脏数据按未降级处理。
      if (raw.degraded === true) auto.degraded = true
      if (Number.isInteger(raw.fails) && raw.fails >= 0) auto.fails = raw.fails
    }
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      console.error(`⚠️ 自动运行状态读取失败，按停止处理：${e && e.message ? e.message : e}`)
    }
  }
  let autoTimer = null
  let autoWaitTimer = null
  let autoInFlightId = null

  const autoSnapshot = () => ({
    on: auto.on,
    interval: auto.interval,
    schedule: auto.schedule.map((r) => ({ start: r.start, end: r.end, interval: r.interval })),
    updatedAt: auto.updatedAt,
    startedAt: auto.startedAt,
    nextAt: auto.nextAt,
    runs: auto.runs,
    fails: auto.fails,
    degraded: auto.degraded,
    busyRuns: auto.busyRuns,
    lastBusyAt: auto.lastBusyAt,
    lastError: auto.lastError,
    lastRunId: auto.lastRunId
  })
  const persistAuto = () => {
    // C2-007：改 writeAtomic（tmp + fsync + rename）——裸 writeFileSync 整写在崩溃/ENOSPC
    // 时会在 autoPath 留下半截 JSON，重启读盘把它当「读取失败，按停止处理」，
    // 自动运行开关被静默关掉；原子写只会有「旧文件」或「新文件」两态。
    try {
      auto.updatedAt = Date.now()
      if (writeAtomic(autoPath, JSON.stringify({
        on: auto.on,
        interval: auto.interval,
        schedule: auto.schedule.map((r) => ({ start: r.start, end: r.end, interval: r.interval })),
        // v3.408：降级态必须跨重启保留，否则源站持续故障时重启又要重新撞 12 次才恢复 10 秒重试。
        degraded: auto.degraded === true,
        fails: Number.isInteger(auto.fails) ? auto.fails : 0,
        updatedAt: auto.updatedAt
      }), '自动运行状态')) return true
      console.error('⚠️ 自动运行状态落盘失败（进程内仍生效）')
      return false
    } catch (e) {
      console.error(`⚠️ 自动运行状态落盘失败（进程内仍生效）：${e && e.message ? e.message : e}`)
      return false
    }
  }
  const clearAutoTimer = () => {
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null }
  }
  const disposeAuto = () => {
    clearAutoTimer()
    if (autoWaitTimer) { clearInterval(autoWaitTimer); autoWaitTimer = null }
  }
  function stopAuto (reason = '') {
    clearAutoTimer()
    auto.on = false
    auto.degraded = false
    auto.spawnFails = 0
    auto.nextAt = 0
    auto.lastError = reason
    persistAuto()
  }
  // 下一轮延迟：窗口内用窗口间隔；并在最近一次窗口边界处醒一次，
  // 否则「夜里 600 秒一轮」会跨过窗口结束、把白天也拖成 600 秒。
  function autoDelayMs () {
    const eff = autoIntervalAt(auto.schedule, auto.interval, Date.now())
    const base = eff.interval * 1000
    const delay = eff.untilChangeMs > 0 ? Math.min(base, eff.untilChangeMs) : base
    return Math.max(1000, delay)
  }
  // v3.408：降级态下所有排程入口都必须走 10 秒——活动子进程/锁忙/保存设置/导入备份
  // 这些路径若继续用 autoDelayMs()，会把「10 秒重试」悄悄拖回 5–600 秒。
  function autoNextDelay () {
    return auto.degraded ? AUTO_RETRY_MS : autoDelayMs()
  }
  function scheduleAuto (delayMs) {
    clearAutoTimer()
    if (!auto.on || shuttingDown) return
    auto.nextAt = Date.now() + delayMs
    autoTimer = setTimeout(() => {
      autoTimer = null
      auto.nextAt = 0
      tickAuto()
    }, delayMs)
    if (typeof autoTimer.unref === 'function') autoTimer.unref()
  }
  function tickAuto () {
    if (!auto.on || shuttingDown) return
    // 手动/上一次自动运行还没结束：不叠跑，按间隔再试。
    if (autoInFlightId || activeChildren.size > 0) {
      scheduleAuto(autoNextDelay())
      return
    }
    const now = Date.now()
    const runToken = crypto.randomBytes(12).toString('hex')
    const lockVerdict = acquireLockResult(stateDir, now, runToken)
    if (!lockVerdict.ok) {
      if (!lockVerdict.busy) {
        // 真实文件系统错误（EACCES/ENOSPC/EROFS/ENOTDIR…）：旧实现与「青龙持锁」混为一谈，
        // 静默重排到下一轮、既不计 fails 也不留痕——自动运行看起来在跑，实际从未启动（C2-006）。
        auto.fails += 1
        auto.lastError = `锁获取失败：${lockVerdict.error && lockVerdict.error.message ? lockVerdict.error.message : lockVerdict.error}`
        console.error(`⚠️ 自动运行锁获取失败（stateDir=${stateDir}）：${auto.lastError}`)
        if (auto.fails >= AUTO_MAX_FAILS) stopAuto(`连续 ${AUTO_MAX_FAILS} 次锁获取失败，已停止`)
        else scheduleAuto(autoNextDelay())
        return
      }
      // 青龙/另一控制台实例持锁：不抢跑，也不计失败。
      scheduleAuto(autoNextDelay())
      return
    }
    let record
    try {
      record = startAction('run-auto', now, activeChildren, historyDir(), runToken, stateDir)
    } catch (e) {
      releaseLockFor({ _stateDir: stateDir, _lockToken: runToken })
      auto.fails += 1
      auto.lastError = `启动失败：${e && e.message ? e.message : e}`
      if (auto.fails >= AUTO_MAX_FAILS) stopAuto(`连续 ${AUTO_MAX_FAILS} 次启动失败，已停止`)
      else scheduleAuto(autoNextDelay())
      return
    }
    record._lockAt = now
    autoInFlightId = record.id
    auto.runs += 1
    auto.lastRunId = record.id
    auto.nextAt = 0
    autoWaitTimer = setInterval(() => {
      if (!record.finishedAt) return
      clearInterval(autoWaitTimer)
      autoWaitTimer = null
      if (autoInFlightId !== record.id) return
      autoInFlightId = null
      // 停止/关闭期间完成的轮次不得把状态改回 degraded（stopAuto 已清空，这里再写就是幽灵态）。
      if (!auto.on || shuttingDown) return
      const outcome = autoRunOutcome(record)
      if (outcome === 'busy') {
        // R1 返工 #2：锁竞争跳过（RUN_BUSY）既不是成功也不是源站失败。绝不能走下面的「成功」分支
        // ——那会清 auto.fails、清 degraded 并打印「已恢复」，让连续 busy（青龙长跑占锁）把真实
        // 源站故障状态整个抹掉。这里只单独记 busy 次数，失败计数/降级态原样保留。
        auto.busyRuns = (Number.isInteger(auto.busyRuns) ? auto.busyRuns : 0) + 1
        auto.lastBusyAt = Date.now()
        console.warn(`ℹ️ 自动运行本轮因另一运行持锁跳过（RUN_BUSY，第 ${auto.busyRuns} 次）：不算失败也不算恢复，连续失败 ${auto.fails} 轮 / 降级 ${auto.degraded ? '中' : '否'} 保持不变`)
      } else if (outcome === 'failed') {
        auto.fails += 1
        auto.lastError = `最近一轮失败（exit ${record.exitCode}）`
        // 子进程启动失败（spawn ENOENT/EMFILE）是确定性环境错误，不是源站抖动：
        // 连续 3 次就永久停机，避免每 10 秒无限重试一个根本起不来的进程。
        if (record.spawnError) {
          auto.spawnFails += 1
          if (auto.spawnFails >= AUTO_MAX_SPAWN_FAILS) {
            stopAuto(`连续 ${AUTO_MAX_SPAWN_FAILS} 次子进程启动失败，已停止`)
            return
          }
        } else {
          auto.spawnFails = 0
          if (auto.fails >= AUTO_MAX_FAILS) {
            // v3.408：不再永久停机。源站抖动/短时断网 20 分钟会一直停到人工点开；
            // 改为 10 秒一轮的降级重试，成功一轮自动恢复原间隔（on 保持 true，重启也继续）。
            if (!auto.degraded) {
              console.warn(`⚠️ 连续 ${AUTO_MAX_FAILS} 轮失败，转入 10 秒降级重试：${auto.lastError}`)
              auto.degraded = true
              auto.lastError = `连续 ${auto.fails} 轮失败，10 秒后重试：${auto.lastError}`
              // 只在进入降级这一刻落盘（每轮失败都写会把 console-auto.json 变成高频写；
              // 而重启恢复靠的正是这一刻的持久化）。
              if (!persistAuto()) console.error('⚠️ 降级态落盘失败（进程内仍按 10 秒重试）')
            }
          }
        }
      } else {
        if (auto.degraded) {
          console.log('✅ 自动运行已恢复：源站可用，回到正常间隔')
          auto.degraded = false
          persistAuto()
        }
        auto.fails = 0
        auto.spawnFails = 0
        auto.lastError = ''
      }
      if (auto.on) scheduleAuto(autoNextDelay())
    }, 250)
    if (typeof autoWaitTimer.unref === 'function') autoWaitTimer.unref()
  }
  if (auto.on) {
    auto.startedAt = Date.now()
    scheduleAuto(autoNextDelay())
  }
  // 读取持久化重放记录：返回 { entries, problem }。
  // problem = null：正常，或文件根本不存在（首次启动）。非空字符串：**文件在、但读不出来**
  // （EACCES/EISDIR、JSON 损坏、顶层不是对象、有条目字段非法）。
  // C2-013：旧实现把这几类全折叠成「空窗」且不输出任何东西——重复推送保护无声失效，
  // 运维看不出窗口记录已经丢了（重启后一次自动重试就能再跑一轮真实推送）。
  const readLastAccept = (p) => {
    let text
    try {
      text = fs.readFileSync(p, 'utf8')
    } catch (e) {
      if (e && e.code === 'ENOENT') return { entries: [], problem: null }
      return { entries: [], problem: `读取失败（${e && e.code ? e.code : (e && e.message) || e}）` }
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      return { entries: [], problem: '内容不是合法 JSON' }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { entries: [], problem: '顶层不是对象' }
    }
    const out = []
    let dropped = 0
    for (const [k, v] of Object.entries(parsed)) {
      // runId 形态（v3.299 评审）：数字 0 = pending 帧哨兵；字符串「epoch.seq」= 已 spawn。
      const ridOk = v && typeof v.at === 'number' &&
        (v.runId === 0 || (typeof v.runId === 'string' && /^\d{13,}\.\d{1,10}$/.test(v.runId)))
      if (ridOk) out.push([k, { at: v.at, runId: v.runId }])
      else dropped += 1
    }
    return { entries: out, problem: dropped > 0 ? `${dropped} 条记录字段非法，已忽略` : null }
  }
  // ── v3.300 访问日志（内存环形，蓝图 §3.3）：闭包态，access-log 端点与 finish 钩子共用。
  const accessLog = []
  let unauthorizedCount = 0
  // Sourcery Retries-duplicate x2：lastAccept 只在内存，重启后窗口失效 → 重试穿透再跑一轮。
  // 落盘到 stateDir/console-lastaccept.json（readStatus 同目录），受理时同步写、启动时回读。
  // 写入失败不阻断受理（主链路是单飞锁，落盘只是重放窗的持久化增强）。
  const lastAcceptPath = path.join(stateDir, 'console-lastaccept.json')
  // C2-007：重放窗记录同样走原子写。裸 writeFileSync 整写遇到崩溃/ENOSPC 会在
  // lastAcceptPath 留下半截 JSON，重启后整份记录被当成「损坏 = 空窗」——窗口内的
  // 自动重试就能穿透，重复跑一轮真实推送。writeAtomic 只留旧/新两态。
  const persistLastAccept = () => writeAtomic(lastAcceptPath, JSON.stringify(Object.fromEntries(lastAccept)), '重放窗记录')
  // C2-013：重放窗落在触发热路径上，每个问题只吵一次（逐次告警会把日志刷满）。
  // 文案必须说清后果：按空窗处理 ⇒ 窗口内重试会被当成新触发，可能重复跑一轮真实推送。
  let reportedLastAcceptProblem = ''
  const reportLastAcceptProblem = (problem) => {
    if (!problem || problem === reportedLastAcceptProblem) return
    reportedLastAcceptProblem = problem
    console.error(`⚠️ 重放窗记录（${lastAcceptPath}）不可用：${problem}。本进程按空窗处理——${Math.round(REPLAY_WINDOW_MS / 1000)} 秒窗口内的重试会被当成新触发，可能重复跑一轮真实推送；修复或删除该文件后重启即可恢复。`)
  }
  const persistedLastAccept = readLastAccept(lastAcceptPath)
  reportLastAcceptProblem(persistedLastAccept.problem)
  for (const [k, v] of persistedLastAccept.entries) lastAccept.set(k, v)

  // ── SSE 连接管理（v3.300 3.1）────────────────────────────────────────────
  // 按实例隔离（createConsole 闭包内，非模块级）：测试会创建多个 console 实例，
  // 模块级 Set 会跨实例泄漏连接数（第 9 个 503 误伤）；runs/startAction 模块级是既有
  // 形态，不据此扩散。Set 不进 module.exports，经 createConsole 返回值暴露给测试。
  const sseConnections = new Set()
  // 每连接「应用层待发积压」上限：createConsole 可注入 sseMaxPending（测试注小值用），
  // 未注入/非法值回退默认。命名用 ssePendingLimit 避免与解构参数同名（同名 const 会
  // SyntaxError: Identifier has already been declared）。
  const ssePendingLimit = typeof sseMaxPending === 'number' && sseMaxPending > 0 ? sseMaxPending : SSE_MAX_PENDING
  // 通知流采样间隔：createConsole 可注入（测试用小值把「变化才推」的用例压到毫秒级，
  // 不必每条都等满 2s），未注入/非法值回退生产默认。与 sseMaxPending 同一注入先例。
  const streamTickMs = typeof sseStreamTickMs === 'number' && sseStreamTickMs > 0 ? sseStreamTickMs : SSE_STREAM_TICK_MS

  // 幂等清理：clearInterval + 摘除登记 + res.end()。res 'close'/'error'/积压超限/关停
  // 广播/完结收尾全走这里（蓝图防线 5：close 必清理，防 Set 泄漏）。
  // 正常路径（done/对端关闭/关停广播）end 前先 flush pending——done 帧可能刚被
  // sseWriteFrame 排进队列（背压分支），不 flush 客户端就收不到终结事件（评审 231-M2）；
  // abort=true（积压超限）不 flush：待发积压本就超限，flush 只会继续喂慢客户端，
  // 直接 end + destroy——慢客户端硬断（蓝图「直接断开」），onerror → 整段重拉自愈。
  const sseTeardown = (conn, abort = false) => {
    if (conn.closed) return
    conn.closed = true
    clearInterval(conn.timer)
    sseConnections.delete(conn)
    if (!abort && conn.pending.length > 0) {
      try { conn.res.write(conn.pending) } catch (e) { /* 已断开，end 兜底 */ }
      conn.pending = ''
      conn.pendingBytes = 0
    }
    try { conn.res.end() } catch (e) { /* 已断开 */ }
    if (abort) { try { conn.res.socket && conn.res.socket.destroy() } catch (e) { /* 已断开 */ } }
  }

  // 帧写出唯一出口（背压闸）。Node 语义：res.write() 无论返回值都会把帧入队，
  // 返回 false 只表示「内部缓冲超高水位」——所以只在**已暂停**时入应用层待发队列，
  // 绝不把同一帧既 write 又记 pending（会重复）。
  const sseWriteFrame = (conn, frame) => {
    if (conn.closed) return
    if (conn.paused) {
      conn.pending += frame
      conn.pendingBytes += Buffer.byteLength(frame, 'utf8')
      if (conn.pendingBytes > ssePendingLimit) sseTeardown(conn, true) // 慢客户端硬断
      return
    }
    let ok = false
    try { ok = conn.res.write(frame) } catch (e) { sseTeardown(conn); return }
    if (!ok) conn.paused = true // 帧已入 Node 缓冲，仅暂停后续推送，等 drain
  }

  // drain 回调：待发串一次性交给 Node（无论返回值都已入队），按返回值决定是否保持暂停。
  const sseFlushPending = (conn) => {
    if (conn.closed || conn.pending.length === 0) return
    let ok = false
    try { ok = conn.res.write(conn.pending) } catch (e) { sseTeardown(conn); return }
    conn.pending = ''
    conn.pendingBytes = 0
    conn.paused = !ok
    if (ok) conn.lastPingAt = Date.now()
  }

  // 连接 tick（单一 500ms 定时器，unref；同时承担 15s 心跳——蓝图「心跳定时器 unref +
  // close 时 clearInterval」由本定时器与 sseTeardown 落实）。写循环复查 runs.get(id)
  // 感知淘汰与完结（蓝图口径：非事件驱动，对注入式测试友好——见 §2 D3）。
  // ⚠️ 背压期间的 tick 仍运行，但只把新帧写入 conn.pending（sseWriteFrame 暂停分支），
  // 不直接 write——积压超限断开的判据（SSE_MAX_PENDING）由此才能真实触发（蓝图口径
  // 「记待发，超限断开」：待发必须持续累积，而不是暂停期整帧丢弃）。
  const sseTick = (conn) => {
    if (conn.closed) return
    const record = runs.get(conn.id)
    if (!record) {
      // 20 条上限淘汰（startAction）或进程内丢失 → done + 关流。
      // 背压中未发的待发帧随连接丢弃：客户端 EventSource onerror → 整段重拉自愈（§2 D3）。
      sseWriteFrame(conn, 'event: done\ndata: {}\n\n')
      sseTeardown(conn)
      return
    }
    const plan = ssePlanChunk(conn.cursor, record.output, record.outputTotalLength)
    if (plan) {
      // 重连但游标不可用：即使有增量也必须发整段替换（reset），否则客户端会追加重复。
      const asReset = plan.reset || conn.forceReset === true
      conn.forceReset = false
      // 帧格式：data 单行（JSON.stringify 转义换行/引号，多字节经转义无损传输）；
      // named event reset/done 前端必须 addEventListener（onmessage 不收 named——蓝图红线）。
      // id = 绝对偏移，浏览器断线重连时原样回传（Last-Event-ID），服务端据此只补缺口。
      const frame = asReset
        ? `id: ${plan.cursor}\nevent: reset\ndata: ${JSON.stringify({ full: plan.text })}\n\n`
        : `id: ${plan.cursor}\ndata: ${JSON.stringify(plan.text)}\n\n`
      sseWriteFrame(conn, frame)
      conn.cursor = plan.cursor
    } else if (record.closedAt && !conn.paused) {
      // 完结且增量发完 → done + res.end()（蓝图 done 条件②；①淘汰在上分支）。
      // 用 closedAt 而不是 finishedAt：exit 先到、stdio 还在 drain 时不能发 done，
      // 否则 close 前最后一段输出无处可去（Sourcery SSE 尾段丢失）。
      // !conn.paused 守卫（蕴含 pending 空）：背压未恢复前不发 done——否则帧入 pending
      // 后被 teardown 丢弃，客户端收 RST 而非 done。暂停中则下轮 tick（drain 后）再发。
      sseWriteFrame(conn, 'event: done\ndata: {}\n\n')
      sseTeardown(conn)
      return
    }
    if (Date.now() - conn.lastPingAt >= SSE_HEARTBEAT_MS) {
      sseWriteFrame(conn, ': ping\n\n')
      conn.lastPingAt = Date.now()
    }
  }

  // ── v3.374 全站 SSE 通知（/api/stream）───────────────────────────────────
  // 与上面 /api/runs/stream 的逐帧增量流是两件事：那条推正文，这条只推「变了」这一个
  // 信号。正文仍由前端走既有条件请求拉（ETag/304 命中，响应体为 0 字节），所以这条流
  // 不需要游标、不需要 Last-Event-ID 续传——漏一帧最多让数据晚 60s（安全轮询兜底）。
  // 按实例隔离（createConsole 闭包内，非模块级）：测试会建多个实例，模块级 Set 会跨实例
  // 泄漏连接数（第 21 个 503 误伤）。
  const streamClients = new Set()
  // 共享采样器状态：一个定时器 + 一份上次指纹（不为每个连接各读一次盘）。
  let streamSampler = null
  let streamFingerprintValue = ''
  // 指纹只取四项「便宜且能代表变化」的东西，全程不解析文件内容：
  //   · run.log 的 size+mtimeMs（毫秒级 mtime 覆盖「同长度原地覆盖写」）；
  //   · push.json（判重缓存主存，新推送落盘就是这里变）；
  //   · auto 状态文件（开了/停了自动运行）；
  //   · 运行中 id 集合（子进程起停，runs 是进程内存，不落盘）。
  // 用 statSafeMeta（O_NOFOLLOW + fstat）与其它读面同口径：符号链接/读失败不回落到
  // 「看起来没变」，而是带上 status，状态切换本身也算一次变化。
  const streamFileStamp = (p) => {
    const meta = statSafeMeta(p)
    return `${meta.status}:${meta.size === null ? '' : meta.size}:${meta.mtimeMs === null ? '' : meta.mtimeMs}`
  }
  const streamFingerprint = () => {
    const runningIds = [...runs.values()].filter((r) => !r.finishedAt).map((r) => r.id)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return [
      streamFileStamp(path.join(historyDir(), 'run.log')),
      streamFileStamp(path.join(stateDir, messagesFile)),
      // P1：推送记录现在落在「快照 + journal」两处，只盯 push.json 会让新推送在合并前不触发刷新
      streamFileStamp(journalPathFor(path.join(stateDir, messagesFile))),
      streamFileStamp(autoPath),
      runningIds.join(',')
    ].join('|')
  }
  // 单帧写出：tick 帧与心跳都只有几十字节，不需要 /api/runs/stream 那套应用层积压队列
  // （慢客户端最多让 Node 缓冲这点小帧，真要堵死也是内核缓冲区的问题，不是本流的问题）。
  const streamTeardown = (client) => {
    if (client.closed) return
    client.closed = true
    clearInterval(client.timer)
    streamClients.delete(client)
    try { client.res.end() } catch (e) { /* 已断开 */ }
    // 最后一个连接走掉就停采样：没人听的时候不该继续每 2s 读一次盘。
    if (streamClients.size === 0) stopStreamSampler()
  }
  const streamWrite = (client, frame) => {
    if (client.closed) return false
    try { client.res.write(frame); return true } catch (e) { streamTeardown(client); return false }
  }
  function streamSamplerTick () {
    const next = streamFingerprint()
    if (next === streamFingerprintValue) return // 没变化不刷帧（代理空闲期只留心跳注释）
    streamFingerprintValue = next
    const frame = `event: tick\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`
    for (const client of [...streamClients]) streamWrite(client, frame)
  }
  function startStreamSampler () {
    if (streamSampler !== null) return
    // 建连那一刻的当前值作基线：把「已有状态」当变化会让每次打开页面都白刷一帧。
    streamFingerprintValue = streamFingerprint()
    streamSampler = setInterval(streamSamplerTick, streamTickMs)
    if (typeof streamSampler.unref === 'function') streamSampler.unref() // 不钉事件循环（测试可退出）
  }
  function stopStreamSampler () {
    if (streamSampler === null) return
    clearInterval(streamSampler)
    streamSampler = null
    streamFingerprintValue = ''
  }
  const closeAllStreamClients = () => {
    for (const client of [...streamClients]) streamTeardown(client)
    stopStreamSampler()
  }

  // ── 批次④ 4.1：触发受理序列共享（/trigger 与 POST /api/notify-test）─────────
  // 序列：shuttingDown 入口查 → readBody（统一 aborted 400 / over 413 / 关停竞态兜底）
  //   → 实时读盘合并 lastAccept → 重放窗（notify-test 独立 60s，其余 12min）→ 单飞锁
  //   → pending 帧 → 同步落盘（失败 fail-closed 500 + 释放锁 + 回滚）→ startAction
  //   → 补写真实 runId → 再落盘 → 202。
  // fixedAction 传值时跳过 body 解析（动作已在端点定死，body 仅排水丢弃）；否则 parseAction。
  function acceptAction (req, res, { fixedAction = null } = {}) {
    if (shuttingDown) {
      sendJson(res, 503, { error: '控制台正在关闭，动作未执行' })
      return
    }
    // S9383：promise 必须显式收尾——readBody 以 resolve 收口不会 reject，但仍接 .catch
    // 把意外异常转成 500，不留 floating promise。
    readBody(req)
      .then(({ body, aborted, over }) => {
        // 关停竞态兜底：readBody 期间收到 SIGTERM 时，此刻不能再 acquireLock/startAction
        // （评审 High：关停已清完 activeChildren，新 spawn 会逃过清理并留锁）。
        if (shuttingDown) { sendJson(res, 503, { error: '控制台正在关闭，动作未执行' }); return }
        // Sourcery Medium：请求中断（error 后 resolve）时 body 可能已含 action=run，
        // 客户端却已放弃——绝不能凭残缺请求启动真实推送；超限同理拒绝。
        if (aborted) { sendJson(res, 400, { error: '请求中断，动作未执行' }); return }
        if (over) { sendJson(res, 413, { error: '请求体超限' }); return }
        const action = fixedAction || parseAction(body)
        if (!action) {
          sendJson(res, 400, { error: '未知 action' })
          return
        }
        const now = Date.now()
        // 审查 D2-M1（#225）：ownerToken 不能整个进程复用——前驱运行的 close 迟到时，
        // 会把后继运行的活锁误认成「自己的」并覆写成 released，第三个触发随即接管，
        // 造成两个真实推送并发。每次受理生成独立锁 token；归属判定 pid+token 双匹配。
        const runToken = crypto.randomBytes(12).toString('hex')
        // 幂等重放窗（Sourcery G_nm + G_4Kf）：提交 202 后响应丢失 → 用户重试 →
        // 首轮已结束释放锁 → 重试被当作新触发再跑一轮真实推送。per-action 记录：
        // 同 action 在窗口内的重复提交返回 409 + 首轮 run id（前端把它当「已在跑」
        // 呈现，不再发起新一轮）；换动作不覆盖他动作的记录。
        // Sourcery High Retries-duplicate x2（多进程 stale map / 落盘晚于 spawn）：
        // 受理顺序为「acquireLock → 持锁后实时读盘合并 → 判窗 → 记 pending 帧 → 同步落盘
        // （失败即拒绝）→ startAction → 补写真实 runId → 再落盘」。读盘-判窗-落盘全程
        // 持锁（Sourcery Medium：先读后锁存在 stale map 窗口——另一进程在此间落盘的话
        // 本进程会用陈旧记录放行重复动作），pending 帧（runId=0）本身就能拦截窗口内重试；
        // spawn 前记录已持久化，进程在 spawn 后崩溃也有完整重放记录。
        // 例外：锁被其他动作占着时（acquireLock 失败）先做一次锁外只读判窗——窗口内重试
        // 即使撞上他动作运行中也按「重放拦截」回（带首轮 runId），不降级成裸锁冲突
        // （G_4Kf 用例语义；竞态由锁内二次判窗兜底，锁外这层只是报错形态优化）。
        // v3.340：窗长只算一次——自检取运行期设置（配置页可改，0 = 关闭拦截），
        // 其余动作仍用 REPLAY_WINDOW_MS。replayWindowS 是同一口径的秒数，进 409 响应体
        // 让前端提示「N 秒内无需重复」时不必再写死 60。
        const windowMs = action === 'notify-test' ? notifyReplayWindowMs() : REPLAY_WINDOW_MS
        // 必须从 windowMs 派生（而不是再读一次设置）：否则窗长算错时 409 仍会回带一个
        // 「看起来对」的秒数，把矛盾藏起来（retryAfterS 与 replayWindowS 会自相矛盾）。
        const replayWindowS = Math.round(windowMs / 1000)
        const lockVerdict = acquireLockResult(stateDir, now, runToken)
        if (!lockVerdict.ok && !lockVerdict.busy) {
          // 锁写失败不是「已有任务在运行」：如实报 500，别让运维去等一个永远不存在的任务（C2-006）。
          console.error(`⚠️ 触发锁获取失败（stateDir=${stateDir}）：${lockVerdict.error && lockVerdict.error.message ? lockVerdict.error.message : lockVerdict.error}`)
          sendJson(res, 500, {
            error: '锁文件写入失败，动作未执行（检查 stateDir 权限与磁盘空间）',
            code: 'lock_failed'
          })
          return
        }
        if (!lockVerdict.ok) {
          // readLastAccept 返回 { entries, problem }（不是 Map），用 find 取当前动作记录。
          const persistedPre = readLastAccept(lastAcceptPath)
          reportLastAcceptProblem(persistedPre.problem)
          const prevPrePair = persistedPre.entries.find(([k]) => k === action)
          const prevPre = prevPrePair ? prevPrePair[1] : lastAccept.get(action)
          // 窗口为 0 = 明确关闭拦截；时钟回拨（now < prev.at）时差值变成负数，若照常比较会
          // 把小负数也判成「还在窗内」，用户要等时钟追上来才能再触发——所以两个条件都要显式排除。
          if (prevPre && windowMs > 0 && now >= prevPre.at && now - prevPre.at < windowMs) {
            const rid = prevPre.runId
            const remainS = Math.max(1, Math.ceil((windowMs - (now - prevPre.at)) / 1000))
            sendJson(res, 409, { error: `重复提交已拦截（该动作刚受理过，${remainS} 秒后可重试）`, runId: (typeof rid === 'string' && rid.includes('.')) ? rid : undefined, replayBlocked: true, retryAfterS: remainS, replayWindowS })
            return
          }
          sendJson(res, 409, { error: '已有触发任务在运行（或锁未过期），请稍后再试' })
          return
        }
        const persisted = readLastAccept(lastAcceptPath)
        reportLastAcceptProblem(persisted.problem)
        for (const [k, v] of persisted.entries) {
          if (!lastAccept.has(k) || lastAccept.get(k).at < v.at) lastAccept.set(k, v)
        }
        const prev = lastAccept.get(action)
        // notify-test 窗取自运行期设置（默认 60s，配置页可改 0–3600s）、其余动作 60s
        // （D2-S16：普通动作不再用 12min——那只拦得到人工重跑，拦不到
        // 真正的重复提交；运行中互斥由单飞锁负责）。/trigger 的 action=notify-test 与独立
        // 端点共享同一 lastAccept 键与窗长（有意行为）。run-auto 不接受 HTTP 触发。
        const winMs = windowMs
        if (prev && winMs > 0 && now >= prev.at && now - prev.at < winMs) {
          // runId = epoch.seq 字符串（v3.299 评审）：0 是 pending 帧哨兵（数字），
          // 真实 runId 只在 startAction 之后落盘——用「数字 0」判 pending，其余原样下发。
          const rid = prev.runId
          // D2-N3：这一处此前丢弃 releaseLockFor 的返回值，锁释放失败无人知晓（另两处
          // 同款分支都有响亮告警）。统一成同款文案。
          const replayReleasedOk = releaseLockFor({ _stateDir: stateDir, _lockToken: runToken })
          if (!replayReleasedOk) console.error(`⚠️ 触发锁释放失败（stateDir=${stateDir}，重放拦截分支）：锁将保留到陈旧接管（约 10 分钟），期间触发 409 属预期。`)
          const remainS = Math.max(1, Math.ceil((winMs - (now - prev.at)) / 1000))
          sendJson(res, 409, { error: `重复提交已拦截（该动作刚受理过，${remainS} 秒后可重试）`, runId: (typeof rid === 'string' && rid.includes('.')) ? rid : undefined, replayBlocked: true, retryAfterS: remainS, replayWindowS })
          return
        }
        lastAccept.set(action, { at: now, runId: 0 })
        if (!persistLastAccept()) {
          // 落盘失败 = 无持久重放记录，为满足「重试不得重复推送」必须拒绝受理（Sourcery High）。
          // 此时锁刚拿到、子进程未启动（activeChildren 无登记，close 回调无从释放）——
          // 必须显式释放（Sourcery #225 M3/M4：releaseLockFor 返回 false = 文件系统
          // 同样写不进锁 → 响亮告警给运维排查线索；恢复 pending 前值，失败动作可在
          // 窗口内重试，不再被 409 拦到窗口过期）。
          const releasedOk = releaseLockFor({ _stateDir: stateDir, _lockToken: runToken })
          if (!releasedOk) console.error(`⚠️ 触发锁释放失败（stateDir=${stateDir}）：磁盘/权限异常仍未恢复，锁将保留到陈旧接管（约 10 分钟）。后续触发 409 属预期。`)
          lastAccept.delete(action)
          sendJson(res, 500, { error: '重放记录持久化失败，动作未执行（fail-closed）' })
          return
        }
        let record
        try {
          record = startAction(action, now, activeChildren, historyDir(), runToken, stateDir)
        } catch (e) {
          // startAction 同步抛（spawn 资源极端，Sourcery Medium）：回滚重放帧与锁，
          // 让用户可重试，而不是被卡到陈旧接管。恢复 pending 前值语义同落盘失败分支。
          lastAccept.delete(action)
          // 关键：pending 帧已落盘（runId=0），只删内存会让下一次请求重读旧帧 → 整个
          // 重放窗都 409「重复提交」，但实际没有子进程跑过。这里把删除后的 Map 重新落盘；
          // 落盘失败只能告警（内存已回滚，本进程内可重试，重启后可能重现 409）。
          if (!persistLastAccept()) {
            console.error(`⚠️ ${action} 启动失败后清理重放帧失败`)
          }
          const releasedOk = releaseLockFor({ _stateDir: stateDir, _lockToken: runToken })
          if (!releasedOk) console.error(`⚠️ 触发锁释放失败（stateDir=${stateDir}）：锁将保留到陈旧接管（约 10 分钟）。`)
          console.error(`⚠️ ${action} 启动失败（spawn）：${e && e.message ? e.message : e}`)
          sendJson(res, 500, { error: '动作启动失败，已回滚，可稍后重试' })
          return
        }
        record._lockAt = now
        lastAccept.set(action, { at: now, runId: record.id })
        // 二次落盘失败：pending 帧已持久化（runId=0），重试仍被窗口拦截。
        persistLastAccept()
        sendJson(res, 202, { id: record.id, action, label: record.label })
      })
      .catch((e) => { logCaught('trigger/readBody', e); sendJson(res, 500, { error: '读取请求体失败' }) })
  }

  // ── 过滤规则控制面（规格 §3/§4；计划 §3.3）──────────────────────────────
  // 代码默认层（Config.filter / Config.keyword）只读：惰性 require，取不到时退化为空对象。
  const filterDefaults = () => {
    const deps = runtimeFilterDeps()
    const cfg = deps.config && typeof deps.config === 'object' ? deps.config : {}
    return {
      filter: cfg.filter && typeof cfg.filter === 'object' ? cfg.filter : {},
      keyword: cfg.keyword && typeof cfg.keyword === 'object' ? cfg.keyword : {}
    }
  }

  const loadCurrentFilter = () => {
    const defaults = filterDefaults()
    // 与 App.run 同口径传 deps（手改覆盖文件若含编译不了的规则，GET 必须报 corrupt）；R1-5：控制台读面零写盘，故 persistLastGood:false。
    return FilterStore.loadFilterRules({
      cacheDir: stateDir,
      defaults: defaults.filter,
      keyword: defaults.keyword,
      persistLastGood: false,
      deps: filterValidationDeps(runtimeFilterDeps())
    })
  }

  const sendFilterValidation = (res, errors, code = 'validation_failed') => {
    sendJson(res, 400, {
      ok: false,
      error: 'validation_failed',
      code,
      errors: Array.isArray(errors) ? errors : []
    })
  }

  // 请求体：415/413 在鉴权之后、解析之前；aborted 与解析失败都收敛成 400 validation_failed。
  const readFilterJson = (req) => {
    return readBody(req, FILTER_BODY_MAX_BYTES).then(({ body, over, aborted }) => {
      if (over) return { error: { status: 413, body: { error: 'body_too_large', code: 'body_too_large' } } }
      if (aborted) {
        return { error: { status: 400, body: { error: 'validation_failed', code: 'validation_failed', errors: [{ field: 'body', code: 'aborted', message: '请求体不完整' }] } } }
      }
      if (Buffer.byteLength(body, 'utf8') > FILTER_BODY_MAX_BYTES) {
        return { error: { status: 413, body: { error: 'body_too_large', code: 'body_too_large' } } }
      }
      let value
      try {
        value = JSON.parse(body)
      } catch (e) {
        return { error: { status: 400, body: { error: 'validation_failed', code: 'validation_failed', errors: [{ field: 'body', code: 'invalid_json', message: '请求体不是合法 JSON' }] } } }
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { error: { status: 400, body: { error: 'validation_failed', code: 'validation_failed', errors: [{ field: 'body', code: 'invalid_body', message: '请求体必须是对象' }] } } }
      }
      return { value }
    })
  }

  // 当前已存规则给 TTL 写校验的上下文：损坏时不得把 LKG 当「永久行」或继承其 TTL。
  const filterValidationContext = (loaded) => {
    const corrupt = !loaded || loaded.source === 'corrupt'
    return {
      inheritedTtl: corrupt ? FilterStore.emptyTtl() : loaded.ttl,
      previousTtl: corrupt ? undefined : loaded.ttl,
      previousFilter: corrupt ? {} : loaded.filter
    }
  }

  const validateCandidate = (deps, candidate, context) => {
    const ctx = context && typeof context === 'object' ? context : {}
    const input = { schema: candidate && candidate.schema, filter: candidate && candidate.filter }
    if (candidate && Object.prototype.hasOwnProperty.call(candidate, 'ttl') && candidate.ttl !== undefined) {
      input.ttl = candidate.ttl
    }
    const options = { now: Date.now() }
    if (ctx.inheritedTtl !== undefined) options.inheritedTtl = ctx.inheritedTtl
    if (ctx.previousTtl !== undefined) options.previousTtl = ctx.previousTtl
    if (ctx.previousFilter !== undefined) options.previousFilter = ctx.previousFilter
    if (ctx.trustedTtl === true) options.trustedTtl = true
    return FilterStore.validateFilterRules(input, filterValidationDeps(deps), options)
  }

  const wideConfirmErrors = (wideMatch) => {
    return wideMatch.map((field) => ({
      field,
      code: 'wide_match_confirm_required',
      message: `字段「${field}」是 .* 全命中规则，需 confirmWideMatch:true 二次确认`
    }))
  }

  const respondValidationFailure = (res, result) => {
    if (filterEngineUnavailable(result.errors)) {
      sendJson(res, 503, { error: 'engine_unavailable', code: 'engine_unavailable' })
      return
    }
    sendFilterValidation(res, result.errors)
  }

  // ── 过滤规则草稿（服务器侧兜底）──────────────────────────────────────────
  // 草稿只存 11 个字段的原文，不做正则编译：用户打到一半的 `(` 也要能存下来。
  // 与正式覆盖文件分开：不取过滤锁、不进备份/审计，正式保存成功后才删。
  const filterDraftPaths = () => FilterStore.filterRulesPaths(stateDir)
  const clearFilterDraftFile = () => {
    const paths = filterDraftPaths()
    try {
      fs.unlinkSync(paths.draft)
      return true
    } catch (e) {
      return e && e.code === 'ENOENT'
    }
  }
  const currentFilterRevision = () => {
    const loaded = loadCurrentFilter()
    return loaded.source === 'corrupt' ? 0 : loaded.revision
  }
  const normalizeFilterDraft = (raw) => {
    const errors = []
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errors: [{ field: 'filter', code: 'invalid_filter', message: 'filter 必须是对象' }] }
    }
    let keys
    try { keys = Object.keys(raw) } catch (e) { keys = null }
    if (keys === null) {
      return { ok: false, errors: [{ field: 'filter', code: 'invalid_filter', message: 'filter 不是可枚举对象' }] }
    }
    for (const field of keys) {
      if (!FILTER_DRAFT_FIELD_SET.has(field)) {
        errors.push({ field, code: 'unknown_field', message: `未知字段「${field}」不允许写入草稿` })
      }
    }
    const filter = {}
    for (const field of FilterStore.FILTER_RULE_FIELDS) {
      const value = raw[field]
      if (value === undefined) continue
      if (typeof value !== 'string') {
        errors.push({ field, code: 'not_string', message: `字段「${field}」必须是字符串（当前 ${typeof value}）` })
        continue
      }
      const fieldMaxLen = FilterStore.fieldMaxLenOf(field)
      if (value.length > fieldMaxLen) {
        errors.push({ field, code: 'too_long', limit: fieldMaxLen, actual: value.length, message: `字段「${field}」长度 ${value.length} 超过上限 ${fieldMaxLen}（本机上限 ${fieldMaxLen}、当前 ${value.length}）` })
        continue
      }
      if (hasFilterDraftControlChar(value)) {
        errors.push({ field, code: 'control_char', message: `字段「${field}」含控制字符（仅允许 \\n \\r \\t）` })
        continue
      }
      filter[field] = value
    }
    return errors.length > 0 ? { ok: false, errors } : { ok: true, filter }
  }
  // 有效草稿的唯一判据（GET 读面与 sweep 跳过判定共用）：缺失/超龄/JSON 或形状非法/
  // baseRevision 非法/ttl 非法一律视为「没有有效草稿」——否则被放弃的过期草稿会永远挡住物理清理。
  const readActiveFilterDraft = () => {
    const paths = filterDraftPaths()
    const read = readSafeTextResult(paths.draft, FILTER_BODY_MAX_BYTES, { openNonBlocking: true })
    if (read.status !== 'ok') return null
    let saved
    try { saved = JSON.parse(read.text) } catch (e) { return null }
    const savedAt = saved && Number(saved.savedAt)
    const normalized = saved && normalizeFilterDraft(saved.filter)
    if (!saved || saved.schema !== FILTER_DRAFT_SCHEMA || !Number.isFinite(savedAt) || savedAt <= 0 ||
        !normalized.ok || !Number.isSafeInteger(saved.baseRevision) || saved.baseRevision < 0) {
      return null
    }
    if (Date.now() - savedAt > FILTER_DRAFT_MAX_AGE_MS) return null
    // 草稿可选 ttl：结构不合法视为草稿不可用（与 filter 同口径）；按「当前生效覆盖规则 + 草稿 dirty patch」合并后的草稿规则 reconcile 丢弃悬空记录。
    let draftTtl = null
    if (saved.ttl !== undefined) {
      const ttlCheck = FilterStore.validateTtl(saved.ttl, { forWrite: false })
      if (!ttlCheck.ok) return null
      draftTtl = FilterStore.reconcileTtl(ttlCheck.ttl, FilterStore.mergeFilterDraftPatch(loadCurrentFilter(), normalized.filter))
    }
    return { filter: normalized.filter, baseRevision: saved.baseRevision, savedAt, ttl: draftTtl }
  }
  const handleFilterDraftGet = (req, res) => {
    const revision = currentFilterRevision()
    const draft = readActiveFilterDraft()
    sendJson(res, 200, { ok: true, revision, draft })
  }
  const handleFilterDraftSave = (req, res) => {
    readFilterJson(req).then((parsed) => {
      if (parsed.error) { sendJson(res, parsed.error.status, parsed.error.body); return }
      const body = parsed.value
      // 未带 schema 的旧客户端按 1 处理；显式带其他版本必须拒绝（Sourcery Medium）。
      const schema = body.schema === undefined ? FILTER_DRAFT_SCHEMA : body.schema
      if (schema !== FILTER_DRAFT_SCHEMA) {
        sendFilterValidation(res, [{ field: 'schema', code: 'unsupported_schema', message: `只支持草稿 schema ${FILTER_DRAFT_SCHEMA}` }])
        return
      }
      const baseRevision = body.baseRevision === undefined ? 0 : body.baseRevision
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
        sendFilterValidation(res, [{ field: 'baseRevision', code: 'invalid_revision', message: 'baseRevision 必须是非负整数' }])
        return
      }
      const normalized = normalizeFilterDraft(body.filter)
      if (!normalized.ok) { sendFilterValidation(res, normalized.errors); return }
      // 草稿可选 ttl（形状校验；按「当前生效覆盖规则 + 草稿 dirty patch」合并后的草稿规则 reconcile，不检查写入窗口/永久冲突——草稿不生效）。
      let draftTtl = null
      if (Object.prototype.hasOwnProperty.call(body, 'ttl') && body.ttl !== undefined) {
        const ttlCheck = FilterStore.validateTtl(body.ttl, { forWrite: false })
        if (!ttlCheck.ok) { sendFilterValidation(res, ttlCheck.errors); return }
        draftTtl = FilterStore.reconcileTtl(ttlCheck.ttl, FilterStore.mergeFilterDraftPatch(loadCurrentFilter(), normalized.filter))
      }
      const current = currentFilterRevision()
      if (baseRevision !== current) {
        sendJson(res, 409, {
          ok: false,
          error: 'revision_mismatch',
          code: 'revision_mismatch',
          revision: current
        })
        return
      }
      const paths = filterDraftPaths()
      const payload = {
        schema: FILTER_DRAFT_SCHEMA,
        baseRevision,
        savedAt: Date.now(),
        filter: normalized.filter
      }
      if (draftTtl) payload.ttl = draftTtl
      if (!writeAtomic(paths.draft, JSON.stringify(payload), '过滤规则草稿')) {
        sendJson(res, 500, { ok: false, error: 'write_failed', code: 'write_failed' })
        return
      }
      // 写完再看一眼正式 revision：若期间正式保存已经把草稿删掉并升了版，
      // 这次晚到的草稿不能留——但不能直接按路径删，可能删掉另一台设备刚写的新草稿。
      // 保留文件、由读面按 baseRevision 过滤，下一次合法写入会覆盖它。
      const after = currentFilterRevision()
      if (after !== baseRevision) {
        sendJson(res, 409, {
          ok: false,
          error: 'revision_mismatch',
          code: 'revision_mismatch',
          revision: after
        })
        return
      }
      sendJson(res, 200, { ok: true, revision: baseRevision, savedAt: payload.savedAt, ttl: draftTtl })
    }).catch((e) => {
      logCaught('filter/draft-save', e)
      sendJson(res, 500, { ok: false, error: 'write_failed', code: 'write_failed' })
    })
  }
  const handleFilterDraftDelete = (req, res) => {
    if (!clearFilterDraftFile()) {
      sendJson(res, 500, { ok: false, error: 'write_failed', code: 'write_failed' })
      return
    }
    sendJson(res, 200, { ok: true })
  }

  // ── 数据备份 / 恢复（v3.354）──────────────────────────────────────────────
  // 导出：用户勾选类别，打包成一个 JSON；导入：读取文件里实际存在的类别并恢复，
  // 不再让用户二次勾选。自动运行只写 interval，绝不写 on/off。
  const readBackupFile = (filePath, maxBytes) => readSafeTextResult(filePath, maxBytes, { openNonBlocking: true })
  const backupStamp = () => new Date().toISOString().replace(/[:.]/g, '-')
  const backupPathFor = (dir, name) => path.join(dir, name)
  // 备份里所有「大小」判断都必须按 UTF-8 字节：String.length 会把一个中文/emoji 当 1，
  // 与 readSafeTextResult / writeAtomic 的真实字节上限不一致。
  const backupBytes = (text) => Buffer.byteLength(String(text), 'utf8')
  // `_f` 条目写盘已删正文（toDiskEntry）：只要 id（非空字符串/有限数字）+ url（非空字符串）身份齐全就算合法备份条目，否则整类 messages 被跳过/拒收
  const validBackupMessage = (m) => m && typeof m === 'object' && !Array.isArray(m) && (typeof m.title === 'string' || typeof m.content === 'string' || (m._f === true && ((typeof m.id === 'string' && m.id !== '') || (typeof m.id === 'number' && Number.isFinite(m.id))) && typeof m.url === 'string' && m.url !== ''))
  const countBackupMessages = (items) => items.reduce((n, m) => n + (validBackupMessage(m) && m._f !== true ? 1 : 0), 0)
  const importKeyOf = (req) => {
    const raw = req && req.headers ? req.headers['idempotency-key'] : ''
    if (typeof raw !== 'string') return ''
    const key = raw.trim()
    return key.length >= 8 && key.length <= 200 ? key : ''
  }
  const importResultPath = (key) => path.join(stateDir, 'backup', `import-${sha256Hex(key)}.json`)
  const readImportResult = (key) => {
    const read = readSafeTextResult(importResultPath(key), 64 * 1024, { openNonBlocking: true })
    if (read.status !== 'ok') return null
    try {
      const parsed = JSON.parse(read.text)
      return parsed && typeof parsed === 'object' && parsed.result ? parsed : null
    } catch (e) { return null }
  }
  const writeImportResult = (key, bundleHash, result) => {
    try {
      fs.mkdirSync(path.join(stateDir, 'backup'), { recursive: true })
      return writeAtomic(importResultPath(key), JSON.stringify({ at: Date.now(), bundleHash, result }), '导入幂等记录')
    } catch (e) { return false }
  }
  const copyForImportBackup = (src, dir, name) => {
    try {
      const st = fs.lstatSync(src)
      if (!st.isFile()) return false
      fs.copyFileSync(src, backupPathFor(dir, name))
      return true
    } catch (e) {
      if (e && e.code === 'ENOENT') return false
      throw e
    }
  }
  const handleBackupExport = (req, res) => {
    readBody(req, BODY_BACKUP_EXPORT_MAX_BYTES).then(({ body, over, aborted }) => {
      if (over || aborted) { sendJson(res, over ? 413 : 400, { error: '请求体不完整或超限' }); return }
      let selected = BACKUP_CATEGORIES.slice()
      if (body && body.trim() !== '') {
        let parsed
        try { parsed = JSON.parse(body) } catch (e) { sendJson(res, 400, { error: 'invalid_json' }); return }
        if (!parsed || !Array.isArray(parsed.categories)) { sendJson(res, 400, { error: 'categories 必须是数组' }); return }
        selected = parsed.categories
      }
      if (!selected.every((k) => BACKUP_CATEGORIES.includes(k))) {
        sendJson(res, 400, { error: 'unknown_category' })
        return
      }
      if (selected.length === 0) { sendJson(res, 400, { error: '至少选择一项' }); return }
      const data = {}
      const skipped = []
      if (selected.includes('messages')) {
        // P1：导出必须是「快照 + 未合并 journal」的完整判重集合——只导 push.json 会丢掉最近若干轮
        // 的推送记录（换机恢复后上游重放会重复推送）。
        const raw = readMergedRawMessages(stateDir, { filename: messagesFile, maxBytes: MESSAGES_MAX_BYTES })
        if (raw.status === 'ok') {
          const items = raw.items
          if (!Array.isArray(items) || !items.every(validBackupMessage)) {
            skipped.push({ key: 'messages', reason: 'invalid_messages' })
          } else {
            data.messages = { filename: messagesFile, count: countBackupMessages(items), text: JSON.stringify(items) }
            // 墓碑是判重历史的一部分：不带上它，换一台机器恢复后，上游重放已淘汰的消息会被再推一次。
            // 缺失/超限时不影响主缓存备份，只少这份补充状态。
            const seen = readBackupFile(path.join(stateDir, messagesFile + '.seen.json'), TOMBSTONE_MAX_BYTES)
            if (seen.status === 'ok') {
              try {
                const tomb = JSON.parse(seen.text)
                if (tomb && typeof tomb === 'object' && !Array.isArray(tomb)) data.messages.seenText = seen.text
                else skipped.push({ key: 'messages.seen', reason: 'invalid_tombstones' })
              } catch (e) { skipped.push({ key: 'messages.seen', reason: 'invalid_json' }) }
            } else if (seen.status !== 'missing') {
              skipped.push({ key: 'messages.seen', reason: seen.status })
            }
          }
        } else {
          skipped.push({ key: 'messages', reason: raw.status })
        }
      }
      if (selected.includes('filter')) {
        const paths = FilterStore.filterRulesPaths(stateDir)
        const read = readBackupFile(paths.file, FilterStore.FILTER_LIMITS.readMaxBytes)
        if (read.status === 'ok') {
          let parsed
          try { parsed = JSON.parse(read.text) } catch (e) { parsed = null }
          // 导出时就用导入同一把尺子校验：否则一个半坏规则会跟着整包导出，
          // 导入时又因它整包拒绝，用户看到「备份存在但恢复不了」。
          const valid = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? validateCandidate(runtimeFilterDeps(), parsed, { trustedTtl: true })
            : null
          if (valid && valid.ok) {
            data.filter = { text: read.text }
          } else {
            skipped.push({ key: 'filter', reason: 'invalid_filter' })
          }
        } else {
          skipped.push({ key: 'filter', reason: read.status })
        }
      }
      if (selected.includes('settings')) {
        data.settings = {
          notifyTestReplayWindowS: runtimeSettings.notifyTestReplayWindowS,
          syncShowDate: runtimeSettings.syncShowDate
        }
      }
      if (selected.includes('auto')) {
        // v3.401：备份必须带上分时段窗口，否则恢复后夜间间隔丢失（Sourcery Medium）
        data.auto = {
          interval: auto.interval,
          schedule: auto.schedule.map((r) => ({ start: r.start, end: r.end, interval: r.interval }))
        }
      }
      if (selected.includes('runLog')) {
        const read = readBackupFile(path.join(historyDir(), 'run.log'), BACKUP_RUN_LOG_MAX_BYTES)
        if (read.status === 'ok') data.runLog = { text: read.text }
        else skipped.push({ key: 'runLog', reason: read.status })
      }
      const bundle = {
        kind: BACKUP_KIND,
        schema: BACKUP_SCHEMA,
        exportedAt: new Date().toISOString(),
        appVersion: APP_VERSION,
        data,
        skipped
      }
      const bodyText = JSON.stringify(bundle)
      if (backupBytes(bodyText) > BACKUP_MAX_BYTES) {
        sendJson(res, 413, { error: '导出的备份太大，请减少勾选的类别' })
        return
      }
      const fileName = `xbk-backup-${backupStamp()}.json`
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'X-Backup-Skipped': skipped.map((s) => s.key).join(','),
        'Cache-Control': 'no-store'
      })
      res.end(bodyText)
    }).catch((e) => { logCaught('backup/export', e); sendJson(res, 500, { error: '导出失败' }) })
  }
  const handleBackupImport = (req, res) => {
    readBody(req, BACKUP_MAX_BYTES).then(({ body, over, aborted }) => {
      if (over) { sendJson(res, 413, { error: '备份文件太大', code: 'backup_too_large' }); return }
      if (aborted) { sendJson(res, 400, { error: '备份文件上传不完整', code: 'invalid_body' }); return }
      let bundle
      try { bundle = JSON.parse(body) } catch (e) { sendJson(res, 400, { error: '备份文件不是合法 JSON', code: 'invalid_json' }); return }
      if (!bundle || bundle.kind !== BACKUP_KIND || bundle.schema !== BACKUP_SCHEMA) {
        sendJson(res, 400, { error: '这不是控制台备份文件', code: 'invalid_backup' })
        return
      }
      const data = bundle.data && typeof bundle.data === 'object' && !Array.isArray(bundle.data) ? bundle.data : null
      if (!data) { sendJson(res, 400, { error: '备份文件没有数据', code: 'invalid_backup' }); return }
      const plans = {}
      const errors = []
      if (data.messages !== undefined) {
        const m = data.messages
        if (!m || typeof m.text !== 'string' || backupBytes(m.text) > MESSAGES_MAX_BYTES) {
          errors.push({ field: 'messages', code: 'invalid_messages', message: '推送记录备份格式不正确或过大' })
        } else {
          let items
          try { items = JSON.parse(m.text) } catch (e) { items = null }
          if (!Array.isArray(items) || !items.every(validBackupMessage)) {
            errors.push({ field: 'messages', code: 'invalid_messages', message: '推送记录里有无法显示的条目' })
          } else {
            let seenText
            if (m.seenText !== undefined) {
              if (typeof m.seenText !== 'string' || backupBytes(m.seenText) > TOMBSTONE_MAX_BYTES) {
                errors.push({ field: 'messages', code: 'invalid_tombstones', message: '判重历史备份格式不正确或过大' })
              } else {
                let tomb
                try { tomb = JSON.parse(m.seenText) } catch (e) { tomb = null }
                if (!tomb || typeof tomb !== 'object' || Array.isArray(tomb)) {
                  errors.push({ field: 'messages', code: 'invalid_tombstones', message: '判重历史备份格式不正确' })
                } else {
                  seenText = m.seenText
                }
              }
            }
            if (errors.length === 0) plans.messages = { text: m.text, count: countBackupMessages(items), seenText }
          }
        }
      }
      if (data.filter !== undefined) {
        const f = data.filter
        if (!f || typeof f.text !== 'string' || backupBytes(f.text) > FILTER_BODY_MAX_BYTES) {
          errors.push({ field: 'filter', code: 'invalid_filter', message: '过滤规则备份格式不正确或过大' })
        } else {
          let parsed
          try { parsed = JSON.parse(f.text) } catch (e) { parsed = null }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.filter || typeof parsed.filter !== 'object') {
            errors.push({ field: 'filter', code: 'invalid_filter', message: '过滤规则备份格式不正确' })
          } else {
            // 备份里的 TTL 是旧状态：结构校验即可，不按「新写入」窗口拒绝；过期条目在导入时立即失效。
            const result = validateCandidate(runtimeFilterDeps(), parsed, { trustedTtl: true })
            if (!result.ok) errors.push({ field: 'filter', code: 'invalid_filter', message: result.errors.map((x) => x.message).join('；') })
            else plans.filter = { result, previousText: f.text }
          }
        }
      }
      if (data.settings !== undefined) {
        const s = data.settings
        const win = s && s.notifyTestReplayWindowS
        const date = s && s.syncShowDate
        if (!s || !Number.isInteger(win) || win < NOTIFY_REPLAY_MIN_S || win > NOTIFY_REPLAY_MAX_S ||
            typeof date !== 'boolean') {
          errors.push({ field: 'settings', code: 'invalid_settings', message: '控制台设置备份无效' })
        } else {
          plans.settings = { notifyTestReplayWindowS: win, syncShowDate: date }
        }
      }
      if (data.auto !== undefined) {
        const interval = data.auto && data.auto.interval
        const rawSchedule = data.auto && data.auto.schedule
        if (!Number.isInteger(interval) || interval < AUTO_MIN_S || interval > AUTO_MAX_S) {
          errors.push({ field: 'auto', code: 'invalid_auto', message: '自动运行间隔备份无效' })
        } else {
          let schedule = []
          if (rawSchedule !== undefined) {
            const parsed = normalizeAutoSchedule(rawSchedule)
            if (!parsed.ok) {
              errors.push({ field: 'auto', code: 'invalid_auto_schedule', message: `自动运行分时段备份无效：${parsed.error}` })
            } else {
              schedule = parsed.value
            }
          }
          if (!errors.some((e) => e.field === 'auto')) plans.auto = { interval, schedule }
        }
      }
      if (data.runLog !== undefined) {
        const text = data.runLog && data.runLog.text
        if (typeof text !== 'string' || backupBytes(text) > BACKUP_RUN_LOG_MAX_BYTES) {
          errors.push({ field: 'runLog', code: 'invalid_run_log', message: '运行日志备份无效或过大' })
        } else {
          plans.runLog = { text }
        }
      }
      if (Object.keys(plans).length === 0) {
        sendJson(res, 400, { error: '备份文件里没有可恢复的数据', code: 'empty_backup', errors })
        return
      }
      if (errors.length > 0) {
        sendJson(res, 400, { error: '备份文件里有数据格式不对，未恢复', code: 'backup_validation_failed', errors })
        return
      }
      // 手动重试的幂等键：响应丢失后用户再点一次，不能把期间新产生的推送记录又覆盖回旧备份。
      const importKey = importKeyOf(req)
      // C2-018：摘要直接取**上传的原始字节**，不再 JSON.stringify(bundle) 把整份备份重新序列化
      // 一遍——256MiB 上限下一次导入会因此多出一份等长字符串与整树遍历，纯属把峰值内存翻倍。
      // 口径也更硬：幂等键认的是「同一份文件」（字节相同），不再是「语义等价的 JSON」；
      // 备份里本来就带 exportedAt，两次导出不可能逐字相同，语义归一从未真正生效。
      const bundleHash = sha256Hex(body)
      if (importKey) {
        const prior = readImportResult(importKey)
        if (prior) {
          if (prior.bundleHash !== bundleHash) {
            sendJson(res, 409, { error: '这个导入请求已被另一份备份使用，请重新选择文件', code: 'idempotency_conflict' })
            return
          }
          sendJson(res, 200, prior.result)
          return
        }
      }
      const lockToken = crypto.randomBytes(12).toString('hex')
      const lockVerdict = acquireLockResult(stateDir, Date.now(), lockToken)
      if (!lockVerdict.ok) {
        if (!lockVerdict.busy) {
          // 锁写失败不是「有任务在跑」：导入路径同样必须报真错（C2-006）。
          console.error(`⚠️ 导入锁获取失败（stateDir=${stateDir}）：${lockVerdict.error && lockVerdict.error.message ? lockVerdict.error.message : lockVerdict.error}`)
          sendJson(res, 500, { error: '锁文件写入失败，导入未执行（检查 stateDir 权限与磁盘空间）', code: 'lock_failed' })
          return
        }
        res.setHeader('Retry-After', '1')
        sendJson(res, 409, { error: 'busy', code: 'busy', message: '有任务正在运行，等结束再导入' })
        return
      }
      let filterLock = null
      const backupDir = path.join(stateDir, 'backup', `pre-import-${backupStamp()}-${crypto.randomBytes(3).toString('hex')}`)
      const settingsSnapshot = {
        revision: runtimeSettings.revision,
        updatedAt: runtimeSettings.updatedAt,
        notifyTestReplayWindowS: runtimeSettings.notifyTestReplayWindowS,
        syncShowDate: runtimeSettings.syncShowDate,
        source: settingsSource
      }
      const autoIntervalSnapshot = auto.interval
      const rollbackTargets = []
      const trackBackup = (src, name) => rollbackTargets.push({ src, name })
      const restoreImportBackup = () => {
        let ok = true
        for (const target of rollbackTargets) {
          const saved = path.join(backupDir, target.name)
          try {
            if (fs.existsSync(saved)) {
              // C2-008：回滚本身也在覆盖活文件，必须原子提交。copyFileSync 直接写目标，
              // 中途被 kill / 磁盘满就把 push.json、run.log 截成半截文件——「回滚把数据弄坏」
              // 比不回滚更难查。改走 writeAtomic（tmp + fsync + rename）：要么旧内容、
              // 要么备份内容，不存在中间态。
              const data = fs.readFileSync(saved)
              if (!writeAtomic(target.src, data, `导入回滚 ${target.name}`)) {
                throw new Error('原子写失败')
              }
            } else {
              // 导入前文件不存在：写成功过才需要删；symlink/目录一律不碰，避免误删。
              let st = null
              try { st = fs.lstatSync(target.src) } catch (e) { if (e.code !== 'ENOENT') throw e }
              if (st && st.isFile()) fs.unlinkSync(target.src)
            }
          } catch (e) {
            ok = false
            console.error(`⚠️ 导入回滚失败：${target.src}: ${e && e.message ? e.message : e}`)
          }
        }
        runtimeSettings.revision = settingsSnapshot.revision
        runtimeSettings.updatedAt = settingsSnapshot.updatedAt
        runtimeSettings.notifyTestReplayWindowS = settingsSnapshot.notifyTestReplayWindowS
        runtimeSettings.syncShowDate = settingsSnapshot.syncShowDate
        settingsSource = settingsSnapshot.source
        auto.interval = autoIntervalSnapshot
        return ok
      }
      try {
        const filterPaths = FilterStore.filterRulesPaths(stateDir)
        if (plans.filter && filterAuditAtLimit(filterPaths.audit)) {
          sendJson(res, 507, {
            error: 'audit_full',
            code: 'audit_full',
            errors: [{ field: 'audit', code: 'audit_full', message: '审计文件已达 4 MiB 上限，需人工归档后才能导入过滤规则' }]
          })
          return
        }
        if (plans.filter) {
          filterLock = acquireFilterLock(stateDir)
          if (!filterLock) {
            res.setHeader('Retry-After', '1')
            sendJson(res, 409, { error: 'filter_busy', code: 'filter_busy', message: '过滤规则正在保存，稍后再导入' })
            return
          }
        }
        fs.mkdirSync(backupDir, { recursive: true })
        const runLogPath = path.join(historyDir(), 'run.log')
        const seenPath = path.join(stateDir, messagesFile + '.seen.json')
        // P1：journal 也进备份/回滚目标——导入失败回滚时必须把它一起恢复，否则「快照回滚了、
        // 日志却被清空」= 回滚后丢掉导入前的增量判重记忆。
        const journalPath = journalPathFor(path.join(stateDir, messagesFile))
        const targets = [
          [path.join(stateDir, messagesFile), messagesFile],
          [seenPath, messagesFile + '.seen.json'],
          [journalPath, messagesFile + '.journal.ndjson'],
          [filterPaths.file, 'filter-rules.json'],
          [settingsPath, CONSOLE_SETTINGS_FILE],
          [autoPath, AUTO_STATE_FILE],
          [runLogPath, 'run.log']
        ]
        try {
          for (const [src, name] of targets) {
            copyForImportBackup(src, backupDir, name)
            trackBackup(src, name)
          }
        } catch (e) {
          sendJson(res, 500, { error: 'backup_failed', code: 'backup_failed' })
          return
        }
        const imported = {}
        const abortImport = (field, status, body) => {
          const rolledBack = restoreImportBackup()
          sendJson(res, status, { ...body, field, rolledBack })
        }
        if (plans.messages) {
          if (!writeAtomic(path.join(stateDir, messagesFile), projectMessagesText(plans.messages.text), '推送记录恢复')) { // W5：经 store 写盘投影（旧格式 _f 正文就地瘦掉），解析失败即返回 null 走下面的写失败回滚
            abortImport('messages', 500, { error: 'write_failed', code: 'write_failed' })
            return
          }
          // P1：快照已换新，旧 journal 的 put 回放会把导入前的条目重新掺进来（甚至覆盖导入内容）
          // ⇒ 必须清空。顺序与运行侧一致：先写快照、成功后再清日志（回滚目标里也有它，失败可还原）。
          if (!writeAtomic(journalPath, '', '判重日志重置')) {
            abortImport('messages', 500, { error: 'journal_reset_failed', code: 'journal_reset_failed' })
            return
          }
          // C3-013：备份不含判重历史 → 清掉残留 .seen.json（已入 rollback 备份，响应带 imported.dedupCleared）
          if (plans.messages.seenText !== undefined) {
            if (!writeAtomic(seenPath, plans.messages.seenText, '判重历史恢复')) { abortImport('messages', 500, { error: 'write_failed', code: 'write_failed' }); return }
            imported.dedup = true
          } else {
            // 评审 CR-05：删除残留墓碑失败时必须中止并回滚，不能只按「删掉了吗」一个布尔值判断成功——
            // 旧墓碑仍在会把导入历史里缺失的身份继续判成「已推送」，响应却报导入成功。
            const cleared = removeStaleTombstoneFile(fs, seenPath)
            if (cleared.status === 'failed') {
              console.error(`⚠️ 导入中止：残留判重历史无法删除（${cleared.message}），旧墓碑会继续压制导入历史里缺失的消息：${seenPath}`)
              abortImport('messages', 500, { error: 'dedup_clear_failed', code: 'dedup_clear_failed' })
              return
            }
            if (cleared.status === 'removed') imported.dedupCleared = true
          }
          imported.messages = plans.messages.count
        }
        if (plans.settings) {
          const next = {
            revision: runtimeSettings.revision + 1,
            updatedAt: Date.now(),
            notifyTestReplayWindowS: plans.settings.notifyTestReplayWindowS,
            syncShowDate: plans.settings.syncShowDate
          }
          if (!writeAtomic(settingsPath, JSON.stringify(next), '控制台设置恢复')) {
            abortImport('settings', 500, { error: 'write_failed', code: 'write_failed' })
            return
          }
          runtimeSettings.revision = next.revision
          runtimeSettings.updatedAt = next.updatedAt
          runtimeSettings.notifyTestReplayWindowS = next.notifyTestReplayWindowS
          runtimeSettings.syncShowDate = next.syncShowDate
          settingsSource = 'file'
          imported.settings = true
        }
        if (plans.auto) {
          auto.interval = plans.auto.interval
          auto.schedule = Array.isArray(plans.auto.schedule) ? plans.auto.schedule : []
          if (!persistAuto()) {
            abortImport('auto', 500, { error: 'write_failed', code: 'write_failed' })
            return
          }
          if (auto.on) scheduleAuto(autoNextDelay())
          imported.autoInterval = plans.auto.interval
          imported.autoSchedule = auto.schedule.length
        }
        if (plans.runLog) {
          if (!writeAtomic(runLogPath, plans.runLog.text, '运行日志恢复')) {
            abortImport('runLog', 500, { error: 'write_failed', code: 'write_failed' })
            return
          }
          imported.runLogBytes = Buffer.byteLength(plans.runLog.text, 'utf8')
        }
        // 过滤规则放最后：审计是它的提交点，审计失败时前面几类统一回滚，避免
        // 「文件恢复了一半、审计没记录」的中间态。C2-010：与保存/回滚共用提交链，
        // 但收尾交给 abortImport 的多文件回滚（rollbackOnAuditFailure:false）。
        if (plans.filter) {
          const loaded = loadCurrentFilter()
          const committed = commitFilterOverride({
            paths: filterPaths,
            deps: null,
            defaults: filterDefaults(),
            loaded,
            filterValue: plans.filter.result.value,
            ttlValue: plans.filter.result.ttl,
            action: 'import',
            actorToken: token,
            writeLabel: '过滤规则恢复',
            computeHash: false,
            rollbackOnAuditFailure: false
          })
          if (!committed.ok) {
            abortImport('filter', committed.status, { error: committed.body.error, code: committed.body.code })
            return
          }
          imported.filter = true
          imported.filterRevision = committed.revision
        }
        // 所有文件都成功后才删草稿：中途失败时草稿仍是导入前那份，便于继续编辑。
        if (plans.filter) clearFilterDraftFile()
        if (plans.filter) scheduleFilterTtlSweep()
        // 间隔已成功落盘，再调整待执行的定时器；自动运行开关本身始终不变。
        if (plans.auto && auto.on) scheduleAuto(autoNextDelay())
        const response = {
          ok: true,
          imported,
          backupDir: path.relative(stateDir, backupDir) || backupDir
        }
        if (importKey) writeImportResult(importKey, bundleHash, response)
        sendJson(res, 200, response)
      } finally {
        if (filterLock) releaseFilterLock(filterLock)
        releaseLockFor({ _stateDir: stateDir, _lockToken: lockToken })
      }
    }).catch((e) => { logCaught('backup/import', e); sendJson(res, 500, { error: '导入失败' }) })
  }

  // GET /api/config/filter：读面，沿用全局鉴权（Cookie / Bearer 均可；查询串 token 已不接受）。
  // F4：响应形状搬进 FilterStore.buildFilterGetPayload（纯函数、可直测）：`?view=merged` 只下发
  // 一份规则（override 退化成字段名清单、applied 不含整份 filter），缺省仍是旧形状（兼容外部脚本）。
  // 并对整份响应发 ETag（sendJsonConditional）：规则不变时 5 s 轮询命中 304，不再每拍搬 1 MiB。
  const handleFilterGet = (req, res, url) => {
    const loaded = loadCurrentFilter()
    const serverNow = Date.now()
    const payload = FilterStore.buildFilterGetPayload({
      loaded,
      appliedRead: FilterStore.readAppliedSnapshot(stateDir),
      auditChain: readFilterAuditChain(FilterStore.filterRulesPaths(stateDir).audit),
      limits: FilterStore.filterLimitsReport(stateDir, loaded.filter),
      wideMatch: wideMatchFields(loaded.filter),
      serverNow,
      view: url && typeof url.searchParams.get === 'function' ? url.searchParams.get('view') : ''
    })
    // ttl.serverNow 每拍变化，不进 ETag（否则 304 永不命中）；其余内容仍逐字节参与。
    const tagPayload = { ...payload, ttl: { entries: payload.ttl.entries, serverNow: 0 } }
    sendJsonConditional(req, res, payload, tagPayload)
  }

  // v3.392：保存时回吐「这次到底改了什么」——按字段比对新旧规则行（口径同去重：trim + 小写），
  // 只报新增/删除，不搬整段文本。前端据此显示变更摘要，用户不用自己比对两版列表。
  const RULE_LINE_SPLIT_RE = /<br\s*\/?>|\r\n|\r|\n/
  const indexRuleLines = (value) => {
    const map = new Map()
    for (const line of String(value === undefined || value === null ? '' : value).split(RULE_LINE_SPLIT_RE)) {
      const key = line.trim().toLowerCase()
      if (key !== '' && !map.has(key)) map.set(key, line.trim())
    }
    return map
  }
  const diffFilterFields = (prevOverride, nextFilter) => {
    const out = {}
    const prev = prevOverride && typeof prevOverride === 'object' ? prevOverride : {}
    for (const field of FilterStore.FILTER_RULE_FIELDS) {
      const before = typeof prev[field] === 'string' ? prev[field] : ''
      const after = typeof nextFilter[field] === 'string' ? nextFilter[field] : ''
      if (before === after) continue
      const beforeMap = indexRuleLines(before)
      const afterMap = indexRuleLines(after)
      const added = []
      const removed = []
      for (const [key, text] of afterMap) if (!beforeMap.has(key)) added.push(text)
      for (const [key, text] of beforeMap) if (!afterMap.has(key)) removed.push(text)
      if (added.length === 0 && removed.length === 0) continue
      out[field] = { added, removed }
    }
    return out
  }

  // POST /api/config/filter：保存。鉴权/媒体类型已由调用方处理。
  // 锁内顺序：读当前 → CAS → 损坏确认 → 备份 → 原子写 → 审计 → 释放（全程同步）。
  const handleFilterSave = (req, res, actorToken) => {
    readFilterJson(req).then((parsed) => {
      if (parsed.error) { sendJson(res, parsed.error.status, parsed.error.body); return }
      const body = parsed.value
      const deps = runtimeFilterDeps()
      const defaults = filterDefaults()
      const baseRevision = body.baseRevision === undefined ? 0 : body.baseRevision
      // TTL 写校验要参照当前已存规则（永久行冲突/旧条目豁免/省略 ttl 时继承），故预检前先读一次当前状态。
      const before = loadCurrentFilter()
      let result = validateCandidate(deps, body, filterValidationContext(before))
      if (result.ok && result.wideMatch.length > 0 && body.confirmWideMatch !== true) {
        sendFilterValidation(res, wideConfirmErrors(result.wideMatch))
        return
      }
      if (!result.ok) { respondValidationFailure(res, result); return }
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
        sendFilterValidation(res, [{ field: 'baseRevision', code: 'invalid_revision', message: 'baseRevision 必须是非负整数' }])
        return
      }
      const lock = acquireFilterLock(stateDir)
      if (!lock) {
        // 锁被占：显式 Retry-After（sendJson 只写 Content-Type，先用 setHeader 合并）。
        res.setHeader('Retry-After', '1')
        sendJson(res, 409, { error: 'write_busy', code: 'write_busy' })
        return
      }
      try {
        const paths = FilterStore.filterRulesPaths(stateDir)
        const loaded = loadCurrentFilter()
        // 预检与锁内之间可能被另一保存推进（或手改了 ttl）：状态变了就按锁内当前状态重算一次。
        if (loaded.source !== before.source || loaded.revision !== before.revision ||
            JSON.stringify(FilterStore.ttlEntriesOf(loaded.ttl)) !== JSON.stringify(FilterStore.ttlEntriesOf(before.ttl))) {
          const rechecked = validateCandidate(deps, body, filterValidationContext(loaded))
          if (rechecked.ok && rechecked.wideMatch.length > 0 && body.confirmWideMatch !== true) {
            sendFilterValidation(res, wideConfirmErrors(rechecked.wideMatch))
            return
          }
          if (!rechecked.ok) { respondValidationFailure(res, rechecked); return }
          result = rechecked
        }
        // v3.392：基线是「覆盖文件里的旧规则」，不是代码默认——用户关心的是自己改了什么。
        const diff = diffFilterFields(loaded.override, result.value)
        const corrupt = loaded.source === 'corrupt'
        const curRevision = corrupt ? 0 : loaded.revision
        if (baseRevision !== curRevision) {
          sendJson(res, 409, {
            error: 'revision_mismatch',
            code: 'revision_mismatch',
            revision: curRevision,
            errors: [{ field: 'baseRevision', code: 'revision_mismatch', message: `当前 revision 为 ${curRevision}，请重新加载后再保存` }]
          })
          return
        }
        if (corrupt && body.confirmReplaceCorrupt !== true) {
          sendJson(res, 409, {
            error: 'store_corrupt',
            code: 'store_corrupt',
            errors: [{ field: 'confirmReplaceCorrupt', code: 'store_corrupt', message: '覆盖文件已损坏，需 confirmReplaceCorrupt:true 才能覆盖' }]
          })
          return
        }
        // 审计已满（>4 MiB）时链无法安全续写：先拒绝保存，规则文件一个字节都不动。
        if (filterAuditAtLimit(paths.audit)) {
          sendJson(res, 507, {
            error: 'audit_full',
            code: 'audit_full',
            errors: [{ field: 'audit', code: 'audit_full', message: '审计文件已达 4 MiB 上限，需人工归档 filter-rules.audit.ndjson 后才能继续保存' }]
          })
          return
        }
        // C2-010：备份→原子写→合并生效→审计→失败回滚 统一走 commitFilterOverride。
        const committed = commitFilterOverride({
          paths, deps, defaults, loaded, filterValue: result.value, ttlValue: result.ttl, action: 'save', actorToken
        })
        if (!committed.ok) { sendJson(res, committed.status, committed.body); return }
        // 正式保存成功：没保存的草稿已经失去意义，删掉避免下次误恢复。
        clearFilterDraftFile()
        scheduleFilterTtlSweep()
        sendJson(res, 200, {
          ok: true,
          revision: committed.revision,
          changedFields: committed.changedFields,
          hash: committed.hash,
          // F4：不再回吐整份 filter（1 MiB 预算下等于把刚上传的正文再传一遍；前端只用它修正
          // 「重复行已被收掉」这一件事）——只回去重命中的字段，没去重就一个字节正文都不回。
          dedupedFilter: FilterStore.dedupedFieldsOf(result.value, result.deduped),
          deduped: result.deduped || {},
          diff,
          ttl: { entries: result.ttl.entries, serverNow: Date.now() },
          appliedHint: '下一轮生效'
        })
      } finally {
        releaseFilterLock(lock)
      }
    }).catch((e) => {
      logCaught('filter/save', e)
      sendJson(res, 500, { error: 'write_failed', code: 'write_failed' })
    })
  }

  // POST /api/config/filter/validate：只预检，不取锁、不落盘。
  const handleFilterValidate = (req, res) => {
    readFilterJson(req).then((parsed) => {
      if (parsed.error) { sendJson(res, parsed.error.status, parsed.error.body); return }
      const body = parsed.value
      const deps = runtimeFilterDeps()
      const loaded = loadCurrentFilter()
      const result = validateCandidate(deps, body, filterValidationContext(loaded))
      if (result.ok && result.wideMatch.length > 0 && body.confirmWideMatch !== true) {
        sendFilterValidation(res, wideConfirmErrors(result.wideMatch))
        return
      }
      if (!result.ok) { respondValidationFailure(res, result); return }
      sendJson(res, 200, { ok: true, warnings: [], wideMatch: result.wideMatch })
    }).catch((e) => {
      logCaught('filter/validate', e)
      sendJson(res, 500, { error: 'validate_failed', code: 'validate_failed' })
    })
  }

  // POST /api/config/filter/preview：候选规则对 push.json 中 _f===true 记录试算补推数；直接 readSafeTextResult + JSON.parse（**不能**用 status.readMessages：它会丢弃 _f）。
  const handleFilterPreview = (req, res) => {
    readFilterJson(req).then((parsed) => {
      if (parsed.error) { sendJson(res, parsed.error.status, parsed.error.body); return }
      const body = parsed.value
      const deps = runtimeFilterDeps()
      const defaults = filterDefaults()
      const loaded = loadCurrentFilter()
      const result = validateCandidate(deps, body, filterValidationContext(loaded))
      if (result.ok && result.wideMatch.length > 0 && body.confirmWideMatch !== true) {
        sendFilterValidation(res, wideConfirmErrors(result.wideMatch))
        return
      }
      if (!result.ok) { respondValidationFailure(res, result); return }
      if (!deps.RuleEngine || typeof deps.explainFilter !== 'function') {
        sendJson(res, 503, { error: 'engine_unavailable', code: 'engine_unavailable' })
        return
      }
      const candidate = FilterStore.mergeActiveFilterWithTtl({
        defaults: defaults.filter,
        keyword: defaults.keyword,
        override: result.value,
        ttl: result.ttl,
        now: Date.now()
      }).filter
      let compiled
      try {
        compiled = deps.RuleEngine.compileRules(candidate)
      } catch (e) {
        sendJson(res, 503, { error: 'engine_unavailable', code: 'engine_unavailable' })
        return
      }
      const limitRaw = Number(body.limit)
      const limit = Number.isFinite(limitRaw)
        ? Math.min(FILTER_PREVIEW_SAMPLE_MAX, Math.max(1, Math.floor(limitRaw)))
        : FILTER_PREVIEW_SAMPLE_DEFAULT
      const read = readMergedRawMessages(stateDir, { filename: messagesFile, maxBytes: FILTER_PREVIEW_MAX_BYTES })
      const records = read.status === 'ok' ? read.items : null
      // 读不到缓存（缺失/超限/坏 JSON/非数组）/ 记录已瘦身无正文，都不能显示成「0 条影响」——那是把未知说成
      // 确定：200 + available:false、计数一律 null，前端按 code 选文案。
      const unavailablePreview = (code, extra) => sendJson(res, 200, {
        ok: true,
        available: false,
        code,
        scanned: null,
        capped: false,
        cappedBy: null,
        budgetMs: FilterStore.FILTER_PREVIEW_BUDGET_MS,
        reEvalCount: null,
        atLeast: false,
        limit,
        samples: [],
        cacheStatus: read.status,
        zktApplied: false,
        ...extra
      })
      if (records === null) { unavailablePreview('cache_unavailable'); return }
      // 扫描上限只作用于 _f 记录：capped 必须按 _f 条数判定（缓存总条数与补推估算无关）。
      const fRecords = records.filter((entry) => entry && typeof entry === 'object' && entry._f === true)
      // zkt_gjc 白名单与运行期同源（Config.keyword.zkt_gjc）：标题不匹配白名单的记录即使过了
      // 候选规则也不会补推，必须从估算里排除；拿不到编译能力时按「未应用」如实标注。
      const zktRegex = previewWhitelistRegex(deps, defaults.keyword)
      // F2-2：扫描预算（200 ms / 200 条，先到者）在 store 里实现——console.js 的变异分片只剩个位数
      // 余量，且那段是纯函数（可直接单测 capped/cappedBy/时间预算）。
      const scan = FilterStore.scanPreviewRecords({
        records: fRecords,
        limit,
        maxScan: FILTER_PREVIEW_SCAN_MAX,
        evaluate: (entry) => {
          try { return deps.explainFilter(entry, compiled, candidate) } catch (e) { return null }
        },
        whitelistKeeps: (entry) => previewWhitelistKeeps(entry, zktRegex, deps.RuleEngine && deps.RuleEngine._normalizeReInput)
      })
      // 无正文的 `_f`（写盘已瘦身，见 SYSTEM_CONTRACT）：正文类规则必然不命中 ⇒ 不给确定性数字。
      if (scan.noBody > 0) { unavailablePreview('bodies_unavailable', { noBody: scan.noBody, zktApplied: zktRegex !== null }); return }
      sendJson(res, 200, {
        ok: true,
        available: true,
        scanned: scan.scanned,
        capped: scan.capped,
        cappedBy: scan.cappedBy,
        budgetMs: scan.budgetMs,
        reEvalCount: scan.reEvalCount,
        atLeast: scan.capped,
        limit,
        samples: scan.samples,
        cacheStatus: read.status,
        zktApplied: zktRegex !== null
      })
    }).catch((e) => {
      logCaught('filter/preview', e)
      sendJson(res, 500, { error: 'preview_failed', code: 'preview_failed' })
    })
  }

  // POST /api/config/filter/restore：备份回滚或恢复代码默认——两者都写 revision+1 的覆盖文件。
  // 恢复默认写 `{filter:{}}`（等价于代码默认）而**不再删除文件**：删文件会让 revision 归零、
  // 备份列表消失、陈旧客户端还能拿旧 baseRevision 过 CAS。
  const handleFilterRestore = (req, res, actorToken) => {
    readFilterJson(req).then((parsed) => {
      if (parsed.error) { sendJson(res, parsed.error.status, parsed.error.body); return }
      const body = parsed.value
      if (body.confirm !== true) {
        sendFilterValidation(res, [{ field: 'confirm', code: 'confirm_required', message: '回滚/恢复默认需 confirm:true' }], 'confirm_required')
        return
      }
      const to = body.to
      const toDefault = to === 'default'
      if (!toDefault && (!Number.isSafeInteger(to) || to < 0)) {
        sendFilterValidation(res, [{ field: 'to', code: 'invalid_target', message: "to 必须是非负整数 revision 或 'default'" }])
        return
      }
      // 契约变更：回滚必须带页面加载时的 revision，否则陈旧回滚页会覆盖新版本。
      const baseRevision = body.baseRevision
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
        sendFilterValidation(res, [{ field: 'baseRevision', code: 'invalid_revision', message: 'baseRevision 必须是非负整数（取页面加载时的 revision）' }], 'invalid_revision')
        return
      }
      const deps = runtimeFilterDeps()
      const defaults = filterDefaults()
      const paths = FilterStore.filterRulesPaths(stateDir)
      let restoredFilter = null
      let restoredTtl = FilterStore.emptyTtl()
      if (!toDefault) {
        const read = readSafeTextResult(paths.backupFor(to), FilterStore.FILTER_LIMITS.readMaxBytes, { openNonBlocking: true })
        if (read.status === 'missing') {
          sendJson(res, 404, { error: 'backup_not_found', code: 'backup_not_found' })
          return
        }
        if (read.status !== 'ok') {
          sendJson(res, 500, { error: 'write_failed', code: 'write_failed' })
          return
        }
        const backup = parseFilterFile(read.text)
        if (!backup.ok) {
          sendFilterValidation(res, [{ field: 'to', code: 'invalid_backup', message: `备份文件不可用：${backup.message}` }])
          return
        }
        // 备份是旧状态：TTL 只做结构校验（不按新写入窗口拒绝）；过期条目/行按当前时间立即失效并剔除。
        const result = validateCandidate(deps, backup, { trustedTtl: true })
        if (!result.ok) { respondValidationFailure(res, result); return }
        restoredFilter = result.value
        restoredTtl = result.ttl
      }
      const lock = acquireFilterLock(stateDir)
      if (!lock) {
        res.setHeader('Retry-After', '1')
        sendJson(res, 409, { error: 'write_busy', code: 'write_busy' })
        return
      }
      try {
        const loaded = loadCurrentFilter()
        const curRevision = loaded.source === 'corrupt' ? 0 : loaded.revision
        if (baseRevision !== curRevision) {
          sendJson(res, 409, {
            error: 'revision_mismatch',
            code: 'revision_mismatch',
            revision: curRevision,
            errors: [{ field: 'baseRevision', code: 'revision_mismatch', message: `当前 revision 为 ${curRevision}，请重新加载后再回滚` }]
          })
          return
        }
        if (filterAuditAtLimit(paths.audit)) {
          sendJson(res, 507, {
            error: 'audit_full',
            code: 'audit_full',
            errors: [{ field: 'audit', code: 'audit_full', message: '审计文件已达 4 MiB 上限，需人工归档 filter-rules.audit.ndjson 后才能继续回滚' }]
          })
          return
        }
        // C2-010：与保存/导入共用同一条提交链。
        const committed = commitFilterOverride({
          paths,
          deps,
          defaults,
          loaded,
          filterValue: toDefault ? {} : restoredFilter,
          ttlValue: toDefault ? FilterStore.emptyTtl() : restoredTtl,
          action: toDefault ? 'reset_default' : 'restore',
          actorToken
        })
        if (!committed.ok) { sendJson(res, committed.status, committed.body); return }
        // 回滚/恢复默认也是一次正式写入，草稿随之作废。
        clearFilterDraftFile()
        scheduleFilterTtlSweep()
        const payload = {
          ok: true,
          revision: committed.revision,
          restoredFrom: toDefault ? 'default' : to,
          changedFields: committed.changedFields,
          ttl: { entries: toDefault ? [] : restoredTtl.entries, serverNow: Date.now() }
        }
        if (!toDefault) payload.hash = committed.hash
        sendJson(res, 200, payload)
      } finally {
        releaseFilterLock(lock)
      }
    }).catch((e) => {
      logCaught('filter/restore', e)
      sendJson(res, 500, { error: 'write_failed', code: 'write_failed' })
    })
  }

  // ── 临时屏蔽词（TTL）到期物理清理 sweep ────────────────────────────────
  // 启动 + 定时（最迟 60s 一次；有更近的 nextExpiryMs 就按它醒）。锁内**重读重算**，与保存共用
  // commitFilterOverride（revision+1 / 备份 / 审计 action 'ttl_expire' / 失败回滚）；同刻到期的多条
  // 合并成一次提交；悬空记录只删记录（行本来就不存在）；有未保存草稿 / 锁忙 / 审计满跳过，下一拍重试。
  let filterTtlSweepTimer = null
  let filterTtlSweepRunning = false
  let filterTtlSweepSkipBackoffMs = 0
  const FILTER_TTL_SWEEP_MAX_DELAY_MS = 60 * 1000
  const FILTER_TTL_SWEEP_SKIP_BACKOFF_MIN_MS = 5 * 1000
  const FILTER_TTL_SWEEP_SKIP_BACKOFF_MAX_MS = 60 * 1000
  const FILTER_TTL_SWEEP_ACTOR = 'system'
  // 与 GET /api/config/filter/draft 共用「有效草稿」判据：超龄/损坏/非法 baseRevision/非法 ttl
  // 的草稿不阻塞 sweep（它们本来就不在 UI 里，也不会被恢复）。
  const filterTtlDraftExists = () => readActiveFilterDraft() !== null
  const ttlEntryKeyOf = (entry) => `${entry.field}\u0000${String(entry.line).trim().toLowerCase()}`
  const filterTtlNextExpiry = (entries, now) => {
    let next = 0
    for (const entry of entries) {
      if (entry.expiresAt <= now) continue
      if (next === 0 || entry.expiresAt < next) next = entry.expiresAt
    }
    return next
  }
  const sweepExpiredTtlOnce = () => {
    if (filterTtlSweepRunning) return { ok: true, skipped: 'running' }
    filterTtlSweepRunning = true
    try {
      const paths = FilterStore.filterRulesPaths(stateDir)
      if (filterTtlDraftExists()) return { ok: true, skipped: 'draft' }
      const probe = loadCurrentFilter()
      if (probe.source === 'corrupt') return { ok: true, skipped: 'corrupt' }
      const probeEntries = FilterStore.ttlEntriesOf(probe.ttl)
      if (probeEntries.length === 0) return { ok: true, skipped: 'no_ttl', nextExpiryMs: 0 }
      const probeNow = Date.now()
      const probeExpired = probeEntries.some((e) => e.expiresAt <= probeNow)
      const probeReconciled = FilterStore.reconcileTtl({ schema: FilterStore.FILTER_TTL_SCHEMA, entries: probeEntries }, probe.override)
      if (!probeExpired && probeReconciled.entries.length === probeEntries.length) {
        return { ok: true, skipped: 'none_due', nextExpiryMs: probe.nextExpiryMs }
      }
      const lock = acquireFilterLock(stateDir)
      if (!lock) return { ok: true, skipped: 'lock_busy' }
      try {
        // 等锁期间可能刚写了草稿：拿到锁后再判一次（草稿不取规则锁）。
        if (filterTtlDraftExists()) return { ok: true, skipped: 'draft' }
        const loaded = loadCurrentFilter()
        if (loaded.source === 'corrupt') return { ok: true, skipped: 'corrupt' }
        const now = Date.now()
        const entries = FilterStore.ttlEntriesOf(loaded.ttl)
        if (entries.length === 0) return { ok: true, skipped: 'no_ttl', nextExpiryMs: 0 }
        const override = loaded.override && typeof loaded.override === 'object' ? loaded.override : {}
        const orphanSet = new Set()
        for (const entry of entries) {
          const kept = FilterStore.reconcileTtl({ schema: FilterStore.FILTER_TTL_SCHEMA, entries: [entry] }, override)
          if (kept.entries.length === 0) orphanSet.add(ttlEntryKeyOf(entry))
        }
        const expiredExists = entries.some((e) => e.expiresAt <= now)
        if (!expiredExists && orphanSet.size === 0) {
          return { ok: true, skipped: 'none_due', nextExpiryMs: filterTtlNextExpiry(entries, now) }
        }
        if (filterAuditAtLimit(paths.audit)) return { ok: true, skipped: 'audit_full' }
        const activeKeys = new Set(entries.filter((e) => e.expiresAt > now).map(ttlEntryKeyOf))
        const dropEntries = new Set() // 按条目对象标记删除：同 key 的「到期+未到期」只删到期那条，未到期记录保留
        const lineKeysByField = new Map()
        let expiredCount = 0
        // 合并同刻到期：本次所有到期条目在同一代文件里一起清理（只一次 revision+1 / 备份 / 审计）。
        for (const entry of entries) {
          const key = ttlEntryKeyOf(entry)
          const orphan = orphanSet.has(key)
          const expired = entry.expiresAt <= now
          if (!orphan && !expired) continue
          dropEntries.add(entry)
          if (orphan) continue
          expiredCount += 1
          // 手改造成同词还有未过期记录：保留该行（仍被临时规则管理），只删到期记录。
          if (activeKeys.has(key)) continue
          if (!lineKeysByField.has(entry.field)) lineKeysByField.set(entry.field, new Set())
          lineKeysByField.get(entry.field).add(String(entry.line).trim().toLowerCase())
        }
        const finalEntries = entries.filter((e) => !dropEntries.has(e))
        const nextFilter = {}
        for (const field of FilterStore.FILTER_RULE_FIELDS) {
          if (!Object.prototype.hasOwnProperty.call(override, field)) continue
          const value = override[field]
          if (typeof value !== 'string') continue
          const keySet = lineKeysByField.get(field)
          if (!keySet) { nextFilter[field] = value; continue }
          // 复用 store 的保分隔符剥离：未动行保留原 <br>/CRLF 分隔符（不 split+join('\n') 归一），
          // 否则清理前后 filterForHash 文本漂移、hash 变化（物理清理不得改变 hash）。
          const stripped = FilterStore.stripRuleLinesByKeySet(value, keySet)
          nextFilter[field] = stripped.value
        }
        const committed = commitFilterOverride({
          paths,
          deps: runtimeFilterDeps(),
          defaults: filterDefaults(),
          loaded,
          filterValue: nextFilter,
          ttlValue: { schema: FilterStore.FILTER_TTL_SCHEMA, entries: finalEntries },
          action: 'ttl_expire',
          actorToken: '',
          actor: FILTER_TTL_SWEEP_ACTOR,
          writeLabel: '过滤规则覆盖文件（临时屏蔽词到期清理）',
          computeHash: false
        })
        if (!committed.ok) {
          return { ok: false, skipped: committed.body && committed.body.code ? committed.body.code : 'commit_failed', status: committed.status }
        }
        return {
          ok: true,
          revision: committed.revision,
          expired: expiredCount,
          orphans: orphanSet.size,
          nextExpiryMs: filterTtlNextExpiry(finalEntries, now)
        }
      } finally {
        releaseFilterLock(lock)
      }
    } catch (e) {
      console.error(`⚠️ 临时屏蔽词到期清理异常：${e && e.message ? e.message : e}`)
      return { ok: false, skipped: 'error' }
    } finally {
      filterTtlSweepRunning = false
    }
  }
  // 下一次延迟：sweep 被跳过（草稿/锁忙/审计满/损坏/异常）时按原因退避 ≥5s 起步、指数翻倍、
  // 封顶 60s；正常路径按 nextExpiryMs 临近唤醒（≤60s）。绝不因 expired>0 固定 100ms 自旋。
  const ttlSweepResultDelay = (result) => {
    const skipped = result && result.skipped
    const needBackoff = !result || result.ok === false ||
      (skipped && skipped !== 'none_due' && skipped !== 'no_ttl')
    if (needBackoff) {
      filterTtlSweepSkipBackoffMs = filterTtlSweepSkipBackoffMs > 0
        ? Math.min(FILTER_TTL_SWEEP_SKIP_BACKOFF_MAX_MS, filterTtlSweepSkipBackoffMs * 2)
        : FILTER_TTL_SWEEP_SKIP_BACKOFF_MIN_MS
      return filterTtlSweepSkipBackoffMs
    }
    filterTtlSweepSkipBackoffMs = 0
    const next = result && Number.isFinite(result.nextExpiryMs) ? result.nextExpiryMs : 0
    if (next > 0) {
      return Math.min(FILTER_TTL_SWEEP_MAX_DELAY_MS, Math.max(100, next - Date.now() + 50))
    }
    return FILTER_TTL_SWEEP_MAX_DELAY_MS
  }
  const scheduleFilterTtlSweep = (options) => {
    if (filterTtlSweepTimer) { clearTimeout(filterTtlSweepTimer); filterTtlSweepTimer = null }
    if (shuttingDown) return 0
    const opts = options && typeof options === 'object' ? options : {}
    let delay
    if (opts.sweepResult) {
      // 定时器回调已拿到本轮 sweep 结果：直接据此排下一拍，不再额外读盘+深校验一遍。
      delay = ttlSweepResultDelay(opts.sweepResult)
    } else {
      let due = false
      let next = 0
      try {
        const loaded = loadCurrentFilter()
        const expired = loaded.ttlStats && Number.isFinite(loaded.ttlStats.expired) ? loaded.ttlStats.expired : 0
        if (expired > 0) due = true
        else if (Number.isFinite(loaded.nextExpiryMs) && loaded.nextExpiryMs > 0) next = loaded.nextExpiryMs
      } catch (e) { next = 0 }
      if (due) {
        delay = Math.max(FILTER_TTL_SWEEP_SKIP_BACKOFF_MIN_MS, filterTtlSweepSkipBackoffMs)
      } else {
        delay = next > 0
          ? Math.min(FILTER_TTL_SWEEP_MAX_DELAY_MS, Math.max(100, next - Date.now() + 50))
          : FILTER_TTL_SWEEP_MAX_DELAY_MS
      }
    }
    filterTtlSweepTimer = setTimeout(() => {
      filterTtlSweepTimer = null
      const result = sweepExpiredTtlOnce()
      scheduleFilterTtlSweep({ sweepResult: result })
    }, delay)
    if (typeof filterTtlSweepTimer.unref === 'function') filterTtlSweepTimer.unref()
    return delay
  }

  // 写端点入口：Bearer-only 闸 → 媒体类型 → 按固定路径分派。
  const handleFilterWrite = (req, res, url) => {
    const verdict = writeAuthVerdict(req, url.searchParams, token)
    if (!verdict.ok) { sendJson(res, verdict.status, verdict.body); return }
    if (!filterMediaAllowed(req)) {
      sendJson(res, 415, { error: 'unsupported_media_type', code: 'unsupported_media_type' })
      return
    }
    if (url.pathname === '/api/config/filter/validate') { handleFilterValidate(req, res); return }
    if (url.pathname === '/api/config/filter/preview') { handleFilterPreview(req, res); return }
    if (url.pathname === '/api/config/filter/restore') { handleFilterRestore(req, res, verdict.actorToken); return }
    if (url.pathname === '/api/config/filter/draft') { handleFilterDraftSave(req, res); return }
    handleFilterSave(req, res, verdict.actorToken)
  }

  // ── v3.370 线报全站搜索（只读代理 + 关注词）──────────────────────────────
  // 上游是第三方站点（线报酷 /search.php）：固定 host、只带 q/page 两个参数，
  // 超时 8s、响应 4MiB 封顶；同词同页 60s 内复用结果，避免反复刷新打爆对方。
  // 解析失败不抛错（返回 0 条），网络失败按 upstream_error 如实下发（不伪装成「没有结果」）。
  const lineSearchCache = new Map()
  const searchFetch = typeof lineSearchFetch === 'function' ? lineSearchFetch : globalThis.fetch
  // 详情页抓取独立出口：不复用 searchFetch（否则测试里注入了搜索桩就会把详情页也喂给那个桩，
  // 真实网络路径永远跑不到）。测试要显式注入 lineDetailFetch。
  const detailFetch = typeof lineDetailFetch === 'function' ? lineDetailFetch : globalThis.fetch

  // 取上游某一页（1..5），解析成 { status, items, pages, ... }；同词同页 60s 缓存。
  // 失败返回 { ok:false, error }，由调用方决定怎么下发——不在这里写 res（定时监控也要复用）。
  // 同一 key 的并发请求合并成一次上游请求：避免慢请求晚到后把新结果盖回旧数据。
  const lineSearchInflight = new Map()
  const fetchLineSearchPage = async (q, upPage) => {
    const key = `${q}\n${upPage}`
    const now = Date.now()
    const hit = lineSearchCache.get(key)
    if (hit && now - hit.at < LINE_SEARCH_CACHE_TTL_MS) {
      return { ok: true, value: { ...hit.value, cached: true } }
    }
    const running = lineSearchInflight.get(key)
    if (running) return running
    const task = (async () => {
      const baseUrl = sourceDomain()
      if (typeof searchFetch !== 'function') {
        return { ok: false, error: '当前 Node 不支持 fetch，无法访问线报酷' }
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), LINE_SEARCH_TIMEOUT_MS)
      let upstream
      try {
        upstream = await searchFetch(`${baseUrl}/search.php?q=${encodeURIComponent(q)}&page=${upPage}`, {
          signal: controller.signal,
          redirect: 'manual', // 固定 host：上游 3xx 一律中止，避免被重定向到内网/其它站点
          headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'xbk-console/1' }
        })
      } catch (e) {
        clearTimeout(timer)
        return {
          ok: false,
          error: controller.signal.aborted ? '线报酷响应超时（8s），稍后再试' : '线报酷连接失败，稍后再试'
        }
      }
      if (upstream && upstream.status >= 300 && upstream.status < 400) {
        clearTimeout(timer)
        return { ok: false, error: '线报酷返回重定向，已中止' }
      }
      if (!upstream || !upstream.ok) {
        clearTimeout(timer)
        return { ok: false, error: `线报酷返回 HTTP ${upstream ? upstream.status : '—'}` }
      }
      // 8s 计时器读到响应体结束才停：上游先回头再慢慢吐 body 也不能拖住控制台。
      // 有流就边读边计字节，超过 4 MiB 立刻取消，不把超大响应整段缓冲进内存（C2-011 共用实现）。
      const read = await readUpstreamTextCapped(upstream, LINE_SEARCH_MAX_BYTES)
      clearTimeout(timer)
      if (!read.ok) {
        return {
          ok: false,
          error: read.code === 'too_large'
            ? '线报酷返回内容过大，已放弃解析'
            : (controller.signal.aborted ? '线报酷响应超时（8s），稍后再试' : '线报酷响应读取失败，稍后再试')
        }
      }
      const text = read.text
      const parsed = parseLineSearchHtml(text, baseUrl)
      if (!parsed.matched) {
        // 结构对不上 ≠ 没有结果：如实报错，别让调用方以为这个搜索词真的 0 条。
        return { ok: false, error: '线报酷页面结构变了，暂时无法解析（不是没有结果）' }
      }
      const value = {
        status: 'ok',
        q,
        upstreamPage: upPage,
        pages: parsed.pages,
        count: parsed.items.length,
        items: parsed.items,
        baseUrl
      }
      if (lineSearchCache.size >= LINE_SEARCH_CACHE_MAX) {
        const oldest = lineSearchCache.keys().next().value
        lineSearchCache.delete(oldest)
      }
      lineSearchCache.set(key, { at: now, value })
      return { ok: true, value }
    })()
    lineSearchInflight.set(key, task)
    try {
      return await task
    } finally {
      lineSearchInflight.delete(key)
    }
  }

  // 取某条线报的详情页正文（关注词推送用）。与搜索页同一套上游约束：固定 host（sourceDomain）、
  // 路径白名单（/<段>/<数字>.html）、不跟 3xx、8s、4 MiB。失败一律返回 { ok:false }，由调用方退回纯文本。
  const fetchLineDetail = async (rawUrl) => {
    if (typeof detailFetch !== 'function') return { ok: false, error: '当前 Node 不支持 fetch' }
    let target
    try {
      target = new URL(String(rawUrl || ''))
    } catch (e) {
      return { ok: false, error: '详情页地址非法' }
    }
    let base
    try {
      base = new URL(sourceDomain())
    } catch (e) {
      return { ok: false, error: '线报酷域名配置非法' }
    }
    // 只认本域 + 白名单路径：地址来自上游列表，不能让它在控制台进程里随手打内网/其它站点。
    if (target.origin !== base.origin) return { ok: false, error: '详情页不在线报酷域名内' }
    if (target.username !== '' || target.password !== '' || target.search !== '' || target.hash !== '') {
      return { ok: false, error: '详情页地址带多余成分' }
    }
    if (!LINE_DETAIL_PATH_RE.test(target.pathname)) return { ok: false, error: '详情页路径不在白名单' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), LINE_DETAIL_TIMEOUT_MS)
    try {
      const upstream = await detailFetch(target.href, {
        signal: controller.signal,
        redirect: 'manual', // 固定 host：上游 3xx 一律中止
        headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'xbk-console/1' }
      })
      if (upstream && upstream.status >= 300 && upstream.status < 400) return { ok: false, error: '线报酷返回重定向，已中止' }
      if (!upstream || !upstream.ok) return { ok: false, error: `线报酷返回 HTTP ${upstream ? upstream.status : '—'}` }
      // 与搜索页共用同一套「流式计数 + 非流回退」（C2-011）：上限/取消/超限文案只维护一处。
      const read = await readUpstreamTextCapped(upstream, LINE_DETAIL_MAX_BYTES)
      if (!read.ok) {
        return {
          ok: false,
          error: read.code === 'too_large'
            ? '线报酷返回内容过大，已放弃解析'
            : (controller.signal.aborted ? '线报酷响应超时（8s）' : '线报酷连接失败')
        }
      }
      const contentHtml = extractArticleHtml(read.text)
      if (contentHtml === '') return { ok: false, error: '线报酷详情页结构变了（找不到正文）' }
      return { ok: true, value: { contentHtml } }
    } catch (e) {
      return { ok: false, error: controller.signal.aborted ? '线报酷响应超时（8s）' : '线报酷连接失败' }
    } finally {
      clearTimeout(timer)
    }
  }

  // 搜索页：page 是「第几页（每页 limit 条）」，不是上游页码；跨 100 条边界时取两页拼。
  const handleLineSearch = async (req, res, url) => {
    const q = clampLineQuery(url.searchParams.get('q'))
    res.setHeader('Cache-Control', 'no-store')
    if (q === '') { sendJson(res, 400, { status: 'error', error: '搜索词不能为空' }); return }
    let limit = Number(url.searchParams.get('limit'))
    if (!Number.isSafeInteger(limit) || limit < 1) limit = LINE_WATCH_DEFAULT_LIMIT
    if (limit > LINE_WATCH_LIMIT_MAX) limit = LINE_WATCH_LIMIT_MAX
    let page = Number(url.searchParams.get('page'))
    if (!Number.isSafeInteger(page) || page < 1) page = 1
    if (page > LINE_SEARCH_UI_PAGE_MAX) page = LINE_SEARCH_UI_PAGE_MAX
    const offset = (page - 1) * limit
    const upstreamMax = LINE_SEARCH_PAGE_SIZE * LINE_SEARCH_UPSTREAM_PAGE_MAX
    const empty = (pages, estimated = false) => sendJson(res, 200, {
      status: 'ok', q, page, limit, pages, count: 0, items: [], cached: false, pagesEstimated: estimated
    })
    if (offset >= upstreamMax) { empty(Math.ceil(upstreamMax / limit), true); return }

    const startUp = Math.floor(offset / LINE_SEARCH_PAGE_SIZE) + 1
    const first = await fetchLineSearchPage(q, startUp)
    if (!first.ok) {
      sendJson(res, 200, { status: 'upstream_error', q, page, limit, error: first.error })
      return
    }
    const upstreamPages = first.value.pages
    const sliceStart = offset - (startUp - 1) * LINE_SEARCH_PAGE_SIZE

    // 请求页超出上游总页数：取末页真实条数算出总条数，返回空页（不再请求不存在的页）。
    if (startUp > upstreamPages) {
      let total = upstreamPages === 1 ? first.value.items.length : upstreamPages * LINE_SEARCH_PAGE_SIZE
      let estimated = upstreamPages > 1
      if (upstreamPages > 1) {
        const last = await fetchLineSearchPage(q, upstreamPages)
        if (last.ok) {
          total = (upstreamPages - 1) * LINE_SEARCH_PAGE_SIZE + last.value.items.length
          estimated = false
        }
      }
      empty(Math.max(1, Math.ceil(total / limit)), estimated)
      return
    }

    // endUp 以「本次展示页真正需要的条数」为准，再被上游总页数封顶：
    // limit 很大时不会去请求不存在的下一页，已取到的有效结果也不会因越界请求失败而丢掉。
    const endUp = Math.min(
      upstreamPages,
      startUp + Math.floor((sliceStart + limit - 1) / LINE_SEARCH_PAGE_SIZE)
    )
    const fetched = [first.value]
    for (let upPage = startUp + 1; upPage <= endUp; upPage += 1) {
      const r = await fetchLineSearchPage(q, upPage)
      if (!r.ok) {
        sendJson(res, 200, { status: 'upstream_error', q, page, limit, error: r.error })
        return
      }
      fetched.push(r.value)
    }

    // 上游最后一页通常不满 100 条：取它的条数才能算出准确总页数；
    // 取不到时按满页估算，但用 pagesEstimated 明确告诉前端「页数是估的」。
    let total = upstreamPages * LINE_SEARCH_PAGE_SIZE
    let pagesEstimated = false
    if (upstreamPages === 1) {
      total = first.value.items.length
    } else {
      let last = fetched.find((v) => v.upstreamPage === upstreamPages)
      if (!last) {
        const r = await fetchLineSearchPage(q, upstreamPages)
        if (r.ok) last = r.value
        else pagesEstimated = true
      }
      if (last) total = (upstreamPages - 1) * LINE_SEARCH_PAGE_SIZE + last.items.length
    }
    const pages = Math.max(1, Math.ceil(total / limit))
    if (offset >= total) { empty(pages, pagesEstimated); return }
    const all = fetched.flatMap((v) => v.items)
    const items = all.slice(sliceStart, sliceStart + limit)
    sendJson(res, 200, {
      status: 'ok',
      q,
      page,
      limit,
      pages,
      count: items.length,
      items,
      cached: fetched.every((v) => v.cached === true),
      pagesEstimated
    })
  }

  // 关注词：GET 读（缺文件=空）；POST 增/删/标记已读（Bearer-only，与其它写面同规）。
  const handleLineWatchWrite = (req, res, url) => {
    const verdict = writeAuthVerdict(req, url.searchParams, token)
    if (!verdict.ok) { sendJson(res, verdict.status, verdict.body); return }
    if (!filterMediaAllowed(req)) {
      sendJson(res, 415, { error: 'unsupported_media_type', code: 'unsupported_media_type' })
      return
    }
    readJsonObjectBody(req)
      .then((read) => {
        if (!read.ok) { sendJson(res, read.status, read.body); return }
        const payload = read.payload
        const action = payload.action
        let state = readWatchState(stateDir)
        if (state.status === 'invalid') {
          // 内容确定损坏（JSON/schema 读不出）：用户的显式写操作按空状态重建，
          // 否则 UI 会永远卡在「损坏」且无法通过「关注」恢复。
          state = {
            status: 'ok',
            words: [],
            limit: LINE_WATCH_DEFAULT_LIMIT,
            intervalMin: LINE_WATCH_DEFAULT_INTERVAL_MIN,
            enabled: false,
            lastCheckAt: 0
          }
        } else if (state.status !== 'ok') {
          // 权限/IO/文件被替换等暂时性读失败：fail-closed，绝不用空状态覆盖原文件。
          sendJson(res, 503, { error: `关注词文件暂时读不了（${state.status}），本次未写入，稍后再试` })
          return
        }
        let words = state.words
        if (action === 'add') {
          const q = normalizeWatchWord(payload.q)
          if (q === '') { sendJson(res, 400, { error: '关注词不能为空' }); return }
          if (!words.some((w) => w.q === q)) {
            if (words.length >= LINE_WATCH_MAX_WORDS) {
              sendJson(res, 409, { error: '关注词最多 12 个，先删掉不用的再添加' })
              return
            }
            // 新词以「当前分钟起点 - 1ms」为基线：上游时间只有分钟精度，
            // 用精确 now 会漏掉同一分钟里随后发布的线报（整分钟的 ts 小于 now）。
            words = words.concat([{ q, lastReadAt: Math.floor(Date.now() / 60000) * 60000 - 1, lastReadId: '', sentIds: [] }])
          }
        } else if (action === 'remove') {
          const q = normalizeWatchWord(payload.q)
          words = words.filter((w) => w.q !== q)
        } else if (action === 'read') {
          const q = normalizeWatchWord(payload.q)
          if (q === '') { sendJson(res, 400, { error: '关注词不能为空' }); return }
          // 已读水位取「实际展示的最新条目时间」，不是服务端 now：缓存结果可能已过去 60s，
          // 用 now 会把这段时间里没看到的新线报永久跳过。lastReadId 用于分钟精度下的锚点。
          const at = Number.isSafeInteger(payload.lastReadAt) && payload.lastReadAt > 0 && payload.lastReadAt <= Date.now() + 60 * 1000
            ? payload.lastReadAt
            : Date.now()
          const lastReadId = typeof payload.lastReadId === 'string' && /^[A-Za-z0-9._:/-]{1,80}$/.test(payload.lastReadId) ? payload.lastReadId : ''
          words = words.map((w) => (w.q === q ? { ...w, lastReadAt: at, lastReadId } : w))
        } else if (action === 'config') {
          const limit = clampWatchInt(payload.limit, 1, LINE_WATCH_LIMIT_MAX, 0)
          const intervalMin = clampWatchInt(payload.intervalMin, 1, LINE_WATCH_INTERVAL_MAX_MIN, 0)
          if (limit === 0 || intervalMin === 0) {
            sendJson(res, 400, { error: `条数范围 1–${LINE_WATCH_LIMIT_MAX}，间隔范围 1–${LINE_WATCH_INTERVAL_MAX_MIN} 分钟` })
            return
          }
          const wasEnabled = state.enabled
          const enabled = typeof payload.enabled === 'boolean' ? payload.enabled : state.enabled
          state.limit = limit
          state.intervalMin = intervalMin
          state.enabled = enabled
          // 从关到开：清掉上次检查时间，30s 内立刻跑第一轮（新词基线是添加时刻，不会补推历史）。
          if (enabled && !wasEnabled) state.lastCheckAt = 0
        } else {
          sendJson(res, 400, { error: 'action 必须是 add / remove / read / config' })
          return
        }
        if (!saveWatchState(stateDir, { ...state, words })) {
          sendJson(res, 500, { error: '关注词保存失败（磁盘/权限）' })
          return
        }
        res.setHeader('Cache-Control', 'no-store')
        sendJson(res, 200, {
          status: 'ok',
          words,
          limit: state.limit,
          intervalMin: state.intervalMin,
          enabled: state.enabled,
          lastCheckAt: state.lastCheckAt,
          max: LINE_WATCH_MAX_WORDS
        })
      })
      .catch((e) => { logCaught('line-watch/write', e); sendJson(res, 500, { error: '读取请求体失败' }) })
  }

  // ── v3.371 关注词定时监控 ────────────────────────────────────────────────
  // 到点逐词拉第 1 页、取最新 limit 条，与上次已读锚点比：有新的就一条一条推，
  // 没有就完全不推。推一条落一次盘（sentIds + lastReadId），重启不会从头再推。
  const notifyWatch = typeof watchNotifier === 'function'
    ? watchNotifier
    : async (title, body) => {
      // 延迟加载：只有真的开启监控，才把推送配置/通道模块拉进控制台进程。
      const { sendNotify } = require('../xbk_sendNotify_slim')
      return sendNotify(title, body)
    }
  let watchBusy = false
  const runWatchOnce = async () => {
    if (watchBusy) return { status: 'busy', pushed: 0, results: [] }
    watchBusy = true
    try {
      const state = readWatchState(stateDir)
      if (state.status !== 'ok') return { status: 'invalid', pushed: 0, results: [] }
      if (!state.enabled || state.words.length === 0) return { status: 'idle', pushed: 0, results: [] }
      // 先记检查时间：本轮即使中途失败，也等下个间隔再重试，不空转打上游。
      state.lastCheckAt = Date.now()
      if (!saveWatchState(stateDir, state)) return { status: 'save_failed', pushed: 0, results: [] }
      let pushed = 0
      const results = []
      for (const word of state.words) {
        const since = word.lastReadAt > 0 ? word.lastReadAt : Date.now()
        const items = []
        const seenIds = new Set()
        let anchorAt = -1
        let fetchError = ''
        // 从最新往回翻，直到找到上次已读的那条（或时间已经比 lastReadAt 旧），
        // 最多 5 个上游页（500 条）；不再只取最新 N 条，避免「20 条以后的新线报漏推」。
        // 跨页按 id 去重：上游翻页期间有新条目插入时，相邻页会重叠，不能把同一条算两次。
        for (let up = 1; up <= LINE_SEARCH_UPSTREAM_PAGE_MAX; up += 1) {
          const r = await fetchLineSearchPage(word.q, up)
          if (!r.ok) { fetchError = r.error; break }
          for (const it of r.value.items) {
            if (typeof it.id === 'string' && it.id !== '' && seenIds.has(it.id)) continue
            if (typeof it.id === 'string' && it.id !== '') seenIds.add(it.id)
            items.push(it)
          }
          const chunk = r.value.items
          const oldest = chunk[chunk.length - 1]
          const passed = oldest && typeof oldest.ts === 'number' && oldest.ts <= since
          if (word.lastReadId) {
            const at = items.findIndex((it) => it.id === word.lastReadId)
            if (at >= 0) { anchorAt = at; break }
          }
          if (passed) break
          if (!oldest) break
          if (up >= r.value.pages) break
        }
        if (fetchError && anchorAt < 0) {
          results.push({ q: word.q, pushed: 0, error: fetchError })
          continue
        }
        const sent = new Set(Array.isArray(word.sentIds) ? word.sentIds : [])
        let candidates
        if (anchorAt >= 0) {
          candidates = items.slice(0, anchorAt) // 锚点之前的才是新的
        } else {
          // 锚点不在已翻到的范围（或旧数据没有锚点）：退回时间比较。
          // lastReadAt=0 视为「从现在开始」，不把历史条目当新线报补推。
          candidates = items.filter((it) => typeof it.ts === 'number' && it.ts > since)
        }
        const truncated = word.lastReadId !== '' && anchorAt < 0 && items.length >= LINE_SEARCH_UPSTREAM_PAGE_MAX * LINE_SEARCH_PAGE_SIZE
        candidates = candidates.filter((it) => typeof it.id === 'string' && it.id !== '' && !sent.has(it.id))
        candidates.reverse() // 旧→新：中途推送失败时锚点停在已推的最后一条，下轮接着推
        let count = 0
        let stopped = false
        // C2-009：一个词只能产出一条结果。旧实现失败时先 push 带 error 的条目再 break，
        // 循环外又无条件 push 一条「成功形态」的条目 ⇒ 同一个词在 results 里出现两次
        // （前端一个标红一个标绿，状态自相矛盾）。改为记下失败原因、循环外统一 push 一次。
        let failure = ''
        for (const item of candidates) {
          // 每条发送前重读状态：用户中途停用/删词/标已读或已推过，都不能再发。
          const live = readWatchState(stateDir)
          if (live.status !== 'ok' || !live.enabled) { stopped = true; break }
          const lw = live.words.find((x) => x.q === word.q)
          if (!lw) { stopped = true; break }
          if ((Array.isArray(lw.sentIds) ? lw.sentIds : []).includes(item.id)) continue
          const liveAnchor = lw.lastReadId ? items.findIndex((it) => it.id === lw.lastReadId) : -1
          const itemAt = items.indexOf(item)
          const stillNew = liveAnchor >= 0
            ? itemAt >= 0 && itemAt < liveAnchor
            : typeof item.ts === 'number' && item.ts > (lw.lastReadAt || 0)
          if (!stillNew) continue
          try {
            // 标题＝固定前缀 + 该条线报的真实标题（v3.389）：只写关注词时，同一天十几条
            // 通知在手机通知栏里长得一模一样，看不出是哪条线报。标题拿不到才退回关注词。
            const itemTitle = item && typeof item.title === 'string' ? item.title.trim() : ''
            const title = `新线报 · ${itemTitle !== '' ? itemTitle : word.q}`.slice(0, 32)
            // 正文优先用详情页富文本（真实领券/下单链接 + 海报图，渲染走生产同源的 htmlToMarkdown）；
            // 抓不到就退回纯文本——绝不因为详情页失败而不推这一条。
            let body = formatWatchPush(item)
            const detail = await fetchLineDetail(item.url)
            if (detail.ok) {
              const rich = formatWatchPushRich(item, detail.value.contentHtml)
              if (rich !== '') body = rich
            }
            await notifyWatch(title, body)
          } catch (e) {
            failure = 'push_failed'
            break
          }
          count += 1
          pushed += 1
          // 推一条记一条：重新读盘再改，避免覆盖期间 UI 的增删/配置。
          const fresh = readWatchState(stateDir)
          if (fresh.status !== 'ok') {
            failure = 'state_read_failed'
            break
          }
          const w = fresh.words.find((x) => x.q === word.q)
          if (!w) { failure = 'removed'; break }
          w.sentIds = (Array.isArray(w.sentIds) ? w.sentIds : []).concat([item.id]).slice(-LINE_WATCH_SENT_MAX)
          // 锚点按「在列表里的先后」前进，而不是只按时间：上游时间只有分钟精度，
          // 同一分钟的多条线报 ts 相等，只用 > 会让锚点停在原地、下一轮重复判新。
          const posAt = items.findIndex((it) => it.id === item.id)
          const prevAt = w.lastReadId ? items.findIndex((it) => it.id === w.lastReadId) : -1
          const newer = prevAt >= 0
            ? posAt >= 0 && posAt < prevAt
            : typeof item.ts === 'number' && item.ts >= w.lastReadAt
          if (newer) {
            if (typeof item.ts === 'number' && item.ts > w.lastReadAt) w.lastReadAt = item.ts
            if (/^[A-Za-z0-9._:/-]{1,80}$/.test(item.id)) w.lastReadId = item.id
          }
          if (!saveWatchState(stateDir, fresh)) {
            failure = 'save_failed'
            break
          }
        }
        if (failure) {
          results.push({ q: word.q, pushed: count, error: failure })
        } else {
          results.push({ q: word.q, pushed: count, ...(stopped ? { stopped: true } : {}), ...(truncated ? { truncated: true } : {}) })
        }
      }
      return { status: 'ok', pushed, results }
    } finally {
      watchBusy = false
    }
  }

  // ── D1 路由拆分：全局鉴权之后（含 2FA 页面闸 / 写面 Bearer-only 复判 / SPA 壳）的 endpoint ──
  // 全部交给 scripts/console-routes.js 的有序路由表；ingress 顺序与状态码一字未动。
  // 依赖逐项显式注入，不把 createConsole 的整个作用域塞过去；**可变闭包状态一律走访问器**——
  // 把值直接塞进 ctx 会让 handler 拿到启动瞬间的快照（关停闸永远 false、刚保存的设置读回旧值）。
  function buildRouteContext () {
    return {
      http: { sendJson, sendJsonConditional, readBody, readJsonObjectBody, logCaught },
      paths: { stateDir, messagesFile, historyDir, lockPath, settingsPath },
      state: {
        token,
        startedAtMs,
        runs,
        accessLog,
        streamClients,
        sseConnections,
        twoFactor,
        usedTotpSteps,
        runtimeSettings,
        auto,
        isShuttingDown: () => shuttingDown,
        unauthorizedCount: () => unauthorizedCount,
        settingsSource: () => settingsSource,
        setSettingsSource: (value) => { settingsSource = value },
        lastEnableResult: () => lastEnableResult,
        setLastEnableResult: (value) => { lastEnableResult = value },
        deletePendingTwoFactor: (id) => { pendingTwoFactors.delete(id) },
        // 关闭 2FA：pending 密钥全部作废、短时回执清空、已用时间步清空（原三行赋值的等价收口）。
        resetTwoFactorRuntime: () => {
          pendingTwoFactors = new Map()
          lastEnableResult = null
          usedTotpSteps.clear()
        },
        hasAutoInFlight: () => autoInFlightId !== null
      },
      data: {
        readStatus,
        readMessages,
        readTrends,
        readRunHistory,
        readWatchState,
        windowMessages,
        parseDayKey,
        filterMessageItems,
        messageCategoriesOf,
        clampQueryBytes,
        exportRowOf,
        exportStamp,
        buildMessagesCsv,
        sourceDomain,
        cacheHealthSnapshot,
        cacheHealthEntryCount,
        listStateFiles,
        buildConfigView,
        findSecretLikeField,
        buildPushChannelsView,
        writeAtomic,
        parseSseCursor
      },
      actions: {
        acceptAction,
        writeAuthVerdict,
        handleFilterGet,
        handleFilterDraftGet,
        handleLineSearch,
        handleLineWatchWrite,
        handleBackupExport,
        handleBackupImport
      },
      twofa: {
        hasPendingTwoFactor,
        rememberPendingTwoFactor,
        findPendingTwoFactor,
        verifySecondFactor,
        verifyTotpCode,
        totpStepAt,
        generateTotpSecret,
        generateRecoveryCodes,
        recoveryRecordOf,
        persistTwoFactorState,
        revokeTrustedDevices,
        trustedDeviceCount,
        loginThrottled,
        noteLoginFailure,
        clearLoginFailures,
        twoFactorCookieHeader,
        clearTwoFactorCookieHeader,
        clearDeviceCookieHeader,
        totpQrDataUrl,
        filterMediaAllowed
      },
      auto: { persistAuto, scheduleAuto, autoNextDelay, stopAuto, autoSnapshot, normalizeAutoSchedule },
      runs: { streamWrite, streamTeardown, startStreamSampler, sseTick, sseTeardown, sseFlushPending },
      consts: {
        PROC_TIMEOUT_MS,
        CACHE_HEALTH_COUNT_MAX_BYTES,
        APP_VERSION,
        TREND_DAYS_ALLOWED,
        TREND_DAYS_DEFAULT,
        RUN_HISTORY_LIMIT_DEFAULT,
        RUN_HISTORY_LIMIT_MAX,
        LOG_VIEW_MAX_BYTES,
        MESSAGES_MAX_BYTES,
        MESSAGES_PAGE_SIZE_MAX,
        MESSAGES_PAGE_MAX,
        MESSAGE_DAYS_ALLOWED,
        EXPORT_FORMATS,
        EXPORT_MAX_ROWS,
        LINE_WATCH_MAX_WORDS,
        CONSOLE_SETTINGS_DEFAULT_S,
        NOTIFY_REPLAY_MIN_S,
        NOTIFY_REPLAY_MAX_S,
        AUTO_MIN_S,
        AUTO_MAX_S,
        AUTO_MAX_FAILS,
        AUTO_SCHEDULE_MAX,
        AUTO_SCHEDULE_MAX_S,
        BODY_DEFAULT_MAX_BYTES,
        TOTP_PERIOD_S,
        TOTP_DIGITS,
        TWO_FACTOR_ENABLE_RESULT_TTL_MS,
        SSE_STREAM_MAX_CONNECTIONS,
        SSE_STREAM_HEARTBEAT_MS,
        SSE_MAX_CONNECTIONS,
        SSE_TICK_MS,
        CANCEL_GRACE_MS,
        RUN_ID_RE
      }
    }
  }
  // 启动即建表：重复/冲突、handler 缺失都在启动期响亮失败（而不是首个请求时 500）。
  const routes = createConsoleRoutes(buildRouteContext())

  // 分发器外层兜底（C2-015）：请求处理里任何**同步**抛错（参数形态、注入依赖、库内部）
  // 此前只有 new URL 一处单独兜住，之后 1100+ 行的分发没有任何外层保护 ⇒ 一句 TypeError
  // 就是进程级 uncaughtException ⇒ 整个看板下线（systemd 重启周期内都不可用）。
  // 把分发体抽成 dispatchRequest，createServer 回调只保留这一层 try/catch 边界。
  // 只兜同步异常：异步路径各自已有 .catch（logCaught + 5xx），不靠这层。
  const dispatchRequest = (req, res) => {
    // 协商式压缩的每请求决策（v3.373 gzip，v3.382 起 br 优先）：JSON 出口（sendJson /
    // sendJsonConditional）与 SPA 页面出口读这个标记——SSE、导出附件、登录页各自直接 writeHead，
    // 按语义不压缩（压缩在边缘完成，见 sendJson 注释）。
    // ── v3.300 访问日志装配：单点 res.on('finish')，覆盖 sendJson/静态/页面全部响应出口
    // （全文件原本无任何 res.on 监听）。挂回调第一行 ⇒ 畸形 request-target 的 400
    // （下方 sendJson(…,400) 也在覆盖内；malformed 是最值得记录的可疑流量，D3 定夺）。
    // 闭包引用下方 let url：finish 异步触发时回调体已同步执行完，TDZ 已解除。
    // - ms = finish 时刻 − 回调入口时刻；SSE（3.1 落地后）为整段连接时长，如实记录零特判（D5）。
    // - finish vs close：客户端中途断连、响应未 end 的请求无 finish → 不入日志
    //  （记录口径 =「完成的响应」，蓝图 R3 接受）。
    // - 脱敏在入数组之前（蓝图防线 1）：数组本身干净，非展示时过滤。
    // - src 只存字符串，不存 socket 引用（蓝图防线 4）；每个 res 一个监听器、res 随请求 GC。
    const reqStart = Date.now()
    const reqSrc = String((req.socket && req.socket.remoteAddress) || '')
    res.on('finish', () => {
      try {
        const status = res.statusCode
        if (status === 401) unauthorizedCount++ // 环形外的独立计数器（蓝图：401 全记且单独计数）
        // v3.332：每 60s 一次的版本探针（?probe=version）200 不入环形——否则一个前台标签页
        // 一分钟一条，三小时就把 200 条真实请求历史挤干净（Sourcery #294）。401 等异常照记。
        const versionProbe = url && url.pathname === '/api/sys' &&
          url.searchParams.get('probe') === 'version' && status === 200
        if (!versionProbe && (url ? shouldLogAccess(req.method, url.pathname, status) : true)) {
          accessLog.push({
            at: accessStamp(),
            method: String(req.method || ''),
            path: sanitizeAccessPath(String(req.url || '')),
            status,
            ms: Date.now() - reqStart,
            src: reqSrc
          })
          if (accessLog.length > ACCESS_LOG_MAX) accessLog.shift() // 丢最旧（D1）
        }
      } catch (e) { /* 装配失败静默：观测面绝不反噬主链路（finish 监听器抛错会炸进程） */ }
    })
    // 畸形请求行防御：req.url 是原始请求行目标（客户端可发任意垃圾，如 `//@:99999/`），
    // new URL 对非法形态抛 TypeError——此处位于鉴权之前，一条无凭证请求即可崩掉整个
    // 控制台进程（触发锁残留到陈旧接管、看板下线）。解析失败一律 400 拒绝。
    let url
    try {
      url = new URL(req.url, 'http://localhost')
    } catch (e) {
      sendJson(res, 400, { error: 'malformed request target' })
      return
    }
    // 静态资产路由（Sourcery G_oJ：资产也须鉴权——此前免鉴权的理由（ESM import 无法带头）
    // 已被 Cookie 方案解决：页面通过鉴权后下发 HttpOnly 会话 Cookie，浏览器对同源
    // ESM import/静态请求自动带 Cookie。无凭证请求一律 401，与文档口径一致。
    // 白名单精确匹配（STATIC_ASSETS）保留：无路径穿越面。
    const asset = req.method === 'GET' ? resolveAssetRoute(url.pathname) : null
    if (asset !== null) {
      if (!authorize(req, token)) {
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }
      serveStatic(req, res, asset.route, asset.spec, asset.version)
      return
    }
    // 登录表单只收 POST body（审查 #224 / Sourcery High）：GET 表单会把 token 带进
    // 地址栏与浏览器历史、Referer 与中间代理日志；POST 校验成功后 303 到干净 `/`，
    // 只下发 HttpOnly Cookie。A1 起 `?token=` 不再是凭证，旧书签落到登录页重新登录。
    if (req.method === 'POST' && url.pathname === '/login') {
      readBody(req, BODY_LOGIN_FORM_MAX_BYTES).then(({ body, aborted, over }) => {
        if (aborted || over) {
          sendJson(res, over ? 413 : 400, { error: over ? '登录请求过大' : '登录请求不完整' })
          return
        }
        const params = new URLSearchParams(body)
        const submitted = params.get('token') || ''
        const code = params.get('code') || ''
        // 限速先于任何凭证比较，且不区分 2FA 是否开启（C2-014）：此前整段限速写在
        // `if (twoFactor.enabled)` 分支内，2FA 关闭（默认部署）走 else 直接 401、既不查
        // 也不计数 ⇒ 单因子部署的访问令牌可被无限在线穷举（token 再长也怕字典）。
        // 阈值/窗口保持原值（10 次 / 5 分钟），这里只是把「查限速」与「计数」提到分支外。
        if (loginThrottled(req)) {
          // 2FA 关闭时回单因子登录页（不渲染验证码输入框），隐藏 token 只在挑战页有意义。
          sendHtml(res, 429, renderUnauthorizedPage({
            requireCode: twoFactor.enabled,
            token: twoFactor.enabled ? submitted : '',
            error: '尝试次数过多，请 5 分钟后再试。'
          }))
          return
        }
        if (!timingSafeEqualStr(submitted, token)) {
          // 与「令牌通过但缺验证码」返回同一个挑战页，不暴露第一因子是否猜中；
          // hidden 里回填的是本次提交值（无效），不会变成可用凭证。
          noteLoginFailure(req)
          sendHtml(res, 401, renderUnauthorizedPage(twoFactor.enabled ? { requireCode: true, token: submitted } : {}))
          return
        }
        if (twoFactor.enabled) {
          if (code.trim() === '') {
            sendHtml(res, 401, renderUnauthorizedPage({ requireCode: true, token: submitted }))
            return
          }
          const verdict = verifySecondFactor(code)
          if (!verdict.ok) {
            noteLoginFailure(req)
            const why = verdict.error === 'write_failed'
              ? '恢复码已核验，但保存状态失败；请稍后再试。'
              : verdict.error === 'replay'
                ? '这个验证码已经用过，请等手机上的数字刷新后再试；也可以用恢复码。'
                : '验证码不对。请确认手机时间准确，再试一次；也可以用恢复码。'
            sendHtml(res, 401, renderUnauthorizedPage({ requireCode: true, token: submitted, error: why }))
            return
          }
        }
        // 成功即清空该来源的失败窗：否则 5 分钟内累计的旧失败会继续压着下一次登录。
        clearLoginFailures(req)
        const cookies = [sessionCookieHeaderFor(req, token)]
        if (twoFactor.enabled) cookies.push(twoFactorCookieHeader(req, twoFactor.secret))
        // 「记住这台设备」（默认勾选）：签 90 天设备 cookie。只有真正过了第二因子才会走到这里，
        // 写盘失败就静默降级成「这次登录有效、下次还要输码」——不能因为记不住设备就拒绝登录。
        const remember = params.get('remember')
        if (twoFactor.enabled && typeof remember === 'string' && remember !== '') {
          const issued = rememberDevice(req)
          if (issued) cookies.push(deviceCookieHeader(issued.record.id, issued.secret))
        }
        res.setHeader('Set-Cookie', cookies)
        res.setHeader('Cache-Control', 'no-store')
        res.writeHead(303, { Location: '/' })
        res.end()
      }).catch((e) => { logCaught('login', e); sendJson(res, 400, { error: '登录请求读取失败' }) })
      return
    }
    // 两步验证闸（v3.357）：只拦浏览器页面，不拦 API/静态资产。访问令牌正确但还没过
    // 6 位码时，给登录页的第二步；令牌本身仍只放在 hidden 字段随 POST 回传（A1：不得
    // 放进 URL/Referer/可落日志的 query——这里取的是服务端已配置的 token，与本请求
    // 通过鉴权的凭证同值，不经查询串传入）。
    // v3.374：先看「信任设备」——命中即视为第二因子已过，并补发 2FA 会话 Cookie；
    // 会话 Cookie 过期时也一并续期（设备信任本身就是这台浏览器 90 天的登录凭证）。
    let deviceTrusted = false
    const pageCookies = []
    if (req.method === 'GET' && url.pathname === '/' && twoFactor.enabled && !twoFactorVerified(req)) {
      const device = trustedDeviceForRequest(req)
      if (device) {
        deviceTrusted = true
        pageCookies.push(twoFactorCookieHeader(req, twoFactor.secret), sessionCookieHeaderFor(req, token))
      } else {
        if (!authorize(req, token)) {
          sendHtml(res, 401, renderUnauthorizedPage())
          return
        }
        sendHtml(res, 401, renderUnauthorizedPage({ requireCode: true, token }))
        return
      }
    }
    // 过滤规则写端点：必须在全局 authorize 之前分流。全局闸对 POST 只认 Bearer、且对
    // Cookie 统一回 unauthorized——只有专属入口才能给出 query_token_not_allowed /
    // cookie_not_allowed 两个规格要求的 code（写面仅 Bearer）。
    if (req.method === 'POST' && FILTER_WRITE_PATHS.has(url.pathname)) {
      handleFilterWrite(req, res, url)
      return
    }
    // 删除草稿也走写面鉴权（Bearer-only）：GET 读面仍可 Cookie/Bearer。
    if (req.method === 'DELETE' && url.pathname === '/api/config/filter/draft') {
      const verdict = writeAuthVerdict(req, url.searchParams, token)
      if (!verdict.ok) { sendJson(res, verdict.status, verdict.body); return }
      handleFilterDraftDelete(req, res)
      return
    }
    // 改状态端点（C2-002）：不靠下面的全局 authorize()——读面口径（Bearer/Cookie）对写端点
    // 还不够严，这里按写面口径（Bearer-only）复判一次：URL 带 token ⇒ 400
    // query_token_not_allowed（即使同时带合法 Bearer；A1 起查询串 token 本就不是凭证，
    // 这个专属错误码是给旧客户端的明确指引），仅 Cookie ⇒ 401 cookie_not_allowed。复判在任何
    // readBody / 取锁 / spawn 之前，所以「被拒 = 零副作用」；只读端点不受影响（走全局 authorize）。
    if (req.method === 'POST' && STATE_CHANGING_PATHS.has(url.pathname)) {
      const verdict = writeAuthVerdict(req, url.searchParams, token)
      if (!verdict.ok) { sendJson(res, verdict.status, verdict.body); return }
    }
    if (!deviceTrusted && !authorize(req, token)) {
      // 审查 #224：GET / 未授权时给可自助恢复的登录页，而不是裸 JSON；API/静态资源仍回 JSON。
      // A1：`?token=` 不再被接受——旧书签同样落到这个登录页。
      if (req.method === 'GET' && url.pathname === '/') {
        sendHtml(res, 401, renderUnauthorizedPage())
        return
      }
      sendJson(res, 401, { error: 'unauthorized' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/') {
      // SPA 壳与登录页共用一套页面响应头（applyPageHeaders 单点写入，避免 Referrer-Policy
      // 被两处各写一遍形成重复头）：
      // · no-referrer 兜底：页面里已无 URL 凭证（A1），但任何同源子请求都不该带 Referer
      //   出去，代理/第三方日志少一条可关联信息。
      // · HTML 里含本次会话凭证（boot JSON 的 token），绝不能被浏览器缓存：无 Cache-Control
      //   时浏览器启发式缓存会留下旧页面（旧 boot token 为空/过期）——页面照常渲染、GET 靠
      //   Cookie 正常，但点按钮 POST 报 unauthorized（真实故障：2026-10-17 通知自检 401）。
      //   no-store 同时禁掉 bfcache 与磁盘缓存，保证每次打开都拿到当前凭证。
      applyPageHeaders(res)
      const state = readStatus(stateDir)
      // 鉴权通过后下发会话 Cookie（Sourcery G_oJ）：HttpOnly（JS 不可读，XSS 拿不走）、
      // SameSite=Lax（审查 #224：Strict 会让「从聊天点链接」的跨站顶层导航不带 Cookie，
      // 首屏必 401；Lax 对同源子请求照常携带，而写动作 POST /trigger 本就不收 Cookie，
      // 因此不扩大 CSRF 面）、Path=/；token 本身就是会话凭证，无需另发随机值。
      // Max-Age 1 天（86400 秒，真源是 sessionCookieHeaderFor 的默认值）：自用工具，过期后
      // 重新通过登录页输入 token 即续期（A1 起不再有 `?token=` 续期路径）。
      // Sourcery 3x High（Cookie 无 Secure）：本服务部署在明文 HTTP 上（无 TLS 终结点），
      // Secure 属性会让浏览器拒绝在 http:// 上发送/存储 Cookie，控制台直接不可用——
      // 这是部署形态的固有权衡，不是代码缺陷可修；上 HTTPS（反代/自签）后应第一时间
      // 补 Secure + __Host- 前缀。缓解：HttpOnly（XSS 拿不走）+ SameSite=Lax（跨站顶层
      // 导航可带，但 POST 不收 Cookie）+ Max-Age 曾为 30 天、现已收窄到 1 天（86400 秒）+ Referrer-Policy（见下）。
      res.setHeader('Set-Cookie', pageCookies.length > 0 ? pageCookies : sessionCookieHeaderFor(req, token))
      // HTML 只发 identity：压缩统一由边缘 Caddy 完成（见 sendJson 注释）。
      // no-store / CSP / Referrer-Policy 由 applyPageHeaders 单点写入。
      const html = renderPage(state, token, themeCookieValue(req.headers && req.headers.cookie), instanceId)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      // Sourcery Session-users-cannot-trigger x2：用户经 Cookie 会话（无 Bearer）打开页面时，
      // boot JSON 的 token 为空 → 前端发空 Bearer → POST /trigger 401。把本次请求实际
      // 通过鉴权的 token 交给 renderPage 注入 boot，会话用户无需再带任何 URL 凭证即可触发。
      res.end(html)
      return
    }
    // ── 路由表（D1）：全局鉴权之后的 endpoint 全部交给有序表 ─────────────────────
    // ingress 到此结束。表顺序 = 原 if 链顺序（见 scripts/console-routes.js 的 ROUTE_TABLE），
    // 未命中仍回原来的 404 形态（方法与路径都不匹配时与旧实现逐字一致）。
    const route = matchRoute(routes, req.method, url.pathname)
    if (route) {
      route.handler(req, res, url, route.match)
      return
    }
    sendJson(res, 404, { error: 'not found' })
  }
  const server = http.createServer((req, res) => {
    try {
      dispatchRequest(req, res)
    } catch (e) {
      logCaught('dispatch', e)
      // 响应头已发出：再写 500 会二次抛 ERR_HTTP_HEADERS_SENT，把兜底自己变成崩溃点；
      // 此时只能断链（客户端看到连接中断，好过挂到读超时）。
      if (res.headersSent) {
        try { res.destroy() } catch (e2) { /* 连接已断 */ }
        return
      }
      try {
        sendJson(res, 500, { error: 'internal error' })
      } catch (e2) {
        try { res.destroy() } catch (e3) { /* 连接已断 */ }
      }
    }
  })
  // Sourcery High：关闭时终止所有活跃子进程（SIGKILL），避免控制台停了触发任务还在跑。
  // 覆写 close：先杀子进程再走原生 close；'close' 事件再兜底清一次。
  const killAll = () => {
    for (const child of activeChildren) {
      try { child.kill('SIGKILL') } catch (e) { /* 已退出 */ }
    }
  }
  const origClose = server.close.bind(server)
  server.close = (cb) => {
    killAll()
    // 全站 SSE 连接不随 close 自动结束（server.close 只挡新连接，在途请求照旧），
    // 不主动 end 的话 close 回调会一直等这些长连接——测试里就是「跑完了不退出」。
    closeAllStreamClients()
    return origClose(cb)
  }
  server.on('close', () => { disposeAuto(); killAll() })
  // 常驻 worker 随控制台一起收：正常关停已在 shutdown 里发过 exit（等它退），这里是无 server
  // 优雅路径（测试直接 server.close）的兜底——立即杀，避免留下孤儿。
  server.on('close', () => runWorker.dispose())
  // 全站 SSE 连接要单独收：server.close() 只挡新连接，在途的 /api/stream 不会自己结束；
  // 不显式清理的话采样定时器与 socket 会留到进程退出（测试里表现为「跑完了不退出」）。
  server.on('close', () => closeAllStreamClients())
  // ── 优雅关闭装配（v3.297 自 main 抽出，Sourcery #225 M6：原实现不可测——测试无法
  // 确认「关停真的 SIGKILL 了子进程、并等 close 后才退出」）。依赖注入 onExit/registerSignal：
  // 测试传假子进程 + 假 exit 即可确定性断言序列；生产 main 无参调用即等价旧行为。
  const wireGracefulShutdown = ({ onExit, registerSignal } = {}) => {
    let exitDone = false
    const doExit = (code) => {
      if (exitDone) return
      exitDone = true
      if (onExit) onExit(code)
      else process.exit(code)
    }
    const shutdown = (signal) => {
      setShuttingDown() // 关停闸：/trigger 即刻 503，readBody 回调不得再 spawn（评审 High）
      // SSE 关停广播（v3.300 3.1）：置位即给所有活跃连接发 done 并 end。
      // ⚠️ 正确性要求而非体验优化（§A5）：不主动 end 的话 SSE 属「在途连接」，
      // closeIdleConnections() 不动它，500ms 的 closeAllConnections() 会硬断——
      // 客户端收到 RST 而非 done 帧；且 server.close() 回调会一直等 SSE 结束，
      // 悬挂到 1s 强退兜底。done 帧经 sseWriteFrame（背压安全）+ sseTeardown（幂等 end）。
      for (const conn of sseConnections) {
        sseWriteFrame(conn, 'event: done\ndata: {}\n\n')
        sseTeardown(conn)
      }
      // 全站通知流没有「done」语义（它只发变化信号），直接 end + 清采样器：
      // 客户端 onerror 后按纪律退回 15s 轮询，页面照旧可用。
      closeAllStreamClients()
      console.log(`收到 ${signal}，关闭控制台：终止触发子进程并释放锁…`)
      // 常驻 worker：先发 {"cmd":"exit"}（正常一轮 < 1s 就会退），5s 不退再 SIGKILL 进程组。
      // 必须在杀子进程之前/同时发：在途那轮被 pseudo.kill 打断后，worker 仍能读到 exit 正常退出。
      const workerStop = runWorker.hasChild ? runWorker.shutdown() : Promise.resolve()
      for (const child of activeChildren) {
        try { child.kill('SIGKILL') } catch (e) { /* 已退出 */ }
      }
      // 锁释放时机（评审 Medium G5F/G5K）：不能在 SIGKILL 后立刻 unlink（子进程还没死，
      // 别的实例会立刻拿锁与垂死子进程重叠），也不能「读-判-删」（TOCTOU：判定后锁被
      // 接管换主，unlink 误删新主锁）。正确序列：杀子进程 → 等每个子进程真正 close
      // （close 回调里 releaseLockFor 已按 pid+token 双匹配释放）→ 全部收完才退出。
      // activeChildren.clear() 不能提前——清了就收不到 close 计数。
      const pending = [...activeChildren]
      let exited = 0
      const maybeFinish = () => {
        exited++
        if (exited >= pending.length) finishShutdown()
      }
      let finished = false
      const finishShutdown = () => {
        if (finished) return
        finished = true
        // 等 worker 真正退出再关 HTTP：worker 还在跑时进程直接退出会把它变成孤儿
        // （它自己不会收到父进程死的信号）。shutdown() 内部已有 5s 强杀兜底，不会无限等。
        // 关 HTTP 并退出：close 只挡新连接，既有 keep-alive/在途连接要显式收尾：空闲连接立即排空，
        // 在途请求给 500ms 完成窗口（本地看板端点毫秒级）后强断，1s 强退兜底——
        // 不排空会让客户端收到 ERR_EMPTY_RESPONSE、挂起的 keep-alive 得不到关闭帧。
        // 成功/失败两条路都走这一个收尾，保证进程一定会退出。
        const closeServerAndExit = (code) => {
          server.close(() => doExit(code))
          server.closeIdleConnections()
          setTimeout(() => { server.closeAllConnections() }, 500).unref()
          setTimeout(() => doExit(code), 1000).unref()
        }
        Promise.resolve(workerStop)
          .then(() => closeServerAndExit(0))
          // worker 停止失败（shutdown 自身抛错/子进程收不掉）：不能把控制台挂在「永不收尾的 await」
          // 上——以前这里没有拒绝分支，reject 时 server.close()+doExit 永不执行，进程挂住且不退出。
          // 现在记一条原因后仍走同一有界收尾（5s 强杀兜底不变，不新增无限等待），退出码 1。
          .catch((err) => {
            console.error(`worker 停止失败，仍按有界收尾退出：${err && err.message ? err.message : String(err)}`)
            closeServerAndExit(1)
          })
      }
      if (pending.length === 0) {
        finishShutdown()
      } else {
        for (const child of pending) {
          // close 在子进程真正死后触发（SIGKILL 毫秒级）；同时兜底 3s 强制收尾，
          // 防个别子进程 close 事件丢失导致控制台挂住不退。
          child.once('close', maybeFinish)
        }
        // 看门狗（D1-N1）：3s 内没等到 close ≠ 锁已释放——finishRun 只在 exit/close 里跑。
        // 孙进程持有 stdio 时 close 可能迟到数秒，而看门狗会先退出进程，锁就留到 10 分钟
        // 陈旧接管（重启后第一次触发 409）。这里对仍未收尾的记录补一次 finishRun：
        // 锁按 pid+token 双匹配作废，释放失败会走 finishRun 内的响亮告警。
        setTimeout(() => {
          for (const child of pending) {
            for (const record of runs.values()) {
              if (record._child === child && !record.finishedAt) finishRun(record, null)
            }
          }
          finishShutdown()
        }, 3000).unref()
      }
    }
    if (registerSignal) registerSignal(shutdown)
    else {
      process.on('SIGTERM', () => shutdown('SIGTERM'))
      process.on('SIGINT', () => shutdown('SIGINT'))
    }
    return { shutdown }
  }
  // 30s 看一次是否到点；enabled/间隔都从文件读，UI 保存后无需重启。
  const watchTimer = setInterval(() => {
    const st = readWatchState(stateDir)
    if (st.status !== 'ok' || !st.enabled || st.words.length === 0) return
    if (Date.now() - st.lastCheckAt < st.intervalMin * 60 * 1000) return
    runWatchOnce().then((r) => {
      if (r.status !== 'ok') log(`⚠️ 关注词监控：${r.status}`)
      for (const x of r.results) {
        if (x.error) log(`⚠️ 关注词「${x.q}」：${x.error}`)
        else if (x.truncated) log(`⚠️ 关注词「${x.q}」：新增超过 ${LINE_SEARCH_UPSTREAM_PAGE_MAX * LINE_SEARCH_PAGE_SIZE} 条，只处理了能翻到的最新部分`)
      }
    }).catch((e) => log(`⚠️ 关注词监控异常：${e && e.message ? e.message : 'unknown'}`))
  }, LINE_WATCH_TICK_MS)
  if (typeof watchTimer.unref === 'function') watchTimer.unref()
  server.on('close', () => clearInterval(watchTimer))
  server.on('close', () => {
    if (filterTtlSweepTimer) { clearTimeout(filterTtlSweepTimer); filterTtlSweepTimer = null }
  })
  // TTL 到期物理清理：进程启动先扫一轮（自上次退出后可能已到期），随后按最迟 60s 的节拍自续。
  // 直接把启动 sweep 的结果交给调度器：跳过（草稿/锁忙/损坏等）按退避排下一拍，不额外读盘。
  const bootSweep = sweepExpiredTtlOnce()
  scheduleFilterTtlSweep({ sweepResult: bootSweep })

  return { server, runs, activeChildren, setShuttingDown, ownerToken, wireGracefulShutdown, sseConnections, streamClients, streamSamplerActive: () => streamSampler !== null, runWatchOnce, runWorker, tickAuto, sweepExpiredTtlOnce, scheduleFilterTtlSweep } // tickAuto：单测直接驱动自动运行收尾（生产 main 不调用，行为不变）
}

// ── 启动入口 ───────────────────────────────────────────────────────────────
// 启动期监听失败的可读原因：server 的 'error' 事件不接就是未捕获异常，日志里只有整段栈，
// systemd 每 5s 重启一次、几十行栈看不出根因（2026-10-22 实测 7777 被旧实例占着）。
// 这里给「哪个地址、为什么、下一步查什么」，仍以非 0 退出（fail-closed，交 systemd 退避）。
function listenErrorHint (code, host, port) {
  if (code === 'EADDRINUSE') {
    return `❌ 控制台无法监听 ${host}:${port}：端口已被占用（EADDRINUSE），通常是有旧实例还没退出。` +
      `先查占用进程：ss -ltnp | grep :${port}；停掉它再重启（本次拒绝启动，fail-closed）`
  }
  if (code === 'EACCES') {
    return `❌ 控制台无法监听 ${host}:${port}：没有权限（EACCES）。1024 以下端口需要 root；` +
      '或改用高端口（XBK_CONSOLE_PORT）'
  }
  if (code === 'EADDRNOTAVAIL') {
    return `❌ 控制台无法监听 ${host}:${port}：该地址不属于本机（EADDRNOTAVAIL）。检查 XBK_CONSOLE_HOST`
  }
  return `❌ 控制台监听 ${host}:${port} 失败（${code || 'UNKNOWN'}）`
}

function main () {
  // 进程级兜底（C2-015）：分发器已有外层 try/catch，但仍可能有同步异常从别的入口漏出来
  // （定时器回调、SSE tick、模块级回调、启动期装配）。默认行为是打一整段栈后直接退出、
  // 没有任何可 grep 的结论，systemd 每 5s 拉起一次也看不出根因——这里补一行结论再退出。
  // 有意不吞掉继续跑：异常发生时进程状态未知（可能是半把锁、半个写），继续服务比重启更危险。
  process.on('uncaughtException', (e) => {
    try {
      console.error(`❌ 控制台未捕获异常，按 fail-closed 退出（交 systemd 重启）：${(e && e.stack) || e}`)
    } catch (e2) { /* stderr 都写不了：只能直接退出 */ }
    process.exit(1)
  })
  const token = process.env.XBK_CONSOLE_TOKEN
  // Sourcery #225 M5：XBK_CONSOLE_PORT 非空但非法（非数字/超范围）时 Number() 得 NaN，
  // 旧 || 7777 会把合法的 0（随机端口）一起吞掉；先区分「未设置」与「设了但坏」——
  // 坏值 fail-closed 拒启并说明，不静默回退默认端口（用户以为改了端口实际没有）。
  const rawPort = process.env.XBK_CONSOLE_PORT
  let port = 7777
  if (rawPort != null && rawPort !== '') {
    port = Number(rawPort)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error(`❌ XBK_CONSOLE_PORT 非法：「${rawPort}」不是 0–65535 的整数端口，控制台拒绝启动（fail-closed）`)
      process.exit(1)
    }
  }
  const host = process.env.XBK_CONSOLE_HOST || '127.0.0.1'
  // Sourcery Medium：与生产入口 / --status 同源解析缓存目录（含安全回退），
  // 不再手写默认值——否则 .xbk_cache_safe 生效时看板会读错目录。
  // v3.308（审查 #241 M1）：以运行侧 MessageStore.cacheDir 为唯一来源——控制台状态体系
  // （run.log / report.state / push.json / 锁）读的目录必须与运行侧真实写入目录一致；
  // 仅当应用配置加载失败、无法解析运行侧目录时退回 statusCacheDir()。
  const stateDir = consoleStateDir()
  if (!runtimeCacheDir()) {
    console.warn(`⚠️ 无法解析运行侧缓存目录（应用配置加载失败），控制台按 ${stateDir} 读取；` +
      '推送记录与运行历史可能不在该目录。')
  }
  // 锁归属 token（评审 Medium：pid 复用会让「pid===process.pid」误认他人锁为自有；
  // takeover 换主后 unlink 竞态也可能误删新主的锁）。锁内容带 token，释放须双匹配。
  const lockToken = crypto.randomBytes(12).toString('hex')
  const { server, wireGracefulShutdown } = createConsole({ token, stateDir, port, host, lockToken, messagesFile: messagesCacheName() })
  // 优雅关闭：装配逻辑在 createConsole.wireGracefulShutdown（v3.297 抽出以便依赖注入
  // 测试，Sourcery #225 M6）。生产路径无注入 = process.exit + 全局信号监听，与抽取前等价。
  wireGracefulShutdown()
  // 监听失败（端口占用/无权限/地址不可用）必须给一行原因，别让它变成未捕获的 'error' 事件。
  // 其余运行期 server 错误同样收敛到这里：非 0 退出，由 systemd 决定是否重试。
  server.on('error', (err) => {
    console.error(listenErrorHint(err && err.code, host, port))
    process.exit(1)
  })
  server.listen(port, host, () => {
    console.log(`xbk-push 控制台已启动：http://${host}:${server.address().port}（缓存目录：${stateDir}）`)
    console.log(`鉴权：API 用请求头 Authorization: Bearer <XBK_CONSOLE_TOKEN>；浏览器打开 http://${host}:${server.address().port}/ ，在登录框输入同一 token（?token= 查询参数已不再接受）；token 未设置或过短则拒绝启动`)
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      // Sourcery High：非回环绑定 = token 明文过网（HTTP 无 TLS）。此处只告警不强拒——
      // 内网受信环境是 README 认可的用法，但必须让操作者知道风险与缓解手段。
      console.warn('⚠️ XBK_CONSOLE_HOST 绑定的是非回环地址：Bearer/查询参数 token 将以明文传输（HTTP）。')
      console.warn('   仅在受信内网使用；跨网访问请前置 TLS 反代（nginx/caddy 终止 TLS 后转发本端口）。')
    }
  })
}

if (require.main === module) main()

module.exports = {
  createConsole,
  listenErrorHint,
  consoleStateDir,
  // M1：控制台读的判重缓存文件名（pushUrl → 文件名，与运行侧 getFileName 同一实现）——对拍测试入口
  messagesCacheName,
  STATIC_ASSETS,
  // v3.532 资产去注释：剥离函数与构建入口都导出，单测直接对拍「原始字节 vs 剥离后字节」
  // （版本号按剥离后内容算，这条只能由测试来钉）。
  buildAssetStore,
  stripJsComments,
  stripCssComments,
  finishRun,
  // R1 返工 #2：自动运行收尾判定（ok/failed/busy）——纯函数，供单测直接喂 record
  autoRunOutcome,
  // P3：常驻 worker 路径的单元测试钩子（startAction 的 deps 形参只给测试用，生产调用不传）
  startAction,
  spawnActionChild,
  canUseRunWorker,
  renderUnauthorizedPage,
  isValidToken,
  timingSafeEqualStr,
  // v3.357 两步验证：TOTP 纯函数 + Cookie/配置读取（非 HTTP 单测直接可达）
  base32Encode,
  base32Decode,
  generateTotpSecret,
  totpQrDataUrl,
  totpCodeAt,
  verifyTotpCode,
  generateRecoveryCodes,
  recoveryRecordOf,
  consumeRecoveryCode,
  twoFactorCookieValue,
  makeTwoFactorCookie,
  verifyTwoFactorCookie,
  loadTwoFactorState,
  TWO_FACTOR_FILE,
  TWO_FACTOR_COOKIE,
  TWO_FACTOR_COOKIE_MAX_AGE_S,
  TWO_FACTOR_PENDING_TTL_MS,
  TWO_FACTOR_RECOVERY_COUNT,
  TWO_FACTOR_LOGIN_MAX_FAILS,
  // v3.374 信任设备：签发/校验纯函数 + 落盘读写（非 HTTP 单测直接可达）
  DEVICE_FILE,
  DEVICE_COOKIE,
  DEVICE_COOKIE_MAX_AGE_S,
  DEVICE_MAX,
  DEVICE_TTL_MS,
  DEVICE_TOUCH_MIN_MS,
  hashDeviceSecret,
  makeDeviceRecord,
  parseDeviceCookie,
  pruneDeviceRecords,
  appendDeviceRecord,
  trustedDeviceOf,
  readDeviceStore,
  writeDeviceStore,
  deviceCookieValue,
  deviceCookieHeader,
  clearDeviceCookieHeader,
  TOTP_PERIOD_S,
  TOTP_DIGITS,
  acquireLock,
  acquireLockResult,
  releaseLockFor,
  lockPath,
  parseAction,
  sessionCookieValue,
  themeCookieValue,
  SESSION_COOKIE,
  THEMES,
  escapeHtml,
  renderPage,
  authorize,
  ACTIONS,
  TOKEN_MIN_LEN,
  RUN_LOG_MAX_BYTES,
  PROC_TIMEOUT_MS,
  // v3.326 日期区间：解析/过滤/统一时间窗入口（纯函数，非 HTTP 单测可达）
  parseDayKey,
  filterMessagesByRange,
  windowMessages,
  // v3.298 只读扩展：纯函数/常量导出（非 HTTP 单测 + 变异测试可达性）
  MESSAGES_MAX_BYTES,
  statSafeMeta,
  tombstoneCounts,
  cacheHealthSnapshot,
  listStateFiles,
  classifyStateFile,
  buildConfigView,
  configuredFlag,
  defaultHealthLimits,
  TREND_DAYS_ALLOWED,
  TREND_DAYS_DEFAULT,
  FILES_LIST_MAX,
  CACHE_HEALTH_NEAR_RATIO,
  // v3.300 访问日志：纯函数/常量导出（非 HTTP 单测 + 变异测试可达性）
  sanitizeAccessPath,
  shouldLogAccess,
  acceptsGzip,
  ACCESS_LOG_MAX,
  // 条件请求的 tag 变体因子（纯函数，供非 HTTP 单测直接断言）
  conditionalVariant,
  // D2-S13：最终保险丝（必须可被单测执行，否则又是一段不可达的死代码）
  findSecretLikeField,
  // D2-S12：cache-health 条数阈值（用例按同一常量构造夹具）
  CACHE_HEALTH_COUNT_MAX_BYTES,
  cacheHealthEntryCount,
  // v3.300 批次③ 3.2 消息导出：纯函数/常量导出（非 HTTP 单测 + 变异测试可达性）
  filterMessageItems,
  filterMessagesByDays,
  messageCategoriesOf,
  MESSAGE_DAYS_ALLOWED,
  clampQueryBytes,
  csvCell,
  exportRowOf,
  buildMessagesCsv,
  EXPORT_MAX_ROWS,
  EXPORT_EXCERPT_MAX,
  EXPORT_FORMATS,
  // v3.300 批次③ 3.1 SSE：纯函数/常量导出（非 HTTP 单测 + 变异测试可达性）
  RUN_ID_RE,
  ssePlanChunk,
  SSE_TICK_MS,
  SSE_HEARTBEAT_MS,
  SSE_MAX_PENDING,
  SSE_MAX_CONNECTIONS,
  // v3.374 全站 SSE 通知：常量导出（非 HTTP 单测 + 前端安全轮询间隔对账）
  SSE_STREAM_TICK_MS,
  SSE_STREAM_HEARTBEAT_MS,
  SSE_STREAM_MAX_CONNECTIONS,
  // v3.301 批次④ 4.1 通知自检：常量/入口导出（spawn entry 映射断言 + 重放窗断言）
  REPLAY_WINDOW_NOTIFY_TEST_MS,
  ENTRY_SINGLE,
  // v3.340 控制台设置：常量导出（HTTP 用例用同一真源对账，避免测试自己写死 0/3600）
  CONSOLE_SETTINGS_FILE,
  CONSOLE_SETTINGS_DEFAULT_S,
  NOTIFY_REPLAY_MIN_S,
  NOTIFY_REPLAY_MAX_S,
  // 过滤规则控制面：常量/写鉴权/测试注入口（HTTP 用例 + 非 HTTP 断言）
  FILTER_BODY_MAX_BYTES,
  FILTER_PREVIEW_SCAN_MAX,
  FILTER_AUDIT_MAX_BYTES,
  FILTER_BACKUP_KEEP,
  writeAuthVerdict,
  setFilterDepsForTests,
  // 惰性依赖取用器（测试注入 zkt_gjc 等 Config 覆盖时以真实 deps 为基底）
  runtimeFilterDeps,
  // 陈旧锁接管的原子性单测入口（rename + inode 归属核验，见 claimStaleFilterLock 注释）
  filterLockIdentity,
  claimStaleFilterLock,
  previewWhitelistRegex,
  previewWhitelistKeeps,
  // v3.370 线报全站搜索：上游 HTML 解析 / 时间戳 / 关注词归一（非 HTTP 单测可达）
  decodeLineHtml,
  parseLineStamp,
  clampLineQuery,
  normalizeWatchWord,
  parseLineSearchHtml,
  readLineWatchWords,
  readWatchState,
  saveWatchState,
  formatWatchPush,
  extractArticleHtml,
  formatWatchPushRich,
  clampWatchInt,
  // v3.401 自动运行分时段间隔：纯函数入口（HTTP 之外的边界/跨午夜单测）
  parseAutoHHMM,
  normalizeAutoSchedule,
  autoIntervalAt,
  AUTO_SCHEDULE_MAX,
  AUTO_SCHEDULE_MAX_S,
  LINE_WATCH_FILE,
  LINE_WATCH_MAX_WORDS,
  LINE_WATCH_DEFAULT_LIMIT,
  LINE_WATCH_LIMIT_MAX,
  LINE_WATCH_DEFAULT_INTERVAL_MIN,
  LINE_WATCH_INTERVAL_MAX_MIN,
  LINE_WATCH_SENT_MAX,
  LINE_SEARCH_PAGE_SIZE,
  LINE_SEARCH_QUERY_MAX_BYTES
}
