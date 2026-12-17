import { useState } from 'react';
import { Alert, Badge, Group, Loader, Modal, Select, Stack, Table, Text } from '@mantine/core';
import { useTranslation } from 'react-i18next';
import { parseFilter } from '@sync-link/core';
import type { PreviewValue, ProfileTable } from '@sync-link/protocol';
import { errorMessage } from '../../api';
import { usePreview } from '../../profiles';
import { useDevices, useUsers } from '../../users';
import { Scroll } from '../Fill';

/** The rows a chosen user (and device) would get of the table as it is edited now. */
export function PreviewModal({ table, opened, onClose }: { table: ProfileTable; opened: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const users = useUsers();
  const [userId, setUserId] = useState<string | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const devices = useDevices(userId ?? undefined);
  const needsDevice = parseFilter(table.filter).variables.includes('device.id');
  const preview = usePreview(opened && userId ? { table, userId, deviceId: needsDevice ? deviceId : null } : null);

  return (
    <Modal opened={opened} onClose={onClose} title={t('preview.title', { table: table.name })} size="xl">
      <Stack>
        <Group align="flex-end">
          <Select
            label={t('preview.user')}
            placeholder={t('preview.chooseUser')}
            searchable
            data={(users.data ?? []).map((u) => ({ value: u.id, label: u.displayName ? `${u.username} (${u.displayName})` : u.username }))}
            value={userId}
            onChange={(v) => {
              setUserId(v);
              setDeviceId(null);
            }}
            nothingFoundMessage={t('preview.noUsers')}
            w={260}
          />
          {needsDevice && (
            <Select
              label={t('preview.device')}
              placeholder={t('preview.chooseDevice')}
              data={(userId ? (devices.data ?? []) : []).map((d) => ({ value: d.id, label: `${d.name} (${d.clientId})` }))}
              value={deviceId}
              onChange={setDeviceId}
              disabled={!userId}
              nothingFoundMessage={t('preview.noDevices')}
              w={260}
            />
          )}
          {preview.isFetching && <Loader size="sm" />}
        </Group>
        <Text size="xs" c="dimmed">
          {t('preview.hint')}
        </Text>

        {preview.isError ? (
          <Alert color="red">{errorMessage(preview.error)}</Alert>
        ) : (
          preview.data && (
            <>
              {preview.data.variables.length > 0 && (
                <Group gap={6}>
                  {preview.data.variables.map((v) => (
                    <Badge key={v.name} variant="light" color={v.value === null ? 'orange' : 'gray'} tt="none">
                      {`{{${v.name}}} = ${v.value === null ? t('preview.unset') : String(v.value)}`}
                    </Badge>
                  ))}
                </Group>
              )}
              <Text size="sm" fw={500}>
                {t('preview.count', { matching: preview.data.matching, total: preview.data.total })}
                {preview.data.rows.length < preview.data.matching && ` ${t('preview.first', { count: preview.data.rows.length })}`}
              </Text>
              {preview.data.rows.length > 0 && (
                <Scroll mah="60dvh">
                  <Table striped withTableBorder fz="xs" stickyHeader>
                    <Table.Thead>
                      <Table.Tr>
                        {preview.data.columns.map((c) => (
                          <Table.Th key={c.name}>
                            {c.clientName}
                            {c.clientName !== c.name && (
                              <Text size="xs" c="dimmed" fw={400}>
                                {c.name}
                              </Text>
                            )}
                          </Table.Th>
                        ))}
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {preview.data.rows.map((row, i) => (
                        <Table.Tr key={i}>
                          {row.map((value, j) => (
                            <Table.Td key={j}>
                              <Value value={value} />
                            </Table.Td>
                          ))}
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Scroll>
              )}
            </>
          )
        )}
      </Stack>
    </Modal>
  );
}

function Value({ value }: { value: PreviewValue }) {
  const { t } = useTranslation();
  if (value === null)
    return (
      <Text span size="xs" c="dimmed">
        {t('preview.null')}
      </Text>
    );
  if (typeof value === 'object')
    return (
      <Text span size="xs" c="dimmed">
        {t('preview.bytes', { count: value.bytes })}
      </Text>
    );
  return <>{String(value)}</>;
}
