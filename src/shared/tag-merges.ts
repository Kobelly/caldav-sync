import type { CaldavAccount, CaldavSettings, CalendarEvent, TagMerge } from './types'

export function mergeKey(accountId: string, rawTag: string): string {
  return `${accountId}\0${rawTag}`
}

export function buildMergeLookup(
  merges: TagMerge[]
): Map<string, TagMerge> {
  const map = new Map<string, TagMerge>()
  for (const merge of merges) {
    for (const m of merge.members) {
      map.set(mergeKey(m.accountId, m.rawTag), merge)
      // Case-insensitive fallback key (Exchange / Outlook casing drift).
      map.set(mergeKey(m.accountId, m.rawTag.toLowerCase()), merge)
    }
  }
  return map
}

export function accountIdForCalendarUrl(
  calendarUrl: string | undefined,
  accounts: CaldavAccount[]
): string | null {
  if (!calendarUrl) return null
  const hit =
    accounts.find((a) => a.enabledCalendarUrls.includes(calendarUrl)) ||
    accounts.find((a) => a.calendarUrl === calendarUrl)
  return hit?.id || null
}

/** If a raw tag name is a member of any merge (any account), return that merge. */
export function mergeForRawTag(rawTag: string, merges: TagMerge[]): TagMerge | null {
  const needle = rawTag.trim().toLowerCase()
  if (!needle) return null
  for (const merge of merges) {
    if (merge.members.some((m) => m.rawTag.trim().toLowerCase() === needle)) return merge
  }
  return null
}

/** Collapse raw member names / merge ids to a single UI key. */
export function canonicalizeTagKey(key: string, merges: TagMerge[]): string {
  const name = key.trim()
  if (!name) return name
  if (name.startsWith('merge:')) return name
  const merge = mergeForRawTag(name, merges)
  return merge ? `merge:${merge.id}` : name
}

function findMergeForEventTag(
  rawTag: string,
  accountId: string | null,
  merges: TagMerge[],
  lookup?: Map<string, TagMerge>
): TagMerge | null {
  if (!accountId) {
    // No account on the event — still collapse if the raw name is a known member.
    return mergeForRawTag(rawTag, merges)
  }
  const map = lookup || buildMergeLookup(merges)
  return (
    map.get(mergeKey(accountId, rawTag)) ||
    map.get(mergeKey(accountId, rawTag.toLowerCase())) ||
    // Same merge, casing drifted on this account vs the saved member string.
    merges.find(
      (merge) =>
        merge.members.some((m) => m.accountId === accountId) &&
        merge.members.some((m) => m.rawTag.trim().toLowerCase() === rawTag.trim().toLowerCase())
    ) ||
    null
  )
}

/** Display identity for a raw category on an event. */
export function resolveTagDisplay(
  rawTag: string,
  event: CalendarEvent,
  settings: CaldavSettings,
  lookup?: Map<string, TagMerge>
): { key: string; label: string; color: string; mergeId?: string; rawTag: string } {
  const accountId = accountIdForCalendarUrl(event.calendarUrl, settings.accounts || [])
  const merges = settings.tagMerges || []
  const merge = findMergeForEventTag(rawTag, accountId, merges, lookup)
  if (merge) {
    return {
      key: `merge:${merge.id}`,
      label: merge.label,
      color: merge.color,
      mergeId: merge.id,
      rawTag
    }
  }
  const colors = settings.tagColors || {}
  return {
    key: rawTag,
    label: rawTag,
    color: colors[rawTag] || '',
    rawTag
  }
}

/** Raw category to write when toggling a UI tag identity onto an event. */
export function rawTagForEventToggle(
  uiKey: string,
  event: CalendarEvent,
  settings: CaldavSettings
): string | null {
  const accountId = accountIdForCalendarUrl(event.calendarUrl, settings.accounts || [])
  if (uiKey.startsWith('merge:')) {
    const mergeId = uiKey.slice('merge:'.length)
    const merge = (settings.tagMerges || []).find((m) => m.id === mergeId)
    if (!merge || !accountId) return null
    const member = merge.members.find((m) => m.accountId === accountId)
    return member?.rawTag || null
  }
  return uiKey
}
