// zod contracts: agent result blocks (spec §9) and REST request bodies (spec §11.3).
import { z } from 'zod';
import {
  ACCEPT_INTO,
  ALL_IDEA_CATEGORIES,
  CATEGORIES,
  COMPLEXITIES,
  DESIGN_CHOICE_MODES,
  IDEA_DIFFICULTIES,
  IDEA_IMPACTS,
  IDEA_KINDS,
  MERGE_STRATEGIES,
  MODEL_ROLES,
  PRIORITIES,
  REVIEW_STRICTNESS,
  SEVERITIES,
} from './enums.ts';
import { duplicateKeys, findCycle, unknownDeps } from './graph.ts';
import { MARKETING_SOURCE_KINDS } from './marketing.ts';
import { RunConfig } from './projectRun.ts';

export const MAX_PLAN_TASKS = 40;

// ---------------------------------------------------------------------------
// Agent result blocks
// ---------------------------------------------------------------------------

export const PlanTask = z.object({
  key: z
    .string()
    .regex(/^T\d+$/, 'key must look like T1, T2, …')
    .describe('Short id of the task in this plan: T1, T2, T3 and so on. Unique in the plan.'),
  title: z.string().min(3).max(120).describe('Imperative, under 70 characters.'),
  description: z.string().min(1).describe('Markdown. What to build and why, key decisions, pointers to relevant files.'),
  acceptanceCriteria: z.array(z.string().min(1)).min(1).describe('Observable, testable statements. At least one.'),
  complexity: z.enum(COMPLEXITIES).describe('How big the task is. A task should fit one focused agent session.'),
  category: z.enum(CATEGORIES).describe('What kind of work the task is.'),
  priority: z.enum(PRIORITIES).default('medium').describe('How soon the task matters. Defaults to medium.'),
  dependsOn: z
    .array(z.string())
    .default([])
    .describe('Keys of tasks in this plan whose merged code this task needs first. Leave empty when it can run in parallel.'),
  touches: z
    .array(z.string())
    .default([])
    .describe('Repo-relative files or directories the task will likely change, with forward slashes.'),
  /** Title of the milestone the task belongs to (one of the plan's milestones, or one already on the board). */
  milestone: z
    .string()
    .trim()
    .max(120)
    .nullish()
    .describe("Title of the milestone this task belongs to: one of this plan's milestones or one already on the board."),
}).describe('One task in the plan, done by one coding agent in its own worktree.');
export type PlanTask = z.infer<typeof PlanTask>;

export const PlanMilestone = z.object({
  title: z.string().trim().min(1).max(120).describe('Short name, under 60 characters.'),
  /** What is true once the milestone is done. */
  goal: z.string().default('').describe('One sentence: what works once this milestone is done.'),
}).describe('A phase of the plan that ends in something that works and can be checked.');
export type PlanMilestone = z.infer<typeof PlanMilestone>;

type DepCheckable = { tasks: Array<{ key: string; dependsOn: string[] }> };

export function checkPlanGraph(value: DepCheckable, ctx: z.RefinementCtx): void {
  for (const key of duplicateKeys(value.tasks)) {
    ctx.addIssue({ code: 'custom', message: `duplicate task key ${key}`, path: ['tasks'] });
  }
  for (const [from, missing] of unknownDeps(value.tasks)) {
    ctx.addIssue({ code: 'custom', message: `${from} depends on unknown key ${missing}`, path: ['tasks'] });
  }
  const cycle = findCycle(value.tasks);
  if (cycle) {
    ctx.addIssue({ code: 'custom', message: `dependency cycle: ${cycle.join(' → ')}`, path: ['tasks'] });
  }
}

export const PlanResult = z
  .object({
    summary: z.string().describe('2-5 sentence overview of the approach.'),
    assumptions: z.array(z.string()).default([]).describe('Things you decided without asking, one per item.'),
    openQuestions: z
      .array(z.string())
      .default([])
      .describe('Non-blocking questions for the user, one per item, not numbered.'),
    /** Milestones in the order they should be finished (optional; older plans have none). */
    milestones: z.array(PlanMilestone).default([]).describe('Milestones in the order they should be finished.'),
    tasks: z.array(PlanTask).min(1).max(MAX_PLAN_TASKS).describe('The tasks, in a sensible order.'),
  })
  .superRefine(checkPlanGraph)
  .describe('An implementation plan: milestones and the tasks that fill them.');
export type PlanResult = z.infer<typeof PlanResult>;

export const MAX_SPEC_QUESTIONS = 12;

/** One question the planner asks while it drafts a spec, answered in Yardmaster. */
export const SpecQuestion = z.object({
  question: z.string().trim().min(1).describe('One clear question.'),
  /** What the answer changes in the plan. */
  why: z.string().default('').describe('What the answer changes in the plan.'),
  /** Likely answers to pick from (the user can also write their own). */
  options: z
    .array(z.string().trim().min(1))
    .max(6)
    .default([])
    .describe('2-4 likely answers when the question is a choice. The user can also write their own.'),
  /** The option (or a short answer) the planner would pick. */
  recommended: z.string().trim().nullish().describe('The option you would pick. Use the same text as in options.'),
}).describe('A question for the user about the spec.');
export type SpecQuestion = z.infer<typeof SpecQuestion>;

/** A spec round: the whole spec so far plus the questions that are still open. */
export const SpecResult = z.object({
  /** Markdown: the complete spec, not a diff. */
  spec: z.string().trim().min(1).describe('Markdown: the complete spec as one string, not a diff.'),
  /** One or two sentences on what changed since the previous round ('' on the first). */
  changes: z
    .string()
    .default('')
    .describe('One or two sentences on what changed since the previous round. Empty on the first round.'),
  questions: z
    .array(SpecQuestion)
    .max(MAX_SPEC_QUESTIONS)
    .default([])
    .describe('Questions that are still open and change the plan. Empty when nothing important is unclear.'),
}).describe('A round of the spec: the whole spec so far plus the questions still open.');
export type SpecResult = z.infer<typeof SpecResult>;

export const MAX_DESIGN_OPTIONS = 8;

/** One HTML mock-up the implementer saved in the round's design folder. */
export const DesignOptionInfo = z.object({
  /** File name in the round's folder, e.g. `a-sidebar-nav.html`. */
  file: z.string().trim().min(1).max(160).describe('File name of the page in the design folder, e.g. a-sidebar-nav.html.'),
  title: z.string().trim().max(120).default('').describe('Short name of the option, e.g. Sidebar navigation.'),
  /** The idea and its trade-off, one or two lines. */
  summary: z.string().default('').describe('The idea and its trade-off, 1-2 lines.'),
}).describe('One HTML design option saved in the design folder.');
export type DesignOptionInfo = z.infer<typeof DesignOptionInfo>;

export const ImplementResult = z.object({
  /** `options`: the agent stopped before building and saved HTML design options for the user to pick from. */
  status: z
    .enum(['done', 'blocked', 'options'])
    .describe('done: the work is finished. blocked: you could not finish it. options: you stopped before building and saved design options.'),
  /** 1-3 short lines for the human reviewer. Optional: older results and overridden prompts lack it. */
  tldr: z
    .string()
    .optional()
    .describe('For the human reviewer: 1-3 short plain-language lines on what changed and what to check by hand.'),
  summary: z.string().describe('What you did, 2-6 sentences. For options: what the options explore.'),
  changes: z.array(z.string()).default([]).describe('Notable changes, one per item.'),
  testsRun: z.array(z.string()).default([]).describe('Commands you ran and their result, e.g. "pnpm test → passed".'),
  followUps: z.array(z.string()).default([]).describe('Suggested follow-up tasks, if any.'),
  blockedReason: z.string().optional().describe('Only when status is blocked: what stopped you.'),
  /** Options only: what the user should decide. */
  question: z.string().optional().describe('Only when status is options: what the user should decide, one line.'),
  options: z
    .array(DesignOptionInfo)
    .max(MAX_DESIGN_OPTIONS * 2)
    .default([])
    .describe('Only when status is options: the design pages you saved. Leave out otherwise.'),
}).describe('The result of a coding run.');
export type ImplementResult = z.infer<typeof ImplementResult>;

export const ReviewFinding = z.object({
  severity: z.enum(SEVERITIES).describe('blocker and major must be fixed. minor is optional. nit is style.'),
  file: z.string().nullish().describe('Repo-relative path of the file the finding is about.'),
  line: z.number().int().nullish().describe('Line number in that file.'),
  title: z.string().min(1).describe('Short title.'),
  detail: z.string().default('').describe('What is wrong and why.'),
  suggestion: z.string().nullish().describe('How to fix it.'),
}).describe('One problem found in the change.');
export type ReviewFinding = z.infer<typeof ReviewFinding>;

export const REVIEW_SCORE_MIN = 1;
export const REVIEW_SCORE_MAX = 10;

/** The reviewer's 1-10 estimate of how much the task needs a human look. */
export const HumanReviewScore = z.object({
  score: z
    .number()
    .min(REVIEW_SCORE_MIN)
    .max(REVIEW_SCORE_MAX)
    .transform(Math.round)
    .describe('A number from 1 to 10: how much this change needs a human to look at it before it is merged. Score higher when unsure.'),
  reason: z.string().default('').describe('One sentence: why a human should or need not look.'),
}).describe('How much the change needs a human review.');
export type HumanReviewScore = z.infer<typeof HumanReviewScore>;

export const ReviewResult = z.object({
  verdict: z.enum(['pass', 'changes_requested']).describe('pass: nothing blocks the merge. changes_requested: the work needs fixes.'),
  summary: z.string().describe('1-4 sentences.'),
  findings: z.array(ReviewFinding).default([]).describe('The problems you found. Empty on a clean pass.'),
  // A missing or malformed score never fails the review; the task then simply goes to the human.
  humanReview: HumanReviewScore.optional()
    .catch(undefined)
    .describe('Your 1-10 estimate of how much a human needs to look at this change.'),
}).describe('The verdict of a code review.');
export type ReviewResult = z.infer<typeof ReviewResult>;

export const MAX_IDEAS = 12;

export const IdeaProposal = z.object({
  title: z.string().trim().min(3).max(120).describe('Imperative, under 70 characters.'),
  /** One or two sentences for the card. */
  description: z.string().trim().min(1).describe('1-2 plain sentences for the card: what to change and why it helps.'),
  /** Markdown for the coding agent: where, how, what to watch out for. Goes into the task. */
  details: z.string().default('').describe('Markdown for the coding agent: where (files), how, and what to watch out for.'),
  acceptanceCriteria: z.array(z.string().min(1)).default([]).describe('Observable, testable statements.'),
  touches: z.array(z.string()).default([]).describe('Repo-relative files or directories the work would change.'),
  impact: z
    .enum(IDEA_IMPACTS)
    .describe('How much the project or its users gain. high: clearly worth doing soon. low: nice to have.'),
  difficulty: z
    .enum(IDEA_DIFFICULTIES)
    .describe('easy: a few files, no open design questions. medium: several files or one decision. hard: many files, design work or risk.'),
}).describe('One proposed change, sized for one agent session.');
export type IdeaProposal = z.infer<typeof IdeaProposal>;

export const IdeasResult = z.object({
  summary: z.string().default('').describe('1-2 sentences: what you looked at and what stands out.'),
  // None is a valid answer ("the docs are in good shape"); the summary then says why.
  ideas: z
    .array(IdeaProposal)
    .max(MAX_IDEAS)
    .describe('The ideas, best value for the effort first. Empty when nothing is worth doing (say why in summary).'),
}).describe('The ideas an agent proposes for a project.');
export type IdeasResult = z.infer<typeof IdeasResult>;

/** A marketing task: code to build (it goes on the board) or something to do, with copy ready to paste. */
export const MarketingProposal = IdeaProposal.extend({
  kind: z
    .enum(IDEA_KINDS)
    .describe('build: a change to this repository, done by a coding agent. do: something the team does outside the code.'),
  draft: z.string().default('').describe('do tasks: the ready-to-use copy in markdown (post, email, listing text). Empty for build.'),
}).describe('One marketing task.');
export type MarketingProposal = z.infer<typeof MarketingProposal>;

export const MarketingResult = z.object({
  summary: z.string().default('').describe('1-2 sentences: what you looked at and what stands out.'),
  /** What the product is and who it's for, when the board has no marketing brief yet. */
  suggestedBrief: z
    .string()
    .default('')
    .describe("What the product is and who it's for, when the prompt asks you to write the brief. Otherwise leave empty."),
  ideas: z
    .array(MarketingProposal)
    .max(MAX_IDEAS)
    .describe('The tasks, best value for the effort first. Empty when nothing is worth doing (say why in summary).'),
}).describe('The marketing tasks an agent proposes for a product.');
export type MarketingResult = z.infer<typeof MarketingResult>;

export const MAX_IMPORT_NEXT_STEPS = 10;

/** What the import agent learned about a project from its T3 threads and its code. */
export const ImportResult = z.object({
  /** One or two sentences for the board: what the project is and where it stands. */
  summary: z.string().trim().min(1).max(600).describe('1-2 sentences for the board: what the project is and where it stands.'),
  /** Markdown: what the project is, who it's for, the stack, the layout, how to run and test it. */
  about: z
    .string()
    .trim()
    .min(1)
    .max(12_000)
    .describe('Markdown, about 300 words: what the project is and who it is for; the stack; the code layout; how to run and test it; conventions the threads settled on.'),
  /** Markdown: what is done, what is half-done or in flight, known problems, decisions made. */
  state: z
    .string()
    .trim()
    .min(1)
    .max(12_000)
    .describe('Markdown, about 300 words: what is done and works; what is half-done or in flight (name the branch or thread); known bugs and gaps; open decisions.'),
  nextSteps: z
    .array(z.string().trim().min(1).max(300))
    .max(MAX_IMPORT_NEXT_STEPS)
    .default([])
    .describe('Up to 10 next pieces of work, most useful first. Imperative, one line each.'),
}).describe('What an agent learned about a project from its T3 threads and its code.');
export type ImportResult = z.infer<typeof ImportResult>;

/** Turns zod issues into short human-readable strings (used in the planner correction message). */
export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    const path = i.path.length ? i.path.join('.') : '(root)';
    return `${path}: ${i.message}`;
  });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const BoardSettings = z.object({
  autoRun: z.boolean(),
  maxParallel: z.number().int().min(1).max(20),
  acceptInto: z.enum(ACCEPT_INTO),
  aiReview: z.boolean(),
  skipReviewForTrivial: z.boolean(),
  maxFixRounds: z.number().int().min(0).max(10),
  reviewStrictness: z.enum(REVIEW_STRICTNESS),
  avoidOverlap: z.boolean(),
  mergeStrategy: z.enum(MERGE_STRATEGIES),
  defaultProvider: z.string().nullable(),
  defaultModel: z.string().nullable(),
  plannerModel: z.string().nullable(),
  reviewerModel: z.string().nullable(),
  /** AI-passed tasks scored below this are approved without the user; null = review everything. */
  autoApproveBelow: z.number().int().min(REVIEW_SCORE_MIN + 1).max(REVIEW_SCORE_MAX).nullable(),
});
export type BoardSettings = z.infer<typeof BoardSettings>;

export const DEFAULT_BOARD_SETTINGS: BoardSettings = {
  autoRun: false,
  maxParallel: 3,
  acceptInto: 'ready',
  aiReview: true,
  skipReviewForTrivial: true,
  maxFixRounds: 2,
  reviewStrictness: 'major',
  avoidOverlap: true,
  mergeStrategy: 'local',
  defaultProvider: null,
  defaultModel: null,
  plannerModel: null,
  reviewerModel: null,
  autoApproveBelow: null,
};

export const NotificationSettings = z.object({
  desktop: z.boolean(),
  sound: z.boolean(),
  task_attention: z.boolean(),
  plan_input: z.boolean(),
  plan_ready: z.boolean(),
  human_review: z.boolean(),
  task_failed: z.boolean(),
  board_done: z.boolean(),
  t3_down: z.boolean(),
});
export type NotificationSettings = z.infer<typeof NotificationSettings>;

export const AppSettings = z.object({
  t3CliPath: z.string().nullable(),
  pollActiveMs: z.number().int().min(500).max(60_000),
  pollIdleMs: z.number().int().min(1000).max(600_000),
  staleAfterMinutes: z.number().int().min(1).max(24 * 60),
  globalMaxParallel: z.number().int().min(1).max(50),
  pauseAll: z.boolean(),
  /** Settle a task's T3 threads (task and reviews) in T3's sidebar once the task is Done. */
  settleDoneThreads: z.boolean(),
  notifications: NotificationSettings,
  boardDefaults: BoardSettings,
});
export type AppSettings = z.infer<typeof AppSettings>;

export const DEFAULT_APP_SETTINGS: AppSettings = {
  t3CliPath: null,
  pollActiveMs: 2000,
  pollIdleMs: 15_000,
  staleAfterMinutes: 15,
  globalMaxParallel: 6,
  pauseAll: false,
  settleDoneThreads: true,
  notifications: {
    desktop: true,
    sound: false,
    task_attention: true,
    plan_input: true,
    plan_ready: true,
    human_review: true,
    task_failed: true,
    board_done: true,
    t3_down: true,
  },
  boardDefaults: DEFAULT_BOARD_SETTINGS,
};

export const PatchSettings = AppSettings.extend({
  notifications: NotificationSettings.partial(),
  boardDefaults: BoardSettings.partial(),
}).partial();
export type PatchSettings = z.infer<typeof PatchSettings>;

// ---------------------------------------------------------------------------
// REST request bodies
// ---------------------------------------------------------------------------

/** Values for a model's options (`--option id=value`), by option id. */
export const ModelOptionValuesSchema = z.record(z.string().min(1), z.union([z.string().min(1), z.boolean()]));

/** One role's provider, model and model options. Null provider/model: fall back to the board default. */
export const RoleModelSetting = z.object({
  provider: z.string().min(1).nullable().default(null),
  model: z.string().min(1).nullable().default(null),
  options: ModelOptionValuesSchema.default({}),
});
export type RoleModelSetting = z.infer<typeof RoleModelSetting>;

/**
 * A board's model settings per role (`boards.role_models`), plus one escalation rule: from fix round
 * `fromFixRound` on, fix turns run with `options` merged over the fixer's.
 */
export const RoleModels = z.object({
  roles: z.partialRecord(z.enum(MODEL_ROLES), RoleModelSetting).default({}),
  escalation: z
    .object({ fromFixRound: z.number().int().min(1), options: ModelOptionValuesSchema })
    .nullable()
    .default(null),
});
export type RoleModels = z.infer<typeof RoleModels>;

export const CreateBoardBody = BoardSettings.partial().extend({
  name: z.string().trim().min(1).max(80),
  projectPath: z.string().trim().min(1),
  baseBranch: z.string().trim().min(1).optional(),
  /** Start an import right away: an agent reads the project's T3 threads and writes the board brief. */
  importFromT3: z.boolean().optional(),
  roleModels: RoleModels.nullable().optional(),
});
export type CreateBoardBody = z.infer<typeof CreateBoardBody>;

export const PatchBoardBody = BoardSettings.partial().extend({
  name: z.string().trim().min(1).max(80).optional(),
  baseBranch: z.string().trim().min(1).optional(),
  brief: z.string().optional(),
  marketingBrief: z.string().max(20_000).optional(),
  securityBrief: z.string().max(20_000).optional(),
  securityReview: z.boolean().optional(),
  securityAutoScan: z.boolean().optional(),
  contextAutoBuild: z.boolean().optional(),
  contextInPrompts: z.boolean().optional(),
  runConfig: RunConfig.nullable().optional(),
  roleModels: RoleModels.nullable().optional(),
});
export type PatchBoardBody = z.infer<typeof PatchBoardBody>;

export const ValidateProjectBody = z.object({
  projectPath: z.string().trim().min(1),
  baseBranch: z.string().trim().min(1).optional(),
});
export type ValidateProjectBody = z.infer<typeof ValidateProjectBody>;

export const PlanOptions = z.object({
  plannerModel: z.string().nullable().optional(),
  maxTasks: z.number().int().min(1).max(MAX_PLAN_TASKS).default(20),
  askQuestions: z.boolean().default(true),
  extraGuidance: z.string().default(''),
  /** Draft a spec with the user (questions answered in Yardmaster) before proposing tasks; missing on older plans. */
  specFirst: z.boolean().optional(),
});
export type PlanOptions = z.infer<typeof PlanOptions>;

export const CreatePlanBody = z.object({
  prompt: z.string().trim().min(1),
  options: PlanOptions.default({ maxTasks: 20, askQuestions: true, extraGuidance: '' }),
});
export type CreatePlanBody = z.infer<typeof CreatePlanBody>;

/** A proposal as edited by the user: like PlanTask but tolerant while editing. */
export const ProposalPatch = PlanTask.omit({ key: true }).partial();
export type ProposalPatch = z.infer<typeof ProposalPatch>;

export const ReplaceProposalsBody = z.object({
  tasks: z.array(PlanTask).max(MAX_PLAN_TASKS),
});
export type ReplaceProposalsBody = z.infer<typeof ReplaceProposalsBody>;

/** An answer to one of the plan's open questions (the question text as the planner wrote it). */
export const PlanAnswer = z.object({ question: z.string().trim().min(1), answer: z.string().trim().min(1) });
export type PlanAnswer = z.infer<typeof PlanAnswer>;

/** Free-text feedback, answers to open questions, or both. */
export const RefinePlanBody = z
  .object({
    feedback: z.string().trim().default(''),
    answers: z.array(PlanAnswer).max(50).default([]),
  })
  .refine((b) => b.feedback.length > 0 || b.answers.length > 0, { message: 'write feedback or answer at least one question' });
export type RefinePlanBody = z.infer<typeof RefinePlanBody>;
export type RefinePlanInput = z.input<typeof RefinePlanBody>;

/** "Generate tasks": answers or a note not sent yet go along with the spec. */
export const PlanFromSpecBody = z.object({
  feedback: z.string().trim().default(''),
  answers: z.array(PlanAnswer).max(50).default([]),
});
export type PlanFromSpecBody = z.infer<typeof PlanFromSpecBody>;
export type PlanFromSpecInput = z.input<typeof PlanFromSpecBody>;

/** The user's own version of the current spec. */
export const EditSpecBody = z.object({ spec: z.string().trim().min(1).max(100_000) });
export type EditSpecBody = z.infer<typeof EditSpecBody>;
export const AcceptPlanBody = z.object({ keys: z.array(z.string()).optional() });

export const CreateTaskBody = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().default(''),
  acceptanceCriteria: z.array(z.string().min(1)).default([]),
  dependsOn: z.array(z.string()).default([]), // task ids
  complexity: z.enum(COMPLEXITIES).default('medium'),
  category: z.enum(CATEGORIES).default('feature'),
  priority: z.enum(PRIORITIES).default('medium'),
  touches: z.array(z.string()).default([]),
  providerOverride: z.string().nullable().default(null),
  modelOverride: z.string().nullable().default(null),
  skipAiReview: z.boolean().default(false),
  milestoneId: z.string().nullable().default(null),
});
export type CreateTaskBody = z.infer<typeof CreateTaskBody>;

export const PatchTaskBody = z
  .object({
    title: z.string().trim().min(1).max(120),
    description: z.string(),
    acceptanceCriteria: z.array(z.string().min(1)),
    dependsOn: z.array(z.string()), // task ids
    complexity: z.enum(COMPLEXITIES),
    category: z.enum(CATEGORIES),
    priority: z.enum(PRIORITIES),
    touches: z.array(z.string()),
    position: z.number(),
    providerOverride: z.string().nullable(),
    modelOverride: z.string().nullable(),
    skipAiReview: z.boolean(),
    milestoneId: z.string().nullable(),
    /** Auto-run starts this Ready task next (one per board; setting it clears the others). */
    runNext: z.boolean(),
  })
  .partial();
export type PatchTaskBody = z.infer<typeof PatchTaskBody>;

export const CreateMilestoneBody = z.object({
  title: z.string().trim().min(1).max(120),
  goal: z.string().default(''),
});
export type CreateMilestoneBody = z.infer<typeof CreateMilestoneBody>;

export const PatchMilestoneBody = z
  .object({
    title: z.string().trim().min(1).max(120),
    goal: z.string(),
    position: z.number(),
  })
  .partial();
export type PatchMilestoneBody = z.infer<typeof PatchMilestoneBody>;

/** One agent follow-up suggestion: the task that suggested it and the suggestion's exact text. */
export const SuggestionRef = z.object({ taskId: z.string(), text: z.string().trim().min(1) });
export type SuggestionRef = z.infer<typeof SuggestionRef>;

export const AddSuggestionsBody = z.object({
  items: z.array(SuggestionRef).min(1).max(200),
  milestoneId: z.string().nullable().default(null),
});
export type AddSuggestionsBody = z.infer<typeof AddSuggestionsBody>;

/** Dismiss suggestions, or bring dismissed ones back with `undo`. */
export const DismissSuggestionsBody = z.object({
  items: z.array(SuggestionRef).min(1).max(200),
  undo: z.boolean().default(false),
});
export type DismissSuggestionsBody = z.infer<typeof DismissSuggestionsBody>;

/** A question for Insights (POST /api/boards/:id/insights starts a chat, /api/insights/:id/messages continues it). */
export const InsightMessageBody = z.object({ text: z.string().trim().min(1).max(20_000) });
export type InsightMessageBody = z.infer<typeof InsightMessageBody>;

export const PatchInsightChatBody = z.object({ title: z.string().trim().min(1).max(120) });
export type PatchInsightChatBody = z.infer<typeof PatchInsightChatBody>;

/** POST /api/boards/:id/ideas: generate ideas (or marketing tasks) of one category. */
export const GenerateIdeasBody = z.object({ category: z.enum(ALL_IDEA_CATEGORIES) });
export type GenerateIdeasBody = z.infer<typeof GenerateIdeasBody>;

/** Dismiss an idea, or bring it back with `undo`. Also the body of POST /api/ideas/:id/done. */
export const DismissIdeaBody = z.object({ undo: z.boolean().default(false) });
export type DismissIdeaBody = z.infer<typeof DismissIdeaBody>;

const sourceConfig = z.record(z.string(), z.string().trim().max(2000));

/** POST /api/boards/:id/marketing/sources: connect a metric source. `secret` is the kind's secret field. */
export const CreateMarketingSourceBody = z.object({
  kind: z.enum(MARKETING_SOURCE_KINDS),
  name: z.string().trim().max(80).optional(),
  config: sourceConfig.default({}),
  secret: z.string().trim().max(4000).optional(),
});
export type CreateMarketingSourceBody = z.infer<typeof CreateMarketingSourceBody>;

/** PATCH /api/marketing/sources/:id. Leave `secret` out to keep it; null or '' removes it. */
export const PatchMarketingSourceBody = z.object({
  name: z.string().trim().max(80).optional(),
  config: sourceConfig.optional(),
  secret: z.string().trim().max(4000).nullable().optional(),
});
export type PatchMarketingSourceBody = z.infer<typeof PatchMarketingSourceBody>;

/** POST /api/marketing/sources/:id/values: log a value of a manual metric. */
export const MetricValueBody = z.object({ value: z.number() });
export type MetricValueBody = z.infer<typeof MetricValueBody>;

/** An option the user picked, from any round of the task, with what to take from it. */
export const DesignPick = z.object({
  round: z.number().int().min(1),
  file: z.string().trim().min(1).max(160),
  note: z.string().trim().max(4000).default(''),
});
export type DesignPick = z.infer<typeof DesignPick>;

/** The user's answer to a round of design options: build the picks, or ask for another round. */
export const DesignChoice = z
  .object({
    mode: z.enum(DESIGN_CHOICE_MODES),
    picks: z.array(DesignPick).max(MAX_DESIGN_OPTIONS).default([]),
    notes: z.string().trim().max(20_000).default(''),
  })
  .refine((c) => c.picks.length > 0 || c.notes.length > 0, { message: 'pick an option or write a note' });
export type DesignChoice = z.infer<typeof DesignChoice>;
export type DesignChoiceInput = z.input<typeof DesignChoice>;

/** Body for POST /api/tasks/:id/actions/:action. Every field is optional; actions use what they need. */
export const TaskActionBody = z
  .object({
    text: z.string().optional(),
    note: z.string().optional(),
    force: z.boolean().optional(),
    findingId: z.string().optional(),
    /** choose-design. */
    design: DesignChoice.optional(),
  })
  .default({});
export type TaskActionBody = z.infer<typeof TaskActionBody>;
