import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { mountInfo, validateAccess } from './datastores.js';

// SMB/CIFS share (e.g. a folder shared from a Windows PC) mounted read-write as
// the work folder. Credentials go into a 0600 file, never onto the command line.

const run = promisify(execFile);
export const DEFAULT_SMB_OPTIONS = 'vers=3.0';

export interface SmbShare {
  source: string;        // //host/share[/sub]
  mountPath: string;
  username: string;
  password?: string;     // only present in memory; persisted encrypted by store.ts
  domain?: string;
  mountOptions?: string;
}

/** Accepts \\host\share, //host/share or host/share; returns //host/share. */
export function normalizeShare(input: string): string {
  let s = input.trim().replace(/\\/g, '/');
  if (!s.startsWith('//')) s = '//' + s.replace(/^\/+/, '');
  return s.replace(/\/+$/, '');
}

export function validateSmb(s: SmbShare): string | null {
  if (!/^\/\/[\w.-]+\/[^\s'"]+$/.test(s.source)) return 'Alamat share harus berbentuk \\\\server\\share, misalnya \\\\10.12.130.222\\vmmwork.';
  if (/^[a-z]\$?$/i.test(s.source.split('/')[3] ?? '')) {
    // \\host\E$ works only for administrators and exposes the whole drive.
    return 'Use a shared folder (for example \\\\10.12.130.222\\vmmwork), not a drive share such as E$.';
  }
  if (!s.username) return 'The Windows username is required.';
  if (s.mountOptions && !/^[\w=,.-]+$/.test(s.mountOptions)) return 'Mount options may only contain letters, digits, commas, dots, = and -.';
  if (s.mountOptions && /(credentials|username|password|user|pass)=/i.test(s.mountOptions)) return 'Do not put credentials in the mount options; use the username and password fields.';
  return validateAccess({ datastore: '_work', mode: 'mount', mountPath: s.mountPath });
}

function credFile(s: SmbShare) {
  const slug = s.mountPath.replace(/[^a-z0-9]+/gi, '_');
  return path.join(config.dataDir, `smb${slug}.cred`);
}

function writeCredFile(s: SmbShare) {
  const file = credFile(s);
  const lines = [`username=${s.username}`, `password=${s.password ?? ''}`];
  if (s.domain) lines.push(`domain=${s.domain}`);
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

function options(s: SmbShare, cred: string) {
  return [`credentials=${cred}`, s.mountOptions || DEFAULT_SMB_OPTIONS, 'uid=0', 'gid=0', 'file_mode=0660', 'dir_mode=0770', 'nosuid', 'nodev'].join(',');
}

export function smbManualCommand(s: SmbShare) {
  const dom = s.domain ? `,domain=${s.domain}` : '';
  return `sudo apt install -y cifs-utils && sudo mkdir -p ${s.mountPath} && sudo mount -t cifs ${s.source} ${s.mountPath} -o username=${s.username}${dom},${s.mountOptions || DEFAULT_SMB_OPTIONS},uid=0,gid=0,nosuid,nodev`;
}

export function smbFstabLine(s: SmbShare) {
  return `${s.source} ${s.mountPath} cifs ${options(s, credFile(s))},_netdev,nofail 0 0`;
}

function explain(err: string) {
  if (/error\(13\)|Permission denied/i.test(err)) return ' Wrong username or password, or this user has no access to the share.';
  if (/error\(112\)|Host is down|error\(113\)|No route/i.test(err)) return ' The worker cannot reach port 445 on Windows. Check the IP and Windows Firewall (File and Printer Sharing).';
  if (/error\(2\)|No such file/i.test(err)) return ' Share name not found. Check the share name in Windows (right-click the folder, Properties, Sharing).';
  if (/error\(95\)|Operation not supported/i.test(err)) return ' SMB version mismatch. Try vers=2.1 or vers=3.1.1.';
  if (/wrong fs type|bad option|helper program/i.test(err)) return ' The cifs-utils package is not installed on the worker (sudo apt install cifs-utils).';
  return '';
}

export async function mountSmb(s: SmbShare): Promise<{ ok: boolean; message: string; command?: string }> {
  if (config.mock) return { ok: true, message: `Mount (simulated) ${s.source} at ${s.mountPath}.` };
  if (mountInfo(s.mountPath).mounted) return { ok: true, message: `${s.mountPath} is already mounted.` };
  if (!(typeof process.getuid === 'function' && process.getuid() === 0)) {
    return { ok: false, message: 'The server is not running as root, so it cannot mount by itself. Run this command on the worker (it asks for the password):', command: smbManualCommand(s) };
  }
  if (!s.password) return { ok: false, message: 'The password is required.' };
  fs.mkdirSync(s.mountPath, { recursive: true });
  const cred = writeCredFile(s);
  try {
    await run('mount', ['-t', 'cifs', s.source, s.mountPath, '-o', options(s, cred)], { timeout: 60_000 });
    return { ok: true, message: `${s.source} mounted at ${s.mountPath} (${/(^|,)ro(,|$)/.test(s.mountOptions ?? '') ? 'read-only' : 'read-write'}).` };
  } catch (e) {
    const err = ((e as { stderr?: string }).stderr || (e as Error).message).trim();
    return { ok: false, message: `Mount failed: ${err}.${explain(err)}` };
  }
}
