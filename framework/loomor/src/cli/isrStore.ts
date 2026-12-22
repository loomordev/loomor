// isrStore.js — the STORAGE half of the ISR contract.
//
// The renderer is unchanged: an ISR page is still `renderRouteHTML` over the
// project model. What this file owns is the only thing that makes ISR different
// from plain SSR — where a rendered page is kept, for how long, and how a
// concurrent read/write stays whole:
//
//   <cacheDir>/<sha256(key)>.json   one file per cached response
//
// The entry carries its own key, route, `createdAt` and `ttl`, so a stale file
// from an older deployment can be validated instead of trusted. Writes go to a
// temp file in the SAME directory and are renamed into place: a reader either
// sees the old complete file or the new complete file, never a half one.
//
// The key is the concrete path plus the NORMALIZED query (sorted), because an
// island's URL seeds make `?q=a` and `?q=b` different pages —
// caching by path alone would serve one page's props to another. `/p?b=2&a=1`
// and `/p?a=1&b=2` are the same query and share an entry.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** One cached page as it lives on disk. */
export interface IsrEntry {
  key: string
  route: string
  html: string
  /** Epoch ms. */
  createdAt: number
  /** Seconds; the page's own `<body data-loomor-ttl>` at render time. */
  ttl: number
  /**
   * The layout-applied page SOURCE this HTML was rendered from, as a short hash
   * (`serve`'s `sourceStampOf`). Absent on an entry an older build wrote — a cache
   * cannot be trusted across a rebuild, so the caller treats a missing stamp as a miss.
   *
   * The store itself never compares stamps: it stores whatever the caller hands it, and
   * the caller is the one that knows what "the same page" means.
   */
  source?: string
}

/**
 * The cache key for one concrete request: path + sorted query.
 *
 * @param pathname - Concrete URL path (`/products/mobile`, not `/products/:id`)
 * @param searchParams - The request's URLSearchParams
 * @returns A stable key string
 */
export function isrKey(pathname: string, searchParams: URLSearchParams): string {
  const params = [...searchParams.entries()]
    .sort(([nameA, valueA], [nameB, valueB]) => nameA.localeCompare(nameB) || valueA.localeCompare(valueB))
  const query = params.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&')
  return query ? `${pathname}?${query}` : pathname
}

/** Filesystem-backed ISR storage. @private fields are not part of the contract. */
export class IsrStore {
  dir: string

  constructor({ dir }: any) {
    this.dir = resolve(dir)
  }

  /** The file an entry lives in; hashed so a path can never escape `dir`. @private */
  fileFor(key: string): string {
    return join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`)
  }

  /**
   * Read one entry, or null when it is missing, unreadable, or does not describe
   * the key asked for (a stale file from another key is never served).
   */
  read(key: string): IsrEntry | null {
    try {
      const parsed = JSON.parse(readFileSync(this.fileFor(key), 'utf8'))
      if (!parsed || typeof parsed !== 'object') return null
      if (parsed.key !== key) return null
      if (typeof parsed.html !== 'string') return null
      if (typeof parsed.createdAt !== 'number' || typeof parsed.ttl !== 'number') return null
      if (typeof parsed.route !== 'string') return null
      return parsed
    } catch {
      return null
    }
  }

  /** Write one entry atomically (temp file in the same dir + rename). */
  write(entry: IsrEntry): void {
    mkdirSync(this.dir, { recursive: true })
    const file = this.fileFor(entry.key)
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    writeFileSync(tmp, JSON.stringify(entry))
    renameSync(tmp, file)
  }

  /** Drop one entry (used by `X-Loomor-Revalidate` and tests). */
  invalidate(key: string): void {
    rmSync(this.fileFor(key), { force: true })
  }

  /**
   * Drop every entry for one path — the bare path and every query variant.
   *
   * A publish or unpublish changes a page the server's data no longer holds, and
   * `serve` cannot see that change: an app's backend calls this (with the same
   * cache directory `serve` uses) so the next request renders instead of serving
   * the old bytes until the TTL ends. Returns how many entries were removed.
   */
  invalidatePath(pathname: string): number {
    const prefix = `${pathname}?`
    let removed = 0
    let names: string[] = []
    try { names = readdirSync(this.dir).filter((name) => name.endsWith('.json')) } catch { return 0 }
    for (const name of names) {
      const file = join(this.dir, name)
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (!parsed || typeof parsed.key !== 'string') continue
        if (parsed.key !== pathname && !parsed.key.startsWith(prefix)) continue
        rmSync(file, { force: true })
        removed += 1
      } catch { /* unreadable entry: leave it for a later write */ }
    }
    return removed
  }

  /** Seconds since the entry was rendered (never negative). */
  age(entry: IsrEntry, now = Date.now()): number {
    return Math.max(0, Math.floor((now - entry.createdAt) / 1000))
  }

  /** Whether the entry is still inside its TTL. */
  fresh(entry: IsrEntry, now = Date.now()): boolean {
    return now - entry.createdAt < entry.ttl * 1000
  }
}
