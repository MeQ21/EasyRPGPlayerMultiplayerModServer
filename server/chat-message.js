'use strict';

const CHAT_NAMETAG_BYTES = 32;
const CHAT_MESSAGE_BYTES = 512;

/**
 * Parses the private-message marker and returns a payload with the marker
 * removed. Account ids and anonymous connection ids are both addressable.
 */
function parsePersonalChatMessage(payload) {
	if (!Buffer.isBuffer(payload) || payload.length < CHAT_NAMETAG_BYTES) {
		return null;
	}

	const messageData = payload.subarray(CHAT_NAMETAG_BYTES);
	const end = messageData.indexOf(0);
	const text = messageData.toString('utf8', 0, end < 0 ? messageData.length : end);
	const match = /^\[pm([0-9]+|conn-[0-9]+)\]([\s\S]*)$/.exec(text);
	if (!match) {
		return null;
	}

	const recipientId = match[1];
	if (recipientId === 'conn-0' || (/^[0-9]+$/.test(recipientId) && /^0+$/.test(recipientId))) {
		return null;
	}

	const message = match[2];
	const cleanPayload = Buffer.alloc(payload.length);
	payload.copy(cleanPayload, 0, 0, CHAT_NAMETAG_BYTES);
	Buffer.from(message, 'utf8').copy(cleanPayload, CHAT_NAMETAG_BYTES, 0, CHAT_MESSAGE_BYTES - 1);
	return { recipientId, message, payload: cleanPayload };
}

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

module.exports = { parsePersonalChatMessage, decodeChatPayload };
