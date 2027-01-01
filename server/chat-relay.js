'use strict';

const net = require('net');
const LogHelper = require('../loghelper');

// Global chat relay for the Discord bridge.
//
// Discord may be unreachable from the game server, so global chat messages
// (broadcastForGame) are sent over plain TCP to a relay server
// (scripts/discord_relay.py) instead of being posted to Discord directly.
// Each message is written as one frame:
//
//   [4 bytes: uint32 big-endian frame length][frame: UTF-8 JSON]
//
// The frame is a JSON object:
//
//   {"content": "...", "username": "Player (Game)", "avatar_url": "https://..."}
//
// `username` and `avatar_url` are optional. The relay posts each frame to
// the Discord webhook with that username and avatar, so messages look like
// they come from the player themselves (their name and game as the webhook
// username, their profile picture as the avatar). Delivery is best-effort:
// messages go through a queue that writes them one at a time, the connection
// is re-established lazily after an error, and failures are only logged -
// gameplay is never affected.

const CHAT_NAMETAG_BYTES = 32;
const DISCORD_CONTENT_MAX_LENGTH = 2000;
// Discord allows webhook usernames up to 80 characters (nickname rules apply).
const DISCORD_USERNAME_MAX_LENGTH = 80;
const MAX_QUEUE_SIZE = 100;
const LENGTH_PREFIX_BYTES = 4;
const MAX_FRAME_BYTES = 65536;

/**
 * Decodes the nametag and the message out of a chat message payload
 * (nametag, then message; both NUL-terminated, UTF-8).
 */
function decodeChatPayload(payload) {
	if (!Buffer.isBuffer(payload)) {
		return { nametag: '', message: '' };
	}
	const nametag = payload.subarray(0, Math.min(CHAT_NAMETAG_BYTES, payload.length));
	const message = payload.subarray(CHAT_NAMETAG_BYTES);
	const nametagEnd = nametag.indexOf(0);
	const messageEnd = message.indexOf(0);
	return {
		nametag: nametag.toString('utf8', 0, nametagEnd < 0 ? nametag.length : nametagEnd),
		message: message.toString('utf8', 0, messageEnd < 0 ? message.length : messageEnd)
	};
}

/**
 * Builds the text content of the Discord message. The author and the game
 * are carried by the webhook username instead of the message text, so the
 * content is just the message itself.
 */
function formatGlobalChatMessage(message, replyTo = null) {
	let content = message;
	if (replyTo && replyTo.author) {
		const quote = replyTo.snippet
			? `> **${replyTo.author}:** ${replyTo.snippet}`
			: `> **${replyTo.author}**`;
		content = `${quote}\n${message}`;
	}
	return content.length > DISCORD_CONTENT_MAX_LENGTH
		? content.slice(0, DISCORD_CONTENT_MAX_LENGTH)
		: content;
}

/**
 * Builds the webhook username for a message: "Player (Game)". Discord
 * sanitizes webhook names like nicknames (most unicode is fine, zero-width
 * and control characters are limited), so those are stripped and whitespace
 * is collapsed here as well; the result is capped at Discord's 80-character
 * limit for webhook names.
 */
function formatRelayUsername(author, gameName) {
	const game = typeof gameName === 'string' ? gameName.trim() : '';
	const name = game ? `${author} (${game})` : `${author}`;
	const cleaned = name
		.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	return cleaned.length > DISCORD_USERNAME_MAX_LENGTH
		? cleaned.slice(0, DISCORD_USERNAME_MAX_LENGTH)
		: cleaned;
}

/**
 * Turns the site-relative profile picture path of a player (e.g.
 * "/api/users/5/pfp?v=123") into an absolute URL Discord can fetch, using
 * the configured public site URL. Returns null when no avatar can be
 * resolved (public URL not configured, malformed input, ...).
 */
function resolveAvatarUrl(publicUrl, avatarUrl) {
	if (typeof avatarUrl !== 'string' || !avatarUrl.startsWith('/')) return null;
	if (typeof publicUrl !== 'string' || publicUrl.trim() === '') return null;
	try {
		const url = new URL(avatarUrl, publicUrl.trim());
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		return url.toString();
	} catch (_) {
		return null;
	}
}

/** Builds the wire frame for one message: uint32 length prefix + UTF-8 JSON. */
function encodeFrame(frame) {
	const body = Buffer.from(typeof frame === 'string' ? frame : JSON.stringify(frame), 'utf8');
	const encoded = Buffer.alloc(LENGTH_PREFIX_BYTES + body.length);
	encoded.writeUInt32BE(body.length, 0);
	body.copy(encoded, LENGTH_PREFIX_BYTES);
	return encoded;
}

class ChatRelay {
	#host;
	#port;
	#publicUrl;
	#socket = null;
	#queue = [];
	#draining = false;

	constructor(host, port, publicUrl) {
		this.#host = typeof host === 'string' ? host.trim() : '';
		this.#port = Number(port);
		this.#publicUrl = typeof publicUrl === 'string' ? publicUrl.trim() : '';
	}

	get enabled() {
		return this.#host !== '' && Number.isInteger(this.#port) && this.#port > 0 && this.#port <= 65535;
	}

	/**
	 * Queues a global chat message for delivery. `payload` is the raw chat
	 * packet payload (nametag + message); `username` is only used as a
	 * fallback when the payload carries no nametag. `options.avatarUrl` is
	 * the site-relative profile picture path of the sender, when they have
	 * one; it is turned into an absolute URL with the configured public URL.
	 */
	sendGlobalChatMessage(gameName, username, payload, options = {}) {
		if (!this.enabled) return;
		const decoded = decodeChatPayload(payload);
		const message = (typeof options?.message === 'string' ? options.message : decoded.message).trim();
		if (message === '') return;
		const author = decoded.nametag.trim() || username || 'unknown';

		const frame = {
			content: formatGlobalChatMessage(message, options?.replyTo ?? null),
			username: formatRelayUsername(author, gameName)
		};
		const avatarUrl = resolveAvatarUrl(this.#publicUrl, options?.avatarUrl);
		if (avatarUrl) frame.avatar_url = avatarUrl;

		if (this.#queue.length >= MAX_QUEUE_SIZE) {
			LogHelper.warn('Chat relay queue is full, dropping a global chat message');
			return;
		}
		this.#queue.push(frame);
		this.#drainQueue();
	}

	async #drainQueue() {
		if (this.#draining) return;
		this.#draining = true;
		try {
			while (this.#queue.length > 0) {
			const frame = this.#queue.shift();
			const ok = await this.#write(frame);
				if (!ok) {
					// Connection is gone: keep the remaining messages queued and let the
					// next send reconnect (the socket is already torn down).
					break;
				}
			}
		} finally {
			this.#draining = false;
		}
	}

	/**
	 * Writes one frame to the relay, (re)connecting first when needed.
	 * Resolves true when the frame was handed to a live socket, false when
	 * the connection is gone (the socket is torn down so the next message
	 * reconnects).
	 */
	async #write(frame) {
		try {
			if (!this.#socket) this.#connect();
			const encoded = encodeFrame(frame);
			if (encoded.length > MAX_FRAME_BYTES) return true; // unreachable, kept as a guard
			const socket = this.#socket;
			return await new Promise((resolve) => {
				socket.write(encoded, (error) => {
					if (error) {
						LogHelper.warn(`Chat relay write failed: ${error.message}`);
						this.#destroySocket();
						resolve(false);
						return;
					}
					resolve(true);
				});
			});
		} catch (error) {
			LogHelper.warn(`Chat relay send failed: ${error.message}`);
			this.#destroySocket();
			return false;
		}
	}

	#connect() {
		this.#socket = net.createConnection({ host: this.#host, port: this.#port });
		// The relay connection must never keep the process alive or block shutdown.
		this.#socket.unref();
		this.#socket.on('error', (error) => {
			LogHelper.warn(`Chat relay connection error: ${error.message}`);
			this.#destroySocket();
		});
		this.#socket.on('close', () => {
			this.#socket = null;
		});
	}

	#destroySocket() {
		const socket = this.#socket;
		this.#socket = null;
		if (socket) socket.destroy();
	}
}

module.exports = {
	ChatRelay,
	decodeChatPayload,
	formatGlobalChatMessage,
	formatRelayUsername,
	resolveAvatarUrl,
	encodeFrame
};