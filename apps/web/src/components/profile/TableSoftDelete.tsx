import { Group, Select, Stack, Text, TextInput } from '@mantine/core';
import { useTranslation } from 'react-i18next';
import { acceptsFromClient, canMarkDeleted, findColumn, resolveSoftDelete } from '@sync-link/core';
import type { DbTable, ProfileTable, SoftDeleteMode, SoftDeleteSetting, TableSoftDelete as Value } from '@sync-link/protocol';

/**
 * What a table does with deleted rows: as the database's setting, its own column or value, or
 * nothing. Where devices only read, it decides whether they get rows marked as deleted.
 */
export function TableSoftDelete({ table, dbTable, setting, onChange }: { table: ProfileTable; dbTable: DbTable; setting: SoftDeleteSetting; onChange: (value: Value | undefined) => void }) {
  const { t } = useTranslation();
  const writable = acceptsFromClient(table.direction);
  const own = table.softDelete ?? { mode: 'default' as const, column: null, value: null };
  const { softDelete, problem } = resolveSoftDelete(table, dbTable, setting);
  // Read as if the table followed the setting: what "as the database" means here.
  const inherited = resolveSoftDelete({}, dbTable, setting).softDelete;
  const setMode = (mode: SoftDeleteMode) => onChange(mode === 'default' ? undefined : { mode, column: null, value: null });

  const text = () => {
    if (problem) return null;
    if (softDelete) {
      const rule = { column: softDelete.column, value: shown(softDelete.value) };
      return writable ? t('softDelete.tableMarked', rule) : t('softDelete.tableMarkedReadOnly', rule);
    }
    if (own.mode === 'default' && setting.enabled && !findColumn(dbTable, setting.column)) {
      const { column } = setting;
      return writable ? t('softDelete.tableNoColumn', { column }) : t('softDelete.tableNoColumnReadOnly', { column });
    }
    return writable ? t('softDelete.tableOff') : t('softDelete.tableOffReadOnly');
  };

  return (
    <Stack gap={4}>
      <Group align="flex-end">
        <Select
          label={t('softDelete.title')}
          w={300}
          allowDeselect={false}
          value={own.mode}
          onChange={(v) => v && setMode(v as SoftDeleteMode)}
          data={[
            { value: 'default', label: inherited ? t('softDelete.modeDefaultOn', { column: inherited.column, value: shown(inherited.value) }) : writable ? t('softDelete.modeDefaultOff') : t('softDelete.modeDefaultOffReadOnly') },
            { value: 'on', label: writable ? t('softDelete.modeOn') : t('softDelete.modeOnReadOnly') },
            { value: 'off', label: writable ? t('softDelete.modeOff') : t('softDelete.modeOffReadOnly') },
          ]}
        />
        {own.mode === 'on' && (
          <>
            <Select
              label={t('softDelete.column')}
              placeholder={setting.column || t('softDelete.chooseColumn')}
              data={[...new Set([...dbTable.columns.filter((c) => canMarkDeleted(dbTable, c)).map((c) => c.name), ...(own.column ? [own.column] : [])])]}
              value={own.column}
              onChange={(column) => onChange({ ...own, column })}
              searchable
              clearable
              w={220}
            />
            <TextInput label={t('softDelete.value')} placeholder={setting.value || '1'} value={own.value ?? ''} onChange={(e) => onChange({ ...own, value: e.currentTarget.value === '' ? null : e.currentTarget.value })} w={110} />
          </>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        {text()}
      </Text>
    </Stack>
  );
}

/** A value as the admin writes it in the setting. */
const shown = (v: unknown) => (v === true ? '1' : v === false ? '0' : String(v));
