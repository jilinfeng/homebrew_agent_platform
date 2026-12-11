export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export class RequestError extends Error {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}
