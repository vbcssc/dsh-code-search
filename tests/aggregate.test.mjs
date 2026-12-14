import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blocksForFile, clipBlock, groupByFile, mergeWindows, overviewOfFile } from '../src/aggregate.js'

test('groupByFile 按文件归并并升序去重', () => {
  const hits = [
    { path: 'b.ts', lineNumber: 9, line: 'x' },
    { path: 'a.ts', lineNumber: 5, line: 'y' },
    { path: 'b.ts', lineNumber: 2, line: 'z' },
    { path: 'b.ts', lineNumber: 9, line: 'dup' },
  ]
  const grouped = groupByFile(hits)
  assert.deepEqual([...grouped.keys()], ['b.ts', 'a.ts'])
  assert.deepEqual(grouped.get('b.ts'), [2, 9])
  assert.deepEqual(grouped.get('a.ts'), [5])
})

test('同一函数内的多处命中合并成一个块', () => {
  const lines = [
    'function handler(req) {',   // 1
    '  const a = req.body',       // 2  命中
    '  const b = req.query',      // 3  命中
    '  return render(a, b)',      // 4
    '}',                          // 5
  ]
  const blocks = blocksForFile({
    path: 'x.js', lines, hitLines: [2, 3], contextLines: 3, maxBlockLines: 200,
  })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].symbol, 'handler')
  assert.deepEqual(blocks[0].hitLines, [2, 3])
  assert.equal(blocks[0].startLine, 1)
  assert.equal(blocks[0].endLine, 5)
  // 完整函数体在结果里，模型不必再 read
  assert.match(blocks[0].body, /const a = req\.body/)
  assert.match(blocks[0].body, /return render/)
})

test('不同函数的命中各自成块', () => {
  const lines = [
    'function a() {',  // 1
    '  foo()',         // 2 命中
    '}',               // 3
    'function b() {',  // 4
    '  foo()',         // 5 命中
    '}',               // 6
  ]
  const blocks = blocksForFile({ path: 'x.js', lines, hitLines: [2, 5], contextLines: 3, maxBlockLines: 200 })
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks.map(b => b.symbol), ['a', 'b'])
})

test('顶层单行语句带上前后各 contextLines 行', () => {
  const lines = [
    'import a from "a"',   // 1
    'import b from "b"',   // 2
    'import c from "c"',   // 3
    'const cfg = {',       // 4
    '  port: 8080',        // 5
    '}',                   // 6
    'const done = 1',      // 7
  ]
  // 第 4 行命中，contextLines=2：块要覆盖 2-6，让模型看清这行前后接了什么。
  const blocks = blocksForFile({ path: 'x.js', lines, hitLines: [4], contextLines: 2, maxBlockLines: 200 })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].symbol, null)
  assert.equal(blocks[0].startLine, 2)
  assert.equal(blocks[0].endLine, 6)
  assert.match(blocks[0].body, /import b from/)
  assert.match(blocks[0].body, /port: 8080/)
})

test('跨行语句在 5 行上下文里能完整包含', () => {
  const lines = [
    'const before = 1',    // 1
    'const list = [',      // 2
    '  a,',                // 3
    '  b,',                // 4  ← 命中
    ']',                   // 5
    'const after = 2',     // 6
  ]
  // 这条跨行声明判断不出语句边界（`b,` 以逗号结尾），按命中行上下各扩 5 行，
  // 整条声明仍落在窗口内——这正是 5 行上下文要解决的事。
  const blocks = blocksForFile({ path: 'x.js', lines, hitLines: [4], contextLines: 5, maxBlockLines: 200 })
  assert.equal(blocks[0].startLine, 1)
  assert.equal(blocks[0].endLine, 6)
  assert.match(blocks[0].body, /const list = \[/)
  assert.match(blocks[0].body, /\]/)
})

test('跨行语句判断不出边界时退回上下文窗口', () => {
  const lines = [
    'import {',            // 1
    '  a,',                // 2
    '  b,',                // 3
    '} from "x"',          // 4
    'const ok = 1',        // 5
  ]
  // 第 2 行在花括号 import 里：单独一行不是完整语句，给窗口而不是切半条。
  const blocks = blocksForFile({ path: 'x.js', lines, hitLines: [2], contextLines: 1, maxBlockLines: 200 })
  assert.equal(blocks[0].matchedBy, 'context')
  assert.match(blocks[0].body, /import \{/)
})

test('相邻的孤立命中合并成一个窗口', () => {
  const lines = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
  const windows = mergeWindows([2, 3, 8], 1, lines.length)
  assert.deepEqual(windows, [{ start: 1, end: 4 }, { start: 7, end: 9 }])
})

test('文件内容不可得时只给命中行位置并说明', () => {
  const blocks = blocksForFile({
    path: 'big.bin', lines: undefined, hitLines: [10, 20], contextLines: 3, maxBlockLines: 200,
  })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].matchedBy, 'unavailable')
  assert.deepEqual(blocks[0].hitLines, [10, 20])
  assert.match(blocks[0].note, /不可读/)
})

test('clipBlock 不超预算时原样返回', () => {
  const lines = ['a', 'b', 'c']
  const clipped = clipBlock(lines, 1, 3, [2], 10)
  assert.equal(clipped.truncated, false)
  assert.equal(clipped.body, 'a\nb\nc')
})

test('clipBlock 对大块保留头部签名与命中附近内容', () => {
  // 300 行类定义，命中在第 200 行
  const lines = ['class Big {', ...Array.from({ length: 298 }, (_, i) => `  field${i} = ${i}`), '}']
  const clipped = clipBlock(lines, 1, 300, [200], 40)
  assert.equal(clipped.truncated, true)
  assert.equal(clipped.totalLines, 300)
  assert.ok(clipped.shownLines <= 40)
  // 声明头必须保留
  assert.match(clipped.body, /^class Big \{/)
  // 省略标注必须出现，让模型知道被省了内容
  assert.match(clipped.body, /省略第/)
  // 命中附近必须保留
  assert.match(clipped.body, /field198|field199|field200/)
})

test('非代码文件退回上下文窗口，不做符号探测', () => {
  // .patch 里的 `+ foo() {` 会被启发式当成函数，但补丁不是代码文件。
  const lines = [
    'diff --git a/x.js b/x.js',
    '+function patched() {',
    '+  return 1',
    '+}',
  ]
  const blocks = blocksForFile({ path: 'fix.patch', lines, hitLines: [2], contextLines: 1, maxBlockLines: 200 })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].symbol, null)
  assert.equal(blocks[0].matchedBy, 'context')
})

test('overviewOfFile 对非代码文件返回空符号表', () => {
  const lines = ['diff --git a/x b/x', '+function patched() {', '+}']
  assert.deepEqual(overviewOfFile({ path: 'fix.patch', lines }), [])
})

test('overviewOfFile 给出结构地图', () => {
  const lines = [
    'export class Store {',
    '  put(k) { return 1 }',
    '}',
    'export function helper() {',
    '  return 2',
    '}',
  ]
  const symbols = overviewOfFile({ path: 'x.ts', lines })
  assert.deepEqual(symbols.map(s => s.symbol), ['Store', 'helper'])
})

test('overview 围绕命中位置取符号，而不是从文件头列', () => {
  // 真实场景：10949 行的生成文件，命中在第 10253 行。从文件头列 60 个符号全是噪音。
  const lines = []
  for (let i = 0; i < 300; i++) {
    lines.push(`export function filler${i}() {`)
    lines.push(`  return ${i}`)
    lines.push('}')
  }
  lines.push('export class Target {')
  lines.push('  run() { return 1 }')
  lines.push('}')
  const hitLine = lines.length - 2  // Target 内

  const symbols = overviewOfFile({ path: 'big.ts', lines, hitLines: [hitLine], options: { maxSymbols: 5 } })
  assert.equal(symbols.length, 5)
  // 命中所在的符号必须在结果里，并标记出来
  const target = symbols.find(s => s.symbol === 'Target')
  assert.ok(target !== undefined, `Target 必须在结果里，实际: ${symbols.map(s => s.symbol).join(',')}`)
  assert.equal(target.containsHit, true)
  // 结果按行号升序，便于扫读
  const starts = symbols.map(s => s.startLine)
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b))
})

test('overview 符号数不超上限时全部返回并标记命中', () => {
  const lines = [
    'export function a() {', '  return 1', '}',
    'export function b() {', '  return 2', '}',
  ]
  const symbols = overviewOfFile({ path: 'x.ts', lines, hitLines: [2], options: { maxSymbols: 60 } })
  assert.deepEqual(symbols.map(s => s.symbol), ['a', 'b'])
  assert.equal(symbols[0].containsHit, true)
  assert.equal(symbols[1].containsHit, false)
})

test('省略标注列出省掉的符号并给出补全区间', () => {
  // 真实反馈：搜超大类（Session，575 行）时只看到「… 437 lines omitted …」，
  // 不知道省掉的是哪个方法，只能盲目 read 猜区间。
  const lines = ['class Big {']
  for (let i = 0; i < 200; i++) {
    lines.push(`  method${i}() {`)
    lines.push(`    return ${i}`)
    lines.push('  }')
  }
  lines.push('}')
  const clipped = clipBlock(lines, 1, lines.length, [3], 40, 'ts')
  assert.equal(clipped.truncated, true)
  // 必须报出省略区间的真实行号
  assert.match(clipped.body, /省略第 \d+-\d+ 行/)
  // 必须列出省掉的符号名
  assert.match(clipped.body, /method\d+/)
  // 必须给出可直接用的 read 区间
  assert.match(clipped.body, /read \d+-\d+/)
})

test('命中落在方法内时给方法，而不是整个外层类', () => {
  // 这是**更好**的行为：模型想看 x 所在的上下文，`method` 比整个 `Outer` 精确得多。
  // 只有当命中行不能落在任何更具体符号里时，才该归到外层类。
  const lines = [
    'class Outer {',          // 1
    '  method() {',           // 2
    '    const x = 1',        // 3  命中
    '  }',                    // 4
    '  other() {',            // 5
    '    const y = 2',        // 6  命中
    '  }',                    // 7
    '}',                      // 8
  ]
  const blocks = blocksForFile({ path: 'x.ts', lines, hitLines: [3, 6], contextLines: 6, maxBlockLines: 200 })
  assert.deepEqual(blocks.map(b => b.symbol), ['method', 'other'])
  assert.deepEqual(blocks.map(b => b.hitLines), [[3], [6]])
})

test('外层符号吸收真正的内层块（命中直接落在类头时）', () => {
  // 命中在类声明行本身 ⇒ 归到 Outer；同时命中方法内部 ⇒ 归到 method。
  // 此时 method 块被 Outer 区间包含，必须只保留 Outer 一份。
  const lines = [
    'class Outer {',          // 1  命中（声明）
    '  method() {',           // 2
    '    return 1',           // 3
    '  }',                    // 4
    '}',                      // 5
  ]
  const blocks = blocksForFile({ path: 'x.ts', lines, hitLines: [1], contextLines: 6, maxBlockLines: 200 })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].symbol, 'Outer')
  assert.equal(blocks[0].endLine, 5)
})

test('恰好同区间的块互不吞并', () => {
  const lines = ['function a() {', '  return 1', '}']
  // 两处命中在同一函数 ⇒ 本来就是一个块
  const blocks = blocksForFile({ path: 'x.js', lines, hitLines: [1, 2], contextLines: 6, maxBlockLines: 200 })
  assert.equal(blocks.length, 1)
  assert.deepEqual(blocks[0].hitLines, [1, 2])
})

test('兄弟函数不被吞并', () => {
  const lines = [
    'function a() {', '  return 1', '}',
    'function b() {', '  return 2', '}',
  ]
  const blocks = blocksForFile({ path: 'x.js', lines, hitLines: [2, 5], contextLines: 6, maxBlockLines: 200 })
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks.map(b => b.symbol), ['a', 'b'])
})
