// @ts-check
export const MEDIA_OPERATIONS = Object.freeze([
  'trim',
  'transcode',
  'extract_frame',
  'extract_audio',
  'change_speed',
  'generate_gif',
  'add_subtitles',
  'concat',
  'adjust_audio',
  'denoise_audio',
])

export const DEFAULT_PROBE_TIMEOUT_MS = 30_000
export const DEFAULT_TRANSFORM_TIMEOUT_MS = 10 * 60_000
export const MAX_TIMEOUT_MS = 30 * 60_000
export const MAX_CONCAT_INPUTS = 100
export const MIN_PLAYBACK_SPEED = 0.25
export const MAX_PLAYBACK_SPEED = 4
export const MAX_GIF_DURATION_SECONDS = 120

export const EXPLICIT_SINGLE_FILE_MUXERS = Object.freeze({
  mp4: 'mp4',
  mov: 'mov',
  matroska: 'matroska',
  mkv: 'matroska',
  webm: 'webm',
  avi: 'avi',
  mpeg: 'mpeg',
  mpegts: 'mpegts',
  mp3: 'mp3',
  wav: 'wav',
  flac: 'flac',
  adts: 'adts',
  aac: 'adts',
  ogg: 'ogg',
  opus: 'opus',
  gif: 'gif',
  png: 'apng',
  apng: 'apng',
  jpg: 'singlejpeg',
  jpeg: 'singlejpeg',
  singlejpeg: 'singlejpeg',
  webp: 'webp',
})
