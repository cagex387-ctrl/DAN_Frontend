const toggle = document.querySelector('.menu-toggle');
const nav = document.querySelector('.desktop-nav');

if (toggle && nav) {
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', String(!open));
    if (!open) {
      nav.classList.add('mobile-open');
      nav.setAttribute('aria-label', 'Mobile navigation');
    } else {
      nav.classList.remove('mobile-open');
    }
  });
  nav.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => {
    toggle.setAttribute('aria-expanded', 'false');
    nav.classList.remove('mobile-open');
  }));
}

const heroVideo = document.querySelector('.hero-video');
const desktopHeroMedia = window.matchMedia('(min-width: 761px)');

function syncHeroMedia() {
  if (desktopHeroMedia.matches) {
    if (!heroVideo.hasAttribute('src')) {
      heroVideo.src = heroVideo.dataset.src;
      heroVideo.load();
    }
    heroVideo.play().catch(() => {});
  } else {
    heroVideo.pause();
    if (heroVideo.hasAttribute('src')) {
      heroVideo.removeAttribute('src');
      heroVideo.load();
    }
  }
}

syncHeroMedia();
desktopHeroMedia.addEventListener('change', syncHeroMedia);