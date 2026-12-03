# Contributing

## Set up the repository

Fork and clone the repository, then create a branch for your change. Use Node.js
24 and npm. From the repository root, install the locked dependencies
and build the library before setting up the example:

```sh
npm ci
npm run build
npm --prefix example ci
```

The example uses the local `cycle-pusher` package and loads its compiled output
from `dist/`. Run `npm run build` again after editing the library source.

## Run the checks

From the repository root, run:

```sh
npm run lint
npm run format:check
npm test
npm --prefix example run typecheck
npm --prefix example test
npm --prefix example run build
```

Lint and formatting checks cover the library and example source. `npm test`
builds the library and runs its tests. The example test verifies Pusher
connection setup with a mocked connection, so it needs no Pusher account.
The example type check uses the locally built package's public declarations.
The example build checks that the browser bundle can be generated.

## Open a pull request

Keep the change focused and use Conventional Commits for commit messages. Push
your branch to your fork and open a pull request against `unhappychoice/cycle-pusher`'s
`master` branch. Explain what changed, why, and which checks you ran.
