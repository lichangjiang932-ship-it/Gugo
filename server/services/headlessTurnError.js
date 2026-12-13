export class HeadlessTurnError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message)
    this.name = 'HeadlessTurnError'
    this.code = code
    this.exitCode = exitCode
  }
}
