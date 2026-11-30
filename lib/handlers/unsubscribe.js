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

  // take held filters out and unroute them now, not after the store write: a
  // SUBSCRIBE pipelined behind this packet must find them gone, or its filter
  // ends up stored but neither live nor counted; unrouting at once also keeps
  // delivery from outliving the entry that holds the granted QoS
  const claimed = claimSubscriptions(client, unsubscriptions)
  const state = new UnsubscribeState(client, packet, done)
  const removeStored = packet.messageId !== undefined && !client.clean
  let waiting = removeStored ? 2 : 1
  let failed = null
  function settled (err) {
    failed ??= err || null
    if (--waiting === 0) {
      completeUnsubscribe.call(state, failed)
    }
  }

  // Use the callback-based runParallel instead of Promise.all(unsubscriptions.map(...))
  // — see subscribe.js: avoids allocating a promise per topic on the control path.
  runParallel(state, doUnsubscribe, claimed, settled)
  if (removeStored) {
    broker.persistence.removeSubscriptions(client, unsubscriptions)
      .then(() => settled(), settled)
  }
}

function claimSubscriptions (client, unsubscriptions) {
  const claimed = []
  for (let i = 0; i < unsubscriptions.length; i++) {
    const topic = unsubscriptions[i]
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

  if ((!client.closed || client.clean === true) && packet.unsubscriptions.length > 0) {
    client.broker.emit('unsubscribe', packet.unsubscriptions, client)
    client.broker.publish({
      topic: $SYS_PREFIX + client.broker.id + '/new/unsubscribes',
      payload: Buffer.from(JSON.stringify({
        clientId: client.id,
        subs: packet.unsubscriptions
      }), 'utf8')
    }, noop)
  }
}

function noop () { }

export default handleUnsubscribe
