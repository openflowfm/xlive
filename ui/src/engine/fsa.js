// File System Access helpers (Chrome, Edge, Arc, Opera on desktop).
export const supported = typeof window === 'undefined' ? true : ('showDirectoryPicker' in window);

export async function filesFromHandles(entries) {
  const files = new Map();
  for (const [name, handle] of entries) {
    const f = await handle.getFile();
    files.set(name, { name, size: f.size, read: async (o, l) => new Uint8Array(await f.slice(o, o + l).arrayBuffer()) });
  }
  return files;
}

const SKIP = /^(\.|\$RECYCLE\.BIN$|System Volume Information$)/i;

// Walk a picked folder (the card, its X_LIVE folder, or one session) for SE_LOG.BIN.
export async function findSessionDirs(dir, depth = 0, path = [dir.name]) {
  const files = [], dirs = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file') files.push([name, h]);
    else if (depth < 3 && !SKIP.test(name)) dirs.push(h);
  }
  if (files.some(([n]) => n.toUpperCase() === 'SE_LOG.BIN')) {
    return [{ dir, path, entries: files.map(([n, h]) => [n.toUpperCase() === 'SE_LOG.BIN' ? 'SE_LOG.BIN' : n, h]) }];
  }
  const out = [];
  for (const d of dirs) out.push(...await findSessionDirs(d, depth + 1, [...path, d.name]));
  return out;
}

export async function uniqueDir(parent, name) {
  for (let i = 1; ; i++) {
    const n = i === 1 ? name : `${name} (${i})`;
    try { await parent.getDirectoryHandle(n); } catch (e) {
      if (e.name === 'NotFoundError') return [n, await parent.getDirectoryHandle(n, { create: true })];
      throw e;
    }
  }
}
