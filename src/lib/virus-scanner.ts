/**
 * Virus scanners behind one interface (used by the scan-file job, src/services/file-scan.service.ts).
 *
 *  - clamav: the clamd daemon over TCP (CLAMAV_HOST, CLAMAV_PORT), INSTREAM command: the file
 *    is streamed from storage in chunks, never loaded whole. No extra library (node:net).
 *  - Tests replace the scanner with setVirusScannerForTests().
 *
 * A scan either answers (clean, or infected with the signature name) or throws (scanner down,
 * timeout, protocol error); the job decides what a throw means (retry, then "failed").
 */
import { connect } from 'node:net';
import type { Readable } from 'node:stream';
import { env } from '../config/env.js';

export type ScanVerdict = { infected: false } | { infected: true; signature: string };

export interface VirusScanner {
  readonly engine: string;
  scan(source: Readable, options: { timeoutMs: number }): Promise<ScanVerdict>;
}

/** An error with a short, loggable reason (never file content or links). */
export class ScanError extends Error {
  constructor(
    readonly reason: 'timeout' | 'scanner_unreachable' | 'scanner_error',
    message: string,
  ) {
    super(message);
    this.name = 'ScanError';
  }
}

/** clamd INSTREAM: "zINSTREAM\0", then <4-byte big-endian length><chunk>..., then 0 length. */
export function clamdScanner(host: string, port: number): VirusScanner {
  return {
    engine: 'clamav',
    scan(source, { timeoutMs }) {
      return new Promise<ScanVerdict>((resolve, reject) => {
        const socket = connect({ host, port });
        let answer = '';
        let settled = false;
        const finish = (err: Error | null, verdict?: ScanVerdict) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          source.destroy();
          if (err) reject(err);
          else resolve(verdict!);
        };
        const timer = setTimeout(
          () => finish(new ScanError('timeout', `The scan took longer than ${timeoutMs} ms`)),
          timeoutMs,
        );
        socket.on('error', (err: NodeJS.ErrnoException) =>
          finish(
            new ScanError(
              err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'EHOSTUNREACH'
                ? 'scanner_unreachable'
                : 'scanner_error',
              `clamd: ${err.code ?? err.name}`,
            ),
          ),
        );
        socket.on('data', (chunk: Buffer) => {
          answer += chunk.toString('utf8');
        });
        socket.on('end', () => {
          // "stream: OK\0" or "stream: Eicar-Signature FOUND\0" or "... ERROR\0".
          const text = answer.replace(/\0/g, '').trim();
          if (/:\s*OK$/.test(text)) return finish(null, { infected: false });
          const found = /:\s*(.+)\s+FOUND$/.exec(text);
          if (found) return finish(null, { infected: true, signature: found[1].slice(0, 200) });
          finish(
            new ScanError('scanner_error', `clamd answered: ${text.slice(0, 200) || 'nothing'}`),
          );
        });
        socket.on('connect', () => {
          socket.write('zINSTREAM\0');
          source.on('data', (chunk: Buffer) => {
            const size = Buffer.alloc(4);
            size.writeUInt32BE(chunk.length);
            if (!socket.write(Buffer.concat([size, chunk]))) {
              source.pause();
              socket.once('drain', () => source.resume());
            }
          });
          source.on('end', () => socket.write(Buffer.alloc(4)));
          source.on('error', (err) =>
            finish(new ScanError('scanner_error', `Could not read the file: ${err.name}`)),
          );
        });
      });
    },
  };
}

let override: VirusScanner | null | undefined;

/** Tests: a fake scanner (or null for "no scanner configured"); undefined restores the real one. */
export function setVirusScannerForTests(scanner: VirusScanner | null | undefined): void {
  override = scanner;
}

/** The configured scanner, or null when none is (CLAMAV_HOST unset). */
export function virusScanner(): VirusScanner | null {
  if (override !== undefined) return override;
  return env.CLAMAV_HOST ? clamdScanner(env.CLAMAV_HOST, env.CLAMAV_PORT) : null;
}
