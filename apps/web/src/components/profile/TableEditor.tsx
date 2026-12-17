import { useRef, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  SegmentedControl,
  Select,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
  Tooltip,
} from '@mantine/core';
import { IconEye, IconKey, IconTrash } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { acceptsFromClient, allowedModes, availableVariables, effectiveDirection, serverAssignedKeyColumn } from '@sync-link/core';
import {
  CONFLICT_POLICIES,
  formatLogicalType,
  SYNC_DIRECTIONS,
  type ColumnMode,
  type ConflictPolicy,
  type DbColumn,
  type DbTable,
  type ProfileColumn,
  type ProfileIssue,
  type ProfileTable,
  type SoftDeleteSetting,
  type VariableDefinition,
} from '@sync-link/protocol';
import { clientName, directionHint, directionText, modeText, policyText } from '../../lib/profile-text';
import { Fill, fillClasses } from '../Fill';
import { PreviewModal } from './PreviewModal';
import { TableSoftDelete } from './TableSoftDelete';
import { TableTracking } from './TableTracking';

/** The tabs of the editor: the table's settings (direction, policy, filter, tracking) or its columns. */
export type TableTab = 'settings' | 'columns';

/** Issues without a column that are fixed in the Settings tab: the name on the device, the filter, tracking. */
const SETTINGS_ISSUES = new Set(['invalid_client_name', 'reserved_client_name', 'duplicate_client_table', 'unknown_variable', 'variable_in_quotes', 'filter_invalid', 'not_tracked', 'tracking_broken', 'soft_delete_column', 'soft_delete_value']);

/**
 * The tab an issue is fixed in: Columns for an issue about a column (insert defaults included),
 * Settings for those above, none for issues about the table as a whole (shown above the editor only).
 */
export function issueTab(issue: ProfileIssue): TableTab | null {
  if (issue.column) return 'columns';
  return SETTINGS_ISSUES.has(issue.code) ? 'settings' : null;
}

interface Props {
  table: ProfileTable;
  /** Undefined when the database cannot be read or the table is gone. */
  dbTable: DbTable | undefined;
  /** The database can be used (tracking is shown then). */
  connected: boolean;
  variables: VariableDefinition[];
  /** The database's setting for deleted rows; undefined while it loads. */
  softDelete: SoftDeleteSetting | undefined;
  /** Issues of this table; the tabs show how many concern them. */
  issues: ProfileIssue[];
  /** Kept by the page, so switching tables stays on the same tab. */
  tab: TableTab;
  onTab: (tab: TableTab) => void;
  onChange: (table: ProfileTable) => void;
  onRemove: () => void;
}

/** Settings, columns, filter and insert defaults of one table of a profile, in two tabs. */
export function TableEditor({ table, dbTable, connected, variables, softDelete, issues, tab, onTab, onChange, onRemove }: Props) {
  const { t } = useTranslation();
  const set = (patch: Partial<ProfileTable>) => onChange({ ...table, ...patch });
  const [previewing, setPreviewing] = useState(false);
  /** Rows inserted on a device get this key from the database. */
  const assignedKey = dbTable && acceptsFromClient(table.direction) ? serverAssignedKeyColumn(dbTable) : undefined;

  const setDirection = (direction: ProfileTable['direction']) => {
    // Modes the new direction does not allow fall back to "as the table".
    const modes = allowedModes(direction);
    set({ direction, columns: table.columns.map((c) => (modes.includes(c.mode) ? c : { ...c, mode: 'inherit' })) });
  };

  return (
    <Card withBorder className={fillClasses.fill}>
      <Fill>
        <Group justify="space-between">
          <Title order={4}>{table.name}</Title>
          <Group gap="xs">
            <Button variant="light" size="xs" leftSection={<IconEye size={14} />} disabled={!dbTable} onClick={() => setPreviewing(true)}>
              {t('preview.open')}
            </Button>
            <Button variant="subtle" color="red" size="xs" leftSection={<IconTrash size={14} />} onClick={onRemove}>
              {t('profiles.removeTable')}
            </Button>
          </Group>
        </Group>
        {previewing && <PreviewModal table={table} opened onClose={() => setPreviewing(false)} />}

        <Tabs value={tab} onChange={(v) => v && onTab(v as TableTab)} className={fillClasses.fill}>
          <Tabs.List>
            <Tabs.Tab value="settings" rightSection={<IssueCount issues={issues.filter((i) => issueTab(i) === 'settings')} />}>
              {t('profiles.tabSettings')}
            </Tabs.Tab>
            <Tabs.Tab
              value="columns"
              rightSection={
                <Group gap={4} wrap="nowrap">
                  <Badge size="xs" variant="light" color="gray">
                    {table.columns.length}
                  </Badge>
                  <IssueCount issues={issues.filter((i) => issueTab(i) === 'columns')} />
                </Group>
              }
            >
              {t('profiles.columns')}
            </Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="settings" mt="md" className={fillClasses.scroll}>
            <Stack>
              <Group align="flex-end" wrap="wrap">
                <TextInput label={t('profiles.clientTableName')} description={t('profiles.clientNameHint')} value={table.clientName} onChange={(e) => set({ clientName: e.currentTarget.value })} w={240} />
                <Stack gap={4}>
                  <Text size="sm" fw={500}>
                    {t('profiles.direction')}
                  </Text>
                  <SegmentedControl
                    value={table.direction}
                    onChange={(v) => setDirection(v as ProfileTable['direction'])}
                    data={SYNC_DIRECTIONS.map((d) => ({ value: d, label: directionText(t, d) }))}
                  />
                </Stack>
                {acceptsFromClient(table.direction) && (
                  <Select
                    label={t('profiles.conflictPolicy')}
                    data={CONFLICT_POLICIES.map((p) => ({ value: p, label: policyText(t, p) }))}
                    value={table.conflictPolicy}
                    onChange={(v) => v && set({ conflictPolicy: v as ConflictPolicy })}
                    allowDeselect={false}
                    w={220}
                  />
                )}
              </Group>
              <div>
                <Text size="xs" c="dimmed">
                  {directionHint(t, table.direction)}
                </Text>
                {assignedKey && (
                  <Text size="xs" c="dimmed">
                    {t('profiles.assignedKeyNote', { column: assignedKey.name })}
                  </Text>
                )}
              </div>

              <FilterInput value={table.filter} onChange={(filter) => set({ filter })} variables={variables} />
              {dbTable && softDelete && <TableSoftDelete table={table} dbTable={dbTable} setting={softDelete} onChange={(value) => set({ softDelete: value })} />}
              <TableTracking table={table} connected={connected} />
            </Stack>
          </Tabs.Panel>

          <Tabs.Panel value="columns" mt="md" className={fillClasses.scroll}>
            <Stack>
              <ColumnsTable table={table} dbTable={dbTable} onChange={onChange} />
              {acceptsFromClient(table.direction) && <InsertDefaults table={table} dbTable={dbTable} onChange={onChange} />}
            </Stack>
          </Tabs.Panel>
        </Tabs>
      </Fill>
    </Card>
  );
}

/** How many issues concern a tab: red with an error among them, orange with warnings only. */
function IssueCount({ issues }: { issues: ProfileIssue[] }) {
  if (issues.length === 0) return null;
  return (
    <Badge size="xs" circle color={issues.some((i) => i.severity === 'error') ? 'red' : 'orange'}>
      {issues.length}
    </Badge>
  );
}

function FilterInput({ value, onChange, variables }: { value: string; onChange: (v: string) => void; variables: VariableDefinition[] }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLTextAreaElement>(null);
  /** Inserts a variable where the cursor is. */
  const insert = (name: string) => {
    const el = ref.current;
    const text = `{{${name}}}`;
    const at = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? at;
    onChange(value.slice(0, at) + text + value.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + text.length, at + text.length);
    });
  };
  return (
    <Stack gap={4}>
      <Textarea
        ref={ref}
        label={t('profiles.filter')}
        description={t('profiles.filterHint')}
        placeholder="region_id = {{user.region_id}}"
        autosize
        minRows={2}
        styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
        value={value}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
      <Group gap={4}>
        <Text size="xs" c="dimmed">
          {t('profiles.insertVariable')}
        </Text>
        {availableVariables(variables.map((v) => v.name)).map((name) => (
          <Badge key={name} variant="light" tt="none" style={{ cursor: 'pointer' }} onClick={() => insert(name)}>
            {`{{${name}}}`}
          </Badge>
        ))}
      </Group>
    </Stack>
  );
}

function ColumnsTable({ table, dbTable, onChange }: { table: ProfileTable; dbTable: DbTable | undefined; onChange: (t: ProfileTable) => void }) {
  const { t } = useTranslation();
  const selected = new Map(table.columns.map((c) => [c.name, c]));
  const pk = new Set(dbTable?.primaryKey ?? []);
  // Database columns in their order, then selected ones the database no longer has.
  const rows: { name: string; db: DbColumn | undefined }[] = [
    ...(dbTable?.columns ?? []).map((db) => ({ name: db.name, db })),
    ...table.columns.filter((c) => !dbTable?.columns.some((d) => d.name === c.name)).map((c) => ({ name: c.name, db: undefined })),
  ];
  const modes = allowedModes(table.direction);

  const toggle = (name: string, on: boolean) => {
    if (on) {
      // Keep the database's column order.
      const order = rows.map((r) => r.name);
      const next: ProfileColumn[] = [...table.columns, { name, clientName: clientName(name), mode: 'inherit', conflictPolicy: null }];
      next.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
      onChange({ ...table, columns: next });
    } else {
      onChange({ ...table, columns: table.columns.filter((c) => c.name !== name) });
    }
  };
  const update = (name: string, patch: Partial<ProfileColumn>) => onChange({ ...table, columns: table.columns.map((c) => (c.name === name ? { ...c, ...patch } : c)) });

  return (
    <Table verticalSpacing={4} striped stickyHeader miw={760}>
      <Table.Thead>
        <Table.Tr>
          <Table.Th w={36} />
          <Table.Th>{t('profiles.column')}</Table.Th>
          <Table.Th>{t('profiles.type')}</Table.Th>
          <Table.Th>{t('profiles.clientColumnName')}</Table.Th>
          <Table.Th>{t('profiles.mode')}</Table.Th>
          <Table.Th>{t('profiles.columnPolicy')}</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map(({ name, db }) => {
          const col = selected.get(name);
          const isPk = pk.has(name);
          const writable = col !== undefined && acceptsFromClient(effectiveDirection(table, col));
          return (
            <Table.Tr key={name} style={{ opacity: col ? 1 : 0.6 }}>
              <Table.Td>
                <Tooltip label={t('profiles.keyAlwaysSynced')} disabled={!isPk}>
                  <Checkbox
                    aria-label={name}
                    checked={col !== undefined}
                    // The key must be synchronized; it can still be unticked if it is (wrongly) missing.
                    disabled={isPk && col !== undefined}
                    onChange={(e) => toggle(name, e.currentTarget.checked)}
                  />
                </Tooltip>
              </Table.Td>
              <Table.Td>
                <Group gap={4} wrap="nowrap">
                  <Text size="sm" fw={isPk ? 600 : undefined}>
                    {name}
                  </Text>
                  {isPk && <IconKey size={14} color="var(--mantine-color-yellow-6)" />}
                  {db?.autoIncrement && (
                    <Badge size="xs" variant="light" color="gray">
                      {t('database.autoIncrement')}
                    </Badge>
                  )}
                  {db?.generated && (
                    <Badge size="xs" variant="light" color="gray">
                      {t('database.generated')}
                    </Badge>
                  )}
                  {!db && (
                    <Badge size="xs" variant="light" color="red">
                      {t('profiles.columnGone')}
                    </Badge>
                  )}
                </Group>
              </Table.Td>
              <Table.Td>
                {db &&
                  (db.type ? (
                    <Badge variant="light" tt="none" size="sm">
                      {formatLogicalType(db.type)}
                    </Badge>
                  ) : (
                    <Badge variant="light" color="red" tt="none" size="sm">
                      {t('database.unsupported')}
                    </Badge>
                  ))}
              </Table.Td>
              <Table.Td>
                {col && <TextInput size="xs" value={col.clientName} onChange={(e) => update(name, { clientName: e.currentTarget.value })} aria-label={t('profiles.clientColumnName')} />}
              </Table.Td>
              <Table.Td>
                {col && (
                  <Select
                    size="xs"
                    w={170}
                    data={modes.map((m) => ({ value: m, label: modeText(t, m) }))}
                    value={col.mode}
                    onChange={(v) => v && update(name, { mode: v as ColumnMode })}
                    allowDeselect={false}
                    aria-label={t('profiles.mode')}
                  />
                )}
              </Table.Td>
              <Table.Td>
                {col && writable && (
                  <Select
                    size="xs"
                    w={170}
                    data={[{ value: '', label: t('profiles.tablePolicy') }, ...CONFLICT_POLICIES.map((p) => ({ value: p, label: policyText(t, p) }))]}
                    value={col.conflictPolicy ?? ''}
                    onChange={(v) => update(name, { conflictPolicy: v ? (v as ConflictPolicy) : null })}
                    allowDeselect={false}
                    aria-label={t('profiles.columnPolicy')}
                  />
                )}
              </Table.Td>
            </Table.Tr>
          );
        })}
      </Table.Tbody>
    </Table>
  );
}

/** Values for columns a device cannot set, used when it inserts a row. */
function InsertDefaults({ table, dbTable, onChange }: { table: ProfileTable; dbTable: DbTable | undefined; onChange: (t: ProfileTable) => void }) {
  const { t } = useTranslation();
  if (!dbTable) return null;
  const selected = new Map(table.columns.map((c) => [c.name, c]));
  const candidates = dbTable.columns.filter((c) => {
    if (c.autoIncrement || c.generated) return false;
    const col = selected.get(c.name);
    return !(col && acceptsFromClient(effectiveDirection(table, col))) || c.name in table.insertDefaults;
  });
  if (candidates.length === 0) return null;
  const setValue = (column: string, value: string) => {
    const next = { ...table.insertDefaults };
    if (value === '') delete next[column];
    else next[column] = value;
    onChange({ ...table, insertDefaults: next });
  };
  return (
    <Stack gap={4}>
      <Text size="sm" fw={500}>
        {t('profiles.insertDefaults')}
      </Text>
      <Text size="xs" c="dimmed">
        {t('profiles.insertDefaultsHint')}
      </Text>
      {candidates.map((c) => {
        const required = !c.nullable && c.default === null;
        return (
          <Group key={c.name} gap="sm" wrap="nowrap">
            <Text size="sm" w={200} style={{ flexShrink: 0 }}>
              {c.name}
              {required && (
                <Text span c="red">
                  {' *'}
                </Text>
              )}
            </Text>
            <TextInput
              size="xs"
              style={{ flex: 1 }}
              placeholder={c.default !== null ? t('profiles.databaseDefault', { value: c.default }) : required ? t('profiles.requiredValue') : t('profiles.leftEmpty')}
              value={table.insertDefaults[c.name] ?? ''}
              onChange={(e) => setValue(c.name, e.currentTarget.value)}
              aria-label={c.name}
            />
          </Group>
        );
      })}
    </Stack>
  );
}
