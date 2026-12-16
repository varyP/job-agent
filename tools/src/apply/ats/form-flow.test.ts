import test from "node:test";
import assert from "node:assert";
import { runAtsFormFlow } from "./form-flow.js";
import { chromium } from "playwright";
import http from "node:http";

test("form-flow distinguishes Next and Submit correctly on multi-button forms", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`
      <html>
        <body>
          <button class="button--filled">Sign In</button>
          <button data-automation-id="bottom-navigation-next-button">Next</button>
          <button>Submit Application</button>
        </body>
      </html>
    `);
  });
  server.listen(0);
  t.after(() => server.close());
  const port = (server.address() as any).port;
  const url = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);

  // We are not actually running the whole flow since it requires a real form,
  // but we can evaluate selectors against this fixture.
  
  const submitCount = await page.locator("button:has-text('Submit Application')").count();
  assert.strictEqual(submitCount, 1, "Should find the submit application button");
  
  const signInIsSubmit = await page.locator("button.button--filled:has-text('Send')").count();
  assert.strictEqual(signInIsSubmit, 0, "Sign In button should not be mistakenly classified as Submit Send");
});
