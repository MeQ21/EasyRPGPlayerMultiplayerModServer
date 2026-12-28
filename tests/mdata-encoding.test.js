const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const test = require('node:test');

const databasePath = path.join(os.tmpdir(), `easyrpg-mdata-encoding-${process.pid}.db`);
process.env.AUTH_DB_PATH = databasePath;

const {
	CHAT_PAYLOAD_BYTES,
	normalizeChatPayload,
	encodeDataBatches
} = require('../client/mdata-encoding');
const MapServer = require('../server/mapserver');
const { db } = require('../server/database');

test.after(() => {
	db.close();
	for (const suffix of ['', '-shm', '-wal']) {
		fs.rmSync(`${databasePath}${suffix}`, { force: true });
	}
});

// The encoder used before the compact format, to check the legacy output did not change
function encodeLegacyBefore(pending, maxBytes) {
	const out = [];
	let packetIndex = 0;
	while (packetIndex < pending.length) {
		const first = pending[packetIndex];
		let groupEnd = packetIndex;
		let batchSize = 16;
		while (groupEnd < pending.length && groupEnd - packetIndex < 0xffff) {
			const record = pending[groupEnd];
			if (record.scope !== first.scope || record.ownerAccountId !== first.ownerAccountId || record.mapId !== first.mapId) break;
			const recordSize = 4 + record.blob.length;
			if (batchSize + recordSize > maxBytes) break;
			batchSize += recordSize;
			groupEnd++;
		}
		if (groupEnd === packetIndex) { packetIndex++; continue; }
		const buffer = Buffer.alloc(batchSize);
		buffer.writeUInt8(3, 0);
		buffer.writeUInt8(first.scope, 1);
		buffer.writeBigUInt64LE(first.ownerAccountId, 2);
		buffer.writeUInt32LE(first.mapId, 10);
		buffer.writeUInt16LE(groupEnd - packetIndex, 14);
		let offset = 16;
		for (let i = packetIndex; i < groupEnd; i++) {
			const record = pending[i];
			buffer.writeUInt16LE(record.slot, offset);
			buffer.writeUInt16LE(record.blob.length, offset + 2);
			record.blob.copy(buffer, offset + 4);
			offset += 4 + record.blob.length;
		}
		out.push(buffer);
		packetIndex = groupEnd;
	}
	return out;
}

function readVarint(buffer, state) {
	let value = 0;
	let shift = 0;
	for (;;) {
		const byte = buffer[state.offset++];
		value += (byte & 0x7f) * 2 ** shift;
		if ((byte & 0x80) === 0) return value;
		shift += 7;
	}
}

function decodeCompact(buffer) {
	assert.equal(buffer[0], 5);
	const state = { offset: 10 };
	const header = { scope: buffer[1], ownerAccountId: buffer.readBigUInt64LE(2) };
	header.mapId = readVarint(buffer, state);
	const count = readVarint(buffer, state);
	const records = [];
	for (let i = 0; i < count; i++) {
		const slot = readVarint(buffer, state);
		const length = readVarint(buffer, state);
		records.push({ ...header, slot, blob: buffer.subarray(state.offset, state.offset + length) });
		state.offset += length;
	}
	assert.equal(state.offset, buffer.length);
	return records;
}

const sampleRecords = [
	{ scope: 2, ownerAccountId: 123456789012345n, mapId: 3600, slot: 0, blob: Buffer.from([1, 2, 3]) },
	{ scope: 2, ownerAccountId: 123456789012345n, mapId: 3600, slot: 1, blob: Buffer.from([2]) },
	{ scope: 3, ownerAccountId: 123456789012345n, mapId: 3600, slot: 11, blob: Buffer.alloc(300, 7) },
	{ scope: 2, ownerAccountId: 99n, mapId: 12, slot: 200, blob: Buffer.alloc(0) },
];

test('the legacy format is written exactly as before', () => {
	const { messages, skipped } = encodeDataBatches(sampleRecords, false, 1024 * 1024);
	assert.equal(skipped, 0);
	assert.deepEqual(messages, encodeLegacyBefore(sampleRecords, 1024 * 1024));
});

test('the compact format carries the same records with shorter labels', () => {
	const { messages, skipped } = encodeDataBatches(sampleRecords, true, 1024 * 1024);
	assert.equal(skipped, 0);
	const decoded = messages.flatMap(decodeCompact);
	assert.deepEqual(decoded, sampleRecords);
	// One step: 3 byte position on map 3600 (Yume 2kki's highest) goes from 23 to 18 bytes
	const step = [sampleRecords[0]];
	assert.equal(encodeDataBatches(step, false, 1024 * 1024).messages[0].length, 23);
	assert.equal(encodeDataBatches(step, true, 1024 * 1024).messages[0].length, 18);
});

test('chat messages: only the used bytes for new games, the full 544 bytes for old ones', () => {
	const full = Buffer.alloc(CHAT_PAYLOAD_BYTES);
	full.write('Name', 0);
	full.write('hi', 32);
	const trimmed = normalizeChatPayload(full, true);
	assert.equal(trimmed.length, 34);
	assert.equal(trimmed.toString('utf8', 32), 'hi');
	assert.deepEqual(normalizeChatPayload(trimmed, false), full);
	assert.equal(normalizeChatPayload(full, false), full);
	// A message using all 512 bytes has no 0 byte at the end
	const longest = Buffer.alloc(CHAT_PAYLOAD_BYTES, 0x61);
	assert.equal(normalizeChatPayload(longest, true).length, CHAT_PAYLOAD_BYTES);
});

test('a step position update also sets the location used by friend teleports', () => {
	const map = new MapServer(42, { clients: {}, mainserver: {}, partyManager: { isPartySlot: () => false } });
	map.broadcastMData = () => {};
	const client = { accountId: '123', connectionId: 5, isBanned: false, map: { id: 42 }, friendLocation: null, mdata: { set() {} } };
	// x = 300, y = 450 packed like OPositionPacket (cover 1, facing 2, transparency 0)
	const x = 300, y = 450;
	const part0 = x | ((y & 0x7f) << 9);
	const part1 = (y >> 7) | (1 << 2) | (2 << 3);
	const data = Buffer.from([part0 & 0xff, part0 >> 8, part1]);
	map.processDataPacket(client, { slot: 0, data, flags: { broadcastForMap: true, saveForPlayer: true } });
	assert.deepEqual(client.friendLocation, { mapId: 42, x, y });

	const anonymous = { ...client, accountId: null, friendLocation: null };
	map.processDataPacket(anonymous, { slot: 0, data, flags: { broadcastForMap: true } });
	assert.equal(anonymous.friendLocation, null);
});
