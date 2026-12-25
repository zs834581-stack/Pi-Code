/**
 * Decides how the composer handles a paste event.
 *
 * - "image-items": the browser handed us image items; attach them.
 * - "native-image": the desktop shell's WebKitGTK gave no image item and no plain
 *   text (WebKit bug 320303, #40), so read an image from the native clipboard.
 * - "text": everything else goes through the normal text path (long-paste
 *   attachment, HTML link conversion, or the browser's default insert).
 *
 * WebKitGTK also reports empty `types`/`items` for text written by another
 * process while `getData("text/plain")` still returns it (#294), so an empty
 * item list alone must not route to the native image read. HTML without plain
 * text does: an image copied in a browser carries an `<img>` as text/html, and
 * a textarea inserts nothing from HTML alone (#335).
 */
export type PasteRoute = "image-items" | "native-image" | "text";

/** The parts of DataTransfer needed to collect files copied from the OS clipboard. */
export interface ClipboardFileSource {
  readonly files?: readonly File[] | FileList | null;
  readonly items?: readonly { readonly kind: string; getAsFile(): File | null }[] | DataTransferItemList | null;
}

/**
 * Files copied in the OS (Explorer, Finder) arrive as `clipboardData.files` and/or
 * `kind: "file"` items. Browsers disagree on which one is populated, so take both
 * and deduplicate by object identity. Text-only pastes yield an empty list.
 */
export function collectPastedClipboardFiles(data: ClipboardFileSource | null | undefined): File[] {
  if (!data) return [];
  const result: File[] = [];
  const seen = new Set<File>();
  const add = (file: File | null) => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    result.push(file);
  };
  for (const file of Array.from(data.files ?? [])) add(file);
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === "file") add(item.getAsFile());
  }
  return result;
}

export function choosePasteRoute(input: {
  compact: boolean;
  itemTypes: readonly string[];
  text: string;
  desktop: boolean;
}): PasteRoute {
  if (input.compact) return "text";
  if (input.itemTypes.some((type) => type.startsWith("image/"))) return "image-items";
  if (input.desktop && !input.text && input.itemTypes.every((type) => type === "text/html")) return "native-image";
  return "text";
}
