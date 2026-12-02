export type * from './storage';
export { MAX_ASSET_BYTES } from './storage';

export interface PortError {
  readonly code:
    | 'invalid-input'
    | 'not-found'
    | 'permission-denied'
    | 'encoding-error'
    | 'io-error'
    | 'busy'
    | 'cancelled'
    | 'unsupported'
    | 'target-required';
  readonly message: string;
  readonly retryable: boolean;
}
export type { ClipboardContent, ReadClipboard } from './clipboard';
