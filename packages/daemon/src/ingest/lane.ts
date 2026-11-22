/**
 * The write lane: every LanceDB write in the daemon runs here, one job at a
 * time, in submission order. LanceDB on a local filesystem is not safe for
 * concurrent writers; when the spool sweep, the flush timer, memory upserts
 * and the optimize pass each wrote on their own, commits failed with "Too
 * many concurrent writers" and "Retryable commit conflict".
 */
export class WriteLane {
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private closed = false;

  /** jobs queued or running */
  get size(): number {
    return this.queued;
  }

  /** Queue `job` behind every earlier job; resolves/rejects with its result. */
  run<T>(job: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("write lane closed"));
    this.queued++;
    const result = this.tail.then(job);
    this.tail = result
      .catch(() => undefined)
      .finally(() => {
        this.queued--;
      });
    return result;
  }

  /** Wait until no job is queued or running. */
  async drain(): Promise<void> {
    while (this.queued > 0) await this.tail;
  }

  /** Refuse new jobs, then wait for the queued ones. */
  async close(): Promise<void> {
    this.closed = true;
    await this.drain();
  }
}
