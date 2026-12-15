import { Group, List, Text, ThemeIcon } from '@mantine/core';
import { IconArrowRight, IconMinus, IconPencil, IconPlus, IconRefresh } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import type { SchemaDiff } from '@sync-link/protocol';
import { changeLines } from '../../lib/profile-text';

const look = {
  add: { color: 'teal', icon: IconPlus },
  remove: { color: 'red', icon: IconMinus },
  rename: { color: 'blue', icon: IconArrowRight },
  change: { color: 'orange', icon: IconPencil },
} as const;

/**
 * What devices change in their database for a new version, and which tables they load again
 * (not said for the first version: everything is new then).
 */
export function ChangeList({ changes, initial = false }: { changes: SchemaDiff; initial?: boolean }) {
  const { t } = useTranslation();
  const lines = changeLines(t, changes.ops);
  return (
    <>
      {lines.length === 0 ? (
        <Text size="sm" c="dimmed">
          {t('changes.none')}
        </Text>
      ) : (
        <List spacing={4} size="sm">
          {lines.map((line, i) => {
            const { color, icon: Icon } = look[line.kind];
            return (
              <List.Item
                key={i}
                icon={
                  <ThemeIcon color={color} variant="light" size={20} radius="xl">
                    <Icon size={12} />
                  </ThemeIcon>
                }
              >
                {line.text}
              </List.Item>
            );
          })}
        </List>
      )}
      {!initial && changes.resnapshot.length > 0 && (
        <Group gap={6} wrap="nowrap" align="flex-start">
          <IconRefresh size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <Text size="sm" c="dimmed">
            {t('changes.resnapshot', { tables: changes.resnapshot.join(', ') })}
          </Text>
        </Group>
      )}
    </>
  );
}
