import Packet from 'aedes-packet'
import { through, validateTopic, $SYS_PREFIX, runFall, runParallel, once, ackProperties } from '../utils.js'
import { ReasonCodes, SUBSCRIPTION_IDENTIFIER_MAX, REASON_CODE_ERROR_THRESHOLD } from '../constants.js'
import write from '../write.js'

// [MQTT-4.8.2] Shared Subscription topic-filter prefix.
const SHARE_PREFIX = '$share/'

const subscribeTopicActions = runFall([
  authorize,
  storeSubscriptions,
  addSubs
])
const restoreTopicActions = runFall([
  authorize,
  unstoreIfDenied,
  addSubs
])

// Derive a single packet-level Reason String from the per-topic granted codes
// (v5 SUBACK carries one reasonString for the whole packet). The per-topic codes
// still carry the machine-readable detail; this is human-readable diagnostics.
function subackReasonString (granted) {
  if (granted.some(code => code === ReasonCodes.SHARED_SUBSCRIPTIONS_NOT_SUPPORTED)) {
    return 'shared subscriptions are not supported'
  }
  if (granted.some(code => code === ReasonCodes.NOT_AUTHORIZED)) {
    return 'not authorized to subscribe'
  }
  if (granted.some(code => code === ReasonCodes.QUOTA_EXCEEDED)) {
    return 'subscription quota exceeded'
  }
  if (granted.some(code => code >= REASON_CODE_ERROR_THRESHOLD)) {
    return 'subscription refused'
  }
  return undefined
}

class SubAck {
  constructor (packet, granted, client) {
    this.cmd = 'suback'
    this.messageId = packet.messageId
    // the qos granted
    this.granted = granted
    // [#823] Reason String on a failed subscription, gated by Request Problem
    // Information.
    const properties = ackProperties(client, subackReasonString(granted))
    if (properties) this.properties = properties
  }
}

class Subscription {
  constructor (qos, func, rh, rap, nl, si) {
    this.qos = qos
    this.func = func

    // MQTT 5.0 Subscription Identifier (if any) echoed on matching publishes
    this.si = si

    // retain-handling indicates how retained messages should be
    // handled when a new subscription is created
    // (see [MQTT-3.3.1-9] through [MQTT-3.3.1-11])
    this.rh = rh

    // retain-as-published indicates whether to leave the retain flag as-is (true)
    // or to clear it before sending to subscriptions (false) default false
    // (see [MQTT-3.3.1-12] through [MQTT-3.3.1-13])
    this.rap = rap

    // no-local indicates that a client should not receive its own
    // messages (see [MQTT-3.8.3-3])
    this.nl = nl
  }
}

class SubscribeState {
  constructor (client, packet, restore, finish, refused, positions) {
    this.client = client
    this.packet = packet
    // one entry per SUBSCRIBE payload position, in wire order, or null when the
    // payload had no repeated filter and the SUBACK is the plain granted list [#1182]
    this.positions = positions
    this.actions = restore ? restoreTopicActions : subscribeTopicActions
    this.finish = finish
    this.subState = []
    this.restore = restore
    // filters over the per-client cap: answered 0x80 (v5: 0x97), never authorized or stored
    this.refused = refused
  }
}

class SubState {
  constructor (client, packet, requestedTopic, granted, rh, rap, nl) {
    this.client = client
    this.packet = packet
    this.requestedTopic = requestedTopic
    this.granted = granted
    this.rh = rh
    this.rap = rap
    this.nl = nl
    // created by this SUBSCRIBE: Retain Handling 1 sends retained messages only then
    this.isNewSubscription = false
    // created or replaced: reported in the $SYS new/subscribes fan-out
    this.changed = false
  }
}

// if same subscribed topic in subs array, we pick up the last one
function _dedupe (subs) {
  const dedupeSubs = new Map()
  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i]
    dedupeSubs.set(sub.topic, sub)
  }
  return [...dedupeSubs.values()]
}

// GHSA-7rcr-g932-x8pv: SUBSCRIBEs of one client run one at a time (queueSubscriptionJob), so
// the live count is exact here; only this packet's new filters are added to it.
// Returns the filters refused for the cap.
function refusedOverCap (client, subscriptions, max) {
  if (max === Infinity) return null
  let used = client._subscriptionCount
  let refused = null
  for (let i = 0; i < subscriptions.length; i++) {
    if (client.subscriptions[subscriptions[i].topic]) continue
    // refused with 0x9E before the cap applies, so it takes no slot
    if (isRefusedShare(client, subscriptions[i].topic)) continue
    if (used < max) {
      used++
    } else {
      refused ??= new Set()
      refused.add(subscriptions[i])
    }
  }
  return refused
}

function handleSubscribe (client, packet, restore, finish) {
  const done = once(finish)
  // MQTT 5.0: a SUBSCRIBE-level Subscription Identifier applies to every
  // subscription in the packet. Attach it to each subscription so it is both
  // persisted (for non-clean sessions) and echoed on matching publishes.
  // On the restore path the identifier already travels on each subscription.
  const subscriptionIdentifier = packet.properties?.subscriptionIdentifier
  if (subscriptionIdentifier !== undefined) {
    // [MQTT-3.8.3-1] A Subscription Identifier of 0 (or outside 1..268435455) is
    // a Protocol Error; mqtt-packet decodes the VBI but does not range-check it.
    // Reject the SUBSCRIBE with a 0x82 DISCONNECT. The restore path carries
    // already-validated identifiers, so only live subscribes are checked.
    if (!restore && (subscriptionIdentifier < 1 || subscriptionIdentifier > SUBSCRIPTION_IDENTIFIER_MAX)) {
      client.broker.emit('clientError', client, new Error(`invalid subscription identifier ${subscriptionIdentifier}`))
      client.disconnect({ reasonCode: ReasonCodes.PROTOCOL_ERROR }, () => done())
      return
    }
    for (const sub of packet.subscriptions) {
      sub.subscriptionIdentifier = subscriptionIdentifier
    }
  }
  // [MQTT-3.8.4-4] a packet with several filters is handled as a sequence of
  // SUBSCRIBE packets whose responses are combined into one SUBACK, and
  // [MQTT-3.8.4-5] that SUBACK carries one return code per Topic Filter/QoS pair,
  // so the payload is kept as sent: _dedupe collapses a repeated filter into one
  // install (last one wins, [MQTT-3.8.4-3]) and must not shrink the SUBACK. [#1182]
  const requested = packet.subscriptions
  const subscriptions = requested.length === 1 ? requested : _dedupe(requested)
  packet.subscriptions = subscriptions
  // [#1182] authorizeSubscribe is documented to rewrite the subscription in place
  // ("the server gives an option to change the subscription on-the-fly",
  // docs/Aedes.md), and _dedupe hands out the payload object itself, so both the
  // fields of a position and the object it points at can change before the SUBACK
  // is built. Snapshot, before any hook runs, the QoS each position asked for and
  // which deduplicated entry it resolves to; positions[] is indexed like the
  // payload, entries[] like packet.subscriptions.
  let positions = null
  if (subscriptions !== requested) {
    // keyed by the topic the payload carried, exactly like _dedupe, and read before
    // any hook runs: an earlier duplicate is a different object from the one _dedupe
    // kept, and a rewrite changes the field, so neither identity nor a later read works
    const indexOfEntry = new Map()
    for (let i = 0; i < subscriptions.length; i++) {
      indexOfEntry.set(subscriptions[i].topic, i)
    }
    positions = new Array(requested.length)
    for (let i = 0; i < requested.length; i++) {
      positions[i] = { qos: requested[i].qos, entry: indexOfEntry.get(requested[i].topic) }
    }
  }
  const max = client.broker.maxSubscriptions || Infinity
  let refused = null
  if (!restore) {
    refused = refusedOverCap(client, packet.subscriptions, max)
  }
  const state = new SubscribeState(client, packet, restore, done, refused, positions)
  // Use the callback-based runParallel rather than Promise.all(subscriptions.map(...)):
  // SUBSCRIBE is on the control path and runs once per topic, so avoiding the N+1
  // promise allocations per packet keeps allocation flat (matches the original fastparallel).
  runParallel(state, doSubscribe, packet.subscriptions, (err) => {
    if (err) {
      done(err)
    } else if (restore) {
      done()
    } else {
      completeSubscribe.call(state)
    }
  })
}

function doSubscribe (sub, done) {
  const s = new SubState(this.client, this.packet, sub.topic, sub.qos, sub.rh, sub.rap, sub.nl)
  this.subState.push(s)
  // [MQTT-3.2.2-23] / [MQTT-4.8.2] The broker advertises shared subscriptions as
  // unavailable, so a v5 `$share/...` SUBSCRIBE must be refused with 0x9E rather
  // than subscribing to the literal topic (which would be a dead subscription).
  if (isRefusedShare(this.client, sub.topic)) {
    s.granted = ReasonCodes.SHARED_SUBSCRIPTIONS_NOT_SUPPORTED
    if (!this.restore) return done()
    // a stored $share filter (e.g. from a v3 session) would keep queuing offline messages (GHSA-mc7q-4fqm-xcc7)
    const client = this.client
    client.broker.persistence.removeSubscriptions(client, [sub.topic])
      .then(() => done(), done)
    return
  }
  if (this.refused?.has(sub)) {
    // a malformed filter still closes the connection, as below the cap
    const err = validateTopic(sub.topic, 'SUBSCRIBE', this.client.broker.maxTopicLevels)
    s.granted = this.client.version === 5 ? ReasonCodes.QUOTA_EXCEEDED : 128
    return done(err)
  }
  // once: an authorizeSubscribe calling back twice must not settle the filter twice
  this.actions.call(s, sub, once(done))
}

function authorize (sub, done) {
  const client = this.client
  const err = validateTopic(sub.topic, 'SUBSCRIBE', client.broker.maxTopicLevels)
  if (err) {
    return done(err)
  }
  client.broker.authorizeSubscribe(client, sub, done)
}

function blockDollarSignTopics (func) {
  return function deliverSharp (packet, cb) {
    // '$' is 36
    if (packet.topic.charCodeAt(0) === 36) {
      cb()
    } else {
      func(packet, cb)
    }
  }
}

function storeSubscriptions (sub, done) {
  const client = this.client

  if (!sub || typeof sub !== 'object') {
    // Subscription denied by authorizeSubscribe. [#822] v5 reports the specific
    // 0x87 (Not authorized); v3/v4 SUBACK only has the coarse 0x80 failure code
    // (MQTT 3.1.1 §3.9.3 Payload).
    this.granted = this.client.version === 5 ? ReasonCodes.NOT_AUTHORIZED : 128
    return done(null, null)
  }

  if (client.clean) {
    return done(null, sub)
  }

  // like addSubs: a closed client's write would land after its successor
  // restored the session, uncounted, and come back on the next restore
  if (client.closed || client.broker.closed) {
    return
  }

  // only this granted filter: the packet may also carry denied siblings
  client.broker.persistence.addSubscriptions(client, [{
    topic: sub.topic,
    qos: sub.qos,
    rh: this.rh,
    rap: this.rap,
    nl: this.nl,
    subscriptionIdentifier: sub.subscriptionIdentifier
  }])
    .then(() => done(null, sub), err => done(err, sub))
}

// a stored filter queues offline messages, so one denied on restore leaves the store
function unstoreIfDenied (sub, done) {
  if (sub && typeof sub === 'object') {
    return done(null, sub)
  }
  const client = this.client
  client.broker.persistence.removeSubscriptions(client, [this.requestedTopic])
    .then(() => done(null, null), err => done(err))
}

function addSubs (sub, done) {
  if (!sub || typeof sub !== 'object') {
    return done()
  }

  const client = this.client
  const broker = client.broker
  const topic = sub.topic
  const qos = sub.qos
  const rh = this.rh
  const rap = this.rap
  const nl = this.nl
  // MQTT 5.0 Subscription Identifier travels on the subscription itself (set
  // from the SUBSCRIBE properties on live subscribe, or restored from the
  // persistence layer for non-clean sessions).
  const si = sub.subscriptionIdentifier
  // [MQTT-3.3.4-3] Pre-build the Subscription Identifier property object once
  // per subscription (frozen, so the shared copy can't be mutated) instead of
  // allocating one per delivered message. Only the merge case below allocates.
  // INVARIANT: the delivery path must not mutate `_packet.properties` in place —
  // the forked aedes-packet copies `.properties` by reference into each Packet,
  // so a frozen shared `siProps` (and any other shared properties object) would
  // be corrupted for every fanout subscriber and the source packet.
  const siProps = si !== undefined ? Object.freeze({ subscriptionIdentifier: si }) : null
  let func = qos > 0 ? client.deliverQoS : client.deliver0

  const deliverFunc = func
  func = function handlePacketSubscription (_packet, cb) {
    _packet = new Packet(_packet, broker)
    _packet.nl = nl
    if (!rap) _packet.retain = false
    if (siProps) {
      // Echo the identifier: merge a fresh object only when the packet already
      // carries properties; otherwise reuse the pre-built (frozen) one.
      //
      // KNOWN LIMITATION [MQTT-3.3.4-4]: when a single client has multiple
      // overlapping subscriptions that match one PUBLISH, the spec says the
      // delivered message should carry ALL matching Subscription Identifiers.
      // aedes delivers a single de-duplicated copy, so only one identifier is
      // echoed. Deferred — tracked on the v5 issue (#821 / #828).
      _packet.properties = _packet.properties
        ? { ..._packet.properties, subscriptionIdentifier: si }
        : siProps
    }
    deliverFunc(_packet, cb)
  }

  // [MQTT-4.7.2-1] block $SYS for wildcard subscriptions.
  if (isStartsWithWildcard(topic)) {
    func = blockDollarSignTopics(func)
  }

  if (client.closed || client.broker.closed) {
    // a hack, sometimes client.close() or broker.close() happened
    // before authenticate() comes back
    // we don't continue subscription here
    return
  }

  const existing = client.subscriptions[topic]
  if (!existing) {
    client.subscriptions[topic] = new Subscription(qos, func, rh, rap, nl, si)
    client._subscriptionCount++
    this.isNewSubscription = true
    this.changed = true
    broker.subscribe(topic, func, done)
  } else if (existing.qos !== qos || existing.rh !== rh || existing.rap !== rap || existing.nl !== nl || existing.si !== si) {
    broker.unsubscribe(topic, existing.func)
    client.subscriptions[topic] = new Subscription(qos, func, rh, rap, nl, si)
    this.changed = true
    broker.subscribe(topic, func, done)
  } else {
    done()
  }
}

function isRefusedShare (client, topic) {
  return client.version === 5 && topic.startsWith(SHARE_PREFIX)
}

// [MQTT-3.9.3-1] Build one return code per Topic Filter in the order of the
// SUBSCRIBE payload. A repeated filter is installed once, last one wins (see
// _dedupe), so every position of that filter is answered with the code of the
// subscription that was installed, capped by the QoS its own entry asked for:
// a code never claims more than the entry requested. A refused filter is refused
// at every one of its positions.
//
// Both inputs are snapshots taken before authorizeSubscribe ran: positions[i]
// holds the QoS payload position i asked for and the index of the entry it
// resolved to, and subState[i] is the state of packet.subscriptions[i]. Reading
// the payload back here would see the hook's rewrite instead — the entry it
// aliases may now carry another filter's topic, and the earlier duplicate of a
// repeated filter is not in the deduplicated list at all. [#1182]
//
// Known limitation, unchanged by this fix: the code is the QoS the entry asked
// for, not what addSubs installed, so an authorizeSubscribe that lowers `qos`
// still reports the requested value (a single unfixed filter does the same).
function subackCodes (positions, subState) {
  if (positions === null) {
    return subState.map(obj => obj.granted)
  }
  const codes = new Array(positions.length)
  for (let i = 0; i < positions.length; i++) {
    const granted = subState[positions[i].entry].granted
    codes[i] = granted < REASON_CODE_ERROR_THRESHOLD ? Math.min(positions[i].qos, granted) : granted
  }
  return codes
}

// + is 43
// # is 35
function isStartsWithWildcard (topic) {
  const code = topic.charCodeAt(0)
  return code === 43 || code === 35
}

function completeSubscribe () {
  const done = this.finish
  const packet = this.packet
  const client = this.client

  if (packet.messageId !== undefined) {
    // [MQTT-3.9.3-1]
    write(client,
      new SubAck(packet, subackCodes(this.positions, this.subState), client),
      done)
  }

  const broker = client.broker

  // subscriptions array to return as result in 'subscribe' event and $SYS
  const subs = packet.subscriptions

  // topics we need to retrieve retain values from
  const topics = []
  // only new or changed subscriptions, so a replayed SUBSCRIBE causes no $SYS fan-out (GHSA-7rcr-g932-x8pv)
  const changed = []

  for (let i = 0; i < subs.length; i++) {
    const sub = this.subState[i]
    // Only successful subscriptions (a granted QoS 0/1/2) get retained messages;
    // reason codes >= 0x80 (128 failure, 0x9E shared-not-supported, …) do not.
    // [MQTT-3.8.3-2] Retain Handling: rh=2 never sends retained on subscribe;
    // rh=1 only when this is a new subscription; rh=0/undefined always sends.
    if (sub.granted < REASON_CODE_ERROR_THRESHOLD && sub.rh !== 2 && (sub.rh !== 1 || sub.isNewSubscription)) {
      topics.push(subs[i].topic)
    }
    // set granted qos to subscriptions
    subs[i].qos = sub.granted
    if (sub.changed) {
      changed.push(subs[i])
    }
  }

  this.subState = []

  broker.emit('subscribe', subs, client)
  if (changed.length > 0) {
    broker.publish({
      topic: $SYS_PREFIX + broker.id + '/new/subscribes',
      payload: Buffer.from(JSON.stringify({
        clientId: client.id,
        subs: changed
      }), 'utf8')
    }, noop)
  }

  // Conform to MQTT 3.1.1 section 3.1.2.4
  // Restored sessions should not contain any retained message.
  // Retained message should be only fetched from SUBSCRIBE.

  if (topics.length > 0) {
    const persistence = broker.persistence
    // [MQTT-3.3.4] A SUBSCRIBE-level Subscription Identifier applies to every
    // subscription in the packet, so it must also be echoed on retained messages
    // delivered on subscribe — which bypass the live-delivery wrapper. (rap/nl
    // don't apply to retained-on-subscribe: the retain flag is always 1, and
    // no-local concerns the subscriber's own publishes, not retained delivery.)
    const retainedSI = this.packet.properties?.subscriptionIdentifier
    const stream = persistence.createRetainedStreamCombi(topics)
    stream.pipe(through(function sendRetained (packet, enc, cb) {
      // MQTT 5.0 Message Expiry Interval for retained messages: drop (and
      // remove) a retained message that has expired; otherwise deliver it with
      // the remaining lifetime and preserve its v5 properties.
      const now = Date.now()
      if (packet.messageExpiry !== undefined) {
        const remainingMs = packet.messageExpiry - now
        if (remainingMs <= 0) {
          persistence.storeRetained({ topic: packet.topic, payload: Buffer.alloc(0) })
            .then(() => cb(), () => cb())
          return
        }
      }
      const newPacket = new Packet({
        cmd: packet.cmd,
        qos: packet.qos,
        topic: packet.topic,
        payload: packet.payload,
        retain: true
      }, broker)
      if (packet.properties !== undefined || packet.messageExpiry !== undefined || retainedSI !== undefined) {
        newPacket.properties = { ...packet.properties }
        if (packet.messageExpiry !== undefined) {
          newPacket.properties.messageExpiryInterval = Math.ceil((packet.messageExpiry - now) / 1000)
        }
        if (retainedSI !== undefined) {
          newPacket.properties.subscriptionIdentifier = retainedSI
        }
      }
      // this should not be deduped
      newPacket.brokerId = null
      client.deliverQoS(newPacket, cb)
    }))
  }

  // without a SUBACK to wait for, finish after the events, so the next queued job emits after them
  if (packet.messageId === undefined) {
    done()
  }
}

function noop () { }

export default handleSubscribe
