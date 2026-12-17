import type { ReactNode } from 'react';
import { Alert, Anchor, Badge, Box, Card, Grid, Group, Loader, Progress, SimpleGrid, Stack, Table, Text, ThemeIcon, Title, Tooltip } from '@mantine/core';
import { IconAlertTriangle, IconCheck, IconCircleCheck } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { DashboardDatabase, DashboardDto, DashboardProblem, DashboardProfile, DeviceDto, SyncLogEntryDto } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { dateTime, timeAgo } from '../lib/format';
import { useDashboard } from '../monitoring';
import { typeLabel } from './DatabasePage';
import { kindLabel } from './SyncLogPage';

export function DashboardPage() {
  const { t } = useTranslation();
  const board = useDashboard();
  if (board.isPending) return <Loader />;
  if (board.isError) {
    return (
      <Stack>
        <Title order={2}>{t('nav.dashboard')}</Title>
        <Alert color="red">{errorMessage(board.error)}</Alert>
      </Stack>
    );
  }
  const d = board.data;
  return (
    <Stack>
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

      <SimpleGrid cols={{ base: 1, xs: 2, md: 5 }}>
        <Stat label={t('dashboard.devicesOnline')} value={`${d.devices.online} / ${d.devices.total}`} hint={t('dashboard.devicesOnlineHint')} />
        <Stat label={t('dashboard.syncedToday')} value={d.devices.syncedToday} hint={t('dashboard.blocked', { count: d.devices.blocked })} />
        <Stat label={t('dashboard.syncs')} value={d.last24h.syncs} hint={t('dashboard.pushes', { count: d.last24h.pushes, changes: d.last24h.changesPulled })} />
        <Stat
          label={t('dashboard.errors')}
          value={d.last24h.errors}
          color={d.last24h.errors > 0 ? 'red' : undefined}
          hint={
            // Named only when there are some.
            d.last24h.failedSignIns > 0 && (
              <Anchor size="xs" renderRoot={(props) => <Link {...props} to="/sync-log" search={{ errors: true }} />}>
                {t('dashboard.failedSignIns', { count: d.last24h.failedSignIns })}
              </Anchor>
            )
          }
        />
        <Stat
          label={t('dashboard.conflicts')}
          value={d.conflicts}
          color={d.conflicts > 0 ? 'orange' : undefined}
          hint={
            <Anchor size="xs" renderRoot={(props) => <Link {...props} to="/conflicts" />}>
              {t('dashboard.conflictsHint')}
            </Anchor>
          }
        />
      </SimpleGrid>

      {d.devices.total === 0 && <GettingStarted d={d} />}

      <Grid gap="md">
        <Grid.Col span={{ base: 12, lg: 8 }}>
          <Stack>
            <RecentSyncs devices={d.recentSyncs} profiles={d.profiles} />
            <RecentErrors entries={d.recentErrors} />
          </Stack>
        </Grid.Col>
        <Grid.Col span={{ base: 12, lg: 4 }}>
          <Stack>
            <DatabaseCard database={d.database} />
            <ProfilesCard profiles={d.profiles} />
          </Stack>
        </Grid.Col>
      </Grid>

      <Footer d={d} />
    </Stack>
  );
}

/** Until the first device signs in: the steps to the first sync, those done checked, the next one highlighted. */
function GettingStarted({ d }: { d: DashboardDto }) {
  const { t } = useTranslation();
  const steps = [
    { key: 'database', label: t('dashboard.step.database'), hint: t('dashboard.step.databaseHint'), done: d.database.state === 'connected', link: (p: Record<string, unknown>) => <Link {...p} to="/database" /> },
    { key: 'users', label: t('dashboard.step.users'), hint: t('dashboard.step.usersHint'), done: d.users.total > 0, link: (p: Record<string, unknown>) => <Link {...p} to="/users" /> },
    // Profiles lists those that have users: one of them must be published.
    { key: 'profiles', label: t('dashboard.step.profiles'), hint: t('dashboard.step.profilesHint'), done: d.profiles.some((p) => p.version !== null), link: (p: Record<string, unknown>) => <Link {...p} to="/profiles" /> },
    { key: 'devices', label: t('dashboard.step.devices'), hint: t('dashboard.step.devicesHint'), done: d.devices.total > 0, link: (p: Record<string, unknown>) => <Link {...p} to="/devices" /> },
  ] as const;
  const next = steps.findIndex((s) => !s.done);
  return (
    <Card withBorder>
      <Stack gap="md">
        <div>
          <Title order={4}>{t('dashboard.gettingStarted')}</Title>
          <Text size="sm" c="dimmed">
            {t('dashboard.gettingStartedIntro', { done: steps.filter((s) => s.done).length, count: steps.length })}
          </Text>
        </div>
        <Stack gap="sm">
          {steps.map((step, i) => (
            <Group key={step.key} gap="sm" wrap="nowrap" align="flex-start">
              <ThemeIcon radius="xl" size={26} color={step.done || i === next ? 'teal' : 'gray'} variant={step.done ? 'filled' : i === next ? 'light' : 'default'}>
                {step.done ? (
                  <IconCheck size={16} />
                ) : (
                  <Text size="xs" fw={700}>
                    {i + 1}
                  </Text>
                )}
              </ThemeIcon>
              <div>
                <Anchor size="sm" fw={i === next ? 700 : 500} c={step.done ? 'dimmed' : undefined} td={step.done ? 'line-through' : undefined} renderRoot={step.link}>
                  {step.label}
                </Anchor>
                {!step.done && (
                  <Text size="xs" c="dimmed">
                    {step.hint}
                  </Text>
                )}
              </div>
            </Group>
          ))}
        </Stack>
      </Stack>
    </Card>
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

/** A card with a title and a link to the page that shows everything. */
function Section({ title, link, children }: { title: string; link: ReactNode; children: ReactNode }) {
  return (
    <Card withBorder>
      <Stack gap="sm">
        <Group justify="space-between">
          <Title order={4}>{title}</Title>
          {link}
        </Group>
        {children}
      </Stack>
    </Card>
  );
}

function Dot({ on, label }: { on: boolean; label: string }) {
  return (
    <Tooltip label={label}>
      <Box w={8} h={8} style={{ borderRadius: '50%', flexShrink: 0 }} bg={on ? 'teal.6' : 'gray.4'} />
    </Tooltip>
  );
}

function RecentSyncs({ devices, profiles }: { devices: DeviceDto[]; profiles: DashboardProfile[] }) {
  const { t } = useTranslation();
  const latest = new Map(profiles.map((p) => [p.id, p.version]));
  return (
    <Section
      title={t('dashboard.recentSyncs')}
      link={
        <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/devices" />}>
          {t('dashboard.allDevices')}
        </Anchor>
      }
    >
      {devices.length === 0 ? (
        <Text size="sm" c="dimmed">
          {t('dashboard.recentSyncsNone')}
        </Text>
      ) : (
        <Table.ScrollContainer minWidth={600}>
          <Table verticalSpacing={6}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('syncLog.device')}</Table.Th>
                <Table.Th>{t('syncLog.user')}</Table.Th>
                <Table.Th>{t('dashboard.profile')}</Table.Th>
                <Table.Th>{t('dashboard.lastSync')}</Table.Th>
                <Table.Th>{t('dashboard.status')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {devices.map((dev) => {
                const newest = dev.synced ? latest.get(dev.synced.profileId) : undefined;
                const behind = dev.synced !== null && newest !== undefined && newest !== null && newest > dev.synced.version;
                return (
                  <Table.Tr key={dev.id}>
                    <Table.Td>
                      <Group gap={8} wrap="nowrap">
                        <Dot on={dev.online} label={dev.online ? t('devices.online') : t('devices.offline')} />
                        <div>
                          <Text size="sm">{dev.name}</Text>
                          <Text size="xs" c="dimmed">
                            {[dev.platform, dev.clientVersion].filter(Boolean).join(' ')}
                          </Text>
                        </div>
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/users/$userId" params={{ userId: dev.userId }} />}>
                        {dev.username}
                      </Anchor>
                    </Table.Td>
                    <Table.Td>
                      {dev.synced ? (
                        <Group gap={6} wrap="nowrap">
                          <Text size="sm">{dev.synced.profileName ?? t('devices.deletedProfile')}</Text>
                          <Tooltip label={t('dashboard.behind', { version: newest ?? '' })} disabled={!behind} multiline maw={280}>
                            <Badge size="sm" variant="light" color={behind ? 'orange' : 'gray'}>
                              {t('dashboard.versionShort', { version: dev.synced.version })}
                            </Badge>
                          </Tooltip>
                        </Group>
                      ) : (
                        <Text size="sm" c="dimmed">
                          —
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <Tooltip label={dateTime(dev.lastSyncAt)}>
                        <Text size="sm" style={{ whiteSpace: 'nowrap' }}>
                          {timeAgo(dev.lastSyncAt)}
                        </Text>
                      </Tooltip>
                    </Table.Td>
                    <Table.Td>
                      {dev.blocked ? (
                        <Badge color="red" variant="light">
                          {t('devices.blocked')}
                        </Badge>
                      ) : dev.lastError ? (
                        <Tooltip label={t('devices.lastError', { time: timeAgo(dev.lastError.at), error: dev.lastError.message ?? dev.lastError.code ?? '' })} multiline maw={360}>
                          <Badge
                            color="red"
                            variant="light"
                            style={{ cursor: 'pointer' }}
                            renderRoot={(props) => <Link {...props} to="/sync-log" search={{ deviceId: dev.id }} />}
                          >
                            {t('dashboard.failed')}
                          </Badge>
                        </Tooltip>
                      ) : (
                        <Badge color="teal" variant="light">
                          {t('syncLog.ok')}
                        </Badge>
                      )}
                    </Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Section>
  );
}

function RecentErrors({ entries }: { entries: SyncLogEntryDto[] }) {
  const { t } = useTranslation();
  return (
    <Section
      title={t('dashboard.recentErrors')}
      link={
        <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/sync-log" search={{ errors: true }} />}>
          {t('nav.syncLog')}
        </Anchor>
      }
    >
      {entries.length === 0 ? (
        <Group gap={6}>
          <IconCircleCheck size={16} color="var(--mantine-color-teal-6)" />
          <Text size="sm" c="dimmed">
            {t('dashboard.recentErrorsNone')}
          </Text>
        </Group>
      ) : (
        <Table.ScrollContainer minWidth={600}>
          <Table verticalSpacing={6}>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('syncLog.time')}</Table.Th>
                <Table.Th>{t('syncLog.device')}</Table.Th>
                <Table.Th>{t('syncLog.kind')}</Table.Th>
                <Table.Th>{t('dashboard.reason')}</Table.Th>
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
                    <Text size="sm">{e.deviceName || '—'}</Text>
                    <Text size="xs" c="dimmed">
                      {e.username}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm">{kindLabel(t, e.kind)}</Text>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm" c="red.7" lineClamp={2} title={e.message ?? undefined}>
                      {e.message ?? e.code ?? e.status}
                    </Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Section>
  );
}

function DatabaseCard({ database: db }: { database: DashboardDatabase }) {
  const { t } = useTranslation();
  const tr = db.tracking;
  return (
    <Section
      title={t('nav.database')}
      link={
        <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/database" />}>
          {t('dashboard.open')}
        </Anchor>
      }
    >
      <Group gap="xs">
        <Badge color={db.state === 'connected' ? 'teal' : db.state === 'error' ? 'red' : 'gray'} variant="light">
          {db.state === 'connected' ? t('database.state.connected') : db.state === 'error' ? t('database.state.error') : t('database.state.notConfigured')}
        </Badge>
        {db.type && <Text size="sm">{typeLabel(t, db.type)}</Text>}
      </Group>
      {db.error && (
        <Text size="sm" c="red.7">
          {db.error}
        </Text>
      )}
      {tr && (
        <Stack gap={4}>
          <Group justify="space-between">
            <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/tracking" />}>
              {t('dashboard.trackedTables', { count: tr.tables })}
            </Anchor>
            {tr.broken > 0 && (
              <Badge color="red" variant="light">
                {t('dashboard.needRepair', { count: tr.broken })}
              </Badge>
            )}
          </Group>
          <Text size="sm" c="dimmed">
            {tr.version === null ? t('tracking.notInstalled') : t('tracking.version', { version: tr.version })}
          </Text>
          <Tooltip label={dateTime(tr.lastChangeAt)} disabled={!tr.lastChangeAt}>
            <Text size="sm" c="dimmed">
              {t('tracking.lastChange')}: {tr.lastChangeAt ? timeAgo(tr.lastChangeAt) : t('tracking.noChanges')}
            </Text>
          </Tooltip>
        </Stack>
      )}
    </Section>
  );
}

function ProfilesCard({ profiles }: { profiles: DashboardProfile[] }) {
  const { t } = useTranslation();
  return (
    <Section
      title={t('nav.profiles')}
      link={
        <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/profiles" />}>
          {t('dashboard.open')}
        </Anchor>
      }
    >
      {profiles.length === 0 ? (
        <Text size="sm" c="dimmed">
          {t('dashboard.profilesNone')}
        </Text>
      ) : (
        <Stack gap="md">
          {profiles.map((p) => {
            const done = p.devices > 0 && p.upToDate === p.devices;
            return (
              <Stack key={p.id} gap={4}>
                <Group justify="space-between" wrap="nowrap">
                  <Anchor size="sm" fw={500} renderRoot={(props) => <Link {...props} to="/profiles/$profileId" params={{ profileId: p.id }} />}>
                    {p.name}
                  </Anchor>
                  <Badge size="sm" variant="outline" color={p.version === null ? 'gray' : 'teal'}>
                    {p.version === null ? t('publish.notPublished') : t('publish.version', { version: p.version })}
                  </Badge>
                </Group>
                {p.version !== null &&
                  (p.devices === 0 ? (
                    <Text size="xs" c="dimmed">
                      {t('dashboard.noDevices')}
                    </Text>
                  ) : (
                    <>
                      <Progress value={(p.upToDate / p.devices) * 100} color={done ? 'teal' : 'orange'} size="sm" />
                      <Text size="xs" c="dimmed">
                        {t('dashboard.upToDate', { count: p.devices, upToDate: p.upToDate })}
                      </Text>
                    </>
                  ))}
              </Stack>
            );
          })}
        </Stack>
      )}
    </Section>
  );
}

function Footer({ d }: { d: DashboardDto }) {
  const { t } = useTranslation();
  return (
    <Text size="xs" c="dimmed">
      {t('dashboard.users', { count: d.users.total, disabled: d.users.disabled })}
      {d.lastPrune &&
        ' · ' +
          (d.lastPrune.ok
            ? t('dashboard.lastPrune', { time: timeAgo(d.lastPrune.at), count: d.lastPrune.removed })
            : t('dashboard.lastPruneFailed', { time: timeAgo(d.lastPrune.at), error: d.lastPrune.error ?? '' }))}
    </Text>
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
