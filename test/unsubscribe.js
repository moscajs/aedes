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

// GHSA-c2x5-2w4r-hm72: UNSUBSCRIBE of held and unheld filters, and the per-client
// order of SUBSCRIBE and UNSUBSCRIBE jobs.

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
  test(`unsubscribe: a SUBSCRIBE pipelined just before the UNSUBSCRIBE takes effect first (maxSubscriptions: ${maxSubscriptions})`, async (t) => {
    const s = await createAndConnect(t, { broker: { maxSubscriptions }, connect: { clean: false, clientId: 'pipelined' } })
    const removeSubscriptions = t.mock.method(s.broker.persistence, 'removeSubscriptions')
    const unsubscribeEvent = onceOrFail(s.broker, 'unsubscribe')

    // one read: the UNSUBSCRIBE waits until the SUBSCRIBE is persisted and live
    s.conn.write(Buffer.concat([
      mqtt.generate({ cmd: 'subscribe', messageId: 72, subscriptions: [{ topic: 'a', qos: 1 }] }),
      mqtt.generate({ cmd: 'unsubscribe', messageId: 73, unsubscriptions: ['a', 'a', 'a'] })
    ]))
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'suback')
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
    await delay(50)

    t.assert.deepEqual(Object.keys(s.client.subscriptions), [], 'not subscribed in memory')
    t.assert.deepEqual(await s.broker.persistence.subscriptionsByClient({ id: 'pipelined' }), [], 'not subscribed in persistence')
    t.assert.deepEqual(removeSubscriptions.mock.calls.map(c => c.arguments[1]), [['a']], 'the store gets the repeated filter once')
    const [unsubscriptions] = await unsubscribeEvent
    t.assert.deepEqual(unsubscriptions, ['a'], 'the just-subscribed filter is reported')
  })
}

// third QoS 1: same options as the first; QoS 2: replaces them
for (const lastQos of [1, 2]) {
  test(`unsubscribe: SUBSCRIBE, UNSUBSCRIBE, SUBSCRIBE of one filter take effect in packet order (last QoS ${lastQos})`, async (t) => {
    let releaseAuth, authorizing
    const slowAuth = new Promise(resolve => { releaseAuth = resolve })
    const authStarted = new Promise(resolve => { authorizing = resolve })
    let first = true
    const s = await createAndConnect(t, {
      broker: {
        authorizeSubscribe (client, sub, callback) {
          // the first SUBSCRIBE of 'b' is authorized slowly
          if (sub.topic === 'b' && first) {
            first = false
            authorizing()
            return slowAuth.then(() => callback(null, sub))
          }
          callback(null, sub)
        }
      },
      connect: { clean: false, clientId: 'ordered' }
    })
    const realRemoveSubscriptions = s.broker.persistence.removeSubscriptions.bind(s.broker.persistence)
    let releaseStore, removing
    const slowStore = new Promise(resolve => { releaseStore = resolve })
    const removeStarted = new Promise(resolve => { removing = resolve })
    t.mock.method(s.broker.persistence, 'removeSubscriptions', async (client, subs) => {
      removing()
      await slowStore
      return realRemoveSubscriptions(client, subs)
    })
    const events = []
    s.broker.on('subscribe', subs => events.push('subscribe ' + subs.map(sub => sub.qos)))
    s.broker.on('unsubscribe', subs => events.push('unsubscribe ' + subs))

    s.conn.write(Buffer.concat([
      mqtt.generate({ cmd: 'subscribe', messageId: 90, subscriptions: [{ topic: 'b', qos: 1 }] }),
      mqtt.generate({ cmd: 'unsubscribe', messageId: 91, unsubscriptions: ['b'] }),
      mqtt.generate({ cmd: 'subscribe', messageId: 92, subscriptions: [{ topic: 'b', qos: lastQos }] })
    ]))
    await withTimeout(authStarted, TIMEOUT, null)
    t.assert.deepEqual(events, [], 'nothing takes effect while the first SUBSCRIBE is pending')
    releaseAuth()
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.messageId, 90)
    await withTimeout(removeStarted, TIMEOUT, null)
    t.assert.deepEqual(events, ['subscribe 1'], 'the last SUBSCRIBE waits for the UNSUBSCRIBE')
    releaseStore()
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.messageId, 91)
    t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.messageId, 92)
    await delay(50)

    t.assert.deepEqual(events, ['subscribe 1', 'unsubscribe b', `subscribe ${lastQos}`], 'events in packet order')
    t.assert.equal(s.client.subscriptions.b?.qos, lastQos, 'subscribed with the last SUBSCRIBE')
    const stored = await s.broker.persistence.subscriptionsByClient({ id: 'ordered' })
    t.assert.deepEqual(stored.map(sub => [sub.topic, sub.qos]), [['b', lastQos]], 'and stored')
  })
}

test('queue: a subscription re-subscribed with other options can still be unsubscribed', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'options' } })
  await subscribe(t, s, 'a', 0)
  await subscribe(t, s, 'a', 1)
  const unsubscribeEvent = onceOrFail(s.broker, 'unsubscribe')

  s.inStream.write({ cmd: 'unsubscribe', messageId: 86, unsubscriptions: ['a'] })
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  t.assert.deepEqual((await unsubscribeEvent)[0], ['a'])
  t.assert.deepEqual(Object.keys(s.client.subscriptions), [])
  t.assert.deepEqual(await s.broker.persistence.subscriptionsByClient({ id: 'options' }), [])
})

test('queue: a slow SUBSCRIBE does not hold back a PUBLISH in the same read', async (t) => {
  let releaseAuth
  const slowAuth = new Promise(resolve => { releaseAuth = resolve })
  const s = await createAndConnect(t, {
    broker: {
      authorizeSubscribe (client, sub, callback) {
        if (sub.topic === 'slow') return slowAuth.then(() => callback(null, sub))
        callback(null, sub)
      }
    }
  })
  await subscribe(t, s, 'fast', 0)

  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'subscribe', messageId: 87, subscriptions: [{ topic: 'slow', qos: 0 }] }),
    mqtt.generate({ cmd: 'publish', topic: 'fast', payload: 'now', qos: 0 })
  ]))
  const delivered = await nextPacketWithTimeOut(s, TIMEOUT)
  t.assert.equal(delivered?.cmd, 'publish', 'the PUBLISH is routed while the SUBSCRIBE waits')
  t.assert.equal(delivered.topic, 'fast')
  releaseAuth()
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.messageId, 87)
})

test('unsubscribe: a held filter re-subscribed just before is reported once', async (t) => {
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

test('unsubscribe: a SUBSCRIBE pipelined behind a slow store removal runs after it', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'late-subscribe' } })
  await subscribe(t, s, 'a', 1)
  const realRemoveSubscriptions = s.broker.persistence.removeSubscriptions.bind(s.broker.persistence)
  let release, removing
  const held = new Promise(resolve => { release = resolve })
  const removeStarted = new Promise(resolve => { removing = resolve })
  t.mock.method(s.broker.persistence, 'removeSubscriptions', async (client, subs) => {
    removing()
    await held
    return realRemoveSubscriptions(client, subs)
  })

  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'unsubscribe', messageId: 77, unsubscriptions: ['a', 'b'] }),
    mqtt.generate({ cmd: 'subscribe', messageId: 78, subscriptions: [{ topic: 'b', qos: 1 }] })
  ]))
  await withTimeout(removeStarted, TIMEOUT, null)
  t.assert.deepEqual(Object.keys(s.client.subscriptions), [], 'the SUBSCRIBE waits for the UNSUBSCRIBE')
  release()
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'unsuback')
  t.assert.equal((await nextPacketWithTimeOut(s, TIMEOUT))?.cmd, 'suback')

  t.assert.deepEqual(Object.keys(s.client.subscriptions), ['b'], 'b subscribed in memory')
  const stored = await s.broker.persistence.subscriptionsByClient({ id: 'late-subscribe' })
  t.assert.deepEqual(stored.map(sub => sub.topic), ['b'], 'and in persistence')
})

test('unsubscribe: a store failure drops the connection without an UNSUBACK', async (t) => {
  const s = await createAndConnect(t, { connect: { clean: false, clientId: 'persist-fails' } })
  t.mock.method(s.broker.persistence, 'removeSubscriptions', async () => { throw new Error('store down') })

  const errP = onceOrFail(s.broker, 'clientError')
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

test('unsubscribe: server-side client.unsubscribe() takes topic strings', async (t) => {
  const s = await createAndConnect(t)
  await subscribe(t, s, 'a', 0)
  await subscribe(t, s, 'b', 0)
  const unsubscribeEvent = onceOrFail(s.broker, 'unsubscribe')

  await new Promise((resolve, reject) => s.client.unsubscribe('a', err => err ? reject(err) : resolve()))
  t.assert.deepEqual((await unsubscribeEvent)[0], ['a'])
  await new Promise((resolve, reject) => s.client.unsubscribe(['b', 'ghost'], err => err ? reject(err) : resolve()))
  t.assert.deepEqual(Object.keys(s.client.subscriptions), [])
})

test('queue: server-side calls queued behind a pending SUBSCRIBE are dropped on close, and nothing is stored', async (t) => {
  let releaseAuth, authorizing
  const slowAuth = new Promise(resolve => { releaseAuth = resolve })
  const authStarted = new Promise(resolve => { authorizing = resolve })
  const s = await createAndConnect(t, {
    broker: {
      authorizeSubscribe (client, sub, callback) {
        if (sub.topic === 'slow') {
          authorizing()
          return slowAuth.then(() => callback(null, sub))
        }
        callback(null, sub)
      }
    },
    connect: { clean: false, clientId: 'dropped' }
  })
  const addSubscriptions = t.mock.method(s.broker.persistence, 'addSubscriptions')

  s.conn.write(Buffer.concat([
    mqtt.generate({ cmd: 'subscribe', messageId: 93, subscriptions: [{ topic: 'slow', qos: 1 }] }),
    mqtt.generate({ cmd: 'subscribe', messageId: 94, subscriptions: [{ topic: 'queued', qos: 1 }] })
  ]))
  await withTimeout(authStarted, TIMEOUT, null)
  const queued = new Promise(resolve => s.client.subscribe({ topic: 'server-side', qos: 0 }, resolve))
  const queuedUnsubscribe = new Promise(resolve => s.client.unsubscribe('slow', resolve))
  const disconnected = onceOrFail(s.broker, 'clientDisconnect')
  s.conn.destroy()
  await disconnected
  t.assert.equal((await withTimeout(queued, TIMEOUT, 'timeout'))?.message, 'connection closed', 'a queued server-side SUBSCRIBE is told')
  t.assert.equal((await withTimeout(queuedUnsubscribe, TIMEOUT, 'timeout'))?.message, 'connection closed', 'a queued server-side UNSUBSCRIBE is told')
  const late = await new Promise(resolve => s.client.subscribe({ topic: 'late', qos: 0 }, resolve))
  t.assert.equal(late?.message, 'connection closed', 'a server-side SUBSCRIBE after close is refused')
  const lateUnsubscribe = await new Promise(resolve => s.client.unsubscribe('late', resolve))
  t.assert.equal(lateUnsubscribe?.message, 'connection closed', 'a server-side UNSUBSCRIBE after close is refused')
  releaseAuth()
  await delay(50)
  t.assert.equal(addSubscriptions.mock.callCount(), 0, 'nothing is stored after close')
})

test('queue: a long queue of jobs that finish synchronously does not grow the stack', async (t) => {
  let releaseAuth
  const slowAuth = new Promise(resolve => { releaseAuth = resolve })
  const s = await createAndConnect(t, {
    broker: {
      authorizeSubscribe (client, sub, callback) {
        slowAuth.then(() => callback(null, sub))
      }
    }
  })
  const subscribed = new Promise(resolve => s.client.subscribe({ topic: 'a', qos: 0 }, resolve))
  // queued behind the pending SUBSCRIBE; each finishes synchronously once it runs
  let finished = 0
  for (let i = 0; i < 50000; i++) {
    s.client.unsubscribe('ghost', () => finished++)
  }
  await delay(10)
  t.assert.equal(finished, 0, 'server-side UNSUBSCRIBEs wait for the pending SUBSCRIBE')
  releaseAuth()
  await subscribed
  t.assert.equal(finished, 50000)
})

test('queue: a fire-and-forget client.subscribe() from authorizeSubscribe runs after the current job', async (t) => {
  const s = await createAndConnect(t, {
    broker: {
      authorizeSubscribe (client, sub, callback) {
        // waiting for this callback here would deadlock: the call runs after this job
        if (sub.topic === 'x') client.subscribe({ topic: 'x/extra', qos: 0 }, () => {})
        callback(null, sub)
      }
    }
  })
  const events = []
  s.broker.on('subscribe', subs => events.push(subs.map(sub => sub.topic).join()))

  await subscribe(t, s, 'x', 0)
  await delay(20)
  t.assert.deepEqual(events, ['x', 'x/extra'])
  t.assert.deepEqual(Object.keys(s.client.subscriptions).sort(), ['x', 'x/extra'])
})

test('queue: server-side calls without a messageId report their events in call order', async (t) => {
  const s = await createAndConnect(t, {
    broker: {
      authorizeSubscribe (client, sub, callback) {
        callback(null, sub.topic.startsWith('deny') ? null : sub)
      }
    }
  })
  const events = []
  s.broker.on('subscribe', subs => events.push('sub ' + subs.map(sub => sub.topic)))
  s.broker.on('unsubscribe', subs => events.push('unsub ' + subs))

  // a denied SUBSCRIBE finishes synchronously, so it would overtake a job that finished before emitting
  const calls = [
    cb => s.client.subscribe({ topic: 'a', qos: 0 }, cb),
    cb => s.client.unsubscribe('a', cb),
    cb => s.client.subscribe({ topic: 'deny/1', qos: 0 }, cb),
    cb => s.client.subscribe({ topic: 'b', qos: 0 }, cb),
    cb => s.client.subscribe({ topic: 'deny/2', qos: 0 }, cb)
  ]
  await Promise.all(calls.map(call => new Promise(resolve => call(resolve))))
  t.assert.deepEqual(events, ['sub a', 'unsub a', 'sub deny/1', 'sub b', 'sub deny/2'])
})

test('queue: a throwing authorizeSubscribe fails its own job, and later jobs still run', async (t) => {
  let thrown = false
  const s = await createAndConnect(t, {
    broker: {
      authorizeSubscribe (client, sub, callback) {
        if (sub.topic === 'boom' && !thrown) {
          thrown = true
          throw new Error('authorizer threw')
        }
        callback(null, sub)
      }
    }
  })
  const failed = await new Promise(resolve => s.client.subscribe({ topic: 'boom', qos: 0 }, resolve))
  t.assert.equal(failed?.message, 'authorizer threw')
  const ok = await withTimeout(new Promise(resolve => s.client.subscribe({ topic: 'fine', qos: 0 }, resolve)), TIMEOUT, 'timeout')
  t.assert.equal(ok, undefined, 'the next job runs')
  t.assert.ok(s.client.subscriptions.fine)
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
