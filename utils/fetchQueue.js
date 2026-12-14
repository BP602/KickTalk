const fetchQueue = [];
let isFetching;

const processQueue = async () => {
  if (isFetching || fetchQueue.length === 0) return;

  isFetching = true;
  const { input, identityOnly, signal, resolve, cleanup } = fetchQueue.shift();
  cleanup();

  try {
    if (signal?.aborted) {
      resolve("error");
    } else {
      const response = identityOnly
        ? await window.app.kick.getChannelInfo(input, { identityOnly: true })
        : await window.app.kick.getChannelInfo(input);
      resolve(response);
    }
  } catch (error) {
    console.error("Error fetching data:", error);

    resolve("error");
  } finally {
    isFetching = false;
    processQueue();
  }
};

const queueChannelFetch = (input, { identityOnly = false, signal } = {}) => {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve("error");
      return;
    }
    const entry = { input, identityOnly, signal, resolve, reject, cleanup: () => {} };
    if (signal) {
      const onAbort = () => {
        const index = fetchQueue.indexOf(entry);
        if (index === -1) return;
        fetchQueue.splice(index, 1);
        resolve("error");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry.cleanup = () => signal.removeEventListener("abort", onAbort);
    }
    fetchQueue.push(entry);
    processQueue();
  });
};

export default queueChannelFetch;
