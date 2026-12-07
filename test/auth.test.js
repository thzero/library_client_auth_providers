import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LibraryClientUtility from '@thzero/library_client/utility/index';

import Constants from '../constants';
import ServerTokenAuthService from '../service/auth';
import { installBrowser, installChannels, removeBrowser, token } from './browser';

let service;
let user;
const now = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
	installBrowser();
	LibraryClientUtility.$navRouter = { push: vi.fn() };
	user = {
		token: null,
		resetUser: vi.fn(async () => { user.token = null; }),
		setAuthCompleted: vi.fn(),
		setLoggedIn: vi.fn(),
		setTokenResult: vi.fn(async (correlationId, result) => { user.token = result.token; }),
		setUser: vi.fn()
	};
	service = new ServerTokenAuthService();
	service._serviceUser = user;
	service._serviceEvent = { emit: vi.fn() };
	Object.defineProperty(service, 'token', { get: () => user.token });
});

afterEach(() => {
	service._unschedule();
	vi.useRealTimers();
	removeBrowser();
});

describe('ServerTokenAuthService', () => {
	it('keeps the user of a sign-in, and its token only in memory', async () => {
		const jwt = token({ userId: 'u', exp: now() + 3600 });
		await service.signedIn('c', jwt, { id: 'u' });
		expect(user.setUser).toHaveBeenCalledWith('c', { id: 'u' });
		expect(user.setLoggedIn).toHaveBeenCalledWith('c', true);
		expect(user.token).toBe(jwt);
		expect(JSON.parse(localStorage.getItem('thzero.auth'))).toEqual({ user: { id: 'u' }, renewable: false });
	});

	it('does not keep a sign-in without a renewal key once no tab is open', async () => {
		await service.signedIn('c', token({ userId: 'u', exp: now() + 3600 }), { id: 'u' });

		const next = new ServerTokenAuthService();
		next._serviceUser = { ...user, setUser: vi.fn(), setTokenResult: vi.fn() };
		next._serviceEvent = { emit: vi.fn() };
		await next.initialize('c');

		expect(next._serviceUser.setTokenResult).not.toHaveBeenCalled();
		expect(localStorage.getItem('thzero.auth')).toBeNull();
	});

	it('takes a token an earlier version kept in storage out of it, using it for this visit', async () => {
		const jwt = token({ userId: 'u', exp: now() + 3600 });
		localStorage.setItem('thzero.auth', JSON.stringify({ token: jwt, user: { id: 'u' } }));

		await service.initialize('c');

		expect(user.token).toBe(jwt);
		expect(JSON.parse(localStorage.getItem('thzero.auth'))).toEqual({ user: { id: 'u' } });
	});

	it('drops an expired sign-in instead of picking it up', async () => {
		localStorage.setItem('thzero.auth', JSON.stringify({ token: token({ exp: now() - 10 }), user: { id: 'u' } }));
		await service.initialize('c');
		expect(user.setTokenResult).not.toHaveBeenCalled();
		expect(localStorage.getItem('thzero.auth')).toBeNull();
		expect(user.setAuthCompleted).toHaveBeenCalledWith('c', true);
	});

	it('treats a token without an expiry, or garbage, as expired', () => {
		expect(service._expired(token({ userId: 'u' }))).toBe(true);
		expect(service._expired('garbage')).toBe(true);
		expect(service._expired(token({ exp: now() + 60 }))).toBe(false);
	});

	it('signs out, forgetting the sign-in', async () => {
		await service.signedIn('c', token({ exp: now() + 3600 }), { id: 'u' });
		await service.signOut('c');
		expect(localStorage.getItem('thzero.auth')).toBeNull();
		expect(user.resetUser).toHaveBeenCalled();
		expect(LibraryClientUtility.$navRouter.push).toHaveBeenCalledWith('/');
	});

	it('announces signing in and out on the auth event', async () => {
		await service.signedIn('c', token({ exp: now() + 3600 }), { id: 'u' });
		expect(service._serviceEvent.emit).toHaveBeenCalledWith('auth', true);
		await service.signOut('c');
		expect(service._serviceEvent.emit).toHaveBeenLastCalledWith('auth', false);
	});

	it('signs out once the token has expired', async () => {
		user.token = token({ exp: now() - 10 });
		await service.refreshToken('c', null, true);
		expect(user.resetUser).toHaveBeenCalled();
	});

	it('uses the app\'s storage key and sign-in route', async () => {
		service._storageKey = () => 'my-app.auth';
		service._signInRoute = () => '/sign-in';
		await service.signedIn('c', token({ exp: now() + 3600 }), { id: 'u' });
		expect(localStorage.getItem('my-app.auth')).not.toBeNull();
		await service.signIn('c');
		expect(LibraryClientUtility.$navRouter.push).toHaveBeenCalledWith('/sign-in');
	});
});

describe('ServerTokenAuthService renewal', () => {
	let providers;
	let renewed;
	let renewalExpiresAt;

	const saved = () => JSON.parse(localStorage.getItem('thzero.auth') ?? 'null');
	const keep = (value) => localStorage.setItem('thzero.auth', JSON.stringify(value));
	const hold = (jwt) => {
		user.token = jwt;
		service._latest = { token: jwt, user: { id: 'u' } };
		keep({ user: { id: 'u' }, renewable: true });
	};
	const shared = (jwt) => {
		service._latest = { token: jwt, user: { id: 'u' } };
	};
	const tab = () => {
		const other = new ServerTokenAuthService();
		const state = { token: null };
		other._serviceUser = {
			resetUser: vi.fn(async () => { state.token = null; }),
			setAuthCompleted: vi.fn(),
			setLoggedIn: vi.fn(),
			setTokenResult: vi.fn(async (correlationId, result) => { state.token = result.token; }),
			setUser: vi.fn()
		};
		other._serviceEvent = { emit: vi.fn() };
		other._injector = service._injector;
		other._raceWaitMs = 0;
		Object.defineProperty(other, 'token', { get: () => state.token });
		return other;
	};

	beforeEach(() => {
		renewed = token({ userId: 'u', exp: now() + 3600 });
		renewalExpiresAt = Date.now() + (30 * 24 * 60 * 60 * 1000);
		providers = {
			renew: vi.fn(async () => ({ success: true, results: { token: renewed, user: { id: 'u' }, renewalExpiresAt } })),
			revoke: vi.fn(async () => ({ success: true }))
		};
		service._injector = { getService: (key) => (key === Constants.InjectorKeys.SERVICE_AUTH_PROVIDERS ? providers : null) };
		service._raceWaitMs = 0;
	});

	it('renews an expired sign-in on the next visit, with the cookie', async () => {
		keep({ token: token({ exp: now() - 10 }), user: { id: 'u' }, renewable: true });
		await service.initialize('c');
		expect(providers.renew).toHaveBeenCalledWith('c', null);
		expect(user.token).toBe(renewed);
		expect(saved()).toEqual({ user: { id: 'u' }, renewable: true });
	});

	it('never keeps a renewal key or a token in storage', async () => {
		await service.signedIn('c', token({ userId: 'u', exp: now() + 3600 }), { id: 'u' }, renewalExpiresAt);
		expect(saved()).toEqual({ user: { id: 'u' }, renewable: true });
		user.token = null;
		service._latest = null;
		await service._renewOnce('c');
		expect(user.token).toBe(renewed);
		expect(JSON.stringify(saved())).not.toMatch(/renewal"|token/);
	});

	it('trades a key kept in storage by an earlier version for the cookie, once, and drops it from storage on load', async () => {
		keep({ token: token({ exp: now() - 10 }), user: { id: 'u' }, renewal: 'key1' });
		const renew = providers.renew;
		providers.renew = vi.fn(async (correlationId, renewal) => {
			expect(saved().renewal).toBeUndefined();
			return renew(correlationId, renewal);
		});
		await service.initialize('c');
		expect(providers.renew).toHaveBeenCalledWith('c', 'key1');
		expect(user.token).toBe(renewed);
		expect(saved()).toEqual({ user: { id: 'u' }, renewable: true });

		await service._renewOnce('c');
		expect(providers.renew).toHaveBeenLastCalledWith('c', null);
	});

	it('trades a stored key at once even while its token still works', async () => {
		const current = token({ userId: 'u', exp: now() + 3600 });
		keep({ token: current, user: { id: 'u' }, renewal: 'key1' });
		await service.initialize('c');
		expect(providers.renew).toHaveBeenCalledWith('c', 'key1');
		expect(user.token).toBe(renewed);
	});

	it('keeps a still working sign-in when the stored key is refused', async () => {
		const current = token({ userId: 'u', exp: now() + 3600 });
		keep({ token: current, user: { id: 'u' }, renewal: 'key1' });
		providers.renew = vi.fn(async () => ({ success: false }));
		await service.initialize('c');
		expect(user.token).toBe(current);
		expect(user.resetUser).not.toHaveBeenCalled();
		expect(service._legacyRenewal).toBeNull();
	});

	it('forgets an expired sign-in whose key is refused', async () => {
		providers.renew = vi.fn(async () => ({ success: false }));
		keep({ token: token({ exp: now() - 10 }), user: { id: 'u' }, renewable: true });
		await service.initialize('c');
		expect(user.token).toBeNull();
		expect(saved()).toBeNull();
		expect(user.setAuthCompleted).toHaveBeenCalledWith('c', true);
	});

	it('renews five minutes before the token expires', async () => {
		vi.useFakeTimers();
		await service.signedIn('c', token({ userId: 'u', exp: now() + 3600 }), { id: 'u' }, renewalExpiresAt);
		await vi.advanceTimersByTimeAsync((55 * 60 * 1000) - 1000);
		expect(providers.renew).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2000);
		expect(providers.renew).toHaveBeenCalledWith(expect.anything(), null);
		expect(user.token).toBe(renewed);
		expect(saved().renewable).toBe(true);
	});

	it('does not schedule a renewal for a sign-in without a renewal cookie', async () => {
		vi.useFakeTimers();
		await service.signedIn('c', token({ userId: 'u', exp: now() + 3600 }), { id: 'u' });
		await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
		expect(providers.renew).not.toHaveBeenCalled();
	});

	it('keeps the sign-in and tries again when the server is out of reach', async () => {
		vi.useFakeTimers();
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		const current = token({ userId: 'u', exp: now() + 120 });
		await service.signedIn('c', current, { id: 'u' }, renewalExpiresAt);
		await vi.advanceTimersByTimeAsync(1);
		expect(providers.renew).toHaveBeenCalledTimes(1);
		expect(user.token).toBe(current);
		await vi.advanceTimersByTimeAsync(60 * 1000);
		expect(providers.renew).toHaveBeenCalledTimes(2);
	});

	it('keeps an expired sign-in and a stored key when the server is out of reach, and trades it once it answers', async () => {
		vi.useFakeTimers();
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		const expired = token({ userId: 'u', exp: now() - 10 });
		keep({ token: expired, user: { id: 'u' }, renewal: 'key1' });
		await service.initialize('c');
		// the user stays signed in, but the expired token is not sent
		expect(user.token).toBeNull();
		expect(user.setUser).toHaveBeenCalledWith('c', { id: 'u' });
		expect(user.setLoggedIn).toHaveBeenCalledWith('c', true);
		expect(saved()).toEqual({ user: { id: 'u' }, renewable: true });
		expect(user.resetUser).not.toHaveBeenCalled();

		await service.refreshToken('c');
		expect(user.resetUser).not.toHaveBeenCalled();

		providers.renew = vi.fn(async () => ({ success: true, results: { token: renewed, user: { id: 'u' }, renewalExpiresAt } }));
		await vi.advanceTimersByTimeAsync(60 * 1000);
		expect(providers.renew).toHaveBeenCalledWith(expect.anything(), 'key1');
		expect(user.token).toBe(renewed);
		expect(service._legacyRenewal).toBeNull();
	});

	it('keeps the sign-in when the timer finds the token expired and the server out of reach', async () => {
		vi.useFakeTimers();
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		await service.signedIn('c', token({ userId: 'u', exp: now() + 1 }), { id: 'u' }, renewalExpiresAt);
		await vi.advanceTimersByTimeAsync(2000);
		expect(providers.renew).toHaveBeenCalled();
		expect(user.resetUser).not.toHaveBeenCalled();
		expect(saved().renewable).toBe(true);
	});

	it('renews when the page wakes up or comes back online with the token due', async () => {
		const listeners = {};
		globalThis.window.addEventListener = (type, listener) => (listeners[type] = listener);
		globalThis.document = { visibilityState: 'visible', addEventListener: (type, listener) => (listeners[type] = listener) };
		try {
			await service.initialize('c');
			await service.signedIn('c', token({ userId: 'u', exp: now() + 3600 }), { id: 'u' }, renewalExpiresAt);
			await listeners.visibilitychange();
			expect(providers.renew).not.toHaveBeenCalled();

			hold(token({ userId: 'u', exp: now() - 10 }));
			await listeners.visibilitychange();
			expect(providers.renew).toHaveBeenCalledTimes(1);
			expect(user.token).toBe(renewed);

			hold(token({ userId: 'u', exp: now() + 60 }));
			await listeners.online();
			expect(providers.renew).toHaveBeenCalledTimes(2);
		}
		finally {
			delete globalThis.document;
		}
	});

	it('takes the sign-in another tab already renewed, without renewing again', async () => {
		await service.signedIn('c', token({ userId: 'u', exp: now() + 60 }), { id: 'u' }, renewalExpiresAt);
		shared(renewed);
		expect(await service._renew('c')).toBe(true);
		expect(providers.renew).not.toHaveBeenCalled();
		expect(user.token).toBe(renewed);
	});

	it('takes the sign-in from the other tab when it renewed first', async () => {
		await service.signedIn('c', token({ userId: 'u', exp: now() + 60 }), { id: 'u' }, renewalExpiresAt);
		providers.renew = vi.fn(async () => {
			shared(renewed);
			return { success: false };
		});
		expect(await service._renew('c')).toBe(true);
		expect(user.token).toBe(renewed);
	});

	it('waits for the tab that renewed first to save the new sign-in', async () => {
		service._raceWaitMs = 2000;
		await service.signedIn('c', token({ userId: 'u', exp: now() - 10 }), { id: 'u' }, renewalExpiresAt);
		providers.renew = vi.fn(async () => {
			setTimeout(() => shared(renewed), 400);
			return { success: false };
		});
		expect(await service._renew('c')).toBe(true);
		expect(user.token).toBe(renewed);
	});

	it('does not erase another tab\'s new sign-in when its own renewal is refused', async () => {
		hold(token({ exp: now() - 10 }));
		providers.renew = vi.fn(async () => ({ success: false }));
		const renew = service._renewOnce.bind(service);
		service._renewOnce = async (correlationId) => {
			const answer = await renew(correlationId);
			shared(renewed);
			return answer;
		};
		await service._renewOrSignOut('c');
		expect(user.resetUser).not.toHaveBeenCalled();
		expect(user.token).toBe(renewed);
	});

	it('renews once when asked twice at the same time', async () => {
		keep({ token: token({ exp: now() - 10 }), user: { id: 'u' }, renewable: true });
		await Promise.all([ service._renew('c'), service._renew('c') ]);
		expect(providers.renew).toHaveBeenCalledTimes(1);
	});

	it('renews one tab at a time through a Web Lock named for the app\'s storage', async () => {
		const request = vi.fn(async (name, work) => await work());
		vi.stubGlobal('navigator', { locks: { request } });
		try {
			keep({ token: token({ exp: now() - 10 }), user: { id: 'u' }, renewable: true });
			expect(await service._renew('c')).toBe(true);
			expect(request).toHaveBeenCalledWith('thzero.auth.renew', expect.any(Function));
		}
		finally {
			vi.unstubAllGlobals();
		}
	});

	it('renews an expired token when asked to refresh, and signs out when it cannot', async () => {
		keep({ token: token({ exp: now() - 10 }), user: { id: 'u' }, renewable: true });
		user.token = token({ exp: now() - 10 });
		await service.refreshToken('c');
		expect(user.token).toBe(renewed);

		providers.renew = vi.fn(async () => ({ success: false }));
		hold(token({ exp: now() - 10 }));
		await service.refreshToken('c');
		expect(user.resetUser).toHaveBeenCalled();
	});

	it('renews a token a server refused, though its exp has not passed', async () => {
		hold(token({ userId: 'u', exp: now() + 3600 }));
		await service.refreshToken('c', { id: 'u' }, true);
		expect(providers.renew).toHaveBeenCalled();
		expect(user.token).toBe(renewed);
		expect(user.resetUser).not.toHaveBeenCalled();
	});

	it('signs out when a refused token cannot be renewed, though its exp has not passed', async () => {
		providers.renew = vi.fn(async () => ({ success: false }));
		hold(token({ userId: 'u', exp: now() + 3600 }));
		await service.refreshToken('c', { id: 'u' }, true);
		expect(user.resetUser).toHaveBeenCalled();
		expect(LibraryClientUtility.$navRouter.push).toHaveBeenCalledWith('/');
	});

	it('keeps the sign-in when a refused token cannot be renewed because the server is out of reach', async () => {
		vi.useFakeTimers();
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		hold(token({ userId: 'u', exp: now() + 3600 }));
		await service.refreshToken('c', { id: 'u' }, true);
		expect(user.resetUser).not.toHaveBeenCalled();
	});

	it('does not renew a token that has not expired unless forced', async () => {
		hold(token({ userId: 'u', exp: now() + 3600 }));
		await service.refreshToken('c');
		expect(providers.renew).not.toHaveBeenCalled();
	});

	it('answers the signed-in user for a refresh after a 401, and none when signed out', async () => {
		expect(await service.getExternalUser()).toBeNull();
		hold(token({ userId: 'u', exp: now() + 3600 }));
		expect(await service.getExternalUser()).toEqual({ id: 'u' });
	});

	it('deletes the key and its cookie on sign-out', async () => {
		await service.signedIn('c', token({ exp: now() + 3600 }), { id: 'u' }, renewalExpiresAt);
		await service.signOut('c');
		expect(providers.revoke).toHaveBeenCalledWith('c');
		expect(saved()).toBeNull();
	});

	it('follows a sign-in and a sign-out in another tab', async () => {
		const channels = installChannels();
		const listeners = [];
		globalThis.window.addEventListener = (type, listener) => ((type === 'storage') ? listeners.push(listener) : null);
		await service.initialize('c');
		const other = tab();

		await other.signedIn('c', renewed, { id: 'u' }, renewalExpiresAt);
		await channels.settle();
		expect(user.token).toBe(renewed);

		localStorage.removeItem('thzero.auth');
		await listeners[0]({ key: 'thzero.auth' });
		expect(user.token).toBeNull();
	});

	it('takes the token an open tab has, without renewing', async () => {
		const channels = installChannels();
		const other = tab();
		other._watch();
		const jwt = token({ userId: 'u', exp: now() + 3600 });
		await other.signedIn('c', jwt, { id: 'u' }, renewalExpiresAt);

		await service.initialize('c');
		await channels.settle();

		expect(user.token).toBe(jwt);
		expect(providers.renew).not.toHaveBeenCalled();
	});

	it('renews on a new visit when no open tab answers', async () => {
		installChannels();
		keep({ user: { id: 'u' }, renewable: true });
		service._askWaitMs = 10;

		await service.initialize('c');

		expect(providers.renew).toHaveBeenCalledTimes(1);
		expect(user.token).toBe(renewed);
	});

	it('shares a renewal with the other tabs, which keep the newest token', async () => {
		const channels = installChannels();
		const older = token({ userId: 'u', exp: now() + 600 });
		await service.signedIn('c', older, { id: 'u' }, renewalExpiresAt);
		const other = tab();
		other._watch();
		await other._onMessage({ type: 'token', token: older, user: { id: 'u' } });

		await service._renewOnce('c');
		await channels.settle();
		expect(other.token).toBe(renewed);

		await other._onMessage({ type: 'token', token: older, user: { id: 'u' } });
		expect(other.token).toBe(renewed);
	});

	it('does not take another tab\'s token once signed out', async () => {
		installChannels();
		await service._onMessage({ type: 'token', token: renewed, user: { id: 'u' } });
		expect(user.setTokenResult).not.toHaveBeenCalled();
	});

	// it reset the user, but left the page where it was and never said so on the auth event
	it('signs this tab out fully when another tab signs out', async () => {
		const listeners = [];
		globalThis.window.addEventListener = (type, listener) => ((type === 'storage') ? listeners.push(listener) : null);
		await service.initialize('c');
		await service.signedIn('c', token({ exp: now() + 3600 }), { id: 'u' }, renewalExpiresAt);
		service._serviceEvent.emit.mockClear();

		localStorage.removeItem('thzero.auth');
		const removeItem = vi.spyOn(localStorage, 'removeItem');
		await listeners[0]({ key: 'thzero.auth' });

		expect(user.token).toBeNull();
		expect(service._serviceEvent.emit).toHaveBeenCalledWith(expect.any(String), false);
		expect(LibraryClientUtility.$navRouter.push).toHaveBeenCalledWith('/');
		// storage is the other tab's, and already clear
		expect(removeItem).not.toHaveBeenCalledWith('thzero.auth');
	});

	it('signs out a tab showing a saved user when another tab signs out', async () => {
		vi.useFakeTimers();
		const listeners = [];
		globalThis.window.addEventListener = (type, listener) => ((type === 'storage') ? listeners.push(listener) : null);
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		keep({ token: token({ userId: 'u', exp: now() - 10 }), user: { id: 'u' }, renewable: true });
		await service.initialize('c');

		localStorage.removeItem('thzero.auth');
		await listeners[0]({ key: 'thzero.auth' });

		expect(user.resetUser).toHaveBeenCalled();
		expect(LibraryClientUtility.$navRouter.push).toHaveBeenCalledWith('/');
	});

	it('shows the saved user without its expired token, once, while the server is out of reach', async () => {
		vi.useFakeTimers();
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		keep({ token: token({ userId: 'u', exp: now() - 10 }), user: { id: 'u' }, renewable: true });

		await service.initialize('c');
		await vi.advanceTimersByTimeAsync(3 * 60 * 1000);

		expect(providers.renew).toHaveBeenCalledTimes(4);
		expect(user.setTokenResult).not.toHaveBeenCalled();
		expect(user.setUser).toHaveBeenCalledTimes(1);
		expect(await service.isAuthenticated()).toBe(false);
	});

	it('signs out a saved user once the server answers and refuses the key', async () => {
		vi.useFakeTimers();
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		keep({ token: token({ userId: 'u', exp: now() - 10 }), user: { id: 'u' }, renewable: true });
		await service.initialize('c');

		providers.renew = vi.fn(async () => ({ success: false }));
		await vi.advanceTimersByTimeAsync(60 * 1000);

		expect(user.resetUser).toHaveBeenCalled();
		expect(saved()).toBeNull();
	});

	it('still applies a saved token that works when the server is out of reach', async () => {
		providers.renew = vi.fn(async () => ({ success: false, unreachable: true }));
		const current = token({ userId: 'u', exp: now() + 3600 });
		keep({ token: current, user: { id: 'u' }, renewal: 'key1' });

		await service.initialize('c');

		expect(user.token).toBe(current);
	});
});

describe('ServerTokenAuthService sign-out revoke', () => {
	let providers;

	const pending = () => localStorage.getItem('thzero.auth.revoke') !== null;

	beforeEach(() => {
		providers = {
			renew: vi.fn(async () => ({ success: false })),
			revoke: vi.fn(async () => ({ success: true }))
		};
		service._injector = { getService: (key) => (key === Constants.InjectorKeys.SERVICE_AUTH_PROVIDERS ? providers : null) };
		service._revokeRetryMs = 0;
		service._logger = { warn: vi.fn() };
	});

	it('answers the revoke and leaves nothing pending when it works', async () => {
		const response = await service.signOut('c');

		expect(response.success).toBe(true);
		expect(providers.revoke).toHaveBeenCalledTimes(1);
		expect(pending()).toBe(false);
	});

	// the result was ignored: a failed revoke left the key working, silently
	it('tries again while the server is out of reach, then leaves it for the next visit', async () => {
		providers.revoke = vi.fn(async () => ({ success: false, unreachable: true }));

		const response = await service.signOut('c');

		expect(response.success).toBe(false);
		expect(providers.revoke).toHaveBeenCalledTimes(3);
		expect(pending()).toBe(true);
		expect(service._logger.warn).toHaveBeenCalled();
	});

	it('does not retry a refused revoke, but leaves it for the next visit', async () => {
		providers.revoke = vi.fn(async () => ({ success: false }));

		await service.signOut('c');

		expect(providers.revoke).toHaveBeenCalledTimes(1);
		expect(pending()).toBe(true);
	});

	it('revokes on the next visit, before anything else', async () => {
		providers.revoke = vi.fn(async () => ({ success: false, unreachable: true }));
		await service.signOut('c');

		const next = new ServerTokenAuthService();
		next._serviceUser = user;
		next._serviceEvent = { emit: vi.fn() };
		next._injector = service._injector;
		providers.revoke = vi.fn(async () => ({ success: true }));
		await next.initialize('c');

		expect(providers.revoke).toHaveBeenCalledTimes(1);
		expect(providers.renew).not.toHaveBeenCalled();
		expect(pending()).toBe(false);
	});

	it('drops a pending revoke on a new sign-in, whose cookie replaced the old key', async () => {
		providers.revoke = vi.fn(async () => ({ success: false }));
		await service.signOut('c');

		await service.signedIn('c', token({ exp: now() + 3600 }), { id: 'u' });

		expect(pending()).toBe(false);
	});
});

describe('ServerTokenAuthService storage key', () => {
	const backends = {};

	beforeEach(() => {
		service._config = { getBackend: (correlationId, key) => backends[key] ?? null };
	});

	afterEach(() => {
		delete backends.auth;
	});

	it('uses the storageKey of the auth backend in the config', async () => {
		backends.auth = { key: 'auth', baseUrl: 'https://auth.example.com/api/v1/', storageKey: 'my-app.auth' };
		await service.signedIn('c', token({ exp: now() + 3600 }), { id: 'u' });
		expect(localStorage.getItem('my-app.auth')).not.toBeNull();
	});

	it('makes a key from the auth backend\'s baseUrl when the config has none', () => {
		backends.auth = { key: 'auth', baseUrl: '/api/v1/' };
		expect(service._storageKey()).toBe('thzero.auth@https://example.com/api/v1/');
		backends.auth = { key: 'auth', baseUrl: 'http://192.168.3.17:9910/api/v1/' };
		expect(service._storageKey()).toBe('thzero.auth@http://192.168.3.17:9910/api/v1/');
		backends.auth = { key: 'auth', baseUrl: 'http://[bad' };
		expect(service._storageKey()).toBe('thzero.auth@http://[bad');
	});

	it('uses the backend the sign-in service names', () => {
		backends.login = { key: 'login', storageKey: 'login.auth' };
		service._injector = { getService: (key) => (key === Constants.InjectorKeys.SERVICE_AUTH_PROVIDERS ? { _backendKey: () => 'login' } : null) };
		expect(service._storageKey()).toBe('login.auth');
		delete backends.login;
	});

	it('picks up a sign-in kept under the old shared key, once', async () => {
		backends.auth = { key: 'auth', storageKey: 'my-app.auth' };
		const jwt = token({ userId: 'u', exp: now() + 3600 });
		localStorage.setItem('thzero.auth', JSON.stringify({ token: jwt, user: { id: 'u' } }));
		await service.initialize('c');
		expect(user.token).toBe(jwt);
		expect(localStorage.getItem('thzero.auth')).toBeNull();
		expect(JSON.parse(localStorage.getItem('my-app.auth'))).toEqual({ user: { id: 'u' } });
	});

	it('leaves the old shared key alone when the app already has its own sign-in', async () => {
		backends.auth = { key: 'auth', storageKey: 'my-app.auth' };
		const mine = token({ userId: 'me', exp: now() + 3600 });
		localStorage.setItem('my-app.auth', JSON.stringify({ token: mine, user: { id: 'me' } }));
		localStorage.setItem('thzero.auth', JSON.stringify({ token: token({ userId: 'other', exp: now() + 3600 }), user: { id: 'other' } }));
		await service.initialize('c');
		expect(user.token).toBe(mine);
		expect(localStorage.getItem('thzero.auth')).not.toBeNull();
	});

	it('keeps going when storage is blocked', async () => {
		backends.auth = { key: 'auth', storageKey: 'my-app.auth' };
		localStorage.getItem = () => { throw new Error('blocked'); };
		await service.initialize('c');
		expect(user.setAuthCompleted).toHaveBeenCalledWith('c', true);
	});
});
