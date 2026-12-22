import { createApplication } from './bootstrap';
import { ReleaseDrain } from './common/release-drain';

async function bootstrap(): Promise<void> {
  const directory = process.env.PHAB_RELEASE_DRAIN_DIRECTORY;
  const drain = directory === undefined ? undefined : new ReleaseDrain();
  // Acquire control before initializing modules which can start background writers.
  const control = await drain?.listen(directory ?? '');
  try {
    const app = await createApplication(drain);
    const rawPort = Number(process.env.PORT ?? 3000);
    const port = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 3000;
    const host = String(process.env.HOST ?? '0.0.0.0').trim() || '0.0.0.0';
    try {
      await app.listen(port, host);
      drain?.ready();
    } catch (error) {
      await app.close().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    control?.server.close();
    throw error;
  }
}

bootstrap();
