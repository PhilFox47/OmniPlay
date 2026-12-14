# OmniPlay

A self-hosted game library that runs games on your own devices in the browser, with saves on your server. OmniPlay is an independent MIT-licensed fork of [Renplay](https://github.com/renplay-org/renplay), aiming for broader engine support without remote desktop or video streaming.

**Development status:** Alpha. Ren'Py 8 and HTML games inherit the upstream implementation. RPG Maker MV/MZ, Twine, TyranoScript and Construct use the HTML pipeline and need compatibility testing. Legacy Ren'Py and additional native engines are planned, not guaranteed.

## Install

Build the development branch locally:

```yaml
services:
  omniplay:
    image: omniplay:dev
    build:
      context: https://github.com/PhilFox47/OmniPlay.git#dev
    ports:
      - "8080:8080"
    volumes:
      - ./games:/games
      - ./data:/data
```

Create writable games and data directories (container UID/GID 1000 by default), then run `docker compose up -d --build`. Open the server on port 8080. Once the first development image is published and public, use `ghcr.io/philfox47/omniplay:dev` instead of the local image and remove the build block. See [Independence](docs/omniplay-independence.md).

## Compatibility with Renplay

OmniPlay intentionally keeps the existing database schema, game and save paths, API contracts and RENPLAY_ configuration variables. Never run both servers with write access to the same volumes at the same time. Back up the entire data directory and game directory before using a development image. Compatibility is a goal, not a guarantee until upgrade and rollback tests pass. See [Phase 1](docs/omniplay-phase-1.md).

The upstream [catalog](https://github.com/renplay-org/catalog) and [Ren'Py engine packs](https://github.com/renplay-org/engines) remain configurable dependencies. Usage reporting is disabled. Original documentation is available at [docs.renplay.org](https://docs.renplay.org/) and describes upstream behavior, not all OmniPlay changes.

## Development

Work directly on dev during the alpha. See [AGENTS.md](AGENTS.md) for inherited engineering conventions and [Phase 1](docs/omniplay-phase-1.md) for milestones. Do not publish a stable release before testing.

## License and credits

[MIT](LICENSE). Based on Renplay and the work of its contributors. The original license and copyright notice are retained. The inherited Lamplight design and original upstream docs, screenshots and history are retained as reference. Game art and runtime dependencies have their own rights and licenses.
