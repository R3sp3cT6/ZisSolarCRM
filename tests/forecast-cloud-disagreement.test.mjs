import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cloudDisagreementGhi } from '../lib/forecast-cloud-disagreement.ts';

await test('disagreement is relative to clear-sky irradiance and includes the boundary', () => {
  assert.equal(cloudDisagreementGhi(400, 250, 100, 1000), 175);
  assert.equal(cloudDisagreementGhi(400, 250, 101, 1000), 400);
  assert.equal(cloudDisagreementGhi(100, 400, 250, 1000), 175);
  assert.equal(cloudDisagreementGhi(0, 400, 200, 500), 100);
});

await test('a missing target or unusable companion falls back to the archived comparator', () => {
  assert.equal(cloudDisagreementGhi(undefined, 200, 250, 500), undefined);
  assert.equal(cloudDisagreementGhi(NaN, 200, 250, 500), undefined);
  assert.equal(cloudDisagreementGhi(200, undefined, 250, 500), 200);
  assert.equal(cloudDisagreementGhi(200, 20, -1, 500), 200);
  assert.equal(cloudDisagreementGhi(200, 20, 1900, 500), 200);
  assert.equal(cloudDisagreementGhi(200, 20, 500, null), 200);
  assert.equal(cloudDisagreementGhi(200, 20, 500, 0), 200);
});
