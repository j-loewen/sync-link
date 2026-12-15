import { NumberInput, Select, TextInput } from '@mantine/core';
import { useTranslation } from 'react-i18next';
import type { VariableDefinition, VariableValue } from '@sync-link/protocol';

/** Edits one user variable's value; empty means "not set" (null). */
export function VariableInput({
  def,
  value,
  onChange,
  disabled = false,
}: {
  def: VariableDefinition;
  value: VariableValue | undefined;
  onChange: (v: VariableValue) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const label = def.name;
  const description = def.description || undefined;
  if (def.type === 'number') {
    return (
      <NumberInput
        label={label}
        description={description}
        disabled={disabled}
        value={typeof value === 'number' ? value : ''}
        onChange={(v) => onChange(typeof v === 'number' ? v : v === '' ? null : Number(v))}
        placeholder={t('users.notSet')}
      />
    );
  }
  if (def.type === 'boolean') {
    return (
      <Select
        label={label}
        description={description}
        disabled={disabled}
        data={[
          { value: 'true', label: t('users.true') },
          { value: 'false', label: t('users.false') },
        ]}
        value={typeof value === 'boolean' ? String(value) : null}
        onChange={(v) => onChange(v === null ? null : v === 'true')}
        placeholder={t('users.notSet')}
        clearable
      />
    );
  }
  return (
    <TextInput
      label={label}
      description={description}
      disabled={disabled}
      value={typeof value === 'string' ? value : ''}
      onChange={(e) => onChange(e.currentTarget.value === '' ? null : e.currentTarget.value)}
      placeholder={t('users.notSet')}
    />
  );
}
