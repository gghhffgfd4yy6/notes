#!/usr/bin/env node
'use strict'
// 依赖指纹：缓存身份里的 deps 段，取 package-lock.json 的**依赖内容**哈希，
// 但**剔除根版本号**（顶层 version 与 packages[""].version）。
//
// 为什么不再直接 hashFiles('package-lock.json')：本仓每次发版/功能提交都会 bump package.json 的
// version（同时 lockfile 顶层的 version / packages[""].version 同步变化），于是「改个版本号」也会
// 让全部 mutation 段的缓存 key 与兜底前缀一起失效 ⇒ 每轮发版后全量重算。依赖集合/版本/完整性没变时
// 缓存身份不该变；而任何依赖增删改（versions/integrity/dependencies/devDependencies/engines 等）
// 仍会改变指纹（fail-closed：读不到/不是合法 JSON 一律非零退出，不回退空指纹）。
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// 递归按键名排序的确定性序列化：lockfile 排版/键序变化不影响指纹，只有内容变化才变。
// 排序用 UTF-16 码元序（`<`/`>` 比较）而不是 localeCompare：localeCompare 依赖 ICU 的
// 区域/版本，Node/ICU 升级可能改变同一份 lockfile 的键序 ⇒ 缓存身份无故漂移、全段全量重算。
// 本文件已按 .codacy.yml 整文件排除，不需要为扫描器改回 localeCompare。
function canonicalize (value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonicalize(entry)])
    )
  }
  return value
}

function fingerprint (lockText) {
  const lock = JSON.parse(lockText)
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)) {
    throw new Error('package-lock.json 顶层不是对象')
  }
  // 结构校验（C11-006，fail-closed）：`{}`、缺 lockfileVersion、缺 packages（v2/v3）或 dependencies（v1）
  // 的 JSON 以前也能算出「合法」sha256 ⇒ 任何形态退化的 lockfile 都会得到一个稳定但**无意义**的身份，
  // 从而把依赖变化静默折叠成同一个缓存 key。宁可响亮失败（step 判红 ⇒ 不写 output），也不发空身份。
  const version = lock.lockfileVersion
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`package-lock.json 缺合法 lockfileVersion（实得 ${JSON.stringify(version)}）`)
  }
  if (version >= 2) {
    if (!lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages) ||
        Object.keys(lock.packages).length === 0) {
      throw new Error('lockfileVersion ≥2 的 package-lock.json 必须含非空 packages 对象')
    }
  } else if (!lock.dependencies || typeof lock.dependencies !== 'object' || Array.isArray(lock.dependencies)) {
    throw new Error('lockfileVersion 1 的 package-lock.json 必须含 dependencies 对象')
  }
  // 根版本号不参与缓存身份：只删 version 字段，其余（名称、依赖声明、lockfileVersion）照旧。
  delete lock.version
  if (lock.packages && typeof lock.packages === 'object' && lock.packages[''] &&
      typeof lock.packages[''] === 'object' && !Array.isArray(lock.packages[''])) {
    delete lock.packages[''].version
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(lock))).digest('hex')
}

if (require.main === module) {
  try {
    // 只读取仓库根 package-lock.json：不接受 CLI 路径参数（避免把任意路径当依赖身份输入）。
    const lockPath = path.join(__dirname, '..', 'package-lock.json')
    // 本文件按 .codacy.yml 整文件排除（non-literal fs / object-injection 属误报；行内 nosemgrep
    // 对这两类无效，勿再加——见 .codacy.yml 的 P1/S2 段实测口径）。
    const hash = fingerprint(fs.readFileSync(lockPath, 'utf8'))
    process.stdout.write(hash + '\n')
  } catch (err) {
    process.stderr.write(`dependency-fingerprint: ${err.message}\n`)
    process.exit(1)
  }
}

module.exports = { fingerprint }
