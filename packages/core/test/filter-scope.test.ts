import { describe, expect, it } from 'vitest';
import { dependsOnMoreThanRow } from '../src/index';

describe('dependsOnMoreThanRow', () => {
  it.each([
    '',
    'region_id = {{user.region_id}}',
    "[delflag] = 0 AND [User_Nr] = {{user.username}} AND NOT ([Status] IN (20, 30))",
    "ISNULL([deleted], 0) = 0 AND UPPER(name) LIKE 'A%'",
    '"status" = \'open\' OR (a = 1 AND (b = 2))',
    'YEAR(created_at) = 2026 AND CAST(price AS DECIMAL(10, 2)) > 5',
    "note = 'SELECT now() (' AND x = 'it''s GETDATE()'",
    'a = 1 -- (SELECT 1)\n AND b = 2 /* GETDATE() */',
    'selected = 1 AND current_date_id = 4 AND tablet = 2',
  ])('only the row: %s', (filter) => expect(dependsOnMoreThanRow(filter)).toBe(false));

  it.each([
    'customer_id IN (SELECT id FROM customers WHERE region_id = {{user.region_id}})',
    'customer_id in(select id from customers)',
    '[valid_to] >= CAST(GETDATE() AS DATE)',
    'valid_to >= CURRENT_DATE',
    'valid_to >= SYSDATE',
    "valid_to >= date('now')",
    "valid_to >= 'today'::date",
    'valid_to >= now ()',
    'dbo.IsVisible(id, {{user.id}}) = 1',
    '[dbo].[IsVisible](id) = 1',
    '"is_visible"(id)',
    "note = 'x' /* ' */ AND id IN (SELECT 1)",
  ])('more than the row: %s', (filter) => expect(dependsOnMoreThanRow(filter)).toBe(true));
});
