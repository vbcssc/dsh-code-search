# dsh-code-search

独立的 DeepSeek Harness 插件：把代码搜索的**返回单位从「行」换成「块」**。

`grep` 命中的是一行，模型看到 `const record = session.lookup(token)` 时不知道它在哪个函数里、同函数还有几处命中、函数签名是什么。于是它只能发第二次 `read` 去猜行号，或者退化成 `sed -n '100,160p'` 手工截段——这就是"管中窥豹"的来源，不是模型懒。

`code_search` 一次调用返回**包含命中行的完整函数/类体**：

```
packages/core/tools/src/schema.ts:555-633 (defineTool, function)
 555★export function defineTool<const S extends ParameterSchemaSpec, const O extends ValueSchemaSpec>(
 556   options: DefineToolOptions<S, O>,
...
 633 }
```

同样的搜索，`rg` 给 98 字节一行，`code_search` 给 4356 字节的完整函数体。同一次调用里，模型拿到的是可据以直接修改的完整上下文，而不是一个待确认的坐标。

## 它解决的四件事

1. **视野** —— 命中行向上归到最近的声明头，向下数到配对闭括号。整个函数一次给全。
2. **归并** —— 同一函数内的多处命中合成一个块，只出现一次。`grep` 会给 5 条互不相干的记录。
3. **位置感** —— 每行带真实行号，块头是 `path:start-end (symbol, kind)`，可以直接据此 `edit`。
4. **全貌** —— `view: "overview"` 先给命中文件的符号地图（名字 + 行范围），不含正文，用于决定读哪一块。

## 两档视野

| `view` | 返回 | 用在什么时候 |
|---|---|---|
| `blocks`（默认） | 完整代码块 + 真实行号，命中行标 `★` | 要理解或修改这段代码 |
| `overview` | 每个命中文件的符号表（种类 / 名字 / 行范围）；无符号文件改列命中行原文 | 还不确定哪个文件负责这段行为 |

## 语言支持

先由扩展名判定语言，再**只用该语言的规则**去找符号。不同语言之间互不干扰：C 的
`struct Foo* get(void)` 不会被 Rust 的 struct 规则认走，JS 的 `void f(x);` 也不必
和 C 的 `void f(int)` 互相设防。

分层是两件事：

| 层 | 决定什么 | 实现 |
|---|---|---|
| 语言族 | 块**边界**怎么算 | `brace`：配对花括号，跳过字符串与注释<br>`indent`：缩进回落；遇裸 `end` 算进块（覆盖 Ruby 型） |
| 语言 | 声明**头**怎么认 | 每种语言一组独立模式（`src/symbols.js` 的 `LANGUAGE_PATTERNS`） |

| 语言 | 扩展名 | 边界族 | 认哪些声明 |
|---|---|---|---|
| C | `.c .h .m .mm` | brace | `struct`/`enum`/union/匿名 typedef；函数靠"返回类型 + 名字 + (" |
| C++ | `.cc .cpp .cxx .hpp .hh .inl .ipp` | brace | 同上，加 `class`、模板、`Foo::bar` 限定名 |
| JavaScript | `.js .mjs .cjs .jsx` | brace | `function`、箭头函数、类、对象方法简写 |
| TypeScript | `.ts .tsx .mts .cts` | brace | 同上，加 `interface`、`type`、`enum` |
| Go | `.go` | brace | `func`（含方法接收者）、`type X struct/interface` |
| Rust | `.rs` | brace | `fn`/`impl`/`trait`/`struct`（含元组与单元结构）/`enum`/`type`/`mod` |
| Python | `.py .pyi` | indent | `def`、`class` |
| Ruby | `.rb .rake` | indent | `def`、`class`、`module` |
| Java | `.java` | brace | `class`/`interface`/`enum`/`record` |
| Kotlin | `.kt .kts` | brace | `class`/`interface`/`object`、`fun` |
| C# | `.cs` | brace | `class`/`interface`/`enum`/`record`/`struct` |
| Swift | `.swift` | brace | `class`/`struct`/`enum`/`protocol`/`extension`、`func` |
| PHP | `.php` | brace | `class`/`interface`/`trait`/`enum`、`function` |
| Scala | `.scala` | brace | `class`/`object`/`trait`、`def` |
| Dart | `.dart` | brace | `class`；函数靠通用兜底 |
| Groovy | `.groovy` | brace | `class`/`interface`/`trait`、`def` |
| Solidity | `.sol` | brace | `contract`/`library`/`interface`、`function` |
| Nim | `.nim` | indent | `proc`/`func`/`method` 等、`type X = object` |
| CoffeeScript | `.coffee` | indent | `name = (args) ->`、`class` |
| 其他 | 任意 | — | 不做符号探测，退回命中行上下 5 行 |

实测已确认可正确扩展成完整函数体：TypeScript、Python、Go、Java、Kotlin、C、PHP、
Rust、Ruby。

## 参数

| 参数 | 说明 |
|---|---|
| `pattern` | ripgrep 正则，必填 |
| `path?` | 文件或目录，省略时用会话工作目录 |
| `include?` | 单个正向 glob，如 `*.ts`、`*.{js,jsx}`；不接受列表与 `!` 否定 |
| `view?` | `blocks`（默认）或 `overview` |
| `fixedStrings?` | 把 `pattern` 当字面量而不是正则 |
| `caseSensitive?` | 省略时区分大小写（rg 默认）；`false` 忽略大小写；`true` 强制区分 |
| `maxBlockLines?` | 覆盖配置里的单块行数上限。读超大类或长函数、要拿全文时调大它 |

## 命令行用法（不用 dsh 也能跑）

同一套代码也能当普通命令用。`src/` 下的搜索与渲染逻辑零依赖、不碰 cordis，
`bin/code-search.mjs` 只补了子进程、文件读取和参数解析。

```sh
# 不安装，直接用
node /path/to/dsh-code-search/bin/code-search.mjs 'export function defineTool' src/

# 或装成 PATH 上的命令
npm link            # 在本包目录里执行，之后直接敲 code-search
```

```sh
code-search 'async function' packages/todo     # 命中扩展成完整函数体
code-search -i 'session_format_version' .      # 忽略大小写
code-search -g '*.ts' 'createServer' src/      # 只搜 TypeScript
code-search --overview 'todo_write' packages/  # 只看符号表，不返回正文
code-search --help                             # 全部选项
```

**退出码**（脚本依赖这个，和 `grep` 一致）：

| 码 | 含义 |
|---|---|
| `0` | 有命中，结果写到 stdout |
| `1` | 没命中，提示写到 stderr（stdout 保持为空） |
| `2` | 出错：参数错误、路径不存在、rg 未找到等 |

无命中时把提示放到 stderr 而不是 stdout，是为了 `code-search foo \| less` 这类管道不混进说明文字。

与插件相比少了两件事：没有 `caseSensitive` 的 `true`/`false` 三态（用 `-i` / `-s`），
也没有 `--json`（输出是给人读的）。其余参数语义与工具一致，因为共用 `args.js` 的校验。

## 安装（作为 dsh 插件）

需要 `rg` 可执行文件在 PATH 上（或用配置 `command` 指绝对路径）。插件不打包二进制。

```sh
# 1. link 进目标 profile
cd ~/.dsh/profiles/<profile>
node -e "require('fs').symlinkSync('D:/path/to/dsh-code-search','node_modules/dsh-code-search','junction')"

# 2. 在 profile 的 package.json 里加依赖与 bundle
#    dependencies: { "dsh-code-search": "link:D:/path/to/dsh-code-search" }
#    dsh.profile.bundles 里追加 "dsh-code-search"
```

桌面版（Electron）的 profile 由应用独占，`dsh plugin add` 装不进去，但手改上面两处即可，效果相同。

或手动挂载：在任意 patch 层写

```yaml
- insert:
    - id: code-search
      name: dsh-code-search
      config: {}
```

## 配置

### 指定 rg 路径

插件不打包 rg 二进制，默认用 PATH 上的 `rg`。要指向别的副本，在配置里写 `command`：

```yaml
- insert:
    - id: code-search
      name: dsh-code-search
      config:
        command: 'C:/tools/ripgrep/rg.exe'
```

`command` 接受两种形态：

| 写法 | 例子 | 说明 |
|---|---|---|
| PATH 裸命令名 | `rg` | 由子进程 seam 按 PATH 与 PATHEXT 解析 |
| 绝对路径 | `/usr/bin/rg`、`C:/tools/ripgrep/rg.exe`、`C:/tools/ripgrep/rg` | 直接使用 |

三点要注意：

- **Windows 上不带 `.exe` 也可以。** `C:/tools/ripgrep/rg` 会依次尝试 `rg`、`rg.exe`、`rg.com`。子进程 seam 本身对绝对路径不做 PATHEXT 展开，这层补全由插件完成。
- **相对路径（`./rg`、`tools/rg`）在加载时就被拒绝**，不会拖到第一次搜索才失败。请写绝对路径或裸命令名。
- **`.cmd`/`.bat` shim 用不了。** 无 shell 的子进程层 spawn 不了它们——npm 全局装 `rg` 得到的是 `.cmd`，那种情况请指向真实 `.exe`（`cargo`、`scoop`、`chocolatey`、或各发行版自带的二进制）。

解析失败时报 `NO_RIPGREP`，消息里会列出尝试过的候选路径。

### 全部配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `command` | `rg` | rg 可执行文件名或绝对路径 |
| `maxBlocks` | `40` | 单次调用内联返回的最大块数 |
| `maxBlockLines` | `400` | 单块正文行数上限，超出则保留声明头 + 命中附近并用省略标注断开。调用方可按次用同名参数覆盖 |
| `contextLines` | `5` | 命中不属于任何符号时，上下各取多少行 |
| `maxFiles` | `40` | 单次调用最多展开多少个文件 |
| `maxSymbolsPerFile` | `60` | `overview` 每文件最多列多少符号 |
| `rawOutputMaxBytes` | `20000000` | 原始 rg 输出上限，超出报 `OUTPUT_OVERFLOW` |
| `timeoutMs` | `30000` | 工具调用协作超时 |
| `graceMs` | `3000` | 子进程终止升级宽限期 |
| `stderrMaxBytes` | `65536` | stderr 诊断尾段上限 |
| `systemPromptSection` | `false` | 额外注入一段 system-prompt 引导。默认关闭：用法已完整写在工具描述里，模型每次请求都读到 |

## 错误码

`INVALID_PATTERN`（正则/glob 被 rg 拒绝）、`SEARCH_FAILED`（起不来、不可读、被信号杀）、`OUTPUT_OVERFLOW`（原始输出超限）、`ABORTED`（超时或取消）、`INVALID_ARGS`（参数不合法）、`NO_RIPGREP`（找不到 rg）。

坏模式**不当作无命中**——语法错误必须报错，否则模型会以为代码里没有这段东西。

## 边界（这些是有意为之的取舍）

- **符号边界是启发式，不是语法分析。** 字符串里的花括号已跳过（含块注释），但模板字符串插值、宏拼接的声明仍可能让边界偏。每条结果带 `matchedBy` 说明这块是怎么定的：`declaration`（命中行本身是定义）、`enclosing`（归到外层符号）、`statement`（原样返回那条单行语句）、`context`（连语句边界都判断不了，退回上下文窗口）。
- **无符号命中以语句为锚，再向上下各扩 `contextLines` 行。** 顶层 import、常量赋值、测试回调里的一行，先判断它是否构成完整语句（括号在行内平衡、不以续行符号结尾），是则把那一条语句作为窗口中心，否则以命中行为中心；两种情形都向上下各扩 5 行，让模型看清这行前后接了什么。标记区分边界依据：`语句` 表示语句识别成功，`无符号` 表示连语句边界都判断不出。跨行语句（花括号 import、多行对象字面量、折行参数表）靠这 5 行覆盖，把一条语句切一半比多给几行上下文更糟。
- **返回类型可以带多个词，但只认标识符序列。** `static void f()`、`const char *f()`、`unsigned int f()` 都能识别；函数指针返回类型（`int (*f(void))(int)`）和属性宏前缀（`__attribute__((x)) void f()`）不保证。
- **`typedef` 结构体分两种形态。** 具名的 `typedef struct Foo {` 取 `Foo`；匿名的 `typedef struct { ... } Alias_t;` 名字在闭括号行上，由闭括号解析出 `Alias_t`。多个声明符（`} A, *B;`）只取第一个。取不到别名时显示 `(anonymous)`，不编造名字。非结构体的 `typedef int myint;` 不产生符号。
- **`void` 的两面按行尾分号区分。** C 里 `void f(int)` 是函数定义（后面跟 `{`），JS 里 `void f(x);` 是表达式语句。判据是去掉行尾注释后是否收在 `;` 上。
- **非代码文件退回上下文窗口。** `.patch`/`.md`/`.json` 不做符号探测——补丁里的 `+foo() {` 会骗过启发式，产出"看着像函数却不是"的块。
- **`overview` 只给顶层结构。** 类方法不单独列出，避免一个文件列出几十个方法把概览撑爆。
- **`overview` 对无符号文件改列命中行原文。** 文档、配置、以及符号识别失败的代码文件没有符号可列；只写「未检测到符号」会让模型知道有命中却不知道命中了什么，只能再调一次 `blocks`。因此这类文件直接给出命中行（带行号、标 `★`），但不返回上下文。单文件最多 10 条、单行最多 200 字符，超出只报数量——`pnpm-lock.yaml` 这类文件一个包名能命中几十处，全列会淹没概览。
- **单文件超过 4 MiB 时降级。** 命中位置仍然精确，块内容不展开。
- 不支持替换、多模式 OR、文件内容改写。

## 开发

```sh
npm test    # 35 项：符号检测 + 块聚合 + 真实 rg 端到端
```

`tests/integration.test.mjs` 用真实 `rg` 与真实临时工作区跑通，不 mock 任何一层——"块视野"这个承诺只有串起真实 rg、真实 fs、真实路径归一化之后才算成立。无 `rg` 时该文件自动跳过。

## 已验证 / 未验证

**已验证**：79 项测试全绿；`parameters` 与 `output.schema` 通过 harness 真实注册期校验器（`assertSupportedJsonSchema` / `assertObjectJsonSchema`）；在真实 harness 代码库上跑过 `blocks` 与 `overview`，并据此修掉了多处符号误判（对象成员、语句调用、`class extends`、嵌套块重叠）。真实 LLM 会话中已确认模型能发现、调用并正确使用本工具，包括 `caseSensitive` 三态与错误码可见性。

**CLI 已验证**：`node bin/code-search.mjs` 与 `npm link` 后的 `code-search` 命令均在 Git Bash 下实测通过；`0/1/2` 退出码、`stdout`/`stderr` 分流、`-i`、`-g`、`--overview` 各有测试覆盖。

**未验证**：CLI 未在 Linux / macOS 上实测（代码里没有平台特定分支，但只跑过 Windows）。
