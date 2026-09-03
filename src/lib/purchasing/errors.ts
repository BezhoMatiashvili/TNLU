/** Errors the purchasing lib raises that map straight to an HTTP status. */
export class PurchasingError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = "PurchasingError";
    this.status = status;
  }
}
