import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { GmailAdapter } from "@inboxlink/adapters-gmail";
import type { Grant, Message, TokenVault } from "@inboxlink/core";
import { PgDatabase, PostgresStore, PostgresTokenVault } from "./db/postgres-store.js";
import type { SqlExecutor } from "./db/sql.js";
import type { CiphertextVault } from "./gmail-access.js";
import { createApp } from "./routes/app.js";
import { MemoryStore, type GrantStore } from "./store.js";
import { MemoryTokenVault } from "./vault/memory-vault.js";

class PgliteExecutor implements SqlExecutor {
  constructor(private readonly db: PGlite) {}

  async query<T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(text, params)).rows;
  }

  async exec(text: string): Promise<void> {
    await this.db.exec(text);
  }
}

const MASTER_KEY = "test-master-key-at-least-16";

type Backend = {
  name: string;
  make(): Promise<{
    store: GrantStore;
    vault: TokenVault & CiphertextVault;
    /** Every `messages` row for the grant, read straight from the backing store. */
    messageRows(grantId: string): Promise<number>;
  }>;
};

const BACKENDS: Backend[] = [
  {
    name: "memory",
    async make() {
      const store = new MemoryStore();
      return {
        store,
        vault: new MemoryTokenVault(MASTER_KEY),
        messageRows: async (grantId) => (await store.listMessages(grantId)).length,
      };
    },
  },
  {
    name: "postgres",
    async make() {
      const pg = new PGlite();
      const db = new PgDatabase(new PgliteExecutor(pg));
      const store = new PostgresStore(db, { masterKey: MASTER_KEY });
      await store.ready();
      return {
        store,
        vault: new PostgresTokenVault(db, MASTER_KEY),
        messageRows: async (grantId) => {
          const rows = await pg.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM messages WHERE grant_id = $1`,
            [grantId],
          );
          return rows.rows[0]?.n ?? -1;
        },
      };
    },
  },
];

function buildApp(store: GrantStore, vault: TokenVault & CiphertextVault) {
  return createApp({
    store,
    vault,
    gmail: new GmailAdapter({
      clientId: "test-client-id.apps.googleusercontent.com",
      clientSecret: "test-client-secret",
      redirectUri: "http://localhost:8787/v1/oauth/gmail/callback",
    }),
    publicBaseUrl: "http://localhost:8787",
    apiSecret: "unused-in-single-mode",
    mode: "single",
    gmailScopes: ["https://www.googleapis.com/auth/gmail.readonly", "openid", "email"],
    queue: null,
  });
}

const GRANT: Grant = {
  id: "grant_revoke",
  tenantId: "default",
  externalUserId: "user-1",
  provider: "gmail",
  email: "owner@gmail.com",
  status: "active",
  scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};

function cached(n: number): Message {
  const at = "2026-12-01T12:00:00.000Z";
  return {
    id: `msg_p${n}`,
    grantId: GRANT.id,
    providerMessageId: `p${n}`,
    subject: `Subject ${n}`,
    snippet: "",
    from: [{ email: "recruiter@example.com" }],
    to: [{ email: GRANT.email }],
    sentAt: at,
    receivedAt: at,
    folderIds: ["INBOX"],
    hasAttachments: false,
  };
}

for (const backend of BACKENDS) {
  describe(`DELETE /v1/grants/:grantId when a step fails (${backend.name}, #88)`, () => {
    it("keeps the grant until its messages are gone, so a retry finishes the revoke", async () => {
      const { store, vault, messageRows } = await backend.make();
      await store.putGrant(GRANT);
      await vault.seal("1//refresh-revoke", { grantId: GRANT.id, tenantId: "default" });
      await store.upsertMessages([cached(1), cached(2)]);
      assert.equal(await messageRows(GRANT.id), 2);

      const realDelete = store.deleteMessages.bind(store);
      let failures = 1;
      store.deleteMessages = async (grantId: string) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("simulated database hiccup");
        }
        await realDelete(grantId);
      };
      const app = buildApp(store, vault);
      const revoke = () => app.request(`/v1/grants/${GRANT.id}`, { method: "DELETE" });

      const first = await revoke();
      assert.ok(first.status >= 500, `first revoke answers 5xx, got ${first.status}`);
      assert.ok(await store.getGrant(GRANT.id), "grant row kept for the retry");
      assert.equal(await vault.getCiphertext(GRANT.id), undefined, "token already destroyed");

      const second = await revoke();
      assert.equal(second.status, 204, "retry completes although the vault entry is already gone");
      assert.equal(await messageRows(GRANT.id), 0, "no messages rows remain");
      assert.equal(await store.getGrant(GRANT.id), undefined);

      const third = await revoke();
      assert.equal(third.status, 404, "an already-revoked grant still answers 404");
    });
  });
}
