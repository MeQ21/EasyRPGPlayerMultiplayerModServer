'use strict';

// How packets that carry player data (mdata) are written for the game.
//
// Players are named by a short id the game server gives each connection (see gameserver.js).
// Id 0 is the server itself: system messages and anything else the server sends on its own.
//
// Data packet: everything waiting for one receiver goes in one message:
//   type u8 (3), room varint,
//   then until the end, groups of: scope u8, owner id varint, count varint,
//     and count records of: slot varint, length varint, data
//
// Player ids packet, sent before any data from those players:
//   type u8 (5), count varint, then per player: id varint, account id u64
//
// A varint takes 1 byte below 128, 2 below 16384 and 3 up to 0xffff.

const MDATA_PACKET_TYPE = 3;
const PLAYER_IDS_PACKET_TYPE = 5;
const SYSTEM_PLAYER_ID = 0;
const MAX_PLAYER_ID = 0xffff;
const MAX_GROUP_RECORDS = 0xffff;

// Chat messages: a 32 byte nametag, then the message (UTF-8, up to 512 bytes). Only the used
// bytes are sent.
const CHAT_MESSAGE_SLOT = 11;
const CHAT_NAMETAG_BYTES = 32;
const VARIABLE_SYNC_SLOT = 48;
const SWITCH_SYNC_SLOT = 49;
const EVENT_PAGE_SYNC_SLOT = 50;
const SYNC_RULES_UPDATE_SLOT = 51;
const MAX_SYNC_ID = 10000;

function varintLength(value) {
	let length = 1;
	while (value >= 0x80) {
		value = Math.floor(value / 0x80);
		length++;
	}
	return length;
}

function writeVarint(buffer, value, offset) {
	while (value >= 0x80) {
		buffer[offset++] = (value % 0x80) | 0x80;
		value = Math.floor(value / 0x80);
	}
	buffer[offset++] = value;
	return offset;
}

function groupHeaderBytes(record, count) {
	return 1 + varintLength(record.ownerId) + varintLength(count);
}

function recordBytes(record) {
	return varintLength(record.slot) + varintLength(record.blob.length) + record.blob.length;
}

/** Chat payload without the unused end of the message. */
function trimChatPayload(blob) {
	if (!Buffer.isBuffer(blob) || blob.length < CHAT_NAMETAG_BYTES) {
		return blob;
	}
	const end = blob.indexOf(0, CHAT_NAMETAG_BYTES);
	return end < 0 ? blob : blob.subarray(0, end);
}

/**
 * Writes the records into as few messages as possible. records: { scope, ownerId (short id),
 * mapId, slot, blob }, in the order they were queued. A new message starts only when the room
 * changes or the size limit is reached. Returns the messages (Buffers) and how many records
 * didn't fit in one.
 */
function encodeDataBatches(records, maxBatchBytes) {
	const messages = [];
	let skipped = 0;
	let index = 0;
	while (index < records.length) {
		const mapId = records[index].mapId;
		const start = index;
		// Groups of the message: [first record, end] with the same scope and owner
		const groups = [];
		let size = 1 + varintLength(mapId);
		while (index < records.length && records[index].mapId === mapId) {
			const first = records[index];
			let end = index;
			let groupSize = 0;
			while (end < records.length && end - index < MAX_GROUP_RECORDS) {
				const record = records[end];
				if (record.mapId !== mapId || record.scope !== first.scope || record.ownerId !== first.ownerId) break;
				const next = groupSize + recordBytes(record);
				if (size + groupHeaderBytes(first, end - index + 1) + next > maxBatchBytes) break;
				groupSize = next;
				end++;
			}
			if (end === index) break;
			groups.push({ start: index, end });
			size += groupHeaderBytes(first, end - index) + groupSize;
			index = end;
		}
		if (groups.length === 0) {
			// A single record bigger than a whole message
			skipped++;
			index = start + 1;
			continue;
		}

		const buffer = Buffer.alloc(size);
		buffer.writeUInt8(MDATA_PACKET_TYPE, 0);
		let offset = writeVarint(buffer, mapId, 1);
		for (const group of groups) {
			const first = records[group.start];
			buffer.writeUInt8(first.scope, offset++);
			offset = writeVarint(buffer, first.ownerId, offset);
			offset = writeVarint(buffer, group.end - group.start, offset);
			for (let i = group.start; i < group.end; i++) {
				const record = records[i];
				offset = writeVarint(buffer, record.slot, offset);
				offset = writeVarint(buffer, record.blob.length, offset);
				record.blob.copy(buffer, offset);
				offset += record.blob.length;
			}
		}
		messages.push(buffer);
	}
	return { messages, skipped };
}

/** Player ids packet. players: { playerId, accountId (BigInt) } */
function encodePlayerIds(players) {
	let size = 1 + varintLength(players.length);
	for (const player of players) size += varintLength(player.playerId) + 8;
	const buffer = Buffer.alloc(size);
	buffer.writeUInt8(PLAYER_IDS_PACKET_TYPE, 0);
	let offset = writeVarint(buffer, players.length, 1);
	for (const player of players) {
		offset = writeVarint(buffer, player.playerId, offset);
		buffer.writeBigUInt64LE(player.accountId, offset);
		offset += 8;
	}
	return buffer;
}

module.exports = {
	CHAT_MESSAGE_SLOT,
	VARIABLE_SYNC_SLOT,
	SWITCH_SYNC_SLOT,
	EVENT_PAGE_SYNC_SLOT,
	SYNC_RULES_UPDATE_SLOT,
	MAX_SYNC_ID,
	SYSTEM_PLAYER_ID,
	MAX_PLAYER_ID,
	trimChatPayload,
	encodeDataBatches,
	encodePlayerIds,
	varintLength,
	writeVarint
};
