import { useEffect, useState, type FormEvent } from 'react';
import { Alert, Badge, Button, Card, Code, Group, List, Loader, NumberInput, Select, SimpleGrid, Stack, Switch, Table, Text, Textarea, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconRefresh } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { USER_SOURCE_COLUMNS, type UserSourceColumn, type UserSourceConfig, type UserSourceIssue, type UserSourceRefresh, type UserSourceTest } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { dateTime, timeAgo } from '../lib/format';
import { useProfiles } from '../profiles';
import { useRefreshUserSource, useSaveUserSource, useTestUserSource, useUserSource } from '../user-source';

const EXAMPLE = 'SELECT login AS username, password_hash, full_name AS display_name,\n       active AS enabled, region_id\nFROM technicians';

/** Users → User source: users imported from a query on the database. */
export function UserSourcePanel() {
  const { t } = useTranslation();
  const source = useUserSource();
  const [draft, setDraft] = useState<UserSourceConfig | null>(null);
  useEffect(() => {
    if (source.data && draft === null) setDraft(source.data.config);
  }, [source.data, draft]);

  if (source.isPending || (source.data && draft === null)) return <Loader />;
  if (source.isError) return <Alert color="red">{errorMessage(source.error)}</Alert>;
  return (
    <Stack maw={960}>
      <Text size="sm" c="dimmed">
        {t('userSource.intro')}
      </Text>
      <SettingsCard draft={draft!} setDraft={setDraft} />
      <StatusCard status={source.data.lastRefresh} externalUsers={source.data.externalUsers} enabled={source.data.config.enabled} />
    </Stack>
  );
}

function SettingsCard({ draft, setDraft }: { draft: UserSourceConfig; setDraft: (c: UserSourceConfig) => void }) {
  const { t } = useTranslation();
  const profiles = useProfiles();
  const save = useSaveUserSource();
  const test = useTestUserSource();
  const change = (patch: Partial<UserSourceConfig>) => setDraft({ ...draft, ...patch });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(draft, {
      onSuccess: (dto) =>
        notifications.show(
          dto.lastRefresh && !dto.lastRefresh.ok && dto.config.enabled
            ? { color: 'orange', message: t('userSource.savedButFailed') }
            : { color: 'teal', message: t('userSource.saved') },
        ),
    });
  };
  return (
    <Card withBorder>
      <form onSubmit={submit}>
        <Stack>
          <Title order={4}>{t('userSource.settings')}</Title>
          <Switch label={t('userSource.enabled')} description={t('userSource.enabledHint')} checked={draft.enabled} onChange={(e) => change({ enabled: e.currentTarget.checked })} />
          <Textarea
            label={t('userSource.query')}
            description={
              <>
                {t('userSource.queryHint')} <Code>{USER_SOURCE_COLUMNS.username}</Code>, <Code>{USER_SOURCE_COLUMNS.passwordHash}</Code> ·{' '}
                {t('userSource.queryOptional')} <Code>{USER_SOURCE_COLUMNS.displayName}</Code>, <Code>{USER_SOURCE_COLUMNS.enabled}</Code>,{' '}
                <Code>{USER_SOURCE_COLUMNS.passwordSalt}</Code> · {t('userSource.queryVariables')}
              </>
            }
            placeholder={EXAMPLE}
            required={draft.enabled}
            autosize
            minRows={4}
            maxRows={16}
            styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)', fontSize: 13 } }}
            value={draft.query}
            onChange={(e) => change({ query: e.currentTarget.value })}
          />
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <NumberInput
              label={t('userSource.refreshMinutes')}
              description={t('userSource.refreshMinutesHint')}
              min={1}
              max={1440}
              allowDecimal={false}
              value={draft.refreshMinutes}
              onChange={(v) => change({ refreshMinutes: typeof v === 'number' ? v : 15 })}
            />
            <Select
              label={t('userSource.defaultProfile')}
              description={t('userSource.defaultProfileHint')}
              placeholder={t('users.noProfile')}
              data={(profiles.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
              value={draft.defaultProfileId}
              onChange={(v) => change({ defaultProfileId: v })}
              clearable
            />
          </SimpleGrid>
          {save.isError && <Alert color="red">{errorMessage(save.error)}</Alert>}
          <Group>
            <Button type="submit" loading={save.isPending}>
              {t('userSource.save')}
            </Button>
            <Button variant="default" disabled={draft.query.trim() === ''} loading={test.isPending} onClick={() => test.mutate(draft.query)}>
              {t('userSource.test')}
            </Button>
          </Group>
          {test.isError && <Alert color="red">{errorMessage(test.error)}</Alert>}
          {test.data && <TestResult result={test.data} />}
        </Stack>
      </form>
    </Card>
  );
}

function TestResult({ result }: { result: UserSourceTest }) {
  const { t } = useTranslation();
  const variableNames = [...new Set(result.users.flatMap((u) => Object.keys(u.variables)))];
  return (
    <Stack gap="sm">
      <Alert color={result.fatal ? 'red' : 'teal'} title={result.fatal ? t('userSource.testFatal') : t('userSource.testOk', { count: result.userCount })}>
        <Group gap={6}>
          {result.columns.map((c) => (
            <ColumnBadge key={c.name} column={c} />
          ))}
        </Group>
      </Alert>
      <Issues issues={result.issues} />
      {result.users.length > 0 && (
        <Table.ScrollContainer minWidth={560}>
          <Table verticalSpacing={4} fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('users.username')}</Table.Th>
                <Table.Th>{t('users.displayName')}</Table.Th>
                <Table.Th>{t('users.status')}</Table.Th>
                <Table.Th>{t('userSource.hash')}</Table.Th>
                {variableNames.map((n) => (
                  <Table.Th key={n}>{n}</Table.Th>
                ))}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {result.users.map((u) => (
                <Table.Tr key={u.username}>
                  <Table.Td>{u.username}</Table.Td>
                  <Table.Td>{u.displayName}</Table.Td>
                  <Table.Td>{u.enabled ? t('users.enabled') : t('users.disabled')}</Table.Td>
                  <Table.Td>{u.hash}</Table.Td>
                  {variableNames.map((n) => (
                    <Table.Td key={n}>{n in u.variables ? String(u.variables[n]) : <Text span size="sm" c="dimmed">{t('users.notSet')}</Text>}</Table.Td>
                  ))}
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
          {result.userCount > result.users.length && (
            <Text size="xs" c="dimmed" mt={4}>
              {t('userSource.testMore', { count: result.userCount - result.users.length })}
            </Text>
          )}
        </Table.ScrollContainer>
      )}
    </Stack>
  );
}

function ColumnBadge({ column }: { column: UserSourceColumn }) {
  const { t } = useTranslation();
  if (column.field)
    return (
      <Badge variant="light" tt="none">
        {column.name}
      </Badge>
    );
  if (column.variable)
    return (
      <Badge variant="light" color="grape" tt="none">
        {t('userSource.columnVariable', { name: column.name, variable: column.variable })}
      </Badge>
    );
  return (
    <Badge variant="outline" color="gray" tt="none">
      {t('userSource.columnIgnored', { name: column.name })}
    </Badge>
  );
}

function Issues({ issues }: { issues: UserSourceIssue[] }) {
  const { t } = useTranslation();
  if (issues.length === 0) return null;
  return (
    <List size="sm" spacing={4}>
      {issues.map((i) => (
        <List.Item key={`${i.code}|${i.column ?? ''}`}>
          <Text size="sm" c="orange.8" span>
            {issueText(t, i)}
          </Text>
        </List.Item>
      ))}
    </List>
  );
}

function issueText(t: TFunction, i: UserSourceIssue): string {
  const vars = { count: i.count, example: i.example ?? '', column: i.column ?? '' };
  switch (i.code) {
    case 'missing_column':
      return t('userSource.issueMissingColumn', vars);
    case 'too_many_rows':
      return t('userSource.issueTooManyRows', vars);
    case 'no_rows':
      return t('userSource.issueNoRows', vars);
    case 'invalid_username':
      return t('userSource.issueInvalidUsername', vars);
    case 'duplicate_username':
      return t('userSource.issueDuplicateUsername', vars);
    case 'local_username':
      return t('userSource.issueLocalUsername', vars);
    case 'unknown_hash':
      return t('userSource.issueUnknownHash', vars);
    case 'variable_value':
      return t('userSource.issueVariableValue', vars);
    case 'enabled_value':
      return t('userSource.issueEnabledValue', vars);
  }
}

function StatusCard({ status, externalUsers, enabled }: { status: UserSourceRefresh | null; externalUsers: number; enabled: boolean }) {
  const { t } = useTranslation();
  const refresh = useRefreshUserSource();
  // Errors sync-link found itself have a text of their own; database errors keep the database's message.
  const fatal = status && !status.ok ? status.issues.find((i) => i.code === status.errorCode) : undefined;
  return (
    <Card withBorder>
      <Stack>
        <Group justify="space-between">
          <Title order={4}>{t('userSource.lastRefresh')}</Title>
          <Button
            variant="default"
            leftSection={<IconRefresh size={16} />}
            disabled={!enabled}
            loading={refresh.isPending}
            onClick={() => refresh.mutate(undefined, { onError: (err) => notifications.show({ color: 'red', message: errorMessage(err) }) })}
          >
            {t('userSource.refreshNow')}
          </Button>
        </Group>
        {status === null ? (
          <Text size="sm" c="dimmed">
            {t('userSource.neverRefreshed')}
          </Text>
        ) : (
          <>
            <Group gap="sm">
              {status.ok ? (
                <Badge color="teal" variant="light">
                  {t('userSource.ok')}
                </Badge>
              ) : (
                <Badge color="red" variant="light">
                  {t('userSource.failed')}
                </Badge>
              )}
              <Text size="sm" title={dateTime(status.at)}>
                {timeAgo(status.at)}
              </Text>
            </Group>
            {status.ok ? (
              <Text size="sm">{t('userSource.counts', { added: status.added, updated: status.updated, disabled: status.disabled, unchanged: status.unchanged, skipped: status.skipped })}</Text>
            ) : (
              <Alert color="red" title={t('userSource.unchanged')}>
                {fatal ? issueText(t, fatal) : status.error}
              </Alert>
            )}
            <Issues issues={status.issues.filter((i) => status.ok || i.code !== status.errorCode)} />
          </>
        )}
        <Text size="sm" c="dimmed">
          {t('userSource.externalUsers', { count: externalUsers })}
        </Text>
      </Stack>
    </Card>
  );
}
