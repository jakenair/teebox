// scripts/gen-dev-legal.mjs: drafts become safe pages.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const load = () => import(path.join(__dirname, "..", "..", "..", "scripts/gen-dev-legal.mjs"));
const long = "The partner must keep its keys secret and tell TeeBox if one is exposed. ".repeat(8);

test("markdown and docx text become headings, lists and paragraphs; HTML is escaped", async () => {
  const {toHtml} = await load();
  const md = toHtml("# Title\n## Keys\nKeep **them** secret.\nOn one line.\n\n- one\n- two\n\n1. first\n2. second\n\n<script>x</script> [docs](/developers/) [bad](javascript:alert(1))");
  assert.equal(md, "<h2>Keys</h2>\n<p>Keep <strong>them</strong> secret. On one line.</p>\n<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n<ol>\n<li>first</li>\n<li>second</li>\n</ol>\n" +
    "<p>&lt;script&gt;x&lt;/script&gt; <a href=\"/developers/\">docs</a> [bad](javascript:alert(1))</p>");
  const txt = toHtml("1. Access\r\n\r\n1.1 Keys\r\nYou must keep keys secret.\r\n\r\nLIABILITY\r\n• one", {markdown: false});
  assert.equal(txt, "<h2>1. Access</h2>\n<h3>1.1 Keys</h3>\n<p>You must keep keys secret.</p>\n<h2>Liability</h2>\n<ul>\n<li>one</li>\n</ul>");
});
test("the page has its date and version; unfinished drafts are refused", async () => {
  const {page} = await load();
  const o = {updated: "2026-11-30", version: "v1", markdown: true};
  const html = page("terms", "## Keys\n" + long, o);
  assert.ok(html.includes("Version v1. Last updated November 30, 2026.") && html.includes('data-agreement-version="v1"') && html.includes('canonical" href="https://teeboxmarket.com/developers/terms/"'));
  for (const bad of ["[TBD]", "[INSERT DATE]", "DRAFT"]) assert.throws(() => page("terms", long + bad, o), /placeholder/);
  assert.throws(() => page("terms", "short", o), /empty/);
  assert.throws(() => page("terms", long, {...o, updated: "soon"}), /--updated/);
  assert.throws(() => page("other", long, o), /must be one of/);
});
