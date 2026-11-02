module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  collectCoverageFrom: ['packages/*/src/**/*.ts'],
  // The shared package is tested from its source, so no test needs a build.
  moduleNameMapper: {
    '^@freieradios/programme$': '<rootDir>/packages/programme/src',
  },
};
