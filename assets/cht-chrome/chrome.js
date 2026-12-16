/* CHT header menus in plain JS (humanetech.com runs them on React). Hand-written; see README.md.
   Disclosure pattern: every trigger is a <button aria-expanded aria-controls>, every panel uses the
   hidden attribute. Click toggles; opening a menu closes the others at its level; Esc closes the
   innermost open menu and returns focus to its button; a click outside the header, or tabbing out
   of a desktop menu, closes the desktop menus. */
(function () {
  var root = document.querySelector('.cht-chrome header');
  if (!root) return;
  var triggers = [].slice.call(root.querySelectorAll('button[aria-controls]'));
  var panel = function (b) { return document.getElementById(b.getAttribute('aria-controls')); };
  var isOpen = function (b) { return b.getAttribute('aria-expanded') === 'true'; };
  // ids ending in a digit form a level (cht-dd-0..2 desktop, cht-mdd-0..2 mobile); others stand alone
  var level = function (b) { return b.getAttribute('aria-controls').replace(/\d+$/, ''); };
  var isDesktop = function (b) { return /^cht-(dd-|legacy-d)/.test(b.getAttribute('aria-controls')); };

  function set(b, open) {
    var p = panel(b);
    if (!p) return;
    b.setAttribute('aria-expanded', String(open));
    p.hidden = !open;
    if (!open) [].slice.call(p.querySelectorAll('button[aria-expanded="true"]')).forEach(function (c) { set(c, false); });
  }

  triggers.forEach(function (b) {
    b.addEventListener('click', function () {
      var open = !isOpen(b);
      if (open) triggers.forEach(function (o) { if (o !== b && level(o) === level(b) && isOpen(o)) set(o, false); });
      set(b, open);
    });
  });

  // Esc: the innermost open menu holding focus (later in the document = deeper); else the last opened
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' && e.key !== 'Esc') return;
    var open = triggers.filter(isOpen);
    if (!open.length) return;
    var a = document.activeElement;
    var holding = open.filter(function (b) { return b === a || panel(b).contains(a); });
    var target = holding.length ? holding[holding.length - 1] : open[open.length - 1];
    set(target, false);
    if (holding.length) target.focus();
  });

  document.addEventListener('click', function (e) {
    if (root.contains(e.target)) return;
    triggers.forEach(function (b) { if (isDesktop(b) && isOpen(b)) set(b, false); });
  });

  // tabbing out of a desktop menu closes it (a null relatedTarget is a click, handled above)
  triggers.filter(function (b) { return /^cht-dd-/.test(b.getAttribute('aria-controls')); }).forEach(function (b) {
    b.parentNode.addEventListener('focusout', function (e) {
      if (e.relatedTarget && !b.parentNode.contains(e.relatedTarget) && isOpen(b)) set(b, false);
    });
  });
})();
