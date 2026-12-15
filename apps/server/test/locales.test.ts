import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../../web/src/locales/en.json';

const WEB_SRC = path.resolve(__dirname, '../../web/src');

function flatten(obj: object, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) => (typeof v === 'object' && v ? flatten(v as object, `${prefix}${k}.`) : [`${prefix}${k}`]));
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** Keys written out in the web app: t('a.b'), labelKey: 'a.b'. */
function usedKeys(): Set<string> {
  const keys = new Set<string>();
  for (const file of sourceFiles(WEB_SRC)) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\bt\(\s*'([a-zA-Z0-9_.]+)'/g)) keys.add(m[1]!);
    for (const m of src.matchAll(/labelKey:\s*'([a-zA-Z0-9_.]+)'/g)) keys.add(m[1]!);
  }
  return keys;
}

/** i18next plural forms: t('x', { count }) uses x_one, x_other, ... */
const PLURAL = /_(zero|one|two|few|many|other)$/;

describe('web texts (locales/en.json)', () => {
  const defined = new Set(flatten(en).map((k) => k.replace(PLURAL, '')));
  const used = usedKeys();

  it('has every key the web app uses', () => {
    expect([...used].filter((k) => !defined.has(k))).toEqual([]);
  });

  it('has the "other" form of every plural', () => {
    const keys = flatten(en);
    const plurals = new Set(keys.filter((k) => PLURAL.test(k)).map((k) => k.replace(PLURAL, '')));
    expect([...plurals].filter((k) => !keys.includes(`${k}_other`))).toEqual([]);
  });

  it('has no unused keys (errors.* are looked up by the server error code)', () => {
    expect([...defined].filter((k) => !used.has(k) && !k.startsWith('errors.'))).toEqual([]);
  });
});
