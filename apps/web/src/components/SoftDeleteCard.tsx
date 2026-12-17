import { useState } from 'react';
import { Alert, Anchor, Autocomplete, Button, Card, Group, Stack, Switch, Text, TextInput, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { canMarkDeleted, findColumn } from '@sync-link/core';
import type { DbTable, SoftDeleteDto } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { useDatabaseSchema, useSaveSoftDelete, useSoftDelete } from '../database';

/** The database's setting for deleted rows: how its applications mark them. */
export function SoftDeleteCard({ connected }: { connected: boolean }) {
  const { t } = useTranslation();
  const saved = useSoftDelete();
  const schema = useDatabaseSchema(connected);
  return (
    <Card withBorder>
      {saved.isError ? (
        <Stack gap="sm">
          <Title order={4}>{t('softDelete.title')}</Title>
          <Alert color="red">{errorMessage(saved.error)}</Alert>
        </Stack>
      ) : (
        saved.data && <Form key={JSON.stringify(saved.data.setting)} saved={saved.data} tables={schema.data?.tables} />
      )}
    </Card>
  );
}

function Form({ saved, tables }: { saved: SoftDeleteDto; tables: DbTable[] | undefined }) {
  const { t } = useTranslation();
  const save = useSaveSoftDelete();
  const [draft, setDraft] = useState(saved.setting);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved.setting);
  const column = draft.column.trim();
  const withColumn = (tables ?? []).filter((tb) => {
    const c = findColumn(tb, column);
    return c !== undefined && canMarkDeleted(tb, c);
  }).length;

  const submit = () =>
    save.mutate(draft, {
      onSuccess: () => notifications.show({ color: 'teal', message: t('softDelete.saved') }),
    });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Stack gap="sm">
        <Group justify="space-between">
          <Title order={4}>{t('softDelete.title')}</Title>
          <Switch label={t('softDelete.enabled')} labelPosition="left" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.currentTarget.checked })} />
        </Group>
        <Text size="xs" c="dimmed">
          {draft.enabled ? t('softDelete.introOn') : t('softDelete.introOff')}
        </Text>
        <Group align="flex-end" gap="sm">
          {draft.enabled && (
            <>
              <Autocomplete
                label={t('softDelete.column')}
                data={columnSuggestions(tables ?? [])}
                value={draft.column}
                onChange={(v) => setDraft({ ...draft, column: v })}
                maxDropdownHeight={220}
                required
                withAsterisk={false}
                w={190}
              />
              <TextInput
                label={t('softDelete.value')}
                placeholder="1"
                value={draft.value}
                onChange={(e) => setDraft({ ...draft, value: e.currentTarget.value })}
                required
                withAsterisk={false}
                w={110}
              />
            </>
          )}
          {(draft.enabled || dirty) && (
            <Button type="submit" disabled={!dirty} loading={save.isPending}>
              {t('common.save')}
            </Button>
          )}
        </Group>
        {draft.enabled && tables && column !== '' && (
          <Text size="xs" c={withColumn === 0 ? 'orange' : 'dimmed'}>
            {t('softDelete.tables', { count: withColumn, total: tables.length })}
          </Text>
        )}
        {save.isError && <Alert color="red">{errorMessage(save.error)}</Alert>}
        {!dirty && saved.outdated.length > 0 && (
          <Alert color="orange" py={6}>
            <Text size="sm">
              {t('softDelete.outdated')}{' '}
              {saved.outdated.map((p, i) => (
                <span key={p.id}>
                  {i > 0 && ', '}
                  <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/profiles/$profileId" params={{ profileId: p.id }} />}>
                    {p.name}
                  </Anchor>
                </span>
              ))}
            </Text>
          </Alert>
        )}
      </Stack>
    </form>
  );
}

/** Names that usually mark deleted rows. */
const LIKELY = /del|gel(ö|oe)scht|remov|archiv|activ|aktiv|entfernt|status/i;

/** Columns that could mark deleted rows: likely names first, then those most tables have. */
function columnSuggestions(tables: DbTable[]): string[] {
  const found = new Map<string, { name: string; count: number }>();
  for (const tb of tables) {
    for (const c of tb.columns) {
      if (!canMarkDeleted(tb, c)) continue;
      const entry = found.get(c.name.toLowerCase()) ?? { name: c.name, count: 0 };
      entry.count++;
      found.set(c.name.toLowerCase(), entry);
    }
  }
  return [...found.values()]
    .filter((c) => c.count > 1 || LIKELY.test(c.name))
    .sort((a, b) => Number(LIKELY.test(b.name)) - Number(LIKELY.test(a.name)) || b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 50)
    .map((c) => c.name);
}
