/**
 * Record payload encryption, server-side.
 *
 * ── What this is, and what it is not ──────────────────────────────────────────
 *
 * This is **encryption at rest with a server-held key**, not end-to-end encryption.
 * The server can decrypt every record it stores, because it is the server that
 * decrypts them on read. That is the deliberate architecture: a cloud-hosted product
 * where the operator holds the keys, so the operator can also help when something goes
 * wrong. Nobody should read the account key material and conclude the operator cannot
 * see the data — the honest claim is "a stolen database dump is useless without the
 * deployment's `SERVER_DEK_KEY`", and that is the claim this module delivers.
 *
 * ── Why the payload is one blob ──────────────────────────────────────────────
 *
 * Addressing (which user, when) stays in plaintext columns so the database can index
 * and paginate. Everything a person typed — medication names, doses, lab values,
 * free-text notes — goes into one JSON blob and is encrypted whole. Per-field
 * encryption would leak the shape of every record (which fields exist, how many), and
 * buys nothing here because the same process holds the key either way.
 *
 * ── Format ───────────────────────────────────────────────────────────────────
 *
 * `"iv:tag:ciphertext"`, each part base64. AES-256-GCM, so the ciphertext carries an
 * authentication tag: a modified value fails to decrypt rather than producing a
 * plausible-looking dose. For medication history that distinction matters — refusing
 * to read is far better than confidently reading the wrong number.
 *
 * Every stored row is a tagged value: `sealPayload` prefixes `"v2:"` to mark that the
 * row is sealed under the owning account's own DEK (`records.ts`). The tag is a fixed
 * marker now; it once distinguished a row sealed under a since-retired deployment-wide
 * key, and a row carrying no tag is that old shape, which `openPayload` refuses.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** AES-GCM's standard nonce length. 96 bits is the size GCM is specified around. */
const IV_BYTES = 12;

/** AES-256: the key must be exactly this long. */
const KEY_BYTES = 32;

/** GCM's authentication tag. */
const TAG_BYTES = 16;

/** Serialise a record for storage. Stable enough that the same input seals twice. */
function serialise(payload: unknown): Buffer {
    return Buffer.from(JSON.stringify(payload), 'utf8');
}

/**
 * The tag on a payload sealed under an account's own DEK.
 *
 * Exported so callers and diagnostics do not hand-roll the string; the tag is part of
 * the value, not a convention to be remembered.
 */
export const DEK_SEALED_PREFIX = 'v2:';
export const DEK_SEALED_PREFIX_V3 = 'v3:';

export function recordPayloadAad(meta: { userId: string; id: string; category: string; takenAt: number }): Buffer {
    return Buffer.from(JSON.stringify([DEK_SEALED_PREFIX_V3, meta.userId, meta.id, meta.category, Math.trunc(meta.takenAt)]), 'utf8');
}

export function sealPayload(payload: unknown, dekKey: Buffer, aad?: Buffer): string {
    if (aad) return DEK_SEALED_PREFIX_V3 + encryptPayload(payload, dekKey, aad);
    return DEK_SEALED_PREFIX + encryptPayload(payload, dekKey);
}

export function openPayload(sealed: string, dekKey: Buffer, aad?: Buffer): unknown {
    if (sealed.startsWith(DEK_SEALED_PREFIX_V3)) {
        if (!aad) throw new Error('v3 sealed payload requires AAD metadata');
        return decryptPayload(sealed.slice(DEK_SEALED_PREFIX_V3.length), dekKey, aad);
    }
    if (!sealed.startsWith(DEK_SEALED_PREFIX)) {
        throw new Error('row has no per-account seal tag; it predates per-account keys and cannot be read');
    }
    return decryptPayload(sealed.slice(DEK_SEALED_PREFIX.length), dekKey);
}

export function encryptPayload(payload: unknown, key: Buffer, aad?: Buffer): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    if (aad) cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(serialise(payload)), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptPayload(sealed: string, key: Buffer, aad?: Buffer): unknown {
    if (typeof sealed !== 'string') {
        throw new Error('sealed payload must be a string');
    }

    const parts = sealed.split(':');
    if (parts.length !== 3) {
        throw new Error('sealed payload must have the form iv:tag:ciphertext');
    }

    const [ivB64, tagB64, ctB64] = parts;
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(ctB64, 'base64');

    if (iv.length !== IV_BYTES) {
        throw new Error(`sealed payload has a ${iv.length}-byte IV, expected ${IV_BYTES}`);
    }
    if (tag.length !== TAG_BYTES) {
        throw new Error(`sealed payload has a ${tag.length}-byte tag, expected ${TAG_BYTES}`);
    }
    if (ciphertext.length === 0) {
        throw new Error('sealed payload has an empty ciphertext');
    }

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
}

export function isEncryptedPayload(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const prefix = value.startsWith(DEK_SEALED_PREFIX_V3)
        ? DEK_SEALED_PREFIX_V3
        : value.startsWith(DEK_SEALED_PREFIX)
            ? DEK_SEALED_PREFIX
            : null;
    if (!prefix) return false;
    const body = value.slice(prefix.length);
    const parts = body.split(':');
    if (parts.length !== 3) return false;
    return Buffer.from(parts[0], 'base64').length === IV_BYTES
        && Buffer.from(parts[1], 'base64').length === TAG_BYTES
        && Buffer.from(parts[2], 'base64').length > 0;
}
