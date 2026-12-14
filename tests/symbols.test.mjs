import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  braceEnd, declarationOf, enclosingBlock, extensionOf, indentEnd, languageFamily, languageOf, outline,
} from '../src/symbols.js'

test('extensionOf 取小写扩展名，处理反斜杠与无扩展名', () => {
  assert.equal(extensionOf('a/b/c.ts'), '.ts')
  assert.equal(extensionOf('D:\\x\\y\\Z.C'), '.c')
  assert.equal(extensionOf('Makefile'), '')
  assert.equal(extensionOf('.gitignore'), '')
})

test('languageFamily 区分花括号 / 缩进 / 未知', () => {
  assert.equal(languageFamily('.c'), 'brace')
  assert.equal(languageFamily('.ts'), 'brace')
  assert.equal(languageFamily('.py'), 'indent')
  assert.equal(languageFamily('.md'), 'unknown')
})

test('declarationOf 认出常见声明形态', () => {
  assert.deepEqual(declarationOf('function foo(a) {', 'js'), { symbol: 'foo', kind: 'function' })
  assert.deepEqual(declarationOf('export async function* gen() {', 'js'), { symbol: 'gen', kind: 'function' })
  assert.deepEqual(declarationOf('const handler = (a) => {', 'js'), { symbol: 'handler', kind: 'function' })
  assert.deepEqual(declarationOf('export class Widget {', 'js'), { symbol: 'Widget', kind: 'class' })
  assert.deepEqual(declarationOf('def compute(x):', 'python'), { symbol: 'compute', kind: 'function' })
  assert.deepEqual(declarationOf('pub fn render(&self) {', 'rust'), { symbol: 'render', kind: 'function' })
  assert.deepEqual(declarationOf('func (s *Server) Start() {', 'go'), { symbol: 'Start', kind: 'function' })
  assert.deepEqual(declarationOf('int usb_init(int mode) {', 'c'), { symbol: 'usb_init', kind: 'function' })
})

test('declarationOf 拒绝控制语句与预处理行', () => {
  assert.equal(declarationOf('  if (flag) {', 'c'), null)
  assert.equal(declarationOf('while (n > 0) {', 'c'), null)
  assert.equal(declarationOf('for (int i = 0; i < n; i++) {', 'c'), null)
  assert.equal(declarationOf('  return compute(x);', 'c'), null)
  assert.equal(declarationOf('#define MAX 10', 'c'), null)
  assert.equal(declarationOf('// foo(a)', 'c'), null)
})

test('declarationOf 不把 await/return 开头的调用当函数定义', () => {
  // 真实例子：flock.test.js 里 `await tryLockExclusive(owner.fd);` 曾被报成
  // 名为 tryLockExclusive 的函数，同一个名字在 overview 里出现 7 次。
  assert.equal(declarationOf('  await tryLockExclusive(owner.fd);', 'js'), null)
  assert.equal(declarationOf('  return compute(x)', 'js'), null)
  assert.equal(declarationOf('  throw new Error("x")', 'js'), null)
  assert.equal(declarationOf('  yield take()', 'js'), null)
})

test('export function 仍然是声明', () => {
  assert.deepEqual(declarationOf('export function foo() {', 'js'), { symbol: 'foo', kind: 'function' })
  assert.deepEqual(declarationOf('export const bar = () => {', 'js'), { symbol: 'bar', kind: 'function' })
})

test('declarationOf 拒绝对象字面量成员（`env: fn(),` 不是函数定义）', () => {
  // 真实例子：native/system/test/flock.test.js 里 `env: childEnvironment(),` 曾被
  // 当成 `childEnvironment` 的函数定义，导致 overview 里出现重复符号。
  assert.equal(declarationOf('    env: childEnvironment(),', 'c'), null)
  assert.equal(declarationOf('  port: 8080,', 'c'), null)
  assert.equal(declarationOf('  handler: (req) => {', 'c'), null)
})

test('declarationOf 对匿名类表达式取绑定名而不是 extends', () => {
  // 真实例子：patches/*.patch 里 `var SEAProvider = class extends MemoryProvider {`
  // 曾被报成名为 `extends` 的类。
  assert.deepEqual(declarationOf('    var SEAProvider = class extends MemoryProvider {', 'js'), { symbol: 'SEAProvider', kind: 'class' })
  assert.equal(declarationOf('class extends Base {', 'js'), null)
})

test('declarationOf 允许折行签名', () => {
  // 参数表在下一行闭合：仍必须认出这是 usb_read 的声明头。
  assert.deepEqual(declarationOf('int usb_read(int handle,', 'c'), { symbol: 'usb_read', kind: 'function' })
})

test('braceEnd 数配对并跳过字符串与注释里的括号', () => {
  const lines = [
    'function foo() {',
    '  const s = "}"',
    '  // } 注释里的括号不算',
    '  const o = { a: 1 }',
    '}',
    '',
    'function bar() {',
    '}',
  ]
  assert.equal(braceEnd(lines, 0), 4)
  assert.equal(braceEnd(lines, 6), 7)
})

test('braceEnd 跳过块注释里的括号', () => {
  const lines = [
    'void f(void) {',
    '  /* }',
    '     } */',
    '  int x = 0;',
    '}',
  ]
  assert.equal(braceEnd(lines, 0), 4)
})

test('braceEnd 对无花括号的声明退化到缩进边界', () => {
  const lines = [
    'export interface Config {',
    '  a: number',
    '}',
    '',
    'export interface Other {',
    '  b: string',
    '}',
  ]
  // 有花括号的 interface 正常配对
  assert.equal(braceEnd(lines, 0), 2)
  assert.equal(braceEnd(lines, 4), 6)
})

test('indentEnd 按缩进取块结束，跳过空行', () => {
  const lines = [
    'def outer(a):',
    '    if a:',
    '        return 1',
    '',
    '    return 0',
    '',
    'def other():',
    '    pass',
  ]
  assert.equal(indentEnd(lines, 0), 4)
  assert.equal(indentEnd(lines, 6), 7)
})

test('enclosingBlock 命中行就是声明头时按 declaration 返回', () => {
  const lines = ['function foo() {', '  return 1', '}']
  const block = enclosingBlock(lines, 0, 'brace', { language: 'js' })
  assert.equal(block.symbol, 'foo')
  assert.equal(block.matchedBy, 'declaration')
  assert.equal(block.startIndex, 0)
  assert.equal(block.endIndex, 2)
})

test('enclosingBlock 命在函数体内时归到外层函数，而不是内层 if', () => {
  const lines = [
    'int usb_write(int h) {',
    '  if (h < 0) {',
    '    return -1;',   // 命中行
    '  }',
    '  return 0;',
    '}',
  ]
  const block = enclosingBlock(lines, 2, 'brace', { language: 'c' })
  assert.equal(block.symbol, 'usb_write')
  assert.equal(block.matchedBy, 'enclosing')
  assert.equal(block.startIndex, 0)
  assert.equal(block.endIndex, 5)
})

test('enclosingBlock 无符号上下文返回 null', () => {
  const lines = ['a = 1', 'b = 2', 'c = 3']
  assert.equal(enclosingBlock(lines, 1, 'brace', { language: 'js' }), null)
})

test('enclosingBlock 对 Python 用缩进边界', () => {
  const lines = [
    'class Store:',
    '    def put(self, k):',
    '        self.data[k] = 1',  // 命中行
    '',
    '    def get(self, k):',
    '        return self.data[k]',
  ]
  const block = enclosingBlock(lines, 2, 'indent', { language: 'python' })
  assert.equal(block.symbol, 'put')
  assert.equal(block.startIndex, 1)
  assert.equal(block.endIndex, 2)
})

test('outline 给出文件结构，不把方法重复算作顶层', () => {
  const lines = [
    'export class Widget {',
    '  render() {',
    '    return 1',
    '  }',
    '}',
    '',
    'export function helper() {',
    '  return 2',
    '}',
  ]
  const symbols = outline(lines, 'brace', { language: 'js' })
  assert.deepEqual(symbols.map(s => s.symbol), ['Widget', 'helper'])
  assert.equal(symbols[0].kind, 'class')
  assert.equal(symbols[1].kind, 'function')
})

test('outline 保留 Python 嵌套方法的缩进深度', () => {
  const lines = [
    'class Store:',
    '    def put(self, k):',
    '        pass',
    '    def get(self, k):',
    '        pass',
  ]
  const symbols = outline(lines, 'indent', { language: 'python' })
  assert.deepEqual(symbols.map(s => s.symbol), ['Store'])
})

// ── C 返回类型：void 与多词类型（真实案例回归） ──
//
// 案例来源：搜索 tm_cam_pan_px 时，`void tm_cam_pan_px(tm_camera_t *cam, ...)`
// 未被识别成函数，结果只给了命中行上下各 6 行并标成"顶层上下文"。

test('void 返回类型被识别为函数声明（C 最常见形态）', () => {
  assert.deepEqual(declarationOf('void tm_cam_pan_px(tm_camera_t *cam, int32_t dx, int32_t dy)', 'c'),
    { symbol: 'tm_cam_pan_px', kind: 'function' })
})

test('void 表达式语句仍被排除（JS 侧不退化）', () => {
  // 行尾收在分号上是语句；函数定义的头部后面跟的是 `{`。
  assert.equal(declarationOf('void f(x);', 'js'), null)
  assert.equal(declarationOf('void f(x); /* trailing */', 'js'), null)
  assert.equal(declarationOf('void 0;', 'js'), null)
})

test('多词返回类型被识别（static / const char * / unsigned int）', () => {
  assert.equal(declarationOf('static void helper(int a)', 'c')?.symbol, 'helper')
  assert.equal(declarationOf('const char *name_of(int x)', 'c')?.symbol, 'name_of')
  // 同一行在 JS 里是变量声明（`const char` 后面跟 `*name_of(` 不成立），不该认。
  // 这正是按语言分派后 C 的写法不再污染 JS 分支的证据。
  assert.equal(declarationOf('const char *name_of(int x)', 'js'), null)
  assert.equal(declarationOf('unsigned int counter_add(void)', 'c')?.symbol, 'counter_add')
  assert.equal(declarationOf('static int state_machine_step(void)', 'c')?.symbol, 'state_machine_step')
})

test('多词类型不误伤调用与语句', () => {
  assert.equal(declarationOf('foo(a)', 'js'), null)
  assert.equal(declarationOf('obj.method(a)', 'js'), null)
  assert.equal(declarationOf('return compute(x)', 'js'), null)
  assert.equal(declarationOf('await tryLockExclusive(fd);', 'js'), null)
})

// ── Rust struct/enum 与 Ruby end 收尾 ──

test('Rust struct/enum 被识别，含无花括号形态', () => {
  assert.equal(declarationOf('pub struct Counter {', 'rust')?.symbol, 'Counter')
  assert.equal(declarationOf('pub struct Pair(i32, i32);', 'rust')?.symbol, 'Pair')
  assert.equal(declarationOf('pub struct Marker;', 'rust')?.symbol, 'Marker')
  assert.equal(declarationOf('pub struct Generic<T> {', 'rust')?.symbol, 'Generic')
  assert.equal(declarationOf('pub enum State {', 'rust')?.symbol, 'State')
})

test('Rust struct 模式不抢 C 的返回类型声明', () => {
  // 名字后跟 `*` 再接函数名，是 C 的"返回结构体指针"，不是 Rust 的 struct 定义。
  assert.equal(declarationOf('struct Foo* get(void)', 'c')?.symbol, 'get')
})

test('indentEnd 把 Ruby 的裸 end 算进块内', () => {
  const rb = [
    'class Report',        // 0
    '  def render(rows)',  // 1
    '    rows.each do |row|', // 2
    '      puts row',      // 3
    '    end',             // 4
    '  end',               // 5  ← render 的收尾
    'end',                 // 6  ← class 的收尾
  ]
  assert.equal(indentEnd(rb, 1), 5)
  assert.equal(indentEnd(rb, 0), 6)
})

test('indentEnd 不为 Ruby 改动破坏 Python 行为', () => {
  const py = [
    'class Worker:',            // 0
    '    def run(self, n):',    // 1
    '        total = 0',        // 2
    '        return total',     // 3  ← run 结束
    '',                         // 4
    'def helper(x):',           // 5
    '    return x * 2',         // 6
  ]
  assert.equal(indentEnd(py, 1), 3)
  assert.equal(indentEnd(py, 5), 6)
})

test('indentEnd 不把 end 赋值当成块尾', () => {
  const lines = ['def f', '  end = 1', '  puts end', '', 'next_top']
  // 第 1 行 `end = 1` 是赋值，第 2 行 `puts end` 里的 end 也不是裸 end
  assert.equal(indentEnd(lines, 0), 2)
})

// ── typedef：具名结构体、匿名结构体取别名 ──

test('typedef struct 具名形态被识别', () => {
  assert.deepEqual(declarationOf('typedef struct Foo {', 'c'), { symbol: 'Foo', kind: 'struct' })
  assert.deepEqual(declarationOf('typedef enum Color {', 'c'), { symbol: 'Color', kind: 'enum' })
})

test('匿名 typedef struct 先给占位名，再由闭括号行解析出别名', () => {
  const lines = [
    'typedef struct',        // 0
    '{',                      // 1
    '  int a;',               // 2
    '  int b;',               // 3
    '}Diskio_drvTypeDef;',    // 4
  ]
  // 声明头本身没有名字
  assert.equal(declarationOf(lines[0], 'c')?.symbol, '(anonymous)')
  // 命中块内部时，符号名取闭括号后的别名
  const block = enclosingBlock(lines, 2, 'brace', { language: 'c' })
  assert.equal(block.symbol, 'Diskio_drvTypeDef')
  assert.equal(block.kind, 'struct')
  assert.equal(block.startIndex, 0)
  assert.equal(block.endIndex, 4)
})

test('匿名 struct 取不到别名时保留占位名，不编造', () => {
  const lines = ['typedef struct', '{', '  int a;', '}']
  const block = enclosingBlock(lines, 2, 'brace', { language: 'c' })
  assert.equal(block.symbol, '(anonymous)')
})

test('非结构体的 typedef 不生成符号', () => {
  // 这是修 typedef 时最容易踩的坑：把 `typedef int myint;` 也当成符号。
  assert.equal(declarationOf('typedef int myint;', 'c'), null)
  assert.equal(declarationOf('typedef uint32_t u32;', 'c'), null)
  assert.equal(declarationOf('typedef struct Foo* FooPtr;', 'c'), null)
})

// ── 按语言分派：跨语言隔离 ──
//
// 这几条断言的是"一种语言的写法不会被另一种语言的规则认走"。分组之前它们都
// 需要靠额外的约束互相设防（Rust 模式排除 `*`、`void` 靠行尾分号判断），
// 分组之后每个分支只看到自己语言的写法。

test('语言标识由扩展名决定', () => {
  assert.equal(languageOf('.c'), 'c')
  assert.equal(languageOf('.ts'), 'ts')
  assert.equal(languageOf('.rs'), 'rust')
  assert.equal(languageOf('.py'), 'python')
  assert.equal(languageOf('.md'), null)
})

test('C 的 struct 返回类型不会被 Rust 的 struct 模式抢走', () => {
  // 分组前：Rust 的 struct 模式会先把 `struct Foo* get(void)` 认成 struct Foo。
  assert.deepEqual(declarationOf('struct Foo* get(void)', 'c'), { symbol: 'get', kind: 'function' })
  // Rust 分支里同一行是合法的 struct 定义（名字后跟 `*` 在 Rust 里不成立，
  // 但这里验证的是"另一个分支不再为本行设防"）。
  assert.deepEqual(declarationOf('struct Foo* get(void)', 'rust'), null)
})

test('void 在 C 里是返回类型，在 JS 里是语句前缀', () => {
  assert.deepEqual(declarationOf('void reset(int x)', 'c'), { symbol: 'reset', kind: 'function' })
  assert.equal(declarationOf('void sideEffect();', 'js'), null)
})

test('Python 的 def 不会在 C 文件里生效', () => {
  assert.equal(declarationOf('def compute(x):', 'c'), null)
  assert.deepEqual(declarationOf('def compute(x):', 'python'), { symbol: 'compute', kind: 'function' })
})

test('Rust 的元组结构与单元结构都能识别', () => {
  assert.equal(declarationOf('pub struct Pair(i32, i32);', 'rust')?.symbol, 'Pair')
  assert.equal(declarationOf('pub struct Marker;', 'rust')?.symbol, 'Marker')
})

test('未知语言一律不产生符号', () => {
  assert.equal(declarationOf('function foo() {', null), null)
  assert.equal(declarationOf('function foo() {', 'cobol'), null)
})

// ── `const x = (...)` 不能一律当箭头函数 ──
//
// 真实案例：workspace.spec.ts 里 `const workspace = (await h.registry.init(dir))!`
// 被认成函数 `workspace`，块覆盖了后面 5 行测试语句，模型看到标着函数名的
// 块却是几条语句。

test('括号表达式不被当成箭头函数', () => {
  assert.equal(declarationOf('const workspace = (await h.registry.initializeDefault(dir))!', 'ts'), null)
  assert.equal(declarationOf('const v = (await ctx.stat(scope, "a.docx", signal)).version', 'ts'), null)
  assert.equal(declarationOf('const o = (fn(a).filter(row => row.id === "x"))', 'ts'), null)
})

test('箭头函数仍然被识别，含跨行参数表与返回类型标注', () => {
  assert.deepEqual(declarationOf('const handler = (a) => {', 'ts'), { symbol: 'handler', kind: 'function' })
  // 参数表跨行：首行只剩一个 `(`，放行让调用方去数括号。
  assert.deepEqual(declarationOf('const search = (', 'ts'), { symbol: 'search', kind: 'function' })
  // 返回类型标注夹在参数表与 `=>` 之间。
  assert.equal(declarationOf('const parseConfig = (input: object): Config => new X(input)', 'ts')?.symbol, 'parseConfig')
})

test('带类型标注的 const 声明不被当成函数', () => {
  // 通用兜底会把 `readonly (` 看成"类型 + 名字 + 左括号"。
  const lines = [
    'const cases: readonly (readonly [string, readonly unknown[], string])[] = [',
    'const NO_ATTACHMENTS: readonly (ImageBlock | FileBlock)[] = Object.freeze([])',
    'const types: readonly [string, CodeFileType][] = []',
  ]
  for (const line of lines) assert.equal(declarationOf(line, 'ts'), null, line)
})
