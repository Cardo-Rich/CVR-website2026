/* Journal article tools: table of contents (rebuilt if CMS hydration swaps
   the body), section highlighting while scrolling, and the copy-link button.
   Heading ids follow the same rules as src/lib/content/toc.ts. */

function headingSlug(text) {
  return (text.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)) || 'section';
}

function headings() {
  var body = document.querySelector('[data-blog-body]');
  return body ? Array.prototype.slice.call(body.querySelectorAll('h2')) : [];
}

function buildToc() {
  var hs = headings();
  var seen = {};
  var items = [];
  hs.forEach(function (h) {
    var text = (h.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    if (!h.id) {
      var base = headingSlug(text), id = base, n = 2;
      while (seen[id] || document.getElementById(id)) id = base + '-' + n++;
      h.id = id;
    }
    seen[h.id] = true;
    items.push({ id: h.id, text: text });
  });
  document.querySelectorAll('[data-toc]').forEach(function (list) {
    list.innerHTML = '';
    items.forEach(function (it) {
      var li = document.createElement('li');
      var a = document.createElement('a');
      a.href = '#' + it.id;
      a.textContent = it.text;
      a.setAttribute('data-toc-link', it.id);
      li.appendChild(a);
      list.appendChild(li);
    });
  });
  document.querySelectorAll('[data-toc-wrap]').forEach(function (w) {
    w.hidden = items.length < 3;
  });
  spy();
}

var ticking = false;
function markActive() {
  ticking = false;
  var hs = headings();
  if (!hs.length) return;
  // Active = the last heading above the upper third of the viewport.
  var active = '';
  hs.forEach(function (h) { if (h.getBoundingClientRect().top < window.innerHeight * 0.35) active = h.id; });
  document.querySelectorAll('[data-toc-link]').forEach(function (a) {
    a.classList.toggle('is-active', a.getAttribute('data-toc-link') === active);
  });
}
function spy() { markActive(); }
window.addEventListener('scroll', function () {
  if (!ticking) { ticking = true; window.requestAnimationFrame(markActive); }
}, { passive: true });

function copyLinks() {
  document.querySelectorAll('[data-copy-link]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var url = btn.getAttribute('data-copy-link');
      var label = btn.querySelector('[data-copy-label]');
      var done = function () {
        if (!label) return;
        var old = label.textContent;
        label.textContent = 'Copied';
        setTimeout(function () { label.textContent = old; }, 1800);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { window.prompt('Copy this link', url); });
      } else {
        window.prompt('Copy this link', url);
      }
    });
  });
}

// Close the mobile contents menu after a jump.
function closeMobileToc() {
  document.querySelectorAll('[data-toc-mobile]').forEach(function (d) {
    d.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('a')) d.open = false;
    });
  });
}

function init() {
  buildToc();
  copyLinks();
  closeMobileToc();
  document.addEventListener('cardo:article-body', buildToc);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
