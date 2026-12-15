# Changelog

Dates are in UTC and follow the [npm releases](https://www.npmjs.com/package/cycle-pusher?activeTab=versions).
See the [README](./README.md) for features available only in the source build.

## 2.0.9 (2019-07-16)

- Updated example dependencies and lockfiles. The published JavaScript and
  TypeScript declarations are unchanged from 2.0.8.

## 2.0.8 (2018-01-05)

- Replaced the webpack bundle with separate JavaScript modules and matching
  TypeScript declarations in `dist/`.

## 2.0.7 (2018-01-05)

- Moved the TypeScript entry point to `dist/index.d.ts`.

## 2.0.6 (2018-01-05)

- Updated npm packaging rules. The published JavaScript and TypeScript
  declarations are unchanged from 2.0.5.

## 2.0.5 (2018-01-05)

- Pointed the package's `types` field at the generated `dist/src/index.d.ts`
  instead of `src/index.ts`.

## 2.0.4 (2018-01-05)

- Switched the library build to webpack and shipped generated TypeScript
  declarations in `dist/src/`.

## 2.0.3 (2017-12-26)

- Rebuilt the FuseBox bundle and excluded the FuseBox cache from the npm package.

## 2.0.2 (2017-12-02)

- Changed the xstream peer dependency from `^10.9.0` to `^11.*`.

## 2.0.1 (2017-12-02)

- Declared `@cycle/run` 3.x and xstream `^10.9.0` as peer dependencies.
- Set the TypeScript entry point to `src/index.ts`.

## 2.0.0 (2017-10-29)

- **Breaking change:** Removed the channel list from `makePusherDriver`.
  Call `makePusherDriver(app_key, configuration)` and use
  `select(channelName, eventName)` to subscribe before sending to a channel.
- The selector now labels every event on the channel with the requested event
  name. This affects all published 2.x versions through 2.0.9.

## 1.0.4 (2017-10-27)

- Rebuilt the JavaScript bundle to export `makePusherDriver` with the corrected spelling.

## 1.0.3 (2017-10-27)

- Corrected `makePusherDirver` to `makePusherDriver` in the TypeScript source.
  The published JavaScript still exported `makePusherDirver`.

## 1.0.2 (2017-10-26)

- Added a root `index.d.ts` and restored `@types/pusher-js` as a dependency.

## 1.0.1 (2017-10-26)

- Moved `pusher-js` from peer dependencies to runtime dependencies and removed
  `@types/pusher-js` from runtime dependencies.

## 1.0.0 (2017-10-26)

- Released the Cycle.js driver for receiving Pusher events from a predefined
  list of channels and sending events through a sink stream.
