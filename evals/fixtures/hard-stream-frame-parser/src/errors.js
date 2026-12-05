export class FrameParseError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FrameParseError'
    this.code = code
  }
}
