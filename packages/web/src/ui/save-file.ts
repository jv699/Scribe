/** Hand the browser a file to save. */
export function saveFile(name: string, parts: Uint8Array[], type: string): void {
  const url = URL.createObjectURL(new Blob(parts as Uint8Array<ArrayBuffer>[], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // The browser has to have started reading it first.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
