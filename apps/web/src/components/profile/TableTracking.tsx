import { Anchor, Badge, Button, Group, Loader, Stack, Text, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { ProfileTable } from '@sync-link/protocol';
import { errorMessage } from '../../api';
import { timeAgo } from '../../lib/format';
import { TRACKING_STATE_COLOR, trackingStateHint, trackingStateText } from '../../lib/tracking-text';
import { useInstallTracking, useTracking } from '../../tracking';

/**
 * Whether changes of the table are tracked, with Track or Repair. Stopping is left to the Change
 * tracking page: it concerns every profile with the table.
 */
export function TableTracking({ table, connected }: { table: ProfileTable; connected: boolean }) {
  const { t } = useTranslation();
  const overview = useTracking(connected);
  const install = useInstallTracking();
  const row = overview.data?.tables.find((x) => x.name === table.name && x.schema === table.schema);
  const hint = row ? trackingStateHint(t, row.state) : null;
  const run = () => install.mutate([{ schema: table.schema, name: table.name }], { onError: (err) => notifications.show({ color: 'red', message: errorMessage(err) }) });

  return (
    <Stack gap={4}>
      <Text size="sm" fw={500}>
        {t('nav.tracking')}
      </Text>
      <Text size="xs" c="dimmed">
        {t('profiles.trackingHint')}
      </Text>
      {!connected ? null : overview.isPending ? (
        <Loader size="xs" />
      ) : overview.isError ? (
        <Text size="sm" c="red">
          {errorMessage(overview.error)}
        </Text>
      ) : (
        row && (
          <Group gap="sm">
            <Tooltip label={hint} disabled={!hint} multiline w={320}>
              <Badge color={TRACKING_STATE_COLOR[row.state]} variant="light">
                {trackingStateText(t, row.state)}
              </Badge>
            </Tooltip>
            {row.state === 'ok' && (
              <Text size="sm" c="dimmed">
                {t('tracking.lastChange')}: {row.lastChangeAt ? timeAgo(row.lastChangeAt) : t('tracking.noChanges')}
              </Text>
            )}
            {row.state === 'not_tracked' &&
              (row.hasPrimaryKey ? (
                <Button size="xs" loading={install.isPending} onClick={run}>
                  {t('tracking.track')}
                </Button>
              ) : (
                <Text size="xs" c="dimmed">
                  {t('tracking.noPrimaryKey')}
                </Text>
              ))}
            {(row.state === 'triggers_missing' || row.state === 'key_changed') && (
              <Button size="xs" color="orange" loading={install.isPending} onClick={run}>
                {t('tracking.repair')}
              </Button>
            )}
            <Anchor component={Link} to="/tracking" size="sm">
              {t('profiles.allTracking')}
            </Anchor>
          </Group>
        )
      )}
    </Stack>
  );
}
