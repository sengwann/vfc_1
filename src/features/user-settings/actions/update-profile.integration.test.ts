import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { loginAction } from "@/features/auth/actions/login.action";
import { changeVillageStatus } from "@/features/village-management/lib/change-village-status";
import { AUTH_COOKIE_NAME } from "@/lib/auth/auth.constants";
import { hashThrottleKey, IDENTIFIER_IP_POLICY } from "@/lib/auth/login-throttle";
import { hashPassword } from "@/lib/auth/password";
import { createSession } from "@/lib/auth/session";
import { openTestDatabase, requireTestDatabaseTarget, type TestDatabase } from "@/test-support/test-database";

import { updateProfileAction } from "./update-profile.action";

const requestCookies = new AsyncLocalStorage<Map<string, string>>();
const database = vi.hoisted(() => ({
  client: null as TestDatabase["prisma"] | null,
  transaction: vi.fn(),
}));
const revalidate = vi.hoisted(() => vi.fn());

vi.mock("next/cache", () => ({ revalidatePath: revalidate }));
vi.mock("next/headers", () => ({
  cookies: async () => {
    const store = requestCookies.getStore()!;
    return {
      get: (name: string) => store.has(name) ? { value: store.get(name) } : undefined,
      set: (name: string, value: string) => store.set(name, value),
    };
  },
  headers: async () => new Headers(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get(_target, key) {
      if (key === "$transaction") return database.transaction;
      const client = database.client!;
      const value = Reflect.get(client, key);
      return typeof value === "function" ? value.bind(client) : value;
    },
  }),
}));

const secret = "fixture-only-profile-identifier-signing-key";
const currentPassword = "fixture-profile-current-password";
const env: NodeJS.ProcessEnv = { ...process.env, TEST_DATABASE_ALLOW_REMOTE: undefined };
const runProcess = promisify(execFile);
type Tx = Prisma.TransactionClient;
type TxOptions = { isolationLevel: Prisma.TransactionIsolationLevel };

describe.skipIf(!env.TEST_DATABASE_URL)("profile login identifiers (PostgreSQL)", () => {
  let db: TestDatabase;
  let passwordHash: string;
  let userId: string;
  let otherId: string;
  let villageId: string;
  let originalEmail: string;
  let otherEmail: string;
  const originalPhone = "09123456789";
  const otherPhone = "09123456780";
  const newPhone = "09123456781";
  const newEmail = "changed@example.test";

  beforeAll(async () => {
    db = await openTestDatabase(env, { max: 4 });
    database.client = db.prisma;
    passwordHash = await hashPassword(currentPassword);
  });

  beforeEach(async () => {
    vi.stubEnv("AUTH_SECRET", secret);
    revalidate.mockClear();
    database.transaction.mockReset();
    database.transaction.mockImplementation(<T>(run: (tx: Tx) => Promise<T>, options: TxOptions) =>
      db.prisma.$transaction(run, options),
    );
    const fixture = randomUUID();
    userId = `a05-user-${fixture}`;
    otherId = `a05-other-${fixture}`;
    villageId = `a05-village-${fixture}`;
    originalEmail = `${userId}@example.test`;
    otherEmail = `${otherId}@example.test`;
    await db.prisma.village.create({
      data: { id: villageId, villageCode: fixture.slice(0, 8).toUpperCase(), name: "A05 village" },
    });
    await db.prisma.user.createMany({ data: [
      { id: userId, villageId, name: "Original name", email: originalEmail, phone: originalPhone, passwordHash },
      { id: otherId, villageId, name: "Other user", email: otherEmail, phone: otherPhone, passwordHash },
    ] });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (!db || !userId) return;
    const ids = [userId, otherId];
    await db.prisma.loginThrottleState.deleteMany({
      where: {
        scope: "PROFILE_STEPUP_ACCOUNT",
        keyHash: { in: ids.map((id) => hashThrottleKey(secret, "PROFILE_STEPUP_ACCOUNT", `user:${id}`)) },
      },
    });
    await db.prisma.auditLog.deleteMany({ where: { actorUserId: { in: ids } } });
    await db.prisma.user.deleteMany({ where: { id: { in: ids } } });
    await db.prisma.village.deleteMany({ where: { id: villageId } });
  });

  afterAll(async () => {
    database.client = null;
    if (!db) return;
    await db.close();
    await db.pool.end();
  });

  function form(fields: Record<string, string> = {}) {
    const values = new FormData();
    for (const [key, value] of Object.entries({
      name: "Updated name", email: originalEmail, phone: originalPhone, dateOfBirth: "1990-01-02", ...fields,
    })) {
      values.set(key, value);
    }
    return values;
  }

  async function save(values: FormData, id = userId) {
    return requestCookies.run(new Map(), async () => {
      expect(await createSession(id, 0)).toBe(true);
      expect(requestCookies.getStore()?.has(AUTH_COOKIE_NAME)).toBe(true);
      return updateProfileAction(values);
    });
  }

  function profile(id = userId) {
    return db.prisma.user.findUniqueOrThrow({
      where: { id },
      select: { name: true, email: true, phone: true, dateOfBirth: true, sessionVersion: true },
    });
  }

  function audits(ids = [userId]) {
    return db.prisma.auditLog.findMany({
      where: { actorUserId: { in: ids }, actionType: "UPDATE", entityType: "USER" },
      select: { actorUserId: true, entityId: true, metadata: true },
    });
  }

  async function expectNoProfileChange(before: Awaited<ReturnType<typeof profile>>) {
    expect(await profile()).toEqual(before);
    expect(await audits()).toEqual([]);
    expect(revalidate).not.toHaveBeenCalled();
  }

  function makeAdmins(ids: string[]) {
    return db.prisma.user.updateMany({
      where: { id: { in: ids } }, data: { role: "SYSTEM_ADMIN", villageId: null },
    });
  }

  function rescueLookup(email: string) {
    return runProcess(process.execPath, ["--import", "tsx", "scripts/reset-admin-password.ts", "--email", email], {
      env: {
        PATH: process.env.PATH, NODE_ENV: "test", DOTENV_CONFIG_PATH: "/dev/null",
        DATABASE_URL: requireTestDatabaseTarget(env).url,
      },
      timeout: 10_000,
    });
  }

  it.each<{ name: string; change: Record<string, string> }>([
    { name: "email only", change: { email: " CHANGED@EXAMPLE.TEST " } },
    { name: "phone only", change: { phone: "+959123456781" } },
    { name: "both identifiers", change: { email: " CHANGED@EXAMPLE.TEST ", phone: "+959123456781" } },
  ])("requires fresh password proof for $name", async ({ change }) => {
    const before = await profile();

    for (const password of ["", "incorrect-password"]) {
      expect(await save(form({ ...change, currentPassword: password }))).toMatchObject({
        success: false, fieldErrors: { currentPassword: expect.any(String) },
      });
      await expectNoProfileChange(before);
    }

    expect(await save(form({ ...change, currentPassword }))).toEqual({ success: true });
    const email = change.email ? newEmail : originalEmail;
    const phone = change.phone ? newPhone : originalPhone;
    expect(await profile()).toMatchObject({
      name: "Updated name", email, phone, dateOfBirth: new Date("1990-01-02"), sessionVersion: 0,
    });
    expect(await audits()).toEqual([{
      actorUserId: userId, entityId: userId, metadata: { name: "Updated name", email, phone },
    }]);
  });

  it("keeps ordinary profile edits available for equivalent normalized identifiers", async () => {
    expect(await save(form({ email: originalEmail.toUpperCase(), phone: "+959123456789" })))
      .toEqual({ success: true });
    expect(await profile()).toMatchObject({ name: "Updated name", email: originalEmail, phone: originalPhone });
    expect(await audits()).toHaveLength(1);
  });

  it("rejects an in-flight profile edit when village suspension commits first", async () => {
    await makeAdmins([otherId]);
    const before = await profile();

    database.transaction.mockImplementationOnce(<T>(run: (tx: Tx) => Promise<T>, options: TxOptions) =>
      db.prisma.$transaction(async (tx) => {
        // Profile authentication has passed. Commit suspension in a separate
        // transaction before the profile transaction takes its village lock.
        await requestCookies.run(new Map(), async () => {
          expect(await createSession(otherId, 0)).toBe(true);
          expect(await changeVillageStatus({
            villageId, action: "suspend", actorUserId: otherId, reason: null,
          })).toBe("ok");
        });
        return run(tx);
      }, options),
    );

    const result = await save(form());
    expect(await db.prisma.village.findUniqueOrThrow({ where: { id: villageId } }))
      .toMatchObject({ status: "SUSPENDED" });
    expect(result).toEqual({ success: false, formError: "Unable to update profile. Please try again." });
    await expectNoProfileChange(before);
  });

  it.each(["village", "platform"] as const)("rejects email and phone collisions in the %s scope atomically", async (scope) => {
    if (scope === "platform") await makeAdmins([userId, otherId]);
    const before = await profile();
    const otherBefore = await profile(otherId);

    expect(await save(form({ email: otherEmail.toUpperCase(), phone: newPhone, currentPassword })))
      .toEqual({ success: false, fieldErrors: { email: "This email is already in use." } });
    await expectNoProfileChange(before);
    expect(await save(form({ email: newEmail, phone: "+959123456780", currentPassword })))
      .toEqual({ success: false, fieldErrors: { phone: "This phone number is already in use." } });
    await expectNoProfileChange(before);
    expect(await profile(otherId)).toEqual(otherBefore);
  });

  it("blocks removing the last CLI email and finds the replacement email with the actual rescue CLI", async () => {
    await makeAdmins([userId, otherId]);
    await db.prisma.user.update({ where: { id: otherId }, data: { email: null } });
    const before = await profile();
    expect(await save(form({ email: "", phone: newPhone, currentPassword }))).toMatchObject({
      success: false, fieldErrors: { email: expect.any(String) },
    });
    await expectNoProfileChange(before);

    expect(await save(form({ email: newEmail.toUpperCase(), phone: newPhone, currentPassword })))
      .toEqual({ success: true });
    expect(await profile()).toMatchObject({ email: newEmail, phone: newPhone });
    expect(await audits()).toHaveLength(1);
    await expect(rescueLookup(originalEmail)).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("No System Admin account has that email address."),
    });
    const { stdout } = await rescueLookup(` ${newEmail.toUpperCase()} `);
    expect(stdout).toContain('Would reset the password of System Admin "Updated name"');
    expect(stdout).toContain("Nothing was changed.");
    expect(await profile()).toMatchObject({ sessionVersion: 0 });

    for (const identifier of [newEmail, newPhone]) {
      const data = new FormData();
      data.set("identifier", identifier);
      data.set("password", currentPassword);
      await expect(requestCookies.run(new Map(), () => loginAction(data))).resolves.toMatchObject({ success: true });
    }
  });

  it("leaves a supported rescue email when two administrators concurrently try to remove theirs", async () => {
    await makeAdmins([userId, otherId]);
    const readsComplete = Promise.withResolvers<void>();
    let reads = 0;
    database.transaction.mockImplementation(<T>(run: (tx: Tx) => Promise<T>, options: TxOptions) =>
      db.prisma.$transaction((tx) => run({
        ...tx,
        user: new Proxy(tx.user, {
          get(delegate, key) {
            if (key !== "findMany") return Reflect.get(delegate, key);
            return async (args: Prisma.UserFindManyArgs) => {
              const result = await delegate.findMany(args);
              reads += 1;
              if (reads === 2) readsComplete.resolve();
              await readsComplete.promise;
              return result;
            };
          },
        }),
      }), options),
    );

    const first = form({ email: "", phone: originalPhone, currentPassword });
    const second = form({ email: "", phone: otherPhone, currentPassword });
    const results = await Promise.all([save(first), save(second, otherId)]);
    expect(results).toContainEqual({ success: true });
    expect(results).toContainEqual({
      success: false, fieldErrors: { email: "Keep an email address for System Admin password recovery." },
    });
    expect(reads).toBe(3);
    const profiles = await Promise.all([profile(), profile(otherId)]);
    const survivors = profiles.filter((account) => account.email !== null);
    expect(survivors).toHaveLength(1);
    const { stdout } = await rescueLookup(survivors[0].email!);
    expect(stdout).toContain("Nothing was changed.");
    expect(await audits([userId, otherId])).toHaveLength(1);
  });

  it("discards verified proof if the session is revoked before the profile write", async () => {
    const before = await profile();
    database.transaction.mockImplementationOnce(async <T>(run: (tx: Tx) => Promise<T>, options: TxOptions) => {
      await db.prisma.user.update({ where: { id: userId }, data: { sessionVersion: { increment: 1 } } });
      return db.prisma.$transaction(run, options);
    });

    expect(await save(form({ email: newEmail, phone: newPhone, currentPassword }))).toMatchObject({ success: false });
    await expectNoProfileChange({ ...before, sessionVersion: 1 });
  });

  it("cannot restore identifiers changed by a concurrent request without step-up", async () => {
    const before = await profile();
    database.transaction.mockImplementationOnce(async <T>(run: (tx: Tx) => Promise<T>, options: TxOptions) => {
      await db.prisma.user.update({ where: { id: userId }, data: { email: newEmail } });
      return db.prisma.$transaction(run, options);
    });

    expect(await save(form())).toMatchObject({ success: false });
    await expectNoProfileChange({ ...before, email: newEmail });
  });

  it("rejects step-up after the account attempt limit while permitting ordinary profile edits", async () => {
    const before = await profile();
    for (let attempt = 0; attempt < IDENTIFIER_IP_POLICY.maxAttempts; attempt += 1) {
      expect(await save(form({ email: newEmail, currentPassword: "incorrect-password" })))
        .toMatchObject({ success: false, fieldErrors: { currentPassword: "Current password is incorrect." } });
    }
    expect(await save(form({ email: newEmail, currentPassword })))
      .toMatchObject({ success: false, fieldErrors: { currentPassword: "Too many password attempts. Try again later." } });
    await expectNoProfileChange(before);

    expect(await save(form())).toEqual({ success: true });
    expect(await profile()).toMatchObject({ email: originalEmail, phone: originalPhone });
  });
});
