import LibraryClientConstants from '@thzero/library_client/constants';
import LibraryClientUtility from '@thzero/library_client/utility/index';
import LibraryCommonUtility from '@thzero/library_common/utility/index';

import BaseAuthService from '@thzero/library_client/service/auth/index';

import Constants from '../constants';

// How long before the token expires it's renewed, and how long to wait before trying again when a
// renewal couldn't reach the server.
const RENEW_BEFORE_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
// How long a tab whose renewal was refused waits for another tab that renewed first to save the
// new sign-in, before it gives up on the sign-in.
const RACE_WAIT_MS = 3000;
const RACE_STEP_MS = 250;
// A sign-out's revoke is tried this many times, this far apart, before it's left for the next visit.
const REVOKE_ATTEMPTS = 3;
const REVOKE_RETRY_MS = 1000;
// How long a new tab waits for an open tab to share its token before renewing.
const ASK_WAIT_MS = 200;
// Where every app kept its sign-in before the storage key was the app's own.
const LEGACY_STORAGE_KEY = 'thzero.auth';

// The browser's session with the app's own auth server. A sign-in (AuthProvidersService: Google,
// Steam, Discord) proves the player to the auth server, which answers with its own short-lived JWT
// and the user, and sets a renewal key as an HttpOnly cookie the page never sees; signedIn() keeps
// the token in memory only, in the store (the REST services send the token from there), and keeps
// the user in localStorage, with a note that the sign-in can be renewed.
// Renewal: a few minutes before the JWT expires, or on a later visit, the browser trades the cookie
// for a new JWT and cookie (AuthProvidersService.renew, injected as SERVICE_AUTH_PROVIDERS), so the
// player stays signed in until the key goes unused for its lifetime (the auth server's, 30 days by
// default). Each key works once; the cookie is the browser's, so every tab sends the newest, and
// tabs share the new token through a BroadcastChannel. A new tab asks the open tabs for the token
// before renewing. Tabs renew one at a time (a Web Lock), and a tab that still loses the race takes
// the other tab's new sign-in rather than signing out, which would erase it for every tab. Signing
// out deletes the key and its cookie on the server.
// A renewal the server didn't answer (out of reach, or failing) keeps the sign-in and tries again
// every minute; only a refused key signs the player out.
// Without a renewal key (an auth server that doesn't issue them), the sign-in lasts until the JWT
// expires, and only while a tab of the app stays open.
// Inject it as the app's auth service. Call initialize() once the store exists, to pick up a
// sign-in from an earlier visit. The sign-in is kept under the auth backend's storageKey in the
// config, or else a key made from its baseUrl (_storageKey). Override _signInRoute for the app's
// sign-in page, and _setUser when the store's setUser doesn't suit the app's user.
class ServerTokenAuthService extends BaseAuthService {
	constructor() {
		super();

		this._serviceStore = null;
		this._legacyRenewal = null;
		this._renewing = null;
		this._timer = null;
		this._watching = false;
		this._raceWaitMs = RACE_WAIT_MS;
		this._showingSaved = false;
		this._revokeRetryMs = REVOKE_RETRY_MS;
		this._askWaitMs = ASK_WAIT_MS;
		this._channel = null;
		this._answered = null;
		this._latest = null;
		// The token a server refused (a 401): taken as expired whatever its exp says (_expired).
		this._refused = null;
	}

	async init(injector) {
		await super.init(injector);

		this._serviceStore = this._injector.getService(LibraryClientConstants.InjectorKeys.SERVICE_STORE);
	}

	// Picks up a sign-in from an earlier visit: the token of an open tab while it lasts, else renewed
	// while the key still works.
	async initialize(correlationId) {
		this._watch();
		this._migrate();
		if (this._revokePending())
			await this._revoke(correlationId);

		const saved = this._load();
		if (saved)
			await this._askOthers();
		const latest = this._latest;
		if (saved && latest?.token && !this._expired(latest.token)) {
			await this._apply(correlationId, latest.token, latest.user ?? saved.user);
			this._schedule(latest.token);
			if (this._legacyRenewal)
				await this._renew(correlationId);
			return;
		}
		if (this._renewable(saved) && await this._renew(correlationId))
			return;
		if (await this._takeNewer(correlationId))
			return;

		this._save(null);
		await this._serviceUser.setAuthCompleted(correlationId, true);
	}

	async isAuthenticated() {
		const token = this.token;
		return !!token && !this._expired(token);
	}

	// The signed-in user, or null: RestCommunicationService refreshes after a 401 only for one.
	async getExternalUser() {
		if (!this.token && !this._showingSaved)
			return null;
		return this._latest?.user ?? this._load()?.user ?? null;
	}

	// Renews an expired token when it can, and signs out when it can't. [forceRefresh]: a server
	// refused the token (a 401), so it's expired whatever its exp says; without that a refused token
	// whose exp hadn't passed was kept, and every request went on being refused. When the auth
	// server can't be reached the sign-in's kept and the renewal tried again, as for any expired one.
	async refreshToken(correlationId, user, forceRefresh) {
		if (forceRefresh && this.token)
			this._refused = this.token;
		if (!this.token || !this._expired(this.token))
			return;
		if (await this._renew(correlationId))
			return;
		if (await this._takeNewer(correlationId))
			return;
		await this._signOutHere(correlationId);
	}

	async signIn(correlationId) {
		LibraryClientUtility.$navRouter.push(this._signInRoute());
	}

	// A new sign-in: its token and user, and [renewalExpiresAt] when the auth server set a renewal
	// cookie with it.
	async signedIn(correlationId, token, user, renewalExpiresAt = null) {
		this._legacyRenewal = null;
		this._setRevokePending(false);
		this._save({ user, renewable: !!renewalExpiresAt });
		await this._apply(correlationId, token, user);
		this._share(token, user);
		this._schedule(token);
	}

	// Answers the revoke's response: when it failed, the key still works on the server, and the
	// revoke is tried again on the next visit (initialize).
	async signOut(correlationId) {
		this._legacyRenewal = null;
		await this._signOutHere(correlationId);
		return await this._revoke(correlationId);
	}

	async _apply(correlationId, token, user) {
		this._showingSaved = false;
		this._latest = { token, user };
		await this._serviceUser.setTokenResult(correlationId, { token });
		await this._setUser(correlationId, user);
		await this._serviceUser.setLoggedIn(correlationId, true);
		await this._serviceUser.setAuthCompleted(correlationId, true);
		await this.announceToken(correlationId, user, token);
		this._serviceEvent.emit(LibraryClientConstants.EventKeys.Auth.Auth, true);
	}

	// Shows the saved user while the auth server is out of reach and the saved token has expired:
	// the player stays signed in, and requests go without a token rather than with one the server
	// will refuse. The token comes back with the next renewal.
	async _applyUser(correlationId, user) {
		this._showingSaved = true;
		await this._setUser(correlationId, user);
		await this._serviceUser.setLoggedIn(correlationId, true);
		await this._serviceUser.setAuthCompleted(correlationId, true);
		this._serviceEvent.emit(LibraryClientConstants.EventKeys.Auth.Auth, true);
	}

	// Asks the open tabs for their token, and waits a moment for one to answer (_onMessage).
	_askOthers() {
		if (!this._bus())
			return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(() => this._answered?.(), this._askWaitMs);
			this._answered = () => {
				clearTimeout(timer);
				this._answered = null;
				resolve();
			};
			this._post({ type: 'ask' });
		});
	}

	// The channel the app's tabs share tokens on, where the browser has one.
	_bus() {
		const Channel = globalThis.BroadcastChannel;
		if (!this._channel && Channel) {
			try {
				this._channel = new Channel(this._storageKey());
				this._channel.onmessage = (event) => this._onMessage(event.data);
			}
			catch {
				this._channel = null;
			}
		}
		return this._channel;
	}

	// The auth server's backend config entry, as AuthProvidersService names it.
	_backendKey() {
		return this._providers()?._backendKey?.() ?? 'auth';
	}

	// The token's exp in milliseconds, read without checking the signature (the auth server checks
	// it on every call); 0 when it has none or isn't a JWT.
	_expiresAt(token) {
		try {
			const payload = JSON.parse(atob(String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
			return payload.exp ? (payload.exp * 1000) : 0;
		}
		catch {
			return 0;
		}
	}

	_expired(token) {
		return (!!token && (token === this._refused)) || (this._expiresAt(token) <= Date.now());
	}

	_load() {
		try {
			return JSON.parse(localStorage.getItem(this._storageKey()) ?? 'null');
		}
		catch {
			return null;
		}
	}

	// A sign-in kept by an earlier version: moved from the storage key every app shared to this
	// app's own, and its renewal key and token taken out of storage. The key is kept in memory for
	// the one renewal that trades it for a cookie, and the token for this visit while it lasts.
	_migrate() {
		const key = this._storageKey();
		try {
			if ((key !== LEGACY_STORAGE_KEY) && (localStorage.getItem(key) === null)) {
				const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
				if (legacy !== null) {
					localStorage.setItem(key, legacy);
					localStorage.removeItem(LEGACY_STORAGE_KEY);
				}
			}
		}
		catch {
			return;
		}

		const saved = this._load();
		if (!saved?.renewal && !saved?.token)
			return;
		const { renewal, token, ...rest } = saved;
		if (renewal)
			this._legacyRenewal = String(renewal);
		if (token && !this._expired(token))
			this._latest = { token: String(token), user: rest.user ?? null };
		this._save(renewal ? { ...rest, renewable: true } : rest);
	}

	_nearExpiry(token) {
		return this._expiresAt(token) - Date.now() <= RENEW_BEFORE_MS;
	}

	// A token another tab shared, when it lasts longer than the newest this tab knows: answers a
	// new tab's question (_askOthers), or else is taken here, while the app is signed in. A tab with
	// a working token answers another tab's question with it.
	async _onMessage(data) {
		if (data?.type === 'ask') {
			if (this.token && !this._expired(this.token))
				this._share(this.token, this._latest?.user ?? null);
			return;
		}
		if ((data?.type !== 'token') || !data.token || this._expired(data.token) || !this._load())
			return;
		if (this._latest?.token && (this._expiresAt(data.token) <= this._expiresAt(this._latest.token))) {
			this._answered?.();
			return;
		}

		this._latest = { token: String(data.token), user: data.user ?? null };
		if (this._answered) {
			this._answered();
			return;
		}
		await this._apply(LibraryCommonUtility.correlationId(), this._latest.token, this._latest.user);
		this._schedule(this._latest.token);
	}

	_post(message) {
		try {
			this._bus()?.postMessage(message);
		}
		catch {
			// A closed channel; the other tabs renew for themselves.
		}
	}

	// The sign-in service, which talks to the auth server.
	_providers() {
		return this._injector?.getService(Constants.InjectorKeys.SERVICE_AUTH_PROVIDERS) ?? null;
	}

	_renewable(saved) {
		return !!(saved?.renewable || saved?.renewal);
	}

	// Trades the renewal cookie for a new token and cookie. Answers whether the player is signed in
	// afterwards. One renewal at a time, across tabs too (a Web Lock, where the browser has them);
	// a tab that finds another tab already renewed takes that.
	_renew(correlationId) {
		if (!this._renewing) {
			const locks = (typeof navigator !== 'undefined') ? navigator.locks : null;
			const renew = () => this._renewOnce(correlationId);
			const work = locks?.request ? locks.request(`${this._storageKey()}.renew`, renew) : renew();
			this._renewing = work.finally(() => {
				this._renewing = null;
			});
		}
		return this._renewing;
	}

	async _renewOnce(correlationId) {
		const saved = this._load();
		const latest = this._latest;
		// Another tab renewed since this one last looked: take its sign-in.
		if (saved && latest?.token && (latest.token !== this.token) && !this._nearExpiry(latest.token)) {
			this._legacyRenewal = null;
			await this._apply(correlationId, latest.token, latest.user ?? saved.user);
			this._schedule(latest.token);
			return true;
		}
		const providers = this._providers();
		if (!this._renewable(saved) || !providers)
			return false;

		const response = await providers.renew(correlationId, this._legacyRenewal);
		if (response?.success && response.results?.token) {
			const { token, user } = response.results;
			this._legacyRenewal = null;
			this._save({ user, renewable: true });
			await this._apply(correlationId, token, user);
			this._share(token, user);
			this._schedule(token);
			return true;
		}

		// The server couldn't be reached, or failed: it never said the key was bad, so keep the
		// sign-in, even when the token has run out (a computer waking up before its network, the
		// server restarting), and try again in a minute. Only a refused key ends it.
		if (response?.unreachable) {
			if (!this.token && !this._showingSaved) {
				if (latest?.token && !this._expired(latest.token))
					await this._apply(correlationId, latest.token, latest.user ?? saved.user);
				else if (saved.user)
					await this._applyUser(correlationId, saved.user);
			}
			this._scheduleIn(RETRY_MS);
			return true;
		}
		this._legacyRenewal = null;

		// Refused: another tab may have renewed first, and be about to save the new sign-in.
		if (await this._waitForNewer(correlationId))
			return true;

		// Refused, but the token still works: keep the sign-in while it lasts.
		if (this.token && !this._expired(this.token)) {
			this._scheduleIn(Math.max(0, this._expiresAt(this.token) - Date.now()));
			return true;
		}
		return false;
	}

	// Renews now when the token is close to expiring, as when the page comes back from sleep or the
	// network returns (a timer can fire late or not at all while the computer sleeps).
	async _renewIfDue() {
		if (!this.token || !this._renewable(this._load()) || !this._nearExpiry(this.token))
			return;
		await this._renewOrSignOut(LibraryCommonUtility.correlationId());
	}

	async _renewOrSignOut(correlationId) {
		if (await this._renew(correlationId))
			return;
		if (!this._showingSaved && (!this.token || !this._expired(this.token)))
			return;
		if (await this._takeNewer(correlationId))
			return;
		await this._signOutHere(correlationId);
	}

	// Deletes the renewal key and its cookie on the auth server, trying again while the server is
	// out of reach. A revoke that still failed is noted in storage and tried again on the next
	// visit: until then the key works for anyone using this browser.
	async _revoke(correlationId) {
		const providers = this._providers();
		if (!providers) {
			this._setRevokePending(false);
			return null;
		}

		let response = null;
		for (let attempt = 1; ; attempt++) {
			response = await providers.revoke(correlationId);
			if (response?.success || !response?.unreachable || (attempt >= REVOKE_ATTEMPTS))
				break;
			await new Promise((resolve) => setTimeout(resolve, this._revokeRetryMs));
		}

		const failed = !response?.success;
		this._setRevokePending(failed);
		if (failed)
			this._logger?.warn('ServerTokenAuthService', '_revoke', 'The sign-in server did not delete the renewal key; trying again on the next visit.', null, correlationId);
		return response;
	}

	_revokeKey() {
		return `${this._storageKey()}.revoke`;
	}

	_revokePending() {
		try {
			return localStorage.getItem(this._revokeKey()) !== null;
		}
		catch {
			return false;
		}
	}

	_save(value) {
		try {
			if (value)
				localStorage.setItem(this._storageKey(), JSON.stringify(value));
			else
				localStorage.removeItem(this._storageKey());
		}
		catch {
			// Private windows can refuse storage; the sign-in still lasts for this visit.
		}
	}

	// Renews a few minutes before [token] expires, when the sign-in can be renewed.
	_schedule(token) {
		if (!this._renewable(this._load())) {
			this._unschedule();
			return;
		}
		this._scheduleIn(Math.max(0, this._expiresAt(token) - Date.now() - RENEW_BEFORE_MS));
	}

	_share(token, user) {
		this._post({ type: 'token', token, user });
	}

	_scheduleIn(ms) {
		this._unschedule();
		if (typeof setTimeout === 'undefined')
			return;
		this._timer = setTimeout(async () => {
			this._timer = null;
			await this._renewOrSignOut(LibraryCommonUtility.correlationId());
		}, ms);
	}

	_setRevokePending(pending) {
		try {
			if (pending)
				localStorage.setItem(this._revokeKey(), String(Date.now()));
			else
				localStorage.removeItem(this._revokeKey());
		}
		catch {
			// Private windows can refuse storage; the revoke is then not tried again.
		}
	}

	async _setUser(correlationId, user) {
		await this._serviceUser.setUser(correlationId, user);
	}

	_signInRoute() {
		return '/auth';
	}

	// Signs out of this browser only (the key, if any, is the caller's to delete). [save] is false
	// when another tab signed out, and storage is already clear.
	async _signOutHere(correlationId, save = true) {
		this._unschedule();
		this._showingSaved = false;
		this._latest = null;
		if (save)
			this._save(null);
		await this._serviceUser.resetUser(correlationId);
		await this._serviceUser.setAuthCompleted(correlationId, true);
		this._serviceEvent.emit(LibraryClientConstants.EventKeys.Auth.Auth, false);
		LibraryClientUtility.$navRouter.push('/');
	}

	// Where the sign-in is kept between visits: the auth backend's storageKey, or else one made from
	// its baseUrl, so apps served from one origin keep their sign-ins apart.
	_storageKey() {
		const backend = this._config?.getBackend(null, this._backendKey());
		if (!backend)
			return LEGACY_STORAGE_KEY;
		if (backend.storageKey)
			return String(backend.storageKey);
		let baseUrl = String(backend.baseUrl ?? '');
		try {
			baseUrl = new URL(baseUrl, window.location.origin).href;
		}
		catch {
			// Not a url this page can resolve; the text still tells the auth servers apart.
		}
		return `${LEGACY_STORAGE_KEY}@${baseUrl}`;
	}

	// Takes the sign-in another tab shared: a token other than this tab's that still works. Answers
	// whether it did.
	async _takeNewer(correlationId) {
		const latest = this._latest;
		if (!latest?.token || (latest.token === this.token) || this._expired(latest.token))
			return false;
		await this._apply(correlationId, latest.token, latest.user ?? this._load()?.user);
		this._schedule(latest.token);
		return true;
	}

	_unschedule() {
		if (this._timer) {
			clearTimeout(this._timer);
			this._timer = null;
		}
	}

	// Waits a few seconds for another tab's sign-in (_takeNewer). Answers whether one came.
	async _waitForNewer(correlationId) {
		const until = Date.now() + this._raceWaitMs;
		for (;;) {
			if (await this._takeNewer(correlationId))
				return true;
			if (Date.now() >= until)
				return false;
			await new Promise((resolve) => setTimeout(resolve, RACE_STEP_MS));
		}
	}

	// Follows the other tabs: a sign-in or renewal there is taken here (_onMessage), and a sign-out
	// there signs this tab out too. Also renews when the page wakes up or the network comes back.
	_watch() {
		this._bus();
		if (this._watching || (typeof window === 'undefined') || !window.addEventListener)
			return;
		this._watching = true;
		window.addEventListener('storage', async (event) => {
			if (event.key !== this._storageKey())
				return;
			if (!this._load() && (this.token || this._showingSaved))
				await this._signOutHere(LibraryCommonUtility.correlationId(), false);
		});
		// Back from sleep, or back online: renew when it's due.
		window.addEventListener('online', () => this._renewIfDue());
		if ((typeof document !== 'undefined') && document.addEventListener) {
			document.addEventListener('visibilitychange', () => ((document.visibilityState === 'visible') ? this._renewIfDue() : null));
		}
	}
}

export default ServerTokenAuthService;
