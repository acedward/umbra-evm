// The unpatched Passport client modules of the build in $PASSPORT_DIR (Node's `node:crypto` versions), for checking
// the browser patch against them.

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function passportDir(): string {
  const dir = process.env.PASSPORT_DIR;
  if (!dir) throw new Error('set PASSPORT_DIR to the Passport build the page is vendored from');
  return resolve(dir);
}

/** `contract/src/wallet/<name>.ts` of the Passport build, untyped. */
export async function upstream(name: string): Promise<any> {
  return import(pathToFileURL(join(passportDir(), 'contract', 'src', 'wallet', `${name}.ts`)).href);
}

export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
export const unhex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, 'hex'));
