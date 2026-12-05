# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.19.x | Yes |
| Older | No |

Only the latest minor release receives security fixes. Upgrade before reporting.

## Reporting a vulnerability

Do not open a public issue for a security problem.

Report it privately through [GitHub security advisories](https://github.com/thzero/library_client_auth_providers/security/advisories/new). Include:

- the version of `@thzero/library_client_auth_providers` affected
- a description of the problem and its impact
- steps or code to reproduce it

You should get an acknowledgment within 7 days. Once a fix is released the advisory is published with credit to the reporter, unless you ask otherwise.

## Deployment notes

- The signed in user is kept in `localStorage` under `thzero.auth@<auth baseUrl>`, or the `auth` backend's `storageKey` when set, with a note that the sign-in can be renewed. The access token is kept in memory only and shared between the app's tabs over a `BroadcastChannel`. The renewal key is never stored by the page.
- The renewal key lives in an HttpOnly cookie set by the auth server. Requests to it use `credentials: 'include'`, so the page and the auth server must be same-site, and the server's CORS must list the page's origin.
- Any script running on the origin can use the session. Serve the app with a strict Content Security Policy and do not host untrusted content on the same origin.
- Each renewal key works once and is replaced on every renewal. Signing out deletes it on the auth server and clears the cookie.
- Steam and Discord sign in check a random state kept in `sessionStorage`, so sign in fails when `sessionStorage` is blocked. Upgrade `library_server_auth_providers` with or before this package; the Steam flow requires the matching state on both sides.
- Requests to the auth server time out after 30 seconds unless the backend config sets `timeout`. Use an `https` `baseUrl`.
