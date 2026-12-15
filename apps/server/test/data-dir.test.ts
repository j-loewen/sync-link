import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDataDir } from '../src/data-dir';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-link-dd-'));
  dirs.push(d);
  return d;
};

describe('checkDataDir', () => {
  it('accepts a writable directory and leaves nothing behind', () => {
    const dir = tempDir();
    checkDataDir(path.join(dir, 'config.db'));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('creates a missing directory', () => {
    const dir = path.join(tempDir(), 'nested', 'data');
    checkDataDir(path.join(dir, 'config.db'));
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('explains what is wrong when the directory cannot be used', () => {
    // A file where the directory should be: cannot be created or written to.
    const blocker = path.join(tempDir(), 'data');
    fs.writeFileSync(blocker, '');
    expect(() => checkDataDir(path.join(blocker, 'config.db'))).toThrow(/Cannot write to the data directory .*data[\s\S]*uid 1000/);
  });

  it('ignores the in-memory database', () => {
    expect(() => checkDataDir(':memory:')).not.toThrow();
  });
});
