import type { ReactNode } from 'react';
import { Alert, Anchor, Card, Group, List, Loader, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { IconAlertTriangle, IconCircleCheck } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { DashboardProblem } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { timeAgo } from '../lib/format';
import { useDashboard } from '../monitoring';

export function DashboardPage() {
  const { t } = useTranslation();
  const board = useDashboard();
  if (board.isPending) return <Loader />;
  if (board.isError) {
    return (
      <Stack maw={960}>
        <Title order={2}>{t('nav.dashboard')}</Title>
        <Alert color="red">{errorMessage(board.error)}</Alert>
      </Stack>
    );
  }
  const d = board.data;
  return (
    <Stack maw={960}>
      <Title order={2}>{t('nav.dashboard')}</Title>

      {d.problems.length === 0 ? (
        <Alert color="teal" icon={<IconCircleCheck size={18} />}>
          {t('dashboard.allGood')}
        </Alert>
      ) : (
        <Stack gap="xs">
          {d.problems.map((p) => (
            <Alert key={p.kind} color={p.kind === 'conflicts' ? 'orange' : 'red'} icon={<IconAlertTriangle size={18} />}>
              <Problem problem={p} />
            </Alert>
          ))}
        </Stack>
      )}

      <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }}>
        <Stat label={t('dashboard.devicesOnline')} value={`${d.devices.online} / ${d.devices.total}`} hint={t('dashboard.devicesOnlineHint')} />
        <Stat label={t('dashboard.syncedToday')} value={d.devices.syncedToday} hint={t('dashboard.blocked', { count: d.devices.blocked })} />
        <Stat label={t('dashboard.syncs')} value={d.last24h.syncs} hint={t('dashboard.pushes', { count: d.last24h.pushes, changes: d.last24h.changesPulled })} />
        <Stat
          label={t('dashboard.errors')}
          value={d.last24h.errors}
          color={d.last24h.errors > 0 ? 'red' : undefined}
          hint={
            <Anchor size="xs" renderRoot={(props) => <Link {...props} to="/sync-log" search={{ errors: true }} />}>
              {t('dashboard.failedSignIns', { count: d.last24h.failedSignIns })}
            </Anchor>
          }
        />
      </SimpleGrid>

      {d.devices.total === 0 && (
        <Card withBorder>
          <Stack gap="sm">
            <Title order={4}>{t('dashboard.nextSteps')}</Title>
            <List size="sm" spacing={4}>
              <List.Item>{t('dashboard.stepDatabase')}</List.Item>
              <List.Item>{t('dashboard.stepUsers')}</List.Item>
              <List.Item>{t('dashboard.stepProfiles')}</List.Item>
              <List.Item>{t('dashboard.stepDevices')}</List.Item>
            </List>
          </Stack>
        </Card>
      )}

      <Text size="xs" c="dimmed">
        {t('dashboard.users', { count: d.users.total, disabled: d.users.disabled })}
        {d.lastPrune &&
          ' · ' +
            (d.lastPrune.ok
              ? t('dashboard.lastPrune', { time: timeAgo(d.lastPrune.at), count: d.lastPrune.removed })
              : t('dashboard.lastPruneFailed', { time: timeAgo(d.lastPrune.at), error: d.lastPrune.error ?? '' }))}
      </Text>
    </Stack>
  );
}

function Stat({ label, value, hint, color }: { label: string; value: ReactNode; hint?: ReactNode; color?: string }) {
  return (
    <Card withBorder padding="md">
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {label}
      </Text>
      <Text fz={28} fw={700} c={color}>
        {value}
      </Text>
      {hint && (
        <Text size="xs" c="dimmed">
          {hint}
        </Text>
      )}
    </Card>
  );
}

function Problem({ problem: p }: { problem: DashboardProblem }) {
  const { t } = useTranslation();
  return (
    <Group justify="space-between" wrap="nowrap">
      <Text size="sm">{problemText(t, p)}</Text>
      <Anchor size="sm" style={{ whiteSpace: 'nowrap' }} renderRoot={(props) => problemLink(p, props)}>
        {t('dashboard.open')}
      </Anchor>
    </Group>
  );
}

/** Where the admin fixes it. */
function problemLink(p: DashboardProblem, props: Record<string, unknown>) {
  switch (p.kind) {
    case 'database':
      return <Link {...props} to="/database" />;
    case 'tracking':
      return <Link {...props} to="/tracking" />;
    case 'user_source':
      return <Link {...props} to="/users" />;
    case 'conflicts':
      return <Link {...props} to="/conflicts" />;
    case 'device_errors':
      return <Link {...props} to="/sync-log" search={{ errors: true }} />;
  }
}

function problemText(t: TFunction, p: DashboardProblem): string {
  switch (p.kind) {
    case 'database':
      return p.state === 'not_configured' ? t('dashboard.problemNoDatabase') : t('dashboard.problemDatabase', { error: p.error ?? '' });
    case 'tracking':
      return t('dashboard.problemTracking', { count: p.tables });
    case 'user_source':
      return t('dashboard.problemUserSource', { error: p.error ?? '' });
    case 'conflicts':
      return t('dashboard.problemConflicts', { count: p.count });
    case 'device_errors':
      return t('dashboard.problemDeviceErrors', { count: p.errors, devices: p.devices });
  }
}

