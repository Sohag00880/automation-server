import assert from "node:assert/strict";
import test from "node:test";
import { consumeStreamTicket, issueStreamTicket } from "../src/browser/stream-ticket.js";

test("stream tickets are account-bound, single-use and expire", () => {
  const token = issueStreamTicket("user", "session", "account");
  assert.equal(consumeStreamTicket(token, "another-account"), null);
  const claims = consumeStreamTicket(token, "account");
  assert.equal(claims?.userId, "user");
  assert.equal(claims?.sessionId, "session");
  assert.equal(consumeStreamTicket(token, "account"), null);
  const expired = issueStreamTicket("user", "session", "account");
  const originalNow = Date.now;
  try {
    const future = originalNow() + 31000;
    Date.now = () => future;
    assert.equal(consumeStreamTicket(expired, "account"), null);
  } finally { Date.now = originalNow; }
  assert.equal(consumeStreamTicket("invalid", "account"), null);
});
