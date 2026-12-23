// The attested UmbraDB: the settings the page's host offers, the library's settings derived from them, the relay
// fetch (each URL the library uses to its relay path, any other refused before it leaves the page), the registry step
// delegated to the Warden (the registration id handed on, no registry read) and the hardware checks (the library's
// own, less the three against the registration's measurements, which are the Warden's), and the verified session:
// verified once before UmbraDB's calls go over it, a failed verification kept for no call and the next call verifying
// anew. The verification itself is the library's: here its mocked pipeline stands in.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { AttestationVerifier, type CheckResult, type LocalVerifier, type PhaseEvent } from '@veritee-io/attestation-verifier';
import { buildFixtureEvidence, createMockDependencies, FIXTURE_CONFIG } from '@veritee-io/attestation-verifier/mocks';
import { hostTransport, umbraGet, umbraPost, UmbraError, useUmbraTransport } from '../../src/umbradb-check.ts';
import { AttestedUmbra, attestedIdentity, delegatedRegistry, hardwareChecks, phaseText, WARDEN_CHECKS, relayFetch, reportText, teeSettings, verifierConfig, type TeeSettings } from '../../src/umbradb-tee.ts';
import { hostUmbradb } from '../../src/umbradb-wallet.ts';

const SETTINGS: TeeSettings = {
  attestationUrl: 'https://attestation.preview.umbradb-tee.example',
  wardenUrl: 'https://warden.example',
  applicationId: 'ab'.repeat(32),
  registrationId: 'cd'.repeat(32),
  registryKey: `staging:${'cd'.repeat(32)}`,
};

afterEach(() => useUmbraTransport(hostTransport));

test('settings: taken whole from the host, or not at all', async () => {
  assert.deepEqual(teeSettings(SETTINGS), SETTINGS);
  assert.equal(teeSettings(null), null);
  assert.equal(teeSettings({ ...SETTINGS, applicationId: 'AB'.repeat(32) }), null, 'the host gives lower-case hex');
  assert.equal(teeSettings({ ...SETTINGS, registrationId: undefined }), null, 'no registration');
  assert.equal(teeSettings({ ...SETTINGS, wardenUrl: 'warden.example' }), null);
  assert.deepEqual(teeSettings({ ...SETTINGS, registryKey: SETTINGS.registrationId }), { ...SETTINGS, registryKey: SETTINGS.registrationId }, 'a production registration');
  assert.equal(teeSettings({ ...SETTINGS, registryKey: undefined }), null, 'no registry key');
  assert.equal(teeSettings({ ...SETTINGS, registryKey: `staging:${'ef'.repeat(32)}` }), null, 'the key names another registration');
  const fetchFn = async () => Response.json({ umbradbUpstream: null, umbradbTee: SETTINGS });
  assert.deepEqual(await hostUmbradb(fetchFn), { upstream: `attested ${SETTINGS.attestationUrl}`, tee: SETTINGS });
});

test('the library\'s settings: the AKX server under /tee_attestation, AMD\'s roots, a loopback test upstream as https', () => {
  const c = verifierConfig(SETTINGS);
  assert.equal(c.attestationHost, 'attestation.preview.umbradb-tee.example');
  assert.equal(c.akxServerUrl, 'https://attestation.preview.umbradb-tee.example/tee_attestation');
  assert.equal(c.wardenUrl, 'https://warden.example');
  assert.equal(c.applicationId, SETTINGS.applicationId);
  assert.ok(c.amdRootCertificates.length >= 2 && c.amdRootCertificates.every((p) => p.includes('BEGIN CERTIFICATE')));
  const local = verifierConfig({ ...SETTINGS, attestationUrl: 'http://127.0.0.1:9000', wardenUrl: 'http://127.0.0.1:9000/warden/' });
  assert.equal(local.akxServerUrl, 'https://127.0.0.1:9000/tee_attestation');
  assert.equal(local.wardenUrl, 'https://127.0.0.1:9000/warden');
});

test('the relay fetch sends each URL the library uses to its relay path, and refuses any other', async () => {
  const seen: [string, RequestInit | undefined][] = [];
  const f = relayFetch(SETTINGS, async (u, i) => {
    seen.push([String(u), i]);
    return new Response('{}');
  });
  const a = 'https://attestation.preview.umbradb-tee.example';
  const pairs: [string, string][] = [
    [`${a}/attestation.json`, '/tee/attestation/attestation.json'],
    [`${a}/tee_attestation/enclave-key`, '/tee/attestation/tee_attestation/enclave-key'],
    [`${a}/tee_attestation/session`, '/tee/attestation/tee_attestation/session'],
    [`${a}/tee_attestation/session/complete`, '/tee/attestation/tee_attestation/session/complete'],
    [`${a}/tee_attestation/proxy`, '/tee/attestation/tee_attestation/proxy'],
    ['https://warden.example/dapps/verify_attestation', '/tee/warden/dapps/verify_attestation'],
  ];
  const init = { method: 'POST', body: '{"sid":"x"}' };
  for (const [url, relay] of pairs) {
    await f(url, init);
    assert.deepEqual(seen.pop(), [relay, init], url);
  }
  await f(new URL(`${a}/attestation.json`));
  assert.equal(seen.pop()![0], '/tee/attestation/attestation.json');
  for (const other of [`${a}/tee_attestation/run`, 'https://evil.example/attestation.json', `${a}/attestation.json?x=1`, 'https://warden.example/dapps/register', 'https://indexer.example/api/v4/graphql']) {
    await assert.rejects(f(other), /relays no request to/, other);
  }
  assert.equal(seen.length, 0, 'nothing else left the page');
});

/** An attested UmbraDB over the library's mocked pipeline. */
function mocked() {
  const deps = createMockDependencies({ latencyMs: 0 });
  const umbra = new AttestedUmbra(SETTINGS, new AttestationVerifier(deps, FIXTURE_CONFIG));
  return { deps, umbra };
}

test('verifies once, then sends UmbraDB\'s calls over the verified channel, the phases heard meanwhile', async () => {
  const { deps, umbra } = mocked();
  const events: PhaseEvent[] = [];
  const report = await umbra.verify((e) => events.push(e));
  assert.deepEqual([...new Set(events.map((e) => e.phase))], ['obtain-evidence', 'fetch-expected-values', 'verify-locally', 'warden-verify', 'bind-channel']);
  assert.ok(events.some((e) => e.status === 'check'), 'each local check is heard');
  assert.match(reportText(report), /^registration [0-9a-f]{16}… · \d+ of \d+ hardware checks passed.* · Warden verified the software · /);
  assert.equal(phaseText({ phase: 'warden-verify', status: 'started' }), 'Warden (registry and software)…');
  assert.equal(await umbra.verify(), report, 'the session is kept');
  assert.equal(umbra.report, report, 'what it established is held');

  useUmbraTransport(umbra.transport, 'attested');
  const r = await umbraPost<{ mock: boolean; echoBytes: number }>('/holdings', { token: 'secret-session' }, { token: '(session)' });
  assert.equal(r.mock, true);
  assert.equal(r.echoBytes, JSON.stringify({ token: 'secret-session' }).length);
  // A chain read goes over the same channel, as a GET with its query and no body.
  const g = await umbraGet<{ mock: boolean; echoBytes: number }>('/contracts/deploy', { address: `0x${'ab'.repeat(32)}` });
  assert.equal(g.mock, true);
  assert.equal(g.echoBytes, 0);
  const channel = deps.channelBinder.channels.at(-1)!;
  assert.deepEqual(channel.requests, [{ method: 'POST', path: '/holdings' }, { method: 'GET', path: '/contracts/deploy' }]);
  assert.equal(deps.channelBinder.channels.length, 1, 'one channel');
});

test('a failed verification sends nothing and is not kept: the next call verifies anew', async () => {
  const { deps, umbra } = mocked();
  deps.wardenClient.simulateRejection = true;
  useUmbraTransport(umbra.transport, 'attested');
  await assert.rejects(umbraPost('/holdings/sessions/open', { credentials: [] }, {}), (e: Error) => !(e instanceof UmbraError) && /Warden/i.test(e.message));
  assert.equal(deps.channelBinder.channels.length, 0, 'no channel was bound');
  assert.equal(umbra.report, undefined, 'nothing established');
  deps.wardenClient.simulateRejection = false;
  await umbraPost('/holdings/sessions/open', { credentials: [] }, {});
  assert.equal(deps.channelBinder.channels.length, 1);
});

test('the registry step reads nothing: it hands the Warden the registration id', async () => {
  const expected = await delegatedRegistry(SETTINGS.registrationId).fetchExpectedValues(SETTINGS.applicationId);
  assert.equal(expected.record.registrationId, SETTINGS.registrationId);
  assert.deepEqual(expected.revocation, { revoked: false });
  assert.equal(expected.ledger, undefined);
});

test('the hardware checks: the library\'s own, less the three against the registration, which the Warden makes', async () => {
  const check = (id: CheckResult['id'], status: CheckResult['status']): CheckResult => ({ id, status, detail: id, mocked: false });
  const all = (fail?: CheckResult['id']): LocalVerifier => ({
    async verify(_e, _x, _r, onCheck) {
      const ids: CheckResult['id'][] = ['snp-signature-chain', 'report-data-binding', 'epoch-key-binding', 'ak-extraction', 'report-fields-vs-record', 'tpm-quote-signature', 'tpm-quote-pcr-digest', 'pcrs-0-4-vs-record', 'pcr15-recompute'];
      const checks = ids.map((id) => check(id, id === fail || WARDEN_CHECKS.includes(id) ? 'failed' : 'passed'));
      checks.forEach((c) => onCheck?.(c));
      return { checks, ok: false };
    },
  });
  const evidence = buildFixtureEvidence('11'.repeat(32));
  const expected = await delegatedRegistry(SETTINGS.registrationId).fetchExpectedValues(SETTINGS.applicationId);
  const heard: string[] = [];
  const r = await hardwareChecks(all()).verify(evidence, expected, [], (c) => heard.push(c.id));
  assert.equal(r.ok, true, 'the placeholder record fails only the Warden\'s checks, which are left out');
  assert.deepEqual(r.checks.map((c) => c.id), ['snp-signature-chain', 'report-data-binding', 'epoch-key-binding', 'ak-extraction', 'tpm-quote-signature', 'tpm-quote-pcr-digest']);
  assert.deepEqual(heard, r.checks.map((c) => c.id));
  const failed = await hardwareChecks(all('snp-signature-chain')).verify(evidence, expected, []);
  assert.equal(failed.ok, false, 'a failed hardware check fails');
});

test('what a verification established, as the page shows it: hardware, registration, software, app disk, channel', async () => {
  const { umbra } = mocked();
  assert.equal(umbra.report, undefined, 'nothing before a verification');
  const report = await umbra.verify();
  const lines = attestedIdentity(report, SETTINGS);
  assert.deepEqual(lines.map((l) => l.label), ['Hardware', 'Registration', 'Software', 'App disk', 'Channel']);
  const by = Object.fromEntries(lines.map((l) => [l.label, l]));
  assert.match(by.Hardware!.value, /^AMD SEV-SNP · \d+ of \d+ checks passed in this page$/);
  assert.equal(by.Registration!.full, report.expected.record.registrationId);
  assert.equal(by.Registration!.value, `${report.expected.record.registrationId.slice(0, 8)}…${report.expected.record.registrationId.slice(-8)}`);
  assert.match(by.Registration!.hint, /abababab…abababab/, 'names the application');
  assert.deepEqual(by.Registration!.link, { href: `https://veritee.io/#explorer/reg/staging:${'cd'.repeat(32)}`, text: 'veritee.io' }, 'the registration on the registry\'s explorer');
  assert.equal(lines.filter((l) => l.link).length, 1, 'only the registration links out');
  assert.equal(by.Software!.value, 'matches the registration');
  assert.match(by.Software!.hint, /warden\.example/);
  assert.equal(by['App disk']!.full, report.evidence.attestationJson.applicationDiskRoothash);
  // The library's mocked evidence has no enclave key; an AKX deployment's always has one (the binder refuses others).
  assert.equal(by.Channel!.value, report.evidence.enclaveKey ? `encrypted to the enclave's key (epoch ${report.evidence.enclaveKey.epoch})` : 'no enclave key');
  const withKey = attestedIdentity({ ...report, evidence: { ...report.evidence, enclaveKey: { epoch: 7 } as never } }, SETTINGS);
  assert.equal(withKey.find((l) => l.label === 'Channel')!.value, 'encrypted to the enclave\'s key (epoch 7)');
  const refused = attestedIdentity({ ...report, wardenVerdict: { verified: false } }, SETTINGS);
  assert.equal(refused.find((l) => l.label === 'Software')!.value, 'does not match the registration');
  await umbra.close();
  assert.equal(umbra.report, undefined, 'closing forgets it');
});
