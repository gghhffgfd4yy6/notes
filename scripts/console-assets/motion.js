// scripts/console-assets/motion.js —— 控制台动效适配层（唯一接触动画库的文件）。
//
// 设计约束（改这里之前先读）：
// 1) 只动 opacity / transform：两者在合成层完成，不触发 reflow，滚动中也不会掉帧。
//    高度/宽度类动画一律不做——控制台多处注释记录过「页面高度突跳」的事故。
// 2) 所有入口先过 motionOK()：用户在系统里关掉动效时一律 no-op，页面直接落到终态。
// 3) 轮询重渲染不得重播入场：只在「挂载」「首次拿到数据」「切页」这些一次性时机触发，
//    hook 内部用 ref 防重复；否则每 5s 整页闪一下。
// 4) 换库只改本文件：app.js 只认 MOTION / enter / reveal / flash 与四个 hook。
// 5) 列表位移自己做 FLIP（只补 transform），不引第三方列表动画库：那些库会顺带
//    做宽高过渡，正好踩中第 1 条。
/* global IntersectionObserver */
import { useCallback, useLayoutEffect, useRef, useState } from './htm-preact.module.js'
import { animate } from './motion-lib.module.js'
import { dragCommitted, morphFrom, motionAllowed, swipeDestination } from './pure.mjs'

// 时长与曲线集中在这里。曲线是 easeOutQuint 的近似：起步快、收尾软，不弹、不生硬。
export const MOTION = Object.freeze({
  press: 0.12,
  fast: 0.22,
  base: 0.30,
  slow: 0.42,
  rise: 14,
  step: 0.036,
  cap: 6
})

const EASE = [0.22, 1, 0.36, 1]
const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null
const flashTimers = new WeakMap()
const flipRects = new WeakMap()

export function motionOK () {
  return motionAllowed(reduced && reduced.matches)
}

// 统一出口：能力探测 + 收尾清理。清理是必需的——WAAPI 结束后留下的内联
// `transform: none` 会盖掉 CSS 的 hover 抬升/按压反馈（内联样式优先于样式表）。
// 序号防止上一段动画的收尾回调清掉后来者的内联值。
// 不套 try/catch：frames 是常量，唯一现实失败是 UA 不支持 WAAPI——先探测直接返回，
// 免得把 Promise 放进 try（Sonar S4822）。
function play (el, frames, opts) {
  if (!el || typeof el.animate !== 'function') return null
  const ctl = animate(el, frames, opts)
  if (ctl && typeof ctl.then === 'function') {
    const seq = (el.__xbkMotionSeq || 0) + 1
    el.__xbkMotionSeq = seq
    ctl.then(() => {
      if (el.__xbkMotionSeq !== seq) return
      el.style.removeProperty('transform')
      el.style.removeProperty('opacity')
    }).catch(() => {})
  }
  return ctl
}

// 单个元素入场：淡入 + 位移 + 轻微缩放。返回控制句柄（可 cancel），不可播返回 null。
export function enter (el, opts = {}) {
  if (!el || !motionOK()) return null
  if (el.getClientRects && el.getClientRects().length === 0) return null
  const y = opts.y === undefined ? MOTION.rise : opts.y
  const x = opts.x === undefined ? 0 : opts.x
  const scale = opts.scale === undefined ? 1 : opts.scale
  const delay = opts.delay === undefined ? 0 : opts.delay
  const duration = opts.duration === undefined ? MOTION.base : opts.duration
  const frames = {}
  if (opts.transform !== false) {
    frames.transform = [
      `translate3d(${x}px, ${y}px, 0) scale(${scale})`,
      'translate3d(0px, 0px, 0px) scale(1)'
    ]
  }
  if (opts.fade !== false) frames.opacity = [0, 1]
  return play(el, frames, { duration, delay, ease: EASE })
}

// 只有主内容跟手，顶栏、底栏不会移动。横向表格、输入、多指缩放、浏览器边缘返回和
// 弹层都拥有自己的手势；不在公共祖先设置 touch-action，否则内层横向滚动会失效。
function ownsGesture (target, root) {
  if (target.closest('input, textarea, select, [contenteditable], [role="slider"], [role="scrollbar"], .auto-step, dialog, .logpre')) return true
  if (document.querySelector('dialog[open], .cate-backdrop, .mini-pop, .flatpickr-calendar.open')) return true
  for (let el = target; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(window.getComputedStyle(el).overflowX)) return true
  }
  return false
}

export function useTabSwipe (ref, tab, navigate, enabled) {
  const latest = useRef(navigate)
  latest.current = navigate
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !enabled) return undefined
    let drag = null
    let animation = null
    let suppressUntil = 0
    const reset = (snap) => {
      const x = drag && drag.x
      drag = null
      el.style.removeProperty('transform')
      if (snap && x && motionOK() && el.animate) {
        animation = el.animate([{ transform: `translate3d(${x}px,0,0)` }, { transform: 'none' }], { duration: 165, easing: 'ease-out' })
      }
    }
    const start = (e) => {
      if (animation) animation.cancel()
      suppressUntil = 0
      if (drag || e.touches.length !== 1) { reset(true); return }
      const t = e.touches[0]
      if (window.innerWidth > 760 || t.clientX < 24 || t.clientX > window.innerWidth - 24 || ownsGesture(e.target, el)) return
      drag = { start: t.clientX, top: t.clientY, id: t.identifier, time: performance.now(), x: 0, locked: false }
    }
    const move = (e) => {
      if (!drag) return
      const t = e.touches[0]
      if (e.touches.length !== 1 || t.identifier !== drag.id) { reset(true); return }
      const dx = t.clientX - drag.start
      const dy = t.clientY - drag.top
      if (!drag.locked) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 9) return
        if (Math.abs(dx) <= Math.abs(dy) * 1.35) { reset(false); return }
        drag.locked = true
      }
      if (e.cancelable) e.preventDefault()
      if (!motionOK()) return
      drag.x = Math.sign(dx) * Math.min(80, Math.abs(dx) * (swipeDestination(tab, dx) ? 0.42 : 0.1))
      el.style.transform = `translate3d(${drag.x}px,0,0)`
    }
    const finish = (e) => {
      if (!drag) return
      if (drag.locked) suppressUntil = performance.now() + 400
      const t = e.changedTouches[0]
      if (e.type !== 'touchend' || !drag.locked || !t || t.identifier !== drag.id) { reset(true); return }
      const dx = t.clientX - drag.start
      const next = swipeDestination(tab, dx)
      const commit = next && dragCommitted(Math.abs(dx), t.clientY - drag.top, el.clientWidth, performance.now() - drag.time)
      reset(!commit)
      if (commit) latest.current(next)
    }
    const blockTap = (e) => {
      if (e.detail && performance.now() < suppressUntil) { e.preventDefault(); e.stopPropagation() }
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', finish, { passive: true })
    el.addEventListener('touchcancel', finish, { passive: true })
    el.addEventListener('click', blockTap, true)
    return () => {
      reset(false)
      if (animation) animation.cancel()
      el.removeEventListener('touchstart', start)
      el.removeEventListener('touchmove', move)
      el.removeEventListener('touchend', finish)
      el.removeEventListener('touchcancel', finish)
      el.removeEventListener('click', blockTap, true)
    }
  }, [tab, enabled])
}

// 使用独立于页面的短暂轨道；手势结束不留 transform（否则会改变 fixed 弹层的定位基准）。
export function panIn (el, direction) {
  if (!el || !direction || !motionOK() || !el.animate) return undefined
  const effect = el.animate([{ transform: `translate3d(${direction * 54}px,0,0)` }, { transform: 'none' }], {
    duration: 260, easing: 'cubic-bezier(.22,.74,.24,1)'
  })
  const cancel = () => effect.cancel()
  el.addEventListener('pointerdown', cancel, { capture: true, once: true })
  return () => { el.removeEventListener('pointerdown', cancel, true); cancel() }
}

// 下拉只从面板标题开始，正文仍是系统滚动。取消或拖动不足时回弹，不触发外层下拉刷新。
export function useSheetDrag (ref, open, onCloseRef) {
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return undefined
    const head = dialog.querySelector('.drawer-head')
    const sheet = dialog.querySelector('.drawer')
    let drag = null
    const start = (e) => {
      if (!e.isPrimary || e.button !== 0 || e.target.closest('button, a') || window.innerWidth > 760) return
      drag = { top: e.clientY, left: e.clientX, time: performance.now(), id: e.pointerId }
      head.setPointerCapture(e.pointerId)
    }
    const move = (e) => {
      if (!drag || drag.id !== e.pointerId || !motionOK()) return
      const distance = Math.max(0, e.clientY - drag.top)
      sheet.style.transform = `translate3d(0,${distance}px,0)`
    }
    const end = (e) => {
      if (!drag || drag.id !== e.pointerId || (e.type === 'lostpointercapture' && e.target !== head)) return
      const { top, left, time } = drag
      drag = null
      const y = e.clientY - top
      const commit = e.type === 'pointerup' && dragCommitted(y, e.clientX - left, sheet.offsetHeight, performance.now() - time)
      const offset = sheet.style.transform
      sheet.style.removeProperty('transform')
      if (commit && onCloseRef.current()) {
        sheet.style.setProperty('--sheet-start', offset || 'none')
      } else if (offset && motionOK() && sheet.animate) {
        sheet.animate([{ transform: offset }, { transform: 'none' }], { duration: 170, easing: 'ease-out' })
      }
    }
    head.addEventListener('pointerdown', start)
    head.addEventListener('pointermove', move)
    const stops = ['pointerup', 'pointercancel', 'lostpointercapture']
    for (const type of stops) head.addEventListener(type, end)
    return () => {
      head.removeEventListener('pointerdown', start)
      head.removeEventListener('pointermove', move)
      for (const type of stops) head.removeEventListener(type, end)
    }
  }, [open])
}

// 列表位移补间（FLIP 的后半段）：从旧位置滑回原位，只动 transform。
function slide (el, dx, dy, duration) {
  return play(el, {
    transform: [`translate3d(${dx}px, ${dy}px, 0)`, 'translate3d(0px, 0px, 0px)']
  }, { duration, ease: EASE })
}

// 一组子元素依次入场。延迟按 index 递增并在 cap 处封顶：
// 20 条列表不会等到第 0.56 秒才动，也不会只有前 6 条有动画。
export function reveal (root, selector, opts = {}) {
  if (!root || !motionOK()) return []
  const items = Array.from(root.querySelectorAll(selector))
  const step = opts.step === undefined ? MOTION.step : opts.step
  const cap = opts.cap === undefined ? MOTION.cap : opts.cap
  const out = []
  items.forEach((el, i) => {
    const ctl = enter(el, { ...opts, delay: (opts.delay || 0) + Math.min(i, cap) * step })
    if (ctl) out.push(ctl)
  })
  return out
}

// 校验失败等场景的「看得见」反馈：抖动 + 红圈脉冲。重复调用会重播。
export function flash (el, tone = 'bad') {
  if (!el || !motionOK()) return
  const cls = tone === 'ok' ? 'flash-ok' : 'flash-bad'
  el.classList.remove('flash-ok', 'flash-bad')
  const prev = flashTimers.get(el)
  if (prev) clearTimeout(prev)
  // 下一帧再加类：同一元素连续两次失败也能从头重播（不必读布局强制重排）。
  const seq = (el.__xbkFlashSeq || 0) + 1
  el.__xbkFlashSeq = seq
  window.requestAnimationFrame(() => {
    if (el.__xbkFlashSeq !== seq || !el.isConnected) return
    el.classList.add(cls)
    // 动画总长 1.2s（field-ring），摘类必须晚于它，否则红圈会半路消失。
    flashTimers.set(el, setTimeout(() => {
      el.classList.remove(cls)
      flashTimers.delete(el)
    }, 1250))
  })
}

// 挂载即入场（弹窗、横幅、提示行、预览块）。
export function useMountReveal (ref, opts = {}) {
  useLayoutEffect(() => {
    enter(ref.current, opts)
    // 只在挂载时跑一次：opts 每次渲染都是新对象，不能进依赖
  }, [])
}

// 数据首次就绪时整块 stagger（卡片、表格行、表单分组）。
// ready 一旦为 true 就只播一次；轮询带来的后续渲染不再触发。
// 若此刻所在页签是隐藏的（display:none 量不到尺寸），先不算播过——等它真正
// 露出来再播，否则用户切过去只会看到一块已经到位的静态内容。
export function useRevealWhen (ref, ready, selector, opts = {}) {
  const fired = useRef(false)
  useLayoutEffect(() => {
    if (!ready || fired.current) return undefined
    // 触屏已用主内容横移切页，数据返回时再让整组表单淡入会短暂清空内容。
    if (window.matchMedia && window.matchMedia('(any-pointer: coarse)').matches) return undefined
    const root = ref.current
    if (!root) return undefined
    const tryPlay = () => {
      if (fired.current) return true
      if (reveal(root, selector, opts).length === 0) return false
      fired.current = true
      return true
    }
    if (tryPlay()) return undefined
    if (typeof IntersectionObserver !== 'function') return undefined
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && tryPlay()) io.disconnect()
    })
    io.observe(root)
    return () => io.disconnect()
  }, [ready])
}

// 列表增删/重排的 FLIP：上一次布局的矩形存在 WeakMap 里，新布局量一次，位移差
// 用 transform 补回去（新增条目淡入 + 轻推）。只碰 transform/opacity；条目自身
// 变高变矮不参与动画——不会把页面高度带着一起跳。
// deps 省略 = 每次渲染后都校正一次（FLIP 只在矩形真的变了才动，轮询空跑无动画）。
export function useFlipList (ref, deps) {
  useLayoutEffect(() => {
    const root = ref.current
    if (!root || !motionOK()) return
    const box = root.getBoundingClientRect()
    if (box.width === 0 && box.height === 0) {
      flipRects.delete(root)
      return
    }
    const prev = flipRects.get(root) || new Map()
    const next = new Map()
    // 只比较列表内部的位移。手势平移或上下滚动时，整页坐标都在变。
    // 首次加载和整页替换不逐行从透明开始，只有插入已有列表的条目做入场。
    const animateInsert = prev.size > 0 && Array.from(root.children).some(el => prev.has(el.getAttribute('data-mk')))
    let i = 0
    for (const el of root.children) {
      const idx = i++
      const key = el.getAttribute('data-mk') || `#${idx}`
      const r = el.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) continue
      const pos = { left: r.left - box.left, top: r.top - box.top }
      next.set(key, pos)
      const old = prev.get(key)
      if (!old) {
        if (animateInsert) enter(el, { y: 6, duration: MOTION.fast, delay: Math.min(idx, 5) * 0.02 })
        continue
      }
      const dx = old.left - pos.left
      const dy = old.top - pos.top
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue
      slide(el, dx, dy, MOTION.fast)
    }
    flipRects.set(root, next)
  }, deps)
}

// 弹窗「从哪来回哪去」：进场把面板从触发元素的位置/尺寸放大到原尺寸，退场沿同一条
// 路径缩回去，播完再让调用方卸载。只动 transform/opacity。
// 触发元素：最近 800ms 内 pointerdown 过的那颗按钮优先——手指落在哪就从哪长出来；
// 否则退回 activeElement（键盘回车打开时焦点在按钮上）。手机上点按钮不聚焦，
// 只看 activeElement 会从上一次聚焦的输入框里长出来。
const FALLBACK_FROM = { dx: 0, dy: 12, s: 0.9 }
let lastTrigger = null
let lastTriggerAt = 0
if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', (e) => {
    const t = e.target
    lastTrigger = t && typeof t.closest === 'function'
      ? (t.closest('button, .btn, [role="button"], a, label, summary') || t)
      : null
    lastTriggerAt = Date.now()
  }, true)
}

function rectOf (el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0 ? r : null
}

function triggerBox () {
  if (lastTrigger && Date.now() - lastTriggerAt < 800) {
    const recent = rectOf(lastTrigger)
    if (recent) return recent
  }
  const active = typeof document === 'undefined' ? null : document.activeElement
  return active && active !== document.body ? rectOf(active) : null
}

// 返回 [带动效关闭函数, 是否正在关]。close(() => 真正卸载/清状态)：动画播完才回调；
// 关闭期间第二个参数为 true，调用方据此禁用其它按钮——否则退场那 220ms 里还能点到
// 「确认/保存」，用户明明按了取消，动作却照跑。
export function useMorphDialog (backRef, boxRef, open) {
  const from = useRef(null)
  const closing = useRef(false)
  const [isClosing, setClosing] = useState(false)
  useLayoutEffect(() => {
    if (!open) { closing.current = false; setClosing(false); return }
    const box = boxRef.current
    if (!box) return
    enter(backRef.current, { y: 0, duration: MOTION.fast })
    const r = box.getBoundingClientRect()
    const src = triggerBox()
    // 兜底也记参数：退场同样缩回中心，不然取消时是「啪」地消失。
    const f = src ? morphFrom(src, r) : FALLBACK_FROM
    from.current = f || FALLBACK_FROM
    if (!motionOK() || !f) return
    play(box, {
      transform: [`translate3d(${f.dx}px, ${f.dy}px, 0) scale(${f.s})`, 'translate3d(0px, 0px, 0px) scale(1)'],
      opacity: [0.3, 1]
    }, { duration: MOTION.base, ease: EASE })
  }, [open])
  const close = useCallback((done) => {
    if (closing.current) return
    const box = boxRef.current
    const back = backRef.current
    if (!box || !motionOK() || typeof animate !== 'function') { done(); return }
    const f = from.current || FALLBACK_FROM
    closing.current = true
    setClosing(true)
    let fired = false
    const fire = () => {
      if (fired) return
      fired = true
      done()
      // 父级可能因 busy 守卫拒绝关闭：下一帧面板还在就解锁，否则用户再也关不掉。
      window.requestAnimationFrame(() => {
        if (box.isConnected) { closing.current = false; setClosing(false) }
      })
    }
    // 不用 play()：它结束时清掉内联样式，退场最后一帧会被拉回原尺寸闪一下；
    // 这里动画一结束就卸载，没必要清理。fill 保持 none。
    animate(box, {
      transform: ['translate3d(0px, 0px, 0px) scale(1)', `translate3d(${f.dx}px, ${f.dy}px, 0) scale(${f.s})`],
      opacity: [1, 0]
    }, { duration: MOTION.fast, ease: EASE }).then(fire, fire)
    if (back) animate(back, { opacity: [1, 0] }, { duration: MOTION.fast, ease: 'ease-out' })
    setTimeout(fire, MOTION.fast * 1000 + 160)
  }, [])
  return [close, isClosing]
}
