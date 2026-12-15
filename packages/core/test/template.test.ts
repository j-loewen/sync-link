import { describe, expect, it } from 'vitest';
import { asSingleVariable, availableVariables, findVariables, parseFilter, templateValues } from '../src';

describe('template variables', () => {
  it('are found with their position', () => {
    const text = 'region_id = {{user.region_id}} AND owner = {{ device.id }}';
    expect(findVariables(text)).toEqual([
      { name: 'user.region_id', start: 12, end: 30 },
      { name: 'device.id', start: 43, end: 58 },
    ]);
  });

  it('ignore things that only look similar', () => {
    expect(findVariables("name = '{{x}}' OR {user.id} OR {{user.}}")).toEqual([]);
  });

  it('include the built-in fields', () => {
    expect(availableVariables(['region_id'])).toEqual(['user.id', 'user.username', 'user.displayName', 'user.region_id', 'device.id']);
  });

  it('tell a single variable from a literal', () => {
    expect(asSingleVariable(' {{user.id}} ')).toBe('user.id');
    expect(asSingleVariable('id-{{user.id}}')).toBeNull();
    expect(asSingleVariable('open')).toBeNull();
  });
});

describe('parseFilter', () => {
  it('splits a filter at its variables', () => {
    expect(parseFilter('region_id = {{user.region_id}} AND (owner = {{device.id}} OR owner IS NULL)')).toEqual({
      sql: ['region_id = ', ' AND (owner = ', ' OR owner IS NULL)'],
      variables: ['user.region_id', 'device.id'],
      quoted: [],
    });
  });

  it('binds a variable used twice twice', () => {
    expect(parseFilter('a = {{user.id}} OR b = {{user.id}}').variables).toEqual(['user.id', 'user.id']);
  });

  it('reports variables in quotes and leaves them as text', () => {
    const parsed = parseFilter(`name = '{{user.username}}' AND "{{user.id}}" = 1 AND x = 'it''s {{device.id}}'`);
    expect(parsed.variables).toEqual([]);
    expect(parsed.quoted).toEqual(['user.username', 'user.id', 'device.id']);
    expect(parsed.sql).toHaveLength(1);
  });

  it('ignores variables in comments', () => {
    const parsed = parseFilter('a = {{user.id}} -- or {{device.id}}\nAND b /* {{user.x}} */ = 1');
    expect(parsed.variables).toEqual(['user.id']);
    expect(parsed.quoted).toEqual([]);
  });

  it('copes with an unclosed quote or comment', () => {
    expect(parseFilter("a = '{{user.id}}").quoted).toEqual(['user.id']);
    expect(parseFilter('a = 1 /* {{user.id}}').variables).toEqual([]);
  });

  it('keeps an empty filter empty', () => {
    expect(parseFilter('')).toEqual({ sql: [''], variables: [], quoted: [] });
  });
});

describe('templateValues', () => {
  it('fills built-in fields, variables and the device; unset ones are null', () => {
    const values = templateValues({ user: { id: 'u1', username: 'anna', displayName: 'Anna', variables: { region_id: 3 } }, device: { id: 'phone-1' } });
    expect(values).toEqual({ 'user.id': 'u1', 'user.username': 'anna', 'user.displayName': 'Anna', 'user.region_id': 3, 'device.id': 'phone-1' });
    expect(templateValues({ user: { id: 'u1', username: 'a', displayName: '', variables: {} }, device: null })['device.id']).toBeNull();
  });
});
