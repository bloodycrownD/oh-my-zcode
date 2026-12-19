export { buildCompactPrompt, buildCompactSummaryMessage, formatCompactSummary } from "./prompt.js";
export {
  COMPACT_PROMPT_TOO_LONG_RETRY_MARKER,
  COMPACT_PROMPT_TOO_LONG_USER_MESSAGE,
  MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
  buildManualCompactBoundary,
  createCompactBoundaryId,
  estimateMessageTokens,
  getMessagesToSummarize,
  getUsageTotalTokens,
  hasEnoughMessagesToCompact,
} from "./manual.js";
export {
  AUTOCOMPACT_BUFFER_TOKENS,
  DEFAULT_AUTOCOMPACT_THRESHOLD_PERCENT,
  DEFAULT_AUTOCOMPACT_OUTPUT_RESERVE_TOKENS,
  DEFAULT_COMPACT_CONTEXT_WINDOW,
  MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
  MAX_OUTPUT_TOKENS_FOR_SUMMARY,
  getAutoCompactOutputReserveTokens,
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
  shouldAutoCompact,
} from "./policy.js";
export {
  DEFAULT_MICROCOMPACT_FIELD_CAP_CHARS,
  DEFAULT_MICROCOMPACT_IDLE_THRESHOLD_MINUTES,
  DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS,
  DEFAULT_MICROCOMPACT_PROTECTED_TURNS,
  MICROCOMPACT_TRUNCATION_MARK,
  maybeLocalMicrocompactMessages,
  truncateToolCallInput,
} from "./microcompact.js";
export * from "./drop-oldest-turns.js";
export * from "./context-compression-policy.js";
export type {
  BuildManualCompactBoundaryInput,
  CompactModelMessage,
  TokenUsageLike,
} from "./manual.js";
export type { AutoCompactDecision, AutoCompactPolicyConfig } from "./policy.js";
export type { AutoCompactTokenOverride, AutoCompactTokenSource } from "./policy.js";
export type {
  LocalMicrocompactBoundaryPayload,
  LocalMicrocompactDecision,
  LocalMicrocompactMessage,
  LocalMicrocompactPolicyConfig,
  LocalMicrocompactResult,
} from "./microcompact.js";
