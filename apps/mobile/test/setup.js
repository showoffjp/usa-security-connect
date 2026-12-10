/**
 * Stand-ins for the phone's native modules, so the real screens run under the
 * test renderer. Everything else - the screens, the API client, the auth
 * gate, the router - is the app's own code, talking to a real API.
 */

// The API the app talks to. Read by src/api.js when it loads.
process.env.EXPO_PUBLIC_API_URL = process.env.USC_API_URL || 'http://localhost:4000/api';

// Where the phone is. Tests move it with global.__setPosition.
const mockPosition = { latitude: 30.313263, longitude: -81.677997, accuracy: 5 };
global.__setPosition = (p) => Object.assign(mockPosition, p);
const mockFix = () => ({
  coords: { latitude: mockPosition.latitude, longitude: mockPosition.longitude, accuracy: mockPosition.accuracy, altitude: null, heading: null, speed: null },
  timestamp: Date.now(),
});

jest.mock('expo-location', () => ({
  Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
  requestForegroundPermissionsAsync: jest.fn(async () => ({ status: 'granted', granted: true })),
  getForegroundPermissionsAsync: jest.fn(async () => ({ status: 'granted', granted: true })),
  getLastKnownPositionAsync: jest.fn(async () => mockFix()),
  getCurrentPositionAsync: jest.fn(async () => mockFix()),
  watchPositionAsync: jest.fn(async (_opts, cb) => {
    cb(mockFix());
    return { remove: jest.fn() };
  }),
}));

// The keystore: kept in memory, per test file.
const mockKeystore = new Map();
global.__keystore = mockKeystore;
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k) => (mockKeystore.has(k) ? mockKeystore.get(k) : null)),
  setItemAsync: jest.fn(async (k, v) => void mockKeystore.set(k, v)),
  deleteItemAsync: jest.fn(async (k) => void mockKeystore.delete(k)),
}));

jest.mock('expo-notifications', () => ({
  AndroidImportance: { MAX: 5, HIGH: 4, DEFAULT: 3 },
  setNotificationHandler: jest.fn(),
  setNotificationChannelAsync: jest.fn(async () => null),
  getPermissionsAsync: jest.fn(async () => ({ status: 'denied' })),
  requestPermissionsAsync: jest.fn(async () => ({ status: 'denied' })),
  getExpoPushTokenAsync: jest.fn(async () => ({ data: 'ExponentPushToken[test]' })),
  getLastNotificationResponseAsync: jest.fn(async () => null),
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  addNotificationReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
}));

jest.mock('expo-device', () => ({ isDevice: false, modelName: 'Test phone' }));

// The photo library: empty and closed until a test puts photos in it with
// global.__setLibrary([{ uri: 'file:///...', fileName, mimeType }]).
const mockLibrary = { photos: null };
global.__setLibrary = (photos) => void (mockLibrary.photos = photos);
jest.mock('expo-image-picker', () => {
  const allowed = async () => (mockLibrary.photos ? { status: 'granted', granted: true } : { status: 'denied', granted: false });
  const pick = async () => (mockLibrary.photos?.length ? { canceled: false, assets: mockLibrary.photos } : { canceled: true, assets: [] });
  return {
    MediaTypeOptions: { Images: 'Images' },
    requestCameraPermissionsAsync: jest.fn(allowed),
    requestMediaLibraryPermissionsAsync: jest.fn(allowed),
    launchCameraAsync: jest.fn(pick),
    launchImageLibraryAsync: jest.fn(pick),
  };
});

jest.mock('react-native-nfc-manager', () => ({
  __esModule: true,
  default: {
    isSupported: jest.fn(async () => false),
    start: jest.fn(async () => undefined),
    requestTechnology: jest.fn(async () => undefined),
    cancelTechnologyRequest: jest.fn(async () => undefined),
    getTag: jest.fn(async () => null),
  },
  NfcTech: { Ndef: 'Ndef' },
  Ndef: { text: { decodePayload: () => '' } },
}));

// The phone's FormData, as React Native installs it, rather than Node's: its
// file parts are { uri, name, type } descriptors the phone reads from disk.
global.FormData = jest.requireActual('react-native/Libraries/Network/FormData').default;

/** A FormData as the phone's networking sends it: multipart, files read from their file:// URIs. */
function mockMultipart(form) {
  const boundary = `----usc-test-${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const part of form.getParts()) {
    const head = Object.entries(part.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    chunks.push(Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`));
    chunks.push(part.uri ? require('node:fs').readFileSync(new URL(part.uri)) : Buffer.from(part.string));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` };
}

// React Native's jest setup puts a fetch over a mocked XMLHttpRequest in
// place, which never reaches a network. The app's API client needs a real
// one: status, ok, content-type, json() and text() are all it uses.
const mockHttp = { 'http:': require('node:http'), 'https:': require('node:https') };
global.fetch = (url, { method = 'GET', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    if (body && typeof body.getParts === 'function') {
      const multipart = mockMultipart(body);
      body = multipart.body;
      headers = { ...headers, 'Content-Type': multipart.type, 'Content-Length': String(multipart.body.length) };
    }
    const req = mockHttp[target.protocol].request(target, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
          json: async () => JSON.parse(text),
          text: async () => text,
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
