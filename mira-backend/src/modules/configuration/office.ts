import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import { TextDecoder } from 'node:util';
import { SaxesParser } from 'saxes';
import { fromBuffer, type Entry } from 'yauzl';
import { AppError } from '../../utils/errors.js';

const compressedLimit = 5 * 1024 * 1024;
const expandedLimit = 30 * 1024 * 1024;
const maxEntries = 256;
const archiveError = (reason: string) => new AppError('INVALID_OFFICE_FILE', reason, 400);

export async function readOfficeFile(path: string): Promise<Buffer> {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > compressedLimit) throw archiveError('Use a regular Office file of at most 5 MiB.');
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      length += chunk.length;
      if (length > compressedLimit) throw archiveError('Office file exceeds 5 MiB.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  } finally { await file.close(); }
}

export interface XmlElement {
  name: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  text: string;
}

export function parseXml(bytes: Buffer): XmlElement {
  const root: XmlElement = { name: '', attributes: {}, children: [], text: '' };
  const stack = [root];
  let nodes = 0;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw archiveError('Office XML cannot contain a document type declaration.'); });
  parser.on('opentag', tag => {
    if (++nodes > 250_000 || stack.length > 64) throw archiveError('Office XML is too complex.');
    const element: XmlElement = {
      name: tag.local,
      attributes: Object.fromEntries(Object.values(tag.attributes).map(attr => [attr.name, attr.value])),
      children: [], text: '',
    };
    stack.at(-1)!.children.push(element);
    stack.push(element);
  });
  parser.on('closetag', () => { stack.pop(); });
  const append = (text: string) => { stack.at(-1)!.text += text; };
  parser.on('text', append);
  parser.on('cdata', append);
  try { parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close(); }
  catch (error) {
    if (error instanceof AppError) throw error;
    throw archiveError('Office XML is malformed or uses an unsupported encoding.');
  }
  return root.children[0]!;
}

export function child(element: XmlElement | undefined, name: string) {
  return element?.children.find(entry => entry.name === name);
}

export function containedText(element: XmlElement, name: string): string {
  if (element.name === name) return element.text;
  return element.children.map(entry => containedText(entry, name)).join('');
}

function checkEntry(entry: Entry) {
  const name = entry.fileName;
  return !/^\w:|^\/|[\\\u0000-\u001f]/.test(name)
    && !name.split('/').includes('..') && !entry.isEncrypted()
    && ((entry.externalFileAttributes >>> 16) & 0o170000) !== 0o120000
    && !/(?:^|\/)(?:embeddings|externalLinks|activeX|customUI)\/|vbaProject|\.bin$/i.test(name);
}

export async function readOfficeArchive(bytes: Buffer): Promise<Map<string, Buffer>> {
  if (bytes.length > compressedLimit) throw archiveError('Office file exceeds 5 MiB.');
  const archive = await new Promise<import('yauzl').ZipFile>((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, zip) => {
      if (error) reject(archiveError('Office file is not a readable ZIP archive.'));
      else resolve(zip);
    });
  });
  if (archive.entryCount > maxEntries) { archive.close(); throw archiveError('Office archive has too many entries.'); }
  return new Promise((resolve, reject) => {
    const files = new Map<string, Buffer>();
    const seen = new Set<string>();
    let total = 0;
    let expanded = 0;
    const fail = (error: unknown) => {
      archive.close();
      reject(error instanceof AppError ? error : archiveError('Office archive is damaged.'));
    };
    archive.on('error', fail);
    archive.on('end', () => resolve(files));
    archive.on('entry', (entry: Entry) => {
      const name = entry.fileName.toLowerCase();
      if (seen.has(name) || !checkEntry(entry)) return fail(archiveError('Office archive contains a duplicate or unsafe entry.'));
      seen.add(name);
      total += entry.uncompressedSize;
      if (total > expandedLimit) return fail(archiveError('Office archive expands beyond 30 MiB.'));
      if (name.endsWith('/')) { archive.readEntry(); return; }
      archive.openReadStream(entry, async (error, stream) => {
        if (error || !stream) return fail(error);
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of stream) {
            expanded += chunk.length;
            if (expanded > expandedLimit) throw archiveError('Office archive expands beyond 30 MiB.');
            chunks.push(chunk);
          }
          const data = Buffer.concat(chunks);
          if (name.endsWith('.rels')) {
            const relationships = parseXml(data);
            if (relationships.children.some(rel => rel.attributes.TargetMode?.toLowerCase() === 'external')) {
              throw archiveError('Office archive contains an external relationship.');
            }
          }
          if (name === '[content_types].xml' && /macroEnabled|vbaProject|oleObject/i.test(data.toString('utf8'))) {
            throw archiveError('Office archive contains active content.');
          }
          files.set(entry.fileName, data);
          archive.readEntry();
        } catch (failure) { fail(failure); }
      });
    });
    archive.readEntry();
  });
}

export function internalPart(base: string, target: string): string {
  if (!target || /[\\:%?#]/.test(target)) throw archiveError('Invalid Office document relationship.');
  const path = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(base, target));
  if (!path.startsWith(`${base}/`)) throw archiveError('Office relationship leaves its document directory.');
  return path;
}
