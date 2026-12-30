'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { saveGlobalChatMessage, getGlobalChatMessages } = require('../server/database');

test('saveGlobalChatMessage and getGlobalChatMessages paginate in chronological order', () => {
	const gameId = `testgame-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

	const m1 = saveGlobalChatMessage({
		gameId,
		accountId: '101',
		author: 'Alice',
		mapId: 5,
		message: 'first',
		createdAt: 1000,
	});
	const m2 = saveGlobalChatMessage({
		gameId,
		accountId: null,
		author: 'Guest',
		mapId: 12,
		message: 'second',
		createdAt: 2000,
	});
	const m3 = saveGlobalChatMessage({
		gameId,
		accountId: '102',
		author: 'Bob',
		mapId: 3,
		message: 'third',
		createdAt: 3000,
	});

	const page1 = getGlobalChatMessages(gameId, { limit: 2 });
	assert.equal(page1.hasMore, true);
	assert.deepEqual(
		page1.messages.map((m) => ({ id: m.id, author: m.author, message: m.message, createdAt: m.createdAt })),
		[
			{ id: m2.id, author: 'Guest', message: 'second', createdAt: 2000 },
			{ id: m3.id, author: 'Bob', message: 'third', createdAt: 3000 },
		]
	);

	const page2 = getGlobalChatMessages(gameId, { beforeId: page1.messages[0].id, limit: 2 });
	assert.equal(page2.hasMore, false);
	assert.deepEqual(
		page2.messages.map((m) => ({ id: m.id, author: m.author, message: m.message, createdAt: m.createdAt })),
		[{ id: m1.id, author: 'Alice', message: 'first', createdAt: 1000 }]
	);
});
