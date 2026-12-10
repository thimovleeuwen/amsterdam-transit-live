/**
 * Read individual files out of a large remote ZIP (the 280 MB national GTFS feed)
 * using HTTP range requests, so we only download the parts we need.
 */
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import zlib from 'node:zlib';

interface Entry {
  name: string;
  method: number;
  compressedSize: number;
  localHeaderOffset: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch() with retry/backoff on 429 and 5xx (OVapi rate-limits bursts). */
export async function politeFetch(url: string, init: RequestInit = {}, attempts = 5): Promise<Response> {
  let delay = 5_000;
  for (let i = 0; ; i++) {
    const res = await fetch(url, init);
    if (res.status !== 429 && res.status < 500) return res;
    if (i >= attempts - 1) return res;
    await res.body?.cancel();
    await sleep(delay);
    delay *= 2;
  }
}

export class RemoteZip {
  private entries = new Map<string, Entry>();
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  private async range(start: number, end: number): Promise<Response> {
    const res = await politeFetch(this.url, { headers: { Range: `bytes=${start}-${end}` } });
    if (res.status !== 206) throw new Error(`Range request failed: HTTP ${res.status}`);
    return res;
  }

  private async rangeBuffer(start: number, end: number): Promise<Buffer> {
    return Buffer.from(await (await this.range(start, end)).arrayBuffer());
  }

  async open(): Promise<void> {
    const head = await politeFetch(this.url, { method: 'HEAD' });
    const size = Number(head.headers.get('content-length'));
    if (!size) throw new Error('Could not determine ZIP size');

    const tailLen = Math.min(size, 65_557 + 20 + 56);
    const tail = await this.rangeBuffer(size - tailLen, size - 1);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error('ZIP end-of-central-directory not found');
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    const eocd64 = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
    if (eocd64 >= 0) {
      cdSize = Number(tail.readBigUInt64LE(eocd64 + 40));
      cdOffset = Number(tail.readBigUInt64LE(eocd64 + 48));
    }

    const cd = await this.rangeBuffer(cdOffset, cdOffset + cdSize - 1);
    for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50; ) {
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      let compressedSize = cd.readUInt32LE(p + 20);
      let localHeaderOffset = cd.readUInt32LE(p + 42);
      // ZIP64 extra field holds the real sizes/offsets when the 32-bit fields are maxed out.
      if (compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        let e = p + 46 + nameLen;
        const end = e + extraLen;
        while (e + 4 <= end) {
          const id = cd.readUInt16LE(e);
          const len = cd.readUInt16LE(e + 2);
          if (id === 0x0001) {
            let q = e + 4;
            if (cd.readUInt32LE(p + 24) === 0xffffffff) q += 8; // uncompressed size
            if (compressedSize === 0xffffffff) { compressedSize = Number(cd.readBigUInt64LE(q)); q += 8; }
            if (localHeaderOffset === 0xffffffff) localHeaderOffset = Number(cd.readBigUInt64LE(q));
          }
          e += 4 + len;
        }
      }
      this.entries.set(name, { name, method: cd.readUInt16LE(p + 10), compressedSize, localHeaderOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
  }

  /** Stream a file's lines. */
  async *lines(name: string): AsyncGenerator<string> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`${name} not found in ZIP`);
    const lh = await this.rangeBuffer(entry.localHeaderOffset, entry.localHeaderOffset + 29);
    const dataStart = entry.localHeaderOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const res = await this.range(dataStart, dataStart + entry.compressedSize - 1);
    let stream: NodeJS.ReadableStream = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
    if (entry.method === 8) stream = stream.pipe(zlib.createInflateRaw());
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) yield line;
  }
}

/** Minimal CSV line parser (GTFS quoting rules). */
export function parseCsvLine(line: string): string[] {
  if (!line.includes('"')) return line.split(',');
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** Iterate a CSV file in the ZIP as records keyed by header. */
export async function* csvRecords(zip: RemoteZip, name: string): AsyncGenerator<Record<string, string>> {
  let header: string[] | null = null;
  for await (const raw of zip.lines(name)) {
    const line = header ? raw : raw.replace(/^﻿/, '');
    if (!line) continue;
    const cols = parseCsvLine(line);
    if (!header) { header = cols; continue; }
    const rec: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) rec[header[i]] = cols[i] ?? '';
    yield rec;
  }
}
