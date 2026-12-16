import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deviceSchemaSchema, formatLogicalType, schemaDiffSchema, type DeviceSchema, type LogicalType, type WireValue } from '@sync-link/protocol';
import { applySchemaOps, checkWire } from '../src';

/** The conformance cases client libraries in other languages are tested against. */
const file = path.resolve(__dirname, '../../protocol/fixtures/schema-ops.json');
const fixture = JSON.parse(fs.readFileSync(file, 'utf8')) as { cases: { name: string; from: unknown; ops: unknown; resnapshot: unknown; to: unknown }[] };

const normalize = (s: DeviceSchema) =>
  [...s.tables].sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ ...t, columns: [...t.columns].sort((a, b) => a.name.localeCompare(b.name)) }));

describe('schema-ops.json', () => {
  it('has cases', () => expect(fixture.cases.length).toBeGreaterThan(5));

  for (const c of fixture.cases) {
    it(c.name, () => {
      const from = deviceSchemaSchema.parse(c.from);
      const to = deviceSchemaSchema.parse(c.to);
      const { ops } = schemaDiffSchema.parse({ ops: c.ops, resnapshot: c.resnapshot });
      expect(normalize(applySchemaOps(from, ops))).toEqual(normalize(to));
    });
  }
});

const values = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../protocol/fixtures/wire-values.json'), 'utf8')) as {
  cases: { type: LogicalType; valid: WireValue[]; invalid: WireValue[] }[];
};

describe('wire-values.json', () => {
  for (const c of values.cases) {
    it(formatLogicalType(c.type), () => {
      for (const v of c.valid) expect(checkWire(c.type, v), JSON.stringify(v)).toBeNull();
      for (const v of c.invalid) expect(checkWire(c.type, v), JSON.stringify(v)).not.toBeNull();
      expect(checkWire(c.type, null)).toBeNull();
    });
  }
});
