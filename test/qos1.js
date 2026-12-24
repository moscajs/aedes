import { test } from 'node:test'
import { once } from 'node:events'
import {
  checkNoPacket,
  connect,
  createAndConnect,
  createPubSub,
  delay,
  nextPacket,
  nextPacketWithTimeOut,
  publish,
  setup,
  subscribe,
  subscribeMultiple,
  withTimeout,
} from './helper.js'
import { Aedes } from '../aedes.js'

test('publish QoS 1', async (t) => {
  t.plan(1)

  const s = await createAndConnect(t)
  const expected = {
    cmd: 'puback',
    messageId: 42,
    qos: 0,
    dup: false,
    length: 2,
    retain: false,
    payload: null,
    topic: null
  }

  s.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  const packet = await nextPacket(s)
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
})

test('publish QoS 1 throws error', async (t) => {
  t.plan(1)

  const s = await createAndConnect(t)

  s.broker.persistence.subscriptionsByTopic = async () => {
    throw new Error('Throws error')
  }

  s.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  const [err] = await once(s.broker, 'error')
  t.assert.equal(err.message, 'Throws error', 'Throws error')
})

test('publish QoS 1 throws error on write', async (t) => {
  t.plan(2)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)

  s.broker.on('client', (client) => {
    client.connected = false
    client.connecting = false

    s.inStream.write({
      cmd: 'publish',
      topic: 'hello',
      payload: 'world',
      qos: 1,
      messageId: 42
    })
  })

  connect(s, { noWait: true }) // don't wait for connect to complete

  const [client, err] = await once(broker, 'clientError')
  t.assert.ok(client)
  t.assert.equal(err.message, 'connection closed', 'throws error')
})

test('publish QoS 1 and check offline queue', async (t) => {
  t.plan(14)

  const subscriberClient = {
    id: 'abcde'
  }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    publisher: { clean: false },
    subscriber: { clean: false, clientId: subscriberClient.id }
  })

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    qos: 1,
    dup: false,
    retain: false
  }
  const expectedAck = {
    cmd: 'puback',
    retain: false,
    qos: 0,
    dup: false,
    length: 2,
    messageId: 10,
    topic: null,
    payload: null
  }
  const sent = {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 10,
    retain: false,
    dup: false
  }
  const queue = []
  await subscribe(t, subscriber, 'hello', 1)
  const puback = await publish(t, publisher, sent)
  t.assert.deepEqual(structuredClone(puback), expectedAck, 'ack packet must match')
  sent.payload = 'world2world'
  await publish(t, publisher, sent)
  for (let i = 0; i < 2; i++) {
    const packet = await nextPacket(subscriber)
    queue.push(packet)
    delete packet.payload
    delete packet.length
    t.assert.ok(packet.messageId, 'messageId is assigned a value')
    t.assert.ok(packet.messageId !== 10, 'messageId should be unique')
    expected.messageId = packet.messageId
    t.assert.deepEqual(structuredClone(packet), expected, 'publish packet must match')
  }

  for (const packet of queue) {
    const origPacket = await broker.persistence.outgoingClearMessageId(subscriberClient, packet)
    if (origPacket) {
      delete origPacket.brokerId
      delete origPacket.brokerCounter
      delete origPacket.payload
      delete origPacket.messageId
      delete sent.payload
      delete sent.messageId
      t.assert.deepEqual(origPacket, sent, 'origPacket must match')
    }
  }
})

test('publish QoS 1 and empty offline queue', async (t) => {
  t.plan(14)

  const subscriberClient = {
    id: 'abcde'
  }

  const { broker, publisher, subscriber } = await createPubSub(t, {
    publisher: { clean: false },
    subscriber: { clean: false, clientId: subscriberClient.id }
  })

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    qos: 1,
    dup: false,
    retain: false
  }
  const expectedAck = {
    cmd: 'puback',
    retain: false,
    qos: 0,
    dup: false,
    length: 2,
    messageId: 10,
    topic: null,
    payload: null
  }
  const sent = {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 10,
    retain: false,
    dup: false
  }
  const queue = []
  await subscribe(t, subscriber, 'hello', 1)
  const puback = await publish(t, publisher, sent)
  t.assert.deepEqual(structuredClone(puback), expectedAck, 'ack packet must match')
  sent.payload = 'world2world'
  await publish(t, publisher, sent)
  for (let i = 0; i < 2; i++) {
    const packet = await nextPacket(subscriber)
    queue.push(packet)
    delete packet.payload
    delete packet.length
    t.assert.ok(packet.messageId, 'messageId is assigned a value')
    t.assert.ok(packet.messageId !== 10, 'messageId should be unique')
    expected.messageId = packet.messageId
    t.assert.deepEqual(structuredClone(packet), expected, 'publish packet must match')
  }
  await new Promise(resolve => {
    broker.clients[subscriberClient.id].emptyOutgoingQueue(resolve)
  })

  for (const packet of queue) {
    const origPacket = await broker.persistence.outgoingClearMessageId(subscriberClient, packet)
    t.assert.equal(!!origPacket, false, 'Packet has been removed')
  }
})

test('subscribe QoS 1', async (t) => {
  t.plan(6)

  const { publisher, subscriber } = await createPubSub(t)
  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    dup: false,
    length: 14,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 1)
  publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })
  const packet = await nextPacket(subscriber)
  subscriber.inStream.write({
    cmd: 'puback',
    messageId: packet.messageId
  })
  t.assert.ok(packet.messageId !== 42, 'messageId must differ')
  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
})

test('subscribe QoS 0, but publish QoS 1', async (t) => {
  t.plan(5)

  const { publisher, subscriber } = await createPubSub(t)
  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 0,
    dup: false,
    length: 12,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 0)

  publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  const packet = await nextPacket(subscriber)
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
})

test('restore QoS 1 subscriptions not clean', async (t) => {
  t.plan(7)

  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    dup: false,
    length: 14,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()
  const subscriber2 = setup(broker)
  const connack = await connect(subscriber2, { connect: { clean: false, clientId: 'abcde' } })
  t.assert.equal(connack.sessionPresent, true, 'session present is set to true')
  await publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  const packet = await nextPacket(subscriber2)
  subscriber2.inStream.write({
    cmd: 'puback',
    messageId: packet.messageId
  })
  t.assert.ok(packet.messageId !== 42, 'messageId must differ')
  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
})

test('restore multiple QoS 1 subscriptions not clean w/ authorizeSubscribe', async (t) => {
  t.plan(11)

  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })

  const expected = {
    cmd: 'publish',
    topic: 'foo',
    payload: Buffer.from('bar'),
    qos: 1,
    dup: false,
    length: 10,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 1)
  await subscribe(t, subscriber, 'foo', 1)
  subscriber.inStream.end()
  broker.authorizeSubscribe = (client, sub, done) => {
    done(null, sub.topic === 'hello' ? 123 : sub)
  }
  const subscriber2 = setup(broker)
  const connack = await connect(subscriber2, { connect: { clean: false, clientId: 'abcde' } })
  t.assert.equal(connack.sessionPresent, true, 'session present is set to true')
  publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })
  publish(t, publisher, {
    cmd: 'publish',
    topic: 'foo',
    payload: 'bar',
    qos: 1,
    messageId: 48
  })

  const packet = await nextPacket(subscriber2)
  subscriber.inStream.write({
    cmd: 'puback',
    messageId: packet.messageId
  })
  t.assert.ok((packet.messageId !== 48), 'messageId must differ')
  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
})

// aedes sends the QoS 1 PUBACK before it finishes the offline enqueue; the
// broker 'publish' event fires after enqueueOffline
function published (broker, topic) {
  return new Promise(resolve => {
    function onPublish (packet) {
      if (packet.topic !== topic) return
      broker.off('publish', onPublish)
      resolve()
    }
    broker.on('publish', onPublish)
  })
}

test('does not buffer nor deliver offline QoS 1 for a denied filter in a mixed SUBSCRIBE (GHSA-mc7q-4fqm-xcc7)', async (t) => {
  const opts = { clean: false, clientId: 'abcde' }
  const allowedTopic = 'a/public'
  const deniedTopic = 'b/secret'
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  broker.authorizeSubscribe = (client, sub, cb) => {
    if (sub.topic === deniedTopic) {
      return cb(null, null)
    }
    return cb(null, sub)
  }

  await subscribeMultiple(t, subscriber, [
    { topic: allowedTopic, qos: 1 },
    { topic: deniedTopic, qos: 1 }
  ], [1, 128])

  const stored = await broker.persistence.subscriptionsByClient({ id: 'abcde' })
  t.assert.deepEqual(
    stored.map(s => ({ topic: s.topic, qos: s.qos })),
    [{ topic: allowedTopic, qos: 1 }],
    'denied filter must not persist'
  )
  const deniedMatched = await broker.persistence.subscriptionsByTopic(deniedTopic)
  t.assert.deepEqual(deniedMatched, [], 'denied filter must not be in the offline matcher')

  subscriber.inStream.end()
  await delay(50)

  const allowedProcessed = published(broker, allowedTopic)
  const deniedProcessed = published(broker, deniedTopic)
  await publish(t, publisher, {
    cmd: 'publish',
    topic: allowedTopic,
    payload: 'allowed-payload',
    qos: 1,
    messageId: 42
  })
  await publish(t, publisher, {
    cmd: 'publish',
    topic: deniedTopic,
    payload: 'secret-payload',
    qos: 1,
    messageId: 43
  })
  await allowedProcessed
  await deniedProcessed

  const outgoing = await broker.persistence.outgoingStream({ id: 'abcde' }).toArray()
  t.assert.deepEqual(
    outgoing.map(p => ({ topic: p.topic, payload: p.payload.toString() })),
    [{ topic: allowedTopic, payload: 'allowed-payload' }],
    'denied topic must not be queued offline'
  )

  const subscriber2 = setup(broker)
  const connack = await connect(subscriber2, { connect: opts })
  t.assert.equal(connack.sessionPresent, true, 'session present is set to true')

  const packet = await nextPacket(subscriber2)
  t.assert.equal(packet.topic, allowedTopic, 'allowed topic must be delivered')
  t.assert.equal(packet.payload.toString(), 'allowed-payload', 'allowed payload must be delivered')
  subscriber2.inStream.write({ cmd: 'puback', messageId: packet.messageId })

  await checkNoPacket(t, subscriber2, 10)
})

test('denial on session restore removes the stored filter', async (t) => {
  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  await subscribe(t, subscriber, 'hello', 1)
  await subscribe(t, subscriber, 'kept', 1)
  subscriber.inStream.end()
  await delay(50)

  // the grant on 'hello' is revoked while the client is offline
  broker.authorizeSubscribe = (client, sub, cb) => cb(null, sub.topic === 'hello' ? null : sub)
  const subscriber2 = setup(broker)
  const connack = await connect(subscriber2, { connect: opts })
  t.assert.equal(connack.sessionPresent, true, 'session present is set to true')

  const stored = await broker.persistence.subscriptionsByClient({ id: 'abcde' })
  t.assert.deepEqual(stored.map(s => s.topic), ['kept'], 'only the denied filter must leave the store')

  // disconnect again: only the granted filter may queue offline
  subscriber2.inStream.end()
  await delay(50)
  for (const [topic, messageId] of [['hello', 42], ['kept', 43]]) {
    const processed = published(broker, topic)
    await publish(t, publisher, { cmd: 'publish', topic, payload: 'world', qos: 1, messageId })
    await processed
  }
  const outgoing = await broker.persistence.outgoingStream({ id: 'abcde' }).toArray()
  t.assert.deepEqual(outgoing.map(p => p.topic), ['kept'], 'revoked filter must not queue offline')
})

// [GHSA-x8rc-25gc-j3c3]
test('a rewrite on session restore replaces the stored filter', async (t) => {
  const opts = { clean: false, clientId: 'eve' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  await subscribe(t, subscriber, 'private/#', 1)
  await subscribe(t, subscriber, 'kept', 1)
  subscriber.inStream.end()
  await delay(50)

  // the rewrite is introduced while the client is offline
  broker.authorizeSubscribe = (client, sub, cb) =>
    cb(null, sub.topic === 'private/#' ? { topic: 'public/eve', qos: sub.qos } : sub)
  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })

  const stored = await broker.persistence.subscriptionsByClient({ id: 'eve' })
  t.assert.deepEqual(
    stored.map(({ topic, qos }) => ({ topic, qos })).sort((a, b) => a.topic.localeCompare(b.topic)),
    [{ topic: 'kept', qos: 1 }, { topic: 'public/eve', qos: 1 }],
    'the granted filter takes the place of the stored one'
  )

  subscriber2.inStream.end()
  await delay(50)
  for (const [topic, messageId] of [['private/x', 42], ['public/eve', 43]]) {
    const processed = published(broker, topic)
    await publish(t, publisher, { cmd: 'publish', topic, payload: 'world', qos: 1, messageId })
    await processed
  }
  const outgoing = await broker.persistence.outgoingStream({ id: 'eve' }).toArray()
  t.assert.deepEqual(outgoing.map(p => p.topic), ['public/eve'], 'only the granted filter may queue offline')
})

// `live` is what the first reconnect receives, `stored` what is left after it and after three
for (const { name, authorizer, live, stored: expected } of [
  {
    name: 'a plain prefix does not grow the stored filter',
    authorizer: (client, sub, cb) => cb(null, { topic: 'u/' + sub.topic, qos: sub.qos }),
    live: ['u/private/x', 'u/public/eve'],
    stored: [['private/#', 0], ['public/eve', 1]]
  },
  {
    name: 'an in-place plain prefix does not grow the stored filter',
    authorizer: (client, sub, cb) => { sub.topic = 'u/' + sub.topic; cb(null, sub) },
    live: ['u/private/x', 'u/public/eve'],
    stored: [['private/#', 0], ['public/eve', 1]]
  },
  {
    name: 'an in-place rewrite replaces the stored filter',
    authorizer: (client, sub, cb) => { if (sub.topic === 'private/#') sub.topic = 'granted'; cb(null, sub) },
    live: ['public/eve', 'granted'],
    stored: [['granted', 0], ['public/eve', 1]]
  },
  {
    name: 'two filters rewritten in place to one by an async hook leave that one stored',
    authorizer: (client, sub, cb) => { sub.topic = 'granted'; setImmediate(cb, null, sub) },
    live: ['granted'],
    stored: [['granted', 1]]
  },
  {
    name: 'a rewrite to a filter the session holds keeps its options',
    authorizer: (client, sub, cb) => cb(null, { topic: 'public/eve', qos: sub.qos }),
    live: ['public/eve'],
    stored: [['public/eve', 1]]
  },
  {
    name: 'a granted filter that would itself be denied is not stored',
    authorizer: (client, sub, cb) => {
      if (sub.topic === 'granted') return cb(null, null)
      cb(null, sub.topic === 'private/#' ? { topic: 'granted', qos: 1 } : sub)
    },
    live: ['public/eve', 'granted'],
    stored: [['public/eve', 1]]
  },
  {
    name: 'an error for the granted filter keeps the stored one',
    authorizer: (client, sub, cb) => {
      if (sub.topic === 'granted') return cb(new Error('auth backend down'))
      cb(null, sub.topic === 'private/#' ? { topic: 'granted', qos: 1 } : sub)
    },
    live: ['public/eve', 'granted'],
    stored: [['private/#', 0], ['public/eve', 1]]
  }
]) {
  test(`session restore: ${name}`, async (t) => {
    const opts = { clean: false, clientId: 'eve' }
    const { broker, subscriber } = await createPubSub(t, { subscriber: opts })
    await subscribe(t, subscriber, 'private/#', 0)
    await subscribe(t, subscriber, 'public/eve', 1)
    subscriber.inStream.end()
    await delay(20)

    const storedPairs = async () => (await broker.persistence.subscriptionsByClient({ id: 'eve' }))
      .map(({ topic, qos }) => [topic, qos]).sort((a, b) => a[0].localeCompare(b[0]))

    broker.authorizeSubscribe = authorizer
    for (let i = 0; i < 3; i++) {
      const s = setup(broker)
      await connect(s, { connect: { ...opts } })
      if (i === 0) {
        for (const topic of ['private/x', 'u/private/x', 'public/eve', 'u/public/eve', 'granted']) {
          await new Promise(resolve => broker.publish({ cmd: 'publish', topic, payload: 'x', qos: 0 }, resolve))
        }
        const received = []
        for (let packet; (packet = await nextPacketWithTimeOut(s, 20));) received.push(packet.topic)
        t.assert.deepEqual(received, live)
        // a later restore may clean up what this one got wrong
        t.assert.deepEqual(await storedPairs(), expected, 'stored after the first restore')
      }
      s.inStream.end()
      await delay(20)
    }
    t.assert.deepEqual(await storedPairs(), expected)
  })
}

test('session restore: a granted filter over maxTopicLevels does not replace the stored one', async (t) => {
  const opts = { clean: false, clientId: 'eve' }
  const { broker, subscriber } = await createPubSub(t, { subscriber: opts })
  broker.maxTopicLevels = 3
  await subscribe(t, subscriber, 'a/b/c', 1)
  subscriber.inStream.end()
  await delay(20)

  broker.authorizeSubscribe = (client, sub, cb) =>
    cb(null, sub.topic.startsWith('t/') ? sub : { topic: 't/' + sub.topic, qos: sub.qos })
  const clientError = withTimeout(once(broker, 'clientError'), 1000, [])
  await connect(setup(broker), { connect: opts, noWait: true })
  const [, err] = await clientError
  t.assert.match(err?.message ?? '', /too many levels/)
  const stored = await broker.persistence.subscriptionsByClient({ id: 'eve' })
  t.assert.deepEqual(stored.map(s => s.topic), ['a/b/c'])
})

test('a store error while replacing a filter rewritten on restore fails the CONNECT and keeps the filter', async (t) => {
  const opts = { clean: false, clientId: 'eve' }
  const { broker, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  await subscribe(t, subscriber, 'private/#', 1)
  subscriber.inStream.end()
  await delay(50)

  broker.authorizeSubscribe = (client, sub, cb) => cb(null, { topic: 'public/eve', qos: sub.qos })
  broker.persistence.addSubscriptions = async () => {
    throw new Error('store down')
  }
  const clientError = withTimeout(once(broker, 'clientError'), 1000, [])
  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts, noWait: true })
  const [, err] = await clientError
  t.assert.equal(err?.message, 'store down', 'store error must reach clientError')
  const stored = await broker.persistence.subscriptionsByClient({ id: 'eve' })
  t.assert.deepEqual(stored.map(s => s.topic), ['private/#'])
})

test('a denied re-SUBSCRIBE leaves the held filter intact', async (t) => {
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })

  await subscribe(t, subscriber, 'hello', 1)
  broker.authorizeSubscribe = (client, sub, cb) => cb(null, null)
  await subscribeMultiple(t, subscriber, [{ topic: 'hello', qos: 1 }], [128])

  const stored = await broker.persistence.subscriptionsByClient({ id: 'abcde' })
  t.assert.deepEqual(stored.map(s => s.topic), ['hello'], 'the held filter stays stored')

  await publish(t, publisher, { cmd: 'publish', topic: 'hello', payload: 'world', qos: 0 })
  const packet = await nextPacketWithTimeOut(subscriber, 1000)
  t.assert.equal(packet?.topic, 'hello', 'the live subscription keeps delivering')
})

test('an in-flight message for a filter denied on restore is still re-sent [MQTT-4.4.0-1]', async (t) => {
  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  await subscribe(t, subscriber, 'hello', 1)
  await publish(t, publisher, { cmd: 'publish', topic: 'hello', payload: 'world', qos: 1, messageId: 42 })
  const sent = await nextPacket(subscriber)
  subscriber.inStream.end()
  await delay(50)

  broker.authorizeSubscribe = (client, sub, cb) => cb(null, null)
  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })
  const packet = await nextPacketWithTimeOut(subscriber2, 1000)
  t.assert.equal(packet?.messageId, sent.messageId, 'the unacked PUBLISH is re-sent')
})

test('a PUBREL survives a restore denial [MQTT-4.4.0-1]', async (t) => {
  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  await subscribe(t, subscriber, 'hello', 2)
  await publish(t, publisher, { cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 42 })
  const sent = await nextPacket(subscriber)
  subscriber.inStream.write({ cmd: 'pubrec', messageId: sent.messageId })
  const pubrel = await nextPacket(subscriber)
  t.assert.equal(pubrel.cmd, 'pubrel')
  subscriber.inStream.end()
  await delay(50)

  broker.authorizeSubscribe = (client, sub, cb) => cb(null, null)
  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })
  const packet = await nextPacketWithTimeOut(subscriber2, 1000)
  t.assert.equal(packet?.cmd, 'pubrel', 'the PUBREL is re-sent')
  t.assert.equal(packet?.messageId, sent.messageId)
})

test('a store error while removing a filter denied on restore fails the CONNECT', async (t) => {
  const opts = { clean: false, clientId: 'abcde' }
  const { broker, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()
  await delay(50)

  broker.authorizeSubscribe = (client, sub, cb) => cb(null, null)
  broker.persistence.removeSubscriptions = async () => {
    throw new Error('store down')
  }
  const clientError = withTimeout(once(broker, 'clientError'), 1000, [])
  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts, noWait: true })
  const [, err] = await clientError
  t.assert.equal(err?.message, 'store down', 'store error must reach clientError')
})

test('stores the topic and qos the authorizer granted', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'abcde' } })
  s.broker.authorizeSubscribe = (client, sub, cb) => {
    sub.topic = 'foo'
    sub.qos = 1
    cb(null, sub)
  }

  await new Promise((resolve, reject) => {
    s.client.subscribe({ topic: 'bbb', qos: 0 }, err => err ? reject(err) : resolve())
  })

  const stored = await s.broker.persistence.subscriptionsByClient({ id: 'abcde' })
  t.assert.deepEqual(stored.map(({ topic, qos }) => ({ topic, qos })), [{ topic: 'foo', qos: 1 }])
})

test('stores the requested rh, rap and nl when the authorizer returns a new object', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'abcde' } })
  s.broker.authorizeSubscribe = (client, sub, cb) => cb(null, { topic: sub.topic, qos: sub.qos })

  await new Promise((resolve, reject) => {
    s.client.subscribe({ topic: 'hello', qos: 1, rh: 1, rap: true, nl: true }, err => err ? reject(err) : resolve())
  })

  const stored = await s.broker.persistence.subscriptionsByClient({ id: 'abcde' })
  t.assert.deepEqual(
    stored.map(({ topic, qos, rh, rap, nl }) => ({ topic, qos, rh, rap, nl })),
    [{ topic: 'hello', qos: 1, rh: 1, rap: true, nl: true }],
    'stored options must match the live subscription'
  )
})

test('remove stored subscriptions if connected with clean=true', async (t) => {
  t.plan(7)

  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()

  const subscriber2 = setup(broker)
  const connack = await connect(subscriber2, { connect: { clean: true, clientId: 'abcde' } })
  t.assert.equal(connack.sessionPresent, false, 'session present is set to false')
  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })
  subscriber2.inStream.end()

  const subscriber3 = setup(broker)
  const connack2 = await connect(subscriber3, { connect: { clean: false, clientId: 'abcde' } })
  t.assert.equal(connack2.sessionPresent, false, 'session present is set to false')
  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 43
  })
  await checkNoPacket(t, subscriber2, 10)
  await checkNoPacket(t, subscriber3, 10)
})

test('resend publish on non-clean reconnect QoS 1', async (t) => {
  t.plan(8)

  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  const subscriberClient = {
    id: opts.clientId
  }
  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    dup: false,
    length: 14,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()
  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })
  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world world',
    qos: 1,
    messageId: 42
  })
  const puback = await nextPacket(publisher)
  t.assert.equal(puback.cmd, 'puback')

  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })
  const packet = await nextPacket(subscriber2)
  subscriber2.inStream.write({
    cmd: 'puback',
    messageId: packet.messageId
  })
  t.assert.ok(packet.messageId !== 42, 'messageId must differ')
  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
  await delay(0) // give aedes the time to process the pubAck
  const stream = broker.persistence.outgoingStream(subscriberClient)
  const list = await stream.toArray()
  t.assert.equal(list.length, 1, 'should remain one item in queue')
  t.assert.deepEqual(list[0].payload, Buffer.from('world world'), 'packet must match')
})

test('resend many publish on non-clean reconnect QoS 1', async (t) => {
  t.plan(5)

  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  const total = publisher.inStream.writableHighWaterMark * 2
  let received = 0

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()

  for (let sent = 0; sent < total; sent++) {
    publisher.inStream.write({
      cmd: 'publish',
      topic: 'hello',
      payload: 'message-' + sent,
      qos: 1,
      messageId: 42 + sent
    })
  }

  await nextPacket(publisher)
  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })
  for await (const packet of subscriber2.outStream) {
    subscriber2.inStream.write({
      cmd: 'puback',
      messageId: packet.messageId
    })
    received++
    if (received === total) {
      break
    }
  }
  await checkNoPacket(t, subscriber2, 10) // just make sure there are not more packets
  t.assert.equal(received, total)
})

test('do not resend QoS 1 packets at each reconnect', async (t) => {
  t.plan(7)

  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    dup: false,
    length: 14,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()

  await publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })

  const packet = await nextPacket(subscriber2)
  subscriber2.inStream.end({
    cmd: 'puback',
    messageId: packet.messageId
  })

  t.assert.ok(packet.messageId !== 42, 'messageId must differ')
  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')

  const subscriber3 = setup(broker)
  await connect(subscriber3, { connect: opts })
  await checkNoPacket(t, subscriber3, 10)
})

test('do not resend QoS 1 packets if reconnect is clean', async (t) => {
  t.plan(5)

  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()

  await publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: { clean: true, clientId: 'abcde' } })
  await checkNoPacket(t, subscriber2, 10)
})

test('do not resend QoS 1 packets at reconnect if puback was received', async (t) => {
  t.plan(6)

  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    dup: false,
    length: 14,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 1)
  await publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  const packet = await nextPacket(subscriber)
  subscriber.inStream.end({
    cmd: 'puback',
    messageId: packet.messageId
  })

  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')

  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: { clean: false, clientId: 'abcde' } })
  await checkNoPacket(t, subscriber2, 10)
})

test('remove stored subscriptions after unsubscribe', async (t) => {
  t.plan(7)

  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })

  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.write({
    cmd: 'unsubscribe',
    messageId: 43,
    unsubscriptions: ['hello']
  })

  const packet = await nextPacket(subscriber)
  t.assert.deepStrictEqual(structuredClone(packet), {
    cmd: 'unsuback',
    messageId: 43,
    dup: false,
    length: 2,
    qos: 0,
    retain: false,
    payload: null,
    topic: null
  }, 'packet matches')

  subscriber.inStream.end()

  const subscriber2 = setup(broker)
  const connack = await connect(subscriber2, { connect: { clean: false, clientId: 'abcde' } })
  t.assert.equal(connack.sessionPresent, false, 'session present is set to false')
  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 43
  }, () => {
    subscriber.inStream.end()
  })

  await checkNoPacket(t, subscriber, 10)
  await checkNoPacket(t, subscriber2, 10)
})

test('upgrade a QoS 0 subscription to QoS 1', async (t) => {
  t.plan(8)

  const s = await createAndConnect(t)

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    length: 14,
    retain: false,
    dup: false
  }

  await subscribe(t, s, 'hello', 0)
  await subscribe(t, s, 'hello', 1)

  s.broker.publish({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1
  })

  const packet = await nextPacket(s)
  t.assert.ok(packet.messageId, 'has messageId')
  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet matches')
})

test('downgrade QoS 0 publish on QoS 1 subsciption', async (t) => {
  t.plan(4)

  const s = await createAndConnect(t)

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 0,
    length: 12,
    retain: false,
    dup: false
  }

  await subscribe(t, s, 'hello', 1)

  s.broker.publish({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 0
  })

  const packet = await nextPacket(s)
  t.assert.deepEqual(structuredClone(packet), expected, 'packet matches')
})

test('subscribe and publish QoS 1 in parallel', async (t) => {
  t.plan(5)

  const s = await createAndConnect(t)
  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 1,
    dup: false,
    length: 14,
    retain: false
  }

  s.broker.on('clientError', (client, err) => {
    console.log(err.stack)
    t.fail('no client error')
  })

  s.inStream.write({
    cmd: 'subscribe',
    messageId: 24,
    subscriptions: [{
      topic: 'hello',
      qos: 1
    }]
  })

  s.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42
  })

  let counter = 0
  for await (const packet of s.outStream) {
    counter++
    if (counter === 1) {
      t.assert.equal(packet.cmd, 'puback')
      t.assert.equal(packet.messageId, 42, 'messageId must match')
    }

    if (packet.cmd === 'suback') {
      t.assert.deepEqual(structuredClone(packet).granted, [1])
      t.assert.equal(packet.messageId, 24)
    }
    if (packet.cmd === 'publish') {
      s.inStream.write({
        cmd: 'puback',
        messageId: packet.messageId
      })
      delete packet.messageId
      t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
    }
    if (counter === 3) {
      break
    }
  }
})

// [MQTT-3.3.1-3] The DUP flag is per-link: an inbound retransmission from the
// publisher must not reach a subscriber marked as a duplicate on its first
// delivery. Regression test for the DUP forwarding leak.
test('inbound DUP=1 is not forwarded as DUP=1 on the first delivery (QoS 1)', async (t) => {
  t.plan(6) // subscribe() asserts suback/granted/messageId itself

  const { publisher, subscriber } = await createPubSub(t)
  await subscribe(t, subscriber, 'hello', 1)

  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42,
    dup: true
  })

  const puback = await nextPacket(publisher)
  t.assert.equal(puback.cmd, 'puback')

  const packet = await nextPacket(subscriber)
  t.assert.equal(packet.cmd, 'publish')
  t.assert.equal(packet.dup, false, 'first delivery must not carry DUP=1')
})

test('inbound DUP=1 is not forwarded as DUP=1 on the first delivery (QoS 0)', async (t) => {
  t.plan(5) // subscribe() asserts suback/granted/messageId itself

  const { publisher, subscriber } = await createPubSub(t)
  await subscribe(t, subscriber, 'hello', 0)

  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 0,
    dup: true
  })

  const packet = await nextPacket(subscriber)
  t.assert.equal(packet.cmd, 'publish')
  t.assert.equal(packet.dup, false, 'first delivery must not carry DUP=1')
})

// Same guarantee for the offline queue: a message stored for a disconnected
// persistent session is still an unacknowledged first delivery, so the inbound
// DUP flag must not be carried into it either.
test('inbound DUP=1 is not stored in the offline queue as DUP=1', async (t) => {
  t.plan(6) // subscribe() asserts suback/granted/messageId itself

  const { publisher, subscriber, broker } = await createPubSub(t, {
    subscriber: { clean: false, clientId: 'abcde' }
  })
  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()
  await delay(10)

  publisher.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 1,
    messageId: 42,
    dup: true
  })
  const puback = await nextPacket(publisher)
  t.assert.equal(puback.cmd, 'puback')

  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: { clean: false, clientId: 'abcde' } })
  const packet = await nextPacket(subscriber2)
  t.assert.equal(packet.cmd, 'publish')
  t.assert.equal(packet.dup, false, 'queued first delivery must not carry DUP=1')
})
