// bridgeEvents — the SERVER half of "a record changed".
//
// The runtime already tells a page when its OWN write landed, and tells the app's
// other tabs through a BroadcastChannel (runtime/bridgeTransport.ts). Neither
// reaches a page whose record was changed by somebody else: another user, another
// device, a feature service, a backend job. A browser cannot be told by a
// BroadcastChannel it does not share, so the news has to come from the writer's
// side of the wire — this hub.
//
// The stream carries IDENTITY ONLY (`namespace`, `timestamp`, `version`). A page
// that hears it re-reads the record with its own credentials through its own
// transport, so the stream is not a second, less-guarded read path: no record
// crosses it, and no per-user data can leak through it. It is also the SAME shape
// the tab-to-tab channel carries, which is why one receive path in the client
// serves both.
//
// Who publishes: the framework's model (`cli/projectModel.ts`) on every accepted
// write — the bridge endpoint AND any feature service that persists through it —
// and, through the exported helper, an app's own server that owns its records
// (`loomor/server/bridgeEvents`).
//
// One hub per PROCESS, which is where the deployment story starts: a second replica
// holds a second set of subscriptions, so a write on replica A never reaches a page
// connected to B. `relay` is that seam (see `createBusRelay`): the hub publishes what
// it announced to the deployment's own pub/sub, listens for what the other instances
// announced, and drops the echo of its own instance. The framework installs no broker
// dependency — the app passes the client it already has.

import { BRIDGE_EVENTS_PATH, BRIDGE_RECORD_EVENT, type BridgeSyncAnnouncement } from '../runtime/bridgeTransport.js'

/** The path a page subscribes to; also the client transport's default. */
export { BRIDGE_EVENTS_PATH, BRIDGE_RECORD_EVENT }

/** What a subscriber receives: identity, never the record. */
export type BridgeRecordAnnouncement = Pick<BridgeSyncAnnouncement, 'namespace' | 'timestamp' | 'version'>

export interface BridgeEventHubOptions {
  /** Override the URL (a deployment that mounts the stream elsewhere). */
  path?: string
  /** Comment frame interval, so a proxy does not close an idle stream. Default 25000. */
  heartbeatMs?: number
  /** Extra response headers (CORS for a cross-origin backend, `x-accel-buffering`, …). */
  headers?: Record<string, string>
  /**
   * The fan-out seam (multi-instance deployments). A hub is process-local: with two
   * replicas behind a load balancer, a write on replica A reaches the pages connected
   * to A and nobody else. Give every replica the same relay (Redis pub/sub, NATS,
   * Postgres LISTEN/NOTIFY …) and a frame published on one is re-announced by all.
   */
  relay?: BridgeEventRelay
  /**
   * This process's name on the relay, so a hub drops the echo of its own publish.
   * Default: a random id, unique per process. Set it explicitly when one process
   * creates more than one hub (a test, or a server that fans out per front).
   */
  instanceId?: string
}

/**
 * What travels between instances: the same announcement, plus which instance published
 * it. Still identity only — a relay never carries a record either, or a fan-out would
 * become a second, less-guarded way to read one.
 */
export interface RelayedBridgeRecord extends BridgeRecordAnnouncement {
  /** The instance that first announced it; a hub drops its own echo. */
  origin?: string
}

/**
 * The two calls a fan-out needs, in whichever transport the deployment already owns.
 *
 * Both are called by the hub and never by app code: `publish` once per announcement,
 * `subscribe` once when the hub is created (and its release on `close()`). A relay is
 * best-effort by contract — a broker that is down must not break the write that
 * published, nor the frames this instance still delivers locally.
 */
export interface BridgeEventRelay {
  /** Hand one announcement to the other instances. Never throws into a write path. */
  publish(message: RelayedBridgeRecord): void
  /** Call `onMessage` for announcements another instance published. Returns a release. */
  subscribe(onMessage: (message: RelayedBridgeRecord) => void): () => void
}

/** The channel a bus relay publishes on, unless the deployment names another. */
export const BRIDGE_EVENTS_CHANNEL = 'loomor:bridge-records'

/**
 * A pub/sub transport, as an app's own client already speaks it: Redis
 * (`publish`/`subscribe`), NATS, an MQTT topic, a Postgres `NOTIFY` channel. Two
 * methods and no framework types, so wiring one is a few lines and no dependency is
 * installed by the framework.
 *
 * `subscribe` is called ONCE, when the hub is created. A client that can only
 * subscribe asynchronously may do so and return its unsubscribe when it is ready; a
 * message that arrives before then is simply not fanned out yet. A Redis client in
 * subscribe mode cannot also run commands, so a deployment publishes on a second
 * connection (`client.duplicate()`) — the hub never assumes one socket for both.
 */
export interface BridgeEventBus {
  /** Send one message to every instance listening on `channel`. */
  publish(channel: string, message: string): unknown
  /** Call `onMessage` for messages on `channel`; return the unsubscribe (if it has one). */
  subscribe(channel: string, onMessage: (message: string) => void): (() => void) | void
}

/**
 * A relay over any pub/sub bus: JSON on one channel, nothing else claimed.
 *
 * What it does NOT do is dedupe, retry or persist. A message that cannot be parsed or
 * that is not an announcement is dropped (a shared channel carries other traffic in
 * other deployments); a broker that refuses a publish costs the other instances their
 * freshness and nothing else. Delivery is what the transport offers, which for Redis
 * pub/sub is at-most-once — the same guarantee the in-process hub makes, and the
 * reason a late page reads its record on load instead of trusting the stream.
 *
 * @param bus - The deployment's own pub/sub client
 * @param options - `channel` defaults to `BRIDGE_EVENTS_CHANNEL`
 */
export function createBusRelay(bus: BridgeEventBus, options: { channel?: string } = {}): BridgeEventRelay {
  const channel = options.channel || BRIDGE_EVENTS_CHANNEL
  return {
    publish(message) {
      if (!message || typeof message.namespace !== 'string' || !message.namespace) return
      try {
        bus.publish(channel, JSON.stringify(message))
      } catch {
        // A broker that is down never breaks the write that got here: this instance's
        // own subscribers were told before the relay was asked.
      }
    },

    subscribe(onMessage) {
      let release: (() => void) | void
      try {
        release = bus.subscribe(channel, (raw) => {
          let parsed: any
          try {
            parsed = JSON.parse(String(raw))
          } catch {
            return // somebody else's message on a shared channel
          }
          if (!parsed || typeof parsed.namespace !== 'string' || !parsed.namespace) return
          onMessage({
            namespace: parsed.namespace,
            ...(typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp) ? { timestamp: parsed.timestamp } : {}),
            ...(typeof parsed.version === 'string' && parsed.version ? { version: parsed.version } : {}),
            // A publisher that names no origin is treated as a different instance: the
            // worst a duplicate costs is one extra read, a dropped frame costs staleness.
            origin: typeof parsed.origin === 'string' ? parsed.origin : '',
          })
        })
      } catch {
        return () => {}
      }
      return typeof release === 'function' ? release : () => {}
    },
  }
}

/**
 * This process's name on the relay: unique enough that two instances never mistake each
 * other's frames for their own echo. @private
 */
function defaultInstanceId(): string {
  return `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

export interface BridgeEventHub {
  /** The URL this hub answers; a server routes `pathname === hub.path` here. */
  path: string
  /** This process's name on the relay (see `instanceId`); useful in a log line. */
  instanceId: string
  /**
   * Take one request as a stream subscription. `false` means "not mine" (the
   * caller keeps routing): only a `GET` is a subscription.
   */
  handle(req: any, res: any): boolean
  /**
   * Announce a changed record to every subscriber.
   * @returns true when a subscriber was told here, OR the relay took it — a hub that
   * had no local page but handed the frame to the other instances did its job.
   */
  publish(record: BridgeRecordAnnouncement | Record<string, any> | null | undefined): boolean
  /**
   * Write ONE named frame on this stream, for a subscriber that listens by name.
   *
   * The record channel carries record news; this is how a SECOND kind of news uses
   * the same connection instead of opening one. `dev`'s live reload is its only
   * caller: the page already holds this stream for its bridges, and a browser allows
   * six connections per origin — a per-purpose stream per page halved how many tabs a
   * developer can keep open (two pages of a three-bridge app held all six, and the
   * next request queued forever behind them, with no error on either side).
   *
   * @param event - The SSE event name (`reload`, `reload-error`)
   * @param payload - JSON-serialised as the frame's `data`
   * @returns true when at least one subscriber was written to
   */
  emit(event: string, payload: unknown): boolean
  /** Live subscriptions — what a test (or a metrics endpoint) asks. */
  clientCount(): number
  /** End every subscription and stop the heartbeat. */
  close(): void
}

/**
 * Read `dev.bridgeEvents` / `serve.bridgeEvents` — the ONE declaration both servers
 * mount the fan-out from, so a development deployment with more than one process
 * behaves like production.
 *
 * Declared and wrong is FATAL at boot, in both commands: streaming to one instance's
 * pages while the deployment looks healthy is exactly the failure the key exists to
 * prevent, and a server that started is a server nobody re-checks. Undeclared is no
 * relay — one process, the default.
 *
 * @param config - The loaded `loomor.config`
 * @param command - Which server is booting; names the key and the error
 * @returns Options for `createBridgeEventHub` (`{}` when nothing is declared)
 */
export function bridgeEventOptions(config: any, command: 'dev' | 'serve'): BridgeEventHubOptions {
  const declared = config?.[command]?.bridgeEvents
  if (declared === undefined || declared === null) return {}
  if (typeof declared !== 'object' || Array.isArray(declared)) {
    throw new Error(`${command}.bridgeEvents must be an object — { relay, instanceId }`)
  }
  const { relay, instanceId } = declared
  if (relay !== undefined && (!relay || typeof relay.publish !== 'function' || typeof relay.subscribe !== 'function')) {
    throw new Error(
      `${command}.bridgeEvents.relay must have publish(message) and subscribe(onMessage) — ` +
      '`createBusRelay(bus)` (loomor/server/bridgeEvents) builds one over any pub/sub client',
    )
  }
  if (instanceId !== undefined && (typeof instanceId !== 'string' || instanceId.trim() === '')) {
    throw new Error(`${command}.bridgeEvents.instanceId must be a non-empty string — it is how this process is named on the relay`)
  }
  return { relay, instanceId: typeof instanceId === 'string' ? instanceId.trim() : undefined }
}

/**
 * Create the record-events hub for one server.
 *
 * One hub per process: subscriptions are connection state, not record state, and
 * nothing is replayed. A client that connects late starts from the moment it
 * connected — a page load reads the record anyway, which is the same guarantee the
 * ISR cache and the initial-state ladder rely on.
 */
export function createBridgeEventHub(options: BridgeEventHubOptions = {}): BridgeEventHub {
  const path = options.path || BRIDGE_EVENTS_PATH
  const heartbeatMs = Number.isFinite(options.heartbeatMs) ? Number(options.heartbeatMs) : 25000
  const extraHeaders = options.headers || {}
  const instanceId = options.instanceId || defaultInstanceId()

  const clients = new Set<any>()
  let heartbeat: any = null

  /** One wire frame per announcement; `\n\n` ends an SSE event. @private */
  const frame = (announcement: BridgeRecordAnnouncement): string =>
    `event: ${BRIDGE_RECORD_EVENT}\ndata: ${JSON.stringify(announcement)}\n\n`

  /** Write to one subscriber; a socket that cannot take it is gone. @private */
  const send = (res: any, chunk: string): boolean => {
    try {
      res.write(chunk)
      return true
    } catch {
      clients.delete(res)
      return false
    }
  }

  /**
   * One announcement to every subscriber of THIS process. @returns true when somebody
   * was told (a frame that reached no page but reached the relay still succeeded).
   * @private
   */
  const deliver = (announcement: BridgeRecordAnnouncement): boolean => {
    const chunk = frame(announcement)
    let told = false
    for (const res of [...clients]) {
      if (send(res, chunk)) told = true
      else clients.delete(res)
    }
    return told
  }

  /**
   * What a record may say: a namespace, and the write envelope's timestamp/version
   * when it has them. Anything else — a whole record, most of all — is never carried.
   * @private
   */
  const announceable = (record: any): BridgeRecordAnnouncement | null => {
    const namespace = record && typeof record.namespace === 'string' ? record.namespace.trim() : ''
    if (!namespace) return null
    const announcement: BridgeRecordAnnouncement = { namespace }
    if (typeof record.timestamp === 'number' && Number.isFinite(record.timestamp)) announcement.timestamp = record.timestamp
    if (typeof record.version === 'string' && record.version) announcement.version = record.version
    return announcement
  }

  /** @private */
  const stopHeartbeat = (): void => {
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = null
  }

  /** @private */
  const startHeartbeat = (): void => {
    if (heartbeat || heartbeatMs <= 0) return
    heartbeat = setInterval(() => {
      for (const res of [...clients]) if (!send(res, ': ping\n\n')) clients.delete(res)
    }, heartbeatMs)
    // A comment frame is not a reason for a process to stay alive (tests, CLI).
    ;(heartbeat as any).unref?.()
  }

  /**
   * The fan-out, if this deployment has one (see `BridgeEventHubOptions.relay`).
   *
   * Subscribed once here, not per publish: a broker connection is process state, and
   * `close()` — the same place the subscriptions end — releases it.
   * @private
   */
  const relay = options.relay || null
  let releaseRelay: (() => void) | null = null
  if (relay) {
    try {
      releaseRelay = relay.subscribe((message: RelayedBridgeRecord) => {
        // This instance's own publish, echoed back by the broker: those pages were told
        // before the relay was asked. (`subscribe` is given an explicit `origin` by the
        // hub, so a duplicate here is a broker that rewrote the payload, not a race.)
        if (message && message.origin === instanceId) return
        const announcement = announceable(message)
        if (announcement) deliver(announcement)
      })
    } catch {
      // A broker that cannot be subscribed to leaves ONE process streaming, which is
      // exactly the behaviour of a deployment without a relay. Never fatal at boot.
      releaseRelay = null
    }
  }

  return {
    path,
    instanceId,

    handle(req: any, res: any) {
      if (req?.method !== 'GET') return false
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        // A stream must never be stored or transformed: a buffering proxy turns
        // "live" into "arrives in one lump when the connection ends".
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...extraHeaders,
      })
      res.write(': connected\n\n')
      // 5s retry: an EventSource that lost a flaky connection comes back quickly,
      // and a server that is down is still only asked every five seconds.
      res.write('retry: 5000\n\n')
      clients.add(res)
      startHeartbeat()
      const done = () => {
        clients.delete(res)
        if (clients.size === 0) stopHeartbeat()
      }
      req.on?.('close', done)
      req.on?.('aborted', done)
      res.on?.('close', done)
      return true
    },

    publish(record: any) {
      const announcement = announceable(record)
      if (!announcement) return false // not an announcement; never throw into a write path
      const told = deliver(announcement)
      // The other instances hold their own subscriptions: the frame goes no further
      // than identity, and a relay that refuses it costs them their freshness only.
      if (relay) {
        try {
          relay.publish({ ...announcement, origin: instanceId })
        } catch {
          // A relay is an optimisation across replicas, never a reason a write fails.
        }
      }
      return told || Boolean(relay)
    },

    emit(event: string, payload: unknown) {
      const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
      let told = false
      for (const res of [...clients]) {
        if (send(res, chunk)) told = true
        else clients.delete(res)
      }
      return told
    },

    clientCount() {
      return clients.size
    },

    close() {
      stopHeartbeat()
      for (const res of [...clients]) {
        try {
          res.end()
        } catch {
          // A socket already gone needs no goodbye.
        }
      }
      clients.clear()
      releaseRelay?.()
      releaseRelay = null
    },
  }
}
