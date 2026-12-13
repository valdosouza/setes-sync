/**
 * Testes VIVOS (usam o banco do .env; não rodam no `npm test`): `npm run test:grants`.
 * ENT.E8.P1 — `src/__tests__/grants.live.test.ts`: a conta `setes_sync` faz o que o sync faz e é recusada fora disso.
 */
const base = require('./package.json').jest

module.exports = {
  ...base,
  testPathIgnorePatterns: ['/node_modules/'],
  testMatch: ['<rootDir>/src/**/*.live.test.ts'],
}
