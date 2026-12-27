import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { DeploymentStore } from "./store";
import { BrowserStore, browserRandom, BROWSER_SESSION_TTL } from "./browser-store";

function fixture() {
  const db = new Database(":memory:");
  const deployment = new DeploymentStore(db, "controller");
  const admin = deployment.initialize("Pilot", "Owner", "http://127.0.0.1:44390").member!;
  let now = Date.now();
  const store = new BrowserStore(deployment, () => now);
  const identity = {
    issuer: "https://accounts.google.com",
    subject: "google-member",
    email: "member@example.com",
    verified: true,
  };
  return {
    db,
    deployment,
    store,
    admin,
    identity,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
test("browser enrollment consumes an email-bound invitation without registering a machine", () => {
  const { store, admin, identity, deployment } = fixture();
  const invite = store.invite(admin.id, identity.email);
  expect(() =>
    store.enroll({ ...identity, email: "other@example.com" }, invite.invitation),
  ).toThrow("another Google account");
  expect(() => store.enroll({ ...identity, verified: false }, invite.invitation)).toThrow(
    "verified Google",
  );
  const member = store.enroll(identity, invite.invitation);
  expect(member).toBe(invite.member.id);
  expect(deployment.memberForDevice(identity.subject)).toBeUndefined();
  expect(deployment.access("host", "controller", member)).toBe("none");
  expect(() => store.enroll(identity, invite.invitation)).toThrow("used");
  expect(store.enroll({ ...identity, email: "changed@example.com" })).toBe(member);
});
test("Google subjects never silently merge members and disabled access cannot return without a fresh invitation", () => {
  const { store, admin, identity } = fixture();
  const first = store.invite(admin.id, identity.email);
  const member = store.enroll(identity, first.invitation);
  const second = store.invite(admin.id, identity.email);
  expect(() => store.enroll(identity, second.invitation)).toThrow("another member");
  const session = store.createSession(member);
  store.revoke(admin.id, member);
  expect(store.session(session.token)).toBeUndefined();
  expect(() => store.enroll(identity)).toThrow("no browser access");
  const restored = store.invite(admin.id, identity.email, undefined, false, member);
  expect(store.enroll(identity, restored.invitation)).toBe(member);
  expect(store.session(session.token)).toBeUndefined();
});
test("browser sessions are opaque, expire after eight hours and notify live connections on logout", () => {
  const { store, admin, identity, db, advance } = fixture();
  const invite = store.invite(admin.id, identity.email);
  const { token, session } = store.createSession(store.enroll(identity, invite.invitation));
  expect(
    JSON.stringify(db.prepare("SELECT * FROM deployment_browser_sessions").all()),
  ).not.toContain(token);
  expect(store.session(token)?.member_id).toBe(invite.member.id);
  advance(BROWSER_SESSION_TTL);
  expect(store.session(token)).toBeUndefined();
  let closed = false;
  store.watch((_member, id) => {
    closed = id === session.digest;
  });
  store.endSession(session.digest);
  expect(closed).toBe(true);
});
test("OAuth attempts bind to the browser, expire and are atomically consumed once", () => {
  const { store, advance } = fixture();
  const browser = browserRandom();
  const state = store.attempt(browser, { verifier: "private-pkce", nonce: "nonce" });
  expect(() => store.consumeAttempt(state, browserRandom())).toThrow("another browser");
  expect(store.consumeAttempt(state, browser).verifier).toBe("private-pkce");
  expect(() => store.consumeAttempt(state, browser)).toThrow("expired");
  const expired = store.attempt(browser, { verifier: "private-pkce", nonce: "nonce" });
  advance(10 * 60_000);
  expect(() => store.consumeAttempt(expired, browser)).toThrow("expired");
});
test("non-administrators cannot invite or revoke browser access", () => {
  const { store, admin, identity } = fixture();
  const invite = store.invite(admin.id, identity.email);
  const member = store.enroll(identity, invite.invitation);
  expect(() => store.invite(member, "third@example.com")).toThrow("administrators");
  expect(() => store.revoke(member, admin.id)).toThrow("administrators");
});
