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

  // a client holds at most maxSubscriptions filters; only packets (messageId) are capped, not close() or server calls
  const maxSubscriptions = broker.maxSubscriptions
  if (packet.messageId !== undefined && maxSubscriptions > 0 && packet.unsubscriptions.length > maxSubscriptions) {
    return done(new Error('maxSubscriptions exceeded: ' + maxSubscriptions + ' topic filters in a single UNSUBSCRIBE'))
  }

  // a repeated filter would pass the subscriptions lookup once per copy before the async delete
  const unsubscriptions = packet.unsubscriptions.length > 1
    ? [...new Set(packet.unsubscriptions)]
    : packet.unsubscriptions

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

    broker.persistence.removeSubscriptions(client, unsubscriptions)
      .then(() => actualUnsubscribe(client, packet, unsubscriptions, done), done)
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
    // claim it now: the broker removal is async, and a pipelined UNSUBSCRIBE must not find it again
    delete client.subscriptions[sub]
    this.removed.push(sub)
    broker.unsubscribe(
      sub,
      s.func,
      (err) => {
        if (err && !client.subscriptions[sub]) {
          client.subscriptions[sub] = s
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
