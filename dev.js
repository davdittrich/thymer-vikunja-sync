/**
 * 'npm run build' bundles plugin.js into dist/plugin.js. 'npm run dev' instead bundles into dist/plugin.dev.js on each
 * source change and pushes that file and plugin.json to Thymer over a Chrome debugger connection to use hot-reload. plugin.json is only read, never written.
 */
import esbuild from 'esbuild';
import CDP from 'chrome-remote-interface';
import fs from 'fs';

const OUT_JSON = 'plugin.json';
// --check builds in memory and fails when the tracked bundle differs (test/build.test.js).
const check = process.argv.includes('--check');
const once = check || process.argv.includes('--once');
// The dev bundle carries an inline source map: it must not land on the tracked release file.
const OUT = once ? 'dist/plugin.js' : 'dist/plugin.dev.js';

const buildCtx = await esbuild.context({
	entryPoints : ['plugin.js'],
	bundle      : true,
	format      : 'iife',           // one self-executing bundle
	globalName  : 'plugins',        // expose the class on globalThis.plugins
	keepNames   : true,             // keep class name "Plugin"
	sourcemap   : once ? false : 'inline',
	outfile     : OUT,
	write       : !check,
	// onEnd runs after the output is written; esbuild prints its own errors.
	plugins     : [{ name: 'push', setup: build => build.onEnd(({ errors }) => { if (!once && !errors.length) reload(); }) }]
});

if (once) {
	const { outputFiles } = await buildCtx.rebuild();
	if (check && outputFiles?.[0].text !== fs.readFileSync(OUT, 'utf8')) {
		console.error(`${OUT} differs from a fresh build. Run npm run build.`);
		process.exit(1);
	}
	process.exit(0);
}

/* -------- live dev -------- */
// Phase 1: Check if we can access Chrome debugger at all
let tab;
try {
	// The workspace tab (<account>.thymer.com), not whatever page Chrome lists first.
	tab = await CDP({ target: (targets) => targets.find(t => t.type === 'page' && URL.canParse(t.url) && /^(?!www\.)[^.]+\.thymer\.com$/.test(new URL(t.url).hostname)) });
	console.log('🪄 Connected to Chrome DevTools (9222)');
	await tab.Runtime.evaluate({ expression: '1+1' });
	console.log('✅ Chrome debugger connection verified');
} catch (error) {
	console.error('❌ Cannot connect to Chrome debugger');
	console.error('Make sure Chrome is running with --remote-debugging-port=9222 and a *.thymer.com tab is open');
	console.error(error);
	process.exit(1);
}

// Phase 2: Check if window.debugPing exists and returns "pong"
try {
	const result = await tab.Runtime.evaluate({
		expression: 'window.debugPing()',
		awaitPromise: true
	});
	
	if (result.result.type === 'object' && result.result.objectId) {
		const properties = await tab.Runtime.getProperties({
			objectId: result.result.objectId
		});
		
		const answer = properties.result.find(prop => prop.name === 'answer')?.value?.value;
		const hotReloadEnabled = properties.result.find(prop => prop.name === 'hotReloadEnabled')?.value?.value;
		const name = properties.result.find(prop => prop.name === 'name')?.value?.value;
		const isGlobal = properties.result.find(prop => prop.name === 'isGlobal')?.value?.value;
		
		if (answer !== "pong") {
			console.error('❌ App not loaded in debugger instance');
			console.error('Please open your app in the Chrome instance with debugging enabled');
			process.exit(1);
		}
		console.log('✅ App loaded in debugger instance');
		
		// Phase 3: Check if hot reload is enabled
		if (!hotReloadEnabled) {
			console.log('⚠️ Please enable Hot Reload for one of your plugins:');
			console.log(' - In Thymer, open the Command Palette and select "Plugins"');
			console.log(' - Find the Global Plugin or Collection you want to enable Hot Reload for, click "Edit Code"');
			console.log(' - In the code editor dialog, select the "Developer Tools" tab');
			console.log(' - Click the "Enable Plugin Hot Reload" button.');
			
			process.exit(1);
		} else {
			console.log(`✅ Hot Reload enabled for '${name}' ${isGlobal ? '(Global Plugin)' : '(Collection Plugin)'}`);
			console.log('✅ You can now edit and save the plugin.js file and the plugin.json file, and they will be pushed to Thymer');
		}
	} else {
		console.error('❌ App not loaded in debugger instance');
		console.error('Please open your app in the Chrome instance with debugging enabled');
		console.error('If you still can\'t connect, make sure you don\'t have the Chrome Developer Tools open within your debug Chrome window.')
		process.exit(1);
	}
} catch (error) {
	console.error('❌ App not loaded in debugger instance');
	console.error('Please open your app in the Chrome instance with debugging enabled');
	console.error(error);
	process.exit(1);
}

/**
* @param {string} jsCodeStr 
* @param {string} jsonConfStr 
*/
function push(jsCodeStr, jsonConfStr) {
	console.log('⚡ Pushing code and config to Thymer plugin...');
	
	const codeWithName = jsCodeStr + '\n//# sourceURL=thymer-plugin.js';
	const expr = `window.refreshPlugin(${JSON.stringify(codeWithName)}, ${JSON.stringify(jsonConfStr)})`;  
	return tab.Runtime.evaluate({expression: expr, awaitPromise: true})
	.then((result) => {
		if (result.result.type === 'object' && result.result.objectId) {
			return tab.Runtime.getProperties({
				objectId: result.result.objectId
			});
		}
		throw new Error('Unexpected result type from refreshPlugin');
	})
	.then((properties) => {
		const success = properties.result.find(prop => prop.name === 'success')?.value?.value;
		const error = properties.result.find(prop => prop.name === 'error')?.value?.value;
		
		if (success) {
			console.log('✅ Thymer plugin reloaded successfully');
		} else {
			console.error('❌ Plugin reload failed:', error || 'Unknown error');
		}
	})
	.catch(console.error);
}

// One refreshPlugin at a time. Each push reads the files when its turn comes, so the newest content lands last.
let pushes = Promise.resolve();
function reload() {
	pushes = pushes
		.then(() => push(fs.readFileSync(OUT, 'utf8'), fs.readFileSync(OUT_JSON, 'utf8')))
		.catch(error => console.error('❌ Error reading files:', error));
}

// The first build starts here, after the Chrome checks, so a failed check writes nothing.
// Polled: a missing file reports mtime 0, and a read alone leaves it unchanged.
fs.watchFile(OUT_JSON, { interval: 300 }, (cur, prev) => { if (cur.mtimeMs && cur.mtimeMs !== prev.mtimeMs) reload(); });
await buildCtx.watch();
console.log('🛠  Watching for changes...');
