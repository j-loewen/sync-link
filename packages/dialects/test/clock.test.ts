import { describe, expect, it } from 'vitest';
import { DbClock } from '../src/clock';
import type { WriteSession } from '../src';

describe("the database server's clock", () => {
  it("moves the times the database recorded onto sync-link's clock", async () => {
    const clock = new DbClock(async () => Date.now() + 1200);
    await clock.measure();
    expect(clock.toLocal('2026-12-16T10:00:01.200Z')).toBe('2026-12-16T10:00:00.000Z');
    expect(clock.toLocal(null)).toBeNull();
    expect(clock.status({ tables: [{ lastChangeAt: '2026-12-16T10:00:01.200Z' }] } as never).tables[0]?.lastChangeAt).toBe('2026-12-16T10:00:00.000Z');
  });

  it('takes an offset within the round trip for none', async () => {
    const clock = new DbClock(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return Date.now() - 5;
    });
    await clock.measure();
    expect(clock.toLocal('2026-12-16T10:00:00.000Z')).toBe('2026-12-16T10:00:00.000Z');
  });

  it('measures again when the last measurement is old, keeping the last offset when that fails', async () => {
    let offset = 1000;
    let fail = false;
    const clock = new DbClock(async () => {
      if (fail) throw new Error('gone');
      return Date.now() + offset;
    }, 0);
    await clock.refresh();
    expect(clock.toLocal('2026-12-16T10:00:01.000Z')).toBe('2026-12-16T10:00:00.000Z');
    offset = -2000;
    await clock.refresh();
    expect(clock.toLocal('2026-12-16T10:00:00.000Z')).toBe('2026-12-16T10:00:02.000Z');
    fail = true;
    await clock.refresh();
    expect(clock.toLocal('2026-12-16T10:00:00.000Z')).toBe('2026-12-16T10:00:02.000Z');
  });

  it("gives write sessions' rows their change time on sync-link's clock, the rest of the session unchanged", async () => {
    const clock = new DbClock(async () => Date.now() + 60_000);
    await clock.measure();
    const calls: string[] = [];
    const session = {
      readRow: async () => ({ key: { columns: ['id'], values: [1] }, values: ['x'], changedAt: '2026-12-16T10:01:00.000Z' }),
      update: async () => void calls.push('update'),
    } as unknown as WriteSession;
    const local = clock.session(session);
    expect(await local.readRow({ schema: null, name: 't' }, [], [])).toMatchObject({ values: ['x'], changedAt: '2026-12-16T10:00:00.000Z' });
    await local.update({ schema: null, name: 't' }, { columns: [], values: [] }, []);
    expect(calls).toEqual(['update']);
  });
});
