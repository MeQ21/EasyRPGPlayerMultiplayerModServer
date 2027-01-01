'use strict';

const CHAT_NAMETAG_BYTES = 32;
const CHAT_MESSAGE_BYTES = 512;
const MAX_WIRE_MESSAGE_BYTES = CHAT_MESSAGE_BYTES - 1;
const MAX_AUTHOR_LEN = 32;
const MAX_SNIPPET_LEN = 80;

const INCOMING_REPLY_REGEX = /^\[reply:(?:id:)?([0-9]+)(?:\|[^|\]]*\|[^\]]*)?\]\s+([\s\S]+)$/;
const LEGACY_TS_REPLY_REGEX = /^\[reply:ts:[^\]]*\]\s+([\s\S]+)$/;
const CAPTURE_REF_REGEX = /^\[([A-Za-z0-9]{14})\](?:\s+([\s\S]*))?$/;
const SHARE_MESSAGE_REGEX = /^(\S[\s\S]*?)\s+\[([A-Za-z0-9]{14})\]$/;

/**
 * Sanitize a reply metadata field so it cannot break the `[reply:id|author|snippet]`
 * wire framing or span multiple lines.
 */
function sanitizeReplyField(value, maxLen) {
	const clean = String(value ?? '')
		.replace(/[\r\n]+/g, ' ')
		.replace(/\|/g, '/')
		.replace(/\]/g, ')')
		.replace(/\s+/g, ' ')
		.trim();
	if (clean.length <= maxLen) {
		return clean;
	}
	return `${clean.slice(0, maxLen - 1)}\u2026`;
}

/**
 * Extract a short human-readable snippet from a stored global chat message.
 */
function extractReplySnippet(message) {
	if (typeof message !== 'string' || message.length === 0) {
		return '';
	}
	const captureMatch = CAPTURE_REF_REGEX.exec(message);
	if (captureMatch) {
		const caption = (captureMatch[2] ?? '').trim();
		return sanitizeReplyField(caption || 'Screenshot', MAX_SNIPPET_LEN);
	}
	const shareMatch = SHARE_MESSAGE_REGEX.exec(message);
	if (shareMatch) {
		return sanitizeReplyField(shareMatch[1], MAX_SNIPPET_LEN);
	}
	return sanitizeReplyField(message, MAX_SNIPPET_LEN);
}

/**
 * Parse an incoming `[reply:<id>] <body>` (or legacy `[reply:id:<id>|...|...] <body>`)
 * prefix from a global chat message. Returns `{ replyToId, body }` when a numeric
 * target id is present, `{ replyToId: null, body }` when a legacy `ts:` tag was sent
 * (so the untrusted tag is stripped), or `null` for a plain message.
 */
function parseIncomingReplyPrefix(message) {
	if (typeof message !== 'string') {
		return null;
	}
	const match = INCOMING_REPLY_REGEX.exec(message);
	if (match) {
		const idNum = Number(match[1]);
		return {
			replyToId: Number.isSafeInteger(idNum) && idNum > 0 ? idNum : null,
			body: match[2],
		};
	}
	const legacyTsMatch = LEGACY_TS_REPLY_REGEX.exec(message);
	if (legacyTsMatch) {
		return {
			replyToId: null,
			body: legacyTsMatch[1],
		};
	}
	return null;
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting
 * surrogate pairs or multi-byte code points.
 */
function truncateUtf8(str, maxBytes) {
	if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
		return str;
	}
	let used = 0;
	let out = '';
	for (const ch of str) {
		const chBytes = Buffer.byteLength(ch, 'utf8');
		if (used + chBytes > maxBytes) {
			break;
		}
		out += ch;
		used += chBytes;
	}
	return out;
}

/**
 * Build the authoritative `[reply:<id>|<author>|<snippet>] <body>` wire string,
 * shrinking the snippet if needed so the body fits within the 511-byte UTF-8
 * chat slot limit.
 */
function buildAuthoritativeReplyWireMessage(replyTo, body) {
	if (!replyTo || replyTo.id == null) {
		return truncateUtf8(body, MAX_WIRE_MESSAGE_BYTES);
	}
	const idStr = String(replyTo.id);
	const author = sanitizeReplyField(replyTo.author || 'Unknown', MAX_AUTHOR_LEN);
	let snippet = sanitizeReplyField(replyTo.snippet || '', MAX_SNIPPET_LEN);

	let wire = `[reply:${idStr}|${author}|${snippet}] ${body}`;
	if (Buffer.byteLength(wire, 'utf8') <= MAX_WIRE_MESSAGE_BYTES) {
		return wire;
	}

	// Reserve space for the body by trimming the snippet first.
	const overheadWithoutSnippet = Buffer.byteLength(`[reply:${idStr}|${author}|] `, 'utf8');
	const bodyBytes = Buffer.byteLength(body, 'utf8');
	const remainingForSnippet = MAX_WIRE_MESSAGE_BYTES - overheadWithoutSnippet - bodyBytes;
	if (remainingForSnippet <= 1) {
		snippet = '';
	} else {
		snippet = truncateUtf8(snippet, Math.max(0, remainingForSnippet - 3));
		if (snippet.length > 0 && snippet.length < (replyTo.snippet || '').length) {
			snippet = `${snippet}\u2026`;
		}
	}
	wire = `[reply:${idStr}|${author}|${snippet}] ${body}`;
	return truncateUtf8(wire, MAX_WIRE_MESSAGE_BYTES);
}

/**
 * Encode a nametag + message string back into a raw chat slot payload buffer.
 */
function encodeChatPayload(nametagSourcePayload, messageText) {
	const buf = Buffer.alloc(CHAT_NAMETAG_BYTES + CHAT_MESSAGE_BYTES);
	if (Buffer.isBuffer(nametagSourcePayload)) {
		nametagSourcePayload.copy(buf, 0, 0, Math.min(CHAT_NAMETAG_BYTES, nametagSourcePayload.length));
	}
	const cleanMsg = truncateUtf8(String(messageText ?? ''), MAX_WIRE_MESSAGE_BYTES);
	Buffer.from(cleanMsg, 'utf8').copy(buf, CHAT_NAMETAG_BYTES, 0, MAX_WIRE_MESSAGE_BYTES);
	return buf;
}

module.exports = {
	sanitizeReplyField,
	extractReplySnippet,
	parseIncomingReplyPrefix,
	buildAuthoritativeReplyWireMessage,
	encodeChatPayload,
};
