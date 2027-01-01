'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { saveGlobalChatMessage, getGlobalChatMessages, getGlobalChatMessageById } = require('../server/database');
const {
	parseIncomingReplyPrefix,
	buildAuthoritativeReplyWireMessage,
	extractReplySnippet,
} = require('../server/chat-reply');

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

test('global chat replies are stored with replyToId, loaded authoritatively, and support aroundId', () => {
	const gameId = `testgame-reply-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

	const msgs = [];
	for (let i = 1; i <= 6; i++) {
		msgs.push(saveGlobalChatMessage({
			gameId,
			accountId: String(100 + i),
			author: `User${i}`,
			message: i === 2 ? '[Ab12Cd34Ef56Gh] look at this frame' : `message ${i}`,
			createdAt: i * 1000,
		}));
	}

	const reply = saveGlobalChatMessage({
		gameId,
		accountId: '200',
		author: 'Replier',
		message: 'nice screenshot!',
		replyToId: msgs[1].id,
		createdAt: 7000,
	});

	assert.equal(getGlobalChatMessageById(gameId, msgs[1].id).author, 'User2');
	assert.equal(getGlobalChatMessageById('other-game', msgs[1].id), null);

	const latest = getGlobalChatMessages(gameId, { limit: 2 });
	const loadedReply = latest.messages.find((m) => m.id === reply.id);
	assert.deepEqual(loadedReply.replyTo, {
		id: msgs[1].id,
		author: 'User2',
		snippet: 'look at this frame',
	});

	const around = getGlobalChatMessages(gameId, { aroundId: msgs[2].id, limit: 3 });
	assert.equal(around.hasMore, true);
	assert.deepEqual(
		around.messages.map((m) => m.id),
		[msgs[1].id, msgs[2].id, msgs[3].id]
	);
});

test('chat-reply parses compact/legacy prefixes, strips ts: spoofs, and respects 511-byte limit', () => {
	assert.deepEqual(parseIncomingReplyPrefix('[reply:42] hello'), { replyToId: 42, body: 'hello' });
	assert.deepEqual(parseIncomingReplyPrefix('[reply:id:42|Fake|Fake] hello'), { replyToId: 42, body: 'hello' });
	assert.deepEqual(parseIncomingReplyPrefix('[reply:ts:12345|Fake|Fake] hello'), { replyToId: null, body: 'hello' });
	assert.equal(parseIncomingReplyPrefix('normal message'), null);

	assert.equal(extractReplySnippet('[Ab12Cd34Ef56Gh]'), 'Screenshot');
	assert.equal(extractReplySnippet('Sprite: Hero #1 [Ab12Cd34Ef56Gh]'), 'Sprite: Hero #1');

	const longBody = 'x'.repeat(490);
	const wire = buildAuthoritativeReplyWireMessage({ id: 42, author: 'Alice', snippet: 'a'.repeat(80) }, longBody);
	assert.ok(Buffer.byteLength(wire, 'utf8') <= 511);
	assert.ok(wire.startsWith('[reply:42|Alice|'));
	assert.ok(wire.endsWith(longBody));
});
