import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";
import { database, login, rpc, operation, OWNER } from "./sql-test-helpers.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { db } = await database();
await db.query("insert into public.notes_vaults values($1,$2,1)", [
  OWNER,
  JSON.stringify({
    categories: [{ id: "inbox", name: "Inbox" }],
    notes: Array.from({ length: 205 }, (_, i) => ({
      id: `n${i}`,
      categoryId: "inbox",
      title: `Note ${i}`,
      body: `Body ${i}`,
      updatedAt: new Date(Date.now() - i * 1000).toISOString(),
    })),
    tasks: [],
  }),
]);
await login(db);
let offline = false;
let authenticated = true;
let verificationOffline = false;
const mock = `window.supabase={createClient:()=>({auth:{onAuthStateChange(callback){window.__authEvent=callback;return {data:{subscription:{unsubscribe(){}}}}},async getSession(){return fetch('/test/auth').then(r=>r.json())},async getUser(){return fetch('/test/user').then(r=>r.json())},async signOut(){return fetch('/test/signout').then(r=>r.json())}},async rpc(name,args={}){return fetch('/test/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name,args})}).then(r=>r.json())},from(){let id;const q={select(){return q},eq(k,v){id=v;return q},is(){return q},async maybeSingle(){return fetch('/test/note?id='+encodeURIComponent(id)).then(r=>r.json())}};return q}})};`;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://test");
    let body,
      type = "text/javascript";
    if (["/test/auth", "/test/user", "/test/signout"].includes(url.pathname)) {
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/test/signout") authenticated = false;
      if (url.pathname === "/test/user" && verificationOffline) {
        res.end(
          JSON.stringify({
            error: { status: 0, message: "Auth connection unavailable" },
          })
        );
        return;
      }
      const user = { id: OWNER, email: "test@example.invalid" };
      res.end(
        JSON.stringify(
          url.pathname === "/test/auth"
            ? { data: { session: authenticated ? { user } : null } }
            : url.pathname === "/test/user"
            ? { data: { user: authenticated ? user : null } }
            : { error: null }
        )
      );
      return;
    }
    if (url.pathname === "/test/rpc" || url.pathname === "/test/note") {
      res.setHeader("content-type", "application/json");
      if (offline) {
        res.end(
          JSON.stringify({
            error: { code: "NETWORK", message: "Offline browser test" },
          })
        );
        return;
      }
      try {
        let data;
        if (url.pathname === "/test/note")
          data =
            (
              await db.query(
                "select * from public.notes where id=$1 and deleted_at is null",
                [url.searchParams.get("id")]
              )
            ).rows[0] || null;
        else {
          let input = "";
          for await (const chunk of req) input += chunk;
          const { name, args } = JSON.parse(input);
          data = await rpc(db, name, args);
        }
        res.end(JSON.stringify({ data }));
      } catch (error) {
        res.end(
          JSON.stringify({
            error: { code: error.code, message: error.message },
          })
        );
      }
      return;
    }
    if (url.pathname === "/notes/config.js")
      body =
        "window.NOTES_CONFIG={supabaseUrl:'https://test.invalid',supabaseKey:'mock'}";
    else if (url.pathname.endsWith("/supabase.js")) body = mock;
    else {
      const filename = path.resolve(
        root,
        ...url.pathname.split("/").filter(Boolean),
        ...(url.pathname.endsWith("/") ? ["index.html"] : [])
      );
      if (!filename.startsWith(root)) throw new Error("Invalid path");
      body = await readFile(filename);
      type =
        {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".svg": "image/svg+xml",
        }[path.extname(filename)] || "text/plain";
    }
    res.writeHead(200, { "content-type": type });
    res.end(body);
  } catch (error) {
    res.writeHead(404);
    res.end(error.message);
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({
  channel:
    process.env.NOTES_BROWSER_CHANNEL ||
    (process.platform === "win32" ? "msedge" : "chromium"),
  headless: true,
});
async function localContext(options) {
  const context = await browser.newContext(options);
  const origin = `http://127.0.0.1:${server.address().port}`;
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort()
  );
  return context;
}
try {
  const context = await localContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/notes/`);
  await page.locator("#note-title:enabled").waitFor();
  assert.equal(await page.locator("#note-title").inputValue(), "Note 0");
  assert.match(await page.locator("#note-body").innerText(), /Body 0/);
  await page.locator("#sign-out").click();
  await page.locator("#auth-screen").waitFor({ state: "visible" });
  const counts = await page.evaluate(async () => {
    const opening = indexedDB.open(
      `hm-notes-test.invalid-${"11111111-1111-4111-8111-111111111111"}`
    );
    const db = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    const tx = db.transaction(["records", "operations"]);
    const count = (name) =>
      new Promise((resolve, reject) => {
        const r = tx.objectStore(name).count();
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    const result = await Promise.all([count("records"), count("operations")]);
    db.close();
    return result;
  });
  assert.deepEqual(counts, [0, 0]);
  authenticated = true;
  await page.reload();
  await page.locator("#note-title:enabled").waitFor();
  assert.match(await page.locator("#note-body").innerText(), /Body 0/);
  assert.equal(await page.locator("#note-list .note-card").count(), 100);
  await page.waitForFunction(
    () => document.querySelector("#note-count").textContent === "205"
  );
  await page.locator("#load-more-notes").click();
  assert.equal(await page.locator("#note-list .note-card").count(), 200);
  await page.locator("#load-more-notes").click();
  assert.equal(await page.locator("#note-list .note-card").count(), 205);
  const plainRevision = (
    await db.query("select revision from public.notes where id='n0'")
  ).rows[0].revision;
  await rpc(db, "notes_apply", {
    p_operation: operation("saveNote", {
      id: "n0",
      revision: plainRevision,
      folderId: "inbox",
      title: "Note 0",
      body: "Body X",
      content: null,
    }),
  });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(() =>
    document.querySelector("#note-body").textContent.includes("Body X")
  );
  await page.locator("#note-title").fill("Durable browser edit");
  await page.waitForFunction(
    () =>
      document.querySelector("#note-tab-title").textContent ===
      "Durable browser edit"
  );
  await page
    .waitForFunction(
      () => document.querySelector("#sync-status").dataset.state === "saved"
    )
    .catch(async (error) => {
      console.error(
        await page.locator("#workspace-error").textContent(),
        await page.locator("#sync-status").textContent(),
        errors
      );
      throw error;
    });
  assert.equal(
    (await db.query("select title from public.notes where id='n0'")).rows[0]
      .title,
    "Durable browser edit"
  );
  verificationOffline = true;
  await page.evaluate(
    (id) => window.__authEvent("TOKEN_REFRESHED", { user: { id } }),
    OWNER
  );
  await page.waitForFunction(() =>
    document
      .querySelector("#workspace-error")
      .textContent.includes("Could not recheck your session")
  );
  assert.equal(new URL(page.url()).pathname, "/admin/notes/");
  assert.equal(await page.locator("#workspace").isVisible(), true);
  verificationOffline = false;
  offline = true;
  await page.locator("#note-body .ql-editor").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" offline draft");
  await page.waitForFunction(() =>
    document.querySelector("#character-count").textContent.includes("20")
  );
  await page.reload();
  await page
    .locator("#note-title:enabled")
    .waitFor()
    .catch(async (error) => {
      console.error(
        "Reload error",
        await page.locator("#workspace-error").textContent(),
        await page.locator("#auth-status").textContent(),
        errors
      );
      throw error;
    });
  await page.waitForFunction(() =>
    document.querySelector("#note-body").textContent.includes("offline draft")
  );
  offline = false;
  await page.locator("#retry").click();
  await page.waitForFunction(
    () => document.querySelector("#sync-status").dataset.state === "saved"
  );
  assert.match(
    (await db.query("select body from public.notes where id='n0'")).rows[0]
      .body,
    /offline draft/
  );
  await page.locator("#search").fill("Body 204");
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("#note-list strong")).some(
      (e) => e.textContent === "Note 204"
    )
  );
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth
    ),
    false
  );
  assert.deepEqual(errors, []);
  await context.close();
  const guardedContext = await localContext({ serviceWorkers: "block" });
  const guardedPage = await guardedContext.newPage();
  const guardedErrors = [];
  guardedPage.on("pageerror", (error) => guardedErrors.push(error.message));
  authenticated = false;
  await guardedPage.goto(
    `http://127.0.0.1:${
      server.address().port
    }/admin/page-template.html?section=one#anchor`
  );
  await guardedPage.waitForURL((url) => url.pathname === "/admin/");
  assert.equal(
    new URL(guardedPage.url()).searchParams.get("next"),
    "/admin/page-template.html?section=one#anchor"
  );
  assert.equal(await guardedPage.locator("[data-admin-content]").count(), 0);
  authenticated = true;
  await guardedPage.reload();
  await guardedPage.locator("[data-admin-content]:visible").waitFor();
  assert.equal(
    new URL(guardedPage.url()).pathname,
    "/admin/page-template.html"
  );
  authenticated = false;
  await guardedPage.evaluate(() => window.__authEvent("SIGNED_OUT", null));
  await guardedPage.waitForURL((url) => url.pathname === "/admin/");
  await guardedPage.locator("#google-login-button:enabled").waitFor();
  assert.deepEqual(guardedErrors, []);
  await guardedContext.close();
  authenticated = true;
  for (const [width, height] of [
    [1366, 650],
    [1280, 600],
    [390, 700],
    [320, 568],
    [844, 390],
  ]) {
    for (const theme of ["light", "dark"]) {
      const loginContext = await localContext({
        viewport: { width, height },
        serviceWorkers: "block",
      });
      const loginPage = await loginContext.newPage();
      const loginErrors = [];
      loginPage.on("pageerror", (error) => loginErrors.push(error.message));
      await loginPage.addInitScript(
        (value) => localStorage.setItem("hm-notes-theme", value),
        theme
      );
      await loginPage.route("**/supabase.js", (route) =>
        route.fulfill({
          contentType: "text/javascript",
          body: "window.supabase={createClient:()=>({auth:{onAuthStateChange(){},async getSession(){return {data:{session:null}}},async signInWithOAuth(){return {error:{message:'Cancelled test sign-in'}}},async signInWithOtp(){return {error:null}}}})};",
        })
      );
      await loginPage.goto(`http://127.0.0.1:${server.address().port}/notes/`);
      await loginPage.locator("#google-login-button:enabled").waitFor();
      const layout = await loginPage.locator(".auth-layout").boundingBox();
      assert(
        Math.abs(layout.x + layout.width / 2 - width / 2) <= 1,
        "Login must be horizontally centred"
      );
      assert.equal(
        await loginPage.evaluate(
          () => document.documentElement.scrollWidth > innerWidth
        ),
        false
      );
      if (width >= 390 && height >= 600) {
        assert(
          Math.abs(layout.y + layout.height / 2 - height / 2) <= 1,
          "Login must be vertically centred"
        );
        assert.equal(
          await loginPage.evaluate(
            () => document.documentElement.scrollHeight > innerHeight + 1
          ),
          false,
          `${width}x${height}: default login must fit without scrolling`
        );
      }
      await loginPage.locator("#email").fill("test@example.invalid");
      await loginPage.locator("#login-button").click();
      await loginPage.waitForFunction(() =>
        document
          .querySelector("#auth-status")
          .textContent.includes("Check your email")
      );
      await loginPage.locator(".back-link").scrollIntoViewIfNeeded();
      await loginPage.waitForFunction(() => {
        const bounds = document
          .querySelector(".back-link")
          .getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= innerHeight + 1;
      });
      assert.deepEqual(loginErrors, []);
      await loginContext.close();
    }
  }
  console.log(
    "PASS: SQL-backed migration, durable sync, search, mobile workspace, and centred compact login in both themes across laptop, mobile and short viewports."
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await db.close();
}
