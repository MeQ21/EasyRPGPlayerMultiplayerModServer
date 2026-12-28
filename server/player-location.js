'use strict';

// Where a player is, for friend teleports. The server already keeps each player's last
// position update (saved for the player, to send it to whoever joins their map), so the game
// doesn't send anything extra for this.

// DataPacketSlot::position: x 9 bits, y 9 bits, then cover, facing and transparency, in 3 bytes
const POSITION_SLOT = 0;
const POSITION_PACKET_BYTES = 3;

/** x and y of a position update payload, or null if it isn't one. */
function readPosition(data) {
	if (!Buffer.isBuffer(data) || data.length !== POSITION_PACKET_BYTES) {
		return null;
	}
	const part0 = data.readUInt16LE(0);
	const part1 = data.readUInt8(2);
	return {
		x: part0 & 0x1ff,
		y: ((part0 >> 9) & 0x7f) | ((part1 & 0x3) << 7)
	};
}

/** { mapId, x, y } of a connected player, or null when it isn't known. */
function getPlayerLocation(client) {
	if (!client?.map || !client.mdata) {
		return null;
	}
	const position = readPosition(client.mdata.getFull()[POSITION_SLOT]?.blob);
	return position ? { mapId: client.map.id, ...position } : null;
}

module.exports = { readPosition, getPlayerLocation };
