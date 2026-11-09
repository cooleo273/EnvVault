import { describe, expect, it, vi } from 'vitest';
import { IntegrationWorkerService } from './integration-worker.service.js';

type Dependencies = ConstructorParameters<typeof IntegrationWorkerService>;

describe('worker concurrency', () => {
  it('bounds concurrent claims when polling and Redis signals arrive together', async () => {
    const finish: (() => void)[] = [];
    let sequence = 0;
    const engine = {
      claim: vi.fn(() => Promise.resolve(`job-${String(++sequence)}`)),
      run: vi.fn(() => new Promise<void>((resolve) => finish.push(resolve))),
      shutdown: vi.fn(),
    };
    const worker = new IntegrationWorkerService(
      { INTEGRATION_WORKER_CONCURRENCY: 2 } as Dependencies[0],
      {} as Dependencies[1],
      engine as unknown as Dependencies[2],
      {} as Dependencies[3],
      {} as Dependencies[4],
      {} as Dependencies[5],
      {} as Dependencies[6],
    );

    await Promise.all(Array.from({ length: 10 }, () => worker.drain()));
    expect(engine.claim).toHaveBeenCalledTimes(2);
    expect(engine.run).toHaveBeenCalledTimes(2);
    const shutdown = worker.onApplicationShutdown();
    await worker.drain();
    expect(engine.claim).toHaveBeenCalledTimes(2);
    for (const resolve of finish) resolve();
    await shutdown;
    expect(engine.shutdown).toHaveBeenCalledOnce();
  });
});
