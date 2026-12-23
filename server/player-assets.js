const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');

const NO_CACHE_HEADER = 'no-cache, no-store, must-revalidate';
const IMMUTABLE_CACHE_HEADER = 'public, max-age=31536000, immutable';
const PLAYER_SCRIPT_RE = /<script\b([^>]*\bsrc\s*=\s*["'])(?:\.\/)?easyrpg-player\.js(["'][^>]*)>\s*<\/script>/i;

function setNoCacheHeaders(res) {
	res.set('Cache-Control', NO_CACHE_HEADER);
	res.set('Pragma', 'no-cache');
}

function injectPlayerVersion(html, version) {
	if (!version) return html;
	const locateWrapper = `<script>(function(){var orig=window.createEasyRpgPlayer;if(typeof orig!=="function")return;window.createEasyRpgPlayer=function(arg){arg=arg||{};var origLocate=arg.locateFile;return orig(Object.assign({},arg,{locateFile:function(p,dir){var resolved=typeof origLocate==="function"?origLocate(p,dir):dir+p;if(p==="easyrpg-player.wasm"&&resolved.indexOf("?")===-1){return resolved+"?v=${version}";}return resolved;}}));};})();</script>`;
	return html.replace(
		PLAYER_SCRIPT_RE,
		`<script$1easyrpg-player.js?v=${version}$2></script>${locateWrapper}`
	);
}

function createVersionResolver(frontendPath) {
	const jsPath = path.join(frontendPath, 'easyrpg-player.js');
	const wasmPath = path.join(frontendPath, 'easyrpg-player.wasm');
	let cached = null;

	return function getPlayerVersion() {
		let jsStat;
		let wasmStat;
		try {
			jsStat = fs.statSync(jsPath);
			wasmStat = fs.statSync(wasmPath);
		} catch {
			cached = null;
			return null;
		}
		if (!jsStat.isFile() || !wasmStat.isFile()) {
			cached = null;
			return null;
		}

		if (
			cached &&
			cached.jsMtimeMs === jsStat.mtimeMs &&
			cached.jsSize === jsStat.size &&
			cached.wasmMtimeMs === wasmStat.mtimeMs &&
			cached.wasmSize === wasmStat.size
		) {
			return cached.version;
		}

		const hash = crypto.createHash('sha256');
		hash.update(fs.readFileSync(jsPath));
		hash.update(fs.readFileSync(wasmPath));
		const version = hash.digest('hex').slice(0, 16);

		cached = {
			jsMtimeMs: jsStat.mtimeMs,
			jsSize: jsStat.size,
			wasmMtimeMs: wasmStat.mtimeMs,
			wasmSize: wasmStat.size,
			version,
		};
		return version;
	};
}

/**
 * Serves easyrpg-player.html, easyrpg-player.js, and easyrpg-player.wasm with
 * coordinated content-hash cache busting so JS and WASM never mismatch across updates.
 */
function createPlayerAssetsRouter(frontendPath) {
	const router = express.Router();
	const getPlayerVersion = createVersionResolver(frontendPath);

	router.get('/easyrpg-player.html', (req, res, next) => {
		const htmlPath = path.join(frontendPath, 'easyrpg-player.html');
		let html;
		try {
			html = fs.readFileSync(htmlPath, 'utf8');
		} catch (error) {
			if (error.code === 'ENOENT') return next();
			return next(error);
		}

		const version = getPlayerVersion();
		setNoCacheHeaders(res);
		res.type('html').send(injectPlayerVersion(html, version));
	});

	for (const filename of ['easyrpg-player.js', 'easyrpg-player.wasm']) {
		router.get(`/${filename}`, (req, res, next) => {
			const filePath = path.join(frontendPath, filename);
			if (!fs.existsSync(filePath)) {
				return next();
			}

			const version = getPlayerVersion();
			const requestedVersion = typeof req.query.v === 'string' ? req.query.v : null;

			if (requestedVersion !== null) {
				if (!version || requestedVersion !== version) {
					setNoCacheHeaders(res);
					return res.status(404).type('text/plain').send('Player asset version mismatch');
				}
				res.set('Cache-Control', IMMUTABLE_CACHE_HEADER);
			} else {
				setNoCacheHeaders(res);
			}

			return res.sendFile(filename, { root: frontendPath, cacheControl: false });
		});
	}

	return router;
}

module.exports = {
	createPlayerAssetsRouter,
	injectPlayerVersion,
};
