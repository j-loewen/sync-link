import { useState } from 'react';
import { Alert, Button, Group, Modal, Select, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { ProfileImportAction, ProfileImportResult } from '@sync-link/protocol';
import { errorMessage } from '../../api';
import { useImportProfiles } from '../../profiles';

/** A file's content and what the server found in it (a dry run). */
export interface CheckedFile {
  content: unknown;
  result: ProfileImportResult;
}

/** Asks what to do with each profile of a file, then imports them. */
export function ImportModal({ file, onClose }: { file: CheckedFile | null; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Modal opened={file !== null} onClose={onClose} title={t('profiles.importTitle')} size="lg">
      {/* The modal unmounts its content when closed: the choices start afresh for every file. */}
      {file && <ImportForm file={file} onDone={onClose} />}
    </Modal>
  );
}

function ImportForm({ file, onDone }: { file: CheckedFile; onDone: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const run = useImportProfiles();
  const { profiles, variables } = file.result;
  const [actions, setActions] = useState<ProfileImportAction[]>(() => profiles.map((p) => p.action));
  const names = (state: ProfileImportResult['variables'][number]['state']) => variables.filter((v) => v.state === state).map((v) => v.name).join(', ');

  const submit = () =>
    run.mutate(
      { file: file.content, actions },
      {
        onSuccess: (result) => {
          const ids = result.profiles.flatMap((p) => (p.profileId ? [p.profileId] : []));
          notifications.show({ color: 'teal', message: t('profiles.imported', { count: ids.length }) });
          onDone();
          if (ids.length === 1) void navigate({ to: '/profiles/$profileId', params: { profileId: ids[0]! } });
        },
      },
    );

  return (
    <Stack>
      <Text size="sm">{t('profiles.importIntro')}</Text>
      {profiles.map((p, i) => (
        <Group key={p.name} justify="space-between" wrap="nowrap">
          <div style={{ minWidth: 0 }}>
            <Text size="sm" fw={500} truncate>
              {p.name}
            </Text>
            <Text size="xs" c="dimmed">
              {t('profiles.importTables', { count: p.tableCount })}
            </Text>
          </div>
          <Select
            w={280}
            aria-label={p.name}
            allowDeselect={false}
            data={[
              { value: 'create', label: p.exists ? t('profiles.importCreateAs', { name: p.newName }) : t('profiles.importCreate') },
              ...(p.exists ? [{ value: 'replace', label: t('profiles.importReplace') }] : []),
              { value: 'skip', label: t('profiles.importSkip') },
            ]}
            value={actions[i] ?? 'create'}
            onChange={(value) => value && setActions((list) => list.map((a, j) => (j === i ? (value as ProfileImportAction) : a)))}
          />
        </Group>
      ))}
      {actions.includes('replace') && (
        <Text size="sm" c="orange">
          {t('profiles.importReplaceHint')}
        </Text>
      )}
      {names('new') && <Text size="sm">{t('profiles.importVariables', { names: names('new') })}</Text>}
      {names('otherType') && (
        <Text size="sm" c="orange">
          {t('profiles.importOtherType', { names: names('otherType') })}
        </Text>
      )}
      {run.isError && <Alert color="red">{errorMessage(run.error)}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" onClick={onDone}>
          {t('common.cancel')}
        </Button>
        <Button disabled={actions.every((a) => a === 'skip')} loading={run.isPending} onClick={submit}>
          {t('profiles.import')}
        </Button>
      </Group>
    </Stack>
  );
}
