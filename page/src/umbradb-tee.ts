// UmbraDB in a Veritee TEE, reached over its attested channel (AKX). Before the page sends UmbraDB a key, it checks
// the deployment with @veritee-io/attestation-verifier, in two parts:
//
// - The page itself checks that the evidence comes from genuine AMD SEV-SNP hardware and is bound to the enclave's
//   key: the report's signature chain up to AMD's root certificates (shipped in the library), the report data, the
//   enclave key's binding, the TPM attestation key, and the TPM quote's signature and PCR digest.
// - The Warden checks the software: it reads the public registry itself, finds the registration (the registration id
//   given here, which must belong to the application id), and compares the evidence's measurements with it.
//
// The page does not read the registry: it has no indexer to read it from, and reading it would make the page answer
// for that lookup. So the library's three checks against the registration's measurements (report fields, PCR 0-4,
// app disk) are left to the Warden, and the Warden stays in the trust boundary for which software runs.
//
// The session's records are then encrypted to the attested enclave key, so only the attested UmbraDB reads the
// credentials. Neither the attestation host nor the Warden answers a browser origin, so the page's host relays them
// (PAGE_HOST_TEE_*, under /tee/). The page gives the library the real URLs and a fetch that sends each one, and only
// those, to its relay path. The relay sees the evidence, which is public, and the channel's ciphertext; it can delay
// or drop them, never read or forge them. Any failure stops the call: nothing falls back to an unattested UmbraDB.

import {
  AkxChannelBinder,
  AkxEvidenceProvider,
  AMD_ROOT_CERTIFICATES,
  AttestationVerifier,
  expectedValuesFromPin,
  RealLocalVerifier,
  RealWardenClient,
  type ExpectedValues,
  type LedgerClient,
  type LocalCheckId,
  type LocalVerifier,
  type PhaseEvent,
  type VerificationReport,
  type VerifiedSession,
  type VerifierConfig,
} from '@veritee-io/attestation-verifier';
import { logCall } from './log.ts';
import type { UmbraReply, UmbraTransport } from './umbradb-check.ts';

/** What the page's host says of the attested UmbraDB (`/host/status`'s `umbradbTee`). */
export interface TeeSettings {
  /** `https://attestation.<domain>`. */
  attestationUrl: string;
  wardenUrl: string;
  /** 64 hex: SHA-256 of the deployment's temenos_app_key. */
  applicationId: string;
  /** 64 hex: the deployment's registration (the Warden's `dapp_id`); a new deployment has a new one. */
  registrationId: string;
  /** The registration as veritee.io's explorer keys it: `staging:<registrationId>` in the staging registry, else the id. */
  registryKey: string;
}

/** The registration's page on veritee.io, the public registry's explorer: its measurements and its verifications. */
export const registryUrl = (s: TeeSettings): string => `https://veritee.io/#explorer/reg/${s.registryKey}`;

const HEX64 = /^[0-9a-f]{64}$/;
const REQUEST_TIMEOUT_MS = 60_000;

/** The settings, when `value` has every field in its form; otherwise null. */
export function teeSettings(value: unknown): TeeSettings | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const urls = [v.attestationUrl, v.wardenUrl];
  if (!urls.every((u) => typeof u === 'string' && /^https?:\/\/[^/?#]+/.test(u))) return null;
  if (typeof v.applicationId !== 'string' || !HEX64.test(v.applicationId)) return null;
  if (typeof v.registrationId !== 'string' || !HEX64.test(v.registrationId)) return null;
  if (v.registryKey !== v.registrationId && v.registryKey !== `staging:${v.registrationId}`) return null;
  return {
    attestationUrl: v.attestationUrl as string,
    wardenUrl: v.wardenUrl as string,
    applicationId: v.applicationId,
    registrationId: v.registrationId,
    registryKey: v.registryKey,
  };
}

/**
 * The URLs as the library takes them. It accepts only https; a loopback http upstream (a local test of the host) is
 * named as https here, since the browser reaches every one of them through the relay and never by its scheme.
 */
const asHttps = (u: string): string => u.replace(/\/+$/, '').replace(/^http:/, 'https:');

/** The library's settings for this deployment. */
export function verifierConfig(s: TeeSettings): VerifierConfig {
  const attestation = asHttps(s.attestationUrl);
  return {
    attestationHost: new URL(attestation).hostname,
    akxServerUrl: `${attestation}/tee_attestation`,
    // The AKX channel binds to the attested enclave key and never uses this; it names the attestation host so that
    // evidence without an enclave key (which the AKX binder refuses anyway) cannot pin some other host.
    proofServerApiUrl: attestation,
    wardenUrl: asHttps(s.wardenUrl),
    applicationId: s.applicationId,
    // The page reads no ledger (see delegatedRegistry): these are never used.
    pointerContractAddress: '',
    indexerUrl: '',
    amdRootCertificates: [...AMD_ROOT_CERTIFICATES],
    // A browser cannot pin a TLS certificate: the Warden is reached over the host's TLS, and its verdict is the
    // second opinion, after the page's own checks.
    wardenTlsCertificate: '',
  };
}

/**
 * A fetch that sends each URL the library uses to the page host's relay path for it, and refuses any other URL
 * before it leaves the page.
 */
export function relayFetch(s: TeeSettings, fetchFn: typeof fetch = (u, i) => globalThis.fetch(u, i)): typeof fetch {
  const c = verifierConfig(s);
  const attestation = `https://${c.attestationHost}`;
  const routes = new Map<string, string>([
    [`${attestation}/attestation.json`, '/tee/attestation/attestation.json'],
    [`${c.akxServerUrl}/enclave-key`, '/tee/attestation/tee_attestation/enclave-key'],
    [`${c.akxServerUrl}/session`, '/tee/attestation/tee_attestation/session'],
    [`${c.akxServerUrl}/session/complete`, '/tee/attestation/tee_attestation/session/complete'],
    [`${c.akxServerUrl}/proxy`, '/tee/attestation/tee_attestation/proxy'],
    [`${c.wardenUrl}/dapps/verify_attestation`, '/tee/warden/dapps/verify_attestation'],
  ]);
  return (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const relay = routes.get(url);
    if (!relay) return Promise.reject(new TypeError(`the page's host relays no request to ${url}`));
    return fetchFn(relay, init);
  };
}

/** The library's checks against the registration's measurements: the Warden makes these, with the registry it reads. */
export const WARDEN_CHECKS: readonly LocalCheckId[] = ['report-fields-vs-record', 'pcrs-0-4-vs-record', 'pcr15-recompute'];

/**
 * The registry step, delegated to the Warden: the page reads no registry, and names the registration the Warden is to
 * look up. The measurements in the record are placeholders that no check reads (the checks that would are the
 * Warden's, see `hardwareChecks`); only its registration id is used, by the Warden client.
 */
export function delegatedRegistry(registrationId: string): LedgerClient {
  return {
    fetchExpectedValues: async (): Promise<ExpectedValues> => {
      const placeholder = expectedValuesFromPin({
        launchMeasurement: '00'.repeat(48),
        imageId: '00'.repeat(16),
        microcodeSvn: 0,
        snpfwSvn: 0,
        pcrs: { 0: '00'.repeat(32), 1: '00'.repeat(32), 2: '00'.repeat(32), 3: '00'.repeat(32), 4: '00'.repeat(32) },
        applicationDiskRoothash: '00'.repeat(32),
      });
      return { ...placeholder, record: { ...placeholder.record, registrationId } };
    },
  };
}

/**
 * The library's own local checks, less the three against the registration's measurements (`WARDEN_CHECKS`), which
 * the Warden makes: the six left check the hardware and the bindings, and need no registration.
 */
export function hardwareChecks(inner: LocalVerifier = new RealLocalVerifier()): LocalVerifier {
  return {
    async verify(evidence, expected, roots, onCheck) {
      const result = await inner.verify(evidence, expected, roots, (c) => {
        if (!WARDEN_CHECKS.includes(c.id)) onCheck?.(c);
      });
      const checks = result.checks.filter((c) => !WARDEN_CHECKS.includes(c.id));
      return { checks, ok: checks.length > 0 && checks.every((c) => c.status === 'passed') };
    },
  };
}

/** The verifier for this deployment, each of its parts fetching through the relay. */
export function attestationVerifier(s: TeeSettings, fetchFn?: typeof fetch): AttestationVerifier {
  const config = verifierConfig(s);
  const fetchImpl = relayFetch(s, fetchFn);
  return new AttestationVerifier({
    evidenceProvider: AkxEvidenceProvider.fromConfig(config, { fetchImpl }),
    ledgerClient: delegatedRegistry(s.registrationId),
    localVerifier: hardwareChecks(),
    wardenClient: RealWardenClient.fromConfig(config, { fetchImpl }),
    channelBinder: AkxChannelBinder.fromConfig(config, { fetchImpl }),
  }, config);
}

const PHASES: Record<string, string> = {
  'obtain-evidence': 'evidence',
  'fetch-expected-values': 'registration',
  'verify-locally': 'hardware checks',
  'warden-verify': 'Warden (registry and software)',
  'bind-channel': 'attested channel',
};

/** One phase event as a short line: "hardware checks: snp-signature-chain passed". */
export function phaseText(e: PhaseEvent): string {
  const name = PHASES[e.phase] ?? e.phase;
  if (e.status === 'check') return `${name}: ${e.check.id} ${e.check.status}`;
  if (e.status === 'failed') return `${name} failed: ${e.error.message}`;
  if (e.status === 'completed') return `${name} done${e.detail ? ` (${e.detail})` : ''}`;
  return `${name}…`;
}

/** What a verification established, for a step's note and the activity log. */
export function reportText(r: VerificationReport): string {
  const checks = r.localVerification.checks;
  const passed = checks.filter((c) => c.status === 'passed').length;
  const mocked = checks.filter((c) => c.mocked).length;
  return [
    `registration ${r.expected.record.registrationId.slice(0, 16)}…`,
    `${passed} of ${checks.length} hardware checks passed${mocked ? ` (${mocked} mocked)` : ''}`,
    `Warden ${r.wardenVerdict.verified ? 'verified the software' : 'disagrees'}`,
    r.evidence.enclaveKey ? `enclave key epoch ${r.evidence.enclaveKey.epoch}` : 'no enclave key',
  ].join(' · ');
}

/** One line of what a verification established, as the page shows it before any key is sent. */
export interface IdentityLine {
  label: string;
  value: string;
  /** The full value, when `value` shortens it. */
  full?: string;
  /** A public page that shows the value, outside this site. */
  link?: { href: string; text: string };
  hint: string;
}

const short = (hex: string): string => (hex.length > 20 ? `${hex.slice(0, 8)}…${hex.slice(-8)}` : hex);

/**
 * What the page shows of a verified UmbraDB: the hardware it checked itself, the software the Warden matched with the
 * registration, the measured app disk, and the channel the keys will go over. Each value is one the audience can
 * compare with the public registry or the build it names.
 */
export function attestedIdentity(r: VerificationReport, s: TeeSettings): IdentityLine[] {
  const checks = r.localVerification.checks;
  const passed = checks.filter((c) => c.status === 'passed').length;
  const disk = r.evidence.attestationJson.applicationDiskRoothash;
  const lines: IdentityLine[] = [
    {
      label: 'Hardware',
      value: `AMD SEV-SNP · ${passed} of ${checks.length} checks passed in this page`,
      hint: 'The report is signed by a key that chains to AMD\'s root certificates, and it binds the enclave\'s key.',
    },
    {
      label: 'Registration',
      value: short(r.expected.record.registrationId),
      full: r.expected.record.registrationId,
      link: { href: registryUrl(s), text: 'veritee.io' },
      hint: `The deployment's entry in the public registry, under application ${short(s.applicationId)}. veritee.io shows its measurements and the verifications the Warden recorded.`,
    },
    {
      label: 'Software',
      value: r.wardenVerdict.verified ? 'matches the registration' : 'does not match the registration',
      hint: `The Warden (${new URL(s.wardenUrl).host}) compared the measurements with the registration.${r.wardenVerdict.recordingJobId ? ` Its record: job ${r.wardenVerdict.recordingJobId}.` : ''}`,
    },
  ];
  if (disk) {
    lines.push({
      label: 'App disk',
      value: short(disk),
      full: disk,
      hint: 'The dm-verity root hash of the software image running in the enclave, as measured at boot.',
    });
  }
  lines.push({
    label: 'Channel',
    value: r.evidence.enclaveKey ? `encrypted to the enclave's key (epoch ${r.evidence.enclaveKey.epoch})` : 'no enclave key',
    hint: 'Only the attested enclave can read what the page sends; the page\'s host relays ciphertext.',
  });
  return lines;
}

/**
 * The attested UmbraDB: one verified session, established on first use (or by `verify`) and kept; the library
 * verifies again when its channel drops or its time is up. A failed verification is not kept, so the next call
 * verifies anew.
 */
export class AttestedUmbra {
  #session: Promise<VerifiedSession> | undefined;
  /** The report of the session in use, once one is established; undefined before, and after a failure or close. */
  #report: VerificationReport | undefined;
  #listeners = new Set<(e: PhaseEvent) => void>();

  constructor(readonly settings: TeeSettings, private readonly verifier: AttestationVerifier = attestationVerifier(settings)) {}

  /** What the current session established, or undefined when no verified session is held. */
  get report(): VerificationReport | undefined {
    return this.#report;
  }

  /** What the activity log and the kept session call this UmbraDB. */
  get label(): string {
    return `attested ${this.settings.attestationUrl}`;
  }

  /** Verifies the deployment unless a verified session is kept; `onPhase` hears each phase meanwhile. */
  async verify(onPhase?: (e: PhaseEvent) => void): Promise<VerificationReport> {
    if (onPhase) this.#listeners.add(onPhase);
    try {
      return (await this.#established()).report;
    } finally {
      if (onPhase) this.#listeners.delete(onPhase);
    }
  }

  /** Sends one UmbraDB call over the attested channel. */
  readonly transport: UmbraTransport = async (req): Promise<UmbraReply> => {
    const session = await this.#established();
    const r = await session.request(req.method === 'POST'
      ? { method: 'POST', path: req.path, body: new TextEncoder().encode(req.body), headers: { 'content-type': 'application/json' }, timeoutMs: REQUEST_TIMEOUT_MS }
      : { method: 'GET', path: req.path, query: req.query, timeoutMs: REQUEST_TIMEOUT_MS });
    return { status: r.status, text: new TextDecoder().decode(r.body) };
  };

  /** Closes the kept session; the next call verifies again. */
  async close(): Promise<void> {
    const s = this.#session;
    this.#session = undefined;
    this.#report = undefined;
    await s?.then((x) => x.close(), () => undefined);
  }

  #established(): Promise<VerifiedSession> {
    this.#session ??= this.#establish().then((session) => {
      this.#report = session.report;
      return session;
    }, (e: unknown) => {
      this.#session = undefined;
      this.#report = undefined;
      throw e;
    });
    return this.#session;
  }

  async #establish(): Promise<VerifiedSession> {
    const entry = logCall('umbra', `Verify UmbraDB's TEE attestation (${this.settings.attestationUrl})`, {
      applicationId: this.settings.applicationId,
      registration: this.settings.registrationId,
      warden: this.settings.wardenUrl,
    });
    // Phases of a later re-verification (inside a request) reach the log as well.
    const onPhase = (e: PhaseEvent) => {
      if (e.status !== 'failed') entry.progress(phaseText(e));
      for (const l of this.#listeners) l(e);
    };
    try {
      const session = await this.verifier.establishVerifiedSession(onPhase);
      entry.done(reportText(session.report), {
        registration: session.report.expected.record.registrationId,
        checks: session.report.localVerification.checks.map((c) => `${c.id}: ${c.status}${c.mocked ? ' (mocked)' : ''} · ${c.detail}`),
        leftToTheWarden: WARDEN_CHECKS,
        warden: session.report.wardenVerdict,
        epoch: session.report.evidence.enclaveKey?.epoch,
      });
      return session;
    } catch (e) {
      entry.fail(e instanceof Error ? e.message : String(e));
      throw e;
    }
  }
}
