'use strict';

// Shared sliding-window rate limiting, in the same spirit as the upload limiter in
// frame-captures.js: timestamps per key are kept in memory and pruned lazily, so no
// timers are needed and nothing persists across restarts.
//
// A limit section in conf looks like { "max": 10, "windowSeconds": 60 }:
//  - max:        requests allowed per window; 0, null or "unlimited" disables the limit
//  - windowSeconds (or windowMs): length of the sliding window
// Missing or invalid values fall back to the defaults passed in, so a partial section
// in conf.json still gets sensible limits from conf/default.json / DEFAULT_RATE_LIMITS.

const MAX_TRACKED_KEYS = 10000;

const DEFAULT_RATE_LIMITS = {
	loginIp: { max: 20, windowSeconds: 60 },
	loginAccount: { max: 10, windowSeconds: 900 },
	register: { max: 10, windowSeconds: 3600 },
	guest: { max: 30, windowSeconds: 3600 },
	websocket: { max: 30, windowSeconds: 60 },
	playtime: { max: 10, windowSeconds: 60 },
	spriteShare: { max: 20, windowSeconds: 60 },
};

// The frontend playtime tracker flushes roughly every 30 seconds of visible play
// (see startPlaytimeTracker), so 300s per request leaves a wide margin while still
// bounding a forged report.
const DEFAULT_MAX_PLAYTIME_SECONDS_PER_REQUEST = 300;

function toPositiveMs(section, defaults) {
	const windowMs = section?.windowMs;
	if (Number.isFinite(windowMs) && windowMs > 0) return windowMs;
	const windowSeconds = section?.windowSeconds;
	if (Number.isFinite(windowSeconds) && windowSeconds > 0) return windowSeconds * 1000;
	return defaults.windowSeconds ? defaults.windowSeconds * 1000 : (defaults.windowMs || 60000);
}

/** Normalises a { max, windowSeconds } section. A max of Infinity means "disabled". */
function normalizeLimit(section, defaults = {}) {
	let rawMax;
	let hasMax = false;
	for (const key of ['max', 'maxAttempts', 'maxRequests']) {
		if (section && key in section) {
			rawMax = section[key];
			hasMax = true;
			break;
		}
	}
	let max;
	if (rawMax === 0 || rawMax === null || rawMax === 'unlimited' || rawMax === Infinity) {
		max = Infinity;
	} else if (Number.isFinite(rawMax) && rawMax > 0) {
		max = Math.floor(rawMax);
	} else if (!hasMax && Number.isFinite(defaults.max) && defaults.max > 0) {
		max = Math.floor(defaults.max);
	} else if (!hasMax && defaults.max === Infinity) {
		max = Infinity;
	} else {
		// An unusable configured value must not silently turn the limit off.
		max = Number.isFinite(defaults.max) && defaults.max > 0 ? Math.floor(defaults.max) : Infinity;
	}
	const disabled = section?.enabled === false;
	return { max: disabled ? Infinity : max, windowMs: toPositiveMs(section, defaults) };
}

/** Normalises the per-request playtime cap; 0/null/Infinity means "no cap". */
function normalizeMaxSecondsPerRequest(value) {
	if (value === 0 || value === null || value === Infinity) return Infinity;
	if (Number.isFinite(value) && value > 0) return Math.floor(value);
	return DEFAULT_MAX_PLAYTIME_SECONDS_PER_REQUEST;
}

class SlidingWindowRateLimiter {
	#entries = new Map();

	constructor({ max = Infinity, windowMs = 60000, maxTrackedKeys = MAX_TRACKED_KEYS, now = Date.now } = {}) {
		this.max = Number.isFinite(max) && max > 0 ? Math.floor(max) : Infinity;
		this.windowMs = windowMs > 0 ? windowMs : 60000;
		this.maxTrackedKeys = maxTrackedKeys > 0 ? Math.floor(maxTrackedKeys) : MAX_TRACKED_KEYS;
		this.now = now;
	}

	get enabled() {
		return this.max !== Infinity;
	}

	get trackedKeys() {
		return this.#entries.size;
	}

	#prune(key) {
		const entry = this.#entries.get(key);
		if (!entry) return undefined;
		const cutoff = this.now() - this.windowMs;
		while (entry.length && entry[0] <= cutoff) entry.shift();
		if (entry.length === 0) {
			this.#entries.delete(key);
			return undefined;
		}
		return entry;
	}

	#sweep() {
		for (const key of [...this.#entries.keys()]) this.#prune(key);
		while (this.#entries.size >= this.maxTrackedKeys) {
			this.#entries.delete(this.#entries.keys().next().value);
		}
	}

	#entry(key) {
		let entry = this.#prune(key);
		if (entry) return entry;
		if (this.#entries.size >= this.maxTrackedKeys) this.#sweep();
		entry = [];
		this.#entries.set(key, entry);
		return entry;
	}

	/** Whether one more request for `key` fits in the window right now. Records nothing. */
	check(key) {
		if (!this.enabled || key === undefined || key === null || String(key) === '') {
			return { allowed: true, retryAfterMs: 0, remaining: Infinity };
		}
		const entry = this.#prune(String(key));
		const used = entry ? entry.length : 0;
		if (used >= this.max) {
			return { allowed: false, retryAfterMs: Math.max(1, entry[0] + this.windowMs - this.now()), remaining: 0 };
		}
		return { allowed: true, retryAfterMs: 0, remaining: this.max - used };
	}

	/** Counts one request for `key`. */
	record(key) {
		if (!this.enabled || key === undefined || key === null || String(key) === '') return;
		this.#entry(String(key)).push(this.now());
	}

	/** check + record: counts the request only when it is allowed. */
	tryAcquire(key) {
		const result = this.check(key);
		if (result.allowed) this.record(key);
		return result;
	}

	reset(key) {
		if (key !== undefined && key !== null) this.#entries.delete(String(key));
	}

	clear() {
		this.#entries.clear();
	}
}

function createRateLimiter(section, defaults = {}, now = Date.now) {
	const { max, windowMs } = normalizeLimit(section, defaults);
	return new SlidingWindowRateLimiter({ max, windowMs, now });
}

/** The client address for a Node/Express request, honouring x-forwarded-for behind a proxy. */
function clientIpFromRequest(req, trustProxy = false) {
	const forwarded = req?.headers?.['x-forwarded-for'];
	if (trustProxy && forwarded) {
		const first = String(Array.isArray(forwarded) ? forwarded[0] : forwarded).split(',')[0].trim();
		if (first) return first;
	}
	return req?.ip || req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'unknown';
}

/**
 * Express middleware counting every request it lets through, per key.
 * Rejected requests get 429 with a Retry-After header (seconds, rounded up).
 */
function rateLimitMiddleware(limiter, { keyFn = (req) => req.ip, message = 'Too many requests, try again later' } = {}) {
	return (req, res, next) => {
		if (!limiter?.enabled) return next();
		const result = limiter.tryAcquire(keyFn(req));
		if (!result.allowed) {
			res.set('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)));
			return res.status(429).json({ error: message });
		}
		next();
	};
}

module.exports = {
	DEFAULT_RATE_LIMITS,
	DEFAULT_MAX_PLAYTIME_SECONDS_PER_REQUEST,
	MAX_TRACKED_KEYS,
	SlidingWindowRateLimiter,
	normalizeLimit,
	normalizeMaxSecondsPerRequest,
	createRateLimiter,
	clientIpFromRequest,
	rateLimitMiddleware,
};
