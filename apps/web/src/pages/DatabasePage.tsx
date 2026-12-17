import { useMemo, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import {
  Alert,
  Badge,
  Button,
  Card,
  Code,
  Group,
  Loader,
  NavLink,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from '@mantine/core';
import { IconAlertTriangle, IconKey, IconLink, IconRefresh, IconSearch } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { formatLogicalType, type DatabaseStatus, type DbTable } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { FillPage, Fill, fillClasses, ListPanel, Scroll, SplitPanels } from '../components/Fill';
import { SoftDeleteCard } from '../components/SoftDeleteCard';
import { useCheckDatabase, useDatabaseSchema, useDatabaseStatus } from '../database';
import { tableId, tableLabel } from '../lib/format';

const STATE_COLOR: Record<DatabaseStatus['state'], string> = { connected: 'teal', error: 'red', not_configured: 'gray' };

function stateLabel(t: TFunction, state: DatabaseStatus['state']): string {
  switch (state) {
    case 'connected':
      return t('database.state.connected');
    case 'error':
      return t('database.state.error');
    case 'not_configured':
      return t('database.state.notConfigured');
  }
}

/** Database types by name; DB_TYPES grows one dialect at a time. */
export function typeLabel(t: TFunction, type: NonNullable<DatabaseStatus['type']>): string {
  switch (type) {
    case 'sqlite':
      return t('database.types.sqlite');
    case 'postgres':
      return t('database.types.postgres');
    case 'mysql':
      return t('database.types.mysql');
    case 'mssql':
      return t('database.types.mssql');
    case 'oracle':
      return t('database.types.oracle');
  }
}

export function DatabasePage({ table }: { table: string | undefined }) {
  const { t } = useTranslation();
  const status = useDatabaseStatus();
  const connected = status.data?.state === 'connected';
  return (
    <FillPage>
      <Title order={2}>{t('nav.database')}</Title>
      {status.isPending ? (
        <Loader />
      ) : status.isError ? (
        <Alert color="red">{errorMessage(status.error)}</Alert>
      ) : (
        <SimpleGrid cols={{ base: 1, md: 2 }}>
          <StatusCard status={status.data} />
          {status.data.state !== 'not_configured' && <SoftDeleteCard connected={connected} />}
        </SimpleGrid>
      )}
      {connected && <SchemaBrowser selected={table} />}
    </FillPage>
  );
}

function StatusCard({ status }: { status: DatabaseStatus }) {
  const { t, i18n } = useTranslation();
  const check = useCheckDatabase();
  const row = (label: string, value: ReactNode) =>
    value ? (
      <Group gap="xs" wrap="nowrap" align="baseline">
        <Text size="sm" c="dimmed" w={110} style={{ flexShrink: 0 }}>
          {label}
        </Text>
        <Text size="sm" style={{ wordBreak: 'break-all' }}>
          {value}
        </Text>
      </Group>
    ) : null;
  return (
    <Card withBorder>
      <Stack gap="sm">
        <Group justify="space-between">
          <Title order={4}>{t('database.connection')}</Title>
          <Badge color={STATE_COLOR[status.state]}>{stateLabel(t, status.state)}</Badge>
        </Group>
        {status.state === 'not_configured' ? (
          <Text size="sm">{t('database.notConfiguredHint')}</Text>
        ) : (
          <Stack gap={4}>
            {row(t('database.type'), status.type && typeLabel(t, status.type))}
            {row(t('database.target'), status.target && <Code>{status.target}</Code>)}
            {row(t('database.version'), status.serverVersion)}
            {row(t('database.checkedAt'), status.checkedAt && new Date(status.checkedAt).toLocaleString(i18n.language))}
          </Stack>
        )}
        {status.error && (
          <Alert color="red" icon={<IconAlertTriangle size={18} />}>
            {status.error}
          </Alert>
        )}
        {check.isError && <Alert color="red">{errorMessage(check.error)}</Alert>}
        {status.state !== 'not_configured' && (
          <Group>
            <Button variant="default" leftSection={<IconRefresh size={16} />} loading={check.isPending} onClick={() => check.mutate()}>
              {t('database.check')}
            </Button>
          </Group>
        )}
      </Stack>
    </Card>
  );
}

function SchemaBrowser({ selected }: { selected: string | undefined }) {
  const { t } = useTranslation();
  const schema = useDatabaseSchema(true);
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const tables = schema.data?.tables ?? [];
  const visible = useMemo(() => tables.filter((tb) => tableLabel(tb).toLowerCase().includes(search.trim().toLowerCase())), [tables, search]);
  const current = tables.find((tb) => tableId(tb) === selected) ?? tables.find((tb) => tb.name === selected) ?? tables[0];

  if (schema.isPending) return <Loader />;
  if (schema.isError) return <Alert color="red">{errorMessage(schema.error)}</Alert>;
  if (tables.length === 0) return <Alert>{t('database.noTables')}</Alert>;

  const syncable = tables.filter((tb) => tb.primaryKey.length > 0).length;
  return (
    <Fill gap="xs">
      <Group justify="space-between">
        <Title order={4}>{t('database.schema')}</Title>
        <Text size="sm" c="dimmed">
          {t('database.tableCount', { count: tables.length, syncable })}
        </Text>
      </Group>
      <SplitPanels
        list={
          <ListPanel
            selected={current && tableId(current)}
            header={
              <TextInput
                size="xs"
                placeholder={t('database.searchTables')}
                leftSection={<IconSearch size={14} />}
                value={search}
                onChange={(e) => setSearch(e.currentTarget.value)}
              />
            }
          >
            {visible.map((tb) => (
              <NavLink
                key={tableId(tb)}
                label={tableLabel(tb)}
                active={tb === current}
                onClick={() => void navigate({ to: '/database', search: { table: tableId(tb) } })}
                rightSection={
                  tb.primaryKey.length === 0 ? (
                    <Tooltip label={t('database.noPrimaryKey')}>
                      <IconAlertTriangle size={14} color="var(--mantine-color-orange-6)" />
                    </Tooltip>
                  ) : (
                    <Text size="xs" c="dimmed">
                      {tb.columns.length}
                    </Text>
                  )
                }
              />
            ))}
          </ListPanel>
        }
      >
        {current && <TableDetails key={tableId(current)} table={current} />}
      </SplitPanels>
    </Fill>
  );
}

function TableDetails({ table }: { table: DbTable }) {
  const { t } = useTranslation();
  const fkByColumn = new Map(table.foreignKeys.flatMap((fk) => fk.columns.map((c) => [c, fk] as const)));
  const unsupported = table.columns.filter((c) => c.type === null).length;
  return (
    <Card withBorder className={fillClasses.fill}>
      <Fill gap="sm">
        <Title order={4}>{table.schema ? `${table.schema}.${table.name}` : table.name}</Title>
        {table.primaryKey.length === 0 && (
          <Alert color="orange" icon={<IconAlertTriangle size={18} />}>
            {t('database.noPrimaryKeyHint')}
          </Alert>
        )}
        {unsupported > 0 && (
          <Alert color="yellow" icon={<IconAlertTriangle size={18} />}>
            {t('database.unsupportedHint', { count: unsupported })}
          </Alert>
        )}
        <Scroll>
          <Stack gap="sm">
            <Table striped highlightOnHover verticalSpacing={6} stickyHeader miw={640}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('database.column')}</Table.Th>
                  <Table.Th>{t('database.nativeType')}</Table.Th>
                  <Table.Th>{t('database.syncType')}</Table.Th>
                  <Table.Th>{t('database.nullable')}</Table.Th>
                  <Table.Th>{t('database.default')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {table.columns.map((c) => {
                  const fk = fkByColumn.get(c.name);
                  return (
                    <Table.Tr key={c.name}>
                      <Table.Td>
                        <Group gap={6} wrap="nowrap">
                          <Text size="sm" fw={table.primaryKey.includes(c.name) ? 600 : undefined}>
                            {c.name}
                          </Text>
                          {table.primaryKey.includes(c.name) && (
                            <Tooltip label={t('database.primaryKey')}>
                              <ThemeIcon size="xs" variant="transparent" color="yellow">
                                <IconKey size={14} />
                              </ThemeIcon>
                            </Tooltip>
                          )}
                          {fk && (
                            <Tooltip label={t('database.references', { target: `${fk.refTable}(${fk.refColumns.join(', ')})` })}>
                              <ThemeIcon size="xs" variant="transparent" color="blue">
                                <IconLink size={14} />
                              </ThemeIcon>
                            </Tooltip>
                          )}
                          {c.autoIncrement && (
                            <Badge size="xs" variant="light" color="gray">
                              {t('database.autoIncrement')}
                            </Badge>
                          )}
                          {c.generated && (
                            <Badge size="xs" variant="light" color="gray">
                              {t('database.generated')}
                            </Badge>
                          )}
                        </Group>
                      </Table.Td>
                      <Table.Td>
                        <Code>{c.nativeType || '—'}</Code>
                      </Table.Td>
                      <Table.Td>
                        {c.type ? (
                          <Badge variant="light" tt="none">
                            {formatLogicalType(c.type)}
                          </Badge>
                        ) : (
                          <Badge variant="light" color="red" tt="none">
                            {t('database.unsupported')}
                          </Badge>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm">{c.nullable ? t('database.yes') : t('database.no')}</Text>
                      </Table.Td>
                      <Table.Td>{c.default !== null && <Code>{c.default}</Code>}</Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
            {table.foreignKeys.length > 0 && (
              <KeyList
                title={t('database.foreignKeys')}
                items={table.foreignKeys.map((fk) => `(${fk.columns.join(', ')}) → ${fk.refTable}(${fk.refColumns.join(', ')})`)}
              />
            )}
            {table.uniqueKeys.length > 0 && <KeyList title={t('database.uniqueKeys')} items={table.uniqueKeys.map((k) => `(${k.join(', ')})`)} />}
          </Stack>
        </Scroll>
      </Fill>
    </Card>
  );
}

function KeyList({ title, items }: { title: string; items: string[] }) {
  return (
    <Stack gap={4}>
      <Text size="sm" fw={600}>
        {title}
      </Text>
      {items.map((item) => (
        <Code key={item}>{item}</Code>
      ))}
    </Stack>
  );
}
