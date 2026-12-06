# OpenRCT Plugin Companion

An in-game OpenRCT2 companion for the local OpenRCT-Plugin-Manager server. It is
a local, read-only-by-default plugin; it does not download plugins itself or
accept paths, URLs, credentials, or arbitrary commands.

## Install

Build the distributable plugin with `npm run build`, then copy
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
that policy from the protocol handshake, disables mutation controls when it is
off, and always asks for a separate in-game confirmation before install,
update, remove, or companion-ensure requests.

The UI shows the target and filenames in that confirmation. After a mutating
request times out or the connection is lost, the companion never resends it;
the outcome may be unknown, so refresh Installed or Health before deciding
what to do next.

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

Tests use the copied v1.0.0 contract fixtures and a local mock TCP receiver.
The plugin source is checked against the official `@openrct2/types` package.

## License

Licensed under the GNU Affero General Public License v3.0 only. See [LICENSE](LICENSE).
