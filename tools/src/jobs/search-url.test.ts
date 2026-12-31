import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSearchUrl } from "./linkedin-search.js";

test("remote searches filter to remote jobs in the named location", () => {
  const url = buildSearchUrl("QA Engineer", "United States", false, true, true);
  assert.match(url, /location=United%20States/);
  assert.match(url, /f_WT=2/);
  assert.doesNotMatch(buildSearchUrl("QA Engineer", "Singapore", false), /f_WT/);
});
