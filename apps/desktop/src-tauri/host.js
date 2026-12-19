/* global window, navigator, TextEncoder */
(() => {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== 'function') return;
  const invoke = internals.invoke.bind(internals);

  const toBytes = async (blob) => Array.from(new Uint8Array(await blob.arrayBuffer()));

  window.__TRIATLAS_NATIVE_HOST__ = {
    async copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
    async saveTextFile(filename, text) {
      const bytes = Array.from(new TextEncoder().encode(text));
      return invoke('desktop_save_file', { filename, contents: bytes });
    },
    async saveBlob(filename, blob) {
      const contents = await toBytes(blob);
      return invoke('desktop_save_file', { filename, contents });
    },
    resolveUrl(pathOrUrl) {
      if (/^https?:\/\//.test(pathOrUrl)) return pathOrUrl;
      return pathOrUrl;
    },
    reloadApp() {
      window.location.reload();
    },
  };
})();
