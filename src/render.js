/**
 * 模型侧渲染：把聚合后的块排成一段可直接阅读的文本。
 *
 * 排版目标只有一个——**模型读完这一条结果就不必再 `read`**。所以每一行代码都带
 * 真实行号（模型据此能给出精确的 `edit` 位置，或按需 `read` 补齐被省略的段落），
 * 命中行用行内标记指出，块头给出 `文件:起始-结束 (符号名, 种类)` 这种能直接引用
 * 的位置字符串。
 *
 * 为什么不把命中行用行号列表单独列一次：块内已经标出，重复列举既费 token 又容易
 * 让模型误以为是两处不同的位置。
 *
 * @module dsh-code-search/render
 */

/**
 * 代码行前缀的宽度：行号右对齐，便于肉眼对齐，也便于模型切分。
 *
 * @param {number} totalLines - 文件最大行号，决定宽度。
 * @returns {number} 行号列宽。
 */
export function lineNumberWidth(totalLines) {
  return Math.max(4, String(Math.max(1, totalLines)).length)
}

/**
 * 渲染一个块为带行号的文本。
 *
 * 行号用 `→` 而非冒号分隔：`123→code` 不会与 C/JS 里的 `? :` 三元、Python 的
 * 切片 `a[1:2]`、YAML 的 `key: value` 混淆，模型切分时没有歧义。
 *
 * @param {object} block - 聚合层产出的块。
 * @param {{hitMarker?: string}} [options] - `hitMarker` 是命中行的行内标记。
 * @returns {string} 渲染文本。
 */
export function renderBlock(block, options = {}) {
  const marker = options.hitMarker ?? '★'
  const hits = new Set(block.hitLines)
  const width = lineNumberWidth(block.endLine)
  const header = blockHeader(block)
  const lines = []

  if (block.body === '') {
    // 内容不可得：只报位置，并说清为什么。
    lines.push(`${header}  [${block.note}]`)
    for (const line of block.hitLines) lines.push(`${String(line).padStart(width)}→`)
    return lines.join('\n')
  }

  lines.push(header)
  let current = block.startLine
  for (const raw of block.body.split('\n')) {
    // 省略标注不是真实代码行，不加行号（它自己带着被省区间的行号区间）。
    if (/^… 省略第 \d+-\d+ 行/.test(raw)) {
      lines.push(`${' '.repeat(width)}  ${raw}`)
      continue
    }
    const flag = hits.has(current) ? marker : ' '
    lines.push(`${String(current).padStart(width)}${flag}${raw}`)
    current += 1
  }
  return lines.join('\n')
}

/**
 * 块头：`path:start-end (symbol, kind)`。
 *
 * 符号名缺失时只写位置，不写 `(unknown)`——那会让模型以为有个叫 unknown 的符号。
 *
 * @param {object} block - 聚合层产出的块。
 * @returns {string} 块头文本。
 */
export function blockHeader(block) {
  const location = `${block.path}:${block.startLine}-${block.endLine}`
  if (block.symbol === null || block.symbol === undefined) {
    // `statement` 是原样返回的那一条语句，`context` 是连语句边界都判断不了的
    // 上下文窗口。两者都不是符号，但前者本身就是完整内容，后者只是附近几行。
    return block.matchedBy === 'statement'
      ? `${location}（语句）`
      : `${location}（无符号，仅上下文）`
  }
  const kind = block.kind === null || block.kind === undefined ? '' : `，${block.kind}`
  return `${location}（${block.symbol}${kind}）`
}

/**
 * 渲染结构概览。
 *
 * @param {Array<{path: string, hitCount?: number, symbols: Array<{symbol: string, kind: string, startLine: number, endLine: number, containsHit?: boolean}>}>} files - 每文件的符号表。
 * @param {{maxSymbolsPerFile?: number}} [options] - 每文件符号上限。
 * @returns {string} 概览文本。
 */
export function renderOverview(files, options = {}) {
  const maxPerFile = options.maxSymbolsPerFile ?? 60
  if (files.length === 0) return '没有匹配的文件。'
  const sections = []
  for (const file of files) {
    const hits = file.hitCount === undefined ? '' : `  （${file.hitCount} 处命中）`
    if (file.symbols.length === 0) {
      sections.push(`${file.path}${hits}\n  （未检测到符号）`)
      continue
    }
    const shown = file.symbols.slice(0, maxPerFile)
    // `◆` 标出命中所在的符号：模型一眼看出"这一处就在这个符号里"，不必逐个比对行号。
    const rows = shown.map(s => {
      const flag = s.containsHit === true ? '◆' : ' '
      return `${flag} ${s.kind.padEnd(9)} ${s.symbol}  ${s.startLine}-${s.endLine}`
    })
    if (file.symbols.length > shown.length) {
      rows.push(`  … 另有 ${file.symbols.length - shown.length} 个符号未显示`)
    }
    sections.push(`${file.path}${hits}\n${rows.join('\n')}`)
  }
  return sections.join('\n\n')
}

/**
 * 渲染完整结果：摘要 + 各块。
 *
 * 摘要必须放在最前面，并且**说清被省略了什么**。一条"丢弃了 N 个文件"的静默结果，
 * 会让模型相信它看到了全部命中——这正是 `grep` 让人管中窥豹的方式之一。
 *
 * @param {object} input - 渲染输入。
 * @param {Array<object>} input.blocks - 已聚合的块（跨文件，按文件顺序）。
 * @param {number} input.totalHits - 命中总数（未截断前的真实数量）。
 * @param {number} input.totalFiles - 命中文件总数（未截断前）。
 * @param {number} input.shownFiles - 实际展示的文件数。
 * @param {boolean} input.truncated - 是否因预算截断。
 * @returns {string} 模型侧文本。
 */
export function renderBlocks(input) {
  const { blocks, totalHits, totalFiles, shownFiles, truncated } = input
  if (blocks.length === 0) return '没有匹配结果。'

  const byFile = new Map()
  for (const block of blocks) {
    const group = byFile.get(block.path)
    if (group === undefined) byFile.set(block.path, [block])
    else group.push(block)
  }

  const hitCount = blocks.reduce((sum, block) => sum + block.hitLines.length, 0)
  const header = truncated
    ? `在 ${totalFiles} 个文件中共找到 ${totalHits} 处命中；以 ${blocks.length} 个代码块展示其中 ${hitCount} 处，覆盖 ${shownFiles} 个文件。`
    : `在 ${totalFiles} 个文件中共找到 ${totalHits} 处命中，已合并为 ${blocks.length} 个代码块。`

  // 每个文件先列它的符号位置索引：模型扫一眼就知道这个文件里哪几块相关，
  // 不必读完全部正文才能判断。
  const index = []
  for (const [path, group] of byFile) {
    const entries = group.map(block => block.symbol === null
      ? `  ${block.startLine}-${block.endLine}${block.matchedBy === 'statement' ? '（语句）' : '（无符号）'}`
      : `  ${block.symbol} (${block.startLine}-${block.endLine})`)
    index.push(`${path}\n${entries.join('\n')}`)
  }

  const bodies = blocks.map(block => renderBlock(block))
  const parts = [header, '', '命中位置：', index.join('\n'), '', bodies.join('\n\n')]
  if (truncated) {
    parts.push('', `只显示了前 ${shownFiles} / ${totalFiles} 个文件；缩小 path、include 或 pattern 可看到其余部分。`)
  }
  return parts.join('\n')
}
