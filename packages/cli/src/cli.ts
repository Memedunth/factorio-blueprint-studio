#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { isMainThread } from 'node:worker_threads';
import { main } from './main.js';
import { serveMcp } from './mcp/server.js';
import { runToolThread } from './mcp/toolThread.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

// The MCP server starts this same file again as the thread that runs its tools.
if (!isMainThread) runToolThread();
else process.exitCode = await main(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  stdin: () => text(process.stdin),
  version,
  serveMcp: () => serveMcp(version, new URL(import.meta.url))
});
