import fs from 'node:fs';
import zlib from 'node:zlib';

/**
 * Reading `.zst` files. Codex compresses finished rollouts to
 * `rollout-*.jsonl.zst` and deletes the plain file.
 *
 * Node's decoder stops after the first frame of a file without saying so, and
 * a file is allowed to hold several. Losing the rest would silently remove
 * usage, so the frame boundaries are found first (RFC 8878, section 3.1) and
 * every frame is decoded on its own.
 */

/** Zstandard arrived in Node 22.15; older versions cannot read these files. */
export const zstdSupported =
  typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === 'function';

const FRAME_MAGIC = 0xfd2fb528;
/** Skippable frames use the sixteen magic numbers 0x184D2A50 to 0x184D2A5F. */
const SKIPPABLE_MAGIC = 0x184d2a50;
const DICTIONARY_ID_BYTES = [0, 1, 2, 4];
const RLE_BLOCK = 1;
const RESERVED_BLOCK = 3;

interface Frame {
  start: number;
  /** Offset just past the frame. */
  end: number;
}

/** Offsets of every data frame. Throws unless the file is a whole number of frames. */
async function findFrames(filePath: string): Promise<Frame[]> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(4);
    const read = async (offset: number, length: number): Promise<number> => {
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead < length) throw new Error('compressed file is incomplete');
      return buffer.readUIntLE(0, length);
    };

    const frames: Frame[] = [];
    let offset = 0;
    while (offset < size) {
      const start = offset;
      const magic = await read(offset, 4);
      offset += 4;
      if (magic >= SKIPPABLE_MAGIC && magic <= SKIPPABLE_MAGIC + 0xf) {
        offset += 4 + (await read(offset, 4));
        continue;
      }
      if (magic !== FRAME_MAGIC) throw new Error('not a Zstandard file');

      // Frame header: descriptor, then window, dictionary id, and content size,
      // whose presence and length the descriptor gives.
      const descriptor = await read(offset, 1);
      const singleSegment = (descriptor & 0x20) !== 0;
      const contentSizeFlag = descriptor >> 6;
      const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 2 ** contentSizeFlag;
      offset += 1 + (singleSegment ? 0 : 1) + DICTIONARY_ID_BYTES[descriptor & 3] + contentSizeBytes;

      let last = false;
      while (!last) {
        const header = await read(offset, 3);
        last = (header & 1) === 1;
        const type = (header >> 1) & 3;
        if (type === RESERVED_BLOCK) throw new Error('compressed file is damaged');
        // A run-length block stores one byte, however long the run is.
        offset += 3 + (type === RLE_BLOCK ? 1 : header >> 3);
      }
      if (descriptor & 4) offset += 4; // checksum
      if (offset > size) throw new Error('compressed file is incomplete');
      frames.push({ start, end: offset });
    }
    if (frames.length === 0) throw new Error('compressed file is empty');
    return frames;
  } finally {
    await handle.close();
  }
}

/**
 * The decompressed contents, in chunks. Throws on a damaged or half-written
 * file before yielding anything from its unfinished part, so a caller never
 * mistakes it for a shorter log.
 */
export async function* readZstdFile(filePath: string): AsyncGenerator<Buffer> {
  for (const frame of await findFrames(filePath)) {
    const decoder = zlib.createZstdDecompress();
    const input = fs.createReadStream(filePath, { start: frame.start, end: frame.end - 1 });
    input.on('error', (error) => decoder.destroy(error));
    input.pipe(decoder);
    try {
      for await (const chunk of decoder) yield chunk as Buffer;
    } finally {
      input.destroy();
      decoder.destroy();
    }
  }
}
