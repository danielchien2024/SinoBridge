import type { MessageKind } from './types.ts';

/** Pure media validation, MIME normalization, and safe text-file decoding (zero I/O). */

export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 12 * 1024 * 1024;
export const MAX_TEXT_MEDIA_LINES = 600;
export const MAX_TEXT_MEDIA_CHARS = 32_000;

export type MediaDelivery = 'inline' | 'text';
export type MediaSkipReason = 'too_large' | 'unsupported_format';

export interface MediaSpec {
  mimeType: string;
  delivery: MediaDelivery;
  maxBytes: number;
  maxMb: number;
}

export type MediaAttachmentDecision =
  | { supported: true; spec: MediaSpec }
  | { supported: false; reason: MediaSkipReason; maxMb?: number; mimeType: string };

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const GENERIC_MIMES = new Set([
  '',
  'application/octet-stream',
  'application/binary',
  'binary/octet-stream',
  'application/x-unknown',
]);

const DOC_MIME_SPECS: Record<string, MediaSpec> = {
  'application/pdf': { mimeType: 'application/pdf', delivery: 'inline', maxBytes: MAX_DOCUMENT_BYTES, maxMb: 12 },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    delivery: 'inline',
    maxBytes: MAX_DOCUMENT_BYTES,
    maxMb: 12,
  },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    delivery: 'inline',
    maxBytes: MAX_DOCUMENT_BYTES,
    maxMb: 12,
  },
  'text/csv': { mimeType: 'text/csv', delivery: 'text', maxBytes: MAX_DOCUMENT_BYTES, maxMb: 12 },
  'text/comma-separated-values': { mimeType: 'text/csv', delivery: 'text', maxBytes: MAX_DOCUMENT_BYTES, maxMb: 12 },
  'text/plain': { mimeType: 'text/plain', delivery: 'text', maxBytes: MAX_DOCUMENT_BYTES, maxMb: 12 },
};

const EXT_SPECS: Record<string, MediaSpec> = {
  '.jpg': { mimeType: 'image/jpeg', delivery: 'inline', maxBytes: MAX_IMAGE_BYTES, maxMb: 6 },
  '.jpeg': { mimeType: 'image/jpeg', delivery: 'inline', maxBytes: MAX_IMAGE_BYTES, maxMb: 6 },
  '.png': { mimeType: 'image/png', delivery: 'inline', maxBytes: MAX_IMAGE_BYTES, maxMb: 6 },
  '.webp': { mimeType: 'image/webp', delivery: 'inline', maxBytes: MAX_IMAGE_BYTES, maxMb: 6 },
  '.pdf': DOC_MIME_SPECS['application/pdf']!,
  '.xlsx': DOC_MIME_SPECS['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']!,
  '.docx': DOC_MIME_SPECS['application/vnd.openxmlformats-officedocument.wordprocessingml.document']!,
  '.csv': DOC_MIME_SPECS['text/csv']!,
  '.txt': DOC_MIME_SPECS['text/plain']!,
};

export function cleanMime(rawMime?: string | null): string {
  const base = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

export function fileExtension(fileName?: string | null): string | null {
  const name = fileName?.trim();
  if (!name) return null;
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;
  const ext = name.slice(dot).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : null;
}

/**
 * Resolves the canonical MIME, delivery mode (`inline` vs UTF-8 `text`), and size cap
 * for supported images (`jpeg`/`png`/`webp` ≤ 6 MB) and documents (`.pdf`/`.xlsx`/`.docx`/`.csv`/`.txt` ≤ 12 MB).
 * Normalizes generic WhatsApp MIMEs (e.g. `application/octet-stream`) from `fileName` extension.
 */
export function resolveMediaSpec(
  kind: MessageKind,
  rawMime?: string | null,
  fileName?: string | null,
): MediaSpec | null {
  if (kind !== 'image' && kind !== 'document') return null;
  const mime = cleanMime(rawMime);
  const ext = fileExtension(fileName);

  if (kind === 'image') {
    if (IMAGE_MIMES.has(mime)) {
      return { mimeType: mime, delivery: 'inline', maxBytes: MAX_IMAGE_BYTES, maxMb: 6 };
    }
    if (GENERIC_MIMES.has(mime) && ext) {
      const fromExt = EXT_SPECS[ext];
      if (fromExt && IMAGE_MIMES.has(fromExt.mimeType)) return fromExt;
    }
    return null;
  }

  // Document: when an extension is present, trust its canonical spec (rejecting unsupported extensions like .zip/.xls/.doc).
  if (ext) {
    return EXT_SPECS[ext] ?? null;
  }
  if (DOC_MIME_SPECS[mime]) return DOC_MIME_SPECS[mime]!;
  if (IMAGE_MIMES.has(mime)) {
    return { mimeType: mime, delivery: 'inline', maxBytes: MAX_IMAGE_BYTES, maxMb: 6 };
  }
  return null;
}

/** Validates format and size cap from metadata without downloading the file. */
export function classifyMediaAttachment(
  kind: MessageKind,
  rawMime?: string | null,
  fileName?: string | null,
  fileBytes?: number | null,
): MediaAttachmentDecision {
  const spec = resolveMediaSpec(kind, rawMime, fileName);
  if (!spec) return { supported: false, reason: 'unsupported_format', mimeType: cleanMime(rawMime) };
  if (fileBytes !== null && fileBytes !== undefined && fileBytes > spec.maxBytes) {
    return { supported: false, reason: 'too_large', maxMb: spec.maxMb, mimeType: spec.mimeType };
  }
  return { supported: true, spec };
}

export function isMediaAttachmentKind(kind: MessageKind): boolean {
  return kind === 'image' || kind === 'document';
}

export interface DecodedTextMedia {
  corrupted: boolean;
  text: string;
  truncated: boolean;
  totalLines: number;
  keptLines: number;
  totalChars: number;
  keptChars: number;
}

/** Decodes `.csv`/`.txt` UTF-8 safely with line & character bounds and binary NUL-byte rejection. */
export function decodeTextMedia(
  bytes: Uint8Array,
  opts: { maxLines?: number; maxChars?: number } = {},
): DecodedTextMedia {
  const maxLines = opts.maxLines ?? MAX_TEXT_MEDIA_LINES;
  const maxChars = opts.maxChars ?? MAX_TEXT_MEDIA_CHARS;

  // Reject files containing NUL bytes (corrupted or mislabeled binary payload).
  for (let i = 0; i < Math.min(bytes.byteLength, 8192); i++) {
    if (bytes[i] === 0) {
      return { corrupted: true, text: '', truncated: false, totalLines: 0, keptLines: 0, totalChars: 0, keptChars: 0 };
    }
  }

  let decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (decoded.charCodeAt(0) === 0xfeff) decoded = decoded.slice(1);
  decoded = decoded.replace(/\r\n?/g, '\n');

  const lines = decoded.split('\n');
  const totalLines = lines.length;
  const totalChars = decoded.length;

  let truncated = false;
  const kept: string[] = [];
  let chars = 0;

  for (let i = 0; i < lines.length; i++) {
    if (kept.length >= maxLines) {
      truncated = true;
      break;
    }
    const line = lines[i]!;
    const sep = kept.length > 0 ? 1 : 0;
    if (chars + sep + line.length > maxChars) {
      const room = maxChars - chars - sep;
      if (room > 0) {
        let slice = line.slice(0, room);
        if (slice.length > 0) {
          const lastCode = slice.charCodeAt(slice.length - 1);
          if (lastCode >= 0xd800 && lastCode <= 0xdbff) slice = slice.slice(0, -1);
        }
        if (slice.length > 0) {
          kept.push(slice);
          chars += sep + slice.length;
        }
      }
      truncated = true;
      break;
    }
    kept.push(line);
    chars += sep + line.length;
  }

  const text = kept.join('\n').trim();
  return {
    corrupted: false,
    text,
    truncated,
    totalLines,
    keptLines: kept.length,
    totalChars,
    keptChars: text.length,
  };
}
