/**
 * 端到端集成测试：真实 rg + 真实临时工作区。
 *
 * 单元测试证明各层逻辑正确，但「块视野」这个承诺只有在真实的 rg 输出、真实的
 * fs 读取、真实的路径归一化串起来之后才算成立。这里不 mock 任何一层。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { executeSearch } from '../index.js'
import { runCli } from '../src/cli.js'

/** 找一个可用的 rg。 */
function findRg() {
  try {
    execFileSync('rg', ['--version'], { stdio: 'ignore' })
    return 'rg'
  } catch {
    return undefined
  }
}

const RG = findRg()

/** 构造一个带真实子进程与真实 fs 的最小 ctx。 */
function makeCtx(workdir) {
  const spawnCount = { value: 0 }
  const subprocess = {
    async resolveExecutable(command) {
      // 交给系统 PATH 解析：这里直接返回命令名，spawn 时由 Node 解析。
      return command
    },
    spawn(spec) {
      spawnCount.value += 1
      // 用 Node 自己的 child_process 实现 seam 需要的最小面：done + collected。
      return spawnLocal(spec)
    },
  }
  const fs = {
    async resolve(path, options) {
      return { targetKey: path, displayPath: path, absolutePath: join(options?.cwd ?? workdir, path) }
    },
    async stat(target) {
      const { statSync } = await import('node:fs')
      try {
        const info = statSync(target.absolutePath)
        return { size: info.size, kind: info.isDirectory() ? 'directory' : 'file' }
      } catch {
        return undefined
      }
    },
    async readText(target) {
      const { readFileSync } = await import('node:fs')
      return readFileSync(target.absolutePath, 'utf8')
    },
  }
  return {
    subprocess,
    fs,
    workingDirectory: {
      async ensure() { return workdir },
    },
    logger: { warn() {} },
    spawnCount,
  }
}

/** 用 node:child_process 实现子进程 seam 的最小面。 */
function spawnLocal(spec) {
  const { spawn } = require('node:child_process')
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const chunks = { stdout: [], stderr: [] }
  child.stdout.on('data', chunk => chunks.stdout.push(chunk))
  child.stderr.on('data', chunk => chunks.stderr.push(chunk))
  const done = new Promise(resolve => {
    child.on('close', (code, signal) => resolve({ exitCode: code, signal }))
  })
  return {
    done,
    collected: {
      stdout: { readFrom: () => ({ text: Buffer.concat(chunks.stdout).toString('utf8'), lossy: false }) },
      stderr: { readFrom: () => ({ text: Buffer.concat(chunks.stderr).toString('utf8'), lossy: false }) },
    },
    terminate() { child.kill() },
  }
}

const { createRequire } = await import('node:module')
const require = createRequire(import.meta.url)

/** 建一个临时工作区，返回路径与清理函数。 */
function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-code-search-'))
  return {
    dir,
    write(relPath, content) {
      const full = join(dir, relPath)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content, 'utf8')
      return full
    },
    cleanup() { rmSync(dir, { recursive: true, force: true }) },
  }
}

test('块视野：命中行被扩展成完整函数体（核心承诺）', { skip: RG === undefined }, async () => {
  const ws = makeWorkspace()
  try {
    ws.write('src/auth.ts', [
      'import { session } from "./session"',
      '',
      'export function validateToken(token: string) {',
      '  if (token.length === 0) {',
      '    return false',
      '  }',
      '  const record = session.lookup(token)',
      '  if (record === undefined) {',
      '    return false',
      '  }',
      '  return record.expiresAt > Date.now()',
      '}',
      '',
      'export function other() {',
      '  return 1',
      '}',
    ].join('\n'))

    const ctx = makeCtx(ws.dir)
    const result = await executeSearch({
      ctx,
      exec: { signal: new AbortController().signal, agent: { session: { header: { id: 'test' } } } },
      input: { pattern: 'session.lookup', view: 'blocks', fixedStrings: false, caseSensitive: false },
      caps: {
        maxBlocks: 40, maxBlockLines: 120, contextLines: 6, maxFiles: 40,
        rawOutputMaxBytes: 20_000_000, timeoutMs: 30_000, graceMs: 3_000,
        stderrMaxBytes: 65_536, maxSymbolsPerFile: 60,
      },
      command: 'rg',
    })

    assert.equal(result.totalHits, 1)
    // 关键：返回的是整个函数，不是那一行
    assert.equal(result.blocks.length, 1)
    const block = result.blocks[0]
    assert.equal(block.symbol, 'validateToken')
    assert.equal(block.startLine, 3)
    assert.equal(block.endLine, 12)
    assert.match(block.body, /import|const record = session\.lookup/)
    assert.match(block.body, /return record\.expiresAt > Date\.now\(\)/)
    // 结果文本里带真实行号
    assert.match(result.text, /src\/auth\.ts:3-12（validateToken，function）/)
  } finally {
    ws.cleanup()
  }
})

test('同一函数内多处命中合并为一个块', { skip: RG === undefined }, async () => {
  const ws = makeWorkspace()
  try {
    ws.write('src/store.py', [
      'class Store:',
      '    def put(self, key, value):',
      '        if key is None:',
      '            return',
      '        self.data[key] = value',
      '        self.count += 1',
      '',
      '    def get(self, key):',
      '        return self.data[key]',
    ].join('\n'))

    const ctx = makeCtx(ws.dir)
    const result = await executeSearch({
      ctx,
      exec: { signal: new AbortController().signal, agent: { session: { header: { id: 'test' } } } },
      input: { pattern: 'self\\.', view: 'blocks', fixedStrings: false, caseSensitive: false },
      caps: {
        maxBlocks: 40, maxBlockLines: 120, contextLines: 6, maxFiles: 40,
        rawOutputMaxBytes: 20_000_000, timeoutMs: 30_000, graceMs: 3_000,
        stderrMaxBytes: 65_536, maxSymbolsPerFile: 60,
      },
      command: 'rg',
    })

    // 三处命中（put 两处、get 一处）→ 两个块，而不是三条记录
    assert.equal(result.totalHits, 3)
    assert.equal(result.blocks.length, 2)
    const put = result.blocks.find(b => b.symbol === 'put')
    assert.ok(put !== undefined)
    assert.equal(put.hitLines.length, 2)
  } finally {
    ws.cleanup()
  }
})

test('overview 视图给出符号地图而不返回正文', { skip: RG === undefined }, async () => {
  const ws = makeWorkspace()
  try {
    ws.write('src/app.ts', [
      'export class App {',
      '  start() {',
      '    return boot()',
      '  }',
      '}',
      '',
      'export function boot() {',
      '  return 1',
      '}',
    ].join('\n'))

    const ctx = makeCtx(ws.dir)
    const result = await executeSearch({
      ctx,
      exec: { signal: new AbortController().signal, agent: { session: { header: { id: 'test' } } } },
      input: { pattern: 'boot', view: 'overview', fixedStrings: false, caseSensitive: false },
      caps: {
        maxBlocks: 40, maxBlockLines: 120, contextLines: 6, maxFiles: 40,
        rawOutputMaxBytes: 20_000_000, timeoutMs: 30_000, graceMs: 3_000,
        stderrMaxBytes: 65_536, maxSymbolsPerFile: 60,
      },
      command: 'rg',
    })

    assert.equal(result.files.length, 1)
    assert.deepEqual(result.files[0].symbols.map(s => s.symbol), ['App', 'boot'])
    // overview 不含完整正文
    assert.doesNotMatch(result.text, /return boot\(\)/)
  } finally {
    ws.cleanup()
  }
})

test('无命中时给出明确空结果而不是报错', { skip: RG === undefined }, async () => {
  const ws = makeWorkspace()
  try {
    ws.write('a.txt', 'hello')
    const ctx = makeCtx(ws.dir)
    const result = await executeSearch({
      ctx,
      exec: { signal: new AbortController().signal, agent: { session: { header: { id: 'test' } } } },
      input: { pattern: 'nonexistent_symbol_xyz', view: 'blocks', fixedStrings: false, caseSensitive: false },
      caps: {
        maxBlocks: 40, maxBlockLines: 120, contextLines: 6, maxFiles: 40,
        rawOutputMaxBytes: 20_000_000, timeoutMs: 30_000, graceMs: 3_000,
        stderrMaxBytes: 65_536, maxSymbolsPerFile: 60,
      },
      command: 'rg',
    })
    assert.equal(result.totalHits, 0)
    assert.equal(result.text, '没有匹配结果。')
  } finally {
    ws.cleanup()
  }
})

test('坏正则报 INVALID_PATTERN 而不是当作无命中', { skip: RG === undefined }, async () => {
  const ws = makeWorkspace()
  try {
    ws.write('a.txt', 'hello')
    const ctx = makeCtx(ws.dir)
    await assert.rejects(
      () => executeSearch({
        ctx,
        exec: { signal: new AbortController().signal, agent: { session: { header: { id: 'test' } } } },
        input: { pattern: '(unclosed', view: 'blocks', fixedStrings: false, caseSensitive: false },
        caps: {
          maxBlocks: 40, maxBlockLines: 120, contextLines: 6, maxFiles: 40,
          rawOutputMaxBytes: 20_000_000, timeoutMs: 30_000, graceMs: 3_000,
          stderrMaxBytes: 65_536, maxSymbolsPerFile: 60,
        },
        command: 'rg',
      }),
      (error) => {
        assert.equal(error.code, 'INVALID_PATTERN')
        return true
      },
    )
  } finally {
    ws.cleanup()
  }
})

test('C 文件：void 函数被扩展成完整函数体，而不是上下文窗口', { skip: RG === undefined }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-c-'))
  try {
    writeFileSync(join(dir, 'tile.c'), [
      'static void untouched(int a)',      // 1
      '{',                                  // 2
      '    (void)a;',                       // 3
      '}',                                  // 4
      '',                                   // 5
      'void tm_cam_pan_px(tm_camera_t *cam, int32_t dx, int32_t dy)', // 6 命中
      '{',                                  // 7
      '    float spt = (float)TM_TILE_PX * cam->zoom;', // 8
      '    if (cam == NULL) return;',       // 9
      '    cam->cx -= (float)dx / spt;',    // 10
      '    cam->cy -= (float)dy / spt;',    // 11
      '}',                                  // 12
      '',                                   // 13
      'void tm_cam_get(tm_camera_t *cam)',  // 14
      '{',                                  // 15
      '}',                                  // 16
    ].join('\n'), 'utf8')

    const result = await runCli(['tm_cam_pan_px', dir])
    assert.equal(result.exitCode, 0)
    // 必须标成函数块并给完整区间，而不是"顶层上下文"
    assert.match(result.stdout, /tm_cam_pan_px \(6-12\)/)
    assert.match(result.stdout, /（tm_cam_pan_px，function）/)
    assert.doesNotMatch(result.stdout, /顶层上下文/)
    // 函数体最后一行要在，邻接函数不在
    assert.match(result.stdout, /cam->cy -= \(float\)dy \/ spt;/)
    assert.doesNotMatch(result.stdout, /tm_cam_get/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('maxBlockLines 按次放宽后，长函数不再被截断', { skip: RG === undefined }, async () => {
  // 真实案例：140 行的函数在 120 行上限下被裁掉最后 20 行。放宽后必须一行不缺。
  const dir = mkdtempSync(join(tmpdir(), 'cs-clip-'))
  try {
    const body = ['export function longOne() {']
    for (let i = 0; i < 140; i++) body.push(`  const v${i} = ${i}`)
    body.push('  return LAST_LINE_MARKER', '}')
    writeFileSync(join(dir, 'long.ts'), body.join('\n'), 'utf8')

    const ctx = makeCtx(dir)
    const base = {
      ctx,
      exec: { signal: new AbortController().signal, agent: { session: { header: { id: 'test' } } } },
      caps: {
        maxBlocks: 40, maxBlockLines: 120, contextLines: 6, maxFiles: 40,
        rawOutputMaxBytes: 20_000_000, timeoutMs: 30_000, graceMs: 3_000,
        stderrMaxBytes: 65_536, maxSymbolsPerFile: 60,
      },
      command: 'rg',
    }

    // 默认 120：被截断，末行不在
    const clipped = await executeSearch({ ...base, input: { pattern: 'longOne' } })
    assert.match(clipped.text, /省略第 \d+-\d+ 行/)
    assert.doesNotMatch(clipped.text, /LAST_LINE_MARKER/)

    // 放宽到 400：完整
    const full = await executeSearch({ ...base, input: { pattern: 'longOne', maxBlockLines: 400 } })
    assert.doesNotMatch(full.text, /省略第/)
    assert.match(full.text, /LAST_LINE_MARKER/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
