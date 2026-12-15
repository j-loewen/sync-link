import { Alert, Stack, Text } from '@mantine/core';
import { IconAlertCircle, IconAlertTriangle } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import type { ProfileIssue } from '@sync-link/protocol';
import { issueText } from '../../lib/profile-text';

/** Errors first, then warnings. */
export function IssueList({ issues, withTable = false }: { issues: ProfileIssue[]; withTable?: boolean }) {
  const { t } = useTranslation();
  if (issues.length === 0) return null;
  const sorted = [...issues].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  return (
    <Stack gap={4}>
      {sorted.map((issue, i) => (
        <Alert
          key={`${issue.code}-${issue.table ?? ''}-${issue.column ?? ''}-${i}`}
          color={issue.severity === 'error' ? 'red' : 'orange'}
          icon={issue.severity === 'error' ? <IconAlertCircle size={16} /> : <IconAlertTriangle size={16} />}
          py={6}
        >
          <Text size="sm">
            {withTable && issue.table && <b>{issue.table}: </b>}
            {issueText(t, issue)}
          </Text>
        </Alert>
      ))}
    </Stack>
  );
}
