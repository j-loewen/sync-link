import type { TFunction } from 'i18next';
import type { ColumnMode, ConflictPolicy, ProfileIssue, ProfileTable, SchemaOp } from '@sync-link/protocol';

/** An issue in the UI language; unknown codes fall back to the server's English text. */
export function issueText(t: TFunction, issue: ProfileIssue): string {
  const p = { table: issue.table ?? '', column: issue.column ?? '', ...issue.params };
  switch (issue.code) {
    case 'empty_profile':
      return t('profileIssues.empty_profile');
    case 'duplicate_table':
      return t('profileIssues.duplicate_table', p);
    case 'invalid_client_name':
      return t('profileIssues.invalid_client_name', p);
    case 'duplicate_client_table':
      return t('profileIssues.duplicate_client_table', p);
    case 'duplicate_column':
      return t('profileIssues.duplicate_column', p);
    case 'duplicate_client_column':
      return t('profileIssues.duplicate_client_column', p);
    case 'column_mode_conflict':
      return t('profileIssues.column_mode_conflict', p);
    case 'unknown_variable':
      return t('profileIssues.unknown_variable', p);
    case 'table_missing':
      return t('profileIssues.table_missing', p);
    case 'no_primary_key':
      return t('profileIssues.no_primary_key', p);
    case 'primary_key_not_selected':
      return t('profileIssues.primary_key_not_selected', p);
    case 'column_missing':
      return t('profileIssues.column_missing', p);
    case 'unsupported_type':
      return t('profileIssues.unsupported_type', p);
    case 'generated_writable':
      return t('profileIssues.generated_writable', p);
    case 'required_column_unset':
      return t('profileIssues.required_column_unset', p);
    case 'default_not_used':
      return t('profileIssues.default_not_used', p);
    case 'reference_not_synced':
      return t('profileIssues.reference_not_synced', p);
    case 'variable_in_quotes':
      return t('profileIssues.variable_in_quotes', p);
    case 'reserved_client_name':
      return t('profileIssues.reserved_client_name', p);
    case 'filter_invalid':
      return t('profileIssues.filter_invalid', p);
    case 'soft_delete_column':
      return p.column ? t('profileIssues.soft_delete_column', p) : t('profileIssues.soft_delete_no_column', p);
    case 'soft_delete_value':
      return t('profileIssues.soft_delete_value', p);
    case 'not_tracked':
      return t('profileIssues.not_tracked', p);
    case 'tracking_broken':
      return t('profileIssues.tracking_broken', p);
    default:
      return issue.message;
  }
}

/** A valid device name for a server name: letters, digits, underscore. */
export const clientName = (name: string) => name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(?=[0-9])/, '_');

export function directionText(t: TFunction, d: ProfileTable['direction']): string {
  switch (d) {
    case 'serverToClient':
      return t('profiles.dirServerToClient');
    case 'clientToServer':
      return t('profiles.dirClientToServer');
    case 'twoWay':
      return t('profiles.dirTwoWay');
  }
}

export function directionHint(t: TFunction, d: ProfileTable['direction']): string {
  switch (d) {
    case 'serverToClient':
      return t('profiles.dirServerToClientHint');
    case 'clientToServer':
      return t('profiles.dirClientToServerHint');
    case 'twoWay':
      return t('profiles.dirTwoWayHint');
  }
}

export function modeText(t: TFunction, m: ColumnMode): string {
  switch (m) {
    case 'inherit':
      return t('profiles.modeInherit');
    case 'readOnly':
      return t('profiles.modeReadOnly');
    case 'clientOwned':
      return t('profiles.modeClientOwned');
    case 'twoWay':
      return t('profiles.modeTwoWay');
  }
}

export function policyText(t: TFunction, p: ConflictPolicy): string {
  switch (p) {
    case 'serverWins':
      return t('profiles.policyServerWins');
    case 'clientWins':
      return t('profiles.policyClientWins');
    case 'lastWriteWins':
      return t('profiles.policyLastWriteWins');
    case 'manual':
      return t('profiles.policyManual');
  }
}

/** Middle names of renames that swap names: not worth showing. */
const TEMP = '_sl_tmp_';

/**
 * Schema operations as lines for people: renames through temporary names (swaps) are shown as
 * one rename each.
 */
export function changeLines(t: TFunction, ops: SchemaOp[]): { kind: 'add' | 'remove' | 'rename' | 'change'; text: string }[] {
  const original = new Map<string, string>();
  const lines: { kind: 'add' | 'remove' | 'rename' | 'change'; text: string }[] = [];
  for (const op of ops) {
    switch (op.op) {
      case 'createTable':
        lines.push({ kind: 'add', text: t('changes.createTable', { table: op.table.name }) });
        break;
      case 'dropTable':
        lines.push({ kind: 'remove', text: t('changes.dropTable', { table: op.table }) });
        break;
      case 'renameTable':
        if (op.to.startsWith(TEMP)) original.set(`t:${op.to}`, op.table);
        else lines.push({ kind: 'rename', text: t('changes.renameTable', { table: original.get(`t:${op.table}`) ?? op.table, to: op.to }) });
        break;
      case 'alterTable':
        lines.push({ kind: 'change', text: t('changes.alterTable', { table: op.table, direction: directionText(t, op.direction) }) });
        break;
      case 'addColumn':
        lines.push({ kind: 'add', text: t('changes.addColumn', { table: op.table, column: op.column.name }) });
        break;
      case 'dropColumn':
        lines.push({ kind: 'remove', text: t('changes.dropColumn', { table: op.table, column: op.column }) });
        break;
      case 'renameColumn':
        if (op.to.startsWith(TEMP)) original.set(`c:${op.table}:${op.to}`, op.column);
        else lines.push({ kind: 'rename', text: t('changes.renameColumn', { table: op.table, column: original.get(`c:${op.table}:${op.column}`) ?? op.column, to: op.to }) });
        break;
      case 'alterColumn':
        lines.push({ kind: 'change', text: t('changes.alterColumn', { table: op.table, column: op.column.name }) });
        break;
    }
  }
  return lines;
}
