/**
 * 参数校验与配置规范化。
 *
 * 校验在这里集中做，而不是散在 execute 里：工具一旦被调用就要么给出可执行计划、
 * 要么给出**可行动**的拒绝理由。模型收到 `include must be one glob` 这类消息后
 * 能自己改对；收到 "invalid arguments" 只能盲试。
 *
 * @module dsh-code-search/args
 */

import { ArgsError } from './errors.js'

/**
 * 默认值。与 harness `grep` 的 250 条不同，这里按**块**计数：一个块可能覆盖多处
 * 命中，所以允许的块数比条数少，避免一个 40 块的结果把上下文吃掉。
 */
export const DEFAULTS = {
  maxBlocks: 40,
  // 400 而不是更小的值：实测一个 140 行的函数在 120 行上限下被裁掉最后 20 行，
  // 只省下 12% 体积却损失了完整性——那个交换是亏的。400 能装下绝大多数函数与
  // 中等规模的类，真正的超大块（500 行以上）才截断，并给出可照做的分段读取区间。
  maxBlockLines: 400,
  // 非函数内容（import、常量、测试回调里的一行）上下各显示多少行。
  // 5 行足够看清这行属于哪个块、前后接了什么，又不至于把结果撑成整屏代码。
  contextLines: 5,
  maxFiles: 40,
  rawOutputMaxBytes: 20_000_000,
  timeoutMs: 30_000,
  graceMs: 3_000,
  stderrMaxBytes: 64 * 1024,
  maxSymbolsPerFile: 60,
}

/**
 * 校验一个 `include` glob：必须是**单个正向** glob。
 *
 * 拒绝逗号列表与否定式是有意为之：`--glob=!test/**` 在 rg 里是排除，模型写
 * `*.ts,*.js` 时通常以为能工作。与其让它静默地只搜到一半，不如告诉它用 `{ts,js}`
 * 交替写法。
 *
 * @param {string} include - 模型给的 glob。
 * @throws {ArgsError} 不合法时。
 */
export function validateInclude(include) {
  if (include.trim().length === 0) throw new ArgsError(['给了 include 就必须是非空 glob'])
  if (include.startsWith('!')) {
    throw new ArgsError(['include 必须是正向 glob 过滤；不支持否定模式（"!…"）'])
  }
  let depth = 0
  for (const char of include) {
    if (char === '{') depth += 1
    else if (char === '}') depth = Math.max(0, depth - 1)
    else if (char === ',' && depth === 0) {
      throw new ArgsError(['include 必须是单个 glob，不是逗号分隔的列表（请用 {a,b} 交替写法）'])
    }
  }
}

/**
 * 校验工具参数。
 *
 * @param {object} raw - 注册表交来的原始参数。
 * @param {typeof DEFAULTS} caps - 已解析的配置上限。
 * @returns {{pattern: string, path?: string, include?: string, view: 'blocks'|'overview', fixedStrings: boolean, caseSensitive: boolean}} 规范化输入。
 * @throws {ArgsError} 任何不合法的取值。
 */
export function parseArgs(raw, caps = DEFAULTS) {
  const issues = []
  const pattern = raw?.pattern
  if (typeof pattern !== 'string' || pattern.length === 0) {
    issues.push('pattern 必须是非空字符串')
  }
  let path
  if (raw?.path !== undefined) {
    if (typeof raw.path !== 'string' || raw.path.trim().length === 0) issues.push('给了 path 就必须是非空字符串')
    else path = raw.path
  }
  let include
  if (raw?.include !== undefined && raw.include !== '') {
    if (typeof raw.include !== 'string') issues.push('include 必须是字符串')
    else {
      try {
        validateInclude(raw.include)
        include = raw.include
      } catch (error) {
        if (error instanceof ArgsError) issues.push(...error.issues)
        else throw error
      }
    }
  }
  const view = raw?.view ?? 'blocks'
  if (view !== 'blocks' && view !== 'overview') issues.push('view 必须是 "blocks" 或 "overview"')
  // 按次覆盖单块行数上限：读超大类或长函数时要的是全文。
  let maxBlockLines
  if (raw?.maxBlockLines !== undefined) {
    if (typeof raw.maxBlockLines !== 'number' || !Number.isInteger(raw.maxBlockLines) || raw.maxBlockLines < 1) {
      issues.push('maxBlockLines 必须是正整数')
    } else {
      maxBlockLines = raw.maxBlockLines
    }
  }
  if (issues.length > 0) throw new ArgsError(issues)
  return {
    pattern,
    ...path !== undefined ? { path } : {},
    ...include !== undefined ? { include } : {},
    view,
    ...maxBlockLines !== undefined ? { maxBlockLines } : {},
    fixedStrings: raw?.fixedStrings === true,
    // 三态保留：不传时省略（走 rg 默认的区分大小写），显式 false 才是"忽略大小写"。
    // 压成布尔会把"没要求"和"要求忽略"混成同一件事。
    ...typeof raw?.caseSensitive === 'boolean' ? { caseSensitive: raw.caseSensitive } : {},
  }
}

/**
 * 校验并规范化插件配置。
 *
 * 手写而不用 schemastery：外部插件在 profile 里解析不到
 * `@deepseek-ai/schemastery`，cordis 只要求同步返回 `{value}` 或 `{issues}`。
 *
 * @param {unknown} raw - cordis.yml 里的 `config`。
 * @returns {{ok: true, value: object}|{ok: false, issues: Array<{message: string}>}} 校验结果。
 */
export function validateConfig(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: [{ message: 'config must be an object' }] }
  }
  const value = {}
  const issues = []
  const positiveInts = ['maxBlocks', 'maxBlockLines', 'contextLines', 'maxFiles', 'rawOutputMaxBytes', 'timeoutMs', 'graceMs', 'stderrMaxBytes', 'maxSymbolsPerFile']
  for (const key of positiveInts) {
    const given = raw[key]
    if (given === undefined) continue
    if (typeof given !== 'number' || !Number.isFinite(given) || !Number.isInteger(given) || given <= 0) {
      issues.push({ message: `${key} must be a positive integer` })
      continue
    }
    value[key] = given
  }
  // timeoutMs 与 graceMs 走 setTimeout，超 MAX_TIMER_DELAY_MS 会立即触发。
  const MAX_TIMER_DELAY_MS = 2_147_483_647
  for (const key of ['timeoutMs', 'graceMs']) {
    if (value[key] !== undefined && value[key] > MAX_TIMER_DELAY_MS) {
      issues.push({ message: `${key} must not exceed ${MAX_TIMER_DELAY_MS}` })
    }
  }
  if (raw.command !== undefined) {
    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      issues.push({ message: 'command must be a non-empty string when given' })
    } else {
      const command = raw.command.trim()
      // 带分隔符但不是绝对路径的命令（`./rg`、`tools/rg`）会被子进程 seam 拒绝，
      // 而且是在第一次调用时才失败。配置加载时就拒掉，别让模型在搜索时才撞上。
      const hasSeparator = command.includes('/') || command.includes('\\')
      const isAbsolutePath = /^[A-Za-z]:[\\/]/.test(command) || command.startsWith('/') || command.startsWith('\\\\')
      if (hasSeparator && !isAbsolutePath) {
        issues.push({
          message: `command ${JSON.stringify(command)} is a relative path; use an absolute path `
            + 'or a bare PATH name (e.g. "rg")',
        })
      } else {
        value.command = command
      }
    }
  }
  if (raw.systemPromptSection !== undefined) {
    if (typeof raw.systemPromptSection !== 'boolean') issues.push({ message: 'systemPromptSection must be a boolean' })
    else value.systemPromptSection = raw.systemPromptSection
  }
  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, value }
}
