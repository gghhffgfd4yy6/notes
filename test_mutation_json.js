'use strict'
/* codacy-disable-file: 测试 sandbox — tmpdir 由 fs.mkdtempSync 创建，
   Codacy 对"动态路径 + fs.writeFileSync" pattern 误报；本文件不参与
   生产 I/O，无路径遍历风险。 */

// 回归测试：mutation-json 超大文件解析（v3.264）
// stryker command runner 把整段测试输出写进每个变异体的 statusReason，单文件可达 500MB+，
// 超过 V8 字符串上限（0x1fffffe8）——readReportJson 按字节剥离 statusReason 后再解析。
const assert = require('node:assert')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const os = require('node:os')
const path = require('node:path')

const { readReportJson, resolveMaxReportBytes, DEFAULT_MAX_FILE_BYTES, MAX_BUFFER_BYTES } = require('./scripts/mutation-json.js')

const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-json-test-'))

function parseJson (json, options) {
  const file = path.join(tmpdir, 'case.json')
  // nosemgrep: 测试临时文件路径由代码生成，非外部输入
  fs.writeFileSync(file, json)
  return readReportJson(file, options)
}

const cases = [
  { name: 'statusReason 剥离为空串', json: '{"a":1,"statusReason":"hello world","b":2}', expect: { a: 1, statusReason: '', b: 2 } },
  { name: 'statusReason 为 null 时保留', json: '{"statusReason":null,"a":1}', expect: { statusReason: null, a: 1 } },
  { name: '冒号前有空白仍剥离', json: '{"a":1,"statusReason" : " x ","b":2}', expect: { a: 1, statusReason: '', b: 2 } },
  { name: 'statusReason2 相似字段不误伤', json: '{"statusReason2":"keep me","statusReason":"y"}', expect: { statusReason2: 'keep me', statusReason: '' } },
  { name: '值内转义引号/反斜杠', json: String.raw`{"statusReason":"a\"b\\c","n":1}`, expect: { statusReason: '', n: 1 } },
  { name: '值内含转义字段名文本', json: String.raw`{"statusReason":"pre \"statusReason\": post","n":2}`, expect: { statusReason: '', n: 2 } },
  { name: '无 statusReason 原样解析', json: '{"a":[1,2,{"x":"y"}]}', expect: { a: [1, 2, { x: 'y' }] } }
]

let pass = 0
try {
  for (const c of cases) {
    assert.deepStrictEqual(parseJson(c.json), c.expect, c.name)
    console.log(`✅ ${c.name}`)
    pass++
  }
  // 大值（8MB）：模拟真实场景的整段测试输出，验证可被剥离且其余字段保留
  const big = `{"statusReason":"${'x'.repeat(8 * 1024 * 1024)}","status":"Survived"}`
  const bigResult = parseJson(big)
  assert.strictEqual(bigResult.statusReason, '', '8MB statusReason 应被剥离为空串')
  assert.strictEqual(bigResult.status, 'Survived', '其余字段应保留')
  console.log('✅ 8MB statusReason 剥离后正常解析')
  pass++
  // ===== F1：字符串上限守卫必须在 Buffer.concat（分配峰值）之前生效 =====
  // 旧实现先整份 concat（内存翻倍）再比 MAX_STRING_LENGTH——超限输入要先付出分配峰值才发现
  // 放不下。现改为边扫边累计剥离后字节数，判定落在 concat 之前。
  // 夹具经既有的 parseJson（固定文件名 case.json）落盘，不另建动态路径写法。
  {
    const limitJson = '{"a":1,"statusReason":"hello world","b":2}'
    const strippedBytes = Buffer.byteLength('{"a":1,"statusReason":"","b":2}')
    // ① 长度算术必须精确：上限恰等于剥离后长度时不得误报（多算 1 字节即会误杀合法报告）
    assert.deepStrictEqual(parseJson(limitJson, { maxStringLength: strippedBytes }),
      { a: 1, statusReason: '', b: 2 }, '上限恰等于剥离后长度时不应误报')
    // ② 少 1 字节必须报错，且报错里的字节数是真实剥离后长度（证明累计值没有算偏）
    const realConcat = Buffer.concat
    let concatCalls = 0
    let limitError = null
    Buffer.concat = function (...args) {
      concatCalls += 1
      return realConcat.apply(Buffer, args)
    }
    try {
      parseJson(limitJson, { maxStringLength: strippedBytes - 1 })
    } catch (e) {
      limitError = e
    } finally {
      Buffer.concat = realConcat
    }
    assert.ok(limitError, '剥离后超过上限必须抛错')
    assert.ok(String(limitError.message).includes(`仍为 ${strippedBytes} 字节`),
      `报错必须给出真实剥离后字节数（先算后分的算术不能偏），实际：${limitError && limitError.message}`)
    assert.ok(String(limitError.message).includes('case.json'), '超限报错必须带报告路径')
    assert.strictEqual(concatCalls, 0, '超限必须在 Buffer.concat（分配峰值）之前判定，不得先分配再报错')
    console.log('✅ 字符串上限守卫在 Buffer.concat 分配峰值之前生效')
    pass++
  }

  // 损坏 JSON：报错应包含文件路径与尺寸上下文（便于定位，而非 V8 晦涩异常）
  assert.throws(() => parseJson('{"a":1'), err => String(err.message).includes('case.json'), '损坏 JSON 报错应包含文件路径')
  console.log('✅ 解析失败报错包含文件路径与尺寸上下文')
  pass++

  // ===== F1：预读大小护栏必须在 readFileSync（分配峰值）之前生效 =====
  // 旧实现唯一的尺寸守卫在 Buffer.concat 之后；超限输入要先付一次整份报告的分配才发现放不下。
  // 现改为「一次 openSync + **只对 fd** fstatSync 预检大小与类型，再按同一 fd 读」——判定与读取
  // 作用于同一个 inode，不存在 statSync(路径)→readFileSync(路径) 的二次查找窗口
  // （CodeQL js/file-system-race）。因此这里计数 fstatSync（fd 探测），上限可注入以免构造 4GiB 夹具。
  {
    const file = path.join(tmpdir, 'oversize.json')
    fs.writeFileSync(file, '{"a":1}') // 7 字节
    const realReadFileSync = fs.readFileSync
    let readCalls = 0
    let fstatCalls = 0
    const realFstatSync = fs.fstatSync
    fs.fstatSync = function (...args) { fstatCalls += 1; return realFstatSync.apply(fs, args) }
    fs.readFileSync = function (...args) { readCalls += 1; return realReadFileSync.apply(fs, args) }
    let limitError = null
    try {
      readReportJson(file, { maxFileBytes: 4 })
    } catch (e) {
      limitError = e
    } finally {
      fs.readFileSync = realReadFileSync
      fs.fstatSync = realFstatSync
    }
    assert.ok(limitError, '超过预读上限必须抛错')
    assert.ok(String(limitError.message).includes('oversize.json'), `预读超限报错必须带路径，实际：${limitError && limitError.message}`)
    assert.ok(String(limitError.message).includes('7 字节'), `预读超限报错必须带真实大小，实际：${limitError && limitError.message}`)
    assert.ok(String(limitError.message).includes('4 字节'), `预读超限报错必须带上限，实际：${limitError && limitError.message}`)
    assert.strictEqual(fstatCalls > 0, true, '必须先 fstat 取真实大小')
    assert.strictEqual(readCalls, 0, '超限必须在 readFileSync（分配峰值）之前判定，不得先整份读入再报错')
    console.log('✅ 预读大小护栏在 readFileSync 分配之前生效（含路径与真实大小，按 fd fstat 探测）')
    pass++
  }

  // ===== F1（返工）：预读大小护栏必须是**生产有语义的策略上限**，而不是 Buffer 边界改文案 =====
  // 上一版默认 maxFileBytes = buffer.constants.MAX_LENGTH ≈ 8 PiB：任何真实文件系统都到不了，
  // 且两个生产调用方都不注入 options ⇒ 该分支生产中恒假（独立验证 V3 打回）。返工后默认是 2 GiB
  // 的显式策略值（报告按设计可达 500MB+，留足余量；病态输入在读入前失败而非把 runner 读 OOM），
  // 并可由 XBK_MUTATION_REPORT_MAX_BYTES 覆盖。下列断言把「默认值必须是策略而非 Buffer 边界」
  // 与「解析器不得把配置笔误变成无上限」钉死。
  {
    assert.ok(Number.isFinite(DEFAULT_MAX_FILE_BYTES) && DEFAULT_MAX_FILE_BYTES > 0, '默认预读上限必须是有限正值')
    assert.ok(DEFAULT_MAX_FILE_BYTES < MAX_BUFFER_BYTES,
      `默认预读上限必须是有生产意义的策略值（真实现约 500MB+ 的报告），而不是 buffer.constants.MAX_LENGTH（≈8 PiB，生产恒假）：实际 ${DEFAULT_MAX_FILE_BYTES}`)
    assert.ok(DEFAULT_MAX_FILE_BYTES >= 1024 * 1024 * 1024,
      `默认上限必须容得下文件头声明的 500MB+ 报告：实际 ${DEFAULT_MAX_FILE_BYTES}`)
    assert.strictEqual(resolveMaxReportBytes(undefined), DEFAULT_MAX_FILE_BYTES, '缺省用策略默认值')
    assert.strictEqual(resolveMaxReportBytes(''), DEFAULT_MAX_FILE_BYTES, '空串按缺省')
    assert.strictEqual(resolveMaxReportBytes('1024'), 1024, '正整数覆盖生效')
    assert.strictEqual(resolveMaxReportBytes(' 2048 '), 2048, '空白不敏感')
    assert.strictEqual(resolveMaxReportBytes('off'), MAX_BUFFER_BYTES, 'off 显式退回 Buffer 边界（关闭策略上限）')
    assert.strictEqual(resolveMaxReportBytes('OFF'), MAX_BUFFER_BYTES, 'off 大小写不敏感')
    const badValues = ['abc', '-1', '0', 'NaN', 'Infinity', '-Infinity']
    for (const bad of badValues) {
      assert.strictEqual(resolveMaxReportBytes(bad), DEFAULT_MAX_FILE_BYTES,
        `非法值 ${bad} 必须回落策略默认值——绝不静默变成「无上限」`)
    }
    assert.strictEqual(resolveMaxReportBytes(String(MAX_BUFFER_BYTES + 1)), MAX_BUFFER_BYTES,
      '覆盖值不得越过 Buffer 能表示的边界（否则 readFileSync 会抛无上下文的 ERR_OUT_OF_RANGE）')
    console.log('✅ 预读大小上限是生产有语义的策略值（默认 2 GiB / 可覆盖 / 非法值不变成无上限）')
    pass++
  }

  // F1：非普通文件（目录等）在读入前拒绝——readFileSync 对目录抛不带路径的 EISDIR，对 FIFO 会阻塞
  {
    let dirError = null
    try {
      readReportJson(tmpdir)
    } catch (e) {
      dirError = e
    }
    assert.ok(dirError, '目录入参必须抛错')
    assert.ok(String(dirError.message).includes('不是普通文件'),
      `目录必须被预读护栏拒绝，实际：${dirError && dirError.message}`)
    assert.ok(String(dirError.message).includes(path.basename(tmpdir)),
      `报错必须带路径上下文，实际：${dirError && dirError.message}`)
    console.log('✅ 非普通文件在读入前被拒绝（带路径上下文）')
    pass++
  }

  // Codacy MEDIUM：传入相对路径时，错误信息中的路径应是绝对路径（path.resolve 防御性 normalize）
  // 当前实现（不加 path.resolve）错误信息会保留传入的相对路径 → 测试会红
  {
    const origCwd = process.cwd()
    try {
      const file = path.join(tmpdir, 'abs-path-err.json')
      // codacy-disable-next-line：test sandbox — tmpdir 由 fs.mkdtempSync 创建，非用户输入
      // nosemgrep: test fixture, no path traversal risk
      fs.writeFileSync(file, '{ broken')
      process.chdir(tmpdir) // 让后续相对路径以 tmpdir 为基准
      let err
      try {
        readReportJson('./abs-path-err.json')
      } catch (e) {
        err = e
      }
      assert.ok(err, '相对路径 + 损坏 JSON 应抛出错误')
      const msg = String(err.message)
      // 取出 message 中所有 *.json 出现。原先用 /[^\s：:]+\.json/g：该式只有一个重叠量词，
      // 失配时每个起始位置都要把后缀整段重扫，长点串输入下是 O(n²)（二次，非指数）——即 S8786
      // 判定的超线性回溯。改为按分隔符切分再判后缀：线性，且比原式更严（要求整个 token 以
      // .json 结尾）。冒号仅在不后跟路径分隔符时才算分隔符，否则 Windows 盘符（C:\tmp\x.json）
      // 会被切掉，剩下的 \tmp\x.json 又恰好被 path.win32.isAbsolute 判为绝对，断言就失去咬合力。
      const pathMatches = msg.split(/[\s：]+|:(?![\\/])/).filter(t => t.endsWith('.json'))
      assert.ok(
        pathMatches.some(p => path.isAbsolute(p)),
        `错误信息应至少含一个绝对路径（防御性 path.resolve），实际：${msg}`
      )
      console.log('✅ 错误信息报告绝对路径（path.resolve 防御性 normalize）')
      pass++
    } finally {
      process.chdir(origCwd)
    }
  }

  // ===== fail-closed 守卫（scripts/mutation-guard.js）=====
  // 背景：stryker 的分数门禁（thresholds.break）在 totalValid === 0 时 mutationScore 为 NaN，而判据是
  // `NaN < break === false` ⇒ 不置退出码 ⇒ **job 假绿**。本 PR 撤回分数门禁（break 改回 null）后，由
  // scripts/mutation-guard.js 承担恒常判据：runtimeErrors > 0 / totalValid === 0 / 报告缺失或不可读 /
  // 报告结构非法 ⇒ exit 1。用例直接调用导出的 run()（注入 io 拿退出码与输出，不真结束进程），
  // 并另用**子进程**锁住 CLI 接线（require.main === module → process.exitCode）。
  {
    const { run, countMutantsByStatus, MUTANT_STATUSES } = require('./scripts/mutation-guard.js')
    const loc = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
    const mutant = (id, status) => ({ id, mutatorName: 'EqualityOperator', location: loc, status })
    const report = (mutants) => ({
      schemaVersion: '2',
      thresholds: { high: 80, low: 60, break: null },
      files: { 'xbk_storage.js': { language: 'javascript', source: 'x', mutants } }
    })
    const writeFixture = (name, obj) => {
      const p = path.join(tmpdir, name)
      fs.writeFileSync(p, JSON.stringify(obj))
      return p
    }
    // 注入 io：退出码必须由 run() 返回（而不是真结束进程），env 传空对象保证 hermetic
    // （不读宿主机的 XBK_MUTATION_REPORT_MAX_BYTES）。
    const guardRun = (argv, env = {}) => {
      let out = ''
      let err = ''
      const code = run(argv, {
        stdout: { write: s => { out += s } },
        stderr: { write: s => { err += s } },
        env
      })
      return { code, out, err }
    }

    // 状态集合必须与 mutation-testing-report-schema 的 MutantStatus enum 同宽（8 个）：
    // 收窄成 countMutant 计数的 4 个（Killed/Survived/NoCoverage/Timeout）会把正常报告整段拒掉。
    assert.strictEqual(MUTANT_STATUSES.size, 8, '守卫的状态集合必须覆盖 schema enum 的 8 个状态')
    for (const s of ['Killed', 'Survived', 'NoCoverage', 'CompileError', 'RuntimeError', 'Timeout', 'Ignored', 'Pending']) {
      assert.ok(MUTANT_STATUSES.has(s), `守卫状态集合缺少 ${s}`)
    }
    // 计数口径直接钉死：runtimeErrors 只数 RuntimeError；totalValid 只含 4 个有效状态，
    // 不含 CompileError/Ignored/Pending（与 stryker 的 toMetrics 逐字一致）。
    {
      const c = countMutantsByStatus(report([
        mutant('1', 'RuntimeError'), mutant('2', 'CompileError'), mutant('3', 'Ignored'),
        mutant('4', 'Pending'), mutant('5', 'Killed'), mutant('6', 'Timeout'),
        mutant('7', 'Survived'), mutant('8', 'NoCoverage')
      ]))
      assert.strictEqual(c.runtimeErrors, 1, 'runtimeErrors 只数 RuntimeError（CompileError 另计）')
      assert.strictEqual(c.compileErrors, 1, 'compileErrors 只数 CompileError')
      assert.strictEqual(c.totalValid, 4, 'totalValid = killed+timeout+survived+noCoverage（不含 invalid/ignored/pending）')
      assert.strictEqual(c.total, 8, 'total 计全部 8 个状态')
      assert.strictEqual(c.totalInvalid, 2, 'totalInvalid = runtimeErrors + compileErrors')
      console.log('✅ 守卫计数口径：runtimeErrors/compileErrors/totalValid/total 与 stryker toMetrics 一致')
      pass++
    }
    console.log('✅ 守卫状态集合与 MutantStatus enum 同宽（8 个，未收窄成计数的 4 个）')
    pass++

    // ① 正常报告（killed/survived/timeout/noCoverage 混合）⇒ 绿，且计数口径与 stryker 的 toMetrics 一致
    const goodPath = writeFixture('guard-good.json', report([
      mutant('1', 'Killed'), mutant('2', 'Killed'), mutant('3', 'Timeout'),
      mutant('4', 'Survived'), mutant('5', 'NoCoverage')
    ]))
    {
      const r = guardRun(['--segment', 'storage', goodPath])
      assert.strictEqual(r.code, 0, `正常报告必须 exit 0：\n${r.out}${r.err}`)
      assert.ok(r.out.includes('守卫通过'), '正常报告应打印通过信息')
      assert.strictEqual(r.err, '', `正常报告不应有 stderr 输出，实际：${r.err}`)
      assert.ok(r.out.includes('killed=2 timeout=1 survived=1 noCoverage=1') && r.out.includes('totalValid=5 total=5'),
        `计数口径必须与 stryker 的 toMetrics 一致（totalValid = killed+timeout+survived+noCoverage）：\n${r.out}`)
      console.log('✅ 守卫：正常报告（killed/survived 混合）exit 0，计数口径与 stryker 一致')
      pass++
    }

    // ② 全 RuntimeError ⇒ 该红（这是分数门禁看不见的那一类：totalValid > 0 时它照样可能绿）
    const runtimePath = writeFixture('guard-all-runtime.json', report([
      mutant('1', 'RuntimeError'), mutant('2', 'RuntimeError'), mutant('3', 'Killed')
    ]))
    {
      const r = guardRun(['--segment', 'storage', runtimePath])
      assert.strictEqual(r.code, 1, `全 RuntimeError 报告必须 exit 1：\n${r.out}${r.err}`)
      assert.ok(r.err.includes('[storage]'), '失败输出必须带段名')
      assert.ok(r.err.includes('runtimeErrors=2'), `失败输出必须给出各状态计数，实际：\n${r.err}`)
      assert.ok(r.err.includes('RuntimeError'), '失败输出必须点明 RuntimeError')
      assert.ok(r.err.includes('退出码 1'), '失败输出必须写明退出码')
      assert.ok(!r.out.includes('守卫通过'), `失败报告不得打成 ✅（自相矛盾），实际 stdout：${r.out}`)
      // 该段 totalValid = 1（Killed）> 0 ⇒ 只应命中「runtimeErrors > 0」这一条，而不是 NaN 通道
      assert.ok(!r.err.includes('DEFAULT_SCORE'), '本例 totalValid > 0，不应命中 NaN 通道')
      console.log('✅ 守卫：全 RuntimeError（含 1 个 Killed ⇒ 分数门禁看不见）exit 1')
      pass++
    }

    // ③ 空报告 / totalValid = 0 ⇒ 该红（NaN 假绿通道）
    {
      const emptyFiles = writeFixture('guard-empty-files.json', {
        schemaVersion: '2', thresholds: { high: 80, low: 60, break: null }, files: {}
      })
      const zeroValid = writeFixture('guard-zero-valid.json', report([mutant('1', 'CompileError'), mutant('2', 'Ignored')]))
      for (const [name, p] of [['files 空映射', emptyFiles], ['全 CompileError/Ignored（totalValid=0）', zeroValid]]) {
        const r = guardRun(['--segment', 'storage', p])
        assert.strictEqual(r.code, 1, `${name} 必须 exit 1（否则 job 假绿）：\n${r.out}${r.err}`)
        assert.ok(r.err.includes('totalValid'), `${name} 的失败输出必须给出 totalValid，实际：\n${r.err}`)
        assert.ok(r.err.includes('NaN'), `${name} 的失败输出必须点明 NaN 假绿通道，实际：\n${r.err}`)
        assert.ok(r.err.includes('退出码 1'), `${name} 的失败输出必须写明退出码`)
      }
      assert.ok(guardRun(['--segment', 'storage', emptyFiles]).err.includes('不含任何变异体'),
        'files 空映射必须被描述为「不含任何变异体」')
      assert.ok(guardRun(['--segment', 'storage', zeroValid]).err.includes('无有效变异体'),
        '有变异体但全无效必须被描述为「无有效变异体」')
      console.log('✅ 守卫：空报告 / totalValid=0（NaN 假绿通道）exit 1')
      pass++
    }

    // ④ 报告缺失 / 不可读 ⇒ 该红（fail-closed），且措辞必须与「worker 未产出报告」的缺段判据区分开
    {
      const missing = path.join(tmpdir, 'guard-does-not-exist.json')
      const r = guardRun(['--segment', 'storage', missing])
      assert.strictEqual(r.code, 1, '报告缺失必须 exit 1（fail-closed）：\n' + r.out + r.err)
      assert.ok(r.err.includes('报告缺失或不可读'), `失败输出必须点明「报告缺失或不可读」，实际：\n${r.err}`)
      assert.ok(r.err.includes('validateSegments'), `措辞必须与「worker 未产出报告」的缺段判据区分（点明缺段由 validateSegments 负责），实际：\n${r.err}`)
      assert.ok(!r.err.includes('RuntimeError'), '缺失报告不应被误报成 RuntimeError')
      // 目录入参：证明复用了 mutation-json 的 readGuardedBytes（非普通文件在读入前拒绝），而不是自己 readFileSync
      const dirR = guardRun(['--segment', 'storage', tmpdir])
      assert.strictEqual(dirR.code, 1, '目录入参必须 exit 1')
      assert.ok(dirR.err.includes('不是普通文件'), `必须复用 readGuardedBytes 的非普通文件拒绝，实际：\n${dirR.err}`)
      console.log('✅ 守卫：报告缺失/不可读 exit 1（fail-closed，措辞与缺段判据区分，复用 readGuardedBytes）')
      pass++
    }

    // ⑤ 报告存在但结构非法 ⇒ 该红（算不出来不许当通过）
    {
      const noFiles = writeFixture('guard-no-files.json', { schemaVersion: '2' })
      const badStatus = writeFixture('guard-bad-status.json', report([mutant('1', 'Bogus')]))
      for (const [name, p] of [['缺 files 映射', noFiles], ['未知 status', badStatus]]) {
        const r = guardRun(['--segment', 'storage', p])
        assert.strictEqual(r.code, 1, `${name} 必须 exit 1：\n${r.out}${r.err}`)
        assert.ok(r.err.includes('结构非法') || r.err.includes('未知 status'), `${name} 必须以结构非法/未知 status 报错，实际：\n${r.err}`)
      }
      console.log('✅ 守卫：报告结构非法（缺 files / 未知 status）exit 1')
      pass++
    }

    // ⑥ 上限口径必须复用 resolveMaxReportBytes + readReportJson 的预读护栏（不另写一份读取/上限逻辑）
    {
      const r = guardRun(['--segment', 'storage', goodPath], { XBK_MUTATION_REPORT_MAX_BYTES: '10' })
      assert.strictEqual(r.code, 1, '注入极小 XBK_MUTATION_REPORT_MAX_BYTES 后必须 exit 1（证明上限来自 mutation-json）')
      assert.ok(r.err.includes('超过预读上限'), `必须报出 mutation-json 的预读上限文案，实际：\n${r.err}`)
      // 巨大 statusReason 必须能被剥离后正常判定（command runner 的真实报告可达 500MB+，raw JSON.parse 会炸）
      const big = report([mutant('1', 'Killed')])
      big.files['xbk_storage.js'].mutants[0].statusReason = 'x'.repeat(4 * 1024 * 1024)
      const bigPath = writeFixture('guard-big-status-reason.json', big)
      const rb = guardRun(['--segment', 'storage', bigPath])
      assert.strictEqual(rb.code, 0, `4MB statusReason 必须经 readReportJson 剥离后正常判定：\n${rb.out}${rb.err}`)
      console.log('✅ 守卫：读取与大小上限复用 mutation-json.js（预读上限生效 + 巨型 statusReason 可剥离）')
      pass++
    }

    // ⑦ 参数/多报告语义：无路径、未知参数、缺取值、混合（一绿一红）一律 fail-closed
    {
      const cases = [
        { name: '无报告路径', argv: [], hint: '没有给出任何报告路径' },
        { name: '未知参数', argv: ['--segmnt', 'storage', goodPath], hint: '未知参数' },
        { name: '--segment 缺取值', argv: ['--segment'], hint: '缺少取值' }
      ]
      for (const c of cases) {
        const r = guardRun(c.argv)
        assert.strictEqual(r.code, 1, `${c.name} 必须 exit 1`); assert.ok(r.err.includes(c.hint), `${c.name} 的报错应含「${c.hint}」，实际：${r.err}`)
      }
      const mixed = guardRun(['--segment', 'storage', goodPath, runtimePath])
      assert.strictEqual(mixed.code, 1, '多报告中任一不合格 ⇒ 整体 exit 1')
      assert.ok(mixed.out.includes('守卫通过'), '合格的那一份仍应打印通过信息（定位用）')
      console.log('✅ 守卫：无路径/未知参数/缺取值/多报告混合 全部 fail-closed exit 1')
      pass++
    }

    // ⑧ CLI 接线（子进程）：require.main === module 分支必须把 run() 的返回值写进 process.exitCode
    {
      const guardPath = path.join(__dirname, 'scripts', 'mutation-guard.js')
      const green = spawnSync(process.execPath, [guardPath, '--segment', 'storage', goodPath], { encoding: 'utf8' })
      assert.strictEqual(green.status, 0, `守卫 CLI 对正常报告应 exit 0：\n${green.stdout}\n${green.stderr}`)
      const red = spawnSync(process.execPath, [guardPath, '--segment', 'storage', runtimePath], { encoding: 'utf8' })
      assert.strictEqual(red.status, 1, `守卫 CLI 对含 RuntimeError 的报告应 exit 1：\n${red.stdout}\n${red.stderr}`)
      assert.ok(String(red.stderr).includes('退出码 1'), `CLI 失败输出应写明退出码，实际 stderr：${red.stderr}`)
      console.log('✅ 守卫 CLI 接线：子进程退出码 0/1 正确（run() 返回值 → process.exitCode）')
      pass++
    }
  }
} finally {
  fs.rmSync(tmpdir, { recursive: true, force: true })
}
// ===== Timeout 取证（mutation-guard 落盘的 timeout-stats.json）=================================
// 为什么必须单独锁：`Timeout` 在日报口径里算「已检出」（(killed+timeout)/total），但它的成因有两类——
//   ① 真挂死（TimeoutDecorator 杀掉，报告**不带** statusReason）；
//   ② tap-runner 的命中上限（determineHitLimitReached，statusReason 以 `Hit limit reached (n/m)` 开头）。
// 落盘剥离步（mutation.yml 的「剥离报告中的 statusReason」）把 reason 置空串 ⇒ artifact 里再也分不开这两类。
// 故守卫必须在剥离**之前**按前缀分类，落盘 timeout-stats.json 供日报分列；且**退出码语义一字不改**
// （这是可观测性，不是门禁——写失败只告警）。
{
  const {
    classifyTimeoutReason, isTapWatchdogKilled, collectTimeoutStats, evaluateReports, run, TIMEOUT_STATS_FILENAME
  } = require('./scripts/mutation-guard.js')
  const loc = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
  const mutant = (id, status, reason) => {
    const m = { id, mutatorName: 'BlockStatement', location: loc, status }
    if (reason !== undefined) m.statusReason = reason
    return m
  }

  // ① 分类口径：正例 / 反例 / 缺键 / 非字符串。反例（前缀不完整、其它 reason）必须**不**被算成 hitLimit：
  //    放宽成 startsWith('Hit') 或 /Hit limit/ 会把「真挂死」洗成「上限触发」，正好掩盖本 PR 要盯的风险。
  assert.strictEqual(classifyTimeoutReason(undefined), 'hang', '缺 statusReason 键 ⇒ 真挂死（TimeoutDecorator 不带 reason）')
  assert.strictEqual(classifyTimeoutReason(null), 'hang', 'null ⇒ 真挂死')
  assert.strictEqual(classifyTimeoutReason(''), 'hang', '空串 ⇒ 真挂死')
  assert.strictEqual(classifyTimeoutReason('  \n\t'), 'hang', '纯空白 ⇒ 真挂死')
  assert.strictEqual(classifyTimeoutReason('Hit limit reached (8/8)'), 'hitLimit', 'tap-runner 命中上限 ⇒ hitLimit')
  assert.strictEqual(classifyTimeoutReason('  Hit limit reached (3/5)'), 'hitLimit', '前导空白同样识别（日志常带缩进）')
  assert.strictEqual(classifyTimeoutReason('Hit limit reached'), 'hitLimit', '不带 (n/m) 也按前缀识别')
  assert.strictEqual(classifyTimeoutReason('Hit limit'), 'other', '前缀不完整不得算 hitLimit（防放宽判据）')
  assert.strictEqual(classifyTimeoutReason('TimeoutDecorator: test run took 120000ms'), 'other', '其它 reason ⇒ other，不冒充前两类')
  assert.strictEqual(classifyTimeoutReason(42), 'hang', '非字符串（schema 外）按「无可用 reason」处理，不 throw')

  // ② 结构异常不 throw（取证不是门禁：一份坏报告不该让守卫多一条失败路径）
  assert.deepStrictEqual(collectTimeoutStats(null, 'x'),
    { segment: 'x', total: 0, hang: 0, hitLimit: 0, other: 0, watchdog: 0, otherReasons: [], mutants: 0 },
    'null 报告必须退化为全 0 且不抛')
  assert.strictEqual(collectTimeoutStats({ files: { 'a.js': null } }, 'x').mutants, 0, 'files 条目非法只跳过，不抛')
  // ③' 看门狗记账（must_fix 语义盲点）：看门狗先触发时 tap-runner 记 Killed + statusReason
  //    `TAP file timeout after Nms` ⇒ 这个变异体也是「真挂死」，但不在 Timeout 统计里，必须单独计数。
  assert.strictEqual(isTapWatchdogKilled(mutant('a', 'Killed', 'test_stub_tap_probe.js # TAP file timeout after 300000ms')), true,
    'Killed + statusReason 命中看门狗文案必须识别为看门狗挂死')
  assert.strictEqual(isTapWatchdogKilled(mutant('e', 'Killed', 'test_stub_tap_probe.js # TAP file memory limit reached (rss 1800MB > 1638MB)')), true,
    '内存线看门狗（死循环变异体撞 V8 堆上限前由 tap-shim 先杀）同样必须识别为看门狗挂死')
  assert.strictEqual(isTapWatchdogKilled(mutant('f', 'Killed', 'test_message_store_journal.js: test_message_store_journal.js # TAP file memory limit reached (rss 1800MB > 1638MB)')), true,
    '长文件名的内存线标记同样必须落在 160 字符前缀内（否则静默丢出真挂死）')
  assert.strictEqual(isTapWatchdogKilled(mutant('b', 'Killed', 'other reason')), false, '普通 Killed 不得计入看门狗挂死')
  assert.strictEqual(isTapWatchdogKilled(mutant('c', 'Timeout')), false, 'Timeout 走 hang/hitLimit/other，不重复计看门狗')
  assert.strictEqual(isTapWatchdogKilled(mutant('d', 'Killed')), false, '没有 statusReason 的 Killed 不算看门狗挂死')
  {
    const wdReport = {
      files: {
        'a.js': {
          mutants: [
            mutant('1', 'Killed', 'test_stub_tap_probe.js # TAP file timeout after 300000ms'),
            mutant('2', 'Killed', 'test_stub_tap_probe.js # TAP file memory limit reached (rss 1800MB > 1638MB)'),
            mutant('3', 'Killed', 'other'),
            mutant('4', 'Timeout')
          ]
        }
      }
    }
    const wdStats = collectTimeoutStats(wdReport, 'utils')
    assert.strictEqual(wdStats.watchdog, 2, '时间线与内存线看门狗 Killed 都必须单独计入 watchdog')
    assert.strictEqual(wdStats.total, 1, 'watchdog 不得混入 Timeout 总数（total 仍与报告 Timeout 数交叉校验）')
    assert.strictEqual(wdStats.hang, 1, 'Timeout 无 reason 仍按 hang 计')
  }

  // ③ 端到端：evaluateReports 读到的是**带前缀的 statusReason**（readReportJson 的 statusReasonPrefix），
  //    故 hang / hitLimit 能分开；同时覆盖「缺 statusReason 键」的兼容与「转义/多字节不破坏 JSON」。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-timeout-stats-'))
  try {
    const reportPath = path.join(dir, 'mutation.json')
    const report = {
      schemaVersion: '2',
      files: {
        'scripts/console.js': {
          language: 'javascript',
          source: 'x',
          mutants: [
            mutant('1', 'Killed'),
            mutant('2', 'Timeout', 'Hit limit reached (8/8)'),
            mutant('3', 'Timeout'), // 缺键 ⇒ hang
            mutant('4', 'Timeout', ''),
            mutant('5', 'Timeout', 'TimeoutDecorator: test run took 120000ms'),
            mutant('6', 'Timeout', '引号" 与 \\u00e9 与 😀 tail'), // 转义 + 多字节 ⇒ other，截断后仍是合法 JSON
            mutant('7', 'Survived'),
            // 长文件名的看门狗失败：`<file>: <file> # TAP file timeout after …` 超过 64 字节；
            // 守卫必须保留足够前缀（160）才能把它计入 watchdog（must_fix 语义盲点）。
            mutant('8', 'Killed', 'test_message_store_journal.js: test_message_store_journal.js # TAP file timeout after 300000ms')
          ]
        }
      }
    }
    fs.writeFileSync(reportPath, JSON.stringify(report))
    const evaluated = evaluateReports([reportPath], { segment: 'console-part1', env: {} })
    assert.strictEqual(evaluated.ok, true, '正常报告仍应通过（取证不得引入新失败）')
    const stats = evaluated.reports[0].timeoutStats
    assert.deepStrictEqual(
      { total: stats.total, hang: stats.hang, hitLimit: stats.hitLimit, other: stats.other, watchdog: stats.watchdog, mutants: stats.mutants, segment: stats.segment },
      { total: 5, hang: 2, hitLimit: 1, other: 2, watchdog: 1, mutants: 8, segment: 'console-part1' },
      '五个 Timeout 按 statusReason 分成 2 hang / 1 hitLimit / 2 other；看门狗 Killed 另计 watchdog=1；mutants 计全部变异体'
    )
    assert.ok(stats.otherReasons.some(r => r.startsWith('TimeoutDecorator')), 'other 必须留诊断样本')
    assert.ok(stats.otherReasons.every(r => r.length <= 120), 'other 样本必须截断，避免把整段测试输出塞进取证文件')

    // ④ run() 落盘：文件就在报告同目录（CI = reports/mutation/，随 artifact 上传），且不改变退出码
    const out = []
    const errw = []
    const io = { stdout: { write: s => out.push(String(s)) }, stderr: { write: s => errw.push(String(s)) }, env: {} }
    assert.strictEqual(run(['--segment', 'console-part1', reportPath], io), 0, '正常报告 exit 0 不变')
    const statsPath = path.join(dir, TIMEOUT_STATS_FILENAME)
    assert.ok(fs.existsSync(statsPath), '守卫必须在报告同目录落盘 ' + TIMEOUT_STATS_FILENAME + '（否则 artifact 里没有取证）')
    const saved = JSON.parse(fs.readFileSync(statsPath, 'utf8'))
    assert.strictEqual(saved.segment, 'console-part1', '取证必须带段名')
    assert.strictEqual(saved.hang, 2, '落盘的 hang 必须与内存统计一致')
    assert.strictEqual(saved.hitLimit, 1, '落盘的 hitLimit 必须与内存统计一致')
    assert.strictEqual(saved.watchdog, 1, '落盘的 watchdog 必须与内存统计一致（长文件名前缀不得截断标记）')
    assert.ok(out.join('').includes('Timeout 取证'), 'stdout 必须给出取证摘要（CI 日志可读）')
    assert.strictEqual(errw.join(''), '', '绿报告不得有 stderr 输出（取证不是失败）')

    // ⑤ 红报告（RuntimeError）同样留证：Timeout 的成因在「本段要红」时更值得看，且退出码仍为 1
    const redDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xbk-timeout-stats-red-'))
    try {
      const redReport = path.join(redDir, 'mutation.json')
      fs.writeFileSync(redReport, JSON.stringify({
        files: { 'x.js': { mutants: [mutant('1', 'RuntimeError'), mutant('2', 'Timeout', 'Hit limit reached (1/1)')] } }
      }))
      assert.strictEqual(run(['--segment', 'storage', redReport], io), 1, 'RuntimeError 仍必须 exit 1（判据不变）')
      assert.ok(fs.existsSync(path.join(redDir, TIMEOUT_STATS_FILENAME)), '红报告也必须留证')
    } finally {
      fs.rmSync(redDir, { recursive: true, force: true })
    }

    // ⑥ 超长多字节 reason 的前缀截断：③ 里的 reason 都短于 64 的保留上限，截断逻辑整段退化也不会被发现
    //    （无论截不截都完整命中 other）。这里用 80 个汉字（240 字节，> 64）逼出真实截断路径：
    //    实现按**字节**推进（每个字 3 字节），到第 64 字节落在第 22 个汉字中间，再回退到 UTF-8 边界，
    //    故结果是 21 个汉字 / 63 字节——不是 64 个字符。口径若被改成 String#slice(0, 64)（字符计数、
    //    或按字节切但忘了回退），长度与结尾都会变（后者还会切出半个字符 ⇒ U+FFFD），下面逐条断言。
    const longReason = '汉'.repeat(80)
    const longPath = path.join(dir, 'mutation-long.json')
    fs.writeFileSync(longPath, JSON.stringify({
      files: { 'scripts/console.js': { mutants: [mutant('1', 'Timeout', longReason)] } }
    }))
    const longPrefix = readReportJson(longPath, { statusReasonPrefix: 64 }).files['scripts/console.js'].mutants[0].statusReason
    assert.strictEqual(longReason.length, 80, '对照前提：夹具 reason 必须长于 64 的保留上限')
    assert.ok(Buffer.byteLength(longReason) > 64, '对照前提：多字节 reason 的字节数也远超 64')
    assert.strictEqual(longPrefix, '汉'.repeat(21),
      `前缀必须是 21 个汉字（64 字节处回退到 UTF-8 边界），实际 ${longPrefix.length} 字 / ${Buffer.byteLength(longPrefix)} 字节`)
    assert.strictEqual(longPrefix.length, 21, '字符数必须是 21（不是 64：保留口径按字节推进）')
    assert.strictEqual(Buffer.byteLength(longPrefix), 63, '字节数必须是 63（不得留下半个汉字）')
    assert.ok(!longPrefix.includes('\ufffd'),
      '前缀结尾不得出现 U+FFFD：出现即说明按字节切完没回退到 UTF-8 边界（解码时被替换成三字节 EF BF BD）')
    assert.notStrictEqual(longPrefix, longReason, '超长 reason 必须被截断（不得整段保留，那会撑大取证与内存）')
    assert.strictEqual(readReportJson(longPath, {}).files['scripts/console.js'].mutants[0].statusReason, '',
      '不传 statusReasonPrefix 时仍是既有行为：整段置空串')
    assert.strictEqual(classifyTimeoutReason(longPrefix), 'other', '截断后仍应归 other 类（前缀不冒充前两类）')
    const longStats = collectTimeoutStats(readReportJson(longPath, { statusReasonPrefix: 64 }), 'console-part1')
    assert.strictEqual(longStats.other, 1, '端到端：超长 reason 计入 other')
    assert.strictEqual(longStats.otherReasons[0], '汉'.repeat(21), '诊断样本取的也是截断后的前缀（不把整段攒进取证）')

    console.log('✅ Timeout 取证：hang/hitLimit/other 分类（含缺键/空白/前缀不完整/转义/多字节/超长截断）+ timeout-stats.json 落盘 + 退出码不变')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ===== G11-MG：mutation-guard 的形态守卫与参数解析（c8 实测本文件 15 条分支未达）=====
// 这些是「报告坏了必须炸、参数不明必须拒」的 fail-closed 出口。既有 guard 用例只喂合法报告，
// 结构非法的四条 throw 路径、未知/缺失 status、以及 parseArgs 的 --segment / -- / 笔误分支
// 全部没走过：把 throw 改成「返回全 0 counts」，既有用例照绿，而 CI 守卫变成静默放行。
{
  const { parseArgs, countMutantsByStatus, run } = require('./scripts/mutation-guard.js')
  const loc = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
  const okReport = { files: { 'x.js': { mutants: [{ id: '1', mutatorName: 'BlockStatement', status: 'Killed', location: loc }] } } }
  assert.strictEqual(countMutantsByStatus(okReport).killed, 1, '对照前提：合法报告必须计到 1 个 killed')
  const bads = [
    ['顶层为 null', null, '报告顶层结构非法'],
    ['顶层为数组', [], '报告顶层结构非法'],
    ['顶层为字符串', 'x', '报告顶层结构非法'],
    ['缺少 files 映射', { files: null }, '报告缺少 files 映射'],
    ['files 为数组', { files: [] }, '报告缺少 files 映射'],
    ['file 条目非法', { files: { 'x.js': null } }, '结构非法'],
    ['mutants 非数组', { files: { 'x.js': { mutants: 'oops' } } }, 'mutants 缺失或非数组'],
    ['status 未知', { files: { 'x.js': { mutants: [{ id: '1', status: 'Exploded', location: loc }] } } }, '未知 status'],
    ['status 缺失', { files: { 'x.js': { mutants: [{ id: '1', location: loc }] } } }, '未知 status']
  ]
  for (const b of bads) {
    assert.throws(() => countMutantsByStatus(b[1]), (e) => {
      assert.ok(e.message.includes(b[2]), b[0] + '：诊断必须含「' + b[2] + '」，实际 ' + e.message)
      return true
    }, b[0] + ' 必须 throw（不得退化为全 0 计数）')
  }
  assert.strictEqual(parseArgs(['--segment', 'storage', 'a.json']).segment, 'storage', '--segment <值> 必须落到 segment')
  assert.deepStrictEqual(parseArgs(['--segment', 'storage', 'a.json']).paths, ['a.json'], '位置参数必须落到 paths')
  assert.strictEqual(parseArgs(['--segment=v3-entry', 'b.json']).segment, 'v3-entry', '--segment= 内联值必须同样生效')
  // C10-054 返工：空白段名的旧契约「归一为 null」已取消——空取值会让守卫在没有段标签的情况下继续跑
  // （label 落到 basename，killed 基线与段名对不上却看不出来），故改为 fail-closed。下面三条是同一契约的
  // 三种非法形态，任一被退回「静默接受」，守卫就会在参数不明时照常出结论。
  assert.throws(() => parseArgs(['--segment', '   ', 'c.json']), /取值为空/, '空白段名必须 fail-closed（旧契约「归一为 null」已按 C10-054 取消）')
  assert.throws(() => parseArgs(['--segment', 'a', '--segment', 'b']), /重复指定/, '重复指定段名必须 fail-closed（旧实现后者静默覆盖前者，取哪个都靠猜）')
  assert.throws(() => parseArgs(['--segment', '--label', 'x']), /看起来是另一个参数/, '取值看起来是另一个参数时必须 fail-closed（旧实现把 --label 当段名、x 当报告路径）')
  assert.deepStrictEqual(parseArgs(['--', '-weird.json', 'd.json']).paths, ['-weird.json', 'd.json'], '-- 之后必须全部按路径处理')
  assert.throws(() => parseArgs(['--segmnt', 'storage']), /未知参数/, '参数笔误必须 fail-closed，不得静默忽略成“无路径”空转')
  assert.throws(() => parseArgs(['--segment']), /缺少取值/, '--segment 缺取值必须抛，不能当成未提供')
  const outw = []
  const errw = []
  assert.strictEqual(run(['--segmnt', 'storage'], { stdout: { write: (s) => outw.push(String(s)) }, stderr: { write: (s) => errw.push(String(s)) }, env: {} }), 1, '参数非法时 run 必须返回 1')
  assert.ok(errw.join('').includes('守卫参数非法'), 'stderr 必须说明根因：' + errw.join(''))
  assert.ok(errw.join('').includes('用法：node scripts/mutation-guard.js'), '必须给出可照抄的用法行：' + errw.join(''))
  assert.strictEqual(outw.length, 0, '参数非法时不得向 stdout 写结论（避免被当成有效判定）')
  console.log('✅ mutation-guard 形态守卫与参数解析断言通过（9 条形态 throw + 4 条参数接纳 + 5 条参数非法（含 C10-054 空白/重复/取值像参数）+ run 出口）')
}

// ===== C10-021：killed 下降判据（判据 ⑤）——默认关闭 / 可比才判 / 容忍值 / 坏基线 fail-closed =====
// 该判据只在**显式**给基线时生效（默认关闭 = 没有基线时这个门禁不存在）。本节两侧都锁：
//   ① 不开就不生效——否则所有历史调用方会被凭空判红；
//   ② 开了就真判——把 evaluateReports 里 `killed < baseline - tolerance` 改成永假、或把
//      readKilledBaseline 的同 commit / mode=full / 无 reuse 痕迹三条校验删掉，本节必红，
//      而其余用例（全部不设该变量）一律照绿。故这是这两处新门禁唯一的回归出口。
{
  const {
    run, readKilledBaseline, resolveKilledTolerance,
    KILLED_BASELINE_ENV, KILLED_TOLERANCE_ENV
  } = require('./scripts/mutation-guard.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-killed-baseline-'))
  const loc = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
  const reportOf = (killed) => ({
    files: {
      'x.js': {
        mutants: Array.from({ length: killed }, (_, i) => ({
          id: String(i + 1), mutatorName: 'BlockStatement', status: 'Killed', location: loc
        }))
      }
    }
  })
  const writeJson = (name, body) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, JSON.stringify(body))
    return file
  }
  const SHA = 'c10-021-sha'
  let argv = [] // 只在 try 里回填（报告路径要等落盘后才知道）
  // run() 不结束进程（只返回退出码），故同进程可反复调用；一次采集退出码 + stdout/stderr 全文。
  const invoke = (env, args = argv) => {
    const out = []
    const err = []
    const code = run(args, {
      stdout: { write: (s) => out.push(String(s)) },
      stderr: { write: (s) => err.push(String(s)) },
      env
    })
    return { code, out: out.join(''), err: err.join(''), text: out.join('') + err.join('') }
  }
  try {
    const report90 = writeJson('r90.json', reportOf(90))
    argv = ['--segment', 'storage', report90]
    const baseline = writeJson('baseline.json', { commit: SHA, mode: 'full', segments: { storage: { killed: 100 } } })
    // 正向前置：合法基线必须读得出来（否则下面的「坏基线必抛」可以靠「恒抛」蒙过）
    const parsed = readKilledBaseline(baseline, { commit: SHA })
    assert.strictEqual(parsed.segments.get('storage'), 100, '合法基线必须解析出 segments.storage=100')
    assert.strictEqual(parsed.commit, SHA, '合法基线必须带上 commit')

    // ① 无基线 ⇒ 判据 ⑤ 不存在：exit 0，且输出里不得出现该判据的任何字样
    {
      const r = invoke({})
      assert.strictEqual(r.code, 0, `无基线时守卫必须照旧 exit 0（90 killed 是合法报告），实际 ${r.code}：${r.text}`)
      assert.ok(!r.text.includes('判据 ⑤'), '无基线时不得输出判据 ⑤ 的字样（默认关闭 ⇒ 这个门禁不存在）')
    }
    // ② 基线 killed=100、本轮 90 ⇒ 必须 exit 1（这正是「测试变弱」要抓的形状）
    {
      const r = invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: baseline })
      assert.strictEqual(r.code, 1, `killed 从 100 掉到 90 必须 exit 1，实际 ${r.code}：${r.text}`)
      assert.ok(r.err.includes('killed 数下降'), 'stderr 必须点名 killed 下降：' + r.err)
      assert.ok(r.err.includes('本轮 90 < 基线 100'), '诊断必须带上两侧数字：' + r.err)
      assert.ok(r.out.includes('判据 ⑤'), '启用后必须在 stdout 显形判据 ⑤（否则看不出这道门禁开着）')
    }
    // ③ 容忍值：10 ⇒ 90 不低于 100-10 ⇒ 不红；9 ⇒ 90 < 91 ⇒ 红。改错比较方向或忽略容忍值都会红。
    {
      const tol = (v) => invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: baseline, [KILLED_TOLERANCE_ENV]: v })
      const t10 = tol('10')
      assert.strictEqual(t10.code, 0, `容忍 10 时 90 相对 100 属抖动范围，必须 exit 0，实际 ${t10.code}：${t10.text}`)
      assert.ok(t10.out.includes('容忍 10'), 'stdout 必须显形生效的容忍值：' + t10.out)
      const t9 = tol('9')
      assert.strictEqual(t9.code, 1, `容忍 9 时 90 < 91，必须 exit 1，实际 ${t9.code}：${t9.text}`)
      assert.ok(t9.err.includes('容忍 9'), '诊断必须带上生效的容忍值：' + t9.err)
    }
    // ④ 坏基线一律 fail-closed（读不出来也不许当「没有判据」放行）
    //   a) 跨 commit：基线来自别的提交 ⇒ killed 不可比
    {
      const otherCommit = writeJson('baseline-other-commit.json', { commit: 'deadbeef', mode: 'full', segments: { storage: { killed: 100 } } })
      assert.throws(() => readKilledBaseline(otherCommit, { commit: SHA }), /跨 commit 的 killed 不可比/,
        '跨 commit 的基线必须抛（旧实现只比数值，会把别的提交的 killed 当基线）')
      const r = invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: otherCommit })
      assert.strictEqual(r.code, 1, `跨 commit 的基线必须 exit 1，实际 ${r.code}：${r.text}`)
      assert.ok(r.err.includes('跨 commit 的 killed 不可比'), 'stderr 必须点名跨 commit：' + r.err)
    }
    //   b) mode 不是 full（增量/部分重算）
    {
      const partial = writeJson('baseline-partial.json', { commit: SHA, mode: 'partial', segments: { storage: { killed: 100 } } })
      assert.throws(() => readKilledBaseline(partial, { commit: SHA }), /mode 必须是/, 'mode 非 full 必须抛')
      const r = invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: partial })
      assert.strictEqual(r.code, 1, `mode=partial 的基线必须 exit 1，实际 ${r.code}：${r.text}`)
    }
    //   c) 带 reuse 痕迹（上一轮 artifact / 增量结果）
    {
      const reused = writeJson('baseline-reuse.json', { commit: SHA, mode: 'full', reuse: {}, segments: { storage: { killed: 100 } } })
      assert.throws(() => readKilledBaseline(reused, { commit: SHA }), /疑似上一轮 artifact/, '带 reuse 字段的基线必须抛')
      const r = invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: reused })
      assert.strictEqual(r.code, 1, `带 reuse 字段的基线必须 exit 1，实际 ${r.code}：${r.text}`)
    }
    //   d) 本轮 commit 缺失（GITHUB_SHA 未设置）⇒ 无法证明同 commit
    {
      assert.throws(() => readKilledBaseline(baseline, {}), /GITHUB_SHA/, '缺本轮 commit 时必须抛')
      const r = invoke({ [KILLED_BASELINE_ENV]: baseline })
      assert.strictEqual(r.code, 1, `GITHUB_SHA 缺失时必须 exit 1，实际 ${r.code}：${r.text}`)
      assert.ok(r.err.includes('GITHUB_SHA'), 'stderr 必须点名 GITHUB_SHA：' + r.err)
    }
    //   e) 容忍值非法：只认非负整数（负数等于反向放宽、1.5/1e3 会让判据变形）
    for (const bad of ['-1', '1.5', '1e3', 'x', ' 9.0']) {
      assert.throws(() => resolveKilledTolerance(bad), /必须是非负整数/, `容忍值 ${JSON.stringify(bad)} 必须抛`)
      const r = invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: baseline, [KILLED_TOLERANCE_ENV]: bad })
      assert.strictEqual(r.code, 1, `容忍值 ${JSON.stringify(bad)} 必须 exit 1，实际 ${r.code}：${r.text}`)
    }
    // 未设置 / 空串 ⇒ 0（缺省不放大容忍）
    assert.strictEqual(resolveKilledTolerance(undefined), 0, '未设置容忍值 ⇒ 0')
    assert.strictEqual(resolveKilledTolerance('  '), 0, '空白容忍值 ⇒ 0')
    assert.strictEqual(resolveKilledTolerance('10'), 10, '合法容忍值必须原样解析')
    //   f) 本段不在基线的 segments 里 ⇒ 无法比较 ⇒ 红（不接受「没比到就算通过」）
    {
      const noSeg = writeJson('baseline-no-seg.json', { commit: SHA, mode: 'full', segments: { 'other-seg': { killed: 100 } } })
      const r = invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: noSeg })
      assert.strictEqual(r.code, 1, `基线不含本段必须 exit 1，实际 ${r.code}：${r.text}`)
      assert.ok(r.err.includes('本段不在 killed 基线'), 'stderr 必须点名段名不在基线：' + r.err)
    }
    //   g) 基线变量被显式置空串 ⇒ 不得当成「未启用」（空值不等于关闭）
    {
      const r = invoke({ GITHUB_SHA: SHA, [KILLED_BASELINE_ENV]: '   ' })
      assert.strictEqual(r.code, 1, `基线变量为空串必须 exit 1，实际 ${r.code}：${r.text}`)
      assert.ok(r.err.includes('不能为空串'), 'stderr 必须说明空串不等于不启用：' + r.err)
    }
    console.log('✅ C10-021 killed 下降判据断言通过（默认关闭不生效 / 100→90 判红 / 容忍 10 不红·9 红 / 跨 commit·mode·reuse·缺 SHA·非法容忍值 全部 fail-closed）')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
// C1 回归（闸门 B / 复审 B）：readKilledBaseline 单 fd 读——FIFO 不阻塞、上限在 fstat 阶段早拒、
// 失败路径不漏 fd。三条都直接打在 fd 路径上，任一退化都会在这里红。
{
  const { readKilledBaseline } = require('./scripts/mutation-guard.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'killed-baseline-c1-'))
  try {
    // a) FIFO：单开只读会阻塞到出现写端；O_NONBLOCK 让 open 立即返回，随后按非普通文件拒绝
    const mkfifo = ['/usr/bin/mkfifo', '/bin/mkfifo'].find(p => fs.existsSync(p))
    let fifoChecked = false
    if (mkfifo) {
      const fifo = path.join(dir, 'baseline.fifo')
      spawnSync(mkfifo, [fifo], { timeout: 5000 })
      const t0 = Date.now()
      assert.throws(() => readKilledBaseline(fifo, { maxFileBytes: 1024 }), /不是普通文件/, 'FIFO 必须按非普通文件拒绝')
      assert.ok(Date.now() - t0 < 2000, 'FIFO 读取不得阻塞（必须带 O_NONBLOCK）')
      fifoChecked = true
    }
    // b) 上限：必须在 fstat 阶段拒绝，不得先把整份文件读进内存再拒（复审 B 指出此前删掉
    //    `stat.size > maxFileBytes` 仍全绿）。用 monkey-patch 观察 readFileSync 有没有被调用。
    const big = path.join(dir, 'big.json')
    fs.writeFileSync(big, 'x'.repeat(4096))
    const realRead = fs.readFileSync
    let readCalled = false
    fs.readFileSync = function (...args) { readCalled = true; return realRead.apply(fs, args) }
    try {
      assert.throws(() => readKilledBaseline(big, { maxFileBytes: 1024 }), /基线文件过大/, '超限文件必须拒绝')
    } finally {
      fs.readFileSync = realRead
    }
    assert.strictEqual(readCalled, false, '超限必须在 fstat 阶段拒绝，不得先读到内存')
    // c) fd 不泄漏：连续 50 次「open 后失败」的路径，打开的 fd 数不得增长。
    //    /proc/self/fd 只有 Linux 有；别的宿主跳过而不是崩（复审 B 的守卫建议）。
    const fdDir = '/proc/self/fd'
    let fdChecked = false
    if (fs.existsSync(fdDir)) {
      const noMode = path.join(dir, 'no-mode.json')
      fs.writeFileSync(noMode, JSON.stringify({ commit: 'x', segments: {} }))
      const before = fs.readdirSync(fdDir).length
      for (let i = 0; i < 50; i++) {
        assert.throws(() => readKilledBaseline(noMode, { maxFileBytes: 1024 }), /mode/, '缺 mode 必须拒绝')
      }
      const after = fs.readdirSync(fdDir).length
      assert.ok(after - before <= 2, `连续失败路径不得漏 fd：${before} → ${after}`)
      fdChecked = true
    }
    const skippedNote = [fifoChecked ? '' : 'FIFO（无 mkfifo）', fdChecked ? '' : 'fd 泄漏（无 /proc/self/fd）'].filter(Boolean).join('、')
    console.log(`✅ C1 回归：上限早拒 + ${fifoChecked ? 'FIFO 不阻塞' : ''}${fifoChecked && fdChecked ? ' + ' : ''}${fdChecked ? '失败路径不漏 fd' : ''}${skippedNote ? `（跳过：${skippedNote}）` : ''}`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
console.log(`\n🎉 test_mutation_json.js 全部通过（${pass} 项）`)
