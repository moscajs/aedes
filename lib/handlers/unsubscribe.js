import write from '../write.js'
import { validateTopic, $SYS_PREFIX, runParallel, once } from '../utils.js'

class UnSubAck {
  constructor (packet) {
    this.cmd = 'unsuback'
    this.messageId = packet.messageId // [MQTT-3.10.4-4]
  }
}

class UnsubscribeState {
  constructor (client, packet, finish) {
    this.client = client
    this.packet = packet
    this.finish = finish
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

  const state = new UnsubscribeState(client, packet, done)
  // now, not after the store write: a SUBSCRIBE pipelined behind must find them gone
  const claimed = claimSubscriptions(client, unsubscriptions)
  for (const [topic] of claimed) state.removed.push(topic)

  // [MQTT-3.10.4-1]: a filter the client does not hold needs no further processing,
  // so only held filters, and those whose SUBSCRIBE is still in flight, reach the store
  let inFlight = []
  let stored = []
  if (packet.messageId !== undefined && !client.clean) {
    inFlight = unsubscriptions.filter(topic => client._pendingSubscriptions.has(topic))
    stored = [...new Set(state.removed.concat(inFlight))]
  }
  const removeStored = stored.length > 0
  // slot 1: unrouting the claimed filters; slot 2: the store removal, then unrouting in-flight filters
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
    broker.persistence.removeSubscriptions(client, stored)
      .then(() => unsubscribeInFlight.call(state, inFlight, settled), done)
  }
}

// an in-flight SUBSCRIBE was received before the UNSUBSCRIBE, so it is live by now: take it out too
function unsubscribeInFlight (inFlight, settled) {
  const claimedInFlight = claimSubscriptions(this.client, inFlight)
  const reported = new Set(this.removed)
  for (const [topic] of claimedInFlight) {
    // a held filter re-subscribed in flight is unrouted twice but reported once
    if (!reported.has(topic)) {
      reported.add(topic)
      this.removed.push(topic)
    }
  }
  runParallel(this, doUnsubscribe, claimedInFlight, settled)
}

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
    write(client, new UnSubAck(packet),
      done)
  } else {
    done()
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
}

function noop () { }

export default handleUnsubscribe
