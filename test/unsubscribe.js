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
  nextPacketWithTimeOut,
  checkNoPacket,
  withTimeout
} from './helper.js'

// GHSA-c2x5-2w4r-hm72: UNSUBSCRIBE handling of held, in-flight and unheld filters.

// Fail fast instead of hanging to the suite timeout when an awaited event never fires.
const TIMEOUT = 2000
async function onceOrFail (emitter, event) {
  const res = await withTimeout(once(emitter, event), TIMEOUT, null)
  if (res === null) throw new Error(`timed out waiting for '${event}'`)
  return res
}

test('unsubscribe: a persistent session sends persistence only the filters it holds, once each', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'persistent' } })
  await subscribe(t, s, 'a', 1)
  await subscribe(t, s, 'b', 1)
  const removeSubscriptions = t.mock.method(s.broker.persistence, 'removeSubscriptions')

  s.inStream.write({ cmd: 'unsubscribe', messageId: 71, unsubscriptions: ['a', 'ghost/1', 'b', 'a'] })
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  t.assert.deepEqual(removeSubscriptions.mock.calls.map(c => c.arguments[1]), [['a', 'b']])

  const restored = await s.broker.persistence.subscriptionsByClient({ id: 'persistent' })
  t.assert.deepEqual(restored, [], 'held filters are gone from persistence')
})

for (const maxSubscriptions of [1000, 0]) {
  test(`unsubscribe: a persistent session removes a filter whose SUBSCRIBE is still in flight (maxSubscriptions: ${maxSubscriptions})`, async (t) => {
    const s = await createAndConnect(t, { broker: { maxSubscriptions }, connect: { clean: false, clientId: 'in-flight' } })
    const removeSubscriptions = t.mock.method(s.broker.persistence, 'removeSubscriptions')
    const unsubscribeEvent = onceOrFail(s.broker, 'unsubscribe')

    // one read: the UNSUBSCRIBE arrives while the SUBSCRIBE is still being persisted
    s.conn.write(Buffer.concat([
      mqtt.generate({ cmd: 'subscribe', messageId: 72, subscriptions: [{ topic: 'a', qos: 1 }] }),
      mqtt.generate({ cmd: 'unsubscribe', messageId: 73, unsubscriptions: ['a', 'a', 'a'] })
    ]))
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'suback')
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
    await delay(50)

    t.assert.deepEqual(Object.keys(s.client.subscriptions), [], 'not subscribed in memory')
    t.assert.deepEqual(await s.broker.persistence.subscriptionsByClient({ id: 'in-flight' }), [], 'not subscribed in persistence')
    t.assert.deepEqual(removeSubscriptions.mock.calls.map(c => c.arguments[1]), [['a']], 'the store gets the repeated filter once')
    const [unsubscriptions] = await unsubscribeEvent
    t.assert.deepEqual(unsubscriptions, ['a'], 'the in-flight filter is reported')
  })
}

test('unsubscribe: a SUBSCRIBE sent after the UNSUBSCRIBE survives a slow store removal', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'later' } })
  const realRemoveSubscriptions = s.broker.persistence.removeSubscriptions.bind(s.broker.persistence)
  let release
  const resubscribed = new Promise(resolve => { release = resolve })
  t.mock.method(s.broker.persistence, 'removeSubscriptions', async (client, subs) => {
    await realRemoveSubscriptions(client, subs)
    await resubscribed
  })

  // 'b' is in flight when the UNSUBSCRIBE arrives; the store removal is held open
  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'subscribe', messageId: 83, subscriptions: [{ topic: 'b', qos: 1 }] }),
    mqtt.generate({ cmd: 'unsubscribe', messageId: 84, unsubscriptions: ['b'] })
  ]))
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'suback')
  // a newer SUBSCRIBE of 'b', acknowledged before the removal ends, must win
  await subscribe(t, s, 'b', 1, 85)
  release()
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  await delay(50)

  t.assert.deepEqual(Object.keys(s.client.subscriptions), ['b'], 'still subscribed in memory')
  const stored = await s.broker.persistence.subscriptionsByClient({ id: 'later' })
  t.assert.deepEqual(stored.map(sub => sub.topic), ['b'], 'and in persistence')
})

test('unsubscribe: a held filter re-subscribed in flight is reported once', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'refresh' } })
  await subscribe(t, s, 'a', 0)
  const removeSubscriptions = t.mock.method(s.broker.persistence, 'removeSubscriptions')
  const unsubscribeEvent = onceOrFail(s.broker, 'unsubscribe')

  // one read: a QoS change of the held 'a', then its UNSUBSCRIBE
  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'subscribe', messageId: 80, subscriptions: [{ topic: 'a', qos: 1 }] }),
    mqtt.generate({ cmd: 'unsubscribe', messageId: 81, unsubscriptions: ['a'] })
  ]))
  const [unsubscriptions] = await unsubscribeEvent
  t.assert.deepEqual(unsubscriptions, ['a'])
  await delay(50)
  t.assert.deepEqual(Object.keys(s.client.subscriptions), [])
  t.assert.equal(s.client._subscriptionCount, 0)
  t.assert.deepEqual(removeSubscriptions.mock.calls.map(c => c.arguments[1]), [['a']], 'stored once')
})

test('unsubscribe: a clean session never calls the store', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: true, clientId: 'clean' } })
  await subscribe(t, s, 'a', 1)
  const removeSubscriptions = t.mock.method(s.broker.persistence, 'removeSubscriptions')

  s.inStream.write({ cmd: 'unsubscribe', messageId: 82, unsubscriptions: ['a'] })
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  t.assert.deepEqual(Object.keys(s.client.subscriptions), [])
  t.assert.equal(removeSubscriptions.mock.callCount(), 0)
})

test('unsubscribe: a filter subscribed while persistence removes the others stays subscribed', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'late-subscribe' } })
  await subscribe(t, s, 'a', 1)
  const realRemoveSubscriptions = s.broker.persistence.removeSubscriptions.bind(s.broker.persistence)
  let release
  const subscribed = new Promise(resolve => { release = resolve })
  t.mock.method(s.broker.persistence, 'removeSubscriptions', async (client, subs) => {
    await subscribed
    return realRemoveSubscriptions(client, subs)
  })

  // 'b' is not held when the UNSUBSCRIBE arrives, then subscribed before its removal ends
  s.inStream.write({ cmd: 'unsubscribe', messageId: 77, unsubscriptions: ['a', 'b'] })
  await subscribe(t, s, 'b', 1, 78)
  release()
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')

  t.assert.deepEqual(Object.keys(s.client.subscriptions), ['b'], 'b stays subscribed in memory')
  const stored = await s.broker.persistence.subscriptionsByClient({ id: 'late-subscribe' })
  t.assert.deepEqual(stored.map(sub => sub.topic), ['b'], 'and in persistence')
})

test('unsubscribe: a store failure for an in-flight filter drops the connection without an UNSUBACK', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'persist-fails' } })
  t.mock.method(s.broker.persistence, 'removeSubscriptions', async () => { throw new Error('store down') })

  const errP = onceOrFail(s.broker, 'clientError')
  // 'a' is not live yet, so only the in-flight path sends it to the store
  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'subscribe', messageId: 75, subscriptions: [{ topic: 'a', qos: 1 }] }),
    mqtt.generate({ cmd: 'unsubscribe', messageId: 76, unsubscriptions: ['a'] })
  ]))
  const [, err] = await errP
  t.assert.equal(err.message, 'store down')
  // the SUBACK may or may not get out before the close; an UNSUBACK must not
  const sent = []
  for (let p = await nextPacketWithTimeOut(s, TIMEOUT); p; p = await nextPacketWithTimeOut(s, TIMEOUT)) {
    sent.push(p.cmd)
  }
  t.assert.ok(s.conn.destroyed, 'connection closed')
  t.assert.ok(!sent.includes('unsuback'), `no UNSUBACK, got ${sent}`)
})

test('unsubscribe: an UNSUBSCRIBE of a filter denied at restore is acked, and the filter stays gone', async (t) => {
  let denied = false
  const broker = await Aedes.createBroker({
    authorizeSubscribe (client, sub, callback) {
      callback(null, denied && sub.topic === 'acl' ? null : sub)
    }
  })
  t.after(() => broker.close())

  const first = setup(broker)
  await connect(first, { connect: { clean: false, clientId: 'acl-client' } })
  await subscribe(t, first, 'acl', 1)
  first.conn.destroy()
  await onceOrFail(broker, 'clientDisconnect')

  // the ACL now denies 'acl': the restore drops it and removes it from the store
  denied = true
  const s = setup(broker)
  await connect(s, { connect: { clean: false, clientId: 'acl-client' } })
  await delay(50)
  t.assert.deepEqual(Object.keys(s.client.subscriptions), [])
  t.assert.deepEqual(await broker.persistence.subscriptionsByClient({ id: 'acl-client' }), [])

  s.inStream.write({ cmd: 'unsubscribe', messageId: 79, unsubscriptions: ['acl'] })
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  s.conn.destroy()
  await onceOrFail(broker, 'clientDisconnect')

  // allowed again: nothing comes back on the next restore
  denied = false
  const again = setup(broker)
  await connect(again, { connect: { clean: false, clientId: 'acl-client' } })
  await delay(50)
  t.assert.deepEqual(Object.keys(again.client.subscriptions), [], 'not restored')
  t.assert.deepEqual(await broker.persistence.subscriptionsByClient({ id: 'acl-client' }), [], 'not stored')
})

async function brokerWithMonitor (t, connectOpts = { clientId: 'attacker' }) {
  const broker = await Aedes.createBroker()
  t.after(() => broker.close())

  const monitor = setup(broker)
  await connect(monitor, { connect: { clientId: 'monitor' } })
  await subscribe(t, monitor, `$SYS/${broker.id}/new/unsubscribes`, 0)

  const s = setup(broker)
  await connect(s, { connect: connectOpts })
  return { broker, monitor, s }
}

test('unsubscribe: 10k filters the client does not hold get one UNSUBACK and nothing else', async (t) => {
  const { broker, monitor, s } = await brokerWithMonitor(t, { clean: false, clientId: 'ghosts' })
  await subscribe(t, s, 'held', 1)
  const removeSubscriptions = t.mock.method(broker.persistence, 'removeSubscriptions')
  const unsubscribeEvent = t.mock.fn()
  broker.on('unsubscribe', unsubscribeEvent)

  s.inStream.write({ cmd: 'unsubscribe', messageId: 41, unsubscriptions: Array.from({ length: 10000 }, (_, i) => `ghost/${i}`) })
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
  const unsubscribeEvent = t.mock.fn()
  broker.on('unsubscribe', unsubscribeEvent)

  const packets = []
  for (let i = 0; i < 10; i++) {
    packets.push(mqtt.generate({ cmd: 'unsubscribe', messageId: 80 + i, unsubscriptions: ['a'] }))
  }
  // one write, so every packet is handled before the first broker removal completes
  s.conn.write(Buffer.concat(packets))
  await onceOrFail(broker, 'unsubscribe')
  await delay(50)
  t.assert.equal(unsubscribeEvent.mock.callCount(), 1)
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
