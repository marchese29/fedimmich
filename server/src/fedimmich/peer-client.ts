import { Injectable } from '@nestjs/common';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import { Agent, Dispatcher, Response, fetch } from 'undici';
import z from 'zod';
import { fedimmichSettings, instanceOrigin } from 'src/fedimmich/config.js';
import {
  FEDERATION_PATH,
  FederationErrorCode,
  GRANT_HEADER,
  PEER_STREAM_SILENCE_MS,
  PEER_TIMEOUT_MS,
} from 'src/fedimmich/federation-api.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import {
  ActivityCreate,
  ActivityCreateAnswer,
  ActivityCreateAnswerSchema,
  ActivityDelete,
  ActivitySearch,
  ActivitySearchAnswer,
  ActivitySearchAnswerSchema,
  ActivityStatistics,
  ActivityStatisticsAnswer,
  ActivityStatisticsAnswerSchema,
} from 'src/fedimmich/peer-activity.js';
import {
  AlbumAssetsAdd,
  AlbumAssetsAddAnswer,
  AlbumAssetsAddAnswerSchema,
  AlbumAssetsRemove,
  AlbumMemberRemove,
  AlbumMemberUpdate,
  AlbumMembersAdd,
  AlbumWrite,
} from 'src/fedimmich/peer-write.js';
import { signRequest } from 'src/fedimmich/signature.js';

const SILENCE_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

const wentSilent = (error: unknown): boolean => {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (SILENCE_CODES.has((cause as { code?: string }).code ?? '')) {
      return true;
    }
  }
  return false;
};

const asString = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** Base of every error the client raises for a failed exchange with a peer. */
export class PeerError extends Error {}
/** This instance has no name, so it cannot sign. */
export class NoInstanceNameError extends PeerError {}
/** The instance is not on this instance's trusted-instance list. */
export class InstanceNotTrustedError extends PeerError {}
/** The peer does not list this instance. */
export class NotListedByPeerError extends PeerError {}
/** The peer refused to issue a grant for the album. */
export class NoGrantByPeerError extends PeerError {}
/** The peer has no such file, or will not say that it has. */
export class NoFileByPeerError extends PeerError {}
/** The peer did not accept the grant. */
export class BadGrantByPeerError extends PeerError {}
/** The peer's own checks refused a write. */
export class WriteRefusedByPeerError extends PeerError {}
/** The peer does not speak this API version. */
export class PeerVersionError extends PeerError {}
/** What an error answer said, when it was JSON. Federation errors carry a `code`; Immich's own errors do not. */
export type PeerErrorAnswer = { message?: string; code?: string };

/** The peer could not be reached, or answered with an error or a body that is not JSON. */
export class PeerResponseError extends PeerError {
  constructor(
    message: string,
    public status?: number,
    options?: ErrorOptions,
    public answer?: PeerErrorAnswer,
  ) {
    super(message, options);
  }
}

const HelloAnswerSchema = z.object({ name: z.string(), peer: z.string() });
const TrustedInstancesAnswerSchema = z.object({ instances: z.array(z.string()) });
const GrantHelloAnswerSchema = z.object({
  name: z.string(),
  holder: z.string(),
  issuer: z.string(),
  album: z.string(),
});
const GrantAnswerSchema = z.object({ grant: z.string().min(1), expiresAt: z.iso.datetime() });

export type HelloAnswer = z.infer<typeof HelloAnswerSchema>;
export type TrustedInstancesAnswer = z.infer<typeof TrustedInstancesAnswerSchema>;
export type GrantHelloAnswer = z.infer<typeof GrantHelloAnswerSchema>;
export type GrantAnswer = z.infer<typeof GrantAnswerSchema>;
export type PeerFile = { stream: Readable; length: number };

/** The federation routes of one instance. */
export interface Peer {
  hello(): Promise<HelloAnswer>;
  helloGrant(grant: string): Promise<GrantHelloAnswer>;
  trustedInstances(): Promise<TrustedInstancesAnswer>;
  grant(album: string, audience: string): Promise<GrantAnswer>;
  /** One parsed JSON value per line. The lines are not validated. */
  sync(cursors: string[], signal?: AbortSignal): AsyncGenerator<unknown>;
  assetFile(assetId: string, file: string, grant: string, signal?: AbortSignal): Promise<PeerFile>;
  avatar(userId: string, signal?: AbortSignal): Promise<PeerFile>;
  updateAlbum(albumId: string, write: AlbumWrite): Promise<void>;
  addAlbumAssets(albumId: string, write: AlbumAssetsAdd): Promise<AlbumAssetsAddAnswer>;
  removeAlbumAssets(albumId: string, write: AlbumAssetsRemove): Promise<void>;
  addAlbumMembers(albumId: string, write: AlbumMembersAdd): Promise<void>;
  removeAlbumMember(albumId: string, write: AlbumMemberRemove): Promise<void>;
  updateAlbumMember(albumId: string, write: AlbumMemberUpdate): Promise<void>;
  searchActivities(albumId: string, search: ActivitySearch): Promise<ActivitySearchAnswer>;
  activityStatistics(albumId: string, request: ActivityStatistics): Promise<ActivityStatisticsAnswer>;
  createActivity(albumId: string, write: ActivityCreate): Promise<ActivityCreateAnswer>;
  deleteActivity(albumId: string, activityId: string, write: ActivityDelete): Promise<void>;
}

/** With a `grant`, the instance need not be on the trusted-instance list. */
type PeerRequest = { method: 'GET' | 'POST' | 'PATCH'; path: string; body?: unknown; grant?: string };

/** Makes signed calls to the federation API of other instances. */
@Injectable()
export class PeerClient {
  /** How long a stream may wait on the peer. Read when the first stream starts. */
  silenceMs = PEER_STREAM_SILENCE_MS;
  /** How long a byte call may wait for headers or the next chunk. Read on the first byte call. */
  bytesSilenceMs = PEER_TIMEOUT_MS;
  private streamAgent?: Agent;
  private bytesAgent?: Agent;

  constructor(private instanceKeyRepository: InstanceKeyRepository) {}

  forInstance(instance: string): Peer {
    return {
      hello: () => this.call(instance, { method: 'GET', path: '/hello' }, HelloAnswerSchema, 'hello'),
      helloGrant: (grant) =>
        this.call(instance, { method: 'GET', path: '/hello/grant', grant }, GrantHelloAnswerSchema, 'grant hello'),
      trustedInstances: () =>
        this.call(
          instance,
          { method: 'GET', path: '/trusted-instances' },
          TrustedInstancesAnswerSchema,
          'trusted-instance list',
        ),
      grant: (album, audience) =>
        this.call(instance, { method: 'POST', path: '/grants', body: { album, audience } }, GrantAnswerSchema, 'grant'),
      sync: (cursors, signal) => this.stream(instance, { method: 'POST', path: '/sync', body: { cursors } }, signal),
      assetFile: (assetId, file, grant, signal) =>
        this.bytes(instance, { method: 'GET', path: `/assets/${assetId}/${file}`, grant }, signal),
      avatar: (userId, signal) => this.bytes(instance, { method: 'GET', path: `/users/${userId}/avatar` }, signal),
      updateAlbum: (albumId, body) => this.write(instance, { method: 'PATCH', path: `/albums/${albumId}`, body }),
      addAlbumAssets: (albumId, body) =>
        this.call(
          instance,
          { method: 'POST', path: `/albums/${albumId}/assets`, body },
          AlbumAssetsAddAnswerSchema,
          'asset add',
        ),
      removeAlbumAssets: (albumId, body) =>
        this.write(instance, { method: 'POST', path: `/albums/${albumId}/assets/remove`, body }),
      addAlbumMembers: (albumId, body) =>
        this.write(instance, { method: 'POST', path: `/albums/${albumId}/members`, body }),
      removeAlbumMember: (albumId, body) =>
        this.write(instance, { method: 'POST', path: `/albums/${albumId}/members/remove`, body }),
      updateAlbumMember: (albumId, body) =>
        this.write(instance, { method: 'PATCH', path: `/albums/${albumId}/members`, body }),
      searchActivities: (albumId, body) =>
        this.call(
          instance,
          { method: 'POST', path: `/albums/${albumId}/activities/search`, body },
          ActivitySearchAnswerSchema,
          'activity list',
        ),
      activityStatistics: (albumId, body) =>
        this.call(
          instance,
          { method: 'POST', path: `/albums/${albumId}/activities/statistics`, body },
          ActivityStatisticsAnswerSchema,
          'activity statistics',
        ),
      createActivity: (albumId, body) =>
        this.call(
          instance,
          { method: 'POST', path: `/albums/${albumId}/activities`, body },
          ActivityCreateAnswerSchema,
          'activity',
        ),
      deleteActivity: (albumId, activityId, body) =>
        this.write(instance, { method: 'POST', path: `/albums/${albumId}/activities/${activityId}/delete`, body }),
    };
  }

  /** A write is answered with no body. */
  private async write(instance: string, request: PeerRequest): Promise<void> {
    await this.send(instance, request, AbortSignal.timeout(PEER_TIMEOUT_MS));
  }

  private async call<T>(instance: string, request: PeerRequest, schema: z.ZodType<T>, thing: string): Promise<T> {
    const response = await this.send(instance, request, AbortSignal.timeout(PEER_TIMEOUT_MS));
    let answer: unknown;
    try {
      answer = await response.json();
    } catch {
      throw new PeerResponseError(`${instance} answered with a body that is not JSON`, response.status);
    }
    const parsed = schema.safeParse(answer);
    if (!parsed.success) {
      throw new PeerResponseError(`${instance} answered with a malformed ${thing}`);
    }
    return parsed.data;
  }

  /**
  Yields one parsed JSON value per line of the answer. It fails when the peer is silent for
  `silenceMs`, which does not count the time the caller spends between lines.
  */
  private async *stream(instance: string, request: PeerRequest, signal?: AbortSignal): AsyncGenerator<unknown> {
    this.streamAgent ??= new Agent({ headersTimeout: this.silenceMs, bodyTimeout: this.silenceMs });
    let response: Response;
    try {
      response = await this.send(instance, request, signal, this.streamAgent);
    } catch (error) {
      if (wentSilent(error)) {
        throw new PeerResponseError(`${instance} went silent`, undefined, { cause: error });
      }
      throw error;
    }

    const input = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (line.length === 0) {
          continue;
        }
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch (error) {
          throw new PeerResponseError(`${instance} sent a line that is not JSON`, undefined, { cause: error });
        }
        yield value;
      }
    } catch (error) {
      if (error instanceof PeerResponseError) {
        throw error;
      }
      const reason = wentSilent(error) ? 'went silent' : 'could not be read';
      throw new PeerResponseError(`${instance} ${reason}`, undefined, { cause: error });
    } finally {
      lines.close();
      input.destroy();
    }
  }

  /**
  The answer's bytes, as a stream of the length the peer announced. It fails when the peer is
  silent for `bytesSilenceMs`, before the headers or between two chunks, never on total time.
  */
  private async bytes(instance: string, request: PeerRequest, signal?: AbortSignal): Promise<PeerFile> {
    this.bytesAgent ??= new Agent({ headersTimeout: this.bytesSilenceMs, bodyTimeout: this.bytesSilenceMs });
    let response: Response;
    try {
      // Unencoded, so the length on the wire is the file's.
      response = await this.send(instance, request, signal, this.bytesAgent, { 'Accept-Encoding': 'identity' });
    } catch (error) {
      if (wentSilent(error)) {
        throw new PeerResponseError(`${instance} went silent`, undefined, { cause: error });
      }
      throw error;
    }

    const header = response.headers.get('content-length');
    if (header === null || !/^\d+$/.test(header) || !Number.isSafeInteger(Number(header))) {
      await response.body?.cancel();
      throw new PeerResponseError(`${instance} sent no length`, response.status);
    }
    const stream = response.body
      ? Readable.fromWeb(response.body as ReadableStream<Uint8Array>)
      : Readable.from([] as Buffer[]);
    return { stream, length: Number(header) };
  }

  private async send(
    instance: string,
    { method, path, body, grant }: PeerRequest,
    signal?: AbortSignal,
    dispatcher?: Dispatcher,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const settings = fedimmichSettings();
    if (!settings.instanceName) {
      throw new NoInstanceNameError('This instance has no name');
    }
    if (grant === undefined && !settings.trustedInstances.includes(instance)) {
      throw new InstanceNotTrustedError(`${instance} is not on the trusted-instance list`);
    }

    const url = `${instanceOrigin(settings, instance)}${FEDERATION_PATH}v1${path}`;
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const { privateKey } = await this.instanceKeyRepository.getOrCreate();
    const headers = await signRequest({ method, url, body: bytes }, { name: settings.instanceName, privateKey });
    if (bytes) {
      headers['Content-Type'] = 'application/json';
    }
    if (grant !== undefined) {
      headers[GRANT_HEADER] = grant;
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: { ...headers, ...extraHeaders },
        body: bytes,
        redirect: 'error',
        signal,
        dispatcher,
      });
    } catch (error) {
      throw new PeerResponseError(`${instance} could not be reached`, undefined, { cause: error });
    }

    if (!response.ok) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        // Not JSON: the status alone is reported.
      }
      const { code, message } = (parsed ?? {}) as { code?: unknown; message?: unknown };
      if (code === FederationErrorCode.NotListed) {
        throw new NotListedByPeerError(`${instance} does not list this instance`);
      }
      if (code === FederationErrorCode.UnsupportedVersion) {
        throw new PeerVersionError(`${instance} does not support federation API v1`);
      }
      if (code === FederationErrorCode.NoGrant) {
        throw new NoGrantByPeerError(`${instance} issued no grant (no_grant)`);
      }
      if (code === FederationErrorCode.NoFile) {
        throw new NoFileByPeerError(`${instance} has no such file (no_file)`);
      }
      if (code === FederationErrorCode.BadGrant) {
        throw new BadGrantByPeerError(`${instance} did not accept the grant (bad_grant)`);
      }
      if (code === FederationErrorCode.WriteRefused) {
        throw new WriteRefusedByPeerError(`${instance} refused the write (write_refused)`);
      }
      const answer = parsed === undefined ? undefined : { message: asString(message), code: asString(code) };
      throw new PeerResponseError(`${instance} answered ${response.status}`, response.status, undefined, answer);
    }
    return response;
  }
}
