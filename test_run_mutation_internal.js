'use strict'

// run_mutation.js 内部函数补测：纯函数 + 文件系统操作
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  lineColumn, isIdentStart, isIdentPart,
  lineTriple, numberBefore, numberAfter,
  mapLimit, saveCheckpoint, loadCheckpoint,
  copyProject, linkNodeModules, applyMutants,
  generateMutants, positiveIntEnv, main,
  DEFAULT_TIMEOUT_MS, DEFAULT_IDLE_MS
} = require('./run_mutation')

let pass = 0
// check 必须等待 fn 完成：异步用例（mapLimit 等）若不被 await，
// ✅ 与 pass++ 会在断言真正执行前就发生，导致「假绿 + 计数虚增」。
const check = async (name, fn) => { await fn(); pass++; console.log(`  ✅ ${name}`) }

;(async () => {
  console.log('\n📂 run_mutation 内部函数补测')

  // ===== lineColumn =====
  console.log('\n--- lineColumn ---')
  await check('单行偏移', () => {
    const r = lineColumn('hello world', 6)
    assert.strictEqual(r.line, 1)
    assert.strictEqual(r.column, 6)
  })
  await check('多行偏移', () => {
    const r = lineColumn('line1\nline2\nline3', 14)
    assert.strictEqual(r.line, 3)
    assert.strictEqual(r.column, 2)
  })
  await check('偏移 0', () => {
    const r = lineColumn('abc', 0)
    assert.strictEqual(r.line, 1)
    assert.strictEqual(r.column, 0)
  })
  await check('行首偏移', () => {
    const r = lineColumn('aaa\nbbb', 4)
    assert.strictEqual(r.line, 2)
    assert.strictEqual(r.column, 0)
  })

  // ===== isIdentStart / isIdentPart =====
  console.log('\n--- isIdentStart / isIdentPart ---')
  await check('isIdentStart 字母', () => assert.strictEqual(isIdentStart('a'), true))
  await check('isIdentStart 下划线', () => assert.strictEqual(isIdentStart('_'), true))
  await check('isIdentStart 美元符', () => assert.strictEqual(isIdentStart('$'), true))
  await check('isIdentStart 数字(非法)', () => assert.strictEqual(isIdentStart('1'), false))
  await check('isIdentStart 空字符', () => assert.strictEqual(isIdentStart(''), false))
  await check('isIdentPart 数字', () => assert.strictEqual(isIdentPart('1'), true))
  await check('isIdentPart 字母', () => assert.strictEqual(isIdentPart('z'), true))
  await check('isIdentPart 运算符(非法)', () => assert.strictEqual(isIdentPart('+'), false))

  // ===== numberBefore / numberAfter =====
  console.log('\n--- numberBefore / numberAfter ---')
  await check('numberBefore 紧邻数字', () => {
    assert.strictEqual(numberBefore('5 通过', 2), '5')
  })
  await check('numberBefore 空白间隔', () => {
    assert.strictEqual(numberBefore('5  通过', 3), '5')
  })
  await check('numberBefore 无数字', () => {
    assert.strictEqual(numberBefore('通过', 2), null)
  })
  await check('numberAfter 紧邻数字', () => {
    assert.strictEqual(numberAfter('共 10', 0, 1), '10')
  })
  await check('numberAfter 空白间隔', () => {
    assert.strictEqual(numberAfter('共  10', 0, 1), '10')
  })
  await check('numberAfter 无数字', () => {
    assert.strictEqual(numberAfter('共', 0, 1), null)
  })

  // ===== lineTriple =====
  console.log('\n--- lineTriple ---')
  await check('标准格式 "3 通过, 1 失败, 共 4"', () => {
    const r = lineTriple('3 通过, 1 失败, 共 4')
    assert.deepStrictEqual(r, ['3', '1', '4'])
  })
  await check('无 "共" 返回 null', () => {
    assert.strictEqual(lineTriple('3 通过, 1 失败'), null)
  })
  await check('无 "失败" 返回 null', () => {
    assert.strictEqual(lineTriple('3 通过, 共 4'), null)
  })
  await check('无 "通过" 返回 null', () => {
    assert.strictEqual(lineTriple('1 失败, 共 4'), null)
  })
  await check('取最后一个 "共 N"', () => {
    const r = lineTriple('共 99, 3 通过, 1 失败, 共 4')
    assert.deepStrictEqual(r, ['3', '1', '4'])
  })
  await check('前置无关 "通过/失败" 不抢答', () => {
    const r = lineTriple('检查通过：之前失败 0，3 通过, 1 失败, 共 4')
    assert.deepStrictEqual(r, ['3', '1', '4'])
  })

  // ===== positiveIntEnv（review F9）=====
  console.log('\n--- positiveIntEnv ---')
  await check('未设置/空串回落默认值', () => {
    delete process.env.XBK_TEST_POSITIVE_INT
    assert.strictEqual(positiveIntEnv('XBK_TEST_POSITIVE_INT', 50), 50)
    process.env.XBK_TEST_POSITIVE_INT = ''
    assert.strictEqual(positiveIntEnv('XBK_TEST_POSITIVE_INT', 50), 50)
    delete process.env.XBK_TEST_POSITIVE_INT
  })
  await check('正整数原样返回', () => {
    process.env.XBK_TEST_POSITIVE_INT = '7'
    assert.strictEqual(positiveIntEnv('XBK_TEST_POSITIVE_INT', 50), 7)
    delete process.env.XBK_TEST_POSITIVE_INT
  })
  await check('负值/零/小数/非数字回落默认值（不按非法值运行）', () => {
    // MUTATION_BATCH=-1 会让批次循环 i += batchSize 反向递增并无限 push（OOM）；
    // MUTATION_CONCURRENCY=-1 会让 mapLimit 零并发空转。非法值必须回落默认值并告警。
    for (const bad of ['-1', '0', '1.5', 'abc', 'NaN', 'Infinity']) {
      process.env.XBK_TEST_POSITIVE_INT = bad
      assert.strictEqual(positiveIntEnv('XBK_TEST_POSITIVE_INT', 50), 50, `${bad} 应回落默认值`)
    }
    delete process.env.XBK_TEST_POSITIVE_INT
  })

  // ===== 默认挂死判据：总上限必须大于静默线（C10-033）=====
  // 两条定时器同时 arm、先到者 trip。默认 idle(180s) > 默认 total(90s) 时静默线永远后到 ⇒ 死配置：
  // 生产默认跑法下「连续静默」这条语义从没生效过，挂死只能等墙钟总上限；而 90s 墙钟本身还会把
  // 慢机器上 170–205s 的正常运行误判成挂死（v3.282 的语义只在调大 total 之后才成立）。
  console.log('\n--- 默认总上限 vs 静默线（C10-033）---')
  await check('默认 total 严格大于默认 idle（否则静默线永不触发）', () => {
    assert.strictEqual(typeof DEFAULT_TIMEOUT_MS, 'number',
      '必须导出默认总上限常量：默认值本身要能被断言锁住，不能只写在 main() 的调用参数里')
    assert.strictEqual(typeof DEFAULT_IDLE_MS, 'number', '必须导出默认静默线常量（供不变量断言与文档对齐）')
    assert.strictEqual(DEFAULT_IDLE_MS, 180000,
      '静默线默认值不得为了让不变量成立而下调：180s = 最慢单套件静默 ~45s 的 4× 余量')
    assert.ok(DEFAULT_TIMEOUT_MS > DEFAULT_IDLE_MS,
      `默认总上限 ${DEFAULT_TIMEOUT_MS}ms 必须大于静默线 ${DEFAULT_IDLE_MS}ms，否则静默线永不先到`)
    assert.ok(DEFAULT_TIMEOUT_MS >= 2 * DEFAULT_IDLE_MS,
      '总上限至少要留两个静默窗口：否则一次慢批次（连续输出但很慢）会先撞总上限，静默线仍无意义')
  })
  await check('main() 未设环境变量时用上述默认值，且实际生效的 idle < total（行为断言）', async () => {
    const savedTimeout = process.env.MUTATION_TIMEOUT
    const savedIdle = process.env.MUTATION_IDLE_MS
    let captured = null
    try {
      delete process.env.MUTATION_TIMEOUT
      delete process.env.MUTATION_IDLE_MS
      // 基线 evaluate 抛错即中止 main()：此时还没写断点、没进批次循环，只留下「实际生效的超时参数」。
      await assert.rejects(
        () => main({
          allowLocal: true,
          evaluate: async (mutants, files, timeoutMs, idleMs) => {
            captured = { mutants: mutants.length, timeoutMs, idleMs }
            throw new Error('probe-stop')
          }
        }),
        /probe-stop/,
        '基线 evaluate 的异常必须原样穿出 main()（否则捕获不到实际生效的超时参数）'
      )
    } finally {
      if (savedTimeout === undefined) delete process.env.MUTATION_TIMEOUT
      else process.env.MUTATION_TIMEOUT = savedTimeout
      if (savedIdle === undefined) delete process.env.MUTATION_IDLE_MS
      else process.env.MUTATION_IDLE_MS = savedIdle
    }
    assert.ok(captured, 'main() 必须先跑一次未套变异的基线，才能观测到实际生效的超时参数')
    assert.strictEqual(captured.mutants, 0, '基线运行不应携带任何变异体')
    assert.strictEqual(captured.timeoutMs, DEFAULT_TIMEOUT_MS, '默认总上限必须来自 DEFAULT_TIMEOUT_MS')
    assert.strictEqual(captured.idleMs, DEFAULT_IDLE_MS, '默认静默线必须来自 DEFAULT_IDLE_MS')
    assert.ok(captured.idleMs < captured.timeoutMs,
      `实际生效的 idle(${captured.idleMs}ms) 必须小于 total(${captured.timeoutMs}ms)`)
  })
  await check('显式配成 idle >= total 时必须响亮告警（配置层不变量）', async () => {
    const savedTimeout = process.env.MUTATION_TIMEOUT
    const savedIdle = process.env.MUTATION_IDLE_MS
    const warnings = []
    const originalWarn = console.warn
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')) }
    try {
      process.env.MUTATION_TIMEOUT = '90000'
      process.env.MUTATION_IDLE_MS = '180000'
      await assert.rejects(
        () => main({ allowLocal: true, evaluate: async () => { throw new Error('probe-stop') } }),
        /probe-stop/
      )
    } finally {
      console.warn = originalWarn
      if (savedTimeout === undefined) delete process.env.MUTATION_TIMEOUT
      else process.env.MUTATION_TIMEOUT = savedTimeout
      if (savedIdle === undefined) delete process.env.MUTATION_IDLE_MS
      else process.env.MUTATION_IDLE_MS = savedIdle
    }
    assert.ok(warnings.some(w => /静默线永远不会先触发/.test(w)),
      'idle >= total 时静默线永远后到，必须在入口响亮告警（不得静默按死配置跑）：' + JSON.stringify(warnings))
  })

  // ===== mapLimit =====
  console.log('\n--- mapLimit ---')
  async function trackConcurrency (limit, count) {
    let concurrent = 0; let maxConcurrent = 0
    await mapLimit(Array.from({ length: count }), limit, async () => {
      concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise(resolve => setTimeout(resolve, 10)); concurrent--
    })
    return maxConcurrent
  }
  await check('顺序执行结果', async () => {
    const results = await mapLimit([1, 2, 3], 2, async (x) => x * 2)
    assert.deepStrictEqual(results, [2, 4, 6])
  })
  await check('limit=1 串行', async () => {
    assert.strictEqual(await trackConcurrency(1, 3), 1)
  })
  await check('limit=2 最多 2 并发', async () => {
    assert.strictEqual(await trackConcurrency(2, 4), 2)
  })
  await check('空数组返回空', async () => {
    const r = await mapLimit([], 5, async () => 1)
    assert.deepStrictEqual(r, [])
  })
  await check('limit 大于 items 长度', async () => {
    const r = await mapLimit([1, 2], 10, async (x) => x + 1)
    assert.deepStrictEqual(r, [2, 3])
  })
  await check('limit<1 抛错（不得静默零并发空转，review F9）', async () => {
    await assert.rejects(() => mapLimit([1, 2], 0, async (x) => x), /并发度必须是正整数/)
    await assert.rejects(() => mapLimit([1, 2], -1, async (x) => x), /并发度必须是正整数/)
  })

  // ===== saveCheckpoint / loadCheckpoint =====
  console.log('\n--- saveCheckpoint / loadCheckpoint ---')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-ckpt-'))
  try {
    await check('保存后读取一致', () => {
      const file = path.join(tmpDir, 'ckpt.json')
      const state = { killed: [[1, 'ok']], survived: [], pending: [[2, 3]] }
      saveCheckpoint(file, state)
      const loaded = loadCheckpoint(file)
      assert.deepStrictEqual(loaded, state)
    })
    await check('原子写入：临时文件已 rename', () => {
      const file = path.join(tmpDir, 'ckpt2.json')
      saveCheckpoint(file, { a: 1 })
      assert.ok(fs.existsSync(file), '目标文件应存在')
      assert.ok(!fs.existsSync(`${file}.${process.pid}.tmp`), '临时文件应已清理')
    })
    await check('读取不存在文件返回 null', () => {
      assert.strictEqual(loadCheckpoint(path.join(tmpDir, 'nonexistent.json')), null)
    })
    await check('读取非法 JSON 返回 null', () => {
      const file = path.join(tmpDir, 'bad.json')
      fs.writeFileSync(file, 'not json{{{', 'utf8')
      assert.strictEqual(loadCheckpoint(file), null)
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // ===== copyProject + applyMutants =====
  console.log('\n--- copyProject / applyMutants ---')
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-proj-'))
  try {
    await check('copyProject 复制文件与 node_modules symlink（缺依赖时按契约抛错）', () => {
      // node_modules 属必选输入（#136 review F3）：symlinkSync 不校验目标是否存在，缺依赖时会留下
      // 悬空链接 → 沙箱内套件必然失败 → 每个变异体被判 killed → 分数虚高且 exit 0（不响亮的假绿）。
      // 故未 npm ci 的环境下必须抛错；有依赖时仍按原断言核对复制结果与 symlink。
      if (!fs.existsSync(path.resolve(__dirname, 'node_modules'))) {
        assert.throws(
          () => copyProject(projDir, ['xbk_utils.js']),
          /缺少 node_modules/,
          '无 node_modules 时应抛错，而不是留下悬空 symlink（不响亮的假绿）'
        )
        return
      }
      copyProject(projDir, ['xbk_utils.js'])
      assert.ok(fs.existsSync(path.join(projDir, 'test_filter.js')), 'test_filter.js 应复制')
      assert.ok(fs.existsSync(path.join(projDir, 'package.json')), 'package.json 应复制')
      // 依赖指纹夹具：test_ci_skip_suites.js 直接 readFileSync('package-lock.json')。漏拷时该套件在
      // 沙箱里 ENOENT 红（固定清单以外唯一未覆盖的根文件），evaluate 恒 fail → test_run_mutation_cli 失败。
      assert.ok(fs.existsSync(path.join(projDir, 'package-lock.json')), 'package-lock.json 应复制（test_ci_skip_suites.js 依赖指纹用例读取它）')
      assert.ok(fs.existsSync(path.join(projDir, 'xbk_utils.js')), 'xbk_utils.js 应复制')
      assert.ok(fs.existsSync(path.join(projDir, 'run_mutation.js')), 'run_mutation.js 应复制（多个单元套件顶层 require 它）')
      assert.ok(fs.existsSync(path.join(projDir, 'CHANGELOG.md')), 'CHANGELOG.md 应复制（test_filter.js 版本一致性用例读取它）')
      // #143 回归：漏拷 check-version.js 会让 test_check_version.js 在沙箱里 MODULE_NOT_FOUND，
      // 进而使 test_run_mutation_cli.js 的「沙箱内单元测试应整体通过」断言失败（沙箱整体红）
      assert.ok(fs.existsSync(path.join(projDir, 'check-version.js')), 'check-version.js 应复制（test_check_version.js 顶层 require 它）')
      assert.ok(fs.existsSync(path.join(projDir, '.github/workflows/test.yml')), '.github/workflows/test.yml 应复制（test_ci_skip_suites.js 读取它与显式步骤对账）')
      // S0 回归：AST 断言层与源码文本断言闸的输入必须进沙箱——漏拷 test_support/ 会让后续包的结构断言
      // MODULE_NOT_FOUND、漏拷白名单会让闸脚本 ENOENT，两种都是「沙箱内套件整体红」的假红。
      assert.ok(fs.existsSync(path.join(projDir, 'test_support/source_model.js')), 'test_support/source_model.js 应复制（后续包的 AST 断言 require 它）')
      assert.ok(fs.existsSync(path.join(projDir, 'scripts/source-text-assert.allowlist.json')), '白名单应复制（check-source-text-asserts.js 读取它）')
      // 回归：C7-052 结构红线在 test_console.js 里直接读 README.md/SYSTEM_CONTRACT.md，
      // 漏拷 → 沙箱 ENOENT → 基线整体红 → 8066 个变异体全记 survived（门禁假红）
      for (const doc of ['README.md', 'AGENTS.md', 'SYSTEM_CONTRACT.md', 'CONTRIBUTING.md', 'SECURITY.md']) {
        assert.ok(fs.existsSync(path.join(projDir, doc)), `${doc} 应复制（test_console 结构红线 / 文档行数闸门读取它）`)
      }
      const nmStat = fs.lstatSync(path.join(projDir, 'node_modules'))
      assert.ok(nmStat.isSymbolicLink(), 'node_modules 应为 symlink')
    })
    await check('linkNodeModules 来源根缺 node_modules 必抛错且不留悬空 symlink（自建临时目录，CI 亦必执行）', () => {
      // 上一条用例把「缺依赖必抛错」交给本机是否 npm ci 决定：CI 在 npm ci 之后必然存在 node_modules，
      // 那条 assert.throws 分支在 CI 中永不执行——删掉 run_mutation.js 的 throw，CI 依然全绿（不响亮的假绿）。
      // 此处改从依赖注入点触发：来源根是自己造的临时目录（确实没有 node_modules），与 CI 是否装好依赖无关，
      // 任何环境都会走到「必须抛错」这条分支，且断言覆盖「不能留下悬空 symlink」这一原始危害。
      const noDepsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-nodeps-src-'))
      const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-nodeps-dst-'))
      try {
        assert.throws(
          () => linkNodeModules(linkDir, noDepsRoot),
          /缺少 node_modules/,
          '来源根缺 node_modules 时应抛错，而不是留下悬空 symlink（不响亮的假绿）'
        )
        // existsSync 跟随链接，悬空 symlink 同样返回 false——故必须用 lstatSync 确认「连条目都没有」
        assert.throws(
          () => fs.lstatSync(path.join(linkDir, 'node_modules')),
          /ENOENT/,
          '抛错须先于 symlinkSync：目标目录不得留下 node_modules 条目（含悬空链接）'
        )
      } finally {
        fs.rmSync(noDepsRoot, { recursive: true, force: true })
        fs.rmSync(linkDir, { recursive: true, force: true })
      }
    })
    await check('linkNodeModules 来源根有 node_modules 时建出可用 symlink（注入点正向对照）', () => {
      // 正向对照：证明来源根确实被采纳（若实现恒抛错或忽略 sourceRoot，本用例会失败）
      const depsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-deps-src-'))
      const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-deps-dst-'))
      try {
        fs.mkdirSync(path.join(depsRoot, 'node_modules'))
        const link = linkNodeModules(linkDir, depsRoot)
        assert.ok(fs.lstatSync(link).isSymbolicLink(), 'node_modules 应为 symlink')
        // realpath 比对：两侧都取真实路径，规避 macOS /tmp → /private/tmp 一类系统级链接差异
        assert.strictEqual(fs.realpathSync(link), fs.realpathSync(path.join(depsRoot, 'node_modules')), 'symlink 应指向来源根的 node_modules')
      } finally {
        fs.rmSync(depsRoot, { recursive: true, force: true })
        fs.rmSync(linkDir, { recursive: true, force: true })
      }
    })
    await check('copyProject 缺少调用方必选文件时抛错（固定清单加固回归）', () => {
      // 原实现遇缺失文件静默 continue，留下临时工程目录 MODULE_NOT_FOUND/ENOENT 的
      // 不响亮回归（#120/#122 一类根因）；加固后必选文件（extraTop + 调用方 files）缺失须抛错。
      assert.throws(
        () => copyProject(path.join(projDir, 'missing'), ['no_such_required_file.js']),
        /缺少必要文件: no_such_required_file\.js/
      )
    })
    await check('applyMutants 替换操作符（fixture 固定内容）', () => {
      const fixture = path.join(projDir, 'fixture.js')
      fs.writeFileSync(fixture, 'if (a && b) { c || d }', 'utf8')
      const mutants = [{ file: 'fixture.js', start: 6, end: 8, original: '&&', replacement: '||', kind: 'operator', id: 1 }]
      applyMutants(projDir, mutants)
      const modified = fs.readFileSync(fixture, 'utf8')
      assert.strictEqual(modified, 'if (a || b) { c || d }', '&& 应被替换为 ||')
    })
    await check('applyMutants 多变异体倒序应用不重叠（fixture）', () => {
      const fixture = path.join(projDir, 'fixture2.js')
      fs.writeFileSync(fixture, 'x && y && z', 'utf8')
      // 两个 &&：位置 2-4 和 7-9，倒序应用避免偏移
      const mutants = [
        { file: 'fixture2.js', start: 2, end: 4, original: '&&', replacement: '||', id: 1 },
        { file: 'fixture2.js', start: 7, end: 9, original: '&&', replacement: '||', id: 2 }
      ]
      applyMutants(projDir, mutants)
      const modified = fs.readFileSync(fixture, 'utf8')
      assert.strictEqual(modified, 'x || y || z', '两个 && 都应被替换')
    })
    await check('applyMutants 同偏移候选只套用一个（review F3，不产出第三种代码）', () => {
      // '<' 会在同一 [2,3) 生成两个候选（'<=' 与 '>'）。逐条套用会把两个都写进去：
      // 'a < b' → 'a >= b'（既非原码也非任一变异），'if (a<=b)' → 'if (a>)'（语法错）。
      const fixture = path.join(projDir, 'fixture3.js')
      fs.writeFileSync(fixture, 'a < b', 'utf8')
      const mutants = [
        { file: 'fixture3.js', start: 2, end: 3, original: '<', replacement: '<=', id: 1 },
        { file: 'fixture3.js', start: 2, end: 3, original: '<', replacement: '>', id: 2 }
      ]
      applyMutants(projDir, mutants)
      const modified = fs.readFileSync(fixture, 'utf8')
      assert.ok(modified === 'a <= b' || modified === 'a > b',
        `同偏移只应套用一个候选，实际 ${JSON.stringify(modified)}`)
      assert.notStrictEqual(modified, 'a >= b', '不得同时套用两个同偏移候选（产出第三种代码）')
    })
    await check('applyMutants 真实 generateMutants 候选全量套用后仍是合法单变异（review F3）', () => {
      // 报告建议口径：'a <= b' 的全部候选套用后，输出必须等于「原码套用其中一个候选」。
      const fixture = path.join(projDir, 'fixture4.js')
      const source = 'if (a<=b) { c() }'
      fs.writeFileSync(fixture, source, 'utf8')
      const mutants = generateMutants('fixture4.js', source)
      assert.ok(mutants.length >= 2, '同一 [start,end) 应生成两个候选')
      assert.strictEqual(new Set(mutants.map(m => `${m.start}:${m.end}`)).size, 1, 'fixture 的候选应同偏移')
      applyMutants(projDir, mutants)
      const modified = fs.readFileSync(fixture, 'utf8')
      assert.ok(modified === 'if (a<b) { c() }' || modified === 'if (a>b) { c() }',
        `全量套用后应是合法单变异，实际 ${JSON.stringify(modified)}`)
      // 上面的整串相等断言已强于「能解析」：两个允许值都是合法的单变异源码。
      // 故不再额外做动态求值式语法校验（原 new Function 触发 Sonar S1523，
      // 改 spawn node --check 又会引入对 process.execPath 的依赖，本地跑不动）。
    })
    await check('applyMutants 返回真正套用的候选 id（评审 #143-2：批级结果不得外溢）', () => {
      // 同区间两个候选只有 1 个进沙箱，返回值必须只含它——调用方据此把批级 pass/killed 记到
      // 正确候选头上，未套用者重新评估，否则 killed 会被记成 alive。
      const fixture = path.join(projDir, 'fixture_overlap.js')
      fs.writeFileSync(fixture, 'a < b', 'utf8')
      const mutants = [
        { file: 'fixture_overlap.js', start: 2, end: 3, original: '<', replacement: '<=', id: 101 },
        { file: 'fixture_overlap.js', start: 2, end: 3, original: '<', replacement: '>', id: 102 }
      ]
      const applied = applyMutants(projDir, mutants)
      assert.ok(Array.isArray(applied), 'applyMutants 应返回已套用候选 id 数组')
      assert.strictEqual(applied.length, 1, `同区间只应套用 1 个候选，实际 ${JSON.stringify(applied)}`)
      assert.ok(applied[0] === 101 || applied[0] === 102, '返回的 id 必须是入参候选之一')
      // 全部互不重叠时，返回值应覆盖全部候选
      const fixture2 = path.join(projDir, 'fixture_nooverlap.js')
      fs.writeFileSync(fixture2, 'x && y && z', 'utf8')
      const disjoint = [
        { file: 'fixture_nooverlap.js', start: 2, end: 4, original: '&&', replacement: '||', id: 201 },
        { file: 'fixture_nooverlap.js', start: 7, end: 9, original: '&&', replacement: '||', id: 202 }
      ]
      const applied2 = applyMutants(projDir, disjoint)
      assert.deepStrictEqual([...applied2].sort((a, b) => a - b), [201, 202], '不重叠候选应全部套用')
    })
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true })
  }

  console.log(`\n🎉 test_run_mutation_internal 全部通过（${pass} 项）`)
})().catch((e) => { console.error(e); process.exit(1) })
