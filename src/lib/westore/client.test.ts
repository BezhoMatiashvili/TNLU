import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { WestoreError, createOrder, fetchCities, fetchQuantities, fetchShippingTypes, login } from "./client";

// Reply bodies are the live API's, from the 2026-10-30 probe (see client.ts header).

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function replyWith(body: string, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status });
  }) as typeof fetch;
  return calls;
}

test("an error body on HTTP 200 is a failure, and 'User not authorized!' is an auth failure", async () => {
  replyWith('{"error":"User not authorized!"}');
  await assert.rejects(fetchQuantities({ westoreId: "7", token: "t" }), (err: unknown) => {
    assert.ok(err instanceof WestoreError);
    assert.equal(err.kind, "auth");
    return true;
  });

  replyWith('{"error":"\\u10db\\u10dd\\u10dc\\u10d0\\u10ea\\u10d4\\u10db\\u10d4\\u10d1\\u10d8 \\u10d0\\u10e0 \\u10d0\\u10e0\\u10d8\\u10e1 \\u10e1\\u10ec\\u10dd\\u10e0\\u10d8!"}');
  await assert.rejects(login("405637565", "wrong"), (err: unknown) => {
    assert.ok(err instanceof WestoreError);
    assert.equal(err.kind, "api");
    assert.equal(err.message, "მონაცემები არ არის სწორი!");
    return true;
  });
});

test("an HTML outage page is reported, not parsed", async () => {
  replyWith("<html>503</html>", 503);
  await assert.rejects(fetchCities(), /non-JSON reply \(HTTP 503\)/);
});

test("cities come as an array live but as an id-keyed object in the guide; both normalize", async () => {
  replyWith('[{"id":"25","name":"თბილისი","name_en":"Tbilisi"}]');
  assert.deepEqual(await fetchCities(), [{ id: "25", name: "თბილისი", nameEn: "Tbilisi" }]);

  replyWith('{"1":{"id":"1","name_en":"Agara","name":"აგარა"}}');
  assert.deepEqual(await fetchCities(), [{ id: "1", name: "აგარა", nameEn: "Agara" }]);

  replyWith('[{"id":"4","name":"საწყობიდან გატანა"}]');
  assert.deepEqual(await fetchShippingTypes(), [{ id: "4", name: "საწყობიდან გატანა" }]);
});

test("authenticated calls send the token, the ID header and user_id; numbers stay strings", async () => {
  const calls = replyWith('[{"number":"0722208569881","qty":"523"},{"number":"x","qty":"n/a"}]');
  assert.deepEqual(await fetchQuantities({ westoreId: "7", token: "tok" }), [{ number: "0722208569881", qty: 523 }]);
  const { url, init } = calls[0];
  assert.equal(url, "https://westore.ge/api/v1/quantities?user_id=7");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("Authorization"), "Bearer tok");
  assert.equal(headers.get("ID"), "7");
});

test("login posts form fields — the endpoint ignores a JSON body", async () => {
  const calls = replyWith('{"id":12,"token":"opaque"}');
  await login("01008056955", "p&ss=word");
  const { url, init } = calls[0];
  assert.equal(url, "https://westore.ge/api/v1/login");
  assert.equal(init.method, "POST");
  assert.equal(new Headers(init.headers).get("Content-Type"), "application/x-www-form-urlencoded");
  const form = new URLSearchParams(String(init.body));
  assert.equal(form.get("idnumber"), "01008056955");
  assert.equal(form.get("password"), "p&ss=word");
});

test("an order posts form fields with PHP item arrays, aligned by position", async () => {
  const session = { westoreId: "179", token: "tok" };
  const order = {
    fullname: "ტესტ მომხმარებელი",
    city: "93",
    address: "ტესტის ქ. 1",
    phone: "555000001",
    phone2: "",
    amount: "250.00",
    shippingType: "1",
    shippingId: "",
    deliveryChannel: "0",
    weight: "1.00",
    comment: "TNLU #151",
    items: [
      { number: "2026102411543800", name: "Camera", quantity: 1 },
      { number: "0722", name: "Card", quantity: 2 },
    ],
  };
  const calls = replyWith('{"success":"Order added successfully!"}');
  const message = await createOrder(session, order);
  assert.equal(message, "Order added successfully!");
  const { url, init } = calls[0];
  assert.equal(url, "https://westore.ge/api/v1/orders");
  assert.equal(new Headers(init.headers).get("Authorization"), "Bearer tok");
  const form = new URLSearchParams(String(init.body));
  assert.equal(form.get("user_id"), "179");
  assert.equal(form.get("shipping_type"), "1");
  assert.equal(form.get("delivery_channel"), "0");
  assert.deepEqual(form.getAll("numbers[]"), ["2026102411543800", "0722"]);
  assert.deepEqual(form.getAll("names[]"), ["Camera", "Card"]);
  assert.deepEqual(form.getAll("quantities[]"), ["1", "2"]);

  replyWith('{"weird":true}');
  // Westore may or may not have created the order, so this must not look like a clean refusal.
  await assert.rejects(createOrder(session, order), (err: unknown) => {
    assert.ok(err instanceof WestoreError);
    assert.equal(err.kind, "unreadable");
    return true;
  });
});

test("login returns the company ID as a string and reads the JWT expiry", async () => {
  const payload = Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString("base64url");
  replyWith(JSON.stringify({ id: 12, token: `h.${payload}.s` }));
  assert.deepEqual(await login("405637565", "pw"), {
    westoreId: "12",
    token: `h.${payload}.s`,
    expiresAt: 2_000_000_000_000,
  });

  replyWith('{"id":12,"token":"opaque"}');
  assert.equal((await login("405637565", "pw")).expiresAt, null);
});
