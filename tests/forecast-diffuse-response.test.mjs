import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  erbsDiffuseFraction,
  excessDiffuseFraction,
} from '../lib/forecast-diffuse-response.ts';

await test('the hourly Erbs curve treats overcast and clear forecasts differently', () => {
  assert.equal(erbsDiffuseFraction(200, 1000), 0.982);
  assert.ok(Math.abs(erbsDiffuseFraction(500, 1000) - 0.65915) < 1e-6);
  assert.equal(erbsDiffuseFraction(900, 1000), 0.165);
});

await test('site response uses daylight horizontal GHI and preserves a clear-sky forecast', () => {
  const config = { latitude: 41.068056, longitude: 21.036111 };
  const weather = {
    start: '2026-11-12T10:00:00Z',
    irradianceKind: 'modeled-ghi',
    clearSkyIrradiance: 500,
  };
  assert.equal(excessDiffuseFraction(config, weather, 500), 0);
  const overcast = excessDiffuseFraction(config, weather, 120);
  assert.ok(overcast > 0 && overcast < 1);
  for (const update of [
    { irradianceKind: 'gti' },
    { clearSkyIrradiance: null },
    { start: '2026-11-12T22:00:00Z' },
  ])
    assert.equal(
      excessDiffuseFraction(config, { ...weather, ...update }, 120),
      0,
    );
});
