#!/usr/bin/env node
// `open` starts OpenCLI. macOS has an `open` of its own for files and addresses, so there anything
// with an argument goes to that one.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.length && process.platform !== 'win32' && existsSync('/usr/bin/open')) process.exit(spawnSync('/usr/bin/open', args, { stdio: 'inherit' }).status ?? 1);
await import('./opencli.js');
