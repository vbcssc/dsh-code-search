/**
 * 参数语义测试：caseSensitive 的三态与空结果的区分。
 *
 * 这些是从真实使用反馈里修出来的缺陷，每一条都对应一个模型当时踩的坑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSearchArgv } from '../src/ripgrep.js'
import { parseArgs } from '../src/args.js'

test('caseSensitive 未指定时不传任何大小写 flag（走 rg 默认：区分）', () => {
  const argv = buildSearchArgv({ pattern: 'foo' })
  assert.ok(!argv.includes('--case-sensitive'), '未指定时不应强制区分')
  assert.ok(!argv.includes('--ignore-case'), '未指定时不应强制忽略')
  assert.ok(!argv.includes('--smart-case'), 'smart-case 不是"忽略大小写"，不该默认开启')
})

test('caseSensitive: false 传 --ignore-case（修复：小写 pattern 能命中 CamelCase）', () => {
  // 真实反馈：pattern 'session_format_version' + caseSensitive:false 曾经搜不到
  // SESSION_FORMAT_VERSION，因为代码只在 true 时追加 flag，false 是空操作。
  const argv = buildSearchArgv({ pattern: 'sessionformatversion', caseSensitive: false })
  assert.ok(argv.includes('--ignore-case'), `应含 --ignore-case，实际: ${argv.join(' ')}`)
})

test('caseSensitive: true 传 --case-sensitive', () => {
  const argv = buildSearchArgv({ pattern: 'Foo', caseSensitive: true })
  assert.ok(argv.includes('--case-sensitive'))
  assert.ok(!argv.includes('--ignore-case'))
})

test('parseArgs 保留 caseSensitive 的三态，不把"未指定"压成 false', () => {
  // 压成布尔会让"没要求"和"要求忽略大小写"混成同一件事，
  // 于是未指定时也走 --ignore-case，与 rg 默认相反。
  assert.equal(parseArgs({ pattern: 'x' }).caseSensitive, undefined)
  assert.equal(parseArgs({ pattern: 'x', caseSensitive: false }).caseSensitive, false)
  assert.equal(parseArgs({ pattern: 'x', caseSensitive: true }).caseSensitive, true)
})

// ── 端到端：参数构造对了，还要 rg 真的按预期工作 ──
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

function rgAvailable() {
  try { execFileSync('rg', ['--version'], { stdio: 'ignore' }); return true } catch { return false }
}

test('rg 端到端：caseSensitive:false 让大写标识符可被小写 pattern 命中', { skip: !rgAvailable() }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-case-'))
  try {
    writeFileSync(join(dir, 'a.ts'), 'export const SESSION_FORMAT_VERSION = 1\n', 'utf8')
    const run = (input) => {
      try {
        return execFileSync('rg', [...buildSearchArgv({ ...input, path: dir }).slice(0, -1), dir],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        // rg 无命中时退出 1，stdout 为空。
        return error.stdout ?? ''
      }
    }
    // 未指定：区分大小写，小写 pattern 搜不到（--json 无命中时仍输出 summary 记录，故查 match 记录）
    assert.doesNotMatch(run({ pattern: 'session_format_version' }), /"type":"match"/)
    // 显式 false：忽略大小写，能搜到
    assert.match(run({ pattern: 'session_format_version', caseSensitive: false }), /SESSION_FORMAT_VERSION/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('maxBlockLines 可由调用方按次覆盖', () => {
  // 真实需求：一个 140 行的函数在默认 120 行上限下被裁掉最后 20 行，
  // 只省 12% 体积却损失完整性。调用方要能按次放宽。
  assert.equal(parseArgs({ pattern: 'x', maxBlockLines: 999 }).maxBlockLines, 999)
  // 不传时省略，由 caps 决定，不写死一个值进 input。
  assert.equal(parseArgs({ pattern: 'x' }).maxBlockLines, undefined)
})

test('maxBlockLines 拒绝非正整数', () => {
  assert.throws(() => parseArgs({ pattern: 'x', maxBlockLines: 0 }), /正整数/)
  assert.throws(() => parseArgs({ pattern: 'x', maxBlockLines: -1 }), /正整数/)
  assert.throws(() => parseArgs({ pattern: 'x', maxBlockLines: 1.5 }), /正整数/)
  assert.throws(() => parseArgs({ pattern: 'x', maxBlockLines: '100' }), /正整数/)
})
