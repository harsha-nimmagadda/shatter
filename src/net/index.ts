export { NetError, describeNetError } from './errors';
export type { NetErrorKind } from './errors';
export {
  CODE_LENGTH,
  PEER_PREFIX,
  codeFromHash,
  generateCode,
  normalizeCode,
  peerIdFor,
  shareLink,
} from './roomCode';
export {
  CHUNK_CHARS,
  MAX_ASSEMBLED_CHARS,
  WIRE_LIMIT_BYTES,
  createMemoryPair,
  withChunking,
} from './transport';
export type { Transport } from './transport';
export {
  DEAD_LINK_MS,
  MAX_NAME_LENGTH,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  RECONNECT_RETRY_MS,
  RECONNECT_WINDOW_MS,
  createMemoryCoop,
  hostCoop,
  joinCoop,
} from './coop';
export type {
  CoopLink,
  CoopMessage,
  CoopOptions,
  CoopPartner,
  CoopStatus,
  GuestLink,
  HostLink,
  MemoryCoop,
  PartnerStatus,
} from './coop';
