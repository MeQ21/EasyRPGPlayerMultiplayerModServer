const assert = require('node:assert/strict');
const test = require('node:test');

const { trimChatPayload, encodeDataBatches, encodePlayerIds } = require('../client/mdata-encoding');
const GameServer = require('../server/gameserver');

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

function decodeBatch(buffer) {
	assert.equal(buffer[0], 3);
	const state = { offset: 1 };
	const mapId = readVarint(buffer, state);
	const records = [];
	while (state.offset < buffer.length) {
		const scope = buffer[state.offset++];
		const ownerId = readVarint(buffer, state);
		const count = readVarint(buffer, state);
		for (let i = 0; i < count; i++) {
			const slot = readVarint(buffer, state);
			const length = readVarint(buffer, state);
			records.push({ scope, ownerId, mapId, slot, blob: buffer.subarray(state.offset, state.offset + length) });
			state.offset += length;
		}
	}
	assert.equal(state.offset, buffer.length);
	return records;
}

const step = (ownerId, mapId = 12) => ({ scope: 2, ownerId, mapId, slot: 0, blob: Buffer.from([1, 2, 3]) });

test('one message carries the records of every player, owners named by short ids', () => {
	const records = [
		step(1, 3600),
		{ scope: 2, ownerId: 1, mapId: 3600, slot: 1, blob: Buffer.from([2]) },
		step(2, 3600),
		{ scope: 0, ownerId: 0, mapId: 3600, slot: 11, blob: Buffer.alloc(300, 7) },
		step(300, 3600),
		{ scope: 2, ownerId: 5, mapId: 12, slot: 200, blob: Buffer.alloc(0) },
	];
	const { messages, skipped } = encodeDataBatches(records, 1024 * 1024);
	assert.equal(skipped, 0);
	// A new message only where the room changes
	assert.equal(messages.length, 2);
	assert.deepEqual(messages.flatMap(decodeBatch), records);
});

test('a step takes 10 bytes, and each more player stepping 8', () => {
	assert.equal(encodeDataBatches([step(1)], 1024 * 1024).messages[0].length, 10);
	const ten = encodeDataBatches(Array.from({ length: 10 }, (_, i) => step(i + 1)), 1024 * 1024).messages;
	assert.equal(ten.length, 1);
	assert.equal(ten[0].length, 2 + 10 * 8);
});

test('records bigger than a message are skipped, the rest still sent', () => {
	const big = { scope: 2, ownerId: 1, mapId: 12, slot: 3, blob: Buffer.alloc(100) };
	const { messages, skipped } = encodeDataBatches([step(1), big, step(2)], 40);
	assert.equal(skipped, 1);
	assert.deepEqual(messages.flatMap(decodeBatch), [step(1), step(2)]);
});

test('player ids packet lists short id and account id', () => {
	const buffer = encodePlayerIds([{ playerId: 1, accountId: 123456789012345n }, { playerId: 200, accountId: 0n }]);
	assert.equal(buffer[0], 5);
	assert.equal(buffer[1], 2);
	assert.equal(buffer[2], 1);
	assert.equal(buffer.readBigUInt64LE(3), 123456789012345n);
	assert.deepEqual([...buffer.subarray(11, 13)], [0xc8, 0x01]);
	assert.equal(buffer.readBigUInt64LE(13), 0n);
	assert.equal(buffer.length, 21);
});

function fakeClient(connectionId, accountId, log) {
	return {
		connectionId,
		accountId,
		sendPlayerIds(clients) { log.push([connectionId, 'ids', clients.map((c) => [c.playerId, c.accountId])]); },
		sendMDataPackets() { log.push([connectionId, 'data']); },
	};
}

test('game gives short ids per game, introduces players first and keeps 0 for the server', () => {
	const log = [];
	const game = new GameServer('game-a', {});
	const a = fakeClient(1, '111', log);
	const b = fakeClient(2, '222', log);
	assert.equal(game.connectClient(a), true);
	assert.equal(game.connectClient(b), true);
	assert.equal(a.playerId, 1);
	assert.equal(b.playerId, 2);
	assert.deepEqual(log, [
		[1, 'ids', [[1, '111']]], [1, 'data'],
		[2, 'ids', [[1, '111'], [2, '222']]], [1, 'ids', [[2, '222']]], [2, 'data'],
	]);
	// System messages and other data the server makes itself
	assert.equal(game.playerIdOf({ accountId: 0 }), 0);
	assert.equal(game.playerIdOf(b), 2);
	// Ids are per game: another game numbers its players on its own
	const other = new GameServer('game-b', {});
	const c = fakeClient(3, '333', log);
	other.connectClient(c);
	assert.equal(c.playerId, 1);
	assert.equal(game.playerIdOf(c), null);

	// A leaves: its data is no longer sent, and the next player gets the free id after
	// everyone has learned the new owner
	game.disconnectClient(a);
	assert.equal(game.playerIdOf(a), null);
	log.length = 0;
	const d = fakeClient(4, '444', log);
	game.connectClient(d);
	assert.equal(d.playerId, 1);
	assert.deepEqual(log.slice(0, 2), [[4, 'ids', [[2, '222'], [1, '444']]], [2, 'ids', [[1, '444']]]]);
});

test('chat messages are sent with only the used bytes', () => {
	const full = Buffer.alloc(544);
	full.write('Name', 0);
	full.write('hi', 32);
	const trimmed = trimChatPayload(full);
	assert.equal(trimmed.length, 34);
	assert.equal(trimmed.toString('utf8', 32), 'hi');
	assert.equal(trimChatPayload(trimmed).length, 34);
	// A message using all 512 bytes has no 0 byte at the end
	const longest = Buffer.alloc(544, 0x61);
	assert.equal(trimChatPayload(longest).length, 544);
});
