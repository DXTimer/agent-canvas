import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DeploymentStore } from "./store";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
function setup() {
  const db = new Database(":memory:");
  databases.push(db);
  const store = new DeploymentStore(db, "controller");
  const admin = store.initialize("Team", "Admin", "http://127.0.0.1:43187").member!;
  const member = store.invite(admin.id, "one-use", new Date(Date.now() + 60_000).toISOString(), {
    name: "Alice",
  });
  store.accept("one-use", "alice-device");
  return { store, admin, member, db };
}
test("pairing and administration do not imply permission to private resources", () => {
  const { store, admin, member } = setup();
  store.claim("session", "private", member.id);
  expect(store.access("session", "private", admin.id)).toBe("none");
  expect(() => store.assert("session", "private", admin.id, "read")).toThrow();
  expect(store.access("host", "alice-device", admin.id)).toBe("none");
  expect(() =>
    store.invite(admin.id, "impersonation", new Date(Date.now() + 60_000).toISOString(), {
      memberId: member.id,
    }),
  ).toThrow("their own identity");
  expect(() => store.access("session", "private", "forged-member")).toThrow();
});
test("session continuation and host use are distinct, and revocation takes effect immediately", () => {
  const { store, admin, member } = setup();
  store.claim("session", "shared", member.id);
  store.share("session", "shared", member.id, [{ memberId: admin.id, access: "full" }]);
  store.assert("session", "shared", admin.id, "full");
  expect(() => store.assert("host", "alice-device", admin.id, "use")).toThrow();
  expect(() => store.share("session", "shared", admin.id, [])).toThrow();
  store.share("session", "shared", member.id, []);
  expect(() => store.assert("session", "shared", admin.id, "full")).toThrow();
});
test("one-use invitations bind a stable member across devices without ownership replacement", () => {
  const { store, admin, member } = setup();
  expect(() => store.accept("one-use", "attacker")).toThrow();
  store.invite(member.id, "second-device", new Date(Date.now() + 60_000).toISOString(), {
    memberId: member.id,
  });
  store.accept("second-device", "alice-laptop");
  expect(store.memberForDevice("alice-laptop")).toBe(member.id);
  expect(() => store.bindDevice("alice-device", admin.id)).toThrow();
  expect(() => store.claim("host", "alice-device", admin.id)).toThrow();
  expect(() =>
    store.invite(member.id, "bad", new Date().toISOString(), { name: "Other" }),
  ).toThrow();
});
test("a launch grants one session to exactly the executing host", () => {
  const { store, admin, member } = setup();
  store.share("host", "alice-device", member.id, [{ memberId: admin.id, access: "use" }]);
  store.createJob("launch", "alice-device", admin.id, "account");
  expect(() => store.bindJob("launch", "controller", "s1")).toThrow();
  store.bindJob("launch", "alice-device", "s1");
  expect(store.accountForSession("s1")).toBe("account");
  expect(store.resource("session", "s1")?.ownerMemberId).toBe(admin.id);
  expect(() => store.bindJob("launch", "alice-device", "s2")).toThrow();
});
