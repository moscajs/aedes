import { test } from 'node:test'
import { once } from 'node:events'
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises'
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

// A packet with more new filters than the cap keeps the connection: the extra
// filters get 0x80 and never reach authorizeSubscribe.
test('maxSubscriptions: a packet of cap+N new filters gets N x 0x80 and stays connected', async (t) => {
  let authorized = 0
  const s = await createAndConnect(t, {
    broker: {
      maxSubscriptions: 5,
      authorizeSubscribe: (client, sub, cb) => {
        authorized++
        cb(null, sub)
      }
    }
  })
  const errors = []
  s.broker.on('clientError', (client, err) => errors.push(err))

  await subscribeMultiple(t, s, makeSubs(8), [0, 0, 0, 0, 0, 128, 128, 128])
  t.assert.equal(authorized, 5, 'refused filters skip authorizeSubscribe')
  t.assert.deepEqual(errors, [])
  t.assert.ok(s.broker.clients['my-client'], 'client stays connected')
  await subscribeMultiple(t, s, [{ topic: 'topic/0', qos: 0 }], [0])
})

// Held filters always pass, so a packet re-sending more of them than the cap
// (a restored session after the cap was lowered) is granted in full.
test('maxSubscriptions: a packet of more held filters than the cap is fully granted', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 3 } })
  await subscribeMultiple(t, s, makeSubs(3), [0, 0, 0])

  s.broker.maxSubscriptions = 2
  await subscribeMultiple(t, s, makeSubs(3), [0, 0, 0])
  await subscribeMultiple(t, s, [{ topic: 'new', qos: 0 }], [128])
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

test('maxSubscriptions: client.subscribe() counts against the cap', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 1 } })
  const client = s.broker.clients['my-client']

  await subscribeMultiple(t, s, [{ topic: 'wire', qos: 0 }], [0])

  const event = once(s.broker, 'subscribe')
  await new Promise((resolve, reject) => client.subscribe({ topic: 'api', qos: 0 }, err => err ? reject(err) : resolve()))
  const [subs] = await event
  t.assert.deepEqual(subs.map(sub => sub.qos), [128])
  t.assert.equal(client.subscriptions.api, undefined)

  const second = once(s.broker, 'subscribe')
  const err = await new Promise(resolve => client.subscribe([{ topic: 'wire', qos: 0 }, { topic: 'x', qos: 0 }, { topic: 'y', qos: 0 }], resolve))
  t.assert.equal(err, undefined, 'no error past the cap')
  const [more] = await second
  t.assert.deepEqual(more.map(sub => sub.qos), [0, 128, 128])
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
  // a qos change is a changed subscription; the unchanged one beside it is left out
  await subscribeMultiple(t, s, [{ topic: 'topic/0', qos: 1 }, { topic: 'topic/1', qos: 0 }], [1, 0])
  await immediate()

  t.assert.deepEqual(broadcasts, [
    [{ topic: 'topic/0', qos: 0 }, { topic: 'topic/1', qos: 0 }],
    [{ topic: 'topic/0', qos: 1 }]
  ])
})

// Unlimited unless configured, like EMQX and VerneMQ.
test('maxSubscriptions: the default is unlimited', async (t) => {
  const s = await createAndConnect(t)
  t.assert.equal(s.broker.maxSubscriptions, 0)
})

// A bad value means unlimited, the same as the default.
test('maxSubscriptions: a bad value falls back to unlimited', async (t) => {
  for (const bad of [-1, NaN, Infinity, 'lots', '5000', 1.5]) {
    const broker = await Aedes.createBroker({ maxSubscriptions: bad })
    t.after(() => broker.close())
    t.assert.equal(broker.maxSubscriptions, 0, `${String(bad)} -> unlimited`)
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

test('maxSubscriptions: a filter repeated in one packet counts once', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 1 } })
  const same = Array.from({ length: 6 }, () => ({ topic: 'same', qos: 0 }))

  await subscribeMultiple(t, s, same, [0])
  t.assert.equal(s.broker.clients['my-client']._pendingSubscriptions.size, 0)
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

// A pending re-subscribe of a live topic is not counted again; at the cap the
// new filter is refused (and the pending scan stops early), below it granted.
for (const [max, expected] of [[1, 128], [2, 0]]) {
  test(`maxSubscriptions: a pending re-subscribe and a new filter with cap ${max}`, async (t) => {
    const s = await createAndConnect(t, {
      broker: { maxSubscriptions: max },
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
    t.assert.deepEqual(granted, { 1: 0, 2: expected })
  })
}

// A malformed filter closes the connection whether or not the cap refuses it.
test('maxSubscriptions: a malformed filter past the cap still closes the connection', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 1 } })
  await subscribeMultiple(t, s, [{ topic: 'held', qos: 0 }], [0])

  const clientError = once(s.broker, 'clientError')
  s.inStream.write({ cmd: 'subscribe', messageId: 25, subscriptions: [{ topic: 'a/#/b', qos: 0 }] })
  // a SUBACK instead of the error fails here rather than hanging
  const first = await Promise.race([clientError.then(([, err]) => err), nextPacket(s)])
  t.assert.ok(first instanceof Error, 'clientError, not a SUBACK')
  t.assert.match(first.message, /SUBSCRIBE/)
})

// A stored filter denied on restore is removed (GHSA-mc7q) and takes no slot.
test('maxSubscriptions: a filter denied on restore takes no slot', async (t) => {
  const broker = await Aedes.createBroker({ maxSubscriptions: 2 })
  t.after(() => broker.close())
  const opts = { connect: { clean: false, clientId: 'restore-deny' } }

  const first = setup(broker)
  await connect(first, opts)
  await subscribeMultiple(t, first, makeSubs(2), [0, 0])
  const gone = once(broker, 'clientDisconnect')
  first.inStream.write({ cmd: 'disconnect' })
  await gone

  broker.authorizeSubscribe = (client, sub, cb) => cb(null, sub.topic === 'topic/0' ? null : sub)
  const second = setup(broker)
  await connect(second, opts)
  const client = broker.clients['restore-deny']
  t.assert.equal(client._subscriptionCount, 1)
  t.assert.equal(client._pendingSubscriptions.size, 0)

  await subscribeMultiple(t, second, [{ topic: 'new', qos: 0 }], [0])
})

// A SUBSCRIBE of a held filter pipelined behind its UNSUBSCRIBE must end up
// stored, live and counted: stored-only filters return uncapped on restore.
test('maxSubscriptions: UNSUBSCRIBE then SUBSCRIBE of a held filter keeps store, live and count in step', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 2 },
    connect: { clean: false }
  })
  const client = s.broker.clients['my-client']
  await subscribeMultiple(t, s, [{ topic: 'held', qos: 1 }], [1])

  writePipelined(s, [
    { cmd: 'unsubscribe', messageId: 1, unsubscriptions: ['held'] },
    { cmd: 'subscribe', messageId: 2, subscriptions: [{ topic: 'held', qos: 1 }] }
  ])
  const acks = [await nextPacket(s), await nextPacket(s)]
  t.assert.deepEqual(acks.map(p => p.cmd).sort(), ['suback', 'unsuback'])
  await immediate()

  const stored = await s.broker.persistence.subscriptionsByClient(client)
  t.assert.deepEqual(stored.map(sub => sub.topic), ['held'])
  t.assert.deepEqual(Object.keys(client.subscriptions), ['held'])
  t.assert.equal(client._subscriptionCount, 1)
  // mqemitter has no public listener count
  t.assert.equal(s.broker.mq._matcher.match('held').length, 1, 'one routed listener')
})

// The slot is free as soon as the UNSUBSCRIBE arrives.
test('maxSubscriptions: a SUBSCRIBE pipelined behind an UNSUBSCRIBE at the cap gets the freed slot', async (t) => {
  const s = await createAndConnect(t, {
    broker: { maxSubscriptions: 1 },
    connect: { clean: false }
  })
  await subscribeMultiple(t, s, [{ topic: 'old', qos: 0 }], [0])

  writePipelined(s, [
    { cmd: 'unsubscribe', messageId: 1, unsubscriptions: ['old'] },
    { cmd: 'subscribe', messageId: 2, subscriptions: [{ topic: 'new', qos: 0 }] }
  ])
  const acks = [await nextPacket(s), await nextPacket(s)]
  const suback = acks.find(p => p.cmd === 'suback')
  t.assert.deepEqual(structuredClone(suback.granted), [0])
})

// UNSUBSCRIBE takes held filters out on arrival, part of this fix: the tests
// below cover that early claim.

// The claimed filter is unrouted at once: nothing is delivered for it while
// its store removal is pending, so no message can skip the granted-QoS lookup.
test('UNSUBSCRIBE: nothing is delivered for a filter whose removal is pending', async (t) => {
  const s = await createAndConnect(t, {
    connect: { clean: false }
  })
  await subscribeMultiple(t, s, [{ topic: 'q', qos: 1 }], [1])
  const remove = s.broker.persistence.removeSubscriptions.bind(s.broker.persistence)
  s.broker.persistence.removeSubscriptions = (...args) => delay(50).then(() => remove(...args))

  s.inStream.write({ cmd: 'unsubscribe', messageId: 30, unsubscriptions: ['q'] })
  await immediate()
  await immediate()
  s.broker.publish({ cmd: 'publish', topic: 'q', payload: 'late', qos: 2, retain: false })

  const first = await nextPacket(s)
  t.assert.equal(first.cmd, 'unsuback', 'no PUBLISH for the unsubscribed filter')
})

// A failed store removal closes the client and leaves no listener behind,
// even when the client closed while the removal was pending.
test('UNSUBSCRIBE: a failed store write leaves no listener behind', async (t) => {
  const s = await createAndConnect(t, {
    connect: { clean: false }
  })
  await subscribeMultiple(t, s, [{ topic: 'r', qos: 0 }], [0])
  let fail
  s.broker.persistence.removeSubscriptions = () => new Promise((resolve, reject) => { fail = reject })

  const gone = once(s.broker, 'clientDisconnect')
  s.inStream.write({ cmd: 'unsubscribe', messageId: 30, unsubscriptions: ['r'] })
  await immediate()
  s.conn.destroy()
  await gone
  fail(new Error('store down'))
  await immediate()
  await immediate()
  // mqemitter has no public listener count
  t.assert.equal(s.broker.mq._matcher.match('r').length, 0)
})

// A failed unroute is a client error.
for (const clean of [true, false]) {
  test(`UNSUBSCRIBE: a failed unroute is reported as a client error (clean: ${clean})`, async (t) => {
    const s = await createAndConnect(t, { connect: { clean } })
    await subscribeMultiple(t, s, [{ topic: 'u', qos: 0 }], [0])
    s.broker.unsubscribe = (topic, func, cb) => cb(new Error('mq down'))

    const clientError = once(s.broker, 'clientError')
    s.inStream.write({ cmd: 'unsubscribe', messageId: 30, unsubscriptions: ['u'] })
    // an UNSUBACK instead of the error fails here rather than hanging
    const first = await Promise.race([clientError.then(([, err]) => err), nextPacket(s)])
    t.assert.ok(first instanceof Error, 'clientError, not an UNSUBACK')
    t.assert.equal(first.message, 'mq down')
  })
}

// A store failure on a connected client is one client error and no UNSUBACK.
test('UNSUBSCRIBE: a failed store write is one client error and no UNSUBACK', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false } })
  await subscribeMultiple(t, s, [{ topic: 'f', qos: 0 }], [0])
  s.broker.persistence.removeSubscriptions = async () => { throw new Error('store down') }
  const errors = []
  s.broker.on('clientError', (client, err) => errors.push(err.message))

  const gone = once(s.broker, 'clientDisconnect')
  s.inStream.write({ cmd: 'unsubscribe', messageId: 30, unsubscriptions: ['f'] })
  const next = await nextPacket(s)
  t.assert.equal(next, null, 'no UNSUBACK')
  await gone
  await immediate()
  t.assert.deepEqual(errors, ['store down'])
})

// A client that closes while authorizeSubscribe is pending must not store its
// filters later: each reconnect would add another cap's worth, all restored.
test('maxSubscriptions: a closed client stores nothing after its authorizer answers', async (t) => {
  const broker = await Aedes.createBroker({
    maxSubscriptions: 2,
    authorizeSubscribe: (client, sub, cb) => setTimeout(cb, 30, null, sub)
  })
  t.after(() => broker.close())
  const opts = { connect: { clean: false, clientId: 'slow-acl' } }

  for (let round = 0; round < 3; round++) {
    const s = setup(broker)
    await connect(s, opts)
    s.inStream.write({ cmd: 'subscribe', messageId: 1, subscriptions: makeSubs(2, `r${round}`) })
    await immediate()
    s.conn.destroy()
    await immediate()
  }
  await delay(60)

  const stored = await broker.persistence.subscriptionsByClient({ id: 'slow-acl' })
  t.assert.ok((stored ?? []).length <= 2, `stored ${stored?.length} filters past the cap`)
})
