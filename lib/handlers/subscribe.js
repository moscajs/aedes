import Packet from 'aedes-packet'
import { through, validateTopic, $SYS_PREFIX, runFall, runParallel, once } from '../utils.js'
import write from '../write.js'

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

class SubAck {
  constructor (packet, granted) {
    this.cmd = 'suback'
    this.messageId = packet.messageId
    // the qos granted
    this.granted = granted
  }
}

class Subscription {
  constructor (qos, func, rh, rap, nl, seq) {
    this.qos = qos
    this.func = func
    // highest client._subscribeSeq of the SUBSCRIBEs that set or confirmed it
    this.seq = seq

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
    // filters over the per-client cap: answered 0x80, never authorized or stored
    this.refused = refused
    // arrival order, so an UNSUBSCRIBE only takes out SUBSCRIBEs received before it
    this.seq = ++client._subscribeSeq
  }
}

class SubState {
  constructor (client, packet, requestedTopic, granted, rh, rap, nl, seq) {
    this.client = client
    this.seq = seq
    this.packet = packet
    this.requestedTopic = requestedTopic
    this.granted = granted
    this.rh = rh
    this.rap = rap
    this.nl = nl
    // true when addSubs created or replaced the subscription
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

// GHSA-7rcr-g932-x8pv: counts pending filters too, because client.subscriptions
// is only written after the async authorize/persist steps of pipelined SUBSCRIBEs.
// Returns the filters refused for the cap.
function trackPending (client, subscriptions, max) {
  const pending = client._pendingSubscriptions
  let used = client._subscriptionCount
  // uncapped never refuses: skip the count
  if (max < Infinity) {
    // add pending topics not yet subscribed; once used reaches max every new
    // filter is refused, so the exact count past it does not matter
    for (const topic of pending.keys()) {
      if (used >= max) break
      if (!client.subscriptions[topic]) used++
    }
  }

  let refused = null
  for (let i = 0; i < subscriptions.length; i++) {
    const topic = subscriptions[i].topic
    const count = pending.get(topic)
    const subscribed = !!client.subscriptions[topic]
    if (count !== undefined) {
      pending.set(topic, count + 1)
    } else if (subscribed || used < max) {
      if (!subscribed) used++
      pending.set(topic, 1)
    } else {
      refused ??= new Set()
      refused.add(subscriptions[i])
    }
  }
  return refused
}

function releasePending (client, topic) {
  const count = client._pendingSubscriptions.get(topic)
  if (count === 1) {
    client._pendingSubscriptions.delete(topic)
  } else {
    client._pendingSubscriptions.set(topic, count - 1)
  }
}

function handleSubscribe (client, packet, restore, finish) {
  const done = once(finish)
  packet.subscriptions = packet.subscriptions.length === 1 ? packet.subscriptions : _dedupe(packet.subscriptions)
  const max = client.broker.maxSubscriptions || Infinity
  let refused = null
  if (!restore) {
    refused = trackPending(client, packet.subscriptions, max)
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
  const s = new SubState(this.client, this.packet, sub.topic, sub.qos, sub.rh, sub.rap, sub.nl, this.seq)
  this.subState.push(s)
  if (this.refused?.has(sub)) {
    // a malformed filter still closes the connection, as below the cap
    const err = validateTopic(sub.topic, 'SUBSCRIBE', this.client.broker.maxTopicLevels)
    s.granted = 128
    return done(err)
  }
  if (this.restore) {
    return this.actions.call(s, sub, done)
  }
  const client = this.client
  // once: an authorizeSubscribe calling back twice must not release twice
  // requestedTopic: authorizeSubscribe may rewrite sub.topic in place
  this.actions.call(s, sub, once(function settled (err) {
    releasePending(client, s.requestedTopic)
    done(err)
  }))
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
    // means failure: MQTT 3.1.1 specs > 3.9.3 Payload
    this.granted = 128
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
    nl: this.nl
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
  let func = qos > 0 ? client.deliverQoS : client.deliver0

  const deliverFunc = func
  func = function handlePacketSubscription (_packet, cb) {
    _packet = new Packet(_packet, broker)
    _packet.nl = nl
    if (!rap) _packet.retain = false
    deliverFunc(_packet, cb)
  }

  // [MQTT-4.7.2-1]
  if (isStartsWithWildcard(topic)) {
    func = blockDollarSignTopics(func)
  }

  if (client.closed || client.broker.closed) {
    // a hack, sometimes client.close() or broker.close() happened
    // before authenticate() comes back
    // we don't continue subscription here
    return
  }

  if (!client.subscriptions[topic]) {
    client.subscriptions[topic] = new Subscription(qos, func, rh, rap, nl, this.seq)
    client._subscriptionCount++
    this.changed = true
    broker.subscribe(topic, func, done)
  } else if (client.subscriptions[topic].qos !== qos || client.subscriptions[topic].rh !== rh || client.subscriptions[topic].rap !== rap || client.subscriptions[topic].nl !== nl) {
    const seq = Math.max(this.seq, client.subscriptions[topic].seq)
    broker.unsubscribe(topic, client.subscriptions[topic].func)
    client.subscriptions[topic] = new Subscription(qos, func, rh, rap, nl, seq)
    this.changed = true
    broker.subscribe(topic, func, done)
  } else {
    // unchanged, but confirmed by this SUBSCRIBE: an earlier UNSUBSCRIBE must not take it.
    // Never lowered: an older SUBSCRIBE can finish after a newer one (async authorizer)
    client.subscriptions[topic].seq = Math.max(this.seq, client.subscriptions[topic].seq)
    done()
  }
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
      new SubAck(packet, this.subState.map(obj => obj.granted)),
      done)
  } else {
    done()
  }

  const broker = client.broker

  // subscriptions array to return as result in 'subscribe' event and $SYS
  const subs = packet.subscriptions

  // topics we need to retrieve retain values from
  const topics = []
  // only new or changed subscriptions, so a replayed SUBSCRIBE causes no $SYS fan-out (GHSA-7rcr-g932-x8pv)
  const changed = []

  for (let i = 0; i < subs.length; i++) {
    // skip topics that are not allowed
    if (this.subState[i].granted !== 128) {
      topics.push(subs[i].topic)
    }
    // set granted qos to subscriptions
    subs[i].qos = this.subState[i].granted
    if (this.subState[i].changed) {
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
    const stream = persistence.createRetainedStreamCombi(topics)
    stream.pipe(through(function sendRetained (packet, enc, cb) {
      packet = new Packet({
        cmd: packet.cmd,
        qos: packet.qos,
        topic: packet.topic,
        payload: packet.payload,
        retain: true
      }, broker)
      // this should not be deduped
      packet.brokerId = null
      client.deliverQoS(packet, cb)
    }))
  }
}

function noop () { }

export default handleSubscribe
