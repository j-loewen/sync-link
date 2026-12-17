/** Lets the browser save data as a JSON file; the name gets the date and may hold any characters. */
export function downloadJson(name: string, data: unknown) {
  const safe = name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${safe}-${new Date().toLocaleDateString('sv')}.json`;
  link.click();
  // Not at once: the download may not have started reading it.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
