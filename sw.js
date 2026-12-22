/* Service Worker — cache do app shell + recepção de CSV compartilhado. */
const CACHE = 'projeto-corte-v138';
const SHARE_CACHE = 'projeto-corte-share';
const SHARE_KEY = 'shared-csv';
const ASSETS = [
  './',
  './index.html',
  './css/styles.css',
  './js/icons.js',
  './js/csv.js',
  './js/optimizer.js',
  './js/optimizer-worker.js',
  './js/render.js',
  './js/budget.js',
  './js/app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', e => {
  // 'reload' ignora o cache HTTP do navegador: dois deploys em poucos minutos
  // gravavam os arquivos da versão ANTERIOR sob o nome da nova.
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== SHARE_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Guarda os bytes do CSV compartilhado (+ nome do arquivo); quem decodifica é a página.
async function stashShared(bytes, name) {
  const c = await caches.open(SHARE_CACHE);
  await c.put(SHARE_KEY, new Response(bytes, {
    headers: { 'Content-Type': 'text/csv', 'X-File-Name': encodeURIComponent(name || '') }
  }));
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);

  // Recepção de arquivo compartilhado (Web Share Target) — chega via POST.
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const form = await req.formData();
        const file = form.get('file') || form.get('files');
        if (file && file.size) await stashShared(await file.arrayBuffer(), file.name || '');
      } catch (err) { /* ignora */ }
      // volta para o app, sinalizando que há um CSV pendente
      return Response.redirect('./index.html?shared=1', 303);
    })());
    return;
  }

  if (req.method !== 'GET') return;

  // App shell: cache-first PURO. A atualização é ATÔMICA por versão — o install
  // troca o cache inteiro de uma vez (addAll do CACHE novo) e o activate apaga o
  // antigo. NÃO regravamos arquivos avulsos no cache em runtime: isso misturava
  // versões (ex.: index.html novo + app.js antigo), e o JS antigo quebrava ao
  // referenciar elementos já removidos do HTML. Cada versão do SW serve apenas
  // o conjunto coerente da sua própria versão.
  // Numa navegação a query não conta: './index.html?shared=1' é o mesmo index.html.
  e.respondWith(caches.match(req, { ignoreSearch: req.mode === 'navigate' }).then(cached => cached || fetch(req)));
});
