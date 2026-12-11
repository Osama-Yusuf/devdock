# Working on DevDock

## Repo map

- `src-tauri/src/app.rs` starts the desktop app. `server.rs` in the same directory serves the dashboard, API and WebSocket.
- `src-tauri/src/sources/` holds the data and actions for each source. The disk walker lives in `src-tauri/src/walk.rs`.
- `public/index.html`, `public/css/` and `public/js/` make up the dashboard. Tab views live in `public/js/views/`. `views/` holds the lock and history pages.
- `agent/` is the Go program for remote machines. `native/devdock-key.swift` is the native helper.
- `tests/` and `test/` hold Node tests. Rust tests live beside the Rust code. Go tests live in `agent/`.
- `scripts/` holds picker generation, release packaging and the performance checks. CI runs from `.github/workflows/`.

## Build

Use macOS with Rust and Cargo, Node and npm, and Xcode Command Line Tools. CI uses Node 22. For the remote agent, use Go 1.23 or later and run `go build .` in `agent/`.

From the repo root, run `npm ci` and then `npm start`. Startup builds the Swift helper, build metadata and picker data before launching the app. To package the app and disk image, run the following commands.

```sh
cargo install tauri-cli --version '^2' --locked
npm run build:mac
```

The bundles land in `src-tauri/target/release/bundle/`.

## Tests and local data

Storage tests must use a disposable fixture. Resolve its physical path first so no parent is a symlink. Set the test process's `HOME` to a fake home inside it and `DEVDOCK_STORAGE_ROOT` to the fixture root. Stub external cleanup tools. Never run cleans against real data. See the isolated child process in `src-tauri/src/sources/storage/clean_tests.rs`.

For screenshots or a manual UI check, run this from the prepared repo root. Open the link it prints. Use browser serve mode only with demo data.

```sh
(cd src-tauri && DEVDOCK_DATA="$(mktemp -d)" DEVDOCK_DEMO=1 cargo run -- serve)
```

Run the desktop and agent tests from the repo root.

```sh
npm run build:prep
npm test
(cd agent && go test ./...)
```

`npm test` runs the Node tests followed by Cargo tests. Before a PR, run `npm run perfcheck` to compare against `origin/main`.

For the UI smoke and memory gate, use Python 3 on macOS. Set `BASE` to the absolute path of a separate checkout of the base revision. Run these commands in **each checkout**.

```sh
npm ci --ignore-scripts && npm run build:prep
(cd src-tauri && cargo build --release)
```

Then run both checks from the head checkout.

```sh
python3 -E -s -B scripts/memgate/smoke.py --bin src-tauri/target/release/devdock --res .
python3 -I scripts/memgate/memgate.py --base-bin "$BASE/src-tauri/target/release/devdock" --base-res "$BASE" --head-bin src-tauri/target/release/devdock --head-res .
```

See [the memory gate notes](docs/memory-gate.md) for probe and budget options.

## Code and commits

Follow the surrounding module. Rust uses snake_case for functions and modules. Source actions return `ApiResult`. Dashboard scripts use plain JavaScript, camelCase functions and two-space indentation. Register tab views in `DevDockViews` and use `esc` when inserting text into HTML. Format Go with `gofmt`.

Use Conventional Commits with a subject of 72 characters or fewer, such as `fix(storage): refresh the map after cleanup`. Keep each commit focused on one change.
