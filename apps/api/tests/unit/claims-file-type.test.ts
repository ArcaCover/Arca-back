import { describe, expect, it } from 'vitest';
import { documentName, sniff } from '../../src/claims/file-type.js';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const text = (value: string) => new TextEncoder().encode(value);

/** A ZIP with these names and no content, as a DOCX is one: local headers, the directory and its end. */
function zip(names: string[], comment = ''): Uint8Array {
  const files = names.map(name => Buffer.from(name));
  const local = files.map(name => {
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(name.length, 26);
    return Buffer.concat([head, name]);
  });
  let offset = 0;
  const directory = Buffer.concat(files.map((name, index) => {
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    offset += local[index]!.length;
    return Buffer.concat([entry, name]);
  }));
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(comment.length, 20);
  return new Uint8Array(Buffer.concat([...local, directory, end, Buffer.from(comment)]));
}

describe('sniff', () => {
  it('knows the four types by their bytes', () => {
    expect(sniff(text('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniff(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe('image/jpeg');
    expect(sniff(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(sniff(zip(['[Content_Types].xml', '_rels/.rels', 'word/document.xml']))).toBe(DOCX);
    expect(sniff(zip(['word/document.xml'], 'a comment after the directory'))).toBe(DOCX);
  });
  it('knows a Word document whose main part has a number, as Word on the web writes it', () => {
    expect(sniff(zip(['[Content_Types].xml', '_rels/.rels', 'word/document2.xml']))).toBe(DOCX);
    for (const name of ['word/document2.xml.txt', 'word/documents.xml', 'word/embeddings/document2.xml', 'evil/word/document2.xml']) {
      expect(sniff(zip([name])), name).toBeNull();
    }
  });
  it('refuses a program, a web page, plain text and an empty file', () => {
    for (const bytes of [text('MZ\x90\0'), text('<html><script>'), text('hello'), text(' %PDF-1.7'), new Uint8Array(), new Uint8Array([0xff, 0xd8])]) {
      expect(sniff(bytes)).toBeNull();
    }
  });
  it('refuses a ZIP that is not a Word document, or one with macros', () => {
    expect(sniff(zip(['setup.exe', 'readme.txt']))).toBeNull();
    expect(sniff(zip(['xl/workbook.xml']))).toBeNull();
    // Only the directory counts: the name inside a comment or another file's name is not the file.
    expect(sniff(zip(['a.txt'], 'word/document.xml'))).toBeNull();
    expect(sniff(zip(['evil/word/document.xml']))).toBeNull();
    for (const main of ['word/document.xml', 'word/document2.xml']) for (const macros of ['word/vbaProject.bin', 'word/vbaProject2.bin']) {
      expect(sniff(zip([main, macros])), `${main} ${macros}`).toBeNull();
    }
  });
  it('reads a ZIP cut anywhere, or with a directory that lies, without failing', () => {
    const whole = zip(['word/document.xml']);
    for (let size = 0; size < whole.length; size++) expect(sniff(whole.slice(0, size)), `cut at ${size}`).toBeNull();
    for (const field of [10, 16]) {
      const lying = whole.slice();
      lying.fill(0xff, lying.length - 22 + field, lying.length - 22 + field + 2);
      expect(() => sniff(lying)).not.toThrow();
    }
  });
  it('reads bytes that are a window of a larger buffer', () => {
    const whole = zip(['word/document.xml']);
    const larger = new Uint8Array(whole.length + 20);
    larger.set(whole, 7);
    expect(sniff(larger.subarray(7, 7 + whole.length))).toBe(DOCX);
  });
});

describe('documentName', () => {
  const pdf = (name: string) => documentName(name, 'application/pdf');
  it('keeps an ordinary name as it is', () => {
    expect(pdf('Demand letter (final) – Peña.PDF')).toBe('Demand letter (final) – Peña.PDF');
    expect(documentName('scan.jpeg', 'image/jpeg')).toBe('scan.jpeg');
  });
  it('drops the path, whichever way its slashes lean', () => {
    expect(pdf('../../etc/passwd.pdf')).toBe('passwd.pdf');
    expect(pdf('C:\\Users\\dana\\Desktop\\demand.pdf')).toBe('demand.pdf');
  });
  it('drops what would break a header or show another name', () => {
    expect(pdf('de\r\nmand\0\x7f.pdf')).toBe('demand.pdf');
    // A right-to-left override makes a name read backwards from there on.
    expect(pdf('demand\u202efdp.pdf')).toBe('demandfdp.pdf');
    expect(pdf('demand\ud800.pdf')).toBe('demand.pdf');
  });
  it('ends in the extension of what the file is, not of what it said', () => {
    expect(pdf('invoice.exe')).toBe('invoice.exe.pdf');
    expect(pdf('invoice')).toBe('invoice.pdf');
    expect(documentName('photo.png', 'image/jpeg')).toBe('photo.png.jpg');
    expect(documentName('letter.doc', DOCX)).toBe('letter.doc.docx');
  });
  it('always leaves a name, of 255 characters at most and with its extension', () => {
    for (const name of ['', '..', '.pdf', '/', '\u0000', '   ']) expect(pdf(name)).toBe('document.pdf');
    const long = pdf(`${'a'.repeat(400)}.pdf`);
    expect(long).toHaveLength(255);
    expect(long.endsWith('a.pdf')).toBe(true);
    // Never half of a character of two units.
    expect(pdf(`${'a'.repeat(250)}😀😀.pdf`)).toBe(`${'a'.repeat(250)}.pdf`);
  });
});
