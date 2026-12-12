function snapshot(entries) {
  return { val: () => (entries.length ? structuredClone(Object.fromEntries(entries)) : null) };
}

function view(value) {
  return { val: () => (value === undefined ? null : structuredClone(value)), exists: () => value !== undefined };
}

function query(ref, key, filter = () => true, limit = Infinity) {
  const rank = (value) => (value == null ? -Infinity : value);
  const narrow = (extra) => (value) => filter(value) && extra(value);
  return {
    endAt: (end) => query(ref, key, narrow((value) => rank(value) <= end), limit),
    startAt: (start) => query(ref, key, narrow((value) => value != null && value >= start), limit),
    startAfter: (start) => query(ref, key, narrow((value) => value != null && value > start), limit),
    equalTo: (value) => query(ref, key, narrow((child) => child === value), limit),
    limitToFirst: (count) => query(ref, key, filter, count),
    async get() {
      const entries = Object.entries(ref.data)
        .filter(([, child]) => filter(child[key]))
        .sort(([, a], [, b]) => rank(a[key]) - rank(b[key]))
        .slice(0, limit);
      return snapshot(entries);
    },
  };
}

function memoryRef(data, { nullFirst = false } = {}) {
  const ref = {
    data,
    nullFirst,
    async get() {
      return snapshot(Object.entries(ref.data));
    },
    async set(value) {
      for (const id of Object.keys(ref.data)) delete ref.data[id];
      Object.assign(ref.data, structuredClone(value ?? {}));
    },
    async update(values) {
      for (const [id, value] of Object.entries(values)) {
        if (value === null) delete ref.data[id];
        else ref.data[id] = structuredClone(value);
      }
    },
    orderByChild(key) {
      return query(ref, key);
    },
    child(id) {
      return {
        get: async () => ({ val: () => (ref.data[id] === undefined ? null : structuredClone(ref.data[id])) }),
        set: async (value) => {
          ref.data[id] = structuredClone(value);
        },
        update: async (values) => {
          ref.data[id] = { ...(ref.data[id] ?? {}), ...structuredClone(values) };
        },
        remove: async () => delete ref.data[id],
        transaction: async (update) => {
          await ref.beforeWrite?.(id);
          const current = ref.data[id] ? structuredClone(ref.data[id]) : null;
          let result = ref.nullFirst ? update(null) : undefined;
          if (!ref.nullFirst || (result !== undefined && current !== null)) result = update(current);
          if (result === undefined) return { committed: false, snapshot: view(ref.data[id]) };
          if (result === null) delete ref.data[id];
          else ref.data[id] = result;
          await ref.afterWrite?.(id);
          return { committed: true, snapshot: view(ref.data[id]) };
        },
      };
    },
  };
  return ref;
}

module.exports = { memoryRef };
