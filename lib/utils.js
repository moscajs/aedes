import { Transform } from 'stream'
import { ReasonCodes } from './constants.js'

export function noop () { }

// [MQTT 5.0, 3.3.2.3] minus Subscription Identifier, which only the server may send [MQTT-3.3.4-6]
const PUBLISH_PROPERTIES = new Set([
  'payloadFormatIndicator', 'messageExpiryInterval', 'topicAlias', 'responseTopic',
  'correlationData', 'userProperties', 'contentType'
])
// [MQTT 5.0, 3.1.3.2]
const WILL_PROPERTIES = new Set([
  'willDelayInterval', 'payloadFormatIndicator', 'messageExpiryInterval', 'contentType',
  'responseTopic', 'correlationData', 'userProperties'
])

// Checks what mqtt-packet lets through: a repeated property, and one not allowed in a
// PUBLISH or a will, which would be forwarded to subscribers.
export function propertyError ({ cmd, properties, will }) {
  const name = cmd.toUpperCase()
  return checkProperties(properties, name, cmd === 'publish' ? PUBLISH_PROPERTIES : null) ??
    checkProperties(will?.properties, `${name} will`, WILL_PROPERTIES)
}

function checkProperties (properties, where, allowed) {
  for (const name in properties) {
    // mqtt-packet turns a repeated property into an array (a falsy first value is overwritten
    // instead). Only User Property may repeat; it parses to an object and so never matches.
    if (Array.isArray(properties[name])) {
      return { error: new Error(`repeated ${name} property in ${where}`), reasonCode: ReasonCodes.PROTOCOL_ERROR }
    }
    if (allowed && !allowed.has(name)) {
      // [MQTT 5.0, 2.2.2.2] an identifier not valid for the packet type is a Malformed Packet;
      // Subscription Identifier is valid in a PUBLISH, just not from a client
      const reasonCode = allowed === PUBLISH_PROPERTIES && name === 'subscriptionIdentifier'
        ? ReasonCodes.PROTOCOL_ERROR
        : ReasonCodes.MALFORMED_PACKET
      return { error: new Error(`${name} property is not allowed in ${where}`), reasonCode }
    }
  }
}

// [MQTT-3.1.2-6] drop a session's QoS 2 dedup store and its receive window. Feature-detected for persistences
// predating cleanIncoming, and a synchronous throw becomes a rejection.
export function cleanIncoming (persistence, client) {
  client.broker._inboundWindows.delete(client.id)
  return Promise.resolve()
    .then(() => typeof persistence.cleanIncoming === 'function' && persistence.cleanIncoming(client))
}

// MQTT 5.0 Request Problem Information [MQTT-3.1.2-29]: build the `properties`
// block carrying a Reason String for an outgoing ACK. Currently the PUBACK /
// PUBREC error path uses it; it's the single gate to route any other ACK's
// Reason String through as they adopt one. Returns undefined — so no properties
// block is emitted — for non-v5 clients, when there is no reason string, or when
// the client set Request Problem Information to false (it then must not receive a
// Reason String or User Properties on packets other than PUBLISH/CONNACK/DISCONNECT).
export function ackProperties (client, reasonString) {
  if (client.version !== 5 || !reasonString || client._requestProblemInformation === false) {
    return undefined
  }
  return { reasonString }
}

// Node clamps setTimeout delays above 2^31-1 ms (~24.8 days) to 1 ms, firing
// almost immediately. MQTT 5.0 session-expiry / will-delay intervals are uint32
// seconds (up to ~136 years), so a raw setTimeout would wipe long-lived sessions
// and fire delayed wills early.
export const MAX_TIMEOUT_MS = 2147483647

// Arms a timer that survives delays beyond setTimeout's cap by re-arming in
// chunks. Returns a handle whose clear() cancels whichever chunk is pending.
export function armLongTimer (delayMs, onFire) {
  // Guard against a stray non-finite/negative delay: setTimeout(NaN) coerces to
  // 0 and the re-arm math (NaN - NaN) would fire onFire immediately — a timer
  // that silently fires "now" instead of in the future is a bad failure mode.
  if (!Number.isFinite(delayMs)) {
    throw new TypeError('armLongTimer: delayMs must be a finite number')
  }
  delayMs = Math.max(0, delayMs)
  let timer
  const schedule = (remaining) => {
    const chunk = Math.min(remaining, MAX_TIMEOUT_MS)
    timer = setTimeout(() => {
      const left = remaining - chunk
      if (left > 0) {
        schedule(left)
      } else {
        onFire()
      }
    }, chunk)
    if (typeof timer.unref === 'function') timer.unref()
  }
  schedule(delayMs)
  return { clear () { clearTimeout(timer) } }
}

// MQTT remaining-length is a Variable Byte Integer encoded in 1-4 bytes; each
// added byte covers a 7-bit larger range. These are the value breakpoints at
// which the field grows by one byte. [MQTT-2.2.3]
const REMAINING_LENGTH_2_BYTES = 128 // 2^7
const REMAINING_LENGTH_3_BYTES = 16384 // 2^14
const REMAINING_LENGTH_4_BYTES = 2097152 // 2^21

// Total wire size of a packet from its parsed remaining-length: fixed header
// byte (1) + the remaining-length field bytes + the remaining length itself.
export function packetWireSize (remaining) {
  remaining = remaining || 0
  let lengthBytes = 1
  if (remaining >= REMAINING_LENGTH_2_BYTES) lengthBytes = 2
  if (remaining >= REMAINING_LENGTH_3_BYTES) lengthBytes = 3
  if (remaining >= REMAINING_LENGTH_4_BYTES) lengthBytes = 4
  return 1 + lengthBytes + remaining
}

// The routing libraries (mqemitter and the persistence trie) are backed by
// qlobber, which splits a topic on '/' and throws `too many words` once the
// number of levels exceeds its `max_words` limit (default 100). That throw is
// synchronous and uncaught, so a single deeply nested topic would crash the
// broker. We mirror qlobber's level count here (levels === split('/').length)
// to reject such topics before they reach qlobber. The '/' separator is the
// mqemitter/aedes-persistence default and is not configurable through aedes.
// Non-string topics have no level count; return 0 so the caller's own empty/
// invalid-topic checks handle them instead of this throwing a TypeError.
export function topicLevelCount (topic) {
  if (typeof topic !== 'string') return 0
  let levels = 1
  for (let i = 0; i < topic.length; i++) {
    if (topic.charCodeAt(i) === 47) levels++ // '/'
  }
  return levels
}

// Will Delay Interval is for the broker only and is not a PUBLISH property [MQTT 5.0, 3.3.2.3].
export function willToPublish (will) {
  if (will.properties?.willDelayInterval === undefined) return will
  const { willDelayInterval, ...properties } = will.properties
  return { ...will, properties }
}

// a Topic Name (PUBLISH, Will Topic) has no wildcards [MQTT-4.7.1-1] and is
// non-empty [MQTT-4.7.3-1]; depth is bounded as in validateTopic below
export function validateTopicName (topic, message, maxTopicLevels) {
  if (topic.length === 0) {
    return new Error('empty topic not allowed in ' + message)
  }
  if (topic.indexOf('#') > -1) {
    return new Error('# is not allowed in ' + message)
  }
  if (topic.indexOf('+') > -1) {
    return new Error('+ is not allowed in ' + message)
  }
  if (topicLevelCount(topic) > maxTopicLevels) {
    return new Error('topic has too many levels')
  }
}

export function validateTopic (topic, message, maxTopicLevels) {
  if (!topic || topic.length === 0) { // [MQTT-3.8.3-3]
    return new Error('impossible to ' + message + ' to an empty topic')
  }

  // Reject deeply nested topics at the protocol boundary, before any
  // persistence side-effect or qlobber call. See topicLevelCount above.
  if (maxTopicLevels && topicLevelCount(topic) > maxTopicLevels) {
    return new Error('topic has too many levels')
  }

  const end = topic.length - 1
  const endMinus = end - 1
  const slashInPreEnd = endMinus > 0 && topic.charCodeAt(endMinus) !== 47

  for (let i = 0; i < topic.length; i++) {
    switch (topic.charCodeAt(i)) {
      case 35: { // #
        const notAtTheEnd = i !== end
        if (notAtTheEnd || slashInPreEnd) {
          return new Error('# is only allowed in ' + message + ' in the last position')
        }
        break
      }
      case 43: { // +
        const pastChar = i < end - 1 && topic.charCodeAt(i + 1) !== 47
        const preChar = i > 1 && topic.charCodeAt(i - 1) !== 47
        if (pastChar || preChar) {
          return new Error('+ is only allowed in ' + message + ' between /')
        }
        break
      }
    }
  }
}

// [MQTT-4.7.2-1] a filter starting with a wildcard does not match a `$` topic.
export function topicMatches (filter, topic) {
  if (filter === topic) return true
  if (topic[0] === '$' && filter[0] !== '$') return false
  const filterLevels = filter.split('/')
  const topicLevels = topic.split('/')
  for (let i = 0; i < filterLevels.length; i++) {
    const level = filterLevels[i]
    if (level === '#') return true
    if (i >= topicLevels.length) return false
    if (level !== '+' && level !== topicLevels[i]) return false
  }
  return filterLevels.length === topicLevels.length
}

// [MQTT-3.3.5-1] `qos` capped at the highest QoS granted to a filter matching `topic`; uncapped if none match.
// skipNoLocal: ignore no-local subscriptions, which never deliver the client's own publish [MQTT-3.8.3-3]
export function cappedQoS (subscriptions, topic, qos, skipNoLocal = false) {
  let max = -1
  const exact = subscriptions[topic]
  if (exact && !(skipNoLocal && exact.nl)) max = exact.qos || 0
  for (const filter in subscriptions) {
    if (max >= qos) return qos
    const sub = subscriptions[filter]
    if (skipNoLocal && sub.nl) continue
    const granted = sub.qos || 0
    if (granted > max && topicMatches(filter, topic)) max = granted
  }
  return max < 0 || max > qos ? qos : max
}

// true if a QoS 1 or 2 subscription without no-local matches `topic`: the client's own message is then sent from its stored copy
export function queuesOwnPublish (subscriptions, topic) {
  for (const filter in subscriptions) {
    const sub = subscriptions[filter]
    if (sub.qos > 0 && !sub.nl && topicMatches(filter, topic)) return true
  }
  return false
}

// cappedQoS for a message delivered to `client`. Every matching filter asks for it in turn, so the last answer is kept.
export function grantedQoS (client, packet) {
  const { brokerId, brokerCounter, topic, qos } = packet
  const last = client._lastGrant
  // a packet emitted on `mq` directly may have no brokerId
  if (brokerId && last.brokerCounter === brokerCounter && last.brokerId === brokerId && last.topic === topic) return last.qos
  const granted = cappedQoS(client.subscriptions, topic, qos, packet.clientId === client.id)
  last.brokerId = brokerId
  last.brokerCounter = brokerCounter
  last.topic = topic
  last.qos = granted
  return granted
}

export function through (transform) {
  return new Transform({
    objectMode: true,
    transform
  })
}

export function runFall (fns) {
  // run functions in fastfall style, only need the single argument function
  return function (arg, cb) {
    let i = 0
    const ctx = this
    function next (err, nextarg) {
      if (err || i === fns.length) {
        if (typeof cb === 'function') {
          cb.call(ctx, err, nextarg)
        }
        return
      }
      const fn = fns[i++]
      fn.call(ctx, nextarg, next)
    }
    next(null, arg)
  }
}

export function runSeries (state, actions, packet, done) {
  // runSeries runs functions in fastseries style
  done = (done || noop).bind(state)
  let i = 0
  function next (err) {
    if (err || i === actions.length) return done(err)
    actions[i++].call(state, packet, next)
  }
  next()
}

export function runParallel (state, fn, items, done) {
  // runParallel runs fn over every item in fastparallel style: fan them all
  // out concurrently and invoke done once — on the first error, or after all
  // have completed. Used instead of Promise.all(items.map(...)) so we don't
  // allocate a promise per item on the (control-path) subscribe/unsubscribe.
  done = (done || noop).bind(state)
  let remaining = items.length
  if (remaining === 0) return done()
  let finished = false
  function cb (err) {
    if (finished) return
    if (err) {
      finished = true
      return done(err)
    }
    if (--remaining === 0) {
      finished = true
      done()
    }
  }
  for (let i = 0; i < items.length; i++) {
    fn.call(state, items[i], cb)
  }
}

// One client's SUBSCRIBE and UNSUBSCRIBE (wire packets and server-side calls) run
// one at a time, in arrival order, as in Mosquitto, EMQX and VerneMQ; other packet
// types are not queued. `task(finished)` does the work and `done` gets its result.
// Jobs not yet started when the client closes get `dropped()` instead. The jobs
// form a linked list, so a client that keeps sending never grows it past what is
// waiting.
export function queueSubscriptionJob (client, task, done, dropped) {
  if (client.closed) return dropped()
  const job = { task, done, dropped, next: null }
  if (client._subscriptionJobsTail) {
    client._subscriptionJobsTail.next = job
  } else {
    client._subscriptionJobs = job
  }
  client._subscriptionJobsTail = job
  if (!client._subscriptionJobsRunning) runSubscriptionJobs(client)
}

function runSubscriptionJobs (client) {
  client._subscriptionJobsRunning = true
  // a loop rather than recursion: jobs that finish synchronously must not grow the stack.
  // After close the list is empty and stays so (queueSubscriptionJob refuses new jobs).
  while (client._subscriptionJobs) {
    const job = client._subscriptionJobs
    client._subscriptionJobs = job.next
    if (!job.next) client._subscriptionJobsTail = null
    let state = 'running' // then 'sync' or 'async' once finished
    function finished (err) {
      if (state !== 'running' && state !== 'pending') return // a second call is ignored
      const async = state === 'pending'
      state = async ? 'async' : 'sync'
      try {
        job.done(err)
      } finally {
        if (async) runSubscriptionJobs(client)
      }
    }
    try {
      job.task(finished)
    } catch (err) {
      // a throwing task (e.g. a synchronous authorizeSubscribe) fails its own job only
      if (state === 'running') {
        finished(err)
      } else {
        // the job already finished and its callback threw: keep the queue moving
        if (state === 'sync') process.nextTick(runSubscriptionJobs, client)
        throw err
      }
    }
    if (state === 'running') {
      state = 'pending'
      return
    }
  }
  client._subscriptionJobsRunning = false
}

export function dropSubscriptionJobs (client) {
  let job = client._subscriptionJobs
  client._subscriptionJobs = null
  client._subscriptionJobsTail = null
  for (; job; job = job.next) {
    // not now: a callback that throws must not stop close() halfway
    setImmediate(job.dropped)
  }
}

export function once (fn) {
  let called = false
  return function (err) {
    /* c8 ignore next -- guard against double-callback in async error paths */
    if (called) return
    called = true
    fn(err)
  }
}

/**
 * Async generator that groups items from a readable into batches.
 * Note: `fn(chunk)` is invoked eagerly for each item in the batch and
 * the generator yields an array of the results (often promises). Callers
 * must `await Promise.all(batch)` to apply backpressure before proceeding
 * to the next yielded batch.
 */
export async function * batch (readable, fn, batchSize) {
  let chunks = []
  for await (const chunk of readable) {
    chunks.push(fn(chunk))
    if (chunks.length === batchSize) {
      yield chunks
      chunks = []
    }
  }
  // if chunks is half full when the iterator ends
  if (chunks.length > 0) {
    yield chunks
  }
}

export const $SYS_PREFIX = '$SYS/'
