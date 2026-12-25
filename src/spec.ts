/** Rebuildable privacy-minimal usage cache domain declaration. */

import { z } from 'zod'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/**
 * Records stay `unknown` at the storage boundary so a malformed or older cache
 * row cannot prevent the product from starting. The owning service validates
 * each row independently and rebuilds invalid values from session authority.
 */
export const usageInsightsDomainSpec = defineDomain({
  name: 'missher_usage_statistics',
  version: 1,
  // Initial and bulk writes use the global slot. A single revised session
  // may use its existing table entry, subject to the same revision checks.
  // Individual row validation stays in the service so a bad entry can be rebuilt.
  global: { schema: z.unknown().refine(value => value !== null), initial: {} },
  tables: { sessions: domainTable<SessionId, unknown>(z.unknown()) },
})
