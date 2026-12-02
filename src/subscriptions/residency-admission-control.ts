import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/**
 * The unset path retains the legacy behavior. A configured control admits writes
 * only after the operator atomically publishes a trusted "open" file.
 */
export async function residencyAdmissionOpen(): Promise<boolean> {
  const filename = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  return filename === undefined || trustedResidencyAdmissionOpen(filename);
}

export async function trustedResidencyAdmissionOpen(filename: string): Promise<boolean> {
  if (!isAbsolute(filename)) return false;
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return false;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.uid !== 0 && stat.uid !== process.geteuid?.())
      || (stat.mode & 0o022) !== 0 || ![4, 5].includes(stat.size)) return false;
    const bytes = Buffer.alloc(6);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const mode = bytes.toString('utf8', 0, bytesRead);
    return mode === 'open' || mode === 'open\n';
  } catch {
    return false;
  } finally {
    await file.close().catch(() => undefined);
  }
}
