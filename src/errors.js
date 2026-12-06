/**
 * 本插件自己的错误词表。
 *
 * 为什么不用 harness 的 `HarnessError`：外部插件在 profile 里解析不到
 * `@deepseek-ai/dsh-llm`，硬 import 会让插件加载失败。这里只要满足工具注册表对
 * 抛出值的两个要求——有稳定的 `code`、消息可直接展示给模型——就够上层路由。
 *
 * @module dsh-code-search/errors
 */

/**
 * 代码搜索的稳定错误码。
 *
 * - `INVALID_PATTERN` —— ripgrep 拒绝了正则或 glob。
 * - `SEARCH_FAILED` —— ripgrep 起不来、目标不可读、被信号杀死、输出畸形。
 * - `OUTPUT_OVERFLOW` —— 原始输出超过上限，或 seam 无法完整保留。
 * - `ABORTED` —— 工具超时或调用方取消。
 * - `INVALID_ARGS` —— 模型给的参数不合法（与 harness 的 `INVALID_ARGS` 同名）。
 * - `NO_RIPGREP` —— 解析不到 rg 可执行文件。
 *
 * @typedef {'INVALID_PATTERN'|'SEARCH_FAILED'|'OUTPUT_OVERFLOW'|'ABORTED'|'INVALID_ARGS'|'NO_RIPGREP'} CodeSearchErrorCode
 */

/**
 * 带稳定错误码的搜索失败。
 *
 * 消息里**内联**错误码（`[CODE]`）。工具结果把 `code` 放在结构化元数据里，而模型
 * 只看得到 `Error: <message>` 文本——不写进消息，模型就无从判断"是语法写错了还是
 * 没命中"，只能盲试。`code` 属性保留给上层路由与测试断言。
 */
export class CommandError extends Error {
  /**
   * @param {string} message - 可直接展示给模型的消息主体。
   * @param {CodeSearchErrorCode} code - 稳定错误码。
   * @param {ErrorOptions} [options] - 原始错误作为 `cause`。
   */
  constructor(message, code, options) {
    super(`[${code}] ${message}`, options)
    this.name = 'CommandError'
    this.code = code
  }
}

/**
 * 参数错误，单独成类以便工具层统一转成 `INVALID_ARGS`。
 */
export class ArgsError extends CommandError {
  /**
   * @param {string[]} issues - 逐条问题说明。
   */
  constructor(issues) {
    super(issues.join('; '), 'INVALID_ARGS')
    this.name = 'ArgsError'
    this.issues = issues
  }
}
