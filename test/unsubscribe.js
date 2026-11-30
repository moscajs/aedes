import { test } from 'node:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import mqtt from 'mqtt-packet'
import { Aedes } from '../aedes.js'
import {
  setup,
  connect,
  subscribe,
  createAndConnect,
  nextPacket,
  nextPacketWithTimeOut,
  checkNoPacket,
  withTimeout
} from './helper.js'

// Regression tests for GHSA-c2x5-2w4r-hm72: an UNSUBSCRIBE of many filters the
// client does not hold must cost no persistence call and no $SYS broadcast.

// Fail fast instead of hanging to the suite timeout when an awaited event never fires.
const TIMEOUT = 2000
async function onceOrFail (emitter, event) {
  const res = await withTimeout(once(emitter, event), TIMEOUT, null)
  if (res === null) throw new Error(`timed out waiting for '${event}'`)
  return res
}

function ghostTopics (n) {
  return Array.from({ length: n }, (_, i) => `ghost/${i}`)
}

test('unsubscribe: a persistent session sends persistence only the filters it holds, once each', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'persistent' } })
  await subscribe(t, s, 'a', 1)
  await subscribe(t, s, 'b', 1)
  const removeSubscriptions = t.mock.method(s.broker.persistence, 'removeSubscriptions')

  s.inStream.write({ cmd: 'unsubscribe', messageId: 70, unsubscriptions: ['ghost/1', 'ghost/2'] })
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  t.assert.equal(removeSubscriptions.mock.callCount(), 0, 'no persistence call when nothing matched')

  s.inStream.write({ cmd: 'unsubscribe', messageId: 71, unsubscriptions: ['a', 'ghost/1', 'b', 'a'] })
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  t.assert.deepEqual(removeSubscriptions.mock.calls.map(c => c.arguments[1]), [['a', 'b']])

  const restored = await s.broker.persistence.subscriptionsByClient({ id: 'persistent' })
  t.assert.deepEqual(restored, [], 'held filters are gone from persistence')
})

for (const maxSubscriptions of [1000, 0]) {
  test(`unsubscribe: a persistent session removes a filter whose SUBSCRIBE is still in flight (maxSubscriptions: ${maxSubscriptions})`, async (t) => {
    const s = await createAndConnect(t, { broker: { maxSubscriptions }, connect: { clean: false, clientId: 'in-flight' } })

    // one read: the UNSUBSCRIBE arrives while the SUBSCRIBE is still being persisted
    s.conn.write(Buffer.concat([
      mqtt.generate({ cmd: 'subscribe', messageId: 72, subscriptions: [{ topic: 'a', qos: 1 }] }),
      mqtt.generate({ cmd: 'unsubscribe', messageId: 73, unsubscriptions: ['a'] })
    ]))
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'suback')
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
    await delay(50)

    t.assert.deepEqual(Object.keys(s.client.subscriptions), [], 'not subscribed in memory')
    t.assert.deepEqual(await s.broker.persistence.subscriptionsByClient({ id: 'in-flight' }), [], 'not subscribed in persistence')
  })
}

test('unsubscribe: a filter subscribed while persistence removes the others stays subscribed', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'late-subscribe' } })
  await subscribe(t, s, 'a', 1)
  const removeSubscriptions = s.broker.persistence.removeSubscriptions.bind(s.broker.persistence)
  t.mock.method(s.broker.persistence, 'removeSubscriptions', async (client, subs) => {
    await delay(30)
    return removeSubscriptions(client, subs)
  })

  // 'b' is not held when the UNSUBSCRIBE arrives, then subscribed before its removal ends
  s.inStream.write({ cmd: 'unsubscribe', messageId: 77, unsubscriptions: ['a', 'b'] })
  await subscribe(t, s, 'b', 1, 78)
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')

  t.assert.deepEqual(Object.keys(s.client.subscriptions), ['b'], 'b stays subscribed in memory')
  const stored = await s.broker.persistence.subscriptionsByClient({ id: 'late-subscribe' })
  t.assert.deepEqual(stored.map(sub => sub.topic), ['b'], 'and in persistence')
})

test('unsubscribe: a removed filter frees its maxSubscriptions slot at once', async (t) => {
  const s = await createAndConnect(t, { broker: { maxSubscriptions: 2 } })
  await subscribe(t, s, 'a', 0)
  await subscribe(t, s, 'b', 0)

  // one read: the SUBSCRIBE is checked before the broker removal of 'a' completes
  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'unsubscribe', messageId: 74, unsubscriptions: ['a'] }),
    mqtt.generate({ cmd: 'subscribe', messageId: 75, subscriptions: [{ topic: 'c', qos: 0 }] })
  ]))
  const packets = [await nextPacketWithTimeOut(s, TIMEOUT), await nextPacketWithTimeOut(s, TIMEOUT)]
  const suback = packets.find(p => p?.cmd === 'suback')
  t.assert.deepEqual(suback?.granted, [0], "'c' takes the slot 'a' freed")
  t.assert.equal(s.client._subscriptionCount, Object.keys(s.client.subscriptions).length)
})

test('unsubscribe: a persistence failure drops the connection without an UNSUBACK', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'persist-fails' } })
  await subscribe(t, s, 'a', 1)
  t.mock.method(s.broker.persistence, 'removeSubscriptions', async () => { throw new Error('store down') })

  const errP = onceOrFail(s.broker, 'clientError')
  s.inStream.write({ cmd: 'unsubscribe', messageId: 76, unsubscriptions: ['a'] })
  const [, err] = await errP
  t.assert.equal(err.message, 'store down')
  t.assert.strictEqual(await withTimeout(nextPacket(s), TIMEOUT, 'timeout'), null, 'connection closed, no UNSUBACK')
})

async function brokerWithMonitor (t) {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const monitor = setup(broker)
  await connect(monitor, { connect: { clientId: 'monitor' } })
  await subscribe(t, monitor, `$SYS/${broker.id}/new/unsubscribes`, 0)

  const s = setup(broker)
  await connect(s, { connect: { clientId: 'attacker' } })
  return { broker, monitor, s }
}

test('unsubscribe: 10k filters the client does not hold get one UNSUBACK and nothing else', async (t) => {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const monitor = setup(broker)
  await connect(monitor, { connect: { clientId: 'monitor' } })
  await subscribe(t, monitor, `$SYS/${broker.id}/new/unsubscribes`, 0)

  const s = setup(broker)
  await connect(s, { connect: { clean: false, clientId: 'ghosts' } })
  await subscribe(t, s, 'held', 1)
  const removeSubscriptions = t.mock.method(broker.persistence, 'removeSubscriptions')
  const unsubscribeEvent = t.mock.fn()
  broker.on('unsubscribe', unsubscribeEvent)

  s.inStream.write({ cmd: 'unsubscribe', messageId: 41, unsubscriptions: ghostTopics(10000) })
  const ack = await nextPacketWithTimeOut(s, TIMEOUT)
  t.assert.equal(ack?.cmd, 'unsuback')
  t.assert.equal(ack.messageId, 41)
  await checkNoPacket(t, s, 100)

  t.assert.equal(removeSubscriptions.mock.callCount(), 0, 'no persistence call')
  t.assert.equal(unsubscribeEvent.mock.callCount(), 0, 'no unsubscribe event')
  await checkNoPacket(t, monitor, 100)
  t.assert.deepEqual(Object.keys(s.client.subscriptions), ['held'], 'held subscription untouched')
})

test('$SYS/unsubscribes: the event and the broadcast carry only the subscriptions actually removed, once each', async (t) => {
  const { broker, monitor, s } = await brokerWithMonitor(t)
  await subscribe(t, s, 'a', 0)
  await subscribe(t, s, 'b', 0)

  const eventP = onceOrFail(broker, 'unsubscribe')
  s.inStream.write({
    cmd: 'unsubscribe',
    messageId: 52,
    unsubscriptions: ['a', 'ghost/1', 'b', 'a', 'a', 'ghost/2']
  })

  const ack = await nextPacketWithTimeOut(s, TIMEOUT)
  t.assert.equal(ack?.cmd, 'unsuback')

  const [unsubscriptions, client] = await eventP
  t.assert.deepEqual(unsubscriptions, ['a', 'b'], 'event: removed filters only, in request order, no duplicates')
  t.assert.equal(client.id, 'attacker')

  const pub = await nextPacketWithTimeOut(monitor, TIMEOUT)
  t.assert.equal(pub?.topic, `$SYS/${broker.id}/new/unsubscribes`)
  const payload = JSON.parse(pub.payload.toString('utf8'))
  t.assert.deepEqual(payload.subs, unsubscriptions, '$SYS payload matches the event')
})

test('$SYS/unsubscribes: pipelined UNSUBSCRIBEs of one held filter report it once', async (t) => {
  const { broker, s } = await brokerWithMonitor(t)
  await subscribe(t, s, 'a', 0)
  const unsubscribe = t.mock.fn()
  broker.on('unsubscribe', unsubscribe)

  const packets = []
  for (let i = 0; i < 10; i++) {
    packets.push(mqtt.generate({ cmd: 'unsubscribe', messageId: 80 + i, unsubscriptions: ['a'] }))
  }
  // one write, so every packet is handled before the first broker removal completes
  s.conn.write(Buffer.concat(packets))
  await onceOrFail(broker, 'unsubscribe')
  await delay(50)
  t.assert.equal(unsubscribe.mock.callCount(), 1)
})

test('unsubscribe: a failed broker removal keeps the subscription for close() to retry', async (t) => {
  const s = await createAndConnect(t, { connect: { clientId: 'failing' } })
  await subscribe(t, s, 'a', 0)
  const brokerUnsubscribe = t.mock.method(s.broker, 'unsubscribe', (topic, func, done) => done(new Error('boom')))

  const disconnectP = onceOrFail(s.broker, 'clientDisconnect')
  s.inStream.write({ cmd: 'unsubscribe', messageId: 90, unsubscriptions: ['a'] })
  await disconnectP

  const topics = brokerUnsubscribe.mock.calls.map(c => c.arguments[0])
  t.assert.deepEqual(topics, ['a', 'a'], 'the UNSUBSCRIBE, then the close() cleanup')
  // each failed removal puts the subscription back with its slot
  t.assert.equal(s.client._subscriptionCount, Object.keys(s.client.subscriptions).length)
})

test('unsubscribe: a failed broker removal does not clobber a SUBSCRIBE that replaced it', async (t) => {
  const s = await createAndConnect(t, { connect: { clientId: 'resubscribed' } })
  await subscribe(t, s, 'a', 0)
  const oldFunc = s.client.subscriptions.a.func
  const brokerUnsubscribe = t.mock.method(s.broker, 'unsubscribe', (topic, func, done) => setImmediate(done, new Error('boom')))

  const disconnectP = onceOrFail(s.broker, 'clientDisconnect')
  // one write: the SUBSCRIBE lands while the removal of 'a' is still pending
  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'unsubscribe', messageId: 91, unsubscriptions: ['a'] }),
    mqtt.generate({ cmd: 'subscribe', messageId: 92, subscriptions: [{ topic: 'a', qos: 1 }] })
  ]))
  await disconnectP

  // the close() cleanup removes the new subscription, not the stale one
  const [first, second] = brokerUnsubscribe.mock.calls.map(c => c.arguments[1])
  t.assert.equal(first, oldFunc)
  t.assert.notEqual(second, oldFunc)
})

for (const clean of [true, false]) {
  test(`unsubscribe: the disconnect cleanup removes every live subscription (clean: ${clean})`, async (t) => {
    const s = await createAndConnect(t, { connect: { clean, clientId: `cleanup-${clean}` } })
    for (let i = 0; i < 10; i++) {
      await subscribe(t, s, `topic/${i}`, 0)
    }

    const brokerUnsubscribe = t.mock.method(s.broker, 'unsubscribe')
    const unsubscribeEvent = t.mock.fn()
    s.broker.on('unsubscribe', unsubscribeEvent)
    const disconnectP = onceOrFail(s.broker, 'clientDisconnect')
    s.conn.destroy(null)
    await disconnectP

    t.assert.equal(brokerUnsubscribe.mock.callCount(), 10, 'every live subscription removed from the broker on close')
    // a persistent session keeps its subscriptions, so only a clean one reports them
    t.assert.equal(unsubscribeEvent.mock.callCount(), clean ? 1 : 0)
  })
}
