import { createHash } from 'node:crypto';
import { normalizeSyncedMessage } from './messages.mjs';

// Reserved protocol commands stay outside order intake, even when mistyped.
export function normalizeControlledWeComMessage(raw, context) {
  const message = normalizeSyncedMessage(raw, context);
  if (message.origin !== 3 || message.messageType !== 'TEXT' || message.classification !== 'CUSTOMER_SUPPORTED'
    || !message.text.toUpperCase().includes('DB-SOURCE-')) return message;
  const { text, ...metadata } = message;
  return { ...metadata, classification: 'CONTROL', controlType: 'SOURCE_PAIRING',
    ...(/^DB-SOURCE-[A-Za-z0-9_-]{43}$/.test(text)
      ? { challengeHash: createHash('sha256').update(text, 'utf8').digest('hex') } : {}) };
}

