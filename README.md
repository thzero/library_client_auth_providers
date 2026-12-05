![GitHub package.json version](https://img.shields.io/github/package-json/v/thzero/library_client_auth_providers)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

# library_client_auth_providers

Browser sign-in through outside providers for [@thzero/library_client](https://github.com/thzero/library_client) apps, proved to the app's own auth server, which answers with its own token.

- **Google**, through Firebase Auth: a popup, by [@thzero/library_client_firebase](https://github.com/thzero/library_client_firebase)'s `FirebaseProofService`.
- **Steam**, through OpenID 2.0: a trip to Steam's sign-in page and back to a return page in the app, with a `state` (added to the return address) the return page checks.
- **Discord**, through OAuth2: a trip to Discord's authorize page and back, with a `state` the return page checks and a PKCE (S256) code challenge. The proof carries the code verifier, which the auth server sends to Discord with the code; it needs @thzero/library_server_auth_providers with PKCE.

The auth server checks each proof; [@thzero/library_server_auth_providers](https://github.com/thzero/library_server_auth_providers) has the checks. The same proofs link another sign-in to the signed-in account, and merge two accounts once the player confirms.

| Service | What it does |
| --- | --- |
| `service/index.js` (`AuthProvidersService`) | Starts a sign-in or a link, reads what a provider sent back (`takeReturn`), posts the proof to the auth server, and keeps the sign-in it answers with. |
| `service/auth.js` (`ServerTokenAuthService`) | The session: the auth server's token, in memory in the store (the REST services send it from there), and the user in `localStorage`, renewed with the auth server's renewal cookie so the player stays signed in. Inject it as the app's auth service. |

## Requirements

### Installation

[![NPM](https://nodei.co/npm/@thzero/library_client_auth_providers.png?compact=true)](https://npmjs.org/package/@thzero/library_client_auth_providers)

`@thzero/library_client_firebase` is an optional peer: install it only when the app offers Google.

## Usage

Subclass both for the app's storage and server, and inject them in the services boot:

```js
import AuthProvidersService from '@thzero/library_client_auth_providers/service/index';
import ServerTokenAuthService from '@thzero/library_client_auth_providers/service/auth';

class AppAuthProvidersService extends AuthProvidersService {
	_storagePrefix() {
		return 'my-app';
	}
}

class AppAuthService extends ServerTokenAuthService {
}
```

The sign-in is kept in `localStorage` under the `auth` backend's `storageKey` in the config, or, without one, under `thzero.auth@<the backend's baseUrl>`, so apps served from one origin keep their sign-ins apart. A sign-in kept under `thzero.auth`, the key every app shared before, is moved to the app's key on the first visit after upgrading. Overriding `_storageKey` still works.

```js
import FirebaseProofService from '@thzero/library_client_firebase/service/proof';

import AuthProvidersConstants from '@thzero/library_client_auth_providers/constants';

_initialize() {
	super._initialize();

	// Google: the Firebase library's popup, as a one-time proof.
	this._injectService(AuthProvidersConstants.InjectorKeys.SERVICE_AUTH_FIREBASE_PROOF, new FirebaseProofService());
	this._injectService(AuthProvidersConstants.InjectorKeys.SERVICE_AUTH_PROVIDERS, new AppAuthProvidersService());
}

_initializeAuth() {
	return new AppAuthService();
}
```

Google is offered once `FirebaseProofService` is injected and `external.firebase` is filled in.

Then:

- **Sign-in page:** list `providers()`, and call `start(correlationId, id)`. Google is done when it resolves; Steam and Discord leave the page.
- **Return pages** (one each for Steam and Discord): `takeReturn(provider, route.query)` answers `{ intent, proof, cancelled }`. For `intent === 'signIn'`, call `signInWith(correlationId, proof)`; for `'link'`, call `link(correlationId, proof)`.
- **Account page:** `account()`, `startLink(correlationId, id)`, `unlink(correlationId, type, id)`, and `confirmLink(correlationId, ticket)` when `link` answers `{ status: 'conflict', ticket }`.
- Call the auth service's `initialize(correlationId)` once the store exists, to pick up a sign-in from an earlier visit.

### Staying signed in

The auth server ([@thzero/library_server_auth_providers](https://github.com/thzero/library_server_auth_providers)' `RenewalsService` and `RenewalCookie`) sets the renewal key as an HttpOnly cookie with a sign-in, and answers `renewalExpiresAt` beside the token. The page never sees the key and never stores it: `ServerTokenAuthService` notes only that the sign-in can be renewed, and renews five minutes before the token expires, or on a later visit after it has (`users/renewal`), the browser sending the cookie. It finds `AuthProvidersService` under `SERVICE_AUTH_PROVIDERS` for that. Every post to the auth server is made with `credentials: 'include'`, so an auth server on another origin (a dev server on another port) can set and read the cookie; its CORS must allow the page's origin with credentials.

Each key works once. The cookie is the browser's, so every tab sends the newest, and tabs share the new token through a `BroadcastChannel`: one tab's renewal or sign-in reaches the others, and a sign-out reaches them through `localStorage`. The token is never written to storage; a new tab asks the open tabs for it, and renews when none answers. Tabs renew one at a time (a Web Lock, where the browser has them), and a tab whose renewal is refused because another tab just renewed waits a few seconds for that tab's new sign-in and takes it, rather than signing out and erasing it for every tab. When the server can't be reached, or fails (anything but a 401 or 403), the sign-in is kept, even past the token's expiry, and the renewal is tried again every minute; the server answers a retry whose first answer was lost. Only a refused key signs the player out. The renewal is also tried when the page becomes visible again or the network comes back, if the token is within five minutes of expiring, since a timer can fire late or not at all while the computer sleeps. Signing out deletes the key and its cookie on the server (`users/renewal/signOut`). Without a renewal cookie the sign-in lasts until the token expires, and only while a tab of the app stays open.

A renewal key an earlier version kept in `localStorage` is taken out of storage on the first visit after upgrading, and traded for a cookie at once (posted once, in the body). A token an earlier version kept there is taken out too, and used for that visit while it lasts.

## Configuration

The providers read the app config's `external` section; a provider is offered once its entry is filled in. Return URLs that are paths are on the address the page is served from.

```json
"external": {
	"firebase": { "apiKey": "...", "authDomain": "...", "projectId": "...", "appId": "..." },
	"steam": { "returnUrl": "/auth/steam" },
	"discord": { "clientId": "<application id>", "returnUrl": "/auth/discord" }
}
```

The auth server is the `backend` entry keyed `auth` (`_backendKey`), with its `baseUrl`, `apiKey`, and optionally `storageKey`, where the sign-in is kept in `localStorage`. Its routes default to the ones `_paths` lists (`users/steam/verify`, `users/link`, `users/renewal`, ...); override `_paths` for others.

```json
"backend": [
	{ "key": "auth", "baseUrl": "https://auth.example.com/api/v1/", "apiKey": "...", "storageKey": "my-app.auth" }
]
```

The auth server's own config must match: Steam's `steam.returnUrl` (without the `state` the client adds) and Discord's `discord.redirectUrl` are the full addresses of the same return pages.

## Tests

```
npm test
```

## License

[MIT](license.md)
