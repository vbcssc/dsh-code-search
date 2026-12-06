/**
 * CLI 测试：参数解析、退出码、以及脱离 cordis 的真实端到端。
 *
 * 这里的关键断言是**退出码**。CLI 与插件最大的差别就在这：模型读文本，脚本读
 * 退出码，所以 0/1/2 的语义必须有测试盯着。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { parseArgv, runCli } from '../src/cli.js'

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'code-search.mjs')

function rgAvailable() {
  try { execFileSync('rg', ['--version'], { stdio: 'ignore' }); return true } catch { return false }
}

test('pattern 是必需的位置参数', () => {
  assert.throws(() => parseArgv([]), /缺少 pattern/)
})

test('接受 pattern 与可选 path', () => {
  const parsed = parseArgv(['foo', 'src'])
  assert.equal(parsed.pattern, 'foo')
  assert.equal(parsed.path, 'src')
  assert.equal(parsed.help, false)
})

test('-i / -s 映射到 caseSensitive 三态', () => {
  assert.equal(parseArgv(['x', '-i']).caseSensitive, false)
  assert.equal(parseArgv(['x', '-s']).caseSensitive, true)
  // 都不给时字段缺席，走 rg 默认（区分大小写）
  assert.equal(parseArgv(['x']).caseSensitive, undefined)
})

test('-F 映射到 fixedStrings，--overview 映射到 view', () => {
  assert.equal(parseArgv(['x', '-F']).fixedStrings, true)
  assert.equal(parseArgv(['x', '--overview']).view, 'overview')
})

test('-g 只接受一个，重复时报错并给出替代写法', () => {
  assert.equal(parseArgv(['x', '-g', '*.ts']).include, '*.ts')
  assert.throws(() => parseArgv(['x', '-g', '*.ts', '-g', '*.js']), /只支持一个 --glob/)
})

test('数值选项要求正整数', () => {
  assert.equal(parseArgv(['x', '--max-block-lines', '50']).caps.maxBlockLines, 50)
  assert.throws(() => parseArgv(['x', '--max-block-lines', '0']), /正整数/)
  assert.throws(() => parseArgv(['x', '--max-blocks', 'abc']), /正整数/)
})

test('未知选项与多余参数都报错，并指向 --help', () => {
  assert.throws(() => parseArgv(['x', '--nope']), /未知选项/)
  assert.throws(() => parseArgv(['a', 'b', 'c']), /参数过多/)
})

test('--help 返回帮助文本且退出码 0', async () => {
  const { exitCode, stdout } = await runCli(['--help'])
  assert.equal(exitCode, 0)
  assert.match(stdout, /用法：code-search/)
  assert.match(stdout, /退出码/)
})

test('参数错误时退出码是 2，而不是 1', async () => {
  // 1 表示"没有命中"——合法的搜索结果；参数写错必须与它区分开。
  const { exitCode, stderr } = await runCli(['--nope'])
  assert.equal(exitCode, 2)
  assert.match(stderr, /未知选项/)
})

test('真实搜索：命中返回 0 并带完整函数体', { skip: !rgAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-hit-'))
  try {
    writeFileSync(join(dir, 'a.ts'), [
      'export function target(x: number) {',
      '  const doubled = x * 2',
      '  return doubled',
      '}',
      'export function other() { return 1 }',
    ].join('\n'), 'utf8')

    const { exitCode, stdout } = await runCli(['target', dir])
    assert.equal(exitCode, 0)
    assert.match(stdout, /共找到 1 处命中/)
    // 完整函数体，不是孤立命中行
    assert.match(stdout, /export function target\(x: number\)/)
    assert.match(stdout, /return doubled/)
    assert.match(stdout, /★/)
    // 不该把邻居函数也塞进来
    assert.doesNotMatch(stdout, /export function other/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('真实搜索：无命中返回 1，且 stdout 保持为空', { skip: !rgAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-miss-'))
  try {
    writeFileSync(join(dir, 'a.ts'), 'const x = 1\n', 'utf8')
    const { exitCode, stdout, stderr } = await runCli(['zzz_not_there', dir])
    assert.equal(exitCode, 1)
    // 管道友好：真正的结果才进 stdout
    assert.equal(stdout, '')
    assert.match(stderr, /没有匹配结果/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('真实搜索：路径不存在返回 2', { skip: !rgAvailable() }, async () => {
  const { exitCode, stderr } = await runCli(['anything', '/nonexistent-path-xyz'])
  assert.equal(exitCode, 2)
  assert.match(stderr, /SEARCH_FAILED/)
})

test('-i 让大写标识符可被小写 pattern 命中', { skip: !rgAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ci-'))
  try {
    writeFileSync(join(dir, 'a.ts'), 'export const SESSION_FORMAT_VERSION = 4\n', 'utf8')
    // 默认区分大小写
    assert.equal((await runCli(['session_format_version', dir])).exitCode, 1)
    // 显式 -i 后命中
    const result = await runCli(['-i', 'session_format_version', dir])
    assert.equal(result.exitCode, 0)
    assert.match(result.stdout, /SESSION_FORMAT_VERSION/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--overview 只给符号表，不给函数体', { skip: !rgAvailable() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ov-'))
  try {
    writeFileSync(join(dir, 'a.ts'), [
      'export function first() {',
      '  return 1',
      '}',
      'export function second() {',
      '  return 2',
      '}',
    ].join('\n'), 'utf8')

    const result = await runCli(['--overview', 'return', dir])
    assert.equal(result.exitCode, 0)
    assert.match(result.stdout, /first/)
    assert.match(result.stdout, /second/)
    // 概览不含正文
    assert.doesNotMatch(result.stdout, /export function first/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('可执行入口在 bash 里跑得起来，退出码透传', { skip: !rgAvailable() }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-bin-'))
  try {
    writeFileSync(join(dir, 'a.js'), 'function alpha() { return 1 }\n', 'utf8')
    const hit = spawnSync(process.execPath, [BIN, 'alpha', dir], { encoding: 'utf8' })
    assert.equal(hit.status, 0)
    assert.match(hit.stdout, /alpha/)

    const miss = spawnSync(process.execPath, [BIN, 'nope_not_here', dir], { encoding: 'utf8' })
    assert.equal(miss.status, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 找 pwsh 7（本机装在 7-preview，不在默认候选路径里）。 */
/** 找 pwsh 7。本机把它装在 7-preview 目录，不在 DSH 的默认候选路径里。 */
function pwsh7() {
  if (process.platform !== 'win32') return undefined
  return [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
  ].find(candidate => existsSync(candidate))
}

test('pwsh 7 里能调用命令并透传退出码', { skip: !rgAvailable() || pwsh7() === undefined }, () => {
  // 临时目录必须由 PowerShell 自己建：Git Bash 的 tmpdir() 会给 /tmp/... 这种
  // MSYS 路径，pwsh 与 rg 都不认，测试会误报成"路径不存在"。
  const script = join(tmpdir(), `probe-pwsh-${process.pid}.ps1`)
  writeFileSync(script, [
    '$d = Join-Path $env:TEMP ("cli-pwsh-" + [guid]::NewGuid().ToString("N").Substring(0,8))',
    'New-Item -ItemType Directory -Path $d | Out-Null',
    'Set-Content -Path (Join-Path $d "a.js") -Value "function alpha() { return 1 }"',
    "& node '" + BIN + "' alpha $d > $null 2>&1",
    'if ($LASTEXITCODE -ne 0) { Remove-Item -Recurse -Force $d; exit 90 }',
    "& node '" + BIN + "' nope_not_here $d > $null 2>&1",
    'if ($LASTEXITCODE -ne 1) { Remove-Item -Recurse -Force $d; exit 91 }',
    "& node '" + BIN + "' x /nonexistent-path-xyz > $null 2>&1",
    'if ($LASTEXITCODE -ne 2) { Remove-Item -Recurse -Force $d; exit 92 }',
    'Remove-Item -Recurse -Force $d',
    "'OK'",
  ].join('\n'), 'utf8')

  try {
    const result = spawnSync(pwsh7(), ['-NoProfile', '-File', script], { encoding: 'utf8' })
    assert.equal(result.status, 0, 'pwsh 侧退出码异常: ' + result.stderr)
    assert.match(result.stdout, /OK/)
  } finally {
    rmSync(script, { force: true })
  }
})
