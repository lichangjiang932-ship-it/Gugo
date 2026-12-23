export const PURE_LOCAL_MODE_ENV_KEY = 'GUGO_PURE_LOCAL_MODE'
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on'])

export function isPureLocalModeEnabled(env = process.env) {
  return TRUE_VALUES.has(String(env?.[PURE_LOCAL_MODE_ENV_KEY] || '').trim().toLowerCase())
}
