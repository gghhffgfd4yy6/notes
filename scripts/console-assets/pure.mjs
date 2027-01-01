// scripts/console-assets/pure.mjs —— 控制台纯函数（无 DOM、无第三方依赖）。
//
// 单独成 ESM 模块的目的：前端 app.js 直接 import；Node 侧测试用 dynamic import 做行为断言，
// 不必从 app.js 源码里截字符串再 eval（SonarCloud S1523 视动态执行代码为 Critical Vulnerability）。
// 这里只放可注入时钟/纯输入的判定，任何 DOM 或 fetch 逻辑都不要进来。

import { SHANGHAI_OFFSET_MS } from './constants.js'

export const DAY_MS = 1000 * 60 * 60 * 24

// 回到顶部的滚动方式（v3.321）：开了「减少动效」或宿主没有 scrollBehavior（老 Safari）时
// 返回 null，调用方走 window.scrollTo(0, 0) 瞬时回顶；否则返回 'smooth'。
// 动效开关的纯判定（v3.360）：系统开了「减少动效」就一律不动。
// 单独抽出来是为了能被 Node 直接测（motion.js 依赖 DOM，测不了行为）。
export function motionAllowed (matches) {
  return matches !== true
}

export function backToTopBehavior (reduceMotion, supportsSmooth) {
  return reduceMotion || !supportsSmooth ? null : 'smooth'
}

// 键盘导航把列表项滚进内层滚动框：返回要加到 box.scrollTop 上的增量（负 = 向上）。
// 只做矩形比较与差值、不碰 DOM ⇒ Node 侧可直接行为断言；组件里的 scrollIntoBox()
// 负责 focus({preventScroll:true}) 再把这个增量写回 scrollTop。
// 项比框还高时（elTop < boxTop 且 elBottom > boxBottom）以顶边为准：滚动后至少看得到首行。
export function scrollDeltaInto (elRect, boxRect) {
  if (elRect.top < boxRect.top) return elRect.top - boxRect.top
  if (elRect.bottom > boxRect.bottom) return elRect.bottom - boxRect.bottom
  return 0
}

// 切页用浏览器原生 View Transitions 的能力判定（淡入淡出，零依赖）。
// 三个条件缺一不可：宿主真的实现了 startViewTransition、动效开关为真、根元素在
// （root 快照要挂到 documentElement 上，没有它调用会直接抛）。同名的非函数值也算没有：
// 有些 polyfill/壳浏览器会塞个占位属性，`in` 判断会被骗过去。
// 判定收在这一个出口，调用方只有「原生过渡 / 直接换页」两条路，不必到处 try/catch 或嗅探 UA。
export function canViewTransition (doc, motionOK) {
  return Boolean(doc) && typeof doc.startViewTransition === 'function' &&
    motionOK === true && Boolean(doc.documentElement)
}

// 用一次原生 View Transition 包住「引起主内容重渲染」的那一下（同步触发渲染在回调里跑）。
// 拿不到能力（或用户关了动效）就直接 apply(false) 同步渲染：同一条出口，调用方不必分支。
//
// 为什么回调是 async + 微任务，而不是 rAF：preact 的 setState 在**微任务**里 flush
// （standalone 包的 defer = Promise.prototype.then.bind(Promise.resolve())），所以
// setState 之后 await 一次微任务，续体一定排在这次 flush 后面，DOM 已是新页；浏览器随后
// 抓「新页」快照才对。千万别换成 `await new Promise(r => requestAnimationFrame(r))`：
// 过渡的 DOM update 阶段渲染管线在等这个回调，rAF 被饿死、永远不来，Chrome 4s 后直接
// 「Transition was aborted because of timeout in DOM update」——过渡整段没了，页面还卡 4s
// （已在真实 Chrome 里实测复现）。等待里不碰帧、不碰定时器，就不会有这种死锁。
//
// 约定：
// - apply 只会被调用一次（浏览器中途 abort 或回调被重复触发都不补渲染），入参 true 表示
//   这次渲染由过渡驱动（页面级入场动画据此让位，避免两套淡入叠在一起）。
// - transition.finished 只挂一个吞掉的 catch，**不 await**：连点会 abort 上一段过渡，
//   那是预期路径，等它会把点击卡住，也不该在控制台刷「未处理拒绝」。
// - 更新回调里的异常不吞：updateCallbackDone 不做任何 catch，让它照常冒到
//   console / 错误上报；startViewTransition 自己同步抛错时才补一次普通渲染（切页不能因为
//   过渡起不来而停在旧页）。
// 触摸设备上不用 View Transitions（v3.377）：Android Chrome 的快照管线在切页时会偶发
// 整屏白帧（真机录屏实测 2 帧 ≈66ms，白到连标签栏都没有；根元素补底色后依旧复现）。
// 这里按 `(pointer: fine)` 判定：桌面留着原生交叉淡入，手机/平板退回页面级 CSS 淡入
// （enter()，只动 opacity，不经过快照，不会再白）。判定注不进去时按「不支持」保守处理。
function finePointer (doc) {
  try {
    const view = doc && doc.defaultView
    if (!view || typeof view.matchMedia !== 'function') return false
    // 主指针是精确指针、且设备上**没有任何**触摸指针：触屏笔记本（pointer: fine + any-pointer: coarse）
    // 一样会用手点，快照白帧照样出现，所以必须两个条件同时成立。
    return view.matchMedia('(pointer: fine)').matches === true &&
      view.matchMedia('(any-pointer: coarse)').matches === false
  } catch (e) {
    return false
  }
}

export function runViewTransition (doc, motionOK, apply) {
  if (typeof apply !== 'function') return null
  if (!canViewTransition(doc, motionOK) || !finePointer(doc)) {
    apply(false)
    return null
  }
  let rendered = false
  const renderOnce = (viaTransition) => {
    if (rendered) return
    rendered = true
    apply(viaTransition)
  }
  let transition = null
  try {
    transition = doc.startViewTransition(async () => {
      renderOnce(true)
      // 两次微任务：第一个让 preact 的 flush 先跑；第二个兜住「渲染里又 setState
      // 再排一次 flush」（切页后 layout effect 补状态就是这种形态）。
      await Promise.resolve()
      await Promise.resolve()
    })
  } catch (e) {
    renderOnce(false)
    return null
  }
  if (transition) {
    // 不阻塞：连点时旧的那段会被 skip / abort，ready 与 finished 都会拒绝——都属预期路径，
    // 只挂空 catch。绝不能 await（会把点击卡住），也不能让它们变成未处理拒绝刷满控制台。
    // 更新回调自己抛的异常走 updateCallbackDone，这里刻意不碰，照常冒到 console / 错误上报。
    for (const key of ['ready', 'finished']) {
      const p = transition[key]
      if (p && typeof p.catch === 'function') p.catch(() => {})
    }
  }
  return transition || null
}

// 配置页「过滤规则」块的数据口径（v3.312）：显示**实际生效值**，而不是只读代码默认。
// 背景：过滤规则页写的是覆盖文件 filter-rules.json，配置页原先只读 Config.filter ⇒
// 保存成功后两页对不上（用户看到「已保存」，配置页仍全空）。
// 口径与 FilterStore.mergeActiveFilter 一致：覆盖文件优先、缺字段回代码默认（不是置空）。
// overridden 的语义是「该字段由覆盖文件显式提供」——即便值与代码默认相同也算（覆盖文件把它
// 钉住了，后续版本改默认时该实例不会跟随）；只有「文件里没这个键」才回落到默认且不挂徽章。
// 过滤规则保存候选（v3.359）：服务端保存是「整份替换」，所以候选 = 覆盖文件里**已有**的
// 字段 + 本次**改动**的字段（同名字段以本次输入为准）；两者都不是的字段仍不提交——缺字段的
// 语义是「回代码默认」，把当前生效值整份写进去会把代码默认钉死，后续版本改默认时收不到。
// 只提交改动字段则会删掉覆盖文件里原有的其他字段（这就是被修掉的 bug），故两段都不能省。
export function filterOverrideFields (override, fieldNames) {
  const src = override && typeof override === 'object' && !Array.isArray(override) ? override : {}
  const out = {}
  for (const name of Array.isArray(fieldNames) ? fieldNames : []) {
    if (typeof src[name] === 'string') out[name] = src[name]
  }
  return out
}

// GET 载荷 → 「覆盖文件里已落盘的字段」映射（保存候选的 override 入参）。
// 两种响应形态都认：① 旧视图/直传形态 `{ override: {字段: 正文} }`；② F4 的 `?view=merged`
// 形态——没有 `override` 键，只有 `overrideFields`（字段名清单）与 `filter`（合并后的生效值，
// 同一次读盘同源），值就取 `filter[name]`。两种都取不到才是 `{}`（覆盖文件不存在 / 一个字段
// 都没写）。入参必须是**整份载荷**：传 `data.override` 子对象或裸 map 会恒得 `{}`，保存时
// 覆盖文件里其它已落盘字段就被静默删掉（v3.359 的那类数据丢失）。
export function filterOverrideFrom (data, fieldNames) {
  const names = Array.isArray(fieldNames) ? fieldNames : []
  const direct = filterOverrideFields(data && data.override, names)
  if (Object.keys(direct).length > 0) return direct
  const declared = data && Array.isArray(data.overrideFields) ? data.overrideFields : []
  const src = data && data.filter && typeof data.filter === 'object' && !Array.isArray(data.filter) ? data.filter : {}
  const out = {}
  for (const name of declared) {
    if (names.includes(name) && typeof src[name] === 'string') out[name] = src[name]
  }
  return out
}

export function buildSaveCandidate (override, dirtyFields, draft, fieldNames) {
  const candidate = filterOverrideFields(override, fieldNames)
  const src = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {}
  for (const name of Array.isArray(dirtyFields) ? dirtyFields : []) {
    if (src[name] === undefined) continue
    candidate[name] = String(src[name])
  }
  return candidate
}

// ── F4：草稿增量（只存 dirty 字段）与超大字段分页 ─────────────────────────────
// 草稿：旧实现每 500 ms 把 11 个字段全量 JSON.stringify 进 localStorage。11 个字段全按
// perField 上限填满时正文 333,192 码元、草稿 filter JSON 333,410 码元（UTF-8 999,794 B），
// 叠上「服务器那份草稿 + 首屏快照」三份也只有 ≈1.0 M 码元、约占 5M 码元配额的 20%——增量
// 是为配额留余量，也省掉每 500 ms 的全量序列化（只改 pingbitime 时补丁 18 字节、整条值 81 字节）。
// 口径：只存「与已生效值不同」的字段（keys 是白名单里的字段名，值是完整正文）；恢复时
// 以**当前 revision 的生效值**为底合并——草稿的 baseRevision 必须等于当前 revision 才会
// 被采用（applyLoaded 的 usable 过滤），所以合并底永远与写草稿时同源。
export function filterDraftPatch (base, draft, fieldNames) {
  const names = Array.isArray(fieldNames) ? fieldNames : []
  const src = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {}
  const prev = base && typeof base === 'object' && !Array.isArray(base) ? base : {}
  const patch = {}
  for (const name of names) {
    if (typeof src[name] !== 'string') continue
    const before = prev[name] === undefined || prev[name] === null ? '' : String(prev[name])
    if (src[name] !== before) patch[name] = src[name]
  }
  return patch
}

// 合并（补丁优先）：缺的字段回**底**里的值，再缺按空串——绝不把 undefined 塞进 textarea。
export function mergeFilterDraft (base, patch, fieldNames) {
  const names = Array.isArray(fieldNames) ? fieldNames : []
  const prev = base && typeof base === 'object' && !Array.isArray(base) ? base : {}
  const add = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const out = {}
  for (const name of names) {
    if (typeof add[name] === 'string') out[name] = add[name]
    else out[name] = prev[name] === undefined || prev[name] === null ? '' : String(prev[name])
  }
  return out
}

// ── 临时屏蔽词（TTL）纯函数：时钟/到期/行增删/分组/plan ─────────────────────────
// 控制台不信任浏览器时钟：GET 的 ttl.serverNow 作为基准、响应到达时刻作为本地锚点，
// 之后按本地流逝时间外推（304 时沿用旧锚点，serverNow 不变也只是继续外推）。
export const TTL_MIN_MS = 60 * 60 * 1000
export const TTL_MAX_MS = 365 * DAY_MS
const TTL_LINE_SPLIT_CAPTURE_RE = /(<br\s*\/?>|\r\n|\r|\n)/

export function ttlServerNow (serverNow, receivedAtLocal, localNow) {
  const base = Number(serverNow)
  const received = Number(receivedAtLocal)
  const local = Number(localNow)
  if (!Number.isFinite(base) || base <= 0) return 0
  if (!Number.isFinite(received) || received <= 0 || !Number.isFinite(local)) return Math.floor(base)
  return Math.floor(base + Math.max(0, local - received))
}

export function ttlExpiryFromDays (nowMs, days) {
  const now = Number(nowMs)
  const n = Number(days)
  if (!Number.isFinite(now) || now <= 0 || !Number.isFinite(n) || n <= 0) return null
  const out = Math.floor(now) + Math.round(n * DAY_MS)
  return Number.isSafeInteger(out) ? out : null
}

// 指定日期按北京时间当天结束（23:59:59.999）到期。
export function ttlCustomDateExpiry (dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr == null ? '' : dateStr).trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const probe = new Date(Date.UTC(y, mo - 1, d))
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null
  return Date.UTC(y, mo - 1, d, 23, 59, 59, 999) - SHANGHAI_OFFSET_MS
}

export function ttlResolveCustomExpiry (input) {
  const opts = input && typeof input === 'object' ? input : {}
  const dateRaw = opts.date === undefined || opts.date === null ? '' : String(opts.date).trim()
  const daysRaw = opts.days === undefined || opts.days === null ? '' : String(opts.days).trim()
  if (dateRaw !== '') {
    const expiresAt = ttlCustomDateExpiry(dateRaw)
    if (expiresAt === null) return { ok: false, error: 'invalid_date' }
    return { ok: true, expiresAt }
  }
  if (daysRaw !== '') {
    const days = Number(daysRaw)
    if (!Number.isFinite(days) || days <= 0) return { ok: false, error: 'invalid_days' }
    const nowMs = Number(opts.nowMs)
    if (!Number.isFinite(nowMs) || nowMs <= 0) return { ok: false, error: 'invalid_now' }
    const expiresAt = ttlExpiryFromDays(nowMs, days)
    if (expiresAt === null) return { ok: false, error: 'invalid_days' }
    return { ok: true, expiresAt }
  }
  return { ok: false, error: 'empty' }
}

export function ttlExpiryProblem (expiresAt, nowMs) {
  const at = Number(expiresAt)
  const now = Number(nowMs)
  if (!Number.isSafeInteger(at) || at <= 0 || !Number.isFinite(now)) return 'invalid'
  const remain = at - now
  if (remain < TTL_MIN_MS) return 'too_soon'
  if (remain > TTL_MAX_MS) return 'too_far'
  return null
}

export function ttlRemainingDays (expiresAt, nowMs) {
  const at = Number(expiresAt)
  const now = Number(nowMs)
  if (!Number.isFinite(at) || !Number.isFinite(now)) return 0
  return Math.max(0, Math.ceil((at - now) / DAY_MS))
}

export function ruleLineKey (line) {
  return String(line == null ? '' : line).trim().toLowerCase()
}

export function filterFieldHasRuleLine (value, line) {
  const key = ruleLineKey(line)
  if (key === '') return false
  const text = value === undefined || value === null ? '' : String(value)
  if (text === '') return false
  for (const raw of text.split(TTL_LINE_SPLIT_CAPTURE_RE)) {
    if (raw !== '' && ruleLineKey(raw) === key) return true
  }
  return false
}

export function addRuleLineToValue (value, line) {
  const raw = String(line == null ? '' : line).trim()
  if (raw === '') return value === undefined || value === null ? '' : String(value)
  const text = value === undefined || value === null ? '' : String(value)
  if (text.trim() === '') return raw
  if (filterFieldHasRuleLine(text, raw)) return text
  if (/(<br\s*\/?>|\r\n|\r|\n)\s*$/.test(text)) return text + raw
  const m = TTL_LINE_SPLIT_CAPTURE_RE.exec(text)
  return text + (m ? m[1] : '\n') + raw
}

// 与存储层 stripRuleLinesByKeySet 同一重建口径：删行后按「上一个保留行自己的分隔符」重连，
// 不把未动的行统一归一成换行（否则增删临时行会漂移永久规则正文）。
export function removeRuleLineFromValue (value, line) {
  const key = ruleLineKey(line)
  if (key === '') return value === undefined || value === null ? '' : String(value)
  const text = value === undefined || value === null ? '' : String(value)
  if (text === '') return text
  const pieces = text.split(TTL_LINE_SPLIT_CAPTURE_RE)
  const kept = []
  let removed = 0
  for (let i = 0; i < pieces.length; i += 2) {
    const raw = pieces.at(i)
    const sepAfter = i + 1 < pieces.length ? pieces.at(i + 1) : ''
    if (ruleLineKey(raw) === key) { removed += 1; continue }
    kept.push({ line: raw, sepAfter })
  }
  if (removed === 0) return text
  let out = ''
  for (let i = 0; i < kept.length; i += 1) {
    if (i > 0) out += kept.at(i - 1).sepAfter
    out += kept.at(i).line
  }
  return out
}

export function ttlGroupEntries (entries, nowMs) {
  const now = Number(nowMs)
  const list = Array.isArray(entries) ? entries : []
  const map = new Map()
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const field = typeof e.field === 'string' ? e.field : ''
    const line = typeof e.line === 'string' ? e.line.trim() : ''
    const expiresAt = Number(e.expiresAt)
    const createdAt = Number(e.createdAt)
    if (field === '' || line === '' || !Number.isFinite(expiresAt)) continue
    const key = `${ruleLineKey(line)}\u0000${expiresAt}`
    let g = map.get(key)
    if (!g) {
      g = {
        key,
        line,
        expiresAt,
        createdAt: Number.isFinite(createdAt) ? createdAt : expiresAt,
        fields: [],
        entries: []
      }
      map.set(key, g)
    } else if (Number.isFinite(createdAt) && createdAt < g.createdAt) {
      g.createdAt = createdAt
    }
    if (!g.fields.includes(field)) g.fields.push(field)
    g.entries.push({ field, line, createdAt: Number.isFinite(createdAt) ? createdAt : expiresAt, expiresAt })
  }
  const out = [...map.values()].map((g) => ({ ...g, expired: Number.isFinite(now) && now >= g.expiresAt }))
  out.sort((a, b) => {
    if (a.expired !== b.expired) return a.expired ? 1 : -1
    if (a.expired) return (b.expiresAt - a.expiresAt) || a.line.localeCompare(b.line)
    return (a.expiresAt - b.expiresAt) || a.line.localeCompare(b.line)
  })
  return out
}

export function ttlPruneExpiredLines (filter, entries, nowMs) {
  if (!filter || typeof filter !== 'object' || !Array.isArray(entries)) return filter
  const now = Number(nowMs)
  if (!Number.isFinite(now) || now <= 0) return filter
  const next = { ...filter }
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (!(Number(entry.expiresAt) <= now)) continue
    const field = typeof entry.field === 'string' ? entry.field : ''
    const curValue = Reflect.get(next, field)
    if (!curValue || typeof curValue !== 'string') continue
    Reflect.set(next, field, removeRuleLineFromValue(curValue, entry.line))
  }
  return next
}

// POST /draft 的 ttl 严格白名单：只回 {schema:1, entries}，剥掉 GET 载荷里的 serverNow 等额外键；
// 无有效条目时返回 undefined（调用方省略该键，绝不回传 null）。
export function ttlDraftEntriesPayload (entries, nowMs) {
  if (!Array.isArray(entries)) return undefined
  const now = Number(nowMs)
  if (!Number.isFinite(now) || now <= 0) return undefined
  const active = entries
    .filter((e) => e && typeof e === 'object' && Number(e.expiresAt) > now)
    .map((e) => ({ field: e.field, line: e.line, createdAt: e.createdAt, expiresAt: e.expiresAt }))
  return active.length > 0 ? { schema: 1, entries: active } : undefined
}

export function ttlAddPlan (input) {
  const opts = input && typeof input === 'object' ? input : {}
  const srcFilter = opts.filter && typeof opts.filter === 'object' && !Array.isArray(opts.filter) ? opts.filter : {}
  const line = typeof opts.line === 'string' ? opts.line.trim() : ''
  if (line === '') return { ok: false, code: 'empty_line' }
  if (TTL_LINE_SPLIT_CAPTURE_RE.test(line)) return { ok: false, code: 'multiline' }
  const fields = Array.isArray(opts.fields)
    ? opts.fields.filter((f, i, a) => typeof f === 'string' && f !== '' && a.indexOf(f) === i)
    : []
  if (fields.length === 0) return { ok: false, code: 'no_fields' }
  const expiresAt = Number(opts.expiresAt)
  const nowMs = Number(opts.nowMs)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return { ok: false, code: 'invalid_expires' }
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) return { ok: false, code: 'invalid_now' }
  const entriesInput = Array.isArray(opts.entries) ? opts.entries : []
  const entriesNext = entriesInput
    .filter((e) => e && typeof e === 'object' && typeof e.field === 'string' && typeof e.line === 'string' && Number.isFinite(Number(e.expiresAt)))
    .map((e) => ({ ...e }))
  const filterNext = { ...srcFilter }
  const conflicts = []
  const addedFields = []
  const extendedFields = []
  const key = ruleLineKey(line)
  for (const field of fields) {
    const rawValue = Reflect.get(filterNext, field)
    const value = typeof rawValue === 'string' ? rawValue : ''
    const idx = entriesNext.findIndex((e) => e.field === field && ruleLineKey(e.line) === key)
    const hasLine = filterFieldHasRuleLine(value, line)
    if (idx >= 0) {
      const cur = entriesNext.at(idx)
      const created = Number.isFinite(Number(cur.createdAt)) && Number(cur.createdAt) > 0 ? Number(cur.createdAt) : nowMs
      const oldExpiresAt = Number(cur.expiresAt)
      if (expiresAt > oldExpiresAt) {
        entriesNext.splice(idx, 1, { field, line, createdAt: created, expiresAt })
        extendedFields.push(field)
      }
      if (!hasLine) {
        Reflect.set(filterNext, field, addRuleLineToValue(value, line))
        addedFields.push(field)
      }
    } else {
      if (hasLine) { conflicts.push(field); continue }
      Reflect.set(filterNext, field, addRuleLineToValue(value, line))
      entriesNext.push({ field, line, createdAt: nowMs, expiresAt })
      addedFields.push(field)
    }
  }
  if (conflicts.length > 0) return { ok: false, code: 'permanent_conflict', fields: conflicts }
  return {
    ok: true,
    filter: filterNext,
    ttl: { schema: 1, entries: entriesNext },
    fields,
    addedFields,
    extendedFields,
    changed: addedFields.length > 0 || extendedFields.length > 0,
    expiresAt
  }
}

export function ttlRenewTargetByDays (currentExpiresAt, nowMs, days) {
  const cur = Number(currentExpiresAt)
  const now = Number(nowMs)
  const n = Number(days)
  if (!Number.isFinite(cur) || !Number.isFinite(now) || !Number.isFinite(n) || n <= 0) return null
  const base = Math.max(cur, now)
  const out = Math.floor(base) + Math.round(n * DAY_MS)
  return Number.isSafeInteger(out) ? out : null
}

export function ttlRenewTargetFromDate (currentExpiresAt, dateMs) {
  const cur = Number(currentExpiresAt)
  const at = Number(dateMs)
  if (!Number.isFinite(cur) || !Number.isFinite(at) || at <= 0) return null
  return Math.max(cur, Math.floor(at))
}

function ttlGroupKeySet (group) {
  const out = new Set()
  if (!group || typeof group !== 'object') return out
  const entries = Array.isArray(group.entries) ? group.entries : []
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue
    if (typeof e.field === 'string' && typeof e.line === 'string') out.add(`${e.field}\u0000${ruleLineKey(e.line)}`)
  }
  if (out.size === 0 && typeof group.line === 'string' && Array.isArray(group.fields)) {
    for (const field of group.fields) {
      if (typeof field === 'string') out.add(`${field}\u0000${ruleLineKey(group.line)}`)
    }
  }
  return out
}

export function ttlDropGroupEntries (entries, group) {
  const want = ttlGroupKeySet(group)
  const list = Array.isArray(entries) ? entries : []
  const kept = []
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const key = `${e.field}\u0000${ruleLineKey(e.line)}`
    if (want.has(key)) continue
    kept.push({ ...e })
  }
  return { schema: 1, entries: kept }
}

export function ttlRenewEntriesForGroup (entries, group, nextExpiresAt) {
  const want = ttlGroupKeySet(group)
  const target = Number(nextExpiresAt)
  const list = Array.isArray(entries) ? entries : []
  let changed = false
  const kept = []
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const key = `${e.field}\u0000${ruleLineKey(e.line)}`
    if (want.has(key) && Number.isFinite(target) && target > Number(e.expiresAt)) {
      kept.push({ ...e, expiresAt: Math.floor(target) })
      changed = true
    } else {
      kept.push({ ...e })
    }
  }
  return { ttl: { schema: 1, entries: kept }, changed }
}

export function ttlDeletePlan (input) {
  const opts = input && typeof input === 'object' ? input : {}
  const group = opts.group && typeof opts.group === 'object' ? opts.group : null
  const line = group && typeof group.line === 'string' ? group.line.trim() : ''
  const fields = group && Array.isArray(group.fields)
    ? group.fields.filter((f, i, a) => typeof f === 'string' && f !== '' && a.indexOf(f) === i)
    : []
  if (!group || line === '' || fields.length === 0) return { ok: false, code: 'invalid_group' }
  const srcFilter = opts.filter && typeof opts.filter === 'object' && !Array.isArray(opts.filter) ? opts.filter : {}
  const filterNext = { ...srcFilter }
  for (const field of fields) {
    const rawValue = Reflect.get(filterNext, field)
    const value = typeof rawValue === 'string' ? rawValue : ''
    Reflect.set(filterNext, field, removeRuleLineFromValue(value, line))
  }
  return { ok: true, filter: filterNext, ttl: ttlDropGroupEntries(opts.entries, group), fields }
}

// ── F4：超大字段分页的阈值 ────────────────────────────────────────────────────
// 「该不该分页」必须是可直测的纯函数：阈值与判据留在组件里只能靠 AST 存在性断言，
// 把 `paged = false` 或阈值抬到 100 MiB 都照样全绿（实测过）。口径按**码元**（String.length），
// 与 `limits.perField[].chars` 同单位：等于阈值不分页，多一个码元就分页。
export const FILTER_FIELD_PAGED_CHARS = 100 * 1024
export const FILTER_FIELD_PAGE_LINES = 2000
export function shouldPageField (value, chars = FILTER_FIELD_PAGED_CHARS) {
  const text = value === undefined || value === null ? '' : String(value)
  const limit = Number.isSafeInteger(chars) && chars >= 0 ? chars : FILTER_FIELD_PAGED_CHARS
  return text.length > limit
}

// 超大字段的只读分页：一页 linesPerPage 行，页码越界夹回有效区间（不抛错——页面永远画得出来）。
// 只切不改：页内每行原样返回（调用方按 '\n' 拼成只读预览），切分同时吃掉 \r\n / \r —— 服务端
// 存下来的多行规则两种行尾都可能出现，不归一会在预览里留下看不见的 \r。
// 空文本按 1 行 1 页处理，start/end 是给「第 a–b 行 / 共 n 行」用的 1 基行号。
export function fieldPageOf (text, page, linesPerPage) {
  const size = Number.isSafeInteger(linesPerPage) && linesPerPage > 0 ? linesPerPage : 2000
  const all = String(text === undefined || text === null ? '' : text).split(/\r\n|\r|\n/)
  const total = all.length
  const pages = Math.max(1, Math.ceil(total / size))
  const want = Number.isSafeInteger(page) && page > 0 ? page : 0
  const current = Math.min(want, pages - 1)
  const from = current * size
  const to = Math.min(total, from + size)
  return { lines: all.slice(from, to), total, pages, page: current, start: from + 1, end: to }
}

export function effectiveFilterRows (configFilter, activeFilter) {
  const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  const base = isPlain(configFilter) ? configFilter : {}
  const active = isPlain(activeFilter) ? activeFilter : null
  const norm = (v) => (v === undefined || v === null ? '' : String(v))
  const has = (k) => Boolean(active) && Object.hasOwn(active, k)
  const keys = Object.keys(base)
  if (active) for (const k of Object.keys(active)) if (!keys.includes(k)) keys.push(k)
  return keys.map((key) => ({
    key,
    value: norm(has(key) ? active[key] : base[key]),
    overridden: has(key),
    differs: has(key) && norm(active[key]) !== norm(base[key])
  }))
}

// 过滤规则页「覆盖文件损坏」红条的**降级说明**（I2/F4-1 返工 R3）。文案必须描述代码里真实的链路：
// 运行侧读不到覆盖文件时，先读进程内缓存，再读持久 LKG `<缓存目录>/filter-rules.lastgood.json`，
// 两者都没有才回代码默认。旧文案写的是「先进程内缓存、只在首次加载就坏时才回退默认」——那正是本
// item 修掉的旧机制（控制台 auto-run 每轮都是新进程，进程内缓存等于不存在）。
// 光有「已降级」不够——用户要知道规则**现在到底还在不在**，所以由运行侧 applied 快照分三态：
//   · lastGoodUsed=true：最近一轮沿用了上次合法规则（规则没变，但必须尽快修）；
//   · 上一轮就是 corrupt 而没沿用：确实回退代码默认（规则可能被放宽/收紧，最危险）；
//   · 上一轮正常 / 还没有快照：降级还没发生，不得冒充「已回退代码默认」。
// 入参全部来自 GET /api/config/filter（lastGoodUsed 只认运行侧 applied.json），控制台进程自己读文件的
// 结果不得用来推断运行侧状态。
export function filterCorruptNotice ({ appliedSource, appliedRevision, lastGoodUsed } = {}) {
  const rev = Number.isSafeInteger(appliedRevision) && appliedRevision >= 0 ? appliedRevision : null
  const tail = '（不清 _f、不推进过滤 hash）'
  if (lastGoodUsed === true) {
    return `运行侧最近一轮沿用上次合法规则（持久 LKG${rev === null ? '' : ` r${rev}`}），未回退代码默认${tail}。`
  }
  if (appliedSource === 'corrupt') {
    return `运行侧最近一轮没有可用的 LKG，已回退代码默认——规则与上次合法版本不同，请尽快修复${tail}。`
  }
  const lead = appliedSource ? '运行侧最近一轮仍是正常加载（尚未遇到降级）' : '运行侧还没有生效快照'
  return `${lead}；真的读不到覆盖文件时会先试进程内缓存、再试持久 LKG <缓存目录>/filter-rules.lastgood.json，都没有才回退代码默认${tail}。`
}

// 配置页过滤规则块的副标题（v3.312）。把「已保存」与「已生效」分开：
// 覆盖文件可能在上一轮跑完之后才保存 ⇒ 页面显示保存的规则（下一轮生效），但不得
// 把文件 revision 说成「已生效」——那会让用户以为本轮已经换规则。
// changedCount 只数「与代码默认不同」的字段（覆盖文件常把未改字段也一并钉住，
// 把「文件里有这个键」当成「改过」会让 11 项全算覆盖，反而看不出真正改了什么）。
export function filterSourceNote (effData, rowCount, changedCount) {
  if (!effData || !Number.isSafeInteger(rowCount)) return ''
  if (effData.source === 'corrupt') return `${rowCount} 项 · 覆盖文件损坏，显示降级值`
  if (effData.source !== 'override') return `${rowCount} 项 · 来自代码默认（未建覆盖文件）`
  const rev = Number.isSafeInteger(effData.revision) ? effData.revision : 0
  const appliedRev = effData.applied && Number.isSafeInteger(effData.applied.revision) ? effData.applied.revision : null
  if (appliedRev !== rev) {
    const tail = appliedRev === null ? '尚未跑过' : `本轮仍用 rev ${appliedRev}`
    return `${rowCount} 项 · 已保存 rev ${rev}（下一轮生效，${tail}）`
  }
  return `${rowCount} 项 · 生效 rev ${rev}（覆盖文件）${changedCount > 0 ? ` · ${changedCount} 项与默认不同` : ''}`
}

// 「多久以前」：负数（时钟漂移/文件时间在未来）按 0 处理，显示「刚刚」。
export function fmtAge (ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const min = Math.floor(Math.max(0, ms) / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

// 日报日期相对今天：日报状态只在跑过一轮后更新，凌晨打开时「今日日报 10-17」会误导
// （今天已经是 10-18）。统一按 Asia/Shanghai 日历日算，与服务端 today/run.log 同口径。
export function relDay (dateStr, nowMs = Date.now()) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return ''
  const [y, m, d] = dateStr.split('-').map(Number)
  const target = Date.UTC(y, m - 1, d)
  const now = new Date(Number(nowMs) + SHANGHAI_OFFSET_MS)
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const gap = Math.round((today - target) / DAY_MS)
  if (!Number.isFinite(gap) || gap < 0) return ''
  if (gap === 0) return '今天'
  if (gap === 1) return '昨天'
  return `${gap} 天前`
}

// 缓存写入状态：ageText 用于展示，stale 只在超过 24h 时为真。
// 语义边界：push.json 在每轮保存时都会写入（含全量去重轮），但它不是推送心跳的替代品——
// 文案只陈述「超过 24 小时未写入缓存」，不推断链路断没断（调度暂停同样会造成该状态）。
export function cacheWriteInfo (mtimeMs, nowMs = Date.now()) {
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) {
    return { ageMs: null, ageText: '', stale: false }
  }
  const ageMs = Math.max(0, Number(nowMs) - mtimeMs)
  return { ageMs, ageText: fmtAge(ageMs), stale: ageMs > DAY_MS }
}

// 控制台生命周期行（v3.307）：重启/切分支时控制台自己写的「控制台停止：任务 …」不是
// 推送轮次失败。旧口径把它算进「异常」，实测 178 行日志里 123 条异常有 119 条是它，
// 真异常只剩 4 条——默认异常视图必须去掉这类噪声，另设「控制台」筛选保留可查。
export function isConsoleLifecycleLine (line) {
  return typeof line === 'string' && line.includes('控制台停止：任务 #')
}

// 日志异常口径：ERROR/ALERT/WARN、中文「失败」与 failed>0 摘要行都算异常。
// 控制台生命周期行不算（它只是一个任务被停止，不是这一轮运行失败）。
export function isIssueLogLine (line) {
  if (typeof line !== 'string') return false
  if (isConsoleLifecycleLine(line)) return false
  return /(^|\s)(ERROR|ALERT|WARN)\b/.test(line) || line.includes('失败') || /failed=[1-9]/.test(line)
}

// 单行分类（v3.307 日志级别筛选）：console 优先于 error——「控制台停止」行虽然带 ERROR
// 前缀，但语义是控制台生命周期，不能混进「错误」视图（否则异常降噪白做）。
export function logLineKind (line) {
  if (typeof line !== 'string') return 'info'
  if (isConsoleLifecycleLine(line)) return 'console'
  if (/(^|\s)ALERT\b/.test(line)) return 'alert'
  if (/(^|\s)ERROR\b/.test(line)) return 'error'
  if (/(^|\s)WARN\b/.test(line)) return 'warn'
  if (/total=\d+ dedup=\d+/.test(line)) return 'summary'
  return 'info'
}

// 行级着色（v3.317）：ERROR 红、ALERT/WARN 琥珀，其余不着色（'bad' | 'warn' | ''）。
// 控制台生命周期行虽是 ERROR 前缀，但语义是「任务被停掉」，与「异常」口径一致不着色
// （否则每次重启满屏红，正是 v3.307 降噪要去掉的那类噪声）。
export function logLineTone (line) {
  const kind = logLineKind(line)
  if (kind === 'error') return 'bad'
  if (kind === 'alert' || kind === 'warn') return 'warn'
  return ''
}

// 把一段文本按关键字切成 [文本, 是否命中] 片段，交给 <mark> 渲染（v3.317 日志行、v3.328 推送记录标题/正文共用）。
// 大小写不敏感，但绝不拼 innerHTML——用户输入只作为文本节点插入（XSS 面为零）。
// v3.328 两处边界：
// ① maxHits：超长正文里同一个词可能出现上千次，每个命中一个 <mark> 会把「展开」卡住几秒；
//    只切前 maxHits 处，之后的文本整段按普通片段返回（渲染上限，不影响命中总数）。
// ② 小写后长度会变（如 'İ' → 'i̇'）时不再整段放弃高亮：服务端是按小写文本筛的，
//    放弃会让卡片「匹配却没有一个黄块」。改为给小写码元记原文下标，命中区间映射回原文。
export function splitHits (line, kw, maxHits = Infinity) {
  if (typeof line !== 'string' || line.length === 0 || kw === '') return [[line, false]]
  let lower = line.toLowerCase()
  let map = null
  if (lower.length !== line.length) {
    map = []
    let rebuilt = ''
    for (let i = 0; i < line.length; i++) {
      const ch = line[i].toLowerCase()
      for (let k = 0; k < ch.length; k++) map.push(i)
      rebuilt += ch
    }
    lower = rebuilt
  }
  // 先收命中区间（原文下标），相邻/重叠的合并：一个原文字符可能摊成多个小写码元。
  // maxHits 按「命中次数」计，不按合并后的区间数——否则连续命中会并成一段、永远到不了上限。
  const ranges = []
  let from = 0
  let hits = 0
  let at = lower.indexOf(kw, from)
  while (at !== -1 && hits < maxHits) {
    const start = map ? map[at] : at
    const end = map ? map[at + kw.length - 1] + 1 : at + kw.length
    const last = ranges[ranges.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else ranges.push([start, end])
    hits += 1
    from = at + kw.length
    at = lower.indexOf(kw, from)
  }
  if (ranges.length === 0) return [[line, false]]
  const out = []
  let pos = 0
  for (const [start, end] of ranges) {
    if (start > pos) out.push([line.slice(pos, start), false])
    out.push([line.slice(start, end), true])
    pos = end
  }
  if (pos < line.length) out.push([line.slice(pos), false])
  return out
}

// 线报搜索面板的结果区渲染决策（C7-002）。
// 调用方的 `live` 必须已经过 q 校验（A 的结果不得挂到 B 下面），这里只管「这一帧画什么」：
//   prompt   还没输关键词
//   results  本次 req 的成功结果已到
//   upstream 本次 req 得到上游错误
//   stale    本次结果还没到，但手上有上一份成功结果 → 继续画它（stale-while-revalidate）
//   skeleton 一份结果都没有（首次搜索）
//   error    这次加载失败（loader 给了 err）
// 注意：`live` 非空时 `err` 也可能同时存在——同 q 的刷新/翻页失败时 loader 保留旧 data，这里仍返回
// 'results'；那次失败是否可见由 searchRefreshError 决定。别再把它「优化」成 err 优先：那会整块卸载
// 旧结果（C7-002 的原始 bug），而漏掉 searchRefreshError 则是这次返工修的静默吞错。
// `prev` 只用于占位：换词/翻页时 req 一变 live 立刻为 null，旧实现五个体渲染分支一个都不命中，
// 结果区整块卸载（先一帧空白再 3 行骨架）⇒ 页面高度塌陷、移动端滚动位置被夹。
// `loading` 还没置真的那一帧（setReq 已落地、effect 未跑）也要画上一份，不能留空。
export function searchBodyView ({ q, live, prev, loading, err }) {
  if (q === '') return 'prompt'
  if (live) return live.status === 'ok' ? 'results' : (live.status === 'upstream_error' ? 'upstream' : 'skeleton')
  const reusable = prev && prev.status === 'ok' ? 'stale' : null
  if (loading) return reusable || 'skeleton'
  if (err) return 'error'
  return reusable || 'skeleton'
}

// 同 q 的刷新/翻页失败（C7-002，B2 返工 a1）：`usePanelLoader` 失败时保留旧 data，所以 `live` 仍是
// 上一份成功结果 → `searchBodyView` 仍返回 'results'，而它的 'error' 分支只有在 live 为空时才可达。
// 这个判定单独把「results 之上必须再画一条 err」的场景挑出来：没有它，失败既无提示也无重试入口，
// 且 req.page 已前进、按钮重新启用 → 再点下一页会从第 1 页直接跳到第 3 页。
export function searchRefreshError ({ live, err }) {
  return Boolean(err) && Boolean(live && live.status === 'ok')
}

// 运行统计卡的尾部窗口口径（C7-005）：stats.truncated 是后端「run.log 超 1 MiB、只读了尾部
// 1 MiB」的契约位（scripts/status.js 明确要求前端标注「仅统计日志尾部」，不得把少算的总数
// 当完整数据展示）。今日卡与近 7 天卡必须同口径标注——此前只有周卡标了，今日卡没有。
const TAIL_NOTE = ' · 仅统计尾部'

export function statsTailNote (stats) {
  return stats && stats.truncated === true ? TAIL_NOTE : ''
}

// 今日卡的 tone/badge/标注：真失败仍判红（异常不变）；被尾部窗口切过的「0 失败」不再判绿——
// 降成琥珀、徽标写「仅尾部」，不给「少算的数字也是完整数据」的假象。
export function todayCardView ({ hasData, failed, rounds, truncated }) {
  const note = truncated === true ? TAIL_NOTE : ''
  if (hasData !== true) return { tone: 'run', badge: '—', note: '' }
  if (failed > 0) return { tone: 'bad', badge: '异常', note }
  if (rounds > 0) return truncated === true ? { tone: 'warn', badge: '仅尾部', note } : { tone: 'ok', badge: '正常', note: '' }
  return { tone: 'run', badge: '—', note }
}

// 「新条数」的唯一口径（C7-015）：关注词角标、检查更新里的条目判定、搜索结果的「新」
// 标记共用这一个比较。since <= 0 表示「从未读过」⇒ 全部算新（旧实现里检查更新用
// Date.now() 兜底、角标用 0，同一个词能同时出现「N 条新」和「0 条新」两种结论）；
// since > 0 时严格大于：等于 lastReadAt 的那条就是已读锚点本身，不能再算新。
// 注意 since=null（普通搜索、没有关注词基线）不是 0：调用方要先挡住 null。
export function isNewerThan (ts, since) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return false
  if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0) return true
  return ts > since
}

// 各筛选模式的计数（v3.307）：前端 chips 显示数字，纯函数避免每次渲染把 6 个模式各扫一遍。
// issue = isIssueLogLine；error 只看真正的业务 ERROR，控制台生命周期单独归 console——
// 否则每次启停的「ERROR 控制台停止」会把错误数抬到上百，排障时反而找不到真错误。
// summary = 运行摘要行；console = 控制台生命周期。
export function logLineCounts (text) {
  const lines = typeof text === 'string' && text.length > 0 ? text.replace(/\n$/, '').split('\n') : []
  const out = { all: lines.length, issue: 0, error: 0, alert: 0, warn: 0, summary: 0, console: 0 }
  for (const l of lines) {
    if (isIssueLogLine(l)) out.issue += 1
    if (isConsoleLifecycleLine(l)) out.console += 1
    if (!isConsoleLifecycleLine(l) && /(^|\s)ERROR\b/.test(l)) out.error += 1
    if (/(^|\s)ALERT\b/.test(l)) out.alert += 1
    if (/(^|\s)WARN\b/.test(l)) out.warn += 1
    if (/total=\d+ dedup=\d+/.test(l)) out.summary += 1
  }
  return out
}

// 日志筛选：mode='issue' 只看异常（不含控制台生命周期）；error 同样排除生命周期——
// 「错误」是业务错误，不是每次启停的停止记录；query 大小写不敏感地做子串匹配。
// 未知 mode 按 all 处理（宽松，不静默吞行）。
// 返回切好的行数组，组件与测试共用同一套「尾部文本 → 行」口径（去末尾空行）。
export function filterLogLines (text, mode, query) {
  const lines = typeof text === 'string' && text.length > 0 ? text.replace(/\n$/, '').split('\n') : []
  const kw = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const isError = (l) => !isConsoleLifecycleLine(l) && /(^|\s)ERROR\b/.test(l)
  const pick = mode === 'issue'
    ? isIssueLogLine
    : mode === 'error'
      ? isError
      : mode === 'alert'
        ? (l) => /(^|\s)ALERT\b/.test(l)
        : mode === 'summary'
          ? (l) => /total=\d+ dedup=\d+/.test(l)
          : mode === 'console'
            ? isConsoleLifecycleLine
            : () => true
  return lines.filter((l) => pick(l) && (kw === '' || l.toLowerCase().includes(kw)))
}

// 运行时间戳（run.log 的「YYYY-MM-DD HH:MM:SS」，Asia/Shanghai）→ 相对现在多久。
// 解析失败返回 ''（不编「刚刚」）；未来时间按 0 处理（fmtAge 自身口径）。
export function ageFromStamp (stamp, nowMs = Date.now()) {
  if (typeof stamp !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp)) return ''
  const ms = Date.parse(stamp.replace(' ', 'T') + '+08:00')
  if (!Number.isFinite(ms)) return ''
  return fmtAge(Number(nowMs) - ms)
}

// 超时判定（v3.385）：AbortSignal.timeout() 到期抛 DOMException，各引擎文案不一致——
// Chrome 是「signal timed out」（**不含** abort 字样），Firefox 是「…aborted due to timeout」，
// 旧实现手写的第二层竞速抛「响应体读取超时」。三者都要映射成同一句「请求超时」。
export function isTimeoutError (err) {
  if (!err) return false
  if (err.name === 'TimeoutError') return true
  const raw = typeof err.message === 'string' ? err.message : String(err)
  return /abort|timed ?out|timeout|响应体读取超时/i.test(raw)
}

// 首屏快照的逐层校验（C7-056）：readSnapshot 此前只校验到容器层（status 是对象、
// runs 是数组），部件里的 value 原样透传给渲染层。快照是**上一个页面版本**写下的
// localStorage——服务端字段形状一变，坏快照会直接喂给 StatusCards（state.run.value.*、
// stats.today.*、runs 每条的 r.id/r.finishedAt），首帧就抛在 ErrorBoundary 上，而
// 「先用旧值渲染」本来是弱网冷启动的兜底路径（最不该在这条路上炸）。
// 口径只认「读得安全」：部件必须是对象、status 必须是字符串、value 必须是对象或空；
// runs 每条必须是非空对象（数组里混进 null 会让 runs.some 当场 TypeError）。
const SNAPSHOT_PART_KEYS = ['run', 'report', 'channels', 'diagnostics', 'stats']
function snapshotPartOk (part) {
  if (part === null || part === undefined) return true // 部件缺席不算坏（服务端没给）
  if (typeof part !== 'object' || Array.isArray(part)) return false
  if (typeof part.status !== 'string') return false
  const value = part.value
  if (value === null || value === undefined) return true
  return typeof value === 'object' && !Array.isArray(value)
}
export function snapshotOk (v, version) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  if (v.v !== version || !Number.isFinite(v.at)) return false
  if (!v.status || typeof v.status !== 'object' || Array.isArray(v.status)) return false
  for (const key of SNAPSHOT_PART_KEYS) {
    if (!snapshotPartOk(v.status[key])) return false
  }
  const lock = v.status.lock
  if (lock !== null && lock !== undefined && (typeof lock !== 'object' || Array.isArray(lock))) return false
  if (!Array.isArray(v.runs)) return false
  return v.runs.every((r) => !!r && typeof r === 'object' && !Array.isArray(r))
}

// 标签页哈希（v3.307）：刷新/后退不丢当前页。只认白名单，非法 hash 回概览。
// v3.370 加 search（线报搜索）；v3.371/C7-031 补 filter（过滤规则）——此前 filter 不在
// 白名单里，ui.js 只能自己加一条 /^#\/filter$/ 正则补丁，页签清单于是有了三处真源。
// 「更多」是路由而非新业务面板。手势与底栏从同一个顺序派生，二级页右滑退回目录。
export const TAB_KEYS = ['overview', 'messages', 'search', 'logs', 'config', 'filter', 'sys', 'more']
export const moreKeys = TAB_KEYS.slice(4, -1)
export const dockKeys = TAB_KEYS.filter((key) => !moreKeys.includes(key))

export function swipeDestination (tab, direction) {
  if (moreKeys.includes(tab)) return direction > 0 ? 'more' : null
  const at = dockKeys.indexOf(tab)
  if (at < 0 || !direction) return null
  return dockKeys[at - Math.sign(direction)] || null
}

// 同一手感用于横向翻页和下拖关闭。距离有上限，短而快的甩动也可以完成。
export function dragCommitted (distance, across, size, elapsed) {
  return distance > 1.35 * Math.abs(across) &&
    (distance > Math.min(size * 0.24, 94) || (distance > 34 && distance / Math.max(1, elapsed) > 0.52))
}

export function tabFromHash (hash) {
  const m = /^#\/([a-z]+)$/.exec(typeof hash === 'string' ? hash : '')
  return m && TAB_KEYS.includes(m[1]) ? m[1] : 'overview'
}

// 逐轮历史筛选（v3.307）：mode='runs' 只看真实轮次（排除取消留痕）；
// mode='issue' 只看失败/中断/取消；day='YYYY-MM-DD' 只看当天。
// 两个条件是交集；空值不过滤。at 为 '' 的崩溃占位在按天筛选时不展示（无法证明日期）。
export function filterRunItems (items, { mode = 'all', day = '' } = {}) {
  const list = Array.isArray(items) ? items : []
  return list.filter((r) => {
    if (mode === 'runs' && r.cancelled === true) return false
    if (mode === 'issue' && !(r.interrupted === true || r.cancelled === true || (typeof r.failed === 'number' && r.failed > 0))) return false
    if (typeof day === 'string' && day.length === 10) {
      if (typeof r.at !== 'string' || r.at.slice(0, 10) !== day) return false
    }
    return true
  })
}

// 日期区间按钮文案（v3.326）：跨年必须写全两端年份，否则 "12-28 ~ 01-03" 会被读成
// 同一年（甚至同一天）——用户实测在日志页把 2025-10-01 ~ 2026-10-01 看成了一天。
// 同一年且就是今年才省略年份（"10-19 ~ 10-20"），非今年保留起点年份。
export function dateRangeLabel (from, to, todayKey = '') {
  const dayRe = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
  if (typeof from !== 'string' || typeof to !== 'string') return ''
  if (!dayRe.test(from) || !dayRe.test(to) || from > to) return ''
  const fy = from.slice(0, 4)
  const ty = to.slice(0, 4)
  if (fy !== ty) return `${from} ~ ${to}`
  const thisYear = typeof todayKey === 'string' && todayKey.length >= 4 ? todayKey.slice(0, 4) : ''
  if (thisYear !== '' && fy !== thisYear) return `${from} ~ ${to.slice(5)}`
  return `${from.slice(5)} ~ ${to.slice(5)}`
}

// ── 数据备份加密（v3.356）──────────────────────────────────────────────────
// 目的地：导出文件在浏览器里加密后再下载；导入时也在浏览器里解密后再发服务器。
// 密码只存在于当前页面内存，不进入 URL、日志或请求体。算法固定为 AES-256-GCM，
// 口令派生用 PBKDF2-SHA256（迭代次数写进文件，导入时做上下限校验，防恶意文件拖死浏览器）。
export const BACKUP_ENC_KIND = 'xbk-console-backup-encrypted'
export const BACKUP_ENC_SCHEMA = 1
export const BACKUP_ENC_ITERATIONS = 600000
export const BACKUP_PASSWORD_MIN = 12
const BACKUP_ENC_ITER_MIN = 100000
const BACKUP_ENC_ITER_MAX = 1000000
const BACKUP_ENC_SALT_BYTES = 16
const BACKUP_ENC_IV_BYTES = 12

function backupCrypto () {
  const c = globalThis.crypto
  if (!c || !c.subtle || typeof c.subtle.importKey !== 'function' || typeof c.getRandomValues !== 'function') {
    throw new Error('当前页面不是 HTTPS，浏览器不支持加密；请用 https:// 打开控制台')
  }
  return c
}

function backupPasswordText (password) {
  if (typeof password !== 'string') throw new Error('请输入备份密码')
  if (password.length < BACKUP_PASSWORD_MIN) throw new Error(`密码至少 ${BACKUP_PASSWORD_MIN} 位`)
  if (password.length > 1024) throw new Error('密码太长')
  return password
}

function backupBytesToB64 (bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function backupB64ToBytes (text) {
  if (typeof text !== 'string' || text === '') throw new Error('备份文件的加密字段不完整')
  let binary
  try {
    binary = atob(text)
  } catch (e) {
    throw new Error('备份文件的加密字段损坏')
  }
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function backupEncHeader (iterations, createdAt) {
  return {
    kind: BACKUP_ENC_KIND,
    schema: BACKUP_ENC_SCHEMA,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations },
    cipher: 'AES-GCM',
    createdAt
  }
}

function backupEnvelopeHeader (data) {
  if (!data || typeof data !== 'object' || data.kind !== BACKUP_ENC_KIND) {
    throw new Error('这不是加密的控制台备份文件')
  }
  if (data.schema !== BACKUP_ENC_SCHEMA) throw new Error('备份文件的加密版本不支持')
  const kdf = data.kdf
  if (!kdf || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256') throw new Error('备份文件的口令派生参数不支持')
  const iterations = kdf.iterations
  if (!Number.isInteger(iterations) || iterations < BACKUP_ENC_ITER_MIN || iterations > BACKUP_ENC_ITER_MAX) {
    throw new Error('备份文件的口令派生强度不合法')
  }
  if (data.cipher !== 'AES-GCM') throw new Error('备份文件的加密算法不支持')
  if (typeof data.createdAt !== 'string' || data.createdAt.length < 10 || data.createdAt.length > 64) {
    throw new Error('备份文件的创建时间字段不合法')
  }
  return backupEncHeader(iterations, data.createdAt)
}

function backupAad (header) {
  return new TextEncoder().encode(JSON.stringify(header))
}

async function backupDeriveKey (password, salt, iterations) {
  const c = backupCrypto()
  const material = await c.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return c.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export function isEncryptedBackup (data) {
  return Boolean(data) && typeof data === 'object' && data.kind === BACKUP_ENC_KIND
}

export function backupPasswordProblem (password, confirmation) {
  if (typeof password !== 'string' || password.length < BACKUP_PASSWORD_MIN) {
    return `密码至少 ${BACKUP_PASSWORD_MIN} 位`
  }
  if (password.length > 1024) return '密码太长'
  if (typeof confirmation === 'string' && password !== confirmation) return '两次输入的密码不一致'
  return ''
}

// 备份导入的失败判定（v3.386）：apiPostBackupImport 走 consumeJsonResult，非 2xx 只回
// { ok:false, status, data } 而**不抛错**——调用方漏检就会把 409 busy / 400 校验失败 /
// 507 审计满全部当成功提示「导入完成」。返回 '' 表示成功，否则是给用户看的那句话。
// 优先级：message（409 的 error 只是 'busy' 这种 code）→ errors[].message（400 逐字段校验
// 与 507 审计满把人话放这里）→ error（400 顶层本身就是人话）→ HTTP 状态码兜底。
export function backupImportProblem (res) {
  if (res && res.ok === true) return ''
  const body = res && res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data : null
  const field = body && Array.isArray(body.errors) && body.errors[0] && typeof body.errors[0].message === 'string'
    ? body.errors[0].message
    : ''
  const text = [body && body.message, field, body && body.error]
    .find((v) => typeof v === 'string' && v !== '')
  return text || `HTTP ${res && Number.isInteger(res.status) ? res.status : '未知状态'}`
}

// 部件「损坏」判定（C7-033）：readStatus 的部件三态里，missing = 文件还没生成（中性，卡片写
// 「暂无数据」是对的），invalid / tooLarge / 其它显式 status = 文件在但读不出来，属异常。
// 两者都没有 value，所以组件里只判 !part 会把损坏渲染成缺失（卡片「暂无数据」、标题点绿色）。
export function partBroken (part) {
  if (!part || typeof part !== 'object') return false
  return part.status !== undefined && part.status !== 'ok' && part.status !== 'missing'
}

export async function encryptBackup (bundle, password) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('没有可加密的备份内容')
  const pass = backupPasswordText(password)
  const c = backupCrypto()
  const salt = c.getRandomValues(new Uint8Array(BACKUP_ENC_SALT_BYTES))
  const iv = c.getRandomValues(new Uint8Array(BACKUP_ENC_IV_BYTES))
  const header = backupEncHeader(BACKUP_ENC_ITERATIONS, new Date().toISOString())
  let plain
  try {
    plain = new TextEncoder().encode(JSON.stringify(bundle))
  } catch (e) {
    throw new Error('备份内容无法序列化')
  }
  let ciphertext
  try {
    const key = await backupDeriveKey(pass, salt, BACKUP_ENC_ITERATIONS)
    ciphertext = new Uint8Array(await c.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: backupAad(header) },
      key,
      plain
    ))
  } catch (e) {
    throw new Error('浏览器加密失败，请换最新版 Chrome/Safari 再试')
  }
  return {
    ...header,
    salt: backupBytesToB64(salt),
    iv: backupBytesToB64(iv),
    ciphertext: backupBytesToB64(ciphertext)
  }
}

export async function decryptBackup (data, password) {
  const pass = backupPasswordText(password)
  const header = backupEnvelopeHeader(data)
  const salt = backupB64ToBytes(data.salt)
  const iv = backupB64ToBytes(data.iv)
  const ciphertext = backupB64ToBytes(data.ciphertext)
  if (salt.length !== BACKUP_ENC_SALT_BYTES || iv.length !== BACKUP_ENC_IV_BYTES || ciphertext.length < 16) {
    throw new Error('备份文件的加密字段长度不对')
  }
  const c = backupCrypto()
  let plain
  try {
    const key = await backupDeriveKey(pass, salt, header.kdf.iterations)
    plain = await c.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: backupAad(header) },
      key,
      ciphertext
    )
  } catch (e) {
    throw new Error('密码不对，或者备份文件被改过')
  }
  let bundle
  try {
    bundle = JSON.parse(new TextDecoder().decode(plain))
  } catch (e) {
    throw new Error('解密后的内容不是有效备份')
  }
  if (!bundle || bundle.kind !== 'xbk-console-backup' || bundle.schema !== 1 || !bundle.data || typeof bundle.data !== 'object') {
    throw new Error('解密后的内容不是控制台备份')
  }
  return bundle
}

// 弹窗从触发点长出来时用的几何：把面板矩形映射到触发元素中心。
// 等比缩放（宽度比，夹在 0.16~1）——非等比会把文字压扁；面板量不到尺寸时返回 null，
// 调用方退回中心缩放。纯函数，便于直接断言。
export function morphFrom (src, box) {
  if (!src || !box) return null
  if (!(box.width > 0) || !(box.height > 0) || !(src.width > 0) || !(src.height > 0)) return null
  const s = Math.max(0.16, Math.min(1, src.width / box.width))
  return {
    dx: Math.round(src.left + src.width / 2 - (box.left + box.width / 2)),
    dy: Math.round(src.top + src.height / 2 - (box.top + box.height / 2)),
    s
  }
}

// ── 全站 SSE 通知（v3.374）───────────────────────────────────────────────────
// 轮询间隔的纯判定：SSE 连上（sseUp）时 15s 轮询没有意义，降成 60s 安全轮询——它只兜
// 「漏帧 / 长时间无变化」，实时性由 tick 承担；任务在跑仍按 POLL_BUSY_MS 快轮询（日志要跟手）。
export function pollIntervalFor ({ sseUp, busy, pollMs, busyMs, safetyMs }) {
  if (busy) return busyMs
  return sseUp ? safetyMs : pollMs
}

// ── 自动刷新两级闸（v3.533）───────────────────────────────────────────────────
// 取证（perf-20261122/opt-api ②）：服务端 SSE_TICK_MS=500 采样指纹，run.log 一变就推 tick，
// 前端 runTick 每拍都 refreshSplit（/api/status + /api/runs）——实测常驻标签 **720 次/h**
// （设计意图 60 次/h），运行期 0.5–1 s 一次，单标签约 10% 单核。
// 两级闸，各自独立记账：
//   ① 合并窗 TICK_MERGE_MS = 1000：1 s 内的连发只算一次——挡「SSE tick 与定时器/回前台」在同一
//      瞬间叠出来的重复请求（runTick 内的语义，单测直接驱动它）；
//   ② 自动刷新下限 AUTO_REFRESH_MIN_MS = 15000：常驻标签稳态 3600 / 15 = **240 次/h**（spec 上限）。
//      只约束自动入口（SSE onTick 与定时器回调都汇入 runTick）；手动刷新（下拉/刷新按钮）直接
//      走 refreshSplit，不经这道闸。
// 为什么是 15 s 而不是继续 2 s：常驻标签的数据新鲜度需求本来就由 15 s 轮询（POLL_MS）定义，SSE
// 只是「有变化早点知道」；把自动刷新钉在 15 s 后，稳态请求量与「断线退回 15 s」完全一致，两条
// 通道的负载不再相差 12 倍。
export const TICK_MERGE_MS = 1000
export const AUTO_REFRESH_MIN_MS = 15000
export function createAutoTickGate ({ now = () => Date.now(), mergeMs = TICK_MERGE_MS, minMs = AUTO_REFRESH_MIN_MS } = {}) {
  let lastMerged = null
  let lastFired = null
  return {
    // 这一拍该不该刷：true = 放行（同时记一次账），false = 被合并窗或下限挡住（不记账）。
    accept () {
      const t = now()
      if (lastMerged !== null && t - lastMerged < mergeMs) return false
      lastMerged = t
      // 下限只在上一次真的发过请求之后才生效：第一拍永远放行（首屏/重连后立刻要一次数据）。
      if (lastFired !== null && t - lastFired < minMs) return false
      lastFired = t
      return true
    },
    // 内省：上一次放行的时刻（没有则 null）。
    lastFiredAt: () => lastFired
  }
}

// 通知流的状态机：连流 / 收 tick / 断线降级 / 隐藏断开 / 可见重连。DOM 与构造器全部注入，
// 所以本模块仍然是「无 DOM、无 fetch」——Node 测试塞假 EventSource + 假 document 就能
// 跑真实行为断言（不必 eval 源码，S1523）。
// 纪律（与 /api/runs/stream 的详情流同口径）：
//   · 同一时刻只有一个 EventSource——open() 幂等，重复调用不会再建一条；
//   · onerror 不立刻 close：原生 EventSource 正在自动重连（readyState=CONNECTING）且未超
//     次数时先交给浏览器（它有退避与续传），超过 maxRetry 才降级；
//   · 降级/隐藏/卸载都必经 close()：清引用 + 关闭连接 + 通知调用方（轮询回到 15s）。
export function createLiveChannel (options = {}) {
  const {
    EventSourceCtor,
    doc,
    url = '/api/stream',
    maxRetry = 3,
    onTick = () => {},
    onChange = () => {}
  } = options
  let es = null
  let retries = 0
  let up = false
  let disposed = false
  const set = (next) => {
    if (next === up) return
    up = next
    onChange(up)
  }
  const visible = () => !doc || doc.visibilityState !== 'hidden'
  // EventSource.CONNECTING === 0（规范常量）。宿主没给构造器常量时按 0 兜底——它与
  // 「正在自动重连」同义，宁可多给浏览器一次机会，也不在重连窗口里提前降级。
  const connectingState = () => {
    const c = EventSourceCtor && EventSourceCtor.CONNECTING
    return typeof c === 'number' ? c : 0
  }
  const close = () => {
    const cur = es
    es = null
    retries = 0
    if (cur !== null) {
      try { cur.close() } catch (e) { /* 已断开 */ }
    }
    set(false)
  }
  const open = () => {
    if (disposed || es !== null) return false
    if (typeof EventSourceCtor !== 'function' || !visible()) return false
    let src
    try { src = new EventSourceCtor(url) } catch (e) { return false }
    es = src
    src.onopen = () => { retries = 0; set(true) }
    // 服务端 tick 是具名事件（event: tick），onmessage 收不到——与详情流 reset/done 同一条纪律。
    src.addEventListener('tick', () => { retries = 0; set(true); onTick() })
    src.onerror = () => {
      if (src !== es) return // 已被关闭/替换的旧连接：迟到的 error 不得影响当前状态
      retries += 1
      if (retries <= maxRetry && src.readyState === connectingState()) return
      close()
    }
    return true
  }
  const onVisibility = () => {
    if (disposed) return
    if (!visible()) { close(); return }
    // 回到前台立刻重连并补拉一次：隐藏期间漏的帧不会补发（这条流不带游标）。
    if (open()) onTick()
  }
  if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility)
  const dispose = () => {
    disposed = true
    if (doc && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility)
    close()
  }
  return { open, close, dispose, isOpen: () => es !== null, isUp: () => up }
}
