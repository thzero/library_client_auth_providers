import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LibraryClientConstants from '@thzero/library_client/constants';

import Constants from '../constants';
import AuthProvidersService from '../service/index';
import { installBrowser, removeBrowser } from './browser';

const external = {
	firebase: { apiKey: 'key' },
	steam: { returnUrl: '/auth/steam' },
	discord: { clientId: '1571199451295523017', returnUrl: '/auth/discord' }
};

let service;
let assigned;
let serviceAuth;
let serviceFirebaseProof;
let posted;
let answer;

beforeEach(() => {
	assigned = installBrowser();
	serviceAuth = { token: 'session', signedIn: vi.fn() };
	posted = [];
	answer = { status: 200, body: { success: true, results: { token: 't', user: { id: 'u' } } } };
	globalThis.fetch = vi.fn(async (url, options) => {
		posted.push({ url, headers: options.headers, credentials: options.credentials, body: JSON.parse(options.body) });
		return { ok: answer.status === 200, status: answer.status, json: async () => answer.body };
	});

	service = new AuthProvidersService();
	service._logger = { debug() {}, error() {}, exception() {}, warn() {} };
	service._config = {
		getExternal: () => external,
		getBackend: (correlationId, key) => (key === 'auth' ? { baseUrl: 'https://auth.example.com/api/v1', apiKey: 'api' } : null)
	};
	// Stands in for @thzero/library_client_firebase's FirebaseProofService.
	serviceFirebaseProof = { idToken: vi.fn(async (correlationId) => ({ success: true, results: 'firebase-token', correlationId })), preload: vi.fn() };
	const services = {
		[LibraryClientConstants.InjectorKeys.SERVICE_AUTH]: serviceAuth,
		[Constants.InjectorKeys.SERVICE_AUTH_FIREBASE_PROOF]: serviceFirebaseProof
	};
	service._injector = { getService: (key) => services[key] ?? null };
	service._serviceFirebaseProof = serviceFirebaseProof;
});

afterEach(() => {
	removeBrowser();
	delete globalThis.fetch;
});

describe('AuthProvidersService.providers', () => {
	it('offers a provider once its config is filled in', () => {
		expect(service.providers().map((provider) => provider.available)).toEqual([ true, true, true ]);
		service._config.getExternal = () => ({ steam: { returnUrl: '' }, discord: { clientId: 'id' } });
		expect(service.providers().map((provider) => provider.available)).toEqual([ false, false, false ]);
	});
});

describe('Google', () => {
	it('starts loading Firebase when the choices are listed, only when Google is offered', () => {
		service.providers();
		expect(serviceFirebaseProof.preload).toHaveBeenCalledTimes(1);

		service._config.getExternal = () => ({});
		service.providers();
		expect(serviceFirebaseProof.preload).toHaveBeenCalledTimes(1);
	});

	it('works with a Firebase proof service that has no preload', () => {
		delete serviceFirebaseProof.preload;
		expect(service.providers()[0].available).toBe(true);
	});

	it('is offered only when the Firebase proof service is injected', () => {
		service._serviceFirebaseProof = null;
		expect(service.providers()[0].available).toBe(false);
	});

	it('signs in with the Firebase ID token the Firebase library answers', async () => {
		const response = await service.start('c', 'google');
		expect(response.success).toBe(true);
		expect(serviceFirebaseProof.idToken).toHaveBeenCalledWith('c');
		expect(posted[0].url).toBe('https://auth.example.com/api/v1/users/firebase/verify');
		expect(posted[0].body).toEqual({ idToken: 'firebase-token' });
		expect(serviceAuth.signedIn).toHaveBeenCalled();
	});

	it('links Google with the session token', async () => {
		answer.body = { success: true, results: { status: 'linked' } };
		await service.startLink('c', 'google');
		expect(posted[0].url).toBe('https://auth.example.com/api/v1/users/link');
		expect(posted[0].body).toEqual({ type: 'firebase', idToken: 'firebase-token' });
	});

	it('stops when the player closes the popup', async () => {
		serviceFirebaseProof.idToken = vi.fn(async () => ({ success: false, message: '' }));
		expect((await service.start('c', 'google')).success).toBe(false);
		expect(posted).toHaveLength(0);
	});
});

describe('Steam', () => {
	it('sends the player to Steam with the return page on this address', async () => {
		expect((await service.start('c', 'steam')).success).toBe(true);
		const url = assigned[0];
		expect(url.origin + url.pathname).toBe('https://steamcommunity.com/openid/login');
		expect(url.searchParams.get('openid.return_to')).toMatch(/^https:\/\/example\.com\/auth\/steam\?state=[0-9a-f]{32}$/);
		expect(url.searchParams.get('openid.realm')).toBe('https://example.com');
	});

	it('reads back an answer, and whether the trip was a link', () => {
		service.startLink('c', 'steam');
		const state = new URL(assigned[0].searchParams.get('openid.return_to')).searchParams.get('state');
		const answered = service.takeReturn('steam', { 'openid.mode': 'id_res', 'openid.sig': 's', other: 'x', state });
		expect(answered).toEqual({ intent: 'link', proof: { type: 'steam', params: { 'openid.mode': 'id_res', 'openid.sig': 's' } }, cancelled: false });
		// The trip is read once.
		expect(service.takeReturn('steam', { 'openid.mode': 'id_res', state }).intent).toBe('signIn');
	});

	it('refuses an answer with another state, without one, or with no trip', () => {
		service.start('c', 'steam');
		expect(service.takeReturn('steam', { 'openid.mode': 'id_res', state: 'forged' }).proof).toBeNull();
		service.start('c', 'steam');
		expect(service.takeReturn('steam', { 'openid.mode': 'id_res' }).proof).toBeNull();
		const state = new URL(assigned[1].searchParams.get('openid.return_to')).searchParams.get('state');
		expect(service.takeReturn('steam', { 'openid.mode': 'id_res', state }).proof).toBeNull();
	});

	it('does not leave for Steam when storage is blocked', async () => {
		sessionStorage.setItem = () => { throw new Error('blocked'); };
		expect((await service.start('c', 'steam')).success).toBe(false);
		expect(assigned).toHaveLength(0);
	});

	it('treats an answer without id_res as cancelled', () => {
		expect(service.takeReturn('steam', { 'openid.mode': 'cancel' }).cancelled).toBe(true);
	});
});

describe('Discord', () => {
	it('sends the player to Discord with a state it keeps', async () => {
		await service.start('c', 'discord');
		const url = assigned[0];
		expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize');
		expect(url.searchParams.get('client_id')).toBe(external.discord.clientId);
		expect(url.searchParams.get('scope')).toBe('identify');
		expect(url.searchParams.get('redirect_uri')).toBe('https://example.com/auth/discord');
		expect(url.searchParams.get('state')).toMatch(/^[0-9a-f]{32}$/);
	});

	it('sends an S256 code challenge for the code verifier it keeps with the trip', async () => {
		await service.startLink('c', 'discord');
		const url = assigned[0];
		expect(url.searchParams.get('code_challenge_method')).toBe('S256');
		const { codeVerifier } = service.takeReturn('discord', { code: 'code', state: url.searchParams.get('state') }).proof;
		expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier)));
		const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
		expect(url.searchParams.get('code_challenge')).toBe(challenge);
	});

	it('makes a new code verifier for every trip', async () => {
		await service.start('c', 'discord');
		await service.start('c', 'discord');
		expect(assigned[0].searchParams.get('code_challenge')).not.toBe(assigned[1].searchParams.get('code_challenge'));
	});

	it('accepts a code with the state it sent, with the code verifier of the trip', async () => {
		await service.start('c', 'discord');
		const state = assigned[0].searchParams.get('state');
		const { codeVerifier } = JSON.parse(sessionStorage.getItem('thzero.signInTrip'));
		expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(service.takeReturn('discord', { code: 'code', state }).proof).toEqual({ type: 'discord', code: 'code', codeVerifier });
	});

	it('accepts a code from a trip saved without a code verifier', () => {
		sessionStorage.setItem('thzero.signInTrip', JSON.stringify({ provider: 'discord', intent: 'signIn', state: 'old' }));
		expect(service.takeReturn('discord', { code: 'code', state: 'old' }).proof).toEqual({ type: 'discord', code: 'code' });
	});

	it('refuses a code with another state, and one with no trip', async () => {
		await service.start('c', 'discord');
		expect(service.takeReturn('discord', { code: 'code', state: 'forged' }).proof).toBeNull();
		expect(service.takeReturn('discord', { code: 'code', state: 'any' }).proof).toBeNull();
	});

	it('treats a declined authorize as cancelled', () => {
		expect(service.takeReturn('discord', { error: 'access_denied' }).cancelled).toBe(true);
	});

	it('posts the code verifier with the code to sign in and to link', async () => {
		await service.signInWith('c', { type: 'discord', code: 'code', codeVerifier: 'verifier' });
		expect(posted[0].body).toEqual({ code: 'code', codeVerifier: 'verifier' });
		answer.body = { success: true, results: { status: 'linked' } };
		await service.link('c', { type: 'discord', code: 'code', codeVerifier: 'verifier' });
		expect(posted[1].body).toEqual({ type: 'discord', code: 'code', codeVerifier: 'verifier' });
	});
});

describe('The auth server', () => {
	it('signs in with a proof and keeps the sign-in', async () => {
		const response = await service.signInWith('c', { type: 'discord', code: 'code' });
		expect(response.success).toBe(true);
		expect(posted[0].url).toBe('https://auth.example.com/api/v1/users/discord/verify');
		expect(posted[0].body).toEqual({ code: 'code' });
		expect(posted[0].headers[LibraryClientConstants.Headers.AuthKeys.API]).toBe('api');
		expect(posted[0].headers.Authorization).toBeUndefined();
		expect(serviceAuth.signedIn).toHaveBeenCalledWith('c', 't', { id: 'u' }, null);
	});

	it('tells the auth service when the sign-in came with a renewal cookie', async () => {
		answer.body.results.renewalExpiresAt = 1234;
		await service.signInWith('c', { type: 'discord', code: 'code' });
		expect(serviceAuth.signedIn).toHaveBeenCalledWith('c', 't', { id: 'u' }, 1234);
	});

	it('sends the browser\'s cookies with every post, so the auth server can set and read the renewal cookie', async () => {
		await service.signInWith('c', { type: 'discord', code: 'code' });
		expect(posted[0].credentials).toBe('include');
	});

	it('renews and revokes with the cookie, without the session token or a key in the body', async () => {
		expect((await service.renew('c')).results.token).toBe('t');
		await service.revoke('c');
		expect(posted.map(post => post.url)).toEqual([ 'https://auth.example.com/api/v1/users/renewal', 'https://auth.example.com/api/v1/users/renewal/signOut' ]);
		expect(posted.map(post => post.body)).toEqual([ {}, {} ]);
		expect(posted.map(post => post.credentials)).toEqual([ 'include', 'include' ]);
		expect(posted[0].headers.Authorization).toBeUndefined();
	});

	it('posts a key kept by an earlier version once, to trade it for the cookie', async () => {
		await service.renew('c', 'key');
		expect(posted[0].body).toEqual({ renewal: 'key' });
	});

	it('marks a renewal that could not reach the server', async () => {
		globalThis.fetch = vi.fn(async () => { throw new Error('offline'); });
		expect((await service.renew('c', 'key')).unreachable).toBe(true);
		answer = { status: 401, body: { success: false, message: 'no' } };
		globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, json: async () => answer.body }));
		expect((await service.renew('c', 'key')).unreachable).toBeUndefined();
		globalThis.fetch = vi.fn(async () => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } }));
		expect((await service.renew('c', 'key')).unreachable).toBe(true);
		globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ success: false, message: 'db' }) }));
		expect((await service.renew('c', 'key')).unreachable).toBe(true);
	});

	it('gives up on a server that does not answer, as out of reach', async () => {
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort());
		globalThis.fetch = vi.fn(async (url, options) => {
			if (options.signal.aborted)
				throw options.signal.reason;
			return { ok: true, status: 200, json: async () => answer.body };
		});
		try {
			const response = await service.renew('c', 'key');
			expect(timeout).toHaveBeenCalledWith(30000);
			expect(response.unreachable).toBe(true);
		}
		finally {
			timeout.mockRestore();
		}
	});

	it('treats an answer cut off by the timeout as out of reach', async () => {
		const controller = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => controller.signal);
		globalThis.fetch = vi.fn(async () => ({
			ok: true,
			status: 200,
			json: async () => {
				controller.abort();
				throw new Error('aborted');
			}
		}));
		try {
			expect((await service.renew('c', 'key')).unreachable).toBe(true);
		}
		finally {
			timeout.mockRestore();
		}
	});

	it('refuses a missing proof without asking the server', async () => {
		expect((await service.signInWith('c', null)).success).toBe(false);
		expect((await service.link('c', null)).success).toBe(false);
		expect(posted).toHaveLength(0);
	});

	it('links with the session token', async () => {
		answer.body = { success: true, results: { status: 'conflict', ticket: 'ticket' } };
		const response = await service.link('c', { type: 'steam', params: {} });
		expect(response.results).toEqual({ status: 'conflict', ticket: 'ticket' });
		expect(posted[0].url).toBe('https://auth.example.com/api/v1/users/link');
		expect(posted[0].headers.Authorization).toBe('Bearer session');
	});

	it('needs a session to link', async () => {
		serviceAuth.token = null;
		expect((await service.link('c', { type: 'steam', params: {} })).message).toBe('Sign in first.');
	});

	it('tells the player the server refused, and logs the reason the server gave', async () => {
		const warn = vi.spyOn(service._logger, 'warn');
		answer = { status: 401, body: { success: false, message: 'Discord did not confirm the sign-in.' } };
		const response = await service.signInWith('c', { type: 'discord', code: 'code' });
		expect(response.message).toBe('The sign-in server refused the request. Try signing in again.');
		expect(warn.mock.calls.some((call) => call[2].includes('Discord did not confirm the sign-in.'))).toBe(true);
	});

	it('tells the player the server failed, without its message or address', async () => {
		answer = { status: 500, body: { success: false, message: 'db at mongo://internal' } };
		const response = await service.signInWith('c', { type: 'discord', code: 'code' });
		expect(response.message).toBe("The sign-in server couldn't finish the request. Try again later.");
		expect(response.message).not.toContain('auth.example.com');
	});

	it('says when the server is out of reach, logging its address but not telling the player', async () => {
		const warn = vi.spyOn(service._logger, 'warn');
		globalThis.fetch = vi.fn(async () => { throw new Error('offline'); });
		const response = await service.signInWith('c', { type: 'discord', code: 'code' });
		expect(response.message).toBe("Couldn't reach the sign-in server. Try again later.");
		expect(warn.mock.calls.some((call) => call[2].includes('https://auth.example.com/api/v1'))).toBe(true);
	});

	it('uses the app\'s paths and storage prefix', async () => {
		service._paths = () => ({ ...AuthProvidersService.prototype._paths.call(service), discord: 'auth/discord' });
		service._storagePrefix = () => 'my-app';
		await service.signInWith('c', { type: 'discord', code: 'code' });
		expect(posted[0].url).toBe('https://auth.example.com/api/v1/auth/discord');
		service.start('c', 'steam');
		expect(sessionStorage.getItem('my-app.signInTrip')).not.toBeNull();
	});
});
