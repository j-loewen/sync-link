import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

describe('config', () => {
  it('has two ports by default', () => {
    const config = loadConfig({});
    expect(config.adminPort).toBe(3000);
    expect(config.syncPort).toBe(3001);
  });

  it('refuses the same port twice', () => {
    expect(() => loadConfig({ ADMIN_PORT: '4000', SYNC_PORT: '4000' })).toThrow(/must differ/);
  });

  it('refuses a port that is not a number', () => {
    expect(() => loadConfig({ SYNC_PORT: 'abc' })).toThrow(/SYNC_PORT/);
  });
});
