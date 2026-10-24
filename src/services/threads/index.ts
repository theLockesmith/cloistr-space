/**
 * @fileoverview Group threads (NIP-22) index
 */

export {
  THREAD_KIND,
  buildThreadRootTags,
  buildReplyTags,
  parseThreadEvent,
  assembleThreads,
  type ThreadComment,
  type ThreadNode,
  type Thread,
  type ReplyTarget,
} from './threadEvents';


export { useAllThreads, type UseAllThreadsReturn } from './useAllThreads';
export { admitPublicEvent, foldPublicThreads, matchesSearch, type PublicThreadItem } from './publicThreadList';
export { createPublicThread, replyToPublicThread, archivePublicThread, type NewPublicThread } from './publicThreadService';
export { type StandaloneThread, type StandaloneMessage } from './standaloneThreads';

export {
  ThreadKeyStore,
  KEY_WRAP_KIND,
  decryptThreadContent,
  encryptThreadContent,
  buildKeyWrapEvent,
  looksLikeNip44,
  type ThreadKey,
} from './threadKeyStore';

export {
  useThreadKeyStore,
  useThreadKeyLoader,
} from './useThreadKeyStore';

export { useThreadKeyGrant, useHandoffResender } from './useThreadKeyGrant';

// Bucketed blind mailbox — sealed thread read/write via kind 1059 gift wraps
export {
  BUCKET_BITS,
  WINDOW_SECONDS,
  BUCKETS_PER_READER,
  getWindowId,
  computeThreadBucket,
  computeHandoffBucket,
  generateBucketSet,
  bucketToTag,
  tagToBucket,
  jitteredTimestamp,
} from './bucketCrypto';

export {
  GIFT_WRAP_KIND,
  wrapThreadMessage,
  tryUnwrapMessage,
  wrapKeyHandoff,
  tryUnwrapHandoff,
  type UnwrappedMessage,
  type UnwrappedHandoff,
} from './giftWrap';

export {
  useBucketReader,
  computeRealBuckets,
  type BucketReaderReturn,
  type BucketReaderDebug,
  type PendingHandoff,
} from './useBucketReader';

export {
  useBucketWriter,
  type BucketWriterReturn,
} from './useBucketWriter';

export {
  saveThreadKey,
  loadThreadKeys,
  clearThreadKeys,
  type StorageAdapter,
  type PersistedKey,
} from './threadKeyPersistence';

export {
  signerEcdhTag,
  signerHandoffBuckets,
} from './signerEcdh';

export {
  parseGateRequest,
  parseGateYes,
  signGateYes,
  wrapGateYes,
  type GateRequest,
  type GateYesSigner,
} from './gateRequest';
