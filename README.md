# OpenRCT Plugin Companion

[Codeberg](https://codeberg.org/marvin1099/OpenRCT-Plugin-Companion) ·
[GitHub](https://github.com/marvin1099/OpenRCT-Plugin-Companion) ·
[Release notes](CHANGELOG.md)

An in-game interface for the Python
[OpenRCT-Plugin-Manager](https://codeberg.org/marvin1099/OpenRCT-Plugin-Manager)
([GitHub mirror](https://github.com/marvin1099/OpenRCT-Plugin-Manager)). The
manager handles downloads and file changes; the Companion provides the UI.

This project was made with AI assistance.

## Install

Install the Python manager, then install the Companion into OpenRCT2:

```sh
openrct-plugin-manager install OpenRCT-Plugin-Companion --all
```

Start the manager helper before using in-game install or update actions:

```sh
openrct-plugin-manager serve --allow-mutations
```

The helper is read-only without `--allow-mutations`. Copy the release asset
manually instead if you prefer; keep its exact filename,
`openrct-plugin-companion.js`.

Open **Plugin Companion** from OpenRCT2's in-game menu. It connects to
`127.0.0.1:39771`; Settings can change the port, but not the host.

## Security

Loopback is not authentication. With mutations enabled, other local processes
may also connect to the helper. Install is direct; update and remove require
confirmation in-game. A timed-out request is never resent automatically.

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

The build creates a single JavaScript file with no runtime dependencies. Tests
cover protocol v1.1.0 and compatibility with v1.0.0.

## License

Licensed under the GNU Affero General Public License v3.0 only. See [LICENSE](LICENSE).
