# Development

Run `npm run build` to compile the TypeScript sources. Run `npm test` to run the
protocol and adapter integration tests. The adapter tests use an in-memory
ioBroker state store, a controlled clock, and a simulated machine on loopback
sockets. `npm pack` builds and packages the adapter as CommonJS.
Run `npm run test:ci` for version checks and the simulator tests. GitHub Actions
also runs `npm run lint`, `npm run test:package` to validate the package files,
and `npm run test:integration` to start the packaged adapter with ioBroker
js-controller. The integration test needs no JURA machine.
If npm is configured to ignore lifecycle scripts, run the integration test with
`npm_config_ignore_scripts=false npm run test:integration` so js-controller can
initialize its test directory.

[makefu/jura-connect](https://github.com/makefu/jura-connect) is another
upstream reference to check for protocol fixes, model-specific behavior, and
extensions that may apply to this adapter.

### Refresh machine catalogs

1. Download the J.O.E. APK or XAPK for package `ch.toptronic.joe`. You can search
   by package ID in the [APKPure downloader](https://apkpure.net/apk-downloader).
   Check the package against the [official Google Play listing](https://play.google.com/store/apps/details?id=ch.toptronic.joe).
2. Attach the download to your coding agent in this repo and ask it to run the
   importer, review the changes under `lib/catalogs/`, and run `npm run test:ci`.
   Keep the generated JSON in the repo and the downloaded archive outside it.

   ```sh
   python3 scripts/update-catalogs.py --apk "/path/to/J.O.E.xapk"
   ```

The importer reads `assets/documents/xml/` from the APK inside the download,
selects the highest profile version per model, and converts product settings,
preselections, and machine capabilities to JSON. It uses the pinned
jura-connect XMLs for models missing from the download. Omit `--apk` to use
the fallback for every model.

## Releasing

Add a `### **WORK IN PROGRESS**` heading at the top of the changelog with at
least one release note, then commit it. From a clean, up-to-date `main`,
preview the bump with `npm run release patch -- --dry`. Run
`npm run release patch` to release, or
choose `minor` or `major`. The release script updates the package versions and
ioBroker news, then pushes the release commit and `v` tag. The **Test and
Release** workflow tests the tagged commit, publishes it to npm, and creates a
GitHub Release. Prerelease tags publish to npm's `next` dist-tag.

For the first npm publication, run `npm ci`, `npm run build`, and
`npm publish --access public` from a clean checkout with a maintainer npm
account. Then configure [npm Trusted
Publishing](https://docs.npmjs.com/trusted-publishers/) for
`agross/ioBroker.jura-wifi-2` and `test-and-release.yml`. Use the release script
for subsequent versions.

