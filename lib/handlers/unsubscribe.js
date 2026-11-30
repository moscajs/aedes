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
    this.removed = new Set()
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
  for (const [topic] of claimed) state.removed.add(topic)

  // [MQTT-3.10.4-1]: only held filters, or those still being subscribed, need processing
  let inFlight = []
  let toUnstore = [...state.removed]
  if (packet.messageId !== undefined && !client.clean) {
    inFlight = unsubscriptions.filter(topic => client._pendingSubscriptions.has(topic))
    if (inFlight.length > 0) toUnstore = [...new Set(toUnstore.concat(inFlight))]
  } else {
    toUnstore = []
  }
  // completes once the claimed filters are unrouted and, with a store removal,
  // once that removal and the unrouting of in-flight filters are done
  let waiting = toUnstore.length > 0 ? 2 : 1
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
  if (toUnstore.length > 0) {
    // SUBSCRIBEs received after this point are newer than this UNSUBSCRIBE
    const lastSeq = client._subscribeSeq
    // a store failure closes the client: report it once, with no UNSUBACK
    broker.persistence.removeSubscriptions(client, toUnstore)
      .then(() => unsubscribeInFlight.call(state, inFlight, lastSeq, settled), done)
  }
}

// a SUBSCRIBE in flight when the UNSUBSCRIBE arrived is live by now: take it out too,
// but not one created by a SUBSCRIBE received after the UNSUBSCRIBE
function unsubscribeInFlight (inFlight, lastSeq, settled) {
  const claimedInFlight = claimSubscriptions(this.client, inFlight, lastSeq)
  // a Set keeps the first position: a held filter re-subscribed in flight is reported once
  for (const [topic] of claimedInFlight) this.removed.add(topic)
  runParallel(this, doUnsubscribe, claimedInFlight, settled)
}

function claimSubscriptions (client, topics, lastSeq = Infinity) {
  const claimed = []
  for (let i = 0; i < topics.length; i++) {
    const topic = topics[i]
    const sub = client.subscriptions[topic]
    if (sub && !(sub.seq > lastSeq)) {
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
  if ((!client.closed || client.clean === true) && this.removed.size > 0) {
    const removed = [...this.removed]
    client.broker.emit('unsubscribe', removed, client)
    client.broker.publish({
      topic: $SYS_PREFIX + client.broker.id + '/new/unsubscribes',
      payload: Buffer.from(JSON.stringify({
        clientId: client.id,
        subs: removed
      }), 'utf8')
    }, noop)
  }
}

function noop () { }

export default handleUnsubscribe
