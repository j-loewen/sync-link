import i18n from '../i18n';

/** "3 minutes ago", "yesterday", ... in the UI language; empty input gives "". */
export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '';
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  const fmt = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['week', 604_800],
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return fmt.format(Math.round(seconds / size), unit);
  }
  return fmt.format(0, 'second');
}

export const dateTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(i18n.language) : '');

interface NamedTable {
  schema: string | null;
  name: string;
}
/** A table's name as shown: with its schema, unless the database has none or it is PostgreSQL's default (public). */
export const tableLabel = (t: NamedTable) => (t.schema && t.schema !== 'public' ? `${t.schema}.${t.name}` : t.name);
/** A table's key in lists and links: schema and name. */
export const tableId = (t: NamedTable) => (t.schema ? `${t.schema}.${t.name}` : t.name);
