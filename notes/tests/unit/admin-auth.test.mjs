import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import vm from "node:vm";
import { AdminAuth, safeDestination } from "../../../admin/js/auth.js";

test("admin destinations stay on the same origin and cannot loop back to login", () => {
  const origin = "https://example.test";
  for (const value of [
    "https://evil.test/admin/notes/",
    "//evil.test/admin/",
    "/notes/",
    "/admin/../public/",
    "/admin/",
    "/admin/index.html",
    null,
  ])
    assert.equal(safeDestination(value, origin), "/admin/notes/");
  assert.equal(
    safeDestination("/admin/reports/?month=12#summary", origin),
    "/admin/reports/?month=12#summary"
  );
  assert.equal(
    safeDestination(
      "/admin/notes/?access_token=synthetic&filter=x#refresh_token=synthetic",
      origin
    ),
    "/admin/notes/?filter=x"
  );
});

test("every deployed admin HTML page includes a shared-auth gate and starts with private content hidden", async () => {
  const root = new URL("../../../admin/", import.meta.url);
  async function check(directory, relative = "") {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const location = new URL(
        item.name + (item.isDirectory() ? "/" : ""),
        directory
      );
      if (item.isDirectory()) {
        await check(location, relative + item.name + "/");
        continue;
      }
      if (!item.name.endsWith(".html") || relative + item.name === "index.html")
        continue;
      const html = await readFile(location, "utf8");
      if (relative + item.name === "notes/index.html") {
        assert.match(html, /id="workspace"[^>]*\bhidden\b/);
        assert.match(html, /src="\/notes\/src\/app\.js"/);
      } else {
        assert.match(html, /src="\/admin\/js\/guard\.js"/);
        assert.match(html, /data-admin-content[^>]*\bhidden\b[^>]*\binert\b/);
      }
    }
  }
  await check(root);
});

test("the public login uses a routing hint without redundant verification; protected pages verify identity", async () => {
  let calls = 0;
  const user = { id: "another-valid-account" };
  const client = {
    auth: {
      async getSession() {
        return { data: { session: { user } } };
      },
      async getUser() {
        calls++;
        return { data: { user } };
      },
    },
  };
  const auth = new AdminAuth(client);
  assert.equal(await auth.hasSession(), true);
  assert.equal(calls, 0);
  assert.equal((await auth.session()).user.id, user.id);
  assert.equal(calls, 1);
  client.auth.getUser = async () => ({ error: new Error("Invalid token") });
  await assert.rejects(auth.session(), /Invalid token/);
  client.auth.getUser = async () => ({ data: { user: { id: "mismatch" } } });
  await assert.rejects(auth.session(), /could not be verified/);
  client.auth.getSession = async () => ({ data: { session: null } });
  assert.equal(await auth.session(), null);
});

test("live auth retains only a previously verified identity during transient failures and discards stale events", async () => {
  const user = { id: "verified-user" };
  let emit, verificationError, release, begun;
  let hold = false;
  const entered = new Promise((resolve) => {
    begun = resolve;
  });
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  const auth = new AdminAuth({
    auth: {
      onAuthStateChange(callback) {
        emit = callback;
      },
      async getSession() {
        return { data: { session: { user } } };
      },
      async getUser() {
        if (hold) {
          begun();
          await waiting;
        }
        return verificationError
          ? { error: verificationError }
          : { data: { user } };
      },
    },
  });
  await auth.requireSession("/admin/notes/");
  const notices = [];
  let notify;
  auth.subscribe((session, error) => {
    notices.push({ session, error });
    notify?.();
  });
  const event = (name, session) =>
    new Promise((resolve) => {
      notify = resolve;
      emit(name, session);
    });
  verificationError = Object.assign(new Error("Offline"), { status: 0 });
  await event("TOKEN_REFRESHED", { user });
  assert.equal(notices.at(-1).session.user.id, user.id);
  verificationError = Object.assign(new Error("Rejected token"), {
    status: 401,
  });
  await event("TOKEN_REFRESHED", { user });
  assert.equal(notices.at(-1).session, null);
  verificationError = null;
  await event("SIGNED_IN", { user });
  hold = true;
  emit("TOKEN_REFRESHED", { user });
  await entered;
  await event("SIGNED_OUT", null);
  const count = notices.length;
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notices.length, count);
  assert.equal(notices.at(-1).session, null);
});

test("legacy Notes redirect preserves authentication callback parameters and fragment", async () => {
  let destination;
  vm.runInNewContext(
    await readFile(
      new URL("../../../admin/js/redirect.js", import.meta.url),
      "utf8"
    ),
    {
      URL,
      location: {
        origin: "https://example.test",
        search: "?code=synthetic-test-code",
        hash: "#test-fragment",
        replace(value) {
          destination = new URL(value);
        },
      },
    }
  );
  assert.equal(destination.pathname, "/admin/");
  assert.equal(destination.searchParams.get("code"), "synthetic-test-code");
  assert.equal(destination.searchParams.get("next"), "/admin/notes/");
  assert.equal(destination.hash, "#test-fragment");
});
