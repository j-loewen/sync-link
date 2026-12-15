import { useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, useNavigate } from '@tanstack/react-router';
import { Alert, Button, Center, Group, Loader, Paper, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../api';
import { useAuthStatus, useLogin, useMe, useSetup } from '../auth';
import { Logo } from '../components/Logo';
import { ThemeToggle } from '../components/ThemeToggle';

function AuthCard({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <Center mih="100dvh" p="md">
      <Stack w="100%" maw={400} gap="lg">
        <Group justify="space-between">
          <Logo />
          <ThemeToggle />
        </Group>
        <Paper withBorder radius="md" p="xl" shadow="sm">
          <Title order={2} size="h3" mb={subtitle ? 4 : 'md'}>
            {title}
          </Title>
          {subtitle && (
            <Text c="dimmed" size="sm" mb="md">
              {subtitle}
            </Text>
          )}
          {children}
        </Paper>
      </Stack>
    </Center>
  );
}

const Loading = () => (
  <Center mih="100dvh">
    <Loader />
  </Center>
);

function ErrorAlert({ error }: { error: unknown }) {
  return (
    <Alert color="red" icon={<IconAlertCircle size={18} />}>
      {errorMessage(error)}
    </Alert>
  );
}

export function LoginPage() {
  const { t } = useTranslation();
  const me = useMe();
  const status = useAuthStatus();
  const login = useLogin();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  if (me.isPending || status.isPending) return <Loading />;
  if (me.data) return <Navigate to="/" />;
  if (status.data?.needsSetup) return <Navigate to="/setup" />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate({ username, password }, { onSuccess: () => void navigate({ to: '/' }) });
  };

  return (
    <AuthCard title={t('auth.signIn')}>
      <form onSubmit={submit}>
        <Stack>
          {login.isError && <ErrorAlert error={login.error} />}
          <TextInput label={t('auth.username')} autoComplete="username" required autoFocus value={username} onChange={(e) => setUsername(e.currentTarget.value)} />
          <PasswordInput label={t('auth.password')} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.currentTarget.value)} />
          <Button type="submit" loading={login.isPending} fullWidth>
            {t('auth.signIn')}
          </Button>
        </Stack>
      </form>
    </AuthCard>
  );
}

/** First start: creates the admin account. Only reachable while none exists. */
export function SetupPage() {
  const { t } = useTranslation();
  const me = useMe();
  const status = useAuthStatus();
  const setup = useSetup();
  const navigate = useNavigate();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');

  if (me.isPending || status.isPending) return <Loading />;
  if (me.data) return <Navigate to="/" />;
  if (!status.data?.needsSetup) return <Navigate to="/login" />;

  const mismatch = confirm.length > 0 && confirm !== password;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (mismatch) return;
    setup.mutate({ username, password }, { onSuccess: () => void navigate({ to: '/' }) });
  };

  return (
    <AuthCard title={t('auth.setup')} subtitle={t('auth.setupHint')}>
      <form onSubmit={submit}>
        <Stack>
          {setup.isError && <ErrorAlert error={setup.error} />}
          <TextInput label={t('auth.username')} description={t('auth.usernameHint')} autoComplete="username" required minLength={3} maxLength={32} value={username} onChange={(e) => setUsername(e.currentTarget.value)} />
          <PasswordInput label={t('auth.password')} description={t('auth.passwordHint')} autoComplete="new-password" required autoFocus minLength={8} value={password} onChange={(e) => setPassword(e.currentTarget.value)} />
          <PasswordInput label={t('auth.confirmPassword')} autoComplete="new-password" required error={mismatch && t('auth.mismatch')} value={confirm} onChange={(e) => setConfirm(e.currentTarget.value)} />
          <Button type="submit" loading={setup.isPending} fullWidth>
            {t('auth.createAdmin')}
          </Button>
        </Stack>
      </form>
    </AuthCard>
  );
}
