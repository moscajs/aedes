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

  // only packets (messageId) are capped; close() and server-side topic lists are trusted
  const max = broker.maxSubscriptions || Infinity
  if (packet.messageId !== undefined && unsubscriptions.length > max) {
    return done(new Error('maxSubscriptions exceeded: ' + max + ' topic filters in a single UNSUBSCRIBE'))
  }

  let err

  for (let i = 0; i < unsubscriptions.length; i++) {
    err = validateTopic(unsubscriptions[i], 'UNSUBSCRIBE', broker.maxTopicLevels)
    if (err) {
      return done(err)
    }
  }

  if (packet.messageId !== undefined) {
    if (client.clean) {
      return actualUnsubscribe(client, packet, unsubscriptions, done)
    }

    // [MQTT-3.10.4-1]: a filter the client does not hold needs no further processing.
    // One whose SUBSCRIBE is still in flight is held: that SUBSCRIBE was received first.
    const held = [...new Set(unsubscriptions.filter(sub => client.subscriptions[sub] || client._pendingSubscriptions.has(sub)))]
    if (held.length === 0) {
      return actualUnsubscribe(client, packet, held, done)
    }
    // walk only what persistence removed: a filter subscribed meanwhile must stay in both
    broker.persistence.removeSubscriptions(client, held)
      .then(() => actualUnsubscribe(client, packet, held, done), done)
  } else {
    actualUnsubscribe(client, packet, unsubscriptions, done)
  }
}

function actualUnsubscribe (client, packet, unsubscriptions, done) {
  const state = new UnsubscribeState(client, packet, done)
  // Use the callback-based runParallel instead of Promise.all(unsubscriptions.map(...))
  // — see subscribe.js: avoids allocating a promise per topic on the control path.
  runParallel(state, doUnsubscribe, unsubscriptions, (err) => {
    completeUnsubscribe.call(state, err)
  })
}

function doUnsubscribe (sub, done) {
  const client = this.client
  const broker = client.broker
  const s = client.subscriptions[sub]

  if (s) {
    // claim it now, as removal is async: a repeated or pipelined filter must not find it again.
    // On failure put it back, unless a SUBSCRIBE has meanwhile replaced it.
    const func = s.func
    delete client.subscriptions[sub]
    client._subscriptionCount--
    this.removed.push(sub)
    broker.unsubscribe(
      sub,
      func,
      (err) => {
        if (err && !client.subscriptions[sub]) {
          client.subscriptions[sub] = s
          client._subscriptionCount++
        }
        done(err)
      })
  } else {
    done()
  }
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

  // report only filters actually removed, so ghost filters cause no $SYS fan-out (GHSA-c2x5-2w4r-hm72)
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
