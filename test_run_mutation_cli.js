'use strict'

// 补 run_mutation.js 覆盖率：runTests（子进程运行测试）+ evaluate（复制项目→应用变异→运行测试）
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { runTests, evaluate, main, DEFAULT_FILES, mutantFingerprint, collectMutants, generateMutants, judgingTestFiles, defaultCheckpointFile } = require('./run_mutation')

// 沙箱红时的可诊断摘要：把「哪个套件红了、红的是哪条用例」抓出来。
// 只给 output.slice(-400) 时，末尾往往只剩最后一条套件描述（长描述），红在哪条用例被截掉，
// CI 上只能靠猜（本条曾因此把「沙箱内 test_batch 47/48」误判成剪裁环境问题）。
// 这里按 run_unit_tests.js 的实际输出形态提取：❌ 行（套件/用例）与「结果: … N 通过, M 失败」。
function sandboxFailureDetail (output) {
  const lines = String(output || '').split('\n')
  const marks = lines.filter((line) => /❌|✗|not ok/.test(line))
  const summary = lines.filter((line) => /结果[:：].*通过.*失败|通过 \d+ \/ 失败 \d+/.test(line))
  const picked = [...new Set([...marks, ...summary])].slice(-12)
  if (picked.length === 0) return `output 末尾：${String(output || '').slice(-400)}`
  return `失败明细（末 ${picked.length} 行）：${picked.join(' | ')}`
}

;(async () => {
  // 防重入：run_mutation.js 的 runTests 在临时目录内运行 run_unit_tests.js 时会设置
  // XBK_MUTATION_CHILD=1。本套件的 evaluate 场景会再次调用 evaluate（→ copyProject → 跑
  // run_unit_tests.js → 又跑到本套件），若不拦截将无限递归并超时。嵌套时直接跳过。
  if (process.env.XBK_MUTATION_CHILD === '1') {
    console.log('⏭  检测到 XBK_MUTATION_CHILD，跳过 runTests/evaluate 场景（防变异运行递归）')
    return
  }

  // ===== main：基线首跑（review F1） =====
  // 无基线时沙箱整体红会把每个变异体都判 killed → survived=0/timeout=0 → exit 0（假绿 100%）。
  // 用注入的 fake evaluate（deps.evaluate）复现「基线 fail」：只跑基线、不进批次、不写断点、退出码 1。
  {
    const originalExitCode = process.exitCode
    const originalCheckpoint = process.env.MUTATION_CHECKPOINT
    const ckpt = path.join(os.tmpdir(), `xbk-baseline-ckpt-${process.pid}.json`)
    const calls = []
    try {
      process.env.MUTATION_CHECKPOINT = ckpt
      await main({
        allowLocal: true,
        evaluate: async (mutants) => {
          calls.push(mutants.length)
          return { status: 'fail', code: 1, signal: null, output: '沙箱本来就有红套件', summary: ['0', '1', '1'] }
        }
      })
      assert.deepStrictEqual(calls, [0],
        '基线失败时只应跑一次未套变异的基线（mutants 为空），不得进入批次循环把红归因给变异体')
      assert.strictEqual(process.exitCode, 1, '基线失败必须非零退出（不得 survived=0 却 exit 0）')
      assert.ok(!fs.existsSync(ckpt), '基线失败不得写出断点文件（否则留下待判定的污染断点）')
    } finally {
      process.exitCode = originalExitCode
      if (originalCheckpoint === undefined) delete process.env.MUTATION_CHECKPOINT
      else process.env.MUTATION_CHECKPOINT = originalCheckpoint
      fs.rmSync(ckpt, { force: true })
    }
  }

  // ===== main：断点指纹（F4） =====
  // 断点只按位置 id（序号）恢复，源码一改全部 id 平移，旧 killed/survived 会被错记到别的候选头上
  // （分数虚高 + 真正改动过的代码免于变异）。指纹不匹配必须丢弃旧断点、从零重跑。
  {
    const originalExitCode = process.exitCode
    const originalCheckpoint = process.env.MUTATION_CHECKPOINT
    // 私有临时目录 + 固定文件名：共享 tmpdir 里用可预测文件名建文件属「不安全临时文件」
    // （CodeQL js/insecure-temporary-file）；mkdtempSync 出来的目录只有本用户可访问，文件名可固定。
    const ckpt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-fingerprint-')), 'checkpoint.json')
    const reportFile = path.join(__dirname, 'mutation-report.json')
    // 直接读并只吞 ENOENT，取代 existsSync→（后面的）write 这对 check-then-use
    // （CodeQL js/file-system-race）：语义不变（不存在仍记为 null，finally 里据此删除临时报告）。
    let hadReport = null
    try { hadReport = fs.readFileSync(reportFile) } catch (e) { if (e.code !== 'ENOENT') throw e }
    const calls = []
    try {
      process.env.MUTATION_CHECKPOINT = ckpt
      // 伪造上一轮的断点：指纹与当前源码不一致 + 第 1 个变异体已判定 + pending 为空
      fs.writeFileSync(ckpt, JSON.stringify({
        total: 1,
        batchSize: 50,
        fingerprint: 'deadbeef',
        killed: [[1, { status: 'killed' }]],
        survived: [],
        compileErrors: [],
        pending: []
      }))
      await main({
        allowLocal: true,
        evaluate: async (mutants) => {
          calls.push(mutants.length)
          return { status: 'pass', code: 0, signal: null, output: 'ok' }
        }
      })
      assert.strictEqual(calls[0], 0, '先跑未套变异的基线')
      assert.ok(calls.length > 1, '指纹不匹配的断点必须被丢弃并重新评估，不得直接继承旧结果收场')
      assert.ok(calls.slice(1).some(n => n > 0), '丢弃断点后应真正进入批次循环评估变异体')
    } finally {
      process.exitCode = originalExitCode
      if (originalCheckpoint === undefined) delete process.env.MUTATION_CHECKPOINT
      else process.env.MUTATION_CHECKPOINT = originalCheckpoint
      fs.rmSync(path.dirname(ckpt), { recursive: true, force: true })
      if (hadReport === null) fs.rmSync(reportFile, { force: true })
      else fs.writeFileSync(reportFile, hadReport)
    }
  }

  // ===== main：未判定变异体必须拉红（F4） =====
  // 报告里 status='pending' 的候选从未被任何批次评估；退出码此前只看 survived/timeout → exit 0
  // （「跑完了、分数很高」的假绿）。指纹匹配 + pending 为空即复现：第 1 个已判定、其余全部未判定。
  {
    const originalExitCode = process.exitCode
    const originalCheckpoint = process.env.MUTATION_CHECKPOINT
    // 同上一块：私有临时目录 + 固定文件名（CodeQL js/insecure-temporary-file）
    const ckpt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-undetermined-')), 'checkpoint.json')
    const reportFile = path.join(__dirname, 'mutation-report.json')
    // 同上一块：读失败只吞 ENOENT，消除 existsSync→write 的 check-then-use（CodeQL js/file-system-race）
    let hadReport = null
    try { hadReport = fs.readFileSync(reportFile) } catch (e) { if (e.code !== 'ENOENT') throw e }
    const calls = []
    try {
      process.env.MUTATION_CHECKPOINT = ckpt
      const fingerprint = mutantFingerprint(collectMutants(DEFAULT_FILES))
      assert.ok(fingerprint.length === 64, '变异集指纹应为 sha256 十六进制串')
      fs.writeFileSync(ckpt, JSON.stringify({
        total: 1,
        batchSize: 50,
        fingerprint,
        killed: [[1, { status: 'killed' }]],
        survived: [],
        compileErrors: [],
        pending: []
      }))
      await main({
        allowLocal: true,
        evaluate: async (mutants) => {
          calls.push(mutants.length)
          return { status: 'pass', code: 0, signal: null, output: 'ok' }
        }
      })
      assert.deepStrictEqual(calls, [0], '指纹匹配且 pending 为空时不应再跑任何批次')
      assert.strictEqual(process.exitCode, 1, '存在未判定变异体必须非 0 退出（不得 survived=0 却 exit 0）')
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'))
      const pending = report.mutants.filter(m => m.result && m.result.status === 'pending').length
      assert.ok(pending > 0, `报告应显式标出未判定（status=pending）的变异体，实际 ${pending} 个`)
      assert.ok(fs.existsSync(ckpt), '存在未判定项时断点文件应保留（供排查），不得静默删除')
    } finally {
      process.exitCode = originalExitCode
      if (originalCheckpoint === undefined) delete process.env.MUTATION_CHECKPOINT
      else process.env.MUTATION_CHECKPOINT = originalCheckpoint
      fs.rmSync(path.dirname(ckpt), { recursive: true, force: true })
      if (hadReport === null) fs.rmSync(reportFile, { force: true })
      else fs.writeFileSync(reportFile, hadReport)
    }
  }

  // ===== 默认断点文件按「仓库 + 进程」隔离（C10-041）=====
  // 旧默认固定写 ROOT/mutation-progress.json：同一 clone 里两份本机评估共用同一个文件——A 的 persist()
  // 覆盖 B 的进度、A 正常收尾的 unlink() 抹掉 B 的恢复点（并发时 B 还会把 A 的部分判定当成自己的续跑）。
  {
    assert.strictEqual(typeof defaultCheckpointFile, 'function',
      '必须导出 defaultCheckpointFile：默认断点路径要能与仓库根解耦，并且可被断言')
    const own = defaultCheckpointFile()
    const again = defaultCheckpointFile()
    assert.strictEqual(own, again, '同一进程内默认断点路径必须稳定（persist 每批写同一个文件）')
    assert.strictEqual(path.dirname(own), os.tmpdir(), `默认断点必须落在临时目录，实际 ${own}`)
    assert.ok(!path.resolve(own).startsWith(path.resolve(__dirname) + path.sep),
      `默认断点不得落在仓库内（否则是未跟踪文件 + 同 clone 共用），实际 ${own}`)
    assert.ok(path.basename(own).includes(String(process.pid)),
      `文件名必须含进程号（同机两份评估不得共享同一断点），实际 ${path.basename(own)}`)
    // 另一个进程（另一份评估）必须拿到不同路径
    const probe = spawnSync(process.execPath,
      ['-e', "process.stdout.write(require('./run_mutation').defaultCheckpointFile())"],
      { cwd: __dirname, encoding: 'utf8' })
    assert.strictEqual(probe.status, 0, '子进程探针必须能加载 run_mutation.js：' + (probe.stderr || ''))
    const childPath = String(probe.stdout || '').trim()
    assert.ok(childPath.length > 0, '子进程必须输出默认断点路径')
    assert.notStrictEqual(childPath, own,
      '两个进程（同机两份评估）的默认断点路径必须不同，否则会共享/互删同一个恢复点')
    // 生产路径不得回退到仓库根固定文件
    const src = fs.readFileSync(path.join(__dirname, 'run_mutation.js'), 'utf8')
    assert.ok(!/path\\.join\\(ROOT,\\s*'mutation-progress\\.json'\\)/.test(src),
      'main() 默认断点路径不得回退到仓库根固定文件（C10-041）')
  }
  // main() 未设 MUTATION_CHECKPOINT 时必须真的用默认路径：用「指纹匹配 + pending 为空」让它一次都不
  // 评估批次，停在「未判定」分支（该分支保留断点文件），据此核对文件落点。
  {
    const originalExitCode = process.exitCode
    const originalCheckpoint = process.env.MUTATION_CHECKPOINT
    const ckpt = defaultCheckpointFile()
    const rootCkpt = path.join(__dirname, 'mutation-progress.json')
    const reportFile = path.join(__dirname, 'mutation-report.json')
    let hadReport = null
    try { hadReport = fs.readFileSync(reportFile) } catch (e) { if (e.code !== 'ENOENT') throw e }
    const hadRootCkpt = fs.existsSync(rootCkpt)
    fs.rmSync(ckpt, { force: true })
    try {
      delete process.env.MUTATION_CHECKPOINT
      const fingerprint = mutantFingerprint(collectMutants(DEFAULT_FILES))
      fs.writeFileSync(ckpt, JSON.stringify({
        total: 1,
        batchSize: 50,
        fingerprint,
        killed: [[1, { status: 'killed' }]],
        survived: [],
        compileErrors: [],
        pending: []
      }))
      await main({ allowLocal: true, evaluate: async () => ({ status: 'pass', code: 0, signal: null, output: 'ok' }) })
      assert.strictEqual(process.exitCode, 1, '存在未判定项仍必须非 0 退出（语义不变）')
      assert.ok(fs.existsSync(ckpt), '未判定时断点必须保留在默认路径（供排查/续跑）')
      if (!hadRootCkpt) {
        assert.ok(!fs.existsSync(rootCkpt),
          '默认路径不得再写到仓库根 mutation-progress.json：同机两份评估会共享同一份断点并互删')
      }
    } finally {
      process.exitCode = originalExitCode
      if (originalCheckpoint === undefined) delete process.env.MUTATION_CHECKPOINT
      else process.env.MUTATION_CHECKPOINT = originalCheckpoint
      fs.rmSync(ckpt, { force: true })
      if (hadReport === null) fs.rmSync(reportFile, { force: true })
      else fs.writeFileSync(reportFile, hadReport)
    }
  }

  // ===== 断点指纹必须覆盖源文件原文与测试文件内容（F5） =====
  // 只哈希变异集（file/start/end/original/replacement）时，两类改动会让指纹原地不动、从而静默继承旧断点
  // （0 个批次被评估、旧 killed/survived 原样重印、exit 0 且无告警）：
  //   ① 等长且不触及变异 token 的源码改动（实测常量 1→9）：候选字段逐个相同；
  //   ② 任何 test_*.js 改动：测试变更直接改变「哪些变异体被杀」。
  // 此处用合成项目（注入 root/sourceFiles/testFiles）分别复现两类改动——不动真实工作区。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-fingerprint-inputs-'))
    try {
      const t1 = 'const a = 1\nif (a === 1) { module.exports = a }\n'
      const t2 = 'const a = 9\nif (a === 1) { module.exports = a }\n'
      const opts = { root: dir, sourceFiles: ['xbk_a.js'], testFiles: ['test_b.js'] }
      fs.writeFileSync(path.join(dir, 'xbk_a.js'), t1)
      fs.writeFileSync(path.join(dir, 'test_b.js'), 'console.log(1)\n')
      const m1 = generateMutants('xbk_a.js', t1)
      const fSource1 = mutantFingerprint(m1, opts)
      // ① 等长源码改动：先断言候选字段完全不变（前提），再要求指纹必须变
      fs.writeFileSync(path.join(dir, 'xbk_a.js'), t2)
      const m2 = generateMutants('xbk_a.js', t2)
      assert.deepStrictEqual(m2, m1, '等长源码改动（1→9，不触及变异 token）不应改变变异集（本条回归成立的前提）')
      const fSource2 = mutantFingerprint(m2, opts)
      assert.notStrictEqual(fSource2, fSource1,
        '等长且未触及变异 token 的源码改动必须改变断点指纹（修前指纹不变 → 静默继承旧断点）')
      // ② 仅改测试文件（等长 1→2）：变异集与源文件都不动，指纹仍必须变
      fs.writeFileSync(path.join(dir, 'test_b.js'), 'console.log(2)\n')
      const fTest = mutantFingerprint(m2, opts)
      assert.notStrictEqual(fTest, fSource2,
        '仅改测试文件（等长 1→2）必须改变断点指纹（测试改动会改变哪些变异体被杀）')
      // ③ 生产调用路径（不传 options）必须真的把测试链纳入：清单含入口/注册表/单元套件，且不含不参与的套件
      const judged = judgingTestFiles()
      assert.ok(judged.includes('run_unit_tests.js') && judged.includes('test_suites.js'),
        '参与判定的测试清单必须含测试入口与套件注册表（它们决定实际跑哪些套件）')
      assert.ok(judged.includes('test_filter.js'), '参与判定的测试清单必须含单元套件文件本体')
      assert.ok(!judged.includes('test_app_p.js') && !judged.includes('test_mutation_ranges.js'),
        'integration / mutationSkip 套件不在变异评估里跑，不应进指纹（进了会让清单口径悄悄漂移）')
      assert.strictEqual(mutantFingerprint(collectMutants(DEFAULT_FILES)).length, 64,
        '生产调用路径（不传 options）应能直接算出 sha256 指纹')
      console.log('✅ 断点指纹覆盖源文件原文与测试文件内容（等长源码改动 / 仅改测试文件均改变指纹）')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // ===== runTests：子进程运行测试的 3 种场景 =====
  // runTests 在指定目录运行 DEFAULT_TEST=['node', 'run_unit_tests.js']

  // 场景 1：测试通过（process.exit(0) + 输出汇总）→ status='pass'
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-runtests-pass-'))
    try {
      fs.writeFileSync(path.join(dir, 'run_unit_tests.js'), `
        console.log('3 通过, 0 失败, 共 3')
        process.exit(0)
      `)
      const result = await runTests(dir, 10000)
      assert.strictEqual(result.status, 'pass', '通过的测试应返回 pass')
      assert.strictEqual(result.code, 0, '退出码应为 0')
      assert.ok(result.output.includes('3 通过'), 'output 应包含测试汇总')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // 场景 2：测试失败（process.exit(1)）→ status='fail'
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-runtests-fail-'))
    try {
      fs.writeFileSync(path.join(dir, 'run_unit_tests.js'), `
        console.error('测试失败')
        process.exit(1)
      `)
      const result = await runTests(dir, 10000)
      assert.strictEqual(result.status, 'fail', '失败的测试应返回 fail')
      assert.strictEqual(result.code, 1, '退出码应为 1')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // 场景 3：测试超时（死循环）→ status='timeout'
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-runtests-timeout-'))
    try {
      fs.writeFileSync(path.join(dir, 'run_unit_tests.js'), `
        while (true) {}
      `)
      const result = await runTests(dir, 500) // 500ms 超时
      assert.strictEqual(result.status, 'timeout', '超时的测试应返回 timeout')
      // 超时契约断言放在确定触发 timeout 的场景（死循环 500ms），而非 evaluate 分支——
      // evaluate 用 180s 超时跑全量套件，CI 中几乎不会走到 timeout，那里的断言形同虚设（仅作防御保留）。
      assert.strictEqual(result.code, null, '超时结果应显式返回 code: null（不是 undefined）')
      assert.strictEqual(result.signal, 'SIGKILL', '超时应记录 SIGKILL')
      assert.ok(Array.isArray(result.summary), '超时结果应返回 summary 数组（与正常运行路径契约对称）')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // 场景 3b：超时必须杀整个进程组（F6）。只 kill 直接子进程时，它派生的孙进程（真实的套件进程）
  // 仍是孤儿并持有 stdout/stderr 管道 → 'close' 被推迟到 2000ms 兜底保险（超时被记 timeout 的同时
  // 孤儿继续跑）。本场景用真实进程验证：孙进程持续写心跳文件，超时后心跳必须停止、且 'close' 快速到达。
  //
  // 返工（V2 打回）：原夹具把「首心跳」完全交给孙进程，而本机实测两层 node 的首次心跳在 536/798/720ms，
  // 与 800ms 预算同量级 —— 心跳晚于预算即整组被杀，断言 `孙进程应至少写入一次心跳` 在 HEAD 恒红
  // （并连带阻断场景 4 的 F8 断言，CI 上从未跑到）。现按 V2 建议 (a)+(c) 解耦：
  //   ① 直接子进程在 spawn 之前**同步**写一次 'P' —— 「夹具真的起来了」不再依赖孙进程启动速度；
  //   ② 孙进程启动时立刻同步写一次 'g' 再按 20ms 心跳，缩短「已派生后代」的取证窗口；
  //   ③ 预算 800ms → 3000ms（实测首心跳 <800ms，留 ≥3.75x 余量）；
  //   ④ elapsed 判据改为**相对预算**：兜底定时器在 timeoutMs+2000 结算，故 < budget+1500ms
  //      即证明 close 正常收敛（而不是落到兜底）。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-runtests-groupkill-'))
    const marker = path.join(dir, 'orphan-heartbeat.log')
    const prevMarker = process.env.XBK_TEST_ORPHAN_MARKER
    const budget = 3000
    try {
      process.env.XBK_TEST_ORPHAN_MARKER = marker
      // 直接子进程：同步写首心跳 → spawn 一个持续写心跳的孙进程（继承管道）→ 自己挂住不退，触发超时分支。
      // 孙进程 15s 后自杀：即使修复被回退（孤儿存活）也不会留下无界进程。
      fs.writeFileSync(path.join(dir, 'run_unit_tests.js'), `
        const { spawn } = require('child_process')
        const fs = require('fs')
        const f = process.env.XBK_TEST_ORPHAN_MARKER
        fs.appendFileSync(f, 'P')
        spawn(process.execPath, ['-e', "const fs=require('fs');const f=process.env.XBK_TEST_ORPHAN_MARKER;fs.appendFileSync(f,'g');setInterval(()=>fs.appendFileSync(f,'g'),20);setTimeout(()=>process.exit(0),15000)"], { stdio: ['ignore', 'inherit', 'inherit'] })
        setInterval(() => {}, 1000)
      `)
      const t0 = Date.now()
      const result = await runTests(dir, budget)
      const elapsed = Date.now() - t0
      assert.strictEqual(result.status, 'timeout', '挂住的直接子进程应按超时结算')
      // 首心跳由直接子进程同步写：这一步是确定性的（不依赖孙进程启动速度）
      assert.ok(fs.existsSync(marker), '直接子进程必须留下首心跳（同步写入，不依赖孙进程启动速度）')
      // S3（原 348 行 `content.includes('g')`）：孙进程心跳只写 'g' 一个字符，首心跳 'P' 固定占 1 字节
      // ⇒ 文件大小 > 1 就是「孙进程至少写了一次心跳」的等价判据。判据走**副作用（文件长度）**而不是
      // 读回文本比字符：字符内容不是被测契约，夹具真的派生出后代才是。
      const size1 = fs.statSync(marker).size
      assert.ok(size1 > 1,
        `孙进程应至少写入一次心跳（否则本回归没有判据：夹具未真正派生后代），实际 ${size1} 字节`)
      await new Promise(resolve => setTimeout(resolve, 600))
      const size2 = fs.statSync(marker).size
      assert.strictEqual(size2, size1,
        `超时后孙进程仍在运行（心跳 ${size1} → ${size2} 字节）：进程组未被杀伤，孤儿继续跑`)
      assert.ok(elapsed < budget + 1500,
        `孙进程被杀后管道应立即关闭、由 close 收敛（实测 ${elapsed}ms；>= ${budget + 2000}ms 说明落到了兜底定时器）`)
    } finally {
      if (prevMarker === undefined) delete process.env.XBK_TEST_ORPHAN_MARKER
      else process.env.XBK_TEST_ORPHAN_MARKER = prevMarker
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // 场景 4：runTests 必须清空 SKIP_SUITES，给子进程带 XBK_MUTATION_CHILD=1，并注入 PERF_MS
  // 原因：CI 显式步骤的 SKIP_SUITES 若继承进变异评估子进程，被跳过的套件不再参与变异判定 → 分数失真；
  // PERF_MS 必须与 stryker 沙箱同口径（scripts/mutation-child.js），否则 test_filter.js 的性能断言
  // 在默认最多 8 并发下误失败 → 变异体被记 killed、分数虚高，且两条变异路径不可比（F8）。
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-runtests-skip-'))
    const prev = process.env.SKIP_SUITES
    try {
      process.env.SKIP_SUITES = 'test_filter.js,test_storage.js'
      fs.writeFileSync(path.join(dir, 'run_unit_tests.js'), `
        console.log('SKIP=[' + (process.env.SKIP_SUITES || '') + '] MUT=[' + (process.env.XBK_MUTATION_CHILD || '') + '] PERF=[' + (process.env.PERF_MS || '') + ']')
        process.exit(0)
      `)
      const result = await runTests(dir, 10000)
      assert.strictEqual(result.status, 'pass', `应正常通过，output=${result.output}`)
      assert.match(result.output, /SKIP=\[\]/, 'runTests 必须清空 SKIP_SUITES（否则 CI 跳过清单会继承到变异评估）')
      assert.match(result.output, /MUT=\[1\]/, 'runTests 应标记 XBK_MUTATION_CHILD=1（防递归 + 抑制 summary 追加）')
      // 与 stryker 沙箱同口径：预期值取自 scripts/mutation-child.js 的实际赋值（单一事实源），
      // 任一侧被改动（去掉注入 / 改 mutation-child 的值）都会让本断言红。
      const childScript = fs.readFileSync(path.join(__dirname, 'scripts', 'mutation-child.js'), 'utf8')
      const perf = /process\.env\.PERF_MS\s*=\s*'(\d+)'/.exec(childScript)
      assert.ok(perf, 'scripts/mutation-child.js 应显式设置 PERF_MS（stryker 沙箱性能阈值口径来源）')
      assert.match(result.output, new RegExp(`PERF=\\[${perf[1]}\\]`),
        `runTests 注入的 PERF_MS 必须与 stryker 沙箱同口径（scripts/mutation-child.js 的 ${perf[1]}）`)
    } finally {
      if (prev === undefined) delete process.env.SKIP_SUITES
      else process.env.SKIP_SUITES = prev
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // ===== evaluate：复制项目→应用变异→运行测试→清理 =====
  // evaluate 会复制 ROOT 下的完整单元测试运行环境（run_unit_tests.js + 全部 test_*.js + xbk_*.js + scripts/），
  // 然后应用变异，运行测试，最后清理临时目录（finally 块）。
  // 行为断言：验证 evaluate 真正执行了测试运行（而非因缺文件立即失败），output 含测试入口输出。

  // 场景 1：无变异（mutants=[]）→ evaluate 正常运行全量单元测试并返回结果
  // ⚠️ 预算的语义（v3.282 起）：总上限 600s 只是「跑到天荒地老」的兜底，**挂死由静默线判定**
  // （runTests 的 idleMs，默认 180s 无任何输出即 SIGKILL）。此前这里是一条 180s 墙钟线，
  // 而它在慢机器上与「跑得慢但仍在推进」不可区分——手机容器实测完整套单元 170–205s，
  // 于是同一份内容会 171.3s 绿、200.4s 红（10 次观测 3 绿 7 红），CI 上却稳定 115–120s。
  // 该预算不改变任何断言语义：真挂死仍在 ~180s 静默收敛，比旧行为只多等 0s（旧线本来就是 180s）。
  {
    const files = ['xbk_utils.js']
    const result = await evaluate([], files, 600000)
    // 行为断言 1：返回结构完整
    assert.ok(typeof result === 'object', 'evaluate 应返回对象')
    // 沙箱内整套必须真的通过：此前只断言 status ∈ {pass,fail,timeout}，copyProject 漏拷文件导致
    // 沙箱恒红（#120/#122 一类）也无人发现——这里改成硬断言 pass。
    assert.strictEqual(result.status, 'pass',
      `沙箱内单元测试应整体通过，实际 ${result.status}。${sandboxFailureDetail(result.output)}`)
    assert.ok(Array.isArray(result.mutants), '应返回 mutants 数组')
    assert.strictEqual(result.mutants.length, 0, '无变异时 mutants 应为空')
    // 行为断言 2：output 中包含单元测试入口的真实输出（证明测试真正运行了，而非 MODULE_NOT_FOUND 立即失败）
    assert.ok(result.output.includes('单元测试入口') || result.output.includes('统一测试入口'),
      `output 应包含测试入口输出，证明测试真正运行。output 末尾：${result.output.slice(-200)}`)
    // 行为断言 3：output 中包含至少一个测试套件的执行痕迹
    assert.ok(result.output.includes('通过') || result.output.includes('失败'),
      'output 应包含测试通过/失败的执行痕迹')
    // 行为断言 4：code 字段契约完整——正常退出是数字；超时路径显式 code: null（不接受 undefined）
    if (result.status === 'timeout') {
      assert.ok(result.code === null, '超时结果应显式返回 code: null（不是 undefined）')
      assert.strictEqual(result.signal, 'SIGKILL', '超时应记录 SIGKILL')
    } else {
      assert.ok(typeof result.code === 'number', '非超时结果 code 应为数字（进程退出码）')
    }
    // evaluate 的 finally 块会清理临时目录，无需额外断言
  }

  // 场景 2：有变异体 → applyMutants 真实改写沙箱源文件、变异体 ID 保持一致
  // v3.278 优化：原实现再次 evaluate（copyProject + 全量单元测试 ≈ 60s）只为断言「应用变异后
  // 测试仍真正运行」——该断言（管道真实执行）已由场景 1 的全量 evaluate 覆盖；此处改为直接
  // copyProject + applyMutants + 源码级验证（秒级），覆盖「变异被真实应用」这一场景 2 的独有意义。
  // evaluate 的「copyProject → applyMutants → runTests → finally 清理」组合语义已由场景 1 全量覆盖。
  // ⚠️ 用 collectMutants 而非 generateMutants：id 由 collectMutants 统一补发（生产 main() 同源）；
  //    generateMutants 的候选没有 id 字段（原实现用它导致「ID 一致」断言恒真通过、形同虚设）。
  {
    const { collectMutants, copyProject, applyMutants } = require('./run_mutation')
    const source = fs.readFileSync(path.join(__dirname, 'xbk_utils.js'), 'utf8')
    const allMutants = collectMutants(['xbk_utils.js'])
    assert.ok(allMutants.length > 0, 'xbk_utils.js 应能生成变异体')
    // 取第一个变异体（确定性），验证 applyMutants 能应用并返回其 ID
    const oneMutant = allMutants[0]
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-eval-apply-'))
    try {
      copyProject(dir, ['xbk_utils.js'])
      const applied = applyMutants(dir, [oneMutant])
      assert.ok(Array.isArray(applied), 'applyMutants 应返回数组')
      assert.strictEqual(applied.length, 1, '应应用 1 个变异体')
      assert.strictEqual(applied[0], oneMutant.id, '变异体 ID 应一致')
      // 源码级验证：沙箱内 xbk_utils.js 确实被改写（替换已生效）。
      // ⚠️ 不得断言「变异后模块可加载」：变异候选本身就是会被杀死的形态（如 `=>` → `=>=` 是
      // 语法错误，正是变异测试要捕捉的 killed 体），require 成功与否均属合法结果；
      // 也不得按原文件的 start/end 直接 slice 比对——替换会改变文件长度，后续偏移整体移动。
      // 单候选场景下：替换前的前缀逐字节不变 + 起始偏移处正是替换文本 = 精确断言。
      const mutated = fs.readFileSync(path.join(dir, 'xbk_utils.js'), 'utf8')
      assert.notStrictEqual(mutated, source, 'applyMutants 应改写沙箱源文件')
      assert.strictEqual(mutated.slice(0, oneMutant.start), source.slice(0, oneMutant.start),
        '变异起点之前的内容应逐字节不变')
      assert.strictEqual(mutated.slice(oneMutant.start, oneMutant.start + oneMutant.replacement.length), oneMutant.replacement,
        '变异替换应在起始偏移处实际生效')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  console.log('test_run_mutation_cli OK')
})().catch((e) => { console.error(e); process.exit(1) })
