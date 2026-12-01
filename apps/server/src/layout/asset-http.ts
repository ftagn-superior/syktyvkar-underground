import { extname, resolve } from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { worldEncodings, type EncodedPublication, type WorldEncodings } from './encoded.js';

const immutable = 'public, max-age=31536000, immutable';
const codings = [...worldEncodings, 'identity'] as const;
type Coding = (typeof codings)[number];

function acceptableCodings(header: string | undefined) {
  if (!header) return ['identity'] as const;
  const weights = new Map<string, number>();
  for (const entry of header.toLowerCase().split(',')) {
    const [coding, ...parameters] = entry.split(';').map((part) => part.trim());
    const q = parameters.find((parameter) => /^q\s*=/.test(parameter));
    const weight = q === undefined ? 1 : Number(q.split('=')[1]);
    if (coding && weight >= 0 && weight <= 1) weights.set(coding, weight);
  }
  const wildcard = weights.get('*');
  const weight = (coding: Coding) =>
    weights.get(coding) ??
    (coding === 'identity' ? (wildcard === 0 ? 0 : Number.MIN_VALUE) : (wildcard ?? 0));
  // Use server preference (Brotli, gzip, identity) for equal weights.
  return codings.filter((coding) => weight(coding) > 0).sort((a, b) => weight(b) - weight(a));
}

export function sendWorldAsset(
  req: Request,
  res: Response,
  next: NextFunction,
  publication: EncodedPublication,
  file: string,
  encoded: WorldEncodings,
) {
  res.vary('Accept-Encoding');
  const sha = encoded.sha(publication, file);
  const extension = extname(file);
  const choices = acceptableCodings(req.get('Accept-Encoding'));
  const allowIdentity = choices.includes('identity');

  const sendIdentity = (pending = false) => {
    res.sendFile(resolve(publication.directory, file), {
      lastModified: !pending,
      headers: { 'Cache-Control': pending ? 'no-cache' : immutable },
    });
  };
  const sendNext = (start: number) => {
    for (let index = start; index < choices.length; index++) {
      const coding = choices[index];
      if (coding === 'identity') return sendIdentity();
      const state = encoded.state(sha, coding);
      if (state === 'skipped') continue;
      if (sha && state === 'ready') {
        res.type(extension === '.glb' ? 'model/gltf-binary' : extension);
        res.sendFile(
          encoded.path(sha, coding),
          {
            acceptRanges: false,
            lastModified: false,
            headers: {
              'Content-Encoding': coding,
              'Cache-Control': immutable,
              ETag: `W/"${sha}-${coding}"`,
            },
          },
          (error: NodeJS.ErrnoException | undefined) => {
            if (!error || res.destroyed) return;
            if (!res.headersSent) {
              for (const header of ['Content-Encoding', 'Content-Length', 'Cache-Control', 'ETag'])
                res.removeHeader(header);
              if (error.code === 'ENOENT') {
                encoded.missing(sha, coding);
                if (allowIdentity) return sendIdentity(true);
                return sendNext(index + 1);
              }
            }
            next(error);
          },
        );
        return;
      }
      if (allowIdentity) return sendIdentity(true);
    }
    res.set('Cache-Control', 'no-cache').status(406).end();
  };
  sendNext(0);
}
