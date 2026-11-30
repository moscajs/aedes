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

  // take held filters out now, before any await: a SUBSCRIBE pipelined behind this
  // packet must find them gone, or it is answered from an entry about to be removed
  // and its filter ends up stored but neither live nor counted
  const claimed = claimSubscriptions(client, unsubscriptions)

  if (packet.messageId !== undefined) {
    if (client.clean) {
      return actualUnsubscribe(client, packet, claimed, done)
    }

    broker.persistence.removeSubscriptions(client, unsubscriptions)
      .then(() => actualUnsubscribe(client, packet, claimed, done), (err) => {
        unclaimSubscriptions(client, claimed)
        done(err)
      })
  } else {
    actualUnsubscribe(client, packet, claimed, done)
  }
}

function claimSubscriptions (client, unsubscriptions) {
  const claimed = []
  for (let i = 0; i < unsubscriptions.length; i++) {
    const topic = unsubscriptions[i]
    const s = client.subscriptions[topic]
    if (s) {
      delete client.subscriptions[topic]
      client._subscriptionCount--
      claimed.push([topic, s])
    }
  }
  return claimed
}

// the store still holds them: put back what no SUBSCRIBE replaced, unroute the rest
function unclaimSubscriptions (client, claimed) {
  for (const [topic, s] of claimed) {
    if (client.subscriptions[topic]) {
      client.broker.unsubscribe(topic, s.func, noop)
    } else {
      client.subscriptions[topic] = s
      client._subscriptionCount++
    }
  }
}

function actualUnsubscribe (client, packet, claimed, done) {
  const state = new UnsubscribeState(client, packet, done)
  // Use the callback-based runParallel instead of Promise.all(unsubscriptions.map(...))
  // — see subscribe.js: avoids allocating a promise per topic on the control path.
  runParallel(state, doUnsubscribe, claimed, (err) => {
    completeUnsubscribe.call(state, err)
  })
}

function doUnsubscribe ([topic, s], done) {
  const client = this.client
  client.broker.unsubscribe(topic, s.func, (err) => {
    if (err) {
      unclaimSubscriptions(client, [[topic, s]])
    }
    done(err)
  })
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
