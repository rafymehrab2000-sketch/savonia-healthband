// Language switch for the privacy policy and terms pages; follows the app's saved language.
(function () {
  var saved = null;
  try { saved = localStorage.getItem('shLang'); } catch (e) {}
  var lang = new URLSearchParams(location.search).get('lang') || saved || (navigator.language || '').slice(0, 2);
  function show(l) {
    l = l === 'fi' ? 'fi' : 'en';
    document.documentElement.lang = l;
    document.querySelectorAll('[data-lang-block]').forEach(function (a) { a.hidden = a.getAttribute('data-lang-block') !== l; });
    document.querySelectorAll('[data-lang]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-lang') === l)); });
  }
  document.querySelectorAll('[data-lang]').forEach(function (b) { b.addEventListener('click', function () { show(b.getAttribute('data-lang')); }); });
  show(lang);
})();
