import net from 'node:net';

// Minimal NBD client (fixed newstyle handshake, simple replies), enough to write into a local qemu-nbd export.
// Protocol: https://github.com/NetworkBlockDevice/nbd/blob/master/doc/proto.md

const NBDMAGIC = 0x4e42444d41474943n;
const IHAVEOPT = 0x49484156454f5054n;
const FLAG_FIXED_NEWSTYLE = 1;
const FLAG_NO_ZEROES = 2;
const OPT_EXPORT_NAME = 1;
const REQUEST_MAGIC = 0x25609513;
const REPLY_MAGIC = 0x67446698;
const CMD_WRITE = 1;
const CMD_DISC = 2;
const CMD_FLUSH = 3;

/** Reads exact byte counts from a socket, in order. */
class Reader {
  private buf = Buffer.alloc(0);
  private waiting: { n: number; res: (b: Buffer) => void; rej: (e: Error) => void } | null = null;
  private failed: Error | null = null;

  constructor(sock: net.Socket) {
    sock.on('data', (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
    const fail = (e: Error) => { this.failed = e; this.waiting?.rej(e); this.waiting = null; };
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('NBD connection closed')));
  }

  private pump() {
    const w = this.waiting;
    if (!w || this.buf.length < w.n) return;
    const out = this.buf.subarray(0, w.n);
    this.buf = this.buf.subarray(w.n);
    this.waiting = null;
    w.res(Buffer.from(out));
  }

  read(n: number): Promise<Buffer> {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((res, rej) => { this.waiting = { n, res, rej }; this.pump(); });
  }
}

export class NbdClient {
  private handle = 0n;

  private constructor(private sock: net.Socket, private rd: Reader, readonly size: number) {}

  /** Connects to a unix socket or host:port export and negotiates the default export (""). */
  static async connect(target: { path: string } | { host: string; port: number }): Promise<NbdClient> {
    const sock = await new Promise<net.Socket>((res, rej) => {
      const s = 'path' in target ? net.connect(target.path) : net.connect(target.port, target.host);
      s.once('connect', () => res(s));
      s.once('error', rej);
    });
    const rd = new Reader(sock);
    try {
      const hello = await rd.read(18);
      if (hello.readBigUInt64BE(0) !== NBDMAGIC || hello.readBigUInt64BE(8) !== IHAVEOPT) throw new Error('Not an NBD newstyle server');
      const serverFlags = hello.readUInt16BE(16);
      if (!(serverFlags & FLAG_FIXED_NEWSTYLE)) throw new Error('The NBD server does not offer fixed newstyle');
      const noZeroes = !!(serverFlags & FLAG_NO_ZEROES);
      const cf = Buffer.alloc(4);
      cf.writeUInt32BE(FLAG_FIXED_NEWSTYLE | (noZeroes ? FLAG_NO_ZEROES : 0));
      const opt = Buffer.alloc(16);
      opt.writeBigUInt64BE(IHAVEOPT, 0);
      opt.writeUInt32BE(OPT_EXPORT_NAME, 8);
      opt.writeUInt32BE(0, 12);
      sock.write(Buffer.concat([cf, opt]));
      const info = await rd.read(noZeroes ? 10 : 134);
      const size = Number(info.readBigUInt64BE(0));
      return new NbdClient(sock, rd, size);
    } catch (e) {
      sock.destroy();
      throw e;
    }
  }

  private async request(type: number, offset: number, data?: Buffer, length = 0) {
    const h = ++this.handle;
    const head = Buffer.alloc(28);
    head.writeUInt32BE(REQUEST_MAGIC, 0);
    head.writeUInt16BE(0, 4);
    head.writeUInt16BE(type, 6);
    head.writeBigUInt64BE(h, 8);
    head.writeBigUInt64BE(BigInt(offset), 16);
    head.writeUInt32BE(data ? data.length : length, 24);
    const ok = this.sock.write(data ? Buffer.concat([head, data]) : head);
    if (!ok) await new Promise<void>((r) => this.sock.once('drain', () => r()));
    if (type === CMD_DISC) return;
    const rep = await this.rd.read(16);
    if (rep.readUInt32BE(0) !== REPLY_MAGIC) throw new Error('Unexpected NBD reply');
    const err = rep.readUInt32BE(4);
    if (rep.readBigUInt64BE(8) !== h) throw new Error('NBD reply out of order');
    if (err) throw new Error(`NBD error ${err} at offset ${offset}`);
  }

  /** Writes one buffer at `offset`. Keep buffers at or under 32 MiB (qemu-nbd's limit). */
  write(offset: number, data: Buffer) {
    if (offset + data.length > this.size) return Promise.reject(new Error(`NBD write past the end (${offset + data.length} > ${this.size})`));
    return this.request(CMD_WRITE, offset, data);
  }

  flush() { return this.request(CMD_FLUSH, 0); }

  async close() {
    await this.request(CMD_DISC, 0).catch(() => {});
    this.sock.end();
    this.sock.destroy();
  }
}
