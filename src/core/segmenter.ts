import { IncrementalSha256 } from './crypto';
import { logError } from './logger';

export interface BinarySource {
  readonly size: number;
  readonly name: string;
  readonly mime: string;
  sliceBytes(start: number, end: number): Promise<Uint8Array>;
}

export function fileToBinarySource(file: File): BinarySource {
  return {
    size: file.size,
    name: file.name,
    mime: file.type || 'application/octet-stream',
    async sliceBytes(start: number, end: number): Promise<Uint8Array> {
      try {
        const buf = await file.slice(start, end).arrayBuffer();
        return new Uint8Array(buf);
      } catch (err) {
        logError('file', `Failed to read "${file.name}" [${start}..${end}]`, err);
        const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        throw new Error(
          `Failed to read selected file "${file.name}" (${detail}). Please re-select the file.`
        );
      }
    },
  };
}

export function bytesToBinarySource(
  data: Uint8Array,
  name = 'payload.bin',
  mime = 'application/octet-stream'
): BinarySource {
  return {
    size: data.length,
    name,
    mime,
    async sliceBytes(start: number, end: number): Promise<Uint8Array> {
      return data.slice(start, end);
    },
  };
}

export class FileSegmentReader {
  readonly source: BinarySource;
  readonly segmentSize: number;
  readonly totalSegments: number;

  constructor(source: BinarySource, segmentSize: number) {
    if (segmentSize <= 0) throw new Error('segmentSize must be positive');
    this.source = source;
    this.segmentSize = segmentSize;
    this.totalSegments = Math.max(1, Math.ceil(source.size / segmentSize));
  }

  async readSegment(segIndex: number): Promise<Uint8Array> {
    if (segIndex < 0 || segIndex >= this.totalSegments) {
      throw new Error(`Segment index out of bounds: ${segIndex}`);
    }
    if (this.source.size === 0) return new Uint8Array(0);
    const start = segIndex * this.segmentSize;
    const end = Math.min(this.source.size, start + this.segmentSize);
    return this.source.sliceBytes(start, end);
  }

  async computeSha256Hex(): Promise<string> {
    const hasher = new IncrementalSha256();
    const chunkSize = 256 * 1024;
    for (let pos = 0; pos < this.source.size; pos += chunkSize) {
      const end = Math.min(this.source.size, pos + chunkSize);
      const bytes = await this.source.sliceBytes(pos, end);
      hasher.update(bytes);
    }
    return hasher.digestHex();
  }
}

export type StorageBackendKind = 'opfs' | 'indexeddb' | 'memory';

export class SegmentStorageSink {
  readonly sessionId: number;
  readonly totalSegments: number;
  readonly segmentSize: number;
  readonly totalSize: number;
  readonly receivedBitmap: Uint8Array;
  private backend: StorageBackendKind = 'memory';
  private opfsHandle: FileSystemFileHandle | null = null;
  private opfsWritable: FileSystemWritableFileStream | null = null;
  private opfsFilename = '';
  private idb: IDBDatabase | null = null;
  private readonly memSegments = new Map<number, Uint8Array>();

  constructor(sessionId: number, totalSegments: number, segmentSize: number, totalSize: number) {
    this.sessionId = sessionId;
    this.totalSegments = totalSegments;
    this.segmentSize = segmentSize;
    this.totalSize = totalSize;
    this.receivedBitmap = new Uint8Array(Math.ceil(totalSegments / 8));
  }

  getBackendKind(): StorageBackendKind {
    return this.backend;
  }

  async init(): Promise<void> {
    // Prefer OPFS when running in browser secure context
    if (
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.getDirectory === 'function'
    ) {
      try {
        const root = await navigator.storage.getDirectory();
        this.opfsFilename = `nearwave-${this.sessionId}-${Date.now()}.bin`;
        this.opfsHandle = await root.getFileHandle(this.opfsFilename, { create: true });
        this.opfsWritable = await this.opfsHandle.createWritable({ keepExistingData: false });
        this.backend = 'opfs';
        return;
      } catch {
        this.opfsHandle = null;
        this.opfsWritable = null;
      }
    }

    if (typeof indexedDB !== 'undefined') {
      try {
        this.idb = await openSegmentIdb();
        this.backend = 'indexeddb';
        return;
      } catch {
        this.idb = null;
      }
    }

    this.backend = 'memory';
  }

  hasSegment(segIndex: number): boolean {
    if (segIndex < 0 || segIndex >= this.totalSegments) return false;
    return (this.receivedBitmap[segIndex >>> 3] & (1 << (segIndex & 7))) !== 0;
  }

  getCompletedCount(): number {
    let count = 0;
    for (let i = 0; i < this.totalSegments; i++) {
      if (this.hasSegment(i)) count++;
    }
    return count;
  }

  getMissingSegments(): number[] {
    const missing: number[] = [];
    for (let i = 0; i < this.totalSegments; i++) {
      if (!this.hasSegment(i)) missing.push(i);
    }
    return missing;
  }

  async writeSegment(segIndex: number, data: Uint8Array): Promise<void> {
    if (segIndex < 0 || segIndex >= this.totalSegments) {
      throw new Error(`Segment index out of bounds: ${segIndex}`);
    }

    if (this.backend === 'opfs' && this.opfsWritable) {
      const offset = segIndex * this.segmentSize;
      await this.opfsWritable.seek(offset);
      const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
      copy.set(data);
      await this.opfsWritable.write(copy);
    } else if (this.backend === 'indexeddb' && this.idb) {
      await idbPutSegment(this.idb, `${this.sessionId}:${segIndex}`, data.slice());
    } else {
      this.memSegments.set(segIndex, data.slice());
    }

    this.receivedBitmap[segIndex >>> 3] |= 1 << (segIndex & 7);
  }

  async verifySha256AndReadAll(expectedSha256Hex: string): Promise<{ ok: boolean; actualHex: string }> {
    const hasher = new IncrementalSha256();

    if (this.backend === 'opfs' && this.opfsHandle) {
      if (this.opfsWritable) {
        await this.opfsWritable.close();
        this.opfsWritable = null;
      }
      const file = await this.opfsHandle.getFile();
      const chunkSize = 256 * 1024;
      for (let pos = 0; pos < file.size; pos += chunkSize) {
        const end = Math.min(file.size, pos + chunkSize);
        const buf = await file.slice(pos, end).arrayBuffer();
        hasher.update(new Uint8Array(buf));
      }
    } else if (this.backend === 'indexeddb' && this.idb) {
      for (let i = 0; i < this.totalSegments; i++) {
        const seg = await idbGetSegment(this.idb, `${this.sessionId}:${i}`);
        if (!seg) throw new Error(`Missing segment ${i}`);
        hasher.update(seg);
      }
    } else {
      for (let i = 0; i < this.totalSegments; i++) {
        const seg = this.memSegments.get(i);
        if (!seg) throw new Error(`Missing segment ${i}`);
        hasher.update(seg);
      }
    }

    const actualHex = hasher.digestHex();
    return { ok: actualHex === expectedSha256Hex, actualHex };
  }

  async finalizeAsBlob(mime = 'application/octet-stream'): Promise<Blob> {
    if (this.backend === 'opfs' && this.opfsHandle) {
      if (this.opfsWritable) {
        await this.opfsWritable.close();
        this.opfsWritable = null;
      }
      const file = await this.opfsHandle.getFile();
      return file.slice(0, this.totalSize, mime);
    }

    if (this.backend === 'indexeddb' && this.idb) {
      const parts: ArrayBuffer[] = [];
      for (let i = 0; i < this.totalSegments; i++) {
        const seg = await idbGetSegment(this.idb, `${this.sessionId}:${i}`);
        if (!seg) throw new Error(`Missing segment ${i}`);
        const copy = new Uint8Array(new ArrayBuffer(seg.byteLength));
        copy.set(seg);
        parts.push(copy.buffer);
      }
      return new Blob(parts, { type: mime });
    }

    const parts: ArrayBuffer[] = [];
    for (let i = 0; i < this.totalSegments; i++) {
      const seg = this.memSegments.get(i);
      if (!seg) throw new Error(`Missing segment ${i}`);
      const copy = new Uint8Array(new ArrayBuffer(seg.byteLength));
      copy.set(seg);
      parts.push(copy.buffer);
    }
    return new Blob(parts, { type: mime });
  }

  async finalizeAsBytes(): Promise<Uint8Array> {
    const out = new Uint8Array(this.totalSize);
    let offset = 0;
    if (this.backend === 'opfs' && this.opfsHandle) {
      if (this.opfsWritable) {
        await this.opfsWritable.close();
        this.opfsWritable = null;
      }
      const file = await this.opfsHandle.getFile();
      return new Uint8Array(await file.slice(0, this.totalSize).arrayBuffer());
    }
    for (let i = 0; i < this.totalSegments; i++) {
      const seg =
        this.backend === 'indexeddb' && this.idb
          ? await idbGetSegment(this.idb, `${this.sessionId}:${i}`)
          : this.memSegments.get(i);
      if (!seg) throw new Error(`Missing segment ${i}`);
      out.set(seg, offset);
      offset += seg.length;
    }
    return out;
  }

  async cleanup(): Promise<void> {
    if (this.opfsWritable) {
      try {
        await this.opfsWritable.close();
      } catch {
        // ignore
      }
      this.opfsWritable = null;
    }
    if (this.opfsFilename && typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(this.opfsFilename);
      } catch {
        // ignore
      }
    }
    if (this.idb) {
      try {
        await idbDeletePrefix(this.idb, `${this.sessionId}:`);
        this.idb.close();
      } catch {
        // ignore
      }
      this.idb = null;
    }
    this.memSegments.clear();
  }
}

function openSegmentIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('nearwave-segments', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('segments')) {
        db.createObjectStore('segments');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbPutSegment(db: IDBDatabase, key: string, value: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('segments', 'readwrite');
    tx.objectStore('segments').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbGetSegment(db: IDBDatabase, key: string): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('segments', 'readonly');
    const req = tx.objectStore('segments').get(key);
    req.onsuccess = () => resolve(req.result as Uint8Array | undefined);
    req.onerror = () => reject(req.error);
  });
}

function idbDeletePrefix(db: IDBDatabase, prefix: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('segments', 'readwrite');
    const store = tx.objectStore('segments');
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) {
          cursor.delete();
        }
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
