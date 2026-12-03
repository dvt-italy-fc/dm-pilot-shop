// REQ-CI-8: the unit tests of an application run in a job without the OIDC token, so they
// cannot sign as DM's workflow, read DM's scan values or report a release. This test tries to
// obtain a token and passes only if it gets none.
import assert from 'node:assert/strict';
import { test } from 'node:test';

test('the unit tests get no OIDC token', async () => {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (url && token) {
    const r = await fetch(`${url}&audience=dm-test`, {
      headers: { authorization: `bearer ${token}` },
    });
    assert.notEqual(r.status, 200, 'an OIDC token was issued to the unit tests');
  }
  assert.equal(url, undefined);
  assert.equal(token, undefined);
});
