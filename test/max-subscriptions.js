import { test } from 'node:test'
import { once } from 'node:events'
import { setImmediate as immediate } from 'node:timers/promises'
import mqtt from 'mqtt-packet'
import { Aedes } from '../aedes.js'
import { connect, createAndConnect, nextPacket, setup, subscribeMultiple } from './helper.js'

// one socket write, so the broker handles the packets in a single parser batch
function writePipelined (s, packets) {
  s.conn.write(Buffer.concat(packets.map(packet => mqtt.generate(packet))))
}

function makeSubs (count, prefix = 'topic') {
  const subscriptions = []
  for (let i = 0; i < count; i++) {
    subscriptions.push({ topic: `${prefix}/${i}`, qos: 0 })
  }
  return subscriptions
}

async function expectSubscribeDropped (t, s, subscriptions, expectedMessage) {
  const clientError = once(s.broker, 'clientError')
  const clientDisconnect = once(s.broker, 'clientDisconnect')

  s.inStream.write({ cmd: 'subscribe', messageId: 24, subscriptions })

  const [client, err] = await clientError
  t.assert.ok(client, 'clientError is emitted with the client')
  t.assert.equal(err.message, expectedMessage)

  await clientDisconnect
  t.assert.equal(s.broker.clients[client.id], undefined, 'client is dropped after exceeding the cap')
}

// Without the cap, Remaining Length (~256 MiB) is the only bound on filters per packet.
test('maxSubscriptions: an over-limit SUBSCRIBE packet drops the connection', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 5 } })

  await expectSubscribeDropped(
    t, s, makeSubs(6),
    'maxSubscriptions exceeded: 5 topic filters in a single SUBSCRIBE'
  )
})

// On a persistent session the over-limit packet is rejected before any filter is stored.
test('maxSubscriptions: an over-limit SUBSCRIBE on a persistent session stores nothing', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 5 },
    connect: { clean: false }
  })

  await expectSubscribeDropped(
    t, s, makeSubs(6),
    'maxSubscriptions exceeded: 5 topic filters in a single SUBSCRIBE'
  )
  const stored = await s.broker.persistence.subscriptionsByClient({ id: 'my-client' })
  t.assert.deepEqual(stored ?? [], [])
})

// Past the running total, filters get the MQTT 3.1.1 per-filter failure code.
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

// SUBSCRIBEs pipelined in one chunk on a persistent session (async persistence
// write) share the cap, and refused filters are not persisted. Three filters per
// packet, so one packet is split between granted and refused.
test('maxSubscriptions: pipelined SUBSCRIBEs on a persistent session cannot pass the cap', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 10 },
    connect: { clean: false }
  })
  const errors = []
  s.broker.on('clientError', (client, err) => errors.push(err))

  const packets = []
  for (let p = 0; p < 20; p++) {
    packets.push({ cmd: 'subscribe', messageId: p + 1, subscriptions: makeSubs(3, `p${p}`) })
  }
  writePipelined(s, packets)

  let granted = 0
  for (let p = 0; p < 20; p++) {
    const suback = await nextPacket(s)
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

  writePipelined(s, [1, 2].map(messageId =>
    ({ cmd: 'subscribe', messageId, subscriptions: [{ topic: 'same', qos: 0 }] })))

  for (let i = 0; i < 2; i++) {
    const suback = await nextPacket(s)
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

  writePipelined(s, [1, 2].map(messageId =>
    ({ cmd: 'subscribe', messageId, subscriptions: [{ topic: 'shared', qos: 0 }] })))
  const first = await nextPacket(s)
  t.assert.deepEqual(structuredClone(first.granted), [128])

  // packet 2 still holds the slot for 'shared'
  s.inStream.write({ cmd: 'subscribe', messageId: 3, subscriptions: [{ topic: 'other', qos: 0 }] })
  const third = await nextPacket(s)
  t.assert.equal(third.messageId, 3)
  t.assert.deepEqual(structuredClone(third.granted), [128])

  allowSecond()
  const second = await nextPacket(s)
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
  const unsuback = await nextPacket(s)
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

// $SYS/<aedes.id>/new/subscribes lists only subscriptions that were created or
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

  await subscribeMultiple(t, s, makeSubs(5), [0, 0, 0, 0, 0])
})

// The default cap (1000) protects a stock broker — a packet above it is dropped.
test('maxSubscriptions: the default cap applies when not configured', async (t) => {
  const s = await createAndConnect(t)

  await expectSubscribeDropped(
    t, s, makeSubs(1001),
    'maxSubscriptions exceeded: 1000 topic filters in a single SUBSCRIBE'
  )
})

// 0 opts out of the bound, restoring pre-fix behaviour.
test('maxSubscriptions: 0 disables the bound', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 0 } })

  // 1001 is above the default (1000) — with 0 it must still be granted.
  const subs = makeSubs(1001)
  await subscribeMultiple(t, s, subs, subs.map(() => 0))
})

// A bad value falls back to the default instead of disabling the cap.
test('maxSubscriptions: a bad value falls back to the default, it does not disable the cap', async (t) => {
  for (const bad of [-1, NaN, 'lots', 1.5]) {
    const broker = await Aedes.createBroker({ maxSubscriptions: bad })
    t.after(() => broker.close())
    t.assert.equal(broker.maxSubscriptions, 1000, `${String(bad)} -> default`)
  }
})

// authorizeSubscribe may rewrite sub.topic in place (docs/Aedes.md); the slot
// must be released under the topic that was reserved.
test('maxSubscriptions: a topic rewritten by authorizeSubscribe releases its slot', async (t) => {
  const s = await createAndConnect(t, {
    broker: {
      maxSubscriptions: 1,
      authorizeSubscribe: (client, sub, cb) => {
        sub.topic = 'tenant/' + sub.topic
        cb(null, sub)
      }
    }
  })
  const client = s.broker.clients['my-client']

  for (let i = 0; i < 3; i++) {
    await subscribeMultiple(t, s, [{ topic: `t${i}`, qos: 0 }], [0])
    s.inStream.write({ cmd: 'unsubscribe', messageId: 30, unsubscriptions: [`tenant/t${i}`] })
    await nextPacket(s)
  }
  t.assert.equal(client._pendingSubscriptions.size, 0)
})

// A filter denied by authorizeSubscribe holds no slot, so it must not be
// persisted either, or a persistent session grows past the cap.
test('maxSubscriptions: denied filters are not persisted', async (t) => {
  const s = await createAndConnect(t, {
    broker: {
      maxSubscriptions: 5,
      authorizeSubscribe: (client, sub, cb) => cb(null, sub.topic.startsWith('denied/') ? null : sub)
    },
    connect: { clean: false }
  })

  for (let p = 0; p < 3; p++) {
    s.inStream.write({ cmd: 'subscribe', messageId: 24, subscriptions: [{ topic: 'allowed', qos: 1 }, ...makeSubs(3, `denied/${p}`)] })
    const suback = await nextPacket(s)
    t.assert.deepEqual(structuredClone(suback.granted), [1, 128, 128, 128])
  }

  const stored = await s.broker.persistence.subscriptionsByClient(s.broker.clients['my-client'])
  t.assert.deepEqual(stored.map(sub => sub.topic), ['allowed'])
})

// A reservation is released when the persistence write fails.
test('maxSubscriptions: a failed persistence write releases its slot', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 5 },
    connect: { clean: false }
  })
  const client = s.broker.clients['my-client']
  s.broker.persistence.addSubscriptions = async () => { throw new Error('store down') }

  const clientError = once(s.broker, 'clientError')
  s.inStream.write({ cmd: 'subscribe', messageId: 24, subscriptions: makeSubs(2) })
  const [, err] = await clientError
  t.assert.equal(err.message, 'store down')
  t.assert.equal(client._pendingSubscriptions.size, 0)
})

// A pipelined re-subscribe of a live topic takes no second slot while pending.
test('maxSubscriptions: a pending re-subscribe of a live topic takes no extra slot', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 2 },
    connect: { clean: false }
  })
  await subscribeMultiple(t, s, [{ topic: 'live', qos: 0 }], [0])

  writePipelined(s, ['live', 'new', 'over'].map((topic, i) =>
    ({ cmd: 'subscribe', messageId: i + 1, subscriptions: [{ topic, qos: 0 }] })))

  const granted = {}
  for (let i = 0; i < 3; i++) {
    const suback = await nextPacket(s)
    granted[suback.messageId] = suback.granted[0]
  }
  t.assert.deepEqual(granted, { 1: 0, 2: 0, 3: 128 })
})

// Duplicate filters in one packet are deduped before the per-packet check.
test('maxSubscriptions: duplicate filters count once against the per-packet cap', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 5 } })
  const same = Array.from({ length: 6 }, () => ({ topic: 'same', qos: 0 }))

  await subscribeMultiple(t, s, same, [0])
})

// Session restore is not capped, and restored filters count toward the cap.
test('maxSubscriptions: restored subscriptions are kept and count toward the cap', async (t) => {
  const broker = await Aedes.createBroker({ maxSubscriptions: 3 })
  t.after(() => broker.close())
  const opts = { connect: { clean: false, clientId: 'restore-me' } }

  const first = setup(broker)
  await connect(first, opts)
  await subscribeMultiple(t, first, makeSubs(3), [0, 0, 0])
  const gone = once(broker, 'clientDisconnect')
  first.inStream.write({ cmd: 'disconnect' })
  await gone

  // a lowered cap must not drop subscriptions stored under the old one
  broker.maxSubscriptions = 2
  const second = setup(broker)
  await connect(second, opts)
  const client = broker.clients['restore-me']
  t.assert.equal(Object.keys(client.subscriptions).length, 3, 'all stored filters restored')
  t.assert.equal(client._pendingSubscriptions.size, 0, 'restore takes no reservation')

  await subscribeMultiple(t, second, [{ topic: 'topic/0', qos: 0 }], [0])
  await subscribeMultiple(t, second, [{ topic: 'new', qos: 0 }], [128])
})

// The live count follows subscribe and unsubscribe, and a pipelined duplicate
// UNSUBSCRIBE of one topic frees its slot once, not twice.
test('maxSubscriptions: a duplicate pipelined UNSUBSCRIBE frees one slot', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 2 } })
  const client = s.broker.clients['my-client']
  await subscribeMultiple(t, s, makeSubs(2), [0, 0])
  t.assert.equal(client._subscriptionCount, 2)

  writePipelined(s, [1, 2].map(messageId =>
    ({ cmd: 'unsubscribe', messageId, unsubscriptions: ['topic/0'] })))
  await nextPacket(s)
  await nextPacket(s)
  t.assert.equal(client._subscriptionCount, 1)

  await subscribeMultiple(t, s, makeSubs(2, 'more'), [0, 128])
})

// Replaying a held filter or changing its QoS keeps the live count, so neither
// frees a slot.
test('maxSubscriptions: replay and QoS change keep the live count', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 3 } })
  const client = s.broker.clients['my-client']

  await subscribeMultiple(t, s, makeSubs(2), [0, 0])
  await subscribeMultiple(t, s, [{ topic: 'topic/0', qos: 0 }, { topic: 'topic/1', qos: 1 }], [0, 1])
  t.assert.equal(client._subscriptionCount, 2)
  t.assert.equal(client._subscriptionCount, Object.keys(client.subscriptions).length)

  await subscribeMultiple(t, s, makeSubs(2, 'new'), [0, 128])
})

// An UNSUBSCRIBE whose removal is still in flight must not drop the entry a
// pipelined SUBSCRIBE of the same topic put in its place: that entry is routed,
// and untracked it would outlive the client in the broker's routing trie.
test('maxSubscriptions: a SUBSCRIBE pipelined behind UNSUBSCRIBE stays tracked', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 2 } })
  const client = s.broker.clients['my-client']
  await subscribeMultiple(t, s, [{ topic: 'a/b', qos: 0 }], [0])

  writePipelined(s, [
    { cmd: 'unsubscribe', messageId: 1, unsubscriptions: ['a/b'] },
    { cmd: 'subscribe', messageId: 2, subscriptions: [{ topic: 'a/b', qos: 1 }] }
  ])
  await nextPacket(s)
  await nextPacket(s)

  t.assert.equal(client.subscriptions['a/b']?.qos, 1, 'the later SUBSCRIBE wins')
  t.assert.equal(client._subscriptionCount, 1)
  // mqemitter has no public listener count; the leak lives in its matcher
  t.assert.equal(s.broker.mq._matcher.match('a/b').length, 1, 'one routed listener')

  const closed = once(s.broker, 'clientDisconnect')
  s.inStream.write({ cmd: 'disconnect' })
  await closed
  t.assert.equal(s.broker.mq._matcher.match('a/b').length, 0, 'nothing left in the trie')
})

// A held filter and a new one in one packet take one slot between them.
test('maxSubscriptions: a held filter beside a new one takes no extra slot', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 2 } })

  await subscribeMultiple(t, s, [{ topic: 'a', qos: 0 }], [0])
  await subscribeMultiple(t, s, [{ topic: 'a', qos: 0 }, { topic: 'b', qos: 0 }], [0, 0])
})

// In-flight SUBSCRIBEs are tracked with the cap off too, so a later
// UNSUBSCRIBE can see the filter as held (MQTT-3.10.4-1).
test('maxSubscriptions: in-flight SUBSCRIBEs are tracked with the cap off', async (t) => {
  let allow, called
  const allowed = new Promise(resolve => { allow = resolve })
  const authorizing = new Promise(resolve => { called = resolve })
  const s = await createAndConnect(t, {
    broker: {
      maxSubscriptions: 0,
      authorizeSubscribe: (client, sub, cb) => {
        called()
        allowed.then(() => cb(null, sub))
      }
    }
  })
  const client = s.broker.clients['my-client']

  s.inStream.write({ cmd: 'subscribe', messageId: 24, subscriptions: [{ topic: 'a', qos: 0 }] })
  await authorizing
  t.assert.equal(client._pendingSubscriptions.get('a'), 1)

  allow()
  const suback = await nextPacket(s)
  t.assert.deepEqual(structuredClone(suback.granted), [0])
  t.assert.equal(client._pendingSubscriptions.size, 0)
})

// An authorizeSubscribe that calls back twice releases its filter once.
test('maxSubscriptions: a double authorizeSubscribe callback releases once', async (t) => {
  const s = await createAndConnect(t, {
    broker: {
      maxSubscriptions: 2,
      authorizeSubscribe: (client, sub, cb) => {
        cb(null, sub)
        cb(null, sub)
      }
    }
  })
  const client = s.broker.clients['my-client']

  await subscribeMultiple(t, s, [{ topic: 'a', qos: 0 }], [0])
  await immediate()
  t.assert.equal(client._pendingSubscriptions.size, 0)
  t.assert.equal(client._subscriptionCount, 1)
})

// At the cap, a pending re-subscribe still passes and a new filter is refused.
test('maxSubscriptions: at the cap a pending re-subscribe passes and a new filter does not', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 1 },
    connect: { clean: false }
  })
  await subscribeMultiple(t, s, [{ topic: 'live', qos: 0 }], [0])

  writePipelined(s, ['live', 'new'].map((topic, i) =>
    ({ cmd: 'subscribe', messageId: i + 1, subscriptions: [{ topic, qos: 0 }] })))

  const granted = {}
  for (let i = 0; i < 2; i++) {
    const suback = await nextPacket(s)
    granted[suback.messageId] = suback.granted[0]
  }
  t.assert.deepEqual(granted, { 1: 0, 2: 128 })
})
