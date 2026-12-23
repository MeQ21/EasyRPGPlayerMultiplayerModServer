const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { createPlayerAssetsRouter } = require('../server/player-assets');

function createTestServer(frontendDir) {
	const app = express();
	app.use(createPlayerAssetsRouter(frontendDir));
	app.use(express.static(frontendDir));
	const server = http.createServer(app);
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			resolve({
				baseUrl: `http://127.0.0.1:${port}`,
				close: () => new Promise((done) => server.close(done)),
			});
		});
	});
}

test('player assets are versioned together and reject stale versions', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-assets-'));
	fs.writeFileSync(
		path.join(tmpDir, 'easyrpg-player.html'),
		'<!doctype html><html><body><script type="text/javascript" src="easyrpg-player.js"></script></body></html>'
	);
	fs.writeFileSync(path.join(tmpDir, 'easyrpg-player.js'), 'var createEasyRpgPlayer = () => {};');
	fs.writeFileSync(path.join(tmpDir, 'easyrpg-player.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));

	const server = await createTestServer(tmpDir);
	try {
		// 1. HTML is never cached and injects matching ?v=<hash> for JS and WASM
		const htmlRes = await fetch(`${server.baseUrl}/easyrpg-player.html?game=yumenikki`);
		assert.equal(htmlRes.status, 200);
		assert.equal(htmlRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
		assert.equal(htmlRes.headers.get('pragma'), 'no-cache');

		const html = await htmlRes.text();
		const jsMatch = /src="easyrpg-player\.js\?v=([0-9a-f]+)"/.exec(html);
		assert.ok(jsMatch, 'expected versioned easyrpg-player.js script src');
		const version = jsMatch[1];
		assert.ok(html.includes(`?v=${version}`), 'expected versioned wasm locateFile wrapper');

		// 2. Versioned JS and WASM are served as immutable
		const jsRes = await fetch(`${server.baseUrl}/easyrpg-player.js?v=${version}`);
		assert.equal(jsRes.status, 200);
		assert.equal(jsRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

		const wasmRes = await fetch(`${server.baseUrl}/easyrpg-player.wasm?v=${version}`);
		assert.equal(wasmRes.status, 200);
		assert.equal(wasmRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

		// 3. Unversioned JS and WASM are served with no-cache headers
		const unversionedJsRes = await fetch(`${server.baseUrl}/easyrpg-player.js`);
		assert.equal(unversionedJsRes.status, 200);
		assert.equal(unversionedJsRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
		assert.equal(unversionedJsRes.headers.get('pragma'), 'no-cache');

		// 4. Stale version is rejected with 404
		const staleRes = await fetch(`${server.baseUrl}/easyrpg-player.wasm?v=0000000000000000`);
		assert.equal(staleRes.status, 404);
		assert.equal(staleRes.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');

		// 5. Updating WASM on disk rotates the version and invalidates the old version
		const newWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x99]);
		const futureTime = new Date(Date.now() + 2000);
		fs.writeFileSync(path.join(tmpDir, 'easyrpg-player.wasm'), newWasm);
		fs.utimesSync(path.join(tmpDir, 'easyrpg-player.wasm'), futureTime, futureTime);

		const updatedHtmlRes = await fetch(`${server.baseUrl}/easyrpg-player.html`);
		const updatedHtml = await updatedHtmlRes.text();
		const updatedMatch = /src="easyrpg-player\.js\?v=([0-9a-f]+)"/.exec(updatedHtml);
		assert.ok(updatedMatch);
		const newVersion = updatedMatch[1];
		assert.notEqual(newVersion, version);

		const oldWasmAfterUpdate = await fetch(`${server.baseUrl}/easyrpg-player.wasm?v=${version}`);
		assert.equal(oldWasmAfterUpdate.status, 404);

		const newWasmAfterUpdate = await fetch(`${server.baseUrl}/easyrpg-player.wasm?v=${newVersion}`);
		assert.equal(newWasmAfterUpdate.status, 200);
	} finally {
		await server.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
