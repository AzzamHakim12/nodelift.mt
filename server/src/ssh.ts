import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { Client } from 'ssh2';
import { knownHosts } from './store.js';

// SSH to HVM nodes (and to Linux guests from the Toolkit). Password or keyboard-interactive login,
// host key pinned on first use, sudo through `sudo -S` with the password on stdin (never on a command line).

export interface SshTarget { host: string; port: number; username: string; password: string }

/** Error with a short instruction for the UI. */
/** Ubuntu and many other distributions refuse password login for root, which the lab hit on Ubuntu 22.04 (2026-12-01). */
export function authHint(username: string) {
  return username === 'root'
    ? 'Wrong password, or this host refuses password login for root (Ubuntu and many others do by default: PermitRootLogin prohibit-password). Use an account with sudo instead, for example the user you log in with over SSH.'
    : 'Wrong username or password, or password login is disabled on this host (PasswordAuthentication).';
}

export class SshError extends Error {
  /** kind: what failed, where known ('auth', 'connect', 'run', 'worker'). */
  constructor(message: string, public hint?: string, public kind?: string) { super(message); }
}

export const fingerprintOf = (key: Buffer) => `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

/** Single-quote for a POSIX shell. */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The whole command runs as root, not only its first word: `sudo a && b` would run b as the login user. The password
 * comes on stdin (`-S`), never on the command line.
 */
export const sudoCommand = (cmd: string) => `sudo -S -p '' sh -c ${shq(cmd)}`;

export interface ExecResult { code: number | null; out: string; err: string }

export interface ExecOptions {
  stdin?: string | Buffer;
  sudo?: boolean;
  onData?: (chunk: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class SshSession {
  private c = new Client();
  fingerprint = '';
  root = false;
  private sudoOk: boolean | null = null;

  private constructor(readonly t: SshTarget) {}

  static async open(t: SshTarget, timeoutMs = 20_000): Promise<SshSession> {
    const s = new SshSession(t);
    await s.connect(timeoutMs);
    return s;
  }

  private connect(timeoutMs: number) {
    const { host, port, username, password } = this.t;
    let mismatch: { got: string; pinned: string } | null = null;
    return new Promise<void>((resolve, reject) => {
      this.c.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => password)));
      this.c.once('ready', async () => {
        if (!knownHosts.get(host, port)) knownHosts.pin(host, port, this.fingerprint);
        try {
          const r = await this.exec('id -u');
          this.root = r.out.trim() === '0';
          resolve();
        } catch (e) { reject(e); }
      });
      this.c.once('error', (e: Error & { level?: string; code?: string }) => {
        if (mismatch) {
          return reject(new SshError(
            `The SSH host key of ${host} changed: it now presents ${mismatch.got}, but ${mismatch.pinned} was pinned.`,
            'If the node was reinstalled, remove the pinned key under Connections, HVM hosts, then connect again. Otherwise treat this as a possible interception.',
          ));
        }
        if (e.level === 'client-authentication') {
          return reject(new SshError(`Login to ${host} failed.`, authHint(username), 'auth'));
        }
        if (e.code === 'ECONNREFUSED') return reject(new SshError(`${host}:${port} refused the connection.`, 'Check that SSH runs on that port.'));
        if (e.code === 'ETIMEDOUT' || /Timed out/i.test(e.message)) return reject(new SshError(`${host}:${port} did not answer.`, 'Check the IP, the port and any firewall between the worker and the host.'));
        if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return reject(new SshError(`Cannot resolve ${host}.`, 'Use the IP address, or fix DNS on the worker.'));
        reject(new SshError(`SSH to ${host}: ${e.message}`));
      });
      this.c.connect({
        host, port, username, password,
        tryKeyboard: true,
        readyTimeout: timeoutMs,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 4,
        hostVerifier: (key: Buffer) => {
          this.fingerprint = fingerprintOf(key);
          const pinned = knownHosts.get(host, port);
          if (pinned && pinned.fingerprint !== this.fingerprint) { mismatch = { got: this.fingerprint, pinned: pinned.fingerprint }; return false; }
          return true;
        },
      });
    });
  }

  close() { this.c.end(); }

  /** Run a command. With `sudo`, a non-root user gets `sudo -S` and the password as the first stdin line. */
  exec(cmd: string, o: ExecOptions = {}): Promise<ExecResult> {
    const viaSudo = !!o.sudo && !this.root;
    const full = viaSudo ? sudoCommand(cmd) : cmd;
    return new Promise((resolve, reject) => {
      this.c.exec(full, (err, stream) => {
        if (err) return reject(new SshError(`SSH exec failed: ${err.message}`));
        let out = '';
        let errOut = '';
        let done = false;
        const finish = (code: number | null) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          o.signal?.removeEventListener('abort', onAbort);
          resolve({ code, out, err: errOut });
        };
        const timer = setTimeout(() => { stream.close(); finish(null); }, o.timeoutMs ?? 120_000);
        const onAbort = () => { stream.close(); if (!done) { done = true; clearTimeout(timer); reject(new Error('cancelled')); } };
        o.signal?.addEventListener('abort', onAbort, { once: true });
        stream.on('data', (d: Buffer) => { const t = d.toString('utf8'); out += t; o.onData?.(t); });
        stream.stderr.on('data', (d: Buffer) => { const t = d.toString('utf8'); errOut += t; o.onData?.(t); });
        stream.on('close', (code: number | null) => finish(code));
        if (viaSudo) stream.write(`${this.t.password}\n`);
        if (o.stdin !== undefined) stream.write(o.stdin);
        stream.end();
      });
    });
  }

  /**
   * Run a command whose stdout is binary data and write it to a local file as it arrives (a disk copied off an HVM
   * node). stderr is kept for the error message. Resolves with the exit code and the number of bytes written.
   */
  execToFile(cmd: string, dest: string, o: { sudo?: boolean; signal?: AbortSignal; timeoutMs?: number; onBytes?: (n: number) => void } = {}): Promise<{ code: number | null; bytes: number; err: string }> {
    const viaSudo = !!o.sudo && !this.root;
    const full = viaSudo ? sudoCommand(cmd) : cmd;
    return new Promise((resolve, reject) => {
      this.c.exec(full, (err, stream) => {
        if (err) return reject(new SshError(`SSH exec failed: ${err.message}`));
        const out = fs.createWriteStream(dest, { mode: 0o600 });
        let bytes = 0;
        let errOut = '';
        let done = false;
        let code: number | null = null;
        const end = (e?: Error) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          o.signal?.removeEventListener('abort', onAbort);
          if (e) { out.destroy(); return reject(e); }
          out.end(() => resolve({ code, bytes, err: errOut }));
        };
        const timer = setTimeout(() => { stream.close(); end(new SshError(`${cmd.split(' ')[0]} on ${this.t.host} did not finish in time.`)); }, o.timeoutMs ?? 48 * 3600_000);
        const onAbort = () => { stream.close(); end(new Error('cancelled')); };
        o.signal?.addEventListener('abort', onAbort, { once: true });
        out.on('error', (e) => { stream.close(); end(new SshError(`Writing ${dest} failed: ${e.message}`)); });
        stream.on('data', (d: Buffer) => {
          bytes += d.length;
          o.onBytes?.(bytes);
          // Back-pressure: a slow work folder must not fill the worker's memory.
          if (!out.write(d)) { stream.pause(); out.once('drain', () => stream.resume()); }
        });
        stream.stderr.on('data', (d: Buffer) => { if (errOut.length < 4000) errOut += d.toString('utf8'); });
        stream.on('exit', (c: number | null) => { code = c; });
        stream.on('close', (c: number | null) => { if (code === null) code = c; end(); });
        if (viaSudo) stream.write(`${this.t.password}\n`);
        stream.end();
      });
    });
  }

  /** Confirm sudo works for this user (non-root only). */
  async checkSudo() {
    if (this.root || this.sudoOk) return;
    const r = await this.exec('true', { sudo: true, timeoutMs: 20_000 });
    this.sudoOk = r.code === 0;
    if (!this.sudoOk) {
      const msg = (r.err || r.out).trim();
      throw new SshError(
        `sudo failed for ${this.t.username} on ${this.t.host}${msg ? `: ${msg}` : ''}.`,
        /tty|terminal/i.test(msg) ? 'sudo requires a terminal here (requiretty). Use the root account.' : 'Use root, or a user allowed to run sudo with a password.',
      );
    }
  }

  /** Fresh 0700 folder per run: a fixed /tmp path could be pre-created by another user. */
  async mktemp(prefix: string) {
    const r = await this.exec(`mktemp -d /tmp/${prefix}.XXXXXXXX`);
    const dir = r.out.trim();
    if (r.code !== 0 || !new RegExp(`^/tmp/${prefix}\\.[A-Za-z0-9]+$`).test(dir)) throw new SshError(`mktemp failed on ${this.t.host}: ${(r.err || dir).trim()}`);
    return dir;
  }

  async upload(remotePath: string, data: string | Buffer) {
    const r = await this.exec(`umask 077; cat > ${shq(remotePath)}`, { stdin: data, timeoutMs: 300_000 });
    if (r.code !== 0) throw new SshError(`Upload of ${remotePath} to ${this.t.host} failed: ${r.err.trim()}`);
  }

  /**
   * Upload a kit script and run it in the background with nohup, streaming run.out. If the connection
   * drops, the script still finishes on the remote side (mkinitrd and virsh define must not be cut off).
   */
  async runScript(name: string, content: string | Buffer, args: string, o: { sudo: boolean; onOutput?: (chunk: string) => void; signal?: AbortSignal }) {
    if (o.sudo) await this.checkSudo();
    const dir = await this.mktemp('nodelift');
    await this.upload(`${dir}/${name}`, content);
    const launcher = `#!/bin/sh\ncd ${shq(dir)} || exit 1\nrm -f run.out run.rc\nnohup sh -c 'bash ${name} ${args.replace(/'/g, `'\\''`)} > run.out 2>&1; echo $? > run.rc' >/dev/null 2>&1 </dev/null &\n`;
    await this.upload(`${dir}/run.sh`, launcher);
    const st = await this.exec(`sh ${shq(`${dir}/run.sh`)}`, { sudo: o.sudo });
    if (st.code !== 0) throw new SshError(`Could not start ${name} on ${this.t.host}: ${(st.err || st.out).trim()}`);

    let off = 0;
    let output = '';
    let final = false;
    for (;;) {
      if (o.signal?.aborted) throw new Error('cancelled');
      const r = await this.exec(`cd ${shq(dir)}; tail -c +${off + 1} run.out 2>/dev/null; echo; echo "__NLRC__$(cat run.rc 2>/dev/null)"`);
      const idx = r.out.lastIndexOf('\n__NLRC__');
      // The marker search starts at the newline the poll's own `echo` adds, so `chunk` is exactly the new bytes.
      const chunk = idx < 0 ? r.out : r.out.slice(0, idx);
      if (chunk) { output += chunk; off += Buffer.byteLength(chunk); o.onOutput?.(chunk); }
      const rc = idx < 0 ? '' : r.out.slice(idx + '\n__NLRC__'.length).trim();
      if (final) {
        await this.exec(`rm -rf ${shq(dir)}`, { sudo: o.sudo }).catch(() => {});
        return { code: rc === '' ? null : Number(rc), output };
      }
      if (rc !== '') { final = true; continue; }
      await new Promise((res) => setTimeout(res, 1000));
    }
  }

  /** Remote port forward: connections to 127.0.0.1:<remotePort> on the host reach 127.0.0.1:<localPort> here. */
  forwardIn(localPort: number): Promise<{ remotePort: number; close: () => void }> {
    return new Promise((resolve, reject) => {
      this.c.forwardIn('127.0.0.1', 0, (err, remotePort) => {
        if (err) {
          return reject(new SshError(
            `${this.t.host} refused SSH port forwarding: ${err.message}.`,
            'Allow it for this user in /etc/ssh/sshd_config on the HVM node (AllowTcpForwarding yes), then reload sshd.',
          ));
        }
        this.c.on('tcp connection', (info, accept, rejectConn) => {
          if (info.destPort !== remotePort) return rejectConn();
          const ch = accept();
          const sock = net.connect(localPort, '127.0.0.1');
          ch.pipe(sock).pipe(ch);
          sock.on('error', () => ch.close());
          ch.on('error', () => sock.destroy());
        });
        resolve({ remotePort, close: () => this.c.unforwardIn('127.0.0.1', remotePort, () => {}) });
      });
    });
  }
}
