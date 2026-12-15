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

  it('reads the live poll interval and the retention days', () => {
    expect(loadConfig({}).livePollMs).toBe(2000);
    expect(loadConfig({ LIVE_POLL_SECONDS: '0.25' }).livePollMs).toBe(250);
    expect(() => loadConfig({ LIVE_POLL_SECONDS: '0' })).toThrow(/LIVE_POLL_SECONDS/);
    expect(loadConfig({}).syncLogDays).toBe(30);
    expect(loadConfig({ TRACKING_KEEP_DAYS: '7' }).trackingKeepDays).toBe(7);
    expect(() => loadConfig({ SYNC_LOG_DAYS: '1.5' })).toThrow(/SYNC_LOG_DAYS/);
  });

  it('refuses a port that is not a number', () => {
    expect(() => loadConfig({ SYNC_PORT: 'abc' })).toThrow(/SYNC_PORT/);
  });
});
