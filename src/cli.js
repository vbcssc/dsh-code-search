/**
 * 命令行入口：把插件里的同一套搜索逻辑搬到 bash 里跑。
 *
 * 这里不做任何搜索逻辑——命中如何扩展成符号块、如何渲染，全部复用 `src/` 下的
 * 纯函数。本模块只补三样插件里由 DSH 提供的东西：
 *
 *   1. 子进程 seam（`spawn` 与 `resolveExecutable`）
 *   2. 文件读取 seam（`resolve` / `stat` / `readText`）
 *   3. 参数解析与退出码
 *
 * 因此 CLI 与插件不会漂移：`symbols.js` / `aggregate.js` / `render.js` 只有一份。
 *
 * @module dsh-code-search/cli
 */

import { spawn } from 'node:child_process'
import { access, readFile, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { DEFAULTS, parseArgs } from './args.js'
import { CommandError } from './errors.js'
import { executeSearch } from '../index.js'

/** 帮助文本。 */
const HELP = `用法：code-search [选项] <pattern> [path]

把每处命中扩展成包含它的完整函数或类，带真实行号。

选项：
  -g, --glob <glob>        只在匹配的文件里搜（单个 glob，如 "*.ts"）
  -i, --ignore-case        忽略大小写（默认区分）
  -s, --case-sensitive     强制区分大小写
  -F, --fixed-strings      把 pattern 当字面量，而不是正则
      --overview           只列每个文件的符号与行区间，不返回正文
      --rg <path>          ripgrep 可执行文件路径（默认用 PATH 上的 rg）
      --max-block-lines <n>  单个代码块最多显示多少行（默认 ${DEFAULTS.maxBlockLines}）
      --max-blocks <n>       最多显示多少个代码块（默认 ${DEFAULTS.maxBlocks}）
      --context <n>          未落入符号块时命中行上下各取多少行（默认 ${DEFAULTS.contextLines}）
      --timeout <ms>         超时毫秒数（默认 ${DEFAULTS.timeoutMs}）
  -h, --help               显示本帮助

退出码：0 有命中，1 无命中，2 出错。
`

/**
 * 解析命令行参数。
 *
 * 复用 `args.js` 的校验，避免 CLI 与工具对同一组参数的判断不一致。
 *
 * @param {string[]} argv - 不含 `node` 与脚本名的参数。
 * @returns {{help: boolean, pattern?: string, path?: string, include?: string, view?: 'blocks'|'overview',
 *   fixedStrings?: boolean, caseSensitive?: boolean, caps: object, command?: string}} 解析结果。
 * @throws {CommandError} 参数不合法时，码为 `INVALID_ARGS`。
 */
export function parseArgv(argv) {
  const raw = {}
  const caps = {}
  let command
  let help = false
  let include
  const positional = []

  const takeValue = (index, flag) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('-')) {
      throw new CommandError(`选项 ${flag} 需要一个值`, 'INVALID_ARGS')
    }
    return value
  }

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h' || token === '--help') { help = true; continue }
    if (token === '-i' || token === '--ignore-case') { raw.caseSensitive = false; continue }
    if (token === '-s' || token === '--case-sensitive') { raw.caseSensitive = true; continue }
    if (token === '-F' || token === '--fixed-strings') { raw.fixedStrings = true; continue }
    if (token === '--overview') { raw.view = 'overview'; continue }

    if (token === '-g' || token === '--glob') {
      if (include !== undefined) {
        throw new CommandError('只支持一个 --glob；要匹配多种扩展名请用 {a,b} 写法', 'INVALID_ARGS')
      }
      include = takeValue(index, token)
      index += 1
      continue
    }
    if (token === '--rg') {
      command = takeValue(index, token)
      index += 1
      continue
    }
    if (token === '--max-block-lines' || token === '--max-blocks' || token === '--context' || token === '--timeout') {
      const value = Number(takeValue(index, token))
      if (!Number.isInteger(value) || value <= 0) {
        throw new CommandError(`选项 ${token} 需要一个正整数`, 'INVALID_ARGS')
      }
      const key = { '--max-block-lines': 'maxBlockLines', '--max-blocks': 'maxBlocks', '--context': 'contextLines', '--timeout': 'timeoutMs' }[token]
      caps[key] = value
      index += 1
      continue
    }
    if (token === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (token.startsWith('-') && token !== '-') {
      throw new CommandError(`未知选项 ${token}；用 --help 查看用法`, 'INVALID_ARGS')
    }
    positional.push(token)
  }

  if (help) return { help: true, caps }

  const [pattern, path] = positional
  if (pattern === undefined) {
    throw new CommandError('缺少 pattern；用 --help 查看用法', 'INVALID_ARGS')
  }
  if (positional.length > 2) {
    throw new CommandError('参数过多；用法是 code-search [选项] <pattern> [path]', 'INVALID_ARGS')
  }

  const input = parseArgs({
    pattern,
    ...path !== undefined ? { path } : {},
    ...include !== undefined ? { include } : {},
    ...raw.view !== undefined ? { view: raw.view } : {},
    ...raw.fixedStrings !== undefined ? { fixedStrings: raw.fixedStrings } : {},
    ...raw.caseSensitive !== undefined ? { caseSensitive: raw.caseSensitive } : {},
  })

  return {
    help: false,
    ...input,
    ...path !== undefined ? { path } : {},
    caps: { ...DEFAULTS, ...caps },
    ...command !== undefined ? { command } : {},
  }
}

/**
 * 造一个只满足搜索所需接口的子进程 seam。
 *
 * `runSearch` 用到的形状有三处：`spawn` 返回 `{collected, done, terminate}`，
 * `collected.stdout/stderr` 各支持 `readFrom(0)` 并返回 `{text, lossy}`，
 * `resolveExecutable` 把命令名解析成绝对路径。
 *
 * @returns {{spawn: Function, resolveExecutable: Function}} 子进程 seam。
 */
export function createSubprocess() {
  return {
    spawn(spec) {
      const [command, ...args] = spec.argv
      const child = spawn(command, args, {
        cwd: spec.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      const sink = (maxBytes) => {
        const chunks = []
        let bytes = 0
        let lossy = false
        return {
          push(chunk) {
            if (lossy) return
            if (bytes + chunk.length > maxBytes) {
              chunks.push(chunk.subarray(0, Math.max(0, maxBytes - bytes)))
              lossy = true
              return
            }
            chunks.push(chunk)
            bytes += chunk.length
          },
          read() { return { text: Buffer.concat(chunks).toString('utf8'), lossy } },
        }
      }

      const stdoutCap = spec.stdio?.stdout?.maxBytes ?? Number.POSITIVE_INFINITY
      const stderrCap = spec.stdio?.stderr?.maxBytes ?? Number.POSITIVE_INFINITY
      const stdout = sink(stdoutCap)
      const stderr = sink(stderrCap)
      child.stdout.on('data', chunk => stdout.push(chunk))
      child.stderr.on('data', chunk => stderr.push(chunk))

      const abort = () => child.kill()
      spec.signal?.addEventListener('abort', abort, { once: true })

      const done = new Promise((resolveDone, rejectDone) => {
        child.on('error', rejectDone)
        child.on('close', (code, signal) => {
          spec.signal?.removeEventListener('abort', abort)
          resolveDone({ exitCode: code, signal: signal ?? null })
        })
      })

      return {
        collected: {
          stdout: { readFrom: () => stdout.read() },
          stderr: { readFrom: () => stderr.read() },
        },
        done,
        terminate: () => child.kill(),
      }
    },

    async resolveExecutable(command, _env, signal) {
      signal?.throwIfAborted()
      const extensions = process.platform === 'win32'
        ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
        : ['']
      const probe = async (candidate) => {
        await access(candidate)
        return candidate
      }

      const hasSeparator = /[\\/]/.test(command)
      if (isAbsolute(command) || hasSeparator) {
        const absolute = isAbsolute(command) ? command : resolvePath(command)
        const hasExtension = /\.[^\\/]+$/.test(absolute)
        for (const extension of hasExtension ? [''] : extensions) {
          try { return await probe(absolute + extension) } catch { /* 试下一个扩展名 */ }
        }
        throw new Error(`找不到可执行文件：${command}`)
      }

      for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
        for (const extension of extensions) {
          try { return await probe(join(directory, command + extension)) } catch { /* 试下一个 */ }
        }
      }
      throw new Error(`PATH 上找不到 ${command}`)
    },
  }
}

/**
 * 造一个只满足读取所需接口的文件系统 seam。
 *
 * @returns {{resolve: Function, stat: Function, readText: Function}} 文件系统 seam。
 */
export function createFs() {
  return {
    async resolve(displayPath, options) {
      return isAbsolute(displayPath) ? displayPath : resolvePath(options?.cwd ?? process.cwd(), displayPath)
    },
    async stat(target, signal) {
      signal?.throwIfAborted()
      try {
        const info = await stat(target)
        return { size: info.size, isFile: info.isFile() }
      } catch {
        // 不存在、无权限：调用方据此退回"只给命中位置"。
        return undefined
      }
    },
    async readText(target, signal) {
      signal?.throwIfAborted()
      return readFile(target, 'utf8')
    },
  }
}

/**
 * 跑一次搜索，返回退出码与要写出的文本。
 *
 * 不直接写 stdout/stderr，便于测试断言。
 *
 * @param {string[]} argv - 不含 `node` 与脚本名的参数。
 * @param {{cwd?: string}} [options] - 运行环境。
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string}>} 结果。
 */
export async function runCli(argv, options = {}) {
  let parsed
  try {
    parsed = parseArgv(argv)
  } catch (error) {
    return { exitCode: 2, stdout: '', stderr: `${error.message}\n` }
  }
  if (parsed.help) return { exitCode: 0, stdout: HELP, stderr: '' }

  const { caps, command, ...input } = parsed
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), caps.timeoutMs)
  // 超时不应让进程在结束时还挂着定时器。
  timer.unref?.()

  try {
    const result = await executeSearch({
      ctx: { subprocess: createSubprocess(), fs: createFs(), workingDirectory: undefined },
      // agent 缺省 ⇒ executeSearch 用 process.cwd()；CLI 的 cwd 就是搜索根。
      exec: { signal: controller.signal, agent: undefined },
      input,
      caps,
      command: command ?? 'rg',
    })
    if (result.totalHits === 0) {
      // 无命中走 stderr：stdout 留给真正的结果，便于管道消费。
      return { exitCode: 1, stdout: '', stderr: '没有匹配结果。\n' }
    }
    return { exitCode: 0, stdout: result.text.endsWith('\n') ? result.text : `${result.text}\n`, stderr: '' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, stdout: '', stderr: `${message}\n` }
  } finally {
    clearTimeout(timer)
  }
}
