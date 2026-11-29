// The dummy master keys that encrypted backup-v0.3.0.json, written by
// Portona v0.3.0's own setSecret and backupSecrets: OLD_TOKEN under
// `previous`, the rest under `current`. Test values only.
const key = (byte: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)))
export const FIXTURE_KEYS = { previous: key(1), current: key(2) }
