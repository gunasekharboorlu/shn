import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectDeviceMetadata,
  getCurrentLocalDeviceProfile,
  getOrCreateStableDeviceId,
  isValidUuid,
  resetDeviceIdentityForTest,
} from './deviceIdentityService';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe('deviceIdentityService', () => {
  it('generates and persists a stable valid UUID across reloads', () => {
    resetDeviceIdentityForTest();
    const storage = createMemoryStorage();

    const first = getOrCreateStableDeviceId(storage);
    const second = getOrCreateStableDeviceId(storage);

    assert.equal(isValidUuid(first), true);
    assert.equal(first, second);
  });

  it('generates distinct device UUIDs for laptop and mobile storage contexts', () => {
    const laptopStorage = createMemoryStorage();
    const mobileStorage = createMemoryStorage();

    const laptop = getCurrentLocalDeviceProfile({
      storage: laptopStorage,
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    });
    const mobile = getCurrentLocalDeviceProfile({
      storage: mobileStorage,
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
    });

    assert.notEqual(laptop.id, mobile.id);
    assert.equal(laptop.type, 'laptop');
    assert.equal(laptop.os, 'macOS');
    assert.equal(laptop.browser, 'Chrome');

    assert.equal(mobile.type, 'mobile');
    assert.equal(mobile.os, 'iOS');
    assert.equal(mobile.browser, 'Safari');
  });

  it('detects Android tablets and Windows Edge accurately', () => {
    const tablet = detectDeviceMetadata(
      'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36'
    );
    assert.equal(tablet.type, 'tablet');
    assert.equal(tablet.os, 'Android');

    const edgeWin = detectDeviceMetadata(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0'
    );
    assert.equal(edgeWin.type, 'laptop');
    assert.equal(edgeWin.os, 'Windows');
    assert.equal(edgeWin.browser, 'Edge');
  });
});
