import Packet from 'aedes-packet'
import { through, validateTopic, $SYS_PREFIX, runFall, runParallel, once, ackProperties, cappedQoS, retainClearedBrokerId } from '../utils.js'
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
  syncStoreOnRestore,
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
  constructor (client, packet, restore, finish, refused) {
    this.client = client
    this.packet = packet
    this.actions = restore ? restoreTopicActions : subscribeTopicActions
    this.finish = finish
    this.subState = []
    this.restore = restore
    // filters over the per-client cap: answered 0x80 (v5: 0x97), never authorized or stored
    this.refused = refused
    // taken before the authorizer runs, as it may edit the subscriptions in place
    this.storedTopics = restore ? new Set(packet.subscriptions.map(sub => sub.topic)) : null
  }
}

class SubState {
  constructor (client, packet, storedTopics, requestedTopic, granted, rh, rap, nl) {
    this.client = client
    this.packet = packet
    this.storedTopics = storedTopics
    this.requestedTopic = requestedTopic
    // authorizeSubscribe may grant a different filter
    this.grantedTopic = requestedTopic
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
  packet.subscriptions = packet.subscriptions.length === 1 ? packet.subscriptions : _dedupe(packet.subscriptions)
  const max = client.broker.maxSubscriptions || Infinity
  let refused = null
  if (!restore) {
    refused = refusedOverCap(client, packet.subscriptions, max)
  }
  const state = new SubscribeState(client, packet, restore, done, refused)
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
  const s = new SubState(this.client, this.packet, this.storedTopics, sub.topic, sub.qos, sub.rh, sub.rap, sub.nl)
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
  client.broker.authorizeSubscribe(client, sub, (err, granted) => {
    // the granted filter can differ from the one checked above
    if (!err && granted && typeof granted === 'object') {
      err = validateTopic(granted.topic, 'SUBSCRIBE', client.broker.maxTopicLevels)
    }
    done(err, granted)
  })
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

// A stored filter queues offline messages, so one denied or rewritten on restore leaves the
// store. The filter granted instead is stored first: a store error keeps the old one.
function syncStoreOnRestore (sub, done) {
  const grantedSub = sub && typeof sub === 'object' ? sub : null
  if (grantedSub?.topic === this.requestedTopic) {
    return done(null, grantedSub)
  }
  const { client } = this
  const unstoreRequested = (err) => {
    if (err) return done(err)
    client.broker.persistence.removeSubscriptions(client, [this.requestedTopic])
      .then(() => done(null, grantedSub), err => done(err))
  }
  if (!grantedSub) {
    return unstoreRequested()
  }
  // The next restore passes the stored filter to the authorizer again. One that would rewrite
  // it further (a plain prefix) would make it grow on every reconnect, so keep the old one.
  authorize.call(this, { ...grantedSub }, (err, regranted) => {
    const denied = !regranted || typeof regranted !== 'object'
    // on an error too: the next restore decides
    if (err || (!denied && regranted.topic !== grantedSub.topic)) {
      return done(null, grantedSub)
    }
    if (denied || this.storedTopics.has(grantedSub.topic)) {
      return unstoreRequested()
    }
    storeSubscriptions.call(this, grantedSub, unstoreRequested)
  })
}

function addSubs (sub, done) {
  if (!sub || typeof sub !== 'object') {
    return done()
  }

  const client = this.client
  const broker = client.broker
  const topic = sub.topic
  const qos = sub.qos
  this.grantedTopic = topic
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
  // deliverQoS picks the QoS from every matching subscription [MQTT-3.3.5-1]
  let func = client.deliverQoS

  const deliverFunc = func
  func = function handlePacketSubscription (_packet, cb) {
    let deliver = deliverFunc
    // a QoS 0 subscription has no stored copy: a matching QoS 1 or 2 one sends the message instead
    if (!qos && _packet.qos > 0 && !client.clean) {
      if (cappedQoS(client.subscriptions, _packet.topic, _packet.qos, _packet.clientId === client.id) > 0) {
        // asynchronous, like deliver0 and deliverQoS
        setImmediate(cb)
        return
      }
      // the grant is known to be 0: skip the second scan in deliverQoS
      deliver = client.deliver0
    }
    _packet = new Packet(_packet, broker)
    _packet.nl = nl
    // only a persistent session has the separate RETAIN=0 queued copy (see enqueueByRap)
    if (_packet.retain && !client.clean) {
      if (qos === 0 && !sameRapGrantsQoS(client, _packet, rap)) {
        _packet.qos = 0
      }
      if (!rap) {
        // the id enqueueByRap gave the queued RETAIN=0 copy, so outgoingUpdate finds it
        _packet.brokerId = retainClearedBrokerId(_packet.brokerId)
      }
    }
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
    deliver(_packet, cb)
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

// The RETAIN=0 and RETAIN=1 copies of a retained publish have separate ids (see enqueueByRap), so a
// QoS 0 subscription may only be raised above QoS 0 by one with the same Retain As Published.
function sameRapGrantsQoS (client, packet, rap) {
  const sameRap = Object.create(null)
  for (const filter in client.subscriptions) {
    const sub = client.subscriptions[filter]
    if (!sub.rap === !rap) sameRap[filter] = sub
  }
  return cappedQoS(sameRap, packet.topic, packet.qos, packet.clientId === client.id) > 0
}

function isRefusedShare (client, topic) {
  return client.version === 5 && topic.startsWith(SHARE_PREFIX)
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
      new SubAck(packet, this.subState.map(obj => obj.granted), client),
      done)
  }

  const broker = client.broker

  // subscriptions array to return as result in 'subscribe' event and $SYS
  // copies: the originals belong to the caller of client.subscribe()
  const subs = packet.subscriptions.map((sub, i) => {
    const { grantedTopic, granted } = this.subState[i]
    return { ...sub, topic: grantedTopic, qos: granted }
  })

  // filters we need to retrieve retain values from -> their granted QoS
  const grantedByFilter = Object.create(null)
  // only new or changed subscriptions, so a replayed SUBSCRIBE causes no $SYS fan-out (GHSA-7rcr-g932-x8pv)
  const changed = []

  for (let i = 0; i < subs.length; i++) {
    const sub = this.subState[i]
    // Only successful subscriptions (a granted QoS 0/1/2) get retained messages;
    // reason codes >= 0x80 (128 failure, 0x9E shared-not-supported, …) do not.
    // [MQTT-3.8.3-2] Retain Handling: rh=2 never sends retained on subscribe;
    // rh=1 only when this is a new subscription; rh=0/undefined always sends.
    if (sub.granted < REASON_CODE_ERROR_THRESHOLD && sub.rh !== 2 && (sub.rh !== 1 || sub.isNewSubscription)) {
      // the requested filter may match retained messages the client may not read
      grantedByFilter[sub.grantedTopic] = { qos: sub.granted }
    }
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

  const topics = Object.keys(grantedByFilter)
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
      // [MQTT-3.3.5-1] no higher than the QoS granted to the filters it matched
      const qos = cappedQoS(grantedByFilter, packet.topic, packet.qos)
      const newPacket = new Packet({
        cmd: packet.cmd,
        qos,
        topic: packet.topic,
        payload: packet.payload,
        retain: true
      }, broker)
      // stored below for a persistent session; emptyQueue drops or re-times it by this
      if (packet.messageExpiry !== undefined) newPacket.messageExpiry = packet.messageExpiry
      if (packet.properties !== undefined || packet.messageExpiry !== undefined || retainedSI !== undefined) {
        newPacket.properties = { ...packet.properties }
        if (packet.messageExpiry !== undefined) {
          newPacket.properties.messageExpiryInterval = Math.ceil((packet.messageExpiry - now) / 1000)
        }
        if (retainedSI !== undefined) {
          newPacket.properties.subscriptionIdentifier = retainedSI
        }
      }
      const deliver = () => {
        // this should not be deduped
        newPacket.brokerId = null
        client.deliverQoS(newPacket, cb)
      }
      // Tracked like a live message, so it is resent on resume and its PUBACK/PUBREC finds it.
      // Enqueued before brokerId is cleared, so the stored copy matches the one deliverQoS updates.
      if (!client.clean && qos > 0) {
        persistence.outgoingEnqueue({ clientId: client.id }, newPacket)
          .then(deliver, err => {
            // erroring the stream would throw
            client.emit('error', err)
            cb()
          })
      } else {
        deliver()
      }
    }))
  }

  // without a SUBACK to wait for, finish after the events, so the next queued job emits after them
  if (packet.messageId === undefined) {
    done()
  }
}

function noop () { }

export default handleSubscribe
