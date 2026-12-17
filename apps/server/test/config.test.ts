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
    expect(loadConfig({}).liveCheckMs).toBe(300_000);
    expect(() => loadConfig({ LIVE_CHECK_SECONDS: '1' })).toThrow(/LIVE_CHECK_SECONDS/);
    expect(loadConfig({}).syncLogDays).toBe(30);
    expect(loadConfig({ TRACKING_KEEP_DAYS: '7' }).trackingKeepDays).toBe(7);
    expect(() => loadConfig({ SYNC_LOG_DAYS: '1.5' })).toThrow(/SYNC_LOG_DAYS/);
  });

  it('reads the web origins allowed on the sync API', () => {
    expect(loadConfig({}).syncCorsOrigins).toBe('*');
    expect(loadConfig({ SYNC_CORS_ORIGINS: 'none' }).syncCorsOrigins).toEqual([]);
    expect(loadConfig({ SYNC_CORS_ORIGINS: 'https://LocalHost/, app://localhost' }).syncCorsOrigins).toEqual(['https://localhost', 'app://localhost']);
    expect(() => loadConfig({ SYNC_CORS_ORIGINS: 'localhost' })).toThrow(/SYNC_CORS_ORIGINS/);
  });

  it('reads the target database settings, and keeps their mistakes as a readable error', () => {
    expect(loadConfig({}).targetDb).toBeUndefined();
    expect(loadConfig({ DB_TYPE: 'sqlite' }).targetDb).toEqual({ invalid: expect.stringMatching(/DB_FILE/) });
    expect(loadConfig({ DB_TYPE: 'db2' }).targetDb).toEqual({ invalid: expect.stringMatching(/sqlite, postgres, mysql, mssql, oracle/) });
    expect(loadConfig({ DB_TYPE: 'PostgreSQL', DB_HOST: 'db', DB_NAME: 'erp', DB_USER: 'sync', DB_PASSWORD: 'secret' }).targetDb).toEqual({
      type: 'postgres',
      url: null,
      host: 'db',
      port: 5432,
      database: 'erp',
      user: 'sync',
      password: 'secret',
      ssl: 'off',
      metaSchema: 'sync_link',
    });
    expect(loadConfig({ DB_TYPE: 'postgres', DB_URL: 'postgres://u:p@h/d', DB_SSL: 'true', DB_META_SCHEMA: 'public' }).targetDb).toMatchObject({
      url: 'postgres://u:p@h/d',
      ssl: 'on',
      metaSchema: 'public',
    });
    expect(loadConfig({ DB_TYPE: 'postgres' }).targetDb).toEqual({ invalid: expect.stringMatching(/DB_HOST/) });
    expect(loadConfig({ DB_TYPE: 'postgres', DB_HOST: 'db' }).targetDb).toEqual({ invalid: expect.stringMatching(/DB_NAME/) });
    expect(loadConfig({ DB_TYPE: 'postgres', DB_HOST: 'db', DB_NAME: 'erp', DB_PORT: 'x' }).targetDb).toEqual({ invalid: expect.stringMatching(/DB_PORT/) });
    expect(loadConfig({ DB_TYPE: 'postgres', DB_HOST: 'db', DB_NAME: 'erp', DB_SSL: 'maybe' }).targetDb).toEqual({ invalid: expect.stringMatching(/DB_SSL/) });
  });

  it('reads MySQL and MariaDB settings (one adapter); sync-link tables go into the target database unless DB_META_SCHEMA is set', () => {
    const mysql = { type: 'mysql', url: null, host: 'db', port: 3306, database: 'erp', user: 'root', password: '', ssl: 'off', metaSchema: null };
    expect(loadConfig({ DB_TYPE: 'mysql', DB_HOST: 'db', DB_NAME: 'erp' }).targetDb).toEqual(mysql);
    expect(loadConfig({ DB_TYPE: 'MariaDB', DB_HOST: 'db', DB_NAME: 'erp', DB_PORT: '3307', DB_META_SCHEMA: 'sync_link' }).targetDb).toEqual({
      ...mysql,
      port: 3307,
      metaSchema: 'sync_link',
    });
    expect(loadConfig({ DB_TYPE: 'mariadb', DB_HOST: 'db' }).targetDb).toEqual({ invalid: 'DB_TYPE is mariadb, but DB_NAME (the database) is not set.' });
  });

  it('reads SQL Server settings, with named instances', () => {
    const mssql = { type: 'mssql', url: null, host: 'db', port: 1433, instance: null, database: 'erp', user: 'sa', password: '', ssl: 'off', metaSchema: 'sync_link' };
    expect(loadConfig({ DB_TYPE: 'mssql', DB_HOST: 'db', DB_NAME: 'erp' }).targetDb).toEqual(mssql);
    // The instance's port comes from SQL Server Browser, unless DB_PORT names it.
    expect(loadConfig({ DB_TYPE: 'SqlServer', DB_HOST: 'db\\SQLEXPRESS', DB_NAME: 'erp', DB_SSL: 'no-verify' }).targetDb).toEqual({
      ...mssql,
      port: null,
      instance: 'SQLEXPRESS',
      ssl: 'no-verify',
    });
    expect(loadConfig({ DB_TYPE: 'mssql', DB_HOST: 'db\\SQLEXPRESS', DB_PORT: '1500', DB_NAME: 'erp' }).targetDb).toMatchObject({ host: 'db', port: 1500, instance: 'SQLEXPRESS' });
    expect(loadConfig({ DB_TYPE: 'mssql', DB_URL: 'Server=db;Database=erp;User Id=sync;Password=x' }).targetDb).toMatchObject({ url: 'Server=db;Database=erp;User Id=sync;Password=x' });
    expect(loadConfig({ DB_TYPE: 'mssql', DB_HOST: 'db' }).targetDb).toEqual({ invalid: 'DB_TYPE is mssql, but DB_NAME (the database) is not set.' });
  });


  it('reads Oracle settings: DB_NAME is the service, DB_USER is needed, sync-link objects go into its schema unless DB_META_SCHEMA is set', () => {
    const oracle = { type: 'oracle', url: null, host: 'db', port: 1521, database: 'FREEPDB1', user: 'erp', password: '', ssl: 'off', metaSchema: null };
    expect(loadConfig({ DB_TYPE: 'oracle', DB_HOST: 'db', DB_NAME: 'FREEPDB1', DB_USER: 'erp' }).targetDb).toEqual(oracle);
    expect(loadConfig({ DB_TYPE: 'oracle', DB_HOST: 'db', DB_NAME: 'FREEPDB1', DB_USER: 'erp', DB_META_SCHEMA: 'sync_link', DB_SSL: 'on', DB_PORT: '2484' }).targetDb).toEqual({
      ...oracle,
      port: 2484,
      ssl: 'on',
      metaSchema: 'sync_link',
    });
    expect(loadConfig({ DB_TYPE: 'oracle', DB_HOST: 'db' }).targetDb).toEqual({ invalid: 'DB_TYPE is oracle, but DB_NAME (the service name) is not set.' });
    expect(loadConfig({ DB_TYPE: 'oracle', DB_HOST: 'db', DB_NAME: 'FREEPDB1' }).targetDb).toEqual({ invalid: 'DB_TYPE is oracle, but DB_USER is not set.' });
    expect(loadConfig({ DB_TYPE: 'oracle', DB_URL: 'oracle://erp:x@db:1521/FREEPDB1' }).targetDb).toMatchObject({ url: 'oracle://erp:x@db:1521/FREEPDB1', user: '' });
    expect(loadConfig({ DB_TYPE: 'oracle', DB_URL: 'tcps://db:2484/FREEPDB1', DB_USER: 'erp' }).targetDb).toMatchObject({ url: 'tcps://db:2484/FREEPDB1', user: 'erp' });
  });
  it('refuses a port that is not a number', () => {
    expect(() => loadConfig({ SYNC_PORT: 'abc' })).toThrow(/SYNC_PORT/);
  });
});
