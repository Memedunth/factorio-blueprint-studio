import { readRichText } from '@fbs/engine';

/** A blueprint ID as part of a file name: an ID may be the name somebody gave the blueprint, with icons and in any language. */
export const fileNamePart = (id: string): string => readRichText(id, (_, thing) => thing).replace(/[^\p{L}\p{N}_-]/gu, '-').slice(0, 80);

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
