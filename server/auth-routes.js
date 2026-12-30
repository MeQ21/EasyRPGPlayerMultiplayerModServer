const express = require('express');
const { 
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
    getAccountPfp,
    searchUsersByName,
    registerGuestAccount,
    createRegisteredAccount,
    loginAccount,
    getAccountData,
    addPlaytime,
    cleanupExpiredGuests,
    getGuestAccountTtlDays,
    getSpriteFavorites,
    createSpriteShare,
    getSpriteShare,
    addSpriteFavorite,
    removeSpriteFavorite,
    getSpriteToolData,
    setSpriteToolData
} = require('./database');
const { KINDS, isGameId, validateSpriteData, validateSpriteShare } = require('./sprite-data-validator');
const config = require('../conf/conf');
const {
    createRateLimiter,
    rateLimitMiddleware,
    normalizeMaxSecondsPerRequest,
    DEFAULT_RATE_LIMITS,
} = require('./rate-limit');

const COOKIE_OPTIONS = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000
};

function setAuthCookie(res, token) {
    res.cookie('auth_token', token, COOKIE_OPTIONS);
}

function clearAuthCookie(res) {
    res.clearCookie('auth_token', COOKIE_OPTIONS);
}

function getTokenFromRequest(req) {
    return req.cookies?.auth_token || req.headers.authorization?.replace('Bearer ', '');
}

function requireAuth(req, res, next) {
    const token = getTokenFromRequest(req);
    if (!token) {
        return res.status(401).json({ error: 'Authentication required' });
    }
    const session = validateSession(token);
    if (!session) {
        clearAuthCookie(res);
        return res.status(401).json({ error: 'Invalid or expired session' });
    }
    req.auth = session;
    next();
}

function optionalAuth(req, res, next) {
    const token = getTokenFromRequest(req);
    if (token) {
        const session = validateSession(token);
        if (session) {
            req.auth = session;
        }
    }
    next();
}

// Builds the auth router with its own rate limiters. Limits come from
// rules.rateLimit in conf (see conf/default.json); passing options.rateLimit
// replaces that section, and options.now replaces the clock (for tests).
// Login attempts are counted per IP and per username, but only failed ones:
// a successful login clears the username counter, so a typo does not lock
// anyone out. Register and guest creation count every attempt per IP.
function createAuthRouter(options = {}) {
    const now = options.now ?? Date.now;
    const rateLimitConfig = options.rateLimit ?? config.rules?.rateLimit ?? {};
    const limiters = {
        loginIp: createRateLimiter(rateLimitConfig.login?.ip, DEFAULT_RATE_LIMITS.loginIp, now),
        loginAccount: createRateLimiter(rateLimitConfig.login?.account, DEFAULT_RATE_LIMITS.loginAccount, now),
        register: createRateLimiter(rateLimitConfig.register, DEFAULT_RATE_LIMITS.register, now),
        guest: createRateLimiter(rateLimitConfig.guest, DEFAULT_RATE_LIMITS.guest, now),
        playtime: createRateLimiter(rateLimitConfig.playtime, DEFAULT_RATE_LIMITS.playtime, now),
        spriteShare: createRateLimiter(rateLimitConfig.spriteShare, DEFAULT_RATE_LIMITS.spriteShare, now),
    };
    const playtimeMaxSeconds = normalizeMaxSecondsPerRequest(rateLimitConfig.playtime?.maxSecondsPerRequest);
    const router = express.Router();
    router.rateLimiters = limiters;

    function rejectTooMany(res, result, message) {
        res.set('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
        return res.status(429).json({ error: message });
    }

    function loginAccountKey(req) {
        const username = req.body?.username;
        if (typeof username !== 'string' || !username.trim()) return null;
        return `username:${username.trim().toLowerCase()}`;
    }

    function checkLoginRateLimit(req, res, next) {
        const ipResult = limiters.loginIp.check(req.ip || 'unknown');
        if (!ipResult.allowed) {
            return rejectTooMany(res, ipResult, 'Too many login attempts, try again later');
        }
        const accountKey = loginAccountKey(req);
        if (accountKey) {
            const accountResult = limiters.loginAccount.check(accountKey);
            if (!accountResult.allowed) {
                return rejectTooMany(res, accountResult, 'Too many login attempts, try again later');
            }
        }
        req.loginAccountKey = accountKey;
        next();
    }

    function recordLoginFailure(req) {
        limiters.loginIp.record(req.ip || 'unknown');
        if (req.loginAccountKey) limiters.loginAccount.record(req.loginAccountKey);
    }

    function guestRateLimit(req, res, next) {
        // An already signed-in request creates nothing, so it is not counted.
        if (req.auth) return next();
        const result = limiters.guest.tryAcquire(req.ip || 'unknown');
        if (!result.allowed) {
            return rejectTooMany(res, result, 'Too many guest accounts, try again later');
        }
        next();
    }

    router.post('/auth/guest', optionalAuth, guestRateLimit, (req, res) => {
        if (req.auth) {
            return res.json({ 
                authenticated: true,
                accountType: req.auth.accountType,
                accountId: req.auth.accountId,
                username: req.auth.username,
                guestUuid: req.auth.guestUuid,
                role: req.auth.role,
                authToken: getTokenFromRequest(req)
            });
        }

        const account = createGuestAccount();
        const session = createSession(account.accountId);
        setAuthCookie(res, session.token);

        res.json({
            authenticated: false,
            accountType: 'guest',
            accountId: account.accountId,
            guestUuid: account.guestUuid,
            username: null,
            role: 0,
            authToken: session.token
        });
    });

    router.post('/auth/guest/load', (req, res) => {
        const { guestUuid } = req.body;
        if (!guestUuid) {
            return res.status(400).json({ error: 'Guest UUID required' });
        }

        const account = loadGuestAccount(guestUuid);
        if (!account) {
            return res.status(404).json({ error: 'Guest account not found' });
        }

        const session = createSession(account.id);
        setAuthCookie(res, session.token);

        res.json({
            authenticated: false,
            accountType: 'guest',
            accountId: account.id.toString(),
            username: account.username ?? account.guest_name,
            guestUuid: account.guest_uuid,
            role: account.role,
            authToken: session.token
        });
    });

    router.post('/auth/guest/name', requireAuth, (req, res) => {
        const { username } = req.body;
        if (!username) {
            return res.status(400).json({ error: 'Username required' });
        }
        if (username.length > 32) {
            return res.status(400).json({ error: 'Username must be at most 32 characters' });
        }
        if (!/^[A-Za-z0-9_-]+$/.test(username)) {
            return res.status(400).json({ error: 'Username may only contain letters, numbers, dashes (-) and underscores (_)' });
        }
        if (req.auth.accountType !== 'guest' || !req.auth.guestUuid) {
            return res.status(400).json({ error: 'Not a guest account' });
        }

        try {
            const result = setGuestName(req.auth.guestUuid, username);
            res.json({ accountId: result.accountId, username: result.username });
        } catch (error) {
            res.status(404).json({ error: error.message });
        }
    });

    router.post('/auth/guest/recover', (req, res) => {
        const { guestUuid } = req.body;
        if (!guestUuid) {
            return res.status(400).json({ error: 'Guest UUID required' });
        }

        const account = getGuestAccountByUuid(guestUuid);
        if (!account) {
            return res.status(401).json({ error: 'Invalid or expired guest UUID' });
        }
        if (account.expired) {
            return res.status(401).json({ error: 'Guest account has expired' });
        }

        const newExpiresAt = refreshGuestAccountExpiration(guestUuid);
        const session = createSession(account.id);
        setAuthCookie(res, session.token);

        res.json({
            authenticated: false,
            accountType: 'guest',
            accountId: account.id.toString(),
            guestUuid: account.guest_uuid,
            role: account.role,
            expiresAt: newExpiresAt,
            ttlDays: getGuestAccountTtlDays(),
            authToken: session.token
        });
    });

    router.post('/auth/register', rateLimitMiddleware(limiters.register, { message: 'Too many registration attempts, try again later' }), (req, res) => {
        const { guestUuid, username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password required' });
        }

        if (username.length > 32) {
            return res.status(400).json({ error: 'Username must be at most 32 characters' });
        }
        if (!/^[A-Za-z0-9_-]+$/.test(username)) {
            return res.status(400).json({ error: 'Username may only contain letters, numbers, dashes (-) and underscores (_)' });
        }
        if (password.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters' });
        }

        try {
            // When a guest UUID is supplied, convert that guest account into a
            // registered one. Otherwise create a brand-new registered account.
            const result = guestUuid
                ? registerGuestAccount(guestUuid, username, password)
                : createRegisteredAccount(username, password);
            const session = createSession(result.accountId);
            setAuthCookie(res, session.token);

            const account = getAccountById(result.accountId);

            res.json({
                authenticated: true,
                accountType: 'registered',
                accountId: result.accountId,
                username: result.username,
                role: account.role,
                authToken: session.token
            });
        } catch (error) {
            if (error.message === 'Guest account not found' || error.message === 'Guest account has expired') {
                return res.status(401).json({ error: error.message });
            }
            if (error.message === 'Username already taken') {
                return res.status(409).json({ error: error.message });
            }
            console.error('Registration error:', error);
            res.status(500).json({ error: 'Registration failed' });
        }
    });

    router.post('/auth/login', checkLoginRateLimit, (req, res) => {
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password required' });
        }

        const result = loginAccount(username, password);
        if (!result) {
            recordLoginFailure(req);
            return res.status(401).json({ error: 'Invalid username or password' });
        }
        if (req.loginAccountKey) limiters.loginAccount.reset(req.loginAccountKey);

        const session = createSession(result.accountId);
        setAuthCookie(res, session.token);

        const account = getAccountById(result.accountId);

        res.json({
            authenticated: true,
            accountType: 'registered',
            accountId: result.accountId,
            username: result.username,
            role: account.role,
            authToken: session.token
        });
    });

    router.post('/auth/logout', (req, res) => {
        const token = getTokenFromRequest(req);
        if (token) {
            deleteSession(token);
        }
        clearAuthCookie(res);
        res.json({ success: true });
    });

    router.get('/auth/me', optionalAuth, (req, res) => {
        if (!req.auth) {
            return res.json({ authenticated: false });
        }

        const accountData = getAccountData(req.auth.accountId);
        const pfpInfo = getAccountPfp(req.auth.accountId);
        const token = getTokenFromRequest(req);
        res.json({
            authenticated: true,
            accountType: req.auth.accountType,
            accountId: req.auth.accountId,
            username: req.auth.username,
            guestUuid: req.auth.guestUuid,
            role: req.auth.role,
            pfpUrl: pfpInfo?.pfpUrl || null,
            authToken: token,
            ...accountData
        });
    });
    
    router.post('/account/playtime', requireAuth, (req, res) => {
        const { gameId, seconds } = req.body;
        if (!gameId || typeof gameId !== 'string') {
            return res.status(400).json({ error: 'gameId required' });
        }

        try {
            const data = addPlaytime(req.auth.accountId, gameId, seconds, {
                rateLimiter: limiters.playtime,
                maxSecondsPerRequest: playtimeMaxSeconds,
            });
            res.json({ playtimeTotal: data.playtimeTotal, playtimeByGame: data.playtimeByGame });
        } catch (error) {
            if (error.code === 'PLAYTIME_TOO_FREQUENT') {
                return rejectTooMany(res, { retryAfterMs: error.retryAfterMs || 1000 }, error.message);
            }
            if (typeof error.code === 'string' && error.code.startsWith('PLAYTIME_')) {
                return res.status(error.status || 400).json({ error: error.message });
            }
            console.error('Playtime error:', error);
            res.status(500).json({ error: 'Failed to record playtime' });
        }
    });

    router.get('/sprite-favorites', requireAuth, (req, res) => {
        const { gameId } = req.query;
        if (!gameId || typeof gameId !== 'string') {
            return res.status(400).json({ error: 'gameId required' });
        }
        const favorites = getSpriteFavorites(req.auth.accountId, gameId);
        res.json({ favorites });
    });

    router.post('/sprite-favorites', requireAuth, (req, res) => {
        const { gameId, sheet, spriteIndex } = req.body || {};
        if (!gameId || typeof gameId !== 'string' || !sheet || typeof sheet !== 'string') {
            return res.status(400).json({ error: 'gameId and sheet required' });
        }
        try {
            addSpriteFavorite(req.auth.accountId, gameId, sheet, spriteIndex);
            res.json({ success: true });
        } catch (error) {
            res.status(400).json({ error: error.message });
        }
    });

    router.delete('/sprite-favorites', requireAuth, (req, res) => {
        const { gameId, sheet, spriteIndex } = req.body || {};
        if (!gameId || typeof gameId !== 'string' || !sheet || typeof sheet !== 'string') {
            return res.status(400).json({ error: 'gameId and sheet required' });
        }
        const removed = removeSpriteFavorite(req.auth.accountId, gameId, sheet, spriteIndex);
        res.json({ success: removed });
    });

    // The sprite tools a player saves (favorite custom frame sets, sprite overrides): one list per
    // kind and game, kept in the account so they follow the player to another browser or device.
    router.get('/sprite-data', requireAuth, (req, res) => {
        const { gameId } = req.query;
        if (!isGameId(gameId)) {
            return res.status(400).json({ error: 'gameId required' });
        }
        res.json(getSpriteToolData(req.auth.accountId, gameId));
    });

    // `baseVersion` (optional) is the version of the list the page worked from. When another device
    // saved a newer one meanwhile, nothing is stored and the answer is 409 with the stored list, so
    // the page can join its changes to it and send again.
    router.put('/sprite-data', requireAuth, (req, res) => {
        const { gameId, kind, items, baseVersion } = req.body || {};
        if (!isGameId(gameId) || !KINDS.includes(kind)) {
            return res.status(400).json({ error: 'gameId and kind required' });
        }
        if (baseVersion !== undefined && !(Number.isSafeInteger(baseVersion) && baseVersion >= 0)) {
            return res.status(400).json({ error: 'baseVersion must be a whole number' });
        }
        const checked = validateSpriteData(kind, items);
        if (!checked.ok) {
            return res.status(400).json({ error: checked.error });
        }
        const saved = setSpriteToolData(req.auth.accountId, gameId, kind, checked.items, baseVersion ?? null);
        if (saved.conflict) {
            return res.status(409).json({ error: 'Changed on another device', ...saved.conflict });
        }
        res.json({ updatedAt: saved.updatedAt });
    });

    // A sprite tool sent to the chat (a favorite sprite, a frame set, an override or a pack):
    // a copy is kept and gets an id, the chat message carries the id, and whoever sees the
    // message can read the copy to add it to their own.
    router.post('/sprite-shares', requireAuth, (req, res) => {
        const result = limiters.spriteShare.tryAcquire(String(req.auth.accountId));
        if (!result.allowed) {
            return rejectTooMany(res, result, 'Too many items sent, try again later');
        }
        const { gameId, kind, item } = req.body || {};
        if (!isGameId(gameId)) {
            return res.status(400).json({ error: 'gameId required' });
        }
        const checked = validateSpriteShare(kind, item);
        if (!checked.ok) {
            return res.status(400).json({ error: checked.error });
        }
        try {
            res.json(createSpriteShare(req.auth.accountId, gameId, kind, checked.item));
        } catch (error) {
            console.error('Sprite share error:', error);
            res.status(500).json({ error: 'Could not keep the item' });
        }
    });

    router.get('/sprite-shares/:id', (req, res) => {
        const share = getSpriteShare(req.params.id);
        if (!share) {
            return res.status(404).json({ error: 'Not found' });
        }
        res.json(share);
    });

    router.get('/users/search', (req, res) => {
        const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        if (query.length < 2 || query.length > 32) {
            return res.status(400).json({ error: 'Search query must be 2-32 characters' });
        }
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.json({ users: searchUsersByName(query) });
    });

    router.get('/users/:id', (req, res) => {
        const account = getUsernameById(req.params.id);
        if (!account) {
            return res.status(404).json({ error: 'User not found' });
        }
        res.json(account);
    });

        router.post('/account/username', requireAuth, (req, res) => {
        const newUsername = (req.body?.username || '').trim();
        if (!newUsername) return res.status(400).json({ error: 'Username required' });
        const result = changeUsername(req.auth.accountId, newUsername);
        if (!result.ok) return res.status(400).json({ error: result.error });
        return res.json({ ok: true, username: newUsername });
    });

return router;
}

const defaultRouter = createAuthRouter();

module.exports = defaultRouter;
module.exports.createAuthRouter = createAuthRouter;
module.exports.requireAuth = requireAuth;
module.exports.optionalAuth = optionalAuth;
module.exports.getTokenFromRequest = getTokenFromRequest;