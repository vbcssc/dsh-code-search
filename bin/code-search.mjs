#!/usr/bin/env node
/**
 * `code-search` 命令行入口。
 *
 * 逻辑都在 `src/cli.js`：这里只负责把进程的 argv 递进去、把结果写出去。
 */
import { runCli } from '../src/cli.js'

const { exitCode, stdout, stderr } = await runCli(process.argv.slice(2))
if (stdout.length > 0) process.stdout.write(stdout)
if (stderr.length > 0) process.stderr.write(stderr)
process.exitCode = exitCode
