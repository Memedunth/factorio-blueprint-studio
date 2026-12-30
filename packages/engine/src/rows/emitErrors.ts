export class EmitError extends Error {}
/** There is no room for the poles. */
export class PoleError extends EmitError {
  /** How many consumers are left without a pole. */
  constructor(message: string, readonly open: number) {
    super(message);
  }
}
