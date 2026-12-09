#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@kimino/core';
import { runCli } from './cli.js';

export const PACKAGE_NAME = '@kimino/cli' as const;
export const name = 'cli';

export function apply(_ctx: Context): void {
  // CLI host package orchestrates KiminoHost rather than mounting inside it
}

export * from './utils.js';
export * from './logger.js';
export * from './init.js';
export * from './ipc.js';
export * from './status.js';
export * from './daemon.js';
export * from './doctor.js';
export * from './launchd.js';
export * from './chat.js';
export * from './cli.js';

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const invokedPath = fs.realpathSync(path.resolve(entryArg));
    return selfPath === invokedPath;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCli(process.argv)
    .then((code) => {
      if (code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 1;
    });
}
