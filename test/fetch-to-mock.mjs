// Preloaded (node --import) into a Hmelj under test: https requests to the
// reserved *.example names go to a local mock instead of nowhere. Everything
// else is refused, so a suite can prove that a request was never made — and can
// never make a real one by accident. See test/mock-newsletters.mjs.
const real = globalThis.fetch;
const port = process.env.HMELJ_TEST_HTTP_PORT;

globalThis.fetch = (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  if (!url.hostname.endsWith('.example')) {
    return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: `TEST_REFUSED ${url.hostname}` } }));
  }
  return real(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
    ...init, headers: { ...(init.headers || {}), 'x-mock-host': url.hostname },
  });
};
