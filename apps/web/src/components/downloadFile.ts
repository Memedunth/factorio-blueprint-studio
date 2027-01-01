/** A blueprint ID as part of a file name. On the "Analysis" page it is the name somebody gave the blueprint. */
export const fileNamePart = (id: string): string => id.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-|-$/g, '').slice(0, 80) || 'blueprint';

/** Saves a file from the page to the player's computer. */
export function downloadFile(blob: Blob, filename: string): void {
  const urls = URL;
  const url = urls.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => urls.revokeObjectURL(url), 1000);
  }
}
