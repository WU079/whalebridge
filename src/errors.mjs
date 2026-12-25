export class HubError extends Error {
  constructor(message, status = 400, code = 'bad_request') {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
  }
}
