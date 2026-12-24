import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { parentPort, Worker } from "node:worker_threads";

/**
 * Sends each item to a worker running `moduleUrl` and awaits `onResult` with its one reply before
 * giving that worker another item. A failing worker or `onResult` rejects the whole run.
 */
export async function forEachOnWorkers({ moduleUrl, items, threads, workerData, onResult }) {
  const queue = items.values();
  const drain = async () => {
    const worker = new Worker(fileURLToPath(moduleUrl), { workerData });
    try {
      for (const item of queue) {
        send(worker, item);
        await onResult(await nextReply(worker));
      }
    } finally {
      await worker.terminate();
    }
  };
  await Promise.all(Array.from({ length: Math.min(threads, items.length) }, drain));
}

async function nextReply(worker) {
  const settled = new AbortController();
  const { signal } = settled;
  try {
    // `once` rejects on an "error" event; a worker that merely exits must not leave us waiting.
    const [reply] = await Promise.race([
      once(worker, "message", { signal }),
      once(worker, "exit", { signal }).then(([code]) => {
        throw new Error(`Worker exited with code ${code}`);
      }),
    ]);
    return reply;
  } finally {
    settled.abort();
  }
}

/** The worker side: replies to each item with what `handle` returns. */
export function replyToItems(handle) {
  parentPort.on("message", async (item) => send(parentPort, await handle(item)));
}

function send(port, message) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a thread, not a window
  port.postMessage(message);
}
