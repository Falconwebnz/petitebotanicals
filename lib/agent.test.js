const test = require('node:test');
const assert = require('node:assert/strict');
const agent = require('./agent');

test('markdown is served only when the client asks for it', () => {
  assert.equal(agent.wantsMarkdown('text/markdown'), true);
  assert.equal(agent.wantsMarkdown('text/html,application/xhtml+xml'), false);
  assert.equal(agent.wantsMarkdown('text/markdown, text/html;q=0.8'), true);
  assert.equal(agent.wantsMarkdown('text/html, text/markdown;q=0.2'), false);
  assert.equal(agent.wantsMarkdown(''), false);
});

test('llms.txt has a title, a summary and markdown links', () => {
  const text = agent.llmsTxt('https://petitebotanicals.co.nz', [{ name: 'Balms', slug: 'balms' }]);
  assert.match(text, /^# Petite Botanicals/);
  assert.match(text, /^> Small-batch/m);
  assert.match(text, /- \[Shop\]\(https:\/\/petitebotanicals\.co\.nz\/shop\):/);
  assert.match(text, /- \[Balms\]\(https:\/\/petitebotanicals\.co\.nz\/category\/balms\)/);
});

test('robots declares content signals and the sitemap has lastmod', () => {
  const robots = agent.robotsTxt('https://petitebotanicals.co.nz');
  assert.match(robots, /Content-Signal: search=yes, ai-input=yes, ai-train=no/);
  const xml = agent.sitemapXml('https://petitebotanicals.co.nz', ['/', '/terms', '/product/night-solace']);
  assert.match(xml, /<loc>https:\/\/petitebotanicals\.co\.nz\/<\/loc><lastmod>2026-12-14<\/lastmod>/);
  assert.match(xml, /<loc>https:\/\/petitebotanicals\.co\.nz\/terms<\/loc><lastmod>2026-10-19<\/lastmod>/);
  assert.equal((xml.match(/<lastmod>/g) || []).length, 3);
});

test('server card names the endpoint and tool capability', () => {
  const card = agent.serverCard('https://petitebotanicals.co.nz');
  assert.equal(card.name, 'petite-botanicals');
  assert.equal(card.version, '1.0.0');
  assert.equal(card.endpoint, 'https://petitebotanicals.co.nz/mcp');
  assert.deepEqual(card.capabilities, { tools: {} });
  assert.equal(card.transport.endpoint, card.endpoint);
});

test('the business node has a telephone and sameAs, and the homepage has more schema types', () => {
  const home = agent.homepageGraph('https://petitebotanicals.co.nz', {
    email: 'hello@petitebotanicals.co.nz',
    products: [{ name: 'Night Solace', slug: 'night-solace', price_cents: 2600, size: '60 ml', in_stock: 1, short_description: 'A gentle rub.' }],
    faqs: [{ question: 'Where are products made?', answer: 'In Canterbury.' }],
  });
  const store = home['@graph'].find((node) => [].concat(node['@type']).includes('Store'));
  assert.match(store.telephone, /No public telephone/);
  assert.ok(store.sameAs.length);
  const types = new Set(home['@graph'].flatMap((node) => [].concat(node['@type'])));
  ['WebSite', 'Store', 'WebPage', 'Service', 'ItemList', 'Product', 'FAQPage'].forEach((type) => {
    assert.ok(types.has(type), type);
  });
});

test('mcp tools answer from the public catalog', () => {
  const catalog = {
    origin: 'https://petitebotanicals.co.nz',
    email: 'hello@petitebotanicals.co.nz',
    products: [{ name: 'Night Solace', slug: 'night-solace', price_cents: 2600, size: '60 ml', in_stock: 1, short_description: 'A gentle rub.', category_name: 'Balms' }],
  };
  const listed = agent.dispatchMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_products' } }, catalog);
  assert.match(listed.body.result.content[0].text, /Night Solace/);
  const missing = agent.dispatchMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_product', arguments: { slug: 'nope' } } }, catalog);
  assert.equal(missing.body.result.isError, true);
});
