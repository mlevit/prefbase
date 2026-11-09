#!/usr/bin/env node
import { run } from "./run.js";

// process.exitCode, not process.exit(): a pipe on stdout is asynchronous, and exit() can cut a long answer off.
process.exitCode = await run(process.argv.slice(2), { env: process.env, stdin: process.stdin, stdout: process.stdout, stderr: process.stderr });
