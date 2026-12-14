/**
 * Public discovery for agents: server card, robots signals, sitemap dates,
 * llms.txt, Markdown, and the structured-data graph.
 * Facts here are only what the shop already publishes.
 */

const CONTACT_EMAIL = 'hello@petitebotanicals.co.nz';
const TELEPHONE = 'No public telephone is listed. Email hello@petitebotanicals.co.nz';
const SUMMARY =
  'Small-batch botanical perfume oils, balms and mists made in Rangiora, Canterbury. No synthetic fragrance. Click and collect from the lockbox.';

const PAGE_LASTMOD = {
  '/terms': '2026-10-19',
  '/privacy': '2026-10-19',
  '/returns': '2026-10-19',
  '/faq': '2026-10-19',
};
const CATALOG_LASTMOD = '2026-12-14';

function explicitQuality(header, type) {
  let best = -1;
  String(header || '')
    .split(',')
    .forEach((part) => {
      const bits = part.trim().split(';').map((item) => item.trim());
      if (bits[0].toLowerCase() !== type) return;
      let q = 1;
      bits.slice(1).forEach((param) => {
        const match = /^q=([0-9.]+)$/i.exec(param);
        if (match) q = Number(match[1]);
      });
      if (Number.isFinite(q)) best = Math.max(best, q);
    });
  return best;
}

function wantsMarkdown(header) {
  const markdown = explicitQuality(header, 'text/markdown');
  if (markdown <= 0) return false;
  const html = explicitQuality(header, 'text/html');
  if (html < 0) return true;
  return markdown >= html;
}

function linkHeader(origin) {
  return (
    '<' + origin + '/llms.txt>; rel="describedby"; type="text/plain", ' +
    '<' + origin + '/index.md>; rel="alternate"; type="text/markdown"'
  );
}

function plainText(value) {
  return String(value || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function shopName(name) {
  return String(name || '').replace(/\s*\(starter\)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
}

function price(cents) {
  return (Number(cents) / 100).toFixed(2);
}

function lastmodFor(path) {
  return PAGE_LASTMOD[path] || CATALOG_LASTMOD;
}

function robotsTxt(origin) {
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /cart',
    'Disallow: /checkout',
    'Disallow: /order',
    'Disallow: /search',
    'Content-Signal: search=yes, ai-input=yes, ai-train=no',
    '',
    'Sitemap: ' + origin + '/sitemap.xml',
    '',
  ].join('\n');
}

function sitemapXml(origin, paths) {
  const xml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const urls = paths.map((path) => {
    return (
      '  <url><loc>' + xml(origin + path) + '</loc><lastmod>' + lastmodFor(path) + '</lastmod></url>'
    );
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ]
    .concat(urls)
    .concat(['</urlset>', ''])
    .join('\n');
}

function markdownLink(label, url, note) {
  return note ? '- [' + label + '](' + url + '): ' + note : '- [' + label + '](' + url + ')';
}

function llmsTxt(origin, categories) {
  const lines = [
    '# Petite Botanicals',
    '',
    '> ' + SUMMARY + ' Nothing is posted.',
    '',
    TELEPHONE + '. Content may be indexed and used to answer questions about the shop. It is not offered for AI training.',
    '',
    '## Shop',
    '',
    markdownLink('Homepage', origin + '/', 'Collection, featured products and reviews'),
    markdownLink('Homepage (Markdown)', origin + '/index.md', 'The same page in Markdown'),
    markdownLink('Shop', origin + '/shop', 'Products currently for sale'),
    markdownLink('Click and collect', origin + '/pickup', 'Lockbox collection in Rangiora'),
    markdownLink('Contact', origin + '/contact', 'Write to ' + CONTACT_EMAIL),
    '',
    '## About',
    '',
    markdownLink('Our story', origin + '/about', 'How the range began'),
    markdownLink('Our standards', origin + '/standards', 'Ingredients and how batches are made'),
    markdownLink('FAQs', origin + '/faq', 'Products, care and collection'),
    markdownLink('Glossary', origin + '/glossary', 'Plain-language ingredient names'),
  ];
  const cats = categories || [];
  if (cats.length) {
    lines.push('', '## Collections', '');
    cats.forEach((cat) => {
      lines.push(markdownLink(cat.name, origin + '/category/' + cat.slug));
    });
  }
  lines.push(
    '',
    '## Policies',
    '',
    markdownLink('Terms of use', origin + '/terms'),
    markdownLink('Privacy', origin + '/privacy'),
    markdownLink('Returns', origin + '/returns'),
    '',
    '## For agents',
    '',
    markdownLink('MCP server card', origin + '/.well-known/mcp/server-card.json', 'Public shop, price and collection tools'),
    ''
  );
  return lines.join('\n');
}

function productLine(origin, product) {
  const name = shopName(product.name);
  const bits = [name, 'NZ$' + price(product.price_cents)];
  if (product.size) bits.push(product.size);
  bits.push(Number(product.in_stock) ? 'in stock' : 'out of stock');
  if (product.category_name) bits.push(product.category_name);
  const blurb = plainText(product.short_description);
  return '- [' + name + '](' + origin + '/product/' + product.slug + '): ' + bits.slice(1).join(', ') + (blurb ? '. ' + blurb : '');
}

function homepageMarkdown(origin, catalog) {
  const email = (catalog && catalog.email) || CONTACT_EMAIL;
  const products = (catalog && catalog.products) || [];
  const lines = [
    '# Petite Botanicals',
    '',
    '> ' + SUMMARY,
    '',
    'Petite Botanicals is a small natural skincare and perfume brand in Rangiora, Canterbury, New Zealand. Orders are click and collect from a lockbox. The shop texts when an order is ready. Nothing is posted.',
    '',
    'Email: ' + email,
    'Telephone: ' + TELEPHONE,
    '',
    '## Featured',
    '',
  ];
  if (!products.length) lines.push('No products are listed as featured right now.');
  else products.forEach((product) => lines.push(productLine(origin, product)));
  lines.push(
    '',
    '## Key pages',
    '',
    markdownLink('Shop', origin + '/shop'),
    markdownLink('Click and collect', origin + '/pickup'),
    markdownLink('Contact', origin + '/contact'),
    markdownLink('FAQs', origin + '/faq'),
    markdownLink('Our story', origin + '/about'),
    ''
  );
  return lines.join('\n');
}

function storeNode(origin, email) {
  const address = origin.replace(/\/$/, '');
  return {
    '@type': ['Store', 'LocalBusiness'],
    '@id': address + '/#store',
    name: 'Petite Botanicals',
    description: SUMMARY,
    url: address + '/',
    image: address + '/images/brand/meadow.jpg',
    logo: address + '/images/brand/logo.png',
    email: email || CONTACT_EMAIL,
    telephone: TELEPHONE,
    currenciesAccepted: 'NZD',
    address: {
      '@type': 'PostalAddress',
      addressLocality: 'Rangiora',
      addressRegion: 'Canterbury',
      addressCountry: 'NZ',
    },
    areaServed: {
      '@type': 'City',
      name: 'Rangiora',
      containedInPlace: 'Canterbury, New Zealand',
    },
    contactPoint: {
      '@type': 'ContactPoint',
      contactType: 'customer support',
      email: email || CONTACT_EMAIL,
      telephone: TELEPHONE,
      areaServed: 'NZ',
      availableLanguage: 'English',
    },
    sameAs: [address + '/'],
  };
}

function businessGraph(origin, email) {
  const address = origin.replace(/\/$/, '');
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': address + '/#website',
        name: 'Petite Botanicals',
        url: address + '/',
        description: SUMMARY,
        inLanguage: 'en-NZ',
        publisher: { '@id': address + '/#store' },
      },
      storeNode(address, email),
    ],
  };
}

function productNode(origin, product) {
  const address = origin.replace(/\/$/, '');
  const url = address + '/product/' + product.slug;
  return {
    '@type': 'Product',
    '@id': url + '#product',
    name: shopName(product.name),
    description: plainText(product.short_description) || shopName(product.name),
    category: product.category_name || undefined,
    url,
    brand: { '@type': 'Brand', name: 'Petite Botanicals' },
    offers: {
      '@type': 'Offer',
      priceCurrency: 'NZD',
      price: price(product.price_cents),
      availability: Number(product.in_stock) ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      url,
      seller: { '@id': address + '/#store' },
    },
  };
}

function homepageGraph(origin, catalog) {
  const graph = businessGraph(origin, catalog && catalog.email);
  const address = origin.replace(/\/$/, '');
  const products = (catalog && catalog.products) || [];
  const faqs = (catalog && catalog.faqs) || [];
  graph['@graph'].push(
    {
      '@type': 'WebPage',
      '@id': address + '/#webpage',
      url: address + '/',
      name: 'Botanical perfume, balms and mists in Rangiora | Petite Botanicals',
      description: SUMMARY,
      isPartOf: { '@id': address + '/#website' },
      about: { '@id': address + '/#store' },
      inLanguage: 'en-NZ',
    },
    {
      '@type': 'Service',
      '@id': address + '/#collection',
      name: 'Click and collect',
      serviceType: 'Click and collect',
      description: 'Order online and collect from the lockbox in Rangiora. The shop texts when the order is ready. Nothing is posted.',
      url: address + '/pickup',
      provider: { '@id': address + '/#store' },
      areaServed: { '@type': 'City', name: 'Rangiora' },
    }
  );
  if (products.length) {
    const listed = products.slice(0, 12).map((product) => productNode(address, product));
    listed.forEach((node) => graph['@graph'].push(node));
    graph['@graph'].push({
      '@type': 'ItemList',
      '@id': address + '/#featured',
      name: 'Featured products',
      itemListElement: listed.map((node, index) => ({
        '@type': 'ListItem',
        position: index + 1,
        item: { '@id': node['@id'] },
      })),
    });
  }
  const questions = faqs
    .map((faq) => ({
      '@type': 'Question',
      name: plainText(faq.question),
      acceptedAnswer: { '@type': 'Answer', text: plainText(faq.answer) },
    }))
    .filter((faq) => faq.name && faq.acceptedAnswer.text)
    .slice(0, 8);
  if (questions.length) {
    graph['@graph'].push({
      '@type': 'FAQPage',
      '@id': address + '/#faqs',
      url: address + '/faq',
      mainEntity: questions,
    });
  }
  return graph;
}

function faqGraph(origin, groups) {
  const address = origin.replace(/\/$/, '');
  const questions = [];
  (groups || []).forEach((group) => {
    (group.faqs || []).forEach((faq) => {
      const name = plainText(faq.question);
      const text = plainText(faq.answer);
      if (!name || !text) return;
      questions.push({
        '@type': 'Question',
        name,
        acceptedAnswer: { '@type': 'Answer', text },
      });
    });
  });
  return {
    '@type': 'FAQPage',
    '@id': address + '/faq#page',
    url: address + '/faq',
    mainEntity: questions.slice(0, 40),
  };
}

function mcpTools() {
  return [
    {
      name: 'get_shop',
      title: 'Get the shop',
      description: 'Place, email, whether a public telephone is listed, and how click and collect works.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'list_products',
      title: 'List products',
      description: 'Products on sale, with price, size, stock and URL.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'get_product',
      title: 'Get a product',
      description: 'One product by the slug in its shop URL.',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Product slug, such as night-solace-magnesium-rub.' },
        },
        required: ['slug'],
        additionalProperties: false,
      },
    },
  ];
}

function serverCard(origin) {
  const endpoint = origin.replace(/\/$/, '') + '/mcp';
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json',
    name: 'petite-botanicals',
    version: '1.0.0',
    endpoint,
    protocolVersion: '2025-06-18',
    serverInfo: {
      name: 'petite-botanicals',
      title: 'Petite Botanicals',
      version: '1.0.0',
    },
    description: 'Public facts about Petite Botanicals in Rangiora: the shop, click and collect, and products on sale.',
    documentationUrl: origin.replace(/\/$/, '') + '/llms.txt',
    transport: { type: 'streamable-http', endpoint },
    capabilities: { tools: {} },
    authentication: { required: false, schemes: [] },
    tools: mcpTools(),
  };
}

function toolText(name, args, catalog) {
  const origin = String((catalog && catalog.origin) || '').replace(/\/$/, '');
  const email = (catalog && catalog.email) || CONTACT_EMAIL;
  const products = (catalog && catalog.products) || [];
  if (name === 'get_shop') {
    return [
      'Petite Botanicals, Rangiora, Canterbury, New Zealand.',
      SUMMARY,
      'Email: ' + email + '.',
      'Telephone: ' + TELEPHONE + '.',
      'Orders are click and collect from a lockbox in Rangiora. The shop texts the customer when the order is ready. Nothing is posted.',
      origin ? 'Shop: ' + origin + '/shop' : '',
    ]
      .filter(Boolean)
      .join(' ');
  }
  if (name === 'list_products') {
    if (!products.length) return 'No products are on sale right now.';
    return products
      .map((product) => {
        const bits = [shopName(product.name), 'NZ$' + price(product.price_cents)];
        if (product.size) bits.push(product.size);
        bits.push(Number(product.in_stock) ? 'in stock' : 'out of stock');
        if (origin && product.slug) bits.push(origin + '/product/' + product.slug);
        return bits.join(' — ');
      })
      .join('\n');
  }
  if (name === 'get_product') {
    const slug = String((args && args.slug) || '').trim();
    const product = products.find((row) => row.slug === slug);
    if (!product) return '';
    const bits = [
      shopName(product.name),
      product.category_name || '',
      'NZ$' + price(product.price_cents),
      product.size || '',
      Number(product.in_stock) ? 'in stock' : 'out of stock',
      plainText(product.short_description),
      origin ? origin + '/product/' + product.slug : '',
    ].filter(Boolean);
    return bits.join('. ');
  }
  return null;
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id == null ? null : id, error: { code, message } };
}

function dispatchMcp(body, catalog) {
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const responses = [];
  messages.forEach((message) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      responses.push(rpcError(null, -32600, 'Invalid Request'));
      return;
    }
    const id = Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined;
    const method = message.method || '';
    const notification = id === undefined;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method === 'initialize') {
      responses.push({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'petite-botanicals', version: '1.0.0' },
          instructions: 'Public facts about Petite Botanicals. Tools: get_shop, list_products, get_product.',
        },
      });
      return;
    }
    if (method === 'ping') {
      responses.push({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      responses.push({ jsonrpc: '2.0', id, result: { tools: mcpTools() } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = message.params && message.params.name;
      const text = toolText(toolName, (message.params && message.params.arguments) || {}, catalog);
      if (text == null) {
        responses.push(rpcError(id, -32602, 'Unknown tool'));
        return;
      }
      if (!text) {
        responses.push({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: 'That product is not on sale.' }], isError: true },
        });
        return;
      }
      responses.push({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], isError: false },
      });
      return;
    }
    if (notification) return;
    responses.push(rpcError(id, -32601, 'Method not found'));
  });
  if (batch) return { status: 200, body: responses };
  if (!responses.length) return { status: 202, body: null };
  return { status: 200, body: responses[0] };
}

module.exports = {
  CONTACT_EMAIL,
  TELEPHONE,
  SUMMARY,
  wantsMarkdown,
  linkHeader,
  plainText,
  lastmodFor,
  robotsTxt,
  sitemapXml,
  llmsTxt,
  homepageMarkdown,
  businessGraph,
  homepageGraph,
  faqGraph,
  serverCard,
  dispatchMcp,
};
