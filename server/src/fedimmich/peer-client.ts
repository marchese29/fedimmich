import { Injectable } from '@nestjs/common';
import { instanceOrigin, parseFedimmichSettings } from 'src/fedimmich/config.js';
import {
  FEDERATION_PATH,
  FederationErrorCode,
  PEER_STREAM_MAX_LINE_BYTES,
  PEER_STREAM_SILENCE_MS,
  PEER_TIMEOUT_MS,
} from 'src/fedimmich/federation-api.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { signRequest } from 'src/fedimmich/signature.js';

/** This instance has no name, so it cannot sign. */
export class NoInstanceNameError extends Error {}
/** The instance is not on this instance's trusted-instance list. */
export class InstanceNotTrustedError extends Error {}
/** The peer does not list this instance. */
export class NotListedByPeerError extends Error {}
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

export type PeerRequest = { method: 'GET' | 'POST'; path: string; body?: unknown };

/** Makes signed calls to the federation API of instances on the trusted-instance list. */
@Injectable()
export class PeerClient {
  /** How long a stream may wait on the peer. */
  silenceMs = PEER_STREAM_SILENCE_MS;

  constructor(private instanceKeyRepository: InstanceKeyRepository) {}

  async call<T>(instance: string, request: PeerRequest): Promise<T> {
    const response = await this.send(instance, request, AbortSignal.timeout(PEER_TIMEOUT_MS));
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      // Not JSON: refused below.
    }
    if (parsed === undefined) {
      throw new PeerResponseError(`${instance} answered with a body that is not JSON`, response.status);
    }
    return parsed as T;
  }

  /**
  Yields one parsed JSON value per line of the answer. It fails when the peer is silent for
  `silenceMs`, which does not count the time the caller spends between lines.
  */
  async *stream(instance: string, request: PeerRequest, signal?: AbortSignal): AsyncGenerator<unknown> {
    const controller = new AbortController();
    let silent = false;
    let timer: NodeJS.Timeout | undefined;
    const disarm = () => clearTimeout(timer);
    const arm = () => {
      disarm();
      timer = setTimeout(() => {
        silent = true;
        controller.abort();
      }, this.silenceMs);
    };
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) {
      abort();
    }
    signal?.addEventListener('abort', abort, { once: true });

    const fail = (error: unknown) => {
      const reason = silent ? 'went silent' : 'could not be read';
      return new PeerResponseError(`${instance} ${reason}`, undefined, { cause: error });
    };

    try {
      arm();
      let response: Response;
      try {
        response = await this.send(instance, request, controller.signal);
      } catch (error) {
        throw silent ? fail(error) : error;
      } finally {
        disarm();
      }

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      const parse = (bytes: Buffer): unknown => {
        try {
          return JSON.parse(decoder.decode(bytes)) as unknown;
        } catch (error) {
          throw new PeerResponseError(`${instance} sent a line that is not JSON`, undefined, { cause: error });
        }
      };

      for (;;) {
        let result: ReadableStreamReadResult<Uint8Array>;
        arm();
        try {
          result = await reader.read();
        } catch (error) {
          throw fail(error);
        } finally {
          disarm();
        }
        if (result.done) {
          break;
        }

        const chunk = Buffer.from(result.value);
        let start = 0;
        for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
          if (pendingBytes + end - start > PEER_STREAM_MAX_LINE_BYTES) {
            throw new PeerResponseError(`${instance} sent a line longer than ${PEER_STREAM_MAX_LINE_BYTES} bytes`);
          }
          const line = Buffer.concat([...pending, chunk.subarray(start, end)]);
          pending = [];
          pendingBytes = 0;
          start = end + 1;
          if (line.length > 0) {
            yield parse(line);
          }
        }
        pendingBytes += chunk.length - start;
        if (pendingBytes > PEER_STREAM_MAX_LINE_BYTES) {
          throw new PeerResponseError(`${instance} sent a line longer than ${PEER_STREAM_MAX_LINE_BYTES} bytes`);
        }
        pending.push(chunk.subarray(start));
      }

      const last = Buffer.concat(pending);
      if (last.length > 0) {
        yield parse(last);
      }
    } finally {
      disarm();
      signal?.removeEventListener('abort', abort);
      controller.abort();
    }
  }

  private async send(instance: string, { method, path, body }: PeerRequest, signal: AbortSignal): Promise<Response> {
    const settings = parseFedimmichSettings();
    if (!settings.instanceName) {
      throw new NoInstanceNameError('This instance has no name');
    }
    if (!settings.trustedInstances.includes(instance)) {
      throw new InstanceNotTrustedError(`${instance} is not on the trusted-instance list`);
    }

    const url = `${instanceOrigin(settings, instance)}${FEDERATION_PATH}v1${path}`;
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const { privateKey } = await this.instanceKeyRepository.getOrCreate();
    const headers = await signRequest({ method, url, body: bytes }, { name: settings.instanceName, privateKey });
    if (bytes) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: bytes,
        redirect: 'error',
        signal,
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
      throw new PeerResponseError(`${instance} answered ${response.status}`, response.status);
    }
    return response;
  }
}
