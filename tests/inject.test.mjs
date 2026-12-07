/**
 * inject 声明与 ctx 用法的一致性检查。
 *
 * 为什么单独一个测试文件：漏声明是**调用期**才炸的缺陷，注册测试看不见。
 * 真实事故就是 `ctx.workingDirectory` 与 `ctx.fs` 都被用了却没写进 `inject`，
 * 模型第一次调用工具时收到 `cannot get property "workingDirectory" without inject`，
 * 而全部单测仍绿——集成测试用的是手写桩 ctx，绕过了 cordis 的代理保护。
 *
 * 这个测试直接读源码做静态核对，不依赖任何 ctx 桩。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { inject } from '../index.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** cordis 自带的、不需要 inject 的服务名。 */
const ALWAYS_AVAILABLE = new Set([
  'effect', 'on', 'off', 'emit', 'get', 'plugin', 'inject', 'logger',
  'root', 'scope', 'fiber', 'reflect', 'events', 'registry', 'dispose',
])

/** 收集源码里所有 `ctx.<name>` 的用法。 */
function usedServiceNames(source) {
  const found = new Set()
  for (const match of source.matchAll(/\bctx\.([A-Za-z_$][\w$]*)/g)) {
    found.add(match[1])
  }
  return found
}

/** 读取参与运行时的源码文件。 */
function runtimeSources() {
  const files = [join(root, 'index.js')]
  for (const name of ['symbols', 'aggregate', 'args', 'errors', 'ripgrep', 'render']) {
    files.push(join(root, 'src', `${name}.js`))
  }
  return files.map(file => ({ file, source: readFileSync(file, 'utf8') }))
}

test('index.js 用到的 ctx 服务都声明在 inject 里', () => {
  const source = readFileSync(join(root, 'index.js'), 'utf8')
  const used = usedServiceNames(source)
  const missing = [...used].filter(name => !ALWAYS_AVAILABLE.has(name) && !inject.includes(name))
  assert.deepEqual(
    missing,
    [],
    `这些 ctx 服务被使用了但没写进 inject，调用期会抛 "cannot get property ... without inject": ${missing.join(', ')}`,
  )
})

test('inject 里没有多余声明', () => {
  // 声明了却不用的服务会让插件因无关服务缺失而停在未激活状态，比漏声明更难查。
  const used = new Set()
  for (const { source } of runtimeSources()) {
    for (const name of usedServiceNames(source)) used.add(name)
  }
  const unused = inject.filter(name => !used.has(name))
  assert.deepEqual(unused, [], `inject 里声明了但代码没用到: ${unused.join(', ')}`)
})

test('inject 覆盖块视野所需的两个核心服务', () => {
  // 这两个是硬依赖：没有 workingDirectory 算不出工作目录，没有 fs 读不到文件、
  // 也就无法把命中行扩展成完整函数体。
  assert.ok(inject.includes('workingDirectory'), 'inject 必须包含 workingDirectory')
  assert.ok(inject.includes('fs'), 'inject 必须包含 fs')
})

test('错误消息内联错误码，模型才看得见', async () => {
  // 工具结果只把 message 交给模型；`code` 在结构化元数据里，模型读不到。
  // 所以码必须写进文本，否则模型分不清"语法写错"和"没命中"。
  const { CommandError, ArgsError } = await import('../src/errors.js')
  const err = new CommandError('pattern rejected by ripgrep: unclosed group', 'INVALID_PATTERN')
  assert.equal(err.code, 'INVALID_PATTERN')
  assert.match(err.message, /^\[INVALID_PATTERN\] /)
  assert.match(err.message, /pattern rejected/)

  const args = new ArgsError(['pattern must be a non-empty string'])
  assert.match(args.message, /^\[INVALID_ARGS\] /)
})

test('工具描述自足：模型可见的用法信息都在 description 里', () => {
  // Claude Code 风格：description 每次请求都随 schema 发送，必须自己说清"是什么、
  // 何时用、怎么用"。默认不再靠 system-prompt section 补充同一批信息。
  let captured
  const stub = {
    effect(fn) { return fn() },
    systemPrompt: { section() { return () => {} } },
    tools: { get() { return undefined }, register(d) { captured = d; return () => {} } },
  }
  // 重新 import 以获得最新定义（本文件的 import 已在模块加载时求值）。
  return import('../index.js').then(({ apply }) => {
    apply(stub, {})
    const d = captured.description
    assert.ok(d.length > 300, `描述太短，可能仍依赖 section 补充：${d.length} 字符`)
    // 中文工具描述
    assert.match(d, /[\u4e00-\u9fa5]/)
    // 必须覆盖三个维度：它是什么、什么时候不该用、怎么用。
    // 验证的是内容，不是小标题的字面 —— 标题措辞可以随风格调整，但少了任一块
    // 模型就得靠猜。
    assert.match(d, /首选工具|读懂代码/, '缺少"这是什么/何时首选"的说明')
    assert.match(d, /什么时候不用|何时不用/, '缺少"什么时候不用它"的说明')
    assert.match(d, /用法/, '缺少用法说明')
    // 必须提到关键参数
    assert.match(d, /pattern/)
    assert.match(d, /overview/)
  })
})

test('默认不注入 system-prompt section（避免与描述重复）', async () => {
  const { apply } = await import('../index.js')
  let sectionCalls = 0
  let captured
  const stub = {
    effect(fn) { return fn() },
    systemPrompt: { section() { sectionCalls += 1; return () => {} } },
    tools: { get() { return undefined }, register(d) { captured = d; return () => {} } },
  }
  apply(stub, {})
  assert.equal(sectionCalls, 0, '默认不该注册 section')

  // 显式开启时才注册
  sectionCalls = 0
  apply({
    effect(fn) { return fn() },
    systemPrompt: { section() { sectionCalls += 1; return () => {} } },
    tools: { get() { return undefined }, register(d) { captured = d; return () => {} } },
  }, { systemPromptSection: true })
  assert.equal(sectionCalls, 1, 'systemPromptSection:true 应注册 section')
  assert.ok(captured !== undefined)
})
