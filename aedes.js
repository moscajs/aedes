import EventEmitter from 'node:events'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import Packet from 'aedes-packet'
import memory from 'aedes-persistence'
import mqemitter from 'mqemitter'
import Client from './lib/client.js'
import { $SYS_PREFIX, batch, noop, runSeries, armLongTimer, topicLevelCount, validateTopicName, cleanIncoming, willToPublish } from './lib/utils.js'
import { SESSION_NEVER_EXPIRES, RECEIVE_MAXIMUM_DEFAULT, ReasonCodes } from './lib/constants.js'
import pkg from './package.json' with { type: 'json' }

const defaultOptions = {
  concurrency: 100,
  heartbeatInterval: 60000, // 1 minute
  connectTimeout: 30000, // 30 secs
  drainTimeout: 60000, // 60 secs - protects against slow/frozen clients by default, set to 0 to disable
  decodeProtocol: null,
  preConnect: defaultPreConnect,
  authenticate: defaultAuthenticate,
  authorizePublish: defaultAuthorizePublish,
  authorizeSubscribe: defaultAuthorizeSubscribe,
  authorizeForward: defaultAuthorizeForward,
  published: defaultPublished,
  trustProxy: false,
  trustedProxies: [],
  queueLimit: 42,
  // Hard cap on concurrent inbound in-flight QoS 2 PUBLISH per client (packets
  // stored awaiting PUBREL). Bounds the per-client incoming persistence map so
  // half-open QoS 2 handshakes cannot grow it toward its 16-bit messageId
  // ceiling. Well above what a pipelining publisher reaches, because MQTT
  // 3.1.1 has no way to advertise the window to the client. 0 = unlimited.
  maxInflightInbound: 1000,
  // Distinct topic filters per client; filters past it get SUBACK 0x80 (v5: 0x97).
  // 0 = unlimited.
  maxSubscriptions: 0,
  maxClientsIdLength: 23,
  keepaliveLimit: 0,
  maxTopicLevels: 100,
  // MQTT 5.0: maximum Topic Alias value the broker accepts from a client.
  // 0 disables inbound topic aliases (the value advertised in CONNACK).
  topicAliasMaximum: 0,
  // MQTT 5.0: maximum size (bytes) of a packet the broker accepts. 0 = no
  // limit (and nothing advertised in CONNACK).
  maximumPacketSize: 0,
  // MQTT 5.0: maximum number of unacknowledged QoS 1/2 PUBLISH a client may
  // have in flight towards the broker. 0 = use maxInflightInbound (see constructor).
  receiveMaximum: 0,
  // MQTT 5.0: upper bound (seconds) on the Session Expiry Interval a client may
  // request. A larger requested value (including 0xFFFFFFFF "never") is clamped
  // to this. Bounds how long per-client session-expiry / will-delay timers and
  // their persisted state live, limiting single-source accumulation. 0 = no cap.
  sessionExpiryIntervalLimit: 0,
  // MQTT 5.0: cap on the number of pending session-expiry entries (and, applied
  // separately, delayed-will timers) the broker holds at once. Beyond it, a
  // newly disconnecting session is expired immediately and a new delayed will is
  // published immediately, bounding memory under identity-cycling abuse without
  // evicting already-pending entries. 0 = unlimited.
  pendingSessionsLimit: 0,
  // MQTT 5.0 Response Information (§3.2.2.3.15): the base string returned in
  // CONNACK when a client sets Request Response Information. Either a static
  // string or a `(client) => string | undefined` function. null = never sent.
  responseInformation: null
}
const version = pkg.version

// a negative, NaN or string value is not a usable bound: take the option's default
function nonNegativeIntOr (value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

// Hard ceiling for maxTopicLevels: the bundled mqemitter and aedes-persistence
// build qlobber with its default max_words of 100 and aedes cannot raise it, so
// a larger value would pass our guard yet still throw `too many words` in the
// matcher. Clamp to [1, MAX_TOPIC_LEVELS] to keep the option safe.
const MAX_TOPIC_LEVELS = 100

// Sentinel stored in `expiringSessions` for a never-expiring (0xFFFFFFFF)
// session: it has no real timer but must still occupy a slot against the
// pending-sessions cap. `clear()` is a no-op so close()/clearSessionExpiry can
// treat every entry uniformly.
const NO_EXPIRY_TIMER = { clear: noop }

export class Aedes extends EventEmitter {
  constructor (opts) {
    super()
    const that = this

    opts = Object.assign({}, defaultOptions, opts)
    this.opts = opts
    this.id = opts.id || randomUUID()
    // +1 when construct a new aedes-packet
    // internal track for last brokerCounter
    this.counter = 0
    this.queueLimit = opts.queueLimit
    this.maxInflightInbound = nonNegativeIntOr(opts.maxInflightInbound, defaultOptions.maxInflightInbound)
    this.maxSubscriptions = nonNegativeIntOr(opts.maxSubscriptions, defaultOptions.maxSubscriptions)
    this.connectTimeout = opts.connectTimeout
    this.keepaliveLimit = opts.keepaliveLimit
    this.maxClientsIdLength = opts.maxClientsIdLength
    // clamp to a safe [1, 100] range; see MAX_TOPIC_LEVELS
    this.maxTopicLevels = Math.min(Math.max(opts.maxTopicLevels, 1), MAX_TOPIC_LEVELS)
    this.topicAliasMaximum = opts.topicAliasMaximum
    this.maximumPacketSize = opts.maximumPacketSize
    // v5 clients are told, and held to, the tighter of receiveMaximum and maxInflightInbound (GHSA-5jvp-3p2v-5qgf)
    const requested = Math.min(nonNegativeIntOr(opts.receiveMaximum, 0), RECEIVE_MAXIMUM_DEFAULT)
    const cap = Math.min(this.maxInflightInbound, RECEIVE_MAXIMUM_DEFAULT)
    this.receiveMaximum = cap > 0 && (requested === 0 || requested > cap) ? cap : requested
    this.sessionExpiryIntervalLimit = opts.sessionExpiryIntervalLimit
    this.pendingSessionsLimit = opts.pendingSessionsLimit
    this.responseInformation = opts.responseInformation
    this.mq = opts.mq || mqemitter({
      concurrency: opts.concurrency,
      matchEmptyLevels: true // [MQTT-4.7.1-3]
    })
    this.handle = function handle (conn, req) {
      conn.setMaxListeners(opts.concurrency * 2)
      // create a new Client instance for a new connection
      // return, just to please standard
      return new Client(that, conn, req)
    }

    this.preConnect = opts.preConnect
    this.authenticate = opts.authenticate
    this.authorizePublish = opts.authorizePublish
    this.authorizeSubscribe = opts.authorizeSubscribe
    this.authorizeForward = opts.authorizeForward
    this.published = opts.published

    this.decodeProtocol = opts.decodeProtocol
    this.trustProxy = opts.trustProxy
    this.trustedProxies = opts.trustedProxies

    // GHSA-52qw-whmv-87c5: keyed by Client ID / broker id from the wire, so an
    // inherited name ('constructor', '__proto__', ...) must read back as absent
    this.clients = Object.create(null)
    this.brokers = Object.create(null)
    // clientId -> inbound QoS 2 window of a persistent session; see lib/inbound-window.js
    this._inboundWindows = new Map()
    // MQTT 5.0: pending session-expiry timers, keyed by clientId. A timer is
    // armed when a client with a finite, non-zero Session Expiry Interval
    // disconnects, and cleared if it reconnects before the timer fires.
    this.expiringSessions = new Map()
    // MQTT 5.0: pending Will Delay Interval timers, keyed by clientId. Armed
    // when a client with a will and a non-zero will delay disconnects, and
    // cleared if it reconnects before the will is published.
    this.delayedWills = new Map()
    // MQTT 5.0: clientIds whose session is mid-takeover (a new connection is
    // replacing an existing one). While an id is in flight, the *old* client's
    // close must not expire or wipe the session the new connection is resuming.
    this._takingOver = new Set()
    this.closed = true
  }

  async listen () {
    const opts = this.opts
    const that = this

    // metadata
    this.connectedClients = 0
    this.closed = false

    this.persistence = opts.persistence || memory()
    if (this.persistence.setup.constructor.name !== 'AsyncFunction') {
      throw new Error('persistence.setup() must be an async function')
    }
    await this.persistence.setup(this)

    const heartbeatTopic = $SYS_PREFIX + that.id + '/heartbeat'
    const birthTopic = $SYS_PREFIX + that.id + '/birth'

    this._heartbeatInterval = setInterval(heartbeat, opts.heartbeatInterval)

    const bufId = Buffer.from(that.id, 'utf8')

    // in a cluster env this is used to warn other broker instances
    // that this broker is alive
    that.publish({
      topic: birthTopic,
      payload: bufId
    }, noop)

    function heartbeat () {
      that.publish({
        topic: heartbeatTopic,
        payload: bufId
      }, noop)
    }

    async function _clearWills () {
      const pAuthorizePublish = promisify(that.authorizePublish).bind(that)
      const pPublish = promisify(that.publish).bind(that)
      const batchSize = 16 // default highWatermark for Writable in ObjectMode

      async function checkAndPublish (will) {
        const notPublish = that.brokers[will.brokerId] !== undefined && that.brokers[will.brokerId] + (3 * opts.heartbeatInterval) >= Date.now()
        if (notPublish) {
          return
        }
        // randomize this, so that multiple brokers
        // do not publish the same wills at the same time
        const client = that.clients[will.clientId] || null

        // failures are handled here: a rejection would hide those of the other wills in the
        // batch, and is unhandled if it comes while streamWill is still being read
        let error = null
        const authorized = await pAuthorizePublish(client, will).then(() => true, () => false)
        // a denied will, or one with an invalid topic, is retired unpublished and unreported,
        // as on live disconnect. Checked last, because authorizePublish may rewrite the topic
        if (authorized && !validateTopicName(will.topic, 'will', that.maxTopicLevels)) {
          try {
            await pPublish(willToPublish(will))
          } catch (err) {
            // failed because this broker is closing: another one can still send it
            if (that.closed) return
            error = err
          }
        }
        // retire even if publish fails, so the will is not re-failed every cycle
        try {
          await that.persistence.delWill({
            id: will.clientId,
            brokerId: will.brokerId
          })
        } catch (err) {
          error ??= err
        }
        if (error) that.emit('error', Object.assign(error, { clientId: will.clientId, brokerId: will.brokerId, topic: will.topic }))
      }

      // delete old brokers
      for (const broker in that.brokers) {
        if (that.brokers[broker] + (3 * opts.heartbeatInterval) < Date.now()) {
          delete that.brokers[broker]
        }
      }

      const wills = that.persistence.streamWill(that.brokers)
      for await (const promises of batch(wills, checkAndPublish, batchSize)) {
        await Promise.all(promises)
      }
    }

    this._clearWillInterval = setInterval(() => {
      _clearWills().catch(err => {
        that.emit('error', err)
      })
    }, opts.heartbeatInterval * 4)
    this.mq.on($SYS_PREFIX + '+/heartbeat', function storeBroker (packet, done) {
      that.brokers[packet.payload.toString()] = Date.now()
      done()
    })

    this.mq.on($SYS_PREFIX + '+/birth', function brokerBorn (packet, done) {
      const brokerId = packet.payload.toString()

      // its message counter starts again at 0: forget what is keyed by it
      if (brokerId !== that.id) {
        for (const clientId in that.clients) {
          const client = that.clients[clientId]
          delete client.duplicates[brokerId]
          client._lastGrant.brokerId = undefined
        }
      }

      done()
    })

    this.mq.on($SYS_PREFIX + '+/new/clients', function closeSameClients (packet, done) {
      const serverId = packet.topic.split('/')[1]
      const clientId = packet.payload.toString()

      if (serverId === that.id) {
        done()
        return
      }

      // The client now belongs to another broker: stop this broker's pending
      // expiry and will timers for it, even when its connection is already gone.
      that.clearSessionExpiry(clientId)
      const hadDelayedWill = that.delayedWills.has(clientId)
      that.clearDelayedWill(clientId)

      const finish = () => {
        if (!hadDelayedWill) {
          done()
          return
        }
        // Only remove the copy stored under this broker's id; a newer will may
        // already be stored by the peer that owns the client now.
        that.persistence.getWill({ id: clientId }).then(will => {
          if (will?.brokerId === that.id) {
            return that.persistence.delWill({ id: clientId, brokerId: that.id })
          }
        }).then(() => done(), err => {
          that.emit('error', err)
          done()
        })
      }

      const client = that.clients[clientId]
      if (!client) {
        finish()
        return
      }
      if (client.closed) {
        // remove the client from the list if it is already closed
        that.unregisterClient(client)
        finish()
        return
      }

      // Mark the id as in flight while the old connection closes so its finish
      // neither arms timers nor wipes the session the peer is resuming.
      that._takingOver.add(clientId)
      client.close(function () {
        that._takingOver.delete(clientId)
        finish()
      })
    })
  }

  get version () {
    return version
  }

  static async createBroker (opts) {
    const aedes = new Aedes(opts)
    await aedes.listen()
    return aedes
  }

  publish (packet, client, done) {
    if (typeof client === 'function') {
      done = client
      client = null
    }
    // reject deeply nested topics before they reach qlobber (via mqemitter and
    // the persistence trie), whose synchronous `too many words` throw would
    // otherwise crash the broker. The protocol handlers validate the wire paths
    // earlier; this also covers the will publish and direct programmatic use.
    // See lib/utils.js#topicLevelCount.
    if (topicLevelCount(packet.topic) > this.maxTopicLevels) {
      return (done || noop)(new Error('topic has too many levels'))
    }
    const p = new Packet(packet, this)
    // MQTT 5.0 Message Expiry Interval: record the absolute expiry so that a
    // message dropped into the offline queue can be discarded (or have its
    // remaining lifetime recomputed) when it is finally delivered. The
    // properties check is first so v3/v4 publishes (no `properties`) short-
    // circuit off the fast path without the extra field reads.
    if (p.properties?.messageExpiryInterval > 0 && p.messageExpiry === undefined) {
      p.messageExpiry = Date.now() + (p.properties.messageExpiryInterval * 1000)
    }
    const publishFuncs = p.qos > 0 ? publishFuncsQoS : publishFuncsSimple
    if (p.qos === 2 && done) {
      // 2nd arg: true once mq.emit ran, i.e. subscribers may have the message
      const callerDone = done
      done = function (err) {
        callerDone.call(this, err, this.deliveryStarted)
      }
    }

    runSeries(new PublishState(this, client, packet), publishFuncs, p, done)
  }

  subscribe (topic, func, done) {
    // see publish(): guard against qlobber's synchronous `too many words` throw
    if (topicLevelCount(topic) > this.maxTopicLevels) {
      return (done || noop)(new Error('topic has too many levels'))
    }
    this.mq.on(topic, func, done)
  }

  unsubscribe (topic, func, done) {
    if (topicLevelCount(topic) > this.maxTopicLevels) {
      return (done || noop)(new Error('topic has too many levels'))
    }
    this.mq.removeListener(topic, func, done)
  }

  registerClient (client) {
    const that = this
    if (this.clients[client.id]) {
      // [MQTT-3.1.4-2] An existing session with the same client id is taken
      // over; tell the old v5 connection with reason code 0x8E (Session taken
      // over) before closing it. Mark the id as in-flight so the old client's
      // close doesn't expire/wipe the session this connection is resuming.
      this._takingOver.add(client.id)
      this.clients[client.id].disconnect({ reasonCode: ReasonCodes.SESSION_TAKEN_OVER }, function closeClient () {
        that._finishRegisterClient(client)
      })
    } else {
      this._finishRegisterClient(client)
    }
  }

  _finishRegisterClient (client) {
    // Reconnecting before the session expires cancels the pending expiry and
    // any delayed will (the session continues, so the will is not sent).
    this._takingOver.delete(client.id)
    this.clearSessionExpiry(client.id)
    this.clearDelayedWill(client.id)
    this.connectedClients++
    this.clients[client.id] = client
    client._registered = true
    this.emit('client', client)
    this.publish({
      topic: $SYS_PREFIX + this.id + '/new/clients',
      payload: Buffer.from(client.id, 'utf8')
    }, noop)
  }

  unregisterClient (client) {
    // runs once per registered client, so connectedClients stays balanced
    if (!client._registered) return
    client._registered = false
    this.deleteClient(client)
    this.emit('clientDisconnect', client)
    this.publish({
      topic: $SYS_PREFIX + this.id + '/disconnect/clients',
      payload: Buffer.from(client.id, 'utf8')
    }, noop)
  }

  deleteClient (client) {
    this.connectedClients--
    // a newer connection with the same id may already hold the slot
    if (this.clients[client.id] === client) {
      delete this.clients[client.id]
    }
  }

  // MQTT 5.0: clamp a client-requested Session Expiry Interval (seconds) to the
  // broker maximum. Bounds the lifetime of the per-client expiry/will timers and
  // persisted state a single source can pin, limiting memory accumulation from a
  // client cycling identities with large intervals. 0 = no cap.
  clampSessionExpiry (interval) {
    const max = this.sessionExpiryIntervalLimit
    return max > 0 && interval > max ? max : interval
  }

  // MQTT 5.0 Session Expiry. Called when a client disconnects: decides whether
  // the session's persisted state (subscriptions, queued messages, will) is
  // kept, wiped immediately, or wiped after the Session Expiry Interval.
  scheduleSessionExpiry (client) {
    if (this.closed) return
    // v3/v4 keep the legacy behavior (clean wiped on next connect, non-clean
    // kept indefinitely), so there is no timed expiry to arrange.
    if (client.version !== 5) return
    // A takeover for this id is in flight: the resuming connection owns the
    // session, so this (old) client's close must not expire or wipe it.
    if (this._takingOver.has(client.id)) return

    // Clear any stale entry for this id first so the previous armLongTimer handle
    // is never orphaned (defensive; reconnect/takeover normally clears it).
    this.clearSessionExpiry(client.id)

    const interval = client.sessionExpiryInterval
    // not `=== 0`: a non-numeric interval would make armLongTimer throw and exit the process
    if (!(interval > 0)) {
      // The session ends with the network connection — a clean teardown, not an
      // expiry, so no `sessionExpired` event (clientDisconnect already covers it).
      this._wipeSession(client)
      return
    }
    // Count cap: when the broker is already holding the maximum number of
    // pending sessions, end this one now instead of retaining it. Denying the
    // newest (rather than evicting an oldest) bounds memory without dropping
    // already-established sessions. A never-expiring session (0xFFFFFFFF) pins
    // persisted state indefinitely, so it counts against the cap too — checking
    // before the never-expires branch closes the bypass where such sessions
    // could accumulate without bound. (This id was just cleared above, so size
    // excludes it.) 0 = unlimited.
    if (this.pendingSessionsLimit > 0 &&
        this.expiringSessions.size >= this.pendingSessionsLimit) {
      this._wipeSession(client)
      // Observability: the DoS guard tripped, so abuse is diagnosable instead of
      // a session silently vanishing. (The drop is the cap's story, not a normal
      // expiry, so it is reported via sessionLimitReached rather than sessionExpired.)
      this.emit('sessionLimitReached', client, { reason: 'sessionExpiry', limit: this.pendingSessionsLimit })
      return
    }
    if (interval >= SESSION_NEVER_EXPIRES) {
      // 0xFFFFFFFF: retained until explicitly taken over. Track it (no timer)
      // so it still occupies a slot against the pending-sessions cap; the no-op
      // sentinel is cleaned up uniformly by clearSessionExpiry / close().
      this.expiringSessions.set(client.id, NO_EXPIRY_TIMER)
      return
    }

    const that = this
    this._armIdTimer(this.expiringSessions, client.id, interval * 1000, function expireSession () {
      that._wipeSession(client)
      // The session outlived its connection and then reached its expiry interval
      // — observable so "where did client X's session go?" is diagnosable.
      that.emit('sessionExpired', client)
    })
  }

  clearSessionExpiry (clientId) {
    this._clearIdTimer(this.expiringSessions, clientId)
  }

  // Remove all persisted state belonging to an expired/ended session. Surface
  // persistence failures on the broker 'error' event rather than swallowing
  // them, so a backend that fails to wipe a session is observable.
  _wipeSession (client) {
    const that = this
    const onErr = (err) => that.emit('error', err)
    this.persistence.cleanSubscriptions(client).then(noop, onErr)
    // an expired session's QoS 2 dedup entries would otherwise stay forever (GHSA-p8r9-qf8w-p73r);
    // a clean one's are already dropped on close (lib/client.js)
    if (!client.clean) {
      cleanIncoming(this.persistence, client).then(noop, onErr)
    }
    this.persistence.delWill({ id: client.id, brokerId: this.id }).then(noop, onErr)
    client.emptyOutgoingQueue(noop)
  }

  // MQTT 5.0 Will Delay Interval: publish the will after `delaySeconds`
  // instead of immediately, unless the client reconnects first.
  scheduleWill (client, will, delaySeconds) {
    if (this.closed) {
      // Broker is shutting down: the delayed will can't be timed here. It stays
      // in persistence (another broker's will-sweep can still publish it), but
      // emit so a single-instance operator can observe the drop.
      this.emit('willDropped', client, will)
      return
    }
    // A takeover for this id is in flight: the resuming connection cancels the
    // delayed will, so don't schedule (or, at the cap, prematurely publish) it.
    if (this._takingOver.has(client.id)) return
    // Clear any stale timer for this id first so its armLongTimer handle is
    // never orphaned (defensive).
    this.clearDelayedWill(client.id)
    // Count cap (see scheduleSessionExpiry): when already holding the maximum
    // number of delayed wills, publish this one now instead of queuing a timer.
    if (this.pendingSessionsLimit > 0 &&
        this.delayedWills.size >= this.pendingSessionsLimit) {
      this.publishWill(client, will)
      // Observability: the same DoS guard tripped on the will-delay path.
      this.emit('sessionLimitReached', client, { reason: 'willDelay', limit: this.pendingSessionsLimit })
      return
    }
    const that = this
    this._armIdTimer(this.delayedWills, client.id, delaySeconds * 1000, function fireWill () {
      that.publishWill(client, will)
    })
  }

  // Shared lifecycle for the per-clientId timer maps (expiringSessions /
  // delayedWills): arm a long timer, store it, and on fire delete the entry and
  // run `onFire` — unless the id was re-registered meanwhile (identity guard: a
  // reconnect/takeover now owns it, so the session/will must not be touched).
  // [MQTT-3.1.3-9 for wills]
  _armIdTimer (map, id, delayMs, onFire) {
    const that = this
    const timer = armLongTimer(delayMs, function fired () {
      map.delete(id)
      if (that.clients[id]) return
      onFire()
    })
    map.set(id, timer)
  }

  _clearIdTimer (map, id) {
    const timer = map.get(id)
    if (timer) {
      timer.clear()
      map.delete(id)
    }
  }

  clearDelayedWill (clientId) {
    this._clearIdTimer(this.delayedWills, clientId)
  }

  // True when another connection holds or is taking over `client`'s id, so
  // the session and its stored will are no longer this client's.
  _idHeldByOther (client) {
    const holder = this.clients[client.id]
    return (holder !== undefined && holder !== client) || this._takingOver.has(client.id)
  }

  // Authorize and publish a client's will, then remove it from persistence.
  publishWill (client, will) {
    const that = this
    this.authorizePublish(client, will, function (err) {
      if (err) { return cleanup() }
      that.publish(willToPublish(will), client, cleanup)
    })
    function cleanup () {
      // checked now, not at close: a newer connection may have stored its own will meanwhile
      if (that._idHeldByOther(client)) return
      that.persistence.delWill({ id: client.id, brokerId: that.id })
        .then(noop, (err) => that.emit('error', err))
    }
  }

  close (cb = noop) {
    const that = this
    if (this.closed) {
      return cb()
    }
    this.closed = true
    clearInterval(this._heartbeatInterval)
    clearInterval(this._clearWillInterval)
    for (const timer of this.expiringSessions.values()) {
      timer.clear()
    }
    this.expiringSessions.clear()
    for (const timer of this.delayedWills.values()) {
      timer.clear()
    }
    this.delayedWills.clear()
    const promises = []
    for (const clientId of Object.keys(this.clients)) {
      promises.push(closeClient(this.clients[clientId]))
    }
    Promise.all(promises).finally(() => {
      that.emit('closed')
      that.mq.close(cb)
    })
  }
}

function storeRetained (packet, done) {
  if (packet.retain) {
    this.broker.persistence.storeRetained(packet)
      .then(() => done(null), done)
  } else {
    done()
  }
}

function emitPacket (packet, done) {
  this.deliveryStarted = true
  if (this.client) packet.clientId = this.client.id
  this.broker.mq.emit(packet, done)
}

function enqueueOffline (packet, done) {
  const enqueuer = new DoEnqueues()

  enqueuer.complete = done
  enqueuer.packet = packet
  enqueuer.topic = packet.topic
  enqueuer.broker = this.broker
  this.broker.persistence.subscriptionsByTopic(packet.topic)
    .then(subs => enqueuer.done(null, subs), enqueuer.done)
}

class DoEnqueues {
  constructor () {
    this.next = null
    this.complete = null
    this.packet = null
    this.topic = null
    this.broker = null

    const that = this

    this.done = function doneEnqueue (err, subs) {
      const broker = that.broker

      if (err) {
        // is this really recoverable?
        // let's just error the whole aedes
        // https://nodejs.org/api/events.html#events_error_events
        broker.emit('error', err)
        return
      }

      if (that.topic.indexOf($SYS_PREFIX) === 0) {
        subs = subs.filter(removeSharp)
      }

      const packet = that.packet
      const complete = that.complete

      that.packet = null
      that.complete = null
      that.topic = null

      broker.persistence.outgoingEnqueueCombi(onePerClient(subs), packet)
        .then(() => complete(null), complete)
    }
  }
}

// a client gets one delivery however many of its filters match, so it needs one stored copy
function onePerClient (subs) {
  const seen = new Set()
  return subs.filter(({ clientId }) => {
    if (seen.has(clientId)) return false
    seen.add(clientId)
    return true
  })
}

// + is 43
// # is 35
function removeSharp (sub) {
  const code = sub.topic.charCodeAt(0)
  return code !== 43 && code !== 35
}

function callPublished (_, done) {
  this.broker.published(this.packet, this.client, done)
  this.broker.emit('publish', this.packet, this.client)
}

const publishFuncsSimple = [
  storeRetained,
  emitPacket,
  callPublished
]
const publishFuncsQoS = [
  storeRetained,
  enqueueOffline,
  emitPacket,
  callPublished
]

async function closeClient (clientInstance) {
  return new Promise((resolve) => {
    // [MQTT-3.14.4-1] notify v5 clients with reason code 0x8B (Server shutting
    // down) before closing; v3/v4 clients are just closed by disconnect().
    clientInstance.disconnect({ reasonCode: ReasonCodes.SERVER_SHUTTING_DOWN }, resolve)
  })
}

function defaultPreConnect (client, packet, callback) {
  callback(null, true)
}

function defaultAuthenticate (client, username, password, callback) {
  callback(null, true)
}

function defaultAuthorizePublish (client, packet, callback) {
  if (packet.topic.startsWith($SYS_PREFIX)) {
    return callback(new Error($SYS_PREFIX + ' topic is reserved'))
  }
  callback(null)
}

function defaultAuthorizeSubscribe (client, sub, callback) {
  callback(null, sub)
}

function defaultAuthorizeForward (client, packet) {
  return packet
}

function defaultPublished (packet, client, callback) {
  callback(null)
}

class PublishState {
  constructor (broker, client, packet) {
    this.broker = broker
    this.client = client
    this.packet = packet
    this.deliveryStarted = false
  }
}
