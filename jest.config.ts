module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  collectCoverageFrom: ['src/helper/{!(pretty),}.js'],
  // The shared package is tested from its source, so no test needs a build.
  moduleNameMapper: {
    '^@freieradios/programme$': '<rootDir>/packages/programme/src',
  },
};
