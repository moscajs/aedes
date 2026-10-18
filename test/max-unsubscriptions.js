import { test } from 'node:test'
import { once } from 'node:events'
import { Aedes } from '../aedes.js'
import {
  setup,
  connect,
  subscribe,
  createAndConnect,
  nextPacket,
  checkNoPacket
} from './helper.js'

// Regression tests for GHSA-c2x5-2w4r-hm72: an unbounded UNSUBSCRIBE topic-filter
// count with $SYS broadcast amplification.
//
// Two protections are verified:
//   1. `maxUnsubscriptions` bounds the number of filters in a single live
//      UNSUBSCRIBE packet (the disconnect/cleanup path is exempt).
//   2. The `unsubscribe` broker event and the `$SYS/<id>/new/unsubscribes`
//      broadcast carry only the filters that were actually subscribed and
//      removed, so an UNSUBSCRIBE of non-existent topics produces no fan-out.

function ghostTopics (n, prefix = 'ghost') {
  return Array.from({ length: n }, (_, i) => `${prefix}/${i}`)
}

// A broker with a monitor client subscribed to the $SYS unsubscribe broadcast,
// plus an attacker client.
async function brokerWithMonitor (t, brokerOpts) {
  const broker = await Aedes.createBroker(brokerOpts)
  t.after(() => broker.close())

  const attacker = setup(broker)
  await connect(attacker, { connect: { clientId: 'attacker' } })

  const monitor = setup(broker)
  await connect(monitor, { connect: { clientId: 'monitor' } })
  await subscribe(t, monitor, `$SYS/${broker.id}/new/unsubscribes`, 0)

  return { broker, attacker, monitor }
}

test('maxUnsubscriptions: an over-limit UNSUBSCRIBE packet drops the connection', async (t) => {
  const s = await createAndConnect(t, { broker: { maxUnsubscriptions: 5 } })
  const errP = once(s.broker, 'clientError')

  s.inStream.write({
    cmd: 'unsubscribe',
    messageId: 40,
    unsubscriptions: ghostTopics(6)
  })

  const [, err] = await errP
  t.assert.equal(err.message, 'maxUnsubscriptions exceeded: 5 topic filters in a single UNSUBSCRIBE')
})

test('maxUnsubscriptions: a packet at the cap is allowed', async (t) => {
  const s = await createAndConnect(t, { broker: { maxUnsubscriptions: 5 } })

  s.inStream.write({
    cmd: 'unsubscribe',
    messageId: 41,
    unsubscriptions: ghostTopics(5) // exactly at the cap: allowed
  })

  const packet = await nextPacket(s)
  t.assert.equal(packet.cmd, 'unsuback')
  t.assert.equal(packet.messageId, 41)
})

test('maxUnsubscriptions: the default cap applies when not configured', async (t) => {
  const s = await createAndConnect(t)
  const errP = once(s.broker, 'clientError')

  s.inStream.write({
    cmd: 'unsubscribe',
    messageId: 42,
    unsubscriptions: ghostTopics(1500) // 1500 > default 1000 -> dropped
  })

  const [, err] = await errP
  t.assert.equal(err.message, 'maxUnsubscriptions exceeded: 1000 topic filters in a single UNSUBSCRIBE')
})

test('maxUnsubscriptions: 0 disables the bound', async (t) => {
  const s = await createAndConnect(t, { broker: { maxUnsubscriptions: 0 } })

  s.inStream.write({
    cmd: 'unsubscribe',
    messageId: 43,
    unsubscriptions: ghostTopics(1500) // 0 = unlimited: not dropped
  })

  const packet = await nextPacket(s)
  t.assert.equal(packet.cmd, 'unsuback')
  t.assert.equal(packet.messageId, 43)
})

test('maxUnsubscriptions: a bad value falls back to the default, it does not disable the cap', async (t) => {
  const s = await createAndConnect(t, { broker: { maxUnsubscriptions: -5 } })
  const errP = once(s.broker, 'clientError')

  s.inStream.write({
    cmd: 'unsubscribe',
    messageId: 44,
    unsubscriptions: ghostTopics(1500) // -5 -> default 1000 -> dropped
  })

  const [, err] = await errP
  t.assert.equal(err.message, 'maxUnsubscriptions exceeded: 1000 topic filters in a single UNSUBSCRIBE')
})

test('$SYS/unsubscribes: an UNSUBSCRIBE of non-existent topics produces no broadcast', async (t) => {
  const { attacker, monitor } = await brokerWithMonitor(t)

  attacker.inStream.write({
    cmd: 'unsubscribe',
    messageId: 50,
    unsubscriptions: ghostTopics(10) // attacker subscribed to nothing
  })

  const packet = await nextPacket(attacker)
  t.assert.equal(packet.cmd, 'unsuback')
  // no `$SYS/<id>/new/unsubscribes` fan-out for zero-match filters
  await checkNoPacket(t, monitor, 100)
})

test('$SYS/unsubscribes: broadcasts only the subscriptions actually removed', async (t) => {
  const { broker, attacker, monitor } = await brokerWithMonitor(t)

  await subscribe(t, attacker, 'hello', 0)

  attacker.inStream.write({
    cmd: 'unsubscribe',
    messageId: 51,
    unsubscriptions: ['hello', 'ghost/1', 'ghost/2'] // only 'hello' exists
  })

  const ack = await nextPacket(attacker)
  t.assert.equal(ack.cmd, 'unsuback')

  const pub = await nextPacket(monitor)
  t.assert.equal(pub.cmd, 'publish')
  t.assert.equal(pub.topic, `$SYS/${broker.id}/new/unsubscribes`)
  const payload = JSON.parse(pub.payload.toString('utf8'))
  t.assert.deepEqual(payload.subs, ['hello'], 'only the removed subscription is broadcast')
})

test('unsubscribe event: carries only the subscriptions actually removed', async (t) => {
  const { broker, attacker } = await brokerWithMonitor(t)

  await subscribe(t, attacker, 'hello', 0)

  const eventP = once(broker, 'unsubscribe')
  attacker.inStream.write({
    cmd: 'unsubscribe',
    messageId: 52,
    unsubscriptions: ['hello', 'ghost/1', 'ghost/2']
  })

  const ack = await nextPacket(attacker)
  t.assert.equal(ack.cmd, 'unsuback')

  const [unsubscriptions, client] = await eventP
  t.assert.deepEqual(unsubscriptions, ['hello'], 'only the removed subscription is emitted')
  t.assert.equal(client.id, 'attacker')
})

test('maxUnsubscriptions: is not enforced on the disconnect cleanup path', async (t) => {
  // The close() path unsubscribes every live subscription; it must not be
  // rejected by the per-packet cap (which is meant for a single inbound packet).
  const s = await createAndConnect(t, {
    broker: { maxUnsubscriptions: 5 },
    connect: { clean: true }
  })

  for (let i = 0; i < 10; i++) {
    await subscribe(t, s, `topic/${i}`, 0)
  }

  const eventP = once(s.broker, 'unsubscribe')

  s.conn.destroy(null)
  await new Promise(resolve => s.conn.once('close', resolve))

  const [unsubscriptions] = await eventP
  t.assert.equal(unsubscriptions.length, 10, 'all live subscriptions unsubscribed on close')
})
