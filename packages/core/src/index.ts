export { paths, lazyHome, allDirs } from "./paths.js";
export {
  ConfigSchema,
  ProfileSchema,
  WorkspaceSchema,
  loadConfig,
  saveConfig,
  addProfile,
  removeProfile,
  addWorkspace,
  removeWorkspace,
  addRepoToWorkspace,
  removeRepoFromWorkspace,
  pinProfile,
  setCurrentWorkspace,
  workspacesForRepo,
  normalizeRepoPath,
  expandTilde,
  type Config,
  type Profile,
  type Workspace,
} from "./config.js";
export {
  attributePath,
  discoverRepos,
  githubOrgOf,
  parseGitHubOrg,
  resolveMainRepo,
  workspacesForPath,
} from "./attribution.js";
export {
  Embedder,
  EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
} from "./embeddings.js";
export { Store, TABLES, type TableName } from "./store/index.js";
export { FTS_COLUMNS, TABLE_SCHEMAS } from "./store/schemas.js";
export { chunkText, type Chunk } from "./text.js";
export {
  smartSearch,
  localDate,
  type SmartSearchOptions,
  type SmartSearchResult,
} from "./store/search.js";
export {
  renderMemoryBlock,
  upsertMemoryBlock,
  repoToSlug,
  type ProjectedMemory,
} from "./projection.js";
export { buildSessionStartBrief } from "./brief.js";
export {
  cleanNarrative,
  fitLines,
  MAX_PROMPT_CHARS,
  NARRATIVE_MIN_SESSION_CHUNKS,
  sampleNarrative,
  stripInjected,
  type NarrativeItem,
} from "./narrative.js";
export {
  DAY_DOC_MAX_AGE_DAYS,
  daysBetween,
  isRecentDayDoc,
  TASK_SYNC_STALE_HOURS,
  taskSyncStatus,
  type TaskSyncStatus,
} from "./freshness.js";
export {
  captureSkipped,
  distillWorkDir,
  isSelfCaptureSession,
  SKIP_CAPTURE_ENV,
  withSkipGuard,
} from "./selfcapture.js";
export { getSecret, setSecret } from "./secrets.js";
export { PATH_KEYS, redactSecrets, redactRecord, redactText, type RedactionResult } from "./redact.js";
export {
  collapseDuplicates,
  retroRedact,
  retroRedactFiles,
  retroSnapshot,
  verifyAgainstClone,
  verifyRedaction,
  type CloneCheck,
  type RedactionCheck,
  type RetroResult,
  type RetroSnapshot,
} from "./retro.js";
export {
  currentBranch,
  normalizeStep,
  parseRepoId,
  repoIdOf,
  ticketFromBranch,
  ticketFromPath,
  ticketsInText,
  WORKFLOW_STEPS,
  type WorkflowStep,
} from "./ticket.js";
export { extractRefs, formatRefs, parseRefs, type Refs } from "./refs.js";
export {
  areaRecall,
  decisionsRegister,
  renderTicketRecall,
  ticketRecall,
  type AreaQuery,
  type AreaRecall,
  type DecisionQuery,
  type RecallDecision,
  type RecallSession,
  type TicketRecall,
} from "./recall.js";
export {
  buildCuratePrompt,
  curateMaterial,
  NOTE_KINDS,
  notesFolder,
  offlineNotes,
  parseNotes,
  renderNote,
  validateNotes,
  writeNotes,
  type CurateMaterial,
  type KnowledgeNote,
  type NoteKind,
} from "./knowledge.js";
export { buildHandoff, renderHandoff, type HandoffV1 } from "./handoff.js";
