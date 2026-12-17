import { useState } from 'react';
import { Alert, Button, Card, Grid, Loader, Modal, NavLink, Stack, Text, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconHistory } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import type { ProfileDto } from '@sync-link/protocol';
import { errorMessage } from '../../api';
import { dateTime, timeAgo } from '../../lib/format';
import { useRestoreVersion, useVersion, useVersions } from '../../profiles';
import { ConfirmModal } from '../ConfirmModal';
import { fillClasses } from '../Fill';
import { ChangeList } from './ChangeList';

/** Published versions, what each changed, and restoring one as the draft. */
export function HistoryModal({
  profileId,
  opened,
  dirty,
  onClose,
  onRestored,
}: {
  profileId: string;
  opened: boolean;
  /** The editor has unsaved changes: restoring would throw them away, so it waits. */
  dirty: boolean;
  onClose: () => void;
  onRestored: (profile: ProfileDto) => void;
}) {
  const { t } = useTranslation();
  const versions = useVersions(profileId, opened);
  const [chosen, setChosen] = useState<number | null>(null);
  const selected = chosen ?? versions.data?.[0]?.version ?? null;
  const version = useVersion(profileId, opened ? selected : null);
  const restore = useRestoreVersion(profileId);
  const [asking, setAsking] = useState(false);

  return (
    <Modal opened={opened} onClose={onClose} title={t('history.title')} size="xl">
      {versions.isPending ? (
        <Loader size="sm" />
      ) : versions.isError ? (
        <Alert color="red">{errorMessage(versions.error)}</Alert>
      ) : versions.data.length === 0 ? (
        <Text size="sm" c="dimmed">
          {t('history.none')}
        </Text>
      ) : (
        <Grid gap="md">
          <Grid.Col span={{ base: 12, sm: 4 }} className={`${fillClasses.scroll} ${fillClasses.dialogPart}`}>
            {versions.data.map((v) => (
              <NavLink
                key={v.version}
                active={v.version === selected}
                leftSection={<IconHistory size={16} />}
                label={t('history.version', { version: v.version })}
                description={timeAgo(v.createdAt)}
                onClick={() => setChosen(v.version)}
              />
            ))}
          </Grid.Col>
          <Grid.Col span={{ base: 12, sm: 8 }} className={`${fillClasses.scroll} ${fillClasses.dialogPart}`}>
            <Card withBorder>
              {version.isPending ? (
                <Loader size="sm" />
              ) : version.isError ? (
                <Alert color="red">{errorMessage(version.error)}</Alert>
              ) : (
                <Stack gap="sm">
                  <Title order={5}>{t('history.version', { version: version.data.version })}</Title>
                  <Text size="xs" c="dimmed">
                    {t('history.publishedAt', { date: dateTime(version.data.createdAt), count: version.data.tableCount })}
                  </Text>
                  <Text size="sm" fw={500}>
                    {version.data.version === 1 ? t('history.firstChanges') : t('history.changes', { version: version.data.version - 1 })}
                  </Text>
                  <ChangeList changes={version.data.changes} initial={version.data.version === 1} />
                  <Button variant="default" size="xs" disabled={dirty} onClick={() => setAsking(true)} style={{ alignSelf: 'flex-start' }}>
                    {t('history.restore')}
                  </Button>
                  {dirty && (
                    <Text size="xs" c="dimmed">
                      {t('history.saveFirst')}
                    </Text>
                  )}
                </Stack>
              )}
            </Card>
          </Grid.Col>
        </Grid>
      )}
      <ConfirmModal
        opened={asking}
        title={t('history.restore')}
        confirmLabel={t('history.restore')}
        loading={restore.isPending}
        onClose={() => setAsking(false)}
        onConfirm={() =>
          selected !== null &&
          restore.mutate(selected, {
            onSuccess: (profile) => {
              setAsking(false);
              onRestored(profile);
              onClose();
              notifications.show({ color: 'teal', message: t('history.restored', { version: selected }) });
            },
            onError: (err) => notifications.show({ color: 'red', message: errorMessage(err) }),
          })
        }
      >
        {t('history.restoreConfirm', { version: selected })}
      </ConfirmModal>
    </Modal>
  );
}
