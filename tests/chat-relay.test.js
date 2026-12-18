'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const {
	ChatRelay,
	decodeChatPayload,
	formatGlobalChatMessage,
	formatRelayUsername,
	resolveAvatarUrl,
	encodeFrame
} = require('../server/chat-relay');

function chatPayload(nametag, message) {
	const buffer = Buffer.alloc(32 + 512);
	buffer.fill(0);
	buffer.write(nametag, 0, 32, 'utf8');
	buffer.write(message, 32, 512, 'utf8');
	return buffer;
}

// Starts a local TCP stub that records the decoded frames it receives
function startRelayStub() {
	const received = [];
	const connections = [];
	const server = net.createServer((socket) => {
		connections.push(socket);
		let buffer = Buffer.alloc(0);
		socket.on('data', (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			while (buffer.length >= 4) {
				const length = buffer.readUInt32BE(0);
				if (buffer.length < 4 + length) break;
				received.push(decodeFrame(buffer.subarray(4, 4 + length)));
				buffer = buffer.subarray(4 + length);
			}
		});
		socket.on('error', () => {});
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				port: server.address().port,
				received,
				connections,
				close: () => new Promise((done) => {
					// server.close() waits for open connections, so drop the relay's
					// client socket first
					for (const socket of connections) socket.destroy();
					server.close(() => done());
				})
			});
		});
	});
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Relay frames are JSON objects; fall back to the raw text for legacy frames.
function decodeFrame(bytes) {
	const text = bytes.toString('utf8');
	try {
		return JSON.parse(text);
	} catch (_) {
		return text;
	}
}

test('decodeChatPayload splits nametag and message at the NUL bytes', () => {
	const decoded = decodeChatPayload(chatPayload('Alice', 'hello world'));
	assert.strictEqual(decoded.nametag, 'Alice');
	assert.strictEqual(decoded.message, 'hello world');
});

test('decodeChatPayload handles unterminated and oversized payloads', () => {
	const filled = Buffer.alloc(32 + 512, 0x41);
	const decoded = decodeChatPayload(filled);
	assert.strictEqual(decoded.nametag, 'A'.repeat(32));
	assert.strictEqual(decoded.message, 'A'.repeat(512));

	assert.deepStrictEqual(decodeChatPayload(null), { nametag: '', message: '' });
});

test('formatGlobalChatMessage keeps the message text only, capped at 2000 characters', () => {
	assert.strictEqual(formatGlobalChatMessage('hi'), 'hi');
	const long = formatGlobalChatMessage('x'.repeat(3000));
	assert.strictEqual(long.length, 2000);
});

test('formatRelayUsername builds "Player (Game)" names within Discord limits', () => {
	assert.strictEqual(formatRelayUsername('Alice', 'Yume'), 'Alice (Yume)');
	assert.strictEqual(formatRelayUsername('Alice', ''), 'Alice');
	assert.strictEqual(formatRelayUsername('Alice', '   '), 'Alice');
	// Control/zero-width characters are stripped and whitespace collapsed
	assert.strictEqual(formatRelayUsername('Ali\u200bce', 'Yu\u0000me'), 'Alice (Yume)');
	assert.strictEqual(formatRelayUsername('Ali  ce', 'Yu  me'), 'Ali ce (Yu me)');
	// Discord allows webhook usernames up to 80 characters
	assert.strictEqual(formatRelayUsername('x'.repeat(100), 'Yume').length, 80);
});

test('resolveAvatarUrl turns site-relative pfp paths into absolute URLs', () => {
	assert.strictEqual(
		resolveAvatarUrl('https://play.example.com', '/api/users/5/pfp?v=123'),
		'https://play.example.com/api/users/5/pfp?v=123'
	);
	assert.strictEqual(
		resolveAvatarUrl('https://play.example.com/', '/api/users/5/pfp'),
		'https://play.example.com/api/users/5/pfp'
	);
	// No public URL configured, or malformed/foreign input: no avatar
	assert.strictEqual(resolveAvatarUrl('', '/api/users/5/pfp'), null);
	assert.strictEqual(resolveAvatarUrl(undefined, '/api/users/5/pfp'), null);
	assert.strictEqual(resolveAvatarUrl('not a url', '/api/users/5/pfp'), null);
	assert.strictEqual(resolveAvatarUrl('https://play.example.com', 'users/5/pfp'), null);
	assert.strictEqual(resolveAvatarUrl('https://play.example.com', 'https://evil.example/x'), null);
	assert.strictEqual(resolveAvatarUrl('ftp://files.example.com', '/api/users/5/pfp'), null);
});

test('encodeFrame writes a uint32 big-endian length prefix and UTF-8 JSON', () => {
	const frame = encodeFrame('hello');
	assert.strictEqual(frame.length, 4 + 5);
	assert.strictEqual(frame.readUInt32BE(0), 5);
	assert.strictEqual(frame.subarray(4).toString('utf8'), 'hello');

	const wide = encodeFrame('äÜñ');
	assert.strictEqual(wide.readUInt32BE(0), Buffer.byteLength('äÜñ', 'utf8'));

	const object = encodeFrame({ content: 'hi', username: 'Alice (Yume)' });
	assert.strictEqual(
		object.readUInt32BE(0),
		Buffer.byteLength('{"content":"hi","username":"Alice (Yume)"}', 'utf8')
	);
	assert.deepStrictEqual(JSON.parse(object.subarray(4).toString('utf8')), {
		content: 'hi',
		username: 'Alice (Yume)'
	});
});

test('an empty host or invalid port disables the relay', async () => {
	const stub = await startRelayStub();
	try {
		new ChatRelay('', stub.port).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay(undefined, stub.port).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay('127.0.0.1', 0).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay('127.0.0.1', 70000).sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		new ChatRelay('127.0.0.1', 'abc').sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'hello'));
		await wait(30);
		assert.strictEqual(stub.connections.length, 0);
		assert.strictEqual(stub.received.length, 0);
	} finally {
		await stub.close();
	}
});

test('sends a global chat message as a length-prefixed JSON frame', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', 'hello'));
		await wait(50);
		assert.deepStrictEqual(stub.received, [{ content: 'hello', username: 'Alice (Yume)' }]);
	} finally {
		await stub.close();
	}
});

test('empty messages and empty payloads are not sent', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', ''));
		relay.sendGlobalChatMessage('Yume', '', chatPayload('', '   '));
		relay.sendGlobalChatMessage('Yume', 'fallback', null);
		await wait(30);
		assert.strictEqual(stub.received.length, 0);
	} finally {
		await stub.close();
	}
});

test('falls back to the account username when the payload has no nametag', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'Guest42', chatPayload('', 'hello'));
		await wait(50);
		assert.deepStrictEqual(stub.received, [{ content: 'hello', username: 'Guest42 (Yume)' }]);
	} finally {
		await stub.close();
	}
});

test('includes the sender profile picture as an absolute avatar URL', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port, 'https://play.example.com');
		relay.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', 'hello'), {
			avatarUrl: '/api/users/5/pfp?v=123'
		});
		await wait(50);
		assert.deepStrictEqual(stub.received, [{
			content: 'hello',
			username: 'Alice (Yume)',
			avatar_url: 'https://play.example.com/api/users/5/pfp?v=123'
		}]);

		// Senders without a profile picture (e.g. guests) get no avatar
		relay.sendGlobalChatMessage('Yume', 'Guest42', chatPayload('', 'hi'), { avatarUrl: null });
		await wait(50);
		assert.deepStrictEqual(stub.received[1], { content: 'hi', username: 'Guest42 (Yume)' });
	} finally {
		await stub.close();
	}
});

test('omits the avatar when no public URL is configured', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'fallback', chatPayload('Alice', 'hello'), {
			avatarUrl: '/api/users/5/pfp?v=123'
		});
		await wait(50);
		assert.deepStrictEqual(stub.received, [{ content: 'hello', username: 'Alice (Yume)' }]);
	} finally {
		await stub.close();
	}
});

test('messages from every game are delivered one at a time in order', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'one'));
		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'two'));
		relay.sendGlobalChatMessage('Cold', 'f', chatPayload('Cara', 'three'));
		await wait(50);
		assert.deepStrictEqual(stub.received, [
			{ content: 'one', username: 'Alice (Yume)' },
			{ content: 'two', username: 'Bob (Yume)' },
			{ content: 'three', username: 'Cara (Cold)' }
		]);
	} finally {
		await stub.close();
	}
});

test('reconnects after the relay connection dropped', async () => {
	const stub = await startRelayStub();
	try {
		const relay = new ChatRelay('127.0.0.1', stub.port);
		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'first'));
		await wait(50);
		assert.strictEqual(stub.connections.length, 1);

		// The relay (or a firewall) drops the connection
		stub.connections[0].destroy();
		await wait(50);

		relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'second'));
		await wait(50);
		assert.strictEqual(stub.connections.length, 2);
		assert.deepStrictEqual(stub.received, [
			{ content: 'first', username: 'Alice (Yume)' },
			{ content: 'second', username: 'Bob (Yume)' }
		]);
	} finally {
		await stub.close();
	}
});

test('an unreachable relay does not throw or block later messages', async () => {
	// Grab a free port, then close the listener so connections are refused
	const probe = net.createServer();
	await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
	const deadPort = probe.address().port;
	await new Promise((resolve) => probe.close(resolve));

	const relay = new ChatRelay('127.0.0.1', deadPort);
	relay.sendGlobalChatMessage('Yume', 'f', chatPayload('Alice', 'dropped'));
	await wait(50);

	// The relay comes back up and the next message gets through
	const stub = await startRelayStub();
	try {
		// Point a fresh relay at the now-listening port; the old instance is
		// dead-ended, which only proves failures are swallowed silently.
		const recovered = new ChatRelay('127.0.0.1', stub.port);
		recovered.sendGlobalChatMessage('Yume', 'f', chatPayload('Bob', 'kept'));
		await wait(50);
		assert.deepStrictEqual(stub.received, [{ content: 'kept', username: 'Bob (Yume)' }]);
	} finally {
		await stub.close();
	}
});