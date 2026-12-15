import { useState, type FormEvent } from 'react';
import { Alert, Button, Group, Modal, PasswordInput, Stack } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../api';
import { useChangePassword } from '../auth';

export function ChangePasswordModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const change = useChangePassword();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const mismatch = confirm.length > 0 && confirm !== next;

  const close = () => {
    setCurrent('');
    setNext('');
    setConfirm('');
    change.reset();
    onClose();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (mismatch) return;
    change.mutate(
      { currentPassword: current, newPassword: next },
      {
        onSuccess: () => {
          notifications.show({ color: 'teal', message: t('account.passwordChanged') });
          close();
        },
      },
    );
  };

  return (
    <Modal opened={opened} onClose={close} title={t('account.changePassword')}>
      <form onSubmit={submit}>
        <Stack>
          {change.isError && (
            <Alert color="red" icon={<IconAlertCircle size={18} />}>
              {errorMessage(change.error)}
            </Alert>
          )}
          <PasswordInput label={t('account.currentPassword')} autoComplete="current-password" required autoFocus value={current} onChange={(e) => setCurrent(e.currentTarget.value)} />
          <PasswordInput label={t('account.newPassword')} description={t('auth.passwordHint')} autoComplete="new-password" required minLength={8} value={next} onChange={(e) => setNext(e.currentTarget.value)} />
          <PasswordInput label={t('auth.confirmPassword')} autoComplete="new-password" required error={mismatch && t('auth.mismatch')} value={confirm} onChange={(e) => setConfirm(e.currentTarget.value)} />
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" loading={change.isPending}>
              {t('common.save')}
            </Button>
          </Group>
          <Alert variant="light">{t('account.otherSessionsHint')}</Alert>
        </Stack>
      </form>
    </Modal>
  );
}
