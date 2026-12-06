/**
 * rg 路径解析测试。
 *
 * 用户在配置文件里写哪个路径能真的用起来，是这个插件最容易踩坑的地方：
 * Windows 上绝对路径缺 `.exe` 会被子进程 seam 直接判成"不是可执行文件"，而
 * `C:/tools/rg` 恰恰是最自然的写法。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { executableCandidates, resolveBinary } from '../index.js'
import { CommandError } from '../src/errors.js'

test('executableCandidates 在 Windows 上为绝对路径补 .exe', () => {
  if (process.platform !== 'win32') return
  assert.deepEqual(executableCandidates('C:/tools/ripgrep/rg'), ['C:/tools/ripgrep/rg', 'C:/tools/ripgrep/rg.exe', 'C:/tools/ripgrep/rg.com'])
  assert.deepEqual(executableCandidates('C:\\tools\\ripgrep\\rg'), ['C:\\tools\\ripgrep\\rg', 'C:\\tools\\ripgrep\\rg.exe', 'C:\\tools\\ripgrep\\rg.com'])
})

test('executableCandidates 不动已有扩展名的绝对路径', () => {
  if (process.platform !== 'win32') return
  assert.deepEqual(executableCandidates('C:/tools/rg.exe'), ['C:/tools/rg.exe'])
  assert.deepEqual(executableCandidates('C:/tools/rg.com'), ['C:/tools/rg.com'])
})

test('executableCandidates 不动 PATH 上的裸命令名', () => {
  // 裸名字由 seam 自己做 PATHEXT 展开，这里不该插手。
  assert.deepEqual(executableCandidates('rg'), ['rg'])
})

test('resolveBinary 支持 PATH 裸命令名', async () => {
  const ctx = { subprocess: { async resolveExecutable(c) { return `/resolved/${c}` } } }
  assert.equal(await resolveBinary(ctx, 'rg', new AbortController().signal), '/resolved/rg')
})

test('resolveBinary 在 Windows 上回退到 .exe 变体', async () => {
  if (process.platform !== 'win32') return
  const tried = []
  const ctx = {
    subprocess: {
      async resolveExecutable(c) {
        tried.push(c)
        // 模拟真实 seam：不带扩展名找不到，带 .exe 才行。
        if (!c.endsWith('.exe')) throw new Error('not an executable file')
        return c
      },
    },
  }
  const resolved = await resolveBinary(ctx, 'C:/tools/ripgrep/rg', new AbortController().signal)
  assert.equal(resolved, 'C:/tools/ripgrep/rg.exe')
  assert.deepEqual(tried, ['C:/tools/ripgrep/rg', 'C:/tools/ripgrep/rg.exe'])
})

test('resolveBinary 全部候选失败时报 NO_RIPGREP 并给出可行动提示', async () => {
  const ctx = { subprocess: { async resolveExecutable() { throw new Error('missing') } } }
  await assert.rejects(
    () => resolveBinary(ctx, 'rg', new AbortController().signal),
    (error) => {
      assert.ok(error instanceof CommandError)
      assert.equal(error.code, 'NO_RIPGREP')
      // 提示里必须说清怎么改，而不只是"找不到"。
      assert.match(error.message, /配置/)
      assert.match(error.message, /command/)
      assert.match(error.message, /绝对路径/)
      return true
    },
  )
})

test('resolveBinary 成功后按 (seam, 命令名) 缓存，不重复解析', async () => {
  let calls = 0
  const seam = { async resolveExecutable(c) { calls += 1; return `/resolved/${c}` } }
  const ctx = { subprocess: seam }
  const signal = new AbortController().signal
  await resolveBinary(ctx, 'rg', signal)
  await resolveBinary(ctx, 'rg', signal)
  assert.equal(calls, 1)
})

test('缓存按 seam 隔离：另一个 provider 不共享解析结果', async () => {
  // 同一进程里并存本地 / SSH 两个子进程 provider 时，A 的路径不能冒充成 B 的。
  const localSeam = { async resolveExecutable(c) { return `/local/${c}` } }
  const remoteSeam = { async resolveExecutable(c) { return `/remote/${c}` } }
  const signal = new AbortController().signal
  assert.equal(await resolveBinary({ subprocess: localSeam }, 'rg', signal), '/local/rg')
  assert.equal(await resolveBinary({ subprocess: remoteSeam }, 'rg', signal), '/remote/rg')
})

test('解析失败不被缓存：装好 rg 之后立刻可用', async () => {
  let available = false
  const seam = {
    async resolveExecutable(c) {
      if (!available) throw new Error('not found')
      return `/resolved/${c}`
    },
  }
  const ctx = { subprocess: seam }
  const signal = new AbortController().signal
  await assert.rejects(() => resolveBinary(ctx, 'rg', signal))
  available = true
  assert.equal(await resolveBinary(ctx, 'rg', signal), '/resolved/rg')
})

// ── 配置校验：command 在加载期就该拒绝明显不可用的写法 ──

test('配置接受绝对路径与 PATH 裸命令名', async () => {
  const { validateConfig } = await import('../src/args.js')
  // String.raw 保留反斜杠字面量：普通字符串里的 `\t`/`\r` 会被解析成制表符与回车。
  for (const command of ['rg', '/usr/bin/rg', 'C:/tools/ripgrep/rg.exe', String.raw`C:\tools\rg.exe`]) {
    const result = validateConfig({ command })
    assert.ok(result.ok, `${command} 应被接受: ${JSON.stringify(result.issues)}`)
    assert.equal(result.value.command, command)
  }
})

test('配置拒绝相对路径命令（运行期才失败太晚）', async () => {
  const { validateConfig } = await import('../src/args.js')
  for (const command of ['./rg', 'tools/rg', String.raw`bin\rg.exe`]) {
    const result = validateConfig({ command })
    assert.equal(result.ok, false, `${command} 应被拒绝`)
    assert.match(result.issues[0].message, /relative path/)
  }
})
