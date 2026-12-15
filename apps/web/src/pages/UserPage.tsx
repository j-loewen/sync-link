import { useEffect, useState, type FormEvent } from 'react';
import { Alert, Anchor, Button, Card, Group, Loader, PasswordInput, Select, SimpleGrid, Stack, Switch, Text, TextInput, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconArrowLeft } from '@tabler/icons-react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { SyncUserDto, VariableValue } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { DevicesTable } from '../components/DevicesTable';
import { VariableInput } from '../components/VariableInput';
import { dateTime } from '../lib/format';
import { useProfiles } from '../profiles';
import { useDeleteUser, useDevices, useUpdateUser, useUser, useVariables } from '../users';

export function UserPage({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const user = useUser(userId);
  return (
    <Stack maw={960}>
      <Anchor component={Link} to="/users" size="sm">
        <Group gap={4}>
          <IconArrowLeft size={14} />
          {t('users.back')}
        </Group>
      </Anchor>
      {user.isPending ? (
        <Loader />
      ) : user.isError ? (
        <Alert color="red">{errorMessage(user.error)}</Alert>
      ) : (
        <>
          <Title order={2}>{user.data.displayName || user.data.username}</Title>
          <ProfileCard key={user.data.id} user={user.data} />
          {user.data.source === 'local' && <PasswordCard userId={user.data.id} />}
          <Card withBorder>
            <Title order={4} mb="sm">
              {t('users.devices')}
            </Title>
            <UserDevices userId={user.data.id} />
          </Card>
          <DeleteCard user={user.data} />
        </>
      )}
    </Stack>
  );
}

function ProfileCard({ user }: { user: SyncUserDto }) {
  const { t } = useTranslation();
  const variables = useVariables();
  const profiles = useProfiles();
  const update = useUpdateUser(user.id);
  const [profileId, setProfileId] = useState<string | null>(user.profileId);
  const [username, setUsername] = useState(user.username);
  const [displayName, setDisplayName] = useState(user.displayName);
  const [enabled, setEnabled] = useState(user.enabled);
  const [values, setValues] = useState<Record<string, VariableValue>>(user.variables);
  // Saved elsewhere (e.g. a variable was removed): show the new state.
  useEffect(() => setValues(user.variables), [user.variables]);

  const external = user.source === 'external';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    update.mutate(
      // An external user's other fields come from the user source.
      external ? { profileId } : { username, displayName, enabled, variables: values, profileId },
      { onSuccess: () => notifications.show({ color: 'teal', message: t('users.saved') }) },
    );
  };
  return (
    <Card withBorder>
      <form onSubmit={submit}>
        <Stack>
          <Title order={4}>{t('users.profile')}</Title>
          {external && (
            <Alert color={user.missingSince ? 'orange' : 'grape'} variant="light">
              {user.missingSince ? t('users.missingHint', { time: dateTime(user.missingSince) }) : t('users.externalHint')}
            </Alert>
          )}
          {update.isError && <Alert color="red">{errorMessage(update.error)}</Alert>}
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <TextInput
              label={t('users.username')}
              description={external ? undefined : t('users.usernameHint')}
              required
              minLength={external ? undefined : 3}
              maxLength={external ? undefined : 32}
              disabled={external}
              value={username}
              onChange={(e) => setUsername(e.currentTarget.value)}
            />
            <TextInput label={t('users.displayName')} maxLength={100} disabled={external} value={displayName} onChange={(e) => setDisplayName(e.currentTarget.value)} />
          </SimpleGrid>
          <Switch label={t('users.enabledLabel')} description={t('users.enabledHint')} disabled={external} checked={enabled} onChange={(e) => setEnabled(e.currentTarget.checked)} />
          <Select
            label={t('users.profile')}
            description={t('users.profileHint')}
            placeholder={t('users.noProfile')}
            data={(profiles.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
            value={profileId}
            onChange={setProfileId}
            clearable
            w={320}
          />
          <Title order={5}>{t('users.variables')}</Title>
          {variables.data && variables.data.length > 0 ? (
            <SimpleGrid cols={{ base: 1, sm: 2 }}>
              {variables.data.map((def) => (
                <VariableInput key={def.name} def={def} disabled={external} value={values[def.name]} onChange={(v) => setValues((cur) => ({ ...cur, [def.name]: v }))} />
              ))}
            </SimpleGrid>
          ) : (
            <Text size="sm" c="dimmed">
              {t('users.noVariablesHint')}
            </Text>
          )}
          <Group>
            <Button type="submit" loading={update.isPending}>
              {t('common.save')}
            </Button>
          </Group>
        </Stack>
      </form>
    </Card>
  );
}

function PasswordCard({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const update = useUpdateUser(userId);
  const [password, setPassword] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    update.mutate(
      { password },
      {
        onSuccess: () => {
          setPassword('');
          notifications.show({ color: 'teal', message: t('users.passwordSet') });
        },
      },
    );
  };
  return (
    <Card withBorder>
      <form onSubmit={submit}>
        <Stack>
          <Title order={4}>{t('users.password')}</Title>
          <Text size="sm" c="dimmed">
            {t('users.passwordCardHint')}
          </Text>
          {update.isError && <Alert color="red">{errorMessage(update.error)}</Alert>}
          <Group align="flex-end">
            <PasswordInput label={t('users.newPassword')} description={t('users.passwordHint')} required minLength={8} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} w={320} />
            <Button type="submit" variant="default" loading={update.isPending}>
              {t('users.setPassword')}
            </Button>
          </Group>
        </Stack>
      </form>
    </Card>
  );
}

function UserDevices({ userId }: { userId: string }) {
  const devices = useDevices(userId);
  if (devices.isPending) return <Loader />;
  if (devices.isError) return <Alert color="red">{errorMessage(devices.error)}</Alert>;
  return <DevicesTable devices={devices.data} />;
}

function DeleteCard({ user }: { user: SyncUserDto }) {
  const { t } = useTranslation();
  const remove = useDeleteUser();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  return (
    <Card withBorder>
      <Group justify="space-between">
        <Stack gap={2}>
          <Text fw={600}>{t('users.delete')}</Text>
          <Text size="sm" c="dimmed">
            {user.source === 'external' ? t('users.deleteExternalHint') : t('users.deleteHint')}
          </Text>
        </Stack>
        <Button color="red" variant="light" onClick={() => setAsking(true)}>
          {t('users.delete')}
        </Button>
      </Group>
      <ConfirmModal
        opened={asking}
        title={t('users.delete')}
        confirmLabel={t('users.delete')}
        loading={remove.isPending}
        onClose={() => setAsking(false)}
        onConfirm={() =>
          remove.mutate(user.id, {
            onSuccess: () => void navigate({ to: '/users' }),
            onError: (err) => notifications.show({ color: 'red', message: errorMessage(err) }),
          })
        }
      >
        {t('users.deleteConfirm', { name: user.username, count: user.deviceCount })}
      </ConfirmModal>
    </Card>
  );
}
