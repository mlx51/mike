// Also used by storage-js for metadata calls. Data uploads use a longer
// transfer budget. Keep the signal attached through response body reads.
export const supabaseFetch: typeof fetch = async (input, init) => {
  const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const deadline = AbortSignal.timeout(30_000);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  try {
    return await fetch(input, { ...init, signal });
  } catch (err) {
    // PostgREST retries TimeoutError when the SDK's own request signal isn't
    // aborted. Our deadline lives inside fetch, so surface an explicit abort
    // to avoid starting a new budget on each retry.
    if (deadline.aborted && signal.reason === deadline.reason) {
      throw new DOMException("Supabase request deadline exceeded", "AbortError");
    }
    throw err;
  }
};
