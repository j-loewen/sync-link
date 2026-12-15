import { describe, expect, it } from 'vitest';
import { COLUMN_MODES, SYNC_DIRECTIONS } from '@sync-link/protocol';
import { acceptsFromClient, allowedModes, effectiveDirection, sendsToClient } from '../src';

describe('column modes', () => {
  it('inherit follows the table', () => {
    for (const direction of SYNC_DIRECTIONS) expect(effectiveDirection({ direction }, { mode: 'inherit' })).toBe(direction);
  });

  it('never widen the table direction', () => {
    for (const direction of SYNC_DIRECTIONS) {
      for (const mode of allowedModes(direction)) {
        const eff = effectiveDirection({ direction }, { mode });
        if (sendsToClient(eff)) expect(sendsToClient(direction)).toBe(true);
        if (acceptsFromClient(eff)) expect(acceptsFromClient(direction)).toBe(true);
      }
    }
  });

  it('allow everything in two-way tables', () => {
    expect(allowedModes('twoWay')).toEqual([...COLUMN_MODES]);
    expect(allowedModes('serverToClient')).toEqual(['inherit', 'readOnly']);
    expect(allowedModes('clientToServer')).toEqual(['inherit', 'clientOwned']);
  });
});
