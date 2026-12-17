import { useEffect, useState, type FormEvent } from 'react';
import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Loader,
  Modal,
  PasswordInput,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconPlus, IconTrash } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { VARIABLE_TYPES, type VariableDefinition, type VariableValue } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { FillPage, fillClasses, Scroll, TableCard } from '../components/Fill';
import { VariableInput } from '../components/VariableInput';
import { timeAgo } from '../lib/format';
import { useProfiles } from '../profiles';
import { useCreateUser, useSaveVariables, useUsers, useVariables } from '../users';
import { UserSourcePanel } from './UserSourcePanel';

export function UsersPage() {
  const { t } = useTranslation();
  return (
    <FillPage>
      <Title order={2}>{t('nav.users')}</Title>
      <Tabs defaultValue="users" keepMounted={false} className={fillClasses.fill}>
        <Tabs.List mb="md">
          <Tabs.Tab value="users">{t('users.tabUsers')}</Tabs.Tab>
          <Tabs.Tab value="variables">{t('users.tabVariables')}</Tabs.Tab>
          <Tabs.Tab value="source">{t('users.tabSource')}</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="users" className={fillClasses.fill}>
          <UserList />
        </Tabs.Panel>
        <Tabs.Panel value="variables" className={fillClasses.scroll}>
          <VariablesEditor />
        </Tabs.Panel>
        <Tabs.Panel value="source" className={fillClasses.scroll}>
          <UserSourcePanel />
        </Tabs.Panel>
      </Tabs>
    </FillPage>
  );
}

function UserList() {
  const { t } = useTranslation();
  const users = useUsers();
  const profiles = useProfiles();
  const profileName = new Map((profiles.data ?? []).map((p) => [p.id, p.name]));
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  return (
    <Stack className={fillClasses.fill}>
      <Group justify="space-between">
        <Text size="sm" c="dimmed" maw={640}>
          {t('users.intro')}
        </Text>
        <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>
          {t('users.add')}
        </Button>
      </Group>
      <TableCard>
        {users.isPending ? (
          <Loader />
        ) : users.isError ? (
          <Alert color="red">{errorMessage(users.error)}</Alert>
        ) : users.data.length === 0 ? (
          <Text size="sm" c="dimmed">
            {t('users.none')}
          </Text>
        ) : (
          <Scroll>
            <Table highlightOnHover verticalSpacing={6} stickyHeader miw={560}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('users.username')}</Table.Th>
                  <Table.Th>{t('users.displayName')}</Table.Th>
                  <Table.Th>{t('users.profile')}</Table.Th>
                  <Table.Th>{t('users.devices')}</Table.Th>
                  <Table.Th>{t('users.lastSeen')}</Table.Th>
                  <Table.Th>{t('users.status')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {users.data.map((u) => (
                  <Table.Tr key={u.id} style={{ cursor: 'pointer' }} onClick={() => void navigate({ to: '/users/$userId', params: { userId: u.id } })}>
                    <Table.Td>
                      <Group gap={6} wrap="nowrap">
                        <Text size="sm" fw={500}>
                          {u.username}
                        </Text>
                        {u.source === 'external' && (
                          <Badge size="xs" variant="outline" color="grape">
                            {t('users.external')}
                          </Badge>
                        )}
                      </Group>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{u.displayName}</Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm" c={u.profileId ? undefined : 'dimmed'}>
                        {(u.profileId && profileName.get(u.profileId)) || t('users.noProfile')}
                      </Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{u.deviceCount}</Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{timeAgo(u.lastSeenAt) || '—'}</Text>
                    </Table.Td>
                    <Table.Td>
                      {u.missingSince ? (
                        <Badge color="orange" variant="light">
                          {t('users.missing')}
                        </Badge>
                      ) : u.enabled ? (
                        <Badge color="teal" variant="light">
                          {t('users.enabled')}
                        </Badge>
                      ) : (
                        <Badge color="gray" variant="light">
                          {t('users.disabled')}
                        </Badge>
                      )}
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Scroll>
        )}
      </TableCard>
      <CreateUserModal opened={creating} onClose={() => setCreating(false)} />
    </Stack>
  );
}

function CreateUserModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const variables = useVariables();
  const create = useCreateUser();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [values, setValues] = useState<Record<string, VariableValue>>({});

  const close = () => {
    setUsername('');
    setDisplayName('');
    setPassword('');
    setEnabled(true);
    setValues({});
    create.reset();
    onClose();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate(
      { username, displayName, password, enabled, variables: values },
      {
        onSuccess: (user) => {
          close();
          void navigate({ to: '/users/$userId', params: { userId: user.id } });
        },
      },
    );
  };
  return (
    <Modal opened={opened} onClose={close} title={t('users.add')} size="lg">
      <form onSubmit={submit}>
        <Stack>
          {create.isError && <Alert color="red">{errorMessage(create.error)}</Alert>}
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <TextInput label={t('users.username')} description={t('users.usernameHint')} required autoFocus minLength={3} maxLength={32} value={username} onChange={(e) => setUsername(e.currentTarget.value)} />
            <TextInput label={t('users.displayName')} maxLength={100} value={displayName} onChange={(e) => setDisplayName(e.currentTarget.value)} />
          </SimpleGrid>
          <PasswordInput label={t('users.password')} description={t('users.passwordHint')} required minLength={8} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} />
          <Switch label={t('users.enabledLabel')} checked={enabled} onChange={(e) => setEnabled(e.currentTarget.checked)} />
          {(variables.data?.length ?? 0) > 0 && (
            <>
              <Title order={5}>{t('users.variables')}</Title>
              <SimpleGrid cols={{ base: 1, sm: 2 }}>
                {variables.data!.map((def) => (
                  <VariableInput key={def.name} def={def} value={values[def.name]} onChange={(v) => setValues((cur) => ({ ...cur, [def.name]: v }))} />
                ))}
              </SimpleGrid>
            </>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" loading={create.isPending}>
              {t('users.create')}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

type Draft = VariableDefinition & { key: number };

function VariablesEditor() {
  const { t } = useTranslation();
  const variables = useVariables();
  const save = useSaveVariables();
  const [draft, setDraft] = useState<Draft[] | null>(null);
  const [nextKey, setNextKey] = useState(0);

  // Start editing from the saved list (again after saving).
  useEffect(() => {
    if (variables.data && draft === null) {
      setDraft(variables.data.map((v, i) => ({ ...v, key: i })));
      setNextKey(variables.data.length);
    }
  }, [variables.data, draft]);

  if (variables.isPending || draft === null) return <Loader />;
  if (variables.isError) return <Alert color="red">{errorMessage(variables.error)}</Alert>;

  const change = (key: number, patch: Partial<VariableDefinition>) => setDraft(draft.map((d) => (d.key === key ? { ...d, ...patch } : d)));
  const removed = variables.data.filter((v) => !draft.some((d) => d.name === v.name)).map((v) => v.name);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(
      draft.map(({ key: _key, ...v }) => v),
      {
        onSuccess: () => {
          setDraft(null);
          notifications.show({ color: 'teal', message: t('users.variablesSaved') });
        },
      },
    );
  };

  return (
    <form onSubmit={submit}>
      <Stack maw={860}>
        <Text size="sm" c="dimmed">
          {t('users.variablesIntro')}
        </Text>
        <Card withBorder>
          <Stack gap="xs">
            {draft.length === 0 && (
              <Text size="sm" c="dimmed">
                {t('users.noVariables')}
              </Text>
            )}
            {draft.map((d) => (
              <Group key={d.key} align="flex-end" wrap="nowrap">
                <TextInput label={t('users.variableName')} required value={d.name} onChange={(e) => change(d.key, { name: e.currentTarget.value })} w={200} />
                <Select
                  label={t('users.variableType')}
                  data={VARIABLE_TYPES.map((type) => ({ value: type, label: typeLabel(t, type) }))}
                  value={d.type}
                  onChange={(v) => v && change(d.key, { type: v as VariableDefinition['type'] })}
                  allowDeselect={false}
                  w={140}
                />
                <TextInput label={t('users.variableDescription')} value={d.description} onChange={(e) => change(d.key, { description: e.currentTarget.value })} style={{ flex: 1 }} />
                <ActionIcon variant="subtle" color="red" size="lg" mb={2} aria-label={t('users.removeVariable')} onClick={() => setDraft(draft.filter((x) => x.key !== d.key))}>
                  <IconTrash size={16} />
                </ActionIcon>
              </Group>
            ))}
            <Group>
              <Button
                variant="subtle"
                leftSection={<IconPlus size={16} />}
                onClick={() => {
                  setDraft([...draft, { key: nextKey, name: '', type: 'string', description: '' }]);
                  setNextKey(nextKey + 1);
                }}
              >
                {t('users.addVariable')}
              </Button>
            </Group>
          </Stack>
        </Card>
        {removed.length > 0 && <Alert color="orange">{t('users.removedVariablesHint', { names: removed.join(', ') })}</Alert>}
        {save.isError && <Alert color="red">{errorMessage(save.error)}</Alert>}
        <Group>
          <Button type="submit" loading={save.isPending}>
            {t('common.save')}
          </Button>
          <Button variant="default" onClick={() => setDraft(null)}>
            {t('users.discard')}
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

function typeLabel(t: (key: string) => string, type: VariableDefinition['type']): string {
  switch (type) {
    case 'string':
      return t('users.typeString');
    case 'number':
      return t('users.typeNumber');
    case 'boolean':
      return t('users.typeBoolean');
  }
}
