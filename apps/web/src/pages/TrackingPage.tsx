import { useState } from 'react';
import type { TFunction } from 'i18next';
import { ActionIcon, Alert, Anchor, Badge, Button, Card, Code, Group, Loader, Menu, Stack, Table, Text, TextInput, Title, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconDots, IconEraser, IconSearch, IconTrash } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { TrackingTableDto } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { useDatabaseStatus } from '../database';
import { tableLabel, timeAgo } from '../lib/format';
import { usePrune } from '../monitoring';
import { useInstallTracking, useRemoveTracking, useTracking, useUninstallTracking } from '../tracking';

type State = TrackingTableDto['state'];

const STATE_COLOR: Record<State, string> = { ok: 'teal', not_tracked: 'gray', triggers_missing: 'red', key_changed: 'red', table_missing: 'red' };

function stateText(t: TFunction, state: State): string {
  switch (state) {
    case 'ok':
      return t('tracking.state.ok');
    case 'not_tracked':
      return t('tracking.state.notTracked');
    case 'triggers_missing':
      return t('tracking.state.triggersMissing');
    case 'key_changed':
      return t('tracking.state.keyChanged');
    case 'table_missing':
      return t('tracking.state.tableMissing');
  }
}

function stateHint(t: TFunction, state: State): string | null {
  switch (state) {
    case 'triggers_missing':
      return t('tracking.hint.triggersMissing');
    case 'key_changed':
      return t('tracking.hint.keyChanged');
    case 'table_missing':
      return t('tracking.hint.tableMissing');
    default:
      return null;
  }
}

const notifyError = (err: unknown) => notifications.show({ color: 'red', message: errorMessage(err) });

export function TrackingPage() {
  const { t } = useTranslation();
  const status = useDatabaseStatus();
  const connected = status.data?.state === 'connected';
  const overview = useTracking(connected);
  const install = useInstallTracking();
  const uninstall = useUninstallTracking();
  const removeAll = useRemoveTracking();
  const prune = usePrune();
  const [search, setSearch] = useState('');
  const [stopping, setStopping] = useState<TrackingTableDto | null>(null);
  const [removing, setRemoving] = useState(false);

  const data = overview.data;
  const missing = (data?.tables ?? []).filter((x) => x.profiles.length > 0 && x.hasPrimaryKey && x.state !== 'ok' && x.state !== 'table_missing');
  const rows = (data?.tables ?? []).filter((x) => x.name.toLowerCase().includes(search.trim().toLowerCase()));
  const busy = install.isPending || uninstall.isPending || removeAll.isPending;

  const stop = (table: TrackingTableDto, force: boolean) =>
    uninstall.mutate({ tables: [{ schema: table.schema, name: table.name }], force }, { onSuccess: () => setStopping(null), onError: notifyError });

  return (
    <Stack>
      <Title order={2}>{t('nav.tracking')}</Title>
      <Text size="sm" c="dimmed" maw={760}>
        {t('tracking.intro')}
      </Text>

      {status.data && !connected ? (
        <Alert color="orange" icon={<IconAlertTriangle size={18} />}>
          {t('tracking.noDatabase')}{' '}
          <Anchor component={Link} to="/database" size="sm">
            {t('nav.database')}
          </Anchor>
        </Alert>
      ) : overview.isPending ? (
        <Loader />
      ) : overview.isError ? (
        <Alert color="red">{errorMessage(overview.error)}</Alert>
      ) : (
        data && (
          <>
            <Card withBorder>
              <Group justify="space-between" align="flex-start">
                <Stack gap={6}>
                  <Group gap="xs">
                    <Badge color={data.installed ? 'teal' : 'gray'} variant="light">
                      {data.installed ? t('tracking.installed') : t('tracking.notInstalled')}
                    </Badge>
                    {data.version !== null && <Text size="sm">{t('tracking.version', { version: data.version })}</Text>}
                  </Group>
                  {data.prunedVersion > 0 && (
                    <Text size="xs" c="dimmed">
                      {t('tracking.prunedVersion', { version: data.prunedVersion })}
                    </Text>
                  )}
                  {data.installationId && (
                    <Text size="xs" c="dimmed">
                      {t('tracking.installationId')} <Code>{data.installationId}</Code>
                    </Text>
                  )}
                </Stack>
                <Group gap="xs">
                  {missing.length > 0 ? (
                    <Button loading={install.isPending} onClick={() => install.mutate(missing.map((x) => ({ schema: x.schema, name: x.name })), { onError: notifyError })}>
                      {t('tracking.trackProfileTables', { count: missing.length })}
                    </Button>
                  ) : (
                    data.tables.some((x) => x.profiles.length > 0) && (
                      <Text size="sm" c="dimmed">
                        {t('tracking.allProfileTablesTracked')}
                      </Text>
                    )
                  )}
                  <Menu position="bottom-end">
                    <Menu.Target>
                      <ActionIcon variant="default" size="lg" aria-label={t('tracking.more')} disabled={!data.installed}>
                        <IconDots size={16} />
                      </ActionIcon>
                    </Menu.Target>
                    <Menu.Dropdown>
                      <Menu.Item
                        leftSection={<IconEraser size={16} />}
                        onClick={() =>
                          prune.mutate(undefined, {
                            onSuccess: (r) =>
                              notifications.show(
                                r.ok ? { color: 'teal', message: t('tracking.pruned', { count: r.removed }) } : { color: 'red', message: r.error ?? '' },
                              ),
                            onError: notifyError,
                          })
                        }
                      >
                        {t('tracking.prune')}
                      </Menu.Item>
                      <Menu.Item color="red" leftSection={<IconTrash size={16} />} onClick={() => setRemoving(true)}>
                        {t('tracking.removeAll')}
                      </Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                </Group>
              </Group>
              {data.problem && (
                <Alert color="red" mt="sm" icon={<IconAlertTriangle size={18} />}>
                  {data.problem}
                </Alert>
              )}
            </Card>

            <Card withBorder>
              <Stack gap="sm">
                <TextInput placeholder={t('tracking.search')} leftSection={<IconSearch size={14} />} value={search} onChange={(e) => setSearch(e.currentTarget.value)} maw={320} />
                <Table verticalSpacing={6}>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>{t('tracking.table')}</Table.Th>
                      <Table.Th>{t('tracking.stateLabel')}</Table.Th>
                      <Table.Th>{t('tracking.profiles')}</Table.Th>
                      <Table.Th>{t('tracking.lastChange')}</Table.Th>
                      <Table.Th>
                        <Tooltip label={t('tracking.deletesKeptHint')} multiline w={320}>
                          <span>{t('tracking.deletesKept')}</span>
                        </Tooltip>
                      </Table.Th>
                      <Table.Th />
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {rows.map((row) => {
                      const hint = stateHint(t, row.state);
                      return (
                        <Table.Tr key={`${row.schema ?? ''}.${row.name}`}>
                          <Table.Td>
                            <Text size="sm" fw={500}>
                              {tableLabel(row)}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Tooltip label={hint} disabled={!hint} multiline w={320}>
                              <Badge color={STATE_COLOR[row.state]} variant="light">
                                {stateText(t, row.state)}
                              </Badge>
                            </Tooltip>
                          </Table.Td>
                          <Table.Td>
                            <Group gap={4}>
                              {row.profiles.map((p) => (
                                <Badge
                                  key={p.id}
                                  variant="outline"
                                  color="gray"
                                  tt="none"
                                  style={{ cursor: 'pointer' }}
                                  renderRoot={(props) => <Link {...props} to="/profiles/$profileId" params={{ profileId: p.id }} />}
                                >
                                  {p.name}
                                </Badge>
                              ))}
                            </Group>
                          </Table.Td>
                          <Table.Td>
                            <Text size="sm" c="dimmed">
                              {row.state === 'not_tracked' ? '' : row.lastChangeAt ? timeAgo(row.lastChangeAt) : t('tracking.noChanges')}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Text size="sm" c="dimmed">
                              {row.deletedRows ?? ''}
                            </Text>
                          </Table.Td>
                          <Table.Td>
                            <Group gap="xs" justify="flex-end" wrap="nowrap">
                              {row.state === 'not_tracked' ? (
                                row.hasPrimaryKey ? (
                                  <Button size="xs" variant="light" disabled={busy} onClick={() => install.mutate([{ schema: row.schema, name: row.name }], { onError: notifyError })}>
                                    {t('tracking.track')}
                                  </Button>
                                ) : (
                                  <Text size="xs" c="dimmed">
                                    {t('tracking.noPrimaryKey')}
                                  </Text>
                                )
                              ) : (
                                <>
                                  {(row.state === 'triggers_missing' || row.state === 'key_changed') && (
                                    <Button size="xs" color="orange" disabled={busy} onClick={() => install.mutate([{ schema: row.schema, name: row.name }], { onError: notifyError })}>
                                      {t('tracking.repair')}
                                    </Button>
                                  )}
                                  <Button size="xs" variant="subtle" color="red" disabled={busy} onClick={() => (row.profiles.length > 0 ? setStopping(row) : stop(row, false))}>
                                    {t('tracking.stop')}
                                  </Button>
                                </>
                              )}
                            </Group>
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </Stack>
            </Card>
          </>
        )
      )}

      <ConfirmModal
        opened={stopping !== null}
        title={t('tracking.stop')}
        confirmLabel={t('tracking.stop')}
        loading={uninstall.isPending}
        onClose={() => setStopping(null)}
        onConfirm={() => stopping && stop(stopping, true)}
      >
        {t('tracking.stopConfirm', { table: stopping?.name ?? '', profiles: stopping?.profiles.map((p) => p.name).join(', ') ?? '' })}
      </ConfirmModal>
      <ConfirmModal
        opened={removing}
        title={t('tracking.removeAll')}
        confirmLabel={t('tracking.removeAll')}
        loading={removeAll.isPending}
        onClose={() => setRemoving(false)}
        onConfirm={() => removeAll.mutate(true, { onSuccess: () => setRemoving(false), onError: notifyError })}
      >
        {t('tracking.removeAllConfirm')}
      </ConfirmModal>
    </Stack>
  );
}
