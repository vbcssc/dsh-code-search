/**
 * 命中聚合：把逐行命中变成"以符号块为单位"的视野。
 *
 * 这是本插件与 `grep` 的分水岭。`grep` 的返回单位是**行**，所以同一函数里命中 5 处
 * 会占 5 条互不相干的记录，模型仍不知道它们共处一个函数；而命中在文件头、类定义、
 * 注释里的那些行，光看自己什么都不说明。
 *
 * 这里把返回单位换成**块**：
 * - 同属一个符号的多处命中合并进同一个块，只出现一次；
 * - 块内含完整函数体，命中行被标记出来，模型不必再 `read`；
 * - 找不到符号的命中（顶层代码、配置、Markdown）退回"上下文窗口"，仍然带前后文，
 *   而不是孤零零一行。
 *
 * @module dsh-code-search/aggregate
 */

import { declarationOf, enclosingBlock, extensionOf, languageFamily, languageOf, outline } from './symbols.js'

/**
 * 一行读进内存的上限。
 *
 * 单个文件超过这个体量时，命中行所在块的内容质量会下降（切片仍是精确的，只是不做
 * 全文符号扫描）。这个阈值只用来决定"要不要为了块扩展去读文件"，不限制搜索结果。
 */
export const MAX_FILE_BYTES_FOR_BLOCKS = 4 * 1024 * 1024

/**
 * 按文件归并命中，保持首次出现的顺序。
 *
 * @param {Array<{path: string, lineNumber: number, line: string}>} hits - ripgrep 命中。
 * @returns {Map<string, number[]>} 路径 → 升序去重的行号列表。
 */
export function groupByFile(hits) {
  const byFile = new Map()
  for (const hit of hits) {
    const lines = byFile.get(hit.path)
    if (lines === undefined) byFile.set(hit.path, [hit.lineNumber])
    else if (!lines.includes(hit.lineNumber)) lines.push(hit.lineNumber)
  }
  for (const lines of byFile.values()) lines.sort((a, b) => a - b)
  return byFile
}

/**
 * 从一段命中行里取出用于展示的代表性文本。
 *
 * 同一块里可能命中多处，取第一处即可：块的正文已经完整，代表行只是给模型一个
 * "为什么这块出现在结果里"的锚点。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number[]} hitLines - 该块内的命中行号（1 基，升序）。
 * @returns {string} 代表行文本，裁剪到合理长度。
 */
function representativeLine(lines, hitLines) {
  const first = hitLines[0]
  const text = lines[first - 1] ?? ''
  const trimmed = text.trim()
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed
}

/**
 * 为一个文件的命中构造块列表。
 *
 * @param {object} input - 构造输入。
 * @param {string} input.path - 显示用路径。
 * @param {string[]} input.lines - 文件全部行；文件读不到或过大时为 undefined。
 * @param {number[]} input.hitLines - 命中行号（1 基，升序）。
 * @param {number} input.contextLines - 无符号时上下各取多少行。
 * @param {number} input.maxBlockLines - 单个块正文的行数上限，超出则围绕命中行裁剪。
 * @returns {Array<object>} 块列表。
 */
export function blocksForFile(input) {
  const { path, lines, hitLines, contextLines, maxBlockLines } = input
  const extension = extensionOf(path)
  const family = languageFamily(extension)
  const language = languageOf(extension)

  // 文件读不到（二进制、权限、超限）：退回"只有命中行"的最窄视野，并说明原因。
  if (lines === undefined) {
    return [{
      path,
      symbol: null,
      kind: null,
      matchedBy: 'unavailable',
      startLine: hitLines[0],
      endLine: hitLines[hitLines.length - 1],
      hitLines: [...hitLines],
      lead: representativeLine([], hitLines),
      body: '',
      note: '文件内容不可读；只给出命中位置',
    }]
  }

  // 合并落在同一个块里的命中：块用 (start,end) 标识，同一区间只收一块。
  const blocks = []
  const claimed = new Map()

  for (const hitLine of hitLines) {
    const index = hitLine - 1
    // 非代码文件（.patch/.md/.json/.yml…）不做符号探测：里面的 `+ foo() {`、`key: value`
    // 会骗过启发式，产出"看着像函数却不是"的块。这类文件退回上下文窗口更有用。
    const enclosing = family === 'unknown' ? null : enclosingBlock(lines, index, family, { language })
    if (enclosing === null) continue

    const key = `${enclosing.startIndex}:${enclosing.endIndex}`
    const existing = claimed.get(key)
    if (existing !== undefined) {
      existing.hitLines.push(hitLine)
      continue
    }
    const block = {
      path,
      symbol: enclosing.symbol,
      kind: enclosing.kind,
      matchedBy: enclosing.matchedBy,
      startLine: enclosing.startIndex + 1,
      endLine: enclosing.endIndex + 1,
      hitLines: [hitLine],
      lead: '',
      body: '',
      note: '',
    }
    claimed.set(key, block)
    blocks.push(block)
  }

  // 没有归到任何符号的命中：以完整语句为锚，再向上下各扩 contextLines 行。
  //
  // 两层目的分开：语句边界（statementRange）保证跨行 import、多行对象字面量不被
  // 窗口切半；扩展的行让模型看清这一行前后接了什么。只做前者会只剩一行、看不出
  // 上下文；只做后者会把语句切开。
  const covered = new Set()
  for (const block of blocks) {
    for (const line of block.hitLines) covered.add(line)
  }
  const orphans = hitLines.filter(line => !covered.has(line))

  const anchors = orphans.map(line => {
    const span = statementRange(lines, line - 1)
    return {
      start: span === null ? line : span.startIndex + 1,
      end: span === null ? line : span.endIndex + 1,
      exact: span !== null,
      hitLine: line,
    }
  })

  const grown = anchors.map(anchor => ({
    start: Math.max(1, anchor.start - contextLines),
    end: Math.min(lines.length, anchor.end + contextLines),
    // 只有"每条锚都精确到语句"时，合并后的块才敢说边界来自语句识别。
    exact: anchor.exact,
    hitLines: [anchor.hitLine],
  }))
  grown.sort((a, b) => a.start - b.start)

  // 相邻或重叠的窗口连成一片，避免同一个函数体被切成几段重复输出。
  const merged = []
  for (const window of grown) {
    const last = merged[merged.length - 1]
    if (last !== undefined && window.start <= last.end + 1) {
      last.end = Math.max(last.end, window.end)
      last.hitLines.push(...window.hitLines)
      last.exact = last.exact && window.exact
    } else {
      merged.push({ ...window, hitLines: [...window.hitLines] })
    }
  }

  for (const range of merged) {
    blocks.push({
      path,
      symbol: null,
      kind: null,
      matchedBy: range.exact ? 'statement' : 'context',
      startLine: range.start,
      endLine: range.end,
      hitLines: range.hitLines.sort((a, b) => a - b),
      lead: '',
      body: '',
      note: '',
    })
  }

  blocks.sort((a, b) => a.startLine - b.startLine)

  // 一个类的命中也可能命中它的某个方法名，于是 `SessionStore` 与 `prepare` 都成块、
  // 区间重叠，同一段代码输出两次。外层块已经包含内层（内层顶多出现在外层的省略
  // 区间里），因此只保留外部块，并把被吸收的命中并入它的 hitLines。
  const absorbedBy = (outer, inner) => outer !== inner
    && outer.startLine <= inner.startLine
    && outer.endLine >= inner.endLine
    // 严格包含：恰好相同的两块互不吞并。
    && (outer.startLine < inner.startLine || outer.endLine > inner.endLine)

  const result = []
  for (const block of blocks) {
    if (block.matchedBy === 'unavailable') { result.push(block); continue }
    if (blocks.some(other => absorbedBy(other, block))) continue
    const inners = blocks.filter(inner => absorbedBy(block, inner))
    const hitLines = [...new Set([...block.hitLines, ...inners.flatMap(inner => inner.hitLines)])]
      .sort((a, b) => a - b)
    const clipped = clipBlock(lines, block.startLine, block.endLine, hitLines, maxBlockLines, language)
    result.push({
      ...block,
      hitLines,
      lead: representativeLine(lines, hitLines),
      body: clipped.body,
      ...clipped.truncated
        ? { note: `该块共 ${clipped.totalLines} 行，此处只显示命中附近的 ${clipped.shownLines} 行` }
        : {},
    })
  }
  return result
}

/**
 * 命中行所在的完整语句范围（0 基，闭区间）。
 *
 * 无符号命中（import、常量赋值、对象属性、测试回调里的一行）与其给上下各 6 行
 * 的窗口，不如原样返回那条语句——模型要的就是这一行，多给的十行是噪音。
 *
 * 只认**单行完整**的语句：括号与引号在行内平衡，且不以续行符号结尾。跨行语句
 * （花括号 import、多行对象字面量、折行参数表）一律返回 null，由调用方退回上下文
 * 窗口：把一条跨行语句切一半，比多给几行上下文更糟。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number} index - 0 基命中行下标。
 * @returns {{startIndex: number, endIndex: number}|null} 语句范围；不确定时为 null。
 */
export function statementRange(lines, index) {
  const line = lines[index]
  if (line === undefined) return null
  const trimmed = line.trim()
  if (trimmed.length === 0) return null
  // 注释行本身不成语句。
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return null
  // 括号或引号没有在这一行闭合：语句跨行。
  if (!isBalanced(trimmed)) return null
  // 以续行符号结尾：语句还没写完（`,`、运算符、`(`、`{`、`\`）。
  // 分号与普通结尾不算。逗号结尾在对象字面量里是完整的属性，但无法与
  // 跨行参数表区分，按"不确定"处理。
  if (/[,([{\\+*/=&|?:.]$/.test(trimmed)) return null
  return { startIndex: index, endIndex: index }
}

/**
 * 一行里的括号、方括号、花括号与引号是否都成对闭合。
 *
 * 只做单行判断，因此字符串跨行（模板字面量）会被判成不平衡——那正是"不确定"
 * 该走的路径。
 *
 * @param {string} text - 单行文本。
 * @returns {boolean} 是否平衡。
 */
function isBalanced(text) {
  let round = 0
  let square = 0
  let curly = 0
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    if (quote !== '') {
      if (c === '\\') { i += 1; continue }
      if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(') round += 1
    else if (c === ')') round -= 1
    else if (c === '[') square += 1
    else if (c === ']') square -= 1
    else if (c === '{') curly += 1
    else if (c === '}') curly -= 1
    if (round < 0 || square < 0 || curly < 0) return false
  }
  return quote === '' && round === 0 && square === 0 && curly === 0
}

/**
 * 把若干孤立行号合并成连续窗口，避免相邻命中产生一堆碎片窗口。
 *
 * @param {number[]} hitLines - 升序命中行号。
 * @param {number} contextLines - 上下各取多少行。
 * @param {number} totalLines - 文件总行数。
 * @returns {Array<{start: number, end: number}>} 合并后的窗口（1 基，闭区间）。
 */
export function mergeWindows(hitLines, contextLines, totalLines) {
  const ranges = []
  for (const line of hitLines) {
    const start = Math.max(1, line - contextLines)
    const end = Math.min(totalLines, line + contextLines)
    const last = ranges[ranges.length - 1]
    // 相邻或重叠的窗口合并，中间的空行不值得单独成段。
    if (last !== undefined && start <= last.end + 1) last.end = Math.max(last.end, end)
    else ranges.push({ start, end })
  }
  return ranges
}

/**
 * 围绕命中行裁剪过大的块。
 *
 * 一个 5000 行的类定义里命中一行时，把整个类都塞给模型没有意义。策略是保留声明头
 * 起的若干行（结构与签名信息在这里）加上命中行附近的一段，中间用省略标注断开——
 * 模型知道被省了什么，需要时能自己用 `read` 补齐。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number} startLine - 块起始行（1 基）。
 * @param {number} endLine - 块结束行（1 基）。
 * @param {number[]} hitLines - 块内命中行号。
 * @param {number} maxBlockLines - 允许的最大行数。
 * @returns {{body: string, truncated: boolean, totalLines: number, shownLines: number, startLine: number, endLine: number}} 裁剪结果。
 */
export function clipBlock(lines, startLine, endLine, hitLines, maxBlockLines, language = null) {
  const totalLines = endLine - startLine + 1
  if (totalLines <= maxBlockLines) {
    return {
      body: lines.slice(startLine - 1, endLine).join('\n'),
      truncated: false,
      totalLines,
      shownLines: totalLines,
      startLine,
      endLine,
    }
  }

  // 头部保留声明与签名，尾部围绕第一处命中。两边加起来不超预算。
  const headLines = Math.min(Math.max(1, Math.floor(maxBlockLines * 0.4)), totalLines)
  const tailBudget = Math.max(1, maxBlockLines - headLines)
  const firstHit = hitLines.find(line => line >= startLine) ?? startLine
  const tailStart = Math.max(startLine + headLines, firstHit - Math.floor(tailBudget / 2))
  const tailEnd = Math.min(endLine, tailStart + tailBudget - 1)

  const parts = []
  parts.push(lines.slice(startLine - 1, startLine - 1 + headLines).join('\n'))
  const omittedStart = startLine + headLines
  const omittedEnd = tailStart - 1
  if (omittedEnd >= omittedStart) {
    parts.push(omittedMarker(lines, omittedStart, omittedEnd, language))
  }
  parts.push(lines.slice(tailStart - 1, tailEnd).join('\n'))
  const after = endLine - tailEnd
  if (after > 0) parts.push(omittedMarker(lines, tailEnd + 1, endLine, language))

  return {
    body: parts.join('\n'),
    truncated: true,
    totalLines,
    shownLines: headLines + (tailEnd - tailStart + 1),
    startLine,
    endLine,
  }
}

/**
 * 省略处的标注：不只报行数，还报**省掉的是什么符号**并给出补全方式。
 *
 * 只说「… 437 lines omitted …」的话，模型知道缺了东西却不知道缺的是哪个方法，只能
 * 盲目 `read` 猜区间。把落在省略区间内的符号名列出来，它就能直接判断"我要的那个
 * 方法在不在这段里"。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number} from - 省略区间起始行（1 基）。
 * @param {number} to - 省略区间结束行（1 基）。
 * @returns {string} 标注文本。
 */
function omittedMarker(lines, from, to, language = null) {
  const count = to - from + 1
  const head = `… 省略第 ${from}-${to} 行，共 ${count} 行`
  const names = []
  for (let index = from - 1; index < to && index < lines.length; index += 1) {
    const decl = declarationOf(lines[index], language)
    if (decl !== null) names.push(decl.symbol)
    if (names.length >= 8) break
  }
  if (names.length === 0) return `${head} …`
  const more = names.length >= 8 ? ' 等' : ''
  return `${head}：${names.join('、')}${more}；要查看请 read ${from}-${to}`
}

/**
 * 为一个文件构造结构概览（`overview` 视图）。
 *
 * 以命中行为中心，而不是从文件头开始列。一个 10949 行的生成文件命中在第 10253 行时，
 * 从文件头列 60 个符号全是噪音——模型本来只想看这一处附近有什么。所以这里按"离命中
 * 最近"排序，再取前 `maxSymbols` 个，最后按行号还原成阅读顺序。
 *
 * 包含命中行自身所在的符号（`containsHit`），调用方据此判断"命中就在这个符号里"。
 *
 * @param {object} input - 输入。
 * @param {string} input.path - 显示用路径。
 * @param {string[]} input.lines - 文件全部行。
 * @param {number[]} [input.hitLines] - 该文件的命中行号（1 基）；省略时退回整文件概览。
 * @param {{maxSymbols?: number}} [input.options] - 符号上限。
 * @returns {Array<{symbol: string, kind: string, startLine: number, endLine: number, containsHit: boolean}>} 符号列表，按行号升序。
 */
export function overviewOfFile(input) {
  const { path, lines, options } = input
  const hitLines = input.hitLines ?? []
  if (lines === undefined) return []
  const extension = extensionOf(path)
  const family = languageFamily(extension)
  // 非代码文件没有可信的符号结构，给空表让上层如实说"未检测到符号"。
  if (family === 'unknown') return []
  const all = outline(lines, family, { maxSymbols: Number.MAX_SAFE_INTEGER, language: languageOf(extension) })
  const maxSymbols = options?.maxSymbols ?? 60

  const withHit = all.map(symbol => ({
    symbol: symbol.symbol,
    kind: symbol.kind,
    startLine: symbol.startLine,
    endLine: symbol.endLine,
    containsHit: hitLines.some(line => line >= symbol.startLine && line <= symbol.endLine),
  }))

  if (withHit.length <= maxSymbols) return withHit

  // 按"到最近命中行的距离"排序后截断，再还原成行号顺序——模型扫读时行号递增才自然。
  const distance = (symbol) => {
    if (hitLines.length === 0) return 0
    let best = Number.POSITIVE_INFINITY
    for (const line of hitLines) {
      if (line >= symbol.startLine && line <= symbol.endLine) return 0
      best = Math.min(best, Math.min(Math.abs(line - symbol.startLine), Math.abs(line - symbol.endLine)))
    }
    return best
  }
  const kept = withHit
    .map((symbol, index) => ({ symbol, index, d: distance(symbol) }))
    .sort((a, b) => (a.d - b.d) || (a.index - b.index))
    .slice(0, maxSymbols)
    .sort((a, b) => a.symbol.startLine - b.symbol.startLine)
  return kept.map(entry => entry.symbol)
}
