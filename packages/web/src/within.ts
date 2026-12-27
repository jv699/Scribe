/** What `work` gives, or undefined once `ms` have passed without it. The work itself goes on. */
export function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
