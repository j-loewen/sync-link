import { useRef, useState, type FormEvent } from 'react';
import { Alert, Badge, Button, Card, FileButton, Group, Loader, Modal, Stack, Table, Text, TextInput, Textarea, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconDownload, IconPlus, IconUpload } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../api';
import { FillPage, Scroll, TableCard } from '../components/Fill';
import { ImportModal, type CheckedFile } from '../components/profile/ImportModal';
import { timeAgo } from '../lib/format';
import { useCreateProfile, useExportProfiles, useImportProfiles, useOutdatedProfile, useProfiles } from '../profiles';

export function ProfilesPage() {
  const { t } = useTranslation();
  const profiles = useProfiles();
  const outdated = useOutdatedProfile();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  return (
    <FillPage>
      <Title order={2}>{t('nav.profiles')}</Title>
      <Group justify="space-between">
        <Text size="sm" c="dimmed" maw={640}>
          {t('profiles.intro')}
        </Text>
        <Group gap="xs">
          <ImportButton />
          <ExportAllButton disabled={!profiles.data?.length} />
          <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>
            {t('profiles.add')}
          </Button>
        </Group>
      </Group>
      <TableCard>
        {profiles.isPending ? (
          <Loader />
        ) : profiles.isError ? (
          <Alert color="red">{errorMessage(profiles.error)}</Alert>
        ) : profiles.data.length === 0 ? (
          <Text size="sm" c="dimmed">
            {t('profiles.none')}
          </Text>
        ) : (
          <Scroll>
            <Table highlightOnHover verticalSpacing={6} stickyHeader miw={560}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('profiles.name')}</Table.Th>
                  <Table.Th>{t('profiles.tables')}</Table.Th>
                  <Table.Th>{t('profiles.users')}</Table.Th>
                  <Table.Th>{t('publish.published')}</Table.Th>
                  <Table.Th>{t('profiles.changed')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {profiles.data.map((p) => (
                  <Table.Tr key={p.id} style={{ cursor: 'pointer' }} onClick={() => void navigate({ to: '/profiles/$profileId', params: { profileId: p.id } })}>
                    <Table.Td>
                      <Text size="sm" fw={500}>
                        {p.name}
                      </Text>
                      {p.description && (
                        <Text size="xs" c="dimmed" lineClamp={1}>
                          {p.description}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{p.tableCount}</Text>
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{p.userCount}</Text>
                    </Table.Td>
                    <Table.Td>
                      {p.published ? (
                        <Group gap={6}>
                          <Text size="sm">{t('publish.version', { version: p.published.version })}</Text>
                          {(p.published.draftChanged || outdated(p.id)) && (
                            <Badge size="xs" color="orange" variant="light">
                              {t('publish.draftChanged')}
                            </Badge>
                          )}
                        </Group>
                      ) : (
                        <Text size="sm" c="dimmed">
                          {t('publish.notPublished')}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{timeAgo(p.updatedAt)}</Text>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Scroll>
        )}
      </TableCard>
      <CreateProfileModal opened={creating} onClose={() => setCreating(false)} />
    </FillPage>
  );
}

const showError = (err: unknown) => notifications.show({ color: 'red', message: errorMessage(err) });

function ExportAllButton({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const exporting = useExportProfiles();
  return (
    <Button variant="default" leftSection={<IconDownload size={16} />} disabled={disabled} loading={exporting.isPending} onClick={() => exporting.mutate(undefined, { onError: showError })}>
      {t('profiles.exportAll')}
    </Button>
  );
}

/** Reads a file and lets the server check it; the modal then asks what to do with its profiles. */
function ImportButton() {
  const { t } = useTranslation();
  const check = useImportProfiles();
  const reset = useRef<() => void>(null);
  const [checked, setChecked] = useState<CheckedFile | null>(null);
  const read = async (file: File | null) => {
    if (!file) return;
    // The same file can be chosen again.
    reset.current?.();
    let content: unknown;
    try {
      content = JSON.parse(await file.text());
    } catch {
      return notifications.show({ color: 'red', message: t('errors.not_a_profile_file') });
    }
    check.mutate({ file: content, dryRun: true }, { onSuccess: (result) => setChecked({ content, result }), onError: showError });
  };
  return (
    <>
      <FileButton accept=".json,application/json" resetRef={reset} onChange={(file) => void read(file)}>
        {(props) => (
          <Button {...props} variant="default" leftSection={<IconUpload size={16} />} loading={check.isPending}>
            {t('profiles.import')}
          </Button>
        )}
      </FileButton>
      <ImportModal file={checked} onClose={() => setChecked(null)} />
    </>
  );
}

function CreateProfileModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const create = useCreateProfile();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const close = () => {
    setName('');
    setDescription('');
    create.reset();
    onClose();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate(
      { name, description },
      {
        onSuccess: (p) => {
          close();
          void navigate({ to: '/profiles/$profileId', params: { profileId: p.id } });
        },
      },
    );
  };
  return (
    <Modal opened={opened} onClose={close} title={t('profiles.add')}>
      <form onSubmit={submit}>
        <Stack>
          {create.isError && <Alert color="red">{errorMessage(create.error)}</Alert>}
          <TextInput label={t('profiles.name')} required autoFocus maxLength={100} value={name} onChange={(e) => setName(e.currentTarget.value)} />
          <Textarea label={t('profiles.description')} autosize minRows={2} maxLength={1000} value={description} onChange={(e) => setDescription(e.currentTarget.value)} />
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" loading={create.isPending}>
              {t('profiles.create')}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
