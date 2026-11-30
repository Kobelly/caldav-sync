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

/** Display identity for a raw category on an event. */
export function resolveTagDisplay(
  rawTag: string,
  event: CalendarEvent,
  settings: CaldavSettings
): { key: string; label: string; color: string; mergeId?: string; rawTag: string } {
  const accountId = accountIdForCalendarUrl(event.calendarUrl, settings.accounts || [])
  const merges = settings.tagMerges || []
  if (accountId) {
    const merge = buildMergeLookup(merges).get(mergeKey(accountId, rawTag))
    if (merge) {
      return {
        key: `merge:${merge.id}`,
        label: merge.label,
        color: merge.color,
        mergeId: merge.id,
        rawTag
      }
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
