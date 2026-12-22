// projectionKeys.ts — ONE answer to "what does this home's projection READ?", for both
// halves that have to ask it.
//
// A projection is the home's own declaration of what a record MEANS, and its
// answer is a map of the record: the documented idiom returns the whole record
// (`({ ...record, count })`). So the answer's KEY LIST says nothing — the question is which
// keys the projection USED, because:
//
//   • the BROWSER's write frame must CARRY them (they are the writer's record, and a key the
//     projection read is one the owner re-runs the projection over), and must WITHHOLD the
//     keys the projection computed from the rest of the record — an owner applying 01 §6
//     refuses a derived key (runtime/Bridge.ts :: _authoredRecord);
//   • the SERVE BOUNDARY must refuse a frame that OMITS one (`E_BRIDGE_WRITE_READ_KEY`,
//     cli/projectModel.ts) — the same rule from the other end, and the reason both live here:
//     two implementations of "which keys does the projection read" is the drift this file
//     exists to prevent. The cost is one pure projection call per key per write, on both sides.
//
// The question is behaviour, not a diff: run the projection once more with ONE key replaced by
// a stand-in of its own kind and compare its answer FOR THAT KEY with the answer the real
// record got. An answer that moves means the key's own value is an input; an answer that stays
// the same means the projection computed it from the rest of the record (`count` from `items`,
// `cost` from `methods`). A value comparison alone cannot answer this: a projection that stamps
// each line with its own identity CHANGES the value it was handed, which is the
// cart's frame losing every line (09 row 203).

/**
 * Did a projection compute a DIFFERENT value for a key than the record held?
 *
 * `Object.is` first (identical values, including the same object reference — the passthrough
 * half of `({ ...record, count })` is literally the same array). A structured value that is
 * not the same reference is compared by its serialized form, because a projection is PURE and
 * idempotent: an equal-but-rebuilt value is a value the projection did not
 * change, and treating it as derived would strip a key the writer authored. A value that
 * cannot be serialized is treated as changed — loudly wrong beats silently dropping a field.
 * @private
 */
export function projectionValueDiffers(next: unknown, before: unknown): boolean {
  if (Object.is(next, before)) return false
  const nextType = typeof next
  if (nextType !== 'object' || next === null) return true
  if (typeof before !== 'object' || before === null) return true
  try {
    return JSON.stringify(next) !== JSON.stringify(before)
  } catch {
    return true
  }
}

/**
 * A stand-in for ONE key's value, of the SAME kind the record carried.
 *
 * The kind matters: a projection that guards by type (`Array.isArray(record.items) ? ... : []`)
 * must see something it is written to handle, or the probe answers a question the projection
 * was never asked. The CONTENT is what changes — an array of the same length whose members are
 * markers, a string that is not the one in state, another number, the other boolean — so an
 * answer that comes back the same can only mean the projection did not read that key. The
 * earlier object sentinel is why this is stated as a rule: it made a type-guarded, rebuilding
 * projection answer `[]`, so a page that had merely ADOPTED the server's stamped lines read
 * `items` as computed and lost it from every later frame (the cart, 2026-11-24).
 * @private
 */
export function probeValue(value: unknown, key: string): unknown {
  const marker = { __loomorProbe: key }
  if (Array.isArray(value)) return value.length > 0 ? value.map(() => ({ ...marker })) : [marker]
  const type = typeof value
  if (type === 'number') return -987654321.5
  if (type === 'string') return `__loomorProbe__${key}`
  if (type === 'boolean') return !value
  return marker
}

/**
 * Did the projection's answer for `key` come from the value the WRITER put there?
 *
 * `record` is the basis the projection is re-run over — normally the record it was handed; a
 * caller that is asking about a key the record LACKED supplies the home's declared default for
 * it (a projection that derives from the declared default still read the key).
 *
 * `true` — the key is the writer's (it travels, and must be present in a frame).
 * `false` — the projection computed it from the rest of the record (it is the projection's).
 * `null`  — the projection could not answer (it threw, or dropped the key from its answer):
 *           the caller keeps the verdict it had, because nothing new is decided on a guess.
 * @private
 */
export function projectionReadsKey(
  projection: (record: any) => any,
  key: string,
  record: Record<string, any>,
  answer: unknown,
): boolean | null {
  try {
    const probe = projection({ ...record, [key]: probeValue(record[key], key) })
    if (!probe || typeof probe !== 'object' || Array.isArray(probe)) return null
    if (!(key in probe)) return null
    return projectionValueDiffers((probe as any)[key], answer)
  } catch {
    return null
  }
}

/**
 * The keys a projection READS from one record — the set a write frame has to carry.
 *
 * Ask about both the projection's answer keys and the home's declared state keys. The latter
 * matter when a frame omitted a passthrough key: `{ ...record }` cannot put that missing key
 * in the answer, so iterating only answer keys would make the boundary miss the omission.
 * A declared key the record did not carry is probed with the home's DECLARED default as its
 * basis (`declared`), the same stand-in `_rememberProjectionKeys` uses for a key the projection
 * invented for a partial payload.
 *
 * An answer that is not an object has no answer keys to ask about; a projection that throws is
 * the caller's own error to report (the boundary has `E_BRIDGE_WRITE_PROJECTION` for it).
 * @private
 */
export function projectionReadKeys(
  projection: (record: any) => any,
  record: Record<string, any>,
  declared: Record<string, any> = {},
): Set<string> {
  const read = new Set<string>()
  const answer = projection(record)
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return read
  const keys = new Set([
    ...Object.keys(answer as Record<string, unknown>),
    ...Object.keys(declared),
  ])
  for (const key of keys) {
    const basis = key in record ? record : { ...record, [key]: declared[key] }
    if (projectionReadsKey(projection, key, basis, (answer as any)[key]) === true) read.add(key)
  }
  return read
}