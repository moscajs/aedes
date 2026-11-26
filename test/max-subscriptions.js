import { test } from 'node:test'
import { once } from 'node:events'
import { setImmediate as immediate } from 'node:timers/promises'
import mqtt from 'mqtt-packet'
import { createAndConnect, subscribeMultiple } from './helper.js'

function makeSubs (count, prefix = 'topic') {
  const subscriptions = []
  for (let i = 0; i < count; i++) {
    subscriptions.push({ topic: `${prefix}/${i}`, qos: 0 })
  }
  return subscriptions
}

// Sends the SUBSCRIBE, expects the client to be dropped with a clientError
// carrying `expectedMessage`, and waits for the client to be unregistered.
async function expectSubscribeDropped (t, s, subscriptions, messageId, expectedMessage) {
  const clientError = once(s.broker, 'clientError')
  const clientDisconnect = once(s.broker, 'clientDisconnect')

  s.inStream.write({ cmd: 'subscribe', messageId, subscriptions })

  const [client, err] = await clientError
  t.assert.ok(client, 'clientError is emitted with the client')
  t.assert.equal(err.message, expectedMessage)

  await clientDisconnect
  t.assert.equal(s.broker.clients['my-client'], undefined, 'client is dropped after exceeding the cap')
}

// GHSA-7rcr-g932-x8pv: a single SUBSCRIBE packet must not be able to carry more
// topic filters than the configured cap, which would otherwise allocate an
// unbounded array in one synchronous pass (the only protocol ceiling is MQTT
// Remaining Length).
test('maxSubscriptions: an over-limit SUBSCRIBE packet drops the connection', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 5 } })

  await expectSubscribeDropped(
    t, s, makeSubs(6), 24,
    'maxSubscriptions exceeded: 5 topic filters in a single SUBSCRIBE'
  )
})

// The bound also holds on a non-clean (persistent) session: it runs before
// runParallel so the over-limit packet is rejected before any persistence write.
test('maxSubscriptions: an over-limit SUBSCRIBE is rejected on a persistent session', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 5 },
    connect: { clean: false, clientId: 'persist-count' }
  })

  await expectSubscribeDropped(
    t, s, makeSubs(6), 24,
    'maxSubscriptions exceeded: 5 topic filters in a single SUBSCRIBE'
  )
})

// The cap also applies cumulatively: repeated SUBSCRIBE packets over one
// connection must not accumulate more live subscriptions than the cap, which is
// the growth that drives the broker into a memory/GC death spiral. Filters past
// the cap get the MQTT 3.1.1 per-filter failure code instead of a disconnect.
test('maxSubscriptions: filters past the per-client cap are refused with 0x80', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 5 } })

  await subscribeMultiple(t, s, makeSubs(3), [0, 0, 0])

  // 3 live + 3 new: the third new filter would be the 6th
  await subscribeMultiple(t, s, makeSubs(3, 'other'), [0, 0, 128])

  const client = s.broker.clients['my-client']
  t.assert.ok(client, 'client stays connected')
  t.assert.equal(Object.keys(client.subscriptions).length, 5)
  t.assert.equal(client.subscriptions['other/2'], undefined)
})

// Regression: the running total was read from client.subscriptions, which is
// only written after the async persistence step, so SUBSCRIBEs pipelined in one
// chunk on a persistent session all passed the check (200 live with a cap of 10).
// Three filters per packet, so one packet is split between granted and refused.
test('maxSubscriptions: pipelined SUBSCRIBEs on a persistent session cannot pass the cap', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 10 },
    connect: { clean: false }
  })
  const errors = []
  s.broker.on('clientError', (client, err) => errors.push(err))

  const packets = []
  for (let p = 0; p < 20; p++) {
    packets.push(mqtt.generate({ cmd: 'subscribe', messageId: p + 1, subscriptions: makeSubs(3, `p${p}`) }))
  }
  s.conn.write(Buffer.concat(packets))

  let granted = 0
  for (let p = 0; p < 20; p++) {
    const { value: suback } = await s.outStream.next()
    t.assert.equal(suback.cmd, 'suback')
    granted += suback.granted.filter(qos => qos !== 128).length
  }

  t.assert.equal(granted, 10, 'only cap-many filters granted across all packets')
  t.assert.deepEqual(errors, [])
  const client = s.broker.clients['my-client']
  t.assert.equal(Object.keys(client.subscriptions).length, 10)
  t.assert.equal(client._pendingSubscriptions.size, 0, 'every reservation is released')
  // refused filters must not be persisted, or session restore (uncapped) brings them back
  const stored = await s.broker.persistence.subscriptionsByClient(client)
  t.assert.equal(stored.length, 10)
})

// The same new topic in two pipelined packets takes one slot, not two.
test('maxSubscriptions: one topic pending in two packets takes one slot', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 1 },
    connect: { clean: false }
  })

  s.conn.write(Buffer.concat([1, 2].map(messageId =>
    mqtt.generate({ cmd: 'subscribe', messageId, subscriptions: [{ topic: 'same', qos: 0 }] }))))

  for (let i = 0; i < 2; i++) {
    const { value: suback } = await s.outStream.next()
    t.assert.deepEqual(structuredClone(suback.granted), [0])
  }
  t.assert.equal(s.broker.clients['my-client']._pendingSubscriptions.size, 0)
})

// A slot shared by two in-flight packets stays held until both settle: the
// first being denied must not free it while the second can still subscribe.
test('maxSubscriptions: a shared pending slot is held until its last packet settles', async (t) => {
  let allowSecond
  const secondAllowed = new Promise(resolve => { allowSecond = resolve })
  let calls = 0
  const s = await createAndConnect(t, {
    broker: {
      maxSubscriptions: 1,
      authorizeSubscribe: (client, sub, cb) => {
        if (sub.topic !== 'shared') return cb(null, sub)
        // deny the first asynchronously, so both packets are in flight at once
        if (++calls === 1) return setImmediate(cb, null, null)
        secondAllowed.then(() => cb(null, sub))
      }
    }
  })

  s.conn.write(Buffer.concat([1, 2].map(messageId =>
    mqtt.generate({ cmd: 'subscribe', messageId, subscriptions: [{ topic: 'shared', qos: 0 }] }))))
  const { value: first } = await s.outStream.next()
  t.assert.deepEqual(structuredClone(first.granted), [128])

  // packet 2 still holds the slot for 'shared'
  s.inStream.write({ cmd: 'subscribe', messageId: 3, subscriptions: [{ topic: 'other', qos: 0 }] })
  const { value: third } = await s.outStream.next()
  t.assert.equal(third.messageId, 3)
  t.assert.deepEqual(structuredClone(third.granted), [128])

  allowSecond()
  const { value: second } = await s.outStream.next()
  t.assert.deepEqual(structuredClone(second.granted), [0])
  t.assert.deepEqual(Object.keys(s.broker.clients['my-client'].subscriptions), ['shared'])
})

// A filter the authorizer denies gives its slot back.
test('maxSubscriptions: a denied filter releases its slot', async (t) => {
  const s = await createAndConnect(t, {
    broker: {
      maxSubscriptions: 1,
      authorizeSubscribe: (client, sub, cb) => cb(null, sub.topic === 'denied' ? null : sub)
    }
  })

  await subscribeMultiple(t, s, [{ topic: 'denied', qos: 0 }], [128])
  await subscribeMultiple(t, s, [{ topic: 'allowed', qos: 0 }], [0])
})

// Unsubscribing frees the slot for a new topic.
test('maxSubscriptions: unsubscribing frees a slot', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 1 } })

  await subscribeMultiple(t, s, [{ topic: 'first', qos: 0 }], [0])
  s.inStream.write({ cmd: 'unsubscribe', messageId: 30, unsubscriptions: ['first'] })
  const { value: unsuback } = await s.outStream.next()
  t.assert.equal(unsuback.cmd, 'unsuback')
  await subscribeMultiple(t, s, [{ topic: 'second', qos: 0 }], [0])
})

// The server-side client.subscribe() API is capped like the wire path.
test('maxSubscriptions: client.subscribe() counts against the cap', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 1 } })
  const client = s.broker.clients['my-client']

  await subscribeMultiple(t, s, [{ topic: 'wire', qos: 0 }], [0])

  const event = once(s.broker, 'subscribe')
  await new Promise((resolve, reject) => client.subscribe({ topic: 'api', qos: 0 }, err => err ? reject(err) : resolve()))
  const [subs] = await event
  t.assert.deepEqual(subs.map(sub => sub.qos), [128])
  t.assert.equal(client.subscriptions.api, undefined)

  const err = await new Promise(resolve => client.subscribe([{ topic: 'x', qos: 0 }, { topic: 'y', qos: 0 }], resolve))
  t.assert.equal(err.message, 'maxSubscriptions exceeded: 1 topic filters in a single SUBSCRIBE')
})

// $SYS/<id>/new/subscribes lists only subscriptions that were created or
// changed, so replaying a SUBSCRIBE (which takes no new slot) causes no fan-out.
test('maxSubscriptions: $SYS new/subscribes lists only new or changed filters', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 2 } })
  const broadcasts = []
  s.broker.mq.on(`$SYS/${s.broker.id}/new/subscribes`, (packet, cb) => {
    broadcasts.push(JSON.parse(packet.payload.toString()).subs)
    cb()
  })

  await subscribeMultiple(t, s, makeSubs(2), [0, 0])
  // a replay and a filter over the cap: nothing new, nothing broadcast
  await subscribeMultiple(t, s, makeSubs(2), [0, 0])
  await subscribeMultiple(t, s, [{ topic: 'over', qos: 0 }], [128])
  // a qos change is a changed subscription
  await subscribeMultiple(t, s, [{ topic: 'topic/0', qos: 1 }], [1])
  await immediate()

  t.assert.deepEqual(broadcasts, [
    [{ topic: 'topic/0', qos: 0 }, { topic: 'topic/1', qos: 0 }],
    [{ topic: 'topic/0', qos: 1 }]
  ])
})

// Re-subscribing a topic the client already holds must not consume a new slot,
// so a legitimate re-subscribe at the cap is not treated as an overflow.
test('maxSubscriptions: re-subscribing an existing topic does not consume a slot', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 2 } })

  await subscribeMultiple(t, s, makeSubs(2), [0, 0])

  // Same two topics again: still at 2/2, must be accepted (suback, no error).
  await subscribeMultiple(t, s, makeSubs(2), [0, 0])

  // Now a genuinely new topic would push to 3/2: refused.
  await subscribeMultiple(t, s, [{ topic: 'brand/new', qos: 0 }], [128])
})

// Requests at or under the cap succeed normally.
test('maxSubscriptions: subscriptions at the cap are granted normally', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 5 } })

  const packet = await subscribeMultiple(t, s, makeSubs(5), [0, 0, 0, 0, 0])
  t.assert.deepEqual(structuredClone(packet.granted), [0, 0, 0, 0, 0])
})

// The default cap (1000) protects a stock broker — a packet above it is dropped.
test('maxSubscriptions: the default cap applies when not configured', async (t) => {
  const s = await createAndConnect(t)

  await expectSubscribeDropped(
    t, s, makeSubs(1001), 24,
    'maxSubscriptions exceeded: 1000 topic filters in a single SUBSCRIBE'
  )
})

// 0 opts out of the bound, restoring pre-fix behaviour.
test('maxSubscriptions: 0 disables the bound', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 0 } })

  // 1001 is above the default (1000) — with 0 it must still be granted.
  const subs = makeSubs(1001)
  const packet = await subscribeMultiple(t, s, subs, subs.map(() => 0))
  t.assert.equal(packet.granted.length, 1001)
})
