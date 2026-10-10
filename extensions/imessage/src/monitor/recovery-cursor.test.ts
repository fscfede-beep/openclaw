import type { OpenAsyncKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getIMessageRuntime } from "../runtime.js";
import {
  createIMessagePluginStateSyncStoreForTest,
  installIMessageStateRuntimeForTest,
} from "../test-support/runtime.js";
import { advanceIMessageRecoveryCursor, loadIMessageRecoveryCursor } from "./recovery-cursor.js";

const hosts = ["current", "2026.9.4"] as const;
type Host = (typeof hosts)[number];
const accountId = "default";
const dbIdentity = "remote:synthetic:chat.db";
const cursorKey = `${accountId}\u0000${dbIdentity}`;
const cursorStoreOptions = { namespace: "imessage.recovery-cursor", maxEntries: 64 };

function seedCursor(rowid: number) {
  createIMessagePluginStateSyncStoreForTest<{ lastRowid: number }>(cursorStoreOptions).register(
    cursorKey,
    { lastRowid: rowid },
  );
}

function useHost(host: Host, options: { writeError?: Error } = {}) {
  const state = getIMessageRuntime().state;
  const openKeyedStore = state.openKeyedStore.bind(state);
  const syncOpen = vi.spyOn(state, "openSyncKeyedStore");
  vi.spyOn(state, "openKeyedStore").mockImplementation(
    <T>(storeOptions: OpenAsyncKeyedStoreOptions) => {
      const store = openKeyedStore<T>(storeOptions);
      if (host === "2026.9.4") {
        delete store.observe;
        delete store.compareAndApply;
      }
      if (options.writeError) {
        store.register = async () => {
          throw options.writeError;
        };
      }
      return store;
    },
  );
  return syncOpen;
}

describe("iMessage recovery cursor persistence", () => {
  beforeEach(() => {
    installIMessageStateRuntimeForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(hosts)("%s keeps the greatest row across concurrent completions", async (host) => {
    const syncOpen = useHost(host);
    await Promise.all(
      [30, 10, 50, 20, 40].map((rowid) =>
        advanceIMessageRecoveryCursor(accountId, dbIdentity, rowid),
      ),
    );
    expect(await loadIMessageRecoveryCursor(accountId, dbIdentity)).toBe(50);
    expect(await loadIMessageRecoveryCursor("other", dbIdentity)).toBeNull();
    expect(await loadIMessageRecoveryCursor(accountId, "remote:synthetic:other.db")).toBeNull();
    expect(syncOpen).not.toHaveBeenCalled();
  });

  it.each(hosts)("%s persists an expected-row rewind for a replaced database", async (host) => {
    seedCursor(9000);
    const syncOpen = useHost(host);
    expect(await loadIMessageRecoveryCursor(accountId, dbIdentity, { watermarkRowid: 5000 })).toBe(
      5000,
    );
    expect(await loadIMessageRecoveryCursor(accountId, dbIdentity)).toBe(5000);
    expect(syncOpen).not.toHaveBeenCalled();
  });

  it.each(["advance", "rewind"] as const)(
    "keeps the persisted cursor after a failed %s write",
    async (operation) => {
      seedCursor(9000);
      const syncOpen = useHost("current", { writeError: new Error("storage unavailable") });
      if (operation === "advance") {
        await advanceIMessageRecoveryCursor(accountId, dbIdentity, 9100);
      } else {
        expect(
          await loadIMessageRecoveryCursor(accountId, dbIdentity, { watermarkRowid: 5000 }),
        ).toBe(5000);
      }
      expect(await loadIMessageRecoveryCursor(accountId, dbIdentity)).toBe(9000);
      expect(syncOpen).not.toHaveBeenCalled();
    },
  );
});
