/**
 * dsh-code-search —— 以**符号块**为单位返回的代码搜索工具。
 *
 * 解决的问题：harness 自带的 `grep` 返回单位是「行」，模型看到一个命中行时得不到
 * 它所在的函数/类，也看不到同函数里的其余命中，于是退化成 `sed -n '100,160p'`
 * 手工抓整段、或反复 `grep -A5 -B5` 试探——每次调用只换来一小块，还常拼错位置。
 *
 * 本插件的返回单位是「块」：命中行向上归到最近的声明头，向下数到配对闭括号，一个
 * 函数里的多处命中合成一个块，整块代码带真实行号返回。两档视野：
 * - `view: 'blocks'`（默认）：完整代码块，可直接据此修改。
 * - `view: 'overview'`：只给命中文件的结构地图（符号 + 行范围），用于先看清全貌
 *   再决定读哪一块。
 *
 * 不修改 deepseek-harness 任何源码，通过 profile 的 bundle patch 挂载。
 *
 * @module dsh-code-search
 */

import { validateConfig } from './src/args.js'
import { parseArgs } from './src/args.js'
import { blocksForFile, groupByFile, overviewOfFile } from './src/aggregate.js'
import { CommandError } from './src/errors.js'
import { buildSearchArgv, runSearch } from './src/ripgrep.js'
import { renderBlocks, renderOverview } from './src/render.js'
import { DEFAULTS } from './src/args.js'

/** Cordis 插件名。 */
export const name = 'code-search'

/**
 * 依赖的服务。
 *
 * `workingDirectory` 解析会话工作目录，`fs` 读取命中文件以扩展成块——两者都是
 * 硬依赖：缺了它们工具无法给出块视野。
 *
 * 声明必须与实际用法一致：漏声明时 `ctx.<name>` 会在**调用期**抛
 * `cannot get property "<name>" without inject`，而不是加载期报错，因此注册测试
 * 发现不了，只有真实会话里调用一次才暴露。
 */
export const inject = ['tools', 'systemPrompt', 'subprocess', 'workingDirectory', 'fs']

/** 本插件的 system prompt 段顺序。 */
const SECTION_ORDER = 1502

/**
 * system prompt 段：默认关闭。
 *
 * 全部用法信息已经放进 {@link TOOL_DESCRIPTION}——工具定义在每次请求里都随 schema
 * 发送，模型每次都能看到，而 section 是另开一段复述同样的事。同一条事实只写一处，
 * 模型不会读到两份可能漂移的说明。
 *
 * 保留这个开关是为了让部署可以选择"重描述 + 轻 section"或反过来；默认不再需要。
 */
const SECTION_TEXT = [
  '需要读懂代码、而不只是定位位置时，优先用 `code_search`，而不是 shell 的 `grep`/`rg`/`sed`。',
  '`code_search` 返回完整的函数或类体，而不是孤立的命中行：每个命中都会扩展成包含它的那个声明，同一个函数里的多个命中合成一块返回。',
  '代码带真实行号返回，可以直接照着 `edit`；块被截断时再用 `read` 读更窄的行区间。',
  '还不确定行为在哪个文件里时，先用 `view: "overview"`：它只列出每个命中文件的符号与行号区间，不返回函数体。',
  '只想要一份位置清单、不要别的内容时，才用普通的 `grep`。',
].join('\n')

/**
 * 解析结果的缓存：子进程 seam → (命令 → 绝对路径)。
 *
 * 按 seam 实例分桶而不是全局按命令名：同一进程里可能并存多个子进程 provider
 * （本地、SSH、远端），各自的可执行文件布局不同，共享缓存会把 A 的解析结果
 * 冒充成 B 的。用 WeakMap 让 seam 被回收时缓存一并消失。
 *
 * 解析失败不缓存：首次调用时机器上可能还没装 rg，装好之后应当立刻可用，
 * 而不是要求重启整个 session。
 */
const resolvedBinaries = new WeakMap()

/**
 * Windows 上绝对路径缺扩展名时补出候选。
 *
 * 用户在配置文件里写 `C:/tools/ripgrep/rg` 是最自然的写法，但子进程 seam 对绝对
 * 路径**不做 PATHEXT 展开**——`C:/tools/rg` 会被判成"不是可执行文件"而失败，只有
 * 写成 `rg.exe` 才行。这个补全就在这里做，让两种写法都能用。
 *
 * 同时覆盖 `.cmd`/`.bat` 之外的常见形态：Windows 上 npm 全局安装的 shim 是 `.cmd`，
 * 无 shell 的子进程层 spawn 不了，所以这里**只补真正的可执行扩展名**，`.cmd` 补了
 * 反而会让用户以为能用。
 *
 * @param {string} command - 配置的命令。
 * @returns {string[]} 依次尝试的候选命令。
 */
export function executableCandidates(command) {
  if (process.platform !== 'win32') return [command]
  const isAbsolutePath = /^[A-Za-z]:[\\/]/.test(command) || command.startsWith('\\\\')
  if (!isAbsolutePath) return [command]
  // 已有扩展名就按原样用。
  if (/\.[^\\/]+$/.test(command)) return [command]
  return [command, `${command}.exe`, `${command}.com`]
}

/**
 * 解析 rg 路径。
 *
 * 解析成功后缓存；失败不缓存——首次调用时机器上可能还没装 rg，装好之后应当立刻
 * 可用，而不是要求重启整个 session。
 *
 * @param {object} ctx - 插件 context。
 * @param {string} command - 配置的命令名或绝对路径。
 * @param {AbortSignal} signal - 取消信号。
 * @returns {Promise<string>} 可执行文件绝对路径。
 * @throws {CommandError} `NO_RIPGREP` 时。
 */
export async function resolveBinary(ctx, command, signal) {
  const seam = ctx.subprocess
  let bucket = resolvedBinaries.get(seam)
  if (bucket === undefined) {
    bucket = new Map()
    resolvedBinaries.set(seam, bucket)
  }
  const cached = bucket.get(command)
  if (cached !== undefined) return cached

  const candidates = executableCandidates(command)
  const failures = []
  for (const candidate of candidates) {
    try {
      const path = await seam.resolveExecutable(candidate, undefined, signal)
      bucket.set(command, path)
      return path
    } catch (error) {
      failures.push({ candidate, error })
    }
  }

  const last = failures[failures.length - 1]
  const attempted = candidates.length > 1 ? `（已尝试 ${candidates.join('、')}）` : ''
  throw new CommandError(
    `code_search 找不到 ripgrep 可执行文件 "${command}"${attempted}；请把 code-search 配置里的 `
      + '`command` 设为 rg 可执行文件的绝对路径（例如 "/usr/bin/rg" 或 '
      + '"C:/tools/ripgrep/rg.exe"），或者把 ripgrep 装进 PATH',
    'NO_RIPGREP',
    last?.error !== undefined ? { cause: last.error } : undefined,
  )
}

/**
 * 读一个文件的行，供块扩展使用。
 *
 * 读失败或超限时返回 `undefined` 而不抛错：命中位置本身仍然有效，退化成"只报位置"
 * 比让整次搜索失败有用得多。
 *
 * @param {object} fs - `ctx.fs`。
 * @param {string} displayPath - 展示用路径（已相对化）。
 * @param {string} workdir - 会话工作目录。
 * @param {AbortSignal} signal - 取消信号。
 * @param {number} maxBytes - 单文件读取上限。
 * @returns {Promise<string[]|undefined>} 行数组，或不可读时的 undefined。
 */
async function readFileLines(fs, displayPath, workdir, signal, maxBytes) {
  try {
    const target = await fs.resolve(displayPath, { cwd: workdir, signal })
    const info = await fs.stat(target, signal)
    if (info === undefined || info.size > maxBytes) return undefined
    const text = await fs.readText(target, signal)
    return text.split(/\r?\n/)
  } catch {
    // 二进制、权限、竞态：块扩展失败不该让搜索失败。
    return undefined
  }
}

/**
 * 把 rg 输出的路径归一成展示路径。
 *
 * 绝对路径落在工作目录内时转相对，其余原样。展示与后续 `read` 的一致性依赖
 * "工作目录即工作区根"这个部署前提（与 harness 自带搜索工具相同）。
 *
 * @param {string} path - rg 输出的路径。
 * @param {string} workdir - 解析出的工作目录。
 * @returns {string} 展示路径。
 */
function toDisplayPath(path, workdir) {
  const isAbsolute = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('/') || path.startsWith('\\\\')
  if (!isAbsolute) return path.replace(/\\/g, '/')
  const normalizedWorkdir = workdir.replace(/\\/g, '/').replace(/\/$/, '')
  const normalizedPath = path.replace(/\\/g, '/')
  if (normalizedPath === normalizedWorkdir) return '.'
  const prefix = `${normalizedWorkdir}/`
  if (!normalizedPath.startsWith(prefix)) return normalizedPath
  return normalizedPath.slice(prefix.length)
}

/**
 * 执行一次搜索并产出模型侧文本与结构化值。
 *
 * @param {object} deps - 执行依赖。
 * @returns {Promise<{text: string, files: Array<object>, totalHits: number, totalFiles: number, shownFiles: number, truncated: boolean}>} 结果。
 */
export async function executeSearch(deps) {
  const { ctx, exec, input, caps, command } = deps
  const signal = exec.signal

  const workdir = exec.agent === undefined
    ? process.cwd()
    : await ctx.workingDirectory.ensure(exec.agent, signal)

  if (input.view === 'overview') {
    return executeOverview({ ctx, exec, input, caps, command, workdir, signal })
  }
  return executeBlocks({ ctx, exec, input, caps, command, workdir, signal })
}

/**
 * `view: 'overview'`：按文件列结构，不给正文。
 *
 * 搜索仍走 rg，只是每文件只取一个命中行来确认"这个文件确实相关"，然后就地做
 * 结构扫描。这样概览结果的体积与文件数成正比，而不是与命中数成正比。
 */
async function executeOverview(context) {
  const { ctx, exec, input, caps, command, workdir, signal } = context
  const rgPath = await resolveBinary(ctx, command, signal)
  const run = await runSearch({
    subprocess: ctx.subprocess,
    rgPath,
    workdir,
    argv: buildSearchArgv({ ...input, ...input.path !== undefined ? { path: input.path } : {} }),
    signal,
    caps,
  })

  const group = groupByFile(run.hits.map(hit => ({ ...hit, path: toDisplayPath(hit.path, run.workdir) })))
  const files = []
  let truncated = false
  for (const [path, hitLines] of group) {
    if (files.length >= caps.maxFiles) { truncated = true; break }
    const lines = await readFileLines(ctx.fs, path, run.workdir, signal, caps.maxFileBytes ?? 4 * 1024 * 1024)
    // 把命中行交给概览：符号表围绕命中位置取，而不是从文件头列。
    const symbols = overviewOfFile({ path, lines, hitLines, options: { maxSymbols: caps.maxSymbolsPerFile } })
    // 无符号文件（文档、配置、符号识别失败的代码）没有符号可列，改列命中行原文，
    // 否则模型只知道"这里有命中"，不知道命中什么，还得再调一次 blocks。
    const hits = lines === undefined
      ? []
      : hitLines.map(line => ({ line, text: lines[line - 1] ?? '' }))
    files.push({ path, symbols, hitCount: hitLines.length, hits })
  }
  return {
    text: renderOverview(files, { maxSymbolsPerFile: caps.maxSymbolsPerFile }),
    files,
    totalHits: run.hits.length,
    totalFiles: group.size,
    shownFiles: files.length,
    truncated,
  }
}

/**
 * `view: 'blocks'`：把命中扩展成完整符号块。
 */
async function executeBlocks(context) {
  const { ctx, exec, input, caps, command, workdir, signal } = context
  const rgPath = await resolveBinary(ctx, command, signal)
  const run = await runSearch({
    subprocess: ctx.subprocess,
    rgPath,
    workdir,
    argv: buildSearchArgv(input),
    signal,
    caps,
  })

  const normalized = run.hits.map(hit => ({ ...hit, path: toDisplayPath(hit.path, run.workdir) }))
  const group = groupByFile(normalized)
  // 调用方可以按次放宽单块行数：读一个超大类时要的是全文，而不是配置里的默认上限。
  const maxBlockLines = input.maxBlockLines ?? caps.maxBlockLines

  const blocks = []
  let truncated = false
  let shownFiles = 0

  for (const [path, hitLines] of group) {
    if (blocks.length >= caps.maxBlocks || shownFiles >= caps.maxFiles) { truncated = true; break }
    const lines = await readFileLines(ctx.fs, path, run.workdir, signal, caps.maxFileBytes ?? 4 * 1024 * 1024)
    const fileBlocks = blocksForFile({
      path,
      lines,
      hitLines,
      contextLines: caps.contextLines,
      maxBlockLines,
    })
    for (const block of fileBlocks) {
      if (blocks.length >= caps.maxBlocks) { truncated = true; break }
      blocks.push(block)
    }
    shownFiles += 1
    if (truncated) break
  }

  return {
    text: renderBlocks({
      blocks,
      totalHits: run.hits.length,
      totalFiles: group.size,
      shownFiles,
      truncated,
    }),
    blocks,
    totalHits: run.hits.length,
    totalFiles: group.size,
    shownFiles,
    truncated,
  }
}

/**
 * 工具描述。
 *
 * 按 Claude Code 的写法：先说这个工具是什么，再说何时用它、何时不该用，最后给用法
 * 要点。模型每次都随 schema 读到它，所以这里必须自足——不再依赖另开一段 system
 * prompt 补充同样的信息。
 *
 * 逐条对齐英文原文，不要按语感改写或精简。`dsh-tool-trigger-tester` 对同一份插件跑
 * 重复 A/B（每用例 3 次）实测：漏掉 "not just locate it" 会让「找一下…是怎么校验的」
 * 与「搞清楚…在哪些类里」退回 0/3；漏掉「读完整实现」会让「想看完整实现」退回 0/3。
 * 判据是命中率，不是单次运行的布尔值。
 *
 * `dsh-claude` / `dsh-claude-preset` 会在 `agent.ctx` 里覆盖这份文本，它们的用法段
 * 比这里多一条「工具与 `code-search` 命令可互换」——那条是为 `bash` 描述里「搜代码
 * 必须用 `code-search`」配套的，属有意增量。比对两边时别把那条当成漂移。
 */
const TOOL_DESCRIPTION = [
  '读懂代码的首选工具：给它一个符号名、关键字或正则，它把每处命中所在的**完整代码结构**整个返回 —— 包含它的那个函数、方法或类，带真实行号 —— 而不是孤立的命中行。',
  '',
  '什么时候用它（而不是先 `read` 大段文件、或先 `grep` 再 `read`）：',
  '- 分析一个插件、模块或仓库**它是怎么工作的**时，第一步就用它。一次调用拿到整个函数体，比 `read` 从上往下翻快得多，也不会漏掉函数中间那段。',
  '- 想知道「某个东西在哪、长什么样」时用它。即使请求说的是「找一下」「定位」「看看在哪」，只要拿到结果后还要读代码才能回答，就在这里搜一次。',
  '- 想读某个行为、某条链路的**完整实现**时用它：它返回整个声明，不用再从命中行往前后各翻一段。',
  '- 探索陌生代码库时，先用 `view: "overview"` 列出每个命中文件的符号与行号区间（不返回函数体），据此决定读哪一块，再用默认的 `blocks` 视图拿正文。',
  '- 同一个函数里的多处命中会合并成一个代码块，只出现一次。',
  '',
  '什么时候不用：',
  '- 只要一份**位置清单**、不需要看内容时，用普通的 `grep`，它更紧凑。',
  '- 要**通读整个文件**（如配置文件、文档、几十行的短文件）时，直接 `read` 更合适。',
  '- 不要用 shell 的 `grep` / `rg` / `sed` 手工截取行区间：那会丢掉符号边界，还常常拼错位置。',
  '',
  '用法：',
  '- `pattern` 是 ripgrep 正则；要搜字面字符串就设 `fixedStrings: true`。',
  '- 用 `path` 缩小范围（默认会话工作目录），用 `include` 限定文件类型。',
  '- 返回的代码带真实行号，可以直接照着 `edit`；代码块被截断时，会标注「省略第 a-b 行」并列出省掉的符号名，再按它给出的区间 `read` 读更窄的一段。',
  '- 输出里的行号是文件真实行号，可以直接用于 `read` 的 `offset` 或 `edit`。',
].join('\n')

/** 参数 JSON Schema。外部插件不能 import `@deepseek-ai/dsh-tools`，直接交编译后的 schema。 */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['pattern'],
  properties: {
    pattern: {
      type: 'string',
      description: '要搜索的正则表达式（ripgrep 语法）。要按字面字符串搜就设 fixedStrings。',
    },
    path: {
      type: 'string',
      description: '要搜索的文件或目录。默认是会话工作目录；相对路径按它解析。',
    },
    include: {
      type: 'string',
      description: '单个 glob，限定要搜哪些文件，例如 "*.ts" 或 "*.{js,jsx}"。不是列表；不支持否定模式。',
    },
    view: {
      type: 'string',
      enum: ['blocks', 'overview'],
      description: 'blocks（默认）返回完整代码体；overview 只返回每个命中文件的符号表。',
    },
    fixedStrings: {
      type: 'boolean',
      description: '把 pattern 当作字面字符串，而不是正则表达式。',
    },
    caseSensitive: {
      type: 'boolean',
      description: '省略则区分大小写（ripgrep 默认）。设 false 忽略大小写，设 true 强制区分。'
        + '当小写 pattern 需要匹配 CamelCase 标识符时用它。',
    },
    maxBlockLines: {
      type: 'integer',
      description: '单个代码块正文的行数上限，默认 400。超过才截断：保留声明头与命中附近，'
        + '中间插入「省略第 a-b 行」并列出省掉的符号名。要拿一个超大类或长函数的全部内容时调大它。',
    },
  },
}

/** 输出 schema：块视图的结构化值。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'totalHits', 'totalFiles', 'shownFiles', 'truncated'],
  properties: {
    text: { type: 'string' },
    totalHits: { type: 'integer' },
    totalFiles: { type: 'integer' },
    shownFiles: { type: 'integer' },
    truncated: { type: 'boolean' },
    blocks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          symbol: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          kind: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
          hitLines: { type: 'array', items: { type: 'integer' } },
        },
      },
    },
  },
}

/**
 * `Config` 的 cordis 校验器。
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-code-search',
    /**
     * @param {unknown} raw - cordis.yml 的 `config`。
     * @returns {{value: object}|{issues: Array<{message: string}>}} 校验结果。
     */
    validate(raw) {
      const result = validateConfig(raw)
      return result.ok ? { value: result.value } : { issues: result.issues }
    },
  },
}

/**
 * 插件主体。
 *
 * @param {object} ctx - cordis context。
 * @param {object} config - 已校验配置。
 */
export function apply(ctx, config = {}) {
  const caps = { ...DEFAULTS, ...config }
  const command = config.command ?? 'rg'
  // 默认不再注入 section：用法已经在工具描述里说全，模型每次请求都能读到它。
  const wantsSection = config.systemPromptSection === true

  if (wantsSection) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool:code_search',
      order: SECTION_ORDER,
      text: ({ scope }) => (ctx.tools.get('code_search', scope) === undefined ? '' : SECTION_TEXT),
    }), 'code-search: system prompt section')
  }

  const tool = {
    name: 'code_search',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    timeoutMs: caps.timeoutMs,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => ({
        kind: 'search',
        totalHits: value.totalHits,
        totalFiles: value.totalFiles,
        shownFiles: value.shownFiles,
        truncated: value.truncated,
        blocks: (value.blocks ?? []).map(block => ({
          path: block.path,
          symbol: block.symbol ?? null,
          startLine: block.startLine,
          endLine: block.endLine,
          hits: block.hitLines.length,
        })),
      }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = parseArgs(args, caps)
      const result = await executeSearch({ ctx, exec, input, caps, command })
      return {
        text: result.text,
        totalHits: result.totalHits,
        totalFiles: result.totalFiles,
        shownFiles: result.shownFiles,
        truncated: result.truncated,
        ...result.blocks !== undefined ? {
          blocks: result.blocks.map(block => ({
            path: block.path,
            symbol: block.symbol ?? null,
            kind: block.kind ?? null,
            startLine: block.startLine,
            endLine: block.endLine,
            hitLines: block.hitLines,
          })),
        } : {},
      }
    },
  }

  ctx.effect(() => ctx.tools.register(tool), 'code-search: code_search tool')
}
