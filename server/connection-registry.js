'use strict';

// Live WebSocket connections, grouped per game by account and by IP address.
//
// A new connection that would push its account (or its IP) over the configured
// number of concurrent connections for that game evicts the oldest connection in
// that group: it is removed from the registry here and dropped (its socket
// closed) by the onEvict callback, which the main server supplies. Defaults: 1
// connection per account per game, and per-IP capping disabled (0 / unlimited).
// A configured value of 0, null or "unlimited" lifts that particular cap; a
// missing/unusable value falls back to the default.
//
// Anonymous connections have no account id, so only the per-IP cap applies to them.

/** Normalises a concurrent-connection cap; Infinity means "no cap". */
function normalizeConnectionLimit(value, fallback) {
	if (value === undefined) return fallback;
	if (value === 0 || value === null || value === 'unlimited' || value === Infinity) return Infinity;
	if (Number.isFinite(value) && value > 0) return Math.floor(value);
	return fallback;
}

function gameKeyOf(client) {
	const name = client?.game?.name ?? client?.gameName;
	return name === null || name === undefined ? '' : String(name);
}

function scopedKey(gameKey, id) {
	return JSON.stringify([gameKey, String(id)]);
}

class ConnectionRegistry {
	#clients = new Set();
	#byAccount = new Map();
	#byIp = new Map();

	constructor({ maxPerAccount = 1, maxPerIp = 0, onEvict = null } = {}) {
		this.maxPerAccount = normalizeConnectionLimit(maxPerAccount, 1);
		this.maxPerIp = normalizeConnectionLimit(maxPerIp, Infinity);
		this.onEvict = onEvict;
	}

	get size() {
		return this.#clients.size;
	}

	has(client) {
		return this.#clients.has(client);
	}

	clientsForAccount(accountId, gameName) {
		if (accountId === null || accountId === undefined) return [];
		if (gameName !== undefined) {
			const gameKey = gameName === null ? '' : String(gameName);
			return [...(this.#byAccount.get(scopedKey(gameKey, accountId)) || [])];
		}
		const target = String(accountId);
		return [...this.#clients].filter(
			(client) => client.accountId !== null && client.accountId !== undefined && String(client.accountId) === target
		);
	}

	clientsForIp(ip, gameName) {
		const target = String(ip ?? 'unknown');
		if (gameName !== undefined) {
			const gameKey = gameName === null ? '' : String(gameName);
			return [...(this.#byIp.get(scopedKey(gameKey, target)) || [])];
		}
		return [...this.#clients].filter((client) => String(client.ip ?? 'unknown') === target);
	}

	#get(map, key) {
		let set = map.get(key);
		if (!set) {
			set = new Set();
			map.set(key, set);
		}
		return set;
	}

	#removeFrom(map, key, client) {
		const set = map.get(key);
		if (!set) return;
		set.delete(client);
		if (set.size === 0) map.delete(key);
	}

	#remove(client) {
		if (!this.#clients.delete(client)) return false;
		const gameKey = gameKeyOf(client);
		if (client.accountId !== null && client.accountId !== undefined) {
			this.#removeFrom(this.#byAccount, scopedKey(gameKey, client.accountId), client);
		}
		this.#removeFrom(this.#byIp, scopedKey(gameKey, client.ip ?? 'unknown'), client);
		return true;
	}

	#evictOldest(set, reason, evicted) {
		const oldest = set.values().next().value;
		if (oldest === undefined) return;
		this.#remove(oldest);
		evicted.push(oldest);
		this.onEvict?.(oldest, reason);
	}

	/**
	 * Registers a freshly connected client and evicts the oldest connections
	 * beyond the per-game account/IP caps. Returns the evicted clients (already
	 * removed from the registry; dropping their sockets is onEvict's job).
	 */
	register(client) {
		if (this.#clients.has(client)) return [];
		this.#clients.add(client);
		const evicted = [];
		const gameKey = gameKeyOf(client);

		if (client.accountId !== null && client.accountId !== undefined) {
			const set = this.#get(this.#byAccount, scopedKey(gameKey, client.accountId));
			set.add(client);
			while (this.maxPerAccount !== Infinity && set.size > this.maxPerAccount) this.#evictOldest(set, 'account', evicted);
		}

		{
			const set = this.#get(this.#byIp, scopedKey(gameKey, client.ip ?? 'unknown'));
			set.add(client);
			while (this.maxPerIp !== Infinity && set.size > this.maxPerIp) this.#evictOldest(set, 'ip', evicted);
		}

		return evicted;
	}

	/** Forgets a client (its socket closed). False when it was not registered. */
	unregister(client) {
		return this.#remove(client);
	}
}

module.exports = { ConnectionRegistry, normalizeConnectionLimit };
