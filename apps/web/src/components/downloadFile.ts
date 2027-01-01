/** A blueprint ID as part of a file name. An ID may be the name somebody gave the blueprint: colours go, and of an icon what it shows stays. */
export const fileNamePart = (id: string): string => id.replace(/\[(?:[/.]?(?:color|font)\b[^[\]]*\]|[\w-]+=)/g, '')
  .replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-|-$/g, '').slice(0, 80);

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
