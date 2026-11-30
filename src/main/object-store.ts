import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

export interface StoredCalendarObject {
  href: string
  etag?: string
  data: string
  calendarUrl: string
}

export interface CalendarSyncMeta {
  calendarUrl: string
  ctag?: string
  syncToken?: string
  lastSyncAt: number
  /** ISO range last covered by a windowed (non sync-token) fetch */
  coveredStart?: string
  coveredEnd?: string
}

interface ObjectStoreFile {
  version: 1
  fingerprint: string
  objects: Record<string, StoredCalendarObject>
  calendars: Record<string, CalendarSyncMeta>
}

const STORE_FILE = 'calendar-objects.json'

let memory: ObjectStoreFile | null = null
let writeTimer: ReturnType<typeof setTimeout> | null = null

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

function emptyStore(fingerprint = ''): ObjectStoreFile {
  return { version: 1, fingerprint, objects: {}, calendars: {} }
}

function loadStore(): ObjectStoreFile {
  if (memory) return memory
  try {
    const path = storePath()
    if (!existsSync(path)) {
      memory = emptyStore()
      return memory
    }
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ObjectStoreFile
    if (!parsed || parsed.version !== 1 || typeof parsed.objects !== 'object') {
      memory = emptyStore()
      return memory
    }
    memory = {
      version: 1,
      fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : '',
      objects: parsed.objects || {},
      calendars: parsed.calendars || {}
    }
    return memory
  } catch {
    memory = emptyStore()
    return memory
  }
}

function schedulePersist(): void {
  if (writeTimer) clearTimeout(writeTimer)
  writeTimer = setTimeout(() => {
    writeTimer = null
    persistNow()
  }, 50)
}

export function persistObjectStoreNow(): void {
  if (writeTimer) {
    clearTimeout(writeTimer)
    writeTimer = null
  }
  persistNow()
}

function persistNow(): void {
  if (!memory) return
  const path = storePath()
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(memory), 'utf8')
  renameSync(tmp, path)
}

/** Update fingerprint only — does not wipe objects (use clear/remove for that). */
export function setObjectStoreFingerprint(fingerprint: string): void {
  const store = loadStore()
  if (store.fingerprint === fingerprint) return
  store.fingerprint = fingerprint
  schedulePersist()
}

/**
 * If fingerprint changes, wipe the store (legacy single-account behavior).
 * Prefer setObjectStoreFingerprint + selective removes for multi-account.
 */
export function ensureObjectStoreFingerprint(fingerprint: string): void {
  const store = loadStore()
  if (store.fingerprint === fingerprint) return
  store.fingerprint = fingerprint
  store.objects = {}
  store.calendars = {}
  schedulePersist()
}

export function listStoredObjects(calendarUrls?: string[]): StoredCalendarObject[] {
  const store = loadStore()
  const all = Object.values(store.objects)
  if (!calendarUrls || calendarUrls.length === 0) return all
  const set = new Set(calendarUrls)
  return all.filter((o) => set.has(o.calendarUrl))
}

export function getStoredObject(href: string): StoredCalendarObject | null {
  const store = loadStore()
  return store.objects[href] || null
}

function objectContentChanged(
  prev: StoredCalendarObject | undefined,
  next: StoredCalendarObject
): boolean {
  if (!prev) return true
  if ((prev.etag || '') !== (next.etag || '')) return true
  if (prev.calendarUrl !== next.calendarUrl) return true
  return prev.data !== next.data
}

export function upsertStoredObject(obj: StoredCalendarObject): boolean {
  const store = loadStore()
  const prev = store.objects[obj.href]
  if (!objectContentChanged(prev, obj)) return false
  store.objects[obj.href] = {
    href: obj.href,
    etag: obj.etag,
    data: obj.data,
    calendarUrl: obj.calendarUrl
  }
  schedulePersist()
  return true
}

/** Upsert objects; returns hrefs whose etag/data actually changed. */
export function upsertStoredObjects(objs: StoredCalendarObject[]): string[] {
  if (objs.length === 0) return []
  const store = loadStore()
  const changed: string[] = []
  for (const obj of objs) {
    const prev = store.objects[obj.href]
    if (!objectContentChanged(prev, obj)) continue
    store.objects[obj.href] = {
      href: obj.href,
      etag: obj.etag,
      data: obj.data,
      calendarUrl: obj.calendarUrl
    }
    changed.push(obj.href)
  }
  if (changed.length > 0) schedulePersist()
  return changed
}

export function removeStoredObject(href: string): void {
  const store = loadStore()
  if (store.objects[href]) {
    delete store.objects[href]
    schedulePersist()
  }
}

export function removeStoredObjects(hrefs: string[]): void {
  if (hrefs.length === 0) return
  const store = loadStore()
  let changed = false
  for (const href of hrefs) {
    if (store.objects[href]) {
      delete store.objects[href]
      changed = true
    }
  }
  if (changed) schedulePersist()
}

/** Drop objects + sync meta for specific calendars (account edit/remove). */
export function removeStoredObjectsByCalendarUrls(calendarUrls: string[]): void {
  if (calendarUrls.length === 0) return
  const store = loadStore()
  const set = new Set(calendarUrls)
  let changed = false
  for (const [href, obj] of Object.entries(store.objects)) {
    if (!set.has(obj.calendarUrl)) continue
    delete store.objects[href]
    changed = true
  }
  for (const url of calendarUrls) {
    if (store.calendars[url]) {
      delete store.calendars[url]
      changed = true
    }
  }
  if (changed) schedulePersist()
}

/** Replace all objects for one calendar URL (used by full/basic window sync). */
export function replaceCalendarObjects(
  calendarUrl: string,
  objs: StoredCalendarObject[]
): void {
  const store = loadStore()
  for (const [href, obj] of Object.entries(store.objects)) {
    if (obj.calendarUrl === calendarUrl) delete store.objects[href]
  }
  for (const obj of objs) {
    store.objects[obj.href] = {
      href: obj.href,
      etag: obj.etag,
      data: obj.data,
      calendarUrl
    }
  }
  schedulePersist()
}

export function getCalendarSyncMeta(calendarUrl: string): CalendarSyncMeta | null {
  const store = loadStore()
  return store.calendars[calendarUrl] || null
}

export function setCalendarSyncMeta(meta: CalendarSyncMeta): void {
  const store = loadStore()
  store.calendars[meta.calendarUrl] = { ...meta }
  schedulePersist()
}

export function markCalendarsStale(calendarUrls?: string[]): void {
  const store = loadStore()
  const urls =
    calendarUrls && calendarUrls.length > 0
      ? calendarUrls
      : Object.keys(store.calendars)
  for (const url of urls) {
    const prev = store.calendars[url]
    store.calendars[url] = {
      calendarUrl: url,
      syncToken: prev?.syncToken,
      // Drop ctag so next sync treats collection as dirty
      lastSyncAt: prev?.lastSyncAt || 0,
      coveredStart: prev?.coveredStart,
      coveredEnd: prev?.coveredEnd
    }
  }
  schedulePersist()
}

export function clearObjectStore(): void {
  memory = emptyStore(memory?.fingerprint || '')
  persistNow()
}

export function objectStoreHasData(): boolean {
  return Object.keys(loadStore().objects).length > 0
}

export function deleteObjectStoreFile(): void {
  memory = null
  try {
    const path = storePath()
    if (existsSync(path)) unlinkSync(path)
  } catch {
    // ignore
  }
}
