const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const WebSocket = require('ws');

const databasePath = path.join(os.tmpdir(), `easyrpg-mclient-mapid-${process.pid}.db`);
process.env.AUTH_DB_PATH = databasePath;

const MClient = require('../client/mclient');
const MData = require('../multplayerdata/mdata');
const { db } = require('../server/database');

test.after(() => {
	db.close();
	for (const suffix of ['', '-shm', '-wal']) {
		fs.rmSync(`${databasePath}${suffix}`, { force: true });
	}
});

function createReceiver(mapId) {
	const sent = [];
	const ws = {
		readyState: WebSocket.OPEN,
		send(buf) {
			sent.push(Buffer.from(buf));
		},
	};
	const request = {
		url: '/?game=yume',
		headers: {},
		socket: { remoteAddress: '127.0.0.1' },
	};
	const server = {
		getGameServer() {
			// Players get short id 5 here, data the server makes itself id 0
			return { connectClient() { return true; }, playerIdOf(owner) { return !owner || owner.connectionId === undefined ? 0 : 5; } };
		},
	};
	const client = new MClient(ws, request, server);
	client.map = {
		id: mapId,
		connectClient() {},
		disconnectClient() {},
	};
	return { client, sent };
}

test('mdata packets always carry the sender mapId instead of the receiver mapId', async () => {
	const { client: receiver, sent } = createReceiver(7);
	const sender = {
		connectionId: receiver.connectionId + 1,
		accountId: '101',
		map: { id: 42 },
	};

	receiver.sendMDataPacket(MData.make(sender, 11, Buffer.from('hi'), MData.scope.game));
	receiver.sendMDataPacket(MData.make(sender, 0, Buffer.from('pos'), MData.scope.map));
	receiver.sendMDataPacket(MData.make({ accountId: 0 }, 11, Buffer.from('sys'), MData.scope.responce));

	await new Promise((resolve) => setImmediate(resolve));

	// Data packet: type, room varint, then groups of scope, owner id, count, records
	const decode = (buf) => {
		assert.equal(buf[0], 3);
		const groups = [];
		let o = 2;
		while (o < buf.length) {
			const group = { scope: buf[o], owner: buf[o + 1], records: [] };
			const count = buf[o + 2];
			o += 3;
			for (let i = 0; i < count; i++) {
				const len = buf[o + 1];
				group.records.push(buf.toString('utf8', o + 2, o + 2 + len));
				o += 2 + len;
			}
			groups.push(group);
		}
		return { mapId: buf[1], groups };
	};

	// Both packets of the sender in map 42 go together. The system message has the
	// receiver's room (7), or the game would drop it as meant for another room
	assert.equal(sent.length, 2);
	assert.deepEqual(decode(sent[0]), { mapId: 42, groups: [
		{ scope: MData.scope.game, owner: 5, records: ['hi'] },
		{ scope: MData.scope.map, owner: 5, records: ['pos'] },
	] });
	assert.deepEqual(decode(sent[1]), { mapId: 7, groups: [
		{ scope: MData.scope.responce, owner: 0, records: ['sys'] },
	] });
});

test('server-owned sync data is sent with system player ID', async () => {
	const { client: receiver, sent } = createReceiver(7);
	const payload = Buffer.from([12, 0, 0x78, 0x56, 0x34, 0x12]);

	assert.doesNotThrow(() => {
		receiver.sendMDataPacket(MData.make(null, 48, payload, MData.scope.game));
	});
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(sent.length, 1);
	assert.deepEqual([...sent[0]], [
		3, 7, MData.scope.game, 0, 1, 48, payload.length, ...payload,
	]);
});
