import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccess, isLocalRequest, isSameOrigin, sameSecret } from "../lib/access.js";

test("only a browser on this computer counts as local", () => {
  assert.equal(isLocalRequest({ headers: { host: "localhost:5050" } }), true);
  assert.equal(isLocalRequest({ headers: { host: "127.0.0.1:5050" } }), true);
  assert.equal(isLocalRequest({ headers: { host: "example.ngrok.app" } }), false);
  assert.equal(isLocalRequest({ headers: { host: "localhost:5050", "x-forwarded-for": "203.0.113.9" } }), false);
});

test("requests started by another website are refused", () => {
  assert.equal(isSameOrigin({ headers: { host: "localhost:5050", origin: "http://localhost:5050" } }), true);
  assert.equal(isSameOrigin({ headers: { host: "localhost:5050", origin: "https://evil.example" } }), false);
  assert.equal(isSameOrigin({ headers: { host: "localhost:5050", origin: "null" } }), false);
});

test("secrets compare correctly, whatever their length", () => {
  assert.equal(sameSecret("abc", "abc"), true);
  assert.equal(sameSecret("abc", "abcd"), false);
  assert.equal(sameSecret(undefined, "abc"), false);
});

function signIn(access, password) {
  const result = {};
  access.signIn(
    { headers: { host: "app.example" }, get: () => undefined, body: { password } },
    {
      sendStatus: (status) => (result.status = status),
      redirect: (status, to) => (result.to = to),
      cookie: (name, value) => (result.cookie = `${name}=${value}`),
    }
  );
  return result;
}

test("signing in works until it expires", () => {
  let time = 0;
  const access = createAccess({ password: "correct horse", now: () => time });
  const { cookie } = signIn(access, "correct horse");
  const request = { headers: { host: "app.example", cookie } };
  assert.equal(access.isAllowed(request), true);
  time += 13 * 60 * 60 * 1000;
  assert.equal(access.isAllowed(request), false);
});

test("guessing is cut off, then allowed again later", () => {
  let time = 0;
  const access = createAccess({ password: "correct horse", now: () => time });
  for (let i = 0; i < 10; i++) assert.match(signIn(access, "guess").to, /problem=password/);
  assert.match(signIn(access, "correct horse").to, /problem=wait/);
  time += 16 * 60 * 1000;
  assert.equal(signIn(access, "correct horse").to, "/");
});
