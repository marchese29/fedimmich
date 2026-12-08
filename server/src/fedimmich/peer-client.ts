import { Injectable } from '@nestjs/common';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import { Agent, Dispatcher, Response, fetch } from 'undici';
import { instanceOrigin, parseFedimmichSettings } from 'src/fedimmich/config.js';
import {
  FEDERATION_PATH,
  FederationErrorCode,
  GRANT_HEADER,
  PEER_STREAM_SILENCE_MS,
  PEER_TIMEOUT_MS,
} from 'src/fedimmich/federation-api.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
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

/** This instance has no name, so it cannot sign. */
export class NoInstanceNameError extends Error {}
/** The instance is not on this instance's trusted-instance list. */
export class InstanceNotTrustedError extends Error {}
/** The peer does not list this instance. */
export class NotListedByPeerError extends Error {}
/** The peer refused to issue a grant for the album. */
export class NoGrantByPeerError extends Error {}
/** The peer does not speak this API version. */
export class PeerVersionError extends Error {}
/** The peer could not be reached, or answered with an error or a body that is not JSON. */
export class PeerResponseError extends Error {
  constructor(
    message: string,
    public status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** With a `grant`, the instance need not be on the trusted-instance list. */
export type PeerRequest = { method: 'GET' | 'POST'; path: string; body?: unknown; grant?: string };

/** Makes signed calls to the federation API of other instances. */
@Injectable()
export class PeerClient {
  /** How long a stream may wait on the peer. Read when the first stream starts. */
  silenceMs = PEER_STREAM_SILENCE_MS;
  private streamAgent?: Agent;

  constructor(private instanceKeyRepository: InstanceKeyRepository) {}

  async call<T>(instance: string, request: PeerRequest): Promise<T> {
    const response = await this.send(instance, request, AbortSignal.timeout(PEER_TIMEOUT_MS));
    try {
      return (await response.json()) as T;
    } catch {
      throw new PeerResponseError(`${instance} answered with a body that is not JSON`, response.status);
    }
  }

  /**
  Yields one parsed JSON value per line of the answer. It fails when the peer is silent for
  `silenceMs`, which does not count the time the caller spends between lines.
  */
  async *stream(instance: string, request: PeerRequest, signal?: AbortSignal): AsyncGenerator<unknown> {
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

  private async send(
    instance: string,
    { method, path, body, grant }: PeerRequest,
    signal?: AbortSignal,
    dispatcher?: Dispatcher,
  ): Promise<Response> {
    const settings = parseFedimmichSettings();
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
        headers,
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
      const code = (parsed as { code?: unknown } | undefined)?.code;
      if (code === FederationErrorCode.NotListed) {
        throw new NotListedByPeerError(`${instance} does not list this instance`);
      }
      if (code === FederationErrorCode.UnsupportedVersion) {
        throw new PeerVersionError(`${instance} does not support federation API v1`);
      }
      if (code === FederationErrorCode.NoGrant) {
        throw new NoGrantByPeerError(`${instance} issued no grant (no_grant)`);
      }
      throw new PeerResponseError(`${instance} answered ${response.status}`, response.status);
    }
    return response;
  }
}
