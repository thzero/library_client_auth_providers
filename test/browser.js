// Stand-ins for the browser's storage and location, so the services run in Node.
export function memoryStorage() {
	const items = new Map();
	return {
		getItem: (key) => (items.has(key) ? items.get(key) : null),
		setItem: (key, value) => items.set(key, String(value)),
		removeItem: (key) => items.delete(key),
		clear: () => items.clear()
	};
}

const nodeBroadcastChannel = globalThis.BroadcastChannel;

export function installBrowser(origin = 'https://example.com') {
	const assigned = [];
	globalThis.BroadcastChannel = undefined;
	globalThis.window = { location: { origin, assign: (url) => assigned.push(new URL(url)) } };
	globalThis.sessionStorage = memoryStorage();
	globalThis.localStorage = memoryStorage();
	return assigned;
}

export function removeBrowser() {
	globalThis.BroadcastChannel = nodeBroadcastChannel;
	delete globalThis.window;
	delete globalThis.sessionStorage;
	delete globalThis.localStorage;
}

// A JWT with [claims]; the services read it without checking a signature.
export function token(claims) {
	const part = (value) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
	return `${part({ alg: 'RS256' })}.${part(claims)}.signature`;
}

// A BroadcastChannel for the tabs of one test: delivers to the other channels of the same name,
// after the sender carries on, as the browser does. settle() waits until every message is handled.
export function installChannels() {
	const open = new Set();
	const pending = [];
	globalThis.BroadcastChannel = class {
		constructor(name) {
			this.name = name;
			this.onmessage = null;
			open.add(this);
		}

		close() {
			open.delete(this);
		}

		postMessage(message) {
			const data = JSON.parse(JSON.stringify(message));
			for (const channel of open) {
				if ((channel !== this) && (channel.name === this.name))
					pending.push(Promise.resolve().then(() => channel.onmessage?.({ data })));
			}
		}
	};
	return {
		async settle() {
			while (pending.length > 0)
				await pending.shift();
		}
	};
}
