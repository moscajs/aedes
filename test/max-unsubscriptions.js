import { test } from 'node:test'
import { once } from 'node:events'
import { inspect } from 'node:util'
import { Aedes } from '../aedes.js'
import {
  setup,
  connect,
  subscribe,
  createAndConnect,
  nextPacket,
  checkNoPacket,
  withTimeout
} from './helper.js'

// Regression tests for GHSA-c2x5-2w4r-hm72: an unbounded UNSUBSCRIBE topic-filter
// count with $SYS broadcast amplification.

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

async function expectDropped (t, s, count, limit) {
  const errP = onceOrFail(s.broker, 'clientError')
  s.inStream.write({ cmd: 'unsubscribe', messageId: 40, unsubscriptions: ghostTopics(count) })

  const [, err] = await errP
  t.assert.equal(err.message, `maxUnsubscriptions exceeded: ${limit} topic filters in a single UNSUBSCRIBE`)
  // the stream ends without an UNSUBACK
  t.assert.equal(await withTimeout(nextPacket(s), TIMEOUT, 'timeout'), undefined, 'connection closed, no UNSUBACK')
}

async function expectUnsuback (t, s, count) {
  s.inStream.write({ cmd: 'unsubscribe', messageId: 41, unsubscriptions: ghostTopics(count) })

  const packet = await withTimeout(nextPacket(s), TIMEOUT, null)
  t.assert.equal(packet?.cmd, 'unsuback')
  t.assert.equal(packet.messageId, 41)
}

test('maxUnsubscriptions: an over-limit UNSUBSCRIBE packet drops the connection', async (t) => {
  const s = await createAndConnect(t, { broker: { maxUnsubscriptions: 5 } })
  await expectDropped(t, s, 6, 5)
})

test('maxUnsubscriptions: a packet at the cap is allowed', async (t) => {
  const s = await createAndConnect(t, { broker: { maxUnsubscriptions: 5 } })
  await expectUnsuback(t, s, 5)
})

test('maxUnsubscriptions: the default cap applies when not configured', async (t) => {
  const s = await createAndConnect(t)
  await expectDropped(t, s, 1001, 1000)
})

test('maxUnsubscriptions: 0 disables the bound', async (t) => {
  const s = await createAndConnect(t, { broker: { maxUnsubscriptions: 0 } })
  await expectUnsuback(t, s, 1500)
})

for (const bad of [-5, NaN, '5', 1.5, null]) {
  test(`maxUnsubscriptions: ${inspect(bad)} falls back to the default, it does not disable the cap`, async (t) => {
    const s = await createAndConnect(t, { broker: { maxUnsubscriptions: bad } })
    await expectDropped(t, s, 1001, 1000)
  })
}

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

test('$SYS/unsubscribes: an UNSUBSCRIBE of non-existent topics produces no broadcast', async (t) => {
  const { monitor, s } = await brokerWithMonitor(t)
  await expectUnsuback(t, s, 10)
  await checkNoPacket(t, monitor, 100)
})

test('unsubscribe event and $SYS/unsubscribes: carry only the subscriptions actually removed, once each', async (t) => {
  const { broker, monitor, s } = await brokerWithMonitor(t)
  await subscribe(t, s, 'a', 0)
  await subscribe(t, s, 'b', 0)

  const eventP = onceOrFail(broker, 'unsubscribe')
  s.inStream.write({
    cmd: 'unsubscribe',
    messageId: 52,
    unsubscriptions: ['a', 'ghost/1', 'b', 'a', 'a', 'ghost/2']
  })

  const ack = await withTimeout(nextPacket(s), TIMEOUT, null)
  t.assert.equal(ack?.cmd, 'unsuback')

  const [unsubscriptions, client] = await eventP
  t.assert.deepEqual([...unsubscriptions].sort(), ['a', 'b'], 'event: removed filters only, no duplicates')
  t.assert.equal(client.id, 'attacker')

  const pub = await withTimeout(nextPacket(monitor), TIMEOUT, null)
  t.assert.equal(pub?.topic, `$SYS/${broker.id}/new/unsubscribes`)
  const payload = JSON.parse(pub.payload.toString('utf8'))
  t.assert.deepEqual(payload.subs, unsubscriptions, '$SYS payload matches the event')
})

for (const clean of [true, false]) {
  test(`maxUnsubscriptions: is not enforced on the disconnect cleanup path (clean: ${clean})`, async (t) => {
    const s = await createAndConnect(t, {
      broker: { maxUnsubscriptions: 5 },
      connect: { clean, clientId: `cleanup-${clean}` }
    })

    for (let i = 0; i < 10; i++) {
      await subscribe(t, s, `topic/${i}`, 0)
    }

    const removed = []
    const unsubscribe = s.broker.unsubscribe
    s.broker.unsubscribe = function (topic, func, done) {
      removed.push(topic)
      return unsubscribe.call(this, topic, func, done)
    }

    const disconnectP = onceOrFail(s.broker, 'clientDisconnect')
    s.conn.destroy(null)
    await disconnectP

    t.assert.equal(removed.length, 10, 'every live subscription removed from the broker on close')
  })
}
