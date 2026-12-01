import { Matcher, WalkOrderedBatch, walk, walkOrdered } from '@immich/walkrs';
import { Injectable, Optional } from '@nestjs/common';
import { ZipArchive } from 'archiver';
import { ChokidarOptions, watch as chokidarWatch } from 'chokidar';
import {
  Dirent,
  ReadOptionsWithBuffer,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  watch,
} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import { CrawlOptionsDto, MatchOptionsDto, WalkOptionsDto } from 'src/dtos/library.dto.js';
import { RemotePathError, assertLocal } from 'src/fedimmich/guard.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { isRemote } from 'src/fedimmich/uri.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { mimeTypes } from 'src/utils/mime-types.js';

export interface WatchEvents {
  onReady(): void;
  onAdd(path: string): void;
  onChange(path: string): void;
  onUnlink(path: string): void;
  onError(error: Error): void;
}

export type WatchOptions = Omit<ChokidarOptions, 'ignored'> & { ignored?: string[] };

export type WalkedFiles = Pick<WalkOrderedBatch, 'files' | 'modified'>;

export interface ImmichReadStream {
  stream: Readable;
  type?: string;
  disposition?: string | string[];
  length?: number;
}

export interface ImmichZipStream extends ImmichReadStream {
  addFile: (inputPath: string, filename: string) => void;
  finalize: () => Promise<void>;
}

export interface DiskUsage {
  available: number;
  free: number;
  total: number;
}

@Injectable()
export class StorageRepository {
  constructor(
    private logger: LoggingRepository,
    @Optional() private resolver?: Resolver,
  ) {
    this.logger.setContext(StorageRepository.name);
  }

  realpath(filepath: string) {
    if (isRemote(filepath)) {
      return Promise.resolve(filepath);
    }
    return fs.realpath(filepath);
  }

  readdir(folder: string): Promise<string[]> {
    return fs.readdir(folder);
  }

  readdirWithTypes(folder: string): Promise<Dirent[]> {
    return fs.readdir(folder, { withFileTypes: true });
  }

  copyFile(source: string, target: string) {
    assertLocal(source, 'copyFile');
    assertLocal(target, 'copyFile');
    return fs.copyFile(source, target);
  }

  stat(filepath: string) {
    assertLocal(filepath, 'stat');
    return fs.stat(filepath);
  }

  createFile(filepath: string, buffer: Buffer) {
    assertLocal(filepath, 'createFile');
    return fs.writeFile(filepath, buffer, { flag: 'wx' });
  }

  createWriteStream(
    filepath: string,
    { flags = 'wx', flush = true }: { flags?: 'wx' | 'w' | 'a'; flush?: boolean } = {},
  ): Writable {
    assertLocal(filepath, 'createWriteStream');
    return createWriteStream(filepath, { flags, flush, highWaterMark: 1024 * 1024 });
  }

  createOrOverwriteFile(filepath: string, buffer: Buffer) {
    assertLocal(filepath, 'createOrOverwriteFile');
    return fs.writeFile(filepath, buffer, { flag: 'w' });
  }

  overwriteFile(filepath: string, buffer: Buffer) {
    assertLocal(filepath, 'overwriteFile');
    return fs.writeFile(filepath, buffer, { flag: 'r+' });
  }

  rename(source: string, target: string) {
    assertLocal(source, 'rename');
    assertLocal(target, 'rename');
    return fs.rename(source, target);
  }

  utimes(filepath: string, atime: Date, mtime: Date) {
    assertLocal(filepath, 'utimes');
    return fs.utimes(filepath, atime, mtime);
  }

  createZipStream(): ImmichZipStream {
    const archive = new ZipArchive({ store: true });

    // archiver starts reading an appended stream at once, so remote files are
    // appended one at a time, each after the previous entry is written
    const remotes: { input: string; name: string }[] = [];
    let current: string | undefined;
    let done: (() => void) | undefined;

    const advance = () => {
      const next = remotes.shift();
      if (!next) {
        void archive.finalize().then(done);
        return;
      }
      current = next.name;
      const source = Readable.from(this.openRemote(next.input));
      source.on('error', (error) => {
        archive.destroy(error);
        done?.();
      });
      archive.append(source, { name: next.name, mode: 0o644 });
    };

    archive.on('entry', (entry: { name: string }) => {
      if (current === undefined || entry.name !== current) {
        return;
      }
      current = undefined;
      advance();
    });

    const addFile = (input: string, filename: string) => {
      if (!isRemote(input)) {
        archive.file(input, { name: filename, mode: 0o644 });
        return;
      }
      if (!this.resolver) {
        throw new RemotePathError('createZipStream', input);
      }
      remotes.push({ input, name: filename });
    };

    const finalize = () =>
      new Promise<void>((resolve) => {
        done = resolve;
        advance();
      });

    return { stream: archive, addFile, finalize };
  }

  private async *openRemote(input: string) {
    const { stream } = await this.resolver!.openStream(input);
    yield* stream;
  }

  createGzip(): PassThrough {
    return createGzip();
  }

  createGunzip(): PassThrough {
    return createGunzip();
  }

  createPlainReadStream(filepath: string): Readable {
    assertLocal(filepath, 'createPlainReadStream');
    return createReadStream(filepath);
  }

  async createReadStream(filepath: string, mimeType?: string | null): Promise<ImmichReadStream> {
    assertLocal(filepath, 'createReadStream');
    const { size } = await fs.stat(filepath);
    await fs.access(filepath, constants.R_OK);
    return {
      stream: createReadStream(filepath),
      length: size,
      type: mimeType || undefined,
    };
  }

  async readFile(filepath: string, options?: ReadOptionsWithBuffer<Buffer>): Promise<Buffer> {
    assertLocal(filepath, 'readFile');
    // read a slice
    if (options) {
      const file = await fs.open(filepath);
      try {
        const { buffer } = await file.read(options);
        return buffer as Buffer;
      } finally {
        await file.close();
      }
    }

    // read everything
    return fs.readFile(filepath);
  }

  async readJsonFile<T>(filepath: string): Promise<T> {
    assertLocal(filepath, 'readJsonFile');
    const file = await fs.readFile(filepath, 'utf8');
    return JSON.parse(file) as T;
  }

  async checkFileExists(filepath: string, mode = constants.F_OK): Promise<boolean> {
    assertLocal(filepath, 'checkFileExists');
    try {
      await fs.access(filepath, mode);
      return true;
    } catch {
      return false;
    }
  }

  async unlink(file: string) {
    if (isRemote(file)) {
      await this.resolver?.evict(file);
      return;
    }
    try {
      await fs.unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.logger.warn(`File ${file} does not exist.`);
      } else {
        throw error;
      }
    }
  }

  async unlinkDir(folder: string, options: { recursive?: boolean; force?: boolean }) {
    await fs.rm(folder, { ...options, maxRetries: 5, retryDelay: 100 });
  }

  async removeEmptyDirs(directory: string, self: boolean = false) {
    // lstat does not follow symlinks (in contrast to stat)
    const stats = await fs.lstat(directory);
    if (!stats.isDirectory()) {
      return;
    }

    const files = await fs.readdir(directory);
    await Promise.all(files.map((file) => this.removeEmptyDirs(path.join(directory, file), true)));

    if (!self) {
      return;
    }

    const updated = await fs.readdir(directory);
    if (updated.length === 0) {
      try {
        await fs.rmdir(directory);
      } catch (error: Error | any) {
        if (error.code !== 'ENOTEMPTY') {
          this.logger.warn(`Attempted to remove directory, but failed: ${error}`);
        }
      }
    }
  }

  mkdirSync(filepath: string): void {
    mkdirSync(filepath, { recursive: true });
  }

  existsSync(filepath: string) {
    return existsSync(filepath);
  }

  async checkDiskUsage(folder: string): Promise<DiskUsage> {
    const stats = await fs.statfs(folder);
    return {
      available: stats.bavail * stats.frsize,
      free: stats.bfree * stats.frsize,
      total: stats.blocks * stats.frsize,
    };
  }

  async *walk(walkOptions: WalkOptionsDto): AsyncGenerator<string[]> {
    const { pathsToCrawl, exclusionPatterns, includeHidden, take } = walkOptions;
    if (pathsToCrawl.length === 0) {
      return;
    }

    const batches = walk({
      paths: pathsToCrawl,
      exclusionPatterns,
      includeHidden,
      extensions: mimeTypes.getSupportedFileExtensions(),
    });

    const isOverlapping = this.asOverlapMatcher(pathsToCrawl);
    const overlappingPaths = new Set<string>();

    let batch: string[] = [];
    for await (const { files, errors } of batches) {
      for (const error of errors) {
        this.logger.warn(`Unable to walk: ${error.message}`);
      }

      for (const file of files) {
        if (isOverlapping(file)) {
          if (overlappingPaths.has(file)) {
            continue;
          }

          overlappingPaths.add(file);
        }

        batch.push(file);
        if (batch.length !== take) {
          continue;
        }

        yield batch;
        batch = [];
      }
    }

    if (batch.length > 0) {
      yield batch;
    }
  }

  async *walkOrdered({ pathsToCrawl, exclusionPatterns, includeHidden }: CrawlOptionsDto): AsyncGenerator<WalkedFiles> {
    for await (const { files, modified, errors } of walkOrdered({
      paths: pathsToCrawl,
      exclusionPatterns,
      includeHidden,
      extensions: mimeTypes.getSupportedFileExtensions(),
    })) {
      for (const { path, message } of errors) {
        this.logger.warn(path ? `Unable to walk ${path}: ${message}` : `Unable to walk: ${message}`);
      }

      if (files.length > 0) {
        yield { files, modified };
      }
    }
  }

  createMatcher({ pathsToCrawl, exclusionPatterns, includeHidden, extensions }: MatchOptionsDto): Matcher {
    return new Matcher({
      paths: pathsToCrawl.filter((pathToCrawl) => path.isAbsolute(pathToCrawl)),
      exclusionPatterns,
      includeHidden,
      extensions,
    });
  }

  watch(paths: string[], options: WatchOptions, events: Partial<WatchEvents>) {
    const roots = paths.map((root) => path.resolve(root));
    const matcher = this.createMatcher({
      pathsToCrawl: roots,
      exclusionPatterns: options.ignored,
      includeHidden: true,
    });

    const watcher = chokidarWatch(roots, {
      ...options,
      followSymlinks: false,
      // Chokidar still emits events for symlinks when followSymlinks is false.
      ignored: (path, stats) => !!stats?.isSymbolicLink() || !matcher.includes(path),
    });

    watcher.on('ready', () => events.onReady?.());
    watcher.on('add', (path) => events.onAdd?.(path));
    watcher.on('change', (path) => events.onChange?.(path));
    watcher.on('unlink', (path) => events.onUnlink?.(path));
    watcher.on('error', (error) => events.onError?.(error as Error));

    return () => watcher.close();
  }

  watchDir = watch; // Native fs.watch without chokidar overhead

  private asOverlapMatcher(pathsToCrawl: string[]) {
    const folders = pathsToCrawl.map((pathToCrawl) => `${path.resolve(pathToCrawl)}${path.sep}`);
    const overlappingFolders = folders.filter((folder, index) =>
      folders.some((other, otherIndex) => index !== otherIndex && folder.startsWith(other)),
    );

    return (filePath: string) => overlappingFolders.some((folder) => filePath.startsWith(folder));
  }
}
