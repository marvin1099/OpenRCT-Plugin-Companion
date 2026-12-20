# OpenRCT Plugin Companion

[Codeberg](https://codeberg.org/marvin1099/OpenRCT-Plugin-Companion) ·
[GitHub](https://github.com/marvin1099/OpenRCT-Plugin-Companion) ·
[Release notes](CHANGELOG.md)

An in-game OpenRCT2 companion for the local Python
[OpenRCT-Plugin-Manager](https://codeberg.org/marvin1099/OpenRCT-Plugin-Manager)
server (also mirrored on
[GitHub](https://github.com/marvin1099/OpenRCT-Plugin-Manager)). The manager
provides the CLI and localhost helper; the companion is only the in-game UI. It
does not download plugins itself or accept paths, URLs, credentials, or
arbitrary commands.

This project was made with AI assistance.

## Install

Install the Python manager first, following its
[installation and helper instructions](https://codeberg.org/marvin1099/OpenRCT-Plugin-Manager/src/branch/rework#install).
Start its local helper with `openrct-plugin-manager serve` before opening the
game. The helper is read-only by default; enable mutations only if you want to
install, update, remove, or ensure plugins from the companion:

```sh
openrct-plugin-manager serve --allow-mutations
```

Then copy the release asset (or build it with `npm run build`) as
`dist/openrct-plugin-companion.js` to OpenRCT2's `plugin` directory. Keep this
exact lowercase filename for the manager's fixed `companion.ensure` release
asset. The output
is a single JavaScript file with no runtime dependencies.

Open the **Plugin Companion** item in the in-game menu. The companion connects
to `127.0.0.1:39771`; Settings can change the port, but never the host. The
non-secret port preference is stored in OpenRCT2 shared storage. No
authentication secret is used or stored.
Install-option selection tokens stay in memory only, expire server-side within
10 minutes, and are not authentication credentials.

## Security

Loopback is **not authentication**. Other local processes may be able to
connect to the same manager port. The manager is read-only unless it is started
with its explicit `serve --allow-mutations` policy option. The companion reads
that policy from the protocol handshake and disables mutation controls when it
is off. Install is direct; update, remove, and companion-ensure actions require
an in-game confirmation that shows the target and files. Update/remove
confirmations are inline in the Installed tab.

After a mutating request times out or the connection is lost, the companion
never resends it; the outcome may be unknown, so refresh Installed before
deciding what to do next.

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

Tests cover v1.1.0 plus backwards-compatible v1.0.0 negotiation using the
copied contract fixtures and a local mock TCP receiver.
The plugin source is checked against the official `@openrct2/types` package.

## License

Licensed under the GNU Affero General Public License v3.0 only. See [LICENSE](LICENSE).
