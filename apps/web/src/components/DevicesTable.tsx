import { useState } from 'react';
import { ActionIcon, Anchor, Badge, Box, Group, Menu, Table, Text, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconBan, IconCircleCheck, IconDots, IconListDetails, IconPlugConnectedX } from '@tabler/icons-react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { DeviceDto } from '@sync-link/protocol';
import { errorMessage } from '../api';
import { dateTime, timeAgo } from '../lib/format';
import { useRevokeDevice, useUpdateDevice } from '../users';
import { ConfirmModal } from './ConfirmModal';
import { Scroll } from './Fill';

/** Devices with block/unblock and revoke; `showUser` adds the user column (all-devices page). */
export function DevicesTable({ devices, showUser }: { devices: DeviceDto[]; showUser?: boolean }) {
  const { t } = useTranslation();
  const update = useUpdateDevice();
  const revoke = useRevokeDevice();
  const navigate = useNavigate();
  const [revoking, setRevoking] = useState<DeviceDto | null>(null);
  const failed = (err: unknown) => notifications.show({ color: 'red', message: errorMessage(err) });

  if (devices.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        {t('devices.none')}
      </Text>
    );
  }
  return (
    <>
      <Scroll>
        <Table highlightOnHover verticalSpacing={6} stickyHeader miw={720}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>{t('devices.name')}</Table.Th>
              {showUser && <Table.Th>{t('devices.user')}</Table.Th>}
              <Table.Th>{t('devices.platform')}</Table.Th>
              <Table.Th>{t('devices.lastSeen')}</Table.Th>
              <Table.Th>{t('devices.lastSync')}</Table.Th>
              <Table.Th>{t('devices.status')}</Table.Th>
              <Table.Th w={40} />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {devices.map((d) => (
              <Table.Tr key={d.id}>
                <Table.Td>
                  <Group gap={8} wrap="nowrap">
                    <Tooltip label={d.online ? t('devices.online') : t('devices.offline')}>
                      <Box w={8} h={8} style={{ borderRadius: '50%', flexShrink: 0 }} bg={d.online ? 'teal.6' : 'gray.4'} />
                    </Tooltip>
                    <Tooltip label={t('devices.installationId', { id: d.clientId })}>
                      <Text size="sm">{d.name}</Text>
                    </Tooltip>
                  </Group>
                </Table.Td>
                {showUser && (
                  <Table.Td>
                    <Anchor size="sm" renderRoot={(props) => <Link {...props} to="/users/$userId" params={{ userId: d.userId }} />}>
                      {d.username}
                    </Anchor>
                  </Table.Td>
                )}
                <Table.Td>
                  <Text size="sm">{[d.platform, d.clientVersion].filter(Boolean).join(' ') || '—'}</Text>
                </Table.Td>
                <Table.Td>
                  <Tooltip label={[dateTime(d.lastSeenAt), d.lastIp].filter(Boolean).join(' · ')} disabled={!d.lastSeenAt}>
                    <Text size="sm">{timeAgo(d.lastSeenAt) || t('devices.never')}</Text>
                  </Tooltip>
                </Table.Td>
                <Table.Td>
                  <Tooltip
                    label={[
                      dateTime(d.lastSyncAt),
                      d.synced && t('devices.syncedVersion', { profile: d.synced.profileName ?? t('devices.deletedProfile'), version: d.synced.version }),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    disabled={!d.lastSyncAt}
                  >
                    <Text size="sm">{timeAgo(d.lastSyncAt) || t('devices.never')}</Text>
                  </Tooltip>
                </Table.Td>
                <Table.Td>
                  <Group gap={6} wrap="nowrap">
                    {d.blocked ? (
                      <Badge color="red" variant="light">
                        {t('devices.blocked')}
                      </Badge>
                    ) : (
                      <Badge color="teal" variant="light">
                        {t('devices.active')}
                      </Badge>
                    )}
                    {d.lastError && (
                      <Tooltip label={t('devices.lastError', { time: timeAgo(d.lastError.at), error: d.lastError.message ?? d.lastError.code ?? '' })} multiline maw={360}>
                        <ActionIcon
                          variant="subtle"
                          color="red"
                          size="sm"
                          aria-label={t('devices.showLog')}
                          onClick={() => void navigate({ to: '/sync-log', search: { deviceId: d.id } })}
                        >
                          <IconAlertTriangle size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </Group>
                </Table.Td>
                <Table.Td>
                  <Menu position="bottom-end">
                    <Menu.Target>
                      <ActionIcon variant="subtle" color="gray" aria-label={t('devices.actions')}>
                        <IconDots size={16} />
                      </ActionIcon>
                    </Menu.Target>
                    <Menu.Dropdown>
                      <Menu.Item leftSection={<IconListDetails size={16} />} onClick={() => void navigate({ to: '/sync-log', search: { deviceId: d.id } })}>
                        {t('devices.showLog')}
                      </Menu.Item>
                      {d.blocked ? (
                        <Menu.Item leftSection={<IconCircleCheck size={16} />} onClick={() => update.mutate({ id: d.id, blocked: false }, { onError: failed })}>
                          {t('devices.unblock')}
                        </Menu.Item>
                      ) : (
                        <Menu.Item leftSection={<IconBan size={16} />} onClick={() => update.mutate({ id: d.id, blocked: true }, { onError: failed })}>
                          {t('devices.block')}
                        </Menu.Item>
                      )}
                      <Menu.Item color="red" leftSection={<IconPlugConnectedX size={16} />} onClick={() => setRevoking(d)}>
                        {t('devices.revoke')}
                      </Menu.Item>
                    </Menu.Dropdown>
                  </Menu>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Scroll>
      <ConfirmModal
        opened={revoking !== null}
        title={t('devices.revokeTitle')}
        confirmLabel={t('devices.revoke')}
        loading={revoke.isPending}
        onClose={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.id, { onSuccess: () => setRevoking(null), onError: failed })}
      >
        {t('devices.revokeHint', { name: revoking?.name ?? '' })}
      </ConfirmModal>
    </>
  );
}
