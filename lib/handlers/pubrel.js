import write from '../write.js'
import { runSeries, ackProperties } from '../utils.js'
import { ReasonCodes } from '../constants.js'

class ClientPacketStatus {
  constructor (client, packet) {
    this.client = client
    this.packet = packet
  }
}

class PubComp {
  constructor (packet, client, foundInStore) {
    this.cmd = 'pubcomp'
    this.messageId = packet.messageId
    // MQTT 5.0 reason code: 0x00 on success, or 0x92 (Packet Identifier not
    // found) when the PUBREL referenced an unknown packet id — with a Reason
    // String [#822/#823], gated by Request Problem Information. Ignored when
    // serializing v3/v4. [MQTT-3.7.2.1]
    if (client.version === 5 && !foundInStore) {
      this.reasonCode = ReasonCodes.PACKET_IDENTIFIER_NOT_FOUND
      const properties = ackProperties(client, 'packet identifier not found')
      if (properties) this.properties = properties
    } else {
      this.reasonCode = ReasonCodes.SUCCESS
    }
  }
}

const pubrelActions = [
  pubrelGet,
  pubrelDelete,
  pubrelWrite
]
function handlePubrel (client, packet, done) {
  runSeries(
    new ClientPacketStatus(client, packet),
    pubrelActions, {}, done)
}

function pubrelGet (arg, done) {
  // MQTT-4.3.3-2: Check if we have this packet in persistence
  const persistence = this.client.broker.persistence
  persistence.incomingGetPacket(this.client, this.packet)
    .then((packet) => {
      arg.packet = this.packet
      arg.foundInStore = !!packet
      done(null, arg)
    }, () => {
      // Even if incomingGetPacket fails, continue to send PUBCOMP
      arg.packet = this.packet
      arg.foundInStore = false
      done(null, arg)
    })
}

function pubrelDelete (arg, done) {
  // Only delete if we found the packet in the store
  if (!arg.foundInStore) {
    return done(null, arg)
  }

  const client = this.client
  const persistence = client.broker.persistence
  const completed = () => {
    // handshake complete: release the slot (see lib/handlers/publish.js)
    client._inboundInflight.delete(arg.packet.messageId)
    done(null, arg)
  }
  persistence.incomingDelPacket(client, arg.packet).then(completed, (err) => {
    // A concurrent duplicate PUBREL can lose the race and reject here: the
    // record is gone, so PUBCOMP is owed. If the record is still stored, drop
    // the connection without PUBCOMP so the client resends PUBREL on
    // reconnect [MQTT-4.4.0-1]; a PUBCOMP now would let it reuse the
    // messageId while the stale record swallows its next message.
    persistence.incomingGetPacket(client, arg.packet)
      .then((stored) => stored ? done(err) : completed(), completed)
  })
}

function pubrelWrite (arg, done) {
  // Always send PUBCOMP, even if packet was not found in store (v5 marks that
  // case with reason code 0x92 rather than 0x00).
  write(this.client, new PubComp(arg.packet, this.client, arg.foundInStore), done)
}

export default handlePubrel
