/** Core domain types. Adapter-agnostic: no WhatsApp or Gemini specifics here. */

export type Lang = 'pt' | 'zh';
export type DetectedLang = Lang | 'und';
export type ChatType = 'group' | 'direct';
export type MessageKind = 'text' | 'audio' | 'image' | 'video' | 'document' | 'sticker' | 'other';
export type TranscriptStatus = 'none' | 'pending' | 'processing' | 'done' | 'failed' | 'skipped';

/** A person as reported by the transport. `jid` may be a phone JID or a LID. */
export interface PersonRef {
  jid: string;
  /** Phone number digits (E.164 without '+'), when the transport knows it. */
  phone?: string;
  /** LID JID (`<digits>@lid`), when the transport knows it. */
  lid?: string;
}

export interface AudioInfo {
  seconds: number;
  mimeType: string;
  /** Opaque, transport-specific reference used to download the media later. */
  mediaRef: string;
}

export interface QuotedRef {
  messageId: string;
  sender?: PersonRef;
  text?: string;
}

/** Normalized inbound message produced by a transport adapter. */
export interface InboundMessage {
  chatId: string;
  chatType: ChatType;
  chatName?: string;
  messageId: string;
  sender: PersonRef;
  senderName?: string;
  /** Unix epoch in milliseconds. */
  timestamp: number;
  kind: MessageKind;
  /** Body text or media caption. */
  text?: string;
  audio?: AudioInfo;
  quoted?: QuotedRef;
  /** JIDs mentioned in the message. */
  mentions: string[];
  isForwarded: boolean;
  fromMe: boolean;
  /** True when delivered via offline catch-up/history sync: stored in memory, never replied to. */
  offline?: boolean;
}

export interface InboundCall {
  callId: string;
  from: PersonRef;
  chatId: string;
  isGroup: boolean;
  isVideo: boolean;
}

/** A persisted message (primary source of memory). */
export interface StoredMessage {
  id: number;
  chatId: string;
  waId: string;
  senderId: string;
  senderName: string | null;
  timestamp: number;
  kind: MessageKind;
  text: string | null;
  lang: DetectedLang;
  quotedWaId: string | null;
  quotedText: string | null;
  isBot: boolean;
  isForwarded: boolean;
  audioSeconds: number | null;
  mediaRef: string | null;
  transcript: string | null;
  transcriptLang: DetectedLang | null;
  transcriptStatus: TranscriptStatus;
  transcriptAttempts: number;
}

/** What the user wants. Default implicit intent is contextual explanation. */
export type Intent = 'explain' | 'translate' | 'transcribe' | 'ask' | 'continue';
export type AdminCommand = 'status' | 'pause' | 'resume';

export type TargetRef =
  | { kind: 'quoted'; waId: string }
  | { kind: 'self' }
  | { kind: 'previous' }
  | { kind: 'none' };
