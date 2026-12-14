# OmniPlay independence

The fork is developed directly on dev. No stable release is published automatically. The upstream package version remains the compatibility baseline. OmniPlay has its own version in `server/omniplay-version.json`. Development images append `-dev.<workflow run number>` automatically and embed the exact Git commit SHA. The footer, About and health endpoint display the running image's version, never the latest repository version. Stable releases use the exact base version from that file; a local Docker build is marked `-local`.

## Identity and privacy

The installed app identifies itself as OmniPlay in the library, sign-in, setup, PWA and About. The existing Lamplight design and icon remain for now. Project links point to PhilFox47/OmniPlay. Documentation links that still lead to Renplay are upstream reference material. The original license remains unchanged. The container identifies its source repository in OCI labels.

Usage reporting is disabled in the application configuration, even if an old environment or shared database would otherwise enable it. The player no longer collects or submits usage reports. The reporting API stays compatible but does not write the shared telemetry setting when locked. The collector implementation is kept as upstream reference, not deployed. Returning to official Renplay restores its own telemetry behavior. Catalog and engine downloads are not usage reports and still make network requests.

## Remaining upstream dependencies

| Dependency | Current choice | Why |
|---|---|---|
| Catalog and artwork recipes | RENPLAY_CATALOG_URLS, default https://catalog.renplay.org/index.v4.json | Preserve installed recipe IDs and compatibility fixes |
| Ren'Py runtime packs | RENPLAY_ENGINES_URL, default https://engines.renplay.org/index.json | Existing checksum-verified runtime format |
| Upstream documentation and design | Reference only | Avoid duplicating accurate instructions before the fork diverges |
| Node, npm, Debian and GitHub Actions | Third-party dependencies | Normal build dependencies, not controlled by Renplay |

A fork-owned catalog and engine index can be added later. Do not redirect these defaults to empty or invented endpoints. Keep cache formats and IDs stable. Upstream engine and catalog availability remains an external dependency, especially for new imports.

## Shared library

Use the same /games and /data volumes only when one server is stopped. Keep the existing RENPLAY_ variables, cookies, browser storage keys, save formats and _renplay folder. Do not raise the database compatibility floor during alpha. Back up data and games before testing. No schema changes are made in this independence step.

## Publication

Every push to dev triggers the OmniPlay development image workflow. It runs server tests, type checks, the UI build, and the container install and rollback contract before building amd64 and arm64 images. Successful builds publish ghcr.io/philfox47/omniplay:dev and an immutable-by-convention sha tag. The separate manual stable release workflow publishes a chosen version and latest, plus a GitHub release with a distinct omniplay-v tag. It must not be run until the maintainer approves a stable release. Main is unchanged and still contains the original upstream files. Do not dispatch inherited workflows on main or use the inherited release script. The OmniPlay workflows on dev are the supported publication path. Upstream Docker Hub, Helm, Cloudflare sites, public demo and telemetry deployments are not part of OmniPlay. The inherited CI chart and rollback tests can still reference upstream artifacts as test fixtures. Check the first Actions run and package visibility before switching Compose to GHCR.
