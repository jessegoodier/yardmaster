// The JSON Schemas runs return their results against (spec §9.1). T3 Code 0.1.13 takes one per turn
// (`--output-schema <file>`), adds the shape to the agent's prompt, and checks what the agent submits
// through `t3_submit_output`. The schemas come from the Zod result schemas, so the agent, T3 and
// Yardmaster all check the same shape; Zod refinements JSON Schema can't express (plan dependency
// cycles, an audit's paths) are checked again by Yardmaster and sent back as corrections.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AuditResult,
  IdeasResult,
  ImplementResult,
  ImportResult,
  KnowledgeResult,
  MarketingResult,
  PlanResult,
  ReviewResult,
  SpecResult,
  type ResultKind,
  type RunKind,
} from '@yardmaster/shared';
import { z } from 'zod';

export const RESULT_SCHEMAS: Record<ResultKind, z.ZodType> = {
  plan: PlanResult,
  spec: SpecResult,
  implement: ImplementResult,
  review: ReviewResult,
  ideas: IdeasResult,
  marketing: MarketingResult,
  import: ImportResult,
  audit: AuditResult,
  knowledge: KnowledgeResult,
};

/** T3 refuses output schemas longer than this (`MAX_SCHEMA_CHARS` in T3's runOutput.ts). */
export const T3_MAX_SCHEMA_CHARS = 32_000;

/**
 * The result a run of this kind returns. Ideas runs of a marketing category return `marketing`, which
 * only their caller knows. Insight chats answer in prose and return none.
 */
export function defaultResultKind(kind: RunKind): ResultKind | null {
  switch (kind) {
    case 'plan':
    case 'spec':
    case 'review':
    case 'ideas':
    case 'import':
    case 'knowledge':
      return kind;
    case 'security':
      return 'audit';
    case 'insight':
      return null;
    default:
      // implement, fix, changes, resume, rebase, followup, pr, design, options: the task thread's result.
      return 'implement';
  }
}

const cache = new Map<ResultKind, Record<string, unknown>>();

/**
 * The JSON Schema of a result, as the agent writes it (`io: 'input'`: fields with defaults are optional,
 * and transforms such as the review score's rounding apply when Yardmaster parses it afterwards).
 */
export function outputJsonSchema(kind: ResultKind): Record<string, unknown> {
  let schema = cache.get(kind);
  if (!schema) {
    schema = withoutPatterns(z.toJSONSchema(RESULT_SCHEMAS[kind], { io: 'input', target: 'draft-2020-12', unrepresentable: 'any' })) as Record<string, unknown>;
    cache.set(kind, schema);
  }
  return schema;
}

/**
 * Drops `pattern` from every subschema. T3 compiles output schemas with Effect's JSON Schema reader,
 * which refuses patterns by default (they could block validation), so a schema with one is "not a
 * usable JSON Schema" there. Zod still checks the patterns (plan task keys, CWE ids) on the result.
 */
export function withoutPatterns(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutPatterns);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'pattern' && typeof value === 'string') continue;
    // Maps of named subschemas: their keys are names (a property may be called "pattern"), not keywords.
    if ((key === 'properties' || key === '$defs' || key === 'definitions' || key === 'patternProperties') && value && typeof value === 'object') {
      out[key] = Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, withoutPatterns(v)]));
    } else {
      out[key] = withoutPatterns(value);
    }
  }
  return out;
}

/** Writes the schema files `--output-schema` reads, once per process and kind, and only when they changed. */
export class OutputSchemaFiles {
  private readonly written = new Set<ResultKind>();

  constructor(private readonly dir: string) {}

  path(kind: ResultKind): string {
    const file = path.join(this.dir, `${kind}.json`);
    if (this.written.has(kind)) return file;
    const text = `${JSON.stringify(outputJsonSchema(kind), null, 2)}\n`;
    const same = fs.existsSync(file) && hash(fs.readFileSync(file, 'utf8')) === hash(text);
    if (!same) {
      fs.mkdirSync(this.dir, { recursive: true });
      // Write and rename, so a CLI call reading the file never sees half of it.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    }
    this.written.add(kind);
    return file;
  }
}

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
