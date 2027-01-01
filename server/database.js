const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const {
    SlidingWindowRateLimiter,
    normalizeLimit,
    normalizeMaxSecondsPerRequest,
    DEFAULT_RATE_LIMITS,
} = require('./rate-limit');
const { DAILY_EXPLORATION_REWARD_LIMIT } = require('./daily-quests');
const { extractReplySnippet } = require('./chat-reply');

// AUTH_DB_PATH lets tests (and anybody else) use a database of their own
const DB_PATH = process.env.AUTH_DB_PATH
    ? path.resolve(process.env.AUTH_DB_PATH)
    : path.resolve(__dirname, '../../data/auth.db');
const DATA_DIR = path.dirname(DB_PATH);

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initializeSchema() {
    db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY,
            account_type TEXT NOT NULL CHECK (account_type IN ('guest', 'registered')),
            username TEXT UNIQUE,
            password_hash TEXT,
            guest_uuid TEXT UNIQUE,
            created_at INTEGER NOT NULL,
            last_activity_at INTEGER NOT NULL,
            expires_at INTEGER,
            role INTEGER NOT NULL DEFAULT 0 CHECK (role IN (0, 1, 2))
        );

        CREATE INDEX IF NOT EXISTS idx_accounts_guest_uuid ON accounts(guest_uuid);
        CREATE INDEX IF NOT EXISTS idx_accounts_username ON accounts(username);
        CREATE INDEX IF NOT EXISTS idx_accounts_expires_at ON accounts(expires_at);

        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            account_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
        CREATE INDEX IF NOT EXISTS idx_sessions_account_id ON sessions(account_id);

        CREATE TABLE IF NOT EXISTS account_data (
            account_id TEXT PRIMARY KEY,
            achievements TEXT DEFAULT '{}',
            items TEXT DEFAULT '{}',
            progress TEXT DEFAULT '{}',
            custom_data TEXT DEFAULT '{}',
            score INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS visited_locations (
            account_id TEXT NOT NULL,
            game_id TEXT NOT NULL,
            map_id INTEGER NOT NULL,
            first_visited_at INTEGER NOT NULL,
            PRIMARY KEY (account_id, game_id, map_id),
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS daily_quest_progress (
            account_id TEXT NOT NULL,
            day TEXT NOT NULL,
            game_id TEXT NOT NULL,
            exploration_count INTEGER NOT NULL DEFAULT 0,
            exploration_reward_count INTEGER NOT NULL DEFAULT 0,
            location_peak INTEGER NOT NULL DEFAULT 0,
            location_paid INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (account_id, day, game_id),
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS friendships (
            id INTEGER PRIMARY KEY,
            requester_id TEXT NOT NULL,
            addressee_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            FOREIGN KEY (requester_id) REFERENCES accounts(id) ON DELETE CASCADE,
            FOREIGN KEY (addressee_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_friendships_pair ON friendships(requester_id, addressee_id);
        CREATE INDEX IF NOT EXISTS idx_friendships_requester ON friendships(requester_id);
        CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id);

        CREATE TABLE IF NOT EXISTS muted_players (
            account_id TEXT NOT NULL,
            muted_account_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (account_id, muted_account_id),
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
            FOREIGN KEY (muted_account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_muted_players_account ON muted_players(account_id);

        CREATE TABLE IF NOT EXISTS captures (
            id INTEGER PRIMARY KEY,
            account_id TEXT NOT NULL,
            game_id TEXT NOT NULL,
            capture_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_captures_account_game_capture ON captures(account_id, game_id, capture_id);
        CREATE INDEX IF NOT EXISTS idx_captures_account_game ON captures(account_id, game_id);

        CREATE TABLE IF NOT EXISTS sprite_favorites (
            account_id TEXT NOT NULL,
            game_id TEXT NOT NULL,
            sheet TEXT NOT NULL,
            sprite_index INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (account_id, game_id, sheet, sprite_index),
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_sprite_favorites_account_game ON sprite_favorites(account_id, game_id);

        CREATE TABLE IF NOT EXISTS sprite_tool_data (
            account_id TEXT NOT NULL,
            game_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('frame-sets', 'sprite-overrides')),
            items TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (account_id, game_id, kind),
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        -- Sprite tools sent to the chat (see sprite-shares in auth-routes.js): a copy of the
        -- item as it was when it was sent, so whoever sees the message can add it to their own.
        -- Not tied to the account, so a message keeps working after a guest account is gone.
        CREATE TABLE IF NOT EXISTS sprite_shares (
            id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL,
            game_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            item TEXT NOT NULL,
            digest TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_sprite_shares_digest ON sprite_shares(account_id, game_id, digest);
        CREATE INDEX IF NOT EXISTS idx_sprite_shares_created ON sprite_shares(created_at);

        CREATE TABLE IF NOT EXISTS banned_users (
            id INTEGER PRIMARY KEY,
            account_id TEXT NOT NULL UNIQUE,
            reason TEXT,
            banned_by TEXT,
            banned_at INTEGER NOT NULL,
            expires_at INTEGER,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_banned_users_account_id ON banned_users(account_id);
        CREATE INDEX IF NOT EXISTS idx_banned_users_expires_at ON banned_users(expires_at);

        CREATE TABLE IF NOT EXISTS banned_ips (
            id INTEGER PRIMARY KEY,
            ip TEXT NOT NULL UNIQUE,
            reason TEXT,
            banned_by TEXT,
            banned_at INTEGER NOT NULL,
            expires_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_banned_ips_ip ON banned_ips(ip);
        CREATE INDEX IF NOT EXISTS idx_banned_ips_expires_at ON banned_ips(expires_at);

        CREATE TABLE IF NOT EXISTS global_chat_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            game_id TEXT NOT NULL,
            account_id TEXT,
            author TEXT NOT NULL,
            map_id INTEGER,
            message TEXT NOT NULL,
            reply_to_id INTEGER,
            created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_global_chat_game_id ON global_chat_messages(game_id, id DESC);

        CREATE TABLE IF NOT EXISTS player_count_history (
            id INTEGER PRIMARY KEY,
            recorded_at INTEGER NOT NULL,
            total_players INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_player_count_history_recorded_at ON player_count_history(recorded_at);

        CREATE TABLE IF NOT EXISTS game_sync_rules (
            game_id TEXT PRIMARY KEY,
            rules_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            updated_by TEXT
        );
    `);
}

function ensureGlobalChatReplyColumn() {
    const columns = db.prepare('PRAGMA table_info(global_chat_messages)').all();
    if (!columns.some((column) => column.name === 'reply_to_id')) {
        db.exec('ALTER TABLE global_chat_messages ADD COLUMN reply_to_id INTEGER');
    }
}

function ensureGuestNameColumn() {
    const columns = db.prepare('PRAGMA table_info(accounts)').all();
    if (!columns.some((column) => column.name === 'guest_name')) {
        db.exec('ALTER TABLE accounts ADD COLUMN guest_name TEXT');
    }
}

function ensurePlaytimeColumns() {
    const columns = db.prepare('PRAGMA table_info(account_data)').all();
    const names = columns.map((column) => column.name);
    if (!names.includes('playtime_total')) {
        db.exec('ALTER TABLE account_data ADD COLUMN playtime_total INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.includes('playtime_by_game')) {
        db.exec("ALTER TABLE account_data ADD COLUMN playtime_by_game TEXT NOT NULL DEFAULT '{}'");
    }
}

function ensureScoreColumn() {
    const columns = db.prepare('PRAGMA table_info(account_data)').all();
    if (!columns.some((column) => column.name === 'score')) {
        db.exec('ALTER TABLE account_data ADD COLUMN score INTEGER NOT NULL DEFAULT 0');
    }
}

function ensureDailyQuestGameColumn() {
    const columns = db.prepare('PRAGMA table_info(daily_quest_progress)').all();
    const names = columns.map((column) => column.name);
    if (!names.includes('game_id')) {
        const rewardCount = names.includes('exploration_reward_count')
            ? 'exploration_reward_count'
            : 'MIN(exploration_count, 3)';
        db.transaction(() => {
            db.exec('ALTER TABLE daily_quest_progress RENAME TO daily_quest_progress_legacy');
            db.exec(`
                CREATE TABLE daily_quest_progress (
                    account_id TEXT NOT NULL,
                    day TEXT NOT NULL,
                    game_id TEXT NOT NULL,
                    exploration_count INTEGER NOT NULL DEFAULT 0,
                    exploration_reward_count INTEGER NOT NULL DEFAULT 0,
                    location_peak INTEGER NOT NULL DEFAULT 0,
                    location_paid INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (account_id, day, game_id),
                    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
                )
            `);
            db.exec(`
                INSERT INTO daily_quest_progress (
                    account_id, day, game_id, exploration_count, exploration_reward_count,
                    location_peak, location_paid
                )
                SELECT account_id, day, '__legacy__', exploration_count, ${rewardCount},
                       location_peak, location_paid
                FROM daily_quest_progress_legacy
            `);
            db.exec('DROP TABLE daily_quest_progress_legacy');
        })();
    }
}

function ensureDailyExplorationRewardColumn() {
    const columns = db.prepare('PRAGMA table_info(daily_quest_progress)').all();
    if (!columns.some((column) => column.name === 'exploration_reward_count')) {
        db.exec('ALTER TABLE daily_quest_progress ADD COLUMN exploration_reward_count INTEGER NOT NULL DEFAULT 0');
        db.exec(`
            UPDATE daily_quest_progress
            SET exploration_reward_count = MIN(exploration_count, ${DAILY_EXPLORATION_REWARD_LIMIT})
        `);
    }
}

function ensureRoleColumn() {
    const columns = db.prepare('PRAGMA table_info(accounts)').all();
    if (!columns.some((column) => column.name === 'role')) {
        db.exec('ALTER TABLE accounts ADD COLUMN role INTEGER NOT NULL DEFAULT 0 CHECK (role IN (0, 1, 2))');
    }
}

function ensurePfpColumns() {
    const columns = db.prepare('PRAGMA table_info(accounts)').all();
    const names = columns.map((column) => column.name);
    if (!names.includes('pfp_file')) {
        db.exec('ALTER TABLE accounts ADD COLUMN pfp_file TEXT');
    }
    if (!names.includes('pfp_updated_at')) {
        db.exec('ALTER TABLE accounts ADD COLUMN pfp_updated_at INTEGER');
    }
}

// Databases from before account ids became text (integer ids) are no longer converted.
// Refuse them with a clear message instead of failing later in some query.
function assertCurrentAccountIds() {
    const idColumn = db.prepare('PRAGMA table_info(accounts)').all().find((column) => column.name === 'id');
    if (idColumn && idColumn.type !== 'TEXT') {
        throw new Error(
            `The database ${DB_PATH} was made by an old version of the server (integer account ids), ` +
            'which is no longer supported. Move or delete it to start with a new one.'
        );
    }
}

initializeSchema();
try { db.exec('ALTER TABLE accounts ADD COLUMN username_changed_at INTEGER'); } catch (e) {}
ensureGuestNameColumn();
ensureGlobalChatReplyColumn();
ensurePlaytimeColumns();
ensureScoreColumn();
ensureDailyQuestGameColumn();
ensureDailyExplorationRewardColumn();
ensureRoleColumn();
ensurePfpColumns();
assertCurrentAccountIds();

function generateAccountId() {
    const buffer = crypto.randomBytes(8);
    // Full unsigned 64-bit range. Stored as TEXT so no precision is lost and
    // values above 2^63-1 (which SQLite INTEGER cannot hold) are supported.
    let id = buffer.readBigUInt64LE(0);
    if (id === 0n) id = 1n;
    return id;
}

function accountIdExists(id) {
    const stmt = db.prepare('SELECT 1 FROM accounts WHERE id = ?');
    return !!stmt.get(id.toString());
}

function generateUniqueAccountId() {
    let id;
    do {
        id = generateAccountId();
    } while (accountIdExists(id));
    return id;
}

function generateGuestUuid() {
    return crypto.randomUUID();
}

function guestUuidExists(uuid) {
    const stmt = db.prepare('SELECT 1 FROM accounts WHERE guest_uuid = ?');
    return !!stmt.get(uuid);
}

function generateUniqueGuestUuid() {
    let uuid;
    do {
        uuid = generateGuestUuid();
    } while (guestUuidExists(uuid));
    return uuid;
}

function hashPassword(password) {
    return bcrypt.hashSync(password, 12);
}

function verifyPassword(password, hash) {
    return bcrypt.compareSync(password, hash);
}

function generateSessionToken() {
    return crypto.randomBytes(32).toString('hex');
}

const DEFAULT_GUEST_TTL_DAYS = 30;
const GUEST_TTL_MS = (process.env.GUEST_ACCOUNT_TTL_DAYS ? parseInt(process.env.GUEST_ACCOUNT_TTL_DAYS) : DEFAULT_GUEST_TTL_DAYS) * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function now() {
    return Date.now();
}

function createGuestAccount() {
    const accountId = generateUniqueAccountId();
    const guestUuid = generateUniqueGuestUuid();
    const timestamp = now();

    // Guest accounts are persistent (no expiry): they behave like normal
    // accounts, they are just created automatically and only need a name.
    const stmt = db.prepare(`
        INSERT INTO accounts (id, account_type, guest_uuid, created_at, last_activity_at, expires_at, role)
        VALUES (?, 'guest', ?, ?, ?, NULL, 0)
    `);
    stmt.run(accountId.toString(), guestUuid, timestamp, timestamp);

    const dataStmt = db.prepare('INSERT INTO account_data (account_id) VALUES (?)');
    dataStmt.run(accountId.toString());

    return {
        accountId: accountId.toString(),
        guestUuid
    };
}

function getGuestAccountByUuid(guestUuid) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE guest_uuid = ? AND account_type = ?');
    const account = stmt.get(guestUuid, 'guest');
    if (!account) return null;
    if (account.expires_at && account.expires_at < now()) {
        return { expired: true };
    }
    return account;
}

function loadGuestAccount(guestUuid) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE guest_uuid = ? AND account_type = ?');
    return stmt.get(guestUuid, 'guest');
}

function setGuestName(guestUuid, username) {
    const timestamp = now();
    const result = db.prepare(`
        UPDATE accounts SET guest_name = ?, last_activity_at = ?
        WHERE guest_uuid = ? AND account_type = ?
    `).run(username, timestamp, guestUuid, 'guest');

    if (result.changes === 0) {
        throw new Error('Guest account not found');
    }

    const account = loadGuestAccount(guestUuid);
    return { accountId: account.id.toString(), username };
}

function refreshGuestAccountExpiration(guestUuid) {
    const newExpiresAt = now() + GUEST_TTL_MS;
    const stmt = db.prepare('UPDATE accounts SET last_activity_at = ?, expires_at = ? WHERE guest_uuid = ? AND account_type = ?');
    stmt.run(now(), newExpiresAt, guestUuid, 'guest');
    return newExpiresAt;
}

function createSession(accountId) {
    const token = generateSessionToken();
    const timestamp = now();
    const expiresAt = timestamp + SESSION_TTL_MS;

    const stmt = db.prepare('INSERT INTO sessions (token, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)');
    stmt.run(token, accountId.toString(), timestamp, expiresAt);

    return { token, expiresAt };
}

function validateSession(token) {
    const stmt = db.prepare(`
        SELECT s.*, a.account_type, a.username, a.guest_name, a.guest_uuid, a.role
        FROM sessions s
        JOIN accounts a ON s.account_id = a.id
        WHERE s.token = ? AND s.expires_at > ?
    `);
    const session = stmt.get(token, now());
    if (!session) return null;
    return {
        accountId: session.account_id.toString(),
        accountType: session.account_type,
        username: session.username ?? session.guest_name,
        guestUuid: session.guest_uuid,
        role: session.role,
        expiresAt: session.expires_at
    };
}

function deleteSession(token) {
    const stmt = db.prepare('DELETE FROM sessions WHERE token = ?');
    stmt.run(token);
}

function deleteSessionsForAccount(accountId) {
    const stmt = db.prepare('DELETE FROM sessions WHERE account_id = ?');
    stmt.run(accountId.toString());
}

function changeUsername(accountId, newUsername, nowFn = Date.now) {
    const id = accountId.toString();
    const acc = getAccountById(id);
    if (!acc || acc.account_type !== 'registered') return { ok: false, error: 'Not allowed' };
    const oneWeek = 7*24*60*60*1000;
    if (acc.username_changed_at && (nowFn() - acc.username_changed_at) < oneWeek) {
        return { ok: false, error: 'Username can only be changed once per week' };
    }
    const existing = db.prepare('SELECT id FROM accounts WHERE username = ? AND id != ?').get(newUsername, id);
    if (existing) return { ok: false, error: 'Username already taken' };
    try {
        db.prepare('UPDATE accounts SET username = ?, username_changed_at = ? WHERE id = ?').run(newUsername, nowFn(), id);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: 'Failed to change username' };
    }
}

function getAccountById(accountId) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE id = ?');
    return stmt.get(accountId.toString());
}

function formatPfpUrl(accountId, pfpFile, pfpUpdatedAt) {
    if (!pfpFile) return null;
    const version = pfpUpdatedAt ? `?v=${pfpUpdatedAt}` : '';
    return `/api/users/${accountId}/pfp${version}`;
}

function getUsernameById(accountId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return null;
    }

    const query = `
        SELECT a.id, a.username, a.guest_name, a.account_type, a.role, a.pfp_file, a.pfp_updated_at,
               d.playtime_total, d.playtime_by_game, d.score
        FROM accounts a
        LEFT JOIN account_data d ON d.account_id = a.id
        WHERE a.id = ?
    `;
    const account = db.prepare(query).get(id);

    if (!account) return null;
    return {
        id: account.id.toString(),
        username: account.username ?? account.guest_name,
        accountType: account.account_type,
        role: account.role,
        playtimeTotal: Number(account.playtime_total) || 0,
        playtimeByGame: parsePlaytimeByGame(account.playtime_by_game),
        score: Number(account.score) || 0,
        visitedLocationsByGame: getVisitedLocationsByGame(id),
        pfpUrl: formatPfpUrl(account.id.toString(), account.pfp_file, account.pfp_updated_at)
    };
}

function parsePlaytimeByGame(value) {
    try {
        const parsed = JSON.parse(value || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
        return {};
    }
}

function searchUsersByName(name, limit = 25) {
    const query = name.trim().replace(/[\\%_]/g, '\\$&');
    if (!query) return [];
    return db.prepare(`
        SELECT id, username, guest_name, account_type, pfp_file, pfp_updated_at
        FROM accounts
        WHERE COALESCE(username, guest_name) IS NOT NULL
          AND COALESCE(username, guest_name) LIKE ? ESCAPE '\\'
        ORDER BY COALESCE(username, guest_name) COLLATE NOCASE, id
        LIMIT ?
    `).all(`%${query}%`, limit).map((account) => ({
        id: account.id.toString(),
        username: account.username ?? account.guest_name,
        accountType: account.account_type,
        pfpUrl: formatPfpUrl(account.id.toString(), account.pfp_file, account.pfp_updated_at)
    }));
}

function getAccountPfp(accountId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return null;
    }
    const row = db.prepare('SELECT pfp_file, pfp_updated_at FROM accounts WHERE id = ?').get(id);
    if (!row) return null;
    return {
        pfpFile: row.pfp_file || null,
        pfpUpdatedAt: row.pfp_updated_at || null,
        pfpUrl: formatPfpUrl(id, row.pfp_file, row.pfp_updated_at)
    };
}

function setAccountPfp(accountId, pfpFile, updatedAt = now()) {
    const id = accountId.toString();
    const transaction = db.transaction(() => {
        const existing = db.prepare('SELECT pfp_file FROM accounts WHERE id = ?').get(id);
        if (!existing) {
            return null;
        }
        db.prepare('UPDATE accounts SET pfp_file = ?, pfp_updated_at = ? WHERE id = ?')
            .run(pfpFile, updatedAt, id);
        return {
            previousFile: existing.pfp_file || null,
            pfpFile,
            pfpUpdatedAt: updatedAt,
            pfpUrl: formatPfpUrl(id, pfpFile, updatedAt)
        };
    });
    return transaction();
}

function clearAccountPfp(accountId) {
    const id = accountId.toString();
    const transaction = db.transaction(() => {
        const existing = db.prepare('SELECT pfp_file FROM accounts WHERE id = ?').get(id);
        if (!existing) {
            return null;
        }
        db.prepare('UPDATE accounts SET pfp_file = NULL, pfp_updated_at = NULL WHERE id = ?')
            .run(id);
        return {
            previousFile: existing.pfp_file || null
        };
    });
    return transaction();
}

function getAccountByUsername(username) {
    const stmt = db.prepare('SELECT * FROM accounts WHERE username = ? AND account_type = ?');
    return stmt.get(username, 'registered');
}

function registerGuestAccount(guestUuid, username, password) {
    const transaction = db.transaction((guestUuid, username, password) => {
        const account = db.prepare('SELECT * FROM accounts WHERE guest_uuid = ? AND account_type = ?').get(guestUuid, 'guest');
        if (!account) {
            throw new Error('Guest account not found');
        }
        if (account.expires_at && account.expires_at < now()) {
            throw new Error('Guest account has expired');
        }

        const existingUsername = db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username);
        if (existingUsername) {
            throw new Error('Username already taken');
        }

        const passwordHash = hashPassword(password);
        const timestamp = now();

        db.prepare('UPDATE accounts SET account_type = ?, username = ?, password_hash = ?, guest_uuid = NULL, guest_name = NULL, last_activity_at = ?, expires_at = NULL WHERE id = ?')
            .run('registered', username, passwordHash, timestamp, account.id);

        db.prepare('DELETE FROM sessions WHERE account_id = ?').run(account.id);

        return { accountId: account.id.toString(), username };
    });

    return transaction(guestUuid, username, password);
}

function createRegisteredAccount(username, password) {
    const accountId = generateUniqueAccountId();
    const passwordHash = hashPassword(password);
    const timestamp = now();

    const transaction = db.transaction(() => {
        const existingUsername = db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username);
        if (existingUsername) {
            throw new Error('Username already taken');
        }

        db.prepare(`
            INSERT INTO accounts (id, account_type, username, password_hash, created_at, last_activity_at, role)
            VALUES (?, 'registered', ?, ?, ?, ?, 0)
        `).run(accountId.toString(), username, passwordHash, timestamp, timestamp);

        db.prepare('INSERT INTO account_data (account_id) VALUES (?)').run(accountId.toString());
    });

    transaction();
    return { accountId: accountId.toString(), username };
}

function createAccountWithRole(username, password, role) {
    if (role !== 1 && role !== 2) {
        throw new Error('Invalid role. Use 1 for moderator, 2 for admin');
    }
    const accountId = generateUniqueAccountId();
    const passwordHash = hashPassword(password);
    const timestamp = now();

    const transaction = db.transaction(() => {
        const existingUsername = db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username);
        if (existingUsername) {
            throw new Error('Username already taken');
        }

        db.prepare(`
            INSERT INTO accounts (id, account_type, username, password_hash, created_at, last_activity_at, role)
            VALUES (?, 'registered', ?, ?, ?, ?, ?)
        `).run(accountId.toString(), username, passwordHash, timestamp, timestamp, role);

        db.prepare('INSERT INTO account_data (account_id) VALUES (?)').run(accountId.toString());
    });

    transaction();
    return { accountId: accountId.toString(), username };
}

function loginAccount(username, password) {
    const account = getAccountByUsername(username);
    if (!account) return null;
    if (!verifyPassword(password, account.password_hash)) return null;

    const timestamp = now();
    db.prepare('UPDATE accounts SET last_activity_at = ? WHERE id = ?').run(timestamp, account.id);

    return { accountId: account.id.toString(), username: account.username };
}

function getAccountData(accountId) {
    const stmt = db.prepare('SELECT * FROM account_data WHERE account_id = ?');
    const key = accountId.toString();
    let data = stmt.get(key);
    if (!data) {
        const insertStmt = db.prepare('INSERT INTO account_data (account_id) VALUES (?)');
        insertStmt.run(key);
        data = stmt.get(key);
    }
    return {
        achievements: JSON.parse(data.achievements || '{}'),
        items: JSON.parse(data.items || '{}'),
        progress: JSON.parse(data.progress || '{}'),
        customData: JSON.parse(data.custom_data || '{}'),
        score: Number(data.score) || 0,
        playtimeTotal: Number(data.playtime_total) || 0,
        playtimeByGame: JSON.parse(data.playtime_by_game || '{}')
    };
}

function getVisitedLocationsByGame(accountId) {
    const rows = db.prepare(`
        SELECT game_id, COUNT(*) AS count
        FROM visited_locations
        WHERE account_id = ?
        GROUP BY game_id
    `).all(accountId.toString());
    return Object.fromEntries(rows.map((row) => [row.game_id, Number(row.count) || 0]));
}

function recordVisitedLocation(accountId, gameId, mapId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || typeof gameId !== 'string' || !gameId ||
        !Number.isInteger(mapId) || mapId < 1 || mapId > 65535) {
        return false;
    }
    return db.prepare(`
        INSERT OR IGNORE INTO visited_locations (account_id, game_id, map_id, first_visited_at)
        VALUES (?, ?, ?, ?)
    `).run(id, gameId, mapId, now()).changes > 0;
}

function getDailyQuestProgress(accountId, day, gameId) {
    const id = accountId.toString();
    db.prepare(`
        INSERT OR IGNORE INTO daily_quest_progress (account_id, day, game_id)
        VALUES (?, ?, ?)
    `).run(id, day, gameId);
    const row = db.prepare(`
        SELECT exploration_count AS explorationCount, exploration_reward_count AS explorationRewardCount,
               location_peak AS locationPeak, location_paid AS locationPaid
        FROM daily_quest_progress
        WHERE account_id = ? AND day = ? AND game_id = ?
    `).get(id, day, gameId);
    return {
        explorationCount: Number(row.explorationCount) || 0,
        explorationRewardCount: Number(row.explorationRewardCount) || 0,
        locationPeak: Number(row.locationPeak) || 0,
        locationPaid: Boolean(row.locationPaid)
    };
}

function recordDailyExplorationVisit(accountId, day, gameId, targetIndex) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || typeof gameId !== 'string' || !gameId ||
        !Number.isSafeInteger(targetIndex) || targetIndex < 0) {
        return false;
    }
    return db.transaction(() => {
        db.prepare('INSERT OR IGNORE INTO account_data (account_id) VALUES (?)').run(id);
        db.prepare(`
            INSERT OR IGNORE INTO daily_quest_progress (account_id, day, game_id)
            VALUES (?, ?, ?)
        `).run(id, day, gameId);
        const progress = db.prepare(`
            SELECT exploration_count, exploration_reward_count
            FROM daily_quest_progress WHERE account_id = ? AND day = ? AND game_id = ?
        `).get(id, day, gameId);
        if (progress.exploration_count !== targetIndex) return false;
        const earnsReward = progress.exploration_reward_count < DAILY_EXPLORATION_REWARD_LIMIT;
        db.prepare(`
            UPDATE daily_quest_progress
            SET exploration_count = exploration_count + 1,
                exploration_reward_count = exploration_reward_count + ?
            WHERE account_id = ? AND day = ? AND game_id = ?
        `).run(earnsReward ? 1 : 0, id, day, gameId);
        if (earnsReward) {
            db.prepare('UPDATE account_data SET score = score + 1 WHERE account_id = ?').run(id);
        }
        return true;
    })();
}

function recordDailyLocationPeak(accountId, day, gameId, playerCount) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || typeof gameId !== 'string' || !gameId ||
        !Number.isInteger(playerCount) || playerCount < 1) return;
    db.prepare(`
        INSERT INTO daily_quest_progress (account_id, day, game_id, location_peak)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, day, game_id) DO UPDATE SET location_peak = MAX(location_peak, excluded.location_peak)
    `).run(id, day, gameId, playerCount);
}

function settleDailyQuestRewards(currentDay) {
    return db.transaction(() => {
        const unpaid = db.prepare(`
            SELECT account_id, day, location_peak
            FROM daily_quest_progress
            WHERE day < ? AND location_paid = 0
        `).all(currentDay);
        const addScore = db.prepare('UPDATE account_data SET score = score + ? WHERE account_id = ?');
        for (const row of unpaid) {
            if (row.location_peak > 0) {
                db.prepare('INSERT OR IGNORE INTO account_data (account_id) VALUES (?)').run(row.account_id);
                addScore.run(row.location_peak, row.account_id);
            }
        }
        db.prepare('UPDATE daily_quest_progress SET location_paid = 1 WHERE day < ? AND location_paid = 0')
            .run(currentDay);
        return unpaid.filter((row) => row.location_peak > 0).length;
    })();
}

// Playtime is reported by the client, so a forged report must not be able to credit
// more than a plausible amount: `seconds` is capped per request and how often an
// account may report is limited (both configurable under rules.rateLimit.playtime;
// the HTTP route passes its own limiter/limits, direct callers get the defaults here).
let defaultPlaytimeSettings = { maxSeconds: normalizeMaxSecondsPerRequest(undefined) };
let defaultPlaytimeLimiter = new SlidingWindowRateLimiter(
    normalizeLimit(null, DEFAULT_RATE_LIMITS.playtime)
);
try {
    const confPlaytime = require('../conf/conf').rules?.rateLimit?.playtime;
    if (confPlaytime) {
        defaultPlaytimeSettings.maxSeconds = normalizeMaxSecondsPerRequest(confPlaytime.maxSecondsPerRequest);
        const normalized = normalizeLimit(confPlaytime, DEFAULT_RATE_LIMITS.playtime);
        defaultPlaytimeLimiter = new SlidingWindowRateLimiter(normalized);
    }
} catch (_) {
    // No readable config: the defaults above apply.
}

function playtimeError(code, message, retryAfterMs) {
    const error = new Error(message);
    error.code = code;
    error.status = code === 'PLAYTIME_TOO_FREQUENT' ? 429 : 400;
    if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
    return error;
}

function addPlaytime(accountId, gameId, seconds, options = {}) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return getAccountData(id);
    }
    if (typeof gameId !== 'string' || !gameId) {
        throw playtimeError('PLAYTIME_INVALID', 'gameId required');
    }
    // Only numbers and numeric strings are playtime reports; booleans, arrays and
    // objects must not sneak through Number() conversion.
    if (typeof seconds !== 'number' && typeof seconds !== 'string') {
        throw playtimeError('PLAYTIME_INVALID', 'seconds must be a number');
    }
    const delta = Math.floor(Number(seconds));
    if (!Number.isFinite(delta) || delta <= 0) {
        throw playtimeError('PLAYTIME_INVALID', 'seconds must be a positive number');
    }
    const maxSeconds = options.maxSecondsPerRequest !== undefined
        ? normalizeMaxSecondsPerRequest(options.maxSecondsPerRequest)
        : defaultPlaytimeSettings.maxSeconds;
    if (delta > maxSeconds) {
        throw playtimeError('PLAYTIME_TOO_LARGE', `seconds must be at most ${maxSeconds} per request`);
    }
    const limiter = options.rateLimiter || defaultPlaytimeLimiter;
    const attempt = limiter.tryAcquire(id);
    if (!attempt.allowed) {
        throw playtimeError('PLAYTIME_TOO_FREQUENT', 'Too many playtime reports, try again later', attempt.retryAfterMs);
    }

    const transaction = db.transaction(() => {
        db.prepare('INSERT OR IGNORE INTO account_data (account_id) VALUES (?)').run(id);

        const row = db.prepare('SELECT playtime_total, playtime_by_game FROM account_data WHERE account_id = ?').get(id);
        let byGame = {};
        try {
            byGame = JSON.parse(row.playtime_by_game || '{}');
        } catch (_) {
            byGame = {};
        }
        byGame[gameId] = (Number(byGame[gameId]) || 0) + delta;

        db.prepare('UPDATE account_data SET playtime_total = ?, playtime_by_game = ? WHERE account_id = ?')
            .run((Number(row.playtime_total) || 0) + delta, JSON.stringify(byGame), id);
    });

    transaction();
    return getAccountData(id);
}

function setAccountData(accountId, key, value) {
    const allowedKeys = ['achievements', 'items', 'progress', 'customData'];
    if (!allowedKeys.includes(key)) throw new Error('Invalid data key');
    const dbKey = key === 'customData' ? 'custom_data' : key;
    const stmt = db.prepare(`UPDATE account_data SET ${dbKey} = ? WHERE account_id = ?`);
    stmt.run(JSON.stringify(value), accountId.toString());
}

function cleanupExpiredGuests() {
    const expiredAccounts = db.prepare('SELECT id FROM accounts WHERE account_type = ? AND expires_at IS NOT NULL AND expires_at < ?').all('guest', now());
    if (expiredAccounts.length === 0) return 0;

    const ids = expiredAccounts.map(a => a.id);
    const placeholders = ids.map(() => '?').join(',');
    
    const transaction = db.transaction((ids) => {
        db.prepare(`DELETE FROM account_data WHERE account_id IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM sessions WHERE account_id IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM accounts WHERE id IN (${placeholders})`).run(...ids);
    });
    transaction(ids);
    return ids.length;
}

function getGuestAccountTtlDays() {
    return process.env.GUEST_ACCOUNT_TTL_DAYS ? parseInt(process.env.GUEST_ACCOUNT_TTL_DAYS) : DEFAULT_GUEST_TTL_DAYS;
}

function getFriendships(accountId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return { accepted: [], outgoing: [], incoming: [] };
    }

    const rows = db.prepare(`
        SELECT requester_id, addressee_id, status
        FROM friendships
        WHERE requester_id = ? OR addressee_id = ?
    `).all(id, id);

    const accepted = [];
    const outgoing = [];
    const incoming = [];
    for (const row of rows) {
        const requester = row.requester_id;
        const addressee = row.addressee_id;
        if (row.status === 'accepted') {
            accepted.push(requester === id ? addressee : requester);
        } else if (requester === id) {
            outgoing.push(addressee);
        } else {
            incoming.push(requester);
        }
    }
    return { accepted, outgoing, incoming };
}

function areFriends(accountId, otherAccountId) {
    const account = accountId.toString();
    const other = otherAccountId.toString();
    if (!/^\d+$/.test(account) || !/^\d+$/.test(other) || account === other) {
        return false;
    }
    return !!db.prepare(`
        SELECT 1 FROM friendships
        WHERE status = 'accepted'
          AND ((requester_id = ? AND addressee_id = ?)
            OR (requester_id = ? AND addressee_id = ?))
    `).get(account, other, other, account);
}

function createFriendRequest(requesterId, addresseeId) {
    const requester = requesterId.toString();
    const addressee = addresseeId.toString();
    if (!/^\d+$/.test(requester) || !/^\d+$/.test(addressee)) {
        throw new Error('Invalid account id');
    }
    if (requester === addressee) {
        throw new Error('Cannot friend yourself');
    }
    if (!getAccountById(requester) || !getAccountById(addressee)) {
        throw new Error('Account not found');
    }

    const existing = db.prepare(`
        SELECT status FROM friendships
        WHERE (requester_id = ? AND addressee_id = ?)
           OR (requester_id = ? AND addressee_id = ?)
    `).get(requester, addressee, addressee, requester);

    if (existing) {
        throw new Error(existing.status === 'accepted' ? 'Already friends' : 'Request already exists');
    }

    const timestamp = now();
    db.prepare(`
        INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
        VALUES (?, ?, 'pending', ?, ?)
    `).run(requester, addressee, timestamp, timestamp);
}

function respondFriendRequest(accountId, requesterId, accept) {
    const account = accountId.toString();
    const requester = requesterId.toString();
    if (!/^\d+$/.test(account) || !/^\d+$/.test(requester)) {
        throw new Error('Invalid account id');
    }

    const request = db.prepare(`
        SELECT id FROM friendships
        WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'
    `).get(requester, account);

    if (!request) {
        throw new Error('Request not found');
    }

    if (accept) {
        db.prepare('UPDATE friendships SET status = ?, updated_at = ? WHERE id = ?')
            .run('accepted', now(), request.id);
    } else {
        db.prepare('DELETE FROM friendships WHERE id = ?').run(request.id);
    }
}

function removeFriendship(accountId, otherId) {
    const account = accountId.toString();
    const other = otherId.toString();
    if (!/^\d+$/.test(account) || !/^\d+$/.test(other)) {
        throw new Error('Invalid account id');
    }

    db.prepare(`
        DELETE FROM friendships
        WHERE (requester_id = ? AND addressee_id = ?)
           OR (requester_id = ? AND addressee_id = ?)
    `).run(account, other, other, account);
}

/**
 * Persist a capture (screenshot) reference for an account.
 *
 * Captures are keyed by account id, so they automatically follow a guest
 * account when it is converted into a registered one (the account id is kept
 * during registration). Duplicate saves are ignored.
 *
 * @param {string|number} accountId
 * @param {string} gameId
 * @param {string} captureId - 14-character capture identifier (no extension)
 * @returns {{captureId: string, gameId: string, createdAt: number}}
 */
function saveCapture(accountId, gameId, captureId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        throw new Error('Invalid user id arguments');
    }
    if(!gameId) 
    {
        throw new Error('Invalid game id');    
    }
    if(!captureId) 
    {
        throw new Error('Invalid capture id');    
    }

    const timestamp = now();
    db.prepare(`
        INSERT OR IGNORE INTO captures (account_id, game_id, capture_id, created_at)
        VALUES (?, ?, ?, ?)
    `).run(id, String(gameId), String(captureId), timestamp);

    return { captureId: String(captureId), gameId: String(gameId), createdAt: timestamp };
}

/**
 * List the captures saved for an account within a specific game, newest first.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @returns {Array<{captureId: string, gameId: string, createdAt: number}>}
 */
function getCaptures(accountId, gameId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId) {
        return [];
    }

    const rows = db.prepare(`
        SELECT capture_id, game_id, created_at
        FROM captures
        WHERE account_id = ? AND game_id = ?
        ORDER BY created_at DESC, id DESC
    `).all(id, String(gameId));

    return rows.map((row) => ({
        captureId: row.capture_id,
        gameId: row.game_id,
        createdAt: Number(row.created_at)
    }));
}

/**
 * Remove a saved capture reference from an account.
 *
 * Only the account that saved the capture can remove it. The underlying
 * binary file is kept so existing chat references keep rendering.
 *
 * @param {string|number|bigint} accountId
 * @param {string} captureId - 14-character capture identifier (no extension)
 * @param {string} gameId
 * @returns {boolean} true when a capture was removed
 */
function deleteCapture(accountId, captureId, gameId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !captureId || !gameId) {
        return false;
    }

    const result = db.prepare(`
        DELETE FROM captures
        WHERE account_id = ? AND capture_id = ? AND game_id = ?
    `).run(id, String(captureId), String(gameId));

    return result.changes > 0;
}

/**
 * List the favorite sprites saved for an account within a specific game.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @returns {Array<{sheet: string, spriteIndex: number}>}
 */
function getSpriteFavorites(accountId, gameId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId) {
        return [];
    }

    const rows = db.prepare(`
        SELECT sheet, sprite_index
        FROM sprite_favorites
        WHERE account_id = ? AND game_id = ?
        ORDER BY created_at DESC
    `).all(id, String(gameId));

    return rows.map((row) => ({
        sheet: row.sheet,
        spriteIndex: row.sprite_index
    }));
}

/**
 * Save a favorite sprite for an account within a specific game.
 *
 * Duplicate saves are ignored. Sprite index must be 0-7.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @param {string} sheet - Sprite sheet name (no extension)
 * @param {number} spriteIndex - Character index (0-7)
 */
function addSpriteFavorite(accountId, gameId, sheet, spriteIndex) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId || !sheet) {
        throw new Error('Invalid favorite arguments');
    }
    const index = Number(spriteIndex);
    if (!Number.isInteger(index) || index < 0 || index > 7) {
        throw new Error('Invalid sprite index');
    }

    db.prepare(`
        INSERT OR IGNORE INTO sprite_favorites (account_id, game_id, sheet, sprite_index, created_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(id, String(gameId), String(sheet), index, now());
}

/**
 * Remove a saved favorite sprite from an account.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @param {string} sheet - Sprite sheet name (no extension)
 * @param {number} spriteIndex - Character index (0-7)
 * @returns {boolean} true when a favorite was removed
 */
function removeSpriteFavorite(accountId, gameId, sheet, spriteIndex) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId || !sheet) {
        return false;
    }
    const index = Number(spriteIndex);

    const result = db.prepare(`
        DELETE FROM sprite_favorites
        WHERE account_id = ? AND game_id = ? AND sheet = ? AND sprite_index = ?
    `).run(id, String(gameId), String(sheet), index);

    return result.changes > 0;
}

/**
 * The sprite tools an account saved within a game (favorite custom frame sets, sprite
 * overrides): one stored list per kind.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @returns {Object<string, {items: object[], updatedAt: number}>} only the kinds that were saved
 */
function getSpriteToolData(accountId, gameId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId) {
        return {};
    }

    const rows = db.prepare(`
        SELECT kind, items, updated_at
        FROM sprite_tool_data
        WHERE account_id = ? AND game_id = ?
    `).all(id, String(gameId));

    const saved = {};
    for (const row of rows) {
        try {
            saved[row.kind] = { items: JSON.parse(row.items), updatedAt: row.updated_at };
        } catch {
            // A broken row counts as none: the page still has its own copy
        }
    }
    return saved;
}

/**
 * Replaces the saved list of one kind. The items must have been through
 * sprite-data-validator.js.
 *
 * A player can have the game open on several devices. `baseVersion` is the version of the
 * list the caller worked from (0 when there was none). If the stored list is a newer one,
 * another device saved it in the meantime: nothing is written and the stored list comes
 * back, so the caller can join its changes to it. Without `baseVersion` the list is replaced.
 *
 * @param {string|number|bigint} accountId
 * @param {string} gameId
 * @param {string} kind - 'frame-sets' or 'sprite-overrides'
 * @param {object[]} items
 * @param {number|null} [baseVersion]
 * @returns {{updatedAt: number} | {conflict: {items: object[], updatedAt: number}}} the version
 *   of the saved list (always newer than the one it replaced), or the stored list that was in the way
 */
function setSpriteToolData(accountId, gameId, kind, items, baseVersion = null) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id) || !gameId) {
        throw new Error('Invalid sprite data arguments');
    }

    const save = db.transaction(() => {
        const previous = db.prepare(`
            SELECT items, updated_at FROM sprite_tool_data
            WHERE account_id = ? AND game_id = ? AND kind = ?
        `).get(id, String(gameId), String(kind));

        if (baseVersion !== null && (previous?.updated_at ?? 0) !== baseVersion) {
            let stored = [];
            try {
                stored = JSON.parse(previous.items);
            } catch {
                // A broken row counts as an empty list
            }
            return { conflict: { items: stored, updatedAt: previous?.updated_at ?? 0 } };
        }

        const updatedAt = Math.max(now(), (previous?.updated_at ?? 0) + 1);
        db.prepare(`
            INSERT INTO sprite_tool_data (account_id, game_id, kind, items, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (account_id, game_id, kind)
            DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at
        `).run(id, String(gameId), String(kind), JSON.stringify(items), updatedAt);
        return { updatedAt };
    });
    return save();
}

function getGameSyncRules(gameId) {
    const row = db.prepare(`
        SELECT rules_json, updated_at FROM game_sync_rules WHERE game_id = ?
    `).get(String(gameId));
    if (!row) {
        return null;
    }
    return {
        rules: JSON.parse(row.rules_json),
        updatedAt: row.updated_at,
    };
}

function setGameSyncRules(gameId, rules, updatedBy) {
    const key = String(gameId);
    const updatedAt = db.transaction(() => {
        const previous = db.prepare(
            'SELECT updated_at FROM game_sync_rules WHERE game_id = ?'
        ).get(key);
        const nextUpdatedAt = Math.max(now(), (previous?.updated_at ?? 0) + 1);
        db.prepare(`
            INSERT INTO game_sync_rules (game_id, rules_json, updated_at, updated_by)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (game_id)
            DO UPDATE SET
                rules_json = excluded.rules_json,
                updated_at = excluded.updated_at,
                updated_by = excluded.updated_by
        `).run(key, JSON.stringify(rules), nextUpdatedAt, String(updatedBy));
        return nextUpdatedAt;
    })();
    return { rules, updatedAt };
}

const SPRITE_SHARE_ID_LENGTH = 14;
const SPRITE_SHARE_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// Chat messages are not kept, so a shared item is not needed for long after it was sent
const SPRITE_SHARE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function createSpriteShareId() {
    let id = '';
    while (id.length < SPRITE_SHARE_ID_LENGTH) {
        for (const byte of crypto.randomBytes(SPRITE_SHARE_ID_LENGTH * 2)) {
            // 248 = 4 * 62: the bytes above it are skipped so that no character is more likely than another
            if (byte < 248 && id.length < SPRITE_SHARE_ID_LENGTH) {
                id += SPRITE_SHARE_ID_ALPHABET[byte % SPRITE_SHARE_ID_ALPHABET.length];
            }
        }
    }
    return id;
}

/**
 * Keeps a copy of a sprite tool that a player sends to the chat and gives it an id. The item
 * must have been through sprite-data-validator.js (validateSpriteShare). Sending the same item
 * again gives the same id.
 *
 * @returns {{id: string}}
 */
function createSpriteShare(accountId, gameId, kind, item) {
    const account = accountId.toString();
    if (!/^\d+$/.test(account) || !gameId || !kind) {
        throw new Error('Invalid sprite share arguments');
    }
    const json = JSON.stringify(item);
    const digest = crypto.createHash('sha256').update(`${kind}\n${json}`).digest('hex');
    const create = db.transaction(() => {
        const time = now();
        db.prepare('DELETE FROM sprite_shares WHERE created_at < ?').run(time - SPRITE_SHARE_TTL_MS);
        const existing = db.prepare(`
            SELECT id FROM sprite_shares WHERE account_id = ? AND game_id = ? AND digest = ?
        `).get(account, String(gameId), digest);
        if (existing) {
            // Sent again: it lasts from now
            db.prepare('UPDATE sprite_shares SET created_at = ? WHERE id = ?').run(time, existing.id);
            return { id: existing.id };
        }
        let id = createSpriteShareId();
        while (db.prepare('SELECT 1 FROM sprite_shares WHERE id = ?').get(id)) {
            id = createSpriteShareId();
        }
        db.prepare(`
            INSERT INTO sprite_shares (id, account_id, game_id, kind, item, digest, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, account, String(gameId), String(kind), json, digest, time);
        return { id };
    });
    return create();
}

/** A shared sprite tool by its id: {id, gameId, kind, item, createdAt}, or null. */
function getSpriteShare(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9]{14}$/.test(id)) return null;
    const row = db.prepare(`
        SELECT id, game_id, kind, item, created_at FROM sprite_shares WHERE id = ? AND created_at >= ?
    `).get(id, now() - SPRITE_SHARE_TTL_MS);
    if (!row) return null;
    try {
        return { id: row.id, gameId: row.game_id, kind: row.kind, item: JSON.parse(row.item), createdAt: row.created_at };
    } catch {
        return null;
    }
}

function isAccountBanned(accountId) {
    const id = accountId.toString();
    const row = db.prepare('SELECT expires_at FROM banned_users WHERE account_id = ?').get(id);
    if (!row) return false;
    if (row.expires_at && row.expires_at < now()) return false;
    return true;
}

function isIpBanned(ip) {
    if (!ip) return false;
    const row = db.prepare('SELECT expires_at FROM banned_ips WHERE ip = ?').get(ip);
    if (!row) return false;
    if (row.expires_at && row.expires_at < now()) return false;
    return true;
}

function banAccount(accountId, reason, bannedBy, expiresAt) {
    const id = accountId.toString();
    if (!getAccountById(id)) {
        throw new Error('Account not found');
    }
    const timestamp = now();
    db.prepare(`
        INSERT INTO banned_users (account_id, reason, banned_by, banned_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
            reason = excluded.reason,
            banned_by = excluded.banned_by,
            banned_at = excluded.banned_at,
            expires_at = excluded.expires_at
    `).run(id, reason ?? null, bannedBy ?? null, timestamp, expiresAt ?? null);
    return { accountId: id, reason, bannedAt: timestamp, expiresAt };
}

function unbanAccount(accountId) {
    const id = accountId.toString();
    const result = db.prepare('DELETE FROM banned_users WHERE account_id = ?').run(id);
    return result.changes > 0;
}

function banIp(ip, reason, bannedBy, expiresAt) {
    if (!ip) throw new Error('IP required');
    const timestamp = now();
    db.prepare(`
        INSERT INTO banned_ips (ip, reason, banned_by, banned_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(ip) DO UPDATE SET
            reason = excluded.reason,
            banned_by = excluded.banned_by,
            banned_at = excluded.banned_at,
            expires_at = excluded.expires_at
    `).run(ip, reason ?? null, bannedBy ?? null, timestamp, expiresAt ?? null);
    return { ip, reason, bannedAt: timestamp, expiresAt };
}

function unbanIp(ip) {
    if (!ip) return false;
    const result = db.prepare('DELETE FROM banned_ips WHERE ip = ?').run(ip);
    return result.changes > 0;
}

function listBannedAccounts() {
    const rows = db.prepare(`
        SELECT bu.account_id, a.username, a.account_type, bu.reason, bu.banned_by, bu.banned_at, bu.expires_at
        FROM banned_users bu
        LEFT JOIN accounts a ON a.id = bu.account_id
        ORDER BY bu.banned_at DESC
    `).all();
    return rows.map((row) => ({
        accountId: row.account_id.toString(),
        username: row.username ?? null,
        accountType: row.account_type ?? null,
        reason: row.reason,
        bannedBy: row.banned_by,
        bannedAt: row.banned_at,
        expiresAt: row.expires_at
    }));
}

function listBannedIps() {
    const rows = db.prepare('SELECT ip, reason, banned_by, banned_at, expires_at FROM banned_ips ORDER BY banned_at DESC').all();
    return rows.map((row) => ({
        ip: row.ip,
        reason: row.reason,
        bannedBy: row.banned_by,
        bannedAt: row.banned_at,
        expiresAt: row.expires_at
    }));
}

function getMutedPlayers(accountId) {
    const id = accountId.toString();
    if (!/^\d+$/.test(id)) {
        return [];
    }
    return db.prepare(`
        SELECT mp.muted_account_id AS id, a.username AS name, a.account_type AS accountType, mp.created_at AS mutedAt
        FROM muted_players mp
        JOIN accounts a ON a.id = mp.muted_account_id
        WHERE mp.account_id = ?
        ORDER BY mp.created_at DESC
    `).all(id);
}

function mutePlayer(accountId, targetAccountId) {
    const account = accountId.toString();
    const target = targetAccountId.toString();
    if (!/^\d+$/.test(account) || !/^\d+$/.test(target)) {
        throw new Error('Invalid account id');
    }
    if (account === target) {
        throw new Error('Cannot mute yourself');
    }
    if (!getAccountById(account) || !getAccountById(target)) {
        throw new Error('Account not found');
    }
    db.prepare(`
        INSERT OR IGNORE INTO muted_players (account_id, muted_account_id, created_at)
        VALUES (?, ?, ?)
    `).run(account, target, now());
}

function unmutePlayer(accountId, targetAccountId) {
    const account = accountId.toString();
    const target = targetAccountId.toString();
    if (!/^\d+$/.test(account) || !/^\d+$/.test(target)) {
        throw new Error('Invalid account id');
    }
    const result = db.prepare(`
        DELETE FROM muted_players
        WHERE account_id = ? AND muted_account_id = ?
    `).run(account, target);
    return result.changes > 0;
}

const PLAYER_COUNT_HISTORY_PERIODS = {
    '2h': { durationMs: 2 * 60 * 60 * 1000, bucketMs: 60 * 1000, slotsPerCycle: null },
    '24h': { durationMs: 24 * 60 * 60 * 1000, bucketMs: 15 * 60 * 1000, slotsPerCycle: 96 },
    '1w': { durationMs: 7 * 24 * 60 * 60 * 1000, bucketMs: 2 * 60 * 60 * 1000, slotsPerCycle: 84 },
};

const PLAYER_COUNT_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function recordPlayerCountSample(totalPlayers, recordedAt = now()) {
    const count = Number.isFinite(totalPlayers) ? Math.max(0, Math.round(totalPlayers)) : 0;
    db.prepare(`
        INSERT INTO player_count_history (recorded_at, total_players)
        VALUES (?, ?)
    `).run(recordedAt, count);
}

function prunePlayerCountHistory(maxAgeMs = PLAYER_COUNT_HISTORY_RETENTION_MS, currentTime = now()) {
    const cutoff = currentTime - maxAgeMs;
    return db.prepare('DELETE FROM player_count_history WHERE recorded_at < ?').run(cutoff).changes;
}

function getPlayerCountHistory(period = '24h', currentTime = now()) {
    const spec = PLAYER_COUNT_HISTORY_PERIODS[period];
    if (!spec) {
        return null;
    }

    const since = currentTime - spec.durationMs;
    const rows = db.prepare(`
        SELECT
            CAST(recorded_at / ? AS INTEGER) AS bucket_index,
            AVG(total_players) AS avg_count
        FROM player_count_history
        WHERE recorded_at >= ? AND recorded_at <= ?
        GROUP BY CAST(recorded_at / ? AS INTEGER)
        ORDER BY bucket_index ASC
    `).all(spec.bucketMs, since, currentTime, spec.bucketMs);

    if (rows.length === 0) {
        return {
            period,
            bucketMs: spec.bucketMs,
            average: null,
            points: [],
        };
    }

    let slotAverages = null;
    if (spec.slotsPerCycle) {
        const slotRows = db.prepare(`
            SELECT
                (CAST(recorded_at / ? AS INTEGER) % ?) AS slot,
                AVG(total_players) AS slot_avg
            FROM player_count_history
            WHERE recorded_at <= ?
            GROUP BY slot
        `).all(spec.bucketMs, spec.slotsPerCycle, currentTime);

        slotAverages = new Map(
            slotRows.map((row) => [row.slot, Math.round(row.slot_avg * 100) / 100])
        );
    }

    let avgSum = 0;
    const points = rows.map((row) => {
        const count = Math.round(row.avg_count * 100) / 100;
        const point = {
            t: row.bucket_index * spec.bucketMs,
            count,
        };
        if (slotAverages) {
            const slot = row.bucket_index % spec.slotsPerCycle;
            const avg = slotAverages.get(slot) ?? count;
            point.avg = avg;
            avgSum += avg;
        }
        return point;
    });

    const average = slotAverages
        ? Math.round((avgSum / points.length) * 100) / 100
        : null;

    return {
        period,
        bucketMs: spec.bucketMs,
        average,
        points,
    };
}

function getGlobalChatMessageById(gameId, messageId) {
    if (!gameId || typeof gameId !== 'string') {
        return null;
    }
    const idNum = Number(messageId);
    if (!Number.isInteger(idNum) || idNum <= 0) {
        return null;
    }
    const row = db.prepare(`
        SELECT id, game_id, account_id, author, map_id, message, reply_to_id, created_at
        FROM global_chat_messages
        WHERE game_id = ? AND id = ?
    `).get(gameId, idNum);
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        gameId: row.game_id,
        authorId: row.account_id || null,
        author: row.author,
        mapId: row.map_id,
        message: row.message,
        replyToId: row.reply_to_id ?? null,
        createdAt: row.created_at
    };
}

/**
 * Persist a global chat message for a game.
 *
 * @param {object} entry
 * @param {string} entry.gameId
 * @param {string|null} [entry.accountId]
 * @param {string} entry.author
 * @param {number|null} [entry.mapId]
 * @param {string} entry.message
 * @param {number|null} [entry.replyToId]
 * @param {number} [entry.createdAt]
 * @returns {{ id: number, gameId: string, authorId: string|null, author: string, mapId: number|null, message: string, replyToId: number|null, createdAt: number }}
 */
function saveGlobalChatMessage({ gameId, accountId = null, author, mapId = null, message, replyToId = null, createdAt = now() }) {
    if (!gameId || typeof gameId !== 'string') {
        throw new Error('Invalid gameId');
    }
    if (typeof message !== 'string' || message.length === 0) {
        throw new Error('Invalid message');
    }
    const cleanAccountId = accountId != null && String(accountId).trim() !== '' && String(accountId).trim() !== '0'
        ? String(accountId).trim()
        : null;
    const cleanAuthor = typeof author === 'string' && author.trim() !== '' ? author : 'Unknown';
    const cleanMapId = Number.isInteger(mapId) ? mapId : (Number.isFinite(Number(mapId)) ? Math.trunc(Number(mapId)) : null);
    const cleanReplyToId = Number.isInteger(replyToId) && replyToId > 0 ? replyToId : null;
    const timestamp = Number.isFinite(createdAt) ? Math.trunc(createdAt) : now();

    const info = db.prepare(`
        INSERT INTO global_chat_messages (game_id, account_id, author, map_id, message, reply_to_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(gameId, cleanAccountId, cleanAuthor, cleanMapId, message, cleanReplyToId, timestamp);

    return {
        id: Number(info.lastInsertRowid),
        gameId,
        authorId: cleanAccountId,
        author: cleanAuthor,
        mapId: cleanMapId,
        message,
        replyToId: cleanReplyToId,
        createdAt: timestamp
    };
}

/**
 * Fetch paginated global chat history for a game in chronological order (oldest first).
 *
 * @param {string} gameId
 * @param {object} [options]
 * @param {number|null} [options.beforeId] - Return messages with id < beforeId
 * @param {number|null} [options.aroundId] - Return a window centered around aroundId
 * @param {number} [options.limit=50] - Max messages to return (1..100)
 * @returns {{ messages: Array<object>, hasMore: boolean }}
 */
function getGlobalChatMessages(gameId, { beforeId = null, aroundId = null, limit = 50 } = {}) {
    if (!gameId || typeof gameId !== 'string') {
        return { messages: [], hasMore: false };
    }
    const clampedLimit = Math.max(1, Math.min(100, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 50));
    const hasBefore = beforeId !== null && beforeId !== undefined && Number.isFinite(Number(beforeId)) && Number(beforeId) > 0;
    const hasAround = !hasBefore && aroundId !== null && aroundId !== undefined && Number.isFinite(Number(aroundId)) && Number(aroundId) > 0;

    let pageRows;
    let hasMore;

    if (hasAround) {
        const targetId = Math.trunc(Number(aroundId));
        const olderHalf = Math.max(1, Math.ceil(clampedLimit / 2));
        const newerHalf = Math.max(0, clampedLimit - olderHalf);

        const olderRows = db.prepare(`
            SELECT m.id, m.game_id, m.account_id, m.author, m.map_id, m.message, m.reply_to_id, m.created_at,
                   r.author AS reply_author, r.message AS reply_message
            FROM global_chat_messages m
            LEFT JOIN global_chat_messages r ON r.id = m.reply_to_id AND r.game_id = m.game_id
            WHERE m.game_id = ? AND m.id <= ?
            ORDER BY m.id DESC
            LIMIT ?
        `).all(gameId, targetId, olderHalf + 1);

        hasMore = olderRows.length > olderHalf;
        const olderPage = (hasMore ? olderRows.slice(0, olderHalf) : olderRows).reverse();

        const newerRows = newerHalf > 0
            ? db.prepare(`
                SELECT m.id, m.game_id, m.account_id, m.author, m.map_id, m.message, m.reply_to_id, m.created_at,
                       r.author AS reply_author, r.message AS reply_message
                FROM global_chat_messages m
                LEFT JOIN global_chat_messages r ON r.id = m.reply_to_id AND r.game_id = m.game_id
                WHERE m.game_id = ? AND m.id > ?
                ORDER BY m.id ASC
                LIMIT ?
            `).all(gameId, targetId, newerHalf)
            : [];

        pageRows = olderPage.concat(newerRows);
    } else {
        const rows = hasBefore
            ? db.prepare(`
                SELECT m.id, m.game_id, m.account_id, m.author, m.map_id, m.message, m.reply_to_id, m.created_at,
                       r.author AS reply_author, r.message AS reply_message
                FROM global_chat_messages m
                LEFT JOIN global_chat_messages r ON r.id = m.reply_to_id AND r.game_id = m.game_id
                WHERE m.game_id = ? AND m.id < ?
                ORDER BY m.id DESC
                LIMIT ?
            `).all(gameId, Math.trunc(Number(beforeId)), clampedLimit + 1)
            : db.prepare(`
                SELECT m.id, m.game_id, m.account_id, m.author, m.map_id, m.message, m.reply_to_id, m.created_at,
                       r.author AS reply_author, r.message AS reply_message
                FROM global_chat_messages m
                LEFT JOIN global_chat_messages r ON r.id = m.reply_to_id AND r.game_id = m.game_id
                WHERE m.game_id = ?
                ORDER BY m.id DESC
                LIMIT ?
            `).all(gameId, clampedLimit + 1);

        hasMore = rows.length > clampedLimit;
        pageRows = hasMore ? rows.slice(0, clampedLimit) : rows;
        pageRows.reverse();
    }

    return {
        messages: pageRows.map((row) => ({
            id: row.id,
            gameId: row.game_id,
            authorId: row.account_id || null,
            author: row.author,
            mapId: row.map_id,
            message: row.message,
            replyTo: row.reply_to_id != null ? {
                id: row.reply_to_id,
                author: row.reply_author || 'Unknown',
                snippet: extractReplySnippet(row.reply_message || ''),
            } : null,
            createdAt: row.created_at
        })),
        hasMore
    };
}

module.exports = {
    db,
    createGuestAccount,
    getGuestAccountByUuid,
    loadGuestAccount,
    setGuestName,
    refreshGuestAccountExpiration,
    createSession,
    validateSession,
    deleteSession,
    deleteSessionsForAccount,
    getAccountById,
    changeUsername,
    getUsernameById,
    searchUsersByName,
    getAccountPfp,
    setAccountPfp,
    clearAccountPfp,
    formatPfpUrl,
    getAccountByUsername,
    registerGuestAccount,
    createRegisteredAccount,
    createAccountWithRole,
    loginAccount,
    getAccountData,
    setAccountData,
    addPlaytime,
    getVisitedLocationsByGame,
    recordVisitedLocation,
    getDailyQuestProgress,
    recordDailyExplorationVisit,
    recordDailyLocationPeak,
    settleDailyQuestRewards,
    cleanupExpiredGuests,
    getGuestAccountTtlDays,
    getFriendships,
    areFriends,
    createFriendRequest,
    respondFriendRequest,
    removeFriendship,
    getMutedPlayers,
    mutePlayer,
    unmutePlayer,
    saveCapture,
    getCaptures,
    deleteCapture,
    getSpriteFavorites,
    addSpriteFavorite,
    removeSpriteFavorite,
    getSpriteToolData,
    setSpriteToolData,
    getGameSyncRules,
    setGameSyncRules,
    createSpriteShare,
    getSpriteShare,
    isAccountBanned,
    isIpBanned,
    banAccount,
    unbanAccount,
    banIp,
    unbanIp,
    listBannedAccounts,
    listBannedIps,
    PLAYER_COUNT_HISTORY_PERIODS,
    recordPlayerCountSample,
    prunePlayerCountHistory,
    getPlayerCountHistory,
    getGlobalChatMessageById,
    saveGlobalChatMessage,
    getGlobalChatMessages,
    now,
    GUEST_TTL_MS,
    SESSION_TTL_MS
};