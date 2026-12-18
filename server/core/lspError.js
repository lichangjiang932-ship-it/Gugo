export class LspError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'LspError'
    this.code = code
    this.retryable = false
  }
}
