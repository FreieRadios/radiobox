module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  collectCoverageFrom: ['packages/*/src/**/*.ts'],
  // The shared packages are tested from their source, so no test needs a build.
  moduleNameMapper: {
    '^@freieradios/programme$': '<rootDir>/packages/programme/src',
    '^@freieradios/publish$': '<rootDir>/packages/publish/src',
  },
};
