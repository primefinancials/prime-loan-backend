/**
 * VFD connection switch
 * ---------------------
 * A deliberate kill switch for the banking provider, so the integration can be
 * taken off and put back without editing code or pulling credentials out of
 * the environment.
 *
 * Set VFD_ENABLED=false to disconnect. Anything else, including the variable
 * being absent, leaves VFD connected: the platform must never fall into a
 * disconnected state by accident or because a config file was incomplete.
 *
 * When disconnected, every VFD call fails immediately with VfdDisconnectedError
 * and no network request is made at all, not even the token fetch. Failing at
 * the door rather than at the bank matters for three reasons:
 *
 *   - nothing is half-done. A call that never leaves the building cannot have
 *     moved money that we then fail to record.
 *   - it is instant, so requests and workers do not sit on timeouts.
 *   - the error is one recognisable type, so callers and logs can tell
 *     "we turned this off" apart from "the bank is broken", which otherwise
 *     look identical and send people hunting for an outage that is not there.
 */

export const VFD_DISCONNECTED_CODE = 'VFD_DISCONNECTED';

export class VfdDisconnectedError extends Error {
  readonly code = VFD_DISCONNECTED_CODE;
  readonly isOperational = true;
  readonly statusCode = 503;

  constructor(operation?: string) {
    super(
      'The banking provider is disconnected, so this cannot be completed right now.' +
        (operation ? ` (blocked call: ${operation})` : '')
    );
    this.name = 'VfdDisconnectedError';
  }
}

/** True unless VFD_ENABLED is explicitly the string "false". */
export const isVfdConnected = (): boolean =>
  String(process.env.VFD_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

/** Throw if VFD is switched off. Call before any outbound request. */
export const assertVfdConnected = (operation?: string): void => {
  if (!isVfdConnected()) throw new VfdDisconnectedError(operation);
};

/** Was this failure us, rather than the bank? */
export const isVfdDisconnectedError = (err: any): boolean =>
  !!err && (err.code === VFD_DISCONNECTED_CODE || err instanceof VfdDisconnectedError);
