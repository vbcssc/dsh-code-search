/**
 * 符号边界检测：把"某一行落在哪个函数/类/结构体里"算出来。
 *
 * 这是本插件与 `grep` 的根本差别。`grep` 只能给"含匹配的那一行"，模型想知道这行
 * 属于什么、前后是什么，只能自己再发 `read` 猜行号。这里把命中行向上归到最近的
 * 声明头，再向下数到配对的闭括号，得到"理解这一行所需的最小完整视野"。
 *
 * 边界是**启发式**，不是语法分析：字符串里的括号、宏拼接、模板字符串里的花括号
 * 都会让边界偏。因此每条结果都带 `matchedBy`，让调用方知道这块是"按声明头确定的"
 * 还是"按缩进推断的"，还是"没有符号、退回上下文窗口"。
 *
 * 为什么按语言族分两类：
 * - 花括号语言（C/JS/Go/Rust…）：从声明头找 `{`，数配对深度。
 * - 缩进语言（Python/Ruby）：声明头之后按缩进深度推进到更深的第一行结束。
 *
 * @module dsh-code-search/symbols
 */

/** 花括号语言：块边界由 `{}` 配对决定。 */
const BRACE_EXTENSIONS = new Set([
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.inl', '.ipp',
  '.m', '.mm',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.java', '.kt', '.kts', '.cs', '.go', '.rs', '.swift',
  '.php', '.scala', '.dart', '.groovy', '.sol',
])

/** 缩进语言：块边界由缩进深度决定。 */
const INDENT_EXTENSIONS = new Set(['.py', '.pyi', '.rb', '.rake', '.nim', '.coffee'])

/**
 * 扩展名到语言的映射。
 *
 * 语言决定用哪一组声明模式——这是防止"一种语言的写法被另一种语言的规则认走"的
 * 唯一机制。没有映射的扩展名归 `null`，不做符号探测。
 *
 * 一种语言可以由多个扩展名指向，但它们共享同一组模式；只有当语法真的不同时才
 * 拆成两种语言（例如 TS 与 Java 的类声明写法不同，虽然都属花括号族）。
 */
const LANGUAGE_BY_EXTENSION = new Map([
  // C / C++
  ...['.c', '.h'].map(ext => [ext, 'c']),
  ...['.cc', '.cpp', '.cxx', '.hpp', '.hh', '.inl', '.ipp'].map(ext => [ext, 'cpp']),
  // Objective-C 复用 C 的声明语法
  ...['.m', '.mm'].map(ext => [ext, 'c']),
  // JavaScript / TypeScript
  ...['.js', '.mjs', '.cjs', '.jsx'].map(ext => [ext, 'js']),
  ...['.ts', '.tsx', '.mts', '.cts'].map(ext => [ext, 'ts']),
  // 其他花括号语言
  ...['.java'].map(ext => [ext, 'java']),
  ...['.kt', '.kts'].map(ext => [ext, 'kotlin']),
  ...['.cs'].map(ext => [ext, 'csharp']),
  ...['.go'].map(ext => [ext, 'go']),
  ...['.rs'].map(ext => [ext, 'rust']),
  ...['.swift'].map(ext => [ext, 'swift']),
  ...['.php'].map(ext => [ext, 'php']),
  ...['.scala'].map(ext => [ext, 'scala']),
  ...['.dart'].map(ext => [ext, 'dart']),
  ...['.groovy'].map(ext => [ext, 'groovy']),
  ...['.sol'].map(ext => [ext, 'solidity']),
  // 缩进语言
  ...['.py', '.pyi'].map(ext => [ext, 'python']),
  ...['.rb', '.rake'].map(ext => [ext, 'ruby']),
  ...['.nim'].map(ext => [ext, 'nim']),
  ...['.coffee'].map(ext => [ext, 'coffee']),
])

/**
 * 从扩展名取语言标识。
 * @param {string} extension - 含点的小写扩展名。
 * @returns {string|null} 语言标识；不认识时为 null。
 */
export function languageOf(extension) {
  return LANGUAGE_BY_EXTENSION.get(extension) ?? null
}

/**
 * 判确定义边界时出现在行首、但绝不引入新函数的控制关键字。
 *
 * 通用兜底模式（"返回类型 + 名字 + 左括号"）会把 `if (flag)`、`while (n)` 也认成
 * 声明头。这个误判在"向上找最近的声明"时危害很大：匹配写在 `if` 体内时，块会
 * 缩到 `if (flag) {` 那一行，模型反而看不到所在的函数。
 */
const CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'default', 'return', 'do',
  'break', 'continue', 'goto', 'sizeof', 'typeof', 'catch', 'try', 'finally',
  'throw', 'new', 'delete', 'with', 'match', 'loop', 'elif', 'except',
  'using', 'namespace', 'template', 'extern', 'static_assert',
])

/**
 * 行首是这些词时只允许具名模式命中，不用通用兜底。
 *
 * `typedef` 必须走这条路：`typedef struct Foo {` 是真正的结构体定义（要认出来），
 * 而 `typedef int myint;` 没有花括号体、不是符号（要拒绝）。通用兜底分不开这两者，
 * 具名模式能——所以把它从 {@link CONTROL_KEYWORDS} 挪到这里。
 */
const GENERIC_BLOCKED_KEYWORDS = new Set(['typedef'])

/**
 * 匿名结构体的占位符号名。
 *
 * `typedef struct { ... } Name;` 里名字写在闭括号后面，声明头那一行没有名字。
 * 声明阶段先放这个占位，等 `enclosingBlock` 知道闭括号在哪一行，再用别名替换
 * （见 {@link resolveAlias}）。用可识别的前缀而不是空串，是为了让没找到别名的
 * 匿名结构体仍然有个诚实的标签，而不是冒充成有名字的符号。
 */
const ANONYMOUS_SYMBOL = '(anonymous)'

/**
 * `const x = (...)` 右边到底是箭头函数还是普通表达式。
 *
 * `=` 后面跟 `(` 有两种完全不同的东西：
 *   - `const search = (query: string): Promise<X> => ...`  箭头函数的参数表
 *   - `const workspace = (await h.registry.init(dir))!`    括号表达式
 *
 * 只靠"等号后是左括号"分不开。判据是括号里装的东西：参数表里只会出现标识符、
 * 类型标注、默认值和解构，不会出现 `await` / `new` / 字面量这类表达式关键字。
 * 参数表跨多行书写时，首行只剩一个 `(`，此时无法判断，按"是箭头函数"放行
 * ——放过一个真函数比漏掉它更糟，而跨行参数表在真实代码里很常见。
 *
 * @param {string} rest - 等号右侧的文本（已去掉行尾）。
 * @returns {boolean} 是否像箭头函数的参数表。
 */
function looksLikeArrowParams(rest) {
  const open = rest.indexOf('(')
  if (open === -1) return false
  // 从 `(` 开始配对，找到与它匹配的 `)`。不能取 lastIndexOf：右值本身可能带
  // 嵌套括号（`(fn(a).filter(x => y))`），那样会取到内层的。
  let depth = 0
  let close = -1
  for (let i = open; i < rest.length; i += 1) {
    const c = rest[i]
    if (c === '(') depth += 1
    else if (c === ')') {
      depth -= 1
      if (depth === 0) { close = i; break }
    }
  }
  // 括号没有在这一行闭合（跨行参数表）：放行。
  if (close === -1) return true
  // 最硬的判据：参数表闭合后（可能隔着返回类型标注）跟 `=>` 才是箭头函数。
  // `(await x)!`、`(fn(a).filter(...))` 闭合后跟的是 `!`、`.`、`;` 或行尾。
  const tail = rest.slice(close + 1).trim()
  if (/^(?::[^=]+)?=>/.test(tail)) return true
  // 闭合后还有别的内容（`!`、`.foo`、`;`）说明这是括号表达式，不是参数表。
  // 空尾例外：`const f = (a)` 这种不完整行仍按参数表处理，让调用方去数括号。
  if (tail.length > 0 && !tail.startsWith('{')) return false
  // 到这里是"括号闭合后就是行尾"。它可能是跨行参数表被截断，也可能是
  // `(fn(a).filter(x => y))` 这种整行完整的括号表达式。区别在于括号里有没有
  // 箭头或逗号分隔的形参：形参表里不会出现 `=>`，而回调式括号表达式会有。
  const inner = rest.slice(open + 1, close)
  if (/=>/.test(inner)) return false
  if (/(?:^|[^\w$])(?:await|yield|new|typeof|delete|void|this|super)\b/.test(inner)) return false
  return true
}

/**
 * `const x = ...` 的右值是不是函数。
 *
 * 只有右值以 `(` 开头时才需要确认——其余（`= function`、`= foo =>`、`= async (`）
 * 由正则本身已经排除了别的可能。
 *
 * @param {string} line - 源码行。
 * @returns {boolean} 是否像函数定义。
 */
function arrowAssignmentGuard(line) {
  const assign = line.indexOf('=')
  if (assign === -1) return true
  // `=>` 不是赋值；`const f = a => b` 的右值是标识符，不需要确认。
  const rest = line.slice(assign + 1).trimStart()
  if (!rest.startsWith('(')) return true
  return looksLikeArrowParams(rest)
}

/**
 * 按语言分组的声明模式。
 *
 * 每条模式第一个捕获组是符号名（或用 `symbol` 字段直接给名字）。组内顺序即优先级。
 *
 * 按语言分组是刻意的：早先把所有语言的模式摊在一个列表里按顺序试，于是
 * `struct Foo* get(void)` 会被 Rust 的 struct 模式抢走、`void f(x);` 要靠行尾分号
 * 才躲得开 C 的规则——每种语言都得为别的语言的写法设防。分组之后，只有本语言的
 * 模式参与匹配，这些互相设防的约束就不再需要。
 *
 * `generic: true` 表示该语言允许"返回类型 + 名字 + ("的通用兜底（C 系与 JS 的函数
 * 定义）；关掉它的语言（Python、Go、Rust）只认显式关键字。
 */
const LANGUAGE_PATTERNS = {
  js: [
    { re: /(?:^|\s)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/, kind: 'function' },
    { re: /(?:^|\s)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/, kind: 'function', guard: arrowAssignmentGuard },
    { re: /^\s*(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/, kind: 'method' },
    { re: /(?:^|\s)(?:export\s+)?(?:default\s+)?class\s+(?!extends\b)([A-Za-z_$][\w$]*)/, kind: 'class' },
    { re: /(?:^|\s)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*class\b/, kind: 'class' },
  ],
  ts: [
    { re: /(?:^|\s)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/, kind: 'function' },
    { re: /(?:^|\s)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/, kind: 'function', guard: arrowAssignmentGuard },
    { re: /^\s*(?:async\s+)?(?:get\s+|set\s+)?(?:static\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/, kind: 'method' },
    { re: /(?:^|\s)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(?!extends\b)([A-Za-z_$][\w$]*)/, kind: 'class' },
    { re: /(?:^|\s)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*class\b/, kind: 'class' },
    { re: /(?:^|\s)(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
    { re: /(?:^|\s)(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
    { re: /(?:^|\s)(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, kind: 'type' },
  ],
  // C：通用兜底打开（`int usb_init(int mode)` 没有关键字可依），
  // 结构体/enum/匿名 typedef 各自有专门模式。
  c: [
    { re: /^\s*(?:typedef\s+)?(?:struct|union)\s+([A-Za-z_]\w*)\s*\{/, kind: 'struct' },
    { re: /^\s*(?:typedef\s+)?enum\s+([A-Za-z_]\w*)\s*\{/, kind: 'enum' },
    { re: /^\s*typedef\s+(?:struct|union)\s*\{?\s*$/, kind: 'struct', symbol: ANONYMOUS_SYMBOL },
  ],
  cpp: [
    { re: /^\s*(?:typedef\s+)?(?:struct|union|class)\s+([A-Za-z_]\w*)\s*\{?/, kind: 'struct' },
    { re: /^\s*(?:typedef\s+)?enum\s+(?:class\s+)?([A-Za-z_]\w*)\s*\{?/, kind: 'enum' },
    { re: /^\s*typedef\s+(?:struct|union)\s*\{?\s*$/, kind: 'struct', symbol: ANONYMOUS_SYMBOL },
    { re: /^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct)\s+([A-Za-z_]\w*)/, kind: 'class' },
    // 限定名定义：`void Foo::bar() {`
    { re: /^\s*(?:[\w:<>,*&\s]+?\s+)?((?:[A-Za-z_]\w*::)+~?[A-Za-z_]\w*)\s*\(/, kind: 'function' },
  ],
  go: [
    { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/, kind: 'type' },
  ],
  rust: [
    { re: /^\s*(?:pub\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:pub\s+)?(?:unsafe\s+)?impl\b(?:\s*<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_]\w*)/, kind: 'impl' },
    { re: /^\s*(?:pub\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/, kind: 'trait' },
    // 名字后允许 `{`、`;`、`<`、`(`（元组结构）或行尾（单元结构），Rust 的 struct
    // 不要求花括号同行。不再需要为 C 的 `struct Foo* get(void)` 设防——那条只会
    // 出现在 C 的分支里。
    { re: /^\s*(?:pub\s+)?struct\s+([A-Za-z_]\w*)\s*(?:[{;<(]|$)/, kind: 'struct' },
    { re: /^\s*(?:pub\s+)?enum\s+([A-Za-z_]\w*)\s*(?:[{;<]|$)/, kind: 'enum' },
    { re: /^\s*(?:pub\s+)?(?:type)\s+([A-Za-z_]\w*)/, kind: 'type' },
    { re: /^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)/, kind: 'module' },
  ],
  python: [
    { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*class\s+(?!extends\b)([A-Za-z_]\w*)/, kind: 'class' },
  ],
  ruby: [
    { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/, kind: 'function' },
    { re: /^\s*(?:class|module)\s+([A-Z][\w:]*)/, kind: 'class' },
  ],
  java: [
    { re: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|final\s+|abstract\s+)*(?:class|interface|enum|record)\s+(?!extends\b)([A-Za-z_]\w*)/, kind: 'class' },
  ],
  kotlin: [
    { re: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|open\s+|abstract\s+|sealed\s+|data\s+|enum\s+)*(?:class|interface|object)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:private\s+|public\s+|internal\s+|protected\s+|inline\s+|suspend\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)/, kind: 'function' },
  ],
  csharp: [
    { re: /^\s*(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|sealed\s+|abstract\s+|partial\s+)*(?:class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  swift: [
    { re: /^\s*(?:public\s+|private\s+|internal\s+|fileprivate\s+|open\s+|final\s+)*(?:class|struct|enum|protocol|extension)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:public\s+|private\s+|internal\s+|fileprivate\s+|open\s+|static\s+|class\s+|override\s+|mutating\s+)*func\s+([A-Za-z_]\w*)/, kind: 'function' },
  ],
  php: [
    { re: /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?([A-Za-z_]\w*)/, kind: 'function' },
  ],
  scala: [
    { re: /^\s*(?:case\s+)?(?:class|object|trait|enum)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:private\s+|protected\s+|final\s+|override\s+)*def\s+([A-Za-z_]\w*)/, kind: 'function' },
  ],
  dart: [
    { re: /^\s*(?:abstract\s+|sealed\s+|base\s+|final\s+)*class\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:static\s+|Future<[^>]*>\s+|void\s+|int\s+|String\s+)*([A-Za-z_]\w*)\s*\([^)]*\)\s*(?:async\s*)?\{\s*$/, kind: 'function' },
  ],
  groovy: [
    { re: /^\s*(?:public\s+|private\s+|protected\s+|static\s+|abstract\s+|final\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:(?:public|private|protected|static|final)\s+)*(?:def|void|int|String|boolean)\s+([A-Za-z_]\w*)\s*\(/, kind: 'function' },
  ],
  solidity: [
    { re: /^\s*(?:abstract\s+)?(?:contract|library|interface)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*function\s+([A-Za-z_]\w*)/, kind: 'function' },
  ],
  nim: [
    { re: /^\s*(?:proc|func|method|template|macro|iterator)\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:type\s+)?([A-Z]\w*)\*?\s*=\s*(?:ref\s+)?object\b/, kind: 'type' },
  ],
  coffee: [
    { re: /^\s*([A-Za-z_]\w*)\s*[:=]\s*(?:\([^)]*\)\s*)?(?:->|=>)/, kind: 'function' },
    { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
}

/** 哪些语言允许"返回类型 + 名字 + ("的通用兜底。 */
const GENERIC_LANGUAGES = new Set(['c', 'cpp', 'js', 'ts', 'java', 'csharp', 'dart', 'groovy', 'swift', 'scala', 'php', 'solidity'])

/**
 * 语句前缀词：出现在行首时，后面跟 `名字(` 的是**调用**而不是声明。
 *
 * `await tryLockExclusive(fd);` 会被通用兜底读成「返回类型 await + 名字
 * tryLockExclusive」，一个 await 调用于是变成一个"函数"——真实代码里这类行比定义多
 * 得多，误判会让 overview 里出现大量同名重复符号。`return`/`throw`/`yield` 同理。
 *
 * 与 {@link CONTROL_KEYWORDS} 分开：这些不是控制流分支，而是"这行是表达式语句"的
 * 标志，判据是行首词而不是整行结构。
 */
const STATEMENT_PREFIXES = new Set([
  'await', 'return', 'throw', 'yield', 'void', 'delete', 'typeof',
  'super', 'this', 'import', 'export',
])

/**
 * C 系语言里以这些词开头的行是表达式语句，不是声明。
 *
 * 与 {@link STATEMENT_PREFIXES} 分开，是因为两张表确实不同：`void`/`new`/`delete`
 * 在 JS 里是语句前缀，在 C 里是常见的返回类型或运算符；`return`/`goto` 在 C 里才是
 * 关键字。按语言各用一张表，就不必为对方的写法设防。
 */
const C_STATEMENT_PREFIXES = new Set([
  'return', 'goto', 'break', 'continue', 'delete', 'new',
])

/**
 * 其他语言的声明关键字。
 *
 * 通用兜底只看"类型 + 名字 + ("的形状，会把 `def compute(x):`、`fn render(` 这类
 * 别语言的声明头也认下来。这些词在本语言的具名模式里没有位置，所以一旦行首是它们，
 * 就说明这一行属于别的语言，不该由本语言解释。
 */
const FOREIGN_DECLARATION_KEYWORDS = new Set([
  'def', 'fn', 'func', 'sub', 'proc',
])

/**
 * 声明**头**的通用兜底：返回类型 + 名字 + 左括号。
 *
 * 不要求参数表在本行闭合。折行签名（`int f(int a,` 换行写 `int b)`）在真实代码里
 * 很常见，要求整行完整会让这些函数找不到边界，进而静默地挂到相邻函数上。
 *
 * 返回类型是**必需**的捕获组，这一条约束同时排除了两种误判：行首直接 `foo(x)` 的
 * 调用，以及 `Foo::Foo(` 之外没有返回类型的裸名字。
 */
const HEAD_PATTERN = /^\s*((?:[A-Za-z_][\w:<>,*&\[\]]*[\s*&]+)+)((?:[A-Za-z_]\w*::)*[A-Za-z_~]\w*)\s*\(/

/**
 * 对象字面量成员：`key: value`、`key: value(`、`key: () =>`。
 *
 * 这类行会骗过通用兜底——`env: childEnvironment(),` 里的 `env` 有"返回类型"的
 * 外形，`childEnvironment` 有"名字 + 左括号"的外形，于是一个属性赋值被当成函数
 * 定义。冒号在标识符之后紧跟的是成员/类型标注，不是 C 风格函数声明。
 */
const OBJECT_MEMBER_PATTERN = /^\s*[A-Za-z_$][\w$]*\s*:\s/

/**
 * C++ 构造函数 / 析构函数的声明头：只有类限定名，没有返回类型。
 */
const CONSTRUCTOR_PATTERN = /^\s*((?:[A-Za-z_]\w*::)+~?[A-Za-z_]\w*)\s*\(/

/**
 * 判断一个扩展名属于哪个语言族。
 * @param {string} extension - 小写扩展名（含点）。
 * @returns {'brace'|'indent'|'unknown'} 语言族。
 */
export function languageFamily(extension) {
  if (BRACE_EXTENSIONS.has(extension)) return 'brace'
  if (INDENT_EXTENSIONS.has(extension)) return 'indent'
  return 'unknown'
}

/**
 * 从文件路径取小写扩展名。
 * @param {string} path - 文件路径（任意分隔符）。
 * @returns {string} 含点的扩展名；没有扩展名时为空串。
 */
export function extensionOf(path) {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const base = slash === -1 ? path : path.slice(slash + 1)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot).toLowerCase()
}

/**
 * 取一行的首词，用于排除控制语句。
 * @param {string} line - 源码行。
 * @returns {string|undefined} 首词；行首不是标识符时为 undefined。
 */
function firstWord(line) {
  const trimmed = line.trimStart()
  const match = /^[A-Za-z_]\w*/.exec(trimmed)
  return match?.[0]
}

/**
 * 判断一行是不是以分号收束的语句（忽略行尾注释）。
 *
 * 用来区分 `void f(int)`（C 函数定义的头部，后面跟 `{`）与 `void f(x);`
 * （JS 表达式语句）。注释要先剥掉，否则 `void f(a); /* c *&#47;` 会被判成非语句。
 *
 * @param {string} line - 源码行。
 * @returns {boolean} 去掉注释后是否以 `;` 结尾。
 */
function endsStatement(line) {
  const withoutComments = line.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '')
  return withoutComments.trimEnd().endsWith(';')
}

/**
 * 判断一行是否是声明，并取回符号名与种类。
 *
 * 只在本语言的分支里匹配：C 的 `struct Foo* get(void)` 不会被 Rust 的 struct 模式
 * 认走，JS 的 `void f(x);` 也不必为 C 的 `void f(int)` 设防。语言由扩展名决定
 * （见 {@link languageOf}），调用方负责传进来。
 *
 * @param {string} line - 源码行。
 * @param {string|null} language - 语言标识；`null` 表示不做符号探测，一律返回 null。
 * @returns {{symbol: string, kind: string}|null} 不是声明时为 null。
 */
export function declarationOf(line, language = null) {
  // 没有语言就没有规则可用：宁可退回上下文窗口，也不要拿别的语言的语法去猜。
  if (language === null) return null
  const patterns = LANGUAGE_PATTERNS[language]
  if (patterns === undefined) return null

  const word = firstWord(line)
  if (word !== undefined && CONTROL_KEYWORDS.has(word)) return null
  // `#define`、预处理指令、纯注释行不参与。
  const trimmed = line.trimStart()
  if (trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*')) return null

  for (const { re, kind, symbol, guard } of patterns) {
    const match = re.exec(line)
    if (match === null) continue
    // `guard` 做正则之外的语义确认：有些形态正则可以匹配，但要看内容才判得准。
    if (guard !== undefined && !guard(line, match)) continue
    // 模式可以自带符号名（匿名结构体这类没有捕获组的），否则取第一个捕获组。
    if (symbol !== undefined) return { symbol, kind }
    if (match[1] !== undefined) return { symbol: match[1], kind }
  }

  if (!GENERIC_LANGUAGES.has(language)) return null
  // 这些词开头的行只允许具名模式命中：通用兜底分不清 `typedef struct Foo {`（是符号）
  // 与 `typedef int myint;`（不是符号）。
  if (word !== undefined && GENERIC_BLOCKED_KEYWORDS.has(word)) return null
  // 行首是**别的语言**的关键字时不做通用兜底。否则 C 的"类型 + 名字 + ("会
  // 把 `def compute(x):` 认成返回类型为 def 的函数。这些词在本语言的具名模式
  // 阶段匹配不到，落到这里就说明它不该被认。
  if (word !== undefined && FOREIGN_DECLARATION_KEYWORDS.has(word)) return null
  // 对象字面量成员会同时骗过通用兜底的两半：冒号后跟值不是函数声明。
  if (OBJECT_MEMBER_PATTERN.test(line)) return null
  // 语句前缀词开头的是表达式语句（`await f(x);`），不是声明头。
  // 用哪张表由语言决定：`void` 在 JS 里是语句前缀，在 C 里是返回类型。
  const prefixes = language === 'c' || language === 'cpp' ? C_STATEMENT_PREFIXES : STATEMENT_PREFIXES
  if (word !== undefined && prefixes.has(word)) return null
  // JS/TS 的 `const`/`let`/`var` 是变量声明，不是"返回类型 + 名字 + ("。
  // 放它们进通用兜底，`const X: readonly (A | B)[] = [...]` 会被认成名字叫
  // `readonly` 的函数。真正的函数定义已由上面的箭头函数模式认走了。
  if ((language === 'js' || language === 'ts') && word !== undefined
    && (word === 'const' || word === 'let' || word === 'var')) return null
  const head = HEAD_PATTERN.exec(line)
  if (head?.[2] !== undefined) return { symbol: head[2], kind: 'function' }
  const constructor = CONSTRUCTOR_PATTERN.exec(line)
  if (constructor?.[1] !== undefined) return { symbol: constructor[1], kind: 'function' }
  return null
}

/**
 * 数一条从 `startIndex` 开始的花括号块到哪一行结束。
 *
 * 逐字符扫描并跳过字符串与行注释，否则 `"{"` 字面量或注释里的括号会让深度错位。
 * 这是本文件里最容易出错的地方，所以单独成函数并带最小复现测试。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number} startIndex - 0 基起始行（声明头所在行）。
 * @returns {number} 0 基结束行；未闭合时返回最后一行。
 */
export function braceEnd(lines, startIndex) {
  let depth = 0
  let opened = false
  let inBlockComment = false
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index]
    let inString = null
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i]
      const next = line[i + 1]
      if (inBlockComment) {
        if (char === '*' && next === '/') { inBlockComment = false; i += 1 }
        continue
      }
      if (inString !== null) {
        if (char === '\\') { i += 1; continue }
        if (char === inString) inString = null
        continue
      }
      if (char === '/' && next === '/') break
      if (char === '/' && next === '*') { inBlockComment = true; i += 1; continue }
      if (char === '"' || char === "'" || char === '`') { inString = char; continue }
      if (char === '{') { depth += 1; opened = true; continue }
      if (char === '}') {
        depth -= 1
        if (opened && depth <= 0) return index
      }
    }
  }
  // 没有花括号体：声明式（TypeScript interface 成员、C 原型）退化为从起始行到下一个
  // 顶格非空行之前，避免把整个文件当成一个块。
  if (!opened) {
    const baseIndent = lines[startIndex].length - lines[startIndex].trimStart().length
    for (let index = startIndex + 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.trim() === '') continue
      const indent = line.length - line.trimStart().length
      if (indent <= baseIndent) return index - 1
    }
    return lines.length - 1
  }
  return lines.length - 1
}

/**
 * 取一条缩进块的结束行。
 *
 * 基准缩进取**声明行的缩进**而不是首行的缩进：Python 的装饰器与多行 `def` 会让
 * 首行缩进不可靠，而 `def` 那一行的缩进才是函数体归属的判断基准。
 *
 * 同时覆盖两种缩进语言：
 *   - Python 型：块在缩进回落到基准时结束，结束行是最后一个更深缩进的行。
 *   - Ruby 型：块由与声明行同缩进的裸 `end` 收尾，那行 `end` 属于块内。
 * 两者用同一个扫描判断：遇到裸 `end` 就把它算进块；否则按缩进回落。
 * Python 不会出现裸 `end` 行，因此行为不变。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number} startIndex - 0 基起始行（`def`/`class` 所在行）。
 * @returns {number} 0 基结束行。
 */
export function indentEnd(lines, startIndex) {
  const baseIndent = lines[startIndex].length - lines[startIndex].trimStart().length
  let last = startIndex
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (indent > baseIndent) { last = index; continue }
    // 裸 `end`（可带注释）是 Ruby/Elixir 型块的收尾，包含这一行。
    // 限制为整行只有 `end`，避免把 `end = 1` 这类赋值当成块尾。
    if (/^end\b\s*(?:#.*)?$/.test(line.trim())) return index
    return last
  }
  return last
}

/**
 * 判断某一行是否可能是注释，用于"向上找声明头"时跳过。
 * @param {string} line - 源码行。
 * @returns {boolean} 整行是注释或空行时为 true。
 */
function isSkippable(line) {
  const trimmed = line.trim()
  if (trimmed === '') return true
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
    || trimmed.startsWith('#') || trimmed.startsWith('--')
}

/**
 * 找"包含第 `target` 行的符号块"。
 *
 * 策略：从命中行向上找最近的声明头；找到后从该声明头向下数到块结束；再确认命中
 * 行确实落在区间内。若向上找不到声明头（顶层代码、配置文件），返回 null，由调用
 * 方退回"上下文窗口"。
 *
 * 向上找时**不舍弃**命中行本身是声明头的情形：搜函数名定义时，命中行就是块开始。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number} target - 0 基命中行下标。
 * @param {string} family - 语言族，决定块结束的算法（`brace` / `indent`）。
 * @param {{maxLookback?: number, language?: string|null}} [options] - `maxLookback` 限制
 *   向上搜索的行数；`language` 选定声明模式组（见 {@link languageOf}）。
 * @returns {{startIndex: number, endIndex: number, symbol: string, kind: string, matchedBy: 'declaration'|'enclosing'}|null} 块范围；无符号时为 null。
 */
export function enclosingBlock(lines, target, family, options = {}) {
  const maxLookback = options.maxLookback ?? 200
  const floor = Math.max(0, target - maxLookback)
  const language = options.language ?? null

  // 命中行自己可能就是声明头（搜定义）。
  const own = declarationOf(lines[target], language)
  if (own !== null) {
    const endIndex = family === 'indent' ? indentEnd(lines, target) : braceEnd(lines, target)
    const named = own.symbol === ANONYMOUS_SYMBOL
      ? resolveAlias(lines, endIndex, own)
      : own
    return { startIndex: target, endIndex, symbol: named.symbol, kind: named.kind, matchedBy: 'declaration' }
  }

  for (let index = target - 1; index >= floor; index -= 1) {
    if (isSkippable(lines[index])) continue
    const decl = declarationOf(lines[index], language)
    if (decl === null) continue
    const endIndex = family === 'indent' ? indentEnd(lines, index) : braceEnd(lines, index)
    // 命中行必须真的在这个块里；否则说明这个声明是同层的前一个兄弟，继续向上。
    if (endIndex < target) continue
    const named = decl.symbol === ANONYMOUS_SYMBOL ? resolveAlias(lines, endIndex, decl) : decl
    return { startIndex: index, endIndex, symbol: named.symbol, kind: named.kind, matchedBy: 'enclosing' }
  }
  return null
}

/**
 * 给匿名结构体找到真实名字。
 *
 * `typedef struct { ... } Diskio_drvTypeDef;` 的名字在闭括号那一行。取不到时保留
 * 占位名，让结果诚实地说"这是个匿名结构体"，而不是编一个名字出来。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {number} endIndex - 0 基闭括号行。
 * @param {{symbol: string, kind: string}} decl - 原声明（符号名为占位值）。
 * @returns {{symbol: string, kind: string}} 用别名替换后的声明。
 */
function resolveAlias(lines, endIndex, decl) {
  const closing = lines[endIndex]
  if (closing === undefined) return decl
  // 闭括号后可跟若干个声明符（`} A, *B;`），取第一个名字作代表。
  const match = /^\s*\}\s*\**\s*([A-Za-z_]\w*)/.exec(closing)
  return match?.[1] === undefined ? decl : { symbol: match[1], kind: decl.kind }
}

/**
 * 列出文件里的顶层与次层符号，供 `overview` 视图给出结构地图。
 *
 * 只认能解析出声明头的行，并跳过落在已收纳块内部的重复声明推断，因此结果是
 * "大致结构"而不是完整语法树。缩进语言按缩进层级判断嵌套。
 *
 * @param {string[]} lines - 文件全部行。
 * @param {string} family - 语言族（`brace` / `indent`）。
 * @param {{maxSymbols?: number, language?: string|null}} [options] - `maxSymbols` 限制
 *   返回条数；`language` 选定声明模式组。
 * @returns {Array<{symbol: string, kind: string, startLine: number, endLine: number, depth: number}>} 符号列表。
 */
export function outline(lines, family, options = {}) {
  const maxSymbols = options.maxSymbols ?? 400
  const language = options.language ?? null
  const found = []
  for (let index = 0; index < lines.length; index += 1) {
    if (found.length >= maxSymbols) break
    if (isSkippable(lines[index])) continue
    const decl = declarationOf(lines[index], language)
    if (decl === null) continue
    const endIndex = family === 'indent' ? indentEnd(lines, index) : braceEnd(lines, index)
    // 一个只有一两行的"符号"多半是误判（变量赋值、宏），跳过。
    if (endIndex <= index && decl.kind === 'function' && !/\{\s*$/.test(lines[index])) continue
    const indent = lines[index].length - lines[index].trimStart().length
    found.push({
      symbol: decl.symbol,
      kind: decl.kind,
      startLine: index + 1,
      endLine: endIndex + 1,
      depth: indent,
    })
    // 花括号语言里跳到块结束后继续，避免把类的方法当成顶层符号重复收纳。
    index = endIndex
  }
  return found
}
