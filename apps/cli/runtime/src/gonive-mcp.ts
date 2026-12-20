#!/usr/bin/env node

if (process.argv.length === 2) {
  await import('./main');
} else {
  await import('./cli');
}

export {};
