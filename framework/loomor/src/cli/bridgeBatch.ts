// bridgeBatch.ts — the OWNER's half of a multi-home transaction (the commit guarantee, extended to the OWNER).
//
// A multi-home `commit()` is atomic in the client's store by construction. Atomicity on
// the OWNER is a different fact: N requests can each be accepted or refused on their own,
// so N of them can never add up to a transaction (a field project measured exactly that —
// `200`/`400`/`200` and two homes stayed changed). The client therefore sends ONE request
// to the collection route (`cli/dev-server.ts :: BRIDGES_BATCH`), and this module is the
// framing an app's backend mounts to answer it:
//
//   1. every write is checked BEFORE any is applied;
//   2. a refusal applies NOTHING and carries the owner's CURRENT record per namespace —
//      the rollback the page adopts (`runtime/Bridge.ts :: flushCommitWrites`);
//   3. storage is the app's: `read` and `apply` are callbacks, because the record belongs
//      to its backend. A bridge makes no decisions, and neither does this
//      module — `validate` is where the app reuses its own single-write rules.
//
// Mount it in five lines (an Express app is the shape here; the answer is plain data):
//
//   const handle = createBridgeBatch({
//     read: (namespace) => store.get(namespace),
//     validate: (entry) => mySingleWriteRules(entry.namespace, entry.data),  // reason | null
//     apply: (entries) => store.transaction(entries),                        // all or nothing
//   })
//   app.post('/api/bridges', (req, res) => {
//     const answer = handle(req.body)
//     res.status(answer.status).json(answer.body)
//   })

/** One home's half of a transaction — the request's `writes` element. */
export interface BridgeBatchWrite {
  /** The record's address (the bridge's `persist.namespace`). */
  namespace: string
  /** The whole record, exactly what a single-namespace POST would carry. */
  data: Record<string, unknown>
  timestamp?: number
  version?: string
}

/** What the owner supplies: its storage and its own single-write rules. */
export interface BridgeBatchOwner {
  /** The owner's CURRENT record for one namespace (`null`/`undefined` when it has none). */
  read(namespace: string): unknown
  /**
   * The app's own rules for ONE write — the same function its per-namespace route uses.
   * Returning a reason refuses the WHOLE transaction (nothing is applied); `null` accepts.
   */
  validate?(entry: BridgeBatchWrite): string | null
  /**
   * Persist EVERY entry, in the owner's own transaction. Throwing refuses the whole
   * transaction: the answer names the message and carries the current records.
   */
  apply(entries: BridgeBatchWrite[]): void
}

/** What a mounted handler answers — a status and a JSON body, framework-agnostic. */
export interface BridgeBatchAnswer {
  status: number
  body: {
    ok: boolean
    code?: string
    error?: string
    /** Namespace → the owner's record at refusal time (the client's rollback). */
    records?: Record<string, unknown>
  }
}

/**
 * Build the handler for `POST /api/bridges`.
 *
 * @param {BridgeBatchOwner} owner - The app's storage and its own write rules
 * @returns {(body: unknown) => BridgeBatchAnswer} The handler a backend mounts
 * @public
 */
export function createBridgeBatch({ read, validate, apply }: BridgeBatchOwner) {
  /** The owner's current record per namespace — the rollback of a refused batch. @private */
  const currentRecords = (writes: BridgeBatchWrite[]): Record<string, unknown> => {
    const held: Record<string, unknown> = {}
    for (const write of writes) {
      if (write.namespace in held) continue
      const record = read(write.namespace)
      held[write.namespace] = record === undefined ? null : record
    }
    return held
  }

  return function handleBridgeBatch(body: unknown): BridgeBatchAnswer {
    const writes = (body as any)?.writes
    if (!Array.isArray(writes) || writes.length === 0) {
      return {
        status: 400,
        body: {
          ok: false,
          code: 'E_BRIDGE_WRITE_SCHEMA',
          error: 'a transaction needs a non-empty `writes` array of { namespace, data, timestamp, version }',
        },
      }
    }

    const entries: BridgeBatchWrite[] = []
    for (const raw of writes) {
      const namespace = typeof (raw as any)?.namespace === 'string' ? (raw as any).namespace.trim() : ''
      if (!namespace) {
        return {
          status: 400,
          body: { ok: false, code: 'E_BRIDGE_WRITE_SCHEMA', error: 'every write needs a `namespace`' },
        }
      }
      const data = (raw as any)?.data
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'E_BRIDGE_WRITE_SCHEMA',
            error: `the record for '${namespace}' must be a plain object, not ${Array.isArray(data) ? 'an array' : typeof data}`,
          },
        }
      }
      entries.push({
        namespace,
        data,
        timestamp: typeof (raw as any)?.timestamp === 'number' ? (raw as any).timestamp : undefined,
        version: typeof (raw as any)?.version === 'string' ? (raw as any).version : undefined,
      })
    }

    // Two records for ONE address in one transaction is an ambiguity, not a merge: the
    // second write would silently win, and "all-or-nothing" would hide the choice.
    const seen = new Set<string>()
    for (const entry of entries) {
      if (seen.has(entry.namespace)) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'E_BRIDGE_WRITE_SCHEMA',
            error: `namespace '${entry.namespace}' appears twice in one transaction`,
            records: currentRecords(entries),
          },
        }
      }
      seen.add(entry.namespace)
    }

    // Every rule, then every write: this order IS the guarantee.
    if (validate) {
      for (const entry of entries) {
        const reason = validate(entry)
        if (reason) {
          return {
            status: 400,
            body: { ok: false, code: 'E_BRIDGE_WRITE_SCHEMA', error: reason, records: currentRecords(entries) },
          }
        }
      }
    }

    try {
      apply(entries)
    } catch (error: any) {
      return {
        status: 500,
        body: {
          ok: false,
          code: 'E_BRIDGE_WRITE_APPLY',
          error: error?.message || 'the owner could not apply the transaction',
          records: currentRecords(entries),
        },
      }
    }
    return { status: 200, body: { ok: true } }
  }
}