/** Snapshot descriptor for the DSH 0.1.7 lazy-codec Remote protocol. */
import * as z from 'zod/mini'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'

function snapshotSchema() {
  return z.object({
  'generatedAt': z.number(),
  'timeZone': z.string(),
  'sessionCount': z.number(),
  'omittedSessions': z.number(),
  'incompleteUsageSamples': z.number(),
  'hourly': z.object({
    date: z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/)),
    tokens: z.array(z.number().check(z.nonnegative())).check(z.length(24)),
  }),
  'summary': z.object({
  'totalTokens': z.union([z.literal(null), z.number()]),
  'peakDailyTokens': z.union([z.literal(null), z.number()]),
  'longestSessionMs': z.union([z.literal(null), z.number()]),
  'currentStreakDays': z.number(),
  'longestStreakDays': z.number(),
}),
  'insights': z.object({
  'cacheHitRate': z.union([z.literal(null), z.number()]),
  'mostUsedModel': z.union([z.literal(null), z.string()]),
  'mostUsedReasoningEffort': z.union([z.literal(null), z.string()]),
  'uniqueSkills': z.number(),
  'totalToolCalls': z.number(),
  'chatDays': z.number(),
}),
  'activity': z.array(z.object({
  'level': z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  'date': z.string(),
  'humanMessages': z.number(),
  'tokens': z.number(),
  'toolCalls': z.number(),
})),
  'features': z.array(z.object({
  'kind': z.union([z.literal("skill"), z.literal("tool")]),
  'name': z.string(),
  'count': z.number(),
})),
})
}

export const TYPERT_REMOTE = {
  package: '@missher/dsh-usage-statistics',
  descriptors: [
    {
      id: '@missher/dsh-usage-statistics#usageStatistics/snapshot',
      service: 'usageStatistics',
      namespace: 'usageStatistics',
      method: 'snapshot',
      invocation: { kind: 'direct' },
      parameters: [
      ],
      result: {
        mode: 'strict',
        typeSymbol: '@missher/dsh-usage-statistics/types#UsageInsightsSnapshot',
        create: snapshotSchema,
      },
      sourceLocation: {"file":"src/index.ts","line":146,"column":3},
    },
  ],
} satisfies TypertRemoteContribution

export default TYPERT_REMOTE
