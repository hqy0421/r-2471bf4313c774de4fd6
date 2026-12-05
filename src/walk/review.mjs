// 走览复核的稳定入口别名：核心实现位于 ../review/audit.mjs。
// 保留在 walk 域下，方便与 Journal / Session 一起引用。
export {
  REVIEW_SCHEMA,
  BATCH_SCHEMA,
  VERDICT,
  VERDICT_LABEL,
  parseWalkRecord,
  collectClaims,
  createScriptArchive,
  resolveScript,
  packsFromDocument,
  diffPacks,
  describeDiff,
  reviewRecord,
  reviewBatch,
  renderReviewText,
  renderBatchText,
} from "../review/audit.mjs";
