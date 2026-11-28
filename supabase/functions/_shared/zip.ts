/**
 * The minimum ZIP reader needed for a GitHub Actions artifact.
 *
 * Artifacts arrive as a ZIP archive even when they hold a single file. Entries
 * are located through the central directory, which carries the real sizes even
 * when the local header uses a data descriptor. Supports the two methods GitHub
 * emits: stored (0) and deflate (8).
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;
const ZIP64_MARKER = 0xffffffff;

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipError";
  }
}

interface CentralEntry {
  method: number;
  compressedSize: number;
  localOffset: number;
}

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function findEndOfCentralDirectory(view: DataView): number {
  const minimum = Math.max(0, view.byteLength - EOCD_SIZE - MAX_COMMENT);
  for (let offset = view.byteLength - EOCD_SIZE; offset >= minimum; offset--) {
    if (u32(view, offset) === EOCD_SIGNATURE) return offset;
  }
  throw new ZipError("end of central directory not found");
}

function findCentralEntry(
  view: DataView,
  zip: Uint8Array,
  eocd: number,
  name: string,
): CentralEntry | null {
  const count = u16(view, eocd + 10);
  let offset = u32(view, eocd + 16);
  for (let index = 0; index < count; index++) {
    if (offset + CENTRAL_HEADER_SIZE > zip.byteLength) {
      throw new ZipError("central directory runs past the end of the archive");
    }
    if (u32(view, offset) !== CENTRAL_SIGNATURE) {
      throw new ZipError(`bad central directory entry at ${offset}`);
    }
    const method = u16(view, offset + 10);
    const compressedSize = u32(view, offset + 20);
    const nameLength = u16(view, offset + 28);
    const extraLength = u16(view, offset + 30);
    const commentLength = u16(view, offset + 32);
    const localOffset = u32(view, offset + 42);
    const entryName = new TextDecoder().decode(
      zip.subarray(offset + CENTRAL_HEADER_SIZE, offset + CENTRAL_HEADER_SIZE + nameLength),
    );
    if (entryName === name) {
      if (compressedSize === ZIP64_MARKER) {
        throw new ZipError("ZIP64 entries are not supported");
      }
      return { method, compressedSize, localOffset };
    }
    offset += CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
  }
  return null;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const body = new Response(data.slice().buffer).body;
  if (body === null) throw new ZipError("cannot read the compressed entry");
  const stream = body.pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Returns the decompressed contents of `name`, or `null` when the archive does
 * not contain that entry.
 */
export async function readZipEntry(zip: Uint8Array, name: string): Promise<Uint8Array | null> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const entry = findCentralEntry(view, zip, findEndOfCentralDirectory(view), name);
  if (entry === null) return null;

  const local = entry.localOffset;
  if (local + LOCAL_HEADER_SIZE > zip.byteLength || u32(view, local) !== LOCAL_SIGNATURE) {
    throw new ZipError(`bad local header for ${name}`);
  }
  const dataStart = local + LOCAL_HEADER_SIZE + u16(view, local + 26) + u16(view, local + 28);
  if (dataStart + entry.compressedSize > zip.byteLength) {
    throw new ZipError(`entry data for ${name} runs past the end of the archive`);
  }
  const data = zip.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return data;
  if (entry.method !== 8) throw new ZipError(`unsupported compression method ${entry.method}`);
  return await inflateRaw(data);
}
