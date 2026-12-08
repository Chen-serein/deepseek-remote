/**
 * 手机端适配脚本（由 tailnet-proxy 注入）
 * 只做两件事：
 *   1. 在窄屏时注入一个悬浮菜单按钮，把 DSH 的左侧栏当作抽屉开合；
 *   2. 让原生侧栏在被第一次打开时展开成带文字/会话列表的完整形态。
 * 不改任何 DSH 源码，卸载 = 去掉代理里的注入。
 */
(function () {
  if (window.__dshMobileFit) return;
  window.__dshMobileFit = true;

  var QUERY = '(max-width: 820px)';
  var html = document.documentElement;
  var mq = window.matchMedia(QUERY);
  var fab = null;
  var scrim = null;

  var ICON =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"' +
    ' stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';

  function sidebarRoot() {
    var col = document.querySelector('[class*="_sidebarCol"]');
    return col ? col.querySelector('[class*="_root"]') : null;
  }

  function ensureNodes() {
    if (!scrim) {
      scrim = document.createElement('div');
      scrim.className = 'dsh-m-scrim';
      scrim.addEventListener('click', closeDrawer);
      document.body.appendChild(scrim);
    }
    if (!fab) {
      fab = document.createElement('button');
      fab.id = 'dsh-m-fab';
      fab.type = 'button';
      fab.setAttribute('aria-label', '菜单');
      fab.innerHTML = ICON;
      fab.addEventListener('click', function () {
        if (html.classList.contains('dsh-m-open')) closeDrawer();
        else openDrawer();
      });
      document.body.appendChild(fab);
    }
  }

  function openDrawer() {
    var root = sidebarRoot();
    if (root && /_collapsed/.test(root.className || '')) {
      // 侧栏当前是图标条形态：点一下原生折叠按钮展开成完整侧栏
      var toggle = document.querySelector('[class*="_logoRow"] button');
      if (toggle) toggle.click();
    }
    html.classList.add('dsh-m-open');
  }

  function closeDrawer() {
    html.classList.remove('dsh-m-open');
  }

  // 在抽屉里点了会话/插件之后自动收起
  document.addEventListener(
    'click',
    function (event) {
      if (!html.classList.contains('dsh-m-open')) return;
      var target = event.target;
      if (!target || !target.closest) return;
      if (!target.closest('[class*="_sidebarCol"]')) return;
      if (target.closest('[class*="_listArea"]')) setTimeout(closeDrawer, 260);
    },
    true,
  );

  // 量一下输入区高度，写进 CSS 变量，让小鲸鱼挂件停在输入区上方而不是压住发送键
  var composerObs = null;
  var lastComposerH = 0;
  function measureComposer() {
    var seat = document.querySelector('[class*="_composerSeat"]');
    if (!seat) return;
    var h = Math.round(seat.getBoundingClientRect().height);
    if (h > 0 && h !== lastComposerH) {
      lastComposerH = h;
      html.style.setProperty('--dsh-m-composer-h', h + 'px');
    }
    if (!composerObs && window.ResizeObserver) {
      composerObs = new ResizeObserver(function () {
        measureComposer();
      });
      composerObs.observe(seat);
    }
  }

  // 设置面板的左侧导航在手机上没法用（图标/文字是绝对定位做动画的，横排就串位），
  // 这里按原导航项自己生成一条横向标签条，点击转发给原来的 navCell。
  function settingsCells() {
    var panel = document.querySelector('[class*="wCInkW_panel"]');
    if (!panel) return null;
    var list = panel.querySelector('[class*="wCInkW_navList"]');
    if (!list) return null;
    return { panel: panel, list: list, cells: [].slice.call(list.querySelectorAll('[class*="wCInkW_navCell"]')) };
  }

  function refreshSettingsTabs() {
    var info = settingsCells();
    if (!info) return;
    var strip = info.panel.querySelector('.dsh-m-tabs');
    if (!strip) return;
    var i;
    for (i = 0; i < strip.children.length && i < info.cells.length; i += 1) {
      var on = /wCInkW_active/.test(info.cells[i].className || '');
      strip.children[i].classList.toggle('is-active', on);
      if (on && strip.scrollWidth > strip.clientWidth) {
        var b = strip.children[i];
        strip.scrollLeft = Math.max(0, b.offsetLeft - 12);
      }
    }
  }

  function buildSettingsTabs() {
    var info = settingsCells();
    if (!info || !info.cells.length) return;
    info.list.style.display = 'none';
    if (info.panel.querySelector('.dsh-m-tabs')) {
      refreshSettingsTabs();
      return;
    }
    var strip = document.createElement('div');
    strip.className = 'dsh-m-tabs';
    info.cells.forEach(function (cell) {
      var label = cell.querySelector('[class*="wCInkW_navLabel"]') || cell;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dsh-m-tab';
      btn.textContent = (label.textContent || '').trim();
      btn.addEventListener('click', function () {
        cell.click();
        setTimeout(refreshSettingsTabs, 80);
        setTimeout(refreshSettingsTabs, 400);
      });
      strip.appendChild(btn);
    });
    var nav = info.panel.querySelector('[class*="wCInkW_nav"]') || info.panel;
    nav.appendChild(strip);
    refreshSettingsTabs();
  }

  var settingsObs = new MutationObserver(function () {
    if (mq.matches) buildSettingsTabs();
  });

  // 安卓返回键 / 浏览器后退：先把抽屉收起来
  window.addEventListener('popstate', closeDrawer);
  window.addEventListener('resize', function () {
    setTimeout(measureComposer, 120);
  });

  function sync() {
    if (mq.matches) {
      html.classList.add('dsh-m');
      ensureNodes();
      setTimeout(measureComposer, 400);
      settingsObs.observe(document.body, { childList: true, subtree: true });
      buildSettingsTabs();
    } else {
      closeDrawer();
      if (scrim && scrim.parentNode) scrim.parentNode.removeChild(scrim);
      if (fab && fab.parentNode) fab.parentNode.removeChild(fab);
      scrim = null;
      fab = null;
      html.classList.remove('dsh-m');
      settingsObs.disconnect();
    }
  }

  if (mq.addEventListener) mq.addEventListener('change', sync);
  else if (mq.addListener) mq.addListener(sync);
  sync();
})();
