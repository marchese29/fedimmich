import { Injectable } from '@nestjs/common';
import { instanceOrigin, parseFedimmichSettings } from 'src/fedimmich/config.js';
import { FEDERATION_PATH, FederationErrorCode, PEER_TIMEOUT_MS } from 'src/fedimmich/federation-api.js';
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
  constructor(private instanceKeyRepository: InstanceKeyRepository) {}

  async call<T>(instance: string, { method, path, body }: PeerRequest): Promise<T> {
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
        signal: AbortSignal.timeout(PEER_TIMEOUT_MS),
      });
    } catch (error) {
      throw new PeerResponseError(`${instance} could not be reached`, undefined, { cause: error });
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      // Not JSON: refused below.
    }
    if (!response.ok) {
      const code = (parsed as { code?: unknown } | undefined)?.code;
      if (code === FederationErrorCode.NotListed) {
        throw new NotListedByPeerError(`${instance} does not list this instance`);
      }
      if (code === FederationErrorCode.UnsupportedVersion) {
        throw new PeerVersionError(`${instance} does not support federation API v1`);
      }
      throw new PeerResponseError(`${instance} answered ${response.status}`, response.status);
    }
    if (parsed === undefined) {
      throw new PeerResponseError(`${instance} answered with a body that is not JSON`, response.status);
    }
    return parsed as T;
  }
}
