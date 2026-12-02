import type { Result } from '../core';

export type ClipboardContent =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'png'; readonly bytes: Uint8Array };

export type ReadClipboard = (
  imageAllowed: boolean,
) => Promise<Result<ClipboardContent, { readonly message: string }>>;
