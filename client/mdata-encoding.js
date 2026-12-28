'use strict';

// How data packets (mdata) are written for the game. Records with the same scope, owner and
// room go together in one message.
//
// Legacy format (packet type 3), for games that don't ask for the compact one:
//   type u8, scope u8, owner u64, room u32, count u16, then per record: slot u16, length u16, data
// Compact format (packet type 5), for games that connect with ?proto=2:
//   type u8, scope u8, owner u64, room varint, count varint, then per record: slot varint,
//   length varint, data
// A varint takes 1 byte below 128 and 2 below 16384, so the labels around a position update
// go from 20 bytes to about 15.

const PacketType = {
	mdata: 3,
	mdataCompact: 5
};

// Chat messages: a 32 byte nametag, then the message (UTF-8, up to 512 bytes, ends with a 0
// byte when shorter). Old games accept only the full 544 bytes; the compact protocol sends
// only the bytes used.
const CHAT_MESSAGE_SLOT = 11;
const CHAT_NAMETAG_BYTES = 32;
const CHAT_PAYLOAD_BYTES = CHAT_NAMETAG_BYTES + 512;

const LEGACY_HEADER_BYTES = 16;
const LEGACY_RECORD_HEADER_BYTES = 4;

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

function compactHeaderBytes(mapId, count) {
	return 10 + varintLength(mapId) + varintLength(count);
}

function recordBytes(record, compact) {
	return compact
		? varintLength(record.slot) + varintLength(record.blob.length) + record.blob.length
		: LEGACY_RECORD_HEADER_BYTES + record.blob.length;
}

/**
 * Chat payload as the receiving game reads it: the full 544 bytes for old games, only the
 * nametag and the message bytes for games using the compact protocol.
 */
function normalizeChatPayload(blob, compact) {
	if (!Buffer.isBuffer(blob) || blob.length < CHAT_NAMETAG_BYTES) {
		return blob;
	}
	if (compact) {
		const end = blob.indexOf(0, CHAT_NAMETAG_BYTES);
		return end < 0 ? blob : blob.subarray(0, end);
	}
	if (blob.length >= CHAT_PAYLOAD_BYTES) {
		return blob;
	}
	const padded = Buffer.alloc(CHAT_PAYLOAD_BYTES);
	blob.copy(padded);
	return padded;
}

/**
 * Splits the records into messages and writes them. records: { scope, ownerAccountId (BigInt),
 * mapId, slot, blob }. Returns the messages (Buffers) and how many records didn't fit in one.
 */
function encodeDataBatches(records, compact, maxBatchBytes) {
	const messages = [];
	let skipped = 0;
	let index = 0;
	while (index < records.length) {
		const first = records[index];
		let end = index;
		// Bytes of the records so far, without the message header
		let size = 0;
		while (end < records.length && end - index < 0xffff) {
			const record = records[end];
			if (
				record.scope !== first.scope ||
				record.ownerAccountId !== first.ownerAccountId ||
				record.mapId !== first.mapId
			) {
				break;
			}
			const total = size + recordBytes(record, compact)
				+ (compact ? compactHeaderBytes(first.mapId, end - index + 1) : LEGACY_HEADER_BYTES);
			if (total > maxBatchBytes) break;
			size += recordBytes(record, compact);
			end++;
		}
		if (end === index) {
			skipped++;
			index++;
			continue;
		}

		const count = end - index;
		const headerBytes = compact ? compactHeaderBytes(first.mapId, count) : LEGACY_HEADER_BYTES;
		const buffer = Buffer.alloc(headerBytes + size);
		buffer.writeUInt8(compact ? PacketType.mdataCompact : PacketType.mdata, 0);
		buffer.writeUInt8(first.scope, 1);
		buffer.writeBigUInt64LE(first.ownerAccountId, 2);
		let offset;
		if (compact) {
			offset = writeVarint(buffer, first.mapId, 10);
			offset = writeVarint(buffer, count, offset);
		} else {
			buffer.writeUInt32LE(first.mapId, 10);
			buffer.writeUInt16LE(count, 14);
			offset = LEGACY_HEADER_BYTES;
		}
		for (let i = index; i < end; i++) {
			const record = records[i];
			if (compact) {
				offset = writeVarint(buffer, record.slot, offset);
				offset = writeVarint(buffer, record.blob.length, offset);
			} else {
				buffer.writeUInt16LE(record.slot, offset);
				buffer.writeUInt16LE(record.blob.length, offset + 2);
				offset += LEGACY_RECORD_HEADER_BYTES;
			}
			record.blob.copy(buffer, offset);
			offset += record.blob.length;
		}
		messages.push(buffer);
		index = end;
	}
	return { messages, skipped };
}

module.exports = {
	PacketType,
	CHAT_MESSAGE_SLOT,
	CHAT_PAYLOAD_BYTES,
	normalizeChatPayload,
	encodeDataBatches,
	varintLength,
	writeVarint
};
