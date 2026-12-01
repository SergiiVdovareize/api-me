# Agent Rules & Instructions

- **Run tests and checks before pushing**: Before any push, run the tests (`npm run test`, `jest`, etc.) and linter commands (`npm run linter`, `eslint`, etc.) and make sure they pass. Do not push if they fail.
- **No direct writes to env files**: Never write or update `.env` files (including `.env.development.local`, `.env.production.local`, etc.) directly. If there are database connections, config options, or values that should be added or updated in `.env`, ask the user for confirmation and they will do it manually.
- **Typo detection in database tables, fields, variable names, constants, filenames, or general identifiers**: If you notice potential typos in database tables, table fields, variable names, constants, filenames, or general identifiers, point them out to the user and do not use the values with typos. If you are unsure, ask for clarification.
