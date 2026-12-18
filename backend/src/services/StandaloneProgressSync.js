import { httpError, normalizeReviewState } from "../utils.js";

const STORAGE_KEY_PATTERN = /^[a-zA-Z0-9._:-]+$/;
const STORAGE_KEY_MAX_LENGTH = 128;

export function validateStorageKey(key) {
  const trimmed = String(key ?? "").trim();
  if (!trimmed || trimmed.length > STORAGE_KEY_MAX_LENGTH) return "";
  if (!STORAGE_KEY_PATTERN.test(trimmed)) return "";
  return trimmed;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateStandaloneProgressPayload(progress) {
  if (!isPlainObject(progress)) {
    throw httpError(400, "进度数据必须是 JSON 对象");
  }
  if (progress.practices !== undefined && !isPlainObject(progress.practices)) {
    throw httpError(400, "practices 必须是对象");
  }
  if (progress.questionProgress !== undefined && !isPlainObject(progress.questionProgress)) {
    throw httpError(400, "questionProgress 必须是对象");
  }

  const normalized = {
    version: Number(progress.version) || 1,
    bankHash: String(progress.bankHash || ""),
    coreHash: String(progress.coreHash || ""),
    savedAt: String(progress.savedAt || ""),
    activeCourseId: String(progress.activeCourseId || ""),
    practices: isPlainObject(progress.practices) ? { ...progress.practices } : {},
    questionProgress: isPlainObject(progress.questionProgress) ? { ...progress.questionProgress } : {},
    embeddedProgressSignature: String(progress.embeddedProgressSignature || "")
  };

  if (progress.exportedAt !== undefined) {
    normalized.exportedAt = String(progress.exportedAt || "");
  }

  return normalized;
}

function parseTimestamp(value) {
  const ms = Date.parse(String(value || ""));
  return Number.isFinite(ms) ? ms : 0;
}

function maxIsoTimestamp(a, b) {
  const msA = parseTimestamp(a);
  const msB = parseTimestamp(b);
  if (!msA && !msB) return "";
  return msA >= msB ? String(a || "") : String(b || "");
}

function mergeQuestionPatch(localPatch, remotePatch, preferLocalOnTie) {
  if (!localPatch) return remotePatch;
  if (!remotePatch) return localPatch;

  const localReview = normalizeReviewState(localPatch.review);
  const remoteReview = normalizeReviewState(remotePatch.review);
  const localTime = parseTimestamp(localReview.lastAnsweredAt);
  const remoteTime = parseTimestamp(remoteReview.lastAnsweredAt);
  const localWins = localTime !== remoteTime ? localTime > remoteTime : preferLocalOnTie;
  const winnerPatch = localWins ? localPatch : remotePatch;
  const winnerReview = localWins ? localReview : remoteReview;

  return {
    wrongCount: Math.max(Number(localPatch.wrongCount) || 0, Number(remotePatch.wrongCount) || 0),
    correctCount: Math.max(Number(localPatch.correctCount) || 0, Number(remotePatch.correctCount) || 0),
    bookmarked: Boolean(winnerPatch.bookmarked),
    review: {
      ...winnerReview,
      lastAnsweredAt: maxIsoTimestamp(localReview.lastAnsweredAt, remoteReview.lastAnsweredAt),
      lastWrongAt: maxIsoTimestamp(localReview.lastWrongAt, remoteReview.lastWrongAt),
      lastCorrectAt: maxIsoTimestamp(localReview.lastCorrectAt, remoteReview.lastCorrectAt)
    }
  };
}

function mergeCoursePractice(localPractice, remotePractice, preferLocal) {
  if (!localPractice) return remotePractice;
  if (!remotePractice) return localPractice;

  const base = preferLocal ? { ...localPractice } : { ...remotePractice };
  base.totalAnswered = Math.max(Number(localPractice.totalAnswered) || 0, Number(remotePractice.totalAnswered) || 0);
  base.totalCorrect = Math.max(Number(localPractice.totalCorrect) || 0, Number(remotePractice.totalCorrect) || 0);
  return base;
}

export function mergeStandaloneProgress(local, remote) {
  const safeLocal = isPlainObject(local) ? local : {};
  const safeRemote = isPlainObject(remote) ? remote : {};

  const localSavedAt = parseTimestamp(safeLocal.savedAt || safeLocal.exportedAt);
  const remoteSavedAt = parseTimestamp(safeRemote.savedAt || safeRemote.exportedAt);
  const preferLocal = localSavedAt >= remoteSavedAt;

  const localQuestions = isPlainObject(safeLocal.questionProgress) ? safeLocal.questionProgress : {};
  const remoteQuestions = isPlainObject(safeRemote.questionProgress) ? safeRemote.questionProgress : {};
  const allQuestionIds = new Set([...Object.keys(remoteQuestions), ...Object.keys(localQuestions)]);
  const questionProgress = {};
  for (const questionId of allQuestionIds) {
    questionProgress[questionId] = mergeQuestionPatch(
      localQuestions[questionId],
      remoteQuestions[questionId],
      preferLocal
    );
  }

  const localPractices = isPlainObject(safeLocal.practices) ? safeLocal.practices : {};
  const remotePractices = isPlainObject(safeRemote.practices) ? safeRemote.practices : {};
  const allCourseIds = new Set([...Object.keys(remotePractices), ...Object.keys(localPractices)]);
  const practices = {};
  for (const courseId of allCourseIds) {
    practices[courseId] = mergeCoursePractice(
      localPractices[courseId],
      remotePractices[courseId],
      preferLocal
    );
  }

  const primary = preferLocal ? safeLocal : safeRemote;
  const secondary = preferLocal ? safeRemote : safeLocal;

  return {
    version: Number(primary.version || secondary.version) || 1,
    bankHash: String(primary.bankHash || secondary.bankHash || ""),
    coreHash: String(primary.coreHash || secondary.coreHash || ""),
    savedAt: new Date().toISOString(),
    activeCourseId: String(primary.activeCourseId || secondary.activeCourseId || ""),
    practices,
    questionProgress,
    embeddedProgressSignature: String(primary.embeddedProgressSignature || secondary.embeddedProgressSignature || "")
  };
}
