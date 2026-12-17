import { useState } from 'react';
import { Alert, Badge, Button, Code, Group, Loader, SegmentedControl, Table, Text, Title, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useTranslation } from 'react-i18next';
import type { ConflictDto, WireValue } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { FillPage, Scroll, TableCard } from '../components/Fill';
import { useConflicts, useResolveConflict } from '../conflicts';
import { dateTime, timeAgo } from '../lib/format';

/** Conflicts of columns and tables with the policy "Decide manually". */
export function ConflictsPage() {
  const { t } = useTranslation();
  const [state, setState] = useState<'open' | 'resolved'>('open');
  const conflicts = useConflicts(state);
  return (
    <FillPage>
      <Title order={2}>{t('nav.conflicts')}</Title>
      <Text size="sm" c="dimmed" maw={720}>
        {t('conflicts.intro')}
      </Text>
      <SegmentedControl
        w="fit-content"
        value={state}
        onChange={(v) => setState(v as 'open' | 'resolved')}
        data={[
          { value: 'open', label: t('conflicts.open') },
          { value: 'resolved', label: t('conflicts.resolved') },
        ]}
      />
      <TableCard>
        {conflicts.isPending ? (
          <Loader />
        ) : conflicts.isError ? (
          <Alert color="red">{errorMessage(conflicts.error)}</Alert>
        ) : conflicts.data.length === 0 ? (
          <Text size="sm" c="dimmed">
            {state === 'open' ? t('conflicts.noneOpen') : t('conflicts.noneResolved')}
          </Text>
        ) : (
          <ConflictTable conflicts={conflicts.data} />
        )}
      </TableCard>
    </FillPage>
  );
}

function ConflictTable({ conflicts }: { conflicts: ConflictDto[] }) {
  const { t } = useTranslation();
  const resolve = useResolveConflict();
  const decide = (c: ConflictDto, use: 'server' | 'device') =>
    resolve.mutate({ id: c.id, use }, { onError: (err) => notifications.show({ color: 'red', message: errorMessage(err) }) });
  return (
    <Scroll>
      <Table verticalSpacing={8} stickyHeader miw={900}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{t('conflicts.when')}</Table.Th>
            <Table.Th>{t('conflicts.row')}</Table.Th>
            <Table.Th>{t('conflicts.column')}</Table.Th>
            <Table.Th>{t('conflicts.base')}</Table.Th>
            <Table.Th>{t('conflicts.server')}</Table.Th>
            <Table.Th>{t('conflicts.device')}</Table.Th>
            <Table.Th>{t('conflicts.decision')}</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {conflicts.map((c) => (
            <Table.Tr key={c.id}>
              <Table.Td>
                <Tooltip label={dateTime(c.createdAt)}>
                  <Text size="sm">{timeAgo(c.createdAt)}</Text>
                </Tooltip>
                <Text size="xs" c="dimmed">
                  {[c.user?.username, c.device?.name].filter(Boolean).join(' · ') || t('conflicts.unknownDevice')}
                </Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm" fw={500}>
                  {c.table.name}
                </Text>
                <Text size="xs" c="dimmed" ff="monospace">
                  {Object.entries(c.key)
                    .map(([k, v]) => `${k} = ${display(v)}`)
                    .join(', ')}
                </Text>
              </Table.Td>
              <Table.Td>
                {c.kind === 'delete' ? (
                  <Text size="sm" c="orange.7" fw={500} style={{ whiteSpace: 'nowrap' }}>
                    {t('conflicts.deletedOnDevice')}
                  </Text>
                ) : (
                  <Code>{c.column}</Code>
                )}
              </Table.Td>
              <Table.Td>{c.kind === 'update' && <Value value={c.baseValue} />}</Table.Td>
              <Table.Td>{c.kind === 'update' ? <Value value={c.serverValue} /> : <Text size="sm">{t('conflicts.changedOnServer')}</Text>}</Table.Td>
              <Table.Td>{c.kind === 'update' ? <Value value={c.deviceValue} /> : <Text size="sm">{t('conflicts.deleted')}</Text>}</Table.Td>
              <Table.Td>
                {c.resolvedAt ? (
                  <Tooltip label={dateTime(c.resolvedAt)}>
                    <Badge variant="light" color={c.resolution === 'device' ? 'blue' : 'gray'}>
                      {c.resolution === 'device' ? t('conflicts.decidedDevice') : t('conflicts.decidedServer')}
                    </Badge>
                  </Tooltip>
                ) : (
                  <Group gap="xs" wrap="nowrap">
                    <Button size="xs" variant="default" loading={resolve.isPending && resolve.variables?.id === c.id && resolve.variables.use === 'server'} onClick={() => decide(c, 'server')}>
                      {c.kind === 'delete' ? t('conflicts.keepRow') : t('conflicts.keepServer')}
                    </Button>
                    <Button size="xs" variant="light" loading={resolve.isPending && resolve.variables?.id === c.id && resolve.variables.use === 'device'} onClick={() => decide(c, 'device')}>
                      {c.kind === 'delete' ? t('conflicts.deleteRow') : t('conflicts.useDevice')}
                    </Button>
                  </Group>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Scroll>
  );
}

const display = (v: WireValue) => (typeof v === 'string' ? v : JSON.stringify(v));

function Value({ value }: { value: WireValue }) {
  const { t } = useTranslation();
  if (value === null) {
    return (
      <Text size="sm" c="dimmed" fs="italic">
        {t('conflicts.empty')}
      </Text>
    );
  }
  return (
    <Text size="sm" maw={220} lineClamp={3} style={{ wordBreak: 'break-word' }}>
      {display(value)}
    </Text>
  );
}
