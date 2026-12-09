import write from '../write.js'
import { validateTopic, $SYS_PREFIX, runParallel, once, noop, ackProperties } from '../utils.js'
import { ReasonCodes } from '../constants.js'

class UnSubAck {
  constructor (packet, granted, client) {
    this.cmd = 'unsuback'
    this.messageId = packet.messageId // [MQTT-3.10.4-4]
    // MQTT 5.0 UNSUBACK carries a reason code per unsubscription (required by
    // the v5 wire format). Ignored when serializing for v3/v4.
    this.granted = granted
    // [#823] Reason String when at least one topic filter had no matching
    // subscription — the per-topic codes already convey it; this adds
    // human-readable diagnostics (gated by Request Problem Information).
    if (granted.some(code => code === ReasonCodes.NO_SUBSCRIPTION_EXISTED)) {
      const properties = ackProperties(client, 'no subscription existed for one or more topic filters')
      if (properties) this.properties = properties
    }
  }
}

class UnsubscribeState {
  constructor (client, packet, finish, granted) {
    this.client = client
    this.packet = packet
    this.finish = finish
    this.granted = granted
    this.removed = []
  }
}

function handleUnsubscribe (client, packet, finish) {
  const done = once(finish)
  const broker = client.broker
  const unsubscriptions = packet.unsubscriptions
  let err

  for (let i = 0; i < unsubscriptions.length; i++) {
    err = validateTopic(unsubscriptions[i], 'UNSUBSCRIBE', broker.maxTopicLevels)
    if (err) {
      return done(err)
    }
  }

  // v5 reason code per filter, read before the claim below removes them. [MQTT-3.11.3]
  const granted = unsubscriptions.map(topic =>
    client.subscriptions[topic] !== undefined ? ReasonCodes.SUCCESS : ReasonCodes.NO_SUBSCRIPTION_EXISTED)
  const state = new UnsubscribeState(client, packet, done, granted)
  // claimed now, so nothing is delivered for them while the store removal runs
  const claimed = claimSubscriptions(client, unsubscriptions)
  for (const [topic] of claimed) state.removed.push(topic)

  // [MQTT-3.10.4-1]: only held filters go on. Only a client UNSUBSCRIBE on a persistent session touches the store.
  const removeStored = packet.messageId !== undefined && !client.clean && claimed.length > 0
  let waiting = removeStored ? 2 : 1
  let failed = null
  function settled (err) {
    if (err) failed = err
    if (--waiting === 0) {
      completeUnsubscribe.call(state, failed)
    }
  }

  // Use the callback-based runParallel instead of Promise.all(unsubscriptions.map(...))
  // — see subscribe.js: avoids allocating a promise per topic on the control path.
  runParallel(state, doUnsubscribe, claimed, settled)
  if (removeStored) {
    // a store failure closes the client: report it once, with no UNSUBACK
    broker.persistence.removeSubscriptions(client, state.removed)
      .then(() => settled(), done)
  }
}

// a repeated filter is claimed once: the first copy deletes it
function claimSubscriptions (client, topics) {
  const claimed = []
  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i]
    const sub = client.subscriptions[topic]
    if (sub) {
      delete client.subscriptions[topic]
      client._subscriptionCount--
      claimed.push([topic, sub])
    }
  }
  return claimed
}

function doUnsubscribe ([topic, sub], done) {
  this.client.broker.unsubscribe(topic, sub.func, done)
}

function completeUnsubscribe (err) {
  const client = this.client
  const done = this.finish

  if (err) {
    client.emit('error', err)
    return done(err)
  }

  const packet = this.packet

  if (packet.messageId !== undefined) {
    write(client, new UnSubAck(packet, this.granted, client),
      done)
  }

  // report only filters actually removed, so unheld filters cause no $SYS fan-out (GHSA-c2x5-2w4r-hm72)
  if ((!client.closed || client.clean === true) && this.removed.length > 0) {
    client.broker.emit('unsubscribe', this.removed, client)
    client.broker.publish({
      topic: $SYS_PREFIX + client.broker.id + '/new/unsubscribes',
      payload: Buffer.from(JSON.stringify({
        clientId: client.id,
        subs: this.removed
      }), 'utf8')
    }, noop)
  }

  // without an UNSUBACK to wait for, finish after the events, so the next queued job emits after them
  if (packet.messageId === undefined) {
    done()
  }
}

export default handleUnsubscribe
