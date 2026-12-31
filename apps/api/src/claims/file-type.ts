import type { ClaimFileType } from '@arca/contracts';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' satisfies ClaimFileType;
const START = { pdf: Buffer.from('%PDF-'), jpeg: Buffer.from([0xff, 0xd8, 0xff]), png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  zip: Buffer.from([0x50, 0x4b, 0x03, 0x04]) };

/** What a file is by its own bytes, whatever its name and its sender say; null when it is none of the four types a claim takes. */
export function sniff(bytes: Uint8Array): ClaimFileType | null {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const starts = (with_: Buffer) => file.subarray(0, with_.length).equals(with_);
  if (starts(START.pdf)) return 'application/pdf';
  if (starts(START.jpeg)) return 'image/jpeg';
  if (starts(START.png)) return 'image/png';
  if (!starts(START.zip)) return null;
  const names = zipNames(file);
  // The format fixes no name for the main part, and Word on the web numbers it. A document with macros is another type (DOCM), and Word
  // opens none under this one.
  return names.some(name => /^word\/document\d*\.xml$/.test(name)) && !names.some(name => /^word\/vbaProject\d*\.bin$/i.test(name)) ? DOCX : null;
}

/** The names in the directory at the end of a ZIP; none when it has no whole one. Every offset comes from the sender, so each is checked. */
function zipNames(file: Buffer): string[] {
  let end = file.length - 22;
  // The end record is the last thing in the file but for a comment of 64 KB at most.
  for (const last = Math.max(0, end - 0xffff); end >= last && file.readUInt32LE(end) !== 0x06054b50; end--);
  if (end < 0 || file.readUInt32LE(end) !== 0x06054b50) return [];
  const names: string[] = [];
  let at = file.readUInt32LE(end + 16);
  for (let left = file.readUInt16LE(end + 10); left > 0; left--) {
    if (at + 46 > end || file.readUInt32LE(at) !== 0x02014b50) return [];
    const name = at + 46, next = name + file.readUInt16LE(at + 28);
    names.push(file.toString('latin1', name, next));
    at = next + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
  }
  return names;
}

const EXTENSIONS: Readonly<Record<ClaimFileType, readonly [string, ...string[]]>> = { 'application/pdf': ['.pdf'], [DOCX]: ['.docx'],
  'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'] };
const NAME_MAX = 255;

/**
 * The name a document is listed and downloaded under: the sender's, without its path or anything invisible, and always ending in the
 * extension of what the file is. A PDF called `invoice.exe` must not reach somebody's computer as a program.
 */
export function documentName(given: string, type: ClaimFileType): string {
  const own = given.normalize('NFC').split(/[/\\]/).at(-1)!.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim();
  const known = EXTENSIONS[type].find(extension => own.toLowerCase().endsWith(extension));
  const extension = known ? own.slice(-known.length) : EXTENSIONS[type][0];
  const stem = (known ? own.slice(0, -known.length) : own).replace(/^[.\s]+/, '').slice(0, NAME_MAX - extension.length)
    // Cut through a character of two units, its first half says nothing.
    .replace(/[\ud800-\udbff]$/, '').trimEnd();
  return `${stem || 'document'}${extension}`;
}
