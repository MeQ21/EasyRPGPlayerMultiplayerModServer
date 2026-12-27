'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ConnectionRegistry } = require('../server/connection-registry');

function makeClient({ id, accountId = null, ip = '127.0.0.1', gameName = 'yume' }) {
	return {
		connectionId: id,
		accountId,
		ip,
		game: { name: gameName },
	};
}

test('same account can connect to multiple games simultaneously', () => {
	const evicted = [];
	const registry = new ConnectionRegistry({
		maxPerAccount: 1,
		onEvict: (client, reason) => evicted.push({ client, reason }),
	});

	const yumeConn = makeClient({ id: 1, accountId: 101, gameName: 'yume' });
	const nikkiConn = makeClient({ id: 2, accountId: 101, gameName: '2kki' });

	assert.deepEqual(registry.register(yumeConn), []);
	assert.deepEqual(registry.register(nikkiConn), []);
	assert.equal(registry.size, 2);
	assert.equal(evicted.length, 0);
	assert.deepEqual(registry.clientsForAccount(101, 'yume'), [yumeConn]);
	assert.deepEqual(registry.clientsForAccount(101, '2kki'), [nikkiConn]);
	assert.deepEqual(registry.clientsForAccount(101), [yumeConn, nikkiConn]);

	// A second connection to the same game evicts only the older connection in that game.
	const yumeConn2 = makeClient({ id: 3, accountId: 101, gameName: 'yume' });
	assert.deepEqual(registry.register(yumeConn2), [yumeConn]);
	assert.equal(registry.size, 2);
	assert.deepEqual(evicted, [{ client: yumeConn, reason: 'account' }]);
	assert.equal(registry.has(yumeConn), false);
	assert.equal(registry.has(yumeConn2), true);
	assert.equal(registry.has(nikkiConn), true);
});

test('per-IP connection limit is disabled by default', () => {
	const evicted = [];
	const registry = new ConnectionRegistry({
		maxPerAccount: 1,
		onEvict: (client, reason) => evicted.push({ client, reason }),
	});

	assert.equal(registry.maxPerIp, Infinity);

	for (let i = 1; i <= 25; i++) {
		const client = makeClient({ id: i, accountId: 1000 + i, ip: '127.0.0.1', gameName: 'yume' });
		assert.deepEqual(registry.register(client), []);
	}

	assert.equal(registry.size, 25);
	assert.equal(evicted.length, 0);
	assert.equal(registry.clientsForIp('127.0.0.1', 'yume').length, 25);
});

test('explicit maxPerIp is enforced per game', () => {
	const evicted = [];
	const registry = new ConnectionRegistry({
		maxPerAccount: 0,
		maxPerIp: 2,
		onEvict: (client, reason) => evicted.push({ client, reason }),
	});

	const c1 = makeClient({ id: 1, ip: '203.0.113.5', gameName: 'yume' });
	const c2 = makeClient({ id: 2, ip: '203.0.113.5', gameName: 'yume' });
	const c3 = makeClient({ id: 3, ip: '203.0.113.5', gameName: '2kki' });
	const c4 = makeClient({ id: 4, ip: '203.0.113.5', gameName: 'yume' });

	assert.deepEqual(registry.register(c1), []);
	assert.deepEqual(registry.register(c2), []);
	assert.deepEqual(registry.register(c3), []);
	assert.deepEqual(registry.register(c4), [c1]);
	assert.deepEqual(evicted, [{ client: c1, reason: 'ip' }]);
	assert.deepEqual(registry.clientsForIp('203.0.113.5', 'yume'), [c2, c4]);
	assert.deepEqual(registry.clientsForIp('203.0.113.5', '2kki'), [c3]);

	assert.equal(registry.unregister(c2), true);
	assert.equal(registry.unregister(c2), false);
	assert.deepEqual(registry.clientsForIp('203.0.113.5', 'yume'), [c4]);
});

test('default.json disables maxPerIp by default', () => {
	const defaults = JSON.parse(
		fs.readFileSync(path.join(__dirname, '../conf/default.json'), 'utf8')
	);
	assert.equal(defaults.rules.connection.maxPerIp, 0);
	assert.equal(defaults.rules.connection.maxPerAccount, 1);
});
