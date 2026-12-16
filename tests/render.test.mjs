import test from 'node:test'
import assert from 'node:assert/strict'

import { renderOverview, lineNumberWidth } from '../src/render.js'

test('overview 对无符号文件列出命中行原文', () => {
  // 没有符号可列时，只写「未检测到符号」会让模型不知道命中了什么，
  // 只能再调一次 blocks。这里直接给出命中行。
  const text = renderOverview([{
    path: 'README.md',
    symbols: [],
    hitCount: 1,
    hits: [{ line: 12, text: 'deepseek-api-key: sk-xxx' }],
  }])
  assert.match(text, /README\.md\s+（1 处命中）/)
  assert.match(text, /12★deepseek-api-key: sk-xxx/)
  assert.doesNotMatch(text, /未检测到符号/)
})

test('overview 无命中行时仍说明未检测到符号', () => {
  // 文件读不到（二进制、超限）时 hits 为空，此时没有内容可给，如实说明。
  const text = renderOverview([{ path: 'big.bin', symbols: [], hitCount: 2, hits: [] }])
  assert.match(text, /未检测到符号/)
})

test('overview 单文件预览最多 10 条，其余只报数量', () => {
  // lock 文件一个包名能命中几十处，全列会淹没整个概览。
  const hits = Array.from({ length: 41 }, (_, i) => ({ line: (i + 1) * 10, text: `hit-${i}` }))
  const text = renderOverview([{ path: 'pnpm-lock.yaml', symbols: [], hitCount: 41, hits }])
  assert.match(text, /另有 31 处命中未显示/)
  const shownLines = text.split('\n').filter(line => line.includes('★'))
  assert.equal(shownLines.length, 10)
})

test('overview 超长命中行截断到 200 字符', () => {
  const long = 'x'.repeat(500)
  const text = renderOverview([{
    path: 'bundle.min.js',
    symbols: [],
    hitCount: 1,
    hits: [{ line: 1, text: long }],
  }])
  const row = text.split('\n').find(line => line.includes('★'))
  // 缩进 + 行号 + ★ 之后是内容，内容部分被截到 200 并加省略号。
  assert.match(row, /…$/)
  assert.equal(row.split('★')[1].length, 201)
})

test('overview 对代码文件仍列符号表并标出命中所在符号', () => {
  const text = renderOverview([{
    path: 'src/a.ts',
    symbols: [
      { symbol: 'foo', kind: 'function', startLine: 1, endLine: 9, containsHit: false },
      { symbol: 'bar', kind: 'function', startLine: 11, endLine: 20, containsHit: true },
    ],
    hitCount: 1,
    hits: [{ line: 15, text: 'const x = 1' }],
  }])
  assert.match(text, /◆ function\s+bar\s+11-20/)
  // 有符号的文件不列命中原文，避免概览变成正文。
  assert.doesNotMatch(text, /const x = 1/)
})

test('overview 没有任何文件时给出明确说明', () => {
  assert.equal(renderOverview([]), '没有匹配的文件。')
})

test('行号列宽至少 4，随最大行号增长', () => {
  assert.equal(lineNumberWidth(1), 4)
  assert.equal(lineNumberWidth(999), 4)
  assert.equal(lineNumberWidth(12345), 5)
})
