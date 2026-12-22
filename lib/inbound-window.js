// The inbound QoS 2 receive window: messageId -> { stored } for every PUBLISH kept in
// the dedup store until its PUBREL. It belongs to the session, as the store does, so a
// persistent client's window lives on the broker and outlives the connection
// (GHSA-qx9p-r7fr-xmm4). A clean client's dies with the client object.
function windowOf (client) {
  return client.clean ? client._inboundInflight : client.broker._inboundWindows.get(client.id)
}

export function inboundSlot (client, messageId) {
  return windowOf(client)?.get(messageId)
}

// Synchronous, because a whole read chunk is dispatched concurrently. Returns the slot,
// or null when the window is full; a retransmission does not take a second one.
export function reserveInbound (client, messageId, limit) {
  let window = windowOf(client)
  const held = window?.get(messageId)
  if (held && !held.stored) return held
  if (!held && limit > 0 && window?.size >= limit) return null
  if (!window) {
    window = new Map()
    client.broker._inboundWindows.set(client.id, window)
  }
  // a new slot even for a held id: its PUBREL may still be about to release the old one
  const slot = { stored: false }
  window.set(messageId, slot)
  return slot
}

export function releaseInbound (client, messageId, slot) {
  releaseFrom(windowOf(client), client, messageId, slot)
}

function releaseFrom (window, client, messageId, slot) {
  if (!slot || window?.get(messageId) !== slot) return
  window.delete(messageId)
  const windows = client.broker._inboundWindows
  if (window.size === 0 && windows.get(client.id) === window) windows.delete(client.id)
}

// Another broker sharing the store may have handled a PUBREL or a clean connect, or the
// store may have expired an entry: free those slots. It reads every stored packet, so a
// connection does it once.
export function releaseMissingInbound (client) {
  client._inboundCheck ??= checkStored(client, windowOf(client))
  return client._inboundCheck
}

async function checkStored (client, window) {
  const stored = [...window ?? []].filter(([, slot]) => slot.stored)
  await Promise.all(stored.map(([messageId, slot]) => releaseIfMissing(window, client, messageId, slot)))
}

async function releaseIfMissing (window, client, messageId, slot) {
  try {
    await client.broker.persistence.incomingGetPacket(client, { messageId })
    return false
  } catch {
    releaseFrom(window, client, messageId, slot)
    return true
  }
}

// a session resumed by a client that ends it on close moves to that client
export function adoptInboundWindow (client) {
  const retained = client.broker._inboundWindows.get(client.id)
  if (client.clean && retained) {
    client._inboundInflight = retained
    client.broker._inboundWindows.delete(client.id)
  }
}

// One read at a time, up to the first packet still stored: a client can trigger this by
// reconnecting, so reading the whole window would let it repeat that cost at will.
export async function hasRetainedInbound (client) {
  const window = client.broker._inboundWindows.get(client.id)
  for (const [messageId, slot] of window ?? []) {
    if (!slot.stored || !await releaseIfMissing(window, client, messageId, slot)) return true
  }
  return false
}
