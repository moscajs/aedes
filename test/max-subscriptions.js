import { test } from 'node:test'
import { once } from 'node:events'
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
// the growth that drives the broker into a memory/GC death spiral.
test('maxSubscriptions: a client cannot accumulate more subscriptions than the cap', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 5 } })

  await subscribeMultiple(t, s, makeSubs(3), [0, 0, 0])

  // 3 live + 3 new would be 6 > 5.
  await expectSubscribeDropped(
    t, s, makeSubs(3, 'other'), 25,
    'maxSubscriptions exceeded: 5 total subscriptions per client'
  )
})

// Re-subscribing a topic the client already holds must not consume a new slot,
// so a legitimate re-subscribe at the cap is not treated as an overflow.
test('maxSubscriptions: re-subscribing an existing topic does not consume a slot', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 2 } })

  await subscribeMultiple(t, s, makeSubs(2), [0, 0])

  // Same two topics again: still at 2/2, must be accepted (suback, no error).
  await subscribeMultiple(t, s, makeSubs(2), [0, 0])

  // Now a genuinely new topic would push to 3/2: dropped.
  await expectSubscribeDropped(
    t, s, [{ topic: 'brand/new', qos: 0 }], 26,
    'maxSubscriptions exceeded: 2 total subscriptions per client'
  )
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
