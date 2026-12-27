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
  rawWrite,
  setup,
  subscribe,
  withTimeout,
} from './helper.js'
import { Aedes } from '../aedes.js'
import handle from '../lib/handlers/pubrec.js'

async function receive (t, subscriber, expected) {
  const packet = await nextPacket(subscriber)
  t.assert.ok(packet.messageId !== expected.messageId, 'messageId must differ')
  const msgId = packet.messageId
  delete packet.messageId
  delete expected.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')

  subscriber.inStream.write({
    cmd: 'pubrec',
    messageId: msgId
  })

  const pubRel = await nextPacket(subscriber)
  t.assert.deepStrictEqual(structuredClone(pubRel), {
    cmd: 'pubrel',
    messageId: msgId,
    length: 2,
    qos: 1,
    retain: false,
    dup: false,
    payload: null,
    topic: null
  }, 'pubrel must match')

  subscriber.inStream.write({
    cmd: 'pubcomp',
    messageId: msgId
  })
}

test('publish QoS 2', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t)

  const packet = {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 2,
    messageId: 42
  }
  await publish(t, s, packet)
})

test('subscribe QoS 2', async (t) => {
  t.plan(8)

  const { publisher, subscriber } = await createPubSub(t)
  const toPublish = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    messageId: 42,
    dup: false,
    length: 14,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 2)
  await publish(t, publisher, toPublish)
  await receive(t, subscriber, toPublish)
})

test('publish QoS 2 throws error on write', async (t) => {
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
      qos: 2,
      messageId: 42
    })
  })

  connect(s, { noWait: true }) // don't wait for connect to complete

  const [client, err] = await once(broker, 'clientError')
  t.assert.ok(client)
  t.assert.equal(err.message, 'connection closed', 'throws error')
})

test('pubrec handler calls done when outgoingUpdate fails (clean=false)', async (t) => {
  t.plan(1)

  const s = await createAndConnect(t)

  s.broker.persistence.outgoingUpdate = async () => {
    throw Error('throws error')
  }

  await new Promise((resolve) => {
    handle(s.client, { messageId: 42 }, function done () {
      t.assert.ok(true, 'calls done on error')
      resolve()
    })
  })
})

test('client.publish with clean=true subscribption QoS 2', async (t) => {
  t.plan(8)

  const s = await createAndConnect(t, { connect: { clean: true } })
  const toPublish = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    messageId: 42,
    dup: false,
    length: 14,
    retain: false
  }

  s.client.on('error', err => {
    t.assert.ok(!err)
  })

  await subscribe(t, s, 'hello', 2)
  t.assert.ok(true, 'subscribed')

  await new Promise((resolve) => {
    s.client.publish(toPublish, err => {
      t.assert.ok(!err)
      resolve()
    })
  })
  await receive(t, s, toPublish)
})

test('call published method with client with QoS 2', async (t) => {
  t.plan(9)

  const { broker, publisher, subscriber } = await createPubSub(t)
  const toPublish = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    messageId: 42,
    dup: false,
    length: 14,
    retain: false
  }

  broker.published = (packet, client, cb) => {
    // Client is null for all server publishes
    if (packet.topic.split('/')[0] !== '$SYS') {
      t.assert.ok(client, 'client must be passed to published method')
      cb()
    }
  }

  await subscribe(t, subscriber, 'hello', 2)
  await publish(t, publisher, toPublish)
  await receive(t, subscriber, toPublish)
})

for (const cleanSession of [true, false]) {
  test(`authorized forward publish packets in QoS 2 [clean=${cleanSession}]`, async (t) => {
    t.plan(9)

    const { broker, publisher, subscriber } = await createPubSub(t, {
      publisher: { clientId: 'my-client-xyz-8' },
      subscriber: { clean: cleanSession, clientId: 'abcde' }
    })

    const forwarded = {
      cmd: 'publish',
      topic: 'hello',
      payload: Buffer.from('world'),
      qos: 2,
      retain: false,
      dup: false,
      messageId: undefined,
      clientId: 'my-client-xyz-8'
    }
    const expected = {
      cmd: 'publish',
      topic: 'hello',
      payload: Buffer.from('world'),
      qos: 2,
      retain: false,
      length: 14,
      dup: false
    }
    broker.authorizeForward = (client, packet) => {
      forwarded.brokerId = broker.id
      forwarded.brokerCounter = broker.counter
      delete packet.nl
      t.assert.deepEqual(structuredClone(packet), forwarded, 'forwarded packet must match')
      return packet
    }

    await subscribe(t, subscriber, 'hello', 2)

    await publish(t, publisher, {
      cmd: 'publish',
      topic: 'hello',
      payload: Buffer.from('world'),
      qos: 2,
      retain: false,
      messageId: 42,
      dup: false
    })

    const packet = await nextPacket(subscriber)
    t.assert.ok(packet.messageId !== 42, 'messageId must differ')
    delete packet.messageId
    t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')

    const stream = broker.persistence.outgoingStream({ id: 'abcde' })
    const list = await stream.toArray()
    if (cleanSession) {
      t.assert.equal(list.length, 0, 'should have empty item in queue')
    } else {
      t.assert.equal(list.length, 1, 'should have one item in queue')
    }
  })
}

for (const cleanSession of [true, false]) {
  test(`unauthorized forward publish packets in QoS 2 [clean=${cleanSession}]`, async (t) => {
    t.plan(7)

    const { broker, publisher, subscriber } = await createPubSub(t, {
      publisher: { clientId: 'my-client-xyz-8' },
      subscriber: { clean: cleanSession, clientId: 'abcde' }
    })

    broker.authorizeForward = (client, packet) => { }

    await subscribe(t, subscriber, 'hello', 2)
    await publish(t, publisher, {
      cmd: 'publish',
      topic: 'hello',
      payload: Buffer.from('world'),
      qos: 2,
      retain: false,
      messageId: 42,
      dup: false
    })
    await checkNoPacket(t, subscriber, 10)

    const stream = broker.persistence.outgoingStream({ id: 'abcde' })
    const list = await stream.toArray()
    t.assert.equal(list.length, 0, 'should empty in queue')
  })
}

test('subscribe QoS 0, but publish QoS 2', async (t) => {
  t.plan(6)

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

  await publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    retain: false,
    messageId: 42,
    dup: false
  })

  const packet = await nextPacket(subscriber)
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
})

test('subscribe QoS 1, but publish QoS 2', async (t) => {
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

  await publish(t, publisher, {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    retain: false,
    messageId: 42,
    dup: false
  })

  const packet = await nextPacket(subscriber)
  delete packet.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')
})

test('MQTT 3.1.1 resumes a QoS 2 publish when all matches are QoS 1', async (t) => {
  t.plan(7)
  const opts = { clientId: 'offline', clean: false }
  const { broker, publisher, subscriber } = await createPubSub(t, { subscriber: opts })
  await subscribe(t, subscriber, 'hello', 1)
  subscriber.inStream.end()
  await once(broker, 'clientDisconnect')

  await publish(t, publisher, { cmd: 'publish', topic: 'hello', qos: 2, messageId: 42 })
  const resumed = setup(broker)
  const connack = await connect(resumed, { connect: opts })
  t.assert.equal(connack.sessionPresent, true)
  t.assert.equal((await nextPacket(resumed)).qos, 1)
})

test('overlapping filters queue one copy at the highest matching QoS', async (t) => {
  t.plan(3)
  const { broker } = await createAndConnect(t)
  for (const [published, first, second] of [[2, 1, 2], [2, 2, 2], [1, 1, 2]]) {
    const client = { id: 'offline-' + published + first + second }
    const topic = client.id + '/topic'
    await broker.persistence.addSubscriptions(client, [
      { topic: client.id + '/#', qos: first },
      { topic, qos: second }
    ])
    const err = await new Promise(resolve => broker.publish({ topic, qos: published }, resolve))
    if (err) throw err
    const queued = await broker.persistence.outgoingStream(client).toArray()
    t.assert.deepEqual(queued.map(p => p.qos), [published])
  }
})

test('a failed QoS 1 enqueue fails the mixed QoS publish', async (t) => {
  t.plan(1)
  const { broker } = await createAndConnect(t)
  const error = new Error('enqueue failed')
  broker.persistence.subscriptionsByTopic = async () => [{ clientId: 'a', qos: 1 }, { clientId: 'b', qos: 2 }]
  broker.persistence.outgoingEnqueueCombi = async (subs, packet) => {
    if (packet.qos === 1) throw error
  }
  const err = await new Promise(resolve => broker.publish({ topic: 'hello', qos: 2 }, resolve))
  t.assert.equal(err, error)
})

test('live persistent subscribers update the correct queue entries in a mixed batch', async (t) => {
  t.plan(21)
  const { broker, subscriber, publisher } = await createPubSub(t, { subscriber: { clean: false } })
  const other = setup(broker)
  await connect(other, { connect: { clientId: 'other', clean: false } })
  await subscribe(t, subscriber, 'hello', 1)
  await subscribe(t, other, 'hello', 1)
  await subscribe(t, other, '#', 2)
  await publish(t, publisher, { cmd: 'publish', topic: 'hello', qos: 2, messageId: 42 })
  for (const [session, qos] of [[subscriber, 1], [other, 2]]) {
    const packet = await nextPacket(session)
    const [queued] = await broker.persistence.outgoingStream(session.client).toArray()
    t.assert.equal(packet.qos, qos)
    t.assert.equal(queued.messageId, packet.messageId)
  }

  // The highest grant must still win when no other client matches.
  await subscribe(t, other, 'second', 1)
  await publish(t, publisher, { cmd: 'publish', topic: 'second', qos: 2, messageId: 43 })
  t.assert.equal((await nextPacket(other)).qos, 2)
})

test('refused live delivery clears the downgraded copy in a mixed batch', async (t) => {
  const s = await createAndConnect(t, {
    connect: { clean: false },
    broker: { authorizeForward: () => null }
  })
  const { broker, client } = s
  await subscribe(t, s, 'hello', 1)
  const persistence = broker.persistence
  await persistence.addSubscriptions({ id: 'offline' }, [{ topic: 'hello', qos: 2 }])
  const err = await new Promise(resolve => broker.publish({ topic: 'hello', qos: 2 }, resolve))
  if (err) throw err
  t.assert.deepEqual(await persistence.outgoingStream(client).toArray(), [])
  const queued = await persistence.outgoingStream({ id: 'offline' }).toArray()
  t.assert.deepEqual(queued.map(p => p.qos), [2])
})

test('restore QoS 2 subscriptions not clean', async (t) => {
  t.plan(9)

  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })

  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    dup: false,
    length: 14,
    messageId: 42,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 2)
  subscriber.inStream.end()

  const subscriber2 = setup(broker)
  const connack = await connect(subscriber2, { connect: opts })
  t.assert.equal(connack.sessionPresent, true, 'session present is set to true')
  // getting a connack does not mean that the client setup has completed in Aedes
  await once(broker, 'clientReady')
  await publish(t, publisher, expected)
  await receive(t, subscriber2, expected)
})

test('resend publish on non-clean reconnect QoS 2', async (t) => {
  t.plan(8)

  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })
  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    dup: false,
    length: 14,
    messageId: 42,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 2)
  subscriber.inStream.end()

  await publish(t, publisher, expected)
  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })
  await receive(t, subscriber2, expected)
})

test('resend pubrel on non-clean reconnect QoS 2', async (t) => {
  t.plan(9)

  const opts = { clean: false, clientId: 'abcde' }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    subscriber: opts
  })
  const expected = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    dup: false,
    length: 14,
    messageId: 42,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 2)
  subscriber.inStream.end()

  await publish(t, publisher, expected)

  const subscriber2 = setup(broker)
  await connect(subscriber2, { connect: opts })

  const packet = await nextPacket(subscriber2)
  t.assert.ok(packet.messageId !== expected.messageId, 'messageId must differ')
  const msgId = packet.messageId
  delete packet.messageId
  delete expected.messageId
  t.assert.deepEqual(structuredClone(packet), expected, 'packet must match')

  subscriber2.inStream.write({
    cmd: 'pubrec',
    messageId: msgId
  })

  const pubRel = await nextPacket(subscriber2)
  t.assert.deepEqual(structuredClone(pubRel), {
    cmd: 'pubrel',
    messageId: msgId,
    length: 2,
    qos: 1,
    retain: false,
    dup: false,
    payload: null,
    topic: null
  }, 'pubrel must match')

  subscriber2.inStream.end()
  const subscriber3 = setup(broker)
  await connect(subscriber3, { connect: opts })

  const pubRel2 = await nextPacket(subscriber3)
  t.assert.deepEqual(structuredClone(pubRel2), {
    cmd: 'pubrel',
    messageId: msgId,
    length: 2,
    qos: 1,
    retain: false,
    dup: false,
    payload: null,
    topic: null
  }, 'pubrel must match')

  subscriber3.inStream.write({
    cmd: 'pubcomp',
    messageId: msgId
  })
})

// GHSA-p8r9-qf8w-p73r: a QoS 2 messageId left in the inbound dedup store by an
// incomplete handshake must not survive a clean-session reconnect [MQTT-3.1.2-6]
test('do not dedup a reused QoS 2 messageId after clean reconnect', async (t) => {
  t.plan(13)

  const opts = { clientId: 'abcde', clean: true }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    publisher: opts
  })
  const toPublish = () => ({
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    dup: false,
    length: 14,
    retain: false,
    messageId: 7
  })

  await subscribe(t, subscriber, 'hello', 2)

  // publish, take the PUBREC but never send the PUBREL
  publisher.inStream.write(toPublish())
  const pubrec = await nextPacket(publisher)
  t.assert.equal(pubrec.cmd, 'pubrec', 'pubrec must be received')
  t.assert.equal(pubrec.messageId, 7, 'pubrec messageId must match')
  await receive(t, subscriber, toPublish())

  publisher.inStream.end()

  const publisher2 = setup(broker)
  await connect(publisher2, { connect: opts })
  publisher2.inStream.write(toPublish())
  const pubrec2 = await nextPacket(publisher2)
  t.assert.equal(pubrec2.cmd, 'pubrec', 'pubrec must be received')
  t.assert.equal(pubrec2.messageId, 7, 'pubrec messageId must match')

  // bounded so a swallowed message fails as an assertion instead of hanging
  const delivered = await nextPacketWithTimeOut(subscriber, 2000)
  t.assert.ok(delivered, 'subscriber must receive the republished message')
  t.assert.equal(delivered?.topic, 'hello', 'delivered topic must match')
  t.assert.deepEqual(delivered?.payload, Buffer.from('world'), 'delivered payload must match')
})

// Guards the pre-existing [MQTT-4.3.3-2] behaviour. Note it cannot exercise the
// clean-session fix: cleanIncoming only runs on the clean path, so the two are
// mutually exclusive by construction.
test('dedup a reused QoS 2 messageId after non-clean reconnect', async (t) => {
  t.plan(11)

  const opts = { clientId: 'abcde', clean: false }
  const { broker, publisher, subscriber } = await createPubSub(t, {
    publisher: opts
  })
  const toPublish = () => ({
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    dup: false,
    length: 14,
    retain: false,
    messageId: 7
  })

  await subscribe(t, subscriber, 'hello', 2)

  publisher.inStream.write(toPublish())
  const pubrec = await nextPacket(publisher)
  t.assert.equal(pubrec.cmd, 'pubrec', 'pubrec must be received')
  t.assert.equal(pubrec.messageId, 7, 'pubrec messageId must match')
  await receive(t, subscriber, toPublish())

  publisher.inStream.end()

  const publisher2 = setup(broker)
  await connect(publisher2, { connect: opts })
  publisher2.inStream.write(toPublish())
  const pubrec2 = await nextPacket(publisher2)
  t.assert.equal(pubrec2.cmd, 'pubrec', 'pubrec must be received')
  t.assert.equal(pubrec2.messageId, 7, 'pubrec messageId must match')
  // [MQTT-4.3.3-2] the session survived, so the retransmission must not be republished
  // generous bound: a regression here means a packet DOES arrive, and 10ms is
  // easy to lose on a loaded CI runner
  await checkNoPacket(t, subscriber, 2000)
})

// this test does the same as it did before conversion from Tap
// but it does not seem to do what the title says
test('publish after disconnection', async (t) => {
  t.plan(10)

  const { publisher, subscriber } = await createPubSub(t)
  const toPublish = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    messageId: 42,
    dup: false,
    length: 14,
    retain: false
  }
  const toPublish2 = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('worl2'),
    qos: 2,
    messageId: 43,
    dup: false,
    length: 14,
    retain: false
  }

  await subscribe(t, subscriber, 'hello', 2)
  await publish(t, publisher, toPublish)
  await receive(t, subscriber, toPublish)
  await publish(t, publisher, toPublish2)
})

test('multiple publish and store one', async (t) => {
  t.plan(1)

  const sid = {
    id: 'abcde'
  }
  const s = await createAndConnect(t, { connect: { clientId: sid.id } })

  const toPublish = {
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    retain: false,
    dup: false,
    messageId: 42
  }

  let count = 5
  while (count--) {
    s.inStream.write(toPublish)
    await nextPacket(s)
  }

  // read before close(): a clean session's incoming store is discarded with the
  // connection [MQTT-3.1.2-6], so this must happen while the session is alive
  const origPacket = await s.broker.persistence.incomingGetPacket(sid, toPublish)
  delete origPacket.brokerId
  delete origPacket.brokerCounter
  t.assert.deepEqual(origPacket, toPublish, 'packet must match')

  await new Promise((resolve) => {
    s.broker.close(resolve)
  })
})

test('packet is written to stream after being stored', async (t) => {
  t.plan(3)

  const s = await createAndConnect(t)
  const persistence = s.broker.persistence

  t.mock.method(persistence, 'incomingStorePacket')

  const packet = {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 2,
    messageId: 42
  }

  await publish(t, s, packet)
  t.assert.equal(persistence.incomingStorePacket.mock.callCount(), 1, 'after packet store')
})

test('not send pubrec when persistence fails to store packet', async (t) => {
  t.plan(3)

  const s = await createAndConnect(t)

  s.broker.persistence.incomingStorePacket = async () => {
    t.assert.ok(true, 'packet stored')
    throw new Error('store error')
  }

  const packet = {
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 2,
    messageId: 42
  }

  s.inStream.write(packet)
  const [client, err] = await once(s.broker, 'clientError')
  t.assert.ok(client, 'client exists')
  t.assert.equal(err.message, 'store error')
})

test('send pubcomp when receiving pubrel even if incomingDelPacket throws (no packet in store)', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t)

  // Mock incomingDelPacket to throw an error (simulating no packet in store)
  s.broker.persistence.incomingDelPacket = async () => {
    throw new Error('packet not found in store')
  }

  // Send a PUBREL packet directly
  const pubrelPacket = {
    cmd: 'pubrel',
    messageId: 42,
    dup: false,
  }

  s.inStream.write(pubrelPacket)

  // Should receive a PUBCOMP response despite the error in incomingDelPacket
  const pubcompPacket = await nextPacket(s)
  t.assert.equal(pubcompPacket.cmd, 'pubcomp', 'should send pubcomp')
  t.assert.equal(pubcompPacket.messageId, 42, 'messageId should match')
})

test('publish QoS 2 returns error when broker.publish fails', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t)
  const broker = s.broker
  const originalPublish = broker.publish.bind(broker)

  broker.publish = function (packet, client, done) {
    if (packet.topic === 'hello' && packet.qos === 2) {
      setImmediate(() => done(new Error('boom')))
      return
    }
    return originalPublish(packet, client, done)
  }

  s.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: 'world',
    qos: 2,
    messageId: 42
  })

  const [client, err] = await once(broker, 'clientError')
  t.assert.ok(client)
  t.assert.equal(err.message, 'boom')
})

test('QoS 2: a publish that fails before delivery is rolled back', async (t) => {
  t.plan(3)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  let delivered = 0
  broker.on('publish', (packet, client) => {
    if (client && packet.topic === 'hello') delivered++
  })

  const s = setup(broker)
  await connect(s, { connect: { clientId: 'pub', clean: false } })
  const persistence = broker.persistence
  const original = persistence.storeRetained.bind(persistence)
  persistence.storeRetained = () => {
    persistence.storeRetained = original
    return Promise.reject(new Error('injected'))
  }
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, retain: true, messageId: 1 })
  const [, err] = await once(broker, 'clientError')
  t.assert.equal(err.message, 'injected')

  const s2 = setup(broker)
  await connect(s2, { connect: { clientId: 'pub', clean: false } })
  s2.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, retain: true, dup: true, messageId: 1 })
  t.assert.equal((await nextPacket(s2)).cmd, 'pubrec')
  t.assert.equal(delivered, 1, 'the retransmit is delivered, not swallowed as a duplicate')
})

test('QoS 2: a failed offline enqueue is rolled back', async (t) => {
  t.plan(3)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  let delivered = 0
  broker.on('publish', (packet, client) => {
    if (client && packet.topic === 'hello') delivered++
  })

  const s = setup(broker)
  await connect(s, { connect: { clientId: 'pub', clean: false } })
  const persistence = broker.persistence
  const original = persistence.outgoingEnqueueCombi.bind(persistence)
  persistence.outgoingEnqueueCombi = () => {
    persistence.outgoingEnqueueCombi = original
    return Promise.reject(new Error('injected'))
  }
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 })
  const [, err] = await once(broker, 'clientError')
  t.assert.equal(err.message, 'injected')

  const s2 = setup(broker)
  await connect(s2, { connect: { clientId: 'pub', clean: false } })
  s2.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, dup: true, messageId: 1 })
  t.assert.equal((await nextPacket(s2)).cmd, 'pubrec')
  t.assert.equal(delivered, 1, 'the retransmit is delivered')
})

test('QoS 2: a publish that fails after delivery keeps its record', async (t) => {
  t.plan(3)

  let failOnce = true
  const broker = await Aedes.createBroker({
    published: (packet, client, done) => {
      if (!failOnce || !client) return done()
      failOnce = false
      done(new Error('hook'))
    }
  })
  t.after(() => broker.close())
  let delivered = 0
  broker.on('publish', (packet, client) => {
    if (client && packet.topic === 'hello') delivered++
  })

  const s = setup(broker)
  await connect(s, { connect: { clientId: 'pub', clean: false } })
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 })
  const [, err] = await once(broker, 'clientError')
  t.assert.equal(err.message, 'hook')

  const s2 = setup(broker)
  await connect(s2, { connect: { clientId: 'pub', clean: false } })
  s2.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, dup: true, messageId: 1 })
  t.assert.equal((await nextPacket(s2)).cmd, 'pubrec')
  t.assert.equal(delivered, 1, 'the retransmit is not delivered twice')
})

test('QoS 2: a failed rollback delete still reports the publish error', async (t) => {
  t.plan(1)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const s = setup(broker)
  await connect(s, { connect: { clientId: 'pub', clean: false } })
  const persistence = broker.persistence
  const originalStore = persistence.storeRetained.bind(persistence)
  persistence.storeRetained = () => {
    persistence.storeRetained = originalStore
    return Promise.reject(new Error('injected'))
  }
  const originalDel = persistence.incomingDelPacket.bind(persistence)
  persistence.incomingDelPacket = () => {
    persistence.incomingDelPacket = originalDel
    return Promise.reject(new Error('injected del'))
  }
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, retain: true, messageId: 1 })
  const [, err] = await once(broker, 'clientError')
  t.assert.equal(err.message, 'injected')
})

// GHSA-p8r9 regression guard: a persistence that predates cleanIncoming must
// not break the clean-session CONNECT, however it fails to provide the method
test('clean-session connect survives a persistence without cleanIncoming', async (t) => {
  t.plan(2)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  // a pre-v11 persistence simply doesn't have the method
  broker.persistence.cleanIncoming = undefined

  const s = setup(broker)
  const connack = await connect(s, { connect: { clientId: 'no-clean-incoming', clean: true } })

  t.assert.equal(connack.cmd, 'connack')
  t.assert.equal(connack.returnCode, 0)
})

// [MQTT-3.1.2-6]: a clean session ends with the connection, so its dedup store
// must not wait for a reconnect that may never come
test('clean session discards its QoS 2 dedup store on disconnect', async (t) => {
  t.plan(2)

  const clientId = 'vanishing'
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const s = setup(broker)
  await connect(s, { connect: { clientId, clean: true } })

  s.inStream.write({
    cmd: 'publish',
    topic: 'hello',
    payload: Buffer.from('world'),
    qos: 2,
    messageId: 7
  })
  const pubrec = await nextPacket(s)
  t.assert.equal(pubrec.cmd, 'pubrec')

  // disconnect without ever sending PUBREL
  const gone = once(broker, 'clientDisconnect')
  s.inStream.write({ cmd: 'disconnect' })
  await gone

  await t.assert.rejects(
    broker.persistence.incomingGetPacket({ id: clientId }, { messageId: 7 }),
    'the dedup entry is gone with the session'
  )
})

test('QoS 2 inbound: broker drops a client that floods fresh messageIds past maxInflightInbound', async (t) => {
  t.plan(5)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 3 } })
  const broker = s.broker

  // Fill the inbound window: 3 fresh QoS 2 PUBLISH, each answered with PUBREC,
  // none followed by PUBREL, so all three stay stored awaiting completion.
  for (let messageId = 1; messageId <= 3; messageId++) {
    s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId })
    const pubrec = await nextPacket(s)
    t.assert.equal(pubrec.cmd, 'pubrec', `PUBREC for messageId ${messageId}`)
  }

  // A 4th fresh QoS 2 PUBLISH exceeds the cap: the connection is dropped with a
  // clientError instead of retaining another attacker-controlled packet body.
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 4 })
  const [client, err] = await once(broker, 'clientError')
  t.assert.ok(client)
  t.assert.match(err.message, /^maxInflightInbound exceeded: 3 /)
})

test('QoS 2 inbound: completing PUBREL frees a slot in the receive window', async (t) => {
  t.plan(3)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 1 } })

  // One inbound QoS 2 PUBLISH fills the window (cap 1).
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubrec', 'PUBREC for first packet')

  // Completing the handshake releases the slot.
  s.inStream.write({ cmd: 'pubrel', messageId: 1 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp', 'PUBCOMP frees the slot')

  // A second fresh QoS 2 PUBLISH is now accepted rather than dropped — proving
  // the slot was released. If the decrement were missing this would hang.
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 2 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubrec', 'PUBREC for second packet')
})

// The guard has to reserve its slot synchronously. enqueue in lib/client.js
// dispatches every packet of a socket read chunk concurrently, so a check that
// happens before `await incomingStorePacket` and an increment that happens
// after lets the whole chunk past — which is the exact flood being bounded.
test('QoS 2 inbound: the cap holds against a pipelined flood in one chunk', async (t) => {
  t.plan(2)

  const LIMIT = 3
  const FLOOD = 40
  const s = await createAndConnect(t, { broker: { maxInflightInbound: LIMIT } })
  const client = s.broker.clients['my-client']

  const errored = once(s.broker, 'clientError')

  // one write, so mqtt-packet emits them all into the same parser batch
  for (let messageId = 1; messageId <= FLOOD; messageId++) {
    s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId })
  }

  const [, err] = await errored
  t.assert.match(err.message, /^maxInflightInbound exceeded: 3 /)
  t.assert.ok(client._inboundInflight.size <= LIMIT,
    `at most ${LIMIT} reserved, got ${client._inboundInflight.size}`)
})

// A DUP retransmission of a packet already awaiting PUBREL must re-reserve its
// own slot, not consume a second one — otherwise a legitimate retransmitting
// client drifts up to the cap and gets dropped.
test('QoS 2 inbound: a DUP retransmission does not consume a second slot', async (t) => {
  t.plan(3)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 2 } })
  const client = s.broker.clients['my-client']

  const publish = { cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 }
  s.inStream.write(publish)
  t.assert.equal((await nextPacket(s)).cmd, 'pubrec')

  s.inStream.write({ ...publish, dup: true })
  t.assert.equal((await nextPacket(s)).cmd, 'pubrec')

  t.assert.equal(client._inboundInflight.size, 1, 'the retransmission reused its slot')
})

test('QoS 2 inbound: completing PUBREL frees the slot', async (t) => {
  t.plan(4)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 1 } })
  const client = s.broker.clients['my-client']

  for (let messageId = 1; messageId <= 3; messageId++) {
    s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId })
    await nextPacket(s) // pubrec
    s.inStream.write({ cmd: 'pubrel', messageId })
    const pubcomp = await nextPacket(s)
    t.assert.equal(pubcomp.cmd, 'pubcomp', `PUBCOMP for messageId ${messageId}`)
  }

  t.assert.equal(client._inboundInflight.size, 0, 'a well-behaved client is never throttled')
})

// [MQTT-4.4.0-1] a PUBCOMP here would let the client reuse the messageId while
// the stale record makes the broker swallow its next message as a duplicate.
test('QoS 2 inbound: a failed incomingDelPacket drops the connection without PUBCOMP', async (t) => {
  t.plan(6)

  const broker = await Aedes.createBroker()
  t.after(() => broker.close())
  const payloads = []
  broker.on('publish', (packet, client) => {
    if (client && packet.topic === 'hello') payloads.push(packet.payload.toString())
  })

  const s = setup(broker)
  await connect(s, { connect: { clientId: 'pub', clean: false } })
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'first', qos: 2, messageId: 1 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubrec')

  const persistence = broker.persistence
  const original = persistence.incomingDelPacket.bind(persistence)
  persistence.incomingDelPacket = () => {
    persistence.incomingDelPacket = original
    return Promise.reject(new Error('injected del'))
  }

  s.inStream.write({ cmd: 'pubrel', messageId: 1 })
  const [, err] = await once(broker, 'clientError')
  t.assert.equal(err.message, 'injected del')
  t.assert.equal(await nextPacket(s), undefined, 'closed without PUBCOMP')

  // the client resends PUBREL on reconnect; this time the handshake completes
  const s2 = setup(broker)
  await connect(s2, { connect: { clientId: 'pub', clean: false } })
  s2.inStream.write({ cmd: 'pubrel', messageId: 1 })
  t.assert.equal((await nextPacket(s2)).cmd, 'pubcomp')

  s2.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'second', qos: 2, messageId: 1 })
  t.assert.equal((await nextPacket(s2)).cmd, 'pubrec')
  t.assert.deepEqual(payloads, ['first', 'second'])
})

test('QoS 2 inbound: a duplicate PUBREL does not crash and does not free a slot twice', async (t) => {
  t.plan(3)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 2 } })
  const client = s.broker.clients['my-client']

  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 })
  await nextPacket(s)

  s.inStream.write({ cmd: 'pubrel', messageId: 1 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp')

  s.inStream.write({ cmd: 'pubrel', messageId: 1 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp', 'PUBCOMP is still owed')

  t.assert.equal(client._inboundInflight.size, 0)
})

// both PUBRELs pass pubrelGet before either deletes, so one delete rejects
test('QoS 2 inbound: duplicate PUBRELs racing in one chunk both get PUBCOMP', async (t) => {
  t.plan(4)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 2 } })
  const client = s.broker.clients['my-client']

  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 })
  await nextPacket(s)

  const persistence = s.broker.persistence
  const original = persistence.incomingDelPacket.bind(persistence)
  let rejected = 0
  persistence.incomingDelPacket = (c, p) => original(c, p).catch((err) => { rejected++; throw err })
  t.after(() => { persistence.incomingDelPacket = original })

  // two PUBRELs for messageId 1 in one chunk
  rawWrite(s, '62 02 00 01 62 02 00 01')
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp')
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp')
  t.assert.equal(rejected, 1, 'the losing delete rejected')
  t.assert.equal(client._inboundInflight.size, 0)
})

test('QoS 2 inbound: PUBCOMP when the delete rejects and the record is gone', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 2 } })
  const client = s.broker.clients['my-client']

  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 })
  await nextPacket(s)

  const persistence = s.broker.persistence
  const originalDel = persistence.incomingDelPacket.bind(persistence)
  const originalGet = persistence.incomingGetPacket.bind(persistence)
  persistence.incomingDelPacket = () => Promise.reject(new Error('injected del'))
  t.after(() => {
    persistence.incomingDelPacket = originalDel
    persistence.incomingGetPacket = originalGet
  })
  // a persistence that resolves not-found instead of rejecting
  persistence.incomingGetPacket = (c, p) => {
    persistence.incomingGetPacket = () => Promise.resolve(undefined)
    return originalGet(c, p)
  }

  s.inStream.write({ cmd: 'pubrel', messageId: 1 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp')
  t.assert.equal(client._inboundInflight.size, 0)
})

test('QoS 2 inbound: PUBCOMP when both the delete and the re-check reject', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 2 } })
  const client = s.broker.clients['my-client']

  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1 })
  await nextPacket(s)

  const persistence = s.broker.persistence
  const originalDel = persistence.incomingDelPacket.bind(persistence)
  const originalGet = persistence.incomingGetPacket.bind(persistence)
  persistence.incomingDelPacket = () => Promise.reject(new Error('injected del'))
  t.after(() => {
    persistence.incomingDelPacket = originalDel
    persistence.incomingGetPacket = originalGet
  })
  // pubrelGet must find the record first; only the re-check after the delete fails
  persistence.incomingGetPacket = (c, p) => {
    persistence.incomingGetPacket = () => Promise.reject(new Error('injected get'))
    return originalGet(c, p)
  }

  s.inStream.write({ cmd: 'pubrel', messageId: 1 })
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp')
  t.assert.equal(client._inboundInflight.size, 0)
})

test('QoS 2 inbound: maxInflightInbound 0 disables the cap', async (t) => {
  t.plan(2)

  const s = await createAndConnect(t, { broker: { maxInflightInbound: 0 } })
  const client = s.broker.clients['my-client']

  for (let messageId = 1; messageId <= 150; messageId++) {
    s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId })
    await nextPacket(s)
  }

  t.assert.equal(client._inboundInflight.size, 150)
  t.assert.equal(client.connected, true, 'never dropped')
})

test('QoS 2 inbound: a bad maxInflightInbound falls back to the default, it does not disable the cap', async (t) => {
  t.plan(4)

  for (const bad of [-1, NaN, 'lots', 1.5]) {
    const broker = await Aedes.createBroker({ maxInflightInbound: bad })
    t.assert.equal(broker.maxInflightInbound, 1000, `${String(bad)} -> default`)
    await broker.close()
  }
})

// [GHSA-qx9p-r7fr-xmm4] the inbound window belongs to the session, not the connection
const persistent = { clean: false, clientId: 'abcde' }
const retainedSize = broker => broker._inboundWindows.get(persistent.clientId)?.size ?? 0

async function reconnect (broker, opts = persistent) {
  const s = setup(broker)
  const connack = await connect(s, { connect: { ...opts } })
  return Object.assign(s, { connack })
}

function publishQoS2 (s, messageId) {
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId })
}

async function fill (t, s, ids) {
  for (const messageId of ids) {
    publishQoS2(s, messageId)
    const packet = await nextPacket(s)
    t.assert.equal(packet.cmd, 'pubrec', `PUBREC for messageId ${messageId}`)
  }
}

async function drop (s) {
  const closed = once(s.client.conn, 'close')
  s.conn.destroy()
  await closed
  await delay(5)
}

async function assertRefused (t, s, messageId, limit) {
  const refused = withTimeout(once(s.broker, 'clientError'), 1000, [])
  publishQoS2(s, messageId)
  const [, err] = await refused
  t.assert.match(err?.message ?? 'accepted', new RegExp(`^maxInflightInbound exceeded: ${limit} `))
}

async function storedIds (broker, max) {
  const ids = []
  for (let messageId = 1; messageId <= max; messageId++) {
    await broker.persistence.incomingGetPacket({ id: persistent.clientId }, { messageId }).then(() => ids.push(messageId), () => {})
  }
  return ids
}

// also a client with no subscriptions: on sessionPresent 0 it would discard its state
// and never send the PUBRELs [MQTT-3.2.2-5]
test('QoS 2 inbound: maxInflightInbound holds across a non-clean reconnect until PUBREL', async (t) => {
  const s1 = await createAndConnect(t, { broker: { maxInflightInbound: 2 }, connect: { ...persistent } })
  const broker = s1.broker
  await fill(t, s1, [1, 2])
  await drop(s1)

  const s2 = await reconnect(broker)
  t.assert.equal(s2.connack.sessionPresent, true)
  await assertRefused(t, s2, 10, 2)
  t.assert.deepEqual(await storedIds(broker, 10), [1, 2])

  const s3 = await reconnect(broker)
  for (const messageId of [1, 2]) {
    s3.inStream.write({ cmd: 'pubrel', messageId })
    t.assert.equal((await nextPacket(s3)).cmd, 'pubcomp')
  }
  t.assert.equal(broker._inboundWindows.size, 0, 'an empty window is not kept')
  await drop(s3)

  const s4 = await reconnect(broker)
  t.assert.equal(s4.connack.sessionPresent, false)
  await fill(t, s4, [11, 12])
})

test('QoS 2 inbound: the cap holds when connections overlap while publishes are being authorized', async (t) => {
  const LIMIT = 5
  const broker = await Aedes.createBroker({
    maxInflightInbound: LIMIT,
    authorizePublish: (client, packet, cb) => setTimeout(cb, 50, null)
  })
  t.after(() => broker.close())

  for (let round = 0; round < 6; round++) {
    const s = await reconnect(broker)
    for (let i = 1; i <= LIMIT; i++) publishQoS2(s, round * LIMIT + i)
    await delay(5) // take over before the authorizations finish
  }
  await delay(100)
  t.assert.equal((await storedIds(broker, 6 * LIMIT)).length, LIMIT)
})

test('QoS 2 inbound: taking over a live clean session starts with an empty window', async (t) => {
  const s1 = await createAndConnect(t, {
    broker: { maxInflightInbound: 2 },
    connect: { ...persistent, clean: true }
  })
  await fill(t, s1, [1, 2])
  const s2 = await reconnect(s1.broker)
  t.assert.equal(s2.connack.sessionPresent, false)
  await fill(t, s2, [3, 4])
})

test('QoS 2 inbound: a clean connect discards the retained window', async (t) => {
  const s1 = await createAndConnect(t, { broker: { maxInflightInbound: 2 }, connect: { ...persistent } })
  await fill(t, s1, [1, 2])
  await drop(s1)
  await drop(await reconnect(s1.broker, { ...persistent, clean: true }))
  t.assert.equal(retainedSize(s1.broker), 0)
  await fill(t, await reconnect(s1.broker), [3, 4])
})

test('QoS 2 inbound: packets another broker released stop counting at the limit', async (t) => {
  const s = await createAndConnect(t, { broker: { maxInflightInbound: 2 }, connect: { ...persistent } })
  await fill(t, s, [1, 2])
  // as a PUBREL handled by a broker sharing this persistence would
  await s.broker.persistence.incomingDelPacket({ id: persistent.clientId }, { messageId: 1 })
  await fill(t, s, [3])
  await assertRefused(t, s, 4, 2)
})

test('QoS 2 inbound: a packet still being stored keeps its slot at the limit', async (t) => {
  const s = await createAndConnect(t, { broker: { maxInflightInbound: 1 }, connect: { ...persistent } })
  const { persistence } = s.broker
  const store = persistence.incomingStorePacket.bind(persistence)
  persistence.incomingStorePacket = async (client, packet) => {
    await delay(50)
    return store(client, packet)
  }
  publishQoS2(s, 1)
  await delay(10)
  await assertRefused(t, s, 2, 1)
  await delay(60)
  t.assert.deepEqual(await storedIds(s.broker, 2), [1])
  t.assert.equal(retainedSize(s.broker), 1)
})

test('QoS 2 inbound: a packet still being stored keeps its slot across a reconnect', async (t) => {
  t.plan(2)
  const s = await createAndConnect(t, { connect: { ...persistent } })
  const { persistence } = s.broker
  const store = persistence.incomingStorePacket.bind(persistence)
  const gate = Promise.withResolvers()
  const storing = Promise.withResolvers()
  persistence.incomingStorePacket = async (client, packet) => {
    storing.resolve()
    await gate.promise
    return store(client, packet)
  }
  publishQoS2(s, 1)
  await storing.promise
  await drop(s)
  const { connack } = await reconnect(s.broker)
  t.assert.equal(connack.sessionPresent, true)
  t.assert.equal(retainedSize(s.broker), 1)
  gate.resolve()
})

test('QoS 2 inbound: a failed store gives the slot back to the session', async (t) => {
  const s = await createAndConnect(t, { broker: { maxInflightInbound: 1 }, connect: { ...persistent } })
  const { persistence } = s.broker
  const store = persistence.incomingStorePacket
  persistence.incomingStorePacket = async () => { throw new Error('store down') }
  const failed = once(s.broker, 'clientError')
  publishQoS2(s, 1)
  await failed
  persistence.incomingStorePacket = store
  t.assert.equal(retainedSize(s.broker), 0)
  await fill(t, await reconnect(s.broker), [2])
})

test('a rejected clean CONNECT does not wipe the QoS 2 state of the session it names', async (t) => {
  const s = await createAndConnect(t, {
    broker: { authenticate: (client, username, password, cb) => cb(null, password.toString() === 'good') },
    connect: { ...persistent, password: 'good' }
  })
  await fill(t, s, [1])

  const intruder = setup(s.broker)
  const closed = once(intruder.client.conn, 'close')
  await connect(intruder, { connect: { ...persistent, clean: true, password: 'bad' }, verifyReturnedOk: false })
  await closed
  await delay(5)

  t.assert.deepEqual(await storedIds(s.broker, 1), [1])
  t.assert.equal(retainedSize(s.broker), 1)
})

test('QoS 2 inbound: a DUP of a packet still being stored takes no second slot', async (t) => {
  t.plan(2)
  const s = await createAndConnect(t, { broker: { maxInflightInbound: 1 }, connect: { ...persistent } })
  const { persistence } = s.broker
  const store = persistence.incomingStorePacket.bind(persistence)
  persistence.incomingStorePacket = async (client, packet) => {
    await delay(30)
    return store(client, packet)
  }
  s.broker.on('clientError', (client, err) => t.assert.fail(err))
  publishQoS2(s, 1)
  await delay(5)
  s.inStream.write({ cmd: 'publish', topic: 'hello', payload: 'world', qos: 2, messageId: 1, dup: true })
  t.assert.equal((await nextPacket(s)).cmd, 'pubrec')
  await delay(40)
  t.assert.equal(retainedSize(s.broker), 1)
})

test('QoS 2 inbound: a slow PUBREL does not free the slot of the same id stored again', async (t) => {
  const s = await createAndConnect(t, { broker: { maxInflightInbound: 1 }, connect: { ...persistent } })
  const { persistence } = s.broker
  await fill(t, s, [1])
  const del = persistence.incomingDelPacket.bind(persistence)
  // the delete is visible before it is acknowledged, as with a replicated store
  persistence.incomingDelPacket = async (client, packet) => {
    await del(client, packet)
    await delay(30)
  }
  s.inStream.write({ cmd: 'pubrel', messageId: 1 })
  await delay(5)
  publishQoS2(s, 1)
  t.assert.equal((await nextPacket(s)).cmd, 'pubrec')
  t.assert.equal((await nextPacket(s)).cmd, 'pubcomp')
  t.assert.equal(retainedSize(s.broker), 1)
  await assertRefused(t, s, 2, 1)
})

test('QoS 2 inbound: a connection checks the store once, however often it reaches the limit', async (t) => {
  const LIMIT = 10
  const s = await createAndConnect(t, { broker: { maxInflightInbound: LIMIT }, connect: { ...persistent } })
  await fill(t, s, Array.from({ length: LIMIT }, (_, i) => i + 1))
  const { persistence } = s.broker
  const get = persistence.incomingGetPacket.bind(persistence)
  let reads = 0
  persistence.incomingGetPacket = (...args) => { reads++; return get(...args) }
  // the PUBREL frees a slot during the check, so the first round is not refused
  for (let i = 1; i <= 5 && !s.client.closed; i++) {
    publishQoS2(s, 100 + i)
    s.inStream.write({ cmd: 'pubrel', messageId: i })
    await delay(5)
  }
  t.assert.ok(reads > LIMIT, 'the store is checked')
  t.assert.ok(reads <= LIMIT + 10, `${reads} reads`) // plus one for each packet sent
})

test('QoS 2 inbound: a reconnect reads the store only up to the first packet still held', async (t) => {
  const s = await createAndConnect(t, { connect: { ...persistent } })
  await fill(t, s, [1, 2, 3, 4, 5])
  await drop(s)
  const { persistence } = s.broker
  await persistence.incomingDelPacket({ id: persistent.clientId }, { messageId: 1 })
  const get = persistence.incomingGetPacket.bind(persistence)
  const reads = []
  persistence.incomingGetPacket = (client, packet) => { reads.push(packet.messageId); return get(client, packet) }
  const { connack } = await reconnect(s.broker)
  t.assert.equal(connack.sessionPresent, true)
  t.assert.deepEqual(reads, [1, 2])
  t.assert.equal(retainedSize(s.broker), 4)
})

test('QoS 2 inbound: the check at connect does not replace the one at the limit', async (t) => {
  const s1 = await createAndConnect(t, { broker: { maxInflightInbound: 2 }, connect: { ...persistent } })
  await fill(t, s1, [1, 2])
  await drop(s1)
  const s2 = await reconnect(s1.broker)
  await s1.broker.persistence.incomingDelPacket({ id: persistent.clientId }, { messageId: 2 })
  await fill(t, s2, [3])
  t.assert.deepEqual(await storedIds(s1.broker, 3), [1, 3])
})

test('QoS 2 inbound: sessionPresent is 0 once another broker has ended the session', async (t) => {
  const s = await createAndConnect(t, { connect: { ...persistent } })
  await fill(t, s, [1])
  await drop(s)
  await s.broker.persistence.cleanIncoming({ id: persistent.clientId })
  const { connack } = await reconnect(s.broker)
  t.assert.equal(connack.sessionPresent, false)
  t.assert.equal(s.broker._inboundWindows.size, 0)
})

for (const clean of [true, false]) {
  test(`QoS 2 inbound: a client closed while a publish is authorized stores nothing [clean=${clean}]`, async (t) => {
    const s = await createAndConnect(t, {
      broker: { authorizePublish: (client, packet, cb) => setTimeout(cb, 20, null) },
      connect: { ...persistent, clean }
    })
    publishQoS2(s, 1)
    await delay(5)
    await drop(s)
    await delay(40)
    t.assert.deepEqual(await storedIds(s.broker, 1), [])
    t.assert.equal(s.broker._inboundWindows.size, 0)
  })
}

test('QoS 2 inbound: a failed store of a replaced connection keeps the slot of its successor', async (t) => {
  const s1 = await createAndConnect(t, { connect: { ...persistent } })
  const { persistence } = s1.broker
  const store = persistence.incomingStorePacket
  const failing = Promise.withResolvers()
  persistence.incomingStorePacket = () => failing.promise
  publishQoS2(s1, 1)
  await delay(5)
  persistence.incomingStorePacket = store
  await reconnect(s1.broker, { ...persistent, clean: true })
  const s3 = await reconnect(s1.broker)
  await fill(t, s3, [1])
  failing.reject(new Error('store down'))
  await delay(10)
  t.assert.equal(retainedSize(s1.broker), 1)
})
