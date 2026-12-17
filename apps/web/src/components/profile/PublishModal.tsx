import { Alert, Button, Group, Loader, Modal, Stack, Text } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api';
import { usePublishCheck, usePublishProfile } from '../../profiles';
import { fillClasses, Scroll } from '../Fill';
import { ChangeList } from './ChangeList';
import { IssueList } from './IssueList';

/** Shows what publishing the saved draft changes on devices, then publishes it. */
export function PublishModal({ profileId, opened, onClose }: { profileId: string; opened: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const check = usePublishCheck(profileId, opened);
  const publish = usePublishProfile(profileId);
  const result = check.data;
  const errors = result?.issues.filter((i) => i.severity === 'error') ?? [];
  const warnings = result?.issues.filter((i) => i.severity === 'warning') ?? [];
  const next = (result?.version ?? 0) + 1;

  const submit = () =>
    publish.mutate(undefined, {
      onSuccess: (r) => {
        notifications.show({ color: 'teal', message: r.published ? t('publish.done', { version: r.version }) : t('publish.unchanged', { version: r.version }) });
        onClose();
      },
    });

  return (
    <Modal opened={opened} onClose={onClose} title={result && !result.unchanged && errors.length === 0 ? t('publish.titleVersion', { version: next }) : t('publish.title')} size="lg">
      <Stack className={fillClasses.dialog}>
        <Scroll>
          <Stack>
            {check.isFetching && !result ? (
              <Loader size="sm" />
            ) : check.isError ? (
              <Alert color="red">{errorMessage(check.error)}</Alert>
            ) : result && errors.length > 0 ? (
              <>
                <Text size="sm">{t('publish.hasErrors')}</Text>
                <IssueList issues={errors} withTable />
              </>
            ) : result?.unchanged ? (
              <Text size="sm">{t('publish.unchanged', { version: result.version })}</Text>
            ) : (
              result?.changes && (
                <>
                  <Text size="sm">{result.version === null ? t('publish.first') : t('publish.intro', { version: result.version })}</Text>
                  <ChangeList changes={result.changes} initial={result.version === null} />
                  {warnings.length > 0 && (
                    <Text size="sm" c="orange">
                      {t('publish.warnings', { count: warnings.length })}
                    </Text>
                  )}
                  <Text size="xs" c="dimmed">
                    {t('publish.devicesHint')}
                  </Text>
                </>
              )
            )}
          </Stack>
        </Scroll>
        {publish.isError && <Alert color="red">{errorMessage(publish.error)}</Alert>}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            {result && (result.unchanged || errors.length > 0) ? t('common.close') : t('common.cancel')}
          </Button>
          {result && !result.unchanged && errors.length === 0 && (
            <Button loading={publish.isPending} onClick={submit}>
              {t('publish.confirm', { version: next })}
            </Button>
          )}
        </Group>
      </Stack>
    </Modal>
  );
}
