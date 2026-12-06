/**
 * ripgrep 执行与解析：把"哪些行命中了"变成结构化事实，交给符号层扩展成完整块。
 *
 * 与 harness 自带 `grep` 工具的差别不在调用方式，而在**取什么**：
 * 自带 `grep` 用 `--json` 取每行文本就够；这里需要行号与文件路径来定位符号块，
 * 但**不要**被 `--json` 的逐行文本绑住——块内容由我们自己按行号切片，读到的是
 * 磁盘上的真实代码，不会因预览截断而缺行。
 *
 * 为什么仍然用 `rg --json` 而不是 `--line-number --no-heading`：路径里可能有冒号
 * （Windows 盘符 `D:`），冒号切分会产生歧义，`--json` 把路径与行号作为字段给出。
 *
 * @module dsh-code-search/ripgrep
 */

import { CommandError } from './errors.js'

/**
 * 默认一次调用的原始 stdout 上限（字节）。
 *
 * 与 harness `grep` 的 20 MB 不同：本工具一次命中可能扩展成整块代码，真正的输出
 * 大头在块展开而非 rg 输出，所以这里只需覆盖"命中行清单"本身。
 */
export const RAW_OUTPUT_MAX_BYTES = 20_000_000

/**
 * 结构化的单条命中。
 *
 * @typedef {object} RawHit
 * @property {string} path - ripgrep 输出的路径（可能是绝对路径，由调用方归一）。
 * @property {number} lineNumber - 1 基行号。
 * @property {string} line - 该行文本（已去行尾换行）。
 */

/**
 * 把一条 `rg --json` 记录解析成命中；非命中记录返回 undefined。
 *
 * 畸形记录抛 {@link CommandError}：`--json` 是本插件与 rg 之间的内部传输格式，字段
 * 缺失意味着版本不匹配或输出被破坏，静默跳过会让模型拿到"少了若干处"的结果而
 * 不自知。
 *
 * @param {string} raw - 一行 NDJSON。
 * @returns {RawHit|undefined} 命中或非命中记录。
 */
function parseRecord(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new CommandError(
      `code_search 收到的 ripgrep 输出格式异常（某行不是 JSON）`,
      'SEARCH_FAILED',
      { cause: error },
    )
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new CommandError('code_search 收到的 ripgrep 输出格式异常（某条记录不是对象）', 'SEARCH_FAILED')
  }
  // begin/end/context/summary 是传输分帧，不是结果。
  if (parsed.type !== 'match') return undefined
  const data = parsed.data
  if (typeof data !== 'object' || data === null) {
    throw new CommandError('code_search 收到的 ripgrep 输出格式异常（某条命中没有 data）', 'SEARCH_FAILED')
  }
  const pathText = typeof data.path === 'object' && data.path !== null ? data.path.text : undefined
  if (typeof pathText !== 'string') {
    throw new CommandError('code_search 收到的 ripgrep 输出格式异常（某条命中没有 path）', 'SEARCH_FAILED')
  }
  if (typeof data.line_number !== 'number') {
    throw new CommandError('code_search 收到的 ripgrep 输出格式异常（某条命中没有行号）', 'SEARCH_FAILED')
  }
  const lines = data.lines
  if (typeof lines !== 'object' || lines === null) {
    throw new CommandError('code_search 收到的 ripgrep 输出格式异常（某条命中没有行内容）', 'SEARCH_FAILED')
  }
  // 非 UTF-8 行：rg 给 base64 bytes 而不是 text。保留占位而不让整次搜索失败。
  if (typeof lines.text === 'string') {
    return { path: pathText, lineNumber: data.line_number, line: lines.text.replace(/\r?\n$/, '') }
  }
  if (typeof lines.bytes === 'string') {
    return { path: pathText, lineNumber: data.line_number, line: '（该行不是合法 UTF-8）' }
  }
  throw new CommandError('code_search 收到的 ripgrep 输出格式异常（某条命中既无 text 也无 bytes）', 'SEARCH_FAILED')
}

/**
 * 解析完整 stdout 为命中清单。
 * @param {string} stdout - 完整 `rg --json` 输出。
 * @returns {RawHit[]} 命中清单，保持 rg 的输出顺序（同文件相邻）。
 */
export function parseHits(stdout) {
  const hits = []
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    const hit = parseRecord(line)
    if (hit !== undefined) hits.push(hit)
  }
  return hits
}

/**
 * 构造一次 `rg --json` 的参数向量。
 *
 * 每个模型给的值都是独立 argv 元素——子进程 seam 没有 shell 层，所以不存在引号
 * 转义问题。模式与 glob 用 `--flag=value` 形式、路径放在 `--` 之后，这样以连字符
 * 开头的值不会被当成选项。
 *
 * @param {{pattern: string, path?: string, include?: string, fixedStrings?: boolean, caseSensitive?: boolean}} input - 已校验参数。
 * @returns {string[]} rg 参数（不含可执行文件与 `--no-config`，由 spawn 层补）。
 */
export function buildSearchArgv(input) {
  const argv = ['--json', '--line-number']
  if (input.fixedStrings === true) argv.push('--fixed-strings')
  // 三态：显式 true 强制区分，显式 false 强制忽略，未指定走 rg 默认（区分大小写）。
  //
  // 不能只在 true 时追加 `--case-sensitive`：rg 的默认就是区分大小写，那条 flag 是
  // 空操作；而 `--smart-case` 只在 pattern 全小写时才忽略大小写，也不是"忽略"。
  // 声称"false 忽略大小写"就必须传 `--ignore-case`，否则参数名骗人。
  if (input.caseSensitive === true) argv.push('--case-sensitive')
  else if (input.caseSensitive === false) argv.push('--ignore-case')
  argv.push(`--regexp=${input.pattern}`)
  if (input.include !== undefined) argv.push(`--glob=${input.include}`)
  if (input.path !== undefined) argv.push('--', input.path)
  return argv
}

/** stderr 尾部作为诊断摘录，含"被截断"标注。 */
function stderrExcerpt(text, truncated) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return ''
  return truncated ? `${trimmed} [stderr 已截断]` : trimmed
}

/**
 * 把非零退出的 rg 分类成错误词表。
 *
 * rg 的退出码语义：0 有命中，1 无命中，2 出错。**无命中不是错误**，由调用方拿到
 * 空清单处理；这里只处理真正的失败。
 *
 * @param {number} exitCode - 进程退出码。
 * @param {string} stderrText - stderr 文本。
 * @param {boolean} stderrTruncated - stderr 是否被截断。
 * @returns {CommandError} 分类后的错误。
 */
export function classifyFailure(exitCode, stderrText, stderrTruncated) {
  const stderr = stderrExcerpt(stderrText, stderrTruncated)
  // rg 对坏正则与坏 glob 的报错文本分别含 "regex parse error" 与 "error parsing glob"。
  if (/regex parse error|error parsing glob|unrecognized escape/i.test(stderr)) {
    return new CommandError(`code_search 的 pattern 被 ripgrep 拒绝：${stderr}`, 'INVALID_PATTERN')
  }
  return new CommandError(
    `code_search 搜索失败（退出码 ${exitCode}）${stderr.length > 0 ? `：${stderr}` : ''}`,
    'SEARCH_FAILED',
  )
}

/**
 * 取完整 stdout，并强制原始输出上限。
 *
 * 被 seam 截断的 stdout 意味着结果不完整——这必须报错而不是解析一个静默残缺的流，
 * 否则模型会看到"只有前 N 处"却以为已经全了。
 *
 * @param {{text: string, lossy: boolean}} stdout - seam 收集的 stdout。
 * @param {number} maxBytes - 上限字节数。
 * @returns {string} 完整 stdout 文本。
 */
export function completeStdout(stdout, maxBytes) {
  if (!stdout.lossy) {
    const bytes = Buffer.byteLength(stdout.text, 'utf8')
    if (bytes > maxBytes) {
      throw new CommandError(
        `code_search 产生了 ${bytes} 字节原始输出，超过 ${maxBytes} 字节上限；请缩小 pattern、path 或 include 后重试`,
        'OUTPUT_OVERFLOW',
      )
    }
    return stdout.text
  }
  throw new CommandError(
    `code_search 产生的原始输出超出 ${maxBytes} 字节上限，无法完整保留；请缩小 pattern、path 或 include 后重试`,
    'OUTPUT_OVERFLOW',
  )
}

/**
 * 跑一次 ripgrep 并返回命中清单。
 *
 * 工作目录取调用方 Agent 的会话 cwd（`workingDirectory` 服务解析），否则 `process.cwd()`。
 * `exec.signal` 一路前传，所以工具超时与调用方取消能终止整棵进程树。
 *
 * @param {object} deps - 执行依赖。
 * @param {object} deps.subprocess - 子进程 seam（`ctx.subprocess`）。
 * @param {string} deps.rgPath - 已解析的 rg 可执行文件绝对路径。
 * @param {string} deps.workdir - 工作目录。
 * @param {string[]} deps.argv - rg 参数（不含可执行文件）。
 * @param {AbortSignal} deps.signal - 取消信号。
 * @param {{rawOutputMaxBytes: number, graceMs: number, stderrMaxBytes: number}} deps.caps - 预算。
 * @returns {Promise<{hits: RawHit[], workdir: string, timedOut: boolean}>} 命中与工作目录。
 */
export async function runSearch(deps) {
  const { subprocess, rgPath, workdir, argv, signal, caps } = deps
  if (signal.aborted) {
    throw new CommandError('code_search 在完成前被取消（工具超时或调用方取消）', 'ABORTED')
  }

  let handle
  try {
    handle = subprocess.spawn({
      argv: [rgPath, '--no-config', ...argv],
      cwd: workdir,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: caps.rawOutputMaxBytes },
        stderr: { maxBytes: caps.stderrMaxBytes },
      },
      graceMs: caps.graceMs,
      signal,
    })
  } catch (error) {
    if (signal.aborted) {
      throw new CommandError('code_search 在完成前被取消（工具超时或调用方取消）', 'ABORTED')
    }
    throw new CommandError('code_search 无法启动 ripgrep', 'SEARCH_FAILED', { cause: error })
  }

  let outcome
  try {
    outcome = await handle.done
  } catch (error) {
    throw new CommandError('code_search 的 ripgrep 进程在报告结果前失败', 'SEARCH_FAILED', { cause: error })
  }

  const stdout = handle.collected.stdout?.readFrom(0)
  const stderr = handle.collected.stderr?.readFrom(0)
  if (stdout === undefined || stderr === undefined) {
    throw new CommandError('code_search 的 ripgrep 没有产生可收集的输出流', 'SEARCH_FAILED')
  }
  if (signal.aborted) {
    throw new CommandError('code_search 在完成前被取消（工具超时或调用方取消）', 'ABORTED')
  }
  if (outcome.signal !== null || outcome.exitCode === null) {
    throw new CommandError(`code_search 的 ripgrep 被信号 ${outcome.signal ?? '(未知)'} 终止`, 'SEARCH_FAILED')
  }
  // 0 有命中，1 无命中（成功），其余失败。
  if (outcome.exitCode !== 0 && outcome.exitCode !== 1) {
    throw classifyFailure(outcome.exitCode, stderr.text, stderr.lossy)
  }
  if (outcome.exitCode === 1) {
    return { hits: [], workdir, timedOut: false }
  }
  return { hits: parseHits(completeStdout(stdout, caps.rawOutputMaxBytes)), workdir, timedOut: false }
}
