import { useMemo, useState, type FormEvent } from 'react';
import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Grid,
  Group,
  Loader,
  Menu,
  Modal,
  MultiSelect,
  NavLink,
  Select,
  Stack,
  Text,
  TextInput,
  Textarea,
  Title,
  Tooltip,
  UnstyledButton,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconArrowLeft, IconDots, IconHistory, IconPencil, IconPlus, IconSend, IconTrash, IconUsers } from '@tabler/icons-react';
import { Link, useBlocker, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { DbTable, ProfileDto, ProfileTable } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { HistoryModal } from '../components/profile/HistoryModal';
import { IssueList } from '../components/profile/IssueList';
import { PublishModal } from '../components/profile/PublishModal';
import { TableEditor, type TableTab } from '../components/profile/TableEditor';
import { useDatabaseSchema, useDatabaseStatus } from '../database';
import { tableId, tableLabel } from '../lib/format';
import { clientName, directionText } from '../lib/profile-text';
import { useDeleteProfile, useProfile, useProfileValidation, useSaveProfile, useSetProfileUsers } from '../profiles';
import { useUsers, useVariables } from '../users';

export function ProfilePage({ profileId, table }: { profileId: string; table: string | undefined }) {
  const { t } = useTranslation();
  const profile = useProfile(profileId);
  return (
    <Stack>
      <Anchor component={Link} to="/profiles" size="sm">
        <Group gap={4}>
          <IconArrowLeft size={14} />
          {t('profiles.back')}
        </Group>
      </Anchor>
      {profile.isPending ? (
        <Loader />
      ) : profile.isError ? (
        <Alert color="red">{errorMessage(profile.error)}</Alert>
      ) : (
        <Editor key={profile.data.id} saved={profile.data} selectedTable={table} />
      )}
    </Stack>
  );
}

/** The page edits the tables; name, description and users are changed in the Edit modal and saved at once. */
type Draft = ProfileTable[];

const toDraft = (p: ProfileDto): Draft => p.tables;

function Editor({ saved, selectedTable }: { saved: ProfileDto; selectedTable: string | undefined }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const save = useSaveProfile(saved.id);
  const status = useDatabaseStatus();
  const schema = useDatabaseSchema(status.data?.state === 'connected');
  const variables = useVariables();
  const [draft, setDraft] = useState<Draft>(() => toDraft(saved));
  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(saved));
  const [publishing, setPublishing] = useState(false);
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<TableTab>('settings');

  // Leaving with unsaved changes asks first (other pages and closing the tab; switching tables is fine).
  useBlocker({
    shouldBlockFn: ({ current, next }) => dirty && current.pathname !== next.pathname && !window.confirm(t('profiles.leaveUnsaved')),
    enableBeforeUnload: () => dirty,
  });

  const [debouncedTables] = useDebouncedValue(draft, 400);
  const validation = useProfileValidation(debouncedTables);
  const issues = validation.data?.issues ?? [];

  const dbTables = schema.data?.tables ?? [];
  const current = draft.find((tb) => tb.name === selectedTable) ?? draft[0];
  const select = (name: string) => void navigate({ to: '/profiles/$profileId', params: { profileId: saved.id }, search: { table: name } });

  const updateTable = (name: string, next: ProfileTable) => setDraft((d) => d.map((tb) => (tb.name === name ? next : tb)));
  const removeTable = (name: string) => setDraft((d) => d.filter((tb) => tb.name !== name));
  const addTable = (db: DbTable) => {
    setDraft((d) => [...d, newProfileTable(db)]);
    select(db.name);
  };

  const submit = () =>
    save.mutate({ name: saved.name, description: saved.description, tables: draft }, {
      onSuccess: (p) => {
        setDraft(toDraft(p));
        notifications.show({ color: 'teal', message: t('profiles.saved') });
      },
    });

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.length - errors;
  const general = issues.filter((i) => !i.table);

  return (
    <Stack>
      <Group justify="space-between" align="flex-start">
        <Stack gap={4} style={{ minWidth: 0, flex: 1 }}>
          <Group gap={6} wrap="nowrap">
            <Title order={2}>{saved.name}</Title>
            <Tooltip label={t('profiles.edit')}>
              <ActionIcon variant="subtle" color="gray" aria-label={t('profiles.edit')} onClick={() => setEditing(true)}>
                <IconPencil size={18} />
              </ActionIcon>
            </Tooltip>
          </Group>
          {saved.description && (
            <Text size="sm" c="dimmed" lineClamp={2} maw={800}>
              {saved.description}
            </Text>
          )}
          <Group gap="xs">
            {validation.isFetching && <Loader size="xs" />}
            {errors > 0 ? (
              <Badge color="red" variant="light">
                {t('profiles.errorCount', { count: errors })}
              </Badge>
            ) : (
              validation.data && (
                <Badge color="teal" variant="light">
                  {t('profiles.noErrors')}
                </Badge>
              )
            )}
            {warnings > 0 && (
              <Badge color="orange" variant="light">
                {t('profiles.warningCount', { count: warnings })}
              </Badge>
            )}
            {validation.data && !validation.data.databaseChecked && (
              <Badge color="gray" variant="light">
                {t('profiles.databaseNotChecked')}
              </Badge>
            )}
            <PublishedBadges profile={saved} />
            <UsersSummary profile={saved} onClick={() => setEditing(true)} />
          </Group>
        </Stack>
        <Group>
          {dirty && (
            <Text size="sm" c="dimmed">
              {t('profiles.unsaved')}
            </Text>
          )}
          <Button variant="default" disabled={!dirty || save.isPending} onClick={() => setDraft(toDraft(saved))}>
            {t('profiles.discard')}
          </Button>
          <Button disabled={!dirty} loading={save.isPending} onClick={submit}>
            {t('common.save')}
          </Button>
          <Tooltip label={t('publish.saveFirst')} disabled={!dirty}>
            <Button variant="light" leftSection={<IconSend size={16} />} disabled={dirty} onClick={() => setPublishing(true)}>
              {t('publish.open')}
            </Button>
          </Tooltip>
          <ProfileMenu profile={saved} onEdit={() => setEditing(true)} onHistory={() => setHistory(true)} />
        </Group>
      </Group>
      {save.isError && <Alert color="red">{errorMessage(save.error)}</Alert>}
      <PublishModal profileId={saved.id} opened={publishing} onClose={() => setPublishing(false)} />
      <EditProfileModal profile={saved} opened={editing} onClose={() => setEditing(false)} />
      <HistoryModal profileId={saved.id} opened={history} dirty={dirty} onClose={() => setHistory(false)} onRestored={(p) => setDraft(toDraft(p))} />
      {general.length > 0 && <IssueList issues={general} />}

      {status.data && status.data.state !== 'connected' && (
        <Alert color="orange" icon={<IconAlertTriangle size={18} />}>
          {t('profiles.noDatabase')}
        </Alert>
      )}

      <Grid gap="md">
        <Grid.Col span={{ base: 12, md: 3 }}>
          <Card withBorder p="xs">
            <Stack gap="xs">
              <AddTable dbTables={dbTables} profileTables={draft} onAdd={addTable} />
              {draft.length === 0 && (
                <Text size="sm" c="dimmed" p="xs">
                  {t('profiles.noTables')}
                </Text>
              )}
              <div>
                {draft.map((tb) => {
                  const own = issues.filter((i) => i.table === tb.name);
                  const err = own.some((i) => i.severity === 'error');
                  return (
                    <NavLink
                      key={tb.name}
                      label={tableLabel(tb)}
                      description={directionText(t, tb.direction)}
                      active={tb.name === current?.name}
                      onClick={() => select(tb.name)}
                      rightSection={
                        own.length > 0 && (
                          <Badge size="xs" circle color={err ? 'red' : 'orange'}>
                            {own.length}
                          </Badge>
                        )
                      }
                    />
                  );
                })}
              </div>
            </Stack>
          </Card>
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 9 }}>
          {current && (
            <Stack>
              <IssueList issues={issues.filter((i) => i.table === current.name)} />
              <TableEditor
                key={current.name}
                table={current}
                dbTable={dbTables.find((d) => d.name === current.name && d.schema === current.schema)}
                connected={status.data?.state === 'connected'}
                variables={variables.data ?? []}
                issues={issues.filter((i) => i.table === current.name)}
                tab={tab}
                onTab={setTab}
                onChange={(next) => updateTable(current.name, next)}
                onRemove={() => removeTable(current.name)}
              />
            </Stack>
          )}
        </Grid.Col>
      </Grid>
    </Stack>
  );
}

/** A table as it is added: everything that can be synchronized, server → device only (writes are opted into). */
function newProfileTable(db: DbTable): ProfileTable {
  return {
    schema: db.schema,
    name: db.name,
    clientName: clientName(db.name),
    direction: 'serverToClient',
    conflictPolicy: 'serverWins',
    filter: '',
    columns: db.columns.filter((c) => c.type !== null).map((c) => ({ name: c.name, clientName: clientName(c.name), mode: 'inherit', conflictPolicy: null })),
    insertDefaults: {},
  };
}

function AddTable({ dbTables, profileTables, onAdd }: { dbTables: DbTable[]; profileTables: ProfileTable[]; onAdd: (t: DbTable) => void }) {
  const { t } = useTranslation();
  const [value, setValue] = useState<string | null>(null);
  const available = dbTables.filter((d) => !profileTables.some((p) => p.name === d.name && p.schema === d.schema));
  return (
    <Select
      size="xs"
      placeholder={t('profiles.addTable')}
      leftSection={<IconPlus size={14} />}
      searchable
      nothingFoundMessage={t('profiles.noMoreTables')}
      // A profile holds one table of a name (its editor and issues go by name), whatever the schema.
      data={available.map((d) => ({ value: tableId(d), label: tableLabel(d), disabled: d.primaryKey.length === 0 || profileTables.some((p) => p.name === d.name) }))}
      value={value}
      onChange={(id) => {
        const db = available.find((d) => tableId(d) === id);
        if (db) onAdd(db);
        setValue(null);
      }}
    />
  );
}

/** The users of the profile, in one line under the title; opens the Edit modal. */
function UsersSummary({ profile, onClick }: { profile: ProfileDto; onClick: () => void }) {
  const { t } = useTranslation();
  const users = useUsers();
  if (!users.data) return null;
  const names = profile.userIds.map((id) => users.data.find((u) => u.id === id)?.username).filter((n): n is string => n !== undefined);
  const shown = names.slice(0, 3).join(', ');
  const extra = names.length - 3;
  return (
    <Tooltip label={extra > 0 ? names.join(', ') : t('profiles.assignedUsers')} multiline maw={400}>
      <UnstyledButton onClick={onClick}>
        <Group gap={4} wrap="nowrap">
          <IconUsers size={14} />
          <Text size="sm" c={names.length === 0 ? 'dimmed' : undefined}>
            {names.length === 0 ? t('profiles.noUsers') : extra > 0 ? `${shown} ${t('profiles.moreUsers', { count: extra })}` : shown}
          </Text>
        </Group>
      </UnstyledButton>
    </Tooltip>
  );
}

/** Name, description and users; saved at once (the page's unsaved table changes stay as they are). */
function EditProfileModal({ profile, opened, onClose }: { profile: ProfileDto; opened: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Modal opened={opened} onClose={onClose} title={t('profiles.edit')}>
      {/* The modal unmounts its content when closed: the form starts from the profile on every open. */}
      <EditProfileForm profile={profile} onDone={onClose} />
    </Modal>
  );
}

function EditProfileForm({ profile, onDone }: { profile: ProfileDto; onDone: () => void }) {
  const { t } = useTranslation();
  const save = useSaveProfile(profile.id);
  const setUsers = useSetProfileUsers(profile.id);
  const users = useUsers();
  const [name, setName] = useState(profile.name);
  const [description, setDescription] = useState(profile.description);
  const [userIds, setUserIds] = useState(profile.userIds);
  const others = useMemo(() => new Map((users.data ?? []).filter((u) => u.profileId && u.profileId !== profile.id).map((u) => [u.id, u])), [users.data, profile.id]);
  const usersChanged = [...userIds].sort().join() !== [...profile.userIds].sort().join();
  const pending = save.isPending || setUsers.isPending;
  const error = save.error ?? setUsers.error;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      // The stored draft tables go along unchanged: saving replaces the whole draft.
      if (name !== profile.name || description !== profile.description) await save.mutateAsync({ name, description, tables: profile.tables });
      if (usersChanged) await setUsers.mutateAsync(userIds);
      notifications.show({ color: 'teal', message: t('profiles.saved') });
      onDone();
    } catch {
      // Shown in the form (error).
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <Stack>
        {error && <Alert color="red">{errorMessage(error)}</Alert>}
        <TextInput label={t('profiles.name')} required autoFocus maxLength={100} value={name} onChange={(e) => setName(e.currentTarget.value)} />
        <Textarea label={t('profiles.description')} autosize minRows={2} maxLength={1000} value={description} onChange={(e) => setDescription(e.currentTarget.value)} />
        <MultiSelect
          label={t('profiles.assignedUsers')}
          description={t('profiles.assignedUsersHint')}
          searchable
          data={(users.data ?? []).map((u) => ({ value: u.id, label: others.has(u.id) ? `${u.username} (${t('profiles.hasOtherProfile')})` : u.username }))}
          value={userIds}
          onChange={setUserIds}
          disabled={users.isPending}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onDone}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={pending}>
            {t('common.save')}
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/** Which version devices get, and whether the draft has changed since. */
function PublishedBadges({ profile }: { profile: ProfileDto }) {
  const { t } = useTranslation();
  if (!profile.published) {
    return (
      <Badge color="gray" variant="outline">
        {t('publish.notPublished')}
      </Badge>
    );
  }
  return (
    <>
      <Badge color="teal" variant="outline">
        {t('publish.version', { version: profile.published.version })}
      </Badge>
      {profile.published.draftChanged && (
        <Badge color="orange" variant="outline">
          {t('publish.draftChanged')}
        </Badge>
      )}
    </>
  );
}

function ProfileMenu({ profile, onEdit, onHistory }: { profile: ProfileDto; onEdit: () => void; onHistory: () => void }) {
  const { t } = useTranslation();
  const remove = useDeleteProfile();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Menu position="bottom-end">
        <Menu.Target>
          <ActionIcon variant="default" size="lg" aria-label={t('profiles.more')}>
            <IconDots size={16} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item leftSection={<IconPencil size={16} />} onClick={onEdit}>
            {t('profiles.edit')}
          </Menu.Item>
          <Menu.Item leftSection={<IconHistory size={16} />} onClick={onHistory}>
            {t('history.title')}
          </Menu.Item>
          <Menu.Item color="red" leftSection={<IconTrash size={16} />} onClick={() => setAsking(true)}>
            {t('profiles.delete')}
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
      <ConfirmModal
        opened={asking}
        title={t('profiles.delete')}
        confirmLabel={t('profiles.delete')}
        loading={remove.isPending}
        onClose={() => setAsking(false)}
        onConfirm={() =>
          remove.mutate(profile.id, {
            // The draft is gone with it: nothing to keep.
            onSuccess: () => void navigate({ to: '/profiles', ignoreBlocker: true }),
            onError: (err) => notifications.show({ color: 'red', message: errorMessage(err) }),
          })
        }
      >
        {t('profiles.deleteConfirm', { name: profile.name, count: profile.userIds.length })}
      </ConfirmModal>
    </>
  );
}
