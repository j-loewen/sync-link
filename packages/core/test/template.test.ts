import { describe, expect, it } from 'vitest';
import { asSingleVariable, availableVariables, findVariables } from '../src';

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
