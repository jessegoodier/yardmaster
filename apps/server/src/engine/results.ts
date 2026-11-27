// Result validation (spec §9.1): what a run submitted through T3's `t3_submit_output`, checked with Zod.
import {
  AuditResult,
  formatZodIssues,
  IdeasResult,
  ImplementResult,
  ImportResult,
  KnowledgeResult,
  MarketingResult,
  PlanResult,
  ReviewResult,
  SpecResult,
  type IdeasResult as IdeasResultT,
  type ImplementResult as ImplementResultT,
  type ImportResult as ImportResultT,
  type KnowledgeResult as KnowledgeResultT,
  type MarketingResult as MarketingResultT,
  type PlanResult as PlanResultT,
  type ReviewResult as ReviewResultT,
  type SpecResult as SpecResultT,
  type AuditResult as AuditResultT,
} from '@yardmaster/shared';
import type { z } from 'zod';

/**
 * What a run submitted through T3's `t3_submit_output` (`{ value }`), or null when it submitted nothing.
 * T3 already checked the value against the JSON Schema; Zod checks it again, applies defaults and
 * transforms, and catches the refinements JSON Schema can't express.
 */
export type SubmittedResult = { value: unknown } | null;

export type ParseOutcome<T> =
  | { ok: true; value: T; raw: string }
  | { ok: false; raw: string | null; errors: string[]; missing: boolean };

function parseWith<S extends z.ZodType>(schema: S, submitted: SubmittedResult): ParseOutcome<z.infer<S>> {
  if (submitted === null) return { ok: false, raw: null, errors: ['the agent ended without submitting its result'], missing: true };
  const raw = JSON.stringify(submitted.value ?? null);
  const parsed = schema.safeParse(submitted.value);
  if (!parsed.success) return { ok: false, raw, errors: formatZodIssues(parsed.error), missing: false };
  return { ok: true, value: parsed.data, raw };
}

export const parsePlanResult = (m: SubmittedResult): ParseOutcome<PlanResultT> => parseWith(PlanResult, m);
export const parseSpecResult = (m: SubmittedResult): ParseOutcome<SpecResultT> => parseWith(SpecResult, m);
export const parseImplementResult = (m: SubmittedResult): ParseOutcome<ImplementResultT> => parseWith(ImplementResult, m);
export const parseReviewResult = (m: SubmittedResult): ParseOutcome<ReviewResultT> => parseWith(ReviewResult, m);
export const parseIdeasResult = (m: SubmittedResult): ParseOutcome<IdeasResultT> => parseWith(IdeasResult, m);
export const parseMarketingResult = (m: SubmittedResult): ParseOutcome<MarketingResultT> => parseWith(MarketingResult, m);
export const parseImportResult = (m: SubmittedResult): ParseOutcome<ImportResultT> => parseWith(ImportResult, m);
export const parseAuditResult = (m: SubmittedResult): ParseOutcome<AuditResultT> => parseWith(AuditResult, m);
export const parseKnowledgeResult = (m: SubmittedResult): ParseOutcome<KnowledgeResultT> => parseWith(KnowledgeResult, m);
