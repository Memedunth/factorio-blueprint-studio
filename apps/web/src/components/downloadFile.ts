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
