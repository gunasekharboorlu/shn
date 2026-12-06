import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectivityService } from './connectivityService';

describe('ConnectivityService', () => {
  it('detects offline and online transitions accurately and notifies subscribers', () => {
    const service = new ConnectivityService(true);
    const observed: boolean[] = [];

    const unsub = service.subscribe((s) => {
      observed.push(s.browserOnline);
    });

    assert.equal(service.getState().browserOnline, true);
    assert.equal(service.getState().backendStatus, 'not_configured');

    service.handleBrowserConnectivityChange(false);
    assert.equal(service.getState().browserOnline, false);
    assert.ok(service.getState().lastOfflineAt !== null);

    service.handleBrowserConnectivityChange(true);
    assert.equal(service.getState().browserOnline, true);
    assert.ok(service.getState().lastOnlineAt !== null);

    assert.deepEqual(observed, [true, false, true]);
    unsub();
  });

  it('never assumes navigator.onLine proves backend reachability when no backend probe is configured', async () => {
    const service = new ConnectivityService(true);
    const state = await service.recheckConnectivity();

    assert.equal(state.browserOnline, true);
    assert.equal(state.backendStatus, 'not_configured');
  });

  it('supports an explicit backend reachability probe when configured in a future milestone', async () => {
    const service = new ConnectivityService(true);
    let probeCalls = 0;

    service.setBackendProbe(async () => {
      probeCalls += 1;
      return 'reachable';
    });

    const onlineState = await service.recheckConnectivity();
    assert.equal(probeCalls, 1);
    assert.equal(onlineState.browserOnline, true);
    assert.equal(onlineState.backendStatus, 'reachable');

    service.handleBrowserConnectivityChange(false);
    assert.equal(service.getState().browserOnline, false);
    assert.equal(service.getState().backendStatus, 'unreachable');

    // Clearing the probe resets honestly to not_configured
    service.setBackendProbe(null);
    assert.equal(service.getState().backendStatus, 'not_configured');
  });

  it('handles probe errors safely by reporting backend unreachable without throwing', async () => {
    const service = new ConnectivityService(true);
    service.setBackendProbe(async () => {
      throw new Error('ECONNREFUSED');
    });

    const result = await service.recheckConnectivity();
    assert.equal(result.browserOnline, true);
    assert.equal(result.backendStatus, 'unreachable');
  });
});
