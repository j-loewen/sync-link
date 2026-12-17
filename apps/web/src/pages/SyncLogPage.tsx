import { Alert, Anchor, Badge, Button, Group, Loader, Select, Stack, Switch, Table, Text, Title, Tooltip } from '@mantine/core';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { SYNC_LOG_KINDS, type SyncLogEntryDto, type SyncLogKind } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { FillPage, Scroll, TableCard } from '../components/Fill';
import { dateTime, timeAgo } from '../lib/format';
import { useSyncLog, type SyncLogFilter } from '../monitoring';
import { useDevices } from '../users';

/** Sync log: what devices did, newest first; ?deviceId= &errors= &kind= filter it. */
export function SyncLogPage({ filter }: { filter: SyncLogFilter }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const devices = useDevices();
  const log = useSyncLog(filter);
  const setFilter = (patch: Partial<SyncLogFilter>) => void navigate({ to: '/sync-log', search: { ...filter, ...patch } });
  const entries = log.data?.pages.flatMap((p) => p.entries) ?? [];

  return (
    <FillPage>
      <Title order={2}>{t('nav.syncLog')}</Title>
      <Text size="sm" c="dimmed" maw={760}>
        {t('syncLog.intro')}
      </Text>
      <Group align="flex-end">
        <Select
          label={t('syncLog.device')}
          placeholder={t('syncLog.allDevices')}
          data={(devices.data ?? []).map((d) => ({ value: d.id, label: `${d.name} (${d.username})` }))}
          value={filter.deviceId ?? null}
          onChange={(v) => setFilter({ deviceId: v ?? undefined })}
          clearable
          searchable
          w={280}
        />
        <Select
          label={t('syncLog.kind')}
          placeholder={t('syncLog.allKinds')}
          data={SYNC_LOG_KINDS.map((k) => ({ value: k, label: kindLabel(t, k) }))}
          value={filter.kind ?? null}
          onChange={(v) => setFilter({ kind: (v as SyncLogKind | null) ?? undefined })}
          clearable
          w={200}
        />
        <Switch label={t('syncLog.errorsOnly')} checked={filter.errors ?? false} onChange={(e) => setFilter({ errors: e.currentTarget.checked || undefined })} mb={8} />
      </Group>
      <TableCard>
        {log.isPending ? (
          <Loader />
        ) : log.isError ? (
          <Alert color="red">{errorMessage(log.error)}</Alert>
        ) : entries.length === 0 ? (
          <Text size="sm" c="dimmed">
            {t('syncLog.none')}
          </Text>
        ) : (
          <Scroll>
            <Stack>
              <Table verticalSpacing={5} highlightOnHover stickyHeader miw={860}>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>{t('syncLog.time')}</Table.Th>
                    <Table.Th>{t('syncLog.kind')}</Table.Th>
                    <Table.Th>{t('syncLog.user')}</Table.Th>
                    <Table.Th>{t('syncLog.device')}</Table.Th>
                    <Table.Th>{t('syncLog.result')}</Table.Th>
                    <Table.Th>{t('syncLog.details')}</Table.Th>
                    <Table.Th ta="right">{t('syncLog.duration')}</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {entries.map((e) => (
                    <Table.Tr key={e.id}>
                      <Table.Td>
                        <Tooltip label={`${dateTime(e.at)} · ${e.ip}`}>
                          <Text size="sm" style={{ whiteSpace: 'nowrap' }}>
                            {timeAgo(e.at)}
                          </Text>
                        </Tooltip>
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm">{kindLabel(t, e.kind)}</Text>
                      </Table.Td>
                      <Table.Td>
                        {e.userId ? (
                          <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/users/$userId" params={{ userId: e.userId! }} />}>
                            {e.username}
                          </Anchor>
                        ) : (
                          <Text size="sm" c="dimmed">
                            {e.username || '—'}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        {e.deviceId ? (
                          <Anchor size="sm" component="button" type="button" onClick={() => setFilter({ deviceId: e.deviceId! })}>
                            {e.deviceName}
                          </Anchor>
                        ) : (
                          <Text size="sm" c="dimmed">
                            —
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Result entry={e} />
                      </Table.Td>
                      <Table.Td>
                        <Text size="sm" c={e.ok ? undefined : 'red.7'} lineClamp={2} maw={420} title={e.message ?? undefined}>
                          {e.ok ? detailsText(t, e) : (e.message ?? e.code)}
                        </Text>
                      </Table.Td>
                      <Table.Td ta="right">
                        <Text size="sm" c="dimmed" style={{ whiteSpace: 'nowrap' }}>
                          {t('syncLog.ms', { ms: e.durationMs })}
                        </Text>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
              {log.hasNextPage && (
                <Group>
                  <Button variant="default" loading={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
                    {t('syncLog.more')}
                  </Button>
                </Group>
              )}
            </Stack>
          </Scroll>
        )}
      </TableCard>
    </FillPage>
  );
}

function Result({ entry: e }: { entry: SyncLogEntryDto }) {
  const { t } = useTranslation();
  if (!e.ok) {
    return (
      <Badge color="red" variant="light" tt="none">
        {e.code ?? e.status}
      </Badge>
    );
  }
  if (e.code) {
    // A protocol answer such as "handshake again".
    return (
      <Badge color="gray" variant="light" tt="none">
        {e.code}
      </Badge>
    );
  }
  return (
    <Badge color="teal" variant="light">
      {t('syncLog.ok')}
    </Badge>
  );
}

export function kindLabel(t: TFunction, kind: SyncLogKind): string {
  switch (kind) {
    case 'sign_in':
      return t('syncLog.kindSignIn');
    case 'sign_out':
      return t('syncLog.kindSignOut');
    case 'handshake':
      return t('syncLog.kindHandshake');
    case 'snapshot':
      return t('syncLog.kindSnapshot');
    case 'pull':
      return t('syncLog.kindPull');
    case 'push':
      return t('syncLog.kindPush');
    case 'other':
      return t('syncLog.kindOther');
  }
}

function detailsText(t: TFunction, e: SyncLogEntryDto): string {
  const d = e.details ?? {};
  switch (e.kind) {
    case 'handshake':
      if (d.reset) return t('syncLog.handshakeReset', { version: d.profileVersion ?? '–' });
      if (d.resnapshot && d.resnapshot.length > 0) return t('syncLog.handshakeLoad', { version: d.profileVersion ?? '–', tables: d.resnapshot.join(', ') });
      return d.profileVersion !== undefined ? t('syncLog.handshake', { version: d.profileVersion }) : t('syncLog.noProfile');
    case 'snapshot':
      return t('syncLog.snapshot', { table: d.table ?? '' });
    case 'pull':
      return t('syncLog.pull', { count: d.changes ?? 0 });
    case 'push': {
      const counts = { applied: d.applied ?? 0, conflicts: d.conflicts ?? 0, rejected: d.rejected ?? 0 };
      return d.replayed ? t('syncLog.pushReplayed', counts) : t('syncLog.push', counts);
    }
    case 'sign_in':
      return [d.platform, d.clientVersion].filter(Boolean).join(' ');
    default:
      return '';
  }
}
