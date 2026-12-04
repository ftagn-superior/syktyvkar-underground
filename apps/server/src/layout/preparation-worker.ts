import { parentPort } from 'node:worker_threads';
import { WorldPublicationContentLimitError } from '@su/world-release';
import { LayoutWorker } from './worker-publisher.js';
import type { PreparationJob, PreparationReply } from './preparation-types.js';

const publisher = new LayoutWorker();
parentPort!.on('message', async (job: PreparationJob) => {
  let reply: PreparationReply;
  try {
    reply = { ok: true, value: await publisher.prepare(job) };
  } catch (error) {
    reply = {
      ok: false,
      id: job.id,
      code:
        error instanceof Error && error.name === 'UnexpectedStaticChange'
          ? 'COMMAND_DISABLED'
          : error instanceof WorldPublicationContentLimitError
            ? 'CONTENT_LIMIT'
            : 'STORAGE_UNAVAILABLE',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  parentPort!.postMessage(reply);
});
