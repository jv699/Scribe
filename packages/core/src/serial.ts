/**
 * Makes a queue that runs what it is given one at a time, in call order. A
 * task that fails is its own caller's to handle: the next one still runs.
 */
export function makeSerial(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
}
