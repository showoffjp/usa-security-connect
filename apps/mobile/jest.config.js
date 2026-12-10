/**
 * The app's screens under test, twice: once as on an iPhone and once as on an
 * Android phone. jest-expo's platform presets resolve each platform's own
 * files and components and set Platform.OS, so what differs between the two
 * is exercised on each. See test/ and tools/test-phones.mjs.
 */
const common = {
  setupFiles: ['<rootDir>/test/setup.js'],
  testMatch: ['<rootDir>/test/**/*.test.jsx'],
};

module.exports = {
  // A whole shift, check-ins included, runs in one test against a real API.
  testTimeout: 180000,
  projects: [
    { ...common, preset: 'jest-expo/ios', displayName: { name: 'iPhone', color: 'blue' } },
    { ...common, preset: 'jest-expo/android', displayName: { name: 'Android', color: 'green' } },
  ],
};
