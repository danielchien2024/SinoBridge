export { loadConfig, defaultDataDir, ConfigError } from './config.ts';
export type { Config, LogLevel, ThinkingLevelSetting } from './config.ts';

export type {
  AdminCommand,
  AudioInfo,
  ChatType,
  DetectedLang,
  InboundCall,
  InboundMessage,
  Intent,
  Lang,
  MessageKind,
  PersonRef,
  QuotedRef,
  StoredMessage,
  TargetRef,
  TranscriptStatus,
} from './domain/types.ts';
export { detectLang, isBilingual, hasHan, countHan, otherLang, estimateTokens, fold, truncate } from './domain/text.ts';
export { normalizeJid, isGroupJid, isLidJid, isPhoneJid, normalizePhone, phoneFromJid, phoneJid, jidUser, refIds } from './domain/identity.ts';
export { evaluateGroupAccess, isAuthorizer } from './domain/authorization.ts';
export type { GroupAccess, ResolvedPerson } from './domain/authorization.ts';
export { classifyInteraction, explicitResponseLang, resolveResponseLang } from './domain/interaction.ts';
export type { BotIdentity, ClassifyOptions, Interaction, LangProfile, ResponseLangInput } from './domain/interaction.ts';

export { openDatabase, migrate, transaction } from './memory/database.ts';
export type { Db } from './memory/database.ts';
export { Store } from './memory/store.ts';
export type { ChatRow, ChatStatus, NewMessage, RequestRow, RequestStatus, ResolvedIdentity } from './memory/store.ts';
export { toIndexText, extractTerms, buildFtsQuery } from './memory/search.ts';
export { retrieveContext } from './memory/retrieval.ts';
export type { RetrievalConfig, RetrievalInput, RetrievedContext } from './memory/retrieval.ts';

export { costMicros, effectiveMaxOutputTokens, resolveEffectiveThinkingLevel, priceFor, microsToUsd, usdToMicros, UnknownModelPriceError } from './budget/pricing.ts';
export type { EffectiveThinkingLevel, ModelPrice, PriceTable, TokenUsage } from './budget/pricing.ts';
export { BudgetLedger, budgetPeriod } from './budget/ledger.ts';
export type { BudgetConfig, BudgetDenyReason, BudgetSnapshot, ReserveInput, ReserveResult, SettleResult } from './budget/ledger.ts';

export { LlmError, systemClock } from './app/ports.ts';
export type { Clock, ExpandQueryInput, ExpandQueryOutput, LlmPort, Logger, RespondInput, RespondOutput, TranscribeInput, TranscribeOutput, WhatsAppPort } from './app/ports.ts';
export { AuthService } from './app/auth-service.ts';
export type { DirectAuthResult, ParticipantChange } from './app/auth-service.ts';
export { Transcriber } from './app/transcriber.ts';
export { SinoBridgeEngine } from './app/engine.ts';
export type { MessageOutcome, RecoveryReport } from './app/engine.ts';

export { createLogger } from './ops/logger.ts';
export type { LoggerOptions } from './ops/logger.ts';
export { loadLocalEnv } from './ops/env.ts';

export { GeminiLlmAdapter, extractUsage, mapGeminiError, listAvailableGeminiModels } from './ai/gemini.ts';
export type { GeminiAdapterOptions, GeminiModelsClient } from './ai/gemini.ts';
export { DEFAULT_GEMINI_PRICING, STEADY_STATE_2027_PRICING, resolvePricingTable, thinkingConfigFor } from './ai/models.ts';
export type { GeminiThinkingLevel } from './ai/models.ts';
export { PROMPT_VERSION, buildRespondSystemPrompt, RESPOND_SYSTEM_PROMPT, TRANSCRIBE_SYSTEM_PROMPT, EXPAND_QUERY_SYSTEM_PROMPT, buildRespondUserPrompt } from './ai/prompts.ts';

export { createSqliteAuthState } from './whatsapp/auth-store.ts';
export type { SqliteAuthHandle } from './whatsapp/auth-store.ts';
export { InMemoryMediaCache } from './whatsapp/media-cache.ts';
export {
  buildPersonRef,
  extractIdentityRefFromLidMapping,
  extractIdentityRefsFromContacts,
  extractIdentityRefsFromKey,
  normalizeCall,
  normalizeGroupParticipants,
  normalizeMessage,
} from './whatsapp/normalize.ts';
export { BaileysAdapter } from './whatsapp/baileys-adapter.ts';
export type { BaileysAdapterOptions, BaileysEngineHooks, BaileysSocketLike, ConnectionPhase } from './whatsapp/baileys-adapter.ts';
